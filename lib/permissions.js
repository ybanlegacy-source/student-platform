const { db } = require('../db');

// The only place that decides who may review or publish a paper.
// Rule: nobody may review or publish a paper they created, edited,
// or replaced the PDF of. Applies to every role, Managers included.

function paperIdOf(paper) {
  return paper !== null && typeof paper === 'object' ? paper.id : paper;
}

function hasTouched(staffId, paperId) {
  return !!db.prepare(
    `SELECT 1 FROM paper_events
     WHERE paper_id = ? AND staff_id = ?
       AND action IN ('created','edited','pdf_replaced') LIMIT 1`
  ).get(paperId, staffId);
}

function gate(staff, paper, roles, verb) {
  if (!staff || !roles.includes(staff.role)) {
    return { ok: false, reason: `Your role cannot ${verb} papers.` };
  }
  const id = paperIdOf(paper);
  if (!db.prepare('SELECT 1 FROM papers WHERE id = ?').get(id)) {
    return { ok: false, reason: 'Paper not found.' };
  }
  if (hasTouched(staff.id, id)) {
    return { ok: false, reason: `You created or edited this paper, so someone else must ${verb} it.` };
  }
  return { ok: true, reason: null };
}

function canReview(staff, paper) {
  return gate(staff, paper, ['reviewer', 'manager'], 'review');
}

function canPublish(staff, paper) {
  return gate(staff, paper, ['reviewer', 'manager'], 'publish');
}

module.exports = { canReview, canPublish };