const { db, logAudit } = require('../db');
const { normalizeIdentifier } = require('../lib/auth');

const [cmd, arg] = process.argv.slice(2);

function lookup(input) {
  const s = String(input || '').trim();
  let m;
  if ((m = s.match(/^S-?0*(\d+)$/i))) return db.prepare('SELECT * FROM students WHERE id = ?').get(Number(m[1]));
  if (/^\d{1,8}$/.test(s)) return db.prepare('SELECT * FROM students WHERE id = ?').get(Number(s));
  const ident = normalizeIdentifier(s);
  if (!ident) return null;
  return db.prepare(`SELECT * FROM students WHERE ${ident.type} = ?`).get(ident.value);
}

if (!['find', 'deactivate', 'activate'].includes(cmd) || !arg) {
  console.error('Usage:\n  node scripts/student.js find S-000123|email|phone\n  node scripts/student.js deactivate S-000123\n  node scripts/student.js activate S-000123');
  process.exit(1);
}

const st = lookup(arg);
if (!st) { console.error('No student found.'); process.exit(1); }
const label = 'S-' + String(st.id).padStart(6, '0');

if (cmd === 'find') {
  console.log(`\n${label}  ${st.name}`);
  console.log(`Email: ${st.email || '-'}   Phone: ${st.phone || '-'}`);
  console.log(`Status: ${st.active ? 'active' : 'DEACTIVATED'}   Joined: ${st.created_at} UTC`);

  const buys = db.prepare(
    `SELECT pu.paper_id, c.code, p.type, p.year, pu.price, pu.order_id, pu.created_at
     FROM purchases pu JOIN papers p ON p.id = pu.paper_id JOIN courses c ON c.id = p.course_id
     WHERE pu.student_id = ? ORDER BY pu.id DESC`).all(st.id);
  console.log(`\nPurchases (${buys.length}):`);
  buys.forEach((b) => console.log(`  paper ${b.paper_id}  ${b.code} ${b.type} ${b.year}/${b.year + 1}  ${b.price} CFA  order ${b.order_id}  ${b.created_at}`));

  const dls = db.prepare(
    `SELECT detail, ip, created_at FROM audit_log
     WHERE action = 'student_download' AND detail LIKE ? ORDER BY id DESC LIMIT 15`).all(`student ${st.id} paper %`);
  console.log(`\nRecent downloads (${dls.length}):`);
  dls.forEach((d) => console.log(`  ${d.created_at}  ${d.detail}  ip ${d.ip}`));

  const logins = db.prepare(
    `SELECT ip, created_at FROM audit_log
     WHERE action = 'student_login_ok' AND detail = ? ORDER BY id DESC LIMIT 5`).all(`student ${st.id}`);
  console.log(`\nRecent logins (${logins.length}):`);
  logins.forEach((l) => console.log(`  ${l.created_at}  ip ${l.ip}`));
  console.log('');
} else {
  const on = cmd === 'activate' ? 1 : 0;
  db.transaction(() => {
    db.prepare('UPDATE students SET active = ? WHERE id = ?').run(on, st.id);
    if (!on) db.prepare('DELETE FROM student_sessions WHERE student_id = ?').run(st.id);
  })();
  logAudit(null, on ? 'student_activated_cli' : 'student_deactivated_cli', `student ${st.id}`, 'cli');
  console.log(`${label} ${st.name} is now ${on ? 'active' : 'deactivated and signed out'}.`);
}