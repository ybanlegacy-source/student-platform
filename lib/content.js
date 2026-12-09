const katex = require('katex');

const esc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const DOLLAR = '\uE000'; // stands in for an escaped \$ while we scan
// 1 code block, 2 display maths, 3 inline maths, 4 inline code
const TOKEN = /```[^\n]*\n?([\s\S]*?)```|\$\$([\s\S]+?)\$\$|\$(?!\s)([^$\n]*?[^\s$])\$(?!\d)|`([^`\n]+)`/g;

function math(latex, display) {
  try {
    return katex.renderToString(latex.split(DOLLAR).join('\\$'), {
      displayMode: display, throwOnError: false, trust: false,
      strict: 'ignore', maxSize: 30, maxExpand: 500
    });
  } catch (e) {
    return '<code>' + esc(latex) + '</code>';
  }
}

function plain(s, inline) {
  const h = esc(s).split(DOLLAR).join('$');
  return inline ? h.replace(/\n+/g, ' ') : h.replace(/\n/g, '<br>');
}

function renderContent(input, opts = {}) {
  const inline = !!opts.inline;
  const src = String(input || '').replace(/\r\n?/g, '\n').slice(0, 20000).split('\\$').join(DOLLAR);
  let out = '';
  let last = 0;
  let afterBlock = false;
  let m;
  TOKEN.lastIndex = 0;
  while ((m = TOKEN.exec(src))) {
    const isBlock = !inline && (m[1] !== undefined || m[2] !== undefined);
    let before = src.slice(last, m.index);
    if (afterBlock) before = before.replace(/^\n/, '');
    if (isBlock) before = before.replace(/\n$/, '');
    out += plain(before, inline);

    if (m[1] !== undefined) {
      const code = esc(m[1].replace(/\n$/, '')).split(DOLLAR).join('$');
      out += inline ? '<code>' + code + '</code>' : '<pre class="qcode"><code>' + code + '</code></pre>';
    } else if (m[2] !== undefined) {
      out += math(m[2].trim(), true);
    } else if (m[3] !== undefined) {
      out += math(m[3], false);
    } else {
      out += '<code>' + esc(m[4]).split(DOLLAR).join('$') + '</code>';
    }
    afterBlock = isBlock;
    last = TOKEN.lastIndex;
  }
  let rest = src.slice(last);
  if (afterBlock) rest = rest.replace(/^\n/, '');
  out += plain(rest, inline);
  return out;
}

module.exports = { renderContent };