const express = require('express');
const { db } = require('../db');
const { requireStudent } = require('../lib/student-auth');
const { safeEqual } = require('../lib/auth');
const { renderContent } = require('../lib/content');
const { FIGURES_DIR, figureMime } = require('../lib/figures');
const P = require('../lib/practice');

const router = express.Router();
const form = express.urlencoded({ extended: false, limit: '20kb' });
const json = express.json({ limit: '10kb' });
const jsonErr = (err, req, res, next) => res.status(400).json({ error: 'Bad request.' });

const isDbRule = (e) => String((e && e.code) || '').startsWith('SQLITE_CONSTRAINT');
const yearLabel = (y) => `${y}/${y + 1}`;
const clampSeconds = (v) => Math.max(0, Math.min(3600, Math.round(Number(v) || 0)));

function needStudentJson(req, res, next) {
  if (!req.student) return res.status(401).json({ error: 'login' });
  next();
}

function needCsrf(req, res, next) {
  const sent = String(req.get('x-csrf-token') || (req.body && req.body._csrf) || '');
  if (req.studentSession && safeEqual(sent, req.studentSession.csrf)) return next();
  if (req.is('application/json')) return res.status(403).json({ error: 'Security check failed. Refresh the page and try again.' });
  res.status(403).send('Security check failed. Go back, refresh the page and try again.');
}

const mySession = (req) => {
  const id = parseInt(req.params.sid, 10);
  return id > 0 ? P.getSession(req.student.id, id) : null;
};

/* ---------- setup ---------- */
function setupPage(req, res, st, o = {}) {
  const topics = P.topicCounts(st.id);
  const finished = db.prepare(
    "SELECT COUNT(*) AS c FROM practice_sessions WHERE student_id = ? AND paper_id = ? AND status = 'finished'"
  ).get(req.student.id, st.id).c;
  res.status(o.status || 200).render('practice-setup', {
    paper: st, yearLabel: yearLabel(st.year), topics,
    active: P.activeSession(req.student.id, st.id),
    finished, reviewCount: P.reviewQuestionIds(req.student.id, st.id).length,
    error: o.error || null
  });
}

router.get('/practice/:paperId(\\d+)', requireStudent, (req, res) => {
  const st = P.paperState(req.student.id, parseInt(req.params.paperId, 10));
  if (!st || !st.owned) return res.status(404).send('Not found.');
  if (!st.ready) return res.render('practice-soon', { paper: st, yearLabel: yearLabel(st.year) });
  setupPage(req, res, st);
});

router.post('/practice/:paperId(\\d+)/start', requireStudent, form, needCsrf, (req, res) => {
  const paperId = parseInt(req.params.paperId, 10);
  const st = P.paperState(req.student.id, paperId);
  if (!st || !st.owned) return res.status(404).send('Not found.');
  if (!st.ready) return res.redirect(`/practice/${paperId}`);

  const b = req.body || {};
  const mode = ['all', 'topics', 'review'].includes(b.mode) ? b.mode : 'all';
  let topicIds = b.topic_ids;
  topicIds = Array.isArray(topicIds) ? topicIds : (topicIds ? [topicIds] : []);
  topicIds = topicIds.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  const count = [10, 20, 30].includes(parseInt(b.count, 10)) ? parseInt(b.count, 10) : 0;

  const ids = P.selectQuestions(req.student.id, paperId, { mode, topicIds, count });
  if (ids.length === 0) {
    return setupPage(req, res, st, {
      status: 400,
      error: mode === 'topics' ? 'Choose at least one topic that has questions.' : 'There is nothing to practise in that selection.'
    });
  }
  try {
    const sid = P.createSession(req.student.id, paperId, ids, b.timed === '1');
    res.redirect(`/practice/s/${sid}`);
  } catch (e) {
    if (isDbRule(e)) return setupPage(req, res, st, { status: 400, error: 'That practice set could not be started.' });
    throw e;
  }
});

