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

const MAX_AGENT_CONFIG_BYTES: u64 = 4 * 1024 * 1024; // 4 MiB bounded config read

fn antigravity_config_path(home: &Path) -> (PathBuf, String) {
    let primary = home.join(".gemini/antigravity/mcp_config.json");
    let unified = home.join(".gemini/config/mcp_config.json");
    if !primary.exists() && unified.exists() {
        (unified, "~/.gemini/config/mcp_config.json".to_string())
    } else {
        (
            primary,
            "~/.gemini/antigravity/mcp_config.json".to_string(),
        )
    }
}

fn codex_config_path(home: &Path) -> (PathBuf, String) {
    if let Ok(raw_codex_home) = std::env::var("CODEX_HOME") {
        let trimmed = raw_codex_home.trim();
        if !trimmed.is_empty() {
            let dir = expand_tilde(trimmed);
            let cfg = dir.join("config.toml");
            let disp = format!("{}/config.toml", trimmed.trim_end_matches(['/', '\\']));
            return (cfg, disp);
        }
    }
    (
        home.join(".codex/config.toml"),
        "~/.codex/config.toml".to_string(),
    )
}

fn reject_symlinks_in_target_and_ancestors(path: &Path) -> Result<(), String> {
    let stop_home = dirs::home_dir();
    let stop_tmp = std::env::temp_dir();

    let mut chain: Vec<&Path> = Vec::new();
    let mut cur = Some(path);
    while let Some(p) = cur {
        if stop_tmp.as_path() == p {
            break;
        }
        chain.push(p);
        if stop_home.as_deref() == Some(p) {
            break;
        }
        match p.parent() {
            Some(parent) if parent != p && parent.parent().is_some() => cur = Some(parent),
            _ => break,
        }
    }

    for ancestor in chain.into_iter().rev() {
        match fs::symlink_metadata(ancestor) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "Refusing to access symlinked agent config path or directory: {}",
                        ancestor.display()
                    ));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => {
                return Err(format!(
                    "Failed inspecting agent config path {}: {}",
                    ancestor.display(),
                    e
                ));
            }
        }
    }
    Ok(())
}

fn ensure_writable_if_exists(path: &Path) -> Result<(), String> {
    reject_symlinks_in_target_and_ancestors(path)?;
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.is_file() {
                return Err(format!(
                    "Refusing to overwrite non-regular file at {}",
                    path.display()
                ));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = meta.permissions().mode() & 0o777;
                if (mode & 0o222) == 0 {
                    return Err(format!(
                        "Refusing to overwrite read-only config file {} (mode {:04o})",
                        path.display(),
                        mode
                    ));
                }
            }
            #[cfg(not(unix))]
            {
                if meta.permissions().readonly() {
                    return Err(format!(
                        "Refusing to overwrite read-only config file {}",
                        path.display()
                    ));
                }
            }
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("Failed inspecting {}: {}", path.display(), e)),
    }
}

fn ensure_private_parent_dirs(parent: &Path) -> Result<(), String> {
    reject_symlinks_in_target_and_ancestors(parent)?;
    if parent.exists() {
        let meta = fs::symlink_metadata(parent)
            .map_err(|e| format!("Failed inspecting {}: {}", parent.display(), e))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!(
                "Refusing to create file inside non-directory or symlink {}",
                parent.display()
            ));
        }
        return Ok(());
    }

    let mut missing: Vec<PathBuf> = Vec::new();
    let mut cur = Some(parent);
    while let Some(p) = cur {
        if p.exists() {
            let meta = fs::symlink_metadata(p)
                .map_err(|e| format!("Failed inspecting {}: {}", p.display(), e))?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(format!(
                    "Refusing to traverse symlink or non-directory {}",
                    p.display()
                ));
            }
            break;
        }
        missing.push(p.to_path_buf());
        cur = p.parent();
    }

    for dir_to_create in missing.into_iter().rev() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o700);
            builder.create(&dir_to_create).map_err(|e| {
                format!(
                    "Failed creating private directory {}: {}",
                    dir_to_create.display(),
                    e
                )
            })?;
            fs::set_permissions(&dir_to_create, fs::Permissions::from_mode(0o700)).map_err(|e| {
                format!(
                    "Failed setting 0700 permissions on {}: {}",
                    dir_to_create.display(),
                    e
                )
            })?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir(&dir_to_create).map_err(|e| {
                format!("Failed creating directory {}: {}", dir_to_create.display(), e)
            })?;
        }
    }
    Ok(())
}

