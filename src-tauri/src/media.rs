use base64::Engine;
use image::DynamicImage;
use libmpv::Mpv;
use serde::Serialize;
use std::collections::HashMap;
use std::ffi::{c_char, c_double, c_int, c_void, CStr, CString};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use url::Url;

static ARTWORK_CAPTURE_ID: AtomicU64 = AtomicU64::new(0);
const MAX_ARTWORK_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_ARTWORK_PIXELS: u64 = 32_000_000;
const YT_DLP_TIMEOUT: Duration = Duration::from_secs(90);
const YT_DLP_POLL_INTERVAL: Duration = Duration::from_millis(50);
const YT_DLP_FORMAT: &str =
    "bestvideo[height<=1080][vcodec!*=av01]+bestaudio/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best";
const YT_STREAM_CACHE_LIMIT: usize = 32;
const YT_STREAM_EXPIRY_MARGIN_SECS: u64 = 300;
const YT_STREAM_DEFAULT_TTL_SECS: u64 = 600;
/// How long a link may take to answer before it is given up on.
const PROBE_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_PLAYLIST_ENTRIES: i64 = 1000;
/// Network protocols a link may use. Anything else, such as local files, is refused.
const STREAM_SCHEMES: [&str; 15] = [
    "http", "https", "rtsp", "rtsps", "rtmp", "rtmps", "rtmpt", "rtp", "udp", "mms", "mmsh",
    "mmst", "ftp", "ftps", "srt",
];
const INVALID_LINK: &str = "Enter a full link, such as https://..., rtsp://... or rtmp://...";
/// Above 100 the sound is amplified, for quiet videos.
const MAX_VOLUME: f64 = 200.0;
/// Night mode: turns loud parts down and lifts quiet ones.
const NIGHT_FILTER: &str =
    "lavfi=[acompressor=threshold=-24dB:ratio=4:attack=20:release=300:makeup=2]";

type ColorBin = (u8, u8, u8);
type ColorAccumulator = (u32, u32, u32, u32);

const MPV_FORMAT_STRING: c_int = 1;
const MPV_FORMAT_INT64: c_int = 4;
const MPV_FORMAT_NODE_ARRAY: c_int = 7;
const MPV_FORMAT_NODE_MAP: c_int = 8;

const MPV_EVENT_START_FILE: c_int = 6;
const MPV_EVENT_END_FILE: c_int = 7;
const MPV_EVENT_FILE_LOADED: c_int = 8;

const MPV_END_FILE_REASON_EOF: c_int = 0;
const MPV_END_FILE_REASON_ERROR: c_int = 4;
const MPV_END_FILE_REASON_REDIRECT: c_int = 5;

#[repr(C)]
#[derive(Clone, Copy)]
union MpvNodeData {
    string: *mut c_char,
    flag: c_int,
    int64: i64,
    double_: c_double,
    list: *mut MpvNodeList,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MpvNode {
    u: MpvNodeData,
    format: c_int,
}

#[repr(C)]
struct MpvNodeList {
    num: c_int,
    values: *mut MpvNode,
    keys: *mut *mut c_char,
}

#[repr(C)]
struct MpvEventStartFile {
    playlist_entry_id: i64,
}

#[repr(C)]
struct MpvEventEndFile {
    reason: c_int,
    error: c_int,
    playlist_entry_id: i64,
    playlist_insert_id: i64,
    playlist_insert_num_entries: c_int,
}

#[repr(C)]
struct MpvEvent {
    event_id: c_int,
    error: c_int,
    reply_userdata: u64,
    data: *mut c_void,
}

extern "C" {
    fn mpv_command(ctx: *mut c_void, args: *const *const c_char) -> c_int;
    fn mpv_command_node(ctx: *mut c_void, args: *mut MpvNode, result: *mut MpvNode) -> c_int;
    fn mpv_free_node_contents(node: *mut MpvNode);
    fn mpv_wait_event(ctx: *mut c_void, timeout: c_double) -> *mut MpvEvent;
    fn mpv_error_string(error: c_int) -> *const c_char;
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct MediaTrack {
    id: i64,
    track_type: String,
    title: Option<String>,
    lang: Option<String>,
    codec: Option<String>,
    selected: bool,
}

#[derive(Serialize)]
pub struct PlaybackState {
    position: f64,
    duration: Option<f64>,
    paused: bool,
    volume: f64,
    muted: bool,
    ended: bool,
    error: Option<String>,
    has_visual: bool,
    /// A stream that cannot be wound back to its start.
    live: bool,
    speed: f64,
    tracks: Vec<MediaTrack>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
}

#[derive(Serialize)]
pub struct Chapter {
    time: f64,
    title: String,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct AudioDevice {
    name: String,
    description: String,
}

pub struct MediaPlayer {
    mpv: Mpv,
    /// The sound output the viewer chose, used whenever it is plugged in.
    audio_device: String,
    expected_entry_id: Option<i64>,
    ended: bool,
    last_error: Option<String>,
    eq_filter: String,
    night_mode: bool,
    light_scaling: bool,
}

#[derive(Clone)]
pub struct ResolvedStream {
    video_url: String,
    audio_url: Option<String>,
    pub title: Option<String>,
    pub accent: Option<String>,
    pub accent_attempted: bool,
    expires_at: u64,
}

impl ResolvedStream {
    pub fn is_fresh(&self, now_secs: u64) -> bool {
        now_secs < self.expires_at
    }

    /// Whether the addresses can be read. YouTube refuses some of those it hands out.
    pub fn answers(&self, cancelled: impl Fn() -> bool) -> bool {
        [Some(&self.video_url), self.audio_url.as_ref()]
            .into_iter()
            .flatten()
            .all(|address| {
                !matches!(
                    probe_stream(address, &cancelled),
                    Ok(Some(StreamProbe::Unreadable(_)))
                )
            })
    }
}

pub fn current_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn stream_expiry_unix_secs(video_url: &str, audio_url: Option<&str>, now_secs: u64) -> u64 {
    let parse_expire = |raw: &str| -> Option<u64> {
        let parsed = Url::parse(raw).ok()?;
        parsed
            .query_pairs()
            .find(|(key, _)| key == "expire")
            .and_then(|(_, value)| value.parse::<u64>().ok())
    };
    let earliest = [Some(video_url), audio_url]
        .into_iter()
        .flatten()
        .filter_map(parse_expire)
        .min();
    match earliest {
        Some(expire) => expire.saturating_sub(YT_STREAM_EXPIRY_MARGIN_SECS),
        None => now_secs.saturating_add(YT_STREAM_DEFAULT_TTL_SECS),
    }
}

pub fn store_cached_stream(
    cache: &mut HashMap<String, ResolvedStream>,
    key: String,
    stream: ResolvedStream,
) {
    let now = current_unix_secs();
    cache.retain(|_, entry| entry.is_fresh(now));
    if cache.len() >= YT_STREAM_CACHE_LIMIT && !cache.contains_key(&key) {
        if let Some(oldest_key) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.expires_at)
            .map(|(entry_key, _)| entry_key.clone())
        {
            cache.remove(&oldest_key);
        }
    }
    cache.insert(key, stream);
}

/// Runs an mpv command with each argument passed separately, so paths need no quoting.
pub fn run_mpv_command(mpv: &Mpv, args: &[&str]) -> Result<(), libmpv::Error> {
    let c_args: Vec<CString> = args
        .iter()
        .map(|arg| CString::new(*arg))
        .collect::<Result<_, _>>()?;
    let mut ptrs: Vec<*const c_char> = c_args.iter().map(|arg| arg.as_ptr()).collect();
    ptrs.push(std::ptr::null());

    let status = unsafe { mpv_command(mpv.ctx.as_ptr().cast::<c_void>(), ptrs.as_ptr()) };
    if status < 0 {
        Err(libmpv::Error::Raw(status))
    } else {
        Ok(())
    }
}

/// Blocks until the loaded file has finished. False if that takes longer than `timeout`.
pub fn wait_until_file_ends(mpv: &Mpv, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let event = unsafe { mpv_wait_event(mpv.ctx.as_ptr().cast::<c_void>(), 0.1) };
        if !event.is_null() && unsafe { (*event).event_id } == MPV_EVENT_END_FILE {
            return true;
        }
    }
    false
}

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct PlaylistEntry {
    pub url: String,
    pub title: Option<String>,
}

/// What a network link turned out to be.
#[derive(Debug)]
pub enum StreamProbe {
    /// mpv can play the link itself.
    Media,
    /// A list of other links, such as an .m3u or .pls file.
    Playlist(Vec<PlaylistEntry>),
    /// mpv cannot read it. It may be a web page with a video on it.
    Unreadable(String),
}

/// Checks a link and tidies it up for mpv.
pub fn validate_stream_url(input: &str) -> Result<String, String> {
    let text = input.trim();
    let Some((scheme, rest)) = text.split_once("://") else {
        return Err(INVALID_LINK.to_string());
    };
    let scheme = scheme.to_ascii_lowercase();
    if !STREAM_SCHEMES.contains(&scheme.as_str())
        || rest.is_empty()
        || text.chars().any(char::is_control)
    {
        return Err(INVALID_LINK.to_string());
    }
    Ok(format!("{scheme}://{rest}"))
}

/// Loads a link in a second, silent player to see what it is, so that a bad link
/// leaves whatever is playing untouched. None if `cancelled` turned true meanwhile.
pub fn probe_stream(
    url: &str,
    cancelled: impl Fn() -> bool,
) -> Result<Option<StreamProbe>, String> {
    let failed = |error: libmpv::Error| format!("Could not check this link: {error}");
    let mpv = Mpv::with_initializer(|init| {
        init.set_property("vo", "null")?;
        init.set_property("ao", "null")?;
        init.set_property("pause", true)?;
        init.set_property("ytdl", false)?;
        Ok(())
    })
    .map_err(failed)?;
    run_mpv_command(&mpv, &["loadfile", url]).map_err(failed)?;

    let deadline = Instant::now() + PROBE_TIMEOUT;
    while Instant::now() < deadline {
        if cancelled() {
            return Ok(None);
        }
        let event = unsafe { mpv_wait_event(mpv.ctx.as_ptr().cast::<c_void>(), 0.1) };
        if event.is_null() {
            continue;
        }
        let event = unsafe { &*event };
        match event.event_id {
            MPV_EVENT_FILE_LOADED => return Ok(Some(StreamProbe::Media)),
            MPV_EVENT_END_FILE if !event.data.is_null() => {
                let end = unsafe { &*(event.data.cast::<MpvEventEndFile>()) };
                return Ok(Some(match end.reason {
                    MPV_END_FILE_REASON_REDIRECT => {
                        StreamProbe::Playlist(read_playlist(&mpv, url))
                    }
                    MPV_END_FILE_REASON_ERROR => {
                        StreamProbe::Unreadable(mpv_error_message(end.error))
                    }
                    _ => StreamProbe::Unreadable("there is nothing to play".to_string()),
                }));
            }
            _ => {}
        }
    }
    Err("The server took too long to answer.".to_string())
}

/// The links mpv found in the playlist at `source`. Entries that are not network links are
/// dropped, so a downloaded playlist cannot make the player open files on this computer.
fn read_playlist(mpv: &Mpv, source: &str) -> Vec<PlaylistEntry> {
    let base = Url::parse(source).ok();
    let count: i64 = mpv.get_property("playlist/count").unwrap_or(0);
    (0..count.min(MAX_PLAYLIST_ENTRIES))
        .filter_map(|index| {
            let url: String = mpv
                .get_property(&format!("playlist/{index}/filename"))
                .ok()?;
            let url = match &base {
                Some(base) => keep_on_server(url, base),
                None => url,
            };
            let url = validate_stream_url(&url).ok()?;
            let title = mpv
                .get_property::<String>(&format!("playlist/{index}/title"))
                .ok()
                .filter(|title| !title.trim().is_empty());
            Some(PlaylistEntry { url, title })
        })
        .collect()
}

/// mpv reads "/name.mp3" in a playlist as a path on this computer ("C:\name.mp3"). In a
/// playlist from a server it means a path on that server, which is where this points it.
fn keep_on_server(entry: String, base: &Url) -> String {
    if entry.contains("://") {
        return entry;
    }
    let path = match entry.as_bytes() {
        [drive, b':', ..] if drive.is_ascii_alphabetic() => &entry[2..],
        _ => &entry,
    }
    .replace('\\', "/");
    match base.join(&path) {
        Ok(joined) if path.starts_with('/') => joined.into(),
        _ => entry,
    }
}

/// True above roughly 4K at 24 fps or 1440p at 54 fps.
fn needs_light_scaling(width: i64, height: i64, fps: f64) -> bool {
    const MAX_PIXELS_PER_SECOND: f64 = 200_000_000.0;
    (width * height) as f64 * fps > MAX_PIXELS_PER_SECOND
}

impl MediaPlayer {
    pub fn new(window_id: Option<i64>) -> Result<Self, libmpv::Error> {
        let mpv = Mpv::with_initializer(|init| {
            init.set_property("audio-display", "embedded-first")?;
            init.set_property("hwdec", "auto-safe")?;
            // Pages are resolved with the player's own yt-dlp, not with whatever this PC has installed.
            init.set_property("ytdl", false)?;
            init.set_property("volume-max", MAX_VOLUME)?;
            init.set_property("volume", 70.0)?;
            if let Some(window_id) = window_id {
                init.set_property("wid", window_id)?;
            }
            Ok(())
        })?;
        Ok(Self {
            mpv,
            expected_entry_id: None,
            ended: false,
            last_error: None,
            eq_filter: String::new(),
            night_mode: false,
            audio_device: "auto".to_string(),
            light_scaling: false,
        })
    }

