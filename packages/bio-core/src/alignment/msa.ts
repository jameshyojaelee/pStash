/**
 * Lightweight progressive Multi-Sequence Alignment (Clustal-style UPGMA guide tree
 * with affine-gap profile-profile Needleman-Wunsch alignment).
 */

import type { MsaResult } from "../types/alignment";
import { alignPairwise } from "./pairwise";

export interface MsaSequenceInput {
  id: string;
  name?: string;
  sequence: string;
}

export interface MsaOptions {
  /** Sequence alphabet: "dna", "rna", "protein", or "auto" (default: "auto"). */
  alphabet?: "dna" | "rna" | "protein" | "auto";
  matchScore?: number;
  mismatchPenalty?: number;
  gapOpenPenalty?: number;
  gapExtendPenalty?: number;
}

export interface MsaFullResult extends MsaResult {
  /** Symmetric N x N pairwise sequence identity matrix (0-100%). */
  identityMatrix: number[][];
}

interface AlignmentProfile {
  indices: number[];
  /** Aligned gapped rows, all of identical length `length`. */
  rows: string[];
  length: number;
}

const NEG_INF = -1e9;
const SRC_M = 1;
const SRC_D = 2; // gap in profile B (consumes col of A)
const SRC_I = 3; // gap in profile A (consumes col of B)

// Standard Henikoff & Henikoff (1992) BLOSUM62 amino acid substitution matrix
const BLOSUM62_ORDER = "ARNDCQEGHILKMFPSTWYVBZX*";
const BLOSUM62_ROWS: readonly (readonly number[])[] = [
  [ 4,-1,-2,-2, 0,-1,-1, 0,-2,-1,-1,-1,-1,-2,-1, 1, 0,-3,-2, 0,-2,-1, 0,-4], // A
  [-1, 5, 0,-2,-3, 1, 0,-2, 0,-3,-2, 2,-1,-3,-2,-1,-1,-3,-2,-3,-1, 0,-1,-4], // R
  [-2, 0, 6, 1,-3, 0, 0, 0, 1,-3,-3, 0,-2,-3,-2, 1, 0,-4,-2,-3, 3, 0,-1,-4], // N
  [-2,-2, 1, 6,-3, 0, 2,-1,-1,-3,-4,-1,-3,-3,-1, 0,-1,-4,-3,-3, 4, 1,-1,-4], // D
  [ 0,-3,-3,-3, 9,-3,-4,-3,-3,-1,-1,-3,-1,-2,-3,-1,-1,-2,-2,-1,-3,-3,-2,-4], // C
  [-1, 1, 0, 0,-3, 5, 2,-2, 0,-3,-2, 1, 0,-3,-1, 0,-1,-2,-1,-2, 0, 3,-1,-4], // Q
  [-1, 0, 0, 2,-4, 2, 5,-2, 0,-3,-3, 1,-2,-3,-1, 0,-1,-3,-2,-2, 1, 4,-1,-4], // E
  [ 0,-2, 0,-1,-3,-2,-2, 6,-2,-4,-4,-2,-3,-3,-2, 0,-2,-2,-3,-3,-1,-2,-1,-4], // G
  [-2, 0, 1,-1,-3, 0, 0,-2, 8,-3,-3,-1,-2,-1,-2,-1,-2,-2, 2,-3, 0, 0,-1,-4], // H
  [-1,-3,-3,-3,-1,-3,-3,-4,-3, 4, 2,-3, 1, 0,-3,-2,-1,-3,-1, 3,-3,-3,-1,-4], // I
  [-1,-2,-3,-4,-1,-2,-3,-4,-3, 2, 4,-2, 2, 0,-3,-2,-1,-2,-1, 1,-4,-3,-1,-4], // L
  [-1, 2, 0,-1,-3, 1, 1,-2,-1,-3,-2, 5,-1,-3,-1, 0,-1,-3,-2,-2, 0, 1,-1,-4], // K
  [-1,-1,-2,-3,-1, 0,-2,-3,-2, 1, 2,-1, 5, 0,-2,-1,-1,-1,-1, 1,-3,-1,-1,-4], // M
  [-2,-3,-3,-3,-2,-3,-3,-3,-1, 0, 0,-3, 0, 6,-4,-2,-2, 1, 3,-1,-3,-3,-1,-4], // F
  [-1,-2,-2,-1,-3,-1,-1,-2,-2,-3,-3,-1,-2,-4, 7,-1,-1,-4,-3,-2,-2,-1,-2,-4], // P
  [ 1,-1, 1, 0,-1, 0, 0, 0,-1,-2,-2, 0,-1,-2,-1, 4, 1,-3,-2,-2, 0, 0, 0,-4], // S
  [ 0,-1, 0,-1,-1,-1,-1,-2,-2,-1,-1,-1,-1,-2,-1, 1, 5,-2,-2, 0,-1,-1, 0,-4], // T
  [-3,-3,-4,-4,-2,-2,-3,-2,-2,-3,-2,-3,-1, 1,-4,-3,-2,11, 2,-3,-4,-3,-2,-4], // W
  [-2,-2,-2,-3,-2,-1,-2,-3, 2,-1,-1,-2,-1, 3,-3,-2,-2, 2, 7,-1,-3,-2,-1,-4], // Y
  [ 0,-3,-3,-3,-1,-2,-2,-3,-3, 3, 1,-2, 1,-1,-2,-2, 0,-3,-1, 4,-3,-2,-1,-4], // V
  [-2,-1, 3, 4,-3, 0, 1,-1, 0,-3,-4, 0,-3,-3,-2, 0,-1,-4,-3,-3, 4, 1,-1,-4], // B
  [-1, 0, 0, 1,-3, 3, 4,-2, 0,-3,-3, 1,-1,-3,-1, 0,-1,-3,-2,-2, 1, 4,-1,-4], // Z
  [ 0,-1,-1,-1,-2,-1,-1,-1,-1,-1,-1,-1,-1,-1,-2, 0, 0,-2,-1,-1,-1,-1,-1,-4], // X
  [-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4,-4, 1], // *
];
const BLOSUM62_INDEX = new Map<string, number>();
for (let i = 0; i < BLOSUM62_ORDER.length; i++) {
  BLOSUM62_INDEX.set(BLOSUM62_ORDER[i], i);
}
// Selenocysteine (U) maps to Cys (C), Pyrrolysine (O) maps to Lys (K) for scoring
BLOSUM62_INDEX.set("U", BLOSUM62_INDEX.get("C")!);
BLOSUM62_INDEX.set("O", BLOSUM62_INDEX.get("K")!);

