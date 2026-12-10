const express = require('express');
const multer = require('multer');
const { db, logAudit, logQuestionEvent } = require('../db');
const { FIGURE_MAX_MB } = require('../config');
const { csrfCheck } = require('../lib/auth');
const { renderContent } = require('../lib/content');
const { FIGURES_DIR, sniffImage, saveFigure, removeFigure, figureMime } = require('../lib/figures');

const router = express.Router({ mergeParams: true });

const LABELS = ['A', 'B', 'C', 'D', 'E', 'F'];
const SOURCE_TYPES = ['lecturer', 'marking_scheme', 'textbook', 'checker_worked'];
const SOURCE_LABEL = {
  lecturer: 'Lecturer (write the name)',
  marking_scheme: 'Marking scheme (say where it is)',
  textbook: 'Textbook (title and page; write the answer in your own words)',
  checker_worked: 'Checker to work out and verify (for example a calculation)'
};
const STATUS = {
  draft: ['Draft', 'gray'],
  needs_check: ['Needs checking', 'warn'],
  approved: ['Approved', 'ok']
};

const toId = (v) => { const n = parseInt(v, 10); return Number.isInteger(n) && n > 0 ? n : null; };
const isDbRule = (e) => String((e && e.code) || '').startsWith('SQLITE_CONSTRAINT');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: FIGURE_MAX_MB * 1024 * 1024, files: 1, fields: 40, fieldSize: 30000 }
}).single('figure');

function receive(req, res, next) {
  upload(req, res, (err) => {
    if (err) {
      req.uploadError = err.code === 'LIMIT_FILE_SIZE'
        ? `The figure is larger than ${FIGURE_MAX_MB} MB.`
        : 'The upload failed. Check the file and try again.';
    }
    next();
  });
}

// Every route here works on one paper the person is allowed to see
router.use((req, res, next) => {
  const id = toId(req.params.id);
  const paper = id ? db.prepare(
    `SELECT p.id, p.course_id, p.type, p.year, p.semester, p.archived, p.created_by,
            c.code, c.title AS course_title
     FROM papers p JOIN courses c ON c.id = p.course_id WHERE p.id = ?`
  ).get(id) : null;
  if (!paper || (req.staff.role !== 'manager' && paper.created_by !== req.staff.id)) {
    return res.status(404).render('admin/404');
  }
  req.paper = paper;
  next();
});

const base = (req) => `/admin/papers/${req.paper.id}/questions`;
const getQuestion = (req, qid) => (qid
  ? db.prepare('SELECT * FROM questions WHERE id = ? AND paper_id = ?').get(qid, req.paper.id) : null);
const getOptions = (qid) => db.prepare(
  'SELECT label, body, is_correct FROM question_options WHERE question_id = ? ORDER BY label').all(qid);
const courseTopics = (courseId) => db.prepare(
  `SELECT id, name FROM topics WHERE course_id = ? AND status = 'approved' AND archived = 0
   ORDER BY name COLLATE NOCASE`).all(courseId);

/* ---------- form helpers ---------- */
function emptyForm() {
  return { qtype: 'mcq', body: '', explanation: '', model_answer: '', topic_id: null,
           source_type: '', source_note: '', correct: null, options: {}, ai: false };
}

function formFromQuestion(q, options) {
  const o = {};
  let correct = null;
  options.forEach((x) => { o[x.label] = x.body; if (x.is_correct) correct = x.label; });
  return {
    qtype: q.qtype, body: q.body, explanation: q.explanation || '', model_answer: q.model_answer || '',
    topic_id: q.topic_id, source_type: q.answer_source_type || '', source_note: q.answer_source_note || '',
    correct, options: o, ai: q.origin === 'ai'
  };
}

