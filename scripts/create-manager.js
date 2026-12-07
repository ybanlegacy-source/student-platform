const { db, logAudit } = require('../db');
const { hashPassword, generateTempPassword } = require('../lib/password');
const { normalizeIdentifier } = require('../lib/auth');

const [name, identifier] = process.argv.slice(2);
if (!name || !identifier) {
  console.error('Usage: node scripts/create-manager.js "Full Name" email-or-phone');
  process.exit(1);
}
const ident = normalizeIdentifier(identifier);
if (!ident) {
  console.error('Not a valid email or Cameroon phone number (+237 then 9 digits starting with 6).');
  process.exit(1);
}
const existing = db.prepare("SELECT COUNT(*) AS c FROM staff WHERE role = 'manager'").get().c;
if (existing > 0) {
  console.error('A Manager already exists. Create further accounts from the Manager screen, or use scripts/reset-password.js.');
  process.exit(1);
}

const temp = generateTempPassword();
const info = db.prepare(
  `INSERT INTO staff (name, email, phone, password_hash, role, must_change_password)
   VALUES (?, ?, ?, ?, 'manager', 1)`
).run(
  name.trim(),
  ident.type === 'email' ? ident.value : null,
  ident.type === 'phone' ? ident.value : null,
  hashPassword(temp)
);
logAudit(Number(info.lastInsertRowid), 'staff_created', 'first manager via script', 'cli');

console.log('\nManager created.');
console.log('Sign in with: ' + ident.value);
console.log('Temporary password: ' + temp);
console.log('Shown once. You must change it at first login.\n');