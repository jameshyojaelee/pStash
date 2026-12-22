/**
 * Local Vault & Custom FASTA BLAST Engine (`runLocalBlast`) + NCBI Remote BLAST Client.
 *
 * Implements fast seed-and-extend local alignment across all constructs in a vault:
 * - `blastn`: 11-mer seed index (circular-aware across origin, scans both +1 and -1 strands)
 * - `blastp`: 3-mer protein seed index with BLOSUM62 scoring
 * - `blastx`: 6-frame translated DNA query vs. protein subjects
 * - Computes Karlin-Altschul bit-score, E-value, % identity, query coverage, and gapped alignment
 */

import type { Construct } from "../types/index";
import type { HttpTransport } from "../integrations/notion";
import { reverseComplement } from "../sequence/iupac";
import { translateDna } from "../sequence/translation";
import { alignPairwise } from "./pairwise";

export type BlastProgram = "blastn" | "blastp" | "blastx";

export interface LocalBlastOptions {
  program?: BlastProgram;
  /** Word size (default: 11 for blastn, 3 for blastp/blastx). */
  wordSize?: number;
  /** Maximum E-value cutoff (default: 10). */
  maxEValue?: number;
  /** Minimum % identity filter (default: 50). */
  minIdentityPercent?: number;
  /** Maximum HSP hits returned (default: 25). */
  maxHits?: number;
  /** Exclude a subject construct ID (e.g. avoid trivial self-hit if desired). */
  excludeConstructId?: string;
}

export interface BlastHspHit {
  subjectId: string;
  subjectName: string;
  subjectLength: number;
  program: BlastProgram;
  strand: 1 | -1;
  frame?: number;
  /** 0-indexed half-open query span. */
  queryStart: number;
  queryEnd: number;
  /** 0-indexed half-open subject span (modulo subjectLength for circular). */
  subjectStart: number;
  subjectEnd: number;
  /** True when the HSP spans across circular origin 0 (including full-circle hits). */
  wrapsOrigin?: boolean;
  alignmentLength: number;
  matches: number;
  mismatches: number;
  gaps: number;
  identityPercent: number;
  queryCoveragePercent: number;
  rawScore: number;
  bitScore: number;
  eValue: number;
  alignedQuery: string;
  matchLine: string;
  alignedSubject: string;
}

export interface LocalBlastResult {
  program: BlastProgram;
  queryLength: number;
  databaseSize: number;
  subjectsScanned: number;
  elapsedMs: number;
  hits: BlastHspHit[];
}

// ---------------------------------------------------------------------------
// Standard NCBI BLOSUM62 Matrix (Henikoff & Henikoff 1992) & Protein Local SW
// ---------------------------------------------------------------------------

const BLOSUM62_ALPHABET = "ARNDCQEGHILKMFPSTWYV";
const BLOSUM62_INDEX: Readonly<Record<string, number>> = Object.fromEntries(
  [...BLOSUM62_ALPHABET].map((aa, i) => [aa, i]),
);

