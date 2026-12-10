const express = require('express');
const crypto = require('crypto');
const { db, logAudit } = require('../db');
const { hashPassword, verifyPassword, validatePassword } = require('../lib/password');
const {
  cookieBase, parseCookies, safeEqual, normalizeIdentifier,
  createSession, destroySession, loadSession,
  requireLogin, requireRole, csrfCheck, isThrottled
} = require('../lib/auth');
const { navFor } = require('../lib/nav');
const { canReview, canPublish } = require('../lib/permissions');
const { queueFor } = require('../lib/question-queue');

const router = express.Router();
const LOGIN_TOKEN_COOKIE = 'lct';
// Checked against when the account does not exist, so timing looks the same
const DUMMY_HASH = hashPassword('timing-equaliser-not-a-real-password');

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(express.urlencoded({ extended: false, limit: '20kb' }));
router.use(loadSession);
router.use((req, res, next) => {
  res.locals.navItems = req.staff ? navFor(req.staff.role) : [];
    res.locals.fmtYear = (y) => `${y}/${Number(y) + 1}`;
  next();
});

function renderLogin(res, status, error, identifier) {
  const lct = crypto.randomBytes(24).toString('hex');
  res.cookie(LOGIN_TOKEN_COOKIE, lct, { ...cookieBase(), maxAge: 30 * 60 * 1000 });
  res.status(status).render('admin/login', { error, lct, identifier: identifier || '' });
}

router.get('/login', (req, res) => {
  if (req.staff) return res.redirect('/admin');
  renderLogin(res, 200, null, '');
});

router.post('/login', (req, res) => {
  const typed = String(req.body.identifier || '').slice(0, 200);
  const password = String(req.body.password || '').slice(0, 200);
  const cookieToken = parseCookies(req)[LOGIN_TOKEN_COOKIE] || '';
  const formToken = String(req.body._csrf || '');

  if (!cookieToken || !safeEqual(cookieToken, formToken)) {
    return renderLogin(res, 403, 'This page expired. Please sign in again.', typed);
  }

  const ident = normalizeIdentifier(typed);
  const key = ident ? ident.value : 'invalid-format';
  const ip = req.ip || '';

  if (isThrottled(key, ip)) {
    logAudit(null, 'login_blocked', key, ip);
    return renderLogin(res, 429, 'Too many attempts. Wait 15 minutes and try again.', typed);
  }

  const staff = ident
    ? db.prepare(`SELECT * FROM staff WHERE ${ident.type} = ?`).get(ident.value)
    : undefined;
  const passwordOk = verifyPassword(password, staff ? staff.password_hash : DUMMY_HASH);

  if (!staff || !staff.active || !passwordOk) {
    logAudit(staff ? staff.id : null, 'login_failed', key, ip);
    return renderLogin(res, 401, 'Wrong email, phone or password.', typed);
  }

  if (req.session) db.prepare('DELETE FROM sessions WHERE id = ?').run(req.session.id);
  db.prepare("DELETE FROM sessions WHERE expires_at <= datetime('now')").run();
  createSession(res, staff.id);
  res.clearCookie(LOGIN_TOKEN_COOKIE, { path: '/admin' });
  logAudit(staff.id, 'login_ok', null, ip);
  res.redirect(staff.must_change_password ? '/admin/change-password' : '/admin');
});

function statusCounts(extraWhere, params) {
  const rows = db.prepare(
    `SELECT status, COUNT(*) AS c FROM papers WHERE archived = 0 ${extraWhere} GROUP BY status`
  ).all(...params);
  const out = { draft: 0, pdf_check: 0, ready: 0, published: 0 };
  rows.forEach((r) => { out[r.status] = r.c; });
  return out;
}

function papersWithStatus(status) {
  return db.prepare(
    `SELECT p.id, c.code, c.title, p.type, p.year, p.semester
     FROM papers p JOIN courses c ON c.id = p.course_id
     WHERE p.status = ? AND p.archived = 0
     ORDER BY p.updated_at LIMIT 200`
  ).all(status);
}

