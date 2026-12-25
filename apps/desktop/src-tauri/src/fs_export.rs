use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::fs_vault::canonicalize_with_ancestor;

const MAX_EXPORT_BYTES: usize = 100 * 1024 * 1024; // 100 MiB
static EXPORT_TMP_SEQ: AtomicU64 = AtomicU64::new(1);

const COMPOUND_EXTENSIONS: &[&str] = &[".pstash.json", ".lims.json", ".fastq.gz", ".fq.gz"];

/// Tracks the user-approved default export folder and the most recent folder chosen
/// via a native Save As / folder picker dialog.
#[derive(Clone, Default)]
pub struct ApprovedExportDir {
    default_dir: Arc<Mutex<Option<PathBuf>>>,
    last_dir: Arc<Mutex<Option<PathBuf>>>,
}

impl ApprovedExportDir {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_default_dir(&self, dir: PathBuf) {
        let canonical = canonicalize_with_ancestor(&dir);
        if let Ok(mut guard) = self.default_dir.lock() {
            *guard = Some(canonical);
        }
    }

    pub fn clear_default_dir(&self) {
        if let Ok(mut guard) = self.default_dir.lock() {
            *guard = None;
        }
    }

    pub fn get_default_dir(&self) -> Option<PathBuf> {
        self.default_dir.lock().ok().and_then(|g| g.clone())
    }

    pub fn set_last_dir(&self, dir: PathBuf) {
        let canonical = canonicalize_with_ancestor(&dir);
        if let Ok(mut guard) = self.last_dir.lock() {
            *guard = Some(canonical);
        }
    }

