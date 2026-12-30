//! Lightweight Open Science Infra / GitHub Releases update checker & verified browser launcher.
//!
//! Queries `openscienceinfra.com/api/updates/pstash` (with automatic fallback to
//! `api.github.com/repos/jameshyojaelee/pStash/releases/latest`) on demand
//! (or on throttled 24h startup check) and opens only verified `https://github.com/jameshyojaelee/pStash/...`
//! installer URLs in the user's system browser.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{Emitter, State};
use tauri_plugin_updater::UpdaterExt;

pub const UPDATE_PROGRESS_EVENT: &str = "pstash:update-progress";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignedUpdateProgress {
    pub phase: &'static str,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
}

pub const OPENSCIENCEINFRA_UPDATES_URL: &str =
    "https://openscienceinfra.com/api/updates/pstash";
pub const GITHUB_LATEST_RELEASE_URL: &str =
    "https://api.github.com/repos/jameshyojaelee/pStash/releases/latest";
pub const GITHUB_RELEASES_FALLBACK_URL: &str =
    "https://github.com/jameshyojaelee/pStash/releases/latest";
const MAX_RELEASE_JSON_BYTES: usize = 512 * 1024;
const MAX_REDIRECT_HOPS: usize = 3;
const MAX_RELEASE_NOTES_CHARS: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAssetInfo {
    pub name: String,
    pub download_url: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub tag_name: String,
    pub update_available: bool,
    pub release_url: String,
    pub download_url: String,
    pub download_asset_name: Option<String>,
    pub release_notes: String,
    pub published_at: Option<String>,
    pub platform: String,
}

#[derive(Debug, Deserialize)]
struct GitHubAssetPayload {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

#[derive(Debug, Deserialize)]
struct GitHubReleasePayload {
    tag_name: String,
    html_url: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubAssetPayload>,
}

/// Parse a semver string (e.g. `v0.1.4`, `0.1.4-rc.1+build.2`) into `(major, minor, patch, is_prerelease)`.
pub fn parse_semver_core(raw: &str) -> Option<(u64, u64, u64, bool)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_v = trimmed.trim_start_matches(['v', 'V']);
    let without_build = without_v.split('+').next()?.trim();
    let (core, is_prerelease) = match without_build.split_once('-') {
        Some((c, pre)) => (c, !pre.trim().is_empty()),
        None => (without_build, false),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch, is_prerelease))
}

/// Return true when `latest` represents a strictly newer version than `current`.
pub fn is_newer_version(current: &str, latest: &str) -> bool {
    let (Some((c_maj, c_min, c_pat, c_pre)), Some((l_maj, l_min, l_pat, l_pre))) =
        (parse_semver_core(current), parse_semver_core(latest))
    else {
        return false;
    };
    match (l_maj, l_min, l_pat).cmp(&(c_maj, c_min, c_pat)) {
        std::cmp::Ordering::Greater => true,
        std::cmp::Ordering::Less => false,
        std::cmp::Ordering::Equal => c_pre && !l_pre,
    }
}

/// Validate that a browser-launch release or installer URL points strictly to HTTPS `github.com/jameshyojaelee/pStash/...`.
pub fn is_allowed_release_url(raw: &str) -> bool {
    if raw.is_empty() || raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    if !host.eq_ignore_ascii_case("github.com") {
        return false;
    }
    if !matches!(parsed.port(), None | Some(443)) {
        return false;
    }
    let lower_path = parsed.path().to_ascii_lowercase();
    lower_path == "/jameshyojaelee/pstash" || lower_path.starts_with("/jameshyojaelee/pstash/")
}

fn is_allowed_api_redirect_url(raw: &url::Url) -> bool {
    if raw.scheme() != "https" || !raw.username().is_empty() || raw.password().is_some() {
        return false;
    }
    let Some(host) = raw.host_str() else {
        return false;
    };
    (host.eq_ignore_ascii_case("api.github.com")
        || host.eq_ignore_ascii_case("openscienceinfra.com"))
        && matches!(raw.port(), None | Some(443))
}

pub fn current_platform() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "macos"
    }
    #[cfg(target_os = "windows")]
    {
        "windows"
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        "linux"
    }
}

pub fn current_arch() -> &'static str {
    #[cfg(target_arch = "aarch64")]
    {
        "arm64"
    }
    #[cfg(target_arch = "x86_64")]
    {
        "x64"
    }
    #[cfg(all(not(target_arch = "aarch64"), not(target_arch = "x86_64")))]
    {
        "unknown"
    }
}

pub fn build_osi_update_check_url(current_version: &str, platform: &str, arch: &str) -> String {
    format!(
        "{}?v={}&os={}&arch={}",
        OPENSCIENCEINFRA_UPDATES_URL,
        current_version.trim(),
        platform.trim(),
        arch.trim()
    )
}

