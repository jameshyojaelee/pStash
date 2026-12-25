/**
 * Polymerase-aware oligonucleotide melting temperature (Tm), annealing temperature (Ta),
 * Owczarzy (2004/2008) salt correction, and biophysical oligo property calculations.
 */

import type {
  PolymeraseId,
  PolymeraseProfile,
  ThermoParams,
  TmResult,
} from "../types/thermo";
import {
  BRESLAUER_INITIATION,
  EXTINCTION_DIMER_260,
  EXTINCTION_MONOMER_260,
  GAS_CONSTANT_CAL,
  getPolymeraseProfile,
  INITIATION_SANTALUCIA_1998,
  KELVIN_OFFSET,
  NN_PARAMS_BRESLAUER_1986,
  NN_PARAMS_SANTALUCIA_1998,
  OWCZARZY_2008_COEFFS,
  SSDNA_BASE_MW_DA,
  SSDNA_OH_CORRECTION_DA,
} from "./nn-params";

/** Result of polymerase-aware primer pair annealing temperature calculation. */
export interface PairTaResult {
  polymerase: PolymeraseId;
  forwardTm: TmResult;
  reverseTm: TmResult;
  /** Absolute difference |Tm_fwd - Tm_rev| in °C. */
  tmDiff: number;
  /** Recommended PCR annealing temperature Ta in °C. */
  recommendedTa: number;
  warnings: string[];
}

/** Owczarzy (2008) salt regime classification. */
export type OwczarzyRegime = "monovalent" | "mixed" | "divalent";

const COMPLEMENT_BASE: Record<string, string> = {
  A: "T",
  T: "A",
  C: "G",
  G: "C",
  N: "N",
  R: "Y",
  Y: "R",
  S: "S",
  W: "W",
  K: "M",
  M: "K",
  B: "V",
  V: "B",
  D: "H",
  H: "D",
};

/** Normalize an oligo sequence: uppercase, convert RNA U -> T, strip non-IUPAC/non-DNA characters. */
export function normalizeOligoSequence(seq: string): string {
  return seq
    .toUpperCase()
    .replace(/U/g, "T")
    .replace(/[^ACGTRYSWKMBDHVN]/g, "");
}

/** Reverse-complement a DNA sequence (IUPAC-safe). */
export function reverseComplementOligo(seq: string): string {
  const clean = normalizeOligoSequence(seq);
  let out = "";
  for (let i = clean.length - 1; i >= 0; i--) {
    out += COMPLEMENT_BASE[clean[i]] ?? "N";
  }
  return out;
}

/** Check if a DNA sequence is strictly self-complementary (palindromic). */
export function isSelfComplementary(seq: string): boolean {
  const clean = normalizeOligoSequence(seq);
  if (clean.length === 0 || clean.length % 2 !== 0) return false;
  return clean === reverseComplementOligo(clean);
}

/** Compute GC content percentage (0..100). */
export function computeGcPercent(seq: string): number {
  const clean = normalizeOligoSequence(seq);
  if (clean.length === 0) return 0;
  let gc = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "G" || ch === "C" || ch === "S") {
      gc += 1;
    } else if (ch === "R" || ch === "Y" || ch === "K" || ch === "M" || ch === "N") {
      gc += 0.5;
    } else if (ch === "B" || ch === "V") {
      gc += 2 / 3;
    } else if (ch === "D" || ch === "H") {
      gc += 1 / 3;
    }
  }
  return (gc / clean.length) * 100;
}

/** Longest contiguous identical-base homopolymer run length. */
export function computeMaxHomopolymer(seq: string): number {
  const clean = normalizeOligoSequence(seq);
  if (clean.length === 0) return 0;
  let maxRun = 1;
  let currentRun = 1;
  for (let i = 1; i < clean.length; i++) {
    if (clean[i] === clean[i - 1]) {
      currentRun++;
      if (currentRun > maxRun) maxRun = currentRun;
    } else {
      currentRun = 1;
    }
  }
  return maxRun;
}

