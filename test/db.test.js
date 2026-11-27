'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PosDB, parseCSV } = require('../src/db');
const { createHandlers } = require('../src/handlers');
const { calcTotals, ean13 } = require('../src/calc');
const { receiptHTML } = require('../src/receipt');

const admin = { id: 1, name: 'المدير', role: 'admin' };
const fresh = () => { const d = new PosDB(':memory:'); d.setSettings({ require_shift: '0' }); return d; };

test('calcTotals: ضريبة شاملة وغير شاملة وخصم', () => {
  const lines = [{ qty: 2, price: 50 }, { qty: 1, price: 14.5 }];
  assert.deepEqual(calcTotals(lines), { subtotal: 114.5, discount: 0, tax: 0, total: 114.5 });
  const inc = calcTotals([{ qty: 1, price: 114 }], { taxRate: 14, pricesIncludeTax: true });
  assert.equal(inc.total, 114); assert.equal(inc.tax, 14);
  const exc = calcTotals([{ qty: 1, price: 100 }], { taxRate: 14, pricesIncludeTax: false });
  assert.equal(exc.total, 114); assert.equal(exc.tax, 14);
  assert.equal(calcTotals([{ qty: 1, price: 200 }], { discount: 10, discountType: 'pct' }).total, 180);
  assert.equal(calcTotals([{ qty: 1, price: 50 }], { discount: 999 }).total, 0); // الخصم لا يتعدى المجموع
});

test('ean13 يحسب رقم التحقق صح', () => {
  assert.equal(ean13('400638133393'), '4006381333931'); // مثال معروف
  assert.equal(ean13('590123412345'), '5901234123457');
});

test('تسجيل الدخول بالـ PIN', () => {
  const db = fresh();
  const [u] = db.loginList();
  assert.equal(db.login(u.id, '1234').role, 'admin');
  assert.throws(() => db.login(u.id, '0000'), /غير صحيح/);
  assert.equal(JSON.stringify(db.listUsers()).includes('pin_hash'), false);
});

test('منتج: باركود فريد، مخزون افتتاحي، بحث بالباركود', () => {
  const db = fresh();
  const id = db.saveProduct({ barcode: '6221000000017', name: 'لبن', price: 42, cost: 36, stock: 10, min_stock: 3, details: 'طازج' }, admin);
  assert.equal(db.getByBarcode('6221000000017').name, 'لبن');
  assert.equal(db.getByBarcode('6221000000017').details, 'طازج');
  assert.throws(() => db.saveProduct({ barcode: '6221000000017', name: 'تاني', price: 1 }, admin), /مستخدم/);
  assert.equal(db.listMovements({ productId: id })[0].reason, 'رصيد افتتاحي');
  db.saveProduct({ id, barcode: '6221000000017', name: 'لبن معدل', price: 45 }, admin); // تعديل بنفس الباركود مسموح
  assert.equal(db.getByBarcode('6221000000017').price, 45);
  db.archiveProduct(id);
  assert.equal(db.getByBarcode('6221000000017'), null);
  db.saveProduct({ barcode: '6221000000017', name: 'بديل', price: 1 }, admin); // الباركود اتحرر بعد الأرشفة
});

test('بيع: خصم مخزون، ترقيم، باقي الكاش، وإلغاء يرجّع المخزون', () => {
  const db = fresh();
  const a = db.saveProduct({ barcode: '1', name: 'أ', price: 10, cost: 6, stock: 5 }, admin);
  const b = db.saveProduct({ barcode: '2', name: 'ب', price: 20.5, cost: 12, stock: 5 }, admin);
  const inv = db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 2 }, { product_id: b, qty: 1 }], discount: 0.5, method: 'cash', amount_paid: 50 }, admin);
  assert.equal(inv.number, 1);
  assert.equal(inv.total, 40);
  assert.equal(inv.change_due, 10);
  assert.equal(db.get('SELECT stock FROM products WHERE id = ?', a).stock, 3);
  assert.equal(db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }] }, admin).number, 2);
  db.voidInvoice(inv.id, 'غلط', admin);
  assert.equal(db.get('SELECT stock FROM products WHERE id = ?', a).stock, 4);
  assert.equal(db.getInvoice(inv.id).status, 'void');
  assert.throws(() => db.voidInvoice(inv.id, '', admin), /ملغية/);
});

