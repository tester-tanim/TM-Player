#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod media;
mod media_session;
mod remote;
mod spectrum;
mod ytdlp;

use media::{
    current_unix_secs, is_youtube_video_url, probe_stream, resolve_page_stream,
    store_cached_stream, validate_stream_url, youtube_artwork_accent, AudioDevice, Chapter,
    MediaPlayer, PlaybackState, PlaylistEntry, ResolvedStream, StreamProbe,
};
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};
use ytdlp::YtDlp;

const HELPER_MISSING: &str =
    "YouTube support is not installed. Add it in Settings → YouTube support.";

struct AppState {
    remote: remote::RemoteServer,
    media_session: media_session::MediaSession,
    player: Arc<Mutex<MediaPlayer>>,
    latest_load_id: Arc<AtomicU64>,
    initial_file: Mutex<Option<String>>,
    stream_cache: Arc<Mutex<HashMap<String, ResolvedStream>>>,
    yt_dlp: Arc<YtDlp>,
}

#[derive(Serialize, Default)]
struct StreamOpenResult {
    opened: bool,
    title: Option<String>,
    accent: Option<String>,
    /// The link was a web page, so the title and accent come from yt-dlp.
    resolved_page: bool,
    /// The entries, when the link turned out to be a playlist. Nothing is opened then.
    playlist: Vec<PlaylistEntry>,
}

const MEDIA_EXTENSIONS: [&str; 17] = [
    "mp4", "mkv", "avi", "mov", "webm", "m4v", "wmv", "flv", "ts", "mp3", "flac", "wav", "m4a",
    "aac", "ogg", "opus", "wma",
];

fn is_media_file(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| MEDIA_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

fn collect_media(directory: &std::path::Path, recursive: bool, depth: u32, out: &mut Vec<String>) {
    if out.len() >= 20_000 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if recursive && depth < 8 {
                collect_media(&path, recursive, depth + 1, out);
            }
        } else if is_media_file(&path) {
            out.push(path.to_string_lossy().into_owned());
        }
    }
}

/// Lists media files in a folder (or the folder containing a file), sorted by name.
#[tauri::command]
async fn list_media_folder(path: String, recursive: bool) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let given = PathBuf::from(&path);
        let directory = if given.is_dir() {
            given
        } else {
            given
                .parent()
                .map(PathBuf::from)
                .ok_or_else(|| "Could not find the containing folder.".to_string())?
        };
        let mut files = Vec::new();
        collect_media(&directory, recursive, 0, &mut files);
        files.sort_by_key(|file| file.to_lowercase());
        Ok(files)
    })
    .await
    .map_err(|error| format!("Folder scan failed: {error}"))?
}

