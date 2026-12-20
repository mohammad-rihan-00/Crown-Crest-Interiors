const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const cookieParser = require('cookie-parser');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const { v2: cloudinary } = require('cloudinary');
const path = require('path');
const fs = require('fs');
const { readAiConfig, toPublicAiStatus } = require('./services/ai/config');
const { calculatePreliminaryEstimate, normalizeCategoryKey, normalizeSpaceType } = require('./services/ai/calculator');
const { buildSystemPrompt, validateExtractedBrief, guardAssistantReply, guardUnauthenticatedPricingReply, stripControlText } = require('./services/ai/knowledge');
const { generateAiTurn } = require('./services/ai/provider');
const { readMetaConfig, toPublicMetaStatus } = require('./services/meta/config');
const { verifyMetaSignature, verifyWebhookChallenge, extractWhatsappEvents, extractInstagramEvents } = require('./services/meta/webhook');
const { fetchSafeMetaBinary } = require('./services/meta/media');
const { resolveWhatsappMediaUrl, sendWhatsappTextMessage, sendInstagramTextMessage } = require('./services/meta/graph');

// Load environment variables safely (staging loads .env.staging first when APP_ENV=staging)
const RAW_APP_ENV = (process.env.APP_ENV || '').trim().toLowerCase();
const stagingEnvPath = path.join(__dirname, '.env.staging');
const envPath = path.join(__dirname, '.env');
if (typeof process.loadEnvFile === 'function') {
    if (RAW_APP_ENV === 'staging' && fs.existsSync(stagingEnvPath)) {
        process.loadEnvFile(stagingEnvPath);
    } else if (fs.existsSync(envPath)) {
        process.loadEnvFile(envPath);
    }
}

const APP_ENV = (process.env.APP_ENV || '').trim().toLowerCase();
const IS_STAGING = APP_ENV === 'staging';
const STAGING_DB_NAME = 'crown_crest_staging';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const ADMIN_FALLBACK_PIN = IS_PRODUCTION ? '' : (process.env.ADMIN_PIN || '');
const RAW_JWT_SECRET = process.env.JWT_SECRET || '';

if (IS_PRODUCTION) {
    if (!RAW_JWT_SECRET || RAW_JWT_SECRET.length < 32) {
        console.error('❌ FATAL: JWT_SECRET must be set and at least 32 characters in production.');
        process.exit(1);
    }
    if (!ADMIN_PASSWORD_HASH) {
        console.error('❌ FATAL: ADMIN_PASSWORD_HASH must be set in production.');
        process.exit(1);
    }
}

const JWT_SECRET = RAW_JWT_SECRET || crypto.randomBytes(32).toString('hex');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '763971196871-4p5kftg4ljjdu542ir5pqjmr6l2c13ti.apps.googleusercontent.com';
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// ==========================================
// CONFIGURATION (loaded from .env / environment variables)
// ==========================================
const MONGO_URI = process.env.MONGO_URI || '';
const MONGO_URI_STAGING = process.env.MONGO_URI_STAGING || '';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || '';
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD || '';

const CLOUDINARY_CLOUD_NAME_REGEX = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
const RAW_CLOUDINARY_CLOUD_NAME = String(process.env.CLOUDINARY_CLOUD_NAME || '').trim();
const CLOUDINARY_CLOUD_NAME = CLOUDINARY_CLOUD_NAME_REGEX.test(RAW_CLOUDINARY_CLOUD_NAME) ? RAW_CLOUDINARY_CLOUD_NAME : '';
const CLOUDINARY_API_KEY = String(process.env.CLOUDINARY_API_KEY || '').trim();
const CLOUDINARY_API_SECRET = String(process.env.CLOUDINARY_API_SECRET || '').trim();
const IS_CLOUDINARY_CONFIGURED = Boolean(CLOUDINARY_CLOUD_NAME && CLOUDINARY_API_KEY && CLOUDINARY_API_SECRET);
const CLOUDINARY_ENV_FOLDER = IS_STAGING ? 'staging' : (IS_PRODUCTION ? 'production' : 'development');
const CLOUDINARY_BASE_FOLDER = `crown-and-crest/${CLOUDINARY_ENV_FOLDER}`;
const CLOUDINARY_CSP_SOURCE = CLOUDINARY_CLOUD_NAME ? `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/` : '';

if (IS_CLOUDINARY_CONFIGURED) {
    cloudinary.config({
        cloud_name: CLOUDINARY_CLOUD_NAME,
        api_key: CLOUDINARY_API_KEY,
        api_secret: CLOUDINARY_API_SECRET,
        secure: true
    });
    console.log(`☁️  Cloudinary Media Storage Enabled (folder root: ${CLOUDINARY_BASE_FOLDER})`);
}
// ==========================================

function extractMongoDbName(uri) {
    if (typeof uri !== 'string' || !uri.trim()) return null;
    const match = /^mongodb(?:\+srv)?:\/\/[^/?]+(?:\/([^?]*))?/i.exec(uri.trim());
    if (!match) return undefined;
    try {
        return decodeURIComponent(match[1] || '').trim();
    } catch {
        return undefined;
    }
}

if (IS_STAGING) {
    if (!MONGO_URI_STAGING) {
        console.error(`❌ FATAL: APP_ENV=staging requires MONGO_URI_STAGING targeting "${STAGING_DB_NAME}". Refusing to fall back to MONGO_URI.`);
        process.exit(1);
    }
    if (MONGO_URI && MONGO_URI_STAGING.trim() === MONGO_URI.trim()) {
        console.error('❌ FATAL: MONGO_URI_STAGING cannot match production MONGO_URI.');
        process.exit(1);
    }
    const parsedStagingDb = extractMongoDbName(MONGO_URI_STAGING);
    if (parsedStagingDb === undefined) {
        console.error('❌ FATAL: MONGO_URI_STAGING must be a valid mongodb:// or mongodb+srv:// connection URI.');
        process.exit(1);
    }
    if (parsedStagingDb && parsedStagingDb !== STAGING_DB_NAME) {
        console.error(`❌ FATAL: MONGO_URI_STAGING specifies database "${parsedStagingDb}", expected "${STAGING_DB_NAME}".`);
        process.exit(1);
    }
}

app.set('trust proxy', 1);
app.disable('x-powered-by');
mongoose.set('sanitizeFilter', true);

app.use(helmet({
    strictTransportSecurity: IS_PRODUCTION ? { maxAge: 31536000, includeSubDomains: true } : false,
    xContentTypeOptions: true,
    xFrameOptions: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    crossOriginEmbedderPolicy: false,
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            baseUri: ["'self'"],
            objectSrc: ["'none'"],
            frameAncestors: ["'none'"],
            formAction: ["'self'"],
            // Phase 1 compatibility: inline scripts/handlers and Tailwind Play CDN require 'unsafe-inline'
            // until scripts and CSS are externalized in Phase 2.
            scriptSrc: [
                "'self'",
                "'unsafe-inline'",
                'https://cdn.tailwindcss.com',
                'https://accounts.google.com',
                'https://www.googletagmanager.com'
            ],
            scriptSrcAttr: ["'unsafe-inline'"],
            styleSrc: [
                "'self'",
                "'unsafe-inline'",
                'https://fonts.googleapis.com',
                'https://accounts.google.com'
            ],
            fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
            imgSrc: [
                "'self'",
                'data:',
                'blob:',
                ...(CLOUDINARY_CSP_SOURCE ? [CLOUDINARY_CSP_SOURCE] : []),
                'https://*.googleusercontent.com',
                'https://www.googletagmanager.com',
                'https://www.google-analytics.com',
                'https://www.google.com',
                'https://www.google.co.in'
            ],
            connectSrc: [
                "'self'",
                'https://accounts.google.com',
                'https://www.googletagmanager.com',
                'https://www.google-analytics.com',
                'https://*.google-analytics.com',
                'https://analytics.google.com',
                'https://*.analytics.google.com',
                'https://www.google.com',
                'https://stats.g.doubleclick.net'
            ],
            frameSrc: ["'self'", 'https://accounts.google.com'],
            upgradeInsecureRequests: IS_PRODUCTION ? [] : null
        }
    }
}));

app.use((req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    next();
});

function parseExactOrigin(headerValue) {
    if (typeof headerValue !== 'string' || !headerValue.trim()) return null;
    try {
        const parsed = new URL(headerValue);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
        if (!parsed.origin || parsed.origin === 'null') return null;
        return parsed.origin;
    } catch {
        return null;
    }
}

const rawAllowedOrigins = [
    'https://crownandcrestinteriors.in',
    'https://www.crownandcrestinteriors.in'
];
if (!IS_PRODUCTION) {
    rawAllowedOrigins.push(
        'http://localhost:3000',
        'http://127.0.0.1:3000',
        `http://localhost:${PORT}`,
        `http://127.0.0.1:${PORT}`
    );
}
if (process.env.RENDER_EXTERNAL_URL) {
    rawAllowedOrigins.push(process.env.RENDER_EXTERNAL_URL);
}
const envAllowedOrigins = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
const ALLOWED_ORIGINS = new Set(
    [...rawAllowedOrigins, ...envAllowedOrigins]
        .map(parseExactOrigin)
        .filter(Boolean)
);

app.use(cors({
    origin: (origin, callback) => {
        if (!origin) return callback(null, true);
        const exactOrigin = parseExactOrigin(origin);
        if (exactOrigin && ALLOWED_ORIGINS.has(exactOrigin)) {
            return callback(null, true);
        }
        return callback(null, false);
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token', 'X-Tracking-Token'],
    credentials: true
}));

app.use(cookieParser());

const JWT_ISSUER = 'crown-crest';
const CLIENT_JWT_AUDIENCE = 'client';
const ADMIN_JWT_AUDIENCE = 'admin';
const CLIENT_SESSION_COOKIE = 'cc_client_session';
const ADMIN_SESSION_COOKIE = 'cc_admin_session';
const ANON_BINDING_COOKIE = 'cc_anon_id';
const ADMIN_ANON_BINDING_COOKIE = 'cc_admin_anon_id';
const CLIENT_CSRF_COOKIE = IS_PRODUCTION ? '__Host-cc_csrf' : 'cc_csrf';
const ADMIN_CSRF_COOKIE = 'cc_admin_csrf';
const CHAT_SESSION_COOKIE = IS_PRODUCTION ? '__Host-cc_chat_sid' : 'cc_chat_sid';
const CLIENT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const CSRF_TOKEN_REGEX = /^([a-f0-9]{32})\.([a-f0-9]{64})$/;
const ANON_ID_REGEX = /^[a-f0-9]{32}$/;
const CHAT_TOKEN_REGEX = /^[a-f0-9]{32}$/;

const CSRF_SECRET = crypto
    .createHmac('sha256', JWT_SECRET)
    .update('csrf-token-binding-v1')
    .digest();

function clientSessionCookieOpts(maxAge = CLIENT_SESSION_TTL_MS) {
    return { httpOnly: true, secure: IS_PRODUCTION, sameSite: 'lax', path: '/', maxAge };
}

function adminSessionCookieOpts(maxAge = ADMIN_SESSION_TTL_MS) {
    return { httpOnly: true, secure: IS_PRODUCTION, sameSite: 'strict', path: '/api/admin', maxAge };
}

function anonBindingCookieOpts(maxAge = CLIENT_SESSION_TTL_MS) {
    return { httpOnly: true, secure: IS_PRODUCTION, sameSite: 'lax', path: '/', maxAge };
}

function adminAnonBindingCookieOpts(maxAge = ADMIN_SESSION_TTL_MS) {
    return { httpOnly: true, secure: IS_PRODUCTION, sameSite: 'strict', path: '/api/admin', maxAge };
}

function clientCsrfCookieOpts(maxAge = CLIENT_SESSION_TTL_MS) {
    return { httpOnly: false, secure: IS_PRODUCTION, sameSite: 'lax', path: '/', maxAge };
}

function adminCsrfCookieOpts(maxAge = ADMIN_SESSION_TTL_MS) {
    return { httpOnly: false, secure: IS_PRODUCTION, sameSite: 'strict', path: '/api/admin', maxAge };
}

function chatSessionCookieOpts(maxAge = CLIENT_SESSION_TTL_MS) {
    return { httpOnly: true, secure: IS_PRODUCTION, sameSite: 'lax', path: '/', maxAge };
}

function clearCookieWithOpts(res, name, opts) {
    const { maxAge, expires, ...clearOpts } = opts;
    res.clearCookie(name, clearOpts);
}

function computeCsrfMac(bindingId, nonce) {
    return crypto
        .createHmac('sha256', CSRF_SECRET)
        .update(`${bindingId}.${nonce}`)
        .digest('hex');
}

function issueSignedCsrfToken(bindingId) {
    const nonce = crypto.randomBytes(16).toString('hex');
    return `${nonce}.${computeCsrfMac(bindingId, nonce)}`;
}

function verifySignedCsrfValue(token, bindingId) {
    if (typeof token !== 'string' || typeof bindingId !== 'string' || !bindingId) return false;
    const match = CSRF_TOKEN_REGEX.exec(token);
    if (!match) return false;
    const [, nonce, sig] = match;
    const expected = computeCsrfMac(bindingId, nonce);
    const sigBuf = Buffer.from(sig, 'hex');
    const expBuf = Buffer.from(expected, 'hex');
    return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
}

function getOrIssueCsrfForBinding(res, reqCookieVal, bindingId, cookieName, cookieOpts) {
    if (reqCookieVal && verifySignedCsrfValue(reqCookieVal, bindingId)) {
        return reqCookieVal;
    }
    const fresh = issueSignedCsrfToken(bindingId);
    res.cookie(cookieName, fresh, cookieOpts);
    return fresh;
}

function signClientJwt(claims) {
    const sid = crypto.randomBytes(16).toString('hex');
    const token = jwt.sign(
        { ...claims, sid },
        JWT_SECRET,
        { expiresIn: '7d', issuer: JWT_ISSUER, audience: CLIENT_JWT_AUDIENCE }
    );
    return { sid, token };
}

function signAdminJwt() {
    const sid = crypto.randomBytes(16).toString('hex');
    const token = jwt.sign(
        { role: 'admin', sid },
        JWT_SECRET,
        { expiresIn: '12h', issuer: JWT_ISSUER, audience: ADMIN_JWT_AUDIENCE }
    );
    return { sid, token };
}

function verifyClientJwt(token, { ignoreExpiration = false } = {}) {
    if (typeof token !== 'string' || !token.trim()) return null;
    try {
        const decoded = jwt.verify(token, JWT_SECRET, {
            issuer: JWT_ISSUER,
            audience: CLIENT_JWT_AUDIENCE,
            ignoreExpiration
        });
        if (!decoded || typeof decoded.sid !== 'string' || !decoded.sid || !decoded.email) return null;
        return decoded;
    } catch {
        return null;
    }
}

function verifyAdminJwt(token, { ignoreExpiration = false } = {}) {
    if (typeof token !== 'string' || !token.trim()) return null;
    try {
        const decoded = jwt.verify(token, JWT_SECRET, {
            issuer: JWT_ISSUER,
            audience: ADMIN_JWT_AUDIENCE,
            ignoreExpiration
        });
        if (!decoded || decoded.role !== 'admin' || typeof decoded.sid !== 'string' || !decoded.sid) return null;
        return decoded;
    } catch {
        return null;
    }
}

function requireTrustedOrigin(req, res, next) {
    const rawOrigin = req.get('origin');
    if (rawOrigin !== undefined) {
        const parsedOrigin = parseExactOrigin(rawOrigin);
        if (!parsedOrigin || !ALLOWED_ORIGINS.has(parsedOrigin)) {
            return res.status(403).json({ success: false, error: 'Origin not allowed.' });
        }
        return next();
    }
    const rawReferer = req.get('referer');
    const parsedRefererOrigin = parseExactOrigin(rawReferer);
    if (!parsedRefererOrigin || !ALLOWED_ORIGINS.has(parsedRefererOrigin)) {
        return res.status(403).json({ success: false, error: 'Missing or invalid request origin.' });
    }
    return next();
}

function requireSignedCsrf(bindingMode) {
    return (req, res, next) => {
        const isAdminScope = bindingMode === 'admin' || bindingMode === 'anon-admin' || bindingMode === 'admin-logout';
        const cookieName = isAdminScope ? ADMIN_CSRF_COOKIE : CLIENT_CSRF_COOKIE;
        const headerToken = req.get('x-csrf-token') || '';
        const cookieToken = req.cookies?.[cookieName] || '';

        if (!CSRF_TOKEN_REGEX.test(headerToken) || !CSRF_TOKEN_REGEX.test(cookieToken)) {
            return res.status(403).json({ success: false, error: 'Invalid or missing CSRF token.' });
        }

        const headerBuf = Buffer.from(headerToken, 'utf8');
        const cookieBuf = Buffer.from(cookieToken, 'utf8');
        if (headerBuf.length !== cookieBuf.length || !crypto.timingSafeEqual(headerBuf, cookieBuf)) {
            return res.status(403).json({ success: false, error: 'Invalid or missing CSRF token.' });
        }

        const rawClientAnon = req.cookies?.[ANON_BINDING_COOKIE] || '';
        const validClientAnon = ANON_ID_REGEX.test(rawClientAnon) ? rawClientAnon : '';
        const rawAdminAnon = req.cookies?.[ADMIN_ANON_BINDING_COOKIE] || '';
        const validAdminAnon = ANON_ID_REGEX.test(rawAdminAnon) ? rawAdminAnon : '';
        let bindingId = '';

        if (bindingMode === 'client') {
            bindingId = req.clientUser?.sid || '';
        } else if (bindingMode === 'admin') {
            bindingId = req.adminUser?.sid || '';
        } else if (bindingMode === 'anon-client') {
            bindingId = validClientAnon;
        } else if (bindingMode === 'anon-admin') {
            bindingId = validAdminAnon;
        } else if (bindingMode === 'client-or-anon') {
            const validClient = verifyClientJwt(req.cookies?.[CLIENT_SESSION_COOKIE]);
            bindingId = validClient ? validClient.sid : validClientAnon;
        } else if (bindingMode === 'client-logout') {
            const usableClient = verifyClientJwt(req.cookies?.[CLIENT_SESSION_COOKIE], { ignoreExpiration: true });
            bindingId = usableClient ? usableClient.sid : validClientAnon;
        } else if (bindingMode === 'admin-logout') {
            const usableAdmin = verifyAdminJwt(req.cookies?.[ADMIN_SESSION_COOKIE], { ignoreExpiration: true });
            bindingId = usableAdmin ? usableAdmin.sid : validAdminAnon;
        }

        if (!bindingId || !verifySignedCsrfValue(headerToken, bindingId)) {
            return res.status(403).json({ success: false, error: 'Invalid or missing CSRF token.' });
        }

        return next();
    };
}

function rejectIfClientAuthenticated(req, res, next) {
    const validClient = verifyClientJwt(req.cookies?.[CLIENT_SESSION_COOKIE]);
    if (validClient) {
        return res.status(409).json({
            success: false,
            error: 'Already signed in. Please log out before signing in with a different account.'
        });
    }
    return next();
}

function rejectIfAdminAuthenticated(req, res, next) {
    const validAdmin = verifyAdminJwt(req.cookies?.[ADMIN_SESSION_COOKIE]);
    if (validAdmin) {
        return res.status(409).json({
            success: false,
            error: 'Admin session already active. Log out before signing in again.'
        });
    }
    return next();
}

app.use((req, res, next) => {
    console.log(`[REQUEST] ${req.method} ${req.path}`);
    next();
});

function createRateLimiter({ windowMs, limit, errorMessage, skipSuccessfulRequests = false }) {
    return rateLimit({
        windowMs,
        limit,
        standardHeaders: 'draft-8',
        legacyHeaders: false,
        skipSuccessfulRequests,
        message: { success: false, error: errorMessage }
    });
}

const adminLoginLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    skipSuccessfulRequests: true,
    errorMessage: 'Too many failed login attempts. Try again in 15 minutes.'
});

const authLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 15,
    errorMessage: 'Too many authentication attempts. Please try again later.'
});

const leadWriteLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    errorMessage: 'Too many submissions received. Please wait a few minutes before trying again.'
});

const trackLookupLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    errorMessage: 'Too many project status lookups. Please try again later.'
});

const trackMediaLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    limit: 120,
    errorMessage: 'Too many site progress media requests. Please try again later.'
});

const chatSessionLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    limit: 20,
    errorMessage: 'Too many chat session requests. Please try again shortly.'
});

const chatBurstLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    limit: 10,
    errorMessage: 'You are sending messages too quickly. Please pause a moment or continue on WhatsApp.'
});

const chatHourlyLimiter = createRateLimiter({
    windowMs: 60 * 60 * 1000,
    limit: 60,
    errorMessage: 'Hourly chat message limit reached. Please use our Estimator page or WhatsApp studio.'
});

const metaWebhookLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    limit: 120,
    errorMessage: 'Webhook rate limit exceeded.'
});

const ALLOWED_STATUSES = new Set(['New', 'Contacted', 'Quoted', 'Closed']);
const ALLOWED_DRAFT_STATUSES = new Set(['PendingApproval', 'Approved', 'Rejected', 'Sent']);
const ALLOWED_CHAT_CHANNELS = new Set(['web', 'whatsapp', 'instagram']);
const ALLOWED_PORTFOLIO_CATEGORIES = new Set(['living', 'kitchen', 'bedroom', 'dining']);
const ALLOWED_VISIT_SLOTS = new Set([
    'Morning (10:30 AM – 1:00 PM)',
    'Afternoon (2:30 PM – 5:00 PM)',
    'Evening (5:30 PM – 7:30 PM)'
]);
const ALLOWED_FINISH_TIERS = new Set([
    'Essential Laminate',
    'Premium Acrylic & BWP',
    'Luxury Turnkey'
]);

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_CHAR_REGEX = /^[+\d][\d\s\-().]{6,19}$/;
const REFERENCE_ID_REGEX = /^CC-\d{6}$/;
const PORTFOLIO_ID_REGEX = /^PR-\d{6}$/;
const DRAFT_ID_REGEX = /^QD-\d{6}$/;
const CHAT_SESSION_ID_REGEX = /^CS-[A-F0-9]{16}$/;
const TRACKING_TOKEN_REGEX = /^[A-Za-z0-9_-]{32,128}$/;
const TRACKING_HASH_REGEX = /^[a-f0-9]{64}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MAX_FLOORPLAN_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_UPLOAD_BYTES = 3 * 1024 * 1024;
const ALLOWED_FLOORPLAN_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'application/pdf']);
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp']);

function generateReferenceId(prefix) {
    return `${prefix}-${crypto.randomInt(100000, 1000000)}`;
}

function hashTrackingToken(rawToken) {
    return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function issueTrackingTokenPair() {
    const rawToken = crypto.randomBytes(32).toString('base64url');
    return {
        rawToken,
        trackingTokenHash: hashTrackingToken(rawToken),
        issuedAt: new Date()
    };
}

function verifyTrackingTokenHash(rawToken, expectedHashHex) {
    if (typeof rawToken !== 'string' || typeof expectedHashHex !== 'string') return false;
    if (!TRACKING_TOKEN_REGEX.test(rawToken) || !TRACKING_HASH_REGEX.test(expectedHashHex)) return false;
    const actualBuf = Buffer.from(hashTrackingToken(rawToken), 'hex');
    const expectedBuf = Buffer.from(expectedHashHex, 'hex');
    return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function buildTrackingPath(inquiryId, rawToken) {
    return `/track?id=${encodeURIComponent(inquiryId)}#token=${encodeURIComponent(rawToken)}`;
}

function toPublicAdminLead(doc) {
    const obj = doc && typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
    const hasTrackingToken = Boolean(obj.trackingTokenHash);
    const hasCloudinaryFloorPlan = Boolean(obj.floorPlanPublicId);
    const hasLegacyFloorPlan = typeof obj.floorPlanData === 'string' && /^data:/i.test(obj.floorPlanData.trim());
    const hasFloorPlan = hasCloudinaryFloorPlan || hasLegacyFloorPlan;
    const floorPlanAccessUrl = hasFloorPlan && obj.id ? `/api/admin/inquiries/${obj.id}/floorplan` : '';
    const rawPhotos = Array.isArray(obj.progressPhotos) ? obj.progressPhotos : [];
    const safePhotos = rawPhotos
        .map((ph, idx) => serializeProgressPhoto(ph, { inquiryId: obj.id, index: idx, accessScope: 'admin' }))
        .filter(Boolean);

    delete obj.trackingTokenHash;
    delete obj.__v;
    delete obj.floorPlanPublicId;
    delete obj.floorPlanDeliveryType;
    delete obj.floorPlanFormat;

    if (hasCloudinaryFloorPlan) {
        obj.floorPlanData = floorPlanAccessUrl;
    }
    obj.hasFloorPlan = hasFloorPlan;
    obj.floorPlanAccessUrl = floorPlanAccessUrl;
    obj.progressPhotos = safePhotos;
    return { ...obj, hasTrackingToken };
}

function toPublicPortfolioItem(doc) {
    const obj = doc && typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
    const safeUrl = signPortfolioImageUrl(obj);
    delete obj.__v;
    delete obj.imagePublicId;
    delete obj.imageResourceType;
    delete obj.imageDeliveryType;
    return { ...obj, imageData: safeUrl };
}

function mimeToExtension(mime) {
    if (mime === 'image/png') return 'png';
    if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpg';
    if (mime === 'image/webp') return 'webp';
    if (mime === 'application/pdf') return 'pdf';
    return '';
}

function uploadBufferToCloudinary({ buffer, mime, category, accessType = 'authenticated' }) {
    if (!IS_CLOUDINARY_CONFIGURED) {
        return Promise.reject(new Error('Cloudinary storage is not configured.'));
    }
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        return Promise.reject(new Error('Empty media buffer cannot be uploaded.'));
    }
    const resourceType = mime === 'application/pdf' ? 'raw' : 'image';
    const ext = mimeToExtension(mime);
    const randomStem = crypto.randomBytes(16).toString('hex');
    const publicIdName = resourceType === 'raw' && ext ? `${randomStem}.${ext}` : randomStem;
    const folder = `${CLOUDINARY_BASE_FOLDER}/${category}`;

    return new Promise((resolve, reject) => {
        const uploadOpts = {
            folder,
            public_id: publicIdName,
            resource_type: resourceType,
            type: accessType,
            overwrite: false,
            unique_filename: false
        };
        if (resourceType === 'image' && ext) {
            uploadOpts.format = ext;
        }
        const stream = cloudinary.uploader.upload_stream(uploadOpts, (err, result) => {
            if (err || !result || !result.public_id) {
                return reject(new Error(err?.message || 'Cloudinary upload failed.'));
            }
            return resolve({
                url: result.secure_url || '',
                publicId: result.public_id,
                resourceType: result.resource_type === 'raw' ? 'raw' : 'image',
                deliveryType: accessType,
                format: result.format || ext,
                version: result.version || null,
                mime
            });
        });
        stream.end(buffer);
    });
}

async function destroyCloudinaryAsset({ publicId, resourceType = 'image', type = 'authenticated' }) {
    if (!IS_CLOUDINARY_CONFIGURED || !publicId) return { skipped: true };
    const safeResourceType = resourceType === 'raw' ? 'raw' : 'image';
    const safeDeliveryType = type === 'upload' ? 'upload' : (type === 'private' ? 'private' : 'authenticated');
    try {
        const res = await cloudinary.uploader.destroy(String(publicId), {
            resource_type: safeResourceType,
            type: safeDeliveryType,
            invalidate: true
        });
        return { ok: true, result: res };
    } catch (err) {
        console.error(`[CLOUDINARY DESTROY ERROR] (${safeResourceType}/${safeDeliveryType}):`, err.message);
        return { ok: false, error: err.message };
    }
}

function serializeProgressPhoto(ph, { inquiryId, index, accessScope = 'track' } = {}) {
    if (!ph || !inquiryId || !Number.isInteger(index) || index < 0) return null;
    if (ph.publicId) {
        if (!IS_CLOUDINARY_CONFIGURED) return null;
        const proxyPath = accessScope === 'admin'
            ? `/api/admin/inquiries/${encodeURIComponent(inquiryId)}/photos/${index}`
            : `/api/track/${encodeURIComponent(inquiryId)}/photos/${index}`;
        return {
            photoIndex: index,
            imageData: proxyPath,
            caption: ph.caption || 'Site Update',
            uploadedAt: ph.uploadedAt
        };
    }
    if (typeof ph.imageData === 'string' && /^data:image\/(?:png|jpeg|jpg|webp);base64,/i.test(ph.imageData.trim())) {
        return {
            photoIndex: index,
            imageData: ph.imageData.trim(),
            caption: ph.caption || 'Site Update',
            uploadedAt: ph.uploadedAt
        };
    }
    return null;
}

function signPortfolioImageUrl(item) {
    if (!item) return '';
    if (item.imagePublicId) {
        if (!CLOUDINARY_CLOUD_NAME) return '';
        const expectedPrefix = `https://res.cloudinary.com/${CLOUDINARY_CLOUD_NAME}/`;
        if (typeof item.imageData === 'string' && item.imageData.startsWith(expectedPrefix)) {
            return item.imageData;
        }
        return cloudinary.url(String(item.imagePublicId), {
            resource_type: item.imageResourceType === 'raw' ? 'raw' : 'image',
            type: item.imageDeliveryType === 'authenticated' ? 'authenticated' : 'upload',
            sign_url: item.imageDeliveryType === 'authenticated',
            secure: true
        });
    }
    if (typeof item.imageData === 'string' && /^data:image\/(?:png|jpeg|jpg|webp);base64,/i.test(item.imageData.trim())) {
        return item.imageData.trim();
    }
    return '';
}

function getSignedCloudinaryDownloadUrl({ publicId, resourceType = 'image', deliveryType = 'authenticated', format = '', attachment = true }, ttlSeconds = 120) {
    if (!IS_CLOUDINARY_CONFIGURED || !publicId) return '';
    const safeResourceType = resourceType === 'raw' ? 'raw' : 'image';
    const safeFormat = safeResourceType === 'raw' ? '' : (format || '');
    const expiresAt = Math.floor(Date.now() / 1000) + ttlSeconds;
    return cloudinary.utils.private_download_url(String(publicId), safeFormat, {
        resource_type: safeResourceType,
        type: deliveryType === 'upload' ? 'upload' : 'authenticated',
        attachment: Boolean(attachment),
        expires_at: expiresAt
    });
}

function detectImageMimeFromBuffer(buf) {
    if (matchesMagicSignature('image/png', buf)) return 'image/png';
    if (matchesMagicSignature('image/jpeg', buf)) return 'image/jpeg';
    if (matchesMagicSignature('image/webp', buf)) return 'image/webp';
    return '';
}

async function authenticateTrackerInquiry(req, projection) {
    const code = String(req.params.id || '').trim().toUpperCase();
    if (!REFERENCE_ID_REGEX.test(code)) {
        return { ok: false, status: 400, error: 'Invalid project reference ID format.' };
    }
    const rawToken = String(req.get('x-tracking-token') || req.query?.token || '').trim();
    if (!rawToken) {
        return {
            ok: false,
            status: 401,
            error: 'A valid project tracking link with access token is required.'
        };
    }
    if (!TRACKING_TOKEN_REGEX.test(rawToken)) {
        return { ok: false, status: 403, error: 'Invalid or expired project tracking link.' };
    }

    const project = await Inquiry.findOne({ id: code }, projection);
    if (!project || !project.trackingTokenHash || !verifyTrackingTokenHash(rawToken, project.trackingTokenHash)) {
        return { ok: false, status: 403, error: 'Invalid or expired project tracking link.' };
    }
    return { ok: true, code, project };
}

async function fetchUpstreamCloudinaryBuffer(signedUrl, assetLabel) {
    let upstream;
    try {
        upstream = await fetch(signedUrl);
    } catch {
        return { ok: false, status: 502, error: `Could not reach cloud storage for ${assetLabel}.` };
    }
    if (upstream.status === 404) {
        return { ok: false, status: 404, error: `${assetLabel} not found in cloud storage.` };
    }
    if (!upstream.ok) {
        return { ok: false, status: 502, error: `Could not retrieve ${assetLabel} from cloud storage.` };
    }
    try {
        const buffer = Buffer.from(await upstream.arrayBuffer());
        return {
            ok: true,
            buffer,
            contentType: String(upstream.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
        };
    } catch {
        return { ok: false, status: 502, error: `Interrupted transfer reading ${assetLabel} from cloud storage.` };
    }
}

async function streamProgressPhotoResponse(res, project, photoIndexParam) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const indexStr = String(photoIndexParam || '').trim();
    if (!/^\d{1,4}$/.test(indexStr)) {
        return res.status(400).json({ success: false, error: 'Invalid site photo index.' });
    }
    const photoIdx = Number(indexStr);
    const photos = Array.isArray(project?.progressPhotos) ? project.progressPhotos : [];
    const photo = photos[photoIdx];
    if (!photo || (!photo.publicId && !photo.imageData)) {
        return res.status(404).json({ success: false, error: 'Site progress photo not found.' });
    }

    if (photo.publicId) {
        if (!IS_CLOUDINARY_CONFIGURED) {
            return res.status(503).json({ success: false, error: 'Cloud media storage is not configured.' });
        }
        const signedUrl = getSignedCloudinaryDownloadUrl({
            publicId: photo.publicId,
            resourceType: photo.resourceType || 'image',
            deliveryType: photo.deliveryType || 'authenticated',
            format: photo.format || '',
            attachment: false
        }, 60);
        if (!signedUrl) {
            return res.status(500).json({ success: false, error: 'Could not prepare site progress photo download.' });
        }

        const fetched = await fetchUpstreamCloudinaryBuffer(signedUrl, 'site progress photo');
        if (!fetched.ok) {
            return res.status(fetched.status).json({ success: false, error: fetched.error });
        }

        const fileBuf = fetched.buffer;
        const magicMime = detectImageMimeFromBuffer(fileBuf);
        const resolvedMime = magicMime || (ALLOWED_IMAGE_MIMES.has(fetched.contentType) ? fetched.contentType : '');
        if (!resolvedMime || !matchesMagicSignature(resolvedMime, fileBuf)) {
            return res.status(502).json({ success: false, error: 'Retrieved cloud photo did not match an allowed image format.' });
        }

        const ext = mimeToExtension(resolvedMime) || 'jpg';
        res.setHeader('Content-Type', resolvedMime);
        res.setHeader('Content-Disposition', `inline; filename="progress-${project.id}-${photoIdx}.${ext}"`);
        return res.status(200).send(fileBuf);
    }

    const legacyCheck = validateBinaryDataUri(photo.imageData, {
        allowedMimes: ALLOWED_IMAGE_MIMES,
        maxBytes: MAX_IMAGE_UPLOAD_BYTES,
        label: 'Progress photo'
    });
    if (!legacyCheck.ok || !legacyCheck.buffer) {
        return res.status(404).json({ success: false, error: 'Site progress photo payload is invalid or unavailable.' });
    }
    const ext = mimeToExtension(legacyCheck.mime) || 'jpg';
    res.setHeader('Content-Type', legacyCheck.mime);
    res.setHeader('Content-Disposition', `inline; filename="progress-${project.id}-${photoIdx}.${ext}"`);
    return res.status(200).send(legacyCheck.buffer);
}

function stripHeaderControlChars(str) {
    return str.replace(/[\x00-\x1F\x7F]/g, '').trim();
}

function readStringField(value, { required = false, minLength = 0, maxLength = 255, singleLine = false, fieldName = 'Input' } = {}) {
    if (value === undefined || value === null || value === '') {
        if (required) return { ok: false, error: `${fieldName} is required.` };
        return { ok: true, value: '' };
    }
    if (typeof value !== 'string') {
        return { ok: false, error: `${fieldName} must be text.` };
    }
    const normalized = singleLine ? stripHeaderControlChars(value) : value.trim();
    if (required && !normalized) {
        return { ok: false, error: `${fieldName} is required.` };
    }
    if (normalized.length < minLength) {
        return { ok: false, error: `${fieldName} must be at least ${minLength} characters.` };
    }
    if (normalized.length > maxLength) {
        return { ok: false, error: `${fieldName} exceeds maximum length of ${maxLength} characters.` };
    }
    return { ok: true, value: normalized };
}

function validatePhoneField(value, { required = true, fieldName = 'Phone number' } = {}) {
    const strCheck = readStringField(value, { required, maxLength: 20, singleLine: true, fieldName });
    if (!strCheck.ok) return strCheck;
    if (!strCheck.value) return strCheck;
    const digits = strCheck.value.replace(/\D/g, '');
    if (!PHONE_CHAR_REGEX.test(strCheck.value) || digits.length < 7 || digits.length > 15) {
        return { ok: false, error: `${fieldName} format is invalid.` };
    }
    return strCheck;
}

function validateEmailField(value, { required = true, fieldName = 'Email' } = {}) {
    const strCheck = readStringField(value, { required, maxLength: 254, singleLine: true, fieldName });
    if (!strCheck.ok) return strCheck;
    if (!strCheck.value) return strCheck;
    const lower = strCheck.value.toLowerCase();
    if (!EMAIL_REGEX.test(lower)) {
        return { ok: false, error: `Please enter a valid ${fieldName.toLowerCase()}.` };
    }
    return { ok: true, value: lower };
}

function sanitizeFilename(name) {
    const strCheck = readStringField(name, { required: false, maxLength: 120, singleLine: true, fieldName: 'File name' });
    if (!strCheck.ok || !strCheck.value) return '';
    return path.basename(strCheck.value).replace(/\.\./g, '_').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 120);
}

function matchesMagicSignature(declaredMime, buf) {
    if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
    if (declaredMime === 'image/png') {
        return buf.length >= 8
            && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47
            && buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A;
    }
    if (declaredMime === 'image/jpeg' || declaredMime === 'image/jpg') {
        return buf.length >= 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF;
    }
    if (declaredMime === 'image/webp') {
        return buf.length >= 12
            && buf.subarray(0, 4).toString('ascii') === 'RIFF'
            && buf.subarray(8, 12).toString('ascii') === 'WEBP';
    }
    if (declaredMime === 'application/pdf') {
        return buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
    }
    return false;
}

