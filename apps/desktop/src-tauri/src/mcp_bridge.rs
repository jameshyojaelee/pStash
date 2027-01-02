use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

pub const DEFAULT_WS_BRIDGE_PORT: u16 = 47821;
pub const PIXELOLOGY_WS_BRIDGE_PORT: u16 = 47851;
pub const OSI_LIVE_V2_PROTOCOL: &str = "osi-live-v2";
pub const OSI_LIVE_V2_MIN_SECRET_BYTES: usize = 16;
pub const OSI_LIVE_V2_MAX_AGE_MS: i64 = 5 * 60 * 1000;
pub const OSI_LIVE_V2_MAX_FUTURE_SKEW_MS: i64 = 30 * 1000;
pub const OSI_LIVE_V2_REPLAY_CACHE_MAX: usize = 10_000;

const OSI_LIVE_V2_ALLOWED_APPS: &[&str] = &[
    "pixelogy",
    "flowcyto",
    "pstash",
    "figsmith",
    "sigcurve",
    "openscienceinfra-ios",
];

const MAX_WS_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_WS_FRAME_BYTES: usize = 4 * 1024 * 1024;
static WS_BRIDGE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WsBridgeRuntimeInfo {
    pub port: u16,
    pub token: String,
    pub pid: u32,
}

pub fn default_ws_bridge_file_path() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".pstash").join("ws-bridge.json"))
}

pub fn write_ws_bridge_file(
    path: &Path,
    port: u16,
    token: &str,
    pid: u32,
) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.is_dir() || meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to overwrite non-regular WS bridge runtime path {}",
                path.display()
            ));
        }
    }

    let parent = path.parent().ok_or_else(|| {
        format!(
            "WS bridge runtime path has no parent directory: {}",
            path.display()
        )
    })?;
    if let Ok(pmeta) = fs::symlink_metadata(parent) {
        if pmeta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to write WS bridge runtime file inside symlinked directory {}",
                parent.display()
            ));
        }
        if !pmeta.is_dir() {
            return Err(format!(
                "WS bridge runtime parent path {} is not a directory",
                parent.display()
            ));
        }
    } else {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(parent).map_err(|e| {
                format!("Failed creating WS bridge dir {}: {}", parent.display(), e)
            })?;
            fs::set_permissions(parent, fs::Permissions::from_mode(0o700)).map_err(|e| {
                format!(
                    "Failed setting 0700 permissions on WS bridge dir {}: {}",
                    parent.display(),
                    e
                )
            })?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating WS bridge dir {}: {}", parent.display(), e))?;
        }
    }

    let payload = serde_json::to_string_pretty(&WsBridgeRuntimeInfo {
        port,
        token: token.to_string(),
        pid,
    })
    .map_err(|e| format!("Failed serializing WS bridge runtime info: {}", e))?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = WS_BRIDGE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "ws-bridge.json".to_string());
    let tmp_path = parent.join(format!(
        ".{}.pstash.tmp.{}.{}.{}",
        file_name, pid, nanos, seq
    ));

    let write_res: Result<(), String> = (|| {
        #[cfg(unix)]
        let mut tmp_file = {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)
                .map_err(|e| {
                    format!(
                        "Failed creating WS bridge temp file {}: {}",
                        tmp_path.display(),
                        e
                    )
                })?
        };
        #[cfg(not(unix))]
        let mut tmp_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| {
                format!(
                    "Failed creating WS bridge temp file {}: {}",
                    tmp_path.display(),
                    e
                )
            })?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
                format!(
                    "Failed setting 0600 permissions on WS bridge temp file {}: {}",
                    tmp_path.display(),
                    e
                )
            })?;
        }

        tmp_file
            .write_all(payload.as_bytes())
            .and_then(|_| tmp_file.write_all(b"\n"))
            .map_err(|e| {
                format!(
                    "Failed writing WS bridge temp file {}: {}",
                    tmp_path.display(),
                    e
                )
            })?;
        tmp_file.sync_all().map_err(|e| {
            format!(
                "Failed syncing WS bridge temp file {}: {}",
                tmp_path.display(),
                e
            )
        })?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    crate::fs_vault::atomic_replace_file(&tmp_path, path)
}

pub fn cleanup_ws_bridge_file(path: &Path, expected_pid: u32) -> Result<(), String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(format!(
                "Failed inspecting WS bridge runtime file {}: {}",
                path.display(),
                e
            ))
        }
    };
    if meta.is_dir() || meta.file_type().is_symlink() {
        return Ok(());
    }

    let raw = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => {
            return Err(format!(
                "Failed reading WS bridge runtime file {}: {}",
                path.display(),
                e
            ))
        }
    };

    let parsed: WsBridgeRuntimeInfo = match serde_json::from_str(&raw) {
        Ok(info) => info,
        Err(_) => return Ok(()),
    };

    if parsed.pid == expected_pid {
        match fs::remove_file(path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(format!(
                    "Failed removing WS bridge runtime file {}: {}",
                    path.display(),
                    e
                ))
            }
        }
    }

    Ok(())
}

pub fn remove_own_ws_bridge_file() {
    if let Some(path) = default_ws_bridge_file_path() {
        let _ = cleanup_ws_bridge_file(&path, std::process::id());
    }
}

/// Returns `true` only for Tauri WebView origins (plus Vite dev server port 5173 in debug builds).
pub fn is_allowed_ws_origin(origin: &str) -> bool {
    let lower = origin.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "tauri://localhost" | "https://tauri.localhost" | "http://tauri.localhost"
    ) {
        return true;
    }

    #[cfg(debug_assertions)]
    if matches!(
        lower.as_str(),
        "http://localhost:5173" | "http://127.0.0.1:5173" | "http://[::1]:5173"
    ) {
        return true;
    }

    false
}