    pub fn open(&mut self, path: &str) -> Result<(), libmpv::Error> {
        self.drain_events();
        self.follow_audio_device();
        let entry_id = self.load_file(path, &[])?;
        self.expected_entry_id = entry_id;
        self.ended = false;
        self.last_error = None;
        self.mpv.set_property("pause", false)?;
        Ok(())
    }

    pub fn open_page_stream(
        &mut self,
        stream: ResolvedStream,
    ) -> Result<(), libmpv::Error> {
        self.drain_events();
        self.follow_audio_device();
        let mut options = Vec::new();
        if let Some(audio) = stream.audio_url.as_deref() {
            options.push(("audio-file", audio));
        }
        // Without this the title would be the stream's address.
        if let Some(title) = stream.title.as_deref() {
            options.push(("force-media-title", title));
        }
        let entry_id = self.load_file(&stream.video_url, &options)?;
        self.expected_entry_id = entry_id;
        self.ended = false;
        self.last_error = None;
        self.mpv.set_property("pause", false)?;
        Ok(())
    }

    fn load_file(
        &self,
        url: &str,
        options: &[(&str, &str)],
    ) -> Result<Option<i64>, libmpv::Error> {
        let cmd = CString::new("loadfile")?;
        let url = CString::new(url)?;
        let flags = CString::new("replace")?;
        let mut nodes = vec![
            MpvNode {
                u: MpvNodeData {
                    string: cmd.as_ptr().cast_mut(),
                },
                format: MPV_FORMAT_STRING,
            },
            MpvNode {
                u: MpvNodeData {
                    string: url.as_ptr().cast_mut(),
                },
                format: MPV_FORMAT_STRING,
            },
            MpvNode {
                u: MpvNodeData {
                    string: flags.as_ptr().cast_mut(),
                },
                format: MPV_FORMAT_STRING,
            },
        ];

        // Keep CStrings and map storage alive until mpv_command_node returns.
        let keys = options
            .iter()
            .map(|(key, _)| CString::new(*key))
            .collect::<Result<Vec<_>, _>>()?;
        let values = options
            .iter()
            .map(|(_, value)| CString::new(*value))
            .collect::<Result<Vec<_>, _>>()?;
        let mut key_ptrs: Vec<*mut c_char> =
            keys.iter().map(|key| key.as_ptr().cast_mut()).collect();
        let mut value_nodes: Vec<MpvNode> = values
            .iter()
            .map(|value| MpvNode {
                u: MpvNodeData {
                    string: value.as_ptr().cast_mut(),
                },
                format: MPV_FORMAT_STRING,
            })
            .collect();
        let mut option_list = MpvNodeList {
            num: options.len() as c_int,
            values: value_nodes.as_mut_ptr(),
            keys: key_ptrs.as_mut_ptr(),
        };
        if !options.is_empty() {
            nodes.push(MpvNode {
                u: MpvNodeData { int64: -1 },
                format: MPV_FORMAT_INT64,
            });
            nodes.push(MpvNode {
                u: MpvNodeData {
                    list: &mut option_list,
                },
                format: MPV_FORMAT_NODE_MAP,
            });
        }

        let mut arg_list = MpvNodeList {
            num: nodes.len() as c_int,
            values: nodes.as_mut_ptr(),
            keys: std::ptr::null_mut(),
        };
        let mut args_node = MpvNode {
            u: MpvNodeData {
                list: &mut arg_list,
            },
            format: MPV_FORMAT_NODE_ARRAY,
        };
        let mut result = MpvNode {
            u: MpvNodeData { int64: 0 },
            format: 0,
        };

        let status = unsafe {
            mpv_command_node(
                self.mpv.ctx.as_ptr().cast::<c_void>(),
                &mut args_node,
                &mut result,
            )
        };
        if status < 0 {
            return Err(libmpv::Error::Raw(status));
        }

        let entry_id = extract_playlist_entry_id(&result);
        unsafe { mpv_free_node_contents(&mut result) };
        Ok(entry_id)
    }

    fn run_command(&self, args: &[&str]) -> Result<(), libmpv::Error> {
        run_mpv_command(&self.mpv, args)
    }

