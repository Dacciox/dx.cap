const { invoke, convertFileSrc } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const { open } = window.__TAURI__.dialog;
const { revealItemInDir } = window.__TAURI__.opener;
const { getCurrentWebview } = window.__TAURI__.webview;

const $ = (id) => document.getElementById(id);
const PLAY_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M5.5 3.2v9.6a.5.5 0 0 0 .76.43l7.6-4.8a.5.5 0 0 0 0-.86l-7.6-4.8a.5.5 0 0 0-.76.43z" fill="currentColor"/></svg>';
const REC_PAUSE_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="3.5" y="3" width="3" height="10" rx="1" fill="currentColor"/><rect x="9.5" y="3" width="3" height="10" rx="1" fill="currentColor"/></svg>';
// Bars glide toward their target instead of jumping each time a progress event arrives.
function setBar(el, frac) {
  frac = Math.max(0, Math.min(1, frac || 0));
  if (el._cur == null || frac < el._cur - 0.001 || !el.isConnected) { el._cur = el._tgt = frac; el.style.width = `${frac * 100}%`; return; }
  el._tgt = frac;
  if (el._run) return;
  el._run = true;
  const step = () => {
    const d = el._tgt - el._cur;
    if (Math.abs(d) < 0.0005) { el._cur = el._tgt; el._run = false; } else { el._cur += d * 0.1; requestAnimationFrame(step); }
    el.style.width = `${el._cur * 100}%`;
  };
  requestAnimationFrame(step);
}
const app = $("app"), video = $("video"), timeline = $("timeline");

const state = {
  probe: null,
  tracks: [0],
  levels: [], // dB per audio track (index = track), missing = 0
  crop: null, // {x, y, w, h} in source pixels, null = the whole picture
  cuts: [{ a: 0, b: 0 }], // parts to keep, sorted, never overlapping
  active: 0,
  outName: null, // null = the default "<name>_clip"
  undo: [],
  targetMb: localStorage.getItem("targetMb") ?? "20", // "" = original
  busy: false,
  previewStage: 0, // 0 original, 1 remuxed copy, 2 converted copy
  gpuName: null,
  order: [], // tab order: { uid, kind: "clip" | "shot", key | ref }
  clips: [], // every opened clip; the working copy of the selected one lives in this object
  cur: -1,
  queue: [], // clips waiting for the running export to finish, in click order
  exporting: false, // the export queue is running (the editor stays usable meanwhile)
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
const stemOf = (p) => fileName(p).replace(/\.[^.]+$/, "");
const GAP = 0.05; // smallest space left between two cuts
const cur = () => state.cuts[state.active];
const multi = () => state.cuts.length > 1;
// Joined clips: a host clip lists the ids of the clips appended after it (`joins`); each of those points back (`joinedInto`).
const clipById = (id) => state.clips.find((c) => c.id === id);
const hostOf = (c) => (c && c.joinedInto != null ? clipById(c.joinedInto) || c : c);
const joinMembers = (h) => (h?.joins || []).map(clipById).filter(Boolean);
const joinGroup = (c) => { const h = hostOf(c); return h ? [h, ...joinMembers(h)] : []; };
const totalLen = () => state.cuts.reduce((t, c) => t + (c.b - c.a), 0);

// ------------------------------------------------------------ loading
const IMAGE_EXT = ["png", "jpg", "jpeg", "webp", "bmp"];
const IMAGE_RE = new RegExp(`\\.(${IMAGE_EXT.join("|")})$`, "i");
const PLAIN_RE = /\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|wma|aiff|txt|md|log|srt|csv|json|canvas|pdf|docx?|odt|rtf|xlsx?|ods|pptx?|epub)$/i;
const TEXTY_RE = /\.(txt|md|log|srt|csv|json)$/i; // documents we can show the first lines of
const extOf = (p) => (p.match(/\.([^.\\/]+)$/)?.[1] || "").toUpperCase();
// Images, audio and video go to the built-in viewers (several audio files become a playlist); everything else to Windows' default app.
const AUDIO_RE = /\.(mp3|wav|flac|ogg|oga|opus|m4a|aac|wma|aiff)$/i;
// Text files open in the built-in text editor (one window per file).
const TEXT_VIEW_RE = /\.(txt|md|log|srt|csv|json|ini|cfg|conf|ya?ml|toml|xml|nfo|bat|cmd|ps1|sh|py|js|css|html?)$/i;
// Canvas files (.dxcanvas) too; as a tab they open in canvas-tabs.js.
const CANVAS_RE = /\.dxcanvas$/i;
const VIEW_RE = /\.(png|jpe?g|webp|bmp|gif|avif|mp4|mov|mkv|webm|avi|m4v|ts|mts|m2ts|flv|wmv|3gp)$/i;
// When each file was last opened (for sorting by "Recently opened").
let libOpened = {};
try { libOpened = JSON.parse(localStorage.getItem("libOpened") || "{}"); } catch {}
function markOpened(paths) {
  const now = Date.now();
  for (const p of paths) libOpened[p] = now;
  const keys = Object.keys(libOpened);
  if (keys.length > 2000) for (const k of keys.sort((a, b) => libOpened[a] - libOpened[b]).slice(0, keys.length - 2000)) delete libOpened[k];
  try { localStorage.setItem("libOpened", JSON.stringify(libOpened)); } catch {}
}
const openDefault = (paths) => {
  markOpened(paths);
  const audio = paths.filter((p) => AUDIO_RE.test(p));
  if (audio.length) invoke("open_viewer", { paths: audio });
  else {
    const first = paths.find((p) => VIEW_RE.test(p));
    if (first) invoke("open_viewer", { paths: [first] });
  }
  paths.filter((p) => TEXT_VIEW_RE.test(p) || CANVAS_RE.test(p)).forEach((p) => invoke("open_viewer", { paths: [p] })); // a window each
  paths.filter((p) => !AUDIO_RE.test(p) && !VIEW_RE.test(p) && !TEXT_VIEW_RE.test(p) && !CANVAS_RE.test(p)).forEach((p) => invoke("open_path", { path: p }));
};
const editable = (e) => e && (e.kind === "video" || e.kind === "image" || (e.kind === "doc" && (TEXT_VIEW_RE.test(e.path) || CANVAS_RE.test(e.path))));
const VIDEO_EXT = ["mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "mts", "m2ts", "flv", "wmv", "3gp"];

// The file dialogs start in the library's folder (or the sub-folder picked in its filter).
function libStartDir() {
  if (!lib.root) return undefined;
  const sub = $("lib-folder").hidden ? "*" : $("lib-folder").value;
  if (!sub || sub === "*") return lib.root;
  return lib.root.replace(/[\\/]+$/, "") + (lib.root.includes("\\") ? "\\" : "/") + sub;
}

async function pickFile() {
  const sel = await open({ multiple: true, defaultPath: libStartDir(), filters: [
    { name: "Videos and images", extensions: [...VIDEO_EXT, ...IMAGE_EXT] },
    { name: "Videos", extensions: VIDEO_EXT },
    { name: "Images", extensions: IMAGE_EXT },
  ] });
  if (sel) await addClips(Array.isArray(sel) ? sel : [sel]);
}

let clipSeq = 0;
// Open files as tabs (videos into the clip editor, images into the screenshot editor); the first one is shown.
async function openMany(paths) {
  endSkim();
  markOpened(paths);
  const songs = paths.filter((p) => AUDIO_RE.test(p));
  if (songs.length) invoke("open_viewer", { paths: songs });
  let first = null;
  for (const p of paths) {
    let e;
    const ed = editorFor(p);
    if (ed) { // screenshots, text (double-click in the library opens the standalone window instead), canvases
      const t = await ed.open(p, { show: false });
      e = t && entryOf(t);
    } else if (PLAIN_RE.test(p)) {
      if (!AUDIO_RE.test(p)) invoke("open_path", { path: p }); // documents: the default app for the file
      continue;
    } else {
      await addClip(p, { show: false });
      const c = state.clips.find((x) => x.path === p);
      e = c && entryOfClip(c);
    }
    first ??= e;
  }
  if (first) showEntry(first);
}
const addClips = openMany;
const load = (path) => addClip(path);

async function addClip(path, { show = true, replace = -1, quiet = false } = {}) {
  if (show && !$("rp-dlg").hidden) closeDlg(); // a toast click can land while Settings is open
  const ed = editorFor(path); // everything but videos has its own editor
  if (ed) return void ed.open(path, { show });
  if (replace < 0) {
    const ex = state.clips.findIndex((c) => c.path === path);
    if (ex >= 0) return show && showEntry(entryOfClip(state.clips[ex]));
  }
  let p;
  try {
    p = await invoke("probe", { path });
  } catch (e) {
    if (quiet) return; // restoring tabs: a file that is gone is just skipped
    if (state.clips.length) return setStatus("error", { stage: `✕ ${fileName(path)}: ${e}`, fill: 0.04 });
    app.classList.add("empty");
    const note = $("lib-count"), before = note.textContent;
    note.textContent = String(e);
    setTimeout(() => (note.textContent = before), 4000);
    return;
  }
  const clip = {
    id: ++clipSeq, path, probe: p,
    cuts: [{ a: 0, b: p.duration }], active: 0, undo: [], outName: null,
    // a new clip starts with the settings of the one you were just editing
    targetMb: state.targetMb, exact: $("exact").checked, mute: $("mute").checked, normalize: $("normalize").checked,
    tracks: [0], levels: [],
    status: "ready", result: null, sig: null, thumb: null, t: 0,
  };
  if (replace >= 0) Object.assign(clip, replace_keep(replace));
  const i = replace >= 0 ? replace : state.clips.push(clip) - 1;
  if (replace >= 0) state.clips[i] = clip;
  else state.order.push({ uid: "c" + clip.id, kind: "clip", key: clip.id });
  renderClipList();
  if (show) {
    hideEditors();
    if (state.cur >= 0 && state.cur !== i) saveCurrent();
    state.cur = i;
    applyClip(clip);
  }
  renderExportBtn();
}
// A replaced file keeps its place, its status and its settings.
function replace_keep(i) {
  const o = state.clips[i];
  return { id: o.id, status: o.status, result: o.result, targetMb: o.targetMb, exact: o.exact, mute: o.mute, normalize: o.normalize, tracks: o.tracks, levels: o.levels, crop: o.crop };
}

// Copy what the editor shows back into the selected clip.
function saveCurrent() {
  const c = state.clips[state.cur];
  if (!c || !state.probe) return;
  Object.assign(c, {
    probe: state.probe, cuts: state.cuts, active: state.active, undo: state.undo, outName: state.outName,
    targetMb: state.targetMb, exact: $("exact").checked, mute: $("mute").checked, normalize: $("normalize").checked,
    tracks: state.tracks, levels: state.levels, crop: state.crop,
    t: video.currentTime || 0,
  });
}
const workClip = () => ({
  joins: state.clips[state.cur]?.joins,
  probe: state.probe, cuts: state.cuts, outName: state.outName, targetMb: state.targetMb,
  exact: $("exact").checked, mute: $("mute").checked, normalize: $("normalize").checked, tracks: state.tracks, levels: state.levels, crop: state.crop,
});

function switchTo(i) {
  if (i < 0 || i >= state.clips.length) return;
  if (i === state.cur && state.probe) {
    app.classList.remove("empty");
    return;
  }
  if (state.cur >= 0) saveCurrent();
  state.cur = i;
  applyClip(state.clips[i]);
}

// Show a clip in the editor.
function applyClip(c) {
  const p = c.probe;
  dropPreview();
  state.probe = p;
  state.cuts = c.cuts;
  state.active = c.active;
  state.undo = c.undo;
  state.outName = c.outName;
  state.targetMb = c.targetMb;
  state.tracks = validTracks(c.tracks, p);
  state.levels = validLevels(c.levels, p);
  state.crop = validCrop(c.crop, p);
  cropEnd(false);
  $("exact").checked = c.exact;
  $("mute").checked = c.mute;
  $("normalize").checked = c.normalize;
  syncNameInput();
  state.previewStage = 0;
  $("play-btn").innerHTML = PLAY_ICON;
  const path = p.path;
  $("file-name").textContent = fileName(path);
  $("file-name").title = path;
  const fps = Math.round(p.fps * 100) / 100;
  $("file-meta").innerHTML = [`${p.width}×${p.height}`, `${fps} fps`, escapeHtml(p.vcodec.toUpperCase()), fmtShort(p.duration), `<b>${fmtMb(p.size_bytes / 1e6)}</b>`]
    .map((x) => `<span>${x}</span>`).join("");
  if (p.has_audio) {
    // Is the *file* out of sync? Read from its timestamps, so it's independent of the preview.
    invoke("av_offset", { path }).then((off) => {
      if (off == null || state.probe?.path !== path) return;
      const ms = Math.round(off * 1000);
      const el = document.createElement("span");
      el.title = "How far the sound starts from the picture in the file itself. Anything over ~40 ms is noticeable.";
      el.innerHTML = Math.abs(ms) < 40 ? `A/V in sync` : `<b style="color:#ffb454">A/V ${ms > 0 ? "+" : "−"}${Math.abs(ms)} ms</b>`;
      if ($("file-name").title === path) $("file-meta").appendChild(el);
    });
  }
  $("t-dur").textContent = fmt(p.duration);
  $("preview-note").hidden = true;
  app.classList.remove("empty");
  applyClipStatus();
  renderPresets();
  renderTimeline();
  syncAudioOpts();
  renderTracks();
  loadEnvelope();
  updatePlan();
  state.loud = null;
  scheduleLoudness();
  renderClipList();
  if (c.t) video.addEventListener("loadedmetadata", () => { if (state.probe === p) video.currentTime = c.t; }, { once: true });
  if (NATIVE.includes(p.vcodec)) {
    video.src = convertFileSrc(path);
    video.load();
  } else {
    video.removeAttribute("src");
    usePreview(false); // e.g. HEVC: the built-in player can't decode it, convert right away
  }
  if (!isDefaultTracks()) applyTrackPreview();
  kickQueue();
}

// ------------------------------------------------------------ audio tracks
// An instant replay carries several audio tracks (game, desktop, mic). The ones ticked here are
// kept on export (several are mixed); the player previews the same mix.
const validTracks = (t, p) => {
  const n = Math.max(1, p.audio_tracks?.length || 0);
  const v = [...new Set((t || [0]).filter((i) => Number.isInteger(i) && i >= 0 && i < n))].sort((a, b) => a - b);
  return v.length ? v : [0];
};
const validLevels = (l, p) => Array.from({ length: Math.max(1, p.audio_tracks?.length || 0) }, (_, i) => clamp(Math.round((Number(l?.[i]) || 0) * 10) / 10, -60, 12));
const isDefaultTracks = () => state.tracks.length === 1 && state.tracks[0] === 0 && !state.levels[0];
const fmtDb = (d) => `${d > 0 ? "+" : d < 0 ? "−" : ""}${Math.abs(d)} dB`;
function renderTracks() {
  const p = state.probe, names = p?.audio_tracks || [];
  const box = $("tracks");
  box.innerHTML = "";
  $("audio-panel").classList.toggle("off", !!$("mute").checked);
  if (!p || !p.has_audio) {
    box.innerHTML = '<span class="none">No audio in this file</span>';
    $("track-note").textContent = "";
    return;
  }
  if (names.length < 2) {
    box.innerHTML = '<span class="none">One audio track</span>';
    $("track-note").textContent = "";
    return;
  }
  names.forEach((name, i) => {
    const on = state.tracks.includes(i), db = state.levels[i] || 0;
    const row = document.createElement("div");
    row.className = "trk" + (on ? "" : " off");
    row.innerHTML = `<label class="check" title="${on ? "Leave out" : "Include"} ${escapeHtml(name)}"><input type="checkbox"${on ? " checked" : ""}><span>${escapeHtml(name)}</span></label>
      <input class="lvl" type="range" min="-24" max="6" step="1" value="${db}" title="Level of ${escapeHtml(name)} in the mix (double-click to reset)"><span class="db num">${fmtDb(db)}</span>`;
    const lvl = row.querySelector(".lvl"), lab = row.querySelector(".db");
    row.querySelector("input[type=checkbox]").onchange = () => toggleTrack(i);
    const paint = () => { lvl.style.setProperty("--p", `${((lvl.value - -24) / 30) * 100}%`); };
    paint();
    lvl.oninput = () => { state.levels[i] = Number(lvl.value); lab.textContent = fmtDb(state.levels[i]); paint(); };
    lvl.onchange = () => { if (state.tracks.includes(i)) levelsChanged(); };
    lvl.ondblclick = () => { lvl.value = 0; lvl.oninput(); lvl.onchange(); };
    box.appendChild(row);
  });
  const sel = state.tracks.map((i) => names[i]);
  $("track-note").textContent = sel.length > 1 ? `${sel.join(" + ")} mixed into one track` : `Only ${sel[0]} is kept`;
}
let levelTimer = 0;
function levelsChanged() {
  clearTimeout(levelTimer);
  levelTimer = setTimeout(() => {
    if (state.busy) return levelsChanged(); // wait for the running preview
    loadEnvelope();
    updatePlan();
    scheduleLoudness();
    applyTrackPreview();
  }, 250);
}
function toggleTrack(i) {
  if (!state.probe) return;
  const cur = new Set(state.tracks);
  if (cur.has(i)) { if (cur.size === 1) return renderTracks(); cur.delete(i); } else cur.add(i); // the last one stays ticked
  state.tracks = [...cur].sort((a, b) => a - b);
  renderTracks();
  loadEnvelope();
  updatePlan();
  scheduleLoudness();
  applyTrackPreview();
}
// Make the player play the chosen tracks: the original file when it is the first one, else a preview copy with them mixed.
function applyTrackPreview() {
  const p = state.probe;
  if (!p || (p.audio_tracks?.length || 0) < 2) return;
  if (isDefaultTracks() && NATIVE.includes(p.vcodec)) {
    if (state.previewStage === 0) return; // already playing the original
    dropPreview();
    const t = video.currentTime || 0, wasPlaying = !video.paused;
    state.previewStage = 0;
    $("preview-note").hidden = true;
    video.src = convertFileSrc(p.path);
    video.load();
    video.currentTime = t;
    if (wasPlaying) video.addEventListener("loadedmetadata", () => video.play().catch(() => {}), { once: true });
    return;
  }
  usePreview(["h264", "vp9", "av1"].includes(p.vcodec));
}

// Codecs the built-in (Chromium) player decodes. Anything else gets a converted preview.
const NATIVE = ["h264", "vp8", "vp9", "av1"];

let pendingPreview = null;
let previewRun = 0, previewing = false; // the newest preview; an older one still converting is dropped
let previewStop = null; // settles once the backend got the cancel, so that it can't hit the job started after it
function dropPreview() {
  if (!previewing) return;
  previewing = false;
  previewRun++;
  previewStop = invoke("cancel").catch(() => {});
  setBusy(false);
}
async function usePreview(remux) {
  const probe = state.probe;
  dropPreview();
  if (state.exporting) {
    // FFmpeg is busy exporting; prepare the preview right after.
    pendingPreview = { probe, remux };
    $("preview-note").hidden = false;
    $("preview-note").textContent = "Preview is prepared after the export";
    return;
  }
  state.previewStage = remux ? 1 : 2;
  $("preview-note").hidden = false;
  $("preview-note").textContent = remux ? "Preparing preview…" : "Converting preview…";
  const my = ++previewRun;
  previewing = true;
  setBusy(true);
  try {
    const tracks = state.tracks, wasPlaying = !video.paused;
    await previewStop;
    const prev = await invoke("make_preview", { probe, remux, tracks, levels: state.levels });
    if (my !== previewRun || state.probe !== probe || state.tracks !== tracks) return; // another file was opened, or other tracks picked, meanwhile
    const t = video.currentTime || 0;
    video.src = convertFileSrc(prev);
    video.load();
    video.currentTime = t;
    if (wasPlaying) video.addEventListener("loadedmetadata", () => video.play().catch(() => {}), { once: true });
    if (remux) $("preview-note").hidden = true; // full quality, nothing to mention
    else $("preview-note").textContent = "Converted preview · export uses the original";
  } catch (e) {
    if (my === previewRun && state.probe === probe) $("preview-note").textContent = "Preview unavailable · you can still set start/end on the timeline";
  } finally {
    if (my === previewRun) {
      previewing = false;
      setBusy(false);
      if ($("status").classList.contains("busy")) applyClipStatus();
      kickQueue();
    }
  }
}

// If the player can't open the original, first try a quick lossless remux, then a conversion.
video.addEventListener("error", () => {
  if (!state.probe || state.busy || !video.getAttribute("src")) return;
  if (state.previewStage === 0) usePreview(state.probe.vcodec !== "h264" ? false : true);
  else if (state.previewStage === 1) usePreview(false);
  else $("preview-note").textContent = "Preview unavailable · you can still set start/end on the timeline";
});

// ------------------------------------------------------------ context menu
function showCtx(x, y, items) {
  const m = $("ctx");
  m.innerHTML = "";
  for (const it of items) {
    const d = document.createElement("div");
    if (it === "sep") d.className = "sep";
    else {
      d.className = "mi" + (it.off ? " off" : "");
      d.innerHTML = `<span>${escapeHtml(it.label)}</span>${it.key ? `<span class="k num">${it.key}</span>` : ""}`;
      d.onclick = () => (hideCtx(), it.run());
    }
    m.appendChild(d);
  }
  m.hidden = false;
  m.style.left = `${Math.min(x, innerWidth - m.offsetWidth - 6)}px`;
  m.style.top = `${Math.min(y, innerHeight - m.offsetHeight - 6)}px`;
}
function hideCtx() {
  $("ctx").hidden = true;
}
document.addEventListener("pointerdown", (e) => { if (!$("ctx").contains(e.target)) hideCtx(); }, true);
window.addEventListener("blur", hideCtx);
document.addEventListener("contextmenu", (e) => { if (!e.target.closest("input, #timeline, .clip")) e.preventDefault(); });

// ------------------------------------------------------------ timeline
function renderTimeline() {
  const d = dur() || 1;
  const pct = (t) => `${(t / d) * 100}%`;
  const c = cur();
  $("h-in").style.left = pct(c.a);
  $("h-out").style.left = pct(c.b);
  $("sel").style.left = pct(c.a);
  $("sel").style.width = `${((c.b - c.a) / d) * 100}%`;
  $("playhead").style.left = pct(video.currentTime || 0);
  $("t-now").textContent = fmt(video.currentTime);
  $("sel-len").innerHTML = (multi() ? `<i>${state.active + 1}</i>` : "") + fmt(c.b - c.a);
  // Other cuts: dim blocks with their number.
  const segs = $("segs");
  const want = state.cuts.length - 1;
  while (segs.children.length > want) segs.lastChild.remove();
  while (segs.children.length < want) segs.appendChild(document.createElement("div"));
  let k = 0;
  state.cuts.forEach((x, i) => {
    if (i === state.active) return;
    const el = segs.children[k++];
    el.className = "seg" + (i === hoverCut ? " hover" : "");
    el.style.left = pct(x.a);
    el.style.width = `${((x.b - x.a) / d) * 100}%`;
    el.innerHTML = `<span class="num">${i + 1}</span>`;
  });
  // Hide the length label when the selection is too narrow to hold it.
  $("sel-len").style.visibility = "visible";
  $("sel-len").style.visibility = $("sel").offsetWidth > $("sel-len").offsetWidth + 16 ? "visible" : "hidden";
}
let hoverCut = -1;

function timeAt(clientX) {
  const r = timeline.getBoundingClientRect();
  return clamp((clientX - r.left) / r.width, 0, 1) * dur();
}

// Step buttons: one frame, or (lossless cut) the previous/next keyframe, where a cut can actually start.
const FRAME_ICON = (back) => `<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="${back ? "M13 3.2v9.6a.5.5 0 0 1-.76.43l-6.6-4.8a.5.5 0 0 1 0-.86l6.6-4.8A.5.5 0 0 1 13 3.2z" : "M3 3.2v9.6a.5.5 0 0 0 .76.43l6.6-4.8a.5.5 0 0 0 0-.86l-6.6-4.8A.5.5 0 0 0 3 3.2z"}"/><rect x="${back ? 2.5 : 11.5}" y="3" width="2" height="10" rx="1"/></svg>`;
const KEY_ICON = (back) => `<svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor"><path d="${back ? "M9 3.4v9.2a.5.5 0 0 1-.78.41L2.6 8.4a.5.5 0 0 1 0-.82l5.62-4.6A.5.5 0 0 1 9 3.4z" : "M7 3.4v9.2a.5.5 0 0 0 .78.41L13.4 8.4a.5.5 0 0 0 0-.82L7.78 2.98A.5.5 0 0 0 7 3.4z"}"/><path d="${back ? "M14 3v10" : "M2 3v10"}" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" fill="none"/></svg>`;
const keyframeMode = () => !$("exact").checked && $("est-spec").textContent.includes("no re-encode");
const kfCache = new Map();
function keyframesOf(path) {
  if (!kfCache.has(path)) kfCache.set(path, invoke("keyframes", { path }).catch(() => []));
  return kfCache.get(path);
}
function paintSteps() {
  const kf = keyframeMode();
  $("prev-btn").innerHTML = kf ? FRAME_ICON(true) : KEY_ICON(true);
  $("next-btn").innerHTML = kf ? FRAME_ICON(false) : KEY_ICON(false);
  $("prev-btn").title = kf ? "Previous keyframe (Ctrl+←)" : "Previous frame (←)";
  $("next-btn").title = kf ? "Next keyframe (Ctrl+→)" : "Next frame (→)";
}
async function stepBy(dir, byKey = keyframeMode()) {
  if (!state.probe) return;
  video.pause();
  const t = video.currentTime || 0;
  if (!byKey) return seek(t + dir * frame());
  const ks = await keyframesOf(state.probe.path);
  if (!ks.length) return seek(t + dir * frame());
  const eps = frame() / 2;
  const k = dir > 0 ? ks.find((x) => x > t + eps) : [...ks].reverse().find((x) => x < t - eps);
  if (k != null) seek(k);
}
// Holding a step button keeps stepping, like holding the arrow key: one step at once, then repeats after a short delay.
function holdToStep(btn, dir) {
  let delay = 0, tick = 0;
  const stop = () => { clearTimeout(delay); clearInterval(tick); delay = tick = 0; };
  btn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    stop();
    stepBy(dir);
    delay = setTimeout(() => { tick = setInterval(() => stepBy(dir), 40); }, 400);
    btn.setPointerCapture(e.pointerId);
  });
  for (const ev of ["pointerup", "pointercancel", "lostpointercapture"]) btn.addEventListener(ev, stop);
  btn.addEventListener("click", (e) => { if (e.detail === 0) stepBy(dir); }); // keyboard activation (Enter/Space)
}
holdToStep($("prev-btn"), -1);
holdToStep($("next-btn"), 1);

