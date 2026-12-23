// Canvas files (.dxcanvas) as tabs in the main window, next to clips, screenshots and text files. Each canvas is one
// canvas.html page in its own frame (same origin, so it can use the app's commands). It saves itself as you work.
(() => {
  const root = document.getElementById("canvas-ed");
  const tabs = [];
  let S = null, seq = 0;
  const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
  const win = (t) => t.frame.contentWindow;

  function activate(t) {
    S = t;
    root.hidden = false;
    for (const x of tabs) x.host.hidden = x !== t;
    t.ready.then(() => { if (S !== t || root.hidden) return; win(t).cvShown?.(); win(t).focus(); });
    emit("canvas-change");
  }
  // Opens a canvas as a tab (or finds it again); { show: false } only adds the tab.
  async function open(path, { show = true } = {}) {
    const ex = tabs.find((t) => t.path === path);
    if (ex) { if (show) activate(ex); return ex; }
    const host = document.createElement("div");
    host.className = "cv-host";
    host.hidden = true;
    const frame = document.createElement("iframe");
    frame.src = "canvas.html";
    frame.setAttribute("allow", "autoplay; encrypted-media; picture-in-picture; fullscreen");
    host.appendChild(frame);
    root.appendChild(host);
    const t = { uid: "v" + ++seq, path, host, frame, dirty: false, ready: null };
    t.ready = new Promise((resolve) => {
      frame.addEventListener("load", async () => {
        try { await win(t).cvInit({ T: window.__TAURI__, path: t.path, onChange: ({ dirty }) => { if (t.dirty !== dirty) { t.dirty = dirty; emit("canvas-change"); } } }); } catch (e) { console.error(e); }
        resolve();
      }, { once: true });
    });
    tabs.push(t);
    emit("canvas-opened", t);
    if (show) activate(t);
    await t.ready;
    return t;
  }
  const hide = () => { root.hidden = true; };
  function renamed(old, np) {
    for (const t of tabs) if (t.path === old) { t.path = np; t.ready.then(() => win(t).cvRenamed?.(np)); }
  }
  function close(t, { save = true } = {}) {
    const wasActive = S === t && !root.hidden;
    if (save) try { win(t).cvFlush?.(); } catch {} // starts the write before the page goes away
    t.host.remove();
    tabs.splice(tabs.indexOf(t), 1);
    if (S === t) { S = null; root.hidden = true; }
    emit("canvas-closed", { tab: t, wasActive });
  }
  // Everything of this file is written (before it gets a new name, or a late save would bring the old one back).
  const flush = (path) => Promise.all(tabs.filter((t) => t.path === path).map((t) => win(t).cvFlush?.())).catch(() => {});
  // The file went to the Recycle Bin: its tab goes too, without saving it back.
  function deleted(path) { for (const t of tabs.filter((x) => x.path === path)) close(t, { save: false }); }
  // Files dropped on the window while a canvas is on screen go onto the canvas (position: physical pixels in the window).
  function drop(paths, pos) {
    if (!S || root.hidden) return false;
    const r = S.frame.getBoundingClientRect(), k = window.devicePixelRatio || 1;
    try { win(S).cvDropPaths(paths, pos.x / k - r.left, pos.y / k - r.top); } catch {}
    return true;
  }
  function hover(on) { if (S && !root.hidden) try { win(S).cvDropHover(on); } catch {} }
  window.canvasEd = { open, activate, hide, renamed, close, flush, deleted, drop, hover, hidden: () => root.hidden, get active() { return S; } };
})();
