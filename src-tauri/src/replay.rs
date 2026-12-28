//! Instant replay: a background FFmpeg recorder that keeps the last couple of
//! minutes of a game (or the desktop) in 2-second MPEG-TS chunks, and joins the
//! newest chunks into an MP4 on a hotkey, without re-encoding.
//!
//! Video comes from FFmpeg's `ddagrab` (or `gfxcapture`) and is encoded on the GPU when possible.
//! Audio is captured by a small WASAPI thread (just the game's process, or the
//! whole default output device) and piped to FFmpeg over a local TCP socket,
//! because FFmpeg itself cannot do per-process loopback capture.

use crate::{ffmpeg, library};
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

const SEG_SECS: u32 = 2;
const MAX_LENGTH: u32 = 900;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Config {
    /// Recorder should be running (also restored on the next app start).
    pub enabled: bool,
    pub length_secs: u32,
    /// Global shortcut, in Tauri syntax, e.g. "Alt+F10".
    pub hotkey: String,
    /// Only in settings saved by older versions ("720p30", "1080p60" or "native"), see `upgrade`.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub quality: String,
    /// Picture height to scale down to (0 = as the screen is).
    pub resolution: u32,
    pub fps: u32,
    /// "standard", "high" or "max".
    pub bitrate: String,
    /// Record only the focused fullscreen game and its audio.
    pub game_only: bool,
    /// With `game_only`: record the whole desktop while no game is detected.
    pub fallback_desktop: bool,
    /// With replay on, closing the window keeps recording from the tray (editor unloaded).
    pub keep_in_tray: bool,
    /// Swallow the hotkey so the game and other apps don't see it (also avoids dead-key accents).
    pub block_key: bool,
    /// Monitor to record when capturing the desktop (DXGI device name, "" = main monitor).
    pub monitor: String,
    /// Where replays are saved (the clip library folder).
    pub folder: String,
    /// Show a small toast window when a replay is saved.
    pub notify: bool,
    /// Audio tracks saved in the replay: the game alone (when a game is recorded), everything the
    /// PC plays, and the microphone. The editor picks which of them to keep or mix.
    pub audio_game: bool,
    pub audio_desktop: bool,
    pub audio_mic: bool,
    /// Microphone to record (WASAPI endpoint id, "" = the Windows default).
    pub mic_device: String,
    /// Draw the mouse cursor in the recording.
    pub capture_cursor: bool,
    /// Regular recording (`screenrec`): "screen", or "game" for the focused game's screen with a track of its sound.
    pub rec_source: String,
    /// Monitor to record (DXGI device name, "" = main monitor).
    pub rec_monitor: String,
    pub rec_resolution: u32,
    pub rec_fps: u32,
    pub rec_bitrate: String,
    pub rec_audio_desktop: bool,
    pub rec_audio_mic: bool,
    pub rec_cursor: bool,
    /// A small timer in the screen's corner (not part of the recording).
    pub rec_pill: bool,
    /// Stop the replay buffer while recording (one encoder at a time).
    pub rec_pause_replay: bool,
    /// Open the finished recording in the editor.
    pub rec_open: bool,
    /// Version of the saved settings (0 = from before this field existed), see `upgrade`.
    #[serde(default)]
    pub rev: u32,
}

/// Version 1: recording the desktop while no game is detected became the default.
/// Version 2: the quality presets became a separate resolution and frame rate.
const CONFIG_REV: u32 = 2;

/// Brings settings saved by an older version up to date; true if something changed. Each step runs once,
/// so a choice made afterwards is kept.
fn upgrade(cfg: &mut Config) -> bool {
    if cfg.rev >= CONFIG_REV {
        return false;
    }
    if cfg.rev < 1 {
        cfg.fallback_desktop = true;
    }
    (cfg.resolution, cfg.fps) = match cfg.quality.as_str() {
        "720p30" => (720, 30),
        "native" => (0, 60),
        _ => (cfg.resolution, cfg.fps),
    };
    cfg.quality.clear();
    cfg.rev = CONFIG_REV;
    true
}

impl Default for Config {
    fn default() -> Self {
        Config {
            enabled: false,
            length_secs: 120,
            hotkey: "Alt+F10".into(),
            quality: String::new(),
            resolution: 1080,
            fps: 60,
            bitrate: "high".into(),
            game_only: true,
            fallback_desktop: true,
            keep_in_tray: true,
            block_key: false,
            monitor: String::new(),
            folder: String::new(),
            notify: true,
            audio_game: true,
            audio_desktop: true,
            audio_mic: false,
            mic_device: String::new(),
            capture_cursor: true,
            rec_source: "screen".into(),
            rec_monitor: String::new(),
            rec_resolution: 1080,
            rec_fps: 60,
            rec_bitrate: "high".into(),
            rec_audio_desktop: true,
            rec_audio_mic: false,
            rec_cursor: true,
            rec_pill: true,
            rec_pause_replay: true,
            rec_open: false,
            rev: CONFIG_REV,
        }
    }
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct Status {
    /// off | waiting | recording | blocked | saving | paused (a regular recording is running)
    pub state: String,
    /// What is being recorded (game name, or "Desktop").
    pub target: String,
    /// Seconds currently in the buffer.
    pub buffered: u32,
    pub message: String,
    /// A game that closed a moment ago and can still be saved ("" = none).
    pub last_game: String,
}

struct Session {
    dir: PathBuf,
    /// Names of the audio tracks, in stream order ("Game", "Desktop", "Mic").
    tracks: Vec<&'static str>,
    /// What it records: the game's name, or "Desktop".
    name: String,
    /// A game, not the desktop.
    game: bool,
}

/// How long a game's recording can still be saved after the game closed.
const KEEP_ENDED: Duration = Duration::from_secs(60);

/// The recording of a game that has closed. Its files stay until it is saved, replaced or too old.
struct Ended {
    session: Session,
    at: Instant,
}

/// Should a save take the game that just closed (`ended`: how long ago) rather than what is recorded now
/// (`now_game`: None = nothing, else whether it is a game)? A new game always goes first.
fn save_ended(now_game: Option<bool>, ended: Option<Duration>) -> bool {
    now_game != Some(true) && ended.is_some_and(|d| d < KEEP_ENDED)
}

/// What one audio track listens to.
#[derive(Clone, Debug)]
pub(crate) enum Source {
    /// One app's sound: the detected game, or (no game found) whichever app has focus right now.
    Game(Option<u32>),
    Desktop,
    Mic(String),
}

impl Source {
    pub(crate) fn name(&self) -> &'static str {
        match self {
            Source::Game(_) => "Game",
            Source::Desktop => "Desktop",
            Source::Mic(_) => "Mic",
        }
    }
}

/// The tracks a recording gets, game first so the editor's default (first track) is the game.
fn sources_for(cfg: &Config, target: Option<&Target>) -> Vec<Source> {
    let mut v = Vec::new();
    if cfg.audio_game {
        v.push(Source::Game(target.map(|t| t.pid)));
    }
    if cfg.audio_desktop {
        v.push(Source::Desktop);
    }
    if cfg.audio_mic {
        v.push(Source::Mic(cfg.mic_device.clone()));
    }
    v
}

struct Running {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

#[derive(Default)]
pub struct Replay {
    cfg: Mutex<Config>,
    status: Mutex<Status>,
    run: Mutex<Option<Running>>,
    session: Arc<Mutex<Option<Session>>>,
    ended: Mutex<Option<Ended>>,
    saving: Mutex<()>,
    /// Set while a regular recording has the recorder stopped.
    held: AtomicBool,
}

/// Puts a closed game's recording aside, or (None) drops the one that is there when it is too old.
/// Files that are being saved right now are left alone; the next round gets them.
fn set_ended(app: &AppHandle, new: Option<Session>) {
    let r = app.state::<Replay>();
    let mut ended = r.ended.lock().unwrap();
    if new.is_none() && !ended.as_ref().is_some_and(|e| e.at.elapsed() >= KEEP_ENDED) {
        return;
    }
    let saving = r.saving.try_lock();
    if new.is_none() && saving.is_err() {
        return;
    }
    if let Some(old) = ended.take() {
        if saving.is_ok() {
            let _ = std::fs::remove_dir_all(&old.session.dir);
        } // else: removed with the whole work folder when the recorder stops
    }
    *ended = new.map(|session| Ended { session, at: Instant::now() });
}

fn work_dir() -> PathBuf {
    std::env::temp_dir().join("cliptrimmer-replay")
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("replay.json"))
}

pub fn load_config(app: &AppHandle) -> Config {
    let mut cfg: Config = config_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if upgrade(&mut cfg) {
        save_config(app, &cfg);
    }
    cfg
}

fn save_config(app: &AppHandle, cfg: &Config) {
    if let Some(p) = config_path(app) {
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = std::fs::write(p, serde_json::to_string_pretty(cfg).unwrap_or_default());
    }
}

impl Replay {
    pub fn config(&self) -> Config {
        self.cfg.lock().unwrap().clone()
    }
    pub fn status(&self) -> Status {
        self.status.lock().unwrap().clone()
    }
    pub fn is_enabled(&self) -> bool {
        self.run.lock().unwrap().is_some()
    }
}

fn set_status(app: &AppHandle, state: &str, target: &str, buffered: u32, message: &str) {
    let r = app.state::<Replay>();
    let now_game = r.session.lock().unwrap().as_ref().map(|s| s.game);
    let last_game = r.ended.lock().unwrap().as_ref().filter(|e| save_ended(now_game, Some(e.at.elapsed()))).map(|e| e.session.name.clone()).unwrap_or_default();
    let s = Status { state: state.into(), target: target.into(), buffered, message: message.into(), last_game };
    {
        let mut cur = r.status.lock().unwrap();
        if cur.state == s.state && cur.target == s.target && cur.buffered == s.buffered && cur.message == s.message && cur.last_game == s.last_game {
            return; // "waiting" is reported every 400 ms: nothing to tell the UI or the tray
        }
        *cur = s.clone();
    }
    let _ = app.emit("replay-status", s);
    crate::refresh_tray(app);
}

// ---------------------------------------------------------------- control

/// Apply a new config: persist it, re-register the hotkey and (re)start or stop the recorder.
pub fn apply(app: &AppHandle, cfg: Config) {
    let r = app.state::<Replay>();
    let old = std::mem::replace(&mut *r.cfg.lock().unwrap(), cfg.clone());
    save_config(app, &cfg);
    register_hotkey(app, &cfg.hotkey, cfg.block_key);
    let running = r.is_enabled();
    let restart_needed = old.length_secs != cfg.length_secs
        || old.resolution != cfg.resolution
        || old.fps != cfg.fps
        || old.bitrate != cfg.bitrate
        || old.game_only != cfg.game_only
        || old.fallback_desktop != cfg.fallback_desktop
        || old.monitor != cfg.monitor
        || old.audio_game != cfg.audio_game
        || old.audio_desktop != cfg.audio_desktop
        || old.audio_mic != cfg.audio_mic
        || old.mic_device != cfg.mic_device
        || old.capture_cursor != cfg.capture_cursor;
    if running && (!cfg.enabled || restart_needed) {
        stop(app);
    }
    if cfg.enabled && !r.is_enabled() {
        start(app);
    }
    if !cfg.enabled {
        set_status(app, "off", "", 0, "");
    } else if r.held.load(Ordering::SeqCst) {
        set_status(app, "paused", "", 0, "");
    }
    crate::refresh_tray(app); // "Save last ..." follows the length, also when the status itself didn't change
}

