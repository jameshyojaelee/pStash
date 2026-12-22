/**
 * Semantic DNA construct diff engine (`diffConstructs`) powering `pstash diff`
 * and the `.dna` / `.pstash` Git diff driver.
 *
 * Reports:
 * - Circular origin-rotation alignment (`circularOffset`)
 * - Exact nucleotide diff hunks (substitutions, insertions, deletions)
 * - CDS amino-acid impact diffs (silent, missense, nonsense, indel, frameshift)
 * - Feature diffs (added, removed, modified)
 * - Primer diffs (added, removed, modified)
 */

import type { Construct, Feature, FeatureSegment, MoleculeType, Primer } from "../types/construct";
import type {
  AminoAcidDiffEntry,
  ConstructDiffResult,
  FeatureDiffEntry,
  SequenceDiffHunk,
} from "../types/protocol";
import { reverseComplementConstruct, rotateOrigin } from "../sequence/operations";
import { extractFeatureSequence, translateCodon, translateDna } from "../sequence/translation";

export interface PrimerDiffEntry {
  status: "added" | "removed" | "modified";
  primerName: string;
  primerA?: Primer;
  primerB?: Primer;
  details?: string;
}

export interface ExtendedConstructDiffResult extends ConstructDiffResult {
  primerDiffs: PrimerDiffEntry[];
  /** True when construct B matched construct A in reverse-complement orientation. */
  reverseComplemented?: boolean;
}

function moleculeFamily(moleculeType: MoleculeType): "dna" | "rna" | "protein" {
  if (moleculeType === "protein") return "protein";
  if (moleculeType === "RNA") return "rna";
  return "dna";
}

const CODING_TYPES = new Set<Feature["type"]>(["CDS", "reporter", "resistance"]);

function isCodingFeature(f: Feature): boolean {
  return (CODING_TYPES.has(f.type) || f.translationTable !== undefined) && f.segments.length > 0;
}

/**
 * Detect whether circular construct B is rotated relative to circular construct A
 * using exact doubled-string search, exhaustive short-sequence scoring (< 30 bp),
 * and sampled k-mer offset voting for longer mutated plasmids.
 * Returns 0 if already aligned or linear.
 */