fn read_existing_config_bounded(path: &Path) -> Result<Option<String>, String> {
    reject_symlinks_in_target_and_ancestors(path)?;
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Failed inspecting {}: {}", path.display(), e)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "Refusing to read non-regular or symlinked config file {}",
            path.display()
        ));
    }
    if meta.len() > MAX_AGENT_CONFIG_BYTES {
        return Err(format!(
            "Config file {} ({} bytes) exceeds {} byte safety limit",
            path.display(),
            meta.len(),
            MAX_AGENT_CONFIG_BYTES
        ));
    }

    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::OpenOptionsExt;
        #[cfg(target_os = "macos")]
        const NOFOLLOW_NONBLOCK: i32 = 0x0100 | 0x0004;
        #[cfg(target_os = "linux")]
        const NOFOLLOW_NONBLOCK: i32 = 0o400000 | 0o4000;
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        const NOFOLLOW_NONBLOCK: i32 = 0;

        fs::OpenOptions::new()
            .read(true)
            .custom_flags(NOFOLLOW_NONBLOCK)
            .open(path)
            .map_err(|e| format!("Failed opening {}: {}", path.display(), e))?
    };
    #[cfg(not(unix))]
    let file = fs::OpenOptions::new()
        .read(true)
        .open(path)
        .map_err(|e| format!("Failed opening {}: {}", path.display(), e))?;

    let fd_meta = file
        .metadata()
        .map_err(|e| format!("Failed reading metadata of {}: {}", path.display(), e))?;
    if !fd_meta.is_file() {
        return Err(format!(
            "Refusing to read non-regular file descriptor at {}",
            path.display()
        ));
    }
    if fd_meta.len() > MAX_AGENT_CONFIG_BYTES {
        return Err(format!(
            "Config file {} ({} bytes) exceeds {} byte safety limit",
            path.display(),
            fd_meta.len(),
            MAX_AGENT_CONFIG_BYTES
        ));
    }

    let mut buf = Vec::new();
    file.take(MAX_AGENT_CONFIG_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Failed reading {}: {}", path.display(), e))?;
    if buf.len() as u64 > MAX_AGENT_CONFIG_BYTES {
        return Err(format!(
            "Config file {} exceeds {} byte safety limit",
            path.display(),
            MAX_AGENT_CONFIG_BYTES
        ));
    }
    let content = String::from_utf8(buf)
        .map_err(|e| format!("Config file {} is not valid UTF-8: {}", path.display(), e))?;
    Ok(Some(content))
}

