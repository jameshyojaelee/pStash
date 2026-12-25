/**
 * DNA oligonucleotide secondary structure prediction:
 * - Intramolecular hairpin stem-loop folding (SantaLucia 1998 + SantaLucia & Hicks 2004 loop entropy)
 * - Self-dimer & hetero-dimer duplex scanning with high sensitivity to 3'-end extendable dimers
 * - Column-aligned ASCII structure visualization
 */

import type { SecondaryStructureResult, ThermoParams } from "../types/thermo";
import {
  GAS_CONSTANT_CAL,
  getPolymeraseProfile,
  HAIRPIN_LOOP_DG37,
  INITIATION_SANTALUCIA_1998,
  KELVIN_OFFSET,
  NN_PARAMS_SANTALUCIA_1998,
} from "./nn-params";
import { normalizeOligoSequence, validateThermoParams } from "./tm";

export const MAX_SECONDARY_STRUCTURE_OLIGO_LENGTH = 1000;

export interface SecondaryStructureBundle {
  hairpin: SecondaryStructureResult;
  selfDimer: SecondaryStructureResult;
}

type ConcreteBase = "A" | "C" | "G" | "T";
const CONCRETE_BASES: readonly ConcreteBase[] = ["A", "C", "G", "T"];

const WC_PAIR: Readonly<Record<ConcreteBase, ConcreteBase>> = {
  A: "T",
  T: "A",
  C: "G",
  G: "C",
};

const IUPAC_EXPANSION: Readonly<Record<string, readonly ConcreteBase[]>> = {
  A: ["A"],
  C: ["C"],
  G: ["G"],
  T: ["T"],
  R: ["A", "G"],
  Y: ["C", "T"],
  S: ["C", "G"],
  W: ["A", "T"],
  K: ["G", "T"],
  M: ["A", "C"],
  B: ["C", "G", "T"],
  D: ["A", "G", "T"],
  H: ["A", "C", "T"],
  V: ["A", "C", "G"],
  N: ["A", "C", "G", "T"],
};

const BASE_IDX: Readonly<Record<ConcreteBase, number>> = {
  A: 0,
  C: 1,
  G: 2,
  T: 3,
};

/**
 * Return all concrete bases `x in expand(topBase)` whose Watson-Crick complement
 * `WC_PAIR[x]` is contained in `expand(oppBase)`. Empty array means `topBase` and
 * `oppBase` cannot form a canonical Watson-Crick base pair under any IUPAC realization.
 */
function allowedPairedTopBases(topBase: string, oppBase: string): readonly ConcreteBase[] {
  const topExp = IUPAC_EXPANSION[topBase];
  const oppExp = IUPAC_EXPANSION[oppBase];
  if (!topExp || !oppExp) return [];
  if (topExp.length === 1 && oppExp.length === 1) {
    return WC_PAIR[topExp[0]] === oppExp[0] ? topExp : [];
  }
  const allowed: ConcreteBase[] = [];
  for (let i = 0; i < topExp.length; i++) {
    const b = topExp[i];
    if (oppExp.includes(WC_PAIR[b])) {
      allowed.push(b);
    }
  }
  return allowed;
}

function isWcPair(a: string, b: string): boolean {
  return allowedPairedTopBases(a, b).length > 0;
}

/**
 * Compute effective monovalent Na+ equivalent molarity (M) from ThermoParams
 * for SantaLucia salt entropy scaling (von Ahsen et al. 2001 / Primer3 empirical equivalence):
 *   [Na+]_eq (M) = [Mon+] (M) + 0.12 * sqrt([Mg2+]_free (mM))
 *                ≈ [Mon+] (M) + 3.7947 * sqrt([Mg2+]_free (M)).
 */
function effectiveNaMolar(params?: ThermoParams): number {
  const profile = getPolymeraseProfile(params?.polymerase ?? "q5");
  const monMm = params?.monovalentMm ?? profile.monovalentMolarityMm;
  const mgMm = params?.mg2Mm ?? profile.mg2MolarityMm;
  const dntpMm = params?.dntpMm ?? profile.dntpMolarityMm;
  const freeMgMm = Math.max(0, mgMm - dntpMm);
  const monM = Math.max(0, monMm) * 1e-3;
  // Convert free Mg2+ (mM) to equivalent monovalent activity (M) per von Ahsen (2001) / Primer3
  const eqNa = monM + 0.12 * Math.sqrt(freeMgMm);
  return Math.max(1e-4, Math.min(2.0, eqNa));
}

/**
 * Hairpin loop destabilization entropy ΔS_loop (cal/(mol·K)) and ΔG_loop (kcal/mol)
 * per SantaLucia & Hicks (2004) Table 3 + Jacobson-Stockmayer extrapolation for n > 9.
 */
