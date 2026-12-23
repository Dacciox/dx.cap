//! Link downloads: yt-dlp (fetched next to the app on first use, like ffmpeg) saves the video or its audio
//! straight into the library folder, so the file shows up there like any other clip.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

const YTDLP_URL: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";

type Running = Arc<Mutex<HashMap<String, Arc<Mutex<Child>>>>>;
fn running() -> &'static Running {
    static R: OnceLock<Running> = OnceLock::new();
    R.get_or_init(|| Arc::new(Mutex::new(HashMap::new())))
}
fn cancelled() -> &'static Mutex<std::collections::HashSet<String>> {
    static C: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn ytdlp_path() -> PathBuf {
    let exe = if cfg!(windows) { "yt-dlp.exe" } else { "yt-dlp" };
    if let Ok(cur) = std::env::current_exe() {
        if let Some(dir) = cur.parent() {
            let p = dir.join(exe);
            if p.exists() {
                return p;
            }
            if cfg!(windows) {
                return p; // where it gets downloaded to
            }
        }
    }
    PathBuf::from(exe)
}

fn command(args: &[String]) -> Command {
    let mut c = Command::new(ytdlp_path());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    // Titles with non-ASCII characters otherwise come back in the console code page, not UTF-8.
    c.args(args).stdin(Stdio::null()).env("PYTHONUTF8", "1").env("PYTHONIOENCODING", "utf-8");
    c
}

#[cfg(windows)]
fn fetch_ytdlp() -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let dest = ytdlp_path();
    let tmp = dest.with_extension("part");
    let script = format!(
        "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; \
         Invoke-WebRequest -Uri '{YTDLP_URL}' -OutFile '{}' -Headers @{{'User-Agent'='dxcap'}}",
        tmp.display().to_string().replace('\'', "''") // a user folder can be called O'Brien
    );
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Could not start PowerShell: {e}"))?;
    if !out.status.success() {
        let _ = std::fs::remove_file(&tmp);
        return Err("Could not download the downloader (yt-dlp). Check your connection and that the app folder is writable.".into());
    }
    std::fs::rename(&tmp, &dest).map_err(|e| format!("Could not save yt-dlp next to the app: {e}"))?;
    Ok(())
}

#[cfg(not(windows))]
fn fetch_ytdlp() -> Result<(), String> {
    let _ = YTDLP_URL;
    Err("yt-dlp not found; install it and put it on PATH".into())
}

/// Makes sure yt-dlp exists, and refreshes it when it is more than a week old (sites change; old copies break).
fn ensure_ytdlp() -> Result<(), String> {
    let p = ytdlp_path();
    if !p.exists() && Command::new(&p).arg("--version").output().is_err() {
        return fetch_ytdlp();
    }
    let old = std::fs::metadata(&p)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .map(|d| d.as_secs() > 7 * 86400)
        .unwrap_or(false);
    if old {
        update_ytdlp();
    }
    Ok(())
}

/// `yt-dlp -U` replaces the exe in place; best effort.
fn update_ytdlp() {
    let _ = command(&["-U".to_string()]).output();
    // -U keeps the old mtime if nothing changed; touch it so we only check weekly.
    if let Ok(f) = std::fs::OpenOptions::new().write(true).open(ytdlp_path()) {
        let _ = f.set_modified(std::time::SystemTime::now());
    }
}

fn ok_url(u: &str) -> bool {
    (u.starts_with("http://") || u.starts_with("https://")) && !u.contains(char::is_whitespace)
}

#[derive(Serialize)]
pub struct LinkInfo {
    pub title: String,
    pub thumbnail: String,
    pub duration: f64,
    pub site: String,
}

