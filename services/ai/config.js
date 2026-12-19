function parseBooleanFlag(value, defaultValue = false) {
    if (value === undefined || value === null || value === '') return defaultValue;
    return String(value).trim().toLowerCase() === 'true';
}

function clampInt(value, { defaultValue, min, max }) {
    if (value === undefined || value === null || value === '') return defaultValue;
    const n = Number(value);
    if (!Number.isFinite(n)) return defaultValue;
    return Math.min(max, Math.max(min, Math.trunc(n)));
}

function readAiConfig(env = process.env) {
    const enabled = parseBooleanFlag(env.AI_ENABLED, false);
    const rawProvider = String(env.AI_PROVIDER || 'gemini').trim().toLowerCase();
    const provider = rawProvider === 'openai' ? 'openai' : 'gemini';
    const apiKey = String(env.AI_API_KEY || '').trim();
    const defaultModel = provider === 'openai' ? 'gpt-4o-mini' : 'gemini-3.5-flash-lite';
    const rawModel = String(env.AI_MODEL || '').trim();
    const model = /^[A-Za-z0-9._:-]{2,100}$/.test(rawModel) ? rawModel : defaultModel;
    const defaultBaseUrl = provider === 'openai'
        ? 'https://api.openai.com/v1'
        : 'https://generativelanguage.googleapis.com/v1beta';
    const rawBaseUrl = String(env.AI_BASE_URL || '').trim();
    let baseUrl = defaultBaseUrl;
    if (rawBaseUrl) {
        try {
            const u = new URL(rawBaseUrl);
            if (u.protocol === 'https:' || (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) {
                baseUrl = u.href.replace(/\/+$/, '');
            }
        } catch {}
    }

    return {
        enabled,
        provider,
        apiKey,
        model,
        baseUrl,
        configured: Boolean(apiKey),
        timeoutMs: clampInt(env.AI_TIMEOUT_MS, { defaultValue: 12000, min: 2000, max: 30000 }),
        maxOutputTokens: clampInt(env.AI_MAX_OUTPUT_TOKENS, { defaultValue: 400, min: 64, max: 600 }),
        sessionMaxTurns: clampInt(env.AI_SESSION_MAX_TURNS, { defaultValue: 20, min: 2, max: 50 }),
        dailyMaxTurns: clampInt(env.AI_DAILY_MAX_TURNS, { defaultValue: 250, min: 1, max: 100000 }),
        maxMessageChars: 800
    };
}

function toPublicAiStatus(config) {
    return {
        enabled: Boolean(config?.enabled),
        configured: Boolean(config?.configured),
        active: Boolean(config?.enabled && config?.configured),
        provider: config?.provider || 'gemini',
        maxMessageChars: config?.maxMessageChars || 800,
        sessionMaxTurns: config?.sessionMaxTurns || 20
    };
}

module.exports = {
    readAiConfig,
    toPublicAiStatus
};
