// ═══════════════════════════════════════════════════════════════════════════════
// UJI OTOMATIS — barcode per varian (sistem scan, Tahap 1)
//
//   Jalankan:  npm test     (atau: node test/run-all.js barcode)
//
//   GET /api/inventory/barcodes        → daftar varian + kode (untuk cetak label)
//   GET /api/inventory/barcode/:code   → baca satu hasil scan
//
// Yang dijaga di sini:
//
//  1. **Rutenya tidak tertangkap `/api/inventory/:product_id`** (kelas bug
//     /api/refunds/stats, 29 Agu).
//  2. **Satu kode per varian, unik, format 8 angka berawalan 2.**
//  3. **Kode TIDAK BERUBAH.** Ini inti fiturnya: stiker sudah tertempel di
//     hangtag. Memanggil ulang tidak boleh membuat kode baru, dan varian yang
//     barisnya dihapus lalu dibuat lagi (prune detail produk) harus kembali ke
//     kode LAMA-nya.
//  4. **Varian baru dapat nomor berikutnya**, tidak menimpa yang lama.
//  5. **Hasil scan:** kode dikenal → produk/warna/ukuran/stok; kode asing,
//     format salah, varian dicabut, produk nonaktif → ditolak dengan pesan
//     yang bisa dibaca admin, bukan 500.
//  6. **Membaca tidak mengubah stok** (stock_movements tetap kosong).
// ═══════════════════════════════════════════════════════════════════════════════
const jwt = require('jsonwebtoken');
const { boot, many, one, none, check, group, finish } = require('./_bootstrap');

const PORT = 4748;
const BASE = `http://localhost:${PORT}`;
const TOKEN = jwt.sign({ id: 1, username: 'harness', role: 'admin' }, 'harness_secret', { expiresIn: '1h' });

async function get(path) {
    const res = await fetch(BASE + path, {
        headers: { 'Authorization': 'Bearer ' + TOKEN, 'connection': 'close' },
    });
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
}

function seed() {
    none(`DELETE FROM variant_barcodes; DELETE FROM stock_movements; DELETE FROM inventory; DELETE FROM products;`);
    none(`
    INSERT INTO products (id, sku, name, category, price, is_active) VALUES
      (1, 'MIN', 'Minna', 'tops', 290000, TRUE),
      (2, 'CLK', 'Clicker Tooth Smile', 'aksesoris', 50000, TRUE),
      (3, 'OLD', 'Produk Lama', 'tops', 100000, FALSE);
    INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES
      (1, 'M', 'light-grey', 'pendek', 5),
      (1, 'L', 'light-grey', 'pendek', 0),
      (1, 'M', 'light-grey', 'panjang', 2),
      (2, 'One Size', 'merah', 'null', 12),
      (3, 'M', 'black', 'pendek', 1);
    `);
}

const kodeDari = (rows, pid, size, color, vt) =>
    (rows.find(r => r.product_id === pid && r.size === size && r.color === color && r.variant_type === vt) || {}).barcode;

