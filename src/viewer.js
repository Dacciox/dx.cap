// Built-in viewers: image, audio, video, text and canvas in one small window. Opened by Explorer ("Open with"),
// by the clip library, or by dropping files on it. Which one is shown depends on the file's extension.
const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen, emit } = window.__TAURI__.event;
const { getCurrentWebview } = window.__TAURI__.webview;
const { getCurrentWindow } = window.__TAURI__.window;

const $ = (id) => document.getElementById(id);
const fileName = (p) => p.split(/[\\/]/).pop();
const IMAGE_RE = /\.(png|jpe?g|webp|bmp|gif|avif)$/i;
const AUDIO_RE = /\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|wma|aiff)$/i;
const VIDEO_RE = /\.(mp4|mov|mkv|webm|avi|m4v|ts|mts|m2ts|flv|wmv|3gp)$/i;
const TEXT_RE = /\.(txt|md|log|srt|csv|json|ini|cfg|conf|ya?ml|toml|xml|nfo|bat|cmd|ps1|sh|py|js|css|html?)$/i;
const CANVAS_RE = /\.dxcanvas$/i;
const EDITABLE_IMAGE_RE = /\.(png|jpe?g|webp|bmp)$/i; // what the screenshot editor takes
const kindOf = (p) => (IMAGE_RE.test(p) ? "image" : AUDIO_RE.test(p) ? "audio" : VIDEO_RE.test(p) ? "video" : TEXT_RE.test(p) ? "text" : CANVAS_RE.test(p) ? "canvas" : null);
const fmt = (t) => {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return (h ? `${h}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(s).padStart(2, "0")}`;
};
const setP = (el) => el.style.setProperty("--p", ((el.value - el.min) / (el.max - el.min)) * 100 + "%");
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ------------------------------------------------------------ icons
const I = {
  prev: '<path d="M15 5l-7 7 7 7"/>', next: '<path d="M9 5l7 7-7 7"/>',
  play: '<path d="M7 4.5v15l12-7.5z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/>',
  rotl: '<path d="M4 9V4M4 9h5"/><path d="M5.5 15a8 8 0 1 0 1.2-7.6L4 9"/>', rotr: '<path d="M20 9V4M20 9h-5"/><path d="M18.5 15a8 8 0 1 1-1.2-7.6L20 9"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  full: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  shuf: '<path d="M4 7h3.5c5 0 4.5 10 9.5 10H20M4 17h3.5c1.8 0 2.9-1.1 3.8-2.6M20 7h-3c-1.8 0-2.9 1.1-3.8 2.6M17.5 4.5L20 7l-2.5 2.5M17.5 14.5L20 17l-2.5 2.5"/>',
  rep: '<path d="M4 11V9a3 3 0 0 1 3-3h13M20 6l-3-3M20 6l-3 3M20 13v2a3 3 0 0 1-3 3H4M4 18l3 3M4 18l3-3"/>',
  vol: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/>',
  mute: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z" fill="currentColor"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
  snap: '<path d="M4 8.5A2.5 2.5 0 0 1 6.5 6H8l1.3-2h5.4L16 6h1.5A2.5 2.5 0 0 1 20 8.5v8a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 16.5z"/><circle cx="12" cy="12.5" r="3.3"/>',
  find: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5L21 21"/>',
  wrap: '<path d="M3 5h18M3 19h6M3 12h14a3 3 0 0 1 0 6h-4"/><path d="M15 15.5l-2.5 2.5L15 20.5"/>',
  nums: '<path d="M11 6h10M11 12h10M11 18h10M4 5l2-1v5M3.5 14.5c.4-1.2 2.6-1.3 2.6.2 0 1.2-2.4 1.8-2.6 3.3h2.9"/>',
  save: '<path d="M5 3h11l4 4v13a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z"/><path d="M8 3v5h8V3M8 21v-7h8v7"/>',
  up: '<path d="M5 15l7-7 7 7"/>', down: '<path d="M5 9l7 7 7-7"/>', close: '<path d="M6 6l12 12M18 6L6 18"/>',
  list: '<path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/>',
};
const ico = (n, s = 18) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${I[n]}</svg>`;
const put = (id, n, s) => ($(id).innerHTML = ico(n, s));
// The app icon, flat: two offset halves of a disc with a hole in the middle.
let aiSeq = 0;
const appIcon = (s = 20) => {
  const u = "ai" + ++aiSeq;
  return `<svg width="${s}" height="${s}" viewBox="40 40 176 176" fill="currentColor"><defs><clipPath id="${u}a"><polygon points="385.1,-178.4 -129.1,434.4 177.3,691.5 691.5,78.7"/></clipPath><clipPath id="${u}b"><polygon points="385.1,-178.4 -129.1,434.4 -435.5,177.3 78.7,-435.5"/></clipPath><mask id="${u}m"><rect width="256" height="256" fill="#fff"/><circle cx="128" cy="128" r="30" fill="#000"/></mask></defs><g mask="url(#${u}m)"><g transform="translate(17.45,-11.46)"><g clip-path="url(#${u}a)"><ellipse cx="128" cy="128" rx="72" ry="82" transform="translate(-4.6,-3.86) rotate(-50 128 128)"/></g></g><g transform="translate(-17.45,11.46)"><g clip-path="url(#${u}b)"><ellipse cx="128" cy="128" rx="72" ry="82" transform="translate(4.6,3.86) rotate(-50 128 128)"/></g></g></g></svg>`;
};

// ------------------------------------------------------------ shared bits
let toastT;
function toast(text) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => (t.hidden = true), 1800);
}
const storedVol = () => { const v = parseFloat(localStorage.getItem("viewerVol")); return Number.isFinite(v) ? clamp(v, 0, 100) : 70; };
const storeVol = (v) => localStorage.setItem("viewerVol", String(v));
const setTitle = (text) => {
  try { getCurrentWindow().setTitle(text ? `${text} · dx.cap` : "dx.cap"); } catch {}
  $("ttl").textContent = text || "dx.cap";
};
const editInApp = (path) => invoke("open_clip", { path });

let current = null; // "image" | "audio" | "video" | "text" | "canvas"
const views = { image: $("v-image"), audio: $("v-audio"), video: $("v-video"), text: $("v-text"), canvas: $("v-canvas") };
function show(kind) {
  if (current && current !== kind) { audio.stop(); video.stop(); text.stop(); board.stop(); }
  current = kind;
  for (const [k, el] of Object.entries(views)) el.hidden = k !== kind;
}

async function openPaths(paths, fresh = false) {
  paths = (paths || []).filter(Boolean);
  if (!paths.length) return;
  const kind = kindOf(paths[0]);
  if (!kind) return toast("Can't open this kind of file");
  show(kind);
  if (kind === "image") await image.open(paths[0]);
  else if (kind === "audio") await audio.openMany(paths);
  else if (kind === "text") await text.open(paths[0]);
  else if (kind === "canvas") board.open(paths[0]);
  else video.open(paths[0], fresh);
}

// ============================================================ IMAGE
const image = (() => {
  const pic = $("pic"), stage = $("stage");
  let list = [], idx = 0, path = "", zoom = 1, fit = true, rot = 0, px = 0, py = 0, token = 0;

  function stageSize() { const r = stage.getBoundingClientRect(); return [r.width, r.height]; }
  function dims() { return rot % 180 ? [pic.naturalHeight, pic.naturalWidth] : [pic.naturalWidth, pic.naturalHeight]; }
  function apply(showPill = true) {
    pic.style.width = pic.naturalWidth + "px";
    pic.style.height = pic.naturalHeight + "px";
    pic.style.transform = `translate(-50%,-50%) translate(${px}px,${py}px) scale(${zoom}) rotate(${rot}deg)`;
    pic.classList.toggle("px", zoom >= 3); // crisp pixels when zoomed far in
    $("zfit").textContent = fit ? "100%" : "Fit";
    $("zfit").title = fit ? "Actual size (Space)" : "Fit to window (Space)";
    if (showPill) {
      const z = $("zoompill");
      z.textContent = Math.round(zoom * 100) + "%";
      z.classList.add("show");
      clearTimeout(apply.t);
      apply.t = setTimeout(() => z.classList.remove("show"), 900);
    }
  }
  function fitView() {
    if (!pic.naturalWidth) return;
    fit = true; px = py = 0;
    const [W, H] = stageSize(), [w, h] = dims();
    zoom = Math.min(1, (W - 40) / w, (H - 40) / h);
    apply(false);
  }
  function zoomAt(factor, cx = 0, cy = 0) {
    const z = clamp(zoom * factor, 0.05, 32);
    const f = z / zoom;
    px = cx - (cx - px) * f; py = cy - (cy - py) * f;
    zoom = z; fit = false;
    apply();
  }
  function counters() {
    $("iname").textContent = fileName(path);
    $("icount").textContent = list.length > 1 ? `${idx + 1} / ${list.length}` : "";
    $("prev").hidden = $("next").hidden = $("ibprev").disabled = $("ibnext").disabled = list.length < 2;
    $("iedit").hidden = !EDITABLE_IMAGE_RE.test(path);
    setTitle(fileName(path));
  }
  function load(p) {
    path = p;
    const my = ++token;
    $("imgerr").hidden = true;
    rot = 0;
    pic.classList.add("nt");
    pic.onload = () => {
      if (my !== token) return;
      fitView();
      requestAnimationFrame(() => requestAnimationFrame(() => pic.classList.remove("nt")));
      // warm the neighbours so ←/→ feels instant
      for (const d of [1, -1]) if (list.length > 2) new Image().src = convertFileSrc(list[(idx + d + list.length) % list.length]);
    };
    pic.onerror = () => {
      if (my !== token) return;
      $("imgerr").textContent = `Can't show ${fileName(p)}`;
      $("imgerr").hidden = false;
    };
    pic.src = convertFileSrc(p);
    counters();
  }
  async function open(p) {
    list = [p]; idx = 0;
    load(p);
    try {
      const l = await invoke("list_siblings", { path: p });
      if (path === p && l.length) { list = l; idx = Math.max(0, l.indexOf(p)); counters(); }
    } catch {}
  }
  function go(d) {
    if (list.length < 2) return;
    idx = (idx + d + list.length) % list.length;
    load(list[idx]);
  }
  function rotate(d) { rot += d; fitView(); }
  function toggleFit() {
    if (fit) { fit = false; zoom = 1; px = py = 0; apply(); } else { fitView(); apply(); }
  }

  put("prev", "prev", 20); put("next", "next", 20); put("ibprev", "prev", 17); put("ibnext", "next", 17);
  put("rotl", "rotl", 17); put("rotr", "rotr", 17); put("icopy", "copy", 17); put("ifull", "full", 17);
  $("iedit").innerHTML = appIcon(20);
  $("prev").onclick = $("ibprev").onclick = () => go(-1);
  $("next").onclick = $("ibnext").onclick = () => go(1);
  $("rotl").onclick = () => rotate(-90);
  $("rotr").onclick = () => rotate(90);
  $("zfit").onclick = toggleFit;
  $("icopy").onclick = async () => {
    try { await invoke("copy_file_to_clipboard", { path }); toast("Copied, ready to paste"); } catch (e) { toast(String(e)); }
  };
  $("iedit").onclick = () => editInApp(path);
  $("ifull").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen().catch(() => {}));
  stage.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (e.ctrlKey) { // Ctrl + scroll moves the picture up and down (only when it is zoomed past the window)
      if (!fit) { py -= e.deltaY; apply(false); }
      return;
    }
    const r = stage.getBoundingClientRect();
    zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left - r.width / 2, e.clientY - r.top - r.height / 2);
  }, { passive: false });
  stage.addEventListener("dblclick", (e) => { if (!e.target.closest("button")) toggleFit(); });
  let drag = null;
  stage.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button")) return;
    drag = { x: e.clientX - px, y: e.clientY - py };
    stage.classList.add("drag"); pic.classList.add("nt");
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener("pointermove", (e) => {
    if (!drag || fit) return;
    px = e.clientX - drag.x; py = e.clientY - drag.y;
    apply(false);
  });
  stage.addEventListener("pointerup", () => { drag = null; stage.classList.remove("drag"); pic.classList.remove("nt"); });
  window.addEventListener("resize", () => { if (current === "image" && fit) fitView(); });
  document.addEventListener("fullscreenchange", () => { if (current === "image") setTimeout(() => fit && fitView(), 50); });

  function key(e) {
    const k = e.key;
    if (k === "ArrowRight") go(1);
    else if (k === "ArrowLeft") go(-1);
    else if (k === " ") { e.preventDefault(); toggleFit(); }
    else if (k === "r" || k === "R") rotate(90);
    else if (k === "l" || k === "L") rotate(-90);
    else if (k === "f" || k === "F") $("ifull").click();
    else if ((k === "c" || k === "C") && (e.ctrlKey || e.metaKey)) $("icopy").click();
    else if (k === "+" || k === "=") zoomAt(1.25);
    else if (k === "-") zoomAt(0.8);
    else if (k === "0") { fitView(); apply(); }
  }
  return { open, key };
})();

