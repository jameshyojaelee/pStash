/**
 * Whole-plasmid sequencing verification supporting both:
 * 1. Plasmidsaurus / assembled circular consensus FASTA (handling arbitrary origin rotation & RC), and
 * 2. Raw Nanopore FASTQ read piles (auto-orienting across circular origin, pileup consensus,
 *    depth profiling, homopolymer/sequencing-noise filtering via minAlleleFraction & minDepth).
 */

import type {
  AlignmentRecord,
  Construct,
  VerificationStatus,
} from "../types/construct";
import type {
  AlignmentOptions,
  VariantCall,
  VerificationReport,
} from "../types/alignment";
import { reverseComplement } from "../sequence/iupac";
import {
  alignPairwise,
  createReferenceKmerIndex,
  findSeedClusters,
} from "./pairwise";
import {
  buildCoverageIntervals,
  classifyVariants,
  indexCodingFeatures,
  summarizeVariantImpacts,
} from "./variant-classifier";

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

const BASES = ["A", "C", "G", "T"] as const;

function baseToIndex(ch: string): number {
  switch (ch) {
    case "A":
      return 0;
    case "C":
      return 1;
    case "G":
      return 2;
    case "T":
      return 3;
    default:
      return -1;
  }
}

export interface NanoporeReadInput {
  id: string;
  sequence: string;
  qualities?: number[];
}

export interface WholePlasmidVerifyOptions extends AlignmentOptions {
  /** Minimum allele fraction required to call a variant in read-pile mode (default: 0.35). */
  minAlleleFraction?: number;
  /** Minimum covering read depth required to call a variant in read-pile mode (default: 5). */
  minDepth?: number;
  /** Minimum % of reference covered by >= 1 read to pass verification (default: 95). */
  minCoveragePercent?: number;
  /** Minimum per-read alignment identity % to retain a read in pileup (default: 75). */
  minReadIdentity?: number;
  /** Execution mode: auto-detect single assembled consensus vs read pile (default: "auto"). */
  verificationMode?: "auto" | "consensus" | "read_pile";
}

export interface WholePlasmidVerificationReport extends VerificationReport {
  /** Detected or forced verification mode. */
  verificationMode: "consensus" | "read_pile";
  /** Per-base read coverage depth array of length `constructLength`. */
  coverageByBase: number[];
  /** Depth statistics across the construct. */
  meanDepth: number;
  minDepth: number;
  maxDepth: number;
  medianDepth: number;
  /** Reconstructed / oriented consensus sequence aligned to reference origin 0. */
  consensusSequence: string;
  /** Construct-level verification status ready for `Construct.metadata.inventory.sequenceVerified`. */
  verificationStatus: VerificationStatus;
}

function computeDepthStats(coverageByBase: number[]): {
  meanDepth: number;
  minDepth: number;
  maxDepth: number;
  medianDepth: number;
} {
  const n = coverageByBase.length;
  if (n === 0) {
    return { meanDepth: 0, minDepth: 0, maxDepth: 0, medianDepth: 0 };
  }
  let sum = 0;
  let min = coverageByBase[0];
  let max = coverageByBase[0];
  for (let i = 0; i < n; i++) {
    const d = coverageByBase[i];
    sum += d;
    if (d < min) min = d;
    if (d > max) max = d;
  }
  const sorted = coverageByBase.slice().sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const medianDepth =
    n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;

  return {
    meanDepth: Math.round((sum / n) * 100) / 100,
    minDepth: min,
    maxDepth: max,
    medianDepth: Math.round(medianDepth * 100) / 100,
  };
}

