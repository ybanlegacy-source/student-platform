const crypto = require('crypto');
const { db } = require('../db');
const { SESSION_HOURS } = require('../config');

const SESSION_COOKIE = 'sid';

function cookieBase() {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/admin'
  };
}

function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
  }
  return out;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Email, or Cameroon phone (+237 followed by 9 digits starting with 6)
function normalizeIdentifier(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 200) return null;
  if (s.includes('@')) {
    const email = s.toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
    return { type: 'email', value: email };
  }
  let digits = s.replace(/[\s\-().]/g, '');
  if (digits.startsWith('+237')) digits = digits.slice(4);
  else if (digits.startsWith('00237')) digits = digits.slice(5);
  else if (digits.startsWith('237') && digits.length === 12) digits = digits.slice(3);
  if (!/^6\d{8}$/.test(digits)) return null;
  return { type: 'phone', value: '+237' + digits };
}

function createSession(res, staffId) {
  const token = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(24).toString('hex');
  db.prepare(
    `INSERT INTO sessions (token_hash, staff_id, csrf_token, expires_at)
     VALUES (?, ?, ?, datetime('now', ?))`
  ).run(hashToken(token), staffId, csrf, `+${SESSION_HOURS} hours`);
  res.cookie(SESSION_COOKIE, token, { ...cookieBase(), maxAge: SESSION_HOURS * 3600 * 1000 });
}

function destroySession(req, res) {
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  res.clearCookie(SESSION_COOKIE, { path: '/admin' });
}

// Runs on every /admin request: fills req.staff and req.session if logged in
function loadSession(req, res, next) {
  req.staff = null;
  req.session = null;
  const token = parseCookies(req)[SESSION_COOKIE];
  if (token && /^[a-f0-9]{64}$/.test(token)) {
    const row = db.prepare(
      `SELECT s.id AS session_id, s.csrf_token,
              st.id, st.name, st.email, st.phone, st.role, st.must_change_password
       FROM sessions s JOIN staff st ON st.id = s.staff_id
       WHERE s.token_hash = ? AND s.expires_at > datetime('now') AND st.active = 1`
    ).get(hashToken(token));
    if (row) {
      req.staff = {
        id: row.id, name: row.name, email: row.email, phone: row.phone,
        role: row.role, must_change_password: row.must_change_password
      };
      req.session = { id: row.session_id, csrf: row.csrf_token };
    }
  }
  res.locals.staff = req.staff;
  res.locals.csrfToken = req.session ? req.session.csrf : '';
  next();
}

function requireLogin(req, res, next) {
  if (!req.staff) return res.redirect('/admin/login');
  if (req.staff.must_change_password &&
      req.path !== '/change-password' && req.path !== '/logout') {
    return res.redirect('/admin/change-password');
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.staff) return res.redirect('/admin/login');
    if (!roles.includes(req.staff.role)) return res.status(403).render('admin/403');
    next();
  };
}

function csrfCheck(req, res, next) {
  const sent = String((req.body && req.body._csrf) || '');
  if (!req.session || !safeEqual(sent, req.session.csrf)) {
    return res.status(403).send('Security check failed. Go back, refresh the page and try again.');
  }
  next();
}

// 5 failures per account+IP, or 20 per IP, within 15 minutes
function isThrottled(key, ip) {
  const pair = db.prepare(
    `SELECT COUNT(*) AS c FROM audit_log
     WHERE action = 'login_failed' AND detail = ? AND ip = ?
       AND created_at > datetime('now', '-15 minutes')`
  ).get(key, ip).c;
  if (pair >= 5) return true;
  const perIp = db.prepare(
    `SELECT COUNT(*) AS c FROM audit_log
     WHERE action = 'login_failed' AND ip = ?
       AND created_at > datetime('now', '-15 minutes')`
  ).get(ip).c;
  return perIp >= 20;
}

module.exports = {
  cookieBase, parseCookies, safeEqual, normalizeIdentifier,
  createSession, destroySession, loadSession,
  requireLogin, requireRole, csrfCheck, isThrottled
};