/**
 * Evaluate whether an oligo has a healthy 3' GC clamp:
 * 1–2 G/C bases in the last 2 nt AND no more than 3 G/C bases in the last 5 nt
 * (avoiding sticky GGGG/CCCC 3' mispriming clamps).
 */
export function evaluateGcClamp(seq: string): boolean {
  const clean = normalizeOligoSequence(seq);
  if (clean.length < 2) return false;
  const last2 = clean.slice(-2);
  const last5 = clean.slice(-5);
  let gcLast2 = 0;
  for (let i = 0; i < last2.length; i++) {
    if (last2[i] === "G" || last2[i] === "C") gcLast2++;
  }
  let gcLast5 = 0;
  for (let i = 0; i < last5.length; i++) {
    if (last5[i] === "G" || last5[i] === "C") gcLast5++;
  }
  return gcLast2 >= 1 && gcLast2 <= 2 && gcLast5 <= 3;
}

/** Compute ssDNA molecular weight (Da) for an unmodified 5'-OH / 3'-OH oligo. */
export function computeOligoMolecularWeight(seq: string): number {
  const clean = normalizeOligoSequence(seq);
  if (clean.length === 0) return 0;
  let mw = 0;
  for (let i = 0; i < clean.length; i++) {
    mw += SSDNA_BASE_MW_DA[clean[i]] ?? 308.95; // mean dNMP for ambiguous bases
  }
  return Math.max(0, round2(mw - SSDNA_OH_CORRECTION_DA));
}

function lookupMonomerExtinction(base: string): number {
  const direct = EXTINCTION_MONOMER_260[base];
  if (direct !== undefined) return direct;
  const bases = IUPAC_EXPAND[base] ?? IUPAC_EXPAND.N;
  let sum = 0;
  for (const b of bases) {
    sum += EXTINCTION_MONOMER_260[b] ?? 10750;
  }
  return sum / bases.length;
}

function lookupDimerExtinction(b1: string, b2: string): number {
  const direct = EXTINCTION_DIMER_260[b1 + b2];
  if (direct !== undefined) return direct;
  const bases1 = IUPAC_EXPAND[b1] ?? IUPAC_EXPAND.N;
  const bases2 = IUPAC_EXPAND[b2] ?? IUPAC_EXPAND.N;
  let sum = 0;
  let count = 0;
  for (const x of bases1) {
    for (const y of bases2) {
      const val = EXTINCTION_DIMER_260[x + y];
      if (val !== undefined) {
        sum += val;
        count++;
      }
    }
  }
  return count > 0 ? sum / count : 20400;
}

/**
 * Compute nearest-neighbor molar extinction coefficient ε260 in L/(mol·cm)
 * per Tataurov et al. (2008) / IDT OligoAnalyzer, averaging over IUPAC ambiguity codes.
 */
export function computeExtinctionCoeff260(seq: string): number {
  const clean = normalizeOligoSequence(seq);
  const n = clean.length;
  if (n === 0) return 0;
  if (n === 1) return Math.round(lookupMonomerExtinction(clean[0]));

  let sum = 0;
  for (let i = 0; i < n - 1; i++) {
    sum += lookupDimerExtinction(clean[i], clean[i + 1]);
  }
  for (let i = 1; i < n - 1; i++) {
    sum -= lookupMonomerExtinction(clean[i]);
  }
  return Math.round(sum);
}

/**
 * Basic Wallace / Marmur-Doty salt-independent reference Tm (°C).
 * - < 14 nt: 2*(A+T) + 4*(G+C)
 * - >= 14 nt: 64.9 + 41*(G+C - 16.4)/N
 */
export function computeBasicTm(seq: string): number {
  const clean = normalizeOligoSequence(seq);
  const n = clean.length;
  if (n === 0) return 0;
  let gc = 0;
  let at = 0;
  for (let i = 0; i < n; i++) {
    const c = clean[i];
    if (c === "G" || c === "C" || c === "S") {
      gc += 1;
    } else if (c === "A" || c === "T" || c === "W") {
      at += 1;
    } else if (c === "B" || c === "V") {
      gc += 2 / 3;
      at += 1 / 3;
    } else if (c === "D" || c === "H") {
      gc += 1 / 3;
      at += 2 / 3;
    } else {
      gc += 0.5;
      at += 0.5;
    }
  }
  if (n < 14) {
    return round2(2 * at + 4 * gc);
  }
  return round2(64.9 + (41 * (gc - 16.4)) / n);
}

