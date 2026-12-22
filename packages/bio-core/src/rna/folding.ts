/**
 * RNA Secondary Structure MFE Folding (Zuker-style Turner nearest-neighbor DP)
 * & mRNA / IVT Therapeutic Design (Uridine Depletion + UTR/PolyA Cassettes).
 *
 * Powers:
 * - Track D Cas13 crRNA–Direct-Repeat folding integrity & local target-RNA accessibility
 * - Track D Prime Editing epegRNA 3' motif/linker screening
 * - Track E RNA Arc Diagram Canvas (`RnaArcCanvas.tsx`) for sgRNAs, shRNAs, riboswitches, 5'-UTRs
 */

import type { TargetOrganism } from "../types/index";
import { CODON_TABLES } from "@pstash/bio-data";
import { translateDna } from "../sequence/translation";

export interface RnaBasePair {
  i: number;
  j: number;
  pair: string;
}

export interface RnaFoldOptions {
  maxLen?: number;
  /** Folding temperature in °C (default: 37 °C). */
  temperatureC?: number;
}

export interface RnaFoldResult {
  sequence: string;
  dotBracket: string;
  /** Minimum Free Energy in kcal/mol (more negative = more stable secondary structure). */
  mfeKcalMol: number;
  pairs: RnaBasePair[];
  pairedFraction: number;
  maxStemLength: number;
  /** True when the cleaned input exceeded `maxLen` and was truncated. */
  truncated?: boolean;
  /** Cleaned input length (nt) before applying `maxLen`. */
  originalLength?: number;
  /** Temperature (°C) used for free-energy evaluation. */
  temperatureC?: number;
}

const VALID_PAIRS = new Set(["AU", "UA", "GC", "CG", "GU", "UG"]);

/**
 * Verified Turner 2004 nearest-neighbor base-pair stacking energies (kcal/mol at 37 °C)
 * from ViennaRNA `rna_turner2004.par`. Key format `"ab:cd"` denotes outer pair `(i, j) = a·b`
 * enclosing inner pair `(i+1, j-1) = c·d` (`5'-ac-3' / 3'-bd-5'`).
 * Satisfies exact 180° rotational symmetry: `STACK_ENERGY["ab:cd"] === STACK_ENERGY["dc:ba"]`.
 */
const STACK_ENERGY: Record<string, number> = {
  // Outer CG (5'-C...G-3')
  "CG:GC": -2.4,
  "CG:CG": -3.3,
  "CG:UG": -2.1,
  "CG:GU": -1.4,
  "CG:UA": -2.1,
  "CG:AU": -2.1,
  // Outer GC (5'-G...C-3')
  "GC:GC": -3.3,
  "GC:CG": -3.4,
  "GC:UG": -2.5,
  "GC:GU": -1.5,
  "GC:UA": -2.2,
  "GC:AU": -2.4,
  // Outer GU (5'-G...U-3')
  "GU:GC": -2.1,
  "GU:CG": -2.5,
  "GU:UG": 1.3,
  "GU:GU": -0.5,
  "GU:UA": -1.4,
  "GU:AU": -1.3,
  // Outer UG (5'-U...G-3')
  "UG:GC": -1.4,
  "UG:CG": -1.5,
  "UG:UG": -0.5,
  "UG:GU": 0.3,
  "UG:UA": -0.6,
  "UG:AU": -1.0,
  // Outer AU (5'-A...U-3')
  "AU:GC": -2.1,
  "AU:CG": -2.2,
  "AU:UG": -1.4,
  "AU:GU": -0.6,
  "AU:UA": -1.1,
  "AU:AU": -0.9,
  // Outer UA (5'-U...A-3')
  "UA:GC": -2.1,
  "UA:CG": -2.4,
  "UA:UG": -1.3,
  "UA:GU": -1.0,
  "UA:UA": -0.9,
  "UA:AU": -1.3,
};

/**
 * Verified Turner 2004 nearest-neighbor stacking enthalpies ΔH° (kcal/mol)
 * for temperature scaling ΔG(T) = ΔH - (T/T_37) * (ΔH - ΔG_37).
 * Satisfies exact 180° rotational symmetry: `STACK_DH["ab:cd"] === STACK_DH["dc:ba"]`.
 */