function detectCircularRotationOffset(seqA: string, seqB: string): number {
  const lenA = seqA.length;
  const lenB = seqB.length;
  if (lenA === 0 || lenB === 0) return 0;
  if (seqA === seqB) return 0;

  // 1. Exact rotation check (O(n), handles any length including < 30 bp and repeated prefixes)
  if (lenA === lenB) {
    const exactIdx = (seqB + seqB).indexOf(seqA);
    if (exactIdx !== -1 && exactIdx < lenB) {
      return exactIdx;
    }
  }

  // 2. Exhaustive rotation scoring for short circular constructs (< 30 bp)
  if (Math.min(lenA, lenB) < 30) {
    const cmpLen = Math.min(lenA, lenB);
    const doubledB = seqB + seqB;
    let zeroMatches = 0;
    let bestOffset = 0;
    let bestMatches = 0;

    for (let offset = 0; offset < lenB; offset++) {
      let matches = 0;
      for (let i = 0; i < cmpLen; i++) {
        if (seqA[i] === doubledB[offset + i]) matches++;
      }
      if (offset === 0) zeroMatches = matches;
      if (matches > bestMatches) {
        bestMatches = matches;
        bestOffset = offset;
      }
    }

    if (
      bestOffset !== 0 &&
      bestMatches > zeroMatches &&
      bestMatches >= Math.ceil(cmpLen * 0.6)
    ) {
      return bestOffset;
    }
    return 0;
  }

  // 3. Pick evenly spaced k-mer probes from seqA and locate each in doubled seqB via native indexOf
  // (immune to step-modulo phase aliasing and repeated prefixes, runs in <0.1ms even on 20 kb plasmids).
  const k = Math.min(15, Math.max(4, Math.floor(Math.min(lenA, lenB) / 3)));
  const numProbes = Math.min(48, Math.max(12, Math.floor(lenA / 60)));
  const doubledB = seqB + seqB.slice(0, k - 1);
  const votes = new Map<number, number>();

  for (let p = 0; p < numProbes; p++) {
    const posA = Math.floor((p * (lenA - k)) / Math.max(1, numProbes - 1));
    const kmer = seqA.slice(posA, posA + k);
    const j = doubledB.indexOf(kmer);
    if (j !== -1 && j < lenB) {
      // Ignore repetitive k-mers that occur more than once in B
      if (doubledB.indexOf(kmer, j + 1) !== -1) continue;
      const offset = ((j - posA) % lenB + lenB) % lenB;
      votes.set(offset, (votes.get(offset) ?? 0) + 1);
    }
  }

  const delta = lenB - lenA;
  const modB = (n: number) => ((n % lenB) + lenB) % lenB;

  if (delta === 0) {
    let bestOffset = 0;
    let bestVotes = 0;
    for (const [offset, count] of votes.entries()) {
      if (count > bestVotes) {
        bestVotes = count;
        bestOffset = offset;
      }
    }

    const zeroVotes = votes.get(0) ?? 0;
    if (bestOffset !== 0 && bestVotes >= Math.max(3, zeroVotes * 2)) {
      return bestOffset;
    }
    return 0;
  }

  // When lengths differ (insertion/deletion of `delta` bp), k-mers before the indel vote for
  // origin offset `O`, while k-mers after the indel vote for `(O + delta) mod lenB`.
  // Score each candidate origin offset by combined prefix+suffix k-mer support and verify
  // boundary alignment so a large insertion near origin doesn't mis-rotate to the post-indel block.
  const candidates = new Set<number>([0]);
  for (const offset of votes.keys()) {
    candidates.add(offset);
    candidates.add(modB(offset - delta));
  }

  let bestOffset = 0;
  let bestScore = -1;
  let zeroScore = 0;

  for (const cand of candidates) {
    const preVotes = votes.get(cand) ?? 0;
    const postVotes = votes.get(modB(cand + delta)) ?? 0;
    const combinedVotes = preVotes + postVotes;
    if (cand === 0) zeroScore = combinedVotes;
    if (combinedVotes > bestScore || (combinedVotes === bestScore && preVotes > (votes.get(bestOffset) ?? 0))) {
      bestScore = combinedVotes;
      bestOffset = cand;
    }
  }

  // Collect top distinct candidate offsets (plus 0) and confirm using prefix+suffix match length
  const rankedCandidates = Array.from(candidates)
    .map((cand) => ({
      cand,
      score: (votes.get(cand) ?? 0) + (votes.get(modB(cand + delta)) ?? 0),
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.cand);
  if (!rankedCandidates.includes(0)) rankedCandidates.push(0);

  const scoreBoundaryMatches = (off: number): number => {
    const rotB = off === 0 ? seqB : seqB.slice(off) + seqB.slice(0, off);
    const minL = Math.min(lenA, lenB);
    let pref = 0;
    while (pref < minL && seqA[pref] === rotB[pref]) pref++;
    let suff = 0;
    while (suff < minL - pref && seqA[lenA - 1 - suff] === rotB[lenB - 1 - suff]) suff++;
    return pref + suff;
  };

  let bestBoundary = -1;
  let chosenOffset = bestOffset;
  for (const cand of rankedCandidates) {
    const candVotes = (votes.get(cand) ?? 0) + (votes.get(modB(cand + delta)) ?? 0);
    if (cand !== 0 && candVotes < Math.max(3, zeroScore)) continue;
    const bm = scoreBoundaryMatches(cand);
    if (bm > bestBoundary || (bm === bestBoundary && cand === 0)) {
      bestBoundary = bm;
      chosenOffset = cand;
    }
  }

  if (chosenOffset !== 0 && bestScore >= Math.max(3, zeroScore * 2)) {
    return chosenOffset;
  }
  // Also allow chosenOffset when boundary matching clearly dominates offset 0 (e.g. rotated + large indel)
  if (
    chosenOffset !== 0 &&
    bestScore >= 3 &&
    bestBoundary > scoreBoundaryMatches(0) + Math.max(20, Math.floor(Math.min(lenA, lenB) * 0.1))
  ) {
    return chosenOffset;
  }
  return 0;
}

/**
 * Compute exact nucleotide diff hunks (substitutions, insertions, deletions) between
 * two DNA strings in fast O(n) for point edits and anchor-guided DP for indels.
 */
function computeSequenceDiffs(
  seqA: string,
  seqB: string,
): { hunks: SequenceDiffHunk[]; matches: number } {
  if (seqA === seqB) {
    return { hunks: [], matches: seqA.length };
  }

  const lenA = seqA.length;
  const lenB = seqB.length;

  // 1. Common prefix & suffix trimming
  let prefix = 0;
  const minLen = Math.min(lenA, lenB);
  while (prefix < minLen && seqA[prefix] === seqB[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    seqA[lenA - 1 - suffix] === seqB[lenB - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = seqA.slice(prefix, lenA - suffix);
  const midB = seqB.slice(prefix, lenB - suffix);

  // Pure insertion or pure deletion
  if (midA.length === 0 && midB.length > 0) {
    return {
      hunks: [
        {
          posA: prefix,
          posB: prefix,
          type: "insertion",
          seqA: "",
          seqB: midB,
        },
      ],
      matches: prefix + suffix,
    };
  }
  if (midB.length === 0 && midA.length > 0) {
    return {
      hunks: [
        {
          posA: prefix,
          posB: prefix,
          type: "deletion",
          seqA: midA,
          seqB: "",
        },
      ],
      matches: prefix + suffix,
    };
  }

  // Same-length fast path (covers point mutations, domestication, codon optimization)
  if (midA.length === midB.length) {
    const hunks: SequenceDiffHunk[] = [];
    let midMatches = 0;
    let i = 0;
    while (i < midA.length) {
      if (midA[i] === midB[i]) {
        midMatches++;
        i++;
        continue;
      }
      const start = i;
      while (i < midA.length && midA[i] !== midB[i]) {
        i++;
      }
      hunks.push({
        posA: prefix + start,
        posB: prefix + start,
        type: "substitution",
        seqA: midA.slice(start, i),
        seqB: midB.slice(start, i),
      });
    }
    return { hunks, matches: prefix + suffix + midMatches };
  }

  // General case (lengths differ): anchor-guided diffing using unique 12-mer anchors
  const anchors = findMonotonicAnchors(midA, midB, 12);
  const hunks: SequenceDiffHunk[] = [];
  let matches = prefix + suffix;
  let curA = 0;
  let curB = 0;

  const segments: Array<{ endA: number; endB: number; anchorLen: number }> = [
    ...anchors.map((a) => ({ endA: a.posA, endB: a.posB, anchorLen: a.len })),
    { endA: midA.length, endB: midB.length, anchorLen: 0 },
  ];

  for (const seg of segments) {
    const subA = midA.slice(curA, seg.endA);
    const subB = midB.slice(curB, seg.endB);

    if (subA.length > 0 || subB.length > 0) {
      const local = diffSmallWindow(subA, subB, prefix + curA, prefix + curB);
      hunks.push(...local.hunks);
      matches += local.matches;
    }

    matches += seg.anchorLen;
    curA = seg.endA + seg.anchorLen;
    curB = seg.endB + seg.anchorLen;
  }

  return { hunks, matches };
}

function findMonotonicAnchors(
  a: string,
  b: string,
  k: number,
): Array<{ posA: number; posB: number; len: number }> {
  if (a.length < k || b.length < k) return [];

  const mapA = new Map<string, number>();
  for (let i = 0; i <= a.length - k; i++) {
    const kmer = a.slice(i, i + k);
    mapA.set(kmer, mapA.has(kmer) ? -1 : i);
  }

  const raw: Array<{ posA: number; posB: number }> = [];
  for (let j = 0; j <= b.length - k; j++) {
    const kmer = b.slice(j, j + k);
    const posA = mapA.get(kmer);
    if (posA !== undefined && posA >= 0) {
      raw.push({ posA, posB: j });
    }
  }
  if (raw.length === 0) return [];

  // Longest increasing subsequence on posA (raw is already sorted by posB)
  const tails: number[] = [];
  const prev = new Int32Array(raw.length).fill(-1);
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i].posA;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (raw[tails[mid]].posA < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i;
  }

  const chain: Array<{ posA: number; posB: number }> = [];
  let idx = tails[tails.length - 1];
  while (idx !== -1) {
    chain.push(raw[idx]);
    idx = prev[idx];
  }
  chain.reverse();

  // Merge adjacent/overlapping anchors along the same diagonal into non-overlapping blocks
  const merged: Array<{ posA: number; posB: number; len: number }> = [];
  for (const pt of chain) {
    const last = merged[merged.length - 1];
    if (!last) {
      merged.push({ posA: pt.posA, posB: pt.posB, len: k });
    } else if (
      pt.posA - last.posA === pt.posB - last.posB &&
      pt.posA <= last.posA + last.len
    ) {
      const newEnd = Math.max(last.posA + last.len, pt.posA + k);
      last.len = newEnd - last.posA;
    } else if (pt.posA >= last.posA + last.len && pt.posB >= last.posB + last.len) {
      merged.push({ posA: pt.posA, posB: pt.posB, len: k });
    }
  }
  return merged;
}

function diffSmallWindow(
  a: string,
  b: string,
  offsetA: number,
  offsetB: number,
): { hunks: SequenceDiffHunk[]; matches: number } {
  if (a.length === 0 && b.length === 0) return { hunks: [], matches: 0 };
  if (a.length === 0) {
    return {
      hunks: [{ posA: offsetA, posB: offsetB, type: "insertion", seqA: "", seqB: b }],
      matches: 0,
    };
  }
  if (b.length === 0) {
    return {
      hunks: [{ posA: offsetA, posB: offsetB, type: "deletion", seqA: a, seqB: "" }],
      matches: 0,
    };
  }
  if (a === b) return { hunks: [], matches: a.length };

  // Use exact Levenshtein DP for manageable gap windows (<= 300 bp), else emit single replacement/indel hunk
  if (a.length * b.length > 90_000) {
    const type: SequenceDiffHunk["type"] =
      a.length === b.length
        ? "substitution"
        : b.length > a.length
          ? "insertion"
          : "deletion";
    return {
      hunks: [{ posA: offsetA, posB: offsetB, type, seqA: a, seqB: b }],
      matches: 0,
    };
  }

  const m = a.length;
  const n = b.length;
  const dp = new Int32Array((m + 1) * (n + 1));
  for (let i = 0; i <= m; i++) dp[i * (n + 1)] = i;
  for (let j = 0; j <= n; j++) dp[j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const subCost = dp[(i - 1) * (n + 1) + (j - 1)] + (a[i - 1] === b[j - 1] ? 0 : 1);
      const delCost = dp[(i - 1) * (n + 1) + j] + 1;
      const insCost = dp[i * (n + 1) + (j - 1)] + 1;
      dp[i * (n + 1) + j] = Math.min(subCost, delCost, insCost);
    }
  }

  // Backtrack edit ops
  const ops: Array<{ op: "M" | "S" | "I" | "D"; i: number; j: number }> = [];
  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    const cur = dp[i * (n + 1) + j];
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && dp[(i - 1) * (n + 1) + (j - 1)] === cur) {
      ops.push({ op: "M", i: i - 1, j: j - 1 });
      i--;
      j--;
    } else if (i > 0 && j > 0 && dp[(i - 1) * (n + 1) + (j - 1)] + 1 === cur) {
      ops.push({ op: "S", i: i - 1, j: j - 1 });
      i--;
      j--;
    } else if (i > 0 && dp[(i - 1) * (n + 1) + j] + 1 === cur) {
      ops.push({ op: "D", i: i - 1, j });
      i--;
    } else {
      ops.push({ op: "I", i, j: j - 1 });
      j--;
    }
  }
  ops.reverse();

  const hunks: SequenceDiffHunk[] = [];
  let matches = 0;
  let k = 0;
  while (k < ops.length) {
    if (ops[k].op === "M") {
      matches++;
      k++;
      continue;
    }
    const opType = ops[k].op;
    const startI = ops[k].i;
    const startJ = ops[k].j;
    let sA = "";
    let sB = "";
    while (k < ops.length && ops[k].op === opType) {
      if (opType === "S") {
        sA += a[ops[k].i];
        sB += b[ops[k].j];
      } else if (opType === "D") {
        sA += a[ops[k].i];
      } else if (opType === "I") {
        sB += b[ops[k].j];
      }
      k++;
    }
    hunks.push({
      posA: offsetA + startI,
      posB: offsetB + startJ,
      type: opType === "S" ? "substitution" : opType === "I" ? "insertion" : "deletion",
      seqA: sA,
      seqB: sB,
    });
  }

  return { hunks, matches };
}

function featureStartCoord(f: Feature): number {
  return f.segments[0]?.start ?? 0;
}

/**
 * Pair items sharing the same group key without collapsing duplicates (e.g., paired `loxP`, `ITR`,
 * `T7 terminator`, or duplicate-named primers). Matches by exact ID first, then closest start coordinate,
 * then remaining items in order.
 */
function pairGroupedItems<T extends { id: string }>(
  itemsA: T[],
  itemsB: T[],
  getStart: (item: T) => number,
): Array<{ a?: T; b?: T; copyIndex: number; totalCopies: number }> {
  const totalCopies = Math.max(itemsA.length, itemsB.length);
  const usedB = new Set<number>();
  const pairs: Array<{ a?: T; b?: T; copyIndex: number; totalCopies: number }> = [];

  // Pass 1: exact ID matches
  const matchedA = new Set<number>();
  for (let i = 0; i < itemsA.length; i++) {
    const idxB = itemsB.findIndex((b, j) => !usedB.has(j) && b.id === itemsA[i].id);
    if (idxB !== -1) {
      matchedA.add(i);
      usedB.add(idxB);
      pairs.push({ a: itemsA[i], b: itemsB[idxB], copyIndex: i + 1, totalCopies });
    }
  }

  // Pass 2: match remaining A items to closest unused B item by start coordinate
  for (let i = 0; i < itemsA.length; i++) {
    if (matchedA.has(i)) continue;
    let bestJ = -1;
    let bestDist = Infinity;
    const sA = getStart(itemsA[i]);
    for (let j = 0; j < itemsB.length; j++) {
      if (usedB.has(j)) continue;
      const dist = Math.abs(getStart(itemsB[j]) - sA);
      if (dist < bestDist) {
        bestDist = dist;
        bestJ = j;
      }
    }
    if (bestJ !== -1) {
      usedB.add(bestJ);
      pairs.push({ a: itemsA[i], b: itemsB[bestJ], copyIndex: i + 1, totalCopies });
    } else {
      pairs.push({ a: itemsA[i], copyIndex: i + 1, totalCopies });
    }
  }

  // Pass 3: remaining unmatched B items
  let extraIdx = itemsA.length;
  for (let j = 0; j < itemsB.length; j++) {
    if (usedB.has(j)) continue;
    extraIdx += 1;
    pairs.push({ b: itemsB[j], copyIndex: extraIdx, totalCopies });
  }

  return pairs;
}

function normalizeFeatureSegments(
  segments: readonly FeatureSegment[],
  seqLen: number,
): FeatureSegment[] {
  const expanded: FeatureSegment[] = [];
  if (seqLen === 0) return expanded;
  for (const seg of segments) {
    if (seg.start <= seg.end) {
      const s = Math.max(0, Math.min(seqLen, seg.start));
      const e = Math.max(0, Math.min(seqLen, seg.end));
      if (e > s) expanded.push({ start: s, end: e });
    } else {
      if (seg.start < seqLen) expanded.push({ start: seg.start, end: seqLen });
      if (seg.end > 0) expanded.push({ start: 0, end: Math.min(seqLen, seg.end) });
    }
  }
  const merged: FeatureSegment[] = [];
  for (const seg of expanded) {
    const prev = merged[merged.length - 1];
    if (prev && prev.end === seg.start) {
      prev.end = seg.end;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

/**
 * Align two differing protein substrings with Gotoh affine-gap DP (match=0, mismatch=2,
 * gapOpen=3, gapExtend=1) so co-occurring upstream/downstream substitutions and indels
 * are separated cleanly instead of misaligning the entire region between them.
 */
function alignProteinInFrame(
  featureName: string,
  protA: string,
  protB: string,
): AminoAcidDiffEntry[] {
  const diffs: AminoAcidDiffEntry[] = [];
  if (protA === protB) return diffs;

  let prefix = 0;
  const minLen = Math.min(protA.length, protB.length);
  while (prefix < minLen && protA[prefix] === protB[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    protA[protA.length - 1 - suffix] === protB[protB.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midA = protA.slice(prefix, protA.length - suffix);
  const midB = protB.slice(prefix, protB.length - suffix);

  if (midA.length === 0 && midB.length > 0) {
    const resNum = prefix + 1;
    const refAa = protA[prefix] ?? "-";
    const altAa = midB[0] ?? "-";
    diffs.push({
      featureName,
      residueNumber: resNum,
      refAa,
      altAa,
      notation: `${refAa}${resNum}ins${midB.length}`,
      kind: "indel",
    });
    for (let k = 0; k < midB.length; k++) {
      const insPos = prefix + k;
      if (midB[k] === "*" && insPos < protB.length - 1) {
        diffs.push({
          featureName,
          residueNumber: insPos + 1,
          refAa: "-",
          altAa: "*",
          notation: `-${insPos + 1}*`,
          kind: "nonsense",
        });
      }
    }
    return diffs;
  }

  if (midB.length === 0 && midA.length > 0) {
    const resNum = prefix + 1;
    const refAa = midA[0] ?? "-";
    const altAa = protB[prefix] ?? "-";
    diffs.push({
      featureName,
      residueNumber: resNum,
      refAa,
      altAa,
      notation: `${refAa}${resNum}del${midA.length}`,
      kind: "indel",
    });
    return diffs;
  }

  const m = midA.length;
  const n = midB.length;

  // Fallback for huge differing regions: anchor-guided diffing on protein strings
  if (m * n > 250_000) {
    const { hunks } = computeSequenceDiffs(midA, midB);
    for (const h of hunks) {
      if (h.type === "substitution") {
        for (let k = 0; k < Math.min(h.seqA.length, h.seqB.length); k++) {
          const aaA = h.seqA[k];
          const aaB = h.seqB[k];
          if (aaA === aaB) continue;
          const resNum = prefix + h.posA + k + 1;
          diffs.push({
            featureName,
            residueNumber: resNum,
            refAa: aaA,
            altAa: aaB,
            notation: `${aaA}${resNum}${aaB}`,
            kind: aaB === "*" || aaA === "*" ? "nonsense" : "missense",
          });
        }
      } else if (h.type === "insertion") {
        const resNum = prefix + h.posA + 1;
        const refAa = protA[prefix + h.posA] ?? "-";
        const altAa = h.seqB[0] ?? "-";
        diffs.push({
          featureName,
          residueNumber: resNum,
          refAa,
          altAa,
          notation: `${refAa}${resNum}ins${h.seqB.length}`,
          kind: "indel",
        });
        for (let k = 0; k < h.seqB.length; k++) {
          const insPos = prefix + h.posB + k;
          if (h.seqB[k] === "*" && insPos < protB.length - 1) {
            diffs.push({
              featureName,
              residueNumber: insPos + 1,
              refAa: "-",
              altAa: "*",
              notation: `-${insPos + 1}*`,
              kind: "nonsense",
            });
          }
        }
      } else {
        const resNum = prefix + h.posA + 1;
        const refAa = h.seqA[0] ?? "-";
        const altAa = protB[prefix + h.posB] ?? "-";
        diffs.push({
          featureName,
          residueNumber: resNum,
          refAa,
          altAa,
          notation: `${refAa}${resNum}del${h.seqA.length}`,
          kind: "indel",
        });
      }
    }
    return diffs;
  }

  const INF = 1e9;
  const SUB_COST = 2;
  const GAP_OPEN = 3;
  const GAP_EXT = 1;
  const cols = n + 1;
  const M = new Int32Array((m + 1) * cols).fill(INF);
  const D = new Int32Array((m + 1) * cols).fill(INF);
  const I = new Int32Array((m + 1) * cols).fill(INF);

  M[0] = 0;
  for (let i = 1; i <= m; i++) {
    D[i * cols] = GAP_OPEN + (i - 1) * GAP_EXT;
  }
  for (let j = 1; j <= n; j++) {
    I[j] = GAP_OPEN + (j - 1) * GAP_EXT;
  }

  for (let i = 1; i <= m; i++) {
    const row = i * cols;
    const prevRow = (i - 1) * cols;
    const chA = midA[i - 1];
    for (let j = 1; j <= n; j++) {
      const idx = row + j;
      const diag = prevRow + (j - 1);
      const up = prevRow + j;
      const left = row + (j - 1);

      const sub = chA === midB[j - 1] ? 0 : SUB_COST;
      M[idx] = Math.min(M[diag], D[diag], I[diag]) + sub;
      D[idx] = Math.min(M[up] + GAP_OPEN, D[up] + GAP_EXT, I[up] + GAP_OPEN);
      I[idx] = Math.min(M[left] + GAP_OPEN, I[left] + GAP_EXT, D[left] + GAP_OPEN);
    }
  }

  // Backtrack optimal affine-gap edit script
  const ops: Array<{ op: "M" | "S" | "D" | "I"; i: number; j: number }> = [];
  let i = m;
  let j = n;
  let state: "M" | "D" | "I";
  const endIdx = m * cols + n;
  if (M[endIdx] <= D[endIdx] && M[endIdx] <= I[endIdx]) state = "M";
  else if (D[endIdx] <= I[endIdx]) state = "D";
  else state = "I";

  while (i > 0 || j > 0) {
    const idx = i * cols + j;
    if (state === "M") {
      const sub = midA[i - 1] === midB[j - 1] ? 0 : SUB_COST;
      ops.push({ op: sub === 0 ? "M" : "S", i: i - 1, j: j - 1 });
      const diag = (i - 1) * cols + (j - 1);
      const target = M[idx] - sub;
      if (M[diag] === target) state = "M";
      else if (D[diag] === target) state = "D";
      else state = "I";
      i--;
      j--;
    } else if (state === "D") {
      ops.push({ op: "D", i: i - 1, j });
      const up = (i - 1) * cols + j;
      if (D[up] + GAP_EXT === D[idx]) state = "D";
      else if (M[up] + GAP_OPEN === D[idx]) state = "M";
      else state = "I";
      i--;
    } else {
      ops.push({ op: "I", i, j: j - 1 });
      const left = i * cols + (j - 1);
      if (I[left] + GAP_EXT === I[idx]) state = "I";
      else if (M[left] + GAP_OPEN === I[idx]) state = "M";
      else state = "D";
      j--;
    }
  }
  ops.reverse();

  let k = 0;
  while (k < ops.length) {
    const cur = ops[k];
    if (cur.op === "M") {
      k++;
      continue;
    }
    if (cur.op === "S") {
      const resNum = prefix + cur.i + 1;
      const aaA = midA[cur.i];
      const aaB = midB[cur.j];
      diffs.push({
        featureName,
        residueNumber: resNum,
        refAa: aaA,
        altAa: aaB,
        notation: `${aaA}${resNum}${aaB}`,
        kind: aaB === "*" || aaA === "*" ? "nonsense" : "missense",
      });
      k++;
      continue;
    }
    if (cur.op === "D") {
      const startI = cur.i;
      const startJ = cur.j;
      let runLen = 0;
      while (k < ops.length && ops[k].op === "D") {
        runLen++;
        k++;
      }
      const resNum = prefix + startI + 1;
      const refAa = midA[startI] ?? "-";
      const altAa = protB[prefix + startJ] ?? "-";
      diffs.push({
        featureName,
        residueNumber: resNum,
        refAa,
        altAa,
        notation: `${refAa}${resNum}del${runLen}`,
        kind: "indel",
      });
      continue;
    }
    // cur.op === "I"
    const startI = cur.i;
    const startJ = cur.j;
    let runLen = 0;
    while (k < ops.length && ops[k].op === "I") {
      runLen++;
      k++;
    }
    const resNum = prefix + startI + 1;
    const refAa = protA[prefix + startI] ?? "-";
    const altAa = midB[startJ] ?? "-";
    diffs.push({
      featureName,
      residueNumber: resNum,
      refAa,
      altAa,
      notation: `${refAa}${resNum}ins${runLen}`,
      kind: "indel",
    });
    for (let r = 0; r < runLen; r++) {
      const insPos = prefix + startJ + r;
      if (midB[startJ + r] === "*" && insPos < protB.length - 1) {
        diffs.push({
          featureName,
          residueNumber: insPos + 1,
          refAa: "-",
          altAa: "*",
          notation: `-${insPos + 1}*`,
          kind: "nonsense",
        });
      }
    }
  }

  return diffs;
}

function compareCodingFeatures(
  constructA: Construct,
  constructB: Construct,
): AminoAcidDiffEntry[] {
  if (constructA.moleculeType === "protein" || constructB.moleculeType === "protein") {
    return [];
  }
  const diffs: AminoAcidDiffEntry[] = [];
  const codingA = constructA.features.filter(isCodingFeature);
  const codingB = constructB.features.filter(isCodingFeature);

  // Group coding features by (name, type) so duplicate-named CDSs are paired cleanly rather than collapsed
  const groupsA = new Map<string, Feature[]>();
  const groupsB = new Map<string, Feature[]>();
  for (const f of codingA) {
    const k = `${f.name.toLowerCase()}::${f.type}`;
    const arr = groupsA.get(k) ?? [];
    arr.push(f);
    groupsA.set(k, arr);
  }
  for (const f of codingB) {
    const k = `${f.name.toLowerCase()}::${f.type}`;
    const arr = groupsB.get(k) ?? [];
    arr.push(f);
    groupsB.set(k, arr);
  }

  const pairedCoding: Array<{ featA: Feature; featB: Feature }> = [];
  const usedBIds = new Set<string>();
  for (const [k, listA] of groupsA.entries()) {
    const listB = groupsB.get(k) ?? [];
    for (const pair of pairGroupedItems(listA, listB, featureStartCoord)) {
      if (pair.a && pair.b) {
        pairedCoding.push({ featA: pair.a, featB: pair.b });
        usedBIds.add(pair.b.id);
      } else if (pair.a) {
        const byId = codingB.find((f) => f.id === pair.a!.id && !usedBIds.has(f.id));
        if (byId) {
          pairedCoding.push({ featA: pair.a, featB: byId });
          usedBIds.add(byId.id);
        }
      }
    }
  }

  for (const { featA, featB } of pairedCoding) {
    const dnaA = extractFeatureSequence(constructA, featA).toUpperCase();
    const dnaB = extractFeatureSequence(constructB, featB).toUpperCase();
    if (dnaA === dnaB) continue;

    const tableId = featA.translationTable ?? featB.translationTable ?? 1;
    const lenDelta = dnaB.length - dnaA.length;

    if (lenDelta === 0) {
      const codonCount = Math.floor(dnaA.length / 3);
      for (let c = 0; c < codonCount; c++) {
        const cA = dnaA.slice(c * 3, c * 3 + 3);
        const cB = dnaB.slice(c * 3, c * 3 + 3);
        if (cA === cB) continue;

        const aaA = translateCodon(cA, tableId);
        const aaB = translateCodon(cB, tableId);
        const resNum = c + 1;

        if (aaA === aaB) {
          diffs.push({
            featureName: featA.name,
            residueNumber: resNum,
            refAa: aaA,
            altAa: aaB,
            notation: `${aaA}${resNum}${aaB}`,
            kind: "silent",
          });
        } else if (aaB === "*" || aaA === "*") {
          diffs.push({
            featureName: featA.name,
            residueNumber: resNum,
            refAa: aaA,
            altAa: aaB,
            notation: `${aaA}${resNum}${aaB}`,
            kind: "nonsense",
          });
        } else {
          diffs.push({
            featureName: featA.name,
            residueNumber: resNum,
            refAa: aaA,
            altAa: aaB,
            notation: `${aaA}${resNum}${aaB}`,
            kind: "missense",
          });
        }
      }
    } else {
      const protA = translateDna(dnaA, { table: tableId, includeStopSymbol: true });
      const protB = translateDna(dnaB, { table: tableId, includeStopSymbol: true });

      if (lenDelta % 3 !== 0) {
        // Locate the first frameshifting DNA hunk so upstream in-frame mutations are reported accurately
        const { hunks } = computeSequenceDiffs(dnaA, dnaB);
        const fsHunk = hunks.find((h) => (h.seqB.length - h.seqA.length) % 3 !== 0);
        const fsCodonFloor = fsHunk ? Math.floor(fsHunk.posA / 3) : 0;

        // Report any upstream point mutations occurring strictly before the frameshift codon
        if (fsHunk && fsHunk.posA === fsHunk.posB && fsCodonFloor > 0) {
          for (let c = 0; c < fsCodonFloor; c++) {
            const cA = dnaA.slice(c * 3, c * 3 + 3);
            const cB = dnaB.slice(c * 3, c * 3 + 3);
            if (cA === cB) continue;
            const aaA = translateCodon(cA, tableId);
            const aaB = translateCodon(cB, tableId);
            const resNum = c + 1;
            if (aaA === aaB) {
              diffs.push({
                featureName: featA.name,
                residueNumber: resNum,
                refAa: aaA,
                altAa: aaB,
                notation: `${aaA}${resNum}${aaB}`,
                kind: "silent",
              });
            } else {
              diffs.push({
                featureName: featA.name,
                residueNumber: resNum,
                refAa: aaA,
                altAa: aaB,
                notation: `${aaA}${resNum}${aaB}`,
                kind: aaB === "*" || aaA === "*" ? "nonsense" : "missense",
              });
            }
          }
        }

        let firstDiff = fsCodonFloor;
        const minP = Math.min(protA.length, protB.length);
        while (firstDiff < minP && protA[firstDiff] === protB[firstDiff]) {
          firstDiff++;
        }
        const resNum = firstDiff + 1;
        const refAa = protA[firstDiff] ?? "-";
        const altAa = protB[firstDiff] ?? "-";

        diffs.push({
          featureName: featA.name,
          residueNumber: resNum,
          refAa,
          altAa,
          notation: `${refAa}${resNum}fs`,
          kind: "frameshift",
        });
      } else {
        diffs.push(...alignProteinInFrame(featA.name, protA, protB));
      }
    }
  }

  return diffs;
}

function compareFeatures(constructA: Construct, constructB: Construct): FeatureDiffEntry[] {
  const diffs: FeatureDiffEntry[] = [];
  const groupsA = new Map<string, Feature[]>();
  const groupsB = new Map<string, Feature[]>();

  for (const f of constructA.features) {
    const k = `${f.name.toLowerCase()}::${f.type}`;
    const arr = groupsA.get(k) ?? [];
    arr.push(f);
    groupsA.set(k, arr);
  }
  for (const f of constructB.features) {
    const k = `${f.name.toLowerCase()}::${f.type}`;
    const arr = groupsB.get(k) ?? [];
    arr.push(f);
    groupsB.set(k, arr);
  }

  const allKeys = new Set<string>([...groupsA.keys(), ...groupsB.keys()]);
  for (const key of allKeys) {
    const listA = groupsA.get(key) ?? [];
    const listB = groupsB.get(key) ?? [];
    const pairs = pairGroupedItems(listA, listB, featureStartCoord);

    for (const { a: fA, b: fB, copyIndex, totalCopies } of pairs) {
      const copyTag = totalCopies > 1 ? ` (copy #${copyIndex})` : "";
      if (fA && !fB) {
        diffs.push({
          status: "removed",
          featureName: fA.name,
          featureA: fA,
          details: `Removed ${fA.type} feature "${fA.name}"${copyTag}.`,
        });
      } else if (!fA && fB) {
        diffs.push({
          status: "added",
          featureName: fB.name,
          featureB: fB,
          details: `Added ${fB.type} feature "${fB.name}"${copyTag}.`,
        });
      } else if (fA && fB) {
        const segsA = JSON.stringify(
          normalizeFeatureSegments(fA.segments, constructA.sequence.length),
        );
        const segsB = JSON.stringify(
          normalizeFeatureSegments(fB.segments, constructB.sequence.length),
        );
        const seqA = extractFeatureSequence(constructA, fA).toUpperCase();
        const seqB = extractFeatureSequence(constructB, fB).toUpperCase();
        if (segsA !== segsB || fA.strand !== fB.strand || seqA !== seqB) {
          const reasons: string[] = [];
          if (segsA !== segsB) reasons.push("coordinates changed");
          if (fA.strand !== fB.strand) reasons.push(`strand ${fA.strand} → ${fB.strand}`);
          if (seqA !== seqB) reasons.push(`sequence changed (${seqA.length} bp → ${seqB.length} bp)`);
          diffs.push({
            status: "modified",
            featureName: fA.name,
            featureA: fA,
            featureB: fB,
            details: `${reasons.join("; ")}${copyTag}`,
          });
        }
      }
    }
  }

  return diffs;
}

function comparePrimers(constructA: Construct, constructB: Construct): PrimerDiffEntry[] {
  const diffs: PrimerDiffEntry[] = [];
  const groupsA = new Map<string, Primer[]>();
  const groupsB = new Map<string, Primer[]>();

  for (const p of constructA.primers) {
    const k = p.name.toLowerCase();
    const arr = groupsA.get(k) ?? [];
    arr.push(p);
    groupsA.set(k, arr);
  }
  for (const p of constructB.primers) {
    const k = p.name.toLowerCase();
    const arr = groupsB.get(k) ?? [];
    arr.push(p);
    groupsB.set(k, arr);
  }

  const allKeys = new Set<string>([...groupsA.keys(), ...groupsB.keys()]);
  for (const key of allKeys) {
    const listA = groupsA.get(key) ?? [];
    const listB = groupsB.get(key) ?? [];
    const pairs = pairGroupedItems(listA, listB, (p) => p.start);

    for (const { a: pA, b: pB, copyIndex, totalCopies } of pairs) {
      const copyTag = totalCopies > 1 ? ` (copy #${copyIndex})` : "";
      if (pA && !pB) {
        diffs.push({
          status: "removed",
          primerName: pA.name,
          primerA: pA,
          details: `Removed primer "${pA.name}"${copyTag}.`,
        });
      } else if (!pA && pB) {
        diffs.push({
          status: "added",
          primerName: pB.name,
          primerB: pB,
          details: `Added primer "${pB.name}" (${pB.sequence.length} nt)${copyTag}.`,
        });
      } else if (
        pA &&
        pB &&
        (pA.sequence.toUpperCase() !== pB.sequence.toUpperCase() ||
          pA.start !== pB.start ||
          pA.end !== pB.end ||
          pA.strand !== pB.strand)
      ) {
        diffs.push({
          status: "modified",
          primerName: pA.name,
          primerA: pA,
          primerB: pB,
          details:
            (pA.sequence.toUpperCase() !== pB.sequence.toUpperCase()
              ? "primer sequence changed"
              : "primer binding coordinates changed") + copyTag,
        });
      }
    }
  }

  return diffs;
}

/**
 * Compute a semantic DNA, CDS amino-acid, feature, and primer diff between two constructs.
 * Automatically aligns circular origin rotations when both constructs are circular.
 */
export function diffConstructs(
  constructA: Construct,
  constructB: Construct,
): ExtendedConstructDiffResult {
  if (moleculeFamily(constructA.moleculeType) !== moleculeFamily(constructB.moleculeType)) {
    throw new Error(
      `Cannot diff constructs with incompatible molecule types: ${constructA.moleculeType} vs ${constructB.moleculeType}`,
    );
  }

  const seqA = constructA.sequence.toUpperCase();
  const rawSeqB = constructB.sequence.toUpperCase();
  const bothCircular = constructA.topology === "circular" && constructB.topology === "circular";

  let alignedB = constructB;
  let circularOffset = 0;
  let reverseComplemented = false;

  if (bothCircular) {
    circularOffset = detectCircularRotationOffset(seqA, rawSeqB);
    if (circularOffset !== 0) {
      alignedB = rotateOrigin(constructB, circularOffset);
    }
  }

  let seqB = alignedB.sequence.toUpperCase();
  let { hunks: sequenceDiffs, matches } = computeSequenceDiffs(seqA, seqB);
  const maxLen = Math.max(seqA.length, seqB.length);

  // For dsDNA constructs, check reverse-complement orientation when forward orientation does not
  // align closely (handles exact RC, RC + circular rotation, and RC + SNPs / indels).
  if (
    seqA !== seqB &&
    constructA.moleculeType === "dsDNA" &&
    constructB.moleculeType === "dsDNA" &&
    seqA.length > 0 &&
    rawSeqB.length > 0 &&
    (maxLen === 0 || matches / maxLen < 0.85)
  ) {
    const rcConstructB = reverseComplementConstruct(constructB);
    const rawRcSeqB = rcConstructB.sequence.toUpperCase();
    const rcOffset = bothCircular ? detectCircularRotationOffset(seqA, rawRcSeqB) : 0;
    const rcSeqB =
      rcOffset !== 0 ? rawRcSeqB.slice(rcOffset) + rawRcSeqB.slice(0, rcOffset) : rawRcSeqB;
    const rcDiff = computeSequenceDiffs(seqA, rcSeqB);
    const rcIdentity = maxLen === 0 ? 1 : rcDiff.matches / maxLen;
    if (
      seqA === rcSeqB ||
      (rcDiff.matches > matches &&
        rcIdentity >= 0.6 &&
        rcDiff.matches >= matches + Math.max(5, Math.floor(maxLen * 0.05)))
    ) {
      reverseComplemented = true;
      circularOffset = rcOffset;
      alignedB = rcOffset !== 0 ? rotateOrigin(rcConstructB, rcOffset) : rcConstructB;
      seqB = rcSeqB;
      sequenceDiffs = rcDiff.hunks;
      matches = rcDiff.matches;
    }
  }

  const identicalSequence = seqA === seqB;
  const lengthDelta = seqB.length - seqA.length;
  const identityPercent =
    maxLen === 0 ? 100 : Math.round((matches / maxLen) * 10000) / 100;

  const aminoAcidDiffs = compareCodingFeatures(constructA, alignedB);
  const featureDiffs = compareFeatures(constructA, alignedB);
  const primerDiffs = comparePrimers(constructA, alignedB);

  const summaryParts: string[] = [];
  if (identicalSequence) {
    if (reverseComplemented && circularOffset !== 0) {
      summaryParts.push(
        `Identical circular DNA sequence (${seqA.length} bp, reverse-complemented and rotated by ${circularOffset} bp)`,
      );
    } else if (reverseComplemented) {
      summaryParts.push(
        `Identical ${constructA.topology === "circular" ? "circular " : ""}DNA sequence (${seqA.length} bp, reverse-complemented)`,
      );
    } else if (circularOffset !== 0) {
      summaryParts.push(
        `Identical circular DNA sequence (${seqA.length} bp, rotated by ${circularOffset} bp)`,
      );
    } else {
      summaryParts.push(`Identical DNA sequence (${seqA.length} bp)`);
    }
  } else {
    summaryParts.push(
      `${sequenceDiffs.length} DNA edit${sequenceDiffs.length === 1 ? "" : "s"} (${identityPercent.toFixed(2)}% identity, ${lengthDelta >= 0 ? "+" : ""}${lengthDelta} bp)`,
    );
  }

  if (aminoAcidDiffs.length > 0) {
    const nonSilent = aminoAcidDiffs.filter((d) => d.kind !== "silent");
    const silentCount = aminoAcidDiffs.length - nonSilent.length;
    if (nonSilent.length > 0) {
      summaryParts.push(
        `CDS changes: ${nonSilent.map((d) => `${d.featureName} ${d.notation} (${d.kind})`).slice(0, 5).join(", ")}`,
      );
    }
    if (silentCount > 0) {
      summaryParts.push(`${silentCount} silent synonymous codon change${silentCount === 1 ? "" : "s"}`);
    }
  }

  if (featureDiffs.length > 0) {
    summaryParts.push(`${featureDiffs.length} feature diff${featureDiffs.length === 1 ? "" : "s"}`);
  }
  if (primerDiffs.length > 0) {
    summaryParts.push(`${primerDiffs.length} primer diff${primerDiffs.length === 1 ? "" : "s"}`);
  }

  return {
    constructA: {
      id: constructA.id,
      name: constructA.name,
      length: seqA.length,
      topology: constructA.topology,
    },
    constructB: {
      id: constructB.id,
      name: constructB.name,
      length: seqB.length,
      topology: constructB.topology,
    },
    identicalSequence,
    reverseComplemented,
    lengthDelta,
    identityPercent,
    circularOffset,
    sequenceDiffs,
    aminoAcidDiffs,
    featureDiffs,
    primerDiffs,
    summary: summaryParts.join(" | "),
  };
}
