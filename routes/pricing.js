const express = require('express');
const { db, logAudit } = require('../db');
const { PRICE_MIN, PRICE_MAX } = require('../config');
const { csrfCheck } = require('../lib/auth');
const { effectivePrices } = require('../lib/pricing');

const router = express.Router();
router.use((req, res, next) => (req.method === 'POST' ? csrfCheck(req, res, next) : next()));
router.use((req, res, next) => {
  res.locals.fmtCfa = (n) => Number(n).toLocaleString('en-US') + ' CFA';
  next();
});

const toId = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const cfa = (n) => Number(n).toLocaleString('en-US') + ' CFA';

function ruleOf(scope, id) {
  if (scope === 'platform') return db.prepare("SELECT * FROM price_rules WHERE scope = 'platform'").get();
  if (scope === 'faculty') return db.prepare("SELECT * FROM price_rules WHERE scope = 'faculty' AND faculty_id = ?").get(id);
  return db.prepare("SELECT * FROM price_rules WHERE scope = 'department' AND department_id = ?").get(id);
}

function parse(body) {
  const scope = String(body.scope || '');
  const action = String(body.action || '');
  if (!['platform', 'faculty', 'department'].includes(scope)) return { error: 'Unknown price level.' };
  if (!['set', 'remove'].includes(action)) return { error: 'Unknown action.' };

  let id = null;
  let name = 'Platform';
  if (scope === 'faculty') {
    const f = db.prepare('SELECT id, name, archived FROM faculties WHERE id = ?').get(toId(body.target_id));
    if (!f) return { error: 'That faculty no longer exists.' };
    if (f.archived && action === 'set') return { error: 'That faculty is archived.' };
    id = f.id; name = f.name;
  }
  if (scope === 'department') {
    const d = db.prepare(
      `SELECT d.id, d.name, d.archived, f.name AS faculty_name FROM departments d
       JOIN faculties f ON f.id = d.faculty_id WHERE d.id = ?`).get(toId(body.target_id));
    if (!d) return { error: 'That department no longer exists.' };
    if (d.archived && action === 'set') return { error: 'That department is archived.' };
    id = d.id; name = `${d.faculty_name} / ${d.name}`;
  }
  if (scope === 'platform' && action === 'remove') {
    return { error: 'The platform price cannot be removed. Set a new one instead.' };
  }

  let price = null;
  if (action === 'set') {
    const raw = String(body.price || '').trim();
    if (!/^\d{1,5}$/.test(raw)) return { error: 'Enter the price as a whole number of CFA.' };
    price = parseInt(raw, 10);
    if (price < PRICE_MIN || price > PRICE_MAX) {
      return { error: `Price must be between ${PRICE_MIN} and ${PRICE_MAX} CFA.` };
    }
  }
  return { input: { scope, id, action, price }, name };
}