pub(crate) fn try_generate_ws_bridge_token<F>(fill_random: F) -> Result<String, String>
where
    F: FnOnce(&mut [u8]) -> Result<(), String>,
{
    let mut bytes = [0u8; 24];
    fill_random(&mut bytes)
        .map_err(|e| format!("CSPRNG failure generating WS bridge token: {}", e))?;
    if bytes.iter().all(|&b| b == 0) {
        return Err("CSPRNG returned degenerate all-zero bytes for WS bridge token".to_string());
    }
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

fn generate_ws_bridge_token() -> String {
    try_generate_ws_bridge_token(|buf| getrandom::getrandom(buf).map_err(|e| e.to_string()))
        .expect("OS CSPRNG failed when generating pStash WS bridge token; refusing insecure fallback")
}

fn extract_ws_request_token(req: &Request) -> Option<String> {
    if let Some(auth_val) = req.headers().get("authorization").and_then(|v| v.to_str().ok()) {
        let trimmed_auth = auth_val.trim();
        if trimmed_auth.len() > 7 && trimmed_auth[..7].eq_ignore_ascii_case("bearer ") {
            let trimmed = trimmed_auth[7..].trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    if let Some(query) = req.uri().query() {
        for pair in query.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == "token" && !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
struct BroadcastEnvelope {
    sender_id: u64,
    target_client_id: Option<u64>,
    payload: String,
}

struct ConnectedClientGuard {
    counter: Arc<AtomicUsize>,
}

impl Drop for ConnectedClientGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Relaxed);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub port: u16,
    pub url: String,
    pub token: String,
    pub listening: bool,
    pub connected_clients: usize,
    pub events_relayed: u64,
}

/// Pure-Rust RFC 2104 HMAC-SHA256 reusing the existing `sha2` crate (zero GPL / zero new deps).
pub fn hmac_sha256(secret: &[u8], message: &[u8]) -> [u8; 32] {
    let mut key_block = [0u8; 64];
    if secret.len() > 64 {
        let hashed = Sha256::digest(secret);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..secret.len()].copy_from_slice(secret);
    }

    let mut ipad = [0u8; 64];
    let mut opad = [0u8; 64];
    for i in 0..64 {
        ipad[i] = key_block[i] ^ 0x36;
        opad[i] = key_block[i] ^ 0x5c;
    }

    let mut inner = Sha256::new();
    inner.update(&ipad);
    inner.update(message);
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(&opad);
    outer.update(&inner_digest);
    let outer_digest = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&outer_digest);
    out
}

fn bytes_to_lower_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_lower_hex_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let bytes = hex.as_bytes();
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = match bytes[i * 2] {
            b'0'..=b'9' => bytes[i * 2] - b'0',
            b'a'..=b'f' => bytes[i * 2] - b'a' + 10,
            _ => return None,
        };
        let lo = match bytes[i * 2 + 1] {
            b'0'..=b'9' => bytes[i * 2 + 1] - b'0',
            b'a'..=b'f' => bytes[i * 2 + 1] - b'a' + 10,
            _ => return None,
        };
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

/// RFC 8785 canonical JSON serialization matching Pixelogy & pStash TypeScript `canonicalJson`.
pub fn canonical_json_value(value: &serde_json::Value) -> Result<String, String> {
    let mut out = String::new();
    write_canonical_json(value, &mut out)?;
    Ok(out)
}

fn write_canonical_json(value: &serde_json::Value, out: &mut String) -> Result<(), String> {
    match value {
        serde_json::Value::Null => {
            out.push_str("null");
            Ok(())
        }
        serde_json::Value::Bool(b) => {
            out.push_str(if *b { "true" } else { "false" });
            Ok(())
        }
        serde_json::Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                out.push_str(&i.to_string());
                Ok(())
            } else if let Some(u) = n.as_u64() {
                out.push_str(&u.to_string());
                Ok(())
            } else if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err("RFC 8785 canonical JSON forbids non-finite numbers".to_string());
                }
                if f == 0.0 {
                    out.push('0');
                } else if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 {
                    out.push_str(&(f as i64).to_string());
                } else {
                    let s = serde_json::to_string(&f)
                        .map_err(|e| format!("Failed serializing float: {}", e))?;
                    if let Some(stripped) = s.strip_suffix(".0") {
                        out.push_str(stripped);
                    } else {
                        out.push_str(&s);
                    }
                }
                Ok(())
            } else {
                Err("Unsupported JSON number".to_string())
            }
        }
        serde_json::Value::String(s) => {
            let escaped = serde_json::to_string(s)
                .map_err(|e| format!("Failed escaping JSON string: {}", e))?;
            out.push_str(&escaped);
            Ok(())
        }
        serde_json::Value::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_canonical_json(item, out)?;
            }
            out.push(']');
            Ok(())
        }
        serde_json::Value::Object(map) => {
            let mut entries: Vec<(&String, &serde_json::Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            out.push('{');
            for (idx, (k, v)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                let key_json = serde_json::to_string(k)
                    .map_err(|e| format!("Failed escaping object key: {}", e))?;
                out.push_str(&key_json);
                out.push(':');
                write_canonical_json(v, out)?;
            }
            out.push('}');
            Ok(())
        }
    }
}

/// Howard Hinnant's exact civil-date-to-days-since-Unix-epoch formula.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let d = day as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + (doe as i64) - 719_468
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || (year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if is_leap_year(year) {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// Parses an RFC 3339 / ISO-8601 timestamp with timezone offset (`Z` or `±HH:MM`) into UTC ms.
pub fn parse_iso8601_utc_ms(raw: &str) -> Result<i64, String> {
    let bytes = raw.as_bytes();
    if bytes.len() < 20 {
        return Err(format!("ISO-8601 timestamp too short: {}", raw));
    }
    if bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return Err(format!("Malformed ISO-8601 timestamp: {}", raw));
    }

    let year: i64 = raw[0..4]
        .parse()
        .map_err(|_| format!("Invalid year in {}", raw))?;
    let month: u32 = raw[5..7]
        .parse()
        .map_err(|_| format!("Invalid month in {}", raw))?;
    let day: u32 = raw[8..10]
        .parse()
        .map_err(|_| format!("Invalid day in {}", raw))?;
    let hour: u32 = raw[11..13]
        .parse()
        .map_err(|_| format!("Invalid hour in {}", raw))?;
    let minute: u32 = raw[14..16]
        .parse()
        .map_err(|_| format!("Invalid minute in {}", raw))?;
    let second: u32 = raw[17..19]
        .parse()
        .map_err(|_| format!("Invalid second in {}", raw))?;

    if month < 1 || month > 12 || day < 1 || day > days_in_month(year, month) {
        return Err(format!("Invalid calendar date in {}", raw));
    }
    if hour > 23 || minute > 59 || second > 59 {
        return Err(format!("Invalid wall clock time in {}", raw));
    }

    let mut pos = 19usize;
    let mut millis: i64 = 0;
    if pos < bytes.len() && bytes[pos] == b'.' {
        pos += 1;
        let frac_start = pos;
        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
            pos += 1;
        }
        let frac_len = pos - frac_start;
        if frac_len == 0 {
            return Err(format!("Empty fractional seconds in {}", raw));
        }
        let frac_str = &raw[frac_start..pos];
        let mut ms_val: i64 = 0;
        for i in 0..3 {
            ms_val *= 10;
            if let Some(ch) = frac_str.as_bytes().get(i) {
                ms_val += (*ch - b'0') as i64;
            }
        }
        millis = ms_val;
    }

    let tz = &raw[pos..];
    let offset_secs: i64 = if tz == "Z" || tz == "z" {
        0
    } else if tz.len() == 6
        && (tz.starts_with('+') || tz.starts_with('-'))
        && tz.as_bytes()[3] == b':'
    {
        let sign: i64 = if tz.starts_with('+') { 1 } else { -1 };
        let tz_h: i64 = tz[1..3]
            .parse()
            .map_err(|_| format!("Invalid timezone hour in {}", raw))?;
        let tz_m: i64 = tz[4..6]
            .parse()
            .map_err(|_| format!("Invalid timezone minute in {}", raw))?;
        if tz_h > 23 || tz_m > 59 {
            return Err(format!("Timezone offset out of range in {}", raw));
        }
        sign * (tz_h * 3600 + tz_m * 60)
    } else {
        return Err(format!("Missing or invalid timezone offset in {}", raw));
    };

    let days = days_from_civil(year, month, day);
    let secs = days * 86_400 + (hour as i64) * 3600 + (minute as i64) * 60 + (second as i64)
        - offset_secs;
    Ok(secs * 1000 + millis)
}

/// Strictly validates that an OSI endpoint URL targets ONLY loopback (`127.0.0.1`, `localhost`, `[::1]`).
pub fn is_loopback_osi_url(raw_url: &str) -> bool {
    if raw_url.is_empty()
        || raw_url.len() > 2048
        || raw_url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return false;
    }
    let Some((scheme, rest)) = raw_url.split_once("://") else {
        return false;
    };
    let scheme_lower = scheme.to_ascii_lowercase();
    if !matches!(scheme_lower.as_str(), "ws" | "wss" | "http" | "https") {
        return false;
    }
    let authority = rest.split(&['/', '?', '#'][..]).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains('\\') {
        return false;
    }
    let (host_part, port_part) = if authority.starts_with('[') {
        let Some(close) = authority.find(']') else {
            return false;
        };
        let host = &authority[..=close];
        let tail = &authority[close + 1..];
        if tail.is_empty() {
            (host, None)
        } else if let Some(p) = tail.strip_prefix(':') {
            (host, Some(p))
        } else {
            return false;
        }
    } else if let Some((h, p)) = authority.split_once(':') {
        if p.contains(':') {
            return false;
        }
        (h, Some(p))
    } else {
        (authority, None)
    };

    let host_lower = host_part.to_ascii_lowercase();
    if !matches!(host_lower.as_str(), "127.0.0.1" | "localhost" | "[::1]") {
        return false;
    }
    if let Some(port_str) = port_part {
        if port_str.is_empty() || port_str.len() > 5 || !port_str.bytes().all(|b| b.is_ascii_digit())
        {
            return false;
        }
        let Ok(port_num) = port_str.parse::<u16>() else {
            return false;
        };
        if port_num == 0 {
            return false;
        }
    }
    url::Url::parse(raw_url)
        .map(|u| u.username().is_empty() && u.password().is_none())
        .unwrap_or(false)
}