/// Listen for the save hotkey with a low-level keyboard hook rather than RegisterHotKey.
/// The hook only observes keys, so it works even when another app (NVIDIA's overlay, say)
/// already uses the same key, and any key can be bound, with or without modifiers.
pub fn capture_key(app: &AppHandle) -> bool {
    let hk = app.state::<Replay>().config().hotkey;
    hook::set(app, &hk, app.state::<Replay>().config().block_key); // makes sure the hook is running
    hook::capture()
}

pub fn cancel_capture_key() {
    hook::cancel_capture();
}

/// Extra global hotkeys (screenshots): (action id, hotkey text).
pub fn register_binds(app: &AppHandle, binds: &[(u8, &str)]) {
    hook::set_binds(app, binds);
}

pub fn register_hotkey(app: &AppHandle, hotkey: &str, block: bool) {
    hook::set(app, hotkey, block);
}

fn start(app: &AppHandle) {
    let r = app.state::<Replay>();
    let mut run = r.run.lock().unwrap();
    if run.is_some() || r.held.load(Ordering::SeqCst) {
        return;
    }
    let stop = Arc::new(AtomicBool::new(false));
    let (a, s, cfg, sess) = (app.clone(), stop.clone(), r.config(), r.session.clone());
    let thread = std::thread::spawn(move || supervise(a, cfg, s, sess));
    *run = Some(Running { stop, thread: Some(thread) });
}

pub fn stop(app: &AppHandle) {
    let r = app.state::<Replay>();
    let running = r.run.lock().unwrap().take();
    if let Some(mut run) = running {
        run.stop.store(true, Ordering::SeqCst);
        if let Some(t) = run.thread.take() {
            let _ = t.join();
        }
    }
    *r.session.lock().unwrap() = None;
    *r.ended.lock().unwrap() = None;
    set_status(app, "off", "", 0, "");
}

/// A regular recording stops the replay buffer while it runs (`on`) and starts it again afterwards,
/// without touching the saved on/off setting.
pub fn hold(app: &AppHandle, on: bool) {
    let r = app.state::<Replay>();
    if r.held.swap(on, Ordering::SeqCst) == on {
        return;
    }
    let enabled = r.config().enabled;
    if on {
        stop(app);
        if enabled {
            set_status(app, "paused", "", 0, "");
        }
    } else if enabled {
        set_status(app, "waiting", "", 0, "");
        start(app);
    }
}

/// Turn the recorder on or off from the UI or tray.
pub fn set_enabled(app: &AppHandle, on: bool) {
    let mut cfg = app.state::<Replay>().config();
    cfg.enabled = on;
    apply(app, cfg);
}

// ---------------------------------------------------------------- recording

pub(crate) struct Target {
    hwnd: isize,
    pub(crate) pid: u32,
    pub(crate) name: String,
    /// Monitor the game fills: left, top, right, bottom.
    pub(crate) monitor: (i32, i32, i32, i32),
}

/// The fullscreen or borderless game that has the focus right now.
pub(crate) fn focused_game() -> Option<Target> {
    win::foreground_game()
}

/// Video bitrate for a picture `height` pixels tall. "High" at 1080p60 is 14 Mbit/s.
pub(crate) fn video_kbps(height: u32, fps: u32, tier: &str) -> u32 {
    let base = match height {
        0..=720 => 9000.0,
        721..=1080 => 14000.0,
        1081..=1440 => 20000.0,
        _ => 32000.0,
    };
    let rate = match fps {
        0..=30 => 0.67,
        31..=60 => 1.0,
        _ => 1.5,
    };
    let tier = match tier {
        "standard" => 0.65,
        "max" => 1.5,
        _ => 1.0,
    };
    (base * rate * tier) as u32
}

/// The `-f lavfi -i` source for one monitor: Desktop Duplication (ddagrab), which has no cursor flicker and sees
/// fullscreen games, or Windows.Graphics.Capture (gfxcapture) once ddagrab was busy.
pub(crate) fn video_source(idx: u32, rect: (i32, i32, i32, i32), fps: u32, cursor: bool) -> String {
    if USE_WGC.load(Ordering::SeqCst) {
        format!("gfxcapture=hmonitor={}:capture_cursor={}:max_framerate={fps}", monitor_handle(rect), cursor as u8)
    } else {
        format!("ddagrab=output_idx={idx}:framerate={fps}:draw_mouse={}", cursor as u8)
    }
}

/// Desktop Duplication reported "busy": capture through Windows.Graphics.Capture from now on. True if that is new.
pub(crate) fn note_busy(ffmpeg_said: &str) -> bool {
    ffmpeg_said.to_lowercase().contains("busy") && !USE_WGC.swap(true, Ordering::SeqCst)
}

/// Even dimensions are required by the encoders; the height is capped if asked to.
pub(crate) fn video_filter(max_h: u32) -> String {
    let dl = "hwdownload,format=bgra,";
    if max_h > 0 {
        format!("{dl}scale=-2:'min(ih,{max_h})':flags=fast_bilinear,format=nv12")
    } else {
        format!("{dl}scale=trunc(iw/2)*2:trunc(ih/2)*2,format=nv12")
    }
}

pub(crate) fn encoder_args(kbps: u32) -> Vec<String> {
    let k = |v: &str| v.to_string();
    let mut v: Vec<String> = match ffmpeg::detect_gpu() {
        Some(g) => {
            let mut a = vec![k("-c:v"), g.encoder().into()];
            match g {
                ffmpeg::Gpu::Nvenc => a.extend(["-preset", "p4", "-rc", "cbr"].map(k)),
                ffmpeg::Gpu::Amf => a.extend(["-quality", "speed", "-rc", "cbr"].map(k)),
                ffmpeg::Gpu::Qsv => a.extend(["-preset", "veryfast"].map(k)),
            }
            a
        }
        None => ["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency"].map(k).to_vec(),
    };
    v.extend(["-b:v".into(), format!("{kbps}k"), "-maxrate".into(), format!("{kbps}k"), "-bufsize".into(), format!("{}k", kbps * 2)]);
    v
}

/// Set once Desktop Duplication (ddagrab) reports "busy" (too many apps already hold a duplication of
/// the screen): capture then goes through Windows.Graphics.Capture (FFmpeg's gfxcapture), which has no
/// such limit and, unlike GDI capture, does not make the mouse cursor flicker.
static USE_WGC: AtomicBool = AtomicBool::new(false);

/// Handle of the monitor with this desktop rectangle (for gfxcapture's `hmonitor`).
#[cfg(windows)]
fn monitor_handle(rect: (i32, i32, i32, i32)) -> i64 {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::{MonitorFromPoint, MONITOR_DEFAULTTONEAREST};
    let pt = POINT { x: (rect.0 + rect.2) / 2, y: (rect.1 + rect.3) / 2 };
    unsafe { MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST) as i64 }
}

#[cfg(not(windows))]
fn monitor_handle(_: (i32, i32, i32, i32)) -> i64 {
    0
}

fn ffmpeg_log() -> PathBuf {
    std::env::temp_dir().join("cliptrimmer-replay-ffmpeg.log")
}

/// The last line FFmpeg printed before it died (empty if none).
fn ffmpeg_error() -> String {
    let t = std::fs::read_to_string(ffmpeg_log()).unwrap_or_default();
    t.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim().chars().take(160).collect()
}

/// `resume`: where an interrupted recording in `dir` goes on (seconds already recorded, next segment number).
fn spawn_ffmpeg(cfg: &Config, target: Option<&Target>, dir: &Path, audio_ports: &[u16], resume: (f64, u32)) -> Result<Child, String> {
    let fps = cfg.fps.clamp(1, 240);
    let max_h = cfg.resolution;
    let rect = output_rect(cfg, target);
    let screen_h = (rect.3 - rect.1).max(0) as u32;
    let height = match (max_h, screen_h) {
        (0, 0) => 1080,
        (0, h) => h,
        (h, 0) => h,
        (h, s) => h.min(s),
    };
    let kbps = video_kbps(height, fps, &cfg.bitrate);
    let mut c = ffmpeg::command();
    let src = video_source(output_index(cfg, target), rect, fps, cfg.capture_cursor);
    // -xerror: when Windows takes the screen away (lock screen, UAC prompt, display change), ddagrab fails for good.
    // Without it FFmpeg drops the picture and goes on with the sound alone; it has to exit, so it is started again.
    c.args(["-xerror", "-loglevel", "error", "-f", "lavfi", "-i", &src]);
    for port in audio_ports {
        c.args(["-f", "f32le", "-ar", "48000", "-ac", "2", "-i", &format!("tcp://127.0.0.1:{port}")]);
    }
    let vf = video_filter(max_h);
    c.args(["-map", "0:v", "-vf", &vf]);
    for i in 0..audio_ports.len() {
        c.args(["-map", &format!("{}:a", i + 1)]);
    }
    if !audio_ports.is_empty() {
        c.args(["-af", "aresample=async=1"]);
    }
    c.args(encoder_args(kbps));
    // Counted from the last keyframe: after a pause in the picture, "n_forced * 2 s" would make every frame a keyframe (and a segment) to catch up.
    let every = format!("expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+{}))", SEG_SECS as f64 - 0.001);
    c.args(["-g", &(fps * SEG_SECS).to_string(), "-force_key_frames", &every]);
    if !audio_ports.is_empty() {
        c.args(["-c:a", "aac", "-b:a", "160k"]);
    }
    c.args(["-f", "segment", "-segment_time", &SEG_SECS.to_string(), "-segment_format", "mpegts", "-reset_timestamps", "0"]);
    // Without this the segment being written stays at 0 bytes until it closes, so a save would miss the last <=2 s.
    c.args(["-segment_format_options", "flush_packets=1"]);
    c.args(["-initial_offset", &format!("{:.3}", resume.0), "-segment_start_number", &resume.1.to_string()]);
    c.arg(dir.join("seg_%09d.ts")); // wide enough that names keep sorting by age, however long it records
    // FFmpeg's complaints go to a small file so a failed start can say why (see ffmpeg_error).
    let err = std::fs::File::create(ffmpeg_log()).map(Stdio::from).unwrap_or_else(|_| Stdio::null());
    c.stdout(Stdio::null()).stderr(err);
    c.spawn().map_err(|e| format!("Could not start FFmpeg: {e}"))
}

/// Start and duration of a (possibly still growing) segment, from FFmpeg's banner.
pub(crate) fn seg_times(p: &Path) -> Option<(f64, f64)> {
    let out = ffmpeg::command().arg("-i").arg(p).stdout(Stdio::null()).stderr(Stdio::piped()).output().ok()?;
    parse_times(&String::from_utf8_lossy(&out.stderr))
}

fn parse_times(banner: &str) -> Option<(f64, f64)> {
    let line = banner.split("Duration:").nth(1)?.lines().next()?;
    let mut it = line.split(',').next()?.trim().split(':');
    let (h, m, sec): (f64, f64, f64) = (it.next()?.parse().ok()?, it.next()?.parse().ok()?, it.next()?.parse().ok()?);
    let start = line.split("start:").nth(1).and_then(|t| t.split(',').next()?.trim().parse().ok()).unwrap_or(0.0);
    Some((start, h * 3600.0 + m * 60.0 + sec))
}

fn seg_number(p: &Path) -> Option<u32> {
    p.file_stem()?.to_str()?.strip_prefix("seg_")?.parse().ok()
}

/// Where a recording that was interrupted goes on in the same folder: seconds recorded so far, next segment number.
fn resume_point(dir: &Path) -> Option<(f64, u32)> {
    const TS_START: f64 = 1.4; // FFmpeg's MPEG-TS files begin at 1.4 s
    let last = segments(dir).pop()?;
    let (start, secs) = seg_times(&last)?;
    Some(((start + secs - TS_START).max(0.0), seg_number(&last)? + 1))
}

