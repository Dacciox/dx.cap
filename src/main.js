const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { open } = window.__TAURI__.dialog;
const { revealItemInDir } = window.__TAURI__.opener;
const { getCurrentWebview } = window.__TAURI__.webview;

const $ = (id) => document.getElementById(id);
const app = $("app"), video = $("video"), timeline = $("timeline");

const state = {
  probe: null,
  inPt: 0,
  outPt: 0,
  targetMb: localStorage.getItem("targetMb") ?? "20", // "" = original
  busy: false,
  previewStage: 0, // 0 original, 1 remuxed copy, 2 converted copy
  gpuName: null,
};

// ------------------------------------------------------------ helpers
function fmt(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60), s = t - m * 60;
  const h = Math.floor(m / 60);
  const ss = s.toFixed(2).padStart(5, "0");
  return h ? `${h}:${String(m % 60).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
function fmtShort(t) {
  t = Math.max(0, Math.round(t));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}
function fmtMb(mb) {
  return mb >= 100 ? `${mb.toFixed(0)} MB` : mb >= 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`;
}
const dur = () => state.probe?.duration || 0;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const frame = () => 1 / (state.probe?.fps || 30);
const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fileName = (p) => p.split(/[\\/]/).pop();

// ------------------------------------------------------------ loading
const VIDEO_EXT = ["mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "mts", "m2ts", "flv", "wmv", "3gp"];

async function pickFile() {
  if (state.busy) return;
  const path = await open({ multiple: false, filters: [{ name: "Video", extensions: VIDEO_EXT }] });
  if (path) load(path);
}

async function load(path) {
  if (state.busy) return;
  try {
    const p = await invoke("probe", { path });
    state.probe = p;
    state.inPt = 0;
    state.outPt = p.duration;
    state.previewStage = 0;
    $("play-btn").textContent = "▶";
    $("file-name").textContent = fileName(path);
    $("file-name").title = path;
    const fps = Math.round(p.fps * 100) / 100;
    $("file-meta").innerHTML = [`${p.width}×${p.height}`, `${fps} fps`, escapeHtml(p.vcodec.toUpperCase()), fmtShort(p.duration), `<b>${fmtMb(p.size_bytes / 1e6)}</b>`]
      .map((x) => `<span>${x}</span>`).join("");
    $("t-dur").textContent = fmt(p.duration);
    $("preview-note").hidden = true;
    app.classList.remove("empty");
    setStatus("idle");
    renderTimeline();
    syncAudioOpts();
    updatePlan();
    if (NATIVE.includes(p.vcodec)) {
      video.src = convertFileSrc(path);
      video.load();
    } else {
      video.removeAttribute("src");
      usePreview(false); // e.g. HEVC: the built-in player can't decode it, convert right away
    }
  } catch (e) {
    app.classList.add("empty");
    const t = document.querySelector(".drop-title");
    t.textContent = String(e);
    setTimeout(() => (t.textContent = "Drop a video here"), 4000);
  }
}

// Codecs the built-in (Chromium) player decodes. Anything else gets a converted preview.
const NATIVE = ["h264", "vp8", "vp9", "av1"];

async function usePreview(remux) {
  const probe = state.probe;
  state.previewStage = remux ? 1 : 2;
  $("preview-note").hidden = false;
  $("preview-note").textContent = remux ? "Preparing preview…" : "Converting preview…";
  setBusy(true, false);
  try {
    const prev = await invoke("make_preview", { probe, remux });
    if (state.probe !== probe) return; // another file was opened meanwhile
    const t = video.currentTime || 0;
    video.src = convertFileSrc(prev);
    video.load();
    video.currentTime = t;
    if (remux) $("preview-note").hidden = true; // full quality, nothing to mention
    else $("preview-note").textContent = "Converted preview · export uses the original";
  } catch (e) {
    if (state.probe === probe) $("preview-note").textContent = "Preview unavailable · you can still set start/end on the timeline";
  } finally {
    setBusy(false, false);
    setStatus("idle");
  }
}

// If the player can't open the original, first try a quick lossless remux, then a conversion.
video.addEventListener("error", () => {
  if (!state.probe || state.busy || !video.getAttribute("src")) return;
  if (state.previewStage === 0) usePreview(state.probe.vcodec !== "h264" ? false : true);
  else if (state.previewStage === 1) usePreview(false);
  else $("preview-note").textContent = "Preview unavailable · you can still set start/end on the timeline";
});

// ------------------------------------------------------------ timeline
function renderTimeline() {
  const d = dur() || 1;
  const pct = (t) => `${(t / d) * 100}%`;
  $("h-in").style.left = pct(state.inPt);
  $("h-out").style.left = pct(state.outPt);
  $("sel").style.left = pct(state.inPt);
  $("sel").style.width = `${((state.outPt - state.inPt) / d) * 100}%`;
  $("playhead").style.left = pct(video.currentTime || 0);
  $("t-now").textContent = fmt(video.currentTime);
  $("sel-len").textContent = fmt(state.outPt - state.inPt);
  // Hide the length label when the selection is too narrow to hold it.
  $("sel-len").style.visibility = $("sel").offsetWidth > $("sel-len").offsetWidth + 16 ? "visible" : "hidden";
}

function timeAt(clientX) {
  const r = timeline.getBoundingClientRect();
  return clamp((clientX - r.left) / r.width, 0, 1) * dur();
}

function seek(t) {
  video.currentTime = clamp(t, 0, dur());
  renderTimeline();
}

let drag = null;
let scrubSound = false, scrubTimer = null, lastScrub = 0;

// Play a short slice of audio at the new position while dragging (only when paused).
function scrubAudio() {
  if (!scrubSound || video.muted || video.volume === 0) return;
  const now = performance.now();
  if (now - lastScrub < 90) return;
  lastScrub = now;
  video.play().catch(() => {});
  clearTimeout(scrubTimer);
  scrubTimer = setTimeout(() => video.pause(), 80);
}

timeline.addEventListener("pointerdown", (e) => {
  if (!state.probe) return;
  scrubSound = video.paused;
  drag = e.target.id === "h-in" ? "in" : e.target.id === "h-out" ? "out" : "seek";
  timeline.setPointerCapture(e.pointerId);
  onDrag(e);
});
timeline.addEventListener("pointermove", (e) => drag && onDrag(e));
timeline.addEventListener("pointerup", () => {
  if (drag === "in" || drag === "out") updatePlan();
  drag = null;
  if (scrubSound) {
    clearTimeout(scrubTimer);
    const t = video.currentTime;
    video.pause();
    video.currentTime = t;
  }
  scrubSound = false;
});

// Smallest selection: the width of both handles, so they can never overlap.
function minGap() {
  const w = timeline.getBoundingClientRect().width || 1;
  return Math.max(0.1, (26 / w) * dur());
}

function onDrag(e) {
  const t = timeAt(e.clientX);
  if (drag === "in") {
    state.inPt = clamp(t, 0, state.outPt - minGap());
    seek(state.inPt);
  } else if (drag === "out") {
    state.outPt = clamp(t, state.inPt + minGap(), dur());
    seek(state.outPt);
  } else {
    seek(t);
  }
  scrubAudio();
}

function setIn() {
  if (!state.probe) return;
  state.inPt = clamp(video.currentTime, 0, state.outPt - minGap());
  renderTimeline();
  updatePlan();
}
function setOut() {
  if (!state.probe) return;
  state.outPt = clamp(video.currentTime, state.inPt + minGap(), dur());
  renderTimeline();
  updatePlan();
}

// Stop at the end point when playing through the selection.
let lastTime = 0;
video.addEventListener("timeupdate", () => {
  if (!drag && !video.paused && lastTime < state.outPt && video.currentTime >= state.outPt) {
    video.pause();
    video.currentTime = state.outPt;
  }
  lastTime = video.currentTime;
  renderTimeline();
});
video.addEventListener("play", () => { if (!scrubSound) $("play-btn").textContent = "❚❚"; });
video.addEventListener("pause", () => { if (!scrubSound) $("play-btn").textContent = "▶"; });
window.addEventListener("resize", renderTimeline);

// Smooth playhead while playing.
(function tick() {
  if (!video.paused) renderTimeline();
  requestAnimationFrame(tick);
})();

function togglePlay() {
  if (!state.probe) return;
  if (video.paused) {
    // Playing from the end of the selection starts again from its beginning.
    if (Math.abs(video.currentTime - state.outPt) < 0.05) video.currentTime = state.inPt;
    video.play();
  } else video.pause();
}

$("play-btn").onclick = togglePlay;
$("in-btn").onclick = setIn;
$("out-btn").onclick = setOut;
video.onclick = togglePlay;

// ------------------------------------------------------------ preview volume
const volEl = $("volume");
video.volume = Number(localStorage.getItem("volume") ?? 0.5);
video.muted = localStorage.getItem("muted") === "1";
function saveVolume() {
  localStorage.setItem("volume", video.volume);
  localStorage.setItem("muted", video.muted ? "1" : "0");
  renderVolume();
}
function renderVolume() {
  const v = video.muted ? 0 : video.volume;
  volEl.value = v;
  $("vol-pct").textContent = `${Math.round(v * 100)}%`;
  $("vol-btn").textContent = v === 0 ? "🔇" : v < 0.5 ? "🔉" : "🔊";
}
volEl.addEventListener("input", () => {
  video.volume = Number(volEl.value);
  video.muted = video.volume === 0;
  saveVolume();
});
function toggleMute() {
  if (video.volume === 0) video.volume = 0.5;
  video.muted = !video.muted;
  saveVolume();
}
function nudgeVolume(d) {
  video.muted = false;
  video.volume = clamp(Math.round((video.volume + d) * 100) / 100, 0, 1);
  saveVolume();
}
$("vol-btn").onclick = toggleMute;
renderVolume();

// ------------------------------------------------------------ size + options
function renderPresets() {
  let matched = false;
  document.querySelectorAll("#presets button").forEach((b) => {
    const on = b.dataset.mb === state.targetMb;
    matched ||= on;
    b.classList.toggle("active", on);
  });
  $("custom").classList.toggle("active", !matched);
  if (!matched && document.activeElement !== $("custom-mb")) $("custom-mb").value = state.targetMb;
}

document.querySelectorAll("#presets button").forEach((b) => {
  b.onclick = () => {
    state.targetMb = b.dataset.mb;
    $("custom-mb").value = "";
    saveAndPlan();
  };
});
$("custom-mb").addEventListener("input", (e) => {
  const v = e.target.value.trim();
  if (v && Number(v) > 0) {
    state.targetMb = String(Number(v));
    saveAndPlan();
  }
});

function saveAndPlan() {
  localStorage.setItem("targetMb", state.targetMb);
  renderPresets();
  updatePlan();
}

// Remembered toggles.
for (const [id, def] of [["gpu", true], ["copy", true], ["normalize", false], ["delorig", false]]) {
  const v = localStorage.getItem(id);
  $(id).checked = v === null ? def : v === "1";
  $(id).addEventListener("change", () => localStorage.setItem(id, $(id).checked ? "1" : "0"));
}
function syncAudioOpts() {
  const off = $("mute").checked || (state.probe && !state.probe.has_audio);
  $("normalize").disabled = !!off;
  $("norm-label").classList.toggle("disabled", !!off);
}
$("exact").onchange = updatePlan;
$("mute").onchange = () => (syncAudioOpts(), updatePlan());
$("normalize").addEventListener("change", updatePlan);
$("gpu").addEventListener("change", updatePlan);

invoke("detect_gpu").then((name) => {
  state.gpuName = name;
  $("gpu-label").title = name
    ? `Use your ${name} graphics card's video encoder. Several times faster.`
    : "No supported GPU encoder found on this PC.";
  $("gpu").disabled = !name;
  $("gpu-label").classList.toggle("disabled", !name);
  if (!name) $("gpu").checked = false;
  updatePlan();
});

const useGpu = () => $("gpu").checked && !!state.gpuName;

function job() {
  return {
    start: state.inPt,
    end: state.outPt,
    target_mb: state.targetMb === "" ? null : Number(state.targetMb),
    exact: $("exact").checked,
    mute: $("mute").checked,
    gpu: useGpu(),
    normalize: $("normalize").checked && !$("normalize").disabled,
  };
}

let planOk = false;
async function updatePlan() {
  if (!state.probe) return;
  try {
    const p = await invoke("plan", { job: job(), probe: state.probe });
    const codec = `H.264${useGpu() ? ` · ${state.gpuName} GPU` : ""}`;
    $("est-src").textContent = fmtMb(p.src_est_mb);
    if (p.mode === "copy") {
      $("est-out").textContent = `~${fmtMb(p.est_mb)}`;
      $("est-spec").innerHTML = `original quality<br>no re-encode`;
    } else if (p.mode === "reencode") {
      $("est-out").textContent = "varies";
      $("est-spec").innerHTML = `${p.width}×${p.height} · ${Math.round(p.fps)} fps<br>high quality · ${codec}`;
    } else {
      $("est-out").textContent = `≤ ${Number(state.targetMb)} MB`;
      $("est-spec").innerHTML = `${p.width}×${p.height} · ${Math.round(p.fps)} fps<br>${p.video_kbps.toLocaleString("en-US")} kbps · ${codec}`;
    }
    $("est").title = p.summary;
    $("est").hidden = false;
    $("plan-err").hidden = true;
    planOk = true;
  } catch (e) {
    $("est").hidden = true;
    $("plan-err").hidden = false;
    $("plan-err").textContent = String(e);
    planOk = false;
  }
  renderExportBtn();
}

// ------------------------------------------------------------ status + export
let exportStart = 0;

function setStatus(kind, opts = {}) {
  const st = $("status");
  st.className = `panel ${kind}`;
  $("stage").textContent = opts.stage ?? "";
  $("eta").textContent = opts.eta ?? "";
  $("pct").textContent = opts.pct != null ? `${Math.floor(opts.pct * 100)}%` : "";
  $("pfill").style.width = `${(opts.fill ?? 0) * 100}%`;
  const link = $("status-link");
  link.textContent = opts.link ?? "";
  link.onclick = opts.onLink ?? null;
  $("details").hidden = true;
  if (kind === "idle") {
    $("stage").textContent = state.probe ? "Ready" : "";
    $("eta").textContent = state.probe ? "saves next to the original" : "";
    $("eta").style.marginLeft = "auto";
  } else {
    $("eta").style.marginLeft = "";
  }
}

function renderExportBtn() {
  const b = $("export-btn");
  if (state.busy) {
    b.classList.add("cancel");
    b.innerHTML = "Cancel";
    b.disabled = false;
  } else {
    b.classList.remove("cancel");
    b.innerHTML = "Export";
    b.disabled = !planOk || !state.probe;
  }
}

function setBusy(b, exporting = true) {
  state.busy = b;
  $("close-btn").style.visibility = b ? "hidden" : "";
  $("snap-btn").disabled = b;
  if (exporting) renderExportBtn();
  else $("export-btn").disabled = b || !planOk;
}

listen("progress", ({ payload }) => {
  if (!state.busy) return;
  const pct = payload.pct;
  let eta = "";
  const elapsed = (Date.now() - exportStart) / 1000;
  if (pct > 0.03 && elapsed > 2) eta = `~${fmtShort((elapsed / pct) * (1 - pct))} left`;
  setStatus("busy", { stage: payload.stage, eta, pct, fill: pct });
});

async function doExport() {
  if (state.busy) return;
  if (!state.probe || !planOk) return;
  video.pause();
  exportStart = Date.now();
  setBusy(true);
  setStatus("busy", { stage: "Starting…", pct: 0, fill: 0 });
  try {
    const out = await invoke("export", { job: job(), probe: state.probe });
    let note = "";
    if ($("copy").checked) {
      try {
        await invoke("copy_file_to_clipboard", { path: out.path });
        note = " · copied";
      } catch (e) {
        note = " · couldn't copy";
      }
    }
    if ($("delorig").checked && out.size_bytes > 0 && out.path !== state.probe.path) {
      const orig = state.probe.path;
      // Let go of the file before moving it.
      video.pause();
      video.removeAttribute("src");
      video.load();
      try {
        await invoke("recycle_file", { path: orig });
        note += " · original in Recycle Bin";
        setBusy(false);
        await load(out.path); // keep working on the exported clip
      } catch (e) {
        note += ` · original kept (${e})`;
        video.src = convertFileSrc(orig);
        video.load();
      }
    }
    setStatus("ok", {
      stage: `✓ Saved ${fileName(out.path)} · ${fmtMb(out.size_bytes / 1e6)}${note}`,
      fill: 1,
      link: "Show in folder",
      onLink: () => revealItemInDir(out.path),
    });
    $("stage").title = out.path;
  } catch (e) {
    const msg = String(e);
    if (msg === "Cancelled") {
      setStatus("idle");
      $("stage").textContent = "Cancelled";
    } else {
      const first = msg.split("\n").filter(Boolean).pop() || msg;
      setStatus("error", {
        stage: `✕ Failed: ${first}`,
        fill: Math.max(0.04, parseFloat($("pfill").style.width) / 100 || 0.04),
        link: "Details",
        onLink: (ev) => {
          ev.stopPropagation();
          $("details").hidden = !$("details").hidden;
        },
      });
      $("details").textContent = msg;
    }
  } finally {
    setBusy(false);
  }
}

document.addEventListener("click", (e) => {
  if (!$("details").hidden && !$("details").contains(e.target)) $("details").hidden = true;
});

async function takeSnapshot() {
  if (!state.probe || state.busy || state.snapping) return;
  state.snapping = true;
  const btn = $("snap-btn");
  btn.classList.add("flash");
  try {
    const path = await invoke("snapshot", { path: state.probe.path, t: video.currentTime || 0 });
    let note = "";
    if ($("copy").checked) {
      try {
        await invoke("copy_file_to_clipboard", { path });
        note = " · copied";
      } catch (e) {}
    }
    setStatus("ok", { stage: `✓ Snapshot saved ${fileName(path)}${note}`, fill: 1, link: "Show in folder", onLink: () => revealItemInDir(path) });
    $("stage").title = path;
  } catch (e) {
    setStatus("error", { stage: `✕ Snapshot failed: ${e}`, fill: 0.04 });
  } finally {
    state.snapping = false;
    setTimeout(() => btn.classList.remove("flash"), 150);
  }
}
$("snap-btn").onclick = takeSnapshot;

$("export-btn").onclick = () => (state.busy ? invoke("cancel") : doExport());
$("open-btn").onclick = pickFile;
function setInfoHidden(h) {
  $("player-wrap").classList.toggle("info-hidden", h);
  localStorage.setItem("infoHidden", h ? "1" : "");
}
setInfoHidden(!!localStorage.getItem("infoHidden"));
$("info-hide").onclick = () => setInfoHidden(true);
$("info-btn").onclick = () => setInfoHidden(false);

$("close-btn").onclick = () => {
  if (state.busy) return;
  video.pause();
  video.removeAttribute("src");
  video.load();
  $("play-btn").textContent = "▶";
  state.probe = null;
  setStatus("idle");
  app.classList.add("empty");
  refreshLibrary();
};

// ------------------------------------------------------------ keyboard
document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" && e.target.type === "number") {
    if (e.key === "Enter") e.target.blur();
    return;
  }
  if (e.ctrlKey && e.key.toLowerCase() === "o") return e.preventDefault(), pickFile();
  if (!state.probe) return;
  const step = e.shiftKey ? 1 : frame();
  switch (e.key) {
    case " ": e.preventDefault(); togglePlay(); break;
    case "i": case "I": setIn(); break;
    case "o": case "O": setOut(); break;
    case "ArrowLeft": e.preventDefault(); video.pause(); seek(video.currentTime - step); break;
    case "ArrowRight": e.preventDefault(); video.pause(); seek(video.currentTime + step); break;
    case "m": case "M": toggleMute(); break;
    case "s": case "S": if (!e.ctrlKey) takeSnapshot(); break;
    case "ArrowUp": e.preventDefault(); nudgeVolume(0.05); break;
    case "ArrowDown": e.preventDefault(); nudgeVolume(-0.05); break;
    case "Home": seek(state.inPt); break;
    case "End": seek(state.outPt); break;
    case "Enter": if (e.ctrlKey) doExport(); break;
    case "Escape": if (state.busy) invoke("cancel"); break;
  }
});

