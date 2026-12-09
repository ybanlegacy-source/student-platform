const express = require('express');
const { db, logAudit } = require('../db');
const { hashPassword, generateTempPassword } = require('../lib/password');
const { normalizeIdentifier, csrfCheck } = require('../lib/auth');

const router = express.Router();
router.use((req, res, next) => (req.method === 'POST' ? csrfCheck(req, res, next) : next()));

const ROLES = ['uploader', 'reviewer', 'checker', 'manager'];
const toId = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim();
const getMember = (id) => (id ? db.prepare('SELECT * FROM staff WHERE id = ?').get(id) : null);
const loginOf = (m) => m.email || m.phone;

function showTeam(req, res, o = {}) {
  const members = db.prepare(
    `SELECT s.id, s.name, s.email, s.phone, s.role, s.active, s.must_change_password,
       (SELECT MAX(a.created_at) FROM audit_log a WHERE a.staff_id = s.id AND a.action = 'login_ok') AS last_login
     FROM staff s ORDER BY s.active DESC, s.role, s.name COLLATE NOCASE`
  ).all();

  const deptRows = db.prepare(
    `SELECT d.id, d.name, f.name AS faculty_name
     FROM departments d JOIN faculties f ON f.id = d.faculty_id
     WHERE d.archived = 0 AND f.archived = 0
     ORDER BY f.name COLLATE NOCASE, d.name COLLATE NOCASE`
  ).all();
  const assigned = {};
  db.prepare('SELECT staff_id, department_id FROM staff_departments').all()
    .forEach((r) => { (assigned[r.staff_id] = assigned[r.staff_id] || []).push(r.department_id); });

  res.status(o.status || 200).render('admin/team', {
    members, roles: ROLES, deptRows, assigned,
    form: o.form || {}, error: o.error || null, saved: o.saved || null
  });
}

function credentials(res, title, member, temp) {
  res.render('admin/team-credentials', { title, who: member.name, login: loginOf(member), temp });
}

router.get('/', (req, res) => {
  const saved = {
    role: 'Role updated.', deactivated: 'Account deactivated.',
    reactivated: 'Account reactivated.', departments: 'Departments saved.'
  }[req.query.saved] || null;
  showTeam(req, res, { saved });
});

router.post('/add', (req, res) => {
  const name = cleanName(req.body.name);
  const role = String(req.body.role || '');
  const rawId = String(req.body.identifier || '').slice(0, 200);
  const form = { name, identifier: rawId, role };
  const fail = (m) => showTeam(req, res, { error: m, status: 400, form });

  if (name.length < 2 || name.length > 100) return fail('Enter the full name (2 to 100 characters).');
  const ident = normalizeIdentifier(rawId);
  if (!ident) return fail('Enter a valid email, or a Cameroon phone number (+237 then 9 digits starting with 6).');
  if (!ROLES.includes(role)) return fail('Choose a role.');

  const temp = generateTempPassword();
  let id;
  try {
    id = Number(db.prepare(
      `INSERT INTO staff (name, email, phone, password_hash, role, must_change_password, created_by)
       VALUES (?, ?, ?, ?, ?, 1, ?)`
    ).run(
      name,
      ident.type === 'email' ? ident.value : null,
      ident.type === 'phone' ? ident.value : null,
      hashPassword(temp), role, req.staff.id
    ).lastInsertRowid);
  } catch (e) {
    if (String(e.message).includes('UNIQUE')) return fail('An account with that email or phone already exists.');
    throw e;
  }
  logAudit(req.staff.id, 'staff_created', `${name} (${role}) id ${id}`, req.ip);
  credentials(res, 'Account created', { name, email: ident.type === 'email' ? ident.value : null, phone: ident.type === 'phone' ? ident.value : null }, temp);
});

