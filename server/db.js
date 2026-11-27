'use strict';
// قاعدة بيانات السيرفر: متعددة المحلات (tenants) وكل محل له فروع وأجهزة
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const { hashPin, verifyPin } = require('../src/pin');
const { toCSV } = require('../src/db');

const SHARED_DEFAULTS = {
  store_name: 'اسم المحل', store_address: '', store_phone: '', receipt_footer: 'شكراً لزيارتكم', currency: 'ج.م',
  tax_rate: '0', prices_include_tax: '1', allow_negative_stock: '1', cashier_edit_price: '0',
  max_cashier_discount_pct: '20', require_shift: '1', blind_close: '0',
};
const SHARED_KEYS = Object.keys(SHARED_DEFAULTS);

class UserError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const uuid = () => crypto.randomUUID();
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const nowLocal = () => {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
function str(v, max = 200) { return String(v ?? '').trim().slice(0, max); }
function num(v, label = 'قيمة', min = 0) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new UserError(`${label} غير صحيحة`);
  return n;
}
function need(v, label, max) { const s = str(v, max); if (!s) throw new UserError(`${label} مطلوب`); return s; }
const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || ''));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, rev INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS branches (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, branch_id TEXT NOT NULL, name TEXT NOT NULL, prefix TEXT NOT NULL,
  token_hash TEXT UNIQUE, code TEXT UNIQUE, code_expires TEXT, activated_at TEXT, last_seen TEXT,
  revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin','cashier')),
  pin_hash TEXT NOT NULL, salt TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
  username TEXT, pw_hash TEXT, pw_salt TEXT, rev INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_username ON users(username) WHERE username IS NOT NULL;
CREATE TABLE IF NOT EXISTS products (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, barcode TEXT, name TEXT NOT NULL, price REAL NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0,
  min_stock REAL NOT NULL DEFAULT 0, category TEXT NOT NULL DEFAULT '', unit TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '',
  sale_price REAL, sale_from TEXT, sale_to TEXT, sale_days TEXT,
  active INTEGER NOT NULL DEFAULT 1, rev INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_products_barcode ON products(tenant_id, barcode) WHERE barcode IS NOT NULL AND active = 1;
CREATE TABLE IF NOT EXISTS stock (
  tenant_id TEXT NOT NULL, branch_id TEXT NOT NULL, product_id TEXT NOT NULL, qty REAL NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (branch_id, product_id)
);
CREATE TABLE IF NOT EXISTS movements (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, branch_id TEXT NOT NULL, device_id TEXT, product_id TEXT NOT NULL, delta REAL NOT NULL,
  reason TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, user_name TEXT NOT NULL DEFAULT '', PRIMARY KEY (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS invoices (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, branch_id TEXT NOT NULL, device_id TEXT, label TEXT, number INTEGER, status TEXT NOT NULL,
  created_at TEXT, paid_at TEXT, user_name TEXT NOT NULL DEFAULT '', table_label TEXT NOT NULL DEFAULT '',
  subtotal REAL NOT NULL DEFAULT 0, discount REAL NOT NULL DEFAULT 0, tax REAL NOT NULL DEFAULT 0, total REAL NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT '', amount_paid REAL NOT NULL DEFAULT 0, change_due REAL NOT NULL DEFAULT 0,
  void_reason TEXT NOT NULL DEFAULT '', voided_at TEXT, PRIMARY KEY (tenant_id, id)
);
CREATE INDEX IF NOT EXISTS ix_inv_paid ON invoices(tenant_id, paid_at);
CREATE TABLE IF NOT EXISTS invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, invoice_id TEXT NOT NULL, product_id TEXT, name TEXT NOT NULL, barcode TEXT,
  qty REAL NOT NULL, price REAL NOT NULL, cost REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_items_inv ON invoice_items(tenant_id, invoice_id);
CREATE TABLE IF NOT EXISTS purchases (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, branch_id TEXT NOT NULL, device_id TEXT, number INTEGER, status TEXT NOT NULL, created_at TEXT,
  user_name TEXT NOT NULL DEFAULT '', supplier TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', total REAL NOT NULL DEFAULT 0,
  paid_from_drawer INTEGER NOT NULL DEFAULT 0, void_reason TEXT NOT NULL DEFAULT '', voided_at TEXT, PRIMARY KEY (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS purchase_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, purchase_id TEXT NOT NULL, product_id TEXT, name TEXT NOT NULL, qty REAL NOT NULL, cost REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS shifts (
  tenant_id TEXT NOT NULL, id TEXT NOT NULL, branch_id TEXT NOT NULL, device_id TEXT, opened_at TEXT, opened_by_name TEXT NOT NULL DEFAULT '',
  closed_at TEXT, closed_by_name TEXT NOT NULL DEFAULT '', opening_cash REAL, counted_cash REAL, expected_cash REAL, difference REAL,
  cash_sales REAL, card_sales REAL, wallet_sales REAL, cash_in REAL, cash_out REAL, refunds REAL, invoices_count INTEGER, voids_count INTEGER,
  note TEXT NOT NULL DEFAULT '', close_note TEXT NOT NULL DEFAULT '', PRIMARY KEY (tenant_id, id)
);
CREATE TABLE IF NOT EXISTS shift_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, shift_id TEXT NOT NULL, amount REAL NOT NULL, reason TEXT NOT NULL DEFAULT '',
  created_at TEXT, user_name TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (tenant_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, key));
`;

class ServerDB {
  constructor(file = ':memory:') {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    // ترقية قواعد بيانات قديمة: أعمدة العروض
    const cols = this.db.prepare('PRAGMA table_info(products)').all().map((c) => c.name);
    for (const c of [['sale_price', 'REAL'], ['sale_from', 'TEXT'], ['sale_to', 'TEXT'], ['sale_days', 'TEXT']]) if (!cols.includes(c[0])) this.db.exec(`ALTER TABLE products ADD COLUMN ${c[0]} ${c[1]}`);
  }
  close() { this.db.close(); }
  all(sql, ...p) { return this.db.prepare(sql).all(...p).map((r) => ({ ...r })); }
  get(sql, ...p) { const r = this.db.prepare(sql).get(...p); return r ? { ...r } : undefined; }
  run(sql, ...p) { const r = this.db.prepare(sql).run(...p); return { changes: Number(r.changes), id: Number(r.lastInsertRowid) }; }
  tx(fn) {
    const depth = this._d || 0; const sp = `sp_${depth}`;
    this.db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    this._d = depth + 1;
    try { const r = fn(); this.db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`); return r; }
    catch (e) { try { this.db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`); } catch { /* ignore */ } throw e; }
    finally { this._d = depth; }
  }
  bump(tid) { return this.get('UPDATE tenants SET rev = rev + 1 WHERE id = ? RETURNING rev', tid).rev; }

  // ================= المحلات والحسابات =================
  createTenant({ name, ownerName, username, password, pin, branchName }) {
    name = need(name, 'اسم المحل', 100);
    username = need(username, 'اسم المستخدم', 40).toLowerCase();
    if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw new UserError('اسم المستخدم حروف إنجليزي وأرقام فقط (3 خانات على الأقل)');
    if (String(password || '').length < 6) throw new UserError('كلمة السر لازم تكون 6 خانات على الأقل');
    if (!/^\d{4,8}$/.test(String(pin || ''))) throw new UserError('الرقم السري للكاشير (PIN) لازم يكون من 4 إلى 8 أرقام');
    if (this.get('SELECT 1 AS x FROM users WHERE username = ?', username)) throw new UserError('اسم المستخدم مستخدم قبل كده');
    return this.tx(() => {
      const tid = uuid(); const bid = uuid(); const uid = uuid();
      this.run('INSERT INTO tenants(id, name, created_at) VALUES (?, ?, ?)', tid, name, nowLocal());
      this.run('INSERT INTO branches(id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)', bid, tid, str(branchName, 80) || 'الفرع الرئيسي', nowLocal());
      for (const [k, v] of Object.entries({ ...SHARED_DEFAULTS, store_name: name })) this.run('INSERT INTO settings(tenant_id, key, value, rev) VALUES (?, ?, ?, ?)', tid, k, v, this.bump(tid));
      const pinH = hashPin(pin); const pwH = hashPin(password);
      this.run('INSERT INTO users(tenant_id, id, name, role, pin_hash, salt, username, pw_hash, pw_salt, rev) VALUES (?, ?, ?, \'admin\', ?, ?, ?, ?, ?, ?)',
        tid, uid, str(ownerName, 80) || 'المدير', pinH.hash, pinH.salt, username, pwH.hash, pwH.salt, this.bump(tid));
      return { tenantId: tid, branchId: bid, userId: uid };
    });
  }

  listTenants() {
    return this.all(`SELECT t.id, t.name, t.active, t.created_at,
      (SELECT COUNT(*) FROM branches WHERE tenant_id = t.id) AS branches, (SELECT COUNT(*) FROM devices WHERE tenant_id = t.id AND token_hash IS NOT NULL) AS devices,
      (SELECT username FROM users WHERE tenant_id = t.id AND username IS NOT NULL ORDER BY rev LIMIT 1) AS owner_username FROM tenants t ORDER BY t.created_at`);
  }
  setTenantActive(id, active) {
    if (!this.run('UPDATE tenants SET active = ? WHERE id = ?', active ? 1 : 0, id).changes) throw new UserError('المحل غير موجود', 404);
  }
  resetPassword(username, password) {
    if (String(password || '').length < 6) throw new UserError('كلمة السر لازم تكون 6 خانات على الأقل');
    const h = hashPin(password);
    const u = this.get('SELECT tenant_id, id FROM users WHERE username = ?', String(username).toLowerCase());
    if (!u) throw new UserError('المستخدم غير موجود', 404);
    this.run('UPDATE users SET pw_hash = ?, pw_salt = ? WHERE tenant_id = ? AND id = ?', h.hash, h.salt, u.tenant_id, u.id);
  }

  authManager(username, password) {
    const u = this.get(`SELECT u.*, t.active AS t_active, t.name AS t_name FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE u.username = ? AND u.role = 'admin' AND u.active = 1`, String(username || '').trim().toLowerCase());
    if (!u || !u.t_active || !u.pw_hash || !verifyPin(String(password || ''), u.pw_salt, u.pw_hash)) throw new UserError('اسم المستخدم أو كلمة السر غير صحيحة', 401);
    return { userId: u.id, tenantId: u.tenant_id, name: u.name, tenantName: u.t_name };
  }
  managerById(tenantId, userId) {
    const u = this.get(`SELECT u.id, u.name, u.tenant_id, t.name AS t_name FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE u.tenant_id = ? AND u.id = ? AND u.role = 'admin' AND u.active = 1 AND u.username IS NOT NULL AND t.active = 1`, tenantId, userId);
    return u ? { userId: u.id, tenantId: u.tenant_id, name: u.name, tenantName: u.t_name } : null;
  }

  // ================= الفروع والأجهزة =================
  listBranches(tid) { return this.all('SELECT id, name, active FROM branches WHERE tenant_id = ? ORDER BY created_at', tid); }
  addBranch(tid, name) {
    name = need(name, 'اسم الفرع', 80);
    const id = uuid();
    this.run('INSERT INTO branches(id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)', id, tid, name, nowLocal());
    return id;
  }
  _branch(tid, id) {
    const b = this.get('SELECT * FROM branches WHERE tenant_id = ? AND id = ?', tid, id);
    if (!b) throw new UserError('الفرع غير موجود', 404);
    return b;
  }
  listDevices(tid) {
    return this.all(`SELECT d.id, d.name, d.prefix, d.branch_id, b.name AS branch_name, d.activated_at, d.last_seen, d.revoked, d.code, d.code_expires,
      (d.token_hash IS NOT NULL) AS activated FROM devices d JOIN branches b ON b.id = d.branch_id WHERE d.tenant_id = ? ORDER BY d.created_at`, tid);
  }
  createActivation(tid, branchId, deviceName) {
    this._branch(tid, branchId);
    const n = this.get('SELECT COUNT(*) AS n FROM devices WHERE tenant_id = ?', tid).n;
    const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const raw = Array.from(crypto.randomBytes(8), (b) => alphabet[b % alphabet.length]).join('');
    const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
    const expires = nowLocal().replace(/^\d{4}-\d{2}-\d{2}/, () => { const d = new Date(Date.now() + 7 * 864e5); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; });
    const id = uuid();
    this.run('INSERT INTO devices(id, tenant_id, branch_id, name, prefix, code, code_expires, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, tid, branchId, str(deviceName, 80) || `جهاز ${n + 1}`, `D${n + 1}`, code, expires, nowLocal());
    return { id, code, prefix: `D${n + 1}`, expires };
  }
  revokeDevice(tid, id) {
    if (!this.run('UPDATE devices SET revoked = 1 WHERE tenant_id = ? AND id = ?', tid, id).changes) throw new UserError('الجهاز غير موجود', 404);
  }
  activate(code) {
    const c = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== 8) throw new UserError('كود التفعيل غير صحيح', 400);
    const norm = `${c.slice(0, 4)}-${c.slice(4)}`;
    const d = this.get(`SELECT d.*, t.name AS t_name, t.active AS t_active, b.name AS b_name FROM devices d JOIN tenants t ON t.id = d.tenant_id JOIN branches b ON b.id = d.branch_id
      WHERE d.code = ? AND d.revoked = 0 AND d.token_hash IS NULL`, norm);
    if (!d || !d.t_active) throw new UserError('كود التفعيل غير صحيح أو اتستخدم قبل كده', 400);
    if (d.code_expires < nowLocal().slice(0, 10)) throw new UserError('كود التفعيل انتهت صلاحيته، اطلب كود جديد من المدير', 400);
    const token = crypto.randomBytes(32).toString('hex');
    this.run('UPDATE devices SET token_hash = ?, code = NULL, activated_at = ?, last_seen = ? WHERE id = ?', sha256(token), nowLocal(), nowLocal(), d.id);
    return { token, tenant: { id: d.tenant_id, name: d.t_name }, branch: { id: d.branch_id, name: d.b_name }, device: { id: d.id, prefix: d.prefix } };
  }
  deviceByToken(token) {
    if (!token) return null;
    const d = this.get(`SELECT d.* FROM devices d JOIN tenants t ON t.id = d.tenant_id WHERE d.token_hash = ? AND d.revoked = 0 AND t.active = 1`, sha256(token));
    if (d) this.run('UPDATE devices SET last_seen = ? WHERE id = ?', nowLocal(), d.id);
    return d || null;
  }

  // ================= المزامنة: نزول (pull) =================
  pull(dev, since) {
    since = Math.max(0, Number(since) || 0);
    const t = this.get('SELECT name, rev FROM tenants WHERE id = ?', dev.tenant_id);
    const b = this.get('SELECT name FROM branches WHERE id = ?', dev.branch_id);
    const settings = {};
    for (const r of this.all('SELECT key, value FROM settings WHERE tenant_id = ? AND rev > ?', dev.tenant_id, since)) settings[r.key] = r.value;
    return {
      rev: t.rev, full: since === 0, tenant: { name: t.name }, branch: { name: b.name }, settings,
      users: this.all('SELECT id AS uid, name, role, pin_hash, salt, active FROM users WHERE tenant_id = ? AND rev > ?', dev.tenant_id, since),
      products: this.all('SELECT id AS uid, barcode, name, price, cost, min_stock, category, unit, details, sale_price, sale_from, sale_to, sale_days, active FROM products WHERE tenant_id = ? AND rev > ?', dev.tenant_id, since),
      stock: this.all('SELECT product_id AS product_uid, qty FROM stock WHERE branch_id = ? AND rev > ?', dev.branch_id, since),
    };
  }

  // ================= المزامنة: رفع (push) =================
  push(dev, ops) {
    const errors = [];
    for (const op of Array.isArray(ops) ? ops.slice(0, 500) : []) {
      try {
        this.tx(() => {
          switch (op.type) {
            case 'product': this.upsertProduct(dev.tenant_id, op, { lenient: true }); break;
            case 'movement': this._movement(dev.tenant_id, dev.branch_id, dev.id, op); break;
            case 'invoice': this._invoice(dev, op); break;
            case 'purchase': this._purchase(dev, op); break;
            case 'shift': this._shift(dev, op); break;
            default: throw new UserError('نوع عملية غير معروف');
          }
        });
      } catch (e) {
        errors.push({ uid: str(op && op.uid, 64), type: str(op && op.type, 20), error: e.message });
      }
    }
    return { errors };
  }

  ensureProduct(tid, uid, name) {
    if (this.get('SELECT 1 AS x FROM products WHERE tenant_id = ? AND id = ?', tid, uid)) return;
    this.run('INSERT INTO products(tenant_id, id, name, active, rev) VALUES (?, ?, ?, 0, ?)', tid, uid, str(name, 200) || 'صنف غير معروف', this.bump(tid));
  }

  // opts.lenient: لو الباركود متكرر نسيب الباركود فاضي بدل ما نرفض (للأجهزة). المدير بياخد خطأ واضح.
  upsertProduct(tid, p, { lenient = false } = {}) {
    const id = need(p.uid ?? p.id, 'معرّف الصنف', 64);
    const name = need(p.name, 'اسم الصنف', 200);
    const price = round2(num(p.price, 'السعر')); const cost = round2(num(p.cost ?? 0, 'التكلفة')); const min = num(p.min_stock ?? 0, 'حد الطلب');
    const active = p.active === 0 || p.active === false ? 0 : 1;
    let barcode = str(p.barcode, 64) || null;
    if (barcode && active) {
      const dup = this.get('SELECT id, name FROM products WHERE tenant_id = ? AND barcode = ? AND active = 1 AND id != ?', tid, barcode, id);
      if (dup) { if (lenient) barcode = null; else throw new UserError(`الباركود مستخدم للصنف: ${dup.name}`); }
    }
    let salePrice = null; let saleFrom = null; let saleTo = null; let saleDays = null;
    if (p.sale_price != null && String(p.sale_price).trim() !== '') {
      salePrice = round2(num(p.sale_price, 'سعر العرض'));
      if (!(salePrice < price)) throw new UserError('سعر العرض لازم يكون أقل من السعر العادي');
      const day = (v, n) => { const s = str(v, 10); if (!s) return null; if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new UserError(`تاريخ ${n} غير صحيح`); return s; };
      saleFrom = day(p.sale_from, 'بداية العرض'); saleTo = day(p.sale_to, 'نهاية العرض');
      if (saleFrom && saleTo && saleFrom > saleTo) throw new UserError('نهاية العرض قبل بدايته');
      saleDays = [...new Set((Array.isArray(p.sale_days) ? p.sale_days : String(p.sale_days || '').split(',')).map((x) => String(x).trim()).filter((x) => /^[0-6]$/.test(x)))].sort().join(',') || null;
    }
    const f = [barcode, name, price, cost, min, str(p.category, 80), str(p.unit, 30), str(p.details, 1000), salePrice, saleFrom, saleTo, saleDays, active, this.bump(tid)];
    const ex = this.get('SELECT 1 AS x FROM products WHERE tenant_id = ? AND id = ?', tid, id);
    if (ex) this.run('UPDATE products SET barcode = ?, name = ?, price = ?, cost = ?, min_stock = ?, category = ?, unit = ?, details = ?, sale_price = ?, sale_from = ?, sale_to = ?, sale_days = ?, active = ?, rev = ? WHERE tenant_id = ? AND id = ?', ...f, tid, id);
    else this.run('INSERT INTO products(barcode, name, price, cost, min_stock, category, unit, details, sale_price, sale_from, sale_to, sale_days, active, rev, tenant_id, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ...f, tid, id);
    return id;
  }

  _movement(tid, branchId, deviceId, m) {
    const id = need(m.uid, 'معرّف الحركة', 64);
    const delta = num(m.delta, 'الكمية', -1e9);
    this.ensureProduct(tid, need(m.product_uid, 'الصنف', 64), 'صنف غير معروف');
    const r = this.run('INSERT OR IGNORE INTO movements(tenant_id, id, branch_id, device_id, product_id, delta, reason, created_at, user_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      tid, id, branchId, deviceId ?? null, m.product_uid, delta, str(m.reason, 200), str(m.created_at, 30) || nowLocal(), str(m.user_name, 80));
    if (!r.changes) return false;     // اتبعتت قبل كده (تكرار): ما نضيفش الكمية مرتين
    this.run(`INSERT INTO stock(tenant_id, branch_id, product_id, qty, rev) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(branch_id, product_id) DO UPDATE SET qty = qty + excluded.qty, rev = excluded.rev`, tid, branchId, m.product_uid, delta, this.bump(tid));
    return true;
  }

  _invoice(dev, o) {
    const id = need(o.uid, 'معرّف الفاتورة', 64);
    if (!['paid', 'void'].includes(o.status)) throw new UserError('حالة فاتورة غير صحيحة');
    const ex = this.get('SELECT status FROM invoices WHERE tenant_id = ? AND id = ?', dev.tenant_id, id);
    if (ex) {
      if (ex.status === 'paid' && o.status === 'void') {
        this.run('UPDATE invoices SET status = \'void\', void_reason = ?, voided_at = ? WHERE tenant_id = ? AND id = ?', str(o.void_reason, 300), str(o.voided_at, 30), dev.tenant_id, id);
      }
      return;
    }
    this.run(`INSERT INTO invoices(tenant_id, id, branch_id, device_id, label, number, status, created_at, paid_at, user_name, table_label, subtotal, discount, tax, total,
      method, amount_paid, change_due, void_reason, voided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    dev.tenant_id, id, dev.branch_id, dev.id, str(o.label, 30), Number(o.number) || null, o.status, str(o.created_at, 30), str(o.paid_at, 30), str(o.user_name, 80), str(o.table_label, 80),
    num(o.subtotal, 'المجموع', -1e12), num(o.discount, 'الخصم'), num(o.tax, 'الضريبة'), num(o.total, 'الإجمالي', -1e12), str(o.method, 20), num(o.amount_paid ?? 0), num(o.change_due ?? 0),
    str(o.void_reason, 300), str(o.voided_at, 30) || null);
    for (const it of Array.isArray(o.items) ? o.items.slice(0, 500) : []) {
      if (it.product_uid) this.ensureProduct(dev.tenant_id, str(it.product_uid, 64), it.name);
      this.run('INSERT INTO invoice_items(tenant_id, invoice_id, product_id, name, barcode, qty, price, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        dev.tenant_id, id, str(it.product_uid, 64) || null, need(it.name, 'اسم الصنف', 200), str(it.barcode, 64) || null, num(it.qty, 'الكمية', -1e9), num(it.price, 'السعر'), num(it.cost ?? 0));
    }
  }

  _purchase(dev, o) {
    const id = need(o.uid, 'معرّف الشراء', 64);
    const ex = this.get('SELECT status FROM purchases WHERE tenant_id = ? AND id = ?', dev.tenant_id, id);
    if (ex) {
      if (ex.status === 'active' && o.status === 'void') this.run('UPDATE purchases SET status = \'void\', void_reason = ?, voided_at = ? WHERE tenant_id = ? AND id = ?', str(o.void_reason, 300), str(o.voided_at, 30), dev.tenant_id, id);
      return;
    }
    this.run(`INSERT INTO purchases(tenant_id, id, branch_id, device_id, number, status, created_at, user_name, supplier, note, total, paid_from_drawer, void_reason, voided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, dev.tenant_id, id, dev.branch_id, dev.id, Number(o.number) || null, o.status === 'void' ? 'void' : 'active', str(o.created_at, 30),
    str(o.user_name, 80), str(o.supplier, 120), str(o.note, 300), num(o.total, 'الإجمالي'), o.paid_from_drawer ? 1 : 0, str(o.void_reason, 300), str(o.voided_at, 30) || null);
    for (const it of Array.isArray(o.items) ? o.items.slice(0, 500) : []) {
      if (it.product_uid) this.ensureProduct(dev.tenant_id, str(it.product_uid, 64), it.name);
      this.run('INSERT INTO purchase_items(tenant_id, purchase_id, product_id, name, qty, cost) VALUES (?, ?, ?, ?, ?, ?)',
        dev.tenant_id, id, str(it.product_uid, 64) || null, need(it.name, 'اسم الصنف', 200), num(it.qty, 'الكمية'), num(it.cost ?? 0));
    }
  }

  _shift(dev, o) {
    const id = need(o.uid, 'معرّف الوردية', 64);
    this.run('DELETE FROM shift_moves WHERE tenant_id = ? AND shift_id = ?', dev.tenant_id, id);
    this.run('DELETE FROM shifts WHERE tenant_id = ? AND id = ?', dev.tenant_id, id);
    const n = (v) => (v == null ? null : num(v, 'قيمة', -1e12));
    this.run(`INSERT INTO shifts(tenant_id, id, branch_id, device_id, opened_at, opened_by_name, closed_at, closed_by_name, opening_cash, counted_cash, expected_cash, difference,
      cash_sales, card_sales, wallet_sales, cash_in, cash_out, refunds, invoices_count, voids_count, note, close_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    dev.tenant_id, id, dev.branch_id, dev.id, str(o.opened_at, 30), str(o.opened_by_name, 80), str(o.closed_at, 30), str(o.closed_by_name, 80), n(o.opening_cash), n(o.counted_cash), n(o.expected_cash),
    n(o.difference), n(o.cash_sales), n(o.card_sales), n(o.wallet_sales), n(o.cash_in), n(o.cash_out), n(o.refunds), Number(o.invoices_count) || 0, Number(o.voids_count) || 0, str(o.note, 300), str(o.close_note, 300));
    for (const m of Array.isArray(o.moves) ? o.moves.slice(0, 500) : []) {
      this.run('INSERT INTO shift_moves(tenant_id, shift_id, amount, reason, created_at, user_name) VALUES (?, ?, ?, ?, ?, ?)', dev.tenant_id, id, num(m.amount, 'المبلغ', -1e12), str(m.reason, 200), str(m.created_at, 30), str(m.user_name, 80));
    }
  }

  // ================= لوحة المدير =================
  _range(from, to) {
    if (!dateOk(from) || !dateOk(to)) throw new UserError('التاريخ غير صحيح');
    return [from, to];
  }
  _branchSql(branchId, alias) { return branchId ? [` AND ${alias}.branch_id = ?`, [branchId]] : ['', []]; }

  overview(tid, from, to, branchId) {
    this._range(from, to);
    const [bs, bp] = this._branchSql(branchId, 'i');
    const W = `i.tenant_id = ? AND i.status = 'paid' AND substr(i.paid_at, 1, 10) BETWEEN ? AND ?${bs}`;
    const P = [tid, from, to, ...bp];
    const sum = this.get(`SELECT COUNT(*) n, COALESCE(SUM(total),0) total, COALESCE(SUM(discount),0) discount, COALESCE(SUM(tax),0) tax FROM invoices i WHERE ${W}`, ...P);
    const cost = this.get(`SELECT COALESCE(SUM(ii.qty * ii.cost),0) c FROM invoice_items ii JOIN invoices i ON i.tenant_id = ii.tenant_id AND i.id = ii.invoice_id WHERE ${W}`, ...P).c;
    const [vs, vp] = this._branchSql(branchId, 'i');
    const voided = this.get(`SELECT COUNT(*) n, COALESCE(SUM(total),0) total FROM invoices i WHERE i.tenant_id = ? AND i.status = 'void' AND substr(i.voided_at, 1, 10) BETWEEN ? AND ?${vs}`, tid, from, to, ...vp);
    const [ps, pp] = this._branchSql(branchId, 'p');
    const pur = this.get(`SELECT COUNT(*) n, COALESCE(SUM(total),0) total FROM purchases p WHERE p.tenant_id = ? AND p.status = 'active' AND substr(p.created_at, 1, 10) BETWEEN ? AND ?${ps}`, tid, from, to, ...pp);
    const [ss, sp] = this._branchSql(branchId, 's');
    const sh = this.get(`SELECT COUNT(*) n, COALESCE(SUM(difference),0) diff, COALESCE(SUM(CASE WHEN ABS(difference) >= 0.005 THEN 1 ELSE 0 END),0) off FROM shifts s WHERE s.tenant_id = ? AND substr(s.closed_at, 1, 10) BETWEEN ? AND ?${ss}`, tid, from, to, ...sp);
    const [ls, lp] = this._branchSql(branchId, 'st');
    return {
      from, to, count: sum.n, total: round2(sum.total), discount: round2(sum.discount), tax: round2(sum.tax), cost: round2(cost),
      profit: round2(sum.total - sum.tax - cost), average: sum.n ? round2(sum.total / sum.n) : 0, voided, purchases: { n: pur.n, total: round2(pur.total) },
      shifts: { n: sh.n, difference: round2(sh.diff), with_difference: sh.off },
      byBranch: this.all(`SELECT b.id, b.name, COUNT(i.id) n, COALESCE(SUM(i.total),0) total FROM branches b LEFT JOIN invoices i ON i.branch_id = b.id AND i.status = 'paid' AND substr(i.paid_at,1,10) BETWEEN ? AND ?
        WHERE b.tenant_id = ?${branchId ? ' AND b.id = ?' : ''} GROUP BY b.id ORDER BY total DESC`, from, to, tid, ...(branchId ? [branchId] : [])),
      byDay: this.all(`SELECT substr(i.paid_at,1,10) day, COUNT(*) n, SUM(i.total) total FROM invoices i WHERE ${W} GROUP BY day ORDER BY day`, ...P),
      byCashier: this.all(`SELECT i.user_name AS name, COUNT(*) n, SUM(i.total) total FROM invoices i WHERE ${W} GROUP BY i.user_name ORDER BY total DESC`, ...P),
      byMethod: this.all(`SELECT i.method, COUNT(*) n, SUM(i.total) total FROM invoices i WHERE ${W} GROUP BY i.method ORDER BY total DESC`, ...P),
      topProducts: this.all(`SELECT ii.name, SUM(ii.qty) qty, SUM(ii.qty * ii.price) revenue FROM invoice_items ii JOIN invoices i ON i.tenant_id = ii.tenant_id AND i.id = ii.invoice_id
        WHERE ${W} GROUP BY COALESCE(ii.product_id, ii.name) ORDER BY revenue DESC LIMIT 10`, ...P),
      lowStock: this.all(`SELECT p.id, p.name, b.name AS branch, st.qty, p.min_stock FROM stock st JOIN products p ON p.tenant_id = st.tenant_id AND p.id = st.product_id JOIN branches b ON b.id = st.branch_id
        WHERE st.tenant_id = ? AND p.active = 1 AND p.min_stock > 0 AND st.qty <= p.min_stock${ls} ORDER BY st.qty LIMIT 30`, tid, ...lp),
    };
  }

  listInvoices(tid, { from, to, branchId, status, q, limit } = {}) {
    let sql = `SELECT i.id, i.label, i.number, i.status, i.paid_at, i.created_at, i.user_name, i.total, i.method, i.table_label, b.name AS branch_name, d.prefix AS device
      FROM invoices i JOIN branches b ON b.id = i.branch_id LEFT JOIN devices d ON d.id = i.device_id WHERE i.tenant_id = ?`;
    const p = [tid];
    if (from) { sql += ' AND substr(COALESCE(i.paid_at, i.created_at), 1, 10) >= ?'; p.push(from); }
    if (to) { sql += ' AND substr(COALESCE(i.paid_at, i.created_at), 1, 10) <= ?'; p.push(to); }
    if (branchId) { sql += ' AND i.branch_id = ?'; p.push(branchId); }
    if (status) { sql += ' AND i.status = ?'; p.push(status); }
    if (q) { sql += ' AND (i.label LIKE ? OR i.user_name LIKE ?)'; p.push(`%${q}%`, `%${q}%`); }
    sql += ' ORDER BY COALESCE(i.paid_at, i.created_at) DESC LIMIT ?'; p.push(Math.min(Number(limit) || 100, 1000));
    return this.all(sql, ...p);
  }
  getInvoice(tid, id) {
    const inv = this.get('SELECT i.*, b.name AS branch_name FROM invoices i JOIN branches b ON b.id = i.branch_id WHERE i.tenant_id = ? AND i.id = ?', tid, id);
    if (!inv) throw new UserError('الفاتورة غير موجودة', 404);
    inv.items = this.all('SELECT name, barcode, qty, price, cost FROM invoice_items WHERE tenant_id = ? AND invoice_id = ? ORDER BY id', tid, id);
    return inv;
  }
  listPurchases(tid, { from, to, branchId, limit } = {}) {
    let sql = 'SELECT p.*, b.name AS branch_name, (SELECT COUNT(*) FROM purchase_items WHERE tenant_id = p.tenant_id AND purchase_id = p.id) AS items_count FROM purchases p JOIN branches b ON b.id = p.branch_id WHERE p.tenant_id = ?';
    const a = [tid];
    if (from) { sql += ' AND substr(p.created_at, 1, 10) >= ?'; a.push(from); }
    if (to) { sql += ' AND substr(p.created_at, 1, 10) <= ?'; a.push(to); }
    if (branchId) { sql += ' AND p.branch_id = ?'; a.push(branchId); }
    sql += ' ORDER BY p.created_at DESC LIMIT ?'; a.push(Math.min(Number(limit) || 100, 1000));
    return this.all(sql, ...a);
  }
  listShifts(tid, { from, to, branchId, limit } = {}) {
    let sql = 'SELECT s.*, b.name AS branch_name FROM shifts s JOIN branches b ON b.id = s.branch_id WHERE s.tenant_id = ?';
    const a = [tid];
    if (from) { sql += ' AND substr(s.closed_at, 1, 10) >= ?'; a.push(from); }
    if (to) { sql += ' AND substr(s.closed_at, 1, 10) <= ?'; a.push(to); }
    if (branchId) { sql += ' AND s.branch_id = ?'; a.push(branchId); }
    sql += ' ORDER BY s.closed_at DESC LIMIT ?'; a.push(Math.min(Number(limit) || 100, 1000));
    const rows = this.all(sql, ...a);
    for (const r of rows) r.moves = this.all('SELECT amount, reason, created_at, user_name FROM shift_moves WHERE tenant_id = ? AND shift_id = ? ORDER BY id', tid, r.id);
    return rows;
  }

  listProducts(tid, { q, low, limit } = {}) {
    let sql = 'SELECT * FROM products WHERE tenant_id = ? AND active = 1';
    const p = [tid];
    if (q) { sql += ' AND (name LIKE ? OR barcode LIKE ? OR category LIKE ?)'; p.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    sql += ' ORDER BY name LIMIT ?'; p.push(Math.min(Number(limit) || 300, 2000));
    const rows = this.all(sql, ...p);
    const stock = new Map();
    for (const s of this.all('SELECT branch_id, product_id, qty FROM stock WHERE tenant_id = ?', tid)) {
      if (!stock.has(s.product_id)) stock.set(s.product_id, {});
      stock.get(s.product_id)[s.branch_id] = s.qty;
    }
    for (const r of rows) r.stock = stock.get(r.id) || {};
    return low ? rows.filter((r) => r.min_stock > 0 && Object.values(r.stock).some((q2) => q2 <= r.min_stock)) : rows;
  }
  saveProduct(tid, p, userName) {
    const id = p.id || uuid();
    this.tx(() => {
      this.upsertProduct(tid, { ...p, uid: id }, { lenient: false });
      if (!p.id && p.stock && typeof p.stock === 'object') {
        for (const [branchId, qty] of Object.entries(p.stock)) {
          const q = Number(qty);
          if (q > 0) { this._branch(tid, branchId); this._movement(tid, branchId, null, { uid: uuid(), product_uid: id, delta: q, reason: 'رصيد افتتاحي', user_name: userName }); }
        }
      }
    });
    return id;
  }
  archiveProduct(tid, id) {
    if (!this.run('UPDATE products SET active = 0, rev = ? WHERE tenant_id = ? AND id = ?', this.bump(tid), tid, id).changes) throw new UserError('الصنف غير موجود', 404);
  }
  adjustStock(tid, productId, branchId, { delta, set, reason }, userName) {
    this._branch(tid, branchId);
    if (!this.get('SELECT 1 AS x FROM products WHERE tenant_id = ? AND id = ?', tid, productId)) throw new UserError('الصنف غير موجود', 404);
    return this.tx(() => {
      const cur = this.get('SELECT qty FROM stock WHERE branch_id = ? AND product_id = ?', branchId, productId)?.qty || 0;
      const d = set != null && set !== '' ? num(set, 'الكمية', -1e9) - cur : num(delta, 'الكمية', -1e9);
      if (Math.abs(d) < 1e-9) return cur;
      this._movement(tid, branchId, null, { uid: uuid(), product_uid: productId, delta: Math.round(d * 1000) / 1000, reason: str(reason, 200) || 'تسوية من لوحة المدير', user_name: userName });
      return this.get('SELECT qty FROM stock WHERE branch_id = ? AND product_id = ?', branchId, productId).qty;
    });
  }

  listUsers(tid) { return this.all('SELECT id, name, role, active, username FROM users WHERE tenant_id = ? ORDER BY name', tid); }
  saveUser(tid, u) {
    const name = need(u.name, 'الاسم', 80);
    if (!['admin', 'cashier'].includes(u.role)) throw new UserError('الصلاحية غير صحيحة');
    const pin = String(u.pin ?? ''); const password = String(u.password ?? '');
    const username = str(u.username, 40).toLowerCase() || null;
    if (username && !/^[a-z0-9._-]{3,40}$/.test(username)) throw new UserError('اسم المستخدم حروف إنجليزي وأرقام فقط');
    if (pin && !/^\d{4,8}$/.test(pin)) throw new UserError('الرقم السري لازم يكون من 4 إلى 8 أرقام');
    if (password && password.length < 6) throw new UserError('كلمة السر لازم تكون 6 خانات على الأقل');
    return this.tx(() => {
      if (username && this.get('SELECT 1 AS x FROM users WHERE username = ? AND NOT (tenant_id = ? AND id = ?)', username, tid, u.id ?? ''))
        throw new UserError('اسم المستخدم مستخدم قبل كده');
      if (u.id) {
        const old = this.get('SELECT * FROM users WHERE tenant_id = ? AND id = ?', tid, u.id);
        if (!old) throw new UserError('الموظف غير موجود', 404);
        const active = u.active === false || u.active === 0 ? 0 : 1;
        const stillWeb = (u.role === 'admin' && active && (username || old.username));
        if (old.role === 'admin' && old.username && old.active && !stillWeb) {
          const others = this.get(`SELECT COUNT(*) n FROM users WHERE tenant_id = ? AND role = 'admin' AND active = 1 AND username IS NOT NULL AND id != ?`, tid, u.id).n;
          if (!others) throw new UserError('لازم يفضل مدير واحد على الأقل بيدخل من الويب');
        }
        this.run('UPDATE users SET name = ?, role = ?, active = ?, username = ?, rev = ? WHERE tenant_id = ? AND id = ?', name, u.role, active, username ?? old.username, this.bump(tid), tid, u.id);
        if (pin) { const h = hashPin(pin); this.run('UPDATE users SET pin_hash = ?, salt = ? WHERE tenant_id = ? AND id = ?', h.hash, h.salt, tid, u.id); }
        if (password) { const h = hashPin(password); this.run('UPDATE users SET pw_hash = ?, pw_salt = ? WHERE tenant_id = ? AND id = ?', h.hash, h.salt, tid, u.id); }
        return u.id;
      }
      if (!pin) throw new UserError('الرقم السري (PIN) مطلوب');
      if (username && !password) throw new UserError('كلمة السر مطلوبة لو هتدخل من الويب');
      const id = uuid(); const h = hashPin(pin); const w = password ? hashPin(password) : { hash: null, salt: null };
      this.run('INSERT INTO users(tenant_id, id, name, role, pin_hash, salt, username, pw_hash, pw_salt, rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', tid, id, name, u.role, h.hash, h.salt, username, w.hash, w.salt, this.bump(tid));
      return id;
    });
  }

  getSettings(tid) {
    const o = {};
    for (const r of this.all('SELECT key, value FROM settings WHERE tenant_id = ?', tid)) o[r.key] = r.value;
    return o;
  }
  setSettings(tid, obj) {
    this.tx(() => {
      const cur = this.getSettings(tid);
      for (const k of SHARED_KEYS) {
        if (!(k in (obj || {}))) continue;
        const v = str(obj[k], 300);
        if (cur[k] === v) continue;
        this.run('INSERT INTO settings(tenant_id, key, value, rev) VALUES (?, ?, ?, ?) ON CONFLICT(tenant_id, key) DO UPDATE SET value = excluded.value, rev = excluded.rev', tid, k, v, this.bump(tid));
      }
    });
    return this.getSettings(tid);
  }

  salesCSV(tid, from, to, branchId) {
    this._range(from, to);
    const M = { cash: 'كاش', card: 'كارت', wallet: 'محفظة' };
    const rows = [['رقم الفاتورة', 'الفرع', 'التاريخ', 'الكاشير', 'طريقة الدفع', 'الإجمالي']];
    for (const i of this.listInvoices(tid, { from, to, branchId, status: 'paid', limit: 1000 }).reverse()) rows.push([i.label, i.branch_name, i.paid_at, i.user_name, M[i.method] || i.method, i.total]);
    return toCSV(rows);
  }
}

module.exports = { ServerDB, UserError, SHARED_KEYS, SHARED_DEFAULTS, uuid };
