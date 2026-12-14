//! Built-in viewers: one extra window (`viewer.html`) that shows an image, plays audio or plays a video.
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

fn has_ext(p: &Path, list: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| list.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// "image", "audio" or "video" for the files the viewers can open.
pub fn kind_of(p: &Path) -> Option<&'static str> {
    if has_ext(p, IMAGE_EXT) {
        Some("image")
    } else if has_ext(p, AUDIO_EXT) {
        Some("audio")
    } else if has_ext(p, VIDEO_EXT) {
        Some("video")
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

/// Loudness over time, one byte (0-255) per 40 ms. Drives the waveform seek bar and the visualizer.
pub fn audio_env(path: &str) -> Result<Vec<u8>, String> {
    let mut child = command()
        .args(["-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Could not run FFmpeg: {e}"))?;
    let mut bytes = Vec::new();
    if let Some(mut so) = child.stdout.take() {
        let _ = so.read_to_end(&mut bytes);
    }
    let _ = child.wait();
    const WIN: usize = 320; // 40 ms at 8 kHz
    let mut rms: Vec<f32> = bytes
        .chunks(WIN * 2)
        .map(|c| {
            let n = (c.len() / 2).max(1) as f32;
            let sum: f32 = c.chunks_exact(2).map(|s| { let v = i16::from_le_bytes([s[0], s[1]]) as f32; v * v }).sum();
            (sum / n).sqrt()
        })
        .collect();
    if rms.is_empty() {
        return Err("No audio could be decoded.".into());
    }
    let mut sorted = rms.clone();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let top = sorted[((sorted.len() - 1) as f32 * 0.99) as usize].max(1.0);
    for v in rms.iter_mut() {
        *v = ((*v / top).min(1.0)).powf(0.6);
    }
    Ok(rms.into_iter().map(|v| (v * 255.0) as u8).collect())
}

static PENDING: std::sync::Mutex<Option<Vec<String>>> = std::sync::Mutex::new(None);

/// What the viewer window was opened with (taken once when its page loads).
pub fn take_pending() -> Option<Vec<String>> {
    PENDING.lock().unwrap().take()
}

/// Show the viewer window for these files, creating it when needed. Several audio files become a playlist.
pub fn open(app: &AppHandle, paths: Vec<String>) {
    let Some(first) = paths.first() else { return };
    let kind = kind_of(Path::new(first)).unwrap_or("video");
    *PENDING.lock().unwrap() = Some(paths.clone());
    if let Some(w) = app.get_webview_window("viewer") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        let _ = app.emit_to("viewer", "viewer-open", paths);
        return;
    }
    let (w, h) = match kind {
        "audio" => (960.0, 640.0),
        "image" => (1100.0, 760.0),
        _ => (1100.0, 700.0),
    };
    let _ = WebviewWindowBuilder::new(app, "viewer", WebviewUrl::App("viewer.html".into()))
        .title("dx.cap")
        .inner_size(w, h)
        .min_inner_size(560.0, 420.0)
        .center()
        .build();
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
        assert_eq!(kind_of(Path::new("x.txt")), None);
    }
}
