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

db.pragma('user_version = 6');

function logAudit(staffId, action, detail, ip) {
  db.prepare('INSERT INTO audit_log (staff_id, action, detail, ip) VALUES (?, ?, ?, ?)')
    .run(staffId || null, action, detail || null, ip || null);
}

function logPaperEvent(paperId, staffId, action, detail) {
  db.prepare('INSERT INTO paper_events (paper_id, staff_id, action, detail) VALUES (?, ?, ?, ?)')
    .run(paperId, staffId || null, action, detail || null);
}

module.exports = { db, logAudit, logPaperEvent, PRIVATE_DIR };

