/**
 * Diagnostic Restriction Digest Recommender (`@pstash/bio-core`).
 *
 * Ranks candidate 1-enzyme and 2-enzyme diagnostic restriction digests by:
 * 1. Semi-log agarose gel fragment resolution (`log10` band-spacing ratio, Ferguson relative
 *    migration separation, unresolved doublet avoidance, and visible mass/size window compliance)
 * 2. Reaction practicality (single-tube NEB buffer & temperature compatibility, star-activity cautions)
 * 3. Optional variant / empty-vector / insert-orientation discrimination (comparing expected
 *    fragment ladders against either an explicit `comparisonConstruct` or the synthesized
 *    reverse-complemented inverted-insert construct across `insertRange`).
 */

import { REBASE_ENZYMES } from "@pstash/bio-data";
import type { Construct, MethylationState } from "../types/construct";
import type { RestrictionEnzyme } from "../types/enzymes";
import { reverseComplement } from "../sequence/iupac";
import { checkDoubleDigestCompatibility } from "./buffer-compat";
import { findRestrictionSites, resolveEnzymes, simulateDigest } from "./digest";
import { computeGelMigration } from "./gel";

export type DiagnosticConstructInput = Pick<Construct, "sequence" | "topology"> & {
  name?: string;
  moleculeType?: Construct["moleculeType"];
  metadata?: { methylation?: MethylationState };
};

export interface DiagnosticInsertRange {
  /** 0-indexed start coordinate of the cloned insert on `construct` (inclusive). */
  start: number;
  /** 0-indexed end coordinate of the cloned insert on `construct` (exclusive; may wrap origin on circular plasmids when `start > end`). */
  end: number;
}

export interface DiagnosticDigestOptions {
  /** Optional variant / parental backbone construct to discriminate against on the same gel. */
  comparisonConstruct?: DiagnosticConstructInput;
  /**
   * Optional `[start, end)` coordinate range of a cloned insert. When provided (and
   * `comparisonConstruct` is omitted), automatically synthesizes the inverted-insert
   * orientation construct so digests that distinguish forward vs reverse orientation rank highest.
   */
  insertRange?: DiagnosticInsertRange;
  /** Optional explicit candidate enzyme names (defaults to commercial >=6-bp cutters in `REBASE_ENZYMES`). */
  enzymeNames?: readonly string[];
  /** Optional custom enzyme database overriding `REBASE_ENZYMES`. */
  enzymes?: readonly RestrictionEnzyme[];
  /** Minimum recognition site length when scanning the default database (default: 6). */
  minRecognitionLength?: number;
  /** Maximum enzymes per reaction: `1` (single digests only) or `2` (1- and 2-enzyme digests, default: 2). */
  maxEnzymesPerDigest?: 1 | 2;
  /** Minimum desired fragment count on the target construct (default: 2). */
  minBands?: number;
  /** Maximum desired fragment count on the target construct (default: 6). */
  maxBands?: number;
  /** Minimum cleanly visible band size on standard agarose gels in bp (default: 150). */
  minResolvableBp?: number;
  /** Maximum cleanly resolved linear band size on standard agarose gels in bp (default: 15000). */
  maxResolvableBp?: number;
  /** Minimum `log10(L_i / L_{i+1})` ratio between adjacent bands to consider them cleanly resolved (default: 0.075, ~18.9% size gap). */
  minLog10Spacing?: number;
  /** Require 2-enzyme digests to share a single-tube compatible buffer and temperature (default: true). */
  requireSingleTubeBuffer?: boolean;
  /** Maximum active single-enzyme candidates carried into 2-enzyme pairwise evaluation (default: 36). */
  maxPairwiseCandidates?: number;
  /** Maximum ranked recommendations returned (default: 10). */
  maxRecommendations?: number;
  /** Reference agarose percentage used for Ferguson mobility spacing metrics (default: auto-selected or 1.0). */
  agarosePercent?: number;
}

