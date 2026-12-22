/**
 * Shared CLI file I/O helpers for loading constructs, sequencing reads,
 * parsing part coordinate specs (`file.gb[:start-end][:rc]`), and writing
 * exported sequence/SVG/CSV/protocol files.
 */

import fs from "node:fs";
import path from "node:path";
import {
  type Ab1TraceData,
  type CloningPart,
  type Construct,
  type CustomFeatureEntry,
  type ExportFormat,
  type NanoporeReadInput,
  STARTER_PLASMIDS,
  detectFormat,
  exportCircularMapSvg,
  exportLinearMapSvg,
  gunzip,
  parseFasta,
  parseFastq,
  parseMultipleConstructs,
  parseTrace,
  resolveEnzymes,
  serializeConstruct,
  writeEmbl,
  writeFasta,
  writeGenBank,
  writeGff3,
  writePstash,
} from "@pstash/bio-core";

export type CliOutputFormat = ExportFormat | "svg";

export const VALID_POLYMERASES = ["q5", "phusion", "taq", "basic"] as const;
export const VALID_ORGANISMS = ["ecoli", "human", "mouse", "yeast", "cho", "insect"] as const;
export const VALID_GOLDEN_GATE_ENZYMES = ["BsaI", "BsmBI", "BbsI", "Esp3I", "SapI", "PaqCI"] as const;
export const VALID_DNA_LADDERS = [
  "neb_1kb_plus",
  "neb_1kb",
  "neb_100bp",
  "thermo_generuler_1kb_plus",
  "lambda_hindiii",
] as const;
export const VALID_PRIMER_ORDER_FORMATS = [
  "idt_bulk_tsv",
  "idt_bulk_csv",
  "idt_plate",
  "twist_csv",
  "genscript_csv",
] as const;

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

export function replaceFastaExtWithPstash(filePath: string): string {
  return filePath.replace(/\.(fasta|fas|fna|faa|fa)$/i, ".pstash.json");
}

export function assertDnaConstruct(construct: Construct, commandName: string): void {
  if (construct.moleculeType === "protein" || construct.moleculeType === "RNA") {
    throw new Error(
      `Command "${commandName}" requires a DNA construct, but "${construct.name}" has moleculeType "${construct.moleculeType}".`,
    );
  }
}

export function assertNucleicConstruct(construct: Construct, commandName: string): void {
  if (construct.moleculeType === "protein") {
    throw new Error(
      `Command "${commandName}" requires a DNA or RNA construct, but "${construct.name}" is a protein construct.`,
    );
  }
}

export function parseStrictInt(
  raw: string,
  flagName: string,
  bounds?: { min?: number; max?: number },
): number {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected an integer.`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected a finite integer.`);
  }
  if (bounds?.min !== undefined && value < bounds.min) {
    throw new Error(`Invalid ${flagName} value ${value}. Must be >= ${bounds.min}.`);
  }
  if (bounds?.max !== undefined && value > bounds.max) {
    throw new Error(`Invalid ${flagName} value ${value}. Must be <= ${bounds.max}.`);
  }
  return value;
}

export function parseStrictFloat(
  raw: string,
  flagName: string,
  bounds?: { min?: number; max?: number },
): number {
  const trimmed = raw.trim();
  if (!trimmed || !/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected a finite number.`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid ${flagName} value "${raw}". Expected a finite number.`);
  }
  if (bounds?.min !== undefined && value < bounds.min) {
    throw new Error(`Invalid ${flagName} value ${value}. Must be >= ${bounds.min}.`);
  }
  if (bounds?.max !== undefined && value > bounds.max) {
    throw new Error(`Invalid ${flagName} value ${value}. Must be <= ${bounds.max}.`);
  }
  return value;
}

export function assertOneOf<T extends string>(
  raw: string,
  allowed: readonly T[],
  flagName: string,
  caseInsensitive = true,
): T {
  const candidate = raw.trim();
  const match = caseInsensitive
    ? allowed.find((item) => item.toLowerCase() === candidate.toLowerCase())
    : allowed.find((item) => item === candidate);
  if (!match) {
    throw new Error(
      `Invalid ${flagName} "${raw}". Expected one of: ${allowed.join(" | ")}.`,
    );
  }
  return match;
}

