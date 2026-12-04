// Editor: the entry is plain Markdown text, re-rendered with styling as you type.
// Expects DAY, DAYS and BODY, VERSION from the page.
import { renderCal, today } from "./calendar.js";
import { autosaver } from "./autosave.js";
import { merge as diff3 } from "./vendor/diff3.js";
import { markdown, plain, RULE, STAMP, STAMPS } from "./markdown.js";
import { htmlToMarkdown } from "./paste.js";
import { typingAssist } from "./assist.js";
import { inbox } from "./inbox.js";

// --- Text and caret as plain-text offsets ---
const ed = document.getElementById("ed");
export const getText = () => ed.textContent;

function offsetOf(node, off) {
  const r = document.createRange();
  r.selectNodeContents(ed);
  r.setEnd(node, off);
  return r.toString().length;
}
function getSel() {
  const s = getSelection();
  if (!s.rangeCount || !ed.contains(s.anchorNode)) return null;
  const r = s.getRangeAt(0);
  const a = offsetOf(r.startContainer, r.startOffset), b = offsetOf(r.endContainer, r.endOffset);
  if (a === b) return [a, b];
  // A selection reaching into a stamp covers all of it (selecting skips its hidden parts), so copying,
  // cutting or typing over it never leaves half a stamp.
  const t = ed.textContent, sa = stampOf(t, a), sb = stampOf(t, b);
  return [sa && a > sa[0] && a < sa[1] ? sa[0] : a, sb && b > sb[0] && b < sb[1] ? sb[1] : b];
}
// At a boundary, the end of a stamp's (hidden) text is skipped for the start of the next node, so a caret
// just after a stamp sits at the start of the paragraph's text, not in the margin.
function pointAt(n) {
  const w = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
  let last = null;
  for (let node; (node = w.nextNode()); n -= node.length) {
    if (n < node.length || (n === node.length && !node.parentElement.closest(".stamp"))) return [node, n];
    last = node;
  }
  return last && n === 0 ? [last, last.length] : [ed, 0];
}
function setSel([a, b]) {
  const r = document.createRange();
  r.setStart(...pointAt(a));
  r.setEnd(...pointAt(b));
  getSelection().removeAllRanges();
  getSelection().addRange(r);
}

