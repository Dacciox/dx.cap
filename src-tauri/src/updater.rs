//! In-app updates for the portable build: ask GitHub for the newest release, download its zip,
//! swap the exe (and ffmpeg.exe) next to the running one, and start the new version.
//! Windows renames a running exe happily, so the old file is moved to `*.old` and removed at the next start.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

const API: &str = "https://api.github.com/repos/Dacciox/dx.cap/releases/latest";
const DOWNLOAD_PREFIXES: [&str; 2] = ["https://github.com/Dacciox/dx.cap/releases/download/", "https://github.com/Dacciox/clip-trimmer/releases/download/"];

#[derive(Serialize)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    pub available: bool,
    pub url: String,
    /// Size of the download in bytes (0 when GitHub did not say), for the progress bar.
    pub size: u64,
    pub notes: String,
}

fn parse_ver(s: &str) -> Vec<u64> {
    s.trim()
        .trim_start_matches(['v', 'V'])
        .split(|c: char| !c.is_ascii_digit())
        .filter(|p| !p.is_empty())
        .map(|p| p.parse().unwrap_or(0))
        .collect()
}

fn is_newer(latest: &str, current: &str) -> bool {
    let (mut a, mut b) = (parse_ver(latest), parse_ver(current));
    let n = a.len().max(b.len());
    a.resize(n, 0);
    b.resize(n, 0);
    a > b
}

#[cfg(windows)]
fn powershell(script: &str) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("Could not start PowerShell: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        let line = err.lines().find(|l| !l.trim().is_empty()).unwrap_or("unknown error");
        return Err(line.trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg(not(windows))]
fn powershell(_script: &str) -> Result<String, String> {
    Err("Updating is only available on Windows".into())
}

#[tauri::command]
pub async fn update_check() -> Result<UpdateInfo, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let script = format!(
            "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; \
             $h=@{{'User-Agent'='dxcap-updater';'Accept'='application/vnd.github+json'}}; \
             $r=Invoke-RestMethod -Uri '{API}' -Headers $h -TimeoutSec 15; \
             $a=$r.assets | Where-Object {{ $_.name -like '*portable-win64.zip' }} | Select-Object -First 1; \
             @{{tag=$r.tag_name;url=$a.browser_download_url;size=$a.size;notes=$r.body}} | ConvertTo-Json -Compress"
        );
        let out = powershell(&script).map_err(|e| {
            if e.contains("404") || e.contains("Not Found") {
                "no public release found. The repo must be public (GitHub Settings > Danger Zone > Change visibility) and have a release".to_string()
            } else {
                format!("Could not reach GitHub ({e})")
            }
        })?;
        let v: serde_json::Value = serde_json::from_str(&out).map_err(|_| "Unexpected reply from GitHub".to_string())?;
        let latest = v["tag"].as_str().unwrap_or("").trim_start_matches('v').to_string();
        if latest.is_empty() {
            return Err("Could not read the latest version".into());
        }
        let url = v["url"].as_str().unwrap_or("").to_string();
        let current = env!("CARGO_PKG_VERSION").to_string();
        Ok(UpdateInfo {
            available: is_newer(&latest, &current) && url_ok(&url),
            current,
            latest,
            url,
            size: v["size"].as_u64().unwrap_or(0),
            notes: v["notes"].as_str().unwrap_or("").to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn url_ok(u: &str) -> bool {
    DOWNLOAD_PREFIXES.iter().any(|p| u.starts_with(p)) && !u.contains('\'')
}

/// Moves `target` aside to `target.old` and puts `new` in its place; undoes the move if the copy fails.
fn swap(target: &Path, new: &Path) -> Result<(), String> {
    let mut old = target.as_os_str().to_owned();
    old.push(".old");
    let old = PathBuf::from(old);
    let _ = std::fs::remove_file(&old);
    let had = target.exists();
    if had {
        std::fs::rename(target, &old).map_err(|e| format!("Could not replace {}: {e}", target.display()))?;
    }
    if let Err(e) = std::fs::copy(new, target) {
        if had {
            let _ = std::fs::rename(&old, target);
        }
        return Err(format!("Could not write {}: {e}", target.display()));
    }
    Ok(())
}

#[tauri::command]
pub async fn update_install(app: AppHandle, url: String, size: Option<u64>) -> Result<(), String> {
    if !url_ok(&url) {
        return Err("Refusing to download from an unexpected address".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("Could not find the app folder")?.to_path_buf();
    let work = std::env::temp_dir().join(format!("dxcap-update-{}", std::process::id()));
    let work2 = work.clone();
    let dir2 = dir.clone();
    let exe2 = exe.clone();
    let app2 = app.clone();
    let total = size.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || {
        let _ = std::fs::remove_dir_all(&work2);
        std::fs::create_dir_all(&work2).map_err(|e| e.to_string())?;
        let zip = work2.join("update.zip");
        let out = work2.join("out");
        // Report how much of the zip is on disk while PowerShell downloads it (it has no progress of its own here).
        let stop = Arc::new(AtomicBool::new(false));
        let poll = {
            let (stop, zip, app) = (stop.clone(), zip.clone(), app2.clone());
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    let done = std::fs::metadata(&zip).map(|m| m.len()).unwrap_or(0);
                    let _ = app.emit("update-progress", serde_json::json!({ "stage": "download", "done": done, "total": total }));
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
            })
        };
        let _ = app2.emit("update-progress", serde_json::json!({ "stage": "download", "done": 0, "total": total }));
        let dl = powershell(&format!(
            "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; \
             Invoke-WebRequest -Uri '{url}' -OutFile '{}' -Headers @{{'User-Agent'='dxcap-updater'}}",
            zip.display()
        ));
        stop.store(true, Ordering::Relaxed);
        let _ = poll.join();
        dl.map_err(|e| format!("Download failed ({e})"))?;
        let _ = app2.emit("update-progress", serde_json::json!({ "stage": "install" }));
        powershell(&format!(
            "$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
            zip.display(),
            out.display()
        ))
        .map_err(|e| format!("Could not unpack the update ({e})"))?;
        let new_exe = out.join("dxcap.exe");
        if !new_exe.exists() {
            return Err("The download didn't contain dxcap.exe".to_string());
        }
        // The app folder must be writable (not e.g. Program Files).
        let new_ff = out.join("ffmpeg.exe");
        if new_ff.exists() {
            let _ = swap(&dir2.join("ffmpeg.exe"), &new_ff); // best effort: an old ffmpeg still works
        }
        swap(&exe2, &new_exe)?;
        let _ = std::fs::remove_dir_all(&work2);
        Ok::<(), String>(())
    })
    .await
    .map_err(|e| e.to_string())??;
    let _ = std::fs::remove_dir_all(&work);
    let _ = app.emit("update-progress", serde_json::json!({ "stage": "restart" }));
    // Start the new copy once this process is gone (the single-instance lock would otherwise hand it over to us).
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let p = exe.display().to_string().replace('\'', "''");
        let _ = Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &format!("Start-Sleep -Seconds 2; Start-Process -FilePath '{p}'")])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
    app.exit(0);
    Ok(())
}

/// Removes the `.old` files a previous update left behind.
pub fn cleanup() {
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())) {
        for name in ["dxcap.exe.old", "ffmpeg.exe.old"] {
            let _ = std::fs::remove_file(dir.join(name));
        }
    }
}
