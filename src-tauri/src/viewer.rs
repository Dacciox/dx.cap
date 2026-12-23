//! Built-in viewers: one extra window (`viewer.html`) that shows an image, plays audio, plays a video or edits a text file or a canvas.
//! It runs standalone (Explorer's "Open with", `dxcap.exe --view <file>`) and from the clip library.

use crate::ffmpeg::command;
use regex::Regex;
use serde::Serialize;
use std::cmp::Ordering;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

#[allow(dead_code)] // the extension lists are used on Windows (registry) and by kind_of
pub const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "gif", "avif"];
pub use crate::library::{AUDIO_EXT, VIDEO_EXT};
/// Plain-text files the built-in editor opens. (No "ts": that is a video container here.)
#[allow(dead_code)] // used on Windows (registry) and by kind_of
pub const TEXT_EXT: &[&str] = &[
    "txt", "md", "log", "srt", "csv", "json", "ini", "cfg", "conf", "yaml", "yml", "toml", "xml", "nfo", "bat", "cmd", "ps1", "sh", "py", "js", "css", "html", "htm",
];

fn has_ext(p: &Path, list: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| list.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Canvas files (the app's own format, see canvas.html).
pub const CANVAS_EXT: &[&str] = &["dxcanvas"];

/// "image", "audio", "video", "text" or "canvas" for the files the viewers can open.
pub fn kind_of(p: &Path) -> Option<&'static str> {
    if has_ext(p, IMAGE_EXT) {
        Some("image")
    } else if has_ext(p, AUDIO_EXT) {
        Some("audio")
    } else if has_ext(p, VIDEO_EXT) {
        Some("video")
    } else if has_ext(p, TEXT_EXT) {
        Some("text")
    } else if has_ext(p, CANVAS_EXT) {
        Some("canvas")
    } else {
        None
    }
}

/// "track2" before "track10", case-insensitive.
fn natural(a: &str, b: &str) -> Ordering {
    fn chunks(s: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = Vec::new();
        for c in s.to_lowercase().chars() {
            let d = c.is_ascii_digit();
            match out.last_mut() {
                Some((kind, text)) if *kind == d => text.push(c),
                _ => out.push((d, c.to_string())),
            }
        }
        out
    }
    let (x, y) = (chunks(a), chunks(b));
    for (p, q) in x.iter().zip(y.iter()) {
        let ord = if p.0 && q.0 {
            let (n, m) = (p.1.trim_start_matches('0'), q.1.trim_start_matches('0'));
            n.len().cmp(&m.len()).then_with(|| n.cmp(m))
        } else {
            p.1.cmp(&q.1)
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
    x.len().cmp(&y.len())
}

/// The files of the same kind next to `path` (the file itself included), in name order. Used for ← / → in the image viewer.
pub fn siblings(path: &str) -> Vec<String> {
    let p = Path::new(path);
    let (Some(kind), Some(dir)) = (kind_of(p), p.parent()) else { return vec![path.to_string()] };
    let mut names: Vec<(String, String)> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter(|e| e.file_type().map(|t| t.is_file()).unwrap_or(false))
                .map(|e| e.path())
                .filter(|q| kind_of(q) == Some(kind))
                .map(|q| (q.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), q.to_string_lossy().into_owned()))
                .collect()
        })
        .unwrap_or_default();
    names.sort_by(|a, b| natural(&a.0, &b.0));
    let mut out: Vec<String> = names.into_iter().map(|(_, full)| full).collect();
    if !out.iter().any(|q| q == path) {
        out.push(path.to_string());
    }
    out
}

fn collect_audio(dir: &Path, depth: usize, out: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut items: Vec<PathBuf> = rd.flatten().map(|e| e.path()).collect();
    items.sort_by(|a, b| natural(&a.to_string_lossy(), &b.to_string_lossy()));
    for p in items {
        if p.is_dir() {
            if depth < 4 {
                collect_audio(&p, depth + 1, out);
            }
        } else if has_ext(&p, AUDIO_EXT) {
            out.push(p.to_string_lossy().into_owned());
        }
    }
}

/// Dropped files and folders -> the audio files in them (folders searched up to four levels down).
pub fn expand_audio(paths: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for s in paths {
        let p = PathBuf::from(&s);
        if p.is_dir() {
            collect_audio(&p, 0, &mut out);
        } else if has_ext(&p, AUDIO_EXT) {
            out.push(s);
        }
    }
    out
}

#[derive(Serialize, Default)]
pub struct AudioInfo {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: Option<f64>,
    pub codec: String,
    pub bitrate_kbps: Option<u32>,
}