/* ---------- the session ---------- */
router.get('/practice/s/:sid(\\d+)', requireStudent, (req, res) => {
  const sess = mySession(req);
  if (!sess) return res.status(404).send('Not found.');
  if (sess.status === 'finished') return res.redirect(`/practice/s/${sess.id}/results`);
  if (sess.status === 'abandoned') return res.redirect(`/practice/${sess.paper_id}`);

  const st = P.paperState(req.student.id, sess.paper_id);
  if (!st || !st.live) return res.render('practice-soon', { paper: st || sess, yearLabel: yearLabel(sess.year) });

  const next = P.nextUnanswered(sess.id);
  if (!next) {
    P.finishSession(sess.id);
    return res.redirect(`/practice/s/${sess.id}/results`);
  }
  const q = P.loadQuestion(next.question_id);
  const prog = P.progress(sess.id);
  res.set('Cache-Control', 'no-store');
  res.render('practice-question', {
    sess, yearLabel: yearLabel(sess.year),
    q: {
      id: q.id, qtype: q.qtype, bodyHtml: renderContent(q.body), hasFigure: !!q.figure_path,
      options: q.options.map((o) => ({ label: o.label, html: renderContent(o.body, { inline: true }) }))
    },
    topicName: q.topic_name,
    answered: prog.answered, total: prog.total,
    pct: prog.total ? Math.round((100 * prog.answered) / prog.total) : 0,
    isLast: prog.answered + 1 >= prog.total,
    elapsed: P.elapsedSoFar(sess.id)
  });
});

router.get('/practice/s/:sid(\\d+)/figure/:qid(\\d+)', requireStudent, (req, res) => {
  const sess = mySession(req);
  const q = sess ? P.answerable(sess.id, parseInt(req.params.qid, 10)) : null;
  const mime = q && q.figure_path ? figureMime(q.figure_path) : null;
  if (!mime) return res.status(404).send('Not found.');
  res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  res.sendFile(q.figure_path, { root: FIGURES_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).send('File missing.');
  });
});

// The answer is checked here. The key only leaves the server after the student has answered.
router.post('/practice/s/:sid(\\d+)/answer', needStudentJson, json, jsonErr, needCsrf, (req, res) => {
  const sess = mySession(req);
  if (!sess || sess.status !== 'active') return res.status(404).json({ error: 'This session has ended. Go back to the Library.' });
  const b = req.body || {};
  const qid = parseInt(b.question_id, 10);
  const conf = String(b.confidence || '');
  if (!['sure', 'unsure', 'guess'].includes(conf)) return res.status(400).json({ error: 'Choose how sure you are.' });

  const q = P.answerable(sess.id, qid);
  if (!q || q.qtype !== 'mcq') return res.status(404).json({ error: 'That question is not available.' });
  const opts = P.optionsWithKey(qid);
  const chosen = opts.find((o) => o.label === String(b.label || ''));
  if (!chosen) return res.status(400).json({ error: 'Choose an option.' });

  let rec = db.prepare('SELECT chosen_label, is_correct FROM attempts WHERE session_id = ? AND question_id = ?').get(sess.id, qid);
  if (!rec) {
    try {
      db.prepare(
        `INSERT INTO attempts (student_id, session_id, question_id, qtype, chosen_label, is_correct, confidence, seconds)
         VALUES (?, ?, ?, 'mcq', ?, ?, ?, ?)`
      ).run(req.student.id, sess.id, qid, chosen.label, chosen.is_correct ? 1 : 0, conf, clampSeconds(b.seconds));
    } catch (e) {
      if (isDbRule(e)) return res.status(400).json({ error: 'That answer could not be saved.' });
      throw e;
    }
    rec = { chosen_label: chosen.label, is_correct: chosen.is_correct ? 1 : 0 };
  }
  const right = opts.find((o) => o.is_correct);
  res.json({
    ok: true, chosen: rec.chosen_label, correct: !!rec.is_correct,
    correct_label: right ? right.label : null,
    explanation: q.explanation ? renderContent(q.explanation) : ''
  });
});

router.post('/practice/s/:sid(\\d+)/reveal', needStudentJson, json, jsonErr, needCsrf, (req, res) => {
  const sess = mySession(req);
  if (!sess || sess.status !== 'active') return res.status(404).json({ error: 'This session has ended.' });
  const q = P.answerable(sess.id, parseInt((req.body || {}).question_id, 10));
  if (!q || q.qtype !== 'written') return res.status(404).json({ error: 'That question is not available.' });
  res.json({
    ok: true,
    model_answer: renderContent(q.model_answer || ''),
    explanation: q.explanation ? renderContent(q.explanation) : ''
  });
});