/**
 * Expand a single ambiguous IUPAC base into canonical A/C/G/T possibilities
 * so NN lookup averages gracefully over degenerate bases without failing.
 */
const IUPAC_EXPAND: Record<string, readonly string[]> = {
  A: ["A"],
  C: ["C"],
  G: ["G"],
  T: ["T"],
  R: ["A", "G"],
  Y: ["C", "T"],
  S: ["G", "C"],
  W: ["A", "T"],
  K: ["G", "T"],
  M: ["A", "C"],
  B: ["C", "G", "T"],
  D: ["A", "G", "T"],
  H: ["A", "C", "T"],
  V: ["A", "C", "G"],
  N: ["A", "C", "G", "T"],
};

function lookupNnStep(
  b1: string,
  b2: string,
  table: Readonly<Record<string, { dH: number; dS: number }>>,
): { dH: number; dS: number } {
  const direct = table[b1 + b2];
  if (direct) return direct;
  const bases1 = IUPAC_EXPAND[b1] ?? IUPAC_EXPAND.N;
  const bases2 = IUPAC_EXPAND[b2] ?? IUPAC_EXPAND.N;
  let dH = 0;
  let dS = 0;
  let count = 0;
  for (const x of bases1) {
    for (const y of bases2) {
      const p = table[x + y];
      if (p) {
        dH += p.dH;
        dS += p.dS;
        count++;
      }
    }
  }
  return count > 0 ? { dH: dH / count, dS: dS / count } : { dH: -8.2, dS: -22.0 };
}

/**
 * Sum SantaLucia (1998) nearest-neighbor ΔH° (kcal/mol) and ΔS° (cal/(mol·K)) at 1 M NaCl,
 * including helix initiation, terminal A·T penalties, and self-complementary symmetry correction.
 */
export function computeSantaLucia1M(seq: string): {
  dH: number;
  dS: number;
  selfComplementary: boolean;
} {
  const clean = normalizeOligoSequence(seq);
  const n = clean.length;
  if (n < 2) {
    return { dH: 0, dS: 0, selfComplementary: false };
  }

  let dH = 0;
  let dS = 0;

  // Per-end initiation (SantaLucia 1998 Table 1: terminal GC vs terminal AT)
  for (const endBase of [clean[0], clean[n - 1]]) {
    if (endBase === "G" || endBase === "C" || endBase === "S") {
      dH += INITIATION_SANTALUCIA_1998.terminalGC.dH;
      dS += INITIATION_SANTALUCIA_1998.terminalGC.dS;
    } else if (endBase === "A" || endBase === "T" || endBase === "W") {
      dH += INITIATION_SANTALUCIA_1998.terminalAT.dH;
      dS += INITIATION_SANTALUCIA_1998.terminalAT.dS;
    } else {
      // Ambiguous end: average GC and AT initiation
      dH +=
        (INITIATION_SANTALUCIA_1998.terminalGC.dH +
          INITIATION_SANTALUCIA_1998.terminalAT.dH) /
        2;
      dS +=
        (INITIATION_SANTALUCIA_1998.terminalGC.dS +
          INITIATION_SANTALUCIA_1998.terminalAT.dS) /
        2;
    }
  }

  for (let i = 0; i < n - 1; i++) {
    const step = lookupNnStep(clean[i], clean[i + 1], NN_PARAMS_SANTALUCIA_1998);
    dH += step.dH;
    dS += step.dS;
  }

  const selfComp = isSelfComplementary(clean);
  if (selfComp) {
    dH += INITIATION_SANTALUCIA_1998.symmetryCorrection.dH;
    dS += INITIATION_SANTALUCIA_1998.symmetryCorrection.dS;
  }

  return { dH, dS, selfComplementary: selfComp };
}

/**
 * Sum Breslauer (1986) nearest-neighbor ΔH° and ΔS° (used by Phusion HF Tm model).
 */
