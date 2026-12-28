// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod autostart;
mod capture;
mod dl;
mod ffmpeg;
mod library;
mod record;
mod replay;
mod screenrec;
mod shell;
mod updater;
mod textfile;
mod viewer;
mod winstate;

use ffmpeg::{Job, Plan, Probe, Runner};
use serde::Serialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone, Serialize)]
struct ProgressEvent {
    stage: String,
    pct: f64,
}

/// Drags files out of the window into Explorer (or any app that takes files), as a copy.
#[tauri::command]
fn drag_out(window: tauri::WebviewWindow, paths: Vec<String>) -> Result<(), String> {
    let files: Vec<std::path::PathBuf> = paths.into_iter().map(std::path::PathBuf::from).collect();
    if files.is_empty() {
        return Ok(());
    }
    drag::start_drag(
        &window,
        drag::DragItem::Files(files),
        drag::Image::Raw(include_bytes!("../icons/32x32.png").to_vec()),
        |_result, _pos| {},
        drag::Options::default(),
    )
    .map_err(|e| e.to_string())
}

fn emitter(app: AppHandle) -> impl FnMut(&str, f64) {
    let mut last = -1.0;
    move |stage: &str, pct: f64| {
        // Throttle to whole-percent steps.
        let rounded = (pct * 100.0).floor();
        if rounded != last {
            last = rounded;
            let _ = app.emit("progress", ProgressEvent { stage: stage.into(), pct });
        }
    }
}

#[derive(Serialize)]
struct ExportResult {
    path: String,
    size_bytes: u64,
}

#[tauri::command]
async fn av_offset(path: String) -> Option<f64> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg::av_offset(&path)).await.ok().flatten()
}

#[tauri::command]
async fn keyframes(path: String) -> Vec<f64> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg::keyframes(&path)).await.unwrap_or_default()
}