fn segments(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.extension().map(|e| e == "ts").unwrap_or(false)).collect())
        .unwrap_or_default();
    v.sort();
    v
}

/// How long an interrupted recording waits to be continued (a UAC prompt, a short look at the lock screen).
const RESUME_WITHIN: Duration = Duration::from_secs(60);
/// No new segment for this long: the picture has stopped, whatever FFmpeg is doing.
const STALLED: Duration = Duration::from_secs(SEG_SECS as u64 * 4);

/// The recorder's rounds are this far apart only when the PC was asleep.
const SLEPT: Duration = Duration::from_secs(20);

/// A recording whose capture broke off. Its session stays in place, so it can still be saved, and the next start continues it.
struct Broken {
    hwnd: Option<isize>,
    screen: (i32, i32, i32, i32),
    at: Instant,
}

fn supervise(app: AppHandle, cfg: Config, stop: Arc<AtomicBool>, session: Arc<Mutex<Option<Session>>>) {
    let root = work_dir();
    let _ = std::fs::remove_dir_all(&root);
    let keep = (cfg.length_secs.min(MAX_LENGTH) / SEG_SECS + 4) as usize;
    let mut sleep_until_ok = Instant::now();
    let mut fails: Vec<Instant> = Vec::new();
    let mut n = 0u32;
    let mut last_target: Option<Target> = None;
    let mut broken: Option<Broken> = None;
    let drop_session = |keep_game: bool| {
        let old = session.lock().unwrap().take();
        match old {
            Some(s) if s.game && keep_game && !segments(&s.dir).is_empty() => set_ended(&app, Some(s)),
            Some(s) => {
                let _ = std::fs::remove_dir_all(&s.dir);
            }
            None => {}
        }
    };

    while !stop.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(400));
        // `stop` waits for this thread; pushing a status to the tray from here at that moment would wait for
        // the main thread, which may be the one waiting (tray menu, quit): check again before going on.
        if stop.load(Ordering::SeqCst) {
            break;
        }
        set_ended(&app, None);
        if broken.as_ref().is_some_and(|b| b.at.elapsed() >= RESUME_WITHIN) {
            broken = None;
            drop_session(false);
        }
        if Instant::now() < sleep_until_ok {
            continue;
        }
        // Pick what to record.
        let target: Option<Target>;
        if cfg.game_only {
            let alive = last_target.as_ref().map(|t| win::alive(t.hwnd)).unwrap_or(false);
            let found = if alive { None } else { win::foreground_game() };
            match (alive, found) {
                (true, _) => target = last_target.take(),
                (false, Some(t)) => target = Some(t),
                (false, None) => {
                    if cfg.fallback_desktop {
                        target = None;
                    } else {
                        set_status(&app, "waiting", "", 0, "Waiting for a fullscreen game");
                        continue;
                    }
                }
            }
        } else {
            target = None;
        }

        // Continue a recording that broke off if it is still about the same window and screen; otherwise start a new one.
        let hwnd = target.as_ref().map(|t| t.hwnd);
        let screen = output_rect(&cfg, target.as_ref());
        let again = broken.as_ref().filter(|b| b.hwnd == hwnd && b.screen == screen).and_then(|_| {
            let dir = session.lock().unwrap().as_ref()?.dir.clone();
            let at = resume_point(&dir)?;
            Some((dir, at))
        });
        if again.is_none() && broken.take().is_some() {
            drop_session(true);
        }
        let (dir, resume) = again.unwrap_or_else(|| {
            n += 1;
            (root.join(format!("s{n}")), (0.0, 0))
        });
        let _ = std::fs::create_dir_all(&dir);
        let name = target.as_ref().map(|t| t.name.clone()).unwrap_or_else(|| "Desktop".into());
        let sources = sources_for(&cfg, target.as_ref());
        let tracks: Vec<&'static str> = sources.iter().map(|s| s.name()).collect();
        // A game track that cannot be tapped falls back to the whole desktop only when there is no desktop track.
        let audio = match Audio::start(sources, !cfg.audio_desktop) {
            Ok(a) => a,
            Err(e) => {
                set_status(&app, "blocked", &name, 0, &format!("Audio socket failed: {e}"));
                sleep_until_ok = Instant::now() + Duration::from_secs(5);
                continue;
            }
        };
        let used_wgc = USE_WGC.load(Ordering::SeqCst);
        let mut child = match spawn_ffmpeg(&cfg, target.as_ref(), &dir, &audio.ports, resume) {
            Ok(c) => c,
            Err(e) => {
                audio.stop();
                set_status(&app, "blocked", &name, 0, &e);
                sleep_until_ok = Instant::now() + Duration::from_secs(10);
                continue;
            }
        };
        *session.lock().unwrap() = Some(Session { dir: dir.clone(), tracks, name: name.clone(), game: target.is_some() });
        let started = Instant::now();
        let mut ticks = 0u32;
        let mut ended_by_exit = false;
        let mut stalled = false;
        let mut slept = false;
        let mut newest: (Option<PathBuf>, Instant) = (None, started);
        let mut round = SystemTime::now(); // the wall clock: it goes on during sleep on every system
        loop {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            // Back from sleep mode: the files now hold a jump over all that time, so start with an empty buffer.
            let before = std::mem::replace(&mut round, SystemTime::now());
            if round.duration_since(before).is_ok_and(|d| d >= SLEPT) {
                slept = true;
                break;
            }
            if let Ok(Some(_)) = child.try_wait() {
                ended_by_exit = true;
                break;
            }
            // The game closed, or another fullscreen game came to the front.
            if let Some(t) = &target {
                if !win::alive(t.hwnd) {
                    break;
                }
                if ticks % 5 == 0 {
                    if let Some(other) = win::foreground_game() {
                        if other.hwnd != t.hwnd {
                            break;
                        }
                    }
                }
            } else if cfg.game_only && ticks % 5 == 0 && win::foreground_game().is_some() {
                break; // desktop fallback: a game started, switch to it
            }
            let segs = segments(&dir);
            for old in segs.iter().take(segs.len().saturating_sub(keep)) {
                let _ = std::fs::remove_file(old);
            }
            if segs.last() != newest.0.as_ref() {
                newest = (segs.last().cloned(), Instant::now());
            } else if newest.1.elapsed() >= STALLED {
                stalled = true;
                break;
            }
            set_ended(&app, None);
            if ticks % 5 == 0 {
                let buffered = (segs.len().saturating_sub(1) as u32 * SEG_SECS).min(cfg.length_secs);
                set_status(&app, "recording", &name, buffered, "");
            }
            ticks += 1;
            std::thread::sleep(Duration::from_millis(400));
        }
        audio.signal_stop();
        let _ = child.kill();
        let _ = child.wait();
        audio.stop();
        let last = segments(&dir).pop();
        if slept {
            log("replay: the PC was asleep, starting a new recording");
            broken = None;
            drop_session(false);
        } else if (ended_by_exit || stalled) && last.is_some() && !stop.load(Ordering::SeqCst) {
            // The capture broke off: go on in the same folder. A start that recorded nothing doesn't extend the wait.
            let recorded = last.and_then(|p| seg_number(&p)).is_some_and(|k| k >= resume.1);
            let at = broken.take().filter(|_| !recorded).map(|b| b.at).unwrap_or_else(Instant::now);
            broken = Some(Broken { hwnd, screen, at });
            if recorded {
                let why = if stalled { "no new picture".into() } else { ffmpeg_error() };
                log(&format!("replay: the capture of {name} stopped after {} s ({why}), starting it again", started.elapsed().as_secs()));
            }
        } else {
            // A game that closed can still be saved for a moment: people press the key after the last round, too.
            broken = None;
            drop_session(!stop.load(Ordering::SeqCst));
        }
        last_target = None;

        if ended_by_exit && started.elapsed() < Duration::from_secs(8) {
            // FFmpeg died right away: capture is probably blocked (anti-cheat, protected window).
            let why = ffmpeg_error();
            if used_wgc {
                // Windows.Graphics.Capture did not work either (e.g. an FFmpeg without gfxcapture): go back.
                log(&format!("replay: Windows.Graphics.Capture failed: {why}"));
                USE_WGC.store(false, Ordering::SeqCst);
            } else if why.to_lowercase().contains("busy") {
                log("replay: Desktop Duplication is busy, switching to Windows.Graphics.Capture");
                USE_WGC.store(true, Ordering::SeqCst);
                fails.clear(); // a different capture method gets its own chances
            }
            fails.push(Instant::now());
            fails.retain(|t| t.elapsed() < Duration::from_secs(60));
            if fails.len() >= 3 {
                let why = ffmpeg_error();
                log(&format!("replay capture failed: {why}"));
                let msg = if why.is_empty() { String::new() } else { format!(" FFmpeg said: {why}") };
                set_status(&app, "blocked", &name, 0, &format!("Capture failed. The game may block screen capture (anti-cheat), or use exclusive fullscreen. Try borderless windowed.{msg}"));
                sleep_until_ok = Instant::now() + Duration::from_secs(if target.is_some() { 15 } else { 5 }); // the desktop is back as soon as the PC is unlocked
                fails.clear();
            } else {
                sleep_until_ok = Instant::now() + Duration::from_secs(2);
            }
        }
    }
    let _ = std::fs::remove_dir_all(&root);
}

/// The audio threads of one FFmpeg run: one TCP port per track, in stream order.
pub(crate) struct Audio {
    pub(crate) ports: Vec<u16>,
    stop: Arc<AtomicBool>,
    threads: Vec<std::thread::JoinHandle<()>>,
}

impl Audio {
    pub(crate) fn start(sources: Vec<Source>, fallback: bool) -> std::io::Result<Audio> {
        let listeners = sources.iter().map(|_| TcpListener::bind("127.0.0.1:0")).collect::<std::io::Result<Vec<_>>>()?;
        let ports = listeners.iter().map(|l| l.local_addr().map(|a| a.port()).unwrap_or(0)).collect();
        let stop = Arc::new(AtomicBool::new(false));
        // FFmpeg opens its inputs one after another. Every track starts counting its time only once all of
        // them are connected, so they begin together with the video and not up to a few hundred ms apart.
        let ready = Arc::new(AtomicUsize::new(0));
        let total = sources.len();
        let threads = listeners
            .into_iter()
            .zip(sources)
            .map(|(l, src)| {
                let (s, ready) = (stop.clone(), ready.clone());
                std::thread::spawn(move || audio_source_thread(l, src, s, fallback, ready, total))
            })
            .collect();
        Ok(Audio { ports, stop, threads })
    }

    pub(crate) fn signal_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
    }

    pub(crate) fn stop(self) {
        self.signal_stop();
        for t in self.threads {
            let _ = t.join();
        }
    }
}

/// Capture one process's audio (`Some(pid)`) or the default output device (`None`), as for region recording.
pub(crate) fn audio_thread(listener: TcpListener, pid: Option<u32>, stop: Arc<AtomicBool>) {
    let src = pid.map(|p| Source::Game(Some(p))).unwrap_or(Source::Desktop);
    audio_source_thread(listener, src, stop, true, Arc::new(AtomicUsize::new(0)), 1)
}