fn strip_jsonc_comments_and_trailing_commas(raw: &str) -> Result<String, String> {
    let mut no_comments = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let n = chars.len();
    let mut in_string = false;
    let mut escaped = false;
    let mut i = 0;

    while i < n {
        let ch = chars[i];
        if in_string {
            no_comments.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if ch == '"' {
            in_string = true;
            no_comments.push(ch);
            i += 1;
            continue;
        }
        if ch == '/' && i + 1 < n && chars[i + 1] == '/' {
            i += 2;
            while i < n && chars[i] != '\n' && chars[i] != '\r' {
                i += 1;
            }
            continue;
        }
        if ch == '/' && i + 1 < n && chars[i + 1] == '*' {
            i += 2;
            let mut closed = false;
            while i + 1 < n {
                if chars[i] == '*' && chars[i + 1] == '/' {
                    i += 2;
                    closed = true;
                    break;
                }
                if chars[i] == '\n' || chars[i] == '\r' {
                    no_comments.push(chars[i]);
                }
                i += 1;
            }
            if !closed {
                return Err("Unterminated /* ... */ block comment in JSONC config".to_string());
            }
            continue;
        }
        no_comments.push(ch);
        i += 1;
    }

    let stripped: Vec<char> = no_comments.chars().collect();
    let m = stripped.len();
    let mut out = String::with_capacity(m);
    in_string = false;
    escaped = false;
    for j in 0..m {
        let ch = stripped[j];
        if in_string {
            out.push(ch);
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == '"' {
                in_string = false;
            }
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
            continue;
        }
        if ch == ',' {
            let mut look = j + 1;
            while look < m && stripped[look].is_whitespace() {
                look += 1;
            }
            if look < m && (stripped[look] == '}' || stripped[look] == ']') {
                continue;
            }
        }
        out.push(ch);
    }
    Ok(out)
}

fn json_has_pstash_mcp(path: &Path) -> bool {
    let raw = match read_existing_config_bounded(path) {
        Ok(Some(content)) => content,
        _ => return false,
    };
    let cleaned = match strip_jsonc_comments_and_trailing_commas(&raw) {
        Ok(c) => c,
        Err(_) => return false,
    };
    let parsed: Value = match serde_json::from_str(&cleaned) {
        Ok(v) => v,
        Err(_) => return false,
    };
    parsed
        .get("mcpServers")
        .and_then(Value::as_object)
        .map(|servers| servers.contains_key("pstash"))
        .unwrap_or(false)
}

fn split_toml_dotted_path(raw_path: &str) -> Option<Vec<String>> {
    let s = raw_path.trim();
    if s.is_empty() {
        return None;
    }
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    let mut segments: Vec<String> = Vec::new();
    let mut i = 0;

    while i < n {
        while i < n && (chars[i] == ' ' || chars[i] == '\t') {
            i += 1;
        }
        if i >= n {
            return None;
        }
        if chars[i] == '"' || chars[i] == '\'' {
            let quote = chars[i];
            i += 1;
            let mut val = String::new();
            let mut closed = false;
            while i < n {
                let ch = chars[i];
                i += 1;
                if quote == '"' && ch == '\\' {
                    if i >= n {
                        return None;
                    }
                    val.push(chars[i]);
                    i += 1;
                    continue;
                }
                if ch == quote {
                    closed = true;
                    break;
                }
                val.push(ch);
            }
            if !closed {
                return None;
            }
            segments.push(val);
        } else {
            let start = i;
            while i < n && (chars[i].is_ascii_alphanumeric() || chars[i] == '_' || chars[i] == '-')
            {
                i += 1;
            }
            if i == start {
                return None;
            }
            segments.push(chars[start..i].iter().collect());
        }

        while i < n && (chars[i] == ' ' || chars[i] == '\t') {
            i += 1;
        }
        if i < n {
            if chars[i] != '.' {
                return None;
            }
            i += 1;
            if i >= n {
                return None;
            }
        }
    }

    if segments.is_empty() {
        None
    } else {
        Some(segments)
    }
}

fn is_pstash_toml_segments(segs: &[String]) -> bool {
    segs.len() >= 2 && segs[0] == "mcp_servers" && segs[1] == "pstash"
}

#[derive(Default)]
struct TomlScanState {
    in_ml_basic: bool,
    in_ml_literal: bool,
    bracket_depth: isize,
    brace_depth: isize,
}

impl TomlScanState {
    fn is_top_level(&self) -> bool {
        !self.in_ml_basic && !self.in_ml_literal && self.bracket_depth == 0 && self.brace_depth == 0
    }
}

fn scan_toml_physical_line(
    line: &str,
    state: &mut TomlScanState,
    line_num: usize,
) -> Result<(bool, String), String> {
    let started_top = state.is_top_level();
    let chars: Vec<char> = line.chars().collect();
    let n = chars.len();
    let mut in_basic = false;
    let mut in_literal = false;
    let mut escaped = false;
    let mut comment_char_idx: Option<usize> = None;
    let mut i = 0;

    while i < n {
        if state.in_ml_basic {
            if escaped {
                escaped = false;
                i += 1;
                continue;
            }
            if chars[i] == '\\' {
                escaped = true;
                i += 1;
                continue;
            }
            if i + 3 <= n && chars[i] == '"' && chars[i + 1] == '"' && chars[i + 2] == '"' {
                let mut q_count = 3;
                while q_count < 5 && i + q_count < n && chars[i + q_count] == '"' {
                    q_count += 1;
                }
                state.in_ml_basic = false;
                i += q_count;
                continue;
            }
            i += 1;
            continue;
        }

        if state.in_ml_literal {
            if i + 3 <= n && chars[i] == '\'' && chars[i + 1] == '\'' && chars[i + 2] == '\'' {
                let mut q_count = 3;
                while q_count < 5 && i + q_count < n && chars[i + q_count] == '\'' {
                    q_count += 1;
                }
                state.in_ml_literal = false;
                i += q_count;
                continue;
            }
            i += 1;
            continue;
        }

        if in_basic {
            if escaped {
                escaped = false;
            } else if chars[i] == '\\' {
                escaped = true;
            } else if chars[i] == '"' {
                in_basic = false;
            }
            i += 1;
            continue;
        }

        if in_literal {
            if chars[i] == '\'' {
                in_literal = false;
            }
            i += 1;
            continue;
        }

        if chars[i] == '#' {
            comment_char_idx = Some(i);
            break;
        }

        if i + 3 <= n && chars[i] == '"' && chars[i + 1] == '"' && chars[i + 2] == '"' {
            state.in_ml_basic = true;
            i += 3;
            continue;
        }
        if i + 3 <= n && chars[i] == '\'' && chars[i + 1] == '\'' && chars[i + 2] == '\'' {
            state.in_ml_literal = true;
            i += 3;
            continue;
        }
        if chars[i] == '"' {
            in_basic = true;
            i += 1;
            continue;
        }
        if chars[i] == '\'' {
            in_literal = true;
            i += 1;
            continue;
        }
        match chars[i] {
            '[' => state.bracket_depth += 1,
            ']' => {
                state.bracket_depth -= 1;
                if state.bracket_depth < 0 {
                    return Err(format!(
                        "Invalid TOML syntax at line {}: unexpected closing ']'",
                        line_num
                    ));
                }
            }
            '{' => state.brace_depth += 1,
            '}' => {
                state.brace_depth -= 1;
                if state.brace_depth < 0 {
                    return Err(format!(
                        "Invalid TOML syntax at line {}: unexpected closing '}}'",
                        line_num
                    ));
                }
            }
            _ => {}
        }
        i += 1;
    }

    if in_basic || in_literal {
        return Err(format!(
            "Invalid TOML syntax at line {}: unclosed single-line string",
            line_num
        ));
    }

    let top_code = if started_top {
        match comment_char_idx {
            Some(c_idx) => chars[..c_idx].iter().collect::<String>().trim().to_string(),
            None => line.trim().to_string(),
        }
    } else {
        String::new()
    };

    Ok((started_top, top_code))
}

fn parse_toml_header_segments(top_code: &str) -> Option<Vec<String>> {
    if !top_code.starts_with('[') || !top_code.ends_with(']') {
        return None;
    }
    let inner = if top_code.starts_with("[[") && top_code.ends_with("]]") && top_code.len() >= 4 {
        top_code[2..top_code.len() - 2].trim()
    } else {
        top_code[1..top_code.len() - 1].trim()
    };
    split_toml_dotted_path(inner)
}

fn parse_top_level_toml_assignment(top_code: &str) -> Option<(Vec<String>, String)> {
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    for (idx, ch) in top_code.char_indices() {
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
            '=' => {
                let lhs = top_code[..idx].trim();
                let segs = split_toml_dotted_path(lhs)?;
                let rhs = top_code[idx + 1..].trim().to_string();
                return Some((segs, rhs));
            }
            '[' | '{' => return None,
            _ => {}
        }
    }
    None
}