// ------------------------------------------------------------ crop
// The crop is a rectangle in source pixels (always even numbers, inside the frame). The preview shows only that
// area (object-view-box); the export cuts it out with ffmpeg's crop filter, before any downscale to the size target.
const CROP_MIN = 16;
function validCrop(c, p) {
  if (!c || !p) return null;
  let [x, y, w, h] = [c.x, c.y, c.w, c.h].map((v) => Math.round(+v) || 0);
  x = clamp(x & ~1, 0, Math.max(0, p.width - CROP_MIN)); y = clamp(y & ~1, 0, Math.max(0, p.height - CROP_MIN));
  w = clamp(w & ~1, Math.min(CROP_MIN, p.width), p.width - x); h = clamp(h & ~1, Math.min(CROP_MIN, p.height), p.height - y);
  if (x === 0 && y === 0 && w >= (p.width & ~1) && h >= (p.height & ~1)) return null;
  return { x, y, w, h };
}
const cropUi = { editing: false, draft: null, backup: null, ratio: "free", drag: null, sc: 1 };
const CROP_RATIOS = { "1:1": 1, "16:9": 16 / 9, "9:16": 9 / 16, "4:3": 4 / 3 };
const cropLock = () => (cropUi.ratio === "free" ? null : cropUi.ratio === "orig" ? state.probe.width / state.probe.height : CROP_RATIOS[cropUi.ratio]);
const cropFull = () => ({ x: 0, y: 0, w: state.probe.width & ~1, h: state.probe.height & ~1 });

// Show the clip (cropped, once a crop is set) in the preview and refresh the button and badge.
function cropRefresh() {
  const p = state.probe, c = state.crop;
  if (p && c && !cropUi.editing) {
    // Zoom the picture onto the crop area: the video fills the player and is letterboxed (object-fit), so scale and
    // shift it about the middle, and clip away everything outside the crop (clip-path is in the unscaled box).
    const wrap = $("player-wrap"), W = wrap.clientWidth, H = wrap.clientHeight;
    const sf = Math.min(W / p.width, H / p.height), sc = Math.min(W / c.w, H / c.h), k = sc / sf;
    const tx = sc * (p.width / 2 - (c.x + c.w / 2)), ty = sc * (p.height / 2 - (c.y + c.h / 2));
    const ox = (W - p.width * sf) / 2 + c.x * sf, oy = (H - p.height * sf) / 2 + c.y * sf;
    video.style.transformOrigin = "50% 50%";
    video.style.transform = `translate(${tx}px, ${ty}px) scale(${k})`;
    video.style.clipPath = `inset(${oy}px ${W - ox - c.w * sf}px ${H - oy - c.h * sf}px ${ox}px)`;
  } else if (p && cropUi.editing) {
    // While editing, the whole picture is shown a little smaller, so the handles on its edges stay reachable.
    const L = cropLayout(), wrap = $("player-wrap"), W = wrap.clientWidth, H = wrap.clientHeight;
    video.style.transformOrigin = "50% 50%";
    video.style.transform = `translate(${L.cx - W / 2}px, ${L.cy - H / 2}px) scale(${L.sc / Math.min(W / p.width, H / p.height)})`;
    video.style.clipPath = "";
  } else {
    video.style.transform = "";
    video.style.clipPath = "";
  }
  $("crop-btn").classList.toggle("on", !!c);
  $("crop-btn").classList.toggle("editing", cropUi.editing);
  $("crop-btn").title = c ? `Cropped to ${c.w}×${c.h}. Click to change (C)` : "Crop the picture (C)";
  $("crop-badge").hidden = !c || cropUi.editing;
  if (c) $("crop-badge").textContent = `Cropped ${c.w}×${c.h}`;
}

function cropBegin() {
  const p = state.probe;
  if (!p || cropUi.editing || overlayOpen()) return;
  cropUi.editing = true;
  cropUi.backup = state.crop;
  cropUi.draft = state.crop ? { ...state.crop } : cropFull();
  cropUi.ratio = "free";
  $("player-wrap").classList.add("cropping");
  $("crop-bar").hidden = false;
  $("crop-ov").hidden = false;
  cropRefresh();
  cropPaint();
}
// keep: apply the draft, otherwise go back to what it was. Also resets the editing state when switching clips.
function cropEnd(keep) {
  if (cropUi.editing) {
    if (keep) state.crop = validCrop(cropUi.draft, state.probe);
    else state.crop = cropUi.backup;
    cropUi.editing = false;
    cropUi.drag = null;
    $("player-wrap").classList.remove("cropping");
    $("crop-bar").hidden = true;
    $("crop-ov").hidden = true;
    if (keep) updatePlan();
  }
  cropRefresh();
}
const toggleCrop = () => (cropUi.editing ? cropEnd(true) : cropBegin());
$("crop-btn").onclick = toggleCrop;
$("crop-done").onclick = () => cropEnd(true);
$("crop-reset").onclick = () => { cropUi.draft = cropFull(); cropSetRatio("free"); };

function cropFit(c) {
  const p = state.probe;
  c.w = clamp(Math.round(c.w) & ~1, Math.min(CROP_MIN, p.width), p.width & ~1);
  c.h = clamp(Math.round(c.h) & ~1, Math.min(CROP_MIN, p.height), p.height & ~1);
  c.x = clamp(Math.round(c.x) & ~1, 0, p.width - c.w);
  c.y = clamp(Math.round(c.y) & ~1, 0, p.height - c.h);
  return c;
}
function cropSetRatio(r) {
  cropUi.ratio = r;
  const q = cropLock(), p = state.probe;
  if (q) {
    const c = cropUi.draft, cx = c.x + c.w / 2, cy = c.y + c.h / 2;
    let w = c.w, h = w / q;
    if (h > c.h) { h = c.h; w = h * q; }
    if (w > p.width) { w = p.width; h = w / q; }
    if (h > p.height) { h = p.height; w = h * q; }
    cropUi.draft = cropFit({ x: cx - w / 2, y: cy - h / 2, w, h });
  }
  cropPaint();
}
for (const b of document.querySelectorAll("#crop-ratios button")) b.onclick = () => cropSetRatio(b.dataset.r);
for (const [id, f] of [["crop-w", "w"], ["crop-h", "h"], ["crop-x", "x"], ["crop-y", "y"]]) {
  $(id).addEventListener("change", () => {
    const c = cropUi.draft, v = parseInt($(id).value, 10) || 0, q = cropLock();
    c[f] = v;
    if (q && f === "w") c.h = v / q;
    if (q && f === "h") c.w = v * q;
    cropUi.draft = cropFit(c);
    cropPaint();
  });
}

// Where the whole picture sits in the player while editing: below the toolbar, with room around it for the handles.
function cropLayout() {
  const p = state.probe, wrap = $("player-wrap"), W = wrap.clientWidth, H = wrap.clientHeight;
  const top = $("crop-bar").offsetHeight + 20, m = 16;
  const aw = Math.max(40, W - 2 * m), ah = Math.max(40, H - top - m);
  return { sc: Math.min(aw / p.width, ah / p.height), cx: m + aw / 2, cy: top + ah / 2 };
}
// Then the frame and its shades.
function cropPaint() {
  if (!cropUi.editing) return;
  const p = state.probe, L = cropLayout(), sc = L.sc;
  cropUi.sc = sc;
  const w = p.width * sc, h = p.height * sc, ov = $("crop-ov");
  Object.assign(ov.style, { left: L.cx - w / 2 + "px", top: L.cy - h / 2 + "px", width: w + "px", height: h + "px" });
  cropRefresh();
  const c = cropUi.draft, x = c.x * sc, y = c.y * sc, cw = c.w * sc, ch = c.h * sc;
  const fr = $("crop-frame");
  Object.assign(fr.style, { left: x + "px", top: y + "px", width: cw + "px", height: ch + "px" });
  const sh = (id, l, t, ww, hh) => Object.assign($(id).style, { left: l + "px", top: t + "px", width: Math.max(0, ww) + "px", height: Math.max(0, hh) + "px" });
  sh("cs-t", 0, 0, w, y); sh("cs-b", 0, y + ch, w, h - y - ch); sh("cs-l", 0, y, x, ch); sh("cs-r", x + cw, y, w - x - cw, ch);
  $("crop-dim").textContent = `${c.w} × ${c.h}`;
  for (const [id, v] of [["crop-w", c.w], ["crop-h", c.h], ["crop-x", c.x], ["crop-y", c.y]]) if (document.activeElement !== $(id)) $(id).value = v;
  for (const b of document.querySelectorAll("#crop-ratios button")) b.classList.toggle("active", b.dataset.r === cropUi.ratio);
  if (!fr.querySelector(".ch")) {
    for (const [n, px, py] of [["nw", 0, 0], ["n", .5, 0], ["ne", 1, 0], ["e", 1, .5], ["se", 1, 1], ["s", .5, 1], ["sw", 0, 1], ["w", 0, .5]]) {
      const d = document.createElement("i");
      d.className = "ch" + (n === "n" || n === "s" ? " eh" : n === "e" || n === "w" ? " ev" : "");
      d.dataset.h = n;
      d.style.left = px * 100 + "%"; d.style.top = py * 100 + "%";
      d.style.cursor = { nw: "nwse", se: "nwse", ne: "nesw", sw: "nesw", n: "ns", s: "ns", e: "ew", w: "ew" }[n] + "-resize";
      fr.appendChild(d);
    }
  }
}
new ResizeObserver(() => { cropPaint(); cropRefresh(); }).observe($("player-wrap"));
document.addEventListener("fullscreenchange", () => setTimeout(() => { cropPaint(); cropRefresh(); }, 50));

$("crop-ov").addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !$("crop-frame").contains(e.target)) return;
  cropUi.drag = { h: e.target.dataset.h || "move", sx: e.clientX, sy: e.clientY, c: { ...cropUi.draft } };
  $("crop-ov").setPointerCapture(e.pointerId);
  e.preventDefault();
});
$("crop-ov").addEventListener("pointermove", (e) => {
  const d = cropUi.drag;
  if (!d) return;
  const p = state.probe, PW = p.width, PH = p.height, o = d.c, h = d.h, q = cropLock();
  const dx = (e.clientX - d.sx) / cropUi.sc, dy = (e.clientY - d.sy) / cropUi.sc;
  if (h === "move") {
    cropUi.draft = cropFit({ ...o, x: clamp(o.x + dx, 0, PW - o.w), y: clamp(o.y + dy, 0, PH - o.h) });
    return cropPaint();
  }
  let l = o.x, t = o.y, r = o.x + o.w, b = o.y + o.h;
  if (h.includes("w")) l = clamp(o.x + dx, 0, r - CROP_MIN);
  if (h.includes("e")) r = clamp(r + dx, l + CROP_MIN, PW);
  if (h.includes("n")) t = clamp(o.y + dy, 0, b - CROP_MIN);
  if (h.includes("s")) b = clamp(b + dy, t + CROP_MIN, PH);
  if (q) {
    const w = r - l, hh = b - t;
    if (h.length === 2) { // corner: the opposite corner stays, the width leads
      const ax = h.includes("w") ? o.x + o.w : o.x, ay = h.includes("n") ? o.y + o.h : o.y;
      const maxW = h.includes("w") ? ax : PW - ax, maxH = h.includes("n") ? ay : PH - ay;
      const nw = Math.min(w, maxW, maxH * q), nh = nw / q;
      l = h.includes("w") ? ax - nw : ax; r = l + nw; t = h.includes("n") ? ay - nh : ay; b = t + nh;
    } else if (h === "e" || h === "w") { // side: the height follows around the middle
      const cy = o.y + o.h / 2, m = Math.min(cy, PH - cy) * 2;
      let nw = w; if (w / q > m) nw = m * q;
      if (h === "e") r = l + nw; else l = r - nw;
      t = cy - nw / q / 2; b = cy + nw / q / 2;
    } else {
      const cx = o.x + o.w / 2, m = Math.min(cx, PW - cx) * 2;
      let nh = hh; if (hh * q > m) nh = m / q;
      if (h === "s") b = t + nh; else t = b - nh;
      l = cx - nh * q / 2; r = cx + nh * q / 2;
    }
  }
  cropUi.draft = cropFit({ x: l, y: t, w: r - l, h: b - t });
  cropPaint();
});
for (const ev of ["pointerup", "pointercancel"]) $("crop-ov").addEventListener(ev, () => { cropUi.drag = null; });
$("exact").addEventListener("change", () => setTimeout(paintSteps, 0));
paintSteps();

// ------------------------------------------------------------ join clips
const jpop = () => $("join-pop");
const durOfClip = (c) => (c === state.clips[state.cur] ? state.cuts : c.cuts).reduce((t, k) => t + (k.b - k.a), 0);
function paintJoin() {
  const n = joinGroup(state.clips[state.cur]).length;
  const many = n > 1;
  $("join-btn").classList.toggle("on", many);
  $("join-badge").hidden = !many;
  $("join-badge").textContent = many ? n : "";
}
// A clip that is added with its audio tracks untouched takes over the first clip's choice when it has the same
// tracks (two replays), so "Desktop" or "Mic" doesn't drop out halfway. Its own tab shows it and can change it.
function shareTracks(host, c) {
  const live = host === state.clips[state.cur] ? state : host, names = (p) => JSON.stringify(p.audio_tracks || []);
  if (names(live.probe) !== names(c.probe) || String(c.tracks) !== "0" || c.levels.some((l) => l)) return;
  c.tracks = [...live.tracks];
  c.levels = [...live.levels];
}
function closeJoin() { jpop().hidden = true; $("join-btn").classList.remove("open"); }
function joinChanged() {
  renderJoinPop();
  renderTabs();
  updatePlan();
}
function renderJoinPop() {
  const cur = state.clips[state.cur];
  if (!cur) return closeJoin();
  const host = hostOf(cur), group = joinGroup(cur);
  const thumb = (c) => (c.thumb ? `<img src="${c.thumb}" alt="" />` : "<i></i>");
  const rows = group.map((c, i) => `<div class="jr${c === cur ? " cur" : ""}" data-id="${c.id}">
      <span class="jn">${i + 1}</span><span class="jt">${thumb(c)}</span>
      <span class="jm"><b>${escapeHtml(stemOf(c.path))}</b><small class="num">${fmt(durOfClip(c))}${c === host ? " · first" : ""}</small></span>
      ${i ? `<button class="jb" data-act="up" title="Move earlier"${i === 1 ? " disabled" : ""}>↑</button><button class="jb" data-act="down" title="Move later"${i === group.length - 1 ? " disabled" : ""}>↓</button><button class="jb" data-act="rm" title="Remove from the join">✕</button>` : ""}
    </div>`).join("");
  const spare = state.clips.filter((c) => !group.includes(c) && c.joinedInto == null && !c.joins?.length);
  const add = spare.map((c) => `<div class="jr add" data-add="${c.id}"><span class="jn">＋</span><span class="jt">${thumb(c)}</span><span class="jm"><b>${escapeHtml(stemOf(c.path))}</b><small class="num">${fmt(durOfClip(c))}</small></span></div>`).join("");
  const total = group.reduce((t, c) => t + durOfClip(c), 0);
  jpop().innerHTML = `<h5>${group.length > 1 ? "Joined clips" : "Join onto the end of this clip"}</h5>${group.length > 1 ? rows : ""}${group.length > 1 && spare.length ? '<h5 class="sub">Add another</h5>' : ""}${add}
    <div class="jr add" data-open="1"><span class="jn">⋯</span><span class="jm"><b>Open another file…</b></span></div>
    <div class="jfoot"><span>${group.length > 1 ? "Clips with other sizes are scaled to the first one's." : "Uses each clip's own cuts."}</span>${group.length > 1 ? `<b class="num">${fmt(total)}</b>` : ""}</div>`;
}
function openJoin() {
  if (!state.probe || state.exporting) return;
  renderJoinPop();
  const r = $("join-btn").getBoundingClientRect(), p = jpop();
  p.hidden = false;
  p.style.left = Math.max(8, Math.min(Math.round(r.left - 20), innerWidth - p.offsetWidth - 12)) + "px";
  p.style.top = Math.max(8, Math.round(r.top - p.offsetHeight - 8)) + "px";
  $("join-btn").classList.add("open");
}
$("join-btn").onclick = (e) => { e.stopPropagation(); jpop().hidden ? openJoin() : closeJoin(); };
jpop().onclick = (e) => {
  e.stopPropagation();
  const cur = state.clips[state.cur], host = hostOf(cur);
  const btn = e.target.closest(".jb");
  const row = e.target.closest(".jr");
  if (!row || !host) return;
  if (row.dataset.open) { closeJoin(); return void pickFile(); }
  if (row.dataset.add) {
    const c = clipById(Number(row.dataset.add));
    if (c) { shareTracks(host, c); (host.joins ||= []).push(c.id); c.joinedInto = host.id; joinChanged(); }
    return;
  }
  const c = clipById(Number(row.dataset.id));
  if (!c) return;
  if (btn && btn.dataset.act) {
    const at = host.joins.indexOf(c.id);
    if (btn.dataset.act === "rm") { host.joins.splice(at, 1); c.joinedInto = null; }
    else {
      const to = at + (btn.dataset.act === "up" ? -1 : 1);
      if (to >= 0 && to < host.joins.length) [host.joins[at], host.joins[to]] = [host.joins[to], host.joins[at]];
    }
    return joinChanged();
  }
  closeJoin(); // click a clip: go edit its cuts
  if (c !== cur) showEntry(entryOfClip(c));
};
document.addEventListener("pointerdown", (e) => { if (!jpop().hidden && !e.target.closest("#join-pop, #join-btn")) closeJoin(); });

function seek(t) {
  video.currentTime = clamp(t, 0, dur());
  renderTimeline();
}

let drag = null;
let scrubSound = false, scrubTimer = null, lastScrub = 0;

// Play a short slice of audio at the new position while dragging (only when paused).
function scrubAudio() {
  if (!scrubSound || video.muted || gainOff()) return;
  const now = performance.now();
  if (now - lastScrub < 90) return;
  lastScrub = now;
  video.play().catch(() => {});
  clearTimeout(scrubTimer);
  scrubTimer = setTimeout(() => video.pause(), 80);
}

const EDGE_PX = 9;
const pxToSec = (px) => (px / (timeline.getBoundingClientRect().width || 1)) * dur();

// Which other cut (if any) is under the pointer, and whether it's near one of its edges.
function hitCut(clientX) {
  const t = timeAt(clientX), e = pxToSec(EDGE_PX);
  let best = null;
  state.cuts.forEach((c, i) => {
    if (i === state.active) return;
    if (Math.abs(t - c.a) <= e) best = best ?? { i, edge: "in" };
    else if (Math.abs(t - c.b) <= e) best = best ?? { i, edge: "out" };
    else if (t > c.a && t < c.b) best = best ?? { i, edge: null };
  });
  return best;
}

// A press only becomes a drag after the pointer moved a few pixels, so a plain
// click on a handle or on the selection never nudges it.
const DRAG_PX = 4;
let press = null; // { x, t0, grab, a, b, kind: "in" | "out" | "move" }

timeline.addEventListener("pointerdown", (e) => {
  if (!state.probe || e.button !== 0) return;
  hideCtx();
  scrubSound = video.paused;
  press = null;
  drag = null;
  const c = cur();
  const t0 = timeAt(e.clientX);
  let kind = e.target.id === "h-in" ? "in" : e.target.id === "h-out" ? "out" : null;
  if (!kind) {
    const h = hitCut(e.clientX);
    if (h) {
      setActive(h.i);
      if (h.edge) kind = h.edge; // grab its edge straight away
      else drag = "seek";
    } else if (e.shiftKey && t0 > c.a && t0 < c.b) kind = "move"; // Shift+drag slides the cut; a plain drag scrubs
    else drag = "seek";
  }
  const cc = cur();
  if (kind) press = { x: e.clientX, t0, kind, a: cc.a, b: cc.b };
  timeline.setPointerCapture(e.pointerId);
  if (drag === "seek") onDrag(e);
});
timeline.addEventListener("pointermove", (e) => {
  if (press && !drag) {
    if (Math.abs(e.clientX - press.x) < DRAG_PX) return;
    drag = press.kind;
  }
  if (drag) return onDrag(e);
  const h = hitCut(e.clientX);
  const hv = h ? h.i : -1;
  if (hv !== hoverCut) {
    hoverCut = hv;
    renderTimeline();
  }
  timeline.classList.toggle("edge", !!h?.edge);
  const t = timeAt(e.clientX), c = cur();
  timeline.classList.toggle("grab", e.shiftKey && !h && t > c.a && t < c.b && e.target.id !== "h-in" && e.target.id !== "h-out");
});
timeline.addEventListener("pointerleave", () => {
  if (hoverCut !== -1) (hoverCut = -1), renderTimeline();
  timeline.classList.remove("edge");
});
timeline.addEventListener("pointerup", (e) => {
  if (drag === "in" || drag === "out" || drag === "move") edited();
  else if (press && !drag) {
    // A click: put the playhead on the handle, or where the selection was clicked.
    const c = cur();
    seek(press.kind === "in" ? c.a : press.kind === "out" ? c.b : press.t0);
  }
  press = null;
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

// How far the active cut's edges may move: up to its neighbours, never past them.
function limits() {
  const prev = state.cuts[state.active - 1], next = state.cuts[state.active + 1];
  return { lo: prev ? prev.b + GAP : 0, hi: next ? next.a - GAP : dur() };
}

function onDrag(e) {
  const t = timeAt(e.clientX), c = cur(), { lo, hi } = limits();
  if (drag === "in") {
    c.a = clamp(press.a + (t - press.t0), lo, c.b - minGap());
    seek(c.a);
  } else if (drag === "out") {
    c.b = clamp(press.b + (t - press.t0), c.a + minGap(), hi);
    seek(c.b);
  } else if (drag === "move") {
    // Slide the whole cut, keeping its length, up to its neighbours.
    const len = press.b - press.a;
    const a = clamp(press.a + (t - press.t0), lo, hi - len);
    c.a = a;
    c.b = a + len;
    seek(c.a);
  } else {
    seek(t);
  }
  scrubAudio();
}

function setIn() {
  if (!state.probe) return;
  const c = cur();
  c.a = clamp(video.currentTime, limits().lo, c.b - minGap());
  renderTimeline();
  edited();
}
function setOut() {
  if (!state.probe) return;
  const c = cur();
  c.b = clamp(video.currentTime, c.a + minGap(), limits().hi);
  renderTimeline();
  edited();
}

// ------------------------------------------------------------ several cuts
function setActive(i, seekTo = false) {
  state.active = clamp(i, 0, state.cuts.length - 1);
  if (seekTo) video.currentTime = cur().a;
  renderTimeline();
}

// Called whenever the set of cuts changed: refresh estimates, loudness, labels.
function edited() {
  updatePlan();
  scheduleLoudness();
  $("add-btn").title = "Add another cut at the playhead (A)";
}

function pushUndo(label) {
  state.undo.push({ cuts: state.cuts.map((c) => ({ ...c })), active: state.active, label });
  if (state.undo.length > 30) state.undo.shift();
}
function undo() {
  const u = state.undo.pop();
  if (!u) return;
  state.cuts = u.cuts;
  state.active = u.active;
  renderTimeline();
  edited();
  say(`Undid: ${u.label}`);
}
// A short note in the status line (only while nothing is running).
function say(text, undoable = false) {
  if (state.busy) return;
  setStatus("idle");
  $("stage").textContent = text;
  if (undoable) {
    const l = $("status-link");
    l.textContent = "Undo";
    l.onclick = undo;
  }
}

function addCut() {
  if (!state.probe) return;
  const t = video.currentTime || 0, need = minGap() * 1.5;
  // Free stretches between the existing cuts.
  const gaps = [];
  let from = 0;
  for (const c of state.cuts) {
    if (c.a - GAP - from >= need) gaps.push([from, c.a - GAP]);
    from = c.b + GAP;
  }
  if (dur() - from >= need) gaps.push([from, dur()]);
  if (!gaps.length) return say("No room for another cut.");
  const here = gaps.find(([x, y]) => t >= x && t <= y);
  const [x, y] = here ?? gaps.reduce((m, g) => (g[1] - g[0] > m[1] - m[0] ? g : m));
  const a = here ? Math.min(t, y - need) : x;
  const nc = { a: Math.max(x, a), b: Math.min(y, Math.max(x, a) + 5) };
  pushUndo("add cut");
  state.cuts.push(nc);
  state.cuts.sort((p, q) => p.a - q.a);
  state.active = state.cuts.indexOf(nc);
  seek(nc.a);
  edited();
  say(`Cut ${state.active + 1} added`, true);
}

function removeCut(i = state.active) {
  if (!multi()) return say("The last cut can't be removed.");
  pushUndo("remove cut");
  state.cuts.splice(i, 1);
  state.active = clamp(i > 0 && i >= state.cuts.length ? i - 1 : i, 0, state.cuts.length - 1);
  seek(cur().a);
  edited();
  say(`Cut ${i + 1} removed`, true);
}
function keepOnly(i) {
  if (!multi()) return;
  pushUndo("keep only one cut");
  state.cuts = [state.cuts[i]];
  state.active = 0;
  edited();
  say("Kept only this cut", true);
}
function resetCuts() {
  if (state.cuts.length === 1 && cur().a === 0 && cur().b === dur()) return;
  pushUndo("reset cuts");
  state.cuts = [{ a: 0, b: dur() }];
  state.active = 0;
  edited();
  say("Back to the whole clip", true);
}

// Right-click menu on the timeline.
timeline.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  if (!state.probe || state.busy) return;
  const t = timeAt(e.clientX);
  let i = state.cuts.findIndex((c) => t >= c.a && t <= c.b);
  if (i < 0) i = state.active;
  setActive(i);
  showCtx(e.clientX, e.clientY, [
    { label: "Remove this cut", key: "Del", off: !multi(), run: () => removeCut(i) },
    { label: "Keep only this cut", off: !multi(), run: () => keepOnly(i) },
    "sep",
    { label: "Add cut at playhead", key: "A", run: addCut },
    { label: "Reset to the whole clip", run: resetCuts },
  ]);
});

