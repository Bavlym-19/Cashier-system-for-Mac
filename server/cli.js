'use strict';
// أدوات إدارة العملاء من الـ Terminal (إنت بس اللي بتعمل حسابات العملاء):
//   node server/cli.js create-tenant --name "سوبرماركت النور" --username noor --password "كلمة-سر-قوية" --pin 1234 [--owner "اسم المالك"] [--branch "الفرع الرئيسي"]
//   node server/cli.js list
//   node server/cli.js reset-password --username noor --password "جديدة123"
//   node server/cli.js suspend --id <tenant-id>      (إيقاف حساب عميل لم يدفع)
//   node server/cli.js resume  --id <tenant-id>
const path = require('node:path');
const fs = require('node:fs');
const { ServerDB } = require('./db');

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i];
    else o._.push(argv[i]);
  }
  return o;
}

function main(argv, out = console.log) {
  const a = args(argv);
  const dir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  fs.mkdirSync(dir, { recursive: true });
  const db = new ServerDB(path.join(dir, 'server.db'));
  try {
    switch (a._[0]) {
      case 'create-tenant': {
        const r = db.createTenant({ name: a.name, ownerName: a.owner, username: a.username, password: a.password, pin: a.pin, branchName: a.branch });
        out(`تم إنشاء المحل.\nاسم الدخول للوحة المدير: ${String(a.username).toLowerCase()}\nمعرّف المحل: ${r.tenantId}`);
        break;
      }
      case 'list':
        for (const t of db.listTenants()) out(`${t.active ? '✔' : '✘'} ${t.name} | مستخدم: ${t.owner_username} | فروع: ${t.branches} | أجهزة: ${t.devices} | ${t.id}`);
        break;
      case 'reset-password': db.resetPassword(a.username, a.password); out('تم تغيير كلمة السر.'); break;
      case 'suspend': db.setTenantActive(a.id, false); out('تم إيقاف الحساب (الأجهزة هتفضل تبيع أوفلاين لكن مش هتتزامن).'); break;
      case 'resume': db.setTenantActive(a.id, true); out('تم تشغيل الحساب.'); break;
      default: out('الأوامر: create-tenant | list | reset-password | suspend | resume');
    }
  } finally { db.close(); }
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (e) { console.error('خطأ:', e.message); process.exit(1); }
}
module.exports = { main };