#[tauri::command]
pub async fn dl_info(url: String) -> Result<LinkInfo, String> {
    if !ok_url(&url) {
        return Err("That doesn't look like a link".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        ensure_ytdlp()?;
        let args: Vec<String> = ["-J", "--no-playlist", "--no-warnings", "--skip-download", "--", &url].iter().map(|s| s.to_string()).collect();
        let out = command(&args).output().map_err(|e| format!("Couldn't start yt-dlp: {e}"))?;
        if !out.status.success() {
            return Err(last_error(&String::from_utf8_lossy(&out.stderr)));
        }
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|_| "Unexpected reply from yt-dlp".to_string())?;
        Ok(LinkInfo {
            title: v["title"].as_str().unwrap_or("").to_string(),
            thumbnail: v["thumbnail"].as_str().unwrap_or("").to_string(),
            duration: v["duration"].as_f64().unwrap_or(0.0),
            site: v["extractor_key"].as_str().or(v["extractor"].as_str()).unwrap_or("").to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn last_error(stderr: &str) -> String {
    let line = stderr.lines().rev().find(|l| l.contains("ERROR")).or_else(|| stderr.lines().rev().find(|l| !l.trim().is_empty()));
    let mut l = line.unwrap_or("Download failed").trim();
    l = l.rsplit("ERROR:").next().unwrap_or(l).trim();
    if l.starts_with('[') {
        l = l.split_once("] ").map(|x| x.1).unwrap_or(l); // "[youtube] "
    }
    if let Some((head, rest)) = l.split_once(": ") {
        if !head.contains(' ') && head.len() < 24 {
            l = rest; // "dQw4w9WgXcQ: message"
        }
    }
    l.trim().to_string()
}

/// "title.f137.mp4": the picture or the sound alone, before yt-dlp merges the two.
fn is_half(name: &str) -> bool {
    let mut it = name.rsplit('.');
    let id = it.nth(1).unwrap_or("");
    it.next().is_some() && id.len() > 1 && id.starts_with('f') && id[1..].starts_with(|c: char| c.is_ascii_digit())
}

/// Removes what a stopped or failed download left in `folder`: the unfinished pieces of the files it announced
/// (`dests`, names only). Other programs' unfinished downloads in the same folder are none of our business.
fn clean_partials(folder: &str, since: std::time::SystemTime, dests: &[String]) {
    let Ok(rd) = std::fs::read_dir(folder) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        let partial = dests.iter().any(|d| match name.strip_prefix(d.as_str()) {
            Some("") => is_half(&name),
            Some(rest) => rest.starts_with(".part") || rest.starts_with(".ytdl"),
            None => false,
        });
        let fresh = e.metadata().and_then(|m| m.modified()).map(|t| t >= since).unwrap_or(false);
        if partial && fresh {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

/// Newest finished media file in `folder` modified since `since` (ignores partial files).
fn newest_since(folder: &str, since: std::time::SystemTime) -> Option<String> {
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for e in std::fs::read_dir(folder).ok()?.flatten() {
        let name = e.file_name().to_string_lossy().to_ascii_lowercase();
        if name.ends_with(".part") || name.ends_with(".ytdl") || name.contains(".part-") || name.ends_with(".json") { continue; }
        let Ok(t) = e.metadata().and_then(|m| m.modified()) else { continue };
        if e.path().is_file() && t >= since && best.as_ref().map_or(true, |b| t > b.0) {
            best = Some((t, e.path()));
        }
    }
    best.map(|b| b.1.display().to_string())
}

fn num(s: &str) -> Option<f64> {
    s.trim().parse::<f64>().ok()
}

/// yt-dlp.exe unpacks itself and runs as a second process, and it starts FFmpeg: ending only the first one
/// would leave the download going, so on Windows the whole tree is ended.
fn kill_tree(c: &Mutex<Child>) {
    let mut c = c.lock().unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill").args(["/T", "/F", "/PID", &c.id().to_string()]).creation_flags(CREATE_NO_WINDOW).output();
    }
    let _ = c.kill();
}

#[tauri::command]
pub async fn dl_cancel(id: String) {
    cancelled().lock().unwrap().insert(id.clone());
    let child = running().lock().unwrap().get(&id).cloned();
    if let Some(c) = child {
        let _ = tauri::async_runtime::spawn_blocking(move || kill_tree(&c)).await;
    }
}

fn run_once(app: &AppHandle, id: &str, url: &str, folder: &str, audio: bool, height: u32, dests: &mut Vec<String>) -> Result<String, String> {
    if cancelled().lock().unwrap().remove(id) {
        return Err("cancelled".into());
    }
    let ff = crate::ffmpeg::ffmpeg_path();
    let mut args: Vec<String> = vec![
        "--no-playlist".into(), "--no-warnings".into(), "--newline".into(), "--windows-filenames".into(), "--no-mtime".into(),
        "-P".into(), folder.into(),
        "-o".into(), "%(title).120B.%(ext)s".into(),
        "--progress-template".into(), "download:DXP %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s".into(),
        "--print".into(), "after_move:DXF %(filepath)s".into(),
        "--no-simulate".into(),
        // `--print` implies `--quiet`, which also hides the progress lines and the [Merger] notices we parse.
        "--no-quiet".into(), "--progress".into(), "--encoding".into(), "utf-8".into(),
    ];
    if ff.is_absolute() {
        if let Some(d) = ff.parent() {
            args.push("--ffmpeg-location".into());
            args.push(d.display().to_string());
        }
    }
    if audio {
        args.extend(["-x", "--audio-format", "mp3", "--audio-quality", "0"].map(String::from));
    } else {
        let f = if height > 0 { format!("bv*[height<={height}]+ba/b[height<={height}]/b") } else { "bv*+ba/b".to_string() };
        // Prefer H.264/AAC so the clip plays and trims everywhere (Discord included).
        args.extend(["-f".to_string(), f, "-S".to_string(), "vcodec:h264,acodec:aac".to_string(), "--merge-output-format".to_string(), "mp4".to_string()]);
    }
    args.push("--".into());
    args.push(url.into());
    let mut cmd = command(&args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("Couldn't start yt-dlp: {e}"))?;
    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let err_thread = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut stderr, &mut s);
        s
    });
    let child = Arc::new(Mutex::new(child));
    running().lock().unwrap().insert(id.to_string(), child.clone());
    // Cancelled while yt-dlp was still being fetched/updated: stop right away instead of downloading it all.
    if cancelled().lock().unwrap().contains(id) {
        kill_tree(&child);
    }
    let started = std::time::SystemTime::now() - std::time::Duration::from_secs(2);
    let mut path = String::new();
    let mut phase = "download";
    let mut files = 0;
    let mut reader = BufReader::new(stdout);
    let mut buf: Vec<u8> = Vec::new();
    // Read raw bytes: a single non-UTF-8 line must not end the loop early (that lost the file path and
    // made a finished download look failed).
    while matches!(reader.read_until(b'\n', &mut buf), Ok(n) if n > 0) {
        let line = String::from_utf8_lossy(&buf).trim_end_matches(['\r', '\n']).to_string();
        buf.clear();
        if let Some(rest) = line.strip_prefix("DXP ") {
            let p: Vec<&str> = rest.split_whitespace().collect();
            if p.len() >= 5 {
                let got = num(p[0]).unwrap_or(0.0);
                let total = num(p[1]).or(num(p[2])).unwrap_or(0.0);
                let pct = if total > 0.0 { (got / total).min(1.0) } else { -1.0 };
                let _ = app.emit("dl-progress", serde_json::json!({ "id": id, "phase": phase, "pct": pct, "speed": num(p[3]), "eta": num(p[4]), "total": total, "part": files }));
            }
        } else if let Some(p) = line.strip_prefix("DXF ") {
            path = p.trim().to_string();
        } else if line.starts_with("[Merger]") || line.starts_with("[ExtractAudio]") || line.starts_with("[VideoConvertor]") {
            phase = "finishing";
            let _ = app.emit("dl-progress", serde_json::json!({ "id": id, "phase": phase, "pct": 1.0 }));
        } else if let Some(p) = line.strip_prefix("[download] Destination:") {
            files += 1;
            if let Some(n) = p.trim().rsplit(['/', '\\']).next().filter(|n| !n.is_empty()) {
                dests.push(n.to_string());
            }
        }
    }
    let status = child.lock().unwrap().wait();
    running().lock().unwrap().remove(id);
    let err = err_thread.join().unwrap_or_default();
    if cancelled().lock().unwrap().remove(id) {
        return Err("cancelled".into());
    }
    match status {
        Ok(s) if s.success() && !path.is_empty() => Ok(path),
        // Finished fine but the path line was missed: use the newest file this run wrote.
        Ok(s) if s.success() => newest_since(folder, started).ok_or_else(|| last_error(&err)),
        _ => Err(last_error(&err)),
    }
}

/// Starts a download; progress arrives as `dl-progress`, the end as `dl-done` / `dl-error` events.
/// `height` 0 = best available. The frontend queues jobs, so one runs at a time.
#[tauri::command]
pub async fn dl_start(app: AppHandle, id: String, url: String, folder: String, audio: bool, height: u32) -> Result<(), String> {
    if !ok_url(&url) {
        return Err("That doesn't look like a link".into());
    }
    if !std::path::Path::new(&folder).is_dir() {
        return Err("Pick a library folder first".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _ = app.emit("dl-progress", serde_json::json!({ "id": id, "phase": "prepare", "pct": -1.0 }));
        let started = std::time::SystemTime::now() - std::time::Duration::from_secs(2);
        let mut dests = Vec::new();
        let r = ensure_ytdlp().and_then(|_| match run_once(&app, &id, &url, &folder, audio, height, &mut dests) {
            // Sites change often; an out-of-date yt-dlp is the usual cause of a failure, so update once and retry.
            Err(e) if e != "cancelled" => {
                update_ytdlp();
                run_once(&app, &id, &url, &folder, audio, height, &mut dests)
            }
            other => other,
        });
        match r {
            Ok(path) => {
                let _ = app.emit("dl-done", serde_json::json!({ "id": id, "path": path }));
            }
            Err(e) => {
                clean_partials(&folder, started, &dests);
                let _ = app.emit("dl-error", serde_json::json!({ "id": id, "error": e }));
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleans_only_its_own_pieces() {
        let dir = std::env::temp_dir().join(format!("dxcap-dl-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let ours = ["a.f137.mp4", "a.f140.m4a.part", "a.f140.m4a.ytdl", "a.f140.m4a.part-Frag3"];
        let others = ["movie.mkv.part", "a.mp4", "b.final.mp4"];
        for n in ours.iter().chain(&others) {
            std::fs::write(dir.join(n), "x").unwrap();
        }
        let dests: Vec<String> = ["a.f137.mp4", "a.f140.m4a", "a.mp4", "b.final.mp4"].map(String::from).to_vec();
        clean_partials(dir.to_str().unwrap(), std::time::SystemTime::UNIX_EPOCH, &dests);
        for n in ours {
            assert!(!dir.join(n).exists(), "{n}");
        }
        for n in others {
            assert!(dir.join(n).exists(), "{n}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
