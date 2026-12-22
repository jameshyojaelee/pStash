/**
 * Fast k-mer seeded banded Smith-Waterman (local) & Needleman-Wunsch (semi-global / global)
 * DNA aligner with Gotoh affine gap penalties and circular plasmid wrap-around support.
 */

import type { AlignmentOptions, AlignmentResult, VariantCall } from "../types/alignment";
import { iupacMatchesBase, reverseComplement } from "../sequence/iupac";

const NEG_INF = -1_000_000_000;

// Traceback encoding packed into 1 byte per DP cell:
// bits 0..1: M predecessor (0 = STOP, 1 = M, 2 = D, 3 = I)
// bits 2..3: D predecessor (0 = STOP, 1 = M, 2 = D, 3 = I)
// bits 4..5: I predecessor (0 = STOP, 1 = M, 2 = D, 3 = I)
const STATE_STOP = 0;
const STATE_M = 1;
const STATE_D = 2; // deletion in read (consumes ref, gap in read)
const STATE_I = 3; // insertion in read (consumes read, gap in ref)

const BASE_TO_2BIT = new Int8Array(128).fill(-1);
BASE_TO_2BIT[65] = 0; // A
BASE_TO_2BIT[97] = 0; // a
BASE_TO_2BIT[67] = 1; // C
BASE_TO_2BIT[99] = 1; // c
BASE_TO_2BIT[71] = 2; // G
BASE_TO_2BIT[103] = 2; // g
BASE_TO_2BIT[84] = 3; // T
BASE_TO_2BIT[116] = 3; // t
BASE_TO_2BIT[85] = 3; // U
BASE_TO_2BIT[117] = 3; // u

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function normalizeDna(seq: string): string {
  return seq.toUpperCase().replace(/U/g, "T").replace(/\s+/g, "");
}

export interface ReferenceKmerIndex {
  readonly ref: string;
  readonly refLength: number;
  readonly circular: boolean;
  readonly k: number;
  readonly table: Map<number, number[]>;
}

/**
 * Build a reusable k-mer seed index for a reference sequence (circular or linear).
 * Indexing once allows verifying dozens of Sanger or Nanopore reads in milliseconds.
 */
export function createReferenceKmerIndex(
  reference: string,
  circular = true,
  k = 11,
): ReferenceKmerIndex {
  const ref = normalizeDna(reference);
  const refLength = ref.length;
  const table = new Map<number, number[]>();
  if (refLength < k) {
    return { ref, refLength, circular, k, table };
  }

  const scanSeq = circular ? ref + ref.slice(0, k - 1) : ref;
  const maxPos = circular ? refLength : refLength - k + 1;
  const mask = (1 << (2 * k)) - 1;
  const maxHitsPerKmer = 64;

  let code = 0;
  let validRun = 0;

  for (let i = 0; i < scanSeq.length; i++) {
    const chCode = scanSeq.charCodeAt(i);
    const bits = chCode < 128 ? BASE_TO_2BIT[chCode] : -1;
    if (bits < 0) {
      code = 0;
      validRun = 0;
      continue;
    }
    code = ((code << 2) | bits) & mask;
    validRun++;
    if (validRun >= k) {
      const startPos = i - k + 1;
      if (startPos < maxPos) {
        let bucket = table.get(code);
        if (!bucket) {
          bucket = [startPos];
          table.set(code, bucket);
        } else if (bucket.length < maxHitsPerKmer) {
          bucket.push(startPos);
        }
      }
    }
  }

  return { ref, refLength, circular, k, table };
}

export interface SeedCluster {
  diagonal: number;
  hits: number;
  bestAnchorRef: number;
  bestAnchorQuery: number;
}

/**
 * Find top candidate alignment diagonals using sampled k-mer seeds against a ReferenceKmerIndex.
 */
