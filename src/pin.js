'use strict';
// تشفير الرقم السري (مشترك بين التطبيق والسيرفر عشان الأرقام السرية تشتغل على الاتنين)
const crypto = require('node:crypto');

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(pin), salt, 32).toString('hex') };
}
function verifyPin(pin, salt, hash) {
  const a = crypto.scryptSync(String(pin), salt, 32);
  const b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
module.exports = { hashPin, verifyPin };
