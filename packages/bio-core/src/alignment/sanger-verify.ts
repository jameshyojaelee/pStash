/**
 * Sanger sequencing trace verification: Mott's quality trimming algorithm, circular-aware
 * auto-oriented alignment, CDS functional variant classification, and coverage ring reporting.
 */

import type {
  AlignmentRecord,
  Construct,
  VerificationStatus,
} from "../types/construct";
import type {
  Ab1TraceData,
  AlignmentOptions,
  BaseChannel,
  ChromatogramMixedBaseDiagnostic,
  ChromatogramQcOptions,
  ChromatogramQcReport,
  ChromatogramQcStatus,
  ChromatogramQualitySource,
  MixedPeakCall,
  MixedPeakSummary,
  TargetInterval,
  TargetIntervalCoverage,
  VariantCall,
  VerificationReport,
  VerificationScope,
} from "../types/alignment";
import { alignPairwise, createReferenceKmerIndex } from "./pairwise";
import {
  buildCoverageIntervals,
  classifyVariants,
  indexCodingFeatures,
  summarizeVariantImpacts,
} from "./variant-classifier";

export interface MottTrimResult {
  /** 0-indexed inclusive start of the high-quality core. */
  trimStart: number;
  /** 0-indexed exclusive end of the high-quality core. */
  trimEnd: number;
  /** Length of the trimmed region (`trimEnd - trimStart`). */
  trimmedLength: number;
  /** Mean Phred quality score across `[trimStart, trimEnd)`. */
  meanQuality: number;
}

/**
 * Mott's quality trimming algorithm (Phred / ABI / BioPython standard).
 *
 * For each base quality `Q_i`, computes error probability `p_i = 10^(-Q_i / 10)` and
 * running score `S += errorProbCutoff - p_i` (resetting `S` to 0 whenever `S <= 0`).
 * Returns the maximum-scoring contiguous half-open interval `[trimStart, trimEnd)`.
 *
 * @param qualities Per-base Phred quality scores (0-93).
 * @param errorProbCutoff Maximum tolerated base error probability (default: 0.05, ~Q13).
 */
export function trimByMottQuality(
  qualities: readonly number[],
  errorProbCutoff = 0.05,
): MottTrimResult {
  const n = qualities.length;
  if (n === 0) {
    return { trimStart: 0, trimEnd: 0, trimmedLength: 0, meanQuality: 0 };
  }
  // Quality-less AB1 traces (all-zero PCON tag): retain full sequence instead of discarding everything.
  if (qualities.every((q) => q === 0)) {
    return { trimStart: 0, trimEnd: n, trimmedLength: n, meanQuality: 0 };
  }

  let runningSum = 0;
  let currentStart = 0;
  let bestSum = 0;
  let bestStart = 0;
  let bestEnd = 0;

  for (let i = 0; i < n; i++) {
    const q = Math.max(0, qualities[i]);
    const errProb = Math.pow(10, -q / 10);
    runningSum += errorProbCutoff - errProb;

    if (runningSum <= 0) {
      runningSum = 0;
      currentStart = i + 1;
    } else if (runningSum > bestSum) {
      bestSum = runningSum;
      bestStart = currentStart;
      bestEnd = i + 1;
    }
  }

  const trimmedLength = Math.max(0, bestEnd - bestStart);
  if (trimmedLength === 0) {
    return { trimStart: 0, trimEnd: 0, trimmedLength: 0, meanQuality: 0 };
  }

  let qSum = 0;
  for (let i = bestStart; i < bestEnd; i++) {
    qSum += qualities[i];
  }

  return {
    trimStart: bestStart,
    trimEnd: bestEnd,
    trimmedLength,
    meanQuality: Math.round((qSum / trimmedLength) * 100) / 100,
  };
}

export interface DetectMixedPeaksOptions {
  /** Minimum `secondaryHeight / primaryHeight` ratio to call a mixed peak (default: 0.25). */
  secondaryRatioThreshold?: number;
  /** Minimum Phred quality score at a base to consider it (default: 0, evaluating all bases inside trim window). */
  minPhred?: number;
  /** Minimum primary peak fluorescence height to filter baseline noise (auto-scaled if omitted; 150 for standard ABIF traces). */
  minPrimaryHeight?: number;
  /** Half-window in trace samples around each `peakLocation` to measure peak maxima (default: 2). */
  windowHalfWidth?: number;
  /** Sliding window size in bp for indel-onset decomposition detection (default: 10). */
  indelWindowSize?: number;
  /** Minimum mixed peaks within `indelWindowSize` bp to flag sustained indel onset (default: 5). */
  indelMinPeaksInWindow?: number;
  /** Optional explicit 0-indexed trim start overriding `trace.trimStart`. */
  trimStart?: number;
  /** Optional explicit 0-indexed trim end overriding `trace.trimEnd`. */
  trimEnd?: number;
}

const BASE_CHANNELS: readonly BaseChannel[] = ["A", "C", "G", "T"];

const MIXED_PAIR_TO_IUPAC: Readonly<Record<string, string>> = {
  AC: "M",
  AG: "R",
  AT: "W",
  CG: "S",
  CT: "Y",
  GT: "K",
};

function pairToIupac(b1: BaseChannel, b2: BaseChannel): string {
  const key = b1 < b2 ? `${b1}${b2}` : `${b2}${b1}`;
  return MIXED_PAIR_TO_IUPAC[key] ?? "N";
}

function roundMetric(val: number, digits = 4): number {
  if (!Number.isFinite(val)) return 0;
  const factor = Math.pow(10, digits);
  return Math.round(val * factor) / factor;
}

function computeQuantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const pos = Math.max(0, Math.min(1, q)) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(sorted.length - 1, lo + 1);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

/**
 * Estimate per-channel DC baseline offset (`med`) and baseline noise scatter (`noiseSigma`, floored at `1.0`)
 * from the lower 60% inter-peak sample distribution so raw/DC-offset chromatograms never conflate
 * baseline offset with random noise or secondary-peak heights.
 */
function estimateChannelBaselineAndNoise(samples: readonly number[]): {
  baseline: number;
  noiseSigma: number;
} {
  if (!samples || samples.length === 0) return { baseline: 0, noiseSigma: 1.0 };
  const stride = samples.length > 8192 ? Math.ceil(samples.length / 4096) : 1;
  const sub: number[] = [];
  for (let i = 0; i < samples.length; i += stride) {
    const v = samples[i];
    if (Number.isFinite(v)) sub.push(Math.max(0, v));
  }
  if (sub.length === 0) return { baseline: 0, noiseSigma: 1.0 };
  sub.sort((a, b) => a - b);
  const lowerHalf = sub.slice(0, Math.max(1, Math.ceil(sub.length * 0.6)));
  const med = computeQuantileSorted(lowerHalf, 0.5);
  const absDevs = lowerHalf.map((v) => Math.abs(v - med)).sort((a, b) => a - b);
  const madSigma = 1.4826 * computeQuantileSorted(absDevs, 0.5);
  const iqrSigma =
    (computeQuantileSorted(lowerHalf, 0.75) - computeQuantileSorted(lowerHalf, 0.25)) /
    1.34898;
  const noiseSigma = Math.max(1.0, madSigma > 0 ? madSigma : iqrSigma);
  return { baseline: med, noiseSigma };
}

/**
 * Comprehensive Sanger chromatogram QC engine:
 * - Estimates 4-channel baseline noise floors and per-base / per-channel signal-to-noise ratio (SNR)
 * - Computes empirical SNR + peak-purity Phred scores for unscored traces and guards Mott HQ trimming against low-SNR 5'/3' trace decay
 * - Computes Mott HQ window (`[hqStart, hqEnd)`), Q20/Q30 fractions, secondary-peak mixed-base classifications, and IUPAC consensus sequences
 */
