/**
 * Protein physicochemical analysis:
 * - Exact molecular weight (Da / kDa) using average isotopic residue masses (ExPASy ProtParam)
 * - Isoelectric point (pI) via iterative Henderson-Hasselbalch bisection (Bjellqvist / ExPASy pKa)
 * - Molar extinction coefficients at 280 nm (reduced & oxidized cystines, Pace et al. 1995)
 * - GRAVY hydropathy index (Kyte & Doolittle 1982)
 * - Instability index (Guruprasad et al. 1990) & aliphatic index (Ikai 1980)
 * - Net charge at pH 7.4 and amino acid composition
 */

/** Average isotopic residue weights (Da, water already subtracted for peptide bond). */
const AA_RESIDUE_MW: Readonly<Record<string, number>> = {
  A: 71.0779,
  R: 156.1857,
  N: 114.1026,
  D: 115.0874,
  C: 103.1429,
  E: 129.114,
  Q: 128.1292,
  G: 57.0513,
  H: 137.1393,
  I: 113.1576,
  L: 113.1576,
  K: 128.1723,
  M: 131.1961,
  F: 147.1739,
  P: 97.1152,
  S: 87.0773,
  T: 101.1039,
  W: 186.2099,
  Y: 163.1733,
  V: 99.1311,
};

const NONSTANDARD_AA_MW: Readonly<Record<string, number>> = {
  U: 150.0388, // Selenocysteine
  O: 237.298, // Pyrrolysine
  B: 114.595, // Asp or Asn average
  Z: 128.6216, // Glu or Gln average
  J: 113.1576, // Ile or Leu
  X: 111.1, // Unknown / average residue
};

const WATER_MW = 18.01528;

/** Kyte & Doolittle (1982) hydropathy scale. */
const KYTE_DOOLITTLE: Readonly<Record<string, number>> = {
  A: 1.8,
  R: -4.5,
  N: -3.5,
  D: -3.5,
  C: 2.5,
  Q: -3.5,
  E: -3.5,
  G: -0.4,
  H: -3.2,
  I: 4.5,
  L: 3.8,
  K: -3.9,
  M: 1.9,
  F: 2.8,
  P: -1.6,
  S: -0.8,
  T: -0.7,
  W: -0.9,
  Y: -1.3,
  V: 4.2,
};

/** Bjellqvist / ExPASy side-chain and terminal pKa values. */
const SIDECHAIN_PKA = {
  D: 4.05,
  E: 4.45,
  C: 9.0,
  Y: 10.0,
  H: 5.98,
  K: 10.0,
  R: 12.0,
} as const;

const N_TERM_PKA: Readonly<Record<string, number>> = {
  A: 7.59,
  M: 7.0,
  S: 6.93,
  P: 8.36,
  T: 6.82,
  V: 7.44,
  E: 7.7,
};
const DEFAULT_N_TERM_PKA = 7.5;

const C_TERM_PKA: Readonly<Record<string, number>> = {
  D: 4.55,
  E: 4.75,
};
const DEFAULT_C_TERM_PKA = 3.55;

/**
 * Guruprasad et al. (1990) dipeptide instability weight values (DIWV).
 * Pairs not listed have the neutral default weight of 1.0.
 */