function parseForm(req) {
  const b = req.body || {};
  const clean = (v) => String(v || '').replace(/\r\n?/g, '\n').trim();
  const f = {
    qtype: ['mcq', 'written'].includes(b.type) ? b.type : '',
    body: clean(b.body),
    explanation: clean(b.explanation),
    model_answer: clean(b.model_answer),
    topic_id: toId(b.topic_id),
    source_type: SOURCE_TYPES.includes(b.source_type) ? b.source_type : '',
    source_note: String(b.source_note || '').replace(/\s+/g, ' ').trim(),
    correct: LABELS.includes(b.correct) ? b.correct : null,
    options: {},
    ai: b.ai_assisted === '1'
  };
  LABELS.forEach((l) => { f.options[l] = String(b['opt_' + l] || '').replace(/\s+/g, ' ').trim(); });
  return f;
}

function validate(f, topics) {
  if (!f.qtype) return 'Choose the question type.';
  if (f.body.length < 3 || f.body.length > 4000) return 'Question text must be 3 to 4000 characters.';
  if (f.explanation.length > 3000) return 'The explanation is too long (3000 characters max).';
  if (f.model_answer.length > 3000) return 'The model answer is too long (3000 characters max).';
  if (f.source_note.length > 300) return 'The source note is too long (300 characters max).';
  if (f.topic_id && !topics.some((t) => t.id === f.topic_id)) return 'Choose a topic from the list.';
  if (f.qtype === 'mcq') {
    const filled = LABELS.filter((l) => f.options[l]);
    if (filled.some((l, i) => l !== LABELS[i])) return 'Fill the options in order (A, B, C…) with no gaps.';
    if (filled.some((l) => f.options[l].length > 500)) return 'Each option can be up to 500 characters.';
    if (f.correct && !filled.includes(f.correct)) return 'The correct answer must be one of the options you filled in.';
  }
  return null;
}

function readFigure(req) {
  if (req.uploadError) return { error: req.uploadError };
  if (!req.file) return {};
  const ext = sniffImage(req.file.buffer);
  if (!ext) return { error: 'The figure must be a PNG, JPEG or WebP image.' };
  return { ext, buf: req.file.buffer };
}

function insertOptions(qid, f) {
  if (f.qtype !== 'mcq') return;
  const add = db.prepare('INSERT INTO question_options (question_id, label, body, is_correct) VALUES (?, ?, ?, ?)');
  LABELS.forEach((l) => { if (f.options[l]) add.run(qid, l, f.options[l], f.correct === l ? 1 : 0); });
}

function readiness(q, options) {
  const p = [];
  if (!q.body || q.body.trim().length < 3) p.push('Write the question text.');
  if (q.qtype === 'mcq') {
    if (options.length < 2) p.push('Add at least two options.');
    if (options.filter((o) => o.is_correct).length !== 1) p.push('Mark exactly one option as correct.');
  }
  if (q.qtype === 'written' && (!q.model_answer || q.model_answer.trim().length < 3)) p.push('Write the model answer.');
  if (!q.answer_source_type || !q.answer_source_note || q.answer_source_note.trim().length < 3) {
    p.push('Say where the answer comes from (answer source and a short note).');
  }
  return p;
}

