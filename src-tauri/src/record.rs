//! Region recording: the box picked in the screenshot overlay is recorded with
//! FFmpeg's `ddagrab` (cropped to the box), the same GPU encoders and desktop-audio
//! capture as instant replay, into one MP4 in `<clip folder>\Captures`.

use crate::{ffmpeg, library, replay};
use std::io::Write;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

const FPS: u32 = 30;
const KBPS: u32 = 6000;
/// Margin around the region for the dashed frame, and the strip under it with the timer (physical px).
const MARGIN: u32 = 4;
const STRIP: u32 = 34;

struct Recording {
    child: Child,
    stop: Arc<AtomicBool>,
    path: PathBuf,
    started: Instant,
}

static REC: Mutex<Option<Recording>> = Mutex::new(None);

pub fn is_recording() -> bool {
    REC.lock().map(|r| r.is_some()).unwrap_or(false)
}

/// Even size, inside the monitor that holds the box's centre: (ddagrab output index, x, y, w, h relative to it).
fn place(x: i32, y: i32, w: u32, h: u32) -> Result<(u32, i32, i32, u32, u32), String> {
    let mons = replay::monitors();
    let (cx, cy) = (x + w as i32 / 2, y + h as i32 / 2);
    let m = mons
        .iter()
        .find(|m| cx >= m.rect.0 && cx < m.rect.2 && cy >= m.rect.1 && cy < m.rect.3)
        .or_else(|| mons.iter().find(|m| m.primary))
        .ok_or("No monitor found.")?;
    let (mw, mh) = ((m.rect.2 - m.rect.0) as u32, (m.rect.3 - m.rect.1) as u32);
    let ox = (x - m.rect.0).clamp(0, mw as i32 - 16);
    let oy = (y - m.rect.1).clamp(0, mh as i32 - 16);
    let w = (w.min(mw - ox as u32)) & !1;
    let h = (h.min(mh - oy as u32)) & !1;
    if w < 16 || h < 16 {
        return Err("That area is too small to record.".into());
    }
    Ok((m.idx, ox, oy, w, h))
}

/// Set while a recording is being set up, so a double press of the hotkey can't start two FFmpegs.
static STARTING: AtomicBool = AtomicBool::new(false);

pub fn start(app: &AppHandle, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
    if crate::screenrec::is_active() {
        return Err("Stop the screen recording first.".into());
    }
    if is_recording() || STARTING.swap(true, Ordering::SeqCst) {
        return Err("Already recording.".into());
    }
    let r = start_inner(app, x, y, w, h);
    STARTING.store(false, Ordering::SeqCst);
    r
}

fn start_inner(app: &AppHandle, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
    let (idx, ox, oy, w, h) = place(x, y, w, h)?;
    let dir = replay::clip_folder(app).join("Captures");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Can't write to {}: {e}", dir.display()))?;
    let stamp = chrono::Local::now().format("%Y-%m-%d %H-%M-%S");
    let path = dir.join(format!("Region {stamp}.mp4"));

    let listener = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let stop = Arc::new(AtomicBool::new(false));
    {
        let stop = stop.clone();
        std::thread::spawn(move || replay::audio_thread(listener, None, stop));
    }

    let mut c = ffmpeg::command_interactive(); // keeps stdin so "q" can end the file cleanly
    c.args(["-loglevel", "error", "-f", "lavfi", "-i"]);
    c.arg(format!("ddagrab=output_idx={idx}:framerate={FPS}:draw_mouse=1:video_size={w}x{h}:offset_x={ox}:offset_y={oy}"));
    c.args(["-f", "f32le", "-ar", "48000", "-ac", "2", "-i", &format!("tcp://127.0.0.1:{port}")]);
    c.args(["-map", "0:v", "-map", "1:a", "-vf", "hwdownload,format=bgra,format=nv12", "-af", "aresample=async=1"]);
    c.args(replay::encoder_args(KBPS));
    c.args(["-g", &(FPS * 2).to_string(), "-c:a", "aac", "-b:a", "160k", "-movflags", "+frag_keyframe+empty_moov+default_base_moof"]);
    // Fragmented while recording, so even a crash or a kill leaves a playable file; remuxed to a plain MP4 on stop.
    c.arg(&path);
    c.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = c.spawn().map_err(|e| {
        stop.store(true, Ordering::SeqCst);
        format!("Could not start FFmpeg: {e}")
    })?;
    // If FFmpeg dies at once (no ddagrab, protected content) say so instead of showing a recording.
    std::thread::sleep(Duration::from_millis(700));
    if let Ok(Some(_)) = child.try_wait() {
        stop.store(true, Ordering::SeqCst);
        let _ = std::fs::remove_file(&path);
        return Err("Couldn't start recording this area (the screen can't be captured here).".into());
    }
    *REC.lock().unwrap() = Some(Recording { child, stop, path, started: Instant::now() });
    frame_window(app, x, y, w, h);
    control_window(app, x, y, w, h);
    Ok(())
}

