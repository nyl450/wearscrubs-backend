// ═══════════════════════════════════════════════════════════════════════════════
// UJI OTOMATIS — POST /api/orders/:id/add-bordir untuk pesanan BELUM dibayar
//
//   Jalankan:  node test/run-all.js add-bordir-unpaid
//
// Latar (James, 1 Des 2026): admin lupa menginput bordir saat membuat pesanan.
// Sebelumnya endpoint ini hanya menerima pesanan yang sudah dibayar (alur
// selisih), jadi pesanan belum bayar tidak punya jalan sama sekali.
//
// Yang dijaga: bordir masuk ke TAGIHAN UTAMA (bukan selisih), status pesanan
// tidak berubah, diskon persen ikut naik, dan alur selisih pesanan lunas tidak
// rusak (tambahan kedua tidak boleh me-reset selisih yang sudah dibayar).
// ═══════════════════════════════════════════════════════════════════════════════
const jwt = require('jsonwebtoken');
const { boot, one, many, none, check, group, finish } = require('./_bootstrap');

const PORT = 4752;
const BASE = `http://localhost:${PORT}`;
const TOKEN = jwt.sign({ id: 1, username: 'harness', role: 'admin' }, 'harness_secret', { expiresIn: '1h' });

async function addBordir(orderId, items) {
    const res = await fetch(`${BASE}/api/orders/${orderId}/add-bordir`, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
    });
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = text; }
    return { status: res.status, body };
}
const embOf = (id) => { const r = one(`SELECT embroidery_details FROM orders WHERE id = ${id}`).embroidery_details; try { return r ? JSON.parse(r) : []; } catch { return []; } };

function seed({ pct = 0, disc = 0, paid = false, addDue = 0 } = {}) {
    none(`DELETE FROM order_items; DELETE FROM order_photos; DELETE FROM orders; DELETE FROM inventory; DELETE FROM products;`);
    none(`
    INSERT INTO products (id, sku, name, category, price, price_by_type, cogs_default, is_active) VALUES
      (1, 'TAY', 'Taylor', 'tops', 270000, '{"pendek":270000,"panjang":290000}', 120000, TRUE),
      (3, 'DYL', 'Dylan',  'pants', 240000, NULL, 110000, TRUE);
    INSERT INTO inventory (product_id, size, color, variant_type, stock) VALUES
      (1, 'L', 'turquoise', 'pendek', 5), (1, 'L', 'turquoise', 'panjang', 5), (3, 'XL', 'black', 'straight', 5);
    INSERT INTO orders (id, order_code, customer_name, customer_phone, customer_address, total_amount,
                        payment_status, order_status, shipping_cost, order_source,
                        discount_percent, discount_amount, additional_amount_due) VALUES
      (800, 'WS-TEST-800', 'Uji', '0811', 'Alamat', ${290000 + 240000 - disc + 10000},
       '${paid ? 'paid' : 'pending'}', '${paid ? 'confirmed' : 'waiting_payment'}', 10000, 'whatsapp', ${pct}, ${disc}, ${addDue});
    INSERT INTO order_items (id, order_id, product_id, size, color, variant_type, quantity, price, bordir_nama, bordir_logo) VALUES
      (81, 800, 1, 'L', 'turquoise', 'panjang', 1, 290000, FALSE, FALSE),
      (82, 800, 3, 'XL', 'black', 'straight', 1, 240000, FALSE, FALSE);
    `);
}
const nama = (extra = {}) => ({ item_id: 81, bordir_nama: true, nama_text: 'drg. Fara', nama_color: 'Putih', nama_pos: 'kanan', nama_price: 20000, ...extra });

