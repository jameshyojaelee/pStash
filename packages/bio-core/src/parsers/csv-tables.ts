/**
 * RFC-4180 compliant pure-TypeScript CSV/TSV parser and serializer for:
 * - Oligo / primer tables (SnapGene, Benchling, Geneious, IDT, Twist)
 * - Feature library tables (Benchling Feature Library CSV, custom TSV)
 * - Construct collection spreadsheets (SnapGene / Benchling Registry)
 * - CRISPR guide tables (Benchling CRISPR CSV)
 */

import type {
  Construct,
  CrisprGuide,
  FeatureType,
  Strand,
} from "../types/construct";
import {
  createBaseConstruct,
  defaultFeatureColor,
  detectMoleculeType,
  makeSlugId,
  normalizeFeatureType,
  resolveColor,
  toText,
} from "./utils";

export interface OligoTableRow {
  id: string;
  name: string;
  sequence: string;
  tm?: number;
  notes?: string;
  boxLocation?: string;
  registryId?: string;
  tags: string[];
}

export interface FeatureTableRow {
  id: string;
  name: string;
  type: FeatureType;
  sequence: string;
  moleculeType: "DNA" | "RNA" | "protein";
  color: string;
  strand: Strand;
  notes?: string;
}

export interface CollectionMetadataRow {
  name: string;
  entityId?: string;
  sequence?: string;
  description?: string;
  resistance?: string[];
  strain?: string;
  boxLocation?: string;
  sequenceVerified?: "unverified" | "verified" | "mismatches";
  tags: string[];
}

export interface CrisprTableRow {
  constructName?: string;
  guide: CrisprGuide;
}

export type TableDelimiter = "," | "\t" | ";";

// ============================================================================
// RFC-4180 Delimited Table Core
// ============================================================================

/** Auto-detect whether a delimited text table uses tab, semicolon, or comma separators. */
export function detectDelimiter(text: string): TableDelimiter {
  let tabs = 0;
  let commas = 0;
  let semis = 0;
  let inQuotes = false;
  // Scan the first logical row, respecting quoted fields that may span embedded newlines
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes) {
      if (ch === "\n" || ch === "\r") {
        if (tabs + commas + semis > 0 || i > 0) break;
        continue;
      }
      if (ch === "\t") tabs++;
      else if (ch === ",") commas++;
      else if (ch === ";") semis++;
    }
  }
  if (tabs > commas && tabs >= semis) return "\t";
  if (semis > commas && semis > tabs) return ";";
  return ",";
}

