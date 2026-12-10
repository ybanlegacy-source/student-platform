const { db } = require('../db');

// The questions waiting for this checker, plus how many are hidden because they touched them
function queueFor(staff) {
  if (!staff || staff.role !== 'checker') return { items: [], hidden: 0, noDepartments: false };
  const deptCount = db.prepare('SELECT COUNT(*) AS c FROM staff_departments WHERE staff_id = ?').get(staff.id).c;
  if (deptCount === 0) return { items: [], hidden: 0, noDepartments: true };

  const rows = db.prepare(
    `WITH numbered AS (
       SELECT id, ROW_NUMBER() OVER (PARTITION BY paper_id ORDER BY position, id) AS num
       FROM questions WHERE archived = 0
     )
     SELECT q.id, q.paper_id, q.qtype, q.body, q.origin, q.created_by, q.updated_at,
            n.num, c.code, p.type AS ptype, p.year, p.semester, t.name AS topic_name
     FROM questions q
     JOIN numbered n ON n.id = q.id
     JOIN papers p ON p.id = q.paper_id
     JOIN courses c ON c.id = p.course_id
     LEFT JOIN topics t ON t.id = q.topic_id
     WHERE q.status = 'needs_check' AND q.archived = 0 AND p.archived = 0
       AND c.department_id IN (SELECT department_id FROM staff_departments WHERE staff_id = ?)
     ORDER BY q.updated_at, q.id LIMIT 300`
  ).all(staff.id);

  const touched = new Set(db.prepare(
    `SELECT DISTINCT question_id FROM question_events
     WHERE staff_id = ? AND action IN ('created','edited','reopened','submitted')`
  ).all(staff.id).map((r) => r.question_id));

  const items = rows.filter((r) => !touched.has(r.id) && r.created_by !== staff.id);
  return { items, hidden: rows.length - items.length, noDepartments: false };
}

module.exports = { queueFor };