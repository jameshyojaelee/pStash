pub mod agent_setup;
pub mod crispr_offtarget;
pub mod deep_link;
pub mod fs_export;
pub mod fs_vault;
pub mod integrations;
pub mod mcp_bridge;
pub mod migration_probe;
pub mod oauth;
pub mod pty_terminal;
pub mod updater;

use agent_setup::HttpMcpManager;
use deep_link::{collect_cli_deep_links, PendingDeepLinks};
use fs_vault::ApprovedVaultScope;
use mcp_bridge::{BridgeState, DEFAULT_WS_BRIDGE_PORT};
use migration_probe::ApprovedReadScope;
use pty_terminal::PtyManager;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

static STRICT_OFFLINE_TMP_SEQ: AtomicU64 = AtomicU64::new(1);
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_deep_link::DeepLinkExt;

/// Process-wide native Strict Offline gate synced with the frontend and persisted in `~/.pstash/strict-offline.json`.
#[derive(Clone)]
pub struct StrictOfflineState {
    enabled: Arc<AtomicBool>,
    persist_path: Option<PathBuf>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PersistedStrictOffline {
    enabled: bool,
}

impl Default for StrictOfflineState {
    fn default() -> Self {
        Self::with_initial(false)
    }
}

impl StrictOfflineState {
    pub fn with_initial(enabled: bool) -> Self {
        Self {
            enabled: Arc::new(AtomicBool::new(enabled)),
            persist_path: None,
        }
    }

    pub fn with_persist_path(path: PathBuf) -> Self {
        let initial = Self::read_persisted(&path).unwrap_or(false);
        Self {
            enabled: Arc::new(AtomicBool::new(initial)),
            persist_path: Some(path),
        }
    }

    pub fn load_default() -> Self {
        match dirs::home_dir().map(|h| h.join(".pstash").join("strict-offline.json")) {
            Some(path) => Self::with_persist_path(path),
            None => Self::with_initial(false),
        }
    }