function verifyAssembledConsensus(
  reference: Construct,
  read: NanoporeReadInput,
  options: WholePlasmidVerifyOptions,
  verifiedAt: string,
): WholePlasmidVerificationReport {
  const refSeq = reference.sequence.toUpperCase().replace(/U/g, "T");
  const refLen = refSeq.length;
  const circular = options.circularReference ?? reference.topology === "circular";
  const minCoveragePercent = options.minCoveragePercent ?? 95;
  const rawQuery = read.sequence.toUpperCase().replace(/U/g, "T").replace(/\s+/g, "");
  const codingFeatures = indexCodingFeatures(reference);

  const coverageByBase = new Array<number>(refLen).fill(0);

  if (refLen === 0 || rawQuery.length === 0) {
    return {
      constructId: reference.id,
      constructName: reference.name,
      constructLength: refLen,
      verifiedAt,
      verificationMode: "consensus",
      passed: false,
      status: "insufficient_coverage",
      verificationStatus: "unverified",
      coveragePercent: 0,
      coverageByBase,
      coverageIntervals: [],
      meanDepth: 0,
      minDepth: 0,
      maxDepth: 0,
      medianDepth: 0,
      consensusSequence: "",
      alignments: [],
      variants: [],
      impactSummary: summarizeVariantImpacts([]),
      summary: "Empty consensus sequence provided.",
    };
  }

  const refIndex = createReferenceKmerIndex(refSeq, circular, rawQuery.length >= 25 ? 11 : 7);
  const rcQuery = reverseComplement(rawQuery, false);

  const fwdClusters = findSeedClusters(refIndex, rawQuery, 2);
  const revClusters = findSeedClusters(refIndex, rcQuery, 2);
  const fwdHits = fwdClusters[0]?.hits ?? 0;
  const revHits = revClusters[0]?.hits ?? 0;

  const isFullCircularLength =
    circular &&
    rawQuery.length >= Math.max(20, Math.floor(refLen * 0.4)) &&
    rawQuery.length <= Math.max(refLen + 50, refLen * 2.0);

  let strand: 1 | -1 = 1;
  let orientedQuery = rawQuery;
  let alignedConsensus = rawQuery;
  let identityPercent = 0;
  let alignedLength = rawQuery.length;
  let refStart = 0;
  let refEnd = refLen;
  let wrapsOrigin = false;
  let rawVariants: VariantCall[] = [];
  let matchesShorterSeqWell = false;

  if (isFullCircularLength && Math.max(fwdHits, revHits) > 0) {
    const runCircularAnchor = (useRev: boolean) => {
      const q = useRev ? rcQuery : rawQuery;
      const bestCluster = (useRev ? revClusters : fwdClusters)[0];
      const anchorRef = mod(bestCluster.bestAnchorRef, refLen);
      const anchorQuery = mod(bestCluster.bestAnchorQuery, q.length);
      const rotRef = refSeq.slice(anchorRef) + refSeq.slice(0, anchorRef);
      const rotQuery = q.slice(anchorQuery) + q.slice(0, anchorQuery);
      const lenDiff = Math.abs(rotQuery.length - rotRef.length);
      const circBand =
        options.bandWidth ??
        (lenDiff > 64
          ? Math.min(
              Math.max(rotRef.length, rotQuery.length),
              Math.max(192, Math.ceil(lenDiff / 2) + 128),
            )
          : undefined);
      const aln = alignPairwise(rotRef, rotQuery, {
        ...options,
        mode: "global",
        autoOrient: false,
        circularReference: false,
        readName: read.id,
        ...(circBand !== undefined ? { bandWidth: circBand } : {}),
      });
      return { useRev, q, anchorRef, anchorQuery, aln };
    };

    const primaryUseRev = revHits > fwdHits;
    let chosen = runCircularAnchor(primaryUseRev);
    const altHits = primaryUseRev ? fwdHits : revHits;
    if (chosen.aln.identityPercent < 70 && altHits > 0) {
      const alt = runCircularAnchor(!primaryUseRev);
      if (alt.aln.score > chosen.aln.score) {
        chosen = alt;
      }
    }

    const { useRev, q, anchorRef, anchorQuery, aln } = chosen;
    strand = useRev ? -1 : 1;
    orientedQuery = q;

    identityPercent = aln.identityPercent;
    alignedLength = orientedQuery.length;
    refStart = 0;
    refEnd = refLen;
    wrapsOrigin = false;

    // Rotate consensus sequence back to reference origin 0 directly via the alignment
    // coordinate mapping at refPos === 0 (accurate even when indels sit upstream of anchorRef).
    const targetRotRefIdx = mod(refLen - anchorRef, refLen);
    let originInRotQuery = mod(orientedQuery.length - anchorRef, orientedQuery.length);
    if (targetRotRefIdx === 0) {
      originInRotQuery = 0;
    } else if (aln.alignedRef.length > 0) {
      let rPos = 0;
      let qPos = 0;
      for (let k = 0; k < aln.alignedRef.length; k++) {
        const rCh = aln.alignedRef[k];
        const qCh = aln.alignedRead[k];
        if (rCh !== "-" && rPos === targetRotRefIdx) {
          originInRotQuery = qPos;
          break;
        }
        if (rCh !== "-") rPos++;
        if (qCh !== "-") qPos++;
      }
    }
    const shiftToOrigin = mod(anchorQuery + originInRotQuery, orientedQuery.length);
    alignedConsensus =
      orientedQuery.slice(shiftToOrigin) + orientedQuery.slice(0, shiftToOrigin);

    // Map variant coordinates back to original reference and raw input read coordinates
    rawVariants = aln.variants.map((v, idx) => {
      const origPos = mod(v.refPos + anchorRef, refLen);
      let origEnd: number;
      if (v.type === "insertion") {
        origEnd = origPos;
      } else if (v.type === "deletion") {
        const rawEnd = origPos + v.refBase.length;
        origEnd = rawEnd <= refLen ? rawEnd : mod(rawEnd, refLen);
      } else {
        origEnd = origPos + 1;
      }
      const alignedQPos = mod(v.readPos + anchorQuery, orientedQuery.length);
      const mappedReadPos =
        strand === 1
          ? alignedQPos
          : v.type === "insertion"
            ? mod(orientedQuery.length - (alignedQPos + v.readBase.length), orientedQuery.length)
            : mod(orientedQuery.length - 1 - alignedQPos, orientedQuery.length);
      return {
        ...v,
        id: `wp-var-${idx + 1}`,
        refPos: origPos,
        refEnd: origEnd,
        readPos: mappedReadPos,
      };
    });

    // Guard against unrelated junk that matched a single random 11-mer, while still accepting
    // genuine large structural deletions/insertions (>25%) where the non-indel flank matches cleanly.
    const minSeqLen = Math.min(refLen, orientedQuery.length);
    matchesShorterSeqWell =
      minSeqLen > 0 &&
      aln.matches / minSeqLen >= 0.85 &&
      aln.mismatches <= aln.matches * 0.1;

    if (aln.identityPercent >= 70 || matchesShorterSeqWell) {
      coverageByBase.fill(1);
    } else if (aln.identityPercent >= 65 && aln.alignedRef.length > 0) {
      let rPos = 0;
      for (let k = 0; k < aln.alignedRef.length; k++) {
        const rCh = aln.alignedRef[k];
        const qCh = aln.alignedRead[k];
        if (rCh !== "-") {
          if (rCh === qCh && rCh !== "N") {
            coverageByBase[mod(rPos + anchorRef, refLen)] = 1;
          }
          rPos++;
        }
      }
    }
  } else {
    // Full-length linear consensus uses global alignment with generous band so >96 bp indels align cleanly;
    // large circular/linear structural indels (>128 bp, <=50% length difference) receive an explicit band hint.
    const lenDiff = Math.abs(rawQuery.length - refLen);
    const isFullLinearLength =
      !circular && lenDiff <= Math.max(250, refLen * 0.25);
    const explicitBandHint =
      options.bandWidth ??
      (isFullLinearLength
        ? Math.max(128, lenDiff + 128)
        : lenDiff > 128 && lenDiff <= Math.max(refLen, rawQuery.length) * 0.5
          ? Math.min(1024, lenDiff + 128)
          : undefined);
    const aln = alignPairwise(refSeq, rawQuery, {
      ...options,
      mode: isFullLinearLength ? "global" : "semi_global",
      autoOrient: true,
      circularReference: circular,
      readName: read.id,
      referenceIndex: refIndex,
      ...(explicitBandHint !== undefined ? { bandWidth: explicitBandHint } : {}),
    });

    strand = aln.strand;
    orientedQuery = strand === 1 ? rawQuery : rcQuery;
    alignedConsensus = orientedQuery;
    identityPercent = aln.identityPercent;
    alignedLength = aln.alignedRead.replace(/-/g, "").length;
    refStart = aln.refStart;
    refEnd = aln.refEnd;
    wrapsOrigin = aln.wrapsOrigin;
    rawVariants =
      strand === 1
        ? aln.variants
        : aln.variants.map((v) => ({
            ...v,
            readPos:
              v.type === "insertion"
                ? Math.max(0, orientedQuery.length - (v.readPos + v.readBase.length))
                : Math.max(0, orientedQuery.length - 1 - v.readPos),
          }));

    if (aln.alignedRef.length > 0 && aln.identityPercent >= 65) {
      let rPos = aln.refStart;
      for (let k = 0; k < aln.alignedRef.length; k++) {
        if (aln.alignedRef[k] !== "-") {
          const p = circular ? mod(rPos, refLen) : rPos;
          if (p >= 0 && p < refLen) {
            coverageByBase[p] = 1;
          }
          rPos++;
        }
      }
    }
  }

  rawVariants.sort((a, b) => a.refPos - b.refPos || a.id.localeCompare(b.id));
  const classifiedVariants = classifyVariants(reference, rawVariants, codingFeatures);
  const impactSummary = summarizeVariantImpacts(classifiedVariants);
  const coverageIntervals = buildCoverageIntervals(coverageByBase);
  const depthStats = computeDepthStats(coverageByBase);

  let coveredBases = 0;
  for (let i = 0; i < refLen; i++) {
    if (coverageByBase[i] > 0) coveredBases++;
  }
  const coveragePercent =
    refLen > 0 ? Math.round((coveredBases / refLen) * 10000) / 100 : 0;

  let status: VerificationReport["status"];
  let verificationStatus: VerificationStatus;
  let passed: boolean;

  if (coveragePercent < minCoveragePercent || (identityPercent < 65 && !matchesShorterSeqWell)) {
    status = "insufficient_coverage";
    verificationStatus = "unverified";
    passed = false;
  } else if (classifiedVariants.length > 0) {
    status = "mismatches";
    verificationStatus = "mismatches";
    passed = false;
  } else {
    status = "verified";
    verificationStatus = "verified";
    passed = true;
  }

  const record: AlignmentRecord = {
    id: `aln-consensus-1`,
    readName: read.id,
    readFormat: "consensus",
    strand,
    refStart,
    refEnd,
    wrapsOrigin,
    alignedLength,
    identityPercent,
    variants: classifiedVariants,
    passed:
      classifiedVariants.length === 0 &&
      coveragePercent >= minCoveragePercent &&
      identityPercent >= 65,
    createdAt: verifiedAt,
  };

  const consensusLabel = circular ? "circular consensus verified" : "linear consensus verified";
  const summary =
    status === "verified"
      ? `100% identity across ${coveredBases.toLocaleString()} bp (${consensusLabel})`
      : status === "mismatches"
        ? `${classifiedVariants.length} variant${classifiedVariants.length === 1 ? "" : "s"} called across ${coveredBases.toLocaleString()} bp (${identityPercent}% identity)`
        : `Insufficient coverage (${coveragePercent}% of ${refLen.toLocaleString()} bp, ${identityPercent}% identity)`;

  return {
    constructId: reference.id,
    constructName: reference.name,
    constructLength: refLen,
    verifiedAt,
    verificationMode: "consensus",
    passed,
    status,
    verificationStatus,
    coveragePercent,
    coverageByBase,
    coverageIntervals,
    ...depthStats,
    consensusSequence: alignedConsensus,
    alignments: [record],
    variants: classifiedVariants,
    impactSummary,
    summary,
  };
}

