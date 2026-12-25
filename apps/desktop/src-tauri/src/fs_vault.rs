use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", ".DS_Store", "__pycache__"];
const MAX_VAULT_READ_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
const MAX_VAULT_ENTRIES: usize = 25_000;
static VAULT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Stores the user-approved local vault root selected via the native OS folder picker.
/// Every native vault read/write/delete command validates targets against this scope.
#[derive(Clone, Default)]
pub struct ApprovedVaultScope {
    root: Arc<Mutex<Option<PathBuf>>>,
}

impl ApprovedVaultScope {
    pub fn new() -> Self {
        Self {
            root: Arc::new(Mutex::new(None)),
        }
    }

    pub fn with_root(root: PathBuf) -> Self {
        let scope = Self::new();
        scope
            .set_root(root)
            .expect("ApprovedVaultScope::with_root requires a valid non-forbidden vault directory");
        scope
    }

    pub fn set_root(&self, root: PathBuf) -> Result<PathBuf, String> {
        let canonical = validate_safe_vault_root(&root)?;
        if let Ok(mut guard) = self.root.lock() {
            *guard = Some(canonical.clone());
        }
        Ok(canonical)
    }

    pub fn get_root(&self) -> Option<PathBuf> {
        self.root.lock().ok().and_then(|g| g.clone())
    }

    pub fn validate_path(&self, raw_path: &Path) -> Result<PathBuf, String> {
        let approved_root = self
            .get_root()
            .ok_or_else(|| "No approved vault folder selected. Pick a vault folder first.".to_string())?;
        let canonical_root = canonicalize_with_ancestor(&approved_root);
        let canonical_target = canonicalize_with_ancestor(raw_path);

        if !canonical_target.starts_with(&canonical_root) {
            return Err(format!(
                "Access denied: path \"{}\" is outside the approved vault \"{}\".",
                raw_path.display(),
                approved_root.display()
            ));
        }

        Ok(canonical_target)
    }
}

/// Lexically normalizes `.` and `..` components, then canonicalizes either the path itself
/// or its nearest existing ancestor via `fs::canonicalize` to block symlink escapes.
pub fn canonicalize_with_ancestor(path: &Path) -> PathBuf {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    };

    let mut normalized = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }

    if let Ok(real) = fs::canonicalize(&normalized) {
        return real;
    }

    let mut trailing: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = normalized.as_path();
    while let Some(parent) = cursor.parent() {
        if let Some(name) = cursor.file_name() {
            trailing.push(name.to_os_string());
        }
        if let Ok(real_parent) = fs::canonicalize(parent) {
            let mut rebuilt = real_parent;
            for seg in trailing.into_iter().rev() {
                rebuilt.push(seg);
            }
            return rebuilt;
        }
        cursor = parent;
    }

    normalized
}

/// Validates that a candidate vault root is not `/`, `$HOME`, a system directory,
/// the shared OS temp root (`/tmp`), or a credential/agent-config directory (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config`).
pub fn validate_safe_vault_root(raw_root: &Path) -> Result<PathBuf, String> {
    let raw_str = raw_root.to_string_lossy();
    if raw_str.trim().is_empty() || raw_str.contains('\0') || raw_str.contains('\r') || raw_str.contains('\n') {
        return Err("Invalid vault root path".to_string());
    }
    let canonical = canonicalize_with_ancestor(raw_root);
    if canonical.parent().is_none() {
        return Err(format!(
            "Refusing forbidden filesystem root \"{}\" as vault directory.",
            raw_root.display()
        ));
    }

    let tmp_raw = std::env::temp_dir();
    let tmp_canon = canonicalize_with_ancestor(&tmp_raw);
    if canonical == tmp_raw
        || canonical == tmp_canon
        || canonical == Path::new("/tmp")
        || canonical == Path::new("/private/tmp")
        || canonical == Path::new("/var")
        || canonical == Path::new("/private/var")
        || canonical == Path::new("/Users")
        || canonical == Path::new("/home")
    {
        return Err(format!(
            "Refusing shared top-level system or temp root \"{}\" as vault directory.",
            raw_root.display()
        ));
    }

    for sys_prefix in [
        "/etc",
        "/private/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/System",
        "/proc",
        "/sys",
        "/dev",
    ] {
        let sp = Path::new(sys_prefix);
        if canonical == sp || canonical.starts_with(sp) {
            return Err(format!(
                "Refusing system directory \"{}\" as vault directory.",
                raw_root.display()
            ));
        }
    }

    if let Some(home) = dirs::home_dir() {
        let home_canon = canonicalize_with_ancestor(&home);
        if canonical == home || canonical == home_canon {
            return Err(format!(
                "Refusing user home directory \"{}\" ($HOME) as vault directory. Choose a dedicated vault folder (e.g. ~/OSI-Vault).",
                raw_root.display()
            ));
        }
        for sensitive in [
            ".ssh",
            ".aws",
            ".gnupg",
            ".config",
            ".claude",
            ".codex",
            ".gemini",
        ] {
            let sens_path = home_canon.join(sensitive);
            if canonical == sens_path || canonical.starts_with(&sens_path) {
                return Err(format!(
                    "Refusing sensitive credential/config directory \"{}\" as vault directory.",
                    raw_root.display()
                ));
            }
        }
    }

    Ok(canonical)
}