    fn read_persisted(path: &Path) -> Option<bool> {
        if let Some(parent) = path.parent() {
            let pmeta = fs::symlink_metadata(parent).ok()?;
            if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
                return None;
            }
        }
        let meta = fs::symlink_metadata(path).ok()?;
        if !meta.file_type().is_file() || meta.file_type().is_symlink() || meta.len() > 4096 {
            return None;
        }
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            #[cfg(any(target_os = "macos", target_os = "ios"))]
            opts.custom_flags(0x0100 | 0x0004); // O_NOFOLLOW | O_NONBLOCK
            #[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "x86", target_arch = "riscv64")))]
            opts.custom_flags(0x20000 | 0x0800);
            #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
            opts.custom_flags(0x8000 | 0x0800);
        }
        let f = opts.open(path).ok()?;
        let fmeta = f.metadata().ok()?;
        if !fmeta.is_file() || fmeta.len() > 4096 {
            return None;
        }
        let mut buf = Vec::new();
        f.take(4097).read_to_end(&mut buf).ok()?;
        if buf.len() > 4096 {
            return None;
        }
        let raw = std::str::from_utf8(&buf).ok()?;
        let parsed: PersistedStrictOffline = serde_json::from_str(raw).ok()?;
        Some(parsed.enabled)
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::SeqCst)
    }

    pub fn set(&self, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
    }

    pub fn set_and_persist(&self, enabled: bool) -> Result<bool, String> {
        if let Some(ref path) = self.persist_path {
            if let Ok(meta) = fs::symlink_metadata(path) {
                if !meta.file_type().is_file() || meta.file_type().is_symlink() {
                    return Err(format!(
                        "Refusing to overwrite non-regular strict-offline state file {}",
                        path.display()
                    ));
                }
            }
            if let Some(parent) = path.parent() {
                if let Ok(pmeta) = fs::symlink_metadata(parent) {
                    if pmeta.file_type().is_symlink() || !pmeta.is_dir() {
                        return Err(format!(
                            "Refusing to write strict-offline state inside symlinked or non-directory parent {}",
                            parent.display()
                        ));
                    }
                } else {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::DirBuilderExt;
                        let mut builder = fs::DirBuilder::new();
                        builder.recursive(true).mode(0o700);
                        builder.create(parent).map_err(|e| {
                            format!("Failed creating {}: {}", parent.display(), e)
                        })?;
                    }
                    #[cfg(not(unix))]
                    {
                        fs::create_dir_all(parent).map_err(|e| {
                            format!("Failed creating {}: {}", parent.display(), e)
                        })?;
                    }
                }
                let seq = STRICT_OFFLINE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
                let tmp = parent.join(format!(
                    ".strict-offline.json.tmp.{}.{}",
                    std::process::id(),
                    seq
                ));
                let payload = format!(
                    "{}\n",
                    serde_json::to_string(&PersistedStrictOffline { enabled })
                        .unwrap_or_else(|_| format!("{{\"enabled\":{}}}", enabled))
                );
                let write_res: Result<(), String> = (|| {
                    let mut opts = fs::OpenOptions::new();
                    opts.write(true).create_new(true);
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::OpenOptionsExt;
                        opts.mode(0o600);
                    }
                    let mut f = opts.open(&tmp).map_err(|e| e.to_string())?;
                    f.write_all(payload.as_bytes()).map_err(|e| e.to_string())?;
                    f.sync_all().map_err(|e| e.to_string())?;
                    Ok(())
                })();
                if let Err(e) = write_res {
                    let _ = fs::remove_file(&tmp);
                    return Err(format!("Failed writing strict-offline preference: {}", e));
                }
                fs_vault::atomic_replace_file(&tmp, path)?;
            }
        }
        // Only mutate live in-memory strict-offline state AFTER persistence succeeds (P1-PS-5)
        self.set(enabled);
        Ok(enabled)
    }

    pub fn require_online(&self, action: &str) -> Result<(), String> {
        if self.is_enabled() {
            return Err(format!(
                "Strict offline mode is on. Blocked {}: Change it in Settings -> General to connect.",
                action
            ));
        }
        Ok(())
    }
}

#[tauri::command]
fn get_strict_offline(state: State<'_, StrictOfflineState>) -> bool {
    state.is_enabled()
}

#[tauri::command]
fn set_strict_offline(
    state: State<'_, StrictOfflineState>,
    enabled: bool,
) -> Result<bool, String> {
    let res = state.set_and_persist(enabled)?;
    if enabled {
        let _ = oauth::oauth_pkce_cancel();
    }
    Ok(res)
}

const SUPPORTED_OPEN_EXTS: &[&str] = &[
    "dna", "rna", "prot", "ftrs", "gb", "gbk", "genbank", "gp", "gbff", "ape", "ma4", "pa4",
    "fa", "fasta", "fna", "fas", "faa", "embl", "emb", "dat", "uniprot", "swiss", "gff", "gff3",
    "ab1", "abi", "abd", "abf", "fsa", "scf", "ztr", "fastq", "fq", "gz", "bgz", "bgzf", "xdna",
    "geneious", "sbol", "gcg", "aln", "clustal", "seq", "txt", "csv", "tsv", "zip", "xml",
    "json", "pstash", "sbd", "clc", "cx5", "cm5", "mv", "mvn", "cow", "alf",
];

#[derive(Default)]
pub struct PendingOpenFiles(Mutex<Vec<String>>);

impl PendingOpenFiles {
    fn push_paths(&self, paths: Vec<String>) {
        if paths.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.0.lock() {
            for p in paths {
                if !guard.contains(&p) {
                    guard.push(p);
                }
            }
        }
    }

    fn drain(&self) -> Vec<String> {
        self.0
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default()
    }
}

/// Returns and clears any file paths passed via OS file associations or CLI argv at startup.
#[tauri::command]
fn get_pending_open_files(state: State<'_, PendingOpenFiles>) -> Vec<String> {
    state.drain()
}

