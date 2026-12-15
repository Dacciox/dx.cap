//! Remembers the editor window's size, position and maximized state. The window is destroyed when it is closed
//! to the tray, so the geometry is written to `window.json` when it closes and read back when it is created again.
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Serialize, Deserialize, Clone, Copy, Default)]
struct Geo {
    x: i32,
    y: i32,
    /// Inner (client) size in physical pixels.
    w: u32,
    h: u32,
    max: bool,
}

static LAST: Mutex<Option<Geo>> = Mutex::new(None);

fn file(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("window.json"))
}

/// Called for every event of the editor window ("main").
pub fn track(window: &tauri::Window, event: &tauri::WindowEvent) {
    use tauri::WindowEvent as E;
    match event {
        E::Moved(_) | E::Resized(_) => {
            if window.is_minimized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
                return;
            }
            let max = window.is_maximized().unwrap_or(false);
            let mut last = LAST.lock().unwrap();
            let mut cur = (*last).unwrap_or_default();
            cur.max = max;
            // The normal (not maximized) rectangle is what comes back after un-maximizing.
            if !max {
                if let (Ok(p), Ok(s)) = (window.outer_position(), window.inner_size()) {
                    if p.x > -30000 && s.width >= 300 && s.height >= 200 {
                        cur.x = p.x;
                        cur.y = p.y;
                        cur.w = s.width;
                        cur.h = s.height;
                    }
                }
            }
            *last = Some(cur);
        }
        E::CloseRequested { .. } | E::Destroyed => {
            let Some(g) = *LAST.lock().unwrap() else { return };
            let app = window.app_handle();
            if let Some(p) = file(app) {
                if let Some(d) = p.parent() {
                    let _ = std::fs::create_dir_all(d);
                }
                let _ = std::fs::write(p, serde_json::to_string(&g).unwrap_or_default());
            }
        }
        _ => {}
    }
}

/// Put a freshly created editor window back where it was. A position that no monitor shows any more
/// (screen layout changed) is dropped, and the size is limited to the biggest monitor.
pub fn restore(app: &AppHandle, w: &WebviewWindow) {
    let Some(p) = file(app) else { return };
    let Ok(txt) = std::fs::read_to_string(p) else { return };
    let Ok(g) = serde_json::from_str::<Geo>(&txt) else { return };
    // Seed the tracker, so closing the window without touching it keeps what was saved.
    *LAST.lock().unwrap() = Some(g);
    let mons = w.available_monitors().unwrap_or_default();
    if g.w >= 300 && g.h >= 200 {
        let (mut ww, mut hh) = (g.w, g.h);
        if let Some(m) = mons.iter().max_by_key(|m| m.size().width as u64 * m.size().height as u64) {
            ww = ww.min(m.size().width);
            hh = hh.min(m.size().height);
        }
        let _ = w.set_size(PhysicalSize::new(ww, hh));
        let (cx, ty) = (g.x + ww as i32 / 2, g.y + 20);
        let shown = mons.iter().any(|m| {
            let (p, s) = (m.position(), m.size());
            cx >= p.x && cx < p.x + s.width as i32 && ty >= p.y && ty < p.y + s.height as i32
        });
        if shown {
            let _ = w.set_position(PhysicalPosition::new(g.x, g.y));
        } else {
            let _ = w.center();
        }
    }
    if g.max {
        let _ = w.maximize();
    }
}
