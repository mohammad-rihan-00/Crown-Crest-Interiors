const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const nodemailer = require('nodemailer');
const https = require('https');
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
    .catch(err => console.error('❌ MongoDB Connection Error (non‑blocking):', err.message));

// Mongoose Schema & Model for Quotation Inquiries
const inquirySchema = new mongoose.Schema({
    id: { type: String, required: true, unique: true },
    submittedAt: { type: Date, default: Date.now },
    status: { type: String, default: 'New' },
    name: { type: String, required: true },
    phone: { type: String, required: true },
    spaceType: { type: String, required: true },
    budget: { type: String, required: true }
});

const Inquiry = mongoose.model('Inquiry', inquirySchema);

// Configure Nodemailer for Instant Email Alerts
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: ADMIN_EMAIL,
        pass: GMAIL_APP_PASSWORD
    }
});

// WhatsApp Alert Handler
function sendWhatsAppAlert(newQuery) {
    try {
        console.log(`[WHATSAPP ALERT]: Lead ${newQuery.id} recorded for ${newQuery.name} (${newQuery.phone})`);
        // If integrating with a WhatsApp API provider (e.g. CallMeBot, Twilio), trigger request here
    } catch (err) {
        console.error('[WHATSAPP ALERT ERROR]:', err);
    }
}


// 1. PUBLIC API: Client submits a Quotation Query
app.post('/api/inquiries', async (req, res) => {
    try {
        const { name, phone, spaceType, budget } = req.body;

        if (!name || !phone || !spaceType || !budget) {
            return res.status(400).json({ success: false, error: 'All 4 fields are required.' });
        }

        const newQuery = new Inquiry({
            id: `CC-${Math.floor(100000 + Math.random() * 900000)}`,
            name: name.trim(),
            phone: phone.trim(),
            spaceType: spaceType.trim(),
            budget: budget.trim()
        });

        await newQuery.save();
        console.log(`[NEW QUOTATION SAVED] ${newQuery.id} | ${newQuery.name} | ${newQuery.spaceType}`);

        // Fire Instant Email Alert
        const mailOptions = {
            from: ADMIN_EMAIL,
            to: ADMIN_EMAIL,
            subject: `🚨 New Lead: ${newQuery.name} (${newQuery.spaceType} - ${newQuery.budget})`,
            text: `You have received a new client quotation query!\n\n` +
                `Reference ID: ${newQuery.id}\n` +
                `Client Name: ${newQuery.name}\n` +
                `Phone Number: ${newQuery.phone}\n` +
                `Space Type: ${newQuery.spaceType}\n` +
                `Budget: ${newQuery.budget}\n\n` +
                `Open your admin panel to reply.`
        };

        transporter.sendMail(mailOptions, (err, info) => {
            if (err) console.error('[EMAIL ALERT ERROR]:', err);
            else console.log('[EMAIL ALERT SENT]:', info.response);
        });

        // Fire Instant WhatsApp Alert
        try {
            sendWhatsAppAlert(newQuery);
        } catch (waErr) {
            console.error('[WHATSAPP ALERT ERROR]:', waErr);
        }

        res.status(201).json({
            success: true,
            inquiryId: newQuery.id,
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