export function analyzeChromatogramQc(
  trace: Ab1TraceData,
  options: ChromatogramQcOptions = {},
): ChromatogramQcReport {
  const errorProbCutoff =
    options.phredCutoff !== undefined
      ? Math.pow(10, -Math.max(1, options.phredCutoff) / 10)
      : (options.errorProbCutoff ?? 0.05);
  if (!Number.isFinite(errorProbCutoff) || errorProbCutoff <= 0 || errorProbCutoff >= 1) {
    throw new RangeError(
      `Invalid errorProbCutoff (${String(errorProbCutoff)}): expected finite probability in (0, 1)`,
    );
  }
  const secondaryRatioThreshold = options.secondaryRatioThreshold ?? 0.25;
  if (
    !Number.isFinite(secondaryRatioThreshold) ||
    secondaryRatioThreshold <= 0 ||
    secondaryRatioThreshold > 1
  ) {
    throw new RangeError(
      `Invalid secondaryRatioThreshold (${String(secondaryRatioThreshold)}): expected finite ratio in (0, 1]`,
    );
  }
  const lowSnrThreshold = options.lowSnrThreshold ?? 5.0;
  if (!Number.isFinite(lowSnrThreshold) || lowSnrThreshold <= 0) {
    throw new RangeError(
      `Invalid lowSnrThreshold (${String(lowSnrThreshold)}): expected finite positive number`,
    );
  }
  const penalizeLowSnrInTrim = options.penalizeLowSnrInTrim ?? true;
  const minHqLengthFail = options.minHqLengthFail ?? 25;
  const minHqLengthWarn = options.minHqLengthWarn ?? 100;

  const seq = trace.sequence.toUpperCase();
  const rawLength = seq.length;

  const maxTraceSamples = Math.max(
    trace.traces.A?.length ?? 0,
    trace.traces.C?.length ?? 0,
    trace.traces.G?.length ?? 0,
    trace.traces.T?.length ?? 0,
  );
  const hasWaveforms =
    rawLength > 0 &&
    maxTraceSamples > 0 &&
    trace.peakLocations.length >= rawLength;

  const channelStats: Record<BaseChannel, { baseline: number; noiseSigma: number }> = {
    A: estimateChannelBaselineAndNoise(trace.traces.A ?? []),
    C: estimateChannelBaselineAndNoise(trace.traces.C ?? []),
    G: estimateChannelBaselineAndNoise(trace.traces.G ?? []),
    T: estimateChannelBaselineAndNoise(trace.traces.T ?? []),
  };
  const channelBaseline: Record<BaseChannel, number> = {
    A: channelStats.A.baseline,
    C: channelStats.C.baseline,
    G: channelStats.G.baseline,
    T: channelStats.T.baseline,
  };
  const channelNoiseFloor: Record<BaseChannel, number> = {
    A: roundMetric(channelStats.A.noiseSigma, 2),
    C: roundMetric(channelStats.C.noiseSigma, 2),
    G: roundMetric(channelStats.G.noiseSigma, 2),
    T: roundMetric(channelStats.T.noiseSigma, 2),
  };

  const perBaseSnr = new Array<number>(rawLength).fill(0);
  const perBaseTertiaryRatio = new Array<number>(rawLength).fill(0);
  const snrDerivedQualities = new Array<number>(rawLength).fill(0);
  const perChannelSnrLists: Record<BaseChannel, number[]> = {
    A: [],
    C: [],
    G: [],
    T: [],
  };

  if (hasWaveforms) {
    for (let i = 0; i < rawLength; i++) {
      const rawP = trace.peakLocations[i];
      const pValid = typeof rawP === "number" && Number.isFinite(rawP) && rawP >= 0;
      const p = pValid ? Math.trunc(rawP) : -1;
      const heights: Array<{ ch: BaseChannel; h: number }> = [];
      for (const ch of BASE_CHANNELS) {
        const arr = trace.traces[ch];
        let adjH = 0;
        if (pValid && arr && arr.length > 0 && p < arr.length) {
          const lo = Math.max(0, p - 2);
          const hi = Math.min(arr.length - 1, p + 2);
          let maxH = Number.NEGATIVE_INFINITY;
          for (let s = lo; s <= hi; s++) {
            if (arr[s] > maxH) maxH = arr[s];
          }
          if (Number.isFinite(maxH)) {
            adjH = Math.max(0, maxH - channelBaseline[ch]);
          }
        }
        heights.push({ ch, h: adjH });
      }
      heights.sort((a, b) => b.h - a.h);
      const primary = heights[0];
      const tertiary = heights[2];
      const noise = channelStats[primary.ch].noiseSigma || 1.0;
      const snr = primary.h / noise;
      const tertiaryRatio = primary.h > 0 ? tertiary.h / primary.h : 1;

      perBaseSnr[i] = snr;
      perBaseTertiaryRatio[i] = tertiaryRatio;

      const calledCh = seq[i] as BaseChannel;
      if (calledCh === "A" || calledCh === "C" || calledCh === "G" || calledCh === "T") {
        const calledEntry = heights.find((x) => x.ch === calledCh) ?? primary;
        const calledSnr = calledEntry.h / (channelStats[calledCh].noiseSigma || 1.0);
        perChannelSnrLists[calledCh].push(calledSnr);
      }

      // Empirical SNR + multi-channel background noise -> Phred conversion:
      // Clean high-SNR peaks (or clean 2-channel heterozygous peaks with low 3rd-channel background)
      // achieve Q30-Q50, whereas low-SNR (< lowSnrThreshold) or 3/4-channel noisy regions drop below Q13.
      const snrErr = 1 / (1 + Math.pow(Math.max(0, snr) / 1.6, 2.4));
      const bgNoiseErr = tertiaryRatio > 0.12 ? Math.min(0.8, Math.pow(tertiaryRatio, 1.5)) : 0;
      const totalErr = Math.min(0.95, Math.max(1e-5, snrErr + bgNoiseErr));
      snrDerivedQualities[i] = Math.max(0, Math.min(60, Math.round(-10 * Math.log10(totalErr))));
    }
  }

  const hasNativeQualities =
    trace.qualities.length >= rawLength &&
    rawLength > 0 &&
    trace.qualities.some((q) => q > 0);

  let qualitySource: ChromatogramQualitySource;
  const effectiveQualities = new Array<number>(rawLength).fill(0);
  if (rawLength === 0) {
    qualitySource = "unscored";
  } else if (hasNativeQualities) {
    let snrGuardedAny = false;
    for (let i = 0; i < rawLength; i++) {
      const nativeQ = Math.max(0, trace.qualities[i] ?? 0);
      if (hasWaveforms && penalizeLowSnrInTrim && perBaseSnr[i] < lowSnrThreshold) {
        const guarded = Math.min(nativeQ, snrDerivedQualities[i]);
        if (guarded < nativeQ) snrGuardedAny = true;
        effectiveQualities[i] = guarded;
      } else {
        effectiveQualities[i] = nativeQ;
      }
    }
    qualitySource = snrGuardedAny ? "native_phred_snr_guarded" : "native_phred";
  } else if (hasWaveforms) {
    qualitySource = "snr_estimated";
    for (let i = 0; i < rawLength; i++) {
      effectiveQualities[i] = snrDerivedQualities[i];
    }
  } else {
    qualitySource = "unscored";
  }

  // Mott HQ window: note that if qualitySource !== "unscored" and all bases are terrible (all 0),
  // Mott HQ window is empty [0, 0), whereas truly unscored (no PCON & no waveform) retains [0, rawLength).
  let hqStart = 0;
  let hqEnd = 0;
  if (rawLength > 0) {
    if (qualitySource === "unscored") {
      hqStart = 0;
      hqEnd = rawLength;
    } else if (effectiveQualities.every((q) => q === 0)) {
      hqStart = 0;
      hqEnd = 0;
    } else {
      const mott = trimByMottQuality(effectiveQualities, errorProbCutoff);
      hqStart = mott.trimStart;
      hqEnd = mott.trimEnd;
    }
  }
  const trimmedLength = Math.max(0, hqEnd - hqStart);
  const trimmedSequence = seq.slice(hqStart, hqEnd);
  const hqFraction = rawLength > 0 ? roundMetric(trimmedLength / rawLength, 4) : 0;

  let rawQSum = 0;
  let q20Count = 0;
  let q30Count = 0;
  for (let i = 0; i < rawLength; i++) {
    const q = effectiveQualities[i];
    rawQSum += q;
    if (q >= 20) q20Count++;
    if (q >= 30) q30Count++;
  }
  const meanPhredRaw = rawLength > 0 ? roundMetric(rawQSum / rawLength, 2) : 0;
  const q20Fraction = rawLength > 0 ? roundMetric(q20Count / rawLength, 4) : 0;
  const q30Fraction = rawLength > 0 ? roundMetric(q30Count / rawLength, 4) : 0;

  let hqQSum = 0;
  let hqQ20 = 0;
  let hqQ30 = 0;
  const hqQuals: number[] = [];
  for (let i = hqStart; i < hqEnd; i++) {
    const q = effectiveQualities[i];
    hqQSum += q;
    hqQuals.push(q);
    if (q >= 20) hqQ20++;
    if (q >= 30) hqQ30++;
  }
  hqQuals.sort((a, b) => a - b);
  const meanPhredHq = trimmedLength > 0 ? roundMetric(hqQSum / trimmedLength, 2) : 0;
  const medianPhredHq = trimmedLength > 0 ? roundMetric(computeQuantileSorted(hqQuals, 0.5), 2) : 0;
  const minPhredHq = trimmedLength > 0 ? hqQuals[0] : 0;
  const hqQ20Fraction = trimmedLength > 0 ? roundMetric(hqQ20 / trimmedLength, 4) : 0;
  const hqQ30Fraction = trimmedLength > 0 ? roundMetric(hqQ30 / trimmedLength, 4) : 0;

  // SNR summary statistics
  let meanSnr = 0;
  let medianSnr = 0;
  let p10Snr = 0;
  let lowSnrBaseCount = 0;
  const perChannelSnr: Record<BaseChannel, number | null> = {
    A: null,
    C: null,
    G: null,
    T: null,
  };
  if (hasWaveforms) {
    const sortedSnr = [...perBaseSnr].sort((a, b) => a - b);
    const snrSum = perBaseSnr.reduce((acc, v) => acc + v, 0);
    meanSnr = roundMetric(snrSum / rawLength, 2);
    medianSnr = roundMetric(computeQuantileSorted(sortedSnr, 0.5), 2);
    p10Snr = roundMetric(computeQuantileSorted(sortedSnr, 0.1), 2);
    lowSnrBaseCount = perBaseSnr.filter((s) => s < lowSnrThreshold).length;
    for (const ch of BASE_CHANNELS) {
      const list = perChannelSnrLists[ch];
      if (list.length > 0) {
        const sortedCh = [...list].sort((a, b) => a - b);
        perChannelSnr[ch] = roundMetric(computeQuantileSorted(sortedCh, 0.5), 2);
      }
    }
  }
  const lowSnrFraction =
    hasWaveforms && rawLength > 0 ? roundMetric(lowSnrBaseCount / rawLength, 4) : 0;

  // Secondary-peak mixed-base diagnostics across the full trace + HQ classification
  // Pass `effectiveQualities` so `minMixedPeakPhred` works identically on native-Phred and SNR-estimated traces.
  const effectiveTrace: Ab1TraceData =
    qualitySource === "unscored" ? trace : { ...trace, qualities: effectiveQualities };
  const fullMixed = hasWaveforms
    ? detectMixedPeaks(effectiveTrace, {
        secondaryRatioThreshold,
        minPhred: options.minMixedPeakPhred ?? 0,
        trimStart: 0,
        trimEnd: rawLength,
      })
    : {
        peaks: [],
        indelOnsetPosition: null,
        indelOnsetReadPos: null,
        mixedPeakRate: 0,
        evaluatedBases: 0,
      };

  const hqMixedSummary =
    hasWaveforms && trimmedLength > 0
      ? detectMixedPeaks(effectiveTrace, {
          secondaryRatioThreshold,
          minPhred: options.minMixedPeakPhred ?? 0,
          trimStart: hqStart,
          trimEnd: hqEnd,
        })
      : null;

  const diagnosticCalls: ChromatogramMixedBaseDiagnostic[] = fullMixed.peaks.map((call) => {
    const inHqWindow = call.readPos >= hqStart && call.readPos < hqEnd;
    const snr = roundMetric(perBaseSnr[call.readPos] ?? 0, 2);
    const tertiaryRatio = roundMetric(perBaseTertiaryRatio[call.readPos] ?? 0, 4);
    const isCleanHeterozygous =
      inHqWindow && snr >= lowSnrThreshold && tertiaryRatio < 0.2;
    return {
      ...call,
      inHqWindow,
      snr,
      tertiaryRatio,
      classification: isCleanHeterozygous
        ? "heterozygous_candidate"
        : "background_artifact",
    };
  });

  const hqCalls = diagnosticCalls.filter((c) => c.inHqWindow);
  const heteroCandidates = diagnosticCalls.filter(
    (c) => c.classification === "heterozygous_candidate",
  );

  // Build IUPAC consensus sequence substituting clean mixed-base calls (and HQ mixed calls)
  const seqChars = seq.split("");
  for (const call of diagnosticCalls) {
    if (call.classification === "heterozygous_candidate" || (call.inHqWindow && !hasWaveforms)) {
      seqChars[call.readPos] = call.iupacCode;
    }
  }
  const iupacSequence = seqChars.join("");
  const trimmedIupacSequence = iupacSequence.slice(hqStart, hqEnd);

  const indelOnsetPosition =
    hqMixedSummary?.indelOnsetPosition ?? fullMixed.indelOnsetPosition;
  const mixedBaseFraction =
    trimmedLength > 0
      ? roundMetric(hqCalls.length / trimmedLength, 4)
      : fullMixed.evaluatedBases > 0
        ? roundMetric(diagnosticCalls.length / fullMixed.evaluatedBases, 4)
        : 0;

  // Structured QC verdict, machine flags, and scientific warnings
  const flags: string[] = [];
  const warnings: string[] = [];
  let qcStatus: ChromatogramQcStatus = "pass";
  const escalate = (next: ChromatogramQcStatus): void => {
    if (next === "fail") qcStatus = "fail";
    else if (next === "warn" && qcStatus === "pass") qcStatus = "warn";
  };

  if (rawLength === 0) {
    flags.push("EMPTY_TRACE_SEQUENCE");
    warnings.push("Chromatogram contains 0 called bases.");
    escalate("fail");
  } else {
    if (trimmedLength === 0 || (rawLength >= minHqLengthFail && trimmedLength < minHqLengthFail)) {
      flags.push("INSUFFICIENT_HQ_LENGTH");
      warnings.push(
        `Mott high-quality window length (${trimmedLength} bp) is below minimum threshold (${minHqLengthFail} bp).`,
      );
      escalate("fail");
    } else if (rawLength >= minHqLengthWarn && trimmedLength < minHqLengthWarn) {
      flags.push("SHORT_HQ_WINDOW");
      warnings.push(
        `Mott high-quality window (${trimmedLength} / ${rawLength} bp, ${(hqFraction * 100).toFixed(1)}%) is shorter than recommended ${minHqLengthWarn} bp.`,
      );
      escalate("warn");
    } else if (rawLength >= 60 && hqFraction < 0.5) {
      flags.push("LOW_HQ_FRACTION");
      warnings.push(
        `Only ${(hqFraction * 100).toFixed(1)}% of raw bases pass Mott quality trimming ([${hqStart}, ${hqEnd})).`,
      );
      escalate("warn");
    }

    if (hasWaveforms) {
      if (medianSnr < Math.min(3.0, lowSnrThreshold * 0.6)) {
        flags.push("CRITICAL_LOW_SNR");
        warnings.push(
          `Trace median SNR (${medianSnr.toFixed(2)}) indicates severe signal dropout or failed sequencing reaction.`,
        );
        escalate("fail");
      } else if (medianSnr < Math.max(8.0, lowSnrThreshold) || lowSnrFraction > 0.35) {
        flags.push("LOW_SNR");
        warnings.push(
          `Elevated low-SNR trace bases (${(lowSnrFraction * 100).toFixed(1)}% below SNR ${lowSnrThreshold}; median SNR ${medianSnr.toFixed(2)}).`,
        );
        escalate("warn");
      }
    }

    if (qualitySource !== "unscored" && trimmedLength > 0) {
      if (meanPhredHq < 15) {
        flags.push("LOW_HQ_PHRED");
        warnings.push(`Mean HQ Phred score (${meanPhredHq.toFixed(1)}) is below Q15.`);
        escalate("fail");
      } else if (meanPhredHq < 25) {
        flags.push("MODERATE_HQ_PHRED");
        warnings.push(`Mean HQ Phred score (${meanPhredHq.toFixed(1)}) is below Q25.`);
        escalate("warn");
      }
    }

    if (indelOnsetPosition !== null) {
      flags.push("INDEL_TRACE_DECOMPOSITION");
      warnings.push(
        `Sustained mixed-peak trace decomposition detected starting at base index ${indelOnsetPosition} (likely heterozygous indel or mixed frame shift).`,
      );
      escalate("warn");
    } else if (heteroCandidates.length > 0) {
      flags.push("MIXED_BASE_PEAKS_DETECTED");
      warnings.push(
        `Detected ${heteroCandidates.length} high-confidence secondary-peak mixed base(s) inside HQ window (mixed template, co-isolated colony, or heterozygous locus).`,
      );
      escalate("warn");
    }
  }

  return {
    fileName: trace.fileName,
    ...(trace.sampleName ? { sampleName: trace.sampleName } : {}),
    rawLength,
    qualitySource,
    hqStart,
    hqEnd,
    trimmedLength,
    trimmedSequence,
    hqFraction,
    meanPhredRaw,
    meanPhredHq,
    medianPhredHq,
    minPhredHq,
    q20Count,
    q20Fraction,
    q30Count,
    q30Fraction,
    hqQ20Fraction,
    hqQ30Fraction,
    snr: {
      available: hasWaveforms,
      meanSnr,
      medianSnr,
      p10Snr,
      lowSnrThreshold,
      lowSnrBaseCount,
      lowSnrFraction,
      channelNoiseFloor,
      perChannelSnr,
    },
    mixedBases: {
      evaluatedBases: trimmedLength > 0 ? trimmedLength : fullMixed.evaluatedBases,
      secondaryRatioThreshold,
      totalCount: diagnosticCalls.length,
      hqCount: hqCalls.length,
      mixedBaseFraction,
      indelOnsetPosition,
      calls: diagnosticCalls,
    },
    iupacSequence,
    trimmedIupacSequence,
    qcStatus,
    flags,
    warnings,
  };
}