function validateBinaryDataUri(dataUri, { allowedMimes, maxBytes, label = 'File' }) {
    if (dataUri === undefined || dataUri === null || dataUri === '') {
        return { ok: true, value: '', mime: '', buffer: null };
    }
    if (typeof dataUri !== 'string') {
        return { ok: false, error: `${label} payload is invalid.` };
    }
    const match = /^data:([a-z0-9]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUri);
    if (!match) {
        return { ok: false, error: `${label} must be an allowed Base64-encoded PNG, JPG, WEBP${allowedMimes.has('application/pdf') ? ', or PDF' : ''} file.` };
    }
    const declaredMime = match[1].toLowerCase();
    const base64Body = match[2];
    if (!allowedMimes.has(declaredMime)) {
        return { ok: false, error: `${label} file type is not permitted.` };
    }
    const maxBase64Chars = Math.ceil(maxBytes * 4 / 3) + 4;
    if (base64Body.length > maxBase64Chars || base64Body.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64Body)) {
        return { ok: false, error: `${label} data is malformed or exceeds size limit.` };
    }
    const decoded = Buffer.from(base64Body, 'base64');
    if (decoded.length === 0 || decoded.length > maxBytes) {
        return { ok: false, error: `${label} exceeds maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MB).` };
    }
    if (!matchesMagicSignature(declaredMime, decoded)) {
        return { ok: false, error: `${label} file signature does not match an allowed file format.` };
    }
    return { ok: true, value: `data:${declaredMime};base64,${base64Body}`, mime: declaredMime, buffer: decoded };
}

const standardJsonParser = express.json({ limit: '256kb' });
const webhookRawJsonParser = express.raw({ type: 'application/json', limit: '256kb' });
const largeUploadJsonParser = express.json({ limit: '7mb' });
const standardUrlEncodedParser = express.urlencoded({ extended: true, limit: '256kb' });

const LARGE_UPLOAD_PATH_REGEX = /^\/api\/(quotations\/exact-request|admin\/portfolio|admin\/inquiries\/[^/]+\/milestone)\/?$/;
const WEBHOOK_RAW_PATH_REGEX = /^\/api\/webhooks\/(?:whatsapp|instagram)\/?$/;

// Connect to MongoDB (isolated to crown_crest_staging when APP_ENV=staging)
const ACTIVE_MONGO_URI = IS_STAGING ? MONGO_URI_STAGING : MONGO_URI;
const MONGO_CONNECT_OPTS = IS_STAGING
    ? { dbName: STAGING_DB_NAME, serverSelectionTimeoutMS: 5000 }
    : { serverSelectionTimeoutMS: 5000 };
let stagingDbVerified = false;

function requireStagingDbReadyForWrite(req, res, next) {
    if (!IS_STAGING) return next();
    const isDbWrite = req.path.startsWith('/api/')
        && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)
        && !req.path.endsWith('/logout')
        && req.path !== '/api/admin/login';
    if (!isDbWrite) return next();

    const connectedDbName = mongoose.connection.db?.databaseName || mongoose.connection.name || '';
    if (!stagingDbVerified || mongoose.connection.readyState !== 1 || connectedDbName !== STAGING_DB_NAME) {
        return res.status(503).json({
            success: false,
            error: `Staging database (${STAGING_DB_NAME}) is not verified/connected. Write blocked.`
        });
    }
    return next();
}

function verifyMetaWebhookRequest(channel) {
    return (req, res, next) => {
        const metaConfig = readMetaConfig();
        const secret = channel === 'instagram' ? metaConfig.igAppSecret : metaConfig.appSecret;
        const signatureHeader = req.get('x-hub-signature-256');
        if (!signatureHeader) {
            return res.status(401).json({ success: false, error: 'Missing webhook signature.' });
        }
        if (!verifyMetaSignature({ rawBody: req.body, signatureHeader, appSecret: secret })) {
            return res.status(403).json({ success: false, error: 'Invalid webhook signature.' });
        }
        req.metaConfig = metaConfig;
        return next();
    };
}

// Mount split raw-body Meta webhooks strictly BEFORE global JSON parsing
app.get('/api/webhooks/whatsapp', metaWebhookLimiter, (req, res) => {
    const metaConfig = readMetaConfig();
    const check = verifyWebhookChallenge({
        mode: req.query['hub.mode'],
        verifyToken: req.query['hub.verify_token'],
        challenge: req.query['hub.challenge'],
        expectedVerifyToken: metaConfig.verifyToken
    });
    if (!check.ok) {
        return res.status(403).type('text/plain').send('Forbidden');
    }
    return res.status(200).type('text/plain').send(String(check.challenge));
});

app.get('/api/webhooks/instagram', metaWebhookLimiter, (req, res) => {
    const metaConfig = readMetaConfig();
    const check = verifyWebhookChallenge({
        mode: req.query['hub.mode'],
        verifyToken: req.query['hub.verify_token'],
        challenge: req.query['hub.challenge'],
        expectedVerifyToken: metaConfig.verifyToken
    });
    if (!check.ok) {
        return res.status(403).type('text/plain').send('Forbidden');
    }
    return res.status(200).type('text/plain').send(String(check.challenge));
});

app.post('/api/webhooks/whatsapp', metaWebhookLimiter, webhookRawJsonParser, verifyMetaWebhookRequest('whatsapp'), requireStagingDbReadyForWrite, async (req, res) => {
    try {
        if (!req.metaConfig.enabled) {
            return res.status(200).json({ received: true, processed: 0, ignoredReason: 'META_DISABLED' });
        }
        let payload;
        try {
            payload = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '{}');
        } catch {
            return res.status(400).json({ success: false, error: 'Malformed webhook JSON payload.' });
        }
        const events = extractWhatsappEvents(payload);
        const result = await ingestMetaChannelEvents('whatsapp', events, req.metaConfig);
        return res.status(200).json({ received: true, processed: result.processed, deduplicated: result.deduplicated });
    } catch (err) {
        console.error('[WHATSAPP WEBHOOK ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Webhook processing error.' });
    }
});

app.post('/api/webhooks/instagram', metaWebhookLimiter, webhookRawJsonParser, verifyMetaWebhookRequest('instagram'), requireStagingDbReadyForWrite, async (req, res) => {
    try {
        if (!req.metaConfig.enabled) {
            return res.status(200).json({ received: true, processed: 0, ignoredReason: 'META_DISABLED' });
        }
        let payload;
        try {
            payload = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '{}');
        } catch {
            return res.status(400).json({ success: false, error: 'Malformed webhook JSON payload.' });
        }
        const events = extractInstagramEvents(payload, req.metaConfig);
        const result = await ingestMetaChannelEvents('instagram', events, req.metaConfig);
        return res.status(200).json({ received: true, processed: result.processed, deduplicated: result.deduplicated });
    } catch (err) {
        console.error('[INSTAGRAM WEBHOOK ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Webhook processing error.' });
    }
});

app.use((req, res, next) => {
    if (LARGE_UPLOAD_PATH_REGEX.test(req.path) || WEBHOOK_RAW_PATH_REGEX.test(req.path)) {
        return next();
    }
    return standardJsonParser(req, res, next);
});
app.use(standardUrlEncodedParser);
app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
        if (/\.(jpg|jpeg|png|webp|svg|ico|woff2?)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=604800');
        } else {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

app.use(requireStagingDbReadyForWrite);

mongoose.connect(ACTIVE_MONGO_URI, MONGO_CONNECT_OPTS)
    .then(async () => {
        if (IS_STAGING) {
            const actualDbName = mongoose.connection.db?.databaseName || mongoose.connection.name || '';
            if (actualDbName !== STAGING_DB_NAME) {
                stagingDbVerified = false;
                console.error(`❌ FATAL: Staging expected database "${STAGING_DB_NAME}", connected to "${actualDbName}". Closing connection.`);
                await mongoose.disconnect().catch(() => {});
                process.exit(1);
            }
            stagingDbVerified = true;
            await Promise.all([ChatSession.init(), MetaWebhookEvent.init()]).catch(() => {});
            console.log(`✅ Verified MongoDB Staging Database: ${actualDbName}`);
        } else {
            await Promise.all([ChatSession.init(), MetaWebhookEvent.init()]).catch(() => {});
            console.log('✅ Connected to MongoDB Atlas Cloud Vault');
        }
    })
    .catch(err => {
        if (IS_STAGING) {
            stagingDbVerified = false;
            console.error('❌ Staging MongoDB Connection Error:', err.message);
        } else {
            console.error('❌ MongoDB Connection Error (non-blocking):', err.message);
        }
    });

// Mongoose Schema & Model for Quotation Inquiries
const inquirySchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    submittedAt: { type: Date, default: Date.now },
    status: { type: String, default: 'New' },
    name: { type: String, required: true },
    phone: { type: String, required: true },
    location: { type: String, default: 'Anantapur' },
    spaceType: { type: String, required: true },
    budget: { type: String, required: true },
    notes: { type: String, default: '' },
    floorPlanName: { type: String, default: '' },
    floorPlanData: { type: String, default: '' },
    floorPlanPublicId: { type: String, default: '' },
    floorPlanResourceType: { type: String, default: '' },
    floorPlanDeliveryType: { type: String, default: '' },
    floorPlanFormat: { type: String, default: '' },
    floorPlanMime: { type: String, default: '' },
    milestoneStage: { type: Number, default: 1 },
    trackingTokenHash: { type: String, default: '' },
    trackingTokenIssuedAt: { type: Date, default: null },
    progressPhotos: [
        {
            imageData: String,
            publicId: String,
            resourceType: String,
            deliveryType: String,
            format: String,
            mime: String,
            version: Number,
            caption: String,
            uploadedAt: { type: Date, default: Date.now }
        }
    ]
});

const Inquiry = mongoose.model('Inquiry', inquirySchema);

const portfolioSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    title: { type: String, required: true, trim: true },
    category: { type: String, required: true, trim: true },
    dimensions: { type: String, default: '' },
    description: { type: String, required: true, trim: true },
    specs: { type: String, default: '' },
    imageData: { type: String, default: '' },
    imagePublicId: { type: String, default: '' },
    imageResourceType: { type: String, default: '' },
    imageDeliveryType: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
});

const PortfolioItem = mongoose.model('PortfolioItem', portfolioSchema);

const chatSessionSchema = new mongoose.Schema({
    sessionId: { type: String, required: true, unique: true },
    channel: { type: String, enum: ['web', 'whatsapp', 'instagram'], default: 'web' },
    authType: { type: String, enum: ['client', 'anon'], default: 'anon' },
    clientUserId: { type: String, default: '' },
    anonTokenHash: { type: String, default: '' },
    externalUserId: { type: String, default: '' },
    senderName: { type: String, default: '' },
    unreadCount: { type: Number, default: 0 },
    lastInboundAt: { type: Date, default: null },
    lastOutboundAt: { type: Date, default: null },
    turnCount: { type: Number, default: 0 },
    draftCount: { type: Number, default: 0 },
    capturedLead: {
        name: { type: String, default: '' },
        phone: { type: String, default: '' },
        location: { type: String, default: '' },
        spaceType: { type: String, default: '' },
        sqFt: { type: Number, default: null },
        categoryKey: { type: String, default: '' },
        workIds: { type: [String], default: [] },
        notes: { type: String, default: '' }
    },
    createdAt: { type: Date, default: Date.now },
    lastMessageAt: { type: Date, default: Date.now }
});

chatSessionSchema.index(
    { channel: 1, externalUserId: 1 },
    { unique: true, partialFilterExpression: { externalUserId: { $gt: '' } } }
);

const ChatSession = mongoose.model('ChatSession', chatSessionSchema);

const chatMessageAttachmentSchema = new mongoose.Schema({
    publicId: { type: String, default: '' },
    resourceType: { type: String, default: 'image' },
    deliveryType: { type: String, default: 'authenticated' },
    format: { type: String, default: '' },
    mime: { type: String, default: '' },
    filename: { type: String, default: '' },
    caption: { type: String, default: '' },
    category: { type: String, enum: ['floorplans', 'progress'], default: 'progress' },
    status: { type: String, enum: ['pending', 'stored', 'blocked'], default: 'pending' },
    errorReason: { type: String, default: '' },
    uploadedAt: { type: Date, default: null }
}, { _id: true });

const chatMessageSchema = new mongoose.Schema({
    sessionId: { type: String, required: true, index: true },
    channel: { type: String, enum: ['web', 'whatsapp', 'instagram'], default: 'web' },
    direction: { type: String, enum: ['inbound', 'outbound'], default: 'inbound' },
    externalMessageId: { type: String, default: '' },
    deliveryStatus: { type: String, enum: ['received', 'queued', 'sent', 'failed'], default: 'received' },
    role: { type: String, enum: ['user', 'assistant', 'system'], required: true },
    content: { type: String, required: true },
    language: { type: String, default: 'en' },
    attachments: { type: [chatMessageAttachmentSchema], default: [] },
    providerMeta: {
        provider: { type: String, default: '' },
        model: { type: String, default: '' },
        guarded: { type: Boolean, default: false }
    },
    createdAt: { type: Date, default: Date.now }
});

const ChatMessage = mongoose.model('ChatMessage', chatMessageSchema);

const metaWebhookEventSchema = new mongoose.Schema({
    channel: { type: String, enum: ['whatsapp', 'instagram'], required: true },
    eventId: { type: String, required: true },
    senderId: { type: String, default: '' },
    sessionId: { type: String, default: '' },
    createdAt: { type: Date, default: Date.now }
});

metaWebhookEventSchema.index({ channel: 1, eventId: 1 }, { unique: true });

const MetaWebhookEvent = mongoose.model('MetaWebhookEvent', metaWebhookEventSchema);

const quotationDraftSchema = new mongoose.Schema({
    draftId: { type: String, required: true, unique: true },
    chatSessionId: { type: String, default: '', index: true },
    linkedInquiryId: { type: String, default: '' },
    channel: { type: String, enum: ['web', 'whatsapp', 'instagram'], default: 'web' },
    clientName: { type: String, default: 'Prospective Client' },
    phone: { type: String, default: '' },
    location: { type: String, default: 'Anantapur' },
    spaceType: { type: String, required: true },
    sqFt: { type: Number, required: true },
    categoryKey: { type: String, enum: ['budget', 'mid', 'premium'], required: true },
    categoryLabel: { type: String, required: true },
    workItems: { type: [String], default: [] },
    indicativeMin: { type: Number, required: true },
    indicativeMax: { type: Number, required: true },
    timelineWindow: { type: String, required: true },
    aiSummaryText: { type: String, default: '' },
    approvedReplyText: { type: String, default: '' },
    reviewNotes: { type: String, default: '' },
    status: { type: String, enum: ['PendingApproval', 'Approved', 'Rejected', 'Sent'], default: 'PendingApproval' },
    approvedBy: { type: String, default: '' },
    reviewedAt: { type: Date, default: null },
    createdAt: { type: Date, default: Date.now }
});

const QuotationDraft = mongoose.model('QuotationDraft', quotationDraftSchema);

const aiDailyUsageSchema = new mongoose.Schema({
    dateKey: { type: String, required: true, unique: true },
    turnCount: { type: Number, default: 0 },
    updatedAt: { type: Date, default: Date.now }
});

const AiDailyUsage = mongoose.model('AiDailyUsage', aiDailyUsageSchema);

const userSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, default: '', trim: true },
    passwordHash: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', userSchema);

function requireClientAuth(req, res, next) {
    const rawToken = req.cookies?.[CLIENT_SESSION_COOKIE] || '';
    const decoded = verifyClientJwt(rawToken);
    if (!decoded) {
        if (rawToken) clearCookieWithOpts(res, CLIENT_SESSION_COOKIE, clientSessionCookieOpts());
        return res.status(401).json({ success: false, error: 'Please sign in to view or save your detailed quotation.' });
    }
    req.clientUser = decoded;
    next();
}

// Initialize Client/Public Pre-Auth Anonymous-Bound CSRF Cookies only (never touches admin state)
app.get('/api/csrf-token', (req, res) => {
    const rawScope = req.query.scope;
    const hasNestedScopeKey = Object.keys(req.query || {}).some(k => k.startsWith('scope['));
    if (hasNestedScopeKey || (rawScope !== undefined && typeof rawScope !== 'string')) {
        return res.status(400).json({
            success: false,
            error: 'Invalid CSRF scope. Admin CSRF is initialized via /api/admin/me.'
        });
    }
    const scope = rawScope ?? '';
    if (scope !== '' && scope !== 'client') {
        return res.status(400).json({
            success: false,
            error: 'Invalid CSRF scope. Admin CSRF is initialized via /api/admin/me.'
        });
    }
    const hasValidClient = Boolean(verifyClientJwt(req.cookies?.[CLIENT_SESSION_COOKIE]));

    if (hasValidClient) {
        return res.status(409).json({
            success: false,
            error: 'Client session already authenticated. Log out before requesting an anonymous CSRF token.'
        });
    }

    const existingAnon = req.cookies?.[ANON_BINDING_COOKIE] || '';
    let clientAnonId = ANON_ID_REGEX.test(existingAnon) ? existingAnon : '';
    if (!clientAnonId) {
        clientAnonId = crypto.randomBytes(16).toString('hex');
        res.cookie(ANON_BINDING_COOKIE, clientAnonId, anonBindingCookieOpts());
    }

    const csrfToken = getOrIssueCsrfForBinding(
        res,
        req.cookies?.[CLIENT_CSRF_COOKIE],
        clientAnonId,
        CLIENT_CSRF_COOKIE,
        clientCsrfCookieOpts()
    );

    return res.json({ success: true, csrfToken });
});

// Client Session Status
app.get('/api/auth/me', (req, res) => {
    const rawToken = req.cookies?.[CLIENT_SESSION_COOKIE] || '';
    const decoded = verifyClientJwt(rawToken);
    if (!decoded) {
        if (rawToken) clearCookieWithOpts(res, CLIENT_SESSION_COOKIE, clientSessionCookieOpts());
        return res.status(401).json({ authenticated: false });
    }
    const csrfToken = getOrIssueCsrfForBinding(
        res,
        req.cookies?.[CLIENT_CSRF_COOKIE],
        decoded.sid,
        CLIENT_CSRF_COOKIE,
        clientCsrfCookieOpts()
    );
    return res.json({
        authenticated: true,
        csrfToken,
        client: { name: decoded.name, email: decoded.email }
    });
});

// Client Logout (requires Origin + CSRF bound to active/validly-signed expired sid or anon)
app.post('/api/auth/logout', requireTrustedOrigin, requireSignedCsrf('client-logout'), (req, res) => {
    clearCookieWithOpts(res, CLIENT_SESSION_COOKIE, clientSessionCookieOpts());
    clearCookieWithOpts(res, CHAT_SESSION_COOKIE, chatSessionCookieOpts());
    const newAnonId = crypto.randomBytes(16).toString('hex');
    res.cookie(ANON_BINDING_COOKIE, newAnonId, anonBindingCookieOpts());
    const csrfToken = issueSignedCsrfToken(newAnonId);
    res.cookie(CLIENT_CSRF_COOKIE, csrfToken, clientCsrfCookieOpts());
    return res.json({ success: true, csrfToken });
});

// Client Sign Up
app.post('/api/auth/signup', authLimiter, requireTrustedOrigin, rejectIfClientAuthenticated, requireSignedCsrf('anon-client'), async (req, res) => {
    try {
        const { name, email, phone, password } = req.body;
        const nameCheck = readStringField(name, { required: true, minLength: 2, maxLength: 100, singleLine: true, fieldName: 'Name' });
        if (!nameCheck.ok) return res.status(400).json({ success: false, error: nameCheck.error });

        const emailCheck = validateEmailField(email, { required: true, fieldName: 'Email' });
        if (!emailCheck.ok) return res.status(400).json({ success: false, error: emailCheck.error });

        const phoneCheck = validatePhoneField(phone, { required: false, fieldName: 'Phone number' });
        if (!phoneCheck.ok) return res.status(400).json({ success: false, error: phoneCheck.error });

        if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
            return res.status(400).json({ success: false, error: 'Password must be between 8 and 128 characters.' });
        }

        const existing = await User.findOne({ email: emailCheck.value });
        if (existing) {
            return res.status(409).json({ success: false, error: 'An account with this email already exists. Please sign in.' });
        }
        const passwordHash = await bcrypt.hash(password, 10);
        const user = await User.create({
            name: nameCheck.value,
            email: emailCheck.value,
            phone: phoneCheck.value,
            passwordHash
        });
        const { sid, token } = signClientJwt({
            userId: String(user._id),
            email: user.email,
            name: user.name,
            phone: user.phone
        });
        res.cookie(CLIENT_SESSION_COOKIE, token, clientSessionCookieOpts());
        const csrfToken = issueSignedCsrfToken(sid);
        res.cookie(CLIENT_CSRF_COOKIE, csrfToken, clientCsrfCookieOpts());

        res.status(201).json({
            success: true,
            csrfToken,
            user: { name: user.name, email: user.email, phone: user.phone }
        });
    } catch (err) {
        console.error('[SIGNUP ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Could not create account.' });
    }
});