    pub fn get_last_dir(&self) -> Option<PathBuf> {
        self.last_dir.lock().ok().and_then(|g| g.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExportSaveResult {
    pub saved: bool,
    pub cancelled: bool,
    pub path: Option<String>,
    pub directory: Option<String>,
}

/// Sanitize a suggested export filename so path traversal and invalid characters are stripped.
pub fn sanitize_export_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(raw);
    let cleaned: String = base
        .chars()
        .filter(|&ch| {
            !ch.is_control()
                && !matches!(
                    ch,
                    '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
                )
        })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.').trim();
    if trimmed.is_empty() {
        "pstash-export.txt".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Normalize dialog filter extensions (strip leading dots, lowercase, alphanumeric only, deduped).
pub fn sanitize_extensions(exts: Option<Vec<String>>) -> Vec<String> {
    let Some(list) = exts else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw in list {
        let stripped = raw.trim().trim_start_matches('.').to_ascii_lowercase();
        if stripped.is_empty() || stripped.len() > 16 {
            continue;
        }
        if !stripped.chars().all(|c| c.is_ascii_alphanumeric()) {
            continue;
        }
        if !out.contains(&stripped) {
            out.push(stripped);
        }
    }
    out
}

/// Decode either UTF-8 text or base64 binary export bytes with size limits.
pub fn decode_export_payload(
    content_text: Option<String>,
    content_base64: Option<String>,
) -> Result<Vec<u8>, String> {
    if let Some(b64) = content_base64 {
        // Rough upper bound before decoding to avoid huge transient allocations.
        let max_b64_len = (MAX_EXPORT_BYTES / 3 + 2) * 4;
        if b64.len() > max_b64_len {
            return Err(format!(
                "Export payload exceeds maximum allowed size ({} MiB)",
                MAX_EXPORT_BYTES / (1024 * 1024)
            ));
        }
        let bytes = BASE64
            .decode(b64.trim())
            .map_err(|e| format!("Invalid base64 export payload: {}", e))?;
        if bytes.len() > MAX_EXPORT_BYTES {
            return Err(format!(
                "Export payload exceeds maximum allowed size ({} MiB)",
                MAX_EXPORT_BYTES / (1024 * 1024)
            ));
        }
        return Ok(bytes);
    }

    if let Some(text) = content_text {
        let bytes = text.into_bytes();
        if bytes.len() > MAX_EXPORT_BYTES {
            return Err(format!(
                "Export payload exceeds maximum allowed size ({} MiB)",
                MAX_EXPORT_BYTES / (1024 * 1024)
            ));
        }
        return Ok(bytes);
    }

    Err("No export content provided".to_string())
}

/// Split a sanitized filename into `(stem, ext)`, preserving known compound extensions.
pub fn split_stem_and_ext(filename: &str) -> (&str, &str) {
    let lower = filename.to_ascii_lowercase();
    for ext in COMPOUND_EXTENSIONS {
        if lower.ends_with(ext) && filename.len() > ext.len() {
            let split_at = filename.len() - ext.len();
            return (&filename[..split_at], &filename[split_at..]);
        }
    }
    if let Some(idx) = filename.rfind('.') {
        if idx > 0 {
            return (&filename[..idx], &filename[idx..]);
        }
    }
    (filename, "")
}

/// Compute a non-colliding path inside `dir`, appending ` (1)`, ` (2)`, etc. if needed.
pub fn unique_path_in_dir(dir: &Path, safe_filename: &str) -> PathBuf {
    let first = dir.join(safe_filename);
    if fs::symlink_metadata(&first).is_err() {
        return first;
    }
    let (stem, ext) = split_stem_and_ext(safe_filename);
    for n in 1..=9999u32 {
        let candidate = dir.join(format!("{} ({}){}", stem, n, ext));
        if fs::symlink_metadata(&candidate).is_err() {
            return candidate;
        }
    }
    dir.join(format!("{}-{}{}", stem, std::process::id(), ext))
}

/// Atomically write `bytes` to `target` using a sibling temp file and rename.
pub fn write_export_atomic(target: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "Export destination has no parent directory".to_string())?;
    if !parent.exists() {
        return Err(format!(
            "Export directory does not exist: {}",
            parent.display()
        ));
    }
    if let Ok(parent_meta) = fs::symlink_metadata(parent) {
        if parent_meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to write export inside symlinked directory: {}",
                parent.display()
            ));
        }
    }
    if let Ok(target_meta) = fs::symlink_metadata(target) {
        if target_meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to overwrite symlink at export path: {}",
                target.display()
            ));
        }
        if !target_meta.file_type().is_file() {
            return Err(format!(
                "Refusing to overwrite non-regular file at export path: {}",
                target.display()
            ));
        }
    }

    let seq = EXPORT_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".pstash-export-{}-{}.tmp", std::process::id(), seq));

    let write_result = (|| -> Result<(), String> {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed creating temporary export file: {}", e))?;
        file.write_all(bytes)
            .map_err(|e| format!("Failed writing export file: {}", e))?;
        let _ = file.sync_all();
        drop(file);
        if let Ok(pre_rename_meta) = fs::symlink_metadata(target) {
            if pre_rename_meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing to overwrite symlink at export path: {}",
                    target.display()
                ));
            }
            if !pre_rename_meta.file_type().is_file() {
                return Err(format!(
                    "Refusing to overwrite non-regular file at export path: {}",
                    target.display()
                ));
            }
        }
        fs::rename(&tmp_path, target)
            .map_err(|e| format!("Failed saving export to \"{}\": {}", target.display(), e))?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_result
}

/// Resolve a safe, non-symlink, non-colliding file path inside an approved default directory.
pub fn resolve_default_export_target(
    approved_dir: &Path,
    safe_filename: &str,
) -> Result<PathBuf, String> {
    if !approved_dir.is_dir() {
        return Err(format!(
            "Default export folder does not exist: {}",
            approved_dir.display()
        ));
    }
    let canonical_dir = canonicalize_with_ancestor(approved_dir);
    let candidate = unique_path_in_dir(&canonical_dir, safe_filename);
    if !candidate.starts_with(&canonical_dir) {
        return Err("Resolved export path escapes default export folder".to_string());
    }
    if let Ok(meta) = fs::symlink_metadata(&candidate) {
        if meta.file_type().is_symlink() {
            return Err("Refusing to overwrite symlink in default export folder".to_string());
        }
    }
    Ok(candidate)
}