const BLOSUM62_MATRIX: readonly (readonly number[])[] = [
  // A   R   N   D   C   Q   E   G   H   I   L   K   M   F   P   S   T   W   Y   V
  [  4, -1, -2, -2,  0, -1, -1,  0, -2, -1, -1, -1, -1, -2, -1,  1,  0, -3, -2,  0], // A
  [ -1,  5,  0, -2, -3,  1,  0, -2,  0, -3, -2,  2, -1, -3, -2, -1, -1, -3, -2, -3], // R
  [ -2,  0,  6,  1, -3,  0,  0,  0,  1, -3, -3,  0, -2, -3, -2,  1,  0, -4, -2, -3], // N
  [ -2, -2,  1,  6, -3,  0,  2, -1, -1, -3, -4, -1, -3, -3, -1,  0, -1, -4, -3, -3], // D
  [  0, -3, -3, -3,  9, -3, -4, -3, -3, -1, -1, -3, -1, -2, -3, -1, -1, -2, -2, -1], // C
  [ -1,  1,  0,  0, -3,  5,  2, -2,  0, -3, -2,  1,  0, -3, -1,  0, -1, -2, -1, -2], // Q
  [ -1,  0,  0,  2, -4,  2,  5, -2,  0, -3, -3,  1, -2, -3, -1,  0, -1, -3, -2, -2], // E
  [  0, -2,  0, -1, -3, -2, -2,  6, -2, -4, -4, -2, -3, -3, -2,  0, -2, -2, -3, -3], // G
  [ -2,  0,  1, -1, -3,  0,  0, -2,  8, -3, -3, -1, -2, -1, -2, -1, -2, -2,  2, -3], // H
  [ -1, -3, -3, -3, -1, -3, -3, -4, -3,  4,  2, -3,  1,  0, -3, -2, -1, -3, -1,  3], // I
  [ -1, -2, -3, -4, -1, -2, -3, -4, -3,  2,  4, -2,  2,  0, -3, -2, -1, -2, -1,  1], // L
  [ -1,  2,  0, -1, -3,  1,  1, -2, -1, -3, -2,  5, -1, -3, -1,  0, -1, -3, -2, -2], // K
  [ -1, -1, -2, -3, -1,  0, -2, -3, -2,  1,  2, -1,  5,  0, -2, -1, -1, -1, -1,  1], // M
  [ -2, -3, -3, -3, -2, -3, -3, -3, -1,  0,  0, -3,  0,  6, -4, -2, -2,  1,  3, -1], // F
  [ -1, -2, -2, -1, -3, -1, -1, -2, -2, -3, -3, -1, -2, -4,  7, -1, -1, -4, -3, -2], // P
  [  1, -1,  1,  0, -1,  0,  0,  0, -1, -2, -2,  0, -1, -2, -1,  4,  1, -3, -2, -2], // S
  [  0, -1,  0, -1, -1, -1, -1, -2, -2, -1, -1, -1, -1, -2, -1,  1,  5, -2, -2,  0], // T
  [ -3, -3, -4, -4, -2, -2, -3, -2, -2, -3, -2, -3, -1,  1, -4, -3, -2, 11,  2, -3], // W
  [ -2, -2, -2, -3, -2, -1, -2, -3,  2, -1, -1, -2, -1,  3, -3, -2, -2,  2,  7, -1], // Y
  [  0, -3, -3, -3, -1, -2, -2, -3, -3,  3,  1, -2,  1, -1, -2, -2,  0, -3, -1,  4], // V
];

export function getBlosum62Score(a: string, b: string): number {
  if (a === "*" && b === "*") return 1;
  if (a === "*" || b === "*") return -4;
  const ia = BLOSUM62_INDEX[a];
  const ib = BLOSUM62_INDEX[b];
  if (ia !== undefined && ib !== undefined) {
    return BLOSUM62_MATRIX[ia][ib];
  }
  return -1; // ambiguous residue (X, B, Z, U, O)
}

interface LocalAlignmentOutput {
  score: number;
  refStart: number;
  refEnd: number;
  readStart: number;
  readEnd: number;
  alignedRef: string;
  alignedRead: string;
  matchLine: string;
  matches: number;
  mismatches: number;
  insertions: number;
  deletions: number;
  identityPercent: number;
}

/**
 * Affine-gap Smith-Waterman local protein alignment using standard NCBI BLOSUM62
 * (default gap open = -11, gap extend = -1 -> gap of length k costs 11 + k).
 */
