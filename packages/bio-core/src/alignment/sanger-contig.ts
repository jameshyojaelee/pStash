/**
 * Sanger `.ab1` Contig Assembly Engine (Reference-Guided & De Novo OLC).
 *
 * Designed specifically to handle both standard plasmids and small/circular plasmid edge cases:
 * - Quality-less AB1 traces (all-zero PCON / empty qualities) via nominal voting weight
 * - Small circular plasmids (`300-900 bp`) where a single Sanger read wraps >1x around the plasmid
 * - Reference-guided >1x read wrap deduplication (keeping highest-Phred call per trace per position)
 * - De novo strand-aware (+1 / -1) k-mer seeded OLC unitig layout + circular head-to-tail closure
 * - Phred-weighted consensus voting, IUPAC mixed-peak calling, high-Q vs low-Q conflict detection
 * - Construct export (`contigToConstruct`) with circular-rotation-aware feature transfer
 */

import type {
  AlignmentRecord,
  AlignmentVariant,
  Construct,
  Feature,
  FeatureSegment,
  Strand,
} from "../types/construct";
import type {
  Ab1TraceData,
  AlignmentResult,
  AssembledContig,
  ContigAssemblyMode,
  ContigConflict,
  ContigReadPlacement,
  MixedPeakCall,
  SangerContigReport,
  VariantCall,
  VerificationReport,
} from "../types/alignment";
import { complement, reverseComplement } from "../sequence/iupac";
import { sliceCircular } from "../sequence/operations";
import { alignPairwise, createReferenceKmerIndex } from "./pairwise";
import { detectMixedPeaks, trimByMottQuality } from "./sanger-verify";
import {
  buildCoverageIntervals,
  classifyVariants,
  indexCodingFeatures,
  summarizeVariantImpacts,
} from "./variant-classifier";
import { verifyWholePlasmid } from "./nanopore-verify";

export interface SangerContigOptions {
  /** Assembly mode: `"auto"` chooses `"reference_guided"` when `reference` is given, else `"de_novo"`. */
  mode?: ContigAssemblyMode;
  /** Optional reference Construct (required for `"reference_guided"`, optional comparison target in `"de_novo"`). */
  reference?: Construct;
  /** Mott trimming maximum tolerated base error probability (default: 0.05). */
  errorProbCutoff?: number;
  /** Re-run Mott quality trimming on trace qualities (default: true). */
  retrimWithMott?: boolean;
  /** Minimum trimmed read length required to keep a trace (default: 15). */
  minTrimmedLength?: number;
  /** Minimum dovetail/containment overlap length in bp for de novo OLC (default: 20). */
  minOverlap?: number;
  /** Minimum percent identity for de novo read overlaps (default: 85). */
  minOverlapIdentity?: number;
  /** Minimum head-to-tail overlap in bp to close a circular contig in de novo mode (default: 25). */
  minCircularOverlap?: number;
  /** Minimum percent identity for circular head-to-tail closure (default: 90). */
  minCircularIdentity?: number;
  /** Minimum percent identity to reference in reference-guided mode (default: 70). */
  minIdentityToRef?: number;
  /** Minimum Phred quality score to count a base as high-confidence in conflicts (default: 20). */
  conflictMinQuality?: number;
  /** Minimum quality-weight share (0..1) of minor allele/mixed peak to flag a conflict (default: 0.3). */
  conflictMinMinorFraction?: number;
  /** Topology hint: auto-inferred via circular closure in de novo; respects `reference.topology` in reference-guided. */
  circular?: boolean;
  /** Optional name for the primary assembled contig. */
  contigName?: string;
}

export interface ContigToConstructOptions {
  id?: string;
  name?: string;
  description?: string;
  /** Reference Construct from which non-disrupted features are transferred onto the assembled contig. */
  transferFeaturesFrom?: Construct;
  /** Minimum percent identity for transferring a reference feature (default: 90). */
  minFeatureIdentity?: number;
  /** Minimum fraction of feature bases intact on contig (default: 0.9). */
  minFeatureCoverage?: number;
  /** Optional reference Construct to evaluate read alignment variants against. */
  reference?: Construct;
  /** Optional ISO timestamp override. */
  createdAt?: string;
}

interface NormalizedOptions {
  mode: "reference_guided" | "de_novo";
  reference?: Construct;
  errorProbCutoff: number;
  retrimWithMott: boolean;
  minTrimmedLength: number;
  minOverlap: number;
  minOverlapIdentity: number;
  minCircularOverlap: number;
  minCircularIdentity: number;
  minIdentityToRef: number;
  conflictMinQuality: number;
  conflictMinMinorFraction: number;
  circular?: boolean;
  contigName?: string;
}

interface PreprocessedTrace {
  traceIndex: number;
  trace: Ab1TraceData;
  readName: string;
  fileName: string;
  trimStart: number;
  trimEnd: number;
  trimmedLength: number;
  meanQuality: number;
  trimmedSeq: string;
  trimmedQuals: number[];
  isQualityLess: boolean;
  mixedPeaksByRawPos: Map<number, MixedPeakCall>;
}

interface UnplacedTraceEntry {
  traceIndex: number;
  readName: string;
  fileName: string;
  reason: string;
}

interface ReadBaseObservation {
  traceIndex: number;
  readName: string;
  strand: 1 | -1;
  base: string; // oriented base in contig orientation, or "-" for deletion
  quality: number; // actual raw Phred (0 if quality-less)
  weight: number; // Phred voting weight (nominal 15 when quality-less)
  isQualityLess: boolean;
  rawReadPos: number; // 0-indexed in trace.sequence, or -1 for deletion
  mixedPeakIupac?: string; // oriented IUPAC code if fluorescence/basecall mixed peak
  mixedPrimaryBase?: string;
  mixedSecondaryBase?: string;
  mixedSecondaryRatio?: number;
  hasFluorescenceMixedPeak?: boolean;
}

interface ReadInsertionItem {
  traceIndex: number;
  readName: string;
  strand: 1 | -1;
  bases: Array<{
    base: string;
    quality: number;
    weight: number;
    isQualityLess: boolean;
    rawReadPos: number;
    mixedPeakIupac?: string;
    mixedPrimaryBase?: string;
    mixedSecondaryBase?: string;
    mixedSecondaryRatio?: number;
    hasFluorescenceMixedPeak?: boolean;
  }>;
  seq: string;
  meanQuality: number;
  weight: number;
  isQualityLess: boolean;
}

interface ProjectedRead {
  prep: PreprocessedTrace;
  aln: AlignmentResult;
  strand: 1 | -1;
  callsByRefPos: Map<number, ReadBaseObservation>;
  insertionsByRefPos: Map<number, ReadInsertionItem>;
}

interface ContigBuildResult {
  contig: AssembledContig;
  emittedRefPositions: number[];
  refDeletedMask: Uint8Array;
  refToContigPos: Int32Array;
}

const BASES = ["A", "C", "G", "T"] as const;
const MIXED_IUPAC_BASES: Readonly<Record<string, [string, string]>> = {
  M: ["A", "C"],
  R: ["A", "G"],
  W: ["A", "T"],
  S: ["C", "G"],
  Y: ["C", "T"],
  K: ["G", "T"],
};
const BASES_MASK_TO_IUPAC: readonly string[] = [
  "N", // 0
  "A", // 1
  "C", // 2
  "M", // 3: AC
  "G", // 4
  "R", // 5: AG
  "S", // 6: CG
  "V", // 7: ACG
  "T", // 8
  "W", // 9: AT
  "Y", // 10: CT
  "H", // 11: ACT
  "K", // 12: GT
  "D", // 13: AGT
  "B", // 14: CGT
  "N", // 15: ACGT
];

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function normalizeDna(seq: string): string {
  return seq.toUpperCase().replace(/U/g, "T").replace(/\s+/g, "");
}