export function assertKnownEnzymes(enzymes: string[]): void {
  const unknown = enzymes.filter((name) => resolveEnzymes([name]).length === 0);
  if (unknown.length > 0) {
    throw new Error(
      `Unknown restriction enzyme(s): ${unknown.join(", ")}. Verify spelling against REBASE (e.g. EcoRI, HindIII, BsaI).`,
    );
  }
}

/**
 * Load `.pstash/custom-features.json` from an explicit `--vault` directory
 * or by walking upward from `startDir` (input file directory or cwd).
 */
export function loadVaultCustomFeatures(
  explicitVaultDir?: string,
  startDir?: string,
): { features: CustomFeatureEntry[]; sourcePath?: string } {
  const readFromDir = (dir: string): { features: CustomFeatureEntry[]; sourcePath?: string } | null => {
    const candidate = path.join(dir, ".pstash", "custom-features.json");
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        return { features: parsed as CustomFeatureEntry[], sourcePath: candidate };
      }
    } catch {
      // ignore malformed file
    }
    return null;
  };

  if (explicitVaultDir) {
    const found = readFromDir(path.resolve(explicitVaultDir));
    return found ?? { features: [] };
  }

  let current = path.resolve(startDir ?? process.cwd());
  for (let depth = 0; depth < 12; depth++) {
    const found = readFromDir(current);
    if (found) return found;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (process.env.PSTASH_VAULT) {
    const found = readFromDir(path.resolve(process.env.PSTASH_VAULT));
    if (found) return found;
  }

  return { features: [] };
}

function selectRecordBySelector(
  records: Construct[],
  selector: string,
  fileLabel: string,
): { construct: Construct; index: number } {
  const trimmed = selector.trim();
  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10);
    if (idx < 0 || idx >= records.length) {
      throw new Error(
        `Record index #${idx} out of range for "${fileLabel}" (contains ${records.length} record(s): 0..${records.length - 1}).`,
      );
    }
    return { construct: records[idx], index: idx };
  }
  const lower = trimmed.toLowerCase();
  const idMatches = records
    .map((construct, index) => ({ construct, index }))
    .filter((item) => item.construct.id.toLowerCase() === lower);
  if (idMatches.length === 1) return idMatches[0];

  const nameMatches = records
    .map((construct, index) => ({ construct, index }))
    .filter((item) => item.construct.name.toLowerCase() === lower);
  if (nameMatches.length === 1) return nameMatches[0];
  if (nameMatches.length > 1) {
    throw new Error(
      `Ambiguous record selector "#${trimmed}" in "${fileLabel}". Use a 0-based index (e.g. "${fileLabel}#${nameMatches[0].index}").`,
    );
  }
  throw new Error(
    `Record "${trimmed}" not found in "${fileLabel}". Available records: ${records.map((r, i) => `#${i}:${r.name}`).join(", ")}.`,
  );
}

function isReadableFileOrPipe(filePath: string): boolean {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() || st.isFIFO() || st.isCharacterDevice();
  } catch {
    return false;
  }
}

function validateStrictSequenceInput(
  rawBytes: Uint8Array,
  filename: string,
  construct: Construct,
): void {
  let bytes = rawBytes;
  let effectiveName = filename;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = gunzip(bytes);
    effectiveName = filename.replace(/\.(?:gz|bgz|bgzf)$/i, "");
  }
  const detected = detectFormat(bytes, effectiveName);
  if (
    (detected.format === "genbank" || detected.format === "ape") &&
    construct.sequence.length === 0 &&
    !construct.metadata.customFields?.gb_contig
  ) {
    throw new Error(
      `Truncated or incomplete GenBank file "${filename}": missing ORIGIN sequence.`,
    );
  }
  if (detected.format === "fasta") {
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    const lines = text.split(/\r\n|\n|\r/);
    let seenHeader = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith(";")) continue;
      if (line.startsWith(">")) {
        seenHeader = true;
        continue;
      }
      if (seenHeader && /[^A-Za-z*\-.\s]/.test(line)) {
        const badMatch = /[^A-Za-z*\-.\s]/.exec(line);
        throw new Error(
          `Invalid FASTA file "${filename}": sequence line ${i + 1} contains non-IUPAC character "${badMatch?.[0] ?? ""}".`,
        );
      }
    }
  }
}

