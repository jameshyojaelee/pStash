/**
 * Automated PCR primer designer supporting linear and circular templates,
 * optional 5' cloning tails (Gibson / Golden Gate / restriction sites),
 * polymerase-aware Tm/Ta matching, secondary structure scoring, and template off-target screening.
 */

import type { Construct, Topology } from "../types/construct";
import type {
  DesignedPrimer,
  PrimerDesignOptions,
  PrimerPairResult,
  SecondaryStructureResult,
  ThermoParams,
} from "../types/thermo";
import { getPolymeraseProfile } from "./nn-params";
import {
  analyzeHeteroDimer,
  analyzeSecondaryStructure,
} from "./secondary-structure";
import {
  calculatePairTa,
  calculateTm,
  normalizeOligoSequence,
  reverseComplementOligo,
} from "./tm";

export type DesignPcrOptions = Partial<PrimerDesignOptions> & {
  /** Override topology when template is passed as a raw DNA string (default: "linear"). */
  topology?: Topology;
  /** Optional prefix for generated primer names (default: construct name or "PCR"). */
  namePrefix?: string;
};

interface ScoredCandidate {
  primer: DesignedPrimer;
  individualScore: number;
  warnings: string[];
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

/**
 * Extract a contiguous substring of length `len` starting at `start` (0-indexed),
 * wrapping seamlessly around origin if `topology === "circular"`.
 */
function sliceTemplate(
  seq: string,
  start: number,
  len: number,
  topology: Topology,
): string {
  const n = seq.length;
  if (len <= 0 || n === 0) return "";
  if (topology === "linear") {
    if (start < 0 || start + len > n) {
      throw new RangeError(
        `Linear template slice [${start}, ${start + len}) out of bounds for length ${n}`,
      );
    }
    return seq.slice(start, start + len);
  }
  const s = mod(start, n);
  let out = "";
  let remaining = len;
  let cursor = s;
  while (remaining > 0) {
    const chunk = Math.min(remaining, n - cursor);
    out += seq.slice(cursor, cursor + chunk);
    remaining -= chunk;
    cursor = 0;
  }
  return out;
}

/**
 * Extract target amplicon sequence spanning [targetStart, targetEnd), supporting
 * circular origin wrap-around when targetStart > targetEnd.
 */
function extractTargetRegion(
  seq: string,
  targetStart: number,
  targetEnd: number,
  topology: Topology,
): { targetSeq: string; normStart: number; normEnd: number; regionLen: number } {
  const n = seq.length;
  if (n === 0) {
    throw new Error("Template sequence cannot be empty.");
  }

  if (topology === "linear") {
    if (targetStart < 0 || targetEnd > n || targetStart >= targetEnd) {
      throw new RangeError(
        `Invalid linear target range [${targetStart}, ${targetEnd}) for sequence of length ${n}.`,
      );
    }
    return {
      targetSeq: seq.slice(targetStart, targetEnd),
      normStart: targetStart,
      normEnd: targetEnd,
      regionLen: targetEnd - targetStart,
    };
  }

  // Circular template: reject empty [x, x) selections (full-circle is [0, n))
  if (targetStart === targetEnd) {
    throw new RangeError(
      `Invalid circular target range [${targetStart}, ${targetEnd}) — empty selection.`,
    );
  }
  const normStart = mod(targetStart, n);
  const normEnd = targetEnd === n ? n : mod(targetEnd, n);
  const regionLen =
    targetEnd > targetStart && targetEnd - targetStart <= n
      ? targetEnd - targetStart
      : normEnd > normStart
        ? normEnd - normStart
        : n - normStart + normEnd;

  if (regionLen <= 0 || regionLen > n) {
    throw new RangeError(
      `Invalid circular target range [${targetStart}, ${targetEnd}) for sequence of length ${n}.`,
    );
  }

  return {
    targetSeq: sliceTemplate(seq, normStart, regionLen, "circular"),
    normStart,
    normEnd: mod(normStart + regionLen, n) || n,
    regionLen,
  };
}

/**
 * Count unintended off-target primer binding sites on both strands of the template.
 * Uses the critical 3' 12-bp seed (with exact match or 1 internal mismatch in its 5' half,
 * requiring exact match on the 3'-most 6 bases) and excludes the intended binding site.
 */
function countOffTargetBindings(
  templateSeq: string,
  topology: Topology,
  annealingSeq: string,
  intendedStart: number,
  intendedStrand: 1 | -1,
): number {
  const n = templateSeq.length;
  const seedLen = Math.min(12, annealingSeq.length);
  if (seedLen < 8 || n < seedLen) return 0;

  const seedFwd = annealingSeq.slice(-seedLen);
  const seedRev = reverseComplementOligo(seedFwd);
  const searchSeq =
    topology === "circular"
      ? templateSeq + templateSeq.slice(0, seedLen - 1)
      : templateSeq;

  const maxPos = topology === "circular" ? n : n - seedLen + 1;

  // Intended 3' seed start position on the top strand:
  // - For +1 strand primer starting at intendedStart of length L: 3' seed starts at intendedStart + L - seedLen
  // - For -1 strand primer spanning [intendedStart, intendedStart + L): 3' end is at intendedStart on +1 strand,
  //   so reverse complement of 3' seed starts at intendedStart on +1 strand!
  const intendedSeedPos =
    intendedStrand === 1
      ? mod(intendedStart + annealingSeq.length - seedLen, n)
      : mod(intendedStart, n);

  let hits = 0;

  // Scan top strand (+1 matches)
  for (let i = 0; i < maxPos; i++) {
    if (intendedStrand === 1 && i === intendedSeedPos) continue;
    if (matches3PrimeSeed(searchSeq, i, seedFwd, 1)) {
      hits++;
    }
  }

  // Scan bottom strand (-1 matches, matching reverseComplement of 3' seed)
  for (let i = 0; i < maxPos; i++) {
    if (intendedStrand === -1 && i === intendedSeedPos) continue;
    if (matches3PrimeSeed(searchSeq, i, seedRev, -1)) {
      hits++;
    }
  }

  return hits;
}

/**
 * Check if `searchSeq` at offset `pos` matches a 3' primer seed with:
 * - exact match across the 3'-terminal 6 bases (strict polymerase extension requirement)
 * - at most 1 mismatch in the remaining 5' portion of the seed
 */
function matches3PrimeSeed(
  searchSeq: string,
  pos: number,
  seed: string,
  strand: 1 | -1,
): boolean {
  const len = seed.length;
  let mismatches = 0;
  for (let k = 0; k < len; k++) {
    if (searchSeq[pos + k] !== seed[k]) {
      // On +1 strand, 3' end is indices [len-6 .. len-1].
      // On -1 strand (rc seed), 3' end of primer corresponds to indices [0 .. 5].
      const inStrict3Prime = strand === 1 ? k >= len - 6 : k < 6;
      if (inStrict3Prime) return false;
      mismatches++;
      if (mismatches > 1) return false;
    }
  }
  return true;
}

function structurePenalty(sec: SecondaryStructureResult): number {
  let penalty = 0;
  if (sec.severity === "critical") penalty += 22;
  else if (sec.severity === "warning") penalty += 10;
  else if (sec.severity === "low") penalty += 3;
  if (sec.involves3PrimeEnd && sec.deltaG <= -4.0) {
    penalty += 10;
  }
  return penalty;
}

function scoreSinglePrimer(
  primer: DesignedPrimer,
  targetTm: number,
  tmTolerance: number,
  minGc: number,
  maxGc: number,
  requireGcClamp: boolean,
): { score: number; warnings: string[] } {
  let score = 100;
  const warnings: string[] = [];

  // 1. Target Tm proximity (on annealing portion!)
  const tmDelta = Math.abs(primer.annealingTm.tm - targetTm);
  if (tmDelta <= tmTolerance) {
    score -= tmDelta * 2.5;
  } else {
    score -= tmTolerance * 2.5 + (tmDelta - tmTolerance) * 6.0;
    warnings.push(
      `${primer.name} annealing Tm (${primer.annealingTm.tm.toFixed(1)}°C) is outside target ${targetTm}±${tmTolerance}°C.`,
    );
  }

  // 2. GC content (40-60% ideal)
  const gc = primer.annealingTm.gcPercent;
  if (gc < minGc) {
    score -= (minGc - gc) * 1.1;
    warnings.push(`${primer.name} low GC content (${gc.toFixed(1)}% < ${minGc}%).`);
  } else if (gc > maxGc) {
    score -= (gc - maxGc) * 1.1;
    warnings.push(`${primer.name} high GC content (${gc.toFixed(1)}% > ${maxGc}%).`);
  }

  // 3. 3' GC clamp (1-2 G/C in last 2 nt, <=3 in last 5 nt, avoiding GGGG/CCCC)
  const last5 = primer.annealingSequence.slice(-5);
  const hasQuadGc = last5.includes("GGGG") || last5.includes("CCCC");
  if (hasQuadGc) {
    score -= 14;
    warnings.push(`${primer.name} has sticky 3' GGGG/CCCC tract.`);
  } else if (primer.annealingTm.hasGcClamp) {
    score += 3;
  } else if (requireGcClamp) {
    score -= 8;
    warnings.push(`${primer.name} lacks an ideal 3' GC clamp.`);
  }

  // 4. Homopolymer runs (>4 bp)
  if (primer.annealingTm.maxHomopolymer > 4) {
    score -= (primer.annealingTm.maxHomopolymer - 4) * 7;
    warnings.push(
      `${primer.name} contains a ${primer.annealingTm.maxHomopolymer}-bp homopolymer run.`,
    );
  }

  // 5. Hairpin & self-dimer (evaluated on full primer including any 5' tail)
  score -= structurePenalty(primer.hairpin);
  if (primer.hairpin.severity === "critical" || primer.hairpin.severity === "warning") {
    warnings.push(
      `${primer.name} ${primer.hairpin.severity} hairpin (ΔG = ${primer.hairpin.deltaG} kcal/mol, Tm = ${primer.hairpin.tm}°C).`,
    );
  }

  score -= structurePenalty(primer.selfDimer);
  if (
    primer.selfDimer.severity === "critical" ||
    primer.selfDimer.severity === "warning"
  ) {
    warnings.push(
      `${primer.name} ${primer.selfDimer.severity} self-dimer (ΔG = ${primer.selfDimer.deltaG} kcal/mol${primer.selfDimer.involves3PrimeEnd ? ", involves 3' end" : ""}).`,
    );
  }

  // 6. Template off-target binding check
  if (primer.offTargetBindings > 0) {
    score -= Math.min(35, primer.offTargetBindings * 15);
    warnings.push(
      `${primer.name} has ${primer.offTargetBindings} potential off-target binding site(s) on template.`,
    );
  }

  // Gentle length preference toward 20-24 bp
  const len = primer.annealingSequence.length;
  if (len < 19 || len > 27) {
    score -= 2;
  }

  return { score: Math.max(0, Math.min(100, score)), warnings };
}

/**
 * Design and rank optimal PCR primer pairs around a target region [targetStart, targetEnd).
 * Supports both `designPcrPrimers(template, targetStart, targetEnd, options?)`
 * and `designPcrPrimers(template, options)` call signatures.
 */
export function designPcrPrimers(
  template: Construct | string,
  targetStart: number,
  targetEnd: number,
  options?: DesignPcrOptions,
): PrimerPairResult[];
export function designPcrPrimers(
  template: Construct | string,
  options: PrimerDesignOptions & { topology?: Topology; namePrefix?: string },
): PrimerPairResult[];
export function designPcrPrimers(
  template: Construct | string,
  startOrOptions:
    | number
    | (PrimerDesignOptions & { topology?: Topology; namePrefix?: string }),
  maybeEnd?: number,
  maybeOptions?: DesignPcrOptions,
): PrimerPairResult[] {
  let targetStart: number;
  let targetEnd: number;
  let opts: DesignPcrOptions;

  if (typeof startOrOptions === "number") {
    targetStart = startOrOptions;
    if (typeof maybeEnd !== "number") {
      throw new TypeError("targetEnd must be provided when targetStart is a number.");
    }
    targetEnd = maybeEnd;
    opts = maybeOptions ?? {};
  } else {
    targetStart = startOrOptions.targetStart;
    targetEnd = startOrOptions.targetEnd;
    opts = startOrOptions;
  }

  const rawSeq = typeof template === "string" ? template : template.sequence;
  const templateSeq = normalizeOligoSequence(rawSeq);
  const topology: Topology =
    typeof template === "string" ? (opts.topology ?? "linear") : template.topology;
  const namePrefix =
    opts.namePrefix ?? (typeof template === "string" ? "PCR" : template.name);

  const { targetSeq, normStart, regionLen } = extractTargetRegion(
    templateSeq,
    targetStart,
    targetEnd,
    topology,
  );

  const thermo: ThermoParams = {
    polymerase: "q5",
    ...opts.thermo,
  };
  const profile = getPolymeraseProfile(thermo.polymerase);

  const defaultTargetTm =
    profile.id === "q5" || profile.id === "phusion" ? 62 : 58;
  const targetTm = opts.targetTm ?? defaultTargetTm;
  const tmTolerance = opts.tmTolerance ?? 3;
  const maxTmDiff = opts.maxTmDiff ?? 3;
  const minLength = Math.max(12, opts.minLength ?? 18);
  const maxLength = Math.min(regionLen, Math.max(minLength, opts.maxLength ?? 30));
  const minGc = opts.minGcPercent ?? 40;
  const maxGc = opts.maxGcPercent ?? 60;
  const requireGcClamp = opts.requireGcClamp ?? true;
  const forwardTail = normalizeOligoSequence(opts.forwardTail ?? "");
  const reverseTail = normalizeOligoSequence(opts.reverseTail ?? "");
  const maxPairs = Math.max(1, opts.maxPairs ?? 5);

  if (regionLen < minLength * 2) {
    return [];
  }

  const templateLen = templateSeq.length;
  const fwdCandidates: ScoredCandidate[] = [];
  const revCandidates: ScoredCandidate[] = [];

  // Enumerate forward binding lengths anchored at normStart
  for (let len = minLength; len <= maxLength; len++) {
    const annealingSeq = sliceTemplate(templateSeq, normStart, len, topology);
    const fullSeq = forwardTail + annealingSeq;
    const endCoord =
      topology === "circular"
        ? mod(normStart + len, templateLen) || templateLen
        : normStart + len;

    const annealingTm = calculateTm(annealingSeq, thermo);
    const fullTm = forwardTail ? calculateTm(fullSeq, thermo) : annealingTm;
    const sec = analyzeSecondaryStructure(fullSeq, thermo);
    const offTargets = countOffTargetBindings(
      templateSeq,
      topology,
      annealingSeq,
      normStart,
      1,
    );

    const primer: DesignedPrimer = {
      name: `${namePrefix}_F_${len}bp`,
      sequence: fullSeq,
      annealingSequence: annealingSeq,
      tailSequence: forwardTail,
      start: normStart,
      end: endCoord,
      strand: 1,
      annealingTm,
      fullTm,
      hairpin: sec.hairpin,
      selfDimer: sec.selfDimer,
      offTargetBindings: offTargets,
    };

    const { score, warnings } = scoreSinglePrimer(
      primer,
      targetTm,
      tmTolerance,
      minGc,
      maxGc,
      requireGcClamp,
    );
    fwdCandidates.push({ primer, individualScore: score, warnings });
  }

  // Enumerate reverse binding lengths anchored at the 3' end of the target region
  for (let len = minLength; len <= maxLength; len++) {
    const revStart =
      topology === "circular"
        ? mod(normStart + regionLen - len, templateLen)
        : normStart + regionLen - len;
    const revEnd =
      topology === "circular"
        ? mod(normStart + regionLen, templateLen) || templateLen
        : normStart + regionLen;

    const topStrandSlice = sliceTemplate(templateSeq, revStart, len, topology);
    const annealingSeq = reverseComplementOligo(topStrandSlice);
    const fullSeq = reverseTail + annealingSeq;

    const annealingTm = calculateTm(annealingSeq, thermo);
    const fullTm = reverseTail ? calculateTm(fullSeq, thermo) : annealingTm;
    const sec = analyzeSecondaryStructure(fullSeq, thermo);
    const offTargets = countOffTargetBindings(
      templateSeq,
      topology,
      annealingSeq,
      revStart,
      -1,
    );

    const primer: DesignedPrimer = {
      name: `${namePrefix}_R_${len}bp`,
      sequence: fullSeq,
      annealingSequence: annealingSeq,
      tailSequence: reverseTail,
      start: revStart,
      end: revEnd,
      strand: -1,
      annealingTm,
      fullTm,
      hairpin: sec.hairpin,
      selfDimer: sec.selfDimer,
      offTargetBindings: offTargets,
    };

    const { score, warnings } = scoreSinglePrimer(
      primer,
      targetTm,
      tmTolerance,
      minGc,
      maxGc,
      requireGcClamp,
    );
    revCandidates.push({ primer, individualScore: score, warnings });
  }

  const ampliconSequence =
    forwardTail + targetSeq + reverseComplementOligo(reverseTail);
  const ampliconLength = ampliconSequence.length;

  const pairs: PrimerPairResult[] = [];

  for (const fwd of fwdCandidates) {
    for (const rev of revCandidates) {
      if (fwd.primer.annealingSequence.length + rev.primer.annealingSequence.length > regionLen) {
        continue;
      }
      const pairTa = calculatePairTa(
        fwd.primer.annealingSequence,
        rev.primer.annealingSequence,
        thermo,
      );
      const heteroDimer = analyzeHeteroDimer(
        fwd.primer.sequence,
        rev.primer.sequence,
        thermo,
      );

      let pairScore = (fwd.individualScore + rev.individualScore) / 2;
      const warnings = [...fwd.warnings, ...rev.warnings];

      // ΔTm matching penalty
      const tmDiff = pairTa.tmDiff;
      if (tmDiff <= maxTmDiff) {
        pairScore -= tmDiff * 2.0;
      } else {
        pairScore -= maxTmDiff * 2.0 + (tmDiff - maxTmDiff) * 7.5;
        warnings.push(
          `Primer pair ΔTm is ${tmDiff.toFixed(1)}°C (exceeds ${maxTmDiff}°C limit).`,
        );
      }

      // Hetero-dimer penalty
      pairScore -= structurePenalty(heteroDimer);
      if (
        heteroDimer.severity === "critical" ||
        heteroDimer.severity === "warning"
      ) {
        warnings.push(
          `Primer pair ${heteroDimer.severity} hetero-dimer (ΔG = ${heteroDimer.deltaG} kcal/mol${heteroDimer.involves3PrimeEnd ? ", involves 3' end" : ""}).`,
        );
      }

      for (const w of pairTa.warnings) {
        if (!warnings.includes(w)) warnings.push(w);
      }

      pairs.push({
        forward: fwd.primer,
        reverse: rev.primer,
        recommendedTa: pairTa.recommendedTa,
        ampliconLength,
        ampliconSequence,
        heteroDimer,
        score: Math.round(Math.max(0, Math.min(100, pairScore)) * 10) / 10,
        warnings,
      });
    }
  }

  pairs.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const diffA = Math.abs(a.forward.annealingTm.tm - a.reverse.annealingTm.tm);
    const diffB = Math.abs(b.forward.annealingTm.tm - b.reverse.annealingTm.tm);
    return diffA - diffB;
  });

  return pairs.slice(0, maxPairs);
}