// Client Sign In
app.post('/api/auth/login', authLimiter, requireTrustedOrigin, rejectIfClientAuthenticated, requireSignedCsrf('anon-client'), async (req, res) => {
    try {
        const { email, password } = req.body;
        const emailCheck = validateEmailField(email, { required: true, fieldName: 'Email' });
        if (!emailCheck.ok) return res.status(400).json({ success: false, error: emailCheck.error });

        if (typeof password !== 'string' || password.length === 0 || password.length > 128) {
            return res.status(400).json({ success: false, error: 'Email and password are required.' });
        }

        const user = await User.findOne({ email: emailCheck.value });
        if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
            return res.status(401).json({ success: false, error: 'Invalid email or password.' });
        }
        const { sid, token } = signClientJwt({
            userId: String(user._id),
            email: user.email,
            name: user.name,
            phone: user.phone
        });
        res.cookie(CLIENT_SESSION_COOKIE, token, clientSessionCookieOpts());
        const csrfToken = issueSignedCsrfToken(sid);
        res.cookie(CLIENT_CSRF_COOKIE, csrfToken, clientCsrfCookieOpts());

        res.json({
            success: true,
            csrfToken,
            user: { name: user.name, email: user.email, phone: user.phone }
        });
    } catch (err) {
        console.error('[LOGIN ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Sign in failed.' });
    }
});

// Authenticated Exact/Detailed Quotation Breakdown (client rates only, no internal costs/margins)
app.post('/api/quotations/estimate', leadWriteLimiter, requireClientAuth, requireTrustedOrigin, requireSignedCsrf('client'), async (req, res) => {
    try {
        const { roomConfig, sqFt, finishTier, location, spaceType, notes } = req.body;

        if (sqFt !== undefined && sqFt !== null && sqFt !== '') {
            const parsedSqFt = Number(sqFt);
            if (!Number.isFinite(parsedSqFt) || parsedSqFt < 150 || parsedSqFt > 50000) {
                return res.status(400).json({ success: false, error: 'Please provide a valid area between 150 and 50,000 sq.ft.' });
            }
        }
        const area = Math.max(200, Number(sqFt) || 1000);

        const tierCheck = readStringField(finishTier, { required: false, maxLength: 80, singleLine: true, fieldName: 'Finish tier' });
        if (!tierCheck.ok) return res.status(400).json({ success: false, error: tierCheck.error });
        const selectedTier = tierCheck.value || 'Premium Acrylic & BWP';
        if (!ALLOWED_FINISH_TIERS.has(selectedTier)) {
            return res.status(400).json({ success: false, error: 'Selected finish tier is not recognized.' });
        }

        const roomCheck = readStringField(roomConfig, { required: false, maxLength: 60, singleLine: true, fieldName: 'Room configuration' });
        if (!roomCheck.ok) return res.status(400).json({ success: false, error: roomCheck.error });

        const spaceCheck = readStringField(spaceType, { required: false, maxLength: 80, singleLine: true, fieldName: 'Space type' });
        if (!spaceCheck.ok) return res.status(400).json({ success: false, error: spaceCheck.error });

        const locCheck = readStringField(location, { required: false, maxLength: 120, singleLine: true, fieldName: 'Site location' });
        if (!locCheck.ok) return res.status(400).json({ success: false, error: locCheck.error });

        const notesCheck = readStringField(notes, { required: false, maxLength: 1000, fieldName: 'Notes' });
        if (!notesCheck.ok) return res.status(400).json({ success: false, error: notesCheck.error });

        const phoneCheck = validatePhoneField(req.body.phone, { required: false, fieldName: 'Phone number' });
        if (!phoneCheck.ok) return res.status(400).json({ success: false, error: phoneCheck.error });

        const rateMap = {
            'Essential Laminate': { min: 1350, max: 1750 },
            'Premium Acrylic & BWP': { min: 1850, max: 2450 },
            'Luxury Turnkey': { min: 2600, max: 3500 }
        };
        const tierRates = rateMap[selectedTier];

        const minEstimate = Math.round(area * tierRates.min);
        const maxEstimate = Math.round(area * tierRates.max);
        const midEstimate = Math.round((minEstimate + maxEstimate) / 2);

        const milestones = {
            advance30: Math.round(midEstimate * 0.3),
            design30: Math.round(midEstimate * 0.3),
            execution30: Math.round(midEstimate * 0.3),
            handover10: Math.round(midEstimate * 0.1)
        };

        const { rawToken: trackingToken, trackingTokenHash, issuedAt: trackingTokenIssuedAt } = issueTrackingTokenPair();

        const inquiryRecord = await Inquiry.create({
            id: generateReferenceId('CC'),
            name: req.clientUser.name,
            phone: phoneCheck.value || req.clientUser.phone || 'Not provided',
            location: locCheck.value || 'Anantapur',
            spaceType: `${roomCheck.value || '3BHK'} (${spaceCheck.value || 'Residential'}) — ${area} sq.ft`,
            budget: `₹${minEstimate.toLocaleString('en-IN')} – ₹${maxEstimate.toLocaleString('en-IN')}`,
            notes: [selectedTier, notesCheck.value].filter(Boolean).join(' | '),
            trackingTokenHash,
            trackingTokenIssuedAt
        });

        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.json({
            success: true,
            inquiryId: inquiryRecord.id,
            trackingToken,
            trackingPath: buildTrackingPath(inquiryRecord.id, trackingToken),
            breakdown: {
                areaSqFt: area,
                finishTier: selectedTier,
                minEstimate,
                maxEstimate,
                midEstimate,
                milestones
            }
        });
    } catch (err) {
        console.error('[ESTIMATE ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Unable to calculate detailed quotation.' });
    }
});

// Configure Nodemailer for Instant Email Alerts
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: ADMIN_EMAIL,
        pass: GMAIL_APP_PASSWORD
    }
});

function buildClientWhatsAppLink(inquiry) {
    const digitsOnly = String(inquiry.phone || '').replace(/\D/g, '');
    const normalizedPhone = digitsOnly.length === 10 ? `91${digitsOnly}` : digitsOnly;
    const text = `Hello ${inquiry.name}, thank you for contacting Crown & Crest Interiors regarding your ${inquiry.spaceType} project in ${inquiry.location}.`;
    return `https://wa.me/${normalizedPhone}?text=${encodeURIComponent(text)}`;
}

// WhatsApp Alert Handler
function sendWhatsAppAlert(newQuery) {
    try {
        const waLink = buildClientWhatsAppLink(newQuery);
        console.log(`[WHATSAPP ALERT]: Lead ${newQuery.id} recorded.`);
        return waLink;
    } catch (err) {
        console.error('[WHATSAPP ALERT ERROR]:', err.message);
        return null;
    }
}

// 1. PUBLIC API: Client submits a Quotation Query
app.post('/api/inquiries', leadWriteLimiter, requireTrustedOrigin, requireSignedCsrf('client-or-anon'), async (req, res) => {
    try {
        const { name, phone, spaceType, budget, location, notes } = req.body;

        const nameCheck = readStringField(name, { required: true, minLength: 2, maxLength: 100, singleLine: true, fieldName: 'Name' });
        if (!nameCheck.ok) return res.status(400).json({ success: false, error: nameCheck.error });

        const phoneCheck = validatePhoneField(phone, { required: true, fieldName: 'Phone number' });
        if (!phoneCheck.ok) return res.status(400).json({ success: false, error: phoneCheck.error });

        const spaceCheck = readStringField(spaceType, { required: true, minLength: 2, maxLength: 150, singleLine: true, fieldName: 'Space type' });
        if (!spaceCheck.ok) return res.status(400).json({ success: false, error: spaceCheck.error });

        const budgetCheck = readStringField(budget, { required: true, minLength: 1, maxLength: 100, singleLine: true, fieldName: 'Budget' });
        if (!budgetCheck.ok) return res.status(400).json({ success: false, error: budgetCheck.error });

        const locCheck = readStringField(location, { required: false, maxLength: 120, singleLine: true, fieldName: 'Location' });
        if (!locCheck.ok) return res.status(400).json({ success: false, error: locCheck.error });

        const notesCheck = readStringField(notes, { required: false, maxLength: 1000, fieldName: 'Notes' });
        if (!notesCheck.ok) return res.status(400).json({ success: false, error: notesCheck.error });

        const { rawToken: trackingToken, trackingTokenHash, issuedAt: trackingTokenIssuedAt } = issueTrackingTokenPair();

        const newQuery = new Inquiry({
            id: generateReferenceId('CC'),
            name: nameCheck.value,
            phone: phoneCheck.value,
            location: locCheck.value || 'Anantapur',
            spaceType: spaceCheck.value,
            budget: budgetCheck.value,
            notes: notesCheck.value,
            trackingTokenHash,
            trackingTokenIssuedAt
        });

        await newQuery.save();
        console.log(`[NEW QUOTATION SAVED] ${newQuery.id} | ${newQuery.spaceType}`);

        const clientWaLink = sendWhatsAppAlert(newQuery);

        // Fire Instant Email Alert (only if credentials are configured)
        if (ADMIN_EMAIL && GMAIL_APP_PASSWORD) {
            const mailOptions = {
                from: ADMIN_EMAIL,
                to: ADMIN_EMAIL,
                subject: `🚨 New Lead: ${stripHeaderControlChars(newQuery.name)} (${stripHeaderControlChars(newQuery.spaceType)} - ${stripHeaderControlChars(newQuery.budget)})`,
                text:
                    `You have received a new client quotation query!\n\n` +
                    `Reference ID: ${newQuery.id}\n` +
                    `Client Name: ${newQuery.name}\n` +
                    `Phone Number: ${newQuery.phone}\n` +
                    `Site Location: ${newQuery.location}\n` +
                    `Space Type: ${newQuery.spaceType}\n` +
                    `Budget: ${newQuery.budget}\n` +
                    (newQuery.notes ? `Notes: ${newQuery.notes}\n` : '') +
                    (clientWaLink ? `Reply on WhatsApp: ${clientWaLink}\n` : '') +
                    `\nOpen your admin panel to manage this lead.`
            };

            transporter.sendMail(mailOptions, (err) => {
                if (err) console.error('[EMAIL ALERT ERROR]:', err.message);
                else console.log(`[EMAIL ALERT SENT]: Lead ${newQuery.id}`);
            });
        }

        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.status(201).json({
            success: true,
            inquiryId: newQuery.id,
            trackingToken,
            trackingPath: buildTrackingPath(newQuery.id, trackingToken),
            whatsappUrl: clientWaLink,
            message: 'Quotation request submitted successfully.'
        });
    } catch (err) {
        console.error('[INQUIRY ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Server error saving quotation.' });
    }
});

// Admin Auth & Brute-Force Protection (bounded memory store via express-rate-limit)
async function verifyAdminPassword(candidate) {
    if (typeof candidate !== 'string' || !candidate || candidate.length > 256) {
        return false;
    }
    if (ADMIN_PASSWORD_HASH) {
        return bcrypt.compare(candidate, ADMIN_PASSWORD_HASH);
    }
    if (ADMIN_FALLBACK_PIN) {
        const a = Buffer.from(candidate);
        const b = Buffer.from(ADMIN_FALLBACK_PIN);
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    return false;
}

function requireAdminAuth(req, res, next) {
    const rawToken = req.cookies?.[ADMIN_SESSION_COOKIE] || '';
    const decoded = verifyAdminJwt(rawToken);
    if (!decoded) {
        if (rawToken) clearCookieWithOpts(res, ADMIN_SESSION_COOKIE, adminSessionCookieOpts());
        return res.status(401).json({ success: false, error: 'Admin authentication required.' });
    }
    req.adminUser = decoded;
    next();
}

// Public Non-Secret Runtime Config
app.get('/api/config/public', (req, res) => {
    res.json({ success: true, cloudinaryCloudName: CLOUDINARY_CLOUD_NAME });
});

// Admin Session Status (sole initializer/refresher of admin anonymous & session CSRF state)
app.get('/api/admin/me', (req, res) => {
    const rawToken = req.cookies?.[ADMIN_SESSION_COOKIE] || '';
    const decoded = verifyAdminJwt(rawToken);
    if (!decoded) {
        if (rawToken) clearCookieWithOpts(res, ADMIN_SESSION_COOKIE, adminSessionCookieOpts());
        const existingAdminAnon = req.cookies?.[ADMIN_ANON_BINDING_COOKIE] || '';
        let adminAnonId = ANON_ID_REGEX.test(existingAdminAnon) ? existingAdminAnon : '';
        if (!adminAnonId) {
            adminAnonId = crypto.randomBytes(16).toString('hex');
            res.cookie(ADMIN_ANON_BINDING_COOKIE, adminAnonId, adminAnonBindingCookieOpts());
        }
        const adminCsrfToken = getOrIssueCsrfForBinding(
            res,
            req.cookies?.[ADMIN_CSRF_COOKIE],
            adminAnonId,
            ADMIN_CSRF_COOKIE,
            adminCsrfCookieOpts()
        );
        return res.status(401).json({
            authenticated: false,
            adminCsrfToken,
            cloudinaryCloudName: CLOUDINARY_CLOUD_NAME
        });
    }
    const adminCsrfToken = getOrIssueCsrfForBinding(
        res,
        req.cookies?.[ADMIN_CSRF_COOKIE],
        decoded.sid,
        ADMIN_CSRF_COOKIE,
        adminCsrfCookieOpts()
    );
    return res.json({ authenticated: true, adminCsrfToken, cloudinaryCloudName: CLOUDINARY_CLOUD_NAME });
});

// 2A. ADMIN LOGIN (Bcrypt-verified + Rate-limited -> HttpOnly Cookie + Rotated Admin CSRF)
app.post('/api/admin/login', adminLoginLimiter, requireTrustedOrigin, rejectIfAdminAuthenticated, requireSignedCsrf('anon-admin'), async (req, res) => {
    if (!ADMIN_PASSWORD_HASH && !ADMIN_FALLBACK_PIN) {
        return res.status(500).json({
            success: false,
            error: 'Admin password is not configured on the server.'
        });
    }

    const password = req.body?.password ?? req.body?.pin ?? '';
    const valid = await verifyAdminPassword(password);
    if (!valid) {
        return res.status(401).json({ success: false, error: 'Incorrect Admin password.' });
    }

    const { sid, token } = signAdminJwt();
    res.cookie(ADMIN_SESSION_COOKIE, token, adminSessionCookieOpts());
    const adminCsrfToken = issueSignedCsrfToken(sid);
    res.cookie(ADMIN_CSRF_COOKIE, adminCsrfToken, adminCsrfCookieOpts());
    res.json({ success: true, adminCsrfToken });
});

// Admin Logout (requires Origin + CSRF bound to active/validly-signed expired admin sid or admin anon)
app.post('/api/admin/logout', requireTrustedOrigin, requireSignedCsrf('admin-logout'), (req, res) => {
    clearCookieWithOpts(res, ADMIN_SESSION_COOKIE, adminSessionCookieOpts());
    const newAdminAnonId = crypto.randomBytes(16).toString('hex');
    res.cookie(ADMIN_ANON_BINDING_COOKIE, newAdminAnonId, adminAnonBindingCookieOpts());
    const adminCsrfToken = issueSignedCsrfToken(newAdminAnonId);
    res.cookie(ADMIN_CSRF_COOKIE, adminCsrfToken, adminCsrfCookieOpts());
    return res.json({ success: true, adminCsrfToken });
});

// 2. ADMIN API: Fetch all inquiries (Protected by Admin Cookie; strips trackingTokenHash)
app.get('/api/admin/inquiries', requireAdminAuth, async (req, res) => {
    try {
        const inquiries = await Inquiry.find().sort({ submittedAt: -1 });
        const safeLeads = inquiries.map(toPublicAdminLead);
        res.json({ success: true, total: safeLeads.length, leads: safeLeads, cloudinaryCloudName: CLOUDINARY_CLOUD_NAME });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 2B. ADMIN API: Authenticated private floor-plan download (streams Cloudinary signed download or legacy Base64)
app.get('/api/admin/inquiries/:id/floorplan', requireAdminAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
        const inquiryId = String(req.params.id || '').trim().toUpperCase();
        if (!REFERENCE_ID_REGEX.test(inquiryId)) {
            return res.status(400).json({ success: false, error: 'Invalid inquiry ID format.' });
        }

        const lead = await Inquiry.findOne({ id: inquiryId });
        if (!lead || (!lead.floorPlanPublicId && !lead.floorPlanData)) {
            return res.status(404).json({ success: false, error: 'Floor plan not found for this inquiry.' });
        }

        const safeFileName = sanitizeFilename(lead.floorPlanName || `${inquiryId}-floorplan`) || `${inquiryId}-floorplan`;

        if (lead.floorPlanPublicId) {
            if (!IS_CLOUDINARY_CONFIGURED) {
                return res.status(503).json({ success: false, error: 'Cloud media storage is not configured.' });
            }
            const signedUrl = getSignedCloudinaryDownloadUrl({
                publicId: lead.floorPlanPublicId,
                resourceType: lead.floorPlanResourceType || 'image',
                deliveryType: lead.floorPlanDeliveryType || 'authenticated',
                format: lead.floorPlanFormat || '',
                attachment: true
            }, 120);
            if (!signedUrl) {
                return res.status(500).json({ success: false, error: 'Could not prepare signed floor-plan download.' });
            }
            const fetched = await fetchUpstreamCloudinaryBuffer(signedUrl, 'floor plan');
            if (!fetched.ok) {
                return res.status(fetched.status).json({ success: false, error: fetched.error });
            }
            const contentType = lead.floorPlanMime || fetched.contentType || 'application/octet-stream';
            res.setHeader('Content-Type', contentType);
            res.setHeader('Content-Disposition', `attachment; filename="${safeFileName.replace(/"/g, '')}"`);
            return res.status(200).send(fetched.buffer);
        }

        const legacyCheck = validateBinaryDataUri(lead.floorPlanData, {
            allowedMimes: ALLOWED_FLOORPLAN_MIMES,
            maxBytes: MAX_FLOORPLAN_BYTES,
            label: 'Floor plan'
        });
        if (!legacyCheck.ok || !legacyCheck.buffer) {
            return res.status(404).json({ success: false, error: 'Floor plan payload is invalid or unavailable.' });
        }
        res.setHeader('Content-Type', legacyCheck.mime);
        res.setHeader('Content-Disposition', `attachment; filename="${safeFileName.replace(/"/g, '')}"`);
        return res.status(200).send(legacyCheck.buffer);
    } catch (err) {
        console.error('[FLOORPLAN DOWNLOAD ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not retrieve floor plan.' });
    }
});

// 2C. ADMIN API: Authenticated site progress photo proxy (streams short-lived Cloudinary asset or legacy Base64)
app.get('/api/admin/inquiries/:id/photos/:index', requireAdminAuth, async (req, res) => {
    try {
        const inquiryId = String(req.params.id || '').trim().toUpperCase();
        if (!REFERENCE_ID_REGEX.test(inquiryId)) {
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Referrer-Policy', 'no-referrer');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            return res.status(400).json({ success: false, error: 'Invalid inquiry ID format.' });
        }
        const project = await Inquiry.findOne({ id: inquiryId }, { _id: 0, id: 1, progressPhotos: 1 });
        if (!project) {
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Referrer-Policy', 'no-referrer');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            return res.status(404).json({ success: false, error: 'Inquiry not found.' });
        }
        return await streamProgressPhotoResponse(res, project, req.params.index);
    } catch (err) {
        console.error('[ADMIN PROGRESS PHOTO ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not retrieve site progress photo.' });
    }
});

