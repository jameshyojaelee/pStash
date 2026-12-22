/**
 * Full Read + Write pStash native `.pstash.json` codec with schema validation.
 */

import type {
  AlignmentRecord,
  AlignmentVariant,
  CloningHistoryNode,
  Construct,
  Feature,
  FeatureSegment,
  MoleculeType,
  Primer,
  Strand,
  Topology,
} from "../types/construct";
import {
  defaultFeatureColor,
  isValidInsdcFeatureKey,
  normalizeFeatureType,
  sanitizeInsdcQualifierKey,
  toText,
} from "./utils";

const VALID_TOPOLOGIES = new Set<Topology>(["circular", "linear"]);
const VALID_MOLECULE_TYPES = new Set<MoleculeType>([
  "dsDNA",
  "ssDNA",
  "RNA",
  "protein",
]);
const VALID_STRANDS = new Set<Strand>([1, -1, 0]);

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isNonNegativeInt(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val) && val >= 0;
}

function validateFeatureSegment(
  rawSeg: unknown,
  featIdx: number,
  segIdx: number,
  seqLen: number,
  topology: Topology
): FeatureSegment {
  if (!isPlainObject(rawSeg)) {
    throw new Error(
      `Invalid .pstash.json: features[${featIdx}].segments[${segIdx}] must be an object`
    );
  }
  const { start, end } = rawSeg;
  if (!isNonNegativeInt(start) || !isNonNegativeInt(end)) {
    throw new Error(
      `Invalid .pstash.json: features[${featIdx}].segments[${segIdx}] requires non-negative integer start/end`
    );
  }
  if (start > seqLen || end > seqLen) {
    throw new Error(
      `Invalid .pstash.json: features[${featIdx}].segments[${segIdx}] (${start}..${end}) exceeds sequence length (${seqLen})`
    );
  }
  if (topology === "linear" && start > end) {
    throw new Error(
      `Invalid .pstash.json: features[${featIdx}].segments[${segIdx}] linear segment must have start <= end (${start}..${end})`
    );
  }
  return { start, end };
}

