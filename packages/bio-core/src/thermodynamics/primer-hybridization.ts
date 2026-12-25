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

// Match flags run outward from the seed. Keep the exact endpoint as well as
// any bridged endpoint, since the mismatch penalty can lower the longer site's Tm.
function extensionLengths(
  flags: readonly boolean[],
  seedBoundaryMatched: boolean,
  remainingMismatches: number,
): number[] {
  const first = flags.indexOf(false);
  const exact = first < 0 ? flags.length : first;
  // A mismatched seed boundary must become internal with three flanking matches.
  if (!seedBoundaryMatched && exact < 3) return [];
  if (remainingMismatches <= 0 || first < 0 ||
      !flags[first + 1] || !flags[first + 2] || !flags[first + 3]) {
    return [exact];
  }
  const second = flags.indexOf(false, first + 4);
  return [exact, second < 0 ? flags.length : second];
}

function isBetterCandidate(
  candidate: PrimerBindingSite,
  existing: PrimerBindingSite,
): boolean {
  if (candidate.annealingTm !== existing.annealingTm) {
    return candidate.annealingTm > existing.annealingTm;
  }
  return candidate.annealingSequence.length > existing.annealingSequence.length;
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

  const mismatchBudget = allowSingleIsolatedMismatch ? 1 : 0;

  function bestAtSeed(
    kind: PrimerBindingKind,
    seedStart: number,
    seedStrand: 1 | -1,
    seedLen: number,
    extensions: readonly number[],
  ): PrimerBindingSite | undefined {
    const primary = kind === "3prime";
    const extendsLeft = primary === (seedStrand === 1);
    let best: PrimerBindingSite | undefined;
    for (const extra of extensions) {
      const annealLen = seedLen + extra;
      const tail = oligoLen - annealLen;
      if (!primary && tail === 0) continue;
      const annealingSequence = primary ? fullSeq.slice(tail) : fullSeq.slice(0, annealLen);
      const rawStart = extendsLeft ? seedStart - extra : seedStart;
      const start = isCircular ? mod(rawStart, seqLen) : rawStart;
      const wrapsOrigin = start + annealLen > seqLen;
      const rawEnd = wrapsOrigin ? mod(start + annealLen, seqLen) : start + annealLen;
      const end =
        wrapsOrigin && rawEnd === start && annealLen === seqLen
          ? start + seqLen
          : rawEnd;
      const { mismatchOffsets, mismatchConstructBps } = computeMismatchDetails(
        seq, isCircular, annealingSequence, start, seedStrand,
      );
      const mismatches = mismatchOffsets.length;
      if (mismatches > mismatchBudget || mismatchOffsets.includes(0) ||
          mismatchOffsets.includes(annealLen - 1)) continue;

      const baseTm = calculateTm(annealingSequence, { polymerase });
      const mismatchPenaltyC = (mismatches * 85) / Math.max(10, annealLen);
      const annealingTm = Math.max(0, round2(baseTm.tm - mismatchPenaltyC));
      if (annealingTm < minTmC) continue;

      const candidate: PrimerBindingSite = {
        sequence: fullSeq,
        annealingSequence,
        strand: seedStrand,
        start,
        end,
        wrapsOrigin,
        tailLength: primary ? tail : 0,
        threePrimeTailLength: primary ? 0 : tail,
        mismatches,
        mismatchOffsets,
        mismatchConstructBps,
        annealingTm,
        fullTm: tail > 0 ? getFullTm() : baseTm.tm,
        gcPercent: baseTm.gcPercent,
        bindingKind: kind,
      };
      if (!best || isBetterCandidate(candidate, best)) best = candidate;
    }
    return best;
  }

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
        maxMismatches: mismatchBudget,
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

      const candidate = bestAtSeed(
        "3prime", m.start, m.strand, seedLen,
        extensionLengths(prefixFlags, seedFirstMatched, mismatchBudget - seedMm),
      );
      if (!candidate) continue;
      const anchor = m.strand === 1 ? m.start + seedLen - 1 : m.start;
      const anchorKey = `${m.strand}:${isCircular ? mod(anchor, seqLen) : anchor}`;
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
        maxMismatches: mismatchBudget,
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

      const anchor = m.strand === 1 ? m.start : m.start + seedLen5 - 1;
      const fivePrimeKey = `${m.strand}:${isCircular ? mod(anchor, seqLen) : anchor}`;
      if (threePrime5EndKeys.has(fivePrimeKey)) continue;

      const candidate = bestAtSeed(
        "5prime_only", m.start, m.strand, seedLen5,
        extensionLengths(suffixFlags, seedLastMatched, mismatchBudget - seedMm),
      );
      if (!candidate) continue;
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