async function run() {
    await boot(PORT);
    seed();

    group('1. Rute tidak tertangkap /api/inventory/:product_id');
    let r = await get('/api/inventory/barcodes');
    check('GET /barcodes → 200 dan array', r.status === 200 && Array.isArray(r.body), JSON.stringify(r.body).slice(0, 200));

    group('2. Satu kode per varian, unik, 8 angka berawalan 2');
    const daftar1 = r.body;
    check('produk nonaktif TIDAK ikut daftar label', daftar1.every(x => x.product_id !== 3));
    check('4 varian aktif tampil', daftar1.length === 4, daftar1.length);
    check('semua punya kode format 2xxxxxxx', daftar1.every(x => /^2\d{7}$/.test(x.barcode || '')),
        daftar1.map(x => x.barcode).join(','));
    check('kode unik', new Set(daftar1.map(x => x.barcode)).size === daftar1.length);
    check('lengan pendek & panjang ukuran sama = kode BERBEDA',
        kodeDari(daftar1, 1, 'M', 'light-grey', 'pendek') !== kodeDari(daftar1, 1, 'M', 'light-grey', 'panjang'));
    check('varian stok 0 tetap dapat kode (stiker dicetak sebelum barang datang)',
        !!kodeDari(daftar1, 1, 'L', 'light-grey', 'pendek'));

    group('3. Kode tidak berubah');
    r = await get('/api/inventory/barcodes');
    const sama = daftar1.every(x => kodeDari(r.body, x.product_id, x.size, x.color, x.variant_type) === x.barcode);
    check('panggilan kedua: kode identik', sama);
    const totalTabel1 = Number(one(`SELECT COUNT(*)::int AS n FROM variant_barcodes`).n);
    check('tidak ada baris kode dobel', totalTabel1 === 5, totalTabel1);   // 4 aktif + 1 produk nonaktif

    const kodeL = kodeDari(daftar1, 1, 'L', 'light-grey', 'pendek');
    none(`DELETE FROM inventory WHERE product_id = 1 AND size = 'L'`);          // prune detail produk
    none(`INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES (1, 'L', 'light-grey', 'pendek', 0)`);
    r = await get('/api/inventory/barcodes');
    check('varian dihapus lalu dibuat ulang → kode LAMA kembali',
        kodeDari(r.body, 1, 'L', 'light-grey', 'pendek') === kodeL, kodeDari(r.body, 1, 'L', 'light-grey', 'pendek'));

    group('4. Varian baru dapat nomor berikutnya');
    const maksLama = Math.max(...many(`SELECT code FROM variant_barcodes`).map(b => Number(b.code)));
    none(`INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES (1, 'XL', 'light-grey', 'pendek', 3)`);
    r = await get('/api/inventory/barcodes');
    const kodeXL = kodeDari(r.body, 1, 'XL', 'light-grey', 'pendek');
    check('kode XL = nomor terbesar + 1', Number(kodeXL) === maksLama + 1, `${kodeXL} vs ${maksLama}`);
    check('kode lama tidak tertimpa', kodeDari(r.body, 1, 'M', 'light-grey', 'pendek') === kodeDari(daftar1, 1, 'M', 'light-grey', 'pendek'));

    group('5. Membaca hasil scan');
    const kodeM = kodeDari(daftar1, 1, 'M', 'light-grey', 'pendek');
    r = await get('/api/inventory/barcode/' + kodeM);
    check('kode dikenal → 200', r.status === 200, JSON.stringify(r.body));
    check('isi: produk, ukuran, warna, lengan, stok',
        r.body.product_name === 'Minna' && r.body.size === 'M' && r.body.color === 'light-grey'
        && r.body.variant_type === 'pendek' && Number(r.body.stock) === 5, JSON.stringify(r.body));

    r = await get('/api/inventory/barcode/' + kodeDari(daftar1, 2, 'One Size', 'merah', 'null'));
    check('produk tanpa lengan (variant_type "null") terbaca', r.status === 200 && r.body.product_name === 'Clicker Tooth Smile', JSON.stringify(r.body));

    r = await get('/api/inventory/barcode/%20' + kodeM + '%20');
    check('spasi sisa dari scanner diabaikan', r.status === 200, r.status);

    r = await get('/api/inventory/barcode/29999999');
    check('kode format benar tapi asing → 404 dengan pesan', r.status === 404 && /belum terdaftar/.test(r.body.error || ''), JSON.stringify(r.body));

    r = await get('/api/inventory/barcode/8991234567890');
    check('barcode pabrik / format lain → 400 dengan pesan', r.status === 400 && /bukan barcode Wearscrubs/.test(r.body.error || ''), JSON.stringify(r.body));

    const kodeOld = one(`SELECT code FROM variant_barcodes WHERE product_id = 3`).code;
    r = await get('/api/inventory/barcode/' + kodeOld);
    check('produk nonaktif → 410 dengan nama produk', r.status === 410 && /Produk Lama/.test(r.body.error || ''), JSON.stringify(r.body));

    const kodePanjang = kodeDari(daftar1, 1, 'M', 'light-grey', 'panjang');
    none(`DELETE FROM inventory WHERE product_id = 1 AND variant_type = 'panjang'`);
    r = await get('/api/inventory/barcode/' + kodePanjang);
    check('varian dicabut dari produk → 410, bukan 500', r.status === 410 && /tidak ada di inventori/.test(r.body.error || ''), JSON.stringify(r.body));

    group('6. Membaca tidak mengubah stok');
    check('stock_movements tetap kosong', Number(one(`SELECT COUNT(*)::int AS n FROM stock_movements`).n) === 0);

    finish();
}

run().catch(e => { console.error(e); process.exit(1); });
