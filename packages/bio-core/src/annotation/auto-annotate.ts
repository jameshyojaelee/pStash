/**
 * Fast circular-aware k-mer seed & extend plasmid auto-annotation engine.
 *
 * Matches a Construct against `COMMON_FEATURES` from `@pstash/bio-data` plus
 * optional user custom feature libraries:
 * - Fast k-mer seed indexing (default k=12, adaptive k=6/8 for short promoters/tags)
 * - Circular wrap-around extension & verification
 * - >= 95% identity fuzzy matching (substitutions, 1-2 bp indels, and partial promoters)
 * - Non-redundant overlap resolution preserving nested features (e.g. MCS inside lacZ-alpha,
 *   6xHis inside 6xHis-eGFP) while eliminating duplicate hits of the same feature/origin
 */

import {
  COMMON_FEATURES,
  PROTEIN_FEATURE_TEMPLATES,
  type ProteinFeatureTemplate,
} from "@pstash/bio-data";
import type { Construct, Feature, FeatureSegment, FeatureType, Strand } from "../types/construct";
import { normalizeSequence, reverseComplement } from "../sequence/iupac";
import { translateDna } from "../sequence/translation";
import { mergeFeaturePacks, type FeaturePack } from "./feature-pack";

export interface FeatureTemplate {
  id: string;
  name: string;
  type: FeatureType;
  sequence: string;
  color: string;
  aliases?: readonly string[];
  description?: string;
  strand?: Strand;
}

export interface AutoAnnotateOptions {
  /** Feature library to search against (defaults to `COMMON_FEATURES` from `@pstash/bio-data`). */
  featureLibrary?: readonly FeatureTemplate[];
  /** Additional user custom features searched alongside `featureLibrary`. */
  customFeatures?: readonly FeatureTemplate[];
  /** Optional external `.cgpack` feature packs merged into both DNA and protein searches. */
  featurePacks?: readonly FeaturePack[];
  /** Enable codon-agnostic 6-frame translated protein matching (default: true). */
  enableProteinSearch?: boolean;
  /** Optional protein feature library (defaults to `PROTEIN_FEATURE_TEMPLATES`). */
  proteinLibrary?: readonly ProteinFeatureTemplate[];
  /** Minimum sequence identity fraction in (0, 1] (default: 0.95). */
  minIdentity?: number;
  /** Minimum amino-acid identity fraction for 6-frame protein search (default: 0.90). */
  minProteinIdentity?: number;
  /** Minimum coverage of the template feature sequence in (0, 1] (default: 0.85). */
  minCoverage?: number;
  /** Primary k-mer seed size for features >= 36 bp (default: 12). */
  kmerSize?: number;
  /** Keep existing annotations on the construct and avoid duplicating them (default: true). */
  preserveExisting?: boolean;
  /** Reciprocal overlap threshold for deduplicating competing features at the same locus (default: 0.8). */
  maxDuplicateOverlap?: number;
}

export interface AnnotationHit {
  templateId: string;
  name: string;
  type: FeatureType;
  color: string;
  strand: 1 | -1;
  segments: FeatureSegment[];
  start: number;
  end: number;
  matchedLength: number;
  templateLength: number;
  identity: number;
  coverage: number;
  mismatches: number;
  wrapsOrigin: boolean;
  matchMode?: "dna" | "protein_6frame";
  isPartial?: boolean;
  sourceDb?: string;
  accession?: string;
  aliases?: readonly string[];
  description?: string;
}