export function findSeedClusters(
  index: ReferenceKmerIndex,
  query: string,
  maxClusters = 3,
): SeedCluster[] {
  const { refLength, circular, k, table } = index;
  const qLen = query.length;
  if (qLen < k || refLength < k || table.size === 0) return [];

  const binSize = 16;
  const mask = (1 << (2 * k)) - 1;
  const targetSamples = 600;
  const stride = Math.max(1, Math.floor((qLen - k + 1) / targetSamples));

  // Map bin index -> hit count and exact diagonal histogram
  const binCounts = new Map<number, number>();
  const binDiagCounts = new Map<number, Map<number, number>>();
  const diagAnchor = new Map<number, { refPos: number; queryPos: number }>();

  let code = 0;
  let validRun = 0;
  let nextSample = 0;

  for (let q = 0; q < qLen; q++) {
    const chCode = query.charCodeAt(q);
    const bits = chCode < 128 ? BASE_TO_2BIT[chCode] : -1;
    if (bits < 0) {
      code = 0;
      validRun = 0;
      continue;
    }
    code = ((code << 2) | bits) & mask;
    validRun++;
    if (validRun >= k) {
      const qStart = q - k + 1;
      if (qStart < nextSample) continue;
      nextSample = qStart + stride;

      const hits = table.get(code);
      if (!hits) continue;

      for (let h = 0; h < hits.length; h++) {
        const refPos = hits[h];
        const diag = circular ? mod(refPos - qStart, refLength) : refPos - qStart;
        const bin = Math.floor(diag / binSize);
        binCounts.set(bin, (binCounts.get(bin) ?? 0) + 1);

        let dMap = binDiagCounts.get(bin);
        if (!dMap) {
          dMap = new Map<number, number>();
          binDiagCounts.set(bin, dMap);
        }
        dMap.set(diag, (dMap.get(diag) ?? 0) + 1);
        if (!diagAnchor.has(diag)) {
          diagAnchor.set(diag, { refPos, queryPos: qStart });
        }
      }
    }
  }

  if (binCounts.size === 0) return [];

  const numBins = circular ? Math.ceil(refLength / binSize) : 0;
  const scoredBins: Array<{ bin: number; score: number }> = [];

  for (const [bin, count] of binCounts.entries()) {
    let neighborScore = count;
    if (!circular) {
      neighborScore += (binCounts.get(bin - 1) ?? 0) + (binCounts.get(bin + 1) ?? 0);
    } else if (numBins === 2) {
      neighborScore += binCounts.get(1 - bin) ?? 0;
    } else if (numBins >= 3) {
      const prevBin = bin === 0 ? numBins - 1 : bin - 1;
      const nextBin = bin === numBins - 1 ? 0 : bin + 1;
      neighborScore += (binCounts.get(prevBin) ?? 0) + (binCounts.get(nextBin) ?? 0);
    }
    scoredBins.push({ bin, score: neighborScore });
  }

  scoredBins.sort((a, b) => b.score - a.score);

  const clusters: SeedCluster[] = [];
  const usedBins = new Set<number>();
  const usedDiags = new Set<number>();

  for (const entry of scoredBins) {
    if (clusters.length >= maxClusters) break;
    if (usedBins.has(entry.bin)) continue;

    // Pick modal exact diagonal within non-consumed [bin - 1, bin, bin + 1]
    const candidateBins =
      circular && numBins > 0
        ? Array.from(
            new Set([mod(entry.bin - 1, numBins), entry.bin, mod(entry.bin + 1, numBins)]),
          )
        : [entry.bin - 1, entry.bin, entry.bin + 1];

    let bestDiag = 0;
    let bestDiagCount = -1;
    for (const b of candidateBins) {
      if (usedBins.has(b)) continue;
      const dMap = binDiagCounts.get(b);
      if (!dMap) continue;
      for (const [d, c] of dMap.entries()) {
        if (usedDiags.has(d)) continue;
        if (c > bestDiagCount) {
          bestDiagCount = c;
          bestDiag = d;
        }
      }
    }

    if (bestDiagCount < 0) continue;

    // Mark adjacent bins as consumed so we don't emit duplicate clusters for the same hit
    usedBins.add(entry.bin);
    if (circular && numBins > 0) {
      usedBins.add(mod(entry.bin - 1, numBins));
      usedBins.add(mod(entry.bin + 1, numBins));
    } else {
      usedBins.add(entry.bin - 1);
      usedBins.add(entry.bin + 1);
    }
    usedDiags.add(bestDiag);

    const anchor = diagAnchor.get(bestDiag) ?? { refPos: Math.max(0, bestDiag), queryPos: 0 };
    clusters.push({
      diagonal: bestDiag,
      hits: entry.score,
      bestAnchorRef: anchor.refPos,
      bestAnchorQuery: anchor.queryPos,
    });
  }

  return clusters;
}

interface RawDpOutput {
  score: number;
  refStart: number; // 0-indexed within refWin
  refEnd: number;   // 0-indexed exclusive within refWin
  readStart: number;
  readEnd: number;
  alignedRef: string;
  alignedRead: string;
  hitBandBoundary: boolean;
}

function baseScore(a: string, b: string, matchScore: number, mismatchScore: number): number {
  if (a === "N" || b === "N") return Math.min(0, Math.floor(mismatchScore / 3));
  if (a === b) return matchScore;
  if (iupacMatchesBase(a, b) || iupacMatchesBase(b, a)) return Math.max(0, Math.floor(matchScore / 2));
  return mismatchScore;
}

/**
 * Fast O(M) ungapped alignment path when a read matches the reference along a single diagonal
 * with zero indels and very few isolated substitutions.
 */
