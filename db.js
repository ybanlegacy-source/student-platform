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
// Migration v2: paper_events gains the 'submitted' action. Only safe while it is empty.
if (db.pragma('user_version', { simple: true }) < 2) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='paper_events'").get();
  if (exists) {
    const n = db.prepare('SELECT COUNT(*) AS c FROM paper_events').get().c;
    if (n > 0) throw new Error('paper_events has rows; manual migration needed.');
    db.exec('DROP TABLE paper_events');
  }
}

db.exec(`
CREATE TABLE IF NOT EXISTS staff (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT COLLATE NOCASE UNIQUE,
  phone TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('uploader','reviewer','manager')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  must_change_password INTEGER NOT NULL DEFAULT 1 CHECK (must_change_password IN (0,1)),
  created_by INTEGER REFERENCES staff(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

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

CREATE TABLE IF NOT EXISTS papers (
  id INTEGER PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id),
  type TEXT NOT NULL CHECK (type IN ('ca','exam')),
  year INTEGER NOT NULL CHECK (year BETWEEN 1990 AND 2100),
  semester INTEGER NOT NULL CHECK (semester IN (1,2)),
  price INTEGER CHECK (price IS NULL OR price >= 0),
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
  CHECK (status NOT IN ('ready','published') OR pdf_path IS NOT NULL),
  CHECK (status != 'published' OR (price IS NOT NULL AND price > 0))
);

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
`);

db.pragma('user_version = 2');

function logAudit(staffId, action, detail, ip) {
  db.prepare('INSERT INTO audit_log (staff_id, action, detail, ip) VALUES (?, ?, ?, ?)')
    .run(staffId || null, action, detail || null, ip || null);
}

function logPaperEvent(paperId, staffId, action, detail) {
  db.prepare('INSERT INTO paper_events (paper_id, staff_id, action, detail) VALUES (?, ?, ?, ?)')
    .run(paperId, staffId || null, action, detail || null);
}

module.exports = { db, logAudit, logPaperEvent, PRIVATE_DIR };