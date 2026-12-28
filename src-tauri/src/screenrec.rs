//! Regular recording: press start, get one MP4 of the screen when you press stop.
//!
//! FFmpeg writes MPEG-TS straight into a hidden folder next to the clips, so a crash or a power cut leaves
//! something playable. Pausing (or losing the screen to the lock screen or a UAC prompt) ends one part and a
//! later one continues its timestamps; on stop the parts are remuxed into the MP4 without re-encoding.

use crate::{ffmpeg, library, replay};
use serde::Serialize;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

/// FFmpeg's MPEG-TS files begin at 1.4 s.
const TS_START: f64 = 1.4;

#[derive(Debug, Clone, Serialize)]
pub struct Status {
    /// off | recording | paused | finishing
    pub state: String,
    /// Recorded time, pauses not counted.
    pub secs: u64,
    pub bytes: u64,
    /// The game's name, or "Screen".
    pub target: String,
}

#[derive(Default)]
struct Ctl {
    stop: AtomicBool,
    paused: AtomicBool,
    /// The app is closing: write the file, but leave windows and the replay buffer alone.
    exiting: AtomicBool,
}

struct Active {
    ctl: Arc<Ctl>,
    thread: std::thread::JoinHandle<()>,
}

static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);
/// From the start of a recording until its file is written.
static BUSY: AtomicBool = AtomicBool::new(false);
static STATUS: Mutex<Option<Status>> = Mutex::new(None);

pub fn is_active() -> bool {
    BUSY.load(Ordering::SeqCst)
}

pub fn status() -> Status {
    STATUS.lock().unwrap().clone().unwrap_or(Status { state: "off".into(), secs: 0, bytes: 0, target: String::new() })
}

fn set_status(app: &AppHandle, state: &str, secs: u64, bytes: u64, target: &str) {
    let s = Status { state: state.into(), secs, bytes, target: target.into() };
    let changed = {
        let mut cur = STATUS.lock().unwrap();
        let changed = cur.as_ref().map_or(true, |c| c.state != s.state);
        *cur = Some(s.clone());
        changed
    };
    let _ = app.emit("rec-status", s);
    if changed {
        crate::refresh_tray(app);
    }
}

pub fn toggle(app: &AppHandle) {
    if let Some(a) = ACTIVE.lock().unwrap().as_ref() {
        if !a.thread.is_finished() {
            a.ctl.stop.store(true, Ordering::SeqCst);
            return;
        }
    }
    if let Err(e) = start(app) {
        replay::toast_message(app, "Couldn't record", &e, None, None);
    }
}

pub fn toggle_pause() {
    if let Some(a) = ACTIVE.lock().unwrap().as_ref() {
        a.ctl.paused.fetch_xor(true, Ordering::SeqCst);
    }
}

/// The app is closing: finish the file first.
pub fn shutdown(_app: &AppHandle) {
    let active = ACTIVE.lock().unwrap().take();
    if let Some(a) = active {
        a.ctl.exiting.store(true, Ordering::SeqCst);
        a.ctl.stop.store(true, Ordering::SeqCst);
        let _ = a.thread.join();
    }
}

#[tauri::command]
pub fn rec_get() -> Status {
    status()
}

#[tauri::command]
pub fn rec_toggle(app: AppHandle) {
    std::thread::spawn(move || toggle(&app));
}

#[tauri::command]
pub fn rec_pause() {
    toggle_pause();
}

/// Everything decided at the start, so that every part of one recording matches.
struct Plan {
    cfg: replay::Config,
    idx: u32,
    rect: (i32, i32, i32, i32),
    kbps: u32,
    sources: Vec<replay::Source>,
    tracks: Vec<&'static str>,
    target: String,
    folder: PathBuf,
    /// "Recording <date>", or "Recording <game> <date>".
    name: String,
    parts: PathBuf,
}