function tryUngappedFastPath(
  refWin: string,
  refWinOffset: number,
  query: string,
  matchScore: number,
  mismatchScore: number,
  mode: "local" | "semi_global" | "global",
): RawDpOutput | null {
  const qLen = query.length;
  if (qLen < 20) return null;
  if (mode === "global" && (refWinOffset !== 0 || refWin.length !== qLen)) return null;
  if (refWinOffset < 0 || refWinOffset + qLen > refWin.length) return null;

  let mismatches = 0;
  let score = 0;
  let windowMismatches = 0;
  const maxMismatches = Math.max(3, Math.floor(qLen * 0.005));

  // Track sliding 8-bp window of mismatches to ensure no hidden micro-indel cluster
  const recentMm = new Uint8Array(qLen);
  const posScores = mode === "local" ? new Int32Array(qLen) : null;

  for (let i = 0; i < qLen; i++) {
    const rCh = refWin[refWinOffset + i];
    const qCh = query[i];
    let stepScore: number;
    if (rCh === qCh && rCh !== "N") {
      stepScore = matchScore;
    } else {
      mismatches++;
      if (mismatches > maxMismatches) return null;
      recentMm[i] = 1;
      windowMismatches++;
      stepScore = baseScore(rCh, qCh, matchScore, mismatchScore);
    }
    score += stepScore;
    if (posScores) posScores[i] = stepScore;
    if (i >= 8) {
      windowMismatches -= recentMm[i - 8];
    }
    if (windowMismatches >= 3) return null;
  }

  // In local mode, run Kadane max-subarray scan to trim any negative-scoring prefix or suffix
  if (mode === "local" && posScores) {
    let bestSum = 0;
    let bestStart = 0;
    let bestEnd = 0;
    let curSum = 0;
    let curStart = 0;
    for (let i = 0; i < qLen; i++) {
      curSum += posScores[i];
      if (curSum <= 0) {
        curSum = 0;
        curStart = i + 1;
      } else if (curSum > bestSum) {
        bestSum = curSum;
        bestStart = curStart;
        bestEnd = i + 1;
      }
    }
    if (bestSum <= 0 || bestEnd <= bestStart) {
      return null;
    }
    return {
      score: bestSum,
      refStart: refWinOffset + bestStart,
      refEnd: refWinOffset + bestEnd,
      readStart: bestStart,
      readEnd: bestEnd,
      alignedRef: refWin.slice(refWinOffset + bestStart, refWinOffset + bestEnd),
      alignedRead: query.slice(bestStart, bestEnd),
      hitBandBoundary: false,
    };
  }

  return {
    score,
    refStart: refWinOffset,
    refEnd: refWinOffset + qLen,
    readStart: 0,
    readEnd: qLen,
    alignedRef: refWin.slice(refWinOffset, refWinOffset + qLen),
    alignedRead: query,
    hitBandBoundary: false,
  };
}

function encodeSeqFast(seq: string): Int8Array {
  const n = seq.length;
  const out = new Int8Array(n);
  for (let i = 0; i < n; i++) {
    const c = seq.charCodeAt(i);
    out[i] = c < 128 ? BASE_TO_2BIT[c] : -1;
  }
  return out;
}

/**
 * Banded Gotoh affine-gap dynamic programming aligner (supports local, semi_global, global).
 *
 * Uses (j, k) band coordinates where:
 *   j in [0..nQ] is the query position,
 *   i = j + diagCenter - W + k is the reference position, for k in [0..2W].
 *
 * Neighbor mapping:
 *   (i - 1, j - 1) -> (j - 1, k)
 *   (i - 1, j)     -> (j,     k - 1)
 *   (i,     j - 1) -> (j - 1, k + 1)
 */