    fn drain_events(&mut self) {
        let ctx = self.mpv.ctx.as_ptr().cast::<c_void>();
        loop {
            let event_ptr = unsafe { mpv_wait_event(ctx, 0.0) };
            if event_ptr.is_null() {
                break;
            }
            let event = unsafe { &*event_ptr };
            if event.event_id == 0 {
                break;
            }

            match event.event_id {
                MPV_EVENT_START_FILE if !event.data.is_null() => {
                    let start = unsafe { &*(event.data.cast::<MpvEventStartFile>()) };
                    if self.expected_entry_id.is_none()
                        || self.expected_entry_id == Some(start.playlist_entry_id)
                    {
                        self.ended = false;
                        self.last_error = None;
                    }
                }
                MPV_EVENT_END_FILE if !event.data.is_null() => {
                    let end = unsafe { &*(event.data.cast::<MpvEventEndFile>()) };
                    let is_current = self.expected_entry_id.is_none()
                        || self.expected_entry_id == Some(end.playlist_entry_id);
                    if !is_current {
                        continue;
                    }
                    match end.reason {
                        MPV_END_FILE_REASON_EOF => {
                            self.ended = true;
                        }
                        MPV_END_FILE_REASON_ERROR => {
                            self.ended = true;
                            let message = mpv_error_message(end.error);
                            self.last_error = Some(format!("Playback failed: {message}"));
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
    }

    pub fn toggle_pause(&mut self) -> Result<(), libmpv::Error> {
        let paused: bool = self.mpv.get_property("pause")?;
        self.mpv.set_property("pause", !paused)
    }

    pub fn set_paused(&mut self, paused: bool) -> Result<(), libmpv::Error> {
        self.mpv.set_property("pause", paused)
    }

    pub fn playback_state(&mut self) -> Result<Option<PlaybackState>, libmpv::Error> {
        self.drain_events();

        let position = match self.mpv.get_property("time-pos") {
            Ok(position) => position,
            Err(error) if is_property_unavailable(&error) => {
                if self.ended || self.last_error.is_some() {
                    let volume = self.mpv.get_property("volume").unwrap_or(70.0);
                    let muted = self.mpv.get_property("mute").unwrap_or(false);
                    let speed = self.mpv.get_property("speed").unwrap_or(1.0);
                    return Ok(Some(PlaybackState {
                        position: 0.0,
                        duration: None,
                        paused: true,
                        volume,
                        muted,
                        ended: self.ended,
                        error: self.last_error.take(),
                        has_visual: false,
                        live: false,
                        speed,
                        tracks: Vec::new(),
                        title: None,
                        artist: None,
                        album: None,
                    }));
                }
                return Ok(None);
            }
            Err(error) => return Err(error),
        };
        let duration = match self.mpv.get_property("duration") {
            Ok(duration) => Some(duration),
            Err(error) if is_property_unavailable(&error) => None,
            Err(error) => return Err(error),
        };
        // A picture setting that fails must not stop playback.
        let _ = self.match_scaling_to_video();
        let (has_visual, tracks) = self.inspect_tracks();
        let speed = self.mpv.get_property("speed").unwrap_or(1.0);

        Ok(Some(PlaybackState {
            position,
            duration,
            paused: self.mpv.get_property("pause")?,
            volume: self.mpv.get_property("volume")?,
            muted: self.mpv.get_property("mute")?,
            ended: self.ended,
            error: self.last_error.take(),
            has_visual,
            // "Partially" means only what is still buffered can be revisited.
            live: !self.mpv.get_property("seekable").unwrap_or(true)
                || self.mpv.get_property("partially-seekable").unwrap_or(false),
            speed,
            tracks,
            title: self.tagged_title(),
            artist: self.optional_metadata("metadata/by-key/artist"),
            album: self.optional_metadata("metadata/by-key/album"),
        }))
    }

    /// mpv's default scalers are too slow for 4K at 60 fps on integrated graphics and drop half the
    /// frames, so heavy video gets cheaper ones. Everything lighter keeps the better picture.
    fn match_scaling_to_video(&mut self) -> Result<(), libmpv::Error> {
        let (Ok(width), Ok(height)) = (
            self.mpv.get_property::<i64>("video-params/w"),
            self.mpv.get_property::<i64>("video-params/h"),
        ) else {
            return Ok(());
        };
        let fps = self.mpv.get_property::<f64>("container-fps").unwrap_or(60.0);
        let light = needs_light_scaling(width, height, fps);
        if light == self.light_scaling {
            return Ok(());
        }
        let (cscale, dscale, precise) =
            if light { ("bilinear", "bilinear", "no") } else { ("", "hermite", "yes") };
        self.mpv.set_property("cscale", cscale)?;
        self.mpv.set_property("dscale", dscale)?;
        self.mpv.set_property("correct-downscaling", precise)?;
        self.mpv.set_property("linear-downscaling", precise)?;
        self.light_scaling = light;
        Ok(())
    }

    fn optional_metadata(&self, property: &str) -> Option<String> {
        self.mpv
            .get_property::<String>(property)
            .ok()
            .filter(|value| !value.trim().is_empty())
    }

    /// The title the media carries, or a radio station's name. Without either, mpv answers
    /// with the file name, which would hide the better name a playlist may have given.
    fn tagged_title(&self) -> Option<String> {
        let file_name = self.optional_metadata("filename");
        self.optional_metadata("media-title")
            .filter(|title| Some(title) != file_name.as_ref())
            .or_else(|| self.optional_metadata("metadata/by-key/icy-name"))
    }

    pub fn load_subtitle(&self, path: &str) -> Result<(), String> {
        self.run_command(&["sub-add", path, "select"])
            .map_err(|error| format!("Could not load subtitles: {error}"))
    }

    fn inspect_tracks(&self) -> (bool, Vec<MediaTrack>) {
        let track_count: i64 = self.mpv.get_property("track-list/count").unwrap_or(0);
        let mut has_visual = false;
        let mut tracks = Vec::new();

        for index in 0..track_count {
            let track_type: String =
                match self.mpv.get_property(&format!("track-list/{index}/type")) {
                    Ok(value) => value,
                    Err(_) => continue,
                };
            let selected: bool = self
                .mpv
                .get_property(&format!("track-list/{index}/selected"))
                .unwrap_or(false);

            if track_type == "video" {
                // Cover art embedded in a song arrives as a video track; it is still audio.
                let cover_art: bool = self
                    .mpv
                    .get_property(&format!("track-list/{index}/albumart"))
                    .unwrap_or(false);
                if selected && !cover_art {
                    has_visual = true;
                }
                continue;
            }
            if track_type != "audio" && track_type != "sub" {
                continue;
            }

            let id: i64 = match self.mpv.get_property(&format!("track-list/{index}/id")) {
                Ok(value) => value,
                Err(_) => continue,
            };
            let title = self
                .mpv
                .get_property::<String>(&format!("track-list/{index}/title"))
                .ok()
                .filter(|value| !value.trim().is_empty());
            let lang = self
                .mpv
                .get_property::<String>(&format!("track-list/{index}/lang"))
                .ok()
                .filter(|value| !value.trim().is_empty());
            let codec = self
                .mpv
                .get_property::<String>(&format!("track-list/{index}/codec"))
                .ok()
                .filter(|value| !value.trim().is_empty());

            tracks.push(MediaTrack {
                id,
                track_type,
                title,
                lang,
                codec,
                selected,
            });
        }

        (has_visual, tracks)
    }

    pub fn seek(&mut self, seconds: f64) -> Result<(), String> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("Seek position must be a non-negative number".to_string());
        }

        self.run_command(&["seek", &seconds.to_string(), "absolute+exact"])
            .map_err(|error| error.to_string())
    }

    pub fn set_volume(&mut self, volume: f64) -> Result<(), String> {
        if !volume.is_finite() || !(0.0..=MAX_VOLUME).contains(&volume) {
            return Err(format!("Volume must be between 0 and {MAX_VOLUME}"));
        }

        self.mpv
            .set_property("volume", volume)
            .map_err(|error| error.to_string())
    }

    pub fn set_speed(&mut self, speed: f64) -> Result<(), String> {
        if !speed.is_finite() || !(0.25..=4.0).contains(&speed) {
            return Err("Playback speed must be between 0.25 and 4".to_string());
        }

        self.mpv
            .set_property("speed", speed)
            .map_err(|error| error.to_string())
    }

    /// The system default ("auto") and every output that is plugged in.
    pub fn audio_devices(&self) -> Vec<AudioDevice> {
        let count: i64 = self.mpv.get_property("audio-device-list/count").unwrap_or(0);
        (0..count)
            .filter_map(|index| {
                let name: String = self
                    .mpv
                    .get_property(&format!("audio-device-list/{index}/name"))
                    .ok()?;
                // mpv also lists other ways of reaching the same outputs.
                if name != "auto" && !name.starts_with("wasapi/") {
                    return None;
                }
                let description = self
                    .mpv
                    .get_property(&format!("audio-device-list/{index}/description"))
                    .unwrap_or_else(|_| name.clone());
                Some(AudioDevice { name, description })
            })
            .collect()
    }

    pub fn set_audio_device(&mut self, name: &str) -> Result<(), String> {
        self.audio_device = name.to_string();
        let target = self.usable_audio_device();
        self.mpv
            .set_property("audio-device", target.as_str())
            .map_err(|error| error.to_string())
    }

    /// The chosen output, or the system default while it is unplugged: mpv would
    /// otherwise play without sound.
    fn usable_audio_device(&self) -> String {
        let chosen = &self.audio_device;
        if chosen != "auto" && self.audio_devices().iter().any(|device| &device.name == chosen) {
            chosen.clone()
        } else {
            "auto".to_string()
        }
    }

    /// Devices come and go, so the choice is checked again before each file.
    fn follow_audio_device(&self) {
        if self.audio_device != "auto" {
            let _ = self
                .mpv
                .set_property("audio-device", self.usable_audio_device().as_str());
        }
    }

    /// Positive values make the sound later, negative ones earlier.
    pub fn set_audio_delay(&mut self, seconds: f64) -> Result<(), String> {
        if !seconds.is_finite() || !(-60.0..=60.0).contains(&seconds) {
            return Err("Audio delay must be between -60 and 60 seconds".to_string());
        }

        self.mpv
            .set_property("audio-delay", seconds)
            .map_err(|error| error.to_string())
    }

    /// Shows the next or the previous picture and stays paused on it.
    pub fn frame_step(&mut self, back: bool) -> Result<(), String> {
        let command = if back { "frame-back-step" } else { "frame-step" };
        self.run_command(&[command])
            .map_err(|error| error.to_string())
    }

    pub fn set_audio_track(&mut self, track_id: i64) -> Result<(), String> {
        if track_id < 1 {
            return Err("Audio track ID must be positive".to_string());
        }

        self.mpv
            .set_property("aid", track_id)
            .map_err(|error| error.to_string())
    }

    pub fn set_subtitle_track(&mut self, track_id: Option<i64>) -> Result<(), String> {
        match track_id {
            Some(id) if id >= 1 => self
                .mpv
                .set_property("sid", id)
                .map_err(|error| error.to_string()),
            Some(_) => Err("Subtitle track ID must be positive".to_string()),
            None => self
                .mpv
                .set_property("sid", "no")
                .map_err(|error| error.to_string()),
        }
    }

    pub fn set_subtitle_delay(&mut self, seconds: f64) -> Result<(), String> {
        if !seconds.is_finite() || !(-60.0..=60.0).contains(&seconds) {
            return Err("Subtitle delay must be between -60 and 60 seconds".to_string());
        }

        self.mpv
            .set_property("sub-delay", seconds)
            .map_err(|error| error.to_string())
    }

    /// Applies a 10-band graphic equalizer. All-zero gains clear the filter.
    pub fn set_equalizer(&mut self, gains: &[f64]) -> Result<(), String> {
        const BANDS: [u32; 10] = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
        if gains.len() != BANDS.len() {
            return Err("Equalizer needs exactly 10 band gains".to_string());
        }
        if gains.iter().any(|gain| !gain.is_finite() || !(-12.0..=12.0).contains(gain)) {
            return Err("Equalizer gains must be between -12 and 12 dB".to_string());
        }

        let filter = if gains.iter().all(|gain| gain.abs() < 0.05) {
            String::new()
        } else {
            let bands: Vec<String> = BANDS
                .iter()
                .zip(gains)
                .filter(|(_, gain)| gain.abs() >= 0.05)
                .map(|(freq, gain)| format!("equalizer=f={freq}:width_type=o:w=1:g={gain:.1}"))
                .collect();
            format!("lavfi=[{}]", bands.join(","))
        };

        self.eq_filter = filter;
        self.apply_audio_filters()
    }

    pub fn set_night_mode(&mut self, enabled: bool) -> Result<(), String> {
        let previous = self.night_mode;
        self.night_mode = enabled;
        self.apply_audio_filters()
            .inspect_err(|_| self.night_mode = previous)
    }

    /// Applies the equalizer and night mode.
    fn apply_audio_filters(&mut self) -> Result<(), String> {
        let filters = self.audio_filters();
        self.mpv
            .set_property("af", filters.as_str())
            .map_err(|error| error.to_string())
    }

    fn audio_filters(&self) -> String {
        let night = if self.night_mode { NIGHT_FILTER } else { "" };
        [self.eq_filter.as_str(), night]
            .into_iter()
            .filter(|filter| !filter.is_empty())
            .collect::<Vec<_>>()
            .join(",")
    }

    /// Reads a synced-lyrics `.lrc` file stored next to the media file.
    pub fn read_lyrics(media_path: &str) -> Option<String> {
        let path = Path::new(media_path).with_extension("lrc");
        let metadata = std::fs::metadata(&path).ok()?;
        if !metadata.is_file() || metadata.len() > 1_000_000 {
            return None;
        }
        let bytes = std::fs::read(&path).ok()?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        Some(text.trim_start_matches(char::from_u32(0xFEFF).unwrap_or(' ')).to_string())
    }

    /// Saves the current frame (with subtitles) to Pictures/TM Player and returns the path.
    pub fn take_screenshot(&self) -> Result<String, String> {
        let base = std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .ok_or_else(|| "Could not locate your home folder.".to_string())?;
        let directory = base.join("Pictures").join("TM Player");
        std::fs::create_dir_all(&directory)
            .map_err(|error| format!("Could not create screenshot folder: {error}"))?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|elapsed| elapsed.as_millis())
            .unwrap_or(0);
        let path = directory.join(format!("TM Player {stamp}.png"));
        let path_str = path.to_string_lossy().into_owned();
        self.run_command(&["screenshot-to-file", &path_str, "subtitles"])
            .map_err(|error| format!("Screenshot failed: {error}"))?;
        Ok(path_str)
    }

    /// Sets (or clears, with `None`) the A-B repeat section.
    pub fn set_ab_loop(&mut self, a: Option<f64>, b: Option<f64>) -> Result<(), String> {
        for value in [a, b].into_iter().flatten() {
            if !value.is_finite() || value < 0.0 {
                return Err("Loop points must be non-negative numbers".to_string());
            }
        }
        let apply = |this: &mut Self, name: &str, value: Option<f64>| -> Result<(), String> {
            match value {
                Some(seconds) => this.mpv.set_property(name, seconds),
                None => this.mpv.set_property(name, "no"),
            }
            .map_err(|error| error.to_string())
        };
        apply(self, "ab-loop-a", a)?;
        apply(self, "ab-loop-b", b)
    }

    pub fn chapters(&self) -> Vec<Chapter> {
        let count: i64 = self.mpv.get_property("chapter-list/count").unwrap_or(0);
        (0..count.min(500))
            .filter_map(|index| {
                let time: f64 = self
                    .mpv
                    .get_property(&format!("chapter-list/{index}/time"))
                    .ok()?;
                let title: String = self
                    .mpv
                    .get_property(&format!("chapter-list/{index}/title"))
                    .unwrap_or_else(|_| format!("Chapter {}", index + 1));
                Some(Chapter { time, title })
            })
            .collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_video_adjust(
        &mut self,
        brightness: i64,
        contrast: i64,
        saturation: i64,
        gamma: i64,
        rotate: i64,
        zoom: f64,
        aspect: &str,
    ) -> Result<(), String> {
        for (name, value) in [
            ("brightness", brightness),
            ("contrast", contrast),
            ("saturation", saturation),
            ("gamma", gamma),
        ] {
            if !(-100..=100).contains(&value) {
                return Err(format!("{name} must be between -100 and 100"));
            }
        }
        if ![0, 90, 180, 270].contains(&rotate) {
            return Err("Rotation must be 0, 90, 180 or 270 degrees".to_string());
        }
        if !zoom.is_finite() || !(-2.0..=2.0).contains(&zoom) {
            return Err("Zoom must be between -2 and 2".to_string());
        }
        let aspect_value = match aspect {
            "" | "auto" => "-1",
            "16:9" | "4:3" | "21:9" | "1:1" | "2.35:1" => aspect,
            _ => return Err("Unsupported aspect ratio".to_string()),
        };
        let map = |error: libmpv::Error| error.to_string();
        self.mpv.set_property("brightness", brightness).map_err(map)?;
        self.mpv.set_property("contrast", contrast).map_err(map)?;
        self.mpv.set_property("saturation", saturation).map_err(map)?;
        self.mpv.set_property("gamma", gamma).map_err(map)?;
        self.mpv.set_property("video-rotate", rotate).map_err(map)?;
        self.mpv.set_property("video-zoom", zoom).map_err(map)?;
        self.mpv
            .set_property("video-aspect-override", aspect_value)
            .map_err(map)
    }

    pub fn set_subtitle_style(&mut self, scale: f64, position: i64, color: &str) -> Result<(), String> {
        if !scale.is_finite() || !(0.3..=3.0).contains(&scale) {
            return Err("Subtitle size must be between 0.3 and 3".to_string());
        }
        if !(0..=100).contains(&position) {
            return Err("Subtitle position must be between 0 and 100".to_string());
        }
        let valid_color = color.len() == 7
            && color.starts_with('#')
            && color[1..].chars().all(|c| c.is_ascii_hexdigit());
        if !valid_color {
            return Err("Subtitle color must look like #RRGGBB".to_string());
        }
        let map = |error: libmpv::Error| error.to_string();
        self.mpv.set_property("sub-scale", scale).map_err(map)?;
        self.mpv.set_property("sub-pos", position).map_err(map)?;
        self.mpv.set_property("sub-color", color).map_err(map)
    }

    pub fn set_muted(&mut self, muted: bool) -> Result<(), libmpv::Error> {
        self.mpv.set_property("mute", muted)
    }

    pub fn toggle_mute(&mut self) -> Result<(), libmpv::Error> {
        let muted: bool = self.mpv.get_property("mute")?;
        self.mpv.set_property("mute", !muted)
    }

    pub fn prepare_artwork_screenshot(&self) -> Result<Option<PathBuf>, String> {
        let track_count: i64 = self
            .mpv
            .get_property("track-list/count")
            .map_err(|error| error.to_string())?;
        if track_count == 0 {
            return Err("Media tracks are not loaded yet.".to_string());
        }
        let mut has_album_art = false;
        for track in 0..track_count {
            let track_type: String = match self.mpv.get_property(&format!("track-list/{track}/type"))
            {
                Ok(track_type) => track_type,
                Err(error) if is_property_unavailable(&error) => continue,
                Err(error) => return Err(error.to_string()),
            };
            if track_type != "video" {
                continue;
            }
            let is_album_art: bool = match self
                .mpv
                .get_property(&format!("track-list/{track}/albumart"))
            {
                Ok(is_album_art) => is_album_art,
                Err(error) if is_property_unavailable(&error) => continue,
                Err(error) => return Err(error.to_string()),
            };
            if is_album_art {
                has_album_art = true;
                break;
            }
        }
        if !has_album_art {
            return Ok(None);
        }

        let capture_id = ARTWORK_CAPTURE_ID.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "tm-player-artwork-{}-{capture_id}.png",
            std::process::id()
        ));
        let path_str = path.to_string_lossy();
        // "video" leaves subtitles out; a song's .lrc lyrics would otherwise be drawn on its cover.
        if let Err(error) = self.run_command(&["screenshot-to-file", &path_str, "video"]) {
            if let Err(cleanup_error) = std::fs::remove_file(&path) {
                if cleanup_error.kind() != std::io::ErrorKind::NotFound {
                    return Err(format!(
                        "{error}; could not remove temporary artwork: {cleanup_error}"
                    ));
                }
            }
            return Err(error.to_string());
        }

        Ok(Some(path))
    }
}

/// Reads the captured album art, downsizes it and returns it as a PNG data URL.
pub fn read_artwork_data_url_and_cleanup(path: &Path) -> Result<String, String> {
    let image_result = load_artwork_image(path)
        .map_err(|error| format!("Could not read the current artwork: {error}"));
    let _ = std::fs::remove_file(path);
    let image = image_result?;
    let mut png = std::io::Cursor::new(Vec::new());
    image
        .thumbnail(640, 640)
        .write_to(&mut png, image::ImageFormat::Png)
        .map_err(|error| format!("Could not encode the current artwork: {error}"))?;
    let encoded = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
    Ok(format!("data:image/png;base64,{encoded}"))
}

pub fn read_artwork_accent_and_cleanup(path: &Path) -> Result<Option<String>, String> {
    let image_result = load_artwork_image(path)
        .map_err(|error| format!("Could not read the current artwork: {error}"));
    let cleanup_result = std::fs::remove_file(path)
        .map_err(|error| format!("Could not remove temporary artwork: {error}"));
    let image = match (image_result, cleanup_result) {
        (Ok(image), Ok(())) => image,
        (Err(error), Ok(())) | (Ok(_), Err(error)) => return Err(error),
        (Err(error), Err(cleanup_error)) => {
            return Err(format!("{error}; {cleanup_error}"));
        }
    };

    Ok(dominant_artwork_accent(&image))
}

fn extract_playlist_entry_id(node: &MpvNode) -> Option<i64> {
    if node.format != MPV_FORMAT_NODE_MAP {
        return None;
    }
    let list_ptr = unsafe { node.u.list };
    if list_ptr.is_null() {
        return None;
    }
    let list = unsafe { &*list_ptr };
    if list.num <= 0 || list.keys.is_null() || list.values.is_null() {
        return None;
    }
    for index in 0..list.num as usize {
        let key_ptr = unsafe { *list.keys.add(index) };
        if key_ptr.is_null() {
            continue;
        }
        let key = unsafe { CStr::from_ptr(key_ptr) }.to_str().ok()?;
        if key == "playlist_entry_id" {
            let value = unsafe { *list.values.add(index) };
            if value.format == MPV_FORMAT_INT64 {
                return Some(unsafe { value.u.int64 });
            }
        }
    }
    None
}

fn mpv_error_message(error_code: c_int) -> String {
    let ptr = unsafe { mpv_error_string(error_code) };
    if ptr.is_null() {
        format!("error code {error_code}")
    } else {
        unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned()
    }
}

fn is_property_unavailable(error: &libmpv::Error) -> bool {
    matches!(
        error,
        libmpv::Error::Raw(code) if *code == libmpv::mpv_error::PropertyUnavailable
    )
}

fn dominant_artwork_accent(image: &DynamicImage) -> Option<String> {
    let sample = image.thumbnail(48, 48).to_rgb8();
    let mut bins: HashMap<ColorBin, ColorAccumulator> = HashMap::new();

    for pixel in sample.pixels() {
        let [red, green, blue] = pixel.0;
        let maximum = red.max(green).max(blue);
        let minimum = red.min(green).min(blue);
        let brightness = (u16::from(maximum) + u16::from(minimum)) / 2;
        if !(20..=242).contains(&brightness) || maximum.saturating_sub(minimum) < 24 {
            continue;
        }

        let bin = (red >> 4, green >> 4, blue >> 4);
        let values = bins.entry(bin).or_default();
        values.0 += 1;
        values.1 += u32::from(red);
        values.2 += u32::from(green);
        values.3 += u32::from(blue);
    }

    let (_, (count, red, green, blue)) = bins.into_iter().max_by_key(|(_, values)| values.0)?;
    let rgb = vivid_color(
        (red / count) as u8,
        (green / count) as u8,
        (blue / count) as u8,
    );
    Some(format!("#{:02x}{:02x}{:02x}", rgb.0, rgb.1, rgb.2))
}

fn vivid_color(red: u8, green: u8, blue: u8) -> (u8, u8, u8) {
    let red = f32::from(red) / 255.0;
    let green = f32::from(green) / 255.0;
    let blue = f32::from(blue) / 255.0;
    let maximum = red.max(green).max(blue);
    let minimum = red.min(green).min(blue);
    let delta = maximum - minimum;

    let hue = if delta == 0.0 {
        0.0
    } else if maximum == red {
        60.0 * ((green - blue) / delta).rem_euclid(6.0)
    } else if maximum == green {
        60.0 * ((blue - red) / delta + 2.0)
    } else {
        60.0 * ((red - green) / delta + 4.0)
    };
    let saturation = if maximum == 0.0 { 0.0 } else { delta / maximum }.max(0.65);
    let value = maximum.clamp(0.68, 0.92);
    let chroma = value * saturation;
    let secondary = chroma * (1.0 - ((hue / 60.0).rem_euclid(2.0) - 1.0).abs());
    let offset = value - chroma;
    let (red, green, blue) = match hue {
        h if h < 60.0 => (chroma, secondary, 0.0),
        h if h < 120.0 => (secondary, chroma, 0.0),
        h if h < 180.0 => (0.0, chroma, secondary),
        h if h < 240.0 => (0.0, secondary, chroma),
        h if h < 300.0 => (secondary, 0.0, chroma),
        _ => (chroma, 0.0, secondary),
    };

    (
        ((red + offset) * 255.0).round() as u8,
        ((green + offset) * 255.0).round() as u8,
        ((blue + offset) * 255.0).round() as u8,
    )
}

fn configure_yt_dlp_command(yt_dlp: &Path) -> Command {
    let mut command = Command::new(yt_dlp);
    command
        .arg("--ignore-config")
        .arg("--encoding")
        .arg("utf-8")
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn run_command_with_timeout(
    command: &mut Command,
    timeout: Duration,
    context: &str,
) -> Result<std::process::Output, String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Could not start {context}: {error}"))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    return Err(format!(
                        "{context} timed out after {} seconds.",
                        timeout.as_secs()
                    ));
                }
                std::thread::sleep(YT_DLP_POLL_INTERVAL);
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                return Err(format!("Failed while waiting for {context}: {error}"));
            }
        }
    };

    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn read_thumbnail_accent_from_dir(directory: &Path) -> Result<Option<String>, String> {
    let mut image_path = None;
    for entry in std::fs::read_dir(directory)
        .map_err(|error| format!("Could not inspect downloaded artwork: {error}"))?
    {
        let path = entry
            .map_err(|error| format!("Could not inspect downloaded artwork: {error}"))?
            .path();
        if is_supported_image(&path) {
            image_path = Some(path);
            break;
        }
    }
    let Some(image_path) = image_path else {
        return Ok(None);
    };
    let image = load_artwork_image(&image_path)
        .map_err(|error| format!("Could not decode downloaded artwork: {error}"))?;
    Ok(dominant_artwork_accent(&image))
}