// Play only the kept parts: at the end of a cut jump to the next one, after the last one stop.
let lastTime = 0;
function playbackGuard() {
  if (drag || video.paused) return;
  const t = video.currentTime, cs = state.cuts;
  for (let i = 0; i < cs.length; i++) {
    if (lastTime < cs[i].b && t >= cs[i].b) {
      if (cs[i + 1] && cs[i + 1].a > t - 0.001) video.currentTime = cs[i + 1].a;
      else {
        video.pause();
        video.currentTime = cs[i].b;
      }
      break;
    }
  }
  lastTime = video.currentTime;
}

video.addEventListener("timeupdate", () => {
  playbackGuard();
  lastTime = video.currentTime;
  renderTimeline();
});
video.addEventListener("seeked", () => (lastTime = video.currentTime));
video.addEventListener("play", () => { $("play-btn").classList.add("on"); if (!scrubSound) $("play-btn").innerHTML = PAUSE_ICON; });
video.addEventListener("pause", () => { $("play-btn").classList.remove("on"); if (!scrubSound) $("play-btn").innerHTML = PLAY_ICON; });
window.addEventListener("resize", renderTimeline);

// Smooth playhead while playing.
let ticking = false;
function tick() {
  ticking = !video.paused;
  if (!ticking) return;
  playbackGuard();
  renderTimeline();
  requestAnimationFrame(tick);
}
video.addEventListener("play", () => { if (!ticking) tick(); });

function togglePlay() {
  if (!state.probe) return;
  if (video.paused) {
    // Playing from the end of the last cut starts again from the first one.
    const last = state.cuts[state.cuts.length - 1];
    if (Math.abs(video.currentTime - last.b) < 0.05) video.currentTime = state.cuts[0].a;
    else if (multi() && !state.cuts.some((c) => video.currentTime >= c.a && video.currentTime < c.b)) {
      const nx = state.cuts.find((c) => c.a > video.currentTime);
      if (nx) video.currentTime = nx.a; // in a gap: continue with the next cut
    }
    lastTime = video.currentTime;
    video.play();
  } else video.pause();
}

$("play-btn").onclick = togglePlay;
$("add-btn").onclick = addCut;
$("in-btn").onclick = setIn;
$("out-btn").onclick = setOut;
video.onclick = togglePlay;

// ------------------------------------------------------------ master gain
let audio = null; // { ctx, gain, master, an }, or false when Web Audio can't be used
// The bar on the right is the master gain: it sets the preview's loudness and is applied to the
// exported clip too (0 dB leaves the sound as it is). Mute only silences the preview.
const volEl = $("volume");
const GAIN_MIN = -60, GAIN_MAX = 12;
let gainDb = clamp(Number(localStorage.getItem("gainDb") ?? 0) || 0, GAIN_MIN, GAIN_MAX);
video.muted = localStorage.getItem("muted") === "1";
const gainOff = () => gainDb <= GAIN_MIN + 0.01;
const masterDb = () => (gainOff() ? -60 : Math.round(gainDb * 10) / 10);
// Boosting needs the player's sound in Web Audio; without it the element's volume can only turn it down.
function applyGain() {
  const lin = gainOff() ? 0 : 10 ** (gainDb / 20);
  if (audio && audio.master) {
    audio.master.gain.value = lin;
    video.volume = 1;
  } else video.volume = Math.min(1, lin);
}
function saveVolume() {
  localStorage.setItem("gainDb", gainDb);
  localStorage.setItem("muted", video.muted ? "1" : "0");
  applyGain();
  renderVolume();
}
function renderVolume() {
  volEl.value = gainDb;
  $("vol-pct").textContent = (gainOff() ? "−∞" : (gainDb > 0.04 ? "+" : gainDb < -0.04 ? "−" : "") + Math.abs(gainDb).toFixed(1)) + "\ndB";
  $("vol-btn").textContent = video.muted || gainOff() ? "🔇" : gainDb < -12 ? "🔉" : "🔊";
  $("vol-btn").title = "Mute the preview (M). The bar above is the gain of the exported clip too";
}
volEl.addEventListener("input", () => {
  gainDb = clamp(Number(volEl.value), GAIN_MIN, GAIN_MAX);
  if (Math.abs(gainDb) < 0.6) gainDb = 0; // snaps to 0 dB
  video.muted = false;
  saveVolume();
});
volEl.addEventListener("dblclick", () => { gainDb = 0; saveVolume(); }); // back to 0 dB
function toggleMute() {
  if (gainOff()) gainDb = 0;
  video.muted = !video.muted;
  saveVolume();
}
function nudgeVolume(d) {
  video.muted = false;
  gainDb = clamp(Math.round(gainDb + d * 20), GAIN_MIN, GAIN_MAX); // 0.05 = 1 dB
  saveVolume();
}
$("vol-btn").onclick = toggleMute;
applyGain();
renderVolume();

// ------------------------------------------------------------ normalize preview
// With "Normalize audio" ticked the preview is played at roughly the level the export will have:
// FFmpeg measures the loudness of the selected cuts, and a gain brings that to -14 LUFS.
// It's an approximation (the export evens out peaks as well), and the preview can only be
// boosted once the player's audio goes through the Web Audio API.
const TARGET_LUFS = -14;
let loudTimer = null, loudSeq = 0;

function setNormNote(html) {
  $("norm-note").hidden = !html;
  $("norm-note").innerHTML = html ?? "";
}

async function ensureAudioGraph() {
  if (audio) return true;
  if (audio === false) return false;
  // The player must be allowed to hand its audio to Web Audio (CORS); reload it that way.
  const src = video.getAttribute("src");
  if (!src) return false; // nothing loaded yet; try again after the next measurement
  const t = video.currentTime, wasPlaying = !video.paused;
  const reload = (cors) =>
    new Promise((res) => {
      video.crossOrigin = cors ? "anonymous" : null;
      const done = (ok) => (video.removeEventListener("loadeddata", onOk), video.removeEventListener("error", onErr), clearTimeout(to), res(ok));
      const onOk = () => done(true), onErr = () => done(false);
      const to = setTimeout(() => done(false), 5000);
      video.addEventListener("loadeddata", onOk);
      video.addEventListener("error", onErr);
      video.src = src;
      video.load();
    });
  if (src && !(await reload(true))) {
    await reload(false);
    video.currentTime = t;
    audio = false;
    return false;
  }
  try {
    const ctx = new AudioContext();
    const node = ctx.createMediaElementSource(video);
    const gain = ctx.createGain();
    const master = ctx.createGain(); // the master gain bar
    const limiter = ctx.createDynamicsCompressor(); // keeps a boosted preview from clipping
    limiter.threshold.value = -2;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.1;
    node.connect(gain).connect(master).connect(limiter).connect(ctx.destination);
    const an = ctx.createAnalyser(); // drives the level meter in the volume bar
    an.fftSize = 1024;
    limiter.connect(an);
    ctx.resume?.();
    audio = { ctx, gain, master, an };
  } catch (e) {
    audio = false;
  }
  video.currentTime = t;
  applyGain();
  if (wasPlaying) video.play().catch(() => {});
  return !!audio;
}

function applyLoudness() {
  if (audio) audio.gain.gain.value = 1;
  const on = $("normalize").checked && !$("normalize").disabled;
  if (!on || !state.probe) return setNormNote(null);
  const L = state.loud;
  if (!L || L.key !== loudKey()) return;
  if (!isFinite(L.lufs)) return setNormNote("Preview isn't normalized · no sound in the selection");
  const db = clamp(TARGET_LUFS - L.lufs, -24, 15);
  if (audio) audio.ctx.resume?.(), (audio.gain.gain.value = 10 ** (db / 20));
  setNormNote(audio ? `Preview normalized <b>${db >= 0 ? "+" : "−"}${Math.abs(db).toFixed(1)} dB</b> · approximate` : "Preview can't be normalized here · export still will be");
}
const loudKey = () => `${state.probe?.path}|${state.tracks}|${state.levels}|${state.cuts.map((c) => c.a.toFixed(2) + "-" + c.b.toFixed(2)).join(",")}`;

function scheduleLoudness() {
  clearTimeout(loudTimer);
  const on = $("normalize").checked && !$("normalize").disabled;
  if (!on || !state.probe) return applyLoudness();
  if (state.loud?.key === loudKey()) return applyLoudness();
  setNormNote("Measuring loudness…");
  loudTimer = setTimeout(async () => {
    const seq = ++loudSeq, key = loudKey(), probe = state.probe;
    const segments = state.cuts.map((c) => [c.a, c.b]);
    let lufs = -Infinity;
    try {
      lufs = await invoke("measure_loudness", { path: probe.path, segments, tracks: state.tracks, levels: state.levels });
    } catch (e) {
      if (seq === loudSeq && state.probe === probe) return setNormNote("Couldn't measure loudness for the preview");
      return;
    }
    if (seq !== loudSeq || state.probe !== probe) return;
    state.loud = { key, lufs };
    await ensureAudioGraph();
    applyLoudness();
  }, 450);
}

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
$("mute").onchange = () => (syncAudioOpts(), renderTracks(), updatePlan(), scheduleLoudness());
$("normalize").addEventListener("change", () => (updatePlan(), scheduleLoudness()));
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

// The export job for a clip (the editor's working copy, or a saved clip from the list).
function jobFrom(c) {
  return {
    segments: c.cuts.map((x) => [x.a, x.b]),
    name: c.outName?.trim() || null,
    target_mb: c.targetMb === "" ? null : Number(c.targetMb),
    exact: c.exact,
    mute: c.mute,
    gpu: useGpu(),
    normalize: c.normalize && !c.mute && !!c.probe.has_audio,
    master_db: masterDb() === 0 || c.mute || !c.probe.has_audio ? 0 : masterDb(),
    tracks: validTracks(c.tracks, c.probe),
    levels: validLevels(c.levels, c.probe),
    crop: validCrop(c.crop, c.probe) ? [c.crop.x, c.crop.y, c.crop.w, c.crop.h] : null,
    parts: (c.joins || []).map(clipById).filter(Boolean).map((x) => {
      const live = x === state.clips[state.cur]; // the clip on screen has newer cuts than its saved copy
      const s = live ? state : x;
      return { probe: s.probe, segments: s.cuts.map((k) => [k.a, k.b]), tracks: validTracks(s.tracks, s.probe), levels: validLevels(s.levels, s.probe) };
    }),
  };
}
// The plan and estimates always describe the whole join, also while one of its other clips is on screen.
const job = () => {
  const c = state.clips[state.cur], h = hostOf(c);
  return h && h !== c ? jobFrom(h) : jobFrom(workClip());
};

let planOk = false;
async function updatePlan() {
  if (!state.probe) return;
  const forProbe = state.probe;
  try {
    const cc = state.clips[state.cur], hh = hostOf(cc);
    const p = await invoke("plan", { job: job(), probe: hh && hh !== cc ? hh.probe : forProbe });
    if (state.probe !== forProbe) return; // switched to another clip meanwhile
    const codec = `H.264${useGpu() ? ` · ${state.gpuName} GPU` : ""}`;
    $("est-src").textContent = fmtMb(p.src_est_mb);
    $("est-src-label").textContent = multi() ? `${state.cuts.length} cuts as-is` : "Selection as-is";
    showOutName(p);
    if (p.mode === "copy") {
      setEst(`~${fmtMb(p.est_mb)}`);
      $("est-spec").innerHTML = `original quality<br>no re-encode`;
    } else if (p.mode === "reencode") {
      setEst("varies");
      $("est-spec").innerHTML = `${p.width}×${p.height} · ${Math.round(p.fps)} fps<br>high quality · ${codec}`;
    } else {
      setEst(`≤ ${Number(state.targetMb)} MB`);
      $("est-spec").innerHTML = `${p.width}×${p.height} · ${Math.round(p.fps)} fps<br>${p.video_kbps.toLocaleString("en-US")} kbps · ${codec}`;
    }
    $("est").title = p.summary;
    paintSteps();
    paintJoin();
    $("est").hidden = false;
    $("plan-err").hidden = true;
    planOk = true;
  } catch (e) {
    $("est").hidden = true;
    $("plan-err").hidden = false;
    $("plan-err").textContent = String(e);
    planOk = false;
    $("outname").hidden = true;
  }
  // A clip that was exported and then edited needs exporting again.
  const c = hostOf(state.clips[state.cur]);
  if (c && c.status === "done" && c.sig && planOk && c.sig !== JSON.stringify(job())) {
    c.status = "ready";
    joinMembers(c).forEach((m) => { m.status = "ready"; });
    renderClipList();
  }
  renderExportBtn();
}

// ------------------------------------------------------------ output name
const defaultStem = () => (state.probe ? `${stemOf(state.probe.path)}_clip` : "");
function syncNameInput() {
  if (document.activeElement !== $("out-name")) $("out-name").value = state.outName ?? defaultStem();
  fitNameInput();
}
function fitNameInput() {
  const i = $("out-name");
  i.style.width = ""; // fixed width from the stylesheet, so the field never jumps while typing
}
function showOutName(p) {
  const w = $("outname");
  w.hidden = !!$("status").className.match(/busy|ok|error/);
  syncNameInput();
  $("out-ext").textContent = p.out_name.slice(p.out_name.lastIndexOf("."));
  w.classList.toggle("taken", p.out_renamed);
  $("out-taken").textContent = p.out_renamed ? `exists · will save as ${p.out_name}` : "";
}
let nameTimer;
$("out-name").addEventListener("input", () => {
  const v = $("out-name").value;
  state.outName = v === defaultStem() ? null : v;
  fitNameInput();
  clearTimeout(nameTimer);
  nameTimer = setTimeout(updatePlan, 200);
});
$("out-name").addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    state.outName = null;
    syncNameInput();
    updatePlan();
    e.target.blur();
  }
});
$("out-name").addEventListener("blur", () => {
  if (!$("out-name").value.trim()) state.outName = null;
  syncNameInput();
});

// ------------------------------------------------------------ status + export
let exportStart = 0;

// opts.segs: one entry per clip of a multi-clip export ({ s: "ok" | "run" | "err" | "wait", f: 0..1 }).
function setStatus(kind, opts = {}) {
  const st = $("status");
  st.className = `panel ${kind}`;
  $("stage").textContent = opts.stage ?? "";
  $("eta").textContent = opts.eta ?? "";
  $("pct").textContent = opts.pct != null ? `${Math.floor(opts.pct * 100)}%` : "";
  setBar($("pfill"), opts.fill ?? 0);
  const qc = $("qcount");
  qc.hidden = !opts.count;
  qc.textContent = opts.count ?? "";
  qc.className = `cnt num ${kind === "ok" ? "ok" : kind === "error" ? "err" : ""}`;
  renderSegs(opts.segs);
  const link = $("status-link");
  link.textContent = opts.link ?? "";
  link.onclick = opts.onLink ?? null;
  const link2 = $("status-link2");
  link2.textContent = opts.link2 ?? "";
  link2.onclick = opts.onLink2 ?? null;
  $("details").hidden = true;
  if (kind === "idle") {
    $("stage").textContent = state.probe
      ? state.queue.includes(state.clips[state.cur]) ? `Queued · #${state.queue.indexOf(state.clips[state.cur]) + 1} in line`
      : multi() ? `Ready · ${state.cuts.length} cuts are joined into one file` : "Ready"
      : "";
    $("outname").hidden = !state.probe || !planOk;
  }
}

// The status panel belongs to the tab on screen: a running export shows its progress only on its own tab.
function clipStatus(c, kind, opts = {}) {
  c.view = kind === "busy" ? { kind, opts } : null;
  if (state.clips[state.cur] === c) setStatus(kind, opts);
}
function applyClipStatus() {
  const c = state.clips[state.cur];
  if (c?.view) setStatus(c.view.kind, c.view.opts);
  else setStatus("idle");
}

// The progress bar is split in one piece per clip when several are exported.
function renderSegs(segs) {
  const bar = $("pbar"), box = $("pseg");
  bar.classList.toggle("multi", !!segs);
  box.hidden = !segs;
  if (!segs) return;
  while (box.children.length > segs.length) box.lastChild.remove();
  while (box.children.length < segs.length) box.appendChild(document.createElement("div")).appendChild(document.createElement("i"));
  segs.forEach((g, k) => {
    box.children[k].className = `s ${g.s}`;
    setBar(box.children[k].firstChild, g.s === "ok" || g.s === "err" ? 1 : g.f || 0);
  });
}

const pending = () => state.clips.filter((c) => c.status === "ready" || c.status === "error");

function setEst(text) {
  const el = $("est-out");
  if (el.textContent === text) return;
  el.textContent = text;
  el.classList.remove("bump"); void el.offsetWidth; el.classList.add("bump");
}

function renderExportBtn() {
  const b = $("export-btn");
  if (b.classList.contains("done") && !state.exporting) return;
  // Every tab exports on its own, one at a time: while one runs, the other tabs can queue theirs (and unqueue again).
  const cur = hostOf(state.clips[state.cur]);
  const qi = state.queue.indexOf(cur);
  if (state.exporting && cur === runClip) {
    b.classList.remove("done");
    b.classList.add("cancel");
    b.innerHTML = "Cancel";
    b.disabled = false;
  } else if (state.exporting && qi >= 0) {
    b.classList.add("cancel");
    b.innerHTML = `Unqueue<small>queued #${qi + 1}</small>`;
    b.disabled = false;
  } else if (state.exporting) {
    b.classList.remove("cancel");
    b.innerHTML = "Queue";
    b.disabled = !cur || !planOk || !state.probe;
  } else {
    b.classList.remove("cancel");
    b.innerHTML = "Export";
    b.disabled = state.busy || !planOk || !state.probe;
  }
  renderClipFoot();
}

function setBusy(b) {
  state.busy = b;
  $("snap-btn").disabled = b;
  renderExportBtn();
}

// Fraction of the clip being exported; drives the bar and the clip's thumbnail.
// Windows taskbar progress: the update beats an export, which beats a link download.
let tbLast = "";
function refreshTaskbar() {
  let status = "none", pct = 0;
  if (upd.installing) { status = upd.pct >= 0 ? "normal" : "indeterminate"; pct = Math.max(0, upd.pct || 0); }
  else if (state.exporting && runClip) { status = "normal"; pct = runClip.prog || 0; }
  else {
    const cur = dl.jobs.find((j) => j.state === "run");
    if (cur) { const p = cur.phase === "download" && cur.pct >= 0 ? cur.pct : -1; status = p >= 0 ? "normal" : "indeterminate"; pct = Math.max(0, p); }
  }
  const key = status + ":" + Math.round(pct * 100);
  if (key === tbLast) return;
  tbLast = key;
  try { window.__TAURI__.window.getCurrentWindow().setProgressBar({ status, progress: Math.round(pct * 100) }).catch(() => {}); } catch {}
}
let runInfo = null; // { name, done, total }
let runClip = null;
listen("progress", ({ payload }) => {
  const pct = payload.pct;
  if (!state.exporting) {
    // preview conversion
    if (state.busy) setStatus("busy", { stage: payload.stage, pct, fill: pct });
    return;
  }
  if (!runClip) return;
  let eta = "";
  const elapsed = (Date.now() - exportStart) / 1000;
  if (pct > 0.03 && elapsed > 2) eta = `~${fmtShort((elapsed / pct) * (1 - pct))} left`;
  runClip.prog = pct;
  refreshTaskbar();
  const pg = document.querySelector(`.tab[data-uid="c${runClip.id}"] .pg`);
  if (pg) setBar(pg, pct);
  if (runInfo.total > 1) {
    clipStatus(runClip, "busy", {
      stage: `Exporting ${runClip.name} · ${payload.stage}`, eta, pct, fill: 0,
      count: `${runInfo.done + 1} of ${runInfo.total}`, segs: runSegs(pct),
    });
  } else clipStatus(runClip, "busy", { stage: payload.stage, eta, pct, fill: pct });
});

function runSegs(frac) {
  const segs = [];
  for (let k = 0; k < runInfo.total; k++) segs.push(k < runInfo.done ? { s: runInfo.errs.has(k) ? "err" : "ok" } : k === runInfo.done ? { s: "run", f: frac } : { s: "wait" });
  return segs;
}

