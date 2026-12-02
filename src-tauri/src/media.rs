use base64::Engine;
use image::DynamicImage;
use libmpv::Mpv;
use serde::Serialize;
use std::collections::HashMap;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use url::Url;

static ARTWORK_CAPTURE_ID: AtomicU64 = AtomicU64::new(0);
const MAX_ARTWORK_FILE_BYTES: u64 = 10 * 1024 * 1024;
const MAX_ARTWORK_PIXELS: u64 = 32_000_000;

#[derive(Serialize)]
pub struct PlaybackState {
    position: f64,
    duration: Option<f64>,
    volume: f64,
    muted: bool,
    ended: bool,
    path: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
}

pub struct MediaPlayer {
    mpv: Mpv,
}

pub struct ResolvedYoutubeStream {
    video_url: String,
    audio_url: Option<String>,
}

impl MediaPlayer {
    pub fn new(window_id: Option<i64>) -> Result<Self, libmpv::Error> {
        let mpv = Mpv::with_initializer(|init| {
            init.set_property("audio-display", "embedded-first")?;
            init.set_property("hwdec", "auto-safe")?;
            init.set_property("volume", 70.0)?;
            if let Some(window_id) = window_id {
                init.set_property("wid", window_id)?;
            }
            Ok(())
        })?;
        Ok(Self { mpv })
    }

    pub fn open(&mut self, path: &str) -> Result<(), libmpv::Error> {
        let path = escape_command_argument(path);
        self.mpv.command("loadfile", &[&path])?;
        self.mpv.set_property("pause", false)
    }

    pub fn load_subtitle(&mut self, path: &str) -> Result<(), libmpv::Error> {
        let path = escape_command_argument(path);
        self.mpv.command("sub-add", &[&path, "select"])
    }

    pub fn open_youtube_stream(
        &mut self,
        stream: ResolvedYoutubeStream,
    ) -> Result<(), libmpv::Error> {
        let video_url = escape_command_argument(&stream.video_url);
        if let Some(audio_url) = stream.audio_url {
            let options = escape_command_argument(&format!("audio-file={audio_url}"));
            self.mpv
                .command("loadfile", &[&video_url, "replace", "-1", &options])?;
        } else {
            self.mpv.command("loadfile", &[&video_url])?;
        }
        self.mpv.set_property("pause", false)
    }

    pub fn set_paused(&mut self, paused: bool) -> Result<(), libmpv::Error> {
        self.mpv.set_property("pause", paused)
    }

    pub fn playback_state(&self) -> Result<Option<PlaybackState>, libmpv::Error> {
        let position = match self.mpv.get_property("time-pos") {
            Ok(position) => position,
            Err(error) if is_property_unavailable(&error) => return Ok(None),
            Err(error) => return Err(error),
        };
        let duration = match self.mpv.get_property("duration") {
            Ok(duration) => Some(duration),
            Err(error) if is_property_unavailable(&error) => None,
            Err(error) => return Err(error),
        };

        Ok(Some(PlaybackState {
            position,
            duration,
            volume: self.mpv.get_property("volume")?,
            muted: self.mpv.get_property("mute")?,
            ended: self.mpv.get_property("eof-reached")?,
            path: self.optional_metadata("path")?,
            title: self.optional_metadata("media-title")?,
            artist: self.optional_metadata("metadata/by-key/artist")?,
            album: self.optional_metadata("metadata/by-key/album")?,
        }))
    }