fn parse_yt_dlp_output(stdout: &str) -> Result<(String, Option<String>, Option<String>), String> {
    let lines: Vec<&str> = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return Err("yt-dlp did not return a playable stream.".to_string());
    }

    let (title, url_lines) = if lines.len() >= 2 && !lines[0].starts_with("http") {
        let parsed_title = serde_json::from_str::<Option<String>>(lines[0])
            .ok()
            .flatten()
            .or_else(|| {
                if lines[0] == "NA" || lines[0] == "null" {
                    None
                } else {
                    Some(lines[0].to_owned())
                }
            })
            .map(|text| text.trim().to_owned())
            .filter(|text| !text.is_empty());
        (parsed_title, &lines[1..])
    } else {
        (None, lines.as_slice())
    };

    if !(1..=2).contains(&url_lines.len()) {
        return Err("yt-dlp did not return a playable stream.".to_string());
    }

    Ok((
        validate_resolved_stream_url(url_lines[0])?,
        url_lines
            .get(1)
            .map(|url| validate_resolved_stream_url(url))
            .transpose()?,
        title,
    ))
}

fn run_yt_dlp_stream_query(
    yt_dlp: &Path,
    url: &Url,
    temp_dir: Option<&Path>,
    extractor_args: &str,
) -> Result<std::process::Output, String> {
    let mut command = configure_yt_dlp_command(yt_dlp);
    command.args([
        "--no-warnings",
        "--no-color",
        "--no-progress",
        "--quiet",
        "--skip-download",
        "--no-playlist",
        // A page that is only a list of videos plays its first one.
        "--playlist-items",
        "1",
        "--extractor-args",
        extractor_args,
        "--format",
        YT_DLP_FORMAT,
        "--print",
        "%(title)j",
        "--print",
        "%(urls)s",
    ]);
    if let Some(directory) = temp_dir {
        // --no-simulate must follow --print so yt-dlp writes the thumbnail while still printing.
        command
            .arg("--write-thumbnail")
            .arg("--output")
            .arg(directory.join("thumbnail.%(ext)s"))
            .arg("--no-simulate");
    }
    command.arg(url.as_str());
    run_command_with_timeout(&mut command, YT_DLP_TIMEOUT, "the YouTube helper")
}