const STACK_DH: Record<string, number> = {
  "CG:GC": -10.6,
  "CG:CG": -13.4,
  "CG:UG": -12.1,
  "CG:GU": -5.6,
  "CG:UA": -10.4,
  "CG:AU": -10.5,
  "GC:GC": -13.4,
  "GC:CG": -14.9,
  "GC:UG": -14.8,
  "GC:GU": -8.3,
  "GC:UA": -11.4,
  "GC:AU": -12.4,
  "GU:GC": -12.1,
  "GU:CG": -14.8,
  "GU:UG": -9.3,
  "GU:GU": -3.3,
  "GU:UA": -8.8,
  "GU:AU": -13.6,
  "UG:GC": -5.6,
  "UG:CG": -8.3,
  "UG:UG": -3.3,
  "UG:GU": -14.6,
  "UG:UA": -3.2,
  "UG:AU": -7.0,
  "AU:GC": -10.5,
  "AU:CG": -11.4,
  "AU:UG": -8.8,
  "AU:GU": -3.2,
  "AU:UA": -7.7,
  "AU:AU": -6.8,
  "UA:GC": -10.4,
  "UA:CG": -12.4,
  "UA:UG": -13.6,
  "UA:GU": -7.0,
  "UA:UA": -6.8,
  "UA:AU": -7.7,
};

const PAIR_INIT_ENERGY: Record<string, number> = {
  GC: -2.1,
  CG: -2.1,
  AU: -0.9,
  UA: -0.9,
  GU: -0.5,
  UG: -0.5,
};

/**
 * Turner 2004 stabilizing tetraloop bonuses (kcal/mol at 37 °C) for canonical
 * UNCG, GNRA, and CUYG hexamers (`closing5' + 4-nt loop + closing3'`).
 */
const TETRALOOP_HEXAMER_BONUS: Record<string, number> = {
  CUUCGG: -3.0,
  CGAAAG: -3.0,
  CGAGAG: -2.0,
  CGAAGG: -2.0,
  CGCGAG: -2.0,
  CGUGAG: -2.0,
  CGCAAG: -2.0,
  CUACGG: -2.5,
  GGAAAC: -2.0,
  GGCAAC: -2.0,
  GGUGAC: -2.0,
  GUGAAC: -2.0,
  GUUCGC: -2.0,
  AGAAAU: -2.0,
  UGAAAA: -2.0,
  UGCGAG: -1.5,
  CGCUAG: -1.5,
};

function getTetraloopBonus(seq: string, i: number, j: number): number {
  if (j - i !== 5) return 0;
  const hex = seq.slice(i, j + 1);
  const exact = TETRALOOP_HEXAMER_BONUS[hex];
  if (exact !== undefined) return exact;
  const l0 = seq[i + 1];
  const l1 = seq[i + 2];
  const l2 = seq[i + 3];
  const l3 = seq[i + 4];
  // General UNCG motif (U-N-C-G)
  if (l0 === "U" && l2 === "C" && l3 === "G") return -2.2;
  // General GNRA motif (G-N-[A|G]-A)
  if (l0 === "G" && (l2 === "A" || l2 === "G") && l3 === "A") return -2.0;
  // General CUYG motif (C-U-[C|U]-G)
  if (l0 === "C" && l1 === "U" && (l2 === "C" || l2 === "U") && l3 === "G") return -1.5;
  return 0;
}

const TEMP_REF_K = 310.15; // 37.0 °C

function scaleEnergy(dg37: number, dh: number, tempRatio: number): number {
  if (tempRatio === 1) return dg37;
  return dh - tempRatio * (dh - dg37);
}

function canPair(a: string, b: string): boolean {
  return VALID_PAIRS.has(a + b);
}

function cleanRnaInput(rawSeq: string): string {
  // Strip FASTA header lines (`>...`) so header characters are never ingested as nucleotides,
  // while preserving IUPAC ambiguous residues (`N`, `R`, `Y`, ...) in place so coordinates never shift.
  const withoutHeaders = rawSeq
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("");
  return withoutHeaders
    .toUpperCase()
    .replace(/T/g, "U")
    .replace(/[^A-Z]/g, "");
}