/// Capture one audio source and stream raw 48 kHz stereo f32 to FFmpeg. Silence is padded in
/// so the stream tracks real time. With `fallback`, a game that cannot be tapped records the
/// whole desktop instead of silence.
fn audio_source_thread(listener: TcpListener, src: Source, stop: Arc<AtomicBool>, fallback: bool, ready: Arc<AtomicUsize>, total: usize) {
    let _ = listener.set_nonblocking(true);
    let mut stream: Option<TcpStream> = None;
    for _ in 0..200 {
        if stop.load(Ordering::SeqCst) {
            return;
        }
        match listener.accept() {
            Ok((s, _)) => {
                let _ = s.set_nonblocking(false);
                let _ = s.set_nodelay(true);
                stream = Some(s);
                break;
            }
            Err(_) => std::thread::sleep(Duration::from_millis(25)),
        }
    }
    let Some(mut out) = stream else { return };
    ready.fetch_add(1, Ordering::SeqCst);
    let wait = Instant::now();
    while ready.load(Ordering::SeqCst) < total && wait.elapsed() < Duration::from_secs(5) && !stop.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(2));
    }
    let t0 = Instant::now();

    #[cfg(windows)]
    {
        match capture_wasapi(&mut out, &src, &stop, t0) {
            Ok(()) => return,
            Err(e) => log(&format!("replay audio: capture for {src:?} failed: {e}")),
        }
        // The game's own audio could not be tapped (protected or odd audio setup): record what the
        // PC plays instead of silence, so the clip is never mute.
        if matches!(src, Source::Game(_)) && fallback && !stop.load(Ordering::SeqCst) {
            match capture_wasapi(&mut out, &Source::Desktop, &stop, t0) {
                Ok(()) => return,
                Err(e) => log(&format!("replay audio: system capture failed too: {e}")),
            }
        }
    }
    let _ = (&src, fallback);
    // No audio source: send silence so the video still records.
    let start = t0;
    let mut written = 0u64;
    while !stop.load(Ordering::SeqCst) {
        let want = (start.elapsed().as_secs_f64() * 48000.0) as u64;
        if want > written + 480 {
            let n = (want - written).min(48000) as usize;
            if out.write_all(&vec![0u8; n * 8]).is_err() {
                return;
            }
            written = want;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(windows)]
struct Cap {
    client: wasapi::AudioClient,
    event: wasapi::Handle,
    capture: wasapi::AudioCaptureClient,
}

/// Open and start one capture stream: a process, the default output, or a microphone.
#[cfg(windows)]
fn open_capture(src: &Source) -> Result<Cap, String> {
    use wasapi::{AudioClient, DeviceEnumerator, Direction, SampleType, StreamMode, WaveFormat};
    let fmt = WaveFormat::new(32, 32, SampleType::Float, 48000, 2, None);
    let mut client = match src {
        Source::Game(Some(p)) => AudioClient::new_application_loopback_client(*p, true).map_err(|e| e.to_string())?,
        Source::Game(None) => return Err("the focused window is not resolved yet".into()),
        Source::Desktop => {
            let dev = DeviceEnumerator::new()
                .and_then(|e| e.get_default_device(Direction::Render))
                .map_err(|e| e.to_string())?;
            dev.get_iaudioclient().map_err(|e| e.to_string())?
        }
        Source::Mic(id) => {
            let en = DeviceEnumerator::new().map_err(|e| e.to_string())?;
            // A microphone that was unplugged falls back to the Windows default one. (Windows still hands out
            // the unplugged device; it only fails when it is opened.)
            let chosen = if id.is_empty() { None } else { en.get_device(id).ok().and_then(|d| d.get_iaudioclient().ok()) };
            match chosen {
                Some(c) => c,
                None => en.get_default_device(Direction::Capture).and_then(|d| d.get_iaudioclient()).map_err(|e| e.to_string())?,
            }
        }
    };
    let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 0 };
    client.initialize_client(&fmt, Direction::Capture, mode, None).map_err(|e| e.to_string())?;
    let event = client.set_get_eventhandle().map_err(|e| e.to_string())?;
    let capture = client.get_audiocaptureclient().map_err(|e| e.to_string())?;
    client.start_stream().map_err(|e| e.to_string())?;
    Ok(Cap { client, event, capture })
}

/// Id of the device `open_capture` would use for this source right now (None = there is none, or it is an app).
#[cfg(windows)]
fn device_now(src: &Source) -> Option<String> {
    use wasapi::{DeviceEnumerator, DeviceState, Direction};
    let en = DeviceEnumerator::new().ok()?;
    match src {
        Source::Game(_) => None,
        Source::Desktop => en.get_default_device(Direction::Render).ok()?.get_id().ok(),
        Source::Mic(id) => {
            let plugged = !id.is_empty() && en.get_device(id).and_then(|d| d.get_state()).map(|s| matches!(s, DeviceState::Active)).unwrap_or(false);
            if plugged { Some(id.clone()) } else { en.get_default_device(Direction::Capture).ok()?.get_id().ok() }
        }
    }
}

#[cfg(windows)]
fn capture_wasapi(out: &mut TcpStream, src: &Source, stop: &AtomicBool, t0: Instant) -> Result<(), String> {
    use std::collections::VecDeque;
    use wasapi::initialize_mta;
    let _ = initialize_mta();
    let follow = matches!(src, Source::Game(None));
    // For a focus-following track: the process being tapped now (None = nothing to tap, silence).
    let mut cur_pid: Option<u32> = None;
    // Speakers and microphones can be switched or unplugged while recording: the track then moves to the
    // device Windows uses now (silence until there is one).
    let device = matches!(src, Source::Desktop | Source::Mic(_));
    let mut cur_dev = if device { device_now(src) } else { None };
    let mut told = false; // a device that keeps failing is logged once
    let mut cap: Option<Cap> = match open_capture(src) {
        _ if follow => None,
        Ok(c) => Some(c),
        Err(e) if device => {
            log(&format!("replay audio: cannot open {src:?} yet: {e}"));
            told = true;
            None
        }
        Err(e) => return Err(e),
    };
    let mut last_check = Instant::now();

    // Time zero is when the tracks were released together, so a slow device start (the game's process
    // loopback can take a moment) is filled with silence below instead of shifting the sound.
    let start = t0;
    let mut written = 0u64; // frames
    let mut real = 0u64; // frames that came from the device (the rest is padding silence)
    let mut queue: VecDeque<u8> = VecDeque::new();
    while !stop.load(Ordering::SeqCst) {
        if follow && last_check.elapsed() >= Duration::from_millis(250) {
            last_check = Instant::now();
            let now = win::foreground_pid();
            if now != cur_pid {
                if let Some(c) = cap.take() {
                    let _ = c.client.stop_stream();
                }
                cur_pid = now;
                if let Some(p) = now {
                    match open_capture(&Source::Game(Some(p))) {
                        Ok(c) => cap = Some(c),
                        Err(e) => log(&format!("replay audio: cannot tap focused window (pid {p}): {e}")),
                    }
                }
            }
        }
        if device && last_check.elapsed() >= Duration::from_secs(1) {
            last_check = Instant::now();
            let now = device_now(src);
            if cap.is_none() || now != cur_dev {
                if let Some(c) = cap.take() {
                    let _ = c.client.stop_stream();
                }
                cur_dev = now;
                match open_capture(src) {
                    Ok(c) => {
                        log(&format!("replay audio: {src:?} continues on another device"));
                        cap = Some(c);
                        told = false;
                    }
                    Err(e) => {
                        if !told {
                            log(&format!("replay audio: {src:?} has no usable device: {e}"));
                        }
                        told = true;
                    }
                }
            }
        }
        let mut lost = false;
        match &cap {
            Some(c) => {
                let _ = c.event.wait_for_event(50);
                // Everything that is waiting, not just one packet: after a hiccup several have piled up.
                loop {
                    match c.capture.get_next_packet_size() {
                        Ok(Some(n)) if n > 0 => {
                            if c.capture.read_from_device_to_deque(&mut queue).is_err() {
                                break;
                            }
                        }
                        Ok(_) => break,
                        Err(_) => {
                            lost = true;
                            break;
                        }
                    }
                }
            }
            None => std::thread::sleep(Duration::from_millis(20)),
        }
        if lost && (device || follow) {
            cap = None; // unplugged, or its format was changed: opened again at the next check
            cur_pid = None;
        }
        if !queue.is_empty() {
            let bytes: Vec<u8> = queue.drain(..).collect();
            let bytes = keep_pace(bytes, written, start.elapsed().as_secs_f64());
            written += (bytes.len() / 8) as u64;
            real += (bytes.len() / 8) as u64;
            if !bytes.is_empty() {
                out.write_all(&bytes).map_err(|e| e.to_string())?;
            }
        }
        // Silent sources deliver no packets: pad with zeros to keep pace with the video.
        let want = (start.elapsed().as_secs_f64() * 48000.0) as u64;
        // Only a real silence (no packets for 150 ms) is filled in; a packet that is merely late is not.
        if want > written + 7200 {
            let n = (want - written - 1920).min(48000) as usize; // at most 1 s at a time: after sleep mode hours can be missing
            out.write_all(&vec![0u8; n * 8]).map_err(|e| e.to_string())?;
            written += n as u64;
        }
    }
    if let Some(c) = cap {
        let _ = c.client.stop_stream();
    }
    log(&format!("replay audio: {src:?} delivered {:.1}s of sound in {:.1}s", real as f64 / 48000.0, start.elapsed().as_secs_f64()));
    Ok(())
}

/// A sound card's clock never matches the PC clock the video is stamped with, and packets arrive in bursts.
/// FFmpeg counts samples, so the audio has to be kept near real time here: when it is more than 20 ms off, a
/// frame is dropped or repeated every 50 frames (a 2% stretch, inaudible) until it is back; only a big surplus
/// (over 300 ms) is cut at once. `bytes` is stereo f32, `written` the frames already sent, `elapsed` seconds since time zero.
fn keep_pace(bytes: Vec<u8>, written: u64, elapsed: f64) -> Vec<u8> {
    const FRAME: usize = 8;
    let frames = bytes.len() / FRAME;
    let skew = written as i64 + frames as i64 - (elapsed * 48000.0) as i64; // > 0: the audio is ahead
    if frames < 100 || skew.abs() <= 960 {
        return bytes;
    }
    if skew > 14400 {
        let cut = ((skew - 960) as usize).min(frames);
        return bytes[cut * FRAME..].to_vec();
    }
    let adj = (frames / 50).min((skew.abs() - 960) as usize).max(1);
    let step = (frames / adj).max(2);
    let mut v = Vec::with_capacity(bytes.len() + adj * FRAME);
    for (i, f) in bytes.chunks_exact(FRAME).enumerate() {
        let nth = i % step == step - 1 && i / step < adj;
        if skew > 0 && nth {
            continue; // drop this frame
        }
        v.extend_from_slice(f);
        if skew < 0 && nth {
            v.extend_from_slice(f); // repeat it
        }
    }
    v
}

#[derive(Clone, Serialize)]
pub struct MicInfo {
    pub id: String,
    pub name: String,
}

/// Active recording devices (microphones), for the settings list.
#[cfg(windows)]
pub fn mics() -> Vec<MicInfo> {
    use wasapi::{initialize_mta, DeviceEnumerator, Direction};
    let _ = initialize_mta();
    let Ok(en) = DeviceEnumerator::new() else { return vec![] };
    let Ok(coll) = en.get_device_collection(Direction::Capture) else { return vec![] };
    let mut v = Vec::new();
    for d in &coll {
        if let Ok(d) = d {
            if let (Ok(id), Ok(name)) = (d.get_id(), d.get_friendlyname()) {
                v.push(MicInfo { id, name });
            }
        }
    }
    v
}

#[cfg(not(windows))]
pub fn mics() -> Vec<MicInfo> {
    vec![]
}

// ---------------------------------------------------------------- monitors

