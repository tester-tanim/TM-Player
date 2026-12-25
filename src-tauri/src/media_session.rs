//! Windows media controls: keyboard and headset media keys, and the system "now playing" card.
//! Button presses are forwarded to the UI, which owns the play queue.

use serde::{Deserialize, Serialize};
use souvlaki::{MediaControlEvent, SeekDirection};
use tauri::AppHandle;

/// Seconds moved by the rewind and fast-forward buttons.
const SKIP_SECONDS: f64 = 10.0;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct MediaKey {
    cmd: &'static str,
    value: Option<f64>,
}

#[derive(Deserialize)]
pub struct NowPlaying {
    title: String,
    artist: String,
    album: String,
    duration: f64,
    position: f64,
    playing: bool,
}

fn translate(event: MediaControlEvent) -> Option<MediaKey> {
    let signed = |direction, seconds: f64| match direction {
        SeekDirection::Forward => seconds,
        SeekDirection::Backward => -seconds,
    };
    let (cmd, value) = match event {
        MediaControlEvent::Play => ("play", None),
        MediaControlEvent::Pause | MediaControlEvent::Stop => ("pause", None),
        MediaControlEvent::Toggle => ("toggle", None),
        MediaControlEvent::Next => ("next", None),
        MediaControlEvent::Previous => ("prev", None),
        MediaControlEvent::Seek(direction) => ("seekby", Some(signed(direction, SKIP_SECONDS))),
        MediaControlEvent::SeekBy(direction, by) => {
            ("seekby", Some(signed(direction, by.as_secs_f64())))
        }
        MediaControlEvent::SetPosition(position) => ("seek", Some(position.0.as_secs_f64())),
        _ => return None,
    };
    Some(MediaKey { cmd, value })
}

/// Created on the first update, so TM Player claims the media keys only once something is open.
#[derive(Default)]
pub struct MediaSession {
    controls: std::sync::Mutex<Option<souvlaki::MediaControls>>,
}

impl MediaSession {
    pub fn update(&self, app: &AppHandle, now: &NowPlaying) -> Result<(), String> {
        use souvlaki::{MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig};
        use std::time::Duration;
        use tauri::{Emitter, Manager};

        let failed = |error: souvlaki::Error| format!("Media controls failed: {error}");
        let mut guard = self
            .controls
            .lock()
            .map_err(|_| "media controls lock failed".to_string())?;

        if guard.is_none() {
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| "main window is missing".to_string())?;
            let hwnd = window.hwnd().map_err(|error| error.to_string())?;
            let mut controls = MediaControls::new(PlatformConfig {
                display_name: "TM Player",
                dbus_name: "tm_player",
                hwnd: Some(hwnd.0.cast()),
            })
            .map_err(failed)?;
            let app = app.clone();
            controls
                .attach(move |event| {
                    if let Some(key) = translate(event) {
                        let _ = app.emit("media-key", key);
                    }
                })
                .map_err(failed)?;
            *guard = Some(controls);
        }

        let Some(controls) = guard.as_mut() else {
            return Ok(());
        };
        let seconds = |value: f64| Duration::try_from_secs_f64(value).unwrap_or_default();
        // Empty strings rather than None: Windows otherwise keeps the previous track's values.
        controls
            .set_metadata(MediaMetadata {
                title: Some(&now.title),
                artist: Some(&now.artist),
                album: Some(&now.album),
                duration: Some(seconds(now.duration)),
                cover_url: None,
            })
            .map_err(failed)?;
        let progress = Some(MediaPosition(seconds(now.position)));
        controls
            .set_playback(if now.playing {
                MediaPlayback::Playing { progress }
            } else {
                MediaPlayback::Paused { progress }
            })
            .map_err(failed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use souvlaki::MediaPosition;
    use std::time::Duration;

    #[test]
    fn translates_media_buttons_into_player_commands() {
        let key = |cmd, value| Some(MediaKey { cmd, value });
        assert_eq!(translate(MediaControlEvent::Play), key("play", None));
        assert_eq!(translate(MediaControlEvent::Stop), key("pause", None));
        assert_eq!(translate(MediaControlEvent::Previous), key("prev", None));
        assert_eq!(
            translate(MediaControlEvent::Seek(SeekDirection::Backward)),
            key("seekby", Some(-10.0))
        );
        assert_eq!(
            translate(MediaControlEvent::SetPosition(MediaPosition(Duration::from_secs(42)))),
            key("seek", Some(42.0))
        );
        assert_eq!(translate(MediaControlEvent::Quit), None);
    }
}
