// ═══════════════════════════════════════════════════════════════════════════════
// UJI OTOMATIS — Harga khusus di Ubah Item + Hapus Item dari pesanan
//
//   PUT    /api/orders/:id/items/:itemId   (field baru: custom_price)
//   DELETE /api/orders/:id/items/:itemId
//
// Latar (James, 1 Des 2026, pesanan Fara Affan): harga baris masih harga lama
// dan tidak bisa diberi harga khusus; satu baju dibatalkan client tapi barisnya
// tidak bisa dihapus tanpa membatalkan seluruh pesanan.
//
// Yang paling penting dijaga: total pesanan, bordir di invoice, dan tahanan
// stok selalu mengikuti isi pesanan setelah diubah/dihapus.
// ═══════════════════════════════════════════════════════════════════════════════
const jwt = require('jsonwebtoken');
const { boot, api, one, many, none, check, group, finish } = require('./_bootstrap');

const STAF = jwt.sign({ id: 7, username: 'staf', role: 'staff', allowed_menus: { orders: 'edit' } },
    'harness_secret', { expiresIn: '1h' });

function hariLagi(n) {
    const d = new Date(Date.now() + n * 86400000);
    d.setUTCHours(9, 0, 0, 0);
    return d.toISOString();
}
const EXP = hariLagi(2);

function seed({ status = 'pending', dp = 0 } = {}) {
    none(`DELETE FROM order_items; DELETE FROM order_photos; DELETE FROM stock_holds;
          DELETE FROM orders; DELETE FROM inventory; DELETE FROM products;`);
    none(`
    INSERT INTO products (id, sku, name, category, price, price_by_type, cogs_default, is_active) VALUES
      (1, 'MIN', 'Minna', 'tops', 285000, '{"pendek":285000,"panjang":300000}', 120000, TRUE),
      (2, 'ALY', 'Ally',  'tops', 245000, '{"pendek":245000,"panjang":265000}', 110000, TRUE),
      (3, 'DYL', 'Dylan', 'pants', 240000, NULL, 100000, TRUE);
    INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES
      (1, 'L', 'black', 'panjang', 5), (2, 'L', 'charcoal-grey', 'panjang', 5),
      (3, 'XL', 'charcoal-grey', 'straight', 5);
    INSERT INTO orders (id, order_code, customer_name, customer_phone, customer_address, total_amount,
                        payment_status, order_status, shipping_cost, order_source,
                        discount_percent, discount_amount, embroidery_details, has_bordir_nama, bordir_status, dp_amount) VALUES
      (900, 'WS-TEST-900', 'Uji', '0811', 'Alamat', 805000, '${status}', 'waiting_payment', 10000, 'whatsapp',
       0, 0, '[{"type":"nama","item_label":"Ally (charcoal-grey, L)","value":"drg. Uji","color":"Putih","position":"kanan"}]',
       TRUE, 'pending', ${dp});
    INSERT INTO order_items (id, order_id, product_id, size, color, variant_type, quantity, price,
                             bordir_nama, bordir_nama_price, unit_cogs, total_cogs, is_po) VALUES
      (91, 900, 1, 'L', 'black', 'panjang', 1, 270000, FALSE, NULL, 120000, 120000, FALSE),
      (92, 900, 2, 'L', 'charcoal-grey', 'panjang', 1, 285000, TRUE, 20000, 110000, 110000, FALSE),
      (93, 900, 3, 'XL', 'charcoal-grey', 'straight', 1, 240000, FALSE, NULL, 100000, 100000, FALSE);
    INSERT INTO stock_holds (order_id, product_id, size, color, variant_type, quantity, expires_at) VALUES
      (900, 1, 'L', 'black', 'panjang', 1, '${EXP}'),
      (900, 2, 'L', 'charcoal-grey', 'panjang', 1, '${EXP}'),
      (900, 3, 'XL', 'charcoal-grey', 'straight', 1, '${EXP}');
    `);
}
const ubah = (fields, token) => api('PUT', '/api/orders/900/items/91',
    { product_id: 1, color: 'black', variant_type: 'panjang', size: 'L', quantity: 1, ...fields }, token);
const hapus = (itemId, token) => api('DELETE', `/api/orders/900/items/${itemId}`, null, token);
const holdAktif = () => many(`SELECT product_id, quantity FROM stock_holds WHERE order_id = 900 AND released_at IS NULL ORDER BY product_id`);

