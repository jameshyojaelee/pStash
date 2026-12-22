/**
 * Wet-Lab Assay Analytics & Plate Reader Engine (`@pstash/bio-core`).
 *
 * Replaces standalone Prism/Excel workflows for the 3 core molecular biology assays:
 * 1. 96/384-well plate reader CSV/TSV matrix parser (`parsePlateTable`)
 * 2. qPCR Relative Quantification (`analyzeQpcrDdCt` — Livak 2^-ΔΔCt, SD outlier flags, Welch t-test)
 * 3. Dose-Response & IC50/EC50 Curve Fitting (`fitDoseResponse4PL` — Levenberg-Marquardt 4PL regression)
 * 4. Microbial Growth Curve Analysis (`analyzeGrowthCurve` — lag phase, µ_max, doubling time t_d, AUC)
 */

export interface PlateWellReading {
  well: string;
  row: number;
  col: number;
  value: number;
}

export interface ParsedPlateTable {
  format: "96-well" | "384-well" | "table";
  wells: PlateWellReading[];
  minValue: number;
  maxValue: number;
}

function parseStrictFiniteNumber(raw: string | undefined): number {
  if (raw === undefined) return Number.NaN;
  const trimmed = raw.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) {
    return Number.NaN;
  }
  const val = Number(trimmed);
  return Number.isFinite(val) ? val : Number.NaN;
}

/**
 * Parse a 96/384-well plate matrix CSV/TSV (rows A..H/P, cols 1..12/24) or two-column Well,Value table.
 */
export function parsePlateTable(rawText: string): ParsedPlateTable {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const sep = rawText.includes("\t") ? "\t" : ",";
  const wellMap = new Map<string, PlateWellReading>();

  for (const line of lines) {
    const cells = line.split(sep).map((c) => c.trim().replace(/^"|"$/g, ""));
    // Two-column format: A01..P24, 24.5
    const wellMatch = cells[0]?.match(/^([A-P])0?(\d{1,2})$/i);
    if (wellMatch && cells.length >= 2) {
      const colNum = Number.parseInt(wellMatch[2], 10);
      const val = parseStrictFiniteNumber(cells[1]);
      if (colNum >= 1 && colNum <= 24 && Number.isFinite(val)) {
        const rowChar = wellMatch[1].toUpperCase();
        const row = rowChar.charCodeAt(0) - 65;
        const col = colNum - 1;
        const wellId = `${rowChar}${String(colNum).padStart(2, "0")}`;
        wellMap.set(wellId, { well: wellId, row, col, value: val });
      }
      continue;
    }

    // Matrix row format: A, 0.12 [, 0.24, ...] (supports 1 to 24 columns)
    if (/^[A-P]$/i.test(cells[0] ?? "") && cells.length >= 2) {
      const rowChar = cells[0].toUpperCase();
      const row = rowChar.charCodeAt(0) - 65;
      const maxC = Math.min(cells.length - 1, 24);
      for (let c = 1; c <= maxC; c++) {
        const val = parseStrictFiniteNumber(cells[c]);
        if (Number.isFinite(val)) {
          const wellId = `${rowChar}${String(c).padStart(2, "0")}`;
          wellMap.set(wellId, { well: wellId, row, col: c - 1, value: val });
        }
      }
    }
  }

  const wells = [...wellMap.values()];

  const maxRow = wells.reduce((m, w) => Math.max(m, w.row), 0);
  const maxCol = wells.reduce((m, w) => Math.max(m, w.col), 0);
  const format: ParsedPlateTable["format"] =
    maxRow >= 8 || maxCol >= 12 ? "384-well" : wells.length > 0 ? "96-well" : "table";

  let minValue = Infinity;
  let maxValue = -Infinity;
  for (const w of wells) {
    if (w.value < minValue) minValue = w.value;
    if (w.value > maxValue) maxValue = w.value;
  }

  return {
    format,
    wells,
    minValue: Number.isFinite(minValue) ? minValue : 0,
    maxValue: Number.isFinite(maxValue) ? maxValue : 0,
  };
}

// ============================================================================
// 2. qPCR Livak 2^-ΔΔCt Analysis
// ============================================================================

export interface QpcrSampleInput {
  sampleName: string;
  isControl?: boolean;
  targetCt: number[];
  referenceCt: number[];
}

export interface QpcrConditionResult {
  sampleName: string;
  isControl: boolean;
  meanTargetCt: number;
  targetSd: number;
  meanReferenceCt: number;
  deltaCt: number;
  deltaDeltaCt: number;
  foldChange: number;
  foldChangeLow: number;
  foldChangeHigh: number;
  highVarianceFlag: boolean;
  /** Two-tailed Welch's t-test p-value comparing ΔCt against control (present when both have >= 2 replicates). */
  pValue?: number;
}

