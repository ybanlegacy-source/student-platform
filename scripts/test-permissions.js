const path = require('path');
const os = require('os');
const fs = require('fs');

// Throwaway database: your real data is never touched
const dbFile = path.join(os.tmpdir(), `perm-test-${Date.now()}.sqlite`);
process.env.DB_PATH = dbFile;

const { db, logPaperEvent } = require('../db');
const { canReview, canPublish } = require('../lib/permissions');

const mk = (name, role) => {
  const id = Number(db.prepare(
    'INSERT INTO staff (name, email, password_hash, role) VALUES (?, ?, ?, ?)'
  ).run(name, `${name}@test.local`, 'x', role).lastInsertRowid);
  return { id, name, role };
};

const fac = Number(db.prepare("INSERT INTO faculties (name) VALUES ('F')").run().lastInsertRowid);
const dep = Number(db.prepare("INSERT INTO departments (faculty_id, name) VALUES (?, 'D')").run(fac).lastInsertRowid);
const course = Number(db.prepare(
  "INSERT INTO courses (department_id, level, code, title) VALUES (?, 200, 'T101', 'Test')"
).run(dep).lastInsertRowid);

let year = 2000;
const mkPaper = (creator) => {
  const id = Number(db.prepare(
    "INSERT INTO papers (course_id, type, year, semester, created_by) VALUES (?, 'exam', ?, 1, ?)"
  ).run(course, year++, creator.id).lastInsertRowid);
  logPaperEvent(id, creator.id, 'created');
  return id;
};

const uploader = mk('uploader1', 'uploader');
const uploader2 = mk('uploader2', 'uploader');
const revCreator = mk('rev_creator', 'reviewer');
const revEditor = mk('rev_editor', 'reviewer');
const revFresh = mk('rev_fresh', 'reviewer');
const mgr = mk('mgr', 'manager');

let failed = 0;
const check = (label, got, want) => {
  const ok = got === want;
  if (!ok) failed++;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label);
};

// 1. Reviewer who created the paper is blocked
const p1 = mkPaper(revCreator);
check('creator (reviewer) cannot review own paper', canReview(revCreator, p1).ok, false);

// 2. Reviewer who edited the paper is blocked
const p2 = mkPaper(uploader);
logPaperEvent(p2, revEditor.id, 'edited');
check('editor (reviewer) cannot review edited paper', canReview(revEditor, p2).ok, false);

// 3. Manager who created the paper is blocked
const p3 = mkPaper(mgr);
check('manager creator cannot review own paper', canReview(mgr, p3).ok, false);

// 4. Unrelated reviewer is allowed
check('unrelated reviewer can review', canReview(revFresh, p2).ok, true);

// 5. Reviewer who later edits becomes blocked
const p4 = mkPaper(uploader);
check('fresh reviewer allowed before editing', canReview(revFresh, p4).ok, true);
logPaperEvent(p4, revFresh.id, 'pdf_replaced');
check('same reviewer blocked after replacing the PDF', canReview(revFresh, p4).ok, false);

// 6. Reviewer allowed when someone else (an uploader) edited
const p5 = mkPaper(uploader);
logPaperEvent(p5, uploader2.id, 'edited');
check('reviewer allowed when another person edited', canReview(revCreator, p5).ok, true);

// 7. Publishing follows the same rule, and Uploaders can never publish
check('creator cannot publish own paper', canPublish(revCreator, p1).ok, false);
check('uploader role cannot publish', canPublish(uploader2, p5).ok, false);

db.close();
for (const ext of ['', '-wal', '-shm']) {
  try { fs.unlinkSync(dbFile + ext); } catch (e) {}
}
console.log(failed === 0 ? '\nAll checks passed.' : `\n${failed} check(s) FAILED.`);
process.exit(failed === 0 ? 0 : 1);