function baseBit(ch: string): number {
  switch (ch) {
    case "A":
      return 1;
    case "C":
      return 2;
    case "G":
      return 4;
    case "T":
      return 8;
    default:
      return 0;
  }
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function computeFlankQuality(
  trimmedQuals: readonly number[],
  trimmedSeqLen: number,
  qPos: number,
  strand: 1 | -1,
  isQualityLess: boolean,
): { quality: number; weight: number } {
  if (isQualityLess || trimmedQuals.length === 0 || trimmedSeqLen === 0) {
    return { quality: 0, weight: 15 };
  }
  const leftIdx = strand === 1 ? qPos - 1 : trimmedSeqLen - qPos;
  const rightIdx = strand === 1 ? qPos : trimmedSeqLen - 1 - qPos;
  let sum = 0;
  let cnt = 0;
  if (leftIdx >= 0 && leftIdx < trimmedQuals.length) {
    sum += trimmedQuals[leftIdx];
    cnt++;
  }
  if (rightIdx >= 0 && rightIdx < trimmedQuals.length) {
    sum += trimmedQuals[rightIdx];
    cnt++;
  }
  const quality = cnt > 0 ? Math.round(sum / cnt) : 0;
  return { quality, weight: Math.max(1, quality) };
}

function resolveTraceTrimLocal(
  trace: Ab1TraceData,
  errorProbCutoff: number,
  retrimWithMott: boolean,
): { trimStart: number; trimEnd: number; trimmedLength: number; meanQuality: number; isQualityLess: boolean } {
  const seqLen = trace.sequence.length;
  if (seqLen === 0) {
    return { trimStart: 0, trimEnd: 0, trimmedLength: 0, meanQuality: 0, isQualityLess: true };
  }

  const hasQuals = trace.qualities.length > 0;
  const allZeroQuals = !hasQuals || trace.qualities.every((q) => q === 0);

  if (retrimWithMott) {
    if (allZeroQuals) {
      return {
        trimStart: 0,
        trimEnd: seqLen,
        trimmedLength: seqLen,
        meanQuality: 0,
        isQualityLess: true,
      };
    }
    const res = trimByMottQuality(trace.qualities, errorProbCutoff);
    const trimStart = Math.min(res.trimStart, seqLen);
    const trimEnd = Math.min(res.trimEnd, seqLen);
    const trimmedLength = Math.max(0, trimEnd - trimStart);
    return {
      trimStart,
      trimEnd,
      trimmedLength,
      meanQuality: trimmedLength > 0 ? res.meanQuality : 0,
      isQualityLess: false,
    };
  }

  if (
    trace.trimStart !== undefined &&
    trace.trimEnd !== undefined &&
    trace.trimEnd <= trace.trimStart
  ) {
    return { trimStart: 0, trimEnd: 0, trimmedLength: 0, meanQuality: 0, isQualityLess: allZeroQuals };
  }

  const start = Math.max(0, Math.min(seqLen, trace.trimStart ?? 0));
  const end =
    trace.trimEnd !== undefined
      ? Math.max(start, Math.min(seqLen, trace.trimEnd))
      : seqLen;
  const trimmedLength = end - start;
  let qSum = 0;
  let qCount = 0;
  let nonZeroInWindow = false;
  for (let i = start; i < end && i < trace.qualities.length; i++) {
    const q = trace.qualities[i];
    if (q > 0) nonZeroInWindow = true;
    qSum += q;
    qCount++;
  }
  const meanQuality =
    qCount > 0 ? round2(qSum / qCount) : allZeroQuals ? 0 : trace.meanQuality;
  return {
    trimStart: start,
    trimEnd: end,
    trimmedLength,
    meanQuality,
    isQualityLess: !nonZeroInWindow && allZeroQuals,
  };
}

function preprocessTraces(
  traces: Ab1TraceData[],
  opts: NormalizedOptions,
): { valid: PreprocessedTrace[]; unplaced: UnplacedTraceEntry[] } {
  const valid: PreprocessedTrace[] = [];
  const unplaced: UnplacedTraceEntry[] = [];

  for (let i = 0; i < traces.length; i++) {
    const trace = traces[i];
    const readName = trace.sampleName || trace.fileName || `sanger-${i + 1}`;
    const fileName = trace.fileName || `${readName}.ab1`;

    if (!trace.sequence || trace.sequence.length === 0) {
      unplaced.push({
        traceIndex: i,
        readName,
        fileName,
        reason: "Empty trace sequence",
      });
      continue;
    }

    const trim = resolveTraceTrimLocal(trace, opts.errorProbCutoff, opts.retrimWithMott);
    if (trim.trimmedLength < opts.minTrimmedLength) {
      unplaced.push({
        traceIndex: i,
        readName,
        fileName,
        reason: `Trimmed length (${trim.trimmedLength} bp) is below minimum (${opts.minTrimmedLength} bp)`,
      });
      continue;
    }

    const rawSlice = trace.sequence.slice(trim.trimStart, trim.trimEnd).toUpperCase().replace(/U/g, "T");
    const trimmedQuals = trace.qualities.slice(trim.trimStart, trim.trimEnd);

    const mixedSummary = detectMixedPeaks(trace, {
      trimStart: trim.trimStart,
      trimEnd: trim.trimEnd,
      minPhred: 0,
    });
    const mixedPeaksByRawPos = new Map<number, MixedPeakCall>();
    for (const peak of mixedSummary.peaks) {
      mixedPeaksByRawPos.set(peak.readPos, peak);
    }

    valid.push({
      traceIndex: i,
      trace,
      readName,
      fileName,
      trimStart: trim.trimStart,
      trimEnd: trim.trimEnd,
      trimmedLength: trim.trimmedLength,
      meanQuality: trim.meanQuality,
      trimmedSeq: rawSlice,
      trimmedQuals,
      isQualityLess: trim.isQualityLess,
      mixedPeaksByRawPos,
    });
  }

  return { valid, unplaced };
}

function makeBaseObservation(
  prep: PreprocessedTrace,
  strand: 1 | -1,
  orientedBase: string,
  qPos: number,
): ReadBaseObservation {
  const rawReadPos =
    strand === 1 ? prep.trimStart + qPos : prep.trimEnd - 1 - qPos;
  const rawQual =
    rawReadPos >= 0 && rawReadPos < prep.trace.qualities.length
      ? prep.trace.qualities[rawReadPos]
      : 0;
  const quality = prep.isQualityLess ? 0 : rawQual;
  const weight = prep.isQualityLess ? 15 : Math.max(1, quality);

  const mp = prep.mixedPeaksByRawPos.get(rawReadPos);
  let mixedPeakIupac: string | undefined;
  let mixedPrimaryBase: string | undefined;
  let mixedSecondaryBase: string | undefined;
  let mixedSecondaryRatio: number | undefined;
  let hasFluorescenceMixedPeak = false;

  if (mp) {
    mixedPeakIupac = strand === 1 ? mp.iupacCode : complement(mp.iupacCode, false);
    mixedPrimaryBase = strand === 1 ? mp.primaryBase : complement(mp.primaryBase, false);
    mixedSecondaryBase = strand === 1 ? mp.secondaryBase : complement(mp.secondaryBase, false);
    mixedSecondaryRatio = mp.secondaryRatio;
    hasFluorescenceMixedPeak = true;
  } else if (orientedBase in MIXED_IUPAC_BASES) {
    const [b1, b2] = MIXED_IUPAC_BASES[orientedBase];
    mixedPeakIupac = orientedBase;
    mixedPrimaryBase = b1;
    mixedSecondaryBase = b2;
    mixedSecondaryRatio = 0.5;
  }

  return {
    traceIndex: prep.traceIndex,
    readName: prep.readName,
    strand,
    base: orientedBase,
    quality,
    weight,
    isQualityLess: prep.isQualityLess,
    rawReadPos,
    ...(mixedPeakIupac ? { mixedPeakIupac, mixedPrimaryBase, mixedSecondaryBase, mixedSecondaryRatio } : {}),
    hasFluorescenceMixedPeak,
  };
}

/**
 * Project a pairwise AlignmentResult onto backbone positions `0..backboneLen-1`,
 * keeping the highest-Phred call per trace per position (avoiding >1x wrap inflation).
 */
function projectAlignmentOntoBackbone(
  prep: PreprocessedTrace,
  aln: AlignmentResult,
  backboneLen: number,
  circular: boolean,
): ProjectedRead {
  const callsByRefPos = new Map<number, ReadBaseObservation>();
  const insertionsByRefPos = new Map<number, ReadInsertionItem>();

  const aRef = aln.alignedRef;
  const aRead = aln.alignedRead;
  const aLen = aRef.length;
  let rPos = aln.refStart;
  let qPos = aln.readStart;
  let k = 0;

  while (k < aLen) {
    const rCh = aRef[k];
    const qCh = aRead[k];

    if (rCh === "-") {
      const insBases: ReadInsertionItem["bases"] = [];
      let insSeq = "";
      let qSum = 0;
      let wSum = 0;
      while (k < aLen && aRef[k] === "-") {
        const ch = aRead[k];
        const obs = makeBaseObservation(prep, aln.strand, ch, qPos);
        insBases.push({
          base: obs.base,
          quality: obs.quality,
          weight: obs.weight,
          isQualityLess: obs.isQualityLess,
          rawReadPos: obs.rawReadPos,
          ...(obs.mixedPeakIupac
            ? {
                mixedPeakIupac: obs.mixedPeakIupac,
                mixedPrimaryBase: obs.mixedPrimaryBase,
                mixedSecondaryBase: obs.mixedSecondaryBase,
                mixedSecondaryRatio: obs.mixedSecondaryRatio,
              }
            : {}),
          hasFluorescenceMixedPeak: obs.hasFluorescenceMixedPeak,
        });
        insSeq += ch;
        qSum += obs.quality;
        wSum += obs.weight;
        qPos++;
        k++;
      }

      const normPos = circular && backboneLen > 0 ? mod(rPos, backboneLen) : rPos;
      if (insBases.length > 0 && normPos >= 0 && (circular ? normPos < backboneLen : normPos <= backboneLen)) {
        const meanQ = prep.isQualityLess ? 0 : Math.round(qSum / insBases.length);
        const meanW = wSum / insBases.length;
        const existing = insertionsByRefPos.get(normPos);
        if (!existing || meanW > existing.weight) {
          insertionsByRefPos.set(normPos, {
            traceIndex: prep.traceIndex,
            readName: prep.readName,
            strand: aln.strand,
            bases: insBases,
            seq: insSeq,
            meanQuality: meanQ,
            weight: meanW,
            isQualityLess: prep.isQualityLess,
          });
        }
      }
    } else if (qCh === "-") {
      while (k < aLen && aRead[k] === "-") {
        const normPos = circular && backboneLen > 0 ? mod(rPos, backboneLen) : rPos;
        if (normPos >= 0 && normPos < backboneLen) {
          const fq = computeFlankQuality(
            prep.trimmedQuals,
            prep.trimmedLength,
            qPos,
            aln.strand,
            prep.isQualityLess,
          );
          const delObs: ReadBaseObservation = {
            traceIndex: prep.traceIndex,
            readName: prep.readName,
            strand: aln.strand,
            base: "-",
            quality: fq.quality,
            weight: fq.weight,
            isQualityLess: prep.isQualityLess,
            rawReadPos: -1,
          };
          const existing = callsByRefPos.get(normPos);
          if (!existing || delObs.weight > existing.weight) {
            callsByRefPos.set(normPos, delObs);
          }
        }
        rPos++;
        k++;
      }
    } else {
      const normPos = circular && backboneLen > 0 ? mod(rPos, backboneLen) : rPos;
      if (normPos >= 0 && normPos < backboneLen) {
        const obs = makeBaseObservation(prep, aln.strand, qCh, qPos);
        const existing = callsByRefPos.get(normPos);
        if (!existing || obs.weight > existing.weight) {
          callsByRefPos.set(normPos, obs);
        }
      }
      rPos++;
      qPos++;
      k++;
    }
  }

  return {
    prep,
    aln,
    strand: aln.strand,
    callsByRefPos,
    insertionsByRefPos,
  };
}

interface ResolvedColumnResult {
  consensusBase: string;
  consensusQuality: number;
  conflict?: Omit<ContigConflict, "id" | "contigPos" | "refPos">;
}

function toConflictObservations(
  allObs: readonly ReadBaseObservation[],
): ContigConflict["observations"] {
  return allObs.map((o) => ({
    traceIndex: o.traceIndex,
    readName: o.readName,
    strand: o.strand,
    base: o.base,
    quality: o.quality,
    rawReadPos: o.rawReadPos,
    ...(o.mixedPeakIupac ? { mixedPeakIupac: o.mixedPeakIupac } : {}),
  }));
}

function buildInsertionConflictObservations(
  insItems: ReadonlyArray<{ rIdx: number; item: ReadInsertionItem }>,
  noInsObs: readonly ReadBaseObservation[],
): ContigConflict["observations"] {
  return [
    ...insItems.map((e) => ({
      traceIndex: e.item.traceIndex,
      readName: e.item.readName,
      strand: e.item.strand,
      base: e.item.seq,
      quality: e.item.meanQuality,
      rawReadPos: e.item.bases[0]?.rawReadPos ?? -1,
    })),
    ...noInsObs.map((o) => ({
      traceIndex: o.traceIndex,
      readName: o.readName,
      strand: o.strand,
      base: "-",
      quality: o.quality,
      rawReadPos: o.rawReadPos,
    })),
  ];
}

function resolveBaseColumn(
  allObs: ReadBaseObservation[],
  opts: NormalizedOptions,
): ResolvedColumnResult {
  const baseObs = allObs.filter((o) => o.base !== "-");
  const delObs = allObs.filter((o) => o.base === "-");

  const baseWeight = baseObs.reduce((s, o) => s + o.weight, 0);
  const delWeight = delObs.reduce((s, o) => s + o.weight, 0);
  const totalWeight = baseWeight + delWeight;

  // Check if any high-Q deletion disagrees with kept base column
  let maxDelQual = 0;
  for (const d of delObs) {
    if (d.quality > maxDelQual) maxDelQual = d.quality;
  }
  const hasIndelConflict =
    delObs.length > 0 &&
    totalWeight > 0 &&
    maxDelQual >= opts.conflictMinQuality &&
    delWeight / totalWeight >= opts.conflictMinMinorFraction;

  // Base allele voting
  const alleleWeights: Record<(typeof BASES)[number], number> = { A: 0, C: 0, G: 0, T: 0 };
  const alleleMaxQual: Record<(typeof BASES)[number], number> = { A: 0, C: 0, G: 0, T: 0 };
  const highQAlleleWeights: Record<(typeof BASES)[number], number> = { A: 0, C: 0, G: 0, T: 0 };
  let mixedObsWeight = 0;
  const activeMixedObs: ReadBaseObservation[] = [];

  let allQualityLess = true;
  let maxObsQuality = 0;

  for (const o of baseObs) {
    if (!o.isQualityLess) allQualityLess = false;
    if (o.quality > maxObsQuality) maxObsQuality = o.quality;

    const isMixedActive =
      o.mixedPeakIupac !== undefined &&
      (o.isQualityLess ||
        o.quality >= opts.conflictMinQuality ||
        (Boolean(o.hasFluorescenceMixedPeak) && baseObs.length === 1 && o.quality >= 10));

    if (isMixedActive && o.mixedPrimaryBase && o.mixedSecondaryBase) {
      const r = o.mixedSecondaryRatio ?? 0.5;
      const pW = o.weight / (1 + r);
      const sW = (o.weight * r) / (1 + r);
      // Weight mixed-peak evidence by actual secondary-peak weight (not 100% of o.weight)
      // so a single-strand dye shoulder cannot overwhelm a clean high-Q opposite strand.
      mixedObsWeight += sW;
      activeMixedObs.push(o);
      if (o.mixedPrimaryBase in alleleWeights) {
        const pb = o.mixedPrimaryBase as (typeof BASES)[number];
        alleleWeights[pb] += pW;
        if (o.quality > alleleMaxQual[pb]) alleleMaxQual[pb] = o.quality;
      }
      if (o.mixedSecondaryBase in alleleWeights) {
        const sb = o.mixedSecondaryBase as (typeof BASES)[number];
        alleleWeights[sb] += sW;
        if (o.quality > alleleMaxQual[sb]) alleleMaxQual[sb] = o.quality;
      }
    } else if (o.base in alleleWeights) {
      const b = o.base as (typeof BASES)[number];
      alleleWeights[b] += o.weight;
      if (o.quality > alleleMaxQual[b]) alleleMaxQual[b] = o.quality;
      if (o.quality >= opts.conflictMinQuality) {
        highQAlleleWeights[b] += o.weight;
      }
    }
  }

  // 1. Check verified mixed peaks at consensus secondary-allele weight.
  // On multi-read columns, a lone mixed peak against clean opposite read(s) requires a strong
  // heterozygous ratio (>= 0.40) and secondary weight share >= half of conflictMinMinorFraction.
  const secondaryWeightShare = baseWeight > 0 ? mixedObsWeight / baseWeight : 0;
  const minMixedSecondaryShare =
    baseObs.length === 1
      ? Math.min(0.2, opts.conflictMinMinorFraction)
      : opts.conflictMinMinorFraction * 0.5;
  const hasStrongSingleMixed =
    activeMixedObs.length === 1 &&
    (activeMixedObs[0].mixedSecondaryRatio ?? 0.5) >= 0.4 &&
    (activeMixedObs[0].isQualityLess ||
      activeMixedObs[0].quality >= opts.conflictMinQuality);
  const hasConsensusMixedPeak =
    activeMixedObs.length > 0 &&
    secondaryWeightShare >= minMixedSecondaryShare &&
    (baseObs.length === 1 || activeMixedObs.length >= 2 || hasStrongSingleMixed);

  if (hasConsensusMixedPeak) {
    let mask = 0;
    for (const m of activeMixedObs) {
      if (m.mixedPrimaryBase) mask |= baseBit(m.mixedPrimaryBase);
      if (m.mixedSecondaryBase) mask |= baseBit(m.mixedSecondaryBase);
    }
    // Also fold in any high-Q canonical allele with significant weight share
    for (const b of BASES) {
      if (highQAlleleWeights[b] > 0 && highQAlleleWeights[b] / baseWeight >= opts.conflictMinMinorFraction) {
        mask |= baseBit(b);
      }
    }
    const consensusBase = BASES_MASK_TO_IUPAC[mask] || activeMixedObs[0].mixedPeakIupac || "N";
    const consensusQuality = allQualityLess
      ? 0
      : Math.round(activeMixedObs.reduce((s, o) => s + o.quality, 0) / activeMixedObs.length);
    return {
      consensusBase,
      consensusQuality,
      conflict: {
        consensusBase,
        reason: "mixed_peak",
        observations: toConflictObservations(allObs),
      },
    };
  }

  // 2. Check high-Q disagreement across >= 2 alleles
  let highQMask = 0;
  let highQAlleleCount = 0;
  let minHighQAlleleQual = 93;
  for (const b of BASES) {
    if (baseWeight > 0 && highQAlleleWeights[b] > 0 && highQAlleleWeights[b] / baseWeight >= opts.conflictMinMinorFraction) {
      highQMask |= baseBit(b);
      highQAlleleCount++;
      if (alleleMaxQual[b] < minHighQAlleleQual) minHighQAlleleQual = alleleMaxQual[b];
    }
  }

  if (highQAlleleCount >= 2) {
    const consensusBase = BASES_MASK_TO_IUPAC[highQMask] || "N";
    const consensusQuality = allQualityLess ? 0 : minHighQAlleleQual;
    return {
      consensusBase,
      consensusQuality,
      conflict: {
        consensusBase,
        reason: "high_q_disagreement",
        observations: toConflictObservations(allObs),
      },
    };
  }

  // 3. Single winner by Phred quality weight
  let bestBase = "N";
  let bestWeight = -1;
  let secondWeight = 0;
  for (const b of BASES) {
    const w = alleleWeights[b];
    if (w > bestWeight) {
      secondWeight = Math.max(secondWeight, bestWeight);
      bestWeight = w;
      bestBase = b;
    } else if (w > secondWeight) {
      secondWeight = w;
    }
  }

  if (bestWeight <= 0) {
    bestBase = baseObs[0]?.base ?? "N";
  }

  // Compute consensus quality: max Phred among agreeing observations, penalized by minor disagreement
  let maxAgreeQual = 0;
  let disagreeWeight = 0;
  for (const o of baseObs) {
    if (o.base === bestBase) {
      if (o.quality > maxAgreeQual) maxAgreeQual = o.quality;
    } else {
      disagreeWeight += o.weight;
    }
  }
  const consensusQuality = allQualityLess
    ? 0
    : Math.max(0, Math.min(93, Math.round(maxAgreeQual - disagreeWeight)));

  // Emit indel_conflict or low_quality if applicable
  if (hasIndelConflict) {
    return {
      consensusBase: bestBase,
      consensusQuality,
      conflict: {
        consensusBase: bestBase,
        reason: "indel_conflict",
        observations: toConflictObservations(allObs),
      },
    };
  }

  const lowQCutoff = Math.min(opts.conflictMinQuality, 15);
  if (!allQualityLess && baseObs.length > 0 && (maxObsQuality < lowQCutoff || bestBase === "N")) {
    return {
      consensusBase: bestBase,
      consensusQuality,
      conflict: {
        consensusBase: bestBase,
        reason: "low_quality",
        observations: toConflictObservations(allObs),
      },
    };
  }

  return {
    consensusBase: bestBase,
    consensusQuality,
  };
}

function collectGaps(depthByBase: readonly number[]): Array<{ start: number; end: number }> {
  const gaps: Array<{ start: number; end: number }> = [];
  const n = depthByBase.length;
  let i = 0;
  while (i < n) {
    if (depthByBase[i] > 0) {
      i++;
      continue;
    }
    const start = i;
    while (i < n && depthByBase[i] === 0) i++;
    gaps.push({ start, end: i });
  }
  return gaps;
}

function computeReadSpanOnContig(
  coveredPositions: boolean[],
  contigLen: number,
  circular: boolean,
  alignmentWrappedOrigin: boolean,
): { contigStart: number; contigEnd: number; wrapsOrigin: boolean } {
  if (contigLen === 0) {
    return { contigStart: 0, contigEnd: 0, wrapsOrigin: false };
  }

  let coveredCount = 0;
  let firstCovered = -1;
  let lastCovered = -1;
  for (let i = 0; i < contigLen; i++) {
    if (coveredPositions[i]) {
      coveredCount++;
      if (firstCovered < 0) firstCovered = i;
      lastCovered = i;
    }
  }

  if (coveredCount === 0) {
    return { contigStart: 0, contigEnd: 0, wrapsOrigin: false };
  }

  if (!circular) {
    return {
      contigStart: firstCovered,
      contigEnd: lastCovered + 1,
      wrapsOrigin: false,
    };
  }

  if (coveredCount === contigLen) {
    return {
      contigStart: 0,
      contigEnd: contigLen,
      wrapsOrigin: false,
    };
  }

  // Find longest contiguous uncovered gap around the circle
  let bestGapStart = -1;
  let bestGapLen = 0;
  const doubled = new Array<boolean>(contigLen * 2);
  for (let i = 0; i < contigLen * 2; i++) {
    doubled[i] = coveredPositions[i % contigLen];
  }

  let idx = 0;
  while (idx < contigLen * 2) {
    if (doubled[idx]) {
      idx++;
      continue;
    }
    const start = idx;
    while (idx < contigLen * 2 && !doubled[idx]) idx++;
    const len = Math.min(contigLen, idx - start);
    if (start < contigLen && len > bestGapLen) {
      bestGapLen = len;
      bestGapStart = start;
    }
  }

  if (bestGapStart < 0) {
    return { contigStart: 0, contigEnd: contigLen, wrapsOrigin: false };
  }

  const gapEnd = mod(bestGapStart + bestGapLen, contigLen);
  const contigStart = gapEnd;
  const contigEnd = bestGapStart;
  const wrapsOrigin = contigStart >= contigEnd;
  return { contigStart, contigEnd, wrapsOrigin };
}

/**
 * Given a backbone sequence and aligned projected reads, vote consensus bases, handle insertions
 * and deletions by Phred weight, record gaps & conflicts, and build ContigReadPlacement[].
 */
function buildContigFromProjectedReads(
  backboneLen: number,
  projectedReads: ProjectedRead[],
  circular: boolean,
  isCircularClosed: boolean,
  circularOverlapBp: number,
  contigId: string,
  contigName: string,
  opts: NormalizedOptions,
  includeReferencePos: boolean,
): ContigBuildResult {
  const numReads = projectedReads.length;
  const seqChars: string[] = [];
  const consensusQualities: number[] = [];
  const depthByBase: number[] = [];
  const emittedRefPositions: number[] = [];
  const refDeletedMask = new Uint8Array(backboneLen);
  const refToContigPos = new Int32Array(backboneLen).fill(-1);

  const readChars: string[][] = Array.from({ length: numReads }, () => []);
  const readRawPos: number[][] = Array.from({ length: numReads }, () => []);
  const readCoveredCols: boolean[][] = Array.from({ length: numReads }, () => []);

  const conflicts: ContigConflict[] = [];
  let conflictCounter = 0;

  const pendingIndelConflicts: Array<{
    contigPosHint: number;
    refPos?: number;
    consensusBase: string;
    observations: ContigConflict["observations"];
  }> = [];

  const maxBPos = circular ? backboneLen - 1 : backboneLen;
  for (let bPos = 0; bPos <= maxBPos; bPos++) {
    // 1. Check insertions immediately before bPos
    const insItems: Array<{ rIdx: number; item: ReadInsertionItem }> = [];
    const noInsObs: ReadBaseObservation[] = [];

    for (let rIdx = 0; rIdx < numReads; rIdx++) {
      const pr = projectedReads[rIdx];
      const ins = pr.insertionsByRefPos.get(bPos);
      if (ins) {
        insItems.push({ rIdx, item: ins });
      } else {
        // Check if this read spans across the junction before bPos
        const coversHere =
          bPos < backboneLen
            ? pr.callsByRefPos.get(bPos)
            : pr.callsByRefPos.get(backboneLen - 1);
        const prevPos =
          bPos > 0
            ? bPos - 1
            : circular && backboneLen > 0
              ? backboneLen - 1
              : -1;
        const coversPrev = prevPos >= 0 ? pr.callsByRefPos.get(prevPos) : coversHere;
        if (coversHere && coversPrev) {
          noInsObs.push(coversHere);
        }
      }
    }

    if (insItems.length > 0) {
      const noInsWeight = noInsObs.reduce((s, o) => s + o.weight, 0);
      // Group insertions by exact sequence to find winning allele
      const bySeq = new Map<string, { weight: number; items: Array<{ rIdx: number; item: ReadInsertionItem }> }>();
      let totalInsWeight = 0;
      let maxInsQual = 0;

      for (const entry of insItems) {
        totalInsWeight += entry.item.weight;
        if (entry.item.meanQuality > maxInsQual) maxInsQual = entry.item.meanQuality;
        let grp = bySeq.get(entry.item.seq);
        if (!grp) {
          grp = { weight: 0, items: [] };
          bySeq.set(entry.item.seq, grp);
        }
        grp.weight += entry.item.weight;
        grp.items.push(entry);
      }

      let bestSeq = "";
      let bestGrpWeight = 0;
      let secondGrpWeight = 0;
      for (const [seq, grp] of bySeq.entries()) {
        if (grp.weight > bestGrpWeight || (grp.weight === bestGrpWeight && seq.length > bestSeq.length)) {
          secondGrpWeight = Math.max(secondGrpWeight, bestGrpWeight);
          bestGrpWeight = grp.weight;
          bestSeq = seq;
        } else if (grp.weight > secondGrpWeight) {
          secondGrpWeight = grp.weight;
        }
      }

      const totalJunctionWeight = totalInsWeight + noInsWeight;
      if (bestGrpWeight > noInsWeight && bestSeq.length > 0) {
        const winningLen = bestSeq.length;
        const firstInsContigPos = seqChars.length;

        for (let j = 0; j < winningLen; j++) {
          const colObs: ReadBaseObservation[] = [];
          const colObsByRead = new Map<number, ReadBaseObservation>();
          for (const entry of insItems) {
            const bItem = entry.item.bases[j];
            if (bItem) {
              const obs: ReadBaseObservation = {
                traceIndex: entry.item.traceIndex,
                readName: entry.item.readName,
                strand: entry.item.strand,
                base: bItem.base,
                quality: bItem.quality,
                weight: bItem.weight,
                isQualityLess: bItem.isQualityLess,
                rawReadPos: bItem.rawReadPos,
                ...(bItem.mixedPeakIupac
                  ? {
                      mixedPeakIupac: bItem.mixedPeakIupac,
                      mixedPrimaryBase: bItem.mixedPrimaryBase,
                      mixedSecondaryBase: bItem.mixedSecondaryBase,
                      mixedSecondaryRatio: bItem.mixedSecondaryRatio,
                    }
                  : {}),
                hasFluorescenceMixedPeak: bItem.hasFluorescenceMixedPeak,
              };
              colObs.push(obs);
              colObsByRead.set(entry.rIdx, obs);
            }
          }

          const resolved = resolveBaseColumn(colObs, opts);
          const contigPos = seqChars.length;
          seqChars.push(resolved.consensusBase);
          consensusQualities.push(resolved.consensusQuality);
          depthByBase.push(colObs.length + noInsObs.length);
          emittedRefPositions.push(bPos);

          for (let rIdx = 0; rIdx < numReads; rIdx++) {
            const obs = colObsByRead.get(rIdx);
            if (obs) {
              readChars[rIdx].push(obs.base);
              readRawPos[rIdx].push(obs.rawReadPos);
              readCoveredCols[rIdx].push(true);
            } else {
              readChars[rIdx].push("-");
              readRawPos[rIdx].push(-1);
              readCoveredCols[rIdx].push(false);
            }
          }

          if (resolved.conflict) {
            conflicts.push({
              id: `${contigId}-conf-${++conflictCounter}`,
              contigPos,
              ...(includeReferencePos ? { refPos: bPos } : {}),
              ...resolved.conflict,
            });
          }
        }

        const maxNoInsQual = noInsObs.reduce((m, o) => Math.max(m, o.quality), 0);
        const noInsConflict =
          noInsObs.length > 0 &&
          totalJunctionWeight > 0 &&
          maxNoInsQual >= opts.conflictMinQuality &&
          noInsWeight / totalJunctionWeight >= opts.conflictMinMinorFraction;
        const multiInsConflict =
          secondGrpWeight > 0 &&
          totalJunctionWeight > 0 &&
          maxInsQual >= opts.conflictMinQuality &&
          secondGrpWeight / totalJunctionWeight >= opts.conflictMinMinorFraction;

        if (
          (noInsConflict || multiInsConflict) &&
          !conflicts.some((c) => c.contigPos === firstInsContigPos)
        ) {
          conflicts.push({
            id: `${contigId}-conf-${++conflictCounter}`,
            contigPos: firstInsContigPos,
            ...(includeReferencePos ? { refPos: bPos } : {}),
            consensusBase: seqChars[firstInsContigPos],
            reason: "indel_conflict",
            observations: buildInsertionConflictObservations(insItems, noInsObs),
          });
        }
      } else if (
        totalJunctionWeight > 0 &&
        maxInsQual >= opts.conflictMinQuality &&
        totalInsWeight / totalJunctionWeight >= opts.conflictMinMinorFraction
      ) {
        pendingIndelConflicts.push({
          contigPosHint: seqChars.length,
          ...(includeReferencePos ? { refPos: bPos } : {}),
          consensusBase: "-",
          observations: buildInsertionConflictObservations(insItems, noInsObs),
        });
      }
    }

    if (bPos >= backboneLen) break;

    // 2. Evaluate backbone position bPos
    const colObs: ReadBaseObservation[] = [];
    const obsByRead = new Map<number, ReadBaseObservation>();
    for (let rIdx = 0; rIdx < numReads; rIdx++) {
      const obs = projectedReads[rIdx].callsByRefPos.get(bPos);
      if (obs) {
        colObs.push(obs);
        obsByRead.set(rIdx, obs);
      }
    }

    if (colObs.length === 0) {
      // Uncovered gap: record "N", quality 0, depth 0
      const contigPos = seqChars.length;
      refToContigPos[bPos] = contigPos;
      seqChars.push("N");
      consensusQualities.push(0);
      depthByBase.push(0);
      emittedRefPositions.push(bPos);
      for (let rIdx = 0; rIdx < numReads; rIdx++) {
        readChars[rIdx].push("-");
        readRawPos[rIdx].push(-1);
        readCoveredCols[rIdx].push(false);
      }
      continue;
    }

    const baseWeight = colObs.reduce((s, o) => s + (o.base !== "-" ? o.weight : 0), 0);
    const delWeight = colObs.reduce((s, o) => s + (o.base === "-" ? o.weight : 0), 0);
    const totalWeight = baseWeight + delWeight;

    if (delWeight > baseWeight) {
      // Majority Phred weight supports deletion at bPos: omit from assembled contig sequence
      refDeletedMask[bPos] = 1;
      const maxBaseQual = colObs.reduce((m, o) => (o.base !== "-" ? Math.max(m, o.quality) : m), 0);
      if (
        baseWeight > 0 &&
        totalWeight > 0 &&
        maxBaseQual >= opts.conflictMinQuality &&
        baseWeight / totalWeight >= opts.conflictMinMinorFraction
      ) {
        pendingIndelConflicts.push({
          contigPosHint: seqChars.length,
          ...(includeReferencePos ? { refPos: bPos } : {}),
          consensusBase: "-",
          observations: toConflictObservations(colObs),
        });
      }
      continue;
    }

    const resolved = resolveBaseColumn(colObs, opts);
    const contigPos = seqChars.length;
    refToContigPos[bPos] = contigPos;
    seqChars.push(resolved.consensusBase);
    consensusQualities.push(resolved.consensusQuality);
    depthByBase.push(colObs.length);
    emittedRefPositions.push(bPos);

    for (let rIdx = 0; rIdx < numReads; rIdx++) {
      const obs = obsByRead.get(rIdx);
      if (obs) {
        readChars[rIdx].push(obs.base);
        readRawPos[rIdx].push(obs.rawReadPos);
        readCoveredCols[rIdx].push(true);
      } else {
        readChars[rIdx].push("-");
        readRawPos[rIdx].push(-1);
        readCoveredCols[rIdx].push(false);
      }
    }

    if (resolved.conflict) {
      conflicts.push({
        id: `${contigId}-conf-${++conflictCounter}`,
        contigPos,
        ...(includeReferencePos ? { refPos: bPos } : {}),
        ...resolved.conflict,
      });
    }
  }

  const sequence = seqChars.join("");
  const contigLen = sequence.length;

  // Flush any pending indel conflicts onto valid contig coordinates [0..contigLen-1]
  if (contigLen > 0) {
    for (const p of pendingIndelConflicts) {
      const cPos = Math.min(contigLen - 1, Math.max(0, p.contigPosHint));
      if (!conflicts.some((c) => c.contigPos === cPos && c.reason === "indel_conflict")) {
        conflicts.push({
          id: `${contigId}-conf-${++conflictCounter}`,
          contigPos: cPos,
          ...(p.refPos !== undefined ? { refPos: p.refPos } : {}),
          consensusBase: p.consensusBase,
          reason: "indel_conflict",
          observations: p.observations,
        });
      }
    }
  }
  conflicts.sort((a, b) => a.contigPos - b.contigPos || a.id.localeCompare(b.id));

  // Build ContigReadPlacement[]
  const reads: ContigReadPlacement[] = [];
  for (let rIdx = 0; rIdx < numReads; rIdx++) {
    const pr = projectedReads[rIdx];
    const span = computeReadSpanOnContig(
      readCoveredCols[rIdx],
      contigLen,
      circular,
      pr.aln.wrapsOrigin,
    );
    const rSeq = readChars[rIdx].join("");
    let matches = 0;
    let active = 0;
    for (let c = 0; c < contigLen; c++) {
      if (readCoveredCols[rIdx][c] && sequence[c] !== "N") {
        active++;
        if (rSeq[c] === sequence[c]) matches++;
      }
    }
    const identityToConsensus = active > 0 ? round2((matches / active) * 100) : 0;

    reads.push({
      traceIndex: pr.prep.traceIndex,
      readName: pr.prep.readName,
      fileName: pr.prep.fileName,
      strand: pr.strand,
      contigStart: span.contigStart,
      contigEnd: span.contigEnd,
      wrapsOrigin: span.wrapsOrigin,
      trimStart: pr.prep.trimStart,
      trimEnd: pr.prep.trimEnd,
      trimmedLength: pr.prep.trimmedLength,
      meanQuality: pr.prep.meanQuality,
      identityToConsensus,
      alignedSequence: rSeq,
      rawReadPosByContigPos: readRawPos[rIdx],
    });
  }

  const gaps = collectGaps(depthByBase);
  let coveredBases = 0;
  let depthSum = 0;
  let minDepth = contigLen > 0 ? Number.POSITIVE_INFINITY : 0;
  let qualSum = 0;
  let qualBases = 0;

  for (let c = 0; c < contigLen; c++) {
    const d = depthByBase[c];
    depthSum += d;
    if (d < minDepth) minDepth = d;
    if (d > 0) {
      coveredBases++;
      qualSum += consensusQualities[c];
      qualBases++;
    }
  }

  const meanDepth = contigLen > 0 ? round2(depthSum / contigLen) : 0;
  const meanQuality = qualBases > 0 ? round2(qualSum / qualBases) : 0;
  const coveredPercent = contigLen > 0 ? round2((coveredBases / contigLen) * 100) : 0;

  return {
    contig: {
      id: contigId,
      name: contigName,
      sequence,
      consensusQualities,
      depthByBase,
      topology: circular ? "circular" : "linear",
      isCircularClosed,
      circularOverlapBp,
      meanDepth,
      minDepth: contigLen > 0 ? minDepth : 0,
      meanQuality,
      coveredPercent,
      gaps,
      reads,
      conflicts,
    },
    emittedRefPositions,
    refDeletedMask,
    refToContigPos,
  };
}

/**
 * Build a referenceComparison VerificationReport directly from reference-guided projections
 * without marking uncovered reference gaps as substitution variants.
 */
function buildReferenceGuidedComparison(
  reference: Construct,
  refSeq: string,
  circular: boolean,
  projectedReads: ProjectedRead[],
  contigBuild: ContigBuildResult,
  unplaced: UnplacedTraceEntry[],
  totalTraces: number,
  createdAt: string,
): VerificationReport {
  const refLen = refSeq.length;
  const codingFeatures = indexCodingFeatures(reference);
  const { contig, refDeletedMask } = contigBuild;

  const refDepthByBase = new Array<number>(refLen).fill(0);
  for (let r = 0; r < refLen; r++) {
    let cnt = 0;
    for (const pr of projectedReads) {
      if (pr.callsByRefPos.has(r)) cnt++;
    }
    refDepthByBase[r] = cnt;
  }

  // Extract coalesced variants between reference-guided consensus and reference across covered positions
  const rawVariants: VariantCall[] = [];
  let varCounter = 0;

  // 1. Check insertions relative to reference
  const maxInsPos = circular ? refLen - 1 : refLen;
  for (let rPos = 0; rPos <= maxInsPos; rPos++) {
    // Gather contig positions emitted from insertions at rPos
    let insBases = "";
    for (let c = 0; c < contig.sequence.length; c++) {
      if (
        contigBuild.emittedRefPositions[c] === rPos &&
        contigBuild.refToContigPos[rPos] !== c
      ) {
        insBases += contig.sequence[c];
      }
    }
    if (insBases.length > 0) {
      rawVariants.push({
        id: `refcmp-v-${++varCounter}`,
        refPos: rPos,
        refEnd: rPos,
        readPos: contigBuild.refToContigPos[rPos] >= 0 ? contigBuild.refToContigPos[rPos] : 0,
        refBase: "",
        readBase: insBases,
        type: "insertion",
        impact: "non_coding",
      });
    }
  }

  // 2. Coalesce deletions relative to reference
  let r = 0;
  while (r < refLen) {
    if (refDeletedMask[r] !== 1) {
      r++;
      continue;
    }
    const startR = r;
    let delSeq = "";
    while (r < refLen && refDeletedMask[r] === 1) {
      delSeq += refSeq[r];
      r++;
    }
    // Check circular wrap if deletion reaches refLen and wraps across 0
    let normEnd = r;
    if (circular && startR > 0 && r === refLen && refDeletedMask[0] === 1 && rawVariants.some((v) => v.type === "deletion" && v.refPos === 0)) {
      const firstDelIdx = rawVariants.findIndex((v) => v.type === "deletion" && v.refPos === 0);
      if (firstDelIdx >= 0) {
        const firstDel = rawVariants[firstDelIdx];
        delSeq += firstDel.refBase;
        normEnd = firstDel.refEnd;
        rawVariants.splice(firstDelIdx, 1);
      }
    }
    rawVariants.push({
      id: `refcmp-v-${++varCounter}`,
      refPos: startR,
      refEnd: normEnd,
      readPos: startR,
      refBase: delSeq,
      readBase: "",
      type: "deletion",
      impact: "non_coding",
    });
  }

  // 3. Substitutions / ambiguous bases at covered non-deleted reference positions
  for (let pos = 0; pos < refLen; pos++) {
    if (refDeletedMask[pos] === 1 || refDepthByBase[pos] === 0) continue;
    const cPos = contigBuild.refToContigPos[pos];
    if (cPos < 0 || cPos >= contig.sequence.length) continue;
    const consCh = contig.sequence[cPos];
    const refCh = refSeq[pos];
    if (consCh !== refCh) {
      const isAmbig = !/^[ACGT]$/.test(consCh) || !/^[ACGT]$/.test(refCh);
      rawVariants.push({
        id: `refcmp-v-${++varCounter}`,
        refPos: pos,
        refEnd: pos + 1,
        readPos: cPos,
        refBase: refCh,
        readBase: consCh,
        type: isAmbig ? "ambiguous" : "substitution",
        impact: "non_coding",
        quality: contig.consensusQualities[cPos],
      });
    }
  }

  rawVariants.sort((a, b) => a.refPos - b.refPos || a.id.localeCompare(b.id));
  const classifiedVariants = classifyVariants(reference, rawVariants, codingFeatures);
  const impactSummary = summarizeVariantImpacts(classifiedVariants);
  const coverageIntervals = buildCoverageIntervals(refDepthByBase);

  let coveredRefBases = 0;
  for (let i = 0; i < refLen; i++) {
    if (refDepthByBase[i] > 0) coveredRefBases++;
  }
  const coveragePercent = refLen > 0 ? round2((coveredRefBases / refLen) * 100) : 0;

  // Build per-read AlignmentRecord[] against reference
  const alignments: AlignmentRecord[] = [];
  const placedByTrace = new Map<number, ProjectedRead>();
  for (const pr of projectedReads) placedByTrace.set(pr.prep.traceIndex, pr);
  const unplacedByTrace = new Map<number, UnplacedTraceEntry>();
  for (const u of unplaced) unplacedByTrace.set(u.traceIndex, u);

  for (let tIdx = 0; tIdx < totalTraces; tIdx++) {
    const pr = placedByTrace.get(tIdx);
    if (!pr) {
      const u = unplacedByTrace.get(tIdx);
      alignments.push({
        id: `aln-sanger-${tIdx + 1}`,
        readName: u?.readName ?? `sanger-${tIdx + 1}`,
        readFormat: "ab1",
        strand: 1,
        refStart: 0,
        refEnd: 0,
        wrapsOrigin: false,
        alignedLength: 0,
        identityPercent: 0,
        variants: [],
        passed: false,
        sourceFile: u?.fileName,
        createdAt,
      });
      continue;
    }

    const enriched = pr.aln.variants.map((v) => ({
      ...v,
      readPos:
        pr.strand === 1
          ? pr.prep.trimStart + v.readPos
          : v.type === "insertion"
            ? Math.max(0, pr.prep.trimEnd - (v.readPos + v.readBase.length))
            : Math.max(pr.prep.trimStart, pr.prep.trimEnd - 1 - v.readPos),
    }));
    const classifiedReadVars = classifyVariants(reference, enriched, codingFeatures);
    alignments.push({
      id: `aln-sanger-${tIdx + 1}`,
      readName: pr.prep.readName,
      readFormat: "ab1",
      strand: pr.strand,
      refStart: pr.aln.refStart,
      refEnd: pr.aln.refEnd,
      wrapsOrigin: pr.aln.wrapsOrigin,
      alignedLength: pr.aln.alignedRead.replace(/-/g, "").length,
      identityPercent: pr.aln.identityPercent,
      meanQuality: pr.prep.meanQuality,
      variants: classifiedReadVars,
      passed: classifiedReadVars.length === 0,
      sourceFile: pr.prep.fileName,
      createdAt,
    });
  }

  let status: VerificationReport["status"];
  let passed: boolean;
  if (projectedReads.length === 0 || coveragePercent === 0) {
    status = "insufficient_coverage";
    passed = false;
  } else if (classifiedVariants.length > 0) {
    status = "mismatches";
    passed = false;
  } else if (contig.gaps.length > 0 || coveragePercent < 100) {
    status = "insufficient_coverage";
    passed = false;
  } else {
    status = "verified";
    passed = true;
  }

  const summary =
    status === "verified"
      ? `100% identity across ${coveredRefBases.toLocaleString()} bp (${projectedReads.length}/${totalTraces} traces)`
      : status === "mismatches"
        ? `${classifiedVariants.length} variant${classifiedVariants.length === 1 ? "" : "s"} across ${coveredRefBases.toLocaleString()} bp (${coveragePercent}% coverage)`
        : `Incomplete coverage (${coveragePercent}% of ${refLen.toLocaleString()} bp, ${contig.gaps.length} gap${contig.gaps.length === 1 ? "" : "s"})`;

  return {
    constructId: reference.id,
    constructName: reference.name,
    constructLength: refLen,
    verifiedAt: createdAt,
    passed,
    status,
    coveragePercent,
    coverageIntervals,
    alignments,
    variants: classifiedVariants,
    impactSummary,
    summary,
  };
}

// ============================================================================
// Mode A: Reference-Guided Assembly
// ============================================================================

function assembleReferenceGuided(
  traces: Ab1TraceData[],
  opts: NormalizedOptions,
  createdAt: string,
): SangerContigReport {
  if (!opts.reference) {
    throw new Error("assembleSangerContig: reference Construct is required in reference_guided mode");
  }

  const reference = opts.reference;
  const refSeq = normalizeDna(reference.sequence);
  const circular = opts.circular ?? reference.topology === "circular";
  const { valid, unplaced } = preprocessTraces(traces, opts);

  if (refSeq.length === 0) {
    for (const v of valid) {
      unplaced.push({
        traceIndex: v.traceIndex,
        readName: v.readName,
        fileName: v.fileName,
        reason: "Empty reference sequence",
      });
    }
    return {
      mode: "reference_guided",
      createdAt,
      totalTraces: traces.length,
      placedTraces: 0,
      unplacedTraces: unplaced,
      contigs: [],
      primaryContig: null,
      summary: "Empty reference sequence; 0 traces placed.",
    };
  }

  const refIndex = createReferenceKmerIndex(refSeq, circular, 11);
  const projectedReads: ProjectedRead[] = [];

  for (const prep of valid) {
    const aln = alignPairwise(refSeq, prep.trimmedSeq, {
      mode: "semi_global",
      autoOrient: true,
      circularReference: circular,
      readName: prep.readName,
      referenceIndex: refIndex,
    });

    const alignedBases = aln.matches + aln.mismatches;
    if (alignedBases < opts.minTrimmedLength || aln.identityPercent < opts.minIdentityToRef) {
      unplaced.push({
        traceIndex: prep.traceIndex,
        readName: prep.readName,
        fileName: prep.fileName,
        reason:
          alignedBases < opts.minTrimmedLength
            ? `Aligned span (${alignedBases} bp) below minimum (${opts.minTrimmedLength} bp)`
            : `Identity to reference (${aln.identityPercent}%) below minimum (${opts.minIdentityToRef}%)`,
      });
      continue;
    }

    projectedReads.push(projectAlignmentOntoBackbone(prep, aln, refSeq.length, circular));
  }

  if (projectedReads.length === 0) {
    const emptyBuild = buildContigFromProjectedReads(
      refSeq.length,
      [],
      circular,
      false,
      0,
      "contig-1",
      opts.contigName ?? `${reference.name} (Assembled)`,
      opts,
      true,
    );
    const refCmp = buildReferenceGuidedComparison(
      reference,
      refSeq,
      circular,
      [],
      emptyBuild,
      unplaced,
      traces.length,
      createdAt,
    );
    return {
      mode: "reference_guided",
      createdAt,
      totalTraces: traces.length,
      placedTraces: 0,
      unplacedTraces: unplaced,
      contigs: [],
      primaryContig: null,
      referenceComparison: refCmp,
      summary: `0/${traces.length} traces aligned to ${reference.name}`,
    };
  }

  const contigName = opts.contigName ?? `${reference.name} (Assembled)`;
  // Temporarily build with isCircularClosed placeholder, then set circular iff circular && gaps.length === 0
  const build = buildContigFromProjectedReads(
    refSeq.length,
    projectedReads,
    circular,
    false,
    0,
    "contig-1",
    contigName,
    opts,
    true,
  );
  build.contig.isCircularClosed = circular && build.contig.gaps.length === 0;

  const referenceComparison = buildReferenceGuidedComparison(
    reference,
    refSeq,
    circular,
    projectedReads,
    build,
    unplaced,
    traces.length,
    createdAt,
  );

  const summary =
    `Reference-guided assembly: ${build.contig.sequence.length.toLocaleString()} bp ${build.contig.topology} ` +
    `(${projectedReads.length}/${traces.length} traces placed, ${build.contig.coveredPercent}% covered, ` +
    `${build.contig.meanDepth}x mean depth, Q${build.contig.meanQuality}, ${build.contig.conflicts.length} conflicts)`;

  return {
    mode: "reference_guided",
    createdAt,
    totalTraces: traces.length,
    placedTraces: projectedReads.length,
    unplacedTraces: unplaced,
    contigs: [build.contig],
    primaryContig: build.contig,
    referenceComparison,
    summary,
  };
}

// ============================================================================
// Mode B: De Novo OLC Assembly (Circular + Small-Model Specialist)
// ============================================================================

const KMER_2BIT = new Int8Array(128).fill(-1);
KMER_2BIT[65] = 0; // A
KMER_2BIT[67] = 1; // C
KMER_2BIT[71] = 2; // G
KMER_2BIT[84] = 3; // T

interface CircularClosureMatch {
  period: number;
  overlapBp: number;
  identityPercent: number;
}

/**
 * Detect head-to-tail circular closure on a single read (small-model >1x wrap) or merged unitig.
 * Searches candidate periods `P >= 40` and `P <= seq.length - minOverlap` using k-mer seeds
 * followed by end-to-end suffix-to-prefix alignment, favoring the smallest valid monomer period `P`.
 */
function detectCircularClosure(
  seq: string,
  minOverlap: number,
  minIdentity: number,
): CircularClosureMatch | null {
  const len = seq.length;
  const minPeriod = Math.max(40, minOverlap);
  if (len < minPeriod + minOverlap) return null;

  const k = 7;
  const mask = (1 << (2 * k)) - 1;
  const kmerTable = new Map<number, number[]>();

  let code = 0;
  let validRun = 0;
  for (let i = 0; i < len; i++) {
    const chCode = seq.charCodeAt(i);
    const b = chCode < 128 ? KMER_2BIT[chCode] : -1;
    if (b < 0) {
      code = 0;
      validRun = 0;
      continue;
    }
    code = ((code << 2) | b) & mask;
    validRun++;
    if (validRun >= k) {
      const start = i - k + 1;
      let bucket = kmerTable.get(code);
      if (!bucket) {
        bucket = [start];
        kmerTable.set(code, bucket);
      } else if (bucket.length < 32) {
        bucket.push(start);
      }
    }
  }

  // Collect period bins P = j - i for k-mers matching between head [0..] and tail [P..]
  const binSize = 4;
  const binCounts = new Map<number, number>();
  const binExactCounts = new Map<number, Map<number, number>>();

  for (const positions of kmerTable.values()) {
    if (positions.length < 2) continue;
    for (let a = 0; a < positions.length; a++) {
      const i = positions[a];
      // Only consider k-mers near the 5' prefix (within max overlap = len - minPeriod)
      if (i > len - minPeriod) break;
      for (let b = a + 1; b < positions.length; b++) {
        const j = positions[b];
        const p = j - i;
        if (p < minPeriod || p > len - minOverlap) continue;
        // Ensure j sits within the overlap suffix starting around p (i + p === j, so i < len - p)
        if (i >= len - p + 8) continue;
        const bin = Math.floor(p / binSize);
        binCounts.set(bin, (binCounts.get(bin) ?? 0) + 1);
        let exactMap = binExactCounts.get(bin);
        if (!exactMap) {
          exactMap = new Map<number, number>();
          binExactCounts.set(bin, exactMap);
        }
        exactMap.set(p, (exactMap.get(p) ?? 0) + 1);
      }
    }
  }

  if (binCounts.size === 0) return null;

  // Score bin neighborhoods, select modal exact period P in each cluster, then test smallest P first
  const scoredBins = Array.from(binCounts.entries())
    .map(([bin, cnt]) => ({
      bin,
      score: cnt + (binCounts.get(bin - 1) ?? 0) + (binCounts.get(bin + 1) ?? 0),
    }))
    .sort((a, b) => b.score - a.score || a.bin - b.bin);

  const candidates: number[] = [];
  const usedBins = new Set<number>();
  const seenPeriods = new Set<number>();

  for (const entry of scoredBins) {
    if (usedBins.has(entry.bin)) continue;
    let modalP = 0;
    let modalHits = -1;
    for (const b of [entry.bin - 1, entry.bin, entry.bin + 1]) {
      const exactMap = binExactCounts.get(b);
      if (!exactMap) continue;
      for (const [p, hits] of exactMap.entries()) {
        if (hits > modalHits || (hits === modalHits && p < modalP)) {
          modalHits = hits;
          modalP = p;
        }
      }
    }
    usedBins.add(entry.bin - 1);
    usedBins.add(entry.bin);
    usedBins.add(entry.bin + 1);

    if (modalP <= 0 || seenPeriods.has(modalP)) continue;
    const estOv = len - modalP;
    const minRequiredHits = estOv <= 80 ? 1 : Math.max(2, Math.floor(estOv / 40));
    if (entry.score < minRequiredHits) continue;

    seenPeriods.add(modalP);
    candidates.push(modalP);
  }

  // Test smallest candidate monomer periods first
  candidates.sort((a, b) => a - b);

  for (const pCand of candidates) {
    const suffix = seq.slice(pCand);
    const ov = suffix.length;
    if (ov < minOverlap) continue;
    const slack = Math.max(6, Math.ceil(ov * 0.1));
    const prefix = seq.slice(0, Math.min(len, ov + slack));

    const aln = alignPairwise(prefix, suffix, {
      mode: "semi_global",
      autoOrient: false,
      circularReference: false,
    });

    const alignedBases = aln.matches + aln.mismatches;
    const hasLeadingGapInPrefix = aln.alignedRef.startsWith("-");
    if (
      !hasLeadingGapInPrefix &&
      aln.refStart === 0 &&
      alignedBases >= minOverlap &&
      aln.identityPercent >= minIdentity
    ) {
      return {
        period: pCand,
        overlapBp: ov,
        identityPercent: aln.identityPercent,
      };
    }

    if (
      !hasLeadingGapInPrefix &&
      aln.refStart > 0 &&
      aln.refStart <= 4 &&
      alignedBases >= minOverlap &&
      aln.identityPercent >= minIdentity
    ) {
      const exactPeriod = pCand - aln.refStart;
      if (exactPeriod >= minPeriod && len - exactPeriod >= minOverlap) {
        const adjSuffix = seq.slice(exactPeriod);
        const adjOv = adjSuffix.length;
        const adjPrefix = seq.slice(0, Math.min(len, adjOv + Math.max(6, Math.ceil(adjOv * 0.1))));
        const adjAln = alignPairwise(adjPrefix, adjSuffix, {
          mode: "semi_global",
          autoOrient: false,
          circularReference: false,
        });
        if (
          adjAln.refStart === 0 &&
          adjAln.matches + adjAln.mismatches >= minOverlap &&
          adjAln.identityPercent >= minIdentity
        ) {
          return {
            period: exactPeriod,
            overlapBp: adjOv,
            identityPercent: adjAln.identityPercent,
          };
        }
      }
      return {
        period: pCand,
        overlapBp: ov,
        identityPercent: aln.identityPercent,
      };
    }
  }

  return null;
}

/** Pick the highest mean Phred window of length `period` inside a self-wrapping trace. */
function extractBestPeriodWindow(prep: PreprocessedTrace, period: number): string {
  const seq = prep.trimmedSeq;
  if (prep.isQualityLess || prep.trimmedQuals.length < seq.length || seq.length <= period) {
    return seq.slice(0, period);
  }
  const quals = prep.trimmedQuals;
  let winSum = 0;
  for (let i = 0; i < period; i++) winSum += quals[i];
  let bestSum = winSum;
  let bestStart = 0;
  for (let i = 1; i <= seq.length - period; i++) {
    winSum += quals[i + period - 1] - quals[i - 1];
    if (winSum > bestSum) {
      bestSum = winSum;
      bestStart = i;
    }
  }
  return seq.slice(bestStart, bestStart + period);
}

interface OverlapEdge {
  fromIdx: number;
  fromStrand: 1 | -1;
  toIdx: number;
  toStrand: 1 | -1;
  ovLenFrom: number;
  ovLenTo: number;
  identity: number;
  score: number;
}

interface OverlapGraphResult {
  edges: OverlapEdge[];
  containedIn: Map<number, number>; // child read idx -> parent read idx
}

function buildOverlapGraph(
  reads: PreprocessedTrace[],
  opts: NormalizedOptions,
): OverlapGraphResult {
  const n = reads.length;
  const edges: OverlapEdge[] = [];
  const containedIn = new Map<number, number>();
  if (n < 2) return { edges, containedIn };

  // Build shared k-mer index across all forward read sequences (k=6 for short overlaps, else k=7)
  const k = opts.minOverlap <= 25 ? 6 : 7;
  const mask = (1 << (2 * k)) - 1;
  const kmerIndex = new Map<number, Array<{ idx: number; pos: number }>>();

  for (let rIdx = 0; rIdx < n; rIdx++) {
    const seq = reads[rIdx].trimmedSeq;
    let code = 0;
    let validRun = 0;
    for (let i = 0; i < seq.length; i++) {
      const chCode = seq.charCodeAt(i);
      const b = chCode < 128 ? KMER_2BIT[chCode] : -1;
      if (b < 0) {
        code = 0;
        validRun = 0;
        continue;
      }
      code = ((code << 2) | b) & mask;
      validRun++;
      if (validRun >= k) {
        const pos = i - k + 1;
        let bucket = kmerIndex.get(code);
        if (!bucket) {
          bucket = [{ idx: rIdx, pos }];
          kmerIndex.set(code, bucket);
        } else if (bucket.length < 64) {
          bucket.push({ idx: rIdx, pos });
        }
      }
    }
  }

  const findCandidatePartners = (qSeq: string, qIdx: number): Set<number> => {
    const hitCounts = new Map<number, number>();
    let code = 0;
    let validRun = 0;
    for (let i = 0; i < qSeq.length; i++) {
      const chCode = qSeq.charCodeAt(i);
      const b = chCode < 128 ? KMER_2BIT[chCode] : -1;
      if (b < 0) {
        code = 0;
        validRun = 0;
        continue;
      }
      code = ((code << 2) | b) & mask;
      validRun++;
      if (validRun >= k) {
        const hits = kmerIndex.get(code);
        if (!hits) continue;
        for (const h of hits) {
          if (h.idx <= qIdx) continue; // enforce i < j symmetry
          hitCounts.set(h.idx, (hitCounts.get(h.idx) ?? 0) + 1);
        }
      }
    }
    const partners = new Set<number>();
    const minSeeds = opts.minOverlap <= 25 ? 1 : 2;
    for (const [idx, cnt] of hitCounts.entries()) {
      if (cnt >= minSeeds) partners.add(idx);
    }
    return partners;
  };

  const tipTol = 5;

  const evaluatePairOrientation = (
    idxA: number,
    seqA: string,
    idxB: number,
    seqB: string,
    strandB: 1 | -1,
  ): void => {
    const lenA = seqA.length;
    const lenB = seqB.length;
    const localAln = alignPairwise(seqA, seqB, {
      mode: "local",
      autoOrient: false,
      circularReference: false,
    });

    if (localAln.score <= 0) return;
    const localAligned = localAln.matches + localAln.mismatches;
    if (localAligned < Math.min(opts.minOverlap, lenA, lenB) - tipTol) return;

    // 1. Check containment: B inside A or A inside B
    const bCoversAll = localAln.readStart <= tipTol && lenB - localAln.readEnd <= tipTol;
    const aCoversAll = localAln.refStart <= tipTol && lenA - localAln.refEnd <= tipTol;

    if (bCoversAll && !aCoversAll) {
      const aSlice = seqA.slice(
        Math.max(0, localAln.refStart - localAln.readStart),
        Math.min(lenA, localAln.refEnd + (lenB - localAln.readEnd)),
      );
      const gAln = alignPairwise(aSlice, seqB, {
        mode: "global",
        autoOrient: false,
        circularReference: false,
      });
      if (gAln.identityPercent >= opts.minOverlapIdentity && lenB >= Math.min(opts.minOverlap, lenB)) {
        if (!containedIn.has(idxB) && (lenA > lenB || (lenA === lenB && idxA < idxB))) {
          containedIn.set(idxB, idxA);
        }
      }
      return;
    }

    if (aCoversAll && !bCoversAll) {
      const bSlice = seqB.slice(
        Math.max(0, localAln.readStart - localAln.refStart),
        Math.min(lenB, localAln.readEnd + (lenA - localAln.refEnd)),
      );
      const gAln = alignPairwise(seqA, bSlice, {
        mode: "global",
        autoOrient: false,
        circularReference: false,
      });
      if (gAln.identityPercent >= opts.minOverlapIdentity && lenA >= Math.min(opts.minOverlap, lenA)) {
        if (!containedIn.has(idxA) && (lenB > lenA || (lenB === lenA && idxB < idxA))) {
          containedIn.set(idxA, idxB);
        }
      }
      return;
    }

    if (aCoversAll && bCoversAll) {
      if (localAln.identityPercent >= opts.minOverlapIdentity) {
        if (lenA >= lenB && idxA < idxB) {
          if (!containedIn.has(idxB)) containedIn.set(idxB, idxA);
        } else if (lenB > lenA || idxB < idxA) {
          if (!containedIn.has(idxA)) containedIn.set(idxA, idxB);
        }
      }
      return;
    }

    // 2. Check suffix(A) -> prefix(B) dovetail
    if (lenA - localAln.refEnd <= tipTol && localAln.readStart <= tipTol) {
      const ovStartA = Math.max(0, localAln.refStart - localAln.readStart);
      const ovEndB = Math.min(lenB, localAln.readEnd + (lenA - localAln.refEnd));
      const ovLenA = lenA - ovStartA;
      const ovLenB = ovEndB;
      if (ovLenA >= opts.minOverlap && ovLenB >= opts.minOverlap) {
        const gAln = alignPairwise(seqA.slice(ovStartA), seqB.slice(0, ovEndB), {
          mode: "global",
          autoOrient: false,
          circularReference: false,
        });
        if (gAln.identityPercent >= opts.minOverlapIdentity) {
          edges.push({
            fromIdx: idxA,
            fromStrand: 1,
            toIdx: idxB,
            toStrand: strandB,
            ovLenFrom: ovLenA,
            ovLenTo: ovLenB,
            identity: gAln.identityPercent,
            score: gAln.score,
          });
          // Symmetrical reverse-complement edge: rc(B) -> rc(A)
          edges.push({
            fromIdx: idxB,
            fromStrand: strandB === 1 ? -1 : 1,
            toIdx: idxA,
            toStrand: -1,
            ovLenFrom: ovLenB,
            ovLenTo: ovLenA,
            identity: gAln.identityPercent,
            score: gAln.score,
          });
        }
      }
    }

    // 3. Check suffix(B) -> prefix(A) dovetail
    if (localAln.refStart <= tipTol && lenB - localAln.readEnd <= tipTol) {
      const ovStartB = Math.max(0, localAln.readStart - localAln.refStart);
      const ovEndA = Math.min(lenA, localAln.refEnd + (lenB - localAln.readEnd));
      const ovLenB = lenB - ovStartB;
      const ovLenA = ovEndA;
      if (ovLenA >= opts.minOverlap && ovLenB >= opts.minOverlap) {
        const gAln = alignPairwise(seqB.slice(ovStartB), seqA.slice(0, ovEndA), {
          mode: "global",
          autoOrient: false,
          circularReference: false,
        });
        if (gAln.identityPercent >= opts.minOverlapIdentity) {
          edges.push({
            fromIdx: idxB,
            fromStrand: strandB,
            toIdx: idxA,
            toStrand: 1,
            ovLenFrom: ovLenB,
            ovLenTo: ovLenA,
            identity: gAln.identityPercent,
            score: gAln.score,
          });
          edges.push({
            fromIdx: idxA,
            fromStrand: -1,
            toIdx: idxB,
            toStrand: strandB === 1 ? -1 : 1,
            ovLenFrom: ovLenA,
            ovLenTo: ovLenB,
            identity: gAln.identityPercent,
            score: gAln.score,
          });
        }
      }
    }
  };

  for (let i = 0; i < n; i++) {
    const seqI = reads[i].trimmedSeq;
    const rcSeqI = reverseComplement(seqI, false);

    // Search forward orientation of i against j > i
    const fwdPartners = findCandidatePartners(seqI, i);
    // Search reverse-complement orientation of i against j > i
    const revPartners = findCandidatePartners(rcSeqI, i);

    for (const j of fwdPartners) {
      evaluatePairOrientation(i, seqI, j, reads[j].trimmedSeq, 1);
    }
    for (const j of revPartners) {
      evaluatePairOrientation(i, seqI, j, reverseComplement(reads[j].trimmedSeq, false), -1);
    }
  }

  // Sort highest-scoring overlaps first
  edges.sort(
    (a, b) =>
      b.score - a.score ||
      b.ovLenFrom - a.ovLenFrom ||
      b.identity - a.identity,
  );

  return { edges, containedIn };
}

interface UnitigNode {
  id: number;
  seq: string;
  leftEnd: { readIdx: number; strand: 1 | -1 };
  rightEnd: { readIdx: number; strand: 1 | -1 };
  memberIndices: Set<number>;
}

function flipUnitig(u: UnitigNode): void {
  u.seq = reverseComplement(u.seq, false);
  const oldLeft = u.leftEnd;
  const oldRight = u.rightEnd;
  u.leftEnd = {
    readIdx: oldRight.readIdx,
    strand: oldRight.strand === 1 ? -1 : 1,
  };
  u.rightEnd = {
    readIdx: oldLeft.readIdx,
    strand: oldLeft.strand === 1 ? -1 : 1,
  };
}

function layoutUnitigsGreedy(
  reads: PreprocessedTrace[],
  graph: OverlapGraphResult,
): UnitigNode[] {
  const unitigOfRead = new Map<number, UnitigNode>();
  const activeUnitigs = new Map<number, UnitigNode>();

  for (let i = 0; i < reads.length; i++) {
    if (graph.containedIn.has(i)) continue;
    const node: UnitigNode = {
      id: i,
      seq: reads[i].trimmedSeq,
      leftEnd: { readIdx: i, strand: 1 },
      rightEnd: { readIdx: i, strand: 1 },
      memberIndices: new Set([i]),
    };
    unitigOfRead.set(i, node);
    activeUnitigs.set(i, node);
  }

  for (const edge of graph.edges) {
    if (graph.containedIn.has(edge.fromIdx) || graph.containedIn.has(edge.toIdx)) {
      continue;
    }
    const uA = unitigOfRead.get(edge.fromIdx);
    const uB = unitigOfRead.get(edge.toIdx);
    if (!uA || !uB || uA === uB) continue;

    // Check if fromIdx (on fromStrand) can sit at rightEnd of uA
    const aMatchesRight =
      uA.rightEnd.readIdx === edge.fromIdx && uA.rightEnd.strand === edge.fromStrand;
    const aMatchesLeftFlipped =
      uA.leftEnd.readIdx === edge.fromIdx && uA.leftEnd.strand === (edge.fromStrand === 1 ? -1 : 1);
    if (!aMatchesRight && !aMatchesLeftFlipped) continue;

    // Check if toIdx (on toStrand) can sit at leftEnd of uB
    const bMatchesLeft =
      uB.leftEnd.readIdx === edge.toIdx && uB.leftEnd.strand === edge.toStrand;
    const bMatchesRightFlipped =
      uB.rightEnd.readIdx === edge.toIdx && uB.rightEnd.strand === (edge.toStrand === 1 ? -1 : 1);
    if (!bMatchesLeft && !bMatchesRightFlipped) continue;

    if (aMatchesLeftFlipped) flipUnitig(uA);
    if (bMatchesRightFlipped) flipUnitig(uB);

    // Splice uA + uB suffix past ovLenTo
    const spliceSeq = uA.seq + uB.seq.slice(edge.ovLenTo);
    uA.seq = spliceSeq;
    uA.rightEnd = { ...uB.rightEnd };
    for (const m of uB.memberIndices) {
      uA.memberIndices.add(m);
      unitigOfRead.set(m, uA);
    }
    activeUnitigs.delete(uB.id);
  }

  return Array.from(activeUnitigs.values());
}

/**
 * Align candidate reads onto a unitig backbone (circular-aware if closed), build Phred-weighted
 * polished consensus, and emit AssembledContig.
 */
function polishAndAssembleUnitig(
  backboneSeq: string,
  candidatePreps: PreprocessedTrace[],
  isCircularClosed: boolean,
  circularOverlapBp: number,
  contigId: string,
  contigName: string,
  opts: NormalizedOptions,
): { contig: AssembledContig; placedTraceIndices: Set<number> } {
  const circular = isCircularClosed;
  const minId = Math.min(opts.minOverlapIdentity, opts.minCircularIdentity);
  const index = createReferenceKmerIndex(backboneSeq, circular, backboneSeq.length >= 25 ? 11 : 7);

  const projected: ProjectedRead[] = [];
  const placedTraceIndices = new Set<number>();

  for (const prep of candidatePreps) {
    const aln = alignPairwise(backboneSeq, prep.trimmedSeq, {
      mode: "semi_global",
      autoOrient: true,
      circularReference: circular,
      readName: prep.readName,
      referenceIndex: index,
    });
    const alignedBases = aln.matches + aln.mismatches;
    const minReq = Math.min(opts.minOverlap, prep.trimmedLength);
    if (alignedBases >= minReq && aln.identityPercent >= minId) {
      projected.push(projectAlignmentOntoBackbone(prep, aln, backboneSeq.length, circular));
      placedTraceIndices.add(prep.traceIndex);
    }
  }

  const build = buildContigFromProjectedReads(
    backboneSeq.length,
    projected,
    circular,
    isCircularClosed,
    circularOverlapBp,
    contigId,
    contigName,
    opts,
    false,
  );

  return { contig: build.contig, placedTraceIndices };
}

function assembleDeNovo(
  traces: Ab1TraceData[],
  opts: NormalizedOptions,
  createdAt: string,
): SangerContigReport {
  const { valid, unplaced } = preprocessTraces(traces, opts);

  if (valid.length === 0) {
    return {
      mode: "de_novo",
      createdAt,
      totalTraces: traces.length,
      placedTraces: 0,
      unplacedTraces: unplaced,
      contigs: [],
      primaryContig: null,
      summary: `De novo assembly: 0/${traces.length} traces passed trimming/length filters`,
    };
  }

  const remaining = valid.slice();
  const rawContigs: AssembledContig[] = [];
  let contigIdx = 0;

  // Stage B1: Single-read small-model self-overlap period folding (>1x wrap around small plasmids)
  if (opts.circular !== false) {
    while (remaining.length > 0) {
      let bestFold: {
        prepIdx: number;
        closure: CircularClosureMatch;
        backbone: string;
      } | null = null;

      for (let i = 0; i < remaining.length; i++) {
        const prep = remaining[i];
        const closure = detectCircularClosure(
          prep.trimmedSeq,
          opts.minCircularOverlap,
          opts.minCircularIdentity,
        );
        if (closure) {
          if (
            !bestFold ||
            closure.overlapBp > bestFold.closure.overlapBp ||
            (closure.overlapBp === bestFold.closure.overlapBp &&
              prep.meanQuality > remaining[bestFold.prepIdx].meanQuality)
          ) {
            bestFold = {
              prepIdx: i,
              closure,
              backbone: extractBestPeriodWindow(prep, closure.period),
            };
          }
        }
      }

      if (!bestFold) break;

      contigIdx++;
      const cId = `contig-${contigIdx}`;
      const cName =
        contigIdx === 1 && opts.contigName ? opts.contigName : `Contig ${contigIdx}`;

      const { contig, placedTraceIndices } = polishAndAssembleUnitig(
        bestFold.backbone,
        remaining,
        true,
        bestFold.closure.overlapBp,
        cId,
        cName,
        opts,
      );

      if (contig.reads.length > 0) {
        rawContigs.push(contig);
        // Remove placed reads from remaining pool
        for (let i = remaining.length - 1; i >= 0; i--) {
          if (placedTraceIndices.has(remaining[i].traceIndex)) {
            remaining.splice(i, 1);
          }
        }
      } else {
        // Guard against infinite loop if somehow unplaceable
        remaining.splice(bestFold.prepIdx, 1);
      }
    }
  }

  // Stage B2 & B3: All-vs-all strand-aware OLC layout + circular closure on remaining reads
  if (remaining.length > 0) {
    const graph = buildOverlapGraph(remaining, opts);
    const unitigs = layoutUnitigsGreedy(remaining, graph);

    // Process larger / multi-read unitigs first so shared reads attach to the strongest backbone
    unitigs.sort(
      (a, b) =>
        b.memberIndices.size - a.memberIndices.size || b.seq.length - a.seq.length,
    );

    const assignedGlobal = new Set<number>();

    for (const unitig of unitigs) {
      let backbone = unitig.seq;
      let isCircularClosed = false;
      let circularOverlapBp = 0;

      if (opts.circular !== false) {
        const closure = detectCircularClosure(
          backbone,
          opts.minCircularOverlap,
          opts.minCircularIdentity,
        );
        if (closure) {
          backbone = backbone.slice(0, closure.period);
          isCircularClosed = true;
          circularOverlapBp = closure.overlapBp;
        }
      }

      // Candidate reads: unitig members + contained reads + unassigned reads
      const candidates = remaining.filter((p) => !assignedGlobal.has(p.traceIndex));
      if (candidates.length === 0) continue;

      contigIdx++;
      const cId = `contig-${contigIdx}`;
      const cName =
        contigIdx === 1 && opts.contigName ? opts.contigName : `Contig ${contigIdx}`;

      const { contig, placedTraceIndices } = polishAndAssembleUnitig(
        backbone,
        candidates,
        isCircularClosed,
        circularOverlapBp,
        cId,
        cName,
        opts,
      );

      if (contig.reads.length > 0) {
        rawContigs.push(contig);
        for (const ti of placedTraceIndices) assignedGlobal.add(ti);
      }
    }

    // Any remaining reads not assigned to any unitig go to unplaced
    for (const prep of remaining) {
      if (!assignedGlobal.has(prep.traceIndex)) {
        unplaced.push({
          traceIndex: prep.traceIndex,
          readName: prep.readName,
          fileName: prep.fileName,
          reason: "Failed to align onto any assembled contig",
        });
      }
    }
  }

  // Filter out disconnected 1-read unclosed contaminant singletons when >= 1 multi-read or circular contig exists
  const hasStrongContig = rawContigs.some(
    (c) => c.reads.length >= 2 || c.isCircularClosed,
  );
  const contigs: AssembledContig[] = [];
  for (const c of rawContigs) {
    if (hasStrongContig && c.reads.length === 1 && !c.isCircularClosed) {
      const singleton = c.reads[0];
      unplaced.push({
        traceIndex: singleton.traceIndex,
        readName: singleton.readName,
        fileName: singleton.fileName,
        reason: "No overlap with assembled contig(s) (disconnected singleton trace)",
      });
    } else {
      contigs.push(c);
    }
  }

  // Sort contigs by read count descending, then length descending, then circular closed first
  contigs.sort(
    (a, b) =>
      b.reads.length - a.reads.length ||
      Number(b.isCircularClosed) - Number(a.isCircularClosed) ||
      b.sequence.length - a.sequence.length,
  );

  // Normalize contig IDs and primary name after sorting
  for (let i = 0; i < contigs.length; i++) {
    contigs[i].id = `contig-${i + 1}`;
    if (i === 0 && opts.contigName) {
      contigs[i].name = opts.contigName;
    } else if (/^Contig \d+$/.test(contigs[i].name)) {
      contigs[i].name = `Contig ${i + 1}`;
    }
  }

  const primaryContig = contigs[0] ?? null;
  const placedTraces = contigs.reduce((sum, c) => sum + c.reads.length, 0);

  let referenceComparison: VerificationReport | undefined;
  if (opts.reference && primaryContig) {
    const wpReport = verifyWholePlasmid(
      opts.reference,
      [{ id: primaryContig.name, sequence: primaryContig.sequence }],
      {
        verificationMode: "consensus",
        circularReference: opts.reference.topology === "circular",
      },
    );
    referenceComparison = wpReport;
  }

  const summary = primaryContig
    ? `De novo OLC assembly: ${contigs.length} contig${contigs.length === 1 ? "" : "s"}, primary ${primaryContig.sequence.length.toLocaleString()} bp ${primaryContig.topology}` +
      `${primaryContig.isCircularClosed ? " (closed)" : ""} ` +
      `(${placedTraces}/${traces.length} traces placed, ${primaryContig.meanDepth}x mean depth, Q${primaryContig.meanQuality}, ${primaryContig.conflicts.length} conflicts)`
    : `De novo assembly: 0 contigs assembled (${traces.length} traces)`;

  return {
    mode: "de_novo",
    createdAt,
    totalTraces: traces.length,
    placedTraces,
    unplacedTraces: unplaced,
    contigs,
    primaryContig,
    ...(referenceComparison ? { referenceComparison } : {}),
    summary,
  };
}

/**
 * Assemble Sanger `.ab1` traces into circular or linear contigs using either
 * Reference-Guided Consensus or De Novo Overlap-Layout-Consensus (OLC).
 */
export function assembleSangerContig(
  traces: Ab1TraceData[],
  options: SangerContigOptions = {},
): SangerContigReport {
  const createdAt = new Date().toISOString();
  const requestedMode = options.mode ?? "auto";
  const resolvedMode: "reference_guided" | "de_novo" =
    requestedMode === "auto"
      ? options.reference
        ? "reference_guided"
        : "de_novo"
      : requestedMode;

  if (resolvedMode === "reference_guided" && !options.reference) {
    throw new Error(
      "assembleSangerContig: `options.reference` is required when `mode` is \"reference_guided\"",
    );
  }

  const opts: NormalizedOptions = {
    mode: resolvedMode,
    reference: options.reference,
    errorProbCutoff: options.errorProbCutoff ?? 0.05,
    retrimWithMott: options.retrimWithMott ?? true,
    minTrimmedLength: options.minTrimmedLength ?? 15,
    minOverlap: options.minOverlap ?? 20,
    minOverlapIdentity: options.minOverlapIdentity ?? 85,
    minCircularOverlap: options.minCircularOverlap ?? 25,
    minCircularIdentity: options.minCircularIdentity ?? 90,
    minIdentityToRef: options.minIdentityToRef ?? 70,
    conflictMinQuality: options.conflictMinQuality ?? 20,
    conflictMinMinorFraction: options.conflictMinMinorFraction ?? 0.3,
    circular: options.circular,
    contigName: options.contigName,
  };

  if (resolvedMode === "reference_guided") {
    return assembleReferenceGuided(traces, opts, createdAt);
  }
  return assembleDeNovo(traces, opts, createdAt);
}

// ============================================================================
// contigToConstruct & Circular-Aware Feature Transfer
// ============================================================================

function extractFeatureForwardSequence(ref: Construct, feat: Feature): string {
  const seq = ref.sequence.toUpperCase();
  let out = "";
  for (const seg of feat.segments) {
    out += sliceCircular(seq, seg.start, seg.end, ref.topology);
  }
  return out;
}

function buildFeatureSegments(
  start: number,
  end: number,
  wrapsOrigin: boolean,
  contigLen: number,
): FeatureSegment[] {
  if (!wrapsOrigin) {
    return [{ start, end }];
  }
  const segs: FeatureSegment[] = [];
  if (start < contigLen) segs.push({ start, end: contigLen });
  if (end > 0) segs.push({ start: 0, end });
  return segs;
}

function countNsInSegments(seq: string, segments: FeatureSegment[]): number {
  let nCount = 0;
  for (const seg of segments) {
    for (let p = seg.start; p < seg.end && p < seq.length; p++) {
      if (seq[p] === "N") nCount++;
    }
  }
  return nCount;
}

function isSplicedMultiSegmentFeature(
  feat: Feature,
  refLen: number,
  refCircular: boolean,
): boolean {
  if (feat.segments.length < 2) return false;
  for (let i = 0; i < feat.segments.length - 1; i++) {
    const curr = feat.segments[i];
    const next = feat.segments[i + 1];
    const isContiguous = curr.end === next.start;
    const isOriginWrap = refCircular && curr.end === refLen && next.start === 0;
    if (!isContiguous && !isOriginWrap) {
      return true;
    }
  }
  return false;
}

function mapSegmentSequenceToContig(
  segSeq: string,
  contigSeq: string,
  circular: boolean,
  contigIndex: ReturnType<typeof createReferenceKmerIndex>,
  preferredStrand?: 1 | -1,
): {
  start: number;
  end: number;
  wrapsOrigin: boolean;
  strand: 1 | -1;
  identity: number;
  coverage: number;
  indelGap: number;
} | null {
  const segLen = segSeq.length;
  const contigLen = contigSeq.length;
  if (segLen === 0 || contigLen === 0) return null;

  const searchSpace = circular
    ? contigSeq + contigSeq.slice(0, Math.min(contigLen, segLen - 1))
    : contigSeq;

  const tryExact = (query: string, s: 1 | -1) => {
    const pos = searchSpace.indexOf(query);
    if (pos === -1 || pos >= contigLen) return null;
    const rawEnd = pos + segLen;
    if (circular && rawEnd > contigLen) {
      return {
        start: pos,
        end: mod(rawEnd, contigLen),
        wrapsOrigin: true,
        strand: s,
        identity: 100,
        coverage: 1,
        indelGap: 0,
      };
    }
    return {
      start: pos,
      end: rawEnd,
      wrapsOrigin: false,
      strand: s,
      identity: 100,
      coverage: 1,
      indelGap: 0,
    };
  };

  if (preferredStrand === 1 || preferredStrand === undefined) {
    const fwd = tryExact(segSeq, 1);
    if (fwd) return fwd;
  }
  if (preferredStrand === -1 || preferredStrand === undefined) {
    const rev = tryExact(reverseComplement(segSeq, false), -1);
    if (rev) return rev;
  }

  if (segLen >= 10) {
    const query = preferredStrand === -1 ? reverseComplement(segSeq, false) : segSeq;
    const aln = alignPairwise(contigSeq, query, {
      mode: "semi_global",
      autoOrient: preferredStrand === undefined,
      circularReference: circular,
      referenceIndex: segLen >= 25 ? contigIndex : undefined,
    });
    if (aln.alignedRef.length === 0) return null;
    return {
      start: aln.refStart,
      end: aln.refEnd,
      wrapsOrigin: aln.wrapsOrigin,
      strand: preferredStrand ?? aln.strand,
      identity: aln.identityPercent,
      coverage: (aln.matches + aln.mismatches) / segLen,
      indelGap: aln.insertions + aln.deletions,
    };
  }
  return null;
}

function transferReferenceFeatures(
  contigSeq: string,
  circular: boolean,
  refConstruct: Construct,
  minFeatureIdentity: number,
  minFeatureCoverage: number,
): Feature[] {
  const contigLen = contigSeq.length;
  const refLen = refConstruct.sequence.length;
  if (contigLen === 0 || refLen === 0 || refConstruct.features.length === 0) {
    return [];
  }

  const doubledContig = circular ? contigSeq + contigSeq : contigSeq;
  const contigIndex = createReferenceKmerIndex(contigSeq, circular, 11);
  const usedSignatures = new Set<string>();
  const transferred: Feature[] = [];
  const refSeqUpper = refConstruct.sequence.toUpperCase();
  const refCircular = refConstruct.topology === "circular";

  for (const feat of refConstruct.features) {
    // Handle multi-exon spliced features (e.g. eukaryotic join(...) CDS/mRNA) exon-by-exon
    // so introns between segments do not break contiguous sequence matching.
    if (isSplicedMultiSegmentFeature(feat, refLen, refCircular)) {
      const exonSeqs = feat.segments.map((seg) =>
        sliceCircular(refSeqUpper, seg.start, seg.end, refConstruct.topology),
      );
      if (exonSeqs.some((s) => s.length === 0)) continue;

      const tryTransferOrientation = (orient: 1 | -1) => {
        const mappedSegments: FeatureSegment[] = [];
        let totalLen = 0;
        let weightedId = 0;
        let weightedCov = 0;
        let totalIndels = 0;

        for (const eSeq of exonSeqs) {
          const hit = mapSegmentSequenceToContig(
            eSeq,
            contigSeq,
            circular,
            contigIndex,
            orient,
          );
          if (!hit) return null;
          if (hit.identity < minFeatureIdentity || hit.coverage < minFeatureCoverage) {
            return null;
          }
          const segs = buildFeatureSegments(hit.start, hit.end, hit.wrapsOrigin, contigLen);
          if (segs.length === 0) return null;
          mappedSegments.push(...segs);
          totalLen += eSeq.length;
          weightedId += hit.identity * eSeq.length;
          weightedCov += hit.coverage * eSeq.length;
          totalIndels += hit.indelGap;
        }

        if (totalLen === 0) return null;
        if (weightedId / totalLen < minFeatureIdentity) return null;
        if (weightedCov / totalLen < minFeatureCoverage) return null;
        const maxToleratedIndel = Math.max(9, Math.floor(totalLen * (1 - minFeatureCoverage)));
        if (totalIndels > maxToleratedIndel) return null;

        // On reverse orientation, keep segments in ascending genomic order on linear contigs
        if (orient === -1 && !circular) {
          mappedSegments.sort((a, b) => a.start - b.start);
        }

        const totalSpan = mappedSegments.reduce((s, seg) => s + (seg.end - seg.start), 0);
        if (totalSpan === 0) return null;
        const nCount = countNsInSegments(doubledContig.slice(0, contigLen), mappedSegments);
        if (nCount / totalSpan > 1 - minFeatureCoverage) return null;

        return { segments: mappedSegments, orient };
      };

      const splicedHit = tryTransferOrientation(1) ?? tryTransferOrientation(-1);
      if (!splicedHit) continue;

      const firstStart = splicedHit.segments[0].start;
      usedSignatures.add(`${feat.name}:${feat.type}:${splicedHit.orient}:${firstStart}`);
      const newStrand: Strand =
        feat.strand === 0
          ? 0
          : splicedHit.orient === 1
            ? feat.strand
            : feat.strand === 1
              ? -1
              : 1;

      transferred.push({
        ...feat,
        segments: splicedHit.segments,
        strand: newStrand,
        ...(feat.qualifiers ? { qualifiers: { ...feat.qualifiers } } : {}),
      });
      continue;
    }

    const featSeq = extractFeatureForwardSequence(refConstruct, feat);
    const featLen = featSeq.length;
    if (featLen === 0) continue;

    let matchStart = -1;
    let matchEnd = -1;
    let matchWraps = false;
    let matchStrand: 1 | -1 = 1;
    let matchIdentity = 0;
    let matchCoverage = 0;
    let maxIndelGap = 0;

    // Fast exact match (works for any feature length, including short tags/promoters)
    const searchSpace = circular ? contigSeq + contigSeq.slice(0, Math.min(contigLen, featLen - 1)) : contigSeq;
    const fwdHits: number[] = [];
    let pos = searchSpace.indexOf(featSeq);
    while (pos !== -1) {
      if (pos < contigLen) fwdHits.push(pos);
      pos = searchSpace.indexOf(featSeq, pos + 1);
    }

    const rcFeatSeq = reverseComplement(featSeq, false);
    const revHits: number[] = [];
    pos = searchSpace.indexOf(rcFeatSeq);
    while (pos !== -1) {
      if (pos < contigLen) revHits.push(pos);
      pos = searchSpace.indexOf(rcFeatSeq, pos + 1);
    }

    const pickUnusedHit = (hits: number[], s: 1 | -1): number | null => {
      for (const h of hits) {
        const sig = `${feat.name}:${feat.type}:${s}:${h}`;
        if (!usedSignatures.has(sig)) return h;
      }
      return hits.length > 0 ? hits[0] : null;
    };

    const chosenFwd = pickUnusedHit(fwdHits, 1);
    const chosenRev = pickUnusedHit(revHits, -1);

    if (chosenFwd !== null) {
      matchStart = chosenFwd;
      const rawEnd = chosenFwd + featLen;
      if (circular && rawEnd > contigLen) {
        matchEnd = mod(rawEnd, contigLen);
        matchWraps = true;
      } else {
        matchEnd = rawEnd;
        matchWraps = false;
      }
      matchStrand = 1;
      matchIdentity = 100;
      matchCoverage = 1;
      maxIndelGap = 0;
    } else if (chosenRev !== null) {
      matchStart = chosenRev;
      const rawEnd = chosenRev + featLen;
      if (circular && rawEnd > contigLen) {
        matchEnd = mod(rawEnd, contigLen);
        matchWraps = true;
      } else {
        matchEnd = rawEnd;
        matchWraps = false;
      }
      matchStrand = -1;
      matchIdentity = 100;
      matchCoverage = 1;
      maxIndelGap = 0;
    } else if (featLen >= 10) {
      // Fuzzy circular-aware pairwise alignment fallback for features with SNPs or tiny indels
      const aln = alignPairwise(contigSeq, featSeq, {
        mode: "semi_global",
        autoOrient: true,
        circularReference: circular,
        referenceIndex: featLen >= 25 ? contigIndex : undefined,
      });
      matchStart = aln.refStart;
      matchEnd = aln.refEnd;
      matchWraps = aln.wrapsOrigin;
      matchStrand = aln.strand;
      matchIdentity = aln.identityPercent;
      matchCoverage = (aln.matches + aln.mismatches) / featLen;
      maxIndelGap = aln.insertions + aln.deletions;
    }

    if (matchStart < 0) continue;
    if (matchIdentity < minFeatureIdentity) continue;
    if (matchCoverage < minFeatureCoverage) continue;
    const maxToleratedIndel = Math.max(9, Math.floor(featLen * (1 - minFeatureCoverage)));
    if (maxIndelGap > maxToleratedIndel) continue;

    // Normalize wrap if raw span <= contigLen
    const segments = buildFeatureSegments(matchStart, matchEnd, matchWraps, contigLen);
    if (segments.length === 0) continue;
    const totalSpan = segments.reduce((s, seg) => s + (seg.end - seg.start), 0);
    if (totalSpan === 0) continue;

    // Reject features whose mapped span falls across uncovered 'N' gaps
    const nCount = countNsInSegments(doubledContig.slice(0, contigLen), segments);
    if (nCount / totalSpan > 1 - minFeatureCoverage) continue;

    usedSignatures.add(`${feat.name}:${feat.type}:${matchStrand}:${matchStart}`);
    const newStrand: Strand =
      feat.strand === 0
        ? 0
        : matchStrand === 1
          ? feat.strand
          : feat.strand === 1
            ? -1
            : 1;

    transferred.push({
      ...feat,
      segments,
      strand: newStrand,
      ...(feat.qualifiers ? { qualifiers: { ...feat.qualifiers } } : {}),
    });
  }

  return transferred;
}

function getReadContigPositions(
  read: ContigReadPlacement,
  contigLen: number,
): number[] {
  const positions: number[] = [];
  if (contigLen === 0) return positions;
  if (!read.wrapsOrigin) {
    for (let p = read.contigStart; p < read.contigEnd && p < contigLen; p++) {
      positions.push(p);
    }
  } else {
    for (let p = read.contigStart; p < contigLen; p++) positions.push(p);
    for (let p = 0; p < read.contigEnd && p < contigLen; p++) positions.push(p);
  }
  return positions;
}

function resolveAdjacentReadPos(
  read: ContigReadPlacement,
  positions: readonly number[],
  startIdx: number,
  endIdx = startIdx + 1,
): number {
  for (let i = startIdx; i < endIdx && i < positions.length; i++) {
    const raw = read.rawReadPosByContigPos[positions[i]];
    if (raw !== undefined && raw >= 0) return raw;
  }
  const maxSteps = Math.max(startIdx, positions.length - endIdx);
  for (let d = 1; d <= maxSteps; d++) {
    const nextIdx = endIdx - 1 + d;
    if (nextIdx < positions.length) {
      const nextRaw = read.rawReadPosByContigPos[positions[nextIdx]];
      if (nextRaw !== undefined && nextRaw >= 0) return nextRaw;
    }
    const prevIdx = startIdx - d;
    if (prevIdx >= 0) {
      const prevRaw = read.rawReadPosByContigPos[positions[prevIdx]];
      if (prevRaw !== undefined && prevRaw >= 0) return prevRaw;
    }
  }
  return Math.max(0, read.trimStart);
}

function buildReadVariantsAgainstContig(
  read: ContigReadPlacement,
  contigSeq: string,
  consensusQualities: readonly number[],
  circular: boolean,
): AlignmentVariant[] {
  const len = contigSeq.length;
  if (len === 0) return [];

  const positions = getReadContigPositions(read, len);

  const variants: AlignmentVariant[] = [];
  let vIdx = 0;
  let i = 0;

  while (i < positions.length) {
    const cPos = positions[i];
    const rCh = read.alignedSequence[cPos] ?? "-";
    const cCh = contigSeq[cPos];

    if (cCh === "N" && rCh === "-") {
      i++;
      continue;
    }

    if (rCh === "-") {
      const startIdx = i;
      const startPos = cPos;
      let delSeq = "";
      while (i < positions.length && (read.alignedSequence[positions[i]] ?? "-") === "-") {
        delSeq += contigSeq[positions[i]];
        i++;
      }
      const rawEnd = startPos + delSeq.length;
      const normEnd = circular && rawEnd > len ? mod(rawEnd, len) : rawEnd;
      variants.push({
        id: `${read.readName}-v-${++vIdx}`,
        refPos: startPos,
        refEnd: normEnd,
        readPos: resolveAdjacentReadPos(read, positions, startIdx, i),
        refBase: delSeq,
        readBase: "",
        type: "deletion",
        impact: "non_coding",
        quality: consensusQualities[startPos],
      });
    } else if (rCh !== cCh) {
      const isAmbig = !/^[ACGT]$/.test(rCh) || !/^[ACGT]$/.test(cCh);
      variants.push({
        id: `${read.readName}-v-${++vIdx}`,
        refPos: cPos,
        refEnd: cPos + 1,
        readPos: resolveAdjacentReadPos(read, positions, i),
        refBase: cCh,
        readBase: rCh,
        type: isAmbig ? "ambiguous" : "substitution",
        impact: "non_coding",
        quality: consensusQualities[cPos],
      });
      i++;
    } else {
      i++;
    }
  }

  return variants;
}

/**
 * Convert an assembled Sanger contig into a canonical pStash `Construct`, with optional
 * circular-rotation-aware feature transfer (`transferFeaturesFrom`) and variant annotation.
 */
export function contigToConstruct(
  contig: AssembledContig,
  options: ContigToConstructOptions = {},
): Construct {
  const createdAt = options.createdAt ?? new Date().toISOString();
  const contigSeq = contig.sequence.toUpperCase();
  const circular = contig.topology === "circular";
  const minFeatureIdentity = options.minFeatureIdentity ?? 90;
  const minFeatureCoverage = options.minFeatureCoverage ?? 0.9;

  const features = options.transferFeaturesFrom
    ? transferReferenceFeatures(
        contigSeq,
        circular,
        options.transferFeaturesFrom,
        minFeatureIdentity,
        minFeatureCoverage,
      )
    : [];

  const summaryNote =
    `Sanger ${contig.topology} assembly (${contigSeq.length.toLocaleString()} bp` +
    `${contig.isCircularClosed ? ", circular closed" : ""}): ` +
    `${contig.reads.length} reads, ${contig.meanDepth}x mean depth, Q${contig.meanQuality}, ` +
    `${contig.conflicts.length} conflict${contig.conflicts.length === 1 ? "" : "s"}, ` +
    `${contig.gaps.length} gap${contig.gaps.length === 1 ? "" : "s"}`;

  const description = options.description
    ? `${options.description}\n${summaryNote}`
    : summaryNote;

  const baseConstruct: Construct = {
    schemaVersion: "1.0.0",
    id: options.id ?? contig.id,
    name: options.name ?? contig.name,
    description,
    topology: contig.topology,
    moleculeType: "dsDNA",
    sequence: contigSeq,
    features,
    primers: [],
    history: [
      {
        id: `hist-${contig.id}`,
        timestamp: createdAt,
        operation: "create",
        summary: summaryNote,
        parentIds: options.transferFeaturesFrom ? [options.transferFeaturesFrom.id] : [],
        notes: summaryNote,
      },
    ],
    alignments: [],
    metadata: {
      createdAt,
      updatedAt: createdAt,
      sourceFormat: "pstash",
      methylation: { dam: false, dcm: false, cpg: false },
      tags: ["sanger-contig", contig.topology],
    },
  };

  // Optional reference-base mapping onto contig coordinates if options.reference is provided
  let refBaseByContigPos: string[] | null = null;
  let refDeletionsAtContigPos: Map<number, string> | null = null;
  if (options.reference && options.reference.sequence.length > 0 && contigSeq.length > 0) {
    const refSeq = normalizeDna(options.reference.sequence);
    const refCircular = options.reference.topology === "circular";
    const aln = alignPairwise(refSeq, contigSeq, {
      mode: "semi_global",
      autoOrient: true,
      circularReference: refCircular,
    });
    if (aln.alignedRead.length > 0 && aln.identityPercent >= 65) {
      refBaseByContigPos = new Array<string>(contigSeq.length).fill("");
      refDeletionsAtContigPos = new Map<number, string>();
      let qPos = aln.readStart;
      let k = 0;
      while (k < aln.alignedRead.length) {
        const rCh = aln.alignedRef[k];
        const cCh = aln.alignedRead[k];
        if (cCh !== "-") {
          const cIdx = aln.strand === 1 ? qPos : contigSeq.length - 1 - qPos;
          const mappedRefBase =
            rCh === "-" ? "-" : aln.strand === 1 ? rCh : complement(rCh, false);
          if (cIdx >= 0 && cIdx < contigSeq.length) {
            refBaseByContigPos[cIdx] = mappedRefBase;
          }
          qPos++;
          k++;
        } else {
          let delSeq = "";
          while (k < aln.alignedRead.length && aln.alignedRead[k] === "-") {
            const refBase = aln.alignedRef[k];
            if (refBase !== "-") {
              delSeq += aln.strand === 1 ? refBase : complement(refBase, false);
            }
            k++;
          }
          if (delSeq.length > 0) {
            if (aln.strand === -1) {
              delSeq = delSeq.split("").reverse().join("");
            }
            const junctionPos = aln.strand === 1 ? qPos : contigSeq.length - qPos;
            if (junctionPos >= 0 && junctionPos <= contigSeq.length) {
              const prev = refDeletionsAtContigPos.get(junctionPos) ?? "";
              refDeletionsAtContigPos.set(junctionPos, prev + delSeq);
            }
          }
        }
      }
    }
  }

  const codingFeatures = indexCodingFeatures(baseConstruct);
  const alignments: AlignmentRecord[] = contig.reads.map((r, idx) => {
    let rawVars: AlignmentVariant[];
    if (refBaseByContigPos) {
      rawVars = [];
      let vIdx = 0;
      const positions = getReadContigPositions(r, contigSeq.length);
      let i = 0;

      while (i < positions.length) {
        const c = positions[i];

        // 1. Check reference bases deleted in contig immediately before `c` (when `r` spans the junction)
        if (i > 0 && refDeletionsAtContigPos) {
          const prevC = positions[i - 1];
          const prevCovered = !(contigSeq[prevC] === "N" && (r.alignedSequence[prevC] ?? "-") === "-");
          const currCovered = !(contigSeq[c] === "N" && (r.alignedSequence[c] ?? "-") === "-");
          const spansJunction =
            (prevC === c - 1 || (circular && c === 0 && prevC === contigSeq.length - 1)) &&
            prevCovered &&
            currCovered;
          if (spansJunction) {
            const refDelSeq =
              refDeletionsAtContigPos.get(c) ??
              (circular && c === 0 ? refDeletionsAtContigPos.get(contigSeq.length) : undefined);
            if (refDelSeq) {
              rawVars.push({
                id: `${r.readName}-refv-${++vIdx}`,
                refPos: c,
                refEnd: c,
                readPos: resolveAdjacentReadPos(r, positions, i),
                refBase: refDelSeq,
                readBase: "",
                type: "deletion",
                impact: "non_coding",
                quality: contig.consensusQualities[c],
              });
            }
          }
        }

        const rCh = r.alignedSequence[c] ?? "-";
        const refCh = refBaseByContigPos[c];

        if (!refCh) {
          i++;
          continue;
        }

        if (contigSeq[c] === "N" && rCh === "-") {
          i++;
          continue;
        }

        if (refCh === "-") {
          // Read-vs-reference insertion run across contig positions lacking a reference base
          const startIdx = i;
          const startPos = c;
          let insSeq = "";
          let insReadPos = -1;
          while (i < positions.length && refBaseByContigPos[positions[i]] === "-") {
            const p = positions[i];
            const b = r.alignedSequence[p] ?? "-";
            if (b !== "-") {
              if (insReadPos < 0) {
                const rawP = r.rawReadPosByContigPos[p];
                if (rawP !== undefined && rawP >= 0) insReadPos = rawP;
              }
              insSeq += b;
            }
            i++;
          }
          if (insSeq.length > 0) {
            rawVars.push({
              id: `${r.readName}-refv-${++vIdx}`,
              refPos: startPos,
              refEnd: startPos,
              readPos:
                insReadPos >= 0
                  ? insReadPos
                  : resolveAdjacentReadPos(r, positions, startIdx, i),
              refBase: "",
              readBase: insSeq,
              type: "insertion",
              impact: "non_coding",
              quality: contig.consensusQualities[startPos],
            });
          }
        } else if (rCh === "-") {
          // Read deletion relative to reference (coalesce consecutive deleted reference bases)
          const startIdx = i;
          const startPos = c;
          let delSeq = "";
          while (
            i < positions.length &&
            (r.alignedSequence[positions[i]] ?? "-") === "-" &&
            contigSeq[positions[i]] !== "N" &&
            Boolean(refBaseByContigPos[positions[i]]) &&
            refBaseByContigPos[positions[i]] !== "-"
          ) {
            delSeq += refBaseByContigPos[positions[i]];
            i++;
          }
          if (delSeq.length > 0) {
            const rawEnd = startPos + delSeq.length;
            const normEnd =
              circular && rawEnd > contigSeq.length
                ? mod(rawEnd, contigSeq.length)
                : rawEnd;
            rawVars.push({
              id: `${r.readName}-refv-${++vIdx}`,
              refPos: startPos,
              refEnd: normEnd,
              readPos: resolveAdjacentReadPos(r, positions, startIdx, i),
              refBase: delSeq,
              readBase: "",
              type: "deletion",
              impact: "non_coding",
              quality: contig.consensusQualities[startPos],
            });
          }
        } else if (rCh !== refCh) {
          const isAmbig = !/^[ACGT]$/.test(rCh) || !/^[ACGT]$/.test(refCh);
          rawVars.push({
            id: `${r.readName}-refv-${++vIdx}`,
            refPos: c,
            refEnd: c + 1,
            readPos: resolveAdjacentReadPos(r, positions, i),
            refBase: refCh,
            readBase: rCh,
            type: isAmbig ? "ambiguous" : "substitution",
            impact: "non_coding",
            quality: contig.consensusQualities[c],
          });
          i++;
        } else {
          i++;
        }
      }
    } else {
      rawVars = buildReadVariantsAgainstContig(
        r,
        contigSeq,
        contig.consensusQualities,
        circular,
      );
    }

    const classified =
      codingFeatures.length > 0
        ? classifyVariants(baseConstruct, rawVars, codingFeatures)
        : rawVars;

    return {
      id: `aln-contig-${idx + 1}`,
      readName: r.readName,
      readFormat: "ab1",
      strand: r.strand,
      refStart: r.contigStart,
      refEnd: r.contigEnd,
      wrapsOrigin: r.wrapsOrigin,
      alignedLength: r.trimmedLength,
      identityPercent: r.identityToConsensus,
      meanQuality: r.meanQuality,
      variants: classified,
      passed: classified.length === 0,
      sourceFile: r.fileName,
      createdAt,
    };
  });

  baseConstruct.alignments = alignments;
  return baseConstruct;
}