// Exports the clip of the current tab (each tab exports on its own).
async function doExport(queued) {
  if (state.exporting) return;
  if (queued) queued = hostOf(queued);
  if (!queued && (!state.probe || !planOk)) return;
  if (!queued) saveCurrent();
  if (state.busy) { // a preview is being converted: export right after it
    const c = queued || hostOf(state.clips[state.cur]);
    if (!state.queue.includes(c)) state.queue.push(c);
    renderClipList();
    return;
  }
  const single = true;
  video.pause();
  state.exporting = true;
  window.dxLook?.activity("run");
  runInfo = { done: 0, total: 0, errs: new Set() };
  renderExportBtn();
  renderClipList();
  const outs = [], failed = [];
  let cancelled = false;
  const cur = queued || hostOf(state.clips[state.cur]);
  const next = () => (runInfo.done === 0 ? cur : undefined);
  try {
    for (let c; (c = next()); ) {
      runInfo.total = 1;
      c.tried = true;
      runInfo.name = c.name = fileName(c.path);
      runClip = c;
      if (state.clips[state.cur] === c) saveCurrent();
      c.status = "running";
      c.prog = 0;
      renderClipList();
      exportStart = Date.now();
      const multiRun = runInfo.total > 1;
      clipStatus(c, "busy", multiRun
        ? { stage: `Starting ${c.name}…`, count: `${runInfo.done + 1} of ${runInfo.total}`, segs: runSegs(0) }
        : { stage: "Starting…", pct: 0, fill: 0 });
      try {
        await previewStop;
        const j = jobFrom(c);
        const out = await invoke("export", { job: j, probe: c.probe });
        c.status = "done";
        c.result = { path: out.path, size: out.size_bytes };
        // Rare, but it must not pass unnoticed: even the last attempt came out too big.
        let note = j.target_mb && out.size_bytes > j.target_mb * 1e6 ? ` · over the ${Number(j.target_mb)} MB limit` : "";
        if (single && $("copy").checked) {
          try { await invoke("copy_files_to_clipboard", { paths: [out.path] }); note += " · copied"; } catch (e) { note += " · couldn't copy"; }
        }
        if ($("delorig").checked && out.size_bytes > 0 && out.path !== c.path) note += await recycleOriginal(c, out);
        c.outName = null;
        if (state.clips[state.cur] === c) { state.outName = null; syncNameInput(); }
        c.sig = JSON.stringify(jobFrom(c));
        outs.push({ ...c.result, note });
      } catch (e) {
        const msg = String(e);
        if (msg === "Cancelled") {
          c.status = "ready";
          cancelled = true;
          break;
        }
        c.status = "error";
        c.err = msg;
        failed.push(c);
        runInfo.errs.add(runInfo.done);
      }
      runInfo.done++;
    }
  } finally {
    state.exporting = false;
    runClip = null;
    for (const m of joinMembers(cur)) { m.status = cur.status === "running" ? "ready" : cur.status; m.result = cur.result; }
    refreshTaskbar();
    state.clips.forEach((c) => { delete c.tried; delete c.hold; });
    renderClipList();
    renderExportBtn();
  }
  window.dxLook?.activity(!cancelled && !failed.length && outs.length ? "done" : "");
  summarize(outs, failed, cancelled, single, cur);
  if (pendingPreview) {
    const { probe, remux } = pendingPreview;
    pendingPreview = null;
    // Wait for it: the preview and the next queued export would otherwise share the one FFmpeg runner.
    if (state.probe === probe) await usePreview(remux);
  }
  runNextQueued();
}
// Starts the next queued tab's export (queued tabs that were closed or already exported are skipped).
function runNextQueued() {
  if (state.exporting || state.busy) return; // goes on when that is done
  while (state.queue.length) {
    const c = hostOf(state.queue.shift());
    if (!state.clips.includes(c) || c.status === "running" || c.status === "done") continue;
    renderClipList();
    doExport(c);
    return;
  }
  renderClipList();
  renderExportBtn();
}

function kickQueue() {
  if (state.queue.length) runNextQueued();
}

// Move the original to the Recycle Bin; the clip then points at the exported file.
async function recycleOriginal(c, out) {
  const i = state.clips.indexOf(c), isCur = i === state.cur;
  const orig = c.path;
  if (isCur) {
    video.pause();
    video.removeAttribute("src"); // let go of the file before moving it
    video.load();
  }
  try {
    await invoke("recycle_file", { path: orig });
  } catch (e) {
    if (isCur && state.probe?.path === orig) {
      video.src = convertFileSrc(orig);
      video.load();
    }
    return ` · original kept (${e})`;
  }
  try {
    const status = c.status, result = c.result;
    const p = await invoke("probe", { path: out.path });
    const nc = { ...c, path: out.path, probe: p, tracks: [0], levels: [], crop: null, cuts: [{ a: 0, b: p.duration }], active: 0, undo: [], outName: null, status, result, sig: null, thumb: null, t: 0 };
    state.clips[i] = nc;
    if (runClip === c) runClip = nc;
    if (isCur) applyClip(nc);
  } catch (e) {
    /* the exported file will show up as soon as it's opened */
  }
  return " · original in Recycle Bin";
}

function summarize(outs, failed, cancelled, single, clip) {
  const setStatus = (k, o) => (clip ? clipStatus(clip, k, o) : window.setStatus(k, o)); // only touches the panel when that tab is on screen
  const total = outs.length + failed.length;
  const segs = state.clips.length > 1 && total > 1 ? [...outs.map(() => ({ s: "ok" })), ...failed.map(() => ({ s: "err" }))] : null;
  if (cancelled) {
    setStatus("idle");
    if (!clip || state.clips[state.cur] === clip) $("stage").textContent = outs.length ? `Cancelled · ${outs.length} clip${outs.length === 1 ? "" : "s"} already exported` : "Cancelled";
    return;
  }
  if (!total) return setStatus("idle");
  if (failed.length) {
    const first = failed[0].err.split("\n").filter(Boolean).pop() || failed[0].err;
    setStatus("error", {
      stage: single ? `✕ Failed: ${first}` : `✕ ${failed.length} of ${total} failed: ${fileName(failed[0].path)} · ${first}`,
      fill: single ? 0.04 : 0, segs, count: single ? null : `${outs.length} of ${total}`,
      link: "Details",
      onLink: (ev) => { ev.stopPropagation(); $("details").hidden = !$("details").hidden; },
    });
    if (!clip || state.clips[state.cur] === clip) $("details").textContent = failed.map((c) => (single ? "" : `${fileName(c.path)}\n`) + c.err).join("\n\n");
    return;
  }
  if (total === 1) return showDone(outs[0].path, outs[0].size, outs[0].note, clip);
  const mb = outs.reduce((t, o) => t + o.size, 0) / 1e6;
  celebrate(`All ${total} clips exported`, `${fmtMb(mb)} total`, outs[outs.length - 1].path);
  setStatus("ok", {
    stage: `All ${total} clips exported · ${fmtMb(mb)} total`, fill: 1, segs, count: `${total} of ${total}`,
    link: "Show in folder", onLink: () => revealItemInDir(outs[outs.length - 1].path),
    link2: $("copy").checked ? "Copy all files" : "",
    onLink2: async () => {
      try { await invoke("copy_files_to_clipboard", { paths: outs.map((o) => o.path) }); $("status-link2").textContent = "Copied"; } catch (e) { $("status-link2").textContent = "Couldn't copy"; }
    },
  });
  if (!clip || state.clips[state.cur] === clip) $("stage").title = outs.map((o) => o.path).join("\n");
}

document.addEventListener("click", (e) => {
  if (!$("details").hidden && !$("details").contains(e.target)) $("details").hidden = true;
});

// Small payoff after an export: the button flips to a green "Done" for a moment and a toast slides in.
let toastTimer = 0, doneTimer = 0;
function celebrate(title, sub, path) {
  const b = $("export-btn");
  clearTimeout(doneTimer);
  b.classList.add("done");
  b.innerHTML = '<svg class="ck" viewBox="0 0 16 16" fill="none"><path d="M3.5 8.5l3 3 6-7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>Done';
  doneTimer = setTimeout(() => { b.classList.remove("done"); renderExportBtn(); }, 2200);
  const t = $("toast");
  $("toast-t").textContent = title;
  $("toast-s").textContent = sub.replace(/^ · /, "");
  const a = $("toast-a");
  a.hidden = !path; a.textContent = "Show in folder";
  a.onclick = () => { revealItemInDir(path); t.classList.remove("show"); };
  t.classList.remove("show"); void t.offsetWidth; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 4800);
}

// "✓ Saved …" line with Show in folder / Rename.
function showDone(path, size, note, clip) {
  celebrate(`Saved ${fileName(path)}`, `${fmtMb(size / 1e6)}${note}`, path);
  (clip ? (k, o) => clipStatus(clip, k, o) : setStatus)("ok", {
    stage: `✓ Saved ${fileName(path)} · ${fmtMb(size / 1e6)}${note}`,
    fill: 1,
    link: "Show in folder",
    onLink: () => revealItemInDir(path),
    link2: "Rename",
    onLink2: () => renameDone(path, size, note),
  });
  $("stage").title = path;
}

function renameDone(path, size, note) {
  const stage = $("stage");
  const input = document.createElement("input");
  input.className = "rn";
  input.spellcheck = false;
  input.value = stemOf(path);
  stage.textContent = "";
  stage.append("Rename to ", input);
  input.focus();
  input.select();
  let finished = false;
  const finish = async (commit) => {
    if (finished) return;
    finished = true;
    let np = path;
    const name = input.value.trim();
    if (commit && name && name !== stemOf(path)) {
      try {
        const wasOpen = state.probe?.path === path;
        if (wasOpen) {
          video.pause();
          video.removeAttribute("src");
          video.load(); // let go of the file so Windows allows the rename
        }
        np = await invoke("rename_file", { path, name });
        if (wasOpen) await addClip(np, { replace: state.cur });
      } catch (e) {
        if (state.probe?.path === path && !video.getAttribute("src")) {
          video.src = convertFileSrc(path);
          video.load();
        }
        showDone(path, size, note);
        return setStatus("error", { stage: `✕ ${e}`, fill: 0.04 });
      }
    }
    showDone(np, size, note);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
    e.stopPropagation();
  });
  input.addEventListener("blur", () => finish(true));
}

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

$("export-btn").onclick = () => {
  if (!state.exporting) return doExport();
  const cur = hostOf(state.clips[state.cur]);
  if (cur === runClip) return invoke("cancel");
  const qi = state.queue.indexOf(cur);
  if (qi >= 0) state.queue.splice(qi, 1);
  else if (cur && planOk && state.probe) { saveCurrent(); state.queue.push(cur); }
  renderExportBtn();
  renderClipList();
};
function setInfoHidden(h) {
  $("player-wrap").classList.toggle("info-hidden", h);
  localStorage.setItem("infoHidden", h ? "1" : "");
}
setInfoHidden(!!localStorage.getItem("infoHidden"));
$("info-hide").onclick = () => setInfoHidden(true);
$("info-btn").onclick = () => setInfoHidden(false);

// Fullscreen preview: the player area goes fullscreen; after 2.5 s without the mouse moving, the overlays and the cursor hide.
const FS_IN = $("fs-btn").innerHTML;
const FS_OUT = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2.5V6H2.5M13.5 6H10V2.5M10 13.5V10h3.5M2.5 10H6v3.5"/></svg>';
let fsIdle = 0;
const toggleFs = () => (document.fullscreenElement ? document.exitFullscreen() : $("player-wrap").requestFullscreen()).catch(() => {});
$("fs-btn").onclick = toggleFs;
$("video").addEventListener("dblclick", toggleFs);
const fsWake = () => {
  const w = $("player-wrap");
  w.classList.remove("idle");
  clearTimeout(fsIdle);
  if (document.fullscreenElement === w) fsIdle = setTimeout(() => w.classList.add("idle"), 2500);
};
$("player-wrap").addEventListener("mousemove", fsWake);
document.addEventListener("fullscreenchange", () => {
  const on = document.fullscreenElement === $("player-wrap");
  $("fs-btn").innerHTML = on ? FS_OUT : FS_IN;
  $("fs-btn").title = on ? "Leave fullscreen (Esc)" : "Fullscreen preview (double-click the picture, Esc to leave)";
  fsWake();
});


// ------------------------------------------------------------ tabs (clips and screenshots)
const entryOfClip = (c) => state.order.find((e) => e.kind === "clip" && e.key === c.id);
const entryOf = (ref) => state.order.find((e) => e.ref === ref); // any tab that isn't a clip
// The full-window editors, by tab kind. A new kind of tab only has to be added here (and in editorFor): switching tabs,
// Ctrl+W, Ctrl+Tab, closing, renaming and restoring the session all go through this list. Each one offers open, activate,
// hide, hidden, active, renamed and close, and sends "<kind>-opened", "<kind>-change" and "<kind>-closed".
// An editor that is a page in a frame also needs bridgeFrame (frame-bridge.js), or the app never sees its keys.
const EDITORS = { shot: window.shotEd, text: window.textEd, canvas: window.canvasEd };
const editorFor = (path) => (IMAGE_RE.test(path) ? EDITORS.shot : TEXT_VIEW_RE.test(path) ? EDITORS.text : CANVAS_RE.test(path) ? EDITORS.canvas : null);
const isOpen = (ed) => !!ed.active && !ed.hidden();
const openEditor = () => Object.values(EDITORS).find(isOpen);
const overlayOpen = () => !!openEditor(); // a full-window editor tab covers the clip editor and the library
const hideEditors = (but) => { for (const ed of Object.values(EDITORS)) if (ed !== but) ed.hide(); };

// The tab on screen: a uid, or null while the library is shown.
function activeUid() {
  const ed = openEditor();
  if (ed) return ed.active.uid;
  const c = state.clips[state.cur];
  return !app.classList.contains("empty") && c ? "c" + c.id : null;
}

function showLibrary() {
  video.pause();
  saveCurrent();
  hideEditors();
  app.classList.add("empty");
  renderTabs();
  refreshLibrary();
}
function showEntry(e) {
  if (!e) return showLibrary();
  video.pause();
  const ed = EDITORS[e.kind];
  if (ed) {
    saveCurrent();
    hideEditors(ed);
    ed.activate(e.ref);
  } else {
    hideEditors();
    const i = state.clips.findIndex((c) => c.id === e.key);
    if (i >= 0) switchTo(i);
  }
  renderTabs();
}
// After a tab went away: show its neighbour (like a browser), or the library when none is left.
function afterRemove(pos, wasActive) {
  if (wasActive) showEntry(state.order[Math.min(pos, state.order.length - 1)]);
  else renderTabs();
}
function cycleTab(d) {
  const n = state.order.length;
  if (n < 2) return;
  const at = state.order.findIndex((e) => e.uid === activeUid());
  showEntry(state.order[(at < 0 ? (d > 0 ? 0 : n - 1) : (at + d + n) % n)]);
}

function clipDot(c) {
  if (c.status === "running") return "run";
  if (c.status === "done") return "ok";
  if (c.status === "error") return "err";
  return state.queue.includes(c) ? "wait" : "ready";
}
function clipTip(c) {
  const n = c.cuts.length, size = c.targetMb === "" ? "Original" : `${c.targetMb} MB`;
  const st = c.status === "running" ? `exporting ${Math.floor((c.prog || 0) * 100)}%`
    : c.status === "done" ? `exported ${fmtMb(c.result.size / 1e6)}` : c.status === "error" ? "failed" : state.queue.includes(c) ? `queued #${state.queue.indexOf(c) + 1}` : "ready";
  return `${c.path}\n${n} cut${n === 1 ? "" : "s"} · ${size} · ${st}`;
}
const IMG_ICON = '<svg class="ic" viewBox="0 0 16 16" width="12" height="12"><rect x="1.5" y="3" width="13" height="10" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="5.5" cy="6.5" r="1.2" fill="currentColor"/><path d="M2 12l4-3.5 3 2.5 2-1.5 3 2.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';

const CANVAS_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><rect x="6" y="7" width="5.5" height="4" rx="1"/><circle cx="16" cy="15" r="2.5"/><path d="M11.5 9h2a2.5 2.5 0 012.5 2.5v1"/></svg>';
const TXT_ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 15.5h6M9 8.5h2"/></svg>';
const seenTabs = new Set();
function renderTabs() {
  const act = activeUid();
  $("tab-lib").classList.toggle("sel", act === null);
  const list = $("tab-list");
  list.innerHTML = "";
  for (const e of state.order) {
    const el = document.createElement("div");
    el.className = `tab${e.uid === act ? " sel" : ""}${seenTabs.has(e.uid) ? "" : " new"}`;
    seenTabs.add(e.uid);
    el.dataset.uid = e.uid;
    let c = null, shot = null, tx = null, cv = null;
    if (e.kind === "canvas") {
      cv = e.ref;
      el.title = cv.path + (cv.dirty ? "\nSaving…" : "");
      el.innerHTML = `<div class="t txt">${CANVAS_ICON}</div><span class="nm">${escapeHtml(stemOf(cv.path))}</span>
        <span class="dot ${cv.dirty ? "dirty" : "none"}"></span><button class="x" title="Close (a canvas saves itself as you work)">✕</button>`;
    } else if (e.kind === "text") {
      tx = e.ref;
      el.title = tx.path + (tx.dirty ? "\nUnsaved changes (kept as a draft)" : "");
      el.innerHTML = `<div class="t txt">${TXT_ICON}</div><span class="nm">${escapeHtml(fileName(tx.path))}</span>
        <span class="dot ${tx.dirty ? "dirty" : "none"}"></span><button class="x" title="Close (unsaved changes are kept as a draft)">✕</button>`;
    } else if (e.kind === "clip") {
      c = state.clips.find((x) => x.id === e.key);
      if (!c) continue;
      el.title = clipTip(c);
      el.innerHTML = `<div class="t"><img alt="" /></div><span class="nm">${escapeHtml(stemOf(c.path))}</span>
        <span class="dot ${clipDot(c)}"></span><button class="x" title="Close">✕</button>
        <div class="pg" style="width:${c.status === "running" ? (c.prog || 0) * 100 : 0}%"></div>`;
      const img = el.querySelector("img");
      const setThumb = (u, instant) => { img.onload = () => img.classList.add("ok"); if (instant) img.classList.add("ok"); img.decoding = "sync"; img.src = u; };
      if (c.thumb) setThumb(c.thumb, true); // already loaded once: show it at once, no fade (the row is rebuilt on every tab switch)
      else if (c.thumb === null) {
        c.thumb = "";
        invoke("thumbnail", { path: c.path }).then((t) => {
          if (!t.path) return;
          c.thumb = convertFileSrc(t.path);
          const live = document.querySelector(`.tab[data-uid="c${c.id}"] img`);
          if (live) { live.onload = () => live.classList.add("ok"); live.src = c.thumb; }
        }).catch(() => {});
      }
    } else {
      shot = e.ref;
      el.title = shot.path + (shot.dirty ? "\nUnsaved changes" : "");
      el.innerHTML = `<div class="t"><img alt="" class="ok" /></div><span class="nm">${IMG_ICON}${escapeHtml(stemOf(shot.path))}</span>
        <span class="dot ${shot.dirty ? "dirty" : "none"}"></span><button class="x" title="Close (asks first when there are unsaved changes)">✕</button>`;
      el.querySelector("img").src = window.shotEd.thumb(shot);
    }
    el.addEventListener("pointerdown", (ev) => startTabDrag(ev, el));
    el.onclick = (ev) => { if (!tabDragged && !ev.target.closest(".x")) showEntry(e); };
    el.onauxclick = (ev) => { if (ev.button === 1) closeEntry(e); };
    el.querySelector(".x").onclick = (ev) => { ev.stopPropagation(); closeEntry(e); };
    el.oncontextmenu = (ev) => {
      ev.preventDefault();
      if (c) {
        showCtx(ev.clientX, ev.clientY, [
          { label: "Export", off: state.exporting, run: () => { showEntry(e); doExport(c); } },
          { label: "Export it again", off: c.status !== "done", run: () => { c.status = "ready"; renderTabs(); renderExportBtn(); } },
          "sep",
          { label: "Show in folder", run: () => revealItemInDir(c.path) },
          { label: "Close tab", off: c.status === "running", run: () => closeEntry(e) },
        ]);
      } else {
        showCtx(ev.clientX, ev.clientY, [
          { label: "Show in folder", run: () => revealItemInDir((shot || tx || cv).path) },
          { label: "Close tab", run: () => closeEntry(e) },
        ]);
      }
    };
    list.appendChild(el);
  }
  // Horizontal only: scrollIntoView also scrolled the row vertically while a new tab was still animating in, which made every tab jump up and back.
  const selTab = list.querySelector(".tab.sel");
  if (selTab) {
    const l = selTab.offsetLeft - list.offsetLeft, r = l + selTab.offsetWidth;
    if (l < list.scrollLeft) list.scrollLeft = l;
    else if (r > list.scrollLeft + list.clientWidth) list.scrollLeft = r - list.clientWidth;
  }
  list.scrollTop = 0;
  updateTabArrows();
  renderClipFoot();
}
// Many tabs: they shrink, then the row scrolls (mouse wheel, or the arrows that appear when it overflows).
function updateTabArrows() {
  const list = $("tab-list");
  const over = list.scrollWidth > list.clientWidth + 1;
  $("tab-l").hidden = $("tab-r").hidden = !over;
  $("tab-l").disabled = list.scrollLeft <= 0;
  $("tab-r").disabled = list.scrollLeft + list.clientWidth >= list.scrollWidth - 1;
}
$("tab-list").addEventListener("wheel", (e) => {
  const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  if ($("tab-list").scrollWidth <= $("tab-list").clientWidth) return;
  e.preventDefault();
  $("tab-list").scrollLeft += d;
}, { passive: false });
$("tab-list").addEventListener("scroll", updateTabArrows);
$("tab-l").onclick = () => $("tab-list").scrollBy({ left: -240, behavior: "smooth" });
$("tab-r").onclick = () => $("tab-list").scrollBy({ left: 240, behavior: "smooth" });
new ResizeObserver(updateTabArrows).observe($("tab-list"));
const renderClipList = renderTabs;

function renderClipFoot() {
  const n = state.clips.length, shots = state.order.filter((e) => e.kind === "shot").length;
  const done = state.clips.filter((c) => c.status === "done").length;
  const parts = [];
  if (n > 1) parts.push(done === n ? `${n} clips · all exported` : done ? `${n} clips · ${n - done} to export` : `${n} clips · all ready`);
  if (shots) parts.push(`${shots} screenshot${shots === 1 ? "" : "s"}`);
  // tab summary label removed
}

function closeEntry(e) {
  if (e.kind === "clip") {
    const i = state.clips.findIndex((c) => c.id === e.key);
    if (i >= 0) removeClip(i);
  } else EDITORS[e.kind].close(e.ref);
}

// ---- drag a tab sideways to reorder (pointer events; the webview's own file-drop would swallow HTML5 drag and drop)
let tabDragged = false;
function startTabDrag(ev, el) {
  if (ev.button !== 0 || ev.target.closest(".x")) return;
  const list = $("tab-list"), startX = ev.clientX, pid = ev.pointerId;
  let started = false, grab = 0, lastX = startX, raf = 0, scrollV = 0;
  // Where the tab wants to be under the cursor, clamped to the visible row.
  const place = () => {
    const lr = list.getBoundingClientRect();
    el.style.transform = "none";
    const nat = el.getBoundingClientRect().left;
    const w = el.offsetWidth;
    const x = Math.max(lr.left, Math.min(lastX - grab, lr.right - w));
    el.style.transform = `translateX(${x - nat}px)`;
    return x + w / 2;
  };
  // Siblings glide to their new slot (FLIP) instead of jumping.
  const reorder = (mid) => {
    for (;;) {
      const next = el.nextElementSibling, prev = el.previousElementSibling;
      let other = null, before = false;
      if (next) { const r = next.getBoundingClientRect(); if (mid > r.left + r.width / 2) other = next; }
      if (!other && prev) { const r = prev.getBoundingClientRect(); if (mid < r.left + r.width / 2) { other = prev; before = true; } }
      if (!other) return;
      const first = other.getBoundingClientRect().left;
      if (before) list.insertBefore(el, other); else list.insertBefore(other, el);
      const d = first - other.getBoundingClientRect().left;
      other.style.transition = "none";
      other.style.transform = `translateX(${d}px)`;
      other.getBoundingClientRect();
      other.style.transition = "transform .16s cubic-bezier(.2,.8,.2,1)";
      other.style.transform = "";
      mid = place();
    }
  };
  const frame = () => {
    raf = 0;
    if (!started) return;
    if (scrollV) { list.scrollLeft += scrollV; }
    reorder(place());
    if (scrollV) raf = requestAnimationFrame(frame);
  };
  const move = (m) => {
    if (m.pointerId !== pid) return;
    lastX = m.clientX;
    if (!started) {
      if (Math.abs(m.clientX - startX) < 5) return;
      started = true;
      tabDragged = true;
      try { el.setPointerCapture(pid); } catch {}
      el.classList.add("drag");
      grab = startX - el.getBoundingClientRect().left;
    }
    const lr = list.getBoundingClientRect(), edge = 36;
    scrollV = m.clientX < lr.left + edge ? -((lr.left + edge - m.clientX) / edge) * 14 : m.clientX > lr.right - edge ? ((m.clientX - (lr.right - edge)) / edge) * 14 : 0;
    if (!raf) raf = requestAnimationFrame(frame);
  };
  const up = (u) => {
    if (u && u.pointerId !== pid) return;
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", up);
    document.removeEventListener("pointercancel", up);
    cancelAnimationFrame(raf);
    if (!started) return;
    try { el.releasePointerCapture(pid); } catch {}
    const uids = [...list.children].map((t) => t.dataset.uid);
    state.order.sort((a, b) => uids.indexOf(a.uid) - uids.indexOf(b.uid));
    setTimeout(() => (tabDragged = false), 0);
    // settle into the slot, then rebuild
    const done = () => { el.classList.remove("drag"); el.style.transition = el.style.transform = ""; renderTabs(); };
    el.style.transition = "transform .14s cubic-bezier(.2,.8,.2,1)";
    el.style.transform = "translateX(0)";
    let fin = false;
    const once = () => { if (!fin) { fin = true; done(); } };
    el.addEventListener("transitionend", once, { once: true });
    setTimeout(once, 200);
  };
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", up);
  document.addEventListener("pointercancel", up);
}

$("tab-lib").onclick = showLibrary;
// window controls (the window has no native title bar; the tab row is the title bar)
{
  const win = window.__TAURI__.window.getCurrentWindow();
  $("wmin").onclick = () => win.minimize();
  $("wmax").onclick = () => win.toggleMaximize();
  $("wclose").onclick = () => win.close();
  // Double-click to maximize comes from data-tauri-drag-region; a second handler here would undo it.
}

