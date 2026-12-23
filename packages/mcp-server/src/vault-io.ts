/**
 * Safe local pStash vault I/O manager.
 *
 * Reads and writes:
 * - Constructs: `.pstash.json`, `.dna`, `.rna`, `.prot`, `.gb`/`.gbk`/`.ape`, `.fa`/`.fasta`, `.embl`, `.gff3`, `.xdna`, `.geneious`, `.sbol`
 * - Sequencing reads/traces: `.ab1`/`.abi`/`.scf`/`.ztr`, `.fastq`/`.fq`/`.fastq.gz`, `.fa`/`.fasta`
 * - Vault libraries: `oligos.json`, `notes/*.md`, `preferences.json` (or `.pstash/preferences.json`),
 *   `.pstash/custom-features.json`, `.pstash/enzyme-sets.json`
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type Ab1TraceData,
  type Construct,
  type CustomEnzymeSet,
  type CustomFeatureEntry,
  type ExistingVaultState,
  type ExportFormat,
  type ImportedCrisprEntry,
  type ImportedLabNote,
  type ImportedOligoEntry,
  type MigrationFileEntry,
  type NanoporeReadInput,
  type UserPreferencesMigration,
  parseFasta,
  parseFastq,
  parseMultipleConstructs,
  parseTrace,
  serializeConstruct,
  writeEmbl,
  writeFasta,
  writeGenBank,
  writeGff3,
  writePstash,
} from "@pstash/bio-core";

export const DEFAULT_OSI_VAULT_DIR = path.join(os.homedir(), "OSI-Vault");

function sha256Hex(bytes: Uint8Array | Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/**
 * Atomically write a file inside its parent directory using a hidden temp file,
 * `fs.fsyncSync(fd)`, optional POSIX `mode`, and `fs.renameSync`.
 * Rejects symlinks on the target path and cleans up the temp file on any failure.
 */
