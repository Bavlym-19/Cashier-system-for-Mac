'use strict';
const fs = require('node:fs');
const { receiptHTML, shiftHTML } = require('./receipt');

// كل قنوات الاتصال بين الواجهة والنظام. main.js يسجلها في Electron،
// والاختبارات تستخدم نفس الدوال مباشرة.
// env: { getSession, setSession, printHTML(html, printer), listPrinters(), saveText(name, text), pickText(), pickSavePath(name) }
function createHandlers(db, env) {
  const H = {};
  const def = (name, fn, opts = {}) => { H[name] = { fn, admin: !!opts.admin, auth: opts.auth !== false }; };
  const me = () => env.getSession();

  // الدخول
  def('auth:users', () => db.loginList(), { auth: false });
  def('auth:login', (userId, pin) => { const u = db.login(userId, pin); env.setSession(u); return u; }, { auth: false });
  def('auth:logout', () => { env.setSession(null); return true; }, { auth: false });
  def('auth:me', () => me() || null, { auth: false });

  // الإعدادات
  def('settings:get', () => db.getSettings());
  def('settings:set', (o) => db.setSettings(o), { admin: true });

  // المنتجات والمخزون
  def('products:list', (o) => db.listProducts(o));
  def('products:byBarcode', (code) => db.getByBarcode(code));
  def('products:categories', () => db.categories());
  def('products:save', (p) => db.saveProduct(p, me()), { admin: true });
  def('products:archive', (id) => db.archiveProduct(id), { admin: true });
  def('products:adjust', (id, o) => db.adjustStock(id, o, me()), { admin: true });
  def('products:movements', (o) => db.listMovements(o), { admin: true });
  def('products:seedDemo', () => db.seedDemo(me()), { admin: true });
  def('products:exportCSV', async () => env.saveText('products.csv', db.productsCSV()), { admin: true });
  def('products:importCSV', async () => {
    const text = await env.pickText();
    return text == null ? null : db.importProductsCSV(text, me());
  }, { admin: true });

  // الفواتير والطلبات
  def('invoices:save', (d) => db.saveInvoice(d, me()));
  def('invoices:get', (id) => db.getInvoice(id));
  def('invoices:list', (o) => db.listInvoices(o), { admin: true });
  def('invoices:void', (id, reason) => db.voidInvoice(id, reason, me()), { admin: true });
  def('invoices:openOrders', () => db.openOrders());
  def('invoices:sendKitchen', (id) => db.sendToKitchen(id));
  def('invoices:kitchenQueue', () => db.kitchenQueue());
  def('invoices:kitchenStatus', (id, s) => db.setKitchenStatus(id, s));

  // المشتريات
  def('purchases:save', (d) => db.savePurchase(d, me()), { admin: true });
  def('purchases:list', (o) => db.listPurchases(o), { admin: true });
  def('purchases:get', (id) => db.getPurchase(id), { admin: true });
  def('purchases:void', (id, reason) => db.voidPurchase(id, reason, me()), { admin: true });
  def('purchases:suppliers', () => db.suppliers(), { admin: true });
  // استيراد ذكي من Excel/CSV
  const SI = require('./smartimport');
  def('import:parse', (name, b64, sheet = 0) => {
    const sheets = SI.parseFile(String(name || ''), Buffer.from(String(b64 || ''), 'base64'));
    const i = Math.min(Math.max(Number(sheet) || 0, 0), sheets.length - 1);
    const rows = sheets[i].rows;
    if (!rows.length) throw new Error('الملف فاضي');
    const lay = SI.detectLayout(rows);
    return { sheets: sheets.map((s) => ({ name: s.name, rows: s.rows.length })), sheet: i, rows, headerRow: lay.headerRow, cols: lay.cols, guessed: lay.guessed, items: SI.analyze(db, rows, lay.headerRow, lay.cols) };
  }, { admin: true });
  def('import:build', (rows, headerRow, cols) => SI.analyze(db, rows, headerRow, cols), { admin: true });
  def('import:check', (items) => SI.checkItems(db, items), { admin: true });
  def('import:save', (d) => SI.saveImport(db, d, me()), { admin: true });

  // الوردية والخزنة
  def('shifts:current', () => {
    const cur = db.currentShift();
    const st = db.getSettings();
    return { shift: cur ? db.shiftSummary(cur.id) : null, last_counted: db.lastCountedCash(), required: st.require_shift === '1', blind: st.blind_close === '1' };
  });
  def('shifts:open', (d) => db.openShift(d || {}, me()));
  def('shifts:close', (d) => db.closeShift(d || {}, me()));
  def('shifts:cashMove', (d) => db.addCashMove(d || {}, me()));
  def('shifts:get', (id) => db.shiftSummary(id), { admin: true });
  def('shifts:list', (o) => db.listShifts(o), { admin: true });

  // الربط بالسيرفر
  def('sync:status', () => ({ ...(env.sync ? env.sync.status() : db.syncInfo()), default_url: env.defaultServerUrl || '' }));
  def('sync:activate', async (url, code, name) => {
    if (!env.sync) throw new Error('المزامنة غير متاحة');
    const info = await env.sync.activate(url, code, name);
    env.setSession(null);          // الموظفين اتغيّروا: لازم تسجيل دخول من جديد
    return info;
  }, { admin: true });
  def('sync:now', async () => (env.sync ? env.sync.syncOnce() : db.syncInfo()));
  def('sync:unlink', () => { db.unlinkDevice(); env.setSession(null); return true; }, { admin: true });

  // الطباعة
  def('print:shift', async (id) => {
    const s = db.shiftSummary(id);
    if (!s) throw new Error('الوردية غير موجودة');
    await env.printHTML(shiftHTML(s, db.getSettings()), db.getSettings().printer_name);
    return true;
  });
  def('print:invoice', async (id) => {
    const inv = db.getInvoice(id);
    if (!inv) throw new Error('الفاتورة غير موجودة');
    await env.printHTML(receiptHTML(inv, db.getSettings()), db.getSettings().printer_name);
    return true;
  });
  def('print:printers', async () => env.listPrinters());

  // التقارير
  def('reports:summary', (from, to) => db.report(from, to), { admin: true });
  def('reports:exportSales', async (from, to) => env.saveText(`sales_${from}_${to}.csv`, db.salesCSV(from, to)), { admin: true });

  // الموظفون
  def('users:list', () => db.listUsers(), { admin: true });
  def('users:save', (u) => db.saveUser(u), { admin: true });

  // نسخة احتياطية
  def('db:backup', async () => {
    const f = await env.pickSavePath(`pos-backup-${new Date().toISOString().slice(0, 10)}.db`);
    if (!f) return null;
    try { fs.unlinkSync(f); } catch { /* الملف غير موجود */ }
    return db.backupTo(f);
  }, { admin: true });

  // العمليات اللي بتغيّر بيانات لازم تتبعت للسيرفر قريباً
  const KICK = new Set(['invoices:save', 'invoices:void', 'products:save', 'products:archive', 'products:adjust', 'products:importCSV', 'products:seedDemo', 'purchases:save', 'purchases:void', 'import:save', 'shifts:close']);

  // تنفيذ مع فحص الصلاحيات (يُرجع {ok, data} أو {ok:false, error})
  async function invoke(channel, args = []) {
    try {
      const h = H[channel];
      if (!h) throw new Error('أمر غير معروف');
      const s = me();
      if (h.auth && !s) throw new Error('سجّل الدخول أولاً');
      if (h.admin && s?.role !== 'admin') throw new Error('الصلاحية للمدير فقط');
      const data = await h.fn(...args);
      if (KICK.has(channel)) env.sync?.kick();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  }

  return { H, invoke, channels: Object.keys(H) };
}

module.exports = { createHandlers };