export interface DiagnosticComparisonMetrics {
  mode: "comparison_construct" | "insert_orientation";
  comparisonName: string;
  comparisonFragmentSizesBp: number[];
  /** True when at least one resolvable band shifts by `>= minLog10Spacing` (or band count differs cleanly). */
  discriminates: boolean;
  /** Symmetric Hausdorff shift in `log10(bp)` space between the two fragment ladders. */
  maxBandShiftLog10: number;
  /** Largest absolute fragment size difference (bp) between nearest-matched bands. */
  maxBandShiftBp: number;
}

export interface DiagnosticDigestRecommendation {
  rank: number;
  enzymes: string[];
  enzymeCount: 1 | 2;
  fragmentCount: number;
  /** Expected fragment sizes sorted descending (bp). */
  fragmentSizesBp: number[];
  /** Minimum `log10(L_k / L_{k+1})` spacing across adjacent bands (`Infinity` or span for 1 band). */
  minAdjacentLog10Ratio: number;
  /** Mean `log10(L_k / L_{k+1})` spacing across adjacent bands. */
  meanAdjacentLog10Ratio: number;
  /** Minimum Ferguson relative-migration separation across adjacent bands at `recommendedAgarosePercent`. */
  minMigrationDelta: number;
  /** Number of adjacent band pairs closer than `minLog10Spacing`. */
  unresolvedDoubletCount: number;
  /** Number of bands outside `[minResolvableBp, maxResolvableBp]`. */
  outOfWindowBandCount: number;
  recommendedAgarosePercent: number;
  bufferCompatibility: {
    compatible: boolean;
    recommendedBuffer: string;
    incubationTempC: number | null;
    sequentialRequired: boolean;
    starProneEnzymes: string[];
  };
  comparison?: DiagnosticComparisonMetrics;
  /** Composite diagnostic quality score in `[0, 100]`. */
  score: number;
  rationale: string;
  warnings: string[];
}

export interface DiagnosticDigestReport {
  constructName: string;
  constructLengthBp: number;
  topology: Construct["topology"];
  evaluatedSingleEnzymes: number;
  evaluatedCombinations: number;
  comparisonMode: "none" | "comparison_construct" | "insert_orientation";
  recommendations: DiagnosticDigestRecommendation[];
}

function roundMetric(val: number, digits = 4): number {
  if (!Number.isFinite(val)) return 0;
  const f = Math.pow(10, digits);
  return Math.round(val * f) / f;
}

function buildInvertedInsertConstruct(
  construct: DiagnosticConstructInput,
  range: DiagnosticInsertRange,
): DiagnosticConstructInput {
  const seq = construct.sequence.replace(/\s+/g, "").toUpperCase();
  const len = seq.length;
  const { start, end } = range;
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < 0 ||
    start > len ||
    end > len ||
    start === end
  ) {
    throw new RangeError(
      `Invalid insertRange [${String(start)}, ${String(end)}) for construct of length ${len} bp`,
    );
  }
  if (start < end) {
    const insertSeq = seq.slice(start, end);
    const inverted = reverseComplement(insertSeq, false);
    return {
      ...construct,
      name: `${construct.name ?? "Construct"} (reverse insert)`,
      sequence: seq.slice(0, start) + inverted + seq.slice(end),
    };
  }
  if (construct.topology !== "circular") {
    throw new RangeError(
      `Origin-wrapping insertRange [${start}, ${end}) is only valid on circular constructs`,
    );
  }
  const tailLen = len - start;
  const wrappedInsert = seq.slice(start) + seq.slice(0, end);
  const inverted = reverseComplement(wrappedInsert, false);
  const newTail = inverted.slice(0, tailLen);
  const newHead = inverted.slice(tailLen);
  return {
    ...construct,
    name: `${construct.name ?? "Construct"} (reverse insert)`,
    sequence: newHead + seq.slice(end, start) + newTail,
  };
}

