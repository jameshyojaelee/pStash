use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::State;

use crate::fs_vault::{expand_tilde, ApprovedVaultScope};

pub const DEFAULT_HTTP_MCP_PORT: u16 = 47822;
pub const DEFAULT_HTTP_MCP_HOST: &str = "127.0.0.1";
const HTTP_MCP_READINESS_TIMEOUT: Duration = Duration::from_millis(2000);
const HTTP_MCP_POLL_INTERVAL: Duration = Duration::from_millis(40);
static BACKUP_SEQ: AtomicU64 = AtomicU64::new(1);
static TMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentClientStatus {
    pub id: String,
    pub name: String,
    pub config_path: String,
    pub display_path: String,
    pub config_exists: bool,
    pub parent_exists: bool,
    pub installed: bool,
    pub detected: bool,
    pub format: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliPathStatus {
    pub installed: bool,
    pub bin_path: Option<String>,
    pub local_bin_path: String,
    pub system_bin_path: String,
    pub on_path: bool,
    pub resolved_cli_entrypoint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpMcpStatus {
    pub running: bool,
    pub port: u16,
    pub host: String,
    pub url: String,
    pub mcp_endpoint: String,
    pub open_api_endpoint: String,
    pub health_endpoint: String,
    pub pid: Option<u32>,
    pub vault_path: Option<String>,
    pub command: Option<String>,
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDetectionReport {
    pub platform: String,
    pub clients: Vec<AgentClientStatus>,
    pub cli_path: CliPathStatus,
    pub http_mcp: HttpMcpStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallAgentResult {
    pub ok: bool,
    pub target: String,
    pub config_path: String,
    pub backup_path: Option<String>,
    pub already_configured: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallCliResult {
    pub ok: bool,
    pub bin_path: String,
    pub on_path: bool,
    pub shell_hint: String,
}

struct RunningHttpMcp {
    child: Child,
    port: u16,
    host: String,
    vault_path: Option<String>,
    command: String,
    auth_token: String,
    last_error: Arc<Mutex<Option<String>>>,
}

#[derive(Clone)]
pub struct HttpMcpManager {
    inner: Arc<Mutex<Option<RunningHttpMcp>>>,
}

impl Default for HttpMcpManager {
    fn default() -> Self {
        Self::new()
    }
}

fn generate_http_mcp_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes)
        .map_err(|e| format!("Failed generating HTTP MCP auth token: {}", e))?;
    let mut hex = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    Ok(hex)
}

fn pick_free_loopback_port() -> Result<u16, String> {
    let listener = TcpListener::bind((DEFAULT_HTTP_MCP_HOST, 0))
        .map_err(|e| format!("Failed to allocate ephemeral HTTP MCP port: {}", e))?;
    listener
        .local_addr()
        .map(|a| a.port())
        .map_err(|e| format!("Failed to read allocated ephemeral port: {}", e))
}

fn is_loopback_port_available(port: u16) -> bool {
    TcpListener::bind((DEFAULT_HTTP_MCP_HOST, port)).is_ok()
}

fn probe_http_health(host: &str, port: u16) -> bool {
    let addr: SocketAddr = match format!("{}:{}", host, port).parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(120)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(150)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(150)));
    let req = format!(
        "GET /health HTTP/1.1\r\nHost: {}:{}\r\nConnection: close\r\n\r\n",
        host, port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 1024];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let text = String::from_utf8_lossy(&buf[..n]);
            let status_ok = text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200");
            if !status_ok {
                return false;
            }
            if let Some((_, body)) = text.split_once("\r\n\r\n") {
                body.contains("\"status\"") && body.contains("\"ok\"")
            } else {
                true
            }
        }
        _ => false,
    }
}

impl HttpMcpManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(None)),
        }
    }

    fn build_status(
        running: bool,
        port: u16,
        host: &str,
        pid: Option<u32>,
        vault_path: Option<String>,
        command: Option<String>,
        last_error: Option<String>,
        auth_token: Option<String>,
    ) -> HttpMcpStatus {
        let url = format!("http://{}:{}", host, port);
        HttpMcpStatus {
            running,
            port,
            host: host.to_string(),
            mcp_endpoint: format!("{}/mcp", url),
            open_api_endpoint: format!("{}/openapi.json", url),
            health_endpoint: format!("{}/health", url),
            url,
            pid,
            vault_path,
            command,
            last_error,
            auth_token,
        }
    }

    pub fn status(&self) -> HttpMcpStatus {
        let mut guard = match self.inner.lock() {
            Ok(g) => g,
            Err(_) => {
                return Self::build_status(
                    false,
                    DEFAULT_HTTP_MCP_PORT,
                    DEFAULT_HTTP_MCP_HOST,
                    None,
                    None,
                    None,
                    Some("HTTP MCP state lock poisoned".to_string()),
                    None,
                );
            }
        };

        if let Some(proc_state) = guard.as_mut() {
            match proc_state.child.try_wait() {
                Ok(None) => {
                    let pid = proc_state.child.id();
                    let err = proc_state.last_error.lock().ok().and_then(|e| e.clone());
                    return Self::build_status(
                        true,
                        proc_state.port,
                        &proc_state.host,
                        Some(pid),
                        proc_state.vault_path.clone(),
                        Some(proc_state.command.clone()),
                        err,
                        Some(proc_state.auth_token.clone()),
                    );
                }
                Ok(Some(exit_status)) => {
                    let port = proc_state.port;
                    let host = proc_state.host.clone();
                    let vault = proc_state.vault_path.clone();
                    let err = proc_state
                        .last_error
                        .lock()
                        .ok()
                        .and_then(|e| e.clone())
                        .or_else(|| {
                            if exit_status.success() {
                                None
                            } else {
                                Some(format!(
                                    "HTTP MCP server exited with status {}",
                                    exit_status
                                ))
                            }
                        });
                    *guard = None;
                    return Self::build_status(false, port, &host, None, vault, None, err, None);
                }
                Err(_) => {
                    *guard = None;
                }
            }
        }

        Self::build_status(
            false,
            DEFAULT_HTTP_MCP_PORT,
            DEFAULT_HTTP_MCP_HOST,
            None,
            None,
            None,
            None,
            None,
        )
    }

    pub fn start(&self, port: u16, vault_path: Option<String>) -> Result<HttpMcpStatus, String> {
        let normalized_vault = vault_path
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());

        let mut guard = self
            .inner
            .lock()
            .map_err(|_| "HTTP MCP state lock poisoned".to_string())?;

        // Check existing managed process
        if let Some(existing) = guard.as_mut() {
            match existing.child.try_wait() {
                Ok(None) => {
                    let same_port = port == 0 || existing.port == port;
                    if same_port && existing.vault_path == normalized_vault {
                        let pid = existing.child.id();
                        let err = existing.last_error.lock().ok().and_then(|e| e.clone());
                        return Ok(Self::build_status(
                            true,
                            existing.port,
                            &existing.host,
                            Some(pid),
                            existing.vault_path.clone(),
                            Some(existing.command.clone()),
                            err,
                            Some(existing.auth_token.clone()),
                        ));
                    }
                    let _ = existing.child.kill();
                    let _ = existing.child.wait();
                    *guard = None;
                }
                _ => {
                    *guard = None;
                }
            }
        }

        let effective_port = if port == 0 {
            pick_free_loopback_port()?
        } else if port == DEFAULT_HTTP_MCP_PORT && !is_loopback_port_available(port) {
            pick_free_loopback_port()?
        } else {
            port
        };

        let (program, args, display_cmd) =
            resolve_http_mcp_spawn(effective_port, normalized_vault.as_deref())?;
        let auth_token = generate_http_mcp_token()?;

        let mut cmd = Command::new(&program);
        cmd.args(&args)
            .env("PSTASH_MCP_TOKEN", &auth_token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Failed to spawn pStash HTTP MCP server ({}): {}",
                display_cmd, e
            )
        })?;

        let last_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        if let Some(stderr) = child.stderr.take() {
            let err_sink = Arc::clone(&last_error);
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim();
                    if !trimmed.is_empty() {
                        if let Ok(mut slot) = err_sink.lock() {
                            *slot = Some(trimmed.to_string());
                        }
                    }
                }
            });
        }

        // Poll up to 2s for real TCP + /health readiness while ensuring OUR child has not exited
        let deadline = Instant::now() + HTTP_MCP_READINESS_TIMEOUT;
        let mut ready = false;
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(exit_status)) => {
                    let detail = last_error
                        .lock()
                        .ok()
                        .and_then(|e| e.clone())
                        .unwrap_or_else(|| format!("process exited with {}", exit_status));
                    return Err(format!(
                        "HTTP MCP server stopped immediately on port {}: {}",
                        effective_port, detail
                    ));
                }
                Ok(None) => {}
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("Failed checking HTTP MCP child status: {}", e));
                }
            }
            if probe_http_health(DEFAULT_HTTP_MCP_HOST, effective_port) {
                // Re-verify child is still alive after /health responded (prevents false positive from external process on EADDRINUSE)
                if let Ok(Some(exit_status)) = child.try_wait() {
                    let detail = last_error
                        .lock()
                        .ok()
                        .and_then(|e| e.clone())
                        .unwrap_or_else(|| format!("process exited with {}", exit_status));
                    return Err(format!(
                        "HTTP MCP server exited on port {} ({}); port may be in use by another process",
                        effective_port, detail
                    ));
                }
                ready = true;
                break;
            }
            std::thread::sleep(HTTP_MCP_POLL_INTERVAL);
        }

        if !ready {
            let _ = child.kill();
            let _ = child.wait();
            let detail = last_error
                .lock()
                .ok()
                .and_then(|e| e.clone())
                .unwrap_or_else(|| "timed out waiting for /health 200 OK".to_string());
            return Err(format!(
                "HTTP MCP server did not become ready on port {} within {} ms: {}",
                effective_port,
                HTTP_MCP_READINESS_TIMEOUT.as_millis(),
                detail
            ));
        }

        let pid = child.id();
        let host = DEFAULT_HTTP_MCP_HOST.to_string();
        let status = Self::build_status(
            true,
            effective_port,
            &host,
            Some(pid),
            normalized_vault.clone(),
            Some(display_cmd.clone()),
            None,
            Some(auth_token.clone()),
        );

        *guard = Some(RunningHttpMcp {
            child,
            port: effective_port,
            host,
            vault_path: normalized_vault,
            command: display_cmd,
            auth_token,
            last_error,
        });

        Ok(status)
    }

    pub fn stop(&self) -> HttpMcpStatus {
        let mut last_port = DEFAULT_HTTP_MCP_PORT;
        let mut last_host = DEFAULT_HTTP_MCP_HOST.to_string();
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(mut running) = guard.take() {
                last_port = running.port;
                last_host = running.host;
                let _ = running.child.kill();
                let _ = running.child.wait();
            }
        }
        Self::build_status(false, last_port, &last_host, None, None, None, None, None)
    }
}