// Screenshot editor events keep the tab row in step.
// The editors report their tabs with events; one that comes to the front takes the screen from the others.
for (const [kind, ed] of Object.entries(EDITORS)) {
  window.addEventListener(`${kind}-opened`, (e) => state.order.push({ uid: e.detail.uid, kind, ref: e.detail }));
  window.addEventListener(`${kind}-change`, () => { if (isOpen(ed)) hideEditors(ed); renderTabs(); });
  window.addEventListener(`${kind}-closed`, (e) => {
    const at = state.order.findIndex((x) => x.ref === e.detail.tab);
    if (at < 0) return;
    state.order.splice(at, 1);
    if (kind === "shot") reportUnsaved();
    afterRemove(at, e.detail.wasActive);
  });
}
// Unsaved screenshot edits: the app asks before it closes (text tabs keep theirs as a draft).
let unsavedSent = 0;
const unsavedShots = () => state.order.filter((e) => e.kind === "shot" && e.ref.dirty).length;
function reportUnsaved() {
  const n = unsavedShots();
  if (n !== unsavedSent) { unsavedSent = n; invoke("set_unsaved", { count: n }); }
}
function askUnsaved(yes) {
  const n = unsavedShots();
  closeConfirm(false); // a question that was still open
  return askConfirm(n === 1 ? "A screenshot has unsaved changes" : `${n} screenshots have unsaved changes`, "They are lost if you go on.", yes);
}
window.addEventListener("shot-change", reportUnsaved);
listen("confirm-close", async ({ payload: quit }) => {
  if (await askUnsaved(quit ? "Quit without saving" : "Close without saving")) invoke("close_anyway", { quit });
});
window.addEventListener("shot-library", showLibrary);

function removeClip(i) {
  const c = state.clips[i];
  if (!c || c.status === "running") return;
  state.queue = state.queue.filter((x) => x !== c);
  joinMembers(c).forEach((m) => { m.joinedInto = null; }); // closing the first clip of a join releases the others
  const hostC = c.joinedInto != null && clipById(c.joinedInto);
  if (hostC) hostC.joins = hostC.joins.filter((id) => id !== c.id);
  const e = entryOfClip(c), pos = state.order.indexOf(e);
  const wasActive = e.uid === activeUid();
  state.order.splice(pos, 1);
  state.clips.splice(i, 1);
  if (i === state.cur) {
    dropPreview();
    video.pause();
    video.removeAttribute("src"); // let go of the file
    video.load();
    $("play-btn").innerHTML = PLAY_ICON;
    state.probe = null;
    state.cur = -1;
    setNormNote(null);
  } else if (i < state.cur) state.cur--;
  if (!state.clips.length) setStatus("idle");
  renderExportBtn();
  afterRemove(pos, wasActive);
}

// ------------------------------------------------------------ keyboard
// App shortcuts: they work on every tab and in every text box. This runs before any editor sees the key (and framed
// editors pass their keys on, see frame-bridge.js), so an editor never has to handle these itself.
const APP_KEYS = {
  tab: (e) => cycleTab(e.shiftKey ? -1 : 1),
  w: () => { // closes the tab on screen (the library has none, a clip that is exporting stays)
    const en = state.order.find((x) => x.uid === activeUid());
    const c = en?.kind === "clip" && state.clips.find((x) => x.id === en.key);
    if (en && !(c && c.status === "running")) closeEntry(en);
  },
  o: () => pickFile(),
};
window.addEventListener("keydown", (e) => {
  const k = e.key.toLowerCase();
  if (!e.ctrlKey || e.altKey || e.metaKey || !Object.hasOwn(APP_KEYS, k) || (e.shiftKey && k !== "tab")) return;
  if (rp.listening || cap.key || !$("confirm").hidden) return; // a new hotkey is being picked, or a question is open
  e.preventDefault();
  e.stopPropagation(); // the listeners on this window still run: they report system-wide hotkeys
  if (!e.repeat || k === "tab") APP_KEYS[k](e);
}, true);
document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT" && ["number", "text", "search"].includes(e.target.type)) {
    if (e.key === "Enter") e.target.blur();
    return;
  }
  if (e.key === "Escape" && !$("ctx").hidden) return hideCtx();
  if (e.key === "Escape" && !jpop().hidden) return closeJoin();
  if (overlayOpen() || !state.probe || app.classList.contains("empty")) return;
  const step = e.shiftKey ? 1 : frame();
  switch (e.key) {
    case " ": e.preventDefault(); togglePlay(); break;
    case "i": case "I": setIn(); break;
    case "o": case "O": setOut(); break;
    case "ArrowLeft": e.preventDefault(); if (e.ctrlKey) stepBy(-1, true); else { video.pause(); seek(video.currentTime - step); } break;
    case "ArrowRight": e.preventDefault(); if (e.ctrlKey) stepBy(1, true); else { video.pause(); seek(video.currentTime + step); } break;
    case "j": case "J": if (!e.ctrlKey) jpop().hidden ? openJoin() : closeJoin(); break;
    case "m": case "M": toggleMute(); break;
    case "s": case "S": if (!e.ctrlKey) takeSnapshot(); break;
    case "ArrowUp": e.preventDefault(); nudgeVolume(0.05); break;
    case "ArrowDown": e.preventDefault(); nudgeVolume(-0.05); break;
    case "Home": seek(cur().a); break;
    case "End": seek(cur().b); break;
    case "a": case "A": if (!e.ctrlKey) addCut(); break;
    case "Delete": case "Backspace": removeCut(); break;
    case "Tab": e.preventDefault(); setActive(state.active + (e.shiftKey ? -1 : 1), true); break;
    case "z": case "Z": if (e.ctrlKey) { e.preventDefault(); undo(); } break;
    case "F2": e.preventDefault(); $("out-name").focus(); $("out-name").select(); break;
    case "Enter": if (e.ctrlKey) doExport(); else if (cropUi.editing) { e.preventDefault(); cropEnd(true); } break;
    case "c": case "C": if (!e.ctrlKey && !e.altKey && !e.metaKey) toggleCrop(); break;
    case "Escape": if (cropUi.editing) cropEnd(false); else if (state.exporting) invoke("cancel"); break;
  }
});

// ------------------------------------------------------------ drag & drop
getCurrentWebview().onDragDropEvent((ev) => {
  const t = ev.payload.type;
  if (ownDrag) { app.classList.remove("dragover"); return; } // a drag that started in our own library: only Explorer etc. may receive it
  if (isOpen(EDITORS.canvas)) { // files dropped on a canvas go onto it instead of opening as clips
    app.classList.remove("dragover");
    window.canvasEd.hover(t === "enter" || t === "over");
    if (t === "drop" && ev.payload.paths?.length) window.canvasEd.drop(ev.payload.paths, ev.payload.position);
    return;
  }
  if (t === "enter" || t === "over") app.classList.add("dragover");
  else app.classList.remove("dragover");
  if (t === "drop" && ev.payload.paths?.length) addClips(ev.payload.paths);
});

// ------------------------------------------------------------ open from Explorer
listen("open-file", ({ payload }) => {
  addClip(payload);
});
// ------------------------------------------------------------ keep the open tabs (window closed to the tray, or app restarted)
// The window is destroyed when it is closed to the tray, so the tabs are written to localStorage as they change and
// read back on the next start. Nothing is ever restored as playing: the video is paused and only its position comes back.
const SESSION_KEY = "session.tabs";
function sessionSnapshot() {
  saveCurrent();
  const tabs = [];
  let active = null; // the tab on screen, by kind and path (null: the library)
  const act = activeUid();
  for (const e of state.order) {
    if (e.uid === act) active = { kind: e.kind, path: e.kind === "clip" ? state.clips.find((x) => x.id === e.key)?.path : e.ref?.path };
    if (e.kind === "clip") {
      const c = state.clips.find((x) => x.id === e.key);
      if (!c) continue;
      tabs.push({ kind: "clip", path: c.path, cuts: c.cuts, active: c.active, outName: c.outName, targetMb: c.targetMb, exact: c.exact, mute: c.mute, normalize: c.normalize, tracks: c.tracks, levels: c.levels, crop: c.crop || null, t: c.t || 0 });
    } else if (e.ref?.path) tabs.push({ kind: e.kind, path: e.ref.path });
  }
  return { tabs, active };
}
let sessionJson = "";
function persistSession() {
  try {
    const snap = JSON.stringify(sessionSnapshot());
    if (snap === sessionJson) return;
    sessionJson = snap;
    localStorage.setItem(SESSION_KEY, snap);
  } catch {}
}
let sessionReady = false; // don't overwrite the saved tabs with an empty list before they are restored
setInterval(() => { if (sessionReady) persistSession(); }, 1500);
window.addEventListener("pagehide", () => { if (sessionReady) { video.pause(); persistSession(); } });
document.addEventListener("visibilitychange", () => { if (document.hidden && sessionReady) { video.pause(); persistSession(); } });

async function restoreSession() {
  let snap = null;
  try { snap = JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); } catch {}
  try {
    for (const t of snap?.tabs || []) {
      if (EDITORS[t.kind]) await EDITORS[t.kind].open(t.path, { show: false }).catch(() => {});
      else if (t.kind === "clip") {
        await addClip(t.path, { show: false, quiet: true });
        const c = state.clips.find((x) => x.path === t.path);
        if (!c) continue; // the file is gone
        const d = c.probe.duration;
        const cuts = (t.cuts || []).map((k) => ({ a: clamp(+k.a || 0, 0, d), b: clamp(+k.b || 0, 0, d) })).filter((k) => k.b - k.a > 0.01);
        if (cuts.length) { c.cuts = cuts; c.active = clamp(t.active | 0, 0, cuts.length - 1); }
        c.outName = t.outName ?? null;
        for (const k of ["targetMb", "exact", "mute", "normalize"]) if (t[k] !== undefined) c[k] = t[k];
        c.tracks = validTracks(t.tracks, c.probe);
        c.levels = validLevels(t.levels, c.probe);
        c.crop = validCrop(t.crop, c.probe);
        c.t = clamp(+t.t || 0, 0, d);
      }
    }
    // A fresh start always opens on the Library; the tabs are back in the tab row. (Closing with X only hides the window,
    // so then the tab you were on is still showing.)
    video.pause();
    renderTabs();
  } finally {
    sessionReady = true;
  }
}

restoreSession().then(() => invoke("initial_file")).then((p) => p && load(p));

// ------------------------------------------------------------ right-click menu toggle
const CTX_NOTE = "Also in the “Open with” list for videos, images, audio, text files and canvases";
async function renderCtxMenu(st) {
  st ??= await invoke("context_menu_status");
  $("ctx-menu").hidden = $("ctx-sect").hidden = !st.supported;
  $("ctx-toggle").checked = st.enabled;
  $("defapp-row").hidden = !st.supported || !st.enabled;
  $("ctx-note").textContent = st.stale ? "The menu entry points to an old location of this app. Switch it off and on to update it." : CTX_NOTE;
}
$("ctx-toggle").onchange = async (e) => {
  try {
    renderCtxMenu(await invoke("set_context_menu", { enable: e.target.checked }));
  } catch (err) {
    $("ctx-note").textContent = String(err);
  }
};
$("defapp-open").onclick = () => invoke("open_default_apps").catch((err) => { $("ctx-note").textContent = String(err); });
renderCtxMenu();

const AUTO_NOTE = "Starts minimized in the tray, without opening the window";
async function renderAutostart(st) {
  st ??= await invoke("autostart_status");
  $("auto-menu").hidden = !st.supported;
  $("auto-toggle").checked = st.enabled;
  $("auto-note").textContent = st.stale ? "The startup entry points to an old location of this app. Switch it off and on to update it." : AUTO_NOTE;
}
$("auto-toggle").onchange = async (e) => {
  try {
    renderAutostart(await invoke("set_autostart", { enable: e.target.checked }));
  } catch (err) {
    $("auto-note").textContent = String(err);
    e.target.checked = !e.target.checked;
  }
};
renderAutostart();

// ------------------------------------------------------------ clip library (start screen)
const lib = {
  thumbs: new Map(), // "path|mtime" -> { url, duration }
  root: localStorage.getItem("libFolder") || "", // the main folder: new downloads, text files and recordings go here
  roots: [], // every library folder (roots[0] is the main one)
  off: new Set(), // folders ticked off: kept in the list, hidden from the grid
  bad: new Set(), // folders that could not be read the last time (unplugged drive, deleted)
  counts: new Map(),
  kind: localStorage.getItem("libKind") || "all", // all | video | image
  all: [],
  shown: [],
  rendered: 0,
  queue: [],
  running: 0,
  gen: 0,
  sel: new Set(),
};
const LIB_PAGE = 120;
try { lib.roots = JSON.parse(localStorage.getItem("libRoots") || "[]").filter((p) => typeof p === "string" && p); } catch { lib.roots = []; }
try { lib.off = new Set(JSON.parse(localStorage.getItem("libOff") || "[]")); } catch { /* keep empty */ }
if (lib.root && !lib.roots.includes(lib.root)) lib.roots.unshift(lib.root);
lib.root = lib.roots[0] || "";
const samePath = (a, b) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();
const baseName = (p) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
const multiRoot = () => lib.roots.length > 1;
function saveRoots() {
  lib.root = lib.roots[0] || "";
  localStorage.setItem("libRoots", JSON.stringify(lib.roots));
  localStorage.setItem("libOff", JSON.stringify([...lib.off].filter((p) => lib.roots.includes(p))));
  localStorage.setItem("libFolder", lib.root);
}
// Make `dir` the main folder (adding it when new); the others keep their order behind it.
function setMainRoot(dir) {
  const ex = lib.roots.find((p) => samePath(p, dir));
  lib.roots = [ex || dir, ...lib.roots.filter((p) => p !== ex)];
  lib.off.delete(lib.roots[0]);
  saveRoots();
}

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
  const ex = lib.roots.find((p) => samePath(p, dir));
  if (ex) lib.off.delete(ex);
  else lib.roots.push(dir);
  saveRoots();
  localStorage.removeItem("libSub");
  $("lib-search").value = "";
  $("lib-search").onblur(); // empty again: fold the box away
  lib.all = []; // a new set of folders: show "Loading…" instead of morphing the old grid
  refreshLibrary();
}

async function refreshLibrary() {
  const has = !!lib.root;
  $("library").classList.toggle("has-folder", has);
  for (const id of ["lib-search", "srch-ic", "lib-open", "lib-size-wrap", "lib-live", "vw-wrap", "lib-dir", "lib-view", "lib-fav"]) $(id).hidden = !has;
  renderFolderPop();
  if (!has) return;
  const gen = ++lib.gen;
  const hadClips = !!lib.all.length && !!$("lib-grid").querySelector(".clip");
  if (!lib.all.length) $("lib-grid").innerHTML = '<div class="lib-msg">Loading clips…</div>';
  try {
    const active = lib.roots.filter((p) => !lib.off.has(p));
    const res = await Promise.allSettled(active.map((p) => invoke("list_videos", { folder: p })));
    if (gen !== lib.gen) return;
    lib.bad = new Set(); lib.counts = new Map();
    const list = [];
    res.forEach((r, i) => {
      if (r.status === "fulfilled") { lib.counts.set(active[i], r.value.length); for (const e of r.value) { e.root = active[i]; list.push(e); } }
      else lib.bad.add(active[i]);
    });
    if (active.length && lib.bad.size === active.length) throw res[0].reason;
    renderFolderPop();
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
  const keep = $("lib-grid").scrollTop; // an auto-refresh must not throw the user back to the top
  // Live update (the grid already shows clips): existing cards keep their thumbnails and glide to their new spot,
  // new ones slide in from the side. The mirror image of the delete animation.
  const olds = new Map();
  if (hadClips) for (const el of $("lib-grid").querySelectorAll(".clip")) olds.set(el.dataset.path, { r: el.getBoundingClientRect(), img: el.querySelector("img") });
  lib.live = hadClips; // live update: cards must not replay their CSS entrance (the "rise" fade) or the whole grid blinks
  lib.adopt = new Map([...$("lib-grid").querySelectorAll(".clip")].filter((el) => el.querySelector("img")).map((el) => [el.dataset.key, el.querySelector("img")]));
  renderFolderSelect();
  renderGameSelect();
  filterLibrary();
  lib.adopt = null;
  lib.live = false;
  if (keep) $("lib-grid").scrollTop = keep;
  if (olds.size) animateArrivals(olds);
}
function animateArrivals(olds) {
  const ease = "cubic-bezier(.2,.8,.2,1)";
  let n = 0;
  for (const el of $("lib-grid").querySelectorAll(".clip")) {
    const o = olds.get(el.dataset.path);
    if (!o) {
      el.animate([{ opacity: 0, transform: "translateX(-28px) scale(.96)" }, { opacity: 1, transform: "none" }], { duration: 420, delay: Math.min(n++, 6) * 60, easing: ease, fill: "backwards" });
      continue;
    }
    const b = el.getBoundingClientRect(), dx = o.r.left - b.left, dy = o.r.top - b.top;
    if (dx || dy) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 380, easing: ease });
  }
}

function renderFolderPop() {
  const n = lib.roots.length, shown = lib.roots.filter((p) => !lib.off.has(p)).length;
  $("fl-label").textContent = !n ? "Choose folder…" : n === 1 ? baseName(lib.roots[0]) : shown === n ? `${n} folders` : `${shown} of ${n} folders`;
  $("lib-pick").title = n === 1 ? lib.roots[0] : "Library folders";
  $("fl-car").hidden = !n;
  $("fl-pop").innerHTML = `<h5>Library folders</h5>` + lib.roots.map((p, i) => {
    const off = lib.off.has(p), bad = lib.bad.has(p), c = lib.counts.get(p);
    const note = bad ? '<small class="warn">Folder not found: drive disconnected?</small>'
      : `<small>${off ? "hidden" : c == null ? "…" : c + (c === 1 ? " item" : " items")}${i === 0 ? " · main folder (saves go here)" : ""}</small>`;
    return `<div class="fl-row${off ? " off" : ""}" data-i="${i}"><span class="fl-cb${off ? "" : " on"}"></span><i class="rdot r${i % 6}"></i>
      <div class="fl-p" title="${escapeHtml(p)}"><b>${escapeHtml(p)}</b>${note}</div>
      ${n > 1 ? `<span class="fl-act" data-a="only">Only this</span>` : ""}${i ? `<span class="fl-act" data-a="main" title="New downloads and recordings are saved here">Make main</span>` : ""}
      <span class="fl-x" data-a="rm" title="Remove from library">×</span></div>`;
  }).join("") + `<div class="fl-add"><b>＋</b> Add folder…</div><div class="fl-foot">Clips from every ticked folder are shown together. Subfolders are always included.</div>`;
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

// ---- sorting (like a file browser): Date / Recently opened / Name / Type / Size / Folder, either way round; plus optional grouping
lib.sort = localStorage.getItem("libSort") || "date";
lib.desc = localStorage.getItem("libDesc") !== "0"; // newest / biggest first by default
lib.group = localStorage.getItem("libGroup") || "date"; // none | date | folder | type | tag
lib.view = localStorage.getItem("libView") || "grid";
lib.shut = new Set(); // collapsed group titles
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const SORT_LABEL = { date: "Date", opened: "Recent", name: "Name", type: "Type", size: "Size", folder: "Folder" };
const KIND_LABEL = { video: "Videos", image: "Screenshots", audio: "Audio", doc: "Documents" };
// Favorites: a star on the card, kept by path. The game of a replay is in its file name ("Replay <game> <date> <time>.mp4").
lib.fav = new Set();
try { lib.fav = new Set(JSON.parse(localStorage.getItem("libFav") || "[]")); } catch { /* keep empty */ }
lib.favOnly = localStorage.getItem("libFavOnly") === "1";
const saveFav = () => { try { localStorage.setItem("libFav", JSON.stringify([...lib.fav])); } catch {} };
const gameOf = (e) => e.kind === "video" ? (/^(?:Replay|Recording) (.+?) \d{4}-\d\d-\d\d \d\d-\d\d-\d\d/.exec(e.name)?.[1] || "") : "";
function setFav(paths, on) {
  for (const p of paths) on ? lib.fav.add(p) : lib.fav.delete(p);
  saveFav();
  for (const el of $("lib-grid").querySelectorAll(".clip")) el.classList.toggle("fav", lib.fav.has(el.dataset.path));
  if (lib.favOnly && !on) filterLibrary();
}
function renderGameSelect() {
  const games = [...new Set(lib.all.map(gameOf).filter(Boolean))].sort((a, b) => collator.compare(a, b));
  const sel = $("lib-game");
  $("vp-game-s").hidden = !games.length;
  const cur = localStorage.getItem("libGame") ?? "*";
  sel.innerHTML = `<option value="*">All games</option>` + games.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join("");
  sel.value = games.includes(cur) ? cur : "*";
}
const specialTag = (e) => e.kind === "image" ? "" : /_clip(_\d+)?\.[^.]+$/i.test(e.name) ? "CLIP" : e.name.startsWith("Replay ") ? "REPLAY" : e.name.startsWith("Recording ") ? "REC" : e.name.startsWith("Region ") ? "REGION" : ""; // CLIP: exported from the editor (default name "<name>_clip")
function dateBucket(ms) {
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(new Date()) - day(new Date(ms))) / 86400000);
  return diff <= 0 ? [0, "Today"] : diff === 1 ? [1, "Yesterday"] : diff < 7 ? [2, "This week"] : diff < 31 ? [3, "This month"] : [4, "Older"];
}
// [rank, title] of the group a file falls in (rank orders the groups)
function groupOf(e) {
  switch (lib.group) {
    case "date": return dateBucket(e.mtime);
    case "folder": {
      if (!multiRoot()) return [e.folder ? 0 : 1, e.folder || "Top folder"];
      const ri = lib.roots.indexOf(e.root); // several library folders: the group names the library folder too, so two "Boss runs" don't merge
      return [ri * 2 + (e.folder ? 0 : 1), baseName(e.root) + (e.folder ? " / " + e.folder : "")];
    }
    case "type": return [["video", "image", "audio", "doc"].indexOf(e.kind), KIND_LABEL[e.kind] || "Other"];
    case "tag": { const t = specialTag(e); return [t ? 0 : 1, t || "Untagged"]; }
    default: return [0, ""];
  }
}
function sortLibrary() {
  const dir = lib.desc ? -1 : 1;
  const typeKey = (e) => `${e.kind}\u0000${extOf(e.path)}`;
  const cmp = {
    date: (a, b) => a.mtime - b.mtime,
    opened: (a, b) => (libOpened[a.path] || 0) - (libOpened[b.path] || 0),
    name: (a, b) => collator.compare(a.name, b.name),
    type: (a, b) => collator.compare(typeKey(a), typeKey(b)),
    size: (a, b) => a.size_bytes - b.size_bytes,
    folder: (a, b) => collator.compare(a.folder, b.folder),
  }[lib.sort] || ((a, b) => a.mtime - b.mtime);
  const flip = lib.group === "date" && lib.sort === "date" && !lib.desc ? -1 : 1; // oldest-first also turns the date groups around
  const g = new Map();
  if (lib.group !== "none") for (const e of lib.shown) g.set(e, groupOf(e));
  // Ties fall back to newest first so the order is stable.
  lib.shown.sort((a, b) => {
    if (lib.group !== "none") {
      const ga = g.get(a), gb = g.get(b);
      const r = flip * (ga[0] - gb[0]) || (lib.group === "folder" || lib.group === "tag" ? collator.compare(ga[1], gb[1]) : 0);
      if (r) return r;
    }
    return dir * cmp(a, b) || b.mtime - a.mtime || collator.compare(a.name, b.name);
  });
  lib.groups = new Map();
  if (lib.group !== "none") for (const e of lib.shown) { const t = g.get(e)[1]; lib.groups.set(t, (lib.groups.get(t) || 0) + 1); }
  lib.groupOf = g;
  $("lib-dir").textContent = lib.desc ? "↓" : "↑";
  $("lib-dir").title = lib.desc ? "Descending (click for ascending)" : "Ascending (click for descending)";
  syncViewUI();
}
function syncViewUI() {
  const sub = $("lib-folder").hidden ? "*" : $("lib-folder").value;
  const parts = [];
  const game = $("vp-game-s").hidden ? "*" : $("lib-game").value;
  if (sub !== "*") parts.push(sub || "Top folder");
  if (game !== "*") parts.push(game);
  parts.push((lib.group === "none" ? "Ungrouped" : "By " + lib.group) + " · " + SORT_LABEL[lib.sort]);
  $("vw-sum").textContent = parts.join(" · ");
  $("vw-btn").classList.toggle("mod", sub !== "*" || game !== "*" || lib.group !== "date" || lib.sort !== "date");
  for (const b of $("vp-group").children) b.classList.toggle("on", b.dataset.v === lib.group);
  for (const b of $("vp-sort").children) b.classList.toggle("on", b.dataset.v === lib.sort);
  for (const b of $("lib-view").children) b.classList.toggle("on", b.dataset.v === lib.view);
  $("lib-grid").classList.toggle("lv", lib.view === "list");
}
const saveView = () => { localStorage.setItem("libSort", lib.sort); localStorage.setItem("libDesc", lib.desc ? "1" : "0"); localStorage.setItem("libGroup", lib.group); localStorage.setItem("libView", lib.view); };
const setSort = (s) => { lib.sort = s; lib.desc = !["name", "type", "folder"].includes(s); }; // name and type read naturally A→Z, the rest biggest/newest first
$("vp-sort").onclick = (e) => { const v = e.target.dataset?.v; if (!v) return; setSort(v); saveView(); filterLibrary(); };
$("vp-group").onclick = (e) => { const v = e.target.dataset?.v; if (!v) return; lib.group = v; lib.shut.clear(); saveView(); filterLibrary(); };
$("vp-reset").onclick = () => {
  setSort("date"); lib.group = "date"; lib.shut.clear(); saveView();
  localStorage.setItem("libSub", "*");
  $("lib-folder").value = "*";
  localStorage.setItem("libGame", "*");
  $("lib-game").value = "*";
  filterLibrary();
};
$("lib-view").onclick = (e) => { const b = e.target.closest("button"); if (!b || b.dataset.v === lib.view) return; lib.view = b.dataset.v; saveView(); filterLibrary(); };
$("vw-btn").onclick = (e) => { e.stopPropagation(); $("vw-pop").hidden = !$("vw-pop").hidden; };
document.addEventListener("mousedown", (e) => { if (!e.target.closest("#vw-wrap")) $("vw-pop").hidden = true; });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("vw-pop").hidden) { $("vw-pop").hidden = true; e.stopPropagation(); } }, true);
$("lib-dir").onclick = () => {
  lib.desc = !lib.desc;
  saveView();
  filterLibrary();
};

