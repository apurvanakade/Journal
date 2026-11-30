// Typing assists for the editor: sentence capitals, "i" → "I", names you capitalize, word completion (Tab).
// Touch keyboards (iOS and iPadOS, even with a hardware keyboard, and Android) already do all of this
// natively, so there it stays out of the way.
//   getText(), getSel(): the editor's text and selection (plain-text offsets); insert(s, back): insert s
//   at the selection, replacing the `back` characters before it; pointAt(offset): [node, offset] in the
//   DOM; composing(): whether an IME composition is under way.
import { PREFIX, STAMP, plain } from "./markdown.js";

export function typingAssist({ getText, getSel, insert, pointAt, composing }) {
  const on = !(/iPhone|iPad|iPod|Android/.test(navigator.userAgent) ||
    (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1));
  let vocab = [], proper = {};   // /api/words: lowercase words by frequency; lowercase → "Name"
  if (on) fetch("/api/words").then(r => r.json()).then(d => { vocab = d.words; proper = d.proper; }).catch(() => {});
  const declined = new Set();    // words whose fix you reverted; left alone for the rest of the visit
  let fix = null, noCapAt = -1;  // last fix (Backspace right after reverts it); where you deleted a capital

  function sentenceStart(before) {
    const line = before.slice(before.lastIndexOf("\n") + 1).replace(STAMP, "").replace(PREFIX, "");
    return /^["'“‘(*_]*$/.test(line) ||
      /(?<!\b(?:e\.g|i\.e|vs|cf|etc|[ap]\.m)|\.\.)[.!?]["'”’)\]*_]*\s+["'“‘(*_]*$/.test(line);
  }

  // Called for each typed character; returns true if it inserted c (then `after`) itself.
  function type(c, after = "") {
    fix = null;
    if (!on || composing() || !c) return false;
    const t = getText(), sel = getSel();
    if (!sel || sel[0] !== sel[1]) return false;
    const a = sel[0], before = t.slice(0, a);
    if (!plain(before)) return false;
    if (/^\p{Ll}$/u.test(c)) {
      if (a === noCapAt) { noCapAt = -1; return false; }  // you deleted the capital: keep it lowercase
      if (!sentenceStart(before) || /[\p{L}\p{N}]/u.test(t[a] || "")) return false;
      insert(c.toUpperCase());
      fix = { cap: true, at: a, caret: a + 1 };
      return true;
    }
    if (!/^[\s.,;:!?)\]"'”’]$/.test(c)) return false;
    const m = before.match(/(?:^|[\s(\["“‘*_~>])([\p{L}'’]+)$/u);
    const w = m?.[1];
    if (!w || w !== w.toLowerCase() || declined.has(w)) return false;
    let to = null;
    if (/^i(['’](m|ll|ve|d))?$/.test(w)) to = "I" + w.slice(1);
    else if (!/['’]/.test(c)) {
      const [, base, s] = w.match(/^(.*?)((?:['’]s)?)$/);
      if (proper[base]) to = proper[base] + s;
    }
    if (!to) return false;
    insert(to + c + after, w.length);
    fix = { at: a - w.length, from: w, to, caret: a + 1 };
    return true;
  }

  // Backspace straight after a fix: a capitalized word goes back to how you typed it (returns true);
  // a capitalized sentence start is deleted as usual, and retyping it lowercase sticks.
  function revert() {
    const last = fix, sel = getSel();
    fix = null;
    if (!last || !sel || sel[0] !== sel[1] || sel[0] !== last.caret) return false;
    if (last.cap) { noCapAt = last.at; return false; }
    declined.add(last.from);
    // The fixed word and the character typed after it, back as typed.
    insert(last.from + getText()[last.caret - 1], last.to.length + 1);
    return true;
  }

  // Completion: the most frequent known word starting with the 3+ letters before the caret,
  // shown faintly after it. Tab accepts; anything else ignores it.
  const ghost = document.createElement("span");
  ghost.className = "ghost";
  ghost.hidden = true;
  document.body.append(ghost);
  let hint = "", hintAt = -1;
  // Hides the hint; returns whether one was shown.
  function unhint() {
    const shown = !!hint;
    hint = ""; hintAt = -1; ghost.hidden = true;
    return shown;
  }
  function suggest() {
    unhint();
    const sel = getSel();
    if (!on || !vocab.length || composing() || !sel || sel[0] !== sel[1]) return;
    const t = getText(), a = sel[0], before = t.slice(0, a);
    if (/[\p{L}\p{N}]/u.test(t[a] || "") || !plain(before)) return;
    const p = before.match(/(?:^|[^\p{L}\p{N}'’])(\p{L}{3,})$/u)?.[1];
    if (!p) return;
    const lp = p.toLowerCase(), w = vocab.find(w => w.length >= p.length + 2 && w.startsWith(lp));
    if (!w) return;
    const [node, off] = pointAt(a), r = document.createRange();
    r.setStart(node, off);
    const rect = r.getClientRects()[0] ?? r.getBoundingClientRect();
    if (!rect.height) return;
    const cs = getComputedStyle(node.nodeType === Node.TEXT_NODE ? node.parentElement : node);
    Object.assign(ghost.style, {
      left: rect.left + "px", top: rect.top + "px", lineHeight: rect.height + "px",
      fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight, fontStyle: cs.fontStyle,
    });
    hint = (proper[w] ?? w).slice(p.length);
    hintAt = a;
    ghost.textContent = hint;
    ghost.hidden = false;
  }
  // After an edit; `scrolled` says the editor just scrolled, and that scroll's event, which comes later,
  // would hide a hint shown now: then it's shown after it.
  function hintSoon(scrolled) {
    if (scrolled) requestAnimationFrame(suggest);
    else suggest();
  }
  // Tab: insert the hint; returns whether there was one.
  function accept() {
    const s = hint;
    if (!unhint()) return false;
    insert(s);
    return true;
  }
  // The caret moved: a hint or fix elsewhere no longer applies.
  function moved(sel) {
    if (hint && sel?.[0] !== hintAt) unhint();
    if (fix && sel?.[0] !== fix.caret) fix = null;
  }
  addEventListener("scroll", unhint, true);
  addEventListener("resize", unhint);

  return { type, revert, forget: () => { fix = null; }, hintSoon, unhint, accept, moved };
}
