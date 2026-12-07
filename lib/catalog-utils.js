// "csc201" or "CSC 201" -> "CSC 201"
function normalizeCode(raw) {
  const m = String(raw || '').trim().match(/^([A-Za-z]{2,5})\s*(\d{3,4}[A-Za-z]?)$/);
  return m ? `${m[1].toUpperCase()} ${m[2].toUpperCase()}` : null;
}

module.exports = { normalizeCode };