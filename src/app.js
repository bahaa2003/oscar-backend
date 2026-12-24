'use strict';

require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');
const compression = require('compression');

const config = require('./config/config');
const globalErrorHandler = require('./shared/errors/errorHandler');
const { AppError } = require('./shared/errors/AppError');
const { apiLimiter } = require('./shared/middlewares/rateLimiter');

// ── Module Routers ────────────────────────────────────────────────────────────
const authRoutes = require('./modules/auth/auth.routes');
const platformThemeRoutes = require('./modules/theme/platform.routes');
const themeRoutes = require('./modules/theme/theme.routes');
const themePaymentRoutes = require('./modules/theme/payment.routes');
const userRoutes = require('./modules/users/user.routes');
const groupRoutes = require('./modules/groups/group.routes');
const productRoutes = require('./modules/products/product.routes');
const orderRoutes = require('./modules/orders/order.routes');
const walletRoutes = require('./modules/wallet/wallet.routes');
const auditRoutes = require('./modules/audit/audit.routes');
const depositRoutes = require('./modules/deposits/deposit.routes');
const providerRoutes = require('./modules/providers/provider.routes');
const adminCatalogRoutes = require('./modules/admin/admin.catalog.routes');
const adminSettingsService = require('./modules/admin/admin.settings.service');
const adminRoutes = require('./modules/admin/admin.routes');    // ← dashboard router
const meRoutes = require('./modules/me/me.routes');          // ← user panel
const targetRoutes = require('./modules/targets/target.routes'); // ← target coin purchases
const notificationRoutes = require('./modules/notifications/notification.routes'); // ← notifications
const currencyRoutes = require('./modules/currency/currency.routes');
const whatsappRoutes = require('./modules/whatsapp/whatsapp.routes');
const uploadRoutes = require('./shared/routes/upload.routes');
const maintenanceRoutes = require('./modules/maintenance/maintenance.routes');
const maintenanceGate = require('./shared/middlewares/maintenanceGate');
const path = require('path');
// Seed default settings on startup (idempotent, no-op if already seeded)
require('./modules/admin/setting.model').seedDefaultSettings().catch(() => { });


const app = express();
app.set('trust proxy', require('./shared/middlewares/proxyTrust')());

// ── Security Middlewares ──────────────────────────────────────────────────────
app.use(helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    crossOriginEmbedderPolicy: false,
}));
// ── CORS (WPT-16: never allow wildcard '*' with credentials) ──────────────────
const getAllowedOrigins = () => {
    if (config.env === 'production') {
        const raw = process.env.ALLOWED_ORIGINS;
        if (!raw || !raw.trim()) {
            throw new Error(
                '[SECURITY] ALLOWED_ORIGINS env var is not set. ' +
                'Refusing to start in production with open CORS. ' +
                'Set ALLOWED_ORIGINS to a comma-separated list of allowed origins.'
            );
        }
        const origins = raw.split(',').map((s) => s.trim()).filter(Boolean);
        if (origins.includes('*')) {
            throw new Error('[SECURITY] Wildcard (*) origin is forbidden in production CORS.');
        }
        return origins;
    }
    const configured = String(config.cors.allowedOrigins || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && s !== '*');
    return configured.length > 0
        ? configured
        : ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:5173', 'http://127.0.0.1:5173'];
};

app.use(
    cors({
        origin: getAllowedOrigins(),
        methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
        credentials: true,
    })
);

// ── Response compression ──────────────────────────────────────────────────────
// gzip/deflate for text responses (JSON/HTML/CSS/JS). Skips already-compressed
// media automatically and tiny payloads (<1KB). Honors `Cache-Control: no-transform`.
app.use(compression({ threshold: 1024 }));

