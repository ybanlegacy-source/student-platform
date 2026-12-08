const express = require('express');
const { db } = require('../db');
const { SEMESTERS } = require('../config');
const { effectivePrices } = require('../lib/pricing');

const router = express.Router();

const cleanType = (t) => (t === 'exam' ? 'exam' : 'ca');
const toInt = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const yearLabel = (y) => `${y}/${y + 1}`;
const semLabel = (s) => (s === 1 ? 'First Semester' : 'Second Semester');

// Only papers students are allowed to see
const LIVE = `p.status = 'published' AND p.archived = 0
  AND c.archived = 0 AND d.archived = 0 AND f.archived = 0`;

router.get('/filter', (req, res) => {
  const type = cleanType(req.query.type);
  const rows = db.prepare(
    `SELECT f.id AS fid, f.name AS fname, d.id AS did, d.name AS dname,
            c.level, p.year, p.semester
     FROM papers p
     JOIN courses c ON c.id = p.course_id
     JOIN departments d ON d.id = c.department_id
     JOIN faculties f ON f.id = d.faculty_id
     WHERE ${LIVE} AND p.type = ?
     GROUP BY f.id, d.id, c.level, p.year, p.semester
     ORDER BY f.name COLLATE NOCASE, d.name COLLATE NOCASE`
  ).all(type);

  const facs = new Map();
  for (const r of rows) {
    if (!facs.has(r.fid)) facs.set(r.fid, { id: r.fid, name: r.fname, deps: new Map() });
    const f = facs.get(r.fid);
    if (!f.deps.has(r.did)) f.deps.set(r.did, { id: r.did, name: r.dname, levels: new Map() });
    const d = f.deps.get(r.did);
    if (!d.levels.has(r.level)) d.levels.set(r.level, new Map());
    const l = d.levels.get(r.level);
    if (!l.has(r.year)) l.set(r.year, []);
    l.get(r.year).push(r.semester);
  }

  const data = [...facs.values()].map((f) => ({
    id: f.id,
    name: f.name,
    departments: [...f.deps.values()].map((d) => ({
      id: d.id,
      name: d.name,
      levels: [...d.levels.entries()].sort((a, b) => a[0] - b[0]).map(([level, years]) => ({
        level,
        years: [...years.entries()].sort((a, b) => b[0] - a[0])
          .map(([year, sems]) => ({ year, semesters: sems.sort() }))
      }))
    }))
  }));

  res.render('filter', {
    type, data, typeLabel: type === 'exam' ? 'Exam questions' : 'CA questions'
  });
});

router.get('/results', (req, res) => {
  const type = cleanType(req.query.type);
  const did = toInt(req.query.department);
  const level = toInt(req.query.level);
  const year = toInt(req.query.year);
  const semester = toInt(req.query.semester);
  const back = '/filter?type=' + type;

  if (!did || !level || !year || !SEMESTERS.includes(semester)) return res.redirect(back);

  const dept = db.prepare(
    `SELECT d.id, d.name FROM departments d
     JOIN faculties f ON f.id = d.faculty_id
     WHERE d.id = ? AND d.archived = 0 AND f.archived = 0`
  ).get(did);
  if (!dept) return res.redirect(back);

  const price = effectivePrices().get(dept.id) ?? null;

  const owned = new Set(req.student
    ? db.prepare('SELECT paper_id FROM purchases WHERE student_id = ?').all(req.student.id).map((r) => r.paper_id)
    : []);

  const papers = db.prepare(
    `SELECT p.id, c.code, c.title
     FROM papers p
     JOIN courses c ON c.id = p.course_id
     JOIN departments d ON d.id = c.department_id
     JOIN faculties f ON f.id = d.faculty_id
     WHERE ${LIVE} AND d.id = ? AND c.level = ? AND p.type = ? AND p.year = ? AND p.semester = ?
     ORDER BY c.code`
  ).all(dept.id, level, type, year, semester)
    .map((p) => ({ ...p, price, owned: owned.has(p.id) }));

  res.render('results', {
    type, typeLabel: type === 'exam' ? 'Exam questions' : 'CA questions',
    deptName: dept.name, level, yearLabel: yearLabel(year), semLabel: semLabel(semester), papers,
    simulated: process.env.PAYMENTS_SIMULATED === 'true'
  });
});

module.exports = router;