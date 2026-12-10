const path = require('path');
const os = require('os');
const fs = require('fs');

const dbFile = path.join(os.tmpdir(), `pr-test-${Date.now()}.sqlite`);
process.env.DB_PATH = dbFile;

const { db } = require('../db');
const P = require('../lib/practice');
const { insightsFor } = require('../lib/insights');
const { exportStudent, eraseStudent } = require('../lib/privacy');

let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log((cond ? 'PASS  ' : 'FAIL  ') + label); };
const fails = (fn) => { try { fn(); return null; } catch (e) { return String(e.message); } };

const mkStaff = (n, role) => Number(db.prepare(
  'INSERT INTO staff (name, email, password_hash, role) VALUES (?, ?, ?, ?)').run(n, `${n}@t.l`, 'x', role).lastInsertRowid);
const uploader = mkStaff('up', 'uploader');
const checker = mkStaff('ck', 'checker');

const fac = Number(db.prepare("INSERT INTO faculties (name) VALUES ('F')").run().lastInsertRowid);
const dep = Number(db.prepare("INSERT INTO departments (faculty_id, name) VALUES (?, 'D')").run(fac).lastInsertRowid);
const course = Number(db.prepare("INSERT INTO courses (department_id, level, code, title) VALUES (?, 200, 'AAA 101', 'One')").run(dep).lastInsertRowid);
db.prepare('INSERT INTO staff_departments (staff_id, department_id) VALUES (?, ?)').run(checker, dep);
const tA = Number(db.prepare("INSERT INTO topics (course_id, name) VALUES (?, 'Topic A')").run(course).lastInsertRowid);
const tB = Number(db.prepare("INSERT INTO topics (course_id, name) VALUES (?, 'Topic B')").run(course).lastInsertRowid);
const paper = Number(db.prepare(
  "INSERT INTO papers (course_id, type, year, semester, pdf_path, status, created_by) VALUES (?, 'exam', 2022, 1, 'x.pdf', 'published', ?)"
).run(course, uploader).lastInsertRowid);

const mkStudent = (n) => Number(db.prepare('INSERT INTO students (name, email, password_hash) VALUES (?, ?, ?)').run(n, `${n}@s.l`, 'x').lastInsertRowid);
const s1 = mkStudent('s1');
const s2 = mkStudent('s2');
const order = Number(db.prepare(
  "INSERT INTO orders (student_id, total, provider, status, simulated) VALUES (?, 500, 'mtn', 'paid', 1)").run(s1).lastInsertRowid);
db.prepare('INSERT INTO purchases (student_id, paper_id, order_id, price) VALUES (?, ?, ?, 500)').run(s1, paper, order);

let pos = 1;
function mkQ(topic, o = {}) {
  const id = Number(db.prepare(
    `INSERT INTO questions (paper_id, position, qtype, body, topic_id, answer_source_type, answer_source_note, created_by)
     VALUES (?, ?, ?, 'Question?', ?, 'lecturer', 'Dr X', ?)`
  ).run(paper, pos++, o.written ? 'written' : 'mcq', topic, uploader).lastInsertRowid);
  if (o.written) db.prepare("UPDATE questions SET model_answer = 'Model answer text' WHERE id = ?").run(id);
  else db.prepare("INSERT INTO question_options (question_id, label, body, is_correct) VALUES (?, 'A', 'x', 0), (?, 'B', 'y', 1)").run(id, id);
  if (!o.draft) {
    db.prepare("UPDATE questions SET status = 'needs_check' WHERE id = ?").run(id);
    db.prepare("UPDATE questions SET status = 'approved', approved_by = ?, approved_at = datetime('now'), source_confirmed = 1 WHERE id = ?").run(checker, id);
  }
  return id;
}

const qa = [1, 2, 3, 4, 5, 6].map(() => mkQ(tA));
const qb = [1, 2, 3, 4, 5, 6].map(() => mkQ(tB));
const qw = mkQ(tA, { written: true });
const qOut = mkQ(tB);
const qDraft = mkQ(tB, { draft: true });

ok('a paper with an unapproved question is not ready', P.paperState(s1, paper).ready === false);
db.prepare('UPDATE questions SET archived = 1 WHERE id = ?').run(qDraft);
ok('it becomes ready when only approved questions remain', P.paperState(s1, paper).ready === true);
ok('a student who has not bought it does not own it', P.paperState(s2, paper).owned === false);

ok('a session needs a purchase', fails(() => P.createSession(s2, paper, [qa[0]], false)) !== null);
ok('a session cannot contain an unapproved question', fails(() => P.createSession(s1, paper, [qDraft], false)) !== null);

const all = P.selectQuestions(s1, paper, { mode: 'all' });
ok('all mode returns every approved question', all.length === 14);
ok('topics mode returns only that topic', P.selectQuestions(s1, paper, { mode: 'topics', topicIds: [tA] }).length === 7);
ok('the count limits the set', P.selectQuestions(s1, paper, { mode: 'all', count: 5 }).length === 5);

