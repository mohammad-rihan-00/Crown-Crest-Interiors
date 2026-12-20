function parseBooleanFlag(value, defaultValue = false) {
    if (value === undefined || value === null || value === '') return defaultValue;
    return String(value).trim().toLowerCase() === 'true';
}

function readMetaConfig(env = process.env) {
    const isProduction = env.NODE_ENV === 'production';
    const enabled = parseBooleanFlag(env.META_ENABLED, false);
    const autoReply = parseBooleanFlag(env.META_AUTO_REPLY, false);
    const appSecret = String(env.META_APP_SECRET || '').trim();
    const igAppSecret = String(env.META_IG_APP_SECRET || appSecret || '').trim();
    const verifyToken = String(env.META_WEBHOOK_VERIFY_TOKEN || '').trim();

    const rawGraphVersion = String(env.META_GRAPH_API_VERSION || 'v21.0').trim();
    const graphVersion = /^v\d{1,2}\.\d$/.test(rawGraphVersion) ? rawGraphVersion : 'v21.0';

    const rawBaseUrl = String(env.META_GRAPH_BASE_URL || '').trim();
    let graphBaseUrl = 'https://graph.facebook.com';
    let testMediaOrigin = '';
    if (rawBaseUrl) {
        try {
            const u = new URL(rawBaseUrl);
            const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
            if (u.protocol === 'https:' && !isLocal) {
                graphBaseUrl = u.href.replace(/\/+$/, '');
            } else if (!isProduction && u.protocol === 'http:' && isLocal) {
                graphBaseUrl = u.href.replace(/\/+$/, '');
                testMediaOrigin = u.origin;
            }
        } catch {}
    }

    const whatsappPhoneNumberId = String(env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
    const whatsappBusinessAccountId = String(env.WHATSAPP_BUSINESS_ACCOUNT_ID || '').trim();
    const whatsappAccessToken = String(env.WHATSAPP_ACCESS_TOKEN || '').trim();
    const instagramBusinessAccountId = String(env.INSTAGRAM_BUSINESS_ACCOUNT_ID || '').trim();
    const instagramAccessToken = String(env.INSTAGRAM_ACCESS_TOKEN || '').trim();

    return {
        isProduction,
        enabled,
        autoReply,
        appSecret,
        igAppSecret,
        verifyToken,
        graphVersion,
        graphBaseUrl,
        testMediaOrigin,
        whatsappPhoneNumberId,
        whatsappBusinessAccountId,
        whatsappAccessToken,
        instagramBusinessAccountId,
        instagramAccessToken,
        mediaMaxBytes: 4 * 1024 * 1024,
        mediaTimeoutMs: 10000
    };
}

function toPublicMetaStatus(config) {
    return {
        enabled: Boolean(config?.enabled),
        autoReply: Boolean(config?.autoReply),
        webhookVerifyConfigured: Boolean(config?.verifyToken),
        whatsappSignatureConfigured: Boolean(config?.appSecret),
        instagramSignatureConfigured: Boolean(config?.igAppSecret),
        whatsappConfigured: Boolean(config?.whatsappPhoneNumberId && config?.whatsappAccessToken),
        instagramConfigured: Boolean(config?.instagramBusinessAccountId && config?.instagramAccessToken)
    };
}

module.exports = {
    readMetaConfig,
    toPublicMetaStatus
};
