const fs = require('fs');
const { PDFDocument } = require('pdf-lib');

const file = process.argv[2];
if (!file) { console.error('Usage: node scripts/read-stamp.js path\\to\\file.pdf'); process.exit(1); }

(async () => {
  const doc = await PDFDocument.load(fs.readFileSync(file), { updateMetadata: false });
  console.log('Subject :', doc.getSubject() || '(none)');
  console.log('Keywords:', doc.getKeywords() || '(none)');
  console.log('\nIf there is an account such as S-000123, run: node scripts/student.js find S-000123');
})().catch((e) => { console.error('Could not read that file:', e.message); process.exit(1); });