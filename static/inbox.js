// GTD inbox capture: ⌘/ (Mac) / Ctrl+/ (Linux, Windows) or the + button.
// The box starts with the selected text, as displayed (hidden Markdown markers left out), on one line.
// It reports in its own status span, never the autosave's (which may be holding a conflict's buttons).
//   ed: the editor, refocused afterwards with getSel()'s selection put back by setSel().
export function inbox({ ed, getSel, setSel }) {
  const dlg = document.getElementById("inbox");
  const inp = dlg.querySelector("input");
  const status = document.getElementById("inbox-status");
  let sel = null, clear = null;
  const say = (text, fade) => {
    clearTimeout(clear);
    status.textContent = text;
    if (fade) clear = setTimeout(() => { status.textContent = ""; }, 3000);
  };
  function open() {
    if (dlg.open) return;
    sel = getSel();
    inp.value = getSelection().toString().replace(/\s+/g, " ").trim();
    dlg.showModal();
  }
  const btn = document.getElementById("inbox-btn");
  btn.title += /Mac|iPhone|iPad/.test(navigator.platform) ? " (⌘/)" : " (Ctrl+/)";
  btn.onclick = open;
  document.addEventListener("keydown", e => {
    if ((e.metaKey || e.ctrlKey) && e.key === "/") { e.preventDefault(); open(); }
  });
  dlg.querySelector("form").addEventListener("submit", () => {
    const title = inp.value.trim();
    if (!title) return;
    say("Adding to inbox…");
    fetch("/api/inbox", { method: "POST", body: title, headers: { "X-Requested-With": "fetch" } })
      .then(r => { if (!r.ok) throw new Error(r.status); say("Added to inbox", true); })
      .catch(() => { say("Inbox add failed"); inp.value = title; dlg.showModal(); });
  });
  dlg.addEventListener("close", () => { ed.focus(); if (sel) setSel(sel); });
}
