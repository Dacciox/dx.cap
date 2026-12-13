// Hide the console window on Windows release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ffmpeg;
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
async fn make_preview(app: AppHandle, runner: State<'_, Runner>, probe: Probe) -> Result<String, String> {
    let runner = runner.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut emit = emitter(app);
        ffmpeg::make_preview(&runner, &probe, &mut emit).map(|p| p.to_string_lossy().into_owned())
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
        .invoke_handler(tauri::generate_handler![probe, plan, export, make_preview, cancel, initial_file, context_menu_status, set_context_menu])
        .run(tauri::generate_context!())
        .expect("error while running Clip Trimmer");
}