/// Atomically replaces `target` with `tmp_path` without ever deleting the original
/// before replacement succeeds. On failure, the original remains intact and `tmp_path`
/// is preserved for recovery.
pub fn atomic_replace_with_ops<FRename, FRemove>(
    tmp_path: &Path,
    target: &Path,
    mut rename_fn: FRename,
    mut remove_fn: FRemove,
) -> Result<(), String>
where
    FRename: FnMut(&Path, &Path) -> std::io::Result<()>,
    FRemove: FnMut(&Path) -> std::io::Result<()>,
{
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(format!(
                    "Refusing to overwrite directory {} via atomic file replace.",
                    target.display()
                ));
            }
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to overwrite symlink {} via atomic file replace.",
                    target.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "Failed to inspect target {} before atomic replace: {}",
                target.display(),
                e
            ));
        }
    }

    match rename_fn(tmp_path, target) {
        Ok(()) => Ok(()),
        Err(first_err) => {
            if target.exists() {
                let nanos = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let file_name = target
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| "file".to_string());
                let backup_path = target.with_file_name(format!(
                    ".{}.pstash.orig.{}.{}",
                    file_name,
                    std::process::id(),
                    nanos
                ));

                // Move original aside to a sibling backup first (never delete it upfront)
                if let Err(backup_err) = rename_fn(target, &backup_path) {
                    return Err(format!(
                        "Atomic replace failed for {} (rename: {}; backup-move: {}). Original intact; temp file preserved at {}.",
                        target.display(),
                        first_err,
                        backup_err,
                        tmp_path.display()
                    ));
                }

                // Now move temp file into place
                match rename_fn(tmp_path, target) {
                    Ok(()) => {
                        let _ = remove_fn(&backup_path);
                        Ok(())
                    }
                    Err(second_err) => {
                        // Restore original from backup immediately and keep tmp_path recoverable
                        let restore_note = match rename_fn(&backup_path, target) {
                            Ok(()) => "Original file restored.".to_string(),
                            Err(restore_err) => format!(
                                "Original backup retained at {} (restore error: {}).",
                                backup_path.display(),
                                restore_err
                            ),
                        };
                        Err(format!(
                            "Atomic replace failed for {} ({} / {}). {} Recoverable temp file kept at {}.",
                            target.display(),
                            first_err,
                            second_err,
                            restore_note,
                            tmp_path.display()
                        ))
                    }
                }
            } else {
                Err(format!(
                    "Atomic rename failed ({}) for {}. Recoverable temp file kept at {}.",
                    first_err,
                    target.display(),
                    tmp_path.display()
                ))
            }
        }
    }
}

pub fn atomic_replace_file(tmp_path: &Path, target: &Path) -> Result<(), String> {
    atomic_replace_with_ops(tmp_path, target, |a, b| fs::rename(a, b), |p| fs::remove_file(p))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEntry {
    pub name: String,
    pub path: String,
    pub relative_path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub modified_ms: u64,
    pub extension: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFilePayload {
    pub path: String,
    pub name: String,
    pub bytes_base64: String,
    pub size_bytes: u64,
    pub modified_ms: u64,
}

fn system_time_to_ms(time: std::io::Result<SystemTime>) -> u64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn expand_tilde(raw: &str) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    } else if raw == "~" {
        if let Some(home) = dirs::home_dir() {
            return home;
        }
    }
    PathBuf::from(raw)
}

