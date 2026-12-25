//! Native desktop integration commands for Notion, Google Workspace (Drive, Docs, Sheets, Slides),
//! local Google Drive for Desktop folders, and BYOK/Ollama AI endpoints.
//!
//! Security boundary:
//! - `api_proxy_request` enforces an explicit HTTPS/loopback host allowlist so the WebView can
//!   make CORS-free requests to Notion, Google APIs, LLM providers, and local Ollama without
//!   exposing an arbitrary SSRF proxy.
//! - Blocks HTTPS->HTTP redirect downgrades, strips sensitive credentials on cross-origin
//!   redirects, rejects hop-by-hop/host headers, and caps response payloads at 64 MiB.
//! - `write_local_drive_files` validates that the target directory sits inside a detected
//!   Google Drive mount (`~/Library/CloudStorage/GoogleDrive-*` on macOS, `D..Z:\` on Windows),
//!   enforces cross-platform safe filenames, and writes atomically.

use base64::Engine;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::State;

const MAX_PROXY_REDIRECTS: usize = 5;
const MAX_PROXY_REQUEST_BYTES: usize = 16 * 1024 * 1024; // 16 MiB
const MAX_PROXY_RESPONSE_BYTES: usize = 64 * 1024 * 1024; // 64 MiB
static DRIVE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

const ALLOWED_HTTPS_HOSTS: &[&str] = &[
    "api.notion.com",
    "www.googleapis.com",
    "oauth2.googleapis.com",
    "sheets.googleapis.com",
    "docs.googleapis.com",
    "slides.googleapis.com",
    "api.anthropic.com",
    "api.openai.com",
    "generativelanguage.googleapis.com",
    "eutils.ncbi.nlm.nih.gov",
    "blast.ncbi.nlm.nih.gov",
    "www.addgene.org",
    "media.addgene.org",
    "rest.uniprot.org",
    "rest.ensembl.org",
    "parts.igem.org",
    "data.rcsb.org",
    "files.rcsb.org",
    "alphafold.ebi.ac.uk",
    "gggenome.dbcls.jp",
];

const ALLOWED_LOOPBACK_HOSTS: &[&str] = &["127.0.0.1", "localhost", "[::1]"];
const ALLOWED_LOOPBACK_PORTS: &[u16] = &[11434, 47822, 47825];

const FORBIDDEN_PROXY_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "te",
    "trailer",
    "upgrade",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
];

const SENSITIVE_AUTH_HEADERS: &[&str] = &[
    "authorization",
    "x-api-key",
    "x-goog-api-key",
    "cookie",
    "proxy-authorization",
];

#[derive(Clone)]
pub struct IntegrationHttpClient {
    client: reqwest::Client,
}

impl Default for IntegrationHttpClient {
    fn default() -> Self {
        Self::new()
    }
}

impl IntegrationHttpClient {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build hardened reqwest client with redirects disabled");
        Self { client }
    }

    pub fn client(&self) -> &reqwest::Client {
        &self.client
    }
}

fn is_allowed_proxy_url(raw_url: &str) -> Result<url::Url, String> {
    let trimmed = raw_url.trim();
    let parsed = url::Url::parse(trimmed).map_err(|e| {
        format!(
            "Invalid proxy URL '{}': {}",
            crate::oauth::redact_secrets(trimmed),
            crate::oauth::redact_secrets(&e.to_string())
        )
    })?;

    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Proxy URL must not contain embedded credentials".to_string());
    }

    let host = parsed
        .host_str()
        .ok_or_else(|| "Proxy URL is missing a host".to_string())?
        .to_ascii_lowercase();

    match parsed.scheme() {
        "https" => {
            if !ALLOWED_HTTPS_HOSTS.contains(&host.as_str()) {
                return Err(format!(
                    "Host '{}' is not on the pStash integration allowlist",
                    host
                ));
            }
            match parsed.port() {
                None | Some(443) => Ok(parsed),
                Some(port) => Err(format!(
                    "HTTPS proxy port {} is not permitted (only default 443 is allowed)",
                    port
                )),
            }
        }
        "http" => {
            if !ALLOWED_LOOPBACK_HOSTS.contains(&host.as_str()) {
                return Err(
                    "Plain HTTP proxy is restricted to localhost / 127.0.0.1 / [::1]".to_string(),
                );
            }
            match parsed.port() {
                Some(port) if ALLOWED_LOOPBACK_PORTS.contains(&port) => Ok(parsed),
                Some(port) => Err(format!(
                    "Plain HTTP loopback port {} is not allowed (permitted: 11434, 47822, 47825)",
                    port
                )),
                None => Err(
                    "Plain HTTP loopback proxy requires an explicit allowed port (11434, 47822, or 47825)"
                        .to_string(),
                ),
            }
        }
        scheme => Err(format!("Unsupported URL scheme '{}'", scheme)),
    }
}

fn validate_redirect_hop(current: &url::Url, next: &url::Url) -> Result<bool, String> {
    is_allowed_proxy_url(next.as_str())
        .map_err(|reason| format!("Blocked disallowed redirect target: {}", reason))?;

    if current.scheme() == "https" && next.scheme() != "https" {
        return Err(format!(
            "Blocked insecure HTTPS-to-{} redirect downgrade to '{}'",
            next.scheme(),
            next
        ));
    }

    let same_origin = current.scheme() == next.scheme()
        && current.host_str().map(|h| h.to_ascii_lowercase())
            == next.host_str().map(|h| h.to_ascii_lowercase())
        && current.port_or_known_default() == next.port_or_known_default();

    Ok(same_origin)
}