fn plan(app: &AppHandle) -> Result<Plan, String> {
    let cfg = app.state::<replay::Replay>().config();
    let game = if cfg.rec_source == "game" { replay::focused_game() } else { None };
    let monitors = replay::monitors();
    let monitor = game
        .as_ref()
        .and_then(|g| monitors.iter().find(|m| m.rect == g.monitor))
        .or_else(|| monitors.iter().find(|m| m.id == cfg.rec_monitor))
        .or_else(|| monitors.iter().find(|m| m.primary))
        .ok_or("No monitor found.")?;
    let (idx, rect) = (monitor.idx, monitor.rect);
    let screen_h = (rect.3 - rect.1).max(0) as u32;
    let height = if cfg.rec_resolution == 0 { screen_h } else { cfg.rec_resolution.min(screen_h) };
    let kbps = replay::video_kbps(height, cfg.rec_fps, &cfg.rec_bitrate);

    let mut sources = Vec::new();
    if let Some(g) = &game {
        sources.push(replay::Source::Game(Some(g.pid)));
    }
    if cfg.rec_audio_desktop {
        sources.push(replay::Source::Desktop);
    }
    if cfg.rec_audio_mic {
        sources.push(replay::Source::Mic(cfg.mic_device.clone()));
    }
    let tracks = sources.iter().map(|s| s.name()).collect();

    let folder = replay::clip_folder(app);
    let stamp = chrono::Local::now().format("%Y-%m-%d %H-%M-%S").to_string();
    let who = game.as_ref().map(|g| replay::sanitize(&g.name).chars().take(80).collect::<String>().trim().to_string()).filter(|n| !n.is_empty());
    let name = match &who {
        Some(w) => format!("Recording {w} {stamp}"),
        None => format!("Recording {stamp}"),
    };
    let parts = folder.join(format!(".recording-{stamp}"));
    std::fs::create_dir_all(&parts).map_err(|e| format!("Can't write to {}: {e}", folder.display()))?;
    Ok(Plan { idx, rect, kbps, sources, tracks, target: who.unwrap_or_else(|| "Screen".into()), folder, name, parts, cfg })
}

fn start(app: &AppHandle) -> Result<(), String> {
    if crate::record::is_recording() {
        return Err("Stop the region recording first.".into());
    }
    if BUSY.swap(true, Ordering::SeqCst) {
        return Err("The last recording is still being written.".into());
    }
    let plan = match plan(app) {
        Ok(p) => p,
        Err(e) => {
            BUSY.store(false, Ordering::SeqCst);
            return Err(e);
        }
    };
    let ctl = Arc::new(Ctl::default());
    let (a, c) = (app.clone(), ctl.clone());
    let mut active = ACTIVE.lock().unwrap();
    let thread = std::thread::spawn(move || run(a, plan, c));
    *active = Some(Active { ctl, thread });
    Ok(())
}

fn error_log() -> PathBuf {
    std::env::temp_dir().join("dxcap-record-ffmpeg.log")
}

fn last_error() -> String {
    let t = std::fs::read_to_string(error_log()).unwrap_or_default();
    t.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim().chars().take(160).collect()
}

fn spawn(plan: &Plan, ports: &[u16], path: &Path, offset: f64) -> Result<Child, String> {
    let fps = plan.cfg.rec_fps.clamp(1, 240);
    let mut c = ffmpeg::command_interactive(); // keeps stdin so "q" can end the part cleanly
    let src = replay::video_source(plan.idx, plan.rect, fps, plan.cfg.rec_cursor);
    c.args(["-xerror", "-loglevel", "error", "-f", "lavfi", "-i", &src]);
    for port in ports {
        c.args(["-f", "f32le", "-ar", "48000", "-ac", "2", "-i", &format!("tcp://127.0.0.1:{port}")]);
    }
    c.args(["-map", "0:v", "-vf", &replay::video_filter(plan.cfg.rec_resolution)]);
    for i in 0..ports.len() {
        c.args(["-map", &format!("{}:a", i + 1)]);
    }
    if !ports.is_empty() {
        c.args(["-af", "aresample=async=1", "-c:a", "aac", "-b:a", "160k"]);
    }
    c.args(replay::encoder_args(plan.kbps));
    c.args(["-g", &(fps * 2).to_string(), "-f", "mpegts", "-output_ts_offset", &format!("{offset:.3}")]);
    c.arg(path);
    let err = std::fs::File::create(error_log()).map(Stdio::from).unwrap_or_else(|_| Stdio::null());
    c.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(err);
    c.spawn().map_err(|e| format!("Could not start FFmpeg: {e}"))
}