/// Select the best verified installer asset for `platform` (`macos`, `windows`, or `linux`).
pub fn select_platform_asset<'a>(
    assets: &'a [ReleaseAssetInfo],
    platform: &str,
) -> Option<&'a ReleaseAssetInfo> {
    let trusted: Vec<&ReleaseAssetInfo> = assets
        .iter()
        .filter(|a| is_allowed_release_url(&a.download_url))
        .collect();
    if trusted.is_empty() {
        return None;
    }

    let find_suffix = |suffix: &str| {
        trusted
            .iter()
            .copied()
            .find(|a| a.name.to_ascii_lowercase().ends_with(suffix))
    };

    match platform.to_ascii_lowercase().as_str() {
        "macos" => find_suffix("universal.dmg")
            .or_else(|| find_suffix(".dmg"))
            .or_else(|| find_suffix(".app.tar.gz")),
        "windows" => find_suffix("-setup.exe")
            .or_else(|| find_suffix(".exe"))
            .or_else(|| find_suffix(".msi")),
        "linux" => find_suffix(".appimage").or_else(|| find_suffix(".deb")),
        _ => None,
    }
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let count = trimmed.chars().count();
    if count <= max_chars {
        return trimmed.to_string();
    }
    let prefix: String = trimmed.chars().take(max_chars).collect();
    format!("{}…", prefix.trim_end())
}

async fn fetch_release_payload_from_url(
    client: &reqwest::Client,
    offline_state: &crate::StrictOfflineState,
    endpoint_url: &str,
    user_agent: &str,
    timeout_secs: u64,
) -> Result<GitHubReleasePayload, String> {
    let mut current_url = url::Url::parse(endpoint_url)
        .map_err(|e| format!("Invalid release endpoint: {}", e))?;

    let mut resp = None;
    for hop in 0..=MAX_REDIRECT_HOPS {
        offline_state.require_online("check_for_updates")?;
        let candidate = client
            .get(current_url.as_str())
            .header(reqwest::header::USER_AGENT, user_agent)
            .header(reqwest::header::ACCEPT, "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .timeout(std::time::Duration::from_secs(timeout_secs))
            .send()
            .await
            .map_err(|e| format!("Failed to reach release endpoint: {}", e))?;

        let status = candidate.status();
        if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
            if hop >= MAX_REDIRECT_HOPS {
                return Err(format!(
                    "Too many API redirects (maximum {})",
                    MAX_REDIRECT_HOPS
                ));
            }
            let Some(loc_header) = candidate.headers().get(reqwest::header::LOCATION) else {
                resp = Some(candidate);
                break;
            };
            let loc_str = loc_header
                .to_str()
                .map_err(|_| "Redirect Location header is invalid ASCII".to_string())?;
            let next_url = current_url
                .join(loc_str)
                .map_err(|e| format!("Invalid redirect Location: {}", e))?;
            if !is_allowed_api_redirect_url(&next_url) {
                return Err(format!(
                    "Blocked untrusted API redirect host '{}'",
                    next_url.host_str().unwrap_or("<unknown>")
                ));
            }
            current_url = next_url;
            continue;
        }

        resp = Some(candidate);
        break;
    }

    let mut resp = resp.ok_or_else(|| "Releases request returned no response".to_string())?;
    let status = resp.status();
    if status.as_u16() == 403 || status.as_u16() == 429 {
        return Err(
            "GitHub API rate limit reached while checking updates; please try again shortly."
                .to_string(),
        );
    }
    if !status.is_success() {
        return Err(format!(
            "Releases endpoint returned HTTP {} while checking for updates",
            status.as_u16()
        ));
    }

    if let Some(cl) = resp.content_length() {
        if cl > MAX_RELEASE_JSON_BYTES as u64 {
            return Err("Release metadata exceeded size limit".to_string());
        }
    }

    let mut body_bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed to read release response: {}", e))?
    {
        if body_bytes.len().saturating_add(chunk.len()) > MAX_RELEASE_JSON_BYTES {
            return Err("Release metadata exceeded 512 KiB size limit".to_string());
        }
        body_bytes.extend_from_slice(&chunk);
    }

    serde_json::from_slice(&body_bytes)
        .map_err(|e| format!("Failed to parse release metadata: {}", e))
}

