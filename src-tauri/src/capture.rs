//! Screenshots: the screen is grabbed once, shown frozen in a full-screen overlay
//! (`snip.html`) where a region is picked, then the pixels are cropped from that same
//! frame, saved as a PNG in the clip folder and put on the clipboard.

use crate::{library, replay};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder};

static SOUND: &[u8] = include_bytes!("../assets/shot.wav");

/// The soft camera ding (if switched on). Plays in the background, never blocks.
pub fn play_sound(app: &AppHandle) {
    if !load_config(app).sound {
        return;
    }
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Media::Audio::{PlaySoundW, SND_ASYNC, SND_MEMORY, SND_NODEFAULT};
        PlaySoundW(SOUND.as_ptr() as *const u16, std::ptr::null_mut(), SND_MEMORY | SND_ASYNC | SND_NODEFAULT);
    }
}

/// What a hotkey does.
pub const ACT_REGION: u8 = 0;
pub const ACT_FULL: u8 = 1;
pub const ACT_RECORD: u8 = 2;
// 3 is the replay key's debounce slot.
pub const ACT_SCREENREC: u8 = 4;

/// Hotkeys, kept in `capture.json` (Print Screen is swallowed so the Windows Snipping Tool stays out of the way).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Config {
    /// Whole monitor under the mouse, saved at once.
    pub full_key: String,
    /// Drag a region (or click a window), saved on release.
    pub region_key: String,
    /// Same selection, then records it.
    pub record_key: String,
    /// Starts and stops a regular recording of the screen.
    pub screen_key: String,
    /// A soft shutter sound when a screenshot is taken or a replay is saved.
    pub sound: bool,
}

impl Default for Config {
    fn default() -> Self {
        Config { full_key: "PrintScreen".into(), region_key: "Ctrl+PrintScreen".into(), record_key: "Shift+PrintScreen".into(), screen_key: "Alt+F9".into(), sound: true }
    }
}

fn config_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("capture.json"))
}

