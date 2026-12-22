/**
 * Full Read + Write GFF3 (.gff, .gff3) annotations + embedded `##FASTA` section codec.
 */

import type { Construct, Feature, MoleculeType, Strand } from "../types/construct";
import { parseFasta, writeFasta } from "./fasta";
import {
  createBaseConstruct,
  defaultFeatureColor,
  fileStem,
  makeSlugId,
  normalizeFeatureType,
  resolveColor,
  toText,
} from "./utils";

export interface Gff3ParseResult {
  constructs: Construct[];
  annotationsBySeqId: Record<string, Feature[]>;
}

export interface Gff3WriteOptions {
  /** Include embedded `##FASTA` sequence section (default: true). */
  includeFasta?: boolean;
}

function decodeGffAttr(val: string): string {
  try {
    return decodeURIComponent(val);
  } catch {
    // Decode valid %XX sequences even when a literal unencoded '%' appears in the value
    return val.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function encodeGffAttr(val: string): string {
  return val
    .replace(/%/g, "%25")
    .replace(/;/g, "%3B")
    .replace(/=/g, "%3D")
    .replace(/&/g, "%26")
    .replace(/,/g, "%2C")
    .replace(/\t/g, "%09")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/**
 * Parse a GFF3 file (with optional `##FASTA` embedded sequences) into constructs & feature map.
 */
export function parseGff3(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Gff3ParseResult {
  const text = toText(input).replace(/\r\n|\r/g, "\n");
  const fastaMarker = /^##FASTA\s*$/m.exec(text);
  const gffBody = fastaMarker ? text.slice(0, fastaMarker.index) : text;
  const fastaBody = fastaMarker
    ? text.slice(fastaMarker.index + fastaMarker[0].length).trim()
    : "";

  const annotationsBySeqId: Record<string, Feature[]> = {};
  const featureByIdBySeqId = new Map<string, Map<string, Feature>>();
  const regionMeta: Record<
    string,
    { start: number; end: number; circular?: boolean; moleculeType?: MoleculeType }
  > = {};
  const featureSegPhases = new WeakMap<Feature, string[]>();

  const lines = gffBody.split(/\r\n|\n|\r/);
  let featureCounter = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("##sequence-region")) {
      const parts = line.split(/\s+/);
      if (parts.length >= 4) {
        regionMeta[parts[1]] = {
          ...(regionMeta[parts[1]] ?? {}),
          start: parseInt(parts[2], 10) || 1,
          end: parseInt(parts[3], 10) || 0,
        };
      }
      continue;
    }
    if (line.startsWith("##molecule-type")) {
      const parts = line.split(/\s+/);
      const mol = parts[2];
      if (
        parts.length >= 3 &&
        (mol === "dsDNA" || mol === "ssDNA" || mol === "RNA" || mol === "protein")
      ) {
        regionMeta[parts[1]] = {
          ...(regionMeta[parts[1]] ?? { start: 1, end: 0 }),
          moleculeType: mol,
        };
      }
      continue;
    }
    if (line.startsWith("#")) continue;

    const cols = line.split("\t");
    if (cols.length < 8) continue;

    const [seqId, , rawType, startStr, endStr, , strandStr, phaseStr = ".", attrStr = ""] = cols;
    const start1 = parseInt(startStr, 10);
    const end1 = parseInt(endStr, 10);
    if (Number.isNaN(start1) || Number.isNaN(end1)) continue;

    const attrs: Record<string, string[]> = {};
    for (const pair of attrStr.split(";")) {
      const trimmed = pair.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const decodedKey = decodeGffAttr(trimmed.slice(0, eq).trim())
        .replace(/[\x00-\x1f\x7f]+/g, " ")
        .trim();
      // Drop `_`-prefixed internal metadata keys so external GFF3 cannot spoof `_gb_key` / `_gb_segment_strands` / `_gff_phases`.
      if (!decodedKey || decodedKey.startsWith("_")) continue;
      // Normalize any whitespace, quotes, `=`, or `/` inside external attribute keys
      const safeKey = /[\s="'/]/.test(decodedKey)
        ? decodedKey.replace(/[\s="'/]+/g, "_").replace(/^_+|_+$/g, "")
        : decodedKey;
      if (!safeKey) continue;
      const rawVals = trimmed.slice(eq + 1).split(",");
      const decodedVals = rawVals.map((v) => decodeGffAttr(v.trim()));
      if (!attrs[safeKey]) attrs[safeKey] = [];
      attrs[safeKey].push(...decodedVals);
    }

    const hasNonCircularQualifiers = Object.keys(attrs).some(
      (k) => !["id", "name", "is_circular"].includes(k.toLowerCase())
    );
    if (attrs.Is_circular?.[0]?.toLowerCase() === "true") {
      regionMeta[seqId] = {
        ...(regionMeta[seqId] ?? { start: 1, end: end1 }),
        circular: true,
      };
      if (rawType.toLowerCase() === "region" && !hasNonCircularQualifiers) continue;
    }

    const type = normalizeFeatureType(rawType);
    const strand: Strand = strandStr === "+" ? 1 : strandStr === "-" ? -1 : 0;
    const name = attrs.Name?.[0] ?? attrs.ID?.[0] ?? rawType;
    const color = attrs.color?.[0]
      ? resolveColor(attrs.color[0], type)
      : defaultFeatureColor(type);
    const notes = attrs.Note?.join("\n");
    const phaseClean =
      phaseStr.trim() === "0" || phaseStr.trim() === "1" || phaseStr.trim() === "2"
        ? phaseStr.trim()
        : ".";

    const start0 = Math.max(0, start1 - 1);
    const end0 = Math.max(start1, end1);
    const declaredLen = regionMeta[seqId]?.end ?? 0;
    let segments: Array<{ start: number; end: number }>;
    let segPhases: string[];
    if (declaredLen > 0 && end0 > declaredLen && regionMeta[seqId]?.circular) {
      const seg1 = { start: Math.min(start0, declaredLen), end: declaredLen };
      const seg2 = { start: 0, end: Math.min(end0 - declaredLen, declaredLen) };
      segments = [seg1, seg2];
      if (phaseClean !== ".") {
        if (strand === -1) {
          // On `-` strand, 5'->3' transcription runs through seg2 first, then seg1
          const len2 = Math.max(0, seg2.end - seg2.start);
          const rem = ((len2 - Number(phaseClean)) % 3 + 3) % 3;
          const seg1Phase = String((3 - rem) % 3);
          segPhases = [seg1Phase, phaseClean];
        } else {
          const len1 = Math.max(0, seg1.end - seg1.start);
          const rem = ((len1 - Number(phaseClean)) % 3 + 3) % 3;
          const nextPhase = String((3 - rem) % 3);
          segPhases = [phaseClean, nextPhase];
        }
      } else {
        segPhases = [".", "."];
      }
    } else {
      segments = [{ start: start0, end: end0 }];
      segPhases = [phaseClean];
    }

    const feature: Feature = {
      id: attrs.ID?.[0] ?? makeSlugId("gff", name, featureCounter++),
      name,
      type,
      segments,
      strand,
      color,
      ...(notes ? { notes } : {}),
      qualifiers: attrs,
    };

    if (!annotationsBySeqId[seqId]) {
      annotationsBySeqId[seqId] = [];
      featureByIdBySeqId.set(seqId, new Map<string, Feature>());
    }
    const idMap = featureByIdBySeqId.get(seqId)!;
    // Merge multi-segment features sharing identical ID (O(1) Map lookup)
    const explicitId = attrs.ID?.[0];
    const existing = explicitId ? idMap.get(explicitId) : undefined;
    if (existing) {
      existing.segments.push(...feature.segments);
      const existingPhases = featureSegPhases.get(existing) ?? [];
      existingPhases.push(...segPhases);
      featureSegPhases.set(existing, existingPhases);
    } else {
      featureSegPhases.set(feature, segPhases);
      annotationsBySeqId[seqId].push(feature);
      if (explicitId) {
        idMap.set(explicitId, feature);
      }
    }
  }

  // Post-normalize circular wrapping segments (`end > seqLen`) AND sort multi-segment
  // features (`+`, `-1`, `0`) in ascending genomic order (preserving circular origin-wrapping order)
  // while keeping preserved per-segment GFF3 CDS phases aligned.
  const normalizeFeatures = (
    feats: Feature[],
    seqLen: number,
    isCircular: boolean
  ): Feature[] => {
    return feats.map((f) => {
      const origPhases = featureSegPhases.get(f) ?? f.segments.map(() => ".");
      let pairs = f.segments.map((seg, idx) => ({
        seg,
        phase: origPhases[idx] ?? ".",
      }));

      if (isCircular && seqLen > 0) {
        pairs = pairs.flatMap(({ seg, phase }) => {
          if (seg.end > seqLen) {
            const wrapEnd = Math.min(seg.end - seqLen, seqLen);
            const seg1 = { start: Math.min(seg.start, seqLen), end: seqLen };
            if (wrapEnd > 0) {
              const seg2 = { start: 0, end: wrapEnd };
              if (phase === "0" || phase === "1" || phase === "2") {
                if (f.strand === -1) {
                  const len2 = Math.max(0, seg2.end - seg2.start);
                  const rem = ((len2 - Number(phase)) % 3 + 3) % 3;
                  const seg1Phase = String((3 - rem) % 3);
                  return [
                    { seg: seg1, phase: seg1Phase },
                    { seg: seg2, phase },
                  ];
                }
                const len1 = Math.max(0, seg1.end - seg1.start);
                const rem = ((len1 - Number(phase)) % 3 + 3) % 3;
                const nextPhase = String((3 - rem) % 3);
                return [
                  { seg: seg1, phase },
                  { seg: seg2, phase: nextPhase },
                ];
              }
              return [
                { seg: seg1, phase: "." },
                { seg: seg2, phase: "." },
              ];
            }
            return [{ seg: seg1, phase }];
          }
          return [{ seg, phase }];
        });
      }

      if (pairs.length > 1) {
        const isOriginWrapping =
          isCircular &&
          seqLen > 0 &&
          pairs.some((p) => p.seg.end === seqLen) &&
          pairs.some((p) => p.seg.start === 0);
        if (!isOriginWrapping) {
          pairs = [...pairs].sort(
            (a, b) => a.seg.start - b.seg.start || a.seg.end - b.seg.end
          );
        }
      }

      const segs = pairs.map((p) => p.seg);
      const phases = pairs.map((p) => p.phase);
      const hasNumericPhase = phases.some((p) => p === "0" || p === "1" || p === "2");
      const qualifiers = f.qualifiers ? { ...f.qualifiers } : {};
      // Preserve CDS phases even when unset (`.`) so writeGff3 does not fabricate `"0"` on round-trip
      if (hasNumericPhase || f.type === "CDS") {
        qualifiers._gff_phases = phases;
      }

      return {
        ...f,
        segments: segs,
        ...(Object.keys(qualifiers).length > 0 ? { qualifiers } : {}),
      };
    });
  };

  let constructs: Construct[] = [];
  if (fastaBody) {
    constructs = parseFasta(fastaBody, filename).map((c) => {
      const meta = regionMeta[c.name];
      const isCircular = Boolean(meta?.circular) || c.topology === "circular";
      const seqLen = c.sequence.length || meta?.end || 0;
      const feats = normalizeFeatures(
        annotationsBySeqId[c.name] ?? [],
        seqLen,
        isCircular
      );
      annotationsBySeqId[c.name] = feats;
      const customFields: Record<string, string> = {
        ...(c.metadata.customFields ?? {}),
      };
      if (meta && meta.end > 0 && (meta.start > 1 || meta.end > c.sequence.length)) {
        customFields.gff3_region_start = String(meta.start || 1);
        customFields.gff3_region_end = String(meta.end);
      }
      return {
        ...c,
        topology: isCircular ? "circular" : c.topology,
        ...(meta?.moleculeType ? { moleculeType: meta.moleculeType } : {}),
        features: feats,
        metadata: {
          ...c.metadata,
          sourceFormat: "gff3",
          ...(Object.keys(customFields).length > 0 ? { customFields } : {}),
        },
      };
    });

    // Keep annotated seqIds that were NOT present in the embedded ##FASTA section
    const fastaSeqIds = new Set(constructs.map((c) => c.name));
    for (const seqId of Object.keys(annotationsBySeqId)) {
      if (fastaSeqIds.has(seqId)) continue;
      const meta = regionMeta[seqId];
      const isCircular = Boolean(meta?.circular);
      const seqLen = meta?.end ?? 0;
      const feats = normalizeFeatures(
        annotationsBySeqId[seqId],
        seqLen,
        isCircular
      );
      annotationsBySeqId[seqId] = feats;
      const c = createBaseConstruct({
        name: seqId,
        sequence: "",
        topology: isCircular ? "circular" : "linear",
        ...(meta?.moleculeType ? { moleculeType: meta.moleculeType } : {}),
        sourceFormat: "gff3",
      });
      if (meta && meta.end > 0) {
        c.metadata.customFields = {
          ...(c.metadata.customFields ?? {}),
          gff3_region_start: String(meta.start || 1),
          gff3_region_end: String(meta.end),
        };
      }
      c.features = feats;
      constructs.push(c);
    }
  } else {
    // Annotation-only GFF3: emit constructs per seqId (including empty circular regions) with empty sequence
    const seqIds = [
      ...new Set([...Object.keys(annotationsBySeqId), ...Object.keys(regionMeta)]),
    ];
    if (seqIds.length === 0) {
      const fallback = createBaseConstruct({
        name: fileStem(filename),
        sequence: "",
        sourceFormat: "gff3",
      });
      constructs = [fallback];
    } else {
      constructs = seqIds.map((seqId) => {
        const meta = regionMeta[seqId];
        const isCircular = Boolean(meta?.circular);
        const seqLen = meta?.end ?? 0;
        const feats = normalizeFeatures(
          annotationsBySeqId[seqId] ?? [],
          seqLen,
          isCircular
        );
        annotationsBySeqId[seqId] = feats;
        const c = createBaseConstruct({
          name: seqId,
          sequence: "",
          topology: isCircular ? "circular" : "linear",
          ...(meta?.moleculeType ? { moleculeType: meta.moleculeType } : {}),
          sourceFormat: "gff3",
        });
        if (meta && meta.end > 0) {
          c.metadata.customFields = {
            ...(c.metadata.customFields ?? {}),
            gff3_region_start: String(meta.start || 1),
            gff3_region_end: String(meta.end),
          };
        }
        c.features = feats;
        return c;
      });
    }
  }

  return { constructs, annotationsBySeqId };
}

const GFF3_CORE_ATTR_KEYS = new Set(["id", "name", "color", "note", "_gb_key"]);

function appendConstructGff3Body(
  lines: string[],
  construct: Construct,
  seqId: string
): void {
  const savedRegionStart = parseInt(
    construct.metadata.customFields?.gff3_region_start ?? "1",
    10
  );
  const regionStart = Number.isFinite(savedRegionStart) && savedRegionStart >= 1 ? savedRegionStart : 1;
  const savedRegionEnd = parseInt(
    construct.metadata.customFields?.gff3_region_end ?? "0",
    10
  );
  let maxFeatEnd = 0;
  for (const f of construct.features) {
    for (const s of f.segments) {
      if (s.end > maxFeatEnd) maxFeatEnd = s.end;
      if (s.start > maxFeatEnd) maxFeatEnd = s.start;
    }
  }
  const effectiveSeqLen =
    construct.sequence.length > 0
      ? construct.sequence.length
      : Number.isFinite(savedRegionEnd) && savedRegionEnd > 0
        ? Math.max(savedRegionEnd, maxFeatEnd)
        : maxFeatEnd;
  const regionEnd =
    regionStart > 1 && Number.isFinite(savedRegionEnd) && savedRegionEnd >= regionStart
      ? Math.max(savedRegionEnd, maxFeatEnd)
      : Math.max(regionStart, effectiveSeqLen);
  lines.push(`##sequence-region ${seqId} ${regionStart} ${regionEnd}`);
  if (construct.moleculeType !== "dsDNA") {
    lines.push(`##molecule-type ${seqId} ${construct.moleculeType}`);
  }

  const hasExplicitCircularRegion = construct.features.some(
    (f) => f.qualifiers?.Is_circular?.[0]?.toLowerCase() === "true"
  );
  if (construct.topology === "circular" && !hasExplicitCircularRegion) {
    lines.push(
      [
        seqId,
        "pStash",
        "region",
        String(regionStart),
        String(regionEnd),
        ".",
        "+",
        ".",
        `ID=${encodeGffAttr(seqId)};Name=${encodeGffAttr(construct.name)};Is_circular=true`,
      ].join("\t")
    );
  }

  const seqLen = effectiveSeqLen;
  const isCircular = construct.topology === "circular";

  for (const f of construct.features) {
    const strand = f.strand === 1 ? "+" : f.strand === -1 ? "-" : ".";
    const attrs: string[] = [
      `ID=${encodeGffAttr(f.id)}`,
      `Name=${encodeGffAttr(f.name)}`,
      `color=${encodeGffAttr(resolveColor(f.color, f.type))}`,
    ];
    if (f.notes) {
      const preservedNotes = f.qualifiers?.Note;
      if (
        preservedNotes &&
        preservedNotes.length > 0 &&
        preservedNotes.join("\n") === f.notes
      ) {
        attrs.push(`Note=${preservedNotes.map((v) => encodeGffAttr(v)).join(",")}`);
      } else {
        attrs.push(`Note=${encodeGffAttr(f.notes)}`);
      }
    }
    if (f.qualifiers) {
      for (const [k, vals] of Object.entries(f.qualifiers)) {
        if (
          !k ||
          k.startsWith("_") ||
          GFF3_CORE_ATTR_KEYS.has(k.toLowerCase()) ||
          !vals ||
          vals.length === 0
        ) {
          continue;
        }
        const encodedVals = vals.map((v) => encodeGffAttr(v)).join(",");
        attrs.push(`${encodeGffAttr(k)}=${encodedVals}`);
      }
    }
    const attrJoined = attrs.join(";");

    // Preserve explicit GFF3 phases when segment count matches; otherwise compute
    // authentic GFF3 cumulative CDS phase in 5'->3' transcriptional order:
    // phase = (3 - (cumulativeLen % 3)) % 3
    const preservedPhases = f.qualifiers?._gff_phases;
    const hasPreservedPhases =
      preservedPhases !== undefined &&
      preservedPhases.length === f.segments.length &&
      preservedPhases.every((p) => p === "0" || p === "1" || p === "2" || p === ".");

    const phases: string[] = hasPreservedPhases
      ? preservedPhases.slice()
      : new Array(f.segments.length).fill(".");
    if (!hasPreservedPhases && f.type === "CDS") {
      const segLength = (seg: { start: number; end: number }): number => {
        if (isCircular && seqLen > 0 && seg.start > seg.end && seg.end > 0) {
          return Math.max(0, seqLen - seg.start) + seg.end;
        }
        return Math.max(0, seg.end - seg.start);
      };
      const codonStart = parseInt(f.qualifiers?.codon_start?.[0] ?? "1", 10);
      const initialPhase =
        codonStart === 2 ? 1 : codonStart === 3 ? 2 : 0;
      let cumulativeLen = initialPhase === 0 ? 0 : 3 - initialPhase;
      if (f.strand === -1) {
        for (let i = f.segments.length - 1; i >= 0; i--) {
          phases[i] = String((3 - (cumulativeLen % 3)) % 3);
          cumulativeLen += segLength(f.segments[i]);
        }
      } else {
        for (let i = 0; i < f.segments.length; i++) {
          phases[i] = String((3 - (cumulativeLen % 3)) % 3);
          cumulativeLen += segLength(f.segments[i]);
        }
      }
    }

    const gffType =
      f.qualifiers?.Is_circular?.[0]?.toLowerCase() === "true" && f.type === "misc_feature"
        ? "region"
        : f.type;
    for (let i = 0; i < f.segments.length; i++) {
      const seg = f.segments[i];
      const start1 = seg.start + 1;
      // GFF3 circular convention (Is_circular=true): origin-wrapping segment uses end = seg.end + seqLen
      const end1 =
        isCircular && seqLen > 0 && seg.start > seg.end && seg.end > 0
          ? seg.end + seqLen
          : Math.max(start1, seg.end);
      lines.push(
        [
          seqId,
          "pStash",
          gffType,
          String(start1),
          String(end1),
          ".",
          strand,
          phases[i],
          attrJoined,
        ].join("\t")
      );
    }
  }
}

/** Serialize a canonical `Construct` to GFF3 format (with optional embedded `##FASTA`). */
export function writeGff3(
  construct: Construct,
  options: Gff3WriteOptions = {}
): string {
  return writeGff3Multi([construct], options);
}

/**
 * Serialize multiple canonical `Construct` objects to a single valid multi-record GFF3 file
 * (single `##gff-version 3` header, all sequence-regions & features, and a single trailing `##FASTA`).
 */
export function writeGff3Multi(
  constructs: Construct[],
  options: Gff3WriteOptions = {}
): string {
  const includeFasta = options.includeFasta ?? true;
  const lines: string[] = ["##gff-version 3"];
  const fastaConstructs: Construct[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < constructs.length; i++) {
    const c = constructs[i];
    const baseId = c.name.replace(/\s+/g, "_") || `construct_${i + 1}`;
    let seqId = baseId;
    let suffix = 2;
    while (usedIds.has(seqId)) {
      seqId = `${baseId}_${suffix++}`;
    }
    usedIds.add(seqId);

    appendConstructGff3Body(lines, c, seqId);
    if (c.sequence.length > 0) {
      fastaConstructs.push({ ...c, name: seqId });
    }
  }

  if (includeFasta && fastaConstructs.length > 0) {
    lines.push("##FASTA");
    lines.push(writeFasta(fastaConstructs).trimEnd());
  }

  return lines.join("\n") + "\n";
}