test('بيع: رفض فاتورة فاضية أو دفع ناقص أو مخزون غير كافي (لما الإعداد مقفول)', () => {
  const db = fresh();
  const a = db.saveProduct({ name: 'أ', price: 10, stock: 1 }, admin);
  assert.throws(() => db.saveInvoice({ status: 'paid', items: [] }, admin), /فارغة/);
  assert.throws(() => db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], method: 'cash', amount_paid: 5 }, admin), /أقل/);
  db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 3 }], method: 'cash', amount_paid: 30 }, admin); // مسموح افتراضياً
  assert.equal(db.get('SELECT stock FROM products WHERE id = ?', a).stock, -2);
  db.setSettings({ allow_negative_stock: '0' });
  assert.throws(() => db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], method: 'card' }, admin), /الكمية المتاحة/);
  // فشل الفاتورة ما يسيبش أثر (rollback)
  assert.equal(db.get("SELECT COUNT(*) n FROM invoices WHERE status = 'open'").n, 0);
});

test('صلاحيات الكاشير: السعر والخصم', () => {
  const db = fresh();
  const cashier = { id: 2, name: 'ك', role: 'cashier' };
  db.run("INSERT INTO users(name, pin_hash, salt, role) VALUES ('ك','x','y','cashier')");
  const a = db.saveProduct({ name: 'أ', price: 100, stock: 10 }, admin);
  assert.throws(() => db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1, price: 50 }] }, cashier), /للمدير/);
  assert.throws(() => db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], discount: 30 }, cashier), /أقصى خصم/);
  assert.equal(db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], discount: 20, method: 'card' }, cashier).total, 80);
  db.setSettings({ cashier_edit_price: '1' });
  assert.equal(db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1, price: 50 }], method: 'card' }, cashier).total, 50);
});

test('الطلبات المفتوحة والمطبخ', () => {
  const db = fresh();
  const a = db.saveProduct({ name: 'شاي', price: 10, stock: 100 }, admin);
  const o = db.saveInvoice({ status: 'open', table_label: 'طاولة 5', items: [{ product_id: a, qty: 2 }] }, admin);
  assert.equal(o.status, 'open'); assert.equal(o.number, null);
  assert.equal(db.get('SELECT stock FROM products WHERE id = ?', a).stock, 100); // لا خصم قبل الدفع
  db.sendToKitchen(o.id);
  assert.equal(db.kitchenQueue()[0].items[0].qty, 2);
  db.setKitchenStatus(o.id, 'preparing'); db.setKitchenStatus(o.id, 'ready');
  assert.equal(db.kitchenQueue()[0].kitchen_status, 'ready');
  const paid = db.saveInvoice({ id: o.id, status: 'paid', table_label: 'طاولة 5', items: [{ product_id: a, qty: 3 }], method: 'wallet' }, admin);
  assert.equal(paid.id, o.id); assert.equal(paid.total, 30);
  assert.equal(db.get('SELECT stock FROM products WHERE id = ?', a).stock, 97);
  assert.throws(() => db.saveInvoice({ id: o.id, status: 'paid', items: [{ product_id: a, qty: 1 }] }, admin), /مغلقة/);
  db.setKitchenStatus(o.id, 'served');
  assert.equal(db.kitchenQueue().length, 0);
});

test('التقارير', () => {
  const db = fresh();
  const a = db.saveProduct({ name: 'أ', price: 100, cost: 60, stock: 10, min_stock: 8 }, admin);
  db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 2 }], method: 'cash', amount_paid: 200 }, admin);
  const v = db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], method: 'card' }, admin);
  db.voidInvoice(v.id, 'x', admin);
  const today = new Date().toISOString().slice(0, 10);
  const r = db.report('2000-01-01', '2999-12-31');
  assert.equal(r.count, 1); assert.equal(r.total, 200); assert.equal(r.cost, 120); assert.equal(r.profit, 80);
  assert.equal(r.voided.n, 1);
  assert.equal(r.topProducts[0].qty, 2);
  assert.equal(r.byMethod[0].method, 'cash');
  assert.equal(r.lowStock.length, 1);
  assert.equal(r.inventoryValue, 8 * 60); // 10 - 2 مباعة (الفاتورة الملغية رجعت للمخزون)
  assert.ok(db.salesCSV('2000-01-01', '2999-12-31').startsWith('﻿'));
  assert.equal(db.report('2000-01-01', '2000-01-02').count, 0);
  assert.ok(today);
});

