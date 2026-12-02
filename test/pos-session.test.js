// ═══════════════════════════════════════════════════════════════════════════════
// UJI OTOMATIS — Mode POS (sesi kasir harian)
//
//   Jalankan:  node test/run-all.js pos-session
//
// Latar (James, 2 Des 2026): di event & toko, staf membuka sesi kasir sekali di
// pagi hari (toko / event / event collab + mitra). Tiap penjualan cukup nama,
// scan, bayar. Sesi yang menetapkan sumber order, mitra, Consignment, nomor
// kwitansi otomatis, dan kurir ambil langsung — di SERVER, bukan di browser.
//
// Yang dijaga:
//  - pesanan POS tetap lewat POST /api/orders + confirm-payment (potong stok sama)
//  - potongan Consignment & diskon pelanggan dihitung server, angka dari browser diabaikan
//  - nomor kwitansi POS-0001.. unik per mitra
//  - konfirmasi tanpa foto HANYA untuk pesanan POS
//  - tutup kasir ditolak kalau masih ada pesanan belum lunas
// ═══════════════════════════════════════════════════════════════════════════════
const jwt = require('jsonwebtoken');
const { boot, one, many, none, check, group, finish } = require('./_bootstrap');

const PORT = 4753;
const BASE = `http://localhost:${PORT}`;
const TOKEN = jwt.sign({ id: 1, username: 'harness', role: 'admin' }, 'harness_secret', { expiresIn: '1h' });