// 3. ADMIN API: Update lead status
app.patch('/api/admin/inquiries/:id', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), async (req, res) => {
    try {
        const inquiryId = String(req.params.id || '').trim().toUpperCase();
        if (!REFERENCE_ID_REGEX.test(inquiryId)) {
            return res.status(400).json({ success: false, error: 'Invalid inquiry ID format.' });
        }
        const statusCheck = readStringField(req.body?.status, { required: true, maxLength: 32, singleLine: true, fieldName: 'Status' });
        if (!statusCheck.ok || !ALLOWED_STATUSES.has(statusCheck.value)) {
            return res.status(400).json({ success: false, error: 'Status must be New, Contacted, Quoted, or Closed.' });
        }
        const updated = await Inquiry.findOneAndUpdate(
            { id: inquiryId },
            { status: statusCheck.value },
            { new: true }
        );
        if (!updated) {
            return res.status(404).json({ success: false, error: 'Inquiry not found.' });
        }
        res.json({ success: true, lead: toPublicAdminLead(updated) });
    } catch (err) {
        console.error('[INQUIRY STATUS ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Update failed' });
    }
});

// 3B. ADMIN API: Update project milestone stage & optional progress photo
app.patch('/api/admin/inquiries/:id/milestone', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), largeUploadJsonParser, async (req, res) => {
    let uploadedProgressAsset = null;
    try {
        const inquiryId = String(req.params.id || '').trim().toUpperCase();
        if (!REFERENCE_ID_REGEX.test(inquiryId)) {
            return res.status(400).json({ success: false, error: 'Invalid project ID format.' });
        }
        const { milestoneStage, progressPhotoData, progressCaption } = req.body;
        const updateOps = {};

        if (milestoneStage !== undefined && milestoneStage !== null && milestoneStage !== '') {
            const stageNum = Number(milestoneStage);
            if (!Number.isInteger(stageNum) || stageNum < 1 || stageNum > 5) {
                return res.status(400).json({ success: false, error: 'Milestone stage must be an integer between 1 and 5.' });
            }
            updateOps.$set = { milestoneStage: stageNum };
        }

        if (progressPhotoData !== undefined && progressPhotoData !== null && progressPhotoData !== '') {
            const photoCheck = validateBinaryDataUri(progressPhotoData, {
                allowedMimes: ALLOWED_IMAGE_MIMES,
                maxBytes: MAX_IMAGE_UPLOAD_BYTES,
                label: 'Progress photo'
            });
            if (!photoCheck.ok) {
                return res.status(400).json({ success: false, error: photoCheck.error });
            }
            const captionCheck = readStringField(progressCaption, {
                required: false,
                maxLength: 160,
                singleLine: true,
                fieldName: 'Progress caption'
            });
            if (!captionCheck.ok) {
                return res.status(400).json({ success: false, error: captionCheck.error });
            }

            const existing = await Inquiry.exists({ id: inquiryId });
            if (!existing) {
                return res.status(404).json({ success: false, error: 'Project not found.' });
            }

            if (IS_CLOUDINARY_CONFIGURED && photoCheck.buffer) {
                uploadedProgressAsset = await uploadBufferToCloudinary({
                    buffer: photoCheck.buffer,
                    mime: photoCheck.mime,
                    category: 'progress',
                    accessType: 'authenticated'
                });
            }

            updateOps.$push = {
                progressPhotos: uploadedProgressAsset
                    ? {
                        imageData: '',
                        publicId: uploadedProgressAsset.publicId,
                        resourceType: uploadedProgressAsset.resourceType,
                        deliveryType: uploadedProgressAsset.deliveryType,
                        format: uploadedProgressAsset.format,
                        mime: uploadedProgressAsset.mime,
                        version: uploadedProgressAsset.version,
                        caption: captionCheck.value || 'Site Progress Update',
                        uploadedAt: new Date()
                    }
                    : {
                        imageData: photoCheck.value,
                        caption: captionCheck.value || 'Site Progress Update',
                        uploadedAt: new Date()
                    }
            };
        }

        if (!updateOps.$set && !updateOps.$push) {
            return res.status(400).json({ success: false, error: 'No valid milestone or progress photo update provided.' });
        }

        const updated = await Inquiry.findOneAndUpdate({ id: inquiryId }, updateOps, { new: true });
        if (!updated) {
            if (uploadedProgressAsset) {
                await destroyCloudinaryAsset({
                    publicId: uploadedProgressAsset.publicId,
                    resourceType: uploadedProgressAsset.resourceType,
                    type: uploadedProgressAsset.deliveryType
                });
            }
            return res.status(404).json({ success: false, error: 'Project not found.' });
        }
        res.json({ success: true, lead: toPublicAdminLead(updated), cloudinaryCloudName: CLOUDINARY_CLOUD_NAME });
    } catch (err) {
        if (uploadedProgressAsset) {
            await destroyCloudinaryAsset({
                publicId: uploadedProgressAsset.publicId,
                resourceType: uploadedProgressAsset.resourceType,
                type: uploadedProgressAsset.deliveryType
            });
        }
        console.error('[MILESTONE UPDATE ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Could not update milestone.' });
    }
});

// 3C. ADMIN API: Issue or rotate high-entropy /track access token (stores SHA-256 hash only)
app.post('/api/admin/inquiries/:id/tracking-token', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
        const inquiryId = String(req.params.id || '').trim().toUpperCase();
        if (!REFERENCE_ID_REGEX.test(inquiryId)) {
            return res.status(400).json({ success: false, error: 'Invalid inquiry ID format.' });
        }
        const { rawToken, trackingTokenHash, issuedAt } = issueTrackingTokenPair();
        const updated = await Inquiry.findOneAndUpdate(
            { id: inquiryId },
            { $set: { trackingTokenHash, trackingTokenIssuedAt: issuedAt } },
            { new: true }
        );
        if (!updated) {
            return res.status(404).json({ success: false, error: 'Inquiry not found.' });
        }
        console.log(`[TRACKING TOKEN REISSUED] ${inquiryId}`);
        return res.json({
            success: true,
            inquiryId,
            trackingToken: rawToken,
            trackingPath: buildTrackingPath(inquiryId, rawToken),
            issuedAt
        });
    } catch (err) {
        console.error('[TRACKING TOKEN REISSUE ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not reissue tracking token.' });
    }
});

// Public Token-Gated Client Project Milestone Tracker (SHA-256 hashed token + strict projection)
app.get('/api/track/:id', trackLookupLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
        const auth = await authenticateTrackerInquiry(req, {
            _id: 0,
            id: 1,
            location: 1,
            spaceType: 1,
            status: 1,
            milestoneStage: 1,
            submittedAt: 1,
            'progressPhotos.imageData': 1,
            'progressPhotos.publicId': 1,
            'progressPhotos.resourceType': 1,
            'progressPhotos.deliveryType': 1,
            'progressPhotos.format': 1,
            'progressPhotos.mime': 1,
            'progressPhotos.version': 1,
            'progressPhotos.caption': 1,
            'progressPhotos.uploadedAt': 1,
            trackingTokenHash: 1
        });
        if (!auth.ok) {
            return res.status(auth.status).json({ success: false, error: auth.error });
        }

        const { project } = auth;
        const safePhotos = Array.isArray(project.progressPhotos)
            ? project.progressPhotos
                .map((ph, idx) => serializeProgressPhoto(ph, { inquiryId: project.id, index: idx, accessScope: 'track' }))
                .filter(Boolean)
            : [];

        return res.json({
            success: true,
            cloudinaryCloudName: CLOUDINARY_CLOUD_NAME,
            project: {
                id: project.id,
                location: project.location || 'Anantapur',
                spaceType: project.spaceType,
                status: project.status,
                milestoneStage: project.milestoneStage || 1,
                submittedAt: project.submittedAt,
                progressPhotos: safePhotos
            }
        });
    } catch (err) {
        console.error('[TRACK ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Unable to fetch project status.' });
    }
});

// Token-Gated Client Site Progress Photo Proxy (reuses tracker SHA-256 token verification; short-lived server-side signed fetch)
app.get('/api/track/:id/photos/:index', trackMediaLimiter, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
        const auth = await authenticateTrackerInquiry(req, {
            _id: 0,
            id: 1,
            trackingTokenHash: 1,
            progressPhotos: 1
        });
        if (!auth.ok) {
            return res.status(auth.status).json({ success: false, error: auth.error });
        }
        return await streamProgressPhotoResponse(res, auth.project, req.params.index);
    } catch (err) {
        console.error('[TRACK PHOTO PROXY ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Unable to retrieve site progress photo.' });
    }
});

// Public Portfolio List
app.get('/api/portfolio', async (req, res) => {
    try {
        const items = await PortfolioItem.find().sort({ createdAt: -1 });
        res.json({
            success: true,
            cloudinaryCloudName: CLOUDINARY_CLOUD_NAME,
            items: items.map(toPublicPortfolioItem)
        });
    } catch (err) {
        console.error('[PORTFOLIO FETCH ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// Admin: Add Portfolio Project / 3D Render
app.post('/api/admin/portfolio', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), largeUploadJsonParser, async (req, res) => {
    let uploadedPortfolioAsset = null;
    try {
        const { title, category, dimensions, description, specs, imageData } = req.body;

        const titleCheck = readStringField(title, { required: true, minLength: 2, maxLength: 120, singleLine: true, fieldName: 'Title' });
        if (!titleCheck.ok) return res.status(400).json({ success: false, error: titleCheck.error });

        const catCheck = readStringField(category, { required: true, maxLength: 40, singleLine: true, fieldName: 'Category' });
        if (!catCheck.ok || !ALLOWED_PORTFOLIO_CATEGORIES.has(catCheck.value)) {
            return res.status(400).json({ success: false, error: 'Category must be living, kitchen, bedroom, or dining.' });
        }

        const descCheck = readStringField(description, { required: true, minLength: 5, maxLength: 1000, fieldName: 'Description' });
        if (!descCheck.ok) return res.status(400).json({ success: false, error: descCheck.error });

        const dimCheck = readStringField(dimensions, { required: false, maxLength: 80, singleLine: true, fieldName: 'Dimensions' });
        if (!dimCheck.ok) return res.status(400).json({ success: false, error: dimCheck.error });

        const specsCheck = readStringField(specs, { required: false, maxLength: 250, singleLine: true, fieldName: 'Specs' });
        if (!specsCheck.ok) return res.status(400).json({ success: false, error: specsCheck.error });

        const imgCheck = validateBinaryDataUri(imageData, {
            allowedMimes: ALLOWED_IMAGE_MIMES,
            maxBytes: MAX_IMAGE_UPLOAD_BYTES,
            label: 'Project image'
        });
        if (!imgCheck.ok) return res.status(400).json({ success: false, error: imgCheck.error });

        if (IS_CLOUDINARY_CONFIGURED && imgCheck.buffer) {
            uploadedPortfolioAsset = await uploadBufferToCloudinary({
                buffer: imgCheck.buffer,
                mime: imgCheck.mime,
                category: 'portfolio',
                accessType: 'upload'
            });
        }

        const item = await PortfolioItem.create({
            id: generateReferenceId('PR'),
            title: titleCheck.value,
            category: catCheck.value,
            dimensions: dimCheck.value,
            description: descCheck.value,
            specs: specsCheck.value,
            imageData: uploadedPortfolioAsset ? uploadedPortfolioAsset.url : imgCheck.value,
            imagePublicId: uploadedPortfolioAsset ? uploadedPortfolioAsset.publicId : '',
            imageResourceType: uploadedPortfolioAsset ? uploadedPortfolioAsset.resourceType : '',
            imageDeliveryType: uploadedPortfolioAsset ? uploadedPortfolioAsset.deliveryType : ''
        });
        res.status(201).json({ success: true, item: toPublicPortfolioItem(item), cloudinaryCloudName: CLOUDINARY_CLOUD_NAME });
    } catch (err) {
        if (uploadedPortfolioAsset) {
            await destroyCloudinaryAsset({
                publicId: uploadedPortfolioAsset.publicId,
                resourceType: uploadedPortfolioAsset.resourceType,
                type: uploadedPortfolioAsset.deliveryType
            });
        }
        console.error('[PORTFOLIO ADD ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Could not save portfolio item.' });
    }
});

// Admin: Delete Portfolio Item
app.delete('/api/admin/portfolio/:id', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), async (req, res) => {
    try {
        const portfolioId = String(req.params.id || '').trim().toUpperCase();
        if (!PORTFOLIO_ID_REGEX.test(portfolioId)) {
            return res.status(400).json({ success: false, error: 'Invalid portfolio item ID format.' });
        }
        const deleted = await PortfolioItem.findOneAndDelete({ id: portfolioId });
        if (!deleted) {
            return res.status(404).json({ success: false, error: 'Portfolio item not found.' });
        }
        if (deleted.imagePublicId) {
            await destroyCloudinaryAsset({
                publicId: deleted.imagePublicId,
                resourceType: deleted.imageResourceType || 'image',
                type: deleted.imageDeliveryType || 'upload'
            });
        }
        res.json({ success: true });
    } catch (err) {
        console.error('[PORTFOLIO DELETE ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Delete failed' });
    }
});

// 4. ADMIN API: Delete lead (also destroys associated Cloudinary assets explicitly by resource_type/type)
app.delete('/api/admin/inquiries/:id', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), async (req, res) => {
    try {
        const inquiryId = String(req.params.id || '').trim().toUpperCase();
        if (!REFERENCE_ID_REGEX.test(inquiryId)) {
            return res.status(400).json({ success: false, error: 'Invalid inquiry ID format.' });
        }
        const deleted = await Inquiry.findOneAndDelete({ id: inquiryId });
        if (!deleted) {
            return res.status(404).json({ success: false, error: 'Inquiry not found.' });
        }
        if (deleted.floorPlanPublicId) {
            await destroyCloudinaryAsset({
                publicId: deleted.floorPlanPublicId,
                resourceType: deleted.floorPlanResourceType || 'image',
                type: deleted.floorPlanDeliveryType || 'authenticated'
            });
        }
        if (Array.isArray(deleted.progressPhotos)) {
            for (const ph of deleted.progressPhotos) {
                if (ph && ph.publicId) {
                    await destroyCloudinaryAsset({
                        publicId: ph.publicId,
                        resourceType: ph.resourceType || 'image',
                        type: ph.deliveryType || 'authenticated'
                    });
                }
            }
        }
        res.json({ success: true });
    } catch (err) {
        console.error('[INQUIRY DELETE ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Delete failed' });
    }
});