/** Parse RFC-4180 CSV, semicolon-CSV, or TSV text into a 2D array of string cells. */
export function parseDelimitedRows(
  input: Uint8Array | ArrayBuffer | string,
  delimiter?: TableDelimiter
): string[][] {
  const text = toText(input);
  if (!text.trim()) return [];
  const sep = delimiter ?? detectDelimiter(text);

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

/** Serialize a 2D string array into RFC-4180 CSV, semicolon-CSV, or TSV text. */
export function writeDelimitedRows(
  rows: string[][],
  delimiter: TableDelimiter = ","
): string {
  return (
    rows
      .map((row) =>
        row
          .map((cell) => {
            const str = String(cell ?? "");
            if (
              str.includes(delimiter) ||
              str.includes('"') ||
              str.includes("\n") ||
              str.includes("\r")
            ) {
              return `"${str.replace(/"/g, '""')}"`;
            }
            return str;
          })
          .join(delimiter)
      )
      .join("\n") + "\n"
  );
}

function findColumn(headers: string[], patterns: RegExp[]): number {
  const norm = headers.map((h) => h.replace(/\s+/g, " ").trim().toLowerCase());
  for (const p of patterns) {
    const idx = norm.findIndex((h) => p.test(h));
    if (idx >= 0) return idx;
  }
  return -1;
}

// ============================================================================
// Typed Domain Table Parsers & Writers
// ============================================================================

/** Parse an oligo / primer CSV or TSV table. */
export function parseOligoTable(
  input: Uint8Array | ArrayBuffer | string,
  delimiter?: TableDelimiter
): OligoTableRow[] {
  const rows = parseDelimitedRows(input, delimiter);
  if (rows.length === 0) return [];

  const first = rows[0];
  let nameIdx = findColumn(first, [
    /^name$/,
    /^(primer|oligo)(\s*name)?$/,
    /^id$/,
    /^label$/,
  ]);
  let seqIdx = findColumn(first, [
    /^bases$/,
    /^sequence$/,
    /^sequence\s*\(/,
    /^sequence\s+5['’]/,
    /^(primer|oligo|dna)\s*sequence(\s*\(|$)/,
    /^seq$/,
  ]);
  let startRow = 1;

  // Handle headerless 2-column Name/Sequence tables
  if (nameIdx === -1 || seqIdx === -1) {
    if (first.length >= 2 && /^[ACGTURYSWKMBDHVN\s]+$/i.test(first[1].trim())) {
      nameIdx = 0;
      seqIdx = 1;
      startRow = 0;
    } else {
      return [];
    }
  }

  const tmIdx =
    startRow === 1
      ? findColumn(first, [/^tm$/, /melting\s*temp/, /^tm\s*\(/])
      : -1;
  const notesIdx =
    startRow === 1
      ? findColumn(first, [/^notes?$/, /^description$/, /^comments?$/])
      : first.length >= 3
        ? 2
        : -1;
  const boxIdx =
    startRow === 1
      ? findColumn(first, [/^box(\s*location)?$/, /^location$/, /^rack$/])
      : -1;
  const posIdx =
    startRow === 1 ? findColumn(first, [/^position$/, /^well$/, /^slot$/]) : -1;
  const entityIdx =
    startRow === 1
      ? findColumn(first, [/^entity\s*id$/, /^registry\s*id$/, /^barcode$/])
      : -1;
  const folderIdx =
    startRow === 1 ? findColumn(first, [/^folder$/, /^project$/, /^tags?$/]) : -1;

  const out: OligoTableRow[] = [];
  for (let r = startRow; r < rows.length; r++) {
    const cells = rows[r];
    const name = (cells[nameIdx] ?? "").trim();
    const rawSeqCell = cells[seqIdx] ?? "";
    // Strip IDT/Twist inline modification codes (`/5Phos/`, `/56-FAM/`, `/3BHQ_1/`, `[Phos]`, `*`)
    const strippedSeq = rawSeqCell
      .replace(/\/[^/\s]+\//g, "")
      .replace(/\[[^\]]+\]/g, "")
      .replace(/\*/g, "");
    const sequence = strippedSeq.replace(/[^A-Za-z]/g, "").toUpperCase();
    if (!name || !sequence) continue;

    const tmVal = tmIdx >= 0 ? parseFloat(cells[tmIdx] ?? "") : NaN;
    const notes = notesIdx >= 0 ? (cells[notesIdx] ?? "").trim() || undefined : undefined;
    const box = boxIdx >= 0 ? (cells[boxIdx] ?? "").trim() : "";
    const pos = posIdx >= 0 ? (cells[posIdx] ?? "").trim() : "";
    const boxLocation = [box, pos].filter(Boolean).join(" ") || undefined;
    const registryId =
      entityIdx >= 0 ? (cells[entityIdx] ?? "").trim() || undefined : undefined;
    const folderTag = folderIdx >= 0 ? (cells[folderIdx] ?? "").trim() : "";
    const tags = folderTag
      ? folderTag.split(/[;,]/).map((t) => t.trim()).filter(Boolean)
      : [];

    out.push({
      id: makeSlugId("oligo", name, out.length),
      name,
      sequence,
      ...(!Number.isNaN(tmVal) ? { tm: tmVal } : {}),
      ...(notes ? { notes } : {}),
      ...(boxLocation ? { boxLocation } : {}),
      ...(registryId ? { registryId } : {}),
      tags,
    });
  }
  return out;
}

/** Serialize oligo rows to CSV or TSV. */
export function writeOligoTable(
  oligos: Array<{
    name: string;
    sequence: string;
    tm?: number;
    notes?: string;
    boxLocation?: string;
    registryId?: string;
  }>,
  delimiter: TableDelimiter = ","
): string {
  const rows: string[][] = [
    ["Name", "Sequence", "Length", "Tm", "Box Location", "Registry ID", "Notes"],
  ];
  for (const o of oligos) {
    rows.push([
      o.name,
      o.sequence.toUpperCase(),
      String(o.sequence.length),
      o.tm !== undefined ? o.tm.toFixed(1) : "",
      o.boxLocation ?? "",
      o.registryId ?? "",
      o.notes ?? "",
    ]);
  }
  return writeDelimitedRows(rows, delimiter);
}

/** Parse a Feature Library CSV/TSV table (e.g. Benchling Feature Library export). */
export function parseFeatureTable(
  input: Uint8Array | ArrayBuffer | string,
  delimiter?: TableDelimiter
): FeatureTableRow[] {
  const rows = parseDelimitedRows(input, delimiter);
  if (rows.length < 2) return [];
  const header = rows[0];

  const nameIdx = findColumn(header, [/^name$/, /^feature(\s*name)?$/, /^label$/]);
  const seqIdx = findColumn(header, [/^pattern$/, /^sequence$/, /^bases$/, /^motif$/]);
  if (nameIdx === -1 || seqIdx === -1) return [];

  const typeIdx = findColumn(header, [/^feature\s*type$/, /^type$/, /^category$/]);
  const matchTypeIdx = findColumn(header, [/^match\s*type$/, /^molecule(\s*type)?$/]);
  const colorIdx = findColumn(header, [/^color$/, /^hex$/, /^fwdcolor$/]);
  const strandIdx = findColumn(header, [/^strand$/, /^direction$/]);
  const notesIdx = findColumn(header, [/^notes?$/, /^description$/]);

  const out: FeatureTableRow[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const name = (cells[nameIdx] ?? "").trim();
    const seq = (cells[seqIdx] ?? "").replace(/\s+/g, "").toUpperCase();
    if (!name || !seq) continue;

    const type = normalizeFeatureType(typeIdx >= 0 ? cells[typeIdx] : undefined);
    const matchTypeRaw = (matchTypeIdx >= 0 ? cells[matchTypeIdx] ?? "" : "").toLowerCase();
    const moleculeType: "DNA" | "RNA" | "protein" = matchTypeRaw.includes("prot") || matchTypeRaw.includes("aa")
      ? "protein"
      : matchTypeRaw.includes("rna")
        ? "RNA"
        : detectMoleculeType(seq) === "protein"
          ? "protein"
          : detectMoleculeType(seq) === "RNA"
            ? "RNA"
            : "DNA";

    const rawColor = colorIdx >= 0 ? cells[colorIdx] : undefined;
    const color = rawColor ? resolveColor(rawColor, type) : defaultFeatureColor(type);

    const rawStrand = (strandIdx >= 0 ? cells[strandIdx] ?? "" : "").trim().toLowerCase();
    const strand: Strand =
      rawStrand === "-1" || rawStrand === "-" || rawStrand === "rev" || rawStrand === "reverse"
        ? -1
        : rawStrand === "0" || rawStrand === "none"
          ? 0
          : 1;

    const notes = notesIdx >= 0 ? (cells[notesIdx] ?? "").trim() || undefined : undefined;

    out.push({
      id: makeSlugId("feat-lib", name, out.length),
      name,
      type,
      sequence: seq,
      moleculeType,
      color,
      strand,
      ...(notes ? { notes } : {}),
    });
  }

  return out;
}

/** Serialize feature library entries to CSV or TSV. */
export function writeFeatureTable(
  features: Array<{
    name: string;
    type: FeatureType;
    sequence: string;
    moleculeType?: "DNA" | "RNA" | "protein";
    color?: string;
    strand?: Strand;
    notes?: string;
  }>,
  delimiter: TableDelimiter = ","
): string {
  const rows: string[][] = [
    ["Name", "Type", "Match Type", "Pattern", "Color", "Strand", "Description"],
  ];
  for (const f of features) {
    rows.push([
      f.name,
      f.type,
      f.moleculeType ?? "DNA",
      f.sequence.toUpperCase(),
      resolveColor(f.color, f.type),
      f.strand === -1 ? "-" : f.strand === 0 ? "0" : "+",
      f.notes ?? "",
    ]);
  }
  return writeDelimitedRows(rows, delimiter);
}

/** Parse a construct collection / registry metadata CSV/TSV table. */
export function parseCollectionTable(
  input: Uint8Array | ArrayBuffer | string,
  delimiter?: TableDelimiter
): CollectionMetadataRow[] {
  const rows = parseDelimitedRows(input, delimiter);
  if (rows.length < 2) return [];
  const header = rows[0];

  const nameIdx = findColumn(header, [/^name$/, /^construct$/, /^plasmid$/, /^title$/]);
  if (nameIdx === -1) return [];

  const entityIdx = findColumn(header, [/^entity\s*id$/, /^registry\s*id$/, /^id$/]);
  const seqIdx = findColumn(header, [/^sequence$/, /^bases$/, /^dna\s*sequence$/]);
  const descIdx = findColumn(header, [/^description$/, /^notes?$/]);
  const resIdx = findColumn(header, [/^resistance$/, /^antibiotic$/, /^marker$/]);
  const strainIdx = findColumn(header, [/^strain$/, /^host$/]);
  const boxIdx = findColumn(header, [/^box(\s*location)?$/, /^location$/]);
  const verIdx = findColumn(header, [/^sequence\s*verified$/, /^verified$/]);
  const tagsIdx = findColumn(header, [/^tags?$/, /^folder$/, /^backbone$/]);

  const out: CollectionMetadataRow[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const name = (cells[nameIdx] ?? "").trim();
    if (!name) continue;

    const resRaw = resIdx >= 0 ? (cells[resIdx] ?? "").trim() : "";
    const resistance = resRaw
      ? resRaw.split(/[;,/]/).map((s) => s.trim()).filter(Boolean)
      : undefined;
    const verRaw = (verIdx >= 0 ? cells[verIdx] ?? "" : "").trim().toLowerCase();
    const sequenceVerified =
      verRaw === "true" || verRaw === "yes" || verRaw === "verified" || verRaw === "pass"
        ? "verified"
        : verRaw === "mismatches" || verRaw === "fail"
          ? "mismatches"
          : verRaw === "false" || verRaw === "no" || verRaw === "unverified"
            ? "unverified"
            : undefined;
    const tagRaw = tagsIdx >= 0 ? (cells[tagsIdx] ?? "").trim() : "";
    const tags = tagRaw
      ? tagRaw.split(/[;,]/).map((t) => t.trim()).filter(Boolean)
      : [];

    const seqRaw = seqIdx >= 0 ? (cells[seqIdx] ?? "").replace(/[^A-Za-z]/g, "").toUpperCase() : "";

    out.push({
      name,
      ...(entityIdx >= 0 && cells[entityIdx]?.trim() ? { entityId: cells[entityIdx].trim() } : {}),
      ...(seqRaw ? { sequence: seqRaw } : {}),
      ...(descIdx >= 0 && cells[descIdx]?.trim() ? { description: cells[descIdx].trim() } : {}),
      ...(resistance && resistance.length > 0 ? { resistance } : {}),
      ...(strainIdx >= 0 && cells[strainIdx]?.trim() ? { strain: cells[strainIdx].trim() } : {}),
      ...(boxIdx >= 0 && cells[boxIdx]?.trim() ? { boxLocation: cells[boxIdx].trim() } : {}),
      ...(sequenceVerified ? { sequenceVerified } : {}),
      tags,
    });
  }
  return out;
}

/** Convert collection rows containing sequences into `Construct[]`. */
export function collectionRowsToConstructs(rows: CollectionMetadataRow[]): Construct[] {
  const constructs: Construct[] = [];
  for (const row of rows) {
    if (!row.sequence) continue;
    const c = createBaseConstruct({
      name: row.name,
      description: row.description,
      sequence: row.sequence,
      topology: "circular",
      tags: [...row.tags, ...(row.entityId ? [`registry:${row.entityId}`] : [])],
    });
    c.metadata.inventory = {
      ...(row.resistance ? { resistance: row.resistance } : {}),
      ...(row.strain ? { strain: row.strain } : {}),
      ...(row.boxLocation ? { boxLocation: row.boxLocation } : {}),
      ...(row.sequenceVerified ? { sequenceVerified: row.sequenceVerified } : {}),
    };
    constructs.push(c);
  }
  return constructs;
}

/** Parse a CRISPR guides CSV/TSV table (e.g., Benchling CRISPR Guide RNA export). */
export function parseCrisprTable(
  input: Uint8Array | ArrayBuffer | string,
  delimiter?: TableDelimiter
): CrisprTableRow[] {
  const rows = parseDelimitedRows(input, delimiter);
  if (rows.length < 2) return [];
  const header = rows[0];

  const spacerIdx = findColumn(header, [
    /^spacer$/,
    /^target(\s*sequence)?$/,
    /^guide(\s*sequence)?$/,
    /^bases$/,
    /^sequence$/,
  ]);
  const pamIdx = findColumn(header, [/^pam$/]);
  if (spacerIdx === -1 || pamIdx === -1) return [];

  const nameIdx = findColumn(header, [/^name$/, /^guide\s*name$/, /^id$/]);
  const constructIdx = findColumn(header, [/^construct$/, /^target\s*gene$/, /^sequence\s*name$/, /^plasmid$/]);
  const strandIdx = findColumn(header, [/^strand$/, /^orientation$/]);
  const posIdx = findColumn(header, [/^position$/, /^start$/, /^location$/]);
  const onScoreIdx = findColumn(header, [/on[-\s]*target/, /^efficiency/, /^score$/]);
  const offScoreIdx = findColumn(header, [/off[-\s]*target/, /^specificity/]);
  const casIdx = findColumn(header, [/^cas(\s*enzyme)?$/, /^nuclease$/]);

  const out: CrisprTableRow[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r];
    const spacer = (cells[spacerIdx] ?? "").replace(/[^A-Za-z]/g, "").toUpperCase();
    const pam = (cells[pamIdx] ?? "").replace(/[^A-Za-z]/g, "").toUpperCase();
    if (!spacer || !pam) continue;

    const rawStrand = (strandIdx >= 0 ? cells[strandIdx] ?? "" : "+").trim();
    const strand: 1 | -1 = rawStrand === "-1" || rawStrand === "-" ? -1 : 1;
    const rawPos = posIdx >= 0 ? parseInt(cells[posIdx] ?? "0", 10) : 0;
    const start = Number.isNaN(rawPos) ? 0 : Math.max(0, rawPos);
    const end = start + spacer.length;
    const cutPosition = strand === 1 ? Math.max(0, end - 3) : start + 3;

    const onScore = onScoreIdx >= 0 ? parseFloat(cells[onScoreIdx] ?? "") : 50;
    const offScore = offScoreIdx >= 0 ? parseFloat(cells[offScoreIdx] ?? "") : 50;
    let gc = 0;
    for (let i = 0; i < spacer.length; i++) {
      if (spacer[i] === "G" || spacer[i] === "C") gc++;
    }
    const gcPercent = Math.round((gc / spacer.length) * 1000) / 10;
    const casEnzyme = (casIdx >= 0 ? cells[casIdx]?.trim() : "") || "SpCas9";
    const guideName = nameIdx >= 0 ? cells[nameIdx]?.trim() : undefined;
    const constructName = constructIdx >= 0 ? cells[constructIdx]?.trim() || undefined : undefined;

    out.push({
      ...(constructName ? { constructName } : {}),
      guide: {
        id: makeSlugId("crispr", guideName || spacer.slice(0, 8), out.length),
        spacer,
        pam,
        casEnzyme,
        start,
        end,
        strand,
        cutPosition,
        onTargetScore: Number.isNaN(onScore) ? 50 : onScore,
        specificityScore: Number.isNaN(offScore) ? 50 : offScore,
        gcPercent,
        hasPolyT: spacer.includes("TTTT"),
        ...(guideName ? { notes: guideName } : {}),
      },
    });
  }
  return out;
}