function runBandedGotoh(
  refWin: string,
  query: string,
  diagCenter: number,
  halfBand: number,
  matchScore: number,
  mismatchScore: number,
  gapOpen: number,
  gapExtend: number,
  mode: "local" | "semi_global" | "global",
): RawDpOutput {
  const nR = refWin.length;
  const nQ = query.length;
  const W = Math.max(8, halfBand);
  const bandLen = 2 * W + 1;
  const refCodes = encodeSeqFast(refWin);
  const queryCodes = encodeSeqFast(query);

  let prevM = new Int32Array(bandLen).fill(NEG_INF);
  let prevD = new Int32Array(bandLen).fill(NEG_INF);
  let prevI = new Int32Array(bandLen).fill(NEG_INF);
  let currM = new Int32Array(bandLen).fill(NEG_INF);
  let currD = new Int32Array(bandLen).fill(NEG_INF);
  let currI = new Int32Array(bandLen).fill(NEG_INF);

  const tb = new Uint8Array((nQ + 1) * bandLen);

  // Initialize row j = 0
  const base0 = diagCenter - W;
  for (let k = 0; k < bandLen; k++) {
    const i = base0 + k;
    if (i < 0 || i > nR) continue;
    if (mode === "global") {
      if (i === 0) {
        prevM[k] = 0;
      } else {
        prevD[k] = -(gapOpen + (i - 1) * gapExtend);
        tb[k] = (i === 1 ? STATE_M : STATE_D) << 2;
      }
    } else {
      // semi_global and local: free starting offset in reference
      prevM[k] = 0;
    }
  }

  let bestLocalScore = 0;
  let bestLocalI = 0;
  let bestLocalJ = 0;
  const isLocal = mode === "local";

  for (let j = 1; j <= nQ; j++) {
    currM.fill(NEG_INF);
    currD.fill(NEG_INF);
    currI.fill(NEG_INF);

    const qCode = queryCodes[j - 1];
    const qCh = query[j - 1];
    const baseJ = j + diagCenter - W;
    const rowOff = j * bandLen;

    const kStart = Math.max(0, -baseJ);
    const kEnd = Math.min(bandLen - 1, nR - baseJ);

    for (let k = kStart; k <= kEnd; k++) {
      const i = baseJ + k;

      if (i === 0) {
        if (isLocal) {
          currM[k] = 0;
        } else {
          currI[k] = -(gapOpen + (j - 1) * gapExtend);
          tb[rowOff + k] = (j === 1 ? STATE_M : STATE_I) << 4;
        }
        continue;
      }

      // 1. Deletion in read: (i - 1, j) -> (j, k - 1)
      let dVal = NEG_INF;
      let dSrc = STATE_STOP;
      if (k > 0) {
        const fromM = currM[k - 1] - gapOpen;
        const fromD = currD[k - 1] - gapExtend;
        const fromI = currI[k - 1] - gapOpen;
        if (fromM >= fromD && fromM >= fromI) {
          dVal = fromM;
          dSrc = STATE_M;
        } else if (fromD >= fromI) {
          dVal = fromD;
          dSrc = STATE_D;
        } else {
          dVal = fromI;
          dSrc = STATE_I;
        }
      }

      // 2. Insertion in read: (i, j - 1) -> (j - 1, k + 1)
      let iVal = NEG_INF;
      let iSrc = STATE_STOP;
      if (k + 1 < bandLen) {
        const fromM = prevM[k + 1] - gapOpen;
        const fromI = prevI[k + 1] - gapExtend;
        const fromD = prevD[k + 1] - gapOpen;
        if (fromM >= fromI && fromM >= fromD) {
          iVal = fromM;
          iSrc = STATE_M;
        } else if (fromI >= fromD) {
          iVal = fromI;
          iSrc = STATE_I;
        } else {
          iVal = fromD;
          iSrc = STATE_D;
        }
      }

      // 3. Match/Mismatch: (i - 1, j - 1) -> (j - 1, k)
      const pM = prevM[k];
      const pD = prevD[k];
      const pI = prevI[k];
      let bestPrev = pM;
      let mSrc = STATE_M;
      if (pD > bestPrev) {
        bestPrev = pD;
        mSrc = STATE_D;
      }
      if (pI > bestPrev) {
        bestPrev = pI;
        mSrc = STATE_I;
      }

      const rCode = refCodes[i - 1];
      const sub =
        rCode >= 0 && qCode >= 0
          ? rCode === qCode
            ? matchScore
            : mismatchScore
          : baseScore(refWin[i - 1], qCh, matchScore, mismatchScore);
      let mVal = bestPrev <= NEG_INF / 2 ? NEG_INF : bestPrev + sub;

      if (isLocal) {
        if (mVal <= 0) {
          mVal = 0;
          mSrc = STATE_STOP;
        }
        if (dVal < 0) {
          dVal = NEG_INF;
          dSrc = STATE_STOP;
        }
        if (iVal < 0) {
          iVal = NEG_INF;
          iSrc = STATE_STOP;
        }
        if (mVal > bestLocalScore) {
          bestLocalScore = mVal;
          bestLocalI = i;
          bestLocalJ = j;
        }
      }

      currM[k] = mVal;
      currD[k] = dVal;
      currI[k] = iVal;
      tb[rowOff + k] = mSrc | (dSrc << 2) | (iSrc << 4);
    }

    // Swap DP rows
    const tmpM = prevM;
    prevM = currM;
    currM = tmpM;
    const tmpD = prevD;
    prevD = currD;
    currD = tmpD;
    const tmpI = prevI;
    prevI = currI;
    currI = tmpI;
  }

  // Choose traceback endpoint
  let endI = 0;
  let endJ = 0;
  let endState = STATE_M;
  let bestScore = NEG_INF;

  if (mode === "local") {
    bestScore = bestLocalScore;
    endI = bestLocalI;
    endJ = bestLocalJ;
    endState = STATE_M;
    if (bestScore <= 0) {
      return {
        score: 0,
        refStart: 0,
        refEnd: 0,
        readStart: 0,
        readEnd: 0,
        alignedRef: "",
        alignedRead: "",
        hitBandBoundary: false,
      };
    }
  } else if (mode === "global") {
    endI = nR;
    endJ = nQ;
    const kEnd = endI - (endJ + diagCenter - W);
    if (kEnd < 0 || kEnd >= bandLen) {
      return {
        score: NEG_INF,
        refStart: 0,
        refEnd: nR,
        readStart: 0,
        readEnd: nQ,
        alignedRef: "",
        alignedRead: "",
        hitBandBoundary: true,
      };
    }
    bestScore = prevM[kEnd];
    endState = STATE_M;
    if (prevD[kEnd] > bestScore) {
      bestScore = prevD[kEnd];
      endState = STATE_D;
    }
    if (prevI[kEnd] > bestScore) {
      bestScore = prevI[kEnd];
      endState = STATE_I;
    }
  } else {
    // semi_global: best cell along j = nQ across all i in [0..nR]
    endJ = nQ;
    const baseLast = nQ + diagCenter - W;
    const kStart = Math.max(0, -baseLast);
    const kEnd = Math.min(bandLen - 1, nR - baseLast);
    for (let k = kStart; k <= kEnd; k++) {
      const i = baseLast + k;
      if (prevM[k] > bestScore) {
        bestScore = prevM[k];
        endI = i;
        endState = STATE_M;
      }
      if (prevD[k] > bestScore) {
        bestScore = prevD[k];
        endI = i;
        endState = STATE_D;
      }
      if (prevI[k] > bestScore) {
        bestScore = prevI[k];
        endI = i;
        endState = STATE_I;
      }
    }
  }

  // Traceback
  const refChars: string[] = [];
  const readChars: string[] = [];
  let i = endI;
  let j = endJ;
  let state = endState;
  let hitBandBoundary = false;

  while (true) {
    if (mode === "global" && i === 0 && j === 0) break;
    if (mode === "semi_global" && j === 0) break;
    if (mode === "local" && (i === 0 || j === 0 || state === STATE_STOP)) break;

    const k = i - (j + diagCenter - W);
    if (k < 0 || k >= bandLen) {
      hitBandBoundary = true;
      break;
    }
    // Check if path touched the active band interior edge (excluding natural boundary at i=0 or i=nR)
    if ((k === 0 && i > 0) || (k === bandLen - 1 && i < nR)) {
      hitBandBoundary = true;
    }

    const code = tb[j * bandLen + k];
    if (state === STATE_M) {
      const prevState = code & 3;
      if (mode === "local" && prevState === STATE_STOP) break;
      refChars.push(refWin[i - 1]);
      readChars.push(query[j - 1]);
      i--;
      j--;
      state = prevState;
    } else if (state === STATE_D) {
      const prevState = (code >> 2) & 3;
      refChars.push(refWin[i - 1]);
      readChars.push("-");
      i--;
      state = prevState;
    } else if (state === STATE_I) {
      const prevState = (code >> 4) & 3;
      refChars.push("-");
      readChars.push(query[j - 1]);
      j--;
      state = prevState;
    } else {
      break;
    }
  }

  refChars.reverse();
  readChars.reverse();

  return {
    score: bestScore,
    refStart: i,
    refEnd: endI,
    readStart: j,
    readEnd: endJ,
    alignedRef: refChars.join(""),
    alignedRead: readChars.join(""),
    hitBandBoundary,
  };
}