// 5. ADMIN API: Fetch registered client accounts (Protected by Admin JWT)
app.get('/api/admin/clients', requireAdminAuth, async (req, res) => {
    try {
        const clients = await User.find({}, { passwordHash: 0 }).sort({ createdAt: -1 });
        res.json({ success: true, total: clients.length, clients });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// Track Google-authenticated client profiles
const clientAccountSchema = new mongoose.Schema({
    googleSub: { type: String, required: true, unique: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    name: { type: String, required: true, trim: true },
    picture: { type: String, default: '' },
    loginCount: { type: Number, default: 1 },
    lastLoginAt: { type: Date, default: Date.now },
    createdAt: { type: Date, default: Date.now }
});

// Log every sign-in event
const loginLogSchema = new mongoose.Schema({
    googleSub: { type: String, required: true },
    email: { type: String, required: true },
    name: { type: String, required: true },
    loggedInAt: { type: Date, default: Date.now },
    userAgent: { type: String, default: '' }
});

const ClientAccount = mongoose.model('ClientAccount', clientAccountSchema);
const LoginLog = mongoose.model('LoginLog', loginLogSchema);

// Provide configured Google Client ID to frontend
app.get('/api/auth/google-config', (req, res) => {
    res.json({ clientId: GOOGLE_CLIENT_ID });
});

// Verify Google ID token, save profile + login record, and establish HttpOnly client cookie session
app.post('/api/auth/google', authLimiter, requireTrustedOrigin, rejectIfClientAuthenticated, requireSignedCsrf('anon-client'), async (req, res) => {
    try {
        const { credential } = req.body;
        if (typeof credential !== 'string' || !credential.trim() || credential.length > 8192) {
            return res.status(400).json({ success: false, error: 'Missing or invalid Google credential.' });
        }
        if (!GOOGLE_CLIENT_ID) {
            return res.status(500).json({ success: false, error: 'GOOGLE_CLIENT_ID is not configured on the server.' });
        }

        const ticket = await googleClient.verifyIdToken({
            idToken: credential,
            audience: GOOGLE_CLIENT_ID
        });
        const payload = ticket.getPayload();
        if (!payload || !payload.sub || !payload.email || payload.email_verified !== true) {
            return res.status(401).json({ success: false, error: 'Verified Google account required.' });
        }

        const account = await ClientAccount.findOneAndUpdate(
            { googleSub: payload.sub },
            {
                $set: {
                    email: payload.email.toLowerCase(),
                    name: payload.name || payload.email.split('@')[0],
                    picture: payload.picture || '',
                    lastLoginAt: new Date()
                },
                $inc: { loginCount: 1 }
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );

        await LoginLog.create({
            googleSub: account.googleSub,
            email: account.email,
            name: account.name,
            userAgent: req.get('user-agent') || ''
        });

        const { sid, token } = signClientJwt({
            clientType: 'google',
            email: account.email,
            name: account.name
        });
        res.cookie(CLIENT_SESSION_COOKIE, token, clientSessionCookieOpts());
        const csrfToken = issueSignedCsrfToken(sid);
        res.cookie(CLIENT_CSRF_COOKIE, csrfToken, clientCsrfCookieOpts());

        res.json({
            success: true,
            csrfToken,
            client: {
                name: account.name,
                email: account.email,
                picture: account.picture
            }
        });
    } catch (err) {
        console.error('[GOOGLE AUTH ERROR]:', err.message);
        res.status(401).json({ success: false, error: 'Google sign-in verification failed.' });
    }
});

// Send exact quotation request after estimation (Client cookie + CSRF protected; auth before 7MB parse)
app.post('/api/quotations/exact-request', leadWriteLimiter, requireClientAuth, requireTrustedOrigin, requireSignedCsrf('client'), largeUploadJsonParser, async (req, res) => {
    let uploadedFloorPlan = null;
    try {
        const {
            phone,
            location,
            spaceType,
            categoryLabel,
            workTypes,
            sqFt,
            approxMin,
            approxMax,
            notes,
            floorPlanName,
            floorPlanData
        } = req.body;

        const verifiedName = stripHeaderControlChars(
            String(req.clientUser.name || req.clientUser.email?.split('@')[0] || 'Client')
        ).slice(0, 100);
        const verifiedEmail = String(req.clientUser.email || '').toLowerCase();

        const phoneCheck = validatePhoneField(phone, { required: true, fieldName: 'Phone number' });
        if (!phoneCheck.ok) return res.status(400).json({ success: false, error: phoneCheck.error });

        const catCheck = readStringField(categoryLabel, { required: true, maxLength: 100, singleLine: true, fieldName: 'Category' });
        if (!catCheck.ok) return res.status(400).json({ success: false, error: catCheck.error });

        const locCheck = readStringField(location, { required: false, maxLength: 120, singleLine: true, fieldName: 'Location' });
        if (!locCheck.ok) return res.status(400).json({ success: false, error: locCheck.error });

        const spaceCheck = readStringField(spaceType, { required: false, maxLength: 100, singleLine: true, fieldName: 'Space type' });
        if (!spaceCheck.ok) return res.status(400).json({ success: false, error: spaceCheck.error });

        const notesCheck = readStringField(notes, { required: false, maxLength: 1000, fieldName: 'Notes' });
        if (!notesCheck.ok) return res.status(400).json({ success: false, error: notesCheck.error });

        let sanitizedWorkTypes = [];
        if (workTypes !== undefined && workTypes !== null) {
            if (!Array.isArray(workTypes) || workTypes.length > 15) {
                return res.status(400).json({ success: false, error: 'Selected work types must be a list of at most 15 items.' });
            }
            for (const item of workTypes) {
                const wCheck = readStringField(item, { required: true, minLength: 1, maxLength: 150, singleLine: true, fieldName: 'Work item' });
                if (!wCheck.ok) return res.status(400).json({ success: false, error: wCheck.error });
                sanitizedWorkTypes.push(wCheck.value);
            }
        }

        let cleanSqFt = 1000;
        if (sqFt !== undefined && sqFt !== null && sqFt !== '') {
            const parsedSqFt = Number(sqFt);
            if (!Number.isFinite(parsedSqFt) || parsedSqFt < 150 || parsedSqFt > 50000) {
                return res.status(400).json({ success: false, error: 'Area must be between 150 and 50,000 sq.ft.' });
            }
            cleanSqFt = parsedSqFt;
        }

        let cleanApproxMin = 0;
        let cleanApproxMax = 0;
        const hasApproxMin = approxMin !== undefined && approxMin !== null && approxMin !== '';
        const hasApproxMax = approxMax !== undefined && approxMax !== null && approxMax !== '';
        if (hasApproxMin || hasApproxMax) {
            const minVal = Number(approxMin);
            const maxVal = Number(approxMax);
            if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal < 0 || maxVal < 0 || maxVal > 1000000000 || minVal > maxVal) {
                return res.status(400).json({ success: false, error: 'Estimated range values are invalid.' });
            }
            cleanApproxMin = minVal;
            cleanApproxMax = maxVal;
        }

        const floorPlanCheck = validateBinaryDataUri(floorPlanData, {
            allowedMimes: ALLOWED_FLOORPLAN_MIMES,
            maxBytes: MAX_FLOORPLAN_BYTES,
            label: 'Floor plan'
        });
        if (!floorPlanCheck.ok) return res.status(400).json({ success: false, error: floorPlanCheck.error });

        const safeFloorPlanName = sanitizeFilename(floorPlanName);

        if (IS_CLOUDINARY_CONFIGURED && floorPlanCheck.buffer) {
            uploadedFloorPlan = await uploadBufferToCloudinary({
                buffer: floorPlanCheck.buffer,
                mime: floorPlanCheck.mime,
                category: 'floorplans',
                accessType: 'authenticated'
            });
        }

        const workSummary = sanitizedWorkTypes.length
            ? sanitizedWorkTypes.join(', ')
            : 'General Interior Scope';

        const budgetRangeText = cleanApproxMin && cleanApproxMax
            ? `Approx ₹${cleanApproxMin.toLocaleString('en-IN')} – ₹${cleanApproxMax.toLocaleString('en-IN')}`
            : 'Exact Quote Requested';

        const { rawToken: trackingToken, trackingTokenHash, issuedAt: trackingTokenIssuedAt } = issueTrackingTokenPair();

        const newQuery = new Inquiry({
            id: generateReferenceId('CC'),
            name: verifiedName || 'Client',
            phone: phoneCheck.value,
            location: locCheck.value || 'Anantapur',
            spaceType: `${spaceCheck.value || 'Residential'} (${cleanSqFt} sq.ft) — ${catCheck.value}`,
            budget: budgetRangeText,
            notes: [`Work: ${workSummary}`, verifiedEmail ? `Email: ${verifiedEmail}` : '', notesCheck.value ? `Notes: ${notesCheck.value}` : '']
                .filter(Boolean)
                .join(' | '),
            floorPlanName: safeFloorPlanName,
            floorPlanData: uploadedFloorPlan ? '' : floorPlanCheck.value,
            floorPlanPublicId: uploadedFloorPlan ? uploadedFloorPlan.publicId : '',
            floorPlanResourceType: uploadedFloorPlan ? uploadedFloorPlan.resourceType : '',
            floorPlanDeliveryType: uploadedFloorPlan ? uploadedFloorPlan.deliveryType : '',
            floorPlanFormat: uploadedFloorPlan ? uploadedFloorPlan.format : '',
            floorPlanMime: floorPlanCheck.mime || '',
            trackingTokenHash,
            trackingTokenIssuedAt
        });

        await newQuery.save();
        console.log(`[EXACT QUOTE SAVED] ${newQuery.id} | ${catCheck.value}`);

        if (ADMIN_EMAIL && GMAIL_APP_PASSWORD) {
            const mailOptions = {
                from: ADMIN_EMAIL,
                to: ADMIN_EMAIL,
                subject: `📋 Exact Quote Request: ${stripHeaderControlChars(newQuery.name)} (${stripHeaderControlChars(catCheck.value)})`,
                text:
                    `A signed-in client requested an exact quotation!\n\n` +
                    `Reference ID: ${newQuery.id}\n` +
                    `Client Name: ${newQuery.name}\n` +
                    `Email: ${verifiedEmail || 'N/A'}\n` +
                    `Phone: ${newQuery.phone}\n` +
                    `Location: ${newQuery.location}\n` +
                    `Space & Area: ${newQuery.spaceType}\n` +
                    `Category: ${catCheck.value}\n` +
                    `Work Types: ${workSummary}\n` +
                    `Approx Range Shown: ${budgetRangeText}\n` +
                    (notesCheck.value ? `Notes: ${notesCheck.value}\n` : '')
            };
            transporter.sendMail(mailOptions, (err) => {
                if (err) console.error('[EXACT QUOTE EMAIL ERROR]:', err.message);
            });
        }

        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.status(201).json({
            success: true,
            inquiryId: newQuery.id,
            trackingToken,
            trackingPath: buildTrackingPath(newQuery.id, trackingToken),
            message: 'Exact quotation request recorded.'
        });
    } catch (err) {
        if (uploadedFloorPlan) {
            await destroyCloudinaryAsset({
                publicId: uploadedFloorPlan.publicId,
                resourceType: uploadedFloorPlan.resourceType,
                type: uploadedFloorPlan.deliveryType
            });
        }
        console.error('[EXACT QUOTE ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Could not submit exact quotation request.' });
    }
});

// Admin endpoints for Google-logged-in clients & login logs
app.get('/api/admin/google-clients', requireAdminAuth, async (req, res) => {
    try {
        const accounts = await ClientAccount.find().sort({ lastLoginAt: -1 });
        const logs = await LoginLog.find().sort({ loggedInAt: -1 }).limit(50);
        res.json({ success: true, accounts, logs });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// Site Visit Appointment Schema
const siteVisitSchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    clientName: { type: String, required: true },
    phone: { type: String, required: true },
    location: { type: String, default: 'Anantapur' },
    preferredDate: { type: String, required: true },
    preferredSlot: { type: String, required: true },
    status: { type: String, default: 'Scheduled' },
    createdAt: { type: Date, default: Date.now }
});

const SiteVisit = mongoose.model('SiteVisit', siteVisitSchema);

// Book Free Site Visit (Client cookie + CSRF protected)
app.post('/api/site-visits', leadWriteLimiter, requireClientAuth, requireTrustedOrigin, requireSignedCsrf('client'), async (req, res) => {
    try {
        const { phone, location, preferredDate, preferredSlot } = req.body;

        const verifiedClientName = stripHeaderControlChars(
            String(req.clientUser.name || req.clientUser.email?.split('@')[0] || 'Client')
        ).slice(0, 100) || 'Client';

        const phoneCheck = validatePhoneField(phone, { required: true, fieldName: 'Phone number' });
        if (!phoneCheck.ok) return res.status(400).json({ success: false, error: phoneCheck.error });

        const locCheck = readStringField(location, { required: false, maxLength: 120, singleLine: true, fieldName: 'Location' });
        if (!locCheck.ok) return res.status(400).json({ success: false, error: locCheck.error });

        const dateCheck = readStringField(preferredDate, { required: true, maxLength: 20, singleLine: true, fieldName: 'Preferred date' });
        if (!dateCheck.ok || !ISO_DATE_REGEX.test(dateCheck.value) || Number.isNaN(Date.parse(dateCheck.value))) {
            return res.status(400).json({ success: false, error: 'Please select a valid preferred date.' });
        }

        const slotCheck = readStringField(preferredSlot, { required: true, maxLength: 60, singleLine: true, fieldName: 'Preferred time slot' });
        if (!slotCheck.ok || !ALLOWED_VISIT_SLOTS.has(slotCheck.value)) {
            return res.status(400).json({ success: false, error: 'Please select a valid preferred time slot.' });
        }

        const visit = await SiteVisit.create({
            id: generateReferenceId('SV'),
            clientName: verifiedClientName,
            phone: phoneCheck.value,
            location: locCheck.value || 'Anantapur',
            preferredDate: dateCheck.value,
            preferredSlot: slotCheck.value
        });

        console.log(`[SITE VISIT BOOKED] ${visit.id} | ${visit.preferredDate}`);

        if (ADMIN_EMAIL && GMAIL_APP_PASSWORD) {
            transporter.sendMail({
                from: ADMIN_EMAIL,
                to: ADMIN_EMAIL,
                subject: `📍 Site Visit Booked: ${stripHeaderControlChars(visit.clientName)} (${visit.preferredDate})`,
                text: `Site Visit ID: ${visit.id}\nClient: ${visit.clientName}\nPhone: ${visit.phone}\nLocation: ${visit.location}\nDate: ${visit.preferredDate}\nSlot: ${visit.preferredSlot}`
            }, (err) => {
                if (err) console.error('[SITE VISIT EMAIL ERROR]:', err.message);
            });
        }

        res.status(201).json({ success: true, visitId: visit.id });
    } catch (err) {
        console.error('[SITE VISIT ERROR]:', err.message);
        res.status(500).json({ success: false, error: 'Could not book site visit.' });
    }
});

// Admin: Fetch Site Visits (Protected by Admin JWT)
app.get('/api/admin/site-visits', requireAdminAuth, async (req, res) => {
    try {
        const visits = await SiteVisit.find().sort({ createdAt: -1 });
        res.json({ success: true, visits });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// =====================================================================
// PHASE 2 STAGE 1: AI Chatbot Foundation & Owner-Approval Draft Queue
// =====================================================================
const AI_FALLBACK_LINKS = Object.freeze({
    quoteUrl: '/#quote',
    estimatorUrl: '/estimate',
    whatsappUrl: 'https://wa.me/917981103495'
});

function buildDefaultDraftReplyText(draft) {
    const minStr = Number(draft.indicativeMin || 0).toLocaleString('en-IN');
    const maxStr = Number(draft.indicativeMax || 0).toLocaleString('en-IN');
    return `Hello ${draft.clientName || 'Client'}, thank you for contacting Crown & Crest Interiors! Based on your ${draft.spaceType} (${draft.sqFt} sq.ft) in the ${draft.categoryLabel} package, your studio-reviewed indicative pre-GST estimate is ₹${minStr} – ₹${maxStr} (${draft.timelineWindow}). Final itemised pricing will be locked after a free laser site measurement in ${draft.location || 'Anantapur'}.`;
}

function toPublicChatSession(session, config) {
    const maxTurns = config?.sessionMaxTurns || 20;
    const turns = Number(session.turnCount) || 0;
    return {
        sessionId: session.sessionId,
        channel: session.channel || 'web',
        authType: session.authType,
        turnCount: turns,
        remainingTurns: Math.max(0, maxTurns - turns),
        capturedLead: {
            name: session.capturedLead?.name || '',
            phone: session.capturedLead?.phone || '',
            location: session.capturedLead?.location || '',
            spaceType: session.capturedLead?.spaceType || '',
            sqFt: session.capturedLead?.sqFt || null,
            categoryKey: session.capturedLead?.categoryKey || '',
            workIds: Array.isArray(session.capturedLead?.workIds) ? session.capturedLead.workIds : [],
            notes: session.capturedLead?.notes || ''
        }
    };
}

function toPublicQuotationDraft(doc) {
    const d = doc && typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
    delete d.__v;
    return {
        draftId: d.draftId,
        chatSessionId: d.chatSessionId || '',
        linkedInquiryId: d.linkedInquiryId || '',
        channel: d.channel || 'web',
        clientName: d.clientName || 'Prospective Client',
        phone: d.phone || '',
        location: d.location || 'Anantapur',
        spaceType: d.spaceType,
        sqFt: d.sqFt,
        categoryKey: d.categoryKey,
        categoryLabel: d.categoryLabel,
        workItems: Array.isArray(d.workItems) ? d.workItems : [],
        indicativeMin: d.indicativeMin,
        indicativeMax: d.indicativeMax,
        timelineWindow: d.timelineWindow,
        aiSummaryText: d.aiSummaryText || '',
        approvedReplyText: d.approvedReplyText || '',
        reviewNotes: d.reviewNotes || '',
        status: d.status || 'PendingApproval',
        approvedBy: d.approvedBy || '',
        reviewedAt: d.reviewedAt || null,
        createdAt: d.createdAt
    };
}

function verifyAnonChatTokenHash(rawToken, expectedHashHex) {
    if (!CHAT_TOKEN_REGEX.test(String(rawToken || '')) || !TRACKING_HASH_REGEX.test(String(expectedHashHex || ''))) {
        return false;
    }
    const actualBuf = Buffer.from(hashTrackingToken(rawToken), 'hex');
    const expectedBuf = Buffer.from(expectedHashHex, 'hex');
    return actualBuf.length === expectedBuf.length && crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function extractBriefHintsFromMessage(userMessage) {
    const text = String(userMessage || '');
    const hints = {};
    const sqftMatch = text.match(/\b(\d{3,5})\s*(?:sq\.?\s*ft|sqft|sft)\b/i);
    if (sqftMatch) {
        const n = Number(sqftMatch[1]);
        if (Number.isFinite(n) && n >= 150 && n <= 50000) hints.sqFt = n;
    }
    if (/\b1\s*bhk\b/i.test(text)) hints.spaceType = '1 BHK Flat';
    else if (/\b2\s*bhk\b/i.test(text)) hints.spaceType = '2 BHK Flat';
    else if (/\b3\s*bhk\b/i.test(text)) hints.spaceType = '3 BHK Flat';
    else if (/\b(?:4\s*bhk|villa)\b/i.test(text)) hints.spaceType = '4 BHK / Villa';
    else if (/\b(?:commercial|office)\b/i.test(text)) hints.spaceType = 'Commercial / Office';

    if (/\b(?:budget|essential)\b/i.test(text)) hints.categoryKey = 'budget';
    else if (/\b(?:mid[- ]?range|signature)\b/i.test(text)) hints.categoryKey = 'mid';
    else if (/\b(?:premium|prestige|luxury|luxe)\b/i.test(text)) hints.categoryKey = 'premium';
    return hints;
}

function requireChatDraftClientAuth(req, res, next) {
    const rawToken = req.cookies?.[CLIENT_SESSION_COOKIE] || '';
    const decoded = verifyClientJwt(rawToken);
    if (!decoded) {
        if (rawToken) clearCookieWithOpts(res, CLIENT_SESSION_COOKIE, clientSessionCookieOpts());
        return res.status(401).json({
            success: false,
            code: 'AUTH_REQUIRED',
            requiresAuth: true,
            message: 'Please sign in or sign up with Google to get your quotation.',
            error: 'Please sign in or sign up with Google to get your quotation.'
        });
    }
    req.clientUser = decoded;
    next();
}

async function resolveOrCreateChatSession(req, res, { createIfMissing = false, requestedSessionId = '' } = {}) {
    const clientUser = verifyClientJwt(req.cookies?.[CLIENT_SESSION_COOKIE]);
    const cleanRequestedId = String(requestedSessionId || '').trim().toUpperCase();

    if (cleanRequestedId && !CHAT_SESSION_ID_REGEX.test(cleanRequestedId)) {
        return { ok: false, status: 400, error: 'Invalid chat session ID format.' };
    }

    const rawChatCookie = String(req.cookies?.[CHAT_SESSION_COOKIE] || '').trim();
    const hasValidChatCookie = CHAT_TOKEN_REGEX.test(rawChatCookie);

    async function promoteAnonSessionForClient(anonSession) {
        if (!clientUser || !anonSession || anonSession.authType !== 'anon' || anonSession.clientUserId) {
            return null;
        }
        if (!hasValidChatCookie || !verifyAnonChatTokenHash(rawChatCookie, anonSession.anonTokenHash)) {
            return null;
        }
        const promoted = await ChatSession.findOneAndUpdate(
            {
                sessionId: anonSession.sessionId,
                authType: 'anon',
                clientUserId: '',
                anonTokenHash: anonSession.anonTokenHash
            },
            {
                $set: {
                    authType: 'client',
                    clientUserId: clientUser.email,
                    anonTokenHash: '',
                    'capturedLead.name': anonSession.capturedLead?.name || stripControlText(clientUser.name || '', { singleLine: true, maxLength: 80 }),
                    'capturedLead.phone': anonSession.capturedLead?.phone || stripControlText(clientUser.phone || '', { singleLine: true, maxLength: 20 }),
                    lastMessageAt: new Date()
                }
            },
            { returnDocument: 'after' }
        );
        if (promoted) {
            clearCookieWithOpts(res, CHAT_SESSION_COOKIE, chatSessionCookieOpts());
        }
        return promoted;
    }

    if (clientUser) {
        if (cleanRequestedId) {
            const existing = await ChatSession.findOne({ sessionId: cleanRequestedId });
            if (!existing) {
                return { ok: false, status: 404, error: 'Chat session not found.' };
            }
            if (existing.authType === 'client') {
                if (existing.clientUserId !== clientUser.email) {
                    return { ok: false, status: 403, error: 'Access denied for this chat session.' };
                }
                return { ok: true, session: existing, promoted: false };
            }
            const promoted = await promoteAnonSessionForClient(existing);
            if (!promoted) {
                return { ok: false, status: 403, error: 'Access denied for this chat session.' };
            }
            return { ok: true, session: promoted, promoted: true };
        }
        if (hasValidChatCookie) {
            const unownedCandidate = await ChatSession.findOne({
                authType: 'anon',
                anonTokenHash: hashTrackingToken(rawChatCookie),
                clientUserId: ''
            }).sort({ lastMessageAt: -1 });
            if (unownedCandidate) {
                const promoted = await promoteAnonSessionForClient(unownedCandidate);
                if (promoted) {
                    return { ok: true, session: promoted, promoted: true };
                }
            }
        }
        if (!createIfMissing) {
            const latest = await ChatSession.findOne({ authType: 'client', clientUserId: clientUser.email }).sort({ lastMessageAt: -1 });
            if (!latest) return { ok: false, status: 404, error: 'No active chat session found.' };
            return { ok: true, session: latest, promoted: false };
        }
        const session = await ChatSession.create({
            sessionId: `CS-${crypto.randomBytes(8).toString('hex').toUpperCase()}`,
            channel: 'web',
            authType: 'client',
            clientUserId: clientUser.email,
            capturedLead: {
                name: stripControlText(clientUser.name || '', { singleLine: true, maxLength: 80 }),
                phone: stripControlText(clientUser.phone || '', { singleLine: true, maxLength: 20 }),
                location: 'Anantapur'
            }
        });
        return { ok: true, session, promoted: false };
    }

    let rawCookie = rawChatCookie;
    const hasValidCookie = hasValidChatCookie;

    if (!hasValidCookie) {
        if (!createIfMissing) {
            return { ok: false, status: 401, error: 'Active chat session cookie is required.' };
        }
        if (cleanRequestedId) {
            return { ok: false, status: 403, error: 'Access denied for this chat session.' };
        }
        rawCookie = crypto.randomBytes(16).toString('hex');
        res.cookie(CHAT_SESSION_COOKIE, rawCookie, chatSessionCookieOpts());
    }

    const tokenHash = hashTrackingToken(rawCookie);
    if (cleanRequestedId) {
        const existing = await ChatSession.findOne({ sessionId: cleanRequestedId });
        if (!existing) {
            return { ok: false, status: 404, error: 'Chat session not found.' };
        }
        if (existing.authType !== 'anon' || !verifyAnonChatTokenHash(rawCookie, existing.anonTokenHash)) {
            return { ok: false, status: 403, error: 'Access denied for this chat session.' };
        }
        return { ok: true, session: existing, promoted: false };
    }

    if (!createIfMissing) {
        const latest = await ChatSession.findOne({ authType: 'anon', anonTokenHash: tokenHash }).sort({ lastMessageAt: -1 });
        if (!latest) return { ok: false, status: 404, error: 'No active chat session found.' };
        return { ok: true, session: latest, promoted: false };
    }

    const session = await ChatSession.create({
        sessionId: `CS-${crypto.randomBytes(8).toString('hex').toUpperCase()}`,
        channel: 'web',
        authType: 'anon',
        anonTokenHash: tokenHash,
        capturedLead: { location: 'Anantapur' }
    });
    return { ok: true, session, promoted: false };
}

async function reserveAiDailyTurnSlot(dailyMaxTurns) {
    const safeDailyCap = Math.max(1, Math.trunc(Number(dailyMaxTurns) || 1));
    const dateKey = new Date().toISOString().slice(0, 10);
    await AiDailyUsage.updateOne(
        { dateKey },
        { $setOnInsert: { dateKey, turnCount: 0, updatedAt: new Date() } },
        { upsert: true }
    );
    const updated = await AiDailyUsage.findOneAndUpdate(
        { dateKey, turnCount: mongoose.trusted({ $lt: safeDailyCap }) },
        { $inc: { turnCount: 1 }, $set: { updatedAt: new Date() } },
        { new: true }
    );
    return updated ? { ok: true, dateKey, turnCount: updated.turnCount } : { ok: false, dateKey };
}

app.get('/api/chat/status', (req, res) => {
    const config = readAiConfig();
    res.json({ success: true, ai: toPublicAiStatus(config) });
});

app.post('/api/chat/session', chatSessionLimiter, requireTrustedOrigin, requireSignedCsrf('client-or-anon'), async (req, res) => {
    try {
        const config = readAiConfig();
        const resolved = await resolveOrCreateChatSession(req, res, {
            createIfMissing: true,
            requestedSessionId: req.body?.sessionId || ''
        });
        if (!resolved.ok) {
            return res.status(resolved.status).json({ success: false, error: resolved.error });
        }
        const history = await ChatMessage.find({ sessionId: resolved.session.sessionId })
            .sort({ createdAt: 1 })
            .limit(40)
            .lean();

        const isAuthenticated = resolved.session.authType === 'client';
        let unlockedEstimate = null;
        if (isAuthenticated && resolved.session.capturedLead?.categoryKey && resolved.session.capturedLead?.sqFt) {
            const calc = calculatePreliminaryEstimate({
                categoryKey: resolved.session.capturedLead.categoryKey,
                spaceType: resolved.session.capturedLead.spaceType || '2 BHK Flat',
                sqFt: resolved.session.capturedLead.sqFt,
                workIds: resolved.session.capturedLead.workIds
            });
            if (calc.ok) unlockedEstimate = calc.estimate;
        }

        return res.json({
            success: true,
            authenticated: isAuthenticated,
            promoted: Boolean(resolved.promoted),
            ai: toPublicAiStatus(config),
            fallback: AI_FALLBACK_LINKS,
            estimate: unlockedEstimate,
            session: toPublicChatSession(resolved.session, config),
            messages: history.map(m => ({
                role: m.role,
                content: m.content,
                language: m.language || 'en',
                createdAt: m.createdAt
            }))
        });
    } catch (err) {
        console.error('[CHAT SESSION ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not initialize chat session.' });
    }
});

app.post('/api/chat/message', chatBurstLimiter, chatHourlyLimiter, requireTrustedOrigin, requireSignedCsrf('client-or-anon'), async (req, res) => {
    try {
        const config = readAiConfig();
        if (!config.enabled || !config.configured) {
            return res.status(503).json({
                success: false,
                code: 'AI_DISABLED',
                fallback: AI_FALLBACK_LINKS,
                error: 'AI concierge is currently paused. Use our instant estimator or WhatsApp studio.'
            });
        }

        const msgCheck = readStringField(req.body?.message, {
            required: true,
            minLength: 1,
            maxLength: config.maxMessageChars,
            singleLine: false,
            fieldName: 'Message'
        });
        if (!msgCheck.ok) {
            return res.status(400).json({ success: false, error: msgCheck.error });
        }

        const resolved = await resolveOrCreateChatSession(req, res, {
            createIfMissing: false,
            requestedSessionId: req.body?.sessionId || ''
        });
        if (!resolved.ok) {
            return res.status(resolved.status).json({ success: false, error: resolved.error });
        }
        const { session } = resolved;
        const isAuthenticated = session.authType === 'client';

        if ((session.turnCount || 0) >= config.sessionMaxTurns) {
            return res.status(429).json({
                success: false,
                code: 'AI_SESSION_CAP',
                fallback: AI_FALLBACK_LINKS,
                error: 'Session message limit reached. Continue with our Estimator page or WhatsApp studio.'
            });
        }

        const dailySlot = await reserveAiDailyTurnSlot(config.dailyMaxTurns);
        if (!dailySlot.ok) {
            return res.status(429).json({
                success: false,
                code: 'AI_DAILY_CAP',
                fallback: AI_FALLBACK_LINKS,
                error: 'Daily AI concierge capacity reached. Please use our Estimator page or WhatsApp studio.'
            });
        }

        const recentHistory = await ChatMessage.find({ sessionId: session.sessionId })
            .sort({ createdAt: -1 })
            .limit(12)
            .lean();
        const promptMessages = [
            ...recentHistory.reverse().map(m => ({ role: m.role, content: m.content })),
            { role: 'user', content: msgCheck.value }
        ];

        const aiResult = await generateAiTurn(config, {
            systemPrompt: buildSystemPrompt({ isAuthenticated }),
            messages: promptMessages
        });

        const fallbackHints = extractBriefHintsFromMessage(msgCheck.value);
        const rawExtracted = aiResult.extractedBrief && typeof aiResult.extractedBrief === 'object'
            ? { ...fallbackHints, ...aiResult.extractedBrief }
            : fallbackHints;
        if (!rawExtracted.sqFt && fallbackHints.sqFt) rawExtracted.sqFt = fallbackHints.sqFt;
        if (!rawExtracted.categoryKey && fallbackHints.categoryKey) rawExtracted.categoryKey = fallbackHints.categoryKey;
        if (!rawExtracted.spaceType && fallbackHints.spaceType) rawExtracted.spaceType = fallbackHints.spaceType;

        const mergedBrief = validateExtractedBrief(rawExtracted, session.capturedLead || {});
        let computedEstimate = null;
        let requiresAuth = false;
        let finalReplyText = '';
        let replyLanguage = aiResult.language || 'en';
        let replyGuarded = false;

        if (isAuthenticated) {
            if (mergedBrief.categoryKey && mergedBrief.sqFt) {
                const calc = calculatePreliminaryEstimate({
                    categoryKey: mergedBrief.categoryKey,
                    spaceType: mergedBrief.spaceType || '2 BHK Flat',
                    sqFt: mergedBrief.sqFt,
                    workIds: mergedBrief.workIds
                });
                if (calc.ok) computedEstimate = calc.estimate;
            }
            const guarded = guardAssistantReply(aiResult.replyText, { estimate: computedEstimate });
            finalReplyText = guarded.replyText;
            replyGuarded = guarded.guarded;
            if (replyGuarded) {
                console.warn(`[AI OUTPUT GUARD TRIGGERED] session=${session.sessionId}`);
            }
        } else {
            computedEstimate = null;
            const unauthGuard = guardUnauthenticatedPricingReply(aiResult.replyText, {
                userMessage: msgCheck.value,
                language: aiResult.language || 'en'
            });
            requiresAuth = unauthGuard.requiresAuth;
            finalReplyText = unauthGuard.replyText;
            replyLanguage = unauthGuard.language;
            replyGuarded = unauthGuard.guarded;
            if (replyGuarded) {
                console.warn(`[AI UNAUTH PRICING GUARD TRIGGERED] session=${session.sessionId}`);
            }
        }

        await ChatMessage.create([
            {
                sessionId: session.sessionId,
                channel: session.channel || 'web',
                role: 'user',
                content: msgCheck.value,
                language: replyLanguage
            },
            {
                sessionId: session.sessionId,
                channel: session.channel || 'web',
                role: 'assistant',
                content: finalReplyText,
                language: replyLanguage,
                providerMeta: {
                    provider: config.provider,
                    model: config.model,
                    guarded: replyGuarded
                }
            }
        ]);

        let createdDraft = null;
        const shouldCreateDraft = Boolean(
            isAuthenticated &&
            aiResult.readyForDraft &&
            computedEstimate &&
            (session.draftCount || 0) < 3
        );
        if (shouldCreateDraft) {
            const draft = await QuotationDraft.create({
                draftId: generateReferenceId('QD'),
                chatSessionId: session.sessionId,
                channel: session.channel || 'web',
                clientName: mergedBrief.name || 'Prospective Client',
                phone: mergedBrief.phone || '',
                location: mergedBrief.location || 'Anantapur',
                spaceType: computedEstimate.spaceType,
                sqFt: computedEstimate.sqFt,
                categoryKey: computedEstimate.categoryKey,
                categoryLabel: computedEstimate.categoryLabel,
                workItems: computedEstimate.selectedWorkNames,
                indicativeMin: computedEstimate.approxMin,
                indicativeMax: computedEstimate.approxMax,
                timelineWindow: computedEstimate.timelineWindow,
                aiSummaryText: finalReplyText,
                status: 'PendingApproval'
            });
            createdDraft = toPublicQuotationDraft(draft);
        }

        const updatedSession = await ChatSession.findOneAndUpdate(
            { sessionId: session.sessionId },
            {
                $inc: { turnCount: 1, ...(createdDraft ? { draftCount: 1 } : {}) },
                $set: { capturedLead: mergedBrief, lastMessageAt: new Date() }
            },
            { returnDocument: 'after' }
        );

        return res.json({
            success: true,
            authenticated: isAuthenticated,
            requiresAuth,
            reply: finalReplyText,
            language: replyLanguage,
            guarded: replyGuarded,
            estimate: computedEstimate,
            draft: createdDraft,
            session: toPublicChatSession(updatedSession || session, config)
        });
    } catch (err) {
        console.error('[CHAT MESSAGE ERROR]:', err.message);
        return res.status(502).json({
            success: false,
            code: 'AI_PROVIDER_UNAVAILABLE',
            fallback: AI_FALLBACK_LINKS,
            error: 'AI concierge could not respond right now. Please use our Estimator or WhatsApp studio.'
        });
    }
});

app.post('/api/chat/drafts', leadWriteLimiter, requireChatDraftClientAuth, requireTrustedOrigin, requireSignedCsrf('client'), async (req, res) => {
    try {
        const resolved = await resolveOrCreateChatSession(req, res, {
            createIfMissing: true,
            requestedSessionId: req.body?.sessionId || ''
        });
        if (!resolved.ok) {
            return res.status(resolved.status).json({ success: false, error: resolved.error });
        }
        const { session } = resolved;
        if ((session.draftCount || 0) >= 3) {
            return res.status(429).json({
                success: false,
                error: 'Maximum pending quotation drafts created for this chat session.'
            });
        }

        const { name, phone, location, spaceType, sqFt, categoryKey, workIds, notes } = req.body;
        const nameCheck = readStringField(name || req.clientUser?.name || session.capturedLead?.name || 'Prospective Client', { required: true, minLength: 2, maxLength: 100, singleLine: true, fieldName: 'Name' });
        if (!nameCheck.ok) return res.status(400).json({ success: false, error: nameCheck.error });

        const phoneCheck = validatePhoneField(phone || session.capturedLead?.phone || '', { required: false, fieldName: 'Phone number' });
        if (!phoneCheck.ok) return res.status(400).json({ success: false, error: phoneCheck.error });

        const locCheck = readStringField(location || session.capturedLead?.location || 'Anantapur', { required: false, maxLength: 120, singleLine: true, fieldName: 'Location' });
        if (!locCheck.ok) return res.status(400).json({ success: false, error: locCheck.error });

        const notesCheck = readStringField(notes, { required: false, maxLength: 500, singleLine: true, fieldName: 'Notes' });
        if (!notesCheck.ok) return res.status(400).json({ success: false, error: notesCheck.error });

        const calc = calculatePreliminaryEstimate({ categoryKey, spaceType, sqFt, workIds });
        if (!calc.ok) {
            return res.status(400).json({ success: false, error: calc.error });
        }

        const est = calc.estimate;
        const draft = await QuotationDraft.create({
            draftId: generateReferenceId('QD'),
            chatSessionId: session.sessionId,
            channel: session.channel || 'web',
            clientName: nameCheck.value,
            phone: phoneCheck.value || '',
            location: locCheck.value || 'Anantapur',
            spaceType: est.spaceType,
            sqFt: est.sqFt,
            categoryKey: est.categoryKey,
            categoryLabel: est.categoryLabel,
            workItems: est.selectedWorkNames,
            indicativeMin: est.approxMin,
            indicativeMax: est.approxMax,
            timelineWindow: est.timelineWindow,
            aiSummaryText: notesCheck.value || `${est.spaceType} (${est.sqFt} sq.ft) — ${est.categoryLabel}: ${est.formattedRange}`,
            status: 'PendingApproval'
        });

        await ChatSession.updateOne({ sessionId: session.sessionId }, { $inc: { draftCount: 1 }, $set: { lastMessageAt: new Date() } });
        return res.status(201).json({
            success: true,
            draft: toPublicQuotationDraft(draft),
            message: 'Quotation draft saved for Crown & Crest owner review.'
        });
    } catch (err) {
        console.error('[CHAT DRAFT CREATE ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not save quotation draft.' });
    }
});

// Admin AI Quotation Drafts Queue (Protected by Admin Cookie + CSRF)
app.get('/api/admin/ai-drafts', requireAdminAuth, async (req, res) => {
    try {
        const drafts = await QuotationDraft.find().sort({ createdAt: -1 }).limit(100);
        return res.json({
            success: true,
            aiStatus: toPublicAiStatus(readAiConfig()),
            drafts: drafts.map(toPublicQuotationDraft)
        });
    } catch (err) {
        console.error('[ADMIN AI DRAFTS FETCH ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not load AI quotation drafts.' });
    }
});

app.patch('/api/admin/ai-drafts/:id', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), async (req, res) => {
    try {
        const draftId = String(req.params.id || '').trim().toUpperCase();
        if (!DRAFT_ID_REGEX.test(draftId)) {
            return res.status(400).json({ success: false, error: 'Invalid quotation draft ID format.' });
        }
        const updateSet = {};
        if (req.body?.approvedReplyText !== undefined) {
            const replyCheck = readStringField(req.body.approvedReplyText, { required: false, maxLength: 2000, singleLine: false, fieldName: 'Reply text' });
            if (!replyCheck.ok) return res.status(400).json({ success: false, error: replyCheck.error });
            updateSet.approvedReplyText = replyCheck.value;
        }
        if (req.body?.reviewNotes !== undefined) {
            const notesCheck = readStringField(req.body.reviewNotes, { required: false, maxLength: 500, singleLine: true, fieldName: 'Review notes' });
            if (!notesCheck.ok) return res.status(400).json({ success: false, error: notesCheck.error });
            updateSet.reviewNotes = notesCheck.value;
        }
        if (req.body?.indicativeMin !== undefined || req.body?.indicativeMax !== undefined) {
            const minVal = Number(req.body.indicativeMin);
            const maxVal = Number(req.body.indicativeMax);
            if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal < 0 || maxVal < 0 || minVal > maxVal || maxVal > 1000000000) {
                return res.status(400).json({ success: false, error: 'Adjusted quote range values are invalid.' });
            }
            updateSet.indicativeMin = Math.round(minVal);
            updateSet.indicativeMax = Math.round(maxVal);
        }
        if (Object.keys(updateSet).length === 0) {
            return res.status(400).json({ success: false, error: 'No editable draft fields provided.' });
        }
        const updated = await QuotationDraft.findOneAndUpdate({ draftId }, { $set: updateSet }, { new: true });
        if (!updated) return res.status(404).json({ success: false, error: 'Quotation draft not found.' });
        return res.json({ success: true, draft: toPublicQuotationDraft(updated) });
    } catch (err) {
        console.error('[ADMIN AI DRAFT UPDATE ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not update quotation draft.' });
    }
});

app.post('/api/admin/ai-drafts/:id/approve', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), async (req, res) => {
    try {
        const draftId = String(req.params.id || '').trim().toUpperCase();
        if (!DRAFT_ID_REGEX.test(draftId)) {
            return res.status(400).json({ success: false, error: 'Invalid quotation draft ID format.' });
        }
        const existing = await QuotationDraft.findOne({ draftId });
        if (!existing) {
            return res.status(404).json({ success: false, error: 'Quotation draft not found.' });
        }
        const replyCheck = readStringField(req.body?.approvedReplyText, { required: false, maxLength: 2000, singleLine: false, fieldName: 'Approved reply text' });
        if (!replyCheck.ok) return res.status(400).json({ success: false, error: replyCheck.error });

        const notesCheck = readStringField(req.body?.reviewNotes, { required: false, maxLength: 500, singleLine: true, fieldName: 'Review notes' });
        if (!notesCheck.ok) return res.status(400).json({ success: false, error: notesCheck.error });

        const finalReply = replyCheck.value || existing.approvedReplyText || buildDefaultDraftReplyText(existing);
        const updated = await QuotationDraft.findOneAndUpdate(
            { draftId },
            {
                $set: {
                    status: 'Approved',
                    approvedReplyText: finalReply,
                    ...(notesCheck.value ? { reviewNotes: notesCheck.value } : {}),
                    approvedBy: 'admin',
                    reviewedAt: new Date()
                }
            },
            { new: true }
        );
        console.log(`[AI DRAFT APPROVED] ${draftId}`);
        return res.json({ success: true, draft: toPublicQuotationDraft(updated) });
    } catch (err) {
        console.error('[ADMIN AI DRAFT APPROVE ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not approve quotation draft.' });
    }
});