fn find_initial_cli_file() -> Option<String> {
    std::env::args_os()
        .skip(1)
        .map(PathBuf::from)
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            let opened = args
                .iter()
                .skip(1)
                .map(PathBuf::from)
                .find(|path| path.is_file());
            if let Some(path) = opened {
                let _ = app.emit("open-external", path.to_string_lossy().into_owned());
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .invoke_handler(tauri::generate_handler![
            take_initial_file,
            list_media_folder,
            open_media,
            open_stream,
            get_adaptive_accent,
            get_audio_artwork,
            load_subtitle,
            toggle_playback,
            set_paused,
            set_night_mode,
            update_media_session,
            get_playback_state,
            seek,
            set_volume,
            set_speed,
            set_audio_track,
            set_subtitle_track,
            set_subtitle_delay,
            set_audio_delay,
            frame_step,
            list_audio_devices,
            set_audio_device,
            helper_installed,
            install_helper,
            set_equalizer,
            set_ab_loop,
            get_chapters,
            get_spectrum,
            get_lyrics,
            remote_start,
            remote_stop,
            remote_status,
            remote_set_state,
            set_video_adjust,
            set_subtitle_style,
            take_screenshot,
            set_muted,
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

            let handle = app.handle().clone();
            let yt_dlp = YtDlp::new(
                app.path().app_local_data_dir()?.join("yt-dlp"),
                move |downloading| {
                    let _ = handle.emit("helper-download", downloading);
                },
            );

            app.manage(AppState {
                remote: remote::RemoteServer::default(),
                media_session: Default::default(),
                player: Arc::new(Mutex::new(MediaPlayer::new(window_id)?)),
                latest_load_id: Arc::new(AtomicU64::new(0)),
                initial_file: Mutex::new(find_initial_cli_file()),
                stream_cache: Arc::new(Mutex::new(HashMap::new())),
                yt_dlp,
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Tauri application");
}

fn configure_libmpv_search_path(app: &tauri::App) -> Result<(), String> {
    // libmpv-2.dll is statically imported, so Windows resolves it from the executable
    // directory before main() runs (ensured by build.rs and tauri.conf.json). Calling
    // SetDllDirectoryW here removes the CWD from the search order and locates companion DLLs.
    let executable =
        std::env::current_exe().map_err(|error| format!("Could not locate TM Player: {error}"))?;
    let executable_dir = executable
        .parent()
        .ok_or_else(|| "Could not locate the TM Player application directory.".to_string())?;
    let resource_dir = app
        .path()
        .resource_dir()
        .map_err(|error| format!("Could not locate TM Player resources: {error}"))?;

    let dll_directory = [executable_dir.to_path_buf(), resource_dir]
        .into_iter()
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
fn take_initial_file(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    Ok(state
        .initial_file
        .lock()
        .map_err(|_| "initial file lock failed".to_string())?
        .take())
}

#[tauri::command]
async fn open_media(
    path: String,
    state: tauri::State<'_, AppState>,
) -> Result<bool, String> {
    let load_id = state.latest_load_id.fetch_add(1, Ordering::AcqRel) + 1;
    let player = Arc::clone(&state.player);
    let latest_load_id = Arc::clone(&state.latest_load_id);
    tauri::async_runtime::spawn_blocking(move || {
        if latest_load_id.load(Ordering::Acquire) != load_id {
            return Ok(false);
        }
        let mut guard = player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?;
        if latest_load_id.load(Ordering::Acquire) != load_id {
            return Ok(false);
        }
        // Only real files: mpv would otherwise also open network URLs and special schemes.
        if !std::path::Path::new(&path).is_file() {
            return Err("That file could not be found.".to_string());
        }
        guard.open(&path).map_err(|error| error.to_string())?;
        Ok(true)
    })
    .await
    .map_err(|error| format!("Media opening failed: {error}"))?
}

/// Plays a network link: a media file, a live stream, a playlist or a web page with a video.
#[tauri::command]
async fn open_stream(
    url: String,
    fetch_accent: bool,
    bypass_cache: Option<bool>,
    state: tauri::State<'_, AppState>,
) -> Result<StreamOpenResult, String> {
    let load_id = state.latest_load_id.fetch_add(1, Ordering::AcqRel) + 1;
    let player = Arc::clone(&state.player);
    let latest_load_id = Arc::clone(&state.latest_load_id);
    let stream_cache = Arc::clone(&state.stream_cache);
    let yt_dlp = Arc::clone(&state.yt_dlp);
    let bypass_cache = bypass_cache.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let url = validate_stream_url(&url)?;
        let superseded = || latest_load_id.load(Ordering::Acquire) != load_id;

        // Only web pages that yt-dlp had to resolve are kept here.
        let cached = if bypass_cache {
            if let Ok(mut cache) = stream_cache.lock() {
                cache.remove(&url);
            }
            None
        } else {
            let now = current_unix_secs();
            stream_cache
                .lock()
                .ok()
                .and_then(|cache| cache.get(&url).filter(|entry| entry.is_fresh(now)).cloned())
        };

        // None means mpv can play the link as it is.
        let page = match cached {
            Some(mut entry) => {
                if fetch_accent && !entry.accent_attempted {
                    entry.accent = yt_dlp
                        .installed()
                        .and_then(|tool| youtube_artwork_accent(&tool, &url).ok().flatten());
                    entry.accent_attempted = true;
                    if let Ok(mut cache) = stream_cache.lock() {
                        store_cached_stream(&mut cache, url.clone(), entry.clone());
                    }
                }
                Some(entry)
            }
            None => {
                // Why mpv could not read the link, if it could not.
                let mut unreadable = None;
                // YouTube links are always pages, so there is no point probing them.
                let needs_resolving = is_youtube_video_url(&url)
                    || match probe_stream(&url, superseded)? {
                        None => return Ok(StreamOpenResult::default()),
                        Some(StreamProbe::Media) => false,
                        Some(StreamProbe::Playlist(playlist)) if playlist.is_empty() => {
                            return Err("That playlist has no links that can be played.".into());
                        }
                        Some(StreamProbe::Playlist(playlist)) => {
                            return Ok(StreamOpenResult {
                                playlist,
                                ..Default::default()
                            });
                        }
                        Some(StreamProbe::Unreadable(reason)) => {
                            if !url.starts_with("http") {
                                return Err(format!("Could not play this link: {reason}."));
                            }
                            unreadable = Some(reason);
                            true
                        }
                    };
                if needs_resolving {
                    // Nothing is downloaded unless the viewer chose to add it.
                    let Some(mut tool) = yt_dlp.installed() else {
                        return Err(match unreadable {
                            None => HELPER_MISSING.to_string(),
                            Some(reason) => format!(
                                "Could not play this link: {reason}. If it is a video web page, add YouTube support in Settings → YouTube support."
                            ),
                        });
                    };
                    let mut resolved = match resolve_page_stream(&tool, &url, fetch_accent) {
                        Ok(resolved) => resolved,
                        // Sites change often, so a newer yt-dlp may already handle this page.
                        Err(error) => match yt_dlp.update(superseded) {
                            Some(newer) => {
                                tool = newer;
                                resolve_page_stream(&tool, &url, fetch_accent)?
                            }
                            None => return Err(error),
                        },
                    };
                    let mut answers = resolved.answers(superseded);
                    // A second request usually gets addresses that work.
                    if !answers && !superseded() {
                        resolved = resolve_page_stream(&tool, &url, fetch_accent)?;
                        answers = resolved.answers(superseded);
                    }
                    if answers {
                        if let Ok(mut cache) = stream_cache.lock() {
                            store_cached_stream(&mut cache, url.clone(), resolved.clone());
                        }
                    }
                    Some(resolved)
                } else {
                    None
                }
            }
        };

        if superseded() {
            return Ok(StreamOpenResult::default());
        }
        let mut guard = player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?;
        if superseded() {
            return Ok(StreamOpenResult::default());
        }
        let result = match page {
            Some(stream) => {
                let result = StreamOpenResult {
                    opened: true,
                    title: stream.title.clone(),
                    accent: stream.accent.clone(),
                    resolved_page: true,
                    ..Default::default()
                };
                guard
                    .open_page_stream(stream)
                    .map_err(|error| error.to_string())?;
                result
            }
            None => {
                guard.open(&url).map_err(|error| error.to_string())?;
                StreamOpenResult {
                    opened: true,
                    ..Default::default()
                }
            }
        };
        Ok(result)
    })
    .await
    .map_err(|error| format!("Opening the link failed: {error}"))?
}

#[tauri::command]
fn helper_installed(state: tauri::State<'_, AppState>) -> bool {
    state.yt_dlp.installed().is_some()
}

#[tauri::command]
async fn install_helper(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let yt_dlp = Arc::clone(&state.yt_dlp);
    tauri::async_runtime::spawn_blocking(move || yt_dlp.install())
        .await
        .map_err(|error| format!("Installing YouTube support failed: {error}"))?
}

#[tauri::command]
async fn get_audio_artwork(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        let screenshot_path = {
            let guard = player
                .lock()
                .map_err(|_| "media player lock failed".to_string())?;
            guard.prepare_artwork_screenshot()?
        };
        match screenshot_path {
            Some(path) => media::read_artwork_data_url_and_cleanup(&path).map(Some),
            None => Ok(None),
        }
    })
    .await
    .map_err(|error| format!("Artwork capture failed: {error}"))?
}

#[tauri::command]
async fn load_subtitle(path: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    if !std::path::Path::new(&path).is_file() {
        return Err("That subtitle file could not be found.".to_string());
    }
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .load_subtitle(&path)
    })
    .await
    .map_err(|error| format!("Subtitle load failed: {error}"))?
}