function hairpinLoopEnergy(
  loopLen: number,
  tempK: number,
): { dG: number; dS: number } {
  const refTempK = 37 + KELVIN_OFFSET;
  let dG37: number;
  if (loopLen <= 9) {
    dG37 = HAIRPIN_LOOP_DG37[loopLen] ?? 4.5;
  } else {
    // Jacobson-Stockmayer loop closure penalty
    dG37 =
      HAIRPIN_LOOP_DG37[9] +
      (2.44 * GAS_CONSTANT_CAL * refTempK * Math.log(loopLen / 9)) / 1000;
  }
  // Loop destabilization is predominantly entropic: ΔG(T) = -T · ΔS_loop
  const dS = (-dG37 * 1000) / refTempK;
  const dG = (-tempK * dS) / 1000;
  return { dG, dS };
}

/**
 * Compute internal nearest-neighbor ΔH° and salt-adjusted ΔS° for a contiguous helical run
 * WITHOUT terminal initiation or terminal A·T penalties, evaluating the worst-case
 * (minimum ΔG at `tempK`) concrete realization when either strand contains IUPAC ambiguity codes.
 */
function evaluateHelixStackThermoIupac(
  topSeq: string,
  oppSeq: string,
  naMolar: number,
  tempK: number,
  bimolecularEnds: boolean,
  hairpinEnds: boolean,
): {
  dH: number;
  dS: number;
  leftConcreteBase: ConcreteBase;
  rightConcreteBase: ConcreteBase;
} {
  const n = topSeq.length;
  if (n < 2) {
    const first = allowedPairedTopBases(topSeq[0] ?? "A", oppSeq[0] ?? "T")[0] ?? "A";
    return { dH: 0, dS: 0, leftConcreteBase: first, rightConcreteBase: first };
  }

  const saltStepDS = 0.368 * Math.log(naMolar);
  // 4-state trellis over concrete base at position k: { valid, dH, dS, dG, firstBase }
  let prevValid = [false, false, false, false];
  let prevDH = [0, 0, 0, 0];
  let prevDS = [0, 0, 0, 0];
  let prevDG = [0, 0, 0, 0];
  let prevFirst: ConcreteBase[] = ["A", "C", "G", "T"];

  const firstAllowed = allowedPairedTopBases(topSeq[0], oppSeq[0]);
  for (const b0 of firstAllowed) {
    const idx0 = BASE_IDX[b0];
    let dH0 = 0;
    let dS0 = 0;
    if (bimolecularEnds) {
      const init = addBimolecularEndInitiation(b0);
      dH0 += init.dH;
      dS0 += init.dS;
    } else if (hairpinEnds && (b0 === "A" || b0 === "T")) {
      dH0 += INITIATION_SANTALUCIA_1998.terminalATPenalty.dH;
      dS0 += INITIATION_SANTALUCIA_1998.terminalATPenalty.dS;
    }
    prevValid[idx0] = true;
    prevDH[idx0] = dH0;
    prevDS[idx0] = dS0;
    prevDG[idx0] = dH0 - (tempK * dS0) / 1000;
    prevFirst[idx0] = b0;
  }

  for (let k = 1; k < n; k++) {
    const nextValid = [false, false, false, false];
    const nextDH = [0, 0, 0, 0];
    const nextDS = [0, 0, 0, 0];
    const nextDG = [
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    ];
    const nextFirst: ConcreteBase[] = ["A", "C", "G", "T"];
    const allowedCur = allowedPairedTopBases(topSeq[k], oppSeq[k]);

    for (const bCur of allowedCur) {
      const curIdx = BASE_IDX[bCur];
      for (let pIdx = 0; pIdx < 4; pIdx++) {
        if (!prevValid[pIdx]) continue;
        const bPrev = CONCRETE_BASES[pIdx];
        const nn = NN_PARAMS_SANTALUCIA_1998[bPrev + bCur];
        if (!nn) continue;
        const candDH = prevDH[pIdx] + nn.dH;
        const candDS = prevDS[pIdx] + nn.dS + saltStepDS;
        const candDG = candDH - (tempK * candDS) / 1000;
        if (!nextValid[curIdx] || candDG < nextDG[curIdx]) {
          nextValid[curIdx] = true;
          nextDH[curIdx] = candDH;
          nextDS[curIdx] = candDS;
          nextDG[curIdx] = candDG;
          nextFirst[curIdx] = prevFirst[pIdx];
        }
      }
    }

    prevValid = nextValid;
    prevDH = nextDH;
    prevDS = nextDS;
    prevDG = nextDG;
    prevFirst = nextFirst;
  }

  let bestDH = 0;
  let bestDS = 0;
  let bestDG = Number.POSITIVE_INFINITY;
  let bestLeft: ConcreteBase = "A";
  let bestRight: ConcreteBase = "A";

  for (let cIdx = 0; cIdx < 4; cIdx++) {
    if (!prevValid[cIdx]) continue;
    const endBase = CONCRETE_BASES[cIdx];
    let dH = prevDH[cIdx];
    let dS = prevDS[cIdx];
    if (bimolecularEnds) {
      const init = addBimolecularEndInitiation(endBase);
      dH += init.dH;
      dS += init.dS;
    } else if (hairpinEnds && (endBase === "A" || endBase === "T")) {
      dH += INITIATION_SANTALUCIA_1998.terminalATPenalty.dH;
      dS += INITIATION_SANTALUCIA_1998.terminalATPenalty.dS;
    }
    const dG = dH - (tempK * dS) / 1000;
    if (dG < bestDG) {
      bestDG = dG;
      bestDH = dH;
      bestDS = dS;
      bestLeft = prevFirst[cIdx];
      bestRight = endBase;
    }
  }

  return {
    dH: bestDH,
    dS: bestDS,
    leftConcreteBase: bestLeft,
    rightConcreteBase: bestRight,
  };
}