function blosum62Score(a: string, b: string): number {
  const ia = BLOSUM62_INDEX.get(a);
  const ib = BLOSUM62_INDEX.get(b);
  if (ia !== undefined && ib !== undefined) {
    return BLOSUM62_ROWS[ia][ib];
  }
  return a === b ? 4 : -1;
}

const IUPAC_NUCLEOTIDE_CHARS = new Set([
  "A",
  "C",
  "G",
  "T",
  "U",
  "N",
  "R",
  "Y",
  "S",
  "W",
  "K",
  "M",
  "B",
  "D",
  "H",
  "V",
]);

const PROTEIN_ONLY_CHARS = new Set(["E", "F", "I", "L", "P", "Q", "X", "Z", "*", "J", "O"]);

function detectProteinAlphabet(seqs: Array<{ sequence: string }>): boolean {
  let total = 0;
  let nonNuc = 0;
  for (const s of seqs) {
    for (let i = 0; i < s.sequence.length; i++) {
      const ch = s.sequence[i];
      if (PROTEIN_ONLY_CHARS.has(ch)) {
        return true;
      }
      total++;
      if (!IUPAC_NUCLEOTIDE_CHARS.has(ch)) {
        nonNuc++;
      }
    }
  }
  return total > 0 && nonNuc / total > 0.2;
}

function normNuc(ch: string): string {
  return ch === "U" ? "T" : ch;
}

type PairScoreFn = (a: string, b: string) => number;

function normalizeSeq(seq: string): string {
  return seq.toUpperCase().replace(/\s+/g, "").replace(/-/g, "");
}

interface ColumnProfile {
  chars: string[];
  weights: number[];
}

function buildColumnProfiles(rows: string[], length: number): ColumnProfile[] {
  const nRows = rows.length;
  const invN = nRows > 0 ? 1 / nRows : 0;
  const profiles: ColumnProfile[] = new Array(length);
  for (let col = 0; col < length; col++) {
    const chars: string[] = [];
    const counts: number[] = [];
    for (let r = 0; r < nRows; r++) {
      const ch = rows[r][col];
      let found = -1;
      for (let k = 0; k < chars.length; k++) {
        if (chars[k] === ch) {
          found = k;
          break;
        }
      }
      if (found === -1) {
        chars.push(ch);
        counts.push(1);
      } else {
        counts[found]++;
      }
    }
    const weights = new Array<number>(counts.length);
    for (let k = 0; k < counts.length; k++) {
      weights[k] = counts[k] * invN;
    }
    profiles[col] = { chars, weights };
  }
  return profiles;
}

