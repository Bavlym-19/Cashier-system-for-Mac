'use strict';
(() => {
  // ================= أدوات عامة =================
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sp = (p) => (p.eff_price != null ? p.eff_price : p.price);
  // السعر مع عرض: "كان 50" مشطوب والسعر الجديد
  const priceHTML = (p) => (p.on_sale ? `<s class="was">${money(p.price)}</s> ${money(p.eff_price)}` : money(p.price));
  const money = (n) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const qtyFmt = (n) => String(Math.round(Number(n) * 1000) / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const METHOD = { cash: 'كاش', card: 'كارت', wallet: 'محفظة' };
  const KSTATUS = { new: 'جديد', preparing: 'قيد التحضير', ready: 'جاهز', served: 'تم التقديم' };

  const S = {
    user: null, view: 'pos', settings: {}, timers: [], scanHandler: null, modalScan: null,
    cart: [], discount: 0, discType: 'amount', table: '', invoiceId: null, last: null, tiles: [], cat: '',
    ordersTab: 'open', pay: null,
    shift: null, shiftInfo: { required: false, blind: false, last_counted: 0 }, pur: null, closing: null, purResults: [],
  };
  const cur = () => S.settings.currency || '';
  const isAdmin = () => S.user?.role === 'admin';
  const canEditPrice = () => isAdmin() || S.settings.cashier_edit_price === '1';

  async function call(ch, ...a) {
    try { return await window.api.call(ch, ...a); }
    catch (e) { toast(e.message || 'حصل خطأ', 'err'); throw e; }
  }

  function toast(msg, kind = '') {
    const d = document.createElement('div');
    d.className = 'toast ' + kind;
    d.textContent = msg;
    $('#toasts').appendChild(d);
    setTimeout(() => d.remove(), 3800);
  }

  let audio = null;
  function beep(ok = true) {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const o = audio.createOscillator(); const g = audio.createGain();
      o.type = 'square'; o.frequency.value = ok ? 1100 : 220; g.gain.value = 0.06;
      o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + (ok ? 0.08 : 0.25));
    } catch { /* الصوت غير متاح */ }
  }

  function openModal(html, { onMount, scan } = {}) {
    $('#modal-root').innerHTML = `<div class="overlay"><div class="modal" role="dialog">${html}</div></div>`;
    S.modalScan = scan || null;
    onMount?.($('.modal'));
    ($('.modal [autofocus]') || $('.modal input, .modal select, .modal textarea'))?.focus();
  }
  function closeModal() { $('#modal-root').innerHTML = ''; S.modalScan = null; S.pay = null; }
  const modalOpen = () => !!$('#modal-root .overlay');

  const field = (label, inner, cls = '') => `<div class="${cls}"><label>${label}</label>${inner}</div>`;

  // ================= قارئ الباركود =================
  // القارئ الليزر USB بيتصرف زي لوحة مفاتيح: بيكتب الأرقام بسرعة جداً وبعدها Enter.
  // بنميّز بين القارئ والكتابة اليدوية بسرعة الضغطات.
  const scan = { buf: '', times: [], last: 0 };
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const now = performance.now();
    if (e.key === 'Enter') {
      const n = scan.times.length;
      const avg = n > 1 ? (scan.times[n - 1] - scan.times[0]) / (n - 1) : 999;
      if (scan.buf.length >= 4 && avg < 60 && now - scan.last < 150) {
        e.preventDefault(); e.stopPropagation();
        const code = scan.buf;
        const el = document.activeElement;
        // شيل الأرقام اللي اتكتبت في الخانة المفتوحة أثناء المسح
        if (el && typeof el.value === 'string' && el.value.endsWith(code)) {
          el.value = el.value.slice(0, -code.length);
          el.dispatchEvent(new Event('input', { bubbles: true }));
        }
        scan.buf = ''; scan.times = [];
        handleScan(code);
        return;
      }
      scan.buf = ''; scan.times = [];
      return;
    }
    if (e.key.length === 1) {
      if (now - scan.last > 120) { scan.buf = ''; scan.times = []; }
      scan.buf += e.key; scan.times.push(now); scan.last = now;
    }
  }, true);

  async function handleScan(code) {
    if (!S.user) return;
    if (S.modalScan) return S.modalScan(code);
    if (modalOpen()) return;
    if (S.scanHandler) return S.scanHandler(code);
    try {
      const p = await call('products:byBarcode', code);
      beep(!!p);
      if (p) openModal(productInfoHTML(p) + `<div class="foot"><button class="pri" data-act="closeModal" autofocus>تمام</button></div>`);
      else toast(`الباركود غير موجود: ${code}`, 'err');
    } catch { /* تم عرض الخطأ */ }
  }

  function productInfoHTML(p) {
    return `<h3>${esc(p.name)}</h3>
      <div class="big num">${priceHTML(p)} ${esc(cur())}</div>${p.on_sale ? `<div><span class="tag ok">عرض${p.sale_to ? ' لحد ' + esc(p.sale_to) : ''}</span></div>` : ''}
      <div class="muted">${p.category ? 'التصنيف: ' + esc(p.category) + ' — ' : ''}الباركود: <span class="num">${esc(p.barcode || '—')}</span> — المتاح: ${qtyFmt(p.stock)} ${esc(p.unit)}</div>
      ${p.details ? `<p style="white-space:pre-wrap">${esc(p.details)}</p>` : ''}`;
  }

  // ================= الدخول والهيكل =================
  async function showLogin() {
    S.user = null; S.scanHandler = null;
    const users = await call('auth:users');
    let sel = users[0]?.id;
    $('#app').innerHTML = `<div class="login card">
      <h2>نظام الكاشير</h2><div class="muted">اختر اسمك وادخل الرقم السري</div>
      <div class="users" id="ulist">${users.map((u) => `<button data-act="pickUser" data-id="${u.id}" class="${u.id === sel ? 'on' : ''}">${esc(u.name)}<br><small>${u.role === 'admin' ? 'مدير' : 'كاشير'}</small></button>`).join('')}</div>
      <input id="pin" class="pin" type="password" inputmode="numeric" maxlength="8" autocomplete="off" aria-label="الرقم السري" autofocus>
      <div class="pad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, '⌫', 0, '✓'].map((k) => `<button data-act="pad" data-k="${k}">${k}</button>`).join('')}</div>
    </div>`;
    S.loginSel = () => sel;
    S.loginPick = (id) => { sel = id; document.querySelectorAll('#ulist button').forEach((b) => b.classList.toggle('on', Number(b.dataset.id) === id)); $('#pin').focus(); };
    $('#pin').focus();
  }

  async function doLogin() {
    const pin = $('#pin').value;
    if (!pin) return;
    try {
      S.user = await call('auth:login', S.loginSel(), pin);
    } catch { $('#pin').value = ''; beep(false); return; }
    S.settings = await call('settings:get');
    if (pin === '1234' && isAdmin()) toast('الرقم السري الافتراضي ضعيف — غيّره من شاشة "الموظفون"', 'err');
    resetCart();
    navigate('pos');
  }

  const NAV = [['pos', 'الكاشير', 0], ['price', 'استعلام سعر', 0], ['orders', 'الطلبات والمطبخ', 0], ['shift', 'الوردية والخزنة', 0], ['products', 'المنتجات', 1], ['offers', 'العروض', 1], ['purchases', 'المشتريات', 1], ['stock', 'المخزون', 1], ['reports', 'التقارير', 1], ['staff', 'الموظفون', 1], ['settings', 'الإعدادات', 1]];

  function shell() {
    $('#app').innerHTML = `<div class="top"><b>${esc(S.settings.store_name)}</b> <span class="tag" style="background:#ffffff22;color:#fff">إصدار 1.3 — عروض + استيراد</span><span class="sp"></span><span id="syncbadge" class="tag" hidden></span>
      <span>${esc(S.user.name)} — ${isAdmin() ? 'مدير' : 'كاشير'}</span><button data-act="logout">تسجيل خروج</button></div>
      <div class="shell"><nav>${NAV.filter((n) => !n[2] || isAdmin()).map((n) => `<button data-act="nav" data-v="${n[0]}" class="${n[0] === S.view ? 'on' : ''}">${n[1]}</button>`).join('')}</nav><main id="main"></main></div>`;
  }

  function navigate(v) {
    S.timers.forEach(clearInterval); S.timers = []; S.scanHandler = null; S.view = v;
    shell();
    drawSyncBadge();
    VIEWS[v]().catch(() => {});
  }

  async function drawSyncBadge() {
    const el = $('#syncbadge'); if (!el) return;
    try {
      const i = await call('sync:status'); S.sync = i;
      if (!i.linked) { el.hidden = true; return; }
      el.hidden = false;
      let cls = 'ok', txt = 'متزامن ✓';
      if (i.revoked) { cls = 'bad'; txt = 'الجهاز اتلغى من المدير'; }
      else if (i.online === false) { cls = 'low'; txt = i.pending ? `بدون اتصال — ${i.pending} في الانتظار` : 'بدون اتصال'; }
      else if (i.syncing) { cls = ''; txt = 'بيتزامن…'; }
      else if (i.pending) { cls = 'low'; txt = `${i.pending} في الانتظار`; }
      el.className = 'tag ' + cls; el.textContent = txt; el.title = i.last_sync ? 'آخر مزامنة: ' + i.last_sync : '';
    } catch { /* ignore */ }
  }
  setInterval(() => { if (S.user) drawSyncBadge(); }, 10000);

  // ================= شاشة الكاشير =================
  function resetCart() { S.cart = []; S.discount = 0; S.discType = 'amount'; S.table = ''; S.invoiceId = null; S.last = null; }
  const totals = () => Calc.calcTotals(S.cart, { discount: S.discount, discountType: S.discType, taxRate: Number(S.settings.tax_rate) || 0, pricesIncludeTax: S.settings.prices_include_tax !== '0' });
  const cartItems = () => S.cart.map((l) => ({ product_id: l.product_id, qty: l.qty, price: l.price }));

  async function viewPOS() {
    $('#main').innerHTML = `<div class="pos">
      <section class="pos-left">
        <div id="shiftbar"></div>
        <div id="last"></div>
        <input id="q" type="search" placeholder="امسح الباركود أو اكتب اسم الصنف…  (F2)" autocomplete="off" aria-label="بحث">
        <div id="cats" class="chips"></div>
        <div id="tiles" class="tiles"></div>
      </section>
      <aside class="cart">
        <div class="cart-head"><b id="cart-title">الفاتورة</b>
          <input id="table" placeholder="طاولة / اسم الطلب" style="max-width:170px" value="${esc(S.table)}"><span class="grow"></span>
          <button class="sm bad" data-act="clearCart">تفريغ</button></div>
        <div id="lines" class="lines"></div>
        <div class="totals">
          <div class="r"><span>المجموع</span><span id="t-sub" class="num"></span></div>
          <div class="r"><span>خصم</span><span class="row" style="gap:4px"><input id="disc" type="number" min="0" step="any" style="width:90px" value="${S.discount || 0}"><select id="dtype" style="width:78px"><option value="amount">${esc(cur())}</option><option value="pct">%</option></select></span></div>
          <div class="r" id="t-tax-row"><span>الضريبة</span><span id="t-tax" class="num"></span></div>
          <div class="r"><b>الإجمالي</b><span id="t-total" class="grand num"></span></div>
        </div>
        <div class="cart-actions">
          <button data-act="hold">حفظ الطلب (F4)</button><button data-act="toKitchen">إرسال للمطبخ</button>
          <button class="pri pay" data-act="pay">دفع (F9)</button>
        </div></aside></div>`;
    $('#dtype').value = S.discType;
    S.scanHandler = posScan;
    renderCart(); renderLast();
    await refreshShift(); renderShiftBar();
    const cats = await call('products:categories');
    $('#cats').innerHTML = [''].concat(cats).map((c) => `<button class="chip ${c === S.cat ? 'on' : ''}" data-act="cat" data-c="${esc(c)}">${c ? esc(c) : 'الكل'}</button>`).join('');
    await loadTiles();
    if (S.shiftInfo.required && !S.shift) openShiftModal(); else $('#q').focus();
  }

  let tilesTimer;
  async function loadTiles() {
    const q = $('#q')?.value.trim() || '';
    const list = await call('products:list', { q, category: S.cat, limit: 80 });
    S.tiles = list;
    const el = $('#tiles'); if (!el) return;
    el.innerHTML = list.length ? list.map((p) => {
      const low = p.min_stock > 0 && p.stock <= p.min_stock;
      return `<button class="tile ${p.stock <= 0 ? 'out' : low ? 'low' : ''}" data-act="addTile" data-id="${p.id}">
        <span class="t-n">${esc(p.name)}</span><span class="t-p num">${priceHTML(p)}</span><span class="t-s">المتاح: ${qtyFmt(p.stock)}</span></button>`;
    }).join('') : '<div class="empty">مفيش أصناف مطابقة</div>';
  }

  function renderLast() {
    const el = $('#last'); if (!el) return;
    const l = S.last;
    if (!l) { el.innerHTML = `<div class="lastcard"><span class="muted">امسح الباركود بالقارئ وهيظهر هنا اسم الصنف وسعره وتفاصيله</span></div>`; return; }
    if (l.error) { el.innerHTML = `<div class="lastcard err"><div><div class="nm">الباركود غير موجود</div><div class="meta num">${esc(l.code)}</div></div></div>`; return; }
    const p = l.product;
    el.innerHTML = `<div class="lastcard ok"><div style="min-width:0"><div class="nm">${esc(p.name)}</div>
      <div class="meta">${p.category ? esc(p.category) + ' • ' : ''}باركود: <span class="num">${esc(p.barcode || '—')}</span> • المتاح: ${qtyFmt(p.stock)} ${esc(p.unit)}</div>
      ${p.details ? `<div class="meta">${esc(p.details)}</div>` : ''}</div>
      <div class="pr num">${priceHTML(p)} <small>${esc(cur())}</small>${p.on_sale ? '<div><span class="tag ok">عرض</span></div>' : ''}</div></div>`;
  }

  function renderCart() {
    const lines = $('#lines'); if (!lines) return;
    const edit = canEditPrice();
    lines.innerHTML = S.cart.length ? S.cart.map((l, i) => `<div class="line">
      <div><div class="ln">${esc(l.name)}</div><div class="lp">${edit
        ? `<input class="num" data-bind="price" data-i="${i}" type="number" step="any" min="0" value="${l.price}" style="width:90px;padding:3px 6px" aria-label="السعر">`
        : `<span class="num">${money(l.price)}</span>`} × ${qtyFmt(l.qty)}</div></div>
      <div class="qty"><button data-act="dec" data-i="${i}" aria-label="نقص">−</button>
        <input class="num" data-bind="qty" data-i="${i}" type="number" step="any" min="0" value="${l.qty}" aria-label="الكمية">
        <button data-act="inc" data-i="${i}" aria-label="زود">+</button></div>
      <div class="lt num">${money(l.qty * l.price)} <button class="sm bad" data-act="rm" data-i="${i}" aria-label="حذف">✕</button></div></div>`).join('')
      : '<div class="empty">الفاتورة فاضية — امسح أي صنف للبدء</div>';
    const t = totals();
    $('#t-sub').textContent = money(t.subtotal);
    $('#t-tax').textContent = money(t.tax);
    $('#t-tax-row').style.display = t.tax > 0 ? '' : 'none';
    $('#t-total').textContent = `${money(t.total)} ${cur()}`;
    $('#cart-title').textContent = S.invoiceId ? `طلب #${S.invoiceId}` : 'الفاتورة';
  }

  function addToCart(p, qty = 1) {
    const line = S.cart.find((l) => l.product_id === p.id);
    const nq = (line ? line.qty : 0) + qty;
    if (S.settings.allow_negative_stock !== '1' && nq > p.stock) {
      toast(`المتاح من "${p.name}" ${qtyFmt(p.stock)} فقط`, 'err'); beep(false); return false;
    }
    if (line) line.qty = nq;
    else S.cart.unshift({ product_id: p.id, name: p.name, barcode: p.barcode, price: sp(p), qty, stock: p.stock });
    renderCart();
    return true;
  }

  async function posScan(code) {
    const p = await call('products:byBarcode', code);
    if (p) {
      const ok = addToCart(p);
      S.last = { product: p };
      if (ok) beep(true);
    } else {
      S.last = { error: true, code }; beep(false);
      if (isAdmin()) {
        openModal(`<h3>الباركود غير مسجل</h3><p class="num">${esc(code)}</p><p>تحب تضيف صنف جديد بالباركود ده؟</p>
          <div class="foot"><button data-act="closeModal">لا</button><button class="pri" data-act="quickAdd" data-code="${esc(code)}" autofocus>إضافة صنف</button></div>`);
      }
    }
    renderLast();
  }

  async function posEnter() {
    const v = $('#q').value.trim();
    if (!v) return;
    const p = await call('products:byBarcode', v);
    if (p) { addToCart(p); S.last = { product: p }; renderLast(); beep(true); }
    else if (S.tiles.length === 1) { addToCart(S.tiles[0]); S.last = { product: S.tiles[0] }; renderLast(); }
    else { toast(S.tiles.length ? 'اختار الصنف من القائمة' : 'مفيش صنف بالاسم أو الباركود ده', 'err'); return; }
    $('#q').value = ''; loadTiles();
  }

  function openPay() {
    if (!S.cart.length) return toast('الفاتورة فاضية', 'err');
    if (S.shiftInfo.required && !S.shift) { toast('افتح الوردية الأول', 'err'); return openShiftModal(); }
    const t = totals();
    S.pay = { method: 'cash', t };
    const opts = [...new Set([t.total, ...[10, 50, 100, 200, 500].map((s) => Math.ceil(t.total / s) * s)])].filter((v) => v >= t.total).slice(0, 5);
    openModal(`<h3>الدفع</h3><div class="big num">${money(t.total)} ${esc(cur())}</div>
      <div class="seg" id="methods">${Object.entries(METHOD).map(([k, v]) => `<button data-act="pickMethod" data-m="${k}" class="${k === 'cash' ? 'on' : ''}">${v}</button>`).join('')}</div>
      <div id="cashbox" style="margin-top:12px">${field('المبلغ المستلم', `<input id="recv" class="num" type="number" step="any" min="0" value="${t.total}" autofocus>`)}
        <div class="quick">${opts.map((v) => `<button data-act="quickAmt" data-v="${v}">${money(v)}</button>`).join('')}</div>
        <div class="big" id="chg">الباقي: 0.00</div></div>
      <div class="foot"><button data-act="closeModal">إلغاء</button><button class="pri" data-act="confirmPay">تأكيد الدفع (Enter)</button></div>`);
    $('#recv').select();
  }

  function updateChange() {
    const r = parseFloat($('#recv')?.value);
    const d = (Number.isFinite(r) ? r : 0) - S.pay.t.total;
    $('#chg').textContent = d >= -1e-9 ? `الباقي: ${money(d)}` : `ناقص: ${money(-d)}`;
    $('#chg').style.color = d >= -1e-9 ? '' : 'var(--bad)';
  }

  async function confirmPay() {
    const { method, t } = S.pay;
    const recv = method === 'cash' ? parseFloat($('#recv').value) : t.total;
    if (method === 'cash' && !(recv + 1e-9 >= t.total)) return toast('المبلغ المستلم أقل من الإجمالي', 'err');
    const inv = await call('invoices:save', { id: S.invoiceId, status: 'paid', items: cartItems(), discount: t.discount, method, amount_paid: recv, table_label: S.table });
    resetCart(); renderCart(); renderLast();
    if (S.settings.auto_print === '1') call('print:invoice', inv.id).catch(() => {});
    openModal(`<h3>تمت العملية ✔</h3><div class="muted">فاتورة رقم ${inv.number} — ${esc(METHOD[inv.method])}</div>
      <div class="big num">${money(inv.total)} ${esc(cur())}</div>
      ${inv.method === 'cash' ? `<div class="big" style="color:var(--ok)">الباقي: <span class="num">${money(inv.change_due)}</span></div>` : ''}
      <div class="foot"><button data-act="printInv" data-id="${inv.id}">طباعة</button><button class="pri" data-act="closeModal" autofocus>فاتورة جديدة</button></div>`);
    loadTiles();
  }

  async function holdOrder(toKitchen) {
    if (!S.cart.length) return toast('الفاتورة فاضية', 'err');
    const inv = await call('invoices:save', { id: S.invoiceId, status: 'open', items: cartItems(), discount: totals().discount, table_label: S.table });
    if (toKitchen) await call('invoices:sendKitchen', inv.id);
    resetCart(); renderCart(); renderLast();
    $('#table').value = ''; $('#disc').value = 0;
    toast(toKitchen ? 'اتبعت الطلب للمطبخ' : 'اتحفظ الطلب', 'ok');
  }

  async function loadOrder(id) {
    const inv = await call('invoices:get', id);
    resetCart();
    S.cart = inv.items.map((i) => ({ product_id: i.product_id, name: i.name, barcode: i.barcode, price: i.price, qty: i.qty, stock: i.stock ?? 0 }));
    S.discount = inv.discount; S.table = inv.table_label; S.invoiceId = inv.id;
    navigate('pos');
  }

  // ================= استعلام السعر =================
  async function viewPrice() {
    $('#main').innerHTML = `<div class="pc"><input id="pq" type="search" placeholder="امسح الباركود أو اكتب اسم الصنف" autocomplete="off" aria-label="بحث"><div id="pc-out"></div></div>`;
    const show = (p, code) => {
      $('#pc-out').innerHTML = p ? `<div class="nm">${esc(p.name)}</div><div class="pr num">${priceHTML(p)} <small style="font-size:30px">${esc(cur())}</small></div>${p.on_sale ? '<div><span class="tag ok" style="font-size:22px">عرض</span></div>' : ''}
        ${p.details ? `<div class="dt">${esc(p.details)}</div>` : ''}
        <div class="info"><div>الباركود<br><b class="num">${esc(p.barcode || '—')}</b></div>${p.category ? `<div>التصنيف<br><b>${esc(p.category)}</b></div>` : ''}<div>المتاح<br><b>${qtyFmt(p.stock)} ${esc(p.unit)}</b></div></div>`
        : `<div class="nm" style="color:var(--bad)">غير موجود</div><div class="muted num">${esc(code)}</div>`;
    };
    S.scanHandler = async (code) => { const p = await call('products:byBarcode', code); beep(!!p); show(p, code); $('#pq').value = ''; };
    S.priceShow = show;
    $('#pq').focus();
    $('#pc-out').innerHTML = '<div class="empty">امسح أي صنف لعرض سعره وتفاصيله</div>';
  }
  async function priceSearch() {
    const v = $('#pq').value.trim(); if (!v) return;
    const p = await call('products:byBarcode', v);
    if (p) { S.priceShow(p); beep(true); $('#pq').value = ''; return; }
    const list = await call('products:list', { q: v, limit: 12 });
    if (list.length === 1) { S.priceShow(list[0]); $('#pq').value = ''; return; }
    $('#pc-out').innerHTML = list.length ? `<div class="cards" style="margin-top:14px">${list.map((x) => `<button class="tile" data-act="priceShow" data-id="${x.id}"><span class="t-n">${esc(x.name)}</span><span class="t-p num">${priceHTML(x)}</span></button>`).join('')}</div>` : '<div class="empty">مفيش نتائج</div>';
    S.priceList = list;
  }

  // ================= الطلبات والمطبخ =================
  async function viewOrders() {
    const draw = async () => {
      if (S.view !== 'orders' || modalOpen()) return;
      const [open, kq] = await Promise.all([call('invoices:openOrders'), call('invoices:kitchenQueue')]);
      const tab = S.ordersTab;
      let body;
      if (tab === 'open') {
        body = open.length ? `<div class="cards">${open.map((o) => `<div class="card ord ${o.kitchen_status || ''}"><h4>${esc(o.table_label || 'طلب #' + o.id)}</h4>
          <div class="muted">${esc(o.created_at.slice(11, 16))} • ${o.items_count} أصناف • ${esc(o.user_name)}</div>
          <div style="margin:6px 0"><b class="num">${money(o.total)} ${esc(cur())}</b> ${o.kitchen_status ? `<span class="tag">${KSTATUS[o.kitchen_status]}</span>` : ''}</div>
          <div class="row"><button class="pri sm" data-act="openOrder" data-id="${o.id}">فتح / دفع</button>
          <button class="sm" data-act="orderKitchen" data-id="${o.id}">للمطبخ</button>
          ${isAdmin() ? `<button class="sm bad" data-act="cancelOrder" data-id="${o.id}">إلغاء</button>` : ''}</div></div>`).join('')}</div>` : '<div class="empty">مفيش طلبات مفتوحة</div>';
      } else {
        const col = (st, next, label) => `<div><h3>${KSTATUS[st]} <span class="tag">${kq.filter((k) => k.kitchen_status === st).length}</span></h3><div style="display:grid;gap:10px">${kq.filter((k) => k.kitchen_status === st).map((k) => `<div class="card ord ${st}"><h4>${esc(k.table_label || 'طلب #' + k.id)}</h4>
          <div class="muted">${esc((k.kitchen_sent_at || '').slice(11, 16))}</div><ul>${k.items.map((i) => `<li><b>${qtyFmt(i.qty)}</b> × ${esc(i.name)}</li>`).join('')}</ul>
          <button class="pri sm" data-act="kstatus" data-id="${k.id}" data-s="${next}">${label}</button></div>`).join('') || '<div class="muted">—</div>'}</div></div>`;
        body = `<div class="grid2" style="grid-template-columns:repeat(3,1fr)">${col('new', 'preparing', 'ابدأ التحضير')}${col('preparing', 'ready', 'جاهز')}${col('ready', 'served', 'تم التقديم')}</div>`;
      }
      $('#main').innerHTML = `<div class="toolbar"><div class="seg" style="max-width:420px"><button data-act="otab" data-t="open" class="${tab === 'open' ? 'on' : ''}">الطلبات المفتوحة (${open.length})</button>
        <button data-act="otab" data-t="kitchen" class="${tab === 'kitchen' ? 'on' : ''}">شاشة المطبخ (${kq.length})</button></div></div>${body}`;
    };
    S.drawOrders = draw;
    await draw();
    S.timers.push(setInterval(() => draw().catch(() => {}), 5000));
  }

  // ================= المنتجات =================
  async function viewProducts() {
    $('#main').innerHTML = `<div class="toolbar"><input id="pf" type="search" placeholder="بحث بالاسم أو الباركود" autocomplete="off">
      <label class="row" style="margin:0"><input type="checkbox" id="plow" style="width:auto"> الناقص فقط</label><span class="grow"></span>
      <button data-act="importCSV">استيراد CSV</button><button data-act="exportCSV">تصدير CSV</button>
      <button class="pri" data-act="newProduct">+ صنف جديد</button></div><div id="plist"></div>`;
    S.scanHandler = async (code) => {
      const p = await call('products:byBarcode', code); beep(true);
      productForm(p || { barcode: code });
    };
    await loadProducts();
  }
  async function loadProducts() {
    const list = await call('products:list', { q: $('#pf').value.trim(), low: $('#plow').checked, limit: 1000 });
    $('#plist').innerHTML = `<table class="t"><thead><tr><th>الباركود</th><th>الاسم</th><th>التصنيف</th><th>السعر</th><th>التكلفة</th><th>المخزون</th><th></th></tr></thead><tbody>
      ${list.map((p) => `<tr><td class="num">${esc(p.barcode || '—')}</td><td>${esc(p.name)}</td><td>${esc(p.category)}</td><td class="num">${priceHTML(p)}${p.on_sale ? ' <span class="tag ok">عرض</span>' : p.sale_price != null ? ' <span class="tag">عرض مجدول</span>' : ''}</td><td class="num">${money(p.cost)}</td>
      <td>${p.min_stock > 0 && p.stock <= p.min_stock ? `<span class="tag low">${qtyFmt(p.stock)}</span>` : qtyFmt(p.stock)}</td>
      <td style="white-space:nowrap"><button class="sm" data-act="editProduct" data-id="${p.id}">تعديل</button> <button class="sm bad" data-act="archive" data-id="${p.id}">حذف</button></td></tr>`).join('') || '<tr><td colspan="7" class="empty">مفيش منتجات — ضيف صنف أو استورد ملف CSV</td></tr>'}</tbody></table>`;
    S.plist = list;
  }

  // ================= العروض =================
  const DAYS = [['6', 'السبت'], ['0', 'الأحد'], ['1', 'الاثنين'], ['2', 'الثلاثاء'], ['3', 'الأربعاء'], ['4', 'الخميس'], ['5', 'الجمعة']];
  const dayNames = (s) => { const a = String(s || '').split(',').filter(Boolean); return a.length ? DAYS.filter((d) => a.includes(d[0])).map((d) => d[1]).join('، ') : 'كل الأيام'; };
  function saleFieldsHTML(p) {
    const sel = String(p.sale_days || '').split(',');
    return `<div class="full" style="background:#f0fdf4;border:1px solid #bbf7d0;border-radius:10px;padding:10px;margin:6px 0">
      <b>🏷️ عرض (اختياري)</b>
      <div class="form" style="margin-top:6px">
        ${field('سعر العرض', `<input id="f-sale" class="num" type="number" step="any" min="0" value="${p.sale_price ?? ''}" placeholder="سيبه فاضي = من غير عرض">`)}
        ${field('من تاريخ / إلى تاريخ <small>(فاضي = مفتوح)</small>', `<div class="row"><input id="f-sfrom" type="date" value="${esc(p.sale_from || '')}"><input id="f-sto" type="date" value="${esc(p.sale_to || '')}"></div>`)}
      </div>
      <label>أيام الأسبوع اللي العرض شغال فيها <small>(ولا يوم مختار = كل الأيام)</small></label>
      <div class="row" style="gap:6px;flex-wrap:wrap">${DAYS.map(([k, n]) => `<label class="tag" style="cursor:pointer;padding:6px 10px"><input type="checkbox" class="sd" value="${k}" ${sel.includes(k) ? 'checked' : ''} style="width:auto"> ${n}</label>`).join('')}</div>
      <div class="row" style="margin-top:6px;gap:6px"><button type="button" class="sm" data-act="daysPreset" data-v="">كل يوم</button><button type="button" class="sm" data-act="daysPreset" data-v="5,6">الجمعة والسبت</button><button type="button" class="sm" data-act="daysPreset" data-v="6,0,1,2,3">أيام العمل</button></div></div>`;
  }
  const readSale = () => ({ sale_price: $('#f-sale').value, sale_from: $('#f-sfrom').value, sale_to: $('#f-sto').value, sale_days: [...document.querySelectorAll('.sd:checked')].map((x) => x.value).join(',') });
  const saleStatus = (p) => (p.sale_price == null ? '' : p.on_sale ? '<span class="tag ok">شغال دلوقتي</span>' : (p.sale_to && p.sale_to < dayStr()) ? '<span class="tag bad">انتهى</span>' : '<span class="tag low">مجدول</span>');
  const dayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
  const productPayload = (p) => ({ id: p.id, barcode: p.barcode || '', name: p.name, price: p.price, cost: p.cost, category: p.category, unit: p.unit, min_stock: p.min_stock, details: p.details });

  async function viewOffers() {
    const list = await call('products:list', { onlySale: true, limit: 2000 });
    S.offers = list;
    $('#main').innerHTML = `<div class="toolbar"><h2 style="margin:0">العروض</h2><span class="grow"></span><button class="pri" data-act="offerNew">+ عرض جديد</button></div>
      <div class="muted" style="margin-bottom:8px">اختار الصنف، اكتب سعر العرض، وحدّد الفترة والأيام. السعر بيرجع عادي لوحده بعد ما العرض يخلص.</div>
      <table class="t"><thead><tr><th>الصنف</th><th>السعر العادي</th><th>سعر العرض</th><th>الفترة</th><th>الأيام</th><th>الحالة</th><th></th></tr></thead><tbody>
      ${list.map((p) => `<tr><td>${esc(p.name)}</td><td class="num">${money(p.price)}</td><td class="num"><b>${money(p.sale_price)}</b> <small class="muted">(-${Math.round((1 - p.sale_price / p.price) * 100)}%)</small></td>
        <td class="num">${esc(p.sale_from || '—')} ← ${esc(p.sale_to || '—')}</td><td>${esc(dayNames(p.sale_days))}</td><td>${saleStatus(p)}</td>
        <td style="white-space:nowrap"><button class="sm" data-act="offerEdit" data-id="${p.id}">تعديل</button> <button class="sm bad" data-act="offerRemove" data-id="${p.id}">إلغاء العرض</button></td></tr>`).join('') || '<tr><td colspan="7" class="empty">مفيش عروض — اضغط "+ عرض جديد"</td></tr>'}</tbody></table>`;
  }
  function offerPicker() {
    openModal(`<h3>عرض جديد: اختار الصنف</h3><input id="op-q" type="search" placeholder="امسح الباركود أو اكتب اسم الصنف" autocomplete="off" autofocus><div id="op-res" style="margin-top:8px"></div>
      <div class="foot"><button data-act="closeModal">إلغاء</button></div>`, {
      scan: async (code) => { const p = await call('products:byBarcode', code); if (p) offerForm(p); else toast('الباركود غير موجود', 'err'); },
      onMount: () => {
        $('#op-q').addEventListener('input', async () => {
          const q = $('#op-q').value.trim(); if (!q) { $('#op-res').innerHTML = ''; return; }
          const l = await call('products:list', { q, limit: 12 }); S.opList = l;
          $('#op-res').innerHTML = l.map((x) => `<button class="tile" style="width:100%;text-align:start;margin:3px 0" data-act="offerPick" data-id="${x.id}"><span class="t-n">${esc(x.name)}</span> <span class="num">${money(x.price)}</span></button>`).join('') || '<div class="empty">مفيش نتائج</div>';
        });
      } });
  }
  function offerForm(p) {
    S.offerProduct = p;
    openModal(`<h3>عرض على: ${esc(p.name)}</h3><div class="muted">السعر العادي: <b class="num">${money(p.price)} ${esc(cur())}</b></div>
      <div class="form">${saleFieldsHTML(p)}</div>
      <div class="foot"><button data-act="closeModal">إلغاء</button><button class="pri" data-act="offerSave">حفظ العرض</button></div>`);
  }

  async function productForm(p = {}) {
    const cats = await call('products:categories');
    const isNew = !p.id;
    openModal(`<h3>${isNew ? 'صنف جديد' : 'تعديل صنف'}</h3>
      <div class="form">
        ${field('الباركود <small>(امسح بالقارئ لتعبئته)</small>', `<div class="row"><input id="f-barcode" class="num" value="${esc(p.barcode || '')}"><button data-act="genBarcode" type="button">توليد</button></div>`, 'full')}
        ${field('اسم الصنف', `<input id="f-name" value="${esc(p.name || '')}" autofocus>`, 'full')}
        ${field(`سعر البيع (${esc(cur())})`, `<input id="f-price" class="num" type="number" step="any" min="0" value="${p.price ?? ''}">`)}
        ${saleFieldsHTML(p)}
        ${field('سعر التكلفة', `<input id="f-cost" class="num" type="number" step="any" min="0" value="${p.cost ?? 0}">`)}
        ${field('التصنيف', `<input id="f-cat" list="cats-dl" value="${esc(p.category || '')}"><datalist id="cats-dl">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>`)}
        ${field('الوحدة (قطعة، كجم…)', `<input id="f-unit" value="${esc(p.unit || '')}">`)}
        ${isNew ? field('الكمية الافتتاحية', `<input id="f-stock" class="num" type="number" step="any" min="0" value="0">`) : field('المخزون الحالي', `<input value="${qtyFmt(p.stock)}" disabled> <small class="muted">للتعديل استخدم شاشة المخزون</small>`)}
        ${field('حد الطلب (تنبيه النقص)', `<input id="f-min" class="num" type="number" step="any" min="0" value="${p.min_stock ?? 0}">`)}
        ${field('التفاصيل', `<textarea id="f-details" rows="3">${esc(p.details || '')}</textarea>`, 'full')}
      </div><div class="foot"><button data-act="closeModal">إلغاء</button><button class="pri" data-act="saveProduct" data-id="${p.id || ''}">حفظ</button></div>`,
    { scan: (code) => { $('#f-barcode').value = code; beep(true); } });
  }

  // ================= المخزون =================
  async function viewStock() {
    $('#main').innerHTML = `<div class="toolbar"><input id="sf" type="search" placeholder="بحث" autocomplete="off">
      <label class="row" style="margin:0"><input type="checkbox" id="slow" style="width:auto"> الناقص فقط</label><span class="grow"></span>
      <button data-act="allMoves">سجل الحركات</button></div><div id="slist"></div>`;
    S.scanHandler = async (code) => {
      const p = await call('products:byBarcode', code); beep(!!p);
      if (p) adjustForm(p); else toast('الباركود غير موجود', 'err');
    };
    await loadStock();
  }
  async function loadStock() {
    const list = await call('products:list', { q: $('#sf').value.trim(), low: $('#slow').checked, limit: 1000 });
    const total = list.reduce((s, p) => s + Math.max(p.stock, 0) * p.cost, 0);
    $('#slist').innerHTML = `<div class="muted" style="margin-bottom:8px">قيمة المخزون المعروض (بالتكلفة): <b class="num">${money(total)} ${esc(cur())}</b></div>
      <table class="t"><thead><tr><th>الصنف</th><th>المتاح</th><th>حد الطلب</th><th>الحالة</th><th></th></tr></thead><tbody>
      ${list.map((p) => { const low = p.min_stock > 0 && p.stock <= p.min_stock; return `<tr><td>${esc(p.name)}<div class="muted num">${esc(p.barcode || '')}</div></td><td><b>${qtyFmt(p.stock)}</b> ${esc(p.unit)}</td><td>${qtyFmt(p.min_stock)}</td>
      <td>${p.stock <= 0 ? '<span class="tag bad">نفد</span>' : low ? '<span class="tag low">قارب على النفاد</span>' : '<span class="tag ok">متوفر</span>'}</td>
      <td style="white-space:nowrap"><button class="sm" data-act="adjust" data-id="${p.id}">تسوية / جرد</button> <button class="sm" data-act="moves" data-id="${p.id}">السجل</button></td></tr>`; }).join('')}</tbody></table>`;
    S.slist = list;
  }
  function adjustForm(p) {
    openModal(`<h3>تسوية مخزون: ${esc(p.name)}</h3><div class="muted">المتاح حالياً: <b>${qtyFmt(p.stock)}</b></div>
      <div class="form" style="margin-top:12px">
        ${field('نوع العملية', `<select id="a-mode"><option value="delta">إضافة / خصم كمية</option><option value="set">جرد: الكمية الفعلية</option></select>`, 'full')}
        ${field('القيمة <small id="a-hint">(موجب للإضافة، سالب للخصم)</small>', `<input id="a-val" class="num" type="number" step="any" autofocus>`, 'full')}
        ${field('السبب', `<input id="a-reason" placeholder="مثال: استلام بضاعة، تالف، جرد">`, 'full')}
      </div><div class="foot"><button data-act="closeModal">إلغاء</button><button class="pri" data-act="saveAdjust" data-id="${p.id}">حفظ</button></div>`,
    { onMount: () => { $('#a-mode').addEventListener('change', (e) => { $('#a-hint').textContent = e.target.value === 'set' ? '(الكمية اللي موجودة فعلاً)' : '(موجب للإضافة، سالب للخصم)'; }); } });
  }
  async function showMoves(productId) {
    const list = await call('products:movements', { productId, limit: 200 });
    openModal(`<h3>سجل حركات المخزون</h3><table class="t"><thead><tr><th>التاريخ</th><th>الصنف</th><th>الحركة</th><th>السبب</th><th>المستخدم</th></tr></thead><tbody>
      ${list.map((m) => `<tr><td class="num">${esc(m.created_at)}</td><td>${esc(m.product_name)}</td><td class="num" style="color:${m.delta < 0 ? 'var(--bad)' : 'var(--ok)'}">${m.delta > 0 ? '+' : ''}${qtyFmt(m.delta)}</td><td>${esc(m.reason)}</td><td>${esc(m.user_name || '')}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">مفيش حركات</td></tr>'}</tbody></table>
      <div class="foot"><button class="pri" data-act="closeModal">إغلاق</button></div>`);
  }

  // ================= التقارير =================
  S.rep = { from: ymd(new Date()), to: ymd(new Date()) };
  async function viewReports() {
    $('#main').innerHTML = `<div class="toolbar"><input type="date" id="r-from" value="${S.rep.from}"><span>إلى</span><input type="date" id="r-to" value="${S.rep.to}">
      <button data-act="rpreset" data-d="0">اليوم</button><button data-act="rpreset" data-d="6">آخر 7 أيام</button><button data-act="rpreset" data-d="29">آخر 30 يوم</button>
      <button class="pri" data-act="rload">عرض</button><span class="grow"></span><button data-act="exportSales">تصدير المبيعات CSV</button></div><div id="rep"></div>`;
    await loadReport();
  }
  async function loadReport() {
    S.rep = { from: $('#r-from').value, to: $('#r-to').value };
    const [r, inv] = await Promise.all([call('reports:summary', S.rep.from, S.rep.to), call('invoices:list', { from: S.rep.from, to: S.rep.to, limit: 300 })]);
    const kpi = (l, v) => `<div class="card kpi"><div class="v num">${v}</div><div class="l">${l}</div></div>`;
    const max = Math.max(1, ...r.byDay.map((d) => d.total));
    const tbl = (head, rows) => `<table class="t"><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('') || `<tr><td colspan="${head.length}" class="empty">—</td></tr>`}</tbody></table>`;
    $('#rep').innerHTML = `<div class="kpis">${kpi('المبيعات', money(r.total) + ' ' + esc(cur()))}${kpi('عدد الفواتير', r.count)}${kpi('متوسط الفاتورة', money(r.average))}${kpi('الربح التقديري', money(r.profit))}${kpi('الخصومات', money(r.discount))}${kpi('فواتير ملغية', r.voided.n)}${kpi('المشتريات', money(r.purchases.total))}</div>
      <div class="grid2">
        <div class="card"><b>المبيعات اليومية</b>${r.byDay.map((d) => `<div class="bar"><span class="d num">${d.day.slice(5)}</span><span class="b" style="width:${Math.round((d.total / max) * 100)}%"></span><span class="num">${money(d.total)}</span></div>`).join('') || '<div class="empty">مفيش مبيعات</div>'}</div>
        <div><b>الأكثر مبيعاً</b>${tbl(['الصنف', 'الكمية', 'الإيراد'], r.topProducts.map((p) => `<tr><td>${esc(p.name)}</td><td>${qtyFmt(p.qty)}</td><td class="num">${money(p.revenue)}</td></tr>`))}</div>
        <div><b>حسب الموظف</b>${tbl(['الموظف', 'الفواتير', 'الإجمالي'], r.byCashier.map((c) => `<tr><td>${esc(c.name)}</td><td>${c.n}</td><td class="num">${money(c.total)}</td></tr>`))}</div>
        <div><b>حسب طريقة الدفع</b>${tbl(['الطريقة', 'الفواتير', 'الإجمالي'], r.byMethod.map((m) => `<tr><td>${esc(METHOD[m.method] || m.method)}</td><td>${m.n}</td><td class="num">${money(m.total)}</td></tr>`))}</div>
      </div>
      <div class="grid2"><div><b>أصناف قاربت على النفاد</b>${tbl(['الصنف', 'المتاح', 'حد الطلب'], r.lowStock.map((p) => `<tr><td>${esc(p.name)}</td><td>${qtyFmt(p.stock)}</td><td>${qtyFmt(p.min_stock)}</td></tr>`))}</div>
      <div class="card kpi"><div class="v num">${money(r.inventoryValue)}</div><div class="l">قيمة المخزون الحالي (بالتكلفة)</div></div></div>
      <b>الفواتير</b>${tbl(['#', 'التاريخ', 'الكاشير', 'الدفع', 'الإجمالي', 'الحالة', ''], inv.map((i) => `<tr><td class="num">${i.number ?? '—'}</td><td class="num">${esc((i.paid_at || i.created_at).slice(0, 16))}</td><td>${esc(i.user_name)}</td><td>${esc(METHOD[i.method] || '')}</td><td class="num">${money(i.total)}</td>
        <td><span class="tag ${i.status === 'paid' ? 'ok' : i.status === 'void' ? 'bad' : ''}">${{ paid: 'مدفوعة', void: 'ملغية', open: 'مفتوحة' }[i.status]}</span></td>
        <td style="white-space:nowrap"><button class="sm" data-act="viewInv" data-id="${i.id}">عرض</button>${i.status === 'paid' ? ` <button class="sm bad" data-act="voidInv" data-id="${i.id}">إلغاء</button>` : ''}</td></tr>`))}`;
  }
  async function showInvoice(id) {
    const i = await call('invoices:get', id);
    openModal(`<h3>فاتورة ${i.number ? '#' + i.number : '(مفتوحة)'} ${i.status === 'void' ? '<span class="tag bad">ملغية</span>' : ''}</h3>
      <div class="muted">${esc(i.paid_at || i.created_at)} — ${esc(i.user_name)} ${i.table_label ? '— ' + esc(i.table_label) : ''}</div>
      <table class="t" style="margin:10px 0"><thead><tr><th>الصنف</th><th>الكمية</th><th>السعر</th><th>الإجمالي</th></tr></thead><tbody>${i.items.map((x) => `<tr><td>${esc(x.name)}</td><td>${qtyFmt(x.qty)}</td><td class="num">${money(x.price)}</td><td class="num">${money(x.qty * x.price)}</td></tr>`).join('')}</tbody></table>
      <div class="row" style="justify-content:space-between"><span>خصم: <b class="num">${money(i.discount)}</b> • ضريبة: <b class="num">${money(i.tax)}</b></span><b class="num" style="font-size:20px">${money(i.total)} ${esc(cur())}</b></div>
      ${i.void_reason ? `<p>سبب الإلغاء: ${esc(i.void_reason)}</p>` : ''}
      <div class="foot"><button data-act="printInv" data-id="${i.id}">طباعة</button><button class="pri" data-act="closeModal">إغلاق</button></div>`);
  }

  // ================= الموظفون =================
  async function viewStaff() {
    const users = await call('users:list');
    const linked = !!(S.sync && S.sync.linked) || !!(await call('sync:status')).linked;
    $('#main').innerHTML = `<div class="toolbar"><h2 style="margin:0">الموظفون</h2><span class="grow"></span>${linked ? '<span style="color:#667">الموظفين بتتديرهم من لوحة المدير على الويب</span>' : '<button class="pri" data-act="newUser">+ موظف جديد</button>'}</div>
      <table class="t"><thead><tr><th>الاسم</th><th>الصلاحية</th><th>الحالة</th><th></th></tr></thead><tbody>${users.map((u) => `<tr><td>${esc(u.name)}</td><td>${u.role === 'admin' ? 'مدير' : 'كاشير'}</td>
      <td><span class="tag ${u.active ? 'ok' : 'bad'}">${u.active ? 'نشط' : 'موقوف'}</span></td><td>${linked ? '' : `<button class="sm" data-act="editUser" data-id="${u.id}">تعديل</button>`}</td></tr>`).join('')}</tbody></table>`;
    S.users = users;
  }
  function userForm(u = {}) {
    openModal(`<h3>${u.id ? 'تعديل موظف' : 'موظف جديد'}</h3><div class="form">
      ${field('الاسم', `<input id="u-name" value="${esc(u.name || '')}" autofocus>`, 'full')}
      ${field('الصلاحية', `<select id="u-role"><option value="cashier">كاشير</option><option value="admin">مدير</option></select>`)}
      ${field(u.id ? 'رقم سري جديد (سيبه فاضي لو مش هتغيره)' : 'الرقم السري (4–8 أرقام)', `<input id="u-pin" class="num" type="password" inputmode="numeric" maxlength="8" autocomplete="new-password">`)}
      ${u.id ? `<label class="row full"><input id="u-active" type="checkbox" style="width:auto" ${u.active ? 'checked' : ''}> الموظف نشط</label>` : ''}
      </div><div class="foot"><button data-act="closeModal">إلغاء</button><button class="pri" data-act="saveUser" data-id="${u.id || ''}">حفظ</button></div>`,
    { onMount: () => { $('#u-role').value = u.role || 'cashier'; } });
  }

  // ================= الإعدادات =================
  async function viewSettings() {
    const s = await call('settings:get'); S.settings = s;
    let printers = [];
    try { printers = await call('print:printers'); } catch { /* غير متاح */ }
    const si = await call('sync:status'); S.sync = si;
    const L = si.linked ? 'disabled' : '';
    const t = (id, label, v, extra = '') => field(label, `<input id="s-${id}" value="${esc(v)}" ${extra} ${['printer_name', 'auto_print'].includes(id) ? '' : L}>`);
    const sel = (id, label, v, opts) => field(label, `<select id="s-${id}" ${['printer_name', 'auto_print'].includes(id) ? '' : L}>${opts.map(([k, l]) => `<option value="${k}" ${String(v) === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`);
    const syncCard = si.linked ? `<div class="card" style="max-width:820px;margin-bottom:12px"><h2>الربط بالسيرفر</h2>
      <p>مربوط بمحل <b>${esc(si.tenant_name)}</b> — فرع <b>${esc(si.branch_name)}</b> (جهاز ${esc(si.device_prefix)})</p>
      <p>آخر مزامنة: ${esc(si.last_sync || '—')} · في الانتظار: ${si.pending}${si.last_error ? ` · <span style="color:var(--bad)">${esc(si.last_error)}</span>` : ''}</p>
      <p style="color:#667">الأصناف والموظفين والإعدادات بتتغيّر من لوحة المدير على الويب، وهتنزل هنا تلقائياً.</p>
      <div class="row"><button class="pri" data-act="syncNow">زامن دلوقتي</button><button class="bad" data-act="unlinkServer">فك الربط</button></div></div>`
      : `<div class="card" style="max-width:820px;margin-bottom:12px"><h2>الربط بالسيرفر (اختياري)</h2>
      <p style="color:#667">لو عندك أكتر من فرع أو كاشير، أو عايز تتابع من الموبايل: اطلب كود تفعيل من لوحة المدير وادخله هنا.</p>
      <div class="form">${field('عنوان السيرفر', `<input id="sy-url" dir="ltr" placeholder="https://pos.example.com" value="${esc(si.default_url || '')}">`)}
      ${field('كود التفعيل', `<input id="sy-code" dir="ltr" placeholder="XXXX-XXXX" autocomplete="off">`)}</div>
      <p style="color:#a60">تنبيه: بعد الربط بيتحمّل الأصناف والموظفين من السيرفر، والبيانات الموجودة هنا هتفضل على الجهاز.</p>
      <div class="row"><button class="pri" data-act="linkServer">ربط الجهاز</button></div></div>`;
    $('#main').innerHTML = syncCard + `<div class="card" style="max-width:820px"><h2>الإعدادات</h2>${si.linked ? '<p style="color:#667">إعدادات المحل بتتغيّر من لوحة المدير. الطابعة والطباعة التلقائية خاصة بالجهاز ده.</p>' : ''}<div class="form">
      ${t('store_name', 'اسم المحل', s.store_name)}${t('store_phone', 'التليفون', s.store_phone)}${t('store_address', 'العنوان', s.store_address)}${t('currency', 'العملة', s.currency)}
      ${field('نسبة الضريبة % (0 = بدون ضريبة)', `<input id="s-tax_rate" class="num" type="number" min="0" step="any" value="${esc(s.tax_rate)}">`)}
      ${sel('prices_include_tax', 'الأسعار', s.prices_include_tax, [['1', 'شاملة الضريبة'], ['0', 'غير شاملة الضريبة']])}
      ${sel('allow_negative_stock', 'البيع لما المخزون يخلص', s.allow_negative_stock, [['1', 'مسموح'], ['0', 'ممنوع']])}
      ${sel('cashier_edit_price', 'تعديل السعر للكاشير', s.cashier_edit_price, [['0', 'ممنوع'], ['1', 'مسموح']])}
      ${field('أقصى خصم للكاشير %', `<input id="s-max_cashier_discount_pct" class="num" type="number" min="0" max="100" step="any" value="${esc(s.max_cashier_discount_pct)}">`)}
      ${sel('auto_print', 'طباعة الفاتورة تلقائياً بعد الدفع', s.auto_print, [['1', 'نعم'], ['0', 'لا']])}
      ${sel('require_shift', 'فتح الوردية قبل البيع', s.require_shift, [['1', 'مطلوب'], ['0', 'اختياري']])}
      ${sel('blind_close', 'التقفيل', s.blind_close, [['0', 'الكاشير يشوف المتوقع في الدرج'], ['1', 'الكاشير يعد الأول من غير ما يشوف المتوقع']])}
      ${field('الطابعة (فاضي = الافتراضية مع نافذة الطباعة)', `<select id="s-printer_name"><option value="">— الطابعة الافتراضية —</option>${printers.map((p) => `<option value="${esc(p.name)}" ${p.name === s.printer_name ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>`)}
      ${field('نص أسفل الفاتورة', `<input id="s-receipt_footer" value="${esc(s.receipt_footer)}">`, 'full')}
    </div><div class="row" style="margin-top:16px"><button class="pri" data-act="saveSettings">حفظ الإعدادات</button><span class="grow"></span>
      <button data-act="seedDemo">بيانات تجريبية</button><button data-act="backup">نسخة احتياطية</button></div></div>`;
  }

  // ================= الوردية والخزنة =================
  async function refreshShift() {
    const r = await call('shifts:current');
    S.shift = r.shift;
    S.shiftInfo = { required: r.required, blind: r.blind, last_counted: r.last_counted };
    return r;
  }
  function renderShiftBar() {
    const el = $('#shiftbar'); if (!el) return;
    el.innerHTML = S.shiftInfo.required && !S.shift
      ? `<div class="lastcard err" style="min-height:0;padding:8px 14px"><b>الوردية مقفولة</b><span class="muted">افتحها عشان تبدأ البيع</span><button class="pri" style="margin-inline-start:auto" data-act="openShiftModal">فتح الوردية</button></div>`
      : '';
  }
  function openShiftModal() {
    openModal(`<h3>فتح وردية</h3><div class="muted">اعدّ الفلوس اللي في الدرج واكتب المبلغ</div>
      <div class="form" style="margin-top:12px">${field('رصيد الدرج وقت الفتح', `<input id="sh-open" class="num" type="number" step="any" min="0" value="${S.shiftInfo.last_counted || 0}" autofocus>`, 'full')}
      ${field('ملاحظة (اختياري)', '<input id="sh-note">', 'full')}</div>
      <div class="foot"><button data-act="closeModal">مش دلوقتي</button><button class="pri" data-act="doOpenShift">فتح الوردية</button></div>`);
    $('#sh-open').select();
  }

  const verdictHTML = (d) => (Math.abs(d) < 0.005 ? '<span class="tag ok">مظبوط ✔</span>' : d < 0 ? `<span class="tag bad">عجز ${money(-d)}</span>` : `<span class="tag low">زيادة ${money(d)}</span>`);

  function shiftBody(s, hide) {
    const row = (l, v) => `<tr><td>${l}</td><td class="num" style="text-align:end">${v}</td></tr>`;
    return `<table class="t"><tbody>
      ${row('رصيد الدرج وقت الفتح', money(s.opening_cash))}
      ${row(`مبيعات كاش (${s.counts.cash} فاتورة)`, money(s.cash_sales))}
      ${row('إيداعات نقدية', money(s.cash_in))}
      ${row('سحوبات ومصروفات ومشتريات', '−' + money(s.cash_out))}
      ${s.refunds > 0 ? row('مرتجعات نقدية', '−' + money(s.refunds)) : ''}
      ${hide ? '' : row('<b>المتوقع في الدرج</b>', `<b>${money(s.expected_cash)} ${esc(cur())}</b>`)}
      ${s.status === 'closed' ? row('<b>المعدود فعلياً</b>', `<b>${money(s.counted_cash)} ${esc(cur())}</b>`) + `<tr><td><b>الفرق</b></td><td style="text-align:end">${verdictHTML(s.difference)}</td></tr>` : ''}
      </tbody></table>
      <div class="muted" style="margin:8px 0">كارت: <b class="num">${money(s.card_sales)}</b> (${s.counts.card} فاتورة) — محفظة: <b class="num">${money(s.wallet_sales)}</b> (${s.counts.wallet} فاتورة) — فواتير ملغية: ${s.voids_count || 0}</div>`;
  }

  async function viewShift() {
    const { shift: s } = await refreshShift();
    const hide = S.shiftInfo.blind && !isAdmin();
    let html;
    if (!s) {
      html = `<div class="card" style="max-width:520px"><h2>الوردية مقفولة</h2><div class="muted">اعدّ الفلوس اللي في الدرج واكتب المبلغ لبدء الوردية</div>
        <div class="form" style="margin-top:12px">${field('رصيد الدرج وقت الفتح', `<input id="sh-open" class="num" type="number" step="any" min="0" value="${S.shiftInfo.last_counted || 0}">`, 'full')}${field('ملاحظة (اختياري)', '<input id="sh-note">', 'full')}</div>
        <div style="margin-top:14px"><button class="pri" data-act="doOpenShift">فتح الوردية</button></div></div>`;
    } else {
      html = `<div class="card" style="max-width:660px"><div class="row"><h2 style="margin:0">الوردية المفتوحة</h2><span class="grow"></span><span class="muted">من ${esc(s.opened_at.slice(11, 16))} — ${esc(s.opened_by_name)}</span></div>
        <div style="margin-top:12px">${shiftBody(s, hide)}</div>
        ${s.moves.length ? `<table class="t"><thead><tr><th>الحركة</th><th>السبب</th><th>الموظف</th></tr></thead><tbody>${s.moves.map((m) => `<tr><td class="num" style="color:${m.amount < 0 ? 'var(--bad)' : 'var(--ok)'}">${m.amount > 0 ? '+' : ''}${money(m.amount)}</td><td>${esc(m.reason)}</td><td>${esc(m.user_name)}</td></tr>`).join('')}</tbody></table>` : ''}
        <div class="row" style="margin-top:14px"><button data-act="cashMoveModal">سحب / إيداع نقدية</button><span class="grow"></span><button class="pri" data-act="closeShiftModal">تقفيل الوردية</button></div></div>`;
    }
    let hist = '';
    if (isAdmin()) {
      const list = await call('shifts:list', { limit: 30 });
      hist = `<h3 style="margin:18px 0 8px">سجل الورديات</h3><table class="t"><thead><tr><th>#</th><th>فتحت</th><th>اتقفلت</th><th>اتفتحت بواسطة</th><th>المتوقع</th><th>المعدود</th><th>الفرق</th><th></th></tr></thead><tbody>
        ${list.map((x) => `<tr><td>${x.id}</td><td class="num">${esc(x.opened_at.slice(0, 16))}</td><td class="num">${esc((x.closed_at || '').slice(0, 16)) || '<span class="tag">مفتوحة</span>'}</td><td>${esc(x.opened_by_name)}</td>
        <td class="num">${x.status === 'closed' ? money(x.expected_cash) : '—'}</td><td class="num">${x.status === 'closed' ? money(x.counted_cash) : '—'}</td><td>${x.status === 'closed' ? verdictHTML(x.difference) : ''}</td>
        <td>${x.status === 'closed' ? `<button class="sm" data-act="viewShift" data-id="${x.id}">عرض</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="8" class="empty">مفيش ورديات</td></tr>'}</tbody></table>`;
    }
    $('#main').innerHTML = html + hist;
  }

  async function closeShiftModal() {
    const { shift: s } = await refreshShift();
    if (!s) return viewShift();
    const hide = S.shiftInfo.blind && !isAdmin();
    S.closing = { expected: s.expected_cash, hide };
    const open = await call('invoices:openOrders');
    openModal(`<h3>تقفيل الوردية</h3>
      ${hide ? '<div class="muted">عدّ الفلوس اللي في الدرج واكتب المبلغ</div>' : `<div class="muted">المتوقع في الدرج: <b class="num">${money(s.expected_cash)} ${esc(cur())}</b></div>`}
      ${open.length ? `<div style="color:var(--warn);margin-top:6px">تنبيه: فيه ${open.length} طلب مفتوح لسه ما اتدفعش</div>` : ''}
      <div class="form" style="margin-top:12px">${field('المبلغ اللي عديته فعلياً في الدرج', '<input id="cl-counted" class="num" type="number" step="any" min="0" autofocus>', 'full')}
      ${hide ? '' : '<div class="full big" id="cl-diff"></div>'}${field('ملاحظة (اختياري)', '<input id="cl-note">', 'full')}</div>
      <div class="foot"><button data-act="closeModal">إلغاء</button><button class="pri" data-act="doCloseShift">تقفيل الوردية</button></div>`);
  }
  function updateCloseDiff() {
    const el = $('#cl-diff'); if (!el || !S.closing || S.closing.hide) return;
    const v = parseFloat($('#cl-counted').value);
    if (!Number.isFinite(v)) { el.textContent = ''; return; }
    const d = Math.round((v - S.closing.expected) * 100) / 100;
    el.textContent = Math.abs(d) < 0.005 ? 'مظبوط ✔' : d < 0 ? `عجز ${money(-d)}` : `زيادة ${money(d)}`;
    el.style.color = Math.abs(d) < 0.005 ? 'var(--ok)' : d < 0 ? 'var(--bad)' : 'var(--warn)';
  }
  function showShiftResult(r, title) {
    openModal(`<h3>${title}</h3>${shiftBody(r, false)}${r.open_orders ? `<p style="color:var(--warn)">تنبيه: فيه ${r.open_orders} طلب مفتوح لسه ما اتدفعش</p>` : ''}
      ${r.close_note ? `<p class="muted">ملاحظة: ${esc(r.close_note)}</p>` : ''}
      <div class="foot"><button data-act="printShift" data-id="${r.id}">طباعة التقفيل</button><button class="pri" data-act="afterClose" autofocus>تمام</button></div>`);
  }

  // ================= المشتريات =================
  let purTimer;
  const newPur = () => ({ lines: [] });
  // ================= استيراد المشتريات من ملف =================
  const IMP_FIELDS = [['', 'تجاهل'], ['barcode', 'الباركود'], ['name', 'الاسم'], ['qty', 'الكمية'], ['cost', 'سعر الشراء'], ['price', 'سعر البيع'], ['category', 'التصنيف'], ['unit', 'الوحدة'], ['weight', 'الوزن/الحجم']];
  const fileB64 = (file) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] || ''); fr.onerror = () => rej(new Error('تعذّر قراءة الملف')); fr.readAsDataURL(file); });
  async function importFile(file) {
    if (!file) return;
    toast('بيقرا الملف…');
    const b64 = await fileB64(file);
    const r = await call('import:parse', file.name, b64, 0);
    S.imp = { name: file.name, b64, ...r };
    viewImport();
  }
  function impTotals() {
    const I = S.imp.items;
    const err = I.filter((x) => x.issues.some((i) => i.level === 'error')).length;
    return { n: I.length, err, fresh: I.filter((x) => !x.match).length, old: I.filter((x) => x.match).length,
      total: I.reduce((a, x) => a + (Number(x.qty) > 0 && Number(x.cost) >= 0 ? Number(x.qty) * (Number(x.cost) || 0) : 0), 0) };
  }
  function impStatus(x) {
    const after = x.match && Number(x.qty) > 0 ? ` <span class="muted num">${qtyFmt(x.match.stock)} ← ${qtyFmt(x.match.stock + Number(x.qty))}</span>` : '';
    return `<span class="tag ${x.match ? 'ok' : 'low'}">${x.match ? 'موجود' : 'جديد'}</span>${after}${x.issues.map((i) => `<div style="font-size:12px;color:${i.level === 'error' ? 'var(--bad)' : '#b45309'}">${i.level === 'error' ? '⛔' : '⚠️'} ${esc(i.msg)}</div>`).join('')}`;
  }
  function impSummary() {
    const t = impTotals();
    $('#imp-sum').innerHTML = `<b>${t.n}</b> صف — جديد <b>${t.fresh}</b> · موجود <b>${t.old}</b> · ${t.err ? `<span style="color:var(--bad)">فيه <b>${t.err}</b> صف فيه أخطاء</span>` : '<span style="color:var(--ok)">مفيش أخطاء ✔</span>'} · إجمالي الشراء <b class="num">${money(t.total)} ${esc(cur())}</b>`;
    $('#imp-save').disabled = t.err > 0 || !t.n;
  }
  function viewImport() {
    const m = S.imp; const width = m.cols.length;
    const sampleRow = m.rows[Math.min(m.headerRow + 1, m.rows.length - 1)] || [];
    $('#main').innerHTML = `<div class="card"><div class="row"><h2 style="margin:0">استيراد مشتريات: ${esc(m.name)}</h2><span class="grow"></span><button data-act="impCancel">رجوع</button></div>
      ${m.guessed ? '<div class="tag low" style="margin:8px 0;display:block;padding:8px">مفيش عناوين واضحة في الملف — خمّنت الأعمدة من المحتوى. راجعها تحت.</div>' : ''}
      <div class="row" style="margin:10px 0;gap:10px;flex-wrap:wrap">
        ${m.sheets.length > 1 ? `<label class="row" style="margin:0">الصفحة: <select id="imp-sheet">${m.sheets.map((s, i) => `<option value="${i}" ${i === m.sheet ? 'selected' : ''}>${esc(s.name)} (${s.rows})</option>`).join('')}</select></label>` : ''}
        <label class="row" style="margin:0">صف العناوين: <input id="imp-hdr" class="num" type="number" min="0" value="${m.headerRow + 1}" style="width:70px"> <small class="muted">(0 = مفيش عناوين)</small></label></div>
      <div class="muted" style="margin-bottom:4px">تعرّفت على الأعمدة دي — لو غلط غيّرها:</div>
      <div style="overflow:auto"><table class="t"><tbody><tr>${Array.from({ length: width }, (_, i) => `<td><select class="imp-col" data-i="${i}">${IMP_FIELDS.map(([k, l]) => `<option value="${k}" ${m.cols[i] === k ? 'selected' : ''}>${l}</option>`).join('')}</select><div class="muted" style="font-size:12px;max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(String(sampleRow[i] ?? ''))}</div></td>`).join('')}</tr></tbody></table></div></div>
      <div class="card"><div id="imp-sum" style="margin-bottom:8px"></div>
        <div style="overflow:auto;max-height:52vh"><table class="t"><thead><tr><th>صف</th><th>الباركود</th><th>الاسم</th><th>الوزن/الحجم</th><th>الكمية</th><th>سعر الشراء</th><th>سعر البيع</th><th>التصنيف</th><th>الحالة</th><th></th></tr></thead>
        <tbody id="imp-body">${m.items.map((x, i) => impRow(x, i)).join('') || '<tr><td colspan="10" class="empty">مفيش صفوف</td></tr>'}</tbody></table></div></div>
      <div class="card"><div class="form">
        ${field('المورد (اختياري)', '<input id="imp-supplier">')}${field('ملاحظة', '<input id="imp-note" value="استيراد من ملف">')}
        <label class="row full" style="margin:0"><input id="imp-ucost" type="checkbox" style="width:auto" checked> حدّث سعر التكلفة بآخر سعر شراء</label>
        <label class="row full" style="margin:0"><input id="imp-uprice" type="checkbox" style="width:auto"> حدّث سعر البيع للأصناف الموجودة لو اختلف في الملف</label>
        <label class="row full" style="margin:0"><input id="imp-gen" type="checkbox" style="width:auto"> ولّد باركود داخلي للأصناف الجديدة اللي من غير باركود</label></div>
        <div class="row" style="margin-top:14px"><button data-act="impDropBad">احذف الصفوف اللي فيها أخطاء</button><span class="grow"></span><button class="pri" id="imp-save" data-act="impSave">حفظ وإضافة للمخزون</button></div></div>`;
    impSummary();
  }
  function impRow(x, i) {
    const inp = (f, cls = '') => `<input class="imp-in ${cls}" data-i="${i}" data-f="${f}" value="${esc(x[f] ?? '')}" ${cls.includes('num') ? 'inputmode="decimal"' : ''}>`;
    return `<tr data-i="${i}" id="imp-r${i}"><td class="num">${x.row}</td><td>${inp('barcode', 'num')}</td><td>${inp('name')}</td><td>${inp('weight')}</td><td>${inp('qty', 'num')}</td><td>${inp('cost', 'num')}</td><td>${inp('price', 'num')}</td><td>${inp('category')}</td>
      <td id="imp-st${i}" style="min-width:200px">${impStatus(x)}</td><td><button class="sm bad" data-act="impDel" data-i="${i}" aria-label="حذف الصف">✕</button></td></tr>`;
  }
  async function impRebuild() {
    const m = S.imp;
    m.items = await call('import:build', m.rows, m.headerRow, m.cols);
    viewImport();
  }
  async function impRecheck() {
    const m = S.imp;
    const items = await call('import:check', m.items.map(({ issues, match, ...rest }) => rest));
    m.items = items;
    items.forEach((x, i) => { const c = $('#imp-st' + i); if (c) c.innerHTML = impStatus(x); });
    impSummary();
  }

  async function viewPurchases() {
    S.pur = S.pur || newPur();
    const [hist, sups] = await Promise.all([call('purchases:list', { limit: 30 }), call('purchases:suppliers')]);
    $('#main').innerHTML = `<div class="card"><div class="row"><h2 style="margin:0">فاتورة شراء جديدة</h2><span class="grow"></span><button data-act="importPick">📥 استيراد من Excel / CSV</button><input id="imp-file" type="file" accept=".xlsx,.xlsm,.csv,.tsv,.txt" hidden></div>
      <div class="muted" style="margin-bottom:8px">امسح باركود الصنف اللي اشتريته (أو اكتب اسمه)، اكتب الكمية، واحفظ. الكمية بتتضاف على نفس الصنف تلقائياً.</div>
      <input id="pur-q" type="search" placeholder="امسح الباركود أو اكتب اسم الصنف…" autocomplete="off" aria-label="بحث">
      <div id="pur-results" style="margin:8px 0"></div><div id="pur-lines"></div>
      <div class="form" style="margin-top:12px">
        ${field('المورد (اختياري)', `<input id="pur-supplier" list="sup-dl"><datalist id="sup-dl">${sups.map((x) => `<option value="${esc(x)}">`).join('')}</datalist>`)}
        ${field('ملاحظة', '<input id="pur-note">')}
        <label class="row full" style="margin:0"><input id="pur-drawer" type="checkbox" style="width:auto"> الفلوس اتدفعت كاش من الدرج (بتتخصم من خزنة الوردية)</label>
        <label class="row full" style="margin:0"><input id="pur-ucost" type="checkbox" style="width:auto" checked> حدّث سعر التكلفة للأصناف بآخر سعر شراء</label>
      </div>
      <div class="row" style="margin-top:14px"><b>إجمالي الشراء:</b><span id="pur-total" class="num" style="font-size:22px;font-weight:800"></span><span class="grow"></span><button class="pri" data-act="savePurchase">حفظ فاتورة الشراء</button></div></div>
      <h3 style="margin:18px 0 8px">آخر المشتريات</h3>
      <table class="t"><thead><tr><th>#</th><th>التاريخ</th><th>المورد</th><th>الأصناف</th><th>الإجمالي</th><th>الحالة</th><th></th></tr></thead><tbody>
      ${hist.map((x) => `<tr><td>${x.number}</td><td class="num">${esc(x.created_at.slice(0, 16))}</td><td>${esc(x.supplier)}</td><td>${x.items_count}</td><td class="num">${money(x.total)}</td>
        <td><span class="tag ${x.status === 'active' ? 'ok' : 'bad'}">${x.status === 'active' ? 'تمت' : 'ملغية'}</span></td>
        <td style="white-space:nowrap"><button class="sm" data-act="viewPur" data-id="${x.id}">عرض</button>${x.status === 'active' ? ` <button class="sm bad" data-act="voidPur" data-id="${x.id}">إلغاء</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">مفيش مشتريات لسه</td></tr>'}</tbody></table>`;
    S.scanHandler = purScan;
    renderPurLines();
    $('#pur-q').focus();
  }
  function renderPurLines() {
    const el = $('#pur-lines'); if (!el) return;
    const L = S.pur.lines;
    el.innerHTML = L.length ? `<table class="t"><thead><tr><th>الصنف</th><th>المتاح الآن</th><th>الكمية المشتراة</th><th>سعر شراء القطعة</th><th>بعد الشراء</th><th>الإجمالي</th><th></th></tr></thead><tbody>${L.map((l, i) => `<tr>
      <td>${esc(l.name)}<div class="muted num">${esc(l.barcode || '')}</div></td><td>${qtyFmt(l.stock)}</td>
      <td><input class="num" style="width:90px" data-pur="qty" data-i="${i}" type="number" step="any" min="0" value="${l.qty}" aria-label="الكمية"></td>
      <td><input class="num" style="width:100px" data-pur="cost" data-i="${i}" type="number" step="any" min="0" value="${l.cost}" aria-label="سعر الشراء"></td>
      <td><b id="pl-after-${i}"></b></td><td class="num" id="pl-total-${i}"></td><td><button class="sm bad" data-act="purRm" data-i="${i}" aria-label="حذف">✕</button></td></tr>`).join('')}</tbody></table>`
      : '<div class="empty">امسح صنف بالقارئ أو دوّر عليه بالاسم عشان تضيفه</div>';
    updatePurTotals();
  }
  function updatePurTotals() {
    let total = 0;
    S.pur.lines.forEach((l, i) => {
      const q = Number(l.qty) || 0; const c = Number(l.cost) || 0; total += q * c;
      const a = $('#pl-after-' + i); const t = $('#pl-total-' + i);
      if (a) a.textContent = qtyFmt(l.stock + q);
      if (t) t.textContent = money(q * c);
    });
    const el = $('#pur-total'); if (el) el.textContent = `${money(total)} ${cur()}`;
  }
  function addPurLine(p) {
    let i = S.pur.lines.findIndex((l) => l.product_id === p.id);
    if (i >= 0) S.pur.lines[i].qty = (Number(S.pur.lines[i].qty) || 0) + 1;
    else { S.pur.lines.push({ product_id: p.id, name: p.name, barcode: p.barcode, stock: p.stock, qty: 1, cost: p.cost }); i = S.pur.lines.length - 1; }
    renderPurLines();
    $(`[data-pur=qty][data-i="${i}"]`)?.select();
  }
  async function addPurLineById(id) {
    const list = await call('products:list', { limit: 5000 });
    const p = list.find((x) => x.id === id); if (p) addPurLine(p);
  }
  async function purScan(code) {
    const p = await call('products:byBarcode', code);
    if (p) { addPurLine(p); beep(true); }
    else { beep(false); toast('الصنف جديد — ضيف بياناته وهيتضاف لفاتورة الشراء'); productForm({ barcode: code }); }
  }
  async function purSearch() {
    const q = $('#pur-q')?.value.trim() || '';
    const box = $('#pur-results'); if (!box) return;
    if (q.length < 2) { box.innerHTML = ''; return; }
    S.purResults = await call('products:list', { q, limit: 8 });
    box.innerHTML = S.purResults.map((p) => `<button class="chip" data-act="purPick" data-id="${p.id}">${esc(p.name)} <span class="muted">(${qtyFmt(p.stock)})</span></button> `).join('') || '<span class="muted">مفيش نتائج</span>';
  }
  async function purEnter() {
    const v = $('#pur-q').value.trim(); if (!v) return;
    const p = await call('products:byBarcode', v);
    if (p) { addPurLine(p); $('#pur-q').value = ''; $('#pur-results').innerHTML = ''; return; }
    await purSearch();
    if (S.purResults.length === 1) { addPurLine(S.purResults[0]); $('#pur-q').value = ''; $('#pur-results').innerHTML = ''; }
  }

  const VIEWS = { pos: viewPOS, price: viewPrice, orders: viewOrders, products: viewProducts, offers: viewOffers, purchases: viewPurchases, shift: viewShift, stock: viewStock, reports: viewReports, staff: viewStaff, settings: viewSettings };

  // ================= الأوامر (Event delegation) =================
  const num = (el) => Number(el.dataset.id);
  const A = {
    noop() {},
    closeModal() { closeModal(); if (S.view === 'pos') $('#q')?.focus(); },
    pickUser: (el) => S.loginPick(num(el)),
    pad(el) {
      const pin = $('#pin'); const k = el.dataset.k;
      if (k === '⌫') pin.value = pin.value.slice(0, -1);
      else if (k === '✓') return doLogin();
      else if (pin.value.length < 8) pin.value += k;
    },
    logout: async () => { await call('auth:logout'); resetCart(); showLogin(); },
    nav: (el) => navigate(el.dataset.v),
    // الكاشير
    cat: (el) => { S.cat = el.dataset.c; document.querySelectorAll('#cats .chip').forEach((c) => c.classList.toggle('on', c.dataset.c === S.cat)); return loadTiles(); },
    addTile(el) { const p = S.tiles.find((x) => x.id === num(el)); if (p) { addToCart(p); S.last = { product: p }; renderLast(); } },
    inc(el) { const l = S.cart[el.dataset.i]; const p = { id: l.product_id, name: l.name, stock: l.stock }; addToCart(p, 1); },
    dec(el) { const l = S.cart[el.dataset.i]; l.qty = Math.round((l.qty - 1) * 1000) / 1000; if (l.qty <= 0) S.cart.splice(el.dataset.i, 1); renderCart(); },
    rm(el) { S.cart.splice(el.dataset.i, 1); renderCart(); },
    clearCart() { if (!S.cart.length && !S.invoiceId) return; resetCart(); renderCart(); renderLast(); $('#table').value = ''; $('#disc').value = 0; $('#q').focus(); },
    pay: openPay,
    pickMethod(el) {
      S.pay.method = el.dataset.m;
      document.querySelectorAll('#methods button').forEach((b) => b.classList.toggle('on', b === el));
      $('#cashbox').style.display = S.pay.method === 'cash' ? '' : 'none';
    },
    quickAmt(el) { $('#recv').value = el.dataset.v; updateChange(); },
    confirmPay,
    hold: () => holdOrder(false),
    toKitchen: () => holdOrder(true),
    printInv: (el) => call('print:invoice', num(el)).then(() => toast('اتبعتت للطابعة', 'ok')),
    quickAdd(el) { closeModal(); productForm({ barcode: el.dataset.code }); },
    // الطلبات
    otab(el) { S.ordersTab = el.dataset.t; return S.drawOrders(); },
    openOrder: (el) => loadOrder(num(el)),
    orderKitchen: async (el) => { await call('invoices:sendKitchen', num(el)); toast('اتبعت للمطبخ', 'ok'); S.drawOrders(); },
    cancelOrder: async (el) => { if (confirm('إلغاء الطلب؟')) { await call('invoices:void', num(el), 'إلغاء طلب مفتوح'); S.drawOrders(); } },
    kstatus: async (el) => { await call('invoices:kitchenStatus', num(el), el.dataset.s); S.drawOrders(); },
    priceShow(el) { S.priceShow(S.priceList.find((x) => x.id === num(el))); },
    // المنتجات
    newProduct: () => productForm({}),
    editProduct: (el) => productForm(S.plist.find((p) => p.id === num(el))),
    genBarcode() { $('#f-barcode').value = Calc.internalBarcode(); },
    importPick: () => $('#imp-file').click(),
    impCancel() { S.imp = null; viewPurchases(); },
    impDel(el) { S.imp.items.splice(Number(el.dataset.i), 1); viewImport(); impRecheck(); },
    impDropBad() { S.imp.items = S.imp.items.filter((x) => !x.issues.some((i) => i.level === 'error')); viewImport(); impRecheck(); },
    async impSave() {
      const m = S.imp;
      const d = { items: m.items.map(({ issues, match, ...r }) => r), supplier: $('#imp-supplier').value, note: $('#imp-note').value, update_cost: $('#imp-ucost').checked, update_price: $('#imp-uprice').checked, gen_barcodes: $('#imp-gen').checked };
      const r = await call('import:save', d);
      S.imp = null; S.pur = null;
      toast(`تم: ${r.lines} صنف اتضافوا للمخزون (جديد: ${r.created})`, 'ok');
      viewPurchases();
    },
    offerNew: offerPicker,
    offerPick: (el) => offerForm(S.opList.find((x) => x.id === num(el))),
    offerEdit: (el) => offerForm(S.offers.find((x) => x.id === num(el))),
    daysPreset(el) { const a = el.dataset.v.split(','); document.querySelectorAll('.sd').forEach((c) => { c.checked = a.includes(c.value); }); },
    async offerSave() {
      const p = S.offerProduct; const s = readSale();
      if (String(s.sale_price).trim() === '') return toast('اكتب سعر العرض', 'err');
      await call('products:save', { ...productPayload(p), ...s });
      closeModal(); toast('اتحفظ العرض', 'ok'); if (S.view === 'offers') viewOffers();
    },
    async offerRemove(el) {
      const p = S.offers.find((x) => x.id === num(el));
      if (!confirm(`إلغاء العرض على "${p.name}"؟`)) return;
      await call('products:save', { ...productPayload(p), sale_price: '', sale_from: '', sale_to: '', sale_days: '' }); toast('اتلغى العرض', 'ok'); viewOffers();
    },
    async saveProduct(el) {
      const p = { id: el.dataset.id ? Number(el.dataset.id) : undefined, barcode: $('#f-barcode').value.trim(), name: $('#f-name').value, price: $('#f-price').value, cost: $('#f-cost').value, ...readSale(),
        category: $('#f-cat').value, unit: $('#f-unit').value, min_stock: $('#f-min').value, details: $('#f-details').value };
      if ($('#f-stock')) p.stock = $('#f-stock').value;
      const savedId = await call('products:save', p); closeModal(); toast('اتحفظ الصنف', 'ok');
      if (S.view === 'products') loadProducts();
      if (S.view === 'purchases' && !p.id) addPurLineById(savedId).catch(() => {});
    },
    archive: async (el) => { if (confirm('حذف الصنف؟ (الفواتير القديمة هتفضل زي ما هي)')) { await call('products:archive', num(el)); loadProducts(); } },
    async importCSV() {
      const r = await call('products:importCSV'); if (!r) return;
      toast(`تمت الإضافة: ${r.added} — تحديث: ${r.updated} — تخطي: ${r.skipped}`, r.skipped ? 'err' : 'ok'); loadProducts();
    },
    async exportCSV() { const f = await call('products:exportCSV'); if (f) toast('اتحفظ الملف: ' + f, 'ok'); },
    // المخزون
    adjust: (el) => adjustForm(S.slist.find((p) => p.id === num(el))),
    async saveAdjust(el) {
      const mode = $('#a-mode').value; const v = $('#a-val').value;
      if (v === '') return toast('اكتب القيمة', 'err');
      await call('products:adjust', num(el), { [mode]: v, reason: $('#a-reason').value || (mode === 'set' ? 'جرد' : 'تسوية يدوية') });
      closeModal(); toast('اتحدث المخزون', 'ok'); loadStock();
    },
    moves: (el) => showMoves(num(el)),
    allMoves: () => showMoves(null),
    // التقارير
    rpreset(el) { const d = Number(el.dataset.d); $('#r-to').value = ymd(new Date()); $('#r-from').value = ymd(addDays(new Date(), -d)); return loadReport(); },
    rload: loadReport,
    async exportSales() { const f = await call('reports:exportSales', $('#r-from').value, $('#r-to').value); if (f) toast('اتحفظ الملف: ' + f, 'ok'); },
    viewInv: (el) => showInvoice(num(el)),
    async voidInv(el) {
      const reason = prompt('سبب الإلغاء؟'); if (reason === null) return;
      await call('invoices:void', num(el), reason); toast('اتلغت الفاتورة وترجّع المخزون', 'ok'); loadReport();
    },
    // الموظفون
    newUser: () => userForm({}),
    editUser: (el) => userForm(S.users.find((u) => u.id === num(el))),
    async saveUser(el) {
      const u = { id: el.dataset.id ? Number(el.dataset.id) : undefined, name: $('#u-name').value, role: $('#u-role').value, pin: $('#u-pin').value };
      if ($('#u-active')) u.active = $('#u-active').checked;
      await call('users:save', u); closeModal(); toast('اتحفظ', 'ok'); viewStaff();
    },
    // الربط بالسيرفر
    async linkServer() {
      const url = $('#sy-url').value.trim(), code = $('#sy-code').value.trim();
      if (!url || !code) return toast('اكتب عنوان السيرفر وكود التفعيل', 'err');
      toast('بيتم الربط…');
      try { await call('sync:activate', url, code, ''); } catch (e) { return toast(e.message, 'err'); }
      toast('تم الربط. سجّل دخولك بالموظفين اللي نزلوا من السيرفر', 'ok'); resetCart(); showLogin();
    },
    async syncNow() { toast('بيتزامن…'); const i = await call('sync:now'); S.sync = i; toast(i.last_error ? i.last_error : 'تمت المزامنة', i.last_error ? 'err' : 'ok'); drawSyncBadge(); viewSettings(); },
    async unlinkServer() {
      if (!confirm('فك الربط؟ التغييرات اللي لسه ما اتبعتتش للسيرفر هتضيع من السيرفر (بتفضل على الجهاز بس).')) return;
      await call('sync:unlink'); resetCart(); showLogin();
    },
    // الإعدادات
    async saveSettings() {
      const keys = ['store_name', 'store_phone', 'store_address', 'currency', 'tax_rate', 'prices_include_tax', 'allow_negative_stock', 'cashier_edit_price', 'max_cashier_discount_pct', 'auto_print', 'require_shift', 'blind_close', 'printer_name', 'receipt_footer'];
      const o = {}; keys.forEach((k) => { o[k] = $('#s-' + k).value; });
      S.settings = await call('settings:set', o); toast('اتحفظت الإعدادات', 'ok'); shell();
      document.querySelectorAll('nav button').forEach((b) => b.classList.toggle('on', b.dataset.v === 'settings'));
    },
    // الوردية
    openShiftModal,
    async doOpenShift() {
      await call('shifts:open', { opening_cash: $('#sh-open').value, note: $('#sh-note')?.value || '' });
      closeModal(); await refreshShift(); toast('اتفتحت الوردية', 'ok');
      if (S.view === 'pos') { renderShiftBar(); $('#q')?.focus(); } else if (S.view === 'shift') viewShift();
    },
    cashMoveModal() {
      openModal(`<h3>سحب / إيداع نقدية</h3><div class="form">
        ${field('النوع', '<select id="cm-type"><option value="out">سحب (مصروف / سلفة)</option><option value="in">إيداع (فكة / تغذية)</option></select>')}
        ${field('المبلغ', '<input id="cm-amount" class="num" type="number" step="any" min="0" autofocus>')}
        ${field('السبب', '<input id="cm-reason" list="cm-dl" placeholder="مثال: مصروف نظافة"><datalist id="cm-dl"><option value="مصروف"><option value="سلفة"><option value="فكة"><option value="تغذية الدرج"></datalist>', 'full')}
      </div><div class="foot"><button data-act="closeModal">إلغاء</button><button class="pri" data-act="doCashMove">حفظ</button></div>`);
    },
    async doCashMove() {
      await call('shifts:cashMove', { type: $('#cm-type').value, amount: $('#cm-amount').value, reason: $('#cm-reason').value });
      closeModal(); toast('اتسجلت الحركة', 'ok'); viewShift();
    },
    closeShiftModal,
    async doCloseShift() {
      const r = await call('shifts:close', { counted_cash: $('#cl-counted').value, note: $('#cl-note').value });
      S.shift = null; S.closing = null;
      showShiftResult(r, 'تم تقفيل الوردية');
      if (S.settings.auto_print === '1') call('print:shift', r.id).catch(() => {});
    },
    afterClose() { closeModal(); if (S.view === 'shift') viewShift(); else if (S.view === 'pos') { refreshShift().then(renderShiftBar); $('#q')?.focus(); } },
    printShift: (el) => call('print:shift', num(el)).then(() => toast('اتبعتت للطابعة', 'ok')),
    async viewShift(el) { showShiftResult(await call('shifts:get', num(el)), `وردية #${num(el)}`); },
    // المشتريات
    purPick(el) { const p = S.purResults.find((x) => x.id === num(el)); if (p) { addPurLine(p); $('#pur-q').value = ''; $('#pur-results').innerHTML = ''; } },
    purRm(el) { S.pur.lines.splice(el.dataset.i, 1); renderPurLines(); },
    async savePurchase() {
      if (!S.pur.lines.length) return toast('ضيف أصناف الأول', 'err');
      const r = await call('purchases:save', {
        items: S.pur.lines.map((l) => ({ product_id: l.product_id, qty: l.qty, cost: l.cost })),
        supplier: $('#pur-supplier').value, note: $('#pur-note').value, paid_from_drawer: $('#pur-drawer').checked, update_cost: $('#pur-ucost').checked,
      });
      S.pur = newPur();
      toast(`اتسجلت فاتورة شراء #${r.number} واتضافت الكميات على المخزون`, 'ok');
      viewPurchases();
    },
    async viewPur(el) {
      const p = await call('purchases:get', num(el));
      openModal(`<h3>فاتورة شراء #${p.number} ${p.status === 'void' ? '<span class="tag bad">ملغية</span>' : ''}</h3>
        <div class="muted">${esc(p.created_at)} — ${esc(p.user_name)} ${p.supplier ? '— المورد: ' + esc(p.supplier) : ''} ${p.paid_from_drawer ? '— مدفوعة من الدرج' : ''}</div>
        <table class="t" style="margin:10px 0"><thead><tr><th>الصنف</th><th>الكمية</th><th>سعر الشراء</th><th>الإجمالي</th></tr></thead><tbody>${p.items.map((x) => `<tr><td>${esc(x.name)}</td><td>${qtyFmt(x.qty)}</td><td class="num">${money(x.cost)}</td><td class="num">${money(x.qty * x.cost)}</td></tr>`).join('')}</tbody></table>
        <div style="text-align:end"><b class="num" style="font-size:20px">${money(p.total)} ${esc(cur())}</b></div>${p.note ? `<p>ملاحظة: ${esc(p.note)}</p>` : ''}${p.void_reason ? `<p>سبب الإلغاء: ${esc(p.void_reason)}</p>` : ''}
        <div class="foot"><button class="pri" data-act="closeModal">إغلاق</button></div>`);
    },
    async voidPur(el) {
      const reason = prompt('سبب إلغاء فاتورة الشراء؟ (الكميات هتتخصم من المخزون)'); if (reason === null) return;
      await call('purchases:void', num(el), reason); toast('اتلغت فاتورة الشراء واتخصمت الكميات', 'ok'); viewPurchases();
    },
    async seedDemo() { const n = await call('products:seedDemo'); toast(`اتضاف ${n} صنف تجريبي`, 'ok'); },
    async backup() { const f = await call('db:backup'); if (f) toast('اتحفظت النسخة: ' + f, 'ok'); },
  };

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-act]');
    if (!el || !A[el.dataset.act]) return;
    Promise.resolve(A[el.dataset.act](el, e)).catch(() => {});
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (el.dataset?.bind) {
      const l = S.cart[el.dataset.i]; const v = parseFloat(el.value);
      if (!l || !Number.isFinite(v) || v < 0) return renderCart();
      if (el.dataset.bind === 'qty') {
        if (v === 0) S.cart.splice(el.dataset.i, 1);
        else if (S.settings.allow_negative_stock !== '1' && v > l.stock) { toast(`المتاح من "${l.name}" ${qtyFmt(l.stock)} فقط`, 'err'); }
        else l.qty = v;
      } else l.price = v;
      renderCart();
    }
    if (el.dataset?.pur) {
      const l = S.pur.lines[el.dataset.i]; const v = parseFloat(el.value);
      if (l && Number.isFinite(v) && v >= 0) l[el.dataset.pur] = v;
      updatePurTotals();
    }
  });

  document.addEventListener('input', (e) => {
    const el = e.target;
    if (el.id === 'q') { clearTimeout(tilesTimer); tilesTimer = setTimeout(() => loadTiles().catch(() => {}), 150); }
    else if (el.id === 'disc') { S.discount = parseFloat(el.value) || 0; renderCart(); }
    else if (el.id === 'table') S.table = el.value;
    else if (el.id === 'recv') updateChange();
    else if (el.id === 'cl-counted') updateCloseDiff();
    else if (el.id === 'pur-q') { clearTimeout(purTimer); purTimer = setTimeout(() => purSearch().catch(() => {}), 150); }
    else if (el.id === 'pf' || el.id === 'plow') loadProducts().catch(() => {});
    else if (el.id === 'sf' || el.id === 'slow') loadStock().catch(() => {});
  });
  document.addEventListener('change', async (e) => {
    const t = e.target;
    try {
      if (t.id === 'imp-file') { await importFile(t.files[0]); t.value = ''; }
      else if (t.id === 'imp-sheet') { const r = await call('import:parse', S.imp.name, S.imp.b64, Number(t.value)); S.imp = { name: S.imp.name, b64: S.imp.b64, ...r }; viewImport(); }
      else if (t.id === 'imp-hdr') { S.imp.headerRow = Math.max(0, Number(t.value) || 0) - 1; await impRebuild(); }
      else if (t.classList.contains('imp-col')) { S.imp.cols[Number(t.dataset.i)] = t.value; await impRebuild(); }
      else if (t.classList.contains('imp-in')) { S.imp.items[Number(t.dataset.i)][t.dataset.f] = t.value; await impRecheck(); }
    } catch { /* الخطأ اتعرض */ }
  });
  document.addEventListener('change', (e) => { if (e.target.id === 'dtype') { S.discType = e.target.value; renderCart(); } else if (e.target.id === 'plow') loadProducts().catch(() => {}); else if (e.target.id === 'slow') loadStock().catch(() => {}); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalOpen()) { A.closeModal(); return; }
    if (e.key === 'Enter') {
      if (e.target.id === 'q') { e.preventDefault(); posEnter().catch(() => {}); return; }
      if (e.target.id === 'pur-q') { e.preventDefault(); purEnter().catch(() => {}); return; }
      if (e.target.id === 'pq') { e.preventDefault(); priceSearch().catch(() => {}); return; }
      if (e.target.id === 'pin') { e.preventDefault(); doLogin(); return; }
      if (modalOpen() && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') {
        const b = $('.modal .foot .pri'); if (b) { e.preventDefault(); b.click(); }
      }
      return;
    }
    if (!S.user || modalOpen()) return;
    if (S.view === 'pos') {
      if (e.key === 'F2') { e.preventDefault(); $('#q')?.focus(); }
      else if (e.key === 'F4') { e.preventDefault(); holdOrder(false).catch(() => {}); }
      else if (e.key === 'F9') { e.preventDefault(); openPay(); }
    }
  });

  // ================= البداية =================
  (async () => {
    try {
      const me = await window.api.call('auth:me');
      if (me) { S.user = me; S.settings = await window.api.call('settings:get'); navigate('pos'); }
      else await showLogin();
    } catch (e) { toast(e.message, 'err'); }
  })();

  // للاختبارات فقط
  window.__S = S;
})();
