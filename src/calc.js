'use strict';
// حسابات مشتركة بين الواجهة وقاعدة البيانات (مصدر واحد للحقيقة)
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Calc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const round2 = (n) => Math.round(((Number(n) || 0) + Number.EPSILON) * 100) / 100;

  // lines: [{qty, price}]
  // opts: {discount, discountType: 'amount'|'pct', taxRate, pricesIncludeTax}
  function calcTotals(lines, opts = {}) {
    const taxRate = Number(opts.taxRate) || 0;
    const subtotal = round2(lines.reduce((s, l) => s + Number(l.qty) * Number(l.price), 0));
    const d = Math.max(Number(opts.discount) || 0, 0);
    let discount = opts.discountType === 'pct' ? round2((subtotal * Math.min(d, 100)) / 100) : round2(d);
    discount = Math.min(discount, subtotal);
    const net = round2(subtotal - discount);
    let tax = 0;
    let total = net;
    if (taxRate > 0) {
      if (opts.pricesIncludeTax !== false) {
        tax = round2((net * taxRate) / (100 + taxRate));
      } else {
        tax = round2((net * taxRate) / 100);
        total = round2(net + tax);
      }
    }
    return { subtotal, discount, tax, total };
  }

  // يحسب رقم التحقق (EAN-13) لـ 12 رقم
  function ean13(base12) {
    const s = String(base12).replace(/\D/g, '').padStart(12, '0').slice(0, 12);
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(s[i]) * (i % 2 ? 3 : 1);
    return s + String((10 - (sum % 10)) % 10);
  }

  // باركود داخلي للمحل (يبدأ بـ 2 وهو نطاق الاستخدام الداخلي)
  function internalBarcode(rand = Math.random) {
    let s = '2';
    for (let i = 0; i < 11; i++) s += Math.floor(rand() * 10);
    return ean13(s);
  }

  // العروض: سعر العرض بيشتغل لو اليوم جوه الفترة (أو الفترة فاضية = مفتوح)
  // sale_days: أيام الأسبوع المسموحة "0..6" (0 = الأحد)، فاضي = كل الأيام
  function saleActive(p, today) {
    if (!p || p.sale_price == null || p.sale_price === '') return false;
    if (p.sale_from && today < p.sale_from) return false;
    if (p.sale_to && today > p.sale_to) return false;
    const days = String(p.sale_days || '').split(',').filter((x) => x !== '');
    if (days.length) {
      const dow = new Date(today + 'T12:00:00').getDay();
      if (!days.includes(String(dow))) return false;
    }
    return true;
  }
  function effPrice(p, today) { return saleActive(p, today) ? Number(p.sale_price) : Number(p.price); }

  return { round2, calcTotals, ean13, internalBarcode, saleActive, effPrice };
});
