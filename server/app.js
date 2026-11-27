'use strict';
// طبقة HTTP: بدون أي حزم خارجية (http + node:sqlite فقط)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { UserError } = require('./db');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
};
const SESSION_MS = 12 * 3600 * 1000;

const sign = (secret, payload) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
};
function verify(secret, token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const exp = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(mac); const b = Buffer.from(exp);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return p.exp > Date.now() ? p : null; } catch { return null; }
}

class Limiter {
  constructor(max, windowMs) { this.max = max; this.windowMs = windowMs; this.m = new Map(); }
  blocked(key) { const e = this.m.get(key); return !!e && e.until > Date.now() && e.n >= this.max; }
  fail(key) {
    const now = Date.now(); let e = this.m.get(key);
    if (!e || e.until <= now) e = { n: 0, until: now + this.windowMs };
    e.n++; this.m.set(key, e);
    if (this.m.size > 5000) for (const [k, v] of this.m) if (v.until <= now) this.m.delete(k);
  }
  reset(key) { this.m.delete(key); }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new UserError('الطلب كبير جداً', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!n) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new UserError('بيانات غير صحيحة')); }
    });
    req.on('error', reject);
  });
}

function createApp({ db, secret, webDir = path.join(__dirname, 'web'), trustProxy = false, secureCookie = false, log = () => {} }) {
  const loginLimiter = new Limiter(8, 10 * 60 * 1000);
  const activateLimiter = new Limiter(10, 10 * 60 * 1000);
  const routes = [];
  const route = (method, pattern, auth, fn) => routes.push({ method, auth, fn, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$') });
  const ipOf = (req) => (trustProxy && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.socket.remoteAddress) || '';
  const q = (c, k) => c.query.get(k) || undefined;

  // ---- عام ----
  route('GET', '/api/health', 'public', () => ({ ok: true }));
  route('POST', '/api/auth/login', 'public', (c) => {
    const username = String(c.body.username || '').toLowerCase().slice(0, 40);
    const key = `${ipOf(c.req)}|${username}`;
    if (loginLimiter.blocked(key)) throw new UserError('محاولات كتير غلط، جرّب بعد شوية', 429);
    let m;
    try { m = db.authManager(username, c.body.password); } catch (e) { loginLimiter.fail(key); throw e; }
    loginLimiter.reset(key);
    const token = sign(secret, { u: m.userId, t: m.tenantId, exp: Date.now() + SESSION_MS });
    const secure = secureCookie || c.req.headers['x-forwarded-proto'] === 'https';
    c.setCookie = `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`;
    return { name: m.name, tenant: m.tenantName };
  });
  route('POST', '/api/auth/logout', 'public', (c) => { c.setCookie = 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'; return { ok: true }; });
  route('GET', '/api/auth/me', 'manager', (c) => ({ name: c.me.name, tenant: c.me.tenantName }));
  route('POST', '/api/device/activate', 'public', (c) => {
    const key = ipOf(c.req);
    if (activateLimiter.blocked(key)) throw new UserError('محاولات كتير، جرّب بعد شوية', 429);
    try { return db.activate(c.body.code); } catch (e) { activateLimiter.fail(key); throw e; }
  });

  // ---- الأجهزة (مزامنة) ----
  route('POST', '/api/sync/push', 'device', (c) => db.push(c.device, c.body.ops));
  route('GET', '/api/sync/pull', 'device', (c) => db.pull(c.device, q(c, 'since')));

  // ---- لوحة المدير ----
  const M = '/api/m';
  const tid = (c) => c.me.tenantId;
  route('GET', `${M}/overview`, 'manager', (c) => db.overview(tid(c), q(c, 'from'), q(c, 'to'), q(c, 'branch')));
  route('GET', `${M}/invoices`, 'manager', (c) => db.listInvoices(tid(c), { from: q(c, 'from'), to: q(c, 'to'), branchId: q(c, 'branch'), status: q(c, 'status'), q: q(c, 'q'), limit: q(c, 'limit') }));
  route('GET', `${M}/invoices/:id`, 'manager', (c) => db.getInvoice(tid(c), c.params.id));
  route('GET', `${M}/purchases`, 'manager', (c) => db.listPurchases(tid(c), { from: q(c, 'from'), to: q(c, 'to'), branchId: q(c, 'branch') }));
  route('GET', `${M}/shifts`, 'manager', (c) => db.listShifts(tid(c), { from: q(c, 'from'), to: q(c, 'to'), branchId: q(c, 'branch') }));
  route('GET', `${M}/products`, 'manager', (c) => db.listProducts(tid(c), { q: q(c, 'q'), low: q(c, 'low') === '1' }));
  route('POST', `${M}/products`, 'manager', (c) => ({ id: db.saveProduct(tid(c), c.body, c.me.name) }));
  route('POST', `${M}/products/:id/archive`, 'manager', (c) => { db.archiveProduct(tid(c), c.params.id); return { ok: true }; });
  route('POST', `${M}/products/:id/adjust`, 'manager', (c) => ({ qty: db.adjustStock(tid(c), c.params.id, c.body.branch_id, c.body, c.me.name) }));
  route('GET', `${M}/branches`, 'manager', (c) => db.listBranches(tid(c)));
  route('POST', `${M}/branches`, 'manager', (c) => ({ id: db.addBranch(tid(c), c.body.name) }));
  route('GET', `${M}/devices`, 'manager', (c) => db.listDevices(tid(c)));
  route('POST', `${M}/branches/:id/device`, 'manager', (c) => db.createActivation(tid(c), c.params.id, c.body.name));
  route('POST', `${M}/devices/:id/revoke`, 'manager', (c) => { db.revokeDevice(tid(c), c.params.id); return { ok: true }; });
  route('GET', `${M}/users`, 'manager', (c) => db.listUsers(tid(c)));
  route('POST', `${M}/users`, 'manager', (c) => ({ id: db.saveUser(tid(c), c.body) }));
  route('GET', `${M}/settings`, 'manager', (c) => db.getSettings(tid(c)));
  route('POST', `${M}/settings`, 'manager', (c) => db.setSettings(tid(c), c.body));
  route('GET', `${M}/export/sales.csv`, 'manager', (c) => { c.csv = db.salesCSV(tid(c), q(c, 'from'), q(c, 'to'), q(c, 'branch')); return null; });

  function headers(extra = {}) {
    return { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', ...extra };
  }
  const send = (res, status, obj, extra = {}) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, headers({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra }));
    res.end(body);
  };

  function serveStatic(req, res, pathname) {
    let rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
    const file = path.normalize(path.join(webDir, rel));
    if (!file.startsWith(path.normalize(webDir + path.sep)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404, headers({ 'Content-Type': 'text/plain; charset=utf-8' })); return res.end('غير موجود');
    }
    const ext = path.extname(file);
    const h = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
    if (ext === '.html') h['Content-Security-Policy'] = "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
    res.writeHead(200, headers(h));
    fs.createReadStream(file).pipe(res);
  }

  const handler = async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
        return serveStatic(req, res, url.pathname);
      }
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) return send(res, 404, { error: 'غير موجود' });
      const c = { req, res, query: url.searchParams, params: r.re.exec(url.pathname).groups || {}, body: {}, setCookie: null };
      if (req.method === 'POST') {
        if (!String(req.headers['content-type'] || '').includes('application/json')) throw new UserError('نوع الطلب غير مدعوم', 415);
        c.body = await readBody(req, r.auth === 'device' ? 8e6 : 1e6);
      }
      if (r.auth === 'manager') {
        const cookie = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '');
        const s = cookie && verify(secret, cookie[1]);
        c.me = s && db.managerById(s.t, s.u);
        if (!c.me) throw new UserError('سجّل الدخول الأول', 401);
      } else if (r.auth === 'device') {
        const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
        c.device = db.deviceByToken(m && m[1]);
        if (!c.device) throw new UserError('الجهاز غير مفعّل أو اتلغى تفعيله', 401);
      }
      const out = r.fn(c);
      if (c.csv != null) {
        res.writeHead(200, headers({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="sales.csv"', 'Cache-Control': 'no-store' }));
        return res.end(c.csv);
      }
      send(res, 200, out, c.setCookie ? { 'Set-Cookie': c.setCookie } : {});
    } catch (e) {
      if (e instanceof UserError) return send(res, e.status, { error: e.message });
      log('خطأ:', e);
      send(res, 500, { error: 'حصل خطأ في السيرفر' });
    }
  };

  return { handler, server: () => http.createServer(handler) };
}

module.exports = { createApp };