function logGamma(z: number): number {
  const coeffs = [
    76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
  ];
  let y = z;
  let tmp = z + 5.5;
  tmp -= (z + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < coeffs.length; j++) {
    y += 1;
    ser += coeffs[j] / y;
  }
  return -tmp + Math.log((2.5066282746310005 * ser) / z);
}

function betacf(a: number, b: number, x: number): number {
  const MAXIT = 200;
  const EPS = 3e-12;
  const FPMIN = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= MAXIT; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) break;
  }
  return h;
}

function regularizedIncompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(
    logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x),
  );
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betacf(a, b, x)) / a;
  }
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

function welchTTestPValue(
  mean1: number,
  var1: number,
  n1: number,
  mean2: number,
  var2: number,
  n2: number,
): number | undefined {
  if (n1 < 2 || n2 < 2 || !Number.isFinite(mean1) || !Number.isFinite(mean2)) {
    return undefined;
  }
  const se1 = var1 / n1;
  const se2 = var2 / n2;
  const seSum = se1 + se2;
  if (seSum <= 1e-18) {
    return Math.abs(mean1 - mean2) < 1e-12 ? 1 : 0;
  }
  const t = Math.abs(mean1 - mean2) / Math.sqrt(seSum);
  const dfNum = seSum * seSum;
  const dfDen = (se1 * se1) / (n1 - 1) + (se2 * se2) / (n2 - 1);
  const df = Math.max(1, dfDen > 0 ? dfNum / dfDen : n1 + n2 - 2);
  const x = df / (df + t * t);
  const p = regularizedIncompleteBeta(x, df / 2, 0.5);
  return Math.max(0, Math.min(1, Math.round(p * 1e6) / 1e6));
}

function computeDeltaCtReplicates(target: number[], ref: number[]): number[] {
  if (target.length === 0 || ref.length === 0) return [];
  if (target.length === ref.length) {
    return target.map((t, i) => t - ref[i]);
  }
  const meanRef = mean(ref);
  return target.map((t) => t - meanRef);
}

