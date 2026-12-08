const express = require('express');
const crypto = require('crypto');
const { db, logAudit } = require('../db');
const { safeEqual } = require('../lib/auth');
const { priceForPaper } = require('../lib/pricing');

const router = express.Router();

router.use('/checkout', express.json({ limit: '10kb' }));
router.use('/checkout', (err, req, res, next) => res.status(400).json({ error: 'Bad request.' }));

router.post('/checkout', (req, res) => {
  if (!req.student) return res.status(401).json({ error: 'login' });
  const sent = String(req.get('x-csrf-token') || '');
  if (!req.studentSession || !safeEqual(sent, req.studentSession.csrf)) {
    return res.status(403).json({ error: 'Security check failed. Refresh the page and try again.' });
  }
  // Fake payments only run when explicitly switched on. Never set this on the live site.
  if (process.env.PAYMENTS_SIMULATED !== 'true') {
    return res.status(503).json({ error: 'Payments are not available yet.' });
  }

  const b = req.body || {};
  const provider = b.provider === 'mtn' || b.provider === 'orange' ? b.provider : null;
  if (!provider) return res.status(400).json({ error: 'Choose MTN or Orange.' });

  const ids = Array.isArray(b.paper_ids) ? [...new Set(b.paper_ids.map(Number))] : [];
  if (ids.length < 1 || ids.length > 30 || ids.some((n) => !Number.isInteger(n) || n < 1)) {
    return res.status(400).json({ error: 'Choose at least one paper.' });
  }
  const expected = Number(b.expected_total);

  const recentOrders = db.prepare(
    "SELECT COUNT(*) AS c FROM orders WHERE student_id = ? AND created_at > datetime('now', '-10 minutes')"
  ).get(req.student.id).c;
  if (recentOrders >= 10) return res.status(429).json({ error: 'Too many orders. Wait a few minutes.' });

  const ph = ids.map(() => '?').join(',');
  const live = db.prepare(
    `SELECT p.id FROM papers p
     JOIN courses c ON c.id = p.course_id
     JOIN departments d ON d.id = c.department_id
     JOIN faculties f ON f.id = d.faculty_id
     WHERE p.id IN (${ph}) AND p.status = 'published' AND p.archived = 0
       AND c.archived = 0 AND d.archived = 0 AND f.archived = 0`
  ).all(...ids);
  if (live.length !== ids.length) {
    return res.status(400).json({ error: 'One of these papers is no longer available. Refresh the page.' });
  }

  const owned = db.prepare(
    `SELECT paper_id FROM purchases WHERE student_id = ? AND paper_id IN (${ph})`
  ).all(req.student.id, ...ids);
  if (owned.length > 0) {
    return res.status(400).json({ error: 'You already own one of these papers. Refresh the page.' });
  }

  // The server decides the price. The browser's number is only a check.
  const prices = {};
  let total = 0;
  for (const id of ids) {
    const pr = priceForPaper(id);
    if (!pr) return res.status(400).json({ error: 'One of these papers has no price yet.' });
    prices[id] = pr;
    total += pr;
  }
  if (expected !== total) return res.status(409).json({ error: 'price_changed', total, prices });

  // Simulated payment: the order is created already paid. A real MTN/Orange payment
  // will create it as 'pending' here and mark it paid when the provider confirms.
  const ref = 'SIM-' + crypto.randomBytes(6).toString('hex').toUpperCase();
  let orderId;
  try {
    orderId = db.transaction(() => {
      const o = db.prepare(
        `INSERT INTO orders (student_id, total, provider, status, payment_ref, simulated, paid_at)
         VALUES (?, ?, ?, 'paid', ?, 1, datetime('now'))`
      ).run(req.student.id, total, provider, ref);
      const oid = Number(o.lastInsertRowid);
      const addItem = db.prepare('INSERT INTO order_items (order_id, paper_id, price) VALUES (?, ?, ?)');
      const addBuy = db.prepare('INSERT INTO purchases (student_id, paper_id, order_id, price) VALUES (?, ?, ?, ?)');
      for (const id of ids) {
        addItem.run(oid, id, prices[id]);
        addBuy.run(req.student.id, id, oid, prices[id]);
      }
      return oid;
    })();
  } catch (e) {
    if (String((e && e.message) || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'You already own one of these papers. Refresh the page.' });
    }
    throw e;
  }

  logAudit(null, 'order_paid_simulated', `student ${req.student.id} order ${orderId} total ${total}`, req.ip || '');
  res.json({ ok: true, order_id: orderId, total, count: ids.length, single_id: ids.length === 1 ? ids[0] : null });
});

module.exports = router;