export function computeBreslauer1M(seq: string): {
  dH: number;
  dS: number;
  selfComplementary: boolean;
} {
  const clean = normalizeOligoSequence(seq);
  const n = clean.length;
  if (n < 2) {
    return { dH: 0, dS: 0, selfComplementary: false };
  }

  let dH = BRESLAUER_INITIATION.dH;
  let dS = BRESLAUER_INITIATION.dS;

  for (let i = 0; i < n - 1; i++) {
    const step = lookupNnStep(clean[i], clean[i + 1], NN_PARAMS_BRESLAUER_1986);
    dH += step.dH;
    dS += step.dS;
  }

  const selfComp = isSelfComplementary(clean);
  if (selfComp) {
    dS += INITIATION_SANTALUCIA_1998.symmetryCorrection.dS;
  }

  return { dH, dS, selfComplementary: selfComp };
}

/**
 * Apply Owczarzy et al. (2004 / 2008) salt correction across all three ionic regimes:
 * - Monovalent-dominated (freeMg === 0 or R < 0.22): Owczarzy (2004) Eq. 22
 * - Mixed monovalent + divalent (0.22 <= R < 6.0): Owczarzy (2008) Eqs. 16, 18–20
 * - Divalent-dominated (R >= 6.0): Owczarzy (2008) Eq. 16
 *
 * Includes dNTP chelation: freeMg = max(0, mg2Mm - dntpMm).
 *
 * @param tm1MKelvin Melting temperature at 1 M Na+ in Kelvin.
 * @param seqLength Duplex length in bp (N >= 2).
 * @param fGc Fractional GC content in [0, 1].
 * @param monovalentMm Monovalent [Na+ + K+] concentration in mM.
 * @param mg2Mm Total divalent [Mg2+] concentration in mM.
 * @param dntpMm Total [dNTP] concentration in mM (chelates 1:1 with Mg2+).
 */
export function applyOwczarzySaltCorrection(
  tm1MKelvin: number,
  seqLength: number,
  fGc: number,
  monovalentMm: number,
  mg2Mm: number,
  dntpMm: number,
): { tmKelvin: number; regime: OwczarzyRegime; freeMgMm: number; ratioR: number } {
  const freeMgMm = Math.max(0, mg2Mm - dntpMm);
  const monM = Math.max(0, monovalentMm) * 1e-3;
  const freeMgM = freeMgMm * 1e-3;
  const nBp = Math.max(2, seqLength);

  // Ratio R = sqrt([Mg2+]_free) / [Mon+] (all in Molar)
  const ratioR =
    freeMgM === 0 ? 0 : monM > 0 ? Math.sqrt(freeMgM) / monM : Number.POSITIVE_INFINITY;

  let invTm: number;
  let regime: OwczarzyRegime;

  if (freeMgM === 0 || ratioR < 0.22) {
    regime = "monovalent";
    // Owczarzy (2004) diverges as [Mon+] -> 0; guard monovalentMm <= 0 (with no Mg2+) to 1 mM floor
    const safeMonM = monM > 0 ? Math.max(1e-4, monM) : 1e-3;
    const lnMon = Math.log(safeMonM);
    invTm =
      1 / tm1MKelvin +
      (4.29 * fGc - 3.95) * 1e-5 * lnMon +
      9.4e-6 * lnMon * lnMon;
  } else {
    let { a, d, g } = OWCZARZY_2008_COEFFS;
    const { b, c, e, f } = OWCZARZY_2008_COEFFS;

    if (ratioR < 6.0) {
      regime = "mixed";
      const lnMon = Math.log(monM);
      a = a * (0.843 - 0.352 * Math.sqrt(monM) * lnMon);
      d = d * (1.279 - 4.03e-3 * lnMon - 8.03e-3 * lnMon * lnMon);
      g = g * (0.486 - 0.258 * lnMon + 5.25e-3 * lnMon * lnMon * lnMon);
    } else {
      regime = "divalent";
    }

    const lnMg = Math.log(freeMgM);
    invTm =
      1 / tm1MKelvin +
      a +
      b * lnMg +
      fGc * (c + d * lnMg) +
      (1 / (2 * (nBp - 1))) * (e + f * lnMg + g * lnMg * lnMg);
  }

  const tmKelvin =
    Number.isFinite(invTm) && invTm > 0 ? 1 / invTm : KELVIN_OFFSET;

  return {
    tmKelvin,
    regime,
    freeMgMm,
    ratioR,
  };
}