fn is_valid_osi_nonce(nonce: &str) -> bool {
    let len = nonce.len();
    (16..=128).contains(&len)
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn current_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub struct OsiReplayCache {
    seen: HashMap<String, i64>,
    order: VecDeque<String>,
    max_age_ms: i64,
    max_entries: usize,
}

impl OsiReplayCache {
    pub fn new(max_age_ms: i64, max_entries: usize) -> Self {
        Self {
            seen: HashMap::new(),
            order: VecDeque::new(),
            max_age_ms,
            max_entries,
        }
    }

    pub fn prune(&mut self, now_ms: i64) {
        self.seen.retain(|_, exp| *exp > now_ms);
        while let Some(front) = self.order.front() {
            if !self.seen.contains_key(front) {
                self.order.pop_front();
            } else {
                break;
            }
        }
    }

    pub fn check_and_record(
        &mut self,
        source_app: &str,
        nonce: &str,
        now_ms: i64,
    ) -> Result<(), String> {
        self.prune(now_ms);
        let key = format!("{}:{}", source_app, nonce);
        if let Some(&exp) = self.seen.get(&key) {
            if exp > now_ms {
                return Err(format!(
                    "Replayed OSI nonce detected for sourceApp=\"{}\"",
                    source_app
                ));
            }
        }
        while self.seen.len() >= self.max_entries {
            if let Some(oldest) = self.order.pop_front() {
                self.seen.remove(&oldest);
            } else {
                break;
            }
        }
        self.seen.insert(key.clone(), now_ms + self.max_age_ms);
        self.order.push_back(key);
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OsiLiveV2Ack {
    pub protocol: String,
    pub kind: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub envelope_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub received_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OsiLiveV2VerificationError {
    pub code: &'static str,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedOsiLiveV2Meta {
    pub envelope_id: String,
    pub source_app: String,
    pub target_app: String,
    pub message_type: String,
}

fn build_osi_unsigned_object(
    envelope: &serde_json::Map<String, serde_json::Value>,
) -> Result<serde_json::Value, OsiLiveV2VerificationError> {
    let mut unsigned = serde_json::Map::new();
    for key in [
        "protocol",
        "envelopeId",
        "sourceApp",
        "targetApp",
        "messageType",
        "sentAtIso",
        "nonce",
        "payload",
    ] {
        let Some(val) = envelope.get(key) else {
            return Err(OsiLiveV2VerificationError {
                code: "OSI_INVALID_ENVELOPE",
                message: format!("Missing required osi-live-v2 field \"{}\"", key),
            });
        };
        unsigned.insert(key.to_string(), val.clone());
    }
    if let Some(seq) = envelope.get("seq") {
        if !seq.is_null() {
            if seq.as_u64().is_none() {
                return Err(OsiLiveV2VerificationError {
                    code: "OSI_INVALID_ENVELOPE",
                    message: "seq must be a non-negative integer".to_string(),
                });
            }
            unsigned.insert("seq".to_string(), seq.clone());
        }
    }
    Ok(serde_json::Value::Object(unsigned))
}

/// Signs an unsigned `osi-live-v2` JSON object with HMAC-SHA256 using RFC 8785 canonical JSON.
pub fn sign_osi_live_v2_envelope(
    unsigned_envelope: &serde_json::Value,
    secret: &[u8],
) -> Result<serde_json::Value, String> {
    if secret.len() < OSI_LIVE_V2_MIN_SECRET_BYTES {
        return Err(format!(
            "OSI HMAC secret must be at least {} bytes",
            OSI_LIVE_V2_MIN_SECRET_BYTES
        ));
    }
    let obj = unsigned_envelope
        .as_object()
        .ok_or_else(|| "unsigned_envelope must be a JSON object".to_string())?;
    let unsigned = build_osi_unsigned_object(obj).map_err(|e| e.message)?;
    let canonical = canonical_json_value(&unsigned)?;
    let signing_input = format!("{}\n{}", OSI_LIVE_V2_PROTOCOL, canonical);
    let mac = hmac_sha256(secret, signing_input.as_bytes());

    let mut signed = unsigned
        .as_object()
        .cloned()
        .unwrap_or_default();
    signed.insert(
        "hmacAlg".to_string(),
        serde_json::Value::String("HMAC-SHA256".to_string()),
    );
    signed.insert(
        "hmacSha256".to_string(),
        serde_json::Value::String(bytes_to_lower_hex(&mac)),
    );
    Ok(serde_json::Value::Object(signed))
}

/// Verifies an inbound `osi-live-v2` frame: strict peer allowlist, anti-reflection,
/// timestamp TTL & future-skew bounds, constant-time HMAC-SHA256 verification over
/// RFC 8785 canonical JSON, and post-auth replay-nonce registration.
pub fn verify_osi_live_v2_envelope(
    raw: &serde_json::Value,
    secret: &[u8],
    replay_cache: &Mutex<OsiReplayCache>,
    now_ms: i64,
) -> Result<VerifiedOsiLiveV2Meta, OsiLiveV2VerificationError> {
    if secret.len() < OSI_LIVE_V2_MIN_SECRET_BYTES {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_WEAK_SECRET",
            message: format!(
                "OSI HMAC secret must be at least {} bytes",
                OSI_LIVE_V2_MIN_SECRET_BYTES
            ),
        });
    }

    let Some(obj) = raw.as_object() else {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "osi-live-v2 envelope must be a JSON object".to_string(),
        });
    };

    if obj.get("protocol").and_then(|v| v.as_str()) != Some(OSI_LIVE_V2_PROTOCOL) {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "Invalid protocol literal; expected \"osi-live-v2\"".to_string(),
        });
    }

    let envelope_id = obj
        .get("envelopeId")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .ok_or_else(|| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "envelopeId must be a non-empty string (<= 128 chars)".to_string(),
        })?;

    let source_app = obj
        .get("sourceApp")
        .and_then(|v| v.as_str())
        .filter(|s| OSI_LIVE_V2_ALLOWED_APPS.contains(s))
        .ok_or_else(|| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "sourceApp is not in the OSI peer allowlist".to_string(),
        })?;

    let target_app = obj
        .get("targetApp")
        .and_then(|v| v.as_str())
        .filter(|s| OSI_LIVE_V2_ALLOWED_APPS.contains(s))
        .ok_or_else(|| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "targetApp is not in the OSI peer allowlist".to_string(),
        })?;

    if source_app == target_app {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "sourceApp and targetApp must differ to prevent reflection attacks"
                .to_string(),
        });
    }

    let message_type = obj
        .get("messageType")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "messageType must be a non-empty string".to_string(),
        })?;

    let payload_kind = obj
        .get("payload")
        .and_then(|p| p.as_object())
        .and_then(|p| p.get("kind"))
        .and_then(|v| v.as_str())
        .ok_or_else(|| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "payload must be an object containing string field \"kind\"".to_string(),
        })?;

    if message_type != payload_kind {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: format!(
                "messageType \"{}\" does not match payload.kind \"{}\"",
                message_type, payload_kind
            ),
        });
    }

    let nonce = obj
        .get("nonce")
        .and_then(|v| v.as_str())
        .filter(|n| is_valid_osi_nonce(n))
        .ok_or_else(|| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "nonce must be 16..128 URL-safe alphanumeric characters".to_string(),
        })?;

    let sent_at_iso = obj
        .get("sentAtIso")
        .and_then(|v| v.as_str())
        .ok_or_else(|| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "sentAtIso must be an ISO-8601 timestamp string".to_string(),
        })?;

    let sent_at_ms = parse_iso8601_utc_ms(sent_at_iso).map_err(|msg| OsiLiveV2VerificationError {
        code: "OSI_INVALID_ENVELOPE",
        message: msg,
    })?;

    if now_ms - sent_at_ms > OSI_LIVE_V2_MAX_AGE_MS {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_EXPIRED_ENVELOPE",
            message: format!(
                "OSI envelope expired ({}s old; max {}s)",
                (now_ms - sent_at_ms) / 1000,
                OSI_LIVE_V2_MAX_AGE_MS / 1000
            ),
        });
    }
    if sent_at_ms - now_ms > OSI_LIVE_V2_MAX_FUTURE_SKEW_MS {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_FUTURE_TIMESTAMP",
            message: format!(
                "OSI envelope timestamp is {}s in the future (max {}s)",
                (sent_at_ms - now_ms) / 1000,
                OSI_LIVE_V2_MAX_FUTURE_SKEW_MS / 1000
            ),
        });
    }

    if obj.get("hmacAlg").and_then(|v| v.as_str()) != Some("HMAC-SHA256") {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "Unsupported hmacAlg; expected \"HMAC-SHA256\"".to_string(),
        });
    }

    let provided_hex = obj
        .get("hmacSha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "hmacSha256 must be a 64-character lowercase hex string".to_string(),
        })?;
    let Some(provided_mac) = decode_lower_hex_32(provided_hex) else {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "hmacSha256 must be a valid 64-character lowercase hex digest".to_string(),
        });
    };

    let unsigned = build_osi_unsigned_object(obj)?;
    let canonical = canonical_json_value(&unsigned).map_err(|msg| OsiLiveV2VerificationError {
        code: "OSI_INVALID_ENVELOPE",
        message: msg,
    })?;
    let signing_input = format!("{}\n{}", OSI_LIVE_V2_PROTOCOL, canonical);
    let expected_mac = hmac_sha256(secret, signing_input.as_bytes());

    if !crate::integrations::constant_time_eq(&expected_mac, &provided_mac) {
        return Err(OsiLiveV2VerificationError {
            code: "OSI_INVALID_SIGNATURE",
            message: "HMAC-SHA256 verification failed: frame was tampered or signed with wrong secret"
                .to_string(),
        });
    }

    // Record nonce strictly AFTER cryptographic authentication succeeds.
    {
        let mut cache = replay_cache.lock().map_err(|_| OsiLiveV2VerificationError {
            code: "OSI_INVALID_ENVELOPE",
            message: "Replay cache lock poisoned".to_string(),
        })?;
        cache
            .check_and_record(source_app, nonce, now_ms)
            .map_err(|msg| OsiLiveV2VerificationError {
                code: "OSI_REPLAY_DETECTED",
                message: msg,
            })?;
    }

    Ok(VerifiedOsiLiveV2Meta {
        envelope_id: envelope_id.to_string(),
        source_app: source_app.to_string(),
        target_app: target_app.to_string(),
        message_type: message_type.to_string(),
    })
}

