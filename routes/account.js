const express = require('express');
const { db, logAudit } = require('../db');
const { hashPassword, verifyPassword, validatePassword } = require('../lib/password');
const { normalizeIdentifier } = require('../lib/auth');
const S = require('../lib/student-auth');
const { sendResetEmail } = require('../lib/mail');
const { CONSENT_VERSION } = require('../config');

const router = express.Router();
const form = express.urlencoded({ extended: false, limit: '20kb' });
const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
const DUMMY_HASH = hashPassword('timing-equaliser-not-a-real-password');
const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim();

function baseUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
  if (process.env.NODE_ENV === 'production') return null;
  return `${req.protocol}://${req.get('host')}`;
}

function page(req, res, view, o = {}) {
  const nextUrl = S.safeNext((req.query && req.query.next) || (req.body && req.body.next));
  res.status(o.status || 200).render(view, {
    error: null, info: null, sent: false, invalid: false, token: '', values: {},
    ...o, nextUrl, formToken: S.formToken(req, res)
  });
}

/* ---------- sign up ---------- */
router.get('/signup', noStore, (req, res) => {
  if (req.student) return res.redirect(S.safeNext(req.query.next));
  page(req, res, 'signup');
});

router.post('/signup', noStore, form, (req, res) => {
  const b = req.body || {};
  const values = {
    name: cleanName(b.name),
    email: String(b.email || '').trim().slice(0, 200),
    phone: String(b.phone || '').trim().slice(0, 40)
  };
  const fail = (msg, status = 400) => page(req, res, 'signup', { error: msg, values, status });
  const ip = req.ip || '';

  if (!S.checkFormToken(req)) return fail('This page expired. Please try again.', 403);
  logAudit(null, 'student_signup_try', null, ip);
  if (S.recent('student_signup_try', null, ip, 60) > 15) {
    return fail('Too many attempts from this connection. Try again later.', 429);
  }

  if (values.name.length < 2 || values.name.length > 100) return fail('Enter your full name.');
  if (!values.email && !values.phone) return fail('Enter an email or a phone number.');
  if (b.consent !== '1') return fail('Please read the Privacy Notice and tick the box to continue.');

  let email = null;
  let phone = null;
  if (values.email) {
    const e = normalizeIdentifier(values.email);
    if (!e || e.type !== 'email') return fail('Enter a valid email address.');
    email = e.value;
  }
  if (values.phone) {
    const p = normalizeIdentifier(values.phone);
    if (!p || p.type !== 'phone') return fail('Enter a Cameroon mobile number, for example 677123456.');
    phone = p.value;
  }

  const pw = String(b.password || '').slice(0, 200);
  if (pw !== String(b.confirm || '').slice(0, 200)) return fail('The two passwords do not match.');
  const problem = validatePassword(pw, [values.name, email, phone]);
  if (problem) return fail(problem);

  let id;
  try {
        id = Number(db.prepare(
      `INSERT INTO students (name, email, phone, password_hash, consent_version, consent_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`
    ).run(values.name, email, phone, hashPassword(pw), CONSENT_VERSION).lastInsertRowid);
  } catch (e) {
    const m = String(e.message);
    if (m.includes('students.email')) return fail('That email already has an account. Log in instead.');
    if (m.includes('students.phone')) return fail('That phone number already has an account. Log in instead.');
    throw e;
  }

  logAudit(null, 'student_signup', `student ${id}`, ip);
  S.createStudentSession(res, id);
  res.redirect(S.safeNext(b.next));
});

/* ---------- log in / out ---------- */
router.get('/login', noStore, (req, res) => {
  if (req.student) return res.redirect(S.safeNext(req.query.next));
  page(req, res, 'login', {
    info: req.query.reset === '1' ? 'Password updated. Log in with your new password.' : null
  });
});