/**
 * Extract coalesced VariantCall[] and alignment statistics from gapped aligned strings.
 */
export function extractAlignmentVariants(
  alignedRef: string,
  alignedRead: string,
  refStartUnwrapped: number,
  readStart: number,
  refLength: number,
  circular: boolean,
  idPrefix = "var",
): {
  matchLine: string;
  matches: number;
  mismatches: number;
  insertions: number;
  deletions: number;
  identityPercent: number;
  variants: VariantCall[];
} {
  const len = alignedRef.length;
  const matchChars = new Array<string>(len);
  const variants: VariantCall[] = [];

  let matches = 0;
  let mismatches = 0;
  let insertions = 0;
  let deletions = 0;
  let rPos = refStartUnwrapped;
  let qPos = readStart;
  let varIdx = 0;

  let k = 0;
  while (k < len) {
    const rCh = alignedRef[k];
    const qCh = alignedRead[k];

    if (rCh === "-") {
      // Coalesce consecutive insertion in read
      const startQ = qPos;
      let insSeq = "";
      while (k < len && alignedRef[k] === "-") {
        matchChars[k] = " ";
        insSeq += alignedRead[k];
        insertions++;
        qPos++;
        k++;
      }
      const normPos = circular && refLength > 0 ? mod(rPos, refLength) : rPos;
      variants.push({
        id: `${idPrefix}-${++varIdx}`,
        refPos: normPos,
        refEnd: normPos,
        readPos: startQ,
        refBase: "",
        readBase: insSeq,
        type: "insertion",
        impact: "non_coding",
      });
    } else if (qCh === "-") {
      // Coalesce consecutive deletion in read
      const startR = rPos;
      const startQ = qPos;
      let delSeq = "";
      while (k < len && alignedRead[k] === "-") {
        matchChars[k] = " ";
        delSeq += alignedRef[k];
        deletions++;
        rPos++;
        k++;
      }
      const normStart = circular && refLength > 0 ? mod(startR, refLength) : startR;
      const rawEnd = normStart + delSeq.length;
      const normEnd = circular && refLength > 0 && rawEnd > refLength ? mod(rawEnd, refLength) : rawEnd;
      variants.push({
        id: `${idPrefix}-${++varIdx}`,
        refPos: normStart,
        refEnd: normEnd,
        readPos: startQ,
        refBase: delSeq,
        readBase: "",
        type: "deletion",
        impact: "non_coding",
      });
    } else if (rCh === qCh && rCh !== "N") {
      matchChars[k] = "|";
      matches++;
      rPos++;
      qPos++;
      k++;
    } else {
      matchChars[k] = ".";
      mismatches++;
      const normStart = circular && refLength > 0 ? mod(rPos, refLength) : rPos;
      const normEnd = normStart + 1;
      const isAmbig =
        qCh === "N" ||
        rCh === "N" ||
        !/^[ACGT]$/.test(qCh) ||
        !/^[ACGT]$/.test(rCh);
      variants.push({
        id: `${idPrefix}-${++varIdx}`,
        refPos: normStart,
        refEnd: normEnd,
        readPos: qPos,
        refBase: rCh,
        readBase: qCh,
        type: isAmbig ? "ambiguous" : "substitution",
        impact: "non_coding",
      });
      rPos++;
      qPos++;
      k++;
    }
  }

  const identityPercent =
    len > 0 ? Math.round((matches / len) * 10000) / 100 : 0;

  return {
    matchLine: matchChars.join(""),
    matches,
    mismatches,
    insertions,
    deletions,
    identityPercent,
    variants,
  };
}

