const path = require('path');
const os = require('os');
const fs = require('fs');

const dbFile = path.join(os.tmpdir(), `qc-test-${Date.now()}.sqlite`);
process.env.DB_PATH = dbFile;

const { db, logQuestionEvent } = require('../db');
const { canCheckQuestion } = require('../lib/permissions');
const { queueFor } = require('../lib/question-queue');

let failed = 0;
const ok = (label, cond) => { if (!cond) failed++; console.log((cond ? 'PASS  ' : 'FAIL  ') + label); };
const fails = (fn) => { try { fn(); return null; } catch (e) { return String(e.message); } };

let n = 0;
const mk = (name, role) => {
  const id = Number(db.prepare('INSERT INTO staff (name, email, password_hash, role) VALUES (?, ?, ?, ?)')
    .run(name, `s${++n}@t.l`, 'x', role).lastInsertRowid);
  return { id, name, role };
};

const fac = Number(db.prepare("INSERT INTO faculties (name) VALUES ('F')").run().lastInsertRowid);
const dep = Number(db.prepare("INSERT INTO departments (faculty_id, name) VALUES (?, 'D')").run(fac).lastInsertRowid);
const course = Number(db.prepare("INSERT INTO courses (department_id, level, code, title) VALUES (?, 200, 'AAA 101', 'One')").run(dep).lastInsertRowid);

const uploader = mk('uploader', 'uploader');
const reviewer = mk('reviewer', 'reviewer');
const manager = mk('manager', 'manager');
const chk1 = mk('chk1', 'checker');
const chk3 = mk('chk3', 'checker');
const chkOut = mk('chkOut', 'checker');   // no departments
[chk1, chk3].forEach((c) => db.prepare('INSERT INTO staff_departments (staff_id, department_id) VALUES (?, ?)').run(c.id, dep));

let yr = 2000;
const mkPaper = () => Number(db.prepare(
  "INSERT INTO papers (course_id, type, year, semester, created_by) VALUES (?, 'exam', ?, 1, ?)"
).run(course, yr++, uploader.id).lastInsertRowid);
const paper = mkPaper();

let pos = 1;
function mkQ(creatorId, o = {}) {
  const pid = o.paper || paper;
  const id = Number(db.prepare(
    'INSERT INTO questions (paper_id, position, qtype, body, created_by, origin) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(pid, pos++, 'mcq', 'What is 2+2?', creatorId, o.origin || 'manual').lastInsertRowid);
  logQuestionEvent(id, creatorId, 'created');
  db.prepare("UPDATE questions SET answer_source_type = 'lecturer', answer_source_note = 'Dr Test' WHERE id = ?").run(id);
  db.prepare("INSERT INTO question_options (question_id, label, body, is_correct) VALUES (?, 'A', '3', 0), (?, 'B', '4', 1)").run(id, id);
  db.prepare("UPDATE questions SET status = 'needs_check' WHERE id = ?").run(id);
  logQuestionEvent(id, creatorId, 'submitted');
  return id;
}
const approve = (qid, by, conf = 1) => db.prepare(
  "UPDATE questions SET status = 'approved', approved_by = ?, approved_at = datetime('now'), source_confirmed = ? WHERE id = ?"
).run(by, conf, qid);
const row = (id) => db.prepare('SELECT * FROM questions WHERE id = ?').get(id);

// Who may approve
const qa = mkQ(uploader.id);
ok('a manager cannot approve', fails(() => approve(qa, manager.id)) !== null);
ok('a reviewer cannot approve', fails(() => approve(qa, reviewer.id)) !== null);
ok('an uploader cannot approve', fails(() => approve(qa, uploader.id)) !== null);
ok('a checker outside the department cannot approve', fails(() => approve(qa, chkOut.id)) !== null);
ok('an assigned checker can approve', fails(() => approve(qa, chk1.id)) === null);
ok('the approval is recorded', row(qa).status === 'approved' && row(qa).approved_by === chk1.id);

// Reopening wipes the approval
db.prepare("UPDATE questions SET status = 'draft' WHERE id = ?").run(qa);
ok('reopening clears the approval', row(qa).approved_by === null && row(qa).approved_at === null);
ok('a draft cannot be approved directly', fails(() => approve(qa, chk1.id)) !== null);

// The person rule
const qb = mkQ(uploader.id);
logQuestionEvent(qb, chk3.id, 'edited');
ok('a checker who edited a question cannot approve it', fails(() => approve(qb, chk3.id)) !== null);
ok('the permission check agrees', canCheckQuestion(chk3, qb).ok === false);
ok('another checker can approve it', canCheckQuestion(chk1, qb).ok === true);

const qc = mkQ(chk3.id);
ok('a checker who created a question cannot approve it', fails(() => approve(qc, chk3.id)) !== null);

// AI-assisted questions
const qd = mkQ(uploader.id, { origin: 'ai' });
ok('an AI-assisted question needs the source confirmation', fails(() => approve(qd, chk1.id, 0)) !== null);
ok('an AI-assisted question approves once confirmed', fails(() => approve(qd, chk1.id, 1)) === null);
const qf = mkQ(uploader.id, { origin: 'ai' });
ok('the AI flag cannot be removed after submission',
  fails(() => db.prepare("UPDATE questions SET origin = 'manual' WHERE id = ?").run(qf)) !== null);

// The queue
const qe = mkQ(uploader.id);
const q3 = queueFor(chk3);
ok('the queue hides questions the checker touched', q3.items.every((i) => i.id !== qb && i.id !== qc));
ok('the queue counts the hidden ones', q3.hidden === 2);
ok('the queue shows other questions', q3.items.some((i) => i.id === qe));
const qOut = queueFor(chkOut);
ok('a checker with no departments sees nothing', qOut.items.length === 0 && qOut.noDepartments === true);
ok('a non-checker has no queue', queueFor(manager).items.length === 0);

// Paper readiness
const r1 = db.prepare('SELECT * FROM paper_readiness WHERE paper_id = ?').get(paper);
ok('a paper with unapproved questions is not ready', r1.digital_ready === 0);
const paper2 = mkPaper();
ok('a paper with no questions is not ready', db.prepare('SELECT digital_ready AS d FROM paper_readiness WHERE paper_id = ?').get(paper2).d === 0);
const qg = mkQ(uploader.id, { paper: paper2 });
approve(qg, chk1.id);
ok('a paper with every question approved is ready',
  db.prepare('SELECT digital_ready AS d FROM paper_readiness WHERE paper_id = ?').get(paper2).d === 1);
const qh = mkQ(uploader.id, { paper: paper2 });
ok('a new unapproved question makes it not ready again',
  db.prepare('SELECT digital_ready AS d FROM paper_readiness WHERE paper_id = ?').get(paper2).d === 0);
db.prepare('UPDATE questions SET archived = 1 WHERE id = ?').run(qh);
ok('archived questions do not count',
  db.prepare('SELECT digital_ready AS d FROM paper_readiness WHERE paper_id = ?').get(paper2).d === 1);

db.close();
for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbFile + ext); } catch (e) { /* ignore */ } }
console.log(failed === 0 ? '\nAll checks passed.' : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);