const DIWV: Readonly<Record<string, number>> = {
  WW: 1.0, WC: 1.0, WM: 24.68, WH: 24.68, WY: 1.0, WF: 1.0, WQ: 1.0, WN: 13.34, WI: 1.0, WR: 1.0,
  WD: 1.0, WP: 1.0, WT: -14.03, WK: 1.0, WE: 1.0, WV: -7.49, WS: 1.0, WG: -9.37, WA: -14.03, WL: 13.34,
  CW: 24.68, CC: 1.0, CM: 33.6, CH: 33.6, CY: 1.0, CF: 1.0, CQ: -6.54, CN: 1.0, CI: 1.0, CR: 1.0,
  CD: 20.26, CP: 20.26, CT: 33.6, CK: 1.0, CE: 1.0, CV: -6.54, CS: 1.0, CG: 1.0, CA: 1.0, CL: 20.26,
  MW: 1.0, MC: 1.0, MM: -1.88, MH: 58.28, MY: 24.68, MF: 1.0, MQ: -6.54, MN: 1.0, MI: 1.0, MR: -6.54,
  MD: 1.0, MP: 44.94, MT: -1.88, MK: 1.0, ME: 1.0, MV: 1.0, MS: 44.94, MG: 1.0, MA: 13.34, ML: 1.0,
  HW: -1.88, HC: 1.0, HM: 1.0, HH: 1.0, HY: 44.94, HF: -9.37, HQ: 1.0, HN: 24.68, HI: 44.94, HR: 1.0,
  HD: 1.0, HP: -1.88, HT: -6.54, HK: 24.68, HE: 1.0, HV: 1.0, HS: 1.0, HG: -9.37, HA: 1.0, HL: 1.0,
  YW: -9.37, YC: 1.0, YM: 44.94, YH: 13.34, YY: 13.34, YF: 1.0, YQ: 1.0, YN: 1.0, YI: 1.0, YR: -15.91,
  YD: 24.68, YP: 13.34, YT: -7.49, YK: 1.0, YE: -6.54, YV: 1.0, YS: 1.0, YG: -7.49, YA: 24.68, YL: 1.0,
  FW: 1.0, FC: 1.0, FM: 1.0, FH: 1.0, FY: 33.6, FF: 1.0, FQ: 1.0, FN: 1.0, FI: 1.0, FR: 1.0,
  FD: 13.34, FP: 20.26, FT: 1.0, FK: -14.03, FE: 1.0, FV: 1.0, FS: 1.0, FG: 1.0, FA: 1.0, FL: 1.0,
  QW: 1.0, QC: -6.54, QM: 1.0, QH: 1.0, QY: -6.54, QF: -6.54, QQ: 20.26, QN: 1.0, QI: 1.0, QR: 1.0,
  QD: 20.26, QP: 20.26, QT: 1.0, QK: 1.0, QE: 20.26, QV: -6.54, QS: 44.94, QG: 1.0, QA: 1.0, QL: 1.0,
  NW: -9.37, NC: -1.88, NM: 1.0, NH: 1.0, NY: 1.0, NF: -14.03, NQ: -6.54, NN: 1.0, NI: 44.94, NR: 1.0,
  ND: 1.0, NP: -1.88, NT: -7.49, NK: 24.68, NE: 1.0, NV: 1.0, NS: 1.0, NG: -14.03, NA: 1.0, NL: 1.0,
  IW: 1.0, IC: 1.0, IM: 1.0, IH: 13.34, IY: 1.0, IF: 1.0, IQ: 1.0, IN: 1.0, II: 1.0, IR: 1.0,
  ID: 1.0, IP: -1.88, IT: 1.0, IK: -7.49, IE: 44.94, IV: -7.49, IS: 1.0, IG: 1.0, IA: 1.0, IL: 20.26,
  RW: 58.28, RC: 1.0, RM: 1.0, RH: 20.26, RY: -6.54, RF: 1.0, RQ: 20.26, RN: 13.34, RI: 1.0, RR: 58.28,
  RD: 1.0, RP: 20.26, RT: 1.0, RK: 1.0, RE: 1.0, RV: 1.0, RS: 44.94, RG: -7.49, RA: 1.0, RL: 1.0,
  DW: 1.0, DC: 1.0, DM: 1.0, DH: 1.0, DY: 1.0, DF: -6.54, DQ: 1.0, DN: 1.0, DI: 1.0, DR: -6.54,
  DD: 1.0, DP: 1.0, DT: -14.03, DK: -7.49, DE: 1.0, DV: 1.0, DS: 20.26, DG: 1.0, DA: 1.0, DL: 1.0,
  PW: -1.88, PC: -6.54, PM: -6.54, PH: 1.0, PY: 1.0, PF: 20.26, PQ: 20.26, PN: 1.0, PI: 1.0, PR: -6.54,
  PD: -6.54, PP: 20.26, PT: 1.0, PK: 1.0, PE: 18.38, PV: 20.26, PS: 20.26, PG: 1.0, PA: 20.26, PL: 1.0,
  TW: -14.03, TC: 1.0, TM: 1.0, TH: 1.0, TY: 1.0, TF: 13.34, TQ: -6.54, TN: -14.03, TI: 1.0, TR: 1.0,
  TD: 1.0, TP: 1.0, TT: 1.0, TK: 1.0, TE: 20.26, TV: 1.0, TS: 1.0, TG: -7.49, TA: 1.0, TL: 1.0,
  KW: 1.0, KC: 1.0, KM: 33.6, KH: 1.0, KY: 1.0, KF: 1.0, KQ: 24.68, KN: 1.0, KI: -7.49, KR: 33.6,
  KD: 1.0, KP: -6.54, KT: 1.0, KK: 1.0, KE: 1.0, KV: -7.49, KS: 1.0, KG: -7.49, KA: 1.0, KL: -7.49,
  EW: -14.03, EC: 44.94, EM: 1.0, EH: -6.54, EY: 1.0, EF: 1.0, EQ: 20.26, EN: 1.0, EI: 20.26, ER: 1.0,
  ED: 20.26, EP: 20.26, ET: 1.0, EK: 1.0, EE: 33.6, EV: 1.0, ES: 20.26, EG: 1.0, EA: 1.0, EL: 1.0,
  VW: 1.0, VC: 1.0, VM: 1.0, VH: 1.0, VY: -6.54, VF: 1.0, VQ: 1.0, VN: 1.0, VI: 1.0, VR: 1.0,
  VD: -14.03, VP: 20.26, VT: -7.49, VK: -1.88, VE: 1.0, VV: 1.0, VS: 1.0, VG: -7.49, VA: 1.0, VL: 1.0,
  SW: 1.0, SC: 33.6, SM: 1.0, SH: 1.0, SY: 1.0, SF: 1.0, SQ: 20.26, SN: 1.0, SI: 1.0, SR: 20.26,
  SD: 1.0, SP: 44.94, ST: 1.0, SK: 1.0, SE: 20.26, SV: 1.0, SS: 20.26, SG: 1.0, SA: 1.0, SL: 1.0,
  GW: 13.34, GC: 1.0, GM: 1.0, GH: 1.0, GY: -7.49, GF: 1.0, GQ: 1.0, GN: -7.49, GI: -7.49, GR: 1.0,
  GD: 1.0, GP: 1.0, GT: -7.49, GK: -7.49, GE: -6.54, GV: 1.0, GS: 1.0, GG: 13.34, GA: -7.49, GL: 1.0,
  AW: 1.0, AC: 44.94, AM: 1.0, AH: -7.49, AY: 1.0, AF: 1.0, AQ: 1.0, AN: 1.0, AI: 1.0, AR: 1.0,
  AD: -7.49, AP: 20.26, AT: 1.0, AK: 1.0, AE: 1.0, AV: 1.0, AS: 1.0, AG: 1.0, AA: 1.0, AL: 1.0,
  LW: 24.68, LC: 1.0, LM: 1.0, LH: 1.0, LY: 1.0, LF: 1.0, LQ: 33.6, LN: 1.0, LI: 1.0, LR: 20.26,
  LD: 1.0, LP: 20.26, LT: 1.0, LK: -7.49, LE: 1.0, LV: 1.0, LS: 1.0, LG: 1.0, LA: 1.0, LL: 1.0,
};

