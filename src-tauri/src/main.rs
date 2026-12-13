// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ffmpeg;
mod library;
mod shell;

use ffmpeg::{Job, Plan, Probe, Runner};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Clone, Serialize)]
struct ProgressEvent {
    stage: String,
    pct: f64,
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
async fn make_preview(app: AppHandle, runner: State<'_, Runner>, probe: Probe, remux: bool) -> Result<String, String> {
    let runner = runner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut emit = emitter(app);
        ffmpeg::make_preview(&runner, &probe, remux, &mut emit).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// File passed on the command line (right-click "Open with", or dropped on the exe).
#[tauri::command]
fn initial_file() -> Option<String> {
    shell::file_arg(&std::env::args().collect::<Vec<_>>())
}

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
async fn measure_loudness(path: String, segments: Vec<[f64; 2]>) -> Result<f64, String> {
    tauri::async_runtime::spawn_blocking(move || ffmpeg::measure_loudness(&path, &segments))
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

#[tauri::command]
fn cancel(runner: State<'_, Runner>) {
    runner.cancel();
}

fn main() {
    tauri::Builder::default()
        // Opening another clip from Explorer while the app is open reuses this window.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            if let Some(path) = shell::file_arg(&args) {
                let _ = app.emit("open-file", path);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(Runner::default())
        .invoke_handler(tauri::generate_handler![probe, plan, export, make_preview, cancel, initial_file, context_menu_status, set_context_menu, detect_gpu, copy_file_to_clipboard, copy_files_to_clipboard, list_videos, thumbnail, recycle_file, snapshot, rename_file, measure_loudness])
        .run(tauri::generate_context!())
        .expect("error while running Clip Trimmer");
}
