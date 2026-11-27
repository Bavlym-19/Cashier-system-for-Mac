'use strict';
// عميل المزامنة: بيبعت التغييرات المحلية للسيرفر وبينزّل الأصناف والموظفين والإعدادات والمخزون.
// التطبيق بيشتغل بدون إنترنت عادي، والتغييرات بتتجمّع وتتبعت لما النت يرجع.
class SyncClient {
  constructor(db, { fetchFn, intervalMs = 30000, timeoutMs = 15000, debounceMs = 1500 } = {}) {
    this.db = db;
    this.fetchFn = fetchFn || ((...a) => globalThis.fetch(...a));
    this.intervalMs = intervalMs; this.timeoutMs = timeoutMs; this.debounceMs = debounceMs;
    this.running = false; this.online = null; this.timer = null; this.kickTimer = null;
  }

  static normalizeUrl(u) {
    let s = String(u || '').trim().replace(/\/+$/, '');
    if (!s) throw new Error('اكتب عنوان السيرفر');
    if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
    let url;
    try { url = new URL(s); } catch { throw new Error('عنوان السيرفر غير صحيح'); }
    const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname);
    if (url.protocol === 'http:' && !local) throw new Error('عنوان السيرفر لازم يبدأ بـ https:// (الاتصال المشفّر)');
    return url.origin;
  }

  async _request(method, path, body, token) {
    const url = this.db.kvGet('server_url') + path;
    let res;
    try {
      res = await this.fetchFn(url, {
        method, signal: AbortSignal.timeout(this.timeoutMs),
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch { const e = new Error('مفيش اتصال بالسيرفر'); e.offline = true; throw e; }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(j.error || `خطأ من السيرفر (${res.status})`); e.status = res.status; throw e; }
    return j;
  }

  async activate(url, code, deviceName) {
    const origin = SyncClient.normalizeUrl(url);
    let res;
    try {
      res = await this.fetchFn(origin + '/api/device/activate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({ code: String(code || '').trim(), name: deviceName || '' }),
      });
    } catch { throw new Error('مش قادر أوصل للسيرفر. اتأكد من العنوان ومن الإنترنت'); }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || 'فشل التفعيل');
    this.db.linkDevice({ server_url: origin, device_token: j.token, tenant_name: j.tenant.name, branch_name: j.branch.name, device_prefix: j.device.prefix });
    await this.syncOnce();
    return this.status();
  }

  async syncOnce() {
    if (!this.db.isLinked() || this.running) return this.status();
    this.running = true;
    try {
      const token = this.db.kvGet('device_token');
      for (let i = 0; i < 100; i++) {                       // نرفع على دفعات لحد ما يخلص
        const { ops, ack } = this.db.collectPush(200);
        if (!ops.length) break;
        const r = await this._request('POST', '/api/sync/push', { ops }, token);
        this.db.markPushed(ack, r.errors || []);
      }
      const d = await this._request('GET', `/api/sync/pull?since=${Number(this.db.kvGet('last_rev') || 0)}`, null, token);
      this.db.applyPull(d);
      this.db.kvSet('last_sync', new Date().toISOString().replace('T', ' ').slice(0, 19));
      if (!(this.db.kvGet('last_error') || '').startsWith('رفض السيرفر')) this.db.kvSet('last_error', null);
      this.online = true;
    } catch (e) {
      this.online = e.offline ? false : this.online;
      this.db.kvSet('last_error', e.message);
      if (e.status === 401) this.db.kvSet('revoked', '1');
    } finally { this.running = false; }
    return this.status();
  }

  // بعد أي عملية بيع أو تعديل: ابعت قريباً (بدون ما نعمل طلب لكل ضغطة)
  kick() {
    if (!this.db.isLinked()) return;
    clearTimeout(this.kickTimer);
    this.kickTimer = setTimeout(() => this.syncOnce().catch(() => {}), this.debounceMs);
    this.kickTimer.unref?.();
  }

  start() {
    this.stop();
    this.timer = setInterval(() => this.syncOnce().catch(() => {}), this.intervalMs);
    this.timer.unref?.();
    setTimeout(() => this.syncOnce().catch(() => {}), 2000).unref?.();
  }
  stop() { clearInterval(this.timer); clearTimeout(this.kickTimer); }

  status() { return { ...this.db.syncInfo(), online: this.online, syncing: this.running }; }
}

module.exports = { SyncClient };
