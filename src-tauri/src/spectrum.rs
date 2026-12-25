//! Frequency data for the circular audio visualizer.
//!
//! libmpv does not hand out the samples it is playing, so a second, headless instance
//! decodes the requested stretch of the file (anything the player can open works) and
//! each moment of it is turned into one loudness value per frequency band.

use crate::media;
use base64::Engine;
use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

/// One bar of the ring each. Keep in step with BARS in RadialSpectrum.tsx.
const BANDS: usize = 180;
const FRAMES_PER_SECOND: usize = 30;
/// Length of one request. Keep in step with CHUNK_SECONDS in RadialSpectrum.tsx.
const CHUNK_SECONDS: usize = 20;
const SAMPLE_RATE: usize = 22_050;
/// Samples per transform: a power of two, about a tenth of a second.
const WINDOW: usize = 2048;
const LOWEST_HZ: f32 = 40.0;
const HIGHEST_HZ: f32 = 11_000.0;
/// Levels at or below the floor draw the shortest bar, at or above the ceiling the longest.
const FLOOR_DB: f32 = -68.0;
const CEILING_DB: f32 = -12.0;
const DECODE_TIMEOUT: Duration = Duration::from_secs(20);

static DECODE_ID: AtomicU64 = AtomicU64::new(0);

#[derive(Serialize)]
pub struct Spectrum {
    fps: usize,
    /// Base64 of BANDS bytes per frame.
    frames: String,
}

/// Analyses CHUNK_SECONDS of the file starting at `start` seconds.
pub fn analyse(path: &str, start: f64) -> Result<Spectrum, String> {
    let samples = decode(path, start)?;
    Ok(Spectrum {
        fps: FRAMES_PER_SECOND,
        frames: base64::engine::general_purpose::STANDARD.encode(band_levels(&samples)),
    })
}

/// Mono samples of the requested stretch, empty when `start` is past the end.
fn decode(path: &str, start: f64) -> Result<Vec<f32>, String> {
    let output = std::env::temp_dir().join(format!(
        "tm-player-spectrum-{}-{}.pcm",
        std::process::id(),
        DECODE_ID.fetch_add(1, Ordering::Relaxed)
    ));
    let output_text = output.to_string_lossy().into_owned();
    let failed = |error: libmpv::Error| format!("Audio analysis failed: {error}");

    let result = libmpv::Mpv::with_initializer(|init| {
        init.set_property("vo", "null")?;
        init.set_property("vid", "no")?;
        init.set_property("sid", "no")?;
        init.set_property("ao", "pcm")?;
        init.set_property("ao-pcm-file", output_text.as_str())?;
        init.set_property("ao-pcm-waveheader", false)?;
        init.set_property("audio-format", "s16")?;
        init.set_property("audio-samplerate", SAMPLE_RATE as i64)?;
        init.set_property("audio-channels", "mono")?;
        init.set_property("gapless-audio", "no")?;
        init.set_property("start", start.to_string().as_str())?;
        init.set_property("length", CHUNK_SECONDS.to_string().as_str())?;
        Ok(())
    })
    .map_err(failed)
    .and_then(|mpv| {
        media::run_mpv_command(&mpv, &["loadfile", path]).map_err(failed)?;
        let finished = media::wait_until_file_ends(&mpv, DECODE_TIMEOUT);
        // Closing the instance flushes and releases the output file.
        drop(mpv);
        if finished {
            Ok(())
        } else {
            Err("Audio analysis took too long.".to_string())
        }
    });

    let bytes = std::fs::read(&output).unwrap_or_default();
    let _ = std::fs::remove_file(&output);
    result?;
    Ok(bytes
        .chunks_exact(2)
        .map(|pair| f32::from(i16::from_le_bytes([pair[0], pair[1]])) / 32768.0)
        .collect())
}

fn mel(hz: f32) -> f32 {
    2595.0 * (1.0 + hz / 700.0).log10()
}

/// Band edges, evenly spaced on the mel scale so they follow how pitch is heard.
fn band_edge_hz(index: usize) -> f32 {
    let low = mel(LOWEST_HZ);
    let step = (mel(HIGHEST_HZ) - low) / BANDS as f32;
    700.0 * (10f32.powf((low + step * index as f32) / 2595.0) - 1.0)
}