test('استيراد CSV (عربي/إنجليزي، فاصلة منقوطة، أرقام عربية، تحديث بالباركود)', () => {
  const db = fresh();
  const csv = '﻿الباركود;الاسم;السعر;الكمية;التصنيف\n111;"سكر ""ممتاز""";٣٢٫٥;١٠;بقالة\n222;زيت;85;5;بقالة\n;بدون سعر;abc;1;x\n';
  const r1 = db.importProductsCSV(csv, admin);
  assert.deepEqual([r1.added, r1.updated, r1.skipped], [2, 0, 1]);
  assert.equal(db.getByBarcode('111').name, 'سكر "ممتاز"');
  assert.equal(db.getByBarcode('111').price, 32.5);
  const r2 = db.importProductsCSV('barcode,name,price,stock\n111,سكر جديد,40,3\n', admin);
  assert.equal(r2.updated, 1);
  assert.equal(db.getByBarcode('111').price, 40);
  assert.equal(db.getByBarcode('111').stock, 3);
  assert.throws(() => db.importProductsCSV('a,b\n1,2', admin), /الاسم والسعر/);
  // تصدير ثم استيراد يحافظ على البيانات
  const db2 = fresh();
  db2.importProductsCSV(db.productsCSV(), admin);
  assert.equal(db2.getByBarcode('222').name, 'زيت');
  assert.deepEqual(parseCSV('a,"b,c"\n1,2').at(0), ['a', 'b,c']);
});

test('حماية CSV من حقن المعادلات', () => {
  const db = fresh();
  db.saveProduct({ name: '=HYPERLINK("http://x")', price: 1 }, admin);
  assert.ok(db.productsCSV().includes("'=HYPERLINK"));
});

test('الموظفون: لازم يفضل مدير، والـ PIN 4-8 أرقام', () => {
  const db = fresh();
  assert.throws(() => db.saveUser({ id: 1, name: 'المدير', role: 'cashier' }), /مدير واحد/);
  assert.throws(() => db.saveUser({ name: 'س', role: 'cashier', pin: '12' }), /4 إلى 8/);
  const id = db.saveUser({ name: 'سارة', role: 'cashier', pin: '5555' });
  assert.equal(db.login(id, '5555').name, 'سارة');
  db.saveUser({ id, name: 'سارة', role: 'cashier', active: false });
  assert.equal(db.loginList().some((u) => u.id === id), false);
});

test('handlers: فحص الصلاحيات', async () => {
  const db = fresh();
  let session = null;
  const printed = [];
  const { invoke } = createHandlers(db, {
    getSession: () => session, setSession: (s) => { session = s; },
    printHTML: async (html) => printed.push(html), listPrinters: async () => [],
  });
  assert.equal((await invoke('products:list')).ok, false);                 // لازم تسجل دخول
  assert.equal((await invoke('nope')).ok, false);
  const users = (await invoke('auth:users')).data;
  assert.equal((await invoke('auth:login', [users[0].id, '9999'])).ok, false);
  assert.equal((await invoke('auth:login', [users[0].id, '1234'])).ok, true);
  const cid = (await invoke('users:save', [{ name: 'ك', role: 'cashier', pin: '2222' }])).data;
  await invoke('auth:logout');
  assert.equal((await invoke('auth:login', [cid, '2222'])).ok, true);
  assert.equal((await invoke('products:save', [{ name: 'x', price: 1 }])).ok, false);   // للمدير فقط
  assert.equal((await invoke('reports:summary', ['2000-01-01', '2999-12-31'])).ok, false);
  assert.equal((await invoke('products:list')).ok, true);
});

test('الإيصال: يهرّب HTML ويعرض الباقي', () => {
  const db = fresh();
  const a = db.saveProduct({ name: '<b>x</b>', price: 10, stock: 5 }, admin);
  const inv = db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], method: 'cash', amount_paid: 20 }, admin);
  const html = receiptHTML(inv, db.getSettings());
  assert.ok(!html.includes('<b>x</b>'));
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(html.includes('10.00'));
});

test('نسخة احتياطية', () => {
  const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-'));
  const db = new PosDB(path.join(dir, 'a.db'));
  db.saveProduct({ name: 'ز', price: 5, barcode: '9' }, admin);
  const out = db.backupTo(path.join(dir, 'b.db'));
  db.close();
  const copy = new PosDB(out);
  assert.equal(copy.getByBarcode('9').name, 'ز');
  copy.close();
});

