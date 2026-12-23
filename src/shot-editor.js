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
    ["text", "Text (T)", ico('<path d="M5 7V5h14v2M12 5v14M9 19h6"/>'), "Click where the text goes, type, Enter to place it (Shift+Enter: new line, Esc: cancel)"],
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
    closeText(true);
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
  const textSize = (w) => (10 + w * 3.5) * Math.max(1, S.base.width / 1400);
  // ---- text tool: a small box over the picture where you type; it is drawn into the picture when you place it
  let te = null;
  function closeText(commit) {
    if (!te) return;
    const { ta, x, y, color, w } = te;
    te = null;
    const text = ta.value.replace(/\s+$/, "");
    ta.remove();
    if (commit && text.trim() && S) { pushUndo(); S.objs.push({ k: "text", x1: x, y1: y, text, color, w }); draw(); }
  }
  function openText(x, y) {
    closeText(true);
    const fs = textSize(S.width), ta = document.createElement("textarea");
    ta.className = "se-text";
    ta.spellcheck = false;
    ta.rows = 1;
    const place = () => {
      const px = fs * S.scale;
      Object.assign(ta.style, { left: S.px + x * S.scale - 4 + "px", top: S.py + y * S.scale - 3 + "px", font: `700 ${px}px "Monda", "Segoe UI", sans-serif`, lineHeight: "1.25", color: S.color });
      ctx.save();
      ctx.font = `700 ${fs}px "Monda", "Segoe UI", sans-serif`;
      const wd = Math.max(...ta.value.split("\n").map((l) => ctx.measureText(l || " ").width));
      ctx.restore();
      ta.style.width = Math.max(80, wd * S.scale + px) + "px";
      ta.style.height = "0px";
      ta.style.height = ta.scrollHeight + "px";
    };
    ta.oninput = place;
    ta.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); closeText(false); }
      else if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); closeText(true); }
    };
    ta.onblur = () => closeText(true);
    stage.appendChild(ta);
    te = { ta, x, y, color: S.color, w: S.width };
    place();
    requestAnimationFrame(() => ta.focus());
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
      case "text": {
        const fs = textSize(o.w);
        c.font = `700 ${fs}px "Monda", "Segoe UI", sans-serif`;
        c.textAlign = "left"; c.textBaseline = "top";
        c.lineJoin = "round";
        c.strokeStyle = o.color === "#111111" ? "rgba(255,255,255,.6)" : "rgba(0,0,0,.45)"; // keeps it readable on any picture
        c.lineWidth = fs * 0.14;
        o.text.split("\n").forEach((ln, i) => { c.strokeText(ln, o.x1, o.y1 + i * fs * 1.25); c.fillText(ln, o.x1, o.y1 + i * fs * 1.25); });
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
  // ---- viewport, like an image editor: the canvas is placed by (px, py) inside the stage at scale S.scale.
  // Ctrl+wheel zooms under the pointer, wheel pans up/down, Alt+wheel sideways, Space+drag or middle-drag pans,
  // Ctrl+0 fits, Ctrl+1 is 100%. A picture smaller than the view stays centred; a larger one can't be dragged out of sight.
  const stage = $("se-stage");
  const STEPS = [0.05, 0.0625, 0.0833, 0.125, 0.1667, 0.25, 0.3333, 0.5, 0.6667, 1, 1.5, 2, 3, 4, 6, 8, 12, 16];
  const MIN_SCALE = 0.02, MAX_SCALE = 32, KEEP = 80; // KEEP: px of picture that must stay in view
  const view = () => ({ w: stage.clientWidth, h: stage.clientHeight });
  function fitScale() {
    const v = view();
    return Math.max(MIN_SCALE, Math.min((v.w - 32) / S.base.width, (v.h - 32) / S.base.height, 1));
  }
  // The picture can be moved anywhere inside the view (a small one up to the view's edges, a large one until
  // KEEP px of it remain), never further, so it can't get lost.
  function clampPan() {
    const v = view(), iw = S.base.width * S.scale, ih = S.base.height * S.scale;
    const lim = (pos, size, room) => size <= room ? Math.min(room - size, Math.max(0, pos)) : Math.min(room - KEEP, Math.max(KEEP - size, pos));
    S.px = lim(S.px, iw, v.w);
    S.py = lim(S.py, ih, v.h);
  }
  function applyZoom() {
    if (!S) return;
    closeText(true);
    if (S.fit) { // fit-to-screen: centred
      const v = view();
      S.scale = fitScale();
      S.px = (v.w - S.base.width * S.scale) / 2; S.py = (v.h - S.base.height * S.scale) / 2;
    }
    clampPan();
    Object.assign(cv.style, {
      left: S.px + "px", top: S.py + "px",
      width: S.base.width * S.scale + "px", height: S.base.height * S.scale + "px",
      imageRendering: S.scale >= 2 ? "pixelated" : "auto", // crisp pixels when zoomed in
    });
    $("se-zoom").textContent = `${Math.round(S.scale * 100)}%`;
  }
  // Zoom to `scale`, keeping the picture point under stage position (cx, cy) where it is.
  function zoomTo(scale, cx, cy) {
    const v = view();
    cx ??= v.w / 2; cy ??= v.h / 2;
    scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
    if (S.fit) { S.fit = false; S.px = (v.w - S.base.width * S.scale) / 2; S.py = (v.h - S.base.height * S.scale) / 2; }
    const ix = (cx - S.px) / S.scale, iy = (cy - S.py) / S.scale;
    S.scale = scale;
    S.px = cx - ix * scale; S.py = cy - iy * scale;
    applyZoom();
  }
  const stepScale = (dir) => dir > 0 ? STEPS.find((x) => x > S.scale * 1.001) ?? MAX_SCALE : [...STEPS].reverse().find((x) => x < S.scale / 1.001) ?? MIN_SCALE;
  const stagePt = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left - stage.clientLeft, e.clientY - r.top - stage.clientTop]; };
  stage.addEventListener("wheel", (e) => {
    if (!S) return;
    e.preventDefault();
    const [cx, cy] = stagePt(e);
    if (e.ctrlKey) {
      // a mouse wheel notch jumps to the next zoom step, a trackpad pinch/scroll zooms smoothly
      if (Math.abs(e.deltaY) >= 50) zoomTo(stepScale(e.deltaY < 0 ? 1 : -1), cx, cy);
      else zoomTo(S.scale * Math.exp(-e.deltaY * 0.01), cx, cy);
      return;
    }
    if (S.fit) S.fit = false; // moving the view leaves fit mode where it is
    if (e.altKey) S.px -= e.deltaY || e.deltaX;
    else { S.py -= e.deltaY; S.px -= e.deltaX; }
    applyZoom();
  }, { passive: false });

  // pan: Space+drag or middle button
  let space = false, pan = null;
  stage.addEventListener("pointerdown", (e) => {
    if (!S || !(e.button === 1 || (e.button === 0 && space))) return;
    e.preventDefault(); e.stopPropagation();
    if (S.fit) zoomTo(S.scale, view().w / 2, view().h / 2); // leave fit mode where it is
    pan = { x: e.clientX, y: e.clientY, px: S.px, py: S.py };
    stage.setPointerCapture(e.pointerId);
    stage.classList.add("panning");
  }, true);
  stage.addEventListener("pointermove", (e) => {
    if (!pan) return;
    S.px = pan.px + e.clientX - pan.x; S.py = pan.py + e.clientY - pan.y;
    applyZoom();
  });
  const endPan = () => { pan = null; stage.classList.remove("panning"); };
  stage.addEventListener("pointerup", endPan);
  stage.addEventListener("pointercancel", endPan);
  window.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || !S || root.hidden || !$("confirm").hidden || e.target.closest?.("input, textarea")) return;
    e.preventDefault();
    space = true; stage.classList.add("spacepan");
  }, true);
  window.addEventListener("keyup", (e) => { if (e.code === "Space") { space = false; stage.classList.remove("spacepan"); } });
  window.addEventListener("blur", () => { space = false; stage.classList.remove("spacepan"); endPan(); });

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
  function pushUndo() { S.undo.push(snapshot()); S.redo.length = 0; if (S.undo.length > 60) S.undo.shift(); S.dirty = true; S.rev++; S.thumb = null; syncBtns(); notify(); }
  function restore(s) { S.dirty = true; S.rev++; S.thumb = null; S.base = s.base; S.objs = s.objs.slice(); S.crop = null; $("se-cropbar").hidden = true; draw(); syncBtns(); notify(); }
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
  cv.addEventListener("mousedown", (e) => { if (S?.tool === "text") e.preventDefault(); }); // keep the focus for the text box that opens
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
    if (S.tool === "text") { openText(x, y); return; }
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

  // A quarter turn (dir 1: clockwise, -1: counter-clockwise). Like a crop, marks made so far are baked in and turn with the picture.
  function rotate(dir) {
    if (!S || S.drag) return;
    closeText(true);
    pushUndo();
    const src = flat(), out = newCanvas(src.height, src.width), g = out.getContext("2d");
    g.translate(out.width / 2, out.height / 2);
    g.rotate(dir * Math.PI / 2);
    g.drawImage(src, -src.width / 2, -src.height / 2);
    S.base = out;
    S.objs = [];
    S.crop = null;
    $("se-cropbar").hidden = true;
    draw();
    S.thumb = null; // the tab's thumbnail turns too
    notify();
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
    closeText(true);
    const t = S, rev = t.rev; // another tab may be on screen, or more drawn, by the time it is written
    try {
      const data = await b64(await toBlob());
      let path = t.savedAs || t.path;
      // A copy, or a JPG that is saved as PNG for the first time, is a new file: it never replaces one that is there.
      const fresh = asCopy || !isPng(path);
      if (fresh) path = path.replace(/\.[^.\\/]+$/, "").replace(asCopy ? / edited( \d+)?$/ : /$^/, "") + (asCopy ? " edited" : "") + ".png";
      path = await invoke("save_image", { path, data, fresh });
      if (!asCopy) t.savedAs = path;
      if (t.rev === rev) t.dirty = false;
      notify();
      msg(`Saved ${path.split(/[\\/]/).pop()}`);
      window.dispatchEvent(new Event("focus")); // refreshes the library
    } catch (e) { msg(String(e), 6000); }
  }

  // ------------------------------------------------------------ open / close
  // Every open screenshot is a tab (the tab row itself lives in main.js) with its own undo history, tool and colours.
  const tabs = [];
  let seq = 0;
  const fileOf = (p) => p.split(/[\\/]/).pop();
  const emit = (name, detail) => window.dispatchEvent(new CustomEvent(name, { detail }));
  const notify = () => emit("shot-change");

  function tabThumb(t) {
    if (t.thumb) return t.thumb;
    const c = newCanvas(84, 48), g = c.getContext("2d");
    const k = Math.max(84 / t.base.width, 48 / t.base.height), w = t.base.width * k, h = t.base.height * k;
    g.drawImage(t.base, (84 - w) / 2, (48 - h) / 2, w, h);
    return (t.thumb = c.toDataURL("image/jpeg", 0.7));
  }
  function activate(t) {
    closeText(true);
    S = t;
    $("se-name").textContent = fileOf(t.path);
    root.hidden = false;
    setColor(t.color); setWidth(t.width); setTool(t.tool); syncBtns();
    cv.width = t.base.width; cv.height = t.base.height;
    applyZoom();
    draw();
    notify();
  }
  // Opens a screenshot as a tab (or finds it again); { show: false } only adds the tab.
  async function open(path, { show = true } = {}) {
    const ex = tabs.find((t) => t.path === path);
    if (ex) { if (show) activate(ex); return ex; }
    try {
      const url = await invoke("read_image", { path });
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej("Couldn't read this image"); img.src = url; });
      const base = newCanvas(img.naturalWidth, img.naturalHeight);
      base.getContext("2d").drawImage(img, 0, 0);
      const t = { uid: "s" + ++seq, path, base, objs: [], undo: [], redo: [], tool: "crop", color: S?.color || COLORS[0], width: S?.width || 4, drag: null, crop: null, dirty: false, rev: 0, savedAs: null, fit: true, scale: 1, px: 0, py: 0 };
      tabs.push(t);
      emit("shot-opened", t);
      if (show) activate(t);
      return t;
    } catch (e) { alert(String(e)); return null; }
  }
  const hide = () => { root.hidden = true; };
  function renamed(old, np) {
    for (const t of tabs) {
      if (t.savedAs === old) t.savedAs = np;
      if (t.path !== old) continue;
      t.path = np;
      if (t === S) $("se-name").textContent = fileOf(np);
    }
  }
  // Returns false when the user keeps a tab with unsaved changes.
  function closeTab(t) {
    if (t === S) closeText(true); // text still being typed counts as a change
    if (t.dirty && !confirm("Close without saving your changes?")) return false;
    const wasActive = S === t && !root.hidden;
    tabs.splice(tabs.indexOf(t), 1);
    if (S === t) { S = null; root.hidden = true; }
    emit("shot-closed", { tab: t, wasActive });
    return true;
  }

  $("se-tools").onclick = (e) => { const b = e.target.closest("button"); if (b && S) setTool(b.dataset.t); };
  $("se-cols").onclick = (e) => { const c = e.target.dataset?.c; if (c && S) setColor(c); };
  $("se-w").onclick = (e) => { const w = +e.target.dataset?.w; if (w && S) setWidth(w); };
  $("se-undo").onclick = undo;
  $("se-redo").onclick = redo;
  $("se-rot-l").onclick = () => rotate(-1);
  $("se-rot-r").onclick = () => rotate(1);
  $("se-copy").onclick = copy;
  $("se-save").onclick = () => save(false);
  $("se-savecopy").onclick = () => save(true);
  $("se-crop-ok").onclick = applyCrop;
  $("se-crop-no").onclick = () => { S.crop = null; $("se-cropbar").hidden = true; draw(); };
  document.addEventListener("keydown", (e) => {
    if (!S || root.hidden || !$("confirm").hidden) return;
    if (e.target.closest?.("textarea, input")) return; // typing (a text on the picture, or the file name)
    e.stopPropagation();
    if (e.code === "Space") return;
    const k = e.key.toLowerCase();
    if (e.key === "F2") { e.preventDefault(); $("se-name").click(); }
    else if (e.key === "Escape") { if (S.crop) { S.crop = null; $("se-cropbar").hidden = true; draw(); } else emit("shot-library"); }
    else if (e.key === "Enter" && S.crop) applyCrop();
    else if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); undo(); }
    else if ((e.ctrlKey || e.metaKey) && k === "y") { e.preventDefault(); redo(); }
    else if ((e.ctrlKey || e.metaKey) && k === "r") { e.preventDefault(); rotate(e.shiftKey ? -1 : 1); }
    else if ((e.ctrlKey || e.metaKey) && k === "0") { e.preventDefault(); S.fit = true; applyZoom(); }
    else if ((e.ctrlKey || e.metaKey) && k === "1") { e.preventDefault(); zoomTo(1); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === "+" || e.key === "=")) { e.preventDefault(); zoomTo(stepScale(1)); }
    else if ((e.ctrlKey || e.metaKey) && (e.key === "-" || e.key === "_")) { e.preventDefault(); zoomTo(stepScale(-1)); }
    else if ((e.ctrlKey || e.metaKey) && k === "c") { e.preventDefault(); copy(); }
    else if ((e.ctrlKey || e.metaKey) && k === "s") { e.preventDefault(); save(e.shiftKey); }
    else if (!e.ctrlKey && !e.altKey && !e.metaKey) {
      const t = { c: "crop", r: "rect", o: "ellipse", a: "arrow", l: "line", p: "pen", n: "step", b: "blur", t: "text" }[k];
      if (t) setTool(t);
    }
  }, true);
  window.nameField($("se-name"), {
    stem: () => fileOf(S.path).replace(/\.[^.]+$/, ""),
    commit: (name) => window.renamePath(S.path, name),
    fail: (e) => msg(e, 6000),
  });
  window.addEventListener("resize", () => { applyZoom(); draw(); });
  $("se-zoom").onclick = () => { if (S) { S.fit = true; applyZoom(); } };
  $("se-zoom").ondblclick = () => { if (S) zoomTo(1); };
  window.shotEd = { open, activate, hide, renamed, close: closeTab, thumb: tabThumb, hidden: () => root.hidden, get active() { return S; } };
  window.openShot = (p) => open(p);
})();