function alignSingleStrand(
  refIndex: ReferenceKmerIndex,
  refSearch: string,
  query: string,
  strand: 1 | -1,
  readName: string,
  options: Required<
    Pick<
      AlignmentOptions,
      | "mode"
      | "circularReference"
      | "matchScore"
      | "mismatchPenalty"
      | "gapOpenPenalty"
      | "gapExtendPenalty"
    >
  > & { bandWidth?: number },
): AlignmentResult {
  const refLen = refIndex.refLength;
  const qLen = query.length;
  const { mode, circularReference, matchScore } = options;
  const mismatchScore = -Math.abs(options.mismatchPenalty);
  const gapOpen = Math.abs(options.gapOpenPenalty);
  const gapExtend = Math.abs(options.gapExtendPenalty);

  // Full unbanded DP for small problems or explicit global alignment of similar lengths
  const isSmall = refSearch.length * qLen <= 160_000;
  if (mode === "global") {
    const alignGlobalAtRotation = (rot: number): AlignmentResult => {
      const targetRef =
        rot === 0 ? refIndex.ref : refIndex.ref.slice(rot) + refIndex.ref.slice(0, rot);
      const lenDiff = Math.abs(targetRef.length - qLen);
      const minRequiredBand = Math.ceil(lenDiff / 2) + 8;
      const defaultBand =
        options.bandWidth !== undefined
          ? Math.max(options.bandWidth, minRequiredBand)
          : Math.max(
              48,
              minRequiredBand,
              lenDiff + Math.min(256, Math.ceil(Math.max(targetRef.length, qLen) * 0.05)),
            );

      // Try ungapped fast path first when lengths are identical
      let raw =
        targetRef.length === qLen
          ? tryUngappedFastPath(targetRef, 0, query, matchScore, mismatchScore, "global")
          : null;

      if (!raw) {
        const maxLen = Math.max(targetRef.length, qLen);
        let band = targetRef.length * qLen <= 160_000 ? maxLen : Math.min(maxLen, defaultBand);
        band = Math.max(band, minRequiredBand);
        const diagCenter = Math.floor((targetRef.length - qLen) / 2);
        raw = runBandedGotoh(
          targetRef,
          query,
          diagCenter,
          band,
          matchScore,
          mismatchScore,
          gapOpen,
          gapExtend,
          "global",
        );
        if (raw.hitBandBoundary && band < maxLen) {
          band = Math.min(maxLen, Math.max(band * 4, lenDiff + 128));
          raw = runBandedGotoh(
            targetRef,
            query,
            diagCenter,
            band,
            matchScore,
            mismatchScore,
            gapOpen,
            gapExtend,
            "global",
          );
        }
      }

      return buildAlignmentResult(raw, rot, refLen, circularReference, strand, readName);
    };

    if (!circularReference || refLen === 0) {
      return alignGlobalAtRotation(0);
    }

    // For circular global alignment, discover candidate rotation offsets via k-mer seed clusters
    let clusters = findSeedClusters(refIndex, query, 3);
    if (clusters.length === 0 && qLen >= 7 && refLen >= 7) {
      const fallbackIdx = createReferenceKmerIndex(refIndex.ref, true, 7);
      clusters = findSeedClusters(fallbackIdx, query, 3);
    }
    const candidateRots: number[] = [];
    const seenRots = new Set<number>();
    for (const c of clusters.slice(0, 3)) {
      const r = mod(c.diagonal, refLen);
      if (!seenRots.has(r)) {
        seenRots.add(r);
        candidateRots.push(r);
      }
    }
    if (!seenRots.has(0)) {
      candidateRots.push(0);
    }

    let bestGlobal: AlignmentResult | null = null;
    for (const rot of candidateRots) {
      const cand = alignGlobalAtRotation(rot);
      if (!bestGlobal || cand.score > bestGlobal.score) {
        bestGlobal = cand;
      }
    }
    return bestGlobal!;
  }

  if (isSmall) {
    const halfBand = Math.max(refSearch.length, qLen);
    const diagCenter = Math.floor((refSearch.length - qLen) / 2);
    const raw = runBandedGotoh(
      refSearch,
      query,
      diagCenter,
      halfBand,
      matchScore,
      mismatchScore,
      gapOpen,
      gapExtend,
      mode,
    );
    return buildAlignmentResult(raw, 0, refLen, circularReference, strand, readName);
  }

  // K-mer seeded banded alignment
  let clusters = findSeedClusters(refIndex, query, 3);
  if (clusters.length === 0 && qLen >= 7 && refLen >= 7) {
    // Fallback to shorter k=7 seeds for noisy/divergent reads
    const fallbackIdx = createReferenceKmerIndex(refIndex.ref, circularReference, 7);
    clusters = findSeedClusters(fallbackIdx, query, 3);
  }

  if (clusters.length === 0) {
    // Last-resort wide banded scan across reference center
    const band = options.bandWidth ?? Math.min(refSearch.length, 256);
    const raw = runBandedGotoh(
      refSearch,
      query,
      Math.floor((refSearch.length - qLen) / 2),
      band,
      matchScore,
      mismatchScore,
      gapOpen,
      gapExtend,
      mode,
    );
    return buildAlignmentResult(raw, 0, refLen, circularReference, strand, readName);
  }

  const baseBand = options.bandWidth ?? 24;

  let bestResult: AlignmentResult | null = null;

  for (const cluster of clusters) {
    let diag = cluster.diagonal;
    const margin = Math.max(baseBand * 2, 64);

    // For circular references, normalize diag into [0, refLen) and if diag < margin
    // shift into copy 2 (`diag += refLen`) so reads starting just before origin 0
    // are never clamped at index 0.
    if (circularReference) {
      diag = mod(diag, refLen);
      if (diag < margin) {
        diag += refLen;
      }
    }

    let activeRefSearch = refSearch;
    if (circularReference && diag + qLen + margin > activeRefSearch.length) {
      while (activeRefSearch.length < diag + qLen + margin) {
        activeRefSearch += refIndex.ref;
      }
    }

    const winStart = Math.max(0, diag - margin);
    const winEnd = Math.min(activeRefSearch.length, diag + qLen + margin);
    if (winEnd <= winStart) continue;

    const refWin = activeRefSearch.slice(winStart, winEnd);
    const localDiag = diag - winStart;

    let raw = tryUngappedFastPath(
      refWin,
      localDiag,
      query,
      matchScore,
      mismatchScore,
      mode,
    );

    let cand: AlignmentResult;

    if (!raw) {
      raw = runBandedGotoh(
        refWin,
        query,
        localDiag,
        baseBand,
        matchScore,
        mismatchScore,
        gapOpen,
        gapExtend,
        mode,
      );
      cand = buildAlignmentResult(raw, winStart, refLen, circularReference, strand, readName);

      const maxAllowedBand = Math.min(4096, Math.max(refLen, qLen));
      const lenDiff = Math.abs(refLen - qLen);
      const minClusterHits = Math.max(6, clusters[0].hits * 0.08);
      const hasFlankingClusters =
        clusters.length >= 2 && clusters[1].hits >= minClusterHits;
      let clusterGapHint = 0;
      if (hasFlankingClusters) {
        for (const other of clusters) {
          if (other === cluster || other.hits < minClusterHits) continue;
          const rawDiff = circularReference
            ? mod(cluster.diagonal - other.diagonal, refLen)
            : Math.abs(cluster.diagonal - other.diagonal);
          const sep = circularReference ? Math.min(rawDiff, refLen - rawDiff) : rawDiff;
          if (sep <= maxAllowedBand && sep > clusterGapHint) {
            clusterGapHint = sep;
          }
        }
      }
      const lenDiffHint =
        (hasFlankingClusters || raw.hitBandBoundary) &&
        (lenDiff <= Math.min(1024, Math.max(refLen, qLen) * 0.25) ||
          (hasFlankingClusters && lenDiff <= maxAllowedBand))
          ? Math.min(maxAllowedBand, lenDiff)
          : 0;
      const effectiveBandHint = Math.max(lenDiffHint, clusterGapHint);
      const isWeakSecondaryCluster =
        bestResult !== null &&
        bestResult.identityPercent >= 95 &&
        cand.identityPercent < 75 &&
        cluster.hits < clusters[0].hits * 0.4;
      const shouldWiden =
        !isWeakSecondaryCluster &&
        (raw.hitBandBoundary ||
          cand.identityPercent < 72 ||
          (effectiveBandHint > baseBand && cand.variants.length > 0 && cand.identityPercent < 99.5));

      if (shouldWiden) {
        let widerBand = Math.min(
          maxAllowedBand,
          Math.max(baseBand * 8, effectiveBandHint + 128),
        );

        const runWide = (bandToUse: number) => {
          const widerMargin = Math.max(bandToUse * 2, 128);
          let wDiag = diag;
          if (circularReference && wDiag < widerMargin) {
            wDiag += refLen;
          }
          let wideRefSearch = activeRefSearch;
          if (circularReference && wDiag + qLen + widerMargin > wideRefSearch.length) {
            while (wideRefSearch.length < wDiag + qLen + widerMargin) {
              wideRefSearch += refIndex.ref;
            }
          }
          const wStart = Math.max(0, wDiag - widerMargin);
          const wEnd = Math.min(wideRefSearch.length, wDiag + qLen + widerMargin);
          const wRef = wideRefSearch.slice(wStart, wEnd);
          const wRaw = runBandedGotoh(
            wRef,
            query,
            wDiag - wStart,
            bandToUse,
            matchScore,
            mismatchScore,
            gapOpen,
            gapExtend,
            mode,
          );
          return {
            wRaw,
            wCand: buildAlignmentResult(wRaw, wStart, refLen, circularReference, strand, readName),
          };
        };

        const baseIdentity = cand.identityPercent;
        const prevScore = cand.score;
        const { wRaw, wCand } = runWide(widerBand);
        if (wCand.score > cand.score) {
          cand = wCand;
        }
        if (
          wRaw.hitBandBoundary &&
          widerBand < maxAllowedBand &&
          (wCand.identityPercent > baseIdentity + 2 || wCand.score > prevScore)
        ) {
          widerBand = Math.min(maxAllowedBand, widerBand * 3);
          const second = runWide(widerBand);
          if (second.wCand.score > cand.score) {
            cand = second.wCand;
          }
        }
      }
    } else {
      cand = buildAlignmentResult(raw, winStart, refLen, circularReference, strand, readName);
    }

    if (!bestResult || cand.score > bestResult.score) {
      bestResult = cand;
    }

    // Only early-break on an exact, variant-free full-length match so competing repeat copies are compared
    if (
      cand.identityPercent === 100 &&
      cand.variants.length === 0 &&
      cand.alignedRef.length >= qLen
    ) {
      break;
    }
  }

  return (
    bestResult ??
    emptyAlignmentResult(readName, strand)
  );
}

