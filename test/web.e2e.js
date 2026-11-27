'use strict';
// اختبار صفحة المدير على شاشة موبايل (Chromium) مع سيرفر حقيقي وجهازين.
// التشغيل: NODE_PATH=<node_modules> SHOTS=/tmp/x node test/web.e2e.js
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');
const { PosDB } = require('../src/db');
const { SyncClient } = require('../src/sync');
const { ServerDB } = require('../server/db');
const { createApp } = require('../server/app');

const OUT = process.env.SHOTS || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const admin = { id: 1, name: 'المدير', role: 'admin' };
let n = 0; const ok = (m) => console.log(`✔ ${++n}. ${m}`);

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webe2e-'));
  const sdb = new ServerDB(path.join(dir, 's.db'));
  const t = sdb.createTenant({ name: 'سوبر ماركت النور', ownerName: 'أحمد', username: 'owner', password: 'secret12', pin: '4321', branchName: 'فرع المعادي' });
  sdb.setSettings(t.tenantId, { require_shift: '0', tax_rate: '0' });
  const b2 = sdb.addBranch(t.tenantId, 'فرع مدينة نصر');
  const server = createApp({ db: sdb, secret: 's', webDir: path.join(__dirname, '..', 'server', 'web'), log: () => {} }).server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;

  const link = async (branch, name) => {
    const db = new PosDB(':memory:'); const c = new SyncClient(db);
    await c.activate(url, sdb.createActivation(t.tenantId, branch, name).code, name); return { db, c };
  };
  const A = await link(t.branchId, 'كاشير 1'); const B = await link(b2, 'كاشير 2');
  const p1 = A.db.saveProduct({ barcode: '6221000000017', name: 'لبن جهينة 1 لتر', price: 42, cost: 36, stock: 30, min_stock: 5 }, admin);
  const p2 = A.db.saveProduct({ barcode: '6221000000024', name: 'أرز مصري 1 كجم', price: 35, cost: 28, stock: 6, min_stock: 5 }, admin);
  await A.c.syncOnce(); await B.c.syncOnce();
  A.db.openShift({ opening_cash: 100 }, admin);
  A.db.saveInvoice({ status: 'paid', items: [{ product_id: p1, qty: 3 }, { product_id: p2, qty: 2 }], method: 'cash', amount_paid: 200 }, admin);
  A.db.savePurchase({ supplier: 'شركة الأمل', items: [{ product_id: p1, qty: 10, cost: 36 }] }, admin);
  A.db.closeShift({ counted_cash: 290 }, admin);
  const p1b = B.db.getByBarcode('6221000000017').id;
  B.db.saveInvoice({ status: 'paid', items: [{ product_id: p1b, qty: 1 }], method: 'card' }, admin);
  await A.c.syncOnce(); await B.c.syncOnce();

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'], locale: 'ar-EG' });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message)); page.on('console', (m) => { if (m.type() === 'error' && !/401/.test(m.text())) errors.push(m.text()); });
  const shot = (name) => page.screenshot({ path: path.join(OUT, name + '.png') });

  await page.goto(url + '/');
  await page.waitForSelector('#u');
  await page.fill('#u', 'owner'); await page.fill('#p', 'غلط'); await page.click('[data-act=login]');
  await page.waitForSelector('.err'); ok('كلمة سر غلط بترفض');
  await page.fill('#p', 'secret12'); await page.click('[data-act=login]');
  await page.waitForSelector('.kpis'); await shot('w1-home');
  const kpi = await page.textContent('.kpis');
  assert.match(kpi, /2/); ok('الرئيسية: ' + kpi.replace(/\s+/g, ' ').slice(0, 80));
  assert.ok((await page.textContent('main')).includes('فرع مدينة نصر')); ok('ظهرت الفروع وإجمالي كل فرع');
  assert.ok((await page.textContent('main')).includes('أصناف قاربت'), 'low stock');

  await page.click('nav.bar a[href="#/invoices"]'); await page.waitForSelector('.it[data-act=invoice]');
  assert.equal(await page.locator('.it[data-act=invoice]').count(), 2); await shot('w2-invoices'); ok('قايمة الفواتير (من الجهازين)');
  await page.click('.it[data-act=invoice] >> nth=1'); await page.waitForSelector('.sheet table.mini'); await shot('w3-invoice'); ok('تفاصيل الفاتورة');
  await page.click('.sheet [data-act=closeSheet]');

  await page.click('nav.bar a[href="#/products"]'); await page.waitForSelector('.it[data-act=editProduct]'); await shot('w4-products');
  await page.click('.it[data-act=editProduct] >> nth=0'); await page.waitForSelector('#pf-name'); await shot('w5-product');
  await page.fill('#pf-price', '45'); await page.click('[data-act=saveProduct]'); await page.waitForSelector('.sheet', { state: 'detached' });
  await A.c.syncOnce();
  assert.equal(A.db.getByBarcode('6221000000024').price, 45); ok('تعديل السعر من الموبايل نزل على الكاشير');

  await page.click('[data-act=newProduct]'); await page.fill('#pf-name', 'شيبسي'); await page.fill('#pf-barcode', '999'); await page.fill('#pf-price', '10');
  await page.locator('.pf-stock').first().fill('12'); await page.click('[data-act=saveProduct]'); await page.waitForSelector('.sheet', { state: 'detached' });
  await B.c.syncOnce(); await A.c.syncOnce();
  assert.equal(A.db.getByBarcode('999').stock, 12); assert.equal(B.db.getByBarcode('999').stock, 0); ok('صنف جديد من الموبايل بمخزون لفرع واحد');

  // عرض من الموبايل ينزل على الكاشير
  await page.click('nav.bar a[href="#/products"]'); await page.waitForSelector('.it[data-act=editProduct]');
  await page.click('.it[data-act=editProduct] >> nth=0'); await page.waitForSelector('#pf-sale');
  const base = Number(await page.inputValue('#pf-price'));
  await page.fill('#pf-sale', String(base - 3)); await page.click('[data-act=saveProduct]'); await page.waitForSelector('.sheet', { state: 'detached' });
  await page.waitForSelector('.tag.ok:has-text("عرض")'); await shot('w5b-offer');
  await A.c.syncOnce();
  assert.equal(A.db.getByBarcode('6221000000024').eff_price, base - 3); ok('عرض من الموبايل نزل على الكاشير وبسعره الجديد');
  await page.click('nav.bar a[href="#/shifts"]'); await page.waitForSelector('.card .tag'); await shot('w6-shifts');
  assert.ok((await page.textContent('main')).includes('عجز')); ok('الورديات بتبيّن العجز');
  await page.click('nav.bar a[href="#/purchases"]'); await page.waitForSelector('.it'); assert.ok((await page.textContent('main')).includes('شركة الأمل')); ok('المشتريات');

  await page.click('nav.bar a[href="#/branches"]'); await page.waitForSelector('[data-act=newDevice]');
  page.once('dialog', (d) => d.accept('كاشير 3'));
  await page.click('[data-act=newDevice] >> nth=0'); await page.waitForSelector('.code'); await shot('w7-activation');
  const code = (await page.textContent('.code')).trim(); assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/); ok('كود تفعيل جهاز جديد ' + code);
  await page.click('.sheet [data-act=closeSheet]');

  await page.click('nav.bar a[href="#/staff"]'); await page.waitForSelector('[data-act=newUser]');
  await page.click('[data-act=newUser]'); await page.fill('#uf-name', 'سارة'); await page.fill('#uf-pin', '7777'); await page.click('[data-act=saveUser]');
  await page.waitForSelector('.sheet', { state: 'detached' }); await B.c.syncOnce();
  assert.ok(B.db.loginList().some((u) => u.name === 'سارة')); ok('كاشير جديد من الموبايل نزل على الجهاز'); await shot('w8-staff');

  await page.click('nav.bar a[href="#/settings"]'); await page.waitForSelector('#st-store_name');
  await page.fill('#st-store_name', 'النور ماركت'); await page.click('[data-act=saveSettings]'); await page.waitForSelector('#toast.ok');
  await A.c.syncOnce(); assert.equal(A.db.getSettings().store_name, 'النور ماركت'); ok('الإعدادات نزلت على الكاشير');

  const csv = await page.evaluate(async () => (await fetch('/api/m/export/sales.csv?from=2000-01-01&to=2100-01-01')).text());
  assert.ok(csv.includes('الإجمالي') && csv.split('\n').length >= 3); ok('تصدير CSV');

  await page.click('[data-act=logout]'); await page.waitForSelector('#u'); ok('تسجيل الخروج');
  assert.deepEqual(errors, [], errors.join('\n')); ok('مفيش أخطاء JavaScript');
  await browser.close(); server.closeAllConnections?.(); server.close();
  console.log('\nكل الاختبارات نجحت.');
})().catch((e) => { console.error(e); process.exit(1); });
