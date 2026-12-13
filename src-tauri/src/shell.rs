//! "Open with Clip Trimmer" in Explorer's right-click menu.
//! Written under HKCU (no admin) and pointing at wherever the exe lives now,
//! so it works for the portable build. Re-enable after moving the exe.

#[allow(dead_code)] // used on Windows only
pub const VIDEO_EXT: &[&str] = &[
    "mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "mts", "m2ts", "flv", "wmv", "3gp",
];

#[derive(serde::Serialize)]
pub struct MenuStatus {
    pub supported: bool,
    pub enabled: bool,
    /// Registered, but for an exe at a different path (app was moved).
    pub stale: bool,
}

#[cfg(windows)]
mod imp {
    use super::*;
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    const VERB: &str = "ClipTrimmer";

    fn key_path(ext: &str) -> String {
        format!(r"Software\Classes\SystemFileAssociations\.{ext}\shell\{VERB}")
    }

    fn exe() -> Result<String, String> {
        std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|e| e.to_string())
    }

    fn command_for(exe: &str) -> String {
        format!("\"{exe}\" \"%1\"")
    }

    pub fn status() -> MenuStatus {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let cmd: Option<String> = hkcu
            .open_subkey(format!(r"{}\command", key_path("mp4")))
            .and_then(|k| k.get_value(""))
            .ok();
        let current = exe().map(|e| command_for(&e)).unwrap_or_default();
        MenuStatus {
            supported: true,
            enabled: cmd.as_deref() == Some(current.as_str()),
            stale: cmd.is_some() && cmd.as_deref() != Some(current.as_str()),
        }
    }

    pub fn set(enable: bool) -> Result<(), String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let exe = exe()?;
        for ext in VIDEO_EXT {
            let path = key_path(ext);
            if enable {
                let (k, _) = hkcu.create_subkey(&path).map_err(|e| e.to_string())?;
                k.set_value("", &"Open with Clip Trimmer").map_err(|e| e.to_string())?;
                k.set_value("Icon", &format!("\"{exe}\",0")).map_err(|e| e.to_string())?;
                let (c, _) = k.create_subkey("command").map_err(|e| e.to_string())?;
                c.set_value("", &command_for(&exe)).map_err(|e| e.to_string())?;
            } else {
                let _ = hkcu.delete_subkey_all(&path);
            }
        }
        Ok(())
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;
    pub fn status() -> MenuStatus {
        MenuStatus { supported: false, enabled: false, stale: false }
    }
    pub fn set(_enable: bool) -> Result<(), String> {
        Err("Only available on Windows.".into())
    }
}

pub use imp::{set, status};

/// First argument that looks like an existing file.
pub fn file_arg(args: &[String]) -> Option<String> {
    args.iter()
        .skip(1)
        .find(|a| !a.starts_with('-') && std::path::Path::new(a).is_file())
        .cloned()
}

/// Move a file to the Recycle Bin (never a permanent delete without asking:
/// if the drive has no Recycle Bin, Windows shows its own warning first).
#[cfg(windows)]
pub fn recycle(path: &str) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::Shell::{
        SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, FO_DELETE,
        SHFILEOPSTRUCTW,
    };
    let full = std::fs::canonicalize(path).map_err(|e| e.to_string())?;
    // SHFileOperation wants a plain path (no \\?\ prefix), double-NUL terminated.
    let plain = full.to_string_lossy().trim_start_matches(r"\\?\").to_string();
    let mut from: Vec<u16> = std::ffi::OsStr::new(&plain).encode_wide().collect();
    from.extend([0, 0]);
    let mut op = SHFILEOPSTRUCTW {
        hwnd: std::ptr::null_mut(),
        wFunc: FO_DELETE,
        pFrom: from.as_ptr(),
        pTo: std::ptr::null(),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_WANTNUKEWARNING) as u16,
        fAnyOperationsAborted: 0,
        hNameMappings: std::ptr::null_mut(),
        lpszProgressTitle: std::ptr::null(),
    };
    let rc = unsafe { SHFileOperationW(&mut op) };
    if rc != 0 {
        return Err(format!("Windows couldn't move the file to the Recycle Bin (code {rc})."));
    }
    if op.fAnyOperationsAborted != 0 || std::path::Path::new(&plain).exists() {
        return Err("The original was kept.".into());
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn recycle(_path: &str) -> Result<(), String> {
    Err("Moving to the Recycle Bin only works on Windows.".into())
}
