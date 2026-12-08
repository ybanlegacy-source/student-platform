const { db, logAudit } = require('../db');
const { normalizeIdentifier } = require('../lib/auth');
const { createResetToken } = require('../lib/student-auth');

const [identifier, hoursArg] = process.argv.slice(2);
const ident = normalizeIdentifier(identifier);
if (!ident) {
  console.error('Usage: node scripts/reset-student-password.js email-or-phone [hours]');
  process.exit(1);
}
const st = db.prepare(`SELECT id, name, active FROM students WHERE ${ident.type} = ?`).get(ident.value);
if (!st) { console.error('No student with that email or phone.'); process.exit(1); }
if (!st.active) { console.error('That account is deactivated.'); process.exit(1); }

const hours = Math.min(Math.max(parseInt(hoursArg || '24', 10) || 24, 1), 72);
const token = createResetToken(st.id, hours * 60);
logAudit(null, 'student_reset_by_admin', `student ${st.id}`, 'cli');

const base = (process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
console.log(`\nReset link for ${st.name} (works once, for ${hours} hours):`);
console.log(`${base}/reset-password/${token}\n`);
console.log('Send it to them privately, for example on WhatsApp.\n');