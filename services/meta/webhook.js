const crypto = require('crypto');

const ALLOWED_MEDIA_MIME_SET = new Set([
    'image/png',
    'image/jpeg',
    'image/jpg',
    'image/webp',
    'application/pdf'
]);

function timingSafeStringMatch(actual, expected) {
    if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) {
        return false;
    }
    const aHash = crypto.createHash('sha256').update(actual, 'utf8').digest();
    const bHash = crypto.createHash('sha256').update(expected, 'utf8').digest();
    return crypto.timingSafeEqual(aHash, bHash);
}

function verifyMetaSignature({ rawBody, signatureHeader, appSecret }) {
    if (!Buffer.isBuffer(rawBody) || !appSecret || typeof signatureHeader !== 'string') {
        return false;
    }
    const match = /^sha256=([a-f0-9]{64})$/i.exec(signatureHeader.trim());
    if (!match) {
        return false;
    }
    const incomingHex = match[1].toLowerCase();
    const expectedHex = crypto
        .createHmac('sha256', appSecret)
        .update(rawBody)
        .digest('hex')
        .toLowerCase();

    const incomingBuf = Buffer.from(incomingHex, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    return incomingBuf.length === expectedBuf.length && crypto.timingSafeEqual(incomingBuf, expectedBuf);
}

function verifyWebhookChallenge({ mode, verifyToken, challenge, expectedVerifyToken }) {
    if (mode !== 'subscribe' || typeof challenge !== 'string' || !challenge || challenge.length > 512) {
        return { ok: false };
    }
    if (!timingSafeStringMatch(String(verifyToken || ''), String(expectedVerifyToken || ''))) {
        return { ok: false };
    }
    return { ok: true, challenge };
}

function sanitizeWebhookText(val, maxLen = 1500) {
    if (typeof val !== 'string') return '';
    return val.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '').trim().slice(0, maxLen);
}

function chooseAttachmentCategory({ filename = '', caption = '', mime = '' } = {}) {
    if (mime === 'application/pdf') return 'floorplans';
    const combined = `${filename} ${caption}`.toLowerCase();
    if (/(floor|plan|layout|blueprint|cad|2d|pdf)/.test(combined)) return 'floorplans';
    return 'progress';
}

function extractWhatsappEvents(payload) {
    if (!payload || payload.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) {
        return [];
    }
    const events = [];
    for (const entry of payload.entry) {
        const changes = Array.isArray(entry?.changes) ? entry.changes : [];
        for (const change of changes) {
            if (change?.field && change.field !== 'messages') continue;
            const value = change?.value || {};
            const contacts = Array.isArray(value.contacts) ? value.contacts : [];
            const nameByWaId = new Map();
            for (const c of contacts) {
                if (c?.wa_id) {
                    nameByWaId.set(String(c.wa_id), sanitizeWebhookText(c.profile?.name || '', 80));
                }
            }
            const messages = Array.isArray(value.messages) ? value.messages : [];
            for (const msg of messages) {
                const eventId = sanitizeWebhookText(msg?.id || '', 160);
                const senderId = sanitizeWebhookText(msg?.from || '', 64);
                if (!eventId || !senderId) continue;

                const senderName = nameByWaId.get(senderId) || 'WhatsApp Client';
                const msgType = String(msg?.type || 'unknown');
                let text = '';
                const attachments = [];

                if (msgType === 'text') {
                    text = sanitizeWebhookText(msg.text?.body || '');
                } else if (msgType === 'interactive') {
                    text = sanitizeWebhookText(
                        msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title || ''
                    );
                } else if (msgType === 'button') {
                    text = sanitizeWebhookText(msg.button?.text || '');
                } else if (msgType === 'image' && msg.image?.id) {
                    const caption = sanitizeWebhookText(msg.image?.caption || '', 300);
                    const declaredMime = String(msg.image?.mime_type || 'image/jpeg').toLowerCase();
                    text = caption || '[Inbound image attachment]';
                    attachments.push({
                        source: 'whatsapp',
                        mediaId: sanitizeWebhookText(msg.image.id, 128),
                        declaredMime: ALLOWED_MEDIA_MIME_SET.has(declaredMime) ? declaredMime : 'image/jpeg',
                        caption,
                        filename: '',
                        category: chooseAttachmentCategory({ caption, mime: declaredMime })
                    });
                } else if (msgType === 'document' && msg.document?.id) {
                    const caption = sanitizeWebhookText(msg.document?.caption || '', 300);
                    const filename = sanitizeWebhookText(msg.document?.filename || '', 120);
                    const declaredMime = String(msg.document?.mime_type || '').toLowerCase();
                    text = caption || (filename ? `[Inbound document: ${filename}]` : '[Inbound document]');
                    if (ALLOWED_MEDIA_MIME_SET.has(declaredMime)) {
                        attachments.push({
                            source: 'whatsapp',
                            mediaId: sanitizeWebhookText(msg.document.id, 128),
                            declaredMime,
                            caption,
                            filename,
                            category: chooseAttachmentCategory({ filename, caption, mime: declaredMime })
                        });
                    } else {
                        text = `${text} (unsupported file type skipped)`;
                    }
                } else {
                    text = `[Unsupported ${sanitizeWebhookText(msgType, 30)} message]`;
                }

                const tsNum = Number(msg?.timestamp);
                const timestamp = Number.isFinite(tsNum) && tsNum > 0 ? new Date(tsNum * 1000) : new Date();

                events.push({
                    channel: 'whatsapp',
                    eventId,
                    senderId,
                    senderName,
                    text: text || '[Empty message]',
                    timestamp,
                    attachments
                });
            }
        }
    }
    return events;
}