function computeInteriorLoopPenalty(
  outerKey: string,
  innerKey: string,
  leftGap: number,
  rightGap: number,
): number {
  const loopSize = leftGap + rightGap;
  const closePenalty =
    outerKey === "AU" || outerKey === "UA" || outerKey === "GU" || outerKey === "UG"
      ? 0.7
      : 0;
  if (leftGap === 0 || rightGap === 0) {
    if (loopSize === 1) {
      const bulgeStack = STACK_ENERGY[`${outerKey}:${innerKey}`] ?? -1.0;
      return Math.max(0.4, 3.8 + bulgeStack);
    }
    const bulgeInit =
      loopSize === 2
        ? 2.8
        : loopSize === 3
          ? 3.2
          : loopSize === 4
            ? 3.6
            : loopSize === 5
              ? 4.0
              : loopSize === 6
                ? 4.4
                : 4.4 + 1.05 * Math.log(loopSize / 6);
    return bulgeInit + closePenalty;
  }
  const intInit =
    loopSize === 2
      ? 1.1
      : loopSize === 3
        ? 2.0
        : loopSize === 4
          ? 1.7
          : loopSize === 5
            ? 1.8
            : loopSize === 6
              ? 2.0
              : 2.0 + 1.05 * Math.log(loopSize / 6);
  const asym = Math.min(3.0, 0.6 * Math.abs(leftGap - rightGap));
  return intInit + asym + closePenalty;
}

/**
 * Compute Minimum Free Energy (MFE) RNA secondary structure using exact Zuker-style
 * dynamic programming (`V`, `WM`, `WM2`, and 1D exterior `E`) with verified Turner 2004
 * nearest-neighbor stacking, GNRA/UNCG tetraloop bonuses, temperature scaling,
 * and hairpin/bulge/internal/multiloop penalties.
 */