fn validate_and_collect_headers(
    headers: Option<HashMap<String, String>>,
) -> Result<Vec<(HeaderName, HeaderValue)>, String> {
    let mut out = Vec::new();
    let Some(map) = headers else {
        return Ok(out);
    };
    for (k, v) in map {
        let lower = k.trim().to_ascii_lowercase();
        if FORBIDDEN_PROXY_HEADERS.contains(&lower.as_str()) {
            return Err(format!(
                "Forbidden or hop-by-hop request header '{}' is not permitted",
                k
            ));
        }
        let name = HeaderName::from_bytes(k.trim().as_bytes())
            .map_err(|_| format!("Invalid request header name '{}'", k))?;
        let value = HeaderValue::from_str(&v)
            .map_err(|_| format!("Invalid request header value for '{}'", k))?;
        out.push((name, value));
    }
    Ok(out)
}

fn is_text_like_content_type(content_type: Option<&str>) -> bool {
    let Some(ct) = content_type else {
        return false;
    };
    let mime = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    mime.starts_with("text/")
        || mime == "application/json"
        || mime == "application/javascript"
        || mime == "application/xml"
        || mime == "application/x-www-form-urlencoded"
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiProxyRequest {
    pub url: String,
    pub method: String,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<String>,
    #[serde(default)]
    pub body_base64: Option<String>,
}

fn decode_proxy_request_body(
    body: Option<&str>,
    body_base64: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
    if body.is_some() && body_base64.is_some() {
        return Err("ApiProxyRequest cannot specify both 'body' and 'bodyBase64'".to_string());
    }
    if let Some(b64) = body_base64 {
        let trimmed = b64.trim();
        let max_encoded_len = MAX_PROXY_REQUEST_BYTES.div_ceil(3) * 4;
        if trimmed.len() > max_encoded_len {
            return Err(format!(
                "Proxy base64 request body exceeds {} byte decoded cap",
                MAX_PROXY_REQUEST_BYTES
            ));
        }
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(trimmed)
            .map_err(|e| format!("Invalid bodyBase64 payload: {}", e))?;
        if decoded.len() > MAX_PROXY_REQUEST_BYTES {
            return Err(format!(
                "Decoded proxy request body ({} bytes) exceeds {} byte cap",
                decoded.len(),
                MAX_PROXY_REQUEST_BYTES
            ));
        }
        return Ok(Some(decoded));
    }
    if let Some(text) = body {
        if text.len() > MAX_PROXY_REQUEST_BYTES {
            return Err(format!(
                "Proxy text request body ({} bytes) exceeds {} byte cap",
                text.len(),
                MAX_PROXY_REQUEST_BYTES
            ));
        }
        return Ok(Some(text.as_bytes().to_vec()));
    }
    Ok(None)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiProxyResponse {
    pub status: u16,
    pub ok: bool,
    pub text: String,
    pub headers: HashMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_base64: Option<String>,
}

pub(crate) fn check_proxy_url_offline_policy(
    offline: &crate::StrictOfflineState,
    parsed: &url::Url,
) -> Result<(), String> {
    if !offline.is_enabled() {
        return Ok(());
    }
    let host = parsed
        .host_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_allowed_loopback = parsed.scheme() == "http"
        && ALLOWED_LOOPBACK_HOSTS.contains(&host.as_str())
        && parsed
            .port()
            .map(|p| ALLOWED_LOOPBACK_PORTS.contains(&p))
            .unwrap_or(false);
    if is_allowed_loopback {
        return Ok(());
    }
    offline.require_online("external api_proxy_request")
}

/// Allowlisted CORS-free HTTP relay for Notion, Google Workspace, BYOK LLMs, and local Ollama.
#[tauri::command]
pub async fn api_proxy_request(
    http_state: State<'_, IntegrationHttpClient>,
    offline_state: State<'_, crate::StrictOfflineState>,
    req: ApiProxyRequest,
) -> Result<ApiProxyResponse, String> {
    let mut current_url = is_allowed_proxy_url(&req.url)?;
    check_proxy_url_offline_policy(offline_state.inner(), &current_url)?;
    let mut current_method =
        reqwest::Method::from_bytes(req.method.trim().to_ascii_uppercase().as_bytes())
            .map_err(|_| format!("Invalid HTTP method '{}'", req.method))?;
    let mut current_headers = validate_and_collect_headers(req.headers)?;
    let mut current_body =
        decode_proxy_request_body(req.body.as_deref(), req.body_base64.as_deref())?;

    let client = http_state.client();
    let mut resp = None;

    for hop in 0..=MAX_PROXY_REDIRECTS {
        let mut header_map = HeaderMap::new();
        for (name, val) in &current_headers {
            header_map.insert(name.clone(), val.clone());
        }

        let mut builder = client.request(current_method.clone(), current_url.as_str());
        builder = builder.headers(header_map);
        if let Some(ref raw_bytes) = current_body {
            builder = builder.body(raw_bytes.clone());
        }

        let candidate = builder
            .send()
            .await
            .map_err(|e| {
                format!(
                    "Integration request failed: {}",
                    crate::oauth::redact_secrets(&e.to_string())
                )
            })?;

        let status = candidate.status();
        if status.is_redirection() {
            if hop >= MAX_PROXY_REDIRECTS {
                return Err(format!(
                    "Too many redirects (maximum {} allowed)",
                    MAX_PROXY_REDIRECTS
                ));
            }
            let Some(loc_header) = candidate.headers().get(reqwest::header::LOCATION) else {
                resp = Some(candidate);
                break;
            };
            let loc_str = loc_header
                .to_str()
                .map_err(|_| "Redirect Location header is not valid ASCII".to_string())?;
            let next_url = current_url.join(loc_str).map_err(|e| {
                format!(
                    "Invalid redirect Location '{}': {}",
                    crate::oauth::redact_secrets(loc_str),
                    crate::oauth::redact_secrets(&e.to_string())
                )
            })?;
            let same_origin = validate_redirect_hop(&current_url, &next_url)?;
            check_proxy_url_offline_policy(offline_state.inner(), &next_url)?;

            if !same_origin {
                current_headers.retain(|(name, _)| {
                    !SENSITIVE_AUTH_HEADERS.contains(&name.as_str())
                });
            }

            if matches!(status.as_u16(), 301 | 302 | 303)
                && current_method != reqwest::Method::GET
                && current_method != reqwest::Method::HEAD
            {
                current_method = reqwest::Method::GET;
                current_body = None;
                current_headers.retain(|(name, _)| name.as_str() != "content-type");
            }

            current_url = next_url;
            continue;
        }

        resp = Some(candidate);
        break;
    }

    let mut resp = resp.ok_or_else(|| "Integration request produced no response".to_string())?;
    let status = resp.status().as_u16();
    let ok = resp.status().is_success();

    if let Some(cl) = resp.content_length() {
        if cl > MAX_PROXY_RESPONSE_BYTES as u64 {
            return Err(format!(
                "Response size ({} bytes) exceeds {} byte proxy cap",
                cl, MAX_PROXY_RESPONSE_BYTES
            ));
        }
    }

    let mut resp_headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(val_str) = v.to_str() {
            resp_headers.insert(k.as_str().to_ascii_lowercase(), val_str.to_string());
        }
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        format!(
            "Failed reading response body: {}",
            crate::oauth::redact_secrets(&e.to_string())
        )
    })? {
        if bytes.len().saturating_add(chunk.len()) > MAX_PROXY_RESPONSE_BYTES {
            return Err(format!(
                "Response stream exceeded {} byte proxy cap",
                MAX_PROXY_RESPONSE_BYTES
            ));
        }
        bytes.extend_from_slice(&chunk);
    }

    let content_type = resp_headers.get("content-type").map(|s| s.as_str());
    let text_like = is_text_like_content_type(content_type);
    let utf8_res = std::str::from_utf8(&bytes);
    let bytes_base64 = if !text_like || utf8_res.is_err() {
        Some(base64::engine::general_purpose::STANDARD.encode(&bytes))
    } else {
        None
    };
    let text = match utf8_res {
        Ok(s) => s.to_string(),
        Err(_) => String::from_utf8_lossy(&bytes).into_owned(),
    };

    Ok(ApiProxyResponse {
        status,
        ok,
        text,
        headers: resp_headers,
        bytes_base64,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalGoogleDriveFolder {
    pub account: String,
    pub label: String,
    pub path: String,
    pub kind: String,
}

fn collect_google_drive_roots() -> Vec<PathBuf> {
    #[cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(unused_mut))]
    let mut roots = Vec::new();
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            let cloud = home.join("Library").join("CloudStorage");
            if let Ok(entries) = fs::read_dir(&cloud) {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    if name.starts_with("GoogleDrive-") && entry.path().is_dir() {
                        roots.push(entry.path());
                    }
                }
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        for letter in b'D'..=b'Z' {
            let p = PathBuf::from(format!("{}:\\", letter as char));
            if p.join("My Drive").is_dir() || p.join("Shared drives").is_dir() {
                roots.push(p);
            }
        }
    }
    roots
}

/// Detect mounted Google Drive for Desktop folders (My Drive + Shared Drives) for zero-OAuth sync.
#[tauri::command]
pub fn detect_google_drive_folders() -> Vec<LocalGoogleDriveFolder> {
    let mut folders = Vec::new();
    for root in collect_google_drive_roots() {
        let dir_name = root
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_else(|| "GoogleDrive".to_string());
        let account = dir_name
            .strip_prefix("GoogleDrive-")
            .unwrap_or(&dir_name)
            .to_string();

        let my_drive = root.join("My Drive");
        if my_drive.is_dir() {
            folders.push(LocalGoogleDriveFolder {
                account: account.clone(),
                label: format!("My Drive ({})", account),
                path: my_drive.to_string_lossy().into_owned(),
                kind: "my_drive".to_string(),
            });
        }

        let shared = root.join("Shared drives");
        if let Ok(entries) = fs::read_dir(&shared) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    let sd_name = entry.file_name().to_string_lossy().into_owned();
                    folders.push(LocalGoogleDriveFolder {
                        account: account.clone(),
                        label: format!("Shared Drive: {}", sd_name),
                        path: entry.path().to_string_lossy().into_owned(),
                        kind: "shared_drive".to_string(),
                    });
                }
            }
        }
    }
    folders
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDriveFilePayload {
    pub file_name: String,
    pub content_utf8: Option<String>,
    pub content_base64: Option<String>,
}

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

