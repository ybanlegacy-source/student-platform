const { db } = require('../db');

const EFFECTIVE_SQL = `
  COALESCE(
    (SELECT price FROM price_rules WHERE scope = 'department' AND department_id = d.id),
    (SELECT price FROM price_rules WHERE scope = 'faculty' AND faculty_id = d.faculty_id),
    (SELECT price FROM price_rules WHERE scope = 'platform')
  )`;

// Map of department id -> price in CFA (null if no price applies)
function effectivePrices() {
  const rows = db.prepare(`SELECT d.id AS dept_id, ${EFFECTIVE_SQL} AS price FROM departments d`).all();
  const m = new Map();
  rows.forEach((r) => m.set(r.dept_id, r.price));
  return m;
}

// The price a student pays for this paper right now (null if none is set)
function priceForPaper(paperId) {
  const row = db.prepare(
    `SELECT ${EFFECTIVE_SQL} AS price
     FROM papers p
     JOIN courses c ON c.id = p.course_id
     JOIN departments d ON d.id = c.department_id
     WHERE p.id = ?`
  ).get(paperId);
  return row ? row.price : null;
}

module.exports = { effectivePrices, priceForPaper };