export function foldRnaMfe(
  rawSeq: string,
  maxLenOrOptions: number | RnaFoldOptions = 320,
  temperatureCArg?: number,
): RnaFoldResult {
  const rawMaxLen =
    typeof maxLenOrOptions === "object" && maxLenOrOptions !== null
      ? (maxLenOrOptions.maxLen ?? 320)
      : maxLenOrOptions;
  const rawTempC =
    temperatureCArg ??
    (typeof maxLenOrOptions === "object" && maxLenOrOptions !== null
      ? (maxLenOrOptions.temperatureC ?? 37)
      : 37);
  const temperatureC = Number.isFinite(rawTempC)
    ? Math.max(0, Math.min(100, rawTempC))
    : 37;
  const tempRatio = temperatureC === 37 ? 1 : (temperatureC + 273.15) / TEMP_REF_K;

  const effectiveMaxLen = Number.isFinite(rawMaxLen) ? Math.max(0, Math.floor(rawMaxLen)) : 320;
  const cleaned = cleanRnaInput(rawSeq);
  const originalLength = cleaned.length;
  const truncated = originalLength > effectiveMaxLen;
  const seq = cleaned.slice(0, effectiveMaxLen);
  const n = seq.length;
  if (n < 6) {
    return {
      sequence: seq,
      dotBracket: ".".repeat(n),
      mfeKcalMol: 0,
      pairs: [],
      pairedFraction: 0,
      maxStemLength: 0,
      truncated,
      originalLength,
      temperatureC,
    };
  }

  // Precompute temperature-scaled stacking and pair-init tables
  const stackAtT: Record<string, number> =
    tempRatio === 1
      ? STACK_ENERGY
      : Object.fromEntries(
          Object.entries(STACK_ENERGY).map(([k, dg]) => [
            k,
            scaleEnergy(dg, STACK_DH[k] ?? -10.0, tempRatio),
          ]),
        );
  const pairInitAtT: Record<string, number> =
    tempRatio === 1
      ? PAIR_INIT_ENERGY
      : Object.fromEntries(
          Object.entries(PAIR_INIT_ENERGY).map(([k, dg]) => [
            k,
            scaleEnergy(dg, dg * 3.2, tempRatio),
          ]),
        );

  const MIN_LOOP = 3;
  const MAX_INTERIOR_LOOP = 30;
  // Turner 2004 multiloop model (initiation 3.4, per-branch 0.4, per-unpaired 0.0)
  const ML_CLOSE = 3.4 * tempRatio;
  const ML_BRANCH = 0.4 * tempRatio;
  const ML_UNPAIRED = 0.0;
  const INF = 1e9;
  const EPS = 1e-9;

  // Float64Array avoids Float32 precision underflow (e.g. Math.fround(3.3) - 3.3 = -4.77e-8 -> -0)
  const V = new Float64Array(n * n).fill(INF);
  const WM = new Float64Array(n * n).fill(INF);
  const WM2 = new Float64Array(n * n).fill(INF);

  // V choice: 0 hairpin, 1 stack, 2 bulge/internal loop (stored in vInnerP/vInnerQ), 3 multiloop
  const vChoice = new Int8Array(n * n);
  const vInnerP = new Int16Array(n * n);
  const vInnerQ = new Int16Array(n * n);
  // WM choice: -1 unpaired left, -2 unpaired right, -3 single stem V[i,j], -4 multi-branch WM2[i,j]
  const wmChoice = new Int8Array(n * n);
  // WM2 split index k (WM[i,k] + WM[k+1,j])
  const wm2Split = new Int16Array(n * n).fill(-1);

  const idx = (i: number, j: number) => i * n + j;

  for (let span = MIN_LOOP + 1; span < n; span++) {
    for (let i = 0; i + span < n; i++) {
      const j = i + span;
      const cell = idx(i, j);
      const a = seq[i];
      const b = seq[j];
      const pKey = a + b;

      if (canPair(a, b)) {
        const loopLen = j - i - 1;
        // 1. Hairpin loop + Turner 2004 GNRA/UNCG/CUYG tetraloop bonus
        const baseHairpinPenalty =
          loopLen === 3
            ? 5.4
            : loopLen === 4
              ? 5.6
              : loopLen <= 6
                ? 5.7
                : 5.7 + 1.05 * Math.log(loopLen / 6);
        const tetraBonus37 = loopLen === 4 ? getTetraloopBonus(seq, i, j) : 0;
        const tetraBonus =
          tetraBonus37 === 0 ? 0 : scaleEnergy(tetraBonus37, tetraBonus37 * 3.0, tempRatio);
        let bestV =
          baseHairpinPenalty * tempRatio + (pairInitAtT[pKey] ?? -0.5) + tetraBonus;
        let bestVc = 0;
        let bestP = -1;
        let bestQ = -1;

        // 2. Stacked pair (i,j) enclosing (i+1, j-1)
        const innerV = V[idx(i + 1, j - 1)];
        if (innerV < INF / 2) {
          const innerKey = seq[i + 1] + seq[j - 1];
          const stack = stackAtT[`${pKey}:${innerKey}`] ?? -1.0;
          if (innerV + stack < bestV - EPS) {
            bestV = innerV + stack;
            bestVc = 1;
          }
        }

        // 3. Bulge / internal loop: scan interior pair (p, q) with 1 <= leftGap + rightGap <= MAX_INTERIOR_LOOP
        // Evaluates V[p, q] directly (even when V[p, q] >= 0) so Bellman optimality holds.
        const maxLeftGap = Math.min(MAX_INTERIOR_LOOP, j - i - MIN_LOOP - 3);
        for (let leftGap = 0; leftGap <= maxLeftGap; leftGap++) {
          const p = i + 1 + leftGap;
          const pRow = p * n;
          const maxRightGap = Math.min(MAX_INTERIOR_LOOP - leftGap, j - p - MIN_LOOP - 2);
          const minRightGap = leftGap === 0 ? 1 : 0;
          for (let rightGap = minRightGap; rightGap <= maxRightGap; rightGap++) {
            const q = j - 1 - rightGap;
            const innerPairV = V[pRow + q];
            if (innerPairV >= INF / 2) continue;
            const pen =
              computeInteriorLoopPenalty(pKey, seq[p] + seq[q], leftGap, rightGap) * tempRatio;
            const cand = innerPairV + pen;
            if (cand < bestV - EPS) {
              bestV = cand;
              bestVc = 2;
              bestP = p;
              bestQ = q;
            }
          }
        }

        // 4. Multiloop closed by (i, j) enclosing >= 2 interior branches via WM2[i+1, j-1]
        const innerWm2 = WM2[idx(i + 1, j - 1)];
        if (innerWm2 < INF / 2) {
          const closePenalty =
            (pKey === "AU" || pKey === "UA" || pKey === "GU" || pKey === "UG" ? 0.7 : 0) *
            tempRatio;
          const cand = innerWm2 + ML_CLOSE + ML_BRANCH + closePenalty;
          if (cand < bestV - EPS) {
            bestV = cand;
            bestVc = 3;
          }
        }

        V[cell] = bestV;
        vChoice[cell] = bestVc;
        if (bestVc === 2) {
          vInnerP[cell] = bestP;
          vInnerQ[cell] = bestQ;
        }
      }

      // Compute WM2[i, j] = min_k (WM[i, k] + WM[k+1, j]) with exact step = 1 (no parity cliff)
      let bestWm2 = INF;
      let bestK = -1;
      const kMin = i + MIN_LOOP + 1;
      const kMax = j - MIN_LOOP - 2;
      if (kMin <= kMax) {
        const iRow = i * n;
        for (let k = kMin; k <= kMax; k++) {
          const left = WM[iRow + k];
          if (left >= INF / 2) continue;
          const right = WM[(k + 1) * n + j];
          if (right >= INF / 2) continue;
          const split = left + right;
          if (split < bestWm2 - EPS) {
            bestWm2 = split;
            bestK = k;
          }
        }
      }
      WM2[cell] = bestWm2;
      wm2Split[cell] = bestK;

      // Compute WM[i, j] (multiloop segment with >= 1 stem)
      let bestWm = INF;
      let bestWmc = 0;

      if (V[cell] < INF / 2) {
        const singleStem = V[cell] + ML_BRANCH;
        if (singleStem < bestWm - EPS) {
          bestWm = singleStem;
          bestWmc = -3;
        }
      }
      const leftUnpaired = WM[idx(i + 1, j)];
      if (leftUnpaired < INF / 2 && leftUnpaired + ML_UNPAIRED < bestWm - EPS) {
        bestWm = leftUnpaired + ML_UNPAIRED;
        bestWmc = -1;
      }
      const rightUnpaired = WM[idx(i, j - 1)];
      if (rightUnpaired < INF / 2 && rightUnpaired + ML_UNPAIRED < bestWm - EPS) {
        bestWm = rightUnpaired + ML_UNPAIRED;
        bestWmc = -2;
      }
      if (bestWm2 < bestWm - EPS) {
        bestWm = bestWm2;
        bestWmc = -4;
      }

      WM[cell] = bestWm;
      wmChoice[cell] = bestWmc;
    }
  }

  // Exact O(N^2) 1D exterior loop DP: E[j] = MFE on prefix [0..j]
  const E = new Float64Array(n);
  const eChoice = new Int16Array(n).fill(-1);
  for (let j = 0; j < n; j++) {
    let bestE = j > 0 ? E[j - 1] : 0;
    let bestI = -1;
    for (let i = 0; i <= j - MIN_LOOP - 1; i++) {
      const vij = V[idx(i, j)];
      if (vij >= INF / 2) continue;
      const cand = (i > 0 ? E[i - 1] : 0) + vij;
      if (cand < bestE - EPS) {
        bestE = cand;
        bestI = i;
      }
    }
    E[j] = bestE;
    eChoice[j] = bestI;
  }

  // Iterative traceback across E -> V / WM / WM2
  const pairs: RnaBasePair[] = [];
  const stack: Array<["V" | "WM" | "WM2", number, number]> = [];
  let extJ = n - 1;
  while (extJ >= 0) {
    const startI = eChoice[extJ];
    if (startI === -1) {
      extJ -= 1;
    } else {
      stack.push(["V", startI, extJ]);
      extJ = startI - 1;
    }
  }

  while (stack.length > 0) {
    const [state, i, j] = stack.pop()!;
    if (j - i <= MIN_LOOP) continue;
    const cell = idx(i, j);
    if (state === "V") {
      pairs.push({ i, j, pair: seq[i] + seq[j] });
      const vc = vChoice[cell];
      if (vc === 1) {
        stack.push(["V", i + 1, j - 1]);
      } else if (vc === 2) {
        const p = vInnerP[cell];
        const q = vInnerQ[cell];
        if (p >= 0 && q > p) {
          stack.push(["V", p, q]);
        }
      } else if (vc === 3) {
        stack.push(["WM2", i + 1, j - 1]);
      }
    } else if (state === "WM2") {
      const k = wm2Split[cell];
      if (k >= i && k < j) {
        stack.push(["WM", i, k]);
        stack.push(["WM", k + 1, j]);
      }
    } else {
      const wmc = wmChoice[cell];
      if (wmc === -1) {
        stack.push(["WM", i + 1, j]);
      } else if (wmc === -2) {
        stack.push(["WM", i, j - 1]);
      } else if (wmc === -3) {
        stack.push(["V", i, j]);
      } else if (wmc === -4) {
        stack.push(["WM2", i, j]);
      }
    }
  }

  pairs.sort((a, b) => a.i - b.i);
  const chars = new Array<string>(n).fill(".");
  for (const p of pairs) {
    chars[p.i] = "(";
    chars[p.j] = ")";
  }

  // Compute max contiguous stem length
  const pairMap = new Map<number, number>(pairs.map((p) => [p.i, p.j]));
  let maxStem = 0;
  for (const p of pairs) {
    if (pairMap.get(p.i - 1) === p.j + 1) continue;
    let len = 1;
    while (pairMap.get(p.i + len) === p.j - len) len++;
    if (len > maxStem) maxStem = len;
  }

  const rounded = Math.round(E[n - 1] * 100) / 100;
  const mfeKcalMol = rounded >= -1e-9 ? 0 : rounded;
  return {
    sequence: seq,
    dotBracket: chars.join(""),
    mfeKcalMol,
    pairs,
    pairedFraction: Math.round(((pairs.length * 2) / n) * 1000) / 1000,
    maxStemLength: maxStem,
    truncated,
    originalLength,
    temperatureC,
  };
}