/// Tags, length, codec and bitrate, read from FFmpeg's header dump.
pub fn audio_info(path: &str) -> Result<AudioInfo, String> {
    let out = command()
        .args(["-i", path])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Could not run FFmpeg: {e}"))?;
    let text = String::from_utf8_lossy(&out.stderr).into_owned();
    let mut info = AudioInfo::default();
    // Container-level tags are indented by four spaces, stream-level ones by six.
    let tag = Regex::new(r"(?m)^ {4}(\w+)[ \t]*:[ \t]*(.*?)[ \t]*\r?$").unwrap();
    for c in tag.captures_iter(&text) {
        let value = c[2].to_string();
        match c[1].to_ascii_lowercase().as_str() {
            "title" if info.title.is_empty() => info.title = value,
            "artist" if info.artist.is_empty() => info.artist = value,
            "album" if info.album.is_empty() => info.album = value,
            _ => {}
        }
    }
    let dur = Regex::new(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)").unwrap();
    info.duration = dur.captures(&text).and_then(|c| {
        Some(c[1].parse::<f64>().ok()? * 3600.0 + c[2].parse::<f64>().ok()? * 60.0 + c[3].parse::<f64>().ok()?)
    });
    info.codec = Regex::new(r"Audio: (\w+)").unwrap().captures(&text).map(|c| c[1].to_ascii_uppercase()).unwrap_or_default();
    info.bitrate_kbps = Regex::new(r"bitrate: (\d+) kb/s").unwrap().captures(&text).and_then(|c| c[1].parse().ok());
    if info.title.is_empty() {
        info.title = Path::new(path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    }
    Ok(info)
}

pub const SPEC_BANDS: usize = 64;
pub const SPEC_FPS: usize = 25;
const SR: usize = 44100;
const FFT_N: usize = 2048;
const HOP: usize = SR / SPEC_FPS; // 1764 samples = 40 ms

#[derive(Serialize)]
pub struct Analysis {
    /// Loudness per frame, 0-255 (base64).
    pub env: String,
    /// Spectrum per frame: SPEC_BANDS log-spaced bands from 40 Hz to 16 kHz, 0-255 (base64, frame after frame).
    pub spec: String,
    pub bands: usize,
    pub fps: usize,
}

/// In-place radix-2 FFT.
fn fft(re: &mut [f32], im: &mut [f32]) {
    let n = re.len();
    let mut j = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j ^= bit;
        if i < j {
            re.swap(i, j);
            im.swap(i, j);
        }
    }
    let mut len = 2;
    while len <= n {
        let ang = -2.0 * std::f32::consts::PI / len as f32;
        let (wr, wi) = (ang.cos(), ang.sin());
        for start in (0..n).step_by(len) {
            let (mut cr, mut ci) = (1.0f32, 0.0f32);
            for k in 0..len / 2 {
                let (a, b) = (start + k, start + k + len / 2);
                let (tr, ti) = (re[b] * cr - im[b] * ci, re[b] * ci + im[b] * cr);
                re[b] = re[a] - tr;
                im[b] = im[a] - ti;
                re[a] += tr;
                im[a] += ti;
                let nr = cr * wr - ci * wi;
                ci = cr * wi + ci * wr;
                cr = nr;
            }
        }
        len <<= 1;
    }
}

/// Band edges (in FFT bins) for the log-spaced spectrum bands.
fn band_edges() -> Vec<(f32, f32)> {
    let (lo, hi) = (40.0f32, 16000.0f32);
    (0..SPEC_BANDS)
        .map(|i| {
            let a = lo * (hi / lo).powf(i as f32 / SPEC_BANDS as f32);
            let b = lo * (hi / lo).powf((i + 1) as f32 / SPEC_BANDS as f32);
            let df = SR as f32 / FFT_N as f32;
            (a / df, b / df)
        })
        .collect()
}

