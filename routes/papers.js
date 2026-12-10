const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { checkPdf } = require('../lib/stamp');
const { db, logAudit, logPaperEvent, PRIVATE_DIR } = require('../db');
const { LEVELS, SEMESTERS, PDF_MAX_MB, YEAR_MIN, SOURCES } = require('../config');
const { csrfCheck } = require('../lib/auth');
const { normalizeCode } = require('../lib/catalog-utils');

const router = express.Router();

const STATUS = {
  draft: ['Draft', 'gray'],
  pdf_check: ['PDF check', 'warn'],
  ready: ['Ready', 'indigo'],
  published: ['Published', 'ok']
};
const EVENT_LABEL = {
  created: 'Uploaded the paper', edited: 'Edited details', pdf_replaced: 'Replaced the PDF',
  submitted: 'Submitted for PDF check', pdf_checked: 'Passed PDF check',
  pdf_rejected: 'Sent back from PDF check', price_set: 'Set the price', published: 'Published',
  unpublished: 'Unpublished', archived: 'Archived', restored: 'Restored'
};

router.use((req, res, next) => {
  res.locals.statusMap = STATUS;
  res.locals.eventLabel = EVENT_LABEL;
  next();
});

/* ---------- helpers ---------- */
const toId = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim();
const isUnique = (e) => String((e && e.message) || '').includes('UNIQUE');
const canSee = (staff, paper) => staff.role === 'manager' || paper.created_by === staff.id;

function yearList() {
  const out = [];
  for (let y = new Date().getFullYear(); y >= YEAR_MIN; y--) out.push(y);
  return out;
}

function isPdf(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 100 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
}

function savePdf(buf) {
  const name = crypto.randomBytes(16).toString('hex') + '.pdf';
  fs.writeFileSync(path.join(PRIVATE_DIR, name), buf, { flag: 'wx' });
  return name;
}

function removePdf(name) {
  if (!/^[a-f0-9]{32}\.pdf$/.test(String(name))) return;
  try { fs.unlinkSync(path.join(PRIVATE_DIR, name)); } catch (e) { /* ignore */ }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: PDF_MAX_MB * 1024 * 1024, files: 1, fields: 20, fieldSize: 4000 }
}).single('pdf');

function receive(req, res, next) {
  upload(req, res, (err) => {
    if (err) {
      req.uploadError = err.code === 'LIMIT_FILE_SIZE'
        ? `That PDF is larger than ${PDF_MAX_MB} MB. Compress it and try again.`
        : 'The upload failed. Check the file and try again.';
    }
    next();
  });
}

async function pdfCheck(req, res, next) {
  req.pdfProblem = null;
  if (req.file && !req.uploadError) {
    try { req.pdfProblem = await checkPdf(req.file.buffer); }
    catch (e) { req.pdfProblem = 'That PDF could not be read.'; }
  }
  next();
}

function readFields(b) {
  const f = {
    type: String(b.type || ''),
    year: parseInt(b.year, 10),
    semester: parseInt(b.semester, 10),
    source: String(b.source || ''),
    note: String(b.permission_note || '').trim()
  };
  if (!['ca', 'exam'].includes(f.type)) return { error: 'Choose CA or Exam.' };
  if (!(f.year >= YEAR_MIN && f.year <= new Date().getFullYear())) return { error: 'Choose a valid academic year.' };
  if (!SEMESTERS.includes(f.semester)) return { error: 'Choose a semester.' };
  if (!SOURCES.includes(f.source)) return { error: 'Choose where the paper came from.' };
  if (f.note.length > 500) return { error: 'Permission note is too long (500 characters max).' };
  return { f };
}

const PAPER_SQL = `
  SELECT p.*, c.code, c.title, c.level, c.department_id,
         d.name AS dept_name, d.faculty_id, f.name AS faculty_name, u.name AS uploader_name
  FROM papers p
  JOIN courses c ON c.id = p.course_id
  JOIN departments d ON d.id = c.department_id
  JOIN faculties f ON f.id = d.faculty_id
  LEFT JOIN staff u ON u.id = p.created_by`;