/**
 * Analyze 4-dye Sanger fluorescence traces at each `peakLocation` to detect heterozygous
 * or mixed-colony double peaks (`secondaryHeight / primaryHeight >= 0.25`), assign IUPAC
 * ambiguity codes (`R/Y/S/W/K/M`), and detect sustained >=10-bp indel-onset trace decomposition.
 */
export function detectMixedPeaks(
  trace: Ab1TraceData,
  options: DetectMixedPeaksOptions = {},
): MixedPeakSummary {
  const secondaryRatioThreshold = options.secondaryRatioThreshold ?? 0.25;
  const minPhred = options.minPhred ?? 0;
  const windowHalfWidth = Math.max(0, options.windowHalfWidth ?? 2);
  const indelWindowSize = Math.max(3, options.indelWindowSize ?? 10);
  const indelMinPeaksInWindow = Math.max(2, options.indelMinPeaksInWindow ?? 5);

  const baseCount = Math.min(trace.sequence.length, trace.peakLocations.length);
  if (baseCount === 0) {
    return {
      peaks: [],
      indelOnsetPosition: null,
      indelOnsetReadPos: null,
      mixedPeakRate: 0,
      evaluatedBases: 0,
    };
  }

  const rawTrimStart = options.trimStart ?? trace.trimStart;
  const rawTrimEnd = options.trimEnd ?? trace.trimEnd;
  if (rawTrimStart !== undefined && rawTrimEnd !== undefined && rawTrimEnd <= rawTrimStart) {
    return {
      peaks: [],
      indelOnsetPosition: null,
      indelOnsetReadPos: null,
      mixedPeakRate: 0,
      evaluatedBases: 0,
    };
  }
  const evalStart = Math.max(0, Math.min(baseCount, rawTrimStart ?? 0));
  const evalEnd =
    rawTrimEnd !== undefined
      ? Math.max(evalStart, Math.min(baseCount, rawTrimEnd))
      : baseCount;
  if (evalEnd <= evalStart) {
    return {
      peaks: [],
      indelOnsetPosition: null,
      indelOnsetReadPos: null,
      mixedPeakRate: 0,
      evaluatedBases: 0,
    };
  }

  const rawChannelMedians: Record<BaseChannel, number> = {
    A: estimateChannelBaselineAndNoise(trace.traces.A ?? []).baseline,
    C: estimateChannelBaselineAndNoise(trace.traces.C ?? []).baseline,
    G: estimateChannelBaselineAndNoise(trace.traces.G ?? []).baseline,
    T: estimateChannelBaselineAndNoise(trace.traces.T ?? []).baseline,
  };
  let maxRawSignal = 0;
  for (const ch of BASE_CHANNELS) {
    const arr = trace.traces[ch];
    if (!arr) continue;
    for (let i = evalStart; i < evalEnd; i++) {
      const loc = trace.peakLocations[i];
      if (typeof loc === "number" && Number.isFinite(loc) && loc >= 0 && loc < arr.length) {
        const v = arr[Math.trunc(loc)];
        if (v > maxRawSignal) maxRawSignal = v;
      }
    }
  }
  // Subtract non-trivial DC baseline pedestals (>= 25 RFU or >= 2.5% of peak signal scale) while
  // leaving already baseline-zeroed ABIF DATA9..12 traces (< 25 RFU & < 2.5% of peak scale) unshifted.
  const dcFloorCutoff = Math.min(25, maxRawSignal * 0.025);
  const mixedBaseline: Record<BaseChannel, number> = {
    A: rawChannelMedians.A >= dcFloorCutoff && (rawChannelMedians.A >= 25 || rawChannelMedians.A >= maxRawSignal * 0.025) ? rawChannelMedians.A : 0,
    C: rawChannelMedians.C >= dcFloorCutoff && (rawChannelMedians.C >= 25 || rawChannelMedians.C >= maxRawSignal * 0.025) ? rawChannelMedians.C : 0,
    G: rawChannelMedians.G >= dcFloorCutoff && (rawChannelMedians.G >= 25 || rawChannelMedians.G >= maxRawSignal * 0.025) ? rawChannelMedians.G : 0,
    T: rawChannelMedians.T >= dcFloorCutoff && (rawChannelMedians.T >= 25 || rawChannelMedians.T >= maxRawSignal * 0.025) ? rawChannelMedians.T : 0,
  };

  // Estimate baseline-subtracted signal scale if minPrimaryHeight not explicitly set so both standard
  // ABIF (500-4000), DC-offset raw traces, and normalized synthetic traces work without calling baseline noise.
  let minPrimaryHeight = options.minPrimaryHeight;
  if (minPrimaryHeight === undefined) {
    let maxSignal = 0;
    for (const ch of BASE_CHANNELS) {
      const arr = trace.traces[ch];
      if (!arr) continue;
      const chBase = mixedBaseline[ch];
      for (let i = evalStart; i < evalEnd; i++) {
        const loc = trace.peakLocations[i];
        if (typeof loc === "number" && Number.isFinite(loc) && loc >= 0 && loc < arr.length) {
          const adj = Math.max(0, arr[Math.trunc(loc)] - chBase);
          if (adj > maxSignal) maxSignal = adj;
        }
      }
    }
    minPrimaryHeight = maxSignal > 300 ? 150 : maxSignal * 0.15;
  }

  const peaks: MixedPeakCall[] = [];
  let evaluatedBases = 0;

  for (let i = evalStart; i < evalEnd; i++) {
    const phred = i < trace.qualities.length ? trace.qualities[i] : undefined;
    if (phred !== undefined && phred < minPhred) continue;

    const rawSampleIndex = trace.peakLocations[i];
    if (
      rawSampleIndex === undefined ||
      !Number.isFinite(rawSampleIndex) ||
      rawSampleIndex < 0
    ) {
      continue;
    }
    const sampleIndex = Math.trunc(rawSampleIndex);

    let anyInBounds = false;
    let primaryBase: BaseChannel = "A";
    let primaryHeight = -1;
    let secondaryBase: BaseChannel = "C";
    let secondaryHeight = -1;

    for (const ch of BASE_CHANNELS) {
      const channelData = trace.traces[ch];
      if (!channelData || channelData.length === 0 || sampleIndex >= channelData.length) {
        continue;
      }
      anyInBounds = true;

      const lo = Math.max(0, sampleIndex - windowHalfWidth);
      const hi = Math.min(channelData.length - 1, sampleIndex + windowHalfWidth);
      let maxVal = Number.NEGATIVE_INFINITY;
      for (let s = lo; s <= hi; s++) {
        if (channelData[s] > maxVal) maxVal = channelData[s];
      }
      const adjVal = Number.isFinite(maxVal) ? Math.max(0, maxVal - mixedBaseline[ch]) : 0;

      if (adjVal > primaryHeight) {
        secondaryBase = primaryBase;
        secondaryHeight = primaryHeight;
        primaryBase = ch;
        primaryHeight = adjVal;
      } else if (adjVal > secondaryHeight) {
        secondaryBase = ch;
        secondaryHeight = adjVal;
      }
    }

    if (!anyInBounds) continue;
    evaluatedBases++;

    if (primaryHeight < minPrimaryHeight || primaryHeight <= 0 || secondaryHeight <= 0) {
      continue;
    }

    const ratio = secondaryHeight / primaryHeight;
    if (ratio >= secondaryRatioThreshold) {
      peaks.push({
        readPos: i,
        sampleIndex,
        primaryBase,
        secondaryBase,
        iupacCode: pairToIupac(primaryBase, secondaryBase),
        secondaryRatio: Math.round(ratio * 1000) / 1000,
        primaryHeight: Math.round(primaryHeight * 100) / 100,
        secondaryHeight: Math.round(secondaryHeight * 100) / 100,
        ...(phred !== undefined ? { phred } : {}),
      });
    }
  }

  // Detect sustained indel-onset trace decomposition: first mixed peak starting a
  // `indelWindowSize`-bp window with at least `indelMinPeaksInWindow` mixed peaks that
  // persists downstream (filtering out brief 5-12 bp primer-proximal dye-blobs).
  let indelOnsetPosition: number | null = null;
  for (let i = 0; i < peaks.length; i++) {
    const startPos = peaks[i].readPos;
    const windowEnd = startPos + indelWindowSize;
    let countInWindow = 0;
    for (let j = i; j < peaks.length && peaks[j].readPos < windowEnd; j++) {
      countInWindow++;
    }
    if (countInWindow < indelMinPeaksInWindow) continue;

    const remaining = evalEnd - startPos;
    if (remaining >= indelWindowSize * 2) {
      const sustainLen = Math.min(remaining, Math.max(indelWindowSize * 3, 30));
      const sustainEnd = startPos + sustainLen;
      let sustainCount = 0;
      let postWindowCount = 0;
      for (let j = i; j < peaks.length && peaks[j].readPos < sustainEnd; j++) {
        sustainCount++;
        if (peaks[j].readPos >= windowEnd) {
          postWindowCount++;
        }
      }
      const isPrimerProximal = startPos < evalStart + 20;
      const minSustainDensity = isPrimerProximal ? 0.35 : 0.3;
      const minSustainCount = Math.max(
        indelMinPeaksInWindow + 3,
        Math.ceil(sustainLen * minSustainDensity),
      );
      const minPostWindow = isPrimerProximal ? 3 : 2;
      if (sustainCount < minSustainCount || postWindowCount < minPostWindow) {
        continue;
      }

      // On long traces (>=80 bp remaining), true heterozygous indel decomposition persists
      // downstream rather than dying out after a localized 15-25 bp dye-blob patch.
      if (remaining >= 80) {
        const longSpan = Math.min(remaining, 80);
        const longEnd = startPos + longSpan;
        let longCount = 0;
        for (let j = i; j < peaks.length && peaks[j].readPos < longEnd; j++) {
          longCount++;
        }
        if (longCount / longSpan < 0.25) {
          continue;
        }
      }
    }

    indelOnsetPosition = startPos;
    break;
  }

  const mixedPeakRate =
    evaluatedBases > 0 ? Math.round((peaks.length / evaluatedBases) * 10000) / 10000 : 0;

  return {
    peaks,
    indelOnsetPosition,
    indelOnsetReadPos: indelOnsetPosition,
    mixedPeakRate,
    evaluatedBases,
  };
}