pub struct BridgeState {
    pub port: u16,
    bound_port: Arc<AtomicU16>,
    auth_token: String,
    osi_hmac_secret: String,
    osi_replay_cache: Arc<Mutex<OsiReplayCache>>,
    listening: Arc<AtomicBool>,
    connected_clients: Arc<AtomicUsize>,
    events_relayed: Arc<AtomicU64>,
    latest_ui_snapshot: Arc<RwLock<Option<String>>>,
    tx: broadcast::Sender<BroadcastEnvelope>,
}

impl BridgeState {
    pub fn new(port: u16) -> Self {
        let auth_token = generate_ws_bridge_token();
        let env_secret = std::env::var("OSI_LIVE_V2_HMAC_SECRET")
            .ok()
            .or_else(|| std::env::var("PSTASH_OSI_HMAC_SECRET").ok())
            .filter(|s| s.len() >= OSI_LIVE_V2_MIN_SECRET_BYTES);
        let osi_hmac_secret = env_secret.unwrap_or_else(|| auth_token.clone());
        Self::new_with_secrets(port, auth_token, osi_hmac_secret)
    }

    pub fn new_with_secrets(port: u16, auth_token: String, osi_hmac_secret: String) -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            port,
            bound_port: Arc::new(AtomicU16::new(port)),
            auth_token,
            osi_hmac_secret,
            osi_replay_cache: Arc::new(Mutex::new(OsiReplayCache::new(
                OSI_LIVE_V2_MAX_AGE_MS,
                OSI_LIVE_V2_REPLAY_CACHE_MAX,
            ))),
            listening: Arc::new(AtomicBool::new(false)),
            connected_clients: Arc::new(AtomicUsize::new(0)),
            events_relayed: Arc::new(AtomicU64::new(0)),
            latest_ui_snapshot: Arc::new(RwLock::new(None)),
            tx,
        }
    }

    pub fn osi_hmac_secret(&self) -> &str {
        &self.osi_hmac_secret
    }

    /// Processes an inbound `osi-live-v2` JSON frame: verifies HMAC-SHA256 + replay nonce,
    /// returns the `osi.ack.v2` response (targeted to sender), and indicates whether the frame
    /// is authenticated for relay + Tauri emit.
    pub fn process_osi_live_v2_frame(
        &self,
        parsed: &serde_json::Value,
        now_ms: i64,
    ) -> (OsiLiveV2Ack, bool) {
        match verify_osi_live_v2_envelope(
            parsed,
            self.osi_hmac_secret.as_bytes(),
            &self.osi_replay_cache,
            now_ms,
        ) {
            Ok(meta) => {
                let ack = OsiLiveV2Ack {
                    protocol: OSI_LIVE_V2_PROTOCOL.to_string(),
                    kind: "osi.ack.v2".to_string(),
                    ok: true,
                    envelope_id: Some(meta.envelope_id),
                    message_type: Some(meta.message_type),
                    source_app: Some(meta.source_app),
                    target_app: Some(meta.target_app),
                    code: None,
                    error: None,
                    received_at_ms: now_ms,
                };
                (ack, true)
            }
            Err(err) => {
                let envelope_id = parsed
                    .get("envelopeId")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let message_type = parsed
                    .get("messageType")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let ack = OsiLiveV2Ack {
                    protocol: OSI_LIVE_V2_PROTOCOL.to_string(),
                    kind: "osi.ack.v2".to_string(),
                    ok: false,
                    envelope_id,
                    message_type,
                    source_app: None,
                    target_app: None,
                    code: Some(err.code.to_string()),
                    error: Some(err.message),
                    received_at_ms: now_ms,
                };
                (ack, false)
            }
        }
    }

    pub fn cache_ui_snapshot(&self, payload: String) {
        if let Ok(mut guard) = self.latest_ui_snapshot.write() {
            *guard = Some(payload);
        }
    }

    pub fn get_cached_ui_snapshot(&self) -> Option<String> {
        self.latest_ui_snapshot
            .read()
            .ok()
            .and_then(|g| g.clone())
    }

    pub fn set_bound_port(&self, port: u16) {
        self.bound_port.store(port, Ordering::Relaxed);
    }

    pub fn status(&self) -> BridgeStatus {
        let actual_port = self.bound_port.load(Ordering::Relaxed);
        BridgeStatus {
            port: actual_port,
            url: format!("ws://127.0.0.1:{}", actual_port),
            token: self.auth_token.clone(),
            listening: self.listening.load(Ordering::Relaxed),
            connected_clients: self.connected_clients.load(Ordering::Relaxed),
            events_relayed: self.events_relayed.load(Ordering::Relaxed),
        }
    }

    pub fn broadcast_internal(&self, payload: String) -> usize {
        self.events_relayed.fetch_add(1, Ordering::Relaxed);
        self.tx
            .send(BroadcastEnvelope {
                sender_id: 0,
                target_client_id: None,
                payload,
            })
            .unwrap_or(0)
    }
}