/* ---------- pages ---------- */
function showEditor(req, res, o = {}) {
  const q = o.q || null;
  const options = q ? getOptions(q.id) : [];
  const locked = !!q && (q.status !== 'draft' || !!q.archived);
  const form = o.form || (q ? formFromQuestion(q, options) : emptyForm());

  let rendered = null;
  if (locked) {
    rendered = {
      body: renderContent(q.body),
      explanation: q.explanation ? renderContent(q.explanation) : '',
      model_answer: q.model_answer ? renderContent(q.model_answer) : '',
      options: options.map((x) => ({ label: x.label, html: renderContent(x.body, { inline: true }), correct: !!x.is_correct }))
    };
  }
  const history = q ? db.prepare(
    `SELECT e.action, e.detail, e.created_at, s.name
     FROM question_events e LEFT JOIN staff s ON s.id = e.staff_id
     WHERE e.question_id = ? ORDER BY e.id DESC LIMIT 30`).all(q.id) : [];
  const topicRow = q && q.topic_id ? db.prepare('SELECT name FROM topics WHERE id = ?').get(q.topic_id) : null;
  const sentBack = q && q.status === 'draft' && history[0] && history[0].action === 'sent_back' ? history[0] : null;

  res.status(o.status || 200).render('admin/question', {
    paper: req.paper, q, form, locked, rendered, history, sentBack,
    topicName: topicRow ? topicRow.name : null,
    topics: courseTopics(req.paper.course_id),
    sources: SOURCE_LABEL, sourceKeys: SOURCE_TYPES, labels: LABELS, qStatus: STATUS,
    error: o.error || null, errorList: o.errorList || null, saved: !!o.saved, maxMb: FIGURE_MAX_MB
  });
}

router.get('/', (req, res) => {
  const rows = db.prepare(
    `SELECT q.id, q.position, q.qtype, q.body, q.status, q.archived, q.origin, q.answer_source_type,
            t.name AS topic_name,
            (SELECT action FROM question_events e WHERE e.question_id = q.id ORDER BY e.id DESC LIMIT 1) AS last_action
     FROM questions q LEFT JOIN topics t ON t.id = q.topic_id
     WHERE q.paper_id = ? ORDER BY q.archived, q.position, q.id`
  ).all(req.paper.id);
  const active = rows.filter((r) => !r.archived);
  active.forEach((r, i) => { r.num = i + 1; r.isFirst = i === 0; r.isLast = i === active.length - 1; });
  const counts = { draft: 0, needs_check: 0, approved: 0 };
  active.forEach((r) => { counts[r.status] += 1; });
  res.render('admin/questions', {
    paper: req.paper, rows, counts, total: active.length, qStatus: STATUS, sourceLabel: SOURCE_LABEL,
    saved: req.query.saved === '1'
  });
});

router.get('/new', (req, res) => {
  if (req.paper.archived) return res.redirect(base(req));
  showEditor(req, res);
});

// Live preview: the same code that students will see
router.post('/preview', csrfCheck, (req, res) => {
  const text = String((req.body && req.body.text) || '').slice(0, 5000);
  res.json({ html: renderContent(text, { inline: req.body.inline === '1' }) });
});

