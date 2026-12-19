const { stripControlText } = require('./knowledge');

function parseModelJsonResponse(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
        throw new Error('Empty AI response.');
    }
    let text = rawText.trim();
    if (text.startsWith('```')) {
        text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    }
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('AI response JSON root must be an object.');
    }
    return {
        replyText: typeof parsed.replyText === 'string' ? parsed.replyText : '',
        language: ['en', 'te', 'tenglish'].includes(parsed.language) ? parsed.language : 'en',
        extractedBrief: parsed.extractedBrief && typeof parsed.extractedBrief === 'object' ? parsed.extractedBrief : {},
        readyForDraft: Boolean(parsed.readyForDraft)
    };
}

async function callGemini({ apiKey, model, baseUrl, systemPrompt, messages, maxOutputTokens, timeoutMs }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
        const contents = (messages || []).map(msg => ({
            role: msg.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: stripControlText(msg.content, { singleLine: false, maxLength: 1000 }) }]
        }));

        let res;
        try {
            res = await fetch(endpoint, {
                method: 'POST',
                signal: controller.signal,
                headers: {
                    'Content-Type': 'application/json',
                    'x-goog-api-key': apiKey
                },
                body: JSON.stringify({
                    systemInstruction: { parts: [{ text: systemPrompt }] },
                    contents,
                    generationConfig: {
                        temperature: 0.3,
                        maxOutputTokens,
                        responseMimeType: 'application/json'
                    }
                })
            });
        } catch (fetchErr) {
            if (fetchErr && fetchErr.name === 'AbortError') {
                throw new Error('Gemini provider request timed out.');
            }
            throw new Error('Gemini provider network request failed.');
        }

        if (!res.ok) {
            throw new Error(`Gemini provider returned HTTP ${res.status}`);
        }
        const data = await res.json();
        const candidateText = data?.candidates?.[0]?.content?.parts
            ?.map(p => (typeof p?.text === 'string' ? p.text : ''))
            .join('\n') || '';
        return parseModelJsonResponse(candidateText);
    } finally {
        clearTimeout(timer);
    }
}

async function callOpenAiCompatible({ apiKey, model, baseUrl, systemPrompt, messages, maxOutputTokens, timeoutMs }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const endpoint = `${baseUrl}/chat/completions`;
        const chatMessages = [
            { role: 'system', content: systemPrompt },
            ...(messages || []).map(msg => ({
                role: msg.role === 'assistant' ? 'assistant' : 'user',
                content: stripControlText(msg.content, { singleLine: false, maxLength: 1000 })
            }))
        ];

        let res;
        try {
            res = await fetch(endpoint, {
                method: 'POST',
                signal: controller.signal,
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${apiKey}`
                },
                body: JSON.stringify({
                    model,
                    temperature: 0.3,
                    max_tokens: maxOutputTokens,
                    response_format: { type: 'json_object' },
                    messages: chatMessages
                })
            });
        } catch (fetchErr) {
            if (fetchErr && fetchErr.name === 'AbortError') {
                throw new Error('OpenAI-compatible provider request timed out.');
            }
            throw new Error('OpenAI-compatible provider network request failed.');
        }

        if (!res.ok) {
            throw new Error(`OpenAI-compatible provider returned HTTP ${res.status}`);
        }
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content || '';
        return parseModelJsonResponse(content);
    } finally {
        clearTimeout(timer);
    }
}

async function generateAiTurn(config, { systemPrompt, messages }) {
    if (!config?.apiKey) {
        throw new Error('AI provider API key is not configured.');
    }
    const callArgs = {
        apiKey: config.apiKey,
        model: config.model,
        baseUrl: config.baseUrl,
        systemPrompt,
        messages,
        maxOutputTokens: config.maxOutputTokens,
        timeoutMs: config.timeoutMs
    };
    if (config.provider === 'openai') {
        return await callOpenAiCompatible(callArgs);
    }
    return await callGemini(callArgs);
}

module.exports = {
    parseModelJsonResponse,
    generateAiTurn
};