/**
 * Calculate comprehensive melting temperature and thermodynamic properties for a DNA oligo.
 *
 * Defaults to the NEB Q5 profile unless `params.polymerase` is specified.
 */
/**
 * Validate physical finiteness and domain bounds of optional oligonucleotide `ThermoParams`.
 * Throws `RangeError` on `NaN`, `Infinity`, negative salt/dNTP concentrations, non-positive
 * primer concentration, or non-physical absolute temperatures (`<= -273.15°C`).
 */
export function validateThermoParams(params?: ThermoParams): void {
  if (!params) return;
  if (params.monovalentMm !== undefined) {
    if (!Number.isFinite(params.monovalentMm) || params.monovalentMm < 0 || params.monovalentMm > 5000) {
      throw new RangeError(
        `Invalid monovalentMm (${String(params.monovalentMm)}): must be a finite number in [0, 5000] mM`,
      );
    }
  }
  if (params.mg2Mm !== undefined) {
    if (!Number.isFinite(params.mg2Mm) || params.mg2Mm < 0 || params.mg2Mm > 1000) {
      throw new RangeError(
        `Invalid mg2Mm (${String(params.mg2Mm)}): must be a finite number in [0, 1000] mM`,
      );
    }
  }
  if (params.dntpMm !== undefined) {
    if (!Number.isFinite(params.dntpMm) || params.dntpMm < 0 || params.dntpMm > 1000) {
      throw new RangeError(
        `Invalid dntpMm (${String(params.dntpMm)}): must be a finite number in [0, 1000] mM`,
      );
    }
  }
  if (params.primerConcentrationNm !== undefined) {
    if (
      !Number.isFinite(params.primerConcentrationNm) ||
      params.primerConcentrationNm <= 0 ||
      params.primerConcentrationNm > 1e8
    ) {
      throw new RangeError(
        `Invalid primerConcentrationNm (${String(params.primerConcentrationNm)}): must be a finite number in (0, 1e8] nM`,
      );
    }
  }
  if (params.temperatureC !== undefined) {
    if (
      !Number.isFinite(params.temperatureC) ||
      params.temperatureC <= -KELVIN_OFFSET ||
      params.temperatureC > 200
    ) {
      throw new RangeError(
        `Invalid temperatureC (${String(params.temperatureC)}): must be a finite temperature in (-273.15, 200] °C`,
      );
    }
  }
}

