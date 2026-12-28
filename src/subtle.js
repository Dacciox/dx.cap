// "Subtle" look: a slow animated plaid background behind the library and editor, plus a scrollbar with a little life.
// The look is a UI-only preference kept in localStorage ("look": "plain" | "subtle"); Subtle is the default until Plain is chosen. Plain is the classic flat look and costs nothing:
// no canvas is created. Everything visual lives in styles.css under html[data-look="subtle"].
(() => {
  const root = document.documentElement;
  const W = 256, H = 144, FPS = 20;
  // slate palette, cycled very slowly
  const P = [[70, 84, 110], [120, 136, 170], [60, 70, 95], [110, 124, 155], [75, 88, 115], [70, 84, 110]];
  let cv = null, g = null, img = null;
  const pal = (x) => { x = (((x % 1) + 1) % 1) * 5; const i = Math.floor(x), f = x - i, a = P[i], b = P[i + 1];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f]; };

  // The animation and its grain only show behind the library panel and the instant replay bar: the canvas is clipped to their outlines.
  let clipKey = "";
  function clipToPanels() {
    const parts = [];
    for (const [id, r] of [["library", 10], ["rec", 8], ["replay", 8]]) {
      const el = document.getElementById(id);
      if (!el) continue;
      const b = el.getBoundingClientRect();
      if (b.width < 2 || b.height < 2 || getComputedStyle(el).visibility === "hidden") continue;
      const x = b.left, y = b.top, w = b.width, h = b.height;
      parts.push(`M${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h - r}Q${x + w} ${y + h} ${x + w - r} ${y + h}H${x + r}Q${x} ${y + h} ${x} ${y + h - r}V${y + r}Q${x} ${y} ${x + r} ${y}Z`);
    }
    const key = parts.join("");
    if (key === clipKey) return;
    clipKey = key;
    const v = key ? `path("${key}")` : "inset(100%)"; // nothing to show: clip everything
    cv.style.clipPath = v;
    const gn = document.getElementById("bgn");
    if (gn) gn.style.clipPath = v;
  }
  // Colour by phase: palette (repeats every 1) times the bands (every 2/3), so a table over 2 holds everything.
  const LUT = new Uint8Array(4096 * 3);
  for (let i = 0; i < 4096; i++) { const k = i / 2048, band = 0.7 + 0.3 * Math.sin(k * 6.283185 * 1.5), c = pal(k); for (let j = 0; j < 3; j++) LUT[i * 3 + j] = Math.round(c[j] * band); }
  const SX = Float32Array.from({ length: W }, (_, x) => Math.sin(x * 0.022)), CX = Float32Array.from({ length: W }, (_, x) => Math.cos(x * 0.022));
  const SB = new Float32Array(W), CB = new Float32Array(W);
  function draw(ms) {
    const t = (ms / 1000) * 0.15;
    const d = img.data;
    // a = sin(x * .022 + A(y)), b = sin(B(x) + y * .03): split with the addition theorem, so there is no sine per pixel
    for (let x = 0; x < W; x++) { const v = Math.sin(x * 0.02 + t * 0.3) * 1.3 - t * 0.4; SB[x] = Math.sin(v); CB[x] = Math.cos(v); }
    for (let y = 0, i = 0; y < H; y++) {
      const A = t * 0.5 + Math.sin(y * 0.025 + t * 0.4) * 1.3, sa = Math.sin(A), ca = Math.cos(A), sy = Math.sin(y * 0.03), cy = Math.cos(y * 0.03);
      for (let x = 0; x < W; x++, i += 4) {
        const k = (SX[x] * ca + CX[x] * sa) * (SB[x] * cy + CB[x] * sy) * 0.2 + (x + y) * 0.003 + t * 0.02;
        const c = (Math.round(k * 2048) & 4095) * 3;
        d[i] = LUT[c]; d[i + 1] = LUT[c + 1]; d[i + 2] = LUT[c + 2]; d[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
  }

  // ---------- one slow clock for everything that moves all the time
  // An endless CSS animation makes the whole window redraw at the monitor's full rate (144 times a second on a gaming screen),
  // however small it is. So the endless ones are paused in styles.css and moved from here, FPS times a second, in both looks.
  // They stand still while another window is in front: nothing is redrawn then.
  const DRIVEN = ["lookSpin", "lookSheen", "livepulse", "rec"];
  let timer = 0, raf = 0, clock = 0, last = 0;
  function step(now) {
    raf = 0;
    const active = document.hasFocus();
    if (cv && root.dataset.look === "subtle") clipToPanels(); // panels can change without focus, too
    if (active) {
      clock += Math.min(200, now - last); // no jump after a break
      if (cv && root.dataset.look === "subtle") draw(clock);
      for (const a of document.getAnimations()) if (DRIVEN.includes(a.animationName)) a.currentTime = clock;
    }
    last = now;
    timer = setTimeout(next, active ? 1000 / FPS - 4 : 500);
  }
  function next() { clearTimeout(timer); timer = 0; if (!raf && !document.hidden) raf = requestAnimationFrame(step); }
  window.addEventListener("focus", next);
  window.addEventListener("resize", next);
  document.addEventListener("visibilitychange", next);

  function start() {
    if (!cv) {
      cv = document.createElement("canvas");
      cv.id = "bgfx"; cv.width = W; cv.height = H;
      document.body.prepend(cv);
      g = cv.getContext("2d"); img = g.createImageData(W, H);
      // A very dark, slow gradient only has a few 8-bit levels, so it shows as bands that creep around. A fixed film-grain layer
      // on top breaks the band edges up (dithering) so the motion reads as smooth.
      const nc = document.createElement("canvas"); nc.width = nc.height = 128;
      const ng = nc.getContext("2d"), nd = ng.createImageData(128, 128);
      for (let i = 0; i < nd.data.length; i += 4) { const v = Math.random() * 255; nd.data[i] = nd.data[i + 1] = nd.data[i + 2] = v; nd.data[i + 3] = 9; }
      ng.putImageData(nd, 0, 0);
      const gn = document.createElement("div"); gn.id = "bgn"; gn.style.backgroundImage = `url(${nc.toDataURL()})`;
      document.body.prepend(gn);
      draw(clock);
    }
    clipToPanels();
  }

  // ---------- scrollbar for the library: thin pill, tints while it moves, no stretching. Native one is hidden by CSS.
  let sb = null, th = null, hotT = 0, pending = 0;
  function sbLayout() {
    pending = 0;
    const grid = document.getElementById("lib-grid");
    if (!sb || !grid) return;
    const lib = document.getElementById("library");
    const gr = grid.getBoundingClientRect(), lr = lib.getBoundingClientRect();
    const H0 = Math.max(0, gr.height - 8), max = grid.scrollHeight - grid.clientHeight;
    sb.hidden = !(max > 1) || gr.height < 1;
    if (sb.hidden) return;
    sb.style.top = gr.top - lr.top + 4 + "px"; sb.style.height = H0 + "px";
    const h = Math.max(36, (H0 * grid.clientHeight) / grid.scrollHeight);
    th.style.height = h + "px";
    th.style.transform = `translateY(${(grid.scrollTop / max) * (H0 - h)}px)`;
  }
  const sbSoon = () => { if (!pending) pending = requestAnimationFrame(sbLayout); };
  // Group headers are sticky and all share the grid, so every header you have scrolled past stays pinned at the top and they pile up.
  // With a transparent header nothing hides them, so only the last pinned one is left visible.
  let hpend = 0;
  function pinHeads() {
    hpend = 0;
    const grid = document.getElementById("lib-grid");
    if (!grid || root.dataset.look !== "subtle") return;
    const top = grid.getBoundingClientRect().top + 1;
    let cur = null;
    for (const h of grid.querySelectorAll(".lib-sec")) {
      h.classList.remove("past");
      if (h.getBoundingClientRect().top <= top) { cur?.classList.add("past"); cur = h; }
    }
  }
  const pinSoon = () => { if (!hpend) hpend = requestAnimationFrame(pinHeads); };
  function sbInit() {
    const grid = document.getElementById("lib-grid"), lib = document.getElementById("library");
    if (!grid || !lib || sb) return;
    sb = document.createElement("div"); sb.id = "sb"; sb.innerHTML = "<b></b>"; th = sb.firstChild;
    lib.appendChild(sb);
    grid.addEventListener("scroll", () => {
      sb.classList.add("hot"); clearTimeout(hotT); hotT = setTimeout(() => { if (!drag) sb.classList.remove("hot"); }, 220);
      sbSoon(); pinSoon();
    }, { passive: true });
    new ResizeObserver(sbSoon).observe(grid);
    new MutationObserver(() => { sbSoon(); pinSoon(); }).observe(grid, { childList: true });
    window.addEventListener("resize", sbSoon);
    let drag = null;
    th.addEventListener("mousedown", (e) => { drag = { y: e.clientY, top: grid.scrollTop }; sb.classList.add("hot"); e.preventDefault(); });
    window.addEventListener("mousemove", (e) => {
      if (!drag) return;
      const max = grid.scrollHeight - grid.clientHeight, room = sb.clientHeight - th.offsetHeight;
      grid.style.scrollBehavior = "auto";
      grid.scrollTop = drag.top + ((e.clientY - drag.y) / Math.max(1, room)) * max;
    });
    window.addEventListener("mouseup", () => { if (drag) { drag = null; grid.style.scrollBehavior = ""; hotT = setTimeout(() => sb.classList.remove("hot"), 220); } });
    sb.addEventListener("mousedown", (e) => { // click on the track pages up or down
      if (e.target === th) return;
      const r = th.getBoundingClientRect();
      grid.scrollBy({ top: (e.clientY < r.top ? -1 : 1) * grid.clientHeight * 0.9 });
    });
    sbSoon();
  }

  // ---------- tab accent: one bar that slides to the selected tab (the tabs are rebuilt on every change, so it lives outside them)
  let acc = null, accT = 0;
  function accMove(animate) {
    accT = 0;
    const tabs = document.getElementById("tabs");
    if (!tabs) return;
    if (!acc) { acc = document.createElement("i"); acc.id = "tab-acc"; tabs.appendChild(acc); }
    const sel = tabs.querySelector(".tab.sel");
    if (!sel || root.dataset.look !== "subtle") { acc.style.opacity = "0"; return; }
    const tr = tabs.getBoundingClientRect(), r = sel.getBoundingClientRect();
    const vis = r.right > tr.left && r.left < tr.right;
    acc.style.transition = animate ? "" : "none";
    acc.style.opacity = vis ? "1" : "0";
    acc.style.left = r.left - tr.left + "px"; acc.style.width = r.width + "px"; acc.style.top = r.top - tr.top + "px";
  }
  const accSoon = (animate = true) => { if (!accT) accT = requestAnimationFrame(() => accMove(animate)); };
  function accInit() {
    const tabs = document.getElementById("tabs");
    if (!tabs || tabs.dataset.acc) return;
    tabs.dataset.acc = "1";
    new MutationObserver(() => accSoon(true)).observe(tabs, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    document.getElementById("tab-list")?.addEventListener("scroll", () => accSoon(false), { passive: true });
    window.addEventListener("resize", () => accSoon(false));
    accSoon(false);
  }

  // ---------- activity: the border light follows what the app is doing ("run" while exporting, "done" for a moment after)
  let actT = 0;
  function activity(kind) {
    clearTimeout(actT);
    if (kind) root.dataset.act = kind; else delete root.dataset.act;
    if (kind === "done") actT = setTimeout(() => delete root.dataset.act, 2200);
  }

  function setLook(v) {
    const subtle = v === "subtle";
    try { localStorage.setItem("look", subtle ? "subtle" : "plain"); } catch {}
    root.dataset.look = subtle ? "subtle" : "plain";
    if (subtle) { start(); sbInit(); sbSoon(); accInit(); accSoon(false); } else { sb?.classList.remove("hot"); accSoon(false); }
  }
  window.dxLook = { get: () => root.dataset.look || "plain", set: setLook, activity };
  let saved = "subtle"; // the default; only an explicit choice of Plain in Settings opts out
  try { saved = localStorage.getItem("look") === "plain" ? "plain" : "subtle"; } catch {}
  root.dataset.look = saved; // set right away so the first paint is already in the chosen look
  const boot = () => { if (saved === "subtle") { start(); sbInit(); accInit(); } next(); };
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", boot) : boot();
})();