fn is_safe_filename(name: &str) -> bool {
    if name.trim().is_empty() || name.len() > 200 {
        return false;
    }
    if name != name.trim() || name.ends_with('.') || name == "." || name == ".." {
        return false;
    }
    if name.chars().any(|c| {
        c < '\x20' || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
    }) {
        return false;
    }
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    if WINDOWS_RESERVED_NAMES.contains(&stem.as_str()) {
        return false;
    }
    let p = Path::new(name);
    let mut count = 0;
    for comp in p.components() {
        match comp {
            Component::Normal(_) => count += 1,
            _ => return false,
        }
    }
    count == 1
}

fn write_bytes_atomically(target: &Path, bytes: &[u8]) -> Result<(), String> {
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(format!(
                    "Refusing to overwrite directory '{}' via file write",
                    target.display()
                ));
            }
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to overwrite symlink '{}' via file write",
                    target.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "Failed to inspect target '{}': {}",
                target.display(),
                e
            ));
        }
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = DRIVE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "drivefile".to_string());
    let tmp_path = target.with_file_name(format!(
        ".{}.pstash.tmp.{}.{}.{}",
        file_name,
        std::process::id(),
        nanos,
        seq
    ));

    let write_res: Result<(), String> = (|| {
        let mut f = fs::File::create(&tmp_path)
            .map_err(|e| format!("Failed creating temp file {}: {}", tmp_path.display(), e))?;
        f.write_all(bytes)
            .map_err(|e| format!("Failed writing temp file {}: {}", tmp_path.display(), e))?;
        f.sync_all()
            .map_err(|e| format!("Failed syncing temp file {}: {}", tmp_path.display(), e))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    crate::fs_vault::atomic_replace_file(&tmp_path, target)
}

pub(crate) fn write_local_drive_files_checked(
    offline_state: &crate::StrictOfflineState,
    folder_path: String,
    subfolder_name: Option<String>,
    files: Vec<LocalDriveFilePayload>,
) -> Result<Vec<String>, String> {
    offline_state.require_online("write_local_drive_files")?;
    let base = crate::fs_vault::expand_tilde(&folder_path);
    let canon_base = fs::canonicalize(&base)
        .map_err(|e| format!("Google Drive folder not accessible: {}", e))?;

    let valid_roots: Vec<PathBuf> = collect_google_drive_roots()
        .into_iter()
        .filter_map(|r| fs::canonicalize(r).ok())
        .collect();

    if !valid_roots.iter().any(|r| canon_base.starts_with(r)) {
        return Err(
            "Target directory must be inside a detected Google Drive for Desktop folder"
                .to_string(),
        );
    }

    let target_dir = if let Some(sub) = subfolder_name.filter(|s| !s.trim().is_empty()) {
        if !is_safe_filename(&sub) {
            return Err("Invalid subfolder name".to_string());
        }
        let d = canon_base.join(sub);
        if let Ok(meta) = fs::symlink_metadata(&d) {
            if meta.file_type().is_symlink() {
                return Err("Refusing to write into symlinked subfolder".to_string());
            }
        }
        fs::create_dir_all(&d).map_err(|e| format!("Failed to create folder: {}", e))?;
        let canon_sub =
            fs::canonicalize(&d).map_err(|e| format!("Subfolder not accessible: {}", e))?;
        if !valid_roots.iter().any(|r| canon_sub.starts_with(r)) {
            return Err("Subfolder resolved outside Google Drive root".to_string());
        }
        canon_sub
    } else {
        canon_base
    };

    let mut written = Vec::new();
    for file in files {
        if !is_safe_filename(&file.file_name) {
            return Err(format!("Unsafe file name '{}'", file.file_name));
        }
        let out_path = target_dir.join(&file.file_name);
        match fs::symlink_metadata(&out_path) {
            Ok(meta) => {
                if meta.is_dir() {
                    return Err(format!(
                        "Refusing to overwrite directory '{}'",
                        file.file_name
                    ));
                }
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "Refusing to overwrite symlink '{}'",
                        file.file_name
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(format!(
                    "Failed to inspect target '{}': {}",
                    file.file_name, e
                ));
            }
        }
        if let Some(b64) = file.content_base64 {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("Invalid base64 payload: {}", e))?;
            write_bytes_atomically(&out_path, &bytes)?;
        } else if let Some(text) = file.content_utf8 {
            write_bytes_atomically(&out_path, text.as_bytes())?;
        } else {
            return Err(format!("File '{}' missing content", file.file_name));
        }
        written.push(out_path.to_string_lossy().into_owned());
    }

    Ok(written)
}

