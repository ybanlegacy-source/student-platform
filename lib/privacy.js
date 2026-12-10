const crypto = require('crypto');
const { db } = require('../db');
const { hashPassword } = require('./password');

function exportStudent(studentId) {
  const account = db.prepare(
    'SELECT id, name, email, phone, created_at, consent_version, consent_at FROM students WHERE id = ?').get(studentId);
  const purchases = db.prepare(
    `SELECT c.code, p.type, p.year, p.semester, pu.price, pu.created_at
     FROM purchases pu JOIN papers p ON p.id = pu.paper_id JOIN courses c ON c.id = p.course_id
     WHERE pu.student_id = ? ORDER BY pu.id`).all(studentId);
  const orders = db.prepare(
    `SELECT id, total, provider, status, payment_ref, simulated, created_at, paid_at
     FROM orders WHERE student_id = ? ORDER BY id`).all(studentId);
  const sessions = db.prepare(
    `SELECT s.id, c.code, p.type, p.year, s.status, s.timed, s.started_at, s.finished_at
     FROM practice_sessions s JOIN papers p ON p.id = s.paper_id JOIN courses c ON c.id = p.course_id
     WHERE s.student_id = ? ORDER BY s.id`).all(studentId);
  const answers = db.prepare(
    `SELECT a.session_id, c.code, q.position AS question_position, t.name AS topic, a.qtype,
            a.chosen_label, a.is_correct, a.confidence, a.self_rating, a.seconds, a.created_at
     FROM attempts a
     JOIN questions q ON q.id = a.question_id
     JOIN papers p ON p.id = q.paper_id
     JOIN courses c ON c.id = p.course_id
     LEFT JOIN topics t ON t.id = q.topic_id
     WHERE a.student_id = ? ORDER BY a.id`).all(studentId);
  const reports = db.prepare(
    'SELECT question_id, category, note, status, created_at FROM question_reports WHERE student_id = ?').all(studentId);
  return { exported_at: new Date().toISOString(), account, purchases, orders, practice_sessions: sessions, answers, reports };
}

// Deletes learning history and anonymizes the account. Orders and purchases are kept as financial records.
function eraseStudent(studentId) {
  const scrambled = hashPassword(crypto.randomBytes(24).toString('hex'));
  db.transaction(() => {
    db.prepare('DELETE FROM attempts WHERE student_id = ?').run(studentId);
    db.prepare('DELETE FROM session_questions WHERE session_id IN (SELECT id FROM practice_sessions WHERE student_id = ?)').run(studentId);
    db.prepare('DELETE FROM practice_sessions WHERE student_id = ?').run(studentId);
    db.prepare('DELETE FROM question_reports WHERE student_id = ?').run(studentId);
    db.prepare('DELETE FROM student_sessions WHERE student_id = ?').run(studentId);
    db.prepare('DELETE FROM password_resets WHERE student_id = ?').run(studentId);
    db.prepare(
      `UPDATE students SET name = 'Deleted student', email = ?, phone = NULL, password_hash = ?, active = 0,
              consent_version = NULL, consent_at = NULL WHERE id = ?`
    ).run(`deleted-${studentId}@deleted.invalid`, scrambled, studentId);
  })();
}

module.exports = { exportStudent, eraseStudent };