export interface SangerVerifyOptions extends AlignmentOptions {
  /** Mott error probability cutoff (default: 0.05; overridden by `trimQualityThreshold` if provided without `errorProbCutoff`). */
  errorProbCutoff?: number;
  /** Re-run Mott quality trimming on trace qualities (default: true). */
  retrimWithMott?: boolean;
  /** Minimum trimmed read length required to align (default: 15). */
  minTrimmedLength?: number;
  /** Minimum percent identity for an aligned trace to be accepted (default: 70). */
  minIdentityPercent?: number;
  /**
   * Minimum % of the verification scope covered at >= 1x depth to pass.
   * Defaults to `100` (100% of declared `targetIntervals`, or 100% of whole construct).
   * Even when explicitly overridden, verification never passes with 0 covered bases.
   */
  minCoveragePercent?: number;
  /** Optional 0-indexed half-open intervals to verify (e.g. insert or junction regions). */
  targetIntervals?: TargetInterval[];
  /**
   * Explicit verification scope (inferred as `"target_intervals"` if `targetIntervals`
   * is non-empty, otherwise `"whole_construct"`).
   */
  verificationScope?: VerificationScope;
}

export interface TraceMixedPeakCall extends MixedPeakCall {
  /** Identifier of the originating Sanger trace (sampleName or fileName). */
  traceId?: string;
}