test('طلب مفتوح: الكاشير يقدر يدفع بالسعر القديم المسجل حتى لو سعر الصنف اتغير', () => {
  const db = fresh();
  const cashier = { id: 2, name: 'ك', role: 'cashier' };
  db.run("INSERT INTO users(name, pin_hash, salt, role) VALUES ('ك','x','y','cashier')");
  const a = db.saveProduct({ name: 'أ', price: 100, stock: 10 }, admin);
  const o = db.saveInvoice({ status: 'open', items: [{ product_id: a, qty: 1 }] }, cashier);
  db.saveProduct({ id: a, name: 'أ', price: 120 }, admin);
  const paid = db.saveInvoice({ id: o.id, status: 'paid', items: [{ product_id: a, qty: 1, price: 100 }], method: 'card' }, cashier);
  assert.equal(paid.total, 100);
  // لكن مينفعش يحط سعر تاني غير القديم والحالي
  const o2 = db.saveInvoice({ status: 'open', items: [{ product_id: a, qty: 1 }] }, cashier);
  assert.throws(() => db.saveInvoice({ id: o2.id, status: 'paid', items: [{ product_id: a, qty: 1, price: 50 }], method: 'card' }, cashier), /للمدير/);
});

// ================= المشتريات =================
test('مشتريات: الكمية بتتضاف على نفس الصنف تلقائياً وبتتسجل في حركة المخزون', () => {
  const db = fresh();
  const a = db.saveProduct({ barcode: '100', name: 'كومبو', price: 50, cost: 30, stock: 10 }, admin);
  const p = db.savePurchase({ supplier: 'مورد 1', items: [{ product_id: a, qty: 10, cost: 32 }] }, admin);
  assert.equal(p.number, 1); assert.equal(p.total, 320);
  assert.equal(db.getByBarcode('100').stock, 20);   // 10 + 10
  assert.equal(db.getByBarcode('100').cost, 32);    // اتحدّث لآخر سعر شراء
  assert.equal(db.listMovements({ productId: a })[0].reason, 'شراء #1');
  db.savePurchase({ items: [{ product_id: a, qty: 5 }] }, admin);   // من غير سعر: يستخدم التكلفة الحالية
  assert.equal(db.getByBarcode('100').stock, 25);
  assert.equal(db.getByBarcode('100').cost, 32);
  db.savePurchase({ items: [{ product_id: a, qty: 1, cost: 99 }], update_cost: false }, admin);
  assert.equal(db.getByBarcode('100').cost, 32);                    // ما اتغيرتش
  assert.deepEqual(db.suppliers(), ['مورد 1']);
  assert.throws(() => db.savePurchase({ items: [] }, admin), /فاضية/);
  assert.throws(() => db.savePurchase({ items: [{ product_id: a, qty: 1, cost: -5 }] }, admin), /سعر الشراء/);
});

test('مشتريات: إلغاء الفاتورة بيرجّع الكمية، والتقرير بيحسب المشتريات', () => {
  const db = fresh();
  const a = db.saveProduct({ name: 'أ', price: 10, cost: 5, stock: 3 }, admin);
  const p = db.savePurchase({ items: [{ product_id: a, qty: 7, cost: 5 }] }, admin);
  assert.equal(db.get('SELECT stock FROM products WHERE id = ?', a).stock, 10);
  assert.equal(db.report('2000-01-01', '2999-12-31').purchases.total, 35);
  db.voidPurchase(p.id, 'غلط', admin);
  assert.equal(db.get('SELECT stock FROM products WHERE id = ?', a).stock, 3);
  assert.equal(db.report('2000-01-01', '2999-12-31').purchases.total, 0);
  assert.throws(() => db.voidPurchase(p.id, '', admin), /ملغية/);
});

