use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};
use tempfile::TempPath;

const GITHUB_OWNER: &str = "tester-tanim";
const GITHUB_REPOSITORY: &str = "TM-Player";
const CHECKSUM_FILE_MAX_BYTES: usize = 1024 * 1024;
const MAX_INSTALLER_SIZE: u64 = 512 * 1024 * 1024;

fn url_filename(url: &str) -> Option<String> {
    let url = reqwest::Url::parse(url).ok()?;
    let filename = url.path_segments()?.next_back()?;
    Some(
        percent_encoding::percent_decode_str(filename)
            .decode_utf8_lossy()
            .into_owned(),
    )
}

fn checksum_for_asset(contents: &str, asset_name: &str) -> Result<String, String> {
    let mut matching_checksum = None;
    for line in contents.lines() {
        let Some((checksum, filename)) = line.trim_end_matches('\r').split_once("  ") else {
            continue;
        };
        if filename != asset_name {
            continue;
        }
        if checksum.len() != 64 || !checksum.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(
                "The release checksum file contains an invalid installer digest.".to_string(),
            );
        }
        if matching_checksum.is_some() {
            return Err(
                "The release checksum file contains duplicate installer entries.".to_string(),
            );
        }
        matching_checksum = Some(checksum.to_ascii_lowercase());
    }

    matching_checksum.ok_or_else(|| {
        "The release checksum file does not contain the Windows installer.".to_string()
    })
}

fn is_newer_stable_release(tag: &str, current_version: &str) -> Result<bool, String> {
    let tag_version = tag.strip_prefix('v').unwrap_or(tag);
    let release = semver::Version::parse(tag_version)
        .map_err(|error| format!("Release tag {tag:?} is not valid SemVer: {error}"))?;
    if !release.pre.is_empty() {
        return Ok(false);
    }
    let installed = semver::Version::parse(current_version)
        .map_err(|error| format!("Installed version is not valid SemVer: {error}"))?;
    Ok(release > installed)
}

#[derive(Deserialize)]
struct GithubRelease {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    published_at: Option<String>,
    body: Option<String>,
    html_url: String,
    assets: Vec<GithubReleaseAsset>,
}

#[derive(Deserialize)]
struct GithubReleaseAsset {
    name: String,
    browser_download_url: String,
    digest: Option<String>,
    size: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseInfo {
    current_version: String,
    version: String,
    published_at: Option<String>,
    notes: String,
    release_url: String,
    asset_name: String,
    asset_size: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadProgress {
    downloaded_bytes: u64,
    total_bytes: Option<u64>,
}

#[derive(Default)]
pub struct UpdateManager {
    update: Mutex<Option<Update>>,
    expected_sha256: Mutex<Option<String>>,
    expected_size: Mutex<Option<u64>>,
    downloaded_file: Mutex<Option<TempPath>>,
    cancellation: Mutex<Option<Arc<AtomicBool>>>,
}

pub async fn check_for_updates(
    app: AppHandle,
    state: State<'_, UpdateManager>,
) -> Result<Option<ReleaseInfo>, String> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .user_agent(concat!(
            env!("CARGO_PKG_NAME"),
            "/",
            env!("CARGO_PKG_VERSION")
        ))
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|error| format!("Could not prepare GitHub update check: {error}"))?;

    let (owner, repository) = github_repository();
    let release_api = format!("https://api.github.com/repos/{owner}/{repository}/releases/latest");
    let response = client
        .get(release_api)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .send()
        .await
        .map_err(|error| format!("Could not reach GitHub Releases: {error}"))?;