/// Write exported construct / report files into a mounted Google Drive for Desktop subfolder.
/// Blocked when Strict Offline Mode is active because Google Drive for Desktop syncs to cloud storage.
#[tauri::command]
pub fn write_local_drive_files(
    offline_state: tauri::State<'_, crate::StrictOfflineState>,
    folder_path: String,
    subfolder_name: Option<String>,
    files: Vec<LocalDriveFilePayload>,
) -> Result<Vec<String>, String> {
    write_local_drive_files_checked(&offline_state, folder_path, subfolder_name, files)
}

/// Constant-time byte slice equality check for CSRF nonces, bearer tokens, and secrets.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Open a verified `https://` URL in the user's system browser via `tauri-plugin-shell`.
pub fn launch_system_browser(app: &tauri::AppHandle, raw_url: &str) -> Result<(), String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Refusing to open malformed browser URL".to_string());
    }
    let parsed =
        url::Url::parse(trimmed).map_err(|e| format!("Invalid browser URL: {}", e))?;
    if parsed.scheme() != "https" {
        return Err("Refusing to open non-HTTPS URL in system browser".to_string());
    }
    use tauri_plugin_shell::ShellExt;
    #[allow(deprecated)]
    app.shell()
        .open(parsed.as_str(), None)
        .map_err(|e| format!("Failed to launch system browser: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_proxy_allowlist() {
        assert!(is_allowed_proxy_url("https://api.notion.com/v1/users/me").is_ok());
        assert!(is_allowed_proxy_url("https://api.notion.com:443/v1/users/me").is_ok());
        assert!(is_allowed_proxy_url("https://www.googleapis.com/drive/v3/files").is_ok());
        assert!(is_allowed_proxy_url("https://sheets.googleapis.com/v4/spreadsheets").is_ok());
        assert!(is_allowed_proxy_url("https://api.anthropic.com/v1/messages").is_ok());
        assert!(is_allowed_proxy_url("https://gggenome.dbcls.jp/hg38/3/nogap/ACGT.json").is_ok());
        assert!(is_allowed_proxy_url("http://127.0.0.1:11434/api/chat").is_ok());
        assert!(is_allowed_proxy_url("http://localhost:47822/health").is_ok());
        assert!(is_allowed_proxy_url("http://[::1]:11434/api/chat").is_ok());
        assert!(is_allowed_proxy_url("http://127.0.0.1:47825/health").is_ok());
        assert!(is_allowed_proxy_url("https://evil.example.com/steal").is_err());
        assert!(is_allowed_proxy_url("http://api.notion.com/v1/users/me").is_err());
    }

    #[test]
    fn rejects_ssrf_url_parsing_and_port_bypasses() {
        assert!(is_allowed_proxy_url("https://attacker.example?@api.notion.com").is_err());
        assert!(is_allowed_proxy_url("https://attacker.example#@api.notion.com").is_err());
        assert!(is_allowed_proxy_url("https://user:pass@api.notion.com/v1/users/me").is_err());
        assert!(is_allowed_proxy_url("https://user@api.notion.com/v1/users/me").is_err());
        assert!(is_allowed_proxy_url("https://api.notion.com:8443/v1/users/me").is_err());
        assert!(is_allowed_proxy_url("http://127.0.0.1:22/").is_err());
        assert!(is_allowed_proxy_url("http://127.0.0.1/").is_err());
        assert!(is_allowed_proxy_url("http://localhost:6379/").is_err());
        assert!(is_allowed_proxy_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn blocks_https_downgrade_redirects_and_detects_cross_origin_redirects() {
        let https_notion = url::Url::parse("https://api.notion.com/v1/pages").unwrap();
        let http_local = url::Url::parse("http://127.0.0.1:11434/api/chat").unwrap();
        let https_google = url::Url::parse("https://www.googleapis.com/drive/v3/files").unwrap();
        let https_notion_2 = url::Url::parse("https://api.notion.com/v1/users/me").unwrap();

        assert!(validate_redirect_hop(&https_notion, &http_local).is_err());
        assert_eq!(validate_redirect_hop(&https_notion, &https_google).unwrap(), false);
        assert_eq!(validate_redirect_hop(&https_notion, &https_notion_2).unwrap(), true);
    }

    #[test]
    fn rejects_forbidden_headers_and_unsafe_cross_platform_filenames() {
        let mut bad = HashMap::new();
        bad.insert("Host".to_string(), "evil.com".to_string());
        assert!(validate_and_collect_headers(Some(bad)).is_err());

        let mut bad_cl = HashMap::new();
        bad_cl.insert("Content-Length".to_string(), "999".to_string());
        assert!(validate_and_collect_headers(Some(bad_cl)).is_err());

        assert!(is_safe_filename("pUC19_λRed.dna"));
        assert!(!is_safe_filename("CON.txt"));
        assert!(!is_safe_filename("nul"));
        assert!(!is_safe_filename("bad:name.dna"));
        assert!(!is_safe_filename("trailingdot."));
        assert!(!is_safe_filename("bad|file?.gb"));
    }

    #[test]
    fn write_bytes_atomically_refuses_directories_and_symlinks() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let parent = std::env::temp_dir().join(format!(
            "pstash_integrations_atomic_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&parent);
        let existing_dir = parent.join("ExportedFolder");
        fs::create_dir_all(&existing_dir).unwrap();
        let marker = existing_dir.join("keep.txt");
        fs::write(&marker, "INTACT").unwrap();

        let dir_err = write_bytes_atomically(&existing_dir, b"OVERWRITE")
            .expect_err("must refuse overwriting directory");
        assert!(dir_err.contains("directory"));
        assert!(existing_dir.is_dir());
        assert_eq!(fs::read_to_string(&marker).unwrap(), "INTACT");

        let parent_names: Vec<String> = fs::read_dir(&parent)
            .unwrap()
            .filter_map(|e| e.ok().map(|x| x.file_name().to_string_lossy().into_owned()))
            .collect();
        assert_eq!(parent_names, vec!["ExportedFolder".to_string()]);

        #[cfg(unix)]
        {
            let link_target = parent.join("real_target.txt");
            let link_path = parent.join("link.txt");
            std::os::unix::fs::symlink(&link_target, &link_path).unwrap();
            let link_err = write_bytes_atomically(&link_path, b"VIA_LINK")
                .expect_err("must refuse overwriting symlink");
            assert!(link_err.contains("symlink"));
            assert!(!link_target.exists());
        }

        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn decode_proxy_request_body_handles_binary_base64_and_enforces_16_mib_cap() {
        assert_eq!(decode_proxy_request_body(None, None).unwrap(), None);
        assert_eq!(
            decode_proxy_request_body(Some("{\"ok\":true}"), None).unwrap(),
            Some(b"{\"ok\":true}".to_vec())
        );

        let png_stub: Vec<u8> = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe];
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png_stub);
        assert_eq!(
            decode_proxy_request_body(None, Some(&encoded)).unwrap(),
            Some(png_stub)
        );

        // Mutually ambiguous body + bodyBase64 must be rejected
        let both_err = decode_proxy_request_body(Some("text"), Some(&encoded))
            .expect_err("must reject simultaneous body and bodyBase64");
        assert!(both_err.contains("bodyBase64"));

        // Invalid base64 must be rejected
        let bad_b64 = decode_proxy_request_body(None, Some("not!valid!base64"))
            .expect_err("must reject invalid base64");
        assert!(bad_b64.contains("Invalid bodyBase64"));

        // Exact 16 MiB decoded payload is allowed
        let exact_cap = vec![0x41u8; MAX_PROXY_REQUEST_BYTES];
        let exact_b64 = base64::engine::general_purpose::STANDARD.encode(&exact_cap);
        assert_eq!(
            decode_proxy_request_body(None, Some(&exact_b64))
                .unwrap()
                .map(|v| v.len()),
            Some(MAX_PROXY_REQUEST_BYTES)
        );

        // > 16 MiB decoded payload must be rejected
        let over_cap = vec![0x41u8; MAX_PROXY_REQUEST_BYTES + 1];
        let over_b64 = base64::engine::general_purpose::STANDARD.encode(&over_cap);
        let over_err = decode_proxy_request_body(None, Some(&over_b64))
            .expect_err("must reject >16 MiB decoded bodyBase64");
        assert!(over_err.contains("cap"));
    }

    #[test]
    fn strict_offline_state_blocks_external_https_proxy_and_persists_atomically() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pstash_strict_offline_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&dir);
        let persist_file = dir.join(".pstash").join("strict-offline.json");

        let state = crate::StrictOfflineState::with_persist_path(persist_file.clone());
        assert!(!state.is_enabled());

        let notion_url = url::Url::parse("https://api.notion.com/v1/users/me").unwrap();
        let loopback_url = url::Url::parse("http://127.0.0.1:11434/api/tags").unwrap();
        assert!(check_proxy_url_offline_policy(&state, &notion_url).is_ok());

        state.set_and_persist(true).expect("persist offline=true");
        assert!(state.is_enabled());
        assert!(check_proxy_url_offline_policy(&state, &notion_url).is_err());
        assert!(check_proxy_url_offline_policy(&state, &loopback_url).is_ok());
        assert!(state.require_online("check_for_updates").is_err());
        assert!(state.require_online("oauth_pkce_login").is_err());
        assert!(state.require_online("open_release_url").is_err());

        // Reloading from persisted path preserves enabled=true
        let reloaded = crate::StrictOfflineState::with_persist_path(persist_file);
        assert!(reloaded.is_enabled());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn claude_cli_stream_json_emits_live_events_and_redacts_secrets() {
        let ndjson = concat!(
            "{\"type\":\"system\",\"subtype\":\"init\"}\n",
            "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"checking reading frame\"}}}\n",
            "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_start\",\"content_block\":{\"type\":\"tool_use\",\"name\":\"mcp__pstash__diagnose_construct\"}}}\n",
            "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"CDS is in-frame. \"}}}\n",
            "{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Key sk-ant-secretvalue123456\"}}}\n",
            "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"CDS is in-frame. Key sk-ant-secretvalue123456\"}\n"
        );
        let events = Arc::new(std::sync::Mutex::new(Vec::<AiStreamEvent>::new()));
        let sink = Arc::clone(&events);
        let assembled = read_claude_cli_stdout_streaming(
            std::io::Cursor::new(ndjson.as_bytes()),
            MAX_CLAUDE_CLI_OUTPUT_BYTES,
            "ps-req-1".to_string(),
            Some(Arc::new(move |ev| {
                sink.lock().unwrap().push(ev);
            })),
        );
        assert!(assembled.contains("CDS is in-frame."));
        assert!(!assembled.contains("sk-ant-secretvalue123456"));
        assert!(!assembled.contains("stream_event"));

        let captured = events.lock().unwrap();
        assert!(captured.iter().all(|e| e.request_id == "ps-req-1"));
        assert!(captured
            .iter()
            .any(|e| e.kind == "status" && e.phase.as_deref() == Some("Reasoning…")));
        assert!(captured
            .iter()
            .any(|e| e.kind == "tool_start" && e.tool.as_deref() == Some("diagnose_construct")));
        assert!(captured
            .iter()
            .any(|e| e.kind == "delta" && e.text.as_deref() == Some("CDS is in-frame. ")));
        assert!(captured
            .iter()
            .all(|e| !e.text.as_deref().unwrap_or("").contains("sk-ant-secretvalue123456")));

        // Model validator accepts pinned tags and rejects flag injection
        assert_eq!(
            validate_claude_cli_model(Some("claude-mythos-5-2[1m]")).unwrap(),
            Some("claude-mythos-5-2[1m]".to_string())
        );
        assert!(validate_claude_cli_model(Some("--dangerously-skip-permissions")).is_err());
        assert!(validate_claude_cli_model(Some("claude; rm -rf /")).is_err());
    }
}

const MAX_CLAUDE_CLI_PROMPT_BYTES: usize = 1024 * 1024;
const MAX_CLAUDE_CLI_OUTPUT_BYTES: usize = 2 * 1024 * 1024;
const CLAUDE_CLI_TIMEOUT_SECS: u64 = 180;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStreamEvent {
    pub request_id: String,
    /// `"status"` | `"tool_start"` | `"delta"` | `"done"` | `"error"`
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeCliPromptResult {
    pub ok: bool,
    pub model: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub exit_code: Option<i32>,
}

fn validate_claude_cli_model(model: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = model.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > 128 {
        return Err("Model identifier exceeds 128 characters.".to_string());
    }
    let first = raw.bytes().next().unwrap_or(0);
    if !first.is_ascii_alphanumeric() {
        return Err("Model identifier must start with an ASCII letter or digit.".to_string());
    }
    if raw.contains("..")
        || !raw.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'/' | b'-' | b'[' | b']')
        })
    {
        return Err("Model identifier contains disallowed characters.".to_string());
    }
    Ok(Some(raw.to_string()))
}