/// Query Open Science Infra edge proxy (`openscienceinfra.com/api/updates/pstash`) with
/// automatic fallback to GitHub Releases (`api.github.com`), then match the OS installer.
#[tauri::command]
pub async fn check_for_updates(
    http_state: State<'_, crate::integrations::IntegrationHttpClient>,
    offline_state: State<'_, crate::StrictOfflineState>,
) -> Result<UpdateCheckResult, String> {
    offline_state.require_online("check_for_updates")?;
    let client = http_state.client();
    let current_version = env!("CARGO_PKG_VERSION").to_string();
    let platform = current_platform().to_string();
    let arch = current_arch();
    let user_agent = format!("pStash/{}", current_version);

    let osi_url = build_osi_update_check_url(&current_version, &platform, arch);
    let payload = match fetch_release_payload_from_url(client, &offline_state, &osi_url, &user_agent, 5).await {
        Ok(p) => p,
        Err(_) => {
            offline_state.require_online("check_for_updates")?;
            fetch_release_payload_from_url(client, &offline_state, GITHUB_LATEST_RELEASE_URL, &user_agent, 12)
                .await?
        }
    };

    let tag_name = payload.tag_name.trim().to_string();
    let latest_version = tag_name.trim_start_matches(['v', 'V']).to_string();
    let update_available =
        !payload.draft && !payload.prerelease && is_newer_version(&current_version, &latest_version);

    let release_url = payload
        .html_url
        .as_deref()
        .filter(|u| is_allowed_release_url(u))
        .unwrap_or(GITHUB_RELEASES_FALLBACK_URL)
        .to_string();

    let assets: Vec<ReleaseAssetInfo> = payload
        .assets
        .into_iter()
        .map(|a| ReleaseAssetInfo {
            name: a.name,
            download_url: a.browser_download_url,
            size: a.size,
        })
        .collect();

    let matched_asset = select_platform_asset(&assets, &platform);
    let download_url = matched_asset
        .map(|a| a.download_url.clone())
        .unwrap_or_else(|| release_url.clone());
    let download_asset_name = matched_asset.map(|a| a.name.clone());

    Ok(UpdateCheckResult {
        current_version,
        latest_version,
        tag_name,
        update_available,
        release_url,
        download_url,
        download_asset_name,
        release_notes: truncate_chars(payload.body.as_deref().unwrap_or(""), MAX_RELEASE_NOTES_CHARS),
        published_at: payload.published_at,
        platform,
    })
}

/// Open a verified `https://github.com/jameshyojaelee/pStash/...` release or installer URL in the default browser.
#[tauri::command]
pub fn open_release_url(
    app: tauri::AppHandle,
    offline_state: State<'_, crate::StrictOfflineState>,
    url: String,
) -> Result<(), String> {
    offline_state.require_online("open_release_url")?;
    if !is_allowed_release_url(&url) {
        return Err("Refusing to open non-pStash GitHub release URL".to_string());
    }
    crate::integrations::launch_system_browser(&app, &url)
}

