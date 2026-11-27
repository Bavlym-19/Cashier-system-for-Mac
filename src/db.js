'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const { round2, calcTotals, ean13, saleActive } = require('./calc');

const DEFAULT_SETTINGS = {
  store_name: 'اسم المحل',
  store_address: '',
  store_phone: '',
  receipt_footer: 'شكراً لزيارتكم',
  currency: 'ج.م',
  tax_rate: '0',
  prices_include_tax: '1',
  allow_negative_stock: '1',
  cashier_edit_price: '0',
  max_cashier_discount_pct: '20',
  printer_name: '',
  auto_print: '1',
  require_shift: '1',
  blind_close: '0',
};
const EDITABLE_SETTINGS = Object.keys(DEFAULT_SETTINGS);
// إعدادات خاصة بالجهاز نفسه (باقي الإعدادات بتيجي من السيرفر لما الجهاز يتربط)
const LOCAL_ONLY_SETTINGS = ['printer_name', 'auto_print'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','cashier')),
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  barcode TEXT,
  name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  stock REAL NOT NULL DEFAULT 0,
  min_stock REAL NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_products_barcode ON products(barcode) WHERE barcode IS NOT NULL AND active = 1;
CREATE INDEX IF NOT EXISTS ix_products_name ON products(name);
CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER,
  status TEXT NOT NULL CHECK (status IN ('open','paid','void')),
  created_at TEXT NOT NULL,
  paid_at TEXT,
  user_id INTEGER NOT NULL,
  table_label TEXT NOT NULL DEFAULT '',
  subtotal REAL NOT NULL DEFAULT 0,
  discount REAL NOT NULL DEFAULT 0,
  tax REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT '',
  amount_paid REAL NOT NULL DEFAULT 0,
  change_due REAL NOT NULL DEFAULT 0,
  kitchen_status TEXT,
  kitchen_sent_at TEXT,
  void_reason TEXT NOT NULL DEFAULT '',
  voided_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_invoices_paid_at ON invoices(paid_at);
CREATE TABLE IF NOT EXISTS invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  barcode TEXT,
  qty REAL NOT NULL,
  price REAL NOT NULL,
  cost REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_items_invoice ON invoice_items(invoice_id);
CREATE TABLE IF NOT EXISTS stock_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL,
  delta REAL NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  user_id INTEGER
);
CREATE INDEX IF NOT EXISTS ix_moves_product ON stock_movements(product_id);
CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT UNIQUE,
  number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','void')),
  created_at TEXT NOT NULL,
  user_id INTEGER NOT NULL,
  supplier TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  total REAL NOT NULL DEFAULT 0,
  paid_from_drawer INTEGER NOT NULL DEFAULT 0,
  shift_id INTEGER,
  void_reason TEXT NOT NULL DEFAULT '',
  voided_at TEXT
);
CREATE TABLE IF NOT EXISTS purchase_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  qty REAL NOT NULL,
  cost REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_pitems_purchase ON purchase_items(purchase_id);
CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  opened_at TEXT NOT NULL,
  opened_by INTEGER NOT NULL,
  opening_cash REAL NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  closed_at TEXT,
  closed_by INTEGER,
  close_note TEXT NOT NULL DEFAULT '',
  counted_cash REAL,
  expected_cash REAL,
  difference REAL,
  cash_sales REAL, card_sales REAL, wallet_sales REAL,
  cash_in REAL, cash_out REAL, refunds REAL,
  invoices_count INTEGER, voids_count INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_one_open_shift ON shifts(status) WHERE status = 'open';
CREATE TABLE IF NOT EXISTS cash_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid TEXT UNIQUE,
  shift_id INTEGER NOT NULL REFERENCES shifts(id),
  amount REAL NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  user_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_cash_moves_shift ON cash_moves(shift_id);