fn resolve_entry_extension(name: &str, path: &Path, is_dir: bool) -> Option<String> {
    if is_dir {
        return None;
    }
    let lower = name.to_lowercase();
    if lower.ends_with(".pstash.json") {
        return Some("pstash.json".to_string());
    }
    if lower.ends_with(".fastq.gz") {
        return Some("fastq.gz".to_string());
    }
    if lower.ends_with(".fq.gz") {
        return Some("fq.gz".to_string());
    }
    path.extension()
        .map(|ext| ext.to_string_lossy().to_lowercase())
}

fn collect_entries(
    root: &Path,
    current: &Path,
    recursive: bool,
    depth: usize,
    out: &mut Vec<VaultEntry>,
) -> Result<(), String> {
    if depth > 12 || out.len() >= MAX_VAULT_ENTRIES {
        return Ok(());
    }
    let read_dir = fs::read_dir(current)
        .map_err(|e| format!("Failed to read directory {}: {}", current.display(), e))?;

    for entry_res in read_dir {
        if out.len() >= MAX_VAULT_ENTRIES {
            break;
        }
        let entry = match entry_res {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();

        if SKIP_DIRS.contains(&name.as_str()) {
            continue;
        }
        // Skip dotfiles except .pstash workspace config directory
        if name.starts_with('.') && name != ".pstash" {
            continue;
        }

        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        if file_type.is_symlink() {
            continue;
        }

        let metadata = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = metadata.is_dir();
        let rel = path
            .strip_prefix(root)
            .unwrap_or(&path)
            .to_string_lossy()
            .replace('\\', "/");

        let extension = resolve_entry_extension(&name, &path, is_dir);

        out.push(VaultEntry {
            name,
            path: path.to_string_lossy().into_owned(),
            relative_path: rel,
            is_dir,
            size_bytes: if is_dir { 0 } else { metadata.len() },
            modified_ms: system_time_to_ms(metadata.modified()),
            extension,
        });

        if is_dir && recursive && out.len() < MAX_VAULT_ENTRIES {
            let _ = collect_entries(root, &path, recursive, depth + 1, out);
        }
    }

    Ok(())
}

/// Opens a native OS folder picker for selecting a pStash local vault and records
/// the user-approved root in Tauri state so subsequent filesystem commands are scoped to it.
#[tauri::command]
pub async fn vault_pick_folder(
    app: AppHandle,
    scope: State<'_, ApprovedVaultScope>,
    read_scope: State<'_, crate::migration_probe::ApprovedReadScope>,
) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Select pStash Vault Folder")
        .pick_folder(move |folder_path| {
            let resolved = folder_path.and_then(|fp| fp.into_path().ok());
            let _ = tx.send(resolved);
        });

    let picked = rx
        .await
        .map_err(|_| "Folder picker dialog was cancelled unexpectedly".to_string())?;

    if let Some(ref dir) = picked {
        scope.set_root(dir.clone())?;
        read_scope.approve_path(dir);
    }

    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

pub fn vault_read_dir_scoped(
    scope: &ApprovedVaultScope,
    root_path: String,
    recursive: Option<bool>,
) -> Result<Vec<VaultEntry>, String> {
    let raw_root = expand_tilde(&root_path);
    let root = scope.validate_path(&raw_root)?;
    if !root.exists() {
        return Err(format!("Vault directory does not exist: {}", root.display()));
    }
    if !root.is_dir() {
        return Err(format!("Path is not a directory: {}", root.display()));
    }

    let mut entries = Vec::new();
    collect_entries(&root, &root, recursive.unwrap_or(true), 0, &mut entries)?;
    entries.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.relative_path.to_lowercase().cmp(&b.relative_path.to_lowercase()))
    });
    Ok(entries)
}