router.get('/', requireLogin, (req, res) => {
  const staff = req.staff;
  const data = {
    counts: null, staffCount: null, recent: [],
    drafts: [], waitingCount: 0, waiting: [], publishCount: 0, toPublish: [],
    qwaiting: 0, qlist: [], qnodept: false
  };

  if (staff.role === 'manager') {
    data.counts = statusCounts('', []);
    data.staffCount = db.prepare('SELECT COUNT(*) AS c FROM staff WHERE active = 1').get().c;
    data.recent = db.prepare(
      `SELECT a.action, a.detail, a.created_at, s.name
       FROM audit_log a LEFT JOIN staff s ON s.id = a.staff_id
       ORDER BY a.id DESC LIMIT 10`
    ).all();
  }

  if (staff.role === 'uploader') {
    data.counts = statusCounts('AND created_by = ?', [staff.id]);
    data.drafts = db.prepare(
      `SELECT p.id, c.code, c.title, p.type, p.year, p.semester,
         (SELECT action FROM paper_events e WHERE e.paper_id = p.id ORDER BY e.id DESC LIMIT 1) AS last_action
       FROM papers p JOIN courses c ON c.id = p.course_id
       WHERE p.created_by = ? AND p.status = 'draft' AND p.archived = 0
       ORDER BY p.updated_at DESC LIMIT 10`
    ).all(staff.id);
  }

  if (staff.role === 'reviewer' || staff.role === 'manager') {
    const waiting = papersWithStatus('pdf_check').filter((p) => canReview(staff, p.id).ok);
    const toPublish = papersWithStatus('ready').filter((p) => canPublish(staff, p.id).ok);
    data.waitingCount = waiting.length;
    data.waiting = waiting.slice(0, 10);
    data.publishCount = toPublish.length;
    data.toPublish = toPublish.slice(0, 10);
  }

    if (staff.role === 'checker') {
    const qq = queueFor(staff);
    data.qwaiting = qq.items.length;
    data.qlist = qq.items.slice(0, 10);
    data.qnodept = qq.noDepartments;
  }
  res.render('admin/home', data);
});

router.get('/change-password', requireLogin, (req, res) => {
  res.render('admin/change-password', { error: null, forced: !!req.staff.must_change_password });
});

router.post('/change-password', requireLogin, csrfCheck, (req, res) => {
  const forced = !!req.staff.must_change_password;
  const fail = (msg) => res.status(400).render('admin/change-password', { error: msg, forced });

  const current = String(req.body.current_password || '').slice(0, 200);
  const newPw = String(req.body.new_password || '').slice(0, 200);
  const confirm = String(req.body.confirm_password || '').slice(0, 200);

  const row = db.prepare('SELECT password_hash FROM staff WHERE id = ?').get(req.staff.id);
  if (!verifyPassword(current, row.password_hash)) {
    logAudit(req.staff.id, 'password_change_failed', null, req.ip);
    return fail('Current password is wrong.');
  }
  if (newPw !== confirm) return fail('The two new passwords do not match.');
  if (newPw === current) return fail('Choose a password different from the current one.');
  const problem = validatePassword(newPw, [req.staff.email, req.staff.phone, req.staff.name]);
  if (problem) return fail(problem);

  db.transaction(() => {
    db.prepare('UPDATE staff SET password_hash = ?, must_change_password = 0 WHERE id = ?')
      .run(hashPassword(newPw), req.staff.id);
    // sign this person out everywhere else
    db.prepare('DELETE FROM sessions WHERE staff_id = ? AND id != ?')
      .run(req.staff.id, req.session.id);
  })();
  logAudit(req.staff.id, 'password_changed', null, req.ip);
  res.redirect('/admin');
});

router.post('/logout', requireLogin, csrfCheck, (req, res) => {
  logAudit(req.staff.id, 'logout', null, req.ip);
  destroySession(req, res);
  res.redirect('/admin/login');
});

router.use('/pdf-check', requireLogin, requireRole('reviewer', 'manager'), require('./pdf-check'));
router.use('/papers', requireLogin, requireRole('uploader', 'manager'), require('./papers'));
router.use('/catalog', requireLogin, requireRole('uploader', 'manager'), require('./catalog'));
router.use('/questions', requireLogin, requireRole('checker'), require('./question-check'));
router.use('/team', requireLogin, requireRole('manager'), require('./team'));
router.use('/publish', requireLogin, requireRole('reviewer', 'manager'), require('./publish'));
router.use('/pricing', requireLogin, requireRole('manager'), require('./pricing'));
const soon = (key, title, roles) => [
  requireLogin,
  requireRole(...roles),
  (req, res) => res.render('admin/soon', { title, active: key })
];




router.get('/sales',     ...soon('sales',     'Sales',     ['manager']));

router.use(requireLogin, (req, res) => res.status(404).render('admin/404'));
module.exports = router;