`;

function nowLocal(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const { hashPin, verifyPin } = require('./pin');

const AR_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const toNum = (v) => {
  if (v == null || v === '') return 0;
  const s = String(v).replace(/[٠-٩]/g, (d) => AR_DIGITS.indexOf(d)).replace('٫', '.').replace(/,/g, '').trim();
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};

function parseCSV(text) {
  text = String(text).replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0] || '';
  const count = (ch) => first.split(ch).length - 1;
  const delim = [',', ';', '\t'].sort((a, b) => count(b) - count(a))[0];
  const rows = [];
  let row = [];
  let cur = '';
  let q = false;
  const endRow = () => {
    row.push(cur);
    cur = '';
    if (row.some((x) => x.trim() !== '')) rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; } else q = false;
      } else cur += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cur); cur = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; endRow(); }
    else cur += c;
  }
  if (cur !== '' || row.length) endRow();
  return rows;
}

function toCSV(rows) {
  const cell = (v) => {
    let s = v == null ? '' : String(v);
    if (/^[=+\-@]/.test(s) && isNaN(Number(s))) s = "'" + s; // حماية من حقن معادلات الإكسل
    return /[",\n\r;]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

const CSV_HEADERS = {
  barcode: ['barcode', 'الباركود', 'باركود'],
  name: ['name', 'الاسم', 'اسم الصنف', 'الصنف'],
  price: ['price', 'السعر', 'سعر البيع'],
  cost: ['cost', 'التكلفة', 'سعر الشراء'],
  stock: ['stock', 'الكمية', 'المخزون', 'الرصيد'],
  min_stock: ['min_stock', 'حد الطلب', 'حد أدنى'],
  category: ['category', 'التصنيف', 'القسم'],
  details: ['details', 'التفاصيل', 'وصف'],
};

class PosDB {
  constructor(file = ':memory:') {
    this.file = file;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    this._migrate();
    this._seed();
  }

  close() { this.db.close(); }

  // ---------- أدوات داخلية ----------
  all(sql, ...p) { return this.db.prepare(sql).all(...p).map((r) => ({ ...r })); }
  get(sql, ...p) { const r = this.db.prepare(sql).get(...p); return r ? { ...r } : undefined; }
  run(sql, ...p) { const r = this.db.prepare(sql).run(...p); return { changes: Number(r.changes), id: Number(r.lastInsertRowid) }; }
  // معاملة تدعم التداخل (المستوى الأول BEGIN والباقي SAVEPOINT)
  tx(fn) {
    const depth = this._txDepth || 0;
    const sp = `sp_${depth}`;
    this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    this._txDepth = depth + 1;
    try {
      const r = fn();
      this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
      return r;
    } catch (e) {
      try { this.db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`); } catch { /* ignore */ }
      throw e;
    } finally {
      this._txDepth = depth;
    }
  }

  _addCol(table, col, def) {
    if (!this.all(`PRAGMA table_info(${table})`).some((c) => c.name === col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
  // يضيف الأعمدة الجديدة لقواعد البيانات القديمة بدون فقد أي بيانات
  _migrate() {
    this._addCol('invoices', 'shift_id', 'INTEGER');
    this._addCol('invoices', 'void_shift_id', 'INTEGER');
    this.db.exec('CREATE INDEX IF NOT EXISTS ix_invoices_shift ON invoices(shift_id)');
    // أعمدة المزامنة: معرّف فريد لكل سجل + علامات "اتبعت للسيرفر"
    for (const [t, c, d] of [
      ['users', 'uid', 'TEXT'], ['products', 'uid', 'TEXT'], ['products', 'dirty', 'INTEGER NOT NULL DEFAULT 1'],
      ['invoices', 'uid', 'TEXT'], ['invoices', 'label', 'TEXT'], ['invoices', 'synced', 'INTEGER NOT NULL DEFAULT 0'],
      ['stock_movements', 'uid', 'TEXT'], ['stock_movements', 'synced', 'INTEGER NOT NULL DEFAULT 0'],
      ['purchases', 'synced', 'INTEGER NOT NULL DEFAULT 0'], ['shifts', 'synced', 'INTEGER NOT NULL DEFAULT 0'],
      ['products', 'sale_price', 'REAL'], ['products', 'sale_from', 'TEXT'], ['products', 'sale_to', 'TEXT'], ['products', 'sale_days', 'TEXT'],
    ]) this._addCol(t, c, d);
    for (const t of ['users', 'products', 'invoices', 'stock_movements']) {
      this.db.exec(`UPDATE ${t} SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL`);
      this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_${t}_uid ON ${t}(uid)`);
    }
    this.db.exec("UPDATE invoices SET label = CAST(number AS TEXT) WHERE label IS NULL AND number IS NOT NULL");
    this.db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT)');
  }

  _seed() {
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      this.run('INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)', k, v);
    }
    this.run("INSERT OR IGNORE INTO settings(key, value) VALUES ('next_invoice_no', '1')");
    this.run("INSERT OR IGNORE INTO settings(key, value) VALUES ('next_purchase_no', '1')");
    if (!this.get('SELECT id FROM users LIMIT 1')) {
      const { hash, salt } = hashPin('1234');
      this.run("INSERT INTO users(uid, name, pin_hash, salt, role) VALUES (?, 'المدير', ?, ?, 'admin')", crypto.randomUUID(), hash, salt);
    }
  }

  // ---------- الإعدادات ----------
  getSettings() {
    const o = {};
    for (const r of this.all('SELECT key, value FROM settings')) if (!r.key.startsWith('next_')) o[r.key] = r.value;
    return o;
  }
  setSettings(obj) {
    this.tx(() => {
      for (const [k, v] of Object.entries(obj || {})) {
        if (!EDITABLE_SETTINGS.includes(k)) continue;
        if (this.isLinked() && !LOCAL_ONLY_SETTINGS.includes(k)) continue;   // الإعدادات المشتركة بتتغير من لوحة المدير
        this.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v ?? ''));
      }
    });
    return this.getSettings();
  }

  // ---------- المستخدمون ----------
  loginList() { return this.all("SELECT id, name, role FROM users WHERE active = 1 ORDER BY id"); }
  login(userId, pin) {
    const u = this.get('SELECT * FROM users WHERE id = ? AND active = 1', userId);
    if (!u || !verifyPin(pin, u.salt, u.pin_hash)) throw new Error('الرقم السري غير صحيح');
    return { id: u.id, name: u.name, role: u.role };
  }
  listUsers() { return this.all('SELECT id, name, role, active FROM users ORDER BY id'); }
  saveUser(u) {
    if (this.isLinked()) throw new Error('الموظفين بيتدارو من لوحة المدير (الويب أو الموبايل) لأن الجهاز مربوط بالسيرفر');
    const name = String(u.name || '').trim();
    if (!name) throw new Error('اسم الموظف مطلوب');
    if (!['admin', 'cashier'].includes(u.role)) throw new Error('الصلاحية غير صحيحة');
    const pin = u.pin == null ? '' : String(u.pin);
    return this.tx(() => {
      if (u.id) {
        const old = this.get('SELECT * FROM users WHERE id = ?', u.id);
        if (!old) throw new Error('الموظف غير موجود');
        const active = u.active === false || u.active === 0 ? 0 : 1;
        if (old.role === 'admin' && (u.role !== 'admin' || !active)) {
          const others = this.get("SELECT COUNT(*) n FROM users WHERE role = 'admin' AND active = 1 AND id != ?", u.id).n;
          if (!others) throw new Error('لازم يفضل مدير واحد على الأقل');
        }
        this.run('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?', name, u.role, active, u.id);
        if (pin) {
          if (!/^\d{4,8}$/.test(pin)) throw new Error('الرقم السري لازم يكون من 4 إلى 8 أرقام');
          const h = hashPin(pin);
          this.run('UPDATE users SET pin_hash = ?, salt = ? WHERE id = ?', h.hash, h.salt, u.id);
        }
        return u.id;
      }
      if (!/^\d{4,8}$/.test(pin)) throw new Error('الرقم السري لازم يكون من 4 إلى 8 أرقام');
      const h = hashPin(pin);
      return this.run('INSERT INTO users(uid, name, pin_hash, salt, role) VALUES (?, ?, ?, ?, ?)', crypto.randomUUID(), name, h.hash, h.salt, u.role).id;
    });
  }

  // ---------- المنتجات ----------
  listProducts({ q, category, low, all, limit, onlySale } = {}) {
    let sql = 'SELECT * FROM products WHERE 1 = 1';
    const p = [];
    if (!all) sql += ' AND active = 1';
    if (q) {
      sql += ' AND (name LIKE ? OR barcode LIKE ? OR details LIKE ? OR category LIKE ?)';
      const l = `%${q}%`;
      p.push(l, l, l, l);
    }
    if (category) { sql += ' AND category = ?'; p.push(category); }
    if (low) sql += ' AND min_stock > 0 AND stock <= min_stock';
    if (onlySale) sql += ' AND sale_price IS NOT NULL';
    sql += ' ORDER BY name LIMIT ?';
    p.push(Math.min(Number(limit) || 500, 5000));
    return this.all(sql, ...p).map((r) => this._deco(r));
  }
  // يضيف السعر الفعلي (بعد العرض) و on_sale للصنف. price يفضل هو السعر العادي
  _deco(p) {
    if (!p) return p;
    const today = nowLocal().slice(0, 10);
    p.on_sale = saleActive(p, today) ? 1 : 0;
    p.eff_price = p.on_sale ? Number(p.sale_price) : p.price;
    return p;
  }
  _saleFields(p, price) {
    const raw = p.sale_price;
    const none = raw == null || String(raw).trim() === '';
    const day = (v, n) => { const s = String(v || '').trim(); if (!s) return null; if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`تاريخ ${n} غير صحيح`); return s; };
    if (none) return [null, null, null, null];
    const sp = toNum(raw);
    if (!(sp >= 0)) throw new Error('سعر العرض غير صحيح');
    if (!(sp < price)) throw new Error('سعر العرض لازم يكون أقل من السعر العادي');
    const from = day(p.sale_from, 'بداية العرض'); const to = day(p.sale_to, 'نهاية العرض');
    if (from && to && from > to) throw new Error('نهاية العرض قبل بدايته');
    const days = [...new Set((Array.isArray(p.sale_days) ? p.sale_days : String(p.sale_days || '').split(',')).map((x) => String(x).trim()).filter((x) => /^[0-6]$/.test(x)))].sort().join(',');
    return [round2(sp), from, to, days || null];
  }
  getByBarcode(code) {
    code = String(code || '').trim();
    if (!code) return null;
    return this._deco(this.get('SELECT * FROM products WHERE barcode = ? AND active = 1', code) || null);
  }
  categories() { return this.all("SELECT DISTINCT category FROM products WHERE active = 1 AND category != '' ORDER BY category").map((r) => r.category); }

  saveProduct(p, user) {
    const name = String(p.name || '').trim();
    if (!name) throw new Error('اسم الصنف مطلوب');
    const price = toNum(p.price);
    const cost = toNum(p.cost);
    const minStock = toNum(p.min_stock);
    if (!(price >= 0)) throw new Error('السعر غير صحيح');
    if (!(cost >= 0)) throw new Error('التكلفة غير صحيحة');
    if (!(minStock >= 0)) throw new Error('حد الطلب غير صحيح');
    const barcode = p.barcode ? String(p.barcode).trim() : null;
    return this.tx(() => {
      if (barcode) {
        const dup = this.get('SELECT id, name FROM products WHERE barcode = ? AND active = 1 AND id IS NOT ?', barcode, p.id ?? null);
        if (dup) throw new Error(`الباركود مستخدم للصنف: ${dup.name}`);
      }
      const f = [barcode || null, name, round2(price), round2(cost), minStock, String(p.category || '').trim(), String(p.unit || '').trim(), String(p.details || '').trim(), ...this._saleFields(p, round2(price))];
      if (p.id) {
        const r = this.run('UPDATE products SET barcode = ?, name = ?, price = ?, cost = ?, min_stock = ?, category = ?, unit = ?, details = ?, sale_price = ?, sale_from = ?, sale_to = ?, sale_days = ?, dirty = dirty + 1 WHERE id = ?', ...f, p.id);
        if (!r.changes) throw new Error('الصنف غير موجود');
        return p.id;
      }
      const stock = toNum(p.stock);
      if (!(stock >= 0)) throw new Error('الكمية غير صحيحة');
      const id = this.run('INSERT INTO products(uid, barcode, name, price, cost, min_stock, category, unit, details, sale_price, sale_from, sale_to, sale_days, stock) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', crypto.randomUUID(), ...f, stock).id;
      if (stock) this._move(id, stock, 'رصيد افتتاحي', user?.id);
      return id;
    });
  }
  archiveProduct(id) {
    this.run('UPDATE products SET active = 0, dirty = dirty + 1 WHERE id = ?', id);
    return true;
  }

  adjustStock(productId, { delta, set, reason }, user) {
    return this.tx(() => {
      const p = this.get('SELECT * FROM products WHERE id = ?', productId);
      if (!p) throw new Error('الصنف غير موجود');
      let d = set != null && set !== '' ? toNum(set) - p.stock : toNum(delta);
      if (!Number.isFinite(d)) throw new Error('القيمة غير صحيحة');
      d = Math.round(d * 1000) / 1000;
      if (d === 0) return p.stock;
      this.run('UPDATE products SET stock = stock + ? WHERE id = ?', d, productId);
      this._move(productId, d, String(reason || 'تسوية يدوية'), user?.id);
      return this.get('SELECT stock FROM products WHERE id = ?', productId).stock;
    });
  }
  listMovements({ productId, limit } = {}) {
    let sql = `SELECT m.*, p.name AS product_name, u.name AS user_name FROM stock_movements m
      LEFT JOIN products p ON p.id = m.product_id LEFT JOIN users u ON u.id = m.user_id WHERE 1 = 1`;
    const params = [];
    if (productId) { sql += ' AND m.product_id = ?'; params.push(productId); }
    sql += ' ORDER BY m.id DESC LIMIT ?';
    params.push(Math.min(Number(limit) || 200, 2000));
    return this.all(sql, ...params);
  }

  // ---------- الفواتير ----------
  _nextCounter(key) {
    const n = Number(this.get('SELECT value FROM settings WHERE key = ?', key).value);
    this.run('UPDATE settings SET value = ? WHERE key = ?', String(n + 1), key);
    return n;
  }
  _nextNumber() { return this._nextCounter('next_invoice_no'); }
  _label(n) { const pre = this.kvGet('device_prefix'); return pre ? `${pre}-${n}` : String(n); }
  _move(productId, delta, reason, userId, now = nowLocal()) {
    this.run('INSERT INTO stock_movements(uid, product_id, delta, reason, created_at, user_id) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), productId, delta, reason, now, userId ?? null);
  }

  saveInvoice(data, user) {
    return this.tx(() => {
      const st = this.getSettings();
      const status = data.status === 'paid' ? 'paid' : 'open';
      const isAdmin = user.role === 'admin';
      let inv = null;
      if (data.id) {
        inv = this.get('SELECT * FROM invoices WHERE id = ?', data.id);
        if (!inv) throw new Error('الفاتورة غير موجودة');
        if (inv.status !== 'open') throw new Error('لا يمكن تعديل فاتورة مغلقة');
      }
      const items = (data.items || []).filter((i) => Number(i.qty) > 0);
      if (!items.length) throw new Error('الفاتورة فارغة');
      const prevPrices = new Map(inv ? this.all('SELECT product_id, price FROM invoice_items WHERE invoice_id = ?', inv.id).map((r) => [r.product_id, r.price]) : []);

      const lines = items.map((i) => {
        const p = this._deco(this.get('SELECT * FROM products WHERE id = ?', i.product_id));
        if (!p) throw new Error('فيه صنف في الفاتورة اتحذف من النظام');
        const qty = Number(i.qty);
        if (!Number.isFinite(qty)) throw new Error('كمية غير صحيحة');
        const price = i.price != null ? round2(i.price) : p.eff_price;
        if (!(price >= 0)) throw new Error('سعر غير صحيح');
        // السعر المسجل مسبقاً في طلب مفتوح مسموح للكاشير بإعادة استخدامه حتى لو السعر الحالي للصنف اتغير
        const keptPrice = prevPrices.get(p.id) === price;
        if (price !== p.eff_price && !keptPrice && !isAdmin && st.cashier_edit_price !== '1') throw new Error('تعديل السعر مسموح للمدير فقط');
        return { p, qty, price };
      });

      const t = calcTotals(lines, { discount: data.discount, discountType: 'amount', taxRate: Number(st.tax_rate), pricesIncludeTax: st.prices_include_tax !== '0' });
      if (t.discount > 0 && !isAdmin) {
        const pct = (t.discount / t.subtotal) * 100;
        if (pct > Number(st.max_cashier_discount_pct) + 1e-9) throw new Error(`أقصى خصم للكاشير ${st.max_cashier_discount_pct}%`);
      }

      let method = '';
      let amountPaid = 0;
      let change = 0;
      let shiftId = null;
      if (status === 'paid') {
        const shift = this.currentShift();
        if (st.require_shift === '1' && !shift) throw new Error('افتح الوردية الأول من شاشة "الوردية والخزنة"');
        shiftId = shift ? shift.id : null;
        method = ['cash', 'card', 'wallet'].includes(data.method) ? data.method : 'cash';
        amountPaid = method === 'cash' ? round2(data.amount_paid ?? t.total) : t.total;
        if (amountPaid + 1e-9 < t.total) throw new Error('المبلغ المدفوع أقل من الإجمالي');
        change = round2(amountPaid - t.total);
        if (st.allow_negative_stock !== '1') {
          const need = new Map();
          for (const l of lines) need.set(l.p.id, (need.get(l.p.id) || 0) + l.qty);
          for (const [pid, q] of need) {
            const p = this.get('SELECT name, stock FROM products WHERE id = ?', pid);
            if (p.stock < q) throw new Error(`الكمية المتاحة من "${p.name}" هي ${p.stock} فقط`);
          }
        }
      }

      const now = nowLocal();
      const table = String(data.table_label || '').trim();
      let id;
      if (inv) {
        id = inv.id;
        this.run('DELETE FROM invoice_items WHERE invoice_id = ?', id);
        this.run('UPDATE invoices SET table_label = ?, subtotal = ?, discount = ?, tax = ?, total = ? WHERE id = ?', table, t.subtotal, t.discount, t.tax, t.total, id);
      } else {
        id = this.run('INSERT INTO invoices(uid, status, created_at, user_id, table_label, subtotal, discount, tax, total) VALUES (?, \'open\', ?, ?, ?, ?, ?, ?, ?)', crypto.randomUUID(), now, user.id, table, t.subtotal, t.discount, t.tax, t.total).id;
      }
      for (const l of lines) {
        this.run('INSERT INTO invoice_items(invoice_id, product_id, name, barcode, qty, price, cost) VALUES (?, ?, ?, ?, ?, ?, ?)', id, l.p.id, l.p.name, l.p.barcode, l.qty, l.price, l.p.cost);
      }
      if (status === 'paid') {
        const number = this._nextNumber();
        this.run("UPDATE invoices SET status = 'paid', number = ?, label = ?, paid_at = ?, method = ?, amount_paid = ?, change_due = ?, shift_id = ?, synced = 0 WHERE id = ?", number, this._label(number), now, method, amountPaid, change, shiftId, id);
        for (const l of lines) {
          this.run('UPDATE products SET stock = stock - ? WHERE id = ?', l.qty, l.p.id);
          this._move(l.p.id, -l.qty, `بيع - فاتورة #${number}`, user.id, now);
        }
      }
      return this.getInvoice(id);
    });
  }

  getInvoice(id) {
    const inv = this.get('SELECT i.*, u.name AS user_name FROM invoices i LEFT JOIN users u ON u.id = i.user_id WHERE i.id = ?', id);
    if (!inv) return null;
    inv.items = this.all('SELECT ii.*, p.stock AS stock, p.active AS product_active FROM invoice_items ii LEFT JOIN products p ON p.id = ii.product_id WHERE ii.invoice_id = ? ORDER BY ii.id', id);
    return inv;
  }

  voidInvoice(id, reason, user) {
    return this.tx(() => {
      const inv = this.get('SELECT * FROM invoices WHERE id = ?', id);
      if (!inv) throw new Error('الفاتورة غير موجودة');
      if (inv.status === 'void') throw new Error('الفاتورة ملغية بالفعل');
      const now = nowLocal();
      if (inv.status === 'paid') {
        for (const it of this.all('SELECT * FROM invoice_items WHERE invoice_id = ?', id)) {
          this.run('UPDATE products SET stock = stock + ? WHERE id = ?', it.qty, it.product_id);
          this._move(it.product_id, it.qty, `إلغاء فاتورة #${inv.number}`, user.id, now);
        }
      }
      this.run("UPDATE invoices SET synced = 0, status = 'void', void_reason = ?, voided_at = ?, void_shift_id = ? WHERE id = ?", String(reason || ''), now, this.currentShift()?.id ?? null, id);
      return this.getInvoice(id);
    });
  }

  listInvoices({ from, to, status, userId, limit } = {}) {
    let sql = `SELECT i.*, u.name AS user_name, (SELECT COUNT(*) FROM invoice_items WHERE invoice_id = i.id) AS items_count
      FROM invoices i LEFT JOIN users u ON u.id = i.user_id WHERE 1 = 1`;
    const p = [];
    if (status) { sql += ' AND i.status = ?'; p.push(status); }
    if (userId) { sql += ' AND i.user_id = ?'; p.push(userId); }
    if (from) { sql += ' AND substr(COALESCE(i.paid_at, i.created_at), 1, 10) >= ?'; p.push(from); }
    if (to) { sql += ' AND substr(COALESCE(i.paid_at, i.created_at), 1, 10) <= ?'; p.push(to); }
    sql += ' ORDER BY i.id DESC LIMIT ?';
    p.push(Math.min(Number(limit) || 300, 5000));
    return this.all(sql, ...p);
  }

  openOrders() {
    return this.all(`SELECT i.*, u.name AS user_name, (SELECT COUNT(*) FROM invoice_items WHERE invoice_id = i.id) AS items_count
      FROM invoices i LEFT JOIN users u ON u.id = i.user_id WHERE i.status = 'open' ORDER BY i.id`);
  }

  // ---------- المطبخ ----------
  sendToKitchen(id) {
    const inv = this.get('SELECT * FROM invoices WHERE id = ?', id);
    if (!inv || inv.status === 'void') throw new Error('الطلب غير موجود');
    this.run("UPDATE invoices SET kitchen_status = 'new', kitchen_sent_at = ? WHERE id = ?", nowLocal(), id);
    return this.getInvoice(id);
  }
  kitchenQueue() {
    const rows = this.all("SELECT * FROM invoices WHERE kitchen_status IN ('new','preparing','ready') AND status != 'void' ORDER BY kitchen_sent_at, id");
    for (const r of rows) r.items = this.all('SELECT name, qty FROM invoice_items WHERE invoice_id = ? ORDER BY id', r.id);
    return rows;
  }
  setKitchenStatus(id, s) {
    if (!['new', 'preparing', 'ready', 'served'].includes(s)) throw new Error('حالة غير صحيحة');
    this.run('UPDATE invoices SET kitchen_status = ? WHERE id = ?', s, id);
    return true;
  }

  // ---------- المشتريات ----------
  savePurchase(data, user) {
    return this.tx(() => {
      const items = (data.items || []).filter((i) => Number(i.qty) > 0);
      if (!items.length) throw new Error('فاتورة الشراء فاضية');
      const updateCost = data.update_cost !== false;
      const lines = items.map((i) => {
        const p = this.get('SELECT * FROM products WHERE id = ? AND active = 1', i.product_id);
        if (!p) throw new Error('فيه صنف في فاتورة الشراء مش موجود');
        const qty = toNum(i.qty);
        if (!(qty > 0)) throw new Error('كمية غير صحيحة');
        const cost = i.cost == null || i.cost === '' ? p.cost : toNum(i.cost);
        if (!(cost >= 0)) throw new Error('سعر الشراء غير صحيح');
        return { p, qty, cost: round2(cost) };
      });
      const total = round2(lines.reduce((s, l) => s + l.qty * l.cost, 0));
      const shift = this.currentShift();
      const fromDrawer = data.paid_from_drawer ? 1 : 0;
      if (fromDrawer && !shift) throw new Error('افتح الوردية الأول عشان تسجل الدفع من الدرج');
      const now = nowLocal();
      const number = this._nextCounter('next_purchase_no');
      const id = this.run(
        'INSERT INTO purchases(uid, number, created_at, user_id, supplier, note, total, paid_from_drawer, shift_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        crypto.randomUUID(), number, now, user.id, String(data.supplier || '').trim(), String(data.note || '').trim(), total, fromDrawer, shift ? shift.id : null
      ).id;
      for (const l of lines) {
        this.run('INSERT INTO purchase_items(purchase_id, product_id, name, qty, cost) VALUES (?, ?, ?, ?, ?)', id, l.p.id, l.p.name, l.qty, l.cost);
        this.run('UPDATE products SET stock = stock + ? WHERE id = ?', l.qty, l.p.id);
        if (updateCost && l.cost !== l.p.cost) this.run('UPDATE products SET cost = ? WHERE id = ?', l.cost, l.p.id);
        this._move(l.p.id, l.qty, `شراء #${number}`, user.id, now);
      }
      if (fromDrawer && total > 0) {
        this.run('INSERT INTO cash_moves(uid, shift_id, amount, reason, created_at, user_id) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), shift.id, -total, `مشتريات #${number}`, now, user.id);
      }
      return this.getPurchase(id);
    });
  }

  getPurchase(id) {
    const p = this.get('SELECT p.*, u.name AS user_name FROM purchases p LEFT JOIN users u ON u.id = p.user_id WHERE p.id = ?', id);
    if (!p) return null;
    p.items = this.all('SELECT * FROM purchase_items WHERE purchase_id = ? ORDER BY id', id);
    return p;
  }

  listPurchases({ from, to, limit } = {}) {
    let sql = `SELECT p.*, u.name AS user_name, (SELECT COUNT(*) FROM purchase_items WHERE purchase_id = p.id) AS items_count
      FROM purchases p LEFT JOIN users u ON u.id = p.user_id WHERE 1 = 1`;
    const params = [];
    if (from) { sql += ' AND substr(p.created_at, 1, 10) >= ?'; params.push(from); }
    if (to) { sql += ' AND substr(p.created_at, 1, 10) <= ?'; params.push(to); }
    sql += ' ORDER BY p.id DESC LIMIT ?';
    params.push(Math.min(Number(limit) || 200, 2000));
    return this.all(sql, ...params);
  }

  suppliers() {
    return this.all("SELECT supplier FROM purchases WHERE supplier != '' GROUP BY supplier ORDER BY MAX(id) DESC LIMIT 50").map((r) => r.supplier);
  }

  voidPurchase(id, reason, user) {
    return this.tx(() => {
      const p = this.get('SELECT * FROM purchases WHERE id = ?', id);
      if (!p) throw new Error('فاتورة الشراء غير موجودة');
      if (p.status === 'void') throw new Error('فاتورة الشراء ملغية بالفعل');
      const shift = p.paid_from_drawer ? this.currentShift() : null;
      if (p.paid_from_drawer && !shift) throw new Error('افتح الوردية الأول عشان ترجّع الفلوس للدرج');
      const now = nowLocal();
      for (const it of this.all('SELECT * FROM purchase_items WHERE purchase_id = ?', id)) {
        this.run('UPDATE products SET stock = stock - ? WHERE id = ?', it.qty, it.product_id);
        this._move(it.product_id, -it.qty, `إلغاء شراء #${p.number}`, user.id, now);
      }
      if (shift && p.total > 0) {
        this.run('INSERT INTO cash_moves(uid, shift_id, amount, reason, created_at, user_id) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), shift.id, p.total, `إلغاء مشتريات #${p.number}`, now, user.id);
      }
      this.run("UPDATE purchases SET synced = 0, status = 'void', void_reason = ?, voided_at = ? WHERE id = ?", String(reason || ''), now, id);
      return this.getPurchase(id);
    });
  }

  // ---------- الوردية والخزنة ----------
  currentShift() { return this.get("SELECT * FROM shifts WHERE status = 'open'") || null; }
  lastCountedCash() {
    const r = this.get("SELECT counted_cash FROM shifts WHERE status = 'closed' ORDER BY id DESC LIMIT 1");
    return r && r.counted_cash != null ? r.counted_cash : 0;
  }

  openShift(d, user) {
    return this.tx(() => {
      if (this.currentShift()) throw new Error('فيه وردية مفتوحة بالفعل');
      const oc = d.opening_cash == null || d.opening_cash === '' ? 0 : toNum(d.opening_cash);
      if (!(oc >= 0)) throw new Error('رصيد الافتتاح غير صحيح');
      const id = this.run("INSERT INTO shifts(uid, status, opened_at, opened_by, opening_cash, note) VALUES (?, 'open', ?, ?, ?, ?)",
        crypto.randomUUID(), nowLocal(), user.id, round2(oc), String(d.note || '').trim()).id;
      return this.shiftSummary(id);
    });
  }

  addCashMove(d, user) {
    return this.tx(() => {
      const shift = this.currentShift();
      if (!shift) throw new Error('افتح الوردية الأول');
      const amt = toNum(d.amount);
      if (!(amt > 0)) throw new Error('المبلغ غير صحيح');
      const reason = String(d.reason || '').trim();
      if (!reason) throw new Error('اكتب السبب');
      this.run('INSERT INTO cash_moves(uid, shift_id, amount, reason, created_at, user_id) VALUES (?, ?, ?, ?, ?, ?)',
        crypto.randomUUID(), shift.id, round2(d.type === 'in' ? amt : -amt), reason, nowLocal(), user.id);
      return this.shiftSummary(shift.id);
    });
  }

  // ملخص الوردية: للمفتوحة بيتحسب لحظياً، وللمقفولة بيرجع اللقطة اللي اتسجلت وقت التقفيل
  shiftSummary(id) {
    const s = this.get(`SELECT s.*, ou.name AS opened_by_name, cu.name AS closed_by_name FROM shifts s
      LEFT JOIN users ou ON ou.id = s.opened_by LEFT JOIN users cu ON cu.id = s.closed_by WHERE s.id = ?`, id);
    if (!s) return null;
    const counts = { cash: 0, card: 0, wallet: 0 };
    const sales = { cash: 0, card: 0, wallet: 0 };
    for (const r of this.all("SELECT method, COUNT(*) n, COALESCE(SUM(total), 0) total FROM invoices WHERE shift_id = ? AND status = 'paid' GROUP BY method", id)) {
      if (r.method in sales) { sales[r.method] = round2(r.total); counts[r.method] = r.n; }
    }
    s.counts = counts;
    s.moves = this.all('SELECT m.*, u.name AS user_name FROM cash_moves m LEFT JOIN users u ON u.id = m.user_id WHERE m.shift_id = ? ORDER BY m.id', id);
    s.by_user = this.all("SELECT u.name, COUNT(*) n, COALESCE(SUM(i.total), 0) total FROM invoices i LEFT JOIN users u ON u.id = i.user_id WHERE i.shift_id = ? AND i.status = 'paid' GROUP BY i.user_id", id);
    if (s.status === 'closed') return s;
    const mv = this.get('SELECT COALESCE(SUM(CASE WHEN amount > 0 THEN amount END), 0) cin, COALESCE(SUM(CASE WHEN amount < 0 THEN -amount END), 0) cout FROM cash_moves WHERE shift_id = ?', id);
    // نقدية رجعت للعملاء من فواتير بيعت في وردية تانية واتلغت في الوردية دي
    const refunds = round2(this.get("SELECT COALESCE(SUM(total), 0) t FROM invoices WHERE void_shift_id = ? AND status = 'void' AND method = 'cash' AND (shift_id IS NULL OR shift_id != ?)", id, id).t);
    s.cash_sales = sales.cash; s.card_sales = sales.card; s.wallet_sales = sales.wallet;
    s.cash_in = round2(mv.cin); s.cash_out = round2(mv.cout); s.refunds = refunds;
    s.invoices_count = counts.cash + counts.card + counts.wallet;
    s.voids_count = this.get("SELECT COUNT(*) n FROM invoices WHERE shift_id = ? AND status = 'void'", id).n;
    s.expected_cash = round2(s.opening_cash + s.cash_sales + s.cash_in - s.cash_out - s.refunds);
    return s;
  }

  closeShift(d, user) {
    return this.tx(() => {
      const shift = this.currentShift();
      if (!shift) throw new Error('مفيش وردية مفتوحة');
      if (d.counted_cash == null || d.counted_cash === '') throw new Error('اكتب المبلغ اللي عديته في الدرج');
      const counted = toNum(d.counted_cash);
      if (!(counted >= 0)) throw new Error('المبلغ غير صحيح');
      const s = this.shiftSummary(shift.id);
      this.run(`UPDATE shifts SET status = 'closed', closed_at = ?, closed_by = ?, close_note = ?, counted_cash = ?, expected_cash = ?, difference = ?,
        cash_sales = ?, card_sales = ?, wallet_sales = ?, cash_in = ?, cash_out = ?, refunds = ?, invoices_count = ?, voids_count = ? WHERE id = ?`,
      nowLocal(), user.id, String(d.note || '').trim(), round2(counted), s.expected_cash, round2(counted - s.expected_cash),
      s.cash_sales, s.card_sales, s.wallet_sales, s.cash_in, s.cash_out, s.refunds, s.invoices_count, s.voids_count, shift.id);
      const out = this.shiftSummary(shift.id);
      out.open_orders = this.get("SELECT COUNT(*) n FROM invoices WHERE status = 'open'").n;
      return out;
    });
  }

  listShifts({ limit } = {}) {
    return this.all(`SELECT s.*, ou.name AS opened_by_name, cu.name AS closed_by_name FROM shifts s
      LEFT JOIN users ou ON ou.id = s.opened_by LEFT JOIN users cu ON cu.id = s.closed_by ORDER BY s.id DESC LIMIT ?`, Math.min(Number(limit) || 100, 1000));
  }

  // ---------- المزامنة مع السيرفر ----------
  kvGet(k) { const r = this.get('SELECT value FROM kv WHERE key = ?', k); return r ? r.value : null; }
  kvSet(k, v) {
    if (v == null) this.run('DELETE FROM kv WHERE key = ?', k);
    else this.run('INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v));
  }
  isLinked() { return !!this.kvGet('device_token'); }

  pendingCount() {
    return this.get(`SELECT
      (SELECT COUNT(*) FROM products WHERE dirty > 0) +
      (SELECT COUNT(*) FROM invoices WHERE status IN ('paid','void') AND synced = 0) +
      (SELECT COUNT(*) FROM stock_movements WHERE synced = 0) +
      (SELECT COUNT(*) FROM purchases WHERE synced = 0) +
      (SELECT COUNT(*) FROM shifts WHERE status = 'closed' AND synced = 0) AS n`).n;
  }

  syncInfo() {
    return {
      linked: this.isLinked(), server_url: this.kvGet('server_url') || '', tenant_name: this.kvGet('tenant_name') || '',
      branch_name: this.kvGet('branch_name') || '', device_prefix: this.kvGet('device_prefix') || '',
      last_sync: this.kvGet('last_sync') || '', last_error: this.kvGet('last_error') || '', revoked: this.kvGet('revoked') === '1',
      pending: this.pendingCount(), errors: Number(this.kvGet('sync_errors') || 0),
    };
  }

  linkDevice(info) {
    this.tx(() => {
      for (const k of ['server_url', 'device_token', 'tenant_name', 'branch_name', 'device_prefix']) this.kvSet(k, info[k]);
      for (const k of ['revoked', 'last_error', 'last_sync', 'sync_errors']) this.kvSet(k, null);
      this.kvSet('last_rev', 0);
      // أي بيانات اتسجلت قبل الربط تتبعت للسيرفر
      this.db.exec('UPDATE products SET dirty = dirty + 1; UPDATE invoices SET synced = 0; UPDATE stock_movements SET synced = 0; UPDATE purchases SET synced = 0; UPDATE shifts SET synced = 0;');
    });
  }
  unlinkDevice() {
    for (const k of ['server_url', 'device_token', 'tenant_name', 'branch_name', 'device_prefix', 'last_rev', 'last_sync', 'last_error', 'revoked', 'sync_errors']) this.kvSet(k, null);
  }

  // يجمع التغييرات اللي لسه ما اتبعتتش (بالترتيب: أصناف، فواتير، حركات مخزون، مشتريات، ورديات)
  collectPush(limit = 200) {
    const ops = [];
    const ack = { products: [], invoices: [], movements: [], purchases: [], shifts: [] };
    const room = () => limit - ops.length;
    for (const p of this.all('SELECT * FROM products WHERE dirty > 0 ORDER BY id LIMIT ?', room())) {
      ops.push({ type: 'product', uid: p.uid, barcode: p.barcode, name: p.name, price: p.price, cost: p.cost, min_stock: p.min_stock, category: p.category, unit: p.unit, details: p.details, sale_price: p.sale_price, sale_from: p.sale_from, sale_to: p.sale_to, sale_days: p.sale_days, active: p.active });
      ack.products.push([p.id, p.dirty]);
    }
    if (room() > 0) {
      for (const i of this.all(`SELECT i.*, u.name AS user_name FROM invoices i LEFT JOIN users u ON u.id = i.user_id
        WHERE i.status IN ('paid','void') AND i.synced = 0 ORDER BY i.id LIMIT ?`, room())) {
        const items = this.all('SELECT ii.*, p.uid AS product_uid FROM invoice_items ii JOIN products p ON p.id = ii.product_id WHERE ii.invoice_id = ? ORDER BY ii.id', i.id);
        ops.push({
          type: 'invoice', uid: i.uid, label: i.label || String(i.number), number: i.number, status: i.status, created_at: i.created_at, paid_at: i.paid_at,
          user_name: i.user_name || '', table_label: i.table_label, subtotal: i.subtotal, discount: i.discount, tax: i.tax, total: i.total, method: i.method,
          amount_paid: i.amount_paid, change_due: i.change_due, void_reason: i.void_reason, voided_at: i.voided_at,
          items: items.map((x) => ({ product_uid: x.product_uid, name: x.name, barcode: x.barcode, qty: x.qty, price: x.price, cost: x.cost })),
        });
        ack.invoices.push([i.id, i.status]);
      }
    }
    if (room() > 0) {
      for (const m of this.all(`SELECT m.*, p.uid AS product_uid, u.name AS user_name FROM stock_movements m JOIN products p ON p.id = m.product_id
        LEFT JOIN users u ON u.id = m.user_id WHERE m.synced = 0 ORDER BY m.id LIMIT ?`, room())) {
        ops.push({ type: 'movement', uid: m.uid, product_uid: m.product_uid, delta: m.delta, reason: m.reason, created_at: m.created_at, user_name: m.user_name || '' });
        ack.movements.push(m.id);
      }
    }
    if (room() > 0) {
      for (const p of this.all('SELECT p.*, u.name AS user_name FROM purchases p LEFT JOIN users u ON u.id = p.user_id WHERE p.synced = 0 ORDER BY p.id LIMIT ?', room())) {
        const items = this.all('SELECT pi.*, pr.uid AS product_uid FROM purchase_items pi JOIN products pr ON pr.id = pi.product_id WHERE pi.purchase_id = ? ORDER BY pi.id', p.id);
        ops.push({
          type: 'purchase', uid: p.uid, number: p.number, status: p.status, created_at: p.created_at, user_name: p.user_name || '', supplier: p.supplier, note: p.note,
          total: p.total, paid_from_drawer: p.paid_from_drawer, void_reason: p.void_reason, voided_at: p.voided_at,
          items: items.map((x) => ({ product_uid: x.product_uid, name: x.name, qty: x.qty, cost: x.cost })),
        });
        ack.purchases.push([p.id, p.status]);
      }
    }
    if (room() > 0) {
      for (const sh of this.all("SELECT id FROM shifts WHERE status = 'closed' AND synced = 0 ORDER BY id LIMIT ?", room())) {
        const s = this.shiftSummary(sh.id);
        ops.push({
          type: 'shift', uid: s.uid, opened_at: s.opened_at, opened_by_name: s.opened_by_name || '', closed_at: s.closed_at, closed_by_name: s.closed_by_name || '',
          opening_cash: s.opening_cash, counted_cash: s.counted_cash, expected_cash: s.expected_cash, difference: s.difference, cash_sales: s.cash_sales, card_sales: s.card_sales,
          wallet_sales: s.wallet_sales, cash_in: s.cash_in, cash_out: s.cash_out, refunds: s.refunds, invoices_count: s.invoices_count, voids_count: s.voids_count,
          note: s.note, close_note: s.close_note,
          moves: s.moves.map((m) => ({ uid: m.uid, amount: m.amount, reason: m.reason, created_at: m.created_at, user_name: m.user_name || '' })),
        });
        ack.shifts.push(s.id);
      }
    }
    return { ops, ack };
  }

  markPushed(ack, errors = []) {
    this.tx(() => {
      for (const [id, v] of ack.products) this.run('UPDATE products SET dirty = 0 WHERE id = ? AND dirty = ?', id, v);
      for (const [id, st] of ack.invoices) this.run('UPDATE invoices SET synced = 1 WHERE id = ? AND status = ?', id, st);
      for (const id of ack.movements) this.run('UPDATE stock_movements SET synced = 1 WHERE id = ?', id);
      for (const [id, st] of ack.purchases) this.run('UPDATE purchases SET synced = 1 WHERE id = ? AND status = ?', id, st);
      for (const id of ack.shifts) this.run('UPDATE shifts SET synced = 1 WHERE id = ?', id);
      if (errors.length) {
        this.kvSet('sync_errors', Number(this.kvGet('sync_errors') || 0) + errors.length);
        this.kvSet('last_error', `رفض السيرفر ${errors.length} عملية: ${errors[0].error}`);
      }
    });
  }

  // يطبّق اللي نزل من السيرفر: أصناف وموظفين وإعدادات ومخزون الفرع
  applyPull(d) {
    this.tx(() => {
      for (const [k, v] of Object.entries(d.settings || {})) {
        if (!EDITABLE_SETTINGS.includes(k) || LOCAL_ONLY_SETTINGS.includes(k)) continue;
        this.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v ?? ''));
      }
      for (const u of d.users || []) {
        const ex = this.get('SELECT id FROM users WHERE uid = ?', u.uid);
        if (ex) this.run('UPDATE users SET name = ?, role = ?, pin_hash = ?, salt = ?, active = ? WHERE id = ?', u.name, u.role, u.pin_hash, u.salt, u.active ? 1 : 0, ex.id);
        else this.run('INSERT INTO users(uid, name, pin_hash, salt, role, active) VALUES (?, ?, ?, ?, ?, ?)', u.uid, u.name, u.pin_hash, u.salt, u.role, u.active ? 1 : 0);
      }
      if (d.full && Array.isArray(d.users)) {
        // أول مرة: الموظفين المحليين القدام (زي المدير الافتراضي) بيتوقفوا ويحل محلهم موظفين السيرفر
        const keep = d.users.map((u) => u.uid);
        this.run(`UPDATE users SET active = 0 WHERE uid NOT IN (${keep.map(() => '?').join(',') || "''"})`, ...keep);
      }
      for (const p of d.products || []) {
        const ex = this.get('SELECT id, dirty FROM products WHERE uid = ?', p.uid);
        if (ex && ex.dirty > 0) continue;                       // تعديل محلي لسه ما اتبعتش: بيكسب
        const barcode = p.barcode || null;
        if (barcode && p.active) {
          // نفس الباركود عند صنف محلي تاني: نوقف المحلي عشان الباركود يبقى فريد
          this.run('UPDATE products SET barcode = NULL, active = 0, dirty = dirty + 1 WHERE barcode = ? AND uid != ? AND active = 1', barcode, p.uid);
        }
        if (ex) {
          this.run('UPDATE products SET barcode = ?, name = ?, price = ?, cost = ?, min_stock = ?, category = ?, unit = ?, details = ?, sale_price = ?, sale_from = ?, sale_to = ?, sale_days = ?, active = ?, dirty = 0 WHERE id = ?',
            barcode, p.name, p.price, p.cost, p.min_stock, p.category, p.unit, p.details, p.sale_price ?? null, p.sale_from ?? null, p.sale_to ?? null, p.sale_days ?? null, p.active ? 1 : 0, ex.id);
        } else {
          this.run('INSERT INTO products(uid, barcode, name, price, cost, min_stock, category, unit, details, sale_price, sale_from, sale_to, sale_days, active, dirty, stock) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)',
            p.uid, barcode, p.name, p.price, p.cost, p.min_stock, p.category, p.unit, p.details, p.sale_price ?? null, p.sale_from ?? null, p.sale_to ?? null, p.sale_days ?? null, p.active ? 1 : 0);
        }
      }
      for (const st of d.stock || []) {
        const pr = this.get('SELECT id FROM products WHERE uid = ?', st.product_uid);
        if (!pr) continue;
        // مخزون السيرفر + حركات الجهاز اللي لسه ما اتبعتتش
        const pending = this.get('SELECT COALESCE(SUM(delta), 0) AS s FROM stock_movements WHERE product_id = ? AND synced = 0', pr.id).s;
        this.run('UPDATE products SET stock = ? WHERE id = ?', Math.round((st.qty + pending) * 1000) / 1000, pr.id);
      }
      this.kvSet('last_rev', d.rev);
      if (d.tenant?.name) this.kvSet('tenant_name', d.tenant.name);
      if (d.branch?.name) this.kvSet('branch_name', d.branch.name);
    });
  }

  // ---------- التقارير ----------
  report(from, to) {
    const W = "i.status = 'paid' AND substr(i.paid_at, 1, 10) BETWEEN ? AND ?";
    const sum = this.get(`SELECT COUNT(*) n, COALESCE(SUM(total),0) total, COALESCE(SUM(discount),0) discount, COALESCE(SUM(tax),0) tax FROM invoices i WHERE ${W}`, from, to);
    const cost = this.get(`SELECT COALESCE(SUM(ii.qty * ii.cost),0) c FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE ${W}`, from, to).c;
    const purchases = this.get("SELECT COUNT(*) n, COALESCE(SUM(total), 0) total FROM purchases WHERE status = 'active' AND substr(created_at, 1, 10) BETWEEN ? AND ?", from, to);
    const voided = this.get("SELECT COUNT(*) n, COALESCE(SUM(total),0) total FROM invoices WHERE status = 'void' AND substr(voided_at, 1, 10) BETWEEN ? AND ?", from, to);
    return {
      from, to,
      count: sum.n,
      total: round2(sum.total),
      discount: round2(sum.discount),
      tax: round2(sum.tax),
      cost: round2(cost),
      profit: round2(sum.total - sum.tax - cost),
      average: sum.n ? round2(sum.total / sum.n) : 0,
      voided,
      purchases: { n: purchases.n, total: round2(purchases.total) },
      byDay: this.all(`SELECT substr(i.paid_at,1,10) day, COUNT(*) n, SUM(i.total) total FROM invoices i WHERE ${W} GROUP BY day ORDER BY day`, from, to),
      byCashier: this.all(`SELECT u.name, COUNT(*) n, SUM(i.total) total FROM invoices i LEFT JOIN users u ON u.id = i.user_id WHERE ${W} GROUP BY i.user_id ORDER BY total DESC`, from, to),
      byMethod: this.all(`SELECT i.method, COUNT(*) n, SUM(i.total) total FROM invoices i WHERE ${W} GROUP BY i.method ORDER BY total DESC`, from, to),
      topProducts: this.all(`SELECT ii.name, SUM(ii.qty) qty, SUM(ii.qty * ii.price) revenue FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE ${W} GROUP BY ii.product_id ORDER BY revenue DESC LIMIT 10`, from, to),
      lowStock: this.all('SELECT id, name, stock, min_stock FROM products WHERE active = 1 AND min_stock > 0 AND stock <= min_stock ORDER BY name'),
      inventoryValue: round2(this.get('SELECT COALESCE(SUM(stock * cost),0) v FROM products WHERE active = 1 AND stock > 0').v),
    };
  }

  salesCSV(from, to) {
    const rows = [['رقم الفاتورة', 'التاريخ', 'الكاشير', 'طريقة الدفع', 'الإجمالي قبل الخصم', 'الخصم', 'الضريبة', 'الإجمالي']];
    const M = { cash: 'كاش', card: 'كارت', wallet: 'محفظة' };
    for (const i of this.listInvoices({ from, to, status: 'paid', limit: 5000 }).reverse()) {
      rows.push([i.number, i.paid_at, i.user_name, M[i.method] || i.method, i.subtotal, i.discount, i.tax, i.total]);
    }
    return toCSV(rows);
  }

  // ---------- استيراد/تصدير المنتجات ----------
  productsCSV() {
    const rows = [['الباركود', 'الاسم', 'السعر', 'التكلفة', 'الكمية', 'حد الطلب', 'التصنيف', 'التفاصيل']];
    for (const p of this.listProducts({ limit: 5000 })) rows.push([p.barcode, p.name, p.price, p.cost, p.stock, p.min_stock, p.category, p.details]);
    return toCSV(rows);
  }

  importProductsCSV(text, user) {
    const rows = parseCSV(text);
    if (rows.length < 2) throw new Error('الملف فاضي أو من غير صفوف بيانات');
    const head = rows[0].map((h) => h.trim().toLowerCase());
    const col = {};
    for (const [key, names] of Object.entries(CSV_HEADERS)) {
      const idx = head.findIndex((h) => names.includes(h));
      if (idx >= 0) col[key] = idx;
    }
    if (col.name == null || col.price == null) throw new Error('الملف لازم يحتوي على عمودين على الأقل: الاسم والسعر');
    const res = { added: 0, updated: 0, skipped: 0, errors: [] };
    this.tx(() => {
      rows.slice(1).forEach((r, n) => {
        const g = (k) => (col[k] != null ? (r[col[k]] ?? '').trim() : undefined);
        const name = g('name');
        const price = toNum(g('price'));
        if (!name || !Number.isFinite(price) || price < 0) { res.skipped++; res.errors.push(`سطر ${n + 2}: اسم أو سعر غير صحيح`); return; }
        const barcode = g('barcode') || null;
        const existing = barcode ? this.get('SELECT * FROM products WHERE barcode = ? AND active = 1', barcode) : null;
        const num = (k, def) => { const v = g(k); if (v === undefined || v === '') return def; const x = toNum(v); return Number.isFinite(x) && x >= 0 ? x : def; };
        if (existing) {
          this.run('UPDATE products SET dirty = dirty + 1, name = ?, price = ?, cost = ?, min_stock = ?, category = ?, details = ? WHERE id = ?',
            name, round2(price), round2(num('cost', existing.cost)), num('min_stock', existing.min_stock), g('category') ?? existing.category, g('details') ?? existing.details, existing.id);
          const s = g('stock');
          if (s !== undefined && s !== '' && Number.isFinite(toNum(s))) this.adjustStock(existing.id, { set: toNum(s), reason: 'استيراد من ملف' }, user);
          res.updated++;
        } else {
          this.saveProduct({ barcode, name, price, cost: num('cost', 0), stock: num('stock', 0), min_stock: num('min_stock', 0), category: g('category') || '', details: g('details') || '' }, user);
          res.added++;
        }
      });
    });
    return res;
  }

  seedDemo(user) {
    if (this.get('SELECT COUNT(*) n FROM products').n > 0) throw new Error('فيه منتجات بالفعل — البيانات التجريبية للنظام الفاضي فقط');
    const demo = [
      ['لبن كامل الدسم 1 لتر', 'ألبان', 42, 36, 60, 10, 'لبن طازج معقم'],
      ['جبنة بيضاء 500 جم', 'ألبان', 65, 54, 25, 5, 'جبنة بيضاء دمياطي'],
      ['زبادي 105 جم', 'ألبان', 9, 7, 120, 24, 'زبادي طبيعي'],
      ['أرز مصري 1 كجم', 'بقالة', 38, 31, 80, 20, 'أرز أبيض معبأ'],
      ['مكرونة 400 جم', 'بقالة', 14, 11, 150, 30, 'مكرونة اسباجتي'],
      ['زيت عباد الشمس 1 لتر', 'بقالة', 85, 72, 40, 10, 'زيت طعام'],
      ['سكر 1 كجم', 'بقالة', 32, 27, 90, 20, 'سكر أبيض ناعم'],
      ['شاي 100 جم', 'مشروبات', 28, 22, 70, 15, 'شاي أسود'],
      ['مياه معدنية 1.5 لتر', 'مشروبات', 8, 5.5, 200, 48, 'مياه معدنية'],
      ['عصير برتقال 1 لتر', 'مشروبات', 36, 29, 45, 12, 'عصير طبيعي 100%'],
      ['شيبسي كبير', 'سناكس', 15, 11.5, 100, 24, 'شيبس بطاطس'],
      ['صابون سائل 500 مل', 'منظفات', 55, 44, 3, 6, 'صابون سائل لليدين'],
    ];
    this.tx(() => {
      demo.forEach((d, i) => this.saveProduct({
        barcode: ean13('622100000' + String(i + 1).padStart(3, '0')),
        name: d[0], category: d[1], price: d[2], cost: d[3], stock: d[4], min_stock: d[5], details: d[6],
      }, user));
    });
    return demo.length;
  }

  backupTo(file) {
    if (this.file === ':memory:') throw new Error('النسخ الاحتياطي غير متاح لقاعدة بيانات مؤقتة');
    this.db.exec(`VACUUM INTO '${String(file).replace(/'/g, "''")}'`);
    return file;
  }
}

module.exports = { PosDB, nowLocal, parseCSV, toCSV, toNum };