fn resolve_claude_cli_binary() -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    #[cfg(unix)]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            dirs.push(home.join(".local/bin"));
            dirs.push(home.join(".claude/local"));
            dirs.push(home.join(".npm-global/bin"));
            dirs.push(home.join(".volta/bin"));
            dirs.push(home.join(".bun/bin"));
        }
    }
    #[cfg(windows)]
    let names = ["claude.exe", "claude.cmd", "claude.bat", "claude"];
    #[cfg(not(windows))]
    let names = ["claude"];

    for dir in dirs {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if fs::metadata(&candidate)
                        .map(|m| (m.permissions().mode() & 0o111) != 0)
                        .unwrap_or(false)
                    {
                        return Some(candidate);
                    }
                }
                #[cfg(not(unix))]
                return Some(candidate);
            }
        }
    }
    None
}

enum ClaudeStreamLine {
    TextDelta(String),
    ThinkingDelta,
    ToolUseStart(String),
    AssistantSnapshot(String),
    Result(String),
    Control,
    PlainText,
}

fn parse_claude_stream_line(raw_line: &str) -> ClaudeStreamLine {
    let trimmed = raw_line.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') {
        return ClaudeStreamLine::PlainText;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return ClaudeStreamLine::PlainText;
    };
    let Some(frame_type) = val.get("type").and_then(|v| v.as_str()) else {
        return ClaudeStreamLine::PlainText;
    };
    match frame_type {
        "stream_event" => {
            let Some(event) = val.get("event") else {
                return ClaudeStreamLine::Control;
            };
            match event.get("type").and_then(|v| v.as_str()) {
                Some("content_block_delta") => {
                    let Some(delta) = event.get("delta") else {
                        return ClaudeStreamLine::Control;
                    };
                    match delta.get("type").and_then(|v| v.as_str()) {
                        Some("text_delta") => delta
                            .get("text")
                            .and_then(|v| v.as_str())
                            .filter(|s| !s.is_empty())
                            .map(|s| ClaudeStreamLine::TextDelta(s.to_string()))
                            .unwrap_or(ClaudeStreamLine::Control),
                        Some("thinking_delta") => ClaudeStreamLine::ThinkingDelta,
                        _ => ClaudeStreamLine::Control,
                    }
                }
                Some("content_block_start") => {
                    let Some(cb) = event.get("content_block") else {
                        return ClaudeStreamLine::Control;
                    };
                    if cb.get("type").and_then(|v| v.as_str()) == Some("tool_use") {
                        if let Some(name) = cb.get("name").and_then(|v| v.as_str()) {
                            if !name.is_empty() {
                                return ClaudeStreamLine::ToolUseStart(name.to_string());
                            }
                        }
                    }
                    ClaudeStreamLine::Control
                }
                _ => ClaudeStreamLine::Control,
            }
        }
        "assistant" => {
            if let Some(blocks) = val
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(|c| c.as_array())
            {
                let mut combined = String::new();
                for block in blocks {
                    if block.get("type").and_then(|v| v.as_str()) == Some("text") {
                        if let Some(text) = block.get("text").and_then(|v| v.as_str()) {
                            combined.push_str(text);
                        }
                    }
                }
                if !combined.is_empty() {
                    return ClaudeStreamLine::AssistantSnapshot(combined);
                }
            }
            ClaudeStreamLine::Control
        }
        "result" => ClaudeStreamLine::Result(
            val.get("result")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        ),
        "system" | "user" | "rate_limit_event" => ClaudeStreamLine::Control,
        _ => ClaudeStreamLine::PlainText,
    }
}