pub fn load_config(app: &AppHandle) -> Config {
    config_path(app).and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn register(app: &AppHandle, cfg: &Config) {
    replay::register_binds(app, &[(ACT_FULL, cfg.full_key.as_str()), (ACT_REGION, cfg.region_key.as_str()), (ACT_RECORD, cfg.record_key.as_str()), (ACT_SCREENREC, cfg.screen_key.as_str())]);
}

#[tauri::command]
pub fn capture_get(app: AppHandle) -> Config {
    load_config(&app)
}

#[tauri::command]
pub fn capture_set(app: AppHandle, config: Config) {
    if let Some(p) = config_path(&app) {
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        let _ = std::fs::write(p, serde_json::to_string_pretty(&config).unwrap_or_default());
    }
    register(&app, &config);
}

/// The whole virtual desktop (all monitors), top-down BGRA.
struct Frame {
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    bgra: Vec<u8>,
}

static FRAME: Mutex<Option<Frame>> = Mutex::new(None);

#[derive(Serialize)]
pub struct Shot {
    pub path: String,
    pub width: u32,
    pub height: u32,
}

pub fn init(app: &AppHandle) {
    register(app, &load_config(app));
}

static LAST: Mutex<[Option<std::time::Instant>; 5]> = Mutex::new([None; 5]);

/// The same key can reach us twice (the global hook and the focused window); count it once.
pub fn debounce(slot: usize) -> bool {
    let mut l = LAST.lock().unwrap();
    let now = std::time::Instant::now();
    if matches!(l[slot], Some(t) if now.duration_since(t) < std::time::Duration::from_millis(700)) {
        return false;
    }
    l[slot] = Some(now);
    true
}

/// A key combo seen by the app's own window (e.g. "Ctrl+PrintScreen", "Alt+F10"), for when the global
/// hook doesn't see it because this app has the focus.
#[tauri::command]
pub fn hotkey_dom(app: AppHandle, combo: String, info: Option<String>) {
    let cfg = load_config(&app);
    // Dead keys (´ on a German keyboard) arrive with an odd name; log them so a miss can be diagnosed.
    // WebView2 reports a dead key as "Dead", or as "Process"/keyCode 229 when the text services are involved.
    let dead = info.as_deref().map_or(false, |i| i.contains("Dead") || i.contains("Process") || i.contains("keyCode=229"));
    if let Some(i) = info.as_deref().filter(|_| dead) {
        replay::log_line(&format!("window key: {combo} ({i}) replay hotkey {}", app.state::<replay::Replay>().config().hotkey));
    }
    // The combo is matched by name, or else by whether the configured key is physically held (layout independent).
    let is = |k: &str| replay::hotkey_same(k, &combo) || (dead && replay::hotkey_held(k));
    let act = if is(&cfg.full_key) {
        Some(ACT_FULL)
    } else if is(&cfg.region_key) {
        Some(ACT_REGION)
    } else if is(&cfg.record_key) {
        Some(ACT_RECORD)
    } else if is(&cfg.screen_key) {
        Some(ACT_SCREENREC)
    } else {
        None
    };
    if let Some(a) = act {
        std::thread::spawn(move || trigger(&app, a));
    } else if is(&app.state::<replay::Replay>().config().hotkey) && app.state::<replay::Replay>().is_enabled() {
        std::thread::spawn(move || {
            if debounce(3) {
                let _ = replay::save(&app, None);
            }
        });
    }
}

/// Called from the keyboard hook thread (and from `hotkey_dom`).
pub fn trigger(app: &AppHandle, action: u8) {
    if !debounce(action as usize) {
        return;
    }
    match action {
        ACT_REGION => start_region(app, false),
        ACT_RECORD => {
            if crate::record::is_recording() {
                crate::record::stop(app);
            } else {
                start_region(app, true);
            }
        }
        ACT_SCREENREC => crate::screenrec::toggle(app),
        ACT_FULL => {
            if let Err(e) = full_screen(app) {
                replay::toast_message(app, "Couldn't take screenshot", &e, None, None);
            }
        }
        _ => {}
    }
}

#[cfg(windows)]
fn grab() -> Result<Frame, String> {
    use windows_sys::Win32::Graphics::Gdi::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    unsafe {
        let (x, y) = (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN));
        let (w, h) = (GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN));
        if w <= 0 || h <= 0 {
            return Err("No screen found.".into());
        }
        let screen = GetDC(std::ptr::null_mut());
        if screen.is_null() {
            return Err("Couldn't read the screen.".into());
        }
        let mem = CreateCompatibleDC(screen);
        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = w;
        bmi.bmiHeader.biHeight = -h; // top-down
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB;
        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let bmp = CreateDIBSection(screen, &bmi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
        let mut result = Err("Couldn't copy the screen.".to_string());
        if !bmp.is_null() && !bits.is_null() {
            let old = SelectObject(mem, bmp);
            if BitBlt(mem, 0, 0, w, h, screen, x, y, SRCCOPY | CAPTUREBLT) != 0 {
                let len = (w as usize) * (h as usize) * 4;
                let bgra = std::slice::from_raw_parts(bits as *const u8, len).to_vec();
                result = Ok(Frame { x, y, w: w as u32, h: h as u32, bgra });
            }
            SelectObject(mem, old);
        }
        if !bmp.is_null() {
            DeleteObject(bmp);
        }
        DeleteDC(mem);
        ReleaseDC(std::ptr::null_mut(), screen);
        result
    }
}

#[cfg(not(windows))]
fn grab() -> Result<Frame, String> {
    Err("Screenshots are only available on Windows.".into())
}

/// Bottom-up 24-bit DIB (BITMAPINFOHEADER + pixels) of a region: what the clipboard and BMP files use.
fn dib24(f: &Frame, x: u32, y: u32, w: u32, h: u32) -> Vec<u8> {
    let stride = ((w * 3 + 3) / 4 * 4) as usize;
    let mut out = Vec::with_capacity(40 + stride * h as usize);
    out.extend_from_slice(&40u32.to_le_bytes());
    out.extend_from_slice(&(w as i32).to_le_bytes());
    out.extend_from_slice(&(h as i32).to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&24u16.to_le_bytes());
    out.extend_from_slice(&0u32.to_le_bytes()); // BI_RGB
    out.extend_from_slice(&((stride as u32) * h).to_le_bytes());
    out.extend_from_slice(&[0u8; 16]);
    let mut row = vec![0u8; stride];
    for yy in (0..h).rev() {
        let src = (((y + yy) * f.w + x) * 4) as usize;
        for xx in 0..w as usize {
            row[xx * 3..xx * 3 + 3].copy_from_slice(&f.bgra[src + xx * 4..src + xx * 4 + 3]);
        }
        out.extend_from_slice(&row);
    }
    out
}