/// "q" lets FFmpeg write out what it still holds; it is killed if it doesn't end.
fn end(child: &mut Child) {
    if let Some(mut i) = child.stdin.take() {
        let _ = i.write_all(b"q\n");
    }
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_secs(8) {
        if let Ok(Some(_)) = child.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn size_of(p: &Path) -> u64 {
    std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

fn run(app: AppHandle, plan: Plan, ctl: Arc<Ctl>) {
    if plan.cfg.rec_pause_replay {
        replay::hold(&app, true);
    }
    if plan.cfg.rec_pill {
        let (a, rect, c) = (app.clone(), plan.rect, ctl.clone());
        std::thread::spawn(move || pill(&a, rect, &c));
    }
    let mut parts: Vec<PathBuf> = Vec::new();
    // Length and size of the parts that are finished.
    let (mut done, mut bytes) = (0.0f64, 0u64);
    let mut fails: Vec<Instant> = Vec::new();
    let mut failure = String::new();
    let mut n = 0u32;
    let show = |state: &str, secs: f64, bytes: u64| {
        if ctl.exiting.load(Ordering::SeqCst) {
            return;
        }
        set_status(&app, state, secs as u64, bytes, &plan.target);
        if let Some(w) = app.get_webview_window("recpill") {
            let _ = w.eval(&format!("set({}, {})", secs as u64, state == "paused"));
        }
    };

    while !ctl.stop.load(Ordering::SeqCst) {
        if ctl.paused.load(Ordering::SeqCst) {
            show("paused", done, bytes);
            std::thread::sleep(Duration::from_millis(200));
            continue;
        }
        show("recording", done, bytes);
        n += 1;
        let path = plan.parts.join(format!("part{n:04}.ts"));
        // The game's track stays silent once the game is closed: the parts must all have the same tracks.
        let audio = match replay::Audio::start(plan.sources.clone(), false) {
            Ok(a) => a,
            Err(e) => {
                failure = format!("Audio socket failed: {e}");
                break;
            }
        };
        let mut child = match spawn(&plan, &audio.ports, &path, done) {
            Ok(c) => c,
            Err(e) => {
                audio.stop();
                failure = e;
                break;
            }
        };
        let started = Instant::now();
        let mut shown = Instant::now();
        let mut broke = false;
        while !ctl.stop.load(Ordering::SeqCst) && !ctl.paused.load(Ordering::SeqCst) {
            if let Ok(Some(_)) = child.try_wait() {
                broke = true;
                break;
            }
            if shown.elapsed() >= Duration::from_millis(500) {
                shown = Instant::now();
                show("recording", done + started.elapsed().as_secs_f64(), bytes + size_of(&path));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        end(&mut child);
        audio.stop();
        match replay::seg_times(&path) {
            Some((start, secs)) if secs > 0.0 => {
                bytes += size_of(&path);
                // The small gap keeps the next part's first sound (encoder priming) from overlapping this one.
                done = (start + secs - TS_START + 0.05).max(done);
                parts.push(path);
            }
            _ => {
                let _ = std::fs::remove_file(&path);
            }
        }
        if broke && !ctl.stop.load(Ordering::SeqCst) {
            // The screen was taken away (lock screen, UAC, display change), or capture doesn't work at all.
            let why = last_error();
            replay::log_line(&format!("recording: FFmpeg stopped ({why})"));
            if replay::note_busy(&why) {
                continue;
            }
            fails.push(Instant::now());
            fails.retain(|t| t.elapsed() < Duration::from_secs(60));
            let full = why.to_lowercase().contains("no space");
            // The lock screen can last: with something recorded, keep trying; with nothing, give up.
            if full || (parts.is_empty() && fails.len() >= 3) {
                failure = if full { "The disk is full.".into() } else { format!("The screen can't be captured. {why}") };
                break;
            }
            let wait = Instant::now();
            let pause = if fails.len() >= 3 { 5 } else { 1 };
            while wait.elapsed() < Duration::from_secs(pause) && !ctl.stop.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    }

    finish(&app, &plan, &ctl, &parts, done, bytes, &failure);
}

fn finish(app: &AppHandle, plan: &Plan, ctl: &Ctl, parts: &[PathBuf], secs: f64, bytes: u64, failure: &str) {
    let exiting = ctl.exiting.load(Ordering::SeqCst);
    if !exiting {
        ctl.stop.store(true, Ordering::SeqCst);
        set_status(app, "finishing", secs as u64, bytes, &plan.target);
        if let Some(w) = app.get_webview_window("recpill") {
            let _ = w.close();
        }
    }
    let saved = if parts.is_empty() { Err(if failure.is_empty() { "Nothing was captured.".to_string() } else { failure.to_string() }) } else { join(plan, parts) };
    BUSY.store(false, Ordering::SeqCst);
    if parts.is_empty() {
        let _ = std::fs::remove_dir_all(&plan.parts);
    }
    if exiting {
        return;
    }
    set_status(app, "off", 0, 0, "");
    if plan.cfg.rec_pause_replay {
        replay::hold(app, false);
    }
    match saved {
        Ok(path) => {
            let p = path.to_string_lossy().into_owned();
            let thumb = library::thumbnail(&p).ok().and_then(|t| t.path);
            let secs = secs as u64;
            let time = if secs >= 3600 { format!("{}:{:02}:{:02}", secs / 3600, secs / 60 % 60, secs % 60) } else { format!("{}:{:02}", secs / 60, secs % 60) };
            let sub = format!("{time} · {:.0} MB{}", size_of(&path) as f64 / 1e6, if failure.is_empty() { "" } else { " · stopped early" });
            let _ = app.emit("replay-saved", ()); // the library reloads
            crate::capture::play_sound(app);
            replay::toast_message(app, "Recording saved", &sub, Some(&p), thumb.as_deref());
            if plan.cfg.rec_open {
                // Its own thread: building the window waits for the main thread, which may be waiting for this one (quit).
                let app = app.clone();
                std::thread::spawn(move || crate::open_in_main(&app, p));
            }
        }
        Err(e) => replay::toast_message(app, "Recording failed", &e, None, None),
    }
}

/// Remuxes the parts into one MP4. If that fails they are kept, in a folder that shows up in the library.
fn join(plan: &Plan, parts: &[PathBuf]) -> Result<PathBuf, String> {
    let mut out = plan.folder.join(format!("{}.mp4", plan.name));
    let mut n = 2;
    while out.exists() {
        out = plan.folder.join(format!("{} ({n}).mp4", plan.name));
        n += 1;
    }
    // FFmpeg's "concat:" protocol joins the files byte for byte, without a temporary copy.
    let list: Vec<String> = parts.iter().map(|p| p.to_string_lossy().into_owned()).collect();
    let ok = ffmpeg::command()
        .args(["-y", "-loglevel", "error", "-i", &format!("concat:{}", list.join("|"))])
        .args(["-map", "0:v", "-map", "0:a?", "-c", "copy", "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart"])
        .args(replay::track_names(&plan.tracks))
        .arg(&out)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    if ok && size_of(&out) > 0 {
        let _ = std::fs::remove_dir_all(&plan.parts);
        return Ok(out);
    }
    let _ = std::fs::remove_file(&out);
    let keep = plan.folder.join(format!("{} (unfinished)", plan.name));
    let kept = if std::fs::rename(&plan.parts, &keep).is_ok() { keep } else { plan.parts.clone() };
    Err(format!("Couldn't write the MP4 (disk full?). The recording is in {}", kept.display()))
}

/// The small timer in the recorded screen's top left corner. Click-through and left out of the capture.
fn pill(app: &AppHandle, rect: (i32, i32, i32, i32), ctl: &Ctl) {
    let Ok(win) = WebviewWindowBuilder::new(app, "recpill", WebviewUrl::App("recpill.html".into()))
        .title("dx.cap recording")
        .inner_size(110.0, 30.0)
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(false)
        .visible(false)
        .build()
    else {
        return;
    };
    let _ = win.set_ignore_cursor_events(true);
    let _ = win.set_position(PhysicalPosition::new(rect.0 + 16, rect.1 + 16));
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        use windows_sys::Win32::UI::WindowsAndMessaging::SetWindowDisplayAffinity;
        unsafe {
            SetWindowDisplayAffinity(hwnd.0 as _, 0x11); // WDA_EXCLUDEFROMCAPTURE
        }
    }
    let _ = win.show();
    // Stopped while the window was being built.
    if ctl.stop.load(Ordering::SeqCst) {
        let _ = win.close();
    }
}
