// Built-in viewers: image, audio and video in one small window. Opened by Explorer ("Open with"),
// by the clip library, or by dropping files on it. Which one is shown depends on the file's extension.
const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { getCurrentWebview } = window.__TAURI__.webview;
const { getCurrentWindow } = window.__TAURI__.window;

const $ = (id) => document.getElementById(id);
const fileName = (p) => p.split(/[\\/]/).pop();
const IMAGE_RE = /\.(png|jpe?g|webp|bmp|gif|avif)$/i;
const AUDIO_RE = /\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|wma|aiff)$/i;
const VIDEO_RE = /\.(mp4|mov|mkv|webm|avi|m4v|ts|mts|m2ts|flv|wmv|3gp)$/i;
const TEXT_RE = /\.(txt|md|log|srt|csv|json|ini|cfg|conf|ya?ml|toml|xml|nfo|bat|cmd|ps1|sh|py|js|css|html?)$/i;
const EDITABLE_IMAGE_RE = /\.(png|jpe?g|webp|bmp)$/i; // what the screenshot editor takes
const kindOf = (p) => (IMAGE_RE.test(p) ? "image" : AUDIO_RE.test(p) ? "audio" : VIDEO_RE.test(p) ? "video" : TEXT_RE.test(p) ? "text" : null);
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

let current = null; // "image" | "audio" | "video"
const views = { image: $("v-image"), audio: $("v-audio"), video: $("v-video"), text: $("v-text") };
function show(kind) {
  if (current && current !== kind) { audio.stop(); video.stop(); text.stop(); }
  current = kind;
  for (const [k, el] of Object.entries(views)) el.hidden = k !== kind;
}

