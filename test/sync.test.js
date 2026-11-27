'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { PosDB } = require('../src/db');
const { SyncClient } = require('../src/sync');
const { ServerDB } = require('../server/db');
const { createApp } = require('../server/app');

const admin = { id: 1, name: 'المدير', role: 'admin' };

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'possrv-'));
  const sdb = new ServerDB(path.join(dir, 's.db'));
  const t = sdb.createTenant({ name: 'محل تجربة', ownerName: 'أحمد', username: 'owner', password: 'secret12', pin: '4321', branchName: 'الرئيسي' });
  sdb.setSettings(t.tenantId, { require_shift: '0' });
  const app = createApp({ db: sdb, secret: 'test-secret', webDir: path.join(__dirname, '..', 'server', 'web'), log: () => {} });
  const server = app.server();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  const mkDevice = async (branchId, name) => {
    const a = sdb.createActivation(t.tenantId, branchId, name);
    const db = new PosDB(':memory:'); db.setSettings({ require_shift: '0' });
    const c = new SyncClient(db, { timeoutMs: 3000 });
    await c.activate(url, a.code, name);
    return { db, c };
  };
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  return { sdb, t, url, mkDevice, close };
}
async function mgr(url, username = 'owner', password = 'secret12') {
  const r = await fetch(url + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  const call = async (p, body) => {
    const x = await fetch(url + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    return { status: x.status, body: await x.json().catch(() => ({})) };
  };
  return { status: r.status, cookie, call };
}

test('تفعيل جهازين وتزامن الأصناف والمخزون والفواتير', async () => {
  const S = await setup();
  try {
    const b2 = S.sdb.addBranch(S.t.tenantId, 'فرع 2');
    const A = await S.mkDevice(S.t.branchId, 'كاشير 1');
    const B = await S.mkDevice(b2, 'كاشير 2');
    assert.ok(A.db.isLinked() && B.db.isLinked());

    const pid = A.db.saveProduct({ barcode: '111', name: 'كومبو', price: 50, cost: 30, stock: 10 }, admin);
    await A.c.syncOnce(); await B.c.syncOnce();
    const pb = B.db.getByBarcode('111');
    assert.equal(pb.name, 'كومبو');
    assert.equal(pb.stock, 0, 'فرع 2 مخزونه صفر');

    A.db.saveInvoice({ status: 'paid', items: [{ product_id: pid, qty: 3 }], method: 'cash', amount_paid: 150 }, admin);
    A.db.savePurchase({ items: [{ product_id: pid, qty: 10, cost: 30 }], paid_from_drawer: 0 }, admin);
    await A.c.syncOnce();
    assert.equal(A.db.getByBarcode('111').stock, 17);
    assert.equal(A.db.pendingCount(), 0);

    const M = await mgr(S.url);
    assert.equal(M.status, 200);
    const day = new Date().toISOString().slice(0, 10);
    const ov = await M.call(`/api/m/overview?from=2000-01-01&to=2100-01-01`);
    assert.equal(ov.status, 200);
    assert.equal(ov.body.count, 1);
    const inv = await M.call('/api/m/invoices');
    assert.equal(inv.body.length ?? inv.body.rows?.length, 1);
    const prods = await M.call('/api/m/products');
    assert.equal(JSON.stringify(prods.body).includes('كومبو'), true);
  } finally { await S.close(); }
});

test('بدون إنترنت: البيع يكمل ويتبعت لما السيرفر يرجع، ومفيش تكرار', async () => {
  const S = await setup();
  try {
    const A = await S.mkDevice(S.t.branchId, 'كاشير 1');
    const pid = A.db.saveProduct({ barcode: '222', name: 'شيبسي', price: 10, cost: 6, stock: 20 }, admin);
    await A.c.syncOnce();
    const goodUrl = A.db.kvGet('server_url');
    A.db.kvSet('server_url', 'http://127.0.0.1:1');           // السيرفر مش متاح
    A.db.saveInvoice({ status: 'paid', items: [{ product_id: pid, qty: 2 }], method: 'cash', amount_paid: 20 }, admin);
    const st = await A.c.syncOnce();
    assert.equal(st.online, false);
    assert.ok(A.db.pendingCount() > 0);
    assert.equal(A.db.getByBarcode('222').stock, 18, 'الكمية المحلية بتتخصم فوراً');
    A.db.kvSet('server_url', goodUrl);
    await A.c.syncOnce();
    assert.equal(A.db.pendingCount(), 0);
    // إعادة إرسال نفس العمليات مرتين ما تكررش
    const M = await mgr(S.url);
    await A.c.syncOnce();
    const inv = await M.call('/api/m/invoices');
    assert.equal((inv.body.length ?? inv.body.rows?.length), 1);
    assert.equal(A.db.getByBarcode('222').stock, 18);
  } finally { await S.close(); }
});

test('جهازين في نفس الفرع: المخزون بيتجمّع صح', async () => {
  const S = await setup();
  try {
    const A = await S.mkDevice(S.t.branchId, 'كاشير 1');
    const B = await S.mkDevice(S.t.branchId, 'كاشير 2');
    const pid = A.db.saveProduct({ barcode: '333', name: 'مياه', price: 5, cost: 3, stock: 30 }, admin);
    await A.c.syncOnce(); await B.c.syncOnce();
    const pidB = B.db.getByBarcode('333').id;
    A.db.saveInvoice({ status: 'paid', items: [{ product_id: pid, qty: 4 }], method: 'cash', amount_paid: 20 }, admin);
    B.db.saveInvoice({ status: 'paid', items: [{ product_id: pidB, qty: 6 }], method: 'cash', amount_paid: 30 }, admin);
    await A.c.syncOnce(); await B.c.syncOnce(); await A.c.syncOnce();
    assert.equal(A.db.getByBarcode('333').stock, 20);
    assert.equal(B.db.getByBarcode('333').stock, 20);
  } finally { await S.close(); }
});

test('جهاز اتلغى بيتوقف، وكود التفعيل بيشتغل مرة واحدة', async () => {
  const S = await setup();
  try {
    const a = S.sdb.createActivation(S.t.tenantId, S.t.branchId, 'x');
    const db1 = new PosDB(':memory:'); const c1 = new SyncClient(db1);
    await c1.activate(S.url, a.code, 'x');
    const db2 = new PosDB(':memory:'); const c2 = new SyncClient(db2);
    await assert.rejects(() => c2.activate(S.url, a.code, 'y'), /غير صحيح|اتستخدم/);
    assert.equal(db2.isLinked(), false);
    const dev = S.sdb.listDevices(S.t.tenantId)[0];
    S.sdb.revokeDevice(S.t.tenantId, dev.id);
    const st = await c1.syncOnce();
    assert.equal(st.revoked, true);
  } finally { await S.close(); }
});

test('أمان لوحة المدير: بدون دخول مرفوض، عزل بين المحلات، ومحاولات كتير تتحجب', async () => {
  const S = await setup();
  try {
    const t2 = S.sdb.createTenant({ name: 'محل تاني', ownerName: 'س', username: 'other', password: 'secret34', pin: '1111' });
    const raw = await fetch(S.url + '/api/m/overview');
    assert.equal(raw.status, 401);
    const M2 = await mgr(S.url, 'other', 'secret34');
    const A = await S.mkDevice(S.t.branchId, 'كاشير');
    A.db.saveProduct({ barcode: '444', name: 'سري', price: 1, cost: 1, stock: 1 }, admin);
    await A.c.syncOnce();
    const p2 = await M2.call('/api/m/products');
    assert.equal(JSON.stringify(p2.body).includes('سري'), false);
    // CSRF: POST بدون JSON مرفوض
    const bad = await fetch(S.url + '/api/m/branches', { method: 'POST', headers: { 'Content-Type': 'text/plain', Cookie: M2.cookie }, body: 'name=x' });
    assert.ok(bad.status >= 400);
    let blocked = false;
    for (let i = 0; i < 15; i++) { const r = await mgr(S.url, 'owner', 'wrong' + i); if (r.status === 429) { blocked = true; break; } }
    assert.equal(blocked, true);
  } finally { await S.close(); }
});

test('العروض بتتزامن للكاشير من لوحة المدير', async () => {
  const S = await setup();
  try {
    const A = await S.mkDevice(S.t.branchId, 'كاشير');
    const M = await mgr(S.url);
    const r = await M.call('/api/m/products', { name: 'شاي', barcode: '555', price: 20, cost: 10, sale_price: 15, sale_from: '2000-01-01', sale_to: '2100-01-01' });
    assert.equal(r.status, 200);
    await A.c.syncOnce();
    const p = A.db.getByBarcode('555');
    assert.equal(p.sale_price, 15); assert.equal(p.eff_price, 15);
    // السيرفر بيرفض سعر عرض أعلى من السعر
    const bad = await M.call('/api/m/products', { name: 'ب', price: 10, sale_price: 12 });
    assert.equal(bad.status, 400);
    // تعديل من الكاشير بيروح للسيرفر
    A.db.saveProduct({ id: p.id, barcode: '555', name: 'شاي', price: 20, cost: 10, sale_price: '' }, admin);
    await A.c.syncOnce();
    const list = await M.call('/api/m/products');
    assert.equal(list.body.find((x) => x.barcode === '555').sale_price, null);
  } finally { await S.close(); }
});