/// What to tell the viewer when yt-dlp gives up: its error without the developer detail.
fn page_error(stderr: &str) -> String {
    let line = stderr
        .lines()
        .rev()
        .find(|line| line.starts_with("ERROR:"))
        .unwrap_or(stderr)
        .trim_start_matches("ERROR:")
        .trim();
    if line.is_empty() || line.contains("Unsupported URL") {
        return "This link has no video or audio that can be played.".to_string();
    }
    // Lines read "[site] id: message".
    let message = match line.strip_prefix('[').and_then(|rest| rest.split_once("] ")) {
        Some((_, rest)) => rest.split_once(": ").map_or(rest, |(_, message)| message),
        None => line,
    };
    // Drops notes on yt-dlp's command line options.
    let message = message.split(" (caused by").next().unwrap_or(message);
    let message = message.split(" Use --").next().unwrap_or(message);
    format!("Could not play this link: {message}")
}

pub fn resolve_page_stream(
    yt_dlp: &Path,
    input: &str,
    fetch_accent: bool,
) -> Result<ResolvedStream, String> {
    let url = Url::parse(input).map_err(|_| INVALID_LINK.to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(INVALID_LINK.to_string());
    }
    let is_youtube = is_youtube_video_url(input);
    let temp_dir = if fetch_accent {
        let capture_id = ARTWORK_CAPTURE_ID.fetch_add(1, Ordering::Relaxed);
        let directory = std::env::temp_dir().join(format!(
            "tm-player-youtube-artwork-{}-{capture_id}",
            std::process::id()
        ));
        std::fs::create_dir(&directory)
            .map_err(|error| format!("Could not create temporary artwork directory: {error}"))?;
        Some(directory)
    } else {
        None
    };

    let result = (|| {
        // Fast path skips unused DASH/HLS manifests and translated subtitle fetches.
        let mut output = run_yt_dlp_stream_query(
            yt_dlp,
            &url,
            temp_dir.as_deref(),
            "youtube:skip=dash,hls,translated_subs",
        )?;
        // Retry without skipping DASH/HLS so live streams or manifest-only videos still play.
        if is_youtube && !output.status.success() {
            output = run_yt_dlp_stream_query(
                yt_dlp,
                &url,
                temp_dir.as_deref(),
                "youtube:skip=translated_subs",
            )?;
        }

        if !output.status.success() {
            return Err(page_error(&String::from_utf8_lossy(&output.stderr)));
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let (video_url, audio_url, title) = parse_yt_dlp_output(&stdout)?;
        let accent = match &temp_dir {
            Some(directory) => read_thumbnail_accent_from_dir(directory).ok().flatten(),
            None => None,
        };
        let expires_at =
            stream_expiry_unix_secs(&video_url, audio_url.as_deref(), current_unix_secs());

        Ok(ResolvedStream {
            video_url,
            audio_url,
            title,
            accent,
            accent_attempted: fetch_accent,
            expires_at,
        })
    })();

    if let Some(directory) = temp_dir {
        let _ = std::fs::remove_dir_all(&directory);
    }

    result
}

pub fn youtube_artwork_accent(yt_dlp: &Path, input: &str) -> Result<Option<String>, String> {
    let url = validate_youtube_url(input)?;
    let capture_id = ARTWORK_CAPTURE_ID.fetch_add(1, Ordering::Relaxed);
    let directory = std::env::temp_dir().join(format!(
        "tm-player-youtube-artwork-{}-{capture_id}",
        std::process::id()
    ));
    std::fs::create_dir(&directory)
        .map_err(|error| format!("Could not create temporary artwork directory: {error}"))?;

    let result = (|| {
        let output_template = directory.join("thumbnail.%(ext)s");
        let mut command = configure_yt_dlp_command(yt_dlp);
        command
            .args([
                "--skip-download",
                "--write-thumbnail",
                "--no-warnings",
                "--no-color",
                "--quiet",
                "--no-playlist",
                "--extractor-args",
                "youtube:skip=dash,hls,translated_subs",
                "--output",
            ])
            .arg(output_template)
            .arg(url.as_str());
        let output = run_command_with_timeout(&mut command, YT_DLP_TIMEOUT, "yt-dlp for artwork")?;

        if !output.status.success() {
            let details = String::from_utf8_lossy(&output.stderr);
            let details = details.trim();
            return Err(if details.is_empty() {
                "yt-dlp could not retrieve artwork for this YouTube URL.".to_string()
            } else {
                format!("yt-dlp could not retrieve artwork: {details}")
            });
        }

        read_thumbnail_accent_from_dir(&directory)
    })();

    let cleanup = std::fs::remove_dir_all(&directory)
        .map_err(|error| format!("Could not remove temporary artwork: {error}"));
    match (result, cleanup) {
        (Ok(accent), Ok(())) => Ok(accent),
        (Err(error), Ok(())) | (Ok(_), Err(error)) => Err(error),
        (Err(error), Err(cleanup_error)) => Err(format!("{error}; {cleanup_error}")),
    }
}

fn is_supported_image(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("jpg" | "jpeg" | "png" | "webp")
    )
}

