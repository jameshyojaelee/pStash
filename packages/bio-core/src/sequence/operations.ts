/**
 * Circular-aware sequence operations: slicing, editing, origin rotation, and motif search
 * (IUPAC, regex, reverse strand, circular wrap-around, and 6-frame protein translation search).
 */

import type {
  AlignmentRecord,
  AlignmentVariant,
  CloningHistoryNode,
  Construct,
  CrisprGuide,
  Feature,
  FeatureSegment,
  Primer,
  Topology,
} from "../types/construct";
import {
  isPalindromicIupac,
  iupacMatchesBase,
  iupacToRegex,
  normalizeSequence,
  reverseComplement,
  usesUracilAlphabet,
} from "./iupac";
import { translateDna } from "./translation";

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

/**
 * Slice a DNA/RNA/protein sequence with circular wrap-around awareness.
 *
 * - For `linear`: clamps `[start, end)` to `[0, seq.length]`.
 * - For `circular`:
 *   - `start === end`: returns `""`.
 *   - `start > end`: wraps around origin (`seq.slice(s) + seq.slice(0, e)`).
 *   - `end > seq.length` or `start < 0`: extracts `end - start` characters wrapping modulo `seq.length`.
 */
export function sliceCircular(
  seq: string,
  start: number,
  end: number,
  topology: Topology = "circular",
): string {
  const len = seq.length;
  if (len === 0) return "";

  if (topology === "linear") {
    const s = Math.max(0, Math.min(len, start));
    const e = Math.max(0, Math.min(len, end));
    if (s >= e) return "";
    return seq.slice(s, e);
  }

  if (start === end) return "";

  // Explicit wrap-around interval (start > end, both within/near [0, len])
  if (start > end) {
    const s = mod(start, len);
    const e = mod(end, len);
    if (e === 0) return seq.slice(s);
    if (s < e) return seq.slice(s, e);
    return seq.slice(s) + seq.slice(0, e);
  }

  // start < end
  const sliceLen = end - start;
  if (start >= 0 && end <= len) {
    return seq.slice(start, end);
  }

  let out = "";
  let pos = mod(start, len);
  let remaining = sliceLen;
  while (remaining > 0) {
    const chunk = Math.min(remaining, len - pos);
    out += seq.slice(pos, pos + chunk);
    remaining -= chunk;
    pos = 0;
  }
  return out;
}

/** Normalize a potentially wrap-around segment (`start > end`) into 1 or 2 linear segments in `[0, len]`. */
function expandSegment(seg: FeatureSegment, len: number): FeatureSegment[] {
  if (len === 0) return [];
  if (seg.start <= seg.end) {
    const s = Math.max(0, Math.min(len, seg.start));
    const e = Math.max(0, Math.min(len, seg.end));
    return e > s ? [{ start: s, end: e }] : [];
  }
  // Wrap-around segment
  const out: FeatureSegment[] = [];
  if (seg.start < len) out.push({ start: seg.start, end: len });
  if (seg.end > 0) out.push({ start: 0, end: Math.min(len, seg.end) });
  return out;
}

/** Merge contiguous adjacent segments (e.g. after rotating an origin-wrapping feature away from 0). */
function mergeAdjacentSegments(segments: FeatureSegment[]): FeatureSegment[] {
  if (segments.length <= 1) return segments;
  const merged: FeatureSegment[] = [{ ...segments[0] }];
  for (let i = 1; i < segments.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = segments[i];
    if (prev.end === curr.start) {
      prev.end = curr.end;
    } else {
      merged.push({ ...curr });
    }
  }
  return merged;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Insert a sequence at 0-indexed `position`, updating all feature segments and primers immutably.
 */
export function insertSequence(
  construct: Construct,
  position: number,
  insertSeq: string,
): Construct {
  if (!Number.isFinite(position)) {
    throw new RangeError(`Invalid insert position: ${String(position)}`);
  }
  const len = construct.sequence.length;
  const pos =
    construct.topology === "circular" && len > 0
      ? position === len
        ? len
        : mod(position, len)
      : Math.max(0, Math.min(len, position));

  const normType = usesUracilAlphabet(construct) ? "RNA" : "dsDNA";
  const cleanInsert = normalizeSequence(insertSeq, normType);
  if (cleanInsert.length === 0) {
    return { ...construct };
  }

  const insLen = cleanInsert.length;
  const newSeq = construct.sequence.slice(0, pos) + cleanInsert + construct.sequence.slice(pos);

  const shiftSeg = (seg: FeatureSegment): FeatureSegment => {
    if (seg.end <= pos) return { ...seg };
    if (seg.start >= pos) return { start: seg.start + insLen, end: seg.end + insLen };
    // Segment spans insertion point
    return { start: seg.start, end: seg.end + insLen };
  };

  const features: Feature[] = construct.features.map((f) => {
    const updatedSegments: FeatureSegment[] = [];
    const segs = f.segments;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (construct.topology === "circular" && len > 0 && s.start > s.end && s.end > 0) {
        // Preserve single origin-wrapping segment so insertions at pos === 0 or pos === len
        // stay inside the wrapping feature rather than splitting it into disjoint exons.
        const newStart = s.start >= pos ? s.start + insLen : s.start;
        const newEnd = s.end > pos ? s.end + insLen : s.end;
        updatedSegments.push({ start: newStart, end: newEnd });
        continue;
      }
      if (
        construct.topology === "circular" &&
        len > 0 &&
        (pos === 0 || pos === len) &&
        i + 1 < segs.length &&
        s.start <= s.end &&
        segs[i + 1].start <= segs[i + 1].end &&
        s.end === len &&
        segs[i + 1].start === 0
      ) {
        // Two adjacent origin-wrapping segments [x, len) + [0, y): keep inserted bases at origin inside feature
        const nextSeg = segs[i + 1];
        if (pos === 0) {
          updatedSegments.push({ start: s.start + insLen, end: len + insLen });
          updatedSegments.push({ start: 0, end: nextSeg.end + insLen });
        } else {
          updatedSegments.push({ start: s.start, end: len + insLen });
          updatedSegments.push({ start: 0, end: nextSeg.end });
        }
        i += 1;
        continue;
      }
      updatedSegments.push(...expandSegment(s, len).map(shiftSeg));
    }
    return {
      ...f,
      segments: updatedSegments,
    };
  });

  const shiftSpan = (
    start: number,
    end: number,
    wasWrapping = false,
  ): { start: number; end: number; wraps: boolean } => {
    if (start === end) {
      if (wasWrapping && construct.topology === "circular" && len > 0) {
        const newStart = start >= pos ? start + insLen : start;
        const newEnd = end > pos ? end + insLen : end;
        return { start: newStart, end: newEnd, wraps: true };
      }
      const shifted = start >= pos ? start + insLen : start;
      return { start: shifted, end: shifted, wraps: false };
    }
    if (start < end) {
      const updated = shiftSeg({ start, end });
      return { start: updated.start, end: updated.end, wraps: false };
    }
    if (construct.topology === "circular" && len > 0 && end === 0) {
      // Tail segment ending at origin (equivalent to [start, len)); do not absorb DNA inserted at pos === len
      const updated = shiftSeg({ start, end: len });
      return { start: updated.start, end: updated.end, wraps: false };
    }
    const newStart = start >= pos ? start + insLen : start;
    const newEnd = end > pos ? end + insLen : end;
    return { start: newStart, end: newEnd, wraps: true };
  };

  const primers: Primer[] = construct.primers.map((p) => {
    const updated = shiftSpan(p.start, p.end);
    return { ...p, start: updated.start, end: updated.end };
  });

  const alignments: AlignmentRecord[] = construct.alignments.map((a) => {
    const span = shiftSpan(a.refStart, a.refEnd, Boolean(a.wrapsOrigin));
    return {
      ...a,
      refStart: span.start,
      refEnd: span.end,
      ...(a.wrapsOrigin !== undefined || span.wraps ? { wrapsOrigin: span.wraps } : {}),
      variants: a.variants.map((v) => {
        const vSpan = shiftSpan(v.refPos, v.refEnd);
        return {
          ...v,
          refPos: vSpan.start,
          refEnd: vSpan.end,
        };
      }),
    };
  });

  const crisprGuides: CrisprGuide[] | undefined = construct.crisprGuides?.map((g) => {
    const span = shiftSpan(g.start, g.end);
    return {
      ...g,
      start: span.start,
      end: span.end,
      cutPosition: g.cutPosition >= pos ? g.cutPosition + insLen : g.cutPosition,
      ...(g.baseEditingHits
        ? {
            baseEditingHits: g.baseEditingHits.map((hit) => ({
              ...hit,
              constructPosition:
                hit.constructPosition >= pos
                  ? hit.constructPosition + insLen
                  : hit.constructPosition,
            })),
          }
        : {}),
    };
  });

  return {
    ...construct,
    sequence: newSeq,
    features,
    primers,
    alignments,
    ...(crisprGuides !== undefined ? { crisprGuides } : {}),
    metadata: {
      ...construct.metadata,
      updatedAt: nowIso(),
    },
  };
}

