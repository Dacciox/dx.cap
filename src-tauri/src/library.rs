//! Clip library on the start screen: list the videos under a folder and make
//! small cached thumbnails for them.

use crate::ffmpeg::{command, hash};
use regex::Regex;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::UNIX_EPOCH;

pub const VIDEO_EXT: &[&str] = &["mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "mts", "m2ts", "flv", "wmv", "3gp"];
pub const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp"];
pub const AUDIO_EXT: &[&str] = &["mp3", "wav", "flac", "ogg", "oga", "opus", "m4a", "aac", "wma", "aiff"];
pub const DOC_EXT: &[&str] = &[
    "txt", "md", "log", "srt", "csv", "json", "canvas", "dxcanvas", "pdf", "doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "ppt", "pptx", "epub",
];
const MAX_DEPTH: usize = 8;
const MAX_FILES: usize = 3000;

#[derive(Debug, Serialize)]
pub struct Entry {
    pub path: String,
    pub name: String,
    /// Subfolder relative to the library root ("" for the root itself).
    pub folder: String,
    /// "video", "image", "audio" or "doc".
    pub kind: &'static str,
    pub size_bytes: u64,
    /// Modified time, ms since the epoch.
    pub mtime: f64,
}

fn mtime_ms(md: &std::fs::Metadata) -> f64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

pub fn is_image(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| IMAGE_EXT.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn has_ext(p: &Path, list: &[&str]) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| list.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

pub fn is_audio(p: &Path) -> bool {
    has_ext(p, AUDIO_EXT)
}

fn kind_of(p: &Path) -> Option<&'static str> {
    if has_ext(p, VIDEO_EXT) {
        Some("video")
    } else if is_image(p) {
        Some("image")
    } else if is_audio(p) {
        Some("audio")
    } else if has_ext(p, DOC_EXT) {
        Some("doc")
    } else {
        None
    }
}

/// `.ts` and `.mts` are also TypeScript code. A small one counts as a video only when it looks like a transport
/// stream inside: every 188 (or 192) byte packet starts with the same mark.
fn is_code(p: &Path, size: u64) -> bool {
    if size > 1_000_000 || !has_ext(p, &["ts", "mts"]) {
        return false;
    }
    let mut b = Vec::new();
    let read = std::fs::File::open(p).and_then(|f| std::io::Read::read_to_end(&mut std::io::Read::take(f, 200), &mut b));
    let mark = |i: usize| b.get(i) == Some(&0x47);
    read.is_ok() && !(mark(0) && mark(188)) && !(mark(4) && mark(196))
}

/// All videos under `root` (subfolders included), newest first.
pub fn list(root: &str) -> Result<Vec<Entry>, String> {
    let root = PathBuf::from(root);
    if !root.is_dir() {
        return Err(format!("Folder not found: {}", root.display()));
    }
    let mut out = Vec::new();
    let mut stack = vec![(root.clone(), 0usize)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if depth < MAX_DEPTH && !name.starts_with('.') && !name.starts_with('$') {
                    stack.push((p, depth + 1));
                }
            } else if ft.is_file() && kind_of(&p).is_some() && !name.contains("cliptrim-") {
                let Ok(md) = e.metadata() else { continue };
                if is_code(&p, md.len()) {
                    continue;
                }
                let folder = p
                    .parent()
                    .and_then(|d| d.strip_prefix(&root).ok())
                    .map(|d| d.to_string_lossy().into_owned())
                    .unwrap_or_default();
                out.push(Entry { path: p.to_string_lossy().into_owned(), name, folder, kind: kind_of(&p).unwrap_or("video"), size_bytes: md.len(), mtime: mtime_ms(&md) });
            }
        }
    }
    out.sort_by(|a, b| b.mtime.total_cmp(&a.mtime));
    out.truncate(MAX_FILES);
    Ok(out)
}

#[derive(Debug, Serialize)]
pub struct Thumb {
    /// JPEG path, or None when no frame could be decoded.
    pub path: Option<String>,
    pub duration: Option<f64>,
}

fn parse_duration(text: &str) -> Option<f64> {
    let re = Regex::new(r"Duration: (\d+):(\d+):(\d+(?:\.\d+)?)").unwrap();
    let c = re.captures(text)?;
    let h: f64 = c[1].parse().ok()?;
    let m: f64 = c[2].parse().ok()?;
    let s: f64 = c[3].parse().ok()?;
    Some(h * 3600.0 + m * 60.0 + s)
}

pub fn cache_dir() -> PathBuf {
    std::env::temp_dir().join("cliptrim-thumbs")
}

fn thumb_key(path: &str, md: &std::fs::Metadata) -> String {
    format!("{:x}", hash(&format!("{path}|{}|{}", md.len(), mtime_ms(md))))
}

