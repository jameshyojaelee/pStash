/**
 * "Check My Freezer" — workspace oligo binding scanner & PCR amplicon predictor.
 *
 * Scans lab freezer oligos against an active construct (circular-aware, both strands),
 * automatically detecting 5' non-annealing overhangs (Gibson / Golden Gate / RE tails)
 * via 3'-end seed-and-extend matching with 0–2 mismatch tolerance and strict 3'-terminal
 * 3-bp base-pairing for polymerase extension, computing binding Tm and predicting all
 * valid inward-facing forward + reverse PCR amplicons.
 */

import type { Construct, Primer } from "../types/construct";
import type {
  PolymeraseId,
  PrimerBindingKind,
  PrimerHybridizationParams,
} from "../types/thermo";
import { cleanPastedDna, iupacMatchesBase, reverseComplement } from "../sequence/iupac";
import { searchMotif, sliceCircular } from "../sequence/operations";
import { findPrimerBindingSites } from "./primer-hybridization";
import { calculatePairTa, calculateTm } from "./tm";

export interface PrimerBindingHit {
  oligoId: string;
  oligoName: string;
  /** Full 5' -> 3' cleaned oligo sequence (including any 5' tail). */
  sequence: string;
  /** 3' template-annealing portion of the oligo (5' -> 3'). */
  annealingSequence: string;
  strand: 1 | -1;
  /** 0-indexed annealing start on the forward construct strand. */
  start: number;
  /** 0-indexed exclusive annealing end on the forward construct strand (`end <= start` if `wrapsOrigin`). */
  end: number;
  wrapsOrigin: boolean;
  /** Mismatches within the annealed binding region (0..maxMismatches). */
  mismatches: number;
  /** Number of 5' non-annealing overhang bases. */
  tailLength: number;
  /** Number of 3' non-annealing overhang bases (>0 for 5'-only secondary binding sites). */
  threePrimeTailLength?: number;
  /** Melting temperature (°C) of the annealed portion. */
  annealingTm: number;
  /** Alias for `annealingTm`. */
  tm: number;
  /** Binding classification when scanned with `options.hybridization`. */
  bindingKind?: PrimerBindingKind;
  notes?: string;
}

export interface PredictedAmplicon {
  forward: PrimerBindingHit;
  reverse: PrimerBindingHit;
  /** Alias for `forward`. */
  fwd: PrimerBindingHit;
  /** Alias for `reverse`. */
  rev: PrimerBindingHit;
  /** Total predicted PCR amplicon length in bp (including incorporated 5' primer tails). */
  ampliconLength: number;
  /** Alias for `ampliconLength`. */
  lengthBp: number;
  /** Template span between 5' ends of annealed binding sites (excluding 5' overhangs). */
  templateLengthBp: number;
  wrapsOrigin: boolean;
  /** Recommended PCR annealing temperature (°C) for this primer pair. */
  taC: number;
}

export interface ScanPrimerBindingsOptions {
  /** Maximum mismatches allowed in the annealing region (default: 2). */
  maxMismatches?: number;
  /** Minimum 3'-end annealing length in bp (default: 15). */
  minAnnealLength?: number;
  /** Alias for `minAnnealLength`. */
  minAnnealLen?: number;
  /** Minimum predicted PCR amplicon size in bp (default: 50). */
  minAmpliconBp?: number;
  /** Maximum predicted PCR amplicon size in bp (default: 15000). */
  maxAmpliconBp?: number;
  /** Polymerase profile for Tm and Ta calculations (default: "q5"). */
  polymerase?: PolymeraseId;
  /**
   * Optional SnapGene-style primer hybridization parameters.
   * When provided, per-oligo binding discovery delegates to `findPrimerBindingSites`
   * (with only productive `"3prime"` hits used for PCR amplicon prediction).
   */
  hybridization?: Partial<PrimerHybridizationParams>;
}