export interface ProteinAnalysis {
  sequence: string;
  length: number;
  molecularWeightDa: number;
  molecularWeightKda: number;
  isoelectricPoint: number;
  chargeAtPh74: number;
  extinctionCoeffReduced: number;
  extinctionCoeffOxidized: number;
  /** Absorbance at 280 nm of a 0.1% (1 g/L) solution (reduced cysteines). */
  abs01PercentReduced: number;
  /** Absorbance at 280 nm of a 0.1% (1 g/L) solution (oxidized cystines). */
  abs01PercentOxidized: number;
  /** Grand Average of Hydropathy (Kyte & Doolittle). */
  gravy: number;
  /** Guruprasad et al. instability index (< 40 is predicted stable). */
  instabilityIndex: number;
  isStable: boolean;
  /** Ikai aliphatic index. */
  aliphaticIndex: number;
  /** Fraction of aromatic residues (F, W, Y) in [0, 1]. */
  aromaticity: number;
  composition: Record<string, { count: number; percent: number }>;
  counts: Record<string, number>;
  /** Number of internal stop codons ('*') encountered before truncation (excluding trailing '*'). */
  internalStopCount?: number;
  /** Counts of preserved non-standard IUPAC amino acid codes (U, O, X, B, Z, J) when present. */
  nonStandardResidues?: Record<string, number>;
}