/// Turns samples into BANDS bytes for every 1/FRAMES_PER_SECOND of audio.
fn band_levels(samples: &[f32]) -> Vec<u8> {
    let hop = SAMPLE_RATE / FRAMES_PER_SECOND;
    let frame_count = samples
        .len()
        .div_ceil(hop)
        .min(CHUNK_SECONDS * FRAMES_PER_SECOND);
    // Hann window, so a tone does not smear across every band.
    let window: Vec<f32> = (0..WINDOW)
        .map(|i| 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / WINDOW as f32).cos())
        .collect();
    let bin_of = |hz: f32| hz * WINDOW as f32 / SAMPLE_RATE as f32;

    let mut levels = Vec::with_capacity(frame_count * BANDS);
    let mut real = vec![0.0f32; WINDOW];
    let mut imaginary = vec![0.0f32; WINDOW];
    let mut magnitudes = vec![0.0f32; WINDOW / 2];
    for frame in 0..frame_count {
        let first = (frame * hop) as isize - (WINDOW / 2) as isize;
        for i in 0..WINDOW {
            let sample = usize::try_from(first + i as isize)
                .ok()
                .and_then(|index| samples.get(index))
                .copied()
                .unwrap_or(0.0);
            real[i] = sample * window[i];
            imaginary[i] = 0.0;
        }
        fft(&mut real, &mut imaginary);
        // Scaled so that a full-volume tone reads as 1.0.
        for (i, magnitude) in magnitudes.iter_mut().enumerate() {
            *magnitude = real[i].hypot(imaginary[i]) * 4.0 / WINDOW as f32;
        }
        for band in 0..BANDS {
            let (low, high) = (band_edge_hz(band), band_edge_hz(band + 1));
            let (from, to) = (bin_of(low), bin_of(high));
            let peak = if to - from < 1.0 {
                // Narrower than one bin: read between the two nearest.
                let centre = (from + to) / 2.0;
                let below = centre.floor() as usize;
                let part = centre - centre.floor();
                magnitudes[below] * (1.0 - part) + magnitudes[below + 1] * part
            } else {
                magnitudes[from.ceil() as usize..=to.floor() as usize]
                    .iter()
                    .fold(0.0, |top: f32, &value| top.max(value))
            };
            // Music carries less energy the higher it goes; lift the treble so it moves too.
            let tilt = (3.0 * ((low + high) / 2000.0).log2()).clamp(-6.0, 12.0);
            let decibels = 20.0 * peak.max(1e-9).log10() + tilt;
            let level = (decibels - FLOOR_DB) / (CEILING_DB - FLOOR_DB);
            levels.push((level.clamp(0.0, 1.0) * 255.0) as u8);
        }
    }
    levels
}

/// In-place radix-2 fast Fourier transform. The length must be a power of two.
fn fft(real: &mut [f32], imaginary: &mut [f32]) {
    let length = real.len();
    let mut j = 0;
    for i in 1..length {
        let mut bit = length >> 1;
        while j & bit != 0 {
            j ^= bit;
            bit >>= 1;
        }
        j |= bit;
        if i < j {
            real.swap(i, j);
            imaginary.swap(i, j);
        }
    }
    let mut size = 2;
    while size <= length {
        let angle = -std::f32::consts::TAU / size as f32;
        for k in 0..size / 2 {
            let (sin, cos) = (angle * k as f32).sin_cos();
            for a in (k..length).step_by(size) {
                let b = a + size / 2;
                let t_real = real[b] * cos - imaginary[b] * sin;
                let t_imaginary = real[b] * sin + imaginary[b] * cos;
                real[b] = real[a] - t_real;
                imaginary[b] = imaginary[a] - t_imaginary;
                real[a] += t_real;
                imaginary[a] += t_imaginary;
            }
        }
        size <<= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A mono WAV: silence for `quiet` seconds, then a `hz` tone for `tone` seconds.
    fn write_wav(name: &str, quiet: usize, tone: usize, hz: f32) -> std::path::PathBuf {
        let rate = 8000usize;
        let samples: Vec<i16> = (0..(quiet + tone) * rate)
            .map(|i| {
                if i < quiet * rate {
                    0
                } else {
                    let phase = std::f32::consts::TAU * hz * i as f32 / rate as f32;
                    (phase.sin() * 16000.0) as i16
                }
            })
            .collect();
        let data_bytes = (samples.len() * 2) as u32;
        let mut wav = Vec::new();
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&1u16.to_le_bytes()); // mono
        wav.extend_from_slice(&(rate as u32).to_le_bytes());
        wav.extend_from_slice(&(rate as u32 * 2).to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_bytes.to_le_bytes());
        for sample in samples {
            wav.extend_from_slice(&sample.to_le_bytes());
        }
        // A space and a non-English letter: real music paths have both.
        let path = std::env::temp_dir()
            .join(format!("tm spectrum tëst {} {name}.wav", std::process::id()));
        std::fs::write(&path, wav).unwrap();
        path
    }

    fn frames(path: &std::path::Path, start: f64) -> Vec<u8> {
        let spectrum = analyse(path.to_str().unwrap(), start).expect("analysis succeeds");
        base64::engine::general_purpose::STANDARD
            .decode(spectrum.frames)
            .unwrap()
    }

    #[test]
    fn finds_the_pitch_of_a_tone() {
        let path = write_wav("pitch", 0, 3, 1000.0);
        let levels = frames(&path, 0.0);
        let _ = std::fs::remove_file(&path);
        assert_eq!(levels.len(), 3 * FRAMES_PER_SECOND * BANDS);
        let middle = &levels[45 * BANDS..46 * BANDS];
        let loudest = (0..BANDS).max_by_key(|&band| middle[band]).unwrap();
        let (low, high) = (band_edge_hz(loudest), band_edge_hz(loudest + 1));
        assert!(low < 1040.0 && high > 960.0, "loudest band was {low}-{high} Hz");
        assert!(middle[loudest] > 200);
        assert_eq!(middle[BANDS - 1], 0, "nothing at the top of the range");
    }

    #[test]
    fn reads_the_stretch_that_was_asked_for() {
        let path = write_wav("offset", CHUNK_SECONDS, 2, 440.0);
        let first = frames(&path, 0.0);
        let second = frames(&path, CHUNK_SECONDS as f64);
        let past_the_end = frames(&path, 500.0);
        let _ = std::fs::remove_file(&path);
        assert_eq!(first.len(), CHUNK_SECONDS * FRAMES_PER_SECOND * BANDS);
        // The window looks slightly ahead, so only the very end may already hear the tone.
        assert!(first[..first.len() - 3 * BANDS].iter().all(|&level| level == 0));
        assert!(second.iter().any(|&level| level > 200));
        assert!(past_the_end.is_empty());
    }
}
