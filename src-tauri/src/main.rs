#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod media;

use media::{resolve_youtube_stream, MediaPlayer, PlaybackState};
use std::sync::{Arc, Mutex};
use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            open_media,
            open_youtube,
            get_adaptive_accent,
            toggle_playback,
            get_playback_state,
            seek,
            set_volume,
            toggle_mute
        ])
        .setup(|app| {
            #[cfg(windows)]
            let window_id = {
                let window = app
                    .get_webview_window("main")
                    .ok_or_else(|| std::io::Error::other("main window is missing"))?;
                Some(window.hwnd()?.0 as isize as i64)
            };
            #[cfg(not(windows))]
            let window_id = None;

            app.manage(Arc::new(Mutex::new(MediaPlayer::new(window_id)?)));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Tauri application");
}

#[tauri::command]
fn open_media(
    path: String,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<(), String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .open(&path)
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn open_youtube(
    url: String,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<(), String> {
    let player = Arc::clone(&*player);
    tauri::async_runtime::spawn_blocking(move || {
        let stream = resolve_youtube_stream(&url)?;
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .open_youtube_stream(stream)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("YouTube stream resolution failed: {error}"))?
}

#[tauri::command]
async fn get_adaptive_accent(
    source: String,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<Option<String>, String> {
    let player = Arc::clone(&*player);
    tauri::async_runtime::spawn_blocking(move || {
        if source.starts_with("https://") {
            return media::youtube_artwork_accent(&source);
        }
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .capture_artwork_accent()
    })
    .await
    .map_err(|error| format!("Artwork capture failed: {error}"))?
}

#[tauri::command]
fn toggle_playback(player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>) -> Result<(), String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .toggle_pause()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn get_playback_state(
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<PlaybackState, String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .playback_state()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn seek(seconds: f64, player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>) -> Result<(), String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .seek(seconds)
}

#[tauri::command]
fn set_volume(
    volume: f64,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<(), String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .set_volume(volume)
}

#[tauri::command]
fn toggle_mute(player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>) -> Result<(), String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .toggle_mute()
        .map_err(|error| error.to_string())
}