function columnProfilePairScore(
  colA: ColumnProfile,
  colB: ColumnProfile,
  scorePair: PairScoreFn,
  gapExtendPenalty: number,
): number {
  const charsA = colA.chars;
  const weightsA = colA.weights;
  const charsB = colB.chars;
  const weightsB = colB.weights;
  const kA = charsA.length;
  const kB = charsB.length;
  let sum = 0;

  for (let a = 0; a < kA; a++) {
    const chA = charsA[a];
    const wA = weightsA[a];
    for (let b = 0; b < kB; b++) {
      const chB = charsB[b];
      const w = wA * weightsB[b];
      if (chA === "-" && chB === "-") {
        continue;
      } else if (chA === "-" || chB === "-") {
        sum -= w * gapExtendPenalty;
      } else {
        sum += w * scorePair(chA, chB);
      }
    }
  }
  return sum;
}

/**
 * Align two MSA profiles using affine-gap profile-profile Needleman-Wunsch DP.
 */
function alignProfiles(
  profA: AlignmentProfile,
  profB: AlignmentProfile,
  scorePair: PairScoreFn,
  gapOpen: number,
  gapExtend: number,
): AlignmentProfile {
  const lenA = profA.length;
  const lenB = profB.length;
  const cols = lenB + 1;
  const colProfsA = buildColumnProfiles(profA.rows, lenA);
  const colProfsB = buildColumnProfiles(profB.rows, lenB);

  let prevM = new Float64Array(cols).fill(NEG_INF);
  let prevD = new Float64Array(cols).fill(NEG_INF);
  let prevI = new Float64Array(cols).fill(NEG_INF);
  let currM = new Float64Array(cols).fill(NEG_INF);
  let currD = new Float64Array(cols).fill(NEG_INF);
  let currI = new Float64Array(cols).fill(NEG_INF);

  const tb = new Uint8Array((lenA + 1) * cols);

  prevM[0] = 0;
  for (let j = 1; j <= lenB; j++) {
    prevI[j] = -(gapOpen + (j - 1) * gapExtend);
    tb[j] = (j === 1 ? SRC_M : SRC_I) << 4;
  }

  for (let i = 1; i <= lenA; i++) {
    currM.fill(NEG_INF);
    currD.fill(NEG_INF);
    currI.fill(NEG_INF);

    const rowOff = i * cols;
    currD[0] = -(gapOpen + (i - 1) * gapExtend);
    tb[rowOff] = (i === 1 ? SRC_M : SRC_D) << 2;

    for (let j = 1; j <= lenB; j++) {
      // D: gap in B, advance A (from i-1, j)
      const dFromM = prevM[j] - gapOpen;
      const dFromD = prevD[j] - gapExtend;
      const dFromI = prevI[j] - gapOpen;
      let dVal = dFromM;
      let dSrc = SRC_M;
      if (dFromD > dVal) {
        dVal = dFromD;
        dSrc = SRC_D;
      }
      if (dFromI > dVal) {
        dVal = dFromI;
        dSrc = SRC_I;
      }

      // I: gap in A, advance B (from i, j-1)
      const iFromM = currM[j - 1] - gapOpen;
      const iFromI = currI[j - 1] - gapExtend;
      const iFromD = currD[j - 1] - gapOpen;
      let iVal = iFromM;
      let iSrc = SRC_M;
      if (iFromI > iVal) {
        iVal = iFromI;
        iSrc = SRC_I;
      }
      if (iFromD > iVal) {
        iVal = iFromD;
        iSrc = SRC_D;
      }

      // M: align column i-1 of A with column j-1 of B
      let bestPrev = prevM[j - 1];
      let mSrc = SRC_M;
      if (prevD[j - 1] > bestPrev) {
        bestPrev = prevD[j - 1];
        mSrc = SRC_D;
      }
      if (prevI[j - 1] > bestPrev) {
        bestPrev = prevI[j - 1];
        mSrc = SRC_I;
      }

      const sub = columnProfilePairScore(
        colProfsA[i - 1],
        colProfsB[j - 1],
        scorePair,
        gapExtend,
      );
      currM[j] = bestPrev + sub;
      currD[j] = dVal;
      currI[j] = iVal;
      tb[rowOff + j] = mSrc | (dSrc << 2) | (iSrc << 4);
    }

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

  let state = SRC_M;
  let best = prevM[lenB];
  if (prevD[lenB] > best) {
    best = prevD[lenB];
    state = SRC_D;
  }
  if (prevI[lenB] > best) {
    state = SRC_I;
  }

  const outA: string[][] = profA.rows.map(() => []);
  const outB: string[][] = profB.rows.map(() => []);

  let i = lenA;
  let j = lenB;

  while (i > 0 || j > 0) {
    const code = tb[i * cols + j];
    if (state === SRC_M && i > 0 && j > 0) {
      for (let r = 0; r < profA.rows.length; r++) outA[r].push(profA.rows[r][i - 1]);
      for (let r = 0; r < profB.rows.length; r++) outB[r].push(profB.rows[r][j - 1]);
      state = code & 3;
      i--;
      j--;
    } else if (state === SRC_D && i > 0) {
      for (let r = 0; r < profA.rows.length; r++) outA[r].push(profA.rows[r][i - 1]);
      for (let r = 0; r < profB.rows.length; r++) outB[r].push("-");
      state = (code >> 2) & 3;
      i--;
    } else if (j > 0) {
      for (let r = 0; r < profA.rows.length; r++) outA[r].push("-");
      for (let r = 0; r < profB.rows.length; r++) outB[r].push(profB.rows[r][j - 1]);
      state = (code >> 4) & 3;
      j--;
    } else {
      for (let r = 0; r < profA.rows.length; r++) outA[r].push(profA.rows[r][i - 1]);
      for (let r = 0; r < profB.rows.length; r++) outB[r].push("-");
      i--;
    }
  }

  const mergedRows: string[] = [];
  for (const chars of outA) {
    chars.reverse();
    mergedRows.push(chars.join(""));
  }
  for (const chars of outB) {
    chars.reverse();
    mergedRows.push(chars.join(""));
  }

  return {
    indices: [...profA.indices, ...profB.indices],
    rows: mergedRows,
    length: mergedRows[0]?.length ?? 0,
  };
}

function computeIdentityMatrixFromAligned(
  alignedSeqs: string[],
  normalizeUtoT: boolean,
): number[][] {
  const n = alignedSeqs.length;
  const matrix: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(100));
  const alnLen = alignedSeqs[0]?.length ?? 0;

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let matches = 0;
      let activeCols = 0;
      const a = alignedSeqs[i];
      const b = alignedSeqs[j];
      for (let c = 0; c < alnLen; c++) {
        if (a[c] === "-" && b[c] === "-") continue;
        activeCols++;
        const ca = normalizeUtoT ? normNuc(a[c]) : a[c];
        const cb = normalizeUtoT ? normNuc(b[c]) : b[c];
        if (ca === cb) matches++;
      }
      const pct =
        activeCols > 0 ? Math.round((matches / activeCols) * 10000) / 100 : 100;
      matrix[i][j] = pct;
      matrix[j][i] = pct;
    }
  }
  return matrix;
}