fn load_artwork_image(path: &Path) -> Result<DynamicImage, String> {
    let file =
        std::fs::File::open(path).map_err(|error| format!("Could not open artwork image: {error}"))?;
    let mut bytes = Vec::new();
    file.take(MAX_ARTWORK_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Could not read artwork image: {error}"))?;
    if bytes.len() as u64 > MAX_ARTWORK_FILE_BYTES {
        return Err("Artwork image is larger than 10 MB.".to_string());
    }

    let reader = image::ImageReader::new(std::io::Cursor::new(&bytes))
        .with_guessed_format()
        .map_err(|error| format!("Could not identify artwork image format: {error}"))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|error| format!("Could not inspect artwork image dimensions: {error}"))?;
    if u64::from(width) * u64::from(height) > MAX_ARTWORK_PIXELS {
        return Err("Artwork image dimensions exceed the supported limit.".to_string());
    }

    image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| format!("Could not identify artwork image format: {error}"))?
        .decode()
        .map_err(|error| format!("Could not decode artwork image: {error}"))
}

fn validate_resolved_stream_url(input: &str) -> Result<String, String> {
    let url = Url::parse(input)
        .map_err(|error| format!("yt-dlp returned an invalid stream URL: {error}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("yt-dlp returned an unsupported stream protocol.".to_string());
    }
    Ok(url.to_string())
}

fn validate_youtube_url(input: &str) -> Result<Url, String> {
    let url = Url::parse(input.trim())
        .map_err(|_| "Enter a valid HTTPS YouTube video URL.".to_string())?;
    let host = url.host_str().unwrap_or_default();
    let is_youtube_short_host = host == "youtu.be";
    let is_youtube_host = matches!(
        host,
        "youtube.com" | "www.youtube.com" | "m.youtube.com" | "music.youtube.com"
    );

    if url.scheme() != "https"
        || (!is_youtube_short_host && !is_youtube_host)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Enter a valid HTTPS YouTube video URL.".to_string());
    }

    let path = url.path();
    let has_video_target = if is_youtube_short_host {
        let segment = path.trim_matches('/');
        !segment.is_empty() && !segment.contains('/')
    } else if path == "/watch" {
        url.query_pairs()
            .any(|(key, value)| key == "v" && !value.trim().is_empty())
    } else {
        ["/shorts/", "/live/", "/embed/"].iter().any(|prefix| {
            path.strip_prefix(prefix)
                .is_some_and(|rest| !rest.trim_matches('/').is_empty())
        })
    };

    if !has_video_target {
        return Err("Enter a valid HTTPS YouTube video URL.".to_string());
    }

    Ok(url)
}

pub fn is_youtube_video_url(input: &str) -> bool {
    validate_youtube_url(input).is_ok()
}

#[cfg(test)]
mod tests {
    use super::{
        dominant_artwork_accent, is_property_unavailable, load_artwork_image, parse_yt_dlp_output,
        page_error, probe_stream, store_cached_stream, stream_expiry_unix_secs, validate_stream_url,
        validate_youtube_url, MediaPlayer, ResolvedStream, StreamProbe,
    };
    use image::{DynamicImage, ImageBuffer, ImageFormat, Rgb};
    use std::io::Cursor;

    #[test]
    fn identifies_unavailable_mpv_properties() {
        assert!(is_property_unavailable(&libmpv::Error::Raw(
            libmpv::mpv_error::PropertyUnavailable
        )));
        assert!(!is_property_unavailable(&libmpv::Error::Raw(
            libmpv::mpv_error::Generic
        )));
    }

