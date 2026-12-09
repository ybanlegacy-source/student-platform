const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FIGURES_DIR = path.join(__dirname, '..', 'private', 'figures');
fs.mkdirSync(FIGURES_DIR, { recursive: true });

const MIME = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const NAME = /^[a-f0-9]{32}\.(png|jpg|webp)$/;

// Decides by the file's first bytes, not by its name
function sniffImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  return null;
}

function saveFigure(buf, ext) {
  const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
  fs.writeFileSync(path.join(FIGURES_DIR, name), buf, { flag: 'wx' });
  return name;
}

function removeFigure(name) {
  if (!NAME.test(String(name))) return;
  try { fs.unlinkSync(path.join(FIGURES_DIR, name)); } catch (e) { /* ignore */ }
}

function figureMime(name) {
  const m = NAME.exec(String(name));
  return m ? MIME[m[1]] : null;
}

module.exports = { FIGURES_DIR, sniffImage, saveFigure, removeFigure, figureMime };