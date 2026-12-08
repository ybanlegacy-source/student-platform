const { RESET_MINUTES } = require('../config');

let transporter = null;

function getTransport() {
  if (transporter !== null) return transporter;
  if (!process.env.SMTP_HOST) { transporter = false; return false; }
  const nodemailer = require('nodemailer');
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === 'true',
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined
  });
  return transporter;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function sendResetEmail(to, name, link) {
  const t = getTransport();
  if (!t) {
    if (process.env.NODE_ENV === 'production') {
      console.error('Email is not configured (SMTP_HOST missing). Reset email not sent.');
      return;
    }
    console.log(`\n[DEV] Password reset link for ${to}:\n${link}\n`);
    return;
  }
  await t.sendMail({
    from: process.env.MAIL_FROM || 'Past Questions <no-reply@localhost>',
    to,
    subject: 'Reset your password',
    text: `Hi ${name},\n\nUse this link to choose a new password. It works for ${RESET_MINUTES} minutes and only once:\n${link}\n\nIf you did not ask for this, ignore this email. Your password has not changed.`,
    html: `<p>Hi ${esc(name)},</p><p>Use this link to choose a new password. It works for ${RESET_MINUTES} minutes and only once:</p><p><a href="${esc(link)}">Choose a new password</a></p><p>If you did not ask for this, ignore this email. Your password has not changed.</p>`
  });
}

module.exports = { sendResetEmail };