function addBimolecularEndInitiation(
  endBase: string,
): { dH: number; dS: number } {
  if (endBase === "G" || endBase === "C") {
    return {
      dH: INITIATION_SANTALUCIA_1998.terminalGC.dH,
      dS: INITIATION_SANTALUCIA_1998.terminalGC.dS,
    };
  }
  return {
    dH: INITIATION_SANTALUCIA_1998.terminalAT.dH,
    dS: INITIATION_SANTALUCIA_1998.terminalAT.dS,
  };
}

function emptyStructure(
  kind: SecondaryStructureResult["kind"],
): SecondaryStructureResult {
  return {
    kind,
    deltaG: 0,
    tm: 0,
    stemLength: 0,
    involves3PrimeEnd: false,
    alignmentDiagram: "No significant secondary structure detected.",
    severity: "none",
  };
}

/**
 * Format an ASCII stem-loop diagram for a predicted DNA hairpin.
 */
function formatHairpinDiagram(
  seq: string,
  stem5Start: number,
  stemLen: number,
  stem3Start: number,
): string {
  const leftFlank = seq.slice(0, stem5Start);
  const stem5 = seq.slice(stem5Start, stem5Start + stemLen);
  const loop = seq.slice(stem5Start + stemLen, stem3Start);
  const stem3 = seq.slice(stem3Start, stem3Start + stemLen);
  const rightFlank = seq.slice(stem3Start + stemLen);

  // Reverse 3' stem and 3' flank so they run 3' <- 5' aligned beneath 5' -> 3' stem
  const stem3Rev = stem3.split("").reverse().join("");
  const rightFlankRev = rightFlank.split("").reverse().join("");

  const maxFlank = Math.max(leftFlank.length, rightFlankRev.length);
  const padTop = " ".repeat(maxFlank - leftFlank.length);
  const padBot = " ".repeat(maxFlank - rightFlankRev.length);
  const bars = " ".repeat(maxFlank) + "|".repeat(stemLen);

  const halfLoop = Math.ceil(loop.length / 2);
  const loopTop = loop.slice(0, halfLoop);
  const loopBot = loop.slice(halfLoop).split("").reverse().join("");

  const line1 = `5'-${padTop}${leftFlank}${stem5}\\ ${loopTop}`;
  const line2 = `   ${bars} )`;
  const line3 = `3'-${padBot}${rightFlankRev}${stem3Rev}/ ${loopBot}`;
  return `${line1}\n${line2}\n${line3}`;
}

/**
 * Detect the strongest intramolecular hairpin stem-loop structure in an oligonucleotide.
 */
