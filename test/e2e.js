'use strict';
// اختبار شامل للواجهة في متصفح حقيقي (Chromium) مع محاكاة قارئ الباركود.
// التشغيل: NODE_PATH=<مسار node_modules> node test/e2e.js   (يحتاج playwright)
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { PosDB } = require('../src/db');
const { createHandlers } = require('../src/handlers');

const OUT = process.env.SHOTS || path.join(__dirname, 'shots');
fs.mkdirSync(OUT, { recursive: true });

(async () => {
  const db = new PosDB(':memory:');
  const admin = { id: 1, name: 'المدير', role: 'admin' };
  db.seedDemo(admin);
  let session = null;
  const printed = [];
  const { invoke } = createHandlers(db, {
    getSession: () => session, setSession: (s) => { session = s; },
    printHTML: async (html) => { printed.push(html); },
    listPrinters: async () => [{ name: 'XP-80C', isDefault: true }],
    saveText: async (n, t) => { fs.writeFileSync(path.join(OUT, n), t); return path.join(OUT, n); },
    pickText: async () => null, pickSavePath: async () => null,
  });
  db.saveUser({ name: 'سارة', role: 'cashier', pin: '2222' });
  const milk = db.getByBarcode('6221000000019'); // أول منتج تجريبي
  const eanOf = (i) => require('../src/calc').ean13('622100000' + String(i).padStart(3, '0'));

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1366, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.exposeFunction('__rpc', (ch, args) => invoke(ch, args));
  await page.addInitScript(() => {
    window.api = { call: async (ch, ...a) => { const r = await window.__rpc(ch, a); if (!r.ok) throw new Error(r.error); return r.data; } };
  });
  await page.goto('file://' + path.join(__dirname, '..', 'src', 'renderer', 'index.html'));

  const scanCode = async (code) => { await page.keyboard.type(code, { delay: 6 }); await page.keyboard.press('Enter'); await page.waitForTimeout(120); };
  const txt = (sel) => page.locator(sel).innerText();
  let step = 0;
  const ok = (m) => console.log(`✔ ${++step}. ${m}`);

  // --- الدخول ---
  await page.screenshot({ path: path.join(OUT, '01-login.png') });
  await page.fill('#pin', '0000'); await page.keyboard.press('Enter');
  await page.waitForSelector('.toast.err'); ok('PIN غلط يترفض');
  await page.fill('#pin', '1234'); await page.keyboard.press('Enter');
  await page.waitForSelector('.pos'); ok('دخول المدير بالـ PIN');
  await page.waitForSelector('#sh-open');
  assert.match(await txt('#shiftbar'), /الوردية مقفولة/);
  await page.screenshot({ path: path.join(OUT, '01b-open-shift.png') });
  await page.fill('#sh-open', '200'); await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.modal'));
  assert.equal(db.currentShift().opening_cash, 200);
  assert.equal((await txt('#shiftbar')).trim(), '');
  ok('البيع بيطلب فتح الوردية الأول (رصيد افتتاح 200)');

  // --- مسح باركود ---
  const m1 = db.getByBarcode(eanOf(1));
  await scanCode(eanOf(1));
  assert.match(await txt('#last'), /لبن كامل الدسم/);
  assert.match(await txt('#last'), /42\.00/);
  assert.match(await txt('#last'), /لبن طازج معقم/);
  ok('المسح عرض الاسم والسعر والتفاصيل: ' + m1.name);
  await scanCode(eanOf(1));
  assert.equal(await page.locator('.line').count(), 1);
  assert.equal(await page.inputValue('.line input[data-bind=qty]'), '2');
  ok('مسح نفس الصنف مرتين زوّد الكمية لـ 2');
  assert.equal(await page.inputValue('#q'), '');
  ok('الأرقام ما فضلتش مكتوبة في خانة البحث');
  await scanCode(eanOf(5));
  await scanCode(eanOf(9));
  assert.equal(await page.locator('.line').count(), 3);
  assert.match(await txt('#t-total'), /42\.00\s*\*\s*2|^\s*[\d,.]+/);
  const expected = 42 * 2 + 14 + 8;
  assert.match(await txt('#t-total'), new RegExp(expected.toFixed(2).replace('.', '\\.')));
  ok(`إجمالي الفاتورة ${expected}`);

  // --- باركود مجهول ---
  await scanCode('9999999999994');
  assert.match(await txt('#last'), /غير موجود/);
  await page.waitForSelector('.modal');
  assert.match(await txt('.modal'), /إضافة صنف/);
  ok('باركود مجهول: رسالة + عرض إضافة صنف للمدير');
  await page.click('[data-act=quickAdd]');
  assert.equal(await page.inputValue('#f-barcode'), '9999999999994');
  await page.fill('#f-name', 'صنف جديد من المسح'); await page.fill('#f-price', '77.5'); await page.fill('#f-stock', '4');
  await page.click('[data-act=saveProduct]');
  await page.waitForSelector('.toast.ok'); await page.waitForFunction(() => !document.querySelector('.modal'));
  assert.equal(db.getByBarcode('9999999999994').price, 77.5);
  ok('إضافة صنف جديد بالباركود المجهول');
  await page.waitForTimeout(300);
  await scanCode('9999999999994');
  assert.equal(await page.locator('.line').count(), 4);
  ok('الصنف الجديد اتباع بالمسح');
  await page.click('.line:first-child [data-act=rm]');

  // --- كتابة يدوية بطيئة لباركود (مش قارئ) ---
  await page.fill('#q', '');
  await page.focus('#q');
  await page.keyboard.type(eanOf(2), { delay: 140 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(250);
  assert.equal(await page.locator('.line').count(), 4);
  ok('كتابة الباركود يدوياً (بطيئة) + Enter بتشتغل برضه');

  // --- بحث بالاسم + اختيار بالضغط ---
  await page.fill('#q', 'مكرونة');
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.tile').count(), 1);
  await page.click('.tile'); await page.fill('#q', ''); await page.waitForTimeout(300);
  ok('البحث بالاسم وإضافة صنف بالضغط عليه');
  await page.screenshot({ path: path.join(OUT, '02-pos.png') });

  // --- خصم ---
  await page.fill('#disc', '10'); await page.selectOption('#dtype', 'pct');
  const subtotal = Number((await txt('#t-sub')).replace(/,/g, ''));
  const total = Number((await txt('#t-total')).match(/[\d,]+\.\d\d/)[0].replace(/,/g, ''));
  assert.equal(total, Math.round(subtotal * 0.9 * 100) / 100);
  ok(`خصم 10% صحيح (${subtotal} → ${total})`);

  // --- دفع كاش وتأكيد ---
  await page.keyboard.press('F9');
  await page.waitForSelector('#recv');
  await page.click('[data-act=quickAmt]:last-child');
  const chgTxt = await txt('#chg');
  assert.match(chgTxt, /الباقي/);
  await page.screenshot({ path: path.join(OUT, '03-pay.png') });
  await page.click('[data-act=confirmPay]');
  await page.waitForSelector('text=تمت العملية');
  await page.waitForTimeout(150);
  const inv = db.listInvoices({ limit: 1 })[0];
  assert.equal(inv.status, 'paid'); assert.equal(inv.number, 1); assert.equal(inv.total, total);
  assert.equal(db.getByBarcode(eanOf(1)).stock, 58); // 60 - 2
  assert.equal(printed.length, 1); assert.ok(printed[0].includes('لبن كامل الدسم'));
  ok('الدفع: فاتورة #1 اتسجلت، المخزون نقص، والطباعة اتبعتت');
  await page.screenshot({ path: path.join(OUT, '04-done.png') });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.modal').count(), 0);
  assert.equal(await page.locator('.line').count(), 0);
  ok('Enter بيقفل شاشة النجاح ويبدأ فاتورة جديدة');
  // --- عرض على صنف: كان/دلوقتي ---
  {
    const p2 = db.getByBarcode(eanOf(2)); const was = p2.price; const now = was - 5;
    db.saveProduct({ ...p2, sale_price: now, sale_from: '', sale_to: '' }, admin);
    await scanCode(eanOf(2));
    assert.equal(await page.locator('#last s.was').count(), 1);
    assert.match(await txt('#last'), new RegExp(now.toFixed(2).replace('.', '\\.')));
    assert.match(await txt('.line'), new RegExp(now.toFixed(2).replace('.', '\\.')));
    await page.screenshot({ path: path.join(OUT, '04b-offer.png') });
    await page.click('[data-act=clearCart]');
    db.saveProduct({ ...p2, sale_price: '' }, admin);
    ok(`العرض: كان ${was} ودلوقتي ${now} ظهر في بطاقة المسح والسلة`);
  }
  // --- شاشة العروض: عرض الجمعة والسبت فقط ---
  {
    await page.click('nav [data-v=offers]');
    await page.waitForSelector('[data-act=offerNew]');
    await page.click('[data-act=offerNew]');
    await page.fill('#op-q', 'شيبسي');
    await page.waitForSelector('[data-act=offerPick]');
    await page.click('[data-act=offerPick] >> nth=0');
    await page.waitForSelector('#f-sale');
    await page.fill('#f-sale', '12');
    await page.click('[data-act=daysPreset][data-v="5,6"]');
    assert.equal(await page.locator('.sd:checked').count(), 2);
    await page.screenshot({ path: path.join(OUT, '04c-offers-form.png') });
    await page.click('[data-act=offerSave]');
    await page.waitForSelector('table.t td:has-text("الجمعة")');
    assert.match(await txt('#main'), /الجمعة/);
    await page.screenshot({ path: path.join(OUT, '04d-offers-list.png') });
    const ch = db.listProducts({ q: 'شيبسي' })[0]; assert.equal(ch.sale_days, '5,6'); assert.equal(ch.sale_price, 12);
    await page.click('nav [data-v=pos]');
    await page.waitForSelector('.pos');
    ok('شاشة العروض: عرض بأيام الجمعة والسبت اتحفظ');
  }

  // --- استيراد مشتريات من ملف Excel ---
  {
    const milk = db.getByBarcode(eanOf(1)); const before = milk.stock;
    await page.click('nav [data-v=purchases]');
    await page.waitForSelector('#imp-file', { state: 'attached' });
    await page.setInputFiles('#imp-file', path.join(__dirname, 'fixtures', 'purchase.xlsx'));
    await page.waitForSelector('#imp-body tr[data-i]');
    assert.equal(await page.locator('#imp-body tr[data-i]').count(), 6);
    assert.match(await txt('#imp-sum'), /3 صف فيه أخطاء|فيه 3/);
    await page.screenshot({ path: path.join(OUT, '05a-import-preview.png') });
    // الصف الأول لازم يتعرف عليه كصنف موجود
    assert.match(await txt('#imp-st0'), /موجود/);
    assert.equal(await page.isDisabled('#imp-save'), true);
    // أصلح الصف اللي من غير اسم بإيدي، واحذف الباقي
    await page.fill('[data-i="3"][data-f="name"]', 'مكرونة بالصلصة 500 جم'); await page.keyboard.press('Tab');
    await page.waitForFunction(() => !document.querySelector('#imp-st3').textContent.includes('اسم الصنف ناقص'));
    await page.click('[data-act=impDropBad]');
    await page.waitForFunction(() => document.querySelectorAll('#imp-body tr[data-i]').length === 4);
    assert.equal(await page.isDisabled('#imp-save'), false);
    await page.fill('#imp-supplier', 'شركة الأمل'); await page.check('#imp-gen');
    await page.screenshot({ path: path.join(OUT, '05b-import-ready.png') });
    await page.click('#imp-save');
    await page.waitForSelector('#imp-body', { state: 'detached' });
    assert.equal(db.getByBarcode(eanOf(1)).stock, before + 24);
    const np = db.getByBarcode('62210000000991'); assert.equal(np.stock, 48); assert.equal(np.price, 12); assert.equal(np.category, 'سناكس'); assert.match(np.details, /100 جم/);
    const nb = db.listProducts({ q: 'عصير مانجو' })[0]; assert.equal(nb.stock, 12); assert.match(nb.barcode, /^2\d{12}$/);
    assert.equal(db.listProducts({ q: 'مكرونة بالصلصة' })[0].stock, 10);
    ok('استيراد Excel: معاينة، تصليح صف، حفظ: المخزون زاد (لبن +24، أصناف جديدة 3)');
    await page.click('nav [data-v=pos]');
    await page.waitForSelector('.pos');
  }

  // --- طلب مفتوح + مطبخ ---
  await page.fill('#table', 'طاولة 7');
  await scanCode(eanOf(8)); await scanCode(eanOf(8));
  await page.click('[data-act=toKitchen]');
  await page.waitForSelector('.toast.ok');
  const open = db.openOrders();
  assert.equal(open.length, 1); assert.equal(open[0].table_label, 'طاولة 7'); assert.equal(open[0].kitchen_status, 'new');
  ok('طلب طاولة 7 اتحفظ واتبعت للمطبخ');
  await page.click('[data-v=orders]');
  await page.waitForSelector('.cards');
  await page.screenshot({ path: path.join(OUT, '05-orders.png') });
  await page.click('[data-act=otab][data-t=kitchen]');
  await page.waitForSelector('[data-act=kstatus]');
  await page.screenshot({ path: path.join(OUT, '06-kitchen.png') });
  await page.click('[data-act=kstatus]'); await page.waitForTimeout(300);
  assert.equal(db.kitchenQueue()[0].kitchen_status, 'preparing');
  ok('المطبخ: تغيير الحالة لقيد التحضير');
  await page.click('[data-act=otab][data-t=open]');
  await page.click('[data-act=openOrder]');
  await page.waitForSelector('.pos');
  assert.equal(await page.inputValue('#table'), 'طاولة 7');
  assert.equal(await page.locator('.line').count(), 1);
  await page.keyboard.press('F9'); await page.waitForSelector('[data-act=pickMethod]');
  await page.click('[data-m=card]'); await page.click('[data-act=confirmPay]');
  await page.waitForSelector('text=تمت العملية');
  assert.equal(db.listInvoices({ status: 'paid' }).length, 2);
  assert.equal(db.getInvoice(open[0].id).status, 'paid');
  ok('فتح الطلب المحفوظ ودفعه بالكارت');
  await page.keyboard.press('Enter');

  // --- استعلام السعر ---
  await page.click('[data-v=price]');
  await page.waitForSelector('#pq');
  await scanCode(eanOf(6));
  assert.match(await txt('#pc-out'), /زيت عباد الشمس/);
  assert.match(await txt('#pc-out'), /85\.00/);
  assert.match(await txt('#pc-out'), /زيت طعام/);
  await page.screenshot({ path: path.join(OUT, '07-pricecheck.png') });
  ok('استعلام السعر بالمسح: الاسم والسعر والتفاصيل');

  // --- المنتجات: مسح باركود يفتح الصنف للتعديل ---
  await page.click('[data-v=products]');
  await page.waitForSelector('#plist table');
  await scanCode(eanOf(3));
  await page.waitForSelector('.modal');
  assert.equal(await page.inputValue('#f-name'), 'زبادي 105 جم');
  await page.screenshot({ path: path.join(OUT, '08-product-form.png') });
  await page.fill('#f-price', '10'); await page.click('[data-act=saveProduct]');
  await page.waitForSelector('.toast.ok'); await page.waitForFunction(() => !document.querySelector('.modal'));
  assert.equal(db.getByBarcode(eanOf(3)).price, 10);
  ok('شاشة المنتجات: المسح فتح الصنف وتعديل السعر اتحفظ');

  // --- المخزون ---
  await page.click('[data-v=stock]');
  await page.waitForSelector('#slist table');
  await page.screenshot({ path: path.join(OUT, '09-stock.png') });
  await scanCode(eanOf(12)); // صابون: مخزون 3 وحد الطلب 6
  await page.waitForSelector('#a-mode');
  await page.selectOption('#a-mode', 'set'); await page.fill('#a-val', '24'); await page.fill('#a-reason', 'جرد');
  await page.click('[data-act=saveAdjust]'); await page.waitForSelector('.toast.ok'); await page.waitForFunction(() => !document.querySelector('.modal'));
  assert.equal(db.getByBarcode(eanOf(12)).stock, 24);
  ok('جرد المخزون بالمسح (تعيين الكمية)');

  // --- المشتريات ---
  await page.click('[data-v=purchases]');
  await page.waitForSelector('#pur-q');
  const stockBefore = db.getByBarcode(eanOf(1)).stock;
  await scanCode(eanOf(1));
  await page.waitForSelector('[data-pur=qty]');
  await page.fill('[data-pur=qty]', '10'); await page.fill('[data-pur=cost]', '37'); await page.press('[data-pur=cost]', 'Tab');
  assert.equal(await txt('#pl-after-0'), String(stockBefore + 10));
  assert.match(await txt('#pur-total'), /370\.00/);
  await page.fill('#pur-supplier', 'مورد الألبان'); await page.check('#pur-drawer');
  await page.screenshot({ path: path.join(OUT, '09b-purchase.png') });
  await page.click('[data-act=savePurchase]');
  await page.waitForFunction(() => document.body.innerText.includes('اتسجلت فاتورة شراء'));
  assert.equal(db.getByBarcode(eanOf(1)).stock, stockBefore + 10);
  assert.equal(db.getByBarcode(eanOf(1)).cost, 37);
  ok(`المشتريات: مسح الصنف + 10 قطع = المخزون اتزاد من ${stockBefore} لـ ${stockBefore + 10} لوحده`);
  await scanCode('8888888888885');
  await page.waitForSelector('#f-name');
  await page.fill('#f-name', 'صنف جاي من المورد'); await page.fill('#f-price', '20'); await page.click('[data-act=saveProduct]');
  await page.waitForSelector('[data-pur=qty]');
  assert.match(await txt('#pur-lines'), /صنف جاي من المورد/);
  ok('صنف جديد أثناء الشراء: اتسجل واتضاف لفاتورة الشراء');
  await page.click('[data-act=purRm]');

  // --- التقارير ---
  await page.click('[data-v=reports]');
  await page.waitForSelector('.kpis');
  assert.match(await txt('.kpis'), /2/); await page.screenshot({ path: path.join(OUT, '10-reports.png'), fullPage: true });
  page.once('dialog', (d) => d.accept('اختبار'));
  await page.click('[data-act=voidInv]');
  await page.waitForTimeout(400);
  assert.equal(db.listInvoices({ status: 'void' }).length, 1);
  ok('التقارير + إلغاء فاتورة');
  await page.click('[data-act=exportSales]'); await page.waitForSelector('.toast.ok');
  const csvFile = fs.readdirSync(OUT).find((f) => /^sales_.*\.csv$/.test(f));
  assert.ok(fs.readFileSync(path.join(OUT, csvFile), 'utf8').includes('رقم الفاتورة'));
  ok('تصدير المبيعات CSV');

  // --- الإعدادات والموظفين ---
  await page.click('[data-v=settings]'); await page.waitForSelector('#s-store_name');
  await page.fill('#s-store_name', 'سوبرماركت النور'); await page.fill('#s-tax_rate', '14');
  await page.click('[data-act=saveSettings]'); await page.waitForSelector('.toast.ok');
  assert.equal(db.getSettings().tax_rate, '14');
  await page.screenshot({ path: path.join(OUT, '11-settings.png') });
  ok('حفظ الإعدادات (ضريبة 14%)');
  await page.click('[data-v=staff]'); await page.waitForSelector('table.t');
  await page.screenshot({ path: path.join(OUT, '12-staff.png') });

  // --- الكاشير: صلاحيات محدودة ---
  await page.click('[data-act=logout]'); await page.waitForSelector('.login');
  await page.click('[data-act=pickUser]:has-text("سارة")');
  for (const k of '2222') await page.click(`[data-act=pad][data-k="${k}"]`);
  await page.click('[data-act=pad][data-k="✓"]');
  await page.waitForSelector('.pos');
  const navs = await page.locator('nav button').allInnerTexts();
  assert.deepEqual(navs, ['الكاشير', 'استعلام سعر', 'الطلبات والمطبخ', 'الوردية والخزنة']);
  ok('الكاشير مايشوفش المنتجات/التقارير/الموظفين/الإعدادات: ' + navs.join('، '));
  await scanCode(eanOf(1));
  await page.keyboard.press('F9'); await page.waitForSelector('#recv');
  await page.click('[data-act=confirmPay]'); await page.waitForSelector('text=تمت العملية');
  const last = db.listInvoices({ limit: 1 })[0];
  assert.match(last.total.toFixed(2), /^(42\.00|47\.88)$/);
  assert.match(printed.at(-1), /سوبرماركت النور/);
  ok(`الكاشير باع بنجاح (إجمالي ${last.total} شامل الضريبة 14%)`);
  await page.screenshot({ path: path.join(OUT, '13-cashier.png') });

  // --- تقفيل الكاشير ---
  await page.keyboard.press('Enter'); await page.waitForFunction(() => !document.querySelector('.modal'));
  await page.click('[data-v=shift]'); await page.waitForSelector('[data-act=closeShiftModal]');
  const sh = db.shiftSummary(db.currentShift().id);
  const fmt = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  assert.match(await txt('main'), new RegExp(fmt(sh.expected_cash).replace('.', '\\.')));
  assert.equal(sh.cash_out, 370);    // مشتريات اتدفعت من الدرج
  await page.screenshot({ path: path.join(OUT, '14-shift.png') });
  await page.click('[data-act=closeShiftModal]'); await page.waitForSelector('#cl-counted');
  await page.fill('#cl-counted', String(sh.expected_cash - 5));
  assert.match(await txt('#cl-diff'), /عجز 5\.00/);
  await page.screenshot({ path: path.join(OUT, '15-close-shift.png') });
  await page.click('[data-act=doCloseShift]'); await page.waitForSelector('text=تم تقفيل الوردية');
  const closed = db.listShifts()[0];
  assert.equal(closed.status, 'closed'); assert.equal(closed.difference, -5); assert.equal(closed.expected_cash, sh.expected_cash);
  await page.waitForTimeout(150);
  assert.ok(printed.at(-1).includes('تقفيل الوردية') && printed.at(-1).includes('عجز 5.00'));
  await page.screenshot({ path: path.join(OUT, '16-shift-result.png') });
  ok(`تقفيل الكاشير: المتوقع ${sh.expected_cash} والمعدود ${sh.expected_cash - 5} → عجز 5 (والتقرير اتطبع)`);
  await page.click('[data-act=afterClose]');
  await page.click('[data-v=pos]'); await page.waitForSelector('#shiftbar .lastcard.err');
  ok('بعد التقفيل البيع بيتقفل لحد ما تتفتح وردية جديدة');

  assert.deepEqual(errors, [], 'أخطاء في الكونسول:\n' + errors.join('\n'));
  ok('مفيش أخطاء JavaScript في الكونسول');
  await browser.close();
  console.log(`\nكل الاختبارات نجحت (${step} خطوة). لقطات الشاشة في: ${OUT}`);
})().catch((e) => { console.error('\n✘ فشل:', e); process.exit(1); });
