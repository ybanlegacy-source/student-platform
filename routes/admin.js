const express = require('express');
const crypto = require('crypto');
const { db, logAudit } = require('../db');
const { hashPassword, verifyPassword, validatePassword } = require('../lib/password');
const {
  cookieBase, parseCookies, safeEqual, normalizeIdentifier,
  createSession, destroySession, loadSession,
  requireLogin, csrfCheck, isThrottled
} = require('../lib/auth');

const router = express.Router();
const LOGIN_TOKEN_COOKIE = 'lct';
// Checked against when the account does not exist, so timing looks the same
const DUMMY_HASH = hashPassword('timing-equaliser-not-a-real-password');

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.use(express.urlencoded({ extended: false, limit: '20kb' }));
router.use(loadSession);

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

router.get('/', requireLogin, (req, res) => {
  res.render('admin/home');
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

module.exports = router;