export function calculateTm(
  sequence: string,
  params?: ThermoParams & { _customProfile?: PolymeraseProfile },
): TmResult {
  validateThermoParams(params);
  const clean = normalizeOligoSequence(sequence);
  const explicitSaltWithoutPolymerase =
    params?.polymerase === undefined &&
    params?._customProfile === undefined &&
    (params?.monovalentMm !== undefined ||
      params?.mg2Mm !== undefined ||
      params?.dntpMm !== undefined);
  const profile =
    params?._customProfile ??
    getPolymeraseProfile(
      params?.polymerase ?? (explicitSaltWithoutPolymerase ? "basic" : "q5"),
    );
  const length = clean.length;
  const gcPercent = round2(computeGcPercent(clean));
  const fGc = gcPercent / 100;
  const tmBasic = computeBasicTm(clean);
  const molecularWeightDa = computeOligoMolecularWeight(clean);
  const extinctionCoeff260 = computeExtinctionCoeff260(clean);
  const hasGcClamp = evaluateGcClamp(clean);
  const maxHomopolymer = computeMaxHomopolymer(clean);
  const evalTempC = params?.temperatureC ?? 37;
  const evalTempK = evalTempC + KELVIN_OFFSET;

  if (length < 2) {
    return {
      sequence: clean,
      length,
      tm: length === 1 ? tmBasic : 0,
      tmBasic,
      gcPercent,
      deltaH: 0,
      deltaS: 0,
      deltaG: 0,
      molecularWeightDa,
      extinctionCoeff260,
      hasGcClamp,
      maxHomopolymer,
      polymerase: profile.id,
    };
  }

  const monovalentMm = params?.monovalentMm ?? profile.monovalentMolarityMm;
  const mg2Mm = params?.mg2Mm ?? profile.mg2MolarityMm;
  const dntpMm = params?.dntpMm ?? profile.dntpMolarityMm;
  const primerConcNm = params?.primerConcentrationNm ?? profile.primerConcentrationNm;
  const ctMolar = Math.max(1e-12, primerConcNm * 1e-9);

  let dH: number;
  let dS1M: number;
  let selfComp: boolean;
  let tmKelvin: number;

  if (profile.tmMethod === "breslauer") {
    // Phusion HF / GC: Breslauer (1986) NN + Schildkraut/von Ahsen salt adjustment
    const br = computeBreslauer1M(clean);
    dH = br.dH;
    dS1M = br.dS;
    selfComp = br.selfComplementary;
    const symDivisor = selfComp ? 1 : 4;
    const denom = dS1M + GAS_CONSTANT_CAL * Math.log(ctMolar / symDivisor);
    const tm1MK = denom < 0 && dH < 0 ? (dH * 1000) / denom : KELVIN_OFFSET;
    const freeMgM = Math.max(0, mg2Mm - dntpMm) * 1e-3;
    const rawEqMonM = Math.max(0, monovalentMm) * 1e-3 + 3.79 * Math.sqrt(freeMgM);
    const eqMonM = rawEqMonM > 0 ? Math.max(1e-4, rawEqMonM) : 1e-3;
    tmKelvin = Math.max(1, tm1MK + 16.6 * Math.log10(eqMonM));
  } else {
    // SantaLucia (1998) NN + Owczarzy (2004/2008) salt correction
    const sl = computeSantaLucia1M(clean);
    dH = sl.dH;
    dS1M = sl.dS;
    selfComp = sl.selfComplementary;
    const symDivisor = selfComp ? 1 : 4;
    const denom = dS1M + GAS_CONSTANT_CAL * Math.log(ctMolar / symDivisor);
    const tm1MK = denom < 0 && dH < 0 ? (dH * 1000) / denom : KELVIN_OFFSET;

    // NEB Q5 Reaction Buffer includes proprietary high-ionic-strength stabilizer
    // empirically matching ~+100 mM effective monovalent equivalence on top of base buffer.
    const effectiveMonovalentMm =
      profile.tmMethod === "q5_empirical" ? monovalentMm + 100 : monovalentMm;

    const corrected = applyOwczarzySaltCorrection(
      tm1MK,
      length,
      fGc,
      effectiveMonovalentMm,
      mg2Mm,
      dntpMm,
    );
    tmKelvin = Math.max(1, corrected.tmKelvin);
  }

  const tmC = tmKelvin - KELVIN_OFFSET;

  // Effective salt-adjusted entropy consistent with ΔG(Tm) + R·Tm·ln(CT/x) = 0
  const symDivisor = selfComp ? 1 : 4;
  const dSEff = (dH * 1000) / tmKelvin - GAS_CONSTANT_CAL * Math.log(ctMolar / symDivisor);
  const deltaG = dH - (evalTempK * dSEff) / 1000;

  return {
    sequence: clean,
    length,
    tm: round2(tmC),
    tmBasic,
    gcPercent,
    deltaH: round2(dH),
    deltaS: round2(dSEff),
    deltaG: round2(deltaG),
    molecularWeightDa,
    extinctionCoeff260,
    hasGcClamp,
    maxHomopolymer,
    polymerase: profile.id,
  };
}

/**
 * Calculate polymerase-specific recommended PCR annealing temperature (Ta) for a primer pair.
 *
 * Rules:
 * - NEB Q5: Ta = min(min(Tm1, Tm2) + 1°C, 72°C)
 * - NEB Phusion: Ta = min(min(Tm1, Tm2) + 3°C, 72°C) when both primers > 20 nt,
 *                else min(min(Tm1, Tm2), 72°C)
 * - NEB Taq / OneTaq: Ta = min(min(Tm1, Tm2) - 5°C, 68°C)
 * - Basic: Ta = min(min(Tm1, Tm2) - 5°C, 68°C)
 */