    fn optional_metadata(&self, property: &str) -> Result<Option<String>, libmpv::Error> {
        match self.mpv.get_property(property) {
            Ok(value) => Ok(Some(value)),
            Err(error) if is_property_unavailable(&error) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn seek(&mut self, seconds: f64) -> Result<(), String> {
        if !seconds.is_finite() || seconds < 0.0 {
            return Err("Seek position must be a non-negative number".to_string());
        }

        self.mpv
            .command("seek", &[&seconds.to_string(), "absolute+exact"])
            .map_err(|error| error.to_string())
    }

    pub fn set_volume(&mut self, volume: f64) -> Result<(), String> {
        if !volume.is_finite() || !(0.0..=100.0).contains(&volume) {
            return Err("Volume must be between 0 and 100".to_string());
        }

        self.mpv
            .set_property("volume", volume)
            .map_err(|error| error.to_string())
    }

    pub fn set_playback_speed(&mut self, speed: f64) -> Result<(), String> {
        if !speed.is_finite() || !(0.25..=2.0).contains(&speed) {
            return Err("Playback speed must be between 0.25 and 2.".to_string());
        }

        self.mpv
            .set_property("speed", speed)
            .map_err(|error| error.to_string())
    }

    pub fn set_repeat_one(&mut self, repeat: bool) -> Result<(), String> {
        self.mpv
            .set_property("loop-file", if repeat { "inf" } else { "no" })
            .map_err(|error| error.to_string())
    }

    pub fn toggle_mute(&mut self) -> Result<(), libmpv::Error> {
        let muted: bool = self.mpv.get_property("mute")?;
        self.mpv.set_property("mute", !muted)
    }

    pub fn capture_artwork_accent(&self) -> Result<Option<String>, String> {
        let Some(image) = self.capture_album_art()? else {
            return Ok(None);
        };
        Ok(dominant_artwork_accent(&image))
    }

    pub fn capture_artwork_data_url(&self) -> Result<Option<String>, String> {
        let Some(image) = self.capture_album_art()? else {
            return Ok(None);
        };
        let mut png = Cursor::new(Vec::new());
        image
            .thumbnail(640, 640)
            .write_to(&mut png, image::ImageFormat::Png)
            .map_err(|error| format!("Could not encode the current artwork: {error}"))?;
        let encoded = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
        Ok(Some(format!("data:image/png;base64,{encoded}")))
    }

    fn capture_album_art(&self) -> Result<Option<DynamicImage>, String> {
        let track_count: i64 = self
            .mpv
            .get_property("track-list/count")
            .map_err(|error| error.to_string())?;
        if track_count == 0 {
            return Err("Media tracks are not loaded yet.".to_string());
        }
        let mut has_album_art = false;
        for track in 0..track_count {
            let track_type: String = self
                .mpv
                .get_property(&format!("track-list/{track}/type"))
                .map_err(|error| error.to_string())?;
            if track_type != "video" {
                continue;
            }
            let is_album_art: bool = self
                .mpv
                .get_property(&format!("track-list/{track}/albumart"))
                .map_err(|error| error.to_string())?;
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
        let path_argument = escape_command_argument(&path.to_string_lossy());
        if let Err(error) = self.mpv.command("screenshot-to-file", &[&path_argument]) {
            if let Err(cleanup_error) = std::fs::remove_file(&path) {
                if cleanup_error.kind() != std::io::ErrorKind::NotFound {
                    return Err(format!(
                        "{error}; could not remove temporary artwork: {cleanup_error}"
                    ));
                }
            }
            return Err(error.to_string());
        }

        let image_result = load_artwork_image(&path)
            .map_err(|error| format!("Could not read the current artwork: {error}"));
        let cleanup_result = std::fs::remove_file(&path)
            .map_err(|error| format!("Could not remove temporary artwork: {error}"));
        let image = match (image_result, cleanup_result) {
            (Ok(image), Ok(())) => image,
            (Err(error), Ok(())) | (Ok(_), Err(error)) => return Err(error),
            (Err(error), Err(cleanup_error)) => {
                return Err(format!("{error}; {cleanup_error}"));
            }
        };

        Ok(Some(image))
    }
}

fn is_property_unavailable(error: &libmpv::Error) -> bool {
    matches!(
        error,
        libmpv::Error::Raw(code)
            if *code == libmpv::mpv_error::PropertyUnavailable
                || *code == libmpv::mpv_error::PropertyNotFound
    )
}

fn dominant_artwork_accent(image: &DynamicImage) -> Option<String> {
    let sample = image.thumbnail(48, 48).to_rgb8();
    let mut bins: HashMap<(u8, u8, u8), (u32, u32, u32, u32)> = HashMap::new();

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

pub fn resolve_youtube_stream(input: &str) -> Result<ResolvedYoutubeStream, String> {
    let url = validate_youtube_url(input)?;
    let yt_dlp = find_bundled_yt_dlp()?;
    let output = Command::new(yt_dlp)
        .args([
            "--no-warnings",
            "--no-color",
            "--quiet",
            "--no-playlist",
            "--format",
            "bestvideo[height<=1080]+bestaudio/best[height<=1080]/best",
            "--get-url",
        ])
        .arg(url.as_str())
        .output()
        .map_err(|error| format!("Could not start the bundled yt-dlp helper: {error}"))?;

    if !output.status.success() {
        let details = String::from_utf8_lossy(&output.stderr);
        let details = details.trim();
        return Err(if details.is_empty() {
            "yt-dlp could not resolve this YouTube URL.".to_string()
        } else {
            format!("yt-dlp could not resolve this YouTube URL: {details}")
        });
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let stream_urls: Vec<_> = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if !(1..=2).contains(&stream_urls.len()) {
        return Err("yt-dlp did not return playable YouTube video and audio streams.".to_string());
    }

    Ok(ResolvedYoutubeStream {
        video_url: validate_resolved_stream_url(stream_urls[0])?,
        audio_url: stream_urls
            .get(1)
            .map(|url| validate_resolved_stream_url(url))
            .transpose()?,
    })
}

pub fn youtube_artwork_accent(input: &str) -> Result<Option<String>, String> {
    let url = validate_youtube_url(input)?;
    let yt_dlp = find_bundled_yt_dlp()?;
    let capture_id = ARTWORK_CAPTURE_ID.fetch_add(1, Ordering::Relaxed);
    let directory = std::env::temp_dir().join(format!(
        "tm-player-youtube-artwork-{}-{capture_id}",
        std::process::id()
    ));
    std::fs::create_dir(&directory)
        .map_err(|error| format!("Could not create temporary artwork directory: {error}"))?;

    let result = (|| {
        let output_template = directory.join("thumbnail.%(ext)s");
        let output = Command::new(yt_dlp)
            .args([
                "--skip-download",
                "--write-thumbnail",
                "--no-warnings",
                "--no-color",
                "--quiet",
                "--no-playlist",
                "--output",
            ])
            .arg(output_template)
            .arg(url.as_str())
            .output()
            .map_err(|error| format!("Could not start yt-dlp for artwork: {error}"))?;

        if !output.status.success() {
            let details = String::from_utf8_lossy(&output.stderr);
            let details = details.trim();
            return Err(if details.is_empty() {
                "yt-dlp could not retrieve artwork for this YouTube URL.".to_string()
            } else {
                format!("yt-dlp could not retrieve artwork: {details}")
            });
        }

        let mut image_path = None;
        for entry in std::fs::read_dir(&directory)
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
    let metadata = std::fs::metadata(path)
        .map_err(|error| format!("Could not inspect artwork image: {error}"))?;
    if metadata.len() > MAX_ARTWORK_FILE_BYTES {
        return Err("Artwork image is larger than 10 MB.".to_string());
    }

    let reader = image::ImageReader::open(path)
        .map_err(|error| format!("Could not open artwork image: {error}"))?
        .with_guessed_format()
        .map_err(|error| format!("Could not identify artwork image format: {error}"))?;
    let (width, height) = reader
        .into_dimensions()
        .map_err(|error| format!("Could not inspect artwork image dimensions: {error}"))?;
    if u64::from(width) * u64::from(height) > MAX_ARTWORK_PIXELS {
        return Err("Artwork image dimensions exceed the supported limit.".to_string());
    }

    image::open(path).map_err(|error| format!("Could not decode artwork image: {error}"))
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
    let is_youtube_host =
        host == "youtu.be" || host == "youtube.com" || host.ends_with(".youtube.com");

    if url.scheme() != "https"
        || !is_youtube_host
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Enter a valid HTTPS YouTube video URL.".to_string());
    }

    Ok(url)
}

fn find_bundled_yt_dlp() -> Result<PathBuf, String> {
    let executable =
        std::env::current_exe().map_err(|error| format!("Could not locate TM Player: {error}"))?;
    let directory = executable
        .parent()
        .ok_or_else(|| "Could not locate the TM Player application directory.".to_string())?;
    let candidates = [
        directory.join("yt-dlp.exe"),
        directory.join("resources").join("yt-dlp.exe"),
    ];

    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| "The bundled yt-dlp.exe helper is missing. Reinstall TM Player.".to_string())
}

fn escape_command_argument(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(test)]
mod tests {
    use super::{
        dominant_artwork_accent, escape_command_argument, is_property_unavailable,
        validate_youtube_url,
    };
    use image::{DynamicImage, ImageBuffer, Rgb};

    #[test]
    fn identifies_unavailable_mpv_properties() {
        assert!(is_property_unavailable(&libmpv::Error::Raw(
            libmpv::mpv_error::PropertyUnavailable
        )));
        assert!(is_property_unavailable(&libmpv::Error::Raw(
            libmpv::mpv_error::PropertyNotFound
        )));
        assert!(!is_property_unavailable(&libmpv::Error::Raw(
            libmpv::mpv_error::Generic
        )));
    }

    #[test]
    fn quotes_paths_for_mpv_command_strings() {
        assert_eq!(
            escape_command_argument(r#"C:\Media Files\clip "final".mkv"#),
            r#""C:\\Media Files\\clip \"final\".mkv""#
        );
    }

    #[test]
    fn accepts_https_youtube_watch_and_short_links() {
        assert!(validate_youtube_url("https://www.youtube.com/watch?v=abc123").is_ok());
        assert!(validate_youtube_url("https://youtu.be/abc123").is_ok());
    }

    #[test]
    fn rejects_non_youtube_and_non_https_urls() {
        assert!(validate_youtube_url("http://www.youtube.com/watch?v=abc123").is_err());
        assert!(validate_youtube_url("https://youtube.com.example.org/watch?v=abc123").is_err());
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
    fn ignores_grayscale_artwork() {
        let image = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(8, 8, Rgb([90, 90, 90])));
        assert!(dominant_artwork_accent(&image).is_none());
    }
}