/**
 * Clean a protein sequence:
 * - Uppercase and strip whitespace / digits / formatting characters
 * - Strip trailing '*' stop symbols, and truncate at the first internal '*' so post-stop residues are not concatenated
 * - Preserve standard 20 AAs plus non-standard IUPAC amino acid codes (U, O, X, B, Z, J)
 */
function parseProteinInput(aaSeq: string): {
  clean: string;
  internalStopCount: number;
  nonStandardResidues: Record<string, number>;
} {
  const raw = aaSeq.toUpperCase().replace(/[^A-Z*]/g, "");
  const withoutTrailingStops = raw.replace(/\*+$/, "");
  const firstInternalStop = withoutTrailingStops.indexOf("*");
  let internalStopCount = 0;
  let preStop = withoutTrailingStops;
  if (firstInternalStop !== -1) {
    for (let i = firstInternalStop; i < withoutTrailingStops.length; i++) {
      if (withoutTrailingStops[i] === "*") internalStopCount++;
    }
    preStop = withoutTrailingStops.slice(0, firstInternalStop);
  }

  let clean = "";
  const nonStandardResidues: Record<string, number> = {};
  for (let i = 0; i < preStop.length; i++) {
    const ch = preStop[i];
    if (ch in AA_RESIDUE_MW) {
      clean += ch;
    } else if (ch in NONSTANDARD_AA_MW) {
      clean += ch;
      nonStandardResidues[ch] = (nonStandardResidues[ch] ?? 0) + 1;
    }
  }
  return { clean, internalStopCount, nonStandardResidues };
}

function cleanProteinSequence(aaSeq: string): string {
  return parseProteinInput(aaSeq).clean;
}

/**
 * Compute net electrostatic charge of a protein at a given pH using Henderson-Hasselbalch.
 */
export function proteinChargeAtPh(aaSeq: string, pH: number): number {
  const clean = cleanProteinSequence(aaSeq);
  if (clean.length === 0) return 0;

  let nD = 0;
  let nE = 0;
  let nC = 0;
  let nY = 0;
  let nH = 0;
  let nK = 0;
  let nR = 0;

  for (let i = 0; i < clean.length; i++) {
    switch (clean[i]) {
      case "D": nD++; break;
      case "E": nE++; break;
      case "C": nC++; break;
      case "Y": nY++; break;
      case "H": nH++; break;
      case "K": nK++; break;
      case "R": nR++; break;
    }
  }

  const nTermPka = N_TERM_PKA[clean[0]] ?? DEFAULT_N_TERM_PKA;
  const cTermPka = C_TERM_PKA[clean[clean.length - 1]] ?? DEFAULT_C_TERM_PKA;

  const pos = (pka: number) => 1 / (1 + Math.pow(10, pH - pka));
  const neg = (pka: number) => 1 / (1 + Math.pow(10, pka - pH));

  const positiveCharge =
    pos(nTermPka) +
    nH * pos(SIDECHAIN_PKA.H) +
    nK * pos(SIDECHAIN_PKA.K) +
    nR * pos(SIDECHAIN_PKA.R);

  const negativeCharge =
    neg(cTermPka) +
    nD * neg(SIDECHAIN_PKA.D) +
    nE * neg(SIDECHAIN_PKA.E) +
    nC * neg(SIDECHAIN_PKA.C) +
    nY * neg(SIDECHAIN_PKA.Y);

  return positiveCharge - negativeCharge;
}