function getPaper(req, id) {
  if (!id) return null;
  const p = db.prepare(PAPER_SQL + ' WHERE p.id = ?').get(id);
  return p && canSee(req.staff, p) ? p : null;
}

function catalogJson() {
  const faculties = db.prepare(
    'SELECT id, name FROM faculties WHERE archived = 0 ORDER BY name COLLATE NOCASE').all();
  const departments = db.prepare(
    `SELECT d.id, d.faculty_id, d.name FROM departments d
     JOIN faculties f ON f.id = d.faculty_id
     WHERE d.archived = 0 AND f.archived = 0 ORDER BY d.name COLLATE NOCASE`).all();
  const courses = db.prepare(
    `SELECT c.id, c.department_id, c.level, c.code, c.title FROM courses c
     JOIN departments d ON d.id = c.department_id
     JOIN faculties f ON f.id = d.faculty_id
     WHERE c.archived = 0 AND d.archived = 0 AND f.archived = 0 ORDER BY c.code`).all();
  return JSON.stringify({ faculties, departments, courses }).replace(/</g, '\\u003c');
}

/* ---------- list ---------- */
function renderPapers(req, res, o = {}) {
  const q = cleanName(req.query.q).slice(0, 60);
  const type = ['ca', 'exam'].includes(req.query.type) ? req.query.type : '';
  const status = Object.keys(STATUS).includes(req.query.status) ? req.query.status : '';

  const where = ['p.archived = 0'];
  const params = [];
  if (req.staff.role === 'uploader') { where.push('p.created_by = ?'); params.push(req.staff.id); }
  if (type) { where.push('p.type = ?'); params.push(type); }
  if (status) { where.push('p.status = ?'); params.push(status); }
  if (q) { where.push('(c.code LIKE ? OR c.title LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }

  const papers = db.prepare(
    `SELECT p.id, p.type, p.year, p.semester, p.status, p.updated_at,
            c.code, c.title, u.name AS uploader_name
     FROM papers p JOIN courses c ON c.id = p.course_id
     LEFT JOIN staff u ON u.id = p.created_by
     WHERE ${where.join(' AND ')}
     ORDER BY p.updated_at DESC, p.id DESC LIMIT 200`
  ).all(...params);

  res.status(o.status || 200).render('admin/papers', {
    papers, filters: { q, type, status },
    cat: catalogJson(), form: o.form || {},
    openUpload: !!o.openUpload || req.query.upload === '1',
    uploadError: o.uploadError || null, dupId: o.dupId || null,
    saved: req.query.saved === '1',
    years: yearList(), semesters: SEMESTERS, sources: SOURCES, levels: LEVELS, maxMb: PDF_MAX_MB
  });
}

router.get('/', (req, res) => renderPapers(req, res));

/* ---------- upload ---------- */
router.post('/upload', receive, csrfCheck, pdfCheck, (req, res) => {
  const b = req.body || {};
  const form = {
    faculty_id: String(b.faculty_id || ''), department_id: String(b.department_id || ''),
    level: String(b.level || ''), course_id: String(b.course_id || ''),
    year: String(b.year || ''), semester: String(b.semester || ''), type: String(b.type || ''),
    source: String(b.source || ''), permission_note: String(b.permission_note || ''),
    new_code: String(b.new_code || ''), new_title: String(b.new_title || '')
  };
  const fail = (msg, dupId) => renderPapers(req, res, { uploadError: msg, form, openUpload: true, status: 400, dupId });

  if (req.uploadError) return fail(req.uploadError);

  const level = parseInt(b.level, 10);
  if (!LEVELS.includes(level)) return fail('Choose a level.');
  const r = readFields(b);
  if (r.error) return fail(r.error);
  const { type, year, semester, source, note } = r.f;

  if (!req.file) return fail('Choose the PDF file.');
  if (req.pdfProblem) return fail(req.pdfProblem);

  let course = null;
  let newCourse = null;
  if (b.course_id === 'new') {
    const dept = db.prepare(
      `SELECT d.*, f.archived AS f_archived FROM departments d
       JOIN faculties f ON f.id = d.faculty_id WHERE d.id = ?`).get(toId(b.department_id));
    if (!dept || dept.archived || dept.f_archived) return fail('Choose a faculty and department.');
    const code = normalizeCode(b.new_code);
    const title = cleanName(b.new_title);
    if (!code) return fail('Course code must look like CSC 201.');
    if (!title || title.length > 150) return fail('Enter the course title (up to 150 characters).');
    if (db.prepare('SELECT 1 FROM courses WHERE department_id = ? AND code = ?').get(dept.id, code)) {
      return fail(`${code} already exists in this department. Pick it from the course list.`);
    }
    newCourse = { department_id: dept.id, code, title };
  } else {
    course = db.prepare(
      `SELECT c.*, d.archived AS d_arch, f.archived AS f_arch FROM courses c
       JOIN departments d ON d.id = c.department_id
       JOIN faculties f ON f.id = d.faculty_id WHERE c.id = ?`).get(toId(b.course_id));
    if (!course || course.archived || course.d_arch || course.f_arch) return fail('Choose a course.');
    if (course.level !== level) return fail('That course is not at the chosen level.');

    const ex = db.prepare(
      'SELECT id, created_by FROM papers WHERE course_id = ? AND type = ? AND year = ? AND semester = ?'
    ).get(course.id, type, year, semester);
    if (ex) {
      return fail(`${course.code} already has this paper (${type === 'ca' ? 'CA' : 'Exam'}, ${year}/${year + 1}, semester ${semester}).`,
        canSee(req.staff, ex) ? ex.id : null);
    }
  }

  const stored = savePdf(req.file.buffer);
  try {
    const paperId = db.transaction(() => {
      let courseId;
      if (newCourse) {
        const ci = db.prepare(
          'INSERT INTO courses (department_id, level, code, title, created_by) VALUES (?, ?, ?, ?, ?)'
        ).run(newCourse.department_id, level, newCourse.code, newCourse.title, req.staff.id);
        courseId = Number(ci.lastInsertRowid);
        logAudit(req.staff.id, 'catalog_course_add', `${newCourse.code} (L${level}) via upload`, req.ip);
      } else {
        courseId = course.id;
      }
      const info = db.prepare(
        `INSERT INTO papers (course_id, type, year, semester, pdf_path, source_note, permission_note, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(courseId, type, year, semester, stored, source, note || null, req.staff.id);
      const id = Number(info.lastInsertRowid);
      logPaperEvent(id, req.staff.id, 'created', 'Uploaded PDF');
      return id;
    })();
    res.redirect(`/admin/papers/${paperId}?saved=1`);
  } catch (e) {
    removePdf(stored);
    if (isUnique(e)) return fail('That paper (course, type, year and semester) already exists.');
    throw e;
  }
});

/* ---------- detail ---------- */
function showPaper(req, res, paper, o = {}) {
  const history = db.prepare(
    `SELECT e.action, e.detail, e.created_at, s.name
     FROM paper_events e LEFT JOIN staff s ON s.id = e.staff_id
     WHERE e.paper_id = ? ORDER BY e.id DESC`).all(paper.id);
  res.status(o.status || 200).render('admin/paper', {
        paper, history, error: o.error || null, saved: !!o.saved,
    qstats: db.prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(status = 'approved'), 0) AS approved,
              COALESCE(SUM(status = 'needs_check'), 0) AS waiting, COALESCE(SUM(status = 'draft'), 0) AS draft
       FROM questions WHERE paper_id = ? AND archived = 0`).get(paper.id),
    years: yearList(), semesters: SEMESTERS, sources: SOURCES, maxMb: PDF_MAX_MB
  });
}

router.get('/:id', (req, res) => {
  const paper = getPaper(req, toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  showPaper(req, res, paper, { saved: req.query.saved === '1' });
});

router.get('/:id/pdf', (req, res) => {
  const paper = getPaper(req, toId(req.params.id));
  if (!paper || !/^[a-f0-9]{32}\.pdf$/.test(String(paper.pdf_path))) return res.status(404).render('admin/404');
  const safe = paper.code.replace(/[^A-Za-z0-9]+/g, '_');
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `inline; filename="${safe}-${paper.type}-${paper.year}.pdf"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store'
  });
  res.sendFile(paper.pdf_path, { root: PRIVATE_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).send('File missing.');
  });
});

router.post('/:id/replace-pdf', receive, csrfCheck, pdfCheck, (req, res) => {
  const paper = getPaper(req, toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  const fail = (m) => showPaper(req, res, paper, { error: m, status: 400 });

  if (req.uploadError) return fail(req.uploadError);
  if (!['draft', 'pdf_check'].includes(paper.status)) {
    return fail('This paper is past PDF check. Ask a Reviewer to send it back before replacing the file.');
  }
  if (!req.file) return fail('Choose the new PDF file.');
  if (req.pdfProblem) return fail(req.pdfProblem);

  const stored = savePdf(req.file.buffer);   // the old file stays on disk for now
  db.prepare("UPDATE papers SET pdf_path = ?, updated_at = datetime('now') WHERE id = ?").run(stored, paper.id);
  logPaperEvent(paper.id, req.staff.id, 'pdf_replaced', 'New PDF uploaded');
  res.redirect(`/admin/papers/${paper.id}?saved=1`);
});

router.post('/:id/submit', csrfCheck, (req, res) => {
  const paper = getPaper(req, toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  if (paper.status !== 'draft') return showPaper(req, res, paper, { error: 'Only drafts can be submitted.', status: 400 });
  if (!paper.pdf_path) return showPaper(req, res, paper, { error: 'Upload a PDF first.', status: 400 });

  db.prepare("UPDATE papers SET status = 'pdf_check', updated_at = datetime('now') WHERE id = ?").run(paper.id);
  logPaperEvent(paper.id, req.staff.id, 'submitted', null);
  res.redirect(`/admin/papers/${paper.id}?saved=1`);
});

router.post('/:id/edit', csrfCheck, (req, res) => {
  const paper = getPaper(req, toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  const fail = (m) => showPaper(req, res, paper, { error: m, status: 400 });

  if (paper.status !== 'draft') return fail('Details can only be edited while the paper is a draft.');
  const r = readFields(req.body || {});
  if (r.error) return fail(r.error);
  const { type, year, semester, source, note } = r.f;

  const changes = [];
  if (type !== paper.type) changes.push(`type ${paper.type} -> ${type}`);
  if (year !== paper.year) changes.push(`year ${paper.year} -> ${year}`);
  if (semester !== paper.semester) changes.push(`semester ${paper.semester} -> ${semester}`);
  if (source !== paper.source_note) changes.push('source');
  if (note !== (paper.permission_note || '')) changes.push('permission note');
  if (changes.length === 0) return res.redirect(`/admin/papers/${paper.id}`);

  try {
    db.prepare(
      `UPDATE papers SET type = ?, year = ?, semester = ?, source_note = ?, permission_note = ?,
       updated_at = datetime('now') WHERE id = ?`
    ).run(type, year, semester, source, note || null, paper.id);
  } catch (e) {
    if (isUnique(e)) return fail('Another paper already has that course, type, year and semester.');
    throw e;
  }
  logPaperEvent(paper.id, req.staff.id, 'edited', changes.join(', '));
  res.redirect(`/admin/papers/${paper.id}?saved=1`);
});

router.use('/:id/questions', require('./questions'));
module.exports = router;