export interface ScanPrimerBindingsResult {
  hits: PrimerBindingHit[];
  amplicons: PredictedAmplicon[];
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

/**
 * Retrieve the single base at circular/linear coordinate `idx` on `seq`.
 * Returns `null` if out-of-bounds on a linear construct.
 */
function baseAt(seq: string, idx: number, isCircular: boolean): string | null {
  const len = seq.length;
  if (len === 0) return null;
  if (isCircular) return seq[mod(idx, len)];
  if (idx < 0 || idx >= len) return null;
  return seq[idx];
}

/**
 * Given a 3'-end seed match on the construct, extend 5'-ward along the primer to determine
 * the full annealed binding region, mismatch count, and 5' non-annealing tail length.
 */
function extendBinding5Prime(
  constructSeq: string,
  isCircular: boolean,
  fullOligo: string,
  seedLen: number,
  seedStartOnFwd: number,
  seedStrand: 1 | -1,
  seedMismatches: number,
  maxMismatches: number,
): {
  annealLen: number;
  tailLength: number;
  mismatches: number;
  start: number;
  end: number;
  wrapsOrigin: boolean;
} {
  const seqLen = constructSeq.length;
  const oligoLen = fullOligo.length;

  // Evaluate all bases 5'-ward of the seed (from index oligoLen - seedLen - 1 down to 0)
  const prefixLen = oligoLen - seedLen;
  let bestAnnealLen = seedLen;
  let bestMismatches = seedMismatches;

  if (prefixLen > 0) {
    // Walk 5'-ward from the seed boundary, tracking match/mismatch flags for each prefix position.
    // On +1 strand, moving 5'-ward along the oligo steps backward on constructSeq: seedStartOnFwd - offset.
    // On -1 strand, moving 5'-ward along the oligo steps forward on constructSeq: seedStartOnFwd + seedLen - 1 + offset,
    // comparing against the complement of constructSeq.
    const matchFlags: boolean[] = [];
    for (let step = 1; step <= prefixLen; step++) {
      const oligoIdx = oligoLen - seedLen - step;
      const oligoBase = fullOligo[oligoIdx];

      const coord =
        seedStrand === 1
          ? seedStartOnFwd - step
          : seedStartOnFwd + seedLen - 1 + step;

      const rawBase = baseAt(constructSeq, coord, isCircular);
      if (rawBase === null) break;

      const templateStrandBase =
        seedStrand === 1 ? rawBase : reverseComplement(rawBase, false);

      matchFlags.push(iupacMatchesBase(oligoBase, templateStrandBase));
    }

    // Extend 5'-ward across matches, only bridging an internal mismatch if followed by
    // >= 4 consecutive matching bases so short 5' RE/Gibson/Golden Gate tails are never
    // falsely absorbed into `annealingSequence` due to 1-3 random base matches.
    let runningMm = seedMismatches;
    let consecutiveMismatches = 0;

    for (let k = 0; k < matchFlags.length; k++) {
      if (matchFlags[k]) {
        consecutiveMismatches = 0;
        bestAnnealLen = seedLen + k + 1;
        bestMismatches = runningMm;
      } else {
        runningMm++;
        consecutiveMismatches++;
        if (runningMm > maxMismatches || consecutiveMismatches >= 2) {
          break;
        }
        const remaining = matchFlags.length - (k + 1);
        if (remaining < 4) break;
        let aheadMatches = 0;
        for (let m = 1; m <= 4; m++) {
          if (matchFlags[k + m]) aheadMatches++;
        }
        if (aheadMatches < 4) {
          break;
        }
      }
    }
  }

  const tailLength = oligoLen - bestAnnealLen;
  const extra5Prime = bestAnnealLen - seedLen;

  let start: number;
  let end: number;
  let wrapsOrigin: boolean;

  if (seedStrand === 1) {
    const rawStart = seedStartOnFwd - extra5Prime;
    start = isCircular ? mod(rawStart, seqLen) : rawStart;
    wrapsOrigin = start + bestAnnealLen > seqLen;
    end = wrapsOrigin ? mod(start + bestAnnealLen, seqLen) : start + bestAnnealLen;
  } else {
    start = seedStartOnFwd;
    wrapsOrigin = start + bestAnnealLen > seqLen;
    end = wrapsOrigin ? mod(start + bestAnnealLen, seqLen) : start + bestAnnealLen;
  }

  return {
    annealLen: bestAnnealLen,
    tailLength,
    mismatches: bestMismatches,
    start,
    end,
    wrapsOrigin,
  };
}

/**
 * Scan all workspace oligos against the active construct, detecting exact & 1–2 mismatch
 * binding sites (including primers with 5' non-annealing tails) and predicting valid PCR amplicons.
 */
export function scanPrimerBindings(
  construct: Construct,
  oligos: readonly Primer[],
  options: ScanPrimerBindingsOptions = {},
): ScanPrimerBindingsResult {
  const seq = construct.sequence.toUpperCase();
  const seqLen = seq.length;
  if (seqLen === 0 || oligos.length === 0) {
    return { hits: [], amplicons: [] };
  }

  const isCircular = construct.topology === "circular";
  const maxMismatches = Math.max(0, Math.min(3, options.maxMismatches ?? 2));
  const minAnnealLength = Math.max(
    8,
    options.minAnnealLength ?? options.minAnnealLen ?? 15,
  );
  const minAmpliconBp = options.minAmpliconBp ?? 50;
  const maxAmpliconBp = options.maxAmpliconBp ?? 15000;
  const polymerase: PolymeraseId = options.polymerase ?? "q5";

  const hits: PrimerBindingHit[] = [];

  if (options.hybridization !== undefined) {
    for (const oligo of oligos) {
      const sites = findPrimerBindingSites(construct, oligo.sequence, {
        ...options.hybridization,
        polymerase,
      });
      for (const site of sites) {
        hits.push({
          oligoId: oligo.id,
          oligoName: oligo.name,
          sequence: site.sequence,
          annealingSequence: site.annealingSequence,
          strand: site.strand,
          start: site.start,
          end: site.end,
          wrapsOrigin: site.wrapsOrigin,
          mismatches: site.mismatches,
          tailLength: site.tailLength,
          threePrimeTailLength: site.threePrimeTailLength,
          annealingTm: site.annealingTm,
          tm: site.annealingTm,
          bindingKind: site.bindingKind,
          ...(oligo.notes ? { notes: oligo.notes } : {}),
        });
      }
    }
  } else {
    for (const oligo of oligos) {
      const fullSeq = cleanPastedDna(oligo.sequence, true).sequence;
      const oligoLen = fullSeq.length;
      if (oligoLen < minAnnealLength || minAnnealLength > seqLen) continue;

      // Seed with the 3'-most `seedLen` bases (honoring `minAnnealLength < 15` and never inflating
      // above `minAnnealLength` from a stale `oligo.tailLength`), then extend 5'-ward.
      const seedLen = Math.min(oligoLen, minAnnealLength);
      const seedSeq = fullSeq.slice(oligoLen - seedLen);

      const rawMatches = searchMotif(
        { sequence: seq, topology: construct.topology },
        seedSeq,
        {
          mode: "iupac",
          strand: "both",
          maxMismatches,
          allowOverlaps: true,
          includePalindromicReverse: true,
        },
      );

      // Deduplicate by (strand, 3'-end coordinate) keeping the highest-quality binding for this oligo
      const bestByAnchor = new Map<string, PrimerBindingHit>();

      for (const m of rawMatches) {
        const mm = m.mismatches ?? 0;

        // Enforce polymerase 3'-end extension rule: for mismatch hits, the 3'-terminal 3 bases must match
        if (mm > 0) {
          const tail3Check = Math.min(3, seedLen);
          let terminalOk = true;
          for (let k = 1; k <= tail3Check; k++) {
            if (
              !iupacMatchesBase(
                seedSeq[seedLen - k],
                m.matchedSequence[m.matchedSequence.length - k],
              )
            ) {
              terminalOk = false;
              break;
            }
          }
          if (!terminalOk) continue;
        }

        const extended = extendBinding5Prime(
          seq,
          isCircular,
          fullSeq,
          seedLen,
          m.start,
          m.strand,
          mm,
          maxMismatches,
        );

        if (extended.annealLen < minAnnealLength || extended.mismatches > maxMismatches) {
          continue;
        }

        const annealingSequence = fullSeq.slice(extended.tailLength);
        const baseTm = calculateTm(annealingSequence, { polymerase }).tm;
        // Apply nearest-neighbor / empirical mismatch destabilization (~1.0-1.5°C per % mismatch; ~4.25°C per mismatch on a 20-mer)
        const mismatchPenaltyC =
          extended.mismatches > 0
            ? (extended.mismatches * 85) / Math.max(10, annealingSequence.length)
            : 0;
        const tmVal = Math.max(0, Math.round((baseTm - mismatchPenaltyC) * 100) / 100);

        // 3'-end anchor on construct: `end` for +1 strand, `start` for -1 strand
        const anchorCoord = m.strand === 1 ? extended.end : extended.start;
        const anchorKey = `${m.strand}:${anchorCoord}`;

        const candidate: PrimerBindingHit = {
          oligoId: oligo.id,
          oligoName: oligo.name,
          sequence: fullSeq,
          annealingSequence,
          strand: m.strand,
          start: extended.start,
          end: extended.end,
          wrapsOrigin: extended.wrapsOrigin,
          mismatches: extended.mismatches,
          tailLength: extended.tailLength,
          annealingTm: tmVal,
          tm: tmVal,
          ...(oligo.notes ? { notes: oligo.notes } : {}),
        };

        const prev = bestByAnchor.get(anchorKey);
        if (
          !prev ||
          candidate.mismatches < prev.mismatches ||
          (candidate.mismatches === prev.mismatches &&
            candidate.annealingSequence.length > prev.annealingSequence.length)
        ) {
          bestByAnchor.set(anchorKey, candidate);
        }
      }

      for (const hit of bestByAnchor.values()) {
        hits.push(hit);
      }
    }
  }

  hits.sort(
    (a, b) =>
      (a.bindingKind === "5prime_only" ? 1 : 0) -
        (b.bindingKind === "5prime_only" ? 1 : 0) ||
      a.mismatches - b.mismatches ||
      b.annealingTm - a.annealingTm ||
      a.start - b.start ||
      a.oligoName.localeCompare(b.oligoName),
  );

  // Predict all valid inward-facing forward (+1) + reverse (-1) PCR amplicon pairs.
  // Exclude non-extending 5'-only secondary hits so they never produce fake PCR amplicons.
  const extendableHits = hits.filter((h) => h.bindingKind !== "5prime_only");
  const fwdHits = extendableHits.filter((h) => h.strand === 1);
  const revHits = extendableHits.filter((h) => h.strand === -1);
  const amplicons: PredictedAmplicon[] = [];

  for (const fwd of fwdHits) {
    for (const rev of revHits) {
      let templateSpan: number;
      let wrapsOrigin: boolean;

      if (!isCircular) {
        if (fwd.start >= rev.end || fwd.start > rev.start || fwd.end > rev.end) {
          continue;
        }
        templateSpan = rev.end - fwd.start;
        wrapsOrigin = false;
      } else {
        // Clockwise (+1 direction) distance from fwd.start to rev.end on circular template
        const rawDist = mod(rev.end - fwd.start, seqLen);
        templateSpan = rawDist === 0 ? seqLen : rawDist;
        wrapsOrigin = fwd.start >= rev.end || fwd.wrapsOrigin || rev.wrapsOrigin;
      }

      // Ensure forward 3' points toward reverse 3' along the amplicon arc:
      // along [fwd.start .. rev.end], fwd occupies [0, fwdLen) (3' at fwdLen)
      // and rev occupies [templateSpan - revLen, templateSpan) (3' at templateSpan - revLen).
      // Forward 3' points toward reverse 3' without crossing past it iff fwdLen <= templateSpan - revLen.
      const fwdAnnealLen = fwd.annealingSequence.length;
      const revAnnealLen = rev.annealingSequence.length;
      if (templateSpan < fwdAnnealLen + revAnnealLen) continue;

      const ampliconLength = templateSpan + fwd.tailLength + rev.tailLength;
      if (ampliconLength < minAmpliconBp || ampliconLength > maxAmpliconBp) {
        continue;
      }

      // Verify amplicon slice is non-empty (sanity guard)
      const checkLen = sliceCircular(seq, fwd.start, rev.end, construct.topology).length;
      if (checkLen === 0 && templateSpan !== seqLen) continue;

      const pairTa = calculatePairTa(fwd.annealingSequence, rev.annealingSequence, polymerase);

      amplicons.push({
        forward: fwd,
        reverse: rev,
        fwd,
        rev,
        ampliconLength,
        lengthBp: ampliconLength,
        templateLengthBp: templateSpan,
        wrapsOrigin,
        taC: pairTa.recommendedTa,
      });
    }
  }

  amplicons.sort(
    (a, b) =>
      a.forward.mismatches +
      a.reverse.mismatches -
      (b.forward.mismatches + b.reverse.mismatches) ||
      a.ampliconLength - b.ampliconLength ||
      a.forward.start - b.forward.start,
  );

  return { hits, amplicons };
}