/// Decode the file once and compute, per 40 ms frame, its loudness and a 64-band frequency spectrum.
/// Drives the waveform seek bar and the visualizers (the audio element itself is never tapped, which
/// avoids the cross-origin muting of Web Audio on the asset protocol).
pub fn audio_analyze(path: &str) -> Result<Analysis, String> {
    use base64::Engine;
    let mut child = command()
        .args(["-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", &SR.to_string(), "-f", "s16le", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not run FFmpeg: {e}"))?;
    let mut out = child.stdout.take().ok_or("No FFmpeg output")?;
    let window: Vec<f32> = (0..FFT_N).map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / FFT_N as f32).cos()).collect();
    let edges = band_edges();
    let mut samples: Vec<f32> = Vec::new();
    let mut spec: Vec<f32> = Vec::new(); // dB-mapped values 0..1
    let mut rms: Vec<f32> = Vec::new();
    let mut buf = vec![0u8; 1 << 16];
    let mut carry: Option<u8> = None;
    let (mut re, mut im) = (vec![0f32; FFT_N], vec![0f32; FFT_N]);
    loop {
        let n = out.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        let mut bytes: Vec<u8> = Vec::with_capacity(n + 1);
        if let Some(c) = carry.take() {
            bytes.push(c);
        }
        bytes.extend_from_slice(&buf[..n]);
        if bytes.len() % 2 == 1 {
            carry = bytes.pop();
        }
        samples.extend(bytes.chunks_exact(2).map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0));
        // One frame per HOP samples, analysed over the FFT_N samples that start at its beginning.
        while samples.len() >= FFT_N {
            for i in 0..FFT_N {
                re[i] = samples[i] * window[i];
                im[i] = 0.0;
            }
            fft(&mut re, &mut im);
            let mag: Vec<f32> = (0..FFT_N / 2).map(|k| (re[k] * re[k] + im[k] * im[k]).sqrt() / (FFT_N as f32 / 4.0)).collect();
            for (bi, (a, b)) in edges.iter().enumerate() {
                let (k0, k1) = (a.floor() as usize, (b.ceil() as usize).max(a.floor() as usize + 1));
                let m = (k0..=k1.min(FFT_N / 2 - 1)).map(|k| mag[k]).fold(0.0f32, f32::max);
                let f = (a + b) / 2.0 * (SR as f32 / FFT_N as f32);
                // dBFS with a +3 dB/octave tilt (pink-noise reference) so highs don't look empty.
                let db = 20.0 * m.max(1e-6).log10() + 3.0 * (f / 1000.0).log2();
                spec.push(((db + 80.0) / 80.0).clamp(0.0, 1.0));
                let _ = bi;
            }
            let hop = &samples[..HOP.min(samples.len())];
            rms.push((hop.iter().map(|v| v * v).sum::<f32>() / hop.len().max(1) as f32).sqrt());
            samples.drain(..HOP);
        }
    }
    let _ = child.wait();
    if rms.is_empty() {
        return Err("No audio could be decoded.".into());
    }
    let mut sorted = rms.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let top = sorted[((sorted.len() - 1) as f32 * 0.99) as usize].max(1e-4);
    let env: Vec<u8> = rms.iter().map(|v| (((*v / top).min(1.0)).powf(0.6) * 255.0) as u8).collect();
    let spec: Vec<u8> = spec.iter().map(|v| (v * 255.0) as u8).collect();
    let b64 = base64::engine::general_purpose::STANDARD;
    Ok(Analysis { env: b64.encode(env), spec: b64.encode(spec), bands: SPEC_BANDS, fps: SPEC_FPS })
}

static PENDING: std::sync::Mutex<Vec<(String, Vec<String>)>> = std::sync::Mutex::new(Vec::new());
static IMAGE_N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// What a viewer window (by label) was opened with, taken once when its page loads.
pub fn take_pending(label: &str) -> Option<Vec<String>> {
    let mut p = PENDING.lock().unwrap();
    let i = p.iter().position(|(l, _)| l == label)?;
    Some(p.remove(i).1)
}

pub fn is_viewer(label: &str) -> bool {
    label.starts_with("viewer-")
}

/// Is any viewer window still open (other than `except`)?
pub fn any_open(app: &AppHandle, except: Option<&str>) -> bool {
    app.webview_windows().keys().any(|l| is_viewer(l) && Some(l.as_str()) != except)
}

/// Show the viewer for these files. Audio and video each get one window that is reused; every image
/// gets its own window. Each type has its own taskbar button and icon (own AppUserModelID per type), separate from the editor.
pub fn open(app: &AppHandle, paths: Vec<String>) {
    let Some(first) = paths.first() else { return };
    match kind_of(Path::new(first)).unwrap_or("video") {
        "image" => {
            for p in paths.iter().filter(|p| kind_of(Path::new(p)) == Some("image")).take(8) {
                let n = IMAGE_N.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                open_in(app, format!("viewer-image-{n}"), "image", vec![p.clone()]);
            }
        }
        "audio" => open_in(app, "viewer-audio".into(), "audio", paths),
        // One editor window per file (opening the same file again brings its window forward).
        kind @ ("text" | "canvas") => {
            for p in paths.iter().filter(|p| kind_of(Path::new(p)) == Some(kind)).take(8) {
                use std::hash::{Hash, Hasher};
                let mut h = std::collections::hash_map::DefaultHasher::new();
                p.to_lowercase().hash(&mut h);
                open_in(app, format!("viewer-{kind}-{:x}", h.finish()), kind, vec![p.clone()]);
            }
        }
        _ => open_in(app, "viewer-video".into(), "video", vec![first.clone()]),
    }
}