function alignProteinBlosum62(
  ref: string,
  query: string,
  gapOpen = 11,
  gapExtend = 1,
): LocalAlignmentOutput {
  const m = ref.length;
  const n = query.length;
  if (m === 0 || n === 0) {
    return {
      score: 0,
      refStart: 0,
      refEnd: 0,
      readStart: 0,
      readEnd: 0,
      alignedRef: "",
      alignedRead: "",
      matchLine: "",
      matches: 0,
      mismatches: 0,
      insertions: 0,
      deletions: 0,
      identityPercent: 0,
    };
  }

  const cols = n + 1;
  const NEG_INF = -1e8;
  // H: best local score ending at (i,j); E: gap in query (consume ref); F: gap in ref (consume query)
  const H = new Int32Array((m + 1) * cols);
  const E = new Int32Array((m + 1) * cols).fill(NEG_INF);
  const F = new Int32Array((m + 1) * cols).fill(NEG_INF);
  // Trace state for H: 0=stop, 1=diag(from H/E/F), 2=from E (del in query), 3=from F (ins in query)
  // Bit-packed: bits 0..1 = H src, bit 2 = E extended from E (1) vs opened from H (0), bit 3 = F extended from F (1) vs opened from H (0)
  const trace = new Uint8Array((m + 1) * cols);

  let bestScore = 0;
  let bestI = 0;
  let bestJ = 0;

  for (let i = 1; i <= m; i++) {
    const rCh = ref[i - 1];
    const rowOff = i * cols;
    const prevRowOff = (i - 1) * cols;
    for (let j = 1; j <= n; j++) {
      const qCh = query[j - 1];
      const idx = rowOff + j;
      const upIdx = prevRowOff + j;
      const leftIdx = rowOff + (j - 1);
      const diagIdx = prevRowOff + (j - 1);

      // E[i,j]: gap in query (move vertically from i-1, j)
      const eOpen = H[upIdx] - gapOpen - gapExtend;
      const eExt = E[upIdx] - gapExtend;
      let eVal: number;
      let eFromExt = 0;
      if (eExt >= eOpen) {
        eVal = eExt;
        eFromExt = 1;
      } else {
        eVal = eOpen;
      }
      E[idx] = eVal;

      // F[i,j]: gap in ref (move horizontally from i, j-1)
      const fOpen = H[leftIdx] - gapOpen - gapExtend;
      const fExt = F[leftIdx] - gapExtend;
      let fVal: number;
      let fFromExt = 0;
      if (fExt >= fOpen) {
        fVal = fExt;
        fFromExt = 1;
      } else {
        fVal = fOpen;
      }
      F[idx] = fVal;

      const diagVal = H[diagIdx] + getBlosum62Score(rCh, qCh);
      let hVal = 0;
      let hSrc = 0;
      if (diagVal > hVal) {
        hVal = diagVal;
        hSrc = 1;
      }
      if (eVal > hVal) {
        hVal = eVal;
        hSrc = 2;
      }
      if (fVal > hVal) {
        hVal = fVal;
        hSrc = 3;
      }

      H[idx] = hVal;
      trace[idx] = hSrc | (eFromExt << 2) | (fFromExt << 3);

      if (hVal > bestScore) {
        bestScore = hVal;
        bestI = i;
        bestJ = j;
      }
    }
  }

  if (bestScore <= 0) {
    return {
      score: 0,
      refStart: 0,
      refEnd: 0,
      readStart: 0,
      readEnd: 0,
      alignedRef: "",
      alignedRead: "",
      matchLine: "",
      matches: 0,
      mismatches: 0,
      insertions: 0,
      deletions: 0,
      identityPercent: 0,
    };
  }

  const aRef: string[] = [];
  const aRead: string[] = [];
  const aMatch: string[] = [];
  let matches = 0;
  let mismatches = 0;
  let insertions = 0;
  let deletions = 0;

  let i = bestI;
  let j = bestJ;
  let state: "H" | "E" | "F" = "H";

  while (i > 0 && j > 0) {
    const idx = i * cols + j;
    const t = trace[idx];
    if (state === "H") {
      const hSrc = t & 0x3;
      if (hSrc === 0 || H[idx] <= 0) break;
      if (hSrc === 1) {
        const rCh = ref[i - 1];
        const qCh = query[j - 1];
        aRef.push(rCh);
        aRead.push(qCh);
        if (rCh === qCh) {
          aMatch.push("|");
          matches++;
        } else {
          aMatch.push(getBlosum62Score(rCh, qCh) > 0 ? "+" : " ");
          mismatches++;
        }
        i--;
        j--;
      } else if (hSrc === 2) {
        state = "E";
      } else {
        state = "F";
      }
    } else if (state === "E") {
      // Gap in query (consume ref[i-1])
      aRef.push(ref[i - 1]);
      aRead.push("-");
      aMatch.push(" ");
      deletions++;
      const ext = (t >> 2) & 1;
      i--;
      if (!ext) state = "H";
    } else {
      // Gap in ref (consume query[j-1])
      aRef.push("-");
      aRead.push(query[j - 1]);
      aMatch.push(" ");
      insertions++;
      const ext = (t >> 3) & 1;
      j--;
      if (!ext) state = "H";
    }
  }

  aRef.reverse();
  aRead.reverse();
  aMatch.reverse();
  const alnLen = aRef.length;

  return {
    score: bestScore,
    refStart: i,
    refEnd: bestI,
    readStart: j,
    readEnd: bestJ,
    alignedRef: aRef.join(""),
    alignedRead: aRead.join(""),
    matchLine: aMatch.join(""),
    matches,
    mismatches,
    insertions,
    deletions,
    identityPercent: alnLen > 0 ? (matches / alnLen) * 100 : 0,
  };
}