fn is_supported_open_file(path: &std::path::Path) -> bool {
    if !path.is_file() {
        return false;
    }
    let lower = path.to_string_lossy().to_lowercase();
    if lower.ends_with(".pstash.json") || lower.ends_with(".fastq.gz") || lower.ends_with(".fq.gz") {
        return true;
    }
    path.extension()
        .map(|ext| SUPPORTED_OPEN_EXTS.contains(&ext.to_string_lossy().to_lowercase().as_str()))
        .unwrap_or(false)
}

fn collect_cli_open_files() -> Vec<String> {
    std::env::args()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(PathBuf::from)
        .filter(|p| is_supported_open_file(p))
        .map(|p| {
            p.canonicalize()
                .unwrap_or(p)
                .to_string_lossy()
                .into_owned()
        })
        .collect()
}

fn apply_native_vibrancy(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "macos")]
    {
        use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};
        // Native translucent macOS window vibrancy matching Sidebar / UnderWindowBackground
        let _ = apply_vibrancy(window, NSVisualEffectMaterial::UnderWindowBackground, None, None);
    }

    #[cfg(target_os = "windows")]
    {
        use window_vibrancy::{apply_acrylic, apply_mica};
        if apply_mica(window, None).is_err() {
            let _ = apply_acrylic(window, Some((18, 21, 30, 215)));
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        // No native vibrancy on Linux; the window renders opaque.
        let _ = window;
    }
}