router.post('/practice/s/:sid(\\d+)/rate', needStudentJson, json, jsonErr, needCsrf, (req, res) => {
  const sess = mySession(req);
  if (!sess || sess.status !== 'active') return res.status(404).json({ error: 'This session has ended.' });
  const b = req.body || {};
  const qid = parseInt(b.question_id, 10);
  const rating = String(b.rating || '');
  if (!['got_it', 'partly', 'missed'].includes(rating)) return res.status(400).json({ error: 'Choose how you did.' });
  const q = P.answerable(sess.id, qid);
  if (!q || q.qtype !== 'written') return res.status(404).json({ error: 'That question is not available.' });

  const exists = db.prepare('SELECT 1 FROM attempts WHERE session_id = ? AND question_id = ?').get(sess.id, qid);
  if (!exists) {
    try {
      db.prepare(
        `INSERT INTO attempts (student_id, session_id, question_id, qtype, self_rating, seconds)
         VALUES (?, ?, ?, 'written', ?, ?)`
      ).run(req.student.id, sess.id, qid, rating, clampSeconds(b.seconds));
    } catch (e) {
      if (isDbRule(e)) return res.status(400).json({ error: 'That rating could not be saved.' });
      throw e;
    }
  }
  res.json({ ok: true });
});

router.post('/practice/report', needStudentJson, json, jsonErr, needCsrf, (req, res) => {
  const b = req.body || {};
  const sess = P.getSession(req.student.id, parseInt(b.session_id, 10));
  const qid = parseInt(b.question_id, 10);
  const category = String(b.category || '');
  if (!sess || !P.answerable(sess.id, qid)) return res.status(404).json({ error: 'That question is not available.' });
  if (!['wrong_answer', 'unclear', 'typo', 'figure', 'other'].includes(category)) {
    return res.status(400).json({ error: 'Choose what is wrong.' });
  }
  const note = String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);

  const today = db.prepare(
    "SELECT COUNT(*) AS c FROM question_reports WHERE student_id = ? AND created_at > datetime('now', '-1 day')"
  ).get(req.student.id).c;
  if (today >= 20) return res.status(429).json({ error: 'You have sent a lot of reports today. Please try again tomorrow.' });

  const open = db.prepare("SELECT 1 FROM question_reports WHERE question_id = ? AND student_id = ? AND status = 'open'").get(qid, req.student.id);
  if (!open) {
    db.prepare('INSERT INTO question_reports (question_id, student_id, category, note) VALUES (?, ?, ?, ?)')
      .run(qid, req.student.id, category, note || null);
  }
  res.json({ ok: true });
});

/* ---------- results ---------- */
router.get('/practice/s/:sid(\\d+)/results', requireStudent, (req, res) => {
  const sess = mySession(req);
  if (!sess) return res.status(404).send('Not found.');
  if (sess.status === 'abandoned') return res.redirect(`/practice/${sess.paper_id}`);
  if (sess.status === 'active') {
    if (P.nextUnanswered(sess.id)) return res.redirect(`/practice/s/${sess.id}`);
    P.finishSession(sess.id);
  }
  res.set('Cache-Control', 'no-store');
  res.render('practice-results', {
    sess, yearLabel: yearLabel(sess.year),
    r: P.sessionResults(sess.id),
    reviewCount: P.reviewQuestionIds(req.student.id, sess.paper_id).length
  });
});

router.post('/practice/s/:sid(\\d+)/again', requireStudent, form, needCsrf, (req, res) => {
  const sess = mySession(req);
  if (!sess) return res.status(404).send('Not found.');
  const st = P.paperState(req.student.id, sess.paper_id);
  if (!st || !st.ready) return res.redirect(`/practice/${sess.paper_id}`);
  const ids = P.selectQuestions(req.student.id, sess.paper_id, { mode: 'same', fromSession: sess.id });
  if (!ids.length) return res.redirect(`/practice/${sess.paper_id}`);
  try {
    res.redirect(`/practice/s/${P.createSession(req.student.id, sess.paper_id, ids, !!sess.timed)}`);
  } catch (e) {
    if (isDbRule(e)) return res.redirect(`/practice/${sess.paper_id}`);
    throw e;
  }
});

module.exports = router;