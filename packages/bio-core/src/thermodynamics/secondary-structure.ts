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
import { normalizeOligoSequence } from "./tm";

export interface SecondaryStructureBundle {
  hairpin: SecondaryStructureResult;
  selfDimer: SecondaryStructureResult;
}

const WC_PAIR: Readonly<Record<string, string>> = {
  A: "T",
  T: "A",
  C: "G",
  G: "C",
};

function isWcPair(a: string, b: string): boolean {
  return WC_PAIR[a] === b;
}

/**
 * Compute effective monovalent Na+ equivalent molarity (M) from ThermoParams
 * for SantaLucia salt entropy scaling: [Na+]_eq = [Mon+] + 3.3 * sqrt([Mg2+]_free).
 */
function effectiveNaMolar(params?: ThermoParams): number {
  const profile = getPolymeraseProfile(params?.polymerase ?? "q5");
  const monMm = params?.monovalentMm ?? profile.monovalentMolarityMm;
  const mgMm = params?.mg2Mm ?? profile.mg2MolarityMm;
  const dntpMm = params?.dntpMm ?? profile.dntpMolarityMm;
  const freeMgM = Math.max(0, mgMm - dntpMm) * 1e-3;
  const monM = Math.max(0, monMm) * 1e-3;
  // Convert free Mg2+ to equivalent monovalent activity (SantaLucia / von Ahsen)
  const eqNa = monM + 0.12 * Math.sqrt(freeMgM * 1e3);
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
 * WITHOUT terminal initiation or terminal A·T penalties (used when bridging across internal mismatches).
 */
function evaluateHelixStackThermo(
  stemSeq: string,
  naMolar: number,
): { dH: number; dS: number } {
  const n = stemSeq.length;
  if (n < 2) return { dH: 0, dS: 0 };

  let dH = 0;
  let dS = 0;

  for (let i = 0; i < n - 1; i++) {
    const pair = stemSeq[i] + stemSeq[i + 1];
    const p = NN_PARAMS_SANTALUCIA_1998[pair];
    if (p) {
      dH += p.dH;
      dS += p.dS;
    }
  }

  // SantaLucia (1998) Eq. 7 salt entropy correction: ΔS(Na+) = ΔS(1M) + 0.368 * (N - 1) * ln([Na+])
  dS += 0.368 * (n - 1) * Math.log(naMolar);
  return { dH, dS };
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

/**
 * Compute thermodynamic stability of a contiguous Watson-Crick duplex stem
 * given its 5'->3' top strand sequence (`stemSeq`).
 */
function evaluateStemThermo(
  stemSeq: string,
  naMolar: number,
  bimolecular: boolean,
): { dH: number; dS: number } {
  const n = stemSeq.length;
  if (n < 2) return { dH: 0, dS: 0 };

  let { dH, dS } = evaluateHelixStackThermo(stemSeq, naMolar);

  if (bimolecular) {
    // Full SantaLucia (1998) per-end bimolecular initiation
    for (const endBase of [stemSeq[0], stemSeq[n - 1]]) {
      const init = addBimolecularEndInitiation(endBase);
      dH += init.dH;
      dS += init.dS;
    }
  } else {
    // Intramolecular hairpin: initiation replaced by loop closure; keep terminal A·T penalties
    for (const endBase of [stemSeq[0], stemSeq[n - 1]]) {
      if (endBase === "A" || endBase === "T") {
        dH += INITIATION_SANTALUCIA_1998.terminalATPenalty.dH;
        dS += INITIATION_SANTALUCIA_1998.terminalATPenalty.dS;
      }
    }
  }

  return { dH, dS };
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
  const seq = normalizeOligoSequence(sequence);
  const n = seq.length;
  const minStem = 3;
  const minLoop = 3;

  if (n < 2 * minStem + minLoop) {
    return emptyStructure("hairpin");
  }

  const tempC = params?.temperatureC ?? 37;
  const tempK = tempC + KELVIN_OFFSET;
  const naMolar = effectiveNaMolar(params);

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
      let maxPossible = Math.floor((j - i + 1 - minLoop) / 2);
      let maxContig = 0;
      while (
        maxContig < maxPossible &&
        isWcPair(seq[i + maxContig], seq[j - maxContig])
      ) {
        maxContig++;
      }

      if (maxContig < minStem) continue;

      // Evaluate sub-stems of length L in [minStem .. maxContig] (in case opening a terminal AT
      // or slightly larger loop yields a more favorable ΔG)
      for (let L = minStem; L <= maxContig; L++) {
        const stem5End = i + L;
        const stem3Start = j - L + 1;
        const loopLen = stem3Start - stem5End;
        if (loopLen < minLoop) continue;

        const stemSeq = seq.slice(i, stem5End);
        const { dH, dS } = evaluateStemThermo(stemSeq, naMolar, false);
        const loop = hairpinLoopEnergy(loopLen, tempK);
        const totalDS = dS + loop.dS;
        const deltaG = dH - (tempK * totalDS) / 1000;

        // Unimolecular hairpin Tm (°C)
        const tmC = totalDS < 0 ? (dH * 1000) / totalDS - KELVIN_OFFSET : 0;
        const involves3Prime = j >= n - 2;

        // Prefer lower ΔG; break near-ties by 3' involvement or longer stem
        if (
          deltaG < bestDeltaG - 0.05 ||
          (Math.abs(deltaG - bestDeltaG) <= 0.05 &&
            (involves3Prime && !bestInvolves3Prime))
        ) {
          bestDeltaG = deltaG;
          bestTm = tmC;
          bestStemLen = L;
          bestStem5Start = i;
          bestStem3Start = stem3Start;
          bestInvolves3Prime = involves3Prime;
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
  const seqA = normalizeOligoSequence(seqAInput);
  const seqB = normalizeOligoSequence(seqBInput);
  const lenA = seqA.length;
  const lenB = seqB.length;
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
        const sub = seqA.slice(run.aStart, run.aEnd);
        const { dH, dS } = evaluateStemThermo(sub, naMolar, true);
        blocks.push({
          aStart: run.aStart,
          aEnd: run.aEnd,
          maxContigLen: run.len,
          dH,
          dS,
          mismatchPenaltyDG: 0,
        });
      }
      // Bridge across one or more consecutive 1-bp internal mismatches when flanking stems are >= 2 bp,
      // applying bimolecular initiation ONLY at the outer duplex termini (never at internal mismatch boundaries).
      if (run.len >= 2 && r + 1 < runs.length) {
        let stackDH = evaluateHelixStackThermo(
          seqA.slice(run.aStart, run.aEnd),
          naMolar,
        ).dH;
        let stackDS = evaluateHelixStackThermo(
          seqA.slice(run.aStart, run.aEnd),
          naMolar,
        ).dS;
        let maxContigLen = run.len;
        let mismatchCount = 0;
        let cur = run;
        const leftOuterInit = addBimolecularEndInitiation(seqA[run.aStart]);

        for (let nxtIdx = r + 1; nxtIdx < runs.length; nxtIdx++) {
          const next = runs[nxtIdx];
          const gap = next.aStart - cur.aEnd;
          if (gap !== 1 || next.len < 2) break;

          const nextStack = evaluateHelixStackThermo(
            seqA.slice(next.aStart, next.aEnd),
            naMolar,
          );
          stackDH += nextStack.dH;
          stackDS += nextStack.dS;
          maxContigLen = Math.max(maxContigLen, next.len);
          mismatchCount++;
          cur = next;

          const rightOuterInit = addBimolecularEndInitiation(seqA[next.aEnd - 1]);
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
      const denom = effDS + GAS_CONSTANT_CAL * Math.log(ctMolar / symDivisor);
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