/**
 * Calculate isoelectric point (pI) via iterative Henderson-Hasselbalch bisection.
 */
function calculateIsoelectricPoint(cleanSeq: string): number {
  if (cleanSeq.length === 0) return 0;
  let low = 0.0;
  let high = 14.0;
  for (let iter = 0; iter < 60; iter++) {
    const mid = (low + high) / 2;
    const charge = proteinChargeAtPh(cleanSeq, mid);
    if (charge > 0) {
      low = mid;
    } else {
      high = mid;
    }
  }
  return Number(((low + high) / 2).toFixed(4));
}

/**
 * Compute comprehensive physicochemical properties of an amino acid sequence.
 */
export function analyzeProtein(aaSeq: string): ProteinAnalysis {
  const { clean, internalStopCount, nonStandardResidues } = parseProteinInput(aaSeq);
  const length = clean.length;

  const counts: Record<string, number> = {};
  for (const aa of Object.keys(AA_RESIDUE_MW)) {
    counts[aa] = 0;
  }

  let mwSum = length > 0 ? WATER_MW : 0;
  let gravySum = 0;
  let gravyCount = 0;
  let diwvSum = 0;

  for (let i = 0; i < length; i++) {
    const aa = clean[i];
    counts[aa] = (counts[aa] ?? 0) + 1;
    mwSum += AA_RESIDUE_MW[aa] ?? NONSTANDARD_AA_MW[aa] ?? 0;
    if (aa in KYTE_DOOLITTLE) {
      gravySum += KYTE_DOOLITTLE[aa];
      gravyCount++;
    } else if (aa === "U") {
      gravySum += KYTE_DOOLITTLE.C;
      gravyCount++;
    }
    if (i + 1 < length) {
      const pair = aa + clean[i + 1];
      diwvSum += DIWV[pair] ?? 1.0;
    }
  }

  const composition: Record<string, { count: number; percent: number }> = {};
  for (const [aa, count] of Object.entries(counts)) {
    composition[aa] = {
      count,
      percent: length > 0 ? Number(((count / length) * 100).toFixed(2)) : 0,
    };
  }

  const nW = counts.W;
  const nY = counts.Y;
  const nC = counts.C;
  const nF = counts.F;
  const extinctionCoeffReduced = nW * 5500 + nY * 1490;
  const extinctionCoeffOxidized = extinctionCoeffReduced + Math.floor(nC / 2) * 125;

  const abs01PercentReduced = mwSum > 0 ? extinctionCoeffReduced / mwSum : 0;
  const abs01PercentOxidized = mwSum > 0 ? extinctionCoeffOxidized / mwSum : 0;

  const gravy = gravyCount > 0 ? gravySum / gravyCount : 0;
  const instabilityIndex = length > 1 ? (10 / length) * diwvSum : 0;

  const pctA = length > 0 ? (counts.A / length) * 100 : 0;
  const pctV = length > 0 ? (counts.V / length) * 100 : 0;
  const pctI = length > 0 ? (counts.I / length) * 100 : 0;
  const pctL = length > 0 ? (counts.L / length) * 100 : 0;
  const aliphaticIndex = pctA + 2.9 * pctV + 3.9 * (pctI + pctL);
  const aromaticity = length > 0 ? (nF + nW + nY) / length : 0;

  return {
    sequence: clean,
    length,
    molecularWeightDa: Number(mwSum.toFixed(2)),
    molecularWeightKda: Number((mwSum / 1000).toFixed(4)),
    isoelectricPoint: calculateIsoelectricPoint(clean),
    chargeAtPh74: Number(proteinChargeAtPh(clean, 7.4).toFixed(3)),
    extinctionCoeffReduced,
    extinctionCoeffOxidized,
    abs01PercentReduced: Number(abs01PercentReduced.toFixed(4)),
    abs01PercentOxidized: Number(abs01PercentOxidized.toFixed(4)),
    gravy: Number(gravy.toFixed(4)),
    instabilityIndex: Number(instabilityIndex.toFixed(2)),
    isStable: instabilityIndex < 40,
    aliphaticIndex: Number(aliphaticIndex.toFixed(2)),
    aromaticity: Number(aromaticity.toFixed(4)),
    composition,
    counts,
    ...(internalStopCount > 0 ? { internalStopCount } : {}),
    ...(Object.keys(nonStandardResidues).length > 0 ? { nonStandardResidues } : {}),
  };
}

