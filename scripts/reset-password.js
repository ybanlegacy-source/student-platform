const { db, logAudit } = require('../db');
const { hashPassword, generateTempPassword } = require('../lib/password');
const { normalizeIdentifier } = require('../lib/auth');

const [identifier] = process.argv.slice(2);
const ident = normalizeIdentifier(identifier);
if (!ident) {
  console.error('Usage: node scripts/reset-password.js email-or-phone');
  process.exit(1);
}
const staff = db.prepare(`SELECT id, name, active FROM staff WHERE ${ident.type} = ?`).get(ident.value);
if (!staff) {
  console.error('No staff account with that email or phone.');
  process.exit(1);
}

const temp = generateTempPassword();
db.transaction(() => {
  db.prepare('UPDATE staff SET password_hash = ?, must_change_password = 1 WHERE id = ?')
    .run(hashPassword(temp), staff.id);
  db.prepare('DELETE FROM sessions WHERE staff_id = ?').run(staff.id);
})();
logAudit(staff.id, 'password_reset_cli', null, 'cli');

console.log('\nPassword reset for ' + staff.name + '.');
console.log('Temporary password: ' + temp);
if (!staff.active) console.log('Note: this account is deactivated and still cannot sign in.');
console.log('Shown once. They must change it at next login.\n');