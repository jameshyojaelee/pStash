/**
 * Unified destination-aware file saving across Desktop (Tauri native Save As dialog +
 * optional default export folder), Chromium browsers (`showSaveFilePicker`), and
 * universal `<a download>` fallback.
 */

import { useSyncExternalStore } from "react";
import {
  getTauriInvoke,
  isOsiMobileHost,
  osiPlatform,
} from "../components/common/platform";

export const EXPORT_PREFS_KEY = "pstash.export-prefs.v1";

export interface ExportPrefs {
  askDestination: boolean;
  defaultDirectory: string | null;
  lastDirectory: string | null;
}

export type SaveFileMethod =
  | "tauri-dialog"
  | "tauri-default-dir"
  | "fs-access"
  | "browser-download"
  | "none";

export interface SaveFileResult {
  status: "saved" | "cancelled" | "error";
  method: SaveFileMethod;
  path?: string;
  directory?: string;
  error?: string;
}

export interface SaveExportFileOptions {
  filename: string;
  content: string | Uint8Array;
  mimeType?: string;
  filterName?: string;
  extensions?: string[];
  forceBrowserDownload?: boolean;
}

interface TauriExportSaveResult {
  saved: boolean;
  cancelled: boolean;
  path: string | null;
  directory: string | null;
}

interface SaveFilePickerOptions {
  id?: string;
  suggestedName?: string;
  types?: Array<{
    description?: string;
    accept: Record<string, string[]>;
  }>;
}

interface FileSystemWritableStreamLike {
  write(data: BlobPart): Promise<void>;
  close(): Promise<void>;
}

interface FileSystemFileHandleLike {
  createWritable(): Promise<FileSystemWritableStreamLike>;
}

type ShowSaveFilePickerFn = (
  options?: SaveFilePickerOptions,
) => Promise<FileSystemFileHandleLike>;

const DEFAULT_PREFS: ExportPrefs = {
  askDestination: true,
  defaultDirectory: null,
  lastDirectory: null,
};

const listeners = new Set<() => void>();
let currentPrefs: ExportPrefs = readPrefsFromStorage();
let storageListenerInstalled = false;