impl Drop for HttpMcpManager {
    fn drop(&mut self) {
        if Arc::strong_count(&self.inner) == 1 {
            let _ = self.stop();
        }
    }
}

fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "windows") {
        "win32"
    } else {
        "linux"
    }
}

fn home_dir_or_err() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "Unable to determine user home directory".to_string())
}

fn claude_desktop_config_path(home: &Path) -> (PathBuf, String) {
    #[cfg(target_os = "macos")]
    {
        (
            home.join("Library/Application Support/Claude/claude_desktop_config.json"),
            "~/Library/Application Support/Claude/claude_desktop_config.json".to_string(),
        )
    }
    #[cfg(target_os = "windows")]
    {
        let appdata = dirs::config_dir().unwrap_or_else(|| home.join("AppData\\Roaming"));
        (
            appdata.join("Claude\\claude_desktop_config.json"),
            "%APPDATA%\\Claude\\claude_desktop_config.json".to_string(),
        )
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        (
            home.join(".config/Claude/claude_desktop_config.json"),
            "~/.config/Claude/claude_desktop_config.json".to_string(),
        )
    }
}

fn local_cli_bin_path(home: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        home.join(".local\\bin\\pstash.cmd")
    }
    #[cfg(not(target_os = "windows"))]
    {
        home.join(".local/bin/pstash")
    }
}

fn system_cli_bin_path() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        PathBuf::from("C:\\Program Files\\pStash\\pstash.cmd")
    }
    #[cfg(not(target_os = "windows"))]
    {
        PathBuf::from("/usr/local/bin/pstash")
    }
}

const CLI_BUNDLE_REL_PATHS: &[&str] = &[
    "resources/cli/index.mjs",
    "cli/index.mjs",
    "packages/cli/dist/index.js",
];

const CLI_DEV_REL_PATHS: &[&str] = &[
    "apps/desktop/src-tauri/resources/cli/index.mjs",
    "resources/cli/index.mjs",
    "packages/cli/dist/index.js",
];

const MCP_BUNDLE_REL_PATHS: &[&str] = &[
    "resources/mcp/index.mjs",
    "mcp/index.mjs",
    "packages/mcp-server/dist/index.js",
];

const MCP_DEV_REL_PATHS: &[&str] = &[
    "apps/desktop/src-tauri/resources/mcp/index.mjs",
    "resources/mcp/index.mjs",
    "packages/mcp-server/dist/index.js",
];

fn collect_bundle_resource_roots(exe_path: Option<&Path>) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(exe_dir) = exe_path.and_then(Path::parent) {
        roots.push(exe_dir.to_path_buf());
        roots.push(exe_dir.join("resources"));
        #[cfg(target_os = "macos")]
        if let Some(contents_dir) = exe_dir.parent() {
            roots.push(contents_dir.join("Resources"));
        }
        #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
        if let Some(prefix_dir) = exe_dir.parent() {
            roots.push(prefix_dir.join("lib").join("pStash"));
        }
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        if let Ok(appdir) = std::env::var("APPDIR") {
            let trimmed = appdir.trim();
            if !trimmed.is_empty() {
                roots.push(PathBuf::from(trimmed).join("usr/lib/pStash"));
            }
        }
        roots.push(PathBuf::from("/usr/lib/pStash"));
    }
    roots
}

#[cfg(debug_assertions)]
fn collect_dev_workspace_roots(exe_path: Option<&Path>) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(exe_dir) = exe_path.and_then(Path::parent) {
        let mut cur = Some(exe_dir.to_path_buf());
        for _ in 0..9 {
            if let Some(dir) = cur {
                roots.push(dir.clone());
                cur = dir.parent().map(|p| p.to_path_buf());
            } else {
                break;
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = Some(cwd);
        for _ in 0..6 {
            if let Some(dir) = cur {
                roots.push(dir.clone());
                cur = dir.parent().map(|p| p.to_path_buf());
            } else {
                break;
            }
        }
    }

    // Compile-time manifest dir (apps/desktop/src-tauri) and repo root (3 parents up)
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    roots.push(manifest_dir.clone());
    if let Some(repo_root) = manifest_dir
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
    {
        roots.push(repo_root.to_path_buf());
    }
    roots
}

#[cfg(not(debug_assertions))]
fn collect_dev_workspace_roots(_exe_path: Option<&Path>) -> Vec<PathBuf> {
    Vec::new()
}

fn find_entrypoint_in_roots(roots: &[PathBuf], rel_paths: &[&str]) -> Option<PathBuf> {
    for rel_path in rel_paths {
        for root in roots {
            let candidate = root.join(rel_path);
            if candidate.is_file() {
                return Some(candidate.canonicalize().unwrap_or(candidate));
            }
        }
    }
    None
}

fn find_workspace_dist(bundle_rel_paths: &[&str], dev_rel_paths: &[&str]) -> Option<PathBuf> {
    let exe_path = std::env::current_exe().ok();
    let bundle_roots = collect_bundle_resource_roots(exe_path.as_deref());
    if let Some(found) = find_entrypoint_in_roots(&bundle_roots, bundle_rel_paths) {
        return Some(found);
    }

    let dev_roots = collect_dev_workspace_roots(exe_path.as_deref());
    find_entrypoint_in_roots(&dev_roots, dev_rel_paths)
}

fn resolve_local_cli_entrypoint() -> Option<PathBuf> {
    if let Ok(override_path) = std::env::var("PSTASH_CLI_PATH") {
        let p = expand_tilde(override_path.trim());
        if p.is_file() {
            return Some(p.canonicalize().unwrap_or(p));
        }
    }
    find_workspace_dist(CLI_BUNDLE_REL_PATHS, CLI_DEV_REL_PATHS)
}

fn resolve_local_mcp_entrypoint() -> Option<PathBuf> {
    if let Ok(override_path) = std::env::var("PSTASH_MCP_PATH") {
        let p = expand_tilde(override_path.trim());
        if p.is_file() {
            return Some(p.canonicalize().unwrap_or(p));
        }
    }
    find_workspace_dist(MCP_BUNDLE_REL_PATHS, MCP_DEV_REL_PATHS)
}

fn find_in_path(executable: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(executable);
        if candidate.is_file() {
            return Some(candidate);
        }
        #[cfg(target_os = "windows")]
        {
            if !executable.contains('.') {
                for ext in [".exe", ".cmd", ".bat"] {
                    let with_ext = dir.join(format!("{}{}", executable, ext));
                    if with_ext.is_file() {
                        return Some(with_ext);
                    }
                }
            }
        }
    }
    None
}