async function openPaths(paths) {
  paths = (paths || []).filter(Boolean);
  if (!paths.length) return;
  const kind = kindOf(paths[0]);
  if (!kind) return toast("Can't open this kind of file");
  show(kind);
  if (kind === "image") await image.open(paths[0]);
  else if (kind === "audio") await audio.openMany(paths);
  else if (kind === "text") await text.open(paths[0]);
  else await video.open(paths[0]);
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
  let lvl = [], caps = [];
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

  function setMode(f) {
    folder = f;
    root.classList.toggle("single", !f);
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
      if (auto && !rep) { au.pause(); au.currentTime = 0; }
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
    const bw = 3, step = 4, n = Math.max(1, Math.floor(w / step));
    for (let k = 0; k < n; k++) {
      let v = 0.08;
      if (e.length) {
        const a = Math.floor((k / n) * e.length), b = Math.max(a + 1, Math.floor(((k + 1) / n) * e.length));
        let m = 0;
        for (let i = a; i < b; i++) m = Math.max(m, e[i]);
        v = Math.max(0.08, m / 255);
      }
      const bh = Math.max(2, v * (h - 6));
      x.fillStyle = k / n < pos ? "#3dbfb2" : "#3a3a3d";
      x.beginPath(); x.roundRect(k * step, (h - bh) / 2, bw, bh, 1); x.fill();
    }
    x.fillStyle = "#e8e8ea";
    x.fillRect(Math.round(pos * w) - 1, 0, 2, h);
  }
  // Frequency spectrum: 64 log-spaced bands (40 Hz to 16 kHz) with falling peak caps.
  const bandsNow = new Float32Array(64);
  function drawViz() {
    const c = $("viz");
    if (!c.offsetWidth) return;
    const dpr = devicePixelRatio || 1, w = c.offsetWidth, h = c.offsetHeight;
    if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
    const x = c.getContext("2d");
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.clearRect(0, 0, w, h);
    const n = bandsNow.length;
    if (lvl.length !== n) { lvl = new Array(n).fill(0); caps = new Array(n).fill(0); }
    const playing = !au.paused && !au.ended;
    if (playing) specAt(au.currentTime, bandsNow); else bandsNow.fill(0);
    const pad = 12, gap = Math.max(1, Math.min(3, w / 160)), bw = (w - pad * 2 - gap * (n - 1)) / n, top = 14, base = h - 14;
    for (let k = 0; k < n; k++) {
      const target = bandsNow[k];
      lvl[k] += (target - lvl[k]) * (target > lvl[k] ? 0.55 : 0.14);
      caps[k] = Math.max(lvl[k], caps[k] - 0.012);
      const bh = Math.max(2, lvl[k] * (base - top)), xx = pad + k * (bw + gap);
      x.fillStyle = `rgba(61,191,178,${0.4 + lvl[k] * 0.6})`;
      x.beginPath(); x.roundRect(xx, base - bh, bw, bh, Math.min(2, bw / 2)); x.fill();
      if (caps[k] > 0.03) { x.fillStyle = "rgba(232,232,234,.75)"; x.fillRect(xx, base - caps[k] * (base - top) - 3, bw, 2); }
    }
  }
  function tick() {
    if (current !== "audio") return;
    drawViz();
    const dur = au.duration || cur()?.duration || 0;
    $("acur").textContent = fmt(au.currentTime);
    if (dur && $("adur").textContent !== fmt(dur)) $("adur").textContent = fmt(dur);
    drawWave();
  }
  (function loop() { tick(); requestAnimationFrame(loop); })();

  // ---- controls
  function syncPlay() {
    put("aplay", au.paused ? "play" : "pause", 18);
    root.classList.toggle("playing", !au.paused);
  }
  au.onplay = au.onpause = syncPlay;
  au.onended = () => { if (rep) { au.currentTime = 0; au.play(); } else next(1, true); };
  au.onerror = () => toast("Can't play this file");
  au.onloadedmetadata = () => { const t = cur(); if (t && !t.duration && au.duration) { t.duration = au.duration; refreshRow(t); } fillNow(); };
  function setVol(v, save = true) {
    $("avol").value = v; setP($("avol"));
    au.volume = v / 100;
    muted = false; au.muted = false;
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
  $("arep").onclick = () => { rep = !rep; $("arep").classList.toggle("on", rep); };
  $("avol").oninput = (e) => setVol(+e.target.value);
  $("amute").onclick = () => { muted = !muted; au.muted = muted; put("amute", muted ? "mute" : "vol", 17); $("amute").classList.toggle("on", muted); };
  $("alist").onclick = togglePlaylist;
  $("wavewrap").onclick = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const dur = au.duration || cur()?.duration || 0;
    if (dur) au.currentTime = clamp((e.clientX - r.left) / r.width, 0, 1) * dur;
  };

  // ---- the divider between the cover/visualizer column and the playlist
  const top = $("audtop"), split = $("splitter");
  const setSide = (px, save = true) => { top.style.setProperty("--side", px + "px"); if (save) localStorage.setItem("viewerSide", String(px)); };
  const savedSide = parseFloat(localStorage.getItem("viewerSide"));
  if (Number.isFinite(savedSide)) setSide(clamp(savedSide, 140, 420), false);
  let dragSide = null;
  split.addEventListener("pointerdown", (e) => { dragSide = { x: e.clientX, w: $("coverside").getBoundingClientRect().width }; split.setPointerCapture(e.pointerId); split.classList.add("drag"); });
  split.addEventListener("pointermove", (e) => {
    if (!dragSide) return;
    setSide(Math.round(clamp(dragSide.w + e.clientX - dragSide.x, 140, Math.min(420, top.clientWidth - 260))));
  });
  split.addEventListener("pointerup", () => { dragSide = null; split.classList.remove("drag"); });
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
  function stop() { au.pause(); }
  return { openMany, drop, key, stop };
})();

// ============================================================ VIDEO
const video = (() => {
  const v = $("vid"), wrap = $("vwrap"), stage = $("vstage");
  let path = "", idleT, speedI = 0;
  const SPEEDS = [1, 1.5, 2, 0.5];

  function open(p) {
    path = p;
    $("vmsg").hidden = true;
    v.src = convertFileSrc(p);
    v.playbackRate = SPEEDS[speedI];
    $("vname").textContent = fileName(p);
    $("vedit").hidden = false;
    setTitle(fileName(p));
    sync();
    v.play().catch(() => {});
  }
  function stop() { v.pause(); }
  function sync() {
    const dur = v.duration || 0;
    $("vtime").innerHTML = `${fmt(v.currentTime)} <span class="d">/ ${fmt(dur)}</span>`;
    if (dur && !seeking) { $("vrange").value = (v.currentTime / dur) * 1000; setP($("vrange")); }
  }
  function wake() {
    wrap.classList.remove("idle");
    clearTimeout(idleT);
    if (!v.paused) idleT = setTimeout(() => wrap.classList.add("idle"), 2200);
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
  const fullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : wrap.requestFullscreen().catch(() => {}));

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
  $("vedit").onclick = () => editInApp(path);
  $("vm-edit").onclick = () => editInApp(path);
  $("vm-ext").onclick = () => invoke("open_path", { path });
  $("speed").onclick = () => { speedI = (speedI + 1) % SPEEDS.length; v.playbackRate = SPEEDS[speedI]; $("speed").textContent = SPEEDS[speedI] + "×"; $("speed").classList.toggle("on", SPEEDS[speedI] !== 1); };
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
  }
  return { open, stop, key };
})();

