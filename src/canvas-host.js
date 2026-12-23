// Puts one canvas file on screen: canvas.html in a frame, wired to the app. Used by the tabs in the main window
// (canvas-tabs.js) and by the standalone canvas window (viewer.js).
(() => {
  const T = window.__TAURI__;
  const hosts = new Set();
  const me = Math.random().toString(36).slice(2); // tells this window's own messages from the other windows'
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();

  window.createCanvasHost = ({ root, path, onChange, onRename }) => {
    const frame = document.createElement("iframe");
    frame.src = "canvas.html";
    frame.setAttribute("allow", "autoplay; encrypted-media; picture-in-picture; fullscreen");
    root.appendChild(frame);
    const page = () => frame.contentWindow;
    const h = { frame, path, ready: null };
    h.ready = new Promise((resolve) => {
      frame.addEventListener("load", async () => {
        try {
          window.bridgeFrame(frame);
          await page().cvInit({ T, path: h.path, onChange, onRename, onSaved: () => T.event.emit("canvas-saved", { path: h.path, by: me }) });
        } catch (e) { console.error(e); }
        resolve();
      }, { once: true });
    });
    h.show = () => h.ready.then(() => { if (frame.isConnected) { page().cvShown?.(); page().focus(); } });
    // Out of sight: videos stop, and the keyboard goes back to the app (a hidden frame would keep it).
    h.hidden = () => {
      try { page().cvHidden?.(); } catch {}
      if (document.activeElement === frame) { frame.blur(); window.focus(); }
    };
    h.flush = async () => { try { return await page().cvFlush?.(); } catch {} };
    h.renamed = (np) => { h.path = np; h.ready.then(() => page()?.cvRenamed?.(np)); };
    // Files dropped on the window (position: physical pixels in the window) go onto the canvas.
    h.drop = (paths, pos) => {
      const r = frame.getBoundingClientRect(), k = window.devicePixelRatio || 1;
      try { page().cvDropPaths(paths, pos.x / k - r.left, pos.y / k - r.top); } catch {}
    };
    h.hover = (on) => { try { page().cvDropHover(on); } catch {} };
    h.destroy = () => { hosts.delete(h); h.hidden(); frame.remove(); };
    hosts.add(h);
    return h;
  };
  const each = (path, fn) => { for (const h of hosts) if (same(h.path, path)) h.ready.then(() => fn(h.frame.contentWindow)); };
  // The same canvas can be open as a tab and in its own window: whatever one saves shows up in the other.
  T.event.listen("canvas-saved", ({ payload: p }) => { if (p.by !== me) each(p.path, (w) => w?.cvReload?.()); });
  // A video that was watched in the fullscreen player goes on from there on the canvas.
  T.event.listen("canvas-video", ({ payload: p }) => { for (const h of hosts) try { h.frame.contentWindow.cvVideoAt?.(p.path, p.t); } catch {} });
})();