// ---------------------------------------------------------------------------
// Biophysical Tracks: Hydropathy, TM Helices, Titration, Secondary Structure & Proteases
// ---------------------------------------------------------------------------

/** Chou-Fasman (1978) alpha-helix, beta-sheet, and turn propensities. */
const CHOU_FASMAN: Readonly<Record<string, [number, number, number]>> = {
  A: [1.42, 0.83, 0.66],
  R: [0.98, 0.93, 0.95],
  N: [0.67, 0.89, 1.56],
  D: [1.01, 0.54, 1.46],
  C: [0.70, 1.19, 1.19],
  E: [1.51, 0.37, 0.74],
  Q: [1.11, 1.10, 0.98],
  G: [0.57, 0.75, 1.56],
  H: [1.00, 0.87, 0.95],
  I: [1.08, 1.60, 0.47],
  L: [1.21, 1.30, 0.59],
  K: [1.16, 0.74, 1.01],
  M: [1.45, 1.05, 0.60],
  F: [1.13, 1.38, 0.60],
  P: [0.57, 0.55, 1.52],
  S: [0.77, 0.75, 1.43],
  T: [0.83, 1.19, 0.96],
  W: [1.08, 1.37, 0.96],
  Y: [0.69, 1.47, 1.14],
  V: [1.06, 1.70, 0.50],
};

export interface HydropathyProfile {
  windowSize: number;
  /** Per-residue sliding-window Kyte-Doolittle score (length === clean sequence length). */
  scores: number[];
  /** Predicted transmembrane hydrophobic helices (>=19 aa with window mean >= 1.6). */
  transmembraneHelices: Array<{ start: number; end: number; meanHydropathy: number }>;
  /** Heuristic N-terminal secretory signal peptide detection (residues 1..30). */
  hasSignalPeptideHeuristic: boolean;
}