#[tauri::command]
async fn probe(path: String) -> Result<Probe, String> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg::probe(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn plan(job: Job, probe: Probe) -> Result<Plan, String> {
    ffmpeg::plan(&job, &probe)
}

#[tauri::command]
async fn export(app: AppHandle, runner: State<'_, Runner>, job: Job, probe: Probe) -> Result<ExportResult, String> {
    let runner = runner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut emit = emitter(app);
        ffmpeg::export(&runner, &job, &probe, &mut emit).map(|p| ExportResult {
            size_bytes: std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0),
            path: p.to_string_lossy().into_owned(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn make_preview(app: AppHandle, runner: State<'_, Runner>, probe: Probe, remux: bool, tracks: Vec<usize>, levels: Vec<f64>) -> Result<String, String> {
    let runner = runner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut emit = emitter(app);
        ffmpeg::make_preview(&runner, &probe, remux, &tracks, &levels, &mut emit).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// File passed on the command line (right-click "Open with", or dropped on the exe).
#[tauri::command]
fn initial_file() -> Option<String> {
    // A clip waiting for a freshly re-created window comes first; the launch argument only counts once.
    if let Some(p) = PENDING.lock().unwrap().take() {
        return Some(p);
    }
    if ARGS_USED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return None;
    }
    shell::file_arg(&std::env::args().collect::<Vec<_>>())
}

static PENDING: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
static ARGS_USED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
fn context_menu_status() -> shell::MenuStatus {
    shell::status()
}

#[tauri::command]
fn set_context_menu(enable: bool) -> Result<shell::MenuStatus, String> {
    shell::set(enable)?;
    Ok(shell::status())
}

#[tauri::command]
fn open_default_apps() -> Result<(), String> {
    shell::open_default_apps()
}

#[tauri::command]
fn autostart_status() -> autostart::Status {
    autostart::status()
}

#[tauri::command]
fn set_autostart(enable: bool) -> Result<autostart::Status, String> {
    autostart::set(enable)?;
    Ok(autostart::status())
}

#[tauri::command]
async fn snapshot(path: String, t: f64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg::snapshot(&path, t).map(|p| p.to_string_lossy().into_owned()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn recycle_file(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || shell::recycle(&path))
        .await
        .map_err(|e| e.to_string())?
}

/// Rename a file (extension kept). Returns the new path.
#[tauri::command]
async fn rename_file(path: String, name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let new = ffmpeg::rename(&path, &name)?;
        let new = new.to_string_lossy().into_owned();
        library::move_thumb(&path, &new);
        Ok(new)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn measure_loudness(path: String, segments: Vec<[f64; 2]>, tracks: Vec<usize>, levels: Vec<f64>) -> Result<f64, String> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg::measure_loudness(&path, &segments, &tracks, &levels))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn audio_envelope(path: String, tracks: Vec<usize>, levels: Vec<f64>) -> Result<Vec<f32>, String> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg::audio_envelope(&path, &tracks, &levels))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn list_videos(folder: String) -> Result<Vec<library::Entry>, String> {
    tauri::async_runtime::spawn_blocking(move || library::list(&folder))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn text_preview(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || library::text_preview(&path))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn thumbnail(path: String) -> Result<library::Thumb, String> {
    tauri::async_runtime::spawn_blocking(move || library::thumbnail(&path))
        .await
        .map_err(|e| e.to_string())?
}

/// Name of the usable GPU encoder vendor, if any (e.g. "NVIDIA").
#[tauri::command]
async fn detect_gpu() -> Option<String> {
    tauri::async_runtime::spawn_blocking(|| ffmpeg::detect_gpu().map(|g| g.label().to_string()))
        .await
        .ok()
        .flatten()
}

/// Put the file on the clipboard so it can be pasted into a chat or folder.
#[tauri::command]
fn copy_file_to_clipboard(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use clipboard_win::{formats::FileList, Clipboard, Setter};
        let _clip = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
        FileList.write_clipboard(&[path][..]).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        Err("Only available on Windows.".into())
    }
}

/// Same, for several files at once (a finished export queue).
#[tauri::command]
fn copy_files_to_clipboard(paths: Vec<String>) -> Result<(), String> {
    #[cfg(windows)]
    {
        use clipboard_win::{formats::FileList, Clipboard, Setter};
        let _clip = Clipboard::new_attempts(10).map_err(|e| e.to_string())?;
        FileList.write_clipboard(&paths[..]).map_err(|e| e.to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = paths;
        Err("Only available on Windows.".into())
    }
}

/// The files on the clipboard (copied in the library, in Explorer, ...), with their full paths. Empty when it holds something else.
/// The page's own paste event only gets the contents of the files, not where they are.
#[tauri::command]
fn clipboard_files() -> Vec<String> {
    #[cfg(windows)]
    {
        use clipboard_win::{formats::FileList, Clipboard, Getter};
        let mut out: Vec<String> = Vec::new();
        if let Ok(_clip) = Clipboard::new_attempts(10) {
            let _ = FileList.read_clipboard(&mut out);
        }
        out
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[tauri::command]
fn cancel(runner: State<'_, Runner>) {
    runner.cancel();
}

// ---------------------------------------------------------------- viewers

/// Open the built-in viewer (image, audio, video, text or canvas, by extension). Several audio files become a playlist.
/// Must be async: building a window from a synchronous command runs on the main thread and deadlocks on Windows.
#[tauri::command]
async fn open_viewer(app: AppHandle, paths: Vec<String>) {
    viewer::open(&app, paths);
}

/// What the viewer window was opened with.
#[tauri::command]
fn viewer_initial(window: tauri::WebviewWindow) -> Option<Vec<String>> {
    viewer::take_pending(window.label())
}

#[tauri::command]
async fn list_siblings(path: String) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || viewer::siblings(&path)).await.unwrap_or_default()
}

#[tauri::command]
async fn expand_audio(paths: Vec<String>) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || viewer::expand_audio(paths)).await.unwrap_or_default()
}

#[tauri::command]
async fn read_text(path: String) -> Result<textfile::TextFile, String> {
    tauri::async_runtime::spawn_blocking(move || textfile::read(&path)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn write_text(path: String, text: String, encoding: String, eol: String) -> Result<textfile::Saved, String> {
    tauri::async_runtime::spawn_blocking(move || textfile::write(&path, &text, &encoding, &eol)).await.map_err(|e| e.to_string())?
}

/// A canvas file ("name.dxcanvas") is plain JSON that the canvas editor writes. Unlike text files it has no size limit
/// (and no encoding games): it is always UTF-8.
#[tauri::command]
async fn read_canvas(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = std::fs::read(&path).map_err(|e| format!("Can't read {path}: {e}"))?;
        let text = String::from_utf8_lossy(&bytes);
        Ok(text.trim_start_matches('\u{feff}').to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn write_canvas(path: String, text: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        // Write beside the file and swap it in, so a crash can't leave a half-written canvas.
        let tmp = format!("{path}.dxsave");
        let swapped = std::fs::write(&tmp, text.as_bytes()).is_ok() && std::fs::rename(&tmp, &path).is_ok();
        if !swapped {
            let _ = std::fs::remove_file(&tmp);
            std::fs::write(&path, text.as_bytes()).map_err(|e| format!("Can't write {path}: {e}"))?;
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Creates an empty canvas in `folder` under a name that is not taken yet ("New canvas.dxcanvas", "New canvas (2).dxcanvas", ...).
#[tauri::command]
fn create_canvas_file(folder: String) -> Result<String, String> {
    let dir = std::path::Path::new(&folder);
    for n in 1..1000 {
        let name = if n == 1 { "New canvas.dxcanvas".to_string() } else { format!("New canvas ({n}).dxcanvas") };
        let p = dir.join(&name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(_) => return Ok(p.to_string_lossy().into_owned()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Can't create {}: {e}", p.display())),
        }
    }
    Err("Too many files called New canvas".into())
}

/// Opens a web link (canvas link cards) in the default browser. Only http(s) links.
#[tauri::command]
fn open_url(app: AppHandle, url: String) {
    use tauri_plugin_opener::OpenerExt;
    if url.starts_with("https://") || url.starts_with("http://") {
        let _ = app.opener().open_url(url, None::<&str>);
    }
}

/// Creates an empty text file in `folder` under a name that is not taken yet ("New text file.txt", "New text file (2).txt", ...).
#[tauri::command]
fn create_text_file(folder: String) -> Result<String, String> {
    let dir = std::path::Path::new(&folder);
    for n in 1..1000 {
        let name = if n == 1 { "New text file.txt".to_string() } else { format!("New text file ({n}).txt") };
        let p = dir.join(&name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&p) {
            Ok(_) => return Ok(p.to_string_lossy().into_owned()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Can't create {}: {e}", p.display())),
        }
    }
    Err("Too many files called New text file".into())
}

#[tauri::command]
async fn audio_info(path: String) -> Result<viewer::AudioInfo, String> {
    tauri::async_runtime::spawn_blocking(move || viewer::audio_info(&path)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn audio_analyze(path: String) -> Result<viewer::Analysis, String> {
    tauri::async_runtime::spawn_blocking(move || viewer::audio_analyze(&path)).await.map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------- instant replay

#[derive(Serialize)]
struct ReplayInfo {
    config: replay::Config,
    status: replay::Status,
}

#[tauri::command]
fn replay_get(r: State<'_, replay::Replay>) -> ReplayInfo {
    ReplayInfo { config: r.config(), status: r.status() }
}

#[tauri::command]
fn replay_set_config(app: AppHandle, config: replay::Config) {
    replay::apply(&app, config);
}

#[tauri::command]
async fn replay_mics() -> Vec<replay::MicInfo> {
    tauri::async_runtime::spawn_blocking(replay::mics).await.unwrap_or_default()
}

#[tauri::command]
fn replay_monitors() -> Vec<replay::MonitorInfo> {
    replay::monitors()
}

#[tauri::command]
fn replay_capture_key(app: AppHandle, on: bool) -> bool {
    if on {
        replay::capture_key(&app)
    } else {
        replay::cancel_capture_key();
        false
    }
}

#[tauri::command]
fn replay_hotkey_valid(text: String) -> bool {
    replay::hotkey_valid(&text)
}

#[tauri::command]
fn replay_set_enabled(app: AppHandle, on: bool) {
    replay::set_enabled(&app, on);
}

#[tauri::command]
async fn replay_save(app: AppHandle) -> Result<replay::Saved, String> {
    tauri::async_runtime::spawn_blocking(move || replay::save(&app, None))
        .await
        .map_err(|e| e.to_string())?
}

/// Screenshot tabs with edits that aren't saved, as the editor last reported.
static UNSAVED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

#[tauri::command]
fn set_unsaved(count: usize) {
    UNSAVED.store(count, std::sync::atomic::Ordering::SeqCst);
}

/// Unsaved screenshot edits are about to be lost: true, and the editor asks. Its answer comes back as `close_anyway`.
fn ask_first(app: &AppHandle, quit: bool) -> bool {
    if UNSAVED.load(std::sync::atomic::Ordering::SeqCst) == 0 || app.get_webview_window("main").is_none() {
        return false;
    }
    show_main(app);
    app.emit("confirm-close", quit).is_ok()
}

/// "Close without saving": `quit` ends the whole app (tray menu), otherwise just the editor window closes.
#[tauri::command]
async fn close_anyway(app: AppHandle, quit: bool) {
    set_unsaved(0);
    if quit {
        app.exit(0);
    } else if let Some(w) = app.get_webview_window("main") {
        let _ = w.close();
    }
}

/// Clicked in the "replay saved" toast: bring the editor forward with that clip open.
/// async on purpose: building the editor window from a sync command deadlocks on Windows (white, frozen window).
#[tauri::command]
async fn open_clip(app: AppHandle, path: String) {
    open_in_main(&app, path);
    if let Some(t) = app.get_webview_window("toast") {
        let _ = t.close();
    }
}

/// Clicked in a screenshot / replay / region toast: open the file in its viewer (the editor is reachable from there), then dismiss the toast.
/// async for the same reason as `open_clip`.
#[tauri::command]
async fn toast_open(app: AppHandle, path: String) {
    viewer::open(&app, vec![path]);
    if let Some(t) = app.get_webview_window("toast") {
        let _ = t.close();
    }
}

/// Image file as a data URL (so the editor's canvas is never tainted by a cross-origin load).
#[tauri::command]
async fn read_image(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use base64::Engine;
        let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
        let mime = match std::path::Path::new(&path).extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
            Some("jpg") | Some("jpeg") => "image/jpeg",
            Some("webp") => "image/webp",
            Some("bmp") => "image/bmp",
            _ => "image/png",
        };
        Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Write the editor's PNG (base64, no prefix). Returns the path written.
#[tauri::command]
async fn save_image(path: String, data: String, fresh: Option<bool>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // `fresh`: a new file, so one that already has the name is left alone ("name 2.png").
        let mut path = path;
        if fresh == Some(true) {
            let stem = path.strip_suffix(".png").unwrap_or(&path).to_string();
            let mut n = 2;
            while std::path::Path::new(&path).exists() {
                path = format!("{stem} {n}.png");
                n += 1;
            }
        }
        use base64::Engine;
        let bytes = base64::engine::general_purpose::STANDARD.decode(data.trim()).map_err(|e| e.to_string())?;
        std::fs::write(&path, bytes).map_err(|e| format!("Can't write {path}: {e}"))?;
        Ok(path)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Open a file with its default app (screenshots, until they have an editor of their own).
#[tauri::command]
fn open_path(app: AppHandle, path: String) {
    use tauri_plugin_opener::OpenerExt;
    let _ = app.opener().open_path(path, None::<&str>);
}

/// Bring the editor forward. When the app is only running in the tray the window doesn't
/// exist (closing it unloads the whole editor), so it is created again.
pub(crate) fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        viewer::raise(&w);
    } else if let Some(cfg) = app.config().app.windows.first() {
        if let Ok(b) = tauri::WebviewWindowBuilder::from_config(app, cfg) {
            if let Ok(w) = b.build() {
                winstate::restore(app, &w);
            }
        }
    }
}

pub(crate) fn open_in_main(app: &AppHandle, path: String) {
    if app.get_webview_window("main").is_some() {
        show_main(app);
        let _ = app.emit("open-file", path);
    } else {
        *PENDING.lock().unwrap() = Some(path);
        show_main(app);
    }
}

struct TrayItems {
    status: MenuItem<tauri::Wry>,
    save: MenuItem<tauri::Wry>,
    toggle: MenuItem<tauri::Wry>,
    screen: MenuItem<tauri::Wry>,
    screen_pause: MenuItem<tauri::Wry>,
}

/// Closing the windows must not end the app: replay is staying in the tray, or a recording is running.
fn keeps_running(app: &AppHandle) -> bool {
    let cfg = app.state::<replay::Replay>().config();
    (cfg.enabled && cfg.keep_in_tray) || screenrec::is_active()
}

/// Keep the tray menu's labels in step with the recorder.
/// Menu items can only be changed on the main thread and the call waits for it, so this runs on its own thread:
/// the main thread may itself be waiting for the recorder thread that is reporting its status here.
pub fn refresh_tray(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || refresh_tray_now(&app));
}

fn refresh_tray_now(app: &AppHandle) {
    let Some(items) = app.try_state::<TrayItems>() else { return };
    let r = app.state::<replay::Replay>();
    let (st, cfg) = (r.status(), r.config());
    let label = match st.state.as_str() {
        "recording" => format!("Recording {} · buffer {}:{:02}", st.target, st.buffered / 60, st.buffered % 60),
        "waiting" if !st.last_game.is_empty() => format!("{} closed · can still be saved", st.last_game),
        "waiting" => "Waiting for a fullscreen game".to_string(),
        "blocked" => "Capture blocked".to_string(),
        "paused" => "Instant replay is paused while recording".to_string(),
        "saving" => "Saving…".to_string(),
        _ => "Instant replay is off".to_string(),
    };
    let _ = items.status.set_text(label);
    let _ = items.save.set_text(format!("Save last {}", if cfg.length_secs >= 60 { format!("{} min", cfg.length_secs / 60) } else { format!("{} s", cfg.length_secs) }));
    let _ = items.save.set_enabled(st.state == "recording" || !st.last_game.is_empty());
    let rec = screenrec::status();
    let active = matches!(rec.state.as_str(), "recording" | "paused");
    let _ = items.screen.set_text(match rec.state.as_str() {
        "recording" | "paused" => "Stop recording",
        "finishing" => "Finishing recording…",
        _ => "Start recording",
    });
    let _ = items.screen.set_enabled(rec.state != "finishing");
    let _ = items.screen_pause.set_text(if rec.state == "paused" { "Resume recording" } else { "Pause recording" });
    let _ = items.screen_pause.set_enabled(active);
    let _ = items.toggle.set_text(if cfg.enabled { "Turn instant replay off" } else { "Turn instant replay on" });
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "Instant replay is off", false, None::<&str>)?;
    let save = MenuItem::with_id(app, "save", "Save last 2 min", false, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "toggle", "Turn instant replay on", true, None::<&str>)?;
    let folder = MenuItem::with_id(app, "folder", "Open clips folder", true, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open dx.cap", true, None::<&str>)?;
    let shot = MenuItem::with_id(app, "shot", "Screenshot region", true, None::<&str>)?;
    let rec = MenuItem::with_id(app, "rec", "Record region", true, None::<&str>)?;
    let shot_full = MenuItem::with_id(app, "shotfull", "Screenshot this monitor", true, None::<&str>)?;
    let sep0 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit (stops recording)", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let screen = MenuItem::with_id(app, "screenrec", "Start recording", true, None::<&str>)?;
    let screen_pause = MenuItem::with_id(app, "screenpause", "Pause recording", false, None::<&str>)?;
    let sep4 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&screen, &screen_pause, &sep4, &shot, &shot_full, &rec, &sep0, &status, &sep1, &save, &toggle, &sep2, &folder, &open, &sep3, &quit])?;
    let mut tray = TrayIconBuilder::new()
        .tooltip("dx.cap")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let tauri::tray::TrayIconEvent::Click { button: tauri::tray::MouseButton::Left, button_state: tauri::tray::MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "save" => {
                let app = app.clone();
                std::thread::spawn(move || {
                    let _ = replay::save(&app, None);
                });
            }
            "screenrec" => {
                let app = app.clone();
                std::thread::spawn(move || screenrec::toggle(&app));
            }
            "screenpause" => screenrec::toggle_pause(),
            "toggle" => {
                let on = !app.state::<replay::Replay>().config().enabled;
                replay::set_enabled(app, on);
            }
            "folder" => {
                let cfg = app.state::<replay::Replay>().config();
                if !cfg.folder.is_empty() {
                    use tauri_plugin_opener::OpenerExt;
                    let _ = app.opener().open_path(cfg.folder, None::<&str>);
                }
            }
            "open" => show_main(app),
            "shot" | "shotfull" | "rec" => {
                let (app, act) = (app.clone(), match event.id().as_ref() { "shot" => capture::ACT_REGION, "rec" => capture::ACT_RECORD, _ => capture::ACT_FULL });
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(250)); // let the menu disappear first
                    capture::trigger(&app, act);
                });
            }
            "quit" => {
                if !ask_first(app, true) {
                    app.exit(0);
                }
            }
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    app.manage(TrayItems { status, save, toggle, screen, screen_pause });
    Ok(())
}

fn main() {
    viewer::allow_foreground();
    let app = tauri::Builder::default()
        // Opening another clip from Explorer while the app is open reuses this window.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(path) = shell::view_arg(&args) {
                viewer::open(app, vec![path]);
                return;
            }
            match shell::file_arg(&args) {
                Some(path) => open_in_main(app, path),
                None => show_main(app),
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Runner::default())
        .manage(replay::Replay::default())
        .setup(|app| {
            std::thread::spawn(updater::cleanup);
            std::thread::spawn(library::prune_cache);
            std::thread::spawn(shell::migrate);
            build_tray(app)?;
            let handle = app.handle().clone();
            let cfg = replay::load_config(&handle);
            replay::apply(&handle, cfg);
            capture::init(&handle);
            if let Some(w) = handle.get_webview_window("main") {
                winstate::restore(&handle, &w);
            }
            // Launched at login: stay in the tray, no editor window.
            if autostart::is_autostart(&std::env::args().collect::<Vec<_>>()) {
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.hide();
                }
            }
            // Started straight into a viewer ("Open with"): the editor window stays out of the way.
            if let Some(path) = shell::view_arg(&std::env::args().collect::<Vec<_>>()) {
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.hide();
                }
                viewer::open(&handle, vec![path]);
            }
            Ok(())
        })
        // Closing the editor quits unless replay is staying in the tray (a toast window could otherwise keep the app alive).
        .on_window_event(|window, event| {
            if viewer::is_viewer(window.label()) {
                viewer::track(window, event);
            } else if window.label() == "main" {
                winstate::track(window, event);
                // With instant replay staying in the tray, X only hides the editor: the webview stays loaded, so the tray
                // brings it back at once, exactly as it was (the page pauses playback when told it was hidden).
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    let app = window.app_handle();
                    if keeps_running(app) {
                        api.prevent_close();
                        let _ = window.hide();
                        let _ = app.emit("main-hidden", ());
                    } else if ask_first(app, false) {
                        api.prevent_close();
                    }
                }
            }
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                let stays = keeps_running(app);
                match window.label() {
                    "main" => {
                        set_unsaved(0);
                        if !stays && !viewer::any_open(app, None) {
                            app.exit(0);
                        }
                    }
                    // Closing a viewer that was opened on its own (no editor on screen) ends the app.
                    l if viewer::is_viewer(l) => {
                        let editor_shown = app.get_webview_window("main").and_then(|w| w.is_visible().ok()).unwrap_or(false);
                        if !stays && !editor_shown && !viewer::any_open(app, Some(l)) {
                            app.exit(0);
                        }
                    }
                    _ => {}
                }
            }
        })
        .invoke_handler(tauri::generate_handler![drag_out, probe, keyframes, plan, export, make_preview, cancel, initial_file, context_menu_status, set_context_menu, open_default_apps, autostart_status, set_autostart, detect_gpu, copy_file_to_clipboard, copy_files_to_clipboard, clipboard_files, list_videos, thumbnail, av_offset, text_preview, recycle_file, snapshot, rename_file, measure_loudness, audio_envelope, replay_get, replay_set_config, replay_set_enabled, replay_save, replay_monitors, replay_mics, replay_capture_key, replay_hotkey_valid, open_clip, toast_open, open_path, open_viewer, viewer_initial, list_siblings, expand_audio, audio_info, audio_analyze, read_text, write_text, read_image, save_image, record::record_stop, record::record_discard, screenrec::rec_get, screenrec::rec_toggle, screenrec::rec_pause, capture::snip_finish, capture::snip_cancel, capture::snip_windows, capture::snip_ready, capture::hotkey_dom, capture::capture_get, capture::capture_set, updater::update_check, updater::update_install, dl::dl_info, dl::dl_start, dl::dl_cancel, create_text_file, read_canvas, write_canvas, create_canvas_file, open_url, set_unsaved, close_anyway])
        .build(tauri::generate_context!())
        .expect("error while building dx.cap");
    app.run(|app, event| match event {
        // Closing the window with instant replay on keeps the app alive in the tray, with no editor loaded.
        tauri::RunEvent::ExitRequested { code: None, api, .. } => {
            if keeps_running(app) {
                api.prevent_exit();
            }
        }
        tauri::RunEvent::Exit => {
            // An export's FFmpeg would otherwise keep running after the window is gone.
            if app.state::<Runner>().cancel() {
                std::thread::sleep(std::time::Duration::from_millis(300)); // time for it to delete the half-written file
            }
            screenrec::shutdown(app);
            record::stop(app);
            replay::stop(app)
        }
        _ => {}
    });
}