function readPrefsFromStorage(): ExportPrefs {
  if (typeof window === "undefined") return { ...DEFAULT_PREFS };
  try {
    const raw = window.localStorage.getItem(EXPORT_PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<ExportPrefs>;
    return {
      askDestination:
        typeof parsed.askDestination === "boolean"
          ? parsed.askDestination
          : DEFAULT_PREFS.askDestination,
      defaultDirectory:
        typeof parsed.defaultDirectory === "string" && parsed.defaultDirectory.trim()
          ? parsed.defaultDirectory
          : null,
      lastDirectory:
        typeof parsed.lastDirectory === "string" && parsed.lastDirectory.trim()
          ? parsed.lastDirectory
          : null,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function writePrefsToStorage(next: ExportPrefs): boolean {
  if (typeof window === "undefined") return false;
  try {
    window.localStorage.setItem(EXPORT_PREFS_KEY, JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

function emitChange(): void {
  for (const listener of listeners) listener();
}

function ensureStorageListener(): void {
  if (storageListenerInstalled || typeof window === "undefined") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === EXPORT_PREFS_KEY) {
      currentPrefs = readPrefsFromStorage();
      emitChange();
    }
  });
}

function updatePrefs(patch: Partial<ExportPrefs>): boolean {
  currentPrefs = { ...currentPrefs, ...patch };
  const ok = writePrefsToStorage(currentPrefs);
  emitChange();
  return ok;
}

export function getExportPrefs(): ExportPrefs {
  return currentPrefs;
}

export function resetExportPrefsCacheForTests(): void {
  currentPrefs = readPrefsFromStorage();
  emitChange();
}

export function useExportPrefs(): ExportPrefs {
  ensureStorageListener();
  return useSyncExternalStore(
    (onStoreChange) => {
      listeners.add(onStoreChange);
      return () => listeners.delete(onStoreChange);
    },
    () => currentPrefs,
    () => DEFAULT_PREFS,
  );
}

export function setAskExportDestination(askDestination: boolean): boolean {
  return updatePrefs({ askDestination });
}

export function setLastExportDirectory(lastDirectory: string | null): void {
  updatePrefs({ lastDirectory: lastDirectory?.trim() || null });
}

export async function pickDefaultExportFolder(): Promise<string | null> {
  const invoke = getTauriInvoke();
  if (!invoke) return null;
  const picked = await invoke<string | null>("export_pick_folder");
  if (picked) {
    updatePrefs({ defaultDirectory: picked, lastDirectory: picked });
  }
  return picked ?? null;
}

export async function clearDefaultExportFolder(): Promise<void> {
  const invoke = getTauriInvoke();
  if (invoke) {
    try {
      await invoke("export_clear_default_folder");
    } catch {
      // Clear local preference even if the backend call fails.
    }
  }
  updatePrefs({ defaultDirectory: null });
}

export interface InferredFileType {
  mimeType: string;
  filterName: string;
  extensions: string[];
}

const FILE_TYPE_MAP: ReadonlyArray<{
  suffixes: readonly string[];
  mimeType: string;
  filterName: string;
  extensions: string[];
}> = [
  { suffixes: [".pstash.json"], mimeType: "application/json;charset=utf-8", filterName: "pStash JSON", extensions: ["json"] },
  { suffixes: [".lims.json"], mimeType: "application/json;charset=utf-8", filterName: "pStash LIMS Snapshot", extensions: ["json"] },
  { suffixes: [".png"], mimeType: "image/png", filterName: "PNG Image", extensions: ["png"] },
  { suffixes: [".svg"], mimeType: "image/svg+xml;charset=utf-8", filterName: "SVG Vector Graphic", extensions: ["svg"] },
  { suffixes: [".pdf"], mimeType: "application/pdf", filterName: "PDF Document", extensions: ["pdf"] },
  { suffixes: [".zip"], mimeType: "application/zip", filterName: "ZIP Archive", extensions: ["zip"] },
  { suffixes: [".dna"], mimeType: "application/octet-stream", filterName: "SnapGene DNA", extensions: ["dna"] },
  { suffixes: [".gb", ".gbk"], mimeType: "text/plain;charset=utf-8", filterName: "GenBank Sequence", extensions: ["gb", "gbk"] },
  { suffixes: [".ape"], mimeType: "text/plain;charset=utf-8", filterName: "ApE Sequence", extensions: ["ape"] },
  { suffixes: [".fasta", ".fa", ".fna", ".faa"], mimeType: "text/plain;charset=utf-8", filterName: "FASTA Sequence", extensions: ["fasta", "fa"] },
  { suffixes: [".embl"], mimeType: "text/plain;charset=utf-8", filterName: "EMBL Sequence", extensions: ["embl"] },
  { suffixes: [".gff3", ".gff"], mimeType: "text/plain;charset=utf-8", filterName: "GFF3 Annotations", extensions: ["gff3", "gff"] },
  { suffixes: [".json"], mimeType: "application/json;charset=utf-8", filterName: "JSON File", extensions: ["json"] },
  { suffixes: [".csv"], mimeType: "text/csv;charset=utf-8", filterName: "CSV Spreadsheet", extensions: ["csv"] },
  { suffixes: [".tsv"], mimeType: "text/tab-separated-values;charset=utf-8", filterName: "TSV Table", extensions: ["tsv"] },
  { suffixes: [".md"], mimeType: "text/markdown;charset=utf-8", filterName: "Markdown Document", extensions: ["md"] },
  { suffixes: [".nwk"], mimeType: "text/plain;charset=utf-8", filterName: "Newick Tree", extensions: ["nwk"] },
  { suffixes: [".aln"], mimeType: "text/plain;charset=utf-8", filterName: "Alignment", extensions: ["aln"] },
  { suffixes: [".zpl"], mimeType: "text/plain;charset=utf-8", filterName: "ZPL Label", extensions: ["zpl"] },
  { suffixes: [".txt"], mimeType: "text/plain;charset=utf-8", filterName: "Text File", extensions: ["txt"] },
];

export function inferFileType(filename: string, explicitMimeType?: string): InferredFileType {
  const lower = filename.trim().toLowerCase();
  for (const entry of FILE_TYPE_MAP) {
    if (entry.suffixes.some((s) => lower.endsWith(s))) {
      return {
        mimeType: explicitMimeType || entry.mimeType,
        filterName: entry.filterName,
        extensions: [...entry.extensions],
      };
    }
  }
  const dot = lower.lastIndexOf(".");
  const ext = dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1).replace(/[^a-z0-9]/g, "") : "";
  return {
    mimeType: explicitMimeType || "application/octet-stream",
    filterName: ext ? `${ext.toUpperCase()} File` : "File",
    extensions: ext ? [ext] : [],
  };
}

/** Encode arbitrary bytes to base64 in chunks so large PNG/PDF/ZIP files never blow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 8192;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    let chunk = "";
    for (let j = 0; j < slice.length; j++) {
      chunk += String.fromCharCode(slice[j]);
    }
    binary += chunk;
  }
  return btoa(binary);
}

/** Decode a `data:` URL (base64 or percent-encoded) into raw bytes and MIME type. */
export function decodeDataUrl(dataUrl: string): { bytes: Uint8Array; mimeType: string } {
  const commaIdx = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || commaIdx === -1) {
    throw new Error("Invalid data URL");
  }
  const header = dataUrl.slice(5, commaIdx);
  const payload = dataUrl.slice(commaIdx + 1);
  const isBase64 = /;base64$/i.test(header);
  const mimeType = (isBase64 ? header.slice(0, -7) : header).trim() || "application/octet-stream";

  if (isBase64) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { bytes, mimeType };
  }

  const decoded = decodeURIComponent(payload);
  return { bytes: new TextEncoder().encode(decoded), mimeType };
}

function toBlobPart(content: string | Uint8Array): BlobPart {
  return typeof content === "string" ? content : content.slice();
}

function triggerBrowserDownload(
  filename: string,
  content: string | Uint8Array,
  mimeType: string,
): SaveFileResult {
  if (typeof document === "undefined" || typeof URL === "undefined") {
    return { status: "error", method: "none", error: "Downloads are unavailable in this environment." };
  }
  const blob = new Blob([toBlobPart(content)], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Delay revocation slightly so Safari / macOS WKWebView never aborts the read before saving.
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return { status: "saved", method: "browser-download" };
}

/**
 * Save a plot or exported file, prompting for destination folder when supported and enabled.
 */
export async function saveExportFile(options: SaveExportFileOptions): Promise<SaveFileResult> {
  const inferred = inferFileType(options.filename, options.mimeType);
  const mimeType = options.mimeType || inferred.mimeType;
  const filterName = options.filterName || inferred.filterName;
  const extensions =
    options.extensions && options.extensions.length > 0
      ? options.extensions
      : inferred.extensions;
  const prefs = getExportPrefs();

  // Path 0: OpenScienceInfra iOS/iPadOS Host Share Sheet (`plugin:osi-platform|save_or_share_file`).
  if (isOsiMobileHost()) {
    const bytes =
      typeof options.content === "string"
        ? new TextEncoder().encode(options.content)
        : options.content;
    const bytesBase64 = bytesToBase64(bytes);
    try {
      const res = await osiPlatform.saveOrShareFile({
        filename: options.filename,
        bytesBase64,
        mimeType,
      });
      return {
        status: "saved",
        method: "tauri-dialog",
        ...(res?.path ? { path: res.path } : {}),
      };
    } catch (err) {
      return {
        status: "error",
        method: "tauri-dialog",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Path 1: Tauri Desktop native Save As dialog or configured default export folder.
  const invoke = getTauriInvoke();
  if (invoke) {
    const saveToDefaultDir = !prefs.askDestination && Boolean(prefs.defaultDirectory);
    const isBinary = typeof options.content !== "string";
    try {
      const res = await invoke<TauriExportSaveResult>("export_save_file", {
        defaultFilename: options.filename,
        contentText: isBinary ? null : (options.content as string),
        contentBase64: isBinary ? bytesToBase64(options.content as Uint8Array) : null,
        filterName,
        extensions,
        initialDir: prefs.lastDirectory ?? prefs.defaultDirectory,
        saveToDefaultDir,
      });
      if (res.saved) {
        if (res.directory) updatePrefs({ lastDirectory: res.directory });
        return {
          status: "saved",
          method: saveToDefaultDir ? "tauri-default-dir" : "tauri-dialog",
          path: res.path ?? undefined,
          directory: res.directory ?? undefined,
        };
      }
      return { status: "cancelled", method: "tauri-dialog" };
    } catch (err) {
      return {
        status: "error",
        method: "tauri-dialog",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // Path 2: Chromium File System Access API (`showSaveFilePicker`).
  const win =
    typeof window !== "undefined"
      ? (window as Window & { showSaveFilePicker?: ShowSaveFilePickerFn })
      : null;
  const isAutomated = typeof navigator !== "undefined" && Boolean(navigator.webdriver);
  if (
    win &&
    typeof win.showSaveFilePicker === "function" &&
    prefs.askDestination &&
    !isAutomated &&
    !options.forceBrowserDownload
  ) {
    // Chromium rejects MIME parameters (e.g. `;charset=utf-8`) inside `types[].accept`.
    const cleanMime = mimeType.split(";")[0].trim() || "application/octet-stream";
    const dottedExts = extensions
      .map((ext) => ext.trim().replace(/^\./, "").toLowerCase())
      .filter((ext) => /^[a-z0-9]{1,16}$/.test(ext))
      .map((ext) => `.${ext}`);
    const pickerOpts: SaveFilePickerOptions = {
      id: "pstash-export",
      suggestedName: options.filename,
      ...(dottedExts.length > 0
        ? {
            types: [
              {
                description: filterName,
                accept: { [cleanMime]: dottedExts },
              },
            ],
          }
        : {}),
    };
    try {
      const handle = await win.showSaveFilePicker(pickerOpts);
      const writable = await handle.createWritable();
      await writable.write(toBlobPart(options.content));
      await writable.close();
      return { status: "saved", method: "fs-access" };
    } catch (err) {
      if (err && typeof err === "object" && "name" in err && err.name === "AbortError") {
        return { status: "cancelled", method: "fs-access" };
      }
      // Fall back to standard browser download for SecurityError / unsupported MIME type / etc.
    }
  }

  // Path 3: Universal `<a download>` fallback.
  return triggerBrowserDownload(options.filename, options.content, mimeType);
}

/** Decode a `data:` URL (e.g. canvas PNG) and save it through `saveExportFile`. */
export async function saveDataUrlFile(
  dataUrl: string,
  filename: string,
  options?: { filterName?: string; extensions?: string[] },
): Promise<SaveFileResult> {
  try {
    const { bytes, mimeType } = decodeDataUrl(dataUrl);
    return await saveExportFile({
      filename,
      content: bytes,
      mimeType,
      filterName: options?.filterName,
      extensions: options?.extensions,
    });
  } catch (err) {
    return {
      status: "error",
      method: "none",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const DEFAULT_MOBILE_PICK_EXTENSIONS = [
  "pstash",
  "dna",
  "gb",
  "gbk",
  "ape",
  "fasta",
  "fa",
  "fastq",
  "ab1",
  "json",
];

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Pick files via the native iOS UIDocumentPicker (`plugin:osi-platform|pick_files`)
 * and hydrate them from the shared OSI Vault into standard `File` instances.
 * Returns `null` when not running inside the OSI mobile host.
 */
export async function pickMobileFiles(
  extensions: string[] = DEFAULT_MOBILE_PICK_EXTENSIONS,
): Promise<File[] | null> {
  if (!isOsiMobileHost()) return null;
  const picked = await osiPlatform.pickFiles(extensions, true);
  if (!Array.isArray(picked) || picked.length === 0) return [];

  const files: File[] = [];
  for (const item of picked) {
    if (!item?.path) continue;
    const { bytesBase64 } = await osiPlatform.vaultReadBytes(item.path);
    const bytes = decodeBase64Bytes(bytesBase64);
    const copyBuf = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copyBuf).set(bytes);
    const name = item.name || item.path.split(/[/\\]/).pop() || "sequence.gb";
    files.push(new File([copyBuf], name));
  }
  return files;
}
