const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { OAuth2Client } = require('google-auth-library');
const path = require('path');
const fs = require('fs');

// Load environment variables from .env if present (Node 20.6+)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
}

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD_HASH = process.env.ADMIN_PASSWORD_HASH || '';
const ADMIN_FALLBACK_PIN = process.env.ADMIN_PIN || '';
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '763971196871-4p5kftg4ljjdu542ir5pqjmr6l2c13ti.apps.googleusercontent.com';
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

// ==========================================
// CONFIGURATION (loaded from .env / environment variables)
// ==========================================
const MONGO_URI = process.env.MONGO_URI || '';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || '';
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD || '';
// ==========================================

app.disable('x-powered-by');
app.use(cors());
app.use((req, res, next) => {
    console.log(`[REQUEST] ${req.method} ${req.url}`);
    next();
});
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
    setHeaders: (res, filePath) => {
        if (/\.(jpg|jpeg|png|webp|svg|ico|woff2?)$/i.test(filePath)) {
            res.setHeader('Cache-Control', 'public, max-age=604800');
        } else {
            res.setHeader('Cache-Control', 'no-cache');
        }
    }
}));

// Connect to MongoDB Atlas Cloud Vault (with short timeout to avoid blocking)
mongoose.connect(MONGO_URI, { serverSelectionTimeoutMS: 5000 })
    .then(() => console.log('✅ Connected to MongoDB Atlas Cloud Vault'))
    .catch(err => console.error('❌ MongoDB Connection Error (non-blocking):', err.message));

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
    milestoneStage: { type: Number, default: 1 },
    progressPhotos: [
        {
            imageData: String,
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
    createdAt: { type: Date, default: Date.now }
});

const PortfolioItem = mongoose.model('PortfolioItem', portfolioSchema);

const userSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    phone: { type: String, required: true, trim: true },
    passwordHash: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', userSchema);

function requireClientAuth(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) {
        return res.status(401).json({ success: false, error: 'Please sign in to view or save your detailed quotation.' });
    }
    try {
        req.clientUser = jwt.verify(token, JWT_SECRET);
        next();
    } catch (err) {
        return res.status(401).json({ success: false, error: 'Session expired. Please sign in again.' });
    }
}

// Client Sign Up
app.post('/api/auth/signup', async (req, res) => {
    try {
        const { name, email, phone, password } = req.body;
        if (!name || !email || !phone || !password) {
            return res.status(400).json({ success: false, error: 'Name, email, phone, and password are required.' });
        }
        const existing = await User.findOne({ email: String(email).toLowerCase().trim() });
        if (existing) {
            return res.status(409).json({ success: false, error: 'An account with this email already exists. Please sign in.' });
        }
        const passwordHash = await bcrypt.hash(String(password), 10);
        const user = await User.create({
            name: String(name).trim(),
            email: String(email).toLowerCase().trim(),
            phone: String(phone).trim(),
            passwordHash
        });
        const token = jwt.sign(
            { userId: user._id, email: user.email, name: user.name, phone: user.phone },
            JWT_SECRET,
            { expiresIn: '7d' }
        );
        res.status(201).json({
            success: true,
            token,
            user: { name: user.name, email: user.email, phone: user.phone }
        });
    } catch (err) {
        console.error('[SIGNUP ERROR]:', err);
        res.status(500).json({ success: false, error: 'Could not create account.' });
    }
});

// Client Sign In
app.post('/api/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) {
            return res.status(400).json({ success: false, error: 'Email and password are required.' });
        }
        const user = await User.findOne({ email: String(email).toLowerCase().trim() });
        if (!user || !(await bcrypt.compare(String(password), user.passwordHash))) {
            return res.status(401).json({ success: false, error: 'Invalid email or password.' });
        }
        const token = jwt.sign(
            { userId: user._id, email: user.email, name: user.name, phone: user.phone },
            JWT_SECRET,
            { expiresIn: '7d' }
        );
        res.json({
            success: true,
            token,
            user: { name: user.name, email: user.email, phone: user.phone }
        });
    } catch (err) {
        console.error('[LOGIN ERROR]:', err);
        res.status(500).json({ success: false, error: 'Sign in failed.' });
    }
});