/**
 * Adjust a single linear segment `[seg.start, seg.end)` when deleting `[delStart, delEnd)`.
 * Returns `null` if the segment is completely deleted.
 */
function adjustSegmentForLinearDelete(
  seg: FeatureSegment,
  delStart: number,
  delEnd: number,
): FeatureSegment | null {
  const delLen = delEnd - delStart;
  if (delLen <= 0) return { ...seg };

  // Completely before deleted range
  if (seg.end <= delStart) return { ...seg };
  // Completely after deleted range
  if (seg.start >= delEnd) return { start: seg.start - delLen, end: seg.end - delLen };
  // Completely inside deleted range
  if (seg.start >= delStart && seg.end <= delEnd) return null;
  // Encompasses deleted range
  if (seg.start < delStart && seg.end > delEnd) {
    return { start: seg.start, end: seg.end - delLen };
  }
  // Overlaps left side of deleted range
  if (seg.start < delStart && seg.end > delStart) {
    return { start: seg.start, end: delStart };
  }
  // Overlaps right side of deleted range
  return { start: delStart, end: seg.end - delLen };
}

/**
 * Delete a 0-indexed half-open range `[start, end)` from a construct, updating features and primers.
 * For circular constructs, supports wrap-around deletion when `start > end`.
 */
export function deleteRange(construct: Construct, start: number, end: number): Construct {
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new RangeError(`Invalid delete range: [${String(start)}, ${String(end)})`);
  }
  if (construct.topology === "linear" && start > end) {
    throw new RangeError(`Invalid linear delete range: start (${start}) > end (${end})`);
  }
  const len = construct.sequence.length;
  if (len === 0 || start === end) return { ...construct };

  let delStart: number;
  let delEnd: number;

  if (construct.topology === "circular") {
    if (start < end && end - start >= len) {
      delStart = 0;
      delEnd = len;
    } else {
      const s = mod(start, len);
      const e = end === len ? len : mod(end, len);
      if (s === e) return { ...construct };
      if (s > e) {
        // Wrap-around deletion on circular construct: delete [s, len) AND [0, e)
        const afterTailDelete = s < len ? deleteRange(construct, s, len) : construct;
        return e > 0 ? deleteRange(afterTailDelete, 0, e) : afterTailDelete;
      }
      delStart = s;
      delEnd = e;
    }
  } else {
    delStart = Math.max(0, Math.min(len, start));
    delEnd = Math.max(0, Math.min(len, end));
  }
  if (delStart >= delEnd) return { ...construct };

  const newSeq = construct.sequence.slice(0, delStart) + construct.sequence.slice(delEnd);

  const features: Feature[] = [];
  for (const f of construct.features) {
    const updatedSegments = f.segments
      .flatMap((s) => expandSegment(s, len))
      .map((s) => adjustSegmentForLinearDelete(s, delStart, delEnd))
      .filter((s): s is FeatureSegment => s !== null && s.end > s.start);

    if (updatedSegments.length > 0) {
      features.push({
        ...f,
        segments: mergeAdjacentSegments(updatedSegments),
      });
    }
  }

  const delLen = delEnd - delStart;

  const deleteSpan = (
    spanStart: number,
    spanEnd: number,
    wasWrapping = false,
  ): { start: number; end: number; wraps: boolean } | null => {
    const isWrapping = spanStart > spanEnd || (wasWrapping && spanStart === spanEnd && len > 0);
    if (!isWrapping) {
      const updated = adjustSegmentForLinearDelete({ start: spanStart, end: spanEnd }, delStart, delEnd);
      if (!updated || updated.end <= updated.start) return null;
      return { start: updated.start, end: updated.end, wraps: false };
    }
    const p1 = adjustSegmentForLinearDelete({ start: spanStart, end: len }, delStart, delEnd);
    const p2 =
      spanEnd > 0
        ? adjustSegmentForLinearDelete({ start: 0, end: spanEnd }, delStart, delEnd)
        : null;
    if (p1 && p2) {
      if (p1.start <= p2.end) {
        return newSeq.length > 0 ? { start: 0, end: newSeq.length, wraps: false } : null;
      }
      return { start: p1.start, end: p2.end, wraps: true };
    }
    if (p1) return { start: p1.start, end: p1.end, wraps: false };
    if (p2) return { start: p2.start, end: p2.end, wraps: false };
    return null;
  };

  const primers: Primer[] = [];
  for (const p of construct.primers) {
    const updated = deleteSpan(p.start, p.end);
    if (updated) {
      primers.push({ ...p, start: updated.start, end: updated.end });
    }
  }

  const alignments: AlignmentRecord[] = [];
  for (const a of construct.alignments) {
    const span = deleteSpan(a.refStart, a.refEnd, Boolean(a.wrapsOrigin));
    if (!span) continue;
    const variants: AlignmentVariant[] = [];
    for (const v of a.variants) {
      if (v.refPos === v.refEnd) {
        if (v.refPos > delStart && v.refPos < delEnd) continue;
        const newPos = v.refPos >= delEnd ? v.refPos - delLen : v.refPos;
        variants.push({ ...v, refPos: newPos, refEnd: newPos });
      } else {
        const vSpan = deleteSpan(v.refPos, v.refEnd);
        if (!vSpan) continue;
        variants.push({ ...v, refPos: vSpan.start, refEnd: vSpan.end });
      }
    }
    alignments.push({
      ...a,
      refStart: span.start,
      refEnd: span.end,
      ...(a.wrapsOrigin !== undefined || span.wraps ? { wrapsOrigin: span.wraps } : {}),
      variants,
    });
  }

  const crisprGuides: CrisprGuide[] | undefined = construct.crisprGuides
    ? construct.crisprGuides.flatMap((g) => {
        const span = deleteSpan(g.start, g.end);
        if (!span) return [];
        const rawCut =
          g.cutPosition < delStart
            ? g.cutPosition
            : g.cutPosition >= delEnd
              ? g.cutPosition - delLen
              : Math.min(delStart, newSeq.length);
        const newCut =
          construct.topology === "circular" && newSeq.length > 0
            ? mod(rawCut, newSeq.length)
            : rawCut;
        return [
          {
            ...g,
            start: span.start,
            end: span.end,
            cutPosition: newCut,
            ...(g.baseEditingHits
              ? {
                  baseEditingHits: g.baseEditingHits.flatMap((hit) => {
                    if (hit.constructPosition >= delStart && hit.constructPosition < delEnd) {
                      return [];
                    }
                    return [
                      {
                        ...hit,
                        constructPosition:
                          hit.constructPosition >= delEnd
                            ? hit.constructPosition - delLen
                            : hit.constructPosition,
                      },
                    ];
                  }),
                }
              : {}),
          },
        ];
      })
    : undefined;

  return {
    ...construct,
    sequence: newSeq,
    features,
    primers,
    alignments,
    ...(crisprGuides !== undefined ? { crisprGuides } : {}),
    metadata: {
      ...construct.metadata,
      updatedAt: nowIso(),
    },
  };
}