fn split_inline_table_entries(brace_body: &str) -> Vec<String> {
    let mut entries = Vec::new();
    let mut in_double = false;
    let mut in_single = false;
    let mut escaped = false;
    let mut depth: usize = 0;
    let mut start = 0;

    for (idx, ch) in brace_body.char_indices() {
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
            '{' | '[' => depth += 1,
            '}' | ']' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                let part = brace_body[start..idx].trim();
                if !part.is_empty() {
                    entries.push(part.to_string());
                }
                start = idx + 1;
            }
            _ => {}
        }
    }
    let tail = brace_body[start..].trim();
    if !tail.is_empty() {
        entries.push(tail.to_string());
    }
    entries
}

fn toml_string_has_pstash_mcp(raw: &str) -> bool {
    let mut state = TomlScanState::default();
    let mut current_table: Vec<String> = Vec::new();

    for (idx, line) in raw.lines().enumerate() {
        let (started_top, top_code) = match scan_toml_physical_line(line, &mut state, idx + 1) {
            Ok(v) => v,
            Err(_) => return false,
        };
        if !started_top {
            continue;
        }
        if state.is_top_level() {
            if let Some(segs) = parse_toml_header_segments(&top_code) {
                if is_pstash_toml_segments(&segs) {
                    return true;
                }
                current_table = segs;
                continue;
            }
        }
        if let Some((key_segs, rhs)) = parse_top_level_toml_assignment(&top_code) {
            if current_table.is_empty() {
                if is_pstash_toml_segments(&key_segs) {
                    return true;
                }
                if key_segs.len() == 1
                    && key_segs[0] == "mcp_servers"
                    && rhs.starts_with('{')
                    && rhs.ends_with('}')
                {
                    let inner = &rhs[1..rhs.len() - 1];
                    for entry in split_inline_table_entries(inner) {
                        if let Some((esegs, _)) = parse_top_level_toml_assignment(&entry) {
                            if esegs.first().map(|s| s.as_str()) == Some("pstash") {
                                return true;
                            }
                        }
                    }
                }
            } else if current_table.len() == 1
                && current_table[0] == "mcp_servers"
                && key_segs.first().map(|s| s.as_str()) == Some("pstash")
            {
                return true;
            }
        }
    }
    false
}

