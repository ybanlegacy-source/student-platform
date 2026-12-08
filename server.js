const express = require('express');
const path = require('path');
const PDFDocument = require('pdfkit');
const { db } = require('./db');
const { loadStudent, requireStudent } = require('./lib/student-auth');

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3000;

// Tell Express to use EJS for templating
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Serve CSS, JS, images from the "public" folder
app.use(express.static(path.join(__dirname, 'public')));
app.use(loadStudent);
app.use('/admin', require('./routes/admin'));
app.use(require('./routes/student'));
app.use(require('./routes/account'));

// Routes
app.get('/', (req, res) => {
  res.render('index');
});

app.get('/what-do-you-need', (req, res) => {
  res.render('what-do-you-need');
});



app.get('/library', requireStudent, (req, res) => {
  res.render('library');
});

app.get('/download', (req, res) => {
  let items = [];
  try { items = JSON.parse(req.query.items || '[]'); } catch (e) { items = []; }
  items = (Array.isArray(items) ? items : []).slice(0, 30);

  if (items.length === 0) {
    return res.status(400).send('Nothing to download.');
  }

  const clean = (v) => String(v || '').slice(0, 120);

  const fileName = items.length === 1
    ? `${clean(items[0].code)}-${clean(items[0].type)}-${clean(items[0].year)}`.replace(/[^a-z0-9\-]+/gi, '_')
    : 'past-questions-bundle';

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}.pdf"`);

  const doc = new PDFDocument({ size: 'A4', margin: 56 });
  doc.pipe(res);

  items.forEach((raw, i) => {
    if (i > 0) doc.addPage();

    const item = {
      code: clean(raw.code),
      title: clean(raw.title),
      type: clean(raw.type),
      year: clean(raw.year),
      semester: clean(raw.semester)
    };

    doc.font('Helvetica-Bold').fontSize(11).fillColor('#6B6A66')
       .text(item.type === 'exam' ? 'EXAM QUESTIONS' : 'CA QUESTIONS');
    doc.moveDown(0.6);

    doc.font('Helvetica-Bold').fontSize(26).fillColor('#1C1C1E').text(item.code);
    doc.font('Helvetica').fontSize(15).text(item.title);
    doc.moveDown(0.5);

    doc.fontSize(11).fillColor('#6B6A66').text(`${item.year}   |   ${item.semester}`);
    doc.moveDown(1);

    doc.moveTo(56, doc.y).lineTo(539, doc.y).strokeColor('#E5E3DD').stroke();
    doc.moveDown(1.2);

    doc.font('Helvetica').fontSize(12).fillColor('#1C1C1E')
       .text('Placeholder document. The real past question paper for this course will appear here once the university archive is connected.', { lineGap: 4 });
  });

  doc.end();
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