fn png_bytes(f: &Frame, x: u32, y: u32, w: u32, h: u32) -> Result<Vec<u8>, String> {
    let mut rgb = Vec::with_capacity((w * h * 3) as usize);
    for yy in 0..h {
        let src = (((y + yy) * f.w + x) * 4) as usize;
        for px in f.bgra[src..src + (w as usize) * 4].chunks_exact(4) {
            rgb.extend_from_slice(&[px[2], px[1], px[0]]);
        }
    }
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgb);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        let mut wr = enc.write_header().map_err(|e| e.to_string())?;
        wr.write_image_data(&rgb).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

fn clip_to_clipboard(dib: &Vec<u8>) -> Result<(), String> {
    #[cfg(windows)]
    {
        use clipboard_win::{formats, Clipboard, Setter};
        let _c = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
        clipboard_win::raw::empty().map_err(|e| e.to_string())?;
        formats::RawData(formats::CF_DIB).write_clipboard(&dib).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = dib;
        Err("Only available on Windows.".into())
    }
}

fn shots_folder(app: &AppHandle) -> PathBuf {
    replay::clip_folder(app).join("Screenshots")
}

/// Pick a name that isn't taken ("Screenshot 2026-12-14 12-47-31 (2).png").
fn unique_path(dir: &std::path::Path) -> PathBuf {
    let stamp = chrono::Local::now().format("%Y-%m-%d %H-%M-%S");
    let mut p = dir.join(format!("Screenshot {stamp}.png"));
    let mut n = 2;
    while p.exists() {
        p = dir.join(format!("Screenshot {stamp} ({n}).png"));
        n += 1;
    }
    p
}

/// Crop `(x, y, w, h)` of the frame, copy it, and (unless `copy_only`) save it.
fn finish(app: &AppHandle, f: &Frame, x: u32, y: u32, w: u32, h: u32, copy_only: bool) -> Result<Option<Shot>, String> {
    let (w, h) = (w.max(1), h.max(1));
    let x = x.min(f.w.saturating_sub(1));
    let y = y.min(f.h.saturating_sub(1));
    let (w, h) = (w.min(f.w - x), h.min(f.h - y));
    let copied = clip_to_clipboard(&dib24(f, x, y, w, h));
    if copy_only {
        copied?;
        play_sound(app);
        replay::toast_message(app, "Copied to clipboard", "Not saved to a file", None, None);
        return Ok(None);
    }
    let dir = shots_folder(app);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Can't write to {}: {e}", dir.display()))?;
    let path = unique_path(&dir);
    std::fs::write(&path, png_bytes(f, x, y, w, h)?).map_err(|e| e.to_string())?;
    let p = path.to_string_lossy().into_owned();
    let sub = if copied.is_ok() { "Copied to clipboard" } else { "Saved to Screenshots" }.to_string();
    let thumb = library::thumbnail(&p).ok().and_then(|t| t.path);
    play_sound(app);
    replay::toast_message(app, "Screenshot saved", &sub, Some(&p), thumb.as_deref());
    Ok(Some(Shot { path: p, width: w, height: h }))
}

/// The monitor the mouse is on, in virtual-desktop pixels (left, top, right, bottom).
#[cfg(windows)]
fn monitor_under_cursor() -> Option<(i32, i32, i32, i32)> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::Graphics::Gdi::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos;
    unsafe {
        let mut pt = POINT { x: 0, y: 0 };
        if GetCursorPos(&mut pt) == 0 {
            return None;
        }
        let m = MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST);
        let mut mi: MONITORINFO = std::mem::zeroed();
        mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        (GetMonitorInfoW(m, &mut mi) != 0).then(|| (mi.rcMonitor.left, mi.rcMonitor.top, mi.rcMonitor.right, mi.rcMonitor.bottom))
    }
}

#[cfg(not(windows))]
fn monitor_under_cursor() -> Option<(i32, i32, i32, i32)> {
    None
}

