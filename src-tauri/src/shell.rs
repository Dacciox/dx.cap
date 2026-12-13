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