export interface SangerVerificationReport extends VerificationReport {
  /** Per-base read coverage depth array of length `constructLength`. */
  coverageByBase: number[];
  /** Percentage of construct bases covered with >= 1 matching read and 0 called variants (0-100). */
  verifiedPercent: number;
  /** Construct-level verification status ready for `Construct.metadata.inventory.sequenceVerified`. */
  verificationStatus: VerificationStatus;
  /** Effective verification scope evaluated (`"whole_construct"` or `"target_intervals"`). */
  verificationScope: VerificationScope;
  /** Minimum coverage percentage threshold actually applied (0-100). */
  minCoveragePercentApplied: number;
  /** Coverage % across the verification scope (equals `coveragePercent` for whole construct, or exact % of declared `targetIntervals` covered >= 1x). */
  targetCoveragePercent: number;
  /** Per-interval coverage breakdown when `verificationScope === "target_intervals"`. */
  targetIntervalCoverage?: TargetIntervalCoverage[];
  /** Heterozygous / mixed-peak summary across evaluated Sanger trace(s). */
  mixedPeaks?: Omit<MixedPeakSummary, "peaks"> & { peaks: TraceMixedPeakCall[] };
  /** Per-trace mixed-peak summaries keyed by trace index order. */
  mixedPeaksByTrace?: Array<{
    fileName: string;
    sampleName?: string;
    summary: Omit<MixedPeakSummary, "peaks"> & { peaks: TraceMixedPeakCall[] };
  }>;
}

function resolveTraceTrim(
  trace: Ab1TraceData,
  errorProbCutoff: number,
  retrimWithMott: boolean,
): MottTrimResult {
  const seqLen = trace.sequence.length;
  if (retrimWithMott && trace.qualities.length > 0) {
    const res = trimByMottQuality(trace.qualities, errorProbCutoff);
    return {
      trimStart: Math.min(res.trimStart, seqLen),
      trimEnd: Math.min(res.trimEnd, seqLen),
      trimmedLength: Math.max(0, Math.min(res.trimEnd, seqLen) - Math.min(res.trimStart, seqLen)),
      meanQuality: res.meanQuality,
    };
  }

  if (
    trace.trimStart !== undefined &&
    trace.trimEnd !== undefined &&
    trace.trimEnd <= trace.trimStart
  ) {
    return { trimStart: 0, trimEnd: 0, trimmedLength: 0, meanQuality: 0 };
  }

  const start = Math.max(0, Math.min(seqLen, trace.trimStart ?? 0));
  const end =
    trace.trimEnd !== undefined
      ? Math.max(start, Math.min(seqLen, trace.trimEnd))
      : seqLen;

  let qSum = 0;
  let qCount = 0;
  for (let i = start; i < end && i < trace.qualities.length; i++) {
    qSum += trace.qualities[i];
    qCount++;
  }

  return {
    trimStart: start,
    trimEnd: end,
    trimmedLength: end - start,
    meanQuality:
      qCount > 0 ? Math.round((qSum / qCount) * 100) / 100 : trace.meanQuality,
  };
}