/**
 * Infer whether a query string is nucleotide (`blastn`) or protein (`blastp`).
 * Amino-acid strings containing protein-only letters (`E/F/I/L/P/Q/Z/*`) are `blastp`;
 * degenerate IUPAC DNA strings with >= 70% canonical A/C/G/T/U/N bases and only valid
 * IUPAC ambiguity codes (`R/Y/W/S/M/K/B/D/H/V`) are classified as `blastn`.
 */
export function detectBlastProgram(rawQuery: string): BlastProgram {
  const clean = rawQuery.toUpperCase().replace(/[^A-Z*]/g, "");
  if (clean.length === 0) return "blastn";
  if (/[EFILPQZ*]/.test(clean)) return "blastp";
  if (/^[ACGTUN]+$/.test(clean)) return "blastn";
  // Allow degenerate IUPAC DNA when >= 70% of bases are canonical A/C/G/T/U/N and all chars are valid IUPAC DNA
  let canonicalNuc = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "A" || ch === "C" || ch === "G" || ch === "T" || ch === "U" || ch === "N") {
      canonicalNuc++;
    }
  }
  return canonicalNuc / clean.length >= 0.7 && /^[ACGTUNRYWSMKBDHV]+$/.test(clean)
    ? "blastn"
    : "blastp";
}

function computeKarlinAltschul(
  rawScore: number,
  queryLen: number,
  dbLen: number,
  isProtein: boolean,
): { bitScore: number; eValue: number } {
  // Standard NCBI Karlin-Altschul parameters (ungapped/gapped defaults)
  const lambda = isProtein ? 0.267 : 0.625;
  const K = isProtein ? 0.041 : 0.41;
  const bitScore = Math.max(0, (lambda * rawScore - Math.log(K)) / Math.LN2);
  const effSearchSpace = Math.max(1, queryLen * Math.max(1, dbLen));
  const eValue = effSearchSpace * Math.pow(2, -bitScore);
  return {
    bitScore: Math.round(bitScore * 10) / 10,
    eValue: Number(eValue.toExponential(2)),
  };
}