/**
 * Replace a 0-indexed half-open range `[start, end)` with `replacementSeq`.
 * Preserves features encompassing the replaced region (ideal for mutagenesis/substitutions).
 */
export function replaceRange(
  construct: Construct,
  start: number,
  end: number,
  replacementSeq: string,
): Construct {
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    throw new RangeError(`Invalid replace range: [${String(start)}, ${String(end)})`);
  }
  if (construct.topology === "linear" && start > end) {
    throw new RangeError(`Invalid linear replace range: start (${start}) > end (${end})`);
  }
  const len = construct.sequence.length;
  const normType = usesUracilAlphabet(construct) ? "RNA" : "dsDNA";
  const cleanRep = normalizeSequence(replacementSeq, normType);

  if (start === end) {
    return insertSequence(construct, start, cleanRep);
  }

  let repStart: number;
  let repEnd: number;

  if (construct.topology === "circular" && len > 0) {
    if (start < end && end - start >= len) {
      repStart = 0;
      repEnd = len;
    } else {
      const s = mod(start, len);
      const e = end === len ? len : mod(end, len);
      if (s === e) {
        return insertSequence(construct, s, cleanRep);
      }
      if (s > e) {
        // Direct circular wrap-around replacement covering [s, len) U [0, e)
        const midLen = s - e;
        const insLen = cleanRep.length;
        const newSeq = construct.sequence.slice(e, s) + cleanRep;

        const coalesceWrapping = (segs: readonly FeatureSegment[]): FeatureSegment[] => {
          const out: FeatureSegment[] = [];
          for (let i = 0; i < segs.length; i++) {
            const cur = segs[i];
            if (
              i + 1 < segs.length &&
              cur.start <= cur.end &&
              segs[i + 1].start <= segs[i + 1].end &&
              cur.end === len &&
              segs[i + 1].start === 0
            ) {
              out.push({ start: cur.start, end: segs[i + 1].end });
              i += 1;
            } else {
              out.push({ ...cur });
            }
          }
          return out;
        };

        const adjustWrapSeg = (seg: FeatureSegment): FeatureSegment | null => {
          if (seg.start > seg.end) {
            // Origin-wrapping segment [seg.start, len) U [0, seg.end)
            if (seg.start <= s && seg.end >= e) {
              // Encompasses the entire replaced range across origin -> retain replacement DNA
              if (seg.start === s && seg.end === e && insLen === 0) return null;
              if (seg.start === s && seg.end > e && insLen === 0) {
                const ne = Math.min(seg.end, s) - e;
                return ne > 0 ? { start: 0, end: ne } : null;
              }
              if (seg.end > e) {
                return { start: seg.start - e, end: seg.end - e };
              }
              return { start: seg.start - e, end: midLen + insLen };
            }
            if (seg.start >= s && seg.end <= e) {
              return null;
            }
            if (seg.start < s && seg.end < e) {
              const ns = Math.max(seg.start, e) - e;
              return ns < midLen ? { start: ns, end: midLen } : null;
            }
            // seg.start > s && seg.end > e
            const ne = Math.min(seg.end, s) - e;
            return ne > 0 ? { start: 0, end: ne } : null;
          }
          // Full-plasmid linear segment [0, len) encompasses any wrap replacement
          if (seg.start === 0 && seg.end === len) {
            return midLen + insLen > 0 ? { start: 0, end: midLen + insLen } : null;
          }
          // Non-wrapping linear segment: intersect with surviving [e, s)
          const ns = Math.max(seg.start, e) - e;
          const ne = Math.min(seg.end, s) - e;
          return ne > ns ? { start: ns, end: ne } : null;
        };

        const adjustWrapSpan = (
          spanStart: number,
          spanEnd: number,
          wasWrapping = false,
        ): { start: number; end: number; wraps: boolean } | null => {
          if (wasWrapping && spanStart === spanEnd && len > 0) {
            return midLen + insLen > 0
              ? { start: 0, end: midLen + insLen, wraps: false }
              : null;
          }
          const updated = adjustWrapSeg({ start: spanStart, end: spanEnd });
          if (!updated) return null;
          return {
            start: updated.start,
            end: updated.end,
            wraps: updated.start > updated.end,
          };
        };

        const features: Feature[] = [];
        for (const f of construct.features) {
          const updated = coalesceWrapping(f.segments)
            .map(adjustWrapSeg)
            .filter((seg): seg is FeatureSegment => seg !== null);
          if (updated.length > 0) {
            features.push({
              ...f,
              segments: mergeAdjacentSegments(updated),
            });
          }
        }

        const primers: Primer[] = [];
        for (const p of construct.primers) {
          const updated = adjustWrapSeg({ start: p.start, end: p.end });
          if (updated) {
            primers.push({ ...p, start: updated.start, end: updated.end });
          }
        }

        const alignments: AlignmentRecord[] = [];
        for (const a of construct.alignments) {
          const span = adjustWrapSpan(a.refStart, a.refEnd, Boolean(a.wrapsOrigin));
          if (!span) continue;
          const variants: AlignmentVariant[] = [];
          for (const v of a.variants) {
            if (v.refPos === v.refEnd) {
              if (v.refPos >= e && v.refPos <= s) {
                const newPos = v.refPos - e;
                variants.push({ ...v, refPos: newPos, refEnd: newPos });
              }
            } else {
              const vSpan = adjustWrapSeg({ start: v.refPos, end: v.refEnd });
              if (vSpan) {
                variants.push({ ...v, refPos: vSpan.start, refEnd: vSpan.end });
              }
            }
          }
          alignments.push({
            ...a,
            refStart: span.start,
            refEnd: span.end,
            ...(a.wrapsOrigin !== undefined || span.wraps ? { wrapsOrigin: span.wraps } : {}),
            variants,
          });
        }

        const crisprGuides: CrisprGuide[] | undefined = construct.crisprGuides
          ? construct.crisprGuides.flatMap((g) => {
              const span = adjustWrapSpan(g.start, g.end);
              if (!span) return [];
              const newCut =
                g.cutPosition >= e && g.cutPosition < s
                  ? g.cutPosition - e
                  : Math.min(midLen, newSeq.length);
              return [
                {
                  ...g,
                  start: span.start,
                  end: span.end,
                  cutPosition: newCut,
                  ...(g.baseEditingHits
                    ? {
                        baseEditingHits: g.baseEditingHits.flatMap((hit) => {
                          if (hit.constructPosition < e || hit.constructPosition >= s) {
                            return [];
                          }
                          return [
                            {
                              ...hit,
                              constructPosition: hit.constructPosition - e,
                            },
                          ];
                        }),
                      }
                    : {}),
                },
              ];
            })
          : undefined;

        return {
          ...construct,
          sequence: newSeq,
          features,
          primers,
          alignments,
          ...(crisprGuides !== undefined ? { crisprGuides } : {}),
          metadata: {
            ...construct.metadata,
            updatedAt: nowIso(),
          },
        };
      }
      repStart = s;
      repEnd = e;
    }
  } else {
    repStart = Math.max(0, Math.min(len, start));
    repEnd = Math.max(0, Math.min(len, end));
  }
  const delLen = Math.max(0, repEnd - repStart);
  const insLen = cleanRep.length;
  const delta = insLen - delLen;

  const newSeq = construct.sequence.slice(0, repStart) + cleanRep + construct.sequence.slice(repEnd);

  const adjustSeg = (seg: FeatureSegment): FeatureSegment | null => {
    if (seg.end <= repStart) return { ...seg };
    if (seg.start >= repEnd) return { start: seg.start + delta, end: seg.end + delta };
    if (seg.start <= repStart && seg.end >= repEnd) {
      // Feature spans or exactly matches the replaced range
      const newEnd = seg.end + delta;
      return newEnd > seg.start ? { start: seg.start, end: newEnd } : null;
    }
    if (seg.start >= repStart && seg.end <= repEnd) {
      // Completely replaced
      return null;
    }
    if (seg.start < repStart && seg.end > repStart) {
      return { start: seg.start, end: repStart };
    }
    return { start: repStart + insLen, end: seg.end + delta };
  };

  const features: Feature[] = [];
  for (const f of construct.features) {
    const updatedSegments = f.segments
      .flatMap((s) => expandSegment(s, len))
      .map(adjustSeg)
      .filter((s): s is FeatureSegment => s !== null && s.end > s.start);

    if (updatedSegments.length > 0) {
      features.push({
        ...f,
        segments: mergeAdjacentSegments(updatedSegments),
      });
    }
  }

  const replaceSpan = (
    spanStart: number,
    spanEnd: number,
    wasWrapping = false,
  ): { start: number; end: number; wraps: boolean } | null => {
    const isWrapping = spanStart > spanEnd || (wasWrapping && spanStart === spanEnd && len > 0);
    if (!isWrapping) {
      const updated = adjustSeg({ start: spanStart, end: spanEnd });
      if (!updated || updated.end <= updated.start) return null;
      return { start: updated.start, end: updated.end, wraps: false };
    }
    const p1 = adjustSeg({ start: spanStart, end: len });
    const p2 = spanEnd > 0 ? adjustSeg({ start: 0, end: spanEnd }) : null;
    if (p1 && p2) {
      if (p1.start <= p2.end) {
        return newSeq.length > 0 ? { start: 0, end: newSeq.length, wraps: false } : null;
      }
      return { start: p1.start, end: p2.end, wraps: true };
    }
    if (p1) return { start: p1.start, end: p1.end, wraps: false };
    if (p2) return { start: p2.start, end: p2.end, wraps: false };
    return null;
  };

  const primers: Primer[] = [];
  for (const p of construct.primers) {
    const updated = replaceSpan(p.start, p.end);
    if (updated) {
      primers.push({ ...p, start: updated.start, end: updated.end });
    }
  }

  const alignments: AlignmentRecord[] = [];
  for (const a of construct.alignments) {
    const span = replaceSpan(a.refStart, a.refEnd, Boolean(a.wrapsOrigin));
    if (!span) continue;
    const variants: AlignmentVariant[] = [];
    for (const v of a.variants) {
      if (v.refPos === v.refEnd) {
        if (v.refPos > repStart && v.refPos < repEnd) continue;
        const newPos = v.refPos >= repEnd ? v.refPos + delta : v.refPos;
        variants.push({ ...v, refPos: newPos, refEnd: newPos });
      } else {
        const vSpan = replaceSpan(v.refPos, v.refEnd);
        if (!vSpan) continue;
        variants.push({ ...v, refPos: vSpan.start, refEnd: vSpan.end });
      }
    }
    alignments.push({
      ...a,
      refStart: span.start,
      refEnd: span.end,
      ...(a.wrapsOrigin !== undefined || span.wraps ? { wrapsOrigin: span.wraps } : {}),
      variants,
    });
  }

  const crisprGuides: CrisprGuide[] | undefined = construct.crisprGuides
    ? construct.crisprGuides.flatMap((g) => {
        const span = replaceSpan(g.start, g.end);
        if (!span) return [];
        const rawCut =
          g.cutPosition < repStart
            ? g.cutPosition
            : g.cutPosition >= repEnd
              ? g.cutPosition + delta
              : Math.min(newSeq.length, repStart + Math.min(g.cutPosition - repStart, insLen));
        const newCut =
          construct.topology === "circular" && newSeq.length > 0
            ? mod(rawCut, newSeq.length)
            : rawCut;
        return [
          {
            ...g,
            start: span.start,
            end: span.end,
            cutPosition: newCut,
            ...(g.baseEditingHits
              ? {
                  baseEditingHits: g.baseEditingHits.flatMap((hit) => {
                    if (hit.constructPosition >= repStart && hit.constructPosition < repEnd) {
                      return [];
                    }
                    return [
                      {
                        ...hit,
                        constructPosition:
                          hit.constructPosition >= repEnd
                            ? hit.constructPosition + delta
                            : hit.constructPosition,
                      },
                    ];
                  }),
                }
              : {}),
          },
        ];
      })
    : undefined;

  return {
    ...construct,
    sequence: newSeq,
    features,
    primers,
    alignments,
    ...(crisprGuides !== undefined ? { crisprGuides } : {}),
    metadata: {
      ...construct.metadata,
      updatedAt: nowIso(),
    },
  };
}