export function computeHydropathyProfile(aaSeq: string, windowSize = 9): HydropathyProfile {
  const clean = cleanProteinSequence(aaSeq);
  const n = clean.length;
  const w = Math.max(3, Math.min(25, windowSize | 1));
  const half = Math.floor(w / 2);
  const scores: number[] = new Array(n);

  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - half);
    const hi = Math.min(n - 1, i + half);
    let sum = 0;
    for (let j = lo; j <= hi; j++) {
      sum += KYTE_DOOLITTLE[clean[j]] ?? 0;
    }
    scores[i] = Number((sum / (hi - lo + 1)).toFixed(3));
  }

  // Transmembrane helix scan using 19-residue window threshold >= 1.6
  const tmHelices: Array<{ start: number; end: number; meanHydropathy: number }> = [];
  if (n >= 19) {
    let runStart = -1;
    let runMax = -Infinity;
    for (let i = 0; i <= n - 19; i++) {
      let s = 0;
      for (let j = i; j < i + 19; j++) s += KYTE_DOOLITTLE[clean[j]] ?? 0;
      const mean = s / 19;
      if (mean >= 1.6) {
        if (runStart < 0) runStart = i;
        runMax = Math.max(runMax, mean);
      } else if (runStart >= 0) {
        tmHelices.push({ start: runStart, end: i + 18, meanHydropathy: Number(runMax.toFixed(2)) });
        runStart = -1;
        runMax = -Infinity;
      }
    }
    if (runStart >= 0) {
      tmHelices.push({ start: runStart, end: n, meanHydropathy: Number(runMax.toFixed(2)) });
    }
  }

  // N-terminal signal peptide heuristic: positively charged N-region + >=10-aa hydrophobic core
  // (free of charged residues, strictly in-bounds with >=3 C-region residues remaining) within first 30 aa
  let hasSignalPeptideHeuristic = false;
  if (n >= 22) {
    const nRegion = clean.slice(0, 6);
    const hasPos = /[KR]/.test(nRegion);
    const maxStart = Math.min(14, n - 13);
    let maxCoreMean = -Infinity;
    for (let i = 2; i <= maxStart; i++) {
      let s = 0;
      let hasCharged = false;
      for (let j = i; j < i + 10; j++) {
        const aa = clean[j];
        if (aa === "D" || aa === "E" || aa === "K" || aa === "R") {
          hasCharged = true;
          break;
        }
        s += KYTE_DOOLITTLE[aa] ?? 0;
      }
      if (!hasCharged) {
        maxCoreMean = Math.max(maxCoreMean, s / 10);
      }
    }
    hasSignalPeptideHeuristic = hasPos && maxCoreMean >= 1.8;
  }

  return {
    windowSize: w,
    scores,
    transmembraneHelices: tmHelices,
    hasSignalPeptideHeuristic,
  };
}

export interface ChargeTitrationPoint {
  ph: number;
  netCharge: number;
}

export function computeChargeTitrationCurve(aaSeq: string): ChargeTitrationPoint[] {
  const clean = cleanProteinSequence(aaSeq);
  const points: ChargeTitrationPoint[] = [];
  for (let ph = 2.0; ph <= 12.01; ph += 0.5) {
    const roundedPh = Number(ph.toFixed(1));
    points.push({
      ph: roundedPh,
      netCharge: Number(proteinChargeAtPh(clean, roundedPh).toFixed(2)),
    });
  }
  return points;
}

export interface SecondaryStructurePrediction {
  /** Per-residue state: H (alpha-helix), E (beta-sheet), T (turn/coil). */
  states: Array<"H" | "E" | "C">;
  helixFraction: number;
  sheetFraction: number;
  coilFraction: number;
  segments: Array<{ type: "H" | "E" | "C"; start: number; end: number }>;
}

export function predictSecondaryStructure(aaSeq: string): SecondaryStructurePrediction {
  const clean = cleanProteinSequence(aaSeq);
  const n = clean.length;
  const states: Array<"H" | "E" | "C"> = new Array(n);
  let hCount = 0;
  let eCount = 0;
  let cCount = 0;

  for (let i = 0; i < n; i++) {
    const lo = Math.max(0, i - 2);
    const hi = Math.min(n - 1, i + 2);
    let hSum = 0;
    let eSum = 0;
    let tSum = 0;
    for (let j = lo; j <= hi; j++) {
      const p = CHOU_FASMAN[clean[j]] ?? [1, 1, 1];
      hSum += p[0];
      eSum += p[1];
      tSum += p[2];
    }
    const cnt = hi - lo + 1;
    const h = hSum / cnt;
    const e = eSum / cnt;
    const t = tSum / cnt;
    if (h >= 1.05 && h >= e && h >= t) {
      states[i] = "H";
      hCount++;
    } else if (e >= 1.05 && e > h && e >= t) {
      states[i] = "E";
      eCount++;
    } else {
      states[i] = "C";
      cCount++;
    }
  }

  const segments: Array<{ type: "H" | "E" | "C"; start: number; end: number }> = [];
  for (let i = 0; i < n; ) {
    const type = states[i];
    let j = i + 1;
    while (j < n && states[j] === type) j++;
    segments.push({ type, start: i, end: j });
    i = j;
  }

  return {
    states,
    helixFraction: n > 0 ? Number((hCount / n).toFixed(3)) : 0,
    sheetFraction: n > 0 ? Number((eCount / n).toFixed(3)) : 0,
    coilFraction: n > 0 ? Number((cCount / n).toFixed(3)) : 0,
    segments,
  };
}

