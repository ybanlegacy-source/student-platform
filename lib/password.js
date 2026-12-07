const crypto = require('crypto');
const { PASSWORD_MIN } = require('../config');

const SCRYPT = { N: 16384, r: 8, p: 1 };

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, SCRYPT);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const [scheme, saltHex, hashHex] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length, SCRYPT);
    return crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    return false;
  }
}

const COMMON = new Set([
  '1234567', '12345678', '123456789', '1234567890', 'password', 'password1',
  'password123', 'qwerty123', 'qwertyu', 'qwerty1', 'abc1234', 'abcd1234',
  'iloveyou', 'admin123', 'admin1234', 'welcome1', '0000000', '1111111', 'letmein1'
]);

// Returns an error message, or null if the password is acceptable
function validatePassword(pw, personal = []) {
  if (typeof pw !== 'string' || pw.length < PASSWORD_MIN) {
    return `Password must be at least ${PASSWORD_MIN} characters.`;
  }
  if (pw.length > 200) return 'Password is too long.';
  const lower = pw.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(pw)) {
    return 'That password is too easy to guess. Choose another.';
  }
  for (const p of personal) {
    if (p && lower === String(p).toLowerCase()) {
      return 'Password must not be your name, email or phone number.';
    }
  }
  return null;
}

function generateTempPassword() {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < 12; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

module.exports = { hashPassword, verifyPassword, validatePassword, generateTempPassword };