async function run() {
    await boot(4751);

    group('1. Harga lama dibetulkan ke harga katalog (varian sama, tanpa harga khusus)');
    seed();
    let r = await ubah({});
    check('200', r.status === 200, r.body);
    check('harga jadi katalog panjang 300.000', Number(one('SELECT price FROM order_items WHERE id = 91').price) === 300000);
    check('total 805.000 -> 835.000', Number(one('SELECT total_amount FROM orders WHERE id = 900').total_amount) === 835000);
    check('riwayat mencatat perubahan harga', /harga Rp 270000 → Rp 300000/.test(one(`SELECT note FROM order_photos WHERE order_id = 900`).note));
    r = await ubah({});
    check('simpan lagi tanpa perubahan -> 400', r.status === 400, r.body);

    group('2. Harga khusus (admin)');
    seed();
    r = await ubah({ custom_price: 250000 });
    check('200', r.status === 200, r.body);
    check('harga = 250.000', Number(one('SELECT price FROM order_items WHERE id = 91').price) === 250000);
    check('total 805.000 -> 785.000', Number(one('SELECT total_amount FROM orders WHERE id = 900').total_amount) === 785000);
    check('riwayat menandai (harga khusus)', /harga khusus/.test(one(`SELECT note FROM order_photos WHERE order_id = 900`).note));

    group('3. Harga khusus + bordir: bordir tetap ditambahkan');
    seed();
    r = await api('PUT', '/api/orders/900/items/92',
        { product_id: 2, color: 'charcoal-grey', variant_type: 'panjang', size: 'L', quantity: 1, custom_price: 200000 });
    check('200', r.status === 200, r.body);
    check('harga = 200.000 + nama 20.000', Number(one('SELECT price FROM order_items WHERE id = 92').price) === 220000);

    group('4. Penolakan harga khusus');
    seed();
    r = await ubah({ custom_price: 250000 }, STAF);
    check('staf non-admin -> 403', r.status === 403, r.body);
    check('harga tidak berubah', Number(one('SELECT price FROM order_items WHERE id = 91').price) === 270000);
    r = await ubah({ custom_price: -5 });
    check('negatif -> 400', r.status === 400, r.body);
    r = await ubah({ custom_price: 'abc' });
    check('bukan angka -> 400', r.status === 400, r.body);

    group('5. Hapus item berbordir');
    seed();
    r = await hapus(92);
    check('200', r.status === 200, r.body);
    check('baris hilang', many('SELECT id FROM order_items WHERE order_id = 900').length === 2);
    const o = one('SELECT * FROM orders WHERE id = 900');
    check('total 805.000 -> 520.000', Number(o.total_amount) === 520000, o.total_amount);
    check('entry bordir ikut dibuang', !o.embroidery_details || JSON.parse(o.embroidery_details).length === 0, o.embroidery_details);
    check('penanda bordir dimatikan', o.has_bordir_nama === false && o.bordir_status === null, [o.has_bordir_nama, o.bordir_status]);
    const h = holdAktif();
    check('tahanan tinggal 2 varian (Ally dilepas)', h.length === 2 && !h.some(x => x.product_id === 2), h);
    check('riwayat mencatat penghapusan', /Hapus item: Ally/.test(one(`SELECT note FROM order_photos WHERE order_id = 900`).note));

    group('6. Penolakan hapus');
    seed();
    await hapus(92); await hapus(93);
    r = await hapus(91);
    check('item terakhir -> 400', r.status === 400, r.body);
    check('item terakhir tetap ada', many('SELECT id FROM order_items WHERE order_id = 900').length === 1);
    seed({ status: 'paid' });
    r = await hapus(93);
    check('pesanan sudah dibayar -> 400', r.status === 400, r.body);
    seed({ dp: 700000 });
    r = await hapus(92);
    check('DP melebihi total baru -> 400', r.status === 400, r.body);
    check('baris tidak terhapus', many('SELECT id FROM order_items WHERE order_id = 900').length === 3);
    seed();
    r = await api('DELETE', '/api/orders/900/items/9999');
    check('item tak dikenal -> 404', r.status === 404, r.body);

    group('7. Jadikan Free & batal free');
    seed();
    const free92 = (fields, token) => api('PUT', '/api/orders/900/items/92',
        { product_id: 2, color: 'charcoal-grey', variant_type: 'panjang', size: 'L', quantity: 1, ...fields }, token);
    r = await free92({ is_bonus: 'true' }, STAF);
    check('staf non-admin -> 403', r.status === 403, r.body);
    r = await free92({ is_bonus: 'true', custom_price: 100000 });
    check('free + harga khusus -> 400', r.status === 400, r.body);
    r = await free92({ is_bonus: 'true' });
    check('200', r.status === 200, r.body);
    let b = one('SELECT price, is_bonus, bordir_nama FROM order_items WHERE id = 92');
    check('baris Rp 0, is_bonus, bordir tetap', Number(b.price) === 0 && b.is_bonus === true && b.bordir_nama === true, b);
    check('total 805.000 -> 520.000', Number(one('SELECT total_amount FROM orders WHERE id = 900').total_amount) === 520000);
    check('riwayat mencatat FREE', /dijadikan FREE/.test(one(`SELECT note FROM order_photos WHERE order_id = 900`).note));
    r = await free92({ is_bonus: 'true' });
    check('simpan lagi tanpa perubahan -> 400', r.status === 400, r.body);
    r = await free92({ is_bonus: 'false' });
    b = one('SELECT price, is_bonus FROM order_items WHERE id = 92');
    check('batal free: harga katalog 265.000 + nama 20.000', r.status === 200 && Number(b.price) === 285000 && b.is_bonus === false, [r.body, b]);
    r = await free92({ is_bonus: 'false' }, STAF);
    check('staf kirim status yang sama (tidak mengubah free) tetap boleh ubah lain', r.status === 400 && !/admin/.test(JSON.stringify(r.body)), r.body);

    finish();
}
run().catch(e => { console.error(e); process.exit(1); });