function verifyNanoporeReadPile(
  reference: Construct,
  reads: NanoporeReadInput[],
  options: WholePlasmidVerifyOptions,
  verifiedAt: string,
): WholePlasmidVerificationReport {
  const refSeq = reference.sequence.toUpperCase().replace(/U/g, "T");
  const refLen = refSeq.length;
  const circular = options.circularReference ?? reference.topology === "circular";
  const minAlleleFraction = options.minAlleleFraction ?? 0.35;
  const minCoveragePercent = options.minCoveragePercent ?? 95;
  const minReadIdentity = options.minReadIdentity ?? 75;

  const refIndex = createReferenceKmerIndex(refSeq, circular, 11);
  const codingFeatures = indexCodingFeatures(reference);

  // Per-base pileup accumulators (insCounts has length refLen + 1 to support linear 3'-end insertions)
  const coverageByBase = new Array<number>(refLen).fill(0);
  const baseCounts = new Uint32Array(refLen * 4);
  const baseQualSums = new Uint32Array(refLen * 4);
  const delSpanCounts = new Uint32Array(refLen);
  const ambigCounts = new Uint32Array(refLen);
  const insCounts: Array<Map<string, number> | null> = new Array(refLen + 1).fill(null);
  const delCounts: Array<Map<string, number> | null> = new Array(refLen).fill(null);

  const alignments: AlignmentRecord[] = [];
  let acceptedReads = 0;
  let acceptedIdentitySum = 0;

  for (let rIdx = 0; rIdx < reads.length; rIdx++) {
    const read = reads[rIdx];
    const cleanSeq = read.sequence.toUpperCase().replace(/U/g, "T").replace(/\s+/g, "");
    const meanQual =
      read.qualities && read.qualities.length > 0
        ? Math.round(
            (read.qualities.reduce((a, b) => a + b, 0) / read.qualities.length) * 100,
          ) / 100
        : undefined;

    if (cleanSeq.length < 20) {
      alignments.push({
        id: `aln-ont-${rIdx + 1}`,
        readName: read.id,
        readFormat: read.qualities && read.qualities.length > 0 ? "fastq" : "fasta",
        strand: 1,
        refStart: 0,
        refEnd: 0,
        wrapsOrigin: false,
        alignedLength: 0,
        identityPercent: 0,
        meanQuality: meanQual,
        variants: [],
        passed: false,
        createdAt: verifiedAt,
      });
      continue;
    }

    // Fast k-mer seed pre-filter to reject unrelated/host gDNA reads in <0.1 ms before DP
    if (refLen >= 25 && cleanSeq.length >= 60) {
      const rcClean = reverseComplement(cleanSeq, false);
      const fwdSeedHits = findSeedClusters(refIndex, cleanSeq, 2)[0]?.hits ?? 0;
      const revSeedHits = findSeedClusters(refIndex, rcClean, 2)[0]?.hits ?? 0;
      const minRequiredSeeds = cleanSeq.length >= 120 ? 3 : 2;
      if (Math.max(fwdSeedHits, revSeedHits) < minRequiredSeeds) {
        alignments.push({
          id: `aln-ont-${rIdx + 1}`,
          readName: read.id,
          readFormat: read.qualities && read.qualities.length > 0 ? "fastq" : "fasta",
          strand: 1,
          refStart: 0,
          refEnd: 0,
          wrapsOrigin: false,
          alignedLength: 0,
          identityPercent: 0,
          meanQuality: meanQual,
          variants: [],
          passed: false,
          createdAt: verifiedAt,
        });
        continue;
      }
    }

    const minLocalSpan = Math.min(200, Math.floor(Math.min(refLen, cleanSeq.length) * 0.25));
    const preferLocalFirst =
      options.mode === undefined && cleanSeq.length > refLen * 1.15;

    let aln = alignPairwise(refSeq, cleanSeq, {
      ...options,
      mode: options.mode ?? (preferLocalFirst ? "local" : "semi_global"),
      autoOrient: options.autoOrient ?? true,
      circularReference: circular,
      readName: read.id,
      referenceIndex: refIndex,
    });

    // If semi_global had poor identity (e.g. adapter/barcode overhang or cloned insert longer than backbone),
    // try local soft-clipped alignment and adopt it if it covers a substantial span with markedly higher identity.
    if (
      options.mode === undefined &&
      !preferLocalFirst &&
      (aln.alignedRef.length === 0 ||
        aln.identityPercent < Math.max(minReadIdentity, 85) ||
        aln.insertions + aln.deletions > cleanSeq.length * 0.12)
    ) {
      const localAln = alignPairwise(refSeq, cleanSeq, {
        ...options,
        mode: "local",
        autoOrient: options.autoOrient ?? true,
        circularReference: circular,
        readName: read.id,
        referenceIndex: refIndex,
      });
      const localSpan = localAln.matches + localAln.mismatches;
      if (
        localSpan >= minLocalSpan &&
        localAln.identityPercent >= minReadIdentity &&
        (aln.identityPercent < minReadIdentity ||
          localAln.identityPercent >= aln.identityPercent + 5)
      ) {
        aln = localAln;
      }
    }

    const effectiveSpan = aln.matches + aln.mismatches;
    const isLocalMode =
      (options.mode ?? (preferLocalFirst ? "local" : "semi_global")) === "local" ||
      aln.readStart > 0 ||
      aln.readEnd < cleanSeq.length;
    if (
      aln.alignedRef.length === 0 ||
      aln.identityPercent < minReadIdentity ||
      (isLocalMode && effectiveSpan < minLocalSpan)
    ) {
      alignments.push({
        id: `aln-ont-${rIdx + 1}`,
        readName: read.id,
        readFormat: read.qualities && read.qualities.length > 0 ? "fastq" : "fasta",
        strand: aln.strand,
        refStart: aln.refStart,
        refEnd: aln.refEnd,
        wrapsOrigin: aln.wrapsOrigin,
        alignedLength: aln.alignedRead.replace(/-/g, "").length,
        identityPercent: aln.identityPercent,
        meanQuality: meanQual,
        variants: [],
        passed: false,
        createdAt: verifiedAt,
      });
      continue;
    }

    acceptedReads++;
    acceptedIdentitySum += aln.identityPercent;

    // Accumulate pileup from gapped alignment, tracking per-read visited positions so
    // >1x concatemer reads only contribute at most 1x depth & allele count per ref position.
    const seenInRead = new Uint8Array(refLen);
    const seenInsInRead = new Uint8Array(refLen + 1);
    const aRef = aln.alignedRef;
    const aRead = aln.alignedRead;
    const aLen = aRef.length;
    const quals = read.qualities;
    const qLen = cleanSeq.length;

    let rPos = aln.refStart;
    let qPos = aln.readStart;
    let k = 0;

    while (k < aLen) {
      const rCh = aRef[k];
      const qCh = aRead[k];

      if (rCh === "-") {
        let insSeq = "";
        while (k < aLen && aRef[k] === "-") {
          insSeq += aRead[k];
          qPos++;
          k++;
        }
        const pos = circular ? mod(rPos, refLen) : rPos;
        const inBounds = circular ? pos >= 0 && pos < refLen : pos >= 0 && pos <= refLen;
        if (inBounds && seenInsInRead[pos] === 0) {
          seenInsInRead[pos] = 1;
          let map = insCounts[pos];
          if (!map) {
            map = new Map<string, number>();
            insCounts[pos] = map;
          }
          map.set(insSeq, (map.get(insSeq) ?? 0) + 1);
        }
      } else if (qCh === "-") {
        const startR = rPos;
        const startPos = circular ? mod(startR, refLen) : startR;
        const startAlreadySeen = startPos >= 0 && startPos < refLen && seenInRead[startPos] === 1;
        let delSeq = "";
        while (k < aLen && aRead[k] === "-") {
          const p = circular ? mod(rPos, refLen) : rPos;
          if (p >= 0 && p < refLen && seenInRead[p] === 0) {
            seenInRead[p] = 1;
            coverageByBase[p]++;
            delSpanCounts[p]++;
          }
          delSeq += aRef[k];
          rPos++;
          k++;
        }
        if (startPos >= 0 && startPos < refLen && !startAlreadySeen) {
          let map = delCounts[startPos];
          if (!map) {
            map = new Map<string, number>();
            delCounts[startPos] = map;
          }
          map.set(delSeq, (map.get(delSeq) ?? 0) + 1);
        }
      } else {
        const pos = circular ? mod(rPos, refLen) : rPos;
        if (pos >= 0 && pos < refLen && seenInRead[pos] === 0) {
          seenInRead[pos] = 1;
          coverageByBase[pos]++;
          const bIdx = baseToIndex(qCh);
          if (bIdx >= 0) {
            baseCounts[pos * 4 + bIdx]++;
            if (quals && quals.length === qLen) {
              const rawQIdx = aln.strand === 1 ? qPos : qLen - 1 - qPos;
              if (rawQIdx >= 0 && rawQIdx < quals.length) {
                baseQualSums[pos * 4 + bIdx] += quals[rawQIdx];
              }
            }
          } else {
            ambigCounts[pos]++;
          }
        }
        rPos++;
        qPos++;
        k++;
      }
    }

    alignments.push({
      id: `aln-ont-${rIdx + 1}`,
      readName: read.id,
      readFormat: read.qualities && read.qualities.length > 0 ? "fastq" : "fasta",
      strand: aln.strand,
      refStart: aln.refStart,
      refEnd: aln.refEnd,
      wrapsOrigin: aln.wrapsOrigin,
      alignedLength: aRead.replace(/-/g, "").length,
      identityPercent: aln.identityPercent,
      meanQuality: meanQual,
      variants: [], // consensus-level variants are called from the full pileup below
      passed: true,
      createdAt: verifiedAt,
    });
  }

  // Adaptive minDepth when not explicitly provided so small piles (e.g. 2-4 reads) still call variants
  const effectiveMinDepth =
    options.minDepth !== undefined
      ? Math.max(1, options.minDepth)
      : Math.min(5, Math.max(1, acceptedReads));
  const minAltReads = effectiveMinDepth <= 2 ? 1 : 2;

  let coveredBases = 0;
  let callableCoveredBases = 0;
  for (let i = 0; i < refLen; i++) {
    if (coverageByBase[i] > 0) coveredBases++;
    if (coverageByBase[i] >= effectiveMinDepth) callableCoveredBases++;
  }
  const coveragePercent =
    refLen > 0 ? Math.round((coveredBases / refLen) * 10000) / 100 : 0;
  const callableCoveragePercent =
    refLen > 0 ? Math.round((callableCoveredBases / refLen) * 10000) / 100 : 0;
  const meanReadIdentity =
    acceptedReads > 0 ? Math.round((acceptedIdentitySum / acceptedReads) * 100) / 100 : 0;
  const coverageSufficient =
    acceptedReads > 0 &&
    coveragePercent >= minCoveragePercent &&
    callableCoveragePercent >= minCoveragePercent;

  // Never silently pass clonal variants inside 1..4x low-depth pockets when overall callable
  // coverage meets minCoveragePercent (or when minDepth was not explicitly constrained).
  const allowLowDepthPocket = options.minDepth === undefined || coverageSufficient;
  const pocketMinAlleleFraction = Math.max(0.75, minAlleleFraction);
  const meetsVariantSupport = (depth: number, support: number): boolean => {
    if (depth <= 0 || support <= 0) return false;
    if (depth >= effectiveMinDepth) {
      return support >= minAltReads && support / depth >= minAlleleFraction;
    }
    if (!allowLowDepthPocket) return false;
    if (depth === 1) return support === 1;
    return support >= 2 && support / depth >= pocketMinAlleleFraction;
  };

  // Call true consensus variants from pileup using a 2-pass loop so origin-wrapping deletions
  // populate `deletedMask[0..k]` BEFORE bases `0..k` are emitted into `consensusParts`.
  const rawVariants: VariantCall[] = [];
  const deletedMask = new Uint8Array(refLen);
  const consensusParts: string[] = [];
  let varCounter = 0;

  // Helper for consensus insertion selection (clusters same-length multi-bp noisy ONT insertions)
  const resolveInsertionCall = (
    iMap: Map<string, number>,
  ): { seq: string; count: number } => {
    let bestExactSeq = "";
    let bestExactCount = 0;
    const byLength = new Map<number, Array<{ seq: string; count: number }>>();
    for (const [seq, count] of iMap.entries()) {
      if (count > bestExactCount) {
        bestExactCount = count;
        bestExactSeq = seq;
      }
      if (seq.length >= 2) {
        let bucket = byLength.get(seq.length);
        if (!bucket) {
          bucket = [];
          byLength.set(seq.length, bucket);
        }
        bucket.push({ seq, count });
      }
    }
    let bestSeq = bestExactSeq;
    let bestCount = bestExactCount;

    for (const [len, items] of byLength.entries()) {
      if (items.length <= 1) continue;
      // Compute per-position majority consensus across reads sharing this insertion length
      let consensus = "";
      for (let p = 0; p < len; p++) {
        const colCounts = [0, 0, 0, 0];
        for (const it of items) {
          const bIdx = baseToIndex(it.seq[p]);
          if (bIdx >= 0) colCounts[bIdx] += it.count;
        }
        let maxB = 0;
        for (let b = 1; b < 4; b++) {
          if (colCounts[b] > colCounts[maxB]) maxB = b;
        }
        consensus += BASES[maxB];
      }
      // Count only reads sufficiently similar (>=60% identity) to this length-cluster consensus
      let clusterSupport = 0;
      for (const it of items) {
        let matches = 0;
        for (let p = 0; p < len; p++) {
          if (it.seq[p] === consensus[p]) matches++;
        }
        if (matches / len >= 0.6) {
          clusterSupport += it.count;
        }
      }
      if (clusterSupport > bestCount) {
        bestCount = clusterSupport;
        bestSeq = consensus;
      }
    }
    return { seq: bestSeq, count: bestCount };
  };

  // Pass 1: Call all deletions across 0..refLen-1 and populate `deletedMask` (including origin-wrapping spans
  // and noisy-length homopolymer deletions whose aggregate deletion rate meets `minAlleleFraction`).
  // Separate variant-mask (to avoid duplicate variant calls on deleted bases) from
  // consensus-deletion mask (strict majority > 50% so consensusSequence stays idempotent).
  const consensusDeletedMask = new Uint8Array(refLen);
  for (let pos = 0; pos < refLen; pos++) {
    if (deletedMask[pos] === 1) continue;
    const depth = coverageByBase[pos];
    const dMap = delCounts[pos];
    if (!dMap || depth <= 0) continue;

    let bestDel = "";
    let bestCount = 0;
    let totalDelCount = 0;
    for (const [seq, count] of dMap.entries()) {
      totalDelCount += count;
      if (count > bestCount || (count === bestCount && seq.length > bestDel.length)) {
        bestCount = count;
        bestDel = seq;
      }
    }
    if (meetsVariantSupport(depth, bestCount) || meetsVariantSupport(depth, totalDelCount)) {
      const rawEnd = pos + bestDel.length;
      const normEnd = circular && rawEnd > refLen ? mod(rawEnd, refLen) : rawEnd;
      rawVariants.push({
        id: `pileup-v-${++varCounter}`,
        refPos: pos,
        refEnd: normEnd,
        readPos: pos,
        refBase: bestDel,
        readBase: "",
        type: "deletion",
        impact: "non_coding",
      });
      const isMajorityDel = totalDelCount > depth / 2;
      for (let d = 0; d < bestDel.length; d++) {
        const dp = circular ? mod(pos + d, refLen) : pos + d;
        if (dp < refLen) {
          deletedMask[dp] = 1;
          if (isMajorityDel) consensusDeletedMask[dp] = 1;
        }
      }
    }
  }

  // Pass 2: Emit insertions, skip deleted positions, and call substitutions / low-ref-support variants
  for (let pos = 0; pos < refLen; pos++) {
    const depth = coverageByBase[pos];

    // 1. Check insertions immediately before pos
    const iMap = insCounts[pos];
    if (iMap && depth > 0) {
      const { seq: bestIns, count: bestCount } = resolveInsertionCall(iMap);
      if (bestIns.length > 0 && meetsVariantSupport(depth, bestCount)) {
        rawVariants.push({
          id: `pileup-v-${++varCounter}`,
          refPos: pos,
          refEnd: pos,
          readPos: pos,
          refBase: "",
          readBase: bestIns,
          type: "insertion",
          impact: "non_coding",
        });
        if (bestCount > depth / 2) {
          consensusParts.push(bestIns);
        }
      }
    }

    // 2. Skip bases masked by a majority deletion; for minority deletions keep ref in consensus
    if (deletedMask[pos] === 1) {
      if (consensusDeletedMask[pos] === 0) {
        consensusParts.push(refSeq[pos]);
      }
      continue;
    }

    // 3. Check substitutions & reference allele fraction; emit consensus base
    const refCh = refSeq[pos];
    const refBaseIdx = baseToIndex(refCh);
    const offset = pos * 4;
    const refCount = refBaseIdx >= 0 ? baseCounts[offset + refBaseIdx] : 0;

    let bestAltIdx = -1;
    let bestAltCount = 0;

    for (let b = 0; b < 4; b++) {
      const cnt = baseCounts[offset + b];
      if (b !== refBaseIdx && cnt > bestAltCount) {
        bestAltCount = cnt;
        bestAltIdx = b;
      }
    }

    if (bestAltIdx >= 0 && meetsVariantSupport(depth, bestAltCount)) {
      const altBase = BASES[bestAltIdx];
      const qualSum = baseQualSums[offset + bestAltIdx];
      const meanAltQual =
        qualSum > 0 ? Math.round(qualSum / bestAltCount) : undefined;

      rawVariants.push({
        id: `pileup-v-${++varCounter}`,
        refPos: pos,
        refEnd: pos + 1,
        readPos: pos,
        refBase: refCh,
        readBase: altBase,
        type: refBaseIdx < 0 ? "ambiguous" : "substitution",
        impact: "non_coding",
        quality: meanAltQual,
      });
      // Emit alt base into consensus only when it strictly beats ref (idempotent plurality/majority)
      consensusParts.push(bestAltCount > refCount ? altBase : refCh);
    } else if (
      depth > 0 &&
      ((depth >= effectiveMinDepth && refCount / depth < 0.5) ||
        (depth < effectiveMinDepth && allowLowDepthPocket && refCount === 0))
    ) {
      // Reference allele has <50% support (or 0% in an allowed low-depth pocket):
      // never silently verify as reference, and never promote a sub-minAlleleFraction alt as a substitution.
      const delSpan = delSpanCounts[pos];
      const ambig = ambigCounts[pos];
      const minSpanThreshold = depth >= effectiveMinDepth ? minAltReads : 1;
      const delMeetsSupport =
        delSpan >= minSpanThreshold &&
        (meetsVariantSupport(depth, delSpan) ||
          (depth < effectiveMinDepth && allowLowDepthPocket && delSpan > 0));
      if (delMeetsSupport && delSpan >= bestAltCount && delSpan >= ambig) {
        rawVariants.push({
          id: `pileup-v-${++varCounter}`,
          refPos: pos,
          refEnd: pos + 1,
          readPos: pos,
          refBase: refCh,
          readBase: "",
          type: "deletion",
          impact: "non_coding",
        });
        if (delSpan <= depth / 2) {
          consensusParts.push(refCh);
        }
      } else if (
        depth < effectiveMinDepth &&
        allowLowDepthPocket &&
        refCount === 0 &&
        bestAltIdx >= 0 &&
        bestAltCount >= ambig &&
        bestAltCount > 0
      ) {
        const altBase = BASES[bestAltIdx];
        const qualSum = baseQualSums[offset + bestAltIdx];
        const meanAltQual =
          qualSum > 0 ? Math.round(qualSum / bestAltCount) : undefined;
        rawVariants.push({
          id: `pileup-v-${++varCounter}`,
          refPos: pos,
          refEnd: pos + 1,
          readPos: pos,
          refBase: refCh,
          readBase: altBase,
          type: refBaseIdx < 0 ? "ambiguous" : "substitution",
          impact: "non_coding",
          quality: meanAltQual,
        });
        consensusParts.push(altBase);
      } else {
        // Multi-allelic split or mostly-N site where no single alt allele met minAlleleFraction:
        // emit ambiguous 'N' variant without calling a sub-threshold alt, and keep plurality ref in consensus.
        rawVariants.push({
          id: `pileup-v-${++varCounter}`,
          refPos: pos,
          refEnd: pos + 1,
          readPos: pos,
          refBase: refCh,
          readBase: "N",
          type: "ambiguous",
          impact: "non_coding",
        });
        consensusParts.push(
          refCount >= bestAltCount && refCount >= ambig && refCount > 0 ? refCh : "N",
        );
      }
    } else {
      // No variant met calling thresholds: keep reference base so `status: "verified"` never
      // contradicts `consensusSequence`.
      consensusParts.push(refCh);
    }
  }

  // Linear 3'-end insertions immediately after the last reference base (`pos === refLen`)
  if (!circular && refLen > 0) {
    const endInsMap = insCounts[refLen];
    const endDepth = coverageByBase[refLen - 1];
    if (endInsMap && endDepth > 0) {
      const { seq: bestIns, count: bestCount } = resolveInsertionCall(endInsMap);
      if (bestIns.length > 0 && meetsVariantSupport(endDepth, bestCount)) {
        rawVariants.push({
          id: `pileup-v-${++varCounter}`,
          refPos: refLen,
          refEnd: refLen,
          readPos: refLen,
          refBase: "",
          readBase: bestIns,
          type: "insertion",
          impact: "non_coding",
        });
        if (bestCount > endDepth / 2) {
          consensusParts.push(bestIns);
        }
      }
    }
  }

  rawVariants.sort((a, b) => a.refPos - b.refPos || a.id.localeCompare(b.id));

  const classifiedVariants = classifyVariants(reference, rawVariants, codingFeatures);
  const impactSummary = summarizeVariantImpacts(classifiedVariants);
  const coverageIntervals = buildCoverageIntervals(coverageByBase);
  const depthStats = computeDepthStats(coverageByBase);

  let status: VerificationReport["status"];
  let verificationStatus: VerificationStatus;
  let passed: boolean;

  if (
    acceptedReads === 0 ||
    coveragePercent < minCoveragePercent ||
    callableCoveragePercent < minCoveragePercent
  ) {
    status = "insufficient_coverage";
    verificationStatus = "unverified";
    passed = false;
  } else if (classifiedVariants.length > 0) {
    status = "mismatches";
    verificationStatus = "mismatches";
    passed = false;
  } else {
    status = "verified";
    verificationStatus = "verified";
    passed = true;
  }

  let summary: string;
  if (status === "verified") {
    summary =
      meanReadIdentity < 99.99
        ? `Consensus matches reference across ${coveredBases.toLocaleString()} bp (${acceptedReads}/${reads.length} reads, ${depthStats.meanDepth}x mean depth, ${meanReadIdentity.toFixed(1)}% mean read identity)`
        : `100% identity across ${coveredBases.toLocaleString()} bp (${acceptedReads}/${reads.length} reads, ${depthStats.meanDepth}x mean depth)`;
  } else if (status === "mismatches") {
    summary = `${classifiedVariants.length} consensus variant${classifiedVariants.length === 1 ? "" : "s"} called across ${coveredBases.toLocaleString()} bp (${acceptedReads}/${reads.length} reads, ${depthStats.meanDepth}x mean depth)`;
  } else if (
    acceptedReads > 0 &&
    coveragePercent >= minCoveragePercent &&
    callableCoveragePercent < minCoveragePercent
  ) {
    summary = `Insufficient callable coverage (${callableCoveragePercent}% >= ${effectiveMinDepth}x depth, ${coveragePercent}% covered across ${refLen.toLocaleString()} bp, ${acceptedReads}/${reads.length} reads aligned)`;
  } else {
    summary = `Insufficient coverage (${coveragePercent}% of ${refLen.toLocaleString()} bp, ${acceptedReads}/${reads.length} reads aligned)`;
  }

  return {
    constructId: reference.id,
    constructName: reference.name,
    constructLength: refLen,
    verifiedAt,
    verificationMode: "read_pile",
    passed,
    status,
    verificationStatus,
    coveragePercent,
    coverageByBase,
    coverageIntervals,
    ...depthStats,
    consensusSequence: consensusParts.join(""),
    alignments,
    variants: classifiedVariants,
    impactSummary,
    summary,
  };
}