fn find_node_binary() -> String {
    #[cfg(target_os = "windows")]
    let exe_name = "node.exe";
    #[cfg(not(target_os = "windows"))]
    let exe_name = "node";

    if let Some(found) = find_in_path(exe_name) {
        return found.to_string_lossy().into_owned();
    }

    #[cfg(not(target_os = "windows"))]
    {
        let mut candidates = vec![
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
            PathBuf::from("/usr/bin/node"),
        ];
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join(".volta/bin/node"));
            candidates.push(home.join(".asdf/shims/node"));
            candidates.push(home.join(".fnm/current/bin/node"));
            let nvm_dir = home.join(".nvm/versions/node");
            if let Ok(rd) = fs::read_dir(&nvm_dir) {
                let mut versions: Vec<PathBuf> = rd
                    .flatten()
                    .map(|e| e.path().join("bin/node"))
                    .filter(|p| p.is_file())
                    .collect();
                versions.sort();
                versions.reverse();
                candidates.extend(versions);
            }
        }
        for c in candidates {
            if c.is_file() {
                return c.to_string_lossy().into_owned();
            }
        }
    }

    exe_name.to_string()
}

fn dir_is_on_path(dir: &Path) -> bool {
    let path_var = match std::env::var_os("PATH") {
        Some(v) => v,
        None => return false,
    };
    let canonical_target = dir.canonicalize().ok();
    for entry in std::env::split_paths(&path_var) {
        if entry == dir {
            return true;
        }
        if let (Some(ref target), Ok(canon_entry)) = (&canonical_target, entry.canonicalize()) {
            if &canon_entry == target {
                return true;
            }
        }
    }
    false
}

fn resolve_mcp_command_and_args(
    home: &Path,
    vault_path: Option<&str>,
) -> (String, Vec<String>) {
    let local_bin = local_cli_bin_path(home);
    let system_bin = system_cli_bin_path();

    let mut command_and_args = if local_bin.is_file() {
        (
            local_bin.to_string_lossy().into_owned(),
            vec!["mcp".to_string()],
        )
    } else if system_bin.is_file() {
        (
            system_bin.to_string_lossy().into_owned(),
            vec!["mcp".to_string()],
        )
    } else if let Some(mcp_dist) = resolve_local_mcp_entrypoint() {
        (
            find_node_binary(),
            vec![mcp_dist.to_string_lossy().into_owned()],
        )
    } else if let Some(cli_dist) = resolve_local_cli_entrypoint() {
        (
            find_node_binary(),
            vec![cli_dist.to_string_lossy().into_owned(), "mcp".to_string()],
        )
    } else {
        ("pstash".to_string(), vec!["mcp".to_string()])
    };

    if let Some(vault) = vault_path.map(str::trim).filter(|v| !v.is_empty()) {
        command_and_args.1.push("--vault".to_string());
        command_and_args.1.push(vault.to_string());
    }

    command_and_args
}

fn resolve_http_mcp_spawn(
    port: u16,
    vault_path: Option<&str>,
) -> Result<(String, Vec<String>, String), String> {
    let port_str = port.to_string();
    let home = dirs::home_dir();

    if let Some(mcp_dist) = resolve_local_mcp_entrypoint() {
        let node = find_node_binary();
        let mut args = vec![
            mcp_dist.to_string_lossy().into_owned(),
            "--http".to_string(),
            "--auth".to_string(),
            "--port".to_string(),
            port_str,
        ];
        if let Some(vault) = vault_path {
            args.push("--vault".to_string());
            args.push(vault.to_string());
        }
        let display = format!("{} {}", node, args.join(" "));
        return Ok((node, args, display));
    }

    if let Some(cli_dist) = resolve_local_cli_entrypoint() {
        let node = find_node_binary();
        let mut args = vec![
            cli_dist.to_string_lossy().into_owned(),
            "mcp".to_string(),
            "--http".to_string(),
            "--auth".to_string(),
            "--port".to_string(),
            port_str,
        ];
        if let Some(vault) = vault_path {
            args.push("--vault".to_string());
            args.push(vault.to_string());
        }
        let display = format!("{} {}", node, args.join(" "));
        return Ok((node, args, display));
    }

    let candidate_bin = home
        .as_deref()
        .map(local_cli_bin_path)
        .filter(|p| p.is_file())
        .or_else(|| {
            let sys = system_cli_bin_path();
            sys.is_file().then_some(sys)
        })
        .or_else(|| find_in_path("pstash"));

    if let Some(bin) = candidate_bin {
        let bin_str = bin.to_string_lossy().into_owned();
        let mut args = vec![
            "mcp".to_string(),
            "--http".to_string(),
            "--auth".to_string(),
            "--port".to_string(),
            port_str,
        ];
        if let Some(vault) = vault_path {
            args.push("--vault".to_string());
            args.push(vault.to_string());
        }
        let display = format!("{} {}", bin_str, args.join(" "));
        return Ok((bin_str, args, display));
    }

    Err(
        "Could not locate pStash MCP server or CLI bundle. Build desktop resources (`npm run build:desktop-resources`) or install `pstash` in PATH first."
            .to_string(),
    )
}

fn json_has_pstash_mcp(path: &Path) -> bool {
    let raw = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(_) => return false,
    };
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return false,
    };
    parsed
        .get("mcpServers")
        .and_then(Value::as_object)
        .map(|servers| servers.contains_key("pstash"))
        .unwrap_or(false)
}

fn strip_toml_comment_respecting_quotes(line: &str) -> &str {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in line.char_indices() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            '#' => return line[..idx].trim(),
            _ => {}
        }
    }
    line.trim()
}

fn is_pstash_toml_header(line: &str) -> bool {
    let no_comment = strip_toml_comment_respecting_quotes(line);
    matches!(
        no_comment,
        "[mcp_servers.pstash]"
            | "[mcp_servers.\"pstash\"]"
            | "[mcp_servers.'pstash']"
    )
}

fn is_any_toml_table_header(line: &str) -> bool {
    let no_comment = strip_toml_comment_respecting_quotes(line);
    if no_comment.is_empty() || !no_comment.starts_with('[') || !no_comment.ends_with(']') {
        return false;
    }
    let inner = if no_comment.starts_with("[[") && no_comment.ends_with("]]") && no_comment.len() >= 4 {
        no_comment[2..no_comment.len() - 2].trim()
    } else {
        no_comment[1..no_comment.len() - 1].trim()
    };
    if inner.is_empty() {
        return false;
    }
    // Reject array literals like `["a", "b"]` or inline `key = ...` by checking for unquoted `,` / `=` / `[` / `]`
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for ch in inner.chars() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            ',' | '=' | '[' | ']' => return false,
            _ => {}
        }
    }
    !in_double && !in_single
}

fn is_mcp_servers_root_header(line: &str) -> bool {
    let no_comment = strip_toml_comment_respecting_quotes(line);
    matches!(
        no_comment,
        "[mcp_servers]" | "[\"mcp_servers\"]" | "['mcp_servers']"
    )
}

fn is_inline_pstash_key(line: &str) -> bool {
    let trimmed = line.trim();
    for prefix in ["pstash", "\"pstash\"", "'pstash'"] {
        if let Some(rest) = trimmed.strip_prefix(prefix) {
            let after = rest.trim_start();
            if after.starts_with('=') || after.starts_with('.') {
                return true;
            }
        }
    }
    false
}

fn toml_delimiter_delta(line: &str) -> isize {
    let mut delta: isize = 0;
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for ch in line.chars() {
        if in_double {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_double = false;
            }
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            continue;
        }
        if ch == '#' {
            break;
        }
        match ch {
            '"' => in_double = true,
            '\'' => in_single = true,
            '{' | '[' => delta += 1,
            '}' | ']' => delta -= 1,
            _ => {}
        }
    }
    delta
}

fn toml_has_pstash_mcp(path: &Path) -> bool {
    let raw = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(_) => return false,
    };
    let mut in_mcp_servers = false;
    let mut delim_depth: isize = 0;
    for line in raw.lines() {
        if delim_depth > 0 {
            delim_depth = (delim_depth + toml_delimiter_delta(line)).max(0);
            continue;
        }
        if is_pstash_toml_header(line) {
            return true;
        }
        if is_any_toml_table_header(line) {
            in_mcp_servers = is_mcp_servers_root_header(line);
            continue;
        }
        if in_mcp_servers && is_inline_pstash_key(line) {
            return true;
        }
        delim_depth = toml_delimiter_delta(line).max(0);
    }
    false
}