fn build_native_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let new_construct = MenuItem::with_id(app, "file.new", "New Construct", true, Some("CmdOrCtrl+N"))?;
    let open_file = MenuItem::with_id(app, "file.open", "Open Sequence File…", true, Some("CmdOrCtrl+O"))?;
    let open_vault = MenuItem::with_id(app, "file.open_vault", "Open Vault Folder…", true, Some("CmdOrCtrl+Shift+O"))?;
    let migrate_setup = MenuItem::with_id(app, "file.migrate", "Migrate from SnapGene / Benchling / ApE…", true, None::<&str>)?;

    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &new_construct,
            &open_file,
            &open_vault,
            &PredefinedMenuItem::separator(app)?,
            &migrate_setup,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, None)?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let cmd_palette = MenuItem::with_id(app, "view.command_palette", "Command Palette…", true, Some("CmdOrCtrl+K"))?;
    let toggle_split = MenuItem::with_id(app, "view.split", "Toggle Split View", true, Some("CmdOrCtrl+E"))?;
    let toggle_console = MenuItem::with_id(app, "view.terminal", "Toggle Bio Console / Shell PTY", true, Some("Ctrl+`"))?;
    let toggle_sidebar = MenuItem::with_id(app, "view.sidebar", "Toggle Vault Sidebar", true, Some("CmdOrCtrl+B"))?;

    let view_menu = Submenu::with_items(
        app,
        "View",
        true,
        &[
            &cmd_palette,
            &PredefinedMenuItem::separator(app)?,
            &toggle_split,
            &toggle_sidebar,
            &toggle_console,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::fullscreen(app, None)?,
        ],
    )?;

    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::maximize(app, None)?,
        ],
    )?;

    #[cfg(target_os = "macos")]
    {
        let app_menu = Submenu::with_items(
            app,
            "pStash",
            true,
            &[
                &PredefinedMenuItem::about(app, None, None)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::hide(app, None)?,
                &PredefinedMenuItem::hide_others(app, None)?,
                &PredefinedMenuItem::show_all(app, None)?,
                &PredefinedMenuItem::separator(app)?,
                &PredefinedMenuItem::quit(app, None)?,
            ],
        )?;
        Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu])
    }

    #[cfg(not(target_os = "macos"))]
    {
        Menu::with_items(app, &[&file_menu, &edit_menu, &view_menu, &window_menu])
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let ws_port = std::env::var("PSTASH_WS_PORT")
        .ok()
        .and_then(|v| v.parse::<u16>().ok())
        .unwrap_or(DEFAULT_WS_BRIDGE_PORT);

    let bridge_state = Arc::new(BridgeState::new(ws_port));
    let bridge_for_setup = Arc::clone(&bridge_state);
    let cli_files = collect_cli_open_files();
    let cli_deep_links = collect_cli_deep_links();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(PtyManager::new())
        .manage(HttpMcpManager::new())
        .manage(fs_export::ApprovedExportDir::new())
        .manage(ApprovedVaultScope::new())
        .manage(ApprovedReadScope::new())
        .manage(StrictOfflineState::load_default())
        .manage(integrations::IntegrationHttpClient::new())
        .manage(bridge_state)
        .manage(PendingOpenFiles::default())
        .manage(PendingDeepLinks::default())
        .setup(move |app| {
            // Attach native menu bar
            if let Ok(menu) = build_native_menu(app.handle()) {
                let _ = app.set_menu(menu);
            }

            app.on_menu_event(|app_handle, event| {
                let id = event.id().as_ref();
                let _ = app_handle.emit("pstash://menu", id);
            });

            // Apply native macOS vibrancy or Windows Mica/Acrylic
            if let Some(window) = app.get_webview_window("main") {
                apply_native_vibrancy(&window);
            }

            // Start local loopback WebSocket bridge (ws://127.0.0.1:47821)
            mcp_bridge::start_ws_bridge(app.handle().clone(), bridge_for_setup);

            // Queue & emit any CLI argv files passed on launch
            if !cli_files.is_empty() {
                app.state::<ApprovedReadScope>().approve_paths(&cli_files);
                app.state::<PendingOpenFiles>().push_paths(cli_files.clone());
                let _ = app.emit("pstash://open-files", &cli_files);
            }

            // Register protocol schemes in dev/Linux mode and wire pstash:// deep-link listener
            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                let _ = app.deep_link().register_all();
            }

            if !cli_deep_links.is_empty() {
                deep_link::handle_incoming_deep_links(app.handle(), cli_deep_links);
            }

            if let Ok(Some(current_urls)) = app.deep_link().get_current() {
                let urls: Vec<String> = current_urls.into_iter().map(|u| u.to_string()).collect();
                deep_link::handle_incoming_deep_links(app.handle(), urls);
            }

            let app_handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                let urls: Vec<String> = event.urls().into_iter().map(|u| u.to_string()).collect();
                deep_link::handle_incoming_deep_links(&app_handle, urls);
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_pending_open_files,
            get_strict_offline,
            set_strict_offline,
            deep_link::get_pending_deep_links,
            fs_export::export_pick_folder,
            fs_export::export_clear_default_folder,
            fs_export::export_save_file,
            fs_vault::vault_pick_folder,
            fs_vault::vault_read_dir,
            fs_vault::vault_read_file,
            fs_vault::vault_write_file,
            fs_vault::vault_delete_file,
            migration_probe::probe_local_setups,
            migration_probe::probe_legacy_apps,
            migration_probe::read_migration_files,
            mcp_bridge::get_bridge_status,
            mcp_bridge::ws_bridge_status,
            mcp_bridge::ws_bridge_broadcast,
            pty_terminal::pty_spawn,
            pty_terminal::pty_write,
            pty_terminal::pty_resize,
            pty_terminal::pty_kill,
            agent_setup::detect_agent_clients,
            agent_setup::install_agent_mcp,
            agent_setup::install_cli_in_path,
            agent_setup::get_http_mcp_status,
            agent_setup::start_http_mcp_server,
            agent_setup::stop_http_mcp_server,
            crispr_offtarget::crispr_list_genomes,
            crispr_offtarget::crispr_build_genome_index,
            crispr_offtarget::crispr_search_offtargets,
            crispr_offtarget::crispr_pick_genome_file,
            integrations::api_proxy_request,
            integrations::run_claude_cli_prompt,
            integrations::detect_google_drive_folders,
            integrations::write_local_drive_files,
            oauth::oauth_pkce_login,
            oauth::oauth_pkce_cancel,
            updater::check_for_updates,
            updater::open_release_url,
            updater::install_signed_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building pStash desktop application");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Opened { urls } => {
            let mut paths: Vec<String> = Vec::new();
            let mut deep_links: Vec<String> = Vec::new();
            for url in urls {
                if url.scheme().eq_ignore_ascii_case("pstash") {
                    deep_links.push(url.to_string());
                } else if let Ok(path) = url.to_file_path() {
                    if is_supported_open_file(&path) {
                        paths.push(path.to_string_lossy().into_owned());
                    }
                }
            }
            if !paths.is_empty() {
                app_handle.state::<ApprovedReadScope>().approve_paths(&paths);
                app_handle.state::<PendingOpenFiles>().push_paths(paths.clone());
                let _ = app_handle.emit("pstash://open-files", &paths);
                if let Some(window) = app_handle.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            if !deep_links.is_empty() {
                deep_link::handle_incoming_deep_links(app_handle, deep_links);
            }
        }
        tauri::RunEvent::Exit => {
            app_handle.state::<PtyManager>().kill_all();
            app_handle.state::<HttpMcpManager>().stop();
            mcp_bridge::remove_own_ws_bridge_file();
        }
        _ => {}
    });
}

