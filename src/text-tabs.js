// Text files as tabs in the main window (next to clips and screenshots). Each tab is one texted.js editor;
// unsaved edits are kept as drafts (see texted.js), so closing a tab never has to ask.
(() => {
  const { invoke } = window.__TAURI__.core;
  const root = document.getElementById("text-ed");
  const tabs = [];
  let S = null, seq = 0;
  const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));

  function activate(t) {
    S = t;
    root.hidden = false;
    for (const x of tabs) x.host.hidden = x !== t;
    t.ed.refresh(); // measured while hidden before, so lay it out again now
    t.ed.focus();
    emit("text-change");
  }
  // Opens a text file as a tab (or finds it again); { show: false } only adds the tab.
  async function open(path, { show = true } = {}) {
    const ex = tabs.find((t) => t.path === path);
    if (ex) { if (show) activate(ex); return ex; }
    const host = document.createElement("div");
    host.className = "te-host";
    host.hidden = true;
    root.appendChild(host);
    const t = { uid: "t" + ++seq, path, host, dirty: false, ed: null };
    t.ed = window.createTextEditor({
      root: host,
      invoke,
      onRename: (name) => window.renamePath(t.path, name),
      onChange: ({ dirty }) => { if (t.dirty !== dirty) { t.dirty = dirty; emit("text-change"); } },
    });
    tabs.push(t);
    emit("text-opened", t);
    await t.ed.open(path);
    if (show) activate(t);
    return t;
  }
  const hide = () => { root.hidden = true; };
  function renamed(old, np) {
    for (const t of tabs) if (t.path === old) { t.path = np; t.ed.renamed(np); }
  }
  function close(t) {
    const wasActive = S === t && !root.hidden;
    t.ed.destroy();
    t.host.remove();
    tabs.splice(tabs.indexOf(t), 1);
    if (S === t) { S = null; root.hidden = true; }
    emit("text-closed", { tab: t, wasActive });
  }
  // Editor shortcuts (find, save, zoom, wrap) while a text tab is on screen. Nothing is stopped here: the editor's own
  // fields still get their keys, and main.js leaves everything else alone while a text tab is open.
  document.addEventListener("keydown", (e) => { if (S && !root.hidden) S.ed.key(e); }, true);
  window.textEd = { open, activate, hide, renamed, close, hidden: () => root.hidden, get active() { return S; } };
})();