#[tauri::command]
async fn get_adaptive_accent(
    source: String,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    let player = Arc::clone(&state.player);
    let yt_dlp = Arc::clone(&state.yt_dlp);
    tauri::async_runtime::spawn_blocking(move || {
        if is_youtube_video_url(&source) {
            return match yt_dlp.installed() {
                Some(tool) => youtube_artwork_accent(&tool, &source),
                None => Ok(None),
            };
        }
        let screenshot_path = {
            let guard = player
                .lock()
                .map_err(|_| "media player lock failed".to_string())?;
            guard.prepare_artwork_screenshot()?
        };
        let Some(path) = screenshot_path else {
            return Ok(None);
        };
        media::read_artwork_accent_and_cleanup(&path)
    })
    .await
    .map_err(|error| format!("Artwork capture failed: {error}"))?
}

#[tauri::command]
async fn toggle_playback(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .toggle_pause()
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Playback toggle failed: {error}"))?
}

#[tauri::command]
async fn set_paused(paused: bool, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_paused(paused)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Playback update failed: {error}"))?
}

#[tauri::command]
async fn set_night_mode(enabled: bool, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_night_mode(enabled)
    })
    .await
    .map_err(|error| format!("Night mode update failed: {error}"))?
}

// Not async: Windows media controls belong to the window, so they stay on the main thread.
#[tauri::command]
fn update_media_session(
    now_playing: media_session::NowPlaying,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    state.media_session.update(&app, &now_playing)
}

#[tauri::command]
async fn get_playback_state(
    state: tauri::State<'_, AppState>,
) -> Result<Option<PlaybackState>, String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .playback_state()
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Playback state check failed: {error}"))?
}

#[tauri::command]
async fn seek(seconds: f64, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .seek(seconds)
    })
    .await
    .map_err(|error| format!("Seek failed: {error}"))?
}