/// Deletes cached thumbnails created more than 30 days ago (the cache lives in %TEMP% and otherwise only grows).
pub fn prune_cache() {
    let Ok(rd) = std::fs::read_dir(cache_dir()) else { return };
    let limit = std::time::Duration::from_secs(30 * 86400);
    for e in rd.flatten() {
        let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|d| d > limit);
        if old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// After a rename, move the cached thumbnail along so it doesn't get rebuilt.
pub fn move_thumb(old: &str, new: &str) {
    let Ok(md) = std::fs::metadata(new) else { return };
    let dir = cache_dir();
    let (a, b) = (thumb_key(old, &md), thumb_key(new, &md));
    for ext in ["jpg", "txt"] {
        let _ = std::fs::rename(dir.join(format!("{a}.{ext}")), dir.join(format!("{b}.{ext}")));
    }
}

/// A 320px-wide frame from about one second in, cached by path + size + mtime.
pub fn thumbnail(path: &str) -> Result<Thumb, String> {
    let md = std::fs::metadata(path).map_err(|e| e.to_string())?;
    let dir = cache_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let key = thumb_key(path, &md);
    let jpg = dir.join(format!("{key}.jpg"));
    let info = dir.join(format!("{key}.txt"));
    if info.exists() {
        let duration = std::fs::read_to_string(&info).ok().and_then(|s| s.trim().parse().ok());
        return Ok(Thumb { path: jpg.exists().then(|| jpg.to_string_lossy().into_owned()), duration });
    }
    let mut duration = None;
    let starts: &[&str] = if is_image(Path::new(path)) || is_audio(Path::new(path)) { &["0"] } else { &["1", "0"] };
    for &ss in starts {
        let out = command()
            .args(["-y", "-v", "info", "-ss", ss, "-i", path, "-frames:v", "1", "-vf", "scale=320:-2", "-q:v", "5"])
            .arg(&jpg)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .map_err(|e| format!("Could not run FFmpeg: {e}"))?;
        duration = duration.or_else(|| parse_duration(&String::from_utf8_lossy(&out.stderr)));
        if jpg.exists() && std::fs::metadata(&jpg).map(|m| m.len() > 0).unwrap_or(false) {
            break;
        }
        let _ = std::fs::remove_file(&jpg);
    }
    let _ = std::fs::write(&info, duration.map(|d| d.to_string()).unwrap_or_default());
    Ok(Thumb { path: jpg.exists().then(|| jpg.to_string_lossy().into_owned()), duration })
}

/// The first few lines of a text file, for the card preview.
pub fn text_preview(path: &str) -> Result<String, String> {
    use std::io::Read;
    let mut buf = vec![0u8; 4096];
    let n = std::fs::File::open(path).and_then(|mut f| f.read(&mut buf)).map_err(|e| e.to_string())?;
    buf.truncate(n);
    let text = String::from_utf8_lossy(&buf);
    let text = text.trim_start_matches('\u{feff}');
    Ok(text
        .lines()
        .map(|l| l.trim_end().chars().take(48).collect::<String>())
        .filter(|l| !l.is_empty())
        .take(9)
        .collect::<Vec<_>>()
        .join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_videos_newest_first() {
        let root = std::env::temp_dir().join(format!("cliptrim-libtest-{}", std::process::id()));
        let sub = root.join("Game A");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(root.join("old.mp4"), b"x").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(sub.join("new.MKV"), b"xx").unwrap();
        std::fs::write(root.join("notes.txt"), b"x").unwrap();
        std::fs::write(sub.join("shot.PNG"), b"x").unwrap();
        let l = list(root.to_str().unwrap()).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
        let mut names: Vec<_> = l.iter().map(|e| e.name.as_str()).collect();
        names.sort();
        assert_eq!(names, ["new.MKV", "notes.txt", "old.mp4", "shot.PNG"]);
        assert_eq!(l.iter().find(|e| e.name == "notes.txt").unwrap().kind, "doc");
        assert_eq!(l.iter().find(|e| e.name == "shot.PNG").unwrap().kind, "image");
        assert_eq!(l.iter().find(|e| e.name == "new.MKV").unwrap().folder, "Game A");
        assert_eq!(l.iter().find(|e| e.name == "old.mp4").unwrap().folder, "");
    }

    #[test]
    #[ignore]
    fn real_thumbnail() {
        let src = std::env::temp_dir().join("cliptrim-thumbsrc.mp4");
        let st = command().args(["-y", "-f", "lavfi", "-i", "testsrc=size=1280x720:rate=30:duration=3", "-pix_fmt", "yuv420p"]).arg(&src).status().unwrap();
        assert!(st.success());
        let t = thumbnail(src.to_str().unwrap()).unwrap();
        assert!(t.path.is_some());
        assert!((t.duration.unwrap() - 3.0).abs() < 0.1);
        let t2 = thumbnail(src.to_str().unwrap()).unwrap(); // cached
        assert_eq!(t.path, t2.path);
        println!("{:?}", t2);
    }

    #[test]
    fn text_preview_lines() {
        let p = std::env::temp_dir().join("cliptrim-txtprev.txt");
        std::fs::write(&p, "\u{feff}hello\n\n  world  \n").unwrap();
        assert_eq!(text_preview(p.to_str().unwrap()).unwrap(), "hello\n  world");
        std::fs::remove_file(&p).unwrap();
    }

    #[test]
    fn duration_parse() {
        assert_eq!(parse_duration("  Duration: 00:01:02.50, start"), Some(62.5));
    }
}

#[cfg(test)]
mod code_tests {
    use super::*;

    #[test]
    fn typescript_is_not_a_video() {
        let dir = std::env::temp_dir().join(format!("dxcap-lib-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let stream = |first: usize, step: usize| (0..step * 3).map(|i| if i % step == first { 0x47 } else { 0 }).collect::<Vec<u8>>();
        std::fs::write(dir.join("code.ts"), "Get".repeat(200)).unwrap();
        std::fs::write(dir.join("empty.mts"), "").unwrap();
        std::fs::write(dir.join("clip.ts"), stream(0, 188)).unwrap();
        std::fs::write(dir.join("camera.mts"), stream(4, 192)).unwrap();
        std::fs::write(dir.join("clip.mp4"), "x").unwrap();
        let mut names: Vec<String> = list(dir.to_str().unwrap()).unwrap().into_iter().map(|e| e.name).collect();
        names.sort();
        assert_eq!(names, ["camera.mts", "clip.mp4", "clip.ts"]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
