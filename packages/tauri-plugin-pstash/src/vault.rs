//! Mobile-safe OSI Vault filesystem confinement for pStash.
//!
//! All vault operations are strictly confined inside `MobileVaultScope` using lexical path
//! normalization + ancestor canonicalization to prevent directory traversal and symlink escapes,
//! and atomic temp-file writes to avoid partial/corrupted sequence files.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::State;

const SKIP_DIRS: &[&str] = &[".git", "node_modules", "target", ".DS_Store", "__pycache__"];
const MAX_VAULT_READ_BYTES: u64 = 64 * 1024 * 1024; // 64 MiB
const MAX_VAULT_ENTRIES: usize = 25_000;
static VAULT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// Confined OSI Vault root managed by `tauri-plugin-pstash`.
#[derive(Clone)]
pub struct MobileVaultScope {
    root: Arc<Mutex<PathBuf>>,
}

impl MobileVaultScope {
    pub fn new(default_root: PathBuf) -> Self {
        let canonical = canonicalize_with_ancestor(&default_root);
        Self {
            root: Arc::new(Mutex::new(canonical)),
        }
    }

    pub fn set_root(&self, root: PathBuf) -> Result<PathBuf, String> {
        let canonical = validate_safe_mobile_vault_root(&root)?;
        if canonical.exists() && !canonical.is_dir() {
            return Err(format!(
                "Vault root path is not a directory: {}",
                canonical.display()
            ));
        }
        if !canonical.exists() {
            fs::create_dir_all(&canonical).map_err(|e| {
                format!(
                    "Failed to create vault root directory {}: {}",
                    canonical.display(),
                    e
                )
            })?;
        }
        let resolved = validate_safe_mobile_vault_root(&canonical)?;
        if let Ok(mut guard) = self.root.lock() {
            *guard = resolved.clone();
        }
        Ok(resolved)
    }

