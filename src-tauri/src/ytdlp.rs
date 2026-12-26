//! yt-dlp turns a web page link into the address of its video. It is not part of
//! the installer: the viewer chooses to add it, from its official GitHub releases,
//! and a newer release is fetched when a page stops working.

use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const RELEASE_URL: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";
const ARCHIVE_NAME: &str = "yt-dlp_win.zip";
const CHECKSUMS_NAME: &str = "SHA2-256SUMS";
const EXECUTABLE_NAME: &str = "yt-dlp.exe";
/// Holds the checksum of the installed archive, to tell when a newer one is out.
const STAMP_NAME: &str = "installed.sha256";
const MAX_ARCHIVE_BYTES: u64 = 150 * 1024 * 1024;
const MAX_CHECKSUMS_BYTES: u64 = 64 * 1024;
const UPDATE_CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
const DOWNLOAD_FAILED: &str =
    "Could not download YouTube support. Check your internet connection and try again.";

pub struct YtDlp {
    directory: PathBuf,
    /// When a newer release was last looked for. Held while installing, so that
    /// two links opened together download only once.
    last_check: Mutex<Option<Instant>>,
    /// Told true when a download starts and false when it is over.
    on_download: Box<dyn Fn(bool) + Send + Sync>,
}

impl YtDlp {
    pub fn new(directory: PathBuf, on_download: impl Fn(bool) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            directory,
            last_check: Mutex::new(None),
            on_download: Box::new(on_download),
        })
    }

    /// The downloaded yt-dlp.exe, if this PC has it.
    pub fn installed(&self) -> Option<PathBuf> {
        let executable = self.directory.join(EXECUTABLE_NAME);
        executable.is_file().then_some(executable)
    }

    /// Downloads a newer yt-dlp if one has been published. Returns its path only
    /// then, so the caller knows that trying again is worth it.
    pub fn update(self: &Arc<Self>, cancelled: impl Fn() -> bool) -> Option<PathBuf> {
        let this = Arc::clone(self);
        wait_unless(cancelled, move || this.install_if_newer()).flatten()
    }

    /// Downloads yt-dlp, when the viewer asks for it.
    pub fn install(&self) -> Result<(), String> {
        let mut last_check = self.last_check.lock().map_err(|_| DOWNLOAD_FAILED.to_string())?;
        if self.installed().is_some() {
            return Ok(());
        }
        self.download(&latest_checksum()?)?;
        *last_check = Some(Instant::now());
        Ok(())
    }

    fn install_if_newer(&self) -> Option<PathBuf> {
        let mut last_check = self.last_check.lock().ok()?;
        if last_check.is_some_and(|at| at.elapsed() < UPDATE_CHECK_INTERVAL) {
            return None;
        }
        *last_check = Some(Instant::now());
        let checksum = latest_checksum().ok()?;
        let current = fs::read_to_string(self.directory.join(STAMP_NAME)).unwrap_or_default();
        if current.trim() == checksum {
            return None;
        }
        self.download(&checksum).ok()?;
        self.installed()
    }

    fn download(&self, checksum: &str) -> Result<(), String> {
        (self.on_download)(true);
        let result = fetch(ARCHIVE_NAME, MAX_ARCHIVE_BYTES)
            .and_then(|archive| unpack(&self.directory, &archive, checksum));
        (self.on_download)(false);
        result
    }
}

/// Runs `work` on its own thread and waits for it, unless `cancelled` turns true
/// first. The work is left to finish either way.
fn wait_unless<T: Send + 'static>(
    cancelled: impl Fn() -> bool,
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(work());
    });
    loop {
        match receiver.recv_timeout(Duration::from_millis(100)) {
            Ok(value) => return Some(value),
            Err(RecvTimeoutError::Timeout) if !cancelled() => {}
            Err(_) => return None,
        }
    }
}

fn fetch(name: &str, limit: u64) -> Result<Vec<u8>, String> {
    // The same TLS provider the app updater uses. rustls marks it deprecated in favour
    // of one that would add a second, larger provider to the app.
    #[allow(deprecated)]
    if rustls::crypto::CryptoProvider::get_default().is_none() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }
    let response = reqwest::blocking::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        // Long enough for a slow connection to bring the whole archive.
        .timeout(Duration::from_secs(600))
        .build()
        .and_then(|client| client.get(format!("{RELEASE_URL}/{name}")).send())
        .and_then(|response| response.error_for_status())
        .map_err(|_| DOWNLOAD_FAILED.to_string())?;
    let mut bytes = Vec::new();
    response
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| DOWNLOAD_FAILED.to_string())?;
    if bytes.len() as u64 > limit {
        return Err(DOWNLOAD_FAILED.to_string());
    }
    Ok(bytes)
}