export interface AutoAnnotateResult {
  construct: Construct;
  newFeatures: Feature[];
  hits: AnnotationHit[];
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function normalizeLabel(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function buildKmerIndex(seq: string, k: number, maxStart: number): Map<string, number[]> {
  const index = new Map<string, number[]>();
  const limit = Math.min(maxStart, seq.length - k + 1);
  for (let i = 0; i < limit; i++) {
    const kmer = seq.slice(i, i + k);
    let bucket = index.get(kmer);
    if (!bucket) {
      bucket = [];
      index.set(kmer, bucket);
    }
    bucket.push(i);
  }
  return index;
}

function expandSegments(segments: readonly FeatureSegment[], len: number): FeatureSegment[] {
  const out: FeatureSegment[] = [];
  for (const s of segments) {
    if (s.start <= s.end) {
      if (s.end > s.start) out.push({ start: s.start, end: s.end });
    } else {
      if (s.start < len) out.push({ start: s.start, end: len });
      if (s.end > 0) out.push({ start: 0, end: s.end });
    }
  }
  return out;
}

function totalSegmentLength(segments: readonly FeatureSegment[]): number {
  let total = 0;
  for (const s of segments) {
    total += Math.max(0, s.end - s.start);
  }
  return total;
}

function computeOverlapBp(a: readonly FeatureSegment[], b: readonly FeatureSegment[]): number {
  let overlap = 0;
  for (const sa of a) {
    for (const sb of b) {
      const start = Math.max(sa.start, sb.start);
      const end = Math.min(sa.end, sb.end);
      if (end > start) overlap += end - start;
    }
  }
  return overlap;
}

function toForwardSegments(
  strandStart: number,
  matchLen: number,
  len: number,
  strand: 1 | -1,
): { start: number; end: number; wrapsOrigin: boolean; segments: FeatureSegment[] } {
  let fwdStart: number;
  let fwdEnd: number;
  let wrapsOrigin: boolean;

  if (strand === 1) {
    fwdStart = mod(strandStart, len);
    wrapsOrigin = fwdStart + matchLen > len;
    fwdEnd = wrapsOrigin ? mod(fwdStart + matchLen, len) : fwdStart + matchLen;
  } else {
    const rcEnd = strandStart + matchLen;
    fwdStart = mod(len - rcEnd, len);
    wrapsOrigin = fwdStart + matchLen > len;
    fwdEnd = wrapsOrigin ? mod(fwdStart + matchLen, len) : len - mod(strandStart, len);
  }

  const segments: FeatureSegment[] = wrapsOrigin
    ? [
        { start: fwdStart, end: len },
        { start: 0, end: fwdEnd },
      ]
    : [{ start: fwdStart, end: fwdEnd }];

  return { start: fwdStart, end: fwdEnd, wrapsOrigin, segments };
}

/**
 * Evaluate an ungapped alignment at diagonal `diag` (query[0] aligned to target[diag]),
 * supporting full-length and trimmed partial extension (for partial promoters/features).
 */
function verifyUngappedDiagonal(
  refSeq: string,
  targetSeq: string,
  diag: number,
  origLen: number,
  isCircular: boolean,
  minIdentity: number,
  minCoverage: number,
): {
  targetStart: number;
  matchLen: number;
  identity: number;
  coverage: number;
  mismatches: number;
} | null {
  const rLen = refSeq.length;
  const maxTargetLen = targetSeq.length;

  // Clip query bounds that fall within valid target coordinates
  let qStart = 0;
  let qEnd = rLen;
  if (diag < 0) {
    if (isCircular) {
      // Shift diagonal into [0, origLen) on circular doubled sequence
      diag += origLen;
    } else {
      qStart = -diag;
    }
  }
  if (diag + qEnd > maxTargetLen) {
    qEnd = maxTargetLen - diag;
  }
  if (qEnd - qStart <= 0) return null;

  const spanLen = qEnd - qStart;
  if (spanLen / rLen < minCoverage) return null;

  // Fast full-span mismatch count
  let matches = 0;
  for (let i = qStart; i < qEnd; i++) {
    if (refSeq[i] === targetSeq[diag + i]) matches++;
  }
  const fullIdentity = matches / spanLen;
  const fullCoverage = spanLen / rLen;

  if (fullIdentity >= minIdentity && fullCoverage >= minCoverage) {
    return {
      targetStart: diag + qStart,
      matchLen: spanLen,
      identity: fullIdentity,
      coverage: fullCoverage,
      mismatches: spanLen - matches,
    };
  }

  // Try end-trimmed partial extension (handles partial promoters/features with divergent flanks)
  const minSubLen = Math.max(Math.ceil(rLen * minCoverage), Math.min(rLen, 16));
  if (spanLen < minSubLen) return null;

  // Compute best-scoring subarray using match (+1) / mismatch (-4) Kadane-style scan
  let bestScore = -Infinity;
  let bestL = qStart;
  let bestR = qStart;
  let curScore = 0;
  let curL = qStart;

  for (let i = qStart; i < qEnd; i++) {
    const score = refSeq[i] === targetSeq[diag + i] ? 1 : -4;
    if (curScore + score < score) {
      curScore = score;
      curL = i;
    } else {
      curScore += score;
    }
    if (curScore > bestScore) {
      bestScore = curScore;
      bestL = curL;
      bestR = i + 1;
    }
  }

  const trimmedLen = bestR - bestL;
  if (trimmedLen < minSubLen) return null;

  let trimMatches = 0;
  for (let i = bestL; i < bestR; i++) {
    if (refSeq[i] === targetSeq[diag + i]) trimMatches++;
  }
  const trimIdentity = trimMatches / trimmedLen;
  const trimCoverage = trimmedLen / rLen;
  if (trimIdentity >= minIdentity && trimCoverage >= minCoverage) {
    return {
      targetStart: diag + bestL,
      matchLen: trimmedLen,
      identity: trimIdentity,
      coverage: trimCoverage,
      mismatches: trimmedLen - trimMatches,
    };
  }

  return null;
}

/**
 * Banded edit-distance check (bandwidth +/-3) for detecting 1-2 bp indels inside a feature.
 */
function verifyBandedIndel(
  refSeq: string,
  targetSeq: string,
  startPos: number,
  origLen: number,
  isCircular: boolean,
  minIdentity: number,
): {
  targetStart: number;
  matchLen: number;
  identity: number;
  coverage: number;
  mismatches: number;
} | null {
  const rLen = refSeq.length;
  if (rLen < 20) return null;

  // Decouple indel bandwidth (+/-4 bp) from total allowed edit distance so long features
  // with 1-bp indel + several SNPs (e.g. 99.4% identity) are not dropped by a hard 4-edit cap.
  const maxEdits = Math.floor(rLen * (1 - minIdentity));
  if (maxEdits < 1) return null;
  const band = Math.min(4, maxEdits);

  let tStart = startPos;
  if (tStart < 0) {
    if (isCircular) tStart += origLen;
    else return null;
  }
  const windowLen = Math.min(targetSeq.length - tStart, rLen + band);
  if (windowLen < rLen - band) return null;

  const targetSub = targetSeq.slice(tStart, tStart + windowLen);
  const INF = 1e9;

  // Classic banded Levenshtein DP finding minimal edit distance of full refSeq against any prefix of targetSub
  let prev = new Int32Array(windowLen + 1).fill(INF);
  let curr = new Int32Array(windowLen + 1).fill(INF);
  for (let j = 0; j <= Math.min(band, windowLen); j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= rLen; i++) {
    curr.fill(INF);
    const jMin = Math.max(0, i - band);
    const jMax = Math.min(windowLen, i + band);
    if (jMin === 0) curr[0] = i;

    const rCh = refSeq[i - 1];
    for (let j = Math.max(1, jMin); j <= jMax; j++) {
      const subCost = prev[j - 1] + (rCh === targetSub[j - 1] ? 0 : 1);
      const delCost = prev[j] + 1;
      const insCost = curr[j - 1] + 1;
      curr[j] = Math.min(subCost, delCost, insCost);
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  let bestEdits = INF;
  let bestEndJ = rLen;
  const endMin = Math.max(1, rLen - band);
  const endMax = Math.min(windowLen, rLen + band);
  for (let j = endMin; j <= endMax; j++) {
    if (prev[j] < bestEdits) {
      bestEdits = prev[j];
      bestEndJ = j;
    }
  }

  if (bestEdits > maxEdits) return null;
  const alignedLen = Math.max(rLen, bestEndJ);
  const identity = (alignedLen - bestEdits) / alignedLen;
  if (identity < minIdentity) return null;

  return {
    targetStart: tStart,
    matchLen: bestEndJ,
    identity,
    coverage: 1.0,
    mismatches: bestEdits,
  };
}

function isSameFeatureIdentity(
  nameA: string,
  aliasesA: readonly string[] | undefined,
  nameB: string,
  aliasesB: readonly string[] | undefined,
): boolean {
  const setA = new Set<string>([normalizeLabel(nameA), ...(aliasesA ?? []).map(normalizeLabel)]);
  const listB = [normalizeLabel(nameB), ...(aliasesB ?? []).map(normalizeLabel)];
  for (const key of listB) {
    if (key.length > 0 && setA.has(key)) return true;
  }
  return false;
}

/**
 * Auto-annotate a Construct by scanning against `COMMON_FEATURES` (plus optional custom features)
 * using fast k-mer seed indexing and circular-aware fuzzy extension.
 */
export function autoAnnotateConstruct(
  construct: Construct,
  options: AutoAnnotateOptions = {},
): AutoAnnotateResult {
  const {
    featureLibrary = COMMON_FEATURES as readonly FeatureTemplate[],
    customFeatures = [],
    featurePacks = [],
    enableProteinSearch = true,
    proteinLibrary = PROTEIN_FEATURE_TEMPLATES,
    minIdentity = 0.95,
    minProteinIdentity = 0.9,
    minCoverage = 0.85,
    kmerSize = 12,
    preserveExisting = true,
    maxDuplicateOverlap = 0.8,
  } = options;

  const seq = normalizeSequence(construct.sequence, "dsDNA");
  const len = seq.length;
  if (len === 0) {
    return { construct: { ...construct }, newFeatures: [], hits: [] };
  }

  const isCircular = construct.topology === "circular";
  const mergedPacks = featurePacks.length > 0 ? mergeFeaturePacks(featurePacks) : null;
  const library: FeatureTemplate[] = [
    ...featureLibrary,
    ...customFeatures,
    ...(mergedPacks?.dnaFeatures ?? []),
  ];
  const combinedProteins: ProteinFeatureTemplate[] = enableProteinSearch
    ? [...proteinLibrary, ...(mergedPacks?.proteinFeatures ?? [])]
    : [];
  if (library.length === 0 && combinedProteins.length === 0) {
    return { construct: { ...construct }, newFeatures: [], hits: [] };
  }

  const rcSeq = reverseComplement(seq, false);
  const targetFwd = isCircular ? seq + seq : seq;
  const targetRev = isCircular ? rcSeq + rcSeq : rcSeq;

  // Build primary k-mer index (k=12) and short-feature k-mer index (k=6) for full sensitivity on short promoters/tags.
  // Indexing starts in [0, len) covers every circular wrap-around k-mer exactly once without double-voting [0, 500).
  const kLong = Math.max(8, kmerSize);
  const kShort = 6;
  const maxIndexStart = len;

  const fwdLongIdx = buildKmerIndex(targetFwd, kLong, maxIndexStart);
  const revLongIdx = buildKmerIndex(targetRev, kLong, maxIndexStart);
  const fwdShortIdx = buildKmerIndex(targetFwd, kShort, maxIndexStart);
  const revShortIdx = buildKmerIndex(targetRev, kShort, maxIndexStart);

  const rawHits: AnnotationHit[] = [];

  for (const tmpl of library) {
    const refSeq = normalizeSequence(tmpl.sequence, "dsDNA");
    const rLen = refSeq.length;
    if (rLen === 0 || rLen > len) continue;

    // Very short features (< 10 bp, e.g. 6-bp RBS) require exact matching to avoid random false positives
    const effectiveMinId = rLen < 10 ? 1.0 : minIdentity;
    const effectiveMinCov = rLen < 12 ? 1.0 : minCoverage;

    const scanStrand = (
      strandVal: 1 | -1,
      targetStr: string,
      longIdx: Map<string, number[]>,
      shortIdx: Map<string, number[]>,
    ) => {
      if (rLen < kShort) {
        // Direct exact scan for tiny motifs (< 6 bp)
        let pos = targetStr.indexOf(refSeq, 0);
        const maxStart = isCircular ? len : len - rLen + 1;
        while (pos !== -1 && pos < maxStart) {
          const geom = toForwardSegments(pos, rLen, len, strandVal);
          rawHits.push({
            templateId: tmpl.id,
            name: tmpl.name,
            type: tmpl.type,
            color: tmpl.color,
            strand: strandVal,
            segments: geom.segments,
            start: geom.start,
            end: geom.end,
            matchedLength: rLen,
            templateLength: rLen,
            identity: 1,
            coverage: 1,
            mismatches: 0,
            wrapsOrigin: geom.wrapsOrigin,
            aliases: tmpl.aliases,
            description: tmpl.description,
          });
          pos = targetStr.indexOf(refSeq, pos + 1);
        }
        return;
      }

      // Choose index & seed sampling strategy based on feature length
      const useLong = rLen >= kLong * 3;
      const seedK = useLong ? kLong : kShort;
      const idxMap = useLong ? longIdx : shortIdx;

      // Sample seeds across the template (pigeonhole-complete for 1-2 bp mutations)
      const seedOffsets: number[] = [];
      if (rLen <= seedK * 4) {
        const step = Math.max(1, Math.floor((rLen - seedK) / 3));
        for (let off = 0; off + seedK <= rLen; off += step) {
          seedOffsets.push(off);
        }
        if (seedOffsets[seedOffsets.length - 1] !== rLen - seedK) {
          seedOffsets.push(rLen - seedK);
        }
      } else {
        // Up to 24 evenly spaced seeds across longer CDS/origins
        const numSeeds = Math.min(24, Math.max(6, Math.floor(rLen / seedK)));
        const step = Math.max(1, Math.floor((rLen - seedK) / (numSeeds - 1)));
        for (let off = 0; off + seedK <= rLen; off += step) {
          seedOffsets.push(off);
        }
      }

      // Collect candidate diagonals with hit counts
      const diagVotes = new Map<number, number>();
      for (const off of seedOffsets) {
        const kmer = refSeq.slice(off, off + seedK);
        const hits = idxMap.get(kmer);
        if (!hits) continue;
        for (const tPos of hits) {
          const rawDiag = tPos - off;
          if (!isCircular && (rawDiag < -Math.floor(rLen * (1 - effectiveMinCov)) || rawDiag >= len)) {
            continue;
          }
          const canonDiag = isCircular ? mod(rawDiag, len) : rawDiag;
          diagVotes.set(canonDiag, (diagVotes.get(canonDiag) ?? 0) + 1);
        }
      }

      if (diagVotes.size === 0) return;

      // Evaluate top candidate diagonals (and check banded indel fallback when seeds cluster across +/-2 bp diagonals)
      const checkedStarts = new Set<number>();
      const sortedDiags = [...diagVotes.entries()].sort((a, b) => b[1] - a[1]);

      for (const [diag, votes] of sortedDiags) {
        // Skip very weak single-seed noise on long features if multiple seeds exist
        if (useLong && seedOffsets.length >= 8 && votes < 2) continue;

        const normStart = isCircular ? mod(diag, len) : Math.max(0, diag);
        if (checkedStarts.has(normStart)) continue;

        let verified = verifyUngappedDiagonal(
          refSeq,
          targetStr,
          diag,
          len,
          isCircular,
          effectiveMinId,
          effectiveMinCov,
        );

        // When ungapped alignment fails OR is imperfect (e.g. a 1-2 bp tail indel truncated coverage
        // or accumulated frameshift mismatches), also evaluate banded indel alignment and keep the better fit.
        if (rLen >= 20 && (!verified || verified.mismatches > 0 || verified.coverage < 1.0)) {
          const banded = verifyBandedIndel(refSeq, targetStr, diag, len, isCircular, effectiveMinId);
          if (
            banded &&
            (!verified ||
              banded.identity * banded.coverage > verified.identity * verified.coverage + 1e-4 ||
              (Math.abs(banded.identity * banded.coverage - verified.identity * verified.coverage) <= 1e-4 &&
                banded.mismatches < verified.mismatches))
          ) {
            verified = banded;
          }
        }

        if (!verified) continue;

        const canonicalTargetStart = isCircular
          ? mod(verified.targetStart, len)
          : verified.targetStart;
        if (canonicalTargetStart >= len) continue;
        if (checkedStarts.has(canonicalTargetStart)) continue;
        checkedStarts.add(canonicalTargetStart);

        const geom = toForwardSegments(canonicalTargetStart, verified.matchLen, len, strandVal);
        rawHits.push({
          templateId: tmpl.id,
          name: tmpl.name,
          type: tmpl.type,
          color: tmpl.color,
          strand: strandVal,
          segments: geom.segments,
          start: geom.start,
          end: geom.end,
          matchedLength: verified.matchLen,
          templateLength: rLen,
          identity: Number(verified.identity.toFixed(4)),
          coverage: Number(verified.coverage.toFixed(4)),
          mismatches: verified.mismatches,
          wrapsOrigin: geom.wrapsOrigin,
          aliases: tmpl.aliases,
          description: tmpl.description,
        });
      }
    };

    scanStrand(1, targetFwd, fwdLongIdx, fwdShortIdx);
    scanStrand(-1, targetRev, revLongIdx, revShortIdx);
  }

  // Codon-agnostic 6-frame translated protein seed-and-extend (catches codon-optimized CDSs & tags)
  if (enableProteinSearch && combinedProteins.length > 0 && len >= 18) {
    const kProt = 5;
    const frameTranslations: Array<{
      strand: 1 | -1;
      frameOffset: number;
      aa: string;
      aaIdx: Map<string, number[]>;
      maxAaStart: number;
    }> = [];

    for (const strandVal of [1, -1] as const) {
      const targetStr = strandVal === 1 ? targetFwd : targetRev;
      for (let f = 0; f < 3; f++) {
        const sliced = targetStr.slice(f);
        const aa = translateDna(sliced, { frame: 0 });
        const maxAaStart = isCircular ? Math.ceil((len - f) / 3) : aa.length;
        // On circular plasmids, index all 5-mers across the doubled translation so CDSs
        // starting near the end of copy 1 (within ~15 bp of index 0) still get full seed votes.
        const aaIdx = buildKmerIndex(aa, kProt, aa.length);
        frameTranslations.push({
          strand: strandVal,
          frameOffset: f,
          aa,
          aaIdx,
          maxAaStart,
        });
      }
    }

    for (const ptmpl of combinedProteins) {
      const refAa = ptmpl.aminoAcidSequence.toUpperCase().replace(/[^ACDEFGHIKLMNPQRSTVWY]/g, "");
      const pLen = refAa.length;
      if (pLen < 6 || pLen * 3 > len) continue;
      const effMinId = pLen < 12 ? 1.0 : minProteinIdentity;
      const effMinCov = pLen < 15 ? 1.0 : minCoverage;

      const step = Math.max(1, Math.min(4, Math.floor(pLen / 8)));
      const seedOffsets: number[] = [];
      for (let off = 0; off + kProt <= pLen; off += step) {
        seedOffsets.push(off);
      }
      if (seedOffsets.length === 0) continue;

      for (const ft of frameTranslations) {
        const diagVotes = new Map<number, number>();
        for (const off of seedOffsets) {
          const seed = refAa.slice(off, off + kProt);
          const hits = ft.aaIdx.get(seed);
          if (!hits) continue;
          for (const aPos of hits) {
            const diag = aPos - off;
            if (diag < 0 || diag >= ft.maxAaStart) continue;
            diagVotes.set(diag, (diagVotes.get(diag) ?? 0) + 1);
          }
        }
        if (diagVotes.size === 0) continue;

        const checkedDiags = new Set<number>();
        const sorted = [...diagVotes.entries()].sort((a, b) => b[1] - a[1]);
        for (const [diag, votes] of sorted) {
          if (pLen >= 30 && seedOffsets.length >= 6 && votes < 2) continue;
          if (checkedDiags.has(diag)) continue;
          checkedDiags.add(diag);

          if (diag + pLen > ft.aa.length) continue;
          let matches = 0;
          let internalStops = 0;
          for (let i = 0; i < pLen; i++) {
            const c = ft.aa[diag + i];
            if (c === "*" && i < pLen - 1) internalStops++;
            if (c === refAa[i]) matches++;
          }
          if (internalStops > 0) continue;
          const id = matches / pLen;
          if (id < effMinId) continue;
          const cov = 1.0;
          if (cov < effMinCov) continue;

          const bpStartOnStrand = ft.frameOffset + diag * 3;
          let bpLen = pLen * 3;
          const canonStart = isCircular ? mod(bpStartOnStrand, len) : bpStartOnStrand;
          if (!isCircular && canonStart + bpLen > len) continue;
          // Extend by +3 bp when immediately followed by a terminal stop codon so CDS boundaries match DNA annotations
          const hasTerminalStop =
            diag + pLen < ft.aa.length &&
            ft.aa[diag + pLen] === "*" &&
            bpLen + 3 <= len &&
            (isCircular || canonStart + bpLen + 3 <= len);
          if (hasTerminalStop) {
            bpLen += 3;
          }
          const geom = toForwardSegments(canonStart, bpLen, len, ft.strand);

          rawHits.push({
            templateId: ptmpl.id,
            name: ptmpl.name,
            type: ptmpl.type,
            color: ptmpl.color,
            strand: ft.strand,
            segments: geom.segments,
            start: geom.start,
            end: geom.end,
            matchedLength: bpLen,
            templateLength: bpLen,
            identity: Number(id.toFixed(4)),
            coverage: cov,
            mismatches: pLen - matches,
            wrapsOrigin: geom.wrapsOrigin,
            matchMode: "protein_6frame",
            isPartial: cov < 0.98,
            sourceDb: ptmpl.sourceDb,
            accession: ptmpl.accession,
            aliases: ptmpl.aliases,
            description: ptmpl.description,
          });
        }
      }
    }
  }

  // Non-redundant overlap resolution:
  // Rank direct high-identity DNA matches ahead of codon-agnostic 6-frame protein fallbacks,
  // and rank biological elements ahead of sequencing primers (`primer_bind`) on equivalent spans.
  rawHits.sort((a, b) => {
    const aPrimerPenalty = a.type === "primer_bind" ? 0.85 : 1.0;
    const bPrimerPenalty = b.type === "primer_bind" ? 0.85 : 1.0;
    const aModeFactor = a.matchMode === "protein_6frame" ? 0.94 : 1.0;
    const bModeFactor = b.matchMode === "protein_6frame" ? 0.94 : 1.0;
    const scoreA =
      a.identity * a.coverage * Math.log2(a.matchedLength + 2) * aPrimerPenalty * aModeFactor;
    const scoreB =
      b.identity * b.coverage * Math.log2(b.matchedLength + 2) * bPrimerPenalty * bModeFactor;
    return (
      scoreB - scoreA ||
      b.identity - a.identity ||
      b.matchedLength - a.matchedLength ||
      a.start - b.start
    );
  });

  const acceptedHits: AnnotationHit[] = [];

  // Existing construct features (when preserveExisting=true)
  const existingEntries = preserveExisting
    ? construct.features.map((f) => {
        const segs = expandSegments(f.segments, len);
        return {
          name: f.name,
          type: f.type,
          strand: f.strand,
          segments: segs,
          length: totalSegmentLength(segs),
        };
      })
    : [];

  for (const hit of rawHits) {
    const hitLen = totalSegmentLength(hit.segments);
    if (hitLen === 0) continue;

    // Check against already accepted hits
    let redundant = false;
    for (const kept of acceptedHits) {
      const keptLen = totalSegmentLength(kept.segments);
      const overlap = computeOverlapBp(hit.segments, kept.segments);
      if (overlap === 0) continue;

      const minLen = Math.min(hitLen, keptLen);
      const maxLen = Math.max(hitLen, keptLen);
      const overlapOfMin = overlap / minLen;
      const overlapOfMax = overlap / maxLen;

      const sameEntity = isSameFeatureIdentity(hit.name, hit.aliases, kept.name, kept.aliases);
      const compatibleStrand = hit.strand === kept.strand;
      // Never allow a sequencing primer_bind annotation to suppress a biological element (e.g. T7/T3/SP6 promoter)
      if (kept.type === "primer_bind" && hit.type !== "primer_bind" && !sameEntity) {
        continue;
      }

      // Deduplicate if same feature overlapping >= 50%, OR two same-strand features covering virtually
      // the same span (reciprocal overlap: >= maxDuplicateOverlap of shorter AND >= 0.65 of longer).
      if (
        (sameEntity && overlapOfMin >= 0.5) ||
        (compatibleStrand && overlapOfMin >= maxDuplicateOverlap && overlapOfMax >= 0.65)
      ) {
        redundant = true;
        break;
      }
    }
    if (redundant) continue;

    // Check against existing features on construct (strand-aware for distinct features)
    if (preserveExisting) {
      for (const existing of existingEntries) {
        const overlap = computeOverlapBp(hit.segments, existing.segments);
        if (overlap === 0) continue;
        const minLen = Math.min(hitLen, existing.length);
        const maxLen = Math.max(hitLen, existing.length);
        const overlapOfMin = overlap / minLen;
        const overlapOfMax = overlap / maxLen;
        const sameEntity = isSameFeatureIdentity(hit.name, hit.aliases, existing.name, undefined);
        const compatibleStrand =
          hit.strand === existing.strand || existing.strand === 0;

        if (
          (sameEntity && overlapOfMin >= 0.5) ||
          (compatibleStrand &&
            overlapOfMin >= maxDuplicateOverlap &&
            overlapOfMax >= 0.65 &&
            hit.type === existing.type)
        ) {
          redundant = true;
          break;
        }
      }
      if (redundant) continue;
    }

    acceptedHits.push(hit);
  }

  // Disambiguate duplicated HIV-1 R-U5 LTR hits ("5' LTR" vs non-SIN "3' LTR") using
  // lentiviral landmarks (Psi packaging signal downstream of 5' LTR; WPRE upstream of 3' LTR)
  // or strand order when two identical R-U5 hits appear on the same strand.
  for (const strandVal of [1, -1] as const) {
    const ltrHits = acceptedHits.filter(
      (h) => h.templateId === "hiv-5-ltr" && h.strand === strandVal,
    );
    if (ltrHits.length !== 2) continue;

    const psiHit = acceptedHits.find(
      (h) =>
        h.strand === strandVal &&
        (h.templateId === "hiv-psi" || /\bpsi\b/i.test(h.name)),
    );
    const wpreHit = acceptedHits.find(
      (h) =>
        h.strand === strandVal &&
        (h.templateId === "wpre" || /\bwpre\b/i.test(h.name)),
    );

    const strandDist = (from: number, to: number): number => {
      if (isCircular) {
        return strandVal === 1 ? mod(to - from, len) : mod(from - to, len);
      }
      return strandVal === 1 ? to - from : from - to;
    };

    let threePrimeIdx = -1;
    if (psiHit) {
      // The LTR immediately upstream of Psi is the 5' LTR; the other is the 3' LTR
      const d0 = strandDist(ltrHits[0].start, psiHit.start);
      const d1 = strandDist(ltrHits[1].start, psiHit.start);
      const valid0 = d0 >= 0 && d0 < len;
      const valid1 = d1 >= 0 && d1 < len;
      if (valid0 && valid1) {
        threePrimeIdx = d0 <= d1 ? 1 : 0;
      } else if (valid0) {
        threePrimeIdx = 1;
      } else if (valid1) {
        threePrimeIdx = 0;
      }
    }
    if (threePrimeIdx === -1 && wpreHit) {
      // The LTR immediately downstream of WPRE is the 3' LTR
      const d0 = strandDist(wpreHit.start, ltrHits[0].start);
      const d1 = strandDist(wpreHit.start, ltrHits[1].start);
      const valid0 = d0 >= 0 && d0 < len;
      const valid1 = d1 >= 0 && d1 < len;
      if (valid0 && valid1) {
        threePrimeIdx = d0 <= d1 ? 0 : 1;
      } else if (valid0) {
        threePrimeIdx = 0;
      } else if (valid1) {
        threePrimeIdx = 1;
      }
    }
    if (threePrimeIdx === -1) {
      // Default by strand order: on +1 strand, second LTR is 3' LTR; on -1 strand, earlier coord is 3' LTR
      const sorted = [...ltrHits].sort((a, b) => a.start - b.start);
      const targetHit = strandVal === 1 ? sorted[1] : sorted[0];
      threePrimeIdx = ltrHits.indexOf(targetHit);
    }

    if (threePrimeIdx >= 0) {
      const target = ltrHits[threePrimeIdx];
      target.templateId = "hiv-3-ltr";
      target.name = "3' LTR";
      target.aliases = ["HIV-1 3' LTR", "3' LTR"];
      target.description = "HIV-1 3' long terminal repeat (R-U5 region) for lentiviral vectors.";
    }
  }

  // Sort final annotations in genomic coordinate order
  acceptedHits.sort((a, b) => a.start - b.start || b.matchedLength - a.matchedLength);

  const existingIds = new Set(construct.features.map((f) => f.id));
  const newFeatures: Feature[] = acceptedHits.map((hit, idx) => {
    let id = `auto-${hit.templateId}-${hit.start}`;
    if (existingIds.has(id)) {
      id = `auto-${hit.templateId}-${hit.start}-${idx}`;
    }
    existingIds.add(id);

    const pctId = (hit.identity * 100).toFixed(1);
    const pctCov = (hit.coverage * 100).toFixed(0);
    const isPartial = hit.isPartial ?? hit.coverage < 0.95;
    const modeTag = hit.matchMode === "protein_6frame" ? "6-frame AA" : "DNA";
    const noteSuffix =
      hit.identity === 1 && hit.coverage === 1
        ? `Auto-annotated (${modeTag} 100% exact match)`
        : `Auto-annotated (${modeTag} ${pctId}% identity, ${pctCov}% coverage${isPartial ? ", partial" : ""})`;

    const qualifiers: Record<string, string[]> = {
      match_mode: [hit.matchMode ?? "dna"],
      match_identity: [`${pctId}%`],
      match_coverage: [`${pctCov}%`],
    };
    if (hit.sourceDb) qualifiers.source_db = [hit.sourceDb];
    if (hit.accession) qualifiers.db_xref = [`${hit.sourceDb ?? "DB"}:${hit.accession}`];
    if (isPartial) qualifiers.partial = ["true"];

    return {
      id,
      name: isPartial ? `${hit.name} (partial)` : hit.name,
      type: hit.type,
      segments: hit.segments,
      strand: hit.strand,
      color: hit.color,
      qualifiers,
      notes: hit.description ? `${hit.description} — ${noteSuffix}` : noteSuffix,
    };
  });

  const combinedFeatures = preserveExisting
    ? [...construct.features, ...newFeatures]
    : newFeatures;

  const updatedConstruct: Construct = {
    ...construct,
    features: combinedFeatures,
    metadata: {
      ...construct.metadata,
      updatedAt: new Date().toISOString(),
    },
  };

  return {
    construct: updatedConstruct,
    newFeatures,
    hits: acceptedHits,
  };
}
