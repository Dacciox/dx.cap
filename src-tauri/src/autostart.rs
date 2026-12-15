//! Launch at Windows login (per-user Run key), starting minimized to the tray.

pub const FLAG: &str = "--autostart";

pub fn is_autostart(args: &[String]) -> bool {
    args.iter().skip(1).any(|a| a == FLAG)
}

#[cfg(windows)]
const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const VALUE: &str = "dx.cap";

#[derive(serde::Serialize)]
pub struct Status {
    pub supported: bool,
    pub enabled: bool,
    /// Registered, but for an exe at a different path (app was moved).
    pub stale: bool,
}

#[cfg(windows)]
fn command() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(format!("\"{}\" {FLAG}", exe.to_string_lossy()))
}

#[cfg(windows)]
pub fn status() -> Status {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let cur: Option<String> = RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey(RUN_KEY)
        .and_then(|k| k.get_value(VALUE))
        .ok();
    let stale = match (&cur, command()) {
        (Some(c), Ok(want)) => !c.eq_ignore_ascii_case(&want),
        _ => false,
    };
    Status { supported: true, enabled: cur.is_some(), stale }
}

#[cfg(windows)]
pub fn set(enable: bool) -> Result<(), String> {
    use winreg::{enums::{HKEY_CURRENT_USER, KEY_SET_VALUE}, RegKey};
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if enable {
        let (k, _) = hkcu.create_subkey_with_flags(RUN_KEY, KEY_SET_VALUE).map_err(|e| e.to_string())?;
        k.set_value(VALUE, &command()?).map_err(|e| e.to_string())
    } else {
        match hkcu.open_subkey_with_flags(RUN_KEY, KEY_SET_VALUE) {
            Ok(k) => match k.delete_value(VALUE) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            },
            Err(_) => Ok(()),
        }
    }
}

#[cfg(not(windows))]
pub fn status() -> Status {
    Status { supported: false, enabled: false, stale: false }
}

#[cfg(not(windows))]
pub fn set(_enable: bool) -> Result<(), String> {
    Err("Only available on Windows".into())
}