#[derive(Clone, Serialize)]
pub struct MonitorInfo {
    /// DXGI device name, e.g. `\\.\DISPLAY1`.
    pub id: String,
    pub label: String,
    pub primary: bool,
    /// Index among the adapter's outputs, as ddagrab's `output_idx` wants it.
    pub idx: u32,
    pub rect: (i32, i32, i32, i32),
}

#[cfg(windows)]
pub fn monitors() -> Vec<MonitorInfo> {
    use windows::Win32::Graphics::Dxgi::{CreateDXGIFactory1, IDXGIFactory1};
    let mut out = Vec::new();
    unsafe {
        let Ok(factory) = CreateDXGIFactory1::<IDXGIFactory1>() else { return out };
        let Ok(adapter) = factory.EnumAdapters1(0) else { return out };
        let mut i = 0u32;
        while let Ok(o) = adapter.EnumOutputs(i) {
            if let Ok(d) = o.GetDesc() {
                let r = d.DesktopCoordinates;
                let id = String::from_utf16_lossy(&d.DeviceName).trim_end_matches('\0').to_string();
                let primary = r.left == 0 && r.top == 0;
                out.push(MonitorInfo { id, label: String::new(), primary, idx: i, rect: (r.left, r.top, r.right, r.bottom) });
            }
            i += 1;
        }
    }
    for (k, m) in out.iter_mut().enumerate() {
        let (w, h) = (m.rect.2 - m.rect.0, m.rect.3 - m.rect.1);
        m.label = format!("Display {}{} · {}×{}", k + 1, if m.primary { " (main)" } else { "" }, w, h);
    }
    out
}

#[cfg(not(windows))]
pub fn monitors() -> Vec<MonitorInfo> {
    Vec::new()
}

/// ddagrab output for this recording: the game's monitor, else the chosen one, else the main monitor.
fn output_index(cfg: &Config, target: Option<&Target>) -> u32 {
    let list = monitors();
    if let Some(t) = target {
        if let Some(m) = list.iter().find(|m| m.rect == t.monitor) {
            return m.idx;
        }
    }
    if !cfg.monitor.is_empty() {
        if let Some(m) = list.iter().find(|m| m.id == cfg.monitor) {
            return m.idx;
        }
    }
    list.iter().find(|m| m.primary).map(|m| m.idx).unwrap_or(0)
}

/// Desktop rectangle of the monitor being recorded (same choice as `output_index`).
fn output_rect(cfg: &Config, target: Option<&Target>) -> (i32, i32, i32, i32) {
    if let Some(t) = target {
        return t.monitor;
    }
    let list = monitors();
    if !cfg.monitor.is_empty() {
        if let Some(m) = list.iter().find(|m| m.id == cfg.monitor) {
            return m.rect;
        }
    }
    list.iter().find(|m| m.primary).map(|m| m.rect).unwrap_or((0, 0, 0, 0))
}

// ---------------------------------------------------------------- saving

#[derive(Clone, Serialize)]
pub struct Saved {
    /// What was recorded: the game, or "Desktop".
    pub target: String,
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
}

/// `-metadata:s:a:N handler_name=Game` per track, so the editor can label them.
pub(crate) fn track_names(tracks: &[&str]) -> Vec<String> {
    tracks.iter().enumerate().flat_map(|(i, n)| [format!("-metadata:s:a:{i}"), format!("handler_name={n}")]).collect()
}