// ============================================================ AUDIO
const audio = (() => {
  const au = new Audio();
  au.preload = "auto";
  const root = $("v-audio");
  let ALL = [];            // folder listing, when the playlist is on
  let tracks = [], ti = 0, folder = false, sel = new Set();
  let shuf = false, rep = false, muted = false;
  const analyses = new Map(); // path -> { env, spec, bands, fps, gain } from the Rust analysis (loudness + 64-band spectrum, 25 frames/s)
  const infoQ = [];
  let infoRunning = 0;

  const rec = (path) => ({ path, title: fileName(path).replace(/\.[^.]+$/, ""), artist: "", album: "", duration: 0, codec: "", kbps: 0, loaded: false });
  const cur = () => tracks[ti];

  // ---- metadata, filled in a few files at a time
  function pumpInfo() {
    while (infoRunning < 3 && infoQ.length) {
      const t = infoQ.shift();
      if (t.loaded) continue;
      infoRunning++;
      invoke("audio_info", { path: t.path })
        .then((i) => {
          t.loaded = true;
          t.title = i.title || t.title; t.artist = i.artist || ""; t.album = i.album || "";
          t.duration = i.duration || 0; t.codec = i.codec || ""; t.kbps = i.bitrate_kbps || 0;
          refreshRow(t);
          if (t === cur()) fillNow();
        })
        .catch(() => { t.loaded = true; })
        .finally(() => { infoRunning--; pumpInfo(); });
    }
  }
  // The track on screen goes to the front, so its title/artist never wait behind older requests.
  const wantInfo = (t, first = false) => {
    if (t.loaded) return;
    const at = infoQ.indexOf(t);
    if (at >= 0) { if (!first) return; infoQ.splice(at, 1); }
    if (first) infoQ.unshift(t); else infoQ.push(t);
    pumpInfo();
  };

  // ---- rendering
  function rowHtml(t, k) {
    return `<div class="qi${k === ti ? " cur" : ""}${sel.has(t) ? " sel" : ""}" data-i="${k}"><span class="ix num"><span>${k + 1}</span><span class="eq"><i></i><i></i><i></i></span></span>` +
      `<span class="qn"></span><span class="qd num"></span></div>`;
  }
  function fillRow(row, t) {
    const c = row.children;
    c[1].textContent = t.title;
    c[2].textContent = t.duration ? fmt(t.duration) : "";
  }
  function refreshRow(t) {
    const k = tracks.indexOf(t);
    const row = $("queue").children[k + 1];
    if (row) fillRow(row, t);
  }
  function renderQueue() {
    const q = $("queue");
    q.innerHTML = '<div class="qh"><span>#</span><span>Title</span><span>Time</span></div>' + tracks.map(rowHtml).join("");
    [...q.children].forEach((r, k) => r.style.setProperty("--i", Math.min(k, 14)));
    tracks.forEach((t, k) => { fillRow(q.children[k + 1], t); wantInfo(t); });
  }
  function markRows() {
    [...$("queue").children].slice(1).forEach((row, k) => {
      row.classList.toggle("cur", k === ti);
      row.classList.toggle("sel", sel.has(tracks[k]));
    });
  }
  function fillNow() {
    const t = cur();
    if (!t) return;
    $("atitle").textContent = t.title;
    $("aartist").textContent = [t.artist, t.album].filter(Boolean).join(" — ") || "";
    $("atags").innerHTML = [t.codec, t.kbps ? `${t.kbps} kbps` : ""].filter(Boolean).map((x) => `<span class="tag">${x}</span>`).join("");
    $("adur").textContent = fmt(au.duration || t.duration);
    setTitle(t.title + (t.artist ? ` – ${t.artist}` : ""));
  }

  // ---- loading and playing a track
  function loadTrack(i, play) {
    ti = i;
    const t = cur();
    markRows();
    fillNow();
    infoQ.splice(0, infoQ.length, ...infoQ.filter((x) => tracks.includes(x))); // drop requests of a replaced list
    wantInfo(t, true);
    au.src = convertFileSrc(t.path);
    au.currentTime = 0;
    $("acur").textContent = "0:00";
    fetchEnv(t);
    if (rep) lpLoad(t);
    if (play) au.play().catch(() => toast("Can't play this file")); else au.pause();
    drawWave();
  }
  const unb64 = (b) => Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
  async function fetchEnv(t) {
    if (analyses.has(t.path)) return drawWave();
    let a = { env: new Uint8Array(0), spec: new Uint8Array(0), bands: 64, fps: 25, gain: 1 };
    try {
      const r = await invoke("audio_analyze", { path: t.path });
      a = { env: unb64(r.env), spec: unb64(r.spec), bands: r.bands, fps: r.fps, gain: 1 };
      // Quiet tracks get a little lift so the spectrum always uses the height: the 99th percentile maps to ~90%.
      const vals = [];
      for (let i = 0; i < a.spec.length; i += 7) if (a.spec[i] > 8) vals.push(a.spec[i]);
      if (vals.length) { vals.sort((x, y) => x - y); a.gain = clamp(0.9 / (vals[Math.floor(vals.length * 0.99)] / 255), 0.8, 3); }
    } catch {}
    analyses.set(t.path, a);
    if (t === cur()) drawWave();
  }
  const curAnalysis = () => analyses.get(cur()?.path);
  const envAt = (t) => {
    const a = curAnalysis();
    if (!a || !a.env.length) return 0;
    return (a.env[Math.min(a.env.length - 1, Math.floor(t * a.fps))] || 0) / 255;
  };
  // Spectrum of the frame at time t (blended between the two nearest frames), 0..1 per band.
  const specAt = (t, out) => {
    const a = curAnalysis();
    if (!a || !a.spec.length) { out.fill(0); return false; }
    const frames = a.spec.length / a.bands, f = clamp(t * a.fps, 0, frames - 1), i = Math.floor(f), k = f - i, j = Math.min(frames - 1, i + 1);
    for (let b = 0; b < a.bands; b++) out[b] = clamp(((a.spec[i * a.bands + b] * (1 - k) + a.spec[j * a.bands + b] * k) / 255) * a.gain, 0, 1);
    return true;
  };

  // Single-file view: previous/next step through the other audio files in the same folder, like the image viewer.
  let sibs = [];
  function syncNav() {
    const can = folder || sibs.length > 1;
    $("aprev").classList.toggle("dim", !can); $("anext").classList.toggle("dim", !can); $("ashuf").classList.toggle("dim", !can);
  }
  async function loadSibs() {
    const p = cur()?.path;
    sibs = []; syncNav();
    if (!p) return;
    try { const l = await invoke("list_siblings", { path: p }); if (!folder && cur()?.path === p) { sibs = l; syncNav(); } } catch {}
  }
  function stepSingle(d) {
    if (sibs.length < 2) return;
    const i = sibs.indexOf(cur().path);
    let n;
    if (shuf && d > 0) { do { n = sibs[Math.floor(Math.random() * sibs.length)]; } while (n === cur().path); }
    else n = sibs[(i + d + sibs.length) % sibs.length];
    tracks = [rec(n)];
    loadTrack(0, true);
  }
  let modeSet = false, cascadeT = 0;
  function setMode(f) {
    const was = folder, first = !modeSet;
    folder = f;
    if (!modeSet) { modeSet = true; root.classList.add("noanim"); requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove("noanim"))); } // no animation for the very first layout
    if (f && !was && !first) { root.classList.add("cascade"); clearTimeout(cascadeT); cascadeT = setTimeout(() => root.classList.remove("cascade"), 1400); }
    root.classList.toggle("single", !f);
    if (f) syncNav(); else loadSibs();
    $("alist").classList.toggle("on", f);
    if (f) renderQueue();
    requestAnimationFrame(() => { drawWave(); });
  }
  let gen = 0; // a newer open/drop wins even if an older one finishes later
  async function openMany(paths) {
    const my = ++gen;
    paths = await invoke("expand_audio", { paths });
    if (my !== gen) return;
    if (!paths.length) return toast("No audio files found");
    if (paths.length === 1) {
      tracks = [rec(paths[0])];
      setMode(false);
      loadTrack(0, true);
    } else {
      tracks = paths.map(rec);
      sel.clear();
      setMode(true);
      loadTrack(0, true);
    }
  }
  // A dropped file or folder: starts fresh, or is added to a playlist that's already open.
  async function drop(paths) {
    const my = ++gen;
    const files = await invoke("expand_audio", { paths });
    if (my !== gen) return;
    if (!files.length) return toast("No audio files found");
    const asPlaylist = files.length > 1 || files[0] !== paths[0];
    if (folder && asPlaylist) {
      const have = new Set(tracks.map((t) => t.path));
      const add = files.filter((f) => !have.has(f)).map(rec);
      tracks.push(...add);
      renderQueue(); markRows();
      toast(add.length ? `Added ${add.length} to the playlist` : "Already in the playlist");
    } else if (asPlaylist && files.length > 1) {
      tracks = files.map(rec); sel.clear(); setMode(true); loadTrack(0, true);
    } else {
      tracks = [rec(files[0])]; setMode(false); loadTrack(0, true);
    }
  }
  async function togglePlaylist() {
    if (!cur()) return;
    if (folder) {
      tracks = [cur()]; ti = 0; sel.clear();
      setMode(false);
      return;
    }
    const files = await invoke("list_siblings", { path: cur().path });
    if (files.length < 2) return toast("No other audio files in this folder");
    const c = cur();
    const idx = files.indexOf(c.path);
    tracks = files.map((f) => (f === c.path ? c : rec(f)));
    ti = Math.max(0, idx);
    setMode(true);
    markRows();
    $("queue").children[ti + 1]?.scrollIntoView({ block: "nearest" });
  }

  function next(d, auto = false) {
    if (!folder) {
      if (auto) { if (!rep) { au.pause(); au.currentTime = 0; } }
      else stepSingle(d);
      return;
    }
    let n;
    if (shuf && d > 0 && tracks.length > 1) { do { n = Math.floor(Math.random() * tracks.length); } while (n === ti); }
    else n = (ti + d + tracks.length) % tracks.length;
    loadTrack(n, !au.paused || auto);
  }
  function removeSelected() {
    if (!folder) return;
    const c = cur();
    const gone = [...sel].filter((t) => t !== c);
    if (!gone.length) {
      if (sel.has(c)) {
        const row = $("queue").children[ti + 1];
        if (row) { row.classList.remove("shake"); void row.offsetWidth; row.classList.add("shake"); }
        toast("The playing track can't be removed");
      }
      return;
    }
    tracks = tracks.filter((t) => !gone.includes(t));
    ti = tracks.indexOf(c);
    sel.clear();
    if (tracks.length === 1) { setMode(false); toast("One file left, back to single mode"); }
    else { renderQueue(); markRows(); }
  }

  // ---- waveform + visualizer
  function drawWave() {
    const c = $("wave");
    if (!c.offsetWidth) return;
    const dpr = devicePixelRatio || 1, w = c.offsetWidth, h = c.offsetHeight;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const x = c.getContext("2d");
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, w, h);
    const e = curAnalysis()?.env || new Uint8Array(0);
    const dur = au.duration || cur()?.duration || 0;
    const pos = dur ? au.currentTime / dur : 0;
    const W = window.AudioViz?.wave() || { style: "plain", theme: { lo: [24, 120, 112], mid: [61, 191, 178], hi: [190, 255, 247] }, rgb: (c) => `rgb(${c})` };
    const step = 4, n = Math.max(1, Math.floor(w / step)), cw = w / n, pills = W.style === "pills", bw = pills ? cw * 0.62 : 3;
    let played = "#3dbfb2";
    if (pills) { const g = x.createLinearGradient(0, 0, Math.max(w * pos, 40), 0); g.addColorStop(0, W.rgb(W.theme.lo)); g.addColorStop(0.7, W.rgb(W.theme.mid)); g.addColorStop(1, W.rgb(W.theme.hi)); played = g; }
    else played = W.rgb(W.theme.mid);
    for (let k = 0; k < n; k++) {
      let v = 0.08;
      if (e.length) {
        const a = Math.floor((k / n) * e.length), b = Math.max(a + 1, Math.floor(((k + 1) / n) * e.length));
        let m = 0;
        for (let i = a; i < b; i++) m = Math.max(m, e[i]);
        v = Math.max(0.08, m / 255);
      }
      const bh = Math.max(3, v * (h - 6)), bx = pills ? k * cw + (cw - bw) / 2 : k * step, on = (k + 0.5) / n <= pos;
      x.fillStyle = on ? played : pills ? "rgba(255,255,255,.17)" : "#3a3a3d";
      x.beginPath(); x.roundRect(bx, (h - bh) / 2, bw, bh, pills ? bw / 2 : 1); x.fill();
    }
    x.fillStyle = "#e8e8ea";
    x.fillRect(Math.round(pos * w) - 1, 0, 2, h);
  }
  // Frequency spectrum: 64 log-spaced bands (40 Hz to 16 kHz); styles, colors and reactions live in audioviz.js.
  const bandsNow = new Float32Array(64);
  function drawViz() {
    const playing = !au.paused && !au.ended;
    if (playing) specAt(au.currentTime, bandsNow); else bandsNow.fill(0);
    window.AudioViz?.frame(bandsNow, playing);
  }
  function tick() {
    if (current !== "audio") return;
    drawViz();
    lpCheck();
    const dur = au.duration || cur()?.duration || 0;
    $("acur").textContent = fmt(au.currentTime);
    if (dur && $("adur").textContent !== fmt(dur)) $("adur").textContent = fmt(dur);
    drawWave();
  }
  (function loop() { tick(); requestAnimationFrame(loop); })();

  // ---- sample-accurate repeat
  // A looping <audio> element still glitches at the wrap for some formats (MP3 padding, seek-back latency), so with repeat on the track is also
  // decoded and played from a looping AudioBufferSource. The element stays the clock/UI (muted while the source plays); tick() re-syncs if they drift apart.
  const lp = { ctx: null, gain: null, src: null, buf: null, path: "", t0: 0, id: 0 };
  const LP_MAX_SECONDS = 900; // longer tracks would need a lot of memory once decoded; they keep the native loop
  const applyMute = () => { au.muted = muted || !!lp.src; if (lp.gain) lp.gain.gain.value = muted ? 0 : au.volume; };
  function lpStop() {
    if (lp.src) { try { lp.src.stop(); } catch {} lp.src.disconnect(); lp.src = null; }
    applyMute();
  }
  async function lpLoad(t) {
    if (!t) return;
    if (lp.path === t.path) { if (lp.buf) lpStart(); return; }
    lpStop(); lp.buf = null; lp.path = t.path;
    const id = ++lp.id;
    try {
      if (t.duration > LP_MAX_SECONDS) throw 0;
      const ab = await (await fetch(convertFileSrc(t.path))).arrayBuffer();
      if (!lp.ctx) { lp.ctx = new AudioContext(); lp.gain = lp.ctx.createGain(); lp.gain.connect(lp.ctx.destination); }
      const b = await lp.ctx.decodeAudioData(ab);
      if (id === lp.id) lp.buf = b;
    } catch { if (id === lp.id) lp.path = ""; return; }
    lpStart();
  }
  async function lpStart() {
    if (!rep || !lp.buf || au.paused || lp.path !== cur()?.path) return;
    if (lp.ctx.state !== "running") await lp.ctx.resume().catch(() => {});
    if (lp.ctx.state !== "running" || !rep || au.paused || lp.path !== cur()?.path) return;
    lpStop();
    const off = au.currentTime % lp.buf.duration;
    const s = lp.ctx.createBufferSource();
    s.buffer = lp.buf; s.loop = true; s.connect(lp.gain);
    s.start(0, off);
    lp.t0 = lp.ctx.currentTime - off; lp.src = s;
    applyMute();
  }
  function lpCheck() {
    if (!lp.src) return;
    const d = lp.buf.duration, e = Math.abs(au.currentTime - ((lp.ctx.currentTime - lp.t0) % d));
    if (Math.min(e, d - e) > 0.25) lpStart(); // seeked (or drifted): restart the source at the element's position
  }
  const lpWant = () => { if (rep) lpLoad(cur()); else lpStop(); };
  au.addEventListener("seeked", lpCheck);

  // ---- controls
  function syncPlay() {
    put("aplay", au.paused ? "play" : "pause", 18);
    root.classList.toggle("playing", !au.paused);
  }
  au.onplay = () => { syncPlay(); lpStart(); };
  au.onpause = () => { syncPlay(); lpStop(); };
  // With repeat on, au.loop lets the media pipeline wrap around itself (seamless); seeking back from onended left an audible gap.
  au.onended = () => { if (rep) { au.currentTime = 0; au.play(); } else next(1, true); }; // fallback only; a looping element never ends
  au.onerror = () => toast("Can't play this file");
  au.onloadedmetadata = () => { const t = cur(); if (t && !t.duration && au.duration) { t.duration = au.duration; refreshRow(t); } fillNow(); };
  function setVol(v, save = true) {
    $("avol").value = v; setP($("avol"));
    au.volume = v / 100;
    muted = false; applyMute();
    put("amute", v ? "vol" : "mute", 17);
    $("amute").classList.remove("on");
    if (save) storeVol(v);
  }
  put("aplay", "play", 18); put("aprev", "prev", 17); put("anext", "next", 17); put("ashuf", "shuf", 17);
  put("arep", "rep", 17); put("amute", "vol", 17); put("alist", "list", 17);
  setVol(storedVol(), false);
  $("aplay").onclick = () => (au.paused ? au.play().catch(() => toast("Can't play this file")) : au.pause());
  $("anext").onclick = () => next(1);
  $("aprev").onclick = () => { if (au.currentTime > 3) au.currentTime = 0; else next(-1); };
  $("ashuf").onclick = () => { shuf = !shuf; $("ashuf").classList.toggle("on", shuf); };
  $("arep").onclick = () => { rep = !rep; au.loop = rep; lpWant(); $("arep").classList.toggle("on", rep); };
  $("avol").oninput = (e) => setVol(+e.target.value);
  $("amute").onclick = () => { muted = !muted; applyMute(); put("amute", muted ? "mute" : "vol", 17); $("amute").classList.toggle("on", muted); };
  $("alist").onclick = togglePlaylist;
  // Waveform seek bar: click or drag to seek, silently (a playing track just keeps playing from where you drag).
  {
    const wrap = $("wavewrap");
    let drag = false;
    const seekTo = (e) => {
      const r = wrap.getBoundingClientRect();
      const dur = au.duration || cur()?.duration || 0;
      if (!dur) return;
      au.currentTime = clamp((e.clientX - r.left) / r.width, 0, 1) * dur;
      drawWave();
    };
    wrap.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      drag = true;
      wrap.setPointerCapture(e.pointerId);
      seekTo(e);
    });
    wrap.addEventListener("pointermove", (e) => { if (drag) seekTo(e); });
    const end = () => { drag = false; };
    wrap.addEventListener("pointerup", end);
    wrap.addEventListener("pointercancel", end);
  }

  // ---- the divider between the cover/visualizer column and the playlist
  const top = $("audtop"), split = $("splitter");
  const setSide = (px, save = true) => { top.style.setProperty("--side", px + "px"); if (save) localStorage.setItem("viewerSide", String(px)); };
  const savedSide = parseFloat(localStorage.getItem("viewerSide"));
  if (Number.isFinite(savedSide)) setSide(clamp(savedSide, 140, 420), false);
  let dragSide = null;
  split.addEventListener("pointerdown", (e) => { root.classList.add("noanim"); dragSide = { x: e.clientX, w: $("coverside").getBoundingClientRect().width }; split.setPointerCapture(e.pointerId); split.classList.add("drag"); });
  split.addEventListener("pointermove", (e) => {
    if (!dragSide) return;
    setSide(Math.round(clamp(dragSide.w + e.clientX - dragSide.x, 140, Math.min(420, top.clientWidth - 260))));
  });
  split.addEventListener("pointerup", () => { dragSide = null; split.classList.remove("drag"); root.classList.remove("noanim"); });
  split.addEventListener("dblclick", () => setSide(200));

  // ---- playlist list: click selects, double-click plays, Del or right-click removes
  const q = $("queue");
  const hideMenu = () => ($("ctxm").hidden = true);
  q.onclick = (e) => {
    const row = e.target.closest(".qi");
    if (!row) return;
    const t = tracks[+row.dataset.i];
    if (e.ctrlKey || e.metaKey) sel.has(t) ? sel.delete(t) : sel.add(t);
    else sel = new Set([t]);
    markRows(); hideMenu();
  };
  q.ondblclick = (e) => { const row = e.target.closest(".qi"); if (row) { sel.clear(); loadTrack(+row.dataset.i, true); } };
  q.addEventListener("contextmenu", (e) => {
    const row = e.target.closest(".qi");
    if (!row) return;
    e.preventDefault();
    const t = tracks[+row.dataset.i];
    if (!sel.has(t)) { sel = new Set([t]); markRows(); }
    const onlyCurrent = [...sel].every((x) => x === cur());
    const m = $("ctxm");
    m.innerHTML = `<button data-a="play">Play</button><button data-a="rm" ${onlyCurrent ? "disabled" : ""}>Remove from playlist<span>Del</span></button>`;
    m.dataset.i = row.dataset.i;
    m.hidden = false;
    const r = $("app").getBoundingClientRect();
    m.style.left = Math.min(e.clientX - r.left, r.width - 200) + "px";
    m.style.top = Math.min(e.clientY - r.top, r.height - 80) + "px";
  });
  $("ctxm").onclick = (e) => {
    const b = e.target.closest("button");
    if (!b || b.disabled) return;
    hideMenu();
    if (b.dataset.a === "play") { sel.clear(); loadTrack(+$("ctxm").dataset.i, true); } else removeSelected();
  };
  document.addEventListener("click", (e) => { if (!e.target.closest("#ctxm")) hideMenu(); });

  function key(e) {
    const k = e.key;
    if (k === " ") { e.preventDefault(); $("aplay").click(); }
    else if (k === "ArrowRight") au.currentTime = Math.min((au.duration || 1e9) - 0.5, au.currentTime + 5);
    else if (k === "ArrowLeft") au.currentTime = Math.max(0, au.currentTime - 5);
    else if (k === "ArrowUp") { e.preventDefault(); setVol(clamp(+$("avol").value + 5, 0, 100)); }
    else if (k === "ArrowDown") { e.preventDefault(); setVol(clamp(+$("avol").value - 5, 0, 100)); }
    else if (k === "m" || k === "M") $("amute").click();
    else if (k === "Delete") removeSelected();
    else if ((k === "a" || k === "A") && (e.ctrlKey || e.metaKey) && folder) { e.preventDefault(); sel = new Set(tracks); markRows(); }
    else if (k === "Escape") hideMenu();
    else if (k === "n" || k === "N") next(1);
    else if (k === "p" || k === "P") $("aprev").click();
  }
  function stop() { gen++; au.pause(); } // also drops a list that is still being read
  return { openMany, drop, key, stop };
})();