export type ProteaseId =
  | "TEV"
  | "HRV_3C"
  | "Thrombin"
  | "Factor_Xa"
  | "Enterokinase"
  | "Trypsin"
  | "Chymotrypsin"
  | "Lys_C"
  | "Asp_N";

export interface ProteaseSpec {
  id: ProteaseId;
  name: string;
  recognition: string;
  /** Regex matching recognition site; `cutOffset` is 0-indexed offset from match start. */
  pattern: RegExp;
  cutOffset: number;
}

export const PROTEASE_CATALOG: Readonly<Record<ProteaseId, ProteaseSpec>> = {
  TEV: { id: "TEV", name: "TEV Protease", recognition: "ENLYFQ/S|G", pattern: /ENLYFQ[SG]/g, cutOffset: 6 },
  HRV_3C: { id: "HRV_3C", name: "HRV 3C / PreScission", recognition: "LEVLFQ/GP", pattern: /LEVLFQGP/g, cutOffset: 6 },
  Thrombin: { id: "Thrombin", name: "Thrombin", recognition: "LVPR/GS", pattern: /LVPRGS/g, cutOffset: 4 },
  Factor_Xa: { id: "Factor_Xa", name: "Factor Xa", recognition: "IEGR/ or IDGR/", pattern: /I[ED]GR/g, cutOffset: 4 },
  Enterokinase: { id: "Enterokinase", name: "Enterokinase", recognition: "DDDDK/", pattern: /DDDDK/g, cutOffset: 5 },
  Trypsin: { id: "Trypsin", name: "Trypsin", recognition: "[KR]/(!P)", pattern: /[KR](?!P)/g, cutOffset: 1 },
  Chymotrypsin: { id: "Chymotrypsin", name: "Chymotrypsin", recognition: "[FYW]/(!P)", pattern: /[FYW](?!P)/g, cutOffset: 1 },
  Lys_C: { id: "Lys_C", name: "Lys-C", recognition: "K/", pattern: /K/g, cutOffset: 1 },
  Asp_N: { id: "Asp_N", name: "Asp-N", recognition: "/D", pattern: /D/g, cutOffset: 0 },
};

export interface ProteaseDigestResult {
  proteases: ProteaseId[];
  cuts: Array<{ protease: ProteaseId; position: number; motif: string }>;
  fragments: Array<{
    start: number;
    end: number;
    length: number;
    molecularWeightKda: number;
    sequence: string;
  }>;
}

export function digestProteinWithProteases(
  aaSeq: string,
  proteases: readonly ProteaseId[],
): ProteaseDigestResult {
  const clean = cleanProteinSequence(aaSeq);
  const cuts: Array<{ protease: ProteaseId; position: number; motif: string }> = [];

  for (const pid of proteases) {
    const spec = PROTEASE_CATALOG[pid];
    if (!spec) continue;
    const re = new RegExp(spec.pattern.source, "g");
    let m: RegExpExecArray | null;
    while ((m = re.exec(clean)) !== null) {
      const cutPos = m.index + spec.cutOffset;
      if (cutPos > 0 && cutPos < clean.length) {
        cuts.push({ protease: pid, position: cutPos, motif: m[0] });
      }
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }

  cuts.sort((a, b) => a.position - b.position);
  const uniquePositions = Array.from(new Set(cuts.map((c) => c.position))).sort((a, b) => a - b);
  const boundaries = [0, ...uniquePositions, clean.length];
  const fragments = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    const sub = clean.slice(start, end);
    if (!sub) continue;
    const info = analyzeProtein(sub);
    fragments.push({
      start,
      end,
      length: sub.length,
      molecularWeightKda: Number(info.molecularWeightKda.toFixed(2)),
      sequence: sub,
    });
  }

  return {
    proteases: [...proteases],
    cuts,
    fragments,
  };
}
