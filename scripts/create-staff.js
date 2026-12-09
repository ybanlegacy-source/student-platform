const { db, logAudit } = require('../db');
const { hashPassword, generateTempPassword } = require('../lib/password');
const { normalizeIdentifier } = require('../lib/auth');

const [name, identifier, role] = process.argv.slice(2);
if (!name || !identifier || !['uploader', 'reviewer', 'manager', 'checker'].includes(role)) {
  console.error('Usage: node scripts/create-staff.js "Full Name" email-or-phone uploader|reviewer|manager|checker');
  process.exit(1);
}
const ident = normalizeIdentifier(identifier);
if (!ident) {
  console.error('Not a valid email or Cameroon phone number (+237 then 9 digits starting with 6).');
  process.exit(1);
}

const temp = generateTempPassword();
try {
  const info = db.prepare(
    `INSERT INTO staff (name, email, phone, password_hash, role, must_change_password)
     VALUES (?, ?, ?, ?, ?, 1)`
  ).run(
    name.trim(),
    ident.type === 'email' ? ident.value : null,
    ident.type === 'phone' ? ident.value : null,
    hashPassword(temp),
    role
  );
  logAudit(Number(info.lastInsertRowid), 'staff_created', `${role} via script`, 'cli');
} catch (e) {
  if (String(e.message).includes('UNIQUE')) {
    console.error('An account with that email or phone already exists.');
    process.exit(1);
  }
  throw e;
}

console.log(`\n${role} created: ${name}`);
console.log('Sign in with: ' + ident.value);
console.log('Temporary password: ' + temp);
console.log('Shown once. They must change it at first login.\n');