// ============================================================ VIDEO
const video = (() => {
  const v = $("vid"), wrap = $("vwrap"), stage = $("vstage");
  let path = "", idleT, rate = 1;
  const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const fmtRate = (r) => r + "×";

  // Fullscreen for a canvas (canvas.html openPlayer): go on where the canvas was. A page may not go fullscreen by itself
  // without a click, so the window does. Leaving it goes back to the canvas: a window opened just for this closes again.
  let forCanvas = null; // { closes }
  function fromCanvas(fresh) {
    let s = null;
    try { s = JSON.parse(localStorage.getItem("playerStart") || "null"); localStorage.removeItem("playerStart"); } catch {}
    if (!s || s.path !== path || Date.now() - s.at > 15000) return;
    if (s.t) v.addEventListener("loadedmetadata", () => { v.currentTime = s.t; }, { once: true });
    forCanvas = { closes: fresh };
    wrap.classList.add("fs");
    getCurrentWindow().setFullscreen(true).catch(() => {});
    wake();
  }
  async function backToCanvas() {
    const { closes } = forCanvas;
    forCanvas = null;
    v.pause();
    await emit("canvas-video", { path, t: v.currentTime }).catch(() => {});
    if (closes) return getCurrentWindow().close();
    wrap.classList.remove("fs");
    getCurrentWindow().setFullscreen(false).catch(() => {});
  }

  function open(p, fresh) {
    if (forCanvas) { wrap.classList.remove("fs"); forCanvas = null; getCurrentWindow().setFullscreen(false).catch(() => {}); }
    path = p;
    $("vmsg").hidden = true;
    v.src = convertFileSrc(p);
    v.playbackRate = rate;
    $("vtitle").textContent = fileName(p);
    $("vedit").hidden = false;
    setTitle(fileName(p));
    sync();
    fromCanvas(fresh);
    v.play().catch(() => {});
  }
  function stop() { v.pause(); }
  function sync() {
    const dur = v.duration || 0;
    $("vtime").innerHTML = `${fmt(v.currentTime)} <span class="d">/ ${fmt(dur)}</span>`;
    if (dur && !seeking) { $("vrange").value = (v.currentTime / dur) * 1000; setP($("vrange")); }
  }
  // Fullscreen controls hide 1 s after the last mouse move, at once when the mouse leaves the window.
  // They stay while hovering the bars, while paused, or while the speed picker is open.
  let overBar = false;
  const canIdle = () => !v.paused && $("spop").hidden;
  function wake() {
    wrap.classList.remove("idle");
    clearTimeout(idleT);
    if (canIdle() && !overBar) idleT = setTimeout(() => wrap.classList.add("idle"), 1000);
  }
  let seeking = false;
  v.ontimeupdate = sync;
  v.onloadedmetadata = sync;
  v.onplay = v.onpause = () => { put("vplay", v.paused ? "play" : "pause", 18); stage.classList.toggle("playing", !v.paused); wake(); };
  v.onerror = () => {
    $("vmsg-t").textContent = "The built-in player can't play this file (HEVC and some MKV or AVI files). The editor can still open it.";
    $("vmsg").hidden = false;
  };
  v.onended = () => { sync(); wake(); };
  const toggle = () => (v.paused ? v.play().catch(() => {}) : v.pause());
  const jump = (d) => { v.currentTime = clamp(v.currentTime + d, 0, v.duration || 0); sync(); toast(d > 0 ? `+${d}s` : `−${-d}s`); };
  function setVol(val, save = true) {
    $("vvol").value = val; setP($("vvol"));
    v.volume = val / 100; v.muted = false;
    put("vmute", val ? "vol" : "mute", 17);
    $("vmute").classList.remove("on");
    if (save) storeVol(val);
  }
  async function snap() {
    try {
      const out = await invoke("snapshot", { path, t: v.currentTime });
      const f = $("flash"); f.classList.remove("go"); void f.offsetWidth; f.classList.add("go");
      toast(`Saved ${fileName(out)}`);
    } catch (e) { toast(String(e)); }
  }
  const fullscreen = () => (forCanvas ? backToCanvas() : document.fullscreenElement ? document.exitFullscreen() : wrap.requestFullscreen().catch(() => {}));

  put("vplay", "play", 18); put("vback", "prev", 17); put("vfwd", "next", 17); put("vsnap", "snap", 17); put("vmute", "vol", 17); put("vfull", "full", 17);
  $("bigplay").innerHTML = ico("play", 30);
  $("vedit").innerHTML = appIcon(20);
  setVol(storedVol(), false);
  $("vplay").onclick = toggle;
  stage.addEventListener("click", (e) => { if (!e.target.closest("#vmsg")) toggle(); });
  stage.addEventListener("dblclick", (e) => { if (!e.target.closest("#vmsg")) fullscreen(); });
  $("vback").onclick = () => jump(-5);
  $("vfwd").onclick = () => jump(5);
  $("vsnap").onclick = snap;
  $("vfull").onclick = fullscreen;
  $("vedit").onclick = () => { v.pause(); editInApp(path); };
  $("vm-edit").onclick = () => { v.pause(); editInApp(path); };
  $("vm-ext").onclick = () => invoke("open_path", { path });
  // Speed picker: a small card above the speed button (pills + -/+), fixed-size button so the bar never shifts
  const spop = $("spop");
  function setRate(r) {
    rate = r; v.playbackRate = r;
    $("speed").textContent = fmtRate(r);
    $("speed").classList.toggle("on", r !== 1);
    $("sprd").innerHTML = fmtRate(r) + "<small>speed</small>";
    const i = SPEEDS.indexOf(r);
    $("spind").style.transform = `translateX(${Math.max(i, 0) * 100}%)`;
    spop.querySelectorAll(".sprow button").forEach((b) => b.classList.toggle("on", +b.dataset.r === r));
  }
  function placePop() {
    const b = $("speed").getBoundingClientRect(), w = wrap.getBoundingClientRect(), pw = spop.offsetWidth;
    let x = b.left + b.width / 2 - pw / 2;
    x = Math.max(w.left + 8, Math.min(x, w.right - pw - 8));
    spop.style.left = x - w.left + "px";
    spop.style.bottom = w.bottom - b.top + 10 + "px";
    spop.style.setProperty("--ax", b.left + b.width / 2 - x + "px");
  }
  function speedPop(open) {
    spop.hidden = !open;
    $("speed").classList.toggle("open", open);
    if (open) placePop();
    wake();
  }
  $("sprow").innerHTML = '<span id="spind"></span>' + SPEEDS.map((s) => `<button class="num" data-r="${s}">${fmtRate(s)}</button>`).join("");
  $("sprow").onclick = (e) => { const b = e.target.closest("button[data-r]"); if (b) setRate(+b.dataset.r); };
  $("spdn").onclick = () => setRate(SPEEDS[Math.max(0, SPEEDS.indexOf(rate) - 1)]);
  $("spup").onclick = () => setRate(SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(rate) + 1)]);
  $("speed").onclick = (e) => { e.stopPropagation(); speedPop(spop.hidden); };
  spop.onclick = (e) => e.stopPropagation();
  document.addEventListener("click", () => { if (!spop.hidden) speedPop(false); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !spop.hidden) { e.stopPropagation(); speedPop(false); } }, true);
  setRate(1);
  $("vvol").oninput = (e) => setVol(+e.target.value);
  $("vmute").onclick = () => { v.muted = !v.muted; put("vmute", v.muted ? "mute" : "vol", 17); $("vmute").classList.toggle("on", v.muted); };
  const range = $("vrange");
  range.oninput = () => { seeking = true; if (v.duration) v.currentTime = (range.value / 1000) * v.duration; setP(range); sync(); };
  range.onchange = () => { seeking = false; };
  range.onpointerup = () => { seeking = false; };
  range.onmousemove = (e) => {
    const r = range.getBoundingClientRect(), f = clamp((e.clientX - r.left) / r.width, 0, 1);
    $("vtip").style.left = f * 100 + "%";
    $("vtip").textContent = fmt(f * (v.duration || 0));
  };
  wrap.addEventListener("mousemove", wake);
  for (const id of ["vbar", "vseek", "spop"]) {
    $(id).addEventListener("mouseenter", () => { overBar = true; wake(); });
    $(id).addEventListener("mouseleave", () => { overBar = false; wake(); });
  }
  document.documentElement.addEventListener("mouseleave", () => { overBar = false; clearTimeout(idleT); if (canIdle()) wrap.classList.add("idle"); });
  wrap.addEventListener("mousedown", wake);

  function key(e) {
    const k = e.key;
    wake();
    if (k === " ") { e.preventDefault(); toggle(); }
    else if (k === "ArrowRight") { e.preventDefault(); jump(e.shiftKey ? 1 : 5); }
    else if (k === "ArrowLeft") { e.preventDefault(); jump(e.shiftKey ? -1 : -5); }
    else if (k === "ArrowUp") { e.preventDefault(); setVol(clamp(+$("vvol").value + 5, 0, 100)); }
    else if (k === "ArrowDown") { e.preventDefault(); setVol(clamp(+$("vvol").value - 5, 0, 100)); }
    else if (k === "m" || k === "M") $("vmute").click();
    else if (k === "s" || k === "S") snap();
    else if (k === "f" || k === "F") fullscreen();
    else if (k === "Escape" && forCanvas) backToCanvas();
  }
  return { open, stop, key };
})();