/// Dashed red frame just outside the region plus a timer chip. Click-through, and kept out of
/// the capture where Windows supports it (the frame lies outside the box anyway).
fn frame_window(app: &AppHandle, x: i32, y: i32, w: u32, h: u32) {
    let url = "recframe.html";
    let Ok(win) = WebviewWindowBuilder::new(app, "recframe", WebviewUrl::App(url.into()))
        .title("Recording")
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
    for _ in 0..2 {
        let _ = win.set_position(PhysicalPosition::new(x - MARGIN as i32, y - MARGIN as i32));
        let _ = win.set_size(PhysicalSize::new(w + 2 * MARGIN, h + 2 * MARGIN + STRIP));
    }
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        use windows_sys::Win32::UI::WindowsAndMessaging::SetWindowDisplayAffinity;
        unsafe {
            SetWindowDisplayAffinity(hwnd.0 as _, 0x11); // WDA_EXCLUDEFROMCAPTURE
        }
    }
    let _ = win.show();
}

/// Floating Stop / Discard buttons with the timer, just under the region (above it, or inside it,
/// when there is no room). Excluded from the capture where Windows supports it.
fn control_window(app: &AppHandle, x: i32, y: i32, w: u32, h: u32) {
    const CW: u32 = 250;
    const CH: u32 = 40;
    let mons = replay::monitors();
    let (cx, cy) = (x + w as i32 / 2, y + h as i32 / 2);
    let (top, bottom) = mons
        .iter()
        .find(|m| cx >= m.rect.0 && cx < m.rect.2 && cy >= m.rect.1 && cy < m.rect.3)
        .map(|m| (m.rect.1, m.rect.3))
        .unwrap_or((i32::MIN, i32::MAX));
    let below = y + h as i32 + MARGIN as i32;
    let py = if below + CH as i32 <= bottom {
        below
    } else if y - (MARGIN + CH) as i32 >= top {
        y - (MARGIN + CH) as i32
    } else {
        y + h as i32 - CH as i32 - 8
    };
    let px = (x + w as i32 / 2 - CW as i32 / 2).max(0);
    let Ok(win) = WebviewWindowBuilder::new(app, "recctl", WebviewUrl::App("recctl.html".into()))
        .title("dx.cap recording")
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
    for _ in 0..2 {
        let _ = win.set_position(PhysicalPosition::new(px, py));
        let _ = win.set_size(PhysicalSize::new(CW, CH));
    }
    #[cfg(windows)]
    if let Ok(hwnd) = win.hwnd() {
        use windows_sys::Win32::UI::WindowsAndMessaging::SetWindowDisplayAffinity;
        unsafe {
            SetWindowDisplayAffinity(hwnd.0 as _, 0x11); // WDA_EXCLUDEFROMCAPTURE
        }
    }
    let _ = win.show();
}

#[tauri::command]
pub fn record_stop(app: AppHandle) {
    std::thread::spawn(move || stop(&app));
}

#[tauri::command]
pub fn record_discard(app: AppHandle) {
    std::thread::spawn(move || finish(&app, false));
}

pub fn stop(app: &AppHandle) {
    finish(app, true);
}

fn finish(app: &AppHandle, keep: bool) {
    let rec = REC.lock().unwrap().take();
    for label in ["recframe", "recctl"] {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.close();
        }
    }
    let Some(mut r) = rec else { return };
    // "q" lets FFmpeg finish the file properly (so the MP4 is playable).
    if let Some(mut i) = r.child.stdin.take() {
        let _ = i.write_all(b"q\n");
    }
    let t0 = Instant::now();
    // A discard has no file worth finishing, so don't wait for FFmpeg to close it.
    let wait = if keep { Duration::from_secs(10) } else { Duration::ZERO };
    while t0.elapsed() < wait {
        if let Ok(Some(_)) = r.child.try_wait() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = r.child.kill();
    let _ = r.child.wait();
    r.stop.store(true, Ordering::SeqCst);
    if !keep {
        let _ = std::fs::remove_file(&r.path);
        replay::toast_message(app, "Recording discarded", "Nothing was saved.", None, None);
        return;
    }
    remux(&r.path);
    let secs = r.started.elapsed().as_secs();
    let size = std::fs::metadata(&r.path).map(|m| m.len()).unwrap_or(0);
    if size < 1000 {
        let _ = std::fs::remove_file(&r.path);
        replay::toast_message(app, "Recording failed", "Nothing was captured.", None, None);
        return;
    }
    let p = r.path.to_string_lossy().into_owned();
    let thumb = library::thumbnail(&p).ok().and_then(|t| t.path);
    let sub = format!("{}:{:02} · {:.1} MB", secs / 60, secs % 60, size as f64 / 1e6);
    replay::toast_message(app, "Region saved", &sub, Some(&p), thumb.as_deref());
}

/// Rewrite the fragmented MP4 as a regular one (moov up front) so every player and Discord open it.
/// On any failure the fragmented original stays, which is still playable.
fn remux(path: &PathBuf) {
    let tmp = path.with_extension("fix.mp4");
    let ok = ffmpeg::command()
        .args(["-loglevel", "error", "-y", "-i"])
        .arg(path)
        .args(["-c", "copy", "-movflags", "+faststart"])
        .arg(&tmp)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false);
    let good = std::fs::metadata(&tmp).map(|m| m.len() > 1000).unwrap_or(false);
    if ok && good && std::fs::rename(&tmp, path).is_ok() {
        return;
    }
    let _ = std::fs::remove_file(&tmp);
}