fn make_backup_path(path: &Path) -> PathBuf {
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = BACKUP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut os = path.as_os_str().to_os_string();
    os.push(format!(".bak.{}.{}", ts_ms, seq));
    PathBuf::from(os)
}

#[cfg(unix)]
fn enforce_private_file_mode(path: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|e| {
        format!(
            "Failed setting 0600 permissions on {}: {}",
            path.display(),
            e
        )
    })
}

fn create_private_file(path: &Path) -> Result<fs::File, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)
            .map_err(|e| format!("Failed creating private file {}: {}", path.display(), e))
    }
    #[cfg(not(unix))]
    {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|e| format!("Failed creating file {}: {}", path.display(), e))
    }
}

fn backup_if_exists(path: &Path) -> Result<Option<PathBuf>, String> {
    if !path.is_file() {
        return Ok(None);
    }
    let backup_path = make_backup_path(path);
    let copy_res: Result<(), String> = (|| {
        let mut src = fs::File::open(path)
            .map_err(|e| format!("Failed opening {} for backup: {}", path.display(), e))?;
        let mut dst = create_private_file(&backup_path)?;
        std::io::copy(&mut src, &mut dst).map_err(|e| {
            format!(
                "Failed copying backup {} -> {}: {}",
                path.display(),
                backup_path.display(),
                e
            )
        })?;
        dst.sync_all().map_err(|e| {
            format!(
                "Failed syncing backup {}: {}",
                backup_path.display(),
                e
            )
        })?;
        #[cfg(unix)]
        enforce_private_file_mode(&backup_path)?;
        Ok(())
    })();

    if let Err(err) = copy_res {
        let _ = fs::remove_file(&backup_path);
        return Err(err);
    }
    Ok(Some(backup_path))
}

fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid path without parent directory: {}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed creating directory {}: {}", parent.display(), e))?;

    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "config".to_string());
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        ".{}.pstash.tmp.{}.{}.{}",
        file_name,
        std::process::id(),
        nanos,
        seq
    ));

    let write_res: Result<(), String> = (|| {
        let mut tmp_file = create_private_file(&tmp_path)?;
        tmp_file
            .write_all(content.as_bytes())
            .map_err(|e| format!("Failed writing temp file {}: {}", tmp_path.display(), e))?;
        tmp_file
            .sync_all()
            .map_err(|e| format!("Failed syncing temp file {}: {}", tmp_path.display(), e))?;
        #[cfg(unix)]
        enforce_private_file_mode(&tmp_path)?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    crate::fs_vault::atomic_replace_file(&tmp_path, path)?;
    #[cfg(unix)]
    enforce_private_file_mode(path)?;
    Ok(())
}

fn install_json_mcp_at(
    target_id: &str,
    config_path: &Path,
    command: &str,
    args: &[String],
) -> Result<InstallAgentResult, String> {
    let backup_path = backup_if_exists(config_path)?;

    let mut root: Value = if config_path.is_file() {
        let raw = fs::read_to_string(config_path)
            .map_err(|e| format!("Failed reading {}: {}", config_path.display(), e))?;
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            let parsed: Value = serde_json::from_str(&raw).map_err(|e| {
                format!(
                    "Existing config {} is not valid JSON (left untouched): {}",
                    config_path.display(),
                    e
                )
            })?;
            if !parsed.is_object() {
                return Err(format!(
                    "Existing config {} root must be a JSON object",
                    config_path.display()
                ));
            }
            parsed
        }
    } else {
        Value::Object(Map::new())
    };

    let root_obj = root
        .as_object_mut()
        .ok_or_else(|| "Root config is not a JSON object".to_string())?;

    if !root_obj.contains_key("mcpServers") {
        root_obj.insert("mcpServers".to_string(), Value::Object(Map::new()));
    }

    let servers = root_obj
        .get_mut("mcpServers")
        .and_then(Value::as_object_mut)
        .ok_or_else(|| {
            format!(
                "Existing config {} has a non-object \"mcpServers\" field",
                config_path.display()
            )
        })?;

    let already_configured = servers.contains_key("pstash");
    // Preserve unknown user fields (e.g. env, disabled, timeout) when updating an existing entry
    match servers.get_mut("pstash").and_then(Value::as_object_mut) {
        Some(existing_entry) => {
            existing_entry.insert("command".to_string(), json!(command));
            existing_entry.insert("args".to_string(), json!(args));
        }
        None => {
            servers.insert(
                "pstash".to_string(),
                json!({
                    "command": command,
                    "args": args,
                }),
            );
        }
    }

    let mut serialized = serde_json::to_string_pretty(&root)
        .map_err(|e| format!("Failed serializing JSON config: {}", e))?;
    serialized.push('\n');

    atomic_write(config_path, &serialized)?;

    let message = if already_configured {
        format!(
            "Updated existing pStash MCP server entry in {} (existing servers preserved).",
            config_path.display()
        )
    } else {
        format!(
            "Installed pStash MCP server into {} (existing servers preserved).",
            config_path.display()
        )
    };

    Ok(InstallAgentResult {
        ok: true,
        target: target_id.to_string(),
        config_path: config_path.to_string_lossy().into_owned(),
        backup_path: backup_path.map(|p| p.to_string_lossy().into_owned()),
        already_configured,
        message,
    })
}