#[cfg(test)]
mod loop10_strict_offline_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_DIR_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TempTestDir(PathBuf);
    impl TempTestDir {
        fn new() -> Self {
            let seq = TEST_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "pstash-loop10-offline-test-{}-{}",
                std::process::id(),
                seq
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempTestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn strict_offline_state_persists_atomically_and_rejects_symlink_parent_or_non_regular_file() {
        let tmp = TempTestDir::new();
        let cfg_dir = tmp.path().join(".pstash");
        let cfg_path = cfg_dir.join("strict-offline.json");

        let state = StrictOfflineState::with_persist_path(cfg_path.clone());
        assert!(!state.is_enabled());
        state.set_and_persist(true).unwrap();
        assert!(state.is_enabled());

        let reloaded = StrictOfflineState::with_persist_path(cfg_path.clone());
        assert!(reloaded.is_enabled());

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let dir_mode = fs::metadata(&cfg_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);

            // Symlinked parent directory must be refused on both read and write AND leave in-memory state unchanged
            let outside = TempTestDir::new();
            fs::write(outside.path().join("strict-offline.json"), "{\"enabled\":true}\n").unwrap();
            let sym_parent = tmp.path().join(".pstash-sym");
            symlink(outside.path(), &sym_parent).unwrap();
            let sym_state = StrictOfflineState::with_persist_path(sym_parent.join("strict-offline.json"));
            assert!(!sym_state.is_enabled());
            assert!(sym_state.set_and_persist(true).is_err());
            assert!(!sym_state.is_enabled(), "failed set_and_persist(true) must not mutate in-memory state");

            // Directory masquerading as strict-offline.json must be refused AND not disable strict-offline in memory
            let dir_as_file = tmp.path().join(".pstash-dirfile").join("strict-offline.json");
            fs::create_dir_all(&dir_as_file).unwrap();
            let bad_state = StrictOfflineState::with_persist_path(dir_as_file);
            bad_state.set(true);
            assert!(bad_state.set_and_persist(false).is_err());
            assert!(bad_state.is_enabled(), "failed set_and_persist(false) must not disable strict-offline in memory");

            // P1-PS-5: write_local_drive_files_checked must be hard-blocked when StrictOfflineState is enabled
            let blocked_res = integrations::write_local_drive_files_checked(
                &bad_state,
                tmp.path().display().to_string(),
                None,
                vec![],
            );
            assert!(blocked_res.is_err());
            assert!(blocked_res.unwrap_err().contains("Strict offline mode is on"));
        }
    }
}
