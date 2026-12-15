//! In-app updates for the portable build: ask GitHub for the newest release, download its zip,
//! swap the exe (and ffmpeg.exe) next to the running one, and start the new version.
//! Windows renames a running exe happily, so the old file is moved to `*.old` and removed at the next start.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::AppHandle;

// Releases come from this repo. While it is private, a read-only GitHub token (Contents: Read) saved in Settings
// is needed; the token is only ever sent to api.github.com and never stored in the exe.
const API: &str = "https://api.github.com/repos/Dacciox/clip-trimmer/releases/latest";
const ASSET_PREFIX: &str = "https://api.github.com/repos/Dacciox/clip-trimmer/releases/assets/";
const DOWNLOAD_PREFIX: &str = "https://github.com/Dacciox/clip-trimmer/releases/download/";

#[derive(Serialize)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: String,
    pub available: bool,
    pub url: String,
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
fn powershell(script: &str, token: &str) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .env("DXCAP_TOKEN", token)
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
fn powershell(_script: &str, _token: &str) -> Result<String, String> {
    Err("Updating is only available on Windows".into())
}

#[tauri::command]
pub async fn update_check(token: Option<String>) -> Result<UpdateInfo, String> {
    let token = token.unwrap_or_default().trim().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let script = format!(
            "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; \
             $h=@{{'User-Agent'='dxcap-updater';'Accept'='application/vnd.github+json'}}; \
             if($env:DXCAP_TOKEN){{$h['Authorization']='Bearer '+$env:DXCAP_TOKEN}}; \
             $r=Invoke-RestMethod -Uri '{API}' -Headers $h -TimeoutSec 15; \
             $a=$r.assets | Where-Object {{ $_.name -like '*portable-win64.zip' }} | Select-Object -First 1; \
             @{{tag=$r.tag_name;api=$a.url;url=$a.browser_download_url;notes=$r.body}} | ConvertTo-Json -Compress"
        );
        let out = powershell(&script, &token).map_err(|e| {
            if e.contains("404") || e.contains("401") || e.contains("403") {
                if token.is_empty() {
                    "the repo is private: add a GitHub token in Settings".to_string()
                } else {
                    "GitHub refused the token: check it has Contents: Read on clip-trimmer and hasn't expired".to_string()
                }
            } else {
                format!("Could not reach GitHub ({e})")
            }
        })?;
        let v: serde_json::Value = serde_json::from_str(&out).map_err(|_| "Unexpected reply from GitHub".to_string())?;
        let latest = v["tag"].as_str().unwrap_or("").trim_start_matches('v').to_string();
        if latest.is_empty() {
            return Err("Could not read the latest version".into());
        }
        // Private repos can only serve assets through the API url, with the token.
        let url = if token.is_empty() { v["url"].as_str() } else { v["api"].as_str() }.unwrap_or("").to_string();
        let current = env!("CARGO_PKG_VERSION").to_string();
        Ok(UpdateInfo {
            available: is_newer(&latest, &current) && url_ok(&url),
            current,
            latest,
            url,
            notes: v["notes"].as_str().unwrap_or("").to_string(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

fn url_ok(u: &str) -> bool {
    (u.starts_with(ASSET_PREFIX) || u.starts_with(DOWNLOAD_PREFIX)) && !u.contains('\'')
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
pub async fn update_install(app: AppHandle, url: String, token: Option<String>) -> Result<(), String> {
    let token = token.unwrap_or_default().trim().to_string();
    if !url_ok(&url) {
        return Err("Refusing to download from an unexpected address".into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("Could not find the app folder")?.to_path_buf();
    let work = std::env::temp_dir().join(format!("dxcap-update-{}", std::process::id()));
    let work2 = work.clone();
    let dir2 = dir.clone();
    let exe2 = exe.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = std::fs::remove_dir_all(&work2);
        std::fs::create_dir_all(&work2).map_err(|e| e.to_string())?;
        let zip = work2.join("update.zip");
        let out = work2.join("out");
        powershell(&format!(
            "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; \
             Invoke-WebRequest -Uri '{url}' -OutFile '{}' -Headers @{{'User-Agent'='dxcap-updater'}}; \
             Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
            zip.display(),
            zip.display(),
            out.display()
        ), &token)
        .map_err(|e| format!("Download failed ({e})"))?;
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