// ================= الوردية والخزنة =================
test('وردية: مبيعات كاش وكارت، إيداع وسحب، والمتوقع في الدرج', () => {
  const db = fresh();
  const a = db.saveProduct({ name: 'أ', price: 100, cost: 60, stock: 50 }, admin);
  db.setSettings({ require_shift: '1' });
  assert.throws(() => db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }] }, admin), /افتح الوردية/);
  db.openShift({ opening_cash: 200 }, admin);
  assert.throws(() => db.openShift({ opening_cash: 0 }, admin), /مفتوحة بالفعل/);
  db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], method: 'cash', amount_paid: 100 }, admin);   // 100 كاش
  db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 2 }], method: 'cash', amount_paid: 500 }, admin);   // 200 كاش (الباقي 300 مش بيدخل الدرج)
  db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], method: 'card' }, admin);                      // كارت
  db.addCashMove({ type: 'out', amount: 40, reason: 'مصروف نظافة' }, admin);
  db.addCashMove({ type: 'in', amount: 10, reason: 'فكة' }, admin);
  const s = db.shiftSummary(db.currentShift().id);
  assert.equal(s.cash_sales, 300); assert.equal(s.card_sales, 100);
  assert.equal(s.cash_out, 40); assert.equal(s.cash_in, 10);
  assert.equal(s.expected_cash, 200 + 300 + 10 - 40);   // 470
  assert.equal(s.invoices_count, 3);
  assert.throws(() => db.closeShift({}, admin), /عديته/);
  const closed = db.closeShift({ counted_cash: 465, note: 'ناقص 5' }, admin);
  assert.equal(closed.status, 'closed'); assert.equal(closed.expected_cash, 470);
  assert.equal(closed.difference, -5);                  // عجز 5
  assert.equal(db.currentShift(), null);
  assert.equal(db.lastCountedCash(), 465);
  assert.throws(() => db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }] }, admin), /افتح الوردية/);
  assert.equal(db.listShifts().length, 1);
});

test('وردية: إلغاء فاتورة في نفس الوردية، ومرتجع نقدي من وردية قديمة، ومشتريات من الدرج', () => {
  const db = fresh();
  const a = db.saveProduct({ name: 'أ', price: 100, cost: 60, stock: 50 }, admin);
  db.setSettings({ require_shift: '1' });
  db.openShift({ opening_cash: 0 }, admin);
  const i1 = db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], method: 'cash', amount_paid: 100 }, admin);
  const i2 = db.saveInvoice({ status: 'paid', items: [{ product_id: a, qty: 1 }], method: 'cash', amount_paid: 100 }, admin);
  db.voidInvoice(i1.id, 'x', admin);                    // نفس الوردية: يتخصم من المبيعات
  assert.equal(db.shiftSummary(db.currentShift().id).expected_cash, 100);
  db.closeShift({ counted_cash: 100 }, admin);
  db.openShift({ opening_cash: 100 }, admin);
  db.voidInvoice(i2.id, 'مرتجع', admin);                // وردية تانية: مرتجع نقدي بيخرج من الدرج
  const s2 = db.shiftSummary(db.currentShift().id);
  assert.equal(s2.refunds, 100); assert.equal(s2.expected_cash, 0);
  // مشتريات مدفوعة من الدرج
  db.addCashMove({ type: 'in', amount: 500, reason: 'تغذية' }, admin);
  const pur = db.savePurchase({ items: [{ product_id: a, qty: 2, cost: 60 }], paid_from_drawer: true }, admin);
  assert.equal(db.shiftSummary(db.currentShift().id).expected_cash, 0 + 500 - 120);
  db.voidPurchase(pur.id, 'x', admin);                  // الفلوس ترجع للدرج
  assert.equal(db.shiftSummary(db.currentShift().id).expected_cash, 500);
  db.closeShift({ counted_cash: 500 }, admin);
  assert.throws(() => db.savePurchase({ items: [{ product_id: a, qty: 1 }], paid_from_drawer: true }, admin), /افتح الوردية/);
});