app.post('/api/admin/ai-drafts/:id/reject', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), async (req, res) => {
    try {
        const draftId = String(req.params.id || '').trim().toUpperCase();
        if (!DRAFT_ID_REGEX.test(draftId)) {
            return res.status(400).json({ success: false, error: 'Invalid quotation draft ID format.' });
        }
        const notesCheck = readStringField(req.body?.reviewNotes, { required: false, maxLength: 500, singleLine: true, fieldName: 'Review notes' });
        if (!notesCheck.ok) return res.status(400).json({ success: false, error: notesCheck.error });

        const updated = await QuotationDraft.findOneAndUpdate(
            { draftId },
            {
                $set: {
                    status: 'Rejected',
                    ...(notesCheck.value ? { reviewNotes: notesCheck.value } : {}),
                    approvedBy: 'admin',
                    reviewedAt: new Date()
                }
            },
            { new: true }
        );
        if (!updated) {
            return res.status(404).json({ success: false, error: 'Quotation draft not found.' });
        }
        console.log(`[AI DRAFT REJECTED] ${draftId}`);
        return res.json({ success: true, draft: toPublicQuotationDraft(updated) });
    } catch (err) {
        console.error('[ADMIN AI DRAFT REJECT ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not reject quotation draft.' });
    }
});