// ============================================================ TEXT
// The editor itself lives in texted.js (shared with the main app's text tabs); this just hosts it in this window.
const text = (() => {
  let ed = null;
  const make = () => (ed ??= createTextEditor({
    root: $("v-text"),
    invoke,
    onChange: ({ dirty, path }) => { $("titlebar").classList.toggle("mod", dirty); if (path) setTitle(fileName(path)); },
    onRename: async (name, old) => {
      const np = await invoke("rename_file", { path: old, name });
      renamed(old, np);
      emit("file-renamed", { old, path: np });
    },
  }));
  function renamed(old, np) {
    if (ed?.path() !== old) return;
    ed.renamed(np);
    setTitle(fileName(np));
  }
  listen("file-renamed", ({ payload: p }) => renamed(p.old, p.path));
  return { open: (p) => make().open(p), key: (e) => ed?.key(e), stop: () => ed?.stop(), flushDraft: () => ed?.flushDraft() };
})();

// ============================================================ CANVAS
// The canvas editor, the same one as in the app's canvas tabs (canvas-host.js). The two stay in step when both show one file.
const board = (() => {
  let host = null;
  function stop() {
    if (!host) return;
    host.flush();
    host.destroy();
    host = null;
  }
  function open(p) {
    if (host?.path === p) return;
    stop();
    setTitle(stem(p));
    const h = host = createCanvasHost({
      root: $("v-canvas"),
      path: p,
      onChange: () => {},
      onRename: async (name) => {
        await h.flush();
        const old = h.path, np = await invoke("rename_file", { path: old, name });
        renamed(old, np);
        emit("file-renamed", { old, path: np });
      },
    });
    host.show();
  }
  const stem = (p) => fileName(p).replace(CANVAS_RE, "");
  function renamed(old, np) {
    if (host?.path !== old) return;
    host.renamed(np);
    setTitle(stem(np));
  }
  listen("file-renamed", ({ payload: p }) => renamed(p.old, p.path));
  // Its file went to the Recycle Bin: nothing left to show (and nothing may be written back).
  listen("file-deleted", ({ payload: p }) => { if (host?.path === p.path) { host.destroy(); host = null; getCurrentWindow().close(); } });
  return { open, stop, flush: async () => host?.flush(), drop: (paths, pos) => host?.drop(paths, pos), hover: (on) => host?.hover(on) };
})();

