const express = require('express');
const { db, logAudit, logQuestionEvent } = require('../db');
const { LEVELS } = require('../config');
const { csrfCheck } = require('../lib/auth');
const { normalizeCode } = require('../lib/catalog-utils');

const router = express.Router();
router.use((req, res, next) => (req.method === 'POST' ? csrfCheck(req, res, next) : next()));

const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim();
const toId = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const isUnique = (e) => String((e && e.message) || '').includes('UNIQUE');



const getFaculty = (id) => db.prepare('SELECT * FROM faculties WHERE id = ?').get(id);
const getDept = (id) => db.prepare('SELECT * FROM departments WHERE id = ?').get(id);
const getCourse = (id) => db.prepare(
  `SELECT c.*, d.faculty_id,
     (SELECT COUNT(*) FROM papers p WHERE p.course_id = c.id) AS total_papers,
     (SELECT COUNT(*) FROM papers p WHERE p.course_id = c.id AND p.archived = 0) AS active_papers
   FROM courses c JOIN departments d ON d.id = c.department_id WHERE c.id = ?`
).get(id);

function show(req, res, o) {
  const faculties = db.prepare(
    `SELECT f.*, (SELECT COUNT(*) FROM departments d WHERE d.faculty_id = f.id AND d.archived = 0) AS dep_count
     FROM faculties f ORDER BY f.archived, f.name COLLATE NOCASE`
  ).all();
  const faculty = o.facultyId ? faculties.find((f) => f.id === o.facultyId) || null : null;
  let departments = [], department = null, courses = [];
  if (faculty) {
    departments = db.prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM courses c WHERE c.department_id = d.id AND c.archived = 0) AS course_count
       FROM departments d WHERE d.faculty_id = ? ORDER BY d.archived, d.name COLLATE NOCASE`
    ).all(faculty.id);
    department = o.departmentId ? departments.find((d) => d.id === o.departmentId) || null : null;
    if (department) {
      courses = db.prepare(
                `SELECT c.*, (SELECT COUNT(*) FROM papers p WHERE p.course_id = c.id) AS total_papers,
           (SELECT COUNT(*) FROM topics t WHERE t.course_id = c.id AND t.archived = 0) AS topic_count
         FROM courses c WHERE c.department_id = ? ORDER BY c.archived, c.level, c.code`
      ).all(department.id);
    }
  }
  res.status(o.status || 200).render('admin/catalog', {
    faculties, faculty, departments, department, courses,
    levels: LEVELS, error: o.error || null, saved: !!o.saved
  });
}

function back(res, facultyId, departmentId) {
  const q = [];
  if (facultyId) q.push('faculty=' + facultyId);
  if (departmentId) q.push('department=' + departmentId);
  q.push('saved=1');
  res.redirect('/admin/catalog?' + q.join('&'));
}

const gone = (req, res) => show(req, res, { error: 'That item no longer exists.', status: 404 });

router.get('/', (req, res) => {
  show(req, res, {
    facultyId: toId(req.query.faculty),
    departmentId: toId(req.query.department),
    saved: req.query.saved === '1'
  });
});

/* ---------- Faculties ---------- */
router.post('/faculty/add', (req, res) => {
  const name = cleanName(req.body.name);
  if (!name || name.length > 100) {
    return show(req, res, { error: 'Enter a faculty name (up to 100 characters).', status: 400 });
  }
  try {
    const info = db.prepare('INSERT INTO faculties (name, created_by) VALUES (?, ?)').run(name, req.staff.id);
    logAudit(req.staff.id, 'catalog_faculty_add', name, req.ip);
    back(res, Number(info.lastInsertRowid));
  } catch (e) {
    if (!isUnique(e)) throw e;
    show(req, res, { error: 'A faculty with that name already exists (it may be archived).', status: 400 });
  }
});

router.post('/faculty/:id/rename', (req, res) => {
  const f = getFaculty(toId(req.params.id));
  if (!f) return gone(req, res);
  const name = cleanName(req.body.name);
  if (!name || name.length > 100) {
    return show(req, res, { facultyId: f.id, error: 'Enter a faculty name (up to 100 characters).', status: 400 });
  }
  try {
    db.prepare('UPDATE faculties SET name = ? WHERE id = ?').run(name, f.id);
    logAudit(req.staff.id, 'catalog_faculty_rename', `${f.name} -> ${name}`, req.ip);
    back(res, f.id);
  } catch (e) {
    if (!isUnique(e)) throw e;
    show(req, res, { facultyId: f.id, error: 'Another faculty already has that name.', status: 400 });
  }
});

router.post('/faculty/:id/archive', (req, res) => {
  const f = getFaculty(toId(req.params.id));
  if (!f) return gone(req, res);
  const n = db.prepare('SELECT COUNT(*) AS c FROM departments WHERE faculty_id = ? AND archived = 0').get(f.id).c;
  if (n > 0) {
    return show(req, res, { facultyId: f.id, error: `Archive its ${n} active department(s) first.`, status: 400 });
  }
  db.prepare('UPDATE faculties SET archived = 1 WHERE id = ?').run(f.id);
  logAudit(req.staff.id, 'catalog_faculty_archive', f.name, req.ip);
  back(res);
});

router.post('/faculty/:id/restore', (req, res) => {
  const f = getFaculty(toId(req.params.id));
  if (!f) return gone(req, res);
  db.prepare('UPDATE faculties SET archived = 0 WHERE id = ?').run(f.id);
  logAudit(req.staff.id, 'catalog_faculty_restore', f.name, req.ip);
  back(res, f.id);
});

/* ---------- Departments ---------- */
router.post('/department/add', (req, res) => {
  const f = getFaculty(toId(req.body.faculty_id));
  if (!f) return gone(req, res);
  if (f.archived) return show(req, res, { facultyId: f.id, error: 'Restore this faculty before adding to it.', status: 400 });
  const name = cleanName(req.body.name);
  if (!name || name.length > 100) {
    return show(req, res, { facultyId: f.id, error: 'Enter a department name (up to 100 characters).', status: 400 });
  }
  try {
    const info = db.prepare('INSERT INTO departments (faculty_id, name, created_by) VALUES (?, ?, ?)')
      .run(f.id, name, req.staff.id);
    logAudit(req.staff.id, 'catalog_department_add', `${f.name} / ${name}`, req.ip);
    back(res, f.id, Number(info.lastInsertRowid));
  } catch (e) {
    if (!isUnique(e)) throw e;
    show(req, res, { facultyId: f.id, error: 'This faculty already has a department with that name (it may be archived).', status: 400 });
  }
});

router.post('/department/:id/rename', (req, res) => {
  const d = getDept(toId(req.params.id));
  if (!d) return gone(req, res);
  const name = cleanName(req.body.name);
  if (!name || name.length > 100) {
    return show(req, res, { facultyId: d.faculty_id, departmentId: d.id, error: 'Enter a department name (up to 100 characters).', status: 400 });
  }
  try {
    db.prepare('UPDATE departments SET name = ? WHERE id = ?').run(name, d.id);
    logAudit(req.staff.id, 'catalog_department_rename', `${d.name} -> ${name}`, req.ip);
    back(res, d.faculty_id, d.id);
  } catch (e) {
    if (!isUnique(e)) throw e;
    show(req, res, { facultyId: d.faculty_id, departmentId: d.id, error: 'Another department in this faculty already has that name.', status: 400 });
  }
});

router.post('/department/:id/archive', (req, res) => {
  const d = getDept(toId(req.params.id));
  if (!d) return gone(req, res);
  const n = db.prepare('SELECT COUNT(*) AS c FROM courses WHERE department_id = ? AND archived = 0').get(d.id).c;
  if (n > 0) {
    return show(req, res, { facultyId: d.faculty_id, departmentId: d.id, error: `Archive its ${n} active course(s) first.`, status: 400 });
  }
  db.prepare('UPDATE departments SET archived = 1 WHERE id = ?').run(d.id);
  logAudit(req.staff.id, 'catalog_department_archive', d.name, req.ip);
  back(res, d.faculty_id);
});

router.post('/department/:id/restore', (req, res) => {
  const d = getDept(toId(req.params.id));
  if (!d) return gone(req, res);
  const f = getFaculty(d.faculty_id);
  if (f.archived) {
    return show(req, res, { facultyId: f.id, error: 'Restore the faculty first.', status: 400 });
  }
  db.prepare('UPDATE departments SET archived = 0 WHERE id = ?').run(d.id);
  logAudit(req.staff.id, 'catalog_department_restore', d.name, req.ip);
  back(res, d.faculty_id, d.id);
});

/* ---------- Courses ---------- */
router.post('/course/add', (req, res) => {
  const d = getDept(toId(req.body.department_id));
  if (!d) return gone(req, res);
  const ctx = { facultyId: d.faculty_id, departmentId: d.id, status: 400 };
  if (d.archived) return show(req, res, { ...ctx, error: 'Restore this department before adding courses.' });

  const code = normalizeCode(req.body.code);
  const title = cleanName(req.body.title);
  const level = parseInt(req.body.level, 10);
  if (!code) return show(req, res, { ...ctx, error: 'Course code must look like CSC 201 (letters, then 3 or 4 digits).' });
  if (!title || title.length > 150) return show(req, res, { ...ctx, error: 'Enter a course title (up to 150 characters).' });
  if (!LEVELS.includes(level)) return show(req, res, { ...ctx, error: 'Choose a valid level.' });

  try {
    db.prepare('INSERT INTO courses (department_id, level, code, title, created_by) VALUES (?, ?, ?, ?, ?)')
      .run(d.id, level, code, title, req.staff.id);
    logAudit(req.staff.id, 'catalog_course_add', `${code} (L${level}) in ${d.name}`, req.ip);
    back(res, d.faculty_id, d.id);
  } catch (e) {
    if (!isUnique(e)) throw e;
    show(req, res, { ...ctx, error: `${code} already exists in this department (it may be archived).` });
  }
});

router.post('/course/:id/edit', (req, res) => {
  const c = getCourse(toId(req.params.id));
  if (!c) return gone(req, res);
  const ctx = { facultyId: c.faculty_id, departmentId: c.department_id, status: 400 };

  const title = cleanName(req.body.title);
  if (!title || title.length > 150) return show(req, res, { ...ctx, error: 'Enter a course title (up to 150 characters).' });

  let code = c.code, level = c.level;
  if (c.total_papers === 0) {           // code and level are locked once papers exist
    code = normalizeCode(req.body.code);
    level = parseInt(req.body.level, 10);
    if (!code) return show(req, res, { ...ctx, error: 'Course code must look like CSC 201.' });
    if (!LEVELS.includes(level)) return show(req, res, { ...ctx, error: 'Choose a valid level.' });
  }
  try {
    db.prepare('UPDATE courses SET code = ?, title = ?, level = ? WHERE id = ?').run(code, title, level, c.id);
    logAudit(req.staff.id, 'catalog_course_edit', `${c.code} -> ${code}, L${level}, ${title}`, req.ip);
    back(res, c.faculty_id, c.department_id);
  } catch (e) {
    if (!isUnique(e)) throw e;
    show(req, res, { ...ctx, error: `${code} already exists in this department.` });
  }
});

router.post('/course/:id/archive', (req, res) => {
  const c = getCourse(toId(req.params.id));
  if (!c) return gone(req, res);
  if (c.active_papers > 0) {
    return show(req, res, {
      facultyId: c.faculty_id, departmentId: c.department_id, status: 400,
      error: `${c.code} still has ${c.active_papers} active paper(s). Archive those first.`
    });
  }
  db.prepare('UPDATE courses SET archived = 1 WHERE id = ?').run(c.id);
  logAudit(req.staff.id, 'catalog_course_archive', c.code, req.ip);
  back(res, c.faculty_id, c.department_id);
});

router.post('/course/:id/restore', (req, res) => {
  const c = getCourse(toId(req.params.id));
  if (!c) return gone(req, res);
  const d = getDept(c.department_id);
  if (d.archived) {
    return show(req, res, { facultyId: c.faculty_id, departmentId: d.id, status: 400, error: 'Restore the department first.' });
  }
  db.prepare('UPDATE courses SET archived = 0 WHERE id = ?').run(c.id);
  logAudit(req.staff.id, 'catalog_course_restore', c.code, req.ip);
  back(res, c.faculty_id, c.department_id);
});

/* ---------- Topics (per course) ---------- */
const MAX_TOPICS = 30;

function showCourse(req, res, courseId, o = {}) {
  const course = db.prepare(
    `SELECT c.*, d.name AS dept_name, d.faculty_id, f.name AS faculty_name
     FROM courses c
     JOIN departments d ON d.id = c.department_id
     JOIN faculties f ON f.id = d.faculty_id
     WHERE c.id = ?`
  ).get(courseId);
  if (!course) return res.status(404).render('admin/404');
   const topics = db.prepare(
    `SELECT t.id, t.name, t.status, t.origin, t.archived,
       (SELECT COUNT(*) FROM questions q WHERE q.topic_id = t.id AND q.archived = 0) AS q_count
     FROM topics t WHERE t.course_id = ? ORDER BY t.archived, t.name COLLATE NOCASE`
  ).all(courseId);
  res.status(o.status || 200).render('admin/catalog-course', {
    course, topics, error: o.error || null, saved: !!o.saved
  });
}

const getTopic = (courseId, topicId) =>
  (topicId ? db.prepare('SELECT * FROM topics WHERE id = ? AND course_id = ?').get(topicId, courseId) : null);

router.get('/course/:id', (req, res) => {
  showCourse(req, res, toId(req.params.id), { saved: req.query.saved === '1' });
});

router.post('/course/:id/topic/add', (req, res) => {
  const c = getCourse(toId(req.params.id));
  if (!c) return res.status(404).render('admin/404');
  const fail = (m) => showCourse(req, res, c.id, { error: m, status: 400 });
  if (c.archived) return fail('Restore this course before adding topics.');

  const name = cleanName(req.body.name);
  if (name.length < 2 || name.length > 80) return fail('Enter a topic name (2 to 80 characters).');
  const n = db.prepare('SELECT COUNT(*) AS c FROM topics WHERE course_id = ? AND archived = 0').get(c.id).c;
  if (n >= MAX_TOPICS) return fail(`A course can have at most ${MAX_TOPICS} topics.`);

  try {
    db.prepare('INSERT INTO topics (course_id, name, created_by) VALUES (?, ?, ?)').run(c.id, name, req.staff.id);
  } catch (e) {
    if (!isUnique(e)) throw e;
    return fail('This course already has a topic with that name (it may be archived).');
  }
  logAudit(req.staff.id, 'catalog_topic_add', `${c.code}: ${name}`, req.ip);
  res.redirect(`/admin/catalog/course/${c.id}?saved=1`);
});

router.post('/course/:id/topic/:tid/rename', (req, res) => {
  const c = getCourse(toId(req.params.id));
  if (!c) return res.status(404).render('admin/404');
  const t = getTopic(c.id, toId(req.params.tid));
  if (!t) return showCourse(req, res, c.id, { error: 'That topic no longer exists.', status: 404 });

  const name = cleanName(req.body.name);
  if (name.length < 2 || name.length > 80) {
    return showCourse(req, res, c.id, { error: 'Enter a topic name (2 to 80 characters).', status: 400 });
  }
  try {
    db.prepare('UPDATE topics SET name = ? WHERE id = ?').run(name, t.id);
  } catch (e) {
    if (!isUnique(e)) throw e;
    return showCourse(req, res, c.id, { error: 'Another topic in this course already has that name.', status: 400 });
  }
  logAudit(req.staff.id, 'catalog_topic_rename', `${c.code}: ${t.name} -> ${name}`, req.ip);
  res.redirect(`/admin/catalog/course/${c.id}?saved=1`);
});

router.post('/course/:id/topic/:tid/archive', (req, res) => {
  const c = getCourse(toId(req.params.id));
  if (!c) return res.status(404).render('admin/404');
  const t = getTopic(c.id, toId(req.params.tid));
  if (!t) return showCourse(req, res, c.id, { error: 'That topic no longer exists.', status: 404 });
  const n = db.prepare('SELECT COUNT(*) AS c FROM questions WHERE topic_id = ? AND archived = 0').get(t.id).c;
  if (n > 0) {
    return showCourse(req, res, c.id, {
      error: `${n} question(s) use this topic. A Manager must merge it into another topic first.`, status: 400
    });
  }
  db.prepare('UPDATE topics SET archived = 1 WHERE id = ?').run(t.id);
  logAudit(req.staff.id, 'catalog_topic_archive', `${c.code}: ${t.name}`, req.ip);
  res.redirect(`/admin/catalog/course/${c.id}?saved=1`);
});

router.post('/course/:id/topic/:tid/restore', (req, res) => {
  const c = getCourse(toId(req.params.id));
  if (!c) return res.status(404).render('admin/404');
  const t = getTopic(c.id, toId(req.params.tid));
  if (!t) return showCourse(req, res, c.id, { error: 'That topic no longer exists.', status: 404 });
  db.prepare('UPDATE topics SET archived = 0 WHERE id = ?').run(t.id);
  logAudit(req.staff.id, 'catalog_topic_restore', `${c.code}: ${t.name}`, req.ip);
  res.redirect(`/admin/catalog/course/${c.id}?saved=1`);
});

router.post('/course/:id/topic/:tid/merge', (req, res) => {
  if (req.staff.role !== 'manager') return res.status(403).render('admin/403');
  const c = getCourse(toId(req.params.id));
  if (!c) return res.status(404).render('admin/404');
  const from = getTopic(c.id, toId(req.params.tid));
  const into = getTopic(c.id, toId(req.body.into));
  const fail = (m) => showCourse(req, res, c.id, { error: m, status: 400 });
  if (!from || !into) return fail('That topic no longer exists.');
  if (from.id === into.id) return fail('Choose a different topic to merge into.');
  if (into.archived || into.status !== 'approved') return fail('You can only merge into an approved, active topic.');

  const moved = db.transaction(() => {
    const ids = db.prepare('SELECT id FROM questions WHERE topic_id = ?').all(from.id).map((r) => r.id);
    db.prepare('UPDATE questions SET topic_id = ? WHERE topic_id = ?').run(into.id, from.id);
    ids.forEach((qid) => logQuestionEvent(qid, req.staff.id, 'topic_set', `merged ${from.name} into ${into.name}`));
    db.prepare('UPDATE topics SET archived = 1 WHERE id = ?').run(from.id);
    return ids.length;
  })();
  logAudit(req.staff.id, 'catalog_topic_merge', `${c.code}: ${from.name} -> ${into.name} (${moved} questions)`, req.ip);
  res.redirect(`/admin/catalog/course/${c.id}?saved=1`);
});

module.exports = router;