// ------------------------------------------------------------ drag & drop
getCurrentWebview().onDragDropEvent((ev) => {
  const t = ev.payload.type;
  if (t === "enter" || t === "over") app.classList.add("dragover");
  else app.classList.remove("dragover");
  if (t === "drop" && ev.payload.paths?.length) load(ev.payload.paths[0]);
});

// ------------------------------------------------------------ open from Explorer
listen("open-file", ({ payload }) => {
  if (state.busy) return;
  load(payload);
});
invoke("initial_file").then((p) => p && load(p));

// ------------------------------------------------------------ right-click menu toggle
async function renderCtxMenu(st) {
  st ??= await invoke("context_menu_status");
  $("ctx-menu").hidden = !st.supported;
  $("ctx-toggle").checked = st.enabled;
  $("ctx-note").textContent = st.stale
    ? "The menu entry points to an old location of this app. Tick the box to update it."
    : st.enabled
      ? "On Windows 11 it's under “Show more options”. If you move this app, tick it again."
      : "";
}
$("ctx-toggle").onchange = async (e) => {
  try {
    renderCtxMenu(await invoke("set_context_menu", { enable: e.target.checked }));
  } catch (err) {
    $("ctx-note").textContent = String(err);
  }
};
renderCtxMenu();

// ------------------------------------------------------------ clip library (start screen)
const lib = {
  root: localStorage.getItem("libFolder") || "",
  all: [],
  shown: [],
  rendered: 0,
  queue: [],
  running: 0,
  gen: 0,
};
const LIB_PAGE = 120;