/**
 * Rotate the origin (position 0) of a circular construct to `newOrigin`.
 * Accurately transforms all feature segments (splitting newly wrapping features and
 * re-merging previously split origin-wrapping features), primers, alignments, and CRISPR guides.
 */
export function rotateOrigin(construct: Construct, newOrigin: number): Construct {
  if (construct.topology !== "circular") {
    throw new Error("Cannot rotate origin of a linear construct");
  }
  if (!Number.isFinite(newOrigin)) {
    throw new RangeError(`Invalid rotation origin: ${String(newOrigin)}`);
  }
  const len = construct.sequence.length;
  if (len === 0) return { ...construct };

  const shift = mod(newOrigin, len);
  if (shift === 0) {
    return {
      ...construct,
      features: construct.features.map((f) => ({
        ...f,
        segments: f.segments.map((s) => ({ ...s })),
      })),
      primers: construct.primers.map((p) => ({ ...p })),
      alignments: construct.alignments.map((a) => ({ ...a })),
      crisprGuides: construct.crisprGuides?.map((g) => ({ ...g })),
    };
  }

  const newSeq = construct.sequence.slice(shift) + construct.sequence.slice(0, shift);

  const rotateLinearSeg = (seg: FeatureSegment): FeatureSegment[] => {
    const segLen = seg.end - seg.start;
    if (segLen <= 0) return [];
    const ns = mod(seg.start - shift, len);
    if (ns + segLen <= len) {
      return [{ start: ns, end: ns + segLen }];
    }
    return [
      { start: ns, end: len },
      { start: 0, end: ns + segLen - len },
    ];
  };

  const features: Feature[] = construct.features.map((f) => {
    const expanded = f.segments.flatMap((s) => expandSegment(s, len));
    const rotated = expanded.flatMap(rotateLinearSeg);
    return {
      ...f,
      segments: mergeAdjacentSegments(rotated),
    };
  });

  const rotateSpan = (
    start: number,
    end: number,
    wasWrapping = false,
  ): { start: number; end: number; wraps: boolean } => {
    const spanLen =
      wasWrapping && start === end
        ? len
        : start <= end
          ? end - start
          : len - start + end;
    const ns = mod(start - shift, len);
    if (spanLen === 0) {
      return { start: ns, end: ns, wraps: false };
    }
    if (spanLen === len) {
      return { start: ns, end: ns === 0 ? len : ns, wraps: ns !== 0 };
    }
    if (ns + spanLen <= len) {
      return { start: ns, end: ns + spanLen, wraps: false };
    }
    return { start: ns, end: mod(ns + spanLen, len), wraps: true };
  };

  const primers: Primer[] = construct.primers.map((p) => {
    const { start, end } = rotateSpan(p.start, p.end);
    return { ...p, start, end };
  });

  const alignments: AlignmentRecord[] = construct.alignments.map((a) => {
    const { start, end, wraps } = rotateSpan(a.refStart, a.refEnd, Boolean(a.wrapsOrigin));
    return {
      ...a,
      refStart: start,
      refEnd: end,
      wrapsOrigin: wraps,
      variants: a.variants.map((v) => {
        const vLen =
          v.refPos === v.refEnd
            ? 0
            : v.refPos < v.refEnd
              ? v.refEnd - v.refPos
              : len - v.refPos + v.refEnd;
        const newRefPos = mod(v.refPos - shift, len);
        const rawEnd = newRefPos + vLen;
        const newRefEnd =
          vLen === 0 ? newRefPos : rawEnd <= len ? rawEnd : mod(rawEnd, len);
        return {
          ...v,
          refPos: newRefPos,
          refEnd: newRefEnd,
        };
      }),
    };
  });

  const crisprGuides: CrisprGuide[] | undefined = construct.crisprGuides?.map((g) => {
    const { start, end } = rotateSpan(g.start, g.end);
    return {
      ...g,
      start,
      end,
      cutPosition: mod(g.cutPosition - shift, len),
      ...(g.baseEditingHits
        ? {
            baseEditingHits: g.baseEditingHits.map((hit) => ({
              ...hit,
              constructPosition: mod(hit.constructPosition - shift, len),
            })),
          }
        : {}),
    };
  });

  return {
    ...construct,
    sequence: newSeq,
    features,
    primers,
    alignments,
    crisprGuides,
    metadata: {
      ...construct.metadata,
      updatedAt: nowIso(),
    },
  };
}