router.post('/', receive, csrfCheck, (req, res) => {
  const topics = courseTopics(req.paper.course_id);
  const f = parseForm(req);
  const fail = (m) => showEditor(req, res, { error: m, form: f, status: 400 });

  if (req.paper.archived) return fail('This paper is archived.');
  const problem = validate(f, topics);
  if (problem) return fail(problem);
  const fig = readFigure(req);
  if (fig.error) return fail(fig.error);

  const pos = db.prepare('SELECT COALESCE(MAX(position), 0) + 1 AS n FROM questions WHERE paper_id = ?').get(req.paper.id).n;
  const figName = fig.buf ? saveFigure(fig.buf, fig.ext) : null;
  try {
    const qid = db.transaction(() => {
      const info = db.prepare(
        `INSERT INTO questions (paper_id, position, qtype, body, figure_path, explanation, model_answer,
                                topic_id, answer_source_type, answer_source_note, created_by, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(req.paper.id, pos, f.qtype, f.body, figName, f.explanation || null,
            f.qtype === 'written' ? (f.model_answer || null) : null,
            f.topic_id, f.source_type || null, f.source_note || null, req.staff.id, f.ai ? 'ai' : 'manual');
      const id = Number(info.lastInsertRowid);
      insertOptions(id, f);
      logQuestionEvent(id, req.staff.id, 'created', null);
      return id;
    })();
    res.redirect(`${base(req)}/${qid}?saved=1`);
  } catch (e) {
    if (figName) removeFigure(figName);
    if (isDbRule(e)) return fail(e.message);
    throw e;
  }
});

router.get('/:qid', (req, res) => {
  const q = getQuestion(req, toId(req.params.qid));
  if (!q) return res.status(404).render('admin/404');
  showEditor(req, res, { q, saved: req.query.saved === '1' });
});

router.get('/:qid/figure', (req, res) => {
  const q = getQuestion(req, toId(req.params.qid));
  const mime = q && q.figure_path ? figureMime(q.figure_path) : null;
  if (!mime) return res.status(404).render('admin/404');
  res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
  res.sendFile(q.figure_path, { root: FIGURES_DIR }, (err) => {
    if (err && !res.headersSent) res.status(404).send('File missing.');
  });
});

router.post('/:qid', receive, csrfCheck, (req, res) => {
  const q = getQuestion(req, toId(req.params.qid));
  if (!q) return res.status(404).render('admin/404');
  const f = parseForm(req);
  const fail = (m) => showEditor(req, res, { q, form: f, error: m, status: 400 });

  if (q.archived) return fail('Restore this question before editing it.');
  if (q.status !== 'draft') return fail('Reopen the question before editing it.');
  const problem = validate(f, courseTopics(req.paper.course_id));
  if (problem) return fail(problem);
  const fig = readFigure(req);
  if (fig.error) return fail(fig.error);

  const options = getOptions(q.id);
  const prevOpts = options.map((x) => `${x.label}:${x.body}:${x.is_correct}`).join('|');
  const newOpts = f.qtype === 'mcq'
    ? LABELS.filter((l) => f.options[l]).map((l) => `${l}:${f.options[l]}:${f.correct === l ? 1 : 0}`).join('|') : '';
  const removeFig = !!req.body.remove_figure && !fig.buf;
  const newModel = f.qtype === 'written' ? f.model_answer : '';
  const newOrigin = f.ai ? 'ai' : 'manual';

  const changes = [];
  if (f.qtype !== q.qtype) changes.push('type');
  if (f.body !== q.body) changes.push('text');
  if (prevOpts !== newOpts) changes.push('options');
  if (f.explanation !== (q.explanation || '')) changes.push('explanation');
  if (newModel !== (q.model_answer || '')) changes.push('model answer');
  if ((f.topic_id || null) !== (q.topic_id || null)) changes.push('topic');
  if (f.source_type !== (q.answer_source_type || '') || f.source_note !== (q.answer_source_note || '')) changes.push('answer source');
  if (newOrigin !== q.origin) changes.push('AI-assisted flag');
  if (fig.buf || (removeFig && q.figure_path)) changes.push('figure');
  if (changes.length === 0) return res.redirect(`${base(req)}/${q.id}`);

  const newFig = fig.buf ? saveFigure(fig.buf, fig.ext) : null;
  const figurePath = newFig || (removeFig ? null : q.figure_path);
  try {
    db.transaction(() => {
      const r = db.prepare(
        `UPDATE questions SET qtype = ?, body = ?, figure_path = ?, explanation = ?, model_answer = ?,
                topic_id = ?, answer_source_type = ?, answer_source_note = ?, origin = ?,
                updated_at = datetime('now')
         WHERE id = ? AND status = 'draft' AND archived = 0`
      ).run(f.qtype, f.body, figurePath, f.explanation || null, newModel || null,
            f.topic_id, f.source_type || null, f.source_note || null, newOrigin, q.id);
      if (r.changes !== 1) throw new Error('This question changed. Reload the page.');
      db.prepare('DELETE FROM question_options WHERE question_id = ?').run(q.id);
      insertOptions(q.id, f);
      logQuestionEvent(q.id, req.staff.id, 'edited', changes.join(', '));
    })();
  } catch (e) {
    if (newFig) removeFigure(newFig);
    if (isDbRule(e) || /changed/.test(e.message)) return fail(e.message);
    throw e;
  }
  if (q.figure_path && figurePath !== q.figure_path) removeFigure(q.figure_path);
  res.redirect(`${base(req)}/${q.id}?saved=1`);
});

router.post('/:qid/submit', csrfCheck, (req, res) => {
  const q = getQuestion(req, toId(req.params.qid));
  if (!q) return res.status(404).render('admin/404');
  if (q.archived || q.status !== 'draft') {
    return showEditor(req, res, { q, error: 'Only draft questions can be submitted.', status: 400 });
  }
  const problems = readiness(q, getOptions(q.id));
  if (problems.length) return showEditor(req, res, { q, errorList: problems, status: 400 });

  try {
    db.transaction(() => {
      const r = db.prepare(
        "UPDATE questions SET status = 'needs_check', updated_at = datetime('now') WHERE id = ? AND status = 'draft'"
      ).run(q.id);
      if (r.changes !== 1) throw new Error('This question changed. Reload the page.');
      logQuestionEvent(q.id, req.staff.id, 'submitted', null);
    })();
  } catch (e) {
    if (isDbRule(e) || /changed/.test(e.message)) return showEditor(req, res, { q, error: e.message, status: 400 });
    throw e;
  }
  res.redirect(`${base(req)}?saved=1`);
});

router.post('/:qid/reopen', csrfCheck, (req, res) => {
  const q = getQuestion(req, toId(req.params.qid));
  if (!q) return res.status(404).render('admin/404');
  if (q.archived || q.status === 'draft') {
    return showEditor(req, res, { q, error: 'This question is already a draft.', status: 400 });
  }
  db.transaction(() => {
    db.prepare("UPDATE questions SET status = 'draft', updated_at = datetime('now') WHERE id = ?").run(q.id);
    logQuestionEvent(q.id, req.staff.id, 'reopened', `was ${q.status}`);
  })();
  res.redirect(`${base(req)}/${q.id}?saved=1`);
});

router.post('/:qid/archive', csrfCheck, (req, res) => {
  const q = getQuestion(req, toId(req.params.qid));
  if (!q || q.archived) return res.status(404).render('admin/404');
  db.transaction(() => {
    db.prepare("UPDATE questions SET archived = 1, updated_at = datetime('now') WHERE id = ?").run(q.id);
    logQuestionEvent(q.id, req.staff.id, 'archived', null);
  })();
  res.redirect(`${base(req)}?saved=1`);
});

router.post('/:qid/restore', csrfCheck, (req, res) => {
  const q = getQuestion(req, toId(req.params.qid));
  if (!q || !q.archived) return res.status(404).render('admin/404');
  db.transaction(() => {
    db.prepare("UPDATE questions SET archived = 0, updated_at = datetime('now') WHERE id = ?").run(q.id);
    logQuestionEvent(q.id, req.staff.id, 'restored', null);
  })();
  res.redirect(`${base(req)}?saved=1`);
});

router.post('/:qid/move/:dir', csrfCheck, (req, res) => {
  const q = getQuestion(req, toId(req.params.qid));
  const dir = req.params.dir === 'up' ? 'up' : (req.params.dir === 'down' ? 'down' : null);
  if (!q || q.archived || !dir) return res.status(404).render('admin/404');

  const list = db.prepare(
    'SELECT id FROM questions WHERE paper_id = ? AND archived = 0 ORDER BY position, id').all(req.paper.id)
    .map((x) => x.id);
  const i = list.indexOf(q.id);
  const j = dir === 'up' ? i - 1 : i + 1;
  if (i >= 0 && j >= 0 && j < list.length) {
    [list[i], list[j]] = [list[j], list[i]];
    const upd = db.prepare('UPDATE questions SET position = ? WHERE id = ?');
    db.transaction(() => { list.forEach((id, k) => upd.run(k + 1, id)); })();
  }
  res.redirect(base(req));
});

module.exports = router;