const lib_kind_noun = () => ({ image: "screenshot", video: "video", audio: "audio file", doc: "document" })[lib.kind] || "item";
function countLabel() {
  const total = lib.all.length;
  const n = lib.shown.length;
  const noun = lib_kind_noun();
  return `${n}${n !== total && lib.kind === "all" ? ` of ${total}` : ""} ${noun}${n === 1 ? "" : "s"}`;
}

function filterLibrary() {
  const q = $("lib-search").value.trim().toLowerCase();
  const sub = $("lib-folder").hidden ? "*" : $("lib-folder").value;
  // Tabs only for the kinds that are in the folder; none at all when it's just videos.
  const kinds = new Set(lib.all.map((e) => e.kind));
  $("lib-kind").hidden = kinds.size < 2;
  if (kinds.size < 2 || (lib.kind !== "all" && !kinds.has(lib.kind))) lib.kind = "all";
  for (const b of $("lib-kind").children) {
    b.hidden = b.dataset.k !== "all" && !kinds.has(b.dataset.k);
    b.classList.toggle("active", b.dataset.k === lib.kind);
  }
  const game = $("vp-game-s").hidden ? "*" : $("lib-game").value;
  $("lib-fav").classList.toggle("active", lib.favOnly);
  lib.shown = lib.all.filter((e) => (lib.kind === "all" || e.kind === lib.kind) && (sub === "*" || e.folder === sub) && (game === "*" || gameOf(e) === game) && (!lib.favOnly || lib.fav.has(e.path)) && (!q || e.name.toLowerCase().includes(q)));
  sortLibrary();
  $("lib-count").textContent = countLabel();
  const grid = $("lib-grid");
  endSkim();
  grid.innerHTML = "";
  grid.scrollTop = 0;
  lib.rendered = 0;
  lib.lastG = null;
  lib.queue = [];
  if (!lib.shown.length) {
    grid.innerHTML = `<div class="lib-msg">${lib.all.length ? (lib.favOnly && !q ? "No favorites here yet. Click the star on a clip to add one." : "Nothing matches.") : lib.roots.length && lib.roots.every((p) => lib.off.has(p)) ? "All library folders are hidden. Tick one in the folders list." : multiRoot() ? "No clips in these folders yet." : "No clips in this folder yet."}</div>`;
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
  const list = lib.view === "list";
  if (list && !lib.rendered) {
    const hr = document.createElement("div");
    hr.className = "lib-head-row";
    hr.innerHTML = "<span></span><span>Name</span><span>Tag</span><span>Length</span><span>Size</span><span>Date</span>";
    frag.appendChild(hr);
  }
  for (const e of lib.shown.slice(lib.rendered, lib.rendered + LIB_PAGE)) {
    const grp = lib.group === "none" ? "" : lib.groupOf.get(e)[1];
    if (lib.group !== "none" && grp !== lib.lastG) {
      lib.lastG = grp;
      const hd = document.createElement("div");
      hd.className = "lib-sec" + (lib.shut.has(grp) ? " shut" : "");
      hd.innerHTML = `<span class="car">▾</span><b>${escapeHtml(grp)}</b><span class="n num">${lib.groups.get(grp)}</span>`;
      hd.onclick = () => {
        const shut = !lib.shut.has(grp);
        shut ? lib.shut.add(grp) : lib.shut.delete(grp);
        hd.classList.toggle("shut", shut);
        for (const el of $("lib-grid").querySelectorAll(".clip")) if (el.dataset.g === grp) el.classList.toggle("gshut", shut);
      };
      frag.appendChild(hd);
    }
    const c = document.createElement("div");
    if (grp) { c.dataset.g = grp; if (lib.shut.has(grp)) c.classList.add("gshut"); }
    const isShot = e.kind === "image";
    c.className = (e.kind !== "image" && e.name.startsWith("Replay ") ? "clip rp" : e.kind !== "image" && e.name.startsWith("Recording ") ? "clip rec" : "clip") + (c.classList.contains("gshut") ? " gshut" : "");
    if (lib.live) c.classList.add("still");
    c.title = e.path;
    c.dataset.path = e.path;
    c.dataset.key = `${e.path}|${e.mtime}`;
    c.dataset.kind = e.kind;
    const ph = e.kind === "audio" ? `<div class="ph">${ICON_AUDIO}</div>` : (e.kind === "doc" && TEXTY_RE.test(e.path)) ? '<pre class="tx"></pre>' : e.kind === "doc" && CANVAS_RE.test(e.path) ? `<div class="ph doc"><b>CANVAS</b>${ICON_CANVAS}</div>` : e.kind === "doc" ? `<div class="ph doc"><b>${escapeHtml(extOf(e.path))}</b>${ICON_DOC}</div>` : "";
    const special = specialTag(e);
    // Recordings and exports carry their teal marker alone (obviously videos); everything else gets a tag coloured by type.
    const tag = special ? `<span class="rp-tag">${special}</span>`
      : e.kind === "video" ? '<span class="rp-tag t t-video">VIDEO</span>'
      : isShot ? '<span class="rp-tag t t-image">SHOT</span>'
      : e.kind === "audio" ? '<span class="rp-tag t t-audio">AUDIO</span>'
      : e.kind === "doc" ? `<span class="rp-tag t t-doc">${CANVAS_RE.test(e.path) ? "CANVAS" : escapeHtml(extOf(e.path))}</span>` : "";
    const dateTxt = fmtDate(e.mtime), sizeTxt = fmtMb(e.size_bytes / 1e6);
    c.innerHTML = list
      ? `<div class="th">${ph}<img alt="" /></div><div class="nm">${escapeHtml(e.name)}</div><div class="tg">${tag}</div><span class="d num"></span><span class="sz num">${sizeTxt}</span><span class="dt num">${dateTxt}</span>`
      : `<div class="th">${ph}<img alt="" /><span class="d num"></span>${tag}</div>
      <div class="nm">${escapeHtml(e.name)}</div>
      <div class="mt">${lib.group === "date" ? "" : `<span class="num">${dateTxt}</span><span>·</span>`}<span class="num">${sizeTxt}</span>${
        multiRoot() && lib.group !== "folder" ? `<span>·</span><span class="f rt"><i class="rdot r${Math.max(0, lib.roots.indexOf(e.root)) % 6}"></i>${escapeHtml(baseName(e.root))}${e.folder ? " / " + escapeHtml(e.folder) : ""}</span>`
        : e.folder && lib.group !== "folder" ? `<span>·</span><span class="f">${escapeHtml(e.folder)}</span>` : ""}</div>`;
    if (lib.sel.has(e.path)) c.classList.add("sel");
    if (lib.fav.has(e.path)) c.classList.add("fav");
    const sb = document.createElement("button");
    sb.className = "fav-btn";
    sb.title = "Favorite";
    sb.innerHTML = '<svg viewBox="0 0 16 16" stroke-width="1.4" stroke-linejoin="round"><path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z"/></svg>';
    sb.onclick = (ev) => { ev.stopPropagation(); setFav([e.path], !lib.fav.has(e.path)); };
    sb.ondblclick = (ev) => ev.stopPropagation();
    c.querySelector(".th").appendChild(sb);
    c.onclick = (ev) => {
      if (ev.target.closest("input")) return;
      ev.stopPropagation();
      selectClip(c, ev);
    };
    c.ondblclick = (ev) => { if (!ev.target.closest("input")) openDefault(openTargets(c.dataset.path)); };
    if (editable(e)) {
      const eb = document.createElement("button");
      eb.className = "edit-btn";
      eb.title = "Open in the dx.cap editor (E)";
      eb.innerHTML = ICON_EDIT + "Edit";
      eb.onclick = (ev) => { ev.stopPropagation(); openMany([c.dataset.path]); };
      eb.ondblclick = (ev) => ev.stopPropagation();
      (list ? c : c.querySelector(".th")).appendChild(eb); // list view: at the right end of the row
    }
    c.oncontextmenu = (ev) => {
      ev.preventDefault();
      if (!lib.sel.has(c.dataset.path)) selectClip(c, {});
      const n = lib.sel.size;
      showCtx(ev.clientX, ev.clientY, [
        { label: n > 1 ? `Open ${n} items` : "Open", run: () => openDefault(openTargets(c.dataset.path)) },
        ...(editable(e) ? [{ label: "Edit in dx.cap", key: "E", run: () => openMany(openTargets(c.dataset.path).filter((p) => !PLAIN_RE.test(p) || TEXT_VIEW_RE.test(p))) }] : []),
        { label: n > 1 ? `Copy ${n} items` : "Copy", key: "Ctrl+C", run: () => copySelected() },
        { label: [...lib.sel].every((p) => lib.fav.has(p)) ? "Remove from favorites" : "Add to favorites", run: () => setFav([...lib.sel], ![...lib.sel].every((p) => lib.fav.has(p))) },
        { label: "Rename", key: "F2", run: () => renameClip(c) },
        { label: "Show in folder", run: () => revealItemInDir(c.dataset.path) },
        "sep",
        { label: n > 1 ? `Delete ${n} items` : "Delete", key: "Del", run: () => deleteSelected() },
      ]);
    };
    c.onmouseenter = () => (hoverClip = c);
    c.onmouseleave = () => hoverClip === c && (hoverClip = null);
    if (e.kind === "video" && !list) attachSkim(c);
    // Thumbnails seen before are put back at once (no fade, no black flash when a filter changes).
    const cached = lib.thumbs.get(c.dataset.key);
    if (cached) {
      if (cached.duration) c.querySelector(".d").textContent = fmtShort(cached.duration);
      if (cached.text != null) c.querySelector(".tx").textContent = cached.text;
      if (cached.html) canvasPreview(c, cached.html);
      if (cached.url) {
        const img = c.querySelector("img");
        img.classList.add("ok");
        img.src = cached.url;
      }
    }
    // Auto-refresh: carry the already-decoded <img> over so the thumbnail doesn't blink while the card is rebuilt.
    const old = lib.adopt?.get(c.dataset.key), cur = c.querySelector("img");
    if (old && cur && old.classList.contains("ok")) cur.replaceWith(old);
    frag.appendChild(c);
    if (!cached) thumbObserver.observe(c);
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

let hoverClip = null;

// Hover to preview: sliding the mouse across a video card scrubs through the clip (left edge = start, right edge = end).
// One muted <video> is created on demand over the thumbnail and thrown away when the mouse leaves; clips the webview can't decode just keep their still.
let endSkim = () => {}; // stops the running preview; also called when the cards are rebuilt (a removed card gets no mouseleave) or the file is about to change
function attachSkim(c) {
  const th = c.querySelector(".th");
  const bar = document.createElement("div");
  bar.className = "pv-bar";
  bar.innerHTML = "<b></b>";
  th.appendChild(bar);
  const dEl = th.querySelector(".d");
  let v = null, frac = 0, timer = 0, dur = "", unplayable = false;
  const stop = () => {
    clearTimeout(timer);
    timer = 0;
    if (!v) return;
    const old = v;
    v = null;
    if (c.classList.contains("skim")) dEl.textContent = dur || fmtShort(old.duration);
    c.classList.remove("skim");
    old.removeAttribute("src");
    old.load(); // lets go of the file and the decoder
    old.remove();
  };
  const show = () => {
    if (!v || !c.classList.contains("skim")) return;
    const t = Math.max(0, Math.min(v.duration - 0.05, frac * v.duration));
    // One seek at a time; "seeked" catches up with the mouse. No seek when already there, or it would never stop.
    if (!v.seeking && Math.abs(v.currentTime - t) > 0.02) v.currentTime = t;
    dEl.textContent = fmtShort(frac * v.duration) + " / " + fmtShort(v.duration);
  };
  const start = () => {
    timer = 0;
    if (!c.matches(":hover")) return;
    endSkim();
    endSkim = stop;
    dur = dEl.textContent;
    const nv = v = document.createElement("video");
    const fail = () => { if (v === nv) { unplayable = true; stop(); } };
    nv.className = "pv-v";
    nv.muted = true;
    nv.preload = "auto";
    nv.addEventListener("loadeddata", () => {
      if (v !== nv) return;
      if (!nv.videoWidth || !isFinite(nv.duration)) return fail(); // only the sound can be decoded: keep the still
      c.classList.add("skim");
      show();
    });
    nv.addEventListener("seeked", () => { if (v === nv) show(); });
    nv.addEventListener("error", fail);
    nv.src = convertFileSrc(c.dataset.path);
    th.insertBefore(nv, dEl);
  };
  th.addEventListener("mousemove", (ev) => {
    const r = th.getBoundingClientRect();
    frac = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    bar.firstChild.style.width = frac * 100 + "%";
    if (v) show();
    else if (!timer && !unplayable && !ev.buttons) timer = setTimeout(start, 120); // a short pause first, so sweeping past cards doesn't load them all
  });
  c.addEventListener("mouseleave", stop);
}
window.addEventListener("blur", () => endSkim());

// ---- selecting and deleting clips in the library
let lastSel = null;
function paintSel() {
  for (const el of $("lib-grid").querySelectorAll(".clip")) el.classList.toggle("sel", lib.sel.has(el.dataset.path));
}
function selectClip(card, ev) {
  const path = card.dataset.path;
  if (ev.shiftKey && lastSel) {
    const i = lib.shown.findIndex((x) => x.path === lastSel), j = lib.shown.findIndex((x) => x.path === path);
    if (i >= 0 && j >= 0) {
      const [a, b] = i < j ? [i, j] : [j, i];
      if (!ev.ctrlKey && !ev.metaKey) lib.sel.clear();
      for (let k = a; k <= b; k++) lib.sel.add(lib.shown[k].path);
    }
  } else if (ev.ctrlKey || ev.metaKey) {
    lib.sel.has(path) ? lib.sel.delete(path) : lib.sel.add(path);
    lastSel = path;
  } else {
    lib.sel = new Set([path]);
    lastSel = path;
  }
  paintSel();
}
// Dragging from a card drags the file out (all selected files when the card is selected) into Explorer or any other app: a copy.
// Dragging from empty space between the cards draws the selection box.
let ownDrag = false;
async function dragOutFiles(card) {
  const p = card.dataset.path;
  if (!lib.sel.has(p)) { lib.sel = new Set([p]); lastSel = p; paintSel(); }
  ownDrag = true; // dropping our own files back on the app must not open them
  try { await invoke("drag_out", { paths: [...lib.sel] }); } catch (err) { console.warn("drag_out", err); }
  setTimeout(() => { ownDrag = false; app.classList.remove("dragover"); }, 400); // the drop event can land just after the drag call returns
  marqueeMoved = false;
}
// Drag across empty space to select cards (a marquee); Shift/Ctrl at the start keeps the current selection.
let marqueeMoved = false;
$("lib-grid").addEventListener("dragstart", (e) => e.preventDefault());
$("lib-grid").addEventListener("click", (e) => {
  if (!marqueeMoved) return;
  marqueeMoved = false;
  e.stopPropagation();
  e.preventDefault();
}, true);
$("lib-grid").addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || e.target.closest("input, button, .edit-btn")) return;
  const grid = $("lib-grid");
  const card0 = e.target.closest(".clip");
  const rect0 = grid.getBoundingClientRect();
  const sx = e.clientX - rect0.left + grid.scrollLeft, sy = e.clientY - rect0.top + grid.scrollTop;
  const base = e.shiftKey || e.ctrlKey || e.metaKey ? new Set(lib.sel) : new Set();
  let cx = e.clientX, cy = e.clientY, started = false, box = null, timer = 0;
  const apply = () => {
    const r = grid.getBoundingClientRect();
    const x = cx - r.left + grid.scrollLeft, y = cy - r.top + grid.scrollTop;
    const l = Math.min(sx, x), t = Math.min(sy, y), rr = Math.max(sx, x), b = Math.max(sy, y);
    if (!box) { box = document.createElement("div"); box.id = "lib-marquee"; document.body.appendChild(box); }
    box.style.cssText = `left:${l - grid.scrollLeft + r.left}px;top:${t - grid.scrollTop + r.top}px;width:${rr - l}px;height:${b - t}px`;
    const next = new Set(base);
    for (const el of grid.querySelectorAll(".clip")) {
      const c = el.getBoundingClientRect();
      const cl = c.left - r.left + grid.scrollLeft, ct = c.top - r.top + grid.scrollTop;
      if (cl < rr && cl + c.width > l && ct < b && ct + c.height > t) next.add(el.dataset.path);
    }
    lib.sel = next;
    paintSel();
  };
  const move = (ev) => {
    cx = ev.clientX; cy = ev.clientY;
    if (!started) {
      if (Math.hypot(cx - e.clientX, cy - e.clientY) < 6) return;
      started = true;
      marqueeMoved = true;
      if (card0) { up(); dragOutFiles(card0); return; } // a drag that starts on a card takes the file(s) out of the app
      lastSel = card0?.dataset.path ?? lastSel;
      timer = setInterval(() => { // scroll while the pointer is near the top or bottom edge
        const r = grid.getBoundingClientRect();
        const d = cy < r.top + 36 ? -14 : cy > r.bottom - 36 ? 14 : 0;
        if (d) { grid.scrollTop += d; apply(); }
      }, 16);
    }
    apply();
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    clearInterval(timer);
    box?.remove();
    if (started) setTimeout(() => { marqueeMoved = false; }, 60);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
});
$("lib-grid").addEventListener("click", (e) => {
  if (e.target.closest(".clip")) return;
  lib.sel.clear();
  paintSel();
});

let confirmResolve = null;
function askConfirm(msg, sub, yes) {
  $("confirm-msg").textContent = msg;
  $("confirm-sub").textContent = sub;
  $("confirm-yes").textContent = yes;
  $("confirm").hidden = false;
  $("confirm-yes").focus();
  return new Promise((r) => (confirmResolve = r));
}
function closeConfirm(v) {
  $("confirm").hidden = true;
  confirmResolve?.(v);
  confirmResolve = null;
}
$("confirm-yes").onclick = () => closeConfirm(true);
$("confirm-no").onclick = () => closeConfirm(false);
$("confirm").addEventListener("pointerdown", (e) => { if (e.target.id === "confirm") closeConfirm(false); });
document.addEventListener("keydown", (e) => {
  if ($("confirm").hidden) return;
  e.stopPropagation();
  if (e.key === "Escape") closeConfirm(false);
  else if (e.key === "Enter" && document.activeElement?.id !== "confirm-no") (e.preventDefault(), closeConfirm(true));
}, true);

// Deleted cards dissolve (soft blur) one after another in reading order, a wave across the grid, then the rest slides into the gaps.
async function animateRemoval(paths) {
  if (lib.group !== "none" && lib.groupOf) { // keep the group counts in step for headers rendered later (pagination)
    lib.groups = new Map();
    for (const e of lib.shown) { const t = lib.groupOf.get(e)?.[1]; if (t != null) lib.groups.set(t, (lib.groups.get(t) || 0) + 1); }
  }
  const gone = [...$("lib-grid").querySelectorAll(".clip")].filter((el) => paths.includes(el.dataset.path)); // grid order = reading order
  if (!gone.length) return;
  const ease = "cubic-bezier(.2,.8,.2,1)";
  const gap = Math.min(55, 700 / gone.length); // long selections keep the whole wave under ~0.7 s
  await Promise.all(gone.map((el, i) => el.animate(
    [{ opacity: 1, transform: "none", filter: "none" }, { opacity: 0, transform: "scale(.97)", filter: "blur(6px)" }],
    { duration: 320, delay: i * gap, easing: ease, fill: "forwards" }).finished.catch(() => {})));
  const grid = $("lib-grid");
  const stay = [...grid.querySelectorAll(".clip, .lib-sec")].filter((el) => !gone.includes(el));
  const first = new Map(stay.map((el) => [el, el.getBoundingClientRect()]));
  gone.forEach((el) => el.remove());
  // Date/folder/... group headers: update the count, and drop a header whose group is now empty.
  const left = new Map();
  for (const el of grid.querySelectorAll(".clip")) if (el.dataset.g) left.set(el.dataset.g, (left.get(el.dataset.g) || 0) + 1);
  for (const hd of grid.querySelectorAll(".lib-sec")) {
    const n = left.get(hd.querySelector("b").textContent) || 0;
    if (n) hd.querySelector(".n").textContent = n;
    else { hd.remove(); stay.splice(stay.indexOf(hd), 1); }
  }
  for (const el of stay) {
    const a = first.get(el), b = el.getBoundingClientRect();
    const dx = a.left - b.left, dy = a.top - b.top;
    if (dx || dy) el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 380, easing: ease });
  }
}

async function deleteSelected() {
  const paths = [...lib.sel].filter((p) => lib.all.some((x) => x.path === p));
  if (!paths.length) return;
  endSkim();
  const failed = [];
  const done = [];
  for (const p of paths) {
    try {
      await window.canvasEd.flush(p);
      await invoke("recycle_file", { path: p });
      window.canvasEd.deleted(p);
      window.__TAURI__.event.emit("file-deleted", { path: p }); // its own window closes too
      done.push(p);
    } catch (err) {
      failed.push(`${fileName(p)}: ${err}`);
    }
  }
  lib.all = lib.all.filter((x) => !done.includes(x.path));
  lib.shown = lib.shown.filter((x) => !done.includes(x.path));
  for (const p of done) lib.sel.delete(p);
  await animateRemoval(done);
  const n = paths.length - failed.length;
  const count = $("lib-count");
  const base = countLabel();
  count.textContent = failed.length ? `${failed.length} couldn't be deleted · ${failed[0]}` : `${n} moved to the Recycle Bin`;
  count.title = failed.join("\n");
  count.classList.toggle("fail", !!failed.length); // shown even where a narrow window hides the count
  setTimeout(() => { count.textContent = base; count.title = ""; count.classList.remove("fail"); }, failed.length ? 6000 : 2500);
  if (!lib.shown.length) filterLibrary();
}
document.addEventListener("keydown", (e) => {
  if (!app.classList.contains("empty") || !$("confirm").hidden || overlayOpen()) return;
  if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT" || e.target.tagName === "TEXTAREA") return;
  if ((e.key === "Delete" || e.key === "Backspace") && lib.sel.size) {
    e.preventDefault();
    deleteSelected();
  } else if (e.key.toLowerCase() === "a" && (e.ctrlKey || e.metaKey) && $("lib-grid").querySelector(".clip")) {
    e.preventDefault();
    lib.sel = new Set(lib.shown.map((x) => x.path));
    paintSel();
  } else if (e.key.toLowerCase() === "c" && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && lib.sel.size) {
    e.preventDefault();
    copySelected();
  } else if (e.key === "Enter" && lib.sel.size) {
    openDefault(selectedPaths());
  } else if ((e.key === "e" || e.key === "E") && !e.ctrlKey && !e.altKey && lib.sel.size) {
    const ps = selectedPaths().filter((p) => !PLAIN_RE.test(p) || TEXT_VIEW_RE.test(p));
    if (ps.length) openMany(ps);
  }
});