/**
 * Reverse-complement an entire circular or linear construct immutably.
 *
 * Accurately mirrors all feature segments (including spliced exons and origin-wrapping
 * intervals), flips all strands (`+1 <-> -1`, keeping `0` unchanged), remaps primers,
 * sequencing alignments, and CRISPR guides, and appends a provenance history entry.
 */
export function reverseComplementConstruct(construct: Construct): Construct {
  const len = construct.sequence.length;
  const timestamp = nowIso();
  const isRna = usesUracilAlphabet(construct);
  const newSeq = len > 0 ? reverseComplement(construct.sequence, isRna) : "";

  const features: Feature[] = construct.features.map((f) => {
    const expanded = f.segments.flatMap((s) => expandSegment(s, len));
    const flippedSegments = expanded
      .map((s) => ({ start: len - s.end, end: len - s.start }))
      .reverse();
    const flippedStrand: Feature["strand"] =
      f.strand === 1 ? -1 : f.strand === -1 ? 1 : 0;

    let qualifiers = f.qualifiers;
    const segStrands = f.qualifiers?._gb_segment_strands;
    if (Array.isArray(segStrands) && segStrands.length === f.segments.length) {
      const expandedStrands: string[] = [];
      for (let i = 0; i < f.segments.length; i++) {
        const count = expandSegment(f.segments[i], len).length;
        const flipped = String(segStrands[i]) === "-1" ? "1" : "-1";
        for (let k = 0; k < count; k++) expandedStrands.push(flipped);
      }
      qualifiers = {
        ...f.qualifiers,
        _gb_segment_strands: expandedStrands.reverse(),
      };
    }

    return {
      ...f,
      ...(qualifiers ? { qualifiers } : {}),
      segments: mergeAdjacentSegments(flippedSegments),
      strand: flippedStrand,
    };
  });

  const primers: Primer[] = construct.primers.map((p) => ({
    ...p,
    start: len - p.end,
    end: len - p.start,
    strand: p.strand === 1 ? -1 : 1,
  }));

  const alignments: AlignmentRecord[] = construct.alignments.map((a) => ({
    ...a,
    refStart: len - a.refEnd,
    refEnd: len - a.refStart,
    strand: a.strand === 1 ? -1 : 1,
    variants: a.variants.map((v) => ({
      ...v,
      refPos: len - v.refEnd,
      refEnd: len - v.refPos,
      refBase: v.refBase ? reverseComplement(v.refBase, isRna) : v.refBase,
      readBase: v.readBase ? reverseComplement(v.readBase, isRna) : v.readBase,
    })),
  }));

  const crisprGuides: CrisprGuide[] | undefined = construct.crisprGuides?.map((g) => ({
    ...g,
    start: len - g.end,
    end: len - g.start,
    strand: g.strand === 1 ? -1 : 1,
    cutPosition:
      construct.topology === "circular" && len > 0
        ? mod(len - g.cutPosition, len)
        : Math.max(0, Math.min(len, len - g.cutPosition)),
    ...(g.baseEditingHits
      ? {
          baseEditingHits: g.baseEditingHits.map((hit) => ({
            ...hit,
            constructPosition:
              len > 0 ? Math.max(0, Math.min(len - 1, len - 1 - hit.constructPosition)) : 0,
          })),
        }
      : {}),
  }));

  const historyNode: CloningHistoryNode = {
    id: `hist-rc-${Date.now()}-${construct.history.length + 1}`,
    timestamp,
    operation: "edit",
    summary: `Reverse-complemented ${construct.topology} construct (${len.toLocaleString()} bp, 5'↔3' flip)`,
    parentIds:
      construct.history.length > 0
        ? [construct.history[construct.history.length - 1].id]
        : [construct.id],
    parentNames: [construct.name],
    parameters: {
      action: "reverse_complement",
      topology: construct.topology,
      lengthBp: len,
    },
  };

  return {
    ...construct,
    sequence: newSeq,
    features,
    primers,
    alignments,
    crisprGuides,
    history: [...construct.history, historyNode],
    metadata: {
      ...construct.metadata,
      updatedAt: timestamp,
    },
  };
}