function fmtDate(ms) {
  const d = new Date(ms), now = new Date();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return `Today ${time}`;
  if (diff === 1) return `Yesterday ${time}`;
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}

async function chooseLibFolder() {
  const dir = await open({ directory: true, multiple: false, defaultPath: lib.root || undefined });
  if (!dir) return;
  lib.root = dir;
  localStorage.setItem("libFolder", dir);
  localStorage.removeItem("libSub");
  $("lib-search").value = "";
  refreshLibrary();
}

async function refreshLibrary() {
  const has = !!lib.root;
  $("library").classList.toggle("has-folder", has);
  for (const id of ["lib-search", "lib-refresh"]) $(id).hidden = !has;
  $("lib-pick").textContent = has ? "Change folder…" : "Choose folder…";
  $("lib-path").textContent = lib.root;
  $("lib-path").title = lib.root;
  if (!has) return;
  const gen = ++lib.gen;
  if (!lib.all.length) $("lib-grid").innerHTML = '<div class="lib-msg">Loading clips…</div>';
  try {
    const list = await invoke("list_videos", { folder: lib.root });
    if (gen !== lib.gen) return;
    const sig = (l) => l.length + "|" + l.map((e) => e.path + e.mtime).join("|");
    if (lib.all.length && sig(list) === sig(lib.all) && $("lib-grid").querySelector(".clip")) return;
    lib.all = list;
  } catch (err) {
    lib.all = [];
    $("lib-grid").innerHTML = `<div class="lib-msg">${escapeHtml(String(err))}</div>`;
    $("lib-count").textContent = "";
    $("lib-folder").hidden = true;
    return;
  }
  renderFolderSelect();
  filterLibrary();
}

