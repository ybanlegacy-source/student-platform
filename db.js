const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const PRIVATE_DIR = path.join(__dirname, 'private', 'uploads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(PRIVATE_DIR, { recursive: true });

const db = new Database(process.env.DB_PATH || path.join(DATA_DIR, 'platform.sqlite'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

const staffDdl = (name) => `
CREATE TABLE ${name} (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT COLLATE NOCASE UNIQUE,
  phone TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('uploader','reviewer','manager','checker')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  must_change_password INTEGER NOT NULL DEFAULT 1 CHECK (must_change_password IN (0,1)),
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
)`;

const papersDdl = (name) => `
CREATE TABLE ${name} (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id),
  type TEXT NOT NULL CHECK (type IN ('ca','exam')),
  year INTEGER NOT NULL CHECK (year BETWEEN 1990 AND 2100),
  semester INTEGER NOT NULL CHECK (semester IN (1,2)),
  pdf_path TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','pdf_check','ready','published')),
  source_note TEXT,
  permission_note TEXT,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (course_id, type, year, semester),
  CHECK (status NOT IN ('ready','published') OR pdf_path IS NOT NULL)
)`;

// Migration v2: paper_events gains the 'submitted' action. Only safe while it is empty.
if (db.pragma('user_version', { simple: true }) < 2) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='paper_events'").get();
  if (exists) {
    const n = db.prepare('SELECT COUNT(*) AS c FROM paper_events').get().c;
    if (n > 0) throw new Error('paper_events has rows; manual migration needed.');
    db.exec('DROP TABLE paper_events');
  }
}

// Migration v3: papers loses its per-paper price column (prices now come from price_rules).
if (db.pragma('user_version', { simple: true }) < 3) {
  const cols = db.pragma('table_info(papers)').map((c) => c.name);
  if (cols.includes('price')) {
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(papersDdl('papers_new'));
        db.exec(`
          INSERT INTO papers_new (id, course_id, type, year, semester, pdf_path, status,
            source_note, permission_note, archived, created_by, created_at, updated_at)
          SELECT id, course_id, type, year, semester, pdf_path, status,
            source_note, permission_note, archived, created_by, created_at, updated_at
          FROM papers`);
        db.exec('DROP TABLE papers');
        db.exec('ALTER TABLE papers_new RENAME TO papers');
        if (db.pragma('foreign_key_check').length > 0) throw new Error('Migration v3 broke a foreign key.');
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
}

// Migration v6: staff gains the 'checker' role. SQLite cannot change a CHECK rule in place,
// so the table is rebuilt. It only runs if the old table lacks the new role.
{
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='staff'").get();
  if (row && !row.sql.includes("'checker'")) {
    const cols = 'id, name, email, phone, password_hash, role, active, must_change_password, created_by, created_at';
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(staffDdl('staff_new'));
        db.exec(`INSERT INTO staff_new (${cols}) SELECT ${cols} FROM staff`);
        db.exec('DROP TABLE staff');
        db.exec('ALTER TABLE staff_new RENAME TO staff');
        if (db.pragma('foreign_key_check').length > 0) throw new Error('Migration v6 broke a foreign key.');
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
  }
}

db.exec(`
${staffDdl('IF NOT EXISTS staff')};

CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_staff ON sessions(staff_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  staff_id INTEGER REFERENCES staff(id),
  action TEXT NOT NULL,
  detail TEXT,
  ip TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS faculties (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY,
  faculty_id INTEGER NOT NULL REFERENCES faculties(id),
  name TEXT NOT NULL COLLATE NOCASE,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (faculty_id, name)
);

CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY,
  department_id INTEGER NOT NULL REFERENCES departments(id),
  level INTEGER NOT NULL CHECK (level BETWEEN 100 AND 700 AND level % 100 = 0),
  code TEXT NOT NULL COLLATE NOCASE,
  title TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (department_id, code)
);

${papersDdl('IF NOT EXISTS papers')};

CREATE TABLE IF NOT EXISTS paper_events (
  id INTEGER PRIMARY KEY,
  paper_id INTEGER NOT NULL REFERENCES papers(id),
  staff_id INTEGER REFERENCES staff(id),
  action TEXT NOT NULL CHECK (action IN (
    'created','edited','pdf_replaced','submitted','pdf_checked','pdf_rejected',
    'price_set','published','unpublished','archived','restored'
  )),
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_paper_events_paper ON paper_events(paper_id);

-- Flat pricing: one platform price, optional faculty and department overrides.
-- Most specific wins. The allowed range is enforced in code (config.js).
CREATE TABLE IF NOT EXISTS price_rules (
  id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL CHECK (scope IN ('platform','faculty','department')),
  faculty_id INTEGER REFERENCES faculties(id),
  department_id INTEGER REFERENCES departments(id),
  price INTEGER NOT NULL CHECK (price > 0),
  updated_by INTEGER REFERENCES staff(id),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    (scope = 'platform'   AND faculty_id IS NULL     AND department_id IS NULL) OR
    (scope = 'faculty'    AND faculty_id IS NOT NULL AND department_id IS NULL) OR
    (scope = 'department' AND department_id IS NOT NULL AND faculty_id IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_price_platform ON price_rules(scope) WHERE scope = 'platform';
CREATE UNIQUE INDEX IF NOT EXISTS ux_price_faculty ON price_rules(faculty_id) WHERE scope = 'faculty';
CREATE UNIQUE INDEX IF NOT EXISTS ux_price_department ON price_rules(department_id) WHERE scope = 'department';

-- History can never be edited or deleted
CREATE TRIGGER IF NOT EXISTS paper_events_no_update BEFORE UPDATE ON paper_events
BEGIN SELECT RAISE(ABORT, 'paper_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS paper_events_no_delete BEFORE DELETE ON paper_events
BEGIN SELECT RAISE(ABORT, 'paper_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;

-- Editing a checked paper's PDF or identity sends it back to PDF check
CREATE TRIGGER IF NOT EXISTS papers_edit_resets_check
AFTER UPDATE OF pdf_path, course_id, type, year, semester ON papers
WHEN NEW.status IN ('ready','published')
 AND (OLD.pdf_path IS NOT NEW.pdf_path
   OR OLD.course_id IS NOT NEW.course_id
   OR OLD.type IS NOT NEW.type
   OR OLD.year IS NOT NEW.year
   OR OLD.semester IS NOT NEW.semester)
BEGIN
  UPDATE papers SET status = 'pdf_check', updated_at = datetime('now') WHERE id = NEW.id;
END;

-- Nothing can go live while no platform price exists
CREATE TRIGGER IF NOT EXISTS papers_publish_needs_price
BEFORE UPDATE OF status ON papers
WHEN NEW.status = 'published'
 AND NOT EXISTS (SELECT 1 FROM price_rules WHERE scope = 'platform')
BEGIN
  SELECT RAISE(ABORT, 'Set a platform price before publishing');
END;

-- Students
CREATE TABLE IF NOT EXISTS students (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT COLLATE NOCASE UNIQUE,
  phone TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS student_sessions (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  student_id INTEGER NOT NULL REFERENCES students(id),
  csrf_token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_student_sessions_student ON student_sessions(student_id);

CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Orders and purchases
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  total INTEGER NOT NULL CHECK (total > 0),
  provider TEXT NOT NULL CHECK (provider IN ('mtn','orange')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','failed')),
  payment_ref TEXT,
  simulated INTEGER NOT NULL DEFAULT 0 CHECK (simulated IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_student ON orders(student_id);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  paper_id INTEGER NOT NULL REFERENCES papers(id),
  price INTEGER NOT NULL CHECK (price > 0),
  UNIQUE (order_id, paper_id)
);

CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  paper_id INTEGER NOT NULL REFERENCES papers(id),
  order_id INTEGER NOT NULL REFERENCES orders(id),
  price INTEGER NOT NULL CHECK (price > 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (student_id, paper_id)
);
CREATE INDEX IF NOT EXISTS idx_purchases_student ON purchases(student_id);

-- Topics: the syllabus areas of a course. Questions will be tagged against these.
CREATE TABLE IF NOT EXISTS topics (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id),
  name TEXT NOT NULL COLLATE NOCASE,
  status TEXT NOT NULL DEFAULT 'approved' CHECK (status IN ('proposed','approved')),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','ai')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (course_id, name)
);
CREATE INDEX IF NOT EXISTS idx_topics_course ON topics(course_id);

-- Which departments a checker may check
CREATE TABLE IF NOT EXISTS staff_departments (
  staff_id INTEGER NOT NULL REFERENCES staff(id),
  department_id INTEGER NOT NULL REFERENCES departments(id),
  PRIMARY KEY (staff_id, department_id)
);
CREATE TRIGGER IF NOT EXISTS staff_departments_checker_only
BEFORE INSERT ON staff_departments
WHEN (SELECT role FROM staff WHERE id = NEW.staff_id) IS NOT 'checker'
BEGIN
  SELECT RAISE(ABORT, 'Only checkers have department assignments');
END;
`);

db.exec(`
-- Questions belong to a paper. Only draft questions can be edited.
CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY,
  paper_id INTEGER NOT NULL REFERENCES papers(id),
  position INTEGER NOT NULL CHECK (position > 0),
  qtype TEXT NOT NULL CHECK (qtype IN ('mcq','written')),
  body TEXT NOT NULL,
  figure_path TEXT,
  explanation TEXT,
  model_answer TEXT,
  topic_id INTEGER REFERENCES topics(id),
  answer_source_type TEXT CHECK (answer_source_type IN ('lecturer','marking_scheme','textbook','checker_worked')),
  answer_source_note TEXT,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','needs_check','approved')),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','ai')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_questions_paper ON questions(paper_id);
CREATE INDEX IF NOT EXISTS idx_questions_topic ON questions(topic_id);

CREATE TABLE IF NOT EXISTS question_options (
  id INTEGER PRIMARY KEY,
  question_id INTEGER NOT NULL REFERENCES questions(id),
  label TEXT NOT NULL CHECK (label IN ('A','B','C','D','E','F')),
  body TEXT NOT NULL,
  is_correct INTEGER NOT NULL DEFAULT 0 CHECK (is_correct IN (0,1)),
  UNIQUE (question_id, label)
);

CREATE TABLE IF NOT EXISTS question_events (
  id INTEGER PRIMARY KEY,
  question_id INTEGER NOT NULL REFERENCES questions(id),
  staff_id INTEGER REFERENCES staff(id),
  action TEXT NOT NULL CHECK (action IN (
    'created','edited','reopened','submitted','approved','sent_back','archived','restored','topic_set'
  )),
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_question_events_q ON question_events(question_id);

CREATE TRIGGER IF NOT EXISTS question_events_no_update BEFORE UPDATE ON question_events
BEGIN SELECT RAISE(ABORT, 'question_events is append-only'); END;
CREATE TRIGGER IF NOT EXISTS question_events_no_delete BEFORE DELETE ON question_events
BEGIN SELECT RAISE(ABORT, 'question_events is append-only'); END;

-- A question can only move to checking or approved when it is complete
CREATE TRIGGER IF NOT EXISTS questions_ready_rules
BEFORE UPDATE OF status ON questions
WHEN NEW.status IN ('needs_check','approved')
BEGIN
  SELECT CASE WHEN length(trim(NEW.body)) < 3
    THEN RAISE(ABORT, 'Write the question text') END;
  SELECT CASE WHEN NEW.answer_source_type IS NULL OR NEW.answer_source_note IS NULL
                   OR length(trim(NEW.answer_source_note)) < 3
    THEN RAISE(ABORT, 'Say where the answer comes from') END;
  SELECT CASE WHEN NEW.qtype = 'mcq' AND (
      (SELECT COUNT(*) FROM question_options WHERE question_id = NEW.id) NOT BETWEEN 2 AND 6
      OR (SELECT COUNT(*) FROM question_options WHERE question_id = NEW.id AND is_correct = 1) <> 1)
    THEN RAISE(ABORT, 'Multiple choice needs 2 to 6 options and exactly one correct answer') END;
  SELECT CASE WHEN NEW.qtype = 'written' AND (NEW.model_answer IS NULL OR length(trim(NEW.model_answer)) < 3)
    THEN RAISE(ABORT, 'Write the model answer') END;
END;

-- Only drafts can be edited. Reopen a question first.
CREATE TRIGGER IF NOT EXISTS questions_lock_content
BEFORE UPDATE OF qtype, body, figure_path, explanation, model_answer, answer_source_type, answer_source_note ON questions
WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'Reopen the question before editing it'); END;

CREATE TRIGGER IF NOT EXISTS question_options_lock_ins BEFORE INSERT ON question_options
WHEN (SELECT status FROM questions WHERE id = NEW.question_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'Reopen the question before editing it'); END;
CREATE TRIGGER IF NOT EXISTS question_options_lock_upd BEFORE UPDATE ON question_options
WHEN (SELECT status FROM questions WHERE id = OLD.question_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'Reopen the question before editing it'); END;
CREATE TRIGGER IF NOT EXISTS question_options_lock_del BEFORE DELETE ON question_options
WHEN (SELECT status FROM questions WHERE id = OLD.question_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'Reopen the question before editing it'); END;

-- A question's topic must belong to the same course as its paper
CREATE TRIGGER IF NOT EXISTS questions_topic_course_ins BEFORE INSERT ON questions
WHEN NEW.topic_id IS NOT NULL
 AND (SELECT course_id FROM topics WHERE id = NEW.topic_id) IS NOT (SELECT course_id FROM papers WHERE id = NEW.paper_id)
BEGIN SELECT RAISE(ABORT, 'That topic belongs to a different course'); END;
CREATE TRIGGER IF NOT EXISTS questions_topic_course_upd BEFORE UPDATE OF topic_id, paper_id ON questions
WHEN NEW.topic_id IS NOT NULL
 AND (SELECT course_id FROM topics WHERE id = NEW.topic_id) IS NOT (SELECT course_id FROM papers WHERE id = NEW.paper_id)
BEGIN SELECT RAISE(ABORT, 'That topic belongs to a different course'); END;
`);

{
  const cols = db.pragma('table_info(questions)').map((c) => c.name);
  const add = (name, ddl) => {
    if (!cols.includes(name)) db.exec(`ALTER TABLE questions ADD COLUMN ${name} ${ddl}`);
  };
  add('approved_by', 'INTEGER REFERENCES staff(id)');
  add('approved_at', 'TEXT');
  add('source_confirmed', 'INTEGER NOT NULL DEFAULT 0');
  add('ai_notes', 'TEXT');
}

db.exec(`
-- Approval rules, enforced here so no forgotten route can bypass them
CREATE TRIGGER IF NOT EXISTS questions_approval_rules
BEFORE UPDATE OF status ON questions
WHEN NEW.status = 'approved'
BEGIN
  SELECT CASE WHEN OLD.status <> 'needs_check'
    THEN RAISE(ABORT, 'Only questions waiting for a check can be approved') END;
  SELECT CASE WHEN NEW.approved_by IS NULL
                OR (SELECT role FROM staff WHERE id = NEW.approved_by) IS NOT 'checker'
    THEN RAISE(ABORT, 'Only a checker can approve questions') END;
  SELECT CASE WHEN NEW.created_by = NEW.approved_by
                OR EXISTS (SELECT 1 FROM question_events
                           WHERE question_id = NEW.id AND staff_id = NEW.approved_by
                             AND action IN ('created','edited','reopened','submitted'))
    THEN RAISE(ABORT, 'You cannot approve a question you created, edited, reopened or submitted') END;
  SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM staff_departments sd
      JOIN courses c ON c.department_id = sd.department_id
      JOIN papers p ON p.course_id = c.id
      WHERE sd.staff_id = NEW.approved_by AND p.id = NEW.paper_id)
    THEN RAISE(ABORT, 'This question is outside your departments') END;
  SELECT CASE WHEN NEW.origin = 'ai' AND NEW.source_confirmed <> 1
    THEN RAISE(ABORT, 'Confirm that you checked the source of an AI-assisted question') END;
END;

-- Leaving the approved state wipes the approval
CREATE TRIGGER IF NOT EXISTS questions_clear_approval
AFTER UPDATE OF status ON questions
WHEN OLD.status = 'approved' AND NEW.status <> 'approved'
BEGIN
  UPDATE questions SET approved_by = NULL, approved_at = NULL, source_confirmed = 0 WHERE id = NEW.id;
END;

-- The AI-assisted flag cannot be changed once a question is submitted
CREATE TRIGGER IF NOT EXISTS questions_lock_origin
BEFORE UPDATE OF origin ON questions
WHEN OLD.status <> 'draft' AND NEW.origin IS NOT OLD.origin
BEGIN SELECT RAISE(ABORT, 'Reopen the question before editing it'); END;

-- A paper is ready for Digital mode only when every active question is approved
CREATE VIEW IF NOT EXISTS paper_readiness AS
SELECT p.id AS paper_id,
       COUNT(q.id) AS total,
       COALESCE(SUM(q.status = 'approved'), 0) AS approved,
       CASE WHEN COUNT(q.id) > 0 AND SUM(q.status = 'approved') = COUNT(q.id) THEN 1 ELSE 0 END AS digital_ready
FROM papers p LEFT JOIN questions q ON q.paper_id = p.id AND q.archived = 0
GROUP BY p.id;
`);

{
  const cols = db.pragma('table_info(students)').map((c) => c.name);
  if (!cols.includes('consent_version')) db.exec('ALTER TABLE students ADD COLUMN consent_version TEXT');
  if (!cols.includes('consent_at')) db.exec('ALTER TABLE students ADD COLUMN consent_at TEXT');
}

db.exec(`
CREATE TABLE IF NOT EXISTS practice_sessions (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  paper_id INTEGER NOT NULL REFERENCES papers(id),
  timed INTEGER NOT NULL DEFAULT 0 CHECK (timed IN (0,1)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','finished','abandoned')),
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  elapsed_seconds INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_student_paper ON practice_sessions(student_id, paper_id);

CREATE TABLE IF NOT EXISTS session_questions (
  session_id INTEGER NOT NULL REFERENCES practice_sessions(id),
  position INTEGER NOT NULL CHECK (position > 0),
  question_id INTEGER NOT NULL REFERENCES questions(id),
  PRIMARY KEY (session_id, position),
  UNIQUE (session_id, question_id)
);

-- One row per answer. Typed text of written answers is never stored.
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY,
  student_id INTEGER NOT NULL REFERENCES students(id),
  session_id INTEGER NOT NULL REFERENCES practice_sessions(id),
  question_id INTEGER NOT NULL REFERENCES questions(id),
  qtype TEXT NOT NULL CHECK (qtype IN ('mcq','written')),
  chosen_label TEXT,
  is_correct INTEGER CHECK (is_correct IN (0,1)),
  confidence TEXT CHECK (confidence IN ('sure','unsure','guess')),
  self_rating TEXT CHECK (self_rating IN ('got_it','partly','missed')),
  seconds INTEGER NOT NULL DEFAULT 0 CHECK (seconds >= 0),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (session_id, question_id),
  CHECK (
    (qtype = 'mcq' AND chosen_label IS NOT NULL AND is_correct IS NOT NULL AND confidence IS NOT NULL AND self_rating IS NULL)
    OR
    (qtype = 'written' AND self_rating IS NOT NULL AND chosen_label IS NULL AND is_correct IS NULL AND confidence IS NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_attempts_student ON attempts(student_id, created_at);
CREATE INDEX IF NOT EXISTS idx_attempts_question ON attempts(student_id, question_id);

CREATE TABLE IF NOT EXISTS question_reports (
  id INTEGER PRIMARY KEY,
  question_id INTEGER NOT NULL REFERENCES questions(id),
  student_id INTEGER NOT NULL REFERENCES students(id),
  category TEXT NOT NULL CHECK (category IN ('wrong_answer','unclear','typo','figure','other')),
  note TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','dismissed','actioned')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_report_open ON question_reports(question_id, student_id) WHERE status = 'open';

-- A student can only practise a paper they own
CREATE TRIGGER IF NOT EXISTS sessions_need_purchase BEFORE INSERT ON practice_sessions
WHEN NOT EXISTS (SELECT 1 FROM purchases WHERE student_id = NEW.student_id AND paper_id = NEW.paper_id)
BEGIN SELECT RAISE(ABORT, 'You do not own this paper'); END;

-- Only approved questions of that paper can enter a session
CREATE TRIGGER IF NOT EXISTS session_questions_approved BEFORE INSERT ON session_questions
WHEN NOT EXISTS (
  SELECT 1 FROM questions q JOIN practice_sessions s ON s.id = NEW.session_id
  WHERE q.id = NEW.question_id AND q.paper_id = s.paper_id AND q.status = 'approved' AND q.archived = 0)
BEGIN SELECT RAISE(ABORT, 'That question cannot be used in this session'); END;

-- An answer must belong to the student's own session and one of its questions
CREATE TRIGGER IF NOT EXISTS attempts_must_match_session BEFORE INSERT ON attempts
WHEN NOT EXISTS (
  SELECT 1 FROM session_questions sq JOIN practice_sessions s ON s.id = sq.session_id
  WHERE sq.session_id = NEW.session_id AND sq.question_id = NEW.question_id AND s.student_id = NEW.student_id)
BEGIN SELECT RAISE(ABORT, 'That question is not part of this session'); END;
`);

db.pragma('user_version = 9');

function logAudit(staffId, action, detail, ip) {
  db.prepare('INSERT INTO audit_log (staff_id, action, detail, ip) VALUES (?, ?, ?, ?)')
    .run(staffId || null, action, detail || null, ip || null);
}

function logPaperEvent(paperId, staffId, action, detail) {
  db.prepare('INSERT INTO paper_events (paper_id, staff_id, action, detail) VALUES (?, ?, ?, ?)')
    .run(paperId, staffId || null, action, detail || null);
}

function logQuestionEvent(questionId, staffId, action, detail) {
  db.prepare('INSERT INTO question_events (question_id, staff_id, action, detail) VALUES (?, ?, ?, ?)')
    .run(questionId, staffId || null, action, detail || null);
}

module.exports = { db, logAudit, logPaperEvent, logQuestionEvent, PRIVATE_DIR };

