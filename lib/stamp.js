const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');

const MAX_PAGES = 100;

// Returns an error message for an unusable PDF, or null if it is fine
async function checkPdf(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 100 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return 'That file is not a valid PDF.';
  }
  let doc;
  try {
    doc = await PDFDocument.load(buf);
  } catch (e) {
    if (/encrypt/i.test(String((e && e.message) || ''))) {
      return 'That PDF is password-protected. Remove the password and upload it again.';
    }
    return 'That PDF could not be read. Re-save it as a normal PDF and try again.';
  }
  const n = doc.getPageCount();
  if (n < 1) return 'That PDF has no pages.';
  if (n > MAX_PAGES) return `That PDF has more than ${MAX_PAGES} pages.`;
  return null;
}

// Standard PDF fonts only draw plain letters, so fold accents and drop the rest
function ascii(s) {
  return String(s)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
}

// Adds a visible footer to every page and hidden metadata. Works in memory; the stored file never changes.
async function stampPdf(buf, o) {
  const doc = await PDFDocument.load(buf);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const idLabel = 'S-' + String(o.studentId).padStart(6, '0');
  const text = `Licensed to ${ascii(o.name) || 'student'} | ID ${idLabel} | ${o.date}`;
  const color = rgb(0.35, 0.35, 0.35);

  for (const page of doc.getPages()) {
    const box = page.getCropBox();
    let angle = ((page.getRotation().angle % 360) + 360) % 360;
    if (angle % 90 !== 0) angle = 0;

    const x0 = box.x, y0 = box.y, W = box.width, H = box.height;
    const visibleW = angle % 180 === 0 ? W : H;

    let size = 7.5;
    const natural = font.widthOfTextAtSize(text, size);
    const room = visibleW - 50;
    if (natural > room && room > 0) size = Math.max(4, (size * room) / natural);

    // Put the footer at the bottom of the page as the viewer shows it
    let x, y;
    if (angle === 0)        { x = x0 + 36;     y = y0 + 14; }
    else if (angle === 90)  { x = x0 + W - 14; y = y0 + 36; }
    else if (angle === 180) { x = x0 + W - 36; y = y0 + H - 14; }
    else                    { x = x0 + 14;     y = y0 + H - 36; }

    page.drawText(text, { x, y, size, font, color, rotate: degrees(angle) });
  }

  doc.setSubject(`Licensed to account ${idLabel}`);
  doc.setKeywords([`account:${idLabel}`, `order:${o.orderId}`, `paper:${o.paperId}`]);
  doc.setProducer('Past Questions Platform');

  return Buffer.from(await doc.save());
}

module.exports = { checkPdf, stampPdf };