#[tauri::command]
async fn set_volume(volume: f64, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_volume(volume)
    })
    .await
    .map_err(|error| format!("Volume update failed: {error}"))?
}

#[tauri::command]
async fn set_speed(speed: f64, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_speed(speed)
    })
    .await
    .map_err(|error| format!("Playback speed update failed: {error}"))?
}

#[tauri::command]
async fn set_audio_track(track_id: i64, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_audio_track(track_id)
    })
    .await
    .map_err(|error| format!("Audio track update failed: {error}"))?
}

#[tauri::command]
async fn set_subtitle_track(
    track_id: Option<i64>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_subtitle_track(track_id)
    })
    .await
    .map_err(|error| format!("Subtitle track update failed: {error}"))?
}

#[tauri::command]
async fn set_subtitle_delay(
    seconds: f64,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_subtitle_delay(seconds)
    })
    .await
    .map_err(|error| format!("Subtitle delay update failed: {error}"))?
}

#[tauri::command]
async fn set_audio_delay(
    seconds: f64,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_audio_delay(seconds)
    })
    .await
    .map_err(|error| format!("Audio delay update failed: {error}"))?
}

#[tauri::command]
async fn frame_step(back: bool, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .frame_step(back)
    })
    .await
    .map_err(|error| format!("Frame step failed: {error}"))?
}

#[tauri::command]
async fn list_audio_devices(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<AudioDevice>, String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .audio_devices())
    })
    .await
    .map_err(|error| format!("Sound output lookup failed: {error}"))?
}

#[tauri::command]
async fn set_audio_device(name: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_audio_device(&name)
    })
    .await
    .map_err(|error| format!("Sound output change failed: {error}"))?
}

#[tauri::command]
async fn set_equalizer(gains: Vec<f64>, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_equalizer(&gains)
    })
    .await
    .map_err(|error| format!("Equalizer update failed: {error}"))?
}

#[tauri::command]
async fn take_screenshot(state: tauri::State<'_, AppState>) -> Result<String, String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .take_screenshot()
    })
    .await
    .map_err(|error| format!("Screenshot failed: {error}"))?
}

#[tauri::command]
async fn set_ab_loop(
    a: Option<f64>,
    b: Option<f64>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_ab_loop(a, b)
    })
    .await
    .map_err(|error| format!("Loop update failed: {error}"))?
}

#[tauri::command]
async fn get_chapters(state: tauri::State<'_, AppState>) -> Result<Vec<Chapter>, String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        Ok(player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .chapters())
    })
    .await
    .map_err(|error| format!("Chapter lookup failed: {error}"))?
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn set_video_adjust(
    brightness: i64,
    contrast: i64,
    saturation: i64,
    gamma: i64,
    rotate: i64,
    zoom: f64,
    aspect: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_video_adjust(brightness, contrast, saturation, gamma, rotate, zoom, &aspect)
    })
    .await
    .map_err(|error| format!("Video adjustment failed: {error}"))?
}

#[tauri::command]
async fn set_subtitle_style(
    scale: f64,
    position: i64,
    color: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_subtitle_style(scale, position, &color)
    })
    .await
    .map_err(|error| format!("Subtitle style update failed: {error}"))?
}

#[tauri::command]
async fn get_spectrum(path: String, start: f64) -> Result<spectrum::Spectrum, String> {
    if !std::path::Path::new(&path).is_file() || !start.is_finite() || start < 0.0 {
        return Err("That part of the file cannot be analysed.".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || spectrum::analyse(&path, start))
        .await
        .map_err(|error| format!("Audio analysis failed: {error}"))?
}

#[tauri::command]
async fn get_lyrics(path: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || MediaPlayer::read_lyrics(&path))
        .await
        .map_err(|error| format!("Lyrics lookup failed: {error}"))
}

#[tauri::command]
fn remote_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<remote::RemoteInfo, String> {
    state.remote.start(app)
}

#[tauri::command]
fn remote_stop(state: tauri::State<'_, AppState>) {
    state.remote.stop();
}

#[tauri::command]
fn remote_status(state: tauri::State<'_, AppState>) -> Option<remote::RemoteInfo> {
    state.remote.status()
}

#[tauri::command]
fn remote_set_state(json: String, state: tauri::State<'_, AppState>) {
    state.remote.set_state(json);
}

#[tauri::command]
async fn set_muted(muted: bool, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .set_muted(muted)
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Mute update failed: {error}"))?
}

#[tauri::command]
async fn toggle_mute(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let player = Arc::clone(&state.player);
    tauri::async_runtime::spawn_blocking(move || {
        player
            .lock()
            .map_err(|_| "media player lock failed".to_string())?
            .toggle_mute()
            .map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| format!("Mute toggle failed: {error}"))?
}