async fn bind_ws_listener_with_fallback(requested_port: u16) -> Result<TcpListener, std::io::Error> {
    if requested_port == 0 {
        return TcpListener::bind("127.0.0.1:0").await;
    }
    let mut last_err = None;
    for offset in 0..=10u16 {
        if let Some(p) = requested_port.checked_add(offset) {
            let addr = format!("127.0.0.1:{}", p);
            match TcpListener::bind(&addr).await {
                Ok(l) => return Ok(l),
                Err(e) => last_err = Some(e),
            }
        }
    }
    match TcpListener::bind("127.0.0.1:0").await {
        Ok(l) => Ok(l),
        Err(e) => Err(last_err.unwrap_or(e)),
    }
}

/// Starts the local loopback WebSocket hub (`ws://127.0.0.1:47821` with fallback on collision)
/// that relays `SyncEvent` payloads between `pstash` CLI, MCP servers, and the Desktop WebView,
/// while also emitting Tauri `"pstash://sync"` events.
pub fn start_ws_bridge(app: AppHandle, state: Arc<BridgeState>) {
    let port = state.port;
    tauri::async_runtime::spawn(async move {
        let listener = match bind_ws_listener_with_fallback(port).await {
            Ok(l) => {
                let bound_port = l.local_addr().map(|addr| addr.port()).unwrap_or(port);
                state.set_bound_port(bound_port);
                state.listening.store(true, Ordering::Relaxed);
                if let Some(bridge_file) = default_ws_bridge_file_path() {
                    if let Err(err) = write_ws_bridge_file(
                        &bridge_file,
                        bound_port,
                        &state.auth_token,
                        std::process::id(),
                    ) {
                        eprintln!(
                            "[pstash-ws-bridge] Could not write bridge runtime file {}: {}",
                            bridge_file.display(),
                            err
                        );
                    }
                }
                l
            }
            Err(err) => {
                eprintln!(
                    "[pstash-ws-bridge] Could not bind loopback WS listener starting at port {}: {}",
                    port, err
                );
                return;
            }
        };

        let next_client_id = Arc::new(AtomicU64::new(1));

        loop {
            let (stream, _peer) = match listener.accept().await {
                Ok(pair) => pair,
                Err(_) => continue,
            };

            let client_id = next_client_id.fetch_add(1, Ordering::Relaxed);
            let app_clone = app.clone();
            let state_clone = Arc::clone(&state);

            tauri::async_runtime::spawn(async move {
                handle_client_connection(stream, client_id, app_clone, state_clone).await;
            });
        }
    });
}

async fn accept_checked_ws_with_auth_mode(
    stream: TcpStream,
    expected_token: &str,
    allow_unauthenticated: bool,
) -> Result<tokio_tungstenite::WebSocketStream<TcpStream>, tokio_tungstenite::tungstenite::Error> {
    let mut cfg = WebSocketConfig::default();
    cfg.max_message_size = Some(MAX_WS_MESSAGE_BYTES);
    cfg.max_frame_size = Some(MAX_WS_FRAME_BYTES);
    let expected = expected_token.to_string();

    tokio_tungstenite::accept_hdr_async_with_config(
        stream,
        move |req: &Request, resp: Response| {
            let origin_hdr = req.headers().get("origin");
            if let Some(origin_val) = origin_hdr {
                let allowed = origin_val
                    .to_str()
                    .map(is_allowed_ws_origin)
                    .unwrap_or(false);
                if !allowed {
                    let mut err_resp = ErrorResponse::new(Some(
                        "Forbidden: untrusted WebSocket Origin rejected".to_string(),
                    ));
                    *err_resp.status_mut() = StatusCode::FORBIDDEN;
                    return Err(err_resp);
                }
            }

            if origin_hdr.is_some() || !allow_unauthenticated {
                let presented = extract_ws_request_token(req);
                let authorized = !expected.is_empty()
                    && presented
                        .as_deref()
                        .map(|tok| {
                            crate::integrations::constant_time_eq(tok.as_bytes(), expected.as_bytes())
                        })
                        .unwrap_or(false);
                if !authorized {
                    let mut err_resp = ErrorResponse::new(Some(
                        "Unauthorized: valid per-session WS bridge token required".to_string(),
                    ));
                    *err_resp.status_mut() = StatusCode::UNAUTHORIZED;
                    return Err(err_resp);
                }
            }
            Ok(resp)
        },
        Some(cfg),
    )
    .await
}

async fn accept_checked_ws(
    stream: TcpStream,
    expected_token: &str,
) -> Result<tokio_tungstenite::WebSocketStream<TcpStream>, tokio_tungstenite::tungstenite::Error> {
    let allow_unauthenticated = std::env::var("PSTASH_WS_ALLOW_UNAUTHENTICATED")
        .ok()
        .as_deref()
        == Some("1");
    accept_checked_ws_with_auth_mode(stream, expected_token, allow_unauthenticated).await
}

enum DispatchedFrameEvent {
    OsiLiveV2(serde_json::Value),
    LegacySync {
        parsed: serde_json::Value,
        should_focus_window: bool,
    },
}

fn dispatch_incoming_text_frame(
    text: &str,
    client_id: u64,
    state: &BridgeState,
    now_ms: i64,
) -> Option<DispatchedFrameEvent> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    let parsed = serde_json::from_str::<serde_json::Value>(trimmed).ok()?;

    // Handle authenticated `osi-live-v2` frames (HMAC-SHA256 + replay guard + targeted ACK/NACK)
    if parsed.get("protocol").and_then(|v| v.as_str()) == Some(OSI_LIVE_V2_PROTOCOL) {
        // Ignore loopback ACK echoes so peers never trigger ACK ping-pong loops
        if parsed.get("kind").and_then(|v| v.as_str()) == Some("osi.ack.v2") {
            return None;
        }

        let (ack, verified) = state.process_osi_live_v2_frame(&parsed, now_ms);
        if let Ok(ack_json) = serde_json::to_string(&ack) {
            let _ = state.tx.send(BroadcastEnvelope {
                sender_id: 0,
                target_client_id: Some(client_id),
                payload: ack_json,
            });
        }

        if verified {
            state.events_relayed.fetch_add(1, Ordering::Relaxed);
            let _ = state.tx.send(BroadcastEnvelope {
                sender_id: client_id,
                target_client_id: None,
                payload: text.to_string(),
            });
            return Some(DispatchedFrameEvent::OsiLiveV2(parsed));
        }
        return None;
    }

    state.events_relayed.fetch_add(1, Ordering::Relaxed);
    let ev_type = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");

    // Cache latest live workbench UI snapshot so MCP clients get instant context
    if ev_type == "ui.state.snapshot" {
        state.cache_ui_snapshot(text.to_string());
    }

    // If an MCP/CLI client requests live UI state, route cached snapshot ONLY to requesting client
    if ev_type == "ui.state.request" {
        if let Some(cached) = state.get_cached_ui_snapshot() {
            let _ = state.tx.send(BroadcastEnvelope {
                sender_id: 0,
                target_client_id: Some(client_id),
                payload: cached,
            });
        }
    }

    // Relay to all other connected WebSocket clients (including apps/web App.tsx)
    let _ = state.tx.send(BroadcastEnvelope {
        sender_id: client_id,
        target_client_id: None,
        payload: text.to_string(),
    });

    let should_focus_window = ev_type == "construct.opened"
        && parsed
            .get("payload")
            .and_then(|p| p.get("focusWindow"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true);

    Some(DispatchedFrameEvent::LegacySync {
        parsed,
        should_focus_window,
    })
}