export function loadConstructFromArg(
  fileOrStarter: string,
  options: { strict?: boolean } = {},
): {
  construct: Construct;
  filePath?: string;
  sourceRecordIndex?: number;
  sourceRecordCount?: number;
} {
  if (fileOrStarter === "-") {
    const bytes = new Uint8Array(fs.readFileSync(0));
    if (bytes.length === 0) {
      throw new Error("No construct input received on stdin.");
    }
    const records = parseMultipleConstructs(bytes, "stdin");
    if (records.length === 0) {
      throw new Error("No construct records found in stdin.");
    }
    if (options.strict) {
      validateStrictSequenceInput(bytes, "stdin", records[0]);
    }
    return {
      construct: records[0],
      sourceRecordIndex: 0,
      sourceRecordCount: records.length,
    };
  }

  const resolved = path.resolve(fileOrStarter);
  if (isReadableFileOrPipe(resolved)) {
    const bytes = new Uint8Array(fs.readFileSync(resolved));
    const records = parseMultipleConstructs(bytes, path.basename(resolved));
    if (records.length === 0) {
      throw new Error(`No construct records found in "${fileOrStarter}"`);
    }
    if (options.strict) {
      validateStrictSequenceInput(bytes, path.basename(resolved), records[0]);
    }
    return {
      construct: records[0],
      filePath: resolved,
      sourceRecordIndex: 0,
      sourceRecordCount: records.length,
    };
  }

  // Support `file.gb#RecordName` or `file.gb#1` multi-record selector
  const hashIdx = fileOrStarter.lastIndexOf("#");
  if (hashIdx > 0 && hashIdx < fileOrStarter.length - 1) {
    const filePart = fileOrStarter.slice(0, hashIdx);
    const selectorPart = fileOrStarter.slice(hashIdx + 1);
    const resolvedBase = path.resolve(filePart);
    if (isReadableFileOrPipe(resolvedBase)) {
      const bytes = new Uint8Array(fs.readFileSync(resolvedBase));
      const records = parseMultipleConstructs(bytes, path.basename(resolvedBase));
      if (records.length === 0) {
        throw new Error(`No construct records found in "${filePart}"`);
      }
      const selected = selectRecordBySelector(records, selectorPart, filePart);
      if (options.strict) {
        validateStrictSequenceInput(bytes, path.basename(resolvedBase), selected.construct);
      }
      return {
        construct: selected.construct,
        filePath: resolvedBase,
        sourceRecordIndex: selected.index,
        sourceRecordCount: records.length,
      };
    }
  }

  // Convenience fallback: allow referencing bundled starter plasmids by name/id (e.g. "pUC19", "pET28a-eGFP")
  const lower = fileOrStarter.trim().toLowerCase();
  const starter = STARTER_PLASMIDS.find(
    (s) => s.id.toLowerCase() === lower || s.name.toLowerCase() === lower,
  );
  if (starter) {
    return { construct: structuredClone(starter), sourceRecordIndex: 0, sourceRecordCount: 1 };
  }

  throw new Error(`Construct file not found: "${fileOrStarter}"`);
}

export function loadConstructsFromArg(fileOrStarter: string): {
  constructs: Construct[];
  filePath?: string;
} {
  if (fileOrStarter === "-") {
    const bytes = new Uint8Array(fs.readFileSync(0));
    if (bytes.length === 0) {
      throw new Error("No construct input received on stdin.");
    }
    const records = parseMultipleConstructs(bytes, "stdin");
    if (records.length === 0) {
      throw new Error("No construct records found in stdin.");
    }
    return { constructs: records };
  }

  const resolved = path.resolve(fileOrStarter);
  if (isReadableFileOrPipe(resolved)) {
    const bytes = new Uint8Array(fs.readFileSync(resolved));
    const records = parseMultipleConstructs(bytes, path.basename(resolved));
    if (records.length === 0) {
      throw new Error(`No construct records found in "${fileOrStarter}"`);
    }
    return { constructs: records, filePath: resolved };
  }

  // If an explicit `#selector` was passed, return just that selected record
  const loaded = loadConstructFromArg(fileOrStarter);
  return { constructs: [loaded.construct], filePath: loaded.filePath };
}