async function call(method, path, body) {
    const res = await fetch(BASE + path, {
        method,
        headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let b; try { b = JSON.parse(text); } catch { b = text; }
    return { status: res.status, body: b };
}

function seed() {
    none(`DELETE FROM order_items; DELETE FROM order_photos; DELETE FROM stock_holds;
          DELETE FROM orders; DELETE FROM pos_sessions; DELETE FROM inventory; DELETE FROM products; DELETE FROM event_partners;`);
    none(`
    INSERT INTO event_partners (id, name, is_active) VALUES (1, 'PT Mitra Uji', TRUE), (2, 'PT Lain', TRUE);
    INSERT INTO products (id, sku, name, category, price, price_by_type, cogs_default, is_active) VALUES
      (1, 'ALY', 'Ally', 'tops', 250000, '{"pendek":250000}', 110000, TRUE),
      (2, 'DYL', 'Dylan', 'pants', 240000, NULL, 100000, TRUE);
    INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES
      (1, 'M', 'black', 'pendek', 5), (2, 'L', 'black', 'straight', 5);
    `);
}
const ally = (extra = {}) => ({ product_id: 1, size: 'M', color: 'black', variant_type: 'pendek', quantity: 1, ...extra });
const dylan = (extra = {}) => ({ product_id: 2, size: 'L', color: 'black', variant_type: 'straight', quantity: 1, ...extra });
const order = (sid, extra = {}) => call('POST', '/api/orders', {
    pos_session_id: sid, customer_name: 'drg. Uji', customer_phone: '', items: [ally()], ...extra });
const confirm = (id, body = {}) => call('PUT', `/api/orders/${id}/confirm-payment`, body);
const stok = (pid) => Number(one(`SELECT stock FROM inventory WHERE product_id = ${pid}`).stock);

async function run() {
    await boot(PORT);
    for (let i = 0; i < 6; i++) { try { none(`ALTER TABLE orders DROP CONSTRAINT orders_constraint_${i}`); } catch (e) {} }

    group('1. Buka sesi event collab');
    seed();
    let r = await call('POST', '/api/pos/sessions', { mode: 'collab', event_name: 'PDGI Jakarta' });
    check('collab tanpa mitra -> 400', r.status === 400, r.body);
    r = await call('POST', '/api/pos/sessions', { mode: 'collab', partner_id: 1, event_name: 'PDGI Jakarta' });
    check('200', r.status === 200 && r.body.id, r.body);
    const sid = r.body.id;
    r = await call('POST', '/api/pos/sessions', { mode: 'collab', partner_id: 1, event_name: 'pdgi jakarta' });
    check('tablet kedua bergabung ke sesi yang sama', r.body.id === sid && r.body.joined === true, r.body);
    r = await call('GET', '/api/pos/sessions');
    check('daftar sesi terbuka & mitra', r.body.open.length === 1 && r.body.partners.length === 2, r.body);

    group('2. Penjualan collab: sesi yang menentukan semuanya');
    r = await order(sid, { order_source: 'whatsapp', discount_amount_custom: 0, receipt_no: 'B-1', shipping_cost: 50000 });
    check('200', r.status === 200, r.body);
    let o = one(`SELECT * FROM orders WHERE id = ${r.body.id}`);
    check('sumber collab + mitra dari sesi', o.order_source === 'collaboration_event' && Number(o.partner_id) === 1 && o.billing_to === 'PT Mitra Uji', o);
    check('kwitansi otomatis POS-0001 (ketikan browser diabaikan)', o.receipt_no === 'POS-0001', o.receipt_no);
    check('Consignment 30% dihitung server', Number(o.discount_amount) === 75000 && o.discount_label === 'Consignment 30% (produk + bordir)', [o.discount_amount, o.discount_label]);
    check('ongkir 0 + kurir ambil langsung', Number(o.shipping_cost) === 0 && /Diambil/.test(o.shipping_courier), [o.shipping_cost, o.shipping_courier]);
    check('total 175.000', Number(o.total_amount) === 175000, o.total_amount);
    check('metode Bayar ke Mitra, alamat default, tercatat di sesi', o.payment_method === 'Bayar ke Mitra' && /PDGI/.test(o.customer_address) && Number(o.pos_session_id) === sid, o);
    const o1 = r.body.id;

    r = await order(sid, { pos_discount: { kind: 'rp', value: 20000 }, items: [ally(), dylan()] });
    o = one(`SELECT * FROM orders WHERE id = ${r.body.id}`);
    // gross 490.000 - 20.000 = 470.000, consignment 30% = 141.000 → potongan 161.000
    check('diskon Rp 20.000 DULU lalu Consignment 30% dari sisanya', Number(o.discount_amount) === 161000, o.discount_amount);
    check('label terbaca laporan', o.discount_label === 'Diskon Rp 20.000 + Consignment 30% (produk + bordir)', o.discount_label);
    check('kwitansi berikutnya POS-0002', o.receipt_no === 'POS-0002', o.receipt_no);
    const o2 = r.body.id;

    group('3. Konfirmasi collab tanpa foto: lunas, selesai, stok terpotong');
    r = await confirm(o1);
    check('200 tanpa foto', r.status === 200, r.body);
    o = one(`SELECT * FROM orders WHERE id = ${o1}`);
    check('paid + done', o.payment_status === 'paid' && o.order_status === 'done', [o.payment_status, o.order_status]);
    check('stok Ally 5 -> 4', stok(1) === 4, stok(1));
    check('metode tetap Bayar ke Mitra', o.payment_method === 'Bayar ke Mitra');

    group('4. Sesi toko: metode bayar wajib, tanpa Consignment');
    r = await call('POST', '/api/pos/sessions', { mode: 'toko' });
    const tid = r.body.id;
    check('toko tanpa nama event -> "Toko"', r.body.event_name === 'Toko', r.body);
    r = await order(tid, { pos_discount: { kind: 'pct', value: 10 } });
    o = one(`SELECT * FROM orders WHERE id = ${r.body.id}`);
    check('sumber offline, tanpa kwitansi & mitra', o.order_source === 'offline' && !o.receipt_no && !o.partner_id, o);
    check('diskon 10% saja (tanpa Consignment)', Number(o.discount_amount) === 25000, [o.discount_amount, o.discount_label]);
    const t1 = r.body.id;
    r = await confirm(t1);
    check('tanpa metode bayar -> 400', r.status === 400, r.body);
    r = await confirm(t1, { payment_method: 'Kartu Kredit' });
    check('metode tak dikenal -> 400', r.status === 400, r.body);
    r = await confirm(t1, { payment_method: 'QRIS' });
    o = one(`SELECT * FROM orders WHERE id = ${t1}`);
    check('QRIS tanpa foto -> lunas & selesai', r.status === 200 && o.payment_status === 'paid' && o.order_status === 'done' && o.payment_method === 'QRIS', [r.body, o.payment_method]);

    group('4b. Pembeli tidak jadi: batalkan transaksi POS belum lunas');
    r = await order(tid);
    const t2 = r.body.id;
    r = await call('POST', `/api/pos/orders/${t2}/void`);
    check('void -> 200, status cancelled', r.status === 200 && one(`SELECT order_status FROM orders WHERE id = ${t2}`).order_status === 'cancelled', r.body);
    r = await call('POST', `/api/pos/orders/${t1}/void`);
    check('pesanan lunas tidak bisa di-void -> 400', r.status === 400, r.body);

    group('5. Pesanan NON-POS tetap wajib foto');
    r = await call('POST', '/api/orders', { customer_name: 'Biasa', customer_phone: '08123456789', customer_address: 'Jl. A',
        order_source: 'whatsapp', payment_method: 'Cash', items: [dylan()] });
    r = await confirm(r.body.id);
    check('non-POS tanpa foto -> 400', r.status === 400, r.body);

    group('6. Rekap & tutup kasir');
    r = await call('GET', `/api/pos/sessions/${sid}/rekap`);
    const rk = r.body.rekap;
    check('1 transaksi lunas + 1 belum lunas', rk.transaksi === 1 && rk.belum_lunas.length === 1, rk);
    check('per metode Bayar ke Mitra 175.000', rk.per_metode['Bayar ke Mitra'] && rk.per_metode['Bayar ke Mitra'].total === 175000, rk.per_metode);
    check('consignment 75.000', rk.consignment === 75000, rk.consignment);
    r = await call('POST', `/api/pos/sessions/${sid}/close`, {});
    check('masih ada yang belum lunas -> 409', r.status === 409 && r.body.belum_lunas.length === 1, r.body);
    r = await confirm(o2);
    r = await call('POST', `/api/pos/sessions/${sid}/close`, { closing_cash: 0, closing_note: 'beres' });
    check('tutup -> 200', r.status === 200 && r.body.rekap.transaksi === 2, r.body);
    r = await order(sid);
    check('jualan di sesi tertutup -> 400', r.status === 400, r.body);

    group('7. Nomor kwitansi lanjut per mitra lintas sesi');
    r = await call('POST', '/api/pos/sessions', { mode: 'collab', partner_id: 1, event_name: 'Event Kedua' });
    r = await order(r.body.id);
    check('lanjut POS-0003', one(`SELECT receipt_no FROM orders WHERE id = ${r.body.id}`).receipt_no === 'POS-0003');
    r = await call('POST', '/api/pos/sessions', { mode: 'collab', partner_id: 2, event_name: 'Event Mitra Lain' });
    r = await order(r.body.id);
    check('mitra lain mulai POS-0001', one(`SELECT receipt_no FROM orders WHERE id = ${r.body.id}`).receipt_no === 'POS-0001');

    finish();
}
run().catch(e => { console.error(e); process.exit(1); });