export function calculatePairTa(
  fwdSeq: string,
  revSeq: string,
  profileOrParams?: PolymeraseId | PolymeraseProfile | ThermoParams | string,
): PairTaResult {
  let profile: PolymeraseProfile;
  let thermoParams: ThermoParams;

  if (
    profileOrParams &&
    typeof profileOrParams === "object" &&
    !("monovalentMolarityMm" in profileOrParams)
  ) {
    thermoParams = profileOrParams as ThermoParams;
    const explicitSaltWithoutPol =
      thermoParams.polymerase === undefined &&
      (thermoParams.monovalentMm !== undefined ||
        thermoParams.mg2Mm !== undefined ||
        thermoParams.dntpMm !== undefined);
    profile = getPolymeraseProfile(
      thermoParams.polymerase ?? (explicitSaltWithoutPol ? "basic" : "q5"),
    );
  } else if (
    profileOrParams &&
    typeof profileOrParams === "object" &&
    "monovalentMolarityMm" in profileOrParams
  ) {
    // Preserve custom PolymeraseProfile buffer/salt/conc/tmMethod verbatim instead of discarding it
    profile = profileOrParams as PolymeraseProfile;
    thermoParams = {
      polymerase: profile.id,
      monovalentMm: profile.monovalentMolarityMm,
      mg2Mm: profile.mg2MolarityMm,
      dntpMm: profile.dntpMolarityMm,
      primerConcentrationNm: profile.primerConcentrationNm,
    };
  } else {
    profile = getPolymeraseProfile(
      profileOrParams as PolymeraseId | PolymeraseProfile | string | undefined,
    );
    thermoParams = { polymerase: profile.id };
  }

  const forwardTm = calculateTm(fwdSeq, { ...thermoParams, _customProfile: profile });
  const reverseTm = calculateTm(revSeq, { ...thermoParams, _customProfile: profile });
  const minTm = Math.min(forwardTm.tm, reverseTm.tm);
  const tmDiff = round2(Math.abs(forwardTm.tm - reverseTm.tm));

  let offset = profile.annealingOffsetC;
  if (profile.id === "phusion") {
    // Official NEB/Thermo Phusion rule: +3°C only for primers > 20 nt; 0°C for <= 20 nt
    offset = forwardTm.length > 20 && reverseTm.length > 20 ? 3 : 0;
  }

  const rawTa = minTm + offset;
  const recommendedTa = round1(Math.min(rawTa, profile.maxAnnealingTempC));
  const warnings: string[] = [];

  if (tmDiff > 5) {
    warnings.push(
      `Large Tm mismatch between primers (${tmDiff.toFixed(1)}°C > 5°C); consider adjusting primer lengths.`,
    );
  } else if (tmDiff > 3) {
    warnings.push(
      `Moderate Tm mismatch between primers (${tmDiff.toFixed(1)}°C > 3°C).`,
    );
  }

  if (rawTa > profile.maxAnnealingTempC) {
    warnings.push(
      `Calculated Ta (${rawTa.toFixed(1)}°C) capped at ${profile.maxAnnealingTempC}°C (2-step PCR recommended for ${profile.name}).`,
    );
  }

  return {
    polymerase: profile.id,
    forwardTm,
    reverseTm,
    tmDiff,
    recommendedTa,
    warnings,
  };
}

/**
 * Fast live-HUD melting temperature calculation for any user-highlighted DNA selection.
 * Uses Wallace rule for very short selections (<8 nt) and SantaLucia+Owczarzy for >=8 nt.
 */
export function calculateQuickSelectionTm(
  seq: string,
  polymerase: PolymeraseId = "q5",
): number {
  const clean = normalizeOligoSequence(seq);
  if (clean.length === 0) return 0;
  if (clean.length < 8) {
    return round1(computeBasicTm(clean));
  }
  return round1(calculateTm(clean, { polymerase }).tm);
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}