// ---- window size: bigger defaults, and the last size the user left a viewer at is reused (like VLC)

/// Size (logical px, whole window) a viewer opens at when nothing was remembered. The video one is
/// ~1280x720 of picture plus the title and control bars, about a Twitch player on a 1080p screen.
fn default_size(kind: &str) -> (f64, f64) {
    match kind {
        "audio" => (960.0, 640.0),
        "image" | "canvas" => (1280.0, 800.0),
        "text" => (900.0, 700.0),
        _ => (1280.0, 810.0),
    }
}

fn size_file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("viewer-size.json"))
}

fn load_sizes(app: &AppHandle) -> std::collections::HashMap<String, (f64, f64)> {
    size_file(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

/// Remembered or default size for this kind, kept within 95% of the main screen.
fn start_size(app: &AppHandle, kind: &str) -> (f64, f64) {
    let (mut w, mut h) = load_sizes(app).get(kind).copied().unwrap_or_else(|| default_size(kind));
    if let Ok(Some(m)) = app.primary_monitor() {
        let sc = m.scale_factor().max(0.5);
        let (mw, mh) = (m.size().width as f64 / sc, m.size().height as f64 / sc);
        w = w.min(mw * 0.95);
        h = h.min(mh * 0.95);
    }
    (w.max(560.0), h.max(420.0))
}

static LAST_SIZE: std::sync::Mutex<Vec<(String, (f64, f64))>> = std::sync::Mutex::new(Vec::new());

fn kind_of_label(label: &str) -> &str {
    label.strip_prefix("viewer-").map(|r| r.split('-').next().unwrap_or(r)).unwrap_or("video")
}

/// Called for every viewer window event: remembers the normal (not maximized / fullscreen) size,
/// and writes it down when the window is closed.
pub fn track(window: &tauri::Window, event: &tauri::WindowEvent) {
    let kind = kind_of_label(window.label()).to_string();
    match event {
        tauri::WindowEvent::Resized(_) => {
            if window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
                return;
            }
            if let (Ok(sz), Ok(sc)) = (window.inner_size(), window.scale_factor()) {
                let v = (sz.width as f64 / sc, sz.height as f64 / sc);
                if v.0 < 200.0 || v.1 < 200.0 {
                    return;
                }
                let mut l = LAST_SIZE.lock().unwrap();
                l.retain(|(k, _)| k != &kind);
                l.push((kind, v));
            }
        }
        tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed => {
            let last = LAST_SIZE.lock().unwrap().iter().find(|(k, _)| k == &kind).map(|(_, v)| *v);
            let Some(v) = last else { return };
            let app = window.app_handle();
            let mut all = load_sizes(app);
            all.insert(kind, v);
            if let Some(p) = size_file(app) {
                if let Some(d) = p.parent() {
                    let _ = std::fs::create_dir_all(d);
                }
                let _ = std::fs::write(p, serde_json::to_string(&all).unwrap_or_default());
            }
        }
        _ => {}
    }
}

/// Let any process take the foreground. Called first thing in main(): the process Explorer just started
/// is allowed to, and without this Windows keeps a window that another instance shows behind the rest.
#[cfg(windows)]
pub fn allow_foreground() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY};
    unsafe {
        AllowSetForegroundWindow(ASFW_ANY);
    }
}

#[cfg(not(windows))]
pub fn allow_foreground() {}

/// Bring a window to the very front and focus it. Windows' foreground lock often leaves a window that was
/// opened by another instance (Explorer double-click) behind other windows, so this also uses the
/// "briefly topmost" trick, unless the user pinned the window on top already.
pub fn raise(w: &tauri::WebviewWindow) {
    let _ = w.show();
    let _ = w.unminimize();
    let pinned = w.is_always_on_top().unwrap_or(false);
    if !pinned {
        let _ = w.set_always_on_top(true);
    }
    let _ = w.set_focus();
    #[cfg(windows)]
    if let Ok(h) = w.hwnd() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{BringWindowToTop, SetForegroundWindow};
        unsafe {
            BringWindowToTop(h.0 as _);
            SetForegroundWindow(h.0 as _);
        }
    }
    if !pinned {
        let _ = w.set_always_on_top(false);
    }
}

