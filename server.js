const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');

// Load environment variables from .env if present (Node 20.6+)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envPath);
}

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || '2026';
const JWT_SECRET = process.env.JWT_SECRET || 'change_this_jwt_secret_in_env';

// ==========================================
// CONFIGURATION (loaded from .env / environment variables)
// ==========================================
const MONGO_URI = process.env.MONGO_URI || '';
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || '';
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD || '';
// ==========================================

app.use(cors());
app.use((req, res, next) => {
    console.log(`[REQUEST] ${req.method} ${req.url}`);
    next();
});
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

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
    notes: { type: String, default: '' }
});

const Inquiry = mongoose.model('Inquiry', inquirySchema);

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

// 2. ADMIN API: Fetch all inquiries (Protected by Admin PIN)
app.get('/api/admin/inquiries', async (req, res) => {
    const pin = req.headers['x-admin-pin'];
    if (pin !== ADMIN_PIN) {
        return res.status(401).json({ success: false, error: 'Invalid Admin PIN' });
    }
    try {
        const inquiries = await Inquiry.find().sort({ submittedAt: -1 });
        res.json({ success: true, total: inquiries.length, leads: inquiries });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// 3. ADMIN API: Update lead status
app.patch('/api/admin/inquiries/:id', async (req, res) => {
    const pin = req.headers['x-admin-pin'];
    if (pin !== ADMIN_PIN) return res.status(401).json({ success: false, error: 'Unauthorized' });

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

// 4. ADMIN API: Delete lead
app.delete('/api/admin/inquiries/:id', async (req, res) => {
    const pin = req.headers['x-admin-pin'];
    if (pin !== ADMIN_PIN) return res.status(401).json({ success: false, error: 'Unauthorized' });

    try {
        await Inquiry.findOneAndDelete({ id: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Delete failed' });
    }
});

// 5. ADMIN API: Fetch registered client accounts (Protected by Admin PIN)
app.get('/api/admin/clients', async (req, res) => {
    const pin = req.headers['x-admin-pin'];
    if (pin !== ADMIN_PIN) {
        return res.status(401).json({ success: false, error: 'Invalid Admin PIN' });
    }
    try {
        const clients = await User.find({}, { passwordHash: 0 }).sort({ createdAt: -1 });
        res.json({ success: true, total: clients.length, clients });
    } catch (err) {
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/about', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'about.html'));
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/ping', (req, res) => res.send('pong'));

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
    console.log(`Admin Panel: http://localhost:${PORT}/admin (PIN: ${ADMIN_PIN})`);
    console.log(`====================================================`);
});