// ── Request Parsing ───────────────────────────────────────────────────────────
// Preserve exact raw bytes for HMAC-SHA256 verification on /api/payment-events/vodafone-cash.
app.use(express.json({
    limit: '10mb',
    verify: (req, _res, buffer) => {
        req.rawBody = Buffer.from(buffer);
    },
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// ── Logging ───────────────────────────────────────────────────────────────────
if (config.env !== 'test') {
    app.use(morgan(':method :status :response-time ms'));
}

// ── Static Files ──────────────────────────────────────────────────────────────
// Serve uploaded files (deposit receipts, etc.) from /uploads
// Sensitive financial uploads require session authentication and record ownership.
for (const category of ['deposits', 'targets', 'order-fields', 'sub-agent-proofs', 'referral-payout-receipts']) {
    app.use(`/uploads/${category}`, require('./shared/middlewares/authenticate'), require('./shared/middlewares/privateUploadAccess')(category));
    app.use(`/api/uploads/${category}`, require('./shared/middlewares/authenticate'), require('./shared/middlewares/privateUploadAccess')(category));
}
// Separate public directories prevent traversal into financial evidence.
// Upload names are unique and never rewritten, so public media can be cached;
// profile photos are personal and stay in the browser cache only.
const PUBLIC_UPLOAD_CACHE_CONTROL = 'public, max-age=2592000'; // 30 days
const AVATAR_UPLOAD_CACHE_CONTROL = 'private, max-age=86400'; // 1 day
for (const category of ['avatars', 'products', 'categories', 'payments', 'themes', 'target-apps']) {
    const cacheControl = category === 'avatars' ? AVATAR_UPLOAD_CACHE_CONTROL : PUBLIC_UPLOAD_CACHE_CONTROL;
    app.use(`/uploads/${category}`, express.static(path.join(__dirname, '..', 'uploads', category), {
        dotfiles: 'deny', cacheControl: false, setHeaders: res => {
            res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Cache-Control', cacheControl);
        },
    }));
}

// ── Passport (OAuth strategies) ───────────────────────────────────────────────
// Only initialize when Google credentials are configured.
// Tests and environments without GOOGLE_CLIENT_ID skip this safely.
if (config.google.clientId && config.google.clientSecret) {
    const passport = require('./config/google.strategy');
    app.use(passport.initialize());
}

// ── Health Check ──────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
    res.status(200).json({
        success: true,
        status: 'healthy',
        environment: config.env,
        timestamp: new Date().toISOString(),
    });
});

// ── API Routes ────────────────────────────────────────────────────────────────
const API_PREFIX = '/api';

// Apply general rate limiter to all API routes (500 req / 15 min per IP)
app.use(API_PREFIX, apiLimiter);

// Maintenance status/control stays reachable so visitors can render the outage page
// and an authenticated administrator can restore service.
app.use(`${API_PREFIX}/maintenance`, maintenanceRoutes);
app.use(API_PREFIX, maintenanceGate);

app.use(`${API_PREFIX}/auth`, authRoutes);
app.use(`${API_PREFIX}/users`, userRoutes);
app.use(`${API_PREFIX}/groups`, groupRoutes);
app.use(`${API_PREFIX}/products`, productRoutes);
app.use(`${API_PREFIX}/orders`, orderRoutes);
app.use(`${API_PREFIX}/wallet`, walletRoutes);
app.use(`${API_PREFIX}/audit`, auditRoutes);
app.use(`${API_PREFIX}/deposits`, depositRoutes);
app.use(`${API_PREFIX}/payment-events`, require('./modules/paymentEvents/paymentEvent.routes'));
app.use(`${API_PREFIX}/providers`, providerRoutes);

// ── User Panel ─────────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/me`, meRoutes);
app.use(`${API_PREFIX}/me/targets`, targetRoutes);
app.use(`${API_PREFIX}/me/notifications`, notificationRoutes);

// ── Public Categories (no auth required — used by storefront/guest pages) ─────
app.get(`${API_PREFIX}/categories`, async (req, res) => {
    try {
        const categorySvc = require('./modules/categories/category.service');
        const categories = await categorySvc.listCategories({ includeInactive: false });
        res.json({ success: true, message: 'Categories retrieved', data: { categories } });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load categories' });
    }
});

// ── Public Currencies (no auth required — used by registration page) ──────────
app.get(`${API_PREFIX}/currencies/active`, async (req, res) => {
    try {
        const { Currency } = require('./modules/currency/currency.model');
        const currencies = await Currency.find({ isActive: true })
            .select('code name symbol platformRate')
            .sort({ code: 1 });
        res.json({ success: true, message: 'Active currencies', data: { currencies } });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load currencies' });
    }
});

// ── Public Payment Settings (no auth required — used by customer deposit pages) ─
app.get(`${API_PREFIX}/settings/payment`, async (req, res) => {
    try {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        const paymentSettings = await adminSettingsService.getPaymentSettings();
        res.json({
            success: true,
            message: 'Payment settings',
            data: paymentSettings,
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load payment settings' });
    }
});

// ── Public Catalog (no auth — showcase only, ALL pricing stripped) ─────────────
app.get(`${API_PREFIX}/public/catalog`, async (req, res) => {
    try {
        const { Category } = require('./modules/categories/category.model');
        const { Product } = require('./modules/products/product.model');

        const [categories, products] = await Promise.all([
            Category.find({ isActive: true })
                .select('name nameAr image slug sortOrder parentCategory')
                .sort({ sortOrder: 1 })
                .lean(),
            Product.find({ isActive: true, deletedAt: null })
                .select('name description image category displayOrder minQty maxQty orderFields')
                .sort({ displayOrder: 1 })
                .lean(),
        ]);

        // Double-check: strip any financial field that might leak via virtuals or getters
        const safeProducts = products.map((p) => ({
            _id: p._id,
            name: p.name,
            description: p.description || null,
            image: p.image || null,
            category: p.category || null,
            displayOrder: p.displayOrder || 0,
            minQty: p.minQty || 1,
            maxQty: p.maxQty || 999,
        }));

        res.json({
            success: true,
            message: 'Public catalog',
            data: { categories, products: safeProducts },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: 'Failed to load public catalog' });
    }
});

// ── Admin Routes ──────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/admin`, adminRoutes);
app.use(`${API_PREFIX}/admin/theme`, platformThemeRoutes);
app.use(`${API_PREFIX}/theme`, themeRoutes);
app.use(`${API_PREFIX}/payments`, themePaymentRoutes);
app.use(`${API_PREFIX}/admin`, adminCatalogRoutes);
app.use(`${API_PREFIX}/admin/currencies`, currencyRoutes);
app.use(`${API_PREFIX}/admin/whatsapp`, whatsappRoutes);

// ── Generic Upload ────────────────────────────────────────────────────────────
app.use(`${API_PREFIX}/upload`, uploadRoutes);


// ── 404 Handler ────────────────────────────────────────────────────────────────
// Express 5 uses path-to-regexp v8 – use middleware (not app.all) for catch-all
app.use((req, res, next) => {
    next(new AppError(`Route '${req.originalUrl}' not found on this server.`, 404, 'ROUTE_NOT_FOUND'));
});

// ── Global Error Handler (must be last) ───────────────────────────────────────
app.use(globalErrorHandler);

module.exports = app;
