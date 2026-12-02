// ═══════════════════════════════════════════════════════════════════════════════
// UJI OTOMATIS — Stock opname pakai scan (sistem scan, Tahap 3)
//
//   Jalankan:  node test/run-all.js stock-opname
//
// Keputusan James (2 Des 2026): opname per PRODUK (varian tak ter-scan = 0,
// produk lain tak tersentuh), barang pesanan lunas yang belum dikirim IKUT
// di-scan lalu dikurangkan sistem, hanya ADMIN yang menerapkan.
// ═══════════════════════════════════════════════════════════════════════════════
const jwt = require('jsonwebtoken');
const { boot, one, many, none, check, group, finish } = require('./_bootstrap');

const PORT = 4761;
const BASE = `http://localhost:${PORT}`;
const ADMIN = jwt.sign({ id: 1, username: 'harness', role: 'admin' }, 'harness_secret', { expiresIn: '1h' });
const STAF = jwt.sign({ id: 2, username: 'staf', role: 'staff',
    allowed_menus: { inventory: 'edit' } }, 'harness_secret', { expiresIn: '1h' });

async function call(method, path, body, token = ADMIN) {
    const res = await fetch(BASE + path, {
        method,
        headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'connection': 'close' },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let b; try { b = JSON.parse(text); } catch { b = text; }
    return { status: res.status, body: b };
}

function seed() {
    none(`DELETE FROM stock_opname_counts; DELETE FROM stock_opnames; DELETE FROM order_items; DELETE FROM orders;
          DELETE FROM variant_barcodes; DELETE FROM stock_movements; DELETE FROM inventory; DELETE FROM products;`);
    none(`
    INSERT INTO products (id, sku, name, category, price, is_active) VALUES
      (1, 'MIN', 'Minna', 'tops', 290000, TRUE),
      (2, 'LEO', 'Leo', 'pants', 240000, TRUE);
    INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES
      (1, 'M', 'black', 'pendek', 5),
      (1, 'L', 'black', 'pendek', 3),
      (1, 'S', 'black', 'pendek', 2),
      (2, 'M', 'black', 'straight', 7);
    INSERT INTO variant_barcodes (code, product_id, size, color, variant_type) VALUES
      ('20000001', 1, 'M', 'black', 'pendek'),
      ('20000002', 1, 'L', 'black', 'pendek'),
      ('20000003', 1, 'S', 'black', 'pendek'),
      ('20000004', 2, 'M', 'black', 'straight');
    INSERT INTO orders (id, order_code, customer_name, customer_phone, customer_address, total_amount, payment_status, order_status) VALUES
      (1, 'WS-PAID-PACK', 'A', '0812', 'x', 0, 'paid', 'packed'),
      (2, 'WS-UNPAID',    'B', '0812', 'x', 0, 'pending', 'waiting_payment'),
      (3, 'WS-SHIPPED',   'C', '0812', 'x', 0, 'paid', 'shipped'),
      (4, 'WS-PO',        'D', '0812', 'x', 0, 'paid', 'confirmed');
    INSERT INTO order_items (order_id, product_id, size, color, variant_type, quantity, price, is_po, po_fulfilled) VALUES
      (1, 1, 'M', 'black', 'pendek', 2, 290000, FALSE, FALSE),
      (2, 1, 'M', 'black', 'pendek', 4, 290000, FALSE, FALSE),
      (3, 1, 'M', 'black', 'pendek', 9, 290000, FALSE, FALSE),
      (4, 1, 'L', 'black', 'pendek', 6, 290000, TRUE, FALSE);
    `);
}
const stok = (pid, size) => Number(one(`SELECT stock FROM inventory WHERE product_id=${pid} AND size='${size}'`).stock);
const baris = (rows, size) => rows.find(r => r.size === size && r.product_id === 1);

async function run() {
    await boot(PORT);
    seed();

    group('1. Mulai opname per produk');
    let r = await call('POST', '/api/stock-opname', { product_ids: [] });
    check('tanpa produk -> 400', r.status === 400, r.body);
    r = await call('POST', '/api/stock-opname', { product_ids: [1], note: 'Toko Des' }, STAF);
    check('staf boleh mulai -> 200', r.status === 200 && r.body.id, r.body);
    const id = r.body.id;
    r = await call('POST', '/api/stock-opname', { product_ids: [1, 2] });
    check('produk yang sedang dihitung tidak boleh di opname lain -> 409', r.status === 409 && r.body.opname_id === id, r.body);

    group('2. Scan');
    for (let i = 0; i < 4; i++) r = await call('POST', `/api/stock-opname/${id}/scan`, { code: '20000001' }, STAF);
    check('4x scan M -> dihitung 4', r.status === 200 && r.body.dihitung === 4, r.body);
    r = await call('POST', `/api/stock-opname/${id}/scan`, { code: '20000001', delta: -1 }, STAF);
    check('batalkan 1 scan -> 3', r.body.dihitung === 3, r.body);
    for (let i = 0; i < 5; i++) await call('POST', `/api/stock-opname/${id}/scan`, { code: '20000001' }, STAF);
    r = await call('POST', `/api/stock-opname/${id}/scan`, { code: '20000004' }, STAF);
    check('barang produk lain (Leo) -> 400 bukan_bagian', r.status === 400 && r.body.bukan_bagian === true, r.body);
    r = await call('POST', `/api/stock-opname/${id}/scan`, { code: '29999999' }, STAF);
    check('kode tak dikenal -> 404', r.status === 404, r.body);
    r = await call('PUT', `/api/stock-opname/${id}/count`, { product_id: 1, size: 'L', color: 'black', variant_type: 'pendek', qty: 3 }, STAF);
    check('isi angka manual L = 3', r.status === 200 && r.body.dihitung === 3, r.body);
    check('scan TIDAK mengubah stok', stok(1, 'M') === 5 && many('SELECT * FROM stock_movements').length === 0);

    group('3. Tabel selisih');
    r = await call('GET', `/api/stock-opname/${id}`, null, STAF);
    const m = baris(r.body.rows, 'M'), l = baris(r.body.rows, 'L'), s = baris(r.body.rows, 'S');
    // M: stok 5 + 2 pesanan lunas dikemas (yang belum bayar, yang sudah dikirim tidak dihitung)
    check('M belum_kirim 2 (hanya lunas & belum dikirim)', m.belum_kirim === 2 && m.belum_kirim_detail[0].order_code === 'WS-PAID-PACK', m);
    check('M harapan 7, dihitung 8, selisih +1, stok baru 6', m.harapan === 7 && m.dihitung === 8 && m.selisih === 1 && m.stok_baru === 6, m);
    check('L: PO belum terpenuhi tidak dihitung, cocok', l.belum_kirim === 0 && l.selisih === 0 && l.stok_baru === 3, l);
    check('S tidak ter-scan -> dihitung 0, stok baru 0', s.dihitung === 0 && s.stok_baru === 0 && s.selisih === -2, s);
    check('produk lain tidak ada di tabel', r.body.rows.every(x => x.product_id === 1));
    check('barcode ikut tampil', m.barcode === '20000001');

    group('4. Terapkan: admin saja');
    r = await call('POST', `/api/stock-opname/${id}/apply`, {}, STAF);
    check('staf -> 403', r.status === 403, r.body);
    check('stok belum berubah', stok(1, 'M') === 5);
    r = await call('POST', `/api/stock-opname/${id}/apply`, {});
    check('admin -> 200, 2 varian dikoreksi', r.status === 200 && r.body.diubah === 2, r.body);
    check('M 5 -> 6, S 2 -> 0, L tetap 3, Leo tetap 7', stok(1, 'M') === 6 && stok(1, 'S') === 0 && stok(1, 'L') === 3 && stok(2, 'M') === 7);
    const mv = many(`SELECT * FROM stock_movements ORDER BY id`);
    check('2 movement manual_set bernote Stock Opname', mv.length === 2 && mv.every(x => x.movement_type === 'manual_set' && x.note.includes(`[Stock Opname #${id}]`)), mv);
    r = await call('POST', `/api/stock-opname/${id}/apply`, {});
    check('terapkan dua kali -> 400', r.status === 400, r.body);
    r = await call('POST', `/api/stock-opname/${id}/scan`, { code: '20000001' });
    check('scan di opname tertutup -> 400', r.status === 400, r.body);
    r = await call('GET', `/api/stock-opname/${id}`);
    check('opname selesai tetap bisa dibaca hasilnya', r.body.opname.status === 'applied' && r.body.rows.length === 3, r.body.opname);

    group('5. Hitungan kurang dari barang pesanan');
    r = await call('POST', '/api/stock-opname', { product_ids: [1] });
    const id2 = r.body.id;
    await call('POST', `/api/stock-opname/${id2}/scan`, { code: '20000001' });
    r = await call('GET', `/api/stock-opname/${id2}`);
    const m2 = baris(r.body.rows, 'M');
    check('dihitung 1, pesanan butuh 2 -> stok baru 0 (tidak minus), kurang_untuk_pesanan 1', m2.stok_baru === 0 && m2.kurang_untuk_pesanan === 1, m2);

    group('6. Batalkan');
    r = await call('POST', `/api/stock-opname/${id2}/cancel`, {}, STAF);
    check('batal -> 200, stok tidak berubah', r.status === 200 && stok(1, 'M') === 6, r.body);
    r = await call('POST', '/api/stock-opname', { product_ids: [1] });
    check('setelah batal, produk bisa diopname lagi', r.status === 200, r.body);
    r = await call('GET', '/api/stock-opname');
    check('daftar: 1 terbuka, 2 selesai, nama produk ada', r.body.open.length === 1 && r.body.selesai.length === 2 && r.body.open[0].product_names[0] === 'Minna', r.body);

    finish();
}
run().catch(e => { console.error(e); process.exit(1); });