function renderFolderSelect() {
  const subs = [...new Set(lib.all.map((e) => e.folder))].sort((a, b) => a.localeCompare(b));
  const sel = $("lib-folder");
  sel.hidden = subs.length < 2;
  const cur = localStorage.getItem("libSub") ?? "*";
  sel.innerHTML = `<option value="*">All folders</option>` +
    subs.map((f) => `<option value="${escapeHtml(f)}">${f ? escapeHtml(f) : "(top folder)"}</option>`).join("");
  sel.value = subs.includes(cur) ? cur : "*";
}

function filterLibrary() {
  const q = $("lib-search").value.trim().toLowerCase();
  const sub = $("lib-folder").hidden ? "*" : $("lib-folder").value;
  lib.shown = lib.all.filter((e) => (sub === "*" || e.folder === sub) && (!q || e.name.toLowerCase().includes(q)));
  $("lib-count").textContent = `${lib.shown.length}${lib.shown.length !== lib.all.length ? ` of ${lib.all.length}` : ""} video${lib.all.length === 1 ? "" : "s"}`;
  const grid = $("lib-grid");
  grid.innerHTML = "";
  grid.scrollTop = 0;
  lib.rendered = 0;
  lib.queue = [];
  if (!lib.shown.length) {
    grid.innerHTML = `<div class="lib-msg">${lib.all.length ? "No clips match." : "No videos in this folder yet."}</div>`;
    return;
  }
  renderMoreClips();
}