/**
 * Perform progressive Multi-Sequence Alignment across 2+ homologous DNA/RNA/protein sequences.
 * Returns aligned gapped sequences in input order, majority consensus sequence, per-column
 * conservation scores in `[0, 1]`, and the symmetric pairwise percent identity matrix.
 */
export function alignMultipleSequences(
  sequences: MsaSequenceInput[],
  options: MsaOptions = {},
): MsaFullResult {
  const n = sequences.length;
  if (n === 0) {
    return {
      sequences: [],
      consensus: "",
      conservation: [],
      alignmentLength: 0,
      identityMatrix: [],
    };
  }

  const cleaned = sequences.map((s) => ({
    id: s.id,
    name: s.name ?? s.id,
    sequence: normalizeSeq(s.sequence),
  }));

  if (n === 1) {
    const seq = cleaned[0].sequence;
    return {
      sequences: [{ id: cleaned[0].id, name: cleaned[0].name, alignedSequence: seq }],
      consensus: seq,
      conservation: new Array<number>(seq.length).fill(1),
      alignmentLength: seq.length,
      identityMatrix: [[100]],
    };
  }

  const isProtein =
    options.alphabet === "protein" ||
    ((options.alphabet === undefined || options.alphabet === "auto") &&
      detectProteinAlphabet(cleaned));

  const matchScore = options.matchScore ?? 2;
  const mismatchScore = -Math.abs(options.mismatchPenalty ?? 2);
  const gapOpen = Math.abs(options.gapOpenPenalty ?? (isProtein ? 10 : 5));
  const gapExtend = Math.abs(options.gapExtendPenalty ?? 1);
  const scorePair: PairScoreFn = isProtein
    ? blosum62Score
    : (a, b) => (normNuc(a) === normNuc(b) ? matchScore : mismatchScore);

  // Step 1: Compute pairwise distance matrix via global pairwise alignments
  // (using BLOSUM62 amino acid DP for proteins — never DNA IUPAC rules!)
  const dist: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      let identityPct: number;
      if (isProtein) {
        const pairProf = alignProfiles(
          { indices: [i], rows: [cleaned[i].sequence], length: cleaned[i].sequence.length },
          { indices: [j], rows: [cleaned[j].sequence], length: cleaned[j].sequence.length },
          scorePair,
          gapOpen,
          gapExtend,
        );
        const rowA = pairProf.rows[0];
        const rowB = pairProf.rows[1];
        let matches = 0;
        let active = 0;
        for (let c = 0; c < pairProf.length; c++) {
          if (rowA[c] === "-" && rowB[c] === "-") continue;
          active++;
          if (rowA[c] === rowB[c]) matches++;
        }
        identityPct = active > 0 ? (matches / active) * 100 : 100;
      } else {
        const aln = alignPairwise(cleaned[i].sequence, cleaned[j].sequence, {
          mode: "global",
          autoOrient: false,
          circularReference: false,
          matchScore,
          mismatchPenalty: Math.abs(mismatchScore),
          gapOpenPenalty: gapOpen,
          gapExtendPenalty: gapExtend,
        });
        identityPct = aln.identityPercent;
      }
      const d = 1 - identityPct / 100;
      dist[i][j] = d;
      dist[j][i] = d;
    }
  }

  // Step 2: UPGMA progressive profile-profile merging
  const clusters: AlignmentProfile[] = cleaned.map((s, idx) => ({
    indices: [idx],
    rows: [s.sequence],
    length: s.sequence.length,
  }));

  const clusterDist = (a: AlignmentProfile, b: AlignmentProfile): number => {
    let sum = 0;
    for (const ia of a.indices) {
      for (const ib of b.indices) {
        sum += dist[ia][ib];
      }
    }
    return sum / (a.indices.length * b.indices.length);
  };

  while (clusters.length > 1) {
    let bestI = 0;
    let bestJ = 1;
    let bestD = Infinity;

    for (let i = 0; i < clusters.length; i++) {
      for (let j = i + 1; j < clusters.length; j++) {
        const d = clusterDist(clusters[i], clusters[j]);
        if (d < bestD) {
          bestD = d;
          bestI = i;
          bestJ = j;
        }
      }
    }

    const merged = alignProfiles(
      clusters[bestI],
      clusters[bestJ],
      scorePair,
      gapOpen,
      gapExtend,
    );
    clusters.splice(bestJ, 1);
    clusters[bestI] = merged;
  }

  // Step 3: Restore original sequence ordering
  const finalProfile = clusters[0];
  const orderedAligned = new Array<string>(n);
  for (let r = 0; r < finalProfile.indices.length; r++) {
    orderedAligned[finalProfile.indices[r]] = finalProfile.rows[r];
  }

  const alignmentLength = finalProfile.length;

  // Step 4: Compute consensus and per-column conservation (0..1)
  const consensusChars = new Array<string>(alignmentLength);
  const conservation = new Array<number>(alignmentLength);

  for (let c = 0; c < alignmentLength; c++) {
    const counts = new Map<string, number>();
    let gapCount = 0;
    let rawTCount = 0;
    let rawUCount = 0;
    for (let r = 0; r < n; r++) {
      const rawCh = orderedAligned[r][c];
      if (rawCh === "-") {
        gapCount++;
      } else {
        if (!isProtein) {
          if (rawCh === "T") rawTCount++;
          else if (rawCh === "U") rawUCount++;
        }
        const key = isProtein ? rawCh : normNuc(rawCh);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }

    let modalChar = "-";
    let modalCount = 0;
    for (const [ch, cnt] of counts.entries()) {
      if (cnt > modalCount) {
        modalCount = cnt;
        modalChar = ch;
      }
    }

    if (!isProtein && modalChar === "T" && (options.alphabet === "rna" || (rawUCount > 0 && rawTCount === 0))) {
      modalChar = "U";
    }

    consensusChars[c] = gapCount > n / 2 ? "-" : modalChar;
    conservation[c] = Math.round((modalCount / n) * 10000) / 10000;
  }

  const identityMatrix = computeIdentityMatrixFromAligned(orderedAligned, !isProtein);

  return {
    sequences: cleaned.map((s, idx) => ({
      id: s.id,
      name: s.name,
      alignedSequence: orderedAligned[idx],
    })),
    consensus: consensusChars.join(""),
    conservation,
    alignmentLength,
    identityMatrix,
  };
}
