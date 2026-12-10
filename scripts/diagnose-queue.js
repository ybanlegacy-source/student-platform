const { db } = require('../db');
const { normalizeIdentifier } = require('../lib/auth');
const { canCheckQuestion } = require('../lib/permissions');
const { queueFor } = require('../lib/question-queue');

const ident = normalizeIdentifier(process.argv[2]);
if (!ident) {
  console.error('Usage: node scripts/diagnose-queue.js checker-email-or-phone');
  process.exit(1);
}
const st = db.prepare(`SELECT id, name, role, active FROM staff WHERE ${ident.type} = ?`).get(ident.value);
if (!st) { console.error('No staff account with that email or phone.'); process.exit(1); }

console.log(`\nAccount: ${st.name} (id ${st.id}), role ${st.role}, ${st.active ? 'active' : 'DEACTIVATED'}`);

const depts = db.prepare(
  `SELECT d.id, d.name, f.name AS faculty FROM staff_departments sd
   JOIN departments d ON d.id = sd.department_id
   JOIN faculties f ON f.id = d.faculty_id WHERE sd.staff_id = ?`).all(st.id);
console.log('\nAssigned departments:');
if (depts.length === 0) console.log('  none');
depts.forEach((d) => console.log(`  dept ${d.id}: ${d.faculty} / ${d.name}`));

const qs = db.prepare(
  `SELECT q.id, q.status, q.archived, q.paper_id, p.archived AS p_arch,
          c.code, d.id AS dept_id, d.name AS dept
   FROM questions q
   JOIN papers p ON p.id = q.paper_id
   JOIN courses c ON c.id = p.course_id
   JOIN departments d ON d.id = c.department_id
   ORDER BY q.id`).all();
console.log(`\nAll questions in the database (${qs.length}):`);
if (qs.length === 0) console.log('  none: no question has been saved yet');
qs.forEach((q) => {
  const g = st.role === 'checker' ? canCheckQuestion(st, q.id) : { ok: false, reason: 'not a checker' };
  console.log(`  question ${q.id}: paper ${q.paper_id} ${q.code}, department ${q.dept_id} (${q.dept}), status ${q.status}${q.archived ? ', ARCHIVED' : ''}${q.p_arch ? ', PAPER ARCHIVED' : ''}`);
  console.log(`     can this account check it? ${g.ok ? 'YES' : 'NO: ' + g.reason}`);
});

const queue = queueFor(st);
console.log(`\nQueue for this account: ${queue.items.length} waiting, ${queue.hidden} hidden${queue.noDepartments ? ', NO DEPARTMENTS' : ''}\n`);