fn push_bounded_str(out: &mut String, piece: &str, max_bytes: usize) {
    if piece.is_empty() {
        return;
    }
    let remaining = max_bytes.saturating_sub(out.len());
    if remaining == 0 {
        return;
    }
    if piece.len() <= remaining {
        out.push_str(piece);
    } else {
        let mut end = remaining;
        while end > 0 && !piece.is_char_boundary(end) {
            end -= 1;
        }
        out.push_str(&piece[..end]);
    }
}

fn read_claude_cli_stdout_streaming<R: Read>(
    reader: R,
    max_bytes: usize,
    request_id: String,
    on_event: Option<Arc<dyn Fn(AiStreamEvent) + Send + Sync>>,
) -> String {
    let mut buf_reader = BufReader::new(reader);
    let mut raw_line = String::new();
    let mut streamed = String::new();
    let mut plain = String::new();
    let mut saw_claude_frame = false;
    let mut saw_text_delta = false;
    let mut needs_turn_break = false;
    let mut in_thinking = false;
    let mut last_assistant: Option<String> = None;
    let mut final_result: Option<String> = None;

    let emit = |ev: AiStreamEvent| {
        if let Some(cb) = &on_event {
            cb(ev);
        }
    };

    loop {
        raw_line.clear();
        match buf_reader.read_line(&mut raw_line) {
            Ok(0) => break,
            Ok(_) => match parse_claude_stream_line(&raw_line) {
                ClaudeStreamLine::TextDelta(delta) => {
                    saw_claude_frame = true;
                    saw_text_delta = true;
                    in_thinking = false;
                    let safe = crate::oauth::redact_secrets(&delta);
                    let mut emit_chunk = String::new();
                    if needs_turn_break && !streamed.is_empty() && !streamed.ends_with('\n') {
                        push_bounded_str(&mut streamed, "\n\n", max_bytes);
                        emit_chunk.push_str("\n\n");
                    }
                    needs_turn_break = false;
                    push_bounded_str(&mut streamed, &safe, max_bytes);
                    emit_chunk.push_str(&safe);
                    if !emit_chunk.is_empty() {
                        emit(AiStreamEvent {
                            request_id: request_id.clone(),
                            kind: "delta".to_string(),
                            phase: Some("Responding…".to_string()),
                            tool: None,
                            text: Some(emit_chunk),
                        });
                    }
                }
                ClaudeStreamLine::ThinkingDelta => {
                    saw_claude_frame = true;
                    if !in_thinking {
                        in_thinking = true;
                        emit(AiStreamEvent {
                            request_id: request_id.clone(),
                            kind: "status".to_string(),
                            phase: Some("Reasoning…".to_string()),
                            tool: None,
                            text: None,
                        });
                    }
                }
                ClaudeStreamLine::ToolUseStart(name) => {
                    saw_claude_frame = true;
                    in_thinking = false;
                    needs_turn_break = true;
                    let clean_name = name
                        .strip_prefix("mcp__pstash__")
                        .unwrap_or(&name)
                        .to_string();
                    emit(AiStreamEvent {
                        request_id: request_id.clone(),
                        kind: "tool_start".to_string(),
                        phase: Some(format!("Running {clean_name}…")),
                        tool: Some(clean_name),
                        text: None,
                    });
                }
                ClaudeStreamLine::AssistantSnapshot(text) => {
                    saw_claude_frame = true;
                    last_assistant = Some(crate::oauth::redact_secrets(&text));
                }
                ClaudeStreamLine::Result(text) => {
                    saw_claude_frame = true;
                    if !text.is_empty() {
                        final_result = Some(crate::oauth::redact_secrets(&text));
                    }
                }
                ClaudeStreamLine::Control => {
                    saw_claude_frame = true;
                }
                ClaudeStreamLine::PlainText => {
                    let safe = crate::oauth::redact_secrets(&raw_line);
                    push_bounded_str(&mut plain, &safe, max_bytes);
                    if !saw_claude_frame && !safe.is_empty() {
                        emit(AiStreamEvent {
                            request_id: request_id.clone(),
                            kind: "delta".to_string(),
                            phase: Some("Responding…".to_string()),
                            tool: None,
                            text: Some(safe),
                        });
                    }
                }
            },
            Err(_) => break,
        }
    }

    let out = if saw_claude_frame {
        if !saw_text_delta {
            if let Some(ref res) = final_result {
                if !res.is_empty() {
                    emit(AiStreamEvent {
                        request_id: request_id.clone(),
                        kind: "delta".to_string(),
                        phase: Some("Responding…".to_string()),
                        tool: None,
                        text: Some(res.clone()),
                    });
                }
            } else if let Some(ref snap) = last_assistant {
                if !snap.is_empty() {
                    emit(AiStreamEvent {
                        request_id: request_id.clone(),
                        kind: "delta".to_string(),
                        phase: Some("Responding…".to_string()),
                        tool: None,
                        text: Some(snap.clone()),
                    });
                }
            }
        }
        if !streamed.trim().is_empty() {
            streamed
        } else if let Some(res) = final_result.filter(|s| !s.trim().is_empty()) {
            res
        } else {
            last_assistant.unwrap_or_default()
        }
    } else {
        plain
    };
    crate::oauth::redact_secrets(&out)
}