/// Scans an approved local vault directory off the UI thread and returns sorted entries.
#[tauri::command]
pub async fn vault_read_dir(
    scope: State<'_, ApprovedVaultScope>,
    root_path: String,
    recursive: Option<bool>,
) -> Result<Vec<VaultEntry>, String> {
    let scope_clone = scope.inner().clone();
    tokio::task::spawn_blocking(move || vault_read_dir_scoped(&scope_clone, root_path, recursive))
        .await
        .map_err(|e| format!("Vault scan task failed: {}", e))?
}

pub fn vault_read_file_scoped_with_limit(
    scope: &ApprovedVaultScope,
    path: String,
    max_bytes: u64,
) -> Result<VaultFilePayload, String> {
    let raw_target = expand_tilde(&path);
    let target = scope.validate_path(&raw_target)?;
    let metadata = fs::metadata(&target)
        .map_err(|e| format!("Failed to stat {}: {}", target.display(), e))?;
    if !metadata.is_file() {
        return Err(format!("Target is not a file: {}", target.display()));
    }
    if metadata.len() > max_bytes {
        return Err(format!(
            "File {} ({} bytes) exceeds maximum vault read limit ({} bytes)",
            target.display(),
            metadata.len(),
            max_bytes
        ));
    }

    let bytes =
        fs::read(&target).map_err(|e| format!("Failed to read {}: {}", target.display(), e))?;
    if (bytes.len() as u64) > max_bytes {
        return Err(format!(
            "File {} ({} bytes) exceeds maximum vault read limit ({} bytes)",
            target.display(),
            bytes.len(),
            max_bytes
        ));
    }
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();

    Ok(VaultFilePayload {
        path: target.to_string_lossy().into_owned(),
        name,
        bytes_base64: BASE64.encode(&bytes),
        size_bytes: bytes.len() as u64,
        modified_ms: system_time_to_ms(metadata.modified()),
    })
}

pub fn vault_read_file_scoped(
    scope: &ApprovedVaultScope,
    path: String,
) -> Result<VaultFilePayload, String> {
    vault_read_file_scoped_with_limit(scope, path, MAX_VAULT_READ_BYTES)
}

/// Reads a single file inside the approved vault off the UI thread.
#[tauri::command]
pub async fn vault_read_file(
    scope: State<'_, ApprovedVaultScope>,
    path: String,
) -> Result<VaultFilePayload, String> {
    let scope_clone = scope.inner().clone();
    tokio::task::spawn_blocking(move || vault_read_file_scoped(&scope_clone, path))
        .await
        .map_err(|e| format!("Vault read task failed: {}", e))?
}

