/**
 * SnapGene-style user-configurable Primer Hybridization Engine.
 *
 * Discovers both productive 3'-anchored primer binding sites (with optional single
 * isolated internal mismatch tolerance and automatic 5' overhang / tail detection)
 * and secondary 5'-end-only binding sites (that do not match at the 3' end) on
 * circular or linear nucleic acid constructs.
 */

import type { Construct } from "../types/construct";
import type {
  PolymeraseId,
  PrimerBindingKind,
  PrimerBindingSite,
  PrimerHybridizationParams,
} from "../types/thermo";
import { cleanPastedDna, iupacMatchesBase, reverseComplement } from "../sequence/iupac";
import { searchMotif } from "../sequence/operations";
import { calculateTm } from "./tm";

export const DEFAULT_PRIMER_HYBRIDIZATION_PARAMS: PrimerHybridizationParams = {
  min3PrimeMatch: 10,
  allowSingleIsolatedMismatch: true,
  minTmC: 40,
  show5PrimeBindingSites: true,
  min5PrimeMatch: 15,
};

export interface FindPrimerBindingSitesOptions
  extends Partial<PrimerHybridizationParams> {
  /** Polymerase profile for Tm calculation (default: "q5"). */
  polymerase?: PolymeraseId;
  /** Restrict search to one strand or scan both (default: "both"). */
  strand?: "both" | 1 | -1;
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function baseAt(seq: string, idx: number, isCircular: boolean): string | null {
  const len = seq.length;
  if (len === 0) return null;
  if (isCircular) return seq[mod(idx, len)];
  if (idx < 0 || idx >= len) return null;
  return seq[idx];
}

function computeMismatchDetails(
  seq: string,
  isCircular: boolean,
  annealingSequence: string,
  start: number,
  strand: 1 | -1,
): { mismatchOffsets: number[]; mismatchConstructBps: number[] } {
  const seqLen = seq.length;
  const annealLen = annealingSequence.length;
  const mismatchOffsets: number[] = [];
  const mismatchConstructBps: number[] = [];

  for (let offset = 0; offset < annealLen; offset++) {
    const rawCoord =
      strand === 1 ? start + offset : start + (annealLen - 1 - offset);
    const constructBp = isCircular ? mod(rawCoord, seqLen) : rawCoord;
    const rawBase = seq[constructBp];
    const templateBase =
      strand === 1 ? rawBase : reverseComplement(rawBase, false);
    if (!iupacMatchesBase(annealingSequence[offset], templateBase)) {
      mismatchOffsets.push(offset);
      mismatchConstructBps.push(constructBp);
    }
  }

  return { mismatchOffsets, mismatchConstructBps };
}

function hasConsecutiveMismatches(offsets: readonly number[]): boolean {
  for (let i = 1; i < offsets.length; i++) {
    if (offsets[i] === offsets[i - 1] + 1) return true;
  }
  return false;
}

/**
 * Walk along an array of boolean match flags starting from a seed boundary,
 * extending across matches and optionally bridging isolated single-base mismatches
 * only when:
 *   (a) the mismatch is not adjacent to a previous mismatch, AND
 *   (b) it is followed by at least 3 consecutive matching bases.
 *
 * Returns the number of extra bases extended beyond the seed (always ending on a match
 * whenever > 0).
 */
function extendAcrossMatchFlags(
  matchFlags: readonly boolean[],
  seedBoundaryMatched: boolean,
  allowSingleIsolatedMismatch: boolean,
): number {
  if (!seedBoundaryMatched) {
    // A mismatch right at the seed boundary can only be bridged if isolated and followed
    // by at least 3 consecutive matching bases (same rule as internal mismatches), so
    // 1-2 random base matches inside a non-annealing overhang are never swallowed.
    if (
      !allowSingleIsolatedMismatch ||
      matchFlags.length < 3 ||
      !matchFlags[0] ||
      !matchFlags[1] ||
      !matchFlags[2]
    ) {
      return 0;
    }
  }

  let prevWasMismatch = !seedBoundaryMatched;
  let extra = 0;

  for (let k = 0; k < matchFlags.length; k++) {
    if (matchFlags[k]) {
      prevWasMismatch = false;
      extra = k + 1;
    } else {
      if (!allowSingleIsolatedMismatch || prevWasMismatch) {
        break;
      }
      // Require at least 3 consecutive matching bases beyond the mismatch
      // so random base matches inside a non-annealing tail are never swallowed.
      if (
        k + 3 >= matchFlags.length ||
        !matchFlags[k + 1] ||
        !matchFlags[k + 2] ||
        !matchFlags[k + 3]
      ) {
        break;
      }
      prevWasMismatch = true;
    }
  }

  return extra;
}

function isBetterCandidate(
  candidate: PrimerBindingSite,
  existing: PrimerBindingSite,
): boolean {
  if (candidate.mismatches !== existing.mismatches) {
    return candidate.mismatches < existing.mismatches;
  }
  if (candidate.annealingSequence.length !== existing.annealingSequence.length) {
    return candidate.annealingSequence.length > existing.annealingSequence.length;
  }
  return candidate.annealingTm > existing.annealingTm;
}

/**
 * Find primer binding sites on a construct using SnapGene-style user-configurable
 * hybridization parameters (3' match + optional isolated mismatch, min Tm, and
 * optional secondary 5'-end binding sites).
 */
export function findPrimerBindingSites(
  construct: Construct,
  primerSequence: string,
  options: FindPrimerBindingSitesOptions = {},
): PrimerBindingSite[] {
  if (construct.moleculeType === "protein") {
    return [];
  }

  const seq = construct.sequence.toUpperCase();
  const seqLen = seq.length;
  if (seqLen === 0) {
    return [];
  }

  const fullSeq = cleanPastedDna(primerSequence, true).sequence;
  const oligoLen = fullSeq.length;
  if (oligoLen === 0) {
    return [];
  }

  const rawMin3 =
    options.min3PrimeMatch ?? DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min3PrimeMatch;
  const min3PrimeMatch = Math.max(
    6,
    Math.floor(
      Number.isFinite(rawMin3)
        ? rawMin3
        : DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min3PrimeMatch,
    ),
  );

  const allowSingleIsolatedMismatch =
    options.allowSingleIsolatedMismatch ??
    DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.allowSingleIsolatedMismatch;

  const rawMinTm = options.minTmC ?? DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.minTmC;
  const minTmC = Math.max(
    0,
    Number.isFinite(rawMinTm)
      ? rawMinTm
      : DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.minTmC,
  );

  const show5PrimeBindingSites =
    options.show5PrimeBindingSites ??
    DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.show5PrimeBindingSites;

  const rawMin5 =
    options.min5PrimeMatch ?? DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min5PrimeMatch;
  const min5PrimeMatch = Math.max(
    6,
    Math.floor(
      Number.isFinite(rawMin5)
        ? rawMin5
        : DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min5PrimeMatch,
    ),
  );

  const polymerase: PolymeraseId = options.polymerase ?? "q5";
  const strand: "both" | 1 | -1 = options.strand ?? "both";
  const isCircular = construct.topology === "circular";

  const canSearch3Prime = oligoLen >= min3PrimeMatch && min3PrimeMatch <= seqLen;
  const canSearch5Prime =
    show5PrimeBindingSites && oligoLen >= min5PrimeMatch && min5PrimeMatch <= seqLen;

  if (!canSearch3Prime && !canSearch5Prime) {
    return [];
  }

  // Lazy-cached full oligo Tm (only computed if at least one candidate needs it)
  let cachedFullTm: number | null = null;
  const getFullTm = (): number => {
    if (cachedFullTm === null) {
      cachedFullTm = calculateTm(fullSeq, { polymerase }).tm;
    }
    return cachedFullTm;
  };

  // --- Pass 1: Primary 3'-end binding sites (`bindingKind: "3prime"`) ---
  const best3PrimeByAnchor = new Map<string, PrimerBindingSite>();

  if (canSearch3Prime) {
    const seedLen = Math.min(oligoLen, min3PrimeMatch);
    const seedSeq = fullSeq.slice(oligoLen - seedLen);

    const rawMatches = searchMotif(
      { sequence: seq, topology: construct.topology },
      seedSeq,
      {
        mode: "iupac",
        strand,
        maxMismatches: allowSingleIsolatedMismatch ? 1 : 0,
        allowOverlaps: true,
        includePalindromicReverse: true,
      },
    );

    for (const m of rawMatches) {
      const seedMm = m.mismatches ?? 0;

      // Enforce polymerase 3'-terminal base match when a mismatch occurs inside the seed
      if (seedMm > 0) {
        if (
          !allowSingleIsolatedMismatch ||
          !iupacMatchesBase(
            seedSeq[seedLen - 1],
            m.matchedSequence[m.matchedSequence.length - 1],
          )
        ) {
          continue;
        }
      }

      const seedFirstMatched = iupacMatchesBase(seedSeq[0], m.matchedSequence[0]);

      // Walk 5'-ward from the seed along the primer
      const maxPrefixSteps = Math.min(oligoLen - seedLen, seqLen - seedLen);
      const prefixFlags: boolean[] = [];
      for (let step = 1; step <= maxPrefixSteps; step++) {
        const oligoIdx = oligoLen - seedLen - step;
        const oligoBase = fullSeq[oligoIdx];
        const coord =
          m.strand === 1
            ? m.start - step
            : m.start + seedLen - 1 + step;

        const rawBase = baseAt(seq, coord, isCircular);
        if (rawBase === null) break;

        const templateStrandBase =
          m.strand === 1 ? rawBase : reverseComplement(rawBase, false);
        prefixFlags.push(iupacMatchesBase(oligoBase, templateStrandBase));
      }

      const extra5Prime = extendAcrossMatchFlags(
        prefixFlags,
        seedFirstMatched,
        allowSingleIsolatedMismatch,
      );

      let annealLen = seedLen + extra5Prime;

      // Trim 5'-most base(s) if mismatch so the 5'-most annealed base is always a match
      if (extra5Prime === 0 && !seedFirstMatched) {
        let trimIdx = 0;
        while (
          trimIdx < seedLen &&
          !iupacMatchesBase(seedSeq[trimIdx], m.matchedSequence[trimIdx])
        ) {
          trimIdx++;
        }
        annealLen -= trimIdx;
      }

      if (annealLen < min3PrimeMatch) {
        continue;
      }

      const tailLength = oligoLen - annealLen;
      const annealingSequence = fullSeq.slice(tailLength);
      const netExtra5Prime = annealLen - seedLen;

      let start: number;
      let end: number;
      let wrapsOrigin: boolean;

      if (m.strand === 1) {
        const rawStart = m.start - netExtra5Prime;
        start = isCircular ? mod(rawStart, seqLen) : rawStart;
        wrapsOrigin = start + annealLen > seqLen;
        end = wrapsOrigin ? mod(start + annealLen, seqLen) : start + annealLen;
      } else {
        start = m.start;
        wrapsOrigin = start + annealLen > seqLen;
        end = wrapsOrigin ? mod(start + annealLen, seqLen) : start + annealLen;
      }

      const { mismatchOffsets, mismatchConstructBps } = computeMismatchDetails(
        seq,
        isCircular,
        annealingSequence,
        start,
        m.strand,
      );
      const mismatches = mismatchOffsets.length;

      if (!allowSingleIsolatedMismatch && mismatches > 0) {
        continue;
      }
      if (mismatches > 0 && hasConsecutiveMismatches(mismatchOffsets)) {
        continue;
      }
      // 3'-terminal and 5'-terminal bases of annealed region must match
      if (
        mismatchOffsets.includes(0) ||
        mismatchOffsets.includes(annealLen - 1)
      ) {
        continue;
      }

      const baseTm = calculateTm(annealingSequence, { polymerase });
      const fullTm = tailLength > 0 ? getFullTm() : baseTm.tm;
      const mismatchPenaltyC =
        mismatches > 0
          ? (mismatches * 85) / Math.max(10, annealingSequence.length)
          : 0;
      const annealingTm = Math.max(0, round2(baseTm.tm - mismatchPenaltyC));

      if (annealingTm < minTmC) {
        continue;
      }

      const anchor3Prime =
        m.strand === 1
          ? isCircular
            ? mod(start + annealLen - 1, seqLen)
            : start + annealLen - 1
          : start;
      const anchorKey = `${m.strand}:${anchor3Prime}`;

      const candidate: PrimerBindingSite = {
        sequence: fullSeq,
        annealingSequence,
        strand: m.strand,
        start,
        end,
        wrapsOrigin,
        tailLength,
        threePrimeTailLength: 0,
        mismatches,
        mismatchOffsets,
        mismatchConstructBps,
        annealingTm,
        fullTm,
        gcPercent: baseTm.gcPercent,
        bindingKind: "3prime",
      };

      const prev = best3PrimeByAnchor.get(anchorKey);
      if (!prev || isBetterCandidate(candidate, prev)) {
        best3PrimeByAnchor.set(anchorKey, candidate);
      }
    }
  }

  const threePrimeSites = Array.from(best3PrimeByAnchor.values());

  // Record 5'-end coordinates of all accepted 3'-anchored sites so 5'-only sites
  // strictly represent additional binding sites that do not match at the 3' end.
  const threePrime5EndKeys = new Set<string>();
  for (const site of threePrimeSites) {
    const annealLen = site.annealingSequence.length;
    const annealed5End =
      site.strand === 1
        ? site.start
        : isCircular
          ? mod(site.start + annealLen - 1, seqLen)
          : site.start + annealLen - 1;
    threePrime5EndKeys.add(`${site.strand}:${annealed5End}`);

    if (site.tailLength > 0) {
      const rawProjected5End =
        site.strand === 1
          ? site.start - site.tailLength
          : site.start + annealLen - 1 + site.tailLength;
      if (isCircular) {
        threePrime5EndKeys.add(`${site.strand}:${mod(rawProjected5End, seqLen)}`);
      } else if (rawProjected5End >= 0 && rawProjected5End < seqLen) {
        threePrime5EndKeys.add(`${site.strand}:${rawProjected5End}`);
      }
    }
  }

  // --- Pass 2: Secondary 5'-end binding sites (`bindingKind: "5prime_only"`) ---
  const best5PrimeByAnchor = new Map<string, PrimerBindingSite>();

  if (canSearch5Prime) {
    const seedLen5 = Math.min(oligoLen, min5PrimeMatch);
    const seedSeq5 = fullSeq.slice(0, seedLen5);

    const raw5Matches = searchMotif(
      { sequence: seq, topology: construct.topology },
      seedSeq5,
      {
        mode: "iupac",
        strand,
        maxMismatches: allowSingleIsolatedMismatch ? 1 : 0,
        allowOverlaps: true,
        includePalindromicReverse: true,
      },
    );

    for (const m of raw5Matches) {
      const seedMm = m.mismatches ?? 0;

      // Require the 5'-terminal base to match when a mismatch occurs inside the 5' seed
      if (seedMm > 0) {
        if (
          !allowSingleIsolatedMismatch ||
          !iupacMatchesBase(seedSeq5[0], m.matchedSequence[0])
        ) {
          continue;
        }
      }

      const seedLastMatched = iupacMatchesBase(
        seedSeq5[seedLen5 - 1],
        m.matchedSequence[m.matchedSequence.length - 1],
      );

      // Walk 3'-ward from the 5' seed along the primer
      const maxSuffixSteps = Math.min(oligoLen - seedLen5, seqLen - seedLen5);
      const suffixFlags: boolean[] = [];
      for (let step = 1; step <= maxSuffixSteps; step++) {
        const oligoIdx = seedLen5 - 1 + step;
        const oligoBase = fullSeq[oligoIdx];
        const coord =
          m.strand === 1
            ? m.start + seedLen5 - 1 + step
            : m.start - step;

        const rawBase = baseAt(seq, coord, isCircular);
        if (rawBase === null) break;

        const templateStrandBase =
          m.strand === 1 ? rawBase : reverseComplement(rawBase, false);
        suffixFlags.push(iupacMatchesBase(oligoBase, templateStrandBase));
      }

      const extra3Prime = extendAcrossMatchFlags(
        suffixFlags,
        seedLastMatched,
        allowSingleIsolatedMismatch,
      );

      let annealLen = seedLen5 + extra3Prime;

      // Trim trailing mismatch(es) so the 3'-most annealed base is always a match
      if (extra3Prime === 0 && !seedLastMatched) {
        let trimIdx = seedLen5 - 1;
        while (
          trimIdx >= 0 &&
          !iupacMatchesBase(seedSeq5[trimIdx], m.matchedSequence[trimIdx])
        ) {
          trimIdx--;
        }
        annealLen = trimIdx + 1;
      }

      if (annealLen < min5PrimeMatch) {
        continue;
      }

      const threePrimeTailLength = oligoLen - annealLen;
      // Must NOT reach the 3' end of the primer (strictly secondary non-3'-matched site)
      if (threePrimeTailLength <= 0) {
        continue;
      }

      const netExtra3Prime = annealLen - seedLen5;
      let start: number;
      let end: number;
      let wrapsOrigin: boolean;

      if (m.strand === 1) {
        start = m.start;
        wrapsOrigin = start + annealLen > seqLen;
        end = wrapsOrigin ? mod(start + annealLen, seqLen) : start + annealLen;
      } else {
        const rawStart = m.start - netExtra3Prime;
        start = isCircular ? mod(rawStart, seqLen) : rawStart;
        wrapsOrigin = start + annealLen > seqLen;
        end = wrapsOrigin ? mod(start + annealLen, seqLen) : start + annealLen;
      }

      const fivePrimeCoord =
        m.strand === 1
          ? start
          : isCircular
            ? mod(start + annealLen - 1, seqLen)
            : start + annealLen - 1;
      const fivePrimeKey = `${m.strand}:${fivePrimeCoord}`;

      // Skip if overlapping an already-found 3'-anchored binding site on the same strand at the same 5'-end
      if (threePrime5EndKeys.has(fivePrimeKey)) {
        continue;
      }

      const annealingSequence = fullSeq.slice(0, annealLen);
      const { mismatchOffsets, mismatchConstructBps } = computeMismatchDetails(
        seq,
        isCircular,
        annealingSequence,
        start,
        m.strand,
      );
      const mismatches = mismatchOffsets.length;

      if (!allowSingleIsolatedMismatch && mismatches > 0) {
        continue;
      }
      if (mismatches > 0 && hasConsecutiveMismatches(mismatchOffsets)) {
        continue;
      }
      if (
        mismatchOffsets.includes(0) ||
        mismatchOffsets.includes(annealLen - 1)
      ) {
        continue;
      }

      const baseTm = calculateTm(annealingSequence, { polymerase });
      const fullTm = getFullTm();
      const mismatchPenaltyC =
        mismatches > 0
          ? (mismatches * 85) / Math.max(10, annealingSequence.length)
          : 0;
      const annealingTm = Math.max(0, round2(baseTm.tm - mismatchPenaltyC));

      if (annealingTm < minTmC) {
        continue;
      }

      const candidate: PrimerBindingSite = {
        sequence: fullSeq,
        annealingSequence,
        strand: m.strand,
        start,
        end,
        wrapsOrigin,
        tailLength: 0,
        threePrimeTailLength,
        mismatches,
        mismatchOffsets,
        mismatchConstructBps,
        annealingTm,
        fullTm,
        gcPercent: baseTm.gcPercent,
        bindingKind: "5prime_only",
      };

      const prev = best5PrimeByAnchor.get(fivePrimeKey);
      if (!prev || isBetterCandidate(candidate, prev)) {
        best5PrimeByAnchor.set(fivePrimeKey, candidate);
      }
    }
  }

  const allSites = [...threePrimeSites, ...best5PrimeByAnchor.values()];

  const kindRank = (kind: PrimerBindingKind): number =>
    kind === "3prime" ? 0 : 1;

  allSites.sort(
    (a, b) =>
      kindRank(a.bindingKind) - kindRank(b.bindingKind) ||
      a.mismatches - b.mismatches ||
      b.annealingTm - a.annealingTm ||
      b.annealingSequence.length - a.annealingSequence.length ||
      a.start - b.start ||
      b.strand - a.strand,
  );

  return allSites;
}