export function normalizeCliFormat(raw?: string, outputPath?: string): CliOutputFormat {
  const fmt = raw?.toLowerCase().trim();
  if (fmt) {
    switch (fmt) {
      case "pstash":
      case "pstash.json":
      case "json":
        return "pstash";
      case "dna":
        return "dna";
      case "rna":
        return "rna";
      case "prot":
        return "prot";
      case "gb":
      case "gbk":
      case "genbank":
        return "genbank";
      case "ape":
        return "ape";
      case "fa":
      case "fasta":
        return "fasta";
      case "embl":
        return "embl";
      case "gff":
      case "gff3":
        return "gff3";
      case "svg":
        return "svg";
      default:
        throw new Error(`Unsupported format "${raw}". Expected dna|gb|ape|fasta|embl|gff3|pstash|svg.`);
    }
  }

  if (outputPath) {
    const lower = outputPath.toLowerCase();
    if (lower.endsWith(".pstash.json") || lower.endsWith(".json")) return "pstash";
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
    }
  }

  return "pstash";
}

function assertFormatCompatible(construct: Construct, format: CliOutputFormat): void {
  if (construct.moleculeType === "protein" && (format === "dna" || format === "rna")) {
    throw new Error(
      `Cannot write protein construct "${construct.name}" as SnapGene nucleotide format "${format}". Use .prot, .fa, .gb, .pstash.json, or .svg.`,
    );
  }
  if (construct.moleculeType !== "protein" && format === "prot") {
    throw new Error(
      `Cannot write ${construct.moleculeType} construct "${construct.name}" as SnapGene protein format (.prot).`,
    );
  }
  if (construct.moleculeType === "RNA" && format === "dna") {
    throw new Error(
      `Cannot write RNA construct "${construct.name}" as SnapGene DNA format (.dna). Use .rna, .fa, .gb, or .pstash.json instead.`,
    );
  }
}

export function writeConstructToFile(
  construct: Construct,
  outputPath: string,
  options: {
    format?: string;
    theme?: "dark" | "light";
    mapType?: "circular" | "linear";
    sourceRecordIndex?: number;
  } = {},
): { absolutePath: string; format: CliOutputFormat; sizeBytes: number } {
  const format = normalizeCliFormat(options.format, outputPath);
  assertFormatCompatible(construct, format);
  const absPath = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });

  let payload: string | Uint8Array | undefined;
  if (
    format !== "svg" &&
    MULTI_RECORD_FORMATS.has(format) &&
    fs.existsSync(absPath) &&
    fs.statSync(absPath).isFile()
  ) {
    try {
      const existingBytes = new Uint8Array(fs.readFileSync(absPath));
      const existingRecords = parseMultipleConstructs(existingBytes, path.basename(absPath));
      if (existingRecords.length > 1) {
        let targetIdx = -1;
        if (
          options.sourceRecordIndex !== undefined &&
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
        payload = serializeMultipleConstructsLocal(nextRecords, format);
      }
    } catch {
      // Existing file unreadable; fall back to standard single-record write
    }
  }

  if (payload === undefined) {
    if (format === "svg") {
      const layout = options.mapType ?? construct.topology;
      payload =
        layout === "circular"
          ? exportCircularMapSvg(construct, { theme: options.theme ?? "light" })
          : exportLinearMapSvg(construct, { theme: options.theme ?? "light" });
    } else if (format === "pstash") {
      payload = writePstash(construct, true);
    } else {
      payload = serializeConstruct(construct, format);
    }
  }

  if (typeof payload === "string") {
    fs.writeFileSync(absPath, payload, "utf8");
    return { absolutePath: absPath, format, sizeBytes: Buffer.byteLength(payload, "utf8") };
  }
  fs.writeFileSync(absPath, payload);
  return { absolutePath: absPath, format, sizeBytes: payload.byteLength };
}

export function writeConstructsToFile(
  constructs: readonly Construct[],
  outputPath: string,
  options: {
    format?: string;
    theme?: "dark" | "light";
    mapType?: "circular" | "linear";
  } = {},
): { absolutePath: string; format: CliOutputFormat; sizeBytes: number; recordCount: number } {
  if (constructs.length === 0) {
    throw new Error("No constructs to write.");
  }
  if (constructs.length === 1) {
    const written = writeConstructToFile(constructs[0], outputPath, options);
    return { ...written, recordCount: 1 };
  }

  const format = normalizeCliFormat(options.format, outputPath);
  for (const c of constructs) {
    assertFormatCompatible(c, format);
  }
  if (format === "svg" || !MULTI_RECORD_FORMATS.has(format)) {
    throw new Error(
      `Cannot write ${constructs.length} constructs into single-record format "${format}". Select a single record (e.g. "file#0" or "file#${constructs[0].name}") or convert to a multi-record format (genbank, ape, fasta, embl, gff3).`,
    );
  }

  const absPath = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const payload = serializeMultipleConstructsLocal(constructs, format);
  if (typeof payload === "string") {
    fs.writeFileSync(absPath, payload, "utf8");
    return {
      absolutePath: absPath,
      format,
      sizeBytes: Buffer.byteLength(payload, "utf8"),
      recordCount: constructs.length,
    };
  }
  fs.writeFileSync(absPath, payload);
  return {
    absolutePath: absPath,
    format,
    sizeBytes: payload.byteLength,
    recordCount: constructs.length,
  };
}

