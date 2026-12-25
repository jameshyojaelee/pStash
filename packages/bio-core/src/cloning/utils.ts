/**
 * Internal shared cloning helpers for slicing parts, remapping features/primers
 * across circular/linear assemblies, and constructing PrimerOrderEntry items.
 */

import type { CloningPart, PrimerOrderEntry } from "../types/cloning";
import type {
  CloningHistoryNode,
  Construct,
  Feature,
  FeatureSegment,
  Primer,
  Strand,
  Topology,
} from "../types/construct";
import { gcContent, reverseComplement } from "../sequence/iupac";
import { sliceCircular } from "../sequence/operations";
import { calculateTm } from "../thermodynamics/tm";
import type { ThermoParams } from "../types/thermo";

let idCounter = 0;

export function makeUniqueId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}`;
}

export function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

export interface ExtractedPart {
  part: CloningPart;
  label: string;
  sequence: string;
  parentStart: number;
  parentEnd: number;
  wrapsOrigin: boolean;
  reversed: boolean;
}

/**
 * Extract the exact DNA sequence and coordinates for a `CloningPart`, respecting
 * `start`, `end`, `reverseComplement`, and circular origin wrap-around.
 */
export function extractPart(part: CloningPart, fallbackLabel?: string): ExtractedPart {
  const seq = part.construct.sequence.toUpperCase();
  const len = seq.length;
  const label = part.label ?? fallbackLabel ?? part.construct.name;
  const reversed = Boolean(part.reverseComplement);

  let parentStart = part.start ?? 0;
  let parentEnd = part.end ?? len;

  const isEmptyExplicitSpan =
    part.start !== undefined && part.end !== undefined && part.start === part.end;

  if (part.construct.topology === "circular" && len > 0) {
    if (part.start !== undefined) parentStart = mod(part.start, len);
    if (part.end !== undefined) {
      parentEnd = isEmptyExplicitSpan
        ? parentStart
        : part.end === len
          ? len
          : mod(part.end, len);
    }
  } else {
    parentStart = Math.max(0, Math.min(len, parentStart));
    parentEnd = Math.max(0, Math.min(len, parentEnd));
  }

  const wrapsOrigin =
    !isEmptyExplicitSpan &&
    part.construct.topology === "circular" &&
    part.start !== undefined &&
    part.end !== undefined &&
    parentStart > parentEnd;

  const rawSeq = isEmptyExplicitSpan
    ? ""
    : part.start === undefined && part.end === undefined
      ? seq
      : sliceCircular(seq, parentStart, parentEnd, part.construct.topology);

  const sequence = reversed ? reverseComplement(rawSeq, false) : rawSeq;

  return {
    part,
    label,
    sequence,
    parentStart,
    parentEnd,
    wrapsOrigin,
    reversed,
  };
}

/** Expand a potentially origin-wrapping segment on a sequence of length `seqLen` into linear pieces. */
function expandLinearSegments(seg: FeatureSegment, seqLen: number): FeatureSegment[] {
  if (seqLen === 0) return [];
  if (seg.start <= seg.end) {
    const s = Math.max(0, Math.min(seqLen, seg.start));
    const e = Math.max(0, Math.min(seqLen, seg.end));
    return e > s ? [{ start: s, end: e }] : [];
  }
  const out: FeatureSegment[] = [];
  if (seg.start < seqLen) out.push({ start: seg.start, end: seqLen });
  if (seg.end > 0) out.push({ start: 0, end: Math.min(seqLen, seg.end) });
  return out;
}

export interface RemapFlipOptions {
  /** Original pre-flip fragment length (defaults to `spanLen`). */
  origSpanLen?: number;
  /** Coordinate shift added after reversal (`-leftTrimForFlip` for inverted sticky-end fragments). */
  flipCoordOffset?: number;
  /** When true and mapping a full circular construct at childOffset 0, re-wrap [tail..spanLen] + [0..head] into { start: tail, end: head }. */
  isCircular?: boolean;
}

/**
 * Intersect a parent linear segment `[s, e)` against a parent span (which may wrap origin)
 * and project the surviving sub-interval(s) into the child construct starting at `childOffset`,
 * preserving biological 5'->3' order along the segment (or reversed order when `reversed` is true).
 */
function projectSegment(
  seg: FeatureSegment,
  parentLen: number,
  spanStart: number,
  spanEnd: number,
  spanLen: number,
  wrapsOrigin: boolean,
  reversed: boolean,
  childOffset: number,
  flipOptions?: RemapFlipOptions,
): FeatureSegment[] {
  // Represent the parent span as 1 or 2 linear intervals with their local offset within the span
  const spanIntervals: Array<{ start: number; end: number; localOffset: number }> = wrapsOrigin
    ? [
        { start: spanStart, end: parentLen, localOffset: 0 },
        { start: 0, end: spanEnd, localOffset: parentLen - spanStart },
      ]
    : [{ start: spanStart, end: spanEnd, localOffset: 0 }];

  const projected: FeatureSegment[] = [];
  const origSpanLen = flipOptions?.origSpanLen ?? spanLen;
  const flipCoordOffset = flipOptions?.flipCoordOffset ?? 0;

  for (const piece of expandLinearSegments(seg, parentLen)) {
    const pieceHits: Array<{ ovStart: number; mapped: FeatureSegment }> = [];
    for (const iv of spanIntervals) {
      const ovStart = Math.max(piece.start, iv.start);
      const ovEnd = Math.min(piece.end, iv.end);
      if (ovEnd <= ovStart) continue;

      const localStart = iv.localOffset + (ovStart - iv.start);
      const localEnd = iv.localOffset + (ovEnd - iv.start);

      if (reversed) {
        const rawRevStart = origSpanLen - localEnd + flipCoordOffset;
        const rawRevEnd = origSpanLen - localStart + flipCoordOffset;
        const revStart = Math.max(0, Math.min(spanLen, rawRevStart));
        const revEnd = Math.max(0, Math.min(spanLen, rawRevEnd));
        if (revEnd > revStart) {
          pieceHits.push({
            ovStart,
            mapped: {
              start: childOffset + revStart,
              end: childOffset + revEnd,
            },
          });
        }
      } else {
        pieceHits.push({
          ovStart,
          mapped: {
            start: childOffset + localStart,
            end: childOffset + localEnd,
          },
        });
      }
    }

    // Order hits within a single linear piece by parent coordinate (5'->3' along piece)
    if (pieceHits.length > 1) {
      pieceHits.sort((a, b) => a.ovStart - b.ovStart);
    }
    for (const hit of pieceHits) {
      projected.push(hit.mapped);
    }
  }

  // Flip segment order when reverse-complementing so -1/+1 feature extraction preserves 5'->3' coding order
  if (reversed) {
    projected.reverse();
  }

  // Merge adjacent contiguous pieces in biological order without sorting by start coordinate
  const merged: FeatureSegment[] = [];
  for (const s of projected) {
    const prev = merged[merged.length - 1];
    if (prev && prev.end === s.start) {
      prev.end = s.end;
    } else {
      merged.push({ ...s });
    }
  }
  return merged;
}

/**
 * Remap all features from a parent construct span into a child construct starting at `childOffset`.
 */
export function remapFeaturesFromSpan(
  parent: Construct,
  spanStart: number,
  spanEnd: number,
  spanLen: number,
  wrapsOrigin: boolean,
  reversed: boolean,
  childOffset: number,
  idSuffix = "",
  flipOptions?: RemapFlipOptions,
  isCircular = false,
): Feature[] {
  const parentLen = parent.sequence.length;
  const remapped: Feature[] = [];
  const circularChild = isCircular || Boolean(flipOptions?.isCircular);

  for (const f of parent.features) {
    const orderedSourceSegments = reversed ? [...f.segments].reverse() : f.segments;
    const newSegments: FeatureSegment[] = [];
    for (const seg of orderedSourceSegments) {
      newSegments.push(
        ...projectSegment(
          seg,
          parentLen,
          spanStart,
          spanEnd,
          spanLen,
          wrapsOrigin,
          reversed,
          childOffset,
          flipOptions,
        ),
      );
    }

    if (newSegments.length === 0) continue;

    // Merge contiguous pieces in biological 5'->3' order (never sort by start, which scrambles origin-wrapping features)
    const merged: FeatureSegment[] = [];
    for (const seg of newSegments) {
      const prev = merged[merged.length - 1];
      if (prev && prev.end === seg.start) {
        prev.end = seg.end;
      } else {
        merged.push({ ...seg });
      }
    }

    // Re-wrap [tail..spanLen] followed by [0..head] back into a circular wrapping segment when projecting a standalone circular construct
    if (circularChild && childOffset === 0 && merged.length >= 2) {
      const rewrapped: FeatureSegment[] = [];
      for (const seg of merged) {
        const prev = rewrapped[rewrapped.length - 1];
        if (prev && prev.start <= prev.end && seg.start <= seg.end && prev.end === spanLen && seg.start === 0) {
          prev.end = seg.end;
        } else {
          rewrapped.push(seg);
        }
      }
      merged.length = 0;
      merged.push(...rewrapped);
    }

    const newStrand: Strand = reversed
      ? f.strand === 1
        ? -1
        : f.strand === -1
          ? 1
          : 0
      : f.strand;

    remapped.push({
      ...f,
      id: idSuffix ? `${f.id}-${idSuffix}` : f.id,
      segments: merged,
      strand: newStrand,
      ...(f.qualifiers ? { qualifiers: { ...f.qualifiers } } : {}),
    });
  }

  return remapped;
}

/**
 * Remap primers whose full annealing region falls within a parent span into the child construct.
 * Supports circular origin-spanning primers (`start > end`): merges contiguous pieces when
 * unwrapped into a linear span, and re-wraps `[tail..spanLen] + [0..head]` into `{ start: tail, end: head }`
 * when projecting onto a circular construct at `childOffset === 0`.
 */
export function remapPrimersFromSpan(
  parent: Construct,
  spanStart: number,
  spanEnd: number,
  spanLen: number,
  wrapsOrigin: boolean,
  reversed: boolean,
  childOffset: number,
  idSuffix = "",
  flipOptions?: RemapFlipOptions,
  isCircular?: boolean,
): Primer[] {
  const parentLen = parent.sequence.length;
  const remapped: Primer[] = [];
  const circularChild =
    isCircular ??
    flipOptions?.isCircular ??
    (parent.topology === "circular" &&
      !wrapsOrigin &&
      spanStart === 0 &&
      spanEnd === parentLen &&
      spanLen === parentLen &&
      childOffset === 0);

  for (const p of parent.primers) {
    const origLen = p.start <= p.end ? p.end - p.start : parentLen - p.start + p.end;
    if (origLen <= 0) continue;

    const projected = projectSegment(
      { start: p.start, end: p.end },
      parentLen,
      spanStart,
      spanEnd,
      spanLen,
      wrapsOrigin,
      reversed,
      childOffset,
      flipOptions,
    );

    const mappedLen = projected.reduce((acc, s) => acc + (s.end - s.start), 0);
    // Keep primer only if its annealing region is completely intact
    if (mappedLen !== origLen) continue;

    let finalStart: number | undefined;
    let finalEnd: number | undefined;

    if (projected.length === 1) {
      finalStart = projected[0].start;
      finalEnd = projected[0].end;
    } else if (
      circularChild &&
      childOffset === 0 &&
      projected.length === 2 &&
      projected[0].start <= projected[0].end &&
      projected[1].start <= projected[1].end &&
      projected[0].end === spanLen &&
      projected[1].start === 0
    ) {
      finalStart = projected[0].start;
      finalEnd = projected[1].end;
    }

    if (finalStart === undefined || finalEnd === undefined) continue;

    remapped.push({
      ...p,
      id: idSuffix ? `${p.id}-${idSuffix}` : p.id,
      start: finalStart,
      end: finalEnd,
      strand: reversed ? (p.strand === 1 ? -1 : 1) : p.strand,
    });
  }

  return remapped;
}

/**
 * Build a `PrimerOrderEntry` with appropriate synthesis scale & purification for oligo length.
 */
export function buildPrimerOrderEntry(
  primer: {
    name: string;
    sequence: string;
    tm?: number;
    gcPercent?: number;
    notes?: string;
  },
  thermo?: ThermoParams,
): PrimerOrderEntry {
  const seq = primer.sequence.toUpperCase();
  const length = seq.length;
  const gc = primer.gcPercent ?? Number(gcContent(seq).toFixed(1));
  const tm = primer.tm ?? calculateTm(seq, thermo).tm;

  const scale: PrimerOrderEntry["scale"] = length > 60 ? "100nm" : "25nm";
  const purification: PrimerOrderEntry["purification"] = length > 60 ? "PAGE" : "STD";

  return {
    name: primer.name,
    sequence: seq,
    length,
    scale,
    purification,
    tm: Number(tm.toFixed(1)),
    gcPercent: Number(gc.toFixed(1)),
    ...(primer.notes ? { notes: primer.notes } : {}),
  };
}

/**
 * Construct a clean assembled `Construct` object with normalized metadata.
 */
export function buildAssembledConstruct(params: {
  id?: string;
  name: string;
  description?: string;
  topology: Topology;
  sequence: string;
  features: Feature[];
  primers: Primer[];
  history: CloningHistoryNode[];
  tags?: string[];
  methylation?: Construct["metadata"]["methylation"];
}): Construct {
  const now = new Date().toISOString();
  return {
    schemaVersion: "1.0.0",
    id: params.id ?? makeUniqueId("construct"),
    name: params.name,
    description: params.description,
    topology: params.topology,
    moleculeType: "dsDNA",
    sequence: params.sequence.toUpperCase(),
    features: params.features,
    primers: params.primers,
    history: params.history,
    alignments: [],
    metadata: {
      createdAt: now,
      updatedAt: now,
      sourceFormat: "pstash",
      methylation: params.methylation ?? { dam: true, dcm: true, cpg: false },
      tags: params.tags ?? [],
    },
  };
}