/**
 * Verify a whole plasmid Construct against either:
 * - A single Plasmidsaurus/assembled circular consensus FASTA (even if rotated or reverse-complemented), OR
 * - A pile of raw Nanopore FASTQ reads (filtering low-support sequencing & homopolymer noise).
 */
export function verifyWholePlasmid(
  reference: Construct,
  reads: NanoporeReadInput[],
  options: WholePlasmidVerifyOptions = {},
): WholePlasmidVerificationReport {
  const verifiedAt = new Date().toISOString();

  if (reads.length === 0) {
    const refLen = reference.sequence.length;
    return {
      constructId: reference.id,
      constructName: reference.name,
      constructLength: refLen,
      verifiedAt,
      verificationMode: options.verificationMode === "consensus" ? "consensus" : "read_pile",
      passed: false,
      status: "insufficient_coverage",
      verificationStatus: "unverified",
      coveragePercent: 0,
      coverageByBase: new Array<number>(refLen).fill(0),
      coverageIntervals: [],
      meanDepth: 0,
      minDepth: 0,
      maxDepth: 0,
      medianDepth: 0,
      consensusSequence: "",
      alignments: [],
      variants: [],
      impactSummary: summarizeVariantImpacts([]),
      summary: "No sequencing reads provided.",
    };
  }

  const mode =
    options.verificationMode && options.verificationMode !== "auto"
      ? options.verificationMode
      : reads.length === 1
        ? "consensus"
        : "read_pile";

  if (mode === "consensus" && reads.length === 1) {
    return verifyAssembledConsensus(reference, reads[0], options, verifiedAt);
  }
  const pileOptions =
    mode === "consensus" && reads.length > 1 && options.minDepth === undefined && reads.length <= 2
      ? { ...options, minDepth: 1 }
      : options;
  return verifyNanoporeReadPile(reference, reads, pileOptions, verifiedAt);
}