router.post('/:id/role', (req, res) => {
  const m = getMember(toId(req.params.id));
  if (!m) return showTeam(req, res, { error: 'That account no longer exists.', status: 404 });
  if (m.id === req.staff.id) return showTeam(req, res, { error: 'You cannot change your own role.', status: 400 });
  const role = String(req.body.role || '');
  if (!ROLES.includes(role)) return showTeam(req, res, { error: 'Choose a valid role.', status: 400 });
  if (role === m.role) return res.redirect('/admin/team');

  db.transaction(() => {
    if (m.role === 'checker') db.prepare('DELETE FROM staff_departments WHERE staff_id = ?').run(m.id);
    db.prepare('UPDATE staff SET role = ? WHERE id = ?').run(role, m.id);
  })();
  logAudit(req.staff.id, 'staff_role_changed', `${m.name}: ${m.role} -> ${role}`, req.ip);
  res.redirect('/admin/team?saved=role');
});

router.post('/:id/departments', (req, res) => {
  const m = getMember(toId(req.params.id));
  if (!m) return showTeam(req, res, { error: 'That account no longer exists.', status: 404 });
  if (m.role !== 'checker') return showTeam(req, res, { error: 'Only checkers have departments.', status: 400 });

  let ids = req.body.department_ids;
  ids = Array.isArray(ids) ? ids : (ids ? [ids] : []);
  ids = [...new Set(ids.map(toId).filter(Boolean))];
  const valid = ids.length
    ? db.prepare(`SELECT id FROM departments WHERE archived = 0 AND id IN (${ids.map(() => '?').join(',')})`)
        .all(...ids).map((r) => r.id)
    : [];

  db.transaction(() => {
    db.prepare('DELETE FROM staff_departments WHERE staff_id = ?').run(m.id);
    const add = db.prepare('INSERT INTO staff_departments (staff_id, department_id) VALUES (?, ?)');
    valid.forEach((d) => add.run(m.id, d));
  })();
  logAudit(req.staff.id, 'staff_departments_set', `${m.name}: ${valid.length} department(s)`, req.ip);
  res.redirect('/admin/team?saved=departments');
});

router.post('/:id/deactivate', (req, res) => {
  const m = getMember(toId(req.params.id));
  if (!m) return showTeam(req, res, { error: 'That account no longer exists.', status: 404 });
  if (m.id === req.staff.id) return showTeam(req, res, { error: 'You cannot deactivate your own account.', status: 400 });

  db.transaction(() => {
    db.prepare('UPDATE staff SET active = 0 WHERE id = ?').run(m.id);
    db.prepare('DELETE FROM sessions WHERE staff_id = ?').run(m.id);
  })();
  logAudit(req.staff.id, 'staff_deactivated', m.name, req.ip);
  res.redirect('/admin/team?saved=deactivated');
});

router.post('/:id/reactivate', (req, res) => {
  const m = getMember(toId(req.params.id));
  if (!m) return showTeam(req, res, { error: 'That account no longer exists.', status: 404 });
  db.prepare('UPDATE staff SET active = 1 WHERE id = ?').run(m.id);
  logAudit(req.staff.id, 'staff_reactivated', m.name, req.ip);
  res.redirect('/admin/team?saved=reactivated');
});

router.post('/:id/reset', (req, res) => {
  const m = getMember(toId(req.params.id));
  if (!m) return showTeam(req, res, { error: 'That account no longer exists.', status: 404 });
  if (m.id === req.staff.id) {
    return showTeam(req, res, { error: 'Use "Change password" in the top menu for your own account.', status: 400 });
  }
  if (!m.active) return showTeam(req, res, { error: 'Reactivate this account before resetting its password.', status: 400 });

  const temp = generateTempPassword();
  db.transaction(() => {
    db.prepare('UPDATE staff SET password_hash = ?, must_change_password = 1 WHERE id = ?')
      .run(hashPassword(temp), m.id);
    db.prepare('DELETE FROM sessions WHERE staff_id = ?').run(m.id);
  })();
  logAudit(req.staff.id, 'staff_password_reset', m.name, req.ip);
  credentials(res, 'Password reset', m, temp);
});

module.exports = router;