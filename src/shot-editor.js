// Screenshot editor: crop and mark up an image, then copy or save it.
(() => {
  const { invoke } = window.__TAURI__.core;
  const $ = (id) => document.getElementById(id);
  const root = $("shot-ed"), cv = $("se-cv"), ctx = cv.getContext("2d");

  const ico = (d) => `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const TOOLS = [
    ["crop", "Crop (C)", ico('<path d="M6 2v14a2 2 0 0 0 2 2h14M2 6h14a2 2 0 0 1 2 2v14"/>'), "Drag the area to keep. Inside moves it, edges resize it, outside starts over. Enter applies"],
    ["rect", "Rectangle (R)", ico('<rect x="4" y="6" width="16" height="12" rx="1.5"/>'), "Drag a rectangle"],
    ["ellipse", "Circle (O)", ico('<ellipse cx="12" cy="12" rx="9" ry="6.5"/>'), "Drag a circle, hold Shift for a perfect one"],
    ["arrow", "Arrow (A)", ico('<path d="M5 19L19 5M10 5h9v9"/>'), "Drag from the tail to the tip"],
    ["line", "Line (L)", ico('<path d="M5 19L19 5"/>'), "Drag a line, hold Shift for straight"],
    ["pen", "Pen (P)", ico('<path d="M4 20c4-1 5-6 8-8s5 2 8-3"/>'), "Draw freely"],
    ["step", "Step number (N)", ico('<circle cx="12" cy="12" r="9"/><path d="M10.5 9.5L12.5 8v8"/>'), "Click to drop 1, 2, 3…"],
    ["blur", "Pixelate (B)", ico('<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9h16M4 14h16M9 4v16M14 4v16" stroke-opacity=".5"/>'), "Drag over what you want to hide"],
  ];
  const COLORS = ["#ed4245", "#f5c542", "#3dbfb2", "#ffffff", "#111111"];

  let S = null; // { path, base: canvas, objs: [], undo: [], redo: [], tool, color, width, drag, crop }
  const newCanvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h });

  $("se-tools").innerHTML = TOOLS.map(([k, t, i]) => `<button data-t="${k}" title="${t}">${i}</button>`).join("");
  $("se-cols").innerHTML = COLORS.map((c) => `<i data-c="${c}" style="background:${c}"></i>`).join("");

  function msg(t, ms = 2500) {
    $("se-msg").textContent = t;
    clearTimeout(msg.t);
    if (t) msg.t = setTimeout(() => ($("se-msg").textContent = ""), ms);
  }

  function setTool(k) {
    S.tool = k;
    S.crop = null;
    for (const b of $("se-tools").children) b.classList.toggle("active", b.dataset.t === k);
    $("se-tip").textContent = TOOLS.find((t) => t[0] === k)[3];
    $("se-cropbar").hidden = true;
    cv.style.cursor = "crosshair";
    draw();
  }
  function setColor(c) {
    S.color = c;
    for (const i of $("se-cols").children) i.classList.toggle("on", i.dataset.c === c);
  }
  function setWidth(w) {
    S.width = w;
    for (const b of $("se-w").children) b.classList.toggle("active", +b.dataset.w === w);
  }

  // ------------------------------------------------------------ drawing
  const scaleW = (o) => o.w * Math.max(1, S.base.width / 1400); // strokes keep their look on big screens
  function drawArrowHead(c, o) {
    const ang = Math.atan2(o.y2 - o.y1, o.x2 - o.x1), len = Math.max(14, scaleW(o) * 4.5);
    c.beginPath();
    c.moveTo(o.x2, o.y2);
    c.lineTo(o.x2 - len * Math.cos(ang - 0.45), o.y2 - len * Math.sin(ang - 0.45));
    c.moveTo(o.x2, o.y2);
    c.lineTo(o.x2 - len * Math.cos(ang + 0.45), o.y2 - len * Math.sin(ang + 0.45));
    c.stroke();
  }
  function drawObj(c, o) {
    c.save();
    c.strokeStyle = c.fillStyle = o.color;
    c.lineWidth = scaleW(o);
    c.lineCap = c.lineJoin = "round";
    switch (o.k) {
      case "rect": c.strokeRect(Math.min(o.x1, o.x2), Math.min(o.y1, o.y2), Math.abs(o.x2 - o.x1), Math.abs(o.y2 - o.y1)); break;
      case "ellipse":
        c.beginPath();
        c.ellipse((o.x1 + o.x2) / 2, (o.y1 + o.y2) / 2, Math.max(1, Math.abs(o.x2 - o.x1) / 2), Math.max(1, Math.abs(o.y2 - o.y1) / 2), 0, 0, Math.PI * 2);
        c.stroke();
        break;
      case "line": case "arrow":
        c.beginPath(); c.moveTo(o.x1, o.y1); c.lineTo(o.x2, o.y2); c.stroke();
        if (o.k === "arrow") drawArrowHead(c, o);
        break;
      case "pen":
        c.beginPath();
        o.pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y)));
        if (o.pts.length === 1) c.lineTo(o.pts[0][0] + 0.01, o.pts[0][1]);
        c.stroke();
        break;
      case "step": {
        const r = 13 * Math.max(1, S.base.width / 1400) * (o.w / 4 * 0.5 + 0.5);
        c.beginPath(); c.arc(o.x1, o.y1, r, 0, Math.PI * 2); c.fill();
        c.fillStyle = o.color === "#ffffff" || o.color === "#f5c542" ? "#111" : "#fff";
        c.font = `700 ${r * 1.2}px "Azeret Mono", Consolas, monospace`;
        c.textAlign = "center"; c.textBaseline = "middle";
        c.fillText(String(o.n), o.x1, o.y1 + r * 0.06);
        break;
      }
      case "blur": {
        const x = Math.round(Math.min(o.x1, o.x2)), y = Math.round(Math.min(o.y1, o.y2));
        const w = Math.round(Math.abs(o.x2 - o.x1)), h = Math.round(Math.abs(o.y2 - o.y1));
        if (w < 2 || h < 2) break;
        const cell = Math.max(6, Math.round(Math.max(w, h) / 14));
        const t = newCanvas(Math.max(1, Math.ceil(w / cell)), Math.max(1, Math.ceil(h / cell)));
        t.getContext("2d").drawImage(S.base, x, y, w, h, 0, 0, t.width, t.height);
        c.imageSmoothingEnabled = false;
        c.drawImage(t, 0, 0, t.width, t.height, x, y, w, h);
        break;
      }
    }
    c.restore();
  }
  function render(c) {
    c.drawImage(S.base, 0, 0);
    for (const o of S.objs) drawObj(c, o);
    if (S.drag?.obj) drawObj(c, S.drag.obj);
  }
  // ---- zoom: Ctrl+wheel zooms at the pointer, wheel scrolls up/down, Alt+wheel scrolls sideways
  const stage = $("se-stage");
  function fitScale() {
    const sw = stage.clientWidth - 24, sh = stage.clientHeight - 24;
    return Math.max(0.02, Math.min(sw / S.base.width, sh / S.base.height, 1));
  }
  function applyZoom() {
    if (!S) return;
    if (S.fit) S.scale = fitScale();
    cv.style.width = Math.round(S.base.width * S.scale) + "px";
    cv.style.height = Math.round(S.base.height * S.scale) + "px";
    $("se-zoom").textContent = `${Math.round(S.scale * 100)}%`;
  }
  stage.addEventListener("wheel", (e) => {
    if (!S) return;
    if (e.ctrlKey) {
      e.preventDefault();
      const r = cv.getBoundingClientRect(), st = stage.getBoundingClientRect();
      const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height; // point under the pointer, 0..1
      const next = Math.max(0.05, Math.min(16, S.scale * Math.pow(1.0015, -e.deltaY)));
      if (next === S.scale) return;
      S.scale = next; S.fit = false;
      applyZoom();
      const r2 = cv.getBoundingClientRect();
      stage.scrollLeft += r2.left + fx * r2.width - e.clientX;
      stage.scrollTop += r2.top + fy * r2.height - e.clientY;
    } else if (e.altKey) {
      e.preventDefault();
      stage.scrollLeft += e.deltaY || e.deltaX;
    }
    // plain wheel: the stage scrolls vertically by itself when the picture is taller than the view
  }, { passive: false });

  function draw() {
    if (!S) return;
    if (cv.width !== S.base.width || cv.height !== S.base.height) { cv.width = S.base.width; cv.height = S.base.height; applyZoom(); }
    render(ctx);
    const r = S.crop;
    if (r) {
      const x = Math.min(r.x1, r.x2), y = Math.min(r.y1, r.y2), w = Math.abs(r.x2 - r.x1), h = Math.abs(r.y2 - r.y1);
      ctx.save();
      ctx.fillStyle = "rgba(8,10,12,.62)";
      ctx.fillRect(0, 0, cv.width, y);
      ctx.fillRect(0, y + h, cv.width, cv.height - y - h);
      ctx.fillRect(0, y, x, h);
      ctx.fillRect(x + w, y, cv.width - x - w, h);
      const lw = Math.max(1.5, cv.width / 900);
      ctx.strokeStyle = "#fff"; ctx.lineWidth = lw; ctx.strokeRect(x, y, w, h);
      ctx.strokeStyle = "rgba(255,255,255,.35)"; ctx.lineWidth = lw * 0.7;
      ctx.beginPath();
      for (let i = 1; i < 3; i++) { ctx.moveTo(x + (w * i) / 3, y); ctx.lineTo(x + (w * i) / 3, y + h); ctx.moveTo(x, y + (h * i) / 3); ctx.lineTo(x + w, y + (h * i) / 3); }
      ctx.stroke();
      ctx.restore();
      $("se-dims").textContent = `${Math.round(w)} × ${Math.round(h)}`;
    } else $("se-dims").textContent = `${S.base.width} × ${S.base.height}`;
  }

  // ------------------------------------------------------------ history (objects + base image)
  function snapshot() { return { base: S.base, objs: S.objs.slice() }; }
  function pushUndo() { S.undo.push(snapshot()); S.redo.length = 0; if (S.undo.length > 60) S.undo.shift(); S.dirty = true; S.thumb = null; syncBtns(); renderTabs(); }
  function restore(s) { S.thumb = null; S.base = s.base; S.objs = s.objs.slice(); S.crop = null; $("se-cropbar").hidden = true; draw(); syncBtns(); renderTabs(); }
  function undo() { if (!S?.undo.length) return; S.redo.push(snapshot()); restore(S.undo.pop()); }
  function redo() { if (!S?.redo.length) return; S.undo.push(snapshot()); restore(S.redo.pop()); }
  function syncBtns() { $("se-undo").disabled = !S.undo.length; $("se-redo").disabled = !S.redo.length; }

  // ------------------------------------------------------------ pointer
  const pos = (e) => {
    const r = cv.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * cv.width, ((e.clientY - r.top) / r.height) * cv.height];
  };
  const clamp = (v, max) => Math.max(0, Math.min(max, v));
  // Crop box: inside moves it, an edge or corner resizes it, outside starts a new one.
  const normCrop = () => {
    const r = S.crop;
    return { x: Math.min(r.x1, r.x2), y: Math.min(r.y1, r.y2), w: Math.abs(r.x2 - r.x1), h: Math.abs(r.y2 - r.y1) };
  };
  function cropHit(x, y) {
    if (!S.crop) return null;
    const c = normCrop(), tol = Math.max(5, 9 / S.scale);
    const nearL = Math.abs(x - c.x) <= tol, nearR = Math.abs(x - (c.x + c.w)) <= tol;
    const nearT = Math.abs(y - c.y) <= tol, nearB = Math.abs(y - (c.y + c.h)) <= tol;
    const inX = x >= c.x - tol && x <= c.x + c.w + tol, inY = y >= c.y - tol && y <= c.y + c.h + tol;
    const hx = inY && nearL ? -1 : inY && nearR ? 1 : 0;
    const hy = inX && nearT ? -1 : inX && nearB ? 1 : 0;
    if (hx || hy) return { mode: "resize", hx, hy };
    if (x > c.x && x < c.x + c.w && y > c.y && y < c.y + c.h) return { mode: "move" };
    return null;
  }
  const CURSORS = { "-1,-1": "nwse-resize", "1,1": "nwse-resize", "1,-1": "nesw-resize", "-1,1": "nesw-resize", "-1,0": "ew-resize", "1,0": "ew-resize", "0,-1": "ns-resize", "0,1": "ns-resize" };
  cv.addEventListener("pointermove", (e) => {
    if (!S || S.drag || S.tool !== "crop") return;
    const [x, y] = pos(e), h = cropHit(x, y);
    cv.style.cursor = !h ? "crosshair" : h.mode === "move" ? "move" : CURSORS[`${h.hx},${h.hy}`];
  });
  cv.addEventListener("pointerdown", (e) => {
    if (!S || e.button !== 0) return;
    cv.setPointerCapture(e.pointerId);
    let [x, y] = pos(e);
    x = clamp(x, cv.width); y = clamp(y, cv.height);
    if (S.tool === "crop") {
      const hit = cropHit(x, y);
      if (hit) S.drag = { crop: true, mode: hit.mode, hx: hit.hx, hy: hit.hy, sx: x, sy: y, o: normCrop() };
      else { S.crop = { x1: x, y1: y, x2: x, y2: y }; S.drag = { crop: true, mode: "new" }; }
      $("se-cropbar").hidden = true;
      return;
    }
    if (S.tool === "step") {
      pushUndo();
      S.objs.push({ k: "step", x1: x, y1: y, color: S.color, w: S.width, n: S.objs.filter((o) => o.k === "step").length + 1 });
      draw();
      return;
    }
    const obj = { k: S.tool, x1: x, y1: y, x2: x, y2: y, color: S.color, w: S.width };
    if (S.tool === "pen") obj.pts = [[x, y]];
    S.drag = { obj };
  });
  cv.addEventListener("pointermove", (e) => {
    if (!S?.drag) return;
    let [x, y] = pos(e);
    x = clamp(x, cv.width); y = clamp(y, cv.height);
    if (S.drag.crop) {
      const d = S.drag;
      if (d.mode === "new") { S.crop.x2 = x; S.crop.y2 = y; }
      else if (d.mode === "move") {
        const nx = clamp(d.o.x + (x - d.sx), cv.width - d.o.w), ny = clamp(d.o.y + (y - d.sy), cv.height - d.o.h);
        S.crop = { x1: nx, y1: ny, x2: nx + d.o.w, y2: ny + d.o.h };
      } else {
        let l = d.o.x, r = d.o.x + d.o.w, t = d.o.y, b = d.o.y + d.o.h;
        if (d.hx < 0) l = x; else if (d.hx > 0) r = x;
        if (d.hy < 0) t = y; else if (d.hy > 0) b = y;
        S.crop = { x1: l, y1: t, x2: r, y2: b }; // flipping past the opposite edge is fine
      }
    }
    else {
      const o = S.drag.obj;
      if (o.k === "pen") o.pts.push([x, y]);
      else {
        if (e.shiftKey && (o.k === "ellipse" || o.k === "rect")) { const d = Math.max(Math.abs(x - o.x1), Math.abs(y - o.y1)); x = o.x1 + Math.sign(x - o.x1 || 1) * d; y = o.y1 + Math.sign(y - o.y1 || 1) * d; }
        else if (e.shiftKey && (o.k === "line" || o.k === "arrow")) { if (Math.abs(x - o.x1) > Math.abs(y - o.y1)) y = o.y1; else x = o.x1; }
        o.x2 = x; o.y2 = y;
      }
    }
    draw();
  });
  cv.addEventListener("pointerup", () => {
    if (!S?.drag) return;
    const d = S.drag;
    S.drag = null;
    if (d.crop) {
      const r = S.crop;
      if (Math.abs(r.x2 - r.x1) < 4 || Math.abs(r.y2 - r.y1) < 4) S.crop = null; // a click just clears it
      $("se-cropbar").hidden = !S.crop;
    } else {
      const o = d.obj, moved = o.k === "pen" ? o.pts.length > 1 : Math.hypot(o.x2 - o.x1, o.y2 - o.y1) > 3;
      if (moved || o.k === "pen") { pushUndo(); S.objs.push(o); }
    }
    draw();
  });

  function applyCrop() {
    const r = S.crop;
    if (!r) return;
    const x = Math.round(Math.min(r.x1, r.x2)), y = Math.round(Math.min(r.y1, r.y2));
    const w = Math.round(Math.abs(r.x2 - r.x1)), h = Math.round(Math.abs(r.y2 - r.y1));
    if (w < 2 || h < 2) return;
    pushUndo();
    const flat = newCanvas(S.base.width, S.base.height);
    render(flat.getContext("2d")); // marks made so far are baked in, then the picture is cut
    const out = newCanvas(w, h);
    out.getContext("2d").drawImage(flat, x, y, w, h, 0, 0, w, h);
    S.base = out;
    S.objs = [];
    S.crop = null;
    $("se-cropbar").hidden = true;
    draw();
  }

  // ------------------------------------------------------------ output
  function flat() {
    const c = newCanvas(S.base.width, S.base.height);
    render(c.getContext("2d"));
    return c;
  }
  const toBlob = () => new Promise((res, rej) => flat().toBlob((b) => (b ? res(b) : rej("Couldn't encode the image")), "image/png"));
  async function b64(blob) {
    return await new Promise((res) => { const f = new FileReader(); f.onload = () => res(String(f.result).split(",")[1]); f.readAsDataURL(blob); });
  }
  async function copy() {
    try {
      const blob = await toBlob();
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      msg("Copied to clipboard");
    } catch (e) { msg(`Couldn't copy: ${e}`, 5000); }
  }
  const isPng = (p) => /\.png$/i.test(p);
  async function save(asCopy) {
    try {
      const data = await b64(await toBlob());
      let path = S.path;
      if (asCopy || !isPng(path)) path = path.replace(/\.[^.\\/]+$/, "") + (asCopy ? " edited" : "") + ".png";
      if (asCopy) { // don't overwrite an earlier copy
        const base = path.replace(/\.png$/i, "").replace(/ edited( \d+)?$/, " edited");
        path = `${base}.png`;
      }
      await invoke("save_image", { path, data });
      S.dirty = false;
      renderTabs();
      msg(`Saved ${path.split(/[\\/]/).pop()}`);
      window.dispatchEvent(new Event("focus")); // refreshes the library
    } catch (e) { msg(String(e), 6000); }
  }

  // ------------------------------------------------------------ open / close
  // Every open screenshot is a tab with its own undo history, tool and colours.
  const tabs = [];
  const fileOf = (p) => p.split(/[\\/]/).pop();

  function tabThumb(t) {
    if (t.thumb) return t.thumb;
    const c = newCanvas(84, 48), g = c.getContext("2d");
    const k = Math.max(84 / t.base.width, 48 / t.base.height), w = t.base.width * k, h = t.base.height * k;
    g.drawImage(t.base, (84 - w) / 2, (48 - h) / 2, w, h);
    return (t.thumb = c.toDataURL("image/jpeg", 0.7));
  }
  function renderTabs() {
    const list = $("se-tablist");
    list.innerHTML = "";
    tabs.forEach((t) => {
      const el = document.createElement("div");
      el.className = `tab${t === S ? " sel" : ""}`;
      el.title = t.path + (t.dirty ? "\nUnsaved changes" : "");
      el.innerHTML = `<div class="t"><img alt="" class="ok" /></div><span class="nm"></span><span class="dot ${t.dirty ? "dirty" : "none"}"></span><button class="x" title="Close (unsaved changes ask first)">✕</button>`;
      el.querySelector("img").src = tabThumb(t);
      el.querySelector(".nm").textContent = fileOf(t.path).replace(/\.[^.]+$/, "");
      el.onclick = (ev) => { if (!ev.target.closest(".x")) activate(t); };
      el.onauxclick = (ev) => { if (ev.button === 1) closeTab(t); };
      el.querySelector(".x").onclick = (ev) => { ev.stopPropagation(); closeTab(t); };
      list.appendChild(el);
    });
    list.querySelector(".tab.sel")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const n = tabs.length, d = tabs.filter((t) => t.dirty).length;
    $("se-tabsum").textContent = n > 1 ? `${n} screenshots${d ? ` · ${d} unsaved` : ""}` : "";
  }
  function activate(t) {
    S = t;
    $("se-name").textContent = fileOf(t.path);
    root.hidden = false;
    setColor(t.color); setWidth(t.width); setTool(t.tool); syncBtns();
    cv.width = t.base.width; cv.height = t.base.height;
    applyZoom();
    draw();
    renderTabs();
  }
  async function open(path) {
    const ex = tabs.find((t) => t.path === path);
    if (ex) return activate(ex);
    try {
      const url = await invoke("read_image", { path });
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej("Couldn't read this image"); img.src = url; });
      const base = newCanvas(img.naturalWidth, img.naturalHeight);
      base.getContext("2d").drawImage(img, 0, 0);
      const t = { path, base, objs: [], undo: [], redo: [], tool: "crop", color: S?.color || COLORS[0], width: S?.width || 4, drag: null, crop: null, dirty: false, fit: true, scale: 1 };
      tabs.push(t);
      activate(t);
    } catch (e) { alert(String(e)); }
  }
  // Hide the editor but keep the tabs (go back to the library to open another one).
  function toLibrary() {
    root.hidden = true;
    window.dispatchEvent(new Event("focus"));
  }
  function closeTab(t) {
    if (t.dirty && !confirm("Close without saving your changes?")) return;
    const i = tabs.indexOf(t);
    tabs.splice(i, 1);
    if (!tabs.length) {
      S = null;
      root.hidden = true;
      window.dispatchEvent(new Event("focus"));
      return;
    }
    if (S === t) activate(tabs[Math.min(i, tabs.length - 1)]);
    else renderTabs();
  }
  const close = () => closeTab(S);

  $("se-tools").onclick = (e) => { const b = e.target.closest("button"); if (b && S) setTool(b.dataset.t); };
  $("se-cols").onclick = (e) => { const c = e.target.dataset?.c; if (c && S) setColor(c); };
  $("se-w").onclick = (e) => { const w = +e.target.dataset?.w; if (w && S) setWidth(w); };
  $("se-undo").onclick = undo;
  $("se-redo").onclick = redo;
  $("se-back").onclick = toLibrary;
  $("se-tabadd").onclick = toLibrary;
  $("se-copy").onclick = copy;
  $("se-save").onclick = () => save(false);
  $("se-savecopy").onclick = () => save(true);
  $("se-crop-ok").onclick = applyCrop;
  $("se-crop-no").onclick = () => { S.crop = null; $("se-cropbar").hidden = true; draw(); };
  document.addEventListener("keydown", (e) => {
    if (!S || root.hidden) return;
    e.stopPropagation();
    const k = e.key.toLowerCase();
    if (e.ctrlKey && e.key === "Tab" && tabs.length > 1) { e.preventDefault(); activate(tabs[(tabs.indexOf(S) + (e.shiftKey ? -1 : 1) + tabs.length) % tabs.length]); }
    else if (e.key === "Escape") { if (S.crop) { S.crop = null; $("se-cropbar").hidden = true; draw(); } else toLibrary(); }
    else if (e.key === "Enter" && S.crop) applyCrop();
    else if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); undo(); }
    else if ((e.ctrlKey || e.metaKey) && k === "y") { e.preventDefault(); redo(); }
    else if ((e.ctrlKey || e.metaKey) && k === "0") { e.preventDefault(); S.fit = true; applyZoom(); }
    else if ((e.ctrlKey || e.metaKey) && k === "c") { e.preventDefault(); copy(); }
    else if ((e.ctrlKey || e.metaKey) && k === "s") { e.preventDefault(); save(e.shiftKey); }
    else if (!e.ctrlKey && !e.altKey && !e.metaKey) {
      const t = { c: "crop", r: "rect", o: "ellipse", a: "arrow", l: "line", p: "pen", n: "step", b: "blur" }[k];
      if (t) setTool(t);
    }
  }, true);
  window.addEventListener("resize", () => { applyZoom(); draw(); });
  $("se-zoom").onclick = () => { if (S) { S.fit = true; applyZoom(); } };
  window.openShot = open;
})();
