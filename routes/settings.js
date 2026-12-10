const express = require('express');
const { db, logAudit } = require('../db');
const { verifyPassword } = require('../lib/password');
const { requireStudent, studentCsrfCheck, destroyStudentSession, recent } = require('../lib/student-auth');
const { exportStudent, eraseStudent } = require('../lib/privacy');
const { CONSENT_VERSION, BUSINESS_NAME, PRIVACY_CONTACT } = require('../config');

const router = express.Router();
const form = express.urlencoded({ extended: false, limit: '20kb' });

router.get('/privacy', (req, res) => {
  res.render('privacy', { version: CONSENT_VERSION, business: BUSINESS_NAME, contact: PRIVACY_CONTACT });
});

function showSettings(req, res, o = {}) {
  const acct = db.prepare(
    'SELECT name, email, phone, created_at, consent_version, consent_at FROM students WHERE id = ?').get(req.student.id);
  res.status(o.status || 200).render('settings', { acct, error: o.error || null });
}

router.get('/settings', requireStudent, (req, res) => showSettings(req, res));

router.get('/settings/export', requireStudent, (req, res) => {
  logAudit(null, 'student_export', `student ${req.student.id}`, req.ip || '');
  res.set({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': 'attachment; filename="my-data.json"',
    'Cache-Control': 'private, no-store'
  });
  res.send(JSON.stringify(exportStudent(req.student.id), null, 2));
});

router.post('/settings/delete', requireStudent, form, studentCsrfCheck, (req, res) => {
  const id = req.student.id;
  const fail = (m) => showSettings(req, res, { error: m, status: 400 });
  if (recent('student_delete_failed', `student ${id}`, null, 15) >= 5) {
    return fail('Too many attempts. Wait 15 minutes and try again.');
  }
  const row = db.prepare('SELECT password_hash FROM students WHERE id = ?').get(id);
  const okConfirm = String(req.body.confirm || '').trim() === 'DELETE';
  if (!okConfirm || !verifyPassword(String(req.body.password || '').slice(0, 200), row.password_hash)) {
    logAudit(null, 'student_delete_failed', `student ${id}`, req.ip || '');
    return fail('Type DELETE and enter your correct password.');
  }
  eraseStudent(id);
  logAudit(null, 'student_erased', `student ${id}`, req.ip || '');
  destroyStudentSession(req, res);
  res.redirect('/');
});

module.exports = router;