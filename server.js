const path = require('path');
const dns = require('dns');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const multer = require('multer');
// Sharp utk konversi audit photos (bukti bayar/pack/bordir/refund/cancel) ke WebP.
// Lazy + graceful: kalau sharp gagal load (mis. native binding tidak available di
// platform tertentu), server tetap jalan — audit photo cuma diupload apa adanya.
let sharp = null;
try { sharp = require('sharp'); }
catch (e) { console.warn('[Boot] sharp tidak tersedia — audit photos akan diupload tanpa kompresi:', e?.message || e); }
const fs = require('fs');
const fetch = require('node-fetch');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const { CITIES, rateForZone, rateForCity } = require('./cities');

const app = express();
const PORT = process.env.PORT || 3000;
// JWT secret is mandatory in production — never ship a hardcoded fallback.
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? null : 'dev_only_insecure_secret');
if (!JWT_SECRET) {
    console.error('FATAL: JWT_SECRET environment variable is required in production. Set it before starting.');
    process.exit(1);
}
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '8h';

dns.setDefaultResultOrder('ipv4first');

if (!process.env.DATABASE_URL) {
    console.error('[Config Error] DATABASE_URL tidak ditemukan. Pastikan backend/.env ada dan berisi koneksi PostgreSQL Supabase.');
    process.exit(1);
}

// ─── Security: Helmet ─────────────────────────────────────────────────────────
app.use(helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false
}));

// ─── Trust Proxy (Railway / Heroku behind reverse proxy) ──────────────────────
app.set('trust proxy', 1);

// ─── Rate Limiting ─────────────────────────────────────────────────────────────
// Bug 23 Sep 2026: admin yang menginput banyak pesanan berturut-turut tiba-tiba
// kena "Failed to fetch" selama belasan menit, padahal Railway & Supabase sehat.
// Dua sebabnya:
//
//   1. SATU jatah 300 permintaan / 15 menit dibagi PER IP. Kantor memakai satu
//      IP, jadi James + istri + pengunjung website berebut jatah yang sama.
//      Sekadar membuka dashboard sudah memakan 2 permintaan per menit (polling
//      badge), dan satu pesanan Kasir memakan belasan (cari client, isi item,
//      simpan, konfirmasi bayar). 20 pesanan beruntun = jatah habis.
//   2. Balasan 429-nya TIDAK membawa header CORS (lihat urutan middleware di
//      bawah), sehingga browser memblokirnya sebelum dibaca -> yang muncul
//      "Failed to fetch", bukan pesan "Terlalu banyak request". Itu sebabnya
//      gejalanya terbaca seperti server mati.
//
// Sekarang: permintaan yang membawa token login dihitung PER ADMIN dengan jatah
// besar (kerja normal tidak mungkin menyentuhnya); permintaan tanpa token tetap
// dibatasi ketat per IP sebagai rem anti-penyalahgunaan dari luar. Percobaan
// login punya limiter sendiri yang jauh lebih ketat (loginLimiter di bawah),
// jadi menaikkan jatah di sini tidak melonggarkan penebakan password.
const ADMIN_MAX  = 3000;   // per admin / 15 menit (~200 pesanan)
const PUBLIC_MAX = 300;    // per IP / 15 menit (checkout website)
const bearerToken = (req) => {
    const h = req.headers.authorization || '';
    return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
};
const adminLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: ADMIN_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    // Kunci per token, bukan per IP: satu admin yang sibuk tidak menghabiskan
    // jatah admin lain di kantor yang sama. Token di-hash supaya tidak tersimpan
    // utuh di memori limiter.
    keyGenerator: (req) => 'adm:' + crypto.createHash('sha256').update(bearerToken(req) || 'x').digest('hex').slice(0, 32),
    message: { error: 'Terlalu banyak permintaan dari akun ini. Tunggu beberapa menit lalu coba lagi.' },
});
const publicLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: PUBLIC_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Terlalu banyak request, coba lagi setelah 15 menit.' }
});
const apiLimiter = (req, res, next) =>
    (bearerToken(req) ? adminLimiter : publicLimiter)(req, res, next);
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 15,
    message: { error: 'Terlalu banyak percobaan login, coba lagi setelah 15 menit.' }
});
// ─── Middleware ────────────────────────────────────────────────────────────────
// CORS: allow multiple origins (localhost dev + wearscrubs.id production + Railway URL)
const ALLOWED_ORIGINS = [
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://wearscrubs.id',
    'https://www.wearscrubs.id',
    ...(process.env.RAILWAY_STATIC_URL ? [`https://${process.env.RAILWAY_STATIC_URL}`] : []),
    ...(process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()) : []),
];
app.use(cors({
    origin: (origin, callback) => {
        // Allow requests with no origin (mobile apps, curl, Hostinger server-side) or matching origins
        if (!origin || ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
        callback(new Error(`CORS: Origin ${origin} tidak diizinkan`));
    },
    credentials: true
}));
// Batas laju dipasang SESUDAH cors — urutannya penting. Kalau limiter lebih
// dulu, balasan 429-nya keluar tanpa header CORS dan browser memblokirnya
// sebelum dibaca; admin melihat "Failed to fetch" seolah server mati, bukan
// pesan sebenarnya. (Bug 23 Sep 2026.)
app.use('/api/', apiLimiter);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// ─── In-Memory Cache ──────────────────────────────────────────────────────────
const _cache = new Map();
function getCache(key) {
    const entry = _cache.get(key);
    if (!entry || Date.now() > entry.expiry) { _cache.delete(key); return null; }
    return entry.data;
}
function setCache(key, data, ttlMs = 30000) {
    _cache.set(key, { data, expiry: Date.now() + ttlMs });
}
function invalidateCache(...patterns) {
    for (const key of _cache.keys()) {
        if (patterns.some(p => key.includes(p))) _cache.delete(key);
    }
}

// ─── Auth Middleware ──────────────────────────────────────────────────────────
function requireAuth(roles = []) {
    return (req, res, next) => {
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];
        if (!token) return res.status(401).json({ error: 'Autentikasi diperlukan.' });
        try {
            const user = jwt.verify(token, JWT_SECRET);
            // Token customer BUKAN staff — tolak dari semua endpoint admin (secret JWT sama).
            if (user && user.kind === 'customer') return res.status(403).json({ error: 'Akses ditolak.' });
            if (roles.length && !roles.includes(user.role))
                return res.status(403).json({ error: 'Akses ditolak. Peran tidak cukup.' });
            req.user = user;
            next();
        } catch {
            res.status(401).json({ error: 'Token tidak valid atau sudah kadaluarsa.' });
        }
    };
}

// ─── Per-menu permissions (admin = full; staff = map {menu: 'view'|'edit'}) ─────
// Canonical menu keys. EDITABLE = menus that have write actions (can be 'edit').
// `customers` (Data Client) sengaja TIDAK ada di EDITABLE_MENUS — read-only.
const MENU_KEYS = ['overview','products','inventory','popular','orders','manual-order','temp-order','preorder','refund','exchange','customers','report','partner-billing'];
const EDITABLE_MENUS = ['products','inventory','popular','orders','manual-order','temp-order','refund','exchange','partner-billing'];

// Normalize a user's stored permission into a map {menu:'view'|'edit'}.
// Returns null for admin (full access sentinel). Legacy formats degrade to least
// privilege (view) so an old token can never silently gain edit, and a legacy
// "null = all" token still navigates (view) instead of being locked out.
function permMap(user) {
    if (!user || user.role === 'admin') return null;          // admin → full
    const am = user.allowed_menus;
    if (am == null) return Object.fromEntries(MENU_KEYS.map(m => [m, 'view'])); // legacy null → all view
    if (Array.isArray(am)) return Object.fromEntries(am.map(m => [m, 'view']));  // legacy array → view
    if (typeof am === 'object') return am;                    // new map
    return {};
}
function hasMenu(user, menu, level = 'view') {
    const pm = permMap(user);
    if (pm === null) return true;                             // admin
    const lv = pm[menu];
    if (!lv) return false;
    return level === 'view' ? true : lv === 'edit';
}
// Validate/clean a permission map coming from the client (admin user mgmt form).
// Keeps only known menus + valid levels; non-editable menus clamped to 'view'.
function sanitizePermsInput(allowed_menus) {
    const out = {};
    if (allowed_menus && typeof allowed_menus === 'object' && !Array.isArray(allowed_menus)) {
        for (const [k, v] of Object.entries(allowed_menus)) {
            if (!MENU_KEYS.includes(k)) continue;
            let lv = v === 'edit' ? 'edit' : v === 'view' ? 'view' : null;
            if (!lv) continue;
            if (lv === 'edit' && !EDITABLE_MENUS.includes(k)) lv = 'view';
            out[k] = lv;
        }
    }
    return out;
}
// Middleware: gate endpoint behind a menu + level (verifies token like requireAuth).
// `menu` boleh berupa daftar: cukup SALAH SATU yang dipenuhi. Dipakai untuk data
// yang dipakai bersama dua menu — mis. daftar partner yang dibutuhkan Kasir DAN
// Tagihan Partner. Tanpa ini, staf yang hanya punya Tagihan Partner kena 403 dan
// dropdown partnernya kosong.
function requireMenu(menu, level = 'view') {
    const daftarMenu = Array.isArray(menu) ? menu : [menu];
    return (req, res, next) => {
        const authHeader = req.headers['authorization'];
        const token = authHeader && authHeader.split(' ')[1];
        if (!token) return res.status(401).json({ error: 'Autentikasi diperlukan.' });
        try {
            const user = jwt.verify(token, JWT_SECRET);
            // Token customer BUKAN staff — tolak (permMap default kasih view-all, bahaya).
            if (user && user.kind === 'customer') return res.status(403).json({ error: 'Akses ditolak.' });
            req.user = user;
            if (!daftarMenu.some(m => hasMenu(user, m, level))) {
                return res.status(403).json({ error: level === 'edit'
                    ? 'Akses ditolak. Anda hanya punya akses lihat (view-only) untuk menu ini.'
                    : 'Akses ditolak. Anda tidak punya akses ke menu ini.' });
            }
            next();
        } catch {
            res.status(401).json({ error: 'Token tidak valid atau sudah kadaluarsa.' });
        }
    };
}

// Optional auth — decode user if a valid token is present, else null.
// Used by public endpoints that grant extra capability to logged-in admins.
function getOptionalUser(req) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return null;
    try {
        const payload = jwt.verify(token, JWT_SECRET);
        // Token customer (kind='customer') BUKAN sesi staff — jangan pernah
        // ditafsirkan sebagai admin/staff (anti privilege confusion).
        if (payload && payload.kind === 'customer') return null;
        return payload;
    } catch { return null; }
}
// Baca token customer (opsional) — dipakai saat checkout utk tautkan customer_id.
function getOptionalCustomer(req) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return null;
    try {
        const payload = jwt.verify(token, JWT_SECRET);
        return payload && payload.kind === 'customer' ? payload : null;
    } catch { return null; }
}

// ─── Static: serve website dari folder public/ ────────────────────────────────
const websiteDir = path.join(__dirname, 'public');
app.use(express.static(websiteDir));

// ─── Multer (memory storage → Supabase Storage) ───────────────────────────────
// Tetap serve /uploads untuk backward-compat dengan foto lama di DB
const uploadsDir = path.resolve(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
app.use('/uploads', express.static(uploadsDir));

// Supabase Storage client (hanya aktif kalau env vars ada)
const SUPABASE_URL    = process.env.SUPABASE_URL    || null;
const SUPABASE_KEY    = process.env.SUPABASE_SERVICE_KEY || null;
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'wearscrubs';
// Bukti order/refund (bukti bayar, packing, refund) → bucket PRIVAT, diakses via signed URL.
const SUPABASE_PRIVATE_BUCKET = process.env.SUPABASE_PRIVATE_BUCKET || 'wearscrubs-orders';
// Folder yang isinya sensitif → wajib private bucket. Produk & logo bordir tetap public.
const PRIVATE_FOLDERS = ['orders', 'refunds'];

let supabaseClient = null;
if (SUPABASE_URL && SUPABASE_KEY) {
    const { createClient } = require('@supabase/supabase-js');
    supabaseClient = createClient(SUPABASE_URL, SUPABASE_KEY);
    console.log('[Storage] Supabase Storage aktif — bucket:', SUPABASE_BUCKET);
} else {
    console.warn('[Storage] SUPABASE_URL/SERVICE_KEY tidak ditemukan → fallback ke local disk');
}

/**
 * Upload file buffer ke Supabase Storage.
 * Kalau Supabase tidak dikonfigurasi, fallback ke disk lokal.
 * @param {Buffer} buffer - file buffer dari multer memoryStorage
 * @param {string} originalname - nama file asli (untuk ekstensi)
 * @param {string} folder - subfolder di bucket ('products' | 'orders' | 'refunds' | 'logos')
 * @param {object} [opts]
 * @param {boolean} [opts.optimize=false] - kalau true & sharp tersedia, resize max 1920px +
 *   konversi ke WebP q=85 (untuk audit photos: bukti bayar/pack/bordir/refund/cancel).
 *   Hemat storage 85-92% sambil tetap visually-lossless. Fail-safe: kalau sharp error,
 *   fallback ke original buffer (jangan blok upload karena masalah kompresi).
 * @returns {Promise<string>} URL publik foto
 */
async function uploadToSupabase(buffer, originalname, folder = 'products', opts = {}) {
    // maxWidth/quality bisa ditimpa: logo bordir dikirim ke tukang bordir untuk
    // DITIRU garisnya, jadi dikompres dengan ukuran & mutu lebih tinggi daripada
    // foto bukti transfer. Nilai bawaannya tetap seperti semula.
    const { optimize = false, maxWidth = 1920, quality = 85 } = opts;
    let ext = path.extname(originalname).toLowerCase();
    let finalBuffer = buffer;

    if (optimize && sharp) {
        try {
            const optimized = await sharp(buffer)
                .rotate()                                          // auto-orient via EXIF dulu sebelum strip
                .resize(maxWidth, null, { withoutEnlargement: true, fit: 'inside' })
                .webp({ quality })
                .toBuffer();
            finalBuffer = optimized;
            ext = '.webp';
            const savedPct = Math.round((1 - optimized.length / buffer.length) * 100);
            console.log(`[Upload Optimize] ${folder}/${originalname}: ${(buffer.length/1024).toFixed(0)}KB → ${(optimized.length/1024).toFixed(0)}KB (-${savedPct}%)`);
        } catch (e) {
            console.warn(`[Upload Optimize] Gagal compress ${folder}/${originalname}, upload original: ${e?.message || e}`);
            // finalBuffer + ext tetap original
        }
    }

    const filename = `${folder}/ws_${Date.now()}_${Math.round(Math.random() * 9999)}${ext}`;
    const isPrivate = PRIVATE_FOLDERS.includes(folder);
    const bucket = isPrivate ? SUPABASE_PRIVATE_BUCKET : SUPABASE_BUCKET;

    if (supabaseClient) {
        // Upload ke Supabase Storage
        const { error } = await supabaseClient
            .storage
            .from(bucket)
            .upload(filename, finalBuffer, {
                contentType: ext === '.jpg' || ext === '.jpeg'
                    ? 'image/jpeg'
                    : ext === '.png' ? 'image/png'
                    : ext === '.webp' ? 'image/webp'
                    : 'image/jpeg',
                upsert: false
            });
        if (error) throw new Error(`Supabase upload error: ${error.message}`);
        // Private (bukti order/refund): simpan PATH saja → di-sign saat dibaca (lihat signedMediaUrl).
        // Public (produk/logo): kembalikan URL publik permanen.
        if (isPrivate) return filename;
        const { data: urlData } = supabaseClient
            .storage
            .from(bucket)
            .getPublicUrl(filename);
        return urlData.publicUrl;
    } else {
        // Fallback: simpan ke disk lokal (untuk development)
        const localFilename = `ws_${Date.now()}_${Math.round(Math.random() * 9999)}${ext}`;
        const localPath = path.join(uploadsDir, localFilename);
        fs.writeFileSync(localPath, finalBuffer);
        return `/uploads/${localFilename}`;
    }
}

// Konversi nilai tersimpan jadi URL yang bisa dirender oleh admin.
// - Path privat (mis. "orders/ws_123.jpg") → signed URL ber-expiry dari private bucket.
// - URL publik lama (http…) atau file lokal (/uploads/…) → dikembalikan apa adanya.
async function signedMediaUrl(value, expirySeconds = 3600) {
    if (!value || typeof value !== 'string') return value;
    if (value.startsWith('http') || value.startsWith('/uploads/')) return value;
    if (!supabaseClient) return value;
    const { data, error } = await supabaseClient
        .storage
        .from(SUPABASE_PRIVATE_BUCKET)
        .createSignedUrl(value, expirySeconds);
    if (error || !data) return value; // fail-safe: jangan crash render kalau sign gagal
    return data.signedUrl;
}

// Parse a base64 data URL (data:image/png;base64,XXXX) into { buffer, ext }.
// Returns null if the string is not a base64 image data URL.
function dataUrlToBuffer(dataUrl) {
    const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/.exec(dataUrl || '');
    if (!m) return null;
    const mime = m[1];
    const ext = mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
    try { return { buffer: Buffer.from(m[2], 'base64'), ext }; }
    catch { return null; }
}

// Upload any base64 logo values inside embroidery_details to Storage, replacing
// them with permanent URLs. Keeps base64 as fallback if upload fails (never blocks
// the order). Prevents multi-MB base64 from bloating the orders table.
async function externalizeEmbroideryLogos(embDetails) {
    if (!Array.isArray(embDetails)) return embDetails;
    const out = [];
    for (const e of embDetails) {
        if (e && e.type === 'logo' && typeof e.value === 'string' && e.value.startsWith('data:image/')) {
            const parsed = dataUrlToBuffer(e.value);
            if (parsed) {
                try {
                    // Dulu logo diunggah apa adanya — file 5-8 MB dari galeri HP
                    // ikut masuk DB/Storage dan bikin halaman detail berat.
                    // Dikecilkan ke WebP (permintaan James 13 Okt 2026), TAPI dengan
                    // mutu & lebar lebih tinggi daripada foto biasa: logonya dipakai
                    // tukang bordir untuk meniru garis, bukan sekadar dilihat.
                    const url = await uploadToSupabase(parsed.buffer, `logo${parsed.ext}`, 'logos',
                        { optimize: true, maxWidth: 2000, quality: 92 });
                    out.push({ ...e, value: url });
                    continue;
                } catch (err) {
                    console.error('Logo externalize failed, keeping base64:', err?.message || err);
                }
            }
        }
        out.push(e);
    }
    return out;
}

// Multer: memoryStorage (buffer di RAM, lalu kita upload ke Supabase)
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },  // 10 MB max
    fileFilter: (req, file, cb) => {
        if (file.mimetype.startsWith('image/')) cb(null, true);
        else cb(new Error('Hanya file gambar yang diperbolehkan'));
    }
});

// ─── Database (PostgreSQL / Supabase) ─────────────────────────────────────────
// GANTI: Tidak pakai file .sqlite lagi, pakai koneksi ke Supabase via DATABASE_URL
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },  // wajib untuk Supabase
    connectionTimeoutMillis: 10000
});

// Helper functions — interface sama seperti sebelumnya, tinggal ganti isinya
const dbRun = async (sql, params = []) => {
    return await pool.query(sql, params);
};
const dbGet = async (sql, params = []) => {
    const result = await pool.query(sql, params);
    return result.rows[0];  // ambil 1 baris
};
const dbAll = async (sql, params = []) => {
    const result = await pool.query(sql, params);
    return result.rows;     // ambil semua baris
};

// Wrap a sequence of queries in a transaction. Pass the `client` to all queries
// inside the callback — using dbRun/dbGet/dbAll there would grab a DIFFERENT pool
// connection and bypass the transaction. On throw, rolls back; otherwise commits.
// External side effects (file uploads, WA notifications) MUST be done OUTSIDE so
// they don't extend lock duration or block on network latency.
async function withTransaction(fn) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        try { await client.query('ROLLBACK'); }
        catch (rbErr) { console.error('Transaction rollback failed:', rbErr); }
        throw err;
    } finally {
        client.release();
    }
}

// Fire-and-log WA notification — Fonnte downtime should never cause an order
// endpoint to return 500 after the DB state is already committed.
async function safeWA(message, context = '', targetOverride = null) {
    try { await sendWANotification(message, targetOverride); }
    catch (e) { console.error(`WA notify failed${context ? ' ('+context+')' : ''}:`, e?.message || e); }
}

// ─── DB Initialization: Tables & Seed ────────────────────────────────────────
// GANTI: Hapus semua PRAGMA (itu khusus SQLite). PostgreSQL tidak butuh itu.
// GANTI: INTEGER PRIMARY KEY AUTOINCREMENT → SERIAL PRIMARY KEY
// GANTI: datetime('now') → NOW()
async function initDB() {
    // ── Users table ───────────────────────────────────────────────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'viewer' CHECK(role IN ('admin','manager','viewer')),
        allowed_menus TEXT DEFAULT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMP DEFAULT NOW()
    )`);
    await dbRun(`ALTER TABLE users ADD COLUMN IF NOT EXISTS allowed_menus TEXT DEFAULT NULL`);

    // ── Customers (akun website) — #3 login customer, 3 Agu 2026 ───────────────
    // Terpisah dari `users` (staff/admin). Identitas login = phone (WA) + password.
    // phone disimpan ternormalisasi (08xxxx) = kunci unik + penaut ke order lama.
    await dbRun(`CREATE TABLE IF NOT EXISTS customers (
        id SERIAL PRIMARY KEY,
        phone TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        full_name TEXT NOT NULL,
        email TEXT DEFAULT NULL,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
    )`);
    await dbRun(`CREATE TABLE IF NOT EXISTS customer_addresses (
        id SERIAL PRIMARY KEY,
        customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        label TEXT DEFAULT NULL,
        recipient_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        address TEXT NOT NULL,
        city TEXT NOT NULL,
        is_default BOOLEAN DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT NOW()
    )`);
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_cust_addr_customer ON customer_addresses(customer_id)`);
    // Partner Collaboration Event: daftar PT/instansi yang sedang kerja sama.
    // Dipakai untuk melengkapi otomatis kolom "Ditagihkan Ke" di Kasir.
    await dbRun(`CREATE TABLE IF NOT EXISTS event_partners (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        pic_name TEXT DEFAULT NULL,
        phone TEXT DEFAULT NULL,
        address TEXT DEFAULT NULL,
        city TEXT DEFAULT NULL,
        note TEXT DEFAULT NULL,
        is_active BOOLEAN DEFAULT TRUE,
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
    )`);
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_event_partners_name ON event_partners(lower(name))`).catch(() => {});

    // Direktori client: baris tanpa password = kontak hasil impor dari pesanan,
    // belum jadi akun. Begitu customer daftar dengan nomor sama, barisnya diklaim.
    await dbRun(`ALTER TABLE customers ALTER COLUMN password_hash DROP NOT NULL`).catch(() => {});
    // Tautan order → customer. NULLABLE: order tamu/WA/Kasir lama tetap valid.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_id INTEGER DEFAULT NULL`);
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id)`);

    // ── Products table ────────────────────────────────────────────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS products (
        id SERIAL PRIMARY KEY,
        sku TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL CHECK(category IN ('tops','pants','caps','gown','aksesoris')),
        price INTEGER NOT NULL DEFAULT 0,
        price_by_type TEXT DEFAULT NULL,
        short_description TEXT DEFAULT '',
        long_description TEXT DEFAULT '',
        short_description_en TEXT DEFAULT '',
        long_description_en TEXT DEFAULT '',
        sizes TEXT NOT NULL DEFAULT '[]',
        colors TEXT NOT NULL DEFAULT '[]',
        types TEXT NOT NULL DEFAULT '[]',
        is_popular INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','draft','out_of_stock')),
        created_at TIMESTAMP DEFAULT NOW()
    )`);
    // Migrate: add columns if missing (safe for existing tables)
    await dbRun(`ALTER TABLE products ADD COLUMN IF NOT EXISTS price_by_type TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE products ADD COLUMN IF NOT EXISTS short_description_en TEXT DEFAULT ''`);
    await dbRun(`ALTER TABLE products ADD COLUMN IF NOT EXISTS long_description_en TEXT DEFAULT ''`);
    await dbRun(`ALTER TABLE products ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE`);

    // ── Product Variants (photos per color/type combination) ─────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS product_variants (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL,
        color TEXT NOT NULL,
        variant_type TEXT,
        photo_url TEXT,
        CONSTRAINT fk_variants_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    )`);

    // ── Migrate: add slot column (identify which photo 1/2/3 per color/type) ──
    await dbRun(`ALTER TABLE product_variants ADD COLUMN IF NOT EXISTS slot INTEGER`);
    await dbRun(`UPDATE product_variants pv SET slot = sub.rn FROM (
        SELECT id, ROW_NUMBER() OVER (PARTITION BY product_id, color, variant_type ORDER BY id) AS rn
        FROM product_variants WHERE slot IS NULL
    ) sub WHERE pv.id = sub.id AND pv.slot IS NULL`).catch(() => {});
    await dbRun(`ALTER TABLE product_variants ALTER COLUMN slot SET DEFAULT 1`).catch(() => {});
    await dbRun(`CREATE UNIQUE INDEX IF NOT EXISTS uq_variants_slot ON product_variants(product_id, color, variant_type, slot)`).catch(() => {});

    // ── Inventory (stock per product+size+color+type) ─────────────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS inventory (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL,
        size TEXT NOT NULL,
        color TEXT NOT NULL,
        variant_type TEXT NOT NULL DEFAULT 'null',
        stock INTEGER NOT NULL DEFAULT 0,
        CONSTRAINT fk_inventory_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
        CONSTRAINT uq_inventory UNIQUE(product_id, size, color, variant_type)
    )`);

    // ── Orders ────────────────────────────────────────────────────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS orders (
        id SERIAL PRIMARY KEY,
        order_code TEXT UNIQUE NOT NULL,
        customer_name TEXT NOT NULL,
        customer_phone TEXT NOT NULL,
        customer_address TEXT NOT NULL,
        shipping_city TEXT DEFAULT '',
        shipping_courier TEXT DEFAULT '',
        shipping_weight_kg INTEGER DEFAULT 0,
        shipping_cost INTEGER NOT NULL DEFAULT 0,
        total_amount INTEGER NOT NULL,
        embroidery_details TEXT DEFAULT NULL,
        payment_status TEXT NOT NULL DEFAULT 'pending' CHECK(payment_status IN ('pending','paid','rejected')),
        order_status TEXT NOT NULL DEFAULT 'waiting_payment' CHECK(order_status IN ('waiting_payment','confirmed','packed','shipped','done','cancelled')),
        notes TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW()
    )`);
    // Migrate: add new columns to existing orders table
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_city TEXT DEFAULT ''`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_courier TEXT DEFAULT ''`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_cost INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_weight_kg INTEGER DEFAULT 0`);
    // Migrate weight to NUMERIC so decimal kg (e.g. 1.5) isn't truncated to int.
    await dbRun(`ALTER TABLE orders ALTER COLUMN shipping_weight_kg TYPE NUMERIC USING shipping_weight_kg::numeric`).catch(() => {});
    // Ongkir yang DITANGGUNG Wearscrubs (subsidi), murni untuk dirinci di invoice.
    // shipping_cost TETAP = ongkir yang ditagih ke pelanggan, jadi total & semua
    // laporan tidak berubah. Ongkir penuh di invoice = shipping_cost + subsidi.
    // Kasus WS-WA-20261202-9523: 13,5 kg Rp 633.000, Wearscrubs 5,5 kg Rp 233.000,
    // pelanggan 8 kg Rp 400.000.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_subsidy INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipping_subsidy_weight_kg NUMERIC DEFAULT 0`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS embroidery_details TEXT DEFAULT NULL`);

    // ── Order Items ───────────────────────────────────────────────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS order_items (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        size TEXT NOT NULL,
        color TEXT NOT NULL,
        variant_type TEXT NOT NULL DEFAULT 'null',
        quantity INTEGER NOT NULL DEFAULT 1,
        price INTEGER NOT NULL,
        CONSTRAINT fk_items_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
        CONSTRAINT fk_items_product FOREIGN KEY (product_id) REFERENCES products(id)
    )`);

    // ── Order Photos (proof per process step) ─────────────────────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS order_photos (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL,
        step TEXT NOT NULL,
        photo_url TEXT NOT NULL,
        note TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_photos_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    )`);

    // Migrate: new columns for order tracking & bordir/cancel
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS has_bordir_logo BOOLEAN DEFAULT FALSE`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS has_bordir_nama BOOLEAN DEFAULT FALSE`);
    // Bordir review status: NULL = no bordir, 'pending' = waiting admin review, 'approved' = ok to produce, 'rejected' = admin reject (revisi/refund)
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS bordir_status TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS bordir_reject_reason TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS bordir_logo_requested BOOLEAN DEFAULT FALSE`);
    // Migrate: per-item bordir flags on order_items (so invoice can derive base price per item)
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS bordir_nama BOOLEAN DEFAULT FALSE`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS bordir_logo BOOLEAN DEFAULT FALSE`);
    // Bonus item — gift, charged Rp 0 (product + bordir all free). Stock still deducted.
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS is_bonus BOOLEAN DEFAULT FALSE`);
    // WA-Order enhancement (per-item): admin-overridable bordir prices, custom size
    // (off-catalog, skips stock), and PO (qty > stock, fulfilled later). Live DB already
    // has these via earlier migration — kept here so server.js is authoritative on fresh DBs.
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS bordir_nama_price INTEGER DEFAULT NULL`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS bordir_logo_price INTEGER DEFAULT NULL`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS is_custom_size BOOLEAN DEFAULT FALSE`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS is_po BOOLEAN DEFAULT FALSE`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS po_fulfilled BOOLEAN DEFAULT FALSE`);
    // Barang SUDAH DIAMBIL per baris (17 Okt 2026). Kasus lapangan: di event
    // pembeli ambil 1 dari 3 potong, sisanya dikirim. Pesanannya tetap satu dan
    // tetap lewat alur normal — ini MURNI penanda supaya baris yang sudah
    // berpindah tangan tidak ikut masuk paket saat sisanya dikemas.
    // SENGAJA tidak menyentuh stok: stok pesanan ini dipotong sekali saat
    // pembayaran dikonfirmasi, seperti pesanan lain. Barang yang dibawa pulang
    // dari event sudah tercatat lewat prosedur stok event (potong saat berangkat,
    // kembalikan semua saat pulang), jadi memotongnya lagi di sini = dobel.
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMP DEFAULT NULL`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS picked_up_by TEXT DEFAULT NULL`);
    // Custom Product (8 Jun): fully off-catalog item (name + category + variant + color
    // + size + price all admin-supplied). product_id is NULL — name/category live on
    // the order_items row itself. Stock is never touched; pack-guard treats it like
    // custom_size (manual "Tandai Siap" fulfill). Bordir gating uses custom_product_category.
    await dbRun(`ALTER TABLE order_items ALTER COLUMN product_id DROP NOT NULL`).catch(() => {});
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS is_custom_product BOOLEAN DEFAULT FALSE`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS custom_product_name TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS custom_product_category TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_by TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancel_reason TEXT DEFAULT NULL`);
    // Migrate: order channel & payment method
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_source TEXT DEFAULT 'website' CHECK(order_source IN ('website', 'whatsapp'))`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT DEFAULT ''`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_percent INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_amount INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_label TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS dp_amount INTEGER DEFAULT 0`);
    // Pelunasan DP: NULL = masih ada sisa (belum lunas). Order DP tetap jalan produksi +
    // boleh dikemas, tapi TIDAK boleh dikirim sampai kolom ini terisi (lihat /settle-dp
    // + gate di /ship). Ongkir final bisa disesuaikan saat pelunasan (real ongkir sering beda).
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS dp_settled_at TIMESTAMPTZ DEFAULT NULL`);

    // ── COGS / HPP (Cost of Goods Sold) ───────────────────────────────────────
    // Granularitas: per produk + per variant (cogs_by_type cermin price_by_type).
    // cost_config (JSON) RESERVED utk kalkulator komponen (Langkah 2). Snapshot di
    // order_items supaya report margin historis tidak berubah saat harga vendor naik.
    await dbRun(`ALTER TABLE products ADD COLUMN IF NOT EXISTS cogs_default INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE products ADD COLUMN IF NOT EXISTS cogs_by_type TEXT DEFAULT NULL`);
    // Override COGS per warna (mis. charcoal/light grey beda kain). JSON {color:{variant:cost}}.
    // Warna yang tidak ada di sini → pakai cogs_by_type/cogs_default.
    await dbRun(`ALTER TABLE products ADD COLUMN IF NOT EXISTS cogs_by_color TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE products ADD COLUMN IF NOT EXISTS cost_config TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_cogs INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS bordir_nama_cogs INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS bordir_logo_cogs INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS packaging_cogs INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS total_cogs INTEGER DEFAULT 0`);
    // Key-value settings global (cost bordir nama/logo, dll). Admin-only via endpoint.
    await dbRun(`CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT DEFAULT '',
        updated_at TIMESTAMP DEFAULT NOW()
    )`);

    // ── Migrate: add gown to category constraint ──────────────────────────────
    // Drop + recreate (cara PostgreSQL). Riwayat: + 'gown', lalu + 'aksesoris'.
    // CATATAN: 'set' TIDAK ada di sini — Set hanya kategori custom product di
    // Kasir, bukan produk katalog (keputusan James).
    await dbRun(`ALTER TABLE products DROP CONSTRAINT IF EXISTS products_category_check`).catch(() => {});
    await dbRun(`ALTER TABLE products ADD CONSTRAINT products_category_check CHECK(category IN ('tops','pants','caps','gown','aksesoris'))`).catch(() => {});

    // ── Migrate: add 'bordir' to order_status check constraint ────────────────
    await dbRun(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_order_status_check`).catch(() => {});
    await dbRun(`ALTER TABLE orders ADD CONSTRAINT orders_order_status_check CHECK(order_status IN ('waiting_payment','confirmed','bordir','packed','shipped','done','cancelled'))`).catch(() => {});

    // ── Migrate: expand order_source (add offline channels for POS-ready reports) ──
    // website = toko online, whatsapp = order manual via WA, event_offline = bazar/
    // pameran (jualan langsung), offline = walk-in toko, collaboration_event =
    // kerjasama pihak ke-2 (pembeli bayar ke partner, invoice ditagih ke partner
    // dengan consignment 30%). Drop inline CHECK, recreate wider.
    await dbRun(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_order_source_check`).catch(() => {});
    await dbRun(`ALTER TABLE orders ADD CONSTRAINT orders_order_source_check CHECK(order_source IN ('website','whatsapp','event_offline','offline','collaboration_event'))`).catch(() => {});
    // billing_to = nama pihak yang ditagih (partner) untuk order collaboration_event.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS billing_to TEXT DEFAULT NULL`);
    // additional_amount_due = nilai bordir TAMBAHAN yg di-add setelah order paid
    // (customer berubah pikiran post-payment, minta tambah bordir). additional_paid_at
    // di-set saat admin konfirmasi customer sudah bayar selisih (bukti upload). Selama
    // additional_amount_due > 0 AND additional_paid_at IS NULL → outstanding (tampil
    // banner di detail + tombol konfirmasi). total_amount kolom utama di-update ikut
    // jadi nilai final supaya laporan/invoice konsisten.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS additional_amount_due INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS additional_paid_at TIMESTAMP DEFAULT NULL`);

    // ── Migrate: invoice_date override ────────────────────────────────────────
    // Admin Kasir kadang perlu set tanggal khusus di invoice (customer request,
    // mis. backdated invoice utk event yg lalu). Kalau NULL, invoice fallback ke
    // created_at — perilaku lama tidak berubah utk order existing.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS invoice_date TIMESTAMPTZ DEFAULT NULL`);

    // ── Migrate: invoice_notes (catatan customer-facing di PDF invoice) ───────
    // Terpisah dari `notes` (internal — dipakai audit trail spt "Tambah bordir
    // post-payment"). invoice_notes muncul di PDF invoice di atas Payment
    // Information; kalau NULL/empty tidak render section (invoice bersih).
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS invoice_notes TEXT DEFAULT NULL`);

    // ── Migrate: Temporary Order (loan/trial) feature ─────────────────────────
    // Customer pinjam barang sementara — bisa Size Trial (coba muat), Endorsement
    // (foto/video), atau Other (sponsorship/sample reseller). Stock potong saat kirim
    // via movement_type='test_out'; balik via 'test_return'. Status alur:
    //   test_sent → test_pending_pay → test_pending_return → done/cancelled
    // is_test_returned di order_items mark item yg balik (vs kept).
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS test_sent_at TIMESTAMPTZ DEFAULT NULL`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS test_decision_at TIMESTAMPTZ DEFAULT NULL`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS test_returned_at TIMESTAMPTZ DEFAULT NULL`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS trial_type TEXT DEFAULT NULL`);
    await dbRun(`ALTER TABLE order_items ADD COLUMN IF NOT EXISTS is_test_returned BOOLEAN DEFAULT FALSE`);

    // Order status: add test_sent / test_pending_pay / test_pending_return
    await dbRun(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_order_status_check`).catch(() => {});
    await dbRun(`ALTER TABLE orders ADD CONSTRAINT orders_order_status_check CHECK(order_status IN ('waiting_payment','confirmed','bordir','packed','shipped','done','cancelled','test_sent','test_pending_pay','test_pending_return'))`).catch(() => {});

    // Order source: add test_size
    await dbRun(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_order_source_check`).catch(() => {});
    await dbRun(`ALTER TABLE orders ADD CONSTRAINT orders_order_source_check CHECK(order_source IN ('website','whatsapp','event_offline','offline','collaboration_event','test_size'))`).catch(() => {});

    // Stock movement: add test_out / test_return
    await dbRun(`ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check`);
    await dbRun(`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_movement_type_check
        CHECK(movement_type IN ('receive','manual_set','order_out','order_cancel_restore','receive_reject','reject_to_normal','exchange_replacement_out','exchange_return_in','order_edit_adjust','test_out','test_return'))`);

    // ── Migrate: paid_at timestamp (basis tanggal untuk laporan sales) ────────────
    // Diisi NOW() saat confirm-payment. Backfill order paid LAMA dari updated_at
    // (aproksimasi — updated_at di-set saat pembayaran dikonfirmasi).
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ DEFAULT NULL`);
    await dbRun(`UPDATE orders SET paid_at = updated_at WHERE payment_status = 'paid' AND paid_at IS NULL`).catch(() => {});

    // ── Migrate: per-menu permission model (role manager/viewer → staff + map) ─────
    // Permission lama = role global (manager edit / viewer view) + allowed_menus (list
    // visibility). Baru = admin (full) atau staff dengan peta {menu:'view'|'edit'}.
    // Konversi otomatis biar akses efektif TIDAK berubah (anti-lockout):
    //   manager → semua menu / menu yang diizinkan jadi 'edit'; viewer → 'view'.
    await dbRun(`ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check`).catch(() => {});
    await dbRun(`ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('admin','staff','manager','viewer'))`).catch(() => {});
    try {
        const legacyUsers = await dbAll("SELECT id, role, allowed_menus FROM users WHERE role IN ('manager','viewer')");
        for (const u of legacyUsers) {
            const level = u.role === 'viewer' ? 'view' : 'edit';
            let parsed = null;
            try { parsed = u.allowed_menus ? JSON.parse(u.allowed_menus) : null; } catch { parsed = null; }
            let map;
            if (parsed && !Array.isArray(parsed) && typeof parsed === 'object') {
                map = parsed; // already a map (idempotent safety)
            } else {
                const menus = Array.isArray(parsed) ? parsed : MENU_KEYS; // null (all) → all menus
                map = Object.fromEntries(menus.map(m => [m, level]));
            }
            // Non-editable menus can never be 'edit' → clamp to 'view'.
            for (const k of Object.keys(map)) {
                if (!EDITABLE_MENUS.includes(k) && map[k] === 'edit') map[k] = 'view';
            }
            await dbRun("UPDATE users SET role = 'staff', allowed_menus = $1 WHERE id = $2", [JSON.stringify(map), u.id]);
        }
        if (legacyUsers.length) console.log(`[migrate] converted ${legacyUsers.length} user(s) manager/viewer → staff (per-menu permissions)`);
    } catch (e) { console.error('[migrate] permission conversion failed:', e?.message || e); }

    // ── Migrate: tracking_number for shipment ─────────────────────────────────
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS tracking_number TEXT`).catch(() => {});

    // ── BARANG DIAMBIL DULU, BAYAR BELAKANGAN (16 Okt 2026) ───────────────────
    // Kasus lapangan: kerabat/kenalan mengambil barangnya di tempat, uangnya
    // menyusul. Barangnya BENAR-BENAR keluar dari rak saat itu juga, jadi stoknya
    // dipotong saat penyerahan — bukan saat pembayaran dikonfirmasi.
    //
    // ⚠️ Ini satu-satunya pengecualian invarian "lunas ⇒ potong stok". Aturannya
    // tetap: stok dipotong TEPAT SEKALI per pesanan, saat barangnya fisik keluar.
    // Untuk pesanan biasa itu saat konfirmasi bayar; untuk pesanan ini saat
    // diserahkan. Karena itu confirm-payment MELEWATI pemotongan kalau kolom ini
    // terisi, dan pembatalan MENGEMBALIKAN stok walaupun belum dibayar.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS picked_up_at TIMESTAMPTZ`).catch(() => {});

    // ── Email pelanggan (16 Okt 2026) ─────────────────────────────────────────
    // Selalu OPSIONAL. Dipakai sebagai jalur kontak kedua untuk penjualan tatap
    // muka yang pembelinya tidak mau memberikan nomor HP.
    // ⚠️ Email BUKAN kunci identitas: Data Client tetap mengelompokkan pembeli
    // berdasarkan nomor HP (customers.phone UNIQUE NOT NULL). Email yang terisi
    // di sini hanya disalin ke baris client kalau barisnya memang sudah ada.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_email TEXT`).catch(() => {});

    // ── DISKON PRODUK (16 Okt 2026) ───────────────────────────────────────────
    // Potongan harga yang menempel pada PRODUK, bukan pada pesanan. Terlihat di
    // website (harga lama dicoret) dan otomatis terpakai di Kasir.
    //
    // Cakupannya per WARNA dan per VARIANT, karena itu yang diminta di lapangan:
    // "Minna warna ungu didiskon, boleh lengan panjang & pendek, bisa juga salah
    // satu saja". Daftar kosong = berlaku untuk SEMUA warna / SEMUA variant.
    //
    // Satu produk boleh punya beberapa baris (mis. ungu pendek 20%, ungu panjang
    // 10%). Kalau sebuah kombinasi kena lebih dari satu baris, yang dipakai
    // adalah potongan rupiah TERBESAR — pembeli tidak boleh dirugikan oleh
    // aturan yang tumpang tindih.
    await dbRun(`CREATE TABLE IF NOT EXISTS product_discounts (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'pct',
        value INTEGER NOT NULL,
        colors TEXT DEFAULT '[]',
        variants TEXT DEFAULT '[]',
        label TEXT DEFAULT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    // dbRun langsung, bukan createIdx: helper itu baru dideklarasikan jauh di bawah
    // dalam fungsi yang sama, jadi memanggilnya di sini kena TDZ.
    await dbRun('CREATE INDEX IF NOT EXISTS idx_prod_disc_product ON product_discounts(product_id)').catch(() => {});

    // ── Kapan pesanan dikirim (16 Okt 2026) ───────────────────────────────────
    // Dipakai penyelesaian otomatis 1x24 jam setelah resi diisi. Dulu tidak ada
    // penanda waktunya sama sekali: `updated_at` ikut berubah setiap kali apa pun
    // di pesanan itu disentuh, jadi tidak bisa dipakai menghitung umur pengiriman.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipped_at TIMESTAMPTZ`).catch(() => {});
    // Backfill sekali untuk pesanan yang sudah terlanjur dikirim sebelum kolom ini
    // ada — pakai updated_at sebagai perkiraan terbaik yang tersedia.
    await dbRun(`UPDATE orders SET shipped_at = updated_at
                  WHERE order_status = 'shipped' AND shipped_at IS NULL`).catch(() => {});
    // ── Migrate: track which admin performed each order photo step ─────────────
    await dbRun(`ALTER TABLE order_photos ADD COLUMN IF NOT EXISTS performed_by TEXT`);
    // Photo optional for some steps (bordir-done, pack): step record saved w/o image → allow NULL.
    await dbRun(`ALTER TABLE order_photos ALTER COLUMN photo_url DROP NOT NULL`).catch(() => {});
    // Covering index for FK order_photos.order_id (dipakai saat fetch foto per order + FK CASCADE).
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_order_photos_order ON order_photos(order_id)`).catch(() => {});

    // ── Refunds (cancelled-paid orders + rejected bordir) ─────────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS refunds (
        id SERIAL PRIMARY KEY,
        order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
        refund_type TEXT NOT NULL CHECK(refund_type IN ('cancellation','bordir_nama','bordir_logo','partial_item','manual')),
        amount INTEGER NOT NULL,
        reason TEXT DEFAULT '',
        items_summary TEXT DEFAULT '',
        customer_name TEXT,
        customer_phone TEXT,
        customer_bank_name TEXT DEFAULT '',
        customer_bank_account TEXT DEFAULT '',
        customer_bank_holder TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','transferred','completed','cancelled')),
        proof_url TEXT,
        note TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        transferred_at TIMESTAMP,
        completed_at TIMESTAMP,
        admin_user TEXT DEFAULT ''
    )`);
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_refunds_status   ON refunds(status)`).catch(() => {});
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_refunds_order    ON refunds(order_id)`).catch(() => {});
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_refunds_created  ON refunds(created_at DESC)`).catch(() => {});

    // ── Exchanges (size exchange — barang TIDAK direfund, hanya tukar size) ────
    // State machine: pending → approved (reserve stok pengganti) → completed.
    // Reason-driven return: size_mismatch → balik ke stok jual; defect → ke stock_reject.
    // Reserve-at-approve: stok size pengganti dikurangi saat approve (cegah kebeli orang lain).
    await dbRun(`CREATE TABLE IF NOT EXISTS exchanges (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        order_item_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        color TEXT NOT NULL,
        variant_type TEXT NOT NULL DEFAULT 'null',
        from_size TEXT NOT NULL,
        to_size TEXT NOT NULL,
        quantity INTEGER NOT NULL DEFAULT 1,
        reason TEXT NOT NULL DEFAULT 'size_mismatch' CHECK(reason IN ('size_mismatch','defect')),
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','completed','cancelled')),
        return_received BOOLEAN DEFAULT FALSE,
        return_received_at TIMESTAMP,
        replacement_shipped_at TIMESTAMP,
        shipping_fee INTEGER DEFAULT 0,
        note TEXT DEFAULT '',
        customer_name TEXT,
        customer_phone TEXT,
        admin_user TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        updated_at TIMESTAMP DEFAULT NOW(),
        completed_at TIMESTAMP
    )`);
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_exchanges_status  ON exchanges(status)`).catch(() => {});
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_exchanges_order   ON exchanges(order_id)`).catch(() => {});
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_exchanges_item    ON exchanges(order_item_id)`).catch(() => {});
    await dbRun(`CREATE INDEX IF NOT EXISTS idx_exchanges_created ON exchanges(created_at DESC)`).catch(() => {});

    // ── Stock Movements (log semua perubahan stok) ────────────────────────────
    await dbRun(`CREATE TABLE IF NOT EXISTS stock_movements (
        id SERIAL PRIMARY KEY,
        product_id INTEGER NOT NULL,
        size TEXT NOT NULL,
        color TEXT NOT NULL,
        variant_type TEXT NOT NULL DEFAULT 'null',
        movement_type TEXT NOT NULL CHECK(movement_type IN ('receive','manual_set','order_out','order_cancel_restore')),
        quantity_change INTEGER NOT NULL,
        quantity_before INTEGER NOT NULL DEFAULT 0,
        quantity_after INTEGER NOT NULL DEFAULT 0,
        note TEXT DEFAULT '',
        order_id INTEGER DEFAULT NULL,
        admin_user TEXT DEFAULT '',
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT fk_sm_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    )`);

    // ── Indexes ───────────────────────────────────────────────────────────────
    const createIdx = (sql) => dbRun(sql).catch(() => {});
    await createIdx('CREATE INDEX IF NOT EXISTS idx_products_category  ON products(category)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_products_status    ON products(status)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_products_popular   ON products(is_popular)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_products_created   ON products(created_at DESC)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_inventory_product  ON inventory(product_id)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_inventory_stock    ON inventory(stock)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_variants_product   ON product_variants(product_id)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_orders_status      ON orders(order_status)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_orders_payment     ON orders(payment_status)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_orders_created     ON orders(created_at DESC)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_orders_paid_at     ON orders(paid_at)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_order_items_order  ON order_items(order_id)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_order_items_prod   ON order_items(product_id)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_sm_product         ON stock_movements(product_id)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_sm_lookup          ON stock_movements(product_id, color, size, variant_type)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_sm_created         ON stock_movements(created_at DESC)');

    // ── PENAHANAN STOK (28 Sep 2026) ──────────────────────────────────────────
    // Masalahnya (kasus WS-WA-20260903-8151): stok BARU dipotong saat pembayaran
    // dikonfirmasi. Di antara "order dibuat" dan "order dibayar", barang yang sama
    // masih terlihat tersedia untuk pembeli lain — dua orang bisa memesan potongan
    // terakhir yang sama, dan yang kalah baru ketahuan di kasir.
    //
    // Yang dipakai di sini: penahanan LUNAK. `inventory.stock` tetap berarti stok
    // FISIK di rak dan tetap hanya dipotong saat pembayaran dikonfirmasi — jadi
    // seluruh alur lama (PO FIFO, kekurangan-jadi-PO, pembatalan, Tukar Size)
    // tidak berubah sama sekali. Yang ditambahkan hanya lapisan KETERSEDIAAN:
    //     tersedia = stok fisik - yang sedang ditahan order lain
    //
    // Kedaluwarsanya PASIF: baris tahanan punya `expires_at`, dan pembacaan
    // ketersediaan hanya menghitung yang belum lewat. Tidak ada job yang wajib
    // jalan — kalau server mati semalaman, tahanan tetap lepas tepat waktu dengan
    // sendirinya. Job pembersih hanyalah kerapian, bukan syarat kebenaran.
    await dbRun(`CREATE TABLE IF NOT EXISTS stock_holds (
        id SERIAL PRIMARY KEY,
        order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
        order_item_id INTEGER,
        product_id INTEGER NOT NULL,
        size TEXT NOT NULL,
        color TEXT NOT NULL,
        variant_type TEXT NOT NULL DEFAULT 'null',
        quantity INTEGER NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        released_at TIMESTAMPTZ,
        release_reason TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await createIdx('CREATE INDEX IF NOT EXISTS idx_holds_varian ON stock_holds(product_id, size, color, variant_type)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_holds_order  ON stock_holds(order_id)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_holds_aktif  ON stock_holds(released_at, expires_at)');

    // ── Migrate: reject stock support ─────────────────────────────────────────
    await dbRun(`ALTER TABLE inventory ADD COLUMN IF NOT EXISTS stock_reject INTEGER DEFAULT 0`);
    await dbRun(`ALTER TABLE stock_movements ADD COLUMN IF NOT EXISTS is_reject BOOLEAN DEFAULT FALSE`);
    // movement_type CHECK constraint diatur DI ATAS (lihat block "Stock movement:
    // add test_out / test_return"). Dulu di sini ada ALTER versi 9-values yang
    // MENIMPA versi 11-values di atas → setiap Railway boot ulang, constraint
    // hilangkan test_out/test_return → POST /api/temp-orders pecah di production.

    // ── TAGIHAN PARTNER EVENT (Tahap A, 27 Agu 2026) ─────────────────────────
    // Menagih partner collab (mis. PT Arta Otto) atas seluruh penjualan selama
    // event. Pencocokan dilakukan lewat NOMOR KWITANSI: di event ada buku
    // kwitansi bernomor, tiap order client ditulis di satu nomor, dan nomor itu
    // yang dipakai bagian keuangan partner untuk mencocokkan.

    // receipt_no — nomor lembar kwitansi fisik. Melekat ke ORDER (satu order =
    // satu lembar), bukan ke tagihan: satu tagihan memuat puluhan nomor berbeda.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS receipt_no TEXT DEFAULT NULL`);
    // voucher_no — nomor voucher promo partner (event Bali Sept 2026: pembeli produk
    // partner dapat voucher bernomor, ditukar 1 baju Wearscrubs, boleh kelipatan).
    // Satu order bisa memuat BEBERAPA nomor ("V001, V002"), dan bisa berdampingan
    // dengan receipt_no (pembeli menukar voucher sekaligus beli biasa). Disimpan
    // sebagai teks ternormalisasi (dipisah ", "); keunikan per partner dijaga di
    // JS (cekVoucherBentrok) karena satu kolom memuat banyak nomor.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS voucher_no TEXT DEFAULT NULL`);
    // partner_id — menggantikan `billing_to` yang selama ini teks bebas. Kolom
    // lama SENGAJA dibiarkan: order Agustus menyimpan namanya di sana, dan
    // riwayat kerja sama yang sudah selesai masih perlu terbaca.
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS partner_id INTEGER DEFAULT NULL REFERENCES event_partners(id)`).catch(() => {});
    await createIdx('CREATE INDEX IF NOT EXISTS idx_orders_partner ON orders(partner_id)');

    // Backfill partner_id dari billing_to (cocokkan nama, abai huruf besar/kecil
    // & spasi ganda). Idempotent: hanya mengisi yang masih NULL.
    await dbRun(`
        UPDATE orders o SET partner_id = ep.id
          FROM event_partners ep
         WHERE o.partner_id IS NULL
           AND o.billing_to IS NOT NULL
           AND lower(btrim(o.billing_to)) = lower(btrim(ep.name))`).catch(() => {});

    // Satu nomor kwitansi hanya boleh dipakai SATU order per partner. Nomor
    // dicetak unik di bukunya, jadi nomor kembar selalu berarti salah ketik —
    // dan salah ketik di sini membuat dua order saling menimpa saat partner
    // mencocokkan. Order batal dikecualikan: lembarnya memang hangus, nomornya
    // tidak dipakai ulang tapi tak perlu memblokir apa pun.
    await createIdx(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_order_receipt_per_partner
        ON orders(partner_id, lower(btrim(receipt_no)))
        WHERE receipt_no IS NOT NULL AND btrim(receipt_no) <> '' AND order_status <> 'cancelled'`);

    // ── Mode POS (James, 2 Des 2026): sesi kasir harian ────────────────────────
    // Pagi hari staf membuka sesi (toko / event / event collab + mitra), lalu
    // setiap penjualan cukup nama + scan + bayar. Sesi menentukan sumber order,
    // mitra, dan Consignment di SERVER, jadi kasir tidak bisa salah pilih per
    // transaksi. Sore hari sesi ditutup dengan rekap uang yang harus disetor.
    await dbRun(`CREATE TABLE IF NOT EXISTS pos_sessions (
        id SERIAL PRIMARY KEY,
        mode TEXT NOT NULL,
        partner_id INTEGER DEFAULT NULL REFERENCES event_partners(id),
        event_name TEXT DEFAULT NULL,
        consign_inc_bordir BOOLEAN DEFAULT TRUE,
        opened_by TEXT DEFAULT NULL,
        opened_at TIMESTAMP DEFAULT NOW(),
        closed_by TEXT DEFAULT NULL,
        closed_at TIMESTAMP DEFAULT NULL,
        closing_cash INTEGER DEFAULT NULL,
        closing_note TEXT DEFAULT NULL
    )`);
    await dbRun(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS pos_session_id INTEGER DEFAULT NULL`);
    await createIdx('CREATE INDEX IF NOT EXISTS idx_orders_pos_session ON orders(pos_session_id)');

    // Tagihan partner. Dokumen yang DIKUNCI: begitu terbit, angkanya dibekukan
    // supaya lembar yang sudah dipegang partner tidak berubah kalau ordernya
    // diedit belakangan.
    await dbRun(`CREATE TABLE IF NOT EXISTS partner_invoices (
        id SERIAL PRIMARY KEY,
        invoice_no TEXT NOT NULL UNIQUE,
        partner_id INTEGER NOT NULL REFERENCES event_partners(id),
        partner_name_snapshot TEXT NOT NULL,
        period_start DATE,
        period_end DATE,
        status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','issued','paid','void')),
        gross_total INTEGER NOT NULL DEFAULT 0,
        discount_total INTEGER NOT NULL DEFAULT 0,
        total_due INTEGER NOT NULL DEFAULT 0,
        order_count INTEGER NOT NULL DEFAULT 0,
        item_count INTEGER NOT NULL DEFAULT 0,
        notes TEXT DEFAULT '',
        issued_at TIMESTAMPTZ,
        paid_at TIMESTAMPTZ,
        paid_proof_url TEXT,
        void_reason TEXT,
        voided_at TIMESTAMPTZ,
        created_by TEXT DEFAULT '',
        created_at TIMESTAMPTZ DEFAULT NOW(),
        updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    await createIdx('CREATE INDEX IF NOT EXISTS idx_pinv_partner ON partner_invoices(partner_id)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_pinv_status  ON partner_invoices(status)');
    await createIdx('CREATE INDEX IF NOT EXISTS idx_pinv_created ON partner_invoices(created_at DESC)');

    // Isi tagihan — SALINAN BEKU per order. Kolom order_code/customer_name/
    // receipt_no/items_json sengaja diduplikasi dari orders: kalau ordernya
    // diedit setelah tagihan terbit, lembar yang sudah dikirim tetap utuh.
    await dbRun(`CREATE TABLE IF NOT EXISTS partner_invoice_orders (
        id SERIAL PRIMARY KEY,
        invoice_id INTEGER NOT NULL REFERENCES partner_invoices(id) ON DELETE CASCADE,
        order_id INTEGER NOT NULL REFERENCES orders(id),
        receipt_no TEXT,
        voucher_no TEXT,
        order_code TEXT NOT NULL,
        order_date DATE,
        customer_name TEXT,
        items_json TEXT DEFAULT '[]',
        gross_amount INTEGER NOT NULL DEFAULT 0,
        discount_amount INTEGER NOT NULL DEFAULT 0,
        net_amount INTEGER NOT NULL DEFAULT 0,
        is_cancelled BOOLEAN NOT NULL DEFAULT FALSE,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    // Label potongan ikut DIBEKUKAN. Lembar tagihan perlu tahu bagian mana dari
    // potongan yang merupakan PROMO PELANGGAN (harga jualnya memang turun) dan
    // mana komisi Consignment, supaya kolom Harga bisa menampilkan harga setelah
    // promo. Tagihan lama bernilai NULL dan tetap tercetak seperti semula.
    await dbRun(`ALTER TABLE partner_invoice_orders ADD COLUMN IF NOT EXISTS discount_label TEXT`);
    await dbRun(`ALTER TABLE partner_invoice_orders ADD COLUMN IF NOT EXISTS voucher_no TEXT DEFAULT NULL`).catch(() => {});
    await createIdx('CREATE INDEX IF NOT EXISTS idx_pinv_ord_invoice ON partner_invoice_orders(invoice_id)');
    // ⚠️ INDEKS PALING PENTING DI FITUR INI. Satu order tidak boleh masuk dua
    // tagihan AKTIF sekaligus. Dijaga database, bukan pengecekan di kode — kalau
    // dua admin menekan "Terbitkan" pada detik yang sama, pengecekan di kode
    // bisa sama-sama lolos, indeks ini tidak. Saat tagihan dibatalkan,
    // is_active di-set FALSE sehingga ordernya bebas ditagih ulang.
    await createIdx(`CREATE UNIQUE INDEX IF NOT EXISTS uniq_active_order_per_invoice
        ON partner_invoice_orders(order_id) WHERE is_active`);

    // ── Barcode per varian (sistem scan, Tahap 1) ─────────────────────────────
    // Satu kode untuk tiap produk+ukuran+warna+lengan — semua potong yang sama
    // persis berbagi stiker yang sama. Sengaja TABEL SENDIRI, bukan kolom di
    // `inventory`: baris inventory berstok 0 bisa terhapus saat detail produk
    // diedit lalu dibuat ulang dengan id baru. Stiker yang sudah tertempel di
    // hangtag harus tetap terbaca, jadi kodenya dipasangkan ke kunci alaminya
    // dan tidak pernah dihapus (kecuali produknya sendiri dihapus).
    // Kode diisi di JS (lihat pastikanBarcodeVarian), bukan di SQL.
    await dbRun(`CREATE TABLE IF NOT EXISTS variant_barcodes (
        id SERIAL PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
        size TEXT NOT NULL,
        color TEXT NOT NULL,
        variant_type TEXT NOT NULL DEFAULT 'null',
        created_at TIMESTAMP DEFAULT NOW(),
        CONSTRAINT uq_variant_barcode UNIQUE (product_id, size, color, variant_type)
    )`);

    // ── Stock opname pakai scan (sistem scan, Tahap 3) ────────────────────────
    // Satu opname = sekumpulan PRODUK yang dihitung. Hitungan per varian
    // disimpan di server per scan (bukan di browser) supaya dua HP bisa scan
    // bersamaan dan tidak hilang kalau halaman tertutup. Stok BARU berubah saat
    // admin menekan Terapkan.
    await dbRun(`CREATE TABLE IF NOT EXISTS stock_opnames (
        id SERIAL PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'open',
        product_ids TEXT NOT NULL,
        note TEXT,
        created_by TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        closed_by TEXT,
        closed_at TIMESTAMPTZ,
        result TEXT
    )`);
    await dbRun(`CREATE TABLE IF NOT EXISTS stock_opname_counts (
        opname_id INTEGER NOT NULL REFERENCES stock_opnames(id) ON DELETE CASCADE,
        product_id INTEGER NOT NULL,
        size TEXT NOT NULL,
        color TEXT NOT NULL,
        variant_type TEXT NOT NULL,
        qty INTEGER NOT NULL DEFAULT 0,
        updated_by TEXT,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (opname_id, product_id, size, color, variant_type)
    )`);

    // ── RLS untuk tabel partner ───────────────────────────────────────────────
    // Pola yang sama dengan 14 tabel lain: RLS ON TANPA policy. Backend memakai
    // role `postgres` (BYPASSRLS) jadi tidak terpengaruh sama sekali; yang
    // terkunci adalah anon/authenticated — siapa pun yang memegang anon key
    // Supabase tidak bisa membaca apa pun dari sini.
    // Isinya data pihak eksternal (nama PT, PIC, telepon, alamat) dan angka
    // tagihan, jadi ini bukan tabel yang boleh terbuka.
    // Dijalankan tiap boot: ENABLE ROW LEVEL SECURITY bersifat idempotent, dan
    // ini menjaga database BARU (mis. kalau project di-restore/di-clone) tidak
    // lahir tanpa RLS seperti yang sempat terjadi.
    //
    // 21 Okt 2026: daftar tabelnya dulu ditulis tangan, dan karena itu
    // `stock_holds` (dibuat 28 Sep) lahir TANPA RLS — Supabase menandainya
    // CRITICAL. Sekarang semua tabel di skema public yang RLS-nya mati
    // dikunci otomatis tiap boot, jadi tabel baru tidak bisa lolos lagi hanya
    // karena lupa ditambahkan ke daftar. Di pg-mem (tes) katalog ini tidak ada
    // → gagal diam-diam, sama seperti sebelumnya.
    try {
        const tanpaRls = await dbAll(
            `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND rowsecurity = FALSE`);
        for (const { tablename } of tanpaRls) {
            if (!/^[a-z_][a-z0-9_]*$/.test(tablename)) continue;   // nama tabel masuk ke SQL apa adanya
            await dbRun(`ALTER TABLE public.${tablename} ENABLE ROW LEVEL SECURITY`).catch(() => {});
            console.log(`[RLS] dikunci otomatis: ${tablename}`);
        }
    } catch (e) { /* pg-mem / katalog tidak tersedia */ }

    // ── Seed default admin ────────────────────────────────────────────────────
    // Production: REQUIRE ADMIN_INITIAL_PASSWORD env var (min 12 chars).
    // Dev: fall back to 'admin123' only when explicitly not in production.
    // This runs once — if an admin already exists, nothing happens.
    const existingAdmin = await dbGet('SELECT id FROM users WHERE username = $1', ['admin']);
    if (!existingAdmin) {
        const isProduction = process.env.NODE_ENV === 'production' || !!process.env.RAILWAY_ENVIRONMENT;
        const initialPassword = process.env.ADMIN_INITIAL_PASSWORD;

        if (initialPassword) {
            if (initialPassword.length < 12) {
                console.error('[Auth] CRITICAL: ADMIN_INITIAL_PASSWORD must be at least 12 characters. Refusing to seed admin. Set a stronger password and restart.');
                return;
            }
            const hash = await bcrypt.hash(initialPassword, 10);
            await dbRun(
                'INSERT INTO users (username, password_hash, role, allowed_menus) VALUES ($1, $2, $3, $4)',
                ['admin', hash, 'admin', null]
            );
            console.log('[Auth] Admin seeded from ADMIN_INITIAL_PASSWORD env var. Login as "admin" with that password, then change it via /api/auth/change-password.');
        } else if (isProduction) {
            console.error('[Auth] CRITICAL: No admin exists and ADMIN_INITIAL_PASSWORD is not set in production. Refusing to seed weak default credentials. Set ADMIN_INITIAL_PASSWORD env var (min 12 chars) on Railway and restart.');
            return;
        } else {
            // Dev only — convenience fallback
            const hash = await bcrypt.hash('admin123', 10);
            await dbRun(
                'INSERT INTO users (username, password_hash, role, allowed_menus) VALUES ($1, $2, $3, $4)',
                ['admin', hash, 'admin', null]
            );
            console.warn('[Auth] DEV ONLY: created admin/admin123. For production, set ADMIN_INITIAL_PASSWORD env var.');
        }
    }
}
initDB()
    .then(() => backfillCancelledRefunds())
    .catch(err => console.error('[DB Init Error]', err));

// Idempotent backfill — creates a 'pending' refund record for any cancelled-paid
// order that doesn't already have one. Runs once at startup. Safe to re-run.
async function backfillCancelledRefunds() {
    try {
        const orphans = await dbAll(
            `SELECT o.id, o.order_code, o.total_amount, o.cancel_reason,
                    o.customer_name, o.customer_phone, o.cancelled_by
             FROM orders o
             WHERE o.order_status = 'cancelled' AND o.payment_status = 'paid'
               AND NOT EXISTS (SELECT 1 FROM refunds r
                               WHERE r.order_id = o.id AND r.refund_type = 'cancellation')`,
            []
        );
        if (orphans.length === 0) {
            console.log('[Refund Backfill] No orphan cancelled-paid orders.');
            return;
        }
        for (const o of orphans) {
            const items = await dbAll(
                `SELECT oi.quantity, oi.size, oi.color, oi.variant_type, COALESCE(oi.custom_product_name, p.name) AS product_name
                 FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
                 WHERE oi.order_id = $1`,
                [o.id]
            );
            const itemsSummary = items
                .map(i => `${i.product_name} (${i.color}${i.variant_type && i.variant_type !== 'null' ? ', ' + i.variant_type : ''}, ${i.size}) ×${i.quantity}`)
                .join('; ');
            await dbRun(
                `INSERT INTO refunds (order_id, refund_type, amount, reason, items_summary,
                                      customer_name, customer_phone, status, admin_user, note)
                 VALUES ($1, 'cancellation', $2, $3, $4, $5, $6, 'pending', $7, $8)`,
                [o.id, parseInt(o.total_amount) || 0,
                 o.cancel_reason || '(refund record auto-dibuat dari backfill)',
                 itemsSummary, o.customer_name, o.customer_phone,
                 o.cancelled_by || 'system-backfill',
                 'Refund record auto-dibuat untuk pesanan yang sudah dibatalkan sebelum modul Refund aktif.']
            );
        }
        console.log(`[Refund Backfill] Created ${orphans.length} refund record(s) for previously cancelled-paid orders.`);
    } catch (err) {
        console.error('[Refund Backfill] Error:', err.message);
    }
}


// ─── WhatsApp Notification (Fonnte) ──────────────────────────────────────────
// Sends to ADMIN_WA_NUMBER by default; pass `targetOverride` (e.g. customer phone)
// to send to a different recipient.
async function sendWANotification(message, targetOverride = null) {
    const token = process.env.FONNTE_TOKEN;
    const target = targetOverride || process.env.ADMIN_WA_NUMBER;
    if (!token || token === 'GANTI_DENGAN_TOKEN_FONNTE_ANDA') {
        console.log('[WA] Token belum dikonfigurasi. Notifikasi dilewati.');
        return;
    }
    if (!target) {
        console.log('[WA] Target kosong, notifikasi dilewati.');
        return;
    }
    try {
        const res = await fetch('https://api.fonnte.com/send', {
            method: 'POST',
            headers: { 'Authorization': token, 'Content-Type': 'application/json' },
            body: JSON.stringify({ target, message, countryCode: '62' })
        });
        const data = await res.json();
        console.log('[WA] Notifikasi terkirim ke', target, ':', data?.status || data);
    } catch (err) {
        console.error('[WA] Gagal kirim notifikasi:', err.message);
    }
}

function generateOrderCode(source = 'website') {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    const prefix = source === 'whatsapp' ? 'WS-WA' : 'WS';
    return `${prefix}-${y}${m}${d}-${String(Math.floor(Math.random() * 9000) + 1000)}`;
}

function safeJSON(str, fallback = []) {
    try { return JSON.parse(str); } catch { return fallback; }
}

// Kurir = label pendek (mis. "JNE / J&T Reguler"). Buang karakter yang bisa dipakai
// untuk HTML/attribute injection (stored-XSS di dashboard — CSP off, escaping satu-
// satunya benteng) + batasi panjang. Dipakai di create & edit order, termasuk path
// publik (checkout) yang TIDAK terautentikasi.
function sanitizeCourier(s) {
    return String(s == null ? '' : s).replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

// Nomor kwitansi event. Ditulis tangan di buku fisik lalu diketik ulang admin,
// jadi bentuknya bebas ("B-121", "b123", "0451"). Yang dijaga di sini cuma dua:
// karakter yang bisa dipakai untuk injeksi HTML/atribut dibuang (dashboard tanpa
// CSP — escaping adalah pertahanan utama), dan panjangnya dibatasi.
// Mengembalikan null untuk string kosong supaya "belum diisi" konsisten NULL di DB
// dan indeks unik parsialnya tidak ikut menahan baris kosong.
function sanitizeReceiptNo(s) {
    const v = String(s == null ? '' : s).replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return v || null;
}
// Nomor voucher: boleh beberapa dalam satu order. Dipecah di koma / titik koma /
// baris baru, dibersihkan seperti nomor kwitansi, kembar dalam satu order dibuang,
// disimpan "V001, V002". Kosong -> null.
function sanitizeVoucherNo(s) {
    const out = [], seen = new Set();
    for (const raw of String(s == null ? '' : s).split(/[,;\n]+/)) {
        const v = raw.replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
        if (!v) continue;
        const k = v.toLowerCase();
        if (seen.has(k)) continue;
        seen.add(k); out.push(v);
        if (out.length >= 20) break;
    }
    return out.length ? out.join(', ') : null;
}
function daftarVoucher(s) {
    return String(s || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
}
// Satu voucher hanya boleh ditukar SEKALI: nomor yang sama pada dua order aktif
// partner yang sama = ditukar dua kali. Mengembalikan { voucher, order_code }
// bentrokan pertama, atau null. `abaikanIds` = order yang sedang disimpan.
async function cekVoucherBentrok(partnerId, partnerName, nomorList, abaikanIds) {
    const cari = new Set(nomorList.map(x => x.toLowerCase()));
    if (!cari.size) return null;
    const rows = await dbAll(
        `SELECT o.id, o.order_code, o.voucher_no FROM orders o
          WHERE ${PARTNER_MATCH} AND o.order_status <> 'cancelled'
            AND o.voucher_no IS NOT NULL AND btrim(o.voucher_no) <> ''`,
        [partnerId, partnerName]
    );
    const abaikan = new Set((abaikanIds || []).map(Number));
    for (const r of rows) {
        if (abaikan.has(Number(r.id))) continue;
        for (const v of daftarVoucher(r.voucher_no))
            if (cari.has(v)) return { voucher: v, order_code: r.order_code };
    }
    return null;
}
// Bentrok nomor kwitansi dijaga indeks unik parsial di DB
// (uniq_order_receipt_per_partner). Kalau yang meledak indeks itu, ubah jadi
// pesan yang bisa ditindaklanjuti admin — bukan 500 mentah.
function isReceiptConflict(err) {
    return err && err.code === '23505' && String(err.constraint || '').includes('uniq_order_receipt_per_partner');
}

// ── app_settings (key-value global config) ────────────────────────────────────
async function getAppSetting(key, fallback = '') {
    const row = await dbGet('SELECT value FROM app_settings WHERE key = $1', [key]);
    return row ? row.value : fallback;
}
async function setAppSetting(key, value) {
    await dbRun(`INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [key, String(value)]);
}
// Cost add-on global utk snapshot COGS (bordir nama/logo). Default 0 kalau belum diset.
async function getCogsSettings() {
    const [bn, bl] = await Promise.all([
        getAppSetting('cogs_bordir_nama', '0'),
        getAppSetting('cogs_bordir_logo', '0'),
    ]);
    return { bordirNama: parseInt(bn) || 0, bordirLogo: parseInt(bl) || 0 };
}

// Kurir 'ambil langsung' utk event/walk-in. Order dgn courier ini auto-skip
// Kemas+Kirim — di confirm-payment / bordir-done langsung jadi 'done' karena
// barang udah diambil customer di tempat. Single source of truth — selalu
// import dari sini, jangan hardcode string di banyak titik (anti-typo).
const PICKUP_COURIER = 'Diambil di event / walkin';

const COLOR_HEX = {
    // Warna aksesoris (palet dashboard ALL_ACCESSORY_COLORS). 'pink' & 'grey' sudah ada di bawah.
    'hitam': '#111111',
    'putih': '#f5f5f5',
    'merah': '#dc2626',
    'kuning': '#eab308',
    'biru': '#2563eb',
    'hijau': '#16a34a',
    'coklat': '#78350f',
    'gold': '#c9a227',
    // Warna solid umum (dashboard ALL_SOLID_COLORS, 10 Des 2026)
    'ungu': '#7e22ce',
    'lavender': '#b9a5e0',
    'fuchsia': '#c026d3',
    'burgundy': '#7a1f35',
    'oranye': '#ea580c',
    'peach': '#f6b38e',
    'mustard': '#c9971c',
    'krem': '#efe4cc',
    'khaki': '#b8a77a',
    'mocca': '#8a6a50',
    'hijau-army': '#4b5a2a',
    'sage': '#9aab89',
    'emerald': '#047857',
    'biru-langit': '#7cc4f0',
    'abu-tua': '#3f3f46',
    'silver': '#c0c4c8',
    // Scrub colors
    'black': '#000000',
    'beige': '#d7c5a9',
    'olive': '#696250',
    'charcoal-grey': '#5f5051',
    'light-grey': '#898391',
    'maroon': '#6c1b22',
    'purple': '#a4b4e8',
    'blush': '#f0c6bb',
    'turquoise': '#40e0d0',
    'white': '#f0f0f0',
    // Gown/Avery colors (purple di Avery di-override ke plum via PRODUCT_COLOR_HEX_OVERRIDES)
    'navy': '#242738',
    'tosca': '#02869d',
    'orange': '#d7a353',
    'blue': '#7a97b5',
    'off-white': '#dee0df',
    'grey': '#bbb5b5',
    'new-pink': '#f472b6',
    'green-mint': '#6ee7b7',
    'baby-blue': '#b9d1db',
    'baby-pink': '#c0a9ad',
    'pink': '#d6b6bb',
    'old-pink': '#d6b6bb'  // backward-compat alias (lihat catalog.js)
};
const COLOR_LABEL = {
    // Warna aksesoris
    'hitam': 'Hitam',
    'putih': 'Putih',
    'merah': 'Merah',
    'kuning': 'Kuning',
    'biru': 'Biru',
    'hijau': 'Hijau',
    'coklat': 'Coklat',
    'gold': 'Gold',
    // Warna solid umum
    'ungu': 'Ungu',
    'lavender': 'Lavender',
    'fuchsia': 'Fuchsia',
    'burgundy': 'Burgundy',
    'oranye': 'Oranye',
    'peach': 'Peach',
    'mustard': 'Mustard',
    'krem': 'Krem',
    'khaki': 'Khaki',
    'mocca': 'Mocca',
    'hijau-army': 'Hijau Army',
    'sage': 'Sage',
    'emerald': 'Emerald',
    'biru-langit': 'Biru Langit',
    'abu-tua': 'Abu Tua',
    'silver': 'Silver',
    'black': 'Black',
    'beige': 'Beige',
    'olive': 'Olive',
    'charcoal-grey': 'Charcoal Grey',
    'light-grey': 'Light Grey',
    'maroon': 'Maroon',
    'purple': 'Purple',
    'blush': 'Blush',
    'turquoise': 'Turquoise',
    'white': 'White',
    'navy': 'Navy',
    'tosca': 'Tosca',
    'orange': 'Orange',
    'blue': 'Blue',
    'off-white': 'Off White',
    'grey': 'Grey',
    'new-pink': 'New Pink',
    'green-mint': 'Green Mint',
    'baby-blue': 'Baby Blue',
    'baby-pink': 'Baby Pink',
    'pink': 'Pink',
    'old-pink': 'Pink'  // backward-compat alias (lihat catalog.js)
};
// Override hex per produk untuk warna yang artinya beda antar lini (mis. "purple" di
// Avery = plum gelap, beda dari purple scrub periwinkle). Key = SKU produk.
const PRODUCT_COLOR_HEX_OVERRIDES = {
    'WS-GWN-AVERY': { 'purple': '#362136' }
};

// ── DISKON PRODUK: satu-satunya tempat aturannya ditulis ───────────────────
// Dipakai oleh harga pesanan (server) DAN dicerminkan di website/Kasir. Kalau
// aturan di sini berubah, cermin di public/catalog.js, public/product.html dan
// public/dashboard.html (diskonProdukUntuk) harus ikut diubah — kalau tidak,
// harga yang dilihat pembeli beda dengan yang ditagih.
//
// `baris` = hasil dbAll dari product_discounts untuk produk itu.
function diskonProdukUntuk(baris, color, variantType, hargaDasar) {
    const warna = String(color || '').trim();
    const varian = String(variantType || 'null').trim();
    let terbaik = null;
    for (const d of (baris || [])) {
        if (!d.is_active) continue;
        const cs = safeJSON(d.colors, []);
        const vs = safeJSON(d.variants, []);
        // Daftar kosong = berlaku untuk semuanya.
        if (Array.isArray(cs) && cs.length && !cs.includes(warna)) continue;
        if (Array.isArray(vs) && vs.length && !vs.includes(varian)) continue;
        const nilai = Number(d.value || 0);
        if (nilai <= 0) continue;
        const potong = d.kind === 'rp'
            ? Math.min(nilai, Number(hargaDasar || 0))
            : Math.round(Number(hargaDasar || 0) * nilai / 100);
        if (potong <= 0) continue;
        if (!terbaik || potong > terbaik.potongan) {
            terbaik = { potongan: potong, kind: d.kind, value: nilai, label: d.label || null, id: d.id };
        }
    }
    if (!terbaik) return { potongan: 0, harga: Number(hargaDasar || 0), diskon: null };
    return { potongan: terbaik.potongan, harga: Number(hargaDasar || 0) - terbaik.potongan, diskon: terbaik };
}

// Harga katalog SETELAH diskon produk. Semua jalur yang membuat/mengubah baris
// pesanan WAJIB lewat sini — kalau salah satu memakai harga mentah, pembeli
// melihat harga diskon di website tapi ditagih harga penuh.
async function hargaKatalogAktif(product, variantType, color) {
    const priceByType = safeJSON(product.price_by_type, null);
    const v = String(variantType || 'null').trim();
    const dasar = (priceByType && v !== 'null' && priceByType[v] != null)
        ? Number(priceByType[v]) : Number(product.price || 0);
    const baris = await dbAll('SELECT * FROM product_discounts WHERE product_id = $1', [product.id]);
    const hasil = diskonProdukUntuk(baris, color, v, dasar);
    return { dasar, harga: hasil.harga, potongan: hasil.potongan, diskon: hasil.diskon };
}

function formatProduct(p, mainPhoto = null, opts = {}) {
    const priceByType = safeJSON(p.price_by_type, null);
    const out = {
        ...p,
        sizes: safeJSON(p.sizes, []),
        colors: safeJSON(p.colors, []),
        types: safeJSON(p.types, []),
        price_by_type: priceByType,
        main_photo: mainPhoto || '',
        price_formatted: `Rp ${Number(p.price).toLocaleString('id-ID')}`,
        color_hex_map: { ...COLOR_HEX, ...(PRODUCT_COLOR_HEX_OVERRIDES[p.sku] || {}) },
        color_label_map: COLOR_LABEL,
        short_description: p.short_description || '',
        long_description: p.long_description || '',
        short_description_en: p.short_description_en || '',
        long_description_en: p.long_description_en || '',
        // Baris diskon mentah — website & Kasir menghitungnya sendiri dengan
        // aturan yang sama (lihat diskonProdukUntuk). Kosong kalau produk ini
        // tidak sedang didiskon.
        discounts: (opts.discounts || []).map(d => ({
            id: d.id, kind: d.kind, value: Number(d.value || 0),
            colors: safeJSON(d.colors, []), variants: safeJSON(d.variants, []),
            label: d.label || null, is_active: !!d.is_active,
        })).filter(d => d.is_active && d.value > 0)
    };
    // COGS rahasia → hanya untuk admin (opts.includeCogs). Default: strip dari payload
    // publik (catalog) supaya cost tidak bocor.
    if (opts.includeCogs) {
        out.cogs_default = p.cogs_default || 0;
        out.cogs_by_type = safeJSON(p.cogs_by_type, null);
        out.cogs_by_color = safeJSON(p.cogs_by_color, null);
        out.cost_config = safeJSON(p.cost_config, null);
    } else {
        delete out.cogs_default; delete out.cogs_by_type; delete out.cogs_by_color; delete out.cost_config;
    }
    return out;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  API ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

// ── AUTH ──────────────────────────────────────────────────────────────────────

// POST /api/auth/login
app.post('/api/auth/login', loginLimiter, async (req, res) => {
    try {
        const { username, password } = req.body;
        if (!username || !password) return res.status(400).json({ error: 'Username dan password wajib diisi.' });

        // GANTI: ? → $1
        const user = await dbGet('SELECT * FROM users WHERE username = $1 AND is_active = 1', [username.trim()]);
        if (!user) return res.status(401).json({ error: 'Username atau password salah.' });

        const valid = await bcrypt.compare(password, user.password_hash);
        if (!valid) return res.status(401).json({ error: 'Username atau password salah.' });

        const allowedMenus = user.allowed_menus ? JSON.parse(user.allowed_menus) : null;
        const token = jwt.sign(
            { id: user.id, username: user.username, role: user.role, allowed_menus: allowedMenus },
            JWT_SECRET,
            { expiresIn: JWT_EXPIRES_IN }
        );
        res.json({
            token,
            user: { id: user.id, username: user.username, role: user.role, allowed_menus: allowedMenus }
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/auth/me
app.get('/api/auth/me', requireAuth(), (req, res) => {
    res.json({ user: req.user });
});

// ══════════════════════════════════════════════════════════════════════════════
// CUSTOMER AUTH (#3, akun website) — TERPISAH dari admin/staff (`users`).
// Identitas login = phone (WA) + password. Token JWT dgn kind='customer' supaya
// tak bisa dipakai sebagai admin. Mirror pola admin (bcrypt + jwt Bearer).
// ══════════════════════════════════════════════════════════════════════════════

// Normalisasi nomor Indonesia → kanonik '08xxxx' (kunci unik + penaut order lama).
function normPhone(raw) {
    let d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('62')) d = '0' + d.slice(2);
    else if (d.startsWith('8')) d = '0' + d;
    return d;
}
function signCustomerToken(c) {
    return jwt.sign(
        { id: c.id, kind: 'customer', phone: c.phone, full_name: c.full_name },
        JWT_SECRET, { expiresIn: JWT_EXPIRES_IN }
    );
}
// Middleware: wajib login customer. Token admin (kind != 'customer') ditolak.
function requireCustomer(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: 'Silakan login dulu.' });
    try {
        const payload = jwt.verify(token, JWT_SECRET);
        if (payload.kind !== 'customer') return res.status(403).json({ error: 'Token tidak valid untuk akun customer.' });
        req.customer = payload;
        next();
    } catch { return res.status(401).json({ error: 'Sesi berakhir, silakan login ulang.' }); }
}
// Tautkan order lama (tamu) ke akun lewat kecocokan HP (08xxx / 62xxx / 8xxx).
// Hanya order yang belum tertaut (customer_id IS NULL). Idempoten.
async function linkGuestOrdersByPhone(customerId, canonPhone) {
    const nsn = canonPhone.replace(/^0/, '');   // '8xxxxxxxxx'
    await dbRun(
        `UPDATE orders SET customer_id = $1
         WHERE customer_id IS NULL
           AND regexp_replace(customer_phone, '\\D', '', 'g') IN ($2, $3, $4)`,
        [customerId, '0' + nsn, '62' + nsn, nsn]
    );
}

// POST /api/customer/register — { full_name, phone, password, email? }
app.post('/api/customer/register', loginLimiter, async (req, res) => {
    try {
        const full_name = (req.body.full_name || '').trim();
        const email = (req.body.email || '').trim();
        const password = req.body.password || '';
        const canon = normPhone(req.body.phone);
        if (!full_name) return res.status(400).json({ error: 'Nama wajib diisi.' });
        if (canon.length < 9 || canon.length > 15 || !/^0[0-9]+$/.test(canon))
            return res.status(400).json({ error: 'Nomor WhatsApp tidak valid (format 08xxx).' });
        if (password.length < 8) return res.status(400).json({ error: 'Password minimal 8 karakter.' });
        if (!email) return res.status(400).json({ error: 'Email wajib diisi.' });
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
            return res.status(400).json({ error: 'Format email tidak valid.' });

        const hash = await bcrypt.hash(password, 10);
        // Nomor mungkin SUDAH ada sebagai baris direktori (hasil impor dari pesanan
        // lama) — belum punya password. Itu bukan "sudah terdaftar": customer tinggal
        // mengklaimnya dengan mengisi password. Riwayat pesanannya langsung ikut,
        // karena penautan by nomor jalan di bawah. Kalau password_hash SUDAH ada,
        // barulah nomor itu benar-benar milik akun lain.
        const exists = await dbGet('SELECT id, password_hash FROM customers WHERE phone = $1', [canon]);
        if (exists && exists.password_hash)
            return res.status(409).json({ error: 'Nomor ini sudah terdaftar. Silakan login.' });

        let id;
        if (exists) {
            await dbRun(
                'UPDATE customers SET password_hash=$1, full_name=$2, email=$3, updated_at=NOW() WHERE id=$4',
                [hash, full_name, email, exists.id]
            );
            id = exists.id;
        } else {
            const result = await dbRun(
                'INSERT INTO customers (phone, password_hash, full_name, email) VALUES ($1,$2,$3,$4) RETURNING id',
                [canon, hash, full_name, email]
            );
            id = result.rows[0].id;
        }
        await linkGuestOrdersByPhone(id, canon);   // tautkan order lama by HP
        const c = { id, phone: canon, full_name, email };
        res.json({ token: signCustomerToken(c), customer: c });
    } catch (err) {
        if (String(err.message).toLowerCase().includes('unique'))
            return res.status(409).json({ error: 'Nomor ini sudah terdaftar. Silakan login.' });
        res.status(500).json({ error: err.message });
    }
});

// POST /api/customer/login — { phone, password }
app.post('/api/customer/login', loginLimiter, async (req, res) => {
    try {
        const canon = normPhone(req.body.phone);
        const password = req.body.password || '';
        if (!canon || !password) return res.status(400).json({ error: 'Nomor & password wajib diisi.' });
        const c = await dbGet('SELECT * FROM customers WHERE phone = $1', [canon]);
        if (!c) return res.status(401).json({ error: 'Nomor atau password salah.' });
        // Nomornya kami kenal (pernah belanja) tapi akunnya belum pernah dibuat.
        // Arahkan mendaftar, bukan "password salah" yang membingungkan.
        if (!c.password_hash)
            return res.status(409).json({ error: 'Nomor ini sudah kami kenal tapi belum punya password. Silakan daftar untuk membuat akun — riwayat pesanan Anda otomatis ikut.' });
        const valid = await bcrypt.compare(password, c.password_hash);
        if (!valid) return res.status(401).json({ error: 'Nomor atau password salah.' });
        await linkGuestOrdersByPhone(c.id, canon);   // defensif: tautkan order baru yg belum ke-link
        const pub = { id: c.id, phone: c.phone, full_name: c.full_name, email: c.email };
        res.json({ token: signCustomerToken(pub), customer: pub });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customer/me
app.get('/api/customer/me', requireCustomer, async (req, res) => {
    try {
        const c = await dbGet('SELECT id, phone, full_name, email, created_at FROM customers WHERE id = $1', [req.customer.id]);
        if (!c) return res.status(404).json({ error: 'Akun tidak ditemukan.' });
        res.json({ customer: c });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/customer/profile — update nama & email (phone immutable v1).
app.put('/api/customer/profile', requireCustomer, upload.none(), async (req, res) => {
    try {
        const full_name = (req.body.full_name || '').trim();
        const email = (req.body.email || '').trim() || null;
        if (!full_name) return res.status(400).json({ error: 'Nama wajib diisi.' });
        if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))
            return res.status(400).json({ error: 'Format email tidak valid.' });
        await dbRun('UPDATE customers SET full_name=$1, email=$2, updated_at=NOW() WHERE id=$3',
            [full_name, email, req.customer.id]);
        res.json({ success: true, customer: { id: req.customer.id, phone: req.customer.phone, full_name, email } });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customer/addresses
app.get('/api/customer/addresses', requireCustomer, async (req, res) => {
    try {
        const rows = await dbAll(
            'SELECT * FROM customer_addresses WHERE customer_id=$1 ORDER BY is_default DESC, id DESC',
            [req.customer.id]);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/customer/addresses
app.post('/api/customer/addresses', requireCustomer, upload.none(), async (req, res) => {
    try {
        const label = (req.body.label || '').trim() || null;
        const recipient_name = (req.body.recipient_name || '').trim();
        const phone = (req.body.phone || '').trim();
        const address = (req.body.address || '').trim();
        const city = (req.body.city || '').trim();
        const is_default = req.body.is_default === 'true' || req.body.is_default === true;
        if (!recipient_name || !phone || !address || !city)
            return res.status(400).json({ error: 'Nama penerima, HP, alamat, dan kota wajib diisi.' });
        await withTransaction(async (client) => {
            if (is_default)
                await client.query('UPDATE customer_addresses SET is_default=FALSE WHERE customer_id=$1', [req.customer.id]);
            await client.query(
                `INSERT INTO customer_addresses (customer_id,label,recipient_name,phone,address,city,is_default)
                 VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                [req.customer.id, label, recipient_name, phone, address, city, is_default]);
        });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/customer/addresses/:id — hanya alamat milik sendiri.
app.put('/api/customer/addresses/:id', requireCustomer, upload.none(), async (req, res) => {
    try {
        const own = await dbGet('SELECT id FROM customer_addresses WHERE id=$1 AND customer_id=$2', [req.params.id, req.customer.id]);
        if (!own) return res.status(404).json({ error: 'Alamat tidak ditemukan.' });
        const label = (req.body.label || '').trim() || null;
        const recipient_name = (req.body.recipient_name || '').trim();
        const phone = (req.body.phone || '').trim();
        const address = (req.body.address || '').trim();
        const city = (req.body.city || '').trim();
        const is_default = req.body.is_default === 'true' || req.body.is_default === true;
        if (!recipient_name || !phone || !address || !city)
            return res.status(400).json({ error: 'Nama penerima, HP, alamat, dan kota wajib diisi.' });
        await withTransaction(async (client) => {
            if (is_default)
                await client.query('UPDATE customer_addresses SET is_default=FALSE WHERE customer_id=$1', [req.customer.id]);
            await client.query(
                `UPDATE customer_addresses SET label=$1,recipient_name=$2,phone=$3,address=$4,city=$5,is_default=$6
                 WHERE id=$7 AND customer_id=$8`,
                [label, recipient_name, phone, address, city, is_default, req.params.id, req.customer.id]);
        });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/customer/addresses/:id
app.delete('/api/customer/addresses/:id', requireCustomer, async (req, res) => {
    try {
        const r = await dbRun('DELETE FROM customer_addresses WHERE id=$1 AND customer_id=$2', [req.params.id, req.customer.id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customer/orders — riwayat + status order milik customer ini.
app.get('/api/customer/orders', requireCustomer, async (req, res) => {
    try {
        const rows = await dbAll(
            `SELECT id, order_code, order_status, payment_status, total_amount, shipping_cost,
                    has_bordir_nama, has_bordir_logo, bordir_status, shipping_courier, created_at, paid_at
             FROM orders WHERE customer_id = $1 ORDER BY created_at DESC`,
            [req.customer.id]);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/customer/orders/:id — detail SATU order milik customer (scoped customer_id).
app.get('/api/customer/orders/:id', requireCustomer, async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1 AND customer_id = $2', [req.params.id, req.customer.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        const items = await dbAll(
            `SELECT oi.size, oi.color, oi.variant_type, oi.quantity, oi.price,
                    oi.bordir_nama, oi.bordir_logo, oi.bordir_nama_price, oi.bordir_logo_price,
                    oi.is_bonus, oi.is_po, oi.po_fulfilled, oi.is_custom_size,
                    oi.is_custom_product, oi.custom_product_name,
                    COALESCE(p.name, oi.custom_product_name) AS product_name
             FROM order_items oi
             LEFT JOIN products p ON p.id = oi.product_id
             WHERE oi.order_id = $1 ORDER BY oi.id`,
            [order.id]);
        res.json({ order, items });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── DIREKTORI CLIENT ─────────────────────────────────────────────────────────
// Satu baris `customers` per NOMOR WA — itu identitas login-nya, jadi nomor yang
// jadi kunci, bukan nama. Datanya memang menuntut begitu: di pesanan yang sudah
// ada, satu nomor bisa membawa beberapa nama (klinik, keluarga, reseller pesan
// untuk orang lain) dan beberapa alamat. Nama & alamat karena itu disimpan
// sebagai baris penerima di `customer_addresses`, boleh banyak per nomor, dan
// ikut dicari saat admin mengetik di Kasir.
//
// `password_hash` NULL = baris direktori, belum jadi akun. Begitu customer
// mendaftar dengan nomor yang sama, barisnya tinggal "diklaim" (isi password) —
// riwayat pesanannya otomatis ikut karena penautan by nomor sudah ada.
const CLIENT_DIR_SOURCE = 'order';

function _cleanStr(v, max = 300) {
    return String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
}
const _key = (s) => _cleanStr(s).toLowerCase();

// Idempoten: aman dipanggil berulang untuk pesanan yang sama.
// Tidak pernah melempar — kegagalan direktori tidak boleh menggagalkan pesanan.
// Satu tempat aturan email supaya tiga jalur (buat pesanan, edit pesanan,
// direktori client) tidak pernah menerima bentuk yang berbeda.
// Mengembalikan { ok, value, error }. Kosong = sah (email memang opsional).
// Sumber pesanan TATAP MUKA — di situ nomor HP boleh dikosongkan karena memang
// tidak ada tindak lanjut WhatsApp. Dipakai saat membuat DAN mengedit pesanan;
// kembarannya WA_SUMBER_TANPA_HP di public/dashboard.html.
const SUMBER_TANPA_HP = ['event_offline', 'offline', 'collaboration_event'];

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
function bacaEmail(raw) {
    const v = String(raw == null ? '' : raw).trim().toLowerCase();
    if (!v) return { ok: true, value: null };
    if (v.length > 160) return { ok: false, error: 'Email terlalu panjang (maksimal 160 karakter)' };
    if (!EMAIL_RE.test(v)) return { ok: false, error: 'Format email tidak valid' };
    return { ok: true, value: v };
}

async function upsertClientDirectory({ phone, name, address, city, email }) {
    try {
        const canon = normPhone(phone);
        if (canon.length < 9 || canon.length > 15 || !/^0\d+$/.test(canon)) return { skipped: 'hp tidak valid' };
        const nm = _cleanStr(name, 120);
        if (!nm) return { skipped: 'nama kosong' };

        let created = false, addressCreated = false;
        let c = await dbGet('SELECT id, full_name, password_hash, email FROM customers WHERE phone = $1', [canon]);
        if (!c) {
            const r = await dbRun(
                'INSERT INTO customers (phone, password_hash, full_name) VALUES ($1, NULL, $2) RETURNING id',
                [canon, nm]
            );
            c = { id: r.rows[0].id, full_name: nm, password_hash: null };
            created = true;
        } else if (!c.password_hash && _key(c.full_name) !== _key(nm)) {
            // Belum jadi akun → pakai nama terbaru supaya daftar client tidak basi.
            // Kalau SUDAH punya akun, nama itu milik customer — jangan ditimpa admin.
            await dbRun('UPDATE customers SET full_name = $1, updated_at = NOW() WHERE id = $2', [nm, c.id]);
        }

        // Email dari pesanan hanya MENGISI yang masih kosong, tidak pernah menimpa.
        // Email yang sudah ada di baris client bisa jadi diisi customer sendiri lewat
        // akunnya; salah ketik admin di satu pesanan tidak boleh menghapusnya.
        const em = bacaEmail(email);
        if (em.ok && em.value) {
            await dbRun(
                `UPDATE customers SET email = $1, updated_at = NOW()
                  WHERE id = $2 AND coalesce(trim(email), '') = ''`,
                [em.value, c.id]);
        }

        // Tautkan pesanan bernomor sama ke baris ini. Tanpa langkah ini, Data Client
        // menampilkan "belum pernah order" dan total belanja Rp 0 padahal riwayatnya
        // ada — statistik di sana semuanya bertumpu pada orders.customer_id, dan
        // penautan dulu cuma berjalan saat customer mendaftar. Idempoten: hanya
        // menyentuh pesanan yang customer_id-nya masih kosong.
        await linkGuestOrdersByPhone(c.id, canon);

        const addr = _cleanStr(address, 500);
        const kota = _cleanStr(city, 120);
        if (addr) {
            const dup = await dbGet(
                `SELECT id FROM customer_addresses
                  WHERE customer_id = $1
                    AND lower(regexp_replace(address, '\\s+', ' ', 'g')) = $2
                    AND lower(coalesce(city,'')) = $3
                    AND lower(recipient_name) = $4
                  LIMIT 1`,
                [c.id, _key(addr), _key(kota), _key(nm)]
            );
            if (!dup) {
                const n = await dbGet('SELECT COUNT(*)::int AS n FROM customer_addresses WHERE customer_id = $1', [c.id]);
                await dbRun(
                    `INSERT INTO customer_addresses (customer_id, label, recipient_name, phone, address, city, is_default)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [c.id, CLIENT_DIR_SOURCE, nm, canon, addr, kota, n.n === 0]
                );
                addressCreated = true;
            }
        }
        return { customer_id: c.id, created, addressCreated };
    } catch (e) {
        console.error('[client-dir] gagal upsert:', e?.message || e);
        return { error: e?.message || String(e) };
    }
}

// POST /api/admin/clients/backfill — tarik semua customer dari pesanan lama ke
// direktori client. Admin-only & idempoten: dijalankan dua kali hasilnya sama.
// Pesanan diproses dari yang TERLAMA supaya nama/alamat terbaru yang menang.
app.post('/api/admin/clients/backfill', requireAuth(['admin']), async (req, res) => {
    try {
        const rows = await dbAll(
            `SELECT customer_phone, customer_name, customer_address, shipping_city, customer_email
               FROM orders
              WHERE coalesce(trim(customer_phone), '') <> ''
              ORDER BY created_at ASC, id ASC`
        );
        let customersCreated = 0, addressesCreated = 0, skipped = 0;
        for (const o of rows) {
            const r = await upsertClientDirectory({
                phone: o.customer_phone, name: o.customer_name,
                address: o.customer_address, city: o.shipping_city,
                email: o.customer_email
            });
            if (r.skipped || r.error) { skipped++; continue; }
            if (r.created) customersCreated++;
            if (r.addressCreated) addressesCreated++;
        }
        const total = await dbGet('SELECT COUNT(*)::int AS n FROM customers');
        const tertaut = await dbGet('SELECT COUNT(*)::int AS n FROM orders WHERE customer_id IS NOT NULL');
        res.json({
            message: `Selesai. ${customersCreated} client baru, ${addressesCreated} alamat baru, ${tertaut.n} pesanan tertaut, ${skipped} baris dilewati.`,
            orders_linked: tertaut.n,
            orders_scanned: rows.length,
            customers_created: customersCreated,
            addresses_created: addressesCreated,
            skipped,
            total_clients: total.n
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/clients/search?q= — sumber autofill Kasir.
// Mencari di nama akun, nomor WA, dan nama penerima di buku alamat sekaligus,
// karena satu nomor bisa punya beberapa penerima dengan alamat berbeda.
app.get('/api/admin/clients/search', requireMenu('manual-order'), async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        if (q.length < 2) return res.json([]);
        const digits = q.replace(/\D/g, '');
        const like = `%${q.replace(/[%_]/g, m => '\\' + m)}%`;
        const rows = await dbAll(
            `SELECT c.id AS customer_id, c.phone,
                    COALESCE(a.recipient_name, c.full_name) AS name,
                    COALESCE(a.address, '') AS address,
                    COALESCE(a.city, '')    AS city,
                    (c.password_hash IS NOT NULL) AS has_account,
                    COALESCE(a.is_default, FALSE) AS is_default,
                    c.updated_at
               FROM customers c
               LEFT JOIN customer_addresses a ON a.customer_id = c.id
              WHERE c.full_name ILIKE $1
                 OR a.recipient_name ILIKE $1
                 OR ($2 <> '' AND regexp_replace(c.phone, '\\D', '', 'g') LIKE $3)
              ORDER BY a.is_default DESC NULLS LAST, c.updated_at DESC NULLS LAST, c.id DESC
              LIMIT 12`,
            [like, digits, `%${digits}%`]
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── TAGIHAN PARTNER — NOMOR KWITANSI (Tahap A2) ──────────────────────────────
// Di event ada buku kwitansi bernomor; tiap order client ditulis di satu nomor.
// Nomor itu yang dipakai bagian keuangan partner untuk mencocokkan tagihan dengan
// catatan mereka, jadi nomor ini prasyarat sebelum tagihan bisa diterbitkan.
//
// Untuk event ke depan nomornya terisi dari Kasir saat order dibuat. Endpoint di
// bawah untuk event yang SUDAH LEWAT: mengisi nomor secara mundur tanpa harus
// membuka Edit Pesanan satu per satu.

// Rentang tanggal event memakai invoice_date (tanggal yang tertulis di nota yang
// dipegang pembeli), mundur ke created_at kalau kosong. Dipakai bersama oleh
// daftar kwitansi dan — nanti — penyusun tagihan, supaya keduanya tidak pernah
// menghasilkan daftar order yang berbeda.
const PARTNER_ORDER_DATE = `COALESCE(o.invoice_date, o.created_at)`;

// Cocokkan order ke partner lewat relasi BARU (partner_id) atau nama LAMA
// (billing_to). Order Agustus 2026 dibuat sebelum partner_id ada, jadi selama
// masa transisi keduanya harus dibaca — kalau hanya partner_id, order lama
// hilang diam-diam dari tagihan dan itu berarti kurang tagih.
const PARTNER_MATCH = `(o.partner_id = $1 OR lower(btrim(COALESCE(o.billing_to,''))) = lower(btrim($2)))`;

async function getPartnerOr404(id, res) {
    const partner = await dbGet('SELECT * FROM event_partners WHERE id = $1', [id]);
    if (!partner) { res.status(404).json({ error: 'Partner tidak ditemukan' }); return null; }
    return partner;
}

// GET /api/admin/partner-billing/receipts?partner_id=&from=&to=
// Daftar order collab satu partner dalam satu rentang tanggal, beserta nomor
// kwitansinya (kosong = belum diisi). Order BATAL ikut ditampilkan: lembar
// kwitansinya tetap ada di buku, dan nomor yang hilang dari deret akan terbaca
// sebagai lembar yang terlewat.
app.get('/api/admin/partner-billing/receipts', requireMenu('partner-billing'), async (req, res) => {
    try {
        const partnerId = parseInt(req.query.partner_id, 10);
        if (!Number.isInteger(partnerId)) return res.status(400).json({ error: 'partner_id wajib diisi' });
        const partner = await getPartnerOr404(partnerId, res);
        if (!partner) return;

        const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
        const from = isDate(req.query.from) ? req.query.from : null;
        const to   = isDate(req.query.to)   ? req.query.to   : null;

        const params = [partnerId, partner.name];
        let where = `o.order_source = 'collaboration_event' AND ${PARTNER_MATCH}`;
        // Batas tanggal dirakit sebagai timestamp penuh, bukan lewat cast ::date.
        // invoice_date bertipe timestamptz, jadi batas atas HARUS eksklusif ke hari
        // berikutnya — `<= '2026-08-18'` akan membuang order yang jamnya lewat 00:00.
        if (from) { params.push(from + ' 00:00:00'); where += ` AND ${PARTNER_ORDER_DATE} >= $${params.length}`; }
        if (to)   { params.push(to   + ' 23:59:59.999'); where += ` AND ${PARTNER_ORDER_DATE} <= $${params.length}`; }

        const rows = await dbAll(
            `SELECT o.id, o.order_code, o.customer_name, o.receipt_no, o.voucher_no, o.order_status,
                    o.total_amount, o.discount_amount, o.partner_id, o.billing_to,
                    ${PARTNER_ORDER_DATE} AS order_date,
                    pinv.invoice_no AS billed_on
               FROM orders o
               LEFT JOIN partner_invoice_orders pio ON pio.order_id = o.id AND pio.is_active
               LEFT JOIN partner_invoices pinv ON pinv.id = pio.invoice_id
              WHERE ${where}
              ORDER BY ${PARTNER_ORDER_DATE} ASC, o.id ASC`,
            params
        );

        // Ringkasan barang diambil terpisah lalu digabung di JS. Sebelumnya ini dua
        // sub-query berkorelasi di dalam SELECT — benar di Postgres, tapi tidak bisa
        // dijalankan pg-mem sehingga endpoint ini mustahil diuji otomatis. Dipecah
        // supaya tetap benar DAN teruji; datanya kecil (satu event, puluhan order).
        if (rows.length) {
            const ids = rows.map(r => Number(r.id));
            const ph = ids.map((_, i) => '$' + (i + 1)).join(',');
            const lines = await dbAll(
                `SELECT oi.order_id, oi.quantity,
                        COALESCE(oi.custom_product_name, pr.name) AS nama
                   FROM order_items oi
                   LEFT JOIN products pr ON pr.id = oi.product_id
                  WHERE oi.order_id IN (${ph})
                    AND oi.is_bonus = FALSE AND oi.is_test_returned = FALSE
                  ORDER BY oi.id ASC`,
                ids
            );
            // Penjumlahan & penggabungan nama dikerjakan di JS, bukan SUM/string_agg
            // di SQL: barisnya sedikit (satu event, puluhan order) dan hasilnya sama,
            // sementara query polos begini bisa diuji otomatis.
            const byOrder = new Map();
            for (const l of lines) {
                const k = Number(l.order_id);
                if (!byOrder.has(k)) byOrder.set(k, { qty: 0, nama: [] });
                const b = byOrder.get(k);
                b.qty += Number(l.quantity || 0);
                if (l.nama) b.nama.push(l.nama);
            }
            for (const r of rows) {
                const b = byOrder.get(Number(r.id));
                r.qty = b ? b.qty : 0;
                r.items_summary = b ? b.nama.join(', ') : '';
            }
        }

        // Penghitung SENGAJA hanya menghitung order non-batal. Order batal tidak
        // butuh nomor kwitansi — lembarnya hangus — jadi kalau ikut dihitung,
        // "belum" akan menunjukkan sisa pekerjaan yang sebenarnya tidak ada, dan
        // admin mengejar sesuatu yang tidak perlu dikejar. Batal dihitung sendiri
        // supaya tetap terlihat, bukan disembunyikan.
        const aktif = rows.filter(r => r.order_status !== 'cancelled');
        // Order penukaran voucher tidak selalu punya lembar kwitansi — nomor
        // vouchernya sudah cukup sebagai pengenal untuk partner.
        const punyaNomor = (r) => !!((r.receipt_no && String(r.receipt_no).trim()) || (r.voucher_no && String(r.voucher_no).trim()));
        const filled = aktif.filter(punyaNomor).length;
        res.json({
            partner: { id: partner.id, name: partner.name, pic_name: partner.pic_name },
            total: aktif.length,
            filled,
            missing: aktif.length - filled,
            cancelled: rows.length - aktif.length,
            orders: rows,
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/admin/partner-billing/receipts — simpan banyak nomor kwitansi sekaligus.
// Body: { partner_id, entries: [{ order_id, receipt_no, voucher_no? }] }
// voucher_no opsional per baris: kalau tidak dikirim (undefined), nilai lama
// dibiarkan; string kosong = dihapus.
//
// Semua-atau-tidak sama sekali: satu baris bermasalah membatalkan seluruh
// simpanan. Kalau separuh tersimpan, admin tidak punya cara tahu mana yang masuk
// dan mana yang tidak — dan nomor kwitansi adalah hal yang paling tidak boleh
// setengah benar di fitur ini.
app.put('/api/admin/partner-billing/receipts', requireMenu('partner-billing', 'edit'), async (req, res) => {
    try {
        const partnerId = parseInt(req.body.partner_id, 10);
        if (!Number.isInteger(partnerId)) return res.status(400).json({ error: 'partner_id wajib diisi' });
        const partner = await getPartnerOr404(partnerId, res);
        if (!partner) return;

        const entries = Array.isArray(req.body.entries) ? req.body.entries : null;
        if (!entries || entries.length === 0) return res.status(400).json({ error: 'Tidak ada nomor yang dikirim' });
        if (entries.length > 500) return res.status(400).json({ error: 'Terlalu banyak baris sekaligus (maks 500)' });

        // Bersihkan + tolak nomor kembar di dalam kiriman ini sendiri. Indeks unik
        // DB hanya melihat baris yang sudah tersimpan, jadi dua baris kembar dalam
        // satu kiriman perlu ditangkap di sini.
        const cleaned = [];
        const seen = new Map();
        for (const e of entries) {
            const oid = parseInt(e && e.order_id, 10);
            if (!Number.isInteger(oid)) return res.status(400).json({ error: 'order_id tidak valid' });
            const no = sanitizeReceiptNo(e && e.receipt_no);
            if (no) {
                const key = no.toLowerCase();
                if (seen.has(key))
                    return res.status(400).json({ error: `Nomor kwitansi "${no}" dipakai lebih dari sekali dalam kiriman ini.` });
                seen.set(key, oid);
            }
            const adaVoucher = e && e.voucher_no !== undefined;
            const vno = adaVoucher ? sanitizeVoucherNo(e.voucher_no) : undefined;
            cleaned.push({ order_id: oid, receipt_no: no, voucher_no: vno });
        }
        // Voucher kembar di dalam kiriman ini sendiri (lintas baris).
        {
            const lihat = new Map();
            for (const c of cleaned) {
                for (const v of daftarVoucher(c.voucher_no)) {
                    if (lihat.has(v) && lihat.get(v) !== c.order_id)
                        return res.status(400).json({ error: `Voucher "${v}" dipakai lebih dari satu order dalam kiriman ini. Satu voucher hanya bisa ditukar sekali.` });
                    lihat.set(v, c.order_id);
                }
            }
        }

        // Tiap order WAJIB milik partner ini dan bersumber collaboration_event —
        // tanpa ini, nomor kwitansi bisa ditempelkan ke order partner lain lewat
        // request yang dirakit manual.
        // Daftar id dirakit sebagai placeholder satuan, bukan ANY(...::int[]) —
        // semua id sudah divalidasi integer di atas, jadi tetap terparameterisasi,
        // dan bentuk ini jalan di mana pun tanpa bergantung pada dukungan array.
        const ids = cleaned.map(c => c.order_id);
        const ph = ids.map((_, i) => '$' + (i + 3)).join(',');
        const owned = await dbAll(
            `SELECT o.id FROM orders o
              WHERE o.id IN (${ph}) AND o.order_source = 'collaboration_event' AND ${PARTNER_MATCH}`,
            [partnerId, partner.name, ...ids]
        );
        const ownedSet = new Set(owned.map(r => Number(r.id)));
        const asing = ids.filter(id => !ownedSet.has(id));
        if (asing.length)
            return res.status(400).json({ error: `Order ${asing.join(', ')} bukan order Collaboration Event milik ${partner.name}.` });

        // Bentrok dengan nomor yang SUDAH tersimpan di partner ini.
        // Indeks unik di DB tidak cukup sendirian: indeks itu berkunci pada
        // partner_id, sedangkan order lama (dibuat sebelum kolom partner_id ada)
        // bisa punya partner_id NULL — dan di indeks unik, NULL tidak pernah
        // dianggap sama dengan NULL, jadi nomor kembar akan lolos begitu saja.
        // Pengecekan ini memakai PARTNER_MATCH yang juga membaca billing_to,
        // sehingga order lama ikut terjaga.
        const nomorBaru = cleaned.filter(c => c.receipt_no);
        if (nomorBaru.length) {
            const ph2 = nomorBaru.map((_, i) => '$' + (i + 3)).join(',');
            const idPh = cleaned.map((_, i) => '$' + (i + 3 + nomorBaru.length)).join(',');
            const bentrok = await dbAll(
                `SELECT o.id, o.order_code, o.receipt_no FROM orders o
                  WHERE ${PARTNER_MATCH}
                    AND o.order_status <> 'cancelled'
                    AND lower(btrim(COALESCE(o.receipt_no,''))) IN (${ph2})
                    AND o.id NOT IN (${idPh})`,
                [partnerId, partner.name,
                 ...nomorBaru.map(c => c.receipt_no.toLowerCase()),
                 ...cleaned.map(c => c.order_id)]
            );
            if (bentrok.length) {
                const d = bentrok[0];
                return res.status(409).json({
                    error: `Nomor kwitansi "${d.receipt_no}" sudah dipakai order ${d.order_code}. Satu lembar kwitansi hanya untuk satu order.`
                });
            }
        }

        // Voucher bentrok dengan order yang SUDAH tersimpan (di luar kiriman ini).
        const semuaVoucher = cleaned.flatMap(c => daftarVoucher(c.voucher_no));
        if (semuaVoucher.length) {
            const b = await cekVoucherBentrok(partnerId, partner.name, semuaVoucher, cleaned.map(c => c.order_id));
            if (b) return res.status(409).json({ error: `Voucher "${b.voucher}" sudah ditukar di order ${b.order_code}. Satu voucher hanya bisa ditukar sekali.` });
        }

        await withTransaction(async (client) => {
            for (const c of cleaned) {
                if (c.voucher_no === undefined) {
                    await client.query(
                        'UPDATE orders SET receipt_no = $1, updated_at = NOW() WHERE id = $2',
                        [c.receipt_no, c.order_id]
                    );
                } else {
                    await client.query(
                        'UPDATE orders SET receipt_no = $1, voucher_no = $2, updated_at = NOW() WHERE id = $3',
                        [c.receipt_no, c.voucher_no, c.order_id]
                    );
                }
            }
        });

        res.json({ message: `${cleaned.length} nomor kwitansi tersimpan`, saved: cleaned.length });
    } catch (err) {
        if (isReceiptConflict(err))
            return res.status(409).json({ error: 'Ada nomor kwitansi yang sudah dipakai order lain di partner ini. Periksa lagi nomornya — satu lembar kwitansi hanya untuk satu order.' });
        res.status(500).json({ error: err.message });
    }
});

// ─── TAGIHAN PARTNER — PENYUSUN TAGIHAN (Tahap B) ─────────────────────────────
// Aturan uang yang dikunci James (27 Agu 2026):
//   • ONGKIR TIDAK PERNAH ditagihkan — ditanggung Wearscrubs, digratiskan ke
//     pembeli di event. Karena itu net dihitung dari item, BUKAN dari
//     orders.total_amount (yang sudah memuat ongkir).
//   • Status pengerjaan barang tidak menentukan apa pun. Pembeli selalu bayar di
//     tempat, jadi uangnya sudah di partner berapa pun status ordernya.
//   • Hanya PEMBATALAN yang mengeluarkan order dari tagihan — tapi barisnya tetap
//     ditampilkan dengan nilai 0 supaya nomor kwitansi tidak terlihat lompat.
//   • Nomor kwitansi WAJIB ada. Tanpa itu partner tidak bisa mencocokkan.

// Urutan tampil = urutan lembar di buku kwitansi. Nomor bisa "00123" atau "B-9",
// jadi diurutkan secara alami: bagian angka dibandingkan sebagai angka supaya
// B-9 tetap di atas B-10, sisanya sebagai teks.
function receiptSortKey(no) {
    const v = String(no || '');
    const digits = v.replace(/\D+/g, '');
    return [v.replace(/\d+/g, ''), digits ? parseInt(digits, 10) : Number.MAX_SAFE_INTEGER, v];
}
function sortByReceipt(rows) {
    return rows.sort((a, b) => {
        const ka = receiptSortKey(a.receipt_no), kb = receiptSortKey(b.receipt_no);
        for (let i = 0; i < 3; i++) {
            if (ka[i] < kb[i]) return -1;
            if (ka[i] > kb[i]) return 1;
        }
        return 0;
    });
}

// ─── POTONGAN BERANTAI (cermin dari dashboard.html) ───────────────────────────
// Diskon Kasir disimpan sebagai SATU nominal + label yang menyebut tahapannya,
// mis. "Promo 10% + Consignment 30% (produk + bordir)". Backend perlu bisa
// membaca-balik label itu untuk fitur "centang Consignment" di penyusun tagihan.
//
// ⚠️ Rumusnya HARUS identik dengan `discAmountFor` di dashboard.html: tiap tahap
// dihitung dari SISA, bukan persennya dijumlah dulu. Kalau dua sisi ini melenceng,
// mencentang lalu membatalkan centang tidak akan mengembalikan angka semula.
// ═══════════════════════════════════════════════════════════════════════════
// PENAHANAN STOK — lihat catatan panjang di initDB (tabel stock_holds).
// ═══════════════════════════════════════════════════════════════════════════
//
// Durasinya BEDA PER KANAL, dan itu disengaja. Dari 6 bulan data nyata
// (dicek 28 Sep 2026): pembeli Website 90% lunas dalam 24 jam, pembeli
// WhatsApp 90% baru lunas dalam ~97 jam. Satu angka untuk semua berarti salah
// satu sisi selalu rugi: terlalu pendek, order WA kehilangan tahanannya sebelum
// pembeli sempat transfer; terlalu panjang, potongan terakhir terkunci berhari-
// hari gara-gara keranjang website yang ditinggal.
const HOLD_JAM_PER_SUMBER = { website: 24 };
const HOLD_JAM_DEFAULT = 72;      // whatsapp, event_offline, offline, collab
function holdJamUntuk(source) {
    return HOLD_JAM_PER_SUMBER[String(source || '')] ?? HOLD_JAM_DEFAULT;
}
const holdKey = (r) => `${r.product_id}|${r.size}|${r.color}|${r.variant_type || 'null'}`;

// Baris pesanan yang MENAHAN stok. Pre-Order tidak menahan (barangnya memang
// belum ada), begitu juga custom size / custom product (tidak punya baris
// inventory). Bonus IKUT menahan — barangnya tetap keluar dari rak meski gratis.
const holdBarisMenahan = (it) => !it.is_po && !it.is_custom_size && !it.is_custom_product;

// Berapa yang sedang ditahan per varian, untuk sekumpulan varian.
// `abaikanOrderId` dipakai saat menghitung ketersediaan UNTUK order itu sendiri
// (mis. layar edit) supaya tahanannya sendiri tidak terlihat seperti saingan.
async function tahananVarian(varian, abaikanOrderId = null) {
    const out = new Map();
    if (!varian.length) return out;
    const params = [new Date()];
    const ph = varian.map(v => {
        params.push(v.product_id, v.size, v.color, v.variant_type || 'null');
        const n = params.length;
        return `(product_id=$${n-3} AND size=$${n-2} AND color=$${n-1} AND variant_type=$${n})`;
    });
    let extra = '';
    if (abaikanOrderId != null) { params.push(abaikanOrderId); extra = ` AND order_id <> $${params.length}`; }
    // expires_at dibandingkan dengan waktu dari Node, bukan NOW(), supaya jalur
    // ini juga bisa diuji di pg-mem (yang tidak punya INTERVAL/NOW yang andal).
    const rows = await dbAll(
        `SELECT product_id, size, color, variant_type, SUM(quantity)::int AS held
           FROM stock_holds
          WHERE released_at IS NULL AND expires_at > $1${extra}
            AND (${ph.join(' OR ')})
          GROUP BY product_id, size, color, variant_type`, params);
    for (const r of rows) out.set(holdKey(r), Number(r.held || 0));
    return out;
}

// Pasang tahanan untuk sebuah order yang baru dibuat. Dipanggil DI DALAM
// transaksi pembuatan order. Order yang langsung lunas (total Rp 0) tidak
// menahan apa pun — stoknya sudah dipotong betulan di sana.
async function pasangTahanan(client, orderId, items, source, expiresOverride = null) {
    const jam = holdJamUntuk(source);
    const expires = expiresOverride || new Date(Date.now() + jam * 3600 * 1000);
    const per = new Map();
    for (const it of items) {
        if (!holdBarisMenahan(it)) continue;
        const k = holdKey(it);
        if (!per.has(k)) per.set(k, { product_id: it.product_id, size: it.size, color: it.color,
                                      variant_type: it.variant_type || 'null', quantity: 0 });
        per.get(k).quantity += Number(it.quantity || 0);
    }
    for (const v of per.values()) {
        if (v.quantity <= 0) continue;
        await client.query(
            `INSERT INTO stock_holds (order_id, product_id, size, color, variant_type, quantity, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [orderId, v.product_id, v.size, v.color, v.variant_type, v.quantity, expires]);
    }
    return expires;
}

// Ubah sekumpulan baris inventory menjadi KETERSEDIAAN. `stock` sengaja ditimpa
// dengan angka yang boleh dijual, karena semua pembacanya (katalog website,
// dropdown Kasir) memang menanyakan "berapa yang bisa saya pesan sekarang".
// Angka fisiknya tetap dikirim sebagai `stock_fisik` supaya layar admin bisa
// menjelaskan selisihnya, bukan menampilkan nol yang misterius.
//
// TIDAK dipakai di /api/inventory/all: itu layar KELOLA stok, yang harus
// menampilkan isi rak sebenarnya — di sana `held` hanya ditambahkan.
async function lampirkanKetersediaan(rows, abaikanOrderId = null) {
    if (!rows || !rows.length) return rows;
    const held = await tahananVarian(rows, abaikanOrderId);
    for (const r of rows) {
        const h = held.get(holdKey(r)) || 0;
        r.stock_fisik = Number(r.stock || 0);
        r.held = h;
        r.stock = Math.max(0, r.stock_fisik - h);
    }
    return rows;
}

// Lepaskan semua tahanan sebuah order. WAJIB dipanggil begitu ordernya tidak
// lagi "menunggu bayar": lunas (stok sudah dipotong betulan — kalau tahanannya
// tidak dilepas, barang yang sama terhitung dua kali) atau batal.
async function lepasTahanan(client, orderId, alasan) {
    const q = `UPDATE stock_holds SET released_at = $1, release_reason = $2
                WHERE order_id = $3 AND released_at IS NULL`;
    const params = [new Date(), String(alasan || '').slice(0, 60), orderId];
    if (client) return client.query(q, params);
    return dbRun(q, params);
}

// ── PRE-ORDER SEBAGIAN ───────────────────────────────────────────────────────
// Dulu baris Pre-Order selalu UTUH: pesan 8 padahal stok 2 → kedelapannya
// menunggu, dan 2 pcs yang ada di rak tidak dikunci untuk siapa pun. Dua
// akibatnya nyata: invoice tidak bisa menjawab pertanyaan paling wajar pembeli
// ("yang mana yang belum ada?"), dan 2 pcs itu bisa terjual ke orang lain
// sementara pesanan ini tetap menunggu stok penuh.
//
// Sekarang barisnya DIPECAH saat pesanan dibuat: sebanyak yang tersedia jadi
// baris biasa (ikut menahan stok), sisanya jadi baris Pre-Order. Angkanya
// membeku dengan sendirinya karena tersimpan sebagai qty baris — bukan dihitung
// ulang dari stok hari ini, yang sudah berbeda saat invoice dicetak ulang.
//
// Yang TIDAK dipecah: custom size & custom product (tidak punya baris stok) dan
// varian yang stoknya nol (tidak ada yang bisa dipisah). Baris TANPA bordir
// didahulukan mengambil stok supaya baris bordir sebisa mungkin tidak terbelah —
// membelahnya menambah satu baris lagi dengan label bordir yang sama di invoice.
// Aturan pendahuluan ini sengaja sama dengan `konversiKekuranganKePO`, yang
// melakukan pembelahan serupa saat konfirmasi bayar.
//
// Total qty, harga, dan COGS pesanan TIDAK berubah: COGS dibagi per unit dan
// sisanya ditinggal di baris pertama supaya penjumlahannya tetap persis.
// Mengembalikan jumlah baris yang disentuh.
// Baris yang boleh dibelah. `po_fulfilled` SENGAJA ikut dikecualikan: baris PO
// yang sudah terpenuhi stoknya SUDAH DIPOTONG dari inventory, jadi membelah atau
// melepas tandanya berarti menghitung barang yang sama dua kali.
const poBisaDipecah = (it) => it.is_po === true && !it.po_fulfilled
    && !it.is_custom_size && !it.is_custom_product && !it.is_test_returned && it.product_id;

// Jatah stok yang boleh dipakai untuk membelah, per varian:
// stok fisik − tahanan pesanan LAIN − yang sudah diklaim baris non-PO di pesanan
// ini (baris itu memang akan menahan). `abaikanOrderId` dipakai saat pesanannya
// sudah tersimpan: tahanan miliknya sendiri bukan saingan, karena sebentar lagi
// disusun ulang.
async function jatahPecahPo(baris, abaikanOrderId = null) {
    const jatah = new Map();
    const kandidat = baris.filter(poBisaDipecah);
    if (!kandidat.length) return jatah;

    const varian = [];
    const terlihat = new Set();
    for (const it of kandidat) {
        const k = holdKey(it);
        if (!terlihat.has(k)) { terlihat.add(k); varian.push(it); }
    }
    const tahanan = await tahananVarian(varian, abaikanOrderId);

    for (const v of varian) {
        const k = holdKey(v);
        const inv = await dbGet(
            'SELECT stock FROM inventory WHERE product_id = $1 AND size = $2 AND color = $3 AND variant_type = $4',
            [v.product_id, v.size, v.color, v.variant_type || 'null']);
        const diklaimBarisLain = baris
            .filter(it => !poBisaDipecah(it) && holdBarisMenahan(it) && holdKey(it) === k)
            .reduce((n, it) => n + Number(it.quantity || 0), 0);
        jatah.set(k, Math.max(0, (inv ? Number(inv.stock) : 0) - (tahanan.get(k) || 0) - diklaimBarisLain));
    }
    return jatah;
}

// Rencana pembelahan — murni, tanpa menyentuh apa pun. Mengembalikan
// [{ it, tetap, kurang }] hanya untuk baris yang benar-benar perlu dibelah.
//
// Baris TANPA bordir didahulukan mengambil stok supaya baris bordir sebisa
// mungkin tidak terbelah — membelahnya menambah satu baris lagi dengan label
// bordir yang sama di invoice. Aturan pendahuluan ini sengaja sama dengan
// `konversiKekuranganKePO`, yang membelah serupa saat konfirmasi bayar.
//
// Baris yang stoknya CUKUP tidak disentuh sama sekali: admin yang memasang tanda
// Pre-Order dan dia bisa punya alasan yang tidak diketahui sistem. Jatahnya tetap
// dianggap terpakai supaya baris lain pada varian yang sama tidak ikut
// mengakui stok itu.
function rencanaPecahPo(baris, jatah) {
    const rencana = [];
    const urut = baris.filter(poBisaDipecah).sort((a, b) =>
        ((a.bordir_nama || a.bordir_logo) ? 1 : 0) - ((b.bordir_nama || b.bordir_logo) ? 1 : 0));
    for (const it of urut) {
        const k = holdKey(it);
        const tersedia = jatah.get(k) || 0;
        const qty = Number(it.quantity || 0);
        if (tersedia <= 0 || qty <= 0) continue;
        if (tersedia >= qty) { jatah.set(k, tersedia - qty); continue; }
        rencana.push({ it, tetap: tersedia, kurang: qty - tersedia });
        jatah.set(k, 0);
    }
    return rencana;
}

// COGS dibagi per unit; sisa pembagian ditinggal di baris asal supaya
// penjumlahannya tetap persis sama seperti sebelum dibelah.
function belahCogs(it, kurang) {
    const qty = Number(it.quantity || 0) || 1;
    const perUnit = Math.round(Number(it.total_cogs || 0) / qty);
    const cogsPO = perUnit * kurang;
    return { cogsPO, cogsTetap: Number(it.total_cogs || 0) - cogsPO };
}

// ── (1) Saat pesanan DIBUAT ─────────────────────────────────────────────────
// Bekerja pada daftar objek yang belum tersimpan. Barisnya disisipkan tepat di
// bawah baris asalnya supaya urutan tampilannya tetap masuk akal.
async function pecahPreOrderSebagian(baris) {
    const jatah = await jatahPecahPo(baris);
    const rencana = rencanaPecahPo(baris, jatah);
    for (const { it, tetap, kurang } of rencana) {
        const { cogsPO, cogsTetap } = belahCogs(it, kurang);
        const barisPO = { ...it, quantity: kurang, total_cogs: cogsPO, is_po: true };
        it.quantity = tetap;
        it.total_cogs = cogsTetap;
        it.is_po = false;
        baris.splice(baris.indexOf(it) + 1, 0, barisPO);
    }
    return rencana.length;
}

// ── (2) Saat pesanan yang SUDAH TERSIMPAN diubah ────────────────────────────
// Dipakai sesudah Edit Item dan Tambah Item. Tanpa ini, mengganti produk dari
// detail pesanan menandai SELURUH baris jadi Pre-Order — dan saat konfirmasi
// bayar tidak ada yang dipotong sama sekali, karena baris PO hanya dipenuhi
// bila stoknya cukup untuk seluruh baris (kasus WS-WA-20261019-5442: stok 2,
// dipesan 8, nol terpotong).
//
// WAJIB dipanggil SEBELUM tahanan disusun ulang, supaya baris hasil belahan
// ikut terhitung. Hanya untuk pesanan yang belum dibayar — sesudah dibayar
// stoknya sudah berpindah dan pembelahan di sini akan menghitung ganda.
// Mengembalikan jumlah baris yang dibelah.
async function pecahPoSebagianTersimpan(client, orderId) {
    const baris = (await client.query('SELECT * FROM order_items WHERE order_id = $1 ORDER BY id', [orderId])).rows;
    const jatah = await jatahPecahPo(baris, orderId);
    const rencana = rencanaPecahPo(baris, jatah);
    for (const { it, tetap, kurang } of rencana) {
        const { cogsPO, cogsTetap } = belahCogs(it, kurang);
        await client.query(
            'UPDATE order_items SET quantity = $1, total_cogs = $2, is_po = FALSE, po_fulfilled = FALSE WHERE id = $3',
            [tetap, cogsTetap, it.id]);
        const salinan = { ...it, quantity: kurang, total_cogs: cogsPO, is_po: true, po_fulfilled: false };
        delete salinan.id;
        const kolom = Object.keys(salinan);
        await client.query(
            `INSERT INTO order_items (${kolom.join(', ')}) VALUES (${kolom.map((_, i) => '$' + (i + 1)).join(', ')})`,
            kolom.map(c => salinan[c]));
    }
    return rencana.length;
}

const DISC_CONSIGNMENT_PCT = 30;
// Tahap potongan = angka persen (10, 30) ATAU nominal { rp: 20000 } — Kasir
// (17 Sep) bisa memberi diskon pelanggan nominal, ditulis "Diskon Rp 20.000".
// Pemakai lama yang mencari persen tinggal `pcts.includes(30)`; tahap nominal
// tidak pernah sama dengan angka.
function discPctsDariLabel(label) {
    const inti = String(label || '').replace(/\s*\((?:produk|product)[^)]*\)\s*$/i, '').trim();
    if (!inti) return [];
    const out = [];
    for (const bagian of inti.split('+')) {
        const m = bagian.match(/(\d+(?:[.,]\d+)?)\s*%/);
        if (m) { out.push(parseFloat(m[1].replace(',', '.'))); continue; }
        const r = bagian.match(/Rp\s*([\d.]+)/i);
        if (r) { out.push({ rp: parseInt(r[1].replace(/\./g, '')) || 0 }); continue; }
        return null;                              // label tak terbaca → jangan tebak
    }
    return out;
}
function discNamaPct(pct) {
    if (pct && pct.rp) return 'Diskon Rp ' + Number(pct.rp).toLocaleString('id-ID');
    if (pct === DISC_CONSIGNMENT_PCT) return 'Consignment 30%';
    if (pct === 10) return 'Promo 10%';
    return 'Diskon ' + pct + '%';
}
function discLabelDariPcts(pcts, incBordir) {
    if (!pcts.length) return null;
    return pcts.map(discNamaPct).join(' + ') + (incBordir ? ' (produk + bordir)' : ' (produk saja)');
}
function hitungPotonganBerantai(base, pcts) {
    let sisa = base, total = 0;
    for (const pct of pcts) {
        const d = (pct && pct.rp) ? Math.min(sisa, pct.rp) : Math.round(sisa * pct / 100);
        total += d; sisa -= d;
    }
    return total;
}
// Apakah nominal potongan yang tersimpan memang hasil dari label-nya? Order yang
// pernah dikoreksi manual lewat SQL bisa saja tidak cocok — untuk yang begitu
// centang Consignment DIMATIKAN, karena menghitung ulang akan menimpa angka yang
// sengaja dibuat berbeda.
// Memecah SATU angka potongan order menjadi dua: diskon PELANGGAN (promo /
// diskon manual, harga yang benar-benar dibayar pembeli lebih rendah) dan
// CONSIGNMENT (komisi partner, uangnya memang bukan milik Wearscrubs sejak awal).
// Laporan penjualan perlu keduanya terpisah (permintaan James 18 Sep 2026).
// Tahapnya dihitung berurutan dari label (lihat hitungPotonganBerantai); tahap
// terakhir dipaksa = sisa supaya jumlahnya persis sama dengan yang tersimpan.
// Label tak terbaca -> seluruhnya dianggap diskon pelanggan (jangan menebak).
function pecahPotonganOrder(label, discount, gross, bordir) {
    const total = Number(discount || 0);
    if (total <= 0) return { customer: 0, consignment: 0 };
    const pcts = discPctsDariLabel(label);
    if (!pcts || !pcts.length) return { customer: total, consignment: 0 };
    const incBordir = !/\(\s*produk saja\s*\)/i.test(String(label || ''));
    let sisa = incBordir ? Number(gross || 0) : Number(gross || 0) - Number(bordir || 0);
    let customer = 0, consignment = 0, dipakai = 0;
    pcts.forEach((pct, i) => {
        const terakhir = i === pcts.length - 1;
        const d = terakhir ? total - dipakai
            : ((pct && pct.rp) ? Math.min(sisa, pct.rp) : Math.round(sisa * pct / 100));
        if (pct === DISC_CONSIGNMENT_PCT) consignment += d; else customer += d;
        dipakai += d; sisa -= d;
    });
    if (customer < 0 || consignment < 0) return { customer: total, consignment: 0 };
    return { customer, consignment };
}
// Ringkasan diskon pelanggan vs consignment untuk sekumpulan order dalam
// periode laporan. Bordir per order diambil dari order_items (tanpa sub-query
// berkorelasi supaya tetap bisa diuji di pg-mem).
async function ringkasPotongan(fromTs, toTs, source) {
    const orders = await dbAll(
        `SELECT o.id, o.order_source, o.discount_amount, o.discount_label,
                (o.total_amount - o.shipping_cost + o.discount_amount) AS gross
           FROM orders o
          WHERE o.payment_status='paid' AND o.order_status<>'cancelled'
            AND o.discount_amount > 0
            AND o.paid_at >= $1 AND o.paid_at <= $2
            AND ($3 = '' OR o.order_source = $3)`,
        [fromTs, toTs, source || '']);
    const out = { customer: 0, consignment: 0, per_source: {} , per_order: {} };
    if (!orders.length) return out;
    const ph = orders.map((_, i) => '$' + (i + 1)).join(',');
    const bordirRows = await dbAll(
        `SELECT order_id,
                SUM(((CASE WHEN bordir_nama THEN COALESCE(bordir_nama_price, 0) ELSE 0 END)
                   + (CASE WHEN bordir_logo THEN COALESCE(bordir_logo_price, 0) ELSE 0 END)) * quantity) AS bordir
           FROM order_items WHERE order_id IN (${ph}) GROUP BY order_id`,
        orders.map(o => o.id));
    const bordirMap = new Map(bordirRows.map(b => [Number(b.order_id), Number(b.bordir || 0)]));
    for (const o of orders) {
        const p = pecahPotonganOrder(o.discount_label, o.discount_amount, o.gross, bordirMap.get(Number(o.id)) || 0);
        out.customer += p.customer; out.consignment += p.consignment;
        out.per_order[o.id] = p;
        const ps = out.per_source[o.order_source] || (out.per_source[o.order_source] = { customer: 0, consignment: 0 });
        ps.customer += p.customer; ps.consignment += p.consignment;
    }
    return out;
}
function potonganCocokLabel(label, discount, gross, bordir) {
    // Potongan nol = TIDAK ADA potongan, apa pun bunyi labelnya. Jalur keranjang
    // Kasir ikut menuliskan "Diskon per produk" walau nominalnya nol, dan label
    // itu tidak memuat persen sama sekali. Tanpa pengecualian ini, order yang
    // justru paling butuh dicentang (lupa potongan) malah ikut terkunci.
    if (Number(discount || 0) === 0)
        return { pcts: [], incBordir: true, base: gross, cocok: true };
    const pcts = discPctsDariLabel(label);
    if (pcts === null) return { pcts: null, cocok: false, incBordir: true };
    const incBordir = !/\(\s*produk saja\s*\)/i.test(String(label || ''));
    const base = incBordir ? gross : gross - bordir;
    const harap = hitungPotonganBerantai(base, pcts);
    return { pcts, incBordir, base, cocok: harap === Number(discount || 0) };
}

// Ambil order kandidat + hitung uangnya. Dipakai bersama oleh layar penyusun
// (pratinjau) dan penerbitan (perhitungan final) — SATU sumber, supaya angka
// yang dilihat admin dan angka yang tersimpan mustahil berbeda.
async function fetchPartnerCandidates(partner, from, to) {
    const params = [partner.id, partner.name];
    let where = `o.order_source = 'collaboration_event' AND ${PARTNER_MATCH}`;
    if (from) { params.push(from + ' 00:00:00'); where += ` AND ${PARTNER_ORDER_DATE} >= $${params.length}`; }
    if (to)   { params.push(to + ' 23:59:59.999'); where += ` AND ${PARTNER_ORDER_DATE} <= $${params.length}`; }

    const rows = await dbAll(
        `SELECT o.id, o.order_code, o.customer_name, o.receipt_no, o.voucher_no, o.order_status,
                o.discount_amount, o.discount_label, o.shipping_cost, o.total_amount,
                ${PARTNER_ORDER_DATE} AS order_date,
                pinv.id AS billed_invoice_id, pinv.invoice_no AS billed_on, pinv.status AS billed_status
           FROM orders o
           LEFT JOIN partner_invoice_orders pio ON pio.order_id = o.id AND pio.is_active
           LEFT JOIN partner_invoices pinv ON pinv.id = pio.invoice_id
          WHERE ${where}`,
        params
    );
    if (!rows.length) return [];

    const ids = rows.map(r => Number(r.id));
    const ph = ids.map((_, i) => '$' + (i + 1)).join(',');
    const lines = await dbAll(
        `SELECT oi.order_id, oi.quantity, oi.price, oi.size, oi.color, oi.variant_type,
                oi.bordir_nama, oi.bordir_nama_price, oi.bordir_logo, oi.bordir_logo_price,
                COALESCE(oi.custom_product_name, pr.name) AS nama,
                COALESCE(pr.category, oi.custom_product_category) AS kategori
           FROM order_items oi
           LEFT JOIN products pr ON pr.id = oi.product_id
          WHERE oi.order_id IN (${ph})
            AND oi.is_bonus = FALSE AND oi.is_test_returned = FALSE
          ORDER BY oi.id ASC`,
        ids
    );
    const byOrder = new Map();
    for (const l of lines) {
        const k = Number(l.order_id);
        if (!byOrder.has(k)) byOrder.set(k, []);
        byOrder.get(k).push(l);
    }

    for (const r of rows) {
        const its = byOrder.get(Number(r.id)) || [];
        const cancelled = r.order_status === 'cancelled';
        const gross = its.reduce((sum, i) => sum + Number(i.price || 0) * Number(i.quantity || 0), 0);
        const disc  = Number(r.discount_amount || 0);
        // Harga item SUDAH termasuk bordir (server menyimpannya begitu sejak order
        // dibuat), jadi bordir memang sudah ikut tertagih. Yang selama ini hilang
        // adalah KETERANGANNYA: partner melihat "Minna panjang L" seharga 310.000
        // padahal produknya 290.000, tanpa penjelasan selisihnya. Rincian bordir
        // ikut disalin supaya lembar tagihan bisa menerangkan angkanya sendiri.
        r.items = its.map(i => {
            const bn = i.bordir_nama ? Number(i.bordir_nama_price || 0) : 0;
            const bl = i.bordir_logo ? Number(i.bordir_logo_price || 0) : 0;
            return {
                nama: i.nama, variant_type: i.variant_type, color: i.color, size: i.size,
                quantity: Number(i.quantity || 0), price: Number(i.price || 0), kategori: i.kategori,
                bordir_nama: !!i.bordir_nama, bordir_logo: !!i.bordir_logo,
                bordir_total: (bn + bl) * Number(i.quantity || 0),
            };
        });
        r.bordir_amount = r.items.reduce((sum, i) => sum + i.bordir_total, 0);
        r.qty = its.reduce((sum, i) => sum + Number(i.quantity || 0), 0);
        // Order batal tetap tampil, tapi nilainya nol — bukan dikeluarkan diam-diam.
        r.gross_amount = cancelled ? 0 : gross;
        r.discount_amount_calc = cancelled ? 0 : disc;
        // Ongkir sengaja TIDAK masuk hitungan sama sekali.
        r.net_amount = cancelled ? 0 : Math.max(0, gross - disc);
        r.is_cancelled = cancelled;
        // Status potongan Consignment — untuk centang di layar penyusun. Lupa
        // memasukkannya saat input di Kasir sudah terjadi berkali-kali dan selama
        // ini hanya bisa dibetulkan lewat SQL langsung.
        const cek = potonganCocokLabel(r.discount_label, disc, gross, r.bordir_amount || 0);
        r.consignment_applied = !!(cek.pcts && cek.pcts.includes(DISC_CONSIGNMENT_PCT));
        r.consignment_locked_reason =
            cancelled ? 'Order dibatalkan'
            : r.billed_on ? `Sudah masuk tagihan ${r.billed_on} — batalkan tagihannya dulu`
            : !cek.cocok ? 'Potongan order ini tidak cocok dengan labelnya (pernah dikoreksi manual)'
            : null;
        // Alasan sebuah order tidak bisa ikut ditagih. null = bisa ikut.
        r.blocked_reason =
            cancelled ? 'Order dibatalkan'
            : r.billed_on ? `Sudah masuk tagihan ${r.billed_on}`
            : (!(r.receipt_no && String(r.receipt_no).trim()) && !(r.voucher_no && String(r.voucher_no).trim())) ? 'Nomor kwitansi / voucher belum diisi'
            : null;
        r.billable = r.blocked_reason === null;
    }
    return sortByReceipt(rows);
}

function ringkasKandidat(rows) {
    const ikut = rows.filter(r => r.billable);
    return {
        order_count: ikut.length,
        item_count: ikut.reduce((s, r) => s + r.qty, 0),
        gross_total: ikut.reduce((s, r) => s + r.gross_amount, 0),
        discount_total: ikut.reduce((s, r) => s + r.discount_amount_calc, 0),
        total_due: ikut.reduce((s, r) => s + r.net_amount, 0),
        bordir_total: ikut.reduce((s, r) => s + (r.bordir_amount || 0), 0),
        blocked_count: rows.filter(r => !r.billable && !r.is_cancelled).length,
        cancelled_count: rows.filter(r => r.is_cancelled).length,
    };
}

// GET /api/admin/partner-billing/candidates?partner_id=&from=&to=
app.get('/api/admin/partner-billing/candidates', requireMenu('partner-billing'), async (req, res) => {
    try {
        const partnerId = parseInt(req.query.partner_id, 10);
        if (!Number.isInteger(partnerId)) return res.status(400).json({ error: 'partner_id wajib diisi' });
        const partner = await getPartnerOr404(partnerId, res);
        if (!partner) return;
        const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
        const rows = await fetchPartnerCandidates(
            partner, isDate(req.query.from) ? req.query.from : null, isDate(req.query.to) ? req.query.to : null);
        res.json({
            partner: { id: partner.id, name: partner.name, pic_name: partner.pic_name },
            summary: ringkasKandidat(rows),
            orders: rows,
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/admin/partner-billing/orders/:id/consignment   body: { apply: true|false }
//
// Membetulkan order collab yang LUPA diberi potongan Consignment saat input di
// Kasir. Sudah terjadi berkali-kali dan sebelumnya hanya bisa dibereskan lewat
// SQL langsung — sekarang tinggal dicentang di layar penyusun tagihan.
//
// Yang diperbaiki adalah ORDER-nya, bukan cuma lembar tagihan. Kalau hanya
// tagihannya yang dipotong, `orders.total_amount` tetap kelebihan dan laporan
// omzet ikut salah. Sekali dibetulkan di sini, invoice pelanggan, laporan, dan
// tagihan partner semuanya membaca angka yang sama.
//
// Bisa DIBATALKAN (apply=false) selama tagihannya belum terbit: potongan dihitung
// ulang dari label, bukan dari selisih yang disimpan, jadi mencentang lalu
// membatalkan centang mengembalikan angka semula persis.
app.put('/api/admin/partner-billing/orders/:id/consignment', requireMenu('partner-billing', 'edit'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.order_source !== 'collaboration_event')
            return res.status(400).json({ error: 'Potongan Consignment hanya untuk order Collaboration Event' });
        if (order.order_status === 'cancelled')
            return res.status(400).json({ error: 'Order sudah dibatalkan' });

        // Tagihan adalah snapshot terkunci. Kalau ordernya diubah setelah tagihan
        // terbit, angka yang sudah dikirim ke partner tidak ikut berubah dan
        // keduanya diam-diam berbeda.
        const aktif = await dbGet(
            `SELECT pinv.invoice_no FROM partner_invoice_orders pio
               JOIN partner_invoices pinv ON pinv.id = pio.invoice_id
              WHERE pio.order_id = $1 AND pio.is_active`, [order.id]);
        if (aktif) return res.status(409).json({
            error: `Order ini sudah masuk tagihan ${aktif.invoice_no}. Batalkan tagihan itu dulu kalau angkanya memang perlu dibetulkan.` });

        // Sumber kotor SAMA dengan penyusun tagihan: harga item (sudah termasuk
        // bordir), bonus & barang uji-coba yang dikembalikan tidak dihitung.
        const items = await dbAll(
            `SELECT quantity, price, bordir_nama, bordir_nama_price, bordir_logo, bordir_logo_price
               FROM order_items WHERE order_id = $1 AND is_bonus = FALSE AND is_test_returned = FALSE`,
            [order.id]);
        const gross = items.reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0);
        const bordir = items.reduce((s, i) => s +
            ((i.bordir_nama ? Number(i.bordir_nama_price || 0) : 0) +
             (i.bordir_logo ? Number(i.bordir_logo_price || 0) : 0)) * Number(i.quantity || 0), 0);
        if (gross <= 0) return res.status(400).json({ error: 'Order ini tidak punya nilai yang bisa dipotong' });

        const lama = Number(order.discount_amount || 0);
        const cek = potonganCocokLabel(order.discount_label, lama, gross, bordir);
        if (!cek.cocok) return res.status(409).json({
            error: 'Potongan order ini tidak cocok dengan labelnya (kemungkinan pernah dikoreksi manual). Betulkan lewat Edit Pesanan, jangan lewat centang ini.' });

        const apply = req.body.apply === true || req.body.apply === 'true';
        const sudah = cek.pcts.includes(DISC_CONSIGNMENT_PCT);
        if (apply && sudah)  return res.status(409).json({ error: 'Order ini sudah punya potongan Consignment' });
        if (!apply && !sudah) return res.status(409).json({ error: 'Order ini memang belum punya potongan Consignment' });

        // Consignment selalu jadi tahap TERAKHIR: promo pelanggan lebih dulu,
        // komisi partner dihitung dari harga yang benar-benar dibayar pembeli.
        const pctsBaru = apply
            ? [...cek.pcts, DISC_CONSIGNMENT_PCT]
            : cek.pcts.filter(p => p !== DISC_CONSIGNMENT_PCT);
        const baru = hitungPotonganBerantai(cek.base, pctsBaru);
        const labelBaru = discLabelDariPcts(pctsBaru, cek.incBordir);
        const totalBaru = Number(order.total_amount || 0) - (baru - lama);
        if (totalBaru < 0) return res.status(400).json({ error: 'Potongan melebihi total order' });

        const actor = req.user?.username || 'admin';
        const catatan = apply
            ? `Potongan Consignment 30% ditambahkan lewat penyusun tagihan. Potongan ${lama} -> ${baru}, total ${order.total_amount} -> ${totalBaru}.`
            : `Potongan Consignment 30% dibatalkan lewat penyusun tagihan. Potongan ${lama} -> ${baru}, total ${order.total_amount} -> ${totalBaru}.`;
        await withTransaction(async (client) => {
            await client.query(
                `UPDATE orders SET discount_amount = $1, discount_label = $2, total_amount = $3,
                                   updated_at = NOW() WHERE id = $4`,
                [baru, labelBaru, totalBaru, order.id]);
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by)
                 VALUES ($1,'edit',NULL,$2,$3)`, [order.id, catatan, actor]);
        });

        res.json({
            message: apply ? 'Potongan Consignment ditambahkan' : 'Potongan Consignment dibatalkan',
            discount_amount: baru, discount_label: labelBaru, total_amount: totalBaru,
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Nomor tagihan: WS-TP-YYYYMMDD-NNNN, urut per hari. Dirakit di dalam transaksi
// dan dilindungi UNIQUE(invoice_no) — kalau dua admin menerbitkan bersamaan,
// yang kalah mengulang sekali, bukan menimpa nomor yang sama.
async function nextInvoiceNo(client) {
    const d = new Date();
    const tgl = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const prefix = `WS-TP-${tgl}-`;
    const r = await client.query(
        `SELECT COUNT(*)::int AS n FROM partner_invoices WHERE invoice_no LIKE $1`, [prefix + '%']);
    return prefix + String(r.rows[0].n + 1).padStart(4, '0');
}

// POST /api/admin/partner-billing/invoices — terbitkan tagihan.
// Body: { partner_id, from, to, order_ids: [], notes }
//
// SEMUA ANGKA DIHITUNG ULANG DI SERVER dari database. Klien hanya mengirim
// daftar nomor order; nilai apa pun yang dikirim browser diabaikan — kalau
// tidak, siapa pun yang bisa membuka dashboard bisa menerbitkan tagihan
// dengan angka karangan.
app.post('/api/admin/partner-billing/invoices', requireMenu('partner-billing', 'edit'), async (req, res) => {
    try {
        const partnerId = parseInt(req.body.partner_id, 10);
        if (!Number.isInteger(partnerId)) return res.status(400).json({ error: 'partner_id wajib diisi' });
        const partner = await getPartnerOr404(partnerId, res);
        if (!partner) return;

        const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
        const from = isDate(req.body.from) ? req.body.from : null;
        const to   = isDate(req.body.to)   ? req.body.to   : null;

        const pilihan = Array.isArray(req.body.order_ids) ? req.body.order_ids.map(Number) : null;
        if (!pilihan || pilihan.length === 0)
            return res.status(400).json({ error: 'Pilih minimal 1 order untuk ditagih' });

        const kandidat = await fetchPartnerCandidates(partner, from, to);
        const byId = new Map(kandidat.map(r => [Number(r.id), r]));

        // Tiap order yang dipilih diperiksa ulang di sini, bukan dipercaya dari
        // layar. Satu order bermasalah membatalkan seluruh penerbitan — tagihan
        // separuh jadi lebih buruk daripada tidak ada tagihan sama sekali.
        const dipilih = [];
        for (const oid of pilihan) {
            const r = byId.get(oid);
            if (!r) return res.status(400).json({ error: `Order ${oid} bukan order Collaboration Event milik ${partner.name} pada rentang tanggal ini.` });
            if (!r.billable) return res.status(400).json({ error: `${r.order_code}: ${r.blocked_reason}.` });
            dipilih.push(r);
        }

        // Order batal TIDAK masuk tagihan sama sekali (keputusan James 27 Agu 2026,
        // merevisi rancangan awal yang menampilkannya bernilai 0). Alasannya:
        // lembar tagihan adalah dokumen penagihan, bukan rekap event — baris
        // bernilai nol hanya menambah pertanyaan. Order batal tetap terlihat di
        // layar penyusun beserta alasannya, jadi tidak ada yang hilang diam-diam.

        const ringkas = {
            order_count: dipilih.length,
            item_count: dipilih.reduce((s, r) => s + r.qty, 0),
            gross_total: dipilih.reduce((s, r) => s + r.gross_amount, 0),
            discount_total: dipilih.reduce((s, r) => s + r.discount_amount_calc, 0),
            total_due: dipilih.reduce((s, r) => s + r.net_amount, 0),
            bordir_total: dipilih.reduce((s, r) => s + (r.bordir_amount || 0), 0),
        };
        if (ringkas.total_due <= 0)
            return res.status(400).json({ error: 'Total tagihan Rp 0 — tidak ada yang perlu ditagihkan.' });

        const notes = String(req.body.notes || '').trim().slice(0, 1000);
        const actor = req.user?.username || 'admin';

        const hasil = await withTransaction(async (client) => {
            const invoiceNo = await nextInvoiceNo(client);
            const inv = await client.query(
                `INSERT INTO partner_invoices
                   (invoice_no, partner_id, partner_name_snapshot, period_start, period_end, status,
                    gross_total, discount_total, total_due, order_count, item_count, notes,
                    issued_at, created_by)
                 VALUES ($1,$2,$3,$4,$5,'issued',$6,$7,$8,$9,$10,$11,NOW(),$12) RETURNING id, invoice_no`,
                [invoiceNo, partner.id, partner.name, from, to,
                 ringkas.gross_total, ringkas.discount_total, ringkas.total_due,
                 ringkas.order_count, ringkas.item_count, notes, actor]
            );
            const invoiceId = inv.rows[0].id;

            for (const r of dipilih) {
                await client.query(
                    `INSERT INTO partner_invoice_orders
                       (invoice_id, order_id, receipt_no, order_code, order_date, customer_name,
                        items_json, gross_amount, discount_amount, net_amount, discount_label,
                        is_cancelled, is_active, voucher_no)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,TRUE,$13)`,
                    [invoiceId, r.id, r.receipt_no, r.order_code, r.order_date, r.customer_name,
                     JSON.stringify(r.items || []), r.gross_amount, r.discount_amount_calc,
                     r.net_amount, r.discount_label || null, r.is_cancelled, r.voucher_no || null]
                );
            }
            return inv.rows[0];
        });

        res.json({ message: `Tagihan ${hasil.invoice_no} diterbitkan`, invoice_id: hasil.id, invoice_no: hasil.invoice_no, ...ringkas });
    } catch (err) {
        // Indeks uniq_active_order_per_invoice — order sudah masuk tagihan aktif
        // lain (mis. admin lain menerbitkan duluan beberapa detik sebelumnya).
        if (err && err.code === '23505' && String(err.constraint || '').includes('uniq_active_order_per_invoice'))
            return res.status(409).json({ error: 'Ada order yang barusan masuk tagihan lain. Muat ulang daftarnya, lalu terbitkan lagi.' });
        res.status(500).json({ error: err.message });
    }
});

// GET /api/admin/partner-billing/invoices?partner_id=
app.get('/api/admin/partner-billing/invoices', requireMenu('partner-billing'), async (req, res) => {
    try {
        const params = [];
        let where = '1=1';
        const partnerId = parseInt(req.query.partner_id, 10);
        if (Number.isInteger(partnerId)) { params.push(partnerId); where += ` AND pi.partner_id = $${params.length}`; }
        const rows = await dbAll(
            `SELECT pi.*, ep.name AS partner_name_now
               FROM partner_invoices pi
               LEFT JOIN event_partners ep ON ep.id = pi.partner_id
              WHERE ${where}
              ORDER BY pi.created_at DESC
              LIMIT 200`, params);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/partner-billing/invoices/:id — isi tagihan (salinan beku).
app.get('/api/admin/partner-billing/invoices/:id', requireMenu('partner-billing'), async (req, res) => {
    try {
        const inv = await dbGet('SELECT * FROM partner_invoices WHERE id = $1', [req.params.id]);
        if (!inv) return res.status(404).json({ error: 'Tagihan tidak ditemukan' });
        const rows = await dbAll(
            `SELECT * FROM partner_invoice_orders WHERE invoice_id = $1`, [inv.id]);
        for (const r of rows) { try { r.items = JSON.parse(r.items_json || '[]'); } catch { r.items = []; } }
        inv.orders = sortByReceipt(rows);
        // Nilai bordir DITURUNKAN dari salinan beku, bukan disimpan sebagai kolom
        // sendiri. Dengan begitu angkanya mustahil melenceng dari rincian yang
        // tercetak di lembar tagihan — keduanya membaca sumber yang sama.
        inv.bordir_total = rows.reduce((s, r) =>
            s + (r.items || []).reduce((x, i) => x + Number(i.bordir_total || 0), 0), 0);
        const partner = await dbGet('SELECT * FROM event_partners WHERE id = $1', [inv.partner_id]);
        inv.partner = partner || null;
        // Bukti transfer ada di bucket PRIVAT — kirim sebagai signed URL berumur
        // pendek, jangan path mentah (tidak bisa dibuka) apalagi URL publik.
        inv.paid_proof_url = await signedMediaUrl(inv.paid_proof_url);
        res.json(inv);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── TAGIHAN PARTNER — PELUNASAN (Tahap D) ────────────────────────────────────

// Tempel satu baris ke catatan tagihan. Dirakit di JS, bukan lewat
// COALESCE/NULLIF bertingkat di SQL: hasilnya sama, jauh lebih terbaca, dan
// query yang polos begini bisa diuji otomatis.
function appendInvoiceNote(notesLama, baris) {
    const dasar = String(notesLama || '').trim();
    if (!baris) return dasar;
    return dasar ? dasar + '\n' + baris : baris;
}

// PUT /api/admin/partner-billing/invoices/:id/paid  (multipart: proof, opsional)
// Menandai tagihan lunas saat uang partner benar-benar masuk. Ini yang mengubah
// piutang jadi selesai — BUKAN payment_status ordernya, yang sejak awal sudah
// 'paid' (artinya pembeli sudah bayar ke partner, bukan ke Wearscrubs).
app.put('/api/admin/partner-billing/invoices/:id/paid', requireMenu('partner-billing', 'edit'), upload.single('proof'), async (req, res) => {
    try {
        const inv = await dbGet('SELECT * FROM partner_invoices WHERE id = $1', [req.params.id]);
        if (!inv) return res.status(404).json({ error: 'Tagihan tidak ditemukan' });
        if (inv.status === 'paid')  return res.status(400).json({ error: 'Tagihan ini sudah ditandai lunas' });
        if (inv.status === 'void')  return res.status(400).json({ error: 'Tagihan sudah dibatalkan — tidak bisa ditandai lunas' });
        if (inv.status !== 'issued') return res.status(400).json({ error: 'Hanya tagihan yang sudah terbit yang bisa ditandai lunas' });

        // Tanggal bayar boleh diisi mundur — uang sering masuk beberapa hari
        // sebelum admin sempat mencatatnya, dan umur piutang dihitung dari sini.
        // Tanggal di MASA DEPAN ditolak: itu selalu salah ketik, dan akan membuat
        // laporan piutang menunjukkan pelunasan yang belum terjadi.
        const raw = String((req.body && req.body.paid_at) || '').trim();
        let paidAt = null;
        if (raw) {
            if (!/^\d{4}-\d{2}-\d{2}$/.test(raw))
                return res.status(400).json({ error: 'Format tanggal bayar tidak valid' });
            const d = new Date(raw + 'T00:00:00');
            if (isNaN(d.getTime())) return res.status(400).json({ error: 'Tanggal bayar tidak valid' });
            const besok = new Date(); besok.setHours(23, 59, 59, 999);
            if (d.getTime() > besok.getTime())
                return res.status(400).json({ error: 'Tanggal bayar tidak boleh di masa depan' });
            paidAt = raw;
        }

        // Bukti transfer OPSIONAL — sama seperti bukti bayar order: kadang uang
        // masuk lewat cara yang tidak menghasilkan bukti gambar. Catatannya tetap
        // tersimpan. Masuk bucket PRIVAT, dibaca lewat signed URL berumur pendek.
        const proofUrl = req.file
            ? await uploadToSupabase(req.file.buffer, req.file.originalname, 'refunds', { optimize: true })
            : null;
        const catatan = String((req.body && req.body.note) || '').trim().slice(0, 500);

        const notesBaru = appendInvoiceNote(inv.notes, catatan ? '[Pelunasan] ' + catatan : '');
        await dbRun(
            `UPDATE partner_invoices
                SET status = 'paid',
                    paid_at = COALESCE($1::timestamptz, NOW()),
                    paid_proof_url = $2,
                    notes = $3,
                    updated_at = NOW()
              WHERE id = $4`,
            [paidAt, proofUrl, notesBaru, inv.id]
        );
        res.json({ message: `Tagihan ${inv.invoice_no} ditandai LUNAS`, proof_url: await signedMediaUrl(proofUrl) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/admin/partner-billing/invoices/:id/unpaid — batalkan penandaan lunas.
// Tanpa ini, salah klik "Tandai Lunas" jadi jalan buntu: tagihan lunas tidak bisa
// dibatalkan (void ditolak untuk status paid) dan tidak bisa dikoreksi. Wajib
// pakai alasan supaya jejaknya terbaca.
app.put('/api/admin/partner-billing/invoices/:id/unpaid', requireMenu('partner-billing', 'edit'), async (req, res) => {
    try {
        const inv = await dbGet('SELECT * FROM partner_invoices WHERE id = $1', [req.params.id]);
        if (!inv) return res.status(404).json({ error: 'Tagihan tidak ditemukan' });
        if (inv.status !== 'paid') return res.status(400).json({ error: 'Tagihan ini tidak berstatus lunas' });
        const alasan = String((req.body && req.body.reason) || '').trim().slice(0, 500);
        if (!alasan) return res.status(400).json({ error: 'Isi alasan pembatalan status lunas' });
        const actor = req.user?.username || 'admin';
        const notesBaru = appendInvoiceNote(inv.notes, `[Status lunas dibatalkan oleh ${actor}] ${alasan}`);
        await dbRun(
            `UPDATE partner_invoices
                SET status = 'issued', paid_at = NULL, paid_proof_url = NULL,
                    notes = $1, updated_at = NOW()
              WHERE id = $2`,
            [notesBaru, inv.id]
        );
        res.json({ message: `Status lunas ${inv.invoice_no} dibatalkan — kembali ke Terbit` });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/partner-billing/outstanding — rekap piutang berjalan.
// Yang dijawab: berapa uang partner yang belum masuk, dan sudah berapa lama.
app.get('/api/admin/partner-billing/outstanding', requireMenu('partner-billing'), async (req, res) => {
    try {
        const rows = await dbAll(
            `SELECT pi.id, pi.invoice_no, pi.partner_id, pi.partner_name_snapshot, pi.total_due,
                    pi.issued_at, pi.status
               FROM partner_invoices pi
              WHERE pi.status = 'issued'
              ORDER BY pi.issued_at ASC`);
        // Umur dihitung di JS, bukan lewat DATE_PART di SQL — hasilnya sama dan
        // query polos begini bisa diuji otomatis (pelajaran yang sama dengan
        // string_agg di endpoint kandidat).
        const HARI = 24 * 60 * 60 * 1000;
        const sekarang = Date.now();
        for (const r of rows) {
            const t = r.issued_at ? new Date(r.issued_at).getTime() : sekarang;
            r.umur_hari = Math.max(0, Math.floor((sekarang - t) / HARI));
        }
        const total = rows.reduce((s, r) => s + Number(r.total_due || 0), 0);
        res.json({
            count: rows.length,
            total_outstanding: total,
            // Umur tagihan tertua = angka yang paling cepat memberi tahu ada yang
            // tertinggal. Nol tagihan → null, bukan 0, supaya tidak terbaca
            // "baru saja terbit".
            oldest_days: rows.length ? Math.max(...rows.map(r => Number(r.umur_hari || 0))) : null,
            invoices: rows,
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/admin/partner-billing/invoices/:id/void — batalkan tagihan.
// TIDAK menghapus: nomornya tetap tercatat supaya jejaknya terbaca. Baris isinya
// di-nonaktifkan sehingga ordernya bebas masuk tagihan baru.
app.put('/api/admin/partner-billing/invoices/:id/void', requireMenu('partner-billing', 'edit'), async (req, res) => {
    try {
        const inv = await dbGet('SELECT * FROM partner_invoices WHERE id = $1', [req.params.id]);
        if (!inv) return res.status(404).json({ error: 'Tagihan tidak ditemukan' });
        if (inv.status === 'void') return res.status(400).json({ error: 'Tagihan ini sudah dibatalkan' });
        if (inv.status === 'paid') return res.status(400).json({ error: 'Tagihan sudah lunas — tidak bisa dibatalkan. Kalau memang salah, catat penyesuaiannya di luar sistem.' });
        const alasan = String(req.body.reason || '').trim().slice(0, 500);
        if (!alasan) return res.status(400).json({ error: 'Isi alasan pembatalan' });

        await withTransaction(async (client) => {
            await client.query(
                `UPDATE partner_invoices SET status = 'void', void_reason = $1, voided_at = NOW(), updated_at = NOW() WHERE id = $2`,
                [alasan, inv.id]);
            // is_active = FALSE melepas indeks unik → ordernya bisa ditagih ulang.
            await client.query(
                `UPDATE partner_invoice_orders SET is_active = FALSE WHERE invoice_id = $1`, [inv.id]);
        });
        res.json({ message: `Tagihan ${inv.invoice_no} dibatalkan — ordernya bisa ditagih ulang` });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── PARTNER COLLABORATION EVENT ──────────────────────────────────────────────
// Daftar PT/instansi yang sedang kerja sama. Dipakai di Kasir: saat sumber order
// = Collaboration Event, admin cukup mengetik sebagian nama PT dan memilih dari
// daftar — nama panjang tidak perlu diketik ulang tiap order, dan penulisannya
// jadi konsisten (`orders.billing_to` selama ini teks bebas, gampang beda-beda
// ejaan sehingga rekap per partner jadi berantakan).
// Dinonaktifkan, bukan dihapus: order lama tetap menyimpan namanya sebagai teks,
// dan riwayat kerja sama yang sudah selesai masih perlu terbaca.

// GET /api/admin/partners?q=&all=1 — daftar partner. Dibaca dari Kasir, jadi izinnya
// menu manual-order (admin otomatis punya semua menu).
app.get('/api/admin/partners', requireMenu(['manual-order', 'partner-billing']), async (req, res) => {
    try {
        const q = String(req.query.q || '').trim();
        const includeInactive = req.query.all === '1';
        const params = [];
        const where = [];
        if (!includeInactive) where.push('is_active = TRUE');
        if (q) {
            params.push(`%${q.replace(/[%_]/g, m => '\\' + m)}%`);
            where.push(`(name ILIKE $${params.length} OR COALESCE(pic_name,'') ILIKE $${params.length})`);
        }
        const rows = await dbAll(
            `SELECT id, name, pic_name, phone, address, city, note, is_active
               FROM event_partners
              ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
              ORDER BY is_active DESC, name ASC
              LIMIT 100`,
            params
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

function _partnerBody(req) {
    const clean = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
    return {
        name: clean(req.body.name, 160),
        pic_name: clean(req.body.pic_name, 120) || null,
        phone: clean(req.body.phone, 40) || null,
        address: clean(req.body.address, 500) || null,
        city: clean(req.body.city, 120) || null,
        note: clean(req.body.note, 500) || null
    };
}

// POST /api/admin/partners — tambah partner (admin-only).
app.post('/api/admin/partners', requireAuth(['admin']), upload.none(), async (req, res) => {
    try {
        const p = _partnerBody(req);
        if (!p.name) return res.status(400).json({ error: 'Nama partner wajib diisi' });
        // Cegah kembar karena beda huruf besar/kecil — inti masalah yang mau dibereskan.
        const dup = await dbGet('SELECT id FROM event_partners WHERE lower(name) = lower($1)', [p.name]);
        if (dup) return res.status(409).json({ error: `Partner "${p.name}" sudah ada di daftar.` });
        const r = await dbRun(
            `INSERT INTO event_partners (name, pic_name, phone, address, city, note)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
            [p.name, p.pic_name, p.phone, p.address, p.city, p.note]
        );
        res.json({ message: `Partner "${p.name}" ditambahkan`, id: r.rows[0].id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/admin/partners/:id — ubah data / aktif-nonaktif (admin-only).
app.put('/api/admin/partners/:id', requireAuth(['admin']), upload.none(), async (req, res) => {
    try {
        const cur = await dbGet('SELECT * FROM event_partners WHERE id = $1', [req.params.id]);
        if (!cur) return res.status(404).json({ error: 'Partner tidak ditemukan' });
        const p = _partnerBody(req);
        if (!p.name) return res.status(400).json({ error: 'Nama partner wajib diisi' });
        const dup = await dbGet('SELECT id FROM event_partners WHERE lower(name) = lower($1) AND id <> $2', [p.name, cur.id]);
        if (dup) return res.status(409).json({ error: `Nama "${p.name}" sudah dipakai partner lain.` });
        const isActive = req.body.is_active === undefined
            ? cur.is_active
            : (req.body.is_active === 'true' || req.body.is_active === true);
        await dbRun(
            `UPDATE event_partners SET name=$1, pic_name=$2, phone=$3, address=$4, city=$5, note=$6,
                                       is_active=$7, updated_at=NOW() WHERE id=$8`,
            [p.name, p.pic_name, p.phone, p.address, p.city, p.note, isActive, cur.id]
        );
        res.json({ message: 'Partner diperbarui' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/admin/partners/:id — nonaktifkan (bukan hapus permanen).
// Order lama menyimpan nama partner sebagai teks di billing_to, jadi riwayatnya
// tetap utuh; yang hilang cuma dari daftar pilihan Kasir.
app.delete('/api/admin/partners/:id', requireAuth(['admin']), async (req, res) => {
    try {
        const cur = await dbGet('SELECT * FROM event_partners WHERE id = $1', [req.params.id]);
        if (!cur) return res.status(404).json({ error: 'Partner tidak ditemukan' });
        await dbRun('UPDATE event_partners SET is_active = FALSE, updated_at = NOW() WHERE id = $1', [cur.id]);
        const dipakai = await dbGet(
            `SELECT COUNT(*)::int AS n FROM orders WHERE lower(COALESCE(billing_to,'')) = lower($1)`, [cur.name]);
        res.json({
            message: `Partner "${cur.name}" dinonaktifkan`,
            orders_terkait: dipakai.n
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── ADMIN: DATA CLIENT (customer akun website) ────────────────────────────────
// Read-only. Menu `customers` sengaja TIDAK masuk EDITABLE_MENUS — admin cuma
// melihat, tidak mengubah data akun customer dari dashboard (ganti nomor HP =
// harus relink order, lihat memory customer_accounts; itu urusan fase 2).

// GET /api/admin/customers?search=  → daftar + ringkasan order per customer.
// Dibatasi 500 baris (basis customer masih kecil; kalau tumbuh, tambah paginasi).
app.get('/api/admin/customers', requireMenu('customers'), async (req, res) => {
    try {
        const q = String(req.query.search || '').trim();
        const like = `%${q}%`;
        const rows = await dbAll(
            `SELECT c.id, c.full_name, c.phone, c.email, c.created_at,
                    COUNT(o.id) FILTER (WHERE o.order_status <> 'cancelled')                          AS orders_count,
                    COUNT(o.id) FILTER (WHERE o.payment_status <> 'paid' AND o.order_status <> 'cancelled') AS unpaid_count,
                    COALESCE(SUM(o.total_amount) FILTER (
                        WHERE o.payment_status = 'paid' AND o.order_status <> 'cancelled'), 0)        AS total_spent,
                    MAX(o.created_at) FILTER (WHERE o.order_status <> 'cancelled')                    AS last_order_at,
                    (SELECT COUNT(*) FROM customer_addresses a WHERE a.customer_id = c.id)            AS addresses_count
             FROM customers c
             LEFT JOIN orders o ON o.customer_id = c.id
             WHERE $1 = '' OR c.full_name ILIKE $2 OR c.phone ILIKE $2 OR COALESCE(c.email,'') ILIKE $2
             GROUP BY c.id
             ORDER BY c.created_at DESC
             LIMIT 500`,
            [q, like]
        );
        // Statistik dihitung di SERVER atas SELURUH customer — jangan diturunkan
        // dari `rows`. `rows` terbatas 500 baris dan menyusut saat admin mencari,
        // jadi kalau statistik ikut dihitung dari situ, angkanya diam-diam berubah
        // arti begitu kolom pencarian diisi (tiga kartu berdampingan tapi
        // cakupannya beda). Ini pernah bikin bingung → dipindah ke sini.
        const stats = await dbGet(
            `SELECT
                (SELECT COUNT(*)::int FROM customers) AS total,
                (SELECT COUNT(*)::int FROM customers
                  WHERE created_at >= NOW() - INTERVAL '30 days') AS new_30d,
                (SELECT COALESCE(SUM(o.total_amount), 0)::bigint FROM orders o
                  WHERE o.customer_id IS NOT NULL
                    AND o.payment_status = 'paid'
                    AND o.order_status <> 'cancelled') AS total_spent`
        );
        res.json({
            customers: rows, shown: rows.length, search: q,
            total: Number(stats?.total || 0),          // dipertahankan utk kompat
            stats: {
                total:       Number(stats?.total || 0),
                new_30d:     Number(stats?.new_30d || 0),
                total_spent: Number(stats?.total_spent || 0),
            },
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/admin/customers/:id → profil + alamat + riwayat order (+ order tamu
// ber-HP sama yang BELUM tertaut). Yang terakhir penting: auto-link hanya jalan
// sekali saat registrasi, jadi order yang dibuat admin lewat Kasir/WA SESUDAH
// itu tidak otomatis masuk ke akun customer.
app.get('/api/admin/customers/:id', requireMenu('customers'), async (req, res) => {
    try {
        const c = await dbGet(
            'SELECT id, full_name, phone, email, created_at, updated_at FROM customers WHERE id = $1',
            [req.params.id]
        );
        if (!c) return res.status(404).json({ error: 'Customer tidak ditemukan' });

        const addresses = await dbAll(
            `SELECT id, label, recipient_name, phone, address, city, is_default, created_at
             FROM customer_addresses WHERE customer_id = $1
             ORDER BY is_default DESC, id ASC`, [c.id]);

        const orderCols = `id, order_code, created_at, invoice_date, order_status, payment_status,
                           total_amount, dp_amount, dp_settled_at, shipping_courier, shipping_city,
                           tracking_number, order_source`;
        const orders = await dbAll(
            `SELECT ${orderCols} FROM orders WHERE customer_id = $1 ORDER BY created_at DESC`, [c.id]);

        const nsn = normPhone(c.phone).replace(/^0/, '');
        const unlinkedOrders = await dbAll(
            `SELECT ${orderCols}, customer_name FROM orders
             WHERE customer_id IS NULL
               AND regexp_replace(customer_phone, '\\D', '', 'g') IN ($1, $2, $3)
             ORDER BY created_at DESC`,
            ['0' + nsn, '62' + nsn, nsn]);

        res.json({ customer: c, addresses, orders, unlinked_orders: unlinkedOrders });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── USER MANAGEMENT ───────────────────────────────────────────────────────────

// GET /api/admin/users
app.get('/api/admin/users', requireAuth(['admin']), async (req, res) => {
    try {
        const users = await dbAll('SELECT id, username, role, allowed_menus, is_active, created_at FROM users ORDER BY id ASC');
        res.json(users.map(u => ({ ...u, allowed_menus: u.allowed_menus ? JSON.parse(u.allowed_menus) : null })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/admin/users
app.post('/api/admin/users', requireAuth(['admin']), async (req, res) => {
    try {
        const { username, password, role, allowed_menus } = req.body;
        if (!username || !password || !role) return res.status(400).json({ error: 'Semua field wajib diisi.' });
        if (!['admin', 'staff'].includes(role)) return res.status(400).json({ error: 'Role tidak valid (admin / staff).' });
        if (password.length < 8) return res.status(400).json({ error: 'Password minimal 8 karakter.' });

        const hash = await bcrypt.hash(password, 10);
        // admin = full (allowed_menus null). staff = explicit per-menu map.
        const allowedMenusStr = role === 'admin' ? null : JSON.stringify(sanitizePermsInput(allowed_menus));

        const result = await dbRun(
            'INSERT INTO users (username, password_hash, role, allowed_menus) VALUES ($1, $2, $3, $4) RETURNING id',
            [username.trim(), hash, role, allowedMenusStr]
        );
        const newId = result.rows[0].id;
        res.json({ id: newId, username, role, allowed_menus: allowedMenusStr ? JSON.parse(allowedMenusStr) : null });
    } catch (err) {
        if (err.message.includes('unique') || err.message.includes('UNIQUE'))
            return res.status(409).json({ error: 'Username sudah digunakan.' });
        res.status(500).json({ error: err.message });
    }
});

// PATCH /api/admin/users/:id
app.patch('/api/admin/users/:id', requireAuth(['admin']), async (req, res) => {
    try {
        const { id } = req.params;
        const { role, password, is_active, allowed_menus } = req.body;

        // Anti-lockout: jangan sampai sistem kehilangan admin aktif terakhir.
        const target = await dbGet('SELECT role FROM users WHERE id = $1', [id]);
        if (!target) return res.status(404).json({ error: 'User tidak ditemukan.' });
        const adminCount = (await dbGet("SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND is_active = 1")).n;
        const demotingLastAdmin = target.role === 'admin' && role && role !== 'admin' && adminCount <= 1;
        const deactivatingLastAdmin = target.role === 'admin' && (is_active === false || is_active === 0) && adminCount <= 1;
        if (demotingLastAdmin || deactivatingLastAdmin)
            return res.status(400).json({ error: 'Tidak bisa menurunkan/menonaktifkan admin terakhir.' });

        if (role) {
            if (!['admin', 'staff'].includes(role)) return res.status(400).json({ error: 'Role tidak valid (admin / staff).' });
            await dbRun('UPDATE users SET role = $1 WHERE id = $2', [role, id]);
            if (role === 'admin') await dbRun('UPDATE users SET allowed_menus = NULL WHERE id = $1', [id]); // admin = full
        }
        if (password) {
            if (password.length < 8) return res.status(400).json({ error: 'Password minimal 8 karakter.' });
            const hash = await bcrypt.hash(password, 10);
            await dbRun('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, id]);
        }
        if (is_active !== undefined) {
            await dbRun('UPDATE users SET is_active = $1 WHERE id = $2', [is_active ? 1 : 0, id]);
        }
        if (allowed_menus !== undefined) {
            const effRole = role || target.role;
            const str = effRole === 'admin' ? null : JSON.stringify(sanitizePermsInput(allowed_menus));
            await dbRun('UPDATE users SET allowed_menus = $1 WHERE id = $2', [str, id]);
        }
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PATCH /api/auth/change-password
app.patch('/api/auth/change-password', requireAuth(), async (req, res) => {
    try {
        const { current_password, new_password } = req.body;
        if (!current_password || !new_password) return res.status(400).json({ error: 'Semua field wajib diisi.' });
        if (new_password.length < 8) return res.status(400).json({ error: 'Password baru minimal 8 karakter.' });

        // GANTI: ? → $1
        const user = await dbGet('SELECT * FROM users WHERE id = $1', [req.user.id]);
        const valid = await bcrypt.compare(current_password, user.password_hash);
        if (!valid) return res.status(401).json({ error: 'Password lama tidak sesuai.' });

        const hash = await bcrypt.hash(new_password, 10);
        // GANTI: ? → $1, $2
        await dbRun('UPDATE users SET password_hash = $1 WHERE id = $2', [hash, req.user.id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// DELETE /api/admin/users/:id
app.delete('/api/admin/users/:id', requireAuth(['admin']), async (req, res) => {
    try {
        const { id } = req.params;
        if (parseInt(id) === req.user.id) return res.status(400).json({ error: 'Tidak bisa menghapus akun sendiri.' });
        // Anti-lockout: jangan hapus admin aktif terakhir.
        const target = await dbGet('SELECT role FROM users WHERE id = $1', [id]);
        if (target && target.role === 'admin') {
            const adminCount = (await dbGet("SELECT COUNT(*)::int AS n FROM users WHERE role = 'admin' AND is_active = 1")).n;
            if (adminCount <= 1) return res.status(400).json({ error: 'Tidak bisa menghapus admin terakhir.' });
        }
        await dbRun('DELETE FROM users WHERE id = $1', [id]);
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PRODUCTS ──────────────────────────────────────────────────────────────────

// GET /api/products
app.get('/api/products', async (req, res) => {
    try {
        const { category, status, popular } = req.query;
        let sql = `
            SELECT p.*,
                   (SELECT pv.photo_url FROM product_variants pv
                    WHERE pv.product_id = p.id ORDER BY pv.id ASC LIMIT 1) AS main_photo
            FROM products p WHERE p.is_active = TRUE`;
        const params = [];
        let idx = 1; // GANTI: track nomor $N

        if (category) { sql += ` AND p.category = $${idx++}`; params.push(category); }
        if (status && status !== 'all') { sql += ` AND p.status = $${idx++}`; params.push(status); }
        else if (!status) { sql += ` AND p.status != 'draft'`; }
        if (popular === '1') { sql += ` AND p.is_popular = 1`; }

        sql += ' ORDER BY p.created_at DESC';
        const rows = await dbAll(sql, params);
        const u = getOptionalUser(req);
        const includeCogs = !!u && u.role === 'admin';
        // Satu query untuk semua produk sekaligus (bukan per baris) supaya daftar
        // katalog tidak berubah jadi N+1 query.
        const semuaDiskon = rows.length
            ? await dbAll(`SELECT * FROM product_discounts WHERE product_id IN (${rows.map((_, i) => '$' + (i + 1)).join(',')})`,
                rows.map(r => r.id))
            : [];
        const perProduk = new Map();
        for (const d of semuaDiskon) {
            const k = Number(d.product_id);
            if (!perProduk.has(k)) perProduk.set(k, []);
            perProduk.get(k).push(d);
        }
        res.json(rows.map(r => formatProduct(r, r.main_photo,
            { includeCogs, discounts: perProduk.get(Number(r.id)) || [] })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/products/:id/discounts — daftar diskon satu produk (admin).
app.get('/api/products/:id/discounts', requireMenu('products'), async (req, res) => {
    try {
        const rows = await dbAll('SELECT * FROM product_discounts WHERE product_id = $1 ORDER BY id', [req.params.id]);
        res.json(rows.map(d => ({
            id: d.id, kind: d.kind, value: Number(d.value || 0),
            colors: safeJSON(d.colors, []), variants: safeJSON(d.variants, []),
            label: d.label || '', is_active: !!d.is_active,
        })));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/products/:id/discounts — GANTI seluruh daftar diskon produk.
// Body: { discounts: [{ kind:'pct'|'rp', value, colors:[], variants:[], label?, is_active? }] }
//
// Mengganti seluruhnya (bukan tambal satu-satu) supaya keadaan di layar dan di
// database mustahil berbeda: apa yang admin lihat di form itulah yang tersimpan.
// Dibatasi ADMIN, bukan sekadar izin edit produk — ini menurunkan harga jual.
app.put('/api/products/:id/discounts', requireAuth(['admin']), async (req, res) => {
    try {
        const product = await dbGet('SELECT id, name FROM products WHERE id = $1', [req.params.id]);
        if (!product) return res.status(404).json({ error: 'Produk tidak ditemukan' });

        const mentah = Array.isArray(req.body.discounts) ? req.body.discounts : [];
        if (mentah.length > 20) return res.status(400).json({ error: 'Maksimal 20 baris diskon per produk' });
        const bersih = [];
        for (const d of mentah) {
            const kind = d.kind === 'rp' ? 'rp' : 'pct';
            const value = parseInt(d.value, 10);
            if (!Number.isInteger(value) || value <= 0)
                return res.status(400).json({ error: 'Nilai diskon harus angka lebih dari 0' });
            // Batas 90% disengaja: diskon 100% berarti barang gratis, dan itu punya
            // jalurnya sendiri (is_bonus di Kasir) yang ikut mencatat alasannya.
            if (kind === 'pct' && value > 90)
                return res.status(400).json({ error: 'Diskon persen maksimal 90% — untuk barang gratis pakai Bonus di Kasir' });
            const colors = Array.isArray(d.colors) ? d.colors.map(c => String(c).trim()).filter(Boolean).slice(0, 50) : [];
            const variants = Array.isArray(d.variants) ? d.variants.map(v => String(v).trim()).filter(Boolean).slice(0, 20) : [];
            bersih.push({
                kind, value, colors, variants,
                label: String(d.label || '').trim().slice(0, 80) || null,
                is_active: d.is_active === undefined ? true : !!d.is_active,
            });
        }

        await withTransaction(async (client) => {
            await client.query('DELETE FROM product_discounts WHERE product_id = $1', [product.id]);
            for (const d of bersih) {
                await client.query(
                    `INSERT INTO product_discounts (product_id, kind, value, colors, variants, label, is_active)
                     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                    [product.id, d.kind, d.value, JSON.stringify(d.colors), JSON.stringify(d.variants), d.label, d.is_active]);
            }
        });
        invalidateCache('products');
        res.json({ message: bersih.length ? `${bersih.length} baris diskon tersimpan` : 'Diskon produk dihapus', count: bersih.length });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/products/popular
app.get('/api/products/popular', async (req, res) => {
    try {
        // GANTI: GROUP_CONCAT → STRING_AGG (PostgreSQL)
        const rows = await dbAll(`
            SELECT p.*,
                   (SELECT pv.photo_url FROM product_variants pv
                    WHERE pv.product_id = p.id ORDER BY pv.id ASC LIMIT 1) AS main_photo,
                   (SELECT STRING_AGG(pv2.photo_url, '||') FROM
                    (SELECT photo_url FROM product_variants WHERE product_id = p.id
                     AND photo_url IS NOT NULL ORDER BY id ASC LIMIT 2) pv2) AS photos_raw
            FROM products p WHERE p.is_popular = 1 AND p.status = 'active' AND p.is_active = TRUE
            ORDER BY p.created_at DESC LIMIT 4`);
        res.json(rows.map(r => {
            const photos = r.photos_raw ? r.photos_raw.split('||').filter(Boolean) : (r.main_photo ? [r.main_photo] : []);
            const formatted = formatProduct(r, r.main_photo);
            formatted.photos = photos;
            return formatted;
        }));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/products/popular
app.put('/api/products/popular', requireMenu('popular','edit'), async (req, res) => {
    try {
        const { ids } = req.body;
        if (!Array.isArray(ids) || ids.length > 4)
            return res.status(400).json({ error: 'Maksimal 4 produk popular' });

        await dbRun('UPDATE products SET is_popular = 0');
        if (ids.length > 0) {
            // GANTI: map ? → $1,$2,... sesuai index
            const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
            await dbRun(`UPDATE products SET is_popular = 1 WHERE id IN (${placeholders})`, ids);
        }
        res.json({ message: 'Produk popular diperbarui' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/products/:id
app.get('/api/products/:id', async (req, res) => {
    try {
        // GANTI: ? → $1
        const p = await dbGet('SELECT * FROM products WHERE id = $1', [req.params.id]);
        if (!p) return res.status(404).json({ error: 'Produk tidak ditemukan' });

        const variantRows = await dbAll('SELECT * FROM product_variants WHERE product_id = $1 ORDER BY color, variant_type, slot ASC NULLS LAST, id ASC', [p.id]);
        const inventory = await dbAll('SELECT * FROM inventory WHERE product_id = $1', [p.id]);
        const mainPhoto = (variantRows.find(r => r.photo_url) || {}).photo_url || '';

        const variantMap = {};
        variantRows.forEach(row => {
            const key = `${row.color}__${row.variant_type}`;
            if (!variantMap[key]) {
                variantMap[key] = { color: row.color, variant_type: row.variant_type, photos: [] };
            }
            const idx = (row.slot || 1) - 1;
            variantMap[key].photos[idx] = row.photo_url || null;
        });
        const variants = Object.values(variantMap);

        const u = getOptionalUser(req);
        const includeCogs = !!u && u.role === 'admin';
        const diskonBaris = await dbAll('SELECT * FROM product_discounts WHERE product_id = $1', [p.id]);
        res.json({ ...formatProduct(p, mainPhoto, { includeCogs, discounts: diskonBaris }), variants, inventory });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── COGS Settings (cost add-on global: bordir nama/logo) — ADMIN ONLY ─────────
app.get('/api/settings/cogs', requireAuth(['admin']), async (req, res) => {
    try {
        const s = await getCogsSettings();
        res.json({ cogs_bordir_nama: s.bordirNama, cogs_bordir_logo: s.bordirLogo });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
app.put('/api/settings/cogs', requireAuth(['admin']), async (req, res) => {
    try {
        const bn = parseInt(req.body.cogs_bordir_nama);
        const bl = parseInt(req.body.cogs_bordir_logo);
        if (Number.isInteger(bn) && bn >= 0) await setAppSetting('cogs_bordir_nama', bn);
        if (Number.isInteger(bl) && bl >= 0) await setAppSetting('cogs_bordir_logo', bl);
        const s = await getCogsSettings();
        res.json({ cogs_bordir_nama: s.bordirNama, cogs_bordir_logo: s.bordirLogo });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/products
app.post('/api/products', requireMenu('products','edit'), upload.any(), async (req, res) => {
    try {
        const { sku, name, category, price, short_description, long_description,
            short_description_en, long_description_en,
            sizes, colors, types, is_popular, status, price_by_type, cogs_default, cogs_by_type } = req.body;

        if (!sku || !name || !category)
            return res.status(400).json({ error: 'SKU, nama, dan kategori wajib diisi' });

        const priceByTypeObj = price_by_type ? safeJSON(price_by_type, null) : null;
        // COGS admin-only (cost rahasia). Staff non-admin tidak bisa set walau punya products:edit.
        const isAdminUser = req.user && req.user.role === 'admin';
        const cogsDefault = isAdminUser ? (parseInt(cogs_default) || 0) : 0;
        const cogsByTypeObj = (isAdminUser && cogs_by_type) ? safeJSON(cogs_by_type, null) : null;
        const cogsByColorObj = (isAdminUser && req.body.cogs_by_color) ? safeJSON(req.body.cogs_by_color, null) : null;
        const costConfigJson = (isAdminUser && typeof req.body.cost_config === 'string' && safeJSON(req.body.cost_config, null)) ? req.body.cost_config : null;
        const values = priceByTypeObj
            ? Object.values(priceByTypeObj).map(Number).filter(v => v > 0)
            : [];
        const basePrice = values.length > 0 ? Math.min(...values) : parseInt(price || 0);

        const photoMap = safeJSON(req.body.photo_map, {});
        const selColors = safeJSON(colors, []);
        const selTypes = safeJSON(types, []);
        const selSizes = safeJSON(sizes, []);
        const NUM_PHOTOS = 3;

        // Phase 1 (DI LUAR transaksi): upload semua foto → map "color|type" → [{slot,url}].
        // Upload eksternal bisa lambat; dilakukan dulu agar transaksi DB di Phase 2 singkat & atomik.
        const photosByVariant = new Map();
        for (const color of selColors) {
            for (const type of selTypes) {
                const slots = [];
                for (let i = 1; i <= NUM_PHOTOS; i++) {
                    const mapKey = `${color}_${type}_${i}`;
                    let photoUrl = req.body[`photo_url_${mapKey}`] || null;
                    if (!photoUrl) {
                        const fileField = photoMap[mapKey];
                        const file = req.files && req.files.find(f => f.fieldname === fileField || f.fieldname === `photo_${mapKey}`);
                        if (file) photoUrl = await uploadToSupabase(file.buffer, file.originalname, 'products');
                    }
                    if (!photoUrl && i === 1) {
                        const oldKey = `${color}_${type}`;
                        photoUrl = req.body[`photo_url_${oldKey}`] || null;
                    }
                    if (photoUrl) slots.push({ slot: i, url: photoUrl });
                }
                photosByVariant.set(`${color}|${type}`, slots);
            }
        }

        // Phase 2 (ATOMIK): product + variants + inventory dalam satu transaksi.
        // Kalau ada yang gagal, semua di-rollback → tidak ada produk parsial.
        const productId = await withTransaction(async (client) => {
            const result = await client.query(
                `INSERT INTO products (sku, name, category, price, price_by_type,
                  short_description, long_description, short_description_en, long_description_en,
                  sizes, colors, types, is_popular, status, cogs_default, cogs_by_type, cost_config, cogs_by_color)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
                [sku, name, category, basePrice,
                    priceByTypeObj ? JSON.stringify(priceByTypeObj) : null,
                    short_description || '', long_description || '',
                    short_description_en || '', long_description_en || '',
                    typeof sizes === 'string' ? sizes : JSON.stringify(sizes),
                    typeof colors === 'string' ? colors : JSON.stringify(colors),
                    typeof types === 'string' ? types : JSON.stringify(types),
                    is_popular === '1' || is_popular === true ? 1 : 0,
                    status || 'active',
                    cogsDefault, cogsByTypeObj ? JSON.stringify(cogsByTypeObj) : null, costConfigJson,
                    cogsByColorObj ? JSON.stringify(cogsByColorObj) : null]
            );
            const pid = result.rows[0].id;

            for (const color of selColors) {
                for (const type of selTypes) {
                    const slots = photosByVariant.get(`${color}|${type}`) || [];
                    for (const { slot, url } of slots) {
                        await client.query(
                            `INSERT INTO product_variants (product_id, color, variant_type, photo_url, slot) VALUES ($1,$2,$3,$4,$5)`,
                            [pid, color, type, url, slot]
                        );
                    }
                    // Pastikan ada baris slot-1 (main) meski tanpa foto.
                    if (!slots.some(s => s.slot === 1)) {
                        await client.query(
                            `INSERT INTO product_variants (product_id, color, variant_type, photo_url, slot) VALUES ($1,$2,$3,$4,1)
                             ON CONFLICT (product_id, color, variant_type, slot) DO NOTHING`,
                            [pid, color, type, null]
                        );
                    }
                    for (const size of selSizes) {
                        await client.query(
                            `INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES ($1,$2,$3,$4,$5)`,
                            [pid, size, color, type, 0]
                        );
                    }
                }
            }
            return pid;
        });

        invalidateCache('products', 'inventory');
        res.json({ id: productId, message: 'Produk berhasil dibuat' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/products/:id
app.put('/api/products/:id', requireMenu('products','edit'), upload.any(), async (req, res) => {
    try {
        const { name, category, price, short_description, long_description,
            short_description_en, long_description_en,
            sizes, colors, types, is_popular, status, sku, price_by_type, cogs_default, cogs_by_type } = req.body;

        const priceByTypeObj = price_by_type ? safeJSON(price_by_type, null) : null;
        // COGS admin-only: non-admin tidak boleh ubah (SET cogs di-skip → nilai lama dipertahankan).
        const isAdminUser = req.user && req.user.role === 'admin';
        const cogsDefault = parseInt(cogs_default) || 0;
        const cogsByTypeObj = cogs_by_type ? safeJSON(cogs_by_type, null) : null;
        const cogsByColorObj = req.body.cogs_by_color ? safeJSON(req.body.cogs_by_color, null) : null;
        const costConfigJson = (typeof req.body.cost_config === 'string' && safeJSON(req.body.cost_config, null)) ? req.body.cost_config : null;
        const priceValues = priceByTypeObj
            ? Object.values(priceByTypeObj).map(Number).filter(v => v > 0)
            : [];
        const basePrice = priceValues.length > 0
            ? Math.min(...priceValues)
            : parseInt(price || 0);

        const photoMap = safeJSON(req.body.photo_map, {});
        const selColors = safeJSON(colors, []);
        const selTypes  = safeJSON(types,  []);
        const selSizes  = safeJSON(sizes,  []);
        const NUM_PHOTOS = 3;

        // Phase 1 (DI LUAR transaksi): resolve operasi foto — upload eksternal di sini.
        // action 'clear' = hapus slot (tombol X), 'set' = insert/update foto.
        const photoOps = [];
        for (const color of selColors) {
            for (const type of selTypes) {
                for (let i = 1; i <= NUM_PHOTOS; i++) {
                    const mapKey = `${color}_${type}_${i}`;
                    if (req.body[`photo_clear_${mapKey}`] === '1') {
                        photoOps.push({ color, type, slot: i, action: 'clear' });
                        continue;
                    }
                    let photoUrl = req.body[`photo_url_${mapKey}`] || null;
                    if (!photoUrl) {
                        const fileField = photoMap[mapKey];
                        const file = req.files && req.files.find(
                            f => f.fieldname === fileField || f.fieldname === `photo_${mapKey}`
                        );
                        if (file) photoUrl = await uploadToSupabase(file.buffer, file.originalname, 'products');
                    }
                    // Fallback: legacy key format (color_type without slot index)
                    if (!photoUrl && i === 1) {
                        const legacyKey = `${color}_${type}`;
                        photoUrl = req.body[`photo_url_${legacyKey}`] || null;
                        if (!photoUrl) {
                            const legacyFile = req.files && req.files.find(
                                f => f.fieldname === `photo_${legacyKey}`
                            );
                            if (legacyFile) photoUrl = await uploadToSupabase(legacyFile.buffer, legacyFile.originalname, 'products');
                        }
                    }
                    if (photoUrl) photoOps.push({ color, type, slot: i, action: 'set', url: photoUrl });
                }
            }
        }

        const effectiveTypes = selTypes.length > 0 ? selTypes : ['null'];
        let staleWithStock = [];   // varian lama yang tak bisa dihapus karena stok belum 0

        // Phase 2 (ATOMIK): update product + operasi foto + pastikan baris variant/inventory.
        await withTransaction(async (client) => {
            const cogsSet = isAdminUser ? ', cogs_default=$15, cogs_by_type=$16, cost_config=$17, cogs_by_color=$18' : '';
            const cogsParams = isAdminUser ? [cogsDefault, cogsByTypeObj ? JSON.stringify(cogsByTypeObj) : null, costConfigJson, cogsByColorObj ? JSON.stringify(cogsByColorObj) : null] : [];
            await client.query(
                `UPDATE products SET name=$1, category=$2, price=$3, price_by_type=$4,
                 short_description=$5, long_description=$6,
                 short_description_en=$7, long_description_en=$8,
                 sizes=$9, colors=$10, types=$11,
                 is_popular=$12, status=$13, sku=$14${cogsSet}
                 WHERE id = $${15 + cogsParams.length}`,
                [name, category, basePrice,
                    priceByTypeObj ? JSON.stringify(priceByTypeObj) : null,
                    short_description || '', long_description || '',
                    short_description_en || '', long_description_en || '',
                    typeof sizes === 'string' ? sizes : JSON.stringify(sizes),
                    typeof colors === 'string' ? colors : JSON.stringify(colors),
                    typeof types === 'string' ? types : JSON.stringify(types),
                    is_popular === '1' || is_popular === true ? 1 : 0,
                    status || 'active', sku,
                    ...cogsParams,
                    req.params.id]
            );

            for (const op of photoOps) {
                if (op.action === 'clear') {
                    await client.query(
                        `DELETE FROM product_variants WHERE product_id=$1 AND color=$2 AND variant_type=$3 AND slot=$4`,
                        [req.params.id, op.color, op.type, op.slot]
                    );
                } else {
                    await client.query(
                        `INSERT INTO product_variants (product_id, color, variant_type, photo_url, slot)
                         VALUES ($1,$2,$3,$4,$5)
                         ON CONFLICT(product_id, color, variant_type, slot) DO UPDATE SET photo_url = EXCLUDED.photo_url`,
                        [req.params.id, op.color, op.type, op.url, op.slot]
                    );
                }
            }

            // Pastikan baris variant + inventory ada untuk setiap kombinasi color/type/size baru
            for (const color of selColors) {
                for (const type of effectiveTypes) {
                    const dbType = type === 'null' ? null : type;
                    const existing = await client.query(
                        // COALESCE, bukan IS NOT DISTINCT FROM: "tanpa variant" tersimpan dalam
                        // dua bentuk di DB — SQL NULL (product_variants lama) dan teks 'null'
                        // (inventory + baris baru). COALESCE menyamakan keduanya, sejalan dengan
                        // blok prune di bawah, jadi baris kembar tidak terbentuk. Dicek ke data
                        // produksi: untuk 128 kombinasi yang ada, hasil kedua bentuk identik.
                        `SELECT id FROM product_variants
                         WHERE product_id = $1 AND color = $2
                           AND COALESCE(variant_type,'null') = COALESCE($3,'null') LIMIT 1`,
                        [req.params.id, color, dbType]
                    );
                    if (existing.rows.length === 0) {
                        await client.query(
                            `INSERT INTO product_variants (product_id, color, variant_type, photo_url, slot)
                             VALUES ($1, $2, $3, $4, 1)
                             ON CONFLICT (product_id, color, variant_type, slot) DO NOTHING`,
                            [req.params.id, color, dbType, null]
                        );
                    }
                    // Insert inventory rows for each size (DO NOTHING = preserve existing stock)
                    for (const size of selSizes) {
                        await client.query(
                            `INSERT INTO inventory (product_id, size, color, variant_type, stock)
                             VALUES ($1, $2, $3, $4, $5)
                             ON CONFLICT (product_id, size, color, variant_type) DO NOTHING`,
                            [req.params.id, size, color, type, 0]
                        );
                    }
                }
            }

            // ── Bersihkan kombinasi LAMA yang sudah tidak dipilih lagi ────────────
            // Dulu update hanya INSERT (tidak pernah hapus), jadi warna/variant/size
            // yang dicabut dari detail produk tetap nongol di Inventory & halaman
            // produk sebagai "hantu" (kasus Mini Clicker Tooth, 17 Agu).
            // Aman: HANYA baris kosong (stock = 0 & stock_reject = 0) yang dihapus.
            // Baris yang masih punya stok sengaja dibiarkan supaya angka stok tidak
            // hilang diam-diam — dikembalikan sebagai peringatan ke admin.
            // variant_type disimpan sebagai teks 'null' untuk produk tanpa variant
            // (lihat INSERT di atas), tapi product_variants bisa NULL beneran →
            // COALESCE supaya dua-duanya kena bandingannya.
            if (selColors.length > 0 && selSizes.length > 0) {
                const keepArgs = [req.params.id, selColors, selSizes, effectiveTypes];
                const notSelected = `NOT (color = ANY($2) AND size = ANY($3) AND COALESCE(variant_type,'null') = ANY($4))`;
                await client.query(
                    `DELETE FROM inventory
                     WHERE product_id = $1 AND ${notSelected}
                       AND COALESCE(stock,0) <= 0 AND COALESCE(stock_reject,0) <= 0`,
                    keepArgs
                );
                const leftover = await client.query(
                    `SELECT color, variant_type, size, stock, stock_reject
                     FROM inventory
                     WHERE product_id = $1 AND ${notSelected}
                     ORDER BY color, variant_type, size`,
                    keepArgs
                );
                // Foto/variant untuk kombinasi yang dicabut ikut dihapus, KECUALI kalau
                // masih ada baris inventory bersisa (artinya stoknya belum habis).
                // Penyaringannya sengaja di JS, bukan subquery berkorelasi: barisnya sedikit
                // (satu produk = puluhan baris), logikanya jadi terbaca, dan "tanpa variant"
                // yang tersimpan dua rupa (SQL NULL vs teks 'null') cukup dinormalkan sekali.
                const norm = (v) => (v == null ? 'null' : String(v));
                // Berurutan, bukan Promise.all: dua query paralel di SATU client hanya
                // "aman" karena di-antre driver, dan di dalam transaksi urutannya penting.
                const allVars = await client.query(`SELECT id, color, variant_type FROM product_variants WHERE product_id = $1`, [req.params.id]);
                const invLeft = await client.query(`SELECT color, variant_type FROM inventory WHERE product_id = $1`, [req.params.id]);
                const invKeys = new Set(invLeft.rows.map(r => `${r.color}|${norm(r.variant_type)}`));
                const staleVarIds = allVars.rows
                    .filter(r => !(selColors.includes(r.color) && effectiveTypes.includes(norm(r.variant_type))))
                    .filter(r => !invKeys.has(`${r.color}|${norm(r.variant_type)}`))
                    .map(r => r.id);
                if (staleVarIds.length > 0) {
                    const ph = staleVarIds.map((_, i) => `$${i + 1}`).join(',');
                    await client.query(`DELETE FROM product_variants WHERE id IN (${ph})`, staleVarIds);
                }
                staleWithStock = leftover.rows;
            }
        });

        invalidateCache('products', 'inventory');
        const warning = staleWithStock.length > 0
            ? `${staleWithStock.length} varian lama masih punya stok jadi belum dihapus: ` +
              staleWithStock.map(r => `${r.color}/${r.variant_type}/${r.size} (${r.stock}${r.stock_reject ? '+' + r.stock_reject + ' reject' : ''})`).join(', ') +
              '. Kosongkan stoknya dulu di menu Inventory, lalu simpan produk ini lagi.'
            : null;
        res.json({ message: 'Produk berhasil diperbarui', warning });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// DELETE /api/products/:id (soft delete — preserves order history)
app.delete('/api/products/:id', requireMenu('products','edit'), async (req, res) => {
    try {
        await dbRun('UPDATE products SET is_active = FALSE WHERE id = $1', [req.params.id]);
        invalidateCache('products');
        res.json({ message: 'Produk dihapus' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── INVENTORY ─────────────────────────────────────────────────────────────────

app.get('/api/inventory', async (req, res) => {
    try {
        const { category } = req.query;
        let rows;
        if (category) {
            // GANTI: ? → $1
            rows = await dbAll(
                `SELECT i.* FROM inventory i
                 JOIN products p ON i.product_id = p.id
                 WHERE p.category = $1 AND p.is_active = TRUE
                 ORDER BY i.product_id, i.color, i.variant_type, i.size`,
                [category]
            );
        } else {
            rows = await dbAll(
                `SELECT i.* FROM inventory i
                 JOIN products p ON p.id = i.product_id
                 WHERE p.is_active = TRUE
                 ORDER BY i.product_id, i.color, i.variant_type, i.size`);
        }
        res.json(await lampirkanKetersediaan(rows));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/inventory/all — semua inventory join product (satu query, untuk dashboard)
// Ini layar KELOLA stok: `stock` tetap angka fisik di rak. Yang ditambahkan cuma
// `held` — berapa yang sedang ditahan pesanan yang menunggu bayar — supaya admin
// tahu kenapa Kasir menawarkan lebih sedikit daripada yang terlihat di sini.
app.get('/api/inventory/all', requireAuth(), async (req, res) => {
    try {
        const rows = await dbAll(
            `SELECT i.*, p.name AS product_name, p.sku, p.category
             FROM inventory i
             JOIN products p ON p.id = i.product_id
             WHERE p.is_active = TRUE
             ORDER BY p.name, i.color, i.variant_type,
               CASE i.size WHEN 'S' THEN 1 WHEN 'M' THEN 2 WHEN 'L' THEN 3 WHEN 'XL' THEN 4 WHEN 'XXL' THEN 5 ELSE 6 END`,
            []
        );
        // Foto untuk kartu Inventory (mode Card menampilkan gambar di samping
        // daftar ukuran). Digabung di JS, bukan sub-query berkorelasi, supaya
        // endpoint ini tetap bisa diuji di pg-mem. Foto disimpan per WARNA +
        // LENGAN (Alex light-grey pendek dan panjang punya foto berbeda), jadi
        // cocokkan keduanya dulu; kalau lengan itu tidak punya foto sendiri,
        // pakai foto warna yang mana saja. Slot terkecil yang dipakai.
        const fotos = await dbAll(
            `SELECT product_id, color, variant_type, photo_url, slot FROM product_variants
              WHERE photo_url IS NOT NULL AND photo_url <> '' ORDER BY product_id, color, slot NULLS LAST, id`, []);
        const fotoTepat = new Map(), fotoWarna = new Map();
        for (const f of fotos) {
            const kw = f.product_id + '|' + f.color;
            const kt = kw + '|' + (f.variant_type || 'null');
            if (!fotoTepat.has(kt)) fotoTepat.set(kt, f.photo_url);
            if (!fotoWarna.has(kw)) fotoWarna.set(kw, f.photo_url);
        }
        for (const r of rows) {
            const kw = r.product_id + '|' + r.color;
            r.photo_url = fotoTepat.get(kw + '|' + (r.variant_type || 'null')) || fotoWarna.get(kw) || null;
        }
        // `stock` DIBIARKAN fisik di sini (lihat catatan di atas endpoint);
        // `held` ditambahkan supaya layar bisa menjelaskan selisihnya.
        const ditahan = await tahananVarian(rows);
        for (const r of rows) r.held = ditahan.get(holdKey(r)) || 0;
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── BARCODE PER VARIAN (sistem scan, Tahap 1) ────────────────────────────────
// Kode = 8 angka berawalan "2" (awalan yang lazim untuk kode internal toko,
// tidak bentrok dengan barcode pabrik). Semua angka + jumlah genap membuat
// Code 128 memakai mode padat, jadi garisnya tetap lebar di stiker kecil.
// Rute di sini WAJIB terdaftar sebelum `/api/inventory/:product_id`.
const BARCODE_RE = /^2\d{7}$/;
const barcodeVt = (vt) => (vt == null ? 'null' : String(vt));
const barcodeKey = (r) => `${r.product_id}|${r.size}|${r.color}|${barcodeVt(r.variant_type)}`;

// Buat kode untuk setiap baris inventory yang belum punya. Idempotent: aman
// dipanggil berkali-kali. Nomornya dihitung di JS (bukan fungsi SQL) supaya
// teruji di pg-mem. Kalau dua admin memanggil bersamaan dan nomornya bentrok,
// UNIQUE(code) menolak salah satunya → dicoba lagi dengan nomor baru.
async function pastikanBarcodeVarian() {
    for (let percobaan = 0; percobaan < 3; percobaan++) {
        const [inv, ada] = await Promise.all([
            dbAll(`SELECT product_id, size, color, variant_type FROM inventory`),
            dbAll(`SELECT code, product_id, size, color, variant_type FROM variant_barcodes`),
        ]);
        const sudah = new Set(ada.map(barcodeKey));
        const baru = [];
        for (const r of inv) {
            const k = barcodeKey(r);
            if (sudah.has(k)) continue;
            sudah.add(k);
            baru.push(r);
        }
        if (!baru.length) return 0;

        let nomor = ada.reduce((m, b) => Math.max(m, BARCODE_RE.test(b.code) ? Number(b.code.slice(1)) : 0), 0);
        try {
            await withTransaction(async (client) => {
                for (let i = 0; i < baru.length; i += 200) {
                    const potong = baru.slice(i, i + 200);
                    const params = [];
                    const values = potong.map((r) => {
                        nomor += 1;
                        params.push('2' + String(nomor).padStart(7, '0'), r.product_id, r.size, r.color, barcodeVt(r.variant_type));
                        const n = params.length;
                        return `($${n - 4},$${n - 3},$${n - 2},$${n - 1},$${n})`;
                    });
                    await client.query(
                        `INSERT INTO variant_barcodes (code, product_id, size, color, variant_type)
                         VALUES ${values.join(',')}
                         ON CONFLICT (product_id, size, color, variant_type) DO NOTHING`, params);
                }
            });
            return baru.length;
        } catch (err) {
            if (err.code !== '23505' || percobaan === 2) throw err;   // 23505 = nomor bentrok, ulangi
        }
    }
    return 0;
}

// GET /api/inventory/barcodes — semua varian aktif + kodenya, untuk layar
// cetak label di menu Inventory. Kode yang belum ada dibuat saat itu juga.
app.get('/api/inventory/barcodes', requireMenu('inventory'), async (req, res) => {
    try {
        await pastikanBarcodeVarian();
        const [rows, kode] = await Promise.all([
            dbAll(`SELECT i.product_id, i.size, i.color, i.variant_type, i.stock,
                          p.name AS product_name, p.sku, p.category
                     FROM inventory i JOIN products p ON p.id = i.product_id
                    WHERE p.is_active = TRUE
                    ORDER BY p.name, i.color, i.variant_type`),
            dbAll(`SELECT code, product_id, size, color, variant_type FROM variant_barcodes`),
        ]);
        const peta = new Map(kode.map((b) => [barcodeKey(b), b.code]));
        for (const r of rows) r.barcode = peta.get(barcodeKey(r)) || null;
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Baca satu kode hasil scan → varian di inventori. Dipakai layar "Cek kode",
// scan Kasir, dan scan barang masuk, supaya aturan penolakannya sama di semua
// pintu. Hanya MEMBACA. Hasil: { data } atau { status, error }.
async function bacaBarcode(raw) {
    const code = String(raw || '').trim();
    if (!BARCODE_RE.test(code)) {
        return { status: 400, error: 'Ini bukan barcode Wearscrubs (harus 8 angka berawalan 2).' };
    }
    const b = await dbGet(`SELECT code, product_id, size, color, variant_type FROM variant_barcodes WHERE code = $1`, [code]);
    if (!b) return { status: 404, error: 'Kode ini belum terdaftar.' };
    const inv = await dbGet(
        `SELECT i.stock, i.variant_type AS inv_variant_type, p.name AS product_name, p.category, p.is_active
           FROM inventory i JOIN products p ON p.id = i.product_id
          WHERE i.product_id = $1 AND i.size = $2 AND i.color = $3
            AND COALESCE(i.variant_type, 'null') = $4`,
        [b.product_id, b.size, b.color, b.variant_type]);
    if (!inv) return { status: 410, error: 'Varian ini sudah tidak ada di inventori (warna/ukurannya dicabut dari produk).' };
    if (!inv.is_active) return { status: 410, error: `Produk ${inv.product_name} sedang nonaktif.` };
    return { data: { ...b, product_name: inv.product_name, category: inv.category, stock: inv.stock },
             invVariantType: inv.inv_variant_type };
}

// GET /api/inventory/barcode/:code — baca satu hasil scan. Tidak ada stok yang
// berubah di sini.
app.get('/api/inventory/barcode/:code', requireAuth(), async (req, res) => {
    try {
        const r = await bacaBarcode(req.params.code);
        if (r.error) return res.status(r.status).json({ error: r.error });
        res.json(r.data);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/inventory/receive-scan — barang masuk yang SUDAH berlabel (mis.
// stok kembali dari event). Body: { lines: [{ code, quantity }], note }.
// SEMUA-ATAU-TIDAK-SAMA-SEKALI: satu kode bermasalah → tidak ada stok yang
// berubah, supaya admin tidak perlu menebak baris mana yang sudah tersimpan
// (menyimpan ulang sebagian = stok dobel). Kode yang sama digabung. Tiap
// varian lewat terimaStokDalam(), jalur yang sama dengan form satuan.
app.post('/api/inventory/receive-scan', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const { lines, note } = req.body || {};
        if (!Array.isArray(lines) || lines.length === 0)
            return res.status(400).json({ error: 'Belum ada barang yang di-scan.' });
        if (lines.length > 200) return res.status(400).json({ error: 'Maksimal 200 varian sekaligus.' });

        const gabung = new Map();
        for (const l of lines) {
            const code = String(l && l.code || '').trim();
            const qty = parseInt(l && l.quantity, 10);
            if (!Number.isInteger(qty) || qty < 1 || qty > 999)
                return res.status(400).json({ error: `Jumlah untuk kode ${code || '(kosong)'} harus 1 sampai 999.` });
            gabung.set(code, (gabung.get(code) || 0) + qty);
        }
        const varian = [], gagal = [];
        for (const [code, qty] of gabung) {
            const r = await bacaBarcode(code);
            if (r.error) gagal.push({ code, error: r.error });
            else varian.push({ ...r.data, invVariantType: r.invVariantType, qty });
        }
        if (gagal.length) {
            return res.status(400).json({ error: 'Ada kode yang tidak bisa diterima. Tidak ada stok yang diubah.', gagal });
        }

        const catatan = (typeof note === 'string' && note.trim()) ? note.trim().slice(0, 300) : 'Barang masuk (scan)';
        const hasil = await withTransaction(async (client) => {
            const out = [];
            for (const v of varian) {
                const r = await terimaStokDalam(client, {
                    product_id: v.product_id, size: v.size, color: v.color, variant_type: v.invVariantType,
                    qty: v.qty, isReject: false, note: catatan,
                }, req.user.username);
                out.push({ code: v.code, product_name: v.product_name, size: v.size, color: v.color,
                           variant_type: v.variant_type, added: v.qty, before: r.before,
                           stock_final: r.stockFinal, fulfilled_pos: r.fulfilledPOs });
            }
            return out;
        });
        invalidateCache('inventory');
        const totalPcs = hasil.reduce((s, h) => s + h.added, 0);
        const terpenuhi = [...new Set(hasil.flatMap(h => h.fulfilled_pos))];
        res.json({ message: `${totalPcs} pcs dari ${hasil.length} varian masuk ke stok`,
                   total_pcs: totalPcs, lines: hasil, fulfilled_pos: terpenuhi });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══ STOCK OPNAME PAKAI SCAN (sistem scan, Tahap 3) ═══════════════════════════
// Keputusan James (2 Des 2026):
//  - per PRODUK: varian produk yang dipilih tapi tidak ter-scan dianggap 0;
//    produk lain tidak disentuh.
//  - barang pesanan LUNAS yang BELUM DIKIRIM ikut di-scan (fisiknya masih di
//    rak, tapi stok sistemnya sudah dipotong saat konfirmasi bayar). Jadi:
//        harapan fisik = stok sistem + belum dikirim
//        stok baru     = hasil hitung - belum dikirim   (min 0)
//  - hanya ADMIN yang menerapkan hasil.
// Koreksi stok dicatat sebagai movement 'manual_set' bernote "[Stock Opname #id]"
// supaya tidak perlu mengubah CHECK constraint movement_type, dan otomatis
// masuk laci "Koreksi" di Riwayat stok.

const opnameKey = (r) => `${r.product_id}|${r.size}|${r.color}|${r.variant_type}`;
const opnameProductIds = (o) => { try { return JSON.parse(o.product_ids || '[]').map(Number); } catch { return []; } };

// Barang yang stoknya SUDAH dipotong tapi fisiknya masih di gudang: pesanan
// lunas yang belum dikirim. Tidak termasuk: PO yang belum terpenuhi (stoknya
// belum dipotong), ukuran/produk custom (tidak pakai stok), baris yang sudah
// dibawa pulang pembeli, dan Temporary Order (barangnya di tangan pelanggan).
async function opnameBelumKirim(q, productIds) {
    if (!productIds.length) return { map: new Map(), detail: new Map() };
    const ph = productIds.map((_, i) => `$${i + 1}`).join(',');
    const rows = (await q(
        `SELECT oi.product_id, oi.size, oi.color, oi.variant_type, oi.quantity,
                oi.is_po, oi.po_fulfilled, oi.is_custom_size, oi.is_custom_product, oi.picked_up_at,
                o.order_code, o.order_status, o.picked_up_at AS order_picked_up_at
           FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE oi.product_id IN (${ph})
            AND o.payment_status = 'paid'
            AND o.order_status IN ('confirmed','bordir','packed')`, productIds));
    const map = new Map(), detail = new Map();
    for (const r of rows) {
        if (r.is_custom_size || r.is_custom_product) continue;
        if (r.is_po && !r.po_fulfilled) continue;
        if (r.picked_up_at || r.order_picked_up_at) continue;
        const k = opnameKey(r);
        const n = Number(r.quantity) || 0;
        map.set(k, (map.get(k) || 0) + n);
        if (!detail.has(k)) detail.set(k, []);
        detail.get(k).push({ order_code: r.order_code, qty: n, status: r.order_status });
    }
    return { map, detail };
}

// Susun tabel opname: tiap varian produk terpilih + hitungan + selisih.
// `q(sql, params)` → rows, supaya bisa dipakai di dalam transaksi juga.
async function susunOpname(q, opname) {
    const ids = opnameProductIds(opname);
    if (!ids.length) return [];
    const ph = ids.map((_, i) => `$${i + 1}`).join(',');
    const [inv, counts, kode, belum] = await Promise.all([
        q(`SELECT i.product_id, i.size, i.color, i.variant_type, i.stock, p.name AS product_name
             FROM inventory i JOIN products p ON p.id = i.product_id
            WHERE i.product_id IN (${ph})
            ORDER BY p.name, i.color, i.variant_type, i.size`, ids),
        q(`SELECT product_id, size, color, variant_type, qty FROM stock_opname_counts WHERE opname_id = $1`, [opname.id]),
        q(`SELECT code, product_id, size, color, variant_type FROM variant_barcodes WHERE product_id IN (${ph})`, ids),
        opnameBelumKirim(q, ids),
    ]);
    const hitung = new Map(counts.map((c) => [opnameKey(c), Number(c.qty) || 0]));
    const petaKode = new Map(kode.map((b) => [barcodeKey(b), b.code]));
    return inv.map((r) => {
        const k = opnameKey(r);
        const stok = Number(r.stock) || 0;
        const bk = belum.map.get(k) || 0;
        const dihitung = hitung.get(k) || 0;
        return {
            product_id: r.product_id, product_name: r.product_name, size: r.size, color: r.color,
            variant_type: r.variant_type, barcode: petaKode.get(barcodeKey(r)) || null,
            stok_sistem: stok, belum_kirim: bk, belum_kirim_detail: belum.detail.get(k) || [],
            harapan: stok + bk, dihitung, selisih: dihitung - (stok + bk),
            stok_baru: Math.max(0, dihitung - bk),
            // Hitungan lebih kecil dari barang pesanan yang belum dikirim: ada
            // barang pesanan yang tidak ketemu. Stok tidak bisa minus, jadi 0,
            // tapi admin perlu tahu.
            kurang_untuk_pesanan: dihitung < bk ? bk - dihitung : 0,
        };
    });
}

const qPool = async (sql, params) => dbAll(sql, params);

async function ambilOpname(id) {
    const o = await dbGet('SELECT * FROM stock_opnames WHERE id = $1', [parseInt(id, 10) || 0]);
    return o;
}

// GET /api/stock-opname — opname yang masih terbuka + 10 terakhir yang selesai.
app.get('/api/stock-opname', requireMenu('inventory'), async (req, res) => {
    try {
        const rows = await dbAll(`SELECT id, status, product_ids, note, created_by, created_at, closed_by, closed_at
                                    FROM stock_opnames ORDER BY id DESC LIMIT 30`);
        const semuaId = [...new Set(rows.flatMap(opnameProductIds))];
        let nama = new Map();
        if (semuaId.length) {
            const ph = semuaId.map((_, i) => `$${i + 1}`).join(',');
            const ps = await dbAll(`SELECT id, name FROM products WHERE id IN (${ph})`, semuaId);
            nama = new Map(ps.map((p) => [Number(p.id), p.name]));
        }
        const out = rows.map((r) => ({ ...r, product_ids: opnameProductIds(r),
            product_names: opnameProductIds(r).map((id) => nama.get(id) || `#${id}`) }));
        res.json({ open: out.filter((r) => r.status === 'open'),
                   selesai: out.filter((r) => r.status !== 'open').slice(0, 10) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/stock-opname — mulai opname. Body { product_ids: [..], note }.
// Satu produk tidak boleh ada di dua opname terbuka sekaligus (hitungannya
// akan saling menimpa saat diterapkan).
app.post('/api/stock-opname', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const ids = [...new Set((Array.isArray(req.body?.product_ids) ? req.body.product_ids : [])
            .map((x) => parseInt(x, 10)).filter((x) => x > 0))];
        if (!ids.length) return res.status(400).json({ error: 'Pilih minimal satu produk yang mau dihitung.' });
        if (ids.length > 100) return res.status(400).json({ error: 'Maksimal 100 produk per opname.' });
        const ph = ids.map((_, i) => `$${i + 1}`).join(',');
        const ada = await dbAll(`SELECT id, name FROM products WHERE id IN (${ph})`, ids);
        if (ada.length !== ids.length) return res.status(400).json({ error: 'Ada produk yang tidak ditemukan.' });
        const terbuka = await dbAll(`SELECT id, product_ids FROM stock_opnames WHERE status = 'open'`);
        for (const t of terbuka) {
            const bentrok = opnameProductIds(t).filter((id) => ids.includes(id));
            if (bentrok.length) {
                const nm = ada.filter((p) => bentrok.includes(Number(p.id))).map((p) => p.name).join(', ');
                return res.status(409).json({ error: `${nm} sedang dihitung di opname #${t.id}. Lanjutkan opname itu atau batalkan dulu.`, opname_id: t.id });
            }
        }
        const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 200) : '';
        const row = await dbGet(
            `INSERT INTO stock_opnames (product_ids, note, created_by) VALUES ($1, $2, $3) RETURNING id`,
            [JSON.stringify(ids), note || null, req.user.username]);
        res.json({ id: row.id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/stock-opname/:id — tabel hitungan + selisih.
app.get('/api/stock-opname/:id', requireMenu('inventory'), async (req, res) => {
    try {
        const o = await ambilOpname(req.params.id);
        if (!o) return res.status(404).json({ error: 'Opname tidak ditemukan' });
        const ids = opnameProductIds(o);
        let nama = [];
        if (ids.length) {
            const ph = ids.map((_, i) => `$${i + 1}`).join(',');
            nama = (await dbAll(`SELECT id, name FROM products WHERE id IN (${ph})`, ids)).map((p) => p.name);
        }
        if (o.status !== 'open') {
            let hasil = null; try { hasil = JSON.parse(o.result || 'null'); } catch {}
            return res.json({ opname: { ...o, product_ids: ids, product_names: nama }, rows: hasil?.rows || [], hasil });
        }
        const rows = await susunOpname(qPool, o);
        // Stok produk ini bergerak setelah opname dimulai (terjual, barang
        // masuk)? Hitungan yang sudah di-scan bisa jadi tidak cocok lagi.
        let gerak = 0;
        if (ids.length) {
            const ph = ids.map((_, i) => `$${i + 2}`).join(',');
            const g = await dbGet(`SELECT COUNT(*)::int AS n FROM stock_movements
                                    WHERE created_at > $1 AND product_id IN (${ph})`, [o.created_at, ...ids]);
            gerak = Number(g?.n || 0);
        }
        res.json({ opname: { ...o, product_ids: ids, product_names: nama }, rows, gerak_sejak_mulai: gerak });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

async function ubahHitungan(o, v, { delta, set }, username) {
    const k = [o.id, v.product_id, v.size, v.color, v.variant_type];
    if (set !== undefined) {
        await dbRun(`INSERT INTO stock_opname_counts (opname_id, product_id, size, color, variant_type, qty, updated_by, updated_at)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
                     ON CONFLICT (opname_id, product_id, size, color, variant_type)
                     DO UPDATE SET qty = $6, updated_by = $7, updated_at = NOW()`, [...k, set, username]);
    } else {
        // Satu UPDATE atomik — dua HP scan barang yang sama bersamaan tetap
        // terhitung dua.
        await dbRun(`INSERT INTO stock_opname_counts (opname_id, product_id, size, color, variant_type, qty, updated_by, updated_at)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
                     ON CONFLICT (opname_id, product_id, size, color, variant_type)
                     DO UPDATE SET qty = GREATEST(0, stock_opname_counts.qty + $8), updated_by = $7, updated_at = NOW()`,
            [...k, Math.max(0, delta), username, delta]);
    }
    const r = await dbGet(`SELECT qty FROM stock_opname_counts
                            WHERE opname_id=$1 AND product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`, k);
    return Number(r?.qty || 0);
}

// POST /api/stock-opname/:id/scan — { code, delta } (delta default 1; -1 = batalkan scan terakhir).
app.post('/api/stock-opname/:id/scan', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const o = await ambilOpname(req.params.id);
        if (!o) return res.status(404).json({ error: 'Opname tidak ditemukan' });
        if (o.status !== 'open') return res.status(400).json({ error: 'Opname ini sudah ditutup.' });
        const delta = req.body?.delta === undefined ? 1 : parseInt(req.body.delta, 10);
        if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 999)
            return res.status(400).json({ error: 'Jumlah tidak valid' });
        const r = await bacaBarcode(req.body?.code);
        if (r.error) return res.status(r.status).json({ error: r.error });
        if (!opnameProductIds(o).includes(Number(r.data.product_id)))
            return res.status(400).json({ error: `${r.data.product_name} bukan bagian opname ini. Sisihkan dulu, hitung di opname produknya.`, bukan_bagian: true });
        const v = { product_id: r.data.product_id, size: r.data.size, color: r.data.color, variant_type: r.invVariantType };
        const qty = await ubahHitungan(o, v, { delta }, req.user.username);
        res.json({ ...v, code: r.data.code, product_name: r.data.product_name, dihitung: qty });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/stock-opname/:id/count — isi angka langsung (barang tanpa label /
// koreksi salah scan). Body { product_id, size, color, variant_type, qty }.
app.put('/api/stock-opname/:id/count', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const o = await ambilOpname(req.params.id);
        if (!o) return res.status(404).json({ error: 'Opname tidak ditemukan' });
        if (o.status !== 'open') return res.status(400).json({ error: 'Opname ini sudah ditutup.' });
        const { product_id, size, color, variant_type } = req.body || {};
        const qty = parseInt(req.body?.qty, 10);
        if (!Number.isInteger(qty) || qty < 0 || qty > 99999) return res.status(400).json({ error: 'Jumlah tidak valid' });
        if (!opnameProductIds(o).includes(Number(product_id))) return res.status(400).json({ error: 'Produk ini bukan bagian opname ini.' });
        const inv = await dbGet(`SELECT 1 FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4`,
            [product_id, size, color, variant_type]);
        if (!inv) return res.status(400).json({ error: 'Varian tidak ditemukan di inventori.' });
        const v = { product_id: Number(product_id), size, color, variant_type };
        res.json({ ...v, dihitung: await ubahHitungan(o, v, { set: qty }, req.user.username) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/stock-opname/:id/apply — ADMIN saja. Stok tiap varian produk
// terpilih diset ke (hitungan - belum dikirim). Dihitung ulang DI DALAM
// transaksi dengan baris inventori dikunci, jadi angka yang diterapkan adalah
// angka saat itu, bukan angka di layar admin beberapa menit lalu.
app.post('/api/stock-opname/:id/apply', requireAuth(), async (req, res) => {
    try {
        if (req.user.role !== 'admin') return res.status(403).json({ error: 'Hanya admin yang bisa menerapkan hasil opname.' });
        const hasil = await withTransaction(async (client) => {
            const q = async (sql, params) => (await client.query(sql, params)).rows;
            const o = (await q('SELECT * FROM stock_opnames WHERE id = $1 FOR UPDATE', [parseInt(req.params.id, 10) || 0]))[0];
            if (!o) { const e = new Error('Opname tidak ditemukan'); e.status = 404; throw e; }
            if (o.status !== 'open') { const e = new Error('Opname ini sudah ditutup.'); e.status = 400; throw e; }
            const ids = opnameProductIds(o);
            if (ids.length) {
                const ph = ids.map((_, i) => `$${i + 1}`).join(',');
                await q(`SELECT stock FROM inventory WHERE product_id IN (${ph}) FOR UPDATE`, ids);
            }
            const rows = await susunOpname(q, o);
            const diubah = [], terpenuhi = [];
            for (const r of rows) {
                if (r.stok_baru === r.stok_sistem) continue;
                const v = { product_id: r.product_id, size: r.size, color: r.color, variant_type: r.variant_type };
                await q(`UPDATE inventory SET stock = $5 WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4`,
                    [v.product_id, v.size, v.color, v.variant_type, r.stok_baru]);
                const note = `[Stock Opname #${o.id}] dihitung ${r.dihitung}` +
                    (r.belum_kirim ? `, ${r.belum_kirim} milik pesanan belum dikirim` : '');
                await q(`INSERT INTO stock_movements
                         (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, admin_user)
                         VALUES ($1,$2,$3,$4,'manual_set',$5,$6,$7,$8,$9)`,
                    [v.product_id, v.size, v.color, v.variant_type, r.stok_baru - r.stok_sistem, r.stok_sistem, r.stok_baru, note, req.user.username]);
                if (r.stok_baru > r.stok_sistem) {
                    const alok = await alokasiPreOrderFifo(client, v, r.stok_baru, req.user.username);
                    terpenuhi.push(...alok.fulfilled);
                    r.stok_final = alok.stockFinal;
                }
                diubah.push(r);
            }
            const ringkas = {
                varian: rows.length, diubah: diubah.length,
                tambah_pcs: diubah.reduce((s, r) => s + Math.max(0, r.stok_baru - r.stok_sistem), 0),
                kurang_pcs: diubah.reduce((s, r) => s + Math.max(0, r.stok_sistem - r.stok_baru), 0),
                fulfilled_pos: [...new Set(terpenuhi)],
            };
            await q(`UPDATE stock_opnames SET status = 'applied', closed_by = $2, closed_at = NOW(), result = $3 WHERE id = $1`,
                [o.id, req.user.username, JSON.stringify({ ...ringkas, rows })]);
            return ringkas;
        });
        invalidateCache('inventory');
        let msg = `Opname diterapkan: ${hasil.diubah} varian dikoreksi (+${hasil.tambah_pcs} / -${hasil.kurang_pcs} pcs)`;
        if (hasil.fulfilled_pos.length) msg += ` · ${hasil.fulfilled_pos.length} Pre-Order terpenuhi: ${hasil.fulfilled_pos.join(', ')}`;
        res.json({ message: msg, ...hasil });
    } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// POST /api/stock-opname/:id/cancel — buang opname tanpa mengubah stok.
app.post('/api/stock-opname/:id/cancel', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const o = await ambilOpname(req.params.id);
        if (!o) return res.status(404).json({ error: 'Opname tidak ditemukan' });
        if (o.status !== 'open') return res.status(400).json({ error: 'Opname ini sudah ditutup.' });
        await dbRun(`UPDATE stock_opnames SET status = 'cancelled', closed_by = $2, closed_at = NOW() WHERE id = $1`,
            [o.id, req.user.username]);
        res.json({ message: 'Opname dibatalkan, stok tidak berubah.' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/inventory/reservations — pending orders per varian (for Grid View "reserved" badge)
// "Reserved" = orders that are NOT yet shipped/done/cancelled — i.e. still occupy stock conceptually.
// Returns map keyed by `${product_id}__${size}__${color}__${variant_type}` so frontend can lookup O(1).
app.get('/api/inventory/reservations', requireAuth(), async (req, res) => {
    try {
        const rows = await dbAll(
            `SELECT oi.product_id, oi.size, oi.color, oi.variant_type,
                    SUM(oi.quantity)::int AS reserved_qty,
                    COUNT(DISTINCT o.id)::int AS order_count,
                    COALESCE(SUM(oi.quantity) FILTER (WHERE oi.is_po = TRUE AND oi.po_fulfilled = FALSE), 0)::int AS po_qty,
                    json_agg(json_build_object(
                        'order_id', o.id,
                        'order_code', o.order_code,
                        'customer_name', o.customer_name,
                        'qty', oi.quantity,
                        'order_status', o.order_status,
                        'is_po', oi.is_po,
                        'po_fulfilled', oi.po_fulfilled,
                        'created_at', o.created_at
                    ) ORDER BY o.created_at DESC) AS buyers
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             WHERE o.order_status IN ('waiting_payment','confirmed','bordir','packed')
             GROUP BY oi.product_id, oi.size, oi.color, oi.variant_type`,
            []
        );
        const map = {};
        for (const r of rows) {
            const key = `${r.product_id}__${r.size}__${r.color}__${r.variant_type}`;
            map[key] = {
                reserved_qty: r.reserved_qty,
                order_count: r.order_count,
                po_qty: r.po_qty,
                buyers: r.buyers
            };
        }
        res.json(map);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/pre-orders — semua line yang masih MENUNGGU dipenuhi (PO katalog + Custom),
// untuk menu Pre-Order. Diurutkan FIFO (tertua dulu). Frontend menghitung umur dari created_at.
app.get('/api/pre-orders', requireAuth(), async (req, res) => {
    try {
        const rows = await dbAll(
            `SELECT oi.id AS item_id, oi.order_id, oi.product_id, oi.size, oi.color, oi.variant_type,
                    oi.quantity, oi.is_po, oi.is_custom_size, oi.is_custom_product, oi.po_fulfilled, oi.price,
                    o.order_code, o.customer_name, o.customer_phone, o.order_source,
                    o.payment_status, o.order_status, o.created_at,
                    COALESCE(oi.custom_product_name, p.name) AS product_name,
                    inv.stock AS variant_stock,
                    CASE WHEN oi.is_custom_product THEN 'custom_product'
                         WHEN oi.is_custom_size THEN 'custom'
                         ELSE 'catalog' END AS po_type
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             LEFT JOIN products p ON p.id = oi.product_id
             LEFT JOIN inventory inv ON inv.product_id = oi.product_id AND inv.size = oi.size
                  AND inv.color = oi.color AND inv.variant_type = oi.variant_type
             WHERE (oi.is_po = TRUE OR oi.is_custom_size = TRUE OR oi.is_custom_product = TRUE)
               AND oi.po_fulfilled = FALSE
               -- Order yang sudah tamat tidak boleh nyangkut di antrean "menunggu
               -- dipenuhi": barangnya sudah keluar, dan endpoint fulfill-po memang
               -- menolak order shipped/done/cancelled — jadi barisnya tak akan pernah
               -- bisa dibereskan dari sini (baris hantu). Ini jaring pengaman untuk
               -- data lama; sumber masalahnya sudah ditutup di confirm-payment.
               AND o.order_status NOT IN ('cancelled', 'shipped', 'done')
             ORDER BY o.created_at ASC, oi.id ASC`,
            []
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/inventory/variant/history — riwayat stok + pembeli per varian spesifik
app.get('/api/inventory/variant/history', requireAuth(), async (req, res) => {
    try {
        const { product_id, color, size, variant_type } = req.query;
        if (!product_id || !color || !size || !variant_type)
            return res.status(400).json({ error: 'Query tidak lengkap: butuh product_id, color, size, variant_type' });

        const movements = await dbAll(
            `SELECT * FROM stock_movements
             WHERE product_id=$1 AND color=$2 AND size=$3 AND variant_type=$4
             ORDER BY created_at DESC LIMIT 50`,
            [product_id, color, size, variant_type]
        );

        const buyers = await dbAll(
            `SELECT o.customer_name, o.customer_phone, o.order_code, o.order_source,
                    o.payment_status, o.order_status, o.created_at, o.payment_method,
                    oi.quantity, oi.price
             FROM order_items oi
             JOIN orders o ON o.id = oi.order_id
             WHERE oi.product_id=$1 AND oi.color=$2 AND oi.size=$3 AND oi.variant_type=$4
               AND o.order_status != 'cancelled'
               AND o.payment_status = 'paid'
             ORDER BY o.created_at DESC LIMIT 50`,
            [product_id, color, size, variant_type]
        );

        // Pergerakan "Terjual" ditautkan ke ordernya supaya riwayat bisa langsung
        // membuka detail pesanan (permintaan James 18 Sep: tidak perlu salin kode
        // order). order_id baru diisi sejak pertengahan 2026; pergerakan lama
        // hanya punya kode order di catatan ("Order WS-..."), jadi dicocokkan
        // lewat kode itu sebagai cadangan.
        const kodeDariNote = (n) => { const m = /(WS-[A-Z0-9]+(?:-[A-Z0-9]+)*)/i.exec(String(n || '')); return m ? m[1] : null; };
        const ids = [...new Set(movements.filter(m => m.order_id).map(m => Number(m.order_id)))];
        const kodes = [...new Set(movements.filter(m => !m.order_id).map(m => kodeDariNote(m.note)).filter(Boolean))];
        const petaId = new Map(), petaKode = new Map();
        if (ids.length) {
            const rows = await dbAll(`SELECT id, order_code, customer_name FROM orders WHERE id IN (${ids.map((_, i) => '$' + (i + 1)).join(',')})`, ids);
            rows.forEach(r => petaId.set(Number(r.id), r));
        }
        if (kodes.length) {
            const rows = await dbAll(`SELECT id, order_code, customer_name FROM orders WHERE order_code IN (${kodes.map((_, i) => '$' + (i + 1)).join(',')})`, kodes);
            rows.forEach(r => petaKode.set(r.order_code, r));
        }
        for (const m of movements) {
            const o = m.order_id ? petaId.get(Number(m.order_id)) : petaKode.get(kodeDariNote(m.note));
            m.order_ref = o ? { id: o.id, order_code: o.order_code, customer_name: o.customer_name } : null;
        }

        res.json({ movements, buyers });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── RIWAYAT PERGERAKAN STOK ──────────────────────────────────────────────────
// Semua pergerakan barang sudah dicatat di `stock_movements` sejak awal, tapi
// sebelumnya hanya bisa dilihat per-varian lewat Grid View. Layar ini membacanya
// sebagai SATU daftar berurutan waktu, supaya pertanyaan "terakhir input stok
// kapan" bisa dijawab tanpa membuka varian satu per satu.
//
// ⚠️ WAJIB terdaftar SEBELUM '/api/inventory/:product_id' — kalau tidak, request
// ke /movements tertangkap sebagai product_id = "movements". Lihat
// [[debug-express-route-order]] dan test/route-order.test.js.

// Kelompok jenis pergerakan. Nama teknisnya ada 11 dan tidak berarti apa-apa buat
// admin; dikelompokkan jadi 4 laci yang sesuai cara orang gudang berpikir.
const GERAK_KELOMPOK = {
    masuk:   ['receive', 'receive_reject'],
    jual:    ['order_out', 'exchange_replacement_out', 'test_out'],
    koreksi: ['manual_set', 'order_edit_adjust', 'reject_to_normal'],
    retur:   ['order_cancel_restore', 'exchange_return_in', 'test_return'],
};

// GET /api/inventory/movements?jenis=&from=&to=&limit=&offset=
app.get('/api/inventory/movements', requireMenu('inventory'), async (req, res) => {
    try {
        const params = [];
        const where = [];

        const jenis = String(req.query.jenis || '').trim();
        if (jenis && jenis !== 'semua') {
            const tipe = GERAK_KELOMPOK[jenis];
            if (!tipe) return res.status(400).json({ error: 'Jenis pergerakan tidak dikenal' });
            // Placeholder satuan, bukan ANY(...::text[]) — pg-mem tidak mendukung
            // bentuk array itu, dan endpoint yang tak bisa diuji sama saja dengan
            // endpoint yang tak terjaga.
            const ph = tipe.map(t => { params.push(t); return '$' + params.length; });
            where.push(`m.movement_type IN (${ph.join(',')})`);
        }
        const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
        // Batas atas inklusif sampai akhir hari — created_at bertipe timestamp, jadi
        // `<= '2026-08-31'` akan membuang seluruh pergerakan hari itu.
        if (isDate(req.query.from)) { params.push(req.query.from + ' 00:00:00'); where.push(`m.created_at >= $${params.length}`); }
        if (isDate(req.query.to))   { params.push(req.query.to + ' 23:59:59.999'); where.push(`m.created_at <= $${params.length}`); }

        const pid = parseInt(req.query.product_id, 10);
        if (Number.isInteger(pid)) { params.push(pid); where.push(`m.product_id = $${params.length}`); }

        const kondisi = where.length ? 'WHERE ' + where.join(' AND ') : '';
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
        const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

        const hitung = await dbGet(
            `SELECT COUNT(*)::int AS n FROM stock_movements m ${kondisi}`, params);

        const rows = await dbAll(
            `SELECT m.id, m.product_id, m.size, m.color, m.variant_type, m.movement_type,
                    m.quantity_change, m.quantity_before, m.quantity_after, m.note,
                    m.order_id, m.admin_user, m.created_at, m.is_reject,
                    p.name AS product_name, p.category,
                    o.order_code, o.customer_name
               FROM stock_movements m
               LEFT JOIN products p ON p.id = m.product_id
               LEFT JOIN orders o ON o.id = m.order_id
               ${kondisi}
              ORDER BY m.created_at DESC, m.id DESC
              -- limit & offset ditempel langsung: keduanya sudah lewat parseInt +
              -- clamp di atas, jadi mustahil membawa apa pun selain bilangan bulat.
              LIMIT ${limit} OFFSET ${offset}`, params);

        // Pertanyaan yang jadi alasan layar ini dibuat, dijawab langsung di kepala
        // halaman — bukan disuruh cari sendiri di daftar. SENGAJA tidak ikut
        // filter: "terakhir barang masuk" harus tetap benar walau admin sedang
        // melihat laci Penjualan.
        const ph2 = GERAK_KELOMPOK.masuk.map((_, i) => '$' + (i + 1));
        const terakhirMasuk = await dbGet(
            `SELECT m.created_at, m.admin_user, m.quantity_change, m.size, m.color, m.variant_type,
                    p.name AS product_name
               FROM stock_movements m
               LEFT JOIN products p ON p.id = m.product_id
              WHERE m.movement_type IN (${ph2.join(',')})
              ORDER BY m.created_at DESC, m.id DESC LIMIT 1`, GERAK_KELOMPOK.masuk);

        res.json({ rows, total: hitung ? hitung.n : 0, limit, offset, last_receive: terakhirMasuk || null });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/inventory/:product_id', async (req, res) => {
    try {
        // GANTI: ? → $1
        const rows = await dbAll(
            'SELECT * FROM inventory WHERE product_id = $1 ORDER BY color, variant_type, size',
            [req.params.product_id]);
        // ?for_order=<id> — layar edit item sebuah pesanan. Tanpa ini, pesanan yang
        // sedang diedit melihat TAHANANNYA SENDIRI sebagai saingan dan varian yang
        // sudah jadi miliknya terlihat habis.
        const untukOrder = parseInt(req.query.for_order, 10);
        res.json(await lampirkanKetersediaan(rows, Number.isInteger(untukOrder) ? untukOrder : null));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/inventory/:product_id/check', async (req, res) => {
    try {
        const { size, color, type } = req.query;
        // GANTI: ? → $1,$2,$3,$4
        const row = await dbGet(
            'SELECT stock FROM inventory WHERE product_id = $1 AND size = $2 AND color = $3 AND variant_type = $4',
            [req.params.product_id, size, color, type]
        );
        if (!row) return res.json({ available: 0, stock_fisik: 0, held: 0 });
        // `available` sudah dikurangi barang yang sedang ditahan pesanan lain yang
        // menunggu bayar — inilah yang mencegah dua pembeli memesan potongan
        // terakhir yang sama (kasus WS-WA-20260903-8151).
        const held = (await tahananVarian([{ product_id: req.params.product_id, size, color, variant_type: type }]))
            .get(`${req.params.product_id}|${size}|${color}|${type || 'null'}`) || 0;
        const fisik = Number(row.stock || 0);
        res.json({ available: Math.max(0, fisik - held), stock_fisik: fisik, held });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/inventory/receive — terima stok dari penjahit, support normal & reject
// ── Alokasi Pre-Order FIFO ────────────────────────────────────────────────────
// Dipanggil di DALAM transaksi setiap kali stok NORMAL suatu varian BERTAMBAH:
// terima stok, edit satuan ke atas, bulk add/set ke atas. Dulu hanya di terima
// stok, sehingga "Kembali dari Event" (bulk add) meninggalkan PO lunas
// menggantung padahal barangnya sudah di rak (kasus 17 Sep, Minna
// charcoal-grey/panjang/S untuk WS-WA-20260903-8151).
//
// Aturan (disepakati dengan James):
//   • Hanya PO yang LUNAS & tidak dibatalkan (jangan kunci stok untuk order
//     yang mungkin tak pernah bayar).
//   • FIFO ketat menurut tanggal order, tertua dulu.
//   • Utuh per baris: PO dipenuhi hanya kalau seluruh qty-nya muat; kalau tidak,
//     BERHENTI (jangan lompat ke PO yang lebih kecil, menjaga urutan).
// Memenuhi = potong stok sekarang + po_fulfilled=TRUE; admin mengemas manual
// (gate Kemas lepas begitu po_fulfilled). Mengembalikan kode order yang
// terpenuhi dan stok akhir.
async function alokasiPreOrderFifo(client, v, stokSekarang, username) {
    const fulfilled = [];
    let stockFinal = stokSekarang;
    if (stockFinal <= 0) return { fulfilled, stockFinal };
    const poRes = await client.query(
        `SELECT oi.id, oi.quantity, oi.order_id, o.order_code
           FROM order_items oi JOIN orders o ON o.id = oi.order_id
          WHERE oi.product_id=$1 AND oi.size=$2 AND oi.color=$3 AND oi.variant_type=$4
            AND oi.is_po = TRUE AND oi.po_fulfilled = FALSE
            AND o.payment_status = 'paid' AND o.order_status <> 'cancelled'
          ORDER BY o.created_at ASC, oi.id ASC`,
        [v.product_id, v.size, v.color, v.variant_type]
    );
    // Tidak perlu FOR UPDATE di sini: semua pemanggil sudah mengunci baris
    // inventory varian ini (FOR UPDATE) sebelum memanggil, dan jalur lain yang
    // menyentuh po_fulfilled (confirm-payment) juga mengunci baris yang sama
    // lebih dulu. Baris inventory itulah titik serialisasinya.
    for (const po of poRes.rows) {
        const need = parseInt(po.quantity);
        if (stockFinal < need) break;            // utuh per baris, FIFO ketat
        const sb = stockFinal;
        stockFinal -= need;
        await client.query(
            `UPDATE inventory SET stock = stock - $1::int WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`,
            [need, v.product_id, v.size, v.color, v.variant_type]
        );
        await client.query(`UPDATE order_items SET po_fulfilled = TRUE WHERE id = $1`, [po.id]);
        await client.query(
            `INSERT INTO stock_movements
             (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
             VALUES ($1,$2,$3,$4,'order_out',$5,$6,$7,$8,$9,$10)`,
            [v.product_id, v.size, v.color, v.variant_type, -need, sb, stockFinal,
             `PO terpenuhi ${po.order_code}`, po.order_id, username]
        );
        fulfilled.push(po.order_code);
    }
    return { fulfilled, stockFinal };
}

// Satu jalur "terima stok" untuk SEMUA pintu masuk (form satuan & hasil scan),
// supaya pencatatan riwayat dan alokasi Pre-Order FIFO tidak pernah berbeda.
// Wajib dipanggil di dalam withTransaction. Atomic: kunci baris → baca →
// tambah → catat movement → penuhi PO.
async function terimaStokDalam(client, { product_id, size, color, variant_type, qty, isReject, note }, username) {
    const curRes = await client.query(
        'SELECT stock, stock_reject FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
        [product_id, size, color, variant_type]
    );
    const cur = curRes.rows[0];
    const normalBefore = cur ? parseInt(cur.stock || 0) : 0;
    const rejectBefore = cur ? parseInt(cur.stock_reject || 0) : 0;
    const before = isReject ? rejectBefore : normalBefore;
    const after  = before + qty;

    if (isReject) {
        await client.query(
            `INSERT INTO inventory (product_id, size, color, variant_type, stock, stock_reject) VALUES ($1,$2,$3,$4,0,$5)
             ON CONFLICT(product_id, size, color, variant_type) DO UPDATE SET stock_reject = $6`,
            [product_id, size, color, variant_type, after, after]
        );
    } else {
        await client.query(
            `INSERT INTO inventory (product_id, size, color, variant_type, stock, stock_reject) VALUES ($1,$2,$3,$4,$5,0)
             ON CONFLICT(product_id, size, color, variant_type) DO UPDATE SET stock = $6`,
            [product_id, size, color, variant_type, after, after]
        );
    }
    await client.query(
        `INSERT INTO stock_movements
         (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, admin_user, is_reject)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [product_id, size, color, variant_type, isReject ? 'receive_reject' : 'receive',
         qty, before, after, note || (isReject ? 'Terima stok reject' : 'Terima stok baru'),
         username, isReject]
    );

    // Alokasi Pre-Order FIFO: lihat alokasiPreOrderFifo(). Stok reject tidak
    // pernah memenuhi PO.
    let fulfilledPOs = [], stockFinal = after;
    if (!isReject) {
        const alok = await alokasiPreOrderFifo(client, { product_id, size, color, variant_type }, after, username);
        fulfilledPOs = alok.fulfilled; stockFinal = alok.stockFinal;
    }
    return { before, after, fulfilledPOs, stockFinal };
}

app.post('/api/inventory/receive', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const { product_id, size, color, variant_type, quantity, note, stock_type } = req.body;
        if (!product_id || !size || !color || !variant_type)
            return res.status(400).json({ error: 'Data tidak lengkap' });
        const qty = parseInt(quantity);
        if (!qty || qty <= 0)
            return res.status(400).json({ error: 'Jumlah harus lebih dari 0' });

        const isReject = stock_type === 'reject';
        const result = await withTransaction(client => terimaStokDalam(client,
            { product_id, size, color, variant_type, qty, isReject, note }, req.user.username));

        invalidateCache('inventory');
        const fulfilled = result.fulfilledPOs || [];
        let msg = isReject ? 'Stok reject ditambahkan' : 'Stok berhasil ditambahkan';
        if (fulfilled.length) msg += ` · ${fulfilled.length} Pre-Order terpenuhi (siap dikirim): ${fulfilled.join(', ')}`;
        res.json({ message: msg, before: result.before, after: result.after, stock_final: result.stockFinal,
                   fulfilled_pos: fulfilled, added: qty, stock_type: isReject ? 'reject' : 'normal' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/inventory/reject-to-normal — ubah stok reject menjadi stok normal
app.put('/api/inventory/reject-to-normal', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const { product_id, size, color, variant_type, quantity } = req.body;
        if (!product_id || !size || !color || !variant_type)
            return res.status(400).json({ error: 'Data tidak lengkap' });
        const qty = parseInt(quantity);
        if (!qty || qty <= 0) return res.status(400).json({ error: 'Jumlah harus lebih dari 0' });

        // Atomic: lock row → validate → swap reject↔normal → log movement
        const result = await withTransaction(async (client) => {
            const curRes = await client.query(
                'SELECT stock, stock_reject FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                [product_id, size, color, variant_type]
            );
            const cur = curRes.rows[0];
            if (!cur) { const e = new Error('Varian tidak ditemukan'); e.status = 404; throw e; }

            const rejectBefore = parseInt(cur.stock_reject || 0);
            if (qty > rejectBefore) { const e = new Error(`Stok reject hanya ${rejectBefore}`); e.status = 400; throw e; }

            const normalBefore = parseInt(cur.stock || 0);
            const rejectAfter  = rejectBefore - qty;
            const normalAfter  = normalBefore + qty;

            await client.query(
                'UPDATE inventory SET stock=$1, stock_reject=$2 WHERE product_id=$3 AND size=$4 AND color=$5 AND variant_type=$6',
                [normalAfter, rejectAfter, product_id, size, color, variant_type]
            );
            await client.query(
                `INSERT INTO stock_movements
                 (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, admin_user, is_reject)
                 VALUES ($1,$2,$3,$4,'reject_to_normal',$5,$6,$7,$8,$9,$10)`,
                [product_id, size, color, variant_type, qty, normalBefore, normalAfter,
                 `Diubah reject→normal: ${qty} unit (reject ${rejectBefore}→${rejectAfter})`, req.user.username, false]
            );
            return { normalAfter, rejectAfter };
        });

        invalidateCache('inventory');
        res.json({ message: `${qty} stok diubah dari reject ke normal`, normal_after: result.normalAfter, reject_after: result.rejectAfter });
    } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// Whitelist alasan perubahan manual stok. Disertakan ke note (format "[Reason]" /
// "[Reason] free-text") supaya history audit jelas, bukan generik "Update manual stok".
const STOCK_REASONS = [
    'Stock Opname Awal',
    'Koreksi Salah Input',
    'Penyesuaian Stok Fisik',
    'Barang Hilang/Rusak',
    // Barang yang dibawa keluar untuk event/pameran. Fisiknya tidak ada di gudang,
    // jadi stoknya memang harus turun — kalau tidak, website menjual barang yang
    // sedang ada di koper. Dipisah dari 'Penyesuaian Stok Fisik' supaya saat pulang
    // daftar yang harus dikembalikan bisa ditarik utuh dari layar Riwayat
    // (saring Koreksi + rentang tanggalnya).
    'Dibawa ke Event',
    'Kembali dari Event',
    'Lainnya'
];
function buildStockNote(reason, freeText, fallback = 'Koreksi Salah Input') {
    const r = STOCK_REASONS.includes(reason) ? reason : fallback;
    const ft = (typeof freeText === 'string' ? freeText.trim() : '').slice(0, 200);
    return ft ? `[${r}] ${ft}` : `[${r}]`;
}

// PUT /api/inventory/single — update stok manual, log ke stock_movements
app.put('/api/inventory/single', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const { product_id, size, color, variant_type, stock, reason, note } = req.body;
        const after = parseInt(stock);
        if (isNaN(after) || after < 0) return res.status(400).json({ error: 'Nilai stok tidak valid' });
        const finalNote = buildStockNote(reason, note);

        // Atomic: lock row → read current → upsert → log movement (only if changed)
        const before = await withTransaction(async (client) => {
            const curRes = await client.query(
                'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                [product_id, size, color, variant_type]
            );
            const cur = curRes.rows[0];
            const beforeVal = cur ? parseInt(cur.stock) : 0;

            await client.query(
                `INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES ($1,$2,$3,$4,$5)
                 ON CONFLICT(product_id, size, color, variant_type) DO UPDATE SET stock = $6`,
                [product_id, size, color, variant_type, after, after]
            );
            if (beforeVal !== after) {
                await client.query(
                    `INSERT INTO stock_movements
                     (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, admin_user)
                     VALUES ($1,$2,$3,$4,'manual_set',$5,$6,$7,$8,$9)`,
                    [product_id, size, color, variant_type, after - beforeVal, beforeVal, after, finalNote, req.user.username]
                );
            }
            // Stok bertambah -> PO lunas yang menunggu varian ini dipenuhi FIFO.
            const alok = after > beforeVal
                ? await alokasiPreOrderFifo(client, { product_id, size, color, variant_type }, after, req.user.username)
                : { fulfilled: [], stockFinal: after };
            return { beforeVal, ...alok };
        });

        invalidateCache('inventory');
        let msg = 'Stok diperbarui';
        if (before.fulfilled.length) msg += ` · ${before.fulfilled.length} Pre-Order terpenuhi (siap dikirim): ${before.fulfilled.join(', ')}`;
        res.json({ message: msg, before: before.beforeVal, after, stock_final: before.stockFinal, fulfilled_pos: before.fulfilled });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/inventory/bulk — apply same operation (set/add/subtract) to multiple
// variants at once. All in one transaction, all-or-nothing. Logs one movement
// per changed cell. Cell list capped at 200 for safety.
app.post('/api/inventory/bulk', requireMenu('inventory','edit'), async (req, res) => {
    try {
        const { operation, value, cells, reason, note } = req.body;
        if (!['set', 'add', 'subtract'].includes(operation))
            return res.status(400).json({ error: 'Operation harus set/add/subtract' });
        const num = parseInt(value);
        if (isNaN(num) || num < 0) return res.status(400).json({ error: 'Nilai tidak valid' });
        if (!Array.isArray(cells) || cells.length === 0) return res.status(400).json({ error: 'Pilih minimal 1 cell' });
        if (cells.length > 200) return res.status(400).json({ error: 'Maksimal 200 cell sekaligus' });
        // Bulk WAJIB ada reason yg valid (sengaja strict — bulk = perubahan masif → audit penting)
        if (!STOCK_REASONS.includes(reason)) return res.status(400).json({ error: 'Alasan perubahan stok wajib dipilih' });

        const opLabel = operation === 'set' ? `→ ${num}` : operation === 'add' ? `+${num}` : `−${num}`;
        const noteFinal = `[${reason}] Bulk ${operation}: ${opLabel}${note ? ' · ' + note : ''}`;

        const results = await withTransaction(async (client) => {
            const out = [];
            for (const cell of cells) {
                const { product_id, size, color, variant_type } = cell;
                if (!product_id || !size || !color || !variant_type) continue;

                const curRes = await client.query(
                    'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                    [product_id, size, color, variant_type]
                );
                const cur = curRes.rows[0];
                const before = cur ? parseInt(cur.stock) : 0;
                let after;
                if (operation === 'set')      after = num;
                else if (operation === 'add') after = before + num;
                else                          after = Math.max(0, before - num);

                await client.query(
                    `INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES ($1,$2,$3,$4,$5)
                     ON CONFLICT(product_id, size, color, variant_type) DO UPDATE SET stock = $6`,
                    [product_id, size, color, variant_type, after, after]
                );
                if (before !== after) {
                    await client.query(
                        `INSERT INTO stock_movements
                         (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, admin_user)
                         VALUES ($1,$2,$3,$4,'manual_set',$5,$6,$7,$8,$9)`,
                        [product_id, size, color, variant_type, after - before, before, after, noteFinal, req.user.username]
                    );
                }
                // Stok bertambah -> PO lunas yang menunggu varian ini dipenuhi FIFO.
                const alok = after > before
                    ? await alokasiPreOrderFifo(client, { product_id, size, color, variant_type }, after, req.user.username)
                    : { fulfilled: [], stockFinal: after };
                out.push({ product_id, size, color, variant_type, before, after, changed: before !== after,
                           stock_final: alok.stockFinal, fulfilled_pos: alok.fulfilled });
            }
            return out;
        });

        invalidateCache('inventory');
        const changed = results.filter(r => r.changed).length;
        const terpenuhi = [...new Set(results.flatMap(r => r.fulfilled_pos))];
        let msg = `${changed} dari ${results.length} stok diperbarui`;
        if (terpenuhi.length) msg += ` · ${terpenuhi.length} Pre-Order terpenuhi (siap dikirim): ${terpenuhi.join(', ')}`;
        res.json({ message: msg, results, fulfilled_pos: terpenuhi });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// NOTE: legacy `PUT /api/inventory` dihapus (22 Mei) — dead code, tidak dipakai
// dashboard, dan berbahaya: tanpa transaksi/FOR UPDATE, tanpa log stock_movements,
// tanpa validasi (stok negatif bisa masuk). Pakai /api/inventory/single atau /bulk.

// ── STATS ─────────────────────────────────────────────────────────────────────

app.get('/api/stats/overview', requireAuth(), async (req, res) => {
    try {
        const totalProducts = await dbGet("SELECT COUNT(*) as count FROM products WHERE status != 'draft' AND is_active = TRUE");
        const totalOrders = await dbGet("SELECT COUNT(*) as count FROM orders WHERE order_status != 'cancelled'");
        const cancelledOrders = await dbGet("SELECT COUNT(*) as count FROM orders WHERE order_status = 'cancelled'");
        // Notif "Pesanan Baru" = order NORMAL menunggu bayar. Kecualikan cancelled +
// status TRIAL (test_sent/pending_pay/return) — trial punya badge Temporary Order
// sendiri, kalau ikut kehitung di sini jadi dobel (bug notif +1, kasus #93 size_trial).
const pendingOrders = await dbGet("SELECT COUNT(*) as count FROM orders WHERE payment_status = 'pending' AND order_status NOT IN ('cancelled','test_sent','test_pending_pay','test_pending_return')");
        const paidOrders = await dbGet("SELECT COUNT(*) as count FROM orders WHERE payment_status = 'paid' AND order_status != 'cancelled'");
        const doneOrders = await dbGet("SELECT COUNT(*) as count FROM orders WHERE order_status = 'done'");
        // Uang masuk: order PAID yang TIDAK dibatalkan — TAPI order event hanya
        // dihitung kalau partnernya sudah melunasi tagihan. Sebelum ini, uang yang
        // masih di tangan partner ikut terhitung sebagai uang masuk (dan akan
        // terhitung dua kali begitu partner membayar).
        const totalRevenue = await dbGet(
            `SELECT COALESCE(SUM(o.total_amount),0) AS total
               FROM orders o ${CASH_JOIN}
              WHERE o.payment_status = 'paid' AND o.order_status <> 'cancelled'
                AND (o.order_source <> 'collaboration_event' OR pinv.id IS NOT NULL)`);
        // Piutang partner: sudah dijual & dibayar pembeli, uangnya masih di partner.
        const piutangPartner = await dbGet(
            `SELECT COALESCE(SUM(o.total_amount),0) AS total, COUNT(*)::int AS orders
               FROM orders o ${CASH_JOIN}
              WHERE o.payment_status = 'paid' AND o.order_status <> 'cancelled'
                AND o.order_source = 'collaboration_event' AND pinv.id IS NULL`);
        const lowStock = await dbGet(
            `SELECT COUNT(*) as count FROM inventory i
               JOIN products p ON p.id = i.product_id
              WHERE i.stock < 5 AND i.stock >= 0 AND p.is_active = TRUE`);
        const byCategory = await dbAll("SELECT category, COUNT(*) as count FROM products WHERE is_active = TRUE GROUP BY category");

        const monthlyOrders = await dbAll(`
            SELECT TO_CHAR(created_at, 'YYYY-MM') as month, 
                   COUNT(*) FILTER (WHERE order_status != 'cancelled') as orders,
                   COALESCE(SUM(CASE WHEN payment_status='paid' AND order_status != 'cancelled' THEN total_amount ELSE 0 END), 0) as revenue
            FROM orders
            GROUP BY TO_CHAR(created_at, 'YYYY-MM')
            ORDER BY month DESC LIMIT 6`);

        res.json({
            total_products: totalProducts.count,
            total_orders: totalOrders.count,
            cancelled_orders: cancelledOrders.count,
            pending_orders: pendingOrders.count,
            paid_orders: paidOrders.count,
            done_orders: doneOrders.count,
            total_revenue: totalRevenue.total,
            partner_receivable: piutangPartner.total,
            partner_receivable_orders: piutangPartner.orders,
            low_stock_items: lowStock.count,
            by_category: byCategory,
            monthly: monthlyOrders.reverse()
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/orders/stats', requireAuth(), async (req, res) => {
    try {
        // Notif "Pesanan Baru" = order NORMAL menunggu bayar. Kecualikan cancelled +
// status TRIAL (test_sent/pending_pay/return) — trial punya badge Temporary Order
// sendiri, kalau ikut kehitung di sini jadi dobel (bug notif +1, kasus #93 size_trial).
const pendingOrders = await dbGet("SELECT COUNT(*) as count FROM orders WHERE payment_status = 'pending' AND order_status NOT IN ('cancelled','test_sent','test_pending_pay','test_pending_return')");
        const paidOrders = await dbGet("SELECT COUNT(*) as count FROM orders WHERE payment_status = 'paid' AND order_status != 'cancelled'");
        const totalRevenue = await dbGet("SELECT COALESCE(SUM(total_amount),0) as total FROM orders WHERE payment_status = 'paid' AND order_status != 'cancelled'");
        res.json({
            pending_orders: pendingOrders.count,
            paid_orders: paidOrders.count,
            total_revenue: totalRevenue.total || 0
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── REPORTS ──────────────────────────────────────────────────────────────────
// Semua laporan: hanya order PAID & non-cancelled, basis tanggal = paid_at.
// gross = nilai barang (qty x harga, sudah termasuk bordir) SEBELUM diskon, TANPA
// ongkir = total_amount - shipping_cost + discount_amount. net = gross - discount
// - refunds. Refund dihitung by created_at (tanggal refund terjadi), non-cancelled.
// Sumber order yang boleh difilter. Nilai di luar daftar diabaikan (dianggap
// "semua") — bukan ditolak, supaya link report lama tidak mendadak error.
const REPORT_SOURCES = ['website', 'whatsapp', 'event_offline', 'offline', 'collaboration_event'];

function reportRange(req) {
    const { from, to } = req.query;
    const ok = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
    if (!ok(from) || !ok(to)) return null;
    const src = String(req.query.source || '').trim();
    // Batas periode dirakit sebagai timestamp penuh, bukan lewat cast `::date` di
    // SQL. Hasilnya identik (batas atas tetap inklusif sampai akhir hari), tapi
    // query polos begini bisa dijalankan mesin uji — modul Report sebelumnya
    // MUSTAHIL diuji otomatis gara-gara cast itu, padahal isinya angka uang.
    // '' = semua sumber. Dipakai sebagai parameter SQL, jadi tetap lewat whitelist.
    return {
        from, to,
        fromTs: from + ' 00:00:00',
        toTs: to + ' 23:59:59.999',
        source: REPORT_SOURCES.includes(src) ? src : '',
    };
}

// GET /api/reports/sales?from=YYYY-MM-DD&to=YYYY-MM-DD
// ─── PIUTANG PARTNER EVENT ────────────────────────────────────────────────────
// Order collaboration_event berstatus 'paid' artinya PEMBELI sudah bayar — tapi
// ke PARTNER, bukan ke Wearscrubs. Uangnya baru benar-benar masuk saat partner
// melunasi tagihan. Sampai itu terjadi, nilainya adalah PIUTANG.
//
// Tanpa pemisahan ini, "Uang Masuk" menghitung uang yang belum kita pegang —
// dan begitu partner bayar, angkanya akan terhitung dua kali.
//
// JOIN (bukan sub-query berkorelasi) supaya query tetap bisa diuji otomatis.
const CASH_JOIN = `
    LEFT JOIN partner_invoice_orders pio ON pio.order_id = o.id AND pio.is_active
    LEFT JOIN partner_invoices pinv ON pinv.id = pio.invoice_id AND pinv.status = 'paid'`;
// Tanggal uang masuk: order biasa = saat dibayar; order event = saat partner
// melunasi tagihannya. NULL untuk event yang tagihannya belum lunas — itulah
// yang membuatnya keluar dari hitungan uang masuk.
const CASH_AT = `CASE WHEN o.order_source = 'collaboration_event' THEN pinv.paid_at ELSE o.paid_at END`;
// Nilai per order yang dipakai di semua hitungan uang (ongkir & diskon ikut
// aturan yang sama dengan laporan lama supaya angkanya sebanding).
const ORDER_NET = `(o.total_amount - o.shipping_cost)`;

app.get('/api/reports/sales', requireMenu('report','view'), async (req, res) => {
    try {
        const r = reportRange(req);
        if (!r) return res.status(400).json({ error: 'Parameter from & to wajib (format YYYY-MM-DD)' });
        const sales = await dbGet(
            `SELECT COALESCE(SUM(total_amount - shipping_cost + discount_amount),0)::bigint AS gross,
                    COALESCE(SUM(discount_amount),0)::bigint AS discount,
                    COUNT(*)::int AS orders
               FROM orders
              WHERE payment_status='paid' AND order_status<>'cancelled'
                AND paid_at >= $1 AND paid_at <= $2
                AND ($3 = '' OR order_source = $3)`,
            [r.fromTs, r.toTs, r.source]
        );
        // Refund ikut disaring lewat order-nya supaya angkanya sepadan dengan
        // penjualan di atas — kalau tidak, memilih satu channel akan mengurangi
        // penjualan channel itu dengan refund channel lain.
        const ref = await dbGet(
            `SELECT COALESCE(SUM(rf.amount),0)::bigint AS refunds
               FROM refunds rf JOIN orders o ON o.id = rf.order_id
              WHERE rf.status<>'cancelled'
                AND rf.created_at >= $1 AND rf.created_at <= $2
                AND ($3 = '' OR o.order_source = $3)`,
            [r.fromTs, r.toTs, r.source]
        );
        // UANG MASUK — basis kas. Order event ikut tanggal partner melunasi, bukan
        // tanggal pembeli bayar (keputusan James 27 Agu 2026). Refund periode ini
        // tetap dikurangkan, sama seperti angka penjualan di atas.
        const cash = await dbGet(
            `SELECT COALESCE(SUM(${ORDER_NET}),0)::bigint AS masuk
               FROM orders o ${CASH_JOIN}
              WHERE o.payment_status='paid' AND o.order_status<>'cancelled'
                AND ${CASH_AT} >= $1 AND ${CASH_AT} <= $2
                AND ($3 = '' OR o.order_source = $3)`,
            [r.fromTs, r.toTs, r.source]
        );
        // PIUTANG — order event yang terjual di periode ini tapi tagihannya belum
        // dilunasi partner. Ini yang menjelaskan selisih penjualan vs uang masuk.
        const piutang = await dbGet(
            `SELECT COALESCE(SUM(${ORDER_NET}),0)::bigint AS nilai, COUNT(*)::int AS orders
               FROM orders o ${CASH_JOIN}
              WHERE o.payment_status='paid' AND o.order_status<>'cancelled'
                AND o.order_source = 'collaboration_event' AND pinv.id IS NULL
                AND o.paid_at >= $1 AND o.paid_at <= $2`,
            [r.fromTs, r.toTs]
        );
        const gross = Number(sales.gross), discount = Number(sales.discount), refunds = Number(ref.refunds);
        // Potongan dipecah: diskon pelanggan vs consignment partner.
        const pot = await ringkasPotongan(r.fromTs, r.toTs, r.source);
        res.json({ from: r.from, to: r.to, source: r.source, gross, discount, refunds,
                   discount_customer: pot.customer, consignment: pot.consignment,
                   net: gross - discount - refunds, orders: sales.orders,
                   cash_in: Math.max(0, Number(cash.masuk) - refunds),
                   receivable: Number(piutang.nilai), receivable_orders: piutang.orders });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/margin — ringkasan profit dari snapshot COGS. ADMIN ONLY.
// Net product revenue = gross produk − diskon (ongkir TIDAK termasuk). COGS dijumlah
// dari order_items.total_cogs (TERMASUK item bonus karena tetap memakan biaya,
// EXCLUDE item trial yang dikembalikan). Gross profit = net revenue − COGS.
app.get('/api/reports/margin', requireAuth(['admin']), async (req, res) => {
    try {
        const r = reportRange(req);
        if (!r) return res.status(400).json({ error: 'Parameter from & to wajib (format YYYY-MM-DD)' });
        const rev = await dbGet(
            `SELECT COALESCE(SUM(total_amount - shipping_cost + discount_amount),0)::bigint AS gross,
                    COALESCE(SUM(discount_amount),0)::bigint AS discount
               FROM orders
              WHERE payment_status='paid' AND order_status<>'cancelled'
                AND paid_at >= $1 AND paid_at <= $2
                AND ($3 = '' OR order_source = $3)`,
            [r.fromTs, r.toTs, r.source]
        );
        const cogsRow = await dbGet(
            `SELECT COALESCE(SUM(oi.total_cogs),0)::bigint AS cogs
               FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE o.payment_status='paid' AND o.order_status<>'cancelled'
                AND COALESCE(oi.is_test_returned, FALSE) = FALSE
                AND o.paid_at >= $1 AND o.paid_at <= $2
                AND ($3 = '' OR o.order_source = $3)`,
            [r.fromTs, r.toTs, r.source]
        );
        const gross = Number(rev.gross), discount = Number(rev.discount), cogs = Number(cogsRow.cogs);
        const net = gross - discount;
        const grossProfit = net - cogs;
        const marginPct = net > 0 ? +(grossProfit / net * 100).toFixed(1) : 0;
        res.json({ from: r.from, to: r.to, source: r.source, gross_revenue: gross, discount,
                   net_revenue: net, cogs, gross_profit: grossProfit, margin_pct: marginPct });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/margin-by-product — margin per produk+variant. ADMIN ONLY.
// Pendapatan = harga jual (produk+bordir) SEBELUM diskon order (gross). COGS = snapshot.
// Exclude bonus (revenue 0), cancelled, trial-returned. Diurutkan profit terbesar.
app.get('/api/reports/margin-by-product', requireAuth(['admin']), async (req, res) => {
    try {
        const r = reportRange(req);
        if (!r) return res.status(400).json({ error: 'Parameter from & to wajib (format YYYY-MM-DD)' });
        const rows = await dbAll(
            `SELECT COALESCE(p.name, oi.custom_product_name) AS product,
                    p.sku AS sku,
                    oi.variant_type AS variant_type,
                    SUM(oi.quantity)::int AS qty,
                    COALESCE(SUM(oi.price * oi.quantity),0)::bigint AS revenue,
                    COALESCE(SUM(oi.total_cogs),0)::bigint AS cogs
               FROM order_items oi JOIN orders o ON o.id = oi.order_id
               LEFT JOIN products p ON p.id = oi.product_id
              WHERE o.payment_status='paid' AND o.order_status<>'cancelled'
                AND oi.is_bonus = FALSE
                AND COALESCE(oi.is_test_returned, FALSE) = FALSE
                AND o.paid_at >= $1 AND o.paid_at <= $2
                AND ($3 = '' OR o.order_source = $3)
              GROUP BY product, p.sku, oi.variant_type
              ORDER BY (COALESCE(SUM(oi.price*oi.quantity),0) - COALESCE(SUM(oi.total_cogs),0)) DESC`,
            [r.fromTs, r.toTs, r.source]
        );
        res.json(rows.map(x => {
            const revenue = Number(x.revenue), cogs = Number(x.cogs), gp = revenue - cogs;
            return { product: x.product, sku: x.sku, variant_type: x.variant_type, qty: x.qty,
                revenue, cogs, gross_profit: gp, margin_pct: revenue > 0 ? +(gp / revenue * 100).toFixed(1) : 0 };
        }));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/sales-type — breakdown per channel (website/whatsapp/event_offline/offline)
app.get('/api/reports/sales-type', requireMenu('report','view'), async (req, res) => {
    try {
        const r = reportRange(req);
        if (!r) return res.status(400).json({ error: 'Parameter from & to wajib (format YYYY-MM-DD)' });
        const rows = await dbAll(
            `SELECT order_source AS source,
                    COUNT(*)::int AS orders,
                    COALESCE(SUM(total_amount - shipping_cost + discount_amount),0)::bigint AS gross,
                    COALESCE(SUM(discount_amount),0)::bigint AS discount
               FROM orders
              WHERE payment_status='paid' AND order_status<>'cancelled'
                AND paid_at >= $1 AND paid_at <= $2
              GROUP BY order_source`,
            [r.fromTs, r.toTs]
        );
        // Refunds per channel (join ke order untuk dapat source), by refund date.
        const refRows = await dbAll(
            `SELECT o.order_source AS source, COALESCE(SUM(r.amount),0)::bigint AS refunds
               FROM refunds r JOIN orders o ON o.id = r.order_id
              WHERE r.status<>'cancelled'
                AND r.created_at >= $1 AND r.created_at <= $2
              GROUP BY o.order_source`,
            [r.fromTs, r.toTs]
        );
        const refMap = Object.fromEntries(refRows.map(x => [x.source, Number(x.refunds)]));
        const pot = await ringkasPotongan(r.fromTs, r.toTs, '');
        const all = ['website', 'whatsapp', 'event_offline', 'offline', 'collaboration_event'];
        const byKey = Object.fromEntries(rows.map(x => [x.source, x]));
        const out = all.map(src => {
            const row = byKey[src] || { orders: 0, gross: 0, discount: 0 };
            const gross = Number(row.gross), discount = Number(row.discount), refunds = refMap[src] || 0;
            const ps = pot.per_source[src] || { customer: 0, consignment: 0 };
            return { source: src, orders: row.orders || 0, gross, discount,
                     discount_customer: ps.customer, consignment: ps.consignment,
                     refunds, net: gross - discount - refunds };
        });
        res.json(out);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/items-detail — per-transaction breakdown utk export Excel
// Setiap row = 1 order_item. Disertakan disc per-line (dihitung dari discount_percent order).
app.get('/api/reports/items-detail', requireMenu('report','view'), async (req, res) => {
    try {
        const r = reportRange(req);
        if (!r) return res.status(400).json({ error: 'Parameter from & to wajib (format YYYY-MM-DD)' });
        const rows = await dbAll(
            `SELECT o.paid_at,
                    o.order_code,
                    o.customer_name,
                    o.order_source,
                    COALESCE(o.discount_percent, 0)::int AS discount_percent,
                    o.id AS order_id,
                    o.discount_amount::bigint AS order_discount,
                    o.discount_label,
                    (o.total_amount - o.shipping_cost + o.discount_amount)::bigint AS order_gross,
                    COALESCE(p.name, oi.custom_product_name) AS product_name,
                    p.sku AS sku,
                    COALESCE(p.category, oi.custom_product_category) AS category,
                    oi.variant_type,
                    oi.color,
                    oi.size,
                    oi.quantity::int AS quantity,
                    oi.price::bigint AS unit_price,
                    COALESCE(oi.bordir_nama, FALSE) AS bordir_nama,
                    COALESCE(oi.bordir_logo, FALSE) AS bordir_logo,
                    oi.bordir_nama_price::bigint AS bordir_nama_price,
                    oi.bordir_logo_price::bigint AS bordir_logo_price,
                    oi.is_bonus,
                    oi.is_custom_size,
                    oi.is_custom_product,
                    oi.is_po,
                    oi.unit_cogs::bigint AS unit_cogs,
                    oi.bordir_nama_cogs::bigint AS bordir_nama_cogs,
                    oi.bordir_logo_cogs::bigint AS bordir_logo_cogs,
                    oi.total_cogs::bigint AS total_cogs
               FROM order_items oi
               JOIN orders o ON o.id = oi.order_id
               LEFT JOIN products p ON p.id = oi.product_id
              WHERE o.payment_status='paid' AND o.order_status<>'cancelled'
                AND oi.is_bonus = FALSE
                AND COALESCE(oi.is_test_returned, FALSE) = FALSE
                AND o.paid_at >= $1 AND o.paid_at <= $2
                AND ($3 = '' OR o.order_source = $3)
              ORDER BY o.paid_at ASC, o.order_code ASC`,
            [r.fromTs, r.toTs, r.source]
        );
        // Potongan per order dipecah (diskon pelanggan vs consignment) supaya Excel
        // bisa membagi per baris secara proporsional. Dulu Excel memakai
        // discount_percent yang bernilai 0 untuk semua order dari keranjang Kasir.
        const pot = await ringkasPotongan(r.fromTs, r.toTs, r.source);
        rows.forEach(row => {
            const p = pot.per_order[row.order_id] || { customer: 0, consignment: 0 };
            row.order_discount_customer = p.customer;
            row.order_consignment = p.consignment;
        });
        // COGS rahasia → strip dari payload kalau bukan admin (report:view bisa dipunya staf).
        const isAdmin = req.user && req.user.role === 'admin';
        if (!isAdmin) rows.forEach(row => { delete row.unit_cogs; delete row.bordir_nama_cogs; delete row.bordir_logo_cogs; delete row.total_cogs; });
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/reports/items — barang terjual (exclude bonus/gift) dalam periode
app.get('/api/reports/items', requireMenu('report','view'), async (req, res) => {
    try {
        const r = reportRange(req);
        if (!r) return res.status(400).json({ error: 'Parameter from & to wajib (format YYYY-MM-DD)' });
        const rows = await dbAll(
            `SELECT p.name, p.sku, p.category,
                    SUM(oi.quantity)::int AS qty,
                    p.price::bigint AS unit_price,
                    COALESCE(SUM(oi.price * oi.quantity),0)::bigint AS total_sales
               FROM order_items oi
               JOIN orders o ON o.id = oi.order_id
               JOIN products p ON p.id = oi.product_id
              WHERE o.payment_status='paid' AND o.order_status<>'cancelled'
                AND oi.is_bonus = FALSE
                AND COALESCE(oi.is_test_returned, FALSE) = FALSE
                AND o.paid_at >= $1 AND o.paid_at <= $2
                AND ($3 = '' OR o.order_source = $3)
              GROUP BY p.id, p.name, p.sku, p.category, p.price
              ORDER BY total_sales DESC`,
            [r.fromTs, r.toTs, r.source]
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── CITIES & SHIPPING ──────────────────────────────────────────────────────────

// GET /api/cities — Daftar kota Indonesia (+ international untuk admin)
// kasir_only entries (Malaysia/Singapore) di-hide dari public checkout supaya
// customer tidak bisa pilih sendiri — admin entry di Kasir saja.
app.get('/api/cities', (req, res) => {
    const { q } = req.query;
    const authUser = getOptionalUser(req);
    const isAdmin = !!authUser && (authUser.role === 'admin' || hasMenu(authUser, 'manual-order', 'edit'));
    let list = isAdmin ? CITIES : CITIES.filter(c => !c.kasir_only);
    if (q) {
        const lq = q.toLowerCase();
        list = list.filter(c => c.name.toLowerCase().includes(lq));
    }
    res.json(list);
});

// GET /api/shipping-cost?city=Jakarta%20Selatan&qty=5
// Tarif INTERIM berbasis ZONA (sebelum integrasi KiriminAja). Lihat cities.js:
//   Zona 1 Jabodetabek 10rb · 2 Banten/Jabar 12rb · 3 Jateng/DIY/Jatim/Bali 20rb
//   Zona 4 Sumatra/Kalimantan/NTB/NTT 28rb · 5 Sulawesi/Maluku/Papua 31rb (per kg)
//   >10kg di luar Zona 1: Lion Cargo, ongkir dikonfirmasi admin (cost=0, needs_confirmation=true)
app.get('/api/shipping-cost', (req, res) => {
    const { city, qty } = req.query;
    const quantity = parseInt(qty || 1);
    const weightKg = Math.ceil(quantity / 3);
    const cityInfo = CITIES.find(c => c.name === city);
    if (!cityInfo) return res.status(404).json({ error: 'Kota tidak ditemukan' });

    const zone = cityInfo.zone || 3;
    let courier, ratePerKg, cost, needsConfirmation = false;
    if (zone !== 1 && weightKg > 10) {
        courier = 'Lion Cargo (ongkir dikonfirmasi admin via WhatsApp)';
        ratePerKg = 0;
        cost = 0;
        needsConfirmation = true;
    } else {
        // Cek CITY_RATES override dulu (mis. Aceh 40rb, Lampung 15rb, Gorontalo 50rb)
        // sebelum fallback ke ZONE_RATES.
        ratePerKg = rateForCity(cityInfo.name, zone);
        cost = weightKg * ratePerKg;
        courier = zone === 1 ? 'JNE / J&T Reguler' : 'J&T Reguler / Lion Parcel';
    }

    res.json({
        city: cityInfo.name,
        is_dki: cityInfo.is_dki,
        zone,
        courier,
        qty: quantity,
        weight_kg: weightKg,
        rate_per_kg: ratePerKg,
        shipping_cost: cost,
        shipping_cost_formatted: needsConfirmation ? 'Dikonfirmasi admin' : `Rp ${cost.toLocaleString('id-ID')}`,
        needs_confirmation: needsConfirmation
    });
});

// ── ORDERS ────────────────────────────────────────────────────────────────────

app.get('/api/orders', requireAuth(), async (req, res) => {
    try {
        const { status, payment_status } = req.query;
        let sql = 'SELECT * FROM orders WHERE 1=1';
        const params = [];
        let idx = 1; // GANTI: track nomor $N

        if (status) { sql += ` AND order_status = $${idx++}`; params.push(status); }
        if (payment_status) { sql += ` AND payment_status = $${idx++}`; params.push(payment_status); }
        sql += ' ORDER BY created_at DESC';

        const orders = await dbAll(sql, params);
        for (const order of orders) {
            // GANTI: ? → $1
            order.items = await dbAll(
                `SELECT oi.*, COALESCE(oi.custom_product_name, p.name) as product_name,
                        COALESCE(p.category, oi.custom_product_category) as category
                 FROM order_items oi
                 LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1`,
                [order.id]
            );
        }
        res.json(orders);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/orders/:id', requireAuth(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        // Join product name + fetch first photo for each item
        order.items = await dbAll(
            `SELECT oi.*, COALESCE(oi.custom_product_name, p.name) as product_name,
                    COALESCE(p.category, oi.custom_product_category) as category,
                    COALESCE(
                        -- Exact match on variant_type (e.g. lengan pendek vs panjang), prefer slot 1.
                        -- NULLIF maps the string 'null' (no-variant sentinel) to real NULL;
                        -- IS NOT DISTINCT FROM treats NULL=NULL as a match.
                        (SELECT pv.photo_url FROM product_variants pv
                         WHERE pv.product_id = oi.product_id AND pv.color = oi.color
                           AND pv.variant_type IS NOT DISTINCT FROM NULLIF(oi.variant_type, 'null')
                         ORDER BY pv.slot ASC NULLS LAST LIMIT 1),
                        -- Fallback: color-only (so photo is never null if a variant row exists)
                        (SELECT pv.photo_url FROM product_variants pv
                         WHERE pv.product_id = oi.product_id AND pv.color = oi.color
                         ORDER BY pv.slot ASC NULLS LAST LIMIT 1)
                    ) as photo
             FROM order_items oi
             LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1`,
            [order.id]
        );
        res.json(order);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// MODE POS — sesi kasir harian (James, 2 Des 2026)
// Pesanan POS TETAP lewat POST /api/orders + PUT confirm-payment (jalur harga &
// potong stok yang sama). Sesi hanya menetapkan apa yang dulu dipilih manual per
// transaksi: sumber order, mitra, Consignment, kurir ambil langsung, nomor kwitansi.
// ═══════════════════════════════════════════════════════════════════════════
const POS_MODES = { toko: 'offline', event: 'event_offline', collab: 'collaboration_event' };
const POS_METODE_BAYAR = ['Cash', 'QRIS', 'Transfer BCA / Mandiri'];
const POS_BAYAR_MITRA = 'Bayar ke Mitra';

async function muatSesiPos(id) {
    return dbGet(
        `SELECT s.*, ep.name AS partner_name FROM pos_sessions s
           LEFT JOIN event_partners ep ON ep.id = s.partner_id WHERE s.id = $1`, [id]);
}

// Nomor kwitansi otomatis untuk event collab: POS-0001, POS-0002, ... per mitra.
// Lanjut terus lintas event (sama seperti buku kwitansi yang tidak mulai dari
// 001). Nomor order batal tidak dipakai ulang. Dipanggil DI DALAM transaksi
// pembuatan order, setelah baris mitra dikunci, supaya dua tablet di stan yang
// sama tidak mendapat nomor kembar.
async function nomorKwitansiPosBerikut(client, partnerId) {
    await client.query('SELECT id FROM event_partners WHERE id = $1 FOR UPDATE', [partnerId]);
    const r = await client.query(
        `SELECT receipt_no FROM orders WHERE partner_id = $1 AND receipt_no LIKE 'POS-%'`, [partnerId]);
    let maks = 0;
    for (const row of r.rows) {
        const m = /^POS-(\d+)$/.exec(String(row.receipt_no || '').trim());
        if (m) maks = Math.max(maks, parseInt(m[1], 10));
    }
    return 'POS-' + String(maks + 1).padStart(4, '0');
}

// Potongan pesanan POS dihitung di SERVER dari sesi: diskon pelanggan (opsional,
// Rp atau %) DULU, lalu Consignment 30% dari sisanya untuk event collab — urutan
// yang sama dengan Kasir (lihat hitungPotonganBerantai), dan labelnya memakai
// format yang dibaca laporan (pecahPotonganOrder).
function hitungPotonganPos(sesi, posDiscount, productTotal, bordirTotal) {
    const pcts = [];
    const d = posDiscount || {};
    const nilai = Number(d.value);
    if (d.kind === 'rp' && Number.isInteger(nilai) && nilai > 0) pcts.push({ rp: nilai });
    else if (d.kind === 'pct' && Number.isInteger(nilai) && nilai > 0 && nilai <= 100) pcts.push(nilai);
    if (sesi.mode === 'collab') pcts.push(DISC_CONSIGNMENT_PCT);
    if (!pcts.length) return { amount: 0, label: null };
    const incBordir = sesi.mode === 'collab' ? sesi.consign_inc_bordir !== false : true;
    const base = incBordir ? productTotal : Math.max(0, productTotal - bordirTotal);
    const amount = Math.max(0, Math.min(hitungPotonganBerantai(base, pcts), productTotal));
    return { amount, label: amount > 0 ? discLabelDariPcts(pcts, incBordir) : null };
}

// Rekap satu sesi: dipakai layar POS (berjalan) dan saat tutup kasir.
async function rekapSesiPos(sesi) {
    const orders = await dbAll(
        `SELECT id, order_code, customer_name, total_amount, shipping_cost, discount_amount, discount_label,
                payment_method, payment_status, order_status, receipt_no, created_at
           FROM orders WHERE pos_session_id = $1 ORDER BY id`, [sesi.id]);
    const ids = orders.map(o => o.id);
    let qtyMap = new Map(), bordirMap = new Map();
    if (ids.length) {
        const ph = ids.map((_, i) => '$' + (i + 1)).join(',');
        const rows = await dbAll(
            `SELECT order_id, SUM(quantity) AS qty,
                    SUM(((CASE WHEN bordir_nama THEN COALESCE(bordir_nama_price, 0) ELSE 0 END)
                       + (CASE WHEN bordir_logo THEN COALESCE(bordir_logo_price, 0) ELSE 0 END)) * quantity) AS bordir
               FROM order_items WHERE order_id IN (${ph}) GROUP BY order_id`, ids);
        qtyMap = new Map(rows.map(r => [Number(r.order_id), Number(r.qty || 0)]));
        bordirMap = new Map(rows.map(r => [Number(r.order_id), Number(r.bordir || 0)]));
    }
    const out = { transaksi: 0, pcs: 0, total: 0, per_metode: {}, consignment: 0, diskon_pelanggan: 0,
                  belum_lunas: [], batal: 0, pesanan: [] };
    for (const o of orders) {
        const baris = { id: o.id, order_code: o.order_code, customer_name: o.customer_name,
            total: Number(o.total_amount || 0), payment_method: o.payment_method || '',
            payment_status: o.payment_status, order_status: o.order_status, receipt_no: o.receipt_no,
            pcs: qtyMap.get(Number(o.id)) || 0, created_at: o.created_at };
        out.pesanan.push(baris);
        if (o.order_status === 'cancelled') { out.batal++; continue; }
        if (o.payment_status !== 'paid') { out.belum_lunas.push(baris); continue; }
        out.transaksi++;
        out.pcs += baris.pcs;
        out.total += baris.total;
        const m = baris.payment_method || 'Lainnya';
        const pm = out.per_metode[m] || (out.per_metode[m] = { transaksi: 0, total: 0 });
        pm.transaksi++; pm.total += baris.total;
        const gross = Number(o.total_amount || 0) - Number(o.shipping_cost || 0) + Number(o.discount_amount || 0);
        const pot = pecahPotonganOrder(o.discount_label, o.discount_amount, gross, bordirMap.get(Number(o.id)) || 0);
        out.consignment += pot.consignment;
        out.diskon_pelanggan += pot.customer;
    }
    return out;
}

const posGuard = requireMenu('manual-order', 'edit');

// Pilihan untuk layar buka sesi: mitra aktif + sesi yang masih terbuka (tablet
// kedua di stan yang sama cukup bergabung, bukan membuka sesi baru).
app.get('/api/pos/sessions', posGuard, async (req, res) => {
    try {
        const [partners, sesi] = await Promise.all([
            dbAll(`SELECT id, name FROM event_partners WHERE is_active = TRUE ORDER BY name`),
            dbAll(`SELECT s.*, ep.name AS partner_name FROM pos_sessions s
                     LEFT JOIN event_partners ep ON ep.id = s.partner_id
                    WHERE s.closed_at IS NULL ORDER BY s.opened_at DESC`),
        ]);
        res.json({ partners, open: sesi });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/pos/sessions', posGuard, async (req, res) => {
    try {
        const mode = String(req.body.mode || '').trim();
        if (!POS_MODES[mode]) return res.status(400).json({ error: 'Pilih jenis jualan: toko, event, atau event collab.' });
        let eventName = String(req.body.event_name || '').replace(/[<>"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (mode === 'toko' && !eventName) eventName = 'Toko';
        if (!eventName) return res.status(400).json({ error: 'Isi nama event.' });
        let partnerId = null;
        if (mode === 'collab') {
            partnerId = parseInt(req.body.partner_id, 10);
            const prow = Number.isInteger(partnerId)
                ? await dbGet('SELECT id FROM event_partners WHERE id = $1 AND is_active = TRUE', [partnerId]) : null;
            if (!prow) return res.status(400).json({ error: 'Pilih mitra untuk event collab.' });
        }
        // Sesi yang sama masih terbuka (tablet lain sudah membukanya) → bergabung.
        const ada = await dbGet(
            `SELECT id FROM pos_sessions WHERE closed_at IS NULL AND mode = $1
                AND COALESCE(partner_id, 0) = $2 AND lower(btrim(COALESCE(event_name, ''))) = lower(btrim($3))`,
            [mode, partnerId || 0, eventName]);
        if (ada) return res.json({ ...(await muatSesiPos(ada.id)), joined: true });
        const incBordir = !(req.body.consign_inc_bordir === false || req.body.consign_inc_bordir === 'false');
        const r = await dbRun(
            `INSERT INTO pos_sessions (mode, partner_id, event_name, consign_inc_bordir, opened_by)
             VALUES ($1,$2,$3,$4,$5) RETURNING id`,
            [mode, partnerId, eventName, incBordir, req.user.username]);
        const id = r.rows ? r.rows[0].id : r.lastID;
        res.json(await muatSesiPos(id));
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/pos/sessions/:id/rekap', posGuard, async (req, res) => {
    try {
        const sesi = await muatSesiPos(req.params.id);
        if (!sesi) return res.status(404).json({ error: 'Sesi tidak ditemukan' });
        res.json({ session: sesi, rekap: await rekapSesiPos(sesi) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Tutup kasir. Ditolak kalau masih ada pesanan yang belum lunas (pembeli batal
// di tengah jalan) kecuali force — supaya tidak ada pesanan gantung yang
// menahan stok tanpa ketahuan.
app.post('/api/pos/sessions/:id/close', posGuard, async (req, res) => {
    try {
        const sesi = await muatSesiPos(req.params.id);
        if (!sesi) return res.status(404).json({ error: 'Sesi tidak ditemukan' });
        if (sesi.closed_at) return res.status(400).json({ error: 'Sesi ini sudah ditutup.' });
        const rekap = await rekapSesiPos(sesi);
        const force = req.body.force === true || req.body.force === 'true';
        if (rekap.belum_lunas.length && !force)
            return res.status(409).json({ error: `Masih ada ${rekap.belum_lunas.length} pesanan belum lunas di sesi ini. Selesaikan atau batalkan dulu.`, belum_lunas: rekap.belum_lunas });
        const rawCash = parseInt(req.body.closing_cash, 10);
        const cash = Number.isInteger(rawCash) && rawCash >= 0 ? rawCash : null;
        const note = String(req.body.closing_note || '').replace(/[<>]/g, '').trim().slice(0, 500) || null;
        await dbRun(
            `UPDATE pos_sessions SET closed_at = NOW(), closed_by = $1, closing_cash = $2, closing_note = $3 WHERE id = $4`,
            [req.user.username, cash, note, sesi.id]);
        res.json({ message: 'Kasir ditutup', session: await muatSesiPos(sesi.id), rekap });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Pembeli tidak jadi bayar di layar bayar POS. Endpoint batal biasa khusus
// admin; staf kasir hanya boleh membatalkan pesanan POS yang BELUM lunas dari
// sesi yang masih buka (belum ada stok terpotong, cukup lepas tahanannya).
app.post('/api/pos/orders/:id/void', posGuard, async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order || !order.pos_session_id) return res.status(404).json({ error: 'Pesanan POS tidak ditemukan' });
        if (order.payment_status === 'paid') return res.status(400).json({ error: 'Pesanan sudah lunas. Pembatalan lewat admin (refund).' });
        if (order.order_status === 'cancelled') return res.status(400).json({ error: 'Pesanan sudah dibatalkan' });
        const sesi = await muatSesiPos(order.pos_session_id);
        if (!sesi || sesi.closed_at) return res.status(400).json({ error: 'Sesi kasirnya sudah ditutup. Pembatalan lewat admin.' });
        await withTransaction(async (client) => {
            await client.query(
                `UPDATE orders SET order_status = 'cancelled', cancelled_by = $1, cancel_reason = $2, updated_at = NOW() WHERE id = $3`,
                [req.user.username, 'Batal di kasir POS (pembeli tidak jadi)', order.id]);
            await lepasTahanan(client, order.id, 'batal di kasir POS');
        });
        res.json({ message: 'Transaksi dibatalkan' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/orders', async (req, res) => {
    try {
        // ── Pesanan dari Mode POS: sesi menetapkan isi yang dulu dipilih manual ──
        let posSession = null;
        if (req.body && req.body.pos_session_id != null && req.body.pos_session_id !== '') {
            const u = getOptionalUser(req);
            if (!u || !(u.role === 'admin' || hasMenu(u, 'manual-order', 'edit')))
                return res.status(403).json({ error: 'Mode POS hanya untuk staf yang punya akses Kasir.' });
            posSession = await muatSesiPos(parseInt(req.body.pos_session_id, 10));
            if (!posSession) return res.status(400).json({ error: 'Sesi kasir tidak ditemukan. Buka sesi baru.' });
            if (posSession.closed_at) return res.status(400).json({ error: 'Sesi kasir ini sudah ditutup. Buka sesi baru.' });
            const b = req.body;
            b.order_source = POS_MODES[posSession.mode];
            b.billing_to = posSession.mode === 'collab' ? posSession.partner_name : null;
            b.shipping_courier = PICKUP_COURIER;
            b.shipping_cost = 0;
            b.shipping_city = b.shipping_city || '';
            b.shipping_weight_kg = 0;
            if (!String(b.customer_address || '').trim()) b.customer_address = 'Diambil di ' + (posSession.event_name || 'toko');
            b.payment_method = posSession.mode === 'collab' ? POS_BAYAR_MITRA
                : (POS_METODE_BAYAR.includes(b.payment_method) ? b.payment_method : '');
            b.receipt_no = null; b.voucher_no = null;      // kwitansi collab dibuat otomatis
            b.picked_up = false; b.dp_amount = 0; b.invoice_date = null;
            delete b.discount_amount_custom; b.discount_percent = 0;
        }
        const {
            customer_name, customer_phone, customer_address, customer_email, items, notes,
            shipping_city, shipping_cost, embroidery_details,
            shipping_courier: req_shipping_courier,
            shipping_weight_kg,
            order_source,    // 'website' atau 'whatsapp', default 'website'
            payment_method,  // 'BCA', 'BRI', 'Mandiri', 'BNI', 'QRIS', dll
            discount_percent,// 0, 5, atau 30 — hanya untuk WA order
            billing_to,      // nama partner yang ditagih (collaboration_event), admin-only
            receipt_no,      // nomor lembar kwitansi fisik di event (collaboration_event), admin-only
            voucher_no,      // nomor voucher promo partner, boleh beberapa (collaboration_event), admin-only
            invoice_date,    // override tanggal invoice (admin-only, opsional)
            invoice_notes    // catatan customer-facing di PDF invoice (admin-only, opsional)
        } = req.body;
        if (!items || items.length === 0) return res.status(400).json({ error: 'Keranjang kosong' });

        // SECURITY: distinguish admin (authenticated WA orders) from public website orders.
        // Computed up-front because it gates is_bonus (free items) and discount below —
        // a public caller must never be able to zero out prices.
        const authUser = getOptionalUser(req);
        // "Admin powers" (custom price, bonus, discount, non-website source) require the
        // manual-order EDIT permission (or a full admin). A logged-in staff without it is
        // treated as a public caller — cannot tamper prices or fake offline sales.
        const isAdmin = !!authUser && (authUser.role === 'admin' || hasMenu(authUser, 'manual-order', 'edit'));

        // Validate every line qty is a positive integer BEFORE any stock/price math.
        // Without this, a negative/zero/non-integer qty would pass the stock check
        // (available < negative === false), corrupt the total, and inflate stock at confirm.
        for (const item of items) {
            const q = Number(item.quantity);
            if (!Number.isInteger(q) || q < 1)
                return res.status(400).json({ error: 'Quantity setiap item harus bilangan bulat minimal 1' });
        }

        // Validate customer identity — client enforces required, tapi panggilan API
        // langsung bisa kirim kosong/sampah. HP harus nomor Indonesia yang masuk akal.
        const custNameTrim = (customer_name || '').trim();
        const custAddrTrim = (customer_address || '').trim();
        const custPhoneDigits = (customer_phone || '').replace(/\D/g, '');
        if (!custNameTrim) return res.status(400).json({ error: 'Nama pelanggan wajib diisi' });
        if (!custAddrTrim) return res.status(400).json({ error: 'Alamat pelanggan wajib diisi' });
        // Nomor HP BOLEH kosong untuk penjualan tatap muka yang diinput admin.
        // Kasus nyata (James, 16 Okt 2026): di event ada dokter yang tidak mau
        // memberikan nomornya, dan tanpa ini penjualannya sama sekali tidak bisa
        // dicatat — yang jauh lebih merugikan daripada kehilangan satu nomor.
        //
        // Dibatasi ke sumber TATAP MUKA saja: di situ memang tidak ada tindak
        // lanjut WhatsApp. Order website & WhatsApp TETAP wajib bernomor — nomor
        // itulah satu-satunya cara menghubungi pembelinya.
        // Kalau diisi, formatnya tetap diperiksa: nomor asal-asalan lebih buruk
        // daripada kosong, karena terlihat seperti nomor yang benar.
        const bolehTanpaHP = isAdmin && SUMBER_TANPA_HP.includes(String(order_source || '').trim());
        if (!custPhoneDigits && !bolehTanpaHP)
            return res.status(400).json({ error: 'Nomor WhatsApp wajib diisi' });
        if (custPhoneDigits && (custPhoneDigits.length < 9 || custPhoneDigits.length > 15 || !/^(0|62|8)/.test(custPhoneDigits)))
            return res.status(400).json({ error: 'Nomor WhatsApp tidak valid (gunakan format 08xxx / 62xxx)' });
        // Email selalu opsional, tapi kalau diisi formatnya diperiksa — alamat yang
        // salah ketik lebih buruk daripada kosong, karena terlihat seperti jalur
        // kontak yang bisa dipakai padahal tidak.
        const emailCek = bacaEmail(customer_email);
        if (!emailCek.ok) return res.status(400).json({ error: emailCek.error });
        const safeEmail = emailCek.value;

        // ── GUARD DUPLIKAT (public only) ──────────────────────────────────────
        // Kasus nyata (Lisan gigih prakoso, 1 Agu): client bikin order, tak jadi
        // bayar, lalu order lagi item sama → order pertama gantung. Cegah: kalau HP
        // sama punya order BELUM DIBAYAR dgn item identik dalam 24 jam, balas 409 +
        // kode order lama. Frontend tampilkan pilihan (bayar order lama / tetap baru).
        // Soft guard: bisa di-override dgn force_new=true (client sadar mau order lagi).
        // Skip utk admin (Kasir memang sengaja bikin order) & saat force_new.
        const forceNew = req.body.force_new === true || req.body.force_new === 'true';
        if (!isAdmin && !forceNew) {
            // Signature order = set baris (produk|size|warna|varian|qty|bordirNama|bordirLogo),
            // diurut supaya urutan item tak mempengaruhi. Dipakai bandingkan order lama vs baru.
            const sigOf = (arr) => arr.map(it => [
                (it.product_id ?? ('cp:' + (it.custom_product_name || ''))),
                it.size, it.color, (it.variant_type || 'null'),
                Number(it.quantity || 0), !!it.bordir_nama, !!it.bordir_logo
            ].join('|')).sort().join(';;');
            const incomingSig = sigOf(items);
            // Batas 24 jam dihitung di JS, bukan `NOW() - INTERVAL` di SQL: dengan
            // INTERVAL, seluruh jalur pembuatan order publik tidak bisa diuji sama
            // sekali (pg-mem tidak mendukungnya). Hasilnya sama persis.
            const batas24Jam = new Date(Date.now() - 24 * 3600 * 1000);
            const candidates = await dbAll(
                `SELECT id, order_code FROM orders
                 WHERE regexp_replace(customer_phone,'\\D','','g') = $1
                   AND order_status = 'waiting_payment' AND payment_status = 'pending'
                   AND created_at > $2
                 ORDER BY created_at DESC LIMIT 10`,
                [custPhoneDigits, batas24Jam]
            );
            for (const c of candidates) {
                const oldItems = await dbAll(
                    `SELECT product_id, size, color, variant_type, quantity, bordir_nama, bordir_logo, custom_product_name
                     FROM order_items WHERE order_id = $1`, [c.id]
                );
                if (sigOf(oldItems) === incomingSig) {
                    return res.status(409).json({
                        duplicate: true,
                        existing_order_code: c.order_code,
                        existing_order_id: c.id,
                        error: `Kamu sudah punya pesanan ${c.order_code} dengan barang yang sama dan belum dibayar. Selesaikan pembayaran pesanan itu, atau tekan "Tetap buat pesanan baru".`
                    });
                }
            }
        }

        // Aggregate qty per physical variant before stock check — bordir splits share
        // the same inventory row, so checking per-item allows over-allocation when
        // the same shirt appears as multiple lines (plain + with name + with logo).
        const variantTotals = new Map();
        for (const item of items) {
            // Custom-size, Custom-Product (both off-catalog, no inventory row) and
            // Pre-Order (qty > stock, fulfilled later at receive) all skip the stock
            // check. ADMIN-ONLY: a public caller sending these flags must NOT bypass
            // stock (same anti-tamper posture as is_bonus), so the skip is gated behind isAdmin.
            if (isAdmin && (item.is_custom_size === true || item.is_po === true || item.is_custom_product === true)) continue;
            const k = `${item.product_id}|${item.size}|${item.color}|${item.variant_type || 'null'}`;
            variantTotals.set(k, (variantTotals.get(k) || 0) + Number(item.quantity || 0));
        }
        for (const [k, totalQty] of variantTotals) {
            const [pid, size, color, vtype] = k.split('|');
            const product = await dbGet('SELECT * FROM products WHERE id = $1', [pid]);
            if (!product) return res.status(400).json({ error: `Produk ID ${pid} tidak ditemukan` });
            const inv = await dbGet(
                'SELECT stock FROM inventory WHERE product_id = $1 AND size = $2 AND color = $3 AND variant_type = $4',
                [pid, size, color, vtype]
            );
            const available = inv ? Number(inv.stock) : 0;
            if (available < totalQty) {
                return res.status(400).json({
                    error: `Stok ${product.name} (${color}, ${vtype}, ${size}) tidak cukup. Tersisa ${available}, diminta ${totalQty}`
                });
            }
        }

        let productTotal = 0;
        const itemDetails = [];
        // COGS add-on global (bordir) — di-load sekali utk snapshot per item.
        const cogsSettings = await getCogsSettings();
        // Kategori custom product. Superset dari products.category CHECK: 'set'
        // (atasan+celana satu paket) sengaja HANYA ada di sini.
        const CUSTOM_PROD_CATS = ['tops', 'pants', 'caps', 'gown', 'set', 'aksesoris'];
        for (const item of items) {
            // Custom-Product (8 Jun): fully off-catalog, no products row. name/category/
            // price all come from the admin-supplied payload. ADMIN-ONLY — public callers
            // sending this flag must NOT bypass catalog price (anti-tamper).
            const isCustomProduct = isAdmin && item.is_custom_product === true;
            let product;
            if (isCustomProduct) {
                // Validate the client-supplied custom product payload up front; fail fast
                // before we open a transaction.
                const cpName = (item.custom_product_name || '').trim();
                const cpCat = (item.custom_product_category || '').trim();
                if (!cpName) return res.status(400).json({ error: 'Custom product: nama wajib diisi' });
                if (!CUSTOM_PROD_CATS.includes(cpCat))
                    return res.status(400).json({ error: 'Custom product: kategori tidak valid' });
                if (!Number.isInteger(item.custom_price) || item.custom_price < 0)
                    return res.status(400).json({ error: 'Custom product: harga satuan wajib & tidak boleh negatif' });
                // Synthetic product stand-in so the rest of the loop reads uniformly.
                // product_id stays NULL when we INSERT later.
                product = { name: cpName, category: cpCat, price: item.custom_price, price_by_type: null };
            } else {
                product = await dbGet('SELECT * FROM products WHERE id = $1', [item.product_id]);
                if (!product) return res.status(400).json({ error: `Produk ID ${item.product_id} tidak ditemukan` });
            }
            // Per-item price = base product price + per-item embroidery cost.
            // Bonus item (gift): entire line is free (product + bordir = Rp 0). Stock
            // is still deducted later — only the price is zeroed.
            // SECURITY: bonus is ADMIN-ONLY. A public caller sending is_bonus:true must
            // not get free products — gate it behind isAdmin.
            const isBonus = isAdmin && item.is_bonus === true;
            // Custom size (e.g. 4XL): off-catalog garment with an admin-set base price.
            // ADMIN-ONLY (anti-tamper). When custom, the base price comes from custom_price
            // instead of the catalog product.price; falls back to product.price if missing.
            const isCustomSize = isAdmin && item.is_custom_size === true && !isCustomProduct;
            // Catalog base price: tops/gown bisa punya harga berbeda per variant
            // (mis. Lengan Pendek vs Panjang di price_by_type). product.price hanya
            // menyimpan harga TERMURAH (min), jadi resolve per variant_type dulu;
            // fallback ke product.price untuk produk harga-tunggal / variant tak dikenal.
            const priceByType = safeJSON(product.price_by_type, null);
            const catalogPriceAsli = (priceByType && item.variant_type && priceByType[item.variant_type] != null)
                ? Number(priceByType[item.variant_type])
                : Number(product.price);
            // Diskon produk (per warna & variant) dipotong DI SERVER. Harga dari
            // client tidak pernah dipercaya: kalau ini dihitung di browser saja,
            // pembeli website bisa mengirim harga apa pun lewat panggilan langsung.
            // Custom product/size punya harganya sendiri → tidak kena diskon katalog.
            let catalogPrice = catalogPriceAsli;
            let diskonProdukDipakai = null;
            if (!isCustomProduct && !isCustomSize) {
                const baris = await dbAll('SELECT * FROM product_discounts WHERE product_id = $1', [item.product_id]);
                const hasil = diskonProdukUntuk(baris, item.color, item.variant_type, catalogPriceAsli);
                if (hasil.potongan > 0) { catalogPrice = hasil.harga; diskonProdukDipakai = hasil.diskon; }
            }
            // Harga khusus baris KATALOG (Kasir, admin-only): custom_price > 0 pada
            // baris biasa menimpa harga katalog — untuk deal di event (mis. aksesoris
            // dijual di bawah harga). 0/kosong = katalog. Gratis tetap lewat is_bonus.
            const hargaKhusus = isAdmin && !isCustomSize && !isCustomProduct
                && Number.isInteger(item.custom_price) && item.custom_price > 0 ? item.custom_price : null;
            const customBase = ((isCustomSize || isCustomProduct) && Number.isInteger(item.custom_price) && item.custom_price >= 0) ? item.custom_price
                : (hargaKhusus !== null ? hargaKhusus : catalogPrice);
            // Pre-Order (qty > stock): whole line is deferred, stock allocated later at
            // receive (FIFO, paid-only). ADMIN-ONLY. Custom takes precedence — a
            // custom (off-catalog) line is never a PO since it has no inventory to wait for.
            const isPO = isAdmin && item.is_po === true && !isCustomSize && !isCustomProduct;
            // Bordir price: admin may override per-order (e.g. logo lebih susah → 40rb);
            // public callers ALWAYS use the fixed 20rb/30rb (gate behind isAdmin, anti-tamper).
            const namaPrice = (isAdmin && Number.isInteger(item.bordir_nama_price) && item.bordir_nama_price >= 0) ? item.bordir_nama_price : 20000;
            const logoPrice = (isAdmin && Number.isInteger(item.bordir_logo_price) && item.bordir_logo_price >= 0) ? item.bordir_logo_price : 30000;
            const itemEmbroidery = isBonus ? 0 : ((item.bordir_nama ? namaPrice : 0) + (item.bordir_logo ? logoPrice : 0));
            const basePrice = isBonus ? 0 : customBase;
            const unitPrice = basePrice + itemEmbroidery;
            // ── COGS snapshot (admin-only; cost tidak pernah dari caller publik) ──
            // Custom Product → cost manual admin. Lainnya (termasuk custom size/warna)
            // → cogs_by_type[variant] ?? cogs_default produk. Item BONUS tetap kena cost
            // (cuma harga jual yg di-nol-kan), supaya margin tidak terlihat lebih bagus
            // dari realita.
            const cogsByType = safeJSON(product.cogs_by_type, null);
            const cogsByColor = safeJSON(product.cogs_by_color, null);
            // Resolusi cost: override warna (per variant) > per variant > default produk.
            const colorOv = cogsByColor && item.color ? cogsByColor[item.color] : null;
            const baseCogs = isCustomProduct
                ? ((isAdmin && Number.isInteger(item.custom_cogs) && item.custom_cogs >= 0) ? item.custom_cogs : 0)
                : ((colorOv && item.variant_type && colorOv[item.variant_type] != null) ? Number(colorOv[item.variant_type])
                    : (cogsByType && item.variant_type && cogsByType[item.variant_type] != null) ? Number(cogsByType[item.variant_type])
                    : Number(product.cogs_default || 0));
            const bordirNamaCogs = item.bordir_nama ? cogsSettings.bordirNama : 0;
            const bordirLogoCogs = item.bordir_logo ? cogsSettings.bordirLogo : 0;
            const totalCogs = (baseCogs + bordirNamaCogs + bordirLogoCogs) * item.quantity;
            itemDetails.push({ ...item, is_bonus: isBonus, is_custom_size: isCustomSize, is_custom_product: isCustomProduct, is_po: isPO, price: unitPrice, product_name: product.name, custom_product_name: isCustomProduct ? product.name : null, custom_product_category: isCustomProduct ? product.category : null, base_price: basePrice, embroidery_cost: itemEmbroidery,
                bordir_nama_price: item.bordir_nama ? namaPrice : null, bordir_logo_price: item.bordir_logo ? logoPrice : null,
                unit_cogs: baseCogs, bordir_nama_cogs: bordirNamaCogs, bordir_logo_cogs: bordirLogoCogs, packaging_cogs: 0, total_cogs: totalCogs,
                // Dicatat supaya jejak audit bisa menjelaskan kenapa harganya beda
                // dari katalog. Tanpa ini, bulan depan tidak ada yang tahu sebabnya.
                diskon_produk: diskonProdukDipakai, harga_katalog_asli: catalogPriceAsli });
            productTotal += unitPrice * item.quantity;
        }

        // Baris Pre-Order yang stoknya ada SEBAGIAN dibelah di sini — sesudah
        // harga & COGS selesai dihitung (jadi tidak ada yang perlu dihitung ulang)
        // dan sebelum baris-barisnya disimpan serta ditahan. productTotal tidak
        // ikut berubah: jumlah pcs dan harga satuannya sama persis.
        await pecahPreOrderSebagian(itemDetails);

        // order_source: only admin may set a non-website channel. Public is always
        // 'website' — prevents a public caller from suppressing the admin "new order"
        // WA notification or faking an offline/event sale.
        const ADMIN_SOURCES = ['whatsapp', 'event_offline', 'offline', 'collaboration_event'];
        const safeOrderSource = isAdmin
            ? (order_source === 'website' ? 'website'
               : ADMIN_SOURCES.includes(order_source) ? order_source : 'whatsapp')
            : 'website';

        // ── Barang diambil dulu, bayar belakangan (admin-only) ────────────────
        // Dipakai untuk penjualan tatap muka ke kenalan: barangnya dibawa pulang
        // sekarang, uangnya menyusul. Saat pembayaran dikonfirmasi, pesanan
        // LANGSUNG selesai — tidak lewat Kemas & Kirim, karena barangnya memang
        // sudah di tangan pembeli.
        const barangDiambil = isAdmin && (req.body.picked_up === true || req.body.picked_up === 'true');
        if (barangDiambil) {
            // Tidak masuk akal menyerahkan barang yang belum ada. Pre-Order dan
            // custom dijahit dulu, jadi dua-duanya ditolak di sini daripada
            // menghasilkan pesanan yang isinya saling bertentangan.
            const adaBelumAda = (items || []).some(it => it.is_po === true || it.is_custom_size === true || it.is_custom_product === true);
            if (adaBelumAda) return res.status(400).json({
                error: 'Barang diambil dulu tidak bisa dipakai untuk Pre-Order atau barang custom — barangnya belum ada untuk diserahkan.' });
        }

        // payment_method: restrict to a known set (or empty) — block arbitrary injected text.
        // Public checkout kirim semantic value ('bank_transfer'/'qris'); admin form
        // dashboard pakai value lama (BCA/Mandiri/QRIS/Bonus-Free) — keduanya diterima.
        const ALLOWED_PAYMENT = ['Transfer BCA / Mandiri','BCA','BRI','Mandiri','BNI','QRIS','Cash','Voucher','Bonus/Free','bank_transfer','qris',POS_BAYAR_MITRA];
        const safePaymentMethod = ALLOWED_PAYMENT.includes(payment_method) ? payment_method : '';

        // billing_to: nama partner yang ditagih. Admin-only & hanya relevan untuk
        // collaboration_event; selain itu dipaksa null. Batasi panjang (anti-abuse).
        const safeBillingTo = (isAdmin && safeOrderSource === 'collaboration_event'
            && typeof billing_to === 'string' && billing_to.trim())
            ? billing_to.trim().slice(0, 120)
            : null;

        // partner_id: relasi asli ke event_partners, diresolve dari nama yang
        // dikirim Kasir. Client tidak perlu tahu id-nya — daftar partner di Kasir
        // memang memilih berdasarkan nama. Nama yang tidak ada di daftar (partner
        // lama / ketikan manual) tetap tersimpan di billing_to dengan partner_id
        // NULL, jadi tidak ada order yang gagal cuma karena partnernya belum
        // terdaftar. Tagihan partner mencocokkan lewat KEDUANYA selama transisi.
        let safePartnerId = null;
        if (posSession && posSession.mode === 'collab') {
            safePartnerId = posSession.partner_id;
        } else if (safeBillingTo) {
            const prow = await dbGet(
                'SELECT id FROM event_partners WHERE lower(btrim(name)) = lower(btrim($1))', [safeBillingTo]);
            safePartnerId = prow ? prow.id : null;
        }

        // receipt_no: nomor lembar kwitansi fisik. Hanya relevan (dan hanya
        // diterima) untuk collaboration_event — order lain tidak punya buku kwitansi.
        let safeReceiptNo = (isAdmin && safeOrderSource === 'collaboration_event')
            ? sanitizeReceiptNo(receipt_no)
            : null;
        const safeVoucherNo = (isAdmin && safeOrderSource === 'collaboration_event')
            ? sanitizeVoucherNo(voucher_no)
            : null;
        if (safeVoucherNo && (safePartnerId || safeBillingTo)) {
            const b = await cekVoucherBentrok(safePartnerId, safeBillingTo || '', daftarVoucher(safeVoucherNo), []);
            if (b) return res.status(409).json({ error: `Voucher "${b.voucher}" sudah ditukar di order ${b.order_code}. Satu voucher hanya bisa ditukar sekali.` });
        }

        // invoice_date: admin override utk tanggal yg tampil di invoice (customer request,
        // mis. backdated). YYYY-MM-DD dari client. Public callers DI-IGNORE (anti-tamper
        // — supaya tidak bisa backdate sale di public checkout). Format invalid → NULL.
        let safeInvoiceDate = null;
        if (isAdmin && typeof invoice_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(invoice_date)) {
            const d = new Date(invoice_date + 'T00:00:00Z');
            if (!isNaN(d.getTime())) safeInvoiceDate = d.toISOString();
        }

        // invoice_notes: catatan customer-facing yg muncul di PDF invoice (di atas
        // Payment Information). Admin-only — public order tidak bisa set (anti-abuse,
        // customer bisa selipin pesan/link di invoice). Max 500 char utk mencegah
        // invoice bloat + attack via giant strings.
        const safeInvoiceNotes = (isAdmin && typeof invoice_notes === 'string' && invoice_notes.trim())
            ? invoice_notes.trim().slice(0, 500)
            : null;

        // shipping_cost: admin sets it manually (trusted). Public orders are RECOMPUTED
        // server-side from city + qty (same rule as /api/shipping-cost) so the client
        // can't tamper the amount (e.g. send 0).
        let shippingCost;
        if (isAdmin) {
            shippingCost = parseInt(shipping_cost || 0);
        } else {
            const ci = CITIES.find(c => c.name === shipping_city);
            // Block international (kasir_only) dari public checkout — anti DOM-bypass:
            // dropdown /api/cities sudah filter, tapi attacker bisa POST shipping_city
            // langsung. Reject di sini.
            if (ci && ci.kasir_only)
                return res.status(403).json({ error: 'Tujuan international hanya tersedia via Kasir admin' });
            const totalQty = items.reduce((s, i) => s + Number(i.quantity || 0), 0);
            const wKg = Math.ceil(totalQty / 3);
            if (!ci) shippingCost = 0;
            else if (ci.zone !== 1 && wKg > 10) shippingCost = 0;   // Lion Cargo — admin konfirmasi nanti
            else shippingCost = wKg * rateForCity(ci.name, ci.zone || 3);
        }

        // Diskon (hanya product total, ongkir tidak kena diskon).
        // SECURITY: hanya admin/manager. Order publik dipaksa 0.
        const validDiscounts = [0, 5, 30];
        const requestedPct = isAdmin ? parseInt(discount_percent) : 0;
        const safeDiscountPct = validDiscounts.includes(requestedPct) ? requestedPct : 0;
        // Admin dapat override total discount via discount_amount_custom (untuk per-produk/panel disc di Kasir cart)
        const rawCustom = parseInt(req.body.discount_amount_custom);
        const discountAmountCustom = (isAdmin && Number.isInteger(rawCustom) && rawCustom >= 0) ? rawCustom : null;
        const discountAmountRaw = discountAmountCustom !== null ? discountAmountCustom : Math.round(productTotal * safeDiscountPct / 100);
        // Clamp: diskon tidak boleh melebihi subtotal produk (cegah total_amount negatif
        // yang merusak invoice/report/refund). Konsisten dgn clamp DP di bawah.
        let discountAmount = Math.max(0, Math.min(discountAmountRaw, productTotal));
        // Potongan nol tidak boleh meninggalkan label. Sebelumnya jalur keranjang
        // selalu mengisi "Diskon per produk" walau nominalnya 0 — label hantu yang
        // membuat order terlihat seperti punya diskon padahal tidak.
        let discountLabel = discountAmount === 0 ? null : (discountAmountCustom !== null
            ? (req.body.discount_label_custom || 'Diskon per produk') || null
            : (safeDiscountPct === 5 ? 'Diskon 5%' : safeDiscountPct === 30 ? 'Consignment 30%' : null));
        if (posSession) {
            const bordirTotal = itemDetails.reduce((t, it) => t + Number(it.embroidery_cost || 0) * Number(it.quantity || 0), 0);
            const pot = hitungPotonganPos(posSession, req.body.pos_discount, productTotal, bordirTotal);
            discountAmount = pot.amount; discountLabel = pot.label;
        }
        if (barangDiambil) shippingCost = 0;
        const total = productTotal - discountAmount + shippingCost;

        // DP / uang muka (admin-only). Total tetap penuh; DP hanya info pembayaran bertahap.
        const rawDp = parseInt(req.body.dp_amount);
        const safeDpAmount = (isAdmin && Number.isInteger(rawDp) && rawDp > 0)
            ? Math.min(rawDp, total) : 0;

        // Courier dipilih manual dari form, fallback ke logika kota jika tidak diisi
        const cityInfo = CITIES.find(c => c.name === shipping_city);
        const weightKg = parseFloat(shipping_weight_kg || 0);
        let autoCourier = 'JNE / J&T Reguler';
        if (cityInfo) {
            if (cityInfo.is_international) autoCourier = 'Ekspedisi Internasional (pilih manual)';
            else if (cityInfo.zone !== 1 && weightKg > 10) autoCourier = 'Lion Cargo (ongkir dikonfirmasi admin)';
            else autoCourier = cityInfo.zone === 1 ? 'JNE / J&T Reguler' : 'J&T Reguler / Lion Parcel';
        }
        // Barang yang sudah diambil tidak akan dikirim ke mana-mana: kurirnya
        // dipaksa "ambil langsung" supaya alur Kemas & Kirim otomatis dilewati
        // (aturan yang sama dipakai penjualan walk-in), dan ongkirnya nol.
        const courier = barangDiambil ? PICKUP_COURIER
            : (req_shipping_courier && req_shipping_courier.trim()) ? sanitizeCourier(req_shipping_courier) : autoCourier;

        // Detect bordir flags from items for order-level tracking
        const hasBordirLogo = itemDetails.some(i => i.bordir_logo);
        const hasBordirNama = itemDetails.some(i => i.bordir_nama);

        // Externalize base64 logos → Storage URLs (fallback to base64 if upload fails)
        // so the orders table doesn't store multi-MB images inline.
        const embDetailsStored = await externalizeEmbroideryLogos(embroidery_details);

        // Logo is "provided" when an actual image exists (URL or remaining base64),
        // as opposed to the "kirim via WA" placeholder text.
        const logoAlreadyProvided = hasBordirLogo && Array.isArray(embDetailsStored) &&
            embDetailsStored.some(e => e.type === 'logo' && typeof e.value === 'string' &&
                (e.value.startsWith('http') || e.value.startsWith('data:image/')));

        const orderCode = generateOrderCode(safeOrderSource);

        // Atomic: insert order + all items in one transaction. Either all rows land
        // or none — no orphan orders with missing items.
        const orderId = await withTransaction(async (client) => {
            // ── PALANG KETERSEDIAAN (pembeli website) ─────────────────────────
            // Tahanan saja tidak cukup kalau dua pembeli menekan "checkout" nyaris
            // bersamaan: keduanya sempat melihat stok masih ada. Baris inventory
            // dikunci lebih dulu (FOR UPDATE) supaya kedua permintaan berbaris, lalu
            // tahanan dibaca ULANG di dalam antrean itu — yang kedua melihat tahanan
            // yang pertama dan ditolak, bukan menumpuk di kasir.
            //
            // Kasir (admin) SENGAJA tidak dipalang: admin memang berhak membuat
            // Pre-Order untuk barang yang stoknya kurang, dan dia melihat sendiri
            // angka "ditahan" di dropdownnya.
            if (!isAdmin) {
                const perVarian = new Map();
                for (const it of itemDetails) {
                    if (!holdBarisMenahan(it)) continue;
                    const vt = it.variant_type || 'null';
                    const k = `${it.product_id}|${it.size}|${it.color}|${vt}`;
                    if (!perVarian.has(k)) perVarian.set(k, { product_id: it.product_id, size: it.size,
                        color: it.color, variant_type: vt, nama: it.product_name, quantity: 0 });
                    perVarian.get(k).quantity += Number(it.quantity || 0);
                }
                const kurang = [];
                for (const v of perVarian.values()) {
                    const inv = await client.query(
                        'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                        [v.product_id, v.size, v.color, v.variant_type]);
                    const fisik = inv.rows[0] ? parseInt(inv.rows[0].stock) : 0;
                    const held = await client.query(
                        `SELECT COALESCE(SUM(quantity),0)::int AS held FROM stock_holds
                          WHERE released_at IS NULL AND expires_at > $1
                            AND product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`,
                        [new Date(), v.product_id, v.size, v.color, v.variant_type]);
                    const tersedia = Math.max(0, fisik - Number(held.rows[0].held || 0));
                    if (tersedia < v.quantity)
                        kurang.push(`${v.nama || 'Produk'} ${v.color}/${v.size} — tersisa ${tersedia}, diminta ${v.quantity}`);
                }
                if (kurang.length) {
                    const e = new Error(`Maaf, stoknya keburu diambil pembeli lain: ${kurang.join('; ')}. Silakan ubah jumlah atau pilih varian lain.`);
                    e.statusCode = 409;
                    throw e;
                }
            }

            if (posSession && posSession.mode === 'collab')
                safeReceiptNo = await nomorKwitansiPosBerikut(client, posSession.partner_id);
            const orderResult = await client.query(
                `INSERT INTO orders (order_code, customer_name, customer_phone, customer_email, customer_address,
                  shipping_city, shipping_courier, shipping_weight_kg, shipping_cost, total_amount,
                  embroidery_details, has_bordir_logo, has_bordir_nama, bordir_status, notes, order_source,
                  payment_method, discount_percent, discount_amount, discount_label, bordir_logo_requested, billing_to, invoice_date, dp_amount, invoice_notes,
                  partner_id, receipt_no, voucher_no)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28) RETURNING id`,
                [orderCode, customer_name, customer_phone, safeEmail, customer_address,
                 shipping_city || '', courier, weightKg, shippingCost, total,
                 embDetailsStored ? JSON.stringify(embDetailsStored) : null,
                 hasBordirLogo, hasBordirNama,
                 (hasBordirLogo || hasBordirNama) ? 'pending' : null,
                 notes || '',
                 safeOrderSource,
                 safePaymentMethod,
                 safeDiscountPct,
                 discountAmount,
                 discountLabel,
                 logoAlreadyProvided,
                 safeBillingTo,
                 safeInvoiceDate,
                 safeDpAmount,
                 safeInvoiceNotes,
                 safePartnerId,
                 safeReceiptNo, safeVoucherNo]
            );
            const newOrderId = orderResult.rows[0].id;
            if (posSession)
                await client.query('UPDATE orders SET pos_session_id = $1 WHERE id = $2', [posSession.id, newOrderId]);

            for (const item of itemDetails) {
                await client.query(
                    `INSERT INTO order_items (order_id, product_id, size, color, variant_type, quantity, price, bordir_nama, bordir_logo, is_bonus, bordir_nama_price, bordir_logo_price, is_custom_size, is_po, is_custom_product, custom_product_name, custom_product_category, unit_cogs, bordir_nama_cogs, bordir_logo_cogs, packaging_cogs, total_cogs)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
                    [newOrderId, item.is_custom_product ? null : item.product_id, item.size, item.color,
                        item.variant_type || 'null', item.quantity, item.price,
                        item.bordir_nama || false, item.bordir_logo || false, item.is_bonus || false,
                        item.bordir_nama_price ?? null, item.bordir_logo_price ?? null, item.is_custom_size || false, item.is_po || false,
                        item.is_custom_product || false, item.custom_product_name || null, item.custom_product_category || null,
                        item.unit_cogs || 0, item.bordir_nama_cogs || 0, item.bordir_logo_cogs || 0, item.packaging_cogs || 0, item.total_cogs || 0]
                );
            }

            // ── BARANG DIAMBIL DULU ───────────────────────────────────────────
            // Barangnya keluar dari rak SEKARANG, jadi stoknya dipotong sekarang —
            // bukan ditahan. Menahannya saja tidak cukup: tahanan itu kedaluwarsa
            // sendiri setelah 72 jam, dan sesudahnya sistem akan mengira barang yang
            // sudah dibawa pulang masih ada di rak.
            if (barangDiambil) {
                const perVarian = new Map();
                for (const it of itemDetails) {
                    if (!holdBarisMenahan(it)) continue;   // PO/custom tidak punya barang fisik
                    const vt = it.variant_type || 'null';
                    const k = `${it.product_id}|${it.size}|${it.color}|${vt}`;
                    if (!perVarian.has(k)) perVarian.set(k, { product_id: it.product_id, size: it.size,
                        color: it.color, variant_type: vt, quantity: 0 });
                    perVarian.get(k).quantity += Number(it.quantity || 0);
                }
                for (const v of perVarian.values()) {
                    const invRes = await client.query(
                        'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                        [v.product_id, v.size, v.color, v.variant_type]);
                    const stockBefore = invRes.rows[0] ? parseInt(invRes.rows[0].stock) : 0;
                    if (stockBefore < v.quantity) {
                        const e = new Error(`Stok tidak cukup untuk diserahkan: ${v.color}/${v.variant_type}/${v.size} tersisa ${stockBefore}, dibutuhkan ${v.quantity}.`);
                        e.statusCode = 409; throw e;
                    }
                    await client.query(
                        'UPDATE inventory SET stock = stock - $1::int WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5',
                        [v.quantity, v.product_id, v.size, v.color, v.variant_type]);
                    await client.query(
                        `INSERT INTO stock_movements
                         (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                         VALUES ($1,$2,$3,$4,'order_out',$5,$6,$7,$8,$9,$10)`,
                        [v.product_id, v.size, v.color, v.variant_type, -v.quantity, stockBefore,
                         stockBefore - v.quantity, `Barang diambil dulu ${orderCode}`, newOrderId,
                         authUser?.username || 'admin']);
                }
                await client.query(`UPDATE orders SET picked_up_at = NOW() WHERE id = $1`, [newOrderId]);
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by)
                     VALUES ($1,'edit',NULL,$2,$3)`,
                    [newOrderId, 'Barang diserahkan di muka (bayar belakangan) — stok sudah dipotong saat ini.',
                     authUser?.username || 'admin']);
            }
            // Jejak audit kalau ada baris yang kena diskon produk — supaya harga yang
            // berbeda dari katalog punya penjelasan yang bisa dibaca nanti.
            const barisDiskon = itemDetails.filter(it => it.diskon_produk);
            if (barisDiskon.length) {
                const rincian = barisDiskon.map(it => `${it.product_name} ${it.color}`
                    + (it.variant_type && it.variant_type !== 'null' ? ' ' + it.variant_type : '')
                    + `: Rp ${Number(it.harga_katalog_asli).toLocaleString('id-ID')} -> Rp ${Number(it.base_price).toLocaleString('id-ID')}`
                    + (it.diskon_produk.label ? ` (${it.diskon_produk.label})` : '')).join('; ');
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by)
                     VALUES ($1,'edit',NULL,$2,$3)`,
                    [newOrderId, `Diskon produk terpakai — ${rincian}`, authUser?.username || 'system']);
            }

            // Tahan stoknya selama order ini menunggu pembayaran, supaya pembeli
            // lain tidak ikut memesan potongan yang sama. Order gratis (total 0)
            // dilewati: stoknya dipotong betulan beberapa baris di bawah, jadi
            // menahannya lagi berarti menghitung barang yang sama dua kali.
            // Temporary Order juga tidak menahan — stoknya sudah keluar (test_out).
            // Barang yang sudah diambil juga tidak ditahan: stoknya sudah dipotong.
            if (!(isAdmin && total === 0) && safeOrderSource !== 'test_size' && !barangDiambil) {
                await pasangTahanan(client, newOrderId, itemDetails, safeOrderSource);
            }

            // Auto-confirm order gratis (total = 0): kalau semua produk bonus + ongkir 0
            // (mis. free giveaway internal, endorsement barang), lewati step "Konfirmasi
            // Bayar" — tidak ada bukti bayar yg perlu diupload. Set langsung ke status
            // berikutnya (mirror confirm-payment logic). Gate isAdmin: hanya admin yg bisa
            // set is_bonus, jadi total=0 hanya bisa muncul dari Kasir admin.
            if (isAdmin && total === 0) {
                const isPickupAuto = (courier || '').trim() === PICKUP_COURIER;
                // Bordir → 'bordir'; pickup no-bordir → langsung 'done'; else → 'confirmed' (kemas).
                const autoStatus = (hasBordirLogo || hasBordirNama)
                    ? 'bordir'
                    : (isPickupAuto ? 'done' : 'confirmed');
                const actor = authUser?.username || 'admin';
                // ── POTONG STOK (BUG FIX) ─────────────────────────────────────
                // Auto-confirm dulu TIDAK mengurangi inventory — deduksi hanya ada
                // di confirm-payment yg di-skip untuk order gratis → stok tak berkurang.
                // Mirror logic confirm-payment: agregasi per varian fisik, skip
                // custom/PO (tak punya row inventory / deduct saat receive), FOR UPDATE
                // lock + hard check anti-oversell, log order_out. Bonus IKUT dipotong
                // (barang tetap keluar gudang meski gratis).
                const freeVariantTotals = new Map();
                // Barang diambil dulu sudah memotong stok di blok sebelumnya.
                // Tanpa penjagaan ini, pesanan gratis YANG SEKALIGUS diambil dulu
                // akan memotong barang yang sama dua kali.
                for (const it of (barangDiambil ? [] : itemDetails)) {
                    if (it.is_custom_size || it.is_po || it.is_custom_product) continue;
                    const vt = it.variant_type || 'null';
                    const k = `${it.product_id}|${it.size}|${it.color}|${vt}`;
                    if (!freeVariantTotals.has(k)) freeVariantTotals.set(k, { product_id: it.product_id, size: it.size, color: it.color, variant_type: vt, quantity: 0 });
                    freeVariantTotals.get(k).quantity += it.quantity;
                }
                for (const v of freeVariantTotals.values()) {
                    const invRes = await client.query(
                        'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                        [v.product_id, v.size, v.color, v.variant_type]
                    );
                    const stockBefore = invRes.rows[0] ? parseInt(invRes.rows[0].stock) : 0;
                    if (stockBefore < v.quantity) {
                        const e = new Error(`Stok tidak cukup untuk order gratis: ${v.color}/${v.variant_type}/${v.size} tersisa ${stockBefore}, dibutuhkan ${v.quantity}. Sesuaikan stok atau tandai Pre-Order.`);
                        e.statusCode = 409; throw e;
                    }
                    const stockAfter = stockBefore - v.quantity;
                    await client.query(
                        'UPDATE inventory SET stock = stock - $1::int WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5',
                        [v.quantity, v.product_id, v.size, v.color, v.variant_type]
                    );
                    await client.query(
                        `INSERT INTO stock_movements
                         (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                         VALUES ($1,$2,$3,$4,'order_out',$5,$6,$7,$8,$9,$10)`,
                        [v.product_id, v.size, v.color, v.variant_type, -v.quantity, stockBefore, stockAfter, `Order gratis ${orderCode}`, newOrderId, actor]
                    );
                }
                await client.query(
                    `UPDATE orders SET payment_status = 'paid', order_status = $1, paid_at = NOW(), updated_at = NOW() WHERE id = $2`,
                    [autoStatus, newOrderId]
                );
                // Audit photo step 'payment' tanpa foto — tidak ada bukti bayar untuk order gratis.
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'payment',NULL,$2,$3)`,
                    [newOrderId, 'Auto-confirmed: total Rp 0 (bonus/free)', actor]
                );
                // Pickup langsung done → catat audit 'done' juga (konsisten dgn confirm-payment).
                if (autoStatus === 'done') {
                    await client.query(
                        `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'done',NULL,$2,$3)`,
                        [newOrderId, 'Diambil langsung di event/walk-in', actor]
                    );
                }
            }
            return newOrderId;
        });

        // Rich WA notification for admin (sent AFTER commit — failure here doesn't
        // invalidate the order; just logs and the customer still gets success)
        const itemSummary = itemDetails.map(i => {
            let line = `• ${i.product_name} (${i.color}${i.variant_type && i.variant_type !== 'null' ? ', ' + i.variant_type : ''}, ${i.size}) x${i.quantity}`;
            if (i.is_custom_size) line += ` [Custom]`;
            if (i.is_custom_product) line += ` [Custom Product]`;
            if (i.is_po) line += ` [PRE-ORDER]`;
            if (i.bordir_nama) line += ` [Bordir Nama]`;
            if (i.bordir_logo) line += ` [Bordir Logo]`;
            if (i.is_bonus) line += ` [BONUS]`;
            line += ` = ${i.is_bonus ? 'GRATIS' : 'Rp ' + (i.price * i.quantity).toLocaleString('id-ID')}`;
            return line;
        }).join('\n');

        // Helper: keep WA messages light. base64 → label; Storage URL → show the link
        // (admin can open it); otherwise the placeholder text.
        const safeEmbVal = (e) => {
            if (e.type === 'logo') {
                const v = typeof e.value === 'string' ? e.value : '';
                if (v.startsWith('data:image/')) return '(Logo sudah diupload)';
                if (v.startsWith('http')) return v;
                return v || 'kirim via WA';
            }
            // Nama: render baris ke-2 inline kalau ada (mis. "dr. James // Sp.PD").
            // Pakai " // " separator supaya jelas terbaca di WA single-line context.
            const v1 = e.value || '';
            const v2 = (e.value_line2 || '').trim();
            const sep = e.value_underline ? ' | garis pemisah | ' : ' // ';
            return v2 ? `${v1}${sep}${v2}` : v1;
        };
        const embroiderySection = embDetailsStored && embDetailsStored.length > 0
            ? `\n\n🧵 *Detail Bordir:*\n` + embDetailsStored.map(e =>
                `• ${e.item_label}: ${e.type === 'nama' ? 'Nama: ' + safeEmbVal(e) : 'Logo: ' + safeEmbVal(e)}`
              ).join('\n')
            : '';

        // Direktori client ikut diperbarui tiap ada pesanan, jadi autofill Kasir selalu
        // segar tanpa perlu backfill ulang. Dipanggil setelah pesanan COMMIT dan tidak
        // pernah melempar — gagal mencatat kontak tidak boleh menggagalkan pesanan.
        await upsertClientDirectory({
            phone: customer_phone, name: customer_name, email: safeEmail,
            address: customer_address, city: shipping_city
        });

        const discountLine = discountAmount > 0
            ? `🏷️ ${discountLabel}: -Rp ${discountAmount.toLocaleString('id-ID')}\n`
            : '';

        const waMsg =
            `🛍️ *PESANAN BARU! #${orderCode}*\n\n` +
            `👤 ${customer_name}\n` +
            `📱 ${customer_phone}\n` +
            `📍 ${customer_address}\n` +
            `🏙️ Kota: ${shipping_city || '-'} (${courier})\n\n` +
            `🧾 *Detail Produk:*\n${itemSummary}${embroiderySection}\n\n` +
            `📦 Ongkir: Rp ${shippingCost.toLocaleString('id-ID')}\n` +
            discountLine +
            `💰 *TOTAL: Rp ${total.toLocaleString('id-ID')}*\n\n` +
            `⏳ Menunggu Pembayaran`;
        // Skip WA notification to admin for manually-input WA orders (admin already knows)
        // Wrap in try/catch — Fonnte API failure must NOT fail the order response,
        // since the order is already committed at this point.
        if (safeOrderSource === 'website') {
            try { await sendWANotification(waMsg); }
            catch (waErr) { console.error('WA notify (new order) failed:', waErr?.message || waErr); }
        }

        // ⚠️ Immediate reminder if bordir logo ordered
        if (hasBordirLogo) {
            const logoItems = embDetailsStored
                ? embDetailsStored.filter(e => e.type === 'logo').map(e => `• ${e.item_label}: ${safeEmbVal(e)}`).join('\n')
                : '(lihat detail pesanan)';
            try { await sendWANotification(
                `🔔 *REMINDER: BORDIR LOGO - #${orderCode}*\n\n` +
                `Customer ${customer_name} memesan bordir logo!\n\n` +
                `🎨 Detail logo:\n${logoItems}\n\n` +
                `❗ Segera hubungi customer untuk meminta file logo bordir.\n` +
                `📱 WA Customer: ${customer_phone}`
            ); }
            catch (waErr) { console.error('WA notify (bordir reminder) failed:', waErr?.message || waErr); }
        }

        res.json({
            message: 'Pesanan berhasil dibuat',
            id: orderId,
            order_id: orderId,
            order_code: orderCode,
            total_amount: total,
            shipping_cost: shippingCost,
            courier,
            discount_percent: safeDiscountPct,
            discount_amount: discountAmount,
            discount_label: discountLabel,
            dp_amount: safeDpAmount
        });
    } catch (err) {
        if (isReceiptConflict(err)) return res.status(409).json({ error: 'Nomor kwitansi ini sudah dipakai order lain di partner yang sama. Satu lembar kwitansi hanya untuk satu order.' });
        // Palang ketersediaan (409) & stok kurang order gratis (409) memberi
        // statusCode sendiri — jangan diturunkan jadi 500, pembeli butuh tahu alasannya.
        res.status(err.statusCode || 500).json({ error: err.message });
    }
});

// PUT /api/orders/:id/confirm-payment  (multipart: payment_proof photo)
// Ubah unit yang kekurangan stok pada satu varian jadi Pre-Order, di dalam
// transaksi konfirmasi bayar. Dipanggil hanya kalau admin sudah menyetujui
// lewat flag po_shortfall. `items` dimutasi supaya blok PO di bawahnya melihat
// keadaan terbaru.
//
// Urutan baris yang dikorbankan: baris TANPA bordir dulu (baris bordir dipakai
// invoice/Format Order lewat order_items, membelahnya mengubah tampilan), lalu
// yang paling baru. Baris dibelah hanya bila kekurangannya lebih kecil dari
// qty barisnya; salinan barunya memakai kolom yang sama persis (COGS dibagi
// proporsional karena total_cogs = per-unit x qty).
async function konversiKekuranganKePO(client, items, x) {
    let sisa = x.kurang;
    const kandidat = items
        .filter(it => !it.is_po && !it.is_custom_size && !it.is_custom_product
            && it.product_id === x.product_id && it.size === x.size && it.color === x.color && it.variant_type === x.variant_type)
        .sort((a, b) => ((a.bordir_nama || a.bordir_logo) ? 1 : 0) - ((b.bordir_nama || b.bordir_logo) ? 1 : 0) || b.id - a.id);
    let dijadikan = 0;
    for (const it of kandidat) {
        if (sisa <= 0) break;
        if (it.quantity <= sisa) {
            await client.query('UPDATE order_items SET is_po = TRUE, po_fulfilled = FALSE WHERE id = $1', [it.id]);
            it.is_po = true; it.po_fulfilled = false;
            sisa -= it.quantity; dijadikan += it.quantity;
            continue;
        }
        // Belah: baris asli tetap stok, salinannya jadi PO sebanyak `sisa`.
        const perUnitCogs = Math.round(Number(it.total_cogs || 0) / it.quantity);
        const tetap = it.quantity - sisa;
        await client.query('UPDATE order_items SET quantity = $1, total_cogs = $2 WHERE id = $3',
            [tetap, perUnitCogs * tetap, it.id]);
        const salinan = { ...it, quantity: sisa, total_cogs: perUnitCogs * sisa, is_po: true, po_fulfilled: false };
        delete salinan.id;
        const kolom = Object.keys(salinan);
        const ins = await client.query(
            `INSERT INTO order_items (${kolom.join(', ')}) VALUES (${kolom.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`,
            kolom.map(c => salinan[c])
        );
        it.quantity = tetap; it.total_cogs = perUnitCogs * tetap;
        items.push({ ...salinan, id: ins.rows[0].id });
        dijadikan += sisa; sisa = 0;
    }
    if (sisa > 0) { const e = new Error('Gagal mengubah kekurangan jadi Pre-Order'); e.statusCode = 500; throw e; }
    return dijadikan;
}

app.put('/api/orders/:id/confirm-payment', requireMenu('orders','edit'), upload.single('payment_proof'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.payment_status === 'paid') return res.status(400).json({ error: 'Sudah dikonfirmasi' });

        // Order Bonus/Free tidak ada pembayaran nyata, dan order Voucher (promo
        // partner, 17 Sep 2026) dibayar partner lewat tagihan, bukan transfer dari
        // pembeli → bukti transfer opsional untuk keduanya.
        const isFreeOrder = order.payment_method === 'Bonus/Free' || order.payment_method === 'Voucher';
        // Mode POS (James, 2 Des 2026): penjualan tatap muka tanpa foto bukti;
        // pengamannya rekap tutup kasir (setoran tunai & mutasi QRIS/transfer).
        // Metode bayar dipilih di layar bayar, sesudah total dari server terlihat.
        const isPosOrder = !!order.pos_session_id;
        let posMetode = null;
        if (isPosOrder && order.order_source !== 'collaboration_event') {
            const m = String((req.body && req.body.payment_method) || order.payment_method || '').trim();
            if (!POS_METODE_BAYAR.includes(m))
                return res.status(400).json({ error: 'Pilih metode bayar: Cash, QRIS, atau Transfer.' });
            posMetode = m;
        }
        if (!req.file && !isFreeOrder && !isPosOrder) return res.status(400).json({ error: 'Foto bukti pembayaran wajib diupload' });

        // Upload to Supabase BEFORE the transaction — external call, can be slow.
        // If TX later fails, the photo becomes orphan (harmless, tiny size).
        const photoUrl = req.file
            ? await uploadToSupabase(req.file.buffer, req.file.originalname, 'orders', { optimize: true })
            : null;

        const items = await dbAll('SELECT * FROM order_items WHERE order_id = $1', [order.id]);

        // Atomic: photo record + inventory deduct (with FOR UPDATE lock) + movement log
        // + order status update. Either all land or all roll back.
        const { nextStatus, sendBordirWA } = await withTransaction(async (client) => {
            // Lock the order row + recheck inside the TX. Two admins / double-clicks
            // could both pass the pre-TX check above; the row lock serializes them so
            // the second one sees 'paid' and aborts (no double stock deduction).
            const lockRes = await client.query('SELECT payment_status FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
            if (!lockRes.rows[0]) { const e = new Error('Pesanan tidak ditemukan'); e.statusCode = 404; throw e; }
            if (lockRes.rows[0].payment_status === 'paid') {
                const e = new Error('Pembayaran sudah dikonfirmasi (oleh proses lain)'); e.statusCode = 409; throw e;
            }
            // Save photo proof (skip untuk order Bonus/Free tanpa bukti upload)
            if (photoUrl) {
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,$2,$3,$4,$5)`,
                    [order.id, 'payment', photoUrl, (req.body && req.body.note) || '', req.user.username]
                );
            }

            // Temporary order (trial/loan) — stock SUDAH terdeduct saat trial dikirim
            // (movement_type='test_out' di POST /api/temp-orders). Confirm-payment di sini
            // hanya finalize status: tagihan diterima, transisi ke pending_return atau done.
            // Skip stock deduction + skip aggregation di bawah.
            const isTrialOrder = order.order_source === 'test_size';
            // Barang diambil dulu: stoknya SUDAH dipotong saat diserahkan (lihat
            // picked_up_at di POST /api/orders). Memotongnya lagi di sini berarti
            // satu barang hilang dua kali dari sistem.
            const sudahDiambil = !!order.picked_up_at;

            // Aggregate per physical variant first — bordir splits (plain + nama + logo)
            // share one inventory row, so summing avoids missing the true total demand.
            const variantTotals = new Map();
            if (!isTrialOrder && !sudahDiambil) {
                for (const it of items) {
                    // Custom-size lines have no inventory row → never deduct (and skip the
                    // hard stock check below, which would otherwise throw a false 409).
                    // Pre-Order lines are deferred: stock is allocated/deducted later at
                    // receive (FIFO), not here — so skip them at confirm too.
                    if (it.is_custom_size || it.is_po || it.is_custom_product) continue;
                    const k = `${it.product_id}|${it.size}|${it.color}|${it.variant_type}`;
                    if (!variantTotals.has(k)) variantTotals.set(k, { product_id: it.product_id, size: it.size, color: it.color, variant_type: it.variant_type, quantity: 0 });
                    variantTotals.get(k).quantity += it.quantity;
                }
            }

            // ── STOK KURANG SAAT KONFIRMASI ───────────────────────────────────
            // Stok TIDAK ditahan saat order dibuat; baru dipotong di sini. Di antara
            // keduanya stok bisa berkurang (order lain lunas duluan, barang dibawa ke
            // event, koreksi). Dulu jalan buntu: 409 "Sesuaikan stok atau batalkan".
            // Sekarang dua tahap:
            //   1) tanpa flag  -> 409 + daftar `shortfall` (dashboard tampilkan dialog)
            //   2) po_shortfall=1 -> unit yang kurang DIUBAH jadi Pre-Order (baris
            //      dibelah bila perlu), stok yang ada dipotong, konfirmasi lanjut.
            // Semua lock FOR UPDATE diambil dulu sebelum ada yang dipotong, supaya
            // daftar kekurangan lengkap dalam sekali tolak.
            const poShortfall = ['1', 'true', 'on'].includes(String((req.body && req.body.po_shortfall) || '').toLowerCase());
            const stokAwal = new Map();
            const kekurangan = [];
            for (const [k, v] of variantTotals) {
                const invRes = await client.query(
                    'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                    [v.product_id, v.size, v.color, v.variant_type]
                );
                const stockBefore = invRes.rows[0] ? parseInt(invRes.rows[0].stock) : 0;
                stokAwal.set(k, stockBefore);
                if (stockBefore < v.quantity) {
                    kekurangan.push({ key: k, product_id: v.product_id, size: v.size, color: v.color, variant_type: v.variant_type,
                                      stock: stockBefore, needed: v.quantity, kurang: v.quantity - stockBefore });
                }
            }
            if (kekurangan.length && !poShortfall) {
                const rincian = kekurangan.map(x => `${x.color}/${x.variant_type}/${x.size} tersisa ${x.stock}, dibutuhkan ${x.needed}`).join('; ');
                const e = new Error(`Stok tidak cukup untuk konfirmasi: ${rincian}. Jadikan kekurangannya Pre-Order, sesuaikan stok, atau batalkan pesanan.`);
                e.statusCode = 409;
                e.payload = { shortfall: kekurangan.map(({ key, ...x }) => x), can_po: true };
                throw e;
            }
            const catatanPO = [];
            for (const x of kekurangan) {
                const dijadikanPO = await konversiKekuranganKePO(client, items, x);
                variantTotals.get(x.key).quantity = x.stock;   // potong hanya yang ada
                catatanPO.push(`${x.color}/${x.variant_type}/${x.size} ${dijadikanPO} pcs`);
            }
            if (catatanPO.length) {
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'edit',NULL,$2,$3)`,
                    [order.id, `Stok kurang saat konfirmasi bayar; dijadikan Pre-Order: ${catatanPO.join(', ')}`, req.user.username]
                );
            }

            // Deduct inventory + log order_out. Lock sudah dipegang di atas.
            for (const [k, v] of variantTotals) {
                if (v.quantity <= 0) continue;
                const stockBefore = stokAwal.get(k);
                const stockAfter = stockBefore - v.quantity;
                await client.query(
                    `UPDATE inventory SET stock = stock - $1::int WHERE product_id = $2 AND size = $3 AND color = $4 AND variant_type = $5`,
                    [v.quantity, v.product_id, v.size, v.color, v.variant_type]
                );
                await client.query(
                    `INSERT INTO stock_movements
                     (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                     VALUES ($1,$2,$3,$4,'order_out',$5,$6,$7,$8,$9,$10)`,
                    [v.product_id, v.size, v.color, v.variant_type,
                     -v.quantity, stockBefore, stockAfter,
                     `Order ${order.order_code}`, order.id, req.user.username]
                );
            }

            // Stok sudah dipotong betulan di atas. Tahanannya WAJIB dilepas di sini
            // — kalau tidak, barang yang sama terhitung dua kali (sekali sebagai
            // stok yang hilang, sekali sebagai tahanan) dan varian ini terlihat
            // habis padahal masih ada.
            await lepasTahanan(client, order.id, 'lunas');

            // ── PO PAID-AFTER-RECEIVE FIX ─────────────────────────────────────
            // Skenario: stok PO datang SEBELUM customer bayar. Endpoint receive
            // cuma fulfill PO yg sudah paid (FIFO), jadi order ini di-skip.
            // Saat customer akhirnya bayar, tanpa block ini, item PO tetap stuck
            // (`is_po=true && po_fulfilled=false`) padahal stok sudah tersedia,
            // gate "Tunggu PO" gak akan lepas. Bug aslinya: 19 Jun 2026, order
            // WS-WA-20260528-9582 Susan — fixed via SQL manual + block ini.
            //
            // Logic: untuk setiap is_po item, kalau stok sekarang ≥ qty → fulfill
            // inline (deduct + mark + log). Kalau belum cukup, biarkan stuck
            // sampai receive berikutnya (FIFO sequence tetap dijaga).
            // Skip trial (gak punya is_po) + custom (manual fulfill via UI).
            if (!isTrialOrder) {
                for (const it of items) {
                    if (!it.is_po || it.po_fulfilled) continue;
                    if (it.is_custom_size || it.is_custom_product) continue;
                    const invPO = await client.query(
                        'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                        [it.product_id, it.size, it.color, it.variant_type]
                    );
                    const poBefore = invPO.rows[0] ? parseInt(invPO.rows[0].stock) : 0;
                    if (poBefore < it.quantity) continue;
                    const poAfter = poBefore - it.quantity;
                    await client.query(
                        'UPDATE inventory SET stock = stock - $1::int WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5',
                        [it.quantity, it.product_id, it.size, it.color, it.variant_type]
                    );
                    await client.query(
                        'UPDATE order_items SET po_fulfilled = TRUE WHERE id = $1',
                        [it.id]
                    );
                    await client.query(
                        `INSERT INTO stock_movements
                         (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                         VALUES ($1,$2,$3,$4,'order_out',$5,$6,$7,$8,$9,$10)`,
                        [it.product_id, it.size, it.color, it.variant_type,
                         -it.quantity, poBefore, poAfter,
                         `PO terpenuhi (paid-after-receive) ${order.order_code}`,
                         order.id, req.user.username]
                    );
                }
            }

            // Determine next status:
            // - Trial order → routing khusus: kalau ada item yg dibalikin → test_pending_return
            //   (admin tunggu fisik barang balik), kalau semua kept → langsung done.
            // - bordir → 'bordir' (perlu proses 1 minggu)
            // - pickup di tempat + no bordir → langsung 'done' (barang sudah diambil
            //   customer di event/walk-in — tak perlu Kemas/Kirim). Audit step 'done'
            //   dicatat utk timeline.
            // - else → 'confirmed' (siap dikemas)
            const hasBordir = order.has_bordir_logo || order.has_bordir_nama;
            const isPickup = (order.shipping_courier || '').trim() === PICKUP_COURIER;

            // ── PICKUP + ITEM CUSTOM ──────────────────────────────────────────
            // Pickup/walk-in melompati Kemas & Kirim, padahal gate custom
            // (po_fulfilled) normalnya baru lepas di tahap Kemas. Akibatnya line
            // custom nyangkut SELAMANYA di menu Pre-Order: tombol "Tandai Siap"
            // ditolak karena order sudah 'done' (kasus WS-20260817-3137 Nini,
            // 17 Agu — barang dijual & diserahkan langsung di event).
            // Barangnya sudah pindah tangan di tempat → tandai siap di sini.
            // Custom TIDAK punya baris inventory, jadi tidak ada implikasi stok.
            // PO katalog sengaja TIDAK ikut: fulfill-nya wajib berpasangan dengan
            // potong stok saat receive (FIFO), kalau diflip di sini stok jadi
            // over-count. Lihat guard di bawah.
            if (isPickup && !isTrialOrder) {
                await client.query(
                    `UPDATE order_items SET po_fulfilled = TRUE
                      WHERE order_id = $1 AND po_fulfilled = FALSE
                        AND (is_custom_size = TRUE OR is_custom_product = TRUE)`,
                    [order.id]
                );
            }
            // PO katalog yang belum dipenuhi = barang fisik belum ada, jadi mustahil
            // sudah diambil customer. Jangan auto-'done'; tahan di 'confirmed' supaya
            // alur receive → FIFO fulfill → potong stok tetap jalan.
            const pendingCatPO = isTrialOrder ? 0 : (await client.query(
                `SELECT COUNT(*)::int AS n FROM order_items
                  WHERE order_id = $1 AND is_po = TRUE AND po_fulfilled = FALSE`,
                [order.id]
            )).rows[0].n;

            let ns;
            if (isTrialOrder) {
                const hasReturns = items.some(it => it.is_test_returned === true);
                ns = hasReturns ? 'test_pending_return' : 'done';
            } else {
                ns = hasBordir ? 'bordir' : (isPickup && pendingCatPO === 0 ? 'done' : 'confirmed');
            }
            await client.query(
                `UPDATE orders SET payment_status = 'paid', order_status = $1, paid_at = NOW(), updated_at = NOW() WHERE id = $2`,
                [ns, order.id]
            );
            if (posMetode)
                await client.query('UPDATE orders SET payment_method = $1 WHERE id = $2', [posMetode, order.id]);
            // Audit record utk timeline kalau langsung done (skip Kemas/Kirim).
            if (ns === 'done') {
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'done',NULL,$2,$3)`,
                    [order.id, 'Diambil langsung di event/walk-in', req.user.username]
                );
            }

            // Mark bordir_logo_requested if applicable (inside TX so it's consistent
            // with the status change)
            const shouldSendBordirWA = (order.has_bordir_logo || order.has_bordir_nama) && !order.bordir_logo_requested;
            if (shouldSendBordirWA) {
                await client.query(`UPDATE orders SET bordir_logo_requested = TRUE WHERE id = $1`, [order.id]);
            }
            return { nextStatus: ns, sendBordirWA: shouldSendBordirWA };
        });

        // WA notification AFTER commit — failure here doesn't roll back the payment
        // confirmation, which is already durably persisted.
        if (sendBordirWA) {
            try {
                const embDetails = order.embroidery_details ? JSON.parse(order.embroidery_details) : [];
                const logoItems = embDetails.filter(e => e.type === 'logo').map(e => `• ${e.item_label}: ${e.value}`).join('\n');
                const namaItems = embDetails.filter(e => e.type === 'nama').map(e => `• ${e.item_label}: ${e.value}`).join('\n');
                await sendWANotification(
                    `✅ *BAYAR DIKONFIRMASI - #${order.order_code}*\n\n` +
                    `💰 Pembayaran ${order.customer_name} sudah dikonfirmasi.\n` +
                    `🧵 *Status: Masuk Proses Bordir (estimasi 1 minggu)*\n\n` +
                    (logoItems ? `🎨 Logo bordir:\n${logoItems}\n` : '') +
                    (namaItems ? `✏️ Nama bordir:\n${namaItems}\n` : '') +
                    (order.has_bordir_logo ? `\n❗ Segera request file logo ke customer: ${order.customer_phone}` : '')
                );
            } catch (waErr) { console.error('WA notify (payment confirmed) failed:', waErr?.message || waErr); }
        }

        res.json({ message: 'Pembayaran dikonfirmasi', next_status: nextStatus, photo_url: await signedMediaUrl(photoUrl) });
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message, ...(err.payload || {}) }); }
});

// PUT /api/orders/:id/bordir-done  (multipart: bordir_proof photo)
app.put('/api/orders/:id/bordir-done', requireMenu('orders','edit'), upload.single('bordir_proof'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.order_status !== 'bordir') return res.status(400).json({ error: 'Pesanan tidak dalam status bordir' });
        // Bordir review gate: cuma boleh tandai selesai kalau sudah disetujui.
        // Status lain (pending/rejected/partial_rejected) = bordir tak boleh dimulai/lanjut.
        if (order.bordir_status !== 'approved')
            return res.status(409).json({ error: 'Bordir belum disetujui — review dulu di detail pesanan sebelum tandai selesai.' });
        // Outstanding selisih bordir tambahan harus lunas dulu.
        if (Number(order.additional_amount_due || 0) > 0 && !order.additional_paid_at)
            return res.status(409).json({ error: 'Selisih bordir tambahan belum lunas. Konfirmasi bayar dulu.' });
        // Barang belum ada → bordir mustahil dikerjakan, apalagi diselesaikan. Bordir
        // dijahit DI ATAS garmennya; tidak ada yang bisa dibordir kalau garmennya
        // belum jadi. Dua sumber "barang belum ada", keduanya di-block:
        //   - Custom (size / product): dijahit dari nol, ditandai siap manual
        //     lewat fulfill-po ("Tandai Siap" per item di detail pesanan).
        //   - PO katalog: menunggu stok masuk, otomatis fulfilled saat receive (FIFO).
        //
        // PERUBAHAN 27 Agu 2026 (permintaan James): custom DULU sengaja TIDAK di-block
        // di sini, dengan alasan penjahitan custom bisa jalan paralel dengan bordir
        // katalog. Itu keliru di lapangan — WS-WA-20260824-8914 masuk fase bordir
        // padahal 6 item customnya belum dijahit sama sekali. Urutannya wajib:
        // jahit dulu, baru bordir. Gate 'pack' sudah memeriksa ketiganya sejak awal;
        // sekarang gate bordir disamakan.
        const pendingCustom = await dbGet(
            `SELECT COUNT(*)::int AS n FROM order_items
              WHERE order_id = $1 AND (is_custom_size = TRUE OR is_custom_product = TRUE)
                AND po_fulfilled = FALSE`,
            [order.id]
        );
        if (pendingCustom && pendingCustom.n > 0)
            return res.status(409).json({ error: 'Ada item Custom yang belum selesai dijahit — bordir baru bisa dikerjakan setelah barangnya jadi. Tandai "Siap" per item dulu di detail pesanan.' });

        const pendingCatPO = await dbGet(
            'SELECT COUNT(*)::int AS n FROM order_items WHERE order_id = $1 AND is_po = TRUE AND po_fulfilled = FALSE',
            [order.id]
        );
        if (pendingCatPO && pendingCatPO.n > 0)
            return res.status(409).json({ error: 'Ada item Pre-Order menunggu stok masuk — bordir baru bisa selesai setelah barang ready. Tunggu receive stok katalog.' });

        // Photo OPTIONAL (storage saving): admin confirms via checklist. The step record
        // (who + when + note) is still logged for audit — only the image is skipped.
        const photoUrl = req.file ? await uploadToSupabase(req.file.buffer, req.file.originalname, 'orders', { optimize: true }) : null;

        // Pickup courier: skip Kemas/Kirim → langsung 'done' (mirip flow walk-in).
        const isPickup = (order.shipping_courier || '').trim() === PICKUP_COURIER;
        const nextStatus = isPickup ? 'done' : 'confirmed';

        // Atomic: photo record + status transition (+ audit done kalau langsung selesai)
        await withTransaction(async (client) => {
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,$2,$3,$4,$5)`,
                [order.id, 'bordir', photoUrl, (req.body && req.body.note) || '', req.user.username]
            );
            await client.query(
                `UPDATE orders SET order_status = $1, updated_at = NOW() WHERE id = $2`,
                [nextStatus, order.id]
            );
            if (nextStatus === 'done') {
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'done',NULL,$2,$3)`,
                    [order.id, 'Bordir selesai → diambil langsung di event/walk-in', req.user.username]
                );
            }
        });

        // After commit — WA failure must not fail the response
        await safeWA(
            `🧵 *BORDIR SELESAI - #${order.order_code}*\n\n` +
            `Bordir untuk pesanan ${order.customer_name} sudah selesai.\n` +
            (photoUrl ? `📸 Foto bordir sudah diupload.\n` : '') +
            `➡️ Status: Siap dikemas`,
            'bordir-done'
        );

        res.json({ message: 'Bordir selesai, siap dikemas', photo_url: await signedMediaUrl(photoUrl) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/pack  (multipart: pack_proof photo)
app.put('/api/orders/:id/pack', requireMenu('orders','edit'), upload.single('pack_proof'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.order_status !== 'confirmed') return res.status(400).json({ error: 'Pesanan belum berstatus confirmed/siap kemas' });

        // Bordir guard: order dgn bordir harus sudah disetujui istri sebelum dikemas.
        // Defense-in-depth — frontend gate "Review Bordir Dulu" sudah ada, ini backend safety.
        if ((order.has_bordir_logo || order.has_bordir_nama) && order.bordir_status !== 'approved')
            return res.status(409).json({ error: 'Bordir belum disetujui — review dulu di detail pesanan sebelum kemas.' });

        // Additional bordir (post-payment) guard: kalau ada selisih outstanding, jangan
        // pack — barang sudah ada bordir baru tapi customer belum bayar selisihnya.
        if (Number(order.additional_amount_due || 0) > 0 && !order.additional_paid_at)
            return res.status(409).json({ error: 'Selisih bordir tambahan belum lunas. Konfirmasi bayar dulu dari banner di detail pesanan.' });

        // Pre-Order / Custom guard: an order stays at 'confirmed' until every made-to-order
        // line is ready (po_fulfilled). Catalog PO is fulfilled automatically at receive;
        // custom size is marked ready manually. Block packing/shipping while any line is
        // still waiting — otherwise we'd ship goods we don't have yet.
        const pendingPO = await dbGet(
            'SELECT COUNT(*)::int AS n FROM order_items WHERE order_id = $1 AND (is_po = TRUE OR is_custom_size = TRUE OR is_custom_product = TRUE) AND po_fulfilled = FALSE',
            [order.id]
        );
        if (pendingPO && pendingPO.n > 0)
            return res.status(409).json({ error: 'Ada item Pre-Order / Custom yang belum siap. Tidak bisa dikemas dulu. PO katalog dipenuhi otomatis saat terima stok; item custom tandai "Siap" dulu di detail pesanan.' });

        // Photo OPTIONAL (storage saving): admin confirms via checklist. Step record still logged.
        const photoUrl = req.file ? await uploadToSupabase(req.file.buffer, req.file.originalname, 'orders', { optimize: true }) : null;

        await withTransaction(async (client) => {
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,$2,$3,$4,$5)`,
                [order.id, 'pack', photoUrl, (req.body && req.body.note) || '', req.user.username]
            );
            await client.query(
                `UPDATE orders SET order_status = 'packed', updated_at = NOW() WHERE id = $1`,
                [order.id]
            );
        });

        await safeWA(
            `📦 *DIKEMAS - #${order.order_code}*\n\n` +
            `Pesanan ${order.customer_name} sudah dikemas.\n` +
            (photoUrl ? `📸 Foto kemasan sudah diupload.\n` : '') +
            `➡️ Siap dikirim via ${order.shipping_courier}`,
            'pack'
        );

        res.json({ message: 'Pesanan dikemas', photo_url: await signedMediaUrl(photoUrl) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/ship  (multipart: tracking_number wajib + ship_proof opsional)
// Status transition: packed → shipped. Records tracking number and (optionally)
// a delivery photo. Sends WA notification to the customer with the resi.
app.put('/api/orders/:id/ship', requireMenu('orders','edit'), upload.single('ship_proof'), async (req, res) => {
    try {
        const tracking = (req.body.tracking_number || '').trim();
        const courierOverride = (req.body.shipping_courier_final || '').trim();

        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.order_status !== 'packed') return res.status(400).json({ error: 'Pesanan belum siap dikirim (harus berstatus dikemas dulu)' });
        // Gate DP: uang harus masuk penuh sebelum barang keluar. Order DP boleh
        // diproduksi & dikemas, tapi tidak boleh dikirim sampai pelunasan dikonfirmasi.
        if (Number(order.dp_amount || 0) > 0 && !order.dp_settled_at)
            return res.status(400).json({ error: 'Pelunasan DP belum dikonfirmasi. Selesaikan pelunasan sebelum mengirim pesanan.' });

        const finalCourier = courierOverride || order.shipping_courier || 'Kurir';
        // "Kirim sendiri" (antar langsung) tidak punya nomor resi kurir → resi opsional.
        const isSelfDelivery = finalCourier === 'Kirim sendiri';
        if (!tracking && !isSelfDelivery) return res.status(400).json({ error: 'Nomor resi wajib diisi' });

        // Upload before TX (slow external)
        const photoUrl = req.file
            ? await uploadToSupabase(req.file.buffer, req.file.originalname, 'orders', { optimize: true })
            : null;

        await withTransaction(async (client) => {
            if (photoUrl) {
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,$2,$3,$4,$5)`,
                    [order.id, 'ship', photoUrl, `Resi: ${tracking}${req.body.note ? ' · ' + req.body.note : ''}`, req.user.username]
                );
            }
            if (courierOverride) {
                await client.query(
                    `UPDATE orders SET order_status = 'shipped', tracking_number = $1, shipping_courier = $2, shipped_at = NOW(), updated_at = NOW() WHERE id = $3`,
                    [tracking, courierOverride, order.id]
                );
            } else {
                await client.query(
                    `UPDATE orders SET order_status = 'shipped', tracking_number = $1, shipped_at = NOW(), updated_at = NOW() WHERE id = $2`,
                    [tracking, order.id]
                );
            }
        });

        // Notify customer with tracking number via WA (uses Fonnte target override per-message)
        const customerPhoneDigits = (order.customer_phone || '').replace(/[^0-9]/g, '');
        const customerPhone = customerPhoneDigits.startsWith('62')
            ? customerPhoneDigits
            : customerPhoneDigits.startsWith('0')
                ? '62' + customerPhoneDigits.slice(1)
                : customerPhoneDigits;

        if (customerPhone) {
            const shipBody = isSelfDelivery
                ? `Pesanan Anda sedang dalam proses pengantaran langsung oleh tim Wearscrubs.\n` +
                  `Tim kami akan menghubungi Anda terkait waktu pengantaran.\n\n`
                : `Pesanan Anda sudah dikirim via *${finalCourier}*.\n\n` +
                  `📦 Nomor Resi: *${tracking}*\n\n` +
                  `Silakan lacak melalui website kurir atau aplikasi pengiriman dengan nomor resi di atas.\n\n`;
            await safeWA(
                `🚚 *PESANAN DIKIRIM - #${order.order_code}*\n\n` +
                `Halo ${order.customer_name},\n\n` +
                shipBody +
                `Terima kasih sudah berbelanja di Wearscrubs! 🙏`,
                'ship-customer',
                customerPhone   // send to customer, not admin
            );
        }

        // Notify admin team
        await safeWA(
            `🚚 *DIKIRIM - #${order.order_code}*\n\n` +
            `Pesanan ${order.customer_name} sudah dikirim.\n` +
            `📦 Resi: ${tracking || '(kirim sendiri)'}\n` +
            `📮 Kurir: ${finalCourier}`,
            'ship-admin'
        );

        res.json({ message: 'Pesanan dikirim, resi tercatat', tracking_number: tracking, shipping_courier: finalCourier, photo_url: await signedMediaUrl(photoUrl) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/cancel  (admin only, multipart: refund_proof photo)
app.put('/api/orders/:id/cancel', requireAuth(['admin']), upload.single('refund_proof'), async (req, res) => {
    try {
        const user = req.user;
        if (user.role !== 'admin') return res.status(403).json({ error: 'Hanya admin yang bisa membatalkan pesanan' });
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.order_status === 'cancelled') return res.status(400).json({ error: 'Sudah dibatalkan' });
        if (order.order_status === 'done') return res.status(400).json({ error: 'Pesanan sudah selesai, tidak bisa dibatalkan' });
        // Barang yang sudah dikirim tidak bisa dibatalkan: stok sudah keluar fisik ke
        // kurir/customer, restore +qty akan menciptakan stok hantu. Cancel hanya sampai 'packed'.
        if (order.order_status === 'shipped')
            return res.status(400).json({ error: 'Pesanan sudah dikirim — tidak bisa dibatalkan. Jika barang kembali (retur), tangani via stok manual / Tukar Size.' });
        // Trial di test_pending_return: customer sudah bayar utk kept items, returned items
        // tinggal dikonfirmasi terima. Cancel di sini ambigu — pakai endpoint receive-returns
        // utk closing yg proper (atau revisi keep/return via flow lain).
        if (order.order_source === 'test_size' && order.order_status === 'test_pending_return')
            return res.status(400).json({ error: 'Trial di status test_pending_return — gunakan "Terima Barang" utk menutup. Cancel di sini akan menabrak record bayar yg sudah masuk.' });
        // Trial flag — restore stock dgn movement 'test_return' (bukan order_cancel_restore)
        // dan skip refund auto-create (trial belum ada pembayaran nyata sampai test_pending_pay paid).
        const isTrialOrder = order.order_source === 'test_size';

        const { cancel_reason, set_bordir_status } = req.body;
        // Audit hook: caller (mis. flow "Tolak Bordir") boleh sekalian set bordir_status
        // jadi 'rejected' supaya alasan struktural pembatalan terekam di kolom yg tepat.
        // Restrict ke nilai valid; kalau dikirim sampah, abaikan (anti-injection).
        const safeBordirStatus = (set_bordir_status === 'rejected' || set_bordir_status === 'pending')
            ? set_bordir_status : null;
        // Optional context attachment (mis. screenshot percakapan dengan customer).
        // NOT a "refund proof" — refund flow is separate via the Refund module.
        // For paid orders, a refund record is auto-created with status='pending' so
        // admin follows up the actual money transfer through that flow.
        const cancelContextUrl = req.file
            ? await uploadToSupabase(req.file.buffer, req.file.originalname, 'orders', { optimize: true })
            : null;

        // Atomic: stock restore (if paid OR trial) + photo + cancel update — all-or-nothing.
        // Trial: stock dipotong di test_sent (sebelum payment), jadi restore dipicu oleh
        // isTrialOrder, BUKAN payment_status. Movement type 'test_return' utk audit clarity.
        await withTransaction(async (client) => {
            // Barang diambil dulu: stok sudah keluar saat diserahkan walaupun belum
            // dibayar. Kalau pesanannya batal, barangnya kembali ke rak — tanpa baris
            // ini, stoknya hilang selamanya dari sistem.
            const shouldRestoreStock = isTrialOrder || order.payment_status === 'paid' || !!order.picked_up_at;
            if (shouldRestoreStock) {
                const itemsRes = await client.query('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
                for (const item of itemsRes.rows) {
                    // Custom-size / Custom-Product lines were never deducted at confirm →
                    // nothing to restore (and they have no inventory row; restoring would
                    // just log a bogus ledger entry).
                    if (item.is_custom_size || item.is_custom_product) continue;
                    // Pre-Order lines: only fulfilled ones had stock deducted (at receive).
                    // An unfulfilled PO was never deducted → skip (restoring would inflate stock).
                    if (item.is_po && !item.po_fulfilled) continue;
                    const invRes = await client.query(
                        'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                        [item.product_id, item.size, item.color, item.variant_type]
                    );
                    const stockBefore = invRes.rows[0] ? parseInt(invRes.rows[0].stock) : 0;
                    await client.query(
                        `UPDATE inventory SET stock = stock + $1 WHERE product_id = $2 AND size = $3 AND color = $4 AND variant_type = $5`,
                        [item.quantity, item.product_id, item.size, item.color, item.variant_type]
                    );
                    const stockAfter = stockBefore + item.quantity;
                    const moveType = isTrialOrder ? 'test_return' : 'order_cancel_restore';
                    const noteTxt = isTrialOrder ? `Trial cancelled ${order.order_code}` : `Pembatalan ${order.order_code}`;
                    await client.query(
                        `INSERT INTO stock_movements
                         (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                        [item.product_id, item.size, item.color, item.variant_type,
                         moveType, item.quantity, stockBefore, stockAfter,
                         noteTxt, order.id, user.username]
                    );
                }
            }

            // Order batal tidak lagi berhak menahan apa pun — lepaskan sekarang,
            // jangan menunggu waktunya habis sendiri.
            await lepasTahanan(client, order.id, 'dibatalkan');

            if (cancelContextUrl) {
                // Stored as 'refund' step for backward-compat with existing photo timeline UI.
                // Semantic-wise this is "cancellation context", not the actual transfer proof
                // (that one lives on refunds.proof_url after mark-transferred).
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,$2,$3,$4,$5)`,
                    [order.id, 'refund', cancelContextUrl, cancel_reason || '', req.user.username]
                );
            }

            await client.query(
                `UPDATE orders SET order_status = 'cancelled', cancel_reason = $1, cancelled_by = $2,
                                   bordir_status = COALESCE($3::text, bordir_status),
                                   updated_at = NOW()
                 WHERE id = $4`,
                [cancel_reason || '', user.username, safeBordirStatus, order.id]
            );

            // Auto-create refund entry if order was paid — only if not already exists
            // (defensive: re-cancellation shouldn't duplicate). Refund proof from cancel
            // is the initial proof; admin can mark transferred later with another proof.
            // Trial cancellation di-skip: cancel di trial hanya allowed di test_sent atau
            // test_pending_pay (status 'paid' di-block via guard di atas), jadi payment_status
            // pasti 'pending' — gak ada uang masuk, gak perlu refund record.
            if (order.payment_status === 'paid' && !isTrialOrder) {
                const existing = await client.query(
                    'SELECT id FROM refunds WHERE order_id = $1 AND refund_type = $2',
                    [order.id, 'cancellation']
                );
                if (existing.rows.length === 0) {
                    // Build items summary string for at-a-glance reference
                    const itemsRes = await client.query(
                        `SELECT oi.quantity, oi.size, oi.color, oi.variant_type, COALESCE(oi.custom_product_name, p.name) AS product_name
                         FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
                         WHERE oi.order_id = $1`,
                        [order.id]
                    );
                    const itemsSummary = itemsRes.rows
                        .map(i => `${i.product_name} (${i.color}${i.variant_type && i.variant_type !== 'null' ? ', ' + i.variant_type : ''}, ${i.size}) ×${i.quantity}`)
                        .join('; ');

                    // Refund record ALWAYS starts at 'pending'. Admin transfers via the
                    // Refund module → uploads transfer proof at mark-transferred → confirmed.
                    // The cancelContextUrl (if any) is just for the order photo timeline,
                    // NOT the refund's transfer proof.
                    await client.query(
                        `INSERT INTO refunds (order_id, refund_type, amount, reason, items_summary,
                                              customer_name, customer_phone, status, admin_user)
                         VALUES ($1, 'cancellation', $2, $3, $4, $5, $6, 'pending', $7)`,
                        [order.id, parseInt(order.total_amount) || 0, cancel_reason || '', itemsSummary,
                         order.customer_name, order.customer_phone, user.username]
                    );
                }
            }
        });

        await safeWA(
            `❌ *PESANAN DIBATALKAN - #${order.order_code}*\n\n` +
            `Pesanan ${order.customer_name} dibatalkan oleh admin ${user.username}.\n` +
            `📝 Alasan: ${cancel_reason || '-'}\n` +
            (order.payment_status === 'paid' ? `💰 Refund record pending — proses transfer via menu Refund.` : ''),
            'cancel'
        );

        res.json({
            message: order.payment_status === 'paid'
                ? 'Pesanan dibatalkan. Refund pending di menu Refund — segera follow-up transfer.'
                : 'Pesanan dibatalkan.',
            cancel_context_url: cancelContextUrl,
            refund_created: order.payment_status === 'paid'
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/orders/:id/photos — get all proof photos for an order
app.get('/api/orders/:id/photos', requireAuth(), async (req, res) => {
    try {
        const photos = await dbAll(
            `SELECT * FROM order_photos WHERE order_id = $1 ORDER BY created_at ASC`,
            [req.params.id]
        );
        for (const p of photos) p.photo_url = await signedMediaUrl(p.photo_url);
        res.json(photos);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Allowed forward transitions. Admin must use dedicated endpoints for steps that
// require proof (confirm-payment, bordir-done, pack, ship, cancel). This generic
// endpoint is for `shipped → done` (delivery confirmation) and similar low-risk
// progressions. Backward transitions / step-skipping are rejected.
// Cancellation goes through the dedicated /cancel endpoint so stock restore +
// refund record creation are guaranteed. The generic /status endpoint is NOT
// allowed to transition orders into 'cancelled' — would silently bypass those.
// Generic /status endpoint is ONLY for shipped → done (the one transition without a
// dedicated proof endpoint). All other transitions MUST go through their endpoints
// which enforce proof/side-effects:
//   waiting_payment → confirmed/bordir : PUT /confirm-payment (payment proof + stock deduct)
//   bordir          → confirmed        : PUT /bordir-done    (bordir proof)
//   confirmed       → packed           : PUT /pack           (pack proof)
//   packed          → shipped          : PUT /ship           (tracking number)
//   any             → cancelled        : PUT /cancel         (stock restore + refund)
const STATUS_FORWARD = {
    waiting_payment: [],
    confirmed:       [],
    bordir:          [],
    packed:          [],
    shipped:         ['done'],
    done:            [],
    cancelled:       [],
};

app.put('/api/orders/:id/status', requireMenu('orders','edit'), async (req, res) => {
    try {
        const { order_status } = req.body;
        const valid = ['waiting_payment', 'confirmed', 'packed', 'shipped', 'done', 'cancelled', 'bordir'];
        if (!valid.includes(order_status)) return res.status(400).json({ error: 'Status tidak valid' });

        const order = await dbGet(
            'SELECT order_status, shipping_courier, payment_status FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });

        // ── Pengecualian pickup: confirmed → done ────────────────────────────
        // Order "Diambil di event / walkin" melompati Kemas & Kirim. Biasanya
        // lompatan itu terjadi otomatis saat konfirmasi bayar, TAPI kalau kurirnya
        // baru dibetulkan jadi pickup SESUDAH order dikonfirmasi, statusnya
        // tertinggal di 'confirmed' dan tombol "Tandai Diambil & Selesai" buntu.
        // Bug 30 Agu 2026 (WS-20260830-8811): admin tak sengaja memilih Free Ongkir,
        // lalu membetulkannya lewat Edit Pesanan — ordernya jadi tidak bisa
        // diselesaikan sama sekali. Tombolnya sudah lama ada di UI dan menyebut
        // dirinya "fallback untuk order lama", padahal backend tidak pernah
        // mengizinkannya, jadi tombol itu belum pernah benar-benar berfungsi.
        const isPickupFinish = order.order_status === 'confirmed'
            && order_status === 'done'
            && (order.shipping_courier || '').trim() === PICKUP_COURIER;

        const allowed = STATUS_FORWARD[order.order_status] || [];
        if (!allowed.includes(order_status) && !isPickupFinish) {
            return res.status(400).json({
                error: `Transisi tidak diizinkan: ${order.order_status} → ${order_status}. Allowed: ${allowed.join(', ') || '(terminal state)'}`
            });
        }

        // Gate-nya disamakan PERSIS dengan jalur auto-skip di confirm-payment —
        // kalau di sini lebih longgar, pickup lewat tombol jadi pintu belakang
        // yang melewati penjagaan yang sama.
        if (isPickupFinish) {
            if (order.payment_status !== 'paid')
                return res.status(400).json({ error: 'Pesanan belum lunas — konfirmasi pembayarannya dulu.' });
            // PO katalog belum dipenuhi = barang fisiknya belum ada, jadi mustahil
            // sudah diambil customer. Menahannya di 'confirmed' menjaga alur
            // receive → fulfill FIFO → potong stok tetap jalan.
            const po = await dbGet(
                `SELECT COUNT(*)::int AS n FROM order_items
                  WHERE order_id = $1 AND is_po = TRUE AND po_fulfilled = FALSE`, [req.params.id]);
            if (po && po.n > 0)
                return res.status(409).json({ error: 'Ada item Pre-Order menunggu stok masuk — barangnya belum ada, jadi tidak mungkin sudah diambil. Tunggu stok katalog masuk dulu.' });
        }

        // Atomic: update status + (for 'done') log an audit record so the process timeline
        // can show WHO marked it done. photo_url is null (no image) — record is for audit only.
        await withTransaction(async (client) => {
            // Item custom: pickup melompati Kemas, padahal gate `po_fulfilled`
            // normalnya baru lepas di situ — kalau tidak diflip, barisnya nyangkut
            // SELAMANYA di menu Pre-Order (barangnya sudah pindah tangan tapi
            // ordernya sudah 'done', jadi tombol Tandai Siap ditolak). Sama persis
            // dengan yang dilakukan confirm-payment. Custom tidak punya baris
            // inventory, jadi tidak ada implikasi stok.
            if (isPickupFinish) {
                await client.query(
                    `UPDATE order_items SET po_fulfilled = TRUE
                      WHERE order_id = $1 AND po_fulfilled = FALSE
                        AND (is_custom_size = TRUE OR is_custom_product = TRUE)`,
                    [req.params.id]
                );
            }
            await client.query(
                `UPDATE orders SET order_status = $1, updated_at = NOW() WHERE id = $2`,
                [order_status, req.params.id]
            );
            if (order_status === 'done') {
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'done',NULL,$2,$3)`,
                    [req.params.id, 'Pesanan ditandai selesai', req.user.username]
                );
            }
        });
        res.json({ message: `Status: ${order_status}` });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/bordir-review — admin approve / reject bordir
// Body: { action: 'approve' | 'reject', reason?: string,
//         reject_types?: ['nama'] | ['logo'] | ['nama','logo'] (default: both available types) }
// Per-type rejection lets admin reject only the logo while approving the name
// (or vice versa). Auto-creates refund records for each rejected type with the
// matching per-item embroidery cost.
// PUT /api/orders/:id/edit — admin update data customer & shipping & payment.
// Whitelist: customer_name, customer_phone, customer_address, shipping_city,
// shipping_courier, shipping_weight_kg, shipping_cost, payment_method.
// Tidak edit: items, discount, total_amount (auto-recompute kalau shipping_cost berubah).
// Blok: cancelled / done / shipped (sudah keluar fisik). Items & total tidak diubah.
app.put('/api/orders/:id/edit', requireMenu('orders','edit'), upload.none(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (['cancelled','done','shipped'].includes(order.order_status))
            return res.status(400).json({ error: 'Pesanan ini tidak bisa diedit (sudah dibatalkan/dikirim/selesai)' });

        const {
            customer_name, customer_phone, customer_email, customer_address,
            shipping_city, shipping_courier, shipping_weight_kg,
            shipping_cost, payment_method,
            order_source, billing_to, receipt_no, voucher_no, notes, invoice_notes, invoice_date,
            shipping_subsidy, shipping_subsidy_weight_kg
        } = req.body;

        const setClauses = [];
        const params = [];
        let idx = 1;

        // Customer name — required if provided
        if (customer_name !== undefined) {
            const v = String(customer_name).trim();
            if (!v) return res.status(400).json({ error: 'Nama tidak boleh kosong' });
            setClauses.push(`customer_name = $${idx++}`); params.push(v);
        }
        // Customer phone — format Indonesia (08xxx/62xxx/8xxx), 9–15 digit.
        // BOLEH dikosongkan untuk penjualan tatap muka, aturan yang sama dengan
        // POST /api/orders. Tanpa ini, pesanan event yang sengaja dibuat tanpa
        // nomor jadi MUSTAHIL diedit sama sekali — modalnya selalu mengirim field
        // ini, jadi penyuntingan apa pun ditolak karena nomornya kosong.
        if (customer_phone !== undefined) {
            const digits = String(customer_phone).replace(/\D/g, '');
            const sumberKini = order_source !== undefined ? String(order_source).trim() : String(order.order_source || '');
            const bolehKosong = SUMBER_TANPA_HP.includes(sumberKini);
            if (!digits && !bolehKosong)
                return res.status(400).json({ error: 'Nomor WhatsApp wajib diisi' });
            if (digits && (digits.length < 9 || digits.length > 15 || !/^(0|62|8)/.test(digits)))
                return res.status(400).json({ error: 'Nomor WhatsApp tidak valid (gunakan format 08xxx / 62xxx)' });
            setClauses.push(`customer_phone = $${idx++}`); params.push(String(customer_phone).trim());
        }
        // Customer email — selalu opsional; kosong berarti menghapus isian lama.
        if (customer_email !== undefined) {
            const cek = bacaEmail(customer_email);
            if (!cek.ok) return res.status(400).json({ error: cek.error });
            setClauses.push(`customer_email = $${idx++}`); params.push(cek.value);
        }
        // Customer address — required if provided
        if (customer_address !== undefined) {
            const v = String(customer_address).trim();
            if (!v) return res.status(400).json({ error: 'Alamat tidak boleh kosong' });
            setClauses.push(`customer_address = $${idx++}`); params.push(v);
        }
        // Payment method — whitelist (same as POST /orders)
        if (payment_method !== undefined) {
            const ALLOWED_PAYMENT = ['Transfer BCA / Mandiri','BCA','BRI','Mandiri','BNI','QRIS','Cash','Voucher','Bonus/Free','bank_transfer','qris',POS_BAYAR_MITRA];
            const safe = ALLOWED_PAYMENT.includes(payment_method) ? payment_method : '';
            setClauses.push(`payment_method = $${idx++}`); params.push(safe);
        }
        // Shipping fields — admin trusted (sama spt POST). Validate city ada di CITIES kalau diisi.
        if (shipping_city !== undefined) {
            const v = String(shipping_city).trim();
            // Allow empty (defensive) atau kota valid
            if (v && !CITIES.find(c => c.name === v))
                return res.status(400).json({ error: `Kota '${v}' tidak ada di daftar` });
            setClauses.push(`shipping_city = $${idx++}`); params.push(v);
        }
        if (shipping_courier !== undefined) {
            setClauses.push(`shipping_courier = $${idx++}`); params.push(sanitizeCourier(shipping_courier));
        }
        if (shipping_weight_kg !== undefined) {
            const w = parseFloat(shipping_weight_kg);
            if (!(w >= 0)) return res.status(400).json({ error: 'Berat tidak valid' });
            setClauses.push(`shipping_weight_kg = $${idx++}`); params.push(w);
        }
        // Shipping cost — admin sets manually. Kalau berubah, recompute total_amount
        // deterministically: total_baru = total_lama - ongkir_lama + ongkir_baru.
        // (Subtotal produk & diskon tidak terganggu — itu cara aman supaya tak ada
        // drift dari edit berulang vs sumber kebenaran items.)
        let newShippingCost = null;
        if (shipping_cost !== undefined) {
            const c = parseInt(shipping_cost);
            if (!(c >= 0)) return res.status(400).json({ error: 'Ongkir tidak valid' });
            newShippingCost = c;
            setClauses.push(`shipping_cost = $${idx++}`); params.push(c);
            const newTotal = Number(order.total_amount) - Number(order.shipping_cost) + c;
            setClauses.push(`total_amount = $${idx++}`); params.push(newTotal);
        }
        // Ongkir ditanggung Wearscrubs: TIDAK menyentuh total (sudah tidak
        // termasuk di shipping_cost). Hanya rincian invoice.
        if (shipping_subsidy !== undefined) {
            const s = parseInt(shipping_subsidy || 0);
            if (!(s >= 0)) return res.status(400).json({ error: 'Ongkir ditanggung tidak valid' });
            setClauses.push(`shipping_subsidy = $${idx++}`); params.push(s);
        }
        if (shipping_subsidy_weight_kg !== undefined) {
            const w = parseFloat(shipping_subsidy_weight_kg || 0);
            if (!(w >= 0)) return res.status(400).json({ error: 'Berat ditanggung tidak valid' });
            const totalW = shipping_weight_kg !== undefined ? parseFloat(shipping_weight_kg) : Number(order.shipping_weight_kg || 0);
            if (w > 0 && w > totalW)
                return res.status(400).json({ error: 'Berat ditanggung Wearscrubs lebih besar dari berat total' });
            setClauses.push(`shipping_subsidy_weight_kg = $${idx++}`); params.push(w);
        }

        // Order source — whitelist same as POST (admin-only sources). 'website' tetap allowed
        // sbg fallback walaupun secara normal cuma diset utk order publik via checkout — admin
        // boleh re-tag manual kalau perlu. Kalau ganti AWAY dari collaboration_event, billing_to
        // diset NULL otomatis utk konsistensi (kolom itu cuma relevan utk collab).
        let sourceChangedAwayFromCollab = false;
        if (order_source !== undefined) {
            const ALLOWED_SOURCES = ['website','whatsapp','event_offline','offline','collaboration_event'];
            if (!ALLOWED_SOURCES.includes(order_source))
                return res.status(400).json({ error: 'Sumber order tidak valid' });
            setClauses.push(`order_source = $${idx++}`); params.push(order_source);
            if (order.order_source === 'collaboration_event' && order_source !== 'collaboration_event')
                sourceChangedAwayFromCollab = true;
        }
        // billing_to — relevan hanya kalau order_source effektif = collaboration_event.
        // Effective source = nilai baru kalau dikirim, else nilai lama.
        const effectiveSource = order_source !== undefined ? order_source : order.order_source;
        if (billing_to !== undefined) {
            if (effectiveSource === 'collaboration_event') {
                const v = String(billing_to).trim();
                if (!v) return res.status(400).json({ error: 'Bill To (Partner) wajib diisi untuk Collaboration Event' });
                const name = v.slice(0, 120);
                setClauses.push(`billing_to = $${idx++}`); params.push(name);
                // partner_id ikut nama — kalau tidak, relasi jadi basi begitu admin
                // memindahkan order ke partner lain, dan tagihan menariknya ke
                // partner yang salah.
                const prow = await dbGet(
                    'SELECT id FROM event_partners WHERE lower(btrim(name)) = lower(btrim($1))', [name]);
                setClauses.push(`partner_id = $${idx++}`); params.push(prow ? prow.id : null);
            } else {
                // Source bukan collab tapi admin coba isi billing_to → tolak biar konsisten.
                setClauses.push(`billing_to = $${idx++}`); params.push(null);
                setClauses.push(`partner_id = $${idx++}`); params.push(null);
            }
        } else if (sourceChangedAwayFromCollab) {
            // Source di-switch keluar dari collab tanpa kirim billing_to → bersihkan otomatis.
            setClauses.push(`billing_to = $${idx++}`); params.push(null);
            setClauses.push(`partner_id = $${idx++}`); params.push(null);
        }
        // receipt_no: nomor kwitansi event. Ikut dibersihkan kalau order dipindah
        // keluar dari collaboration_event — order non-event tidak punya kwitansi.
        if (receipt_no !== undefined && effectiveSource === 'collaboration_event') {
            setClauses.push(`receipt_no = $${idx++}`); params.push(sanitizeReceiptNo(receipt_no));
        } else if (sourceChangedAwayFromCollab || (receipt_no !== undefined && effectiveSource !== 'collaboration_event')) {
            setClauses.push(`receipt_no = $${idx++}`); params.push(null);
        }
        // voucher_no: pola sama dengan receipt_no, plus cek "satu voucher sekali".
        if (voucher_no !== undefined && effectiveSource === 'collaboration_event') {
            const vBaru = sanitizeVoucherNo(voucher_no);
            if (vBaru) {
                // Partner efektif: yang baru dikirim, kalau tidak, yang tersimpan.
                let pid = order.partner_id, pname = order.billing_to || '';
                if (billing_to !== undefined && String(billing_to).trim()) {
                    pname = String(billing_to).trim().slice(0, 120);
                    const prow = await dbGet('SELECT id FROM event_partners WHERE lower(btrim(name)) = lower(btrim($1))', [pname]);
                    pid = prow ? prow.id : null;
                }
                const b = await cekVoucherBentrok(pid, pname, daftarVoucher(vBaru), [order.id]);
                if (b) return res.status(409).json({ error: `Voucher "${b.voucher}" sudah ditukar di order ${b.order_code}. Satu voucher hanya bisa ditukar sekali.` });
            }
            setClauses.push(`voucher_no = $${idx++}`); params.push(vBaru);
        } else if (sourceChangedAwayFromCollab || (voucher_no !== undefined && effectiveSource !== 'collaboration_event')) {
            setClauses.push(`voucher_no = $${idx++}`); params.push(null);
        }
        // Notes — bebas teks, batasi panjang anti-abuse.
        if (notes !== undefined) {
            setClauses.push(`notes = $${idx++}`); params.push(String(notes).slice(0, 1000));
        }
        // invoice_notes: catatan customer-facing untuk PDF invoice. Empty string
        // → NULL (biar invoice tidak render section kosong). Max 500 char.
        if (invoice_notes !== undefined) {
            const trimmed = String(invoice_notes).trim().slice(0, 500);
            setClauses.push(`invoice_notes = $${idx++}`); params.push(trimmed || null);
        }
        // invoice_date: tanggal yang tampil di invoice. Salah ketik saat input di
        // Kasir sebelumnya cuma bisa dibetulkan lewat SQL langsung.
        // Hak akses SAMA PERSIS dengan saat order dibuat (POST /api/orders) — kalau
        // di sini lebih longgar, staff yang tidak boleh mem-backdate saat membuat
        // order bisa mem-backdate-nya semenit kemudian lewat Edit.
        // ⚠️ Untuk collaboration_event tanggal ini juga menentukan order masuk
        // periode tagihan partner yang mana (PARTNER_ORDER_DATE).
        if (invoice_date !== undefined) {
            const raw = String(invoice_date || '').trim();
            // Kosong = hapus override, invoice kembali memakai created_at.
            let target = null;
            if (raw) {
                if (!/^\d{4}-\d{2}-\d{2}$/.test(raw))
                    return res.status(400).json({ error: 'Tanggal order tidak valid (format YYYY-MM-DD)' });
                const d = new Date(raw + 'T00:00:00Z');
                if (isNaN(d.getTime()))
                    return res.status(400).json({ error: 'Tanggal order tidak valid' });
                target = d.toISOString();
            }
            const sekarang = order.invoice_date ? new Date(order.invoice_date).toISOString() : null;
            // Izin diperiksa HANYA kalau nilainya benar-benar berubah. Modal Edit
            // selalu mengirim field ini, jadi kalau dicek tanpa syarat, staff yang
            // tidak berhak mem-backdate akan tertolak untuk SEMUA perubahan lain.
            if (target !== sekarang) {
                const bolehUbahTanggal = !!req.user &&
                    (req.user.role === 'admin' || hasMenu(req.user, 'manual-order', 'edit'));
                if (!bolehUbahTanggal)
                    return res.status(403).json({ error: 'Tidak berhak mengubah tanggal order' });
                setClauses.push(`invoice_date = $${idx++}`); params.push(target);
            }
        }

        if (setClauses.length === 0)
            return res.status(400).json({ error: 'Tidak ada perubahan' });

        setClauses.push(`updated_at = NOW()`);
        params.push(req.params.id);
        await dbRun(`UPDATE orders SET ${setClauses.join(', ')} WHERE id = $${idx}`, params);

        const updated = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        res.json({ message: 'Pesanan diperbarui', order: updated });
    } catch (err) {
        if (isReceiptConflict(err)) return res.status(409).json({ error: 'Nomor kwitansi ini sudah dipakai order lain di partner yang sama. Satu lembar kwitansi hanya untuk satu order.' });
        res.status(500).json({ error: err.message });
    }
});

// POST /api/orders/:id/split — Pisahkan order jadi 2 berdasar items terpilih.
// Use case utama: event mixed ambil+kirim. Sebagian item diambil langsung
// (kurir "Diambil di Event", ongkir 0), sisanya tetap pakai kurir asli (dikirim).
//
// Desain:
// - Original RETAINED (bukan cancelled). Items subset di-move ke child via
//   UPDATE order_id. Lebih bersih dari "cancel + buat 2 baru" karena tidak
//   trigger refund auto kalau paid, dan tracking customer tetap satu titik.
// - Child = order baru. Copy semua data customer + payment context. Order code
//   baru via generateOrderCode (pakai source asli).
// - Diskon dibagi PROPORTIONAL ke subtotal items masing-masing pihak.
// - Stok tidak disentuh — item moved, alokasi stok sudah benar (dilakukan saat
//   confirm-payment original).
// - has_bordir_*/bordir_status recompute per pihak berdasar items aktualnya.
// - Embroidery_details COPY ke child (tidak split per item_label — MVP sederhana;
//   admin lihat array yg sama, UI tetap render item_label-aware).
// - Notes append "[Dipisah dari/jadi #X]" di kedua sisi untuk audit trail.
app.post('/api/orders/:id/split', requireMenu('orders','edit'), upload.none(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (['cancelled','done','shipped'].includes(order.order_status))
            return res.status(400).json({ error: 'Pesanan ini tidak bisa dipisah (sudah dikirim/dibatalkan/selesai)' });

        let { item_ids } = req.body;
        const { new_courier, new_shipping_cost, new_weight_kg, new_shipping_city } = req.body;

        // Multer .none() parse FormData multi-value → string[]. JSON body bisa array langsung.
        // Defensive: terima string single, comma-string, atau array.
        if (typeof item_ids === 'string') item_ids = item_ids.split(',').map(s => s.trim()).filter(Boolean);
        if (!Array.isArray(item_ids) || item_ids.length === 0)
            return res.status(400).json({ error: 'Pilih minimal 1 item untuk dipindah ke pesanan baru' });
        const moveIds = item_ids.map(Number).filter(n => Number.isInteger(n) && n > 0);
        if (moveIds.length === 0)
            return res.status(400).json({ error: 'item_ids tidak valid' });

        // Ambil items & pastikan yang dipilih benar-benar punya order ini (anti-tamper).
        const allItems = await dbAll('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
        const moveSet = new Set(moveIds);
        const movingItems = allItems.filter(i => moveSet.has(Number(i.id)));
        const stayingItems = allItems.filter(i => !moveSet.has(Number(i.id)));
        if (movingItems.length !== moveIds.length)
            return res.status(400).json({ error: 'Sebagian item yang dipilih bukan dari pesanan ini' });
        if (movingItems.length === 0)
            return res.status(400).json({ error: 'Tidak ada item yang dipindah' });
        if (stayingItems.length === 0)
            return res.status(400).json({ error: 'Tidak boleh memindah SEMUA item — minimal sisakan 1 di pesanan asli' });

        // Subtotal per pihak (harga × qty). price sudah include bordir cost karena
        // di POST orders kita simpan unitPrice = basePrice + embroidery_cost.
        const sumSubtotal = (items) => items.reduce((s, i) => s + (Number(i.price) * Number(i.quantity)), 0);
        const movingSubtotal = sumSubtotal(movingItems);
        const stayingSubtotal = sumSubtotal(stayingItems);
        const totalSubtotal = movingSubtotal + stayingSubtotal;

        // Proportional discount: split berdasar share subtotal. Pembulatan: child ambil
        // round, sisanya ke original supaya sum tetap = total diskon asli (no drift).
        const originalDiscount = Number(order.discount_amount || 0);
        const movingDiscount = totalSubtotal > 0 ? Math.round(originalDiscount * movingSubtotal / totalSubtotal) : 0;
        const stayingDiscount = originalDiscount - movingDiscount;

        // Child shipping params (admin set, defaults aman).
        const childCourier = (new_courier && String(new_courier).trim()) || 'Diambil di Event';
        const childShippingCost = Number.isFinite(parseInt(new_shipping_cost)) ? Math.max(0, parseInt(new_shipping_cost)) : 0;
        const childWeight = Number.isFinite(parseFloat(new_weight_kg)) ? Math.max(0, parseFloat(new_weight_kg)) : 0;
        const childCity = new_shipping_city !== undefined ? String(new_shipping_city).trim() : (order.shipping_city || '');

        // Bordir flags recompute per pihak.
        const childHasBordirLogo = movingItems.some(i => i.bordir_logo);
        const childHasBordirNama = movingItems.some(i => i.bordir_nama);
        const stayingHasBordirLogo = stayingItems.some(i => i.bordir_logo);
        const stayingHasBordirNama = stayingItems.some(i => i.bordir_nama);

        // Filter embroidery_details per pihak berdasar item_label. Sebelumnya copy mentah
        // → kedua order tampilkan instruksi bordir milik item yg sudah pindah (admin
        // bingung, salah kirim instruksi ke pihak bordir). Item label format dari saat
        // create order: `${product_name} (${color}, ${size})`. Untuk item_label duplicate
        // (kalau 2 item identik product+color+size, edge case rare), entry copy ke kedua
        // sisi — over-include defensive, admin manual cek di UI.
        const allEmbroidery = safeJSON(order.embroidery_details, []);
        const allEmbroideryArr = Array.isArray(allEmbroidery) ? allEmbroidery : [];
        // Butuh product_name utk rebuild label. Fetch sekali.
        const itemsWithName = await dbAll(
            `SELECT oi.id, oi.color, oi.size, COALESCE(oi.custom_product_name, p.name) AS product_name FROM order_items oi
             LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1`,
            [order.id]
        );
        const labelById = new Map(itemsWithName.map(i => [
            Number(i.id),
            `${i.product_name} (${i.color || '-'}, ${i.size || '-'})`
        ]));
        const movingLabels = new Set(movingItems.map(i => labelById.get(Number(i.id))).filter(Boolean));
        const stayingLabels = new Set(stayingItems.map(i => labelById.get(Number(i.id))).filter(Boolean));
        const movingEmbroidery = allEmbroideryArr.filter(e => movingLabels.has(e.item_label));
        const stayingEmbroidery = allEmbroideryArr.filter(e => stayingLabels.has(e.item_label));

        // Total per pihak.
        const childTotal = movingSubtotal - movingDiscount + childShippingCost;
        const stayingTotal = stayingSubtotal - stayingDiscount + Number(order.shipping_cost || 0);

        // Pickup auto-skip untuk child: konsisten dgn confirm-payment/bordir-done logic.
        // Kalau child courier pickup + no bordir + paid → langsung 'done'.
        const childIsPickup = childCourier === PICKUP_COURIER;
        const childChildOrderStatus = (childIsPickup && !childHasBordirLogo && !childHasBordirNama && order.payment_status === 'paid')
            ? 'done'
            : order.order_status;

        const childOrderCode = generateOrderCode(order.order_source);
        const childNote = ((order.notes || '').trim() + (order.notes ? '\n' : '') + `[Dipisah dari #${order.order_code}]`).trim();
        const stayingNote = ((order.notes || '').trim() + (order.notes ? '\n' : '') + `[Dipisah jadi #${childOrderCode}]`).trim();

        const newOrderId = await withTransaction(async (client) => {
            // 1. Insert child — copy customer & payment context dari original
            const childRes = await client.query(`
                INSERT INTO orders (
                    order_code, customer_name, customer_phone, customer_address,
                    shipping_city, shipping_courier, shipping_weight_kg, shipping_cost, total_amount,
                    embroidery_details, has_bordir_logo, has_bordir_nama, bordir_status,
                    notes, order_source, payment_method, payment_status, order_status,
                    discount_percent, discount_amount, discount_label, bordir_logo_requested,
                    billing_to, paid_at
                ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)
                RETURNING id`,
                [
                    childOrderCode, order.customer_name, order.customer_phone, order.customer_address,
                    childCity, childCourier, childWeight, childShippingCost, childTotal,
                    JSON.stringify(movingEmbroidery),
                    childHasBordirLogo, childHasBordirNama,
                    (childHasBordirLogo || childHasBordirNama) ? (order.bordir_status || 'pending') : null,
                    childNote, order.order_source, order.payment_method, order.payment_status, childChildOrderStatus,
                    order.discount_percent || 0, movingDiscount, order.discount_label, order.bordir_logo_requested,
                    order.billing_to, order.paid_at
                ]
            );
            const newId = childRes.rows[0].id;

            // Pickup auto-skip: catat audit step 'done' supaya timeline konsisten dgn
            // confirm-payment pickup path.
            if (childChildOrderStatus === 'done') {
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'done',NULL,$2,$3)`,
                    [newId, 'Hasil split → diambil langsung di event/walk-in', req.user.username]
                );
            }

            // 2. Re-parent items terpilih ke child.
            // Daftar id ditulis sebagai placeholder satu per satu, bukan
            // `id = ANY($3::int[])`: dengan ANY(array) seluruh endpoint pemisahan
            // pesanan TIDAK BISA DIUJI sama sekali (pg-mem tidak menjalankannya dan
            // diam-diam tidak memindahkan apa pun). moveIds sudah disaring jadi
            // bilangan bulat positif di atas, jadi hasilnya identik dan tetap
            // memakai parameter — bukan string yang dirangkai.
            const phMove = moveIds.map((_, i) => '$' + (i + 3)).join(',');
            await client.query(
                `UPDATE order_items SET order_id = $1 WHERE order_id = $2 AND id IN (${phMove})`,
                [newId, order.id, ...moveIds]
            );

            // Child langsung 'done' (pickup) = barang diserahkan di tempat, tapi child
            // tidak pernah lewat Kemas yang biasanya melepas gate custom. Tandai siap
            // di sini, sama seperti di confirm-payment, supaya line custom tidak
            // nyangkut di menu Pre-Order tanpa cara membereskannya.
            if (childChildOrderStatus === 'done') {
                await client.query(
                    `UPDATE order_items SET po_fulfilled = TRUE
                      WHERE order_id = $1 AND po_fulfilled = FALSE
                        AND (is_custom_size = TRUE OR is_custom_product = TRUE)`,
                    [newId]
                );
            }

            // 3. Update original: subtotal, diskon, bordir flags, embroidery filtered, notes
            await client.query(`
                UPDATE orders SET
                    total_amount = $1,
                    discount_amount = $2,
                    has_bordir_logo = $3,
                    has_bordir_nama = $4,
                    bordir_status = CASE WHEN ($3 OR $4) THEN COALESCE(bordir_status, 'pending') ELSE NULL END,
                    embroidery_details = $5,
                    notes = $6,
                    updated_at = NOW()
                WHERE id = $7`,
                [stayingTotal, stayingDiscount, stayingHasBordirLogo, stayingHasBordirNama,
                 JSON.stringify(stayingEmbroidery), stayingNote, order.id]
            );

            // Tahanan stok ikut dipisah. Jumlah total yang ditahan tidak berubah —
            // barangnya itu-itu juga — tapi kepemilikannya harus benar: kalau
            // tahanan item yang pindah tetap tercatat di pesanan asal, membatalkan
            // pesanan asal akan melepas stok yang sebenarnya masih dipegang pesanan
            // anak. Batas waktunya dipertahankan; memisah bukan alasan memperpanjang.
            if (order.payment_status !== 'paid') {
                const expLama = await client.query(
                    `SELECT MIN(expires_at) AS exp FROM stock_holds WHERE order_id = $1 AND released_at IS NULL`,
                    [order.id]);
                const exp = expLama.rows[0] && expLama.rows[0].exp ? new Date(expLama.rows[0].exp) : null;
                await lepasTahanan(client, order.id, 'dipisah');
                const sisa = await client.query('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
                const pindah = await client.query('SELECT * FROM order_items WHERE order_id = $1', [newId]);
                await pasangTahanan(client, order.id, sisa.rows, order.order_source, exp);
                await pasangTahanan(client, newId, pindah.rows, order.order_source, exp);
            }

            return newId;
        });

        res.json({
            message: 'Pesanan berhasil dipisah',
            new_order_id: newOrderId,
            new_order_code: childOrderCode,
            original_new_total: stayingTotal,
            child_total: childTotal
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/orders/:id/add-bordir — Tambah bordir SETELAH order dibayar
// (customer berubah pikiran). Hanya untuk item yg BELUM ada bordir (rule bisnis:
// 1 nama + 1 logo per baju, kalau slot sudah terisi → order baru).
//
// Body JSON: { items: [{ item_id, bordir_nama?, nama_text?, nama_color?, nama_pos?,
//             nama_price?, bordir_logo?, logo_color?, logo_pos?, logo_price? }] }
//
// Efek:
// - Update order_items: set bordir_nama/_logo flags + per-item prices
// - Append entries ke embroidery_details (tak ganggu entri lama)
// - has_bordir_logo/_nama re-derived dari semua items
// - additional_amount_due += sum(harga bordir baru × qty)
// - total_amount += additional (nilai final, tampil di invoice/laporan)
// - bordir_status = 'pending' (admin review lagi setelah selisih lunas)
// - Audit note: append "[Tambah bordir post-payment: Rp X]"
// Kategori yang boleh dibordir + posisi bordir yang sah. Kembaran daftar ini
// ada di public/dashboard.html (BORDIR_CATS / BORDIR_POS_LABELS) — kalau
// menambah kategori atau posisi, ubah KEDUANYA.
// Cap masuk Agustus 2026: bidang bordirnya depan/belakang, bukan kiri/kanan dada.
const BORDIR_CATS = ['tops', 'gown', 'set', 'caps'];
const BORDIR_POS_BY_CAT = { caps: ['depan', 'belakang'] };
const BORDIR_POS_DEFAULT = ['kanan', 'kiri', 'lengan-kiri', 'punggung'];
const VALID_BORDIR_POS = new Set([...BORDIR_POS_DEFAULT, 'depan', 'belakang']);
// Posisi default per tipe: nama opsi ke-1, logo opsi ke-2 → otomatis tidak
// bentrok (kanan/kiri utk baju, depan/belakang utk cap).
function bordirPosDefault(cat, type) {
    const list = BORDIR_POS_BY_CAT[String(cat || '').trim().toLowerCase()] || BORDIR_POS_DEFAULT;
    return type === 'logo' ? (list[1] || list[0]) : list[0];
}

app.post('/api/orders/:id/add-bordir', requireMenu('orders','edit'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        // Dua mode (James, 1 Des 2026: "admin lupa input bordir"):
        //  - SUDAH dibayar: bordir jadi tagihan SELISIH (additional_amount_due),
        //    status kembali ke 'bordir' sampai istri tandai selesai.
        //  - BELUM dibayar: bordir cukup masuk ke tagihan utama. Tidak ada selisih
        //    dan status pesanan tidak diubah, karena customer belum membayar apa pun.
        const sudahBayar = order.payment_status === 'paid';
        if (['shipped','done','cancelled','packed'].includes(order.order_status))
            return res.status(400).json({ error: 'Pesanan ini tidak bisa ditambah bordir (sudah dikemas/dikirim/selesai/dibatalkan)' });
        if (order.order_source === 'test_size')
            return res.status(400).json({ error: 'Temporary Order tidak bisa ditambah bordir.' });
        // Sekali saja per pesanan: jalur selisih menjumlah additional_amount_due dan
        // me-reset additional_paid_at, jadi tambahan kedua akan membuat selisih yang
        // SUDAH lunas terlihat belum dibayar. (Aturan sama dengan tombol di dashboard.)
        if (sudahBayar && Number(order.additional_amount_due || 0) > 0)
            return res.status(400).json({ error: 'Pesanan ini sudah pernah ditambah bordir setelah bayar. Tambahan berikutnya buat sebagai pesanan baru.' });

        const { items: bordirRequests } = req.body;
        if (!Array.isArray(bordirRequests) || bordirRequests.length === 0)
            return res.status(400).json({ error: 'Pilih minimal 1 item untuk ditambah bordir' });

        // Fetch existing items + product names (utk item_label rebuild)
        const orderItems = await dbAll(
            `SELECT oi.*, COALESCE(oi.custom_product_name, p.name) AS product_name,
                    COALESCE(p.category, oi.custom_product_category) AS category
             FROM order_items oi
             LEFT JOIN products p ON p.id = oi.product_id WHERE oi.order_id = $1`,
            [order.id]
        );
        const itemMap = new Map(orderItems.map(i => [Number(i.id), i]));
        // Kategori per item — dipakai utk memilih posisi bordir default yang
        // masuk akal (cap depan/belakang, sisanya kiri/kanan dada).
        const itemCatById = new Map(orderItems.map(i => [Number(i.id), i.category || '']));

        // Validate each requested item
        const newEntries = []; // utk append ke embroidery_details
        let totalAdditional = 0;
        // Sidik isi bordir (tanpa label) — utk membandingkan bordir baris kembar.
        const sigEntry = (e) => JSON.stringify([e.type, e.value || '', e.value_line2 || '', !!e.value_underline,
            String(e.color || ''), String(e.position || '').toLowerCase()]);
        const sigs = []; // [{id, label, type, sig}]
        const itemUpdates = []; // [{id, nama?, namaPrice?, logo?, logoPrice?}]

        for (const r of bordirRequests) {
            const item = itemMap.get(Number(r.item_id));
            if (!item) return res.status(400).json({ error: `Item ID ${r.item_id} bukan dari pesanan ini` });
            const wantNama = !!r.bordir_nama;
            const wantLogo = !!r.bordir_logo;
            // Aturan 1 nama + 1 logo per baju: baju yang sudah ada namanya masih
            // boleh ditambah logo (dan sebaliknya), tapi jenis yang sama tidak dobel.
            if ((wantNama && item.bordir_nama) || (wantLogo && item.bordir_logo))
                return res.status(400).json({ error: `Item "${item.product_name}" sudah punya bordir ${wantNama && item.bordir_nama ? 'nama' : 'logo'} (1 nama + 1 logo per baju). Ubah lewat edit bordir.` });
            if (!wantNama && !wantLogo)
                return res.status(400).json({ error: `Item "${item.product_name}": pilih minimal 1 (nama / logo)` });
            // Gate kategori — aturan yang sama dipakai Kasir & tukar item. Endpoint
            // ini dulu tidak mengeceknya sama sekali, jadi bordir bisa ditambahkan
            // ke celana/aksesoris lewat modal Tambah Bordir dan ikut tertagih.
            const catForItem = itemCatById.get(Number(item.id)) || '';
            if (!BORDIR_CATS.includes(catForItem))
                return res.status(400).json({ error: `Item "${item.product_name}" kategorinya ${catForItem || 'tidak diketahui'} — bordir hanya untuk Atasan, Gown, Set & Cap.` });
            // Validate nama detail
            let namaPrice = 0;
            if (wantNama) {
                const t = String(r.nama_text || '').trim();
                if (!t) return res.status(400).json({ error: `Item "${item.product_name}": isi teks nama bordir` });
                namaPrice = parseInt(r.nama_price);
                if (!(Number.isInteger(namaPrice) && namaPrice >= 0))
                    return res.status(400).json({ error: `Item "${item.product_name}": harga bordir nama tidak valid` });
            }
            // Validate logo detail
            let logoPrice = 0;
            if (wantLogo) {
                logoPrice = parseInt(r.logo_price);
                if (!(Number.isInteger(logoPrice) && logoPrice >= 0))
                    return res.status(400).json({ error: `Item "${item.product_name}": harga bordir logo tidak valid` });
            }
            // Posisi bordir. Dulu nilai dari client dipakai mentah — sekarang
            // divalidasi ke whitelist supaya slug ngawur tidak ikut tersimpan di
            // JSON (renderer invoice/WA membacanya sebagai label).
            const namaPos = VALID_BORDIR_POS.has(String(r.nama_pos || '').trim().toLowerCase())
                ? String(r.nama_pos).trim().toLowerCase() : bordirPosDefault(catForItem, 'nama');
            const logoPos = VALID_BORDIR_POS.has(String(r.logo_pos || '').trim().toLowerCase())
                ? String(r.logo_pos).trim().toLowerCase() : bordirPosDefault(catForItem, 'logo');
            if (wantNama && wantLogo && namaPos === logoPos)
                return res.status(400).json({ error: `Item "${item.product_name}": posisi nama & logo tidak boleh sama` });
            // Bordir yang SUDAH ada di baju ini juga menempati posisi.
            {
                const lbl = `${item.product_name} (${item.color || '-'}, ${item.size || '-'})`;
                const ada = (safeJSON(order.embroidery_details, []) || []).filter(e => e && e.item_label === lbl);
                const tabrak = (tipeLain, pos) => ada.some(e => e.type === tipeLain && String(e.position || '').toLowerCase() === pos);
                if ((wantNama && item.bordir_logo && tabrak('logo', namaPos)) || (wantLogo && item.bordir_nama && tabrak('nama', logoPos)))
                    return res.status(400).json({ error: `Item "${item.product_name}": posisi itu sudah dipakai bordir yang ada. Pilih posisi lain.` });
            }
            // Item FREE: bordirnya ikut gratis (sama seperti bonus di Kasir). Harga
            // bordir tetap dicatat di baris supaya kalau batal free, harganya kembali.
            const gratis = !!item.is_bonus;

            const itemLabel = `${item.product_name} (${item.color || '-'}, ${item.size || '-'})`;
            // Variant disimpan di entry bordir — itemLabel tidak memuatnya, padahal
            // size sama bisa beda variant (Lengan Pendek vs Panjang) dan tim produksi
            // butuh tahu potong mana. Additive: itemLabel tidak berubah, matching
            // bordir↔item di invoice/Format Order tetap seperti semula.
            const itemVariant = (item.variant_type && item.variant_type !== 'null')
                ? String(item.variant_type).trim() : '';
            if (wantNama) {
                // Baris ke-2 opsional. Disimpan sebagai field `value_line2` di JSON kalau ada.
                // Renderer graceful: kalau absent → render 1 baris seperti dulu.
                const t2 = String(r.nama_text2 || '').trim();
                const entry = {
                    type: 'nama',
                    item_label: itemLabel,
                    value: String(r.nama_text).trim(),
                    color: String(r.nama_color || '').trim(),
                    position: namaPos
                };
                if (t2) entry.value_line2 = t2;
                // Garis pemisah opsional di antara baris 1 & baris 2 (visual mockup).
                if (r.nama_underline === true) entry.value_underline = true;
                if (itemVariant) entry.variant_type = itemVariant;
                newEntries.push(entry);
                sigs.push({ id: Number(item.id), label: itemLabel, type: 'nama', sig: sigEntry(entry) });
                if (!gratis) totalAdditional += namaPrice * Number(item.quantity);
            }
            if (wantLogo) {
                // logo_data opsional — admin bisa upload file di modal (base64 dataURL)
                // atau kosongkan (placeholder 'Logo dikirim via WA' — file diminta via WA).
                // externalizeEmbroideryLogos akan upload base64 → Supabase Storage saat save.
                const logoData = typeof r.logo_data === 'string' && r.logo_data.startsWith('data:image/')
                    ? r.logo_data
                    : 'Logo dikirim via WA';
                const logoEntry = {
                    type: 'logo',
                    item_label: itemLabel,
                    value: logoData,
                    color: String(r.logo_color || '').trim(),
                    position: logoPos
                };
                if (itemVariant) logoEntry.variant_type = itemVariant;
                newEntries.push(logoEntry);
                sigs.push({ id: Number(item.id), label: itemLabel, type: 'logo', sig: sigEntry(logoEntry) });
                if (!gratis) totalAdditional += logoPrice * Number(item.quantity);
            }
            itemUpdates.push({
                id: item.id,
                bordir_nama: wantNama, bordir_nama_price: wantNama ? namaPrice : null,
                bordir_logo: wantLogo, bordir_logo_price: wantLogo ? logoPrice : null,
                charge: gratis ? 0 : ((wantNama ? namaPrice : 0) + (wantLogo ? logoPrice : 0)),
            });
        }

        // Pesanan belum bayar boleh total tambahan 0 (item free / bordir digratiskan).
        // Sesudah bayar, tambahan 0 tidak perlu jalur selisih sama sekali.
        if (sudahBayar && totalAdditional <= 0)
            return res.status(400).json({ error: 'Total harga bordir tambahan harus > 0' });

        // Entry bordir terikat ke baris lewat item_label "Produk (warna, size)",
        // yang TIDAK memuat variant. Kalau ada baris lain berlabel sama yang ikut
        // berbordir, invoice tidak bisa membedakan bordir milik baris mana.
        // Pengecualian aman: semua baris kembar mendapat bordir jenis itu yang
        // PERSIS SAMA (mis. logo klinik yang sama di 2 baju), jadi tidak ada yang
        // perlu dibedakan.
        const labelOf = (i) => `${i.product_name} (${i.color || '-'}, ${i.size || '-'})`;
        const entriLama = (safeJSON(order.embroidery_details, []) || []).filter(Boolean);
        for (const sg of sigs) {
            const it = itemMap.get(sg.id);
            const kembarList = orderItems.filter(o2 => Number(o2.id) !== sg.id && labelOf(o2) === labelOf(it));
            for (const w of kembarList) {
                const diminta = sigs.find(x => x.id === Number(w.id) && x.type === sg.type);
                const punya = sg.type === 'nama' ? w.bordir_nama : w.bordir_logo;
                const lamaSama = punya && (() => {
                    const lama = entriLama.filter(e => e.item_label === sg.label && e.type === sg.type);
                    return lama.length > 0 && lama.every(e => sigEntry(e) === sg.sig);
                })();
                const aman = diminta ? diminta.sig === sg.sig : lamaSama;
                if (!aman)
                    return res.status(409).json({ error: `Ada item lain "${labelOf(it)}" (nama + warna + size sama). Bordir ${sg.type} untuk baju kembar seperti ini harus sama persis dan dipasang ke semua barisnya sekaligus, kalau tidak invoice tidak bisa membedakannya.` });
            }
        }

        // Rebuild embroidery_details: keep yg lama + append baru.
        // Externalize base64 logo dataURL → Supabase Storage (anti DB bloat, mirror
        // POST /api/orders behavior). Yg gagal upload di-fallback ke base64 (never block).
        const existingEntries = safeJSON(order.embroidery_details, []);
        const newEntriesStored = await externalizeEmbroideryLogos(newEntries);
        const mergedEntries = [...(Array.isArray(existingEntries) ? existingEntries : []), ...newEntriesStored];

        const newHasNama = order.has_bordir_nama || newEntries.some(e => e.type === 'nama');
        const newHasLogo = order.has_bordir_logo || newEntries.some(e => e.type === 'logo');

        if (!sudahBayar) {
            // Total dihitung ulang dengan aturan yang SAMA dengan Ubah/Hapus Item:
            // diskon persen murni ikut naik, diskon nominal khusus dipertahankan.
            const oldProductTotal = orderItems.reduce((t, r) => t + Number(r.price || 0) * Number(r.quantity || 0), 0);
            const newProductTotal = oldProductTotal + totalAdditional;
            const pct = Number(order.discount_percent || 0);
            const oldDisc = Number(order.discount_amount || 0);
            const wasPlainPct = pct > 0 && oldDisc === Math.round(oldProductTotal * pct / 100);
            const newDisc = Math.max(0, Math.min(
                wasPlainPct ? Math.round(newProductTotal * pct / 100) : oldDisc, newProductTotal));
            const ship = Number(order.shipping_cost || 0);
            const oldTotal = oldProductTotal - Math.max(0, Math.min(oldDisc, oldProductTotal)) + ship;
            const newTotal = newProductTotal - newDisc + ship;
            const desk = itemUpdates.map(u => {
                const it = itemMap.get(Number(u.id));
                return `${it.product_name} ${it.size}${u.bordir_nama ? ' +nama' : ''}${u.bordir_logo ? ' +logo' : ''}`;
            }).join(', ');
            await withTransaction(async (client) => {
                for (const u of itemUpdates) {
                    // COALESCE: menambah logo ke baju yang sudah ada namanya tidak
                    // boleh menghapus data bordir nama yang lama (dan sebaliknya).
                    await client.query(
                        `UPDATE order_items SET
                                bordir_nama = COALESCE($1, bordir_nama),
                                bordir_nama_price = COALESCE($2, bordir_nama_price),
                                bordir_logo = COALESCE($3, bordir_logo),
                                bordir_logo_price = COALESCE($4, bordir_logo_price),
                                price = price + $5
                          WHERE id = $6`,
                        [u.bordir_nama ? true : null, u.bordir_nama_price,
                         u.bordir_logo ? true : null, u.bordir_logo_price,
                         u.charge, u.id]);
                }
                await client.query(
                    `UPDATE orders SET embroidery_details = $1, has_bordir_nama = $2, has_bordir_logo = $3,
                                       bordir_status = 'pending', total_amount = $4, discount_amount = $5,
                                       updated_at = NOW()
                      WHERE id = $6`,
                    [JSON.stringify(mergedEntries), newHasNama, newHasLogo, newTotal, newDisc, order.id]);
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'edit',NULL,$2,$3)`,
                    [order.id, `Tambah bordir (belum bayar): ${desk} · total Rp ${oldTotal} → Rp ${newTotal}`, req.user.username]);
            });
            return res.json({
                message: 'Bordir ditambahkan ke pesanan',
                mode: 'unpaid',
                additional_amount_due: 0,
                bordir_total: totalAdditional,
                new_total_amount: newTotal,
            });
        }

        const newTotalAmount = Number(order.total_amount) + totalAdditional;
        const newAdditionalDue = Number(order.additional_amount_due || 0) + totalAdditional;
        const auditNote = ((order.notes || '').trim() + (order.notes ? '\n' : '') +
            `[Tambah bordir post-payment: Rp ${totalAdditional.toLocaleString('id-ID')}]`).trim();

        await withTransaction(async (client) => {
            // Update each item
            for (const u of itemUpdates) {
                await client.query(
                    `UPDATE order_items SET
                        bordir_nama = COALESCE($1, bordir_nama),
                        bordir_nama_price = COALESCE($2, bordir_nama_price),
                        bordir_logo = COALESCE($3, bordir_logo),
                        bordir_logo_price = COALESCE($4, bordir_logo_price),
                        price = price + $5
                     WHERE id = $6`,
                    [u.bordir_nama ? true : null,
                     u.bordir_nama_price,
                     u.bordir_logo ? true : null,
                     u.bordir_logo_price,
                     u.charge,
                     u.id]
                );
            }
            // Update order — reset order_status ke 'bordir' supaya tombol "Tandai Bordir
            // Selesai" muncul dan alur konsisten dgn flow normal (order dgn bordir =
            // status 'bordir' sampai istri tandai selesai). Kalau sudah 'bordir', stay.
            await client.query(
                `UPDATE orders SET
                    embroidery_details = $1,
                    has_bordir_nama = $2,
                    has_bordir_logo = $3,
                    bordir_status = 'pending',
                    order_status = 'bordir',
                    total_amount = $4,
                    additional_amount_due = $5,
                    additional_paid_at = NULL,
                    notes = $6,
                    updated_at = NOW()
                 WHERE id = $7`,
                [JSON.stringify(mergedEntries), newHasNama, newHasLogo,
                 newTotalAmount, newAdditionalDue, auditNote, order.id]
            );
        });

        res.json({
            message: 'Bordir tambahan dicatat',
            mode: 'paid',
            additional_amount_due: newAdditionalDue,
            new_total_amount: newTotalAmount
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/confirm-additional-payment — admin upload bukti bayar selisih
// dari customer (tambah bordir). Set additional_paid_at, catat audit photo.
app.put('/api/orders/:id/confirm-additional-payment', requireMenu('orders','edit'), upload.single('payment_proof'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (!order.additional_amount_due || Number(order.additional_amount_due) <= 0)
            return res.status(400).json({ error: 'Pesanan ini tidak punya tagihan bordir tambahan' });
        if (order.additional_paid_at)
            return res.status(400).json({ error: 'Selisih bordir sudah dikonfirmasi sebelumnya' });
        if (!req.file)
            return res.status(400).json({ error: 'Upload bukti pembayaran selisih dulu' });

        const photoUrl = await uploadToSupabase(req.file.buffer, req.file.originalname, 'orders', { optimize: true });

        await withTransaction(async (client) => {
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by)
                 VALUES ($1, 'payment', $2, $3, $4)`,
                [order.id, photoUrl,
                 `Pembayaran selisih bordir Rp ${Number(order.additional_amount_due).toLocaleString('id-ID')}`,
                 req.user.username]
            );
            await client.query(
                `UPDATE orders SET additional_paid_at = NOW(), updated_at = NOW() WHERE id = $1`,
                [order.id]
            );
        });

        res.json({ message: 'Pembayaran selisih dikonfirmasi', photo_url: await signedMediaUrl(photoUrl) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/settle-dp — pelunasan sisa DP. Admin boleh menyesuaikan ongkir
// final (real ongkir sering beda dari estimasi) → total + sisa dihitung ulang, lalu
// order ditandai lunas (dp_settled_at). Baru setelah ini order boleh dikirim.
app.put('/api/orders/:id/settle-dp', requireMenu('orders','edit'), upload.single('payment_proof'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (!(Number(order.dp_amount || 0) > 0))
            return res.status(400).json({ error: 'Pesanan ini bukan pesanan DP' });
        if (order.payment_status !== 'paid')
            return res.status(400).json({ error: 'DP belum dikonfirmasi. Konfirmasi pembayaran DP dulu.' });
        if (order.dp_settled_at)
            return res.status(400).json({ error: 'Pesanan ini sudah lunas' });
        if (order.order_status === 'cancelled')
            return res.status(400).json({ error: 'Pesanan sudah dibatalkan' });
        if (!req.file)
            return res.status(400).json({ error: 'Upload bukti pelunasan dulu' });

        // Ongkir final opsional. Kalau diisi & beda → recompute total (bisa naik/turun).
        const oldShipping = Number(order.shipping_cost || 0);
        const rawFinalShip = req.body.final_shipping_cost;
        const hasFinalShip = rawFinalShip !== undefined && String(rawFinalShip).trim() !== '' && !isNaN(parseInt(rawFinalShip));
        const finalShipping = hasFinalShip ? Math.max(0, parseInt(rawFinalShip)) : oldShipping;
        const shippingChanged = finalShipping !== oldShipping;
        const oldTotal = Number(order.total_amount || 0);
        const newTotal = oldTotal - oldShipping + finalShipping;
        const dp = Number(order.dp_amount || 0);
        const remaining = Math.max(0, newTotal - dp);
        const overpay = Math.max(0, dp - newTotal);

        const photoUrl = await uploadToSupabase(req.file.buffer, req.file.originalname, 'orders', { optimize: true });

        await withTransaction(async (client) => {
            if (shippingChanged) {
                await client.query(
                    `UPDATE orders SET shipping_cost = $1, total_amount = $2, updated_at = NOW() WHERE id = $3`,
                    [finalShipping, newTotal, order.id]
                );
            }
            let note = `Pelunasan DP. Sisa dibayar Rp ${remaining.toLocaleString('id-ID')}`;
            if (shippingChanged) note += ` (ongkir final Rp ${finalShipping.toLocaleString('id-ID')}, estimasi awal Rp ${oldShipping.toLocaleString('id-ID')})`;
            if (overpay > 0) note += `. Kelebihan bayar Rp ${overpay.toLocaleString('id-ID')} — perlu refund manual`;
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'payment',$2,$3,$4)`,
                [order.id, photoUrl, note, req.user.username]
            );
            await client.query(
                `UPDATE orders SET dp_settled_at = NOW(), updated_at = NOW() WHERE id = $1`,
                [order.id]
            );
        });

        res.json({
            message: 'Pelunasan dikonfirmasi',
            remaining, overpay,
            total_amount: newTotal,
            shipping_cost: finalShipping,
            shipping_changed: shippingChanged,
            photo_url: await signedMediaUrl(photoUrl)
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/finalize-shipping — set ongkir final (real) SEBELUM pelunasan.
// Real ongkir sering beda dari estimasi. Endpoint ini update shipping_cost + total
// supaya invoice + WA tagihan yang dikirim ke customer pakai angka real. BELUM
// menandai lunas (dp_settled_at tetap NULL) — customer bayar dulu, baru pelunasan
// dikonfirmasi via /settle-dp. Boleh dipanggil berkali-kali (re-adjust).
app.put('/api/orders/:id/finalize-shipping', requireMenu('orders','edit'), upload.none(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (!(Number(order.dp_amount || 0) > 0))
            return res.status(400).json({ error: 'Pesanan ini bukan pesanan DP' });
        if (order.payment_status !== 'paid')
            return res.status(400).json({ error: 'DP belum dikonfirmasi. Konfirmasi pembayaran DP dulu.' });
        if (order.dp_settled_at)
            return res.status(400).json({ error: 'Pesanan sudah lunas' });
        if (order.order_status === 'cancelled')
            return res.status(400).json({ error: 'Pesanan sudah dibatalkan' });

        const raw = req.body.final_shipping_cost;
        if (raw === undefined || String(raw).trim() === '' || isNaN(parseInt(raw)))
            return res.status(400).json({ error: 'Ongkir final wajib diisi (angka)' });
        const finalShipping = Math.max(0, parseInt(raw));
        const oldShipping = Number(order.shipping_cost || 0);
        const oldTotal = Number(order.total_amount || 0);
        const newTotal = oldTotal - oldShipping + finalShipping;
        const dp = Number(order.dp_amount || 0);
        const remaining = Math.max(0, newTotal - dp);
        const overpay = Math.max(0, dp - newTotal);
        const changed = finalShipping !== oldShipping;

        if (changed) {
            await withTransaction(async (client) => {
                await client.query(
                    `UPDATE orders SET shipping_cost = $1, total_amount = $2, updated_at = NOW() WHERE id = $3`,
                    [finalShipping, newTotal, order.id]
                );
                let note = `Ongkir final disesuaikan: Rp ${finalShipping.toLocaleString('id-ID')} (estimasi awal Rp ${oldShipping.toLocaleString('id-ID')}). Sisa pelunasan jadi Rp ${remaining.toLocaleString('id-ID')}`;
                if (overpay > 0) note += `. Kelebihan bayar Rp ${overpay.toLocaleString('id-ID')} — perlu refund manual`;
                await client.query(
                    `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'payment',NULL,$2,$3)`,
                    [order.id, note, req.user.username]
                );
            });
        }

        res.json({ message: 'Ongkir final tersimpan', total_amount: newTotal, shipping_cost: finalShipping, remaining, overpay, changed });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.put('/api/orders/:id/bordir-review', requireMenu('orders','edit'), upload.none(), async (req, res) => {
    try {
        const { action, reason, reject_types } = req.body;
        if (!['approve','reject'].includes(action))
            return res.status(400).json({ error: 'Action harus approve atau reject' });

        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (!order.has_bordir_logo && !order.has_bordir_nama)
            return res.status(400).json({ error: 'Pesanan ini tidak memiliki bordir' });

        if (action === 'approve') {
            await dbRun(
                `UPDATE orders SET bordir_status = 'approved', bordir_reject_reason = NULL, updated_at = NOW() WHERE id = $1`,
                [order.id]
            );
            return res.json({ message: 'Bordir disetujui, order siap diproses' });
        }

        // Parse reject_types — accept array or comma-string; default to all available types
        let parsedTypes = reject_types;
        if (typeof parsedTypes === 'string') parsedTypes = parsedTypes.split(',').map(s => s.trim()).filter(Boolean);
        if (!Array.isArray(parsedTypes) || parsedTypes.length === 0) {
            parsedTypes = [];
            if (order.has_bordir_nama) parsedTypes.push('nama');
            if (order.has_bordir_logo) parsedTypes.push('logo');
        }
        parsedTypes = parsedTypes.filter(t => ['nama','logo'].includes(t));
        // Validate types actually exist on order
        if (parsedTypes.includes('nama') && !order.has_bordir_nama)
            return res.status(400).json({ error: 'Order ini tidak punya bordir nama' });
        if (parsedTypes.includes('logo') && !order.has_bordir_logo)
            return res.status(400).json({ error: 'Order ini tidak punya bordir logo' });
        if (parsedTypes.length === 0)
            return res.status(400).json({ error: 'Pilih tipe bordir yang ditolak (nama / logo)' });

        const rejectReason = (reason || '').trim() || 'Bordir terlalu rumit atau detail tidak sesuai untuk diproses';

        // Calculate refund amount per type by summing per-item embroidery cost
        // from order_items where the matching bordir flag is true.
        const items = await dbAll('SELECT quantity, bordir_nama, bordir_logo, bordir_nama_price, bordir_logo_price FROM order_items WHERE order_id = $1', [order.id]);
        // Refund the amount that was actually charged (admin may have overridden the
        // bordir price); fall back to legacy fixed prices for older orders (NULL).
        const refundsByType = {};
        if (parsedTypes.includes('nama')) {
            refundsByType.nama = items.reduce((sum, i) => sum + (i.bordir_nama ? (i.bordir_nama_price ?? 20000) * i.quantity : 0), 0);
        }
        if (parsedTypes.includes('logo')) {
            refundsByType.logo = items.reduce((sum, i) => sum + (i.bordir_logo ? (i.bordir_logo_price ?? 30000) * i.quantity : 0), 0);
        }

        // Determine new bordir_status: full reject if all types rejected, partial otherwise
        const allTypesAvailable = (order.has_bordir_nama ? 1 : 0) + (order.has_bordir_logo ? 1 : 0);
        const newStatus = parsedTypes.length === allTypesAvailable ? 'rejected' : 'partial_rejected';
        const reasonStored = parsedTypes.length === 1
            ? `[${parsedTypes[0].toUpperCase()} ditolak] ${rejectReason}`
            : `[BORDIR ditolak] ${rejectReason}`;

        // Atomic: update order + insert refund per rejected type (only if not already exists)
        const createdRefunds = await withTransaction(async (client) => {
            await client.query(
                `UPDATE orders SET bordir_status = $1, bordir_reject_reason = $2, updated_at = NOW() WHERE id = $3`,
                [newStatus, reasonStored, order.id]
            );
            const out = [];
            for (const t of parsedTypes) {
                const amount = refundsByType[t] || 0;
                if (amount <= 0) continue;
                const refundType = t === 'nama' ? 'bordir_nama' : 'bordir_logo';
                // Skip if duplicate (admin re-trigger)
                const exist = await client.query(
                    'SELECT id FROM refunds WHERE order_id = $1 AND refund_type = $2',
                    [order.id, refundType]
                );
                if (exist.rows.length > 0) continue;
                const itemsSummary = `Bordir ${t === 'nama' ? 'nama' : 'logo'} pada order ${order.order_code}`;
                await client.query(
                    `INSERT INTO refunds (order_id, refund_type, amount, reason, items_summary,
                                          customer_name, customer_phone, status, admin_user)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)`,
                    [order.id, refundType, amount, rejectReason, itemsSummary,
                     order.customer_name, order.customer_phone, req.user.username]
                );
                out.push({ type: t, amount });
            }
            return out;
        });

        // Build WA template message for admin to send to customer
        const phoneDigits = (order.customer_phone || '').replace(/[^0-9]/g, '');
        const phone = phoneDigits.startsWith('62') ? phoneDigits
            : phoneDigits.startsWith('0') ? '62' + phoneDigits.slice(1)
            : phoneDigits.startsWith('8') ? '62' + phoneDigits : phoneDigits;
        const typeLabel = parsedTypes.length === 2 ? 'nama & logo'
            : parsedTypes[0] === 'nama' ? 'nama' : 'logo';

        // FULL refund amount for the rejected types (NOT just newly-created records).
        // If admin re-rejects, createdRefunds is empty but the customer still needs to
        // see the correct refund amount in the WA template — it equals what was already
        // recorded earlier. Compute from refundsByType which reflects the per-type cost
        // calculation regardless of duplicate-skip status.
        const fullRefundAmount = Object.values(refundsByType).reduce((s, n) => s + n, 0);
        const newCount = createdRefunds.length;
        const totalRequested = parsedTypes.filter(t => (refundsByType[t] || 0) > 0).length;
        const allAlreadyExisted = newCount === 0 && totalRequested > 0;

        const msg = encodeURIComponent(
            `Halo ${order.customer_name},\n\n` +
            `Mohon maaf, untuk pesanan *${order.order_code}*, bordir *${typeLabel}* yang Anda minta tidak dapat kami proses karena:\n` +
            `${rejectReason}\n\n` +
            `Silakan pilih salah satu opsi:\n` +
            `1. Revisi bordir (kirim ulang detail/file)\n` +
            `2. Lanjut tanpa bordir ${typeLabel} — kami refund biaya bordir sebesar *Rp ${fullRefundAmount.toLocaleString('id-ID')}*\n` +
            `3. Batal pesanan (full refund)\n\n` +
            `Mohon konfirmasi via balasan WA. Terima kasih.`
        );
        const waUrl = phone ? `https://wa.me/${phone}?text=${msg}` : null;

        // Admin-facing message clarifies whether new records were actually created
        // (vs duplicate skip) so admin doesn't think a Rp 0 refund was generated.
        const adminMessage = allAlreadyExisted
            ? `Bordir ${typeLabel} sudah pernah ditolak sebelumnya — tidak ada refund record baru (record yang ada tetap pending, Rp ${fullRefundAmount.toLocaleString('id-ID')}).`
            : newCount > 0 && newCount < totalRequested
                ? `Bordir ${typeLabel} ditolak. ${newCount} refund record baru dibuat (sisanya sudah ada sebelumnya). Total nilai refund: Rp ${fullRefundAmount.toLocaleString('id-ID')}.`
                : `Bordir ${typeLabel} ditolak. Refund Rp ${fullRefundAmount.toLocaleString('id-ID')} dibuat (status pending).`;

        res.json({
            message: adminMessage,
            wa_url: waUrl,
            reason: rejectReason,
            rejected_types: parsedTypes,
            refunds_created: createdRefunds
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/request-logo — mark logo requested + send WA to customer
app.put('/api/orders/:id/request-logo', requireMenu('orders','edit'), upload.none(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (!order.has_bordir_logo) return res.status(400).json({ error: 'Pesanan ini tidak memiliki bordir logo' });

        await dbRun(`UPDATE orders SET bordir_logo_requested = TRUE, updated_at = NOW() WHERE id = $1`, [order.id]);

        // Parse embroidery details to get logo items
        let embDetails = [];
        try { embDetails = order.embroidery_details ? JSON.parse(order.embroidery_details) : []; } catch(e) {}
        const logoItems = embDetails.filter(e => e.type === 'logo');

        await safeWA(
            `🎨 *PERMINTAAN FILE LOGO BORDIR - #${order.order_code}*\n\n` +
            `Halo team! Mohon segera hubungi customer:\n` +
            `👤 ${order.customer_name}\n` +
            `📱 ${order.customer_phone}\n\n` +
            `Untuk meminta file logo bordir mereka.\n` +
            (logoItems.length ? `📋 Detail logo: ${logoItems.map(e => e.item_label + ': ' + e.value).join(', ')}\n\n` : '') +
            `⏰ Proses bordir estimasi 1 minggu setelah file logo diterima.`,
            'request-logo'
        );

        res.json({ message: 'Logo bordir sudah diminta ke customer', order_code: order.order_code });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// ─── REFUNDS ────────────────────────────────────────────────────────────────
// Aggregated view of money to be returned to customers. Auto-populated when an
// order is cancelled after payment confirmation, or when bordir is rejected
// (next commit). Manual entries possible via POST.

app.get('/api/refunds', requireAuth(), async (req, res) => {
    try {
        const { status } = req.query;
        const where = status && ['pending','transferred','completed','cancelled'].includes(status)
            ? `WHERE r.status = '${status}'` : '';
        const rows = await dbAll(
            `SELECT r.*, o.order_code, o.payment_method
             FROM refunds r
             LEFT JOIN orders o ON o.id = r.order_id
             ${where}
             ORDER BY
                CASE r.status WHEN 'pending' THEN 1 WHEN 'transferred' THEN 2 WHEN 'completed' THEN 3 WHEN 'cancelled' THEN 4 END,
                r.created_at DESC`,
            []
        );
        for (const r of rows) r.proof_url = await signedMediaUrl(r.proof_url);
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/refunds/stats — penghitung badge sidebar + header.
// ⚠️ WAJIB didaftarkan SEBELUM '/api/refunds/:id'. Express mencocokkan rute
// sesuai urutan pendaftaran: kalau ':id' lebih dulu, permintaan ke /stats akan
// tertangkap olehnya sebagai id = "stats" dan berujung error Postgres
// `invalid input syntax for type integer`. Bug nyata 29 Agu 2026 — endpoint ini
// TIDAK PERNAH jalan, badge refund tidak pernah muncul, dan dashboard
// memanggilnya tiap 60 detik sehingga log Postgres penuh error.
app.get('/api/refunds/stats', requireAuth(), async (req, res) => {
    try {
        const row = await dbGet(
            `SELECT
                COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
                COUNT(*) FILTER (WHERE status = 'transferred')::int AS transferred,
                COALESCE(SUM(amount) FILTER (WHERE status = 'pending'), 0)::int AS pending_total,
                COALESCE(SUM(amount) FILTER (WHERE status = 'transferred'), 0)::int AS transferred_total
             FROM refunds`,
            []
        );
        res.json(row);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/refunds/:id', requireAuth(), async (req, res) => {
    try {
        // Jaring pengaman: id non-angka dijawab 404 yang jelas, bukan diteruskan
        // ke Postgres dan meledak jadi 500. Kalau suatu saat ada rute
        // /api/refunds/<kata> yang lagi-lagi terdaftar belakangan, gejalanya
        // langsung terbaca dari respons — tidak perlu menggali log database.
        if (!/^\d+$/.test(String(req.params.id)))
            return res.status(404).json({ error: 'Refund tidak ditemukan' });
        const row = await dbGet(
            `SELECT r.*, o.order_code, o.payment_method, o.shipping_courier
             FROM refunds r LEFT JOIN orders o ON o.id = r.order_id
             WHERE r.id = $1`,
            [req.params.id]
        );
        if (!row) return res.status(404).json({ error: 'Refund tidak ditemukan' });
        row.proof_url = await signedMediaUrl(row.proof_url);
        res.json(row);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/refunds/:id — update fields. Permission depends on current status:
//   - pending    → any field editable (amount, bank, reason, note)
//   - transferred → only `note` (locked: amount/bank/reason since transfer proof
//                    & WA already sent to customer with those values)
//   - completed / cancelled → nothing editable
app.put('/api/refunds/:id', requireMenu('refund','edit'), async (req, res) => {
    try {
        const refund = await dbGet('SELECT status FROM refunds WHERE id = $1', [req.params.id]);
        if (!refund) return res.status(404).json({ error: 'Refund tidak ditemukan' });
        if (refund.status === 'completed') return res.status(400).json({ error: 'Refund sudah selesai, tidak bisa diubah' });
        if (refund.status === 'cancelled') return res.status(400).json({ error: 'Refund sudah dibatalkan, tidak bisa diubah' });

        const { customer_bank_name, customer_bank_account, customer_bank_holder, note, reason, amount } = req.body;

        // Lock financial/identity fields once transferred — those were already
        // communicated to the customer via WA at mark-transferred and can't drift.
        if (refund.status === 'transferred') {
            const lockedTouched =
                customer_bank_name !== undefined ||
                customer_bank_account !== undefined ||
                customer_bank_holder !== undefined ||
                reason !== undefined ||
                amount !== undefined;
            if (lockedTouched) {
                return res.status(400).json({
                    error: 'Refund sudah ditransfer — hanya catatan (note) yang boleh diedit. Untuk koreksi nominal/rekening, batalkan refund ini dan buat manual baru.'
                });
            }
        }

        const fields = [];
        const values = [];
        let idx = 1;
        const set = (k, v) => { if (v !== undefined) { fields.push(`${k} = $${idx++}`); values.push(v); } };
        set('customer_bank_name', customer_bank_name);
        set('customer_bank_account', customer_bank_account);
        set('customer_bank_holder', customer_bank_holder);
        set('note', note);
        set('reason', reason);
        if (amount !== undefined) {
            const n = parseInt(amount);
            if (isNaN(n) || n < 0) return res.status(400).json({ error: 'Nominal tidak valid' });
            fields.push(`amount = $${idx++}`); values.push(n);
        }
        if (fields.length === 0) return res.status(400).json({ error: 'Tidak ada perubahan' });
        values.push(req.params.id);
        await dbRun(`UPDATE refunds SET ${fields.join(', ')} WHERE id = $${idx}`, values);
        res.json({ message: 'Refund diperbarui' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/refunds/:id/mark-transferred (multipart: proof — wajib)
// Refund must be in 'pending' state. Re-upload to overwrite a wrong proof is
// blocked — admin must cancel the refund record and create a manual one
// (preserves audit trail of what was originally uploaded + when).
app.put('/api/refunds/:id/mark-transferred', requireMenu('refund','edit'), upload.single('proof'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'Foto bukti transfer wajib diupload' });
        const refund = await dbGet('SELECT * FROM refunds WHERE id = $1', [req.params.id]);
        if (!refund) return res.status(404).json({ error: 'Refund tidak ditemukan' });
        if (refund.status === 'transferred') return res.status(400).json({ error: 'Refund sudah ditandai sudah transfer — tidak bisa diupload ulang. Batalkan refund ini lalu buat manual baru kalau ada koreksi.' });
        if (refund.status === 'completed') return res.status(400).json({ error: 'Refund sudah selesai' });
        if (refund.status === 'cancelled') return res.status(400).json({ error: 'Refund sudah dibatalkan' });

        const proofUrl = await uploadToSupabase(req.file.buffer, req.file.originalname, 'refunds', { optimize: true });
        await dbRun(
            `UPDATE refunds SET status = 'transferred', proof_url = $1, transferred_at = NOW(), admin_user = $2 WHERE id = $3`,
            [proofUrl, req.user.username, refund.id]
        );

        // Notify customer
        const customerPhoneDigits = (refund.customer_phone || '').replace(/[^0-9]/g, '');
        const customerPhone = customerPhoneDigits.startsWith('62') ? customerPhoneDigits
            : customerPhoneDigits.startsWith('0')  ? '62' + customerPhoneDigits.slice(1)
            : customerPhoneDigits.startsWith('8')  ? '62' + customerPhoneDigits
            : customerPhoneDigits;

        if (customerPhone) {
            await safeWA(
                `💰 *REFUND DITRANSFER*\n\n` +
                `Halo ${refund.customer_name},\n\n` +
                `Refund sebesar *Rp ${(refund.amount || 0).toLocaleString('id-ID')}* sudah kami transfer ke rekening Anda.\n\n` +
                (refund.customer_bank_name ? `🏦 Bank: ${refund.customer_bank_name}\n` : '') +
                (refund.customer_bank_account ? `💳 No. Rek: ${refund.customer_bank_account}\n` : '') +
                `\nMohon cek dan konfirmasi sudah diterima ya 🙏\n\n` +
                `Terima kasih.`,
                'refund-transferred-customer',
                customerPhone
            );
        }

        res.json({ message: 'Refund ditandai sudah ditransfer', proof_url: await signedMediaUrl(proofUrl) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/refunds/:id/mark-completed — customer sudah confirm terima
app.put('/api/refunds/:id/mark-completed', requireMenu('refund','edit'), async (req, res) => {
    try {
        const refund = await dbGet('SELECT status FROM refunds WHERE id = $1', [req.params.id]);
        if (!refund) return res.status(404).json({ error: 'Refund tidak ditemukan' });
        if (refund.status !== 'transferred') {
            return res.status(400).json({ error: 'Refund harus berstatus "transferred" dulu sebelum bisa diselesaikan' });
        }
        await dbRun(
            `UPDATE refunds SET status = 'completed', completed_at = NOW() WHERE id = $1`,
            [req.params.id]
        );
        res.json({ message: 'Refund selesai' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/refunds/:id/cancel — admin batalkan refund record (mis. customer pilih revisi bukan refund)
app.put('/api/refunds/:id/cancel', requireAuth(['admin']), async (req, res) => {
    try {
        const refund = await dbGet('SELECT status FROM refunds WHERE id = $1', [req.params.id]);
        if (!refund) return res.status(404).json({ error: 'Refund tidak ditemukan' });
        if (refund.status === 'completed') return res.status(400).json({ error: 'Refund sudah selesai, tidak bisa dibatalkan' });
        if (refund.status === 'transferred') return res.status(400).json({ error: 'Refund sudah ditransfer, tidak bisa dibatalkan. Buat refund koreksi/manual adjustment jika ada kesalahan.' });
        if (refund.status === 'cancelled') return res.status(400).json({ error: 'Refund sudah dibatalkan' });
        const { reason } = req.body;
        await dbRun(
            `UPDATE refunds SET status = 'cancelled', note = COALESCE(NULLIF(note, ''), '') || E'\n[Cancelled] ' || $1 WHERE id = $2`,
            [reason || '(tanpa alasan)', req.params.id]
        );
        res.json({ message: 'Refund record dibatalkan' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/refunds — manual create (mis. partial item cancel jarang terjadi)
app.post('/api/refunds', requireAuth(['admin']), async (req, res) => {
    try {
        const { order_id, refund_type, amount, reason, items_summary, note } = req.body;
        if (!order_id || !refund_type || !amount)
            return res.status(400).json({ error: 'order_id, refund_type, amount wajib diisi' });
        if (!['cancellation','bordir_nama','bordir_logo','partial_item','manual'].includes(refund_type))
            return res.status(400).json({ error: 'refund_type tidak valid' });
        const n = parseInt(amount);
        if (isNaN(n) || n <= 0) return res.status(400).json({ error: 'Nominal tidak valid' });

        const order = await dbGet('SELECT customer_name, customer_phone FROM orders WHERE id = $1', [order_id]);
        if (!order) return res.status(404).json({ error: 'Order tidak ditemukan' });

        const result = await dbRun(
            `INSERT INTO refunds (order_id, refund_type, amount, reason, items_summary,
                                  customer_name, customer_phone, note, admin_user)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
            [order_id, refund_type, n, reason || '', items_summary || '',
             order.customer_name, order.customer_phone, note || '', req.user.username]
        );
        res.json({ message: 'Refund record dibuat', id: result.rows[0].id });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// EXCHANGE (TUKAR SIZE) — barang TIDAK direfund, hanya tukar ukuran.
// State: pending → approved (reserve stok pengganti) → completed. Atau cancelled.
// Reason-driven return: size_mismatch → stok jual; defect → stock_reject.
// ═══════════════════════════════════════════════════════════════════════════

// GET /api/exchanges — list (optional ?status=)
app.get('/api/exchanges', requireAuth(), async (req, res) => {
    try {
        const { status } = req.query;
        const where = status ? `WHERE e.status = $1` : '';
        const params = status ? [status] : [];
        const rows = await dbAll(
            `SELECT e.*, o.order_code, p.name AS product_name
             FROM exchanges e
             LEFT JOIN orders o ON o.id = e.order_id
             LEFT JOIN products p ON p.id = e.product_id
             ${where}
             ORDER BY e.created_at DESC`,
            params
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/exchanges/stats — sidebar badge counters
app.get('/api/exchanges/stats', requireAuth(), async (req, res) => {
    try {
        const row = await dbGet(
            `SELECT
                COUNT(*) FILTER (WHERE status = 'pending')::int  AS pending,
                COUNT(*) FILTER (WHERE status = 'approved')::int AS approved
             FROM exchanges`, []
        );
        res.json(row);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/orders/:id/exchanges — list for one order
app.get('/api/orders/:id/exchanges', requireAuth(), async (req, res) => {
    try {
        const rows = await dbAll(
            `SELECT * FROM exchanges WHERE order_id = $1 ORDER BY created_at DESC`,
            [req.params.id]
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/orders/:id/exchanges — create exchange request (status=pending, no stock move yet)
// Body: { order_item_id, to_size, quantity, reason ('size_mismatch'|'defect'), note?, shipping_fee? }
app.post('/api/orders/:id/exchanges', requireMenu('exchange','edit'), upload.none(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.payment_status !== 'paid')
            return res.status(400).json({ error: 'Tukar size hanya untuk pesanan yang sudah dibayar' });
        // Tukar size hanya setelah barang diterima customer (status 'done').
        // Sebelum dikirim, admin cukup ubah size langsung di pesanan.
        if (order.order_status !== 'done')
            return res.status(400).json({ error: 'Tukar size hanya bisa setelah barang diterima customer. Sebelum dikirim, ubah size langsung di pesanan.' });

        const { order_item_id, to_size, reason = 'size_mismatch', note, shipping_fee } = req.body;
        const qty = parseInt(req.body.quantity, 10) || 1;
        if (!order_item_id || !to_size) return res.status(400).json({ error: 'order_item_id & to_size wajib diisi' });
        if (!['size_mismatch','defect'].includes(reason)) return res.status(400).json({ error: 'reason tidak valid' });
        if (qty < 1) return res.status(400).json({ error: 'Quantity minimal 1' });

        const item = await dbGet('SELECT * FROM order_items WHERE id = $1 AND order_id = $2', [order_item_id, order.id]);
        if (!item) return res.status(404).json({ error: 'Item tidak ditemukan di pesanan ini' });
        // Off-catalog items (custom_product: product_id NULL, no catalog row; custom_size:
        // size like 4XL not in inventory) tidak punya stok katalog untuk di-swap. Tolak
        // di sini supaya error message jelas (bukan FK/constraint 500 dari INSERT/approve).
        if (item.is_custom_product || item.is_custom_size)
            return res.status(400).json({ error: 'Item custom (custom product / custom size) tidak bisa tukar size — tidak ada stok katalog untuk dipakai sebagai pengganti.' });
        if (String(to_size).trim() === String(item.size).trim())
            return res.status(400).json({ error: 'Size pengganti harus berbeda dari size asli' });

        // Double-exchange guard: total qty exchanged (non-cancelled) + new qty ≤ purchased qty
        const agg = await dbGet(
            `SELECT COALESCE(SUM(quantity),0)::int AS used FROM exchanges
             WHERE order_item_id = $1 AND status != 'cancelled'`,
            [order_item_id]
        );
        if (agg.used + qty > item.quantity)
            return res.status(400).json({ error: `Melebihi qty pembelian. Sudah ditukar ${agg.used} dari ${item.quantity}, diminta ${qty}.` });

        const created = await dbGet(
            `INSERT INTO exchanges (order_id, order_item_id, product_id, color, variant_type,
                                    from_size, to_size, quantity, reason, note, shipping_fee,
                                    customer_name, customer_phone, admin_user)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
            [order.id, order_item_id, item.product_id, item.color, item.variant_type,
             item.size, to_size, qty, reason, note || '', parseInt(shipping_fee, 10) || 0,
             order.customer_name, order.customer_phone, req.user.username]
        );
        res.json({ message: 'Permintaan tukar size dibuat', exchange: created });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/exchanges/:id/approve — reserve replacement stock (to_size -1). status=approved.
app.put('/api/exchanges/:id/approve', requireMenu('exchange','edit'), async (req, res) => {
    try {
        const ex = await dbGet('SELECT * FROM exchanges WHERE id = $1', [req.params.id]);
        if (!ex) return res.status(404).json({ error: 'Exchange tidak ditemukan' });
        if (ex.status !== 'pending') return res.status(400).json({ error: `Hanya exchange 'pending' yang bisa di-approve (sekarang: ${ex.status})` });

        const result = await withTransaction(async (client) => {
            const invRes = await client.query(
                'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                [ex.product_id, ex.to_size, ex.color, ex.variant_type]
            );
            const stockBefore = invRes.rows[0] ? parseInt(invRes.rows[0].stock) : 0;
            if (stockBefore < ex.quantity) {
                const err = new Error(`Stok size ${ex.to_size} tidak cukup (tersedia ${stockBefore}, butuh ${ex.quantity})`);
                err.statusCode = 400;
                throw err;
            }
            const stockAfter = stockBefore - ex.quantity;
            await client.query(
                `UPDATE inventory SET stock = stock - $1::int WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`,
                [ex.quantity, ex.product_id, ex.to_size, ex.color, ex.variant_type]
            );
            await client.query(
                `INSERT INTO stock_movements
                 (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                 VALUES ($1,$2,$3,$4,'exchange_replacement_out',$5,$6,$7,$8,$9,$10)`,
                [ex.product_id, ex.to_size, ex.color, ex.variant_type,
                 -ex.quantity, stockBefore, stockAfter,
                 `Reservasi tukar size #${ex.id}`, ex.order_id, req.user.username]
            );
            await client.query(
                `UPDATE exchanges SET status='approved', updated_at=NOW() WHERE id=$1`, [ex.id]
            );
            return await client.query('SELECT * FROM exchanges WHERE id=$1', [ex.id]);
        });
        res.json({ message: `Tukar size disetujui — stok ${ex.to_size} direservasi`, exchange: result.rows[0] });
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message }); }
});

// PUT /api/exchanges/:id/receive-return — old item physically returned.
// size_mismatch → stok jual +qty; defect → stock_reject +qty.
app.put('/api/exchanges/:id/receive-return', requireMenu('exchange','edit'), async (req, res) => {
    try {
        const ex = await dbGet('SELECT * FROM exchanges WHERE id = $1', [req.params.id]);
        if (!ex) return res.status(404).json({ error: 'Exchange tidak ditemukan' });
        if (ex.status !== 'approved') return res.status(400).json({ error: `Barang retur hanya bisa diterima saat status 'approved' (sekarang: ${ex.status})` });
        if (ex.return_received) return res.status(400).json({ error: 'Barang retur sudah pernah diterima' });

        const isDefect = ex.reason === 'defect';
        const result = await withTransaction(async (client) => {
            const col = isDefect ? 'stock_reject' : 'stock';
            const invRes = await client.query(
                `SELECT ${col} AS val FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE`,
                [ex.product_id, ex.from_size, ex.color, ex.variant_type]
            );
            const before = invRes.rows[0] ? parseInt(invRes.rows[0].val || 0) : 0;
            const after = before + ex.quantity;
            // Upsert: row may not exist for this size/color combo
            await client.query(
                `INSERT INTO inventory (product_id, size, color, variant_type, stock, stock_reject)
                 VALUES ($1,$2,$3,$4,$5,$6)
                 ON CONFLICT(product_id, size, color, variant_type)
                 DO UPDATE SET ${col} = inventory.${col} + $7`,
                [ex.product_id, ex.from_size, ex.color, ex.variant_type,
                 isDefect ? 0 : ex.quantity, isDefect ? ex.quantity : 0, ex.quantity]
            );
            await client.query(
                `INSERT INTO stock_movements
                 (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user, is_reject)
                 VALUES ($1,$2,$3,$4,'exchange_return_in',$5,$6,$7,$8,$9,$10,$11)`,
                [ex.product_id, ex.from_size, ex.color, ex.variant_type,
                 ex.quantity, before, after,
                 `Retur tukar size #${ex.id}${isDefect ? ' (DEFECT → reject)' : ''}`, ex.order_id, req.user.username, isDefect]
            );
            await client.query(
                `UPDATE exchanges SET return_received=TRUE, return_received_at=NOW(), updated_at=NOW() WHERE id=$1`, [ex.id]
            );
            return await client.query('SELECT * FROM exchanges WHERE id=$1', [ex.id]);
        });
        res.json({
            message: isDefect
                ? `Barang retur diterima → masuk stok reject (size ${ex.from_size})`
                : `Barang retur diterima → stok jual ${ex.from_size} +${ex.quantity}`,
            exchange: result.rows[0]
        });
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message }); }
});

// PUT /api/exchanges/:id/complete — replacement shipped + cycle done. Requires return received.
app.put('/api/exchanges/:id/complete', requireMenu('exchange','edit'), async (req, res) => {
    try {
        const ex = await dbGet('SELECT * FROM exchanges WHERE id = $1', [req.params.id]);
        if (!ex) return res.status(404).json({ error: 'Exchange tidak ditemukan' });
        if (ex.status !== 'approved') return res.status(400).json({ error: `Hanya exchange 'approved' yang bisa diselesaikan (sekarang: ${ex.status})` });
        if (!ex.return_received) return res.status(400).json({ error: 'Barang retur belum diterima. Terima barang retur dulu sebelum menyelesaikan.' });

        const updated = await dbGet(
            `UPDATE exchanges SET status='completed', replacement_shipped_at=NOW(), completed_at=NOW(), updated_at=NOW()
             WHERE id=$1 RETURNING *`, [ex.id]
        );
        await safeWA(
            `🔄 *TUKAR SIZE SELESAI*\n\nPesanan ${ex.customer_name || '-'} — size ${ex.from_size} → ${ex.to_size} (×${ex.quantity}). Barang pengganti sudah dikirim.`,
            'exchange-complete'
        );
        res.json({ message: 'Tukar size selesai', exchange: updated });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/exchanges/:id/cancel — cancel pending/approved. Reverses any stock effects.
app.put('/api/exchanges/:id/cancel', requireAuth(['admin']), upload.none(), async (req, res) => {
    try {
        const ex = await dbGet('SELECT * FROM exchanges WHERE id = $1', [req.params.id]);
        if (!ex) return res.status(404).json({ error: 'Exchange tidak ditemukan' });
        if (ex.status === 'completed') return res.status(400).json({ error: 'Tukar size sudah selesai, tidak bisa dibatalkan' });
        if (ex.status === 'cancelled') return res.status(400).json({ error: 'Tukar size sudah dibatalkan' });
        const { reason } = req.body;

        await withTransaction(async (client) => {
            if (ex.status === 'approved') {
                // Reverse replacement reservation: to_size stock += qty
                const r1 = await client.query(
                    'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                    [ex.product_id, ex.to_size, ex.color, ex.variant_type]
                );
                const b1 = r1.rows[0] ? parseInt(r1.rows[0].stock) : 0;
                await client.query(
                    `UPDATE inventory SET stock = stock + $1 WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`,
                    [ex.quantity, ex.product_id, ex.to_size, ex.color, ex.variant_type]
                );
                await client.query(
                    `INSERT INTO stock_movements
                     (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                     VALUES ($1,$2,$3,$4,'exchange_replacement_out',$5,$6,$7,$8,$9,$10)`,
                    [ex.product_id, ex.to_size, ex.color, ex.variant_type,
                     ex.quantity, b1, b1 + ex.quantity,
                     `[BATAL] reservasi tukar size #${ex.id} dikembalikan`, ex.order_id, req.user.username]
                );

                // If return was already received, reverse that too
                if (ex.return_received) {
                    const isDefect = ex.reason === 'defect';
                    const col = isDefect ? 'stock_reject' : 'stock';
                    const r2 = await client.query(
                        `SELECT ${col} AS val FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE`,
                        [ex.product_id, ex.from_size, ex.color, ex.variant_type]
                    );
                    const b2 = r2.rows[0] ? parseInt(r2.rows[0].val || 0) : 0;
                    await client.query(
                        `UPDATE inventory SET ${col} = ${col} - $1 WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`,
                        [ex.quantity, ex.product_id, ex.from_size, ex.color, ex.variant_type]
                    );
                    await client.query(
                        `INSERT INTO stock_movements
                         (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user, is_reject)
                         VALUES ($1,$2,$3,$4,'exchange_return_in',$5,$6,$7,$8,$9,$10,$11)`,
                        [ex.product_id, ex.from_size, ex.color, ex.variant_type,
                         -ex.quantity, b2, b2 - ex.quantity,
                         `[BATAL] retur tukar size #${ex.id} ditarik kembali`, ex.order_id, req.user.username, isDefect]
                    );
                }
            }
            await client.query(
                `UPDATE exchanges SET status='cancelled',
                                      note = COALESCE(NULLIF(note,''),'') || E'\n[Cancelled] ' || $1,
                                      updated_at=NOW() WHERE id=$2`,
                [reason || '(tanpa alasan)', ex.id]
            );
        });
        res.json({ message: 'Tukar size dibatalkan' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/items/:itemId/size — edit item size BEFORE shipment.
// Body: { to_size }. Stock-aware: if order already paid, stock was deducted at
// confirm-payment, so we restore old size (+qty) and deduct new size (-qty).
// If still pending, no stock movement (deduction happens later at confirm-payment).
app.put('/api/orders/:id/items/:itemId/size', requireMenu('orders','edit'), upload.none(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (['shipped','done','cancelled'].includes(order.order_status))
            return res.status(400).json({ error: 'Barang sudah dikirim/selesai — gunakan fitur Tukar Size, bukan edit langsung' });

        const item = await dbGet('SELECT * FROM order_items WHERE id = $1 AND order_id = $2', [req.params.itemId, order.id]);
        if (!item) return res.status(404).json({ error: 'Item tidak ditemukan di pesanan ini' });
        // Custom-size items are off-catalog (no inventory row). Editing their size would
        // create a phantom inventory row via the ON CONFLICT restore below — block it.
        if (item.is_custom_size)
            return res.status(400).json({ error: 'Item custom size tidak punya stok di katalog — size tidak bisa diubah lewat edit. Batalkan & buat ulang bila perlu.' });
        // Unfulfilled PO has no stock deducted yet → restoring the old size below would
        // create phantom stock. Block until the PO is fulfilled (then it behaves normally).
        if (item.is_po && !item.po_fulfilled)
            return res.status(400).json({ error: 'Item Pre-Order belum dipenuhi (menunggu stok) — size tidak bisa diubah dulu. Batalkan & buat ulang bila perlu.' });

        const toSize = String(req.body.to_size || '').trim();
        if (!toSize) return res.status(400).json({ error: 'Size baru wajib diisi' });
        if (toSize === String(item.size).trim()) return res.status(400).json({ error: 'Size baru sama dengan size sekarang' });

        // Barang diambil dulu: stoknya sudah dipotong saat diserahkan walau belum
        // dibayar, jadi tukar size di sini juga harus memindahkan stok, sama
        // seperti pesanan lunas. Tanpa ini stok size lama tidak kembali dan size
        // baru tidak terpotong.
        const isPaid = order.payment_status === 'paid' || !!order.picked_up_at;
        await withTransaction(async (client) => {
            if (isPaid) {
                // Deduct new size first (with availability check), then restore old size.
                const newRes = await client.query(
                    'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                    [item.product_id, toSize, item.color, item.variant_type]
                );
                const newBefore = newRes.rows[0] ? parseInt(newRes.rows[0].stock) : 0;
                if (newBefore < item.quantity) {
                    const e = new Error(`Stok size ${toSize} tidak cukup (tersedia ${newBefore}, butuh ${item.quantity})`);
                    e.statusCode = 400; throw e;
                }
                await client.query(
                    `UPDATE inventory SET stock = stock - $1::int WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`,
                    [item.quantity, item.product_id, toSize, item.color, item.variant_type]
                );
                await client.query(
                    `INSERT INTO stock_movements
                     (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                     VALUES ($1,$2,$3,$4,'order_edit_adjust',$5,$6,$7,$8,$9,$10)`,
                    [item.product_id, toSize, item.color, item.variant_type,
                     -item.quantity, newBefore, newBefore - item.quantity,
                     `Edit size ${item.size}→${toSize} (${order.order_code})`, order.id, req.user.username]
                );

                // Restore old size
                const oldRes = await client.query(
                    'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                    [item.product_id, item.size, item.color, item.variant_type]
                );
                const oldBefore = oldRes.rows[0] ? parseInt(oldRes.rows[0].stock) : 0;
                await client.query(
                    `INSERT INTO inventory (product_id, size, color, variant_type, stock, stock_reject)
                     VALUES ($1,$2,$3,$4,$5,0)
                     ON CONFLICT(product_id, size, color, variant_type) DO UPDATE SET stock = inventory.stock + $5`,
                    [item.product_id, item.size, item.color, item.variant_type, item.quantity]
                );
                await client.query(
                    `INSERT INTO stock_movements
                     (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                     VALUES ($1,$2,$3,$4,'order_edit_adjust',$5,$6,$7,$8,$9,$10)`,
                    [item.product_id, item.size, item.color, item.variant_type,
                     item.quantity, oldBefore, oldBefore + item.quantity,
                     `Edit size ${item.size}→${toSize} — dikembalikan (${order.order_code})`, order.id, req.user.username]
                );
            }
            await client.query(
                `UPDATE order_items SET size = $1 WHERE id = $2`, [toSize, item.id]
            );
            await client.query(`UPDATE orders SET updated_at = NOW() WHERE id = $1`, [order.id]);
        });
        res.json({ message: `Size diubah ${item.size} → ${toSize}${isPaid ? ' (stok disesuaikan)' : ''}` });
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message }); }
});

// PUT /api/orders/:id/discount — betulkan POTONGAN order yang salah diinput.
// Body: { stages: [10, {rp:20000}, 30], inc_bordir: true }
//
// Kenapa ada (permintaan James 28 Sep 2026): admin baru beberapa kali lupa
// memasukkan diskon manual dan lupa mencentang Consignment. Sebelumnya satu-
// satunya jalan adalah membatalkan order lalu membuatnya ulang dari nol — yang
// menghapus riwayat, nomor kwitansi, dan bukti bayarnya.
//
// Bedanya dengan centang Consignment di penyusun tagihan: yang itu hanya bisa
// menambah/menghapus satu tahap 30% dan menolak order yang potongannya tidak
// cocok dengan labelnya. Yang ini menulis ULANG seluruh susunan potongan, jadi
// order yang "kacau" pun bisa dibetulkan.
//
// Aturan uangnya sama persis dengan Kasir dan penyusun tagihan — TIDAK ada rumus
// kedua di sini: tiap tahap dihitung dari SISA (hitungPotonganBerantai), dan
// labelnya dirakit oleh discLabelDariPcts. Potongan hanya mengenai harga barang;
// ongkir tidak pernah ikut didiskon, jadi total baru dihitung dari SELISIH
// potongan — bukan dirakit ulang dari nol, yang akan menelan ongkir, DP, dan
// koreksi manual yang pernah dilakukan di order ini.
app.put('/api/orders/:id/discount', requireMenu('orders', 'edit'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.order_status === 'cancelled')
            return res.status(400).json({ error: 'Pesanan sudah dibatalkan — potongannya tidak bisa diubah.' });
        // Temporary Order menghitung potongannya sendiri saat keputusan keep/return
        // (PUT /api/temp-orders/:id/decide). Mengubahnya di sini akan ditimpa.
        if (order.order_source === 'test_size')
            return res.status(400).json({ error: 'Temporary Order punya alur potongannya sendiri (saat keputusan keep/return).' });

        // Tagihan partner adalah snapshot terkunci. Kalau ordernya diubah setelah
        // tagihan terbit, angka yang sudah dikirim ke partner diam-diam berbeda.
        const aktif = await dbGet(
            `SELECT pinv.invoice_no FROM partner_invoice_orders pio
               JOIN partner_invoices pinv ON pinv.id = pio.invoice_id
              WHERE pio.order_id = $1 AND pio.is_active`, [order.id]);
        if (aktif) return res.status(409).json({
            error: `Order ini sudah masuk tagihan ${aktif.invoice_no}. Batalkan tagihan itu dulu kalau potongannya memang perlu dibetulkan.` });

        // Sumber kotor SAMA dengan penyusun tagihan: harga item sudah termasuk
        // bordir; bonus & barang uji-coba yang dikembalikan tidak ikut dipotong.
        const items = await dbAll(
            `SELECT quantity, price, bordir_nama, bordir_nama_price, bordir_logo, bordir_logo_price
               FROM order_items WHERE order_id = $1 AND is_bonus = FALSE AND is_test_returned = FALSE`,
            [order.id]);
        const gross = items.reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0);
        const bordir = items.reduce((s, i) => s +
            ((i.bordir_nama ? Number(i.bordir_nama_price || 0) : 0) +
             (i.bordir_logo ? Number(i.bordir_logo_price || 0) : 0)) * Number(i.quantity || 0), 0);

        // Susunan tahap. Nominal (rupiah) hanya boleh di urutan PERTAMA: diskon
        // pelanggan lebih dulu, komisi partner dihitung dari harga yang benar-benar
        // dibayar pembeli — bukan sebaliknya.
        const mentah = Array.isArray(req.body.stages) ? req.body.stages : [];
        if (mentah.length > 3) return res.status(400).json({ error: 'Maksimal 3 tahap potongan' });
        const pcts = [];
        for (let i = 0; i < mentah.length; i++) {
            const tahap = mentah[i];
            if (tahap && typeof tahap === 'object' && tahap.rp !== undefined) {
                if (i !== 0) return res.status(400).json({ error: 'Potongan nominal (Rp) hanya boleh jadi tahap pertama' });
                const rp = parseInt(tahap.rp, 10);
                if (!Number.isInteger(rp) || rp < 1)
                    return res.status(400).json({ error: 'Potongan nominal harus angka rupiah minimal 1' });
                pcts.push({ rp });
            } else {
                const pct = parseInt(tahap, 10);
                if (!Number.isInteger(pct) || pct < 1 || pct > 99)
                    return res.status(400).json({ error: 'Persentase potongan harus 1 sampai 99' });
                pcts.push(pct);
            }
        }

        const incBordir = !(req.body.inc_bordir === false || req.body.inc_bordir === 'false');
        const base = incBordir ? gross : gross - bordir;
        if (pcts.length && base <= 0)
            return res.status(400).json({ error: 'Order ini tidak punya nilai yang bisa dipotong' });

        const lama = Number(order.discount_amount || 0);
        const labelLama = order.discount_label || null;
        const baru = hitungPotonganBerantai(base, pcts);
        const labelBaru = discLabelDariPcts(pcts, incBordir);
        if (baru === lama && (labelBaru || '') === (labelLama || ''))
            return res.status(400).json({ error: 'Tidak ada yang berubah' });

        const totalBaru = Number(order.total_amount || 0) - (baru - lama);
        if (totalBaru < 0) return res.status(400).json({ error: 'Potongan melebihi total order' });

        // discount_percent = kolom lama, hanya bermakna kalau potongannya SATU tahap
        // persen polos. Susunan berantai / nominal tidak bisa diwakili satu angka,
        // jadi dinolkan — pembacanya (edit item) sudah memperlakukan 0 sebagai
        // "jangan hitung ulang proporsional".
        const pctTunggal = (pcts.length === 1 && typeof pcts[0] === 'number') ? pcts[0] : 0;

        const actor = req.user?.username || 'admin';
        const catatan = `Potongan dibetulkan lewat Edit Diskon: ${labelLama || 'tanpa potongan'} (${lama}) -> `
            + `${labelBaru || 'tanpa potongan'} (${baru}), total ${order.total_amount} -> ${totalBaru}.`;
        await withTransaction(async (client) => {
            await client.query(
                `UPDATE orders SET discount_amount = $1, discount_label = $2, discount_percent = $3,
                                   total_amount = $4, updated_at = NOW() WHERE id = $5`,
                [baru, labelBaru, pctTunggal, totalBaru, order.id]);
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by)
                 VALUES ($1,'edit',NULL,$2,$3)`, [order.id, catatan, actor]);
        });

        // Hal yang perlu DIBACA admin, bukan penghalang.
        const notes = [];
        if (order.payment_status === 'paid')
            notes.push('Pesanan ini sudah dibayar — pastikan uang yang benar-benar diterima cocok dengan total barunya.');
        if (Number(order.dp_amount || 0) > totalBaru)
            notes.push(`DP yang sudah dibayar (${order.dp_amount}) kini melebihi total order (${totalBaru}).`);

        res.json({
            message: 'Potongan pesanan diperbarui',
            discount_amount: baru, discount_label: labelBaru, total_amount: totalBaru,
            notes,
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/orders/:id/items/:itemId — ganti produk / warna / variant / size SEBELUM dibayar.
// Body: { product_id?, color?, variant_type?, size? }. Field yang tidak dikirim = tidak diubah.
// Tujuan: salah input tidak lagi harus dibatalkan lalu dibuat ulang dari nol (request James).
//
// Kenapa dibatasi "belum dibayar": stok baru dipotong di confirm-payment, jadi di sini tidak
// ada stok yang perlu dipindah, dan invoice belum jadi acuan pembayaran customer — harga
// boleh berubah tanpa merusak rekonsiliasi. Sesudah dibayar, satu-satunya perubahan yang
// aman adalah size (endpoint /size di atas, yang memindahkan stok); ganti produk/variant
// mengubah nilai tagihan → itu urusan Tukar Size / Refund, bukan edit diam-diam.
app.put('/api/orders/:id/items/:itemId', requireMenu('orders','edit'), upload.none(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (['packed','shipped','done','cancelled'].includes(order.order_status))
            return res.status(400).json({ error: 'Pesanan sudah dikemas/dikirim/selesai/batal — item tidak bisa diubah lagi.' });
        if (order.payment_status === 'paid')
            return res.status(400).json({ error: 'Pesanan sudah dibayar — yang bisa diubah tinggal size (tombol ubah size). Selebihnya pakai Tukar Size / Refund.' });
        // Temporary Order: stok sudah keluar sejak barang dikirim (movement 'test_out'),
        // jadi ganti varian di sini bikin stok tidak balik ke varian yang benar.
        if (order.order_source === 'test_size')
            return res.status(400).json({ error: 'Temporary Order punya alur sendiri (stok sudah keluar saat barang dikirim) — item tidak bisa diedit di sini.' });

        const item = await dbGet('SELECT * FROM order_items WHERE id = $1 AND order_id = $2', [req.params.itemId, order.id]);
        if (!item) return res.status(404).json({ error: 'Item tidak ditemukan di pesanan ini' });
        // Item custom = di luar katalog (harga manual, tanpa baris inventory). Menukarnya
        // jadi item katalog berarti mengubah jenis barisnya, bukan sekadar edit varian.
        if (item.is_custom_size || item.is_custom_product)
            return res.status(400).json({ error: 'Item custom (di luar katalog) tidak bisa diganti lewat edit ini. Batalkan & buat ulang pesanannya bila perlu.' });

        const oldProduct = await dbGet('SELECT * FROM products WHERE id = $1', [item.product_id]);
        if (!oldProduct) return res.status(400).json({ error: 'Produk lama tidak ada di katalog — item ini tidak bisa diedit otomatis.' });

        const bodyStr = (k) => (req.body[k] === undefined || req.body[k] === null || String(req.body[k]).trim() === '') ? null : String(req.body[k]).trim();
        const toProductId = bodyStr('product_id') ? parseInt(bodyStr('product_id'), 10) : item.product_id;
        const toColor   = bodyStr('color')        || String(item.color || '').trim();
        const toVariant = bodyStr('variant_type') || String(item.variant_type || 'null').trim();
        const toSize    = bodyStr('size')         || String(item.size || '').trim();
        const oldQty    = Number(item.quantity || 1);
        const toQty     = bodyStr('quantity') !== null ? parseInt(bodyStr('quantity'), 10) : oldQty;
        if (!Number.isInteger(toProductId) || !toColor || !toSize)
            return res.status(400).json({ error: 'Produk, warna, dan ukuran wajib diisi' });
        if (!Number.isInteger(toQty) || toQty < 1 || toQty > 999)
            return res.status(400).json({ error: 'Jumlah (qty) harus angka 1 sampai 999' });

        // Harga khusus (admin-only, aturan sama dengan Kasir & Tambah Item):
        // menimpa harga katalog untuk kesepakatan tertentu; bordir tetap ditambahkan
        // di atasnya. Kosong = pakai harga katalog. Staf non-admin DITOLAK tegas,
        // bukan diabaikan diam-diam, supaya tidak mengira harganya sudah tersimpan.
        // Jadikan Free / batal Free (admin-only, sama seperti is_bonus di Kasir):
        // baris bonus = produk + bordir Rp 0, stok TETAP dipotong saat konfirmasi.
        // Tidak dikirim = status bonus baris tidak berubah.
        const rawBonus = bodyStr('is_bonus');
        let newIsBonus = !!item.is_bonus;
        if (rawBonus !== null) {
            const mau = rawBonus === 'true' || rawBonus === '1';
            if (mau !== !!item.is_bonus && req.user?.role !== 'admin')
                return res.status(403).json({ error: 'Menjadikan item free hanya bisa dilakukan admin.' });
            newIsBonus = mau;
        }
        const rawKhusus = bodyStr('custom_price');
        let hargaKhusus = null;
        if (rawKhusus !== null) {
            if (req.user?.role !== 'admin')
                return res.status(403).json({ error: 'Harga khusus hanya bisa diisi admin.' });
            if (newIsBonus)
                return res.status(400).json({ error: 'Item free selalu Rp 0, harga khusus tidak berlaku.' });
            const n = Number(rawKhusus);
            if (!Number.isInteger(n) || n <= 0 || n > 100000000)
                return res.status(400).json({ error: 'Harga khusus harus angka bulat lebih dari 0.' });
            hargaKhusus = n;
        }

        const product = toProductId === item.product_id
            ? oldProduct
            : await dbGet('SELECT * FROM products WHERE id = $1 AND is_active = TRUE', [toProductId]);
        if (!product) return res.status(400).json({ error: 'Produk baru tidak ditemukan atau sudah dihapus dari katalog' });
        const variantSama = toProductId === item.product_id
            && toColor === String(item.color || '').trim()
            && toVariant === String(item.variant_type || 'null').trim()
            && toSize === String(item.size || '').trim()
            && toQty === oldQty;
        // Barang diambil dulu (orders.picked_up_at): stoknya SUDAH dipotong saat
        // diserahkan, walau pesanan belum dibayar. Asumsi di bawah ("belum bayar =
        // stok belum dipotong") tidak berlaku. Kasus WS-WA-20261026-5188 (5 Des):
        // ganti harga saja → stok varian tinggal 0 → baris keliru ditandai PO, dan
        // PO lunas akan dipenuhi lagi dari stok berikutnya (barang terpotong dua kali).
        // Harga / Free boleh diubah; barang & jumlahnya tidak, karena barangnya
        // sudah di tangan pembeli.
        const sudahDiserahkan = !!order.picked_up_at;
        if (sudahDiserahkan && !variantSama)
            return res.status(400).json({ error: 'Barang pesanan ini sudah diserahkan ke pembeli (stok sudah dipotong). Yang bisa diubah hanya harga atau Free. Untuk ganti barang/jumlah, batalkan lalu buat ulang pesanannya.' });

        // Bordir cuma bisa di kategori BORDIR_CATS (aturan yang sama dipakai Kasir).
        // Kalau baris ini punya bordir lalu dipindah ke celana/aksesoris, harga
        // bordirnya akan tetap ditagih untuk barang yang tidak mungkin dibordir.
        // CATATAN: pindah antar kategori yang bidang bordirnya beda (Atasan ⇄ Cap)
        // TIDAK mengoreksi posisi tersimpan — 'kanan' akan ikut ke cap dan harus
        // dibetulkan admin lewat Edit Bordir.
        if ((item.bordir_nama || item.bordir_logo) && !BORDIR_CATS.includes(product.category))
            return res.status(400).json({ error: `Item ini punya bordir, sedangkan ${product.name} kategorinya ${product.category} — bordir hanya untuk Atasan, Gown & Cap. Hapus bordirnya dulu, atau pilih produk yang bisa dibordir.` });

        // Kombinasi WAJIB punya baris inventory — itu definisi "varian katalog". Di luar itu
        // namanya custom, dan custom punya alurnya sendiri (harga manual, fulfill manual).
        const invRow = await dbGet(
            'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4',
            [product.id, toSize, toColor, toVariant]
        );
        if (!invRow)
            return res.status(400).json({ error: `Kombinasi ${product.name} / ${toColor} / ${toVariant} / ${toSize} tidak ada di katalog.` });

        // ── Harga: mirror resolusi di POST /api/orders ────────────────────────────
        // price_by_type[variant] ?? price, lalu + harga bordir per pcs (harga item di DB
        // memang sudah termasuk bordir). Item bonus tetap Rp 0 apa pun produknya.
        // Harga katalog SUDAH termasuk diskon produk (per warna & variant).
        // Tanpa ini, mengedit varian sebuah baris diam-diam mengembalikan harganya
        // ke harga penuh walau produknya sedang didiskon.
        const catalogPrice = (await hargaKatalogAktif(product, toVariant, toColor)).harga;
        const namaPrice = item.bordir_nama ? Number(item.bordir_nama_price ?? 20000) : 0;
        const logoPrice = item.bordir_logo ? Number(item.bordir_logo_price ?? 30000) : 0;
        const newPrice = newIsBonus ? 0 : ((hargaKhusus !== null ? hargaKhusus : catalogPrice) + namaPrice + logoPrice);
        // Varian sama TAPI harga beda tetap dianggap perubahan: itulah cara
        // membetulkan harga lama (harga katalog sudah berubah sejak pesanan dibuat)
        // atau memasang/mencabut harga khusus tanpa mengganti barangnya.
        if (variantSama && newPrice === Number(item.price || 0) && newIsBonus === !!item.is_bonus)
            return res.status(400).json({ error: 'Tidak ada yang berubah' });

        // ── COGS snapshot ikut pindah ke produk baru ──────────────────────────────
        // Kalau tidak, laporan margin memakai cost produk LAMA untuk barang yang dijual.
        // Resolusi sama dengan saat order dibuat: override warna > per variant > default.
        const cogsByType  = safeJSON(product.cogs_by_type, null);
        const cogsByColor = safeJSON(product.cogs_by_color, null);
        const colorOv = cogsByColor ? cogsByColor[toColor] : null;
        const unitCogs = (colorOv && toVariant && colorOv[toVariant] != null) ? Number(colorOv[toVariant])
            : (cogsByType && toVariant && cogsByType[toVariant] != null) ? Number(cogsByType[toVariant])
            : Number(product.cogs_default || 0);
        const totalCogs = (unitCogs + Number(item.bordir_nama_cogs || 0) + Number(item.bordir_logo_cogs || 0)) * toQty;

        // ── Status Pre-Order dihitung ulang ───────────────────────────────────────
        // Stok belum dipotong (order belum bayar), jadi stok sekarang = stok tersedia.
        // Varian baru stoknya kurang → baris jadi PO; kalau cukup, PO dilepas. Tanpa ini,
        // confirm-payment nanti bisa gagal 409 "stok tidak cukup".
        const stockNow = parseInt(invRow.stock) || 0;
        // Sudah diserahkan: status PO-nya dipertahankan apa adanya (stok sudah
        // dipotong untuk baris ini; stok sekarang bukan lagi ukurannya).
        const newIsPO = sudahDiserahkan ? !!item.is_po : stockNow < toQty;

        // ── Label bordir ikut ganti ───────────────────────────────────────────────
        // `item_label` (format "Produk (warna, size)") adalah satu-satunya jembatan antara
        // entry bordir dan barisnya di invoice/Format Order. Kalau tidak ikut diubah,
        // bordirnya jadi yatim dan tidak muncul benar di invoice.
        const labelOf = (name, color, size) => `${name} (${color}, ${size})`;
        const oldLabel = labelOf(oldProduct.name, item.color, item.size);
        const newLabel = labelOf(product.name, toColor, toSize);
        let embArr = safeJSON(order.embroidery_details, []);
        if (!Array.isArray(embArr)) embArr = [];
        const myEntries = embArr.filter(e => String(e.item_label || '') === oldLabel);
        let embChanged = false;
        // Entry bordir perlu diperbarui bukan cuma saat labelnya berubah: `item_label`
        // tidak memuat variant, padahal entry menyimpan `variant_type` sendiri dan
        // invoice memakainya untuk memberitahu produksi potong mana yang dibordir.
        // Ganti variant saja (pendek -> panjang) karena itu tetap wajib menulis ulang.
        const labelChanged   = oldLabel !== newLabel;
        const variantChanged = toVariant !== String(item.variant_type || 'null').trim();
        // Tiap pcs bisa punya nama bordir sendiri, jadi jumlah entry terikat ke qty.
        // Menurunkan qty di bawah jumlah entry akan menyisakan entry yatim di invoice
        // (bordir untuk potong yang sudah tidak ada).
        const namaCount = myEntries.filter(e => e.type === 'nama').length;
        const logoCount = myEntries.filter(e => e.type === 'logo').length;
        const embSlots  = Math.max(namaCount, logoCount);
        if (embSlots > 0 && toQty < embSlots)
            return res.status(400).json({ error: `Item ini punya ${embSlots} entry bordir (${namaCount} nama, ${logoCount} logo) — qty tidak boleh kurang dari itu. Rapikan bordirnya dulu lewat tombol edit bordir.` });
        if (myEntries.length > 0 && (labelChanged || variantChanged)) {
            // Label BUKAN identitas unik: dua baris beda variant bisa punya nama+warna+size
            // yang sama. Kalau kembar, mustahil tahu entry bordir mana milik baris ini —
            // lebih baik menolak daripada merusak bordir baris lain.
            const siblings = await dbAll(
                `SELECT oi.id, COALESCE(p.name, oi.custom_product_name) AS product_name, oi.color, oi.size
                   FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
                  WHERE oi.order_id = $1 AND oi.id <> $2`,
                [order.id, item.id]
            );
            if (siblings.some(s => labelOf(s.product_name, s.color, s.size) === oldLabel))
                return res.status(409).json({ error: 'Ada item lain di pesanan ini dengan nama + warna + size persis sama dan sama-sama punya bordir — sistem tidak bisa memastikan entry bordir mana milik item ini. Rapikan bordirnya dulu, atau batalkan & buat ulang pesanan.' });

            embArr = embArr.map(e => {
                if (String(e.item_label || '') !== oldLabel) return e;
                embChanged = true;
                const n = { ...e, item_label: newLabel };
                if (toVariant && toVariant !== 'null') n.variant_type = toVariant; else delete n.variant_type;
                return n;
            });
        }

        // ── Total pesanan dihitung ulang ──────────────────────────────────────────
        const allItems = await dbAll('SELECT id, price, quantity FROM order_items WHERE order_id = $1', [order.id]);
        const sumWith = (overrideId, overridePrice, overrideQty) => allItems.reduce((s, r) =>
            s + (r.id === overrideId ? overridePrice : Number(r.price || 0))
              * (r.id === overrideId ? overrideQty  : Number(r.quantity || 0)), 0);
        const oldProductTotal = sumWith(null, 0, 0);
        const newProductTotal = sumWith(item.id, newPrice, toQty);

        // Diskon: kalau nominalnya memang hasil persen murni, ikut dihitung ulang. Diskon
        // nominal khusus (mis. varian "produk saja / tanpa bordir" yang dihitung di Kasir)
        // DIPERTAHANKAN apa adanya — menghitung ulang dari persen akan mengubah kesepakatan
        // dengan customer. Selalu di-clamp supaya tidak melebihi subtotal baru.
        const pct = Number(order.discount_percent || 0);
        const oldDisc = Number(order.discount_amount || 0);
        const wasPlainPct = pct > 0 && oldDisc === Math.round(oldProductTotal * pct / 100);
        const newDisc = Math.max(0, Math.min(
            wasPlainPct ? Math.round(newProductTotal * pct / 100) : oldDisc,
            newProductTotal
        ));
        const newTotal = newProductTotal - newDisc + Number(order.shipping_cost || 0);
        const oldTotal = oldProductTotal - Math.max(0, Math.min(oldDisc, oldProductTotal)) + Number(order.shipping_cost || 0);

        const changes = [];
        if (toProductId !== item.product_id) changes.push(`produk ${oldProduct.name} → ${product.name}`);
        if (toColor !== String(item.color || '').trim()) changes.push(`warna ${item.color} → ${toColor}`);
        if (toVariant !== String(item.variant_type || 'null').trim()) changes.push(`variant ${item.variant_type} → ${toVariant}`);
        if (toSize !== String(item.size || '').trim()) changes.push(`size ${item.size} → ${toSize}`);
        if (toQty !== oldQty) changes.push(`qty ${oldQty} → ${toQty}`);
        if (newIsBonus !== !!item.is_bonus) changes.push(newIsBonus ? 'dijadikan FREE' : 'batal free');
        if (newPrice !== Number(item.price || 0))
            changes.push(`harga Rp ${Number(item.price || 0)} → Rp ${newPrice}${hargaKhusus !== null ? ' (harga khusus)' : ''}`);

        await withTransaction(async (client) => {
            await client.query(
                `UPDATE order_items
                    SET product_id = $1, color = $2, variant_type = $3, size = $4,
                        quantity = $5, price = $6, unit_cogs = $7, total_cogs = $8,
                        is_po = $9, po_fulfilled = CASE WHEN $9 THEN po_fulfilled ELSE FALSE END,
                        is_bonus = $11
                  WHERE id = $10`,
                [product.id, toColor, toVariant, toSize, toQty, newPrice, unitCogs, totalCogs, newIsPO, item.id, newIsBonus]
            );
            if (embChanged) {
                await client.query(
                    `UPDATE orders SET total_amount = $1, discount_amount = $2, embroidery_details = $3, updated_at = NOW() WHERE id = $4`,
                    [newTotal, newDisc, JSON.stringify(embArr), order.id]
                );
            } else {
                await client.query(
                    `UPDATE orders SET total_amount = $1, discount_amount = $2, updated_at = NOW() WHERE id = $3`,
                    [newTotal, newDisc, order.id]
                );
            }
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'edit',NULL,$2,$3)`,
                [order.id, `Edit item: ${changes.join(', ')} · total Rp ${oldTotal} → Rp ${newTotal}`, req.user.username]
            );
            // Tahanan stok harus ikut pindah ke varian/jumlah yang baru — kalau
            // tidak, varian lama tetap terkunci dan varian baru tidak terlindungi.
            // Disusun ulang dari isi pesanan terkini, tapi JAM KEDALUWARSANYA
            // dipertahankan: mengedit item bukan alasan memperpanjang tahanan.
            const expLama = await client.query(
                `SELECT MIN(expires_at) AS exp FROM stock_holds WHERE order_id = $1 AND released_at IS NULL`,
                [order.id]);
            // Baris Pre-Order yang stoknya ADA SEBAGIAN dibelah di sini, sebelum
            // tahanan disusun ulang, supaya bagian yang stoknya ada ikut terkunci.
            // Tanpa ini, mengganti produk dari detail pesanan menandai seluruh
            // baris jadi Pre-Order dan konfirmasi bayar tidak memotong apa pun.
            // Barang sudah diserahkan: tidak ada tahanan (stok sudah dipotong);
            // memasangnya akan mengunci stok untuk barang yang sudah tidak di rak.
            if (!sudahDiserahkan) {
                await pecahPoSebagianTersimpan(client, order.id);
                await lepasTahanan(client, order.id, 'item diubah');
                const isiBaru = await client.query('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
                await pasangTahanan(client, order.id, isiBaru.rows, order.order_source,
                    expLama.rows[0] && expLama.rows[0].exp ? new Date(expLama.rows[0].exp) : null);
            }
        });

        res.json({
            message: `Item diperbarui (${changes.join(', ')})`,
            unit_price: newPrice,
            order_total: newTotal,
            discount_amount: newDisc,
            is_po: newIsPO,
            po_note: newIsPO
                ? `Stok ${product.name} ${toColor} ${toSize} tinggal ${stockNow} (butuh ${toQty}) — baris ini otomatis ditandai Pre-Order.`
                : null,
            // Ongkir SENGAJA tidak dihitung ulang: nominalnya sudah dikutip ke customer
            // (dan untuk order website dihitung dari berat saat checkout). Kalau qty
            // berubah banyak, admin yang memutuskan lewat Edit Pesanan.
            shipping_note: toQty !== oldQty
                ? `Qty berubah ${oldQty} → ${toQty}. Ongkir Rp ${Number(order.shipping_cost || 0).toLocaleString('id-ID')} TIDAK ikut dihitung ulang — cek lewat Edit Pesanan kalau beratnya jadi beda.`
                : null,
            // Bordir tidak digandakan/dipotong otomatis: isinya (nama siapa) hanya admin
            // yang tahu. Kalau jumlahnya tidak lagi sepadan dengan qty, ingatkan.
            bordir_note: (embSlots > 0 && toQty !== embSlots)
                ? `Item ini punya ${embSlots} entry bordir untuk ${toQty} pcs — cek lagi di bagian bordir kalau tidak sesuai.`
                : null
        });
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message }); }
});

// DELETE /api/orders/:id/items/:itemId — HAPUS satu baris dari pesanan.
//
// Latar (James, 1 Des 2026, order Fara Affan): client membatalkan satu baju
// dari pesanannya. Sebelumnya satu-satunya jalan adalah membatalkan seluruh
// pesanan dan membuat ulang, ikut menghapus riwayat & pesan WA yang sudah dikirim.
//
// HANYA untuk pesanan yang BELUM dibayar (aturan sama dengan Ubah/Tambah Item):
// stok belum dipotong, jadi menghapus baris cukup melepas tahanannya. Sesudah
// dibayar, mengurangi barang = refund, yang punya alurnya sendiri.
// Baris terakhir TIDAK bisa dihapus: pesanan tanpa isi = batalkan pesanan.
app.delete('/api/orders/:id/items/:itemId', requireMenu('orders', 'edit'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (['packed', 'shipped', 'done', 'cancelled'].includes(order.order_status))
            return res.status(400).json({ error: 'Pesanan sudah dikemas/dikirim/selesai/batal, item tidak bisa dihapus lagi.' });
        if (order.payment_status === 'paid')
            return res.status(400).json({ error: 'Pesanan sudah dibayar. Mengurangi barang sesudah bayar = refund, pakai menu Refund.' });
        if (order.order_source === 'test_size')
            return res.status(400).json({ error: 'Temporary Order punya alur sendiri (stok sudah keluar saat barang dikirim), item tidak bisa dihapus di sini.' });
        // Barang diambil dulu: barangnya sudah di tangan pembeli dan stoknya sudah
        // dipotong. Menghapus barisnya akan menghilangkan tagihan untuk barang yang
        // sudah keluar tanpa mengembalikan stoknya.
        if (order.picked_up_at)
            return res.status(400).json({ error: 'Barang pesanan ini sudah diserahkan ke pembeli (stok sudah dipotong), item tidak bisa dihapus. Kalau barangnya dikembalikan, batalkan pesanan supaya stoknya kembali.' });

        const item = await dbGet(
            `SELECT oi.*, COALESCE(p.name, oi.custom_product_name) AS product_name
               FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
              WHERE oi.id = $1 AND oi.order_id = $2`, [req.params.itemId, order.id]);
        if (!item) return res.status(404).json({ error: 'Item tidak ditemukan di pesanan ini' });

        const allItems = await dbAll(
            `SELECT oi.id, oi.price, oi.quantity, oi.color, oi.size, oi.bordir_nama, oi.bordir_logo,
                    COALESCE(p.name, oi.custom_product_name) AS product_name
               FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
              WHERE oi.order_id = $1`, [order.id]);
        if (allItems.length <= 1)
            return res.status(400).json({ error: 'Ini satu-satunya item di pesanan. Kalau memang tidak jadi, batalkan pesanannya.' });

        // ── Bordir milik baris ini ikut dibuang ───────────────────────────────
        // Entry bordir terikat ke baris lewat `item_label`. Kalau tidak ikut
        // dibuang, invoice & Format Order tetap menyuruh produksi membordir
        // baju yang sudah tidak dipesan.
        const labelOf = (name, color, size) => `${name} (${color}, ${size})`;
        const myLabel = labelOf(item.product_name, item.color, item.size);
        let embArr = safeJSON(order.embroidery_details, []);
        if (!Array.isArray(embArr)) embArr = [];
        const myEntries = embArr.filter(e => String(e.item_label || '') === myLabel);
        if (myEntries.length > 0
            && allItems.some(r => r.id !== item.id && labelOf(r.product_name, r.color, r.size) === myLabel))
            return res.status(409).json({ error: 'Ada item lain dengan nama + warna + size persis sama, sistem tidak bisa memastikan bordir mana milik item ini. Rapikan bordirnya dulu lewat tombol edit bordir.' });
        const embBaru = embArr.filter(e => String(e.item_label || '') !== myLabel);
        // Penanda bordir pesanan ikut sisa barisnya (pola sama dengan Split Order):
        // kalau baris berbordir terakhir dihapus, gerbang review bordir tidak boleh
        // terus menahan pesanan yang sudah tidak punya bordir.
        const sisaBaris = allItems.filter(r => r.id !== item.id);
        const sisaNama = sisaBaris.some(r => r.bordir_nama);
        const sisaLogo = sisaBaris.some(r => r.bordir_logo);

        // ── Total dihitung ulang (aturan diskon sama dengan Ubah Item) ─────────
        const oldProductTotal = allItems.reduce((s, r) => s + Number(r.price || 0) * Number(r.quantity || 0), 0);
        const newProductTotal = allItems.reduce((s, r) => r.id === item.id ? s
            : s + Number(r.price || 0) * Number(r.quantity || 0), 0);
        const pct = Number(order.discount_percent || 0);
        const oldDisc = Number(order.discount_amount || 0);
        const wasPlainPct = pct > 0 && oldDisc === Math.round(oldProductTotal * pct / 100);
        const newDisc = Math.max(0, Math.min(
            wasPlainPct ? Math.round(newProductTotal * pct / 100) : oldDisc, newProductTotal));
        const ship = Number(order.shipping_cost || 0);
        const oldTotal = oldProductTotal - Math.max(0, Math.min(oldDisc, oldProductTotal)) + ship;
        const newTotal = newProductTotal - newDisc + ship;
        // DP yang sudah diterima tidak boleh melebihi tagihan: sisanya jadi utang
        // toko ke customer, dan itu harus diputuskan admin, bukan terjadi diam-diam.
        const dp = Number(order.dp_amount || 0);
        if (dp > 0 && dp > newTotal)
            return res.status(400).json({ error: `DP yang sudah dibayar (Rp ${dp.toLocaleString('id-ID')}) akan melebihi total baru (Rp ${newTotal.toLocaleString('id-ID')}). Sesuaikan DP dulu.` });

        const desk = `${item.product_name} ${item.color}${item.variant_type && item.variant_type !== 'null' ? ' ' + item.variant_type : ''} ${item.size} x${item.quantity}`;
        await withTransaction(async (client) => {
            const expLama = await client.query(
                `SELECT MIN(expires_at) AS exp FROM stock_holds WHERE order_id = $1 AND released_at IS NULL`,
                [order.id]);
            await client.query('DELETE FROM order_items WHERE id = $1 AND order_id = $2', [item.id, order.id]);
            await client.query(
                `UPDATE orders SET total_amount = $1, discount_amount = $2, embroidery_details = $3,
                                   has_bordir_nama = $4, has_bordir_logo = $5,
                                   bordir_status = CASE WHEN ($4 OR $5) THEN bordir_status ELSE NULL END,
                                   updated_at = NOW() WHERE id = $6`,
                [newTotal, newDisc, embBaru.length ? JSON.stringify(embBaru) : null, sisaNama, sisaLogo, order.id]);
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'edit',NULL,$2,$3)`,
                [order.id, `Hapus item: ${desk}${myEntries.length ? ` (+ ${myEntries.length} entry bordir)` : ''} · total Rp ${oldTotal} → Rp ${newTotal}`, req.user.username]);
            // Tahanan stok disusun ulang dari sisa isi pesanan; jam kedaluwarsa
            // dipertahankan (menghapus item bukan alasan memperpanjang tahanan).
            await lepasTahanan(client, order.id, 'item dihapus');
            const sisa = await client.query('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
            await pasangTahanan(client, order.id, sisa.rows, order.order_source,
                expLama.rows[0] && expLama.rows[0].exp ? new Date(expLama.rows[0].exp) : null);
        });

        res.json({
            message: `Item dihapus: ${desk}`,
            order_total: newTotal,
            discount_amount: newDisc,
            bordir_removed: myEntries.length,
            shipping_note: `Ongkir Rp ${ship.toLocaleString('id-ID')} TIDAK ikut dihitung ulang. Cek lewat Edit Pesanan kalau beratnya jadi beda.`,
        });
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message }); }
});

// POST /api/orders/:id/items — TAMBAH baris produk katalog ke pesanan yang sudah ada.
//
// Latar (James, 13 Okt 2026, order WS-WA-20261013-9982): pesanan sudah dibuat,
// lalu client menambah baju dengan bordir nama dokter lain. Sebelumnya satu-
// satunya jalan adalah membatalkan pesanan dan membuat ulang dari nol — ikut
// menghapus riwayat, nomor kwitansi, dan pesan WA yang sudah dikirim.
//
// Body JSON: { product_id, color, variant_type, size, quantity,
//              bordir_nama?, nama_text?, nama_text2?, nama_color?, nama_pos?,
//              nama_underline?, nama_price?,
//              bordir_logo?, logo_color?, logo_pos?, logo_price?, logo_data? }
//
// HANYA untuk pesanan yang BELUM dibayar. Sesudah dibayar, menambah barang berarti
// memotong stok saat itu juga DAN menagih selisih uang — dua hal yang punya alurnya
// sendiri (lihat add-bordir untuk pola selisih uang). Menambahkannya di sini tanpa
// itu akan membuat stok dan tagihan tidak sinkron secara diam-diam.
//
// Harga, COGS, dan status Pre-Order memakai resolusi yang SAMA PERSIS dengan
// PUT /api/orders/:id/items/:itemId — kalau salah satu diubah, ubah keduanya.
app.post('/api/orders/:id/items', requireMenu('orders', 'edit'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (['packed', 'shipped', 'done', 'cancelled'].includes(order.order_status))
            return res.status(400).json({ error: 'Pesanan sudah dikemas/dikirim/selesai/batal — item tidak bisa ditambah lagi.' });
        if (order.payment_status === 'paid')
            return res.status(400).json({ error: 'Pesanan sudah dibayar — menambah barang berarti memotong stok dan menagih selisih. Buat pesanan baru untuk tambahannya.' });
        if (order.order_source === 'test_size')
            return res.status(400).json({ error: 'Temporary Order punya alur sendiri — item tidak bisa ditambah di sini.' });
        // Barang diambil dulu: konfirmasi bayar pesanan ini SENGAJA tidak memotong
        // stok (sudah dipotong saat diserahkan), jadi barang tambahan tidak akan
        // pernah terpotong dari stok.
        if (order.picked_up_at)
            return res.status(400).json({ error: 'Pesanan ini "barang diambil dulu" (stok sudah dipotong saat diserahkan). Barang tambahan tidak akan terpotong dari stok kalau ditambah di sini. Buat pesanan baru untuk tambahannya.' });

        const toProductId = parseInt(req.body.product_id, 10);
        const toColor   = String(req.body.color || '').trim();
        const toVariant = String(req.body.variant_type || 'null').trim() || 'null';
        const toSize    = String(req.body.size || '').trim();
        const toQty     = parseInt(req.body.quantity, 10);
        if (!Number.isInteger(toProductId) || !toColor || !toSize)
            return res.status(400).json({ error: 'Produk, warna, dan ukuran wajib diisi' });
        if (!Number.isInteger(toQty) || toQty < 1 || toQty > 999)
            return res.status(400).json({ error: 'Jumlah (qty) harus angka 1 sampai 999' });

        const product = await dbGet('SELECT * FROM products WHERE id = $1 AND is_active = TRUE', [toProductId]);
        if (!product) return res.status(400).json({ error: 'Produk tidak ditemukan atau sudah dihapus dari katalog' });

        const invRow = await dbGet(
            'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4',
            [product.id, toSize, toColor, toVariant]);
        if (!invRow)
            return res.status(400).json({ error: `Kombinasi ${product.name} / ${toColor} / ${toVariant} / ${toSize} tidak ada di katalog.` });

        // ── Bordir ────────────────────────────────────────────────────────────
        const wantNama = req.body.bordir_nama === true || req.body.bordir_nama === 'true';
        const wantLogo = req.body.bordir_logo === true || req.body.bordir_logo === 'true';
        if ((wantNama || wantLogo) && !BORDIR_CATS.includes(product.category))
            return res.status(400).json({ error: `${product.name} kategorinya ${product.category} — bordir hanya untuk Atasan, Gown, Set & Cap.` });
        let namaPrice = 0, logoPrice = 0;
        if (wantNama) {
            if (!String(req.body.nama_text || '').trim())
                return res.status(400).json({ error: 'Isi teks nama bordirnya' });
            namaPrice = parseInt(req.body.nama_price, 10);
            if (!Number.isInteger(namaPrice) || namaPrice < 0) namaPrice = 20000;
        }
        if (wantLogo) {
            logoPrice = parseInt(req.body.logo_price, 10);
            if (!Number.isInteger(logoPrice) || logoPrice < 0) logoPrice = 30000;
        }
        const namaPos = VALID_BORDIR_POS.has(String(req.body.nama_pos || '').trim().toLowerCase())
            ? String(req.body.nama_pos).trim().toLowerCase() : bordirPosDefault(product.category, 'nama');
        const logoPos = VALID_BORDIR_POS.has(String(req.body.logo_pos || '').trim().toLowerCase())
            ? String(req.body.logo_pos).trim().toLowerCase() : bordirPosDefault(product.category, 'logo');
        if (wantNama && wantLogo && namaPos === logoPos)
            return res.status(400).json({ error: 'Posisi nama & logo tidak boleh sama' });

        // `item_label` adalah SATU-SATUNYA jembatan antara entry bordir dan barisnya
        // di invoice. Kalau di pesanan ini sudah ada baris dengan nama+warna+size
        // persis sama DAN punya bordir, labelnya kembar dan mustahil tahu entry mana
        // milik baris yang mana — tolak daripada merusak bordir baris lain.
        const labelOf = (name, color, size) => `${name} (${color}, ${size})`;
        const label = labelOf(product.name, toColor, toSize);
        let embArr = safeJSON(order.embroidery_details, []);
        if (!Array.isArray(embArr)) embArr = [];
        if (wantNama || wantLogo) {
            const kembar = await dbGet(
                `SELECT oi.id FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id
                  WHERE oi.order_id = $1 AND COALESCE(p.name, oi.custom_product_name) = $2
                    AND oi.color = $3 AND oi.size = $4 AND (oi.bordir_nama OR oi.bordir_logo)`,
                [order.id, product.name, toColor, toSize]);
            if (kembar) return res.status(409).json({
                error: `Pesanan ini sudah punya ${product.name} ${toColor} ${toSize} yang berbordir. Menambah satu lagi dengan nama+warna+size persis sama membuat entry bordirnya tidak bisa dibedakan di invoice — pakai ukuran/warna lain, atau buat pesanan terpisah.` });
        }

        // ── Harga & COGS: resolusi sama dengan PUT .../items/:itemId ───────────
        // Harga katalog SUDAH termasuk diskon produk (per warna & variant) —
        // lewat hargaKatalogAktif, satu-satunya tempat aturannya ditulis.
        const hargaKatalog = await hargaKatalogAktif(product, toVariant, toColor);
        const catalogPrice = hargaKatalog.harga;
        // Harga khusus (admin-only, aturan sama dengan baris katalog di Kasir):
        // menimpa harga katalog untuk kesepakatan tertentu. Bordir TETAP ditambahkan
        // di atasnya — harga item di DB memang selalu sudah termasuk bordir.
        // Dibatasi admin, bukan sekadar punya izin edit pesanan: ini menurunkan
        // nilai tagihan dan tidak boleh bisa dilakukan staf gudang.
        const rawKhusus = parseInt(req.body.custom_price, 10);
        const hargaKhusus = (req.user?.role === 'admin' && Number.isInteger(rawKhusus) && rawKhusus > 0)
            ? rawKhusus : null;
        const unitPrice = (hargaKhusus !== null ? hargaKhusus : catalogPrice) + namaPrice + logoPrice;

        const cogsByType  = safeJSON(product.cogs_by_type, null);
        const cogsByColor = safeJSON(product.cogs_by_color, null);
        const colorOv = cogsByColor ? cogsByColor[toColor] : null;
        const unitCogs = (colorOv && toVariant !== 'null' && colorOv[toVariant] != null) ? Number(colorOv[toVariant])
            : (cogsByType && toVariant !== 'null' && cogsByType[toVariant] != null) ? Number(cogsByType[toVariant])
            : Number(product.cogs_default || 0);
        const cogsSettings = await getCogsSettings();
        const namaCogs = wantNama ? cogsSettings.bordirNama : 0;
        const logoCogs = wantLogo ? cogsSettings.bordirLogo : 0;
        const totalCogs = (unitCogs + namaCogs + logoCogs) * toQty;

        // ── Pre-Order ─────────────────────────────────────────────────────────
        // Dibandingkan dengan KETERSEDIAAN (stok fisik dikurangi yang ditahan pesanan
        // LAIN yang menunggu bayar), bukan stok mentah — itu angka yang sama dengan
        // yang dilihat admin di dropdown Kasir, dan yang menentukan apakah barangnya
        // benar-benar bisa dijanjikan.
        const stokFisik = parseInt(invRow.stock) || 0;
        const tahanLain = (await tahananVarian(
            [{ product_id: product.id, size: toSize, color: toColor, variant_type: toVariant }], order.id))
            .get(`${product.id}|${toSize}|${toColor}|${toVariant}`) || 0;
        const tersedia = Math.max(0, stokFisik - tahanLain);
        const isPO = tersedia < toQty;

        // ── Total pesanan ─────────────────────────────────────────────────────
        const allItems = await dbAll('SELECT price, quantity FROM order_items WHERE order_id = $1', [order.id]);
        const oldProductTotal = allItems.reduce((t, r) => t + Number(r.price || 0) * Number(r.quantity || 0), 0);
        const newProductTotal = oldProductTotal + unitPrice * toQty;
        // Diskon persen murni ikut dihitung ulang; diskon nominal/berantai DIPERTAHANKAN
        // apa adanya — menghitung ulang akan mengubah kesepakatan dengan customer.
        // Aturan yang sama persis dengan edit item.
        const pct = Number(order.discount_percent || 0);
        const oldDisc = Number(order.discount_amount || 0);
        const wasPlainPct = pct > 0 && oldDisc === Math.round(oldProductTotal * pct / 100);
        const newDisc = Math.max(0, Math.min(
            wasPlainPct ? Math.round(newProductTotal * pct / 100) : oldDisc, newProductTotal));
        const newTotal = newProductTotal - newDisc + Number(order.shipping_cost || 0);

        // ── Entry bordir ──────────────────────────────────────────────────────
        const newEntries = [];
        const itemVariant = toVariant !== 'null' ? toVariant : '';
        if (wantNama) {
            const entry = { type: 'nama', item_label: label, value: String(req.body.nama_text).trim(),
                            color: String(req.body.nama_color || '').trim(), position: namaPos };
            const t2 = String(req.body.nama_text2 || '').trim();
            if (t2) entry.value_line2 = t2;
            if (req.body.nama_underline === true || req.body.nama_underline === 'true') entry.value_underline = true;
            if (itemVariant) entry.variant_type = itemVariant;
            newEntries.push(entry);
        }
        if (wantLogo) {
            const logoData = typeof req.body.logo_data === 'string' && req.body.logo_data.startsWith('data:image/')
                ? req.body.logo_data : 'Logo dikirim via WA';
            const entry = { type: 'logo', item_label: label, value: logoData,
                            color: String(req.body.logo_color || '').trim(), position: logoPos };
            if (itemVariant) entry.variant_type = itemVariant;
            newEntries.push(entry);
        }
        const mergedEntries = newEntries.length
            ? [...embArr, ...(await externalizeEmbroideryLogos(newEntries))]
            : embArr;

        const actor = req.user?.username || 'admin';
        const catatan = `Tambah item: ${toQty}× ${product.name} ${toColor}`
            + (itemVariant ? ` ${itemVariant}` : '') + ` ${toSize}`
            + (wantNama ? ' + bordir nama' : '') + (wantLogo ? ' + bordir logo' : '')
            + ` · Rp ${unitPrice.toLocaleString('id-ID')}/pcs`
            // Harga khusus WAJIB tercatat di jejak audit: tanpa ini, harga yang
            // berbeda dari katalog tidak punya penjelasan sama sekali nanti.
            + (hargaKhusus !== null ? ` (harga khusus, katalog Rp ${catalogPrice.toLocaleString('id-ID')})` : '')
            + ` · total ${order.total_amount} -> ${newTotal}`;

        let newItemId = null;
        let dibelah = 0;
        await withTransaction(async (client) => {
            const ins = await client.query(
                `INSERT INTO order_items (order_id, product_id, size, color, variant_type, quantity, price,
                                          bordir_nama, bordir_logo, bordir_nama_price, bordir_logo_price,
                                          is_bonus, is_po, is_custom_size, is_custom_product,
                                          unit_cogs, bordir_nama_cogs, bordir_logo_cogs, total_cogs)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,FALSE,$12,FALSE,FALSE,$13,$14,$15,$16) RETURNING id`,
                [order.id, product.id, toSize, toColor, toVariant, toQty, unitPrice,
                 wantNama, wantLogo, wantNama ? namaPrice : null, wantLogo ? logoPrice : null,
                 isPO, unitCogs, namaCogs, logoCogs, totalCogs]);
            newItemId = ins.rows[0].id;

            // Bordir baru selalu mengembalikan review ke 'pending': istri perlu
            // memeriksa ejaan nama yang baru masuk sebelum ditandai selesai.
            const adaBordir = wantNama || wantLogo;
            await client.query(
                `UPDATE orders SET total_amount = $1, discount_amount = $2,
                                   embroidery_details = $3,
                                   has_bordir_nama = $4, has_bordir_logo = $5,
                                   bordir_status = CASE WHEN $6 THEN 'pending' ELSE bordir_status END,
                                   updated_at = NOW()
                  WHERE id = $7`,
                [newTotal, newDisc, JSON.stringify(mergedEntries),
                 order.has_bordir_nama || wantNama, order.has_bordir_logo || wantLogo,
                 adaBordir, order.id]);

            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by)
                 VALUES ($1,'edit',NULL,$2,$3)`, [order.id, catatan, actor]);

            // Baris Pre-Order yang stoknya ADA SEBAGIAN dibelah dulu, supaya bagian
            // yang stoknya ada ikut terkunci dan bukan menunggu stok penuh.
            dibelah = await pecahPoSebagianTersimpan(client, order.id);

            // Barang yang baru ditambahkan ikut DITAHAN selama pesanan menunggu
            // bayar — tanpa ini, barangnya masih terlihat bebas untuk pembeli lain.
            // Tahanan disusun ulang dari isi pesanan TERKINI (bukan cuma baris baru)
            // supaya baris hasil belahan ikut terhitung. Batas waktunya mengikuti
            // tahanan yang sudah ada; menambah item bukan alasan memperpanjang.
            const expLama = await client.query(
                `SELECT MIN(expires_at) AS exp FROM stock_holds WHERE order_id = $1 AND released_at IS NULL`,
                [order.id]);
            await lepasTahanan(client, order.id, 'item ditambah');
            const isiBaru = await client.query('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
            await pasangTahanan(client, order.id, isiBaru.rows, order.order_source,
                expLama.rows[0] && expLama.rows[0].exp ? new Date(expLama.rows[0].exp) : null);
        });

        res.json({
            message: `Item ditambahkan: ${toQty}× ${product.name} ${toColor} ${toSize}`,
            item_id: newItemId,
            unit_price: unitPrice,
            order_total: newTotal,
            discount_amount: newDisc,
            is_po: isPO,
            notes: [
                isPO ? (dibelah > 0
                    ? `Stok ${product.name} ${toColor} ${toSize} tersisa ${tersedia} (butuh ${toQty}) — ${tersedia} pcs dikunci sekarang, ${toQty - tersedia} pcs jadi Pre-Order.`
                    : `Stok ${product.name} ${toColor} ${toSize} tersisa ${tersedia} (butuh ${toQty}) — baris ini ditandai Pre-Order.`) : null,
                // Ongkir SENGAJA tidak dihitung ulang: nominalnya sudah dikutip ke
                // customer. Barang bertambah hampir selalu menambah berat.
                `Ongkir Rp ${Number(order.shipping_cost || 0).toLocaleString('id-ID')} TIDAK ikut dihitung ulang — cek lewat Edit Pesanan kalau beratnya jadi beda.`,
                (wantNama || wantLogo) ? 'Bordir baru masuk — status review bordir dikembalikan ke "pending".' : null,
            ].filter(Boolean),
        });
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message }); }
});

// PUT /api/orders/:id/embroidery/:index — edit SATU entry bordir (nama / logo)
// sebelum barang dikemas. Client sering ubah nama/gelar/logo. Body (nama):
// { value, value_line2, value_underline, color, position }. Logo: { color, position }
// + optional file 'logo_file' (ganti gambar). Karena isi bordir berubah → reset
// bordir_status ke 'pending' (perlu review ulang, keputusan James). Tidak sentuh stok.
app.put('/api/orders/:id/embroidery/:index', requireMenu('orders','edit'), upload.single('logo_file'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        // Gate: boleh edit selama BELUM dikemas (keputusan James). Sekali packed,
        // baju sudah dibordir & dibungkus → edit tak masuk akal.
        if (['packed','shipped','done','cancelled'].includes(order.order_status))
            return res.status(400).json({ error: 'Bordir tidak bisa diedit — pesanan sudah dikemas/dikirim/selesai/dibatalkan.' });

        let arr = [];
        try { arr = order.embroidery_details ? (typeof order.embroidery_details === 'string' ? JSON.parse(order.embroidery_details) : order.embroidery_details) : []; } catch (e) {}
        const idx = parseInt(req.params.index, 10);
        if (!Array.isArray(arr) || !Number.isInteger(idx) || idx < 0 || idx >= arr.length)
            return res.status(400).json({ error: 'Entry bordir tidak ditemukan' });

        const entry = { ...arr[idx] };
        const posIn = String(req.body.position || '').trim().toLowerCase();
        // Whitelist penuh — dulu cuma kanan/kiri, jadi posisi cap (depan/belakang)
        // diam-diam ditolak dan entry-nya balik ke nilai lama saat diedit.
        const validPos = VALID_BORDIR_POS.has(posIn) ? posIn : entry.position;

        if (entry.type === 'nama') {
            const val = String(req.body.value || '').trim();
            if (!val) return res.status(400).json({ error: 'Teks nama wajib diisi' });
            entry.value = val;
            const line2 = String(req.body.value_line2 || '').trim();
            if (line2) entry.value_line2 = line2; else delete entry.value_line2;      // anti-noise
            const underline = req.body.value_underline === 'true' || req.body.value_underline === true;
            if (underline) entry.value_underline = true; else delete entry.value_underline;
            entry.color = String(req.body.color || '').trim();
            entry.position = validPos;
        } else if (entry.type === 'logo') {
            entry.color = String(req.body.color || '').trim();
            entry.position = validPos;
            if (req.file) {
                // Ganti gambar: set base64 lalu externalize (upload ke Storage) di bawah.
                entry.value = `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;
            }
        } else {
            return res.status(400).json({ error: 'Tipe bordir tidak dikenal' });
        }

        arr[idx] = entry;
        const stored = await externalizeEmbroideryLogos(arr);   // upload logo base64 → URL

        await withTransaction(async (client) => {
            await client.query(
                `UPDATE orders SET embroidery_details = $1, updated_at = NOW() WHERE id = $2`,
                [JSON.stringify(stored), order.id]
            );
            // Isi bordir berubah → approval lama basi, reset ke 'pending' utk review ulang.
            if (order.bordir_status && order.bordir_status !== 'pending') {
                await client.query(`UPDATE orders SET bordir_status = 'pending' WHERE id = $1`, [order.id]);
            }
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1,'bordir',NULL,$2,$3)`,
                [order.id, `Edit bordir ${entry.type} (${entry.item_label || '-'})${order.bordir_status === 'approved' ? ' — approval di-reset ke pending' : ''}`, req.user.username]
            );
        });
        res.json({ message: `Bordir ${entry.type} diperbarui${order.bordir_status === 'approved' ? ' — perlu review ulang' : ''}` });
    } catch (err) { res.status(err.statusCode || 500).json({ error: err.message }); }
});

// PUT /api/orders/:id/items/:itemId/fulfill-po — mark a made-to-order line "ready".
// Used for CUSTOM size only: it's off-catalog (no inventory, no "receive" event), so the
// admin marks it ready manually once the garment is sewn. Catalog PO is NOT handled here —
// it's fulfilled automatically (FIFO) at stock receive; allowing a manual flip would skip
// the stock deduction and desync inventory. No stock mutation here (custom has none).
app.put('/api/orders/:id/items/:itemId/fulfill-po', requireMenu('orders','edit'), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (['shipped','done','cancelled'].includes(order.order_status))
            return res.status(400).json({ error: 'Pesanan sudah dikirim/selesai/batal — tidak bisa diubah' });

        const item = await dbGet('SELECT * FROM order_items WHERE id = $1 AND order_id = $2', [req.params.itemId, order.id]);
        if (!item) return res.status(404).json({ error: 'Item tidak ditemukan di pesanan ini' });
        if (!item.is_custom_size && !item.is_custom_product)
            return res.status(400).json({ error: 'Hanya item Custom yang ditandai siap manual. PO katalog dipenuhi otomatis saat terima stok.' });
        if (item.po_fulfilled)
            return res.status(400).json({ error: 'Item ini sudah ditandai siap' });

        await dbRun('UPDATE order_items SET po_fulfilled = TRUE WHERE id = $1', [item.id]);
        await dbRun('UPDATE orders SET updated_at = NOW() WHERE id = $1', [order.id]);
        res.json({ message: 'Item custom ditandai siap — pesanan sekarang bisa dikemas' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// PUT /api/orders/:id/items/:itemId/picked-up — tandai SATU baris sudah diambil.
//
// Latar (James, 17 Okt 2026): di event pembeli beli 3 potong, 1 langsung dibawa
// pulang, 2 sisanya dikirim. Sebelumnya tidak ada tempat mencatat itu, jadi saat
// paket dikemas beberapa hari kemudian baju yang sudah dibawa pulang berisiko
// ikut masuk — atau sebaliknya, admin ragu dan menahan kiriman.
//
// Ini BERBEDA dari orders.picked_up_at (seluruh pesanan dibawa pulang, melewati
// Kemas & Kirim, stok dipotong saat itu juga). Di sini pesanannya tetap berjalan
// NORMAL: tetap dikemas, tetap dikirim, tetap dipotong stok sekali saat
// pembayaran dikonfirmasi. Yang berubah hanya informasi — baris ini tidak perlu
// ikut dimasukkan ke paket.
//
// Tidak menyentuh stok. Alasannya di komentar migrasi kolomnya: memotong lagi di
// sini berarti dobel dengan potongan saat konfirmasi bayar.
app.put('/api/orders/:id/items/:itemId/picked-up', requireMenu('orders','edit'), upload.none(), async (req, res) => {
    try {
        const order = await dbGet('SELECT * FROM orders WHERE id = $1', [req.params.id]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        // Tandanya hanya berguna SEBELUM paket berangkat — gunanya memperingatkan
        // yang mengemas. Sesudah dikirim/selesai barangnya sudah di tangan
        // pembeli, jadi menandai apa pun di situ tidak mengubah keputusan siapa
        // pun; tombolnya cuma bikin ragu (James, 19 Okt 2026, WS-WA-20261013-7205).
        if (['shipped', 'done', 'cancelled'].includes(order.order_status))
            return res.status(400).json({ error: 'Pesanan sudah dikirim/selesai/batal — tanda "sudah diambil" tidak bisa diubah lagi.' });
        // Temporary Order punya alur keluar-masuk barangnya sendiri (kept vs
        // returned). Menumpuk penanda kedua di atasnya cuma bikin ambigu.
        if (order.order_source === 'test_size')
            return res.status(400).json({ error: 'Temporary Order punya alur sendiri untuk barang keluar/kembali.' });

        const item = await dbGet('SELECT * FROM order_items WHERE id = $1 AND order_id = $2', [req.params.itemId, order.id]);
        if (!item) return res.status(404).json({ error: 'Item tidak ditemukan di pesanan ini' });

        // Default TRUE supaya pemanggil yang hanya mau menandai tidak perlu kirim body.
        const raw = req.body ? req.body.picked_up : undefined;
        const diambil = !(raw === false || raw === 'false' || raw === 0 || raw === '0');

        if (diambil) {
            await dbRun('UPDATE order_items SET picked_up_at = NOW(), picked_up_by = $1 WHERE id = $2',
                [req.user?.username || null, item.id]);
        } else {
            await dbRun('UPDATE order_items SET picked_up_at = NULL, picked_up_by = NULL WHERE id = $1', [item.id]);
        }
        await dbRun('UPDATE orders SET updated_at = NOW() WHERE id = $1', [order.id]);
        res.json({
            picked_up: diambil,
            message: diambil
                ? 'Item ditandai SUDAH DIAMBIL — jangan ikut dimasukkan ke paket.'
                : 'Tanda "sudah diambil" dilepas — item ini ikut dikirim seperti biasa.'
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// ─── TEMPORARY ORDER (LOAN / TRIAL) ───────────────────────────────────────────
// Customer pinjam barang sementara — Size Trial / Endorsement / Other.
// Lifecycle:
//   POST /api/temp-orders → status='test_sent' (stock potong via 'test_out')
//   PUT  .../finalize     → per-item keep/return → 'test_pending_pay' or 'test_pending_return'
//   PUT  /api/orders/:id/confirm-payment → existing endpoint, branching test_size handled inline
//   PUT  .../receive-returns → restore stock → 'done' (≥1 kept) or 'cancelled' (0 kept)
// is_test_returned di order_items = TRUE artinya item dibalikin customer (bukan keep).

const TRIAL_TYPES = ['size_trial', 'endorsement', 'other'];
const TRIAL_FREE_COURIERS = ['Kirim sendiri', PICKUP_COURIER];

function isTrialFreeCourier(c) {
    return TRIAL_FREE_COURIERS.includes((c || '').trim());
}

// POST /api/temp-orders — create new temporary order (admin only)
app.post('/api/temp-orders', requireMenu('temp-order','edit'), async (req, res) => {
    try {
        const {
            customer_name, customer_phone, customer_address, items, notes,
            shipping_city, shipping_cost,
            shipping_courier, shipping_weight_kg,
            trial_type
        } = req.body;
        if (!items || items.length === 0) return res.status(400).json({ error: 'Daftar item kosong' });
        if (!TRIAL_TYPES.includes(trial_type)) return res.status(400).json({ error: 'Type wajib: size_trial / endorsement / other' });

        // Validate customer identity (same as /api/orders).
        const custNameTrim = (customer_name || '').trim();
        const custAddrTrim = (customer_address || '').trim();
        const custPhoneDigits = (customer_phone || '').replace(/\D/g, '');
        if (!custNameTrim) return res.status(400).json({ error: 'Nama pelanggan wajib diisi' });
        if (!custAddrTrim) return res.status(400).json({ error: 'Alamat pelanggan wajib diisi' });
        if (custPhoneDigits.length < 9 || custPhoneDigits.length > 15 || !/^(0|62|8)/.test(custPhoneDigits))
            return res.status(400).json({ error: 'Nomor WhatsApp tidak valid (08xxx / 62xxx)' });

        // Reject disallowed item flags (anti-tamper). Temp order DISABLE:
        // - bordir (nama/logo)  ← trial cuma utk fit-check, bordir dipesan ulang nanti
        // - custom_size / custom_product  ← off-catalog, gak bisa balik ke stock
        // - is_po  ← trial butuh barang fisik real, gak boleh PO
        for (const item of items) {
            if (item.bordir_nama || item.bordir_logo)
                return res.status(400).json({ error: 'Temporary order tidak mengizinkan bordir' });
            if (item.is_custom_size || item.is_custom_product)
                return res.status(400).json({ error: 'Temporary order tidak mengizinkan custom size / custom product' });
            if (item.is_po)
                return res.status(400).json({ error: 'Temporary order tidak mengizinkan Pre-Order — stok harus tersedia' });
            const q = Number(item.quantity);
            if (!Number.isInteger(q) || q < 1)
                return res.status(400).json({ error: 'Quantity setiap item harus bilangan bulat minimal 1' });
        }

        // Stock check — aggregate per variant (sama mekanik /api/orders).
        const variantTotals = new Map();
        for (const item of items) {
            const k = `${item.product_id}|${item.size}|${item.color}|${item.variant_type || 'null'}`;
            variantTotals.set(k, (variantTotals.get(k) || 0) + Number(item.quantity || 0));
        }
        for (const [k, totalQty] of variantTotals) {
            const [pid, size, color, vtype] = k.split('|');
            const product = await dbGet('SELECT * FROM products WHERE id = $1', [pid]);
            if (!product) return res.status(400).json({ error: `Produk ID ${pid} tidak ditemukan` });
            const inv = await dbGet(
                'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4',
                [pid, size, color, vtype]
            );
            const available = inv ? Number(inv.stock) : 0;
            if (available < totalQty) {
                return res.status(400).json({
                    error: `Stok ${product.name} (${color}, ${vtype}, ${size}) tidak cukup. Tersisa ${available}, diminta ${totalQty}`
                });
            }
        }

        // Compute prices & details.
        let productTotal = 0;
        const itemDetails = [];
        for (const item of items) {
            const product = await dbGet('SELECT * FROM products WHERE id = $1', [item.product_id]);
            if (!product) return res.status(400).json({ error: `Produk ID ${item.product_id} tidak ditemukan` });
            const priceByType = safeJSON(product.price_by_type, null);
            const catalogPrice = (priceByType && item.variant_type && priceByType[item.variant_type] != null)
                ? Number(priceByType[item.variant_type]) : Number(product.price);
            itemDetails.push({
                product_id: product.id,
                product_name: product.name,
                size: item.size, color: item.color,
                variant_type: item.variant_type || 'null',
                quantity: item.quantity,
                price: catalogPrice
            });
            productTotal += catalogPrice * item.quantity;
        }

        // Shipping cost. Free couriers (Kirim sendiri / Pickup) → always 0.
        const courier = (shipping_courier || '').trim() || 'Kirim sendiri';
        const weightKg = parseFloat(shipping_weight_kg || 0);
        const shipCost = isTrialFreeCourier(courier) ? 0 : Math.max(0, parseInt(shipping_cost || 0));

        // Provisional total (full items + ongkir) — DI-RECOMPUTE saat finalize sesuai
        // keep/return + sesuai courier policy. Disimpan sebagai initial estimate.
        const provisionalTotal = productTotal + shipCost;
        const orderCode = generateOrderCode('test_size');

        // Atomic: insert order + items + stock deduction (test_out) — all-or-nothing.
        const orderId = await withTransaction(async (client) => {
            const ord = await client.query(
                `INSERT INTO orders
                 (order_code, customer_name, customer_phone, customer_address,
                  shipping_city, shipping_courier, shipping_weight_kg, shipping_cost,
                  total_amount, notes, order_source, order_status,
                  trial_type, test_sent_at, payment_status)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'test_size','test_sent',
                         $11, NOW(), 'pending') RETURNING id`,
                [orderCode, custNameTrim, customer_phone, custAddrTrim,
                 shipping_city || '', courier, weightKg, shipCost,
                 provisionalTotal, notes || '', trial_type]
            );
            const newOrderId = ord.rows[0].id;
            for (const it of itemDetails) {
                await client.query(
                    `INSERT INTO order_items (order_id, product_id, size, color, variant_type, quantity, price, is_test_returned)
                     VALUES ($1,$2,$3,$4,$5,$6,$7, FALSE)`,
                    [newOrderId, it.product_id, it.size, it.color, it.variant_type, it.quantity, it.price]
                );
            }
            // Deduct stock per variant + log 'test_out' (FOR UPDATE lock anti race).
            for (const [k, totalQty] of variantTotals) {
                const [pid, size, color, vtype] = k.split('|');
                const inv = await client.query(
                    'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                    [pid, size, color, vtype]
                );
                const stockBefore = inv.rows[0] ? parseInt(inv.rows[0].stock) : 0;
                if (stockBefore < totalQty) {
                    const e = new Error(`Stok ${color}/${vtype}/${size} kehabisan saat lock (race) — coba lagi`);
                    e.statusCode = 409; throw e;
                }
                const stockAfter = stockBefore - totalQty;
                await client.query(
                    `UPDATE inventory SET stock = stock - $1::int WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`,
                    [totalQty, pid, size, color, vtype]
                );
                await client.query(
                    `INSERT INTO stock_movements
                     (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                     VALUES ($1,$2,$3,$4,'test_out',$5,$6,$7,$8,$9,$10)`,
                    [pid, size, color, vtype, -totalQty, stockBefore, stockAfter,
                     `Temp Order ${orderCode} (${trial_type})`, newOrderId, req.user.username]
                );
            }
            return newOrderId;
        });

        res.json({ success: true, order_id: orderId, order_code: orderCode });
    } catch (err) {
        const sc = err.statusCode || 500;
        res.status(sc).json({ error: err.message });
    }
});

// PUT /api/temp-orders/:id/finalize — admin marks per-item keep / return
// Body: { decisions: [{item_id, action: 'keep'|'return'}, ...] }
// Transition routing:
//   - Total tagihan > 0  → 'test_pending_pay' (perlu konfirmasi pembayaran)
//   - Total tagihan = 0  → 'test_pending_return' langsung (gak ada yg ditagih)
//   - 0 kept + 0 ongkir  → 'test_pending_return' (free customer keep nothing)
app.put('/api/temp-orders/:id/finalize', requireMenu('temp-order','edit'), async (req, res) => {
    try {
        const orderId = req.params.id;
        const { decisions } = req.body;
        if (!Array.isArray(decisions) || !decisions.length)
            return res.status(400).json({ error: 'Decisions kosong' });

        const order = await dbGet('SELECT * FROM orders WHERE id=$1', [orderId]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.order_source !== 'test_size')
            return res.status(400).json({ error: 'Bukan temporary order' });
        // Finalize BOLEH DIULANG selama belum ada konsekuensi yang tak bisa ditarik:
        // admin sering baru sadar salah pilih Keep/Return atau lupa diskon setelah
        // klik Lanjutkan. Aman karena finalize TIDAK menyentuh stok sama sekali —
        // stok keluar saat create (test_out) dan baru kembali saat receive-returns.
        // Dua pagar (keduanya titik tak-bisa-mundur):
        //   1. sudah dibayar  → total tak boleh berubah lagi (kacau di report/refund)
        //   2. retur sudah diterima → stok terlanjur dipulihkan mengikuti flag LAMA;
        //      mengubah flag setelah itu bikin stok tidak sinkron
        const REFINALIZABLE = ['test_sent', 'test_pending_pay', 'test_pending_return'];
        if (!REFINALIZABLE.includes(order.order_status))
            return res.status(400).json({ error: `Status saat ini "${order.order_status}", keputusan Keep/Return tidak bisa diubah lagi.` });
        if (order.payment_status === 'paid')
            return res.status(400).json({ error: 'Pesanan ini sudah dibayar — keputusan Keep/Return & diskon tidak bisa diubah lagi.' });
        if (order.test_returned_at)
            return res.status(400).json({ error: 'Barang retur sudah diterima (stok sudah dikembalikan) — keputusan tidak bisa diubah lagi.' });

        const items = await dbAll('SELECT * FROM order_items WHERE order_id=$1', [orderId]);
        const itemById = new Map(items.map(it => [it.id, it]));

        // Validate decisions: every item_id must exist in order, every action valid.
        for (const d of decisions) {
            if (!itemById.has(Number(d.item_id)))
                return res.status(400).json({ error: `Item ID ${d.item_id} tidak ada di pesanan ini` });
            if (!['keep','return'].includes(d.action))
                return res.status(400).json({ error: `Action ${d.action} invalid (keep / return)` });
        }
        // Ensure all items in order are covered (avoid silent half-decision).
        const decidedIds = new Set(decisions.map(d => Number(d.item_id)));
        for (const it of items) {
            if (!decidedIds.has(it.id))
                return res.status(400).json({ error: `Item ${it.id} belum diberi keputusan keep/return` });
        }

        // Compute new total: kept items × price + ongkir_conditional.
        // Ongkir di-charge kalau: courier paid (bukan Kirim sendiri / Pickup) AND
        // setidaknya ada barang yg keluar (semua trial kan udah keluar, jadi ongkir
        // selalu di-tagih kalau paid courier).
        const keptIds = new Set(decisions.filter(d => d.action === 'keep').map(d => Number(d.item_id)));
        const keptItems = items.filter(it => keptIds.has(it.id));
        const keptTotal = keptItems.reduce((s, it) => s + Number(it.price) * Number(it.quantity), 0);
        const ongkirCharge = isTrialFreeCourier(order.shipping_courier) ? 0 : Number(order.shipping_cost || 0);

        // Diskon opsional saat konfirmasi (admin kadang kasih potongan ke customer
        // yang jadi beli setelah trial). Hanya kena ke item yang DI-KEEP — ongkir
        // tidak didiskon, konsisten dgn POST /api/orders & aturan consignment.
        // Temp order tidak pernah punya bordir (ditolak saat create), jadi tidak
        // perlu varian inc/exc seperti di Kasir — cukup persentase.
        const validDiscounts = [0, 5, 30];
        const reqPct = parseInt(req.body.discount_percent);
        const discPct = validDiscounts.includes(reqPct) ? reqPct : 0;
        const discountAmount = Math.max(0, Math.min(Math.round(keptTotal * discPct / 100), keptTotal));
        const discountLabel = discPct === 5 ? 'Diskon 5%' : discPct === 30 ? 'Consignment 30%' : null;

        const newTotal = keptTotal - discountAmount + ongkirCharge;

        // Routing: ada yg ditagih → test_pending_pay; tagihan 0 → langsung test_pending_return.
        const nextStatus = newTotal > 0 ? 'test_pending_pay' : 'test_pending_return';

        await withTransaction(async (client) => {
            // Update per-item is_test_returned flag.
            for (const d of decisions) {
                await client.query(
                    `UPDATE order_items SET is_test_returned = $1 WHERE id = $2`,
                    [d.action === 'return', Number(d.item_id)]
                );
            }
            // Recompute total + update status + log decision time.
            // Ongkir di-zero-kan kalau gak ditagih (transparency di DB).
            await client.query(
                `UPDATE orders SET
                    total_amount = $1,
                    shipping_cost = $2,
                    order_status = $3,
                    discount_percent = $4,
                    discount_amount = $5,
                    discount_label = $6,
                    test_decision_at = NOW(),
                    updated_at = NOW()
                 WHERE id = $7`,
                [newTotal, ongkirCharge, nextStatus, discPct, discountAmount, discountLabel, orderId]
            );
        });

        res.json({
            success: true, next_status: nextStatus, total: newTotal,
            kept_total: keptTotal, discount_amount: discountAmount, discount_label: discountLabel
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// PUT /api/temp-orders/:id/receive-returns — admin terima fisik barang yg dikembalikan
// Restore stock utk semua item is_test_returned=TRUE via 'test_return' movement.
// Final state: 'done' (ada ≥1 kept) atau 'cancelled' (0 kept = semua dibalikin).
app.put('/api/temp-orders/:id/receive-returns', requireMenu('temp-order','edit'), async (req, res) => {
    try {
        const orderId = req.params.id;
        const order = await dbGet('SELECT * FROM orders WHERE id=$1', [orderId]);
        if (!order) return res.status(404).json({ error: 'Pesanan tidak ditemukan' });
        if (order.order_source !== 'test_size')
            return res.status(400).json({ error: 'Bukan temporary order' });
        if (order.order_status !== 'test_pending_return')
            return res.status(400).json({ error: `Status saat ini "${order.order_status}", receive-returns hanya saat test_pending_return` });

        const items = await dbAll('SELECT * FROM order_items WHERE order_id=$1', [orderId]);
        const returnedItems = items.filter(it => it.is_test_returned);
        const keptItems = items.filter(it => !it.is_test_returned);
        if (!returnedItems.length)
            return res.status(400).json({ error: 'Tidak ada item yg dikembalikan — gak perlu receive-returns' });

        const finalStatus = keptItems.length > 0 ? 'done' : 'cancelled';

        await withTransaction(async (client) => {
            // Aggregate returned qty per variant (multiple lines bisa share inventory row).
            const variantTotals = new Map();
            for (const it of returnedItems) {
                const k = `${it.product_id}|${it.size}|${it.color}|${it.variant_type}`;
                if (!variantTotals.has(k)) variantTotals.set(k, { product_id: it.product_id, size: it.size, color: it.color, variant_type: it.variant_type, quantity: 0 });
                variantTotals.get(k).quantity += Number(it.quantity);
            }
            // Restore inventory + log 'test_return'.
            for (const v of variantTotals.values()) {
                const inv = await client.query(
                    'SELECT stock FROM inventory WHERE product_id=$1 AND size=$2 AND color=$3 AND variant_type=$4 FOR UPDATE',
                    [v.product_id, v.size, v.color, v.variant_type]
                );
                const stockBefore = inv.rows[0] ? parseInt(inv.rows[0].stock) : 0;
                const stockAfter = stockBefore + v.quantity;
                await client.query(
                    `UPDATE inventory SET stock = stock + $1 WHERE product_id=$2 AND size=$3 AND color=$4 AND variant_type=$5`,
                    [v.quantity, v.product_id, v.size, v.color, v.variant_type]
                );
                await client.query(
                    `INSERT INTO stock_movements
                     (product_id, size, color, variant_type, movement_type, quantity_change, quantity_before, quantity_after, note, order_id, admin_user)
                     VALUES ($1,$2,$3,$4,'test_return',$5,$6,$7,$8,$9,$10)`,
                    [v.product_id, v.size, v.color, v.variant_type, v.quantity, stockBefore, stockAfter,
                     `Temp Order ${order.order_code} return`, order.id, req.user.username]
                );
            }
            await client.query(
                `UPDATE orders SET order_status = $1, test_returned_at = NOW(), updated_at = NOW() WHERE id = $2`,
                [finalStatus, orderId]
            );
            // Audit row utk timeline (sama pattern dgn 'done' di confirm-payment).
            await client.query(
                `INSERT INTO order_photos (order_id, step, photo_url, note, performed_by) VALUES ($1, 'test_return', NULL, $2, $3)`,
                [orderId, `${returnedItems.length} item dikembalikan, ${keptItems.length} dipertahankan`, req.user.username]
            );
        });

        res.json({ success: true, final_status: finalStatus });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/temp-orders/active-counts — agregat qty item yg lagi keluar utk trial
// Per varian. Output dipakai badge "🧪 N keluar" di card inventory.
// Hanya item yg masih out (NOT is_test_returned, status sebelum done/cancelled).
app.get('/api/temp-orders/active-counts', requireAuth(), async (req, res) => {
    try {
        const rows = await dbAll(
            `SELECT oi.product_id, oi.size, oi.color, oi.variant_type,
                    SUM(oi.quantity)::int AS qty_out,
                    COUNT(DISTINCT o.id)::int AS order_count
               FROM order_items oi
               JOIN orders o ON o.id = oi.order_id
              WHERE o.order_source = 'test_size'
                AND o.order_status IN ('test_sent','test_pending_pay','test_pending_return')
                AND oi.is_test_returned = FALSE
                AND oi.product_id IS NOT NULL
              GROUP BY oi.product_id, oi.size, oi.color, oi.variant_type`
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// GET /api/temp-orders/by-variant — list order yg punya varian ini lagi keluar
app.get('/api/temp-orders/by-variant', requireAuth(), async (req, res) => {
    try {
        const { product_id, color, variant_type, size } = req.query;
        if (!product_id) return res.status(400).json({ error: 'product_id wajib' });
        const rows = await dbAll(
            `SELECT o.id, o.order_code, o.customer_name, o.trial_type, o.order_status,
                    o.test_sent_at, oi.quantity
               FROM order_items oi
               JOIN orders o ON o.id = oi.order_id
              WHERE o.order_source = 'test_size'
                AND o.order_status IN ('test_sent','test_pending_pay','test_pending_return')
                AND oi.is_test_returned = FALSE
                AND oi.product_id = $1
                AND oi.size = $2
                AND oi.color = $3
                AND oi.variant_type = $4
              ORDER BY o.test_sent_at ASC`,
            [product_id, size || '', color || '', variant_type || 'null']
        );
        res.json(rows);
    } catch (err) { res.status(500).json({ error: err.message }); }
});


// ─── Start Server ──────────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`\n🚀 Wearscrubs Backend berjalan di http://localhost:${PORT}`);
    console.log(`   API: http://localhost:${PORT}/api/products`);
    console.log(`   WA Token: ${process.env.FONNTE_TOKEN ? 'Terkonfigurasi ✅' : 'Belum ⚠️'}\n`);
});
