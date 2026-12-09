const path = require('path');
const os = require('os');
const fs = require('fs');

const dbFile = path.join(os.tmpdir(), `q-test-${Date.now()}.sqlite`);
process.env.DB_PATH = dbFile;

const { db } = require('../db');
const { renderContent } = require('../lib/content');

let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log((cond ? 'PASS  ' : 'FAIL  ') + label); };
const fails = (fn) => { try { fn(); return null; } catch (e) { return String(e.message); } };

const staff = Number(db.prepare(
  "INSERT INTO staff (name, email, password_hash, role) VALUES ('u', 'u@t.l', 'x', 'uploader')").run().lastInsertRowid);
const fac = Number(db.prepare("INSERT INTO faculties (name) VALUES ('F')").run().lastInsertRowid);
const dep = Number(db.prepare("INSERT INTO departments (faculty_id, name) VALUES (?, 'D')").run(fac).lastInsertRowid);
const c1 = Number(db.prepare("INSERT INTO courses (department_id, level, code, title) VALUES (?, 200, 'AAA 101', 'One')").run(dep).lastInsertRowid);
const c2 = Number(db.prepare("INSERT INTO courses (department_id, level, code, title) VALUES (?, 200, 'BBB 102', 'Two')").run(dep).lastInsertRowid);
const paper = Number(db.prepare(
  "INSERT INTO papers (course_id, type, year, semester, created_by) VALUES (?, 'exam', 2022, 1, ?)").run(c1, staff).lastInsertRowid);
const topic1 = Number(db.prepare("INSERT INTO topics (course_id, name) VALUES (?, 'T1')").run(c1).lastInsertRowid);
const topic2 = Number(db.prepare("INSERT INTO topics (course_id, name) VALUES (?, 'T2')").run(c2).lastInsertRowid);

let pos = 1;
const mkQ = (type = 'mcq', topic = null) => Number(db.prepare(
  'INSERT INTO questions (paper_id, position, qtype, body, topic_id, created_by) VALUES (?, ?, ?, ?, ?, ?)'
).run(paper, pos++, type, 'What is 2+2?', topic, staff).lastInsertRowid);
const setStatus = (id, s) => db.prepare('UPDATE questions SET status = ? WHERE id = ?').run(s, id);
const addOpt = (q, l, b, c) => db.prepare(
  'INSERT INTO question_options (question_id, label, body, is_correct) VALUES (?, ?, ?, ?)').run(q, l, b, c);
const setSource = (id) => db.prepare(
  "UPDATE questions SET answer_source_type = 'lecturer', answer_source_note = 'Dr Test' WHERE id = ?").run(id);

// Submission rules
const q1 = mkQ();
ok('cannot submit without an answer source', fails(() => setStatus(q1, 'needs_check')) !== null);
setSource(q1);
ok('cannot submit a multiple-choice question without options', fails(() => setStatus(q1, 'needs_check')) !== null);
addOpt(q1, 'A', '3', 0); addOpt(q1, 'B', '4', 1); addOpt(q1, 'C', '5', 1);
ok('cannot submit with two correct options', fails(() => setStatus(q1, 'needs_check')) !== null);
db.prepare("UPDATE question_options SET is_correct = 0 WHERE question_id = ? AND label = 'C'").run(q1);
ok('can submit a complete multiple-choice question', fails(() => setStatus(q1, 'needs_check')) === null);

// Locking
ok('cannot edit the text of a submitted question',
  fails(() => db.prepare("UPDATE questions SET body = 'changed' WHERE id = ?").run(q1)) !== null);
ok('cannot add an option to a submitted question', fails(() => addOpt(q1, 'D', '6', 0)) !== null);
ok('cannot change an option of a submitted question',
  fails(() => db.prepare("UPDATE question_options SET body = 'x' WHERE question_id = ?").run(q1)) !== null);
ok('cannot delete an option of a submitted question',
  fails(() => db.prepare('DELETE FROM question_options WHERE question_id = ?').run(q1)) !== null);
setStatus(q1, 'draft');
ok('can edit again after reopening',
  fails(() => db.prepare("UPDATE questions SET body = 'new text here' WHERE id = ?").run(q1)) === null);
ok('can change options after reopening', fails(() => addOpt(q1, 'D', '6', 0)) === null);

// Written questions
const q2 = mkQ('written');
setSource(q2);
ok('cannot submit a written question without a model answer', fails(() => setStatus(q2, 'needs_check')) !== null);
db.prepare("UPDATE questions SET model_answer = 'A full model answer.' WHERE id = ?").run(q2);
ok('can submit a written question with a model answer', fails(() => setStatus(q2, 'needs_check')) === null);

// Topics
ok('a topic from another course is refused', fails(() => mkQ('mcq', topic2)) !== null);
ok('a topic from the same course is accepted', fails(() => mkQ('mcq', topic1)) === null);

// History cannot be changed
db.prepare("INSERT INTO question_events (question_id, staff_id, action) VALUES (?, ?, 'created')").run(q1, staff);
ok('history cannot be edited',
  fails(() => db.prepare("UPDATE question_events SET action = 'approved'").run()) !== null);
ok('history cannot be deleted', fails(() => db.prepare('DELETE FROM question_events').run()) !== null);

// Safe display
const evil = renderContent('<script>alert(1)</script> <img src=x onerror=alert(1)>');
ok('HTML typed by staff is escaped', !evil.includes('<script') && !evil.includes('<img'));
ok('inline maths is rendered', renderContent('Value $x^2$ here').includes('katex'));
ok('display maths is rendered', renderContent('$$\\frac{a}{b}$$').includes('katex-display'));
ok('an escaped dollar stays a dollar', (() => {
  const h = renderContent('Costs \\$5 and \\$6');
  return h.includes('$5') && !h.includes('katex');
})());
ok('dollar amounts are not treated as maths', !renderContent('It costs $5 and $6 today').includes('katex'));
ok('code blocks are rendered', (() => {
  const h = renderContent('```\nint x = 1 < 2;\n```');
  return h.includes('<pre class="qcode">') && h.includes('int x = 1 &lt; 2;');
})());
ok('maths cannot make links', !renderContent('$\\href{javascript:alert(1)}{x}$').includes('<a '));

db.close();
for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbFile + ext); } catch (e) { /* ignore */ } }
console.log(failed === 0 ? '\nAll checks passed.' : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);