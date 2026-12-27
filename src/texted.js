// Plain-text editor shared by the standalone viewer window (viewer.js) and the main app's text tabs (text-tabs.js).
// A small Notepad-style editor: opens ready to type in, keeps the file's encoding and line endings, keeps unsaved
// edits as a draft so closing never asks "Save changes?", and offers find, word wrap, line numbers and zoom.
// Each editor builds its own DOM inside `root`, so several of them can live side by side (one per tab).
(() => {
const TEMPLATE = `
  <div class="te-bar">
    <span class="te-name" id="tname"></span><span class="te-meta num" id="tmeta"></span>
    <button class="te-ib" id="tfind" title="Find (Ctrl+F)"></button>
    <button class="te-ib" id="twrap" title="Word wrap (Alt+Z)"></button>
    <button class="te-ib" id="tnums" title="Line numbers"></button>
    <button class="te-ib" id="tcopy" title="Copy all"></button>
    <span class="te-sep"></span>
    <button class="te-ib te-save" id="tsave" title="Save (Ctrl+S)"></button>
  </div>
  <div class="te-find" id="tfindbar" hidden>
    <input id="tq" placeholder="Find" spellcheck="false" autocomplete="off" />
    <span class="te-meta num" id="tcnt"></span>
    <button class="te-ib" id="tprev" title="Previous (Shift+Enter)"></button>
    <button class="te-ib" id="tnext" title="Next (Enter)"></button>
    <button class="te-ib" id="tcase" title="Match case">Aa</button>
    <button class="te-ib" id="tfclose" title="Close (Esc)"></button>
  </div>
  <div class="te-restore" id="trestore" hidden><span>Restored your unsaved changes from last time.</span><button id="tdiscard">Discard</button><button id="tkeep" class="k">Keep</button></div>
  <div class="te-body" id="tbody">
    <div class="te-scroll" id="tscroll">
      <div class="te-gut num" id="tgut"></div>
      <div class="te-code" id="tcode"><div class="te-mirror" id="tmirror"></div><textarea class="te-ed" id="ted" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea></div>
    </div>
    <div class="te-msg" id="tmsg" hidden><div id="tmsg-t"></div><div class="row"><button id="tm-ext">Open in default app</button></div></div>
  </div>
  <div class="te-status"><span class="num" id="tpos">Ln 1, Col 1</span><span class="num" id="tchars"></span><span class="grow"></span><button id="tzoom" class="num" title="Zoom (Ctrl+wheel, Ctrl+0 resets)">100%</button><span class="num" id="tenc"></span><span class="num" id="teol"></span></div>`;
const ICON = {
  find: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/>',
  wrap: '<path d="M3 5h18M3 19h6M3 12h14a3 3 0 0 1 0 6h-4"/><path d="M15 15.5l-2.5 2.5L15 20.5"/>',
  nums: '<path d="M11 6h10M11 12h10M11 18h10M4 5l2-1v5M3.5 14.5c.4-1.2 2.6-1.3 2.6.2 0 1.2-2.4 1.8-2.6 3.3h2.9"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  save: '<path d="M5 3h11l4 4v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M8 3v5h8V3M8 21v-7h8v7"/>',
  up: '<path d="M5 15l7-7 7 7"/>', down: '<path d="M5 9l7 7 7-7"/>', close: '<path d="M6 6l12 12M18 6L6 18"/>',
};
const ico = (n, s = 16) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON[n]}</svg>`;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fileName = (p) => p.split(/[\\/]/).pop();

/** onChange({ dirty, path }) fires when the unsaved-changes state or the file changes. */
window.createTextEditor = function createTextEditor({ root, invoke, onChange = () => {}, onRename = null }) {
  root.classList.add("te");
  root.innerHTML = TEMPLATE;
  const $ = (id) => root.querySelector("#" + id);
  const put = (id, n, s) => ($(id).innerHTML = ico(n, s));
  let flashT = 0, lastDirty = false;
  function flash(t) { $("tmeta").textContent = t; clearTimeout(flashT); flashT = setTimeout(() => { flashT = 0; schedule(); }, 1600); }

  const ed = $("ted"), mirror = $("tmirror"), body = $("tbody"), gut = $("tgut"), q = $("tq");
  const MAX_FS = 32, MIN_FS = 8, BASE_FS = 13;
  const draftKey = (p) => "textDraft:" + p.toLowerCase();
  let path = "", saved = "", encoding = "utf-8", eol = "lf", size = 0;
  let matches = [], cur = 0, matchCase = false, fs = clamp(+localStorage.getItem("textFs") || BASE_FS, MIN_FS, MAX_FS);
  let wrap = localStorage.getItem("textWrap") !== "0", nums = localStorage.getItem("textNums") !== "0";
  let raf = 0, draftT = 0, loaded = false, scrollToCaret = false;
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const dirty = () => loaded && ed.value !== saved;

  function findOn() { return !$("tfindbar").hidden && q.value !== ""; }
  function computeMatches() {
    matches = [];
    const term = q.value.replace(/\n/g, "");
    if (!findOn() || !term) return;
    const hay = matchCase ? ed.value : ed.value.toLowerCase(), nd = matchCase ? term : term.toLowerCase();
    let k = 0;
    while ((k = hay.indexOf(nd, k)) >= 0 && matches.length < 5000) { matches.push(k); k += nd.length || 1; }
    if (cur >= matches.length) cur = 0;
  }
  // Rebuild the mirror (what you see: highlights, caret marker) and the gutter from the textarea's content.
  function render() {
    raf = 0;
    const value = ed.value, lines = value.split("\n");
    const term = q.value.replace(/\n/g, ""), tl = term.length;
    computeMatches();
    const caret = ed.selectionStart;
    let off = 0, mi = 0, html = "";
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i], end = off + l.length;
      let out = "", pos = 0;
      const marks = [];
      while (mi < matches.length && matches[mi] <= end) { if (matches[mi] >= off) marks.push(mi); mi++; }
      const cut = (a, b) => esc(l.slice(a, b));
      const events = marks.map((m) => [matches[m] - off, m]);
      if (document.activeElement === ed && caret >= off && caret <= end) events.push([caret - off, -1]);
      events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      for (const [at, m] of events) {
        if (m === -1) { out += cut(pos, at) + '<i class="cm"></i>'; pos = Math.max(pos, at); }
        else if (at >= pos) { out += cut(pos, at) + `<mark${m === cur ? ' class="cur"' : ""}>` + cut(at, at + tl) + "</mark>"; pos = at + tl; }
      }
      html += `<span class="ln">${out + cut(pos)}</span>`;
      off = end + 1;
    }
    mirror.innerHTML = html;
    layoutGutter(lines.length);
    $("tchars").textContent = value.length.toLocaleString("en-US") + " characters";
    $("tcnt").textContent = findOn() ? (matches.length ? `${cur + 1} of ${matches.length}` : "No results") : "";
    status();
    if (scrollToCaret) { scrollToCaret = false; keepCaretVisible(); }
    const d = dirty();
    if (!flashT) $("tmeta").textContent = d ? "Unsaved changes" : fmtSize(size);
    if (d !== lastDirty) { lastDirty = d; onChange({ dirty: d, path }); }
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(render); };
  const fmtSize = (n) => (n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB") + " · saved";
  function layoutGutter(n) {
    if (!nums) return;
    if (!wrap) { gut.textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n"); return; }
    // wrapped lines are taller, so each number gets its line's height
    const spans = mirror.children;
    let g = "";
    for (let i = 0; i < n; i++) g += `<div style="height:${spans[i].offsetHeight}px">${i + 1}</div>`;
    gut.innerHTML = g;
  }
  function keepCaretVisible() {
    const cm = mirror.querySelector("i.cm");
    if (!cm) return;
    const r = cm.getBoundingClientRect(), b = body.getBoundingClientRect(), g = nums ? gut.offsetWidth : 0, m = 24;
    if (r.bottom > b.bottom - m) body.scrollTop += r.bottom - b.bottom + m;
    else if (r.top < b.top + m) body.scrollTop -= b.top + m - r.top;
    if (r.right > b.right - m) body.scrollLeft += r.right - b.right + m;
    else if (r.left < b.left + g + m) body.scrollLeft -= b.left + g + m - r.left;
  }
  function status() {
    const before = ed.value.slice(0, ed.selectionStart).split("\n");
    $("tpos").textContent = `Ln ${before.length}, Col ${before[before.length - 1].length + 1}`;
  }

  // ---- draft: unsaved edits survive closing the window
  function flushDraft() {
    clearTimeout(draftT);
    if (!loaded) return;
    try {
      if (ed.value !== saved) localStorage.setItem(draftKey(path), JSON.stringify({ text: ed.value }));
      else localStorage.removeItem(draftKey(path));
    } catch {}
  }
  const queueDraft = () => { clearTimeout(draftT); draftT = setTimeout(flushDraft, 300); };

  let opening = 0; // two files opened right after each other: only the last one counts
  async function open(p) {
    const my = ++opening;
    if (loaded && p !== path) flushDraft();
    loaded = false;
    path = p;
    $("tmsg").hidden = true;
    $("trestore").hidden = true;
    $("tname").textContent = fileName(p);
    onChange({ dirty: false, path });
    let f;
    try { f = await invoke("read_text", { path: p }); }
    catch (e) {
      if (my !== opening) return;
      ed.value = ""; ed.disabled = true; mirror.textContent = ""; gut.textContent = "";
      $("tmsg-t").textContent = String(e);
      $("tmsg").hidden = false;
      return;
    }
    if (my !== opening) return;
    ed.disabled = false;
    saved = f.text; encoding = f.encoding; eol = f.eol; size = f.size;
    let draft = null;
    try { draft = JSON.parse(localStorage.getItem(draftKey(p)) || "null"); } catch {}
    ed.value = draft && typeof draft.text === "string" && draft.text !== saved ? draft.text : saved;
    $("trestore").hidden = ed.value === saved;
    $("tenc").textContent = { "utf-8": "UTF-8", "utf-8-bom": "UTF-8 with BOM", "utf-16le": "UTF-16 LE", "utf-16be": "UTF-16 BE", "windows-1252": "ANSI" }[encoding] || encoding;
    $("teol").textContent = eol === "crlf" ? "Windows (CRLF)" : "Unix (LF)";
    loaded = true;
    ed.setSelectionRange(0, 0);
    body.scrollTop = body.scrollLeft = 0;
    applyView();
    render();
    ed.focus();
  }

  async function save() {
    if (!loaded) return;
    const p = path, text = ed.value; // typing can go on while it is written
    try {
      const r = await invoke("write_text", { path: p, text, encoding, eol });
      if (p !== path || !loaded) { // another file was opened meanwhile: its state isn't ours to touch
        try { if (JSON.parse(localStorage.getItem(draftKey(p)) || "null")?.text === text) localStorage.removeItem(draftKey(p)); } catch {}
        return;
      }
      saved = text; encoding = r.encoding; size = r.size;
      $("tenc").textContent = { "utf-8": "UTF-8", "utf-8-bom": "UTF-8 with BOM", "utf-16le": "UTF-16 LE", "utf-16be": "UTF-16 BE", "windows-1252": "ANSI" }[encoding] || encoding;
      flushDraft(); // clears the draft, or keeps what was typed meanwhile
      $("trestore").hidden = true;
      render();
      flash("Saved");
    } catch (e) { flash(String(e)); }
  }

  // ---- view options
  function applyView() {
    body.classList.toggle("nowrap", !wrap);
    body.style.setProperty("--fs", fs + "px");
    ed.setAttribute("wrap", wrap ? "soft" : "off");
    gut.classList.toggle("off", !nums);
    $("twrap").classList.toggle("on", wrap);
    $("tnums").classList.toggle("on", nums);
    $("tfind").classList.toggle("on", !$("tfindbar").hidden);
    $("tzoom").textContent = Math.round((fs / BASE_FS) * 100) + "%";
  }
  function setWrap(v) { wrap = v; localStorage.setItem("textWrap", v ? "1" : "0"); applyView(); render(); }
  function setNums(v) { nums = v; localStorage.setItem("textNums", v ? "1" : "0"); applyView(); render(); }
  function zoom(d) { fs = d === 0 ? BASE_FS : clamp(fs + d, MIN_FS, MAX_FS); localStorage.setItem("textFs", String(fs)); applyView(); render(); }

  // ---- find
  function openFind() {
    const s = ed.value.slice(ed.selectionStart, ed.selectionEnd);
    if (s && !s.includes("\n")) q.value = s;
    $("tfindbar").hidden = false;
    applyView();
    q.focus(); q.select();
    cur = 0; render();
  }
  function closeFind() {
    $("tfindbar").hidden = true;
    applyView();
    if (matches[cur] != null) ed.setSelectionRange(matches[cur], matches[cur] + q.value.length);
    ed.focus();
    render();
  }
  function go(d) {
    if (!matches.length) return;
    cur = (cur + d + matches.length) % matches.length;
    render();
    const m = mirror.querySelector("mark.cur");
    if (m) m.scrollIntoView({ block: "center", inline: "nearest" });
  }

  // ---- wiring
  const ICONS = { tfind: ["find", 16], twrap: ["wrap", 16], tnums: ["nums", 16], tcopy: ["copy", 16], tprev: ["up", 14], tnext: ["down", 14], tfclose: ["close", 13] };
  for (const [id, [n, s]] of Object.entries(ICONS)) put(id, n, s);
  $("tsave").innerHTML = ico("save", 15) + "<span>Save</span>";
  ed.addEventListener("input", () => { scrollToCaret = true; schedule(); queueDraft(); });
  for (const ev of ["keyup", "mouseup", "focus"]) ed.addEventListener(ev, () => { scrollToCaret = ev === "keyup"; schedule(); });
  ed.addEventListener("blur", () => schedule());
  ed.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "Enter") { // auto-indent: the new line starts with the same whitespace as this one
      e.preventDefault();
      const v = ed.value, p = ed.selectionStart, ls = v.lastIndexOf("\n", p - 1) + 1;
      const ind = v.slice(ls, p).match(/^[ \t]*/)[0];
      document.execCommand("insertText", false, "\n" + ind);
    } else if (e.key === "Tab") { // indent / outdent the selected lines, or insert four spaces
      e.preventDefault();
      const a = ed.selectionStart, b = ed.selectionEnd, v = ed.value;
      if (e.shiftKey || (a !== b && v.slice(a, b).includes("\n"))) {
        const ls = v.lastIndexOf("\n", a - 1) + 1;
        const out = v.slice(ls, b).split("\n").map((l) => (e.shiftKey ? l.replace(/^( {1,4}|\t)/, "") : "    " + l)).join("\n");
        ed.setSelectionRange(ls, b);
        document.execCommand("insertText", false, out);
        ed.setSelectionRange(ls, ls + out.length);
      } else document.execCommand("insertText", false, "    ");
    }
  });
  body.addEventListener("wheel", (e) => { if (e.ctrlKey) { e.preventDefault(); zoom(e.deltaY < 0 ? 1 : -1); } }, { passive: false });
  body.addEventListener("mousedown", (e) => { if (e.target === body || e.target === gut) { e.preventDefault(); ed.focus(); } });
  window.addEventListener("resize", schedule);
  $("tfind").onclick = () => ($("tfindbar").hidden ? openFind() : closeFind());
  $("twrap").onclick = () => setWrap(!wrap);
  $("tnums").onclick = () => setNums(!nums);
  $("tcopy").onclick = () => { navigator.clipboard?.writeText(ed.value).then(() => flash("Copied")).catch(() => {}); };
  $("tsave").onclick = save;
  $("tzoom").onclick = () => zoom(0);
  $("tprev").onclick = () => go(-1);
  $("tnext").onclick = () => go(1);
  $("tfclose").onclick = closeFind;
  $("tcase").onclick = () => { matchCase = !matchCase; $("tcase").classList.toggle("on", matchCase); cur = 0; render(); };
  q.addEventListener("input", () => { cur = 0; render(); const m = mirror.querySelector("mark.cur"); if (m) m.scrollIntoView({ block: "center", inline: "nearest" }); });
  q.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape") { e.preventDefault(); closeFind(); }
  });
  $("tdiscard").onclick = () => { ed.value = saved; $("trestore").hidden = true; try { localStorage.removeItem(draftKey(path)); } catch {} render(); ed.focus(); };
  $("tkeep").onclick = () => { $("trestore").hidden = true; ed.focus(); };
  $("tm-ext").onclick = () => invoke("open_path", { path });
  const onVis = () => { if (document.hidden) flushDraft(); };
  window.addEventListener("beforeunload", flushDraft);
  document.addEventListener("visibilitychange", onVis);

  function key(e) {
    const k = e.key, ctrl = e.ctrlKey || e.metaKey;
    if (k === "F2" && onRename && !e.target.closest?.("input")) { e.preventDefault(); $("tname").click(); }
    else if (ctrl && (k === "f" || k === "F")) { e.preventDefault(); openFind(); }
    else if (ctrl && (k === "s" || k === "S")) { e.preventDefault(); save(); }
    else if (ctrl && k === "0") { e.preventDefault(); zoom(0); }
    else if (ctrl && (k === "=" || k === "+")) { e.preventDefault(); zoom(1); }
    else if (ctrl && k === "-") { e.preventDefault(); zoom(-1); }
    else if (e.altKey && (k === "z" || k === "Z")) { e.preventDefault(); setWrap(!wrap); }
    else if (k === "F3") { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
  }
  // Click the file name (or F2) to rename the file. `onRename(name)` does it and tells everyone; the new name arrives via renamed().
  if (onRename && window.nameField) window.nameField($("tname"), {
    stem: () => fileName(path).replace(/\.[^.]+$/, ""),
    commit: (name) => onRename(name, path),
    fail: (e) => flash(e),
  });
  function stop() { flushDraft(); }
  function renamed(np) { // the file has a new name: go on under it, the draft too
    if (loaded) try { localStorage.removeItem(draftKey(path)); } catch {}
    path = np;
    $("tname").textContent = fileName(np);
    flushDraft();
  }
  const destroy = () => { flushDraft(); window.removeEventListener("beforeunload", flushDraft); window.removeEventListener("resize", schedule); document.removeEventListener("visibilitychange", onVis); };
  return { open, key, stop, renamed, flushDraft, save, destroy, refresh: () => { render(); }, focus: () => ed.focus(), dirty, path: () => path };

};
})();
