const crypto = require('crypto');
const { db } = require('../db');
const { TOPIC_MIN_ANSWERS } = require('../config');

const APPROVED = "q.status = 'approved' AND q.archived = 0";

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function paperState(studentId, paperId) {
  const row = db.prepare(
    `SELECT p.id, p.type, p.year, p.semester, p.status, p.archived, c.code, c.title,
            (SELECT COUNT(*) FROM purchases pu WHERE pu.student_id = ? AND pu.paper_id = p.id) AS owned,
            COALESCE(pr.digital_ready, 0) AS digital_ready, COALESCE(pr.total, 0) AS total
     FROM papers p
     JOIN courses c ON c.id = p.course_id
     LEFT JOIN paper_readiness pr ON pr.paper_id = p.id
     WHERE p.id = ?`
  ).get(studentId, paperId);
  if (!row) return null;
  row.owned = row.owned > 0;
  row.live = row.status === 'published' && !row.archived;
  row.ready = row.live && row.digital_ready === 1;
  return row;
}

function topicCounts(paperId) {
  return db.prepare(
    `SELECT t.id, t.name, COUNT(q.id) AS n
     FROM questions q JOIN topics t ON t.id = q.topic_id
     WHERE q.paper_id = ? AND ${APPROVED} AND t.archived = 0
     GROUP BY t.id ORDER BY t.name COLLATE NOCASE`
  ).all(paperId);
}

// Questions whose latest attempt was wrong, unsure, or self-rated below "got it"
function reviewQuestionIds(studentId, paperId) {
  return db.prepare(
    `WITH latest AS (
       SELECT a.question_id, a.qtype, a.is_correct, a.confidence, a.self_rating,
              ROW_NUMBER() OVER (PARTITION BY a.question_id ORDER BY a.id DESC) AS rn
       FROM attempts a WHERE a.student_id = ?)
     SELECT q.id FROM latest l JOIN questions q ON q.id = l.question_id
     WHERE l.rn = 1 AND q.paper_id = ? AND ${APPROVED}
       AND ((l.qtype = 'mcq' AND (l.is_correct = 0 OR l.confidence <> 'sure'))
         OR (l.qtype = 'written' AND l.self_rating <> 'got_it'))
     ORDER BY q.position, q.id`
  ).all(studentId, paperId).map((r) => r.id);
}

// o: { mode: 'all' | 'topics' | 'review' | 'same', topicIds, count, fromSession }
function selectQuestions(studentId, paperId, o) {
  let ids;
  if (o.mode === 'review') {
    ids = reviewQuestionIds(studentId, paperId);
  } else if (o.mode === 'topics') {
    const t = (o.topicIds || []).filter((n) => Number.isInteger(n) && n > 0);
    if (!t.length) return [];
    ids = db.prepare(
      `SELECT q.id FROM questions q
       WHERE q.paper_id = ? AND ${APPROVED} AND q.topic_id IN (${t.map(() => '?').join(',')})`
    ).all(paperId, ...t).map((r) => r.id);
  } else if (o.mode === 'same') {
    ids = db.prepare(
      `SELECT sq.question_id AS id FROM session_questions sq JOIN questions q ON q.id = sq.question_id
       WHERE sq.session_id = ? AND ${APPROVED}`
    ).all(o.fromSession).map((r) => r.id);
  } else {
    ids = db.prepare(
      `SELECT q.id FROM questions q WHERE q.paper_id = ? AND ${APPROVED} ORDER BY q.position, q.id`
    ).all(paperId).map((r) => r.id);
  }
  shuffle(ids);
  if (o.count && o.count > 0) ids = ids.slice(0, o.count);
  return ids;
}

function createSession(studentId, paperId, ids, timed) {
  return db.transaction(() => {
    db.prepare("UPDATE practice_sessions SET status = 'abandoned' WHERE student_id = ? AND paper_id = ? AND status = 'active'")
      .run(studentId, paperId);
    const info = db.prepare('INSERT INTO practice_sessions (student_id, paper_id, timed) VALUES (?, ?, ?)')
      .run(studentId, paperId, timed ? 1 : 0);
    const sid = Number(info.lastInsertRowid);
    const add = db.prepare('INSERT INTO session_questions (session_id, position, question_id) VALUES (?, ?, ?)');
    ids.forEach((qid, i) => add.run(sid, i + 1, qid));
    return sid;
  })();
}

function getSession(studentId, sid) {
  return db.prepare(
    `SELECT s.*, p.type AS ptype, p.year, p.semester, c.code, c.title
     FROM practice_sessions s JOIN papers p ON p.id = s.paper_id JOIN courses c ON c.id = p.course_id
     WHERE s.id = ? AND s.student_id = ?`
  ).get(sid, studentId) || null;
}