export type MotifSearchMode = "iupac" | "regex" | "protein";

export interface MotifSearchOptions {
  /** Search mode: "iupac" (default), "regex", or "protein" (6-frame translation search). */
  mode?: MotifSearchMode;
  /** Strand to search: "both" (default), 1, or -1. */
  strand?: "both" | 1 | -1;
  /** Sequence topology (defaults to construct.topology if Construct passed, else "linear"). */
  topology?: Topology;
  /** Allow overlapping matches (default: true). */
  allowOverlaps?: boolean;
  /** Maximum allowed mismatches (only used in "iupac" mode; default: 0). */
  maxMismatches?: number;
  /** Genetic code table ID for "protein" mode (default: 1). */
  translationTable?: number;
  /** Include reverse-strand duplicate hits for palindromic IUPAC motifs (default: false). */
  includePalindromicReverse?: boolean;
}

export interface MotifMatch {
  /** 0-indexed start on the forward strand. */
  start: number;
  /** 0-indexed exclusive end on the forward strand (for circular wrap-around, end <= start). */
  end: number;
  /** Length of the matched DNA region in bp. */
  length: number;
  strand: 1 | -1;
  /** Matched DNA sequence oriented 5'->3' on the matching strand. */
  matchedSequence: string;
  wrapsOrigin: boolean;
  mismatches?: number;
  /** Reading frame for protein searches (1, 2, 3, -1, -2, -3). */
  frame?: 1 | 2 | 3 | -1 | -2 | -3;
  /** Matched amino acid sequence for protein searches. */
  matchedProtein?: string;
}

/**
 * Search a sequence or Construct for an IUPAC DNA motif, JavaScript regex, or
 * amino acid sequence (across all 6 reading frames), with full circular wrap-around support.
 */