function variantQuality(
  trimmedQuals: number[],
  trimmedSeqLen: number,
  readPos: number,
  strand: 1 | -1,
  type: VariantCall["type"],
  len: number,
): number | undefined {
  const qLen = trimmedQuals.length;
  if (qLen === 0 || trimmedSeqLen === 0) return undefined;

  if (type === "deletion") {
    // Average quality of flanking bases around deletion site
    const leftIdx = strand === 1 ? readPos - 1 : trimmedSeqLen - readPos;
    const rightIdx = strand === 1 ? readPos : trimmedSeqLen - 1 - readPos;
    const vals: number[] = [];
    if (leftIdx >= 0 && leftIdx < qLen) vals.push(trimmedQuals[leftIdx]);
    if (rightIdx >= 0 && rightIdx < qLen) vals.push(trimmedQuals[rightIdx]);
    if (vals.length === 0) return undefined;
    return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
  }

  const count = Math.max(1, len);
  let sum = 0;
  let valid = 0;
  for (let k = 0; k < count; k++) {
    const qIdx = strand === 1 ? readPos + k : trimmedSeqLen - 1 - (readPos + k);
    if (qIdx >= 0 && qIdx < qLen) {
      sum += trimmedQuals[qIdx];
      valid++;
    }
  }
  return valid > 0 ? Math.round(sum / valid) : undefined;
}

function markCoverageSpan(
  coverageByBase: number[],
  refStart: number,
  refEnd: number,
  wrapsOrigin: boolean,
  refLen: number,
  alignedRefBases?: number,
): void {
  if (refLen === 0) return;
  if (
    (alignedRefBases !== undefined && alignedRefBases >= refLen) ||
    (wrapsOrigin && refStart === refEnd)
  ) {
    for (let p = 0; p < refLen; p++) coverageByBase[p]++;
    return;
  }
  if (!wrapsOrigin) {
    const s = Math.max(0, Math.min(refLen, refStart));
    const e = Math.max(0, Math.min(refLen, refEnd));
    for (let p = s; p < e; p++) coverageByBase[p]++;
  } else {
    for (let p = Math.max(0, refStart); p < refLen; p++) coverageByBase[p]++;
    for (let p = 0; p < Math.min(refLen, refEnd); p++) coverageByBase[p]++;
  }
}

/**
 * Verify a reference Construct against one or more Sanger `.ab1` traces.
 *
 * Performs Mott quality trimming, circular-aware auto-oriented alignment,
 * CDS variant classification (Silent / Missense / Nonsense / In-frame Indel / Frameshift),
 * per-base coverage calculation, and constructs `AlignmentRecord[]` for UI rendering.
 */
