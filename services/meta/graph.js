const { isAllowedMetaMediaUrl } = require('./media');

async function resolveWhatsappMediaUrl({ config, mediaId }) {
    if (!config?.whatsappAccessToken || !mediaId) {
        throw new Error('WhatsApp media resolution credentials missing.');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.mediaTimeoutMs || 10000);
    try {
        const endpoint = `${config.graphBaseUrl}/${config.graphVersion}/${encodeURIComponent(mediaId)}`;
        const urlCheck = isAllowedMetaMediaUrl(endpoint, { allowedTestOrigin: config.testMediaOrigin || '' });
        if (!urlCheck.ok) {
            throw new Error(urlCheck.reason);
        }
        const res = await fetch(urlCheck.url, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
                'Authorization': `Bearer ${config.whatsappAccessToken}`
            }
        });
        if (!res.ok) {
            throw new Error(`WhatsApp media lookup returned HTTP ${res.status}`);
        }
        const data = await res.json();
        const mediaCheck = isAllowedMetaMediaUrl(data?.url || '', { allowedTestOrigin: config.testMediaOrigin || '' });
        if (!mediaCheck.ok) {
            throw new Error(mediaCheck.reason);
        }
        return {
            mediaUrl: mediaCheck.url,
            mimeType: typeof data?.mime_type === 'string' ? data.mime_type.toLowerCase() : ''
        };
    } catch (err) {
        if (err && err.name === 'AbortError') {
            throw new Error('WhatsApp media lookup timed out.');
        }
        if (err instanceof TypeError) {
            throw new Error('WhatsApp media lookup network request failed.');
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

async function sendWhatsappTextMessage({ config, recipientId, text }) {
    if (!config?.whatsappPhoneNumberId || !config?.whatsappAccessToken) {
        throw new Error('WhatsApp Cloud API credentials are not configured.');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.mediaTimeoutMs || 10000);
    try {
        const endpoint = `${config.graphBaseUrl}/${config.graphVersion}/${encodeURIComponent(config.whatsappPhoneNumberId)}/messages`;
        const res = await fetch(endpoint, {
            method: 'POST',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${config.whatsappAccessToken}`
            },
            body: JSON.stringify({
                messaging_product: 'whatsapp',
                recipient_type: 'individual',
                to: String(recipientId),
                type: 'text',
                text: { preview_url: false, body: String(text) }
            })
        });
        if (!res.ok) {
            throw new Error(`WhatsApp Graph API returned HTTP ${res.status}`);
        }
        const data = await res.json().catch(() => ({}));
        return {
            externalMessageId: data?.messages?.[0]?.id || ''
        };
    } catch (err) {
        if (err && err.name === 'AbortError') {
            throw new Error('WhatsApp send request timed out.');
        }
        if (err instanceof TypeError) {
            throw new Error('WhatsApp Graph API network request failed.');
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

async function sendInstagramTextMessage({ config, recipientId, text }) {
    if (!config?.instagramBusinessAccountId || !config?.instagramAccessToken) {
        throw new Error('Instagram Messaging API credentials are not configured.');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.mediaTimeoutMs || 10000);
    try {
        const endpoint = `${config.graphBaseUrl}/${config.graphVersion}/${encodeURIComponent(config.instagramBusinessAccountId)}/messages`;
        const res = await fetch(endpoint, {
            method: 'POST',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${config.instagramAccessToken}`
            },
            body: JSON.stringify({
                recipient: { id: String(recipientId) },
                message: { text: String(text) }
            })
        });
        if (!res.ok) {
            throw new Error(`Instagram Graph API returned HTTP ${res.status}`);
        }
        const data = await res.json().catch(() => ({}));
        return {
            externalMessageId: data?.message_id || ''
        };
    } catch (err) {
        if (err && err.name === 'AbortError') {
            throw new Error('Instagram send request timed out.');
        }
        if (err instanceof TypeError) {
            throw new Error('Instagram Graph API network request failed.');
        }
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

module.exports = {
    resolveWhatsappMediaUrl,
    sendWhatsappTextMessage,
    sendInstagramTextMessage
};