// Trailing <br> keeps a final empty line visible; it isn't part of textContent.
function paint(text, sel) {
  const html = markdown(text) + "<br>";
  ed.classList.toggle("empty", !text);
  // Plain typing usually leaves the DOM already correct (ignoring reveal()'s class).
  if (ed.innerHTML.replace(/ md-on"/g, '"') === html) return;
  ed.innerHTML = html;
  // Markers first, then the caret: a caret placed in a still-hidden marker (just after a typed closing _)
  // would be moved by the browser to the nearest visible spot, before the marker.
  reveal(sel ?? undefined);
  if (sel) setSel(sel);
}

// Show hidden markers of formatting the caret/selection touches, like Obsidian's live preview.
// Hidden text still counts in textContent and caret offsets, so nothing else changes.
function reveal(sel = getSel()) {
  const w = document.createTreeWalker(ed, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let pos = 0;
  for (let n; (n = w.nextNode()); ) {
    if (n.nodeType === Node.TEXT_NODE) pos += n.length;
    else if (n.classList.contains("fmt"))
      n.classList.toggle("md-on", !!sel && pos <= sel[1] && pos + n.textContent.length >= sel[0]);
  }
}

// --- Undo history (re-rendering clears the browser's own) ---
const hist = [{ text: BODY, sel: [BODY.length, BODY.length] }];
let hi = 0, lastEdit = 0, groupStart = 0;
function record(text, sel) {
  if (text === hist[hi].text) return;
  hist.length = hi + 1;
  const now = Date.now();
  // Merge keystrokes into one undo step until a pause or ~2s of continuous typing.
  if (hi > 0 && now - lastEdit < 1000 && now - groupStart < 2000) hist[hi] = { text, sel };
  else { hist.push({ text, sel }); hi++; groupStart = now; }
  if (hist.length > 500) { hist.shift(); hi--; }
  lastEdit = now;
}
function step(d) {
  if (!hist[hi + d]) return;
  hi += d;
  lastEdit = 0;
  paint(hist[hi].text, hist[hi].sel);
  changed(hist[hi].text);
  keepCaretUp();
}
// Replace the whole text (a load from the server, or a merge) as its own undo step.
function replace(text) {
  const end = [text.length, text.length];
  paint(text, document.activeElement === ed ? end : null);
  lastEdit = 0;
  record(text, end);
  count(text);
}

// iPad smart punctuation turns a typed "---" into "—-"; put the rule back, so the text stays real Markdown.
function unsmartRule(text, sel) {
  const a = sel?.[0];
  if (!sel || a !== sel[1] || text.slice(a - 2, a) !== "—-") return null;
  if ((a > 2 && text[a - 3] !== "\n") || (a < text.length && text[a] !== "\n")) return null;
  return plain(text.slice(0, a)) ? [text.slice(0, a - 2) + "---" + text.slice(a), [a + 1, a + 1]] : null;
}
function edited() {
  const t = getText(), s = getSel();
  const [text, sel] = unsmartRule(t, s) ?? emptyStamp(t, s) ?? [t, s];
  paint(text, sel);
  record(text, sel);
  changed(text);
  keepCaretUp();
}
// After an edit, scroll so the caret stays at least a third of the (visual, so above an on-screen keyboard)
// viewport above its bottom edge; the browser alone would leave it on the last visible line.
// main's 40vh bottom padding is what makes room to scroll that far. `lifted` tells hintSoon() it scrolled.
let lifted = false;
function keepCaretUp() {
  const s = getSelection();
  if (!s.rangeCount || !ed.contains(s.focusNode)) return;
  const rect = caretLine(s.focusNode, s.focusOffset);
  if (!rect) return;
  const vv = visualViewport, h = vv?.height ?? innerHeight, limit = (vv?.offsetTop ?? 0) + h * 2 / 3;
  if (rect.bottom <= limit) return;
  scrollBy(0, rect.bottom - limit);
  lifted = true;
}
// The rect of the caret's line: that of the first visible character at or after the caret (or of the
// trailing <br>), or null if there's none. A collapsed range can't be trusted: Chromium gives it no rect in
// the "\n" text between paragraphs (an empty line), and WebKit puts it after a "\n" on the line before.
function caretLine(node, off) {
  let n = node;
  if (n.nodeType !== Node.TEXT_NODE) {
    n = n.childNodes[off];
    for (let p = node; !n && p !== ed; p = p.parentNode) n = p.nextSibling;
    if (!n) return null;
    off = 0;
  }
  const w = document.createTreeWalker(ed, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  const r = document.createRange();
  for (w.currentNode = n; n; n = w.nextNode(), off = 0) {
    if (n.nodeName === "BR") return n.getBoundingClientRect();
    if (n.nodeType !== Node.TEXT_NODE || off >= n.length) continue;
    r.setStart(n, off);
    r.setEnd(n, off + 1);
    const rect = r.getClientRects()[0];
    if (rect?.height) return rect;
  }
  return null;
}
function apply(text, caret) {
  const sel = Array.isArray(caret) ? caret : [caret, caret];
  paint(text, sel);
  record(text, sel);
  changed(text);
  keepCaretUp();
}
// Insert s at the selection, also replacing the `back` characters before it.
function insert(s, back = 0) {
  const t = getText(), [a, b] = getSel() ?? [t.length, t.length];
  apply(t.slice(0, a - back) + s + t.slice(b), a - back + s.length);
}

// --- Paragraph timestamps ---
// Typing the first character of a prose paragraph on today's entry puts the time before it, unless the
// last stamp above already says that minute. Lines that may turn into Markdown structure (lists, headings,
// quotes, tables, code, rules, indents, numbers) aren't stamped. The stamp is plain text in the entry
// (so it exports, merges and conflicts like the rest), the format the old Alt+T shortcut inserted.
const pad2 = n => String(n).padStart(2, "0");
function clock(d = new Date()) {
  const h = d.getHours();
  return `**${pad2(h % 12 || 12)}:${pad2(d.getMinutes())} ${h < 12 ? "am" : "pm"}.** `;
}
// By the device's clock: a page left open past midnight is no longer today's.
const isToday = () => DAY === today();
// The stamp of the line holding offset a, as [line start, stamp end]; null if none (or inside a code block).
function stampOf(t, a) {
  const ls = a ? t.lastIndexOf("\n", a - 1) + 1 : 0, m = t.slice(ls, ls + 16).match(STAMP);
  return m && plain(t.slice(0, ls)) ? [ls, ls + m[0].length] : null;
}
// The stamp to put before c, typed or pasted at the caret, or "".
function stampHere(c) {
  if (!isToday() || /[-*+#>|`~\d\s—–]/.test(c[0])) return "";
  const t = getText(), sel = getSel();
  if (!sel || sel[0] !== sel[1]) return "";
  const a = sel[0];
  if ((a && t[a - 1] !== "\n") || (t[a] ?? "\n") !== "\n" || !plain(t.slice(0, a))) return "";
  const s = clock(), prev = t.slice(0, a).match(STAMPS)?.pop();
  return prev === s ? "" : s;
}
// A paragraph emptied of its text loses its stamp too (it's restamped when you type there again).
function emptyStamp(text, sel) {
  const st = sel && sel[0] === sel[1] && stampOf(text, sel[0]);
  if (!st || sel[0] !== st[1] || (text[st[1]] ?? "\n") !== "\n") return null;
  return [text.slice(0, st[0]) + text.slice(st[1]), [st[0], st[0]]];
}
// Enter at the start of a stamped paragraph opens a line above it; the stamp stays with its text.
function breakBeforeStamp() {
  const t = getText(), sel = getSel(), st = sel && sel[0] === sel[1] && stampOf(t, sel[0]);
  if (!st || sel[0] !== st[1]) return false;
  apply(t.slice(0, st[0]) + "\n" + t.slice(st[0]), sel[0] + 1);
  return true;
}
// Deleting never leaves part of a stamp. Backspace at the start of a stamped paragraph removes the stamp
// with the line break before it (joining it to the paragraph above, as usual), and so does Delete at the end
// of the paragraph above. Any other deletion never cuts a stamp: one ending in a stamp takes all of it. A selection is always deleted here, since the browser might
// delete what its target range says instead. Returns true if it did the deletion itself.
function guardStamp(e) {
  const t = getText(), sel = getSel();
  if (!sel) return false;
  const back = /Backward$/.test(e.inputType);
  if (sel[0] === sel[1]) {
    const a = sel[0], st = back ? stampOf(t, a) : t[a] === "\n" && stampOf(t, a + 1);
    if (st && (!back || a === st[1])) {
      const from = st[0] && st[0] - 1;
      apply(t.slice(0, from) + t.slice(st[1]), from);
      return true;
    }
  }
  // A selection is deleted as selected (the browser's target range may skip the stamp's hidden start);
  // a caret's deletion (a word, to the line start) is the target range.
  const r = sel[0] === sel[1] && e.getTargetRanges?.()[0];
  if (sel[0] === sel[1] && !r) return false;
  const [a, b] = r ? [offsetOf(r.startContainer, r.startOffset), offsetOf(r.endContainer, r.endOffset)] : sel;
  const sa = stampOf(t, a), sb = stampOf(t, b);
  // A selection starting in a stamp (select-all skips its hidden start) takes the whole stamp; a caret's
  // deletion leaves it.
  const a2 = sa && a > sa[0] && a < sa[1] ? sa[r ? 1 : 0] : a, b2 = sb && b > sb[0] && b < sb[1] ? sb[1] : b;
  if (r && a2 === a && b2 === b) return false;
  if (b2 > a2) apply(t.slice(0, a2) + t.slice(b2), a2);
  return true;
}
// The caret never rests inside a stamp: it goes to the start of the paragraph's text, or, moving left out of
// it, to the end of the line above.
let leftward = false;
function keepOutOfStamp(sel) {
  if (!sel || sel[0] !== sel[1]) return;
  const st = stampOf(getText(), sel[0]);
  if (!st || sel[0] > st[1]) return;
  if (sel[0] === st[1] && !getSelection().anchorNode?.parentElement?.closest(".stamp")) return;
  const to = leftward && sel[0] < st[1] && st[0] ? st[0] - 1 : st[1];
  setSel([to, to]);
}


let composing = false;
const assist = typingAssist({ getText, getSel, insert, pointAt, composing: () => composing });
function hintSoon() {
  assist.hintSoon(lifted);
  lifted = false;
}

// Enter in a list continues it (a new checklist item starts unticked); Enter on an empty item ends the list. A
// rule (- - -) isn't a list. Shift+Enter is a plain newline. Same as GTD's notes.js.
function newline() {
  const t = getText(), [a, b] = getSel() ?? [t.length, t.length];
  const start = t.lastIndexOf("\n", a - 1) + 1, line = t.slice(start, a);
  const m = a === b && !RULE.test(line) && line.match(/^(\s*)(?:([-*+])|(\d+)([.)])) (\[[ xX]\](?: |$))?/);
  if (m && line.length === m[0].length && (t[a] ?? "\n") === "\n")  // nothing after the prefix: the list ends here
    return apply(t.slice(0, start) + t.slice(a), start);
  const next = !m ? "" : m[1] + (m[2] ?? `${+m[3] + 1}${m[4]}`) + " " + (m[5] ? "[ ] " : "");
  if (!assist.type("\n", next)) insert("\n" + next);
}
// ⌘B / ⌘I: wrap the selection in ** or _, or unwrap it. Same as GTD's notes.js.
function wrapWith(mark) {
  const t = getText(), [a, b] = getSel() ?? [t.length, t.length], n = mark.length, ch = mark[0];
  let left = 0, right = 0;
  while (t[a - left - 1] === ch) left++;
  while (t[b + right] === ch) right++;
  if (left === right && (left === n || left === 3))
    return apply(t.slice(0, a - n) + t.slice(a, b) + t.slice(b + n), [a - n, b - n]);
  apply(t.slice(0, a) + mark + t.slice(a, b) + mark + t.slice(b), [a + n, b + n]);
}

document.addEventListener("selectionchange", () => {
  const sel = getSel();
  keepOutOfStamp(sel);
  leftward = false;
  reveal(sel);
  assist.moved(sel);
});
ed.addEventListener("blur", assist.unhint);

ed.addEventListener("compositionstart", () => { composing = true; assist.unhint(); });
ed.addEventListener("compositionend", () => { composing = false; edited(); });
ed.addEventListener("input", e => {
  if (composing) return;
  edited();
  if (e.inputType === "insertText") hintSoon();
});
ed.addEventListener("beforeinput", e => {
  const t = e.inputType;
  let stamp;
  // A fix can be reverted only by the very next Backspace, and typing starts a new one.
  if (t !== "insertText" && t !== "deleteContentBackward") assist.forget();
  if (t === "historyUndo" || t === "historyRedo") { e.preventDefault(); step(t === "historyUndo" ? -1 : 1); }
  else if (t === "insertParagraph") { e.preventDefault(); if (!breakBeforeStamp()) newline(); assist.forget(); }
  else if (t === "insertLineBreak") { e.preventDefault(); if (!breakBeforeStamp() && !assist.type("\n")) insert("\n"); assist.forget(); }
  else if (t === "deleteContentBackward" && assist.revert()) e.preventDefault();
  else if (t.startsWith("delete")) { if (guardStamp(e)) e.preventDefault(); }
  else if (t === "insertText" && !composing && e.data && (stamp = stampHere(e.data))) {
    e.preventDefault();
    insert(stamp);
    if (!assist.type(e.data)) insert(e.data);
    hintSoon();
  }
  else if (t === "insertText" && assist.type(e.data)) { e.preventDefault(); hintSoon(); }
  else if (t === "insertFromPaste" || t === "insertFromDrop") {
    // Rich text comes in as Markdown (the editor holds only text); plain text as it is.
    e.preventDefault();
    const dt = e.dataTransfer, html = dt?.getData("text/html");
    const s = (html ? htmlToMarkdown(html) : null) ?? (dt?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
    // Pasted onto an empty line, the first paragraph is stamped like a typed one (unless it has a stamp).
    insert((s && !STAMP.test(s) ? stampHere(s) : "") + s);
  }
});
// Copying or cutting gives the Markdown itself, not the rendered HTML (which pasted back would double its marks).
function copy(e) {
  const sel = getSel();
  if (!sel || sel[0] === sel[1]) return;
  e.preventDefault();
  e.clipboardData.setData("text/plain", getText().slice(...sel));
  if (e.type === "cut") { const t = getText(); apply(t.slice(0, sel[0]) + t.slice(sel[1]), sel[0]); }
}
ed.addEventListener("copy", copy);
ed.addEventListener("cut", copy);
ed.addEventListener("dragstart", e => {
  const sel = getSel();
  if (sel) { e.dataTransfer.clearData(); e.dataTransfer.setData("text/plain", getText().slice(...sel)); }
});
ed.addEventListener("keydown", e => {
  const k = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && k === "z") { e.preventDefault(); step(e.shiftKey ? 1 : -1); }
  else if (e.ctrlKey && k === "y") { e.preventDefault(); step(1); }
  else if ((e.metaKey || e.ctrlKey) && (k === "b" || k === "i")) { e.preventDefault(); assist.unhint(); wrapWith(k === "b" ? "**" : "_"); }
  else if (e.key === "Tab" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) { if (assist.accept()) e.preventDefault(); }
  else if (e.key === "Escape") { if (!assist.unhint()) ed.blur(); }
  else leftward = e.key === "ArrowLeft";
});

// Links: ⌘/Ctrl-click to open (a plain tap on touch screens); a plain click just places the caret.
const touch = matchMedia("(pointer: coarse)");
ed.addEventListener("click", e => {
  const a = e.target.closest("a");
  if (!a || !(e.metaKey || e.ctrlKey || touch.matches)) return;
  e.preventDefault();
  if (a.origin === location.origin) location.href = a.href;
  else window.open(a.href, "_blank", "noopener");
});
const mod = e => document.body.classList.toggle("mod", e.metaKey || e.ctrlKey);
addEventListener("keydown", mod);
addEventListener("keyup", mod);
addEventListener("blur", () => document.body.classList.remove("mod"));

// --- Word count, autosave, conflicts ---
const status = document.getElementById("status");
const wordsEl = document.getElementById("words");
const saver = autosaver({
  url: "/api/entries/" + DAY, body: BODY, version: VERSION, delay: 5000,
  status, label: "Edited on another device",
  get: getText, set: replace,
  synced: text => {
    if (text.trim()) DAYS.add(DAY); else if (!document.querySelector(".ink-page > svg path")) DAYS.delete(DAY);
    renderCal();
  },
  merge: (theirs, base) => {
    const { conflict, result } = merge(base, getText(), theirs);
    replace(result);
    saver.changed();
    return !conflict;
  },
});

// Typed words, plus the handwritten ones counted in the drawing's transcription (INK_WORDS, from the
// nightly job; 0 until there is one), shown as "n + m words". ink.js drops it (dropInkWords) when the
// drawing is erased.
let inked = INK_WORDS;
function count(text) {
  const typed = text.replace(STAMPS, "").split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length;
  const total = typed + inked;
  wordsEl.textContent = !total ? "" : (inked ? `${typed} + ${inked}` : typed) + ` word${total === 1 ? "" : "s"}`;
  wordsEl.title = inked ? "typed + handwritten (as transcribed)" : "";
}
export function dropInkWords() {
  inked = 0;
  count(getText());
}
function changed(text) {
  count(text);
  saver.changed();
}

// Line-wise 3-way merge against the last text both sides shared: edits to different lines are
// combined; lines both changed get git-style markers.
function merge(base, mine, theirs) {
  const lines = s => s.split("\n");
  const { conflict, result } = diff3(lines(mine), lines(base), lines(theirs), { label: { a: "mine", b: "theirs" } });
  return { conflict, result: result.join("\n") };
}

ed.addEventListener("blur", saver.save);

// Spellcheck toggle (remembered per browser). Re-rendering makes the browser drop or redo its underlines.
const spellBtn = document.getElementById("spell-btn");
function setSpell(on) {
  ed.spellcheck = on;
  spellBtn.classList.toggle("off", !on);
  spellBtn.setAttribute("aria-pressed", on);
}
spellBtn.onclick = () => {
  const on = !ed.spellcheck;
  try { localStorage.spellcheck = on ? "on" : "off"; } catch (e) {}
  setSpell(on);
  const text = getText(), sel = getSel();
  ed.innerHTML = "";
  paint(text, sel);
  ed.focus();
};

inbox({ ed, getSel, setSel });

let spellOn = true;
try { spellOn = localStorage.spellcheck !== "off"; } catch (e) {}
setSpell(spellOn);
paint(BODY);
count(BODY);
ed.focus();
setSel([BODY.length, BODY.length]);
// Unsaved changes a previous visit left behind (see autosave.js), now the page shows the saved text.
saver.restore();