fn latest_checksum() -> Result<String, String> {
    let list = fetch(CHECKSUMS_NAME, MAX_CHECKSUMS_BYTES)?;
    published_checksum(&String::from_utf8_lossy(&list), ARCHIVE_NAME)
        .ok_or_else(|| DOWNLOAD_FAILED.to_string())
}

/// The entry for `name` in a "<sha256>  <file name>" list.
fn published_checksum(list: &str, name: &str) -> Option<String> {
    list.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let checksum = parts.next()?;
        (parts.next()? == name && checksum.len() == 64).then(|| checksum.to_ascii_lowercase())
    })
}

/// Unpacks a downloaded archive into `directory`. What is there already is only
/// replaced once the new copy is complete.
fn unpack(directory: &Path, archive: &[u8], checksum: &str) -> Result<(), String> {
    let actual: String = Sha256::digest(archive)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    if actual != checksum {
        return Err("The download was damaged. Try again.".to_string());
    }

    let failed = |error: std::io::Error| format!("Could not install YouTube support: {error}");
    let staging = directory.with_extension("new");
    let previous = directory.with_extension("old");
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir_all(&previous);
    fs::create_dir_all(&staging).map_err(failed)?;
    zip::ZipArchive::new(Cursor::new(archive))
        .and_then(|mut archive| archive.extract(&staging))
        .map_err(|error| format!("Could not unpack YouTube support: {error}"))?;
    if !staging.join(EXECUTABLE_NAME).is_file() {
        let _ = fs::remove_dir_all(&staging);
        return Err("The download was incomplete. Try again.".to_string());
    }
    fs::write(staging.join(STAMP_NAME), checksum).map_err(failed)?;

    if directory.exists() {
        rename_patiently(directory, &previous).map_err(failed)?;
    }
    if let Err(error) = rename_patiently(&staging, directory) {
        let _ = fs::rename(&previous, directory);
        return Err(failed(error));
    }
    let _ = fs::remove_dir_all(&previous);
    Ok(())
}

/// Virus scanners may hold new files open for a moment.
fn rename_patiently(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut result = fs::rename(from, to);
    for _ in 0..10 {
        if result.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(300));
        result = fs::rename(from, to);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{published_checksum, unpack, EXECUTABLE_NAME};
    use sha2::{Digest, Sha256};
    use std::io::{Cursor, Write};

    fn archive(file: &str, content: &str) -> (Vec<u8>, String) {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        writer
            .start_file(file, zip::write::SimpleFileOptions::default())
            .unwrap();
        writer.write_all(content.as_bytes()).unwrap();
        let bytes = writer.finish().unwrap().into_inner();
        let checksum = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        (bytes, checksum)
    }

    #[test]
    fn finds_the_archive_in_the_published_checksums() {
        let list = format!(
            "{}  yt-dlp.exe\n{}  yt-dlp_win.zip\n",
            "a".repeat(64),
            "B".repeat(64)
        );
        assert_eq!(published_checksum(&list, "yt-dlp_win.zip"), Some("b".repeat(64)));
        assert_eq!(published_checksum(&list, "yt-dlp_macos.zip"), None);
    }

    #[test]
    fn only_a_complete_and_undamaged_download_replaces_the_helper() {
        let root = std::env::temp_dir().join(format!("tm-ytdlp-test-{}", std::process::id()));
        let directory = root.join("yt-dlp");
        let installed = || std::fs::read_to_string(directory.join(EXECUTABLE_NAME)).unwrap();

        let (first, first_checksum) = archive(EXECUTABLE_NAME, "first");
        unpack(&directory, &first, &first_checksum).expect("installs");
        assert_eq!(installed(), "first");

        let (second, second_checksum) = archive(EXECUTABLE_NAME, "second");
        assert!(unpack(&directory, &second, &first_checksum).is_err());
        let (other, other_checksum) = archive("readme.txt", "no program");
        assert!(unpack(&directory, &other, &other_checksum).is_err());
        assert_eq!(installed(), "first");

        unpack(&directory, &second, &second_checksum).expect("updates");
        assert_eq!(installed(), "second");
        std::fs::remove_dir_all(&root).unwrap();
    }
}
