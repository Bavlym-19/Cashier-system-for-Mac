'use strict';
// استيراد ذكي من Excel/CSV: بيتعرف على الأعمدة (عربي/إنجليزي) من العناوين أو من محتوى الأعمدة،
// وبيطابق الأصناف الموجودة، وبيطلّع المشاكل عشان تتصلح قبل الحفظ. كله قواعد محلية (بدون إنترنت).
const { readXlsx } = require('./xlsx');
const { round2, internalBarcode } = require('./calc');

const AR = '٠١٢٣٤٥٦٧٨٩'; const FA = '۰۱۲۳۴۵۶۷۸۹';
const digits = (s) => String(s ?? '').replace(/[٠-٩]/g, (d) => AR.indexOf(d)).replace(/[۰-۹]/g, (d) => FA.indexOf(d));
const norm = (s) => digits(s).replace(/[ً-ْـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim().toLowerCase();

function toNumber(v) {
  if (typeof v === 'number') return v;
  let s = digits(v).replace(/٫/g, '.').replace(/٬/g, '').replace(/[^\d.,\-]/g, '');
  if (!s || !/\d/.test(s)) return NaN;
  if (s.includes(',') && s.includes('.')) s = s.replace(/,/g, '');
  else if (s.includes(',')) s = /,\d{1,2}$/.test(s) ? s.replace(',', '.') : s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

const FIELDS = [
  ['cost', ['شراء', 'تكلف', 'cost', 'buy', 'purchase', 'wholesale', 'جمله', 'مورد']],
  ['price', ['بيع', 'sell', 'retail', 'مستهلك', 'سعر', 'price']],
  ['qty', ['كميه', 'عدد', 'qty', 'quantity', 'pcs', 'قطع', 'رصيد']],
  ['barcode', ['باركود', 'barcode', 'كود', 'code', 'ean', 'sku', 'upc']],
  ['weight', ['وزن', 'weight', 'حجم', 'size', 'عبوه']],
  ['unit', ['وحده', 'unit']],
  ['category', ['قسم', 'تصنيف', 'فئه', 'category', 'group', 'نوع']],
  ['name', ['اسم', 'صنف', 'منتج', 'name', 'item', 'product', 'بيان', 'وصف', 'description', 'ماده']],
];
const LABELS = { barcode: 'الباركود', name: 'الاسم', qty: 'الكمية', cost: 'سعر الشراء', price: 'سعر البيع', category: 'التصنيف', unit: 'الوحدة', weight: 'الوزن/الحجم' };
function fieldOfHeader(h) {
  const t = norm(h); if (!t) return '';
  if (/سعر|price/.test(t) && !/شراء|تكلف|cost|buy|purchase|جمله|wholesale|مورد/.test(t)) return 'price';
  for (const [f, keys] of FIELDS) if (keys.some((k) => t.includes(k))) return f;
  return '';
}

function parseFile(name, buf) {
  if (/\.(xlsx|xlsm)$/i.test(name)) return readXlsx(buf);
  if (/\.xls$/i.test(name)) throw new Error('الملف بصيغة Excel القديمة (xls). احفظه بصيغة xlsx أو CSV وجرّب تاني');
  const { parseCSV } = require('./db');
  return [{ name: 'CSV', rows: parseCSV(buf.toString('utf8')) }];
}

// بيحدد صف العناوين والأعمدة. cols[i] = اسم الحقل لعمود i
function detectLayout(rows) {
  const width = Math.max(0, ...rows.slice(0, 200).map((r) => r.length));
  let best = { score: 0, row: -1, cols: [] };
  for (let r = 0; r < Math.min(rows.length, 15); r++) {
    const cols = new Array(width).fill(''); const used = new Set(); let score = 0;
    (rows[r] || []).forEach((h, i) => { const f = fieldOfHeader(h); if (f && !used.has(f)) { cols[i] = f; used.add(f); score++; } });
    if (score > best.score && (used.has('name') || used.has('barcode'))) best = { score, row: r, cols };
  }
  if (best.score >= 2) return { headerRow: best.row, cols: best.cols, guessed: false };
  // مفيش عناوين واضحة: نخمّن من محتوى الأعمدة
  const sample = rows.slice(0, 200); const cols = new Array(width).fill('');
  const stat = Array.from({ length: width }, (_, i) => {
    const v = sample.map((r) => String(r[i] ?? '').trim()).filter(Boolean);
    return { i, n: v.length, bc: v.filter((x) => /^\d{8,14}$/.test(digits(x))).length, num: v.filter((x) => !Number.isNaN(toNumber(x)) && /^[\d.,\s٠-٩٫٬-]+$/.test(x)).length, len: v.reduce((a, x) => a + x.length, 0) / (v.length || 1), txt: v.filter((x) => /[^\d.,\s٠-٩٫٬-]/.test(x)).length };
  });
  const bc = stat.find((s) => s.n && s.bc / s.n > 0.6); if (bc) cols[bc.i] = 'barcode';
  const nm = stat.filter((s) => !cols[s.i] && s.n && s.txt / s.n > 0.6).sort((a, b) => b.len - a.len)[0]; if (nm) cols[nm.i] = 'name';
  const nums = stat.filter((s) => !cols[s.i] && s.n && s.num / s.n > 0.6);
  ['qty', 'cost', 'price'].forEach((f, k) => { if (nums[k]) cols[nums[k].i] = f; });
  return { headerRow: -1, cols, guessed: true };
}

const WEIGHT_RE = /(\d+(?:[.,]\d+)?)\s*(كجم|كيلو|كغ|جم|جرام|غرام|لتر|مل|ml|kg|gm|g|l)(?![a-zء-ي])/i;

function buildItems(rows, headerRow, cols) {
  const items = [];
  rows.forEach((r, idx) => {
    if (idx <= headerRow) return;
    if (!r.some((x) => String(x ?? '').trim() !== '')) return;
    const o = { row: idx + 1 };
    cols.forEach((f, i) => { if (f && o[f] === undefined) o[f] = String(r[i] ?? '').trim(); });
    const first = norm(o.name || r.find((x) => String(x ?? '').trim()) || '');
    if (/^(اجمالي|الاجمالي|المجموع|مجموع|total|sum|grand)/.test(first)) return;
    for (const f of ['barcode', 'name', 'category', 'unit', 'weight']) o[f] = o[f] ?? '';
    for (const f of ['qty', 'cost', 'price']) { const raw = o[f] ?? ''; const n = toNumber(raw); o[f] = raw === '' ? '' : (Number.isNaN(n) ? raw : n); }
    o.barcode = digits(o.barcode).replace(/\.0+$/, '').replace(/\s/g, '');
    if (!o.weight) { const m = WEIGHT_RE.exec(digits(o.name)); if (m) o.weight = `${m[1]} ${m[2]}`; }
    items.push(o);
  });
  return items;
}

const isNum = (v) => v !== '' && v != null && !Number.isNaN(toNumber(v));

// يتحقق من كل صف ويطابقه مع الأصناف الموجودة
function checkItems(db, items) {
  const all = db.listProducts({ limit: 5000 });
  const byName = new Map(); for (const p of all) { const k = norm(p.name); if (!byName.has(k)) byName.set(k, p); }
  const seen = new Map();
  return items.map((it) => {
    const issues = []; const err = (m) => issues.push({ level: 'error', msg: m }); const warn = (m) => issues.push({ level: 'warn', msg: m });
    const out = { ...it };
    let match = null;
    if (it.barcode) match = db.getByBarcode(it.barcode) || null;
    if (!match && it.name) match = byName.get(norm(it.name)) || null;
    out.match = match ? { id: match.id, name: match.name, barcode: match.barcode, stock: match.stock, price: match.price, cost: match.cost } : null;
    if (/e\+?\d+/i.test(it.barcode)) err('الباركود متحوّل لرقم علمي في Excel — خليه عمود نص');
    if (!it.name && !match) err('اسم الصنف ناقص');
    if (!isNum(it.qty)) err('الكمية مطلوبة وغير صحيحة'); else if (!(toNumber(it.qty) > 0)) err('الكمية لازم تكون أكبر من صفر');
    if (it.cost !== '' && (!isNum(it.cost) || toNumber(it.cost) < 0)) err('سعر الشراء غير صحيح');
    if (it.price !== '' && (!isNum(it.price) || toNumber(it.price) < 0)) err('سعر البيع غير صحيح');
    if (!match) {
      if (!isNum(it.price)) err('سعر البيع مطلوب للصنف الجديد');
      if (it.cost === '') warn('سعر الشراء ناقص (هيتسجل صفر)');
      if (!it.barcode) warn('من غير باركود — الكاشير مش هيقدر يمسحه');
    } else if (it.barcode && match.barcode === it.barcode && it.name && norm(it.name) !== norm(match.name)) {
      warn(`الاسم في الملف مختلف عن المسجّل: ${match.name}`);
    }
    if (isNum(it.price) && isNum(it.cost) && toNumber(it.price) < toNumber(it.cost)) warn('سعر البيع أقل من سعر الشراء');
    if (match && isNum(it.price) && toNumber(it.price) !== match.price) warn(`سعر البيع في الملف ${toNumber(it.price)} غير المسجّل ${match.price}`);
    const key = it.barcode || norm(it.name);
    if (key) { if (seen.has(key)) warn(`مكرر في الملف (صف ${seen.get(key)})`); else seen.set(key, it.row); }
    out.issues = issues;
    return out;
  });
}

function analyze(db, rows, headerRow, cols) { return checkItems(db, buildItems(rows, headerRow, cols)); }

// حفظ: ينشئ الأصناف الجديدة وبعدين فاتورة شراء بالكميات (بتتضاف على المخزون)
function saveImport(db, d, user) {
  const items = checkItems(db, d.items || []);
  if (!items.length) throw new Error('مفيش أصناف للحفظ');
  const bad = items.filter((i) => i.issues.some((x) => x.level === 'error'));
  if (bad.length) throw new Error(`فيه ${bad.length} صف فيه أخطاء لازم تتصلح أو تتحذف (أول صف: ${bad[0].row} — ${bad[0].issues.find((x) => x.level === 'error').msg})`);
  return db.tx(() => {
    const ids = new Map(); let created = 0; let updatedPrice = 0;
    const lines = items.map((it) => {
      let id = it.match?.id;
      const key = it.match ? `id:${id}` : (it.barcode || norm(it.name));
      if (!id && ids.has(key)) id = ids.get(key);
      if (!id) {
        let barcode = it.barcode || null;
        if (!barcode && d.gen_barcodes) barcode = internalBarcode();
        id = db.saveProduct({ barcode, name: it.name, price: toNumber(it.price), cost: isNum(it.cost) ? toNumber(it.cost) : 0, min_stock: 0, category: it.category || '', unit: it.unit || '', details: it.weight ? `الوزن/الحجم: ${it.weight}` : '', stock: 0 }, user);
        created++;
      } else if (it.match && d.update_price && isNum(it.price) && toNumber(it.price) !== it.match.price && !ids.has(key)) {
        const cur = db.get('SELECT * FROM products WHERE id = ?', id);
        db.saveProduct({ ...cur, price: toNumber(it.price), sale_price: cur.sale_price != null && cur.sale_price < toNumber(it.price) ? cur.sale_price : '' }, user);
        updatedPrice++;
      }
      ids.set(key, id);
      return { product_id: id, qty: toNumber(it.qty), cost: isNum(it.cost) ? toNumber(it.cost) : undefined };
    });
    const pid = db.savePurchase({ supplier: d.supplier || '', note: d.note || 'استيراد من ملف', update_cost: d.update_cost !== false, items: lines }, user);
    return { purchase: pid?.number ?? null, created, updated_price: updatedPrice, lines: lines.length, total_qty: round2(lines.reduce((a, l) => a + l.qty, 0)) };
  });
}

module.exports = { parseFile, detectLayout, buildItems, checkItems, analyze, saveImport, toNumber, norm, LABELS };