export function atomicWriteFileSync(
  absPath: string,
  content: string | Uint8Array,
  mode?: number,
): void {
  const dir = path.dirname(absPath);
  fs.mkdirSync(dir, { recursive: true });
  try {
    if (fs.lstatSync(absPath).isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink "${absPath}"`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  const base = path.basename(absPath);
  const tmpName = `.${base}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  const buf =
    typeof content === "string"
      ? Buffer.from(content, "utf8")
      : Buffer.from(content.buffer, content.byteOffset, content.byteLength);

  let fd: number | undefined;
  try {
    const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
    fd = fs.openSync(tmpPath, flags, mode ?? 0o666);
    let written = 0;
    while (written < buf.length) {
      written += fs.writeSync(fd, buf, written, buf.length - written);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    if (mode !== undefined && process.platform !== "win32") {
      fs.chmodSync(tmpPath, mode);
    }

    try {
      if (fs.lstatSync(absPath).isSymbolicLink()) {
        throw new Error(`Refusing to write through symlink "${absPath}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    fs.renameSync(tmpPath, absPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure during error cleanup
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

export interface VaultConstructSummary {
  id: string;
  name: string;
  relativePath: string;
  address: string;
  absolutePath: string;
  format: string;
  length: number;
  topology: Construct["topology"];
  moleculeType: Construct["moleculeType"];
  featureCount: number;
  primerCount: number;
  verificationStatus: string;
  tags: string[];
  updatedAt: string;
  recordIndex: number;
  recordCount: number;
}

export interface VaultNoteSummary {
  id: string;
  title: string;
  relativePath: string;
  absolutePath: string;
}

const CONSTRUCT_EXTENSIONS = new Set([
  ".pstash.json",
  ".dna",
  ".rna",
  ".prot",
  ".gb",
  ".gbk",
  ".genbank",
  ".gp",
  ".ape",
  ".fa",
  ".fasta",
  ".fas",
  ".fna",
  ".faa",
  ".embl",
  ".emb",
  ".gff3",
  ".gff",
  ".xdna",
  ".geneious",
  ".sbol",
]);

const MULTI_RECORD_FORMATS = new Set<ExportFormat>([
  "genbank",
  "ape",
  "fasta",
  "embl",
  "gff3",
]);

export function serializeMultipleConstructsLocal(
  constructs: readonly Construct[],
  format: ExportFormat,
): string | Uint8Array {
  if (constructs.length === 0) {
    throw new Error("Cannot serialize an empty construct list.");
  }
  if (constructs.length === 1) {
    return format === "pstash"
      ? writePstash(constructs[0], true)
      : serializeConstruct(constructs[0], format);
  }
  switch (format) {
    case "fasta":
      return writeFasta([...constructs]);
    case "genbank":
      return `${constructs.map((c) => writeGenBank(c, { apeColors: false }).trimEnd()).join("\n")}\n`;
    case "ape":
      return `${constructs.map((c) => writeGenBank(c, { apeColors: true }).trimEnd()).join("\n")}\n`;
    case "embl":
      return `${constructs.map((c) => writeEmbl(c).trimEnd()).join("\n")}\n`;
    case "gff3": {
      const featureLines: string[] = ["##gff-version 3"];
      const fastaConstructs: Construct[] = [];
      for (const c of constructs) {
        const body = writeGff3(c, { includeFasta: false }).trimEnd();
        const lines = body.split(/\r?\n/).filter((line) => line !== "##gff-version 3");
        featureLines.push(...lines);
        if (c.sequence.length > 0) {
          const seqId = c.name.replace(/\s+/g, "_") || "construct";
          fastaConstructs.push({ ...c, name: seqId });
        }
      }
      if (fastaConstructs.length > 0) {
        featureLines.push("##FASTA");
        featureLines.push(writeFasta(fastaConstructs).trimEnd());
      }
      return `${featureLines.join("\n")}\n`;
    }
    default:
      throw new Error(
        `Format "${format}" does not support storing multiple constructs (${constructs.length} records) in a single file.`,
      );
  }
}

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".pstash",
  "originals",
  "dist",
]);

function isConstructFilename(filename: string): boolean {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pstash.json")) return true;
  const ext = path.extname(lower);
  return CONSTRUCT_EXTENSIONS.has(ext);
}

export function sanitizeFilename(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 120) : "construct";
}

export function extensionForFormat(format: ExportFormat | "svg"): string {
  switch (format) {
    case "pstash":
      return ".pstash.json";
    case "dna":
      return ".dna";
    case "rna":
      return ".rna";
    case "prot":
      return ".prot";
    case "genbank":
      return ".gb";
    case "ape":
      return ".ape";
    case "fasta":
      return ".fa";
    case "embl":
      return ".embl";
    case "gff3":
      return ".gff3";
    case "svg":
      return ".svg";
  }
}

export function formatFromFilename(filename: string): ExportFormat | "svg" {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pstash.json")) return "pstash";
  const ext = path.extname(lower);
  switch (ext) {
    case ".dna":
      return "dna";
    case ".rna":
      return "rna";
    case ".prot":
      return "prot";
    case ".gb":
    case ".gbk":
    case ".genbank":
    case ".gp":
      return "genbank";
    case ".ape":
      return "ape";
    case ".fa":
    case ".fasta":
    case ".fas":
    case ".fna":
    case ".faa":
      return "fasta";
    case ".embl":
    case ".emb":
      return "embl";
    case ".gff3":
    case ".gff":
      return "gff3";
    case ".svg":
      return "svg";
    default:
      return "pstash";
  }
}

export interface VaultManagerOptions {
  /**
   * Explicitly opt in to reading/writing/migrating paths outside `rootDir`.
   * Defaults to `false` (strict vault containment).
   */
  allowExternalPaths?: boolean;
}

interface LoadedVaultConstruct {
  construct: Construct;
  relativePath: string;
  absolutePath: string;
  sourceRecordIndex: number;
  sourceRecordCount: number;
  fileMtimeMs?: number;
  fileSize?: number;
  fileSha256?: string;
}

const MAX_SYMLINK_DEPTH = 40;

function canonicalizePath(targetPath: string, seen = new Set<string>()): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // Handle dangling symlinks explicitly so they cannot escape vault containment.
    try {
      const st = fs.lstatSync(resolved);
      if (st.isSymbolicLink()) {
        if (seen.has(resolved) || seen.size >= MAX_SYMLINK_DEPTH) {
          throw new Error(`Symlink cycle detected while resolving "${resolved}".`);
        }
        seen.add(resolved);
        const linkTarget = fs.readlinkSync(resolved);
        const nextTarget = path.isAbsolute(linkTarget)
          ? linkTarget
          : path.resolve(path.dirname(resolved), linkTarget);
        return canonicalizePath(nextTarget, seen);
      }
    } catch (err) {
      if (err instanceof Error && /Symlink cycle/i.test(err.message)) {
        throw err;
      }
    }

    // Target does not exist yet: canonicalize nearest existing/symlink ancestor.
    const missingSegments: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      missingSegments.unshift(path.basename(current));
      current = parent;
      try {
        const realParent = fs.realpathSync(current);
        return path.join(realParent, ...missingSegments);
      } catch {
        try {
          const st = fs.lstatSync(current);
          if (st.isSymbolicLink()) {
            const realCurrent = canonicalizePath(current, seen);
            return path.join(realCurrent, ...missingSegments);
          }
        } catch (err) {
          if (err instanceof Error && /Symlink cycle/i.test(err.message)) {
            throw err;
          }
        }
      }
    }
  }
}

export function sanitizeRelativeSubpath(raw: string, label = "path"): string {
  const normalized = raw.replace(/\\/g, "/").replace(/\0/g, "").trim();
  if (!normalized) return "";
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Unsafe absolute ${label} "${raw}" rejected (ZIP-slip protection).`);
  }
  const rawSegments = normalized.split("/");
  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    const trimmed = seg.trim();
    if (!trimmed || trimmed === ".") continue;
    if (trimmed === "..") {
      throw new Error(`Unsafe parent traversal ".." in ${label} "${raw}" rejected (ZIP-slip protection).`);
    }
    cleanSegments.push(trimmed);
  }
  return cleanSegments.join("/");
}

export class VaultManager {
  readonly rootDir: string;
  readonly allowExternalPaths: boolean;
  private lastLoadedConstructs: LoadedVaultConstruct[] | null = null;

  constructor(vaultDir?: string, options?: VaultManagerOptions) {
    this.rootDir = path.resolve(vaultDir ?? process.env.PSTASH_VAULT ?? DEFAULT_OSI_VAULT_DIR);
    this.allowExternalPaths = Boolean(options?.allowExternalPaths);
  }

  ensureVaultDir(): void {
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  /**
   * Resolve a path strictly inside the vault (preventing path traversal and symlink escapes).
   * Paths outside `rootDir` are permitted only when `allowOutsideVault` (or `this.allowExternalPaths`) is true.
   */
  resolvePath(targetPath: string, allowOutsideVault?: boolean): string {
    const allowExternal = allowOutsideVault ?? this.allowExternalPaths;
    if (path.isAbsolute(targetPath)) {
      const normalized = path.resolve(targetPath);
      if (!allowExternal && !this.isInsideVault(normalized)) {
        throw new Error(`Path "${targetPath}" is outside the configured vault "${this.rootDir}"`);
      }
      return normalized;
    }
    const resolved = path.resolve(this.rootDir, targetPath);
    if (!allowExternal && !this.isInsideVault(resolved)) {
      throw new Error(`Relative path "${targetPath}" escapes the vault root`);
    }
    return resolved;
  }

  isInsideVault(absPath: string): boolean {
    try {
      const canonicalRoot = canonicalizePath(this.rootDir);
      const canonicalTarget = canonicalizePath(absPath);
      const rel = path.relative(canonicalRoot, canonicalTarget);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    } catch {
      return false;
    }
  }

  /** List all parseable construct files in the vault. */
  listConstructs(options?: { folder?: string; tag?: string; query?: string }): VaultConstructSummary[] {
    if (!fs.existsSync(this.rootDir)) return [];

    const startDir = options?.folder ? this.resolvePath(options.folder) : this.rootDir;
    if (!fs.existsSync(startDir)) return [];

    const files = this.walkConstructFiles(startDir);
    const summaries: VaultConstructSummary[] = [];

    for (const absPath of files) {
      try {
        const bytes = fs.readFileSync(absPath);
        const records = parseMultipleConstructs(new Uint8Array(bytes), path.basename(absPath));
        const relPath = path.relative(this.rootDir, absPath).split(path.sep).join("/");

        for (let recordIndex = 0; recordIndex < records.length; recordIndex++) {
          const construct = records[recordIndex];
          if (options?.tag) {
            const wanted = options.tag.toLowerCase();
            if (!construct.metadata.tags.some((t) => t.toLowerCase() === wanted)) {
              continue;
            }
          }
          if (options?.query) {
            const q = options.query.toLowerCase();
            const match =
              construct.name.toLowerCase().includes(q) ||
              construct.id.toLowerCase().includes(q) ||
              relPath.toLowerCase().includes(q) ||
              (construct.description?.toLowerCase().includes(q) ?? false);
            if (!match) continue;
          }

          summaries.push({
            id: construct.id,
            name: construct.name,
            relativePath: relPath,
            address: records.length > 1 ? `${relPath}#${recordIndex}` : relPath,
            absolutePath: absPath,
            format: formatFromFilename(absPath),
            length: construct.sequence.length,
            topology: construct.topology,
            moleculeType: construct.moleculeType,
            featureCount: construct.features.length,
            primerCount: construct.primers.length,
            verificationStatus: construct.metadata.inventory?.sequenceVerified ?? "unverified",
            tags: construct.metadata.tags,
            updatedAt: construct.metadata.updatedAt,
            recordIndex,
            recordCount: records.length,
          });
        }
      } catch {
        // Ignore non-construct files gracefully
      }
    }

    summaries.sort(
      (a, b) => a.relativePath.localeCompare(b.relativePath) || a.recordIndex - b.recordIndex,
    );
    return summaries;
  }

  private resolveDirectFileCandidates(rawPath: string): string[] {
    const directCandidates: string[] = [];
    if (path.isAbsolute(rawPath)) {
      directCandidates.push(this.resolvePath(rawPath));
    } else {
      const hasPathTraversal = /(^|[\\/])\.\.([\\/]|$)/.test(rawPath);
      if (hasPathTraversal) {
        directCandidates.push(this.resolvePath(rawPath));
      } else {
        try {
          directCandidates.push(this.resolvePath(rawPath));
        } catch {
          // ignore invalid relative path
        }
        if (!rawPath.endsWith(".pstash.json")) {
          try {
            directCandidates.push(this.resolvePath(`${rawPath}.pstash.json`));
          } catch {
            // ignore
          }
        }
      }
    }
    return directCandidates;
  }

  private selectRecordFromFile(
    candidate: string,
    rawRef: string,
    selector?: string,
  ): {
    construct: Construct;
    absolutePath: string;
    relativePath: string;
    sourceRecordIndex: number;
    sourceRecordCount: number;
    fileMtimeMs: number;
    fileSha256: string;
  } {
    if (!this.allowExternalPaths && !this.isInsideVault(candidate)) {
      throw new Error(`Path "${rawRef}" escapes the configured vault "${this.rootDir}" via symlink.`);
    }
    const stat = fs.statSync(candidate);
    const bytes = fs.readFileSync(candidate);
    const fileSha256 = sha256Hex(bytes);
    const fileMtimeMs = stat.mtimeMs;
    const records = parseMultipleConstructs(new Uint8Array(bytes), path.basename(candidate));
    if (records.length === 0) {
      throw new Error(`No construct records found in "${rawRef}".`);
    }
    const rel = this.isInsideVault(candidate)
      ? path.relative(this.rootDir, candidate).split(path.sep).join("/")
      : candidate;

    if (selector === undefined) {
      return {
        construct: records[0],
        absolutePath: candidate,
        relativePath: rel,
        sourceRecordIndex: 0,
        sourceRecordCount: records.length,
        fileMtimeMs,
        fileSha256,
      };
    }

    const trimmedSelector = selector.trim();
    if (/^\d+$/.test(trimmedSelector)) {
      const idx = Number.parseInt(trimmedSelector, 10);
      if (idx < 0 || idx >= records.length) {
        throw new Error(
          `Record index #${idx} out of range for "${rel}" (contains ${records.length} record(s): 0..${records.length - 1}).`,
        );
      }
      return {
        construct: records[idx],
        absolutePath: candidate,
        relativePath: rel,
        sourceRecordIndex: idx,
        sourceRecordCount: records.length,
        fileMtimeMs,
        fileSha256,
      };
    }

    const lowerSel = trimmedSelector.toLowerCase();
    const idMatches = records
      .map((construct, index) => ({ construct, index }))
      .filter((item) => item.construct.id.toLowerCase() === lowerSel);
    if (idMatches.length === 1) {
      return {
        construct: idMatches[0].construct,
        absolutePath: candidate,
        relativePath: rel,
        sourceRecordIndex: idMatches[0].index,
        sourceRecordCount: records.length,
        fileMtimeMs,
        fileSha256,
      };
    }

    const nameMatches = records
      .map((construct, index) => ({ construct, index }))
      .filter((item) => item.construct.name.toLowerCase() === lowerSel);
    if (nameMatches.length === 1) {
      return {
        construct: nameMatches[0].construct,
        absolutePath: candidate,
        relativePath: rel,
        sourceRecordIndex: nameMatches[0].index,
        sourceRecordCount: records.length,
        fileMtimeMs,
        fileSha256,
      };
    }
    if (nameMatches.length > 1) {
      throw new Error(
        `Ambiguous record selector "#${trimmedSelector}" in "${rel}" matches ${nameMatches.length} records. Use a 0-based index (e.g. "${rel}#${nameMatches[0].index}").`,
      );
    }

    throw new Error(
      `Record "${trimmedSelector}" not found in "${rel}". Available records: ${records.map((r, i) => `#${i}:${r.name}`).join(", ")}.`,
    );
  }

  /**
   * Load a construct by exact path (relative to vault, or absolute if `allowExternalPaths`),
   * multi-record selector (`file.gb#RecordName` or `file.gb#1`), construct ID, construct name,
   * or filename stem.
   */
  loadConstruct(ref: string): {
    construct: Construct;
    absolutePath: string;
    relativePath: string;
    sourceRecordIndex?: number;
    sourceRecordCount?: number;
    fileMtimeMs?: number;
    fileSha256?: string;
  } {
    const trimmed = ref.trim();
    if (!trimmed) {
      throw new Error("Construct reference must be a non-empty name, ID, or file path.");
    }

    // 1. Direct file path (enforcing vault containment unless allowExternalPaths is enabled)
    for (const candidate of this.resolveDirectFileCandidates(trimmed)) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return this.selectRecordFromFile(candidate, ref);
      }
    }

    // 1b. Direct file path with `#RecordName` or `#<index>` multi-record selector
    const hashIdx = trimmed.lastIndexOf("#");
    if (hashIdx > 0 && hashIdx < trimmed.length - 1) {
      const filePart = trimmed.slice(0, hashIdx);
      const selectorPart = trimmed.slice(hashIdx + 1);
      for (const candidate of this.resolveDirectFileCandidates(filePart)) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return this.selectRecordFromFile(candidate, ref, selectorPart);
        }
      }
    }

    // 2. Search all vault construct records (#0..N) by ID, exact name, or filename stem
    const lowerRef = trimmed.toLowerCase();
    const loadedAll = this.loadAllVaultConstructs();

    const idMatches = loadedAll.filter((entry) => entry.construct.id.toLowerCase() === lowerRef);
    if (idMatches.length === 1) {
      return idMatches[0];
    }
    if (idMatches.length > 1) {
      throw new Error(
        `Ambiguous construct ID "${ref}" matches multiple vault records: ${idMatches.map((m) => `${m.relativePath}#${m.sourceRecordIndex}`).join(", ")}. Specify a relative file path (with #index for multi-record files).`,
      );
    }

    const exactNameMatches = loadedAll.filter(
      (entry) => entry.construct.name.toLowerCase() === lowerRef,
    );
    if (exactNameMatches.length === 1) {
      return exactNameMatches[0];
    }
    if (exactNameMatches.length > 1) {
      throw new Error(
        `Ambiguous construct reference "${ref}" matches ${exactNameMatches.length} vault records: ${exactNameMatches.map((m) => (m.sourceRecordCount > 1 ? `${m.relativePath}#${m.sourceRecordIndex}` : m.relativePath)).join(", ")}. Specify a relative file path or construct ID.`,
      );
    }

    const fileMatches = loadedAll.filter((entry) => {
      const base = path.basename(entry.absolutePath).toLowerCase();
      const stem = base.replace(/\.pstash\.json$/i, "").replace(/\.[^.]+$/, "");
      return base === lowerRef || stem === lowerRef;
    });

    if (fileMatches.length === 1) {
      return fileMatches[0];
    }
    if (fileMatches.length > 1) {
      const uniqueFiles = new Set(fileMatches.map((m) => m.absolutePath));
      if (uniqueFiles.size === 1) {
        return fileMatches[0];
      }
      throw new Error(
        `Ambiguous construct reference "${ref}" matches ${uniqueFiles.size} vault files: ${Array.from(new Set(fileMatches.map((m) => m.relativePath))).join(", ")}. Specify a relative file path or construct ID.`,
      );
    }

    throw new Error(`Construct "${ref}" not found in vault "${this.rootDir}".`);
  }

  /** Compute the resolved save target path and format without writing to disk. */
  resolveSaveTargetPath(
    constructName: string,
    options?: { relativePath?: string; folder?: string; format?: ExportFormat },
  ): { absolutePath: string; relativePath: string; format: ExportFormat } {
    const format: ExportFormat =
      options?.format ??
      (options?.relativePath
        ? formatFromFilename(options.relativePath) === "svg"
          ? "pstash"
          : (formatFromFilename(options.relativePath) as ExportFormat)
        : "pstash");

    let relPath = options?.relativePath;
    if (!relPath) {
      const ext = extensionForFormat(format);
      const fileName = `${sanitizeFilename(constructName)}${ext}`;
      relPath = options?.folder ? path.join(options.folder, fileName) : fileName;
    }

    const absPath = options?.relativePath
      ? this.resolvePath(relPath)
      : this.resolvePath(relPath, false);

    const normalizedRel = this.isInsideVault(absPath)
      ? path.relative(this.rootDir, absPath).split(path.sep).join("/")
      : absPath;

    return { absolutePath: absPath, relativePath: normalizedRel, format };
  }

  /**
   * Save a construct inside the vault (defaults to `<sanitized-name>.pstash.json`).
   * When overwriting an existing multi-record file (GenBank/ApE/FASTA/EMBL/GFF3),
   * replaces ONLY the matching record so untouched records #2..N are NEVER deleted.
   */
  saveConstruct(
    construct: Construct,
    options?: {
      relativePath?: string;
      folder?: string;
      format?: ExportFormat;
      sourceRecordIndex?: number;
      expectedSha256?: string;
      expectedMtimeMs?: number;
    },
  ): { absolutePath: string; relativePath: string } {
    this.ensureVaultDir();
    const { absolutePath: absPath, relativePath, format } = this.resolveSaveTargetPath(
      construct.name,
      options,
    );
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    // Refuse to overwrite through an existing symlink (even one pointing inside the vault)
    try {
      if (fs.lstatSync(absPath).isSymbolicLink()) {
        throw new Error(`Refusing to write construct through symlink "${relativePath}"`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }

    // Optimistic concurrency lock check
    if (options?.expectedSha256 !== undefined || options?.expectedMtimeMs !== undefined) {
      if (!fs.existsSync(absPath)) {
        throw new Error(
          `CONCURRENT_MODIFICATION_REFUSED: Target construct file "${relativePath}" was deleted or moved on disk before save.`,
        );
      }
      const curStat = fs.statSync(absPath);
      const curBytes = fs.readFileSync(absPath);
      const curSha = sha256Hex(curBytes);
      if (options.expectedSha256 !== undefined && curSha !== options.expectedSha256) {
        throw new Error(
          `CONCURRENT_MODIFICATION_REFUSED: Construct file "${relativePath}" changed on disk (SHA-256 mismatch) since it was loaded.`,
        );
      }
      if (
        options.expectedMtimeMs !== undefined &&
        Math.abs(curStat.mtimeMs - options.expectedMtimeMs) > 1 &&
        (options.expectedSha256 === undefined || curSha !== options.expectedSha256)
      ) {
        throw new Error(
          `CONCURRENT_MODIFICATION_REFUSED: Construct file "${relativePath}" mtime changed on disk since it was loaded.`,
        );
      }
    }

    let serialized: string | Uint8Array | undefined;
    if (
      MULTI_RECORD_FORMATS.has(format) &&
      fs.existsSync(absPath) &&
      fs.statSync(absPath).isFile()
    ) {
      let existingBytes: Buffer;
      let existingRecords: Construct[];
      try {
        existingBytes = fs.readFileSync(absPath);
        existingRecords = parseMultipleConstructs(
          new Uint8Array(existingBytes),
          path.basename(absPath),
        );
      } catch (parseErr) {
        const reason = parseErr instanceof Error ? parseErr.message : String(parseErr);
        throw new Error(
          `PARSE_ERROR_REFUSED: Refusing to overwrite unreadable multi-record file "${relativePath}": ${reason}`,
        );
      }
      if (
        existingRecords.length === 0 ||
        (existingBytes.length > 0 && existingRecords.every((r) => r.sequence.length === 0))
      ) {
        throw new Error(
          `PARSE_ERROR_REFUSED: Refusing to overwrite unreadable multi-record file "${relativePath}" (no valid sequence records parsed).`,
        );
      }
      if (existingRecords.length > 1) {
        let targetIdx = -1;
        if (
          options?.sourceRecordIndex !== undefined &&
          options.sourceRecordIndex >= 0 &&
          options.sourceRecordIndex < existingRecords.length
        ) {
          targetIdx = options.sourceRecordIndex;
        }
        if (targetIdx === -1) {
          targetIdx = existingRecords.findIndex((r) => r.id === construct.id);
        }
        if (targetIdx === -1) {
          const lowerName = construct.name.toLowerCase();
          targetIdx = existingRecords.findIndex((r) => r.name.toLowerCase() === lowerName);
        }
        const nextRecords = [...existingRecords];
        if (targetIdx >= 0) {
          nextRecords[targetIdx] = construct;
        } else {
          nextRecords.push(construct);
        }
        serialized = serializeMultipleConstructsLocal(nextRecords, format);
      }
    }

    if (serialized === undefined) {
      serialized =
        format === "pstash" ? writePstash(construct, true) : serializeConstruct(construct, format);
    }

    atomicWriteFileSync(absPath, serialized);

    return {
      absolutePath: absPath,
      relativePath,
    };
  }

  /** Write arbitrary text or binary output file (strictly inside vault unless allowOutsideVault/allowExternalPaths is true). */
  writeOutputFile(
    targetPath: string,
    content: string | Uint8Array,
    allowOutsideVault?: boolean,
  ): string {
    const absPath = this.resolvePath(targetPath, allowOutsideVault);
    atomicWriteFileSync(absPath, content);
    return absPath;
  }

  /**
   * Publish a set of output files as ONE new run directory under `targetBaseDir`.
   *
   * Every file is written into a hidden staging directory inside the base directory (same filesystem) and the finished
   * set is made visible with a single rename to `<runPrefix>-<UTC timestamp>-<8 hex>`. A failure or interruption removes
   * the staging directory and leaves every earlier run and every other file in the base directory untouched, so a run is
   * never a mix of two plans and never sits beside stale sheets from an earlier one. The base directory and each existing
   * component between the vault root and it must not be a symlink (checked immediately before use, not atomically).
   */
  writeOutputDirectory(
    targetBaseDir: string,
    files: Record<string, string | Uint8Array>,
    allowOutsideVault = false,
    options: { runPrefix?: string; onBeforeWriteFile?: (name: string) => void } = {},
  ): { runDir: string; absoluteRunDir: string; writtenPaths: string[] } {
    const baseAbs = this.resolvePath(targetBaseDir, allowOutsideVault);
    for (const name of Object.keys(files)) {
      if (name === "" || name === "." || name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0")) {
        throw new Error(`Unsafe output file name "${name.replace(/\0/g, "\\0")}"`);
      }
    }
    const rejectLink = (p: string): void => {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(p);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
        throw err;
      }
      if (st.isSymbolicLink()) throw new Error(`Refusing to write through symlink "${p}"`);
      if (!st.isDirectory()) throw new Error(`Output path "${p}" exists and is not a directory`);
    };
    const rel = path.relative(this.rootDir, baseAbs);
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      let cur = this.rootDir;
      for (const part of rel.split(path.sep)) {
        cur = path.join(cur, part);
        rejectLink(cur);
      }
    } else {
      rejectLink(baseAbs);
    }
    fs.mkdirSync(baseAbs, { recursive: true });
    rejectLink(baseAbs);

    const stage = fs.mkdtempSync(path.join(baseAbs, ".pstash-order-stage-"));
    try {
      const writtenNames: string[] = [];
      for (const [name, content] of Object.entries(files)) {
        options.onBeforeWriteFile?.(name);
        if (typeof content === "string") fs.writeFileSync(path.join(stage, name), content, "utf8");
        else fs.writeFileSync(path.join(stage, name), content);
        writtenNames.push(name);
      }
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
      const runName = `${options.runPrefix ?? "run"}-${stamp}-${crypto.randomBytes(4).toString("hex")}`;
      const finalDir = path.join(baseAbs, runName);
      if (fs.existsSync(finalDir)) throw new Error(`Run directory "${runName}" already exists`);
      fs.renameSync(stage, finalDir);
      const relRun = path.relative(this.rootDir, finalDir);
      return {
        runDir: relRun.startsWith("..") || path.isAbsolute(relRun) ? finalDir : relRun.split(path.sep).join("/"),
        absoluteRunDir: finalDir,
        writtenPaths: writtenNames.map((n) => path.join(finalDir, n)),
      };
    } catch (err) {
      fs.rmSync(stage, { recursive: true, force: true });
      throw err;
    }
  }

  /** Load a Sanger chromatogram trace (`.ab1`, `.scf`, `.ztr`). */
  loadTrace(filePath: string): Ab1TraceData {
    const absPath = this.resolvePath(filePath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Trace file not found: ${absPath}`);
    }
    const bytes = fs.readFileSync(absPath);
    return parseTrace(new Uint8Array(bytes), path.basename(absPath));
  }

  /** Load Nanopore/Plasmidsaurus FASTQ or FASTA reads from a file path. */
  loadSequencingReads(filePath: string): NanoporeReadInput[] {
    const absPath = this.resolvePath(filePath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Read file not found: ${absPath}`);
    }
    const bytes = new Uint8Array(fs.readFileSync(absPath));
    const lower = absPath.toLowerCase();
    if (
      lower.endsWith(".fastq") ||
      lower.endsWith(".fq") ||
      lower.endsWith(".fastq.gz") ||
      lower.endsWith(".fq.gz")
    ) {
      return parseFastq(bytes).map((r) => ({
        id: r.id,
        sequence: r.sequence,
        qualities: r.qualities,
      }));
    }
    if (
      lower.endsWith(".fa") ||
      lower.endsWith(".fasta") ||
      lower.endsWith(".fna") ||
      lower.endsWith(".fas")
    ) {
      return parseFasta(bytes, path.basename(absPath)).map((c) => ({
        id: c.name,
        sequence: c.sequence,
      }));
    }
    // Auto-sniff: try FASTQ first if starts with '@' or gzip, else FASTA
    if ((bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) || bytes[0] === 0x40) {
      return parseFastq(bytes).map((r) => ({
        id: r.id,
        sequence: r.sequence,
        qualities: r.qualities,
      }));
    }
    return parseFasta(bytes, path.basename(absPath)).map((c) => ({
      id: c.name,
      sequence: c.sequence,
    }));
  }

  // ---- Vault Libraries: Oligos, Custom Features, Enzyme Sets, Preferences, Notes ----

  readOligos(): ImportedOligoEntry[] {
    const p = path.join(this.rootDir, "oligos.json");
    if (!fs.existsSync(p)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
    } catch (err) {
      throw new Error(
        `PARSE_ERROR_REFUSED: Corrupt oligos library file "${p}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        `PARSE_ERROR_REFUSED: Corrupt oligos library file "${p}": expected a JSON array.`,
      );
    }
    return parsed as ImportedOligoEntry[];
  }

  writeOligos(oligos: ImportedOligoEntry[]): string {
    this.ensureVaultDir();
    const p = path.join(this.rootDir, "oligos.json");
    atomicWriteFileSync(p, `${JSON.stringify(oligos, null, 2)}\n`);
    return p;
  }

  readCustomFeatures(): CustomFeatureEntry[] {
    const p = path.join(this.rootDir, ".pstash", "custom-features.json");
    if (!fs.existsSync(p)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
    } catch (err) {
      throw new Error(
        `PARSE_ERROR_REFUSED: Corrupt custom-features library file "${p}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        `PARSE_ERROR_REFUSED: Corrupt custom-features library file "${p}": expected a JSON array.`,
      );
    }
    return parsed as CustomFeatureEntry[];
  }

  writeCustomFeatures(features: CustomFeatureEntry[]): string {
    const dir = path.join(this.rootDir, ".pstash");
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, "custom-features.json");
    atomicWriteFileSync(p, `${JSON.stringify(features, null, 2)}\n`);
    return p;
  }

  readEnzymeSets(): CustomEnzymeSet[] {
    const p = path.join(this.rootDir, ".pstash", "enzyme-sets.json");
    if (!fs.existsSync(p)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
    } catch (err) {
      throw new Error(
        `PARSE_ERROR_REFUSED: Corrupt enzyme-sets library file "${p}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        `PARSE_ERROR_REFUSED: Corrupt enzyme-sets library file "${p}": expected a JSON array.`,
      );
    }
    return parsed as CustomEnzymeSet[];
  }

  writeEnzymeSets(sets: CustomEnzymeSet[]): string {
    const dir = path.join(this.rootDir, ".pstash");
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, "enzyme-sets.json");
    atomicWriteFileSync(p, `${JSON.stringify(sets, null, 2)}\n`);
    return p;
  }

  readPreferences(): UserPreferencesMigration | undefined {
    const candidates = [
      path.join(this.rootDir, "preferences.json"),
      path.join(this.rootDir, ".pstash", "preferences.json"),
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) {
        try {
          return JSON.parse(fs.readFileSync(p, "utf8")) as UserPreferencesMigration;
        } catch {
          // try next
        }
      }
    }
    return undefined;
  }

  writePreferences(prefs: UserPreferencesMigration): string {
    this.ensureVaultDir();
    const payload = `${JSON.stringify(prefs, null, 2)}\n`;
    const rootPrefs = path.join(this.rootDir, "preferences.json");
    atomicWriteFileSync(rootPrefs, payload);
    const hiddenDir = path.join(this.rootDir, ".pstash");
    fs.mkdirSync(hiddenDir, { recursive: true });
    atomicWriteFileSync(path.join(hiddenDir, "preferences.json"), payload);
    return rootPrefs;
  }

  readCrisprGuides(): ImportedCrisprEntry[] {
    const p = path.join(this.rootDir, ".pstash", "crispr-guides.json");
    if (!fs.existsSync(p)) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(p, "utf8")) as unknown;
    } catch (err) {
      throw new Error(
        `PARSE_ERROR_REFUSED: Corrupt crispr-guides library file "${p}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(parsed)) {
      throw new Error(
        `PARSE_ERROR_REFUSED: Corrupt crispr-guides library file "${p}": expected a JSON array.`,
      );
    }
    return parsed as ImportedCrisprEntry[];
  }

  writeCrisprGuides(guides: ImportedCrisprEntry[]): string {
    const dir = path.join(this.rootDir, ".pstash");
    fs.mkdirSync(dir, { recursive: true });
    const p = path.join(dir, "crispr-guides.json");
    atomicWriteFileSync(p, `${JSON.stringify(guides, null, 2)}\n`);
    return p;
  }

  listNotes(): VaultNoteSummary[] {
    const notesDir = path.join(this.rootDir, "notes");
    if (!fs.existsSync(notesDir) || !this.isInsideVault(notesDir)) return [];
    const results: VaultNoteSummary[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (!this.isInsideVault(full)) continue;
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".md")) {
          const rel = path.relative(this.rootDir, full).split(path.sep).join("/");
          results.push({
            id: rel,
            title: entry.name.replace(/\.md$/i, ""),
            relativePath: rel,
            absolutePath: full,
          });
        }
      }
    };
    walk(notesDir);
    return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  }

  readNotes(): ImportedLabNote[] {
    const notesDir = path.join(this.rootDir, "notes");
    if (!fs.existsSync(notesDir) || !this.isInsideVault(notesDir)) return [];
    return this.listNotes()
      .filter((n) => this.isInsideVault(n.absolutePath))
      .map((n) => {
        const markdown = fs.readFileSync(n.absolutePath, "utf8");
        const folder = path.dirname(path.relative(notesDir, n.absolutePath));
        return {
          id: n.id,
          title: n.title,
          folder: folder === "." ? "" : folder.split(path.sep).join("/"),
          markdown,
          linkedConstructNames: [],
          attachments: [],
          sourceFile: n.relativePath,
        };
      });
  }

  writeNote(note: ImportedLabNote): string {
    const safeFolder = note.folder ? sanitizeRelativeSubpath(note.folder, "note.folder") : "";
    const fileName = `${sanitizeFilename(note.title)}.md`;
    const relNotePath = safeFolder
      ? path.posix.join("notes", safeFolder, fileName)
      : path.posix.join("notes", fileName);
    const full = this.resolvePath(relNotePath, false);
    const notesRoot = this.resolvePath("notes", false);
    const relFromNotes = path.relative(canonicalizePath(notesRoot), canonicalizePath(full));
    if (relFromNotes.startsWith("..") || path.isAbsolute(relFromNotes)) {
      throw new Error(`Note path "${relNotePath}" escapes the vault notes directory.`);
    }

    fs.mkdirSync(path.dirname(full), { recursive: true });
    atomicWriteFileSync(full, note.markdown);
    if (note.attachments.length > 0) {
      const assetsDir = this.resolvePath(path.posix.join("notes", "assets"), false);
      fs.mkdirSync(assetsDir, { recursive: true });
      for (const att of note.attachments) {
        const attPath = this.resolvePath(
          path.posix.join("notes", "assets", sanitizeFilename(att.filename)),
          false,
        );
        atomicWriteFileSync(attPath, att.bytes);
      }
    }
    return full;
  }

  private loadAllVaultConstructs(): LoadedVaultConstruct[] {
    if (!fs.existsSync(this.rootDir)) return [];
    const files = this.walkConstructFiles(this.rootDir);
    const loaded: LoadedVaultConstruct[] = [];
    for (const absPath of files) {
      if (!this.isInsideVault(absPath)) continue;
      try {
        const stat = fs.statSync(absPath);
        const bytes = fs.readFileSync(absPath);
        const fileSha256 = sha256Hex(bytes);
        const records = parseMultipleConstructs(new Uint8Array(bytes), path.basename(absPath));
        const relativePath = path.relative(this.rootDir, absPath).split(path.sep).join("/");
        for (let idx = 0; idx < records.length; idx++) {
          loaded.push({
            construct: records[idx],
            relativePath,
            absolutePath: absPath,
            sourceRecordIndex: idx,
            sourceRecordCount: records.length,
            fileMtimeMs: stat.mtimeMs,
            fileSize: stat.size,
            fileSha256,
          });
        }
      } catch {
        // skip unreadable files
      }
    }
    loaded.sort(
      (a, b) =>
        a.relativePath.localeCompare(b.relativePath) || a.sourceRecordIndex - b.sourceRecordIndex,
    );
    return loaded;
  }

  private removeRecordFromFileOrDelete(
    replaced: LoadedVaultConstruct,
    siblings?: LoadedVaultConstruct[],
  ): void {
    const absPath = replaced.absolutePath;
    if (!fs.existsSync(absPath) || !this.isInsideVault(absPath)) return;

    const lstat = fs.lstatSync(absPath);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing to modify or delete through symlink "${replaced.relativePath}".`);
    }

    const diskStat = fs.statSync(absPath);
    const diskBytes = fs.readFileSync(absPath);
    const diskSha256 = sha256Hex(diskBytes);

    if (replaced.fileSha256 !== undefined && diskSha256 !== replaced.fileSha256) {
      throw new Error(
        `CONCURRENT_MODIFICATION_REFUSED: Refusing to delete or rewrite "${replaced.relativePath}" because it was modified on disk since it was loaded.`,
      );
    }
    if (
      replaced.fileSha256 === undefined &&
      replaced.fileMtimeMs !== undefined &&
      Math.abs(diskStat.mtimeMs - replaced.fileMtimeMs) > 1
    ) {
      throw new Error(
        `CONCURRENT_MODIFICATION_REFUSED: Refusing to delete or rewrite "${replaced.relativePath}" because its mtime changed on disk since it was loaded.`,
      );
    }

    const detectedFmt = formatFromFilename(absPath);
    if (detectedFmt !== "svg" && MULTI_RECORD_FORMATS.has(detectedFmt)) {
      let diskRecords: Construct[];
      try {
        diskRecords = parseMultipleConstructs(new Uint8Array(diskBytes), path.basename(absPath));
      } catch (parseErr) {
        const reason = parseErr instanceof Error ? parseErr.message : String(parseErr);
        throw new Error(
          `PARSE_ERROR_REFUSED: Refusing to delete unreadable multi-record file "${replaced.relativePath}": ${reason}`,
        );
      }
      if (diskRecords.length === 0) {
        throw new Error(
          `PARSE_ERROR_REFUSED: Refusing to delete unreadable multi-record file "${replaced.relativePath}" (0 parsed records).`,
        );
      }
      if (diskRecords.length > 1) {
        let removeIdx = diskRecords.findIndex((r) => r.id === replaced.construct.id);
        if (removeIdx === -1) {
          const lowerName = replaced.construct.name.toLowerCase();
          removeIdx = diskRecords.findIndex((r) => r.name.toLowerCase() === lowerName);
        }
        if (
          removeIdx === -1 &&
          replaced.sourceRecordIndex >= 0 &&
          replaced.sourceRecordIndex < diskRecords.length
        ) {
          removeIdx = replaced.sourceRecordIndex;
        }
        if (removeIdx >= 0) {
          const remaining = diskRecords.filter((_, idx) => idx !== removeIdx);
          if (remaining.length > 0) {
            const serialized = serializeMultipleConstructsLocal(remaining, detectedFmt);
            atomicWriteFileSync(absPath, serialized);
            if (siblings) {
              const newStat = fs.statSync(absPath);
              const newBytes = fs.readFileSync(absPath);
              const newSha = sha256Hex(newBytes);
              for (const sib of siblings) {
                if (sib.absolutePath === absPath) {
                  sib.fileMtimeMs = newStat.mtimeMs;
                  sib.fileSize = newStat.size;
                  sib.fileSha256 = newSha;
                }
              }
            }
            return;
          }
        }
      }
    }

    fs.rmSync(absPath, { force: true });
  }

  /** Load full vault state into `ExistingVaultState` for deterministic migration merging (parses files once). */
  loadExistingVaultState(): ExistingVaultState {
    const loaded = this.loadAllVaultConstructs();
    this.lastLoadedConstructs = loaded;
    return {
      constructs: loaded.map((entry) => entry.construct),
      customFeatures: this.readCustomFeatures(),
      enzymeSets: this.readEnzymeSets(),
      oligos: this.readOligos(),
      preferences: this.readPreferences(),
      crisprGuides: this.readCrisprGuides(),
      labNotes: this.readNotes(),
    };
  }

  private resolveFolderForConstruct(
    construct: Construct,
    constructFolderMap?: Map<string, string>,
  ): string {
    if (!constructFolderMap || constructFolderMap.size === 0) return "";
    const byExactId = constructFolderMap.get(construct.id);
    if (byExactId) return sanitizeRelativeSubpath(byExactId, "construct folder");

    // Support conflict-renamed IDs (`${originalId}-${index}`)
    for (const [key, folder] of constructFolderMap.entries()) {
      if (construct.id.startsWith(`${key}-`) && /^\d+$/.test(construct.id.slice(key.length + 1))) {
        return sanitizeRelativeSubpath(folder, "construct folder");
      }
    }

    const byName = constructFolderMap.get(construct.name);
    if (byName) return sanitizeRelativeSubpath(byName, "construct folder");

    return "";
  }

  /**
   * Persist a merged `ExistingVaultState` back to disk without duplicating
   * untouched existing constructs into the vault root.
   */
  applyMergedVaultState(
    mergedState: ExistingVaultState,
    constructFolderMap?: Map<string, string>,
  ): { writtenConstructs: string[] } {
    this.ensureVaultDir();
    const writtenConstructs: string[] = [];

    const existingRecords = this.lastLoadedConstructs ?? this.loadAllVaultConstructs();
    const existingById = new Map<string, LoadedVaultConstruct>();
    for (const rec of existingRecords) {
      existingById.set(rec.construct.id, rec);
    }

    for (let i = 0; i < mergedState.constructs.length; i++) {
      const construct = mergedState.constructs[i];
      const exactExisting = existingById.get(construct.id);

      // Untouched existing construct: keep its original path & format on disk
      if (
        exactExisting &&
        exactExisting.construct.name === construct.name &&
        exactExisting.construct.sequence === construct.sequence &&
        exactExisting.construct.topology === construct.topology &&
        exactExisting.construct.features.length === construct.features.length &&
        exactExisting.construct.metadata.updatedAt === construct.metadata.updatedAt
      ) {
        continue;
      }

      // Overwritten existing construct at slot i < existingRecords.length
      const replacedExisting = i < existingRecords.length ? existingRecords[i] : undefined;
      if (replacedExisting && replacedExisting.construct.id !== construct.id) {
        const existingDir = path.posix.dirname(replacedExisting.relativePath);
        const targetFolder =
          this.resolveFolderForConstruct(construct, constructFolderMap) ||
          (existingDir === "." ? "" : existingDir);
        const saved = this.saveConstruct(construct, {
          folder: targetFolder || undefined,
          format: "pstash",
        });
        if (replacedExisting.relativePath !== saved.relativePath) {
          this.removeRecordFromFileOrDelete(replacedExisting, existingRecords);
        }
        writtenConstructs.push(saved.relativePath);
        continue;
      }

      const folder = this.resolveFolderForConstruct(construct, constructFolderMap);
      const saved = this.saveConstruct(construct, {
        folder: folder || undefined,
        format: "pstash",
      });
      if (exactExisting && exactExisting.relativePath !== saved.relativePath) {
        this.removeRecordFromFileOrDelete(exactExisting, existingRecords);
      }
      writtenConstructs.push(saved.relativePath);
    }

    if (mergedState.customFeatures.length > 0) {
      this.writeCustomFeatures(mergedState.customFeatures);
    }
    if (mergedState.enzymeSets.length > 0) {
      this.writeEnzymeSets(mergedState.enzymeSets);
    }
    if (mergedState.oligos.length > 0) {
      this.writeOligos(mergedState.oligos);
    }
    if (mergedState.preferences) {
      this.writePreferences(mergedState.preferences);
    }
    if (mergedState.crisprGuides.length > 0) {
      this.writeCrisprGuides(mergedState.crisprGuides);
    }
    for (const note of mergedState.labNotes) {
      this.writeNote(note);
    }

    this.lastLoadedConstructs = null;
    return { writtenConstructs };
  }

  /** Recursively collect `MigrationFileEntry[]` from input files, folders, or ZIP archives. */
  collectMigrationFiles(inputPaths: string[]): {
    entries: MigrationFileEntry[];
    scannedPaths: string[];
    missingPaths: string[];
  } {
    const entries: MigrationFileEntry[] = [];
    const scannedPaths: string[] = [];
    const missingPaths: string[] = [];

    const visitFile = (absFile: string, relBase: string): void => {
      if (!this.allowExternalPaths && !this.isInsideVault(absFile)) {
        throw new Error(`Migration path "${absFile}" escapes the configured vault "${this.rootDir}".`);
      }
      const stat = fs.statSync(absFile);
      const rel = path.relative(relBase, absFile).split(path.sep).join("/") || path.basename(absFile);
      entries.push({
        relativePath: rel,
        bytes: new Uint8Array(fs.readFileSync(absFile)),
        modifiedAt: stat.mtime.toISOString(),
      });
      scannedPaths.push(absFile);
    };

    const visitDir = (absDir: string, rootBase: string): void => {
      for (const item of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (item.name.startsWith(".") && item.name !== ".ftrs") continue;
        if (IGNORED_DIRS.has(item.name)) continue;
        const full = path.join(absDir, item.name);
        if (!this.allowExternalPaths && !this.isInsideVault(full)) {
          continue;
        }
        if (item.isDirectory()) {
          visitDir(full, rootBase);
        } else if (item.isFile()) {
          visitFile(full, rootBase);
        }
      }
    };

    for (const rawPath of inputPaths) {
      const abs = this.resolvePath(rawPath);
      if (!fs.existsSync(abs)) {
        if (this.allowExternalPaths) {
          const cwdAbs = path.resolve(process.cwd(), rawPath);
          if (fs.existsSync(cwdAbs)) {
            const stat = fs.statSync(cwdAbs);
            if (stat.isDirectory()) visitDir(cwdAbs, cwdAbs);
            else if (stat.isFile()) visitFile(cwdAbs, path.dirname(cwdAbs));
            continue;
          }
        }
        missingPaths.push(rawPath);
        continue;
      }

      const stat = fs.statSync(abs);
      if (stat.isDirectory()) {
        visitDir(abs, abs);
      } else if (stat.isFile()) {
        visitFile(abs, path.dirname(abs));
      }
    }

    return { entries, scannedPaths, missingPaths };
  }

  private walkConstructFiles(dir: string): string[] {
    const out: string[] = [];
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (!this.isInsideVault(full)) continue;
      if (entry.isDirectory()) {
        out.push(...this.walkConstructFiles(full));
      } else if (entry.isFile() && isConstructFilename(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }
}
