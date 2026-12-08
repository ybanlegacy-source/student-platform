const crypto = require('crypto');
const { db } = require('../db');
const { STUDENT_SESSION_DAYS, RESET_MINUTES } = require('../config');
const { parseCookies, safeEqual } = require('./auth');

const SESSION_COOKIE = 'ssid';
const FORM_COOKIE = 'sfc';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function cookieOpts(extra) {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    ...extra
  };
}

/* ---------- CSRF for forms shown to logged-out visitors ---------- */
function formToken(req, res) {
  let t = parseCookies(req)[FORM_COOKIE];
  if (!t || !/^[a-f0-9]{48}$/.test(t)) t = crypto.randomBytes(24).toString('hex');
  res.cookie(FORM_COOKIE, t, cookieOpts({ maxAge: 2 * 3600 * 1000 }));
  return t;
}

function checkFormToken(req) {
  const c = parseCookies(req)[FORM_COOKIE] || '';
  const f = String((req.body && req.body._csrf) || '');
  return !!c && safeEqual(c, f);
}

/* ---------- sessions ---------- */
function createStudentSession(res, studentId) {
  const token = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(24).toString('hex');
  db.prepare(
    `INSERT INTO student_sessions (token_hash, student_id, csrf_token, expires_at)
     VALUES (?, ?, ?, datetime('now', ?))`
  ).run(sha256(token), studentId, csrf, `+${STUDENT_SESSION_DAYS} days`);
  res.cookie(SESSION_COOKIE, token, cookieOpts({ maxAge: STUDENT_SESSION_DAYS * 86400 * 1000 }));
}

function destroyStudentSession(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) db.prepare('DELETE FROM student_sessions WHERE token_hash = ?').run(sha256(token));
  res.clearCookie(SESSION_COOKIE, { path: '/' });
}

// Runs on every request: fills req.student and the template variables
function loadStudent(req, res, next) {
  req.student = null;
  req.studentSession = null;
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    const row = db.prepare(
      `SELECT s.id AS session_id, s.csrf_token, st.id, st.name, st.email, st.phone
       FROM student_sessions s JOIN students st ON st.id = s.student_id
       WHERE s.token_hash = ? AND s.expires_at > datetime('now') AND st.active = 1`
    ).get(sha256(token));
    if (row) {
      req.student = { id: row.id, name: row.name, email: row.email, phone: row.phone };
      req.studentSession = { id: row.session_id, csrf: row.csrf_token };
    }
  }
  res.locals.student = req.student;
  res.locals.studentCsrf = req.studentSession ? req.studentSession.csrf : '';
  next();
}

function requireStudent(req, res, next) {
  if (!req.student) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  res.set('Cache-Control', 'no-store');
  next();
}

function studentCsrfCheck(req, res, next) {
  const sent = String((req.body && req.body._csrf) || '');
  if (!req.studentSession || !safeEqual(sent, req.studentSession.csrf)) {
    return res.status(403).send('Security check failed. Go back, refresh the page and try again.');
  }
  next();
}

/* ---------- only allow redirects to pages on this site ---------- */
function safeNext(raw, fallback = '/library') {
  const s = String(raw || '');
  if (!s.startsWith('/') || s.startsWith('//') || s.length > 300) return fallback;
  if (/[\u0000-\u001f\\]/.test(s)) return fallback;
  if (/^\/(login|signup|logout|forgot-password|reset-password)/.test(s)) return fallback;
  return s;
}

/* ---------- throttling (counted from audit_log) ---------- */
function recent(action, detail, ip, minutes) {
  let sql = `SELECT COUNT(*) AS c FROM audit_log WHERE action = ? AND created_at > datetime('now', ?)`;
  const p = [action, `-${minutes} minutes`];
  if (detail !== null) { sql += ' AND detail = ?'; p.push(detail); }
  if (ip !== null) { sql += ' AND ip = ?'; p.push(ip); }
  return db.prepare(sql).get(...p).c;
}

function loginThrottled(key, ip) {
  return recent('student_login_failed', key, ip, 15) >= 5 ||
         recent('student_login_failed', null, ip, 15) >= 20;
}

/* ---------- password reset tokens ---------- */
function createResetToken(studentId, minutes = RESET_MINUTES) {
  const token = crypto.randomBytes(32).toString('hex');
  db.transaction(() => {
    db.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE student_id = ? AND used_at IS NULL")
      .run(studentId);
    db.prepare(
      `INSERT INTO password_resets (student_id, token_hash, expires_at)
       VALUES (?, ?, datetime('now', ?))`
    ).run(studentId, sha256(token), `+${minutes} minutes`);
  })();
  return token;
}

function findReset(token) {
  if (!/^[a-f0-9]{64}$/.test(String(token))) return null;
  return db.prepare(
    `SELECT r.id, r.student_id, s.name, s.email, s.phone
     FROM password_resets r JOIN students s ON s.id = r.student_id
     WHERE r.token_hash = ? AND r.used_at IS NULL
       AND r.expires_at > datetime('now') AND s.active = 1`
  ).get(sha256(token)) || null;
}

module.exports = {
  formToken, checkFormToken, createStudentSession, destroyStudentSession,
  loadStudent, requireStudent, studentCsrfCheck, safeNext,
  recent, loginThrottled, createResetToken, findReset
};