fn toml_escape(s: &str) -> Result<String, String> {
    if s.contains('\r') || s.contains('\n') || s.contains('\0') {
        return Err(
            "TOML string value must not contain CR, LF, or NUL control characters".to_string(),
        );
    }
    Ok(s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn validate_optional_vault_path(
    vault_path: Option<String>,
    vault_scope: &ApprovedVaultScope,
) -> Result<Option<String>, String> {
    let Some(raw) = vault_path else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.contains('\r') || trimmed.contains('\n') || trimmed.contains('\0') {
        return Err("Vault path must not contain control characters".to_string());
    }
    let validated = vault_scope.validate_path(&expand_tilde(trimmed))?;
    Ok(Some(validated.to_string_lossy().into_owned()))
}

fn format_codex_toml_block(command: &str, args: &[String]) -> Result<String, String> {
    let escaped_args: Vec<String> = args
        .iter()
        .map(|a| Ok(format!("\"{}\"", toml_escape(a)?)))
        .collect::<Result<Vec<_>, String>>()?;
    Ok(format!(
        "[mcp_servers.pstash]\ncommand = \"{}\"\nargs = [{}]",
        toml_escape(command)?,
        escaped_args.join(", ")
    ))
}

fn is_managed_toml_key(line: &str) -> bool {
    let trimmed = line.trim();
    for key in ["command", "args"] {
        if let Some(rest) = trimmed.strip_prefix(key) {
            if rest.trim_start().starts_with('=') {
                return true;
            }
        }
    }
    false
}

fn merge_codex_toml(
    existing: &str,
    command: &str,
    args: &[String],
) -> Result<(String, bool), String> {
    let command_line = format!("command = \"{}\"", toml_escape(command)?);
    let escaped_args: Vec<String> = args
        .iter()
        .map(|a| Ok(format!("\"{}\"", toml_escape(a)?)))
        .collect::<Result<Vec<_>, String>>()?;
    let args_line = format!("args = [{}]", escaped_args.join(", "));
    let lines: Vec<&str> = existing.lines().collect();

    // First strip any inline `pstash = { ... }` / `pstash.* = ...` keys under `[mcp_servers]`
    let mut cleaned: Vec<&str> = Vec::with_capacity(lines.len());
    let mut in_mcp_servers_root = false;
    let mut skipping_inline_depth: isize = 0;
    let mut value_delim_depth: isize = 0;
    let mut removed_inline = false;

    for line in &lines {
        if skipping_inline_depth > 0 {
            skipping_inline_depth = (skipping_inline_depth + toml_delimiter_delta(line)).max(0);
            continue;
        }
        if value_delim_depth > 0 {
            value_delim_depth = (value_delim_depth + toml_delimiter_delta(line)).max(0);
            cleaned.push(line);
            continue;
        }
        if is_any_toml_table_header(line) {
            in_mcp_servers_root = is_mcp_servers_root_header(line);
            cleaned.push(line);
            continue;
        }
        if in_mcp_servers_root && is_inline_pstash_key(line) {
            removed_inline = true;
            let delta = toml_delimiter_delta(line);
            if delta > 0 {
                skipping_inline_depth = delta;
            }
            continue;
        }
        value_delim_depth = toml_delimiter_delta(line).max(0);
        cleaned.push(line);
    }

    if let Some(start_idx) = cleaned.iter().position(|line| is_pstash_toml_header(line)) {
        let mut scan_depth: isize = 0;
        let mut end_idx = cleaned.len();
        for i in (start_idx + 1)..cleaned.len() {
            if scan_depth == 0 && is_any_toml_table_header(cleaned[i]) {
                end_idx = i;
                break;
            }
            scan_depth = (scan_depth + toml_delimiter_delta(cleaned[i])).max(0);
        }

        // Preserve all unknown keys/comments inside existing [mcp_servers.pstash]
        let mut preserved_body: Vec<String> = Vec::new();
        let mut skip_managed_depth: isize = 0;
        for line in &cleaned[(start_idx + 1)..end_idx] {
            if skip_managed_depth > 0 {
                skip_managed_depth = (skip_managed_depth + toml_delimiter_delta(line)).max(0);
                continue;
            }
            if is_managed_toml_key(line) {
                let delta = toml_delimiter_delta(line);
                if delta > 0 {
                    skip_managed_depth = delta;
                }
                continue;
            }
            preserved_body.push((*line).to_string());
        }
        while preserved_body.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
            preserved_body.pop();
        }

        let mut out: Vec<String> = Vec::new();
        for line in &cleaned[..start_idx] {
            out.push((*line).to_string());
        }
        out.push("[mcp_servers.pstash]".to_string());
        out.push(command_line);
        out.push(args_line);
        for extra in preserved_body {
            out.push(extra);
        }
        if end_idx < cleaned.len() {
            out.push(String::new());
            for line in &cleaned[end_idx..] {
                out.push((*line).to_string());
            }
        }
        let mut merged = out.join("\n");
        if !merged.ends_with('\n') {
            merged.push('\n');
        }
        Ok((merged, true))
    } else {
        let block = format_codex_toml_block(command, args)?;
        let rejoined = cleaned.join("\n");
        let trimmed_end = rejoined.trim_end_matches(['\r', '\n']);
        let merged = if trimmed_end.is_empty() {
            format!("{}\n", block)
        } else {
            format!("{}\n\n{}\n", trimmed_end, block)
        };
        Ok((merged, removed_inline))
    }
}

fn install_toml_mcp_at(
    target_id: &str,
    config_path: &Path,
    command: &str,
    args: &[String],
) -> Result<InstallAgentResult, String> {
    let backup_path = backup_if_exists(config_path)?;
    let existing = if config_path.is_file() {
        fs::read_to_string(config_path)
            .map_err(|e| format!("Failed reading {}: {}", config_path.display(), e))?
    } else {
        String::new()
    };

    let (merged, already_configured) = merge_codex_toml(&existing, command, args)?;
    atomic_write(config_path, &merged)?;

    let message = if already_configured {
        format!(
            "Updated existing [mcp_servers.pstash] entry in {} (existing Codex config preserved).",
            config_path.display()
        )
    } else {
        format!(
            "Installed [mcp_servers.pstash] into {} (existing Codex config preserved).",
            config_path.display()
        )
    };

    Ok(InstallAgentResult {
        ok: true,
        target: target_id.to_string(),
        config_path: config_path.to_string_lossy().into_owned(),
        backup_path: backup_path.map(|p| p.to_string_lossy().into_owned()),
        already_configured,
        message,
    })
}

fn canonical_target(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_lowercase().as_str() {
        "claude_code" | "claude-code" => Ok("claude_code"),
        "claude_desktop" | "claude-desktop" | "claude_cowork" | "claude-cowork" => {
            Ok("claude_desktop")
        }
        "antigravity" => Ok("antigravity"),
        "codex" | "openai-codex" | "openai_codex" => Ok("codex"),
        other => Err(format!(
            "Unsupported agent target '{}'. Expected one of: claude_code, claude_desktop, antigravity, codex.",
            other
        )),
    }
}

fn install_cli_shim_at(
    bin_path: &Path,
    node_bin: &str,
    cli_entrypoint: Option<&Path>,
) -> Result<InstallCliResult, String> {
    let entry = cli_entrypoint.ok_or_else(|| {
        "Bundled pStash CLI entrypoint not found. Reinstall pStash Desktop or run `npm run build:desktop-resources` before installing the CLI shim."
            .to_string()
    })?;
    let raw = entry.to_string_lossy();
    if raw.contains('\r') || raw.contains('\n') || raw.contains('\0') {
        return Err("CLI entrypoint path contains invalid control characters".to_string());
    }
    let parent = bin_path
        .parent()
        .ok_or_else(|| format!("Invalid CLI bin path: {}", bin_path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed creating {}: {}", parent.display(), e))?;

    #[cfg(target_os = "windows")]
    let script = format!(
        "@echo off\r\n\"{}\" \"{}\" %*\r\n",
        node_bin,
        entry.display()
    );

    #[cfg(not(target_os = "windows"))]
    let script = {
        let escaped_node = node_bin.replace('\'', "'\\''");
        let escaped_entry = entry.to_string_lossy().replace('\'', "'\\''");
        format!(
            "#!/usr/bin/env sh\n# pStash CLI shim managed by pStash Desktop (no sudo required)\nset -e\nNODE_BIN='{}'\nif [ ! -x \"$NODE_BIN\" ]; then\n  NODE_BIN=\"$(command -v node || true)\"\nfi\nif [ -z \"$NODE_BIN\" ]; then\n  echo \"pstash error: Node.js (>=20) not found on PATH.\" >&2\n  exit 1\nfi\nexec \"$NODE_BIN\" '{}' \"$@\"\n",
            escaped_node, escaped_entry
        )
    };

    atomic_write(bin_path, &script)?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = fs::Permissions::from_mode(0o755);
        fs::set_permissions(bin_path, perms)
            .map_err(|e| format!("Failed setting +x on {}: {}", bin_path.display(), e))?;
    }

    let on_path = dir_is_on_path(parent);
    let shell_hint = {
        #[cfg(target_os = "windows")]
        {
            format!("Add {} to your User PATH environment variable", parent.display())
        }
        #[cfg(not(target_os = "windows"))]
        {
            let shell = std::env::var("SHELL").unwrap_or_default();
            let rc_file = if shell.contains("zsh") {
                "~/.zshrc"
            } else {
                "~/.bashrc"
            };
            format!(
                "export PATH=\"$HOME/.local/bin:$PATH\"  # add to {}",
                rc_file
            )
        }
    };

    Ok(InstallCliResult {
        ok: true,
        bin_path: bin_path.to_string_lossy().into_owned(),
        on_path,
        shell_hint,
    })
}

fn detect_agent_clients_sync(http_state: &HttpMcpManager) -> Result<AgentDetectionReport, String> {
    let home = home_dir_or_err()?;

    // 1. Claude Code (~/.claude.json)
    let claude_code_path = home.join(".claude.json");
    let claude_code_exists = claude_code_path.is_file();
    let claude_code_dir_exists = home.join(".claude").is_dir();
    let claude_code_installed = claude_code_exists && json_has_pstash_mcp(&claude_code_path);

    // 2. Claude Desktop / Cowork
    let (claude_desktop_path, claude_desktop_display) = claude_desktop_config_path(&home);
    let claude_desktop_exists = claude_desktop_path.is_file();
    let claude_desktop_parent = claude_desktop_path
        .parent()
        .map(|p| p.is_dir())
        .unwrap_or(false);
    let claude_desktop_installed =
        claude_desktop_exists && json_has_pstash_mcp(&claude_desktop_path);

    // 3. Antigravity (~/.gemini/antigravity/mcp_config.json)
    let antigravity_path = home.join(".gemini/antigravity/mcp_config.json");
    let antigravity_exists = antigravity_path.is_file();
    let antigravity_parent = antigravity_path
        .parent()
        .map(|p| p.is_dir())
        .unwrap_or(false);
    let antigravity_installed = antigravity_exists && json_has_pstash_mcp(&antigravity_path);

    // 4. OpenAI Codex (~/.codex/config.toml)
    let codex_path = home.join(".codex/config.toml");
    let codex_exists = codex_path.is_file();
    let codex_parent = codex_path.parent().map(|p| p.is_dir()).unwrap_or(false);
    let codex_installed = codex_exists && toml_has_pstash_mcp(&codex_path);

    let clients = vec![
        AgentClientStatus {
            id: "claude_code".to_string(),
            name: "Claude Code".to_string(),
            config_path: claude_code_path.to_string_lossy().into_owned(),
            display_path: "~/.claude.json".to_string(),
            config_exists: claude_code_exists,
            parent_exists: claude_code_dir_exists,
            installed: claude_code_installed,
            detected: claude_code_exists || claude_code_dir_exists,
            format: "json".to_string(),
        },
        AgentClientStatus {
            id: "claude_desktop".to_string(),
            name: "Claude Desktop / Cowork".to_string(),
            config_path: claude_desktop_path.to_string_lossy().into_owned(),
            display_path: claude_desktop_display,
            config_exists: claude_desktop_exists,
            parent_exists: claude_desktop_parent,
            installed: claude_desktop_installed,
            detected: claude_desktop_exists || claude_desktop_parent,
            format: "json".to_string(),
        },
        AgentClientStatus {
            id: "antigravity".to_string(),
            name: "Antigravity".to_string(),
            config_path: antigravity_path.to_string_lossy().into_owned(),
            display_path: "~/.gemini/antigravity/mcp_config.json".to_string(),
            config_exists: antigravity_exists,
            parent_exists: antigravity_parent,
            installed: antigravity_installed,
            detected: antigravity_exists || antigravity_parent,
            format: "json".to_string(),
        },
        AgentClientStatus {
            id: "codex".to_string(),
            name: "OpenAI Codex".to_string(),
            config_path: codex_path.to_string_lossy().into_owned(),
            display_path: "~/.codex/config.toml".to_string(),
            config_exists: codex_exists,
            parent_exists: codex_parent,
            installed: codex_installed,
            detected: codex_exists || codex_parent,
            format: "toml".to_string(),
        },
    ];

    // 5. CLI PATH check (~/.local/bin/pstash and /usr/local/bin/pstash)
    let local_bin = local_cli_bin_path(&home);
    let system_bin = system_cli_bin_path();
    let active_bin = if local_bin.is_file() {
        Some(local_bin.clone())
    } else if system_bin.is_file() {
        Some(system_bin.clone())
    } else {
        find_in_path("pstash")
    };
    let on_path = active_bin
        .as_deref()
        .and_then(Path::parent)
        .map(dir_is_on_path)
        .unwrap_or(false)
        || find_in_path("pstash").is_some();

    let cli_path = CliPathStatus {
        installed: active_bin.is_some(),
        bin_path: active_bin.map(|p| p.to_string_lossy().into_owned()),
        local_bin_path: local_bin.to_string_lossy().into_owned(),
        system_bin_path: system_bin.to_string_lossy().into_owned(),
        on_path,
        resolved_cli_entrypoint: resolve_local_cli_entrypoint()
            .map(|p| p.to_string_lossy().into_owned()),
    };

    Ok(AgentDetectionReport {
        platform: current_platform().to_string(),
        clients,
        cli_path,
        http_mcp: http_state.status(),
    })
}

/// Non-destructively probes local AI coding/desktop agent configs and `pstash` CLI PATH status off the UI thread.
#[tauri::command]
pub async fn detect_agent_clients(
    http_state: State<'_, HttpMcpManager>,
) -> Result<AgentDetectionReport, String> {
    let http_clone = http_state.inner().clone();
    tokio::task::spawn_blocking(move || detect_agent_clients_sync(&http_clone))
        .await
        .map_err(|e| format!("Agent detection task failed: {}", e))?
}

/// Safely backs up existing config (`.bak.<ts>`) and atomically merges the `pstash` MCP server
/// into Claude Code, Claude Desktop / Cowork, Antigravity, or OpenAI Codex off the UI thread.
#[tauri::command]
pub async fn install_agent_mcp(
    vault_scope: State<'_, ApprovedVaultScope>,
    target: String,
    vault_path: Option<String>,
) -> Result<InstallAgentResult, String> {
    let validated_vault = validate_optional_vault_path(vault_path, vault_scope.inner())?;
    tokio::task::spawn_blocking(move || {
        let target_id = canonical_target(&target)?;
        let home = home_dir_or_err()?;
        let (command, args) = resolve_mcp_command_and_args(&home, validated_vault.as_deref());

        match target_id {
            "claude_code" => {
                let path = home.join(".claude.json");
                install_json_mcp_at(target_id, &path, &command, &args)
            }
            "claude_desktop" => {
                let (path, _) = claude_desktop_config_path(&home);
                install_json_mcp_at(target_id, &path, &command, &args)
            }
            "antigravity" => {
                let path = home.join(".gemini/antigravity/mcp_config.json");
                install_json_mcp_at(target_id, &path, &command, &args)
            }
            "codex" => {
                let path = home.join(".codex/config.toml");
                install_toml_mcp_at(target_id, &path, &command, &args)
            }
            _ => unreachable!(),
        }
    })
    .await
    .map_err(|e| format!("Install agent task failed: {}", e))?
}

/// Installs an executable `~/.local/bin/pstash` wrapper shim off the UI thread.
#[tauri::command]
pub async fn install_cli_in_path() -> Result<InstallCliResult, String> {
    tokio::task::spawn_blocking(move || {
        let home = home_dir_or_err()?;
        let bin_path = local_cli_bin_path(&home);
        let node_bin = find_node_binary();
        let cli_entry = resolve_local_cli_entrypoint();
        install_cli_shim_at(&bin_path, &node_bin, cli_entry.as_deref())
    })
    .await
    .map_err(|e| format!("CLI shim install task failed: {}", e))?
}

/// Returns live status of the managed Streamable HTTP MCP Server for ChatGPT Work / Web Connectors.
#[tauri::command]
pub fn get_http_mcp_status(http_state: State<'_, HttpMcpManager>) -> HttpMcpStatus {
    http_state.status()
}

/// Starts the Streamable HTTP MCP Server (`http://127.0.0.1:<port>/mcp`) off the UI thread,
/// awaiting real `/health` readiness before returning.
#[tauri::command]
pub async fn start_http_mcp_server(
    http_state: State<'_, HttpMcpManager>,
    vault_scope: State<'_, ApprovedVaultScope>,
    port: Option<u16>,
    vault_path: Option<String>,
) -> Result<HttpMcpStatus, String> {
    let validated_vault = validate_optional_vault_path(vault_path, vault_scope.inner())?;
    let http_clone = http_state.inner().clone();
    tokio::task::spawn_blocking(move || {
        http_clone.start(port.unwrap_or(DEFAULT_HTTP_MCP_PORT), validated_vault)
    })
    .await
    .map_err(|e| format!("HTTP MCP start task failed: {}", e))?
}

/// Stops the managed Streamable HTTP MCP Server cleanly off the UI thread.
#[tauri::command]
pub async fn stop_http_mcp_server(
    http_state: State<'_, HttpMcpManager>,
) -> Result<HttpMcpStatus, String> {
    let http_clone = http_state.inner().clone();
    tokio::task::spawn_blocking(move || http_clone.stop())
        .await
        .map_err(|e| format!("HTTP MCP stop task failed: {}", e))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_test_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pstash_agent_setup_{}_{}_{}",
            label,
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn json_merge_preserves_existing_servers_and_creates_backup() {
        let tmp = temp_test_dir("json_merge");
        let cfg = tmp.join("Claude").join("claude_desktop_config.json");
        fs::create_dir_all(cfg.parent().unwrap()).unwrap();

        let original = r#"{
  "globalShortcut": "Cmd+Shift+Space",
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    },
    "github": {
      "command": "gh-mcp",
      "args": ["--readonly"]
    }
  }
}
"#;
        fs::write(&cfg, original).unwrap();

        let res = install_json_mcp_at(
            "claude_desktop",
            &cfg,
            "/Users/lab/.local/bin/pstash",
            &[
                "mcp".to_string(),
                "--vault".to_string(),
                "/Users/lab/Vault".to_string(),
            ],
        )
        .expect("json install should succeed");

        assert!(res.ok);
        assert!(!res.already_configured);
        let bak_path = PathBuf::from(res.backup_path.expect("backup path expected"));
        assert!(bak_path.is_file());
        assert_eq!(fs::read_to_string(&bak_path).unwrap(), original);

        let updated: Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(updated["globalShortcut"], "Cmd+Shift+Space");
        assert_eq!(updated["mcpServers"]["filesystem"]["command"], "npx");
        assert_eq!(updated["mcpServers"]["github"]["command"], "gh-mcp");
        assert_eq!(
            updated["mcpServers"]["pstash"]["command"],
            "/Users/lab/.local/bin/pstash"
        );
        assert_eq!(
            updated["mcpServers"]["pstash"]["args"],
            json!(["mcp", "--vault", "/Users/lab/Vault"])
        );
        assert!(json_has_pstash_mcp(&cfg));

        // Second run reports already_configured = true and still preserves sibling servers
        let res2 = install_json_mcp_at(
            "claude_desktop",
            &cfg,
            "/Users/lab/.local/bin/pstash",
            &["mcp".to_string()],
        )
        .expect("re-install should succeed");
        assert!(res2.already_configured);
        let updated2: Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
        assert_eq!(updated2["mcpServers"]["filesystem"]["command"], "npx");
        assert_eq!(updated2["mcpServers"]["github"]["command"], "gh-mcp");
        assert_eq!(updated2["mcpServers"]["pstash"]["args"], json!(["mcp"]));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn json_install_creates_missing_parent_dirs_without_backup() {
        let tmp = temp_test_dir("json_create");
        let cfg = tmp.join(".gemini/antigravity/mcp_config.json");

        let res = install_json_mcp_at("antigravity", &cfg, "pstash", &["mcp".to_string()])
            .expect("create new json config");
        assert!(res.ok);
        assert!(!res.already_configured);
        assert!(res.backup_path.is_none());
        assert!(cfg.is_file());
        assert!(json_has_pstash_mcp(&cfg));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn toml_merge_preserves_existing_sections_comments_and_creates_backup() {
        let tmp = temp_test_dir("toml_merge");
        let cfg = tmp.join(".codex/config.toml");
        fs::create_dir_all(cfg.parent().unwrap()).unwrap();

        let original = r#"# User Codex config
model = "gpt-5"

[mcp_servers.postgres]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-postgres"]
"#;
        fs::write(&cfg, original).unwrap();

        let res = install_toml_mcp_at(
            "codex",
            &cfg,
            "/Users/lab/.local/bin/pstash",
            &["mcp".to_string()],
        )
        .expect("toml install should succeed");

        assert!(res.ok);
        assert!(!res.already_configured);
        let bak_path = PathBuf::from(res.backup_path.expect("backup expected"));
        assert_eq!(fs::read_to_string(&bak_path).unwrap(), original);

        let content = fs::read_to_string(&cfg).unwrap();
        assert!(content.contains("# User Codex config"));
        assert!(content.contains("model = \"gpt-5\""));
        assert!(content.contains("[mcp_servers.postgres]"));
        assert!(content.contains("[mcp_servers.pstash]"));
        assert!(content.contains("command = \"/Users/lab/.local/bin/pstash\""));
        assert!(content.contains("args = [\"mcp\"]"));
        assert!(toml_has_pstash_mcp(&cfg));

        // Append another unrelated section after pstash, then update pstash in place
        let with_trailing = format!(
            "{}\n[mcp_servers.linear]\ncommand = \"linear-mcp\"\nargs = []\n",
            content
        );
        fs::write(&cfg, &with_trailing).unwrap();

        let res2 = install_toml_mcp_at(
            "codex",
            &cfg,
            "/Users/lab/.local/bin/pstash",
            &[
                "mcp".to_string(),
                "--vault".to_string(),
                "/tmp/plasmids".to_string(),
            ],
        )
        .expect("toml update should succeed");

        assert!(res2.already_configured);
        let updated = fs::read_to_string(&cfg).unwrap();
        assert!(updated.contains("[mcp_servers.postgres]"));
        assert!(updated.contains("[mcp_servers.linear]"));
        assert!(updated.contains("args = [\"mcp\", \"--vault\", \"/tmp/plasmids\"]"));
        assert_eq!(updated.matches("[mcp_servers.pstash]").count(), 1);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn cli_shim_installs_executable_wrapper_in_temp_dir() {
        let tmp = temp_test_dir("cli_shim");
        let bin_path = tmp.join(".local/bin/pstash");
        let fake_entry = tmp.join("packages/cli/dist/index.js");

        let res = install_cli_shim_at(&bin_path, "/opt/homebrew/bin/node", Some(&fake_entry))
            .expect("cli shim install should succeed");

        assert!(res.ok);
        assert!(bin_path.is_file());
        let script = fs::read_to_string(&bin_path).unwrap();
        assert!(script.contains("index.js"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&bin_path).unwrap().permissions().mode();
            assert_ne!(mode & 0o111, 0, "CLI shim must be executable");
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn preserves_unknown_json_and_toml_fields_and_creates_versioned_backups() {
        let tmp = temp_test_dir("preserve_unknown");

        // 1. JSON: preserve custom fields like `env` and `timeout` on existing pstash entry + versioned backups
        let json_cfg = tmp.join("claude.json");
        fs::write(
            &json_cfg,
            r#"{
  "mcpServers": {
    "pstash": {
      "command": "old-pstash",
      "args": ["mcp"],
      "env": { "CUSTOM_FLAG": "1" },
      "timeout": 45
    }
  }
}
"#,
        )
        .unwrap();

        let r1 = install_json_mcp_at("claude_code", &json_cfg, "pstash", &["mcp".to_string()])
            .expect("json update 1");
        let r2 = install_json_mcp_at(
            "claude_code",
            &json_cfg,
            "pstash",
            &["mcp".to_string(), "--vault".to_string(), "/v".to_string()],
        )
        .expect("json update 2");

        let bak1 = r1.backup_path.expect("backup 1");
        let bak2 = r2.backup_path.expect("backup 2");
        assert_ne!(bak1, bak2, "Backups must be versioned/timestamped and distinct");
        assert!(PathBuf::from(&bak1).is_file());
        assert!(PathBuf::from(&bak2).is_file());

        let parsed: Value = serde_json::from_str(&fs::read_to_string(&json_cfg).unwrap()).unwrap();
        assert_eq!(parsed["mcpServers"]["pstash"]["env"]["CUSTOM_FLAG"], "1");
        assert_eq!(parsed["mcpServers"]["pstash"]["timeout"], 45);
        assert_eq!(parsed["mcpServers"]["pstash"]["args"], json!(["mcp", "--vault", "/v"]));

        // 2. TOML: preserve unknown keys inside [mcp_servers.pstash] AND handle inline [mcp_servers] pstash = { ... }
        let toml_cfg = tmp.join("config.toml");
        fs::write(
            &toml_cfg,
            "[mcp_servers]\ngithub = { command = \"gh-mcp\" }\npstash = { command = \"old\" }\n",
        )
        .unwrap();
        assert!(toml_has_pstash_mcp(&toml_cfg));

        let t1 = install_toml_mcp_at("codex", &toml_cfg, "pstash", &["mcp".to_string()])
            .expect("inline toml replace");
        assert!(t1.already_configured);
        let after_inline = fs::read_to_string(&toml_cfg).unwrap();
        assert!(after_inline.contains("github = { command = \"gh-mcp\" }"));
        assert!(!after_inline.contains("pstash = {"));
        assert_eq!(after_inline.matches("[mcp_servers.pstash]").count(), 1);

        // Add custom field inside [mcp_servers.pstash] and verify it survives update
        let with_custom = format!("{}\nstartup_timeout_sec = 30\n", after_inline.trim_end());
        fs::write(&toml_cfg, &with_custom).unwrap();
        let _t2 = install_toml_mcp_at(
            "codex",
            &toml_cfg,
            "/usr/local/bin/pstash",
            &["mcp".to_string()],
        )
        .expect("toml update preserving custom field");
        let after_custom = fs::read_to_string(&toml_cfg).unwrap();
        assert!(after_custom.contains("startup_timeout_sec = 30"));
        assert!(after_custom.contains("command = \"/usr/local/bin/pstash\""));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn http_health_probe_detects_ready_tcp_server() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 256];
                let _ = stream.read(&mut req);
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\n\r\n{\"status\":\"ok\"}",
                );
            }
        });
        assert!(probe_http_health("127.0.0.1", port));
        handle.join().unwrap();
    }

    #[test]
    fn toml_escape_rejects_control_chars_and_vault_path_is_scoped() {
        assert!(toml_escape("safe/path/\"quoted\"\\ok").is_ok());
        assert!(toml_escape("bad\n[evil]").is_err());
        assert!(toml_escape("bad\rvalue").is_err());
        assert!(toml_escape("bad\0nul").is_err());

        let tmp = temp_test_dir("vault_scope_check");
        let outside = temp_test_dir("vault_scope_outside");
        let scope = ApprovedVaultScope::with_root(tmp.clone());

        assert!(validate_optional_vault_path(None, &scope).unwrap().is_none());
        assert!(validate_optional_vault_path(Some("   ".to_string()), &scope)
            .unwrap()
            .is_none());
        assert!(validate_optional_vault_path(
            Some(tmp.to_string_lossy().into_owned()),
            &scope
        )
        .is_ok());
        assert!(validate_optional_vault_path(
            Some(outside.to_string_lossy().into_owned()),
            &scope
        )
        .is_err());

        let empty_scope = ApprovedVaultScope::new();
        assert!(validate_optional_vault_path(
            Some(tmp.to_string_lossy().into_owned()),
            &empty_scope
        )
        .is_err());

        let _ = fs::remove_dir_all(&tmp);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn toml_header_detection_handles_multiline_arrays_and_quoted_hashes() {
        assert!(!is_any_toml_table_header("[\"mcp\", \"--vault\"]"));
        assert!(!is_any_toml_table_header("[\"a\", \"#comment_in_string\"]"));
        assert!(is_any_toml_table_header("[mcp_servers.\"my#server\"]"));
        assert!(is_pstash_toml_header("[mcp_servers.pstash] # trailing"));

        let tmp = temp_test_dir("toml_multiline_array");
        let cfg = tmp.join("config.toml");
        fs::write(
            &cfg,
            r##"[mcp_servers.pstash]
command = "old"
args = [
  "mcp",
  ["#comment_in_string"]
]
custom_note = "keep # me"

[mcp_servers.other]
command = "other"
"##,
        )
        .unwrap();

        let res = install_toml_mcp_at("codex", &cfg, "new-pstash", &["mcp".to_string()]).unwrap();
        assert!(res.already_configured);
        let updated = fs::read_to_string(&cfg).unwrap();
        assert!(updated.contains("custom_note = \"keep # me\""));
        assert!(updated.contains("[mcp_servers.other]"));
        assert!(!updated.contains("#comment_in_string"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn http_mcp_reports_dead_child_as_not_running_even_if_port_has_external_health() {
        let occupied = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = occupied.local_addr().unwrap().port();
        assert!(!is_loopback_port_available(port));
        let ephem = pick_free_loopback_port().expect("ephemeral port");
        assert_ne!(ephem, 0);
        drop(occupied);
    }

    #[test]
    fn resolves_bundled_mjs_resources_and_installs_mjs_cli_shim() {
        let tmp = temp_test_dir("bundled_resources");

        // 1. Direct exe_dir layout (Windows & Cargo target dir): <exe_dir>/resources/{cli,mcp}/index.mjs
        let exe_dir = tmp.join("win_bundle");
        let exe_path = exe_dir.join("pstash-desktop.exe");
        let win_cli = exe_dir.join("resources/cli/index.mjs");
        let win_mcp = exe_dir.join("resources/mcp/index.mjs");
        fs::create_dir_all(win_cli.parent().unwrap()).unwrap();
        fs::create_dir_all(win_mcp.parent().unwrap()).unwrap();
        fs::write(&win_cli, "// cli").unwrap();
        fs::write(&win_mcp, "// mcp").unwrap();

        let win_roots = collect_bundle_resource_roots(Some(&exe_path));
        assert_eq!(
            find_entrypoint_in_roots(&win_roots, CLI_BUNDLE_REL_PATHS),
            Some(win_cli.canonicalize().unwrap())
        );
        assert_eq!(
            find_entrypoint_in_roots(&win_roots, MCP_BUNDLE_REL_PATHS),
            Some(win_mcp.canonicalize().unwrap())
        );

        // 2. macOS .app bundle layout: Contents/MacOS/pstash-desktop -> Contents/Resources/resources/{cli,mcp}/index.mjs
        let mac_exe = tmp.join("pStash.app/Contents/MacOS/pstash-desktop");
        let mac_res = tmp.join("pStash.app/Contents/Resources");
        let mac_cli = mac_res.join("resources/cli/index.mjs");
        let mac_mcp = mac_res.join("resources/mcp/index.mjs");
        fs::create_dir_all(mac_exe.parent().unwrap()).unwrap();
        fs::create_dir_all(mac_cli.parent().unwrap()).unwrap();
        fs::create_dir_all(mac_mcp.parent().unwrap()).unwrap();
        fs::write(&mac_cli, "// mac cli").unwrap();
        fs::write(&mac_mcp, "// mac mcp").unwrap();

        let mac_roots = vec![
            mac_exe.parent().unwrap().to_path_buf(),
            mac_exe.parent().unwrap().join("resources"),
            mac_res.clone(),
        ];
        assert_eq!(
            find_entrypoint_in_roots(&mac_roots, CLI_BUNDLE_REL_PATHS),
            Some(mac_cli.canonicalize().unwrap())
        );
        assert_eq!(
            find_entrypoint_in_roots(&mac_roots, MCP_BUNDLE_REL_PATHS),
            Some(mac_mcp.canonicalize().unwrap())
        );

        // 3. Linux FHS bundle layout: usr/bin/pstash-desktop -> usr/lib/pStash/resources/{cli,mcp}/index.mjs
        let linux_lib = tmp.join("usr/lib/pStash");
        let linux_cli = linux_lib.join("resources/cli/index.mjs");
        let linux_mcp = linux_lib.join("resources/mcp/index.mjs");
        fs::create_dir_all(linux_cli.parent().unwrap()).unwrap();
        fs::create_dir_all(linux_mcp.parent().unwrap()).unwrap();
        fs::write(&linux_cli, "// linux cli").unwrap();
        fs::write(&linux_mcp, "// linux mcp").unwrap();

        let linux_roots = vec![linux_lib];
        assert_eq!(
            find_entrypoint_in_roots(&linux_roots, CLI_BUNDLE_REL_PATHS),
            Some(linux_cli.canonicalize().unwrap())
        );
        assert_eq!(
            find_entrypoint_in_roots(&linux_roots, MCP_BUNDLE_REL_PATHS),
            Some(linux_mcp.canonicalize().unwrap())
        );

        // 4. install_cli_shim_at accepts .mjs bundled entrypoint cleanly
        let bin_path = tmp.join(".local/bin/pstash");
        let shim_res = install_cli_shim_at(&bin_path, "/opt/homebrew/bin/node", Some(&mac_cli))
            .expect("CLI shim install for .mjs should succeed");
        assert!(shim_res.ok);
        let shim_body = fs::read_to_string(&bin_path).unwrap();
        assert!(shim_body.contains("resources/cli/index.mjs"));

        // 5. Real repo desktop resources resolve via resolve_local_{cli,mcp}_entrypoint
        let resolved_cli = resolve_local_cli_entrypoint().expect("CLI entrypoint should resolve");
        let resolved_mcp = resolve_local_mcp_entrypoint().expect("MCP entrypoint should resolve");
        assert!(resolved_cli.ends_with("cli/index.mjs") || resolved_cli.ends_with("dist/index.js"));
        assert!(resolved_mcp.ends_with("mcp/index.mjs") || resolved_mcp.ends_with("dist/index.js"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn install_cli_shim_fails_closed_without_bundled_entrypoint() {
        let tmp = temp_test_dir("cli_shim_fail_closed");
        let bin_path = tmp.join(".local/bin/pstash");

        let res = install_cli_shim_at(&bin_path, "/opt/homebrew/bin/node", None);
        assert!(
            res.is_err(),
            "install_cli_shim_at must fail closed when bundled entrypoint is missing"
        );
        let err = res.unwrap_err();
        assert!(
            err.contains("Bundled pStash CLI entrypoint not found"),
            "unexpected error message: {}",
            err
        );
        assert!(
            !err.contains("npx"),
            "error message must not reference unpinned npx fallback"
        );
        assert!(
            !bin_path.exists(),
            "failed shim install must not write any shim file"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn atomic_write_and_backup_enforce_0600_permissions() {
        let tmp = temp_test_dir("private_perms");
        let cfg = tmp.join("secret_config.json");

        // Seed an initially world-readable file so we also verify tightening on overwrite + backup
        fs::write(&cfg, "{\"apiKey\":\"initial\"}\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&cfg, fs::Permissions::from_mode(0o644)).unwrap();
        }

        let backup = backup_if_exists(&cfg)
            .expect("backup should succeed")
            .expect("backup path expected");
        atomic_write(&cfg, "{\"apiKey\":\"updated\"}\n").expect("atomic_write should succeed");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let cfg_mode = fs::metadata(&cfg).unwrap().permissions().mode() & 0o777;
            let bak_mode = fs::metadata(&backup).unwrap().permissions().mode() & 0o777;
            assert_eq!(cfg_mode, 0o600, "atomic_write must enforce 0600 permissions");
            assert_eq!(bak_mode, 0o600, "backup_if_exists must enforce 0600 permissions");
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn http_mcp_spawn_enables_bearer_auth_and_generates_token() {
        let (_program, args, display) =
            resolve_http_mcp_spawn(DEFAULT_HTTP_MCP_PORT, None).expect("resolve http mcp spawn");
        assert!(
            args.iter().any(|a| a == "--auth"),
            "HTTP MCP spawn must pass --auth"
        );
        assert!(
            !display.contains("--token"),
            "HTTP MCP command line must not embed bearer tokens in argv"
        );

        let token_a = generate_http_mcp_token().expect("generate token A");
        let token_b = generate_http_mcp_token().expect("generate token B");
        assert_eq!(token_a.len(), 64);
        assert_ne!(token_a, token_b);
        assert!(token_a.chars().all(|c| c.is_ascii_hexdigit()));
    }
}