    if response.status() == StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if response.status() == StatusCode::FORBIDDEN {
        let retry_after = response
            .headers()
            .get("x-ratelimit-reset")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());
        return Err(match retry_after {
            Some(timestamp) => format!(
                "GitHub's unauthenticated API rate limit was reached. Try again after Unix time {timestamp}."
            ),
            None => "GitHub's unauthenticated API rate limit was reached. Try again later."
                .to_string(),
        });
    }
    let response = response
        .error_for_status()
        .map_err(|error| format!("GitHub Releases returned an error: {error}"))?;
    let release: GithubRelease = response
        .json()
        .await
        .map_err(|error| format!("GitHub returned invalid release metadata: {error}"))?;

    if release.draft || release.prerelease {
        return Ok(None);
    }
    let current_version = app.package_info().version.to_string();
    if !is_newer_stable_release(&release.tag_name, &current_version)? {
        return Ok(None);
    }
    let version = semver::Version::parse(
        release
            .tag_name
            .strip_prefix('v')
            .unwrap_or(&release.tag_name),
    )
    .map_err(|error| {
        format!(
            "Release tag {:?} is not valid SemVer: {error}",
            release.tag_name
        )
    })?;

    let signed_update = app
        .updater_builder()
        .build()
        .map_err(|error| format!("Could not prepare signed updater: {error}"))?
        .check()
        .await
        .map_err(|error| format!("Could not verify the signed update manifest: {error}"))?
        .ok_or_else(|| {
            "A newer GitHub release exists, but its signed Windows update package is not available yet."
                .to_string()
        })?;

    if signed_update.version != version {
        return Err(format!(
            "The GitHub release ({version}) and signed update manifest ({}) do not match.",
            signed_update.version
        ));
    }
    if signed_update.download_url.scheme() != "https"
        || signed_update.download_url.host_str() != Some("github.com")
    {
        return Err("The update package URL is not a trusted HTTPS GitHub URL.".to_string());
    }

    let asset_name = url_filename(signed_update.download_url.as_str())
        .ok_or_else(|| "The signed update manifest has an invalid asset URL.".to_string())?;
    let installer = release
        .assets
        .iter()
        .find(|asset| asset.name == asset_name && asset.name.to_ascii_lowercase().ends_with(".exe"))
        .ok_or_else(|| {
            "The signed update package does not match a Windows installer in this GitHub Release."
                .to_string()
        })?;
    let checksum_asset = release
        .assets
        .iter()
        .find(|asset| asset.name == "SHA256SUMS.txt")
        .ok_or_else(|| "The GitHub Release is missing its SHA-256 checksum file.".to_string())?;
    if installer.size == 0 || installer.size > MAX_INSTALLER_SIZE {
        return Err("The Windows installer has an unexpected file size.".to_string());
    }
    let api_sha256 = installer
        .digest
        .as_deref()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|digest| digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .ok_or_else(|| {
            "GitHub did not publish a SHA-256 digest for the Windows installer.".to_string()
        })?
        .to_ascii_lowercase();

    let installer_url = reqwest::Url::parse(&installer.browser_download_url)
        .map_err(|_| "GitHub published an invalid installer URL.".to_string())?;
    if installer_url.scheme() != "https"
        || installer_url.host_str() != Some("github.com")
        || url_filename(installer_url.as_str()).as_deref() != Some(asset_name.as_str())
    {
        return Err(
            "The signed updater URL does not match the published installer asset.".to_string(),
        );
    }
    let checksum_url = reqwest::Url::parse(&checksum_asset.browser_download_url)
        .map_err(|_| "GitHub published an invalid checksum URL.".to_string())?;
    if checksum_url.scheme() != "https" || checksum_url.host_str() != Some("github.com") {
        return Err("The checksum file is not hosted on trusted GitHub HTTPS.".to_string());
    }
    let mut checksum_response = client
        .get(checksum_url)
        .send()
        .await
        .map_err(|error| format!("Could not download the release checksum file: {error}"))?
        .error_for_status()
        .map_err(|error| format!("GitHub returned an error for the checksum file: {error}"))?;
    if checksum_response
        .content_length()
        .is_some_and(|size| size > CHECKSUM_FILE_MAX_BYTES as u64)
    {
        return Err("The release checksum file is unexpectedly large.".to_string());
    }
    let mut checksum_contents = Vec::new();
    while let Some(chunk) = checksum_response
        .chunk()
        .await
        .map_err(|error| format!("Could not read the release checksum file: {error}"))?
    {
        if checksum_contents.len() + chunk.len() > CHECKSUM_FILE_MAX_BYTES {
            return Err("The release checksum file is unexpectedly large.".to_string());
        }
        checksum_contents.extend_from_slice(&chunk);
    }
    let checksum_contents = std::str::from_utf8(&checksum_contents)
        .map_err(|_| "The release checksum file is not valid UTF-8.".to_string())?;
    let expected_sha256 = checksum_for_asset(checksum_contents, &asset_name)?;
    if expected_sha256 != api_sha256 {
        return Err(
            "The release checksum file does not match GitHub's installer digest.".to_string(),
        );
    }

    *state
        .update
        .lock()
        .map_err(|_| "update manager lock failed".to_string())? = Some(signed_update);
    *state
        .expected_sha256
        .lock()
        .map_err(|_| "update manager lock failed".to_string())? = Some(expected_sha256);
    *state
        .expected_size
        .lock()
        .map_err(|_| "update manager lock failed".to_string())? = Some(installer.size);
    *state
        .downloaded_file
        .lock()
        .map_err(|_| "update manager lock failed".to_string())? = None;

    Ok(Some(ReleaseInfo {
        current_version,
        version: version.to_string(),
        published_at: release.published_at,
        notes: release.body.unwrap_or_default(),
        release_url: release.html_url,
        asset_name: installer.name.clone(),
        asset_size: installer.size,
    }))
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, UpdateManager>,
) -> Result<(), String> {
    let update = state
        .update
        .lock()
        .map_err(|_| "update manager lock failed".to_string())?
        .clone()
        .ok_or_else(|| "Check for updates before downloading.".to_string())?;
    let expected_sha256 = state
        .expected_sha256
        .lock()
        .map_err(|_| "update manager lock failed".to_string())?
        .clone()
        .ok_or_else(|| "The release checksum is unavailable.".to_string())?;
    let expected_size = state
        .expected_size
        .lock()
        .map_err(|_| "update manager lock failed".to_string())?
        .ok_or_else(|| "The expected installer size is unavailable.".to_string())?;
    let cancellation = Arc::new(AtomicBool::new(false));
    let mut active_cancellation = state
        .cancellation
        .lock()
        .map_err(|_| "update manager lock failed".to_string())?;
    if active_cancellation.is_some() {
        return Err("An update download is already in progress.".to_string());
    }
    *active_cancellation = Some(Arc::clone(&cancellation));
    drop(active_cancellation);
    *state
        .downloaded_file
        .lock()
        .map_err(|_| "update manager lock failed".to_string())? = None;

    let result = download_to_temp_file(
        app,
        &update,
        expected_size,
        &expected_sha256,
        Arc::clone(&cancellation),
    )
    .await;
    *state
        .cancellation
        .lock()
        .map_err(|_| "update manager lock failed".to_string())? = None;

    *state
        .downloaded_file
        .lock()
        .map_err(|_| "update manager lock failed".to_string())? = Some(result?);
    Ok(())
}