const sid = P.createSession(s1, paper, all.filter((id) => id !== qOut), false);
const ins = (student, session, q, label, conf, secs = 30) => db.prepare(
  `INSERT INTO attempts (student_id, session_id, question_id, qtype, chosen_label, is_correct, confidence, seconds)
   VALUES (?, ?, ?, 'mcq', ?, ?, ?, ?)`).run(student, session, q, label, label === 'B' ? 1 : 0, conf, secs);

ok('an answer for a question outside the session is refused', fails(() => ins(s1, sid, qOut, 'B', 'sure')) !== null);
ok('another student cannot answer in this session', fails(() => ins(s2, sid, qa[0], 'B', 'sure')) !== null);
ok('a multiple-choice answer without confidence is refused', fails(() => db.prepare(
  "INSERT INTO attempts (student_id, session_id, question_id, qtype, chosen_label, is_correct, seconds) VALUES (?, ?, ?, 'mcq', 'A', 0, 5)"
).run(s1, sid, qa[0])) !== null);

// Topic A: four sure-but-wrong, one right and sure, one guessed right. Topic B: five sure and right, one unsure and right.
const plan = [
  [qa[0], 'A', 'sure'], [qa[1], 'A', 'sure'], [qa[2], 'A', 'sure'], [qa[3], 'A', 'sure'],
  [qa[4], 'B', 'sure'], [qa[5], 'B', 'guess'],
  [qb[0], 'B', 'sure'], [qb[1], 'B', 'sure'], [qb[2], 'B', 'sure'], [qb[3], 'B', 'sure'],
  [qb[4], 'B', 'sure'], [qb[5], 'B', 'unsure']
];
plan.slice(0, 9).forEach((p) => ins(s1, sid, p[0], p[1], p[2]));
ok('duplicate answers in a session are refused', fails(() => ins(s1, sid, qa[0], 'B', 'sure')) !== null);
ok('before 10 answers the insights are not ready', insightsFor(s1).ready === false);
plan.slice(9).forEach((p) => ins(s1, sid, p[0], p[1], p[2]));
db.prepare("INSERT INTO attempts (student_id, session_id, question_id, qtype, self_rating, seconds) VALUES (?, ?, ?, 'written', 'partly', 40)").run(s1, sid, qw);

ok('the next unanswered question is none once all are answered', P.nextUnanswered(sid) === null);
P.finishSession(sid);
const r = P.sessionResults(sid);
ok('results count the multiple-choice questions', r.mcqTotal === 12 && r.correct === 8);
ok('results group the answers by confidence',
  r.groups.solid === 6 && r.groups.unsure_right === 2 && r.groups.sure_wrong === 4 && r.groups.gap === 0);
ok('results keep written ratings separate', r.written.partly === 1 && r.written.total === 1);
ok('topics are labelled once they have enough answers',
  r.topics.find((t) => t.name === 'Topic A').label === 'weak' && r.topics.find((t) => t.name === 'Topic B').label === 'strong');

const review = P.reviewQuestionIds(s1, paper);
ok('the review set holds wrong, unsure and partly-rated questions', review.length === 7);

const ins2 = insightsFor(s1);
ok('insights are ready after 10 answers', ins2.ready === true);
ok('insights notice the sure-but-wrong answers',
  ins2.items.some((i) => i.text.startsWith('You were sure about 4 answers') && i.text.includes('Topic A')));
ok('insights name the weakest topic', ins2.items.some((i) => i.text.includes('weakest area is Topic A: 2 of 6')));
ok('insights name the strongest topic', ins2.items.some((i) => i.text.includes('strongest in Topic B: 6 of 6')));
ok('insights suggest a review', ins2.review && ins2.review.count === 7 && ins2.review.paperId === paper);

const sid3 = P.createSession(s1, paper, all.slice(0, 3), false);
const sid4 = P.createSession(s1, paper, all.slice(0, 3), false);
ok('starting a new session closes the unfinished one',
  db.prepare('SELECT status FROM practice_sessions WHERE id = ?').get(sid3).status === 'abandoned' &&
  db.prepare('SELECT status FROM practice_sessions WHERE id = ?').get(sid4).status === 'active');

const exported = exportStudent(s1);
ok('the export holds the answers and no password', exported.answers.length === 13 && !JSON.stringify(exported).includes('password'));
eraseStudent(s1);
ok('erasing removes the learning history',
  db.prepare('SELECT COUNT(*) AS c FROM attempts WHERE student_id = ?').get(s1).c === 0 &&
  db.prepare('SELECT COUNT(*) AS c FROM practice_sessions WHERE student_id = ?').get(s1).c === 0);
const gone = db.prepare('SELECT name, email, phone, active FROM students WHERE id = ?').get(s1);
ok('erasing anonymizes the account', gone.name === 'Deleted student' && gone.email.startsWith('deleted-') && gone.phone === null && gone.active === 0);
ok('erasing keeps the purchase record', db.prepare('SELECT COUNT(*) AS c FROM purchases WHERE student_id = ?').get(s1).c === 1);

db.close();
for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbFile + ext); } catch (e) { /* ignore */ } }
console.log(failed === 0 ? '\nAll checks passed.' : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);