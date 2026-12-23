// Canvas files (.dxcanvas) as tabs in the main window, next to clips, screenshots and text files. Each canvas is one
// canvas.html page in its own frame (see canvas-host.js). It saves itself as you work.
(() => {
  const root = document.getElementById("canvas-ed");
  const tabs = [];
  let S = null, seq = 0;
  const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));

  function activate(t) {
    if (S && S !== t) S.view.hidden();
    S = t;
    root.hidden = false;
    for (const x of tabs) x.host.hidden = x !== t;
    t.view.ready.then(() => { if (S === t && !root.hidden) t.view.show(); });
    emit("canvas-change");
  }
  // Opens a canvas as a tab (or finds it again); { show: false } only adds the tab.
  async function open(path, { show = true } = {}) {
    const ex = tabs.find((t) => t.path === path);
    if (ex) { if (show) activate(ex); return ex; }
    const host = document.createElement("div");
    host.className = "cv-host";
    host.hidden = true;
    root.appendChild(host);
    const t = { uid: "v" + ++seq, path, host, dirty: false, view: null };
    t.view = window.createCanvasHost({
      root: host,
      path,
      onChange: ({ dirty }) => { if (t.dirty !== dirty) { t.dirty = dirty; emit("canvas-change"); } },
      onRename: (name) => window.renamePath(t.path, name),
    });
    tabs.push(t);
    emit("canvas-opened", t);
    if (show) activate(t);
    await t.view.ready;
    return t;
  }
  const hide = () => { if (!root.hidden) S?.view.hidden(); root.hidden = true; };
  function renamed(old, np) {
    for (const t of tabs) if (t.path === old) { t.path = np; t.view.renamed(np); }
  }
  function close(t, { save = true } = {}) {
    const wasActive = S === t && !root.hidden;
    if (save) t.view.flush(); // starts the write before the page goes away
    t.view.destroy();
    t.host.remove();
    tabs.splice(tabs.indexOf(t), 1);
    if (S === t) { S = null; root.hidden = true; }
    emit("canvas-closed", { tab: t, wasActive });
  }
  // Everything of this file is written (before it gets a new name, or a late save would bring the old one back).
  const flush = (path) => Promise.all(tabs.filter((t) => t.path === path).map((t) => t.view.flush()));
  // The file went to the Recycle Bin: its tab goes too, without saving it back.
  function deleted(path) { for (const t of tabs.filter((x) => x.path === path)) close(t, { save: false }); }
  const drop = (paths, pos) => { if (S && !root.hidden) S.view.drop(paths, pos); };
  const hover = (on) => { if (S && !root.hidden) S.view.hover(on); };
  window.canvasEd = { open, activate, hide, renamed, close, flush, deleted, drop, hover, hidden: () => root.hidden, get active() { return S; } };
})();