    pub fn get_root(&self) -> PathBuf {
        self.root
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|_| std::env::temp_dir().join("pstash-mobile").join("OSI-Vault"))
    }

    /// Resolves `raw_path` (supporting both absolute paths inside the vault and relative paths
    /// rooted at the vault) and verifies it stays strictly within the approved vault root.
    pub fn validate_path(&self, raw_path: &Path) -> Result<PathBuf, String> {
        let approved_root = self.get_root();
        let canonical_root = canonicalize_with_ancestor(&approved_root);
        let candidate = if raw_path.is_absolute() {
            raw_path.to_path_buf()
        } else {
            canonical_root.join(raw_path)
        };
        let canonical_target = canonicalize_with_ancestor(&candidate);

        if !canonical_target.starts_with(&canonical_root) {
            return Err(format!(
                "Access denied: path \"{}\" is outside the approved vault \"{}\".",
                raw_path.display(),
                approved_root.display()
            ));
        }

        Ok(canonical_target)
    }

    fn resolve_raw_candidate(&self, raw_path: &Path) -> PathBuf {
        if raw_path.is_absolute() {
            raw_path.to_path_buf()
        } else {
            self.get_root().join(raw_path)
        }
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

/// Rejects `/`, `$HOME`/`USERPROFILE`, shared OS temp root (`/tmp`), system roots (`/etc`, `/usr`),
/// and sensitive credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config`) in `MobileVaultScope`.
pub fn validate_safe_mobile_vault_root(raw_root: &Path) -> Result<PathBuf, String> {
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

    let env_home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    if let Some(home) = env_home {
        let home_canon = canonicalize_with_ancestor(&home);
        if canonical == home || canonical == home_canon {
            return Err(format!(
                "Refusing user home directory \"{}\" ($HOME) as vault directory.",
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

/// Atomically replaces `target` with `tmp_path` without deleting the original before
/// replacement succeeds. On failure, the original remains intact and `tmp_path` is preserved.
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

                if let Err(backup_err) = rename_fn(target, &backup_path) {
                    return Err(format!(
                        "Atomic replace failed for {} (rename: {}; backup-move: {}). Original intact; temp file preserved at {}.",
                        target.display(),
                        first_err,
                        backup_err,
                        tmp_path.display()
                    ));
                }

                match rename_fn(tmp_path, target) {
                    Ok(()) => {
                        let _ = remove_fn(&backup_path);
                        Ok(())
                    }
                    Err(second_err) => {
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

pub fn vault_read_dir_scoped(
    scope: &MobileVaultScope,
    root_path: Option<String>,
    recursive: Option<bool>,
) -> Result<Vec<VaultEntry>, String> {
    let default_root = canonicalize_with_ancestor(&scope.get_root());
    let requested_root = root_path.and_then(|s| {
        let trimmed = s.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(PathBuf::from(trimmed))
        }
    });

    let root = match requested_root {
        Some(ref p) => scope.validate_path(p)?,
        None => {
            if !default_root.exists() {
                fs::create_dir_all(&default_root).map_err(|e| {
                    format!(
                        "Failed to initialize default vault directory {}: {}",
                        default_root.display(),
                        e
                    )
                })?;
            }
            canonicalize_with_ancestor(&default_root)
        }
    };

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

/// Lists OSI Vault files (alias/wrapper around `vault_read_dir` with optional relative/sub-path).
#[tauri::command]
pub async fn vault_list(
    scope: State<'_, MobileVaultScope>,
    sub_path: Option<String>,
    recursive: Option<bool>,
) -> Result<Vec<VaultEntry>, String> {
    let scope_clone = scope.inner().clone();
    tokio::task::spawn_blocking(move || vault_read_dir_scoped(&scope_clone, sub_path, recursive))
        .await
        .map_err(|e| format!("Vault list task failed: {}", e))?
}

/// Scans an approved OSI Vault directory off the UI thread and returns sorted entries.
/// Defaults to the active OSI Vault root when `root_path` is omitted or empty.
#[tauri::command]
pub async fn vault_read_dir(
    scope: State<'_, MobileVaultScope>,
    root_path: Option<String>,
    recursive: Option<bool>,
) -> Result<Vec<VaultEntry>, String> {
    let scope_clone = scope.inner().clone();
    tokio::task::spawn_blocking(move || vault_read_dir_scoped(&scope_clone, root_path, recursive))
        .await
        .map_err(|e| format!("Vault scan task failed: {}", e))?
}

pub fn vault_read_file_scoped_with_limit(
    scope: &MobileVaultScope,
    path: String,
    max_bytes: u64,
) -> Result<VaultFilePayload, String> {
    let raw_target = PathBuf::from(&path);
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
    scope: &MobileVaultScope,
    path: String,
) -> Result<VaultFilePayload, String> {
    vault_read_file_scoped_with_limit(scope, path, MAX_VAULT_READ_BYTES)
}

/// Reads a single file inside the approved OSI Vault off the UI thread.
#[tauri::command]
pub async fn vault_read_file(
    scope: State<'_, MobileVaultScope>,
    path: String,
) -> Result<VaultFilePayload, String> {
    let scope_clone = scope.inner().clone();
    tokio::task::spawn_blocking(move || vault_read_file_scoped(&scope_clone, path))
        .await
        .map_err(|e| format!("Vault read task failed: {}", e))?
}

pub fn vault_write_file_scoped(
    scope: &MobileVaultScope,
    path: String,
    bytes_base64: Option<String>,
    text: Option<String>,
) -> Result<u64, String> {
    let raw_target = PathBuf::from(&path);
    let raw_candidate = scope.resolve_raw_candidate(&raw_target);
    let canonical_root = canonicalize_with_ancestor(&scope.get_root());
    let target = scope.validate_path(&raw_target)?;

    if target == canonical_root {
        return Err(format!(
            "Access denied: refusing to overwrite approved vault root directory \"{}\".",
            canonical_root.display()
        ));
    }

    if let Ok(raw_meta) = fs::symlink_metadata(&raw_candidate) {
        if raw_meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to write through symbolic link: {}",
                raw_candidate.display()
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

/// Atomically writes a file inside the approved OSI Vault off the UI thread.
#[tauri::command]
pub async fn vault_write_file(
    scope: State<'_, MobileVaultScope>,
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

pub fn vault_delete_file_scoped(scope: &MobileVaultScope, path: String) -> Result<(), String> {
    let raw_target = PathBuf::from(&path);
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

/// Deletes a file inside the approved OSI Vault off the UI thread.
#[tauri::command]
pub async fn vault_delete_file(
    scope: State<'_, MobileVaultScope>,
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
        let seq = VAULT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "pstash_mobile_vault_{}_{}_{}_{}",
            label,
            std::process::id(),
            nanos,
            seq
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp vault dir");
        dir
    }

    #[test]
    fn rejects_path_traversal_and_outside_paths() {
        let root = unique_tmp_dir("traversal");
        let scope = MobileVaultScope::new(root.clone());

        let rel_escape = scope.validate_path(Path::new("../escape.dna"));
        assert!(rel_escape.is_err());
        assert!(rel_escape.unwrap_err().contains("Access denied"));

        let nested_escape = scope.validate_path(Path::new("sub/../../escape.dna"));
        assert!(nested_escape.is_err());

        let abs_escape = root.parent().unwrap().join("outside_secret.txt");
        assert!(scope.validate_path(&abs_escape).is_err());

        assert!(vault_write_file_scoped(
            &scope,
            "../escape.dna".to_string(),
            None,
            Some("hacked".to_string())
        )
        .is_err());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_read_list_and_delete_round_trip_text_and_base64() {
        let root = unique_tmp_dir("roundtrip");
        let scope = MobileVaultScope::new(root.clone());

        // 1. Write text file via relative path inside nested directory
        let written_text = vault_write_file_scoped(
            &scope,
            "constructs/pUC19.gb".to_string(),
            None,
            Some("LOCUS       pUC19 2686 bp\n//\n".to_string()),
        )
        .expect("write text file");
        assert!(written_text > 0);

        // 2. Write binary file via base64 using absolute path inside root
        let raw_bin = vec![0x00u8, 0xAB, 0xCD, 0xEF, 0x42];
        let bin_path = root.join("traces").join("sample.ab1");
        let written_bin = vault_write_file_scoped(
            &scope,
            bin_path.to_string_lossy().into_owned(),
            Some(BASE64.encode(&raw_bin)),
            None,
        )
        .expect("write base64 file");
        assert_eq!(written_bin, raw_bin.len() as u64);

        // 3. Read text file back
        let text_payload =
            vault_read_file_scoped(&scope, "constructs/pUC19.gb".to_string()).expect("read text");
        let decoded_text = String::from_utf8(
            BASE64
                .decode(&text_payload.bytes_base64)
                .expect("decode text b64"),
        )
        .expect("utf8");
        assert_eq!(decoded_text, "LOCUS       pUC19 2686 bp\n//\n");
        assert_eq!(text_payload.name, "pUC19.gb");

        // 4. Read binary file back
        let bin_payload =
            vault_read_file_scoped(&scope, bin_path.to_string_lossy().into_owned())
                .expect("read bin");
        let decoded_bin = BASE64
            .decode(&bin_payload.bytes_base64)
            .expect("decode bin b64");
        assert_eq!(decoded_bin, raw_bin);

        // 5. List via vault_read_dir_scoped with None (defaults to root)
        let entries = vault_read_dir_scoped(&scope, None, Some(true)).expect("list root");
        let rel_paths: Vec<&str> = entries.iter().map(|e| e.relative_path.as_str()).collect();
        assert!(rel_paths.contains(&"constructs/pUC19.gb"));
        assert!(rel_paths.contains(&"traces/sample.ab1"));

        // 6. Delete file and confirm removal
        vault_delete_file_scoped(&scope, "constructs/pUC19.gb".to_string()).expect("delete file");
        assert!(vault_read_file_scoped(&scope, "constructs/pUC19.gb".to_string()).is_err());

        // Refusing to delete directory via delete_file
        assert!(vault_delete_file_scoped(&scope, "traces".to_string()).is_err());

        // Forbidden roots and symlink atomic_replace refusal
        assert!(scope.set_root(std::env::temp_dir()).is_err());
        #[cfg(unix)]
        {
            assert!(scope.set_root(PathBuf::from("/")).is_err());
            assert!(scope.set_root(PathBuf::from("/etc")).is_err());
        }
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            assert!(scope.set_root(home.clone()).is_err());
            assert!(scope.set_root(home.join(".ssh")).is_err());
        }
        #[cfg(unix)]
        {
            let victim = root.join("victim.txt");
            fs::write(&victim, "KEEP").unwrap();
            let link = root.join("sym.txt");
            std::os::unix::fs::symlink(&victim, &link).unwrap();
            let tmp = root.join("tmp.txt");
            fs::write(&tmp, "OVERWRITE").unwrap();
            assert!(atomic_replace_file(&tmp, &link).is_err());
            assert_eq!(fs::read_to_string(&victim).unwrap(), "KEEP");
        }

        let _ = fs::remove_dir_all(&root);
    }
}