fn open_in(app: &AppHandle, label: String, kind: &str, paths: Vec<String>) {
    if let Some(w) = app.get_webview_window(&label) {
        raise(&w);
        let _ = app.emit_to(label.as_str(), "viewer-open", paths);
        return;
    }
    PENDING.lock().unwrap().push((label.clone(), paths));
    let first_window = !any_open(app, None);
    let (w, h) = start_size(app, kind);
    let mut b = WebviewWindowBuilder::new(app, label.as_str(), WebviewUrl::App("viewer.html".into()))
        .title("dx.cap")
        .inner_size(w, h)
        .min_inner_size(560.0, 420.0)
        .decorations(false); // own title bar (viewer.html #titlebar) so it can hold the always-on-top pin
    if first_window {
        b = b.center(); // later windows get the system's cascading position
    }
    let built = b.build();
    // Each viewer type shows its own icon (the same one its files get in Explorer).
    if let Ok(win) = &built {
        if let Some(icon) = kind_icon(kind) {
            let _ = win.set_icon(icon);
        }
    }
    #[cfg(windows)]
    if let Ok(win) = built {
        // Own taskbar button per viewer type: windows of one type (video, image, audio, text, canvas) stack
        // together, and each type is separate from the others and from the editor. Done on the
        // main thread, where COM is initialised.
        let aumid = format!("dx.cap.viewer.{kind}");
        let _ = app.run_on_main_thread(move || {
            if let Ok(h) = win.hwnd() {
                set_aumid(h.0 as isize, &aumid);
            }
            raise(&win);
        });
    }
    #[cfg(not(windows))]
    let _ = built;
}

/// The window / taskbar icon for a viewer type.
fn kind_icon(kind: &str) -> Option<tauri::image::Image<'static>> {
    let bytes: &[u8] = match kind {
        "image" => include_bytes!("../assets/filetypes/image.png"),
        "audio" => include_bytes!("../assets/filetypes/audio.png"),
        "text" => include_bytes!("../assets/filetypes/text.png"),
        "canvas" => include_bytes!("../assets/filetypes/canvas.png"),
        _ => include_bytes!("../assets/filetypes/video.png"),
    };
    tauri::image::Image::from_bytes(bytes).ok()
}

#[cfg(windows)]
fn set_aumid(hwnd: isize, id: &str) {
    use windows::core::PWSTR;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Storage::EnhancedStorage::PKEY_AppUserModel_ID;
    use windows::Win32::System::Com::StructuredStorage::{
        PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
    };
    use windows::Win32::System::Variant::VT_LPWSTR;
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
    let mut w: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let Ok(store) = SHGetPropertyStoreForWindow::<IPropertyStore>(HWND(hwnd as *mut _)) else {
            return;
        };
                let pv = PROPVARIANT {
            Anonymous: PROPVARIANT_0 {
                Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
                    vt: VT_LPWSTR,
                    wReserved1: 0,
                    wReserved2: 0,
                    wReserved3: 0,
                    Anonymous: PROPVARIANT_0_0_0 { pwszVal: PWSTR(w.as_mut_ptr()) },
                }),
            },
        };
        let _ = store.SetValue(&PKEY_AppUserModel_ID, &pv);
        let _ = store.Commit();
        // PROPVARIANT's Drop would call PropVariantClear and CoTaskMemFree our Vec buffer
        // (heap corruption, instant crash), so it must never run.
        std::mem::forget(pv);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn natural_order() {
        assert_eq!(natural("track2.mp3", "track10.mp3"), Ordering::Less);
        assert_eq!(natural("B.png", "a.png"), Ordering::Greater);
        assert_eq!(natural("a01.png", "a1.png"), Ordering::Equal);
    }

    #[test]
    fn kinds() {
        assert_eq!(kind_of(Path::new("x.JPG")), Some("image"));
        assert_eq!(kind_of(Path::new("x.flac")), Some("audio"));
        assert_eq!(kind_of(Path::new("x.mkv")), Some("video"));
        assert_eq!(kind_of(Path::new("x.txt")), Some("text"));
        assert_eq!(kind_of(Path::new("x.DXCANVAS")), Some("canvas"));
        assert_eq!(kind_of(Path::new("x.pdf")), None);
        assert_eq!(kind_of(Path::new("x.ts")), Some("video"));
    }
}