export interface MrnaIvtOptimizationResult {
  originalRna: string;
  optimizedRna: string;
  proteinSequence: string;
  originalUridinePercent: number;
  optimizedUridinePercent: number;
  utr5Preset: string;
  utr3Preset: string;
  polyALength: number;
  fullIvtTranscript: string;
}

const STANDARD_5UTR_HBB = "ACAUUUGCUUCUGACACAACUGUGUUCACUAGCAACCUCAAACAGACACC";
const STANDARD_3UTR_HBB = "GCUCGCUUUCUUGCUGUCCAAUUUCUAUUAAAGGUUCCUUUGUUCCCUAAGUCCAACUACUAAACUGGGGGAUAUUAUGAAGGGCCUUGAGCAUCUGGAUUCUGCCUAAUAAAAAACAUUUAUUUUCAUUGCAA";

/**
 * Uridine-deplete a coding sequence for N1-methylpseudouridine IVT mRNA therapeutics
 * (minimizes TLR7/8 innate immune activation while keeping 100% protein identity & good host CAI).
 */
export function optimizeMrnaIvt(
  codingDnaOrRna: string,
  options: { organism?: TargetOrganism; polyALength?: number } = {},
): MrnaIvtOptimizationResult {
  const organism = options.organism ?? "human";
  const polyALength = Number.isFinite(options.polyALength)
    ? Math.max(0, Math.floor(options.polyALength!))
    : 100;
  const dna = codingDnaOrRna.toUpperCase().replace(/U/g, "T").replace(/[^ACGT]/g, "");
  const cleanLen = dna.length - (dna.length % 3);
  const trimmedDna = dna.slice(0, cleanLen);
  const protein = translateDna(trimmedDna, { stopAtFirstStop: false });
  const table = CODON_TABLES[organism];

  // Group synonymous codons by amino acid
  const byAa = new Map<string, Array<{ codon: string; uCount: number; fraction: number }>>();
  for (const [codon, entry] of Object.entries(table.entries)) {
    const uCount = (codon.match(/T/g) ?? []).length;
    const list = byAa.get(entry.aminoAcid) ?? [];
    list.push({ codon, uCount, fraction: entry.fraction });
    byAa.set(entry.aminoAcid, list);
  }

  const outCodons: string[] = [];
  for (let i = 0; i < trimmedDna.length; i += 3) {
    const orig = trimmedDna.slice(i, i + 3);
    const aa = table.entries[orig]?.aminoAcid;
    if (aa === "*") {
      // Preserve low-readthrough TAA stop codon rather than mutating to leaky TGA
      outCodons.push(orig === "TAA" ? "TAA" : "TAA");
      continue;
    }
    const candidates = aa ? byAa.get(aa) : undefined;
    if (!candidates || candidates.length === 0) {
      outCodons.push(orig);
      continue;
    }
    // Prefer lowest uridine count among codons with viable usage (>= 12% fraction)
    const viable = candidates.filter((c) => c.fraction >= 0.12);
    const pool = viable.length > 0 ? viable : candidates;
    pool.sort((a, b) => a.uCount - b.uCount || b.fraction - a.fraction);
    outCodons.push(pool[0].codon);
  }

  const origRna = trimmedDna.replace(/T/g, "U");
  const optRna = outCodons.join("").replace(/T/g, "U");
  const pctU = (s: string) =>
    s.length === 0 ? 0 : Math.round((((s.match(/U/g) ?? []).length) / s.length) * 1000) / 10;

  return {
    originalRna: origRna,
    optimizedRna: optRna,
    proteinSequence: protein,
    originalUridinePercent: pctU(origRna),
    optimizedUridinePercent: pctU(optRna),
    utr5Preset: `HBB 5′ UTR (${STANDARD_5UTR_HBB.length} nt)`,
    utr3Preset: `HBB 3′ UTR (${STANDARD_3UTR_HBB.length} nt)`,
    polyALength,
    fullIvtTranscript: `${STANDARD_5UTR_HBB}${optRna}${STANDARD_3UTR_HBB}${"A".repeat(polyALength)}`,
  };
}