function validateFeature(
  rawFeat: unknown,
  idx: number,
  seqLen: number,
  topology: Topology
): Feature {
  if (!isPlainObject(rawFeat)) {
    throw new Error(`Invalid .pstash.json: features[${idx}] must be an object`);
  }
  if (typeof rawFeat.id !== "string" || !rawFeat.id.trim()) {
    throw new Error(`Invalid .pstash.json: features[${idx}].id must be a non-empty string`);
  }
  if (typeof rawFeat.name !== "string" || !rawFeat.name.trim()) {
    throw new Error(`Invalid .pstash.json: features[${idx}].name must be a non-empty string`);
  }
  if (!Array.isArray(rawFeat.segments) || rawFeat.segments.length === 0) {
    throw new Error(
      `Invalid .pstash.json: features[${idx}] ("${rawFeat.name}") must have a non-empty segments array`
    );
  }
  if (!VALID_STRANDS.has(rawFeat.strand as Strand)) {
    throw new Error(
      `Invalid .pstash.json: features[${idx}] ("${rawFeat.name}") has invalid strand "${String(rawFeat.strand)}"`
    );
  }

  const segments = rawFeat.segments.map((s, segIdx) =>
    validateFeatureSegment(s, idx, segIdx, seqLen, topology)
  );
  const type = normalizeFeatureType(
    typeof rawFeat.type === "string" ? rawFeat.type : undefined
  );
  const color =
    typeof rawFeat.color === "string" && rawFeat.color.trim()
      ? rawFeat.color.trim()
      : defaultFeatureColor(type);

  const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  let qualifiers: Record<string, string[]> | undefined;
  if (rawFeat.qualifiers !== undefined) {
    if (!isPlainObject(rawFeat.qualifiers)) {
      throw new Error(
        `Invalid .pstash.json: features[${idx}].qualifiers must be an object`
      );
    }
    const cleanQ = Object.create(null) as Record<string, string[]>;
    for (const [k, v] of Object.entries(rawFeat.qualifiers)) {
      if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
      const arr = Array.isArray(v)
        ? v.filter((x): x is string => typeof x === "string")
        : typeof v === "string"
          ? [v]
          : [];
      if (arr.length === 0) continue;

      if (k === "_gb_key") {
        if (isValidInsdcFeatureKey(arr[0]) && normalizeFeatureType(arr[0]) === type) {
          cleanQ._gb_key = [arr[0]];
        }
        continue;
      }
      if (k === "_gb_segment_strands") {
        if (arr.length === segments.length && arr.every((s) => s === "1" || s === "-1")) {
          cleanQ._gb_segment_strands = arr;
        }
        continue;
      }
      if (k === "_gb_remote_accessions") {
        if (
          arr.length === segments.length &&
          arr.every((a) => /^[A-Za-z0-9_.-]*$/.test(a))
        ) {
          cleanQ._gb_remote_accessions = arr;
        }
        continue;
      }
      if (k === "_gb_loc_op") {
        if (arr[0] === "order" || arr[0] === "bond" || arr[0] === "join") {
          cleanQ._gb_loc_op = [arr[0]];
        }
        continue;
      }
      if (k === "_gb_segment_partials") {
        if (
          arr.length === segments.length &&
          arr.every((p) => p === "" || p === "<" || p === ">" || p === "<>")
        ) {
          cleanQ._gb_segment_partials = arr;
        }
        continue;
      }
      if (k === "_gff_phases") {
        if (
          arr.length === segments.length &&
          arr.every((p) => p === "0" || p === "1" || p === "2" || p === ".")
        ) {
          cleanQ._gff_phases = arr;
        }
        continue;
      }
      if (k.startsWith("_")) {
        continue;
      }

      // Preserve safe printable Geneious/GFF3 keys (e.g. `5' extension`, `.color`) while blocking newlines/control chars/=/\"//
      const cleanedKey = k
        .replace(/[\x00-\x1f\x7f="/]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .trim();
      const safeKey =
        cleanedKey && !cleanedKey.startsWith("_")
          ? cleanedKey
          : sanitizeInsdcQualifierKey(k);
      if (!safeKey || safeKey.startsWith("_") || FORBIDDEN_PROTO_KEYS.has(safeKey)) continue;
      if (!Object.prototype.hasOwnProperty.call(cleanQ, safeKey)) cleanQ[safeKey] = [];
      cleanQ[safeKey].push(...arr);
    }
    const qKeys = Object.keys(cleanQ);
    if (qKeys.length > 0) {
      qualifiers = {};
      for (const qk of qKeys) {
        qualifiers[qk] = cleanQ[qk];
      }
    }
  }

  const translationTable =
    typeof rawFeat.translationTable === "number" &&
    Number.isInteger(rawFeat.translationTable) &&
    rawFeat.translationTable > 0
      ? rawFeat.translationTable
      : undefined;

  return {
    id: rawFeat.id.trim(),
    name: rawFeat.name.trim(),
    type,
    segments,
    strand: rawFeat.strand as Strand,
    color,
    ...(typeof rawFeat.notes === "string" ? { notes: rawFeat.notes } : {}),
    ...(qualifiers ? { qualifiers } : {}),
    ...(translationTable !== undefined ? { translationTable } : {}),
    ...(typeof rawFeat.label === "string" && rawFeat.label.trim()
      ? { label: rawFeat.label.trim() }
      : {}),
  };
}

function validatePrimer(
  rawPrimer: unknown,
  idx: number,
  seqLen: number,
  topology: Topology
): Primer {
  if (!isPlainObject(rawPrimer)) {
    throw new Error(`Invalid .pstash.json: primers[${idx}] must be an object`);
  }
  if (typeof rawPrimer.id !== "string" || !rawPrimer.id.trim()) {
    throw new Error(`Invalid .pstash.json: primers[${idx}].id must be a non-empty string`);
  }
  if (typeof rawPrimer.name !== "string" || !rawPrimer.name.trim()) {
    throw new Error(`Invalid .pstash.json: primers[${idx}].name must be a non-empty string`);
  }
  if (typeof rawPrimer.sequence !== "string" || !rawPrimer.sequence.trim()) {
    throw new Error(`Invalid .pstash.json: primers[${idx}].sequence must be a non-empty string`);
  }
  if (!isNonNegativeInt(rawPrimer.start) || !isNonNegativeInt(rawPrimer.end)) {
    throw new Error(
      `Invalid .pstash.json: primers[${idx}] requires non-negative integer start/end`
    );
  }
  if (rawPrimer.start > seqLen || rawPrimer.end > seqLen) {
    throw new Error(
      `Invalid .pstash.json: primers[${idx}] coordinates (${rawPrimer.start}..${rawPrimer.end}) exceed sequence length (${seqLen})`
    );
  }
  if (topology === "linear" && rawPrimer.start > rawPrimer.end) {
    throw new Error(
      `Invalid .pstash.json: primers[${idx}] linear primer must have start <= end (${rawPrimer.start}..${rawPrimer.end})`
    );
  }
  if (rawPrimer.strand !== 1 && rawPrimer.strand !== -1) {
    throw new Error(
      `Invalid .pstash.json: primers[${idx}].strand must be 1 or -1 (got "${String(rawPrimer.strand)}")`
    );
  }

  return {
    id: rawPrimer.id.trim(),
    name: rawPrimer.name.trim(),
    sequence: rawPrimer.sequence.replace(/\s+/g, "").toUpperCase(),
    start: rawPrimer.start,
    end: rawPrimer.end,
    strand: rawPrimer.strand,
    ...(typeof rawPrimer.tailLength === "number" && Number.isInteger(rawPrimer.tailLength) && rawPrimer.tailLength >= 0
      ? { tailLength: rawPrimer.tailLength }
      : {}),
    ...(typeof rawPrimer.tm === "number" && Number.isFinite(rawPrimer.tm)
      ? { tm: rawPrimer.tm }
      : {}),
    ...(typeof rawPrimer.tmFull === "number" && Number.isFinite(rawPrimer.tmFull)
      ? { tmFull: rawPrimer.tmFull }
      : {}),
    ...(typeof rawPrimer.gcPercent === "number" && Number.isFinite(rawPrimer.gcPercent)
      ? { gcPercent: rawPrimer.gcPercent }
      : {}),
    ...(typeof rawPrimer.color === "string" && rawPrimer.color.trim()
      ? { color: rawPrimer.color.trim() }
      : {}),
    ...(typeof rawPrimer.notes === "string" ? { notes: rawPrimer.notes } : {}),
    ...(typeof rawPrimer.oligoId === "string" && rawPrimer.oligoId.trim()
      ? { oligoId: rawPrimer.oligoId.trim() }
      : {}),
  };
}

function validateHistoryNode(rawNode: unknown, idx: number, fallbackIso: string): CloningHistoryNode {
  if (!isPlainObject(rawNode)) {
    throw new Error(`Invalid .pstash.json: history[${idx}] must be an object`);
  }
  if (typeof rawNode.id !== "string" || !rawNode.id.trim()) {
    throw new Error(`Invalid .pstash.json: history[${idx}].id must be a non-empty string`);
  }
  if (typeof rawNode.operation !== "string" || !rawNode.operation.trim()) {
    throw new Error(`Invalid .pstash.json: history[${idx}].operation must be a string`);
  }
  if (typeof rawNode.summary !== "string") {
    throw new Error(`Invalid .pstash.json: history[${idx}].summary must be a string`);
  }
  const parentIds = Array.isArray(rawNode.parentIds)
    ? rawNode.parentIds.filter((p): p is string => typeof p === "string")
    : [];

  return {
    ...(rawNode as unknown as CloningHistoryNode),
    id: rawNode.id.trim(),
    timestamp: typeof rawNode.timestamp === "string" ? rawNode.timestamp : fallbackIso,
    parentIds,
  };
}

function validateAlignmentRecord(
  rawRec: unknown,
  idx: number,
  fallbackIso: string,
  seqLen: number,
  topology: Topology
): AlignmentRecord {
  if (!isPlainObject(rawRec)) {
    throw new Error(`Invalid .pstash.json: alignments[${idx}] must be an object`);
  }
  if (typeof rawRec.id !== "string" || !rawRec.id.trim()) {
    throw new Error(`Invalid .pstash.json: alignments[${idx}].id must be a non-empty string`);
  }
  if (typeof rawRec.readName !== "string") {
    throw new Error(`Invalid .pstash.json: alignments[${idx}].readName must be a string`);
  }
  if (rawRec.strand !== 1 && rawRec.strand !== -1) {
    throw new Error(`Invalid .pstash.json: alignments[${idx}].strand must be 1 or -1`);
  }
  if (!isNonNegativeInt(rawRec.refStart) || !isNonNegativeInt(rawRec.refEnd)) {
    throw new Error(`Invalid .pstash.json: alignments[${idx}] requires non-negative integer refStart/refEnd`);
  }
  if (rawRec.refStart > seqLen || rawRec.refEnd > seqLen) {
    throw new Error(
      `Invalid .pstash.json: alignments[${idx}] coordinates (${rawRec.refStart}..${rawRec.refEnd}) exceed sequence length (${seqLen})`
    );
  }
  if (topology === "linear" && rawRec.refStart > rawRec.refEnd) {
    throw new Error(
      `Invalid .pstash.json: alignments[${idx}] linear alignment must have refStart <= refEnd (${rawRec.refStart}..${rawRec.refEnd})`
    );
  }
  if (!Array.isArray(rawRec.variants)) {
    throw new Error(`Invalid .pstash.json: alignments[${idx}].variants must be an array`);
  }
  const variants: AlignmentVariant[] = rawRec.variants.map((v, vIdx) => {
    if (!isPlainObject(v)) {
      throw new Error(`Invalid .pstash.json: alignments[${idx}].variants[${vIdx}] must be an object`);
    }
    if (
      !isNonNegativeInt(v.refPos) ||
      !isNonNegativeInt(v.refEnd) ||
      !isNonNegativeInt(v.readPos)
    ) {
      throw new Error(
        `Invalid .pstash.json: alignments[${idx}].variants[${vIdx}] requires non-negative integer refPos/refEnd/readPos`
      );
    }
    return v as unknown as AlignmentVariant;
  });

  return {
    ...(rawRec as unknown as AlignmentRecord),
    id: rawRec.id.trim(),
    readName: rawRec.readName,
    strand: rawRec.strand,
    refStart: rawRec.refStart,
    refEnd: rawRec.refEnd,
    variants,
    passed: Boolean(rawRec.passed),
    createdAt: typeof rawRec.createdAt === "string" ? rawRec.createdAt : fallbackIso,
  };
}

/** Validate and parse a `.pstash.json` document into a canonical `Construct`. */
export function parsePstash(input: Uint8Array | ArrayBuffer | string): Construct {
  const text = toText(input);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Invalid .pstash.json JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!isPlainObject(raw)) {
    throw new Error("Invalid .pstash.json: root must be a JSON object");
  }

  const obj = raw;
  if (obj.schemaVersion !== "1.0.0") {
    throw new Error(
      `Unsupported .pstash.json schemaVersion "${String(obj.schemaVersion)}" (expected "1.0.0")`
    );
  }
  if (typeof obj.id !== "string" || !obj.id.trim()) {
    throw new Error("Invalid .pstash.json: missing string field `id`");
  }
  if (typeof obj.name !== "string" || !obj.name.trim()) {
    throw new Error("Invalid .pstash.json: missing string field `name`");
  }
  if (typeof obj.sequence !== "string") {
    throw new Error("Invalid .pstash.json: missing string field `sequence`");
  }
  if (!VALID_TOPOLOGIES.has(obj.topology as Topology)) {
    throw new Error(
      `Invalid .pstash.json: invalid topology "${String(obj.topology)}"`
    );
  }
  if (!VALID_MOLECULE_TYPES.has(obj.moleculeType as MoleculeType)) {
    throw new Error(
      `Invalid .pstash.json: invalid moleculeType "${String(obj.moleculeType)}"`
    );
  }
  if (!Array.isArray(obj.features)) {
    throw new Error("Invalid .pstash.json: `features` must be an array");
  }
  if (!Array.isArray(obj.primers)) {
    throw new Error("Invalid .pstash.json: `primers` must be an array");
  }
  if (!Array.isArray(obj.history)) {
    throw new Error("Invalid .pstash.json: `history` must be an array");
  }
  if (!Array.isArray(obj.alignments)) {
    throw new Error("Invalid .pstash.json: `alignments` must be an array");
  }
  if (!isPlainObject(obj.metadata)) {
    throw new Error("Invalid .pstash.json: missing `metadata` object");
  }
  if (obj.crisprGuides !== undefined && !Array.isArray(obj.crisprGuides)) {
    throw new Error("Invalid .pstash.json: `crisprGuides` must be an array when present");
  }

  const topology = obj.topology as Topology;
  const moleculeType = obj.moleculeType as MoleculeType;
  const cleanSeq = obj.sequence.replace(/\s+/g, "").toUpperCase();
  const now = new Date().toISOString();

  const features = obj.features.map((f, idx) =>
    validateFeature(f, idx, cleanSeq.length, topology)
  );
  const primers = obj.primers.map((p, idx) =>
    validatePrimer(p, idx, cleanSeq.length, topology)
  );
  const history = obj.history.map((h, idx) => validateHistoryNode(h, idx, now));
  const alignments = obj.alignments.map((a, idx) =>
    validateAlignmentRecord(a, idx, now, cleanSeq.length, topology)
  );
  if (Array.isArray(obj.crisprGuides)) {
    for (let gIdx = 0; gIdx < obj.crisprGuides.length; gIdx++) {
      const g = obj.crisprGuides[gIdx];
      if (!isPlainObject(g)) {
        throw new Error(`Invalid .pstash.json: crisprGuides[${gIdx}] must be an object`);
      }
      if (typeof g.id !== "string" || !g.id.trim()) {
        throw new Error(`Invalid .pstash.json: crisprGuides[${gIdx}].id must be a non-empty string`);
      }
      if (typeof g.spacer !== "string" || !g.spacer.trim()) {
        throw new Error(`Invalid .pstash.json: crisprGuides[${gIdx}].spacer must be a non-empty string`);
      }
      if (typeof g.pam !== "string") {
        throw new Error(`Invalid .pstash.json: crisprGuides[${gIdx}].pam must be a string`);
      }
      if (!isNonNegativeInt(g.start) || !isNonNegativeInt(g.end)) {
        throw new Error(`Invalid .pstash.json: crisprGuides[${gIdx}] requires non-negative integer start/end`);
      }
    }
  }

  const meta = obj.metadata;
  const methylation = isPlainObject(meta.methylation)
    ? {
        dam: Boolean(meta.methylation.dam),
        dcm: Boolean(meta.methylation.dcm),
        cpg: Boolean(meta.methylation.cpg),
      }
    : { dam: false, dcm: false, cpg: false };

  return {
    ...(obj as unknown as Construct),
    schemaVersion: "1.0.0",
    id: obj.id.trim(),
    name: obj.name.trim(),
    topology,
    moleculeType,
    sequence: cleanSeq,
    features,
    primers,
    history,
    alignments,
    metadata: {
      ...(meta as unknown as Construct["metadata"]),
      createdAt: typeof meta.createdAt === "string" ? meta.createdAt : now,
      updatedAt: typeof meta.updatedAt === "string" ? meta.updatedAt : now,
      methylation,
      tags: Array.isArray(meta.tags)
        ? meta.tags.filter((t): t is string => typeof t === "string")
        : [],
    },
  };
}

/** Serialize a canonical `Construct` to `.pstash.json`. */
export function writePstash(construct: Construct, pretty = true): string {
  const normalized: Construct = {
    ...construct,
    schemaVersion: "1.0.0",
    sequence: construct.sequence.toUpperCase(),
  };
  return JSON.stringify(normalized, null, pretty ? 2 : undefined) + "\n";
}