function collectSeedWindows(
  query: string,
  subject: string,
  wordSize: number,
): Array<{ qPos: number; sPos: number; seedCount: number }> {
  if (query.length < wordSize || subject.length < wordSize) return [];
  const kmerIndex = new Map<string, number[]>();
  const qStep = query.length > 1500 ? Math.max(1, Math.floor(query.length / 600)) : 1;
  for (let i = 0; i <= query.length - wordSize; i += qStep) {
    const kmer = query.slice(i, i + wordSize);
    if (kmer.includes("N") || kmer.includes("X")) continue;
    const arr = kmerIndex.get(kmer);
    if (arr) {
      if (arr.length < 12) arr.push(i);
    } else {
      kmerIndex.set(kmer, [i]);
    }
  }

  // Group hits by diagonal bin (sPos - qPos quantized to 16 bp bins)
  const diagBins = new Map<number, { qPos: number; sPos: number; seedCount: number }>();
  for (let j = 0; j <= subject.length - wordSize; j++) {
    const kmer = subject.slice(j, j + wordSize);
    const qPositions = kmerIndex.get(kmer);
    if (!qPositions) continue;
    for (const i of qPositions) {
      const bin = Math.floor((j - i) / 16);
      const existing = diagBins.get(bin);
      if (existing) {
        existing.seedCount++;
      } else {
        diagBins.set(bin, { qPos: i, sPos: j, seedCount: 1 });
      }
    }
  }

  const sorted = [...diagBins.values()].sort((a, b) => b.seedCount - a.seedCount);
  if (sorted.length === 0) return [];
  // Prune random 1-seed noise windows when strong multi-seed clusters exist or query is long
  const topSeeds = sorted[0].seedCount;
  const minSeeds = topSeeds >= 4 ? Math.max(2, Math.floor(topSeeds * 0.1)) : query.length >= 200 ? 2 : 1;
  const filtered = sorted.filter((w) => w.seedCount >= minSeeds);
  return (filtered.length > 0 ? filtered : sorted.slice(0, 1)).slice(0, 4);
}

/**
 * Run deterministic local BLAST across all constructs in a vault.
 */
