const express = require('express');
const { db, logAudit, logPaperEvent, PRIVATE_DIR } = require('../db');
const { canReview } = require('../lib/permissions');
const { csrfCheck } = require('../lib/auth');

const router = express.Router();
router.use((req, res, next) => (req.method === 'POST' ? csrfCheck(req, res, next) : next()));

const EVENT_LABEL = {
  created: 'Uploaded the paper', edited: 'Edited details', pdf_replaced: 'Replaced the PDF',
  submitted: 'Submitted for PDF check', pdf_checked: 'Passed PDF check',
  pdf_rejected: 'Sent back from PDF check', price_set: 'Set the price', published: 'Published',
  unpublished: 'Unpublished', archived: 'Archived', restored: 'Restored'
};
router.use((req, res, next) => { res.locals.eventLabel = EVENT_LABEL; next(); });

const DONE = {
  passed: 'Paper passed the PDF check. It is now ready to publish.',
  sent_back: 'Paper sent back to the uploader.'
};

const toId = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };

const PAPER_SQL = `
  SELECT p.*, c.code, c.title, c.level, d.name AS dept_name, f.name AS faculty_name,
         u.name AS uploader_name
  FROM papers p
  JOIN courses c ON c.id = p.course_id
  JOIN departments d ON d.id = c.department_id
  JOIN faculties f ON f.id = d.faculty_id
  LEFT JOIN staff u ON u.id = p.created_by`;

const getPaper = (id) => (id ? db.prepare(PAPER_SQL + ' WHERE p.id = ?').get(id) : null);

// Returns null if this person may check this paper right now, otherwise { msg, status }
function blocked(req, paper) {
  if (paper.archived || paper.status !== 'pdf_check') {
    return { msg: 'That paper is no longer waiting for a PDF check.', status: 400 };
  }
  const g = canReview(req.staff, paper.id);
  if (!g.ok) return { msg: g.reason, status: 403 };
  return null;
}

function showQueue(req, res, o = {}) {
  const rows = db.prepare(
    `SELECT p.id, p.type, p.year, p.semester, p.updated_at, c.code, c.title, u.name AS uploader_name
     FROM papers p JOIN courses c ON c.id = p.course_id
     LEFT JOIN staff u ON u.id = p.created_by
     WHERE p.status = 'pdf_check' AND p.archived = 0
     ORDER BY p.updated_at, p.id LIMIT 200`
  ).all();
  const papers = rows.filter((p) => canReview(req.staff, p.id).ok);
  res.status(o.status || 200).render('admin/pdf-check', {
    papers, hidden: rows.length - papers.length, error: o.error || null, done: o.done || null
  });
}

function showPaper(req, res, paper, o = {}) {
  const history = db.prepare(
    `SELECT e.action, e.detail, e.created_at, s.name
     FROM paper_events e LEFT JOIN staff s ON s.id = e.staff_id
     WHERE e.paper_id = ? ORDER BY e.id DESC`
  ).all(paper.id);
  res.status(o.status || 200).render('admin/pdf-check-paper', {
    paper, history, error: o.error || null, reason: o.reason || ''
  });
}

router.get('/', (req, res) => {
  showQueue(req, res, { done: DONE[req.query.done] || null });
});

router.get('/:id', (req, res) => {
  const paper = getPaper(toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  const b = blocked(req, paper);
  if (b) return showQueue(req, res, { error: b.msg, status: b.status });
  showPaper(req, res, paper);
});

router.get('/:id/pdf', (req, res) => {
  const paper = getPaper(toId(req.params.id));
  if (!paper || blocked(req, paper) || !/^[a-f0-9]{32}\.pdf$/.test(String(paper.pdf_path))) {
    return res.status(404).render('admin/404');
  }
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': 'inline; filename="paper.pdf"',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store'
  });
  res.sendFile(paper.pdf_path, { root: PRIVATE_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).send('File missing.');
  });
});

router.post('/:id/pass', (req, res) => {
  const paper = getPaper(toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  const b = blocked(req, paper);
  if (b) return showQueue(req, res, { error: b.msg, status: b.status });
  if (String(req.body.pdf_ref || '') !== paper.pdf_path) {
    return showPaper(req, res, paper, {
      error: 'The PDF changed while you were reviewing. Check the new file below, then try again.', status: 409
    });
  }

  const ok = db.transaction(() => {
    const r = db.prepare(
      `UPDATE papers SET status = 'ready', updated_at = datetime('now')
       WHERE id = ? AND status = 'pdf_check' AND pdf_path = ?`
    ).run(paper.id, paper.pdf_path);
    if (r.changes !== 1) return false;
    logPaperEvent(paper.id, req.staff.id, 'pdf_checked', null);
    return true;
  })();

  if (!ok) return showQueue(req, res, { error: 'That paper changed. Open it again.', status: 409 });
  logAudit(req.staff.id, 'pdf_check_pass', `paper ${paper.id}`, req.ip);
  res.redirect('/admin/pdf-check?done=passed');
});

router.post('/:id/reject', (req, res) => {
  const paper = getPaper(toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  const b = blocked(req, paper);
  if (b) return showQueue(req, res, { error: b.msg, status: b.status });

  const reason = String(req.body.reason || '').replace(/\s+/g, ' ').trim();
  if (reason.length < 5 || reason.length > 500) {
    return showPaper(req, res, paper, {
      error: 'Write why you are sending it back (5 to 500 characters).', reason, status: 400
    });
  }
  if (String(req.body.pdf_ref || '') !== paper.pdf_path) {
    return showPaper(req, res, paper, {
      error: 'The PDF changed while you were reviewing. Check the new file below, then try again.', reason, status: 409
    });
  }

  const ok = db.transaction(() => {
    const r = db.prepare(
      `UPDATE papers SET status = 'draft', updated_at = datetime('now')
       WHERE id = ? AND status = 'pdf_check' AND pdf_path = ?`
    ).run(paper.id, paper.pdf_path);
    if (r.changes !== 1) return false;
    logPaperEvent(paper.id, req.staff.id, 'pdf_rejected', reason);
    return true;
  })();

  if (!ok) return showQueue(req, res, { error: 'That paper changed. Open it again.', status: 409 });
  logAudit(req.staff.id, 'pdf_check_reject', `paper ${paper.id}`, req.ip);
  res.redirect('/admin/pdf-check?done=sent_back');
});

module.exports = router;