// The selected files go on the clipboard as files: paste them on a canvas, in a chat or in a folder.
async function copySelected() {
  const paths = selectedPaths();
  if (!paths.length) return;
  try {
    await invoke("copy_files_to_clipboard", { paths });
    libNote(`${paths.length} item${paths.length === 1 ? "" : "s"} copied`);
  } catch (e) { libNote(`Couldn't copy: ${e}`, true); }
}
// A short message where the library shows its count.
function libNote(text, fail = false) {
  const el = $("lib-count");
  el.textContent = text;
  el.classList.toggle("fail", fail);
  clearTimeout(libNote.t);
  libNote.t = setTimeout(() => { el.textContent = countLabel(); el.classList.remove("fail"); }, fail ? 6000 : 2500);
}

// A file that is open in a tab got a new name: the tab follows it.
function pathRenamed(old, np, tell = true) {
  if (lib.fav.delete(old)) { lib.fav.add(np); saveFav(); }
  for (const c of state.clips) {
    if (c.result?.path === old) c.result.path = np;
    if (c.path !== old) continue;
    c.path = c.probe.path = np;
    if (state.probe !== c.probe) continue;
    $("file-name").textContent = fileName(np);
    $("file-name").title = np;
    syncNameInput();
    updatePlan();
    if (state.previewStage === 0 && video.getAttribute("src")) { // was playing the file under its old name
      const t = video.currentTime || 0;
      video.src = convertFileSrc(np);
      video.load();
      video.currentTime = t;
    }
  }
  for (const ed of Object.values(EDITORS)) ed.renamed(old, np);
  if (lib.sel.delete(old)) lib.sel.add(np);
  renderClipList();
  if (tell) window.__TAURI__.event.emit("file-renamed", { old, path: np }); // a canvas window may have it open
}
// A canvas was renamed in its own window.
listen("file-renamed", ({ payload: p }) => { pathRenamed(p.old, p.path, false); if (libVisible()) refreshLibrary(); });

// Rename from an editor's file name (screenshots, canvases); returns the new path.
async function renamePath(path, name) {
  await window.canvasEd.flush(path);
  const np = await invoke("rename_file", { path, name });
  pathRenamed(path, np);
  return np;
}

// Rename a clip in the library: the name turns into a text box on the card.
function renameClip(card) {
  const path = card.dataset.path;
  const entry = lib.all.find((x) => x.path === path);
  const nm = card.querySelector(".nm");
  if (!entry || !nm || nm.querySelector("input")) return;
  const input = document.createElement("input");
  input.spellcheck = false;
  input.value = stemOf(path);
  nm.textContent = "";
  nm.appendChild(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const name = input.value.trim();
    nm.textContent = entry.name;
    if (!commit || !name || name === stemOf(path)) return;
    endSkim();
    try {
      await window.canvasEd.flush(path);
      const np = await invoke("rename_file", { path, name });
      entry.path = np;
      entry.name = fileName(np);
      card.dataset.path = np;
      card.title = np;
      const key = `${np}|${entry.mtime}`;
      if (lib.thumbs.has(card.dataset.key)) lib.thumbs.set(key, lib.thumbs.get(card.dataset.key));
      card.dataset.key = key;
      if (lib.sel.delete(path)) lib.sel.add(np);
      if (lastSel === path) lastSel = np;
      pathRenamed(path, np);
      nm.textContent = entry.name;
    } catch (e) {
      nm.textContent = entry.name;
      nm.title = String(e);
      nm.style.color = "var(--danger)";
      nm.textContent = String(e);
      setTimeout(() => { nm.style.color = ""; nm.textContent = entry.name; nm.title = ""; }, 3500);
    }
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") finish(true);
    else if (e.key === "Escape") finish(false);
    e.stopPropagation();
  });
  input.addEventListener("blur", () => finish(true));
}
document.addEventListener("keydown", (e) => {
  if (e.key === "F2" && app.classList.contains("empty") && hoverClip && !overlayOpen()) {
    e.preventDefault();
    renameClip(hoverClip);
  }
});

// What "open" should open for a card: the whole selection when the card is part of a multi-selection.
const selectedPaths = () => lib.shown.filter((x) => lib.sel.has(x.path)).map((x) => x.path);
const openTargets = (path) => (lib.sel.has(path) && lib.sel.size > 1 ? selectedPaths() : [path]);

function queueThumb(card) {
  lib.queue.push(card);
  pumpThumbs();
}

const ICON_DOC = '<svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 15.5h6M9 8.5h2"/></svg>';
const ICON_CANVAS = '<svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><rect x="6" y="7" width="5.5" height="4" rx="1"/><circle cx="16" cy="15" r="2.5"/><path d="M11.5 9h2a2.5 2.5 0 012.5 2.5v1"/></svg>';
const ICON_EDIT = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 13.5l.7-3L11 2.7a1.4 1.4 0 012 2L5.5 12.8z"/><path d="M9.8 4l2.2 2.2"/></svg>';
const ICON_AUDIO = '<svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 11v2"/></svg>';
function canvasPreview(card, html) {
  if (!html) return;
  const el = document.createElement("div");
  el.className = "cvt";
  el.innerHTML = html;
  card.querySelector(".ph").after(el);
}
function pumpThumbs() {
  while (lib.running < 3 && lib.queue.length) {
    const card = lib.queue.shift();
    if (!card.isConnected) continue;
    lib.running++;
    if (CANVAS_RE.test(card.dataset.path)) { // drawn from the file; an empty one keeps its icon
      invoke("read_canvas", { path: card.dataset.path })
        .then((text) => window.canvasThumb(text, (path) => invoke("thumbnail", { path }).then((t) => t.path && convertFileSrc(t.path))))
        .then((html) => {
          canvasPreview(card, html);
          if (card.dataset.key) lib.thumbs.set(card.dataset.key, { url: "", html });
        })
        .catch(() => {})
        .finally(() => { lib.running--; pumpThumbs(); });
      continue;
    }
    if (card.dataset.kind === "doc") {
      if (!card.querySelector(".tx")) { lib.running--; continue; } // PDF and friends: icon only
      invoke("text_preview", { path: card.dataset.path })
        .then((text) => {
          card.querySelector(".tx").textContent = text;
          if (card.dataset.key) lib.thumbs.set(card.dataset.key, { url: "", text });
        })
        .catch(() => {})
        .finally(() => { lib.running--; pumpThumbs(); });
      continue;
    }
    invoke("thumbnail", { path: card.dataset.path })
      .then((t) => {
        if (card.dataset.key) lib.thumbs.set(card.dataset.key, { url: t.path ? convertFileSrc(t.path) : "", duration: t.duration });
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

$("lib-pick").onclick = (e) => {
  if (!lib.roots.length) return chooseLibFolder();
  e.stopPropagation();
  $("fl-pop").hidden = !$("fl-pop").hidden;
  if (!$("fl-pop").hidden) renderFolderPop();
};
document.addEventListener("mousedown", (e) => { if (!e.target.closest("#fl-wrap")) $("fl-pop").hidden = true; });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("fl-pop").hidden) { $("fl-pop").hidden = true; e.stopPropagation(); } }, true);
$("fl-pop").onclick = (e) => {
  if (e.target.closest(".fl-add")) { $("fl-pop").hidden = true; return chooseLibFolder(); }
  const row = e.target.closest(".fl-row"), p = row && lib.roots[+row.dataset.i];
  if (!p) return;
  const act = e.target.closest("[data-a]")?.dataset.a;
  if (act === "rm") {
    lib.roots.splice(+row.dataset.i, 1); lib.off.delete(p);
  } else if (act === "only") {
    lib.off = new Set(lib.roots.filter((q) => q !== p));
  } else if (act === "main") {
    setMainRoot(p); lib.off.delete(p);
  } else { // the checkbox / the row itself
    lib.off.has(p) ? lib.off.delete(p) : lib.off.add(p);
  }
  saveRoots();
  lib.all = [];
  refreshLibrary();
};
$("lib-pick2").onclick = chooseLibFolder;
$("lib-open").onclick = () => lib.root && invoke("open_path", { path: lib.root });

// Thumbnail size (remembered); the grid fills the width, so this is the minimum card width.
{
  const size = $("lib-size");
  const apply = () => $("lib-grid").style.setProperty("--cell", size.value + "px");
  size.value = localStorage.getItem("libCell") || "220";
  apply();
  size.oninput = () => { apply(); localStorage.setItem("libCell", size.value); };
}

// Auto-refresh: the folder is re-read while the library is on screen (refreshLibrary leaves the grid alone when nothing changed),
// and right away when the window comes back into focus.
const libVisible = () => !document.hidden && lib.root && $("library").offsetParent !== null;
setInterval(() => { if (libVisible() && document.hasFocus()) refreshLibrary(); }, 4000);
window.addEventListener("focus", () => { if (libVisible()) refreshLibrary(); });
$("lib-search").oninput = filterLibrary;
{
  // Search lives behind a magnifier: click it (or press Ctrl+F, or tab to it) to open the box; it folds away again when left empty.
  const tools = document.querySelector("#lib-head .lh-tools"), inp = $("lib-search");
  const open = () => { inp.focus(); inp.select(); };
  $("srch-ic").onmousedown = (e) => e.preventDefault(); // keeps the focus in the box, so a second click can close it
  $("srch-ic").onclick = () => (document.activeElement === inp && !inp.value ? inp.blur() : open());
  inp.onfocus = () => tools.classList.add("srch");
  inp.onblur = () => { if (!inp.value) tools.classList.remove("srch"); };
  inp.onkeydown = (e) => { if (e.key === "Escape") { inp.value = ""; filterLibrary(); inp.blur(); } };
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f" && libVisible() && !overlayOpen() && $("confirm").hidden) { e.preventDefault(); open(); }
  });
}
$("lib-kind").onclick = (e) => {
  const k = e.target.dataset?.k;
  if (!k || k === lib.kind) return; // already on it: nothing to redo
  lib.kind = k;
  localStorage.setItem("libKind", k);
  filterLibrary();
};
$("lib-fav").onclick = () => { lib.favOnly = !lib.favOnly; localStorage.setItem("libFavOnly", lib.favOnly ? "1" : "0"); filterLibrary(); };
$("lib-game").onchange = (e) => { localStorage.setItem("libGame", e.target.value); filterLibrary(); };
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


// ------------------------------------------------------------ instant replay
const rp = { cfg: null, draft: null, status: null, listening: false };

const fmtLen = (s) => (s >= 60 ? `${s / 60} min` : `${s}s`);

function renderReplay() {
  const { cfg, status: st } = rp;
  if (!cfg || !st) return;
  const el = $("replay"), state = st.state || "off";
  el.className = state;
  $("rp-toggle").checked = cfg.enabled;
  // The strip carries no text of its own: the dot shows the state, and what needs explaining is in the tooltip.
  el.title = state === "blocked" ? st.message : st.last_game ? `${st.last_game} closed. You can still save it for a minute.`
    : state === "waiting" ? "Waiting for a fullscreen or borderless game." : "";
  // In the title bar the whole pill is the save button, so its tooltip says what a click does.
  if (recLayout() === "title" && !el.title) el.title = !cfg.enabled ? "Click to turn instant replay on" : state === "recording" ? `Click to save the last ${fmtLen(cfg.length_secs)} (${hkLabel(cfg.hotkey)})` : "";
  $("rp-save").title = `Save the last ${fmtLen(cfg.length_secs)} (${hkLabel(cfg.hotkey)})`;
  $("rp-save").disabled = state !== "recording" && !st.last_game;
}

// ------------------------------------------------------------ regular recording
// Two layouts for the recording controls, picked in Settings: "bar" (under the library) or "title" (in the title bar).
// The same elements move between the two places, so their handlers and state come along.
const recLayout = () => (localStorage.getItem("recLayout") === "title" ? "title" : "bar");
function applyRecLayout() {
  const title = recLayout() === "title";
  document.documentElement.dataset.rec = recLayout();
  if (title) {
    $("tb-ctl").append($("rec"), $("replay"));
    $("wmin").before($("rp-settings"));
  } else {
    $("rec-group").append($("rec"), $("replay"));
    $("gen-settings").append($("rp-settings"));
  }
  $("rp-name").textContent = title ? "Replay" : "Instant replay";
  renderReplay();
}
applyRecLayout();
let recStatus = { state: "off", secs: 0, bytes: 0, target: "" };
const fmtRecTime = (s) => [...(s >= 3600 ? [Math.floor(s / 3600)] : []), Math.floor(s / 60) % 60, s % 60].map((n) => String(n).padStart(2, "0")).join(":");
const SCREC_PAUSE = '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><rect x="3.5" y="3" width="3.2" height="10" rx="1"/><rect x="9.3" y="3" width="3.2" height="10" rx="1"/></svg>';
const SCREC_RESUME = '<svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor"><path d="M5 3.2v9.6L13 8z"/></svg>';
function renderRec() {
  const { state, secs, bytes, target } = recStatus, on = state === "recording" || state === "paused";
  $("rec").className = state;
  $("rec-btn-t").textContent = on ? "Stop" : recLayout() === "title" ? "Record" : "Start recording";
  $("rec-btn").disabled = state === "finishing";
  $("rec-pause").hidden = !on;
  $("rec-pause").innerHTML = state === "paused" ? SCREC_RESUME : SCREC_PAUSE;
  $("rec-pause").title = state === "paused" ? "Resume recording" : "Pause recording";
  $("rec-main").hidden = state === "off";
  $("rec-time").textContent = fmtRecTime(secs);
  $("rec-state").textContent = "· " + (state === "finishing" ? "saving…" : state);
  $("rec-sub").textContent = `${target} · ${bytes >= 1e9 ? (bytes / 1e9).toFixed(1) + " GB" : Math.round(bytes / 1e6) + " MB"}`;
}
function renderRecKey(key) { $("rec-hk").textContent = hkLabel(key); $("rec-btn").title = `Record the screen until you press Stop (${hkLabel(key)})`; }
listen("rec-status", ({ payload }) => { recStatus = payload; renderRec(); });
invoke("rec_get").then((s) => { recStatus = s; renderRec(); });
$("rec-btn").onclick = () => {
  if (recStatus.state === "off" && !rp.cfg?.folder && lib.root && rp.cfg) { rp.cfg.folder = lib.root; invoke("replay_set_config", { config: rp.cfg }); }
  invoke("rec_toggle");
};
$("rec-pause").onclick = () => invoke("rec_pause");

async function initReplay() {
  const info = await invoke("replay_get");
  rp.cfg = info.config;
  rp.status = info.status;
 
  // New installs save replays into the clip library folder.
  if (!rp.cfg.folder && lib.root) {
    rp.cfg.folder = lib.root;
    invoke("replay_set_config", { config: rp.cfg });
  }
  renderReplay();
}
initReplay();

// The window was hidden to the tray (it stays loaded): stop playback, so it comes back paused.
listen("main-hidden", () => { video.pause(); if (isOpen(EDITORS.canvas)) EDITORS.canvas.active.view.hidden(); if (typeof persistSession === "function") persistSession(); });
listen("replay-status", ({ payload }) => { rp.status = payload; renderReplay(); });
listen("replay-saved", () => { if (lib.root) refreshLibrary(); });

$("rp-toggle").onchange = (e) => {
  if (e.target.checked && !rp.cfg.folder && lib.root) rp.cfg.folder = lib.root;
  rp.cfg.enabled = e.target.checked;
  invoke("replay_set_config", { config: rp.cfg });
  renderReplay();
};
$("rp-save").onclick = async () => {
  $("rp-save").disabled = true;
  try { await invoke("replay_save"); } catch (err) { $("replay").title = String(err); }
};

// Title bar layout: clicking the pill (anywhere but its switch) saves the replay, or turns replay on when it is off.
$("replay").onclick = (e) => {
  if (recLayout() !== "title" || !rp.cfg || e.target.closest(".rp-sw")) return;
  if (!rp.cfg.enabled) $("rp-toggle").click();
  else if (!$("rp-save").disabled) $("rp-save").onclick();
};