export function runLocalBlast(
  rawQuery: string,
  subjects: ReadonlyArray<Construct>,
  options: LocalBlastOptions = {},
): LocalBlastResult {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const cleanQuery = rawQuery.toUpperCase().replace(/[^A-Z*]/g, "");
  const program: BlastProgram = options.program ?? detectBlastProgram(cleanQuery);
  const isProtein = program !== "blastn";
  const normalizedQuery = program === "blastp" ? cleanQuery : cleanQuery.replace(/U/g, "T");
  const wordSize = options.wordSize ?? (isProtein ? 3 : Math.min(11, Math.max(7, normalizedQuery.length)));
  const maxEValue = options.maxEValue ?? 10;
  const minIdentity = options.minIdentityPercent ?? 50;
  const maxHits = options.maxHits ?? 25;

  const eligibleSubjects = subjects.filter((s) => {
    if (options.excludeConstructId && s.id === options.excludeConstructId) return false;
    if (program === "blastn") return s.moleculeType !== "protein" && s.sequence.length >= wordSize;
    return s.moleculeType === "protein" && s.sequence.length >= wordSize;
  });

  const dbSize = eligibleSubjects.reduce((acc, s) => acc + s.sequence.length, 0);
  const hits: BlastHspHit[] = [];

  if (normalizedQuery.length < wordSize || eligibleSubjects.length === 0) {
    return {
      program,
      queryLength: normalizedQuery.length,
      databaseSize: dbSize,
      subjectsScanned: eligibleSubjects.length,
      elapsedMs: 0,
      hits: [],
    };
  }

  // Build oriented query variants
  const queryVariants: Array<{ seq: string; strand: 1 | -1; frame?: number }> =
    program === "blastn"
      ? [
          { seq: normalizedQuery, strand: 1 },
          { seq: reverseComplement(normalizedQuery), strand: -1 },
        ]
      : program === "blastx"
        ? [0, 1, 2].flatMap((f) => [
            { seq: translateDna(normalizedQuery, { frame: f as 0 | 1 | 2 }), strand: 1 as const, frame: f + 1 },
            {
              seq: translateDna(reverseComplement(normalizedQuery), { frame: f as 0 | 1 | 2 }),
              strand: -1 as const,
              frame: -(f + 1),
            },
          ])
        : [{ seq: normalizedQuery, strand: 1 }];

  for (const subj of eligibleSubjects) {
    const rawSubj = isProtein
      ? subj.sequence.toUpperCase()
      : subj.sequence.toUpperCase().replace(/U/g, "T");
    // Handle circular wrap-around by extending subject up to queryLen
    const wrapPad =
      subj.topology === "circular" && !isProtein
        ? Math.min(rawSubj.length, normalizedQuery.length)
        : 0;
    const searchSubj = wrapPad > 0 ? rawSubj + rawSubj.slice(0, wrapPad) : rawSubj;

    for (const qv of queryVariants) {
      if (qv.seq.length < wordSize) continue;
      const windows = collectSeedWindows(qv.seq, searchSubj, wordSize);
      for (const win of windows) {
        // Extract bounded local window around the seed diagonal for fast Smith-Waterman refinement.
        // Scale padding and bandwidth dynamically up to 500 bp so larger indels (e.g. 200 bp deletions/insertions)
        // are bridged in one contiguous HSP instead of being clipped into separate sub-alignments.
        const pad = Math.min(500, Math.max(250, Math.ceil(qv.seq.length * 0.35)));
        const sWinStart = Math.max(0, win.sPos - win.qPos - pad);
        const sWinEnd = Math.min(
          searchSubj.length,
          win.sPos + (qv.seq.length - win.qPos) + pad,
        );
        const subjSlice = searchSubj.slice(sWinStart, sWinEnd);
        if (subjSlice.length < wordSize) continue;

        const aln: LocalAlignmentOutput = isProtein
          ? alignProteinBlosum62(subjSlice, qv.seq)
          : alignPairwise(subjSlice, qv.seq, {
              mode: "local",
              autoOrient: false,
              circularReference: false,
              bandWidth: Math.min(512, Math.max(64, pad)),
              matchScore: 2,
              mismatchPenalty: -3,
              gapOpenPenalty: -5,
              gapExtendPenalty: -2,
            });

        const alnLen = aln.alignedRef.length;
        if (alnLen < wordSize || aln.identityPercent < minIdentity) continue;

        const { bitScore, eValue } = computeKarlinAltschul(
          aln.score,
          qv.seq.length,
          dbSize,
          isProtein,
        );
        if (eValue > maxEValue) continue;

        const absSubjectStart = sWinStart + aln.refStart;
        const absSubjectEnd = sWinStart + aln.refEnd;
        const subjectStart = absSubjectStart % rawSubj.length;
        const subjectEnd = absSubjectEnd % rawSubj.length || rawSubj.length;
        const wrapsOrigin =
          subj.topology === "circular" &&
          !isProtein &&
          rawSubj.length > 0 &&
          absSubjectEnd > absSubjectStart &&
          (Math.floor(absSubjectStart / rawSubj.length) !==
            Math.floor((absSubjectEnd - 1) / rawSubj.length) ||
            absSubjectEnd - absSubjectStart >= rawSubj.length);

        // Map query coordinates back to original forward query orientation
        let queryStart: number;
        let queryEnd: number;
        if (program === "blastn") {
          const qLen = normalizedQuery.length;
          queryStart = qv.strand === -1 ? qLen - aln.readEnd : aln.readStart;
          queryEnd = qv.strand === -1 ? qLen - aln.readStart : aln.readEnd;
        } else if (program === "blastx") {
          const qLen = normalizedQuery.length;
          const frameOffset = Math.max(0, Math.abs(qv.frame ?? 1) - 1);
          const dnaStart = frameOffset + aln.readStart * 3;
          const dnaEnd = frameOffset + aln.readEnd * 3;
          queryStart = qv.strand === -1 ? Math.max(0, qLen - dnaEnd) : dnaStart;
          queryEnd = qv.strand === -1 ? Math.max(0, qLen - dnaStart) : Math.min(qLen, dnaEnd);
        } else {
          queryStart = aln.readStart;
          queryEnd = aln.readEnd;
        }

        const qCov = Math.min(
          100,
          Math.round(((aln.readEnd - aln.readStart) / Math.max(1, qv.seq.length)) * 1000) / 10,
        );

        hits.push({
          subjectId: subj.id,
          subjectName: subj.name,
          subjectLength: rawSubj.length,
          program,
          strand: qv.strand,
          frame: qv.frame,
          queryStart,
          queryEnd,
          subjectStart,
          subjectEnd,
          wrapsOrigin,
          alignmentLength: alnLen,
          matches: aln.matches,
          mismatches: aln.mismatches,
          gaps: aln.insertions + aln.deletions,
          identityPercent: Math.round(aln.identityPercent * 10) / 10,
          queryCoveragePercent: qCov,
          rawScore: aln.score,
          bitScore,
          eValue,
          alignedQuery: aln.alignedRead,
          matchLine: aln.matchLine,
          alignedSubject: aln.alignedRef,
        });
      }
    }
  }

  // Deduplicate overlapping / nested sub-alignment hits on same subject & strand, sorted by bitScore desc
  const spanOverlapRatio = (
    aStart: number,
    aEnd: number,
    bStart: number,
    bEnd: number,
    period?: number,
  ): number => {
    const toSegs = (s: number, e: number): Array<[number, number]> => {
      if (s <= e) return [[s, e]];
      if (period && period > 0) return [[s, period], [0, e]];
      return [[e, s]];
    };
    const segsA = toSegs(aStart, aEnd);
    const segsB = toSegs(bStart, bEnd);
    const lenA = segsA.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
    const lenB = segsB.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
    const minLen = Math.min(lenA, lenB);
    if (minLen <= 0) return 0;
    let ov = 0;
    for (const [sa, ea] of segsA) {
      for (const [sb, eb] of segsB) {
        const lo = Math.max(sa, sb);
        const hi = Math.min(ea, eb);
        if (hi > lo) ov += hi - lo;
      }
    }
    return ov / minLen;
  };

  hits.sort((a, b) => b.bitScore - a.bitScore || b.identityPercent - a.identityPercent);
  const deduped: BlastHspHit[] = [];
  for (const h of hits) {
    const dup = deduped.some((prev) => {
      if (prev.subjectId !== h.subjectId || prev.strand !== h.strand) return false;
      const startDist = Math.abs(prev.subjectStart - h.subjectStart);
      if (startDist < 20) return true;
      const subjOv = spanOverlapRatio(
        prev.subjectStart,
        prev.subjectEnd,
        h.subjectStart,
        h.subjectEnd,
        h.subjectLength,
      );
      if (subjOv < 0.5) return false;
      const queryOv = spanOverlapRatio(
        prev.queryStart,
        prev.queryEnd,
        h.queryStart,
        h.queryEnd,
      );
      return queryOv >= 0.5 || subjOv >= 0.8;
    });
    if (!dup) deduped.push(h);
    if (deduped.length >= maxHits) break;
  }

  const elapsedMs = Math.round(
    ((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0) * 10,
  ) / 10;

  return {
    program,
    queryLength: cleanQuery.length,
    databaseSize: dbSize,
    subjectsScanned: eligibleSubjects.length,
    elapsedMs,
    hits: deduped,
  };
}

/**
 * Submit an asynchronous job to NCBI Remote BLAST (`blast.ncbi.nlm.nih.gov/blast/Blast.cgi`).
 */
export async function submitNcbiBlast(
  querySequence: string,
  options: { program?: BlastProgram; database?: string } = {},
  transport: HttpTransport = async (req) => {
    const r = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
    return { status: r.status, ok: r.ok, text: await r.text() };
  },
): Promise<{ rid: string; rtoeSeconds: number; statusUrl: string }> {
  const program = options.program ?? "blastn";
  const database = options.database ?? (program === "blastn" ? "nt" : "nr");
  const body = new URLSearchParams({
    CMD: "Put",
    PROGRAM: program,
    DATABASE: database,
    QUERY: querySequence.trim(),
  }).toString();

  const res = await transport({
    url: "https://blast.ncbi.nlm.nih.gov/blast/Blast.cgi",
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`NCBI BLAST submit failed (${res.status})`);
  const ridMatch = res.text.match(/RID\s*=\s*([A-Z0-9-]+)/i);
  const rtoeMatch = res.text.match(/RTOE\s*=\s*(\d+)/i);
  if (!ridMatch) throw new Error("NCBI BLAST response did not include a Request ID (RID).");
  const rid = ridMatch[1];
  return {
    rid,
    rtoeSeconds: rtoeMatch ? Number(rtoeMatch[1]) : 15,
    statusUrl: `https://blast.ncbi.nlm.nih.gov/Blast.cgi?CMD=Get&RID=${encodeURIComponent(rid)}`,
  };
}