function pickRecommendedAgarosePercent(
  sizesDesc: readonly number[],
  explicitAgarose?: number,
): number {
  if (explicitAgarose !== undefined && Number.isFinite(explicitAgarose)) {
    return Math.max(0.5, Math.min(3.0, explicitAgarose));
  }
  if (sizesDesc.length === 0) return 1.0;
  const minBp = sizesDesc[sizesDesc.length - 1];
  const maxBp = sizesDesc[0];
  if (minBp < 400 && maxBp <= 4000) return 1.5;
  if (minBp < 250) return 2.0;
  if (maxBp > 10000 && minBp >= 1000) return 0.7;
  return 1.0;
}

function computeLadderComparison(
  sizesA: readonly number[],
  sizesB: readonly number[],
  minLog10Spacing: number,
  mode: "comparison_construct" | "insert_orientation",
  comparisonName: string,
  minResolvableBp: number,
  maxResolvableBp: number,
  topology: Construct["topology"],
  cutsA?: number,
  cutsB?: number,
): DiagnosticComparisonMetrics {
  const nearestShift = (src: readonly number[], dst: readonly number[]) => {
    let maxLog = 0;
    let maxBp = 0;
    for (const a of src) {
      let bestLog = Number.POSITIVE_INFINITY;
      let bestBp = Number.POSITIVE_INFINITY;
      for (const b of dst) {
        const dLog = Math.abs(Math.log10(Math.max(1, a) / Math.max(1, b)));
        const dBp = Math.abs(a - b);
        if (dLog < bestLog) {
          bestLog = dLog;
          bestBp = dBp;
        }
      }
      if (Number.isFinite(bestLog) && bestLog > maxLog) {
        maxLog = bestLog;
        maxBp = bestBp;
      }
    }
    return { maxLog, maxBp };
  };

  // P1-PS-1: Only compare agarose-resolvable visible bands so invisible <50 bp stubs
  // cannot falsely inflate Hausdorff shift or score as discriminating.
  const isResolvable = (bp: number) => bp >= minResolvableBp && bp <= maxResolvableBp;
  const visA = sizesA.filter(isResolvable);
  const visB = sizesB.filter(isResolvable);

  // On circular plasmids, 0 cuts (supercoiled uncut) vs >=1 cut (linearized/fragmented)
  // migrates distinctly on agarose even when a single cut yields a [L] fragment identical in bp to uncut [L].
  const circularUncutVsCut =
    topology === "circular" &&
    cutsA !== undefined &&
    cutsB !== undefined &&
    (cutsA === 0) !== (cutsB === 0);

  let rawMaxLog = 0;
  let rawMaxBp = 0;
  if (visA.length > 0 && visB.length > 0) {
    const ab = nearestShift(visA, visB);
    const ba = nearestShift(visB, visA);
    rawMaxLog = Math.max(ab.maxLog, ba.maxLog);
    rawMaxBp = Math.max(ab.maxBp, ba.maxBp);
  } else if (visA.length !== visB.length) {
    rawMaxLog = 1.0;
    rawMaxBp = Math.max(...visA, ...visB, 0);
  }

  let maxBandShiftLog10 = roundMetric(rawMaxLog, 4);
  let maxBandShiftBp = Math.round(rawMaxBp);
  if (circularUncutVsCut) {
    // Supercoiled circular DNA migrates ~0.65-0.75x apparent linear size (~0.15 log10 shift)
    maxBandShiftLog10 = Math.max(
      maxBandShiftLog10,
      roundMetric(Math.max(0.15, minLog10Spacing * 2), 4),
    );
    const refLen = Math.max(sizesA[0] ?? 0, sizesB[0] ?? 0);
    maxBandShiftBp = Math.max(maxBandShiftBp, Math.round(refLen * 0.3));
  }

  const discriminates =
    circularUncutVsCut ||
    maxBandShiftLog10 >= minLog10Spacing ||
    (visA.length !== visB.length && maxBandShiftLog10 >= minLog10Spacing * 0.6);

  return {
    mode,
    comparisonName,
    comparisonFragmentSizesBp: [...sizesB],
    discriminates,
    maxBandShiftLog10,
    maxBandShiftBp,
  };
}