/// The monitor under the mouse, saved at once.
fn full_screen(app: &AppHandle) -> Result<(), String> {
    let f = grab()?;
    let (x, y, w, h) = match monitor_under_cursor() {
        Some((l, t, r, b)) => ((l - f.x).max(0) as u32, (t - f.y).max(0) as u32, (r - l) as u32, (b - t) as u32),
        None => (0, 0, f.w, f.h),
    };
    finish(app, &f, x, y, w, h, false).map(|_| ())
}

#[derive(Serialize)]
pub struct WinRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
    pub title: String,
}

/// Visible top-level windows, front to back, in virtual-desktop pixels.
#[cfg(windows)]
fn windows_list(skip: &[isize]) -> Vec<WinRect> {
    use windows_sys::Win32::Foundation::{HWND, LPARAM, RECT};
    use windows_sys::Win32::Graphics::Dwm::DwmGetWindowAttribute;
    use windows_sys::Win32::UI::WindowsAndMessaging::*;
    struct Ctx {
        out: Vec<WinRect>,
        skip: Vec<isize>,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lp: LPARAM) -> i32 {
        let ctx = &mut *(lp as *mut Ctx);
        if IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 || ctx.skip.contains(&(hwnd as isize)) {
            return 1;
        }
        let ex = GetWindowLongW(hwnd, GWL_EXSTYLE) as u32;
        if ex & WS_EX_TOOLWINDOW != 0 && ex & WS_EX_APPWINDOW == 0 {
            return 1;
        }
        let mut cloaked = 0u32;
        DwmGetWindowAttribute(hwnd, 14, &mut cloaked as *mut u32 as *mut _, 4);
        if cloaked != 0 {
            return 1;
        }
        let n = GetWindowTextLengthW(hwnd);
        if n == 0 {
            return 1;
        }
        let mut buf = vec![0u16; n as usize + 1];
        let got = GetWindowTextW(hwnd, buf.as_mut_ptr(), n + 1);
        let title = String::from_utf16_lossy(&buf[..got.max(0) as usize]);
        let mut r: RECT = std::mem::zeroed();
        // The frame without the invisible resize border Windows 10/11 adds.
        if DwmGetWindowAttribute(hwnd, 9, &mut r as *mut RECT as *mut _, std::mem::size_of::<RECT>() as u32) != 0 {
            GetWindowRect(hwnd, &mut r);
        }
        if r.right - r.left > 20 && r.bottom - r.top > 20 {
            ctx.out.push(WinRect { x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top, title });
        }
        1
    }
    let mut ctx = Ctx { out: Vec::new(), skip: skip.to_vec() };
    unsafe {
        EnumWindows(Some(cb), &mut ctx as *mut Ctx as LPARAM);
    }
    ctx.out
}

#[cfg(not(windows))]
fn windows_list(_: &[isize]) -> Vec<WinRect> {
    Vec::new()
}

/// Windows to snap to, relative to the frozen frame (the overlay itself is left out).
#[tauri::command]
pub fn snip_windows(app: AppHandle) -> Vec<WinRect> {
    let skip: Vec<isize> = app.get_webview_window("snip").and_then(|w| w.hwnd().ok()).map(|h| vec![h.0 as isize]).unwrap_or_default();
    let (fx, fy) = FRAME.lock().unwrap().as_ref().map(|f| (f.x, f.y)).unwrap_or((0, 0));
    windows_list(&skip).into_iter().map(|mut w| { w.x -= fx; w.y -= fy; w }).collect()
}

/// The overlay has loaded the frozen picture: show it now, so there is no blank flash.
#[tauri::command]
pub fn snip_ready(app: AppHandle) {
    show_overlay(&app);
}