export function analyzeHairpin(
  sequence: string,
  params?: ThermoParams,
): SecondaryStructureResult {
  validateThermoParams(params);
  const seq = normalizeOligoSequence(sequence);
  const n = seq.length;
  if (n > MAX_SECONDARY_STRUCTURE_OLIGO_LENGTH) {
    throw new RangeError(
      `Oligonucleotide length (${n} nt) exceeds maximum secondary-structure folding limit (${MAX_SECONDARY_STRUCTURE_OLIGO_LENGTH} nt)`,
    );
  }
  const minStem = 3;
  const minLoop = 3;

  if (n < 2 * minStem + minLoop) {
    return emptyStructure("hairpin");
  }

  const tempC = params?.temperatureC ?? 37;
  const tempK = tempC + KELVIN_OFFSET;
  const naMolar = effectiveNaMolar(params);
  const saltStepDS = 0.368 * Math.log(naMolar);
  const termAT = INITIATION_SANTALUCIA_1998.terminalATPenalty;

  let bestDeltaG = Number.POSITIVE_INFINITY;
  let bestTm = 0;
  let bestStemLen = 0;
  let bestStem5Start = -1;
  let bestStem3Start = -1;
  let bestInvolves3Prime = false;

  // Scan all possible stem anchors (i on 5' arm, j on 3' arm pairing antiparallel: i+k pairs with j-k)
  for (let i = 0; i <= n - 2 * minStem - minLoop; i++) {
    for (let j = i + 2 * minStem + minLoop - 1; j < n; j++) {
      // Only start a maximal run if not already extendable outward
      if (i > 0 && j < n - 1 && isWcPair(seq[i - 1], seq[j + 1])) {
        continue;
      }

      // Compute maximum contiguous complementary stem length from (i, j) inward
      const maxPossible = Math.floor((j - i + 1 - minLoop) / 2);
      let maxContig = 0;
      while (
        maxContig < maxPossible &&
        isWcPair(seq[i + maxContig], seq[j - maxContig])
      ) {
        maxContig++;
      }

      if (maxContig < minStem) continue;

      // O(1)-per-step 3-slot lag IUPAC trellis across t = 0 .. maxContig - 1 (strictly O(n^2) total!)
      // Simultaneously evaluates BOTH the full outer run (d = 0, preserving 3'-involvement tie-breaking)
      // AND every trimmed inner sub-stem [d .. t] (t - d + 1 >= minStem = 3) so destabilizing outer A·T
      // base pairs never mask a stronger inner G·C core stem at PCR annealing temperatures.
      let fullValid = [false, false, false, false];
      let fullDH = [0, 0, 0, 0];
      let fullDS = [0, 0, 0, 0];
      let fullDG = [0, 0, 0, 0];

      // Lag states for optimal inner sub-stem ending at step t:
      // len1: sub-stem of length 1 started at t
      // len2: sub-stem of length 2 started at t - 1
      // ge3:  best sub-stem of length >= 3 started at optStart[cIdx] <= t - 2
      let len1Valid = [false, false, false, false];
      let len1DH = [0, 0, 0, 0];
      let len1DS = [0, 0, 0, 0];
      let len1Start = [0, 0, 0, 0];

      let len2Valid = [false, false, false, false];
      let len2DH = [0, 0, 0, 0];
      let len2DS = [0, 0, 0, 0];
      let len2Start = [0, 0, 0, 0];

      let ge3Valid = [false, false, false, false];
      let ge3DH = [0, 0, 0, 0];
      let ge3DS = [0, 0, 0, 0];
      let ge3DG = [0, 0, 0, 0];
      let ge3Start = [0, 0, 0, 0];

      const allowed0 = allowedPairedTopBases(seq[i], seq[j]);
      for (const b0 of allowed0) {
        const idx0 = BASE_IDX[b0];
        const isAT = b0 === "A" || b0 === "T";
        const dH0 = isAT ? termAT.dH : 0;
        const dS0 = isAT ? termAT.dS : 0;
        const dG0 = dH0 - (tempK * dS0) / 1000;
        fullValid[idx0] = true;
        fullDH[idx0] = dH0;
        fullDS[idx0] = dS0;
        fullDG[idx0] = dG0;
        len1Valid[idx0] = true;
        len1DH[idx0] = dH0;
        len1DS[idx0] = dS0;
        len1Start[idx0] = 0;
      }

      const considerCandidate = (
        candDG: number,
        candDH: number,
        candTotalDS: number,
        startOff: number,
        endStep: number,
      ) => {
        if (!Number.isFinite(candDG)) return;
        const subLen = endStep - startOff + 1;
        const stem5Start = i + startOff;
        const stem3Start = j - endStep;
        const stem3Outer = j - startOff;
        const tmC =
          candTotalDS < 0 ? (candDH * 1000) / candTotalDS - KELVIN_OFFSET : 0;
        const involves3Prime = stem3Outer >= n - 2;
        if (
          candDG < bestDeltaG - 0.05 ||
          (Math.abs(candDG - bestDeltaG) <= 0.05 &&
            ((involves3Prime && !bestInvolves3Prime) ||
              (involves3Prime === bestInvolves3Prime && candDG < bestDeltaG)))
        ) {
          bestDeltaG = candDG;
          bestTm = tmC;
          bestStemLen = subLen;
          bestStem5Start = stem5Start;
          bestStem3Start = stem3Start;
          bestInvolves3Prime = involves3Prime;
        }
      };

      for (let t = 1; t < maxContig; t++) {
        const allowedCur = allowedPairedTopBases(seq[i + t], seq[j - t]);

        const nextFullValid = [false, false, false, false];
        const nextFullDH = [0, 0, 0, 0];
        const nextFullDS = [0, 0, 0, 0];
        const nextFullDG = [
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
        ];

        const nextGe3Valid = [false, false, false, false];
        const nextGe3DH = [0, 0, 0, 0];
        const nextGe3DS = [0, 0, 0, 0];
        const nextGe3DG = [
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
        ];
        const nextGe3Start = [0, 0, 0, 0];

        const nextLen2Valid = [false, false, false, false];
        const nextLen2DH = [0, 0, 0, 0];
        const nextLen2DS = [0, 0, 0, 0];
        const nextLen2Start = [0, 0, 0, 0];
        const nextLen2DG = [
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
          Number.POSITIVE_INFINITY,
        ];

        const nextLen1Valid = [false, false, false, false];
        const nextLen1DH = [0, 0, 0, 0];
        const nextLen1DS = [0, 0, 0, 0];
        const nextLen1Start = [t, t, t, t];

        for (const bCur of allowedCur) {
          const curIdx = BASE_IDX[bCur];
          const isAT = bCur === "A" || bCur === "T";
          nextLen1Valid[curIdx] = true;
          nextLen1DH[curIdx] = isAT ? termAT.dH : 0;
          nextLen1DS[curIdx] = isAT ? termAT.dS : 0;

          for (let pIdx = 0; pIdx < 4; pIdx++) {
            const nn = NN_PARAMS_SANTALUCIA_1998[CONCRETE_BASES[pIdx] + bCur];
            if (!nn) continue;

            if (fullValid[pIdx]) {
              const candDH = fullDH[pIdx] + nn.dH;
              const candDS = fullDS[pIdx] + nn.dS + saltStepDS;
              const candDG = candDH - (tempK * candDS) / 1000;
              if (!nextFullValid[curIdx] || candDG < nextFullDG[curIdx]) {
                nextFullValid[curIdx] = true;
                nextFullDH[curIdx] = candDH;
                nextFullDS[curIdx] = candDS;
                nextFullDG[curIdx] = candDG;
              }
            }

            if (len1Valid[pIdx]) {
              const candDH = len1DH[pIdx] + nn.dH;
              const candDS = len1DS[pIdx] + nn.dS + saltStepDS;
              const candDG = candDH - (tempK * candDS) / 1000;
              if (!nextLen2Valid[curIdx] || candDG < nextLen2DG[curIdx]) {
                nextLen2Valid[curIdx] = true;
                nextLen2DH[curIdx] = candDH;
                nextLen2DS[curIdx] = candDS;
                nextLen2DG[curIdx] = candDG;
                nextLen2Start[curIdx] = len1Start[pIdx];
              }
            }

            if (len2Valid[pIdx]) {
              const candDH = len2DH[pIdx] + nn.dH;
              const candDS = len2DS[pIdx] + nn.dS + saltStepDS;
              const candDG = candDH - (tempK * candDS) / 1000;
              if (!nextGe3Valid[curIdx] || candDG < nextGe3DG[curIdx]) {
                nextGe3Valid[curIdx] = true;
                nextGe3DH[curIdx] = candDH;
                nextGe3DS[curIdx] = candDS;
                nextGe3DG[curIdx] = candDG;
                nextGe3Start[curIdx] = len2Start[pIdx];
              }
            }

            if (ge3Valid[pIdx]) {
              const candDH = ge3DH[pIdx] + nn.dH;
              const candDS = ge3DS[pIdx] + nn.dS + saltStepDS;
              const candDG = candDH - (tempK * candDS) / 1000;
              if (!nextGe3Valid[curIdx] || candDG < nextGe3DG[curIdx]) {
                nextGe3Valid[curIdx] = true;
                nextGe3DH[curIdx] = candDH;
                nextGe3DS[curIdx] = candDS;
                nextGe3DG[curIdx] = candDG;
                nextGe3Start[curIdx] = ge3Start[pIdx];
              }
            }
          }
        }

        fullValid = nextFullValid;
        fullDH = nextFullDH;
        fullDS = nextFullDS;
        fullDG = nextFullDG;
        len1Valid = nextLen1Valid;
        len1DH = nextLen1DH;
        len1DS = nextLen1DS;
        len1Start = nextLen1Start;
        len2Valid = nextLen2Valid;
        len2DH = nextLen2DH;
        len2DS = nextLen2DS;
        len2Start = nextLen2Start;
        ge3Valid = nextGe3Valid;
        ge3DH = nextGe3DH;
        ge3DS = nextGe3DS;
        ge3DG = nextGe3DG;
        ge3Start = nextGe3Start;

        const L = t + 1;
        if (L < minStem) continue;
        const loopLen = j - t - (i + t + 1) + 1;
        if (loopLen < minLoop) continue;

        const loop = hairpinLoopEnergy(loopLen, tempK);

        // 1. Evaluate full outer stem (startOff = 0)
        for (let cIdx = 0; cIdx < 4; cIdx++) {
          if (!fullValid[cIdx]) continue;
          const endBase = CONCRETE_BASES[cIdx];
          const isAT = endBase === "A" || endBase === "T";
          const dH = fullDH[cIdx] + (isAT ? termAT.dH : 0);
          const totalDS = fullDS[cIdx] + (isAT ? termAT.dS : 0) + loop.dS;
          const dG = dH - (tempK * totalDS) / 1000;
          considerCandidate(dG, dH, totalDS, 0, t);
        }

        // 2. Evaluate optimal trimmed inner sub-stem (startOff = ge3Start[cIdx] >= 0)
        for (let cIdx = 0; cIdx < 4; cIdx++) {
          if (!ge3Valid[cIdx] || ge3Start[cIdx] === 0) continue;
          const endBase = CONCRETE_BASES[cIdx];
          const isAT = endBase === "A" || endBase === "T";
          const dH = ge3DH[cIdx] + (isAT ? termAT.dH : 0);
          const totalDS = ge3DS[cIdx] + (isAT ? termAT.dS : 0) + loop.dS;
          const dG = dH - (tempK * totalDS) / 1000;
          considerCandidate(dG, dH, totalDS, ge3Start[cIdx], t);
        }
      }
    }
  }

  if (bestStem5Start < 0 || bestDeltaG >= 2.0) {
    return emptyStructure("hairpin");
  }

  const roundedDG = round2(bestDeltaG);
  const roundedTm = round1(Math.max(0, bestTm));

  let severity: SecondaryStructureResult["severity"] = "none";
  if (roundedDG <= -5.0 || (bestInvolves3Prime && roundedDG <= -3.0)) {
    severity = "critical";
  } else if (roundedDG <= -3.0 || (bestInvolves3Prime && roundedDG <= -1.5)) {
    severity = "warning";
  } else if (roundedDG <= -1.0) {
    severity = "low";
  }

  return {
    kind: "hairpin",
    deltaG: roundedDG,
    tm: roundedTm,
    stemLength: bestStemLen,
    involves3PrimeEnd: bestInvolves3Prime,
    alignmentDiagram: formatHairpinDiagram(
      seq,
      bestStem5Start,
      bestStemLen,
      bestStem3Start,
    ),
    severity,
  };
}