export function searchMotif(
  target: string | Pick<Construct, "sequence" | "topology">,
  query: string,
  options: MotifSearchOptions = {},
): MotifMatch[] {
  const seq = (typeof target === "string" ? target : target.sequence).toUpperCase();
  const topology: Topology =
    options.topology ?? (typeof target === "string" ? "linear" : target.topology);
  const {
    mode = "iupac",
    strand = "both",
    allowOverlaps = true,
    maxMismatches = 0,
    translationTable = 1,
    includePalindromicReverse = false,
  } = options;

  const cleanQuery = query.trim();
  const len = seq.length;
  if (len === 0 || cleanQuery.length === 0) return [];

  if (mode === "protein") {
    return searchProteinSixFrames(seq, cleanQuery.toUpperCase(), {
      topology,
      strand,
      allowOverlaps,
      translationTable,
    });
  }

  if (mode === "iupac" && maxMismatches > 0) {
    return searchIupacWithMismatches(seq, cleanQuery.toUpperCase(), {
      topology,
      strand,
      allowOverlaps,
      maxMismatches,
      includePalindromicReverse,
    });
  }

  const results: MotifMatch[] = [];
  const queryUpper = cleanQuery.toUpperCase();
  const isPalindromic = mode === "iupac" && isPalindromicIupac(queryUpper);
  const seqUsesU = seq.includes("U") && !seq.includes("T");

  const searchForward = strand === "both" || strand === 1;
  const searchReverse =
    (strand === "both" || strand === -1) && !(strand === "both" && isPalindromic && !includePalindromicReverse);

  if (mode === "iupac") {
    const qLen = queryUpper.length;
    if (qLen > len) return [];
    const searchStr = topology === "circular" ? seq + seq.slice(0, qLen - 1) : seq;

    if (searchForward) {
      const regex = iupacToRegex(queryUpper, { flags: "gi", matchAmbiguousTargets: true });
      scanRegexOnStrand(searchStr, len, regex, 1, allowOverlaps, results);
    }
    if (searchReverse) {
      const rcQuery = reverseComplement(queryUpper, false);
      const regex = iupacToRegex(rcQuery, { flags: "gi", matchAmbiguousTargets: true });
      const revHits: MotifMatch[] = [];
      scanRegexOnStrand(searchStr, len, regex, -1, allowOverlaps, revHits);
      for (const hit of revHits) {
        hit.matchedSequence = reverseComplement(hit.matchedSequence, seqUsesU);
        results.push(hit);
      }
    }
  } else {
    // mode === "regex"
    assertSafeRegexPattern(cleanQuery);
    let regex: RegExp;
    try {
      regex = new RegExp(cleanQuery, "gi");
    } catch {
      return [];
    }
    const searchStr = topology === "circular" ? seq + seq.slice(0, len - 1) : seq;

    if (searchForward) {
      scanRegexOnStrand(searchStr, len, regex, 1, allowOverlaps, results);
    }
    if (searchReverse) {
      const rcSeq = reverseComplement(seq, seqUsesU);
      const rcSearchStr = topology === "circular" ? rcSeq + rcSeq.slice(0, len - 1) : rcSeq;
      const rcRegex = new RegExp(cleanQuery, "gi");
      const rawRcHits: MotifMatch[] = [];
      scanRegexOnStrand(rcSearchStr, len, rcRegex, 1, allowOverlaps, rawRcHits);
      for (const hit of rawRcHits) {
        const matchLen = hit.length;
        const rcEnd = hit.start + matchLen;
        const fwdStart = mod(len - rcEnd, len);
        const fwdEndRaw = len - hit.start;
        const wrapsOrigin = fwdStart + matchLen > len;
        const rawEnd = wrapsOrigin ? mod(fwdStart + matchLen, len) : fwdEndRaw;
        const fwdEnd =
          wrapsOrigin && rawEnd === fwdStart && matchLen === len ? fwdStart + len : rawEnd;
        results.push({
          start: fwdStart,
          end: fwdEnd,
          length: matchLen,
          strand: -1,
          matchedSequence: hit.matchedSequence,
          wrapsOrigin,
        });
      }
    }
  }

  results.sort((a, b) => a.start - b.start || b.strand - a.strand);
  return results;
}

/**
 * Guard against catastrophic backtracking (ReDoS) in user-supplied regex patterns.
 * Rejects excessively long patterns, nested quantifiers such as `(A+)+`,
 * quantified alternations such as `(A|AA)+`, and quantified backreferences.
 */
function assertSafeRegexPattern(pattern: string): void {
  if (pattern.length > 256) {
    throw new Error(`Unsafe regex pattern: length (${pattern.length}) exceeds 256-character safety limit.`);
  }
  const groupStack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  let totalQuantifiers = 0;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      const next = pattern[i + 1];
      if (!inCharClass && next && next >= "1" && next <= "9") {
        // Backreference: reject if inside a group that could be quantified or immediately quantified
        const after = pattern[i + 2];
        if (after === "+" || after === "*" || after === "{") {
          throw new Error("Unsafe regex pattern: quantified backreference may cause catastrophic backtracking.");
        }
        for (const g of groupStack) g.hasQuantifier = true;
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      continue;
    }
    if (ch === "|") {
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasAlternation = true;
      }
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      const next = pattern[i + 1];
      const isQuantified =
        next === "+" ||
        next === "*" ||
        (next === "{" && /^\{(\d+,|\d+,\d+)\}/.test(pattern.slice(i + 1)));
      if (closed && isQuantified) {
        if (closed.hasQuantifier || closed.hasAlternation) {
          throw new Error(
            "Unsafe regex pattern: nested quantifier or quantified alternation may cause catastrophic backtracking (ReDoS).",
          );
        }
        // Propagate quantifier to enclosing parent group
        for (const g of groupStack) g.hasQuantifier = true;
      } else if (closed && closed.hasQuantifier) {
        for (const g of groupStack) g.hasQuantifier = true;
      }
      continue;
    }
    if (ch === "+" || ch === "*" || (ch === "{" && /^\{\d+(,\d*)?\}/.test(pattern.slice(i)))) {
      totalQuantifiers++;
      if (totalQuantifiers > 16) {
        throw new Error("Unsafe regex pattern: too many quantifiers (max 16).");
      }
      for (const g of groupStack) g.hasQuantifier = true;
    }
  }
}