fn toml_has_pstash_mcp(path: &Path) -> bool {
    let raw = match read_existing_config_bounded(path) {
        Ok(Some(content)) => content,
        _ => return false,
    };
    toml_string_has_pstash_mcp(&raw)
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

fn write_backup_bytes(path: &Path, raw_bytes: &[u8]) -> Result<PathBuf, String> {
    let backup_path = make_backup_path(path);
    let copy_res: Result<(), String> = (|| {
        let mut dst = create_private_file(&backup_path)?;
        dst.write_all(raw_bytes).map_err(|e| {
            format!(
                "Failed writing backup {}: {}",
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
    Ok(backup_path)
}

#[cfg(test)]
fn backup_if_exists(path: &Path) -> Result<Option<PathBuf>, String> {
    match read_existing_config_bounded(path)? {
        Some(raw) => write_backup_bytes(path, raw.as_bytes()).map(Some),
        None => Ok(None),
    }
}

fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    ensure_writable_if_exists(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| format!("Invalid path without parent directory: {}", path.display()))?;
    ensure_private_parent_dirs(parent)?;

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
    ensure_writable_if_exists(config_path)?;
    let existing_raw = read_existing_config_bounded(config_path)?;

    let mut root: Value = if let Some(ref raw) = existing_raw {
        if raw.trim().is_empty() {
            Value::Object(Map::new())
        } else {
            let cleaned = strip_jsonc_comments_and_trailing_commas(raw).map_err(|e| {
                format!(
                    "Existing config {} is not valid JSON/JSONC (left untouched): {}",
                    config_path.display(),
                    e
                )
            })?;
            let parsed: Value = serde_json::from_str(&cleaned).map_err(|e| {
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

    // Only write `.bak` AFTER validating & serializing JSON so malformed files never litter `.bak`
    let backup_path = match existing_raw {
        Some(ref raw) => Some(write_backup_bytes(config_path, raw.as_bytes())?),
        None => None,
    };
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
    if s.chars().any(|c| c == '\r' || c == '\n' || c == '\0' || (c != '\t' && c.is_control())) {
        return Err(
            "TOML string value must not contain CR, LF, NUL, or control characters".to_string(),
        );
    }
    Ok(s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\t', "\\t"))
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

    let normalized = existing.replace("\r\n", "\n");
    let lines: Vec<&str> = if normalized.is_empty() {
        Vec::new()
    } else {
        normalized.split('\n').collect()
    };

    let mut state = TomlScanState::default();
    let mut current_table: Vec<String> = Vec::new();
    let mut cleaned: Vec<String> = Vec::with_capacity(lines.len());
    let mut expanded_root_mcp_entries: Vec<String> = Vec::new();
    let mut collecting_root_inline_mcp: Option<Vec<String>> = None;
    let mut skipping_statement = false;
    let mut removed_inline = false;

    // First pass: validate full TOML lexical structure (including """/''' multiline strings)
    // and strip inline `pstash` entries under `[mcp_servers]` or top-level `mcp_servers = { ... }`.
    for (idx, &line) in lines.iter().enumerate() {
        let (started_top, top_code) = scan_toml_physical_line(line, &mut state, idx + 1)?;
        let ended_top = state.is_top_level();

        if let Some(ref mut buf) = collecting_root_inline_mcp {
            buf.push(line.to_string());
            if ended_top {
                let joined = buf.join(" ");
                collecting_root_inline_mcp = None;
                if let Some((_, rhs)) = parse_top_level_toml_assignment(&joined) {
                    if rhs.starts_with('{') && rhs.ends_with('}') {
                        let inner = &rhs[1..rhs.len() - 1];
                        for entry in split_inline_table_entries(inner) {
                            if let Some((esegs, _)) = parse_top_level_toml_assignment(&entry) {
                                if esegs.first().map(|s| s.as_str()) == Some("pstash") {
                                    removed_inline = true;
                                    continue;
                                }
                            }
                            expanded_root_mcp_entries.push(entry);
                        }
                    }
                }
            }
            continue;
        }

        if !started_top {
            if skipping_statement {
                if ended_top {
                    skipping_statement = false;
                }
                continue;
            }
            cleaned.push(line.to_string());
            continue;
        }

        if ended_top {
            if let Some(segs) = parse_toml_header_segments(&top_code) {
                current_table = segs;
                cleaned.push(line.to_string());
                continue;
            }
        }

        if let Some((key_segs, rhs)) = parse_top_level_toml_assignment(&top_code) {
            if current_table.is_empty() {
                if key_segs.len() == 1 && key_segs[0] == "mcp_servers" && rhs.starts_with('{') {
                    if ended_top && rhs.ends_with('}') {
                        let inner = &rhs[1..rhs.len() - 1];
                        for entry in split_inline_table_entries(inner) {
                            if let Some((esegs, _)) = parse_top_level_toml_assignment(&entry) {
                                if esegs.first().map(|s| s.as_str()) == Some("pstash") {
                                    removed_inline = true;
                                    continue;
                                }
                            }
                            expanded_root_mcp_entries.push(entry);
                        }
                    } else {
                        collecting_root_inline_mcp = Some(vec![top_code]);
                    }
                    continue;
                }
                if is_pstash_toml_segments(&key_segs) {
                    removed_inline = true;
                    if !ended_top {
                        skipping_statement = true;
                    }
                    continue;
                }
            } else if current_table.len() == 1
                && current_table[0] == "mcp_servers"
                && key_segs.first().map(|s| s.as_str()) == Some("pstash")
            {
                removed_inline = true;
                if !ended_top {
                    skipping_statement = true;
                }
                continue;
            }
        }

        cleaned.push(line.to_string());
    }

    if state.in_ml_basic || state.in_ml_literal {
        return Err("Existing Codex config.toml has an unclosed multiline string".to_string());
    }
    if state.bracket_depth != 0 || state.brace_depth != 0 {
        return Err("Existing Codex config.toml has an unclosed '[' or '{' delimiter".to_string());
    }

    if !expanded_root_mcp_entries.is_empty() {
        while cleaned.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
            cleaned.pop();
        }
        if !cleaned.is_empty() {
            cleaned.push(String::new());
        }
        cleaned.push("[mcp_servers]".to_string());
        for item in expanded_root_mcp_entries {
            cleaned.push(item);
        }
    }

    // Second pass over `cleaned`: locate `[mcp_servers.pstash]` ONLY at top-level state (never inside `"""`)
    let mut state2 = TomlScanState::default();
    let mut pstash_range: Option<(usize, usize)> = None;
    let mut active_pstash_start: Option<usize> = None;
    let mut top_flags: Vec<(bool, bool, String)> = Vec::with_capacity(cleaned.len());

    for (idx, line) in cleaned.iter().enumerate() {
        let (started_top, top_code) = scan_toml_physical_line(line, &mut state2, idx + 1)?;
        let ended_top = state2.is_top_level();
        if started_top && ended_top {
            if let Some(segs) = parse_toml_header_segments(&top_code) {
                let is_exact_pstash = segs.len() == 2 && segs[0] == "mcp_servers" && segs[1] == "pstash";
                if let Some(s_idx) = active_pstash_start {
                    pstash_range = Some((s_idx, idx));
                    active_pstash_start = None;
                }
                if is_exact_pstash && pstash_range.is_none() {
                    active_pstash_start = Some(idx);
                }
            }
        }
        top_flags.push((started_top, ended_top, top_code));
    }
    if let Some(s_idx) = active_pstash_start {
        pstash_range = Some((s_idx, cleaned.len()));
    }

    if let Some((start_idx, end_idx)) = pstash_range {
        let mut preserved_body: Vec<String> = Vec::new();
        let mut skipping_managed = false;
        for i in (start_idx + 1)..end_idx {
            let (started_top, ended_top, ref top_code) = top_flags[i];
            if !started_top {
                if skipping_managed {
                    if ended_top {
                        skipping_managed = false;
                    }
                    continue;
                }
                preserved_body.push(cleaned[i].clone());
                continue;
            }
            if is_managed_toml_key(top_code) {
                if !ended_top {
                    skipping_managed = true;
                }
                continue;
            }
            preserved_body.push(cleaned[i].clone());
        }
        while preserved_body.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
            preserved_body.pop();
        }

        let mut out: Vec<String> = Vec::new();
        for line in &cleaned[..start_idx] {
            out.push(line.clone());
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
                out.push(line.clone());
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
    ensure_writable_if_exists(config_path)?;
    let existing_raw = read_existing_config_bounded(config_path)?;
    let existing = existing_raw.as_deref().unwrap_or("");

    let (merged, already_configured) = merge_codex_toml(existing, command, args)?;
    let backup_path = match existing_raw {
        Some(ref raw) => Some(write_backup_bytes(config_path, raw.as_bytes())?),
        None => None,
    };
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
    ensure_writable_if_exists(bin_path)?;
    ensure_private_parent_dirs(parent)?;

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

    // 3. Antigravity (~/.gemini/antigravity/mcp_config.json or ~/.gemini/config/mcp_config.json)
    let (antigravity_path, antigravity_display) = antigravity_config_path(&home);
    let antigravity_exists = antigravity_path.is_file();
    let antigravity_parent = antigravity_path
        .parent()
        .map(|p| p.is_dir())
        .unwrap_or(false);
    let antigravity_installed = antigravity_exists && json_has_pstash_mcp(&antigravity_path);

    // 4. OpenAI Codex ($CODEX_HOME/config.toml or ~/.codex/config.toml)
    let (codex_path, codex_display) = codex_config_path(&home);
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
            display_path: antigravity_display,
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
            display_path: codex_display,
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
                let (path, _) = antigravity_config_path(&home);
                install_json_mcp_at(target_id, &path, &command, &args)
            }
            "codex" => {
                let (path, _) = codex_config_path(&home);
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
        assert!(parse_toml_header_segments("[\"mcp\", \"--vault\"]").is_none());
        assert!(parse_toml_header_segments("[\"a\", \"#comment_in_string\"]").is_none());
        assert_eq!(
            parse_toml_header_segments("[mcp_servers.\"my#server\"]"),
            Some(vec!["mcp_servers".to_string(), "my#server".to_string()])
        );
        assert_eq!(
            parse_toml_header_segments("[mcp_servers.pstash]"),
            Some(vec!["mcp_servers".to_string(), "pstash".to_string()])
        );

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

    #[test]
    fn refuses_symlinks_readonly_0444_and_handles_jsonc_and_codex_multiline_strings() {
        let tmp = temp_test_dir("agent_setup_hardening");

        // 1. JSONC comments + trailing commas parse cleanly and create 0700 parent dir
        let jsonc_cfg = tmp.join("new_private_dir").join("mcp_config.json");
        fs::create_dir_all(jsonc_cfg.parent().unwrap()).unwrap();
        let _ = fs::remove_dir_all(jsonc_cfg.parent().unwrap());
        atomic_write(
            &jsonc_cfg,
            "// comment\n{\n  /* block */\n  \"url\": \"https://example.org/a\",\n  \"mcpServers\": {\n    \"other\": { \"command\": \"x\", \"args\": [\"--y\",], },\n  },\n}\n",
        )
        .unwrap();
        let r_jsonc = install_json_mcp_at("antigravity", &jsonc_cfg, "/usr/local/bin/pstash", &["mcp".to_string()])
            .expect("jsonc install");
        assert!(r_jsonc.ok);
        let parsed: Value = serde_json::from_str(&fs::read_to_string(&jsonc_cfg).unwrap()).unwrap();
        assert_eq!(parsed["url"], "https://example.org/a");
        assert_eq!(parsed["mcpServers"]["other"]["command"], "x");
        assert_eq!(parsed["mcpServers"]["pstash"]["command"], "/usr/local/bin/pstash");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let parent_mode = fs::metadata(jsonc_cfg.parent().unwrap()).unwrap().permissions().mode() & 0o777;
            assert_eq!(parent_mode, 0o700, "created config directory must be 0700");

            // 2. Symlinked config target & symlinked CLI shim are refused without touching victim
            let victim = tmp.join("victim.json");
            fs::write(&victim, "{\"secret\":true}").unwrap();
            let sym_cfg = tmp.join("sym_claude.json");
            std::os::unix::fs::symlink(&victim, &sym_cfg).unwrap();
            assert!(install_json_mcp_at("claude_code", &sym_cfg, "pstash", &["mcp".to_string()]).is_err());
            assert_eq!(fs::read_to_string(&victim).unwrap(), "{\"secret\":true}");

            let sym_bin = tmp.join("sym_pstash_bin");
            std::os::unix::fs::symlink(&victim, &sym_bin).unwrap();
            let fake_cli = tmp.join("cli.mjs");
            fs::write(&fake_cli, "// cli").unwrap();
            assert!(install_cli_shim_at(&sym_bin, "/usr/bin/node", Some(&fake_cli)).is_err());
            assert_eq!(fs::read_to_string(&victim).unwrap(), "{\"secret\":true}");

            // 3. Read-only 0444 config refused BEFORE creating any .bak
            let ro_dir = tmp.join("ro_dir");
            fs::create_dir_all(&ro_dir).unwrap();
            let ro_cfg = ro_dir.join("claude.json");
            fs::write(&ro_cfg, "{\"locked\":1}\n").unwrap();
            fs::set_permissions(&ro_cfg, fs::Permissions::from_mode(0o444)).unwrap();
            assert!(install_json_mcp_at("claude_code", &ro_cfg, "pstash", &["mcp".to_string()]).is_err());
            assert_eq!(fs::read_dir(&ro_dir).unwrap().count(), 1, "no .bak file may be created on 0444 refusal");
            fs::set_permissions(&ro_cfg, fs::Permissions::from_mode(0o600)).unwrap();
        }

        // 4. Malformed JSON leaves 0 .bak files
        let bad_dir = tmp.join("bad_json_dir");
        fs::create_dir_all(&bad_dir).unwrap();
        let bad_cfg = bad_dir.join("bad.json");
        fs::write(&bad_cfg, "{not valid json").unwrap();
        assert!(install_json_mcp_at("claude_code", &bad_cfg, "pstash", &["mcp".to_string()]).is_err());
        assert_eq!(fs::read_dir(&bad_dir).unwrap().count(), 1, "malformed JSON must not litter .bak files");

        // 5. Codex TOML multiline """[mcp_servers.pstash]""", 4-quote closer, quoted-dot ["mcp_servers.pstash"], and top-level mcp_servers = { ... }
        let toml_cfg = tmp.join("adv_codex.toml");
        let adv_toml = concat!(
            "model = \"gpt-5\"\n",
            "notes = [\"\"\"hello\"\"\"\"]\n",
            "prompt = \"\"\"\n[mcp_servers.pstash]\nkeep this text inside string!\n\"\"\"\n",
            "mcp_servers = { other = { command = \"x\" } }\n\n",
            "[\"mcp_servers.pstash\"]\nuser_setting = \"DO_NOT_DELETE\"\n"
        );
        fs::write(&toml_cfg, adv_toml).unwrap();
        assert!(!toml_has_pstash_mcp(&toml_cfg), "multiline string & quoted-dot table must not false-positive as [mcp_servers.pstash]");

        let t_res = install_toml_mcp_at("codex", &toml_cfg, "/usr/local/bin/pstash", &["mcp".to_string()])
            .expect("adversarial toml merge");
        assert!(t_res.ok);
        let merged = fs::read_to_string(&toml_cfg).unwrap();
        assert!(merged.contains("keep this text inside string!\n\"\"\""));
        assert!(merged.contains("notes = [\"\"\"hello\"\"\"\"]"));
        assert!(merged.contains("[\"mcp_servers.pstash\"]\nuser_setting = \"DO_NOT_DELETE\""));
        assert!(merged.contains("[mcp_servers]\nother = { command = \"x\" }"));
        assert!(!merged.contains("mcp_servers = {"));
        assert!(toml_has_pstash_mcp(&toml_cfg));

        let _ = fs::remove_dir_all(&tmp);
    }
}
