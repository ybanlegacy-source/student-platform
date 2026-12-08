const express = require('express');
const { db, logAudit, PRIVATE_DIR } = require('../db');
const { requireStudent } = require('../lib/student-auth');

const router = express.Router();

router.get('/library', requireStudent, (req, res) => {
  const rows = db.prepare(
    `SELECT pu.paper_id AS id, c.code, c.title, p.type, p.year, p.semester, d.name AS subject,
            (p.status = 'published' AND p.archived = 0) AS available
     FROM purchases pu
     JOIN papers p ON p.id = pu.paper_id
     JOIN courses c ON c.id = p.course_id
     JOIN departments d ON d.id = c.department_id
     WHERE pu.student_id = ?
     ORDER BY pu.created_at DESC, pu.id DESC`
  ).all(req.student.id);

  const items = rows.map((r) => ({
    id: r.id, code: r.code, title: r.title, type: r.type,
    year: `${r.year}/${r.year + 1}`,
    semester: r.semester === 1 ? 'First Semester' : 'Second Semester',
    subject: r.subject, available: !!r.available
  }));
  res.render('library', { items });
});

router.get('/download/:id', requireStudent, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = id > 0 ? db.prepare(
    `SELECT p.pdf_path, p.type, p.year, p.status, p.archived, c.code
     FROM purchases pu
     JOIN papers p ON p.id = pu.paper_id
     JOIN courses c ON c.id = p.course_id
     WHERE pu.student_id = ? AND pu.paper_id = ?`
  ).get(req.student.id, id) : null;

  if (!row) return res.status(404).send('Not found.');
  if (row.status !== 'published' || row.archived) {
    return res.status(410).send('This paper is temporarily unavailable. Please check back soon.');
  }
  if (!/^[a-f0-9]{32}\.pdf$/.test(String(row.pdf_path))) return res.status(404).send('Not found.');

  const name = `${row.code}-${row.type}-${row.year}-${row.year + 1}`.replace(/[^A-Za-z0-9-]+/g, '_');
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${name}.pdf"`,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store'
  });
  res.sendFile(row.pdf_path, { root: PRIVATE_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).send('File missing.');
  });
  logAudit(null, 'student_download', `student ${req.student.id} paper ${id}`, req.ip || '');
});

router.get('/payments', requireStudent, (req, res) => {
  const orders = db.prepare(
    `SELECT id, total, provider, status, payment_ref, simulated, created_at
     FROM orders WHERE student_id = ? ORDER BY id DESC LIMIT 100`
  ).all(req.student.id);
  const itemsOf = db.prepare(
    `SELECT c.code, c.title, p.type, p.year, oi.price
     FROM order_items oi
     JOIN papers p ON p.id = oi.paper_id
     JOIN courses c ON c.id = p.course_id
     WHERE oi.order_id = ? ORDER BY c.code`
  );
  orders.forEach((o) => { o.items = itemsOf.all(o.id); });
  res.render('payments', { orders });
});

module.exports = router;