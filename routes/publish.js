const express = require('express');
const { db, logAudit, logPaperEvent } = require('../db');
const { canPublish } = require('../lib/permissions');
const { csrfCheck } = require('../lib/auth');
const { priceForPaper } = require('../lib/pricing');

const router = express.Router();
router.use((req, res, next) => (req.method === 'POST' ? csrfCheck(req, res, next) : next()));
router.use((req, res, next) => {
  res.locals.fmtCfa = (n) => Number(n).toLocaleString('en-US') + ' CFA';
  next();
});

const DONE = {
  published: 'Paper published.',
  unpublished: 'Paper unpublished. It is back in the ready list.'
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

function publishBlock(req, paper) {
  if (paper.archived || paper.status !== 'ready') {
    return { msg: 'That paper is not waiting to be published.', status: 400 };
  }
  const g = canPublish(req.staff, paper.id);
  if (!g.ok) return { msg: g.reason, status: 403 };
  return null;
}

function showList(req, res, o = {}) {
  const base = `SELECT p.id, p.type, p.year, p.semester, p.updated_at, c.code, c.title, u.name AS uploader_name
     FROM papers p JOIN courses c ON c.id = p.course_id
     LEFT JOIN staff u ON u.id = p.created_by
     WHERE p.archived = 0 AND p.status = ?`;
  const ready = db.prepare(base + ' ORDER BY p.updated_at, p.id LIMIT 200').all('ready');
  const mine = ready
    .filter((p) => canPublish(req.staff, p.id).ok)
    .map((p) => ({ ...p, price: priceForPaper(p.id) }));
  const published = db.prepare(base + ' ORDER BY p.updated_at DESC, p.id DESC LIMIT 200').all('published')
    .map((p) => ({ ...p, price: priceForPaper(p.id) }));
  const platformSet = !!db.prepare("SELECT 1 FROM price_rules WHERE scope = 'platform'").get();

  res.status(o.status || 200).render('admin/publish', {
    ready: mine, hidden: ready.length - mine.length, published, platformSet,
    error: o.error || null, done: o.done || null, reasonFor: o.reasonFor || null, reason: o.reason || ''
  });
}

router.get('/', (req, res) => showList(req, res, { done: DONE[req.query.done] || null }));

router.get('/:id', (req, res) => {
  const paper = getPaper(toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  const b = publishBlock(req, paper);
  if (b) return showList(req, res, { error: b.msg, status: b.status });
  res.render('admin/publish-confirm', { paper, price: priceForPaper(paper.id) });
});

router.post('/:id/publish', (req, res) => {
  const paper = getPaper(toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  const b = publishBlock(req, paper);
  if (b) return showList(req, res, { error: b.msg, status: b.status });

  const price = priceForPaper(paper.id);
  if (price === null) {
    return showList(req, res, { error: 'No price is set. Ask a Manager to set the platform price first.', status: 400 });
  }
  const ok = db.transaction(() => {
    const r = db.prepare(
      `UPDATE papers SET status = 'published', updated_at = datetime('now')
       WHERE id = ? AND status = 'ready' AND archived = 0`).run(paper.id);
    if (r.changes !== 1) return false;
    logPaperEvent(paper.id, req.staff.id, 'published', `Price at publish: ${price} CFA`);
    return true;
  })();
  if (!ok) return showList(req, res, { error: 'That paper changed. Open it again.', status: 409 });
  logAudit(req.staff.id, 'paper_published', `paper ${paper.id}`, req.ip);
  res.redirect('/admin/publish?done=published');
});

router.post('/:id/unpublish', (req, res) => {
  const paper = getPaper(toId(req.params.id));
  if (!paper) return res.status(404).render('admin/404');
  if (paper.status !== 'published') {
    return showList(req, res, { error: 'That paper is not published.', status: 400 });
  }
  const reason = String(req.body.reason || '').replace(/\s+/g, ' ').trim();
  if (reason.length < 5 || reason.length > 500) {
    return showList(req, res, {
      error: 'Write why you are unpublishing it (5 to 500 characters).',
      reasonFor: paper.id, reason, status: 400
    });
  }
  const ok = db.transaction(() => {
    const r = db.prepare(
      `UPDATE papers SET status = 'ready', updated_at = datetime('now')
       WHERE id = ? AND status = 'published'`).run(paper.id);
    if (r.changes !== 1) return false;
    logPaperEvent(paper.id, req.staff.id, 'unpublished', reason);
    return true;
  })();
  if (!ok) return showList(req, res, { error: 'That paper changed. Open it again.', status: 409 });
  logAudit(req.staff.id, 'paper_unpublished', `paper ${paper.id}`, req.ip);
  res.redirect('/admin/publish?done=unpublished');
});

module.exports = router;