function applyRule(input, staffId) {
  const { scope, id, action, price } = input;
  if (action === 'remove') {
    if (scope === 'faculty') db.prepare("DELETE FROM price_rules WHERE scope = 'faculty' AND faculty_id = ?").run(id);
    if (scope === 'department') db.prepare("DELETE FROM price_rules WHERE scope = 'department' AND department_id = ?").run(id);
    return;
  }
  const existing = ruleOf(scope, id);
  if (existing) {
    db.prepare("UPDATE price_rules SET price = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
      .run(price, staffId, existing.id);
  } else {
    db.prepare('INSERT INTO price_rules (scope, faculty_id, department_id, price, updated_by) VALUES (?, ?, ?, ?, ?)')
      .run(scope, scope === 'faculty' ? id : null, scope === 'department' ? id : null, price, staffId);
  }
}

// Applies the change, measures what it would affect, then rolls everything back
function simulate(input) {
  const before = effectivePrices();
  let after = before;
  const ROLLBACK = new Error('rollback');
  try {
    db.transaction(() => {
      applyRule(input, null);
      after = effectivePrices();
      throw ROLLBACK;
    })();
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
  const changed = [];
  for (const [deptId, p] of after) if (before.get(deptId) !== p) changed.push(deptId);
  if (changed.length === 0) return { depts: 0, papers: 0, published: 0 };
  const row = db.prepare(
    `SELECT COUNT(*) AS papers, COALESCE(SUM(p.status = 'published'), 0) AS published
     FROM papers p JOIN courses c ON c.id = p.course_id
     WHERE p.archived = 0 AND c.department_id IN (${changed.map(() => '?').join(',')})`
  ).get(...changed);
  return { depts: changed.length, papers: row.papers, published: row.published };
}

function showPage(req, res, o = {}) {
  const platform = db.prepare("SELECT * FROM price_rules WHERE scope = 'platform'").get();
  const faculties = db.prepare(
    `SELECT f.id, f.name, r.price AS rule_price FROM faculties f
     LEFT JOIN price_rules r ON r.scope = 'faculty' AND r.faculty_id = f.id
     WHERE f.archived = 0 ORDER BY f.name COLLATE NOCASE`).all();
  const eff = effectivePrices();
  const departments = db.prepare(
    `SELECT d.id, d.name, f.name AS faculty_name, r.price AS rule_price
     FROM departments d JOIN faculties f ON f.id = d.faculty_id
     LEFT JOIN price_rules r ON r.scope = 'department' AND r.department_id = d.id
     WHERE d.archived = 0 AND f.archived = 0
     ORDER BY f.name COLLATE NOCASE, d.name COLLATE NOCASE`).all()
    .map((d) => ({ ...d, effective: eff.has(d.id) ? eff.get(d.id) : null }));
  const recent = db.prepare(
    `SELECT a.action, a.detail, a.created_at, s.name
     FROM audit_log a LEFT JOIN staff s ON s.id = a.staff_id
     WHERE a.action IN ('price_set', 'price_removed') ORDER BY a.id DESC LIMIT 10`).all();
  res.status(o.status || 200).render('admin/pricing', {
    platform, faculties, departments, recent,
    error: o.error || null, saved: !!o.saved, min: PRICE_MIN, max: PRICE_MAX
  });
}

router.get('/', (req, res) => showPage(req, res, { saved: req.query.saved === '1' }));

router.post('/preview', (req, res) => {
  const p = parse(req.body || {});
  if (p.error) return showPage(req, res, { error: p.error, status: 400 });
  const { input } = p;
  const current = ruleOf(input.scope, input.id);
  const currentPrice = current ? current.price : null;
  const noChange = input.action === 'set' ? currentPrice === input.price : currentPrice === null;
  const impact = noChange ? { depts: 0, papers: 0, published: 0 } : simulate(input);

  let warn = null;
  if (input.action === 'set' && currentPrice && (input.price > currentPrice * 2 || input.price < currentPrice / 2)) {
    warn = `This is more than a 2x change (${cfa(currentPrice)} to ${cfa(input.price)}). Check for a typo.`;
  }
  const parent = input.scope === 'department' ? 'faculty or platform' : 'platform';
  res.render('admin/pricing-confirm', {
    input, name: p.name, noChange, impact, warn,
    oldLabel: currentPrice !== null ? cfa(currentPrice) : (input.scope === 'platform' ? 'Not set' : `No override (uses the ${parent} price)`),
    newLabel: input.action === 'set' ? cfa(input.price) : `Override removed (uses the ${parent} price)`,
    expectedOld: currentPrice !== null ? String(currentPrice) : ''
  });
});

router.post('/apply', (req, res) => {
  const p = parse(req.body || {});
  if (p.error) return showPage(req, res, { error: p.error, status: 400 });
  const { input } = p;
  const current = ruleOf(input.scope, input.id);
  if (String(req.body.expected_old || '') !== (current ? String(current.price) : '')) {
    return showPage(req, res, { error: 'That price changed since you previewed it. Start again.', status: 409 });
  }
  db.transaction(() => applyRule(input, req.staff.id))();
  const before = current ? cfa(current.price) : 'none';
  const after = input.action === 'set' ? cfa(input.price) : 'removed';
  logAudit(req.staff.id, input.action === 'set' ? 'price_set' : 'price_removed',
    `${p.name}: ${before} -> ${after}`, req.ip);
  res.redirect('/admin/pricing?saved=1');
});

module.exports = router;