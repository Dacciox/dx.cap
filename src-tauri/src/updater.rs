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
    pub size: u64,
    /// SHA-256 of the zip as GitHub reports it (empty when the release has none).
    pub sha256: String,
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
             @{{tag=$r.tag_name;url=$a.browser_download_url;size=$a.size;digest=$a.digest;notes=$r.body}} | ConvertTo-Json -Compress"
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
            sha256: v["digest"].as_str().unwrap_or("").trim_start_matches("sha256:").to_ascii_lowercase(),
            notes: v["notes"].as_str().unwrap_or("").to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A path for use inside a single-quoted PowerShell string (a user folder can be called O'Brien).
fn ps(p: &Path) -> String {
    p.display().to_string().replace('\'', "''")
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

fn progress(app: &AppHandle, phase: &str, pct: f64) {
    let _ = app.emit("update-progress", serde_json::json!({ "phase": phase, "pct": pct }));
}

#[tauri::command]
pub async fn update_install(app: AppHandle, url: String, size: u64, sha256: Option<String>) -> Result<(), String> {
    if !url_ok(&url) {
        return Err("Refusing to download from an unexpected address".into());
    }
    if crate::screenrec::is_active() {
        return Err("Stop the recording first, then update.".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("Could not find the app folder")?.to_path_buf();
    let work = std::env::temp_dir().join(format!("dxcap-update-{}", std::process::id()));
    let work2 = work.clone();
    let dir2 = dir.clone();
    let app2 = app.clone();
    let exe2 = exe.clone();
    let sha256 = sha256.unwrap_or_default().trim().to_ascii_lowercase();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = std::fs::remove_dir_all(&work2);
        std::fs::create_dir_all(&work2).map_err(|e| e.to_string())?;
        let zip = work2.join("update.zip");
        let out = work2.join("out");
        // Report the download by watching the file grow while PowerShell fetches it.
        let done = Arc::new(AtomicBool::new(false));
        let watcher = {
            let (done, zip, app) = (done.clone(), zip.clone(), app2.clone());
            std::thread::spawn(move || {
                while !done.load(Ordering::Relaxed) {
                    let got = std::fs::metadata(&zip).map(|m| m.len()).unwrap_or(0);
                    let pct = if size > 0 { (got as f64 / size as f64).min(1.0) } else { -1.0 };
                    progress(&app, "download", pct);
                    std::thread::sleep(std::time::Duration::from_millis(150));
                }
            })
        };
        progress(&app2, "download", 0.0);
        let r = powershell(&format!(
            "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; \
             Invoke-WebRequest -Uri '{url}' -OutFile '{}' -Headers @{{'User-Agent'='dxcap-updater'}}",
            ps(&zip)
        ))
        .map_err(|e| format!("Download failed ({e})"));
        done.store(true, Ordering::Relaxed);
        let _ = watcher.join();
        r?;
        progress(&app2, "installing", 1.0);
        // Check the download against the hash GitHub published for it, when there is one.
        if sha256.len() == 64 && sha256.chars().all(|c| c.is_ascii_hexdigit()) {
            let got = powershell(&format!("(Get-FileHash -Algorithm SHA256 -LiteralPath '{}').Hash", ps(&zip)))
                .map_err(|e| format!("Could not verify the download ({e})"))?;
            if !got.trim().eq_ignore_ascii_case(&sha256) {
                let _ = std::fs::remove_dir_all(&work2);
                return Err("The download didn't match its checksum, so it was not installed. Try again.".to_string());
            }
        }
        powershell(&format!(
            "$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
            ps(&zip),
            ps(&out)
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
    progress(&app, "restarting", 1.0);
    // Start the new copy once this process is gone (the single-instance lock would otherwise hand it over to us).
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let (p, pid) = (ps(&exe), std::process::id());
        let _ = Command::new("powershell")
            .args(["-NoProfile", "-WindowStyle", "Hidden", "-Command", &format!("Wait-Process -Id {pid} -Timeout 30 -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500; Start-Process -FilePath '{p}'")])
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
