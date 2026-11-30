// Markdown highlighting for the editor. The output's text must equal the input exactly: markup only
// wraps it, never adds or removes characters (caret positions are plain-text offsets).

// Escaped the way the browser serializes text (&nbsp; included), so paint() can compare innerHTML.
const esc = s => s.replace(/[&<>\u00a0]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\u00a0": "&nbsp;" })[c]);
// Non-prose (markers, URLs, links, code) is excluded from the browser's spellcheck.
const NS = ' spellcheck="false"';
// Markers; `hide` ones are only shown while the caret touches their .fmt element (see reveal()).
const mk = (s, hide) => `<span class="md${hide ? " hide" : ""}"${NS}>${esc(s)}</span>`;
const link = (href, text) =>
  /^(https?:|mailto:|\/)/i.test(href)
    ? `<a href="${esc(href).replace(/"/g, "&quot;")}"${NS}>${esc(text)}</a>`
    : esc(text);

const INLINE = new RegExp([
  /(`+)(.+?)\1/,                                    // 1,2 code
  /\[\[([^\]\n]+)\]\]/,                             // 3 [[2024-01-31]] wiki link
  /\[([^\]\n]+)\]\(([^()\s]+)\)/,                   // 4,5 [text](url)
  /(https?:\/\/[^\s<>]*[^\s<>.,;:!?'")\]])/,         // 6 bare url
  /(?<!\w)(\*\*|__)(?=\S)(.+?)(?<=\S)\7(?!\w)/,      // 7,8 bold
  /(?<!\w)(\*|_)(?=\S)(.+?)(?<=\S)\9(?!\w)/,         // 9,10 italic
  /~~(?=\S)(.+?)(?<=\S)~~/,                         // 11 strikethrough
].map(r => r.source).join("|"), "g");

function inline(s) {
  let out = "", i = 0;
  for (const m of s.matchAll(INLINE)) {
    out += esc(s.slice(i, m.index));
    i = m.index + m[0].length;
    if (m[1]) out += `<code class="fmt"${NS}>${mk(m[1], 1)}${esc(m[2])}${mk(m[1], 1)}</code>`;
    else if (m[3]) {
      const day = m[3].match(/^\d{4}-\d{2}-\d{2}/);
      out += `<span class="fmt"${NS}>${mk("[[", 1)}${day ? link("/" + day[0], m[3]) : esc(m[3])}${mk("]]", 1)}</span>`;
    }
    else if (m[4]) out += `<span class="fmt">${mk("[", 1)}${link(m[5], m[4])}${mk(`](${m[5]})`, 1)}</span>`;
    else if (m[6]) out += link(m[6], m[6]);
    else if (m[7]) out += `<b class="fmt">${mk(m[7], 1)}${inline(m[8])}${mk(m[7], 1)}</b>`;
    else if (m[9]) out += `<i class="fmt">${mk(m[9], 1)}${inline(m[10])}${mk(m[9], 1)}</i>`;
    else out += `<s class="fmt">${mk("~~", 1)}${inline(m[11])}${mk("~~", 1)}</s>`;
  }
  return out + esc(s.slice(i));
}

// A list item's marker (with a checkbox, if any); PREFIX is any line marker: heading, item or quote.
const BULLET = String.raw`\s*(?:[-*+]|\d+[.)]) (?:\[[ xX]\] )?`;
export const ITEM = new RegExp(`^(${BULLET})(.*)`);
export const PREFIX = new RegExp(`^(?:#{1,6} |${BULLET}|>+ ?)`);
export const RULE = /^ {0,3}([-*_])( ?\1){2,}\s*$/;  // a horizontal rule: ---, - - -, ***

function lineHtml(line) {
  let m;
  if ((m = line.match(/^(#{1,6} )(.*)/))) return `<span class="fmt h h${m[1].length - 1}">${mk(m[1], 1)}${inline(m[2])}</span>`;
  // Rule: a full-width line; the marker text stays in place (transparent) so the caret can land on it.
  if (RULE.test(line)) return `<span class="fmt hr">${mk(line)}</span>`;
  if ((m = line.match(ITEM))) return mk(m[1]) + inline(m[2]);
  if ((m = line.match(/^(>+ ?)(.*)/))) return `<span class="quote">${mk(m[1])}${inline(m[2])}</span>`;
  return inline(line);
}

// A paragraph's timestamp, "**09:05 am.** " at the start of its line (see stampHere()). It's drawn small in
// the left margin as "9:05 am"; the rest of its text is hidden (still in textContent, like the markers).
export const STAMP = /^\*\*(\d\d):(\d\d) ([ap]m)\.\*\* /, STAMPS = new RegExp(STAMP.source, "gm");
function stampHtml([, h, m, ap]) {
  const zero = h[0] === "0" ? "0" : "";
  return `<span class="stamp"${NS}><span class="x">**${zero}</span>${h.slice(zero.length)}:${m} ${ap}<span class="x">.** </span></span>`;
}

// Each non-empty line outside code is a paragraph (.p) with a gap below it, parskip-style;
// list items stay tight (.li) except the last of a run. The "\n"s stay outside the wrappers.
export function markdown(text) {
  let fence = false;
  const lines = text.split("\n");
  return lines.map((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return `<span class="md code-line"${NS}>${esc(line)}</span>`; }
    if (fence) return `<span class="code-line"${NS}>${esc(line)}</span>`;
    if (!line) return "";
    const s = line.match(STAMP);
    if (s) return `<span class="p">${stampHtml(s)}${inline(line.slice(s[0].length))}</span>`;
    const tight = ITEM.test(line) && i + 1 < lines.length && ITEM.test(lines[i + 1]);
    return `<span class="${tight ? "li" : "p"}">${lineHtml(line)}</span>`;
  }).join("\n");
}

// Whether the text right after `before` is prose: not in a code block or inline code, nor in a URL.
export function plain(before) {
  const line = before.slice(before.lastIndexOf("\n") + 1);
  return (before.match(/^\s*(```|~~~)/gm) || []).length % 2 === 0 &&
    (line.match(/`/g) || []).length % 2 === 0 && !/(:\/\/|www\.)\S*$/.test(line);
}
