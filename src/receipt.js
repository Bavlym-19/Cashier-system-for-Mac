'use strict';
// يبني HTML للفاتورة بمقاس طابعة حرارية 80 مم
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const m = (n) => (Math.round((Number(n) || 0) * 100) / 100).toFixed(2);
const qtyFmt = (n) => String(Math.round(Number(n) * 1000) / 1000);
const METHODS = { cash: 'كاش', card: 'كارت', wallet: 'محفظة' };

function receiptHTML(inv, st) {
  const cur = esc(st.currency || '');
  const rows = inv.items
    .map((i) => `<tr><td class="n">${esc(i.name)}</td><td>${qtyFmt(i.qty)}</td><td>${m(i.price)}</td><td>${m(i.qty * i.price)}</td></tr>`)
    .join('');
  const line = (label, val, cls = '') => `<div class="r ${cls}"><span>${label}</span><span>${val}</span></div>`;
  const when = inv.paid_at || inv.created_at || '';
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
@page { size: 80mm auto; margin: 0 }
* { box-sizing: border-box }
body { width: 72mm; margin: 0 auto; padding: 3mm 0; font: 12px/1.45 Tahoma, "Segoe UI", Arial, sans-serif; color: #000 }
h1 { font-size: 17px; text-align: center; margin: 0 0 2px }
.c { text-align: center } .s { font-size: 11px }
hr { border: 0; border-top: 1px dashed #000; margin: 5px 0 }
table { width: 100%; border-collapse: collapse } th { font-size: 11px; border-bottom: 1px solid #000; text-align: right }
td { padding: 2px 0; vertical-align: top } td.n { width: 44% } th:not(:first-child), td:not(.n) { text-align: left }
.r { display: flex; justify-content: space-between } .t { font-size: 15px; font-weight: bold }
</style></head><body>
<h1>${esc(st.store_name)}</h1>
<div class="c s">${esc(st.store_address)}${st.store_phone ? '<br>' + esc(st.store_phone) : ''}</div>
<hr>
<div class="r s"><span>فاتورة رقم: ${esc(inv.number ?? '—')}</span><span>${esc(when)}</span></div>
<div class="r s"><span>الكاشير: ${esc(inv.user_name || '')}</span><span>${inv.table_label ? 'طاولة/طلب: ' + esc(inv.table_label) : ''}</span></div>
<hr>
<table><thead><tr><th>الصنف</th><th>الكمية</th><th>السعر</th><th>الإجمالي</th></tr></thead><tbody>${rows}</tbody></table>
<hr>
${line('المجموع', m(inv.subtotal))}
${inv.discount > 0 ? line('الخصم', '-' + m(inv.discount)) : ''}
${inv.tax > 0 ? line('الضريبة', m(inv.tax)) : ''}
${line('الإجمالي', m(inv.total) + ' ' + cur, 't')}
${inv.status === 'paid' ? line('طريقة الدفع', esc(METHODS[inv.method] || inv.method)) + (inv.method === 'cash' ? line('المدفوع', m(inv.amount_paid)) + line('الباقي', m(inv.change_due)) : '') : ''}
${inv.status === 'void' ? '<div class="c t">*** ملغية ***</div>' : ''}
<hr>
<div class="c s">${esc(st.receipt_footer)}</div>
</body></html>`;
}

// تقرير تقفيل الوردية (80 مم)
function shiftHTML(s, st) {
  const cur = esc(st.currency || '');
  const line = (label, val, cls = '') => `<div class="r ${cls}"><span>${label}</span><span>${val}</span></div>`;
  const d = Number(s.difference) || 0;
  const verdict = Math.abs(d) < 0.005 ? 'مظبوط' : d < 0 ? `عجز ${m(-d)}` : `زيادة ${m(d)}`;
  const moves = (s.moves || []).map((x) => line(esc(x.reason), (x.amount > 0 ? '+' : '') + m(x.amount))).join('');
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
@page { size: 80mm auto; margin: 0 }
* { box-sizing: border-box }
body { width: 72mm; margin: 0 auto; padding: 3mm 0; font: 12px/1.5 Tahoma, "Segoe UI", Arial, sans-serif; color: #000 }
h1 { font-size: 16px; text-align: center; margin: 0 0 2px } .c { text-align: center } .s { font-size: 11px }
hr { border: 0; border-top: 1px dashed #000; margin: 5px 0 }
.r { display: flex; justify-content: space-between } .t { font-size: 14px; font-weight: bold }
</style></head><body>
<h1>${esc(st.store_name)}</h1><div class="c">تقفيل الوردية #${esc(s.id)}</div><hr>
${line('فتحت', esc(s.opened_at) + ' — ' + esc(s.opened_by_name || ''), 's')}
${line('اتقفلت', esc(s.closed_at || '—') + ' — ' + esc(s.closed_by_name || ''), 's')}
<hr>
${line('رصيد الافتتاح', m(s.opening_cash))}
${line('مبيعات كاش', m(s.cash_sales))}
${s.cash_in > 0 ? line('إيداعات', m(s.cash_in)) : ''}
${s.cash_out > 0 ? line('سحوبات / مصروفات / مشتريات', '-' + m(s.cash_out)) : ''}
${s.refunds > 0 ? line('مرتجعات نقدية', '-' + m(s.refunds)) : ''}
${line('المتوقع في الدرج', m(s.expected_cash) + ' ' + cur, 't')}
${line('المعدود فعلياً', s.counted_cash == null ? '—' : m(s.counted_cash) + ' ' + cur, 't')}
${s.counted_cash == null ? '' : line('الفرق', verdict, 't')}
<hr>
${line('مبيعات كارت', m(s.card_sales))}
${line('مبيعات محفظة', m(s.wallet_sales))}
${line('عدد الفواتير', esc(s.invoices_count ?? 0))}
${s.voids_count ? line('فواتير ملغية', esc(s.voids_count)) : ''}
${moves ? '<hr><div class="s">حركات النقدية:</div>' + moves : ''}
${s.close_note ? '<hr><div class="s">ملاحظة: ' + esc(s.close_note) + '</div>' : ''}
</body></html>`;
}

module.exports = { receiptHTML, shiftHTML };
