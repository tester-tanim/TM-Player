#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod media;

use media::{resolve_youtube_stream, MediaPlayer, PlaybackState};
use std::sync::{Arc, Mutex};
use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            open_media,
            load_subtitle,
            open_youtube,
            get_adaptive_accent,
            set_paused,
            get_playback_state,
            set_playback_speed,
            set_repeat_one,
            get_audio_artwork,
            seek,
            set_volume,
            toggle_mute
        ])
        .setup(|app| {
            configure_libmpv_search_path(app)?;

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

fn configure_libmpv_search_path(app: &tauri::App) -> Result<(), String> {
    let executable =
        std::env::current_exe().map_err(|error| format!("Could not locate TM Player: {error}"))?;
    let executable_dir = executable
        .parent()
        .ok_or_else(|| "Could not locate the TM Player application directory.".to_string())?;
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|error| format!("Could not locate TM Player resources: {error}"))?;

    let candidates = [
        executable_dir.to_path_buf(),
        executable_dir.join("resources"),
        executable_dir.join("_up_").join("mpv-dev"),
        resource_dir.clone(),
        resource_dir.join("mpv-dev"),
        resource_dir.join("_up_").join("mpv-dev"),
    ];

    let dll_directory = candidates
        .iter()
        .find(|directory| directory.join("libmpv-2.dll").is_file())
        .ok_or_else(|| "The bundled libmpv-2.dll is missing. Reinstall TM Player.".to_string())?;

    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn SetDllDirectoryW(path: *const u16) -> i32;
        }

        let wide_path: Vec<u16> = dll_directory.as_os_str().encode_wide().chain([0]).collect();
        let result = unsafe { SetDllDirectoryW(wide_path.as_ptr()) };
        if result == 0 {
            return Err("Could not configure the libmpv DLL search path.".to_string());
        }
    }

    Ok(())
}

#[tauri::command]
async fn open_media(
    path: String,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<(), String> {
    let player = Arc::clone(&*player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .open(&path)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Media opening failed: {error}"))?
}

#[tauri::command]
async fn load_subtitle(
    path: String,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<(), String> {
    let player = Arc::clone(&*player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .load_subtitle(&path)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Subtitle loading failed: {error}"))?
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
async fn get_audio_artwork(
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<Option<String>, String> {
    let player = Arc::clone(&*player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .capture_artwork_data_url()
    })
    .await
    .map_err(|error| format!("Artwork capture failed: {error}"))?
}

#[tauri::command]
fn set_paused(
    paused: bool,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<(), String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .set_paused(paused)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn get_playback_state(
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<Option<PlaybackState>, String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .playback_state()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_playback_speed(
    speed: f64,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<(), String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .set_playback_speed(speed)
}

#[tauri::command]
fn set_repeat_one(
    repeat: bool,
    player: tauri::State<'_, Arc<Mutex<MediaPlayer>>>,
) -> Result<(), String> {
    player
        .lock()
        .map_err(|_| "media player lock failed".to_string())?
        .set_repeat_one(repeat)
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