interface DimerCandidate {
  deltaG: number;
  tm: number;
  stemLength: number;
  threePrimeRun: number;
  involves3PrimeEnd: boolean;
  shift: number;
  /** Risk score used to prioritize dangerous 3'-end extendable dimers. */
  riskScore: number;
}

/**
 * Format a column-aligned ASCII dimer diagram for seqA (5'->3') vs seqB reversed (3'->5').
 * `shift` is the index in seqA aligned with index 0 of seqBRev (which is the 3' end of seqB).
 */
function formatDimerDiagram(seqA: string, seqB: string, shift: number): string {
  const seqBRev = seqB.split("").reverse().join("");
  const padA = shift < 0 ? -shift : 0;
  const padB = shift > 0 ? shift : 0;
  const totalWidth = Math.max(padA + seqA.length, padB + seqBRev.length);

  let matchLine = "";
  for (let col = 0; col < totalWidth; col++) {
    const idxA = col - padA;
    const idxB = col - padB;
    if (
      idxA >= 0 &&
      idxA < seqA.length &&
      idxB >= 0 &&
      idxB < seqBRev.length &&
      isWcPair(seqA[idxA], seqBRev[idxB])
    ) {
      matchLine += "|";
    } else {
      matchLine += " ";
    }
  }

  const topLine = `5'-${" ".repeat(padA)}${seqA}-3'`;
  const midLine = `   ${matchLine.trimEnd()}`;
  const botLine = `3'-${" ".repeat(padB)}${seqBRev}-5'`;
  return `${topLine}\n${midLine}\n${botLine}`;
}