// ============================================================ window-level wiring
// Own title bar: window buttons + always-on-top pin (per window: a new viewer always opens unpinned).
{
  const win = getCurrentWindow();
  const setPin = (on) => { $("wpin").classList.toggle("on", on); win.setAlwaysOnTop(on).catch(() => {}); };
  const togglePin = () => setPin(!$("wpin").classList.contains("on"));
  $("wpin").onclick = togglePin;
  $("wmin").onclick = () => win.minimize();
  $("wmax").onclick = () => win.toggleMaximize();
  $("wclose").onclick = async () => {
    text.flushDraft();
    await Promise.race([board.flush(), new Promise((r) => setTimeout(r, 3000))]); // a canvas saves itself
    win.close();
  };
  // Double-click to maximize comes from data-tauri-drag-region; a second handler here would undo it.
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || e.altKey || e.shiftKey) return;
    if (e.key === "t" || e.key === "T") { e.preventDefault(); togglePin(); }
    else if (e.key === "w" || e.key === "W") { e.preventDefault(); $("wclose").click(); } // like closing a tab (text edits are kept as a draft)
  });
}

// Global hotkeys (screenshot, region capture, replay save) must work while a viewer has the focus too.
// The system-wide hook can miss keys when a webview is focused, so report the combo; the backend counts it once.
{
  const skip = new Set(["Control", "Alt", "Shift", "Meta"]);
  const send = (e) => {
    if (skip.has(e.key) || (e.isComposing && e.key !== "Dead" && e.key !== "Process")) return;
    const c = e.code || "";
    const name = c.startsWith("Key") ? c.slice(3) : c.startsWith("Digit") ? c.slice(5) : c;
    if (!name) return;
    const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift"].filter(Boolean);
    invoke("hotkey_dom", { combo: [...mods, name].join("+"), info: `key=${e.key} code=${e.code} keyCode=${e.keyCode}` }).catch(() => {});
  };
  window.addEventListener("keydown", send, true);
  // Some keys only report a key-up (Print Screen, and F-keys held with Alt, which Windows treats as a menu key); the backend counts a press once.
  const downSeen = new Set();
  window.addEventListener("keydown", (e) => downSeen.add(e.code), true);
  window.addEventListener("keyup", (e) => { const had = downSeen.delete(e.code); if (e.code === "PrintScreen" || (!had && /^F\d+$/.test(e.code))) send(e); }, true);
}