    #[test]
    fn accepts_https_youtube_watch_shorts_and_short_links() {
        assert!(validate_youtube_url("https://www.youtube.com/watch?v=abc123").is_ok());
        assert!(validate_youtube_url("https://m.youtube.com/watch?v=abc123&t=12s").is_ok());
        assert!(validate_youtube_url("https://music.youtube.com/watch?v=abc123").is_ok());
        assert!(validate_youtube_url("https://www.youtube.com/shorts/abc123").is_ok());
        assert!(validate_youtube_url("https://www.youtube.com/live/abc123").is_ok());
        assert!(validate_youtube_url("https://youtu.be/abc123").is_ok());
    }

    #[test]
    fn rejects_non_youtube_non_https_and_non_video_urls() {
        assert!(validate_youtube_url("http://www.youtube.com/watch?v=abc123").is_err());
        assert!(validate_youtube_url("https://youtube.com.example.org/watch?v=abc123").is_err());
        assert!(validate_youtube_url("https://user:pass@www.youtube.com/watch?v=abc123").is_err());
        assert!(validate_youtube_url("https://www.youtube.com/results?search_query=test").is_err());
        assert!(validate_youtube_url("https://www.youtube.com/watch").is_err());
        assert!(validate_youtube_url("https://youtu.be/").is_err());
        assert!(validate_youtube_url("https://evil.youtube.com/watch?v=abc123").is_err());
    }

    #[test]
    fn decodes_artwork_by_content_even_when_extension_mismatches() {
        let image = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(4, 4, Rgb([200, 30, 40])));
        let mut encoded = Cursor::new(Vec::new());
        image.write_to(&mut encoded, ImageFormat::Png).unwrap();
        let path = std::env::temp_dir().join(format!(
            "tm-player-test-mismatch-{}.webp",
            std::process::id()
        ));
        std::fs::write(&path, encoded.into_inner()).unwrap();

