'use strict';
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
  const day = (d) => { const x = new Date(d); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`; };
  const S = { me: null, branches: [], branch: '', preset: 'today', cur: 'ج.م', settings: {} };
  const today = () => day(new Date());
  const onSale = (p) => {
    if (p.sale_price == null || (p.sale_from && today() < p.sale_from) || (p.sale_to && today() > p.sale_to)) return false;
    const d = String(p.sale_days || '').split(',').filter(Boolean);
    return !d.length || d.includes(String(new Date(today() + 'T12:00:00').getDay()));
  };
  const DAYS = [['6', 'سبت'], ['0', 'أحد'], ['1', 'اثنين'], ['2', 'ثلاثاء'], ['3', 'أربعاء'], ['4', 'خميس'], ['5', 'جمعة']];
  const METHOD = { cash: 'كاش', card: 'كارت', wallet: 'محفظة' };

  let tt;
  function toast(msg, kind = '') { const t = $('#toast'); t.textContent = msg; t.className = 'on ' + kind; clearTimeout(tt); tt = setTimeout(() => { t.className = ''; }, 3200); }

  async function api(path, body) {
    const r = await fetch('/api/' + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' });
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 && S.me) { S.me = null; showLogin(); throw new Error('انتهت الجلسة، سجّل دخول تاني'); }
    if (!r.ok) throw new Error(j.error || 'حصل خطأ');
    return j;
  }
  const A = (p, b) => api('m/' + p, b);

  function range() {
    const now = new Date(); const t = day(now);
    if (S.preset === 'today') return [t, t];
    if (S.preset === 'yesterday') { const y = day(new Date(now - 864e5)); return [y, y]; }
    if (S.preset === 'week') return [day(new Date(now - 6 * 864e5)), t];
    if (S.preset === 'month') return [t.slice(0, 8) + '01', t];
    return [S.from || t, S.to || t];
  }
  const qs = (extra = {}) => { const [from, to] = range(); const o = { from, to, ...(S.branch ? { branch: S.branch } : {}), ...extra }; return '?' + new URLSearchParams(o); };

  function filters() {
    const P = [['today', 'النهارده'], ['yesterday', 'امبارح'], ['week', '7 أيام'], ['month', 'الشهر'], ['custom', 'فترة']];
    return `<div class="chips">${P.map(([k, l]) => `<button data-act="preset" data-v="${k}" class="${S.preset === k ? 'on' : ''}">${l}</button>`).join('')}</div>
      ${S.preset === 'custom' ? `<div class="row" style="margin-bottom:10px"><input id="f-from" type="date" value="${esc(range()[0])}" style="flex:1"><input id="f-to" type="date" value="${esc(range()[1])}" style="flex:1"><button data-act="applyRange">تطبيق</button></div>` : ''}
      ${S.branches.length > 1 ? `<select id="f-branch" style="margin-bottom:10px"><option value="">كل الفروع</option>${S.branches.map((b) => `<option value="${esc(b.id)}" ${S.branch === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select>` : ''}`;
  }

  // ---------- الشاشة العامة ----------
  const TABS = [['home', '📊', 'الرئيسية'], ['invoices', '🧾', 'الفواتير'], ['products', '📦', 'المنتجات'], ['shifts', '💰', 'الورديات'], ['purchases', '🛒', 'المشتريات'], ['branches', '🏪', 'الفروع'], ['staff', '👥', 'الموظفون'], ['settings', '⚙️', 'الإعدادات']];
  function shell(view) {
    $('#app').innerHTML = `<div class="top"><b>${esc(S.me.tenant)}</b><button data-act="refresh">تحديث</button><button data-act="logout">خروج</button></div>
      <main id="main"></main><nav class="bar">${TABS.map(([k, i, l]) => `<a href="#/${k}" class="${k === view ? 'on' : ''}"><i>${i}</i>${l}</a>`).join('')}</nav>`;
  }
  const loading = () => { $('#main').innerHTML = '<div class="empty">جاري التحميل…</div>'; };
  const view = () => (location.hash.replace(/^#\//, '').split('/')[0] || 'home');

  async function route() {
    if (!S.me) return showLogin();
    const v = VIEWS[view()] ? view() : 'home';
    shell(v); loading();
    try { await VIEWS[v](); } catch (e) { if (S.me) $('#main').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
  }

  function showLogin(msg = '') {
    $('#app').innerHTML = `<div class="login"><h1>لوحة المدير</h1><div class="card">
      <label>اسم المستخدم</label><input id="u" dir="ltr" autocomplete="username" autocapitalize="none">
      <label>كلمة السر</label><input id="p" type="password" dir="ltr" autocomplete="current-password">
      ${msg ? `<div class="err">${esc(msg)}</div>` : ''}<div id="le"></div>
      <button class="pri" style="width:100%;margin-top:14px" data-act="login">دخول</button></div></div>`;
    $('#u').focus();
  }
  async function doLogin() {
    try {
      const r = await api('auth/login', { username: $('#u').value, password: $('#p').value });
      S.me = r; await boot();
    } catch (e) { $('#le').innerHTML = `<div class="err">${esc(e.message)}</div>`; }
  }

  // ---------- الرئيسية ----------
  async function vHome() {
    const d = await A('overview' + qs());
    const maxDay = Math.max(1, ...d.byDay.map((x) => x.total));
    $('#main').innerHTML = filters() + `
      <div class="kpis"><div class="kpi"><small>المبيعات</small><b>${fmt(d.total)}</b></div><div class="kpi"><small>عدد الفواتير</small><b>${d.count}</b></div>
      <div class="kpi"><small>الربح التقريبي</small><b>${fmt(d.profit)}</b></div><div class="kpi"><small>متوسط الفاتورة</small><b>${fmt(d.average)}</b></div>
      <div class="kpi"><small>المشتريات</small><b>${fmt(d.purchases.total)}</b></div><div class="kpi"><small>فواتير ملغاة</small><b>${d.voided.n}</b></div></div>
      ${d.shifts.with_difference ? `<div class="card" style="border-color:#f3b4b4"><h3>⚠️ ورديات فيها فرق في الخزنة</h3><div>${d.shifts.with_difference} وردية — إجمالي الفرق <b class="num">${fmt(d.shifts.difference)}</b> <a href="#/shifts">التفاصيل</a></div></div>` : ''}
      ${S.branches.length > 1 ? `<div class="card"><h3>الفروع</h3><div class="list">${d.byBranch.map((b) => `<div class="it"><div class="main"><b>${esc(b.name)}</b><small>${b.n} فاتورة</small></div><span class="amt">${fmt(b.total)}</span></div>`).join('')}</div></div>` : ''}
      <div class="card"><h3>المبيعات بالأيام</h3><div class="bars">${d.byDay.length ? d.byDay.map((x) => `<div class="b"><span class="l">${esc(x.day.slice(5))}</span><div class="f" style="width:${Math.round(x.total / maxDay * 60)}%"></div><em>${fmt(x.total)}</em></div>`).join('') : '<div class="empty">مفيش مبيعات في الفترة دي</div>'}</div></div>
      <div class="card"><h3>الأكتر مبيعاً</h3><div class="list">${d.topProducts.map((p) => `<div class="it"><div class="main"><b>${esc(p.name)}</b><small>الكمية ${fmt(p.qty)}</small></div><span class="amt">${fmt(p.revenue)}</span></div>`).join('') || '<div class="empty">—</div>'}</div></div>
      <div class="card"><h3>حسب الكاشير</h3><div class="list">${d.byCashier.map((c) => `<div class="it"><div class="main"><b>${esc(c.name)}</b><small>${c.n} فاتورة</small></div><span class="amt">${fmt(c.total)}</span></div>`).join('') || '<div class="empty">—</div>'}</div></div>
      <div class="card"><h3>طرق الدفع</h3><div class="list">${d.byMethod.map((c) => `<div class="it"><div class="main"><b>${esc(METHOD[c.method] || c.method)}</b><small>${c.n} فاتورة</small></div><span class="amt">${fmt(c.total)}</span></div>`).join('') || '<div class="empty">—</div>'}</div></div>
      <div class="card"><h3>أصناف قاربت على الخلوص</h3><div class="list">${d.lowStock.map((p) => `<div class="it"><div class="main"><b>${esc(p.name)}</b><small>${esc(p.branch)}</small></div><span class="tag low num">${fmt(p.qty)} / ${fmt(p.min_stock)}</span></div>`).join('') || '<div class="empty">كله تمام ✔</div>'}</div></div>
      <a href="/api/m/export/sales.csv${qs()}" download><button style="width:100%">تصدير المبيعات (Excel/CSV)</button></a>`;
  }

  // ---------- الفواتير ----------
  async function vInvoices() {
    const rows = await A('invoices' + qs({ limit: 200, q: S.q || '' }));
    $('#main').innerHTML = filters() + `<input id="f-q" type="search" placeholder="بحث برقم الفاتورة أو الكاشير" value="${esc(S.q || '')}" style="margin-bottom:10px">
      <div class="card"><div class="list">${rows.map((i) => `<div class="it" data-act="invoice" data-id="${esc(i.id)}" style="cursor:pointer"><div class="main"><b>${esc(i.label || '#' + i.number)} ${i.status === 'void' ? '<span class="tag bad">ملغاة</span>' : i.status !== 'paid' ? '<span class="tag low">مفتوحة</span>' : ''}</b>
        <small>${esc((i.paid_at || i.created_at || '').slice(0, 16))} · ${esc(i.user_name)}${S.branches.length > 1 ? ' · ' + esc(i.branch_name) : ''} · ${esc(METHOD[i.method] || '')}</small></div><span class="amt">${fmt(i.total)}</span></div>`).join('') || '<div class="empty">مفيش فواتير</div>'}</div></div>`;
  }
  async function showInvoice(id) {
    const i = await A('invoices/' + encodeURIComponent(id));
    sheet(`<h3>فاتورة ${esc(i.label || i.number)}</h3><small>${esc((i.paid_at || i.created_at || '').slice(0, 16))} · ${esc(i.user_name)} · ${esc(i.branch_name)}</small>
      <table class="mini" style="margin-top:8px"><tr><th>الصنف</th><th>كمية</th><th>سعر</th><th>إجمالي</th></tr>${i.items.map((x) => `<tr><td>${esc(x.name)}</td><td class="num">${fmt(x.qty)}</td><td class="num">${fmt(x.price)}</td><td class="num">${fmt(x.qty * x.price)}</td></tr>`).join('')}</table>
      <div class="list" style="margin-top:8px"><div class="it"><div class="main">المجموع</div><span class="amt">${fmt(i.subtotal)}</span></div>${i.discount ? `<div class="it"><div class="main">خصم</div><span class="amt">${fmt(i.discount)}</span></div>` : ''}${i.tax ? `<div class="it"><div class="main">ضريبة</div><span class="amt">${fmt(i.tax)}</span></div>` : ''}
      <div class="it"><div class="main"><b>الإجمالي</b></div><span class="amt">${fmt(i.total)}</span></div></div>
      ${i.status === 'void' ? `<div class="err">ملغاة: ${esc(i.void_reason)}</div>` : ''}<button style="width:100%;margin-top:10px" data-act="closeSheet">إغلاق</button>`);
  }

  // ---------- المنتجات ----------
  async function vProducts() {
    const rows = await A('products?' + new URLSearchParams({ q: S.pq || '', ...(S.low ? { low: '1' } : {}) }));
    S.prods = rows;
    const tot = (p) => Object.values(p.stock).reduce((a, b) => a + b, 0);
    $('#main').innerHTML = `<div class="row" style="margin-bottom:10px"><input id="f-pq" type="search" placeholder="ابحث بالاسم أو الباركود" value="${esc(S.pq || '')}" class="grow"><button class="pri" data-act="newProduct">+ صنف</button></div>
      <div class="chips"><button data-act="toggleLow" class="${S.low ? 'on' : ''}">الناقص فقط</button></div>
      <div class="card"><div class="list">${rows.map((p) => `<div class="it" data-act="editProduct" data-id="${esc(p.id)}" style="cursor:pointer"><div class="main"><b>${esc(p.name)}</b><small class="num">${esc(p.barcode || 'بدون باركود')} · ${onSale(p) ? `<s>${fmt(p.price)}</s> ${fmt(p.sale_price)}` : fmt(p.price)}</small></div>${onSale(p) ? '<span class="tag ok">عرض</span>' : p.sale_price != null ? '<span class="tag">عرض مجدول</span>' : ''}
        <span class="tag ${p.min_stock > 0 && tot(p) <= p.min_stock ? 'low' : 'ok'} num">${fmt(tot(p))}</span></div>`).join('') || '<div class="empty">مفيش أصناف</div>'}</div></div>`;
  }
  function productForm(p) {
    const isNew = !p;
    p = p || { name: '', barcode: '', price: '', cost: '', min_stock: 0, category: '', unit: '', details: '', stock: {} };
    const f = (id, l, v, ex = '') => `<label>${l}</label><input id="pf-${id}" value="${esc(v)}" ${ex}>`;
    sheet(`<h3>${isNew ? 'صنف جديد' : 'تعديل صنف'}</h3>${f('name', 'الاسم', p.name)}${f('barcode', 'الباركود', p.barcode || '', 'dir="ltr" inputmode="numeric"')}
      <div class="row"><div class="grow">${f('price', 'سعر البيع', p.price, 'type="number" step="any" inputmode="decimal"')}</div><div class="grow">${f('cost', 'سعر الشراء', p.cost, 'type="number" step="any" inputmode="decimal"')}</div></div>
      <div class="card" style="background:#f0fdf4;margin:10px 0"><b>🏷️ عرض (اختياري)</b>${f('sale', 'سعر العرض — سيبه فاضي لو مفيش عرض', p.sale_price ?? '', 'type="number" step="any" inputmode="decimal"')}
        <div class="row"><div class="grow">${f('sfrom', 'من تاريخ', p.sale_from || '', 'type="date"')}</div><div class="grow">${f('sto', 'إلى تاريخ', p.sale_to || '', 'type="date"')}</div></div><label>أيام الأسبوع (ولا يوم = كل الأيام)</label><div class="chips" style="flex-wrap:wrap">${DAYS.map(([k, n]) => `<label class="tag" style="padding:8px 10px"><input type="checkbox" class="pf-day" value="${k}" ${String(p.sale_days || '').split(',').includes(k) ? 'checked' : ''} style="width:auto;min-height:0"> ${n}</label>`).join('')}</div><small style="color:var(--mut)">لو سبت التواريخ فاضية العرض يفضل شغال لحد ما تمسحه. بعد تاريخ النهاية السعر يرجع عادي لوحده.</small></div>
      <div class="row"><div class="grow">${f('min_stock', 'حد الطلب', p.min_stock, 'type="number" step="any"')}</div><div class="grow">${f('category', 'التصنيف', p.category)}</div></div>
      ${f('details', 'تفاصيل', p.details)}
      <label>${isNew ? 'الكمية الافتتاحية لكل فرع' : 'المخزون الحالي (لتعديله اضغط "تسوية")'}</label>
      ${S.branches.map((b) => isNew
        ? `<div class="row" style="margin:4px 0"><span class="grow">${esc(b.name)}</span><input class="pf-stock" data-b="${esc(b.id)}" type="number" step="any" value="0" style="width:110px"></div>`
        : `<div class="row" style="margin:4px 0"><span class="grow">${esc(b.name)}: <b class="num">${fmt(p.stock[b.id] || 0)}</b></span><button class="sm" data-act="adjust" data-id="${esc(p.id)}" data-b="${esc(b.id)}">تسوية</button></div>`).join('')}
      <div class="row" style="margin-top:14px"><button class="pri grow" data-act="saveProduct" data-id="${esc(p.id || '')}">حفظ</button>${isNew ? '' : `<button class="bad" data-act="archiveProduct" data-id="${esc(p.id)}">حذف</button>`}<button data-act="closeSheet">إلغاء</button></div>`);
  }

  // ---------- المشتريات ----------
  async function vPurchases() {
    const rows = await A('purchases' + qs({ limit: 200 }));
    $('#main').innerHTML = filters() + `<div class="card"><div class="list">${rows.map((p) => `<div class="it"><div class="main"><b>${esc(p.supplier || 'بدون مورّد')} ${p.status === 'void' ? '<span class="tag bad">ملغاة</span>' : ''}</b><small>${esc((p.created_at || '').slice(0, 16))} · ${p.items_count} صنف · ${esc(p.user_name)}${S.branches.length > 1 ? ' · ' + esc(p.branch_name) : ''}</small></div><span class="amt">${fmt(p.total)}</span></div>`).join('') || '<div class="empty">مفيش مشتريات</div>'}</div></div>`;
  }

  // ---------- الورديات ----------
  async function vShifts() {
    const rows = await A('shifts' + qs({ limit: 200 }));
    $('#main').innerHTML = filters() + rows.map((s) => {
      const diff = Number(s.difference) || 0; const bad = Math.abs(diff) >= 0.005;
      return `<div class="card" ${bad ? 'style="border-color:#f3b4b4"' : ''}><div class="row"><b class="grow">${esc(s.opened_by_name)}${S.branches.length > 1 ? ' · ' + esc(s.branch_name) : ''}</b><span class="tag ${bad ? (diff < 0 ? 'bad' : 'low') : 'ok'} num">${bad ? (diff < 0 ? 'عجز ' : 'زيادة ') + fmt(Math.abs(diff)) : 'مظبوطة ✔'}</span></div>
        <small style="color:var(--mut)">${esc((s.opened_at || '').slice(0, 16))} → ${esc((s.closed_at || '').slice(0, 16))}</small>
        <table class="mini" style="margin-top:6px"><tr><td>افتتاح</td><td class="num">${fmt(s.opening_cash)}</td><td>مبيعات كاش</td><td class="num">${fmt(s.cash_sales)}</td></tr>
        <tr><td>كارت</td><td class="num">${fmt(s.card_sales)}</td><td>محفظة</td><td class="num">${fmt(s.wallet_sales)}</td></tr>
        <tr><td>داخل/خارج</td><td class="num">${fmt(s.cash_in)} / ${fmt(s.cash_out)}</td><td>المتوقع</td><td class="num">${fmt(s.expected_cash)}</td></tr>
        <tr><td colspan="2"><b>المعدود فعلاً</b></td><td colspan="2" class="num"><b>${fmt(s.counted_cash)}</b></td></tr></table>
        ${s.close_note ? `<small>ملاحظة: ${esc(s.close_note)}</small>` : ''}</div>`;
    }).join('') || '<div class="empty">مفيش ورديات مقفولة في الفترة دي</div>';
  }

  // ---------- الفروع والأجهزة ----------
  async function vBranches() {
    const [branches, devices] = await Promise.all([A('branches'), A('devices')]);
    S.branches = branches;
    $('#main').innerHTML = `<div class="card"><h3>الفروع</h3><div class="list">${branches.map((b) => `<div class="it"><div class="main"><b>${esc(b.name)}</b><small>${devices.filter((d) => d.branch_id === b.id && d.activated && !d.revoked).length} جهاز</small></div><button class="sm pri" data-act="newDevice" data-id="${esc(b.id)}">+ جهاز</button></div>`).join('')}</div>
      <div class="row" style="margin-top:10px"><input id="nb" placeholder="اسم فرع جديد" class="grow"><button data-act="addBranch">إضافة فرع</button></div></div>
      <div class="card"><h3>الأجهزة (الكاشيرات)</h3><div class="list">${devices.map((d) => `<div class="it"><div class="main"><b>${esc(d.name)} <small class="num">${esc(d.prefix)}</small></b><small>${esc(d.branch_name)} · ${d.revoked ? 'ملغى' : d.activated ? 'آخر اتصال: ' + esc((d.last_seen || '').slice(0, 16)) : 'مستني التفعيل — الكود ' + esc(d.code || '')}</small></div>
        ${d.revoked ? '<span class="tag bad">ملغى</span>' : `<button class="sm bad" data-act="revoke" data-id="${esc(d.id)}">إلغاء</button>`}</div>`).join('') || '<div class="empty">لسه مفيش أجهزة</div>'}</div></div>`;
  }

  // ---------- الموظفون ----------
  async function vStaff() {
    const users = await A('users'); S.users = users;
    $('#main').innerHTML = `<div class="row" style="margin-bottom:10px"><h3 class="grow" style="margin:0">الموظفون</h3><button class="pri" data-act="newUser">+ موظف</button></div>
      <div class="card"><div class="list">${users.map((u) => `<div class="it" data-act="editUser" data-id="${esc(u.id)}" style="cursor:pointer"><div class="main"><b>${esc(u.name)}</b><small>${u.role === 'admin' ? 'مدير' : 'كاشير'}${u.username ? ' · دخول ويب: ' + esc(u.username) : ''}</small></div><span class="tag ${u.active ? 'ok' : 'bad'}">${u.active ? 'نشط' : 'موقوف'}</span></div>`).join('')}</div></div>
      <p style="color:var(--mut);font-size:13px">الرقم السري (PIN) هو اللي الكاشير بيدخل بيه على البرنامج. اسم المستخدم وكلمة السر للمديرين اللي هيدخلوا اللوحة دي.</p>`;
  }
  function userForm(u) {
    const isNew = !u; u = u || { name: '', role: 'cashier', active: 1, username: '' };
    sheet(`<h3>${isNew ? 'موظف جديد' : 'تعديل موظف'}</h3><label>الاسم</label><input id="uf-name" value="${esc(u.name)}">
      <label>الصلاحية</label><select id="uf-role"><option value="cashier" ${u.role === 'cashier' ? 'selected' : ''}>كاشير</option><option value="admin" ${u.role === 'admin' ? 'selected' : ''}>مدير</option></select>
      <label>الرقم السري PIN (4-8 أرقام) ${isNew ? '' : '— سيبه فاضي لو مش هتغيّره'}</label><input id="uf-pin" inputmode="numeric" dir="ltr" autocomplete="off">
      <label>اسم المستخدم للويب (للمديرين فقط)</label><input id="uf-username" dir="ltr" autocapitalize="none" value="${esc(u.username || '')}">
      <label>كلمة سر الويب ${isNew ? '' : '— سيبها فاضية لو مش هتغيّرها'}</label><input id="uf-password" type="password" dir="ltr" autocomplete="new-password">
      ${isNew ? '' : `<label>الحالة</label><select id="uf-active"><option value="1" ${u.active ? 'selected' : ''}>نشط</option><option value="0" ${u.active ? '' : 'selected'}>موقوف</option></select>`}
      <div class="row" style="margin-top:14px"><button class="pri grow" data-act="saveUser" data-id="${esc(u.id || '')}">حفظ</button><button data-act="closeSheet">إلغاء</button></div>`);
  }

  // ---------- الإعدادات ----------
  async function vSettings() {
    const s = await A('settings'); S.settings = s;
    const t = (k, l, ex = '') => `<label>${l}</label><input id="st-${k}" value="${esc(s[k] ?? '')}" ${ex}>`;
    const sel = (k, l, o) => `<label>${l}</label><select id="st-${k}">${o.map(([v, n]) => `<option value="${v}" ${String(s[k]) === v ? 'selected' : ''}>${n}</option>`).join('')}</select>`;
    $('#main').innerHTML = `<div class="card"><h3>إعدادات المحل (بتنزل على كل الكاشيرات)</h3>${t('store_name', 'اسم المحل')}${t('store_phone', 'التليفون')}${t('store_address', 'العنوان')}${t('currency', 'العملة')}
      ${t('tax_rate', 'نسبة الضريبة %', 'type="number" step="any"')}${sel('prices_include_tax', 'الأسعار', [['1', 'شاملة الضريبة'], ['0', 'غير شاملة']])}
      ${sel('allow_negative_stock', 'البيع لما المخزون يخلص', [['1', 'مسموح'], ['0', 'ممنوع']])}${sel('cashier_edit_price', 'تعديل السعر للكاشير', [['0', 'ممنوع'], ['1', 'مسموح']])}
      ${t('max_cashier_discount_pct', 'أقصى خصم للكاشير %', 'type="number" step="any"')}${sel('require_shift', 'فتح الوردية قبل البيع', [['1', 'مطلوب'], ['0', 'اختياري']])}
      ${sel('blind_close', 'التقفيل', [['0', 'الكاشير يشوف المتوقع'], ['1', 'الكاشير يعد الأول']])}${t('receipt_footer', 'نص أسفل الفاتورة')}
      <button class="pri" style="width:100%;margin-top:14px" data-act="saveSettings">حفظ</button></div>`;
  }

  const VIEWS = { home: vHome, invoices: vInvoices, products: vProducts, purchases: vPurchases, shifts: vShifts, branches: vBranches, staff: vStaff, settings: vSettings };

  function sheet(html) { closeSheet(); const d = document.createElement('div'); d.className = 'sheet'; d.id = 'sheet'; d.innerHTML = `<div>${html}</div>`; d.addEventListener('click', (e) => { if (e.target === d) closeSheet(); }); document.body.appendChild(d); }
  function closeSheet() { $('#sheet')?.remove(); }

  const ACT = {
    login: doLogin, closeSheet,
    async logout() { await api('auth/logout', {}).catch(() => {}); S.me = null; showLogin(); },
    refresh: route,
    preset(el) { S.preset = el.dataset.v; if (S.preset === 'custom') { const [f, t] = range(); S.from = f; S.to = t; } route(); },
    applyRange() { S.from = $('#f-from').value; S.to = $('#f-to').value; route(); },
    invoice: (el) => showInvoice(el.dataset.id),
    toggleLow() { S.low = !S.low; route(); },
    newProduct: () => productForm(null),
    editProduct: (el) => productForm(S.prods.find((p) => p.id === el.dataset.id)),
    async saveProduct(el) {
      const g = (k) => $('#pf-' + k).value; const id = el.dataset.id;
      const body = { id: id || undefined, name: g('name'), barcode: g('barcode'), price: g('price'), cost: g('cost') || 0, min_stock: g('min_stock') || 0, category: g('category'), details: g('details'), sale_price: g('sale'), sale_from: g('sfrom'), sale_to: g('sto'), sale_days: [...document.querySelectorAll('.pf-day:checked')].map((x) => x.value).join(',') };
      if (!id) { body.stock = {}; document.querySelectorAll('.pf-stock').forEach((i) => { body.stock[i.dataset.b] = i.value; }); }
      try { await A('products', body); closeSheet(); toast('اتحفظ', 'ok'); route(); } catch (e) { toast(e.message, 'err'); }
    },
    async archiveProduct(el) { if (!confirm('حذف الصنف؟')) return; try { await A(`products/${encodeURIComponent(el.dataset.id)}/archive`, {}); closeSheet(); route(); } catch (e) { toast(e.message, 'err'); } },
    async adjust(el) {
      const v = prompt('الكمية الفعلية الموجودة دلوقتي في الفرع ده:'); if (v === null || v.trim() === '') return;
      try { await A(`products/${encodeURIComponent(el.dataset.id)}/adjust`, { branch_id: el.dataset.b, set: v, reason: 'تسوية من لوحة المدير' }); closeSheet(); toast('اتعدّل المخزون', 'ok'); route(); } catch (e) { toast(e.message, 'err'); }
    },
    async addBranch() { const n = $('#nb').value.trim(); if (!n) return; try { await A('branches', { name: n }); route(); } catch (e) { toast(e.message, 'err'); } },
    async newDevice(el) {
      const name = prompt('اسم الجهاز (مثلاً: كاشير 1):', ''); if (name === null) return;
      try {
        const r = await A(`branches/${encodeURIComponent(el.dataset.id)}/device`, { name });
        sheet(`<h3>كود تفعيل الجهاز</h3><div class="code">${esc(r.code)}</div><p>افتح البرنامج على الكمبيوتر ← الإعدادات ← "الربط بالسيرفر"، واكتب عنوان السيرفر ده:</p><div class="code" style="font-size:16px;letter-spacing:0">${esc(location.origin)}</div><p style="color:var(--mut)">الكود بيشتغل مرة واحدة وصالح لحد ${esc(r.expires)}.</p><button class="pri" style="width:100%" data-act="closeSheet">تمام</button>`);
      } catch (e) { toast(e.message, 'err'); }
    },
    async revoke(el) { if (!confirm('إلغاء الجهاز ده؟ هيتوقف عن المزامنة.')) return; try { await A(`devices/${encodeURIComponent(el.dataset.id)}/revoke`, {}); route(); } catch (e) { toast(e.message, 'err'); } },
    newUser: () => userForm(null),
    editUser: (el) => userForm(S.users.find((u) => u.id === el.dataset.id)),
    async saveUser(el) {
      const g = (k) => $('#uf-' + k)?.value;
      const body = { id: el.dataset.id || undefined, name: g('name'), role: g('role'), pin: g('pin'), username: g('username'), password: g('password') };
      if (el.dataset.id) body.active = g('active') !== '0';
      try { await A('users', body); closeSheet(); toast('اتحفظ', 'ok'); route(); } catch (e) { toast(e.message, 'err'); }
    },
    async saveSettings() {
      const keys = ['store_name', 'store_phone', 'store_address', 'currency', 'tax_rate', 'prices_include_tax', 'allow_negative_stock', 'cashier_edit_price', 'max_cashier_discount_pct', 'require_shift', 'blind_close', 'receipt_footer'];
      const o = {}; keys.forEach((k) => { o[k] = $('#st-' + k).value; });
      try { await A('settings', o); toast('اتحفظت الإعدادات', 'ok'); } catch (e) { toast(e.message, 'err'); }
    },
  };

  document.addEventListener('click', (e) => { const el = e.target.closest('[data-act]'); if (el && ACT[el.dataset.act]) { e.preventDefault(); Promise.resolve(ACT[el.dataset.act](el)).catch((er) => toast(er.message, 'err')); } });
  document.addEventListener('change', (e) => { if (e.target.id === 'f-branch') { S.branch = e.target.value; route(); } });
  let qt;
  document.addEventListener('input', (e) => {
    if (e.target.id === 'f-q') { S.q = e.target.value; clearTimeout(qt); qt = setTimeout(() => { vInvoices().then(() => { const i = $('#f-q'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }); }, 350); }
    if (e.target.id === 'f-pq') { S.pq = e.target.value; clearTimeout(qt); qt = setTimeout(() => { vProducts().then(() => { const i = $('#f-pq'); i.focus(); i.setSelectionRange(i.value.length, i.value.length); }); }, 350); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.id === 'p') doLogin(); });
  window.addEventListener('hashchange', route);

  async function boot() {
    try { S.branches = await A('branches'); } catch { /* ignore */ }
    try { S.cur = (await A('settings')).currency || 'ج.م'; } catch { /* ignore */ }
    route();
  }
  (async () => { try { S.me = await api('auth/me'); await boot(); } catch { showLogin(); } })();
})();
