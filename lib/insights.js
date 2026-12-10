const { db } = require('../db');
const { INSIGHT_MIN_ANSWERS, TOPIC_MIN_ANSWERS } = require('../config');

const NUM_SQL = `(SELECT COUNT(*) FROM questions q2 WHERE q2.paper_id = q.paper_id AND q2.archived = 0
   AND (q2.position < q.position OR (q2.position = q.position AND q2.id <= q.id)))`;

const dur = (s) => { s = Math.round(s); return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`; };

// The latest attempt for each multiple-choice question
function latestMcq(studentId) {
  return db.prepare(
    `WITH latest AS (
       SELECT a.*, ROW_NUMBER() OVER (PARTITION BY a.question_id ORDER BY a.id DESC) AS rn
       FROM attempts a WHERE a.student_id = ? AND a.qtype = 'mcq')
     SELECT l.question_id, l.is_correct, l.confidence, l.seconds,
            CAST(julianday('now') - julianday(l.created_at) AS INTEGER) AS days_ago,
            t.name AS topic_name, c.code, ${NUM_SQL} AS num
     FROM latest l
     JOIN questions q ON q.id = l.question_id
     JOIN papers p ON p.id = q.paper_id
     JOIN courses c ON c.id = p.course_id
     LEFT JOIN topics t ON t.id = q.topic_id
     WHERE l.rn = 1 AND q.status = 'approved' AND q.archived = 0`
  ).all(studentId);
}

function reviewTarget(studentId) {
  const row = db.prepare(
    `WITH latest AS (
       SELECT a.question_id, a.qtype, a.is_correct, a.confidence, a.self_rating,
              ROW_NUMBER() OVER (PARTITION BY a.question_id ORDER BY a.id DESC) AS rn
       FROM attempts a WHERE a.student_id = ?)
     SELECT q.paper_id, c.code, COUNT(*) AS n
     FROM latest l
     JOIN questions q ON q.id = l.question_id
     JOIN papers p ON p.id = q.paper_id
     JOIN courses c ON c.id = p.course_id
     JOIN purchases pu ON pu.paper_id = p.id AND pu.student_id = ?
     JOIN paper_readiness pr ON pr.paper_id = p.id AND pr.digital_ready = 1
     WHERE l.rn = 1 AND q.status = 'approved' AND q.archived = 0
       AND p.status = 'published' AND p.archived = 0
       AND ((l.qtype = 'mcq' AND (l.is_correct = 0 OR l.confidence <> 'sure'))
         OR (l.qtype = 'written' AND l.self_rating <> 'got_it'))
     GROUP BY q.paper_id ORDER BY n DESC LIMIT 1`
  ).get(studentId, studentId);
  if (!row) return null;
  const avg = db.prepare("SELECT AVG(seconds) AS a FROM attempts WHERE student_id = ? AND seconds > 0").get(studentId).a || 45;
  return { paperId: row.paper_id, code: row.code, count: row.n, minutes: Math.max(1, Math.round((row.n * avg) / 60)) };
}

function insightsFor(studentId) {
  const answered = db.prepare("SELECT COUNT(*) AS c FROM attempts WHERE student_id = ? AND qtype = 'mcq'").get(studentId).c;
  const owned = db.prepare(
    `SELECT COUNT(*) AS c FROM purchases pu
     JOIN papers p ON p.id = pu.paper_id JOIN paper_readiness pr ON pr.paper_id = p.id
     WHERE pu.student_id = ? AND pr.digital_ready = 1 AND p.status = 'published' AND p.archived = 0`
  ).get(studentId).c;

  const out = {
    show: answered > 0 || owned > 0, ready: answered >= INSIGHT_MIN_ANSWERS,
    answered, needed: INSIGHT_MIN_ANSWERS, items: [], review: null
  };
  if (!out.show || !out.ready) return out;

  const rows = latestMcq(studentId);
  const ref = (r) => `${r.code} · Q${r.num}`;

  const byTopic = new Map();
  rows.forEach((r) => {
    if (!r.topic_name) return;
    const t = byTopic.get(r.topic_name) || { name: r.topic_name, n: 0, correct: 0, secs: 0, last: 1e9, rows: [] };
    t.n += 1; t.correct += r.is_correct ? 1 : 0; t.secs += r.seconds;
    t.last = Math.min(t.last, r.days_ago); t.rows.push(r);
    byTopic.set(r.topic_name, t);
  });
  const topics = [...byTopic.values()].filter((t) => t.n >= TOPIC_MIN_ANSWERS);
  const acc = (t) => t.correct / t.n;
  const c = {};

  const sw = rows.filter((r) => !r.is_correct && r.confidence === 'sure');
  if (sw.length >= 2) {
    const cnt = new Map();
    sw.forEach((r) => { if (r.topic_name) cnt.set(r.topic_name, (cnt.get(r.topic_name) || 0) + 1); });
    const top = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0];
    let text = `You were sure about ${sw.length} answers that turned out to be wrong.`;
    if (top && top[1] >= 2) text += ` ${top[1]} of them were in ${top[0]}.`;
    c.sure_wrong = { text, evidence: sw.map(ref) };
  }

  const weakest = topics.filter((t) => acc(t) <= 0.5).sort((a, b) => acc(a) - acc(b) || b.n - a.n)[0];
  if (weakest) {
    c.weakest = {
      text: `Your weakest area is ${weakest.name}: ${weakest.correct} of ${weakest.n} correct. It's worth another look.`,
      evidence: weakest.rows.map(ref)
    };
  }

  const guesses = rows.filter((r) => r.confidence === 'guess');
  if (guesses.length >= 3) {
    const g = guesses.filter((r) => r.is_correct).length;
    c.lucky = {
      text: `You guessed on ${guesses.length} questions and got ${g} right. Those answers aren't safe yet.`,
      evidence: guesses.map(ref)
    };
  }

  const timed = rows.filter((r) => r.seconds > 0);
  if (timed.length >= 6) {
    let best = null;
    topics.forEach((t) => {
      const rest = timed.filter((r) => r.topic_name !== t.name);
      if (rest.length < 3) return;
      const restAvg = rest.reduce((s, r) => s + r.seconds, 0) / rest.length;
      const avg = t.secs / t.n;
      if (avg >= restAvg * 1.5 && avg - restAvg >= 20 && (!best || avg - restAvg > best.diff)) {
        best = { t, avg, restAvg, diff: avg - restAvg };
      }
    });
    if (best) {
      c.slow = {
        text: `You take the longest on ${best.t.name}: about ${dur(best.avg)} per question, compared with ${dur(best.restAvg)} elsewhere.`,
        evidence: best.t.rows.map(ref)
      };
    }
  }

  const stale = topics.filter((t) => t.last >= 7).sort((a, b) => b.last - a.last)[0];
  if (stale) {
    c.neglected = {
      text: `You haven't practised ${stale.name} in ${stale.last} days.`,
      evidence: stale.rows.map(ref)
    };
  }

  const strongest = topics.filter((t) => acc(t) >= 0.8).sort((a, b) => acc(b) - acc(a) || b.n - a.n)[0];
  const strong = strongest ? {
    text: `You're strongest in ${strongest.name}: ${strongest.correct} of ${strongest.n} correct.`,
    evidence: strongest.rows.map(ref)
  } : null;

  const main = ['sure_wrong', 'weakest', 'lucky', 'slow', 'neglected'].map((k) => c[k]).filter(Boolean).slice(0, 3);
  out.items = strong ? [...main, strong] : main;
  if (out.items.length === 0) {
    out.items = [{ text: `You've answered ${answered} questions so far. Keep going and I'll have more to tell you.`, evidence: [] }];
  }
  out.review = reviewTarget(studentId);
  return out;
}

module.exports = { insightsFor };