function buildAlignmentResult(
  raw: RawDpOutput,
  winStart: number,
  refLen: number,
  circular: boolean,
  strand: 1 | -1,
  readName: string,
): AlignmentResult {
  const absRefStart = winStart + raw.refStart;
  const absRefEnd = winStart + raw.refEnd;
  const refSpan = absRefEnd - absRefStart;

  let refStart = absRefStart;
  let refEnd = absRefEnd;
  let wrapsOrigin = false;

  if (circular && refLen > 0) {
    const startCopy = Math.floor(absRefStart / refLen);
    const normStart = mod(absRefStart, refLen);
    if (absRefEnd <= (startCopy + 1) * refLen) {
      refStart = normStart;
      refEnd = absRefEnd - startCopy * refLen;
      wrapsOrigin = false;
    } else if (refSpan >= refLen) {
      refStart = normStart;
      refEnd = mod(absRefEnd, refLen);
      wrapsOrigin = true;
    } else {
      refStart = normStart;
      refEnd = mod(absRefEnd, refLen);
      wrapsOrigin = true;
    }
  }

  const stats = extractAlignmentVariants(
    raw.alignedRef,
    raw.alignedRead,
    absRefStart,
    raw.readStart,
    refLen,
    circular,
    `${readName.replace(/[^a-zA-Z0-9_-]/g, "_")}-v`,
  );

  return {
    readName,
    strand,
    refStart,
    refEnd,
    wrapsOrigin,
    readStart: raw.readStart,
    readEnd: raw.readEnd,
    alignedRef: raw.alignedRef,
    alignedRead: raw.alignedRead,
    matchLine: stats.matchLine,
    score: raw.score,
    identityPercent: stats.identityPercent,
    matches: stats.matches,
    mismatches: stats.mismatches,
    insertions: stats.insertions,
    deletions: stats.deletions,
    variants: stats.variants,
  };
}