test('ترحيل: قاعدة بيانات قديمة (قبل الوردية) بتتفتح من غير فقد بيانات', () => {
  const os = require('node:os'); const path = require('node:path'); const fs = require('node:fs');
  const { DatabaseSync } = require('node:sqlite');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pos-old-')), 'old.db');
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, number INTEGER, status TEXT NOT NULL, created_at TEXT NOT NULL, paid_at TEXT,
    user_id INTEGER NOT NULL, table_label TEXT NOT NULL DEFAULT '', subtotal REAL NOT NULL DEFAULT 0, discount REAL NOT NULL DEFAULT 0, tax REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0, method TEXT NOT NULL DEFAULT '', amount_paid REAL NOT NULL DEFAULT 0, change_due REAL NOT NULL DEFAULT 0, kitchen_status TEXT,
    kitchen_sent_at TEXT, void_reason TEXT NOT NULL DEFAULT '', voided_at TEXT);
    INSERT INTO invoices(number, status, created_at, paid_at, user_id, total) VALUES (1, 'paid', '2026-01-01 10:00:00', '2026-01-01 10:00:00', 1, 55);`);
  raw.close();
  const db = new PosDB(file);
  assert.equal(db.get('SELECT total, shift_id FROM invoices WHERE id = 1').total, 55);
  assert.equal(db.get('SELECT shift_id FROM invoices WHERE id = 1').shift_id, null);
  db.close();
  new PosDB(file).close();   // فتحها مرتين مايكسرش
});

test('العروض: سعر العرض بيتطبق في الفترة وبيرجع للسعر العادي بعدها', () => {
  const db = fresh();
  const day = (n) => { const d = new Date(Date.now() + n * 864e5); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const id = db.saveProduct({ barcode: '777', name: 'عصير', price: 50, cost: 30, stock: 10, sale_price: 40 }, admin);
  assert.equal(db.getByBarcode('777').eff_price, 40);
  assert.equal(db.getByBarcode('777').price, 50, 'السعر العادي ما بيتغيرش');
  const i1 = db.saveInvoice({ status: 'paid', items: [{ product_id: id, qty: 2 }], method: 'cash', amount_paid: 80 }, admin);
  assert.equal(i1.total, 80);
  // عرض لسه ما بدأش
  db.saveProduct({ id, barcode: '777', name: 'عصير', price: 50, cost: 30, sale_price: 40, sale_from: day(2), sale_to: day(5) }, admin);
  assert.equal(db.getByBarcode('777').eff_price, 50);
  // عرض انتهى
  db.saveProduct({ id, barcode: '777', name: 'عصير', price: 50, cost: 30, sale_price: 40, sale_from: day(-5), sale_to: day(-1) }, admin);
  assert.equal(db.getByBarcode('777').on_sale, 0);
  // عرض شغال (بتاريخ)
  db.saveProduct({ id, barcode: '777', name: 'عصير', price: 50, cost: 30, sale_price: 35, sale_from: day(-1), sale_to: day(1) }, admin);
  assert.equal(db.getByBarcode('777').eff_price, 35);
  // إلغاء العرض
  db.saveProduct({ id, barcode: '777', name: 'عصير', price: 50, cost: 30, sale_price: '' }, admin);
  assert.equal(db.getByBarcode('777').eff_price, 50);
  // تحققات
  assert.throws(() => db.saveProduct({ id, name: 'عصير', price: 50, sale_price: 60 }, admin), /أقل من السعر/);
  assert.throws(() => db.saveProduct({ id, name: 'عصير', price: 50, sale_price: 40, sale_from: day(3), sale_to: day(1) }, admin), /قبل بدايته/);
  // الكاشير يبيع بسعر العرض بدون ما يتحسب تعديل سعر
  db.saveProduct({ id, barcode: '777', name: 'عصير', price: 50, cost: 30, sale_price: 40 }, admin);
  const cashier = { id: 2, name: 'ك', role: 'cashier' };
  assert.equal(db.saveInvoice({ status: 'paid', items: [{ product_id: id, qty: 1, price: 40 }], method: 'cash', amount_paid: 40 }, cashier).total, 40);
  assert.throws(() => db.saveInvoice({ status: 'paid', items: [{ product_id: id, qty: 1, price: 30 }], method: 'cash', amount_paid: 40 }, cashier), /للمدير/);
});

test('العروض بأيام الأسبوع: الجمعة والسبت بس', () => {
  const { saleActive } = require('../src/calc');
  const p = { price: 50, sale_price: 40, sale_days: '5,6', sale_from: '2026-11-01', sale_to: '2026-11-30' };
  assert.equal(saleActive(p, '2026-11-27'), true);   // جمعة
  assert.equal(saleActive(p, '2026-11-28'), true);   // سبت
  assert.equal(saleActive(p, '2026-11-26'), false);  // خميس
  assert.equal(saleActive(p, '2026-12-04'), false);  // جمعة بعد النهاية
  assert.equal(saleActive({ ...p, sale_days: '' }, '2026-11-26'), true);
  const db = fresh();
  const id = db.saveProduct({ barcode: '88', name: 'س', price: 10, sale_price: 8, sale_days: ['0', '3', '3', 'x'] }, admin);
  assert.equal(db.getByBarcode('88').sale_days, '0,3');
  assert.equal(db.listProducts({ onlySale: true }).length, 1);
});