/**
 * Parse a cloning part spec:
 * - `file.gb`
 * - `file.gb:100-900` (0-indexed half-open range)
 * - `file.gb:100-900:rc` or `file.gb:rc:100-900` (reverse-complemented)
 * - `file.gb:rc`
 */
export function parsePartSpec(spec: string): CloningPart {
  let remaining = spec.trim();
  let reverseComplement = false;
  let start: number | undefined;
  let end: number | undefined;

  for (let pass = 0; pass < 2; pass++) {
    if (!reverseComplement && remaining.toLowerCase().endsWith(":rc")) {
      reverseComplement = true;
      remaining = remaining.slice(0, -3);
      continue;
    }
    // Check for trailing `:start-end` (careful with Windows drive letters like C:\...)
    if (start === undefined) {
      const rangeMatch = /^(.*):(\d+)-(\d+)$/.exec(remaining);
      if (rangeMatch && rangeMatch[1].length > 1) {
        remaining = rangeMatch[1];
        start = Number.parseInt(rangeMatch[2], 10);
        end = Number.parseInt(rangeMatch[3], 10);
        continue;
      }
    }
    break;
  }

  const { construct } = loadConstructFromArg(remaining);
  return {
    construct,
    start,
    end,
    reverseComplement,
    label: construct.name,
  };
}

export function parseEnzymeList(raw: string | string[]): string[] {
  const items = Array.isArray(raw) ? raw : [raw];
  return items
    .flatMap((entry) => entry.split(/[,\s]+/))
    .map((e) => e.trim())
    .filter((e) => e.length > 0);
}

export function loadTraceFile(filePath: string): Ab1TraceData {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Trace file not found: "${filePath}"`);
  }
  return parseTrace(new Uint8Array(fs.readFileSync(abs)), path.basename(abs));
}

export function loadReadsFromFile(filePath: string): NanoporeReadInput[] {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Read file not found: "${filePath}"`);
  }
  const bytes = new Uint8Array(fs.readFileSync(abs));
  const lower = abs.toLowerCase();
  if (
    lower.endsWith(".fastq") ||
    lower.endsWith(".fq") ||
    lower.endsWith(".fastq.gz") ||
    lower.endsWith(".fq.gz") ||
    (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) ||
    bytes[0] === 0x40
  ) {
    return parseFastq(bytes).map((r) => ({
      id: r.id,
      sequence: r.sequence,
      qualities: r.qualities,
    }));
  }
  return parseFasta(bytes, path.basename(abs)).map((c) => ({
    id: c.name,
    sequence: c.sequence,
  }));
}

export function findFeatureByName(construct: Construct, name: string) {
  const lower = name.trim().toLowerCase();
  const exactName = construct.features.filter((f) => f.name.toLowerCase() === lower);
  if (exactName.length === 1) return exactName[0];
  if (exactName.length > 1) {
    throw new Error(
      `Ambiguous feature name "${name}" on "${construct.name}": matched ${exactName.length} features (${exactName.map((f) => `${f.name}@${(f.segments[0]?.start ?? 0) + 1}`).join(", ")}).`,
    );
  }

  const exactLabel = construct.features.filter((f) => f.label?.toLowerCase() === lower);
  if (exactLabel.length === 1) return exactLabel[0];
  if (exactLabel.length > 1) {
    throw new Error(
      `Ambiguous feature label "${name}" on "${construct.name}": matched ${exactLabel.length} features.`,
    );
  }

  const partial = construct.features.filter((f) => f.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new Error(
      `Ambiguous feature query "${name}" on "${construct.name}": matches multiple features (${partial.map((f) => f.name).join(", ")}). Specify an exact feature name.`,
    );
  }
  return undefined;
}