pub(crate) fn sanitize(s: &str) -> String {
    let t: String = s.chars().map(|c| if r#"<>:"/\|?*"#.contains(c) || c.is_control() { ' ' } else { c }).collect();
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Join the newest `secs` of the buffer into an MP4 in the clip folder.
pub fn save(app: &AppHandle, secs: Option<u32>) -> Result<Saved, String> {
    let r = app.state::<Replay>();
    let cfg = r.config();
    let _guard = r.saving.lock().map_err(|_| "busy".to_string())?;
    let of = |s: &Session| (s.dir.clone(), s.tracks.clone(), s.name.clone());
    let now = r.session.lock().unwrap().as_ref().map(|s| (of(s), s.game));
    let closed = r.ended.lock().unwrap().as_ref().filter(|e| save_ended(now.as_ref().map(|n| n.1), Some(e.at.elapsed()))).map(|e| of(&e.session));
    let from_closed = closed.is_some();
    let (dir, tracks, target) = closed.or(now.map(|n| n.0)).ok_or(if r.held.load(Ordering::SeqCst) { "Instant replay is paused while you record." } else { "Replay isn't recording right now." })?;
    let prev = r.status();
    set_status(app, "saving", &target, prev.buffered, "");

    let result = (|| {
        let want = secs.unwrap_or(cfg.length_secs).clamp(SEG_SECS, MAX_LENGTH);
        let pressed = chrono::Local::now();
        // The newest segment is still being written, but it is the most recent footage, so it is
        // included (MPEG-TS can be read while it grows). One extra segment keeps the length at or above `want`.
        let segs = segments(&dir);
        let take = (want / SEG_SECS) as usize + 1;
        let from = segs.len().saturating_sub(take);
        let mut segs = &segs[from..];
        if segs.is_empty() {
            return Err("The buffer is still empty. Try again in a few seconds.".to_string());
        }
        // Cuts can only be made at segment boundaries without re-encoding, and the newest segment is only partly
        // written. Everything before it is SEG_SECS long, so the total is known: when dropping the oldest segment
        // lands closer to the wanted length, do that. The end (the moment of the key press) is never trimmed.
        let newest_len = seg_times(segs.last().unwrap()).map(|t| t.1).unwrap_or(SEG_SECS as f64).min(SEG_SECS as f64 + 0.5);
        let total = SEG_SECS as f64 * (segs.len() - 1) as f64 + newest_len;
        if segs.len() > 1 && total - want as f64 > SEG_SECS as f64 / 2.0 {
            segs = &segs[1..];
        }
        let folder = if cfg.folder.is_empty() { default_folder() } else { PathBuf::from(&cfg.folder) };
        std::fs::create_dir_all(&folder).map_err(|e| format!("Can't write to {}: {e}", folder.display()))?;
        let stamp = chrono::Local::now().format("%Y-%m-%d %H-%M-%S");
        // Window titles can be very long; a file name can't.
        let who = if target.is_empty() { "Desktop".to_string() } else { sanitize(&target).chars().take(80).collect::<String>().trim().to_string() };
        // Two saves within a second must not overwrite each other.
        let mut out = folder.join(format!("Replay {who} {stamp}.mp4"));
        let mut n = 2;
        while out.exists() {
            out = folder.join(format!("Replay {who} {stamp} ({n}).mp4"));
            n += 1;
        }

        let newest = segs.last().and_then(|p| std::fs::metadata(p).ok());
        let newest_age = newest.as_ref().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).map(|d| d.as_millis()).unwrap_or(0);
        log(&format!(
            "save pressed {} · {} segments joined · newest segment {} KB, last written {} ms ago · target {}",
            pressed.format("%H:%M:%S%.3f"), segs.len(), newest.map(|m| m.len() / 1024).unwrap_or(0), newest_age, target
        ));
        // Join the segments byte for byte into one transport stream. Their timestamps already continue from one
        // segment to the next, and FFmpeg's concat demuxer used to open a small gap (~40 ms) at every join, which
        // players handle differently: sound running ahead of the picture, or tiny dropouts.
        let joined = dir.with_file_name(format!("join-{}.ts", dir.file_name().and_then(|n| n.to_str()).unwrap_or("x")));
        let written = (|| -> Result<(), String> {
            let mut w = std::io::BufWriter::new(std::fs::File::create(&joined).map_err(|e| e.to_string())?);
            for p in segs {
                let mut f = std::fs::File::open(p).map_err(|e| e.to_string())?;
                std::io::copy(&mut f, &mut w).map_err(|e| e.to_string())?;
            }
            w.flush().map_err(|e| e.to_string())
        })();
        if let Err(e) = written {
            let _ = std::fs::remove_file(&joined); // can be hundreds of MB
            return Err(format!("Saving failed: {e}"));
        }
        let res = ffmpeg::command()
            .args(["-y", "-loglevel", "error", "-i"])
            .arg(&joined)
            // `-map 0:v -map 0:a`: keep every audio track (FFmpeg would otherwise pick just one).
            .args(["-map", "0:v", "-map", "0:a?", "-c", "copy", "-bsf:a", "aac_adtstoasc", "-movflags", "+faststart"])
            .args(track_names(&tracks))
            .arg(&out)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("Could not run FFmpeg: {e}"))?;
        let _ = std::fs::remove_file(&joined);
        if !res.status.success() {
            let _ = std::fs::remove_file(&out);
            let msg = String::from_utf8_lossy(&res.stderr);
            return Err(format!("Saving failed: {}", msg.lines().last().unwrap_or("unknown error")));
        }
        let size = std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
        Ok(Saved { target: if target.is_empty() { "Desktop".into() } else { target.clone() }, name: out.file_stem().unwrap_or_default().to_string_lossy().into_owned(), path: out.to_string_lossy().into_owned(), size_bytes: size })
    })();

    // A closed game is saved once; the next press saves what is recorded now.
    if from_closed && result.is_ok() {
        let mut ended = r.ended.lock().unwrap();
        if ended.as_ref().is_some_and(|e| e.session.dir == dir) {
            *ended = None;
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    // Back to recording.
    // Only if nothing changed meanwhile: the recorder may have been switched off or lost its game during the save.
    let now = r.status();
    if now.state == "saving" {
        let state = if prev.state == "saving" { "recording" } else { &prev.state };
        set_status(app, state, &prev.target, now.buffered.max(prev.buffered), &prev.message);
    }
    match &result {
        Ok(saved) => {
            let _ = app.emit("replay-saved", saved.clone());
            crate::capture::play_sound(app);
            if cfg.notify {
                toast(app, Some(saved), None);
            }
        }
        Err(e) => {
            let _ = app.emit("replay-error", e.clone());
            if cfg.notify {
                toast(app, None, Some(e));
            }
        }
    }
    result
}

/// The clip library folder (the replay setting, else Videos\Clip Trimmer).
pub fn clip_folder(app: &AppHandle) -> PathBuf {
    let cfg = app.state::<Replay>().config();
    if cfg.folder.is_empty() { default_folder() } else { PathBuf::from(cfg.folder) }
}

/// Small diagnostics log (`%TEMP%\cliptrimmer-replay.log`) to check what a save actually contained.
fn log(line: &str) {
    use std::io::Write;
    let p = std::env::temp_dir().join("cliptrimmer-replay.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
        let _ = writeln!(f, "{} {}", chrono::Local::now().format("%Y-%m-%d"), line);
    }
}

fn default_folder() -> PathBuf {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|h| PathBuf::from(h).join("Videos").join("Clip Trimmer"))
        .unwrap_or_else(|| PathBuf::from("."))
}

// ---------------------------------------------------------------- toast

pub fn enc(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// A small always-on-top window in the screen corner, so it shows over borderless games.
fn toast(app: &AppHandle, saved: Option<&Saved>, error: Option<&str>) {
    let mut q = String::new();
    match (saved, error) {
        (Some(s), _) => {
            let thumb = library::thumbnail(&s.path).ok().and_then(|t| t.path).unwrap_or_default();
            q = format!("?path={}&target={}&thumb={}", enc(&s.path), enc(&s.target), enc(&thumb));
        }
        (_, Some(e)) => q = format!("?error={}", enc(e)),
        _ => {}
    }
    show_toast(app, q);
}

/// A toast with its own wording (screenshots). With a path, clicking it opens that file.
pub fn toast_message(app: &AppHandle, title: &str, sub: &str, path: Option<&str>, thumb: Option<&str>) {
    let mut q = format!("?title={}&sub={}", enc(title), enc(sub));
    if let Some(p) = path {
        q += &format!("&path={}", enc(p));
    }
    if let Some(t) = thumb {
        q += &format!("&thumb={}", enc(t));
    }
    show_toast(app, q);
}

fn show_toast(app: &AppHandle, q: String) {
    let app = app.clone();
    std::thread::spawn(move || toast_window(&app, q));
}

/// Builds the toast and closes it after a few seconds. Runs on its own thread because it waits.
fn toast_window(app: &AppHandle, q: String) {
    static CURRENT: Mutex<u64> = Mutex::new(0); // number of the toast on screen
    let mut current = CURRENT.lock().unwrap();
    *current += 1;
    let mine = *current;
    if let Some(old) = app.get_webview_window("toast") {
        let _ = old.destroy();
        // The name is only free again once the old window is really gone.
        for _ in 0..50 {
            if app.get_webview_window("toast").is_none() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    let (w, h) = (264.0, 62.0);
    let mut x = 40.0;
    let mut y = 40.0;
    if let Ok(Some(m)) = app.primary_monitor() {
        let sf = m.scale_factor();
        let pos = m.position().to_logical::<f64>(sf);
        let size = m.size().to_logical::<f64>(sf);
        x = pos.x + size.width - w - 24.0;
        y = pos.y + 24.0;
    }
    let win = WebviewWindowBuilder::new(app, "toast", WebviewUrl::App(format!("toast.html{q}").into()))
        .title("dx.cap")
        .inner_size(w, h)
        .position(x, y)
        .decorations(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .shadow(true)
        .build();
    drop(current);
    if win.is_ok() {
        std::thread::sleep(Duration::from_secs(6));
        // A newer toast has its own six seconds.
        let current = CURRENT.lock().unwrap();
        if *current == mine {
            if let Some(w) = app.get_webview_window("toast") {
                let _ = w.close();
            }
        }
    }
}

// ---------------------------------------------------------------- windows

#[cfg(windows)]
mod win {
    use super::Target;
    use windows_sys::Win32::Foundation::{CloseHandle, HWND, RECT};
    use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    const IGNORED_EXE: &[&str] = &[
        "explorer", "clip-trimmer", "dxcap", "applicationframehost", "searchhost", "startmenuexperiencehost", "shellexperiencehost",
        "chrome", "msedge", "firefox", "brave", "opera", "vivaldi", "vlc", "mpv", "discord", "spotify", "obs64", "obs32", "taskmgr", "lockapp", "logonui",
    ];

    pub fn alive(hwnd: isize) -> bool {
        unsafe { IsWindow(hwnd as HWND) != 0 }
    }

    fn exe_of(pid: u32) -> Option<String> {
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return None;
            }
            let mut buf = [0u16; 520];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, 0, buf.as_mut_ptr(), &mut len);
            CloseHandle(h);
            if ok == 0 {
                return None;
            }
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            let file = path.rsplit(['\\', '/']).next().unwrap_or("").to_string();
            Some(file)
        }
    }

    /// Process of the focused window, for the "follow the focused window" sound track. The taskbar, desktop
    /// and this app itself have no track of their own (None = silence).
    pub fn foreground_pid() -> Option<u32> {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_null() {
                return None;
            }
            let mut cls = [0u16; 64];
            let n = GetClassNameW(hwnd, cls.as_mut_ptr(), 64);
            let class = String::from_utf16_lossy(&cls[..n.max(0) as usize]);
            if ["Progman", "WorkerW", "Shell_TrayWnd", "Shell_SecondaryTrayWnd", "Windows.UI.Core.CoreWindow"].contains(&class.as_str()) {
                return None;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == 0 || pid == std::process::id() {
                return None;
            }
            Some(pid)
        }
    }

    /// The focused window, if it covers a whole monitor (fullscreen or borderless) and isn't a known non-game.
    pub fn foreground_game() -> Option<Target> {
        unsafe {
            let hwnd = GetForegroundWindow();
            if hwnd.is_null() || IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
                return None;
            }
            let mut rect: RECT = std::mem::zeroed();
            if GetWindowRect(hwnd, &mut rect) == 0 {
                return None;
            }
            let mon = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            let mut mi: MONITORINFO = std::mem::zeroed();
            mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            if GetMonitorInfoW(mon, &mut mi) == 0 {
                return None;
            }
            let m = mi.rcMonitor;
            if rect.left > m.left + 1 || rect.top > m.top + 1 || rect.right < m.right - 1 || rect.bottom < m.bottom - 1 {
                return None;
            }
            let mut cls = [0u16; 64];
            let n = GetClassNameW(hwnd, cls.as_mut_ptr(), 64);
            let class = String::from_utf16_lossy(&cls[..n.max(0) as usize]);
            if ["Progman", "WorkerW", "Shell_TrayWnd", "Windows.UI.Core.CoreWindow", "WindowsScreenSaverClass"].contains(&class.as_str()) {
                return None;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid == 0 || pid == std::process::id() {
                return None;
            }
            let exe = exe_of(pid).unwrap_or_default();
            let stem = exe.trim_end_matches(".exe").trim_end_matches(".EXE").to_string();
            if IGNORED_EXE.contains(&stem.to_lowercase().as_str()) || stem.to_lowercase().ends_with(".scr") {
                return None;
            }
            let mut t = [0u16; 256];
            let n = GetWindowTextW(hwnd, t.as_mut_ptr(), 256);
            let title = String::from_utf16_lossy(&t[..n.max(0) as usize]);
            let name = if !title.trim().is_empty() { title.trim().to_string() } else if !stem.is_empty() { stem } else { "Game".into() };
            Some(Target { hwnd: hwnd as isize, pid, name, monitor: (m.left, m.top, m.right, m.bottom) })
        }
    }
}

#[cfg(not(windows))]
mod win {
    use super::Target;
    pub fn alive(_: isize) -> bool {
        false
    }
    pub fn foreground_game() -> Option<Target> {
        None
    }
}


// ---------------------------------------------------------------- hotkey hook

#[cfg(windows)]
mod hook {
    use super::*;
    use std::sync::OnceLock;
    use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, MapVirtualKeyW};
    use windows_sys::Win32::UI::WindowsAndMessaging::*;

    /// A key is matched by what it is, not by the character it types, so it works on any
    /// keyboard layout: text keys by scan code (the physical position), others by virtual key.
    #[derive(Clone, Copy)]
    pub enum Key {
        Scan(u32, bool), // scan code, extended
        Vk(u32),
    }

    /// (ctrl, alt, shift, key)
    static KEY: Mutex<Option<(bool, bool, bool, Key)>> = Mutex::new(None);
    struct Bind {
        id: u8,
        combo: (bool, bool, bool, Key),
        down: bool,
    }
    /// Extra hotkeys that are always swallowed (screenshots).
    static BINDS: Mutex<Vec<Bind>> = Mutex::new(Vec::new());
    static APP: OnceLock<AppHandle> = OnceLock::new();
    static STARTED: AtomicBool = AtomicBool::new(false);
    static DOWN: AtomicBool = AtomicBool::new(false);
    static BLOCK: AtomicBool = AtomicBool::new(false);
    static CAPTURE: AtomicBool = AtomicBool::new(false);
    /// Key just taken by the hotkey picker: its key-up must not also fire a screenshot hotkey.
    static PICKED_VK: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    /// 0 = not tried yet, 1 = hook installed, 2 = failed
    static HOOK_STATE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

    fn num(s: &str) -> Option<u32> {
        let s = s.trim();
        match s.strip_prefix("0x").or_else(|| s.strip_prefix("0X")) {
            Some(h) => u32::from_str_radix(h, 16).ok(),
            None => s.parse().ok(),
        }
    }

    pub fn key_of(name: &str) -> Option<Key> {
        let n = name.trim();
        // Raw forms: "VK:0xDD", "SC:0x0D", "OEM_6" (the escape hatch for odd keys).
        let up = n.to_ascii_uppercase();
        if up == "PRINTSCREEN" || up == "PRTSC" {
            return Some(Key::Vk(0x2C));
        }
        if let Some(v) = up.strip_prefix("VK:") {
            return num(v).map(Key::Vk);
        }
        if let Some(v) = up.strip_prefix("SC:") {
            return num(v).map(|sc| Key::Scan(sc & 0xFF, sc > 0xFF));
        }
        let oem = up.trim_start_matches("VK_");
        let vk = match oem {
            "OEM_1" => Some(0xBA),
            "OEM_PLUS" => Some(0xBB),
            "OEM_COMMA" => Some(0xBC),
            "OEM_MINUS" => Some(0xBD),
            "OEM_PERIOD" => Some(0xBE),
            "OEM_2" => Some(0xBF),
            "OEM_3" => Some(0xC0),
            "OEM_4" => Some(0xDB),
            "OEM_5" => Some(0xDC),
            "OEM_6" => Some(0xDD),
            "OEM_7" => Some(0xDE),
            "OEM_8" => Some(0xDF),
            "OEM_102" => Some(0xE2),
            _ => None,
        };
        if let Some(v) = vk {
            return Some(Key::Vk(v));
        }
        if n.len() == 1 {
            let c = n.chars().next()?.to_ascii_uppercase();
            let sc = match c {
                '1'..='9' => 0x02 + (c as u32 - '1' as u32),
                '0' => 0x0B,
                _ if c.is_ascii_alphabetic() => {
                    return qwerty_row(c, "QWERTYUIOP", 0x10)
                        .or_else(|| qwerty_row(c, "ASDFGHJKL", 0x1E))
                        .or_else(|| qwerty_row(c, "ZXCVBNM", 0x2C))
                }
                _ => return None,
            };
            return Some(Key::Scan(sc, false));
        }
        if let Some(f) = n.strip_prefix('F').and_then(|x| x.parse::<u32>().ok()) {
            if (1..=24).contains(&f) {
                return Some(Key::Vk(0x6F + f));
            }
        }
        if let Some(d) = n.strip_prefix("Numpad").and_then(|x| x.parse::<usize>().ok()) {
            if d <= 9 {
                return Some(Key::Scan([0x52, 0x4F, 0x50, 0x51, 0x4B, 0x4C, 0x4D, 0x47, 0x48, 0x49][d], false));
            }
        }
        let (sc, ext) = match n {
            "Backquote" => (0x29, false),
            "Minus" => (0x0C, false),
            "Equal" => (0x0D, false),
            "BracketLeft" => (0x1A, false),
            "BracketRight" => (0x1B, false),
            "Semicolon" => (0x27, false),
            "Quote" => (0x28, false),
            "Backslash" => (0x2B, false),
            "IntlBackslash" => (0x56, false),
            "Comma" => (0x33, false),
            "Period" => (0x34, false),
            "Slash" => (0x35, false),
            "Space" => (0x39, false),
            "Tab" => (0x0F, false),
            "Enter" => (0x1C, false),
            "NumpadAdd" => (0x4E, false),
            "NumpadSubtract" => (0x4A, false),
            "NumpadMultiply" => (0x37, false),
            "NumpadDecimal" => (0x53, false),
            "NumpadDivide" => (0x35, true),
            "NumpadEnter" => (0x1C, true),
            "Insert" => (0x52, true),
            "Delete" => (0x53, true),
            "Home" => (0x47, true),
            "End" => (0x4F, true),
            "PageUp" => (0x49, true),
            "PageDown" => (0x51, true),
            "ArrowUp" => (0x48, true),
            "ArrowLeft" => (0x4B, true),
            "ArrowRight" => (0x4D, true),
            "ArrowDown" => (0x50, true),
            "Pause" => return Some(Key::Vk(0x13)),
            "ScrollLock" => return Some(Key::Vk(0x91)),
            _ => return None,
        };
        Some(Key::Scan(sc, ext))
    }

    /// Letters sit at fixed physical positions (the hotkey names are QWERTY-based codes).
    fn qwerty_row(c: char, row: &str, first: u32) -> Option<Key> {
        row.find(c).map(|i| Key::Scan(first + i as u32, false))
    }

    fn parse(s: &str) -> Option<(bool, bool, bool, Key)> {
        let (mut c, mut a, mut sh, mut key) = (false, false, false, None);
        for part in s.split('+') {
            match part.trim() {
                "Ctrl" | "Control" => c = true,
                "Alt" => a = true,
                "Shift" => sh = true,
                "" => {}
                k => key = key_of(k),
            }
        }
        key.map(|k| (c, a, sh, k))
    }

    const NAMES: &[&str] = &[
        "Backquote", "Minus", "Equal", "BracketLeft", "BracketRight", "Semicolon", "Quote", "Backslash", "IntlBackslash", "Comma", "Period", "Slash",
        "Space", "Tab", "Enter", "NumpadAdd", "NumpadSubtract", "NumpadMultiply", "NumpadDecimal", "NumpadDivide", "NumpadEnter", "Insert", "Delete",
        "Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowLeft", "ArrowRight", "ArrowDown",
    ];

    /// The hotkey name for a pressed key (the inverse of `key_of`).
    fn name_of(kb: &KBDLLHOOKSTRUCT) -> Option<String> {
        if (0x70..=0x87).contains(&kb.vkCode) {
            return Some(format!("F{}", kb.vkCode - 0x6F));
        }
        if kb.vkCode == 0x2C {
            return Some("PrintScreen".to_string());
        }
        // Punctuation keys are named by virtual key (what typing "OEM_6" also gives), which
        // is what is known to match at runtime for layout-specific keys like the German ´.
        let oem = match kb.vkCode {
            0xBA => Some("OEM_1"),
            0xBB => Some("OEM_PLUS"),
            0xBC => Some("OEM_COMMA"),
            0xBD => Some("OEM_MINUS"),
            0xBE => Some("OEM_PERIOD"),
            0xBF => Some("OEM_2"),
            0xC0 => Some("OEM_3"),
            0xDB => Some("OEM_4"),
            0xDC => Some("OEM_5"),
            0xDD => Some("OEM_6"),
            0xDE => Some("OEM_7"),
            0xDF => Some("OEM_8"),
            0xE2 => Some("OEM_102"),
            _ => None,
        };
        if let Some(n) = oem {
            return Some(n.to_string());
        }
        let ext = kb.flags & 1 != 0;
        let hit = |n: &str| matches!(key_of(n), Some(Key::Scan(sc, e)) if sc == kb.scanCode && e == ext);
        for c in ('A'..='Z').chain('0'..='9') {
            let n = c.to_string();
            if hit(&n) {
                return Some(n);
            }
        }
        for d in 0..=9 {
            let n = format!("Numpad{d}");
            if hit(&n) {
                return Some(n);
            }
        }
        NAMES.iter().find(|n| hit(n)).map(|n| n.to_string())
    }

    pub fn valid(s: &str) -> bool {
        parse(s).is_some()
    }

    /// Next key press, as a hotkey string, sent to the UI as "replay-key" (Escape cancels with "").
    pub fn capture() -> bool {
        for _ in 0..40 {
            match HOOK_STATE.load(Ordering::SeqCst) {
                1 => {
                    CAPTURE.store(true, Ordering::SeqCst);
                    poll_capture();
                    return true;
                }
                2 => return false,
                _ => std::thread::sleep(Duration::from_millis(25)),
            }
        }
        false
    }
    fn vk_name(vk: u32) -> String {
        let oem = match vk {
            0xBA => "OEM_1", 0xBB => "OEM_PLUS", 0xBC => "OEM_COMMA", 0xBD => "OEM_MINUS", 0xBE => "OEM_PERIOD",
            0xBF => "OEM_2", 0xC0 => "OEM_3", 0xDB => "OEM_4", 0xDC => "OEM_5", 0xDD => "OEM_6", 0xDE => "OEM_7",
            0xDF => "OEM_8", 0xE2 => "OEM_102",
            0x20 => "Space", 0x09 => "Tab", 0x0D => "Enter", 0x2D => "Insert", 0x2E => "Delete", 0x24 => "Home",
            0x23 => "End", 0x21 => "PageUp", 0x22 => "PageDown", 0x26 => "ArrowUp", 0x28 => "ArrowDown",
            0x25 => "ArrowLeft", 0x27 => "ArrowRight", 0x6B => "NumpadAdd", 0x6D => "NumpadSubtract",
            0x6A => "NumpadMultiply", 0x6F => "NumpadDivide", 0x6E => "NumpadDecimal",
            _ => "",
        };
        if !oem.is_empty() {
            return oem.to_string();
        }
        match vk {
            0x30..=0x39 | 0x41..=0x5A => (vk as u8 as char).to_string(),
            0x60..=0x69 => format!("Numpad{}", vk - 0x60),
            0x70..=0x87 => format!("F{}", vk - 0x6F),
            _ => format!("VK:0x{:X}", vk),
        }
    }

    /// Second capture path, independent of hook callbacks and of the page: poll which key is
    /// physically down. Some keys (dead keys) never reach the page, and this still sees them.
    fn poll_capture() {
        let Some(app) = APP.get().cloned() else { return };
        std::thread::spawn(move || unsafe {
            let started = Instant::now();
            let any_down = || (0x08u32..=0xFE).any(|v| !matches!(v, 0x10..=0x12 | 0x5B | 0x5C | 0xA0..=0xA5) && held(v as i32));
            while any_down() && started.elapsed() < Duration::from_secs(2) {
                std::thread::sleep(Duration::from_millis(20)); // wait for the click on "Change" to settle
            }
            while CAPTURE.load(Ordering::SeqCst) && started.elapsed() < Duration::from_secs(30) {
                for vk in 0x08u32..=0xFE {
                    if matches!(vk, 0x10..=0x12 | 0x5B | 0x5C | 0xA0..=0xA5) || !held(vk as i32) {
                        continue;
                    }
                    if !CAPTURE.swap(false, Ordering::SeqCst) {
                        return; // the hook got there first
                    }
                    let mut parts: Vec<String> = Vec::new();
                    if held(0x11) { parts.push("Ctrl".into()); }
                    if held(0x12) { parts.push("Alt".into()); }
                    if held(0x10) { parts.push("Shift".into()); }
                    let hotkey = if vk == 0x1B {
                        String::new()
                    } else {
                        parts.push(vk_name(vk));
                        parts.join("+")
                    };
                    let scan = MapVirtualKeyW(vk, 0);
                    let _ = app.emit("replay-key", serde_json::json!({ "hotkey": hotkey, "vk": vk, "scan": scan, "ext": false }));
                    return;
                }
                std::thread::sleep(Duration::from_millis(8));
            }
        });
    }

    pub fn cancel_capture() {
        CAPTURE.store(false, Ordering::SeqCst);
    }

    unsafe fn held(vk: i32) -> bool {
        (GetAsyncKeyState(vk) as u16 & 0x8000) != 0
    }

    /// Fire a screenshot hotkey. Print Screen often only reports a key-up, so that counts too.
    unsafe fn check_binds(kb: &KBDLLHOOKSTRUCT, msg: u32) -> Option<isize> {
        let ext = kb.flags & 1 != 0;
        let (c, a, sh) = (held(0x11), held(0x12), held(0x10));
        let up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
        let mut fire = None;
        let mut hit = false;
        {
            let mut binds = BINDS.lock().ok()?;
            let is = |b: &Bind| match b.combo.3 {
                Key::Scan(sc, e) => kb.scanCode == sc && ext == e,
                Key::Vk(vk) => kb.vkCode == vk,
            };
            // Letting go of Ctrl or Shift before the key itself makes the key-up look like another combo
            // (plain Print Screen): this press has already done its work.
            let pressed = binds.iter().any(|b| b.down && is(b));
            let picked = up && binds.iter().any(|b| is(b)) && PICKED_VK.swap(0, Ordering::SeqCst) == kb.vkCode;
            for b in binds.iter_mut() {
                if !is(b) {
                    continue;
                }
                if picked {
                    hit = true;
                    b.down = false;
                } else if up {
                    let was_down = std::mem::replace(&mut b.down, false);
                    if (b.combo.0, b.combo.1, b.combo.2) == (c, a, sh) {
                        hit = true;
                        if !was_down && !pressed {
                            fire = Some(b.id);
                        }
                    } else if was_down {
                        hit = true;
                    }
                } else if (b.combo.0, b.combo.1, b.combo.2) == (c, a, sh) {
                    hit = true;
                    if !b.down {
                        b.down = true;
                        fire = Some(b.id);
                    }
                }
            }
        }
        if let (Some(id), Some(app)) = (fire, APP.get()) {
            let app = app.clone();
            std::thread::spawn(move || crate::capture::trigger(&app, id));
        }
        hit.then_some(1)
    }

    /// Is this hotkey physically held right now (modifiers included)? Independent of the key's name.
    pub fn held_combo(s: &str) -> bool {
        let Some((c, a, sh, key)) = parse(s) else { return false };
        let vk = match key {
            Key::Vk(v) => v,
            Key::Scan(sc, e) => unsafe { MapVirtualKeyW(sc | if e { 0xE000 } else { 0 }, 3) },
        };
        unsafe { vk != 0 && held(vk as i32) && held(0x11) == c && held(0x12) == a && held(0x10) == sh }
    }

    /// Do these two hotkey texts name the same combo (whatever spelling each uses)?
    pub fn same(a: &str, b: &str) -> bool {
        if a.eq_ignore_ascii_case(b) {
            return true;
        }
        match (parse(a), parse(b)) {
            (Some((c1, a1, s1, k1)), Some((c2, a2, s2, k2))) => {
                (c1, a1, s1) == (c2, a2, s2)
                    && match (k1, k2) {
                        (Key::Scan(x, e), Key::Scan(y, f)) => x == y && e == f,
                        (Key::Vk(x), Key::Vk(y)) => x == y,
                        // A physical key name (the page's "Equal") against a virtual key (OEM_6): compare by what
                        // the key is on the current layout.
                        (Key::Scan(sc, e), Key::Vk(vk)) | (Key::Vk(vk), Key::Scan(sc, e)) => unsafe {
                            MapVirtualKeyW(sc | if e { 0xE000 } else { 0 }, 3) == vk
                        },
                    }
            }
            _ => false,
        }
    }

    pub fn set_binds(app: &AppHandle, binds: &[(u8, &str)]) {
        let _ = APP.set(app.clone());
        *BINDS.lock().unwrap() = binds.iter().filter_map(|(id, s)| parse(s).map(|combo| Bind { id: *id, combo, down: false })).collect();
        start();
        start_poll();
    }

    unsafe extern "system" fn proc(code: i32, wparam: usize, lparam: isize) -> isize {
        if code == HC_ACTION as i32 {
            let kb = &*(lparam as *const KBDLLHOOKSTRUCT);
            if CAPTURE.load(Ordering::SeqCst) {
                let msg = wparam as u32;
                let modifier = matches!(kb.vkCode, 0x10 | 0x11 | 0x12 | 0x5B | 0x5C | 0xA0..=0xA5);
                if !modifier {
                    // Swallow the whole press so a dead key can't leave an accent pending.
                    if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
                        CAPTURE.store(false, Ordering::SeqCst);
                        PICKED_VK.store(kb.vkCode, Ordering::SeqCst);
                        let out = if kb.vkCode == 0x1B {
                            String::new()
                        } else {
                            let mut parts: Vec<String> = Vec::new();
                            if held(0x11) { parts.push("Ctrl".into()); }
                            if held(0x12) { parts.push("Alt".into()); }
                            if held(0x10) { parts.push("Shift".into()); }
                            // Keys missing from the name table are kept by raw code instead of being dropped.
                            let n = name_of(kb).unwrap_or_else(|| format!("VK:0x{:X}", kb.vkCode));
                            parts.push(n);
                            parts.join("+")
                        };
                        if let Some(app) = APP.get() {
                            // A hook callback must return fast or Windows drops the hook, so emit on a thread.
                            let app = app.clone();
                            let info = serde_json::json!({
                                "hotkey": out, "vk": kb.vkCode, "scan": kb.scanCode, "ext": kb.flags & 1 != 0,
                            });
                            std::thread::spawn(move || {
                                let _ = app.emit("replay-key", info);
                            });
                        }
                    }
                    return 1;
                }
            }
            if let Some(swallow) = check_binds(kb, wparam as u32) {
                return swallow;
            }
            let want = KEY.lock().ok().and_then(|k| *k);
            if let Some((c, a, sh, key)) = want {
                let ext = kb.flags & 1 != 0;
                let is = match key {
                    Key::Scan(sc, e) => kb.scanCode == sc && ext == e,
                    Key::Vk(vk) => kb.vkCode == vk,
                };
                if is {
                    let msg = wparam as u32;
                    let mods = held(0x11) == c && held(0x12) == a && held(0x10) == sh;
                    if (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) && !DOWN.load(Ordering::SeqCst) {
                        let fg = GetForegroundWindow();
                        let mut pid = 0u32;
                        GetWindowThreadProcessId(fg, &mut pid);
                        let own = pid == std::process::id();
                        std::thread::spawn(move || log(&format!("hook: hotkey key seen, modifiers match: {mods}, own window in front: {own}")));
                    }
                    if msg == WM_KEYUP || msg == WM_SYSKEYUP {
                        DOWN.store(false, Ordering::SeqCst);
                        if mods && BLOCK.load(Ordering::SeqCst) && recorder_on() {
                            return 1;
                        }
                    } else if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
                        if mods {
                            if !DOWN.swap(true, Ordering::SeqCst) {
                                if let Some(app) = APP.get() {
                                    let app = app.clone();
                                    std::thread::spawn(move || {
                                        if !crate::capture::debounce(3) {
                                            return;
                                        }
                                        let _ = save(&app, None);
                                    });
                                }
                            }
                            if BLOCK.load(Ordering::SeqCst) && recorder_on() {
                                return 1;
                            }
                        }
                    }
                }
            }
        }
        CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam)
    }

    /// With instant replay off the save key belongs to everybody else: it must not be swallowed.
    fn recorder_on() -> bool {
        APP.get().map(|a| a.state::<Replay>().is_enabled()).unwrap_or(false)
    }

    fn start() {
        if !STARTED.swap(true, Ordering::SeqCst) {
            std::thread::spawn(|| unsafe {
                let module = GetModuleHandleW(std::ptr::null());
                let h = SetWindowsHookExW(WH_KEYBOARD_LL, Some(proc), module, 0);
                if h.is_null() {
                    HOOK_STATE.store(2, Ordering::SeqCst);
                    STARTED.store(false, Ordering::SeqCst);
                    return;
                }
                HOOK_STATE.store(1, Ordering::SeqCst);
                let mut msg: MSG = std::mem::zeroed();
                while GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) > 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            });
        }
    }

    static POLLER: AtomicBool = AtomicBool::new(false);

    /// Safety net next to the hook: watch whether the save key is physically down. This is how the key
    /// picker already sees keys (dead keys included) even while a dx.cap window is focused, where the
    /// hook callback has been seen to miss them. A press found by both is saved once (debounce).
    fn start_poll() {
        if POLLER.swap(true, Ordering::SeqCst) {
            return;
        }
        std::thread::spawn(|| {
            let mut was = false;
            let mut bind_was: Vec<bool> = Vec::new();
            loop {
                std::thread::sleep(Duration::from_millis(15));
                // Screenshot / recording keys get the same safety net: with a drop-down (a native popup window of
                // this app) open, the hook callback doesn't see their keys. A press found by both fires once (debounce).
                let combos: Vec<(u8, (bool, bool, bool, Key))> = BINDS.lock().map(|b| b.iter().map(|x| (x.id, x.combo)).collect()).unwrap_or_default();
                if CAPTURE.load(Ordering::SeqCst) {
                    for w in bind_was.iter_mut() { *w = true; }
                } else {
                    let mut next = Vec::with_capacity(combos.len());
                    for (i, (id, (c, a, sh, key))) in combos.iter().enumerate() {
                        let vk = match key {
                            Key::Vk(v) => *v,
                            Key::Scan(sc, e) => unsafe { MapVirtualKeyW(*sc | if *e { 0xE000 } else { 0 }, 3) },
                        };
                        let now = unsafe { vk != 0 && held(vk as i32) && held(0x11) == *c && held(0x12) == *a && held(0x10) == *sh };
                        if now && !bind_was.get(i).copied().unwrap_or(false) {
                            if let Some(app) = APP.get() {
                                let (app, id) = (app.clone(), *id);
                                std::thread::spawn(move || crate::capture::trigger(&app, id));
                            }
                        }
                        next.push(now);
                    }
                    bind_was = next;
                }
                let want = KEY.lock().ok().and_then(|k| *k);
                let Some((c, a, sh, key)) = want else {
                    was = false;
                    continue;
                };
                if CAPTURE.load(Ordering::SeqCst) {
                    was = true; // the key picker is open: not a save
                    continue;
                }
                let vk = match key {
                    Key::Vk(v) => v,
                    Key::Scan(sc, e) => unsafe { MapVirtualKeyW(sc | if e { 0xE000 } else { 0 }, 3) },
                };
                let now = unsafe { vk != 0 && held(vk as i32) && held(0x11) == c && held(0x12) == a && held(0x10) == sh };
                if now && !was {
                    if let Some(app) = APP.get() {
                        let app = app.clone();
                        std::thread::spawn(move || {
                            if !app.state::<Replay>().is_enabled() || !crate::capture::debounce(3) {
                                return;
                            }
                            log("hotkey seen by key-state polling");
                            let _ = save(&app, None);
                        });
                    }
                }
                was = now;
            }
        });
    }

    pub fn set(app: &AppHandle, hotkey: &str, block: bool) {
        let _ = APP.set(app.clone());
        *KEY.lock().unwrap() = parse(hotkey);
        BLOCK.store(block, Ordering::SeqCst);
        DOWN.store(false, Ordering::SeqCst);
        start();
        start_poll();
    }
}