/// Opens a native OS folder picker to choose the default export folder for plots and files.
#[tauri::command]
pub async fn export_pick_folder(
    app: AppHandle,
    state: State<'_, ApprovedExportDir>,
) -> Result<Option<String>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choose Default Export Folder")
        .pick_folder(move |folder_path| {
            let resolved = folder_path.and_then(|fp| fp.into_path().ok());
            let _ = tx.send(resolved);
        });

    let picked = rx
        .await
        .map_err(|_| "Folder picker dialog was cancelled unexpectedly".to_string())?;

    if let Some(ref dir) = picked {
        state.set_default_dir(dir.clone());
        state.set_last_dir(dir.clone());
    }

    Ok(picked.map(|p| p.to_string_lossy().into_owned()))
}

/// Clears the configured default export folder so saves always prompt via Save As.
#[tauri::command]
pub fn export_clear_default_folder(state: State<'_, ApprovedExportDir>) {
    state.clear_default_dir();
}

/// Saves an exported plot or data file via the native OS Save As dialog, or directly
/// into the approved default export folder when requested.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_save_file(
    app: AppHandle,
    state: State<'_, ApprovedExportDir>,
    default_filename: String,
    content_text: Option<String>,
    content_base64: Option<String>,
    filter_name: Option<String>,
    extensions: Option<Vec<String>>,
    initial_dir: Option<String>,
    save_to_default_dir: Option<bool>,
) -> Result<ExportSaveResult, String> {
    let safe_name = sanitize_export_filename(&default_filename);
    let bytes = decode_export_payload(content_text, content_base64)?;

    if save_to_default_dir == Some(true) {
        if let Some(dir) = state.get_default_dir() {
            if dir.is_dir() {
                let target = resolve_default_export_target(&dir, &safe_name)?;
                let target_for_write = target.clone();
                let bytes_for_write = bytes;
                tokio::task::spawn_blocking(move || {
                    write_export_atomic(&target_for_write, &bytes_for_write)
                })
                .await
                .map_err(|e| format!("Failed joining export write task: {}", e))??;

                state.set_last_dir(dir.clone());
                return Ok(ExportSaveResult {
                    saved: true,
                    cancelled: false,
                    path: Some(target.to_string_lossy().into_owned()),
                    directory: Some(dir.to_string_lossy().into_owned()),
                });
            }
        }
    }

    let start_dir = state
        .get_last_dir()
        .filter(|d| d.is_dir())
        .or_else(|| state.get_default_dir().filter(|d| d.is_dir()))
        .or_else(|| {
            initial_dir
                .as_deref()
                .map(PathBuf::from)
                .filter(|d| d.is_dir())
        })
        .or_else(|| dirs::download_dir().filter(|d| d.is_dir()));

    let clean_exts = sanitize_extensions(extensions);
    let label = filter_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Export".to_string());

    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app
        .dialog()
        .file()
        .set_title("Save Export")
        .set_file_name(&safe_name);

    if let Some(dir) = start_dir {
        dialog = dialog.set_directory(dir);
    }

    let ext_refs: Vec<&str> = clean_exts.iter().map(|s| s.as_str()).collect();
    if !ext_refs.is_empty() {
        dialog = dialog.add_filter(&label, &ext_refs);
    }

    dialog.save_file(move |file_path| {
        let resolved = file_path.and_then(|fp| fp.into_path().ok());
        let _ = tx.send(resolved);
    });

    let picked = rx
        .await
        .map_err(|_| "Save dialog was cancelled unexpectedly".to_string())?;

    let Some(dest) = picked else {
        return Ok(ExportSaveResult {
            saved: false,
            cancelled: true,
            path: None,
            directory: None,
        });
    };

    let dest_for_write = dest.clone();
    tokio::task::spawn_blocking(move || write_export_atomic(&dest_for_write, &bytes))
        .await
        .map_err(|e| format!("Failed joining export write task: {}", e))??;

    let parent_str = dest.parent().map(|p| {
        state.set_last_dir(p.to_path_buf());
        p.to_string_lossy().into_owned()
    });

    Ok(ExportSaveResult {
        saved: true,
        cancelled: false,
        path: Some(dest.to_string_lossy().into_owned()),
        directory: parent_str,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{}-{}-{}", prefix, std::process::id(), nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn sanitize_export_filename_strips_traversal_and_invalid_chars() {
        assert_eq!(sanitize_export_filename("../../evil/map?.png"), "map.png");
        assert_eq!(sanitize_export_filename("...hidden:file*.svg"), "hiddenfile.svg");
        assert_eq!(sanitize_export_filename("///"), "pstash-export.txt");
        assert_eq!(sanitize_export_filename("pUC19.pstash.json"), "pUC19.pstash.json");
    }

    #[test]
    fn sanitize_extensions_normalizes_and_deduplicates() {
        let res = sanitize_extensions(Some(vec![
            ".PNG".into(),
            "png".into(),
            "svg".into(),
            "bad/ext".into(),
            "".into(),
            "thisextensionwaytoolong".into(),
        ]));
        assert_eq!(res, vec!["png", "svg"]);
    }

    #[test]
    fn decode_export_payload_handles_text_base64_and_errors() {
        let text = decode_export_payload(Some("ACGT".into()), None).unwrap();
        assert_eq!(text, b"ACGT");

        let b64 = BASE64.encode(b"\x89PNG");
        let bin = decode_export_payload(None, Some(b64)).unwrap();
        assert_eq!(bin, b"\x89PNG");

        assert!(decode_export_payload(None, Some("!!!not-base64!!!".into())).is_err());
        assert!(decode_export_payload(None, None).is_err());

        let oversized = "A".repeat((MAX_EXPORT_BYTES / 3 + 5) * 4);
        assert!(decode_export_payload(None, Some(oversized)).is_err());
    }

    #[test]
    fn unique_path_in_dir_preserves_compound_extensions() {
        let dir = make_temp_dir("pstash-export-unique");
        let first = unique_path_in_dir(&dir, "pUC19.pstash.json");
        assert_eq!(first.file_name().unwrap(), "pUC19.pstash.json");
        fs::write(&first, b"{}").unwrap();

        let second = unique_path_in_dir(&dir, "pUC19.pstash.json");
        assert_eq!(second.file_name().unwrap(), "pUC19 (1).pstash.json");

        let png1 = dir.join("map.png");
        fs::write(&png1, b"png").unwrap();
        let png2 = unique_path_in_dir(&dir, "map.png");
        assert_eq!(png2.file_name().unwrap(), "map (1).png");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_export_atomic_and_default_target_succeed() {
        let dir = make_temp_dir("pstash-export-write");
        let target = resolve_default_export_target(&dir, "plot.svg").unwrap();
        write_export_atomic(&target, b"<svg/>").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"<svg/>");

        let next = resolve_default_export_target(&dir, "plot.svg").unwrap();
        assert_eq!(next.file_name().unwrap(), "plot (1).svg");
        write_export_atomic(&next, b"<svg id='2'/>").unwrap();
        assert_eq!(fs::read(&next).unwrap(), b"<svg id='2'/>");

        let missing = dir.join("does-not-exist");
        assert!(resolve_default_export_target(&missing, "plot.svg").is_err());

        #[cfg(unix)]
        {
            let victim = dir.join("victim.txt");
            fs::write(&victim, b"keep-safe").unwrap();
            let sym = dir.join("evil-link.svg");
            std::os::unix::fs::symlink(&victim, &sym).unwrap();
            let err = write_export_atomic(&sym, b"overwritten").unwrap_err();
            assert!(err.contains("symlink"));
            assert_eq!(fs::read(&victim).unwrap(), b"keep-safe");
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