function progress(sid) {
  const total = db.prepare(
    `SELECT COUNT(*) AS c FROM session_questions sq JOIN questions q ON q.id = sq.question_id
     WHERE sq.session_id = ? AND ${APPROVED}`).get(sid).c;
  const answered = db.prepare(
    `SELECT COUNT(*) AS c FROM attempts a JOIN questions q ON q.id = a.question_id
     WHERE a.session_id = ? AND ${APPROVED}`).get(sid).c;
  return { total, answered };
}

function activeSession(studentId, paperId) {
  const s = db.prepare(
    "SELECT id FROM practice_sessions WHERE student_id = ? AND paper_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1"
  ).get(studentId, paperId);
  if (!s) return null;
  const p = progress(s.id);
  return p.total > 0 && p.answered < p.total ? { id: s.id, ...p } : null;
}

function nextUnanswered(sid) {
  return db.prepare(
    `SELECT sq.position, sq.question_id FROM session_questions sq
     JOIN questions q ON q.id = sq.question_id AND ${APPROVED}
     WHERE sq.session_id = ?
       AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.session_id = sq.session_id AND a.question_id = sq.question_id)
     ORDER BY sq.position LIMIT 1`
  ).get(sid) || null;
}

// Never includes the correct answer
function loadQuestion(qid) {
  const q = db.prepare(
    `SELECT q.id, q.paper_id, q.qtype, q.body, q.figure_path, t.name AS topic_name
     FROM questions q LEFT JOIN topics t ON t.id = q.topic_id WHERE q.id = ?`).get(qid);
  if (!q) return null;
  q.options = db.prepare('SELECT label, body FROM question_options WHERE question_id = ? ORDER BY label').all(qid);
  return q;
}

const optionsWithKey = (qid) => db.prepare(
  'SELECT label, body, is_correct FROM question_options WHERE question_id = ? ORDER BY label').all(qid);

function answerable(sid, qid) {
  return db.prepare(
    `SELECT q.* FROM questions q JOIN session_questions sq ON sq.question_id = q.id
     WHERE sq.session_id = ? AND q.id = ? AND ${APPROVED}`).get(sid, qid) || null;
}

function elapsedSoFar(sid) {
  return db.prepare('SELECT COALESCE(SUM(seconds), 0) AS s FROM attempts WHERE session_id = ?').get(sid).s;
}

function finishSession(sid) {
  db.prepare(
    "UPDATE practice_sessions SET status = 'finished', finished_at = datetime('now'), elapsed_seconds = ? WHERE id = ? AND status = 'active'"
  ).run(elapsedSoFar(sid), sid);
}

function classify(r) {
  if (r.is_correct) return r.confidence === 'sure' ? 'solid' : 'unsure_right';
  return r.confidence === 'sure' ? 'sure_wrong' : 'gap';
}

function sessionResults(sid) {
  const rows = db.prepare(
    `SELECT a.qtype, a.is_correct, a.confidence, a.self_rating, a.seconds, t.name AS topic_name
     FROM attempts a JOIN questions q ON q.id = a.question_id LEFT JOIN topics t ON t.id = q.topic_id
     WHERE a.session_id = ?`).all(sid);
  const mcq = rows.filter((r) => r.qtype === 'mcq');
  const written = rows.filter((r) => r.qtype === 'written');
  const correct = mcq.filter((r) => r.is_correct).length;
  const groups = { solid: 0, unsure_right: 0, sure_wrong: 0, gap: 0 };
  mcq.forEach((r) => { groups[classify(r)] += 1; });

  const byTopic = new Map();
  mcq.forEach((r) => {
    const name = r.topic_name || 'No topic';
    const t = byTopic.get(name) || { name, n: 0, correct: 0 };
    t.n += 1; t.correct += r.is_correct ? 1 : 0;
    byTopic.set(name, t);
  });
  const topics = [...byTopic.values()].map((t) => {
    const acc = Math.round((100 * t.correct) / t.n);
    let label = 'thin';
    if (t.n >= TOPIC_MIN_ANSWERS) label = acc >= 80 ? 'strong' : (acc <= 50 ? 'weak' : 'ok');
    return { ...t, accuracy: acc, label };
  }).sort((a, b) => a.accuracy - b.accuracy);

  const totalSeconds = rows.reduce((s, r) => s + r.seconds, 0);
  return {
    mcqTotal: mcq.length, correct,
    accuracy: mcq.length ? Math.round((100 * correct) / mcq.length) : null,
    groups,
    written: {
      total: written.length,
      got_it: written.filter((r) => r.self_rating === 'got_it').length,
      partly: written.filter((r) => r.self_rating === 'partly').length,
      missed: written.filter((r) => r.self_rating === 'missed').length
    },
    totalSeconds, avgSeconds: rows.length ? Math.round(totalSeconds / rows.length) : 0,
    topics
  };
}

module.exports = {
  paperState, topicCounts, reviewQuestionIds, selectQuestions, createSession, getSession,
  progress, activeSession, nextUnanswered, loadQuestion, optionsWithKey, answerable,
  elapsedSoFar, finishSession, sessionResults
};