//! "Open with dx.cap" / "Edit with dx.cap" in Explorer's right-click menu, plus the Open with / Default apps registration.
//! Written under HKCU (no admin) and pointing at wherever the exe lives now,
//! so it works for the portable build. Re-enable after moving the exe.
//! Video, image, audio, text and canvas files each get their own icon (embedded .ico files, written to %LOCALAPPDATA%\dxcap\icons).

#[allow(dead_code)] // used on Windows only
pub const VIDEO_EXT: &[&str] = &[
    "mp4", "mov", "mkv", "webm", "avi", "m4v", "ts", "mts", "m2ts", "flv", "wmv", "3gp",
];

#[allow(dead_code)] // used on Windows only
pub const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "bmp", "gif", "avif"];
#[allow(dead_code)] // used on Windows only
pub const AUDIO_EXT: &[&str] = &["mp3", "wav", "flac", "ogg", "oga", "opus", "m4a", "aac", "wma", "aiff"];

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

    /// "Edit with dx.cap" (videos): opens the editor. Verbs are listed in key-name order, hence the numbers.
    const VERB: &str = "ClipTrimmer2Edit";
    /// "Open with dx.cap" (images, audio, video): the built-in viewers (`--view`), listed above the editor entry.
    const VIEW_VERB: &str = "ClipTrimmer1Open";
    /// Names used by versions before 0.8.3: removed whenever the entries are written or cleared.
    const OLD_VERBS: [&str; 2] = ["ClipTrimmer", "ClipTrimmerView"];
    /// Before 0.15 every type shared this ProgID (one icon for all). Kept registered so an existing
    /// "default app" choice keeps working until the user picks dx.cap again; no longer offered in "Open with".
    const LEGACY_PROGID: &str = "dxcap.media";
    const CAPS: &str = r"Software\dxcap\Capabilities";

    /// Per-type icons (video / image / audio / text / canvas), embedded so the portable exe stays one file.
    const ICONS: [(&str, &[u8]); 5] = [
        ("video", include_bytes!("../assets/filetypes/video.ico")),
        ("image", include_bytes!("../assets/filetypes/image.ico")),
        ("audio", include_bytes!("../assets/filetypes/audio.ico")),
        ("text", include_bytes!("../assets/filetypes/text.ico")),
        ("canvas", include_bytes!("../assets/filetypes/canvas.ico")),
    ];

    fn kind_of(ext: &str) -> &'static str {
        if VIDEO_EXT.contains(&ext) {
            "video"
        } else if IMAGE_EXT.contains(&ext) {
            "image"
        } else if AUDIO_EXT.contains(&ext) {
            "audio"
        } else if crate::viewer::CANVAS_EXT.contains(&ext) {
            "canvas"
        } else {
            "text"
        }
    }

    fn progid(kind: &str) -> String {
        format!("dxcap.{kind}")
    }

    fn kind_label(kind: &str) -> &'static str {
        match kind {
            "video" => "dx.cap video",
            "image" => "dx.cap image",
            "audio" => "dx.cap audio",
            "canvas" => "dx.cap canvas",
            _ => "dx.cap text",
        }
    }

    /// Writes the icon files to %LOCALAPPDATA%\dxcap\icons (a fixed place, so the entries keep working when
    /// the portable exe is moved or updated) and returns the DefaultIcon value for each type.
    fn write_icons(exe: &str) -> std::collections::HashMap<&'static str, String> {
        let fallback = format!("\"{exe}\",0");
        let mut out = std::collections::HashMap::new();
        let dir = std::env::var_os("LOCALAPPDATA").map(|d| std::path::PathBuf::from(d).join("dxcap").join("icons"));
        for (kind, bytes) in ICONS {
            let value = dir
                .as_ref()
                .and_then(|d| {
                    std::fs::create_dir_all(d).ok()?;
                    let f = d.join(format!("{kind}.ico"));
                    if std::fs::read(&f).ok().as_deref() != Some(bytes) {
                        std::fs::write(&f, bytes).ok()?;
                    }
                    Some(f.to_string_lossy().into_owned())
                })
                .unwrap_or_else(|| fallback.clone());
            out.insert(kind, value);
        }
        out
    }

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

    fn view_key_path(ext: &str) -> String {
        format!(r"Software\Classes\SystemFileAssociations\.{ext}\shell\{VIEW_VERB}")
    }

    fn app_key_path(exe: &str) -> String {
        let name = std::path::Path::new(exe).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "dxcap.exe".into());
        format!(r"Software\Classes\Applications\{name}")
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

    /// Runs once after updating from a version that knew fewer file types (or one shared icon): if the right-click
    /// entries are on but the newest type is missing, write them without the user switching the toggle off and on.
    pub fn migrate() {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let on = hkcu.open_subkey(format!(r"{}\command", key_path("mp4"))).is_ok();
        let migrated = hkcu.open_subkey(format!(r"Software\Classes\{}\DefaultIcon", progid("canvas"))).is_ok();
        if on && !migrated {
            let _ = set(true);
        }
    }

    /// Opens Windows' Default apps page for dx.cap. Windows does not let a program change the user's
    /// default app itself (it is protected), so this is the one click that applies the per-type icons.
    pub fn open_default_apps() -> Result<(), String> {
        use std::os::windows::ffi::OsStrExt;
        let w = |s: &str| std::ffi::OsStr::new(s).encode_wide().chain(Some(0)).collect::<Vec<u16>>();
        let url = w("ms-settings:defaultapps?registeredAppUser=dx.cap");
        let verb = w("open");
        let rc = unsafe {
            windows_sys::Win32::UI::Shell::ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                url.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL,
            )
        } as isize;
        if rc <= 32 {
            return Err("Couldn't open Windows Settings. Open Settings > Apps > Default apps and search for dx.cap.".into());
        }
        Ok(())
    }

    pub fn set(enable: bool) -> Result<(), String> {
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let exe = exe()?;
        for ext in VIDEO_EXT.iter().chain(IMAGE_EXT).chain(AUDIO_EXT) {
            for v in OLD_VERBS {
                let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\SystemFileAssociations\.{ext}\shell\{v}"));
            }
        }
        set_viewers(&hkcu, &exe, enable)?;
        for ext in VIDEO_EXT {
            let path = key_path(ext);
            if enable {
                let (k, _) = hkcu.create_subkey(&path).map_err(|e| e.to_string())?;
                k.set_value("", &"Edit with dx.cap").map_err(|e| e.to_string())?;
                k.set_value("Icon", &format!("\"{exe}\",0")).map_err(|e| e.to_string())?;
                let (c, _) = k.create_subkey("command").map_err(|e| e.to_string())?;
                c.set_value("", &command_for(&exe)).map_err(|e| e.to_string())?;
            } else {
                let _ = hkcu.delete_subkey_all(&path);
            }
        }
        Ok(())
    }

    /// Right-click entries for the viewers, plus an "Applications" entry so dx.cap also shows up in
    /// Explorer's "Open with" list (and can be picked as the default app) for images, audio, video and text files.
    fn set_viewers(hkcu: &RegKey, exe: &str, enable: bool) -> Result<(), String> {
        let view_cmd = format!("\"{exe}\" --view \"%1\"");
        let exts: Vec<(&str, &str)> = IMAGE_EXT
            .iter()
            .map(|e| (*e, "Open with dx.cap"))
            .chain(AUDIO_EXT.iter().map(|e| (*e, "Open with dx.cap")))
            .chain(VIDEO_EXT.iter().map(|e| (*e, "Open with dx.cap")))
            .collect();
        // Right-click entries only for media. Text and canvas files just join the "Open with" list below, so dx.cap does not clutter every .txt menu.
        for (ext, label) in &exts {
            let path = view_key_path(ext);
            if enable {
                let (k, _) = hkcu.create_subkey(&path).map_err(|e| e.to_string())?;
                k.set_value("", label).map_err(|e| e.to_string())?;
                k.set_value("Icon", &format!("\"{exe}\",0")).map_err(|e| e.to_string())?;
                let (c, _) = k.create_subkey("command").map_err(|e| e.to_string())?;
                c.set_value("", &view_cmd).map_err(|e| e.to_string())?;
            } else {
                let _ = hkcu.delete_subkey_all(&path);
            }
        }
        let exts: Vec<(&str, &str)> = exts.into_iter().chain(crate::viewer::TEXT_EXT.iter().chain(crate::viewer::CANVAS_EXT).map(|e| (*e, "Open with dx.cap"))).collect();
        let app_path = app_key_path(exe);
        if enable {
            let (k, _) = hkcu.create_subkey(&app_path).map_err(|e| e.to_string())?;
            k.set_value("FriendlyAppName", &"dx.cap").map_err(|e| e.to_string())?;
            let (c, _) = k.create_subkey(r"shell\open\command").map_err(|e| e.to_string())?;
            c.set_value("", &view_cmd).map_err(|e| e.to_string())?;
            let (t, _) = k.create_subkey("SupportedTypes").map_err(|e| e.to_string())?;
            for (ext, _) in &exts {
                t.set_value(format!(".{ext}"), &"").map_err(|e| e.to_string())?;
            }
        } else {
            let _ = hkcu.delete_subkey_all(&app_path);
        }
        register_default_apps(hkcu, exe, &view_cmd, &exts, enable)?;
        Ok(())
    }

    /// Lets dx.cap appear in Windows' "Default apps" and in each file type's "Open with" list. Windows
    /// does not let a program make itself the default: the user picks it there (or via "Always use this app").
    fn register_default_apps(hkcu: &RegKey, exe: &str, view_cmd: &str, exts: &[(&str, &str)], enable: bool) -> Result<(), String> {
        let e = |x: std::io::Error| x.to_string();
        let kinds = ["video", "image", "audio", "text", "canvas"];
        let legacy_path = format!(r"Software\Classes\{LEGACY_PROGID}");
        if enable {
            let icons = write_icons(exe);
            // One ProgID per type, each with its own icon.
            for kind in kinds {
                let (p, _) = hkcu.create_subkey(format!(r"Software\Classes\{}", progid(kind))).map_err(e)?;
                p.set_value("", &kind_label(kind)).map_err(e)?;
                let (i, _) = p.create_subkey("DefaultIcon").map_err(e)?;
                let icon = icons.get(kind).cloned().unwrap_or_else(|| format!("\"{exe}\",0"));
                i.set_value("", &icon).map_err(e)?;
                let (c, _) = p.create_subkey(r"shell\open\command").map_err(e)?;
                c.set_value("", &view_cmd).map_err(e)?;
            }
            // Old shared ProgID: still registered (and still opens files), but not offered any more.
            let (p, _) = hkcu.create_subkey(&legacy_path).map_err(e)?;
            p.set_value("", &"dx.cap media").map_err(e)?;
            let (i, _) = p.create_subkey("DefaultIcon").map_err(e)?;
            i.set_value("", &format!("\"{exe}\",0")).map_err(e)?;
            let (c, _) = p.create_subkey(r"shell\open\command").map_err(e)?;
            c.set_value("", &view_cmd).map_err(e)?;
            let (caps, _) = hkcu.create_subkey(CAPS).map_err(e)?;
            caps.set_value("ApplicationName", &"dx.cap").map_err(e)?;
            caps.set_value("ApplicationDescription", &"Lightweight viewer and clip trimmer for images, audio, video and text").map_err(e)?;
            let (fa, _) = caps.create_subkey("FileAssociations").map_err(e)?;
            for (ext, _) in exts {
                fa.set_value(format!(".{ext}"), &progid(kind_of(ext))).map_err(e)?;
                let (w, _) = hkcu.create_subkey(format!(r"Software\Classes\.{ext}\OpenWithProgids")).map_err(e)?;
                w.set_value(progid(kind_of(ext)), &"").map_err(e)?;
                let _ = w.delete_value(LEGACY_PROGID);
            }
            let (ra, _) = hkcu.create_subkey(r"Software\RegisteredApplications").map_err(e)?;
            ra.set_value("dx.cap", &CAPS).map_err(e)?;
        } else {
            for kind in kinds {
                let _ = hkcu.delete_subkey_all(format!(r"Software\Classes\{}", progid(kind)));
            }
            let _ = hkcu.delete_subkey_all(&legacy_path);
            let _ = hkcu.delete_subkey_all(r"Software\dxcap");
            if let Some(d) = std::env::var_os("LOCALAPPDATA") {
                let _ = std::fs::remove_dir_all(std::path::PathBuf::from(d).join("dxcap").join("icons"));
            }
            if let Ok(ra) = hkcu.open_subkey_with_flags(r"Software\RegisteredApplications", winreg::enums::KEY_SET_VALUE) {
                let _ = ra.delete_value("dx.cap");
            }
            for (ext, _) in exts {
                if let Ok(w) = hkcu.open_subkey_with_flags(format!(r"Software\Classes\.{ext}\OpenWithProgids"), winreg::enums::KEY_SET_VALUE) {
                    for kind in kinds {
                        let _ = w.delete_value(progid(kind));
                    }
                    let _ = w.delete_value(LEGACY_PROGID);
                }
            }
        }
        // Tell Explorer the associations changed so the lists and icons refresh without signing out.
        unsafe {
            windows_sys::Win32::UI::Shell::SHChangeNotify(
                windows_sys::Win32::UI::Shell::SHCNE_ASSOCCHANGED as i32,
                windows_sys::Win32::UI::Shell::SHCNF_IDLIST,
                std::ptr::null(),
                std::ptr::null(),
            );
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
    pub fn migrate() {}
    pub fn open_default_apps() -> Result<(), String> {
        Err("Only available on Windows.".into())
    }
}

pub use imp::{migrate, open_default_apps, set, status};

/// The file after `--view` (opened in a built-in viewer instead of the editor).
pub fn view_arg(args: &[String]) -> Option<String> {
    let i = args.iter().skip(1).position(|a| a == "--view")? + 1;
    args.get(i + 1).filter(|a| std::path::Path::new(a.as_str()).is_file()).cloned()
}

/// First argument that looks like an existing file.
pub fn file_arg(args: &[String]) -> Option<String> {
    if view_arg(args).is_some() {
        return None;
    }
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
    let full = full.to_string_lossy();
    let plain = match full.strip_prefix(r"\\?\UNC\") {
        Some(share) => format!(r"\\{share}"), // a network drive
        None => full.trim_start_matches(r"\\?\").to_string(),
    };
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