export function verifySangerTraces(
  reference: Construct,
  traces: Ab1TraceData[],
  options: SangerVerifyOptions = {},
): SangerVerificationReport {
  const verifiedAt = new Date().toISOString();
  const refLen = reference.sequence.length;
  const circular = options.circularReference ?? reference.topology === "circular";
  const errorProbCutoff =
    options.errorProbCutoff ??
    (options.trimQualityThreshold !== undefined
      ? Math.pow(10, -options.trimQualityThreshold / 10)
      : 0.05);
  const retrimWithMott = options.retrimWithMott ?? true;
  const minTrimmedLength = options.minTrimmedLength ?? 15;
  const minIdentityPercent = options.minIdentityPercent ?? 70;
  const rawMinCoverage = options.minCoveragePercent ?? 100;
  const minCoveragePercentApplied = Number.isFinite(rawMinCoverage)
    ? Math.max(0, Math.min(100, rawMinCoverage))
    : 100;
  const verificationScope: VerificationScope =
    options.verificationScope ??
    (options.targetIntervals && options.targetIntervals.length > 0
      ? "target_intervals"
      : "whole_construct");

  const refIndex = createReferenceKmerIndex(reference.sequence, circular, 11);
  const codingFeatures = indexCodingFeatures(reference);

  const coverageByBase = new Array<number>(refLen).fill(0);
  const variantPositions = new Set<number>();
  const alignments: AlignmentRecord[] = [];
  const consolidatedMap = new Map<string, { variant: VariantCall; supportCount: number; maxQuality: number }>();
  const computedTrims: MottTrimResult[] = new Array(traces.length);
  const traceIds: string[] = new Array(traces.length);
  const alignedTraceIndices = new Set<number>();

  let acceptedReads = 0;

  for (let tIdx = 0; tIdx < traces.length; tIdx++) {
    const trace = traces[tIdx];
    const readName = trace.sampleName || trace.fileName || `sanger-${tIdx + 1}`;
    const trim = resolveTraceTrim(trace, errorProbCutoff, retrimWithMott);
    computedTrims[tIdx] = trim;
    traceIds[tIdx] = readName;

    if (trim.trimmedLength < minTrimmedLength) {
      alignments.push({
        id: `aln-sanger-${tIdx + 1}`,
        readName,
        readFormat: "ab1",
        strand: 1,
        refStart: 0,
        refEnd: 0,
        wrapsOrigin: false,
        alignedLength: 0,
        identityPercent: 0,
        meanQuality: trim.meanQuality,
        variants: [],
        passed: false,
        sourceFile: trace.fileName,
        createdAt: verifiedAt,
      });
      continue;
    }

    const trimmedSeq = trace.sequence.slice(trim.trimStart, trim.trimEnd);
    const trimmedQuals = trace.qualities.slice(trim.trimStart, trim.trimEnd);

    let aln = alignPairwise(reference.sequence, trimmedSeq, {
      ...options,
      mode: options.mode ?? "semi_global",
      autoOrient: options.autoOrient ?? true,
      circularReference: circular,
      readName,
      referenceIndex: refIndex,
    });

    // On linear references, soft-clip pure read-end overhangs extending beyond [0, refLen)
    // so amplicon/gene traces slightly longer than the reference don't emit fake terminal insertions.
    let effectiveVariants = aln.variants;
    let effectiveIdentity = aln.identityPercent;
    let effectiveAlignedLen = aln.alignedRead.replace(/-/g, "").length;
    if (!circular && (options.mode ?? "semi_global") === "semi_global") {
      let clippedOverhangBp = 0;
      const filtered: VariantCall[] = [];
      for (const v of aln.variants) {
        const isLeadingOverhang =
          v.type === "insertion" && v.refPos === 0 && v.readPos === 0;
        const isTrailingOverhang =
          v.type === "insertion" &&
          v.refPos === refLen &&
          v.readPos + v.readBase.length === trimmedSeq.length;
        if (isLeadingOverhang || isTrailingOverhang) {
          clippedOverhangBp += v.readBase.length;
        } else {
          filtered.push(v);
        }
      }
      if (clippedOverhangBp > 0) {
        effectiveVariants = filtered;
        const nonOverhangDenom =
          aln.matches +
          aln.mismatches +
          aln.deletions +
          Math.max(0, aln.insertions - clippedOverhangBp);
        effectiveIdentity =
          nonOverhangDenom > 0
            ? Math.round((aln.matches / nonOverhangDenom) * 10000) / 100
            : aln.identityPercent;
        effectiveAlignedLen = Math.max(0, effectiveAlignedLen - clippedOverhangBp);
      }

      // If an overhang near a linear reference boundary (e.g. left-normalized 1-3 bp inside the edge)
      // or a large overhang caused terminal insertion artifacts or identity failure, retry with local soft-clipping.
      const hasBoundaryInsertion = effectiveVariants.some(
        (v) =>
          v.type === "insertion" &&
          ((aln.refStart === 0 && v.refPos <= 3) ||
            (aln.refEnd === refLen && v.refPos >= refLen - 3)),
      );
      if (
        options.mode === undefined &&
        (hasBoundaryInsertion ||
          ((aln.matches + aln.mismatches < minTrimmedLength ||
            effectiveIdentity < minIdentityPercent) &&
            trimmedSeq.length > refLen * 0.8))
      ) {
        const localAln = alignPairwise(reference.sequence, trimmedSeq, {
          ...options,
          mode: "local",
          autoOrient: options.autoOrient ?? true,
          circularReference: false,
          readName,
          referenceIndex: refIndex,
        });
        const localAlignedBases = localAln.matches + localAln.mismatches;
        const localClippedReadEnd =
          localAln.readStart > 0 || localAln.readEnd < trimmedSeq.length;
        const localAbutsRefEnd =
          localAln.refStart === 0 || localAln.refEnd === refLen;
        if (
          localAlignedBases >= minTrimmedLength &&
          localAln.identityPercent >= minIdentityPercent &&
          localAbutsRefEnd &&
          localClippedReadEnd &&
          localAln.matches >= aln.matches - 2 &&
          (localAln.identityPercent > effectiveIdentity ||
            localAln.variants.length < effectiveVariants.length)
        ) {
          aln = localAln;
          effectiveVariants = localAln.variants;
          effectiveIdentity = localAln.identityPercent;
          effectiveAlignedLen = localAln.alignedRead.replace(/-/g, "").length;
        }
      }
    }

    const alignedBaseCount = aln.matches + aln.mismatches;
    if (alignedBaseCount < minTrimmedLength || effectiveIdentity < minIdentityPercent) {
      alignments.push({
        id: `aln-sanger-${tIdx + 1}`,
        readName,
        readFormat: "ab1",
        strand: aln.strand,
        refStart: aln.refStart,
        refEnd: aln.refEnd,
        wrapsOrigin: aln.wrapsOrigin,
        alignedLength: alignedBaseCount,
        identityPercent: effectiveIdentity,
        meanQuality: trim.meanQuality,
        variants: [],
        passed: false,
        sourceFile: trace.fileName,
        createdAt: verifiedAt,
      });
      continue;
    }

    acceptedReads++;
    alignedTraceIndices.add(tIdx);
    const alignedRefBases = aln.matches + aln.mismatches + aln.deletions;
    markCoverageSpan(
      coverageByBase,
      aln.refStart,
      aln.refEnd,
      aln.wrapsOrigin,
      refLen,
      alignedRefBases,
    );

    // Annotate variant quality and map readPos back to raw trace coordinates
    const trimmedSeqLen = trimmedSeq.length;
    const enrichedRaw: VariantCall[] = effectiveVariants.map((v) => {
      const varLen = v.type === "insertion" ? v.readBase.length : v.refBase.length;
      const qual = variantQuality(
        trimmedQuals,
        trimmedSeqLen,
        v.readPos,
        aln.strand,
        v.type,
        varLen,
      );
      let rawReadPos: number;
      if (aln.strand === 1) {
        rawReadPos = trim.trimStart + v.readPos;
      } else if (v.type === "insertion") {
        rawReadPos = Math.max(0, trim.trimEnd - (v.readPos + v.readBase.length));
      } else {
        rawReadPos = Math.max(trim.trimStart, trim.trimEnd - 1 - v.readPos);
      }
      return {
        ...v,
        readPos: rawReadPos,
        quality: qual,
      };
    });

    // Deduplicate repeated variants on >1x circular wraps within the same trace
    const enrichedVariants: VariantCall[] = circular
      ? Array.from(
          enrichedRaw
            .reduce((acc, v) => {
              const key = `${v.refPos}:${v.refEnd}:${v.type}:${v.refBase}:${v.readBase}`;
              const prev = acc.get(key);
              if (!prev || (v.quality ?? 0) > (prev.quality ?? 0)) {
                acc.set(key, v);
              }
              return acc;
            }, new Map<string, VariantCall>())
            .values(),
        )
      : enrichedRaw;

    const classified = classifyVariants(reference, enrichedVariants, codingFeatures);

    for (const v of classified) {
      const key = `${v.refPos}:${v.refEnd}:${v.type}:${v.refBase}:${v.readBase}`;
      const existing = consolidatedMap.get(key);
      const qVal = v.quality ?? 30;
      if (!existing) {
        consolidatedMap.set(key, { variant: v, supportCount: 1, maxQuality: qVal });
      } else {
        existing.supportCount++;
        if (qVal > existing.maxQuality) {
          existing.maxQuality = qVal;
          existing.variant = v;
        }
      }
    }

    alignments.push({
      id: `aln-sanger-${tIdx + 1}`,
      readName,
      readFormat: "ab1",
      strand: aln.strand,
      refStart: aln.refStart,
      refEnd: aln.refEnd,
      wrapsOrigin: aln.wrapsOrigin,
      alignedLength: effectiveAlignedLen,
      identityPercent: effectiveIdentity,
      meanQuality: trim.meanQuality,
      variants: classified,
      passed: classified.length === 0,
      sourceFile: trace.fileName,
      createdAt: verifiedAt,
    });
  }

  // Filter out isolated low-quality sequencing errors (e.g. single Q8 read error) when
  // >= 2 traces cover the locus and clean covering read(s) confirm the reference sequence.
  const variants: VariantCall[] = [];
  for (const entry of consolidatedMap.values()) {
    const v = entry.variant;
    const covAtPos = v.refPos >= 0 && v.refPos < refLen ? coverageByBase[v.refPos] : 0;
    const isIsolatedLowQualArtifact =
      acceptedReads >= 2 &&
      covAtPos >= 2 &&
      entry.supportCount === 1 &&
      entry.maxQuality < 15;
    if (isIsolatedLowQualArtifact) continue;

    variants.push(v);
    if (v.type === "deletion") {
      const delLen =
        v.refBase.length > 0
          ? v.refBase.length
          : v.refEnd >= v.refPos
            ? v.refEnd - v.refPos
            : circular && refLen > 0
              ? refLen - v.refPos + v.refEnd
              : 1;
      for (let d = 0; d < Math.max(1, delLen); d++) {
        const p =
          circular && refLen > 0
            ? (((v.refPos + d) % refLen) + refLen) % refLen
            : v.refPos + d;
        if (p >= 0 && p < refLen) variantPositions.add(p);
      }
    } else {
      variantPositions.add(v.refPos);
    }
  }
  variants.sort((a, b) => a.refPos - b.refPos || a.id.localeCompare(b.id));
  const impactSummary = summarizeVariantImpacts(variants);
  const coverageIntervals = buildCoverageIntervals(coverageByBase);

  let coveredBases = 0;
  let verifiedBases = 0;
  for (let i = 0; i < refLen; i++) {
    if (coverageByBase[i] > 0) {
      coveredBases++;
      if (!variantPositions.has(i)) {
        verifiedBases++;
      }
    }
  }

  const coveragePercent =
    refLen > 0 ? Math.round((coveredBases / refLen) * 10000) / 100 : 0;
  const verifiedPercent =
    refLen > 0 ? Math.round((verifiedBases / refLen) * 10000) / 100 : 0;

  let targetCoveragePercent = coveragePercent;
  let targetCoveredBases = coveredBases;
  let targetTotalBases = refLen;
  let targetIntervalCoverage: TargetIntervalCoverage[] | undefined;

  if (verificationScope === "target_intervals") {
    const intervals = options.targetIntervals ?? [];
    const targetMask = new Uint8Array(refLen);
    targetIntervalCoverage = intervals.map((interval) => {
      const rawStart = Number.isFinite(interval.start) ? Math.floor(interval.start) : 0;
      const rawEnd = Number.isFinite(interval.end) ? Math.floor(interval.end) : 0;
      const clampedStart = Math.max(0, Math.min(refLen, rawStart));
      const clampedEnd = Math.max(0, Math.min(refLen, rawEnd));

      const ranges: Array<{ s: number; e: number }> =
        circular && refLen > 0 && rawStart > rawEnd && clampedEnd > 0
          ? [
              { s: clampedStart, e: refLen },
              { s: 0, e: clampedEnd },
            ]
          : [{ s: clampedStart, e: Math.max(clampedStart, clampedEnd) }];

      let intervalLen = 0;
      let intervalCovered = 0;
      const uncoveredIntervals: Array<{ start: number; end: number }> = [];

      for (const { s, e } of ranges) {
        intervalLen += e - s;
        let runStart = -1;
        for (let p = s; p < e; p++) {
          targetMask[p] = 1;
          if (coverageByBase[p] > 0) {
            intervalCovered++;
            if (runStart !== -1) {
              uncoveredIntervals.push({ start: runStart, end: p });
              runStart = -1;
            }
          } else if (runStart === -1) {
            runStart = p;
          }
        }
        if (runStart !== -1) {
          uncoveredIntervals.push({ start: runStart, end: e });
        }
      }

      const intervalCovPct =
        intervalLen > 0 ? Math.round((intervalCovered / intervalLen) * 10000) / 100 : 0;

      return {
        start: clampedStart,
        end: circular && rawStart > rawEnd && clampedEnd > 0 ? clampedEnd : Math.max(clampedStart, clampedEnd),
        ...(interval.label !== undefined ? { label: interval.label } : {}),
        coveredBases: intervalCovered,
        length: intervalLen,
        coveragePercent: intervalCovPct,
        uncoveredIntervals,
      };
    });

    targetTotalBases = 0;
    targetCoveredBases = 0;
    for (let p = 0; p < refLen; p++) {
      if (targetMask[p] === 1) {
        targetTotalBases++;
        if (coverageByBase[p] > 0) {
          targetCoveredBases++;
        }
      }
    }
    targetCoveragePercent =
      targetTotalBases > 0
        ? Math.round((targetCoveredBases / targetTotalBases) * 10000) / 100
        : 0;
  }

  const mixedPeaksByTrace = traces.map((trace, tIdx) => {
    const trim = computedTrims[tIdx];
    const traceId = traceIds[tIdx] || trace.sampleName || trace.fileName || `sanger-${tIdx + 1}`;
    const rawSummary = detectMixedPeaks(trace, {
      trimStart: trim?.trimStart ?? trace.trimStart,
      trimEnd: trim?.trimEnd ?? trace.trimEnd,
    });
    const taggedPeaks: TraceMixedPeakCall[] = rawSummary.peaks.map((p) => ({
      ...p,
      traceId,
    }));
    return {
      fileName: trace.fileName,
      ...(trace.sampleName ? { sampleName: trace.sampleName } : {}),
      summary: {
        ...rawSummary,
        peaks: taggedPeaks,
      },
    };
  });

  const combinedPeaks: TraceMixedPeakCall[] = [];
  let earliestIndelOnset: number | null = null;
  let totalEvaluatedBases = 0;
  let hasSevereMixedPeaks = false;
  let hasIsolatedHighRatioHetSnp = false;
  let isolatedHetSnpCount = 0;
  let alignedIndelOnset: number | null = null;
  let maxAlignedMixedRate = 0;

  for (let tIdx = 0; tIdx < mixedPeaksByTrace.length; tIdx++) {
    const entry = mixedPeaksByTrace[tIdx];
    totalEvaluatedBases += entry.summary.evaluatedBases;
    for (const p of entry.summary.peaks) {
      combinedPeaks.push(p);
    }
    if (
      entry.summary.indelOnsetPosition !== null &&
      (earliestIndelOnset === null || entry.summary.indelOnsetPosition < earliestIndelOnset)
    ) {
      earliestIndelOnset = entry.summary.indelOnsetPosition;
    }
    if (alignedTraceIndices.has(tIdx)) {
      const trim = computedTrims[tIdx];
      const trace = traces[tIdx];
      const tStart = trim?.trimStart ?? trace.trimStart;
      const tEnd = trim?.trimEnd ?? trace.trimEnd;
      // Flag isolated high-ratio heterozygous SNP double peaks (secondaryRatio >= 0.50 at high Phred Q >= 30
      // in the well-trimmed interior, excluding primer-proximal dye shoulders)
      const highConfHetPeaks = entry.summary.peaks.filter((p) => {
        const q = trace.qualities[p.readPos] ?? 0;
        const inInterior = p.readPos >= tStart + 10 && p.readPos < tEnd - 10;
        return p.secondaryRatio >= 0.5 && q >= 30 && inInterior;
      });
      const traceHasSevereMixed =
        entry.summary.indelOnsetPosition !== null ||
        entry.summary.mixedPeakRate >= 0.15 ||
        highConfHetPeaks.length > 0;
      if (highConfHetPeaks.length > 0) {
        hasIsolatedHighRatioHetSnp = true;
        isolatedHetSnpCount += highConfHetPeaks.length;
      }
      if (traceHasSevereMixed) {
        hasSevereMixedPeaks = true;
        if (alignments[tIdx]) {
          alignments[tIdx].passed = false;
        }
      }
      if (
        entry.summary.indelOnsetPosition !== null &&
        (alignedIndelOnset === null || entry.summary.indelOnsetPosition < alignedIndelOnset)
      ) {
        alignedIndelOnset = entry.summary.indelOnsetPosition;
      }
      if (entry.summary.mixedPeakRate > maxAlignedMixedRate) {
        maxAlignedMixedRate = entry.summary.mixedPeakRate;
      }
    }
  }

  const mixedPeaks: Omit<MixedPeakSummary, "peaks"> & { peaks: TraceMixedPeakCall[] } =
    mixedPeaksByTrace.length === 1
      ? mixedPeaksByTrace[0].summary
      : {
          peaks: combinedPeaks,
          indelOnsetPosition: earliestIndelOnset,
          indelOnsetReadPos: earliestIndelOnset,
          mixedPeakRate:
            totalEvaluatedBases > 0
              ? Math.round((combinedPeaks.length / totalEvaluatedBases) * 10000) / 10000
              : 0,
          evaluatedBases: totalEvaluatedBases,
        };

  let status: VerificationReport["status"];
  let verificationStatus: VerificationStatus;
  let passed: boolean;

  if (acceptedReads === 0 || coveredBases === 0 || targetCoveredBases === 0) {
    status = "insufficient_coverage";
    verificationStatus = "insufficient_coverage";
    passed = false;
  } else if (variants.length > 0 || hasSevereMixedPeaks) {
    status = "mismatches";
    verificationStatus = "mismatches";
    passed = false;
  } else if (targetCoveragePercent < minCoveragePercentApplied) {
    status = "insufficient_coverage";
    verificationStatus = "insufficient_coverage";
    passed = false;
  } else {
    status = "verified";
    verificationStatus = "verified";
    passed = true;
  }

  let summary: string;
  if (status === "verified") {
    summary =
      verificationScope === "target_intervals"
        ? `100% identity across target intervals (${targetCoveredBases.toLocaleString()}/${targetTotalBases.toLocaleString()} bp, ${targetCoveragePercent}% target cov; ${coveragePercent}% whole construct; ${acceptedReads}/${traces.length} traces passed)`
        : `100% identity across ${coveredBases.toLocaleString()} bp (${coveragePercent}% of ${refLen.toLocaleString()} bp; ${acceptedReads}/${traces.length} traces passed)`;
  } else if (status === "mismatches") {
    if (hasSevereMixedPeaks) {
      const mixedNote =
        alignedIndelOnset !== null
          ? `heterozygous indel decomposition detected (indel onset at pos ${alignedIndelOnset}, ${(maxAlignedMixedRate * 100).toFixed(1)}% mixed peaks)`
          : maxAlignedMixedRate >= 0.15
            ? `elevated mixed peaks detected (${(maxAlignedMixedRate * 100).toFixed(1)}% mixed peak rate)`
            : `${isolatedHetSnpCount} high-ratio heterozygous SNP double peak${isolatedHetSnpCount === 1 ? "" : "s"} detected`;
      summary =
        variants.length > 0
          ? `${variants.length} variant${variants.length === 1 ? "" : "s"} detected and ${mixedNote} across ${coveredBases.toLocaleString()} bp (${acceptedReads}/${traces.length} traces aligned)`
          : `Mixed peaks / ${mixedNote} across ${coveredBases.toLocaleString()} bp (${acceptedReads}/${traces.length} traces aligned)`;
    } else {
      summary = `${variants.length} variant${variants.length === 1 ? "" : "s"} detected across ${coveredBases.toLocaleString()} bp (${acceptedReads}/${traces.length} traces aligned)`;
    }
  } else {
    summary =
      verificationScope === "target_intervals"
        ? `Insufficient target interval coverage (${targetCoveragePercent}% < ${minCoveragePercentApplied}% required across ${targetIntervalCoverage?.length ?? 0} interval(s); ${acceptedReads}/${traces.length} traces aligned)`
        : `Insufficient coverage (${coveragePercent}% < ${minCoveragePercentApplied}% required, ${acceptedReads}/${traces.length} traces aligned)`;
  }

  return {
    constructId: reference.id,
    constructName: reference.name,
    constructLength: refLen,
    verifiedAt,
    passed,
    status,
    verificationStatus,
    verificationScope,
    minCoveragePercentApplied,
    targetCoveragePercent,
    ...(targetIntervalCoverage !== undefined ? { targetIntervalCoverage } : {}),
    coveragePercent,
    verifiedPercent,
    coverageByBase,
    coverageIntervals,
    alignments,
    variants,
    impactSummary,
    summary,
    mixedPeaks,
    mixedPeaksByTrace,
  };
}
