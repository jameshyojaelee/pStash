use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message;

pub const DEFAULT_WS_BRIDGE_PORT: u16 = 47821;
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

pub struct BridgeState {
    pub port: u16,
    bound_port: Arc<AtomicU16>,
    auth_token: String,
    listening: Arc<AtomicBool>,
    connected_clients: Arc<AtomicUsize>,
    events_relayed: Arc<AtomicU64>,
    latest_ui_snapshot: Arc<RwLock<Option<String>>>,
    tx: broadcast::Sender<BroadcastEnvelope>,
}

impl BridgeState {
    pub fn new(port: u16) -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            port,
            bound_port: Arc::new(AtomicU16::new(port)),
            auth_token: generate_ws_bridge_token(),
            listening: Arc::new(AtomicBool::new(false)),
            connected_clients: Arc::new(AtomicUsize::new(0)),
            events_relayed: Arc::new(AtomicU64::new(0)),
            latest_ui_snapshot: Arc::new(RwLock::new(None)),
            tx,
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

    // Read incoming SyncEvent frames from this client, relay to all peers + emit Tauri event
    while let Some(frame) = ws_receiver.next().await {
        match frame {
            Ok(Message::Text(raw_text)) => {
                let text = raw_text.to_string();
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    continue;
                }

                // Validate JSON before broadcasting & emitting
                if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(trimmed) {
                    state.events_relayed.fetch_add(1, Ordering::Relaxed);
                    let ev_type = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");

                    // Cache latest live workbench UI snapshot so MCP clients get instant context
                    if ev_type == "ui.state.snapshot" {
                        state.cache_ui_snapshot(text.clone());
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
                        payload: text.clone(),
                    });

                    // Also emit native Tauri event for listeners subscribing via @tauri-apps/api/event
                    let _ = app.emit("pstash://sync", &parsed);

                    // If CLI requested `pstash open` with focusWindow, bring main window forward
                    if ev_type == "construct.opened" {
                        let should_focus = parsed
                            .get("payload")
                            .and_then(|p| p.get("focusWindow"))
                            .and_then(|v| v.as_bool())
                            .unwrap_or(true);
                        if should_focus {
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.unminimize();
                                let _ = window.set_focus();
                            }
                        }
                    }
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
}