router.post('/login', noStore, form, (req, res) => {
  const b = req.body || {};
  const typed = String(b.identifier || '').trim().slice(0, 200);
  const password = String(b.password || '').slice(0, 200);
  const fail = (msg, status) => page(req, res, 'login', { error: msg, values: { identifier: typed }, status });
  const ip = req.ip || '';

  if (!S.checkFormToken(req)) return fail('This page expired. Please try again.', 403);

  const ident = normalizeIdentifier(typed);
  const key = ident ? ident.value : 'invalid-format';
  if (S.loginThrottled(key, ip)) {
    logAudit(null, 'student_login_blocked', key, ip);
    return fail('Too many attempts. Wait 15 minutes and try again.', 429);
  }

  const st = ident
    ? db.prepare(`SELECT * FROM students WHERE ${ident.type} = ?`).get(ident.value)
    : undefined;
  const ok = verifyPassword(password, st ? st.password_hash : DUMMY_HASH);
  if (!st || !st.active || !ok) {
    logAudit(null, 'student_login_failed', key, ip);
    return fail('Wrong email, phone or password.', 401);
  }

  if (req.studentSession) db.prepare('DELETE FROM student_sessions WHERE id = ?').run(req.studentSession.id);
  db.prepare("DELETE FROM student_sessions WHERE expires_at <= datetime('now')").run();
  S.createStudentSession(res, st.id);
  logAudit(null, 'student_login_ok', `student ${st.id}`, ip);
  res.redirect(S.safeNext(b.next));
});

router.post('/logout', noStore, form, (req, res, next) => {
  if (!req.student) return res.redirect('/');
  S.studentCsrfCheck(req, res, () => {
    S.destroyStudentSession(req, res);
    res.redirect('/');
  });
});

/* ---------- forgotten password (email) ---------- */
router.get('/forgot-password', noStore, (req, res) => page(req, res, 'forgot-password'));

router.post('/forgot-password', noStore, form, (req, res) => {
  const ip = req.ip || '';
  if (!S.checkFormToken(req)) {
    return page(req, res, 'forgot-password', { error: 'This page expired. Please try again.', status: 403 });
  }
  const e = normalizeIdentifier(String(req.body.email || '').trim().slice(0, 200));
  if (!e || e.type !== 'email') {
    return page(req, res, 'forgot-password', { error: 'Enter the email address you signed up with.', status: 400 });
  }

  logAudit(null, 'student_reset_requested', e.value, ip);
  const tooMany = S.recent('student_reset_requested', null, ip, 60) > 10 ||
                  S.recent('student_reset_requested', e.value, null, 60) > 3;

  if (!tooMany) {
    const st = db.prepare('SELECT id, name, email FROM students WHERE email = ? AND active = 1').get(e.value);
    if (st) {
      const base = baseUrl(req);
      if (base) {
        const token = S.createResetToken(st.id);
        sendResetEmail(st.email, st.name, `${base}/reset-password/${token}`)
          .catch((err) => console.error('Reset email failed:', err.message));
      } else {
        console.error('APP_URL is not set, so no reset link could be built.');
      }
    }
  }
  // Same answer whether or not the account exists
  page(req, res, 'forgot-password', { sent: true });
});

/* ---------- choose a new password ---------- */
router.get('/reset-password/:token', noStore, (req, res) => {
  const r = S.findReset(req.params.token);
  if (!r) return page(req, res, 'reset-password', { invalid: true, status: 400 });
  page(req, res, 'reset-password', { token: req.params.token });
});

router.post('/reset-password/:token', noStore, form, (req, res) => {
  const r = S.findReset(req.params.token);
  if (!r) return page(req, res, 'reset-password', { invalid: true, status: 400 });
  const retry = (msg, status = 400) => page(req, res, 'reset-password', { token: req.params.token, error: msg, status });

  if (!S.checkFormToken(req)) return retry('This page expired. Please try again.', 403);
  const pw = String(req.body.password || '').slice(0, 200);
  if (pw !== String(req.body.confirm || '').slice(0, 200)) return retry('The two passwords do not match.');
  const problem = validatePassword(pw, [r.name, r.email, r.phone]);
  if (problem) return retry(problem);

  const done = db.transaction(() => {
    const u = db.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE id = ? AND used_at IS NULL").run(r.id);
    if (u.changes !== 1) return false;
    db.prepare('UPDATE students SET password_hash = ? WHERE id = ?').run(hashPassword(pw), r.student_id);
    db.prepare('DELETE FROM student_sessions WHERE student_id = ?').run(r.student_id);
    return true;
  })();
  if (!done) return page(req, res, 'reset-password', { invalid: true, status: 400 });

  logAudit(null, 'student_password_reset', `student ${r.student_id}`, req.ip || '');
  res.redirect('/login?reset=1');
});

module.exports = router;