// Authenticated Exact/Detailed Quotation Breakdown (client rates only, no internal costs/margins)
app.post('/api/quotations/estimate', requireClientAuth, async (req, res) => {
    try {
        const { roomConfig, sqFt, finishTier, location, spaceType, notes } = req.body;
        const area = Math.max(200, Number(sqFt) || 1000);

        const rateMap = {
            'Essential Laminate': { min: 1350, max: 1750 },
            'Premium Acrylic & BWP': { min: 1850, max: 2450 },
            'Luxury Turnkey': { min: 2600, max: 3500 }
        };
        const tierRates = rateMap[finishTier] || rateMap['Premium Acrylic & BWP'];

        const minEstimate = Math.round(area * tierRates.min);
        const maxEstimate = Math.round(area * tierRates.max);
        const midEstimate = Math.round((minEstimate + maxEstimate) / 2);

        const milestones = {
            advance30: Math.round(midEstimate * 0.3),
            design30: Math.round(midEstimate * 0.3),
            execution30: Math.round(midEstimate * 0.3),
            handover10: Math.round(midEstimate * 0.1)
        };

        const inquiryRecord = await Inquiry.create({
            id: `CC-${Math.floor(100000 + Math.random() * 900000)}`,
            name: req.clientUser.name,
            phone: req.body.phone || req.clientUser.phone || 'Not provided',
            location: location || 'Anantapur',
            spaceType: `${roomConfig || '3BHK'} (${spaceType || 'Residential'}) — ${area} sq.ft`,
            budget: `₹${minEstimate.toLocaleString('en-IN')} – ₹${maxEstimate.toLocaleString('en-IN')}`,
            notes: [finishTier, notes].filter(Boolean).join(' | ')
        });

        res.json({
            success: true,
            inquiryId: inquiryRecord.id,
            breakdown: {
                areaSqFt: area,
                finishTier,
                minEstimate,
                maxEstimate,
                midEstimate,
                milestones
            }
        });
    } catch (err) {
        console.error('[ESTIMATE ERROR]:', err);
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
        console.log(`[WHATSAPP ALERT]: Lead ${newQuery.id} recorded for ${newQuery.name} (${newQuery.phone}) | Chat: ${waLink}`);
        return waLink;
    } catch (err) {
        console.error('[WHATSAPP ALERT ERROR]:', err);
        return null;
    }
}

// 1. PUBLIC API: Client submits a Quotation Query
app.post('/api/inquiries', async (req, res) => {
    try {
        const { name, phone, spaceType, budget, location, notes } = req.body;

        if (!name || !phone || !spaceType || !budget) {
            return res.status(400).json({ success: false, error: 'Name, phone, space type, and budget are required.' });
        }

        const newQuery = new Inquiry({
            id: `CC-${Math.floor(100000 + Math.random() * 900000)}`,
            name: String(name).trim(),
            phone: String(phone).trim(),
            location: location ? String(location).trim() : 'Anantapur',
            spaceType: String(spaceType).trim(),
            budget: String(budget).trim(),
            notes: notes ? String(notes).trim() : ''
        });

        await newQuery.save();
        console.log(`[NEW QUOTATION SAVED] ${newQuery.id} | ${newQuery.name} | ${newQuery.spaceType}`);

        const clientWaLink = sendWhatsAppAlert(newQuery);

        // Fire Instant Email Alert (only if credentials are configured)
        if (ADMIN_EMAIL && GMAIL_APP_PASSWORD) {
            const mailOptions = {
                from: ADMIN_EMAIL,
                to: ADMIN_EMAIL,
                subject: `🚨 New Lead: ${newQuery.name} (${newQuery.spaceType} - ${newQuery.budget})`,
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

            transporter.sendMail(mailOptions, (err, info) => {
                if (err) console.error('[EMAIL ALERT ERROR]:', err);
                else console.log('[EMAIL ALERT SENT]:', info.response);
            });
        }

        res.status(201).json({
            success: true,
            inquiryId: newQuery.id,
            whatsappUrl: clientWaLink,
            message: 'Quotation request submitted successfully.'
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, error: 'Server error saving quotation.' });
    }
});

// Admin Auth & Brute-Force Protection
const adminLoginAttempts = new Map();
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function checkAdminRateLimit(ip) {
    const now = Date.now();
    const record = adminLoginAttempts.get(ip);
    if (!record || now > record.resetAt) {
        return { allowed: true };
    }
    if (record.count >= MAX_LOGIN_ATTEMPTS) {
        const retryMinutes = Math.ceil((record.resetAt - now) / 60000);
        return { allowed: false, retryMinutes };
    }
    return { allowed: true };
}

function recordFailedAdminLogin(ip) {
    const now = Date.now();
    const record = adminLoginAttempts.get(ip);
    if (!record || now > record.resetAt) {
        adminLoginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    } else {
        record.count += 1;
    }
}

async function verifyAdminPassword(candidate) {
    const input = String(candidate || '');
    if (!input) return false;
    if (ADMIN_PASSWORD_HASH) {
        return bcrypt.compare(input, ADMIN_PASSWORD_HASH);
    }
    if (ADMIN_FALLBACK_PIN) {
        const a = Buffer.from(input);
        const b = Buffer.from(ADMIN_FALLBACK_PIN);
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }
    return false;
}

function requireAdminAuth(req, res, next) {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!token) {
        return res.status(401).json({ success: false, error: 'Admin authentication required.' });
    }
    try {
        const decoded = jwt.verify(token, JWT_SECRET);
        if (decoded.role !== 'admin') {
            return res.status(403).json({ success: false, error: 'Forbidden' });
        }
        req.adminUser = decoded;
        next();
    } catch (err) {
        return res.status(401).json({ success: false, error: 'Session expired. Please sign in again.' });
    }
}

// 2A. ADMIN LOGIN (Bcrypt-verified + Rate-limited -> Signed 12h JWT)
app.post('/api/admin/login', async (req, res) => {
    const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const rate = checkAdminRateLimit(clientIp);
    if (!rate.allowed) {
        return res.status(429).json({
            success: false,
            error: `Too many failed attempts. Try again in ${rate.retryMinutes} minute(s).`
        });
    }

    if (!ADMIN_PASSWORD_HASH && !ADMIN_FALLBACK_PIN) {
        return res.status(500).json({
            success: false,
            error: 'Admin password is not configured on the server.'
        });
    }

    const password = req.body?.password || req.body?.pin || '';
    const valid = await verifyAdminPassword(password);
    if (!valid) {
        recordFailedAdminLogin(clientIp);
        return res.status(401).json({ success: false, error: 'Incorrect Admin password.' });
    }

    adminLoginAttempts.delete(clientIp);
    const token = jwt.sign({ role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
    res.json({ success: true, token });
});

// 2. ADMIN API: Fetch all inquiries (Protected by Admin JWT)
app.get('/api/admin/inquiries', requireAdminAuth, async (req, res) => {
    try {
        const inquiries = await Inquiry.find().sort({ submittedAt: -1 });
        res.json({ success: true, total: inquiries.length, leads: inquiries });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 3. ADMIN API: Update lead status
app.patch('/api/admin/inquiries/:id', requireAdminAuth, async (req, res) => {
    try {
        const updated = await Inquiry.findOneAndUpdate(
            { id: req.params.id },
            { status: req.body.status },
            { new: true }
        );
        res.json({ success: true, lead: updated });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Update failed' });
    }
});

// 3B. ADMIN API: Update project milestone stage & optional progress photo
app.patch('/api/admin/inquiries/:id/milestone', requireAdminAuth, async (req, res) => {
    try {
        const { milestoneStage, progressPhotoData, progressCaption } = req.body;
        const updateOps = {};
        if (milestoneStage !== undefined) {
            updateOps.$set = { milestoneStage: Math.min(5, Math.max(1, Number(milestoneStage) || 1)) };
        }
        if (progressPhotoData) {
            updateOps.$push = {
                progressPhotos: {
                    imageData: String(progressPhotoData),
                    caption: String(progressCaption || 'Site Progress Update').trim(),
                    uploadedAt: new Date()
                }
            };
        }
        const updated = await Inquiry.findOneAndUpdate({ id: req.params.id }, updateOps, { new: true });
        if (!updated) return res.status(404).json({ success: false, error: 'Project not found.' });
        res.json({ success: true, lead: updated });
    } catch (err) {
        console.error('[MILESTONE UPDATE ERROR]:', err);
        res.status(500).json({ success: false, error: 'Could not update milestone.' });
    }
});

// Public Client Project Milestone Tracker
app.get('/api/track/:id', async (req, res) => {
    try {
        const code = String(req.params.id || '').trim().toUpperCase();
        const project = await Inquiry.findOne({ id: code });
        if (!project) {
            return res.status(404).json({ success: false, error: 'Project reference ID not found.' });
        }
        res.json({
            success: true,
            project: {
                id: project.id,
                name: project.name,
                location: project.location,
                spaceType: project.spaceType,
                status: project.status,
                milestoneStage: project.milestoneStage || 1,
                submittedAt: project.submittedAt,
                progressPhotos: project.progressPhotos || []
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Unable to fetch project status.' });
    }
});

// Public Portfolio List
app.get('/api/portfolio', async (req, res) => {
    try {
        const items = await PortfolioItem.find().sort({ createdAt: -1 });
        res.json({ success: true, items });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// Admin: Add Portfolio Project / 3D Render
app.post('/api/admin/portfolio', requireAdminAuth, async (req, res) => {
    try {
        const { title, category, dimensions, description, specs, imageData } = req.body;
        if (!title || !category || !description) {
            return res.status(400).json({ success: false, error: 'Title, category, and description are required.' });
        }
        const item = await PortfolioItem.create({
            id: `PR-${Math.floor(100000 + Math.random() * 900000)}`,
            title: String(title).trim(),
            category: String(category).trim(),
            dimensions: String(dimensions || '').trim(),
            description: String(description).trim(),
            specs: String(specs || '').trim(),
            imageData: String(imageData || '')
        });
        res.status(201).json({ success: true, item });
    } catch (err) {
        console.error('[PORTFOLIO ADD ERROR]:', err);
        res.status(500).json({ success: false, error: 'Could not save portfolio item.' });
    }
});

// Admin: Delete Portfolio Item
app.delete('/api/admin/portfolio/:id', requireAdminAuth, async (req, res) => {
    try {
        await PortfolioItem.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Delete failed' });
    }
});

// 4. ADMIN API: Delete lead
app.delete('/api/admin/inquiries/:id', requireAdminAuth, async (req, res) => {
    try {
        await Inquiry.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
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

// Verify Google ID token, save profile + login record, and return client session data
app.post('/api/auth/google', async (req, res) => {
    try {
        const { credential } = req.body;
        if (!credential) {
            return res.status(400).json({ success: false, error: 'Missing Google credential.' });
        }
        if (!GOOGLE_CLIENT_ID) {
            return res.status(500).json({ success: false, error: 'GOOGLE_CLIENT_ID is not configured on the server.' });
        }

        const ticket = await googleClient.verifyIdToken({
            idToken: credential,
            audience: GOOGLE_CLIENT_ID
        });
        const payload = ticket.getPayload();
        if (!payload || !payload.email) {
            return res.status(401).json({ success: false, error: 'Invalid Google token payload.' });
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

        res.json({
            success: true,
            client: {
                googleSub: account.googleSub,
                name: account.name,
                email: account.email,
                picture: account.picture,
                loginCount: account.loginCount,
                lastLoginAt: account.lastLoginAt
            }
        });
    } catch (err) {
        console.error('[GOOGLE AUTH ERROR]:', err.message);
        res.status(401).json({ success: false, error: 'Google sign-in verification failed.' });
    }
});

// Send exact quotation request after estimation
app.post('/api/quotations/exact-request', async (req, res) => {
    try {
        const {
            clientName,
            clientEmail,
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

        if (!clientName || !phone || !categoryLabel) {
            return res.status(400).json({ success: false, error: 'Name, phone, and category are required.' });
        }

        const workSummary = Array.isArray(workTypes) && workTypes.length
            ? workTypes.join(', ')
            : 'General Interior Scope';

        const budgetRangeText = approxMin && approxMax
            ? `Approx ₹${Number(approxMin).toLocaleString('en-IN')} – ₹${Number(approxMax).toLocaleString('en-IN')}`
            : 'Exact Quote Requested';

        const newQuery = new Inquiry({
            id: `CC-${Math.floor(100000 + Math.random() * 900000)}`,
            name: String(clientName).trim(),
            phone: String(phone).trim(),
            location: location ? String(location).trim() : 'Anantapur',
            spaceType: `${spaceType || 'Residential'} (${sqFt || 1000} sq.ft) — ${categoryLabel}`,
            budget: budgetRangeText,
            notes: [`Work: ${workSummary}`, clientEmail ? `Email: ${clientEmail}` : '', notes ? `Notes: ${notes}` : '']
                .filter(Boolean)
                .join(' | '),
            floorPlanName: floorPlanName ? String(floorPlanName).trim() : '',
            floorPlanData: floorPlanData ? String(floorPlanData) : ''
        });

        await newQuery.save();

        if (ADMIN_EMAIL && GMAIL_APP_PASSWORD) {
            const mailOptions = {
                from: ADMIN_EMAIL,
                to: ADMIN_EMAIL,
                subject: `📋 Exact Quote Request: ${newQuery.name} (${categoryLabel})`,
                text:
                    `A signed-in client requested an exact quotation!\n\n` +
                    `Reference ID: ${newQuery.id}\n` +
                    `Client Name: ${newQuery.name}\n` +
                    `Email: ${clientEmail || 'N/A'}\n` +
                    `Phone: ${newQuery.phone}\n` +
                    `Location: ${newQuery.location}\n` +
                    `Space & Area: ${newQuery.spaceType}\n` +
                    `Category: ${categoryLabel}\n` +
                    `Work Types: ${workSummary}\n` +
                    `Approx Range Shown: ${budgetRangeText}\n` +
                    (notes ? `Notes: ${notes}\n` : '')
            };
            transporter.sendMail(mailOptions, (err) => {
                if (err) console.error('[EXACT QUOTE EMAIL ERROR]:', err);
            });
        }

        res.status(201).json({
            success: true,
            inquiryId: newQuery.id,
            message: 'Exact quotation request recorded.'
        });
    } catch (err) {
        console.error('[EXACT QUOTE ERROR]:', err);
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

// Book Free Site Visit
app.post('/api/site-visits', async (req, res) => {
    try {
        const { clientName, phone, location, preferredDate, preferredSlot } = req.body;
        if (!clientName || !phone || !preferredDate || !preferredSlot) {
            return res.status(400).json({ success: false, error: 'Name, phone, date, and time slot are required.' });
        }

        const visit = await SiteVisit.create({
            id: `SV-${Math.floor(100000 + Math.random() * 900000)}`,
            clientName: String(clientName).trim(),
            phone: String(phone).trim(),
            location: location ? String(location).trim() : 'Anantapur',
            preferredDate: String(preferredDate).trim(),
            preferredSlot: String(preferredSlot).trim()
        });

        if (ADMIN_EMAIL && GMAIL_APP_PASSWORD) {
            transporter.sendMail({
                from: ADMIN_EMAIL,
                to: ADMIN_EMAIL,
                subject: `📍 Site Visit Booked: ${visit.clientName} (${visit.preferredDate})`,
                text: `Site Visit ID: ${visit.id}\nClient: ${visit.clientName}\nPhone: ${visit.phone}\nLocation: ${visit.location}\nDate: ${visit.preferredDate}\nSlot: ${visit.preferredSlot}`
            }, () => {});
        }

        res.status(201).json({ success: true, visitId: visit.id });
    } catch (err) {
        console.error('[SITE VISIT ERROR]:', err);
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

app.get('/projects', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'projects.html'));
});

app.get('/track', (req, res) => {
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

app.listen(PORT, '0.0.0.0', () => {
    console.log(`====================================================`);
    console.log(`CROWN & CREST INTERIORS - CLOUD SERVER RUNNING`);
    console.log(`Local URL:   http://localhost:${PORT}`);
    console.log(`Alternative: http://127.0.0.1:${PORT}`);
    console.log(`Admin Panel: http://localhost:${PORT}/admin (Encrypted Auth Enabled)`);
    console.log(`====================================================`);
});
