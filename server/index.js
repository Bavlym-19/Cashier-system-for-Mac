'use strict';
// تشغيل السيرفر:  node server/index.js
// متغيرات البيئة: PORT (3000)، HOST (0.0.0.0)، DATA_DIR (./data)، POS_SECRET، TRUST_PROXY=1 لو وراء Caddy/Nginx
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ServerDB } = require('./db');
const { createApp } = require('./app');

function loadSecret(dir) {
  if (process.env.POS_SECRET) return process.env.POS_SECRET;
  const f = path.join(dir, 'secret.key');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
}

// نسخة احتياطية يومية (آخر 14 نسخة)
function dailyBackup(db, dir, keep = 14) {
  const bdir = path.join(dir, 'backups');
  fs.mkdirSync(bdir, { recursive: true });
  const out = path.join(bdir, `server-${new Date().toISOString().slice(0, 10)}.db`);
  if (!fs.existsSync(out)) db.db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  const files = fs.readdirSync(bdir).filter((f) => /^server-.*\.db$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) fs.unlinkSync(path.join(bdir, f));
}

function start() {
  const dir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  fs.mkdirSync(dir, { recursive: true });
  const db = new ServerDB(path.join(dir, 'server.db'));
  const app = createApp({ db, secret: loadSecret(dir), trustProxy: process.env.TRUST_PROXY === '1', secureCookie: process.env.COOKIE_SECURE === '1', log: console.error });
  const server = app.server();
  const port = Number(process.env.PORT || 3000);
  server.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`السيرفر شغال على المنفذ ${port} — البيانات في ${dir}`));
  try { dailyBackup(db, dir); } catch (e) { console.error('فشل النسخ الاحتياطي:', e.message); }
  setInterval(() => { try { dailyBackup(db, dir); } catch (e) { console.error('فشل النسخ الاحتياطي:', e.message); } }, 6 * 3600 * 1000).unref();
  const stop = () => { server.close(() => { db.close(); process.exit(0); }); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  return { server, db };
}

if (require.main === module) start();
module.exports = { start, dailyBackup };