async fn handle_client_connection(
    stream: TcpStream,
    client_id: u64,
    app: AppHandle,
    state: Arc<BridgeState>,
) {
    let ws_stream = match accept_checked_ws(stream, &state.auth_token).await {
        Ok(ws) => ws,
        Err(_) => return,
    };

    state.connected_clients.fetch_add(1, Ordering::Relaxed);
    let _client_guard = ConnectedClientGuard {
        counter: Arc::clone(&state.connected_clients),
    };
    let (mut ws_sender, mut ws_receiver) = ws_stream.split();
    let mut rx = state.tx.subscribe();

    // Forward broadcast messages from other clients (or targeted replies) to this WebSocket connection
    let send_task = tauri::async_runtime::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(env) => {
                    if let Some(target_id) = env.target_client_id {
                        if target_id != client_id {
                            continue;
                        }
                    } else if env.sender_id == client_id {
                        continue;
                    }
                    if ws_sender.send(Message::Text(env.payload.into())).await.is_err() {
                        break;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });

    // Read incoming frames (`osi-live-v2` or legacy `SyncEvent`), relay to peers + emit Tauri event
    while let Some(frame) = ws_receiver.next().await {
        match frame {
            Ok(Message::Text(raw_text)) => {
                let text = raw_text.to_string();
                match dispatch_incoming_text_frame(&text, client_id, &state, current_epoch_ms()) {
                    Some(DispatchedFrameEvent::OsiLiveV2(parsed)) => {
                        let _ = app.emit("pstash://osi-live-v2", &parsed);
                    }
                    Some(DispatchedFrameEvent::LegacySync {
                        parsed,
                        should_focus_window,
                    }) => {
                        let _ = app.emit("pstash://sync", &parsed);
                        if should_focus_window {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.unminimize();
                                let _ = window.set_focus();
                            }
                        }
                    }
                    None => {}
                }
            }
            Ok(Message::Close(_)) => break,
            Ok(Message::Ping(_)) | Ok(Message::Pong(_)) | Ok(Message::Binary(_)) => {}
            Ok(_) => {}
            Err(_) => break,
        }
    }

    send_task.abort();
}

/// Returns live status (actual bound port, URL, and counters) of the local WebSocket sync hub.
#[tauri::command]
pub fn get_bridge_status(state: State<'_, Arc<BridgeState>>) -> BridgeStatus {
    state.status()
}

/// Backward-compatible alias for `get_bridge_status`.
#[tauri::command]
pub fn ws_bridge_status(state: State<'_, Arc<BridgeState>>) -> BridgeStatus {
    state.status()
}