// =====================================================================
// PHASE 2 META WEBHOOK INGESTION & ADMIN CONVERSATIONS INBOX
// =====================================================================
async function processInboundMetaMediaJobs(jobs, metaConfig) {
    if (!Array.isArray(jobs) || jobs.length === 0) return;
    for (const job of jobs) {
        const { messageId, attachmentDocId, att } = job;
        let uploadedAsset = null;
        try {
            let mediaUrl = att.mediaUrl || '';
            if (att.source === 'whatsapp') {
                const resolved = await resolveWhatsappMediaUrl({
                    config: metaConfig,
                    mediaId: att.mediaId
                });
                mediaUrl = resolved.mediaUrl;
            }

            const downloaded = await fetchSafeMetaBinary({
                mediaUrl,
                authBearerToken: att.source === 'whatsapp' ? metaConfig.whatsappAccessToken : '',
                maxBytes: metaConfig.mediaMaxBytes,
                timeoutMs: metaConfig.mediaTimeoutMs,
                allowedTestOrigin: metaConfig.testMediaOrigin || ''
            });

            if (!IS_CLOUDINARY_CONFIGURED) {
                throw new Error('Cloud media storage is not configured.');
            }

            const targetCategory = downloaded.mime === 'application/pdf'
                ? 'floorplans'
                : (att.category === 'floorplans' ? 'floorplans' : 'progress');

            uploadedAsset = await uploadBufferToCloudinary({
                buffer: downloaded.buffer,
                mime: downloaded.mime,
                category: targetCategory,
                accessType: 'authenticated'
            });

            await ChatMessage.updateOne(
                { _id: messageId, 'attachments._id': attachmentDocId },
                {
                    $set: {
                        'attachments.$.publicId': uploadedAsset.publicId,
                        'attachments.$.resourceType': uploadedAsset.resourceType,
                        'attachments.$.deliveryType': uploadedAsset.deliveryType,
                        'attachments.$.format': uploadedAsset.format,
                        'attachments.$.mime': uploadedAsset.mime,
                        'attachments.$.category': targetCategory,
                        'attachments.$.status': 'stored',
                        'attachments.$.errorReason': '',
                        'attachments.$.uploadedAt': new Date()
                    }
                }
            );
        } catch (err) {
            if (uploadedAsset?.publicId) {
                await destroyCloudinaryAsset({
                    publicId: uploadedAsset.publicId,
                    resourceType: uploadedAsset.resourceType,
                    type: uploadedAsset.deliveryType
                }).catch(() => {});
            }
            const safeErr = stripControlText(String(err?.message || 'Attachment rejected or unavailable.'), { singleLine: true, maxLength: 160 });
            await ChatMessage.updateOne(
                { _id: messageId, 'attachments._id': attachmentDocId },
                {
                    $set: {
                        'attachments.$.status': 'blocked',
                        'attachments.$.errorReason': safeErr
                    }
                }
            ).catch(() => {});
        }
    }
}

async function ingestMetaChannelEvents(channel, events, metaConfig) {
    let processed = 0;
    let deduplicated = 0;
    const mediaJobs = [];

    for (const ev of events || []) {
        try {
            await MetaWebhookEvent.create({
                channel,
                eventId: ev.eventId,
                senderId: ev.senderId
            });
        } catch (err) {
            if (err && err.code === 11000) {
                deduplicated += 1;
                continue;
            }
            throw err;
        }

        const newSessionId = `CS-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
        const ts = ev.timestamp || new Date();
        const session = await ChatSession.findOneAndUpdate(
            { channel, externalUserId: ev.senderId },
            {
                $setOnInsert: {
                    sessionId: newSessionId,
                    channel,
                    authType: 'client',
                    externalUserId: ev.senderId,
                    capturedLead: {
                        name: ev.senderName || (channel === 'whatsapp' ? 'WhatsApp Client' : 'Instagram Client'),
                        phone: channel === 'whatsapp' ? ev.senderId : '',
                        location: 'Anantapur'
                    },
                    createdAt: ts
                },
                $set: {
                    senderName: ev.senderName || (channel === 'whatsapp' ? 'WhatsApp Client' : 'Instagram Client'),
                    lastInboundAt: ts,
                    lastMessageAt: new Date()
                },
                $inc: { turnCount: 1, unreadCount: 1 }
            },
            { upsert: true, returnDocument: 'after' }
        );

        await MetaWebhookEvent.updateOne(
            { channel, eventId: ev.eventId },
            { $set: { sessionId: session.sessionId } }
        ).catch(() => {});

        const attSubdocs = (ev.attachments || []).map(att => ({
            publicId: '',
            resourceType: att.declaredMime === 'application/pdf' ? 'raw' : 'image',
            deliveryType: 'authenticated',
            format: '',
            mime: att.declaredMime || '',
            filename: att.filename || '',
            caption: att.caption || '',
            category: att.category === 'floorplans' ? 'floorplans' : 'progress',
            status: 'pending',
            errorReason: '',
            uploadedAt: null
        }));

        const msgDoc = await ChatMessage.create({
            sessionId: session.sessionId,
            channel,
            direction: 'inbound',
            externalMessageId: ev.eventId,
            deliveryStatus: 'received',
            role: 'user',
            content: ev.text,
            language: 'en',
            attachments: attSubdocs,
            createdAt: ts
        });

        (ev.attachments || []).forEach((att, idx) => {
            if (msgDoc.attachments?.[idx]?._id) {
                mediaJobs.push({
                    messageId: msgDoc._id,
                    attachmentDocId: msgDoc.attachments[idx]._id,
                    att
                });
            }
        });

        processed += 1;
    }

    if (mediaJobs.length > 0) {
        setImmediate(() => {
            processInboundMetaMediaJobs(mediaJobs, metaConfig).catch(err => {
                console.error('[META MEDIA JOB ERROR]:', err.message);
            });
        });
    }

    return { processed, deduplicated };
}

function serializeAdminConversationMessage(msg, sessionId) {
    const m = msg && typeof msg.toObject === 'function' ? msg.toObject() : msg;
    return {
        id: String(m._id),
        sessionId,
        channel: m.channel || 'web',
        direction: m.direction || (m.role === 'user' ? 'inbound' : 'outbound'),
        role: m.role,
        content: m.content || '',
        language: m.language || 'en',
        deliveryStatus: m.deliveryStatus || 'received',
        attachments: Array.isArray(m.attachments)
            ? m.attachments.map((att, idx) => ({
                index: idx,
                mime: att.mime || '',
                filename: att.filename || '',
                caption: att.caption || '',
                category: att.category || 'progress',
                status: att.status || 'pending',
                errorReason: att.errorReason || '',
                downloadUrl: att.status === 'stored' && att.publicId
                    ? `/api/admin/conversations/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(String(m._id))}/${idx}`
                    : ''
            }))
            : [],
        createdAt: m.createdAt
    };
}

app.get('/api/admin/conversations', requireAdminAuth, async (req, res) => {
    try {
        const rawChannel = String(req.query.channel || '').trim().toLowerCase();
        const filter = {};
        if (rawChannel && rawChannel !== 'all') {
            if (!ALLOWED_CHAT_CHANNELS.has(rawChannel)) {
                return res.status(400).json({ success: false, error: 'Invalid conversation channel filter.' });
            }
            filter.channel = rawChannel;
        }
        const sessions = await ChatSession.find(filter)
            .sort({ lastMessageAt: -1 })
            .limit(100)
            .lean();

        const sessionIds = sessions.map(s => s.sessionId);
        const latestMessages = sessionIds.length > 0
            ? await ChatMessage.aggregate([
                { $match: { sessionId: { $in: sessionIds } } },
                { $sort: { createdAt: -1 } },
                {
                    $group: {
                        _id: '$sessionId',
                        content: { $first: '$content' },
                        createdAt: { $first: '$createdAt' },
                        role: { $first: '$role' }
                    }
                }
            ])
            : [];
        const previewMap = new Map(latestMessages.map(m => [m._id, m]));

        const conversations = sessions.map(s => {
            const lastMsg = previewMap.get(s.sessionId);
            return {
                sessionId: s.sessionId,
                channel: s.channel || 'web',
                authType: s.authType || 'anon',
                senderName: s.senderName || s.capturedLead?.name || (s.channel === 'web' ? 'Web Visitor' : 'Client'),
                externalUserId: s.externalUserId || '',
                unreadCount: Number(s.unreadCount || 0),
                turnCount: Number(s.turnCount || 0),
                capturedLead: s.capturedLead || {},
                lastMessagePreview: lastMsg?.content ? String(lastMsg.content).slice(0, 120) : '',
                lastMessageAt: s.lastMessageAt || s.createdAt
            };
        });

        return res.json({
            success: true,
            metaStatus: toPublicMetaStatus(readMetaConfig()),
            conversations
        });
    } catch (err) {
        console.error('[ADMIN CONVERSATIONS ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not load conversations.' });
    }
});

app.get('/api/admin/conversations/:id/messages', requireAdminAuth, async (req, res) => {
    try {
        const sessionId = String(req.params.id || '').trim().toUpperCase();
        if (!CHAT_SESSION_ID_REGEX.test(sessionId)) {
            return res.status(400).json({ success: false, error: 'Invalid conversation session ID format.' });
        }
        const session = await ChatSession.findOneAndUpdate(
            { sessionId },
            { $set: { unreadCount: 0 } },
            { returnDocument: 'after' }
        ).lean();
        if (!session) {
            return res.status(404).json({ success: false, error: 'Conversation not found.' });
        }
        const [messages, drafts] = await Promise.all([
            ChatMessage.find({ sessionId }).sort({ createdAt: 1 }).limit(200).lean(),
            QuotationDraft.find({ chatSessionId: sessionId }).sort({ createdAt: -1 }).limit(20).lean()
        ]);
        return res.json({
            success: true,
            metaStatus: toPublicMetaStatus(readMetaConfig()),
            conversation: {
                sessionId: session.sessionId,
                channel: session.channel || 'web',
                senderName: session.senderName || session.capturedLead?.name || 'Client',
                externalUserId: session.externalUserId || '',
                capturedLead: session.capturedLead || {},
                lastInboundAt: session.lastInboundAt || null,
                lastOutboundAt: session.lastOutboundAt || null
            },
            messages: messages.map(m => serializeAdminConversationMessage(m, sessionId)),
            drafts: drafts.map(toPublicQuotationDraft)
        });
    } catch (err) {
        console.error('[ADMIN CONVERSATION MESSAGES ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not load conversation messages.' });
    }
});

app.get('/api/admin/conversations/:id/attachments/:msgId/:idx', requireAdminAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
        const sessionId = String(req.params.id || '').trim().toUpperCase();
        const msgId = String(req.params.msgId || '').trim();
        const idxStr = String(req.params.idx || '').trim();
        if (!CHAT_SESSION_ID_REGEX.test(sessionId) || !/^[a-f0-9]{24}$/i.test(msgId) || !/^\d{1,2}$/.test(idxStr)) {
            return res.status(400).json({ success: false, error: 'Invalid attachment reference.' });
        }
        const msg = await ChatMessage.findOne({ _id: msgId, sessionId }).lean();
        const att = Array.isArray(msg?.attachments) ? msg.attachments[Number(idxStr)] : null;
        if (!att || att.status !== 'stored' || !att.publicId) {
            return res.status(404).json({ success: false, error: 'Attachment not available.' });
        }
        if (!IS_CLOUDINARY_CONFIGURED) {
            return res.status(503).json({ success: false, error: 'Cloud media storage is not configured.' });
        }
        const signedUrl = getSignedCloudinaryDownloadUrl({
            publicId: att.publicId,
            resourceType: att.resourceType || 'image',
            deliveryType: att.deliveryType || 'authenticated',
            format: att.format || '',
            attachment: att.mime === 'application/pdf'
        }, 60);
        if (!signedUrl) {
            return res.status(500).json({ success: false, error: 'Could not prepare attachment download.' });
        }
        const fetched = await fetchUpstreamCloudinaryBuffer(signedUrl, 'conversation attachment');
        if (!fetched.ok) {
            return res.status(fetched.status).json({ success: false, error: fetched.error });
        }
        const fileBuf = fetched.buffer;
        const resolvedMime = att.mime === 'application/pdf' && matchesMagicSignature('application/pdf', fileBuf)
            ? 'application/pdf'
            : detectImageMimeFromBuffer(fileBuf);
        if (!resolvedMime || !matchesMagicSignature(resolvedMime, fileBuf)) {
            return res.status(502).json({ success: false, error: 'Retrieved attachment failed format validation.' });
        }
        const ext = mimeToExtension(resolvedMime) || 'bin';
        const disp = resolvedMime === 'application/pdf' ? 'attachment' : 'inline';
        res.setHeader('Content-Type', resolvedMime);
        res.setHeader('Content-Disposition', `${disp}; filename="meta-${sessionId}-${idxStr}.${ext}"`);
        return res.status(200).send(fileBuf);
    } catch (err) {
        console.error('[ADMIN CONVERSATION ATTACHMENT ERROR]:', err.message);
        return res.status(500).json({ success: false, error: 'Could not retrieve attachment.' });
    }
});

app.post('/api/admin/conversations/:id/reply', requireAdminAuth, requireTrustedOrigin, requireSignedCsrf('admin'), async (req, res) => {
    try {
        const sessionId = String(req.params.id || '').trim().toUpperCase();
        if (!CHAT_SESSION_ID_REGEX.test(sessionId)) {
            return res.status(400).json({ success: false, error: 'Invalid conversation session ID format.' });
        }
        const textCheck = readStringField(req.body?.text, { required: true, minLength: 1, maxLength: 1500, singleLine: false, fieldName: 'Reply message' });
        if (!textCheck.ok) {
            return res.status(400).json({ success: false, error: textCheck.error });
        }

        const session = await ChatSession.findOne({ sessionId });
        if (!session) {
            return res.status(404).json({ success: false, error: 'Conversation not found.' });
        }

        let linkedDraft = null;
        if (req.body?.draftId !== undefined && req.body?.draftId !== '') {
            const draftId = String(req.body.draftId || '').trim().toUpperCase();
            if (!DRAFT_ID_REGEX.test(draftId)) {
                return res.status(400).json({ success: false, error: 'Invalid quotation draft ID format.' });
            }
            linkedDraft = await QuotationDraft.findOne({ draftId });
            if (!linkedDraft) {
                return res.status(404).json({ success: false, error: 'Linked quotation draft not found.' });
            }
            if (linkedDraft.status !== 'Approved' && linkedDraft.status !== 'Sent') {
                return res.status(409).json({
                    success: false,
                    code: 'OWNER_APPROVAL_REQUIRED',
                    error: 'Owner approval is required before sending a quotation draft.'
                });
            }
        }

        const channel = session.channel || 'web';
        const metaConfig = readMetaConfig();
        let externalMessageId = '';
        let deliveryStatus = 'sent';

        if (channel === 'whatsapp') {
            if (!metaConfig.enabled || !metaConfig.whatsappPhoneNumberId || !metaConfig.whatsappAccessToken) {
                return res.status(503).json({
                    success: false,
                    code: 'META_DISABLED',
                    error: 'WhatsApp outbound messaging is currently disabled or missing credentials.'
                });
            }
            if (!session.externalUserId) {
                return res.status(400).json({ success: false, error: 'Missing WhatsApp recipient identifier.' });
            }
            const sendRes = await sendWhatsappTextMessage({
                config: metaConfig,
                recipientId: session.externalUserId,
                text: textCheck.value
            });
            externalMessageId = sendRes.externalMessageId || '';
        } else if (channel === 'instagram') {
            if (!metaConfig.enabled || !metaConfig.instagramBusinessAccountId || !metaConfig.instagramAccessToken) {
                return res.status(503).json({
                    success: false,
                    code: 'META_DISABLED',
                    error: 'Instagram outbound messaging is currently disabled or missing credentials.'
                });
            }
            if (!session.externalUserId) {
                return res.status(400).json({ success: false, error: 'Missing Instagram recipient identifier.' });
            }
            const sendRes = await sendInstagramTextMessage({
                config: metaConfig,
                recipientId: session.externalUserId,
                text: textCheck.value
            });
            externalMessageId = sendRes.externalMessageId || '';
        }

        const msgDoc = await ChatMessage.create({
            sessionId: session.sessionId,
            channel,
            direction: 'outbound',
            externalMessageId,
            deliveryStatus,
            role: 'assistant',
            content: textCheck.value,
            language: 'en'
        });

        await ChatSession.updateOne(
            { sessionId: session.sessionId },
            {
                $set: {
                    lastOutboundAt: new Date(),
                    lastMessageAt: new Date(),
                    unreadCount: 0
                }
            }
        );

        if (linkedDraft && linkedDraft.status === 'Approved') {
            await QuotationDraft.updateOne(
                { draftId: linkedDraft.draftId },
                { $set: { status: 'Sent' } }
            );
        }

        return res.json({
            success: true,
            delivery: deliveryStatus,
            message: serializeAdminConversationMessage(msgDoc, session.sessionId)
        });
    } catch (err) {
        console.error('[ADMIN CONVERSATION REPLY ERROR]:', err.message);
        return res.status(502).json({ success: false, error: 'Could not send message via channel provider.' });
    }
});

app.get('/projects', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'projects.html'));
});

app.get('/track', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.sendFile(path.join(__dirname, 'public', 'track.html'));
});

app.get('/estimate', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'estimate.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/about', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'about.html'));
});

app.get('/privacy', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

app.get('/turnkey', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'turnkey.html'));
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/ping', (req, res) => res.status(200).send('OK'));

app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api')) {
        return res.sendFile(path.join(__dirname, 'public', 'index.html'));
    }
    next();
});

app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') {
        return res.status(413).json({ success: false, error: 'Request payload too large.' });
    }
    if (err && err.type === 'entity.parse.failed') {
        return res.status(400).json({ success: false, error: 'Invalid JSON payload.' });
    }
    return next(err);
});

app.listen(PORT, '0.0.0.0', () => {
    console.log(`====================================================`);
    console.log(`CROWN & CREST INTERIORS - CLOUD SERVER RUNNING`);
    console.log(`Local URL:   http://localhost:${PORT}`);
    console.log(`Alternative: http://127.0.0.1:${PORT}`);
    console.log(`Admin Panel: http://localhost:${PORT}/admin (Encrypted Auth Enabled)`);
    if (IS_STAGING) {
        console.log(`Env Mode:    STAGING (Database locked to: ${STAGING_DB_NAME})`);
    }
    console.log(`====================================================`);
});
