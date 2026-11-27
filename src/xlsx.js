'use strict';
// قارئ ملفات Excel (.xlsx) بدون أي مكتبات خارجية: بيفك الـ zip وبيقرا أول الصفحات كجداول نصوص.
const zlib = require('node:zlib');

function unzip(buf) {
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('الملف مش Excel (xlsx) صحيح');
  const n = buf.readUInt16LE(e + 10); let p = buf.readUInt32LE(e + 16);
  const files = new Map();
  for (let k = 0; k < n; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10); const csize = buf.readUInt32LE(p + 20);
    const nl = buf.readUInt16LE(p + 28); const xl = buf.readUInt16LE(p + 30); const cl = buf.readUInt16LE(p + 32); const off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nl);
    const lnl = buf.readUInt16LE(off + 26); const lxl = buf.readUInt16LE(off + 28); const start = off + 30 + lnl + lxl;
    files.set(name, () => {
      const raw = buf.subarray(start, start + csize);
      return method === 0 ? raw : zlib.inflateRawSync(raw);
    });
    p += 46 + nl + xl + cl;
  }
  return files;
}

const ent = (s) => String(s).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, g) => {
  if (g[0] === '#') return String.fromCodePoint(g[1].toLowerCase() === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10));
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[g.toLowerCase()];
});
const textOf = (xml) => { let o = ''; xml = xml.replace(/<rPh[\s\S]*?<\/rPh>/g, ''); for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) o += m[1]; return ent(o); };
const colIdx = (ref) => { let n = 0; for (const ch of ref.replace(/[^A-Z]/gi, '').toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };

// يرجّع [{ name, rows: [[...]] }]
function readXlsx(buf, { maxRows = 5000 } = {}) {
  if (buf.length > 4 && buf.readUInt32BE(0) === 0xd0cf11e0) throw new Error('الملف بصيغة Excel القديمة (xls). افتحه واحفظه بصيغة xlsx أو CSV وجرّب تاني');
  const files = unzip(buf);
  const get = (n) => { const f = files.get(n); return f ? f().toString('utf8') : null; };
  const wb = get('xl/workbook.xml'); if (!wb) throw new Error('الملف مش Excel (xlsx) صحيح');
  const rels = get('xl/_rels/workbook.xml.rels') || '';
  const target = new Map();
  for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]*)"/.exec(m[0])?.[1]; const t = /\bTarget="([^"]*)"/.exec(m[0])?.[1];
    if (id && t) target.set(id, t.startsWith('/') ? t.slice(1) : 'xl/' + t);
  }
  const ss = [];
  const sx = get('xl/sharedStrings.xml');
  if (sx) for (const m of sx.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>|<si\b[^>]*\/>/g)) ss.push(m[1] ? textOf(m[1]) : '');
  const out = [];
  for (const m of wb.matchAll(/<sheet\b[^>]*>/g)) {
    const name = ent(/\bname="([^"]*)"/.exec(m[0])?.[1] || 'Sheet');
    const rid = /\br:id="([^"]*)"/.exec(m[0])?.[1];
    const xml = get(target.get(rid) || '');
    if (!xml) continue;
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      if (rows.length >= maxRows) break;
      const row = [];
      for (const cm of (rm[1] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const at = cm[1]; const body = cm[2] || '';
        const ref = /\br="([A-Z]+\d+)"/.exec(at)?.[1]; if (!ref) continue;
        const t = /\bt="([^"]*)"/.exec(at)?.[1] || 'n';
        let v = '';
        if (t === 'inlineStr') v = textOf(body);
        else {
          const raw = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
          if (raw != null) v = t === 's' ? (ss[Number(raw)] ?? '') : t === 'b' ? (raw === '1' ? 'TRUE' : 'FALSE') : t === 'e' ? '' : ent(raw);
        }
        row[colIdx(ref)] = v;
      }
      for (let i = 0; i < row.length; i++) if (row[i] === undefined) row[i] = '';
      if (row.some((x) => String(x).trim() !== '')) rows.push(row);
    }
    out.push({ name, rows });
  }
  if (!out.length) throw new Error('مفيش صفحات في الملف');
  return out;
}
module.exports = { readXlsx };