const HK_NAMES = {
  PrintScreen: "Print Screen", BracketLeft: "[", BracketRight: "]", Equal: "=", Minus: "-", Comma: ",", Period: ".", Slash: "/", Backslash: "\\", Semicolon: ";", Quote: "'", Backquote: "`", NumpadAdd: "Num +", NumpadSubtract: "Num -", NumpadMultiply: "Num *", NumpadDivide: "Num /", NumpadDecimal: "Num .", ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→" };
let layoutMap = null; // physical key -> the character it types on the user's layout
navigator.keyboard?.getLayoutMap?.().then((m) => { layoutMap = m; if (rp.cfg) renderReplay(); }).catch(() => {});
const keyChar = (k) => { const c = layoutMap?.get(/^[A-Z0-9]$/.test(k) ? (/^\d$/.test(k) ? "Digit" : "Key") + k : k); return c && c.length === 1 ? c.toUpperCase() : null; };
const hkLabel = (hk) => hk.split("+").map((k) => keyChar(k) ?? HK_NAMES[k] ?? k.replace(/^Numpad(\d)$/, "Num $1")).join("+");
const PRESET_LENS = [30, 60, 120, 300];
function syncDialog() {
  const d = rp.draft;
  const custom = rp.customLen || !PRESET_LENS.includes(d.length_secs);
  for (const seg of document.querySelectorAll("#rp-dlg .rseg")) {
    const v = String(d[seg.dataset.key]);
    for (const s of seg.children) {
      const on = seg.dataset.key === "length_secs" ? (s.dataset.v === "custom" ? custom : !custom && s.dataset.v === v) : s.dataset.v === v;
      s.classList.toggle("on", on);
    }
  }
  $("rp-custom-row").style.display = custom ? "" : "none";
  if (!document.activeElement?.classList.contains("rp-len-in")) {
    $("rp-len-min").value = Math.floor(d.length_secs / 60);
    $("rp-len-sec").value = d.length_secs % 60;
  }
  $("rp-hotkey").textContent = hkLabel(d.hotkey);
  $("rec-pill").checked = d.rec_pill;
  $("rec-pause-replay").checked = d.rec_pause_replay;
  $("rec-open").checked = d.rec_open;
  $("rec-size").textContent = `About ${recGbPerHour(d)} GB per hour`;
  $("rp-game-only").checked = d.game_only;
  $("rp-notify").checked = d.notify;
  $("rp-cursor").checked = d.capture_cursor !== false;
  $("rp-aud-game").checked = d.audio_game;
  $("rp-aud-desktop").checked = d.audio_desktop;
  $("rp-aud-mic").checked = d.audio_mic;
  $("rp-mic-row").style.display = d.audio_mic || d.rec_audio_mic ? "" : "none";
  $("rp-tray").checked = d.keep_in_tray !== false;
  $("rp-fb-row").style.display = d.game_only ? "" : "none";
  $("rp-folder").textContent = d.folder || "Videos\\Clip Trimmer";
}
// The same bitrate table as the recorder (`video_kbps`), turned into disk use.
function recGbPerHour(d) {
  const screen = rp.monitors?.find((m) => m.id === d.rec_monitor) ?? rp.monitors?.find((m) => m.primary);
  const sh = screen ? screen.rect[3] - screen.rect[1] : 1080;
  const h = d.rec_resolution ? Math.min(d.rec_resolution, sh) : sh;
  const base = h <= 720 ? 9000 : h <= 1080 ? 14000 : h <= 1440 ? 20000 : 32000;
  const kbps = base * (d.rec_fps <= 30 ? 0.67 : d.rec_fps <= 60 ? 1 : 1.5) * ({ standard: 0.65, max: 1.5 }[d.rec_bitrate] ?? 1);
  return Math.round((kbps + 160) * 3600 / 8e6);
}
// Appearance: applies at once and is remembered on its own (it is not part of the Save/Cancel draft).
{
  const paintLook = () => { for (const s of $("look-seg").children) s.classList.toggle("on", s.dataset.v === window.dxLook.get()); };
  $("look-seg").onclick = (e) => { const v = e.target.dataset?.v; if (!v) return; window.dxLook.set(v); paintLook(); };
  paintLook();
}
{
  const paint = () => { for (const s of $("reclay-seg").children) s.classList.toggle("on", s.dataset.v === recLayout()); };
  $("reclay-seg").onclick = (e) => {
    const v = e.target.dataset?.v;
    if (!v) return;
    localStorage.setItem("recLayout", v);
    applyRecLayout(); renderRec(); paint();
  };
  paint();
}
$("rp-settings").onclick = async () => {
  rp.draft = { ...rp.cfg, folder: rp.cfg.folder || lib.root };
  rp.customLen = false;
  const mons = await invoke("replay_monitors").catch(() => []);
  const sel = $("rp-monitor");
  sel.innerHTML = "";
  for (const m of mons) sel.add(new Option(m.label, m.id));
  const main = mons.find((m) => m.primary);
  sel.value = mons.some((m) => m.id === rp.draft.monitor) ? rp.draft.monitor : main?.id ?? "";
  rp.monitors = mons;
  const mics = await invoke("replay_mics").catch(() => []);
  const ms = $("rp-mic");
  ms.innerHTML = "";
  ms.add(new Option("Windows default microphone", ""));
  for (const m of mics) ms.add(new Option(m.name, m.id));
  if (rp.draft.mic_device && !mics.some((m) => m.id === rp.draft.mic_device)) ms.add(new Option("Unplugged microphone (using the default)", rp.draft.mic_device));
  ms.value = rp.draft.mic_device || "";
  showTab("general");
  syncDialog();
  await capLoad().catch(() => {});
  $("rp-dlg").hidden = false;
};
const closeDlg = () => { capStop(); if (rp.listening) invoke("replay_capture_key", { on: false }); rp.listening = false; $("rp-hotkey").classList.remove("listening"); $("rp-dlg").hidden = true; };
$("rp-x").onclick = $("rp-cancel").onclick = closeDlg;
// Clicking the blurred backdrop closes Settings like Cancel (press and release both on the backdrop, so a text-selection drag that ends outside doesn't).
{
  let downOnBackdrop = false;
  $("rp-dlg").addEventListener("mousedown", (e) => { downOnBackdrop = e.target === $("rp-dlg"); });
  $("rp-dlg").addEventListener("click", (e) => { if (downOnBackdrop && e.target === $("rp-dlg")) closeDlg(); downOnBackdrop = false; });
}
const showTab = (t) => {
  for (const b of $("set-tabs").children) b.classList.toggle("on", b.dataset.t === t);
  for (const p of document.querySelectorAll("#rp-dlg .tabpane")) p.hidden = p.dataset.t !== t;
  $("rp-dlg").querySelector(".setpanes").scrollTop = 0;
};
$("set-tabs").onclick = (e) => { const t = e.target.dataset?.t; if (t) showTab(t); };
$("rp-folder-pick").onclick = async () => {
  const dir = await open({ directory: true, multiple: false, defaultPath: rp.draft.folder || lib.root || undefined });
  if (dir) { rp.draft.folder = dir; syncDialog(); }
};
$("rp-ok").onclick = async () => {
  if (!(await capSave())) return;
  rp.cfg = { ...rp.draft };
  invoke("replay_set_config", { config: rp.cfg });
  if (rp.cfg.folder && !samePath(rp.cfg.folder, lib.root || "")) { // clips, screenshots and the library share one folder: it becomes the main one
    setMainRoot(rp.cfg.folder);
    localStorage.removeItem("libSub");
    refreshLibrary();
  }
  renderReplay();
  closeDlg();
};
for (const seg of document.querySelectorAll("#rp-dlg .rseg")) {
  seg.onclick = (e) => {
    const v = e.target.dataset?.v;
    if (v === undefined) return;
    if (v === "custom") { rp.customLen = true; syncDialog(); $("rp-len-min").focus(); return; }
    if (seg.dataset.key === "length_secs") rp.customLen = false;
    rp.draft[seg.dataset.key] = v === "true" ? true : v === "false" ? false : /^\d+$/.test(v) ? Number(v) : v;
    syncDialog();
  };
}
const setCustomLen = () => {
  const t = (parseInt($("rp-len-min").value) || 0) * 60 + (parseInt($("rp-len-sec").value) || 0);
  rp.draft.length_secs = Math.min(900, Math.max(10, t));
};
for (const id of ["rp-len-min", "rp-len-sec"]) {
  $(id).oninput = setCustomLen;
  $(id).onchange = () => { setCustomLen(); $(id).blur(); syncDialog(); };
}
$("rp-monitor").onchange = (e) => { rp.draft.monitor = rp.draft.rec_monitor = e.target.value; syncDialog(); };
$("rp-game-only").onchange = (e) => { rp.draft.game_only = e.target.checked; syncDialog(); };
$("rp-aud-game").onchange = (e) => { rp.draft.audio_game = e.target.checked; };
$("rp-aud-desktop").onchange = (e) => { rp.draft.audio_desktop = rp.draft.rec_audio_desktop = e.target.checked; };
$("rp-aud-mic").onchange = (e) => { rp.draft.audio_mic = rp.draft.rec_audio_mic = e.target.checked; syncDialog(); };
$("rp-mic").onchange = (e) => { rp.draft.mic_device = e.target.value; };
for (const [id, key] of [["rec-pill", "rec_pill"], ["rec-pause-replay", "rec_pause_replay"], ["rec-open", "rec_open"]]) {
  $(id).onchange = (e) => { rp.draft[key] = e.target.checked; syncDialog(); };
}
$("rp-tray").onchange = (e) => { rp.draft.keep_in_tray = e.target.checked; };
$("rp-cursor").onchange = (e) => { rp.draft.capture_cursor = rp.draft.rec_cursor = e.target.checked; };
$("rp-notify").onchange = (e) => { rp.draft.notify = e.target.checked; };
function finishKey(hotkey) {
  rp.listening = false;
  invoke("replay_capture_key", { on: false });
  if (hotkey) rp.draft.hotkey = hotkey; // empty = Escape or an unknown key: keep the old one
  $("rp-hotkey").classList.remove("listening");
  syncDialog();
}
$("rp-hk-change").onclick = () => {
  rp.listening = true;
  $("rp-hotkey").textContent = "Press a key…";
  $("rp-hotkey").classList.add("listening");
  // The system-wide hook reads the key; the page's own key events below are the fallback.
  invoke("replay_capture_key", { on: true }).catch(() => {});
};
listen("replay-key", ({ payload }) => {
  if (!rp.listening) return;
  finishKey(payload.hotkey);
});
window.addEventListener("keydown", (e) => {
  if (!rp.listening) return;
  e.preventDefault();
  e.stopPropagation();
  if (["Control", "Alt", "Shift", "Meta", "Dead"].includes(e.key) && !e.code) return;
  if (["ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight"].includes(e.code)) return;
  if (e.key === "Escape") return finishKey("");
  const key = e.code.startsWith("Key") ? e.code.slice(3) : e.code.startsWith("Digit") ? e.code.slice(5) : e.code;
  if (!key || key === "Unidentified") return;
  const mods = [e.ctrlKey && "Ctrl", e.altKey && "Alt", e.shiftKey && "Shift"].filter(Boolean);
  finishKey([...mods, key].join("+"));
}, true);

window.__TAURI__.app?.getVersion().then((v) => { $("ver").textContent = `v${v}`; $("upd-ver").textContent = `v${v}`; }).catch(() => {});

// ------------------------------------------------------------ updates
const upd = { busy: false, pct: -1 };
const autoUpdate = () => localStorage.getItem("autoUpdate") !== "0";
$("upd-auto").checked = autoUpdate();
$("upd-auto").onchange = (e) => localStorage.setItem("autoUpdate", e.target.checked ? "1" : "0");
const updUi = (title, sub, pct, err) => {
  $("upd-prog").hidden = false;
  $("upd-prog-t").textContent = title;
  $("upd-prog-s").textContent = sub;
  $("upd-bar").classList.toggle("busy", pct < 0);
  $("upd-fill").style.width = `${Math.max(0, pct) * 100}%`;
  $("upd-prog-x").hidden = !err;
};
$("upd-prog-x").onclick = () => { $("upd-prog").hidden = true; };
listen("update-progress", ({ payload: p }) => {
  if (!upd.installing) return;
  upd.pct = p.phase === "download" ? p.pct : -1;
  refreshTaskbar();
  if (p.phase === "download") updUi("Updating dx.cap", p.pct >= 0 ? `Downloading… ${Math.round(p.pct * 100)}%` : "Downloading…", p.pct);
  else if (p.phase === "installing") updUi("Updating dx.cap", "Installing…", -1);
  else updUi("Updating dx.cap", "Restarting…", -1);
});
// Declining only silences that version until the next launch; the check repeats while the app stays open (it can sit in the tray for days).
const updWindowShown = async () => {
  try { return await window.__TAURI__.window.getCurrentWindow().isVisible(); } catch { return true; }
};
async function promptUpdate(info, manual) {
  if (upd.busy || upd.installing) return;
  upd.busy = true;
  const note = $("upd-note");
  try {
    // Only the changes: drop the manual-install boilerplate after "---" (and old "Portable build." bodies).
    const changes = (info.notes || "").split(/\r?\n---/)[0].split(/\r?\n/)
      .map((l) => l.trim()).filter((l) => l && !/^#/.test(l) && !/^Portable build/i.test(l)).slice(0, 6)
      .map((l) => (l.length > 90 ? l.slice(0, 89) + "…" : l));
    $("confirm-yes").classList.add("ok");
    const yes = await askConfirm(`dx.cap v${info.latest} is available`, `You have v${info.current}. dx.cap will download it, restart and open again.${changes.length ? "\n\n" + changes.join("\n") : ""}`, "Update and restart");
    $("confirm-yes").classList.remove("ok");
    if (!yes) { upd.declined.add(info.latest); return; }
    if (unsavedShots() && !(await askUnsaved("Update without saving"))) return;
    note.textContent = "Downloading the update…";
    $("upd-check").disabled = true;
    upd.installing = true;
    upd.pct = 0;
    refreshTaskbar();
    updUi("Updating dx.cap", "Downloading… 0%", 0);
    try {
      await invoke("update_install", { url: info.url, size: info.size || 0, sha256: info.sha256 || "" });
    } catch (err) {
      upd.installing = false;
      refreshTaskbar();
      updUi("Update failed", String(err), 0, true);
      note.textContent = `Update failed: ${err}`;
    }
  } finally {
    upd.busy = false;
    $("upd-check").disabled = false;
  }
}
async function checkForUpdate(manual) {
  if (upd.busy || upd.installing) return;
  const note = $("upd-note");
  let info;
  if (manual) { $("upd-check").disabled = true; note.textContent = "Checking…"; }
  try {
    info = await invoke("update_check");
  } catch (err) {
    if (manual) note.textContent = `Update failed: ${err}`;
    else console.warn("update check failed", err);
    return;
  } finally {
    if (manual) $("upd-check").disabled = false;
  }
  if (!info.available) {
    if (manual) note.textContent = `You're on the latest version (v${info.current})`;
    return;
  }
  if (manual) { note.textContent = `v${info.latest} is available`; return promptUpdate(info, true); }
  if (upd.declined.has(info.latest)) return;
  // Hidden in the tray (or autostart): don't prompt into a window nobody sees, wait until it is shown again.
  if (!(await updWindowShown())) { upd.pending = info; return; }
  upd.pending = null;
  return promptUpdate(info, false);
}
window.addEventListener("focus", () => {
  const info = upd.pending;
  if (info && autoUpdate() && !upd.declined.has(info.latest) && $("confirm").hidden) { upd.pending = null; promptUpdate(info, false); }
});
$("upd-check").onclick = () => { checkForUpdate(true); };
upd.declined = new Set();
const autoCheck = () => { if (autoUpdate()) checkForUpdate(false); };
setTimeout(autoCheck, 4000);
setInterval(autoCheck, 6 * 60 * 60 * 1000);

// ------------------------------------------------------------ screenshot / recording keys (rows live in the settings dialog)
const cap = { cfg: null, draft: null, key: null };
const capIds = { full_key: "cap-full", region_key: "cap-region", record_key: "cap-record", screen_key: "cap-screen" };
function capPaint() {
  if (!cap.draft) return;
  for (const k in capIds) {
    $(capIds[k]).textContent = cap.key === k ? "Press a key…" : hkLabel(cap.draft[k]);
    $(capIds[k]).classList.toggle("listening", cap.key === k);
  }
}
function capStop() { if (cap.key) invoke("replay_capture_key", { on: false }); cap.key = null; }
async function capLoad() {
  cap.cfg = await invoke("capture_get");
  cap.draft = { ...cap.cfg };
  $("cap-diag").textContent = "Click Change, then press the keys you want. Esc keeps the old one";
  $("cap-sound").checked = cap.draft.sound !== false;
  capPaint();
}
$("cap-sound").onchange = (e) => { if (cap.draft) cap.draft.sound = e.target.checked; };
// false = not saved (two actions share a key)
async function capSave() {
  const vals = Object.keys(capIds).map((k) => cap.draft[k]);
  if (new Set(vals).size < vals.length) { $("cap-diag").textContent = "Each capture action needs its own key."; return false; }
  await invoke("capture_set", { config: cap.draft });
  renderRecKey(cap.draft.screen_key);
  return true;
}
for (const b of document.querySelectorAll(".cap-ch")) {
  b.onclick = () => { capStop(); cap.key = b.dataset.k; capPaint(); invoke("replay_capture_key", { on: true }).catch(() => {}); };
}
listen("replay-key", ({ payload }) => {
  if (!cap.key) return;
  const k = cap.key;
  capStop();
  if (payload.hotkey) cap.draft[k] = payload.hotkey;
  capPaint();
});
$("cap-reset").onclick = () => { capStop(); cap.draft = { ...cap.draft, full_key: "PrintScreen", region_key: "Ctrl+PrintScreen", record_key: "Shift+PrintScreen", screen_key: "Alt+F9" }; capPaint(); };
invoke("capture_get").then((c) => renderRecKey(c.screen_key));
renderTabs();

// ------------------------------------------------------------ hotkeys while this window has the focus
// The global hook is meant to see every key, but when it doesn't (the app itself is focused) the
// window reports the combo; the backend ignores a key it already got from the hook.
{
  const skip = new Set(["Control", "Alt", "Shift", "Meta"]);
  const send = (e) => {
    if (skip.has(e.key) || (e.isComposing && e.key !== "Dead" && e.key !== "Process") || (typeof cap !== "undefined" && cap.key) || rp.listening) return;
    if (e.target.closest?.("input, textarea, select") && !e.ctrlKey && !e.altKey && !/^(F\d+|PrintScreen)$/.test(e.key)) return; // plain typing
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

// ------------------------------------------------------------ Alt is only a modifier here
// Tapping Alt would otherwise put Windows into menu mode (arrow cursor, the page stops getting the wheel and keys).
for (const t of ["keydown", "keyup"]) {
  window.addEventListener(t, (e) => { if (e.key === "Alt" || e.code === "AltLeft" || e.code === "AltRight") e.preventDefault(); }, true);
}

// ------------------------------------------------------------ link downloads (yt-dlp, see dl.rs)
// "+" menu -> "Download from link…" (or Ctrl+V with a link on the clipboard). Jobs queue one after another; each shows as a card
// above the library with progress, and when it finishes the file is just a clip in the library folder.
const dl = { jobs: [], seq: 0, info: null, infoFor: "", timer: 0, kind: localStorage.getItem("dlKind") || "video", q: localStorage.getItem("dlQ") || "0" };
const isUrl = (s) => /^https?:\/\/\S+$/i.test((s || "").trim());
const placePop = (el) => { const r = $("tab-open").getBoundingClientRect(); el.style.top = Math.round(r.bottom + 6) + "px"; el.style.left = Math.max(8, Math.min(Math.round(r.left - 4), innerWidth - 430)) + "px"; };
const closeMenus = () => { $("plus-menu").hidden = true; $("dl-pop").hidden = true; };
const fmtClock = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

$("tab-open").onclick = (e) => {
  e.stopPropagation();
  const open = !$("plus-menu").hidden;
  closeMenus();
  placePop($("plus-menu"));
  $("plus-menu").hidden = open;
};
$("pm-file").onclick = () => { closeMenus(); pickFile(); };
$("pm-link").onclick = () => openDl("");
// New text file: created empty in the library folder, then opened in the text editor.
async function newTextFile() {
  closeMenus();
  if (!lib.root) {
    await chooseLibFolder();
    if (!lib.root) return;
  }
  try {
    const path = await invoke("create_text_file", { folder: lib.root });
    refreshLibrary();
    window.textEd.open(path);
  } catch (e) { console.error(e); alert(String(e)); }
}
$("pm-text").onclick = newTextFile;
// New canvas: an empty .dxcanvas in the library folder, opened in the canvas editor.
async function newCanvasFile() {
  closeMenus();
  if (!lib.root) {
    await chooseLibFolder();
    if (!lib.root) return;
  }
  try {
    const path = await invoke("create_canvas_file", { folder: lib.root });
    refreshLibrary();
    window.canvasEd.open(path);
  } catch (e) { console.error(e); alert(String(e)); }
}
$("pm-canvas").onclick = newCanvasFile;
// Right-click on empty library space shows the same options as the + button.
$("drop").addEventListener("contextmenu", (e) => {
  if (e.target.closest(".clip, input, select, button, .lib-sec, .lib-head-row, #lib-head, .dl-card")) return;
  e.preventDefault();
  closeMenus();
  const m = $("plus-menu");
  m.hidden = false;
  m.style.top = Math.max(8, Math.min(e.clientY, innerHeight - m.offsetHeight - 8)) + "px";
  m.style.left = Math.max(8, Math.min(e.clientX, innerWidth - m.offsetWidth - 8)) + "px";
});
document.addEventListener("mousedown", (e) => { if (!e.target.closest("#plus-menu, #dl-pop, #tab-open")) closeMenus(); }, true); // capture: the tab bar's drag region swallows the event otherwise
$("dl-cancel").onclick = closeMenus;

async function openDl(url) {
  closeMenus();
  if (!lib.root) {
    await chooseLibFolder(); // downloads are saved into the library folder
    if (!lib.root) return;
  }
  $("dl-url").value = url || "";
  $("dl-dest").textContent = "Saves to " + lib.root;
  $("dl-dest").title = lib.root;
  setDlKind(dl.kind); setDlQ(dl.q);
  $("dl-meta").hidden = true; $("dl-err").hidden = true;
  placePop($("dl-pop"));
  $("dl-pop").hidden = false;
  dl.infoFor = "";
  $("dl-go").disabled = !isUrl(url);
  $("dl-url").focus();
  if (isUrl(url)) fetchDlInfo();
  else navigator.clipboard?.readText?.().then((t) => { if (isUrl(t) && !$("dl-url").value) { $("dl-url").value = t.trim(); onDlUrl(); } }).catch(() => {});
}
function setDlKind(k) {
  dl.kind = k; localStorage.setItem("dlKind", k);
  for (const b of $("dl-kind").children) b.classList.toggle("on", b.dataset.v === k);
  $("dl-qrow").hidden = k === "audio";
}
function setDlQ(q) {
  dl.q = q; localStorage.setItem("dlQ", q);
  for (const b of $("dl-q").children) b.classList.toggle("on", b.dataset.v === q);
}
$("dl-kind").onclick = (e) => e.target.dataset?.v && setDlKind(e.target.dataset.v);
$("dl-q").onclick = (e) => e.target.dataset?.v && setDlQ(e.target.dataset.v);

function onDlUrl() {
  const u = $("dl-url").value.trim();
  $("dl-go").disabled = !isUrl(u);
  clearTimeout(dl.timer);
  dl.info = null; dl.infoFor = "";
  $("dl-meta").hidden = true; $("dl-err").hidden = true;
  if (isUrl(u)) dl.timer = setTimeout(fetchDlInfo, 350);
}
async function fetchDlInfo() {
  const u = $("dl-url").value.trim();
  if (!isUrl(u)) return;
  dl.infoFor = u;
  $("dl-sub").textContent = "Looking it up…";
  $("dl-tt").textContent = "";
  $("dl-th").removeAttribute("src");
  $("dl-meta").hidden = false; $("dl-err").hidden = true;
  try {
    const i = await invoke("dl_info", { url: u });
    if (dl.infoFor !== u) return;
    dl.info = i;
    $("dl-tt").textContent = i.title || u;
    $("dl-sub").textContent = [i.site, i.duration ? fmtClock(i.duration) : ""].filter(Boolean).join(" · ");
    if (i.thumbnail) $("dl-th").src = i.thumbnail; else $("dl-th").removeAttribute("src");
  } catch (err) {
    if (dl.infoFor !== u) return;
    $("dl-meta").hidden = true;
    $("dl-err").textContent = String(err);
    $("dl-err").hidden = false;
  }
}
$("dl-url").oninput = onDlUrl;
$("dl-url").onkeydown = (e) => {
  if (e.key === "Enter" && !$("dl-go").disabled) $("dl-go").click();
  if (e.key === "Escape") closeMenus();
};
$("dl-go").onclick = () => {
  const url = $("dl-url").value.trim();
  if (!isUrl(url)) return;
  const i = dl.infoFor === url ? dl.info : null;
  let site = "";
  try { site = new URL(url).hostname.replace(/^www\./, ""); } catch {}
  dl.jobs.push({ id: "dl" + ++dl.seq, url, title: i?.title || url, thumb: i?.thumbnail || "", site: (i?.site || site).toUpperCase(), audio: dl.kind === "audio", height: +dl.q, state: "wait", pct: 0 });
  closeMenus();
  renderDl();
  pumpDl();
};

// Ctrl+V with a link on the clipboard (outside any text box) opens the download popover.
document.addEventListener("paste", (e) => {
  const t = e.target;
  if (t && (t.closest?.("input, textarea, select, [contenteditable]") || t.isContentEditable)) return;
  const text = e.clipboardData?.getData("text") || "";
  if (isUrl(text)) { e.preventDefault(); openDl(text.trim()); }
});

function pumpDl() {
  if (dl.stopping || dl.jobs.some((j) => j.state === "run")) return; // a cancelled one first has to wind down
  const j = dl.jobs.find((x) => x.state === "wait");
  if (!j) return;
  j.state = "run"; j.phase = "prepare"; j.pct = -1;
  invoke("dl_start", { id: j.id, url: j.url, folder: lib.root, audio: j.audio, height: j.height }).catch((err) => { dlEnded(j.id); failDl(j.id, String(err)); });
  renderDl();
}
function dlEnded(id) {
  if (dl.stopping !== id) return;
  dl.stopping = null;
  pumpDl();
}
function failDl(id, msg) {
  const j = dl.jobs.find((x) => x.id === id);
  if (!j) return;
  j.state = "err"; j.err = msg;
  renderDl(); pumpDl();
}
listen("dl-progress", ({ payload: p }) => {
  const j = dl.jobs.find((x) => x.id === p.id);
  if (!j || j.state !== "run") return;
  j.phase = p.phase; j.pct = p.pct; j.speed = p.speed; j.eta = p.eta; j.total = p.total;
  if (p.phase === "download" && p.part > 1 && p.pct >= 0) j.pct = p.pct; // video and audio come as two parts; each runs 0-100%
  renderDl();
});
listen("dl-error", ({ payload: p }) => { dlEnded(p.id); if (p.error !== "cancelled") failDl(p.id, p.error || "Download failed"); });
listen("dl-done", async ({ payload: p }) => {
  dlEnded(p.id);
  const j = dl.jobs.find((x) => x.id === p.id);
  if (!j) return;
  dl.jobs = dl.jobs.filter((x) => x !== j);
  renderDl(); pumpDl();
  await refreshLibrary();
  const name = fileName(p.path);
  for (const c of $("lib-grid").querySelectorAll(".clip")) if (c.dataset.path === p.path) { c.classList.add("just"); const off = () => c.classList.remove("just"); setTimeout(off, 4000); window.addEventListener("pointerdown", off, { once: true, capture: true }); c.scrollIntoView({ block: "nearest" }); }
  const t = $("toast");
  $("toast-t").textContent = "Saved " + name;
  $("toast-s").textContent = "Downloaded to " + lib.root;
  const a = $("toast-a");
  a.hidden = false; a.textContent = "Open & trim";
  a.onclick = () => { t.classList.remove("show"); openMany([p.path]); };
  t.classList.remove("show"); void t.offsetWidth; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 8000);
});

function renderDl() {
  const g = $("dl-grid");
  g.hidden = !dl.jobs.length;
  // Update cards in place: rebuilding the HTML on every progress tick reloaded the thumbnail (flicker).
  const have = new Map([...g.children].map((el) => [el.dataset.id, el]));
  for (const el of have.values()) if (!dl.jobs.some((j) => j.id === el.dataset.id)) el.remove();
  dl.jobs.forEach((j, i) => {
    const run = j.state === "run", err = j.state === "err";
    const ind = run && (j.pct < 0 || j.phase !== "download");
    let a = "", b = "";
    if (err) a = escapeHtml(j.err);
    else if (j.state === "wait") a = "Waiting…";
    else if (j.phase === "prepare") a = "Getting ready…";
    else if (j.phase === "finishing") a = "Finishing…";
    else {
      a = j.pct >= 0 ? Math.round(j.pct * 100) + "%" : "Downloading…";
      b = [j.speed ? (j.speed / 1e6).toFixed(1) + " MB/s" : "", j.eta != null && j.eta > 0 ? fmtClock(j.eta) + " left" : ""].filter(Boolean).join(" · ");
    }
    const bar = err ? "" : `<div class="bar${ind ? " ind" : ""}"><i style="width:${Math.max(0, (j.pct || 0) * 100)}%"></i></div>`;
    let el = have.get(j.id);
    if (!el) {
      const img = j.thumb ? `<img src="${escapeHtml(j.thumb)}" alt="" />` : "";
      el = document.createElement("div");
      el.className = "clip dl"; el.dataset.id = j.id;
      el.innerHTML = `<div class="th"><div class="scene"></div>${img}<span class="rp-tag src">${escapeHtml(j.site || "LINK")}</span><button class="dlx"></button><div class="dlov"></div></div>`
        + `<div class="nm">${escapeHtml(j.title)}</div><div class="mt"><span class="num">${j.audio ? "Audio" : j.height ? j.height + "p" : "Best quality"}</span></div>`;
    }
    el.classList.toggle("err", err);
    const x = el.querySelector(".dlx"); x.title = run || j.state === "wait" ? "Cancel" : "Dismiss"; x.textContent = "✕";
    const html = `<div class="st"><span>${a}</span><span class="num">${b}</span></div>${bar}`;
    const ov = el.querySelector(".dlov");
    const bi = ov.querySelector(".bar"), want = !err;
    if (bi && want && ov.querySelector(".st span")?.textContent !== undefined && !!bi.classList.contains("ind") === ind) {
      const sp = ov.querySelectorAll(".st span");
      sp[0].innerHTML = a; sp[1].textContent = b;
      bi.firstElementChild.style.width = Math.max(0, (j.pct || 0) * 100) + "%";
    } else ov.innerHTML = html;
    if (g.children[i] !== el) g.insertBefore(el, g.children[i] || null);
  });
  g.querySelectorAll(".dlx").forEach((x) => x.onclick = () => {
    const id = x.closest(".clip").dataset.id;
    const j = dl.jobs.find((y) => y.id === id);
    if (j?.state === "run") { dl.stopping = id; invoke("dl_cancel", { id }); }
    dl.jobs = dl.jobs.filter((y) => y.id !== id);
    renderDl(); pumpDl();
  });
  updateDlChip();
}
// While another tab is on screen, a small chip next to the window buttons (and a line on the Library tab) shows the progress.
function updateDlChip() {
  const live = dl.jobs.filter((j) => j.state === "run" || j.state === "wait");
  const away = $("library").offsetParent === null;
  const chip = $("dl-chip");
  chip.hidden = !(live.length && away);
  const cur = live.find((j) => j.state === "run");
  const pct = cur && cur.pct >= 0 && cur.phase === "download" ? Math.round(cur.pct * 100) : -1;
  $("dl-chip-t").textContent = "Downloading" + (pct >= 0 ? " · " + pct + "%" : "") + (live.length > 1 ? ` (${live.length})` : "");
  let line = $("tab-lib").querySelector(".dlline");
  if (live.length && away) {
    if (!line) { line = document.createElement("i"); line.className = "dlline"; $("tab-lib").appendChild(line); }
    line.style.width = Math.max(pct, 8) + "%";
  } else line?.remove();
}
$("dl-chip").onclick = showLibrary;
setInterval(() => { updateDlChip(); refreshTaskbar(); }, 1000);


// ------------------------------------------------------------ level meter (inside the volume bar)
// FFmpeg measures the peak level of the chosen tracks every 50 ms (once per file/track choice), and the bar follows
// the playhead through that list. No Web Audio is needed, so playback itself is never touched.
const env = { key: "", data: null, seq: 0 };
function loadEnvelope() {
  const p = state.probe;
  if (!p || !p.has_audio) { env.key = ""; env.data = null; return; }
  const key = `${p.path}|${state.tracks}|${state.levels}`;
  if (key === env.key) return;
  env.key = key; env.data = null;
  const seq = ++env.seq;
  invoke("audio_envelope", { path: p.path, tracks: state.tracks, levels: state.levels })
    .then((d) => { if (seq === env.seq) env.data = d; })
    .catch(() => {});
}
{
  const fill = $("vol-meter").firstElementChild;
  let shown = -60, running = false;
  const loop = () => {
    let db = -60;
    if (env.data && !video.paused && !video.muted) {
      const i = Math.min(env.data.length - 1, Math.max(0, Math.floor((video.currentTime || 0) * 20)));
      db = Math.max(-60, Math.min(0, env.data[i] + (gainOff() ? -999 : gainDb))); // what leaves the speakers
    }
    const was = shown;
    shown = db > shown ? db : Math.max(db, shown - 1.2); // quick attack, slow fall
    running = !video.paused || shown > -60;
    if (running) requestAnimationFrame(loop);
    if (shown <= -60 && was <= -60) return; // silent: leave the DOM alone
    fill.style.setProperty("--mh", `${fill.parentElement.clientHeight}px`);
    fill.style.height = `${((shown + 60) / 60) * 100}%`;
  };
  video.addEventListener("play", () => { if (!running) loop(); });
}