function extractInstagramEvents(payload, config = {}) {
    if (!payload || payload.object !== 'instagram' || !Array.isArray(payload.entry)) {
        return [];
    }
    const events = [];
    for (const entry of payload.entry) {
        const entryId = sanitizeWebhookText(entry?.id || '', 64);
        const messaging = Array.isArray(entry?.messaging) ? entry.messaging : [];
        for (const item of messaging) {
            if (item?.message?.is_echo) continue;
            const senderId = sanitizeWebhookText(item?.sender?.id || '', 64);
            if (!senderId) continue;
            if (config.instagramBusinessAccountId && senderId === config.instagramBusinessAccountId) continue;
            if (entryId && senderId === entryId) continue;

            const eventId = sanitizeWebhookText(item?.message?.mid || item?.postback?.mid || '', 160);
            if (!eventId) continue;

            let text = sanitizeWebhookText(item?.message?.text || item?.postback?.title || '');
            const attachments = [];
            const rawAtts = Array.isArray(item?.message?.attachments) ? item.message.attachments : [];
            for (const att of rawAtts) {
                const attType = String(att?.type || '').toLowerCase();
                const rawUrl = typeof att?.payload?.url === 'string' ? att.payload.url.trim() : '';
                if ((attType === 'image' || attType === 'file') && rawUrl) {
                    attachments.push({
                        source: 'instagram',
                        mediaUrl: rawUrl,
                        declaredMime: attType === 'file' ? 'application/pdf' : 'image/jpeg',
                        caption: sanitizeWebhookText(item?.message?.text || '', 300),
                        filename: '',
                        category: attType === 'file' ? 'floorplans' : 'progress'
                    });
                }
            }
            if (!text && attachments.length > 0) {
                text = '[Inbound Instagram attachment]';
            }
            if (!text) continue;

            const tsNum = Number(item?.timestamp);
            const timestamp = Number.isFinite(tsNum) && tsNum > 0
                ? new Date(tsNum > 1e12 ? tsNum : tsNum * 1000)
                : new Date();

            events.push({
                channel: 'instagram',
                eventId,
                senderId,
                senderName: `Instagram User ${senderId.slice(-6)}`,
                text,
                timestamp,
                attachments
            });
        }
    }
    return events;
}

module.exports = {
    verifyMetaSignature,
    verifyWebhookChallenge,
    extractWhatsappEvents,
    extractInstagramEvents
};