const thumbObserver = new IntersectionObserver((entries) => {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    thumbObserver.unobserve(en.target);
    if (en.target.id === "lib-more") renderMoreClips();
    else queueThumb(en.target);
  }
}, { root: $("lib-grid"), rootMargin: "300px" });

function renderMoreClips() {
  const grid = $("lib-grid");
  $("lib-more")?.remove();
  const frag = document.createDocumentFragment();
  for (const e of lib.shown.slice(lib.rendered, lib.rendered + LIB_PAGE)) {
    const c = document.createElement("div");
    c.className = "clip";
    c.title = e.path;
    c.dataset.path = e.path;
    c.innerHTML = `<div class="th"><img alt="" /><span class="d num"></span></div>
      <div class="nm">${escapeHtml(e.name)}</div>
      <div class="mt"><span class="num">${fmtDate(e.mtime)}</span><span>·</span><span class="num">${fmtMb(e.size_bytes / 1e6)}</span>${
        e.folder ? `<span>·</span><span class="f">${escapeHtml(e.folder)}</span>` : ""}</div>`;
    c.onclick = () => load(e.path);
    frag.appendChild(c);
    thumbObserver.observe(c);
  }
  lib.rendered += LIB_PAGE;
  grid.appendChild(frag);
  if (lib.rendered < lib.shown.length) {
    const more = document.createElement("div");
    more.id = "lib-more";
    more.className = "lib-msg";
    more.textContent = "Loading more…";
    grid.appendChild(more);
    thumbObserver.observe(more);
  }
}