        let decoded = load_artwork_image(&path);
        let _ = std::fs::remove_file(&path);
        assert!(decoded.is_ok());
    }

    #[test]
    fn only_heavy_video_gets_light_scaling() {
        assert!(super::needs_light_scaling(3840, 2160, 60.0));
        assert!(super::needs_light_scaling(3840, 2160, 30.0));
        assert!(!super::needs_light_scaling(3840, 2160, 24.0));
        assert!(!super::needs_light_scaling(1920, 1080, 60.0));
    }

    #[test]
    fn scaling_follows_the_open_video() {
        let mpv = libmpv::Mpv::with_initializer(|init| {
            init.set_property("vo", "null")?;
            init.set_property("ao", "null")?;
            Ok(())
        })
        .expect("headless mpv initializes");
        let mut player = MediaPlayer {
            mpv,
            expected_entry_id: None,
            ended: false,
            last_error: None,
            eq_filter: String::new(),
            night_mode: false,
            audio_device: "auto".to_string(),
            light_scaling: false,
        };
        let options = ["cscale", "dscale", "correct-downscaling", "linear-downscaling"];
        let read = |player: &MediaPlayer| {
            options.map(|name| player.mpv.get_property::<String>(name).expect("option reads"))
        };
        let defaults = read(&player);
        for (size, light) in [("3840x2160", true), ("640x360", false)] {
            let source = format!("av://lavfi:color=size={size}:rate=60:duration=30");
            player.mpv.command("loadfile", &[&source]).expect("loads generated video");
            let width: i64 = size.split('x').next().unwrap().parse().unwrap();
            wait_for(|| {
                let shown = player.mpv.get_property::<i64>("video-params/w").ok()?;
                (shown == width).then_some(())
            });
            player.match_scaling_to_video().expect("scaling applies");
            assert_eq!(player.light_scaling, light);
            if light {
                assert_eq!(read(&player), ["bilinear", "bilinear", "no", "no"]);
            } else {
                assert_eq!(read(&player), defaults);
            }
        }
    }

    /// Polls until mpv has the answer; loading takes longer on a busy machine.
    fn wait_for<T>(mut read: impl FnMut() -> Option<T>) -> T {
        for _ in 0..100 {
            if let Some(value) = read() {
                return value;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        panic!("mpv did not report in time");
    }

    /// Output level in dBFS of a steady tone with the given peak amplitude.
    fn tone_level(amplitude: f64, night_mode: bool) -> f64 {
        let mpv = libmpv::Mpv::with_initializer(|init| {
            init.set_property("vo", "null")?;
            init.set_property("ao", "null")?;
            Ok(())
        })
        .expect("headless mpv initializes");
        let mut player = MediaPlayer {
            mpv,
            expected_entry_id: None,
            ended: false,
            last_error: None,
            eq_filter: String::new(),
            night_mode: false,
            audio_device: "auto".to_string(),
            light_scaling: false,
        };
        player.set_night_mode(night_mode).expect("filters apply");
        let meter = "@meter:lavfi=[astats=metadata=1:reset=1]";
        let filters = [player.audio_filters().as_str(), meter]
            .into_iter()
            .filter(|filter| !filter.is_empty())
            .collect::<Vec<_>>()
            .join(",");
        player.mpv.set_property("af", filters.as_str()).expect("meter applies");
        let source = format!("av://lavfi:aevalsrc={amplitude}*sin(2*PI*440*t):d=5");
        player
            .mpv
            .command("loadfile", &[&source])
            .expect("loads generated tone");
        // Let the compressor settle, then allow a slow machine time to report.
        std::thread::sleep(std::time::Duration::from_millis(1500));
        wait_for(|| {
            player
                .mpv
                .get_property::<String>("af-metadata/meter/lavfi.astats.Overall.RMS_level")
                .ok()
        })
            .trim()
            .parse()
            .expect("level is a number")
    }

    #[test]
    fn night_mode_lowers_loud_audio_and_raises_quiet_audio() {
        let (loud, loud_night) = (tone_level(0.7, false), tone_level(0.7, true));
        let (quiet, quiet_night) = (tone_level(0.03, false), tone_level(0.03, true));
        println!("loud {loud:.1} -> {loud_night:.1} dB, quiet {quiet:.1} -> {quiet_night:.1} dB");
        assert!(loud_night < loud - 3.0, "loud {loud} -> {loud_night}");
        assert!(quiet_night > quiet + 3.0, "quiet {quiet} -> {quiet_night}");
    }

    #[test]
    fn embedded_cover_art_does_not_make_a_song_a_video() {
        // A minimal MP3: an ID3 tag holding a picture, then silent frames.
        let mut picture = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(ImageBuffer::from_pixel(8, 8, Rgb([200, 30, 40])))
            .write_to(&mut picture, ImageFormat::Png)
            .unwrap();
        let mut body = b"\0image/png\0\x03\0".to_vec();
        body.extend(picture.into_inner());
        let mut frame = b"APIC".to_vec();
        frame.extend((body.len() as u32).to_be_bytes());
        frame.extend([0, 0]);
        frame.extend(body);
        let size = frame.len() as u32;
        let mut mp3 = b"ID3\x03\0\0".to_vec();
        mp3.extend([21, 14, 7, 0].map(|shift| ((size >> shift) & 0x7f) as u8));
        mp3.extend(frame);
        for _ in 0..200 {
            let mut silent = vec![0u8; 417];
            silent[..4].copy_from_slice(&[0xff, 0xfb, 0x90, 0x64]);
            mp3.extend(silent);
        }
        let path = std::env::temp_dir().join(format!("tm-cover-{}.mp3", std::process::id()));
        std::fs::write(&path, mp3).unwrap();

        let mpv = libmpv::Mpv::with_initializer(|init| {
            init.set_property("vo", "null")?;
            init.set_property("ao", "null")?;
            init.set_property("audio-display", "embedded-first")?;
            Ok(())
        })
        .expect("headless mpv initializes");
        let mut player = MediaPlayer {
            mpv,
            expected_entry_id: None,
            ended: false,
            last_error: None,
            eq_filter: String::new(),
            night_mode: false,
            audio_device: "auto".to_string(),
            light_scaling: false,
        };
        player.open(path.to_str().unwrap()).expect("opens");
        let video_tracks = wait_for(|| player.mpv.get_property::<String>("track-list/1/type").ok());
        let picture_shown = wait_for(|| {
            player
                .mpv
                .get_property::<bool>("track-list/1/selected")
                .ok()
                .filter(|selected| *selected)
        });
        let has_visual = player.inspect_tracks().0;
        let _ = std::fs::remove_file(&path);
        assert_eq!(video_tracks, "video");
        assert!(picture_shown, "mpv selects the picture, as it does in the player");
        assert!(!has_visual);
    }

    #[test]
    fn an_unplugged_output_falls_back_to_the_default_one() {
        let mut player = MediaPlayer::new(None).expect("mpv initializes");
        let devices = player.audio_devices();
        assert_eq!(devices.first().map(|device| device.name.as_str()), Some("auto"));
        let used = |player: &MediaPlayer| player.mpv.get_property::<String>("audio-device").unwrap();

        player.set_audio_device("wasapi/{not-plugged-in}").expect("choice is kept");
        assert_eq!(used(&player), "auto");
        assert_eq!(player.audio_device, "wasapi/{not-plugged-in}");

        // A build machine may have no sound card at all.
        if let Some(device) = devices.get(1) {
            player.set_audio_device(&device.name).expect("output is chosen");
            assert_eq!(used(&player), device.name);
        }
    }

    #[test]
    fn audio_delay_is_limited_to_a_minute_either_way() {
        let mut player = MediaPlayer::new(None).expect("mpv initializes");
        player.set_audio_delay(-0.3).expect("earlier is accepted");
        let delay = player.mpv.get_property::<f64>("audio-delay").unwrap();
        assert!((delay + 0.3).abs() < 0.001, "delay was {delay}");
        assert!(player.set_audio_delay(61.0).is_err());
        assert!(player.set_audio_delay(f64::NAN).is_err());
    }

    #[test]
    fn volume_can_be_boosted_to_200_and_no_further() {
        let mut player = MediaPlayer::new(None).expect("mpv initializes");
        player.set_volume(200.0).expect("boost is accepted");
        assert_eq!(player.mpv.get_property::<f64>("volume").unwrap(), 200.0);
        assert!(player.set_volume(201.0).is_err());
    }

    #[test]
    fn load_file_node_command_and_event_drain_work_with_libmpv() {
        let mpv = libmpv::Mpv::with_initializer(|init| {
            init.set_property("vo", "null")?;
            init.set_property("ao", "null")?;
            Ok(())
        })
        .expect("headless mpv initializes");
        let mut player = MediaPlayer {
            mpv,
            expected_entry_id: None,
            ended: false,
            last_error: None,
            eq_filter: String::new(),
            night_mode: false,
            audio_device: "auto".to_string(),
            light_scaling: false,
        };
        let entry_id = player
            .load_file(
                "file:///nonexistent-${test}.mkv",
                &[
                    ("audio-file", "file:///nonexistent,audio.m4a"),
                    ("force-media-title", "A title, with \"quotes\" = and commas"),
                ],
            )
            .expect("loadfile node command succeeds");
        assert!(entry_id.is_some());
        player.drain_events();
    }

    #[test]
    fn extracts_a_vivid_color_from_cover_art() {
        let image = DynamicImage::ImageRgb8(ImageBuffer::from_fn(16, 16, |x, y| {
            if x < 12 && y < 12 {
                Rgb([174, 28, 38])
            } else {
                Rgb([96, 96, 96])
            }
        }));

        let accent = dominant_artwork_accent(&image).expect("colorful artwork has an accent");
        let red = u8::from_str_radix(&accent[1..3], 16).unwrap();
        let green = u8::from_str_radix(&accent[3..5], 16).unwrap();
        let blue = u8::from_str_radix(&accent[5..7], 16).unwrap();
        assert!(red > green.saturating_mul(2));
        assert!(red > blue.saturating_mul(2));
    }

    #[test]
    fn explains_why_a_page_could_not_be_played() {
        assert_eq!(
            page_error("WARNING: x\nERROR: [generic] a: Unable to download webpage: HTTP Error 404: Not Found (caused by <HTTPError 404: Not Found>)\n"),
            "Could not play this link: Unable to download webpage: HTTP Error 404: Not Found"
        );
        assert_eq!(
            page_error("ERROR: [youtube] abc123: Video unavailable"),
            "Could not play this link: Video unavailable"
        );
        assert_eq!(
            page_error("ERROR: [vimeo] 1: The web client only works when logged-in. Use --cookies, --netrc"),
            "Could not play this link: The web client only works when logged-in."
        );
        for nothing in ["", "ERROR: Unsupported URL: https://example.com/"] {
            assert_eq!(
                page_error(nothing),
                "This link has no video or audio that can be played."
            );
        }
    }

    #[test]
    fn accepts_network_links_and_refuses_everything_else() {
        for link in [
            "http://radio.example.com:8000/live",
            "https://example.com/video.mp4",
            "rtsp://user:pass@192.168.1.10/cam",
            "rtmp://example.com/live/stream",
            "udp://@239.0.0.1:1234",
        ] {
            assert_eq!(validate_stream_url(link).as_deref(), Ok(link));
        }
        assert_eq!(
            validate_stream_url("  HTTPS://example.com/a.mp3 ").as_deref(),
            Ok("https://example.com/a.mp3")
        );
        for link in [
            "",
            "example.com/video.mp4",
            "C:\\Videos\\film.mp4",
            "file:///C:/Videos/film.mp4",
            "edl://file.mp4",
            "lavf://file:film.mp4",
            "https://",
            "https://example.com/a\nb",
        ] {
            assert!(validate_stream_url(link).is_err(), "{link:?} was accepted");
        }
    }

    /// Serves each path's text once per request on a local port, like a small web server.
    fn serve(routes: Vec<(&'static str, &'static str, Vec<u8>)>) -> String {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut request = [0u8; 2048];
                let read = stream.read(&mut request).unwrap_or(0);
                let request = String::from_utf8_lossy(&request[..read]).into_owned();
                let path = request.split_whitespace().nth(1).unwrap_or("/");
                let found = routes.iter().find(|route| route.0 == path);
                let (status, kind, body) = match found {
                    Some((_, kind, body)) => ("200 OK", *kind, body.as_slice()),
                    None => ("404 Not Found", "text/plain", &b"no"[..]),
                };
                let head = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(body);
            }
        });
        address
    }

    /// One second of silence as a mono WAV file.
    fn silent_wav() -> Vec<u8> {
        let data = 16000u32;
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&8000u32.to_le_bytes());
        wav.extend_from_slice(&16000u32.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data.to_le_bytes());
        wav.resize(wav.len() + data as usize, 0);
        wav
    }

    #[test]
    fn tells_media_playlists_and_web_pages_apart() {
        let list = "#EXTM3U\n#EXTINF:-1,First station\n/sound.wav\n\
                    #EXTINF:-1,A file on this computer\nfile:///C:/secret.wav\n\
                    #EXTINF:-1,Second station\nsound.wav?mirror=2\n";
        let server = serve(vec![
            ("/sound.wav", "audio/wav", silent_wav()),
            ("/list.m3u", "audio/x-mpegurl", list.into()),
            (
                "/page",
                "text/html",
                b"<!doctype html><html><body>A page</body></html>".to_vec(),
            ),
        ]);
        let probe = |path: &str| {
            probe_stream(&format!("{server}{path}"), || false)
                .expect("probe runs")
                .expect("not cancelled")
        };

        assert!(matches!(probe("/sound.wav"), StreamProbe::Media));
        assert!(matches!(probe("/page"), StreamProbe::Unreadable(_)));
        assert!(matches!(probe("/missing"), StreamProbe::Unreadable(_)));
        let StreamProbe::Playlist(entries) = probe("/list.m3u") else {
            panic!("the list was not recognised");
        };
        let found: Vec<_> = entries
            .iter()
            .map(|entry| (entry.url.as_str(), entry.title.as_deref()))
            .collect();
        assert_eq!(
            found,
            [
                (format!("{server}/sound.wav").as_str(), Some("First station")),
                // Asked of the server, never read from this computer.
                (
                    format!("{server}/secret.wav").as_str(),
                    Some("A file on this computer")
                ),
                (
                    format!("{server}/sound.wav?mirror=2").as_str(),
                    Some("Second station")
                ),
            ]
        );
    }

    #[test]
    fn parses_yt_dlp_print_output_with_unicode_and_combined_streams() {
        let output = "\"তোমার ছায়ায়\\nOfficial\"\nhttps://example.com/video.mp4\nhttps://example.com/audio.webm\n";
        let (video_url, audio_url, title) = parse_yt_dlp_output(output).expect("valid yt-dlp output");
        assert_eq!(video_url, "https://example.com/video.mp4");
        assert_eq!(audio_url.as_deref(), Some("https://example.com/audio.webm"));
        assert_eq!(title.as_deref(), Some("তোমার ছায়ায়\nOfficial"));

        let single = "null\nhttps://example.com/combined.mp4\n";
        let (video_url, audio_url, title) = parse_yt_dlp_output(single).expect("single format");
        assert_eq!(video_url, "https://example.com/combined.mp4");
        assert!(audio_url.is_none());
        assert!(title.is_none());

        let url_only = "https://example.com/only.mp4\n";
        let (video_url, audio_url, title) = parse_yt_dlp_output(url_only).expect("url only");
        assert_eq!(video_url, "https://example.com/only.mp4");
        assert!(audio_url.is_none());
        assert!(title.is_none());

        assert!(parse_yt_dlp_output("").is_err());
        assert!(parse_yt_dlp_output("\"Title\"\nftp://example.com/bad").is_err());
    }

    #[test]
    fn computes_stream_expiry_and_prunes_stale_cache_entries() {
        let now = 1_700_000_000;
        let expiry = stream_expiry_unix_secs(
            "https://example.com/v?expire=1700010000",
            Some("https://example.com/a?expire=1700005000"),
            now,
        );
        assert_eq!(expiry, 1_700_004_700);
        assert_eq!(
            stream_expiry_unix_secs("https://example.com/v", None, now),
            now + 600
        );

        let mut cache = std::collections::HashMap::new();
        cache.insert(
            "expired".to_string(),
            ResolvedStream {
                video_url: "https://example.com/old".to_string(),
                audio_url: None,
                title: None,
                accent: None,
                accent_attempted: false,
                expires_at: 1,
            },
        );
        store_cached_stream(
            &mut cache,
            "fresh".to_string(),
            ResolvedStream {
                video_url: "https://example.com/new".to_string(),
                audio_url: None,
                title: Some("Fresh".to_string()),
                accent: None,
                accent_attempted: false,
                expires_at: u64::MAX,
            },
        );
        assert!(!cache.contains_key("expired"));
        assert!(cache.contains_key("fresh"));
    }

    #[test]
    fn ignores_grayscale_artwork() {
        let image = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(8, 8, Rgb([90, 90, 90])));
        assert!(dominant_artwork_accent(&image).is_none());
    }
}
