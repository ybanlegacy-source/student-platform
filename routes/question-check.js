const express = require('express');
const crypto = require('crypto');
const { db, logAudit, logQuestionEvent, PRIVATE_DIR } = require('../db');
const { csrfCheck } = require('../lib/auth');
const { canCheckQuestion } = require('../lib/permissions');
const { queueFor } = require('../lib/question-queue');
const { renderContent } = require('../lib/content');
const { FIGURES_DIR, figureMime } = require('../lib/figures');

const router = express.Router();
router.use((req, res, next) => (req.method === 'POST' ? csrfCheck(req, res, next) : next()));

const SOURCE_LABEL = {
  lecturer: 'Lecturer',
  marking_scheme: 'Marking scheme',
  textbook: 'Textbook',
  checker_worked: 'Checker to work out and verify'
};
const EVENT_LABEL = {
  created: 'Created', edited: 'Edited', reopened: 'Reopened', submitted: 'Submitted for checking',
  approved: 'Approved', sent_back: 'Sent back', archived: 'Archived', restored: 'Restored', topic_set: 'Topic changed'
};
const DONE = {
  approved: 'Question approved.',
  sent_back: 'Question sent back to the uploader.'
};

const toId = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const isDbRule = (e) => String((e && e.code) || '').startsWith('SQLITE_CONSTRAINT');

// When a checker opened a question, to record how long the review took
const opened = new Map();
function markOpened(staffId, qid) {
  const now = Date.now();
  if (opened.size > 2000) {
    for (const [k, v] of opened) if (now - v > 2 * 3600 * 1000) opened.delete(k);
  }
  opened.set(`${staffId}:${qid}`, now);
}
function secondsSince(staffId, qid) {
  const t = opened.get(`${staffId}:${qid}`);
  return t ? Math.round((Date.now() - t) / 1000) : null;
}

const FULL_SQL = `
  SELECT q.*, p.type AS ptype, p.year, p.semester, p.pdf_path,
         c.code, c.title AS course_title, d.name AS dept_name, u.name AS creator_name
  FROM questions q
  JOIN papers p ON p.id = q.paper_id
  JOIN courses c ON c.id = p.course_id
  JOIN departments d ON d.id = c.department_id
  LEFT JOIN staff u ON u.id = q.created_by
  WHERE q.id = ?`;
const fullQuestion = (id) => (id ? db.prepare(FULL_SQL).get(id) : null);
const getOptions = (qid) => db.prepare(
  'SELECT label, body, is_correct FROM question_options WHERE question_id = ? ORDER BY label').all(qid);

// A fingerprint of everything the checker is judging
function versionOf(q, options) {
  return crypto.createHash('sha256').update(JSON.stringify([
    q.status, q.updated_at, q.qtype, q.body, q.figure_path, q.explanation, q.model_answer, q.topic_id,
    q.answer_source_type, q.answer_source_note, q.origin,
    options.map((o) => [o.label, o.body, o.is_correct])
  ])).digest('hex').slice(0, 32);
}

function showQueue(req, res, o = {}) {
  const q = queueFor(req.staff);
  res.status(o.status || 200).render('admin/question-check', {
    items: q.items, hidden: q.hidden, noDepartments: q.noDepartments,
    error: o.error || null, done: o.done || null
  });
}

function showReview(req, res, q0, o = {}) {
  const q = fullQuestion(q0.id);   // always show the current version
  const options = getOptions(q.id);
  const history = db.prepare(
    `SELECT e.action, e.detail, e.created_at, s.name
     FROM question_events e LEFT JOIN staff s ON s.id = e.staff_id
     WHERE e.question_id = ? ORDER BY e.id DESC LIMIT 30`).all(q.id);
  const num = db.prepare(
    `SELECT COUNT(*) AS n FROM questions
     WHERE paper_id = ? AND archived = 0 AND (position < ? OR (position = ? AND id <= ?))`
  ).get(q.paper_id, q.position, q.position, q.id).n;
  const topic = q.topic_id ? db.prepare('SELECT name FROM topics WHERE id = ?').get(q.topic_id) : null;

  res.status(o.status || 200).render('admin/question-review', {
    q, num, version: versionOf(q, options), history,
    topicName: topic ? topic.name : null,
    sources: SOURCE_LABEL, eventLabel: EVENT_LABEL,
    rendered: {
      body: renderContent(q.body),
      explanation: q.explanation ? renderContent(q.explanation) : '',
      model_answer: q.model_answer ? renderContent(q.model_answer) : '',
      options: options.map((x) => ({
        label: x.label, html: renderContent(x.body, { inline: true }), correct: !!x.is_correct
      }))
    },
    error: o.error || null, reason: o.reason || ''
  });
}