function queueThumb(card) {
  lib.queue.push(card);
  pumpThumbs();
}

function pumpThumbs() {
  while (lib.running < 3 && lib.queue.length) {
    const card = lib.queue.shift();
    if (!card.isConnected) continue;
    lib.running++;
    invoke("thumbnail", { path: card.dataset.path })
      .then((t) => {
        if (t.duration) card.querySelector(".d").textContent = fmtShort(t.duration);
        if (t.path) {
          const img = card.querySelector("img");
          img.onload = () => img.classList.add("ok");
          img.src = convertFileSrc(t.path);
        }
      })
      .catch(() => {})
      .finally(() => {
        lib.running--;
        pumpThumbs();
      });
  }
}

$("lib-pick").onclick = chooseLibFolder;
$("lib-pick2").onclick = chooseLibFolder;
$("lib-refresh").onclick = refreshLibrary;
$("lib-search").oninput = filterLibrary;
$("lib-folder").onchange = (e) => {
  localStorage.setItem("libSub", e.target.value);
  filterLibrary();
};
// Pick up newly recorded clips when coming back to the window.
window.addEventListener("focus", () => {
  if (app.classList.contains("empty") && lib.root) refreshLibrary();
});
refreshLibrary();

renderPresets();
setStatus("idle");
renderExportBtn();