async fn download_to_temp_file(
    app: AppHandle,
    update: &Update,
    expected_size: u64,
    expected_sha256: &str,
    cancellation: Arc<AtomicBool>,
) -> Result<TempPath, String> {
    use tokio::io::AsyncWriteExt;

    let client = reqwest::Client::builder()
        .https_only(true)
        .user_agent(concat!(
            env!("CARGO_PKG_NAME"),
            "/",
            env!("CARGO_PKG_VERSION")
        ))
        .timeout(std::time::Duration::from_secs(30 * 60))
        .build()
        .map_err(|error| format!("Could not prepare the update download: {error}"))?;
    let request = client
        .get(update.download_url.as_str())
        .header("Accept", "application/octet-stream");
    let wait_for_cancellation = async {
        loop {
            if cancellation.load(Ordering::Acquire) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    };
    tokio::pin!(wait_for_cancellation);
    let mut response = tokio::select! {
        result = request.send() => result
            .map_err(|error| format!("Update download failed: {error}"))?,
        _ = &mut wait_for_cancellation => return Err("Update download canceled.".to_string()),
    };
    if !response.status().is_success() {
        return Err(format!(
            "Update download failed with HTTP status {}.",
            response.status()
        ));
    }

    let total_bytes = response.content_length().or(Some(expected_size));
    if total_bytes.is_some_and(|size| size != expected_size) {
        return Err(
            "The installer size does not match the published release metadata.".to_string(),
        );
    }

    let temporary_file = tempfile::Builder::new()
        .prefix("tm-player-update-")
        .suffix(".exe")
        .tempfile()
        .map_err(|error| format!("Could not create a temporary update file: {error}"))?;
    let mut file = tokio::fs::File::from_std(
        temporary_file
            .reopen()
            .map_err(|error| format!("Could not open the temporary update file: {error}"))?,
    );
    let mut downloaded_bytes = 0_u64;
    let mut hasher = Sha256::new();
    while let Some(chunk) = tokio::select! {
        result = response.chunk() => result
            .map_err(|error| format!("Update download failed: {error}"))?,
        _ = &mut wait_for_cancellation => return Err("Update download canceled.".to_string()),
    } {
        downloaded_bytes += chunk.len() as u64;
        if downloaded_bytes > expected_size {
            return Err("The downloaded installer exceeds its published size.".to_string());
        }
        hasher.update(&chunk);
        file.write_all(&chunk)
            .await
            .map_err(|error| format!("Could not write the temporary update file: {error}"))?;
        app.emit(
            "update-download-progress",
            DownloadProgress {
                downloaded_bytes,
                total_bytes,
            },
        )
        .map_err(|error| format!("Could not report update download progress: {error}"))?;
    }
    if cancellation.load(Ordering::Acquire) {
        return Err("Update download canceled.".to_string());
    }
    file.flush()
        .await
        .map_err(|error| format!("Could not finish writing the update file: {error}"))?;
    file.sync_all()
        .await
        .map_err(|error| format!("Could not save the update file: {error}"))?;
    drop(file);

    if downloaded_bytes != expected_size {
        return Err("The downloaded installer size does not match the release.".to_string());
    }
    if format!("{:x}", hasher.finalize()) != expected_sha256 {
        return Err("The downloaded installer failed its SHA-256 checksum.".to_string());
    }
    let bytes = tokio::fs::read(temporary_file.path())
        .await
        .map_err(|error| format!("Could not verify the downloaded installer: {error}"))?;
    update
        .verify(&bytes)
        .map_err(|error| format!("The downloaded installer signature is invalid: {error}"))?;

    Ok(temporary_file.into_temp_path())
}

#[tauri::command]
pub fn cancel_update_download(state: State<'_, UpdateManager>) -> Result<(), String> {
    let cancellation = state
        .cancellation
        .lock()
        .map_err(|_| "update manager lock failed".to_string())?
        .clone();
    if let Some(cancellation) = cancellation {
        cancellation.store(true, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub fn install_update(state: State<'_, UpdateManager>) -> Result<(), String> {
    let update = state
        .update
        .lock()
        .map_err(|_| "update manager lock failed".to_string())?
        .clone()
        .ok_or_else(|| "No verified update is available to install.".to_string())?;
    let path = state
        .downloaded_file
        .lock()
        .map_err(|_| "update manager lock failed".to_string())?
        .as_ref()
        .map(|path| path.to_path_buf())
        .ok_or_else(|| "Download and verify the update before installing.".to_string())?;
    let bytes = std::fs::read(path)
        .map_err(|error| format!("Could not read the verified update file: {error}"))?;

    update
        .install(&bytes)
        .map_err(|error| format!("Could not launch the verified update installer: {error}"))
}

pub const fn github_repository() -> (&'static str, &'static str) {
    (GITHUB_OWNER, GITHUB_REPOSITORY)
}

#[cfg(test)]
mod tests {
    use super::{checksum_for_asset, is_newer_stable_release, url_filename};

    #[test]
    fn decodes_asset_names_from_github_urls() {
        assert_eq!(
            url_filename("https://github.com/releases/TM%20Player-setup.exe").as_deref(),
            Some("TM Player-setup.exe")
        );
    }

    #[test]
    fn compares_only_newer_stable_semver_releases() {
        assert!(is_newer_stable_release("v1.2.0", "1.1.9").unwrap());
        assert!(!is_newer_stable_release("v1.1.0", "1.1.0").unwrap());
        assert!(!is_newer_stable_release("v1.0.9", "1.1.0").unwrap());
        assert!(!is_newer_stable_release("v2.0.0-rc.1", "1.1.0").unwrap());
    }

    #[test]
    fn requires_a_single_valid_asset_checksum() {
        let checksum = "a".repeat(64);
        assert_eq!(
            checksum_for_asset(
                &format!("{checksum}  TM Player-setup.exe\n"),
                "TM Player-setup.exe"
            )
            .unwrap(),
            checksum
        );
        assert!(
            checksum_for_asset("invalid  TM Player-setup.exe\n", "TM Player-setup.exe").is_err()
        );
        assert!(checksum_for_asset("", "TM Player-setup.exe").is_err());
        assert!(checksum_for_asset(
            &format!("{checksum}  TM Player-setup.exe\n{checksum}  TM Player-setup.exe\n"),
            "TM Player-setup.exe"
        )
        .is_err());
    }
}