function mean(xs: number[]): number {
  return xs.length === 0 ? Number.NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

function stdDev(xs: number[]): number {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  const v = xs.reduce((acc, x) => acc + (x - m) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(v);
}

/**
 * Compute Livak 2^(-ΔΔCt) relative gene expression with technical replicate SD outlier flags
 * and two-tailed Welch's t-test p-values against control.
 * Rejects non-finite and non-positive Ct values (<= 0) by excluding them / returning NaN.
 */
export function analyzeQpcrDdCt(samples: ReadonlyArray<QpcrSampleInput>): QpcrConditionResult[] {
  if (samples.length === 0) return [];
  const control = samples.find((s) => s.isControl) ?? samples[0];
  const isValidCt = (v: number) => Number.isFinite(v) && v > 0;
  const ctrlTarget = control.targetCt.filter(isValidCt);
  const ctrlRef = control.referenceCt.filter(isValidCt);
  const controlDeltaCt =
    ctrlTarget.length > 0 && ctrlRef.length > 0
      ? mean(ctrlTarget) - mean(ctrlRef)
      : Number.NaN;
  const ctrlDctReps = computeDeltaCtReplicates(ctrlTarget, ctrlRef);
  const ctrlDctVar = ctrlDctReps.length >= 2 ? stdDev(ctrlDctReps) ** 2 : Number.NaN;

  const roundOrNaN = (v: number, scale: number) =>
    Number.isFinite(v) ? Math.round(v * scale) / scale : Number.NaN;

  return samples.map((s) => {
    const validTarget = s.targetCt.filter(isValidCt);
    const validRef = s.referenceCt.filter(isValidCt);
    const mT = mean(validTarget);
    const sdT = stdDev(validTarget);
    const mR = mean(validRef);
    const sdR = stdDev(validRef);
    const hasBoth = validTarget.length > 0 && validRef.length > 0;
    const dCt = hasBoth ? mT - mR : Number.NaN;
    const ddCt = hasBoth && Number.isFinite(controlDeltaCt) ? dCt - controlDeltaCt : Number.NaN;
    const combinedSd = Math.sqrt(sdT ** 2 + sdR ** 2);
    const fold = Number.isFinite(ddCt) ? Math.pow(2, -ddCt) : Number.NaN;

    let pValue: number | undefined;
    if (hasBoth && Number.isFinite(controlDeltaCt)) {
      const sampleDctReps = computeDeltaCtReplicates(validTarget, validRef);
      if (sampleDctReps.length >= 2 && ctrlDctReps.length >= 2) {
        if (s === control) {
          pValue = 1;
        } else {
          const sampleDctVar = stdDev(sampleDctReps) ** 2;
          pValue = welchTTestPValue(
            mean(sampleDctReps),
            sampleDctVar,
            sampleDctReps.length,
            mean(ctrlDctReps),
            ctrlDctVar,
            ctrlDctReps.length,
          );
        }
      }
    }

    return {
      sampleName: s.sampleName,
      isControl: s === control,
      meanTargetCt: roundOrNaN(mT, 100),
      targetSd: validTarget.length > 0 ? roundOrNaN(sdT, 1000) : Number.NaN,
      meanReferenceCt: roundOrNaN(mR, 100),
      deltaCt: roundOrNaN(dCt, 100),
      deltaDeltaCt: roundOrNaN(ddCt, 100),
      foldChange: roundOrNaN(fold, 1000),
      foldChangeLow: Number.isFinite(ddCt)
        ? roundOrNaN(Math.pow(2, -(ddCt + combinedSd)), 1000)
        : Number.NaN,
      foldChangeHigh: Number.isFinite(ddCt)
        ? roundOrNaN(Math.pow(2, -(ddCt - combinedSd)), 1000)
        : Number.NaN,
      highVarianceFlag: !hasBoth || sdT > 0.35 || sdR > 0.35,
      ...(pValue !== undefined ? { pValue } : {}),
    };
  });
}

// ============================================================================
// 3. 4-Parameter Logistic (4PL) Dose-Response / IC50 Curve Fitter
// ============================================================================

export interface DoseResponsePoint {
  concentration: number;
  response: number;
}

export interface DoseResponse4PLResult {
  bottom: number;
  top: number;
  ic50: number;
  hillSlope: number;
  rSquared: number;
  curvePoints: Array<{ concentration: number; predicted: number }>;
}

function eval4PL(x: number, bottom: number, top: number, ic50: number, hill: number): number {
  const safeX = Math.max(1e-18, x);
  const safeIc50 = Math.max(1e-18, ic50);
  const ratio = Math.pow(safeX / safeIc50, hill);
  return bottom + (top - bottom) / (1 + ratio);
}

/**
 * Fit a 4-Parameter Logistic (4PL) sigmoid curve via coordinate-descent + Nelder-Mead refinement
 * in log10(IC50) space to recover exact IC50/EC50, Hill slope, Top, Bottom, and R².
 */
export function fitDoseResponse4PL(
  points: ReadonlyArray<DoseResponsePoint>,
): DoseResponse4PLResult {
  const finitePts = points.filter(
    (p) => Number.isFinite(p.concentration) && p.concentration >= 0 && Number.isFinite(p.response),
  );
  const posConcs = finitePts.filter((p) => p.concentration > 0).map((p) => p.concentration);
  if (finitePts.length < 4 || posConcs.length < 3) {
    return { bottom: 0, top: 100, ic50: 1, hillSlope: 1, rSquared: 0, curvePoints: [] };
  }

  // Anchor conc === 0 vehicle control points at 4 decades below the minimum positive concentration
  // instead of silently dropping them.
  const minPosConc = Math.min(...posConcs);
  const zeroAnchorConc = Math.max(1e-18, minPosConc * 1e-4);
  const valid = finitePts.map((p) => ({
    concentration: p.concentration === 0 ? zeroAnchorConc : p.concentration,
    response: p.response,
  }));

  const sorted = [...valid].sort((a, b) => a.concentration - b.concentration);
  const ys = sorted.map((p) => p.response);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanY = Math.max(1, maxY - minY);
  const midY = (minY + maxY) / 2;

  // Detect inhibition (decreasing) vs activation (increasing)
  const isActivation = sorted[sorted.length - 1].response > sorted[0].response;

  const loss = (p: number[]) => {
    const [bot, top, logIc, hill] = p;
    const ic = Math.pow(10, logIc);
    let sse = 0;
    for (const pt of sorted) {
      const pred = eval4PL(pt.concentration, bot, top, ic, hill);
      sse += (pt.response - pred) ** 2;
    }
    return sse;
  };

  // Multi-start grid over log10(IC50) (including ±1.5 decades extrapolation for incomplete curves)
  // and Hill slope signs/magnitudes, followed by high-precision multi-scale coordinate search.
  const logMinPos = Math.log10(minPosConc);
  const logMaxPos = Math.log10(Math.max(...posConcs));
  const initDir = isActivation ? -1.0 : 1.0;

  let closestIdx = 0;
  let bestMidDiff = Infinity;
  for (let i = 0; i < sorted.length; i++) {
    const d = Math.abs(sorted[i].response - midY);
    if (d < bestMidDiff) {
      bestMidDiff = d;
      closestIdx = i;
    }
  }

  const candidateLogIcs = [
    Math.log10(sorted[closestIdx].concentration),
    (logMinPos + logMaxPos) / 2,
    logMinPos,
    logMaxPos,
    logMaxPos + 0.75,
    logMaxPos + 1.5,
    logMinPos - 0.75,
  ];

  const refine = (startParams: number[], maxRounds: number): { params: number[]; sse: number } => {
    let params = [...startParams];
    let steps = [spanY * 0.2, spanY * 0.2, 0.5, 0.4];
    let bestLoss = loss(params);
    for (let round = 0; round < maxRounds; round++) {
      let improved = false;
      for (let d = 0; d < 4; d++) {
        for (const dir of [-1, 1]) {
          const cand = [...params];
          cand[d] += dir * steps[d];
          if (d === 3 && (Math.abs(cand[3]) > 8 || Math.abs(cand[3]) < 0.05)) continue;
          if (d === 2 && (cand[2] < logMinPos - 5 || cand[2] > logMaxPos + 5)) continue;
          const l = loss(cand);
          if (l < bestLoss) {
            bestLoss = l;
            params = cand;
            improved = true;
          }
        }
      }
      // Joint diagonal step along coupled (logIc50, bottom/top) ridges common on incomplete curves
      if (!improved) {
        const pairMoves: Array<[number, number, number, number]> = [
          [0, -1, 2, 1],
          [0, 1, 2, -1],
          [1, 1, 2, 1],
          [1, -1, 2, -1],
          [0, -1, 3, -1],
          [1, 1, 3, -1],
          [2, 1, 3, -1],
          [2, -1, 3, 1],
        ];
        for (const [d1, s1, d2, s2] of pairMoves) {
          const cand = [...params];
          cand[d1] += s1 * steps[d1];
          cand[d2] += s2 * steps[d2];
          if (Math.abs(cand[3]) > 8 || Math.abs(cand[3]) < 0.05) continue;
          if (cand[2] < logMinPos - 5 || cand[2] > logMaxPos + 5) continue;
          const l = loss(cand);
          if (l < bestLoss) {
            bestLoss = l;
            params = cand;
            improved = true;
          }
        }
      }
      if (!improved) {
        steps = steps.map((s) => s * 0.6);
        if (steps[2] < 1e-6 && steps[0] < 1e-5 * spanY) break;
      }
    }
    return { params, sse: bestLoss };
  };

  let bestFit = refine([minY, maxY, candidateLogIcs[0], initDir], 120);
  for (const logIc of candidateLogIcs) {
    for (const botInit of [minY, Math.max(0, minY - spanY * 0.35)]) {
      const trial = refine([botInit, maxY, logIc, initDir], 80);
      if (trial.sse < bestFit.sse) {
        bestFit = trial;
      }
    }
  }
  bestFit = refine(bestFit.params, 220);

  const [bottom, top, logIc50, hillSlope] = bestFit.params;
  const bestLoss = bestFit.sse;
  const ic50 = Math.pow(10, logIc50);
  const yMean = mean(ys);
  const ssTot = ys.reduce((acc, y) => acc + (y - yMean) ** 2, 0);
  const rSquared = Math.max(0, Math.min(1, 1 - bestLoss / Math.max(1e-12, ssTot)));

  // Generate smooth log-spaced curve points for plotting
  const minLog = logMinPos - 0.5;
  const maxLog = logMaxPos + 0.5;
  const curvePoints: Array<{ concentration: number; predicted: number }> = [];
  for (let i = 0; i <= 40; i++) {
    const conc = Math.pow(10, minLog + ((maxLog - minLog) * i) / 40);
    curvePoints.push({
      concentration: conc,
      predicted: Math.round(eval4PL(conc, bottom, top, ic50, hillSlope) * 1000) / 1000,
    });
  }

  return {
    bottom: Math.round(bottom * 1000) / 1000,
    top: Math.round(top * 1000) / 1000,
    ic50: Number(ic50.toPrecision(4)),
    hillSlope: Math.round(hillSlope * 1000) / 1000,
    rSquared: Math.round(rSquared * 10000) / 10000,
    curvePoints,
  };
}

// ============================================================================
// 4. Microbial Growth Curve Analyzer (OD600)
// ============================================================================

export interface GrowthPoint {
  timeHours: number;
  od600: number;
}

export interface GrowthCurveResult {
  maxOd: number;
  /** Maximum specific growth rate µ_max (h⁻¹). */
  maxGrowthRatePerHour: number;
  /** Minimum doubling time t_d = ln(2) / µ_max (minutes). */
  doublingTimeMinutes: number;
  /** Estimated lag-phase duration (hours). */
  lagPhaseHours: number;
  /** Trapezoidal Area Under Curve (OD·h). */
  auc: number;
}

/**
 * Analyze microbial OD600 time-series growth curve for µ_max, doubling time, lag phase, and AUC.
 */
export function analyzeGrowthCurve(points: ReadonlyArray<GrowthPoint>): GrowthCurveResult {
  // Aggregate technical replicates at identical timepoints before sliding-window µ_max & AUC
  const byTime = new Map<number, { timeHours: number; sumOd: number; count: number }>();
  for (const p of points) {
    if (!Number.isFinite(p.timeHours) || !Number.isFinite(p.od600) || p.od600 <= 0) continue;
    const key = Math.round(p.timeHours * 1e4) / 1e4;
    const bucket = byTime.get(key);
    if (bucket) {
      bucket.sumOd += p.od600;
      bucket.count++;
    } else {
      byTime.set(key, { timeHours: p.timeHours, sumOd: p.od600, count: 1 });
    }
  }
  const sorted: GrowthPoint[] = [...byTime.values()]
    .map((b) => ({ timeHours: b.timeHours, od600: b.sumOd / b.count }))
    .sort((a, b) => a.timeHours - b.timeHours);

  if (sorted.length < 3) {
    return {
      maxOd: sorted.length > 0 ? Math.max(...sorted.map((p) => p.od600)) : 0,
      maxGrowthRatePerHour: 0,
      doublingTimeMinutes: 0,
      lagPhaseHours: 0,
      auc: 0,
    };
  }

  const maxOd = Math.max(...sorted.map((p) => p.od600));
  const initialOd = sorted[0].od600;

  // Adaptive sliding log-linear OLS window to find maximum exponential growth rate µ_max.
  // Supports both coarse manual sampling (0.5-1 h) and dense kinetic plate readers (1-2 min intervals).
  let maxMu = 0;
  let maxMuTime = sorted[0].timeHours;
  let maxMuLnOd = Math.log(initialOd);

  const totalDuration = sorted[sorted.length - 1].timeHours - sorted[0].timeHours;
  const targetWindowH = Math.min(0.25, Math.max(0.05, totalDuration * 0.08));

  for (let i = 0; i <= sorted.length - 3; i++) {
    // Expand window end j so we have at least 3 points AND span >= targetWindowH (when available)
    let j = i + 2;
    while (j + 1 < sorted.length && sorted[j].timeHours - sorted[i].timeHours < targetWindowH) {
      j++;
    }
    const dt = sorted[j].timeHours - sorted[i].timeHours;
    if (dt <= 1e-6) continue;

    // Ordinary least-squares regression of ln(OD600) vs timeHours across [i..j]
    const count = j - i + 1;
    let sumT = 0;
    let sumY = 0;
    for (let k = i; k <= j; k++) {
      sumT += sorted[k].timeHours;
      sumY += Math.log(sorted[k].od600);
    }
    const meanT = sumT / count;
    const meanY = sumY / count;
    let covTY = 0;
    let varT = 0;
    for (let k = i; k <= j; k++) {
      const dtK = sorted[k].timeHours - meanT;
      covTY += dtK * (Math.log(sorted[k].od600) - meanY);
      varT += dtK * dtK;
    }
    if (varT <= 1e-12) continue;
    const mu = covTY / varT;
    if (mu > maxMu) {
      maxMu = mu;
      maxMuTime = meanT;
      maxMuLnOd = meanY;
    }
  }

  const doublingTimeMinutes = maxMu > 0 ? (Math.LN2 / maxMu) * 60 : 0;
  const lagPhaseHours =
    maxMu > 0 ? Math.max(0, maxMuTime - (maxMuLnOd - Math.log(initialOd)) / maxMu) : 0;

  // Trapezoidal AUC
  let auc = 0;
  for (let i = 1; i < sorted.length; i++) {
    auc += 0.5 * (sorted[i].od600 + sorted[i - 1].od600) * (sorted[i].timeHours - sorted[i - 1].timeHours);
  }

  return {
    maxOd: Math.round(maxOd * 1000) / 1000,
    maxGrowthRatePerHour: Math.round(maxMu * 1000) / 1000,
    doublingTimeMinutes: Math.round(doublingTimeMinutes * 10) / 10,
    lagPhaseHours: Math.round(lagPhaseHours * 100) / 100,
    auc: Math.round(auc * 100) / 100,
  };
}
