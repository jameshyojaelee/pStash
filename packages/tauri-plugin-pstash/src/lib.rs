//! Decoupled Tauri v2 plugin (`plugin:pstash|*`) for pStash's Open Science Infra
//! iOS/iPadOS Studio Module.
//!
//! Provides mobile-safe native capabilities with zero desktop-only crates and rustls-only TLS:
//! - Hardened allowlisted CORS-free HTTP relay (`proxy::api_proxy_request`)
//! - Confined OSI Vault filesystem access (`vault::vault_*`)
//! - Pure-Rust whole-genome CRISPR `.pvgenome` indexer & off-target search (`crispr_offtarget::crispr_*`)
//! - Pending open-file queue and platform metadata (`get_pending_open_files`, `get_platform_info`)

pub mod crispr_offtarget;
pub mod proxy;
pub mod vault;

use serde::{Deserialize, Serialize};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Runtime, State};

/// Queue of file paths opened via OS file associations or forwarded by the host app.
#[derive(Default)]
pub struct PendingOpenFiles(Mutex<Vec<String>>);

impl PendingOpenFiles {
    /// Adds file paths to the queue, deduplicating already-queued entries while preserving order.
    pub fn push_paths(&self, paths: Vec<String>) {
        if paths.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.0.lock() {
            for p in paths {
                if !p.is_empty() && !guard.contains(&p) {
                    guard.push(p);
                }
            }
        }
    }

    /// Returns and clears all queued file paths.
    pub fn drain(&self) -> Vec<String> {
        self.0
            .lock()
            .map(|mut guard| std::mem::take(&mut *guard))
            .unwrap_or_default()
    }
}

/// Host helper to enqueue file paths for the pStash studio frontend to consume.
pub fn queue_pending_open_files<R: Runtime>(app: &AppHandle<R>, paths: Vec<String>) {
    if let Some(state) = app.try_state::<PendingOpenFiles>() {
        state.push_paths(paths);
    }
}

/// Returns and clears any file paths queued for pStash to open.
#[tauri::command]
fn get_pending_open_files(state: State<'_, PendingOpenFiles>) -> Vec<String> {
    state.drain()
}

/// Runtime platform metadata returned to the pStash frontend.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub platform: String,
    pub os: String,
    pub arch: String,
    pub plugin: String,
    pub version: String,
    pub is_mobile: bool,
}

fn build_platform_info() -> PlatformInfo {
    let os = std::env::consts::OS.to_string();
    let is_mobile = cfg!(any(target_os = "ios", target_os = "android"));
    let platform = if cfg!(target_os = "ios") {
        "ios".to_string()
    } else if cfg!(target_os = "android") {
        "android".to_string()
    } else {
        os.clone()
    };

    PlatformInfo {
        platform,
        os,
        arch: std::env::consts::ARCH.to_string(),
        plugin: "pstash".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        is_mobile,
    }
}

/// Returns runtime platform and plugin version metadata.
#[tauri::command]
fn get_platform_info() -> PlatformInfo {
    build_platform_info()
}

/// Initializes the `pstash` Tauri v2 plugin (`plugin:pstash|*`).
pub fn init<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("pstash")
        .setup(|app, _api| {
            let base_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("pstash-mobile"));
            let default_vault_root = base_data_dir.join("OSI-Vault").join("pstash");
            let default_genomes_dir = base_data_dir.join("pstash").join("genomes");

            app.manage(proxy::IntegrationHttpClient::new());
            app.manage(vault::MobileVaultScope::new(default_vault_root));
            app.manage(PendingOpenFiles::default());
            app.manage(crispr_offtarget::CrisprGenomesDir::new(default_genomes_dir));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            proxy::api_proxy_request,
            vault::vault_list,
            vault::vault_read_dir,
            vault::vault_read_file,
            vault::vault_write_file,
            vault::vault_delete_file,
            crispr_offtarget::crispr_list_genomes,
            crispr_offtarget::crispr_search_offtargets,
            crispr_offtarget::crispr_build_genome_index,
            get_pending_open_files,
            get_platform_info,
        ])
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_open_files_push_dedup_and_drain() {
        let queue = PendingOpenFiles::default();
        assert!(queue.drain().is_empty());

        queue.push_paths(vec![
            "/vault/pUC19.dna".to_string(),
            "/vault/insert.gb".to_string(),
            "/vault/pUC19.dna".to_string(),
            "".to_string(),
        ]);
        queue.push_paths(vec!["/vault/insert.gb".to_string(), "/vault/trace.ab1".to_string()]);

        let drained = queue.drain();
        assert_eq!(
            drained,
            vec![
                "/vault/pUC19.dna".to_string(),
                "/vault/insert.gb".to_string(),
                "/vault/trace.ab1".to_string(),
            ]
        );
        // Subsequent drain must be empty
        assert!(queue.drain().is_empty());
    }

    #[test]
    fn platform_info_reports_expected_fields_and_camel_case_json() {
        let info = get_platform_info();
        assert_eq!(info.plugin, "pstash");
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.os, std::env::consts::OS);
        assert_eq!(info.arch, std::env::consts::ARCH);
        assert!(!info.platform.is_empty());
        assert_eq!(info.is_mobile, cfg!(any(target_os = "ios", target_os = "android")));

        let json = serde_json::to_value(&info).expect("serialize PlatformInfo");
        assert_eq!(json["plugin"], "pstash");
        assert_eq!(json["version"], env!("CARGO_PKG_VERSION"));
        assert!(json.get("isMobile").is_some(), "expected camelCase isMobile field");
        assert!(json.get("is_mobile").is_none(), "unexpected snake_case is_mobile field");
    }

    #[test]
    fn default_permissions_do_not_expose_vault_set_root() {
        let default_toml = include_str!("../permissions/default.toml");
        assert!(
            !default_toml.contains("allow-vault-set-root"),
            "default.toml must not grant webview permission to override vault root"
        );
        let build_rs = include_str!("../build.rs");
        assert!(
            !build_rs.contains("vault_set_root"),
            "build.rs must not expose vault_set_root as a webview command"
        );
    }
}