pub fn vault_write_file_scoped(
    scope: &ApprovedVaultScope,
    path: String,
    bytes_base64: Option<String>,
    text: Option<String>,
) -> Result<u64, String> {
    let raw_target = expand_tilde(&path);
    let canonical_root = scope
        .get_root()
        .map(|r| canonicalize_with_ancestor(&r))
        .ok_or_else(|| {
            "No approved vault folder selected. Pick a vault folder first.".to_string()
        })?;
    let target = scope.validate_path(&raw_target)?;

    if target == canonical_root {
        return Err(format!(
            "Access denied: refusing to overwrite approved vault root directory \"{}\".",
            canonical_root.display()
        ));
    }

    if let Ok(raw_meta) = fs::symlink_metadata(&raw_target) {
        if raw_meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to write through symbolic link: {}",
                raw_target.display()
            ));
        }
    }

    match fs::symlink_metadata(&target) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(format!(
                    "Refusing to overwrite directory via file write: {}",
                    target.display()
                ));
            }
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to overwrite symbolic link via file write: {}",
                    target.display()
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("Failed to stat {}: {}", target.display(), e)),
    }

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = VAULT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let file_name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let tmp_path = target.with_file_name(format!(
        ".{}.pstash.tmp.{}.{}.{}",
        file_name,
        std::process::id(),
        nanos,
        seq
    ));

    let tmp_parent = tmp_path.parent().ok_or_else(|| {
        format!(
            "Refusing to write file without a valid vault parent directory: {}",
            target.display()
        )
    })?;
    if !tmp_parent.starts_with(&canonical_root) {
        return Err(format!(
            "Access denied: staging directory \"{}\" escapes approved vault \"{}\".",
            tmp_parent.display(),
            canonical_root.display()
        ));
    }

    let data: Vec<u8> = match (bytes_base64, text) {
        (Some(b64), _) => BASE64
            .decode(b64.as_bytes())
            .map_err(|e| format!("Invalid base64 payload: {}", e))?,
        (None, Some(s)) => s.into_bytes(),
        (None, None) => return Err("Either bytesBase64 or text must be provided".to_string()),
    };

    if !tmp_parent.as_os_str().is_empty() {
        fs::create_dir_all(tmp_parent)
            .map_err(|e| format!("Failed to create parent dir {}: {}", tmp_parent.display(), e))?;
        let canon_tmp_parent = fs::canonicalize(tmp_parent).map_err(|e| {
            format!(
                "Failed to canonicalize staging dir {}: {}",
                tmp_parent.display(),
                e
            )
        })?;
        if !canon_tmp_parent.starts_with(&canonical_root) {
            return Err(format!(
                "Access denied: resolved staging directory \"{}\" escapes approved vault \"{}\".",
                canon_tmp_parent.display(),
                canonical_root.display()
            ));
        }
    }

    let write_res: Result<(), String> = (|| {
        let mut tmp_file = fs::File::create(&tmp_path)
            .map_err(|e| format!("Failed to create temp file {}: {}", tmp_path.display(), e))?;
        tmp_file
            .write_all(&data)
            .map_err(|e| format!("Failed to write temp file {}: {}", tmp_path.display(), e))?;
        tmp_file
            .sync_all()
            .map_err(|e| format!("Failed syncing temp file {}: {}", tmp_path.display(), e))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    atomic_replace_file(&tmp_path, &target)?;

    Ok(data.len() as u64)
}

/// Atomically writes a file inside the approved vault off the UI thread.
#[tauri::command]
pub async fn vault_write_file(
    scope: State<'_, ApprovedVaultScope>,
    path: String,
    bytes_base64: Option<String>,
    text: Option<String>,
) -> Result<u64, String> {
    let scope_clone = scope.inner().clone();
    tokio::task::spawn_blocking(move || {
        vault_write_file_scoped(&scope_clone, path, bytes_base64, text)
    })
    .await
    .map_err(|e| format!("Vault write task failed: {}", e))?
}

pub fn vault_delete_file_scoped(
    scope: &ApprovedVaultScope,
    path: String,
) -> Result<(), String> {
    let raw_target = expand_tilde(&path);
    let target = scope.validate_path(&raw_target)?;
    let meta = match fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("Failed to stat {}: {}", target.display(), e)),
    };
    if meta.is_dir() && !meta.file_type().is_symlink() {
        return Err(format!(
            "Refusing to delete directory via file delete: {}",
            target.display()
        ));
    }
    fs::remove_file(&target).map_err(|e| format!("Failed to delete {}: {}", target.display(), e))
}