router.get('/', (req, res) => showQueue(req, res, { done: DONE[req.query.done] || null }));

router.get('/:id', (req, res) => {
  const q = fullQuestion(toId(req.params.id));
  if (!q) return res.status(404).render('admin/404');
  const g = canCheckQuestion(req.staff, q.id);
  if (!g.ok) return showQueue(req, res, { error: g.reason, status: 403 });
  markOpened(req.staff.id, q.id);
  showReview(req, res, q);
});

router.get('/:id/pdf', (req, res) => {
  const q = fullQuestion(toId(req.params.id));
  if (!q || !canCheckQuestion(req.staff, q.id).ok || !/^[a-f0-9]{32}\.pdf$/.test(String(q.pdf_path))) {
    return res.status(404).render('admin/404');
  }
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'inline; filename="paper.pdf"',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store'
  });
  res.sendFile(q.pdf_path, { root: PRIVATE_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).send('File missing.');
  });
});

router.get('/:id/figure', (req, res) => {
  const q = fullQuestion(toId(req.params.id));
  const mime = q && q.figure_path ? figureMime(q.figure_path) : null;
  if (!q || !mime || !canCheckQuestion(req.staff, q.id).ok) return res.status(404).render('admin/404');
  res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  res.sendFile(q.figure_path, { root: FIGURES_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).send('File missing.');
  });
});

router.post('/:id/approve', (req, res) => {
  const q = fullQuestion(toId(req.params.id));
  if (!q) return res.status(404).render('admin/404');
  const g = canCheckQuestion(req.staff, q.id);
  if (!g.ok) return showQueue(req, res, { error: g.reason, status: 403 });
  const retry = (msg, status = 400) => showReview(req, res, q, { error: msg, status });

  if (String(req.body.version || '') !== versionOf(q, getOptions(q.id))) {
    return retry('This question changed while you were reviewing it. Read the current version below, then decide again.', 409);
  }
  if (!req.body.confirm) {
    return retry(q.origin === 'ai'
      ? 'Tick the box to confirm you opened the cited source and it supports this answer.'
      : 'Tick the box to confirm you checked the answer.');
  }

  const secs = secondsSince(req.staff.id, q.id);
  const detail = [
    secs === null ? 'review time unknown' : `reviewed in ${secs}s`,
    q.origin === 'ai' ? 'AI-assisted, source confirmed' : null
  ].filter(Boolean).join(', ');

  try {
    db.transaction(() => {
      const r = db.prepare(
        `UPDATE questions SET status = 'approved', approved_by = ?, approved_at = datetime('now'),
                source_confirmed = 1, updated_at = datetime('now')
         WHERE id = ? AND status = 'needs_check'`
      ).run(req.staff.id, q.id);
      if (r.changes !== 1) throw new Error('This question changed. Reload the page.');
      logQuestionEvent(q.id, req.staff.id, 'approved', detail);
    })();
  } catch (e) {
    if (isDbRule(e) || /changed/.test(e.message)) return retry(e.message);
    throw e;
  }
  logAudit(req.staff.id, 'question_approved', `question ${q.id}`, req.ip);
  res.redirect('/admin/questions?done=approved');
});

router.post('/:id/send-back', (req, res) => {
  const q = fullQuestion(toId(req.params.id));
  if (!q) return res.status(404).render('admin/404');
  const g = canCheckQuestion(req.staff, q.id);
  if (!g.ok) return showQueue(req, res, { error: g.reason, status: 403 });

  const reason = String(req.body.reason || '').replace(/\s+/g, ' ').trim();
  const retry = (msg, status = 400) => showReview(req, res, q, { error: msg, reason, status });
  if (reason.length < 5 || reason.length > 500) return retry('Write why you are sending it back (5 to 500 characters).');
  if (String(req.body.version || '') !== versionOf(q, getOptions(q.id))) {
    return retry('This question changed while you were reviewing it. Read the current version below, then decide again.', 409);
  }

  try {
    db.transaction(() => {
      const r = db.prepare(
        "UPDATE questions SET status = 'draft', updated_at = datetime('now') WHERE id = ? AND status = 'needs_check'"
      ).run(q.id);
      if (r.changes !== 1) throw new Error('This question changed. Reload the page.');
      logQuestionEvent(q.id, req.staff.id, 'sent_back', reason);
    })();
  } catch (e) {
    if (isDbRule(e) || /changed/.test(e.message)) return retry(e.message);
    throw e;
  }
  logAudit(req.staff.id, 'question_sent_back', `question ${q.id}`, req.ip);
  res.redirect('/admin/questions?done=sent_back');
});

module.exports = router;