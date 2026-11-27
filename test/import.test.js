'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PosDB } = require('../src/db');
const { createHandlers } = require('../src/handlers');
const SI = require('../src/smartimport');
const { readXlsx } = require('../src/xlsx');

const admin = { id: 1, name: 'المدير', role: 'admin' };
const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n));
const mk = () => { const db = new PosDB(':memory:'); db.setSettings({ require_shift: '0' }); return db; };

test('أرقام: عربي وفواصل وعملات', () => {
  assert.equal(SI.toNumber('٤٨'), 48); assert.equal(SI.toNumber('٨٫٥'), 8.5); assert.equal(SI.toNumber('36,5'), 36.5);
  assert.equal(SI.toNumber('1,250'), 1250); assert.equal(SI.toNumber('12 ج.م'), 12); assert.ok(Number.isNaN(SI.toNumber('abc'))); assert.ok(Number.isNaN(SI.toNumber('')));
});

test('قارئ xlsx حقيقي (عربي + أكتر من صفحة)', () => {
  const sheets = readXlsx(fx('purchase.xlsx'));
  assert.equal(sheets.length, 2); assert.equal(sheets[0].name, 'فاتورة المورد');
  assert.equal(sheets[0].rows[1][1], 'اسم المنتج');
});

test('تعرّف تلقائي على الأعمدة رغم صف عنوان فوق الجدول', () => {
  const rows = readXlsx(fx('purchase.xlsx'))[0].rows;
  const lay = SI.detectLayout(rows);
  assert.equal(lay.headerRow, 1); assert.equal(lay.guessed, false);
  assert.deepEqual(lay.cols, ['barcode', 'name', 'weight', 'qty', 'cost', 'price', 'category']);
});

test('عناوين إنجليزي', () => {
  const rows = readXlsx(fx('english.xlsx'))[0].rows;
  const lay = SI.detectLayout(rows);
  assert.deepEqual(lay.cols, ['barcode', 'name', 'qty', 'cost', 'price']);
});

test('تخمين الأعمدة من المحتوى لو مفيش عناوين', () => {
  const rows = [['6221000000010', 'شاي ليبتون 100 جم', '12', '30', '38'], ['6221000000024', 'سكر 1 كجم', '5', '20', '25'], ['6221000000031', 'ملح 500 جم', '9', '4', '6']];
  const lay = SI.detectLayout(rows);
  assert.equal(lay.guessed, true); assert.equal(lay.headerRow, -1);
  assert.deepEqual(lay.cols, ['barcode', 'name', 'qty', 'cost', 'price']);
});

test('تحليل الملف: مطابقة ومشاكل', () => {
  const db = mk();
  db.saveProduct({ barcode: '6221000000010', name: 'لبن جهينة', price: 40, cost: 35, stock: 10 }, admin);
  const h = createHandlers(db, { getSession: () => admin, setSession() {} });
  return h.invoke('import:parse', ['purchase.xlsx', fx('purchase.xlsx').toString('base64')]).then((r) => {
    assert.ok(r.ok, r.error);
    const it = r.data.items;
    assert.equal(it.length, 6);
    assert.equal(it[0].match.name, 'لبن جهينة');                       // مطابق بالباركود
    assert.equal(it[1].barcode, '62210000000991'); assert.equal(it[1].qty, 48); assert.equal(it[1].cost, 8.5); // أرقام عربي
    assert.equal(it[1].match, null);
    assert.equal(it[2].barcode, ''); assert.ok(it[2].issues.some((x) => /من غير باركود/.test(x.msg)));
    assert.ok(it[3].issues.some((x) => x.level === 'error' && /اسم/.test(x.msg)));
    assert.ok(it[4].issues.some((x) => x.level === 'error' && /أكبر من صفر/.test(x.msg)));
    assert.ok(it[4].issues.some((x) => /أقل من سعر الشراء/.test(x.msg)));
    assert.ok(it[5].issues.some((x) => x.level === 'error' && /الكمية/.test(x.msg)));
    assert.equal(it[1].weight, '100 جم');
  });
});

test('حفظ: أصناف جديدة + إضافة كمية على الصنف الموجود', () => {
  const db = mk();
  const id = db.saveProduct({ barcode: '111', name: 'شاي', price: 15, cost: 10, stock: 10 }, admin);
  const items = SI.checkItems(db, [
    { row: 1, barcode: '111', name: 'شاي', qty: 10, cost: 11, price: 15 },
    { row: 2, barcode: '222', name: 'سكر 1 كجم', qty: 5, cost: 20, price: 25, category: 'بقالة', weight: '1 كجم' },
    { row: 3, barcode: '', name: 'عصير', qty: 3, cost: 4, price: 6 },
  ]);
  const r = SI.saveImport(db, { items, supplier: 'الأمل', gen_barcodes: true }, admin);
  assert.equal(r.created, 2);
  assert.equal(db.getByBarcode('111').stock, 20, '10 + 10 على نفس الصنف');
  assert.equal(db.getByBarcode('111').cost, 11, 'آخر سعر شراء');
  const s = db.getByBarcode('222'); assert.equal(s.stock, 5); assert.equal(s.category, 'بقالة'); assert.match(s.details, /1 كجم/);
  const j = db.listProducts({ q: 'عصير' })[0]; assert.equal(j.stock, 3); assert.match(j.barcode, /^2\d{12}$/, 'باركود داخلي اتولّد');
  assert.equal(db.listPurchases({ limit: 5 })[0].supplier, 'الأمل');
});

test('حفظ بيرفض الصفوف اللي فيها أخطاء ومبيحفظش حاجة', () => {
  const db = mk();
  const items = [{ row: 1, barcode: '1', name: 'أ', qty: 2, cost: 1, price: 2 }, { row: 2, barcode: '2', name: '', qty: 1, cost: 1, price: 2 }];
  assert.throws(() => SI.saveImport(db, { items }, admin), /أول صف: 2/);
  assert.equal(db.listProducts({}).length, 0);
});

test('صنف مكرر في الملف: ينشأ مرة واحدة والكميات تتجمع', () => {
  const db = mk();
  const items = SI.checkItems(db, [{ row: 1, barcode: '9', name: 'ب', qty: 2, cost: 1, price: 3 }, { row: 2, barcode: '9', name: 'ب', qty: 3, cost: 1, price: 3 }]);
  SI.saveImport(db, { items }, admin);
  assert.equal(db.getByBarcode('9').stock, 5); assert.equal(db.listProducts({}).length, 1);
});

test('تحديث سعر البيع للأصناف الموجودة عند الطلب', () => {
  const db = mk();
  db.saveProduct({ barcode: '5', name: 'ج', price: 10, cost: 5, stock: 0 }, admin);
  const items = SI.checkItems(db, [{ row: 1, barcode: '5', name: 'ج', qty: 1, cost: 6, price: 12 }]);
  const r = SI.saveImport(db, { items, update_price: true }, admin);
  assert.equal(r.updated_price, 1); assert.equal(db.getByBarcode('5').price, 12);
});

test('CSV بيشتغل برضه', () => {
  const csv = Buffer.from('الباركود,الاسم,الكمية,سعر الشراء,سعر البيع\n123,لبن,4,10,15\n');
  const sheets = SI.parseFile('x.csv', csv);
  const lay = SI.detectLayout(sheets[0].rows);
  assert.deepEqual(lay.cols, ['barcode', 'name', 'qty', 'cost', 'price']);
});
