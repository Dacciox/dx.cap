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
  usingPreview: false,
};

// ------------------------------------------------------------ helpers
function fmt(t) {
  if (!isFinite(t)) t = 0;
  const m = Math.floor(t / 60), s = t - m * 60;
  const h = Math.floor(m / 60);
  const ss = s.toFixed(2).padStart(5, "0");
  return h ? `${h}:${String(m % 60).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
const dur = () => state.probe?.duration || 0;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const frame = () => 1 / (state.probe?.fps || 30);

// ------------------------------------------------------------ loading
const VIDEO_EXT = ["mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "mts", "m2ts", "flv", "wmv", "3gp"];

async function pickFile() {
  if (state.busy) return;
  const path = await open({ multiple: false, filters: [{ name: "Video", extensions: VIDEO_EXT }] });
  if (path) load(path);
}

async function load(path) {
  if (state.busy) return;
  setResult("");
  try {
    const p = await invoke("probe", { path });
    state.probe = p;
    state.inPt = 0;
    state.outPt = p.duration;
    state.usingPreview = false;
    $("file-name").textContent = path.split(/[\\/]/).pop();
    $("file-name").title = path;
    $("preview-note").hidden = true;
    app.classList.remove("empty");
    video.src = convertFileSrc(path);
    video.load();
    renderTimeline();
    updatePlan();
  } catch (e) {
    app.classList.add("empty");
    alertInline(String(e));
  }
}

function alertInline(msg) {
  // Shown on the drop screen when a file can't be read.
  const t = document.querySelector(".drop-title");
  t.textContent = msg;
  setTimeout(() => (t.textContent = "Drop a video here"), 4000);
}

// If the built-in player can't decode it (HEVC, some MKV/AVI), build a small preview copy.
video.addEventListener("error", async () => {
  if (!state.probe || state.usingPreview) return;
  state.usingPreview = true;
  $("preview-note").hidden = false;
  $("preview-note").textContent = "Preparing preview…";
  setBusy(true);
  try {
    const prev = await invoke("make_preview", { probe: state.probe });
    video.src = convertFileSrc(prev);
    video.load();
    $("preview-note").textContent = "Low-res preview. Export uses the original file.";
  } catch (e) {
    $("preview-note").textContent = "Preview unavailable. You can still type in/out with the handles.";
  } finally {
    setBusy(false);
    hideProgress();
  }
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
  $("time").textContent = `${fmt(video.currentTime)} / ${fmt(dur())}`;
  $("sel-info").textContent =
    `Start ${fmt(state.inPt)}   ·   End ${fmt(state.outPt)}   ·   Length ${fmt(state.outPt - state.inPt)}`;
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
timeline.addEventListener("pointerdown", (e) => {
  if (!state.probe) return;
  drag = e.target.id === "h-in" ? "in" : e.target.id === "h-out" ? "out" : "seek";
  timeline.setPointerCapture(e.pointerId);
  onDrag(e);
});
timeline.addEventListener("pointermove", (e) => drag && onDrag(e));
timeline.addEventListener("pointerup", () => {
  if (drag === "in" || drag === "out") updatePlan();
  drag = null;
});

function onDrag(e) {
  const t = timeAt(e.clientX);
  if (drag === "in") {
    state.inPt = Math.min(t, state.outPt - 0.1);
    seek(state.inPt);
  } else if (drag === "out") {
    state.outPt = Math.max(t, state.inPt + 0.1);
    seek(state.outPt);
  } else {
    seek(t);
  }
}

function setIn() {
  state.inPt = Math.min(video.currentTime, state.outPt - 0.1);
  renderTimeline();
  updatePlan();
}
function setOut() {
  state.outPt = Math.max(video.currentTime, state.inPt + 0.1);
  renderTimeline();
  updatePlan();
}

// Stop at the end point when playing through the selection.
let lastTime = 0;
video.addEventListener("timeupdate", () => {
  if (!video.paused && lastTime < state.outPt && video.currentTime >= state.outPt) {
    video.pause();
    video.currentTime = state.outPt;
  }
  lastTime = video.currentTime;
  renderTimeline();
});
video.addEventListener("play", () => ($("play-btn").textContent = "❚❚"));
video.addEventListener("pause", () => ($("play-btn").textContent = "▶"));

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

// ------------------------------------------------------------ preview volume
const volEl = $("volume");
video.volume = Number(localStorage.getItem("volume") ?? 0.5);
video.muted = localStorage.getItem("muted") === "1";
function renderVolume() {
  volEl.value = video.muted ? 0 : video.volume;
  $("vol-btn").textContent = video.muted || video.volume === 0 ? "🔇" : video.volume < 0.5 ? "🔉" : "🔊";
}
volEl.addEventListener("input", () => {
  video.volume = Number(volEl.value);
  video.muted = video.volume === 0;
  localStorage.setItem("volume", video.volume);
  localStorage.setItem("muted", video.muted ? "1" : "0");
  renderVolume();
});
function toggleMute() {
  if (video.volume === 0) video.volume = 0.5;
  video.muted = !video.muted;
  localStorage.setItem("volume", video.volume);
  localStorage.setItem("muted", video.muted ? "1" : "0");
  renderVolume();
}
$("vol-btn").onclick = toggleMute;
renderVolume();

$("play-btn").onclick = togglePlay;
$("in-btn").onclick = setIn;
$("out-btn").onclick = setOut;
video.onclick = togglePlay;

// ------------------------------------------------------------ settings
function renderPresets() {
  let matched = false;
  document.querySelectorAll("#presets button").forEach((b) => {
    const on = b.dataset.mb === state.targetMb;
    matched ||= on;
    b.classList.toggle("active", on);
  });
  const custom = $("custom-mb");
  custom.classList.toggle("active", !matched);
  if (!matched) custom.value = state.targetMb;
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
$("exact").onchange = updatePlan;
$("mute").onchange = updatePlan;

function saveAndPlan() {
  localStorage.setItem("targetMb", state.targetMb);
  // ------------------------------------------------------------ open from Explorer
listen("open-file", ({ payload }) => {
  if (state.busy) return setResult("Finish or cancel the current export first.", "error");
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

renderPresets();
  updatePlan();
}

function job() {
  return {
    start: state.inPt,
    end: state.outPt,
    target_mb: state.targetMb === "" ? null : Number(state.targetMb),
    exact: $("exact").checked,
    mute: $("mute").checked,
  };
}

let planOk = false;
async function updatePlan() {
  if (!state.probe) return;
  const el = $("plan");
  try {
    const p = await invoke("plan", { job: job(), probe: state.probe });
    el.textContent = p.summary;
    el.classList.remove("error");
    planOk = true;
  } catch (e) {
    el.textContent = String(e);
    el.classList.add("error");
    planOk = false;
  }
  $("export-btn").disabled = state.busy || !planOk;
}

// ------------------------------------------------------------ export
function setBusy(b) {
  state.busy = b;
  $("export-btn").disabled = b || !planOk;
  $("cancel-btn").hidden = !b;
  $("close-btn").disabled = b;
}
function hideProgress() {
  $("progress").hidden = true;
  $("bar-fill").style.width = "0";
}

listen("progress", ({ payload }) => {
  $("progress").hidden = false;
  $("bar-fill").style.width = `${payload.pct * 100}%`;
  $("progress-text").textContent = `${payload.stage} · ${Math.floor(payload.pct * 100)}%`;
});

function setResult(html, cls = "") {
  const r = $("result");
  r.className = cls;
  r.innerHTML = html;
}

async function doExport() {
  if (state.busy || !state.probe || !planOk) return;
  video.pause();
  setBusy(true);
  setResult("");
  $("progress").hidden = false;
  $("progress-text").textContent = "Starting…";
  try {
    const out = await invoke("export", { job: job(), probe: state.probe });
    hideProgress();
    const name = out.path.split(/[\\/]/).pop();
    const mb = (out.size_bytes / 1e6).toFixed(out.size_bytes < 1e7 ? 2 : 1);
    setResult(`✓ Saved ${escapeHtml(name)} (${mb} MB) <a id="reveal">Show in folder</a>`, "ok");
    $("reveal").onclick = () => revealItemInDir(out.path);
  } catch (e) {
    hideProgress();
    const msg = String(e);
    setResult(msg === "Cancelled" ? "Cancelled." : escapeHtml(msg), msg === "Cancelled" ? "" : "error");
  } finally {
    setBusy(false);
  }
}

function escapeHtml(s) {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

$("export-btn").onclick = doExport;
$("cancel-btn").onclick = () => invoke("cancel");
$("open-btn").onclick = pickFile;
$("close-btn").onclick = () => {
  if (state.busy) return;
  video.pause();
  video.removeAttribute("src");
  video.load();
  state.probe = null;
  setResult("");
  app.classList.add("empty");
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
    case "ArrowUp": e.preventDefault(); video.muted = false; video.volume = clamp(video.volume + 0.05, 0, 1); localStorage.setItem("volume", video.volume); renderVolume(); break;
    case "ArrowDown": e.preventDefault(); video.volume = clamp(video.volume - 0.05, 0, 1); localStorage.setItem("volume", video.volume); renderVolume(); break;
    case "Home": seek(state.inPt); break;
    case "End": seek(state.outPt); break;
    case "Enter": if (e.ctrlKey) doExport(); break;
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
  if (state.busy) return setResult("Finish or cancel the current export first.", "error");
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

renderPresets();