document.addEventListener("keydown", (e) => {
  if (current === "text") return text.key(e);
  if (e.target.tagName === "INPUT" && e.target.type !== "range") return;
  if (current === "image") image.key(e);
  else if (current === "audio") audio.key(e);
  else if (current === "video") video.key(e);
});
document.addEventListener("contextmenu", (e) => { if (!e.target.closest("#queue, .te-ed, .te-find input")) e.preventDefault(); });

// Dropped files (the webview reports real paths): audio dropped on the player may build a playlist, anything else opens.
getCurrentWebview().onDragDropEvent((ev) => {
  const t = ev.payload.type;
  if (current === "canvas") { // files go onto the canvas
    board.hover(t === "enter" || t === "over");
    if (t === "drop" && ev.payload.paths?.length) board.drop(ev.payload.paths, ev.payload.position);
    return;
  }
  if (t === "over" || t === "enter") $("app").classList.toggle("dragover", current === "audio");
  else if (t === "leave" || t === "cancel") $("app").classList.remove("dragover");
  else if (t === "drop") {
    $("app").classList.remove("dragover");
    const paths = ev.payload.paths || [];
    if (!paths.length) return;
    if (current === "audio" && (AUDIO_RE.test(paths[0]) || !kindOf(paths[0]))) audio.drop(paths);
    else if (kindOf(paths[0]) === "audio" && paths.length > 1) openPaths(paths);
    else openPaths([paths[0]]);
  }
});

listen("viewer-open", ({ payload }) => openPaths(payload));
invoke("viewer_initial").then((p) => p && openPaths(p, true));