// ============================================================ TEXT
// A small plain-text editor (modelled on Notepad): opens ready to type in, keeps the file's encoding and line endings,
// keeps unsaved edits as a draft so closing never asks "Save changes?", and offers find, word wrap, line numbers and zoom.
const text = (() => {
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
    $("titlebar").classList.toggle("mod", d);
    $("tmeta").textContent = d ? "Unsaved changes" : fmtSize(size);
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

  async function open(p) {
    if (loaded && p !== path) flushDraft();
    loaded = false;
    path = p;
    $("tmsg").hidden = true;
    $("trestore").hidden = true;
    $("tname").textContent = fileName(p);
    setTitle(fileName(p));
    let f;
    try { f = await invoke("read_text", { path: p }); }
    catch (e) {
      ed.value = ""; ed.disabled = true; mirror.textContent = ""; gut.textContent = "";
      $("tmsg-t").textContent = String(e);
      $("tmsg").hidden = false;
      return;
    }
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
    try {
      const r = await invoke("write_text", { path, text: ed.value, encoding, eol });
      saved = ed.value; encoding = r.encoding; size = r.size;
      $("tenc").textContent = { "utf-8": "UTF-8", "utf-8-bom": "UTF-8 with BOM", "utf-16le": "UTF-16 LE", "utf-16be": "UTF-16 BE", "windows-1252": "ANSI" }[encoding] || encoding;
      try { localStorage.removeItem(draftKey(path)); } catch {}
      $("trestore").hidden = true;
      render();
      toast("Saved");
    } catch (e) { toast(String(e)); }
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
  $("tsave").innerHTML = ico("save", 15) + '<span style="margin-left:6px;font-size:12px">Save</span>';
  $("tsave").style.cssText = "width:auto;padding:0 10px";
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
  $("tcopy").onclick = () => { navigator.clipboard?.writeText(ed.value).then(() => toast("Copied")).catch(() => {}); };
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
  window.addEventListener("beforeunload", flushDraft);
  document.addEventListener("visibilitychange", () => { if (document.hidden) flushDraft(); });

  function key(e) {
    const k = e.key, ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && (k === "f" || k === "F")) { e.preventDefault(); openFind(); }
    else if (ctrl && (k === "s" || k === "S")) { e.preventDefault(); save(); }
    else if (ctrl && k === "0") { e.preventDefault(); zoom(0); }
    else if (ctrl && (k === "=" || k === "+")) { e.preventDefault(); zoom(1); }
    else if (ctrl && k === "-") { e.preventDefault(); zoom(-1); }
    else if (e.altKey && (k === "z" || k === "Z")) { e.preventDefault(); setWrap(!wrap); }
    else if (k === "F3") { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
  }
  function stop() { flushDraft(); }
  return { open, key, stop, flushDraft, save };
})();

// ============================================================ window-level wiring
// Own title bar: window buttons + always-on-top pin (remembered across viewers).
{
  const win = getCurrentWindow();
  const setPin = (on) => { $("wpin").classList.toggle("on", on); win.setAlwaysOnTop(on).catch(() => {}); localStorage.setItem("viewerOnTop", on ? "1" : "0"); };
  const togglePin = () => setPin(!$("wpin").classList.contains("on"));
  $("wpin").onclick = togglePin;
  $("wmin").onclick = () => win.minimize();
  $("wmax").onclick = () => win.toggleMaximize();
  $("wclose").onclick = () => { text.flushDraft(); win.close(); };
  $("titlebar").addEventListener("dblclick", (e) => { if (!e.target.closest("button")) win.toggleMaximize(); });
  if (localStorage.getItem("viewerOnTop") === "1") setPin(true);
  document.addEventListener("keydown", (e) => { if (e.ctrlKey && (e.key === "t" || e.key === "T")) { e.preventDefault(); togglePin(); } });
}

document.addEventListener("keydown", (e) => {
  if (current === "text") return text.key(e);
  if (e.target.tagName === "INPUT" && e.target.type !== "range") return;
  if (current === "image") image.key(e);
  else if (current === "audio") audio.key(e);
  else if (current === "video") video.key(e);
});
document.addEventListener("contextmenu", (e) => { if (!e.target.closest("#queue, #ted, #tq")) e.preventDefault(); });

// Dropped files (the webview reports real paths): audio dropped on the player may build a playlist, anything else opens.
getCurrentWebview().onDragDropEvent((ev) => {
  const t = ev.payload.type;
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
invoke("viewer_initial").then((p) => p && openPaths(p));