async function run() {
    await boot(PORT);
    for (let i = 0; i < 6; i++) { try { none(`ALTER TABLE orders DROP CONSTRAINT orders_constraint_${i}`); } catch (e) {} }

    group('1. Pesanan belum dibayar: bordir masuk tagihan utama');
    seed();
    let r = await addBordir(800, [nama()]);
    check('200 + mode unpaid', r.status === 200 && r.body.mode === 'unpaid', r.body);
    let o = one('SELECT * FROM orders WHERE id = 800');
    check('total 540.000 -> 560.000', Number(o.total_amount) === 560000, o.total_amount);
    check('tidak ada selisih', Number(o.additional_amount_due || 0) === 0, o.additional_amount_due);
    check('status pesanan tetap waiting_payment', o.order_status === 'waiting_payment', o.order_status);
    check('bordir_status pending', o.bordir_status === 'pending', o.bordir_status);
    check('has_bordir_nama nyala', o.has_bordir_nama === true);
    const it = one('SELECT * FROM order_items WHERE id = 81');
    check('harga baris + 20.000', Number(it.price) === 310000 && it.bordir_nama === true, [it.price, it.bordir_nama]);
    const e = embOf(800);
    check('entry bordir tercatat dgn label & variant', e.length === 1 && e[0].item_label === 'Taylor (turquoise, L)' && e[0].variant_type === 'panjang', e);
    check('riwayat dicatat', /Tambah bordir \(belum bayar\)/.test(one(`SELECT note FROM order_photos WHERE order_id = 800`).note));

    group('2. Diskon persen murni ikut naik');
    seed({ pct: 10, disc: 53000 });
    r = await addBordir(800, [nama()]);
    o = one('SELECT * FROM orders WHERE id = 800');
    check('diskon 53.000 -> 55.000', Number(o.discount_amount) === 55000, o.discount_amount);
    check('total = 550.000 - 55.000 + 10.000', Number(o.total_amount) === 505000, o.total_amount);

    group('3. Penolakan');
    seed();
    r = await addBordir(800, [{ item_id: 82, bordir_nama: true, nama_text: 'x', nama_price: 20000 }]);
    check('celana -> 400', r.status === 400, r.body);
    await addBordir(800, [nama()]);
    r = await addBordir(800, [nama()]);
    check('item yang sudah berbordir -> 400', r.status === 400, r.body);
    // Dua baris berlabel sama (Taylor turquoise L pendek & panjang): bordir keduanya tak bisa dibedakan
    seed();
    none(`INSERT INTO order_items (id, order_id, product_id, size, color, variant_type, quantity, price, bordir_nama, bordir_logo)
          VALUES (83, 800, 1, 'L', 'turquoise', 'pendek', 1, 270000, FALSE, FALSE)`);
    r = await addBordir(800, [nama(), nama({ item_id: 83, nama_text: 'drg. Lain' })]);
    check('dua baris label kembar, nama beda -> 409', r.status === 409, r.body);
    check('tidak ada yang tersimpan', embOf(800).length === 0);

    group('3b. Logo untuk baju yang sudah ada namanya');
    seed();
    await addBordir(800, [nama()]);
    const logo = (extra = {}) => ({ item_id: 81, bordir_logo: true, logo_color: 'Putih', logo_pos: 'kiri', logo_price: 30000, ...extra });
    r = await addBordir(800, [nama({ nama_text: 'lain' })]);
    check('nama dobel -> 400', r.status === 400, r.body);
    r = await addBordir(800, [logo({ logo_pos: 'kanan' })]);
    check('logo di posisi yang dipakai nama -> 400', r.status === 400, r.body);
    r = await addBordir(800, [logo()]);
    check('logo ditambah -> 200', r.status === 200, r.body);
    let it2 = one('SELECT * FROM order_items WHERE id = 81');
    check('nama tetap, logo nyala, harga 310.000 + 30.000', it2.bordir_nama === true && Number(it2.bordir_nama_price) === 20000
        && it2.bordir_logo === true && Number(it2.price) === 340000, it2);
    check('entry bordir jadi 2', embOf(800).length === 2);
    check('total 590.000', Number(one('SELECT total_amount FROM orders WHERE id = 800').total_amount) === 590000);

    group('3c. Item FREE: bordir ikut gratis');
    seed();
    none(`UPDATE order_items SET is_bonus = TRUE, price = 0 WHERE id = 81; UPDATE orders SET total_amount = 250000 WHERE id = 800`);
    r = await addBordir(800, [logo()]);
    check('200 walau tambahan Rp 0', r.status === 200, r.body);
    it2 = one('SELECT * FROM order_items WHERE id = 81');
    check('harga baris tetap 0, harga bordir tercatat', Number(it2.price) === 0 && Number(it2.bordir_logo_price) === 30000, it2);
    check('total tetap 250.000', Number(one('SELECT total_amount FROM orders WHERE id = 800').total_amount) === 250000);

    group('3d. Baju kembar (label sama) yang sudah bernama');
    seed();
    none(`INSERT INTO order_items (id, order_id, product_id, size, color, variant_type, quantity, price, bordir_nama, bordir_nama_price, bordir_logo, is_bonus)
          VALUES (83, 800, 1, 'L', 'turquoise', 'panjang', 1, 310000, TRUE, 20000, FALSE, FALSE);
          UPDATE order_items SET bordir_nama = TRUE, bordir_nama_price = 20000, price = 310000 WHERE id = 81;
          UPDATE orders SET embroidery_details = '[{"type":"nama","item_label":"Taylor (turquoise, L)","value":"A","position":"kanan"},{"type":"nama","item_label":"Taylor (turquoise, L)","value":"B","position":"kanan"}]' WHERE id = 800`);
    r = await addBordir(800, [logo()]);
    check('logo cuma ke satu kembar -> 409', r.status === 409, r.body);
    r = await addBordir(800, [logo(), logo({ item_id: 83, logo_color: 'Hitam' })]);
    check('logo kembar beda warna -> 409', r.status === 409, r.body);
    r = await addBordir(800, [logo(), logo({ item_id: 83 })]);
    check('logo sama persis ke kedua kembar -> 200', r.status === 200, r.body);
    check('entry jadi 4', embOf(800).length === 4);

    group('4. Pesanan lunas: alur selisih tetap, tambahan kedua ditolak');
    seed({ paid: true });
    r = await addBordir(800, [nama()]);
    o = one('SELECT * FROM orders WHERE id = 800');
    check('mode paid + selisih 20.000', r.body.mode === 'paid' && Number(o.additional_amount_due) === 20000, [r.body, o.additional_amount_due]);
    seed({ paid: true, addDue: 20000 });
    none(`UPDATE orders SET additional_paid_at = NOW() WHERE id = 800`);
    r = await addBordir(800, [nama()]);
    check('sudah pernah tambah (meski lunas) -> 400', r.status === 400, r.body);
    check('selisih lunas tidak ter-reset', one('SELECT additional_paid_at FROM orders WHERE id = 800').additional_paid_at !== null);

    finish();
}
run().catch(e => { console.error(e); process.exit(1); });