fn show_overlay(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("snip") {
        if win.is_visible().unwrap_or(false) {
            return;
        }
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// Freeze the screen and open the overlay.
fn start_region(app: &AppHandle, record: bool) {
    if app.get_webview_window("snip").is_some() {
        close_overlay(app); // pressing the key again cancels
        *FRAME.lock().unwrap() = None;
        return;
    }
    let result = (|| -> Result<(), String> {
        let f = grab()?;
        let dib = dib24(&f, 0, 0, f.w, f.h);
        let mut bmp = Vec::with_capacity(14 + dib.len());
        bmp.extend_from_slice(b"BM");
        bmp.extend_from_slice(&((14 + dib.len()) as u32).to_le_bytes());
        bmp.extend_from_slice(&[0; 4]);
        bmp.extend_from_slice(&54u32.to_le_bytes());
        bmp.extend_from_slice(&dib);
        let path = std::env::temp_dir().join(format!("cliptrim-snip-{}.bmp", std::process::id()));
        std::fs::write(&path, bmp).map_err(|e| e.to_string())?;
        let (x, y, w, h) = (f.x, f.y, f.w, f.h);
        *FRAME.lock().unwrap() = Some(f);
        let url = format!("snip.html?img={}&w={w}&h={h}{}", replay::enc(&path.to_string_lossy()), if record { "&rec=1" } else { "" });
        let win = WebviewWindowBuilder::new(app, "snip", WebviewUrl::App(url.into()))
            .title("Screenshot")
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .visible(false)
            .focused(true)
            .build()
            .map_err(|e| e.to_string())?;
        // Placed in physical pixels so it covers every monitor whatever their scaling.
        // Done twice: moving between monitors of different scaling can resize the window.
        for _ in 0..2 {
            let _ = win.set_position(PhysicalPosition::new(x, y));
            let _ = win.set_size(PhysicalSize::new(w, h));
        }
        #[cfg(windows)]
        if let Ok(hwnd) = win.hwnd() {
            // No fade/slide when the window appears: the screen should just be frozen.
            use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
            let off: i32 = 1;
            unsafe {
                DwmSetWindowAttribute(hwnd.0 as _, 3, &off as *const i32 as *const _, 4); // DWMWA_TRANSITIONS_FORCEDISABLED
            }
        }
        // Shown when the page reports the picture is loaded; this is only the safety net.
        let app2 = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(1500));
            show_overlay(&app2);
        });
        Ok(())
    })();
    if let Err(e) = result {
        *FRAME.lock().unwrap() = None;
        replay::toast_message(app, "Couldn't take screenshot", &e, None, None);
    }
}

fn close_overlay(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("snip") {
        let _ = w.close();
    }
    let _ = std::fs::remove_file(std::env::temp_dir().join(format!("cliptrim-snip-{}.bmp", std::process::id())));
}

/// The overlay's choice, in pixels of the frozen frame.
#[tauri::command]
pub fn snip_finish(app: AppHandle, x: u32, y: u32, w: u32, h: u32, copy_only: bool, record: Option<bool>) {
    close_overlay(&app);
    let frame = FRAME.lock().unwrap().take();
    std::thread::spawn(move || {
        let Some(f) = frame else { return };
        if record == Some(true) {
            std::thread::sleep(std::time::Duration::from_millis(150)); // let the overlay disappear
            if let Err(e) = crate::record::start(&app, f.x + x as i32, f.y + y as i32, w, h) {
                replay::toast_message(&app, "Couldn't record", &e, None, None);
            }
            return;
        }
        if let Err(e) = finish(&app, &f, x, y, w, h, copy_only) {
            replay::toast_message(&app, "Couldn't take screenshot", &e, None, None);
        }
    });
}

#[tauri::command]
pub fn snip_cancel(app: AppHandle) {
    close_overlay(&app);
    *FRAME.lock().unwrap() = None;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame() -> Frame {
        // 3x2: pixel value encodes its position in the blue channel.
        let mut bgra = Vec::new();
        for i in 0..6u8 {
            bgra.extend_from_slice(&[i, 100, 200, 255]);
        }
        Frame { x: 0, y: 0, w: 3, h: 2, bgra }
    }

    #[test]
    fn dib_is_bottom_up_padded_bgr() {
        let d = dib24(&frame(), 1, 0, 2, 2);
        // header 40 bytes, stride 8 (2*3=6 padded to 8)
        assert_eq!(d.len(), 40 + 16);
        assert_eq!(&d[40..46], &[4, 100, 200, 5, 100, 200]); // bottom row first: pixels 4,5
        assert_eq!(&d[48..54], &[1, 100, 200, 2, 100, 200]);
    }

    #[test]
    fn png_is_valid() {
        let b = png_bytes(&frame(), 0, 0, 3, 2).unwrap();
        assert_eq!(&b[..8], &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]);
    }
}