/**
 * Recommend ranked 1-enzyme and 2-enzyme diagnostic restriction digests for agarose gel verification.
 */
export function recommendDiagnosticDigests(
  construct: DiagnosticConstructInput,
  options: DiagnosticDigestOptions = {},
): DiagnosticDigestReport {
  if (construct.moleculeType === "protein") {
    throw new TypeError("recommendDiagnosticDigests requires a DNA construct (received protein)");
  }
  const cleanSeq = construct.sequence.replace(/\s+/g, "").toUpperCase();
  const seqLen = cleanSeq.length;
  if (seqLen === 0) {
    return {
      constructName: construct.name ?? "Construct",
      constructLengthBp: 0,
      topology: construct.topology,
      evaluatedSingleEnzymes: 0,
      evaluatedCombinations: 0,
      comparisonMode: "none",
      recommendations: [],
    };
  }

  const rawMinBands = options.minBands ?? 2;
  const rawMaxBands = options.maxBands ?? 6;
  if (!Number.isInteger(rawMinBands) || rawMinBands < 1) {
    throw new RangeError("minBands must be a finite positive integer");
  }
  if (!Number.isInteger(rawMaxBands) || rawMaxBands < rawMinBands) {
    throw new RangeError("maxBands must be a finite integer >= minBands");
  }
  const minBands = rawMinBands;
  const maxBands = rawMaxBands;
  const minResolvableBp = options.minResolvableBp ?? 150;
  const maxResolvableBp = options.maxResolvableBp ?? 15000;
  if (
    !Number.isFinite(minResolvableBp) ||
    !Number.isFinite(maxResolvableBp) ||
    minResolvableBp <= 0 ||
    maxResolvableBp <= minResolvableBp
  ) {
    throw new RangeError("minResolvableBp and maxResolvableBp must satisfy 0 < minResolvableBp < maxResolvableBp");
  }
  const minLog10Spacing = options.minLog10Spacing ?? 0.075;
  if (!Number.isFinite(minLog10Spacing) || minLog10Spacing <= 0 || minLog10Spacing > 1) {
    throw new RangeError("minLog10Spacing must be a finite number in (0, 1]");
  }
  const rawMaxEnzymes = options.maxEnzymesPerDigest ?? 2;
  if (rawMaxEnzymes !== 1 && rawMaxEnzymes !== 2) {
    throw new RangeError("maxEnzymesPerDigest must be 1 or 2");
  }
  const maxEnzymesPerDigest: 1 | 2 = rawMaxEnzymes;
  const requireSingleTubeBuffer = options.requireSingleTubeBuffer ?? true;
  const rawMaxPairwise = options.maxPairwiseCandidates ?? 36;
  if (!Number.isInteger(rawMaxPairwise) || rawMaxPairwise < 1) {
    throw new RangeError("maxPairwiseCandidates must be a finite positive integer");
  }
  const maxPairwiseCandidates = Math.max(4, Math.min(80, rawMaxPairwise));
  const rawMaxRecommendations = options.maxRecommendations ?? 10;
  if (!Number.isInteger(rawMaxRecommendations) || rawMaxRecommendations < 1) {
    throw new RangeError("maxRecommendations must be a finite positive integer");
  }
  const maxRecommendations = Math.max(1, Math.min(50, rawMaxRecommendations));
  const rawMinRecLen = options.minRecognitionLength ?? 6;
  if (!Number.isInteger(rawMinRecLen) || rawMinRecLen < 4) {
    throw new RangeError("minRecognitionLength must be a finite integer >= 4");
  }
  const minRecLen = rawMinRecLen;

  let comparisonTarget: DiagnosticConstructInput | undefined = options.comparisonConstruct;
  let comparisonMode: "none" | "comparison_construct" | "insert_orientation" =
    options.comparisonConstruct ? "comparison_construct" : "none";
  if (!comparisonTarget && options.insertRange) {
    comparisonTarget = buildInvertedInsertConstruct(construct, options.insertRange);
    comparisonMode = "insert_orientation";
  }

  let pool: RestrictionEnzyme[];
  if (options.enzymeNames && options.enzymeNames.length > 0) {
    pool = resolveEnzymes(options.enzymeNames, options.enzymes).filter(
      (e) => e.enzymeClass !== "Nicking" && e.nickingStrand === undefined,
    );
  } else {
    const rawPool = options.enzymes ?? (REBASE_ENZYMES as readonly RestrictionEnzyme[]);
    const seenRecognition = new Set<string>();
    pool = [];
    for (const enz of rawPool) {
      if (enz.enzymeClass === "Nicking" || enz.nickingStrand !== undefined) continue;
      const cleanBases = enz.recognitionSeq.replace(/N/gi, "");
      if (cleanBases.length < minRecLen) continue;
      // Deduplicate exact cleavage isoschizomers in default scan to avoid flooding top results with identical bands
      const sigKey = `${enz.recognitionSeq.toUpperCase()}:${enz.topCutOffset}:${enz.bottomCutOffset}:${enz.upstreamTopCutOffset ?? ""}`;
      if (seenRecognition.has(sigKey)) continue;
      seenRecognition.add(sigKey);
      pool.push(enz);
    }
  }

  if (pool.length === 0) {
    return {
      constructName: construct.name ?? "Construct",
      constructLengthBp: seqLen,
      topology: construct.topology,
      evaluatedSingleEnzymes: 0,
      evaluatedCombinations: 0,
      comparisonMode,
      recommendations: [],
    };
  }

  // Fast single-pass restriction site scan across `construct` (and `comparisonTarget` if provided)
  const targetSites = findRestrictionSites(construct, {
    enzymes: pool,
    includeBlocked: false,
    includeNicking: false,
  });
  const cutsByEnzyme = new Map<string, number>();
  for (const s of targetSites) {
    cutsByEnzyme.set(s.enzymeName, (cutsByEnzyme.get(s.enzymeName) ?? 0) + 1);
  }

  const compCutsByEnzyme = new Map<string, number>();
  if (comparisonTarget) {
    const compSites = findRestrictionSites(comparisonTarget, {
      enzymes: pool,
      includeBlocked: false,
      includeNicking: false,
    });
    for (const s of compSites) {
      compCutsByEnzyme.set(s.enzymeName, (compCutsByEnzyme.get(s.enzymeName) ?? 0) + 1);
    }
  }

  // Keep enzymes that cleave at least `construct` or `comparisonTarget` within manageable cut counts
  const maxUsefulCuts = maxBands + 2;
  const activeEnzymes = pool.filter((e) => {
    const c1 = cutsByEnzyme.get(e.name) ?? 0;
    const c2 = compCutsByEnzyme.get(e.name) ?? 0;
    return (c1 > 0 || c2 > 0) && c1 <= maxUsefulCuts && c2 <= maxUsefulCuts + 2;
  });

  const candidates: Array<Omit<DiagnosticDigestRecommendation, "rank">> = [];
  let evaluatedCombinations = 0;

  const evaluateCombination = (enzymeSet: readonly string[]) => {
    evaluatedCombinations++;
    const compat = checkDoubleDigestCompatibility(enzymeSet, options.enzymes);
    if (enzymeSet.length > 1 && requireSingleTubeBuffer && (!compat.compatible || compat.sequentialRequired)) {
      return;
    }

    const frags = simulateDigest(construct, enzymeSet, { enzymes: options.enzymes });
    const sizesDesc = frags.map((f) => f.length).sort((a, b) => b - a);
    const bandCount = sizesDesc.length;

    // Require construct to either satisfy [minBands, maxBands] OR be uncut while comparisonConstruct IS cut
    if (bandCount < minBands || bandCount > maxBands) {
      if (!(comparisonTarget && bandCount === 1 && minBands <= 2)) {
        return;
      }
    }
    // Single cut on circular plasmid only linearizes (1 band = full length) — only diagnostic when comparing vs uncut/multi-cut
    if (!comparisonTarget && bandCount < minBands) {
      return;
    }

    const recommendedAgarose = pickRecommendedAgarosePercent(sizesDesc, options.agarosePercent);
    let minAdjLog10 = bandCount >= 2 ? Number.POSITIVE_INFINITY : 1.0;
    let sumAdjLog10 = 0;
    let unresolvedDoublets = 0;
    let minMigDelta = bandCount >= 2 ? Number.POSITIVE_INFINITY : 1.0;
    const logRatios: number[] = [];

    for (let i = 0; i + 1 < bandCount; i++) {
      const hi = Math.max(1, sizesDesc[i]);
      const lo = Math.max(1, sizesDesc[i + 1]);
      const lr = Math.log10(hi / lo);
      logRatios.push(lr);
      if (lr < minAdjLog10) minAdjLog10 = lr;
      sumAdjLog10 += lr;
      if (lr < minLog10Spacing) unresolvedDoublets++;

      const mHi = computeGelMigration(hi, recommendedAgarose);
      const mLo = computeGelMigration(lo, recommendedAgarose);
      const dm = Math.abs(mLo - mHi);
      if (dm < minMigDelta) minMigDelta = dm;
    }

    const meanAdjLog10 = bandCount >= 2 ? sumAdjLog10 / (bandCount - 1) : 0;
    let outOfWindow = 0;
    let tinyInvisible = 0;
    for (const sz of sizesDesc) {
      if (sz < minResolvableBp) {
        outOfWindow++;
        if (sz < 80) tinyInvisible++;
      } else if (sz > maxResolvableBp) {
        outOfWindow++;
      }
    }

    // Evenness of log10 intervals (low CV across logRatios means crisp ladder-like band spacing)
    let evennessBonus = 0;
    if (logRatios.length >= 2 && meanAdjLog10 > 0) {
      const variance =
        logRatios.reduce((acc, r) => acc + (r - meanAdjLog10) ** 2, 0) / logRatios.length;
      const cv = Math.sqrt(variance) / meanAdjLog10;
      evennessBonus = Math.max(0, 8 * (1 - Math.min(1.2, cv) / 1.2));
    } else if (logRatios.length === 1) {
      // 2-band digest: ideal spacing is ~0.18 - 0.55 log10 units (~1.5x to 3.5x size ratio)
      const r = logRatios[0];
      evennessBonus = r >= 0.15 && r <= 0.65 ? 8 : r >= minLog10Spacing ? 4 : 0;
    }

    let comparison: DiagnosticComparisonMetrics | undefined;
    if (comparisonTarget && comparisonMode !== "none") {
      const compFrags = simulateDigest(comparisonTarget, enzymeSet, { enzymes: options.enzymes });
      const compSizes = compFrags.map((f) => f.length).sort((a, b) => b - a);
      const cutsA = enzymeSet.reduce((sum, name) => sum + (cutsByEnzyme.get(name) ?? 0), 0);
      const cutsB = enzymeSet.reduce((sum, name) => sum + (compCutsByEnzyme.get(name) ?? 0), 0);
      comparison = computeLadderComparison(
        sizesDesc,
        compSizes,
        minLog10Spacing,
        comparisonMode,
        comparisonTarget.name ?? "Comparison",
        minResolvableBp,
        maxResolvableBp,
        construct.topology,
        cutsA,
        cutsB,
      );
    }

    // Score assembly in [0, 100]
    // 1. Resolution base (0..48): saturates smoothly as minAdjLog10 exceeds 2.5 * minLog10Spacing
    const spacingRatio = bandCount >= 2 ? minAdjLog10 / minLog10Spacing : 0.4;
    const spacingScore = Math.min(40, 26 * Math.min(1, spacingRatio) + 14 * Math.min(1, Math.max(0, spacingRatio - 1) / 1.8));
    const migScore = bandCount >= 2 ? Math.min(10, (minMigDelta / 0.06) * 10) : 2;

    // 2. Band-count ergonomic sweet spot (2-4 crisp bands ideal for quick bench readout)
    const idealBandsBonus = bandCount >= 2 && bandCount <= 4 ? 12 : bandCount === 5 ? 9 : bandCount === 6 ? 6 : 2;

    // 3. Reaction simplicity & buffer quality
    const singleEnzymeBonus = enzymeSet.length === 1 ? 5 : 0;
    const cutSmartBonus = compat.recommendedBuffer === "rCutSmart" ? 4 : compat.compatible ? 2 : -15;
    const starProneList = compat.enzymeNotes.filter((n) => n.starProne).map((n) => n.name);
    const starPenalty = starProneList.length * 1.5;

    // 4. Penalties for doublets & out-of-window fragments
    const doubletPenalty = unresolvedDoublets * 22;
    const windowPenalty = outOfWindow * 12 + tinyInvisible * 8;

    // 5. Comparison / insert-orientation discrimination component
    let compDelta = 0;
    if (comparison) {
      if (!comparison.discriminates) {
        compDelta = -45; // Non-discriminating digest cannot tell forward vs reverse or WT vs clone!
      } else {
        compDelta = Math.min(24, 12 + (comparison.maxBandShiftLog10 / Math.max(minLog10Spacing, 0.05)) * 4);
      }
    }

    const rawScore =
      15 +
      spacingScore +
      migScore +
      evennessBonus +
      idealBandsBonus +
      singleEnzymeBonus +
      cutSmartBonus -
      starPenalty -
      doubletPenalty -
      windowPenalty +
      compDelta;
    const score = roundMetric(Math.max(0, Math.min(100, rawScore)), 1);

    const warnings: string[] = [];
    if (unresolvedDoublets > 0) {
      warnings.push(
        `${unresolvedDoublets} adjacent band pair(s) differ by <${Math.round((Math.pow(10, minLog10Spacing) - 1) * 100)}% and may co-migrate as a doublet`,
      );
    }
    if (outOfWindow > 0) {
      warnings.push(
        `${outOfWindow} fragment(s) fall outside [${minResolvableBp}, ${maxResolvableBp}] bp window`,
      );
    }
    if (!compat.compatible || compat.sequentialRequired) {
      warnings.push("Requires sequential digestion or buffer exchange");
    }
    for (const sw of compat.starActivityWarnings) {
      warnings.push(sw);
    }
    if (comparison && !comparison.discriminates) {
      warnings.push(
        `Does NOT cleanly distinguish ${construct.name ?? "target"} from ${comparison.comparisonName}`,
      );
    }

    const bandSummary = sizesDesc.map((b) => `${b} bp`).join(", ");
    const compSummary = comparison
      ? comparison.discriminates
        ? `; discriminates ${comparison.comparisonName} (${comparison.comparisonFragmentSizesBp.map((b) => `${b} bp`).join(", ")}, Δmax=${comparison.maxBandShiftBp} bp)`
        : `; identical/indistinguishable vs ${comparison.comparisonName}`
      : "";
    const rationale = `${enzymeSet.join(" + ")} in ${compat.recommendedBuffer} (${compat.incubationTempC ?? 37}°C) yields ${bandCount} band(s) [${bandSummary}] on ${recommendedAgarose}% agarose (min log10 gap ${roundMetric(minAdjLog10, 3)}${compSummary}).`;

    candidates.push({
      enzymes: [...enzymeSet],
      enzymeCount: enzymeSet.length as 1 | 2,
      fragmentCount: bandCount,
      fragmentSizesBp: sizesDesc,
      minAdjacentLog10Ratio: roundMetric(minAdjLog10, 4),
      meanAdjacentLog10Ratio: roundMetric(meanAdjLog10, 4),
      minMigrationDelta: roundMetric(minMigDelta, 4),
      unresolvedDoubletCount: unresolvedDoublets,
      outOfWindowBandCount: outOfWindow,
      recommendedAgarosePercent: recommendedAgarose,
      bufferCompatibility: {
        compatible: compat.compatible,
        recommendedBuffer: compat.recommendedBuffer,
        incubationTempC: compat.incubationTempC,
        sequentialRequired: compat.sequentialRequired,
        starProneEnzymes: starProneList,
      },
      ...(comparison ? { comparison } : {}),
      score,
      rationale,
      warnings,
    });
  };

  // 1. Evaluate all single-enzyme digests
  for (const enz of activeEnzymes) {
    evaluateCombination([enz.name]);
  }

  // 2. Evaluate 2-enzyme double digests across top single/unique cutters
  if (maxEnzymesPerDigest === 2 && activeEnzymes.length >= 2) {
    // Prioritize 1-3 cut enzymes (especially rCutSmart cutters and asymmetric insert/vector cutters)
    const pairPool = [...activeEnzymes]
      .filter((e) => {
        const c1 = cutsByEnzyme.get(e.name) ?? 0;
        const c2 = compCutsByEnzyme.get(e.name) ?? 0;
        return c1 <= Math.max(3, maxBands - 1) && c2 <= Math.max(4, maxBands);
      })
      .sort((a, b) => {
        const ca = cutsByEnzyme.get(a.name) ?? 0;
        const cb = cutsByEnzyme.get(b.name) ?? 0;
        const bufA = (a.buffer ?? "rCutSmart") === "rCutSmart" ? 0 : 1;
        const bufB = (b.buffer ?? "rCutSmart") === "rCutSmart" ? 0 : 1;
        if (bufA !== bufB) return bufA - bufB;
        const distA = Math.abs(ca - 1.5);
        const distB = Math.abs(cb - 1.5);
        if (distA !== distB) return distA - distB;
        return a.name.localeCompare(b.name);
      })
      .slice(0, maxPairwiseCandidates);

    for (let i = 0; i < pairPool.length; i++) {
      const e1 = pairPool[i];
      const c1 = cutsByEnzyme.get(e1.name) ?? 0;
      for (let j = i + 1; j < pairPool.length; j++) {
        const e2 = pairPool[j];
        const c2 = cutsByEnzyme.get(e2.name) ?? 0;
        if (c1 + c2 === 0 && !comparisonTarget) continue;
        if (c1 + c2 > maxBands + 1) continue;
        // Skip pairs where one enzyme adds 0 cuts on BOTH target and comparison (purely redundant with single digest)
        const comp1 = compCutsByEnzyme.get(e1.name) ?? 0;
        const comp2 = compCutsByEnzyme.get(e2.name) ?? 0;
        if ((c1 === 0 && comp1 === 0) || (c2 === 0 && comp2 === 0)) continue;
        evaluateCombination([e1.name, e2.name]);
      }
    }
  }

  candidates.sort((a, b) => {
    if (comparisonMode !== "none") {
      const da = a.comparison?.discriminates ? 1 : 0;
      const db = b.comparison?.discriminates ? 1 : 0;
      if (da !== db) return db - da;
    }
    if (b.score !== a.score) return b.score - a.score;
    if (a.unresolvedDoubletCount !== b.unresolvedDoubletCount) {
      return a.unresolvedDoubletCount - b.unresolvedDoubletCount;
    }
    if (b.minAdjacentLog10Ratio !== a.minAdjacentLog10Ratio) {
      return b.minAdjacentLog10Ratio - a.minAdjacentLog10Ratio;
    }
    return a.enzymes.join("+").localeCompare(b.enzymes.join("+"));
  });

  const recommendations: DiagnosticDigestRecommendation[] = candidates
    .slice(0, maxRecommendations)
    .map((c, idx) => ({
      rank: idx + 1,
      ...c,
    }));

  return {
    constructName: construct.name ?? "Construct",
    constructLengthBp: seqLen,
    topology: construct.topology,
    evaluatedSingleEnzymes: activeEnzymes.length,
    evaluatedCombinations,
    comparisonMode,
    recommendations,
  };
}