fn read_bounded_stderr<R: Read>(mut reader: R, max_bytes: usize) -> String {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let remaining = max_bytes.saturating_sub(buf.len());
                if remaining > 0 {
                    buf.extend_from_slice(&chunk[..n.min(remaining)]);
                }
            }
            Err(_) => break,
        }
    }
    crate::oauth::redact_secrets(&String::from_utf8_lossy(&buf))
}

/// Stream a prompt through the user's locally signed-in Claude Code CLI (`--output-format
/// stream-json --verbose --include-partial-messages`) while honoring Strict Offline Mode.
#[tauri::command]
pub async fn run_claude_cli_prompt(
    window: tauri::WebviewWindow,
    offline_state: State<'_, crate::StrictOfflineState>,
    prompt: String,
    model: Option<String>,
    request_id: Option<String>,
) -> Result<ClaudeCliPromptResult, String> {
    use tauri::Emitter as _;
    if window.label() != "main" {
        return Err("run_claude_cli_prompt is restricted to the main window.".to_string());
    }
    offline_state.require_online("Claude Code CLI")?;
    if prompt.trim().is_empty() {
        return Err("Prompt must not be empty.".to_string());
    }
    if prompt.len() > MAX_CLAUDE_CLI_PROMPT_BYTES || prompt.contains('\0') {
        return Err("Prompt exceeds 1 MiB limit or contains NUL bytes.".to_string());
    }
    let validated_model = validate_claude_cli_model(model.as_deref())?;
    let bin_path = resolve_claude_cli_binary().ok_or_else(|| {
        "Claude Code CLI (`claude`) was not found in PATH. Install it or switch provider in Settings → AI & Integrations.".to_string()
    })?;

    let mut args = vec![
        "-p".to_string(),
        "--output-format".to_string(),
        "stream-json".to_string(),
        "--verbose".to_string(),
        "--include-partial-messages".to_string(),
        "--tools".to_string(),
        String::new(),
        "--permission-mode".to_string(),
        "plan".to_string(),
    ];
    if let Some(ref m) = validated_model {
        args.push("--model".to_string());
        args.push(m.clone());
    }

    let req_id_owned = request_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("pstash-cli-stream")
        .to_string();
    let stream_window = window.clone();
    let on_event: Arc<dyn Fn(AiStreamEvent) + Send + Sync> = Arc::new(move |ev| {
        let _ = stream_window.emit("pstash://ai-stream", ev);
    });

    tauri::async_runtime::spawn_blocking(move || {
        use std::process::{Command, Stdio};

        let mut child = Command::new(&bin_path)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to launch claude CLI: {e}"))?;

        on_event(AiStreamEvent {
            request_id: req_id_owned.clone(),
            kind: "status".to_string(),
            phase: Some("Thinking…".to_string()),
            tool: None,
            text: None,
        });

        let stdin_pipe = child.stdin.take();
        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let stream_req_id = req_id_owned.clone();
        let stream_cb = Arc::clone(&on_event);
        let stdout_thread = std::thread::spawn(move || match stdout_pipe {
            Some(r) => read_claude_cli_stdout_streaming(
                r,
                MAX_CLAUDE_CLI_OUTPUT_BYTES,
                stream_req_id,
                Some(stream_cb),
            ),
            None => String::new(),
        });
        let stderr_thread = std::thread::spawn(move || match stderr_pipe {
            Some(r) => read_bounded_stderr(r, MAX_CLAUDE_CLI_OUTPUT_BYTES),
            None => String::new(),
        });
        let stdin_thread = std::thread::spawn(move || {
            if let Some(mut stdin) = stdin_pipe {
                let _ = stdin.write_all(prompt.as_bytes());
                let _ = stdin.flush();
            }
        });

        let start = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break st,
                Ok(None) => {
                    if start.elapsed() >= Duration::from_secs(CLAUDE_CLI_TIMEOUT_SECS) {
                        let _ = child.kill();
                        let _ = child.wait();
                        on_event(AiStreamEvent {
                            request_id: req_id_owned.clone(),
                            kind: "done".to_string(),
                            phase: None,
                            tool: None,
                            text: None,
                        });
                        return Err(format!(
                            "Claude CLI timed out after {CLAUDE_CLI_TIMEOUT_SECS}s."
                        ));
                    }
                    std::thread::sleep(Duration::from_millis(30));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    on_event(AiStreamEvent {
                        request_id: req_id_owned.clone(),
                        kind: "done".to_string(),
                        phase: None,
                        tool: None,
                        text: None,
                    });
                    return Err(format!("Failed waiting for claude CLI: {e}"));
                }
            }
        };

        let _ = stdin_thread.join();
        let stdout = stdout_thread.join().unwrap_or_default();
        let stderr = stderr_thread.join().unwrap_or_default();
        on_event(AiStreamEvent {
            request_id: req_id_owned,
            kind: "done".to_string(),
            phase: None,
            tool: None,
            text: None,
        });
        Ok(ClaudeCliPromptResult {
            ok: status.success(),
            model: validated_model,
            stdout,
            stderr,
            exit_code: status.code(),
        })
    })
    .await
    .map_err(|e| format!("Claude CLI worker failed: {e}"))?
}