/// 1-click Ed25519-signed in-app updater via `tauri-plugin-updater` + `tauri-plugin-process`.
/// Strictly gated by `StrictOfflineState`. Returns `NO_SIGNED_MANIFEST:` on 404 so the UI can
/// seamlessly fall back to opening the verified GitHub installer URL.
#[tauri::command]
pub async fn install_signed_update(
    app: tauri::AppHandle,
    offline_state: State<'_, crate::StrictOfflineState>,
) -> Result<(), String> {
    offline_state.require_online("install_signed_update")?;
    let updater = app
        .updater()
        .map_err(|e| format!("Updater unavailable: {e}"))?;
    let maybe_update = updater.check().await.map_err(|e| {
        let msg = e.to_string();
        let lower = msg.to_ascii_lowercase();
        if lower.contains("404")
            || lower.contains("not found")
            || lower.contains("could not fetch a valid release json")
        {
            format!("NO_SIGNED_MANIFEST: {msg}")
        } else {
            format!("Signed update check failed: {msg}")
        }
    })?;
    let Some(update) = maybe_update else {
        return Err("UP_TO_DATE: Already running the latest signed release.".to_string());
    };

    let _ = app.emit(
        UPDATE_PROGRESS_EVENT,
        SignedUpdateProgress {
            phase: "started",
            downloaded_bytes: 0,
            total_bytes: None,
        },
    );
    let downloaded = AtomicU64::new(0);
    let app_chunk = app.clone();
    let app_finish = app.clone();
    update
        .download_and_install(
            move |chunk_len, content_len| {
                let total_so_far =
                    downloaded.fetch_add(chunk_len as u64, Ordering::Relaxed) + chunk_len as u64;
                let _ = app_chunk.emit(
                    UPDATE_PROGRESS_EVENT,
                    SignedUpdateProgress {
                        phase: "progress",
                        downloaded_bytes: total_so_far,
                        total_bytes: content_len,
                    },
                );
            },
            move || {
                let _ = app_finish.emit(
                    UPDATE_PROGRESS_EVENT,
                    SignedUpdateProgress {
                        phase: "finished",
                        downloaded_bytes: 0,
                        total_bytes: None,
                    },
                );
            },
        )
        .await
        .map_err(|e| format!("Signed update install failed: {e}"))?;

    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn semver_comparison_handles_v_prefix_numeric_order_and_prereleases() {
        assert!(is_newer_version("0.1.3", "v0.1.4"));
        assert!(is_newer_version("v0.1.9", "0.1.10"));
        assert!(is_newer_version("0.1.3-rc.1", "0.1.3"));
        assert!(is_newer_version("0.1.3", "0.2.0"));
        assert!(!is_newer_version("0.1.3", "v0.1.3"));
        assert!(!is_newer_version("0.1.4", "v0.1.3"));
        assert!(!is_newer_version("0.1.4", "0.1.4-rc.1"));
        assert!(!is_newer_version("0.1.3", "invalid"));
    }

    #[test]
    fn selects_os_matched_release_assets_and_ignores_untrusted_urls() {
        let base = "https://github.com/jameshyojaelee/pStash/releases/download/v0.1.4";
        let assets = vec![
            ReleaseAssetInfo {
                name: "pStash_0.1.4_x86_64.dmg".to_string(),
                download_url: "https://evil.example.com/pStash_0.1.4_universal.dmg".to_string(),
                size: 100,
            },
            ReleaseAssetInfo {
                name: "pStash_0.1.4_universal.dmg".to_string(),
                download_url: format!("{}/pStash_0.1.4_universal.dmg", base),
                size: 15_000_000,
            },
            ReleaseAssetInfo {
                name: "pStash_0.1.4_x64-setup.exe".to_string(),
                download_url: format!("{}/pStash_0.1.4_x64-setup.exe", base),
                size: 12_000_000,
            },
            ReleaseAssetInfo {
                name: "pStash_0.1.4_x64_en-US.msi".to_string(),
                download_url: format!("{}/pStash_0.1.4_x64_en-US.msi", base),
                size: 14_000_000,
            },
            ReleaseAssetInfo {
                name: "pStash_0.1.4_amd64.deb".to_string(),
                download_url: format!("{}/pStash_0.1.4_amd64.deb", base),
                size: 11_000_000,
            },
            ReleaseAssetInfo {
                name: "pStash_0.1.4_amd64.AppImage".to_string(),
                download_url: format!("{}/pStash_0.1.4_amd64.AppImage", base),
                size: 16_000_000,
            },
        ];

        assert_eq!(
            select_platform_asset(&assets, "macos").map(|a| a.name.as_str()),
            Some("pStash_0.1.4_universal.dmg")
        );
        assert_eq!(
            select_platform_asset(&assets, "windows").map(|a| a.name.as_str()),
            Some("pStash_0.1.4_x64-setup.exe")
        );
        assert_eq!(
            select_platform_asset(&assets, "linux").map(|a| a.name.as_str()),
            Some("pStash_0.1.4_amd64.AppImage")
        );
    }

    #[test]
    fn validates_strict_github_repo_release_urls() {
        assert!(is_allowed_release_url(
            "https://github.com/jameshyojaelee/pStash/releases/latest"
        ));
        assert!(is_allowed_release_url(
            "https://github.com/jameshyojaelee/pStash/releases/download/v0.1.4/pStash_0.1.4_universal.dmg"
        ));
        assert!(!is_allowed_release_url(
            "http://github.com/jameshyojaelee/pStash/releases/latest"
        ));
        assert!(!is_allowed_release_url(
            "https://github.com/someone-else/pStash/releases/latest"
        ));
        assert!(!is_allowed_release_url(
            "https://github.com:8443/jameshyojaelee/pStash/releases/latest"
        ));
        assert!(!is_allowed_release_url(
            "https://user@github.com/jameshyojaelee/pStash/releases/latest"
        ));
        assert!(!is_allowed_release_url("javascript:alert(1)"));
    }

    #[test]
    fn builds_osi_update_check_url_with_version_os_and_arch() {
        let built = build_osi_update_check_url("0.2.1", "macos", "arm64");
        assert_eq!(
            built,
            "https://openscienceinfra.com/api/updates/pstash?v=0.2.1&os=macos&arch=arm64"
        );
        assert!(is_allowed_api_redirect_url(&url::Url::parse(&built).unwrap()));
        assert!(is_allowed_api_redirect_url(
            &url::Url::parse(GITHUB_LATEST_RELEASE_URL).unwrap()
        ));
        assert!(!is_allowed_api_redirect_url(
            &url::Url::parse("https://evil.example.com/api/updates/pstash").unwrap()
        ));
    }
}
