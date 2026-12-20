const dns = require('dns');
const net = require('net');

function detectMetaBinaryMime(buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return '';
    if (
        buf.length >= 8
        && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
        && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
    ) {
        return 'image/png';
    }
    if (buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
        return 'image/jpeg';
    }
    if (
        buf.length >= 12
        && buf.subarray(0, 4).toString('ascii') === 'RIFF'
        && buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
        return 'image/webp';
    }
    if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
        return 'application/pdf';
    }
    return '';
}

function isPrivateOrReservedIp(ip) {
    if (!ip || typeof ip !== 'string') return true;
    const normalized = ip.toLowerCase();
    if (normalized === '::1' || normalized === '::' || normalized.startsWith('fe80:') || normalized.startsWith('fc') || normalized.startsWith('fd')) {
        return true;
    }
    if (normalized.startsWith('::ffff:')) {
        return isPrivateOrReservedIp(normalized.slice(7));
    }
    if (net.isIPv4(normalized)) {
        const parts = normalized.split('.').map(Number);
        if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
        const [a, b] = parts;
        if (a === 0 || a === 10 || a === 127) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        if (a >= 224) return true;
        return false;
    }
    return !net.isIPv6(normalized);
}

function isAllowedMetaMediaUrl(rawUrl, { allowedTestOrigin = '' } = {}) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 2048) {
        return { ok: false, reason: 'Invalid URL format.' };
    }
    let parsed;
    try {
        parsed = new URL(rawUrl.trim());
    } catch {
        return { ok: false, reason: 'Malformed media URL.' };
    }
    if (parsed.username || parsed.password) {
        return { ok: false, reason: 'Credentials inside media URL are forbidden.' };
    }

    if (allowedTestOrigin && parsed.origin === allowedTestOrigin) {
        return { ok: true, url: parsed.toString(), hostname: parsed.hostname.toLowerCase(), isTestLoopback: true };
    }

    if (parsed.protocol !== 'https:') {
        return { ok: false, reason: 'Only HTTPS URLs are permitted.' };
    }
    if (parsed.port && parsed.port !== '443') {
        return { ok: false, reason: 'Custom ports are not permitted.' };
    }

    const host = parsed.hostname.replace(/\.+$/, '').toLowerCase();
    const allowed = host === 'graph.facebook.com'
        || host === 'fbsbx.com'
        || host.endsWith('.fbsbx.com')
        || host === 'fbcdn.net'
        || host.endsWith('.fbcdn.net');

    if (!allowed) {
        return { ok: false, reason: `Disallowed media host (${host}).` };
    }
    return { ok: true, url: parsed.toString(), hostname: host, isTestLoopback: false };
}

async function assertPublicDnsResolution(hostname) {
    const records = await dns.promises.lookup(hostname, { all: true });
    if (!records || records.length === 0) {
        throw new Error('DNS lookup returned no addresses.');
    }
    for (const rec of records) {
        if (isPrivateOrReservedIp(rec.address)) {
            throw new Error('Blocked private or link-local media resolution.');
        }
    }
}

async function fetchSafeMetaBinary({
    mediaUrl,
    authBearerToken = '',
    maxBytes = 4 * 1024 * 1024,
    timeoutMs = 10000,
    allowedTestOrigin = ''
}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let currentUrl = mediaUrl;
    let redirectHops = 0;

    try {
        while (true) {
            const urlCheck = isAllowedMetaMediaUrl(currentUrl, { allowedTestOrigin });
            if (!urlCheck.ok) {
                throw new Error(urlCheck.reason);
            }
            if (!urlCheck.isTestLoopback) {
                await assertPublicDnsResolution(urlCheck.hostname);
            }

            const sendBearer = Boolean(authBearerToken) && (
                urlCheck.isTestLoopback
                || urlCheck.hostname === 'graph.facebook.com'
                || urlCheck.hostname === 'lookaside.fbsbx.com'
            );

            let res;
            try {
                res = await fetch(urlCheck.url, {
                    method: 'GET',
                    redirect: 'manual',
                    signal: controller.signal,
                    headers: sendBearer ? { 'Authorization': `Bearer ${authBearerToken}` } : {}
                });
            } catch (fetchErr) {
                if (fetchErr && fetchErr.name === 'AbortError') {
                    throw new Error('Meta media fetch timed out.');
                }
                throw new Error('Meta media network request failed.');
            }

            if (res.status >= 300 && res.status < 400) {
                const location = res.headers.get('location');
                if (!location || redirectHops >= 2) {
                    throw new Error('Blocked excessive or invalid media redirect.');
                }
                redirectHops += 1;
                currentUrl = new URL(location, urlCheck.url).toString();
                continue;
            }

            if (!res.ok) {
                throw new Error(`Meta media fetch returned HTTP ${res.status}`);
            }

            const contentLength = Number(res.headers.get('content-length') || 0);
            if (Number.isFinite(contentLength) && contentLength > maxBytes) {
                throw new Error('Inbound Meta media exceeds 4 MB limit.');
            }

            const chunks = [];
            let total = 0;
            if (res.body && typeof res.body.getReader === 'function') {
                const reader = res.body.getReader();
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        total += value.byteLength;
                        if (total > maxBytes) {
                            await reader.cancel().catch(() => {});
                            throw new Error('Inbound Meta media stream exceeds 4 MB limit.');
                        }
                        chunks.push(Buffer.from(value));
                    }
                }
            } else {
                const arrBuf = await res.arrayBuffer();
                if (arrBuf.byteLength > maxBytes) {
                    throw new Error('Inbound Meta media exceeds 4 MB limit.');
                }
                chunks.push(Buffer.from(arrBuf));
            }

            const buffer = Buffer.concat(chunks);
            if (buffer.length === 0) {
                throw new Error('Empty media payload.');
            }

            const detectedMime = detectMetaBinaryMime(buffer);
            if (!detectedMime) {
                throw new Error('Inbound attachment failed magic-byte signature validation.');
            }

            return { buffer, mime: detectedMime };
        }
    } catch (err) {
        if (err && err.name === 'AbortError') {
            throw new Error('Meta media fetch timed out.');
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    detectMetaBinaryMime,
    isPrivateOrReservedIp,
    isAllowedMetaMediaUrl,
    fetchSafeMetaBinary
};
