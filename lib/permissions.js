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

// Whether this checker may check this question right now
function canCheckQuestion(staff, questionId) {
  if (!staff || staff.role !== 'checker') return { ok: false, reason: 'Only checkers can check questions.' };
  const q = db.prepare(
    `SELECT q.id, q.status, q.archived, q.created_by, c.department_id, p.archived AS p_archived
     FROM questions q
     JOIN papers p ON p.id = q.paper_id
     JOIN courses c ON c.id = p.course_id
     WHERE q.id = ?`
  ).get(questionId);
  if (!q) return { ok: false, reason: 'Question not found.' };
  if (!db.prepare('SELECT 1 FROM staff_departments WHERE staff_id = ? AND department_id = ?').get(staff.id, q.department_id)) {
    return { ok: false, reason: 'This question is outside your departments.' };
  }
  if (q.archived || q.p_archived || q.status !== 'needs_check') {
    return { ok: false, reason: 'This question is not waiting for a check.' };
  }
  const touched = q.created_by === staff.id || db.prepare(
    `SELECT 1 FROM question_events
     WHERE question_id = ? AND staff_id = ? AND action IN ('created','edited','reopened','submitted') LIMIT 1`
  ).get(q.id, staff.id);
  if (touched) {
    return { ok: false, reason: 'You created, edited or submitted this question, so another checker must check it.' };
  }
  return { ok: true, reason: null };
}

module.exports = { canReview, canPublish, canCheckQuestion };