function emptyAlignmentResult(readName: string, strand: 1 | -1): AlignmentResult {
  return {
    readName,
    strand,
    refStart: 0,
    refEnd: 0,
    wrapsOrigin: false,
    readStart: 0,
    readEnd: 0,
    alignedRef: "",
    alignedRead: "",
    matchLine: "",
    score: 0,
    identityPercent: 0,
    matches: 0,
    mismatches: 0,
    insertions: 0,
    deletions: 0,
    variants: [],
  };
}

export interface PairwiseAlignExtraOptions extends AlignmentOptions {
  readName?: string;
  /** Optional pre-built k-mer index for fast batch alignment against the same reference. */
  referenceIndex?: ReferenceKmerIndex;
}

/**
 * Align a DNA read/query against a reference sequence using k-mer seeded banded Gotoh
 * affine-gap dynamic programming (local Smith-Waterman, semi-global, or global Needleman-Wunsch).
 *
 * Automatically tests forward and reverse-complement orientations when `autoOrient` is true,
 * and seamlessly wraps across circular origin 0 when `circularReference` is true.
 */
export function alignPairwise(
  reference: string,
  read: string,
  options: PairwiseAlignExtraOptions = {},
): AlignmentResult {
  const readName = options.readName ?? "read";
  const cleanRead = normalizeDna(read);
  const cleanRef = options.referenceIndex ? options.referenceIndex.ref : normalizeDna(reference);

  if (cleanRef.length === 0 || cleanRead.length === 0) {
    return emptyAlignmentResult(readName, 1);
  }

  const mode = options.mode ?? "semi_global";
  const autoOrient = options.autoOrient ?? true;
  const circularReference = options.circularReference ?? false;
  const matchScore = options.matchScore ?? 2;
  const mismatchPenalty = options.mismatchPenalty ?? 3;
  const gapOpenPenalty = options.gapOpenPenalty ?? 5;
  const gapExtendPenalty = options.gapExtendPenalty ?? 1;

  const refIndex =
    options.referenceIndex ??
    createReferenceKmerIndex(cleanRef, circularReference, cleanRead.length >= 25 ? 11 : 7);

  const circularCopies =
    circularReference && cleanRef.length > 0
      ? Math.max(2, Math.ceil(cleanRead.length / cleanRef.length) + 1)
      : 1;
  const refSearch = circularReference ? cleanRef.repeat(circularCopies) : cleanRef;
  const normOpts = {
    mode,
    circularReference,
    matchScore,
    mismatchPenalty,
    gapOpenPenalty,
    gapExtendPenalty,
    bandWidth: options.bandWidth,
  };

  if (!autoOrient) {
    return alignSingleStrand(refIndex, refSearch, cleanRead, 1, readName, normOpts);
  }

  const rcRead = reverseComplement(cleanRead, false);

  // Quick seed-based orientation pre-screen for large sequences (all modes incl. global), with low-identity fallback
  if (refSearch.length * cleanRead.length > 160_000) {
    const fwdSeeds = findSeedClusters(refIndex, cleanRead, 1);
    const revSeeds = findSeedClusters(refIndex, rcRead, 1);
    const fwdHits = fwdSeeds[0]?.hits ?? 0;
    const revHits = revSeeds[0]?.hits ?? 0;

    if (fwdHits >= 4 && fwdHits >= revHits * 2) {
      const fwd = alignSingleStrand(refIndex, refSearch, cleanRead, 1, readName, normOpts);
      if (fwd.identityPercent >= 80) return fwd;
      const rev = alignSingleStrand(refIndex, refSearch, rcRead, -1, readName, normOpts);
      return rev.score > fwd.score ? rev : fwd;
    }
    if (revHits >= 4 && revHits >= fwdHits * 2) {
      const rev = alignSingleStrand(refIndex, refSearch, rcRead, -1, readName, normOpts);
      if (rev.identityPercent >= 80) return rev;
      const fwd = alignSingleStrand(refIndex, refSearch, cleanRead, 1, readName, normOpts);
      return rev.score > fwd.score ? rev : fwd;
    }
  }

  const fwd = alignSingleStrand(refIndex, refSearch, cleanRead, 1, readName, normOpts);
  const rev = alignSingleStrand(refIndex, refSearch, rcRead, -1, readName, normOpts);
  return rev.score > fwd.score ? rev : fwd;
}