#[cfg(not(windows))]
mod hook {
    use super::*;
    pub fn set(_: &AppHandle, _: &str, _: bool) {}
    pub fn same(a: &str, b: &str) -> bool {
        a.eq_ignore_ascii_case(b)
    }
    pub fn held_combo(_: &str) -> bool {
        false
    }
    pub fn set_binds(_: &AppHandle, _: &[(u8, &str)]) {}
    pub fn valid(_: &str) -> bool {
        true
    }
    pub fn capture() -> bool {
        false
    }
    pub fn cancel_capture() {}
}

/// Is this hotkey held down right now?
pub fn hotkey_held(s: &str) -> bool {
    hook::held_combo(s)
}

pub fn log_line(line: &str) {
    log(line);
}

/// Do two hotkey texts name the same combo?
pub fn hotkey_same(a: &str, b: &str) -> bool {
    hook::same(a, b)
}

/// Does this hotkey text name a key the listener understands?
pub fn hotkey_valid(s: &str) -> bool {
    hook::valid(s)
}

#[cfg(test)]
mod pace_tests {
    use super::keep_pace;

    fn chunk(frames: usize) -> Vec<u8> {
        vec![1u8; frames * 8]
    }

    #[test]
    fn leaves_small_skew_alone_and_nudges_big_skew() {
        // on time: untouched
        assert_eq!(keep_pace(chunk(480), 48000, 1.01).len(), 480 * 8);
        // 100 ms ahead: some frames dropped, but never more than 2%
        let out = keep_pace(chunk(480), 48000 + 4800, 1.01).len() / 8;
        assert!(out < 480 && out >= 480 - 10, "{out}");
        // 100 ms behind: some frames repeated
        let out = keep_pace(chunk(480), 48000 - 4800, 1.01).len() / 8;
        assert!(out > 480 && out <= 490, "{out}");
        // half a second ahead: cut at once
        assert!(keep_pace(chunk(480), 48000 + 24000, 1.01).len() / 8 < 100);
    }
}