/**
 * Core dimer scanner shared by self-dimer and hetero-dimer analysis.
 * Scans every ungapped register offset of seqA (5'->3') against seqB (3'->5'),
 * evaluating contiguous stems and 1-bp internal mismatch bridges, with heightened
 * sensitivity to 3'-end extendable dimers.
 */
function scanDimer(
  seqAInput: string,
  seqBInput: string,
  kind: "self_dimer" | "hetero_dimer",
  params?: ThermoParams,
): SecondaryStructureResult {
  validateThermoParams(params);
  const seqA = normalizeOligoSequence(seqAInput);
  const seqB = normalizeOligoSequence(seqBInput);
  const lenA = seqA.length;
  const lenB = seqB.length;
  if (
    lenA > MAX_SECONDARY_STRUCTURE_OLIGO_LENGTH ||
    lenB > MAX_SECONDARY_STRUCTURE_OLIGO_LENGTH
  ) {
    throw new RangeError(
      `Oligonucleotide length (${Math.max(lenA, lenB)} nt) exceeds maximum secondary-structure folding limit (${MAX_SECONDARY_STRUCTURE_OLIGO_LENGTH} nt)`,
    );
  }
  if (lenA < 3 || lenB < 3) {
    return emptyStructure(kind);
  }

  const profile = getPolymeraseProfile(params?.polymerase ?? "q5");
  const tempC = params?.temperatureC ?? 37;
  const tempK = tempC + KELVIN_OFFSET;
  const naMolar = effectiveNaMolar(params);
  const ctMolar = Math.max(
    1e-12,
    (params?.primerConcentrationNm ?? profile.primerConcentrationNm) * 1e-9,
  );
  const seqBRev = seqB.split("").reverse().join("");
  const symDivisor = kind === "self_dimer" ? 1 : 4;

  let best: DimerCandidate | null = null;
  let hasSevereExtendable3Prime = false;

  // shift aligns seqBRev[0] (3' end of seqB) with seqA[shift]
  for (let shift = -(lenB - 2); shift <= lenA - 2; shift++) {
    const startA = Math.max(0, shift);
    const endA = Math.min(lenA, shift + lenB);
    const overlapLen = endA - startA;
    if (overlapLen < 3) continue;

    // Identify all maximal contiguous WC runs within this overlap
    const runs: Array<{ aStart: number; aEnd: number; len: number }> = [];
    let pos = startA;
    while (pos < endA) {
      if (isWcPair(seqA[pos], seqBRev[pos - shift])) {
        const runStart = pos;
        while (pos < endA && isWcPair(seqA[pos], seqBRev[pos - shift])) {
          pos++;
        }
        runs.push({ aStart: runStart, aEnd: pos, len: pos - runStart });
      } else {
        pos++;
      }
    }

    if (runs.length === 0) continue;

    // Evaluate individual runs AND pairs of adjacent runs separated by a 1-bp internal mismatch
    const blocks: Array<{
      aStart: number;
      aEnd: number;
      maxContigLen: number;
      dH: number;
      dS: number;
      mismatchPenaltyDG: number;
    }> = [];

    for (let r = 0; r < runs.length; r++) {
      const run = runs[r];
      if (run.len >= 3) {
        const subA = seqA.slice(run.aStart, run.aEnd);
        const subOpp = seqBRev.slice(run.aStart - shift, run.aEnd - shift);
        const { dH, dS } = evaluateHelixStackThermoIupac(
          subA,
          subOpp,
          naMolar,
          tempK,
          true,
          false,
        );
        blocks.push({
          aStart: run.aStart,
          aEnd: run.aEnd,
          maxContigLen: run.len,
          dH,
          dS,
          mismatchPenaltyDG: 0,
        });

        // Also check trimmed inner sub-runs (when outer A·T bases destabilize a core G·C duplex at high T)
        if (run.len >= 4) {
          let leftTrim = 0;
          while (
            leftTrim < run.len - 3 &&
            /^[ATW]$/.test(subA[leftTrim])
          ) {
            leftTrim++;
          }
          let rightTrim = 0;
          while (
            rightTrim < run.len - leftTrim - 3 &&
            /^[ATW]$/.test(subA[run.len - 1 - rightTrim])
          ) {
            rightTrim++;
          }
          if (leftTrim > 0 || rightTrim > 0) {
            const trimmedStart = run.aStart + leftTrim;
            const trimmedEnd = run.aEnd - rightTrim;
            if (trimmedEnd - trimmedStart >= 3) {
              const inner = evaluateHelixStackThermoIupac(
                seqA.slice(trimmedStart, trimmedEnd),
                seqBRev.slice(trimmedStart - shift, trimmedEnd - shift),
                naMolar,
                tempK,
                true,
                false,
              );
              blocks.push({
                aStart: trimmedStart,
                aEnd: trimmedEnd,
                maxContigLen: trimmedEnd - trimmedStart,
                dH: inner.dH,
                dS: inner.dS,
                mismatchPenaltyDG: 0,
              });
            }
          }
        }
      }
      // Bridge across one or more consecutive 1-bp internal mismatches when flanking stems are >= 2 bp,
      // applying bimolecular initiation ONLY at the outer duplex termini (never at internal mismatch boundaries).
      if (run.len >= 2 && r + 1 < runs.length) {
        const firstStack = evaluateHelixStackThermoIupac(
          seqA.slice(run.aStart, run.aEnd),
          seqBRev.slice(run.aStart - shift, run.aEnd - shift),
          naMolar,
          tempK,
          false,
          false,
        );
        let stackDH = firstStack.dH;
        let stackDS = firstStack.dS;
        let maxContigLen = run.len;
        let mismatchCount = 0;
        let cur = run;
        const leftOuterInit = addBimolecularEndInitiation(firstStack.leftConcreteBase);

        for (let nxtIdx = r + 1; nxtIdx < runs.length; nxtIdx++) {
          const next = runs[nxtIdx];
          const gap = next.aStart - cur.aEnd;
          if (gap !== 1 || next.len < 2) break;

          const nextStack = evaluateHelixStackThermoIupac(
            seqA.slice(next.aStart, next.aEnd),
            seqBRev.slice(next.aStart - shift, next.aEnd - shift),
            naMolar,
            tempK,
            false,
            false,
          );
          stackDH += nextStack.dH;
          stackDS += nextStack.dS;
          maxContigLen = Math.max(maxContigLen, next.len);
          mismatchCount++;
          cur = next;

          const rightOuterInit = addBimolecularEndInitiation(nextStack.rightConcreteBase);
          // Internal 1x1 mismatch destabilization penalty (~+1.6 kcal/mol at 37°C per mismatch)
          blocks.push({
            aStart: run.aStart,
            aEnd: next.aEnd,
            maxContigLen,
            dH: stackDH + leftOuterInit.dH + rightOuterInit.dH,
            dS: stackDS + leftOuterInit.dS + rightOuterInit.dS,
            mismatchPenaltyDG: 1.6 * mismatchCount,
          });
        }
      }
    }

    for (const blk of blocks) {
      const deltaG = blk.dH - (tempK * blk.dS) / 1000 + blk.mismatchPenaltyDG;
      const effDS = blk.dS - (blk.mismatchPenaltyDG * 1000) / tempK;
      // For degenerate IUPAC self_dimer where an index aligns against itself (`2 * pos === lenA - 1 + shift`),
      // no single concrete sequence in the pool can pair base `pos` with itself as a homodimer;
      // pairing occurs only as a cross-species heterodimer (`symDivisor = 4`) between two distinct
      // sub-species diluted across the degenerate pool (`ctMolar / selfPairDegeneracy`).
      let blkSymDivisor = symDivisor;
      let blkCtMolar = ctMolar;
      if (kind === "self_dimer") {
        const doubleSelfPos = lenA - 1 + shift;
        if (doubleSelfPos % 2 === 0) {
          const selfPos = doubleSelfPos / 2;
          if (selfPos >= blk.aStart && selfPos < blk.aEnd) {
            const degenCount = IUPAC_EXPANSION[seqA[selfPos]]?.length ?? 1;
            if (degenCount > 1) {
              blkSymDivisor = 4;
              blkCtMolar = Math.max(1e-15, ctMolar / degenCount);
            }
          }
        }
      }
      const denom = effDS + GAS_CONSTANT_CAL * Math.log(blkCtMolar / blkSymDivisor);
      const tmC = denom < 0 ? (blk.dH * 1000) / denom - KELVIN_OFFSET : 0;

      // Check polymerase-extendable 3' end involvement:
      // A 3' terminus is only extendable by DNA polymerase if (a) >= 3 contiguous bp anchor at the 3' end
      // AND (b) the partner strand has >= 1 unpaired 5'-overhanging template base beyond that 3' end
      // (a flush 3'-to-5' duplex with 0 template overhang cannot be extended).
      const seqAHas5PrimeTemplate = lenA - 1 - shift < lenB - 1;
      let threePrimeRunA = 0;
      if (blk.aEnd === lenA && seqAHas5PrimeTemplate) {
        let k = lenA - 1;
        while (k >= blk.aStart && isWcPair(seqA[k], seqBRev[k - shift])) {
          threePrimeRunA++;
          k--;
        }
      }

      const seqBHas5PrimeTemplate = shift > 0;
      let threePrimeRunB = 0;
      if (shift >= 0 && blk.aStart === shift && seqBHas5PrimeTemplate) {
        // seqBRev[0] is the 3' terminal base of seqB! Walk right in seqA / seqBRev
        let k = shift;
        while (k < blk.aEnd && isWcPair(seqA[k], seqBRev[k - shift])) {
          threePrimeRunB++;
          k++;
        }
      }

      const threePrimeRun = Math.max(threePrimeRunA, threePrimeRunB);
      // 3'-end extendable when at least 3 contiguous bp anchor at an extendable 3' terminus
      // AND the duplex is actually thermodynamically favorable (deltaG < 0)
      const involves3PrimeEnd = threePrimeRun >= 3 && deltaG < 0;
      if (involves3PrimeEnd && threePrimeRun >= 4 && deltaG <= -5.0) {
        hasSevereExtendable3Prime = true;
      }

      // Risk score prioritizes dangerous 3'-end dimers over mildly stronger internal dimers
      const threePrimeBoost = involves3PrimeEnd
        ? 3.0 + Math.max(0, threePrimeRun - 3) * 1.2
        : 0;
      const riskScore = -deltaG + threePrimeBoost;

      if (!best || riskScore > best.riskScore) {
        best = {
          deltaG,
          tm: tmC,
          stemLength: blk.maxContigLen,
          threePrimeRun,
          involves3PrimeEnd,
          shift,
          riskScore,
        };
      }
    }
  }

  if (!best || best.deltaG >= 0 || (best.deltaG > -1.0 && best.threePrimeRun < 4)) {
    return emptyStructure(kind);
  }

  const roundedDG = round2(best.deltaG);
  const roundedTm = round1(Math.max(0, best.tm));

  let severity: SecondaryStructureResult["severity"] = "none";
  if (
    roundedDG <= -9.0 ||
    (best.involves3PrimeEnd &&
      (roundedDG <= -6.0 || (best.threePrimeRun >= 4 && roundedDG <= -2.5)))
  ) {
    severity = "critical";
  } else if (
    roundedDG <= -6.0 ||
    (best.involves3PrimeEnd && roundedDG <= -4.0)
  ) {
    severity = "warning";
  } else if (roundedDG <= -3.0 || best.involves3PrimeEnd) {
    severity = "low";
  }

  const effectiveInvolves3Prime =
    best.involves3PrimeEnd || hasSevereExtendable3Prime;

  return {
    kind,
    deltaG: roundedDG,
    tm: roundedTm,
    stemLength: best.stemLength,
    involves3PrimeEnd: effectiveInvolves3Prime,
    alignmentDiagram: formatDimerDiagram(seqA, seqB, best.shift),
    severity,
  };
}

/** Detect self-dimer formation for a single primer sequence. */
export function analyzeSelfDimer(
  sequence: string,
  params?: ThermoParams,
): SecondaryStructureResult {
  return scanDimer(sequence, sequence, "self_dimer", params);
}

/** Detect hetero-dimer (cross-dimer) formation between two primers (e.g. forward & reverse). */
export function analyzeHeteroDimer(
  seqA: string,
  seqB: string,
  params?: ThermoParams,
): SecondaryStructureResult {
  return scanDimer(seqA, seqB, "hetero_dimer", params);
}

/**
 * Run complete secondary structure analysis (hairpin + self-dimer) for an oligonucleotide.
 */
export function analyzeSecondaryStructure(
  sequence: string,
  params?: ThermoParams,
): SecondaryStructureBundle {
  return {
    hairpin: analyzeHairpin(sequence, params),
    selfDimer: analyzeSelfDimer(sequence, params),
  };
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}