/// Broadcasts a `SyncEvent` JSON payload from the WebView to all connected WebSocket clients.
#[tauri::command]
pub fn ws_bridge_broadcast(
    app: AppHandle,
    state: State<'_, Arc<BridgeState>>,
    event: serde_json::Value,
) -> Result<usize, String> {
    let serialized =
        serde_json::to_string(&event).map_err(|e| format!("Invalid SyncEvent JSON: {}", e))?;
    if event.get("type").and_then(|v| v.as_str()) == Some("ui.state.snapshot") {
        state.cache_ui_snapshot(serialized.clone());
    }
    let delivered = state.broadcast_internal(serialized);
    let _ = app.emit("pstash://sync", &event);
    Ok(delivered)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn validates_localhost_and_tauri_origins_only() {
        assert!(is_allowed_ws_origin("tauri://localhost"));
        assert!(is_allowed_ws_origin("https://tauri.localhost"));
        #[cfg(debug_assertions)]
        {
            assert!(is_allowed_ws_origin("http://localhost:5173"));
            assert!(is_allowed_ws_origin("http://127.0.0.1:5173"));
            assert!(is_allowed_ws_origin("http://[::1]:5173"));
        }

        // Arbitrary non-Vite localhost ports must be rejected to prevent cross-app localhost spoofing
        assert!(!is_allowed_ws_origin("http://127.0.0.1:47821"));
        assert!(!is_allowed_ws_origin("http://localhost:3000"));
        assert!(!is_allowed_ws_origin("https://evil.example"));
        assert!(!is_allowed_ws_origin("http://localhost.evil.example"));
        assert!(!is_allowed_ws_origin("http://127.0.0.1.evil.example:5173"));
        assert!(!is_allowed_ws_origin("http://localhost@evil.example"));
        assert!(!is_allowed_ws_origin("null"));
    }

    #[tokio::test]
    async fn rejects_non_localhost_origin_on_ws_upgrade() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local_addr");

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            accept_checked_ws(stream, "test-token").await.is_ok()
        });

        let mut client = TcpStream::connect(addr).await.expect("connect");
        let req = format!(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: https://evil.attacker.example\r\n\r\n",
            addr.port()
        );
        client.write_all(req.as_bytes()).await.expect("write");

        let mut resp_buf = [0u8; 512];
        let n = client.read(&mut resp_buf).await.expect("read");
        let resp = String::from_utf8_lossy(&resp_buf[..n]);
        assert!(resp.contains("403"), "Expected 403 Forbidden, got: {}", resp);

        let accepted = server.await.expect("server join");
        assert!(!accepted, "Non-localhost WS upgrade must be rejected");
    }

    #[tokio::test]
    async fn requires_bridge_token_for_browser_origin_ws_upgrades() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local_addr");

        let server_reject = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let ok = accept_checked_ws(stream, "secret-ws-tok").await.is_ok();
            (listener, ok)
        });

        let mut unauth = TcpStream::connect(addr).await.expect("connect");
        let req_unauth = format!(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: tauri://localhost\r\n\r\n",
            addr.port()
        );
        unauth.write_all(req_unauth.as_bytes()).await.expect("write");
        let mut resp_buf = [0u8; 512];
        let n = unauth.read(&mut resp_buf).await.expect("read");
        let resp = String::from_utf8_lossy(&resp_buf[..n]);
        assert!(resp.contains("401"), "Expected 401 Unauthorized, got: {}", resp);
        let (listener, accepted_unauth) = server_reject.await.expect("join");
        assert!(!accepted_unauth);

        let server_allow = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            accept_checked_ws(stream, "secret-ws-tok").await.is_ok()
        });
        let mut auth = TcpStream::connect(addr).await.expect("connect");
        let req_auth = format!(
            "GET /?token=secret-ws-tok HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: tauri://localhost\r\n\r\n",
            addr.port()
        );
        auth.write_all(req_auth.as_bytes()).await.expect("write");
        let mut resp_buf2 = [0u8; 512];
        let n2 = auth.read(&mut resp_buf2).await.expect("read");
        let resp2 = String::from_utf8_lossy(&resp_buf2[..n2]);
        assert!(resp2.contains("101"), "Expected 101 Switching Protocols, got: {}", resp2);
        let accepted_auth = server_allow.await.expect("join");
        assert!(accepted_auth);
    }

    #[test]
    fn bridge_state_reports_actual_bound_port() {
        let state = BridgeState::new(0);
        state.set_bound_port(49123);
        let status = state.status();
        assert_eq!(status.port, 49123);
        assert_eq!(status.url, "ws://127.0.0.1:49123");
    }

    #[tokio::test]
    async fn ws_bridge_falls_back_when_port_is_occupied_and_raii_guard_decrements() {
        let occupied = TcpListener::bind("127.0.0.1:0").await.expect("bind occupied");
        let port = occupied.local_addr().unwrap().port();
        let fallback = bind_ws_listener_with_fallback(port)
            .await
            .expect("fallback bind should succeed");
        let fallback_port = fallback.local_addr().unwrap().port();
        assert_ne!(fallback_port, port);
        drop(fallback);
        drop(occupied);

        let counter = Arc::new(AtomicUsize::new(1));
        {
            let _g = ConnectedClientGuard {
                counter: Arc::clone(&counter),
            };
            assert_eq!(counter.load(Ordering::Relaxed), 1);
        }
        assert_eq!(counter.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn requires_token_for_originless_clients_and_accepts_bearer_header() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("local_addr");

        // 1. Origin: None WITHOUT token must be rejected 401 by default
        let server_unauth = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let ok = accept_checked_ws_with_auth_mode(stream, "bridge-secret-123", false)
                .await
                .is_ok();
            (listener, ok)
        });
        let mut client_unauth = TcpStream::connect(addr).await.expect("connect");
        let req_unauth = format!(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
            addr.port()
        );
        client_unauth.write_all(req_unauth.as_bytes()).await.expect("write");
        let mut buf1 = [0u8; 512];
        let n1 = client_unauth.read(&mut buf1).await.expect("read");
        let resp1 = String::from_utf8_lossy(&buf1[..n1]);
        assert!(
            resp1.contains("401"),
            "Originless unauthenticated WS upgrade must return 401, got: {}",
            resp1
        );
        let (listener, accepted_unauth) = server_unauth.await.expect("join");
        assert!(!accepted_unauth);

        // 2. Origin: None WITH wrong Bearer token must be rejected 401
        let server_wrong = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let ok = accept_checked_ws_with_auth_mode(stream, "bridge-secret-123", false)
                .await
                .is_ok();
            (listener, ok)
        });
        let mut client_wrong = TcpStream::connect(addr).await.expect("connect");
        let req_wrong = format!(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer wrong-token\r\n\r\n",
            addr.port()
        );
        client_wrong.write_all(req_wrong.as_bytes()).await.expect("write");
        let mut buf2 = [0u8; 512];
        let n2 = client_wrong.read(&mut buf2).await.expect("read");
        let resp2 = String::from_utf8_lossy(&buf2[..n2]);
        assert!(resp2.contains("401"), "Expected 401, got: {}", resp2);
        let (listener, accepted_wrong) = server_wrong.await.expect("join");
        assert!(!accepted_wrong);

        // 3. Origin: None WITH valid Authorization: Bearer <token> succeeds 101
        let server_ok = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            let ok = accept_checked_ws_with_auth_mode(stream, "bridge-secret-123", false)
                .await
                .is_ok();
            (listener, ok)
        });
        let mut client_ok = TcpStream::connect(addr).await.expect("connect");
        let req_ok = format!(
            "GET / HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer bridge-secret-123\r\n\r\n",
            addr.port()
        );
        client_ok.write_all(req_ok.as_bytes()).await.expect("write");
        let mut buf3 = [0u8; 512];
        let n3 = client_ok.read(&mut buf3).await.expect("read");
        let resp3 = String::from_utf8_lossy(&buf3[..n3]);
        assert!(
            resp3.contains("101"),
            "Expected 101 Switching Protocols with Bearer header, got: {}",
            resp3
        );
        let (listener, accepted_ok) = server_ok.await.expect("join");
        assert!(accepted_ok);

        // 4. Explicit opt-out allow_unauthenticated=true permits Origin: None without token
        let server_opt_out = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            accept_checked_ws_with_auth_mode(stream, "bridge-secret-123", true)
                .await
                .is_ok()
        });
        let mut client_opt_out = TcpStream::connect(addr).await.expect("connect");
        client_opt_out
            .write_all(req_unauth.as_bytes())
            .await
            .expect("write");
        let mut buf4 = [0u8; 512];
        let n4 = client_opt_out.read(&mut buf4).await.expect("read");
        let resp4 = String::from_utf8_lossy(&buf4[..n4]);
        assert!(resp4.contains("101"), "Expected 101 on explicit allow_unauthenticated, got: {}", resp4);
        assert!(server_opt_out.await.expect("join"));
    }

    #[test]
    fn bridge_runtime_file_writes_0600_and_cleans_up_only_matching_pid() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "pstash_ws_bridge_test_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);
        let bridge_file = tmp_dir.join(".pstash").join("ws-bridge.json");

        write_ws_bridge_file(&bridge_file, 47825, "tok_abc123", 4242)
            .expect("write ws-bridge.json");
        assert!(bridge_file.is_file());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&bridge_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "ws-bridge.json must have 0600 permissions");
        }

        let parsed: WsBridgeRuntimeInfo =
            serde_json::from_str(&fs::read_to_string(&bridge_file).unwrap()).unwrap();
        assert_eq!(
            parsed,
            WsBridgeRuntimeInfo {
                port: 47825,
                token: "tok_abc123".to_string(),
                pid: 4242,
            }
        );

        // Mismatched PID must NOT delete another instance's runtime file
        cleanup_ws_bridge_file(&bridge_file, 9999).expect("cleanup mismatch");
        assert!(bridge_file.is_file());

        // Matching PID removes the runtime file cleanly
        cleanup_ws_bridge_file(&bridge_file, 4242).expect("cleanup match");
        assert!(!bridge_file.exists());

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn csprng_failure_or_all_zero_token_fails_closed_and_parent_dir_is_0700_non_symlink() {
        assert!(try_generate_ws_bridge_token(|_| Err("entropy unavailable".to_string())).is_err());
        assert!(
            try_generate_ws_bridge_token(|buf| {
                buf.fill(0);
                Ok(())
            })
            .is_err(),
            "all-zero CSPRNG output must be rejected"
        );
        let ok_tok = try_generate_ws_bridge_token(|buf| {
            for (i, b) in buf.iter_mut().enumerate() {
                *b = (i as u8) + 1;
            }
            Ok(())
        })
        .expect("valid CSPRNG bytes");
        assert_eq!(ok_tok.len(), 32);

        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp_dir = std::env::temp_dir().join(format!(
            "pstash_ws_bridge_sec_{}_{}",
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&tmp_dir);
        fs::create_dir_all(&tmp_dir).unwrap();

        let pstash_dir = tmp_dir.join(".pstash");
        let bridge_file = pstash_dir.join("ws-bridge.json");
        write_ws_bridge_file(&bridge_file, 47821, &ok_tok, 1234).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&pstash_dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700, ".pstash directory must be created with 0700 permissions");

            let victim_dir = tmp_dir.join("victim");
            fs::create_dir_all(&victim_dir).unwrap();
            let linked_dir = tmp_dir.join("linked_pstash");
            std::os::unix::fs::symlink(&victim_dir, &linked_dir).unwrap();
            let sym_err = write_ws_bridge_file(&linked_dir.join("ws-bridge.json"), 47821, &ok_tok, 1)
                .expect_err("must reject symlinked parent directory");
            assert!(sym_err.contains("symlink"));
        }

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn osi_live_v2_hmac_sha256_canonical_json_and_replay_guard() {
        let secret = b"pixelogy-pstash-shared-secret-2027";
        let now_ms = parse_iso8601_utc_ms("2027-01-01T12:00:00.000Z").expect("iso parse");
        assert_eq!(now_ms, 1_798_804_800_000);

        let unsigned = serde_json::json!({
            "protocol": "osi-live-v2",
            "envelopeId": "osi_test_gel_001",
            "sourceApp": "pixelogy",
            "targetApp": "pstash",
            "messageType": "pixelogy.gel_verification.v2",
            "sentAtIso": "2027-01-01T12:00:00.000Z",
            "nonce": "nonce_abc123456789012345",
            "payload": {
                "kind": "pixelogy.gel_verification.v2",
                "assayId": "assay_puc19_01",
                "overallVerdict": "PASS",
                "calibrationR2": 0.9987
            }
        });

        let signed = sign_osi_live_v2_envelope(&unsigned, secret).expect("sign");
        let state = BridgeState::new_with_secrets(
            0,
            "bridge-tok-0123456789abcdef".to_string(),
            String::from_utf8(secret.to_vec()).unwrap(),
        );

        // 1. Valid envelope verifies & returns ok=true ACK
        let (ack1, ok1) = state.process_osi_live_v2_frame(&signed, now_ms + 500);
        assert!(ok1, "Expected valid osi-live-v2 frame to verify: {:?}", ack1);
        assert!(ack1.ok);
        assert_eq!(ack1.kind, "osi.ack.v2");
        assert_eq!(ack1.envelope_id.as_deref(), Some("osi_test_gel_001"));
        assert_eq!(ack1.message_type.as_deref(), Some("pixelogy.gel_verification.v2"));
        assert_eq!(ack1.source_app.as_deref(), Some("pixelogy"));
        assert_eq!(ack1.target_app.as_deref(), Some("pstash"));

        // 2. Replaying the exact same nonce is rejected with OSI_REPLAY_DETECTED
        let (ack_replay, ok_replay) = state.process_osi_live_v2_frame(&signed, now_ms + 1_000);
        assert!(!ok_replay);
        assert!(!ack_replay.ok);
        assert_eq!(ack_replay.code.as_deref(), Some("OSI_REPLAY_DETECTED"));

        // 3. Tampered payload fails HMAC verification (and does not poison replay cache)
        let mut tampered = signed.clone();
        tampered["nonce"] = serde_json::json!("nonce_fresh_tamper_987654321");
        tampered["payload"]["overallVerdict"] = serde_json::json!("FAIL");
        let (ack_tamper, ok_tamper) = state.process_osi_live_v2_frame(&tampered, now_ms + 1_500);
        assert!(!ok_tamper);
        assert!(!ack_tamper.ok);
        assert_eq!(ack_tamper.code.as_deref(), Some("OSI_INVALID_SIGNATURE"));

        // 4. Expired envelope (> 5 min old) is rejected with OSI_EXPIRED_ENVELOPE
        let mut fresh_expired = unsigned.clone();
        fresh_expired["nonce"] = serde_json::json!("nonce_expired_1234567890");
        let signed_expired = sign_osi_live_v2_envelope(&fresh_expired, secret).expect("sign");
        let (ack_exp, ok_exp) =
            state.process_osi_live_v2_frame(&signed_expired, now_ms + OSI_LIVE_V2_MAX_AGE_MS + 1);
        assert!(!ok_exp);
        assert_eq!(ack_exp.code.as_deref(), Some("OSI_EXPIRED_ENVELOPE"));

        // 5. Future-dated envelope (> 30s skew) is rejected with OSI_FUTURE_TIMESTAMP
        let mut fresh_future = unsigned.clone();
        fresh_future["nonce"] = serde_json::json!("nonce_future_12345678901");
        let signed_future = sign_osi_live_v2_envelope(&fresh_future, secret).expect("sign");
        let (ack_fut, ok_fut) = state.process_osi_live_v2_frame(
            &signed_future,
            now_ms - OSI_LIVE_V2_MAX_FUTURE_SKEW_MS - 1,
        );
        assert!(!ok_fut);
        assert_eq!(ack_fut.code.as_deref(), Some("OSI_FUTURE_TIMESTAMP"));

        // 6. Reflection attack (sourceApp == targetApp) is rejected
        let mut reflect = unsigned.clone();
        reflect["sourceApp"] = serde_json::json!("pstash");
        reflect["targetApp"] = serde_json::json!("pstash");
        reflect["nonce"] = serde_json::json!("nonce_reflect_1234567890");
        let signed_reflect = sign_osi_live_v2_envelope(&reflect, secret).expect("sign");
        let (ack_ref, ok_ref) = state.process_osi_live_v2_frame(&signed_reflect, now_ms);
        assert!(!ok_ref);
        assert_eq!(ack_ref.code.as_deref(), Some("OSI_INVALID_ENVELOPE"));
    }

    #[test]
    fn osi_live_v2_canonical_json_matches_rfc8785_and_loopback_guard_is_strict() {
        // Key ordering + integer/whole-float normalization
        let val = serde_json::json!({
            "z": 1.0,
            "a": -0.0,
            "m": [true, null, "ok", 3.5]
        });
        assert_eq!(
            canonical_json_value(&val).unwrap(),
            r#"{"a":0,"m":[true,null,"ok",3.5],"z":1}"#
        );

        // RFC 4231 Test Case 2 for HMAC-SHA256 ("Jefe" / "what do ya want for nothing?")
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            bytes_to_lower_hex(&mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );

        // Strict loopback checks
        assert!(is_loopback_osi_url("ws://127.0.0.1:47851"));
        assert!(is_loopback_osi_url("ws://localhost:47821/osi"));
        assert!(is_loopback_osi_url("ws://[::1]:47851"));
        assert!(!is_loopback_osi_url("ws://192.168.1.5:47851"));
        assert!(!is_loopback_osi_url("ws://evil.example:47851"));
        assert!(!is_loopback_osi_url("ws://0177.0.0.1:47851"));
        assert!(!is_loopback_osi_url("ws://127.0.0.1:0"));
        assert!(!is_loopback_osi_url("ws://user:pass@127.0.0.1:47851"));
        assert!(!is_loopback_osi_url("ftp://127.0.0.1:47851"));
    }

    #[tokio::test]
    async fn dispatch_routes_verified_osi_live_v2_ack_and_relays_while_blocking_tampered_and_preserving_legacy_sync() {
        let secret = "pixelogy-pstash-shared-secret-2027";
        let now_ms = parse_iso8601_utc_ms("2027-01-01T12:00:00.000Z").expect("iso");
        let state = BridgeState::new_with_secrets(
            0,
            "bridge-tok-0123456789abcdef".to_string(),
            secret.to_string(),
        );
        let mut rx = state.tx.subscribe();

        let unsigned = serde_json::json!({
            "protocol": "osi-live-v2",
            "envelopeId": "osi_dispatch_001",
            "sourceApp": "pixelogy",
            "targetApp": "pstash",
            "messageType": "pixelogy.gel_verification.v2",
            "sentAtIso": "2027-01-01T12:00:00.000Z",
            "nonce": "nonce_dispatch_0123456789ab",
            "payload": {
                "kind": "pixelogy.gel_verification.v2",
                "assayId": "assay_live_01",
                "overallVerdict": "PASS"
            }
        });
        let signed = sign_osi_live_v2_envelope(&unsigned, secret.as_bytes()).expect("sign");
        let signed_text = serde_json::to_string(&signed).unwrap();

        // 1. Valid osi-live-v2 frame sends targeted ok=true ACK to sender (client 7) AND relays to peers
        let ev = dispatch_incoming_text_frame(&signed_text, 7, &state, now_ms + 200);
        assert!(matches!(ev, Some(DispatchedFrameEvent::OsiLiveV2(_))));

        let msg1 = rx.recv().await.expect("ack broadcast");
        assert_eq!(msg1.target_client_id, Some(7));
        let ack: OsiLiveV2Ack = serde_json::from_str(&msg1.payload).expect("ack json");
        assert!(ack.ok);
        assert_eq!(ack.envelope_id.as_deref(), Some("osi_dispatch_001"));

        let msg2 = rx.recv().await.expect("peer relay broadcast");
        assert_eq!(msg2.sender_id, 7);
        assert_eq!(msg2.target_client_id, None);
        assert_eq!(msg2.payload, signed_text);

        // 2. Replayed frame sends targeted ok=false NACK ONLY to sender and does NOT relay
        let ev_replay = dispatch_incoming_text_frame(&signed_text, 7, &state, now_ms + 400);
        assert!(ev_replay.is_none());
        let msg3 = rx.recv().await.expect("nack broadcast");
        assert_eq!(msg3.target_client_id, Some(7));
        let nack: OsiLiveV2Ack = serde_json::from_str(&msg3.payload).expect("nack json");
        assert!(!nack.ok);
        assert_eq!(nack.code.as_deref(), Some("OSI_REPLAY_DETECTED"));
        assert!(rx.try_recv().is_err(), "Replayed osi-live-v2 frame must not be relayed");

        // 3. Legacy SyncEvent still relays cleanly as LegacySync (100% backwards compatibility)
        let legacy = serde_json::json!({
            "type": "construct.opened",
            "timestamp": "2027-01-01T12:00:01.000Z",
            "source": "cli",
            "payload": { "filePath": "/tmp/pUC19.dna", "focusWindow": true }
        });
        let legacy_text = serde_json::to_string(&legacy).unwrap();
        let ev_legacy = dispatch_incoming_text_frame(&legacy_text, 9, &state, now_ms + 1000);
        assert!(matches!(
            ev_legacy,
            Some(DispatchedFrameEvent::LegacySync {
                should_focus_window: true,
                ..
            })
        ));
        let msg4 = rx.recv().await.expect("legacy relay");
        assert_eq!(msg4.sender_id, 9);
        assert_eq!(msg4.target_client_id, None);
        assert_eq!(msg4.payload, legacy_text);
    }
}