function scanRegexOnStrand(
  searchStr: string,
  originalLen: number,
  regex: RegExp,
  strand: 1 | -1,
  allowOverlaps: boolean,
  out: MotifMatch[],
): void {
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(searchStr)) !== null) {
    const start = match.index;
    const matchedStr = match[0];
    if (matchedStr.length === 0) {
      regex.lastIndex = start + 1;
      continue;
    }
    if (start >= originalLen) break;
    if (matchedStr.length <= originalLen) {
      const wrapsOrigin = start + matchedStr.length > originalLen;
      const rawEnd = wrapsOrigin
        ? mod(start + matchedStr.length, originalLen)
        : start + matchedStr.length;
      const end =
        wrapsOrigin && rawEnd === start && matchedStr.length === originalLen
          ? start + originalLen
          : rawEnd;
      out.push({
        start,
        end,
        length: matchedStr.length,
        strand,
        matchedSequence: matchedStr,
        wrapsOrigin,
      });
    }
    regex.lastIndex = allowOverlaps ? start + 1 : start + matchedStr.length;
  }
}

function searchIupacWithMismatches(
  seq: string,
  pattern: string,
  opts: {
    topology: Topology;
    strand: "both" | 1 | -1;
    allowOverlaps: boolean;
    maxMismatches: number;
    includePalindromicReverse: boolean;
  },
): MotifMatch[] {
  const len = seq.length;
  const pLen = pattern.length;
  if (pLen > len) return [];

  const seqUsesU = seq.includes("U") && !seq.includes("T");
  const searchStr = opts.topology === "circular" ? seq + seq.slice(0, pLen - 1) : seq;
  const maxStart = opts.topology === "circular" ? len : len - pLen + 1;
  const isPal = isPalindromicIupac(pattern);
  const rcPattern = reverseComplement(pattern, false);
  const results: MotifMatch[] = [];

  const scan = (pat: string, strandVal: 1 | -1) => {
    for (let i = 0; i < maxStart; i++) {
      let mm = 0;
      for (let j = 0; j < pLen; j++) {
        if (!iupacMatchesBase(pat[j], searchStr[i + j])) {
          mm++;
          if (mm > opts.maxMismatches) break;
        }
      }
      if (mm <= opts.maxMismatches) {
        const wrapsOrigin = i + pLen > len;
        const rawEnd = wrapsOrigin ? mod(i + pLen, len) : i + pLen;
        const end = wrapsOrigin && rawEnd === i && pLen === len ? i + len : rawEnd;
        const rawSlice = searchStr.slice(i, i + pLen);
        results.push({
          start: i,
          end,
          length: pLen,
          strand: strandVal,
          matchedSequence: strandVal === 1 ? rawSlice : reverseComplement(rawSlice, seqUsesU),
          wrapsOrigin,
          mismatches: mm,
        });
        if (!opts.allowOverlaps) {
          i += pLen - 1;
        }
      }
    }
  };

  if (opts.strand === "both" || opts.strand === 1) scan(pattern, 1);
  if (
    (opts.strand === "both" || opts.strand === -1) &&
    !(opts.strand === "both" && isPal && !opts.includePalindromicReverse)
  ) {
    scan(rcPattern, -1);
  }

  results.sort((a, b) => a.start - b.start || b.strand - a.strand);
  return results;
}

function proteinMatches(queryAa: string, candidateAa: string): boolean {
  if (queryAa.length !== candidateAa.length) return false;
  for (let i = 0; i < queryAa.length; i++) {
    if (queryAa[i] !== "X" && queryAa[i] !== candidateAa[i]) return false;
  }
  return true;
}

function searchProteinSixFrames(
  seq: string,
  aaQuery: string,
  opts: {
    topology: Topology;
    strand: "both" | 1 | -1;
    allowOverlaps: boolean;
    translationTable: number;
  },
): MotifMatch[] {
  const len = seq.length;
  const dnaLen = aaQuery.length * 3;
  if (dnaLen === 0 || dnaLen > len) return [];

  const results: MotifMatch[] = [];
  const seen = new Set<string>();

  const scanStrand = (strandSeq: string, strandVal: 1 | -1) => {
    const ext = opts.topology === "circular" ? strandSeq + strandSeq.slice(0, dnaLen - 1) : strandSeq;
    for (const offset of [0, 1, 2] as const) {
      const protein = translateDna(ext, {
        table: opts.translationTable,
        frame: offset,
        includeStopSymbol: true,
      });
      const frame = (strandVal === 1 ? offset + 1 : -(offset + 1)) as 1 | 2 | 3 | -1 | -2 | -3;

      for (let aaIdx = 0; aaIdx + aaQuery.length <= protein.length; aaIdx++) {
        const sub = protein.slice(aaIdx, aaIdx + aaQuery.length);
        if (!proteinMatches(aaQuery, sub)) continue;

        const dnaStart = offset + aaIdx * 3;
        if (dnaStart >= len) break;

        let fwdStart: number;
        let fwdEnd: number;
        let wrapsOrigin: boolean;

        if (strandVal === 1) {
          fwdStart = dnaStart;
          wrapsOrigin = dnaStart + dnaLen > len;
          const rawEnd = wrapsOrigin ? mod(dnaStart + dnaLen, len) : dnaStart + dnaLen;
          fwdEnd = wrapsOrigin && rawEnd === fwdStart && dnaLen === len ? fwdStart + len : rawEnd;
        } else {
          const rcEnd = dnaStart + dnaLen;
          fwdStart = mod(len - rcEnd, len);
          wrapsOrigin = fwdStart + dnaLen > len;
          const rawEnd = wrapsOrigin ? mod(fwdStart + dnaLen, len) : len - dnaStart;
          fwdEnd = wrapsOrigin && rawEnd === fwdStart && dnaLen === len ? fwdStart + len : rawEnd;
        }

        const key = `${strandVal}:${fwdStart}:${fwdEnd}`;
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            start: fwdStart,
            end: fwdEnd,
            length: dnaLen,
            strand: strandVal,
            matchedSequence: ext.slice(dnaStart, dnaStart + dnaLen),
            wrapsOrigin,
            frame,
            matchedProtein: sub,
          });
        }

        if (!opts.allowOverlaps) {
          aaIdx += aaQuery.length - 1;
        }
      }
    }
  };

  if (opts.strand === "both" || opts.strand === 1) {
    scanStrand(seq, 1);
  }
  if (opts.strand === "both" || opts.strand === -1) {
    scanStrand(reverseComplement(seq, false), -1);
  }

  results.sort((a, b) => a.start - b.start || b.strand - a.strand);
  return results;
}