#[cfg(test)]
mod config_tests {
    use super::{parse_times, save_ended, seg_number, upgrade, Config};
    use std::time::Duration;

    #[test]
    fn a_closed_game_is_saved_before_the_desktop() {
        let s = |n| Some(Duration::from_secs(n));
        assert!(save_ended(None, s(5)) && save_ended(Some(false), s(5)));
        assert!(!save_ended(Some(true), s(5))); // another game is on
        assert!(!save_ended(Some(false), s(61)) && !save_ended(None, None));
    }

    #[test]
    fn segment_times_and_numbers() {
        let banner = "Input #0, mpegts, from 'seg_000000044.ts':\n  Duration: 01:02:03.50, start: 91.423222, bitrate: 512 kb/s\n  Program 1";
        assert_eq!(parse_times(banner), Some((91.423222, 3723.5)));
        assert_eq!(parse_times("Duration: N/A, start: 1.4, bitrate: N/A"), None);
        assert_eq!(seg_number(std::path::Path::new("/x/s1/seg_000000044.ts")), Some(44));
        assert_eq!(seg_number(std::path::Path::new("/x/s1/join-s1.ts")), None);
    }

    #[test]
    fn desktop_fallback_is_switched_on_once() {
        // saved by an older version: switched on, the rest is kept
        let mut c: Config = serde_json::from_str(r#"{"enabled":true,"length_secs":60,"fallback_desktop":false}"#).unwrap();
        assert!(upgrade(&mut c));
        assert!(c.fallback_desktop && c.enabled && c.length_secs == 60);
        // turned off again afterwards: stays off
        c.fallback_desktop = false;
        let mut c: Config = serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        assert!(!upgrade(&mut c) && !c.fallback_desktop);
        // a new install
        let mut c = Config::default();
        assert!(!upgrade(&mut c) && c.fallback_desktop);
    }

    #[test]
    fn quality_presets_become_resolution_and_fps() {
        let mut c: Config = serde_json::from_str(r#"{"rev":1,"quality":"720p30","fallback_desktop":false}"#).unwrap();
        assert!(upgrade(&mut c));
        assert_eq!((c.resolution, c.fps, c.quality.as_str(), c.fallback_desktop), (720, 30, "", false));
        let mut c: Config = serde_json::from_str(r#"{"rev":1,"quality":"native"}"#).unwrap();
        assert!(upgrade(&mut c));
        assert_eq!((c.resolution, c.fps), (0, 60));
    }

    #[test]
    fn high_quality_keeps_the_old_bitrates() {
        assert_eq!(super::video_kbps(1080, 60, "high"), 14000);
        assert_eq!(super::video_kbps(1440, 60, "high"), 20000);
        assert_eq!(super::video_kbps(720, 30, "high"), 6030);
    }
}