/// Deletes a file inside the user's approved vault off the UI thread.
#[tauri::command]
pub async fn vault_delete_file(
    scope: State<'_, ApprovedVaultScope>,
    path: String,
) -> Result<(), String> {
    let scope_clone = scope.inner().clone();
    tokio::task::spawn_blocking(move || vault_delete_file_scoped(&scope_clone, path))
        .await
        .map_err(|e| format!("Vault delete task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_tmp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "pstash_vault_{}_{}_{}",
            label,
            std::process::id(),
            nanos
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp vault");
        dir
    }

    #[test]
    fn atomic_write_read_scan_and_delete_roundtrip() {
        let tmp_dir = unique_tmp_dir("roundtrip");
        let scope = ApprovedVaultScope::with_root(tmp_dir.clone());

        let file_path = tmp_dir.join("plasmids").join("pUC19.pstash.json");
        let payload_text = r#"{"schemaVersion":"1.0.0","name":"pUC19"}"#;

        let written = vault_write_file_scoped(
            &scope,
            file_path.to_string_lossy().into_owned(),
            None,
            Some(payload_text.to_string()),
        )
        .expect("atomic write");
        assert_eq!(written as usize, payload_text.len());

        let read_back = vault_read_file_scoped(&scope, file_path.to_string_lossy().into_owned())
            .expect("read back");
        let decoded = BASE64
            .decode(read_back.bytes_base64.as_bytes())
            .expect("decode base64");
        assert_eq!(String::from_utf8(decoded).unwrap(), payload_text);

        let entries =
            vault_read_dir_scoped(&scope, tmp_dir.to_string_lossy().into_owned(), Some(true))
                .expect("read dir");
        assert!(entries.iter().any(|e| e.name == "pUC19.pstash.json"
            && e.extension.as_deref() == Some("pstash.json")));

        vault_delete_file_scoped(&scope, file_path.to_string_lossy().into_owned())
            .expect("delete file");
        assert!(!file_path.exists());

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn vault_scope_rejects_unapproved_and_out_of_scope_paths() {
        let vault_dir = unique_tmp_dir("scope_in");
        let outside_dir = unique_tmp_dir("scope_out");
        let outside_file = outside_dir.join("secret.txt");
        fs::write(&outside_file, "sensitive").expect("write outside");

        // Unapproved empty scope rejects all operations
        let empty_scope = ApprovedVaultScope::new();
        assert!(vault_read_file_scoped(
            &empty_scope,
            outside_file.to_string_lossy().into_owned()
        )
        .is_err());

        // Scoped vault rejects outside paths and traversal
        let scope = ApprovedVaultScope::with_root(vault_dir.clone());
        assert!(vault_read_file_scoped(&scope, outside_file.to_string_lossy().into_owned())
            .is_err());
        assert!(vault_write_file_scoped(
            &scope,
            outside_dir.join("pwned.txt").to_string_lossy().into_owned(),
            None,
            Some("bad".to_string())
        )
        .is_err());
        assert!(vault_delete_file_scoped(&scope, outside_file.to_string_lossy().into_owned())
            .is_err());
        assert!(outside_file.exists());

        let traversal = vault_dir
            .join("..")
            .join(outside_dir.file_name().unwrap())
            .join("secret.txt");
        assert!(
            vault_read_file_scoped(&scope, traversal.to_string_lossy().into_owned()).is_err()
        );

        // Symlink escape inside approved vault is also blocked for both reads and dir listing
        #[cfg(unix)]
        {
            let link_path = vault_dir.join("symlink_out.txt");
            let link_dir = vault_dir.join("symlink_out_dir");
            std::os::unix::fs::symlink(&outside_file, &link_path).expect("symlink");
            std::os::unix::fs::symlink(&outside_dir, &link_dir).expect("symlink dir");
            assert!(
                vault_read_file_scoped(&scope, link_path.to_string_lossy().into_owned()).is_err()
            );
            let entries = vault_read_dir_scoped(
                &scope,
                vault_dir.to_string_lossy().into_owned(),
                Some(true),
            )
            .expect("dir scan should skip symlinks");
            assert!(
                !entries.iter().any(|e| e.name == "symlink_out.txt"
                    || e.name == "symlink_out_dir"
                    || e.name == "secret.txt"),
                "collect_entries must skip symlinks"
            );
        }

        let _ = fs::remove_dir_all(&vault_dir);
        let _ = fs::remove_dir_all(&outside_dir);
    }

    #[test]
    fn atomic_replace_preserves_original_and_temp_on_rename_failure() {
        let tmp_dir = unique_tmp_dir("atomic_fail");
        let target = tmp_dir.join("plasmid.pstash.json");
        let tmp_file = tmp_dir.join(".plasmid.pstash.json.tmp");
        fs::write(&target, "ORIGINAL_VALID_DATA").expect("write orig");
        fs::write(&tmp_file, "NEW_PENDING_DATA").expect("write tmp");

        // Fault injection: allow moving target -> backup, fail moving tmp -> target, allow restoring backup -> target
        let mut call_num = 0usize;
        let res = atomic_replace_with_ops(
            &tmp_file,
            &target,
            |from, to| {
                call_num += 1;
                match call_num {
                    // 1. Direct rename(tmp -> target) fails (simulating Windows lock/replace error)
                    1 => Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "simulated rename over existing failure",
                    )),
                    // 2. Backup move(target -> backup) succeeds
                    2 => fs::rename(from, to),
                    // 3. Second rename(tmp -> target) fails
                    3 => Err(std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "simulated second rename failure",
                    )),
                    // 4. Restore(backup -> target) succeeds
                    _ => fs::rename(from, to),
                }
            },
            |p| fs::remove_file(p),
        );

        assert!(res.is_err(), "Replace should report error");
        assert_eq!(
            fs::read_to_string(&target).expect("original must remain readable"),
            "ORIGINAL_VALID_DATA"
        );
        assert_eq!(
            fs::read_to_string(&tmp_file).expect("temp file must be preserved for recovery"),
            "NEW_PENDING_DATA"
        );

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn resolves_compound_fastq_extensions_enforces_read_cap_and_deletes_broken_symlinks() {
        let tmp_dir = unique_tmp_dir("hardening");
        let scope = ApprovedVaultScope::with_root(tmp_dir.clone());

        fs::write(tmp_dir.join("reads.fastq.gz"), b"fakegz").unwrap();
        fs::write(tmp_dir.join("reads2.fq.gz"), b"fakegz2").unwrap();
        fs::write(tmp_dir.join("big.fa"), vec![b'A'; 200]).unwrap();

        let entries =
            vault_read_dir_scoped(&scope, tmp_dir.to_string_lossy().into_owned(), Some(true))
                .expect("read dir");
        assert!(entries
            .iter()
            .any(|e| e.name == "reads.fastq.gz" && e.extension.as_deref() == Some("fastq.gz")));
        assert!(entries
            .iter()
            .any(|e| e.name == "reads2.fq.gz" && e.extension.as_deref() == Some("fq.gz")));

        assert!(vault_read_file_scoped_with_limit(
            &scope,
            tmp_dir.join("big.fa").to_string_lossy().into_owned(),
            100
        )
        .is_err());

        #[cfg(unix)]
        {
            let broken_link = tmp_dir.join("dangling.dna");
            std::os::unix::fs::symlink(tmp_dir.join("nonexistent_target.dna"), &broken_link)
                .expect("create broken symlink");
            assert!(fs::symlink_metadata(&broken_link).is_ok());
            vault_delete_file_scoped(&scope, broken_link.to_string_lossy().into_owned())
                .expect("broken symlink inside vault should be removable");
            assert!(fs::symlink_metadata(&broken_link).is_err());
        }

        let _ = fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn vault_write_refuses_vault_root_subdirectories_and_symlinks_without_side_effects() {
        let parent_dir = unique_tmp_dir("root_write_parent");
        let vault_dir = parent_dir.join("vault");
        let subdir = vault_dir.join("plasmids");
        fs::create_dir_all(&subdir).expect("create vault and subdir");

        let root_marker = vault_dir.join("keep_root.txt");
        let sub_marker = subdir.join("keep_sub.pstash.json");
        fs::write(&root_marker, "ROOT_INTACT").expect("write root marker");
        fs::write(&sub_marker, "SUB_INTACT").expect("write sub marker");

        let scope = ApprovedVaultScope::with_root(vault_dir.clone());
        let canonical_root = canonicalize_with_ancestor(&vault_dir);
        let canonical_parent = canonical_root.parent().expect("vault parent").to_path_buf();

        // 1. Attempting to overwrite the vault root directory itself must fail cleanly
        let root_err = vault_write_file_scoped(
            &scope,
            vault_dir.to_string_lossy().into_owned(),
            None,
            Some("OVERWRITE_ROOT".to_string()),
        )
        .expect_err("writing to vault root must be rejected");
        assert!(
            root_err.contains("vault root") || root_err.contains("directory"),
            "unexpected error: {}",
            root_err
        );
        assert!(vault_dir.is_dir(), "vault root must remain a directory");
        assert_eq!(fs::read_to_string(&root_marker).unwrap(), "ROOT_INTACT");

        // Ensure zero .pstash.tmp or .pstash.orig artifacts were created in canonical_root.parent()
        let parent_entries: Vec<String> = fs::read_dir(&canonical_parent)
            .expect("read parent")
            .filter_map(|e| e.ok().map(|entry| entry.file_name().to_string_lossy().into_owned()))
            .collect();
        assert_eq!(parent_entries, vec!["vault".to_string()]);

        // 2. Attempting to overwrite an existing subdirectory must fail cleanly and preserve contents
        let sub_err = vault_write_file_scoped(
            &scope,
            subdir.to_string_lossy().into_owned(),
            None,
            Some("OVERWRITE_SUBDIR".to_string()),
        )
        .expect_err("writing to existing subdirectory must be rejected");
        assert!(
            sub_err.contains("directory"),
            "unexpected subdir error: {}",
            sub_err
        );
        assert!(subdir.is_dir(), "subdirectory must remain a directory");
        assert_eq!(fs::read_to_string(&sub_marker).unwrap(), "SUB_INTACT");

        let vault_entries: Vec<String> = fs::read_dir(&canonical_root)
            .expect("read vault")
            .filter_map(|e| e.ok().map(|entry| entry.file_name().to_string_lossy().into_owned()))
            .collect();
        assert!(
            !vault_entries
                .iter()
                .any(|n| n.contains(".pstash.tmp") || n.contains(".pstash.orig")),
            "no staging or backup files should remain in vault: {:?}",
            vault_entries
        );

        // 3. atomic_replace_with_ops must reject directory targets upfront without invoking rename/backup
        let tmp_payload = parent_dir.join("payload.tmp");
        fs::write(&tmp_payload, "PAYLOAD").unwrap();
        let ops_called = std::sync::atomic::AtomicBool::new(false);
        let atomic_dir_err = atomic_replace_with_ops(
            &tmp_payload,
            &subdir,
            |_, _| {
                ops_called.store(true, Ordering::Relaxed);
                Ok(())
            },
            |_| {
                ops_called.store(true, Ordering::Relaxed);
                Ok(())
            },
        )
        .expect_err("atomic_replace_with_ops must refuse directory target");
        assert!(atomic_dir_err.contains("directory"));
        assert!(
            !ops_called.load(Ordering::Relaxed),
            "rename/remove ops must not run on directory target"
        );

        // 4. Symlinks inside the vault (dangling and in-vault) must be rejected
        #[cfg(unix)]
        {
            let outside = parent_dir.join("outside_target.txt");
            let dangling = vault_dir.join("dangling.txt");
            std::os::unix::fs::symlink(&outside, &dangling).expect("create dangling symlink");
            assert!(vault_write_file_scoped(
                &scope,
                dangling.to_string_lossy().into_owned(),
                None,
                Some("ESCAPED".to_string()),
            )
            .is_err());
            assert!(!outside.exists(), "must not write through dangling symlink");

            let in_vault_link = vault_dir.join("alias.txt");
            std::os::unix::fs::symlink(&root_marker, &in_vault_link).expect("create in-vault symlink");
            assert!(vault_write_file_scoped(
                &scope,
                in_vault_link.to_string_lossy().into_owned(),
                None,
                Some("VIA_SYMLINK".to_string()),
            )
            .is_err());
            assert_eq!(fs::read_to_string(&root_marker).unwrap(), "ROOT_INTACT");

            // 5. atomic_replace_with_ops refuses symlink targets directly
            let tmp_src = vault_dir.join("tmp_src.txt");
            fs::write(&tmp_src, "NEW").unwrap();
            let sym_replace_err = atomic_replace_file(&tmp_src, &in_vault_link)
                .expect_err("atomic_replace_file must refuse symlink target");
            assert!(sym_replace_err.contains("symlink"));
            assert_eq!(fs::read_to_string(&root_marker).unwrap(), "ROOT_INTACT");
        }

        // 6. Forbidden vault roots (/, $HOME, /tmp, /etc, ~/.ssh) are rejected by set_root
        let guard_scope = ApprovedVaultScope::new();
        assert!(guard_scope.set_root(std::env::temp_dir()).is_err());
        #[cfg(unix)]
        {
            assert!(guard_scope.set_root(PathBuf::from("/")).is_err());
            assert!(guard_scope.set_root(PathBuf::from("/etc")).is_err());
        }
        if let Some(home) = dirs::home_dir() {
            assert!(guard_scope.set_root(home.clone()).is_err());
            assert!(guard_scope.set_root(home.join(".ssh")).is_err());
        }

        let _ = fs::remove_dir_all(&parent_dir);
    }
}
