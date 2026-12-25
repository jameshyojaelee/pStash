/**
 * Restriction site finder and virtual digest engine.
 *
 * Supports:
 * - Circular wrap-around scanning (`seq + seq.slice(0, maxLen - 1)`)
 * - Type II palindromic, Type IIS asymmetric (both +1 and -1 strands), degenerate IUPAC,
 *   homing, and nicking enzymes
 * - Dam / Dcm / CpG methylation sensitivity & blocking
 * - Exact 5' / 3' / blunt overhang calculation on both CutSites and DigestFragments
 */

import { REBASE_ENZYMES, getEnzyme as getDefaultEnzyme } from "@pstash/bio-data";
import type { Construct, MethylationState, Topology } from "../types/construct";
import type {
  CutSite,
  DigestFragment,
  OverhangInfo,
  RestrictionEnzyme,
} from "../types/enzymes";
import { gcContent, iupacToRegex, reverseComplement } from "../sequence/iupac";
import { sliceCircular } from "../sequence/operations";
import { buildMethylationMasks, evaluateSiteMethylation } from "./methylation";
import type { OverhangEnd } from "./overhangs";

const DEFAULT_METHYLATION: MethylationState = {
  dam: true,
  dcm: true,
  cpg: false,
};

const BLUNT_END: OverhangInfo = {
  type: "blunt",
  sequence: "",
  length: 0,
};

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function isUnambiguousDna(seq: string): boolean {
  for (let i = 0; i < seq.length; i++) {
    const ch = seq[i];
    if (ch !== "A" && ch !== "C" && ch !== "G" && ch !== "T") return false;
  }
  return true;
}

function lookupEnzymeInList(
  name: string,
  list: readonly RestrictionEnzyme[],
): RestrictionEnzyme | undefined {
  const lower = name.trim().toLowerCase();
  const stripped = lower
    .replace(/\s*\(hf\)\s*$/i, "")
    .replace(/(?:[-_\s]+(?:hfv\d+|hf-v\d+|hf|v\d+|fastdigest|fd))+$/i, "")
    .replace(/^fastdigest\s+/i, "")
    .replace(/^fd\s+/i, "")
    .trim();
  for (const enz of list) {
    const eLower = enz.name.toLowerCase();
    if (eLower === lower || eLower === stripped) return enz;
  }
  for (const enz of list) {
    if (enz.isoschizomers?.some((iso) => iso.toLowerCase() === lower || iso.toLowerCase() === stripped)) {
      return enz;
    }
  }
  return undefined;
}

/**
 * Resolve an array of enzyme names to `RestrictionEnzyme` definitions using either
 * a provided custom enzyme list or the default `@pstash/bio-data` REBASE database.
 */
export function resolveEnzymes(
  enzymeNames: readonly string[],
  customEnzymes?: readonly RestrictionEnzyme[],
): RestrictionEnzyme[] {
  const resolved: RestrictionEnzyme[] = [];
  const seen = new Set<string>();

  for (const name of enzymeNames) {
    const enz = customEnzymes
      ? lookupEnzymeInList(name, customEnzymes)
      : (getDefaultEnzyme(name) as RestrictionEnzyme | undefined);
    if (enz && !seen.has(enz.name)) {
      seen.add(enz.name);
      resolved.push(enz);
    }
  }
  return resolved;
}

export interface FindRestrictionSitesOptions {
  /** Custom enzyme database (defaults to `REBASE_ENZYMES` from `@pstash/bio-data`). */
  enzymes?: readonly RestrictionEnzyme[];
  /** Restrict search to specific enzyme names (case-insensitive, supports `-HF` aliases). */
  enzymeNames?: readonly string[];
  /** Return only enzymes that produce exactly 1 unblocked cut on the construct. */
  uniqueOnly?: boolean;
  /** Minimum unblocked cut count per enzyme. */
  minCuts?: number;
  /** Maximum unblocked cut count per enzyme. */
  maxCuts?: number;
  /** Include methylation-blocked sites in returned results (default: true). */
  includeBlocked?: boolean;
  /** Include single-strand nicking enzymes (default: true). */
  includeNicking?: boolean;
  /** Override construct methylation state (defaults to `construct.metadata.methylation`). */
  methylationOverride?: MethylationState;
}

function findPatternPositions(searchStr: string, pattern: string, maxStart: number): number[] {
  const positions: number[] = [];
  if (isUnambiguousDna(pattern)) {
    let idx = searchStr.indexOf(pattern, 0);
    while (idx !== -1 && idx < maxStart) {
      positions.push(idx);
      idx = searchStr.indexOf(pattern, idx + 1);
    }
    return positions;
  }

  const regex = iupacToRegex(pattern, { flags: "g" });
  let match: RegExpExecArray | null;
  while ((match = regex.exec(searchStr)) !== null) {
    if (match.index >= maxStart) break;
    positions.push(match.index);
    regex.lastIndex = match.index + 1;
  }
  return positions;
}

/**
 * Scan a construct (circular or linear) for restriction enzyme recognition and cleavage sites.
 */
export function findRestrictionSites(
  construct: Pick<Construct, "sequence" | "topology"> & {
    moleculeType?: Construct["moleculeType"];
    metadata?: { methylation?: MethylationState };
  },
  options: FindRestrictionSitesOptions = {},
): CutSite[] {
  if (construct.moleculeType === "protein") return [];
  const seq = construct.sequence.replace(/\s+/g, "").toUpperCase();
  const len = seq.length;
  if (len === 0) return [];

  const topology: Topology = construct.topology;
  const {
    enzymes,
    enzymeNames,
    uniqueOnly = false,
    minCuts,
    maxCuts,
    includeBlocked = true,
    includeNicking = true,
    methylationOverride,
  } = options;

  let candidateEnzymes: readonly RestrictionEnzyme[];
  if (enzymeNames && enzymeNames.length > 0) {
    candidateEnzymes = resolveEnzymes(enzymeNames, enzymes);
  } else {
    candidateEnzymes = enzymes ?? (REBASE_ENZYMES as readonly RestrictionEnzyme[]);
  }

  if (!includeNicking) {
    candidateEnzymes = candidateEnzymes.filter(
      (e) => e.enzymeClass !== "Nicking" && e.nickingStrand === undefined,
    );
  }

  if (candidateEnzymes.length === 0) return [];

  const methState: MethylationState =
    methylationOverride ?? construct.metadata?.methylation ?? DEFAULT_METHYLATION;
  const masks = buildMethylationMasks(seq, topology, methState);

  let maxRecLen = 0;
  for (const e of candidateEnzymes) {
    if (e.recognitionSeq.length > maxRecLen) maxRecLen = e.recognitionSeq.length;
  }
  const searchStr =
    topology === "circular" ? seq + seq.slice(0, Math.min(len, Math.max(0, maxRecLen - 1))) : seq;

  const allSites: CutSite[] = [];

  for (const enzyme of candidateEnzymes) {
    const rec = enzyme.recognitionSeq.toUpperCase();
    const recLen = rec.length;
    if (recLen === 0 || recLen > len) continue;
    const rcRec = reverseComplement(rec, false);
    const hasUpstream =
      enzyme.upstreamTopCutOffset !== undefined && enzyme.upstreamBottomCutOffset !== undefined;
    const isSymmetricDualPalindrome =
      hasUpstream &&
      rcRec === rec &&
      recLen - enzyme.bottomCutOffset === enzyme.upstreamTopCutOffset &&
      recLen - enzyme.topCutOffset === enzyme.upstreamBottomCutOffset;

    const maxStart = topology === "circular" ? len : len - recLen + 1;
    const enzymeHits: CutSite[] = [];

    const emitCut = (
      recStart: number,
      strand: 1 | -1,
      topOffset: number,
      bottomOffset: number,
    ) => {
      const recEndRaw = recStart + recLen;
      const rawTopCut =
        strand === 1 ? recStart + topOffset : recEndRaw - bottomOffset;
      const rawBottomCut =
        strand === 1 ? recStart + bottomOffset : recEndRaw - topOffset;

      if (topology === "linear") {
        // Non-nicking dsDNA enzymes cannot cleave flush at a linear terminus (pos <= 0 or >= len)
        const isNicking =
          enzyme.enzymeClass === "Nicking" || enzyme.nickingStrand !== undefined;
        if (
          isNicking
            ? rawTopCut < 0 || rawTopCut > len || rawBottomCut < 0 || rawBottomCut > len
            : rawTopCut <= 0 || rawTopCut >= len || rawBottomCut <= 0 || rawBottomCut >= len
        ) {
          return;
        }
      }

      const topCut = topology === "circular" ? mod(rawTopCut, len) : rawTopCut;
      const bottomCut = topology === "circular" ? mod(rawBottomCut, len) : rawBottomCut;
      const recEnd =
        topology === "circular" && recEndRaw > len ? mod(recEndRaw, len) : recEndRaw;
      const wrapsOrigin =
        topology === "circular" &&
        (recEndRaw > len ||
          rawTopCut < 0 ||
          rawTopCut >= len ||
          rawBottomCut < 0 ||
          rawBottomCut >= len ||
          (rawTopCut < rawBottomCut && topCut > bottomCut) ||
          (rawBottomCut < rawTopCut && bottomCut > topCut));

      let overhang: OverhangInfo;
      if (enzyme.overhangType === "blunt" || rawTopCut === rawBottomCut) {
        overhang = {
          type: "blunt",
          sequence: "",
          length: 0,
          enzymeName: enzyme.name,
        };
      } else if (rawTopCut < rawBottomCut) {
        const ohSeq = sliceCircular(seq, rawTopCut, rawBottomCut, topology);
        overhang = {
          type: "5_prime",
          sequence: ohSeq,
          length: ohSeq.length,
          enzymeName: enzyme.name,
        };
      } else {
        const ohSeq = sliceCircular(seq, rawBottomCut, rawTopCut, topology);
        overhang = {
          type: "3_prime",
          sequence: ohSeq,
          length: ohSeq.length,
          enzymeName: enzyme.name,
        };
      }

      const meth = evaluateSiteMethylation(
        recStart,
        recLen,
        enzyme.methylation,
        methState,
        masks,
        rec,
        strand,
      );

      enzymeHits.push({
        enzymeName: enzyme.name,
        recognitionSeq: rec,
        recognitionStart: recStart,
        recognitionEnd: recEnd,
        topCut,
        bottomCut,
        strand,
        wrapsOrigin,
        overhang,
        methylationBlocked: meth.blocked,
        methylationWarnings: meth.warnings,
      });
    };

    const addSite = (recStart: number, strand: 1 | -1) => {
      emitCut(recStart, strand, enzyme.topCutOffset, enzyme.bottomCutOffset);
      if (hasUpstream && !isSymmetricDualPalindrome) {
        emitCut(
          recStart,
          strand,
          enzyme.upstreamTopCutOffset!,
          enzyme.upstreamBottomCutOffset!,
        );
      }
    };

    // Forward strand scan
    const fwdPositions = findPatternPositions(searchStr, rec, maxStart);
    for (const pos of fwdPositions) {
      addSite(pos, 1);
    }

    // Reverse strand scan for asymmetric enzymes (including palindromic recognition sequences with asymmetric cleavage)
    if (!enzyme.isPalindromic) {
      const revPositions =
        rcRec === rec ? fwdPositions : findPatternPositions(searchStr, rcRec, maxStart);
      for (const pos of revPositions) {
        addSite(pos, -1);
      }
    }

    if (enzymeHits.length === 0) continue;

    const unblockedCount = enzymeHits.filter((s) => !s.methylationBlocked).length;
    for (const hit of enzymeHits) {
      hit.totalCutsForEnzyme = unblockedCount;
    }

    if (uniqueOnly && unblockedCount !== 1) continue;
    if (minCuts !== undefined && unblockedCount < minCuts) continue;
    if (maxCuts !== undefined && unblockedCount > maxCuts) continue;

    for (const hit of enzymeHits) {
      if (!includeBlocked && hit.methylationBlocked) continue;
      allSites.push(hit);
    }
  }

  allSites.sort(
    (a, b) =>
      a.topCut - b.topCut ||
      a.bottomCut - b.bottomCut ||
      a.recognitionStart - b.recognitionStart ||
      a.enzymeName.localeCompare(b.enzymeName),
  );
  return allSites;
}

export interface SimulateDigestOptions {
  /** Custom enzyme database (defaults to `REBASE_ENZYMES`). */
  enzymes?: readonly RestrictionEnzyme[];
  /** Whether to respect construct Dam/Dcm/CpG methylation blocking (default: true). */
  respectMethylation?: boolean;
  /** Override methylation state explicitly. */
  methylationOverride?: MethylationState;
}

/**
 * Compute the effective signed overhang offset at a cut boundary after accounting
 * for any neighboring bottom-strand cleavages that fall inside `[topCut, bottomCut)`.
 */
function computeClippedOverhangDelta(
  cut: CutSite,
  bottomCuts: readonly number[],
  seqLen: number,
  topology: Topology,
  allowZeroClip = true,
): number {
  const delta = signedOverhangOffset(cut);
  if (delta === 0) return 0;

  if (delta > 0) {
    let minDist = delta;
    for (const b of bottomCuts) {
      const d = topology === "circular" ? mod(b - cut.topCut, seqLen) : b - cut.topCut;
      if ((allowZeroClip ? d >= 0 : d > 0) && d < minDist) {
        minDist = d;
      }
    }
    return minDist;
  }

  let minDist = -delta;
  for (const b of bottomCuts) {
    const d = topology === "circular" ? mod(cut.topCut - b, seqLen) : cut.topCut - b;
    if ((allowZeroClip ? d >= 0 : d > 0) && d < minDist) {
      minDist = d;
    }
  }
  return -minDist;
}

/**
 * Derive the 5'->3' single-stranded overhang on the left or right end of a digested fragment,
 * clipping against neighboring bottom-strand cuts and fragment length.
 */
function makeFragmentEnd(
  cut: CutSite,
  side: "left" | "right",
  seq: string,
  topology: Topology,
  bottomCuts: readonly number[],
  fragLen: number,
  includeStrand: boolean,
  allowZeroClip = true,
): OverhangEnd {
  const strandMeta =
    cut.strand === -1
      ? { strand: -1 as const }
      : includeStrand
        ? { strand: cut.strand }
        : {};

  let effDelta = computeClippedOverhangDelta(cut, bottomCuts, seq.length, topology, allowZeroClip);
  if (side === "left" && effDelta > 0 && effDelta > fragLen) {
    effDelta = fragLen;
  } else if (side === "right" && effDelta < 0 && -effDelta > fragLen) {
    effDelta = -fragLen;
  }

  if (effDelta === 0) {
    return {
      type: "blunt",
      sequence: "",
      length: 0,
      enzymeName: cut.enzymeName,
      ...strandMeta,
    };
  }
  if (effDelta > 0) {
    const ohTopSeq = sliceCircular(seq, cut.topCut, cut.topCut + effDelta, topology);
    // Top strand protrudes on the left end (5'->3' = ohTopSeq);
    // Bottom strand protrudes on the right end (5'->3' = revComp(ohTopSeq)).
    return {
      type: "5_prime",
      sequence: side === "left" ? ohTopSeq : reverseComplement(ohTopSeq, false),
      length: ohTopSeq.length,
      enzymeName: cut.enzymeName,
      ...strandMeta,
    };
  }
  // 3_prime overhang:
  // Bottom strand protrudes on the left end (5'->3' = revComp(ohTopSeq));
  // Top strand protrudes on the right end (5'->3' = ohTopSeq).
  const ohTopSeq = sliceCircular(seq, cut.topCut + effDelta, cut.topCut, topology);
  return {
    type: "3_prime",
    sequence: side === "right" ? ohTopSeq : reverseComplement(ohTopSeq, false),
    length: ohTopSeq.length,
    enzymeName: cut.enzymeName,
    ...strandMeta,
  };
}

function signedOverhangOffset(cut: CutSite): number {
  if (cut.overhang.type === "blunt" || cut.overhang.length === 0) return 0;
  return cut.overhang.type === "5_prime" ? cut.overhang.length : -cut.overhang.length;
}

interface MergedDigestCut {
  topCut: number;
  /** Cut defining the right end of the upstream fragment ending at `topCut` (leftmost bottomCut). */
  leftFragRightCut: CutSite;
  /** Cut defining the left end of the downstream fragment starting at `topCut` (rightmost bottomCut). */
  rightFragLeftCut: CutSite;
}

/**
 * Simulate an in-silico restriction digest of a circular or linear construct.
 * Returns exact `DigestFragment[]` with overhangs, coordinates, wrap-around flags, and GC%.
 */
export function simulateDigest(
  construct: Pick<Construct, "sequence" | "topology"> & {
    moleculeType?: Construct["moleculeType"];
    metadata?: { methylation?: MethylationState };
  },
  enzymeNames: readonly string[],
  options: SimulateDigestOptions = {},
): DigestFragment[] {
  if (construct.moleculeType === "protein") return [];
  const seq = construct.sequence.replace(/\s+/g, "").toUpperCase();
  const len = seq.length;
  if (len === 0) return [];

  const respectMethylation = options.respectMethylation ?? true;
  // When respectMethylation is false, disable methylation blocking via includeBlocked: true
  // rather than forcing dam/dcm/cpg=false (which would falsely block DpnI and other
  // modification-dependent enzymes that REQUIRE methylation).
  const resolvedEnzymes =
    enzymeNames.length > 0 ? resolveEnzymes(enzymeNames, options.enzymes) : [];
  const typeIISEnzymes = new Set(
    resolvedEnzymes.filter((e) => e.enzymeClass === "TypeIIS").map((e) => e.name),
  );

  const rawCuts =
    enzymeNames.length > 0
      ? findRestrictionSites(construct, {
          enzymes: options.enzymes,
          enzymeNames,
          includeBlocked: !respectMethylation,
          includeNicking: false,
          methylationOverride: options.methylationOverride,
        })
      : [];

  // Filter linear edge hits whose top or bottom strand cleavage falls on/past a DNA terminus,
  // and merge cuts sharing the same `topCut` (e.g. FseI+HaeIII or EcoRI+XmnI) without emitting 0-bp fragments.
  const activeCuts: CutSite[] = [];
  const cutGroups: MergedDigestCut[] = [];
  for (const cut of rawCuts) {
    if (
      construct.topology === "linear" &&
      (cut.topCut <= 0 || cut.topCut >= len || cut.bottomCut <= 0 || cut.bottomCut >= len)
    ) {
      continue;
    }
    activeCuts.push(cut);
    const last = cutGroups[cutGroups.length - 1];
    if (last && last.topCut === cut.topCut) {
      if (signedOverhangOffset(cut) < signedOverhangOffset(last.leftFragRightCut)) {
        last.leftFragRightCut = cut;
      }
      if (signedOverhangOffset(cut) > signedOverhangOffset(last.rightFragLeftCut)) {
        last.rightFragLeftCut = cut;
      }
    } else {
      cutGroups.push({
        topCut: cut.topCut,
        leftFragRightCut: cut,
        rightFragLeftCut: cut,
      });
    }
  }

  const bottomCuts = activeCuts.map((c) => c.bottomCut);

  // Uncut construct (0 active double-strand cuts)
  if (cutGroups.length === 0) {
    return [
      {
        index: 0,
        length: len,
        start: 0,
        end: len,
        wrapsOrigin: false,
        sequence: seq,
        leftEnd: { ...BLUNT_END },
        rightEnd: { ...BLUNT_END },
        gcPercent: Number(gcContent(seq).toFixed(2)),
      },
    ];
  }

  const fragments: DigestFragment[] = [];

  if (construct.topology === "circular") {
    if (cutGroups.length === 1) {
      const group = cutGroups[0];
      const groupMerged = group.leftFragRightCut !== group.rightFragLeftCut;
      const fragSeq = seq.slice(group.topCut) + seq.slice(0, group.topCut);
      fragments.push({
        index: 0,
        length: fragSeq.length,
        start: group.topCut,
        end: group.topCut === 0 ? len : group.topCut,
        wrapsOrigin: group.topCut > 0,
        sequence: fragSeq,
        leftEnd: makeFragmentEnd(
          group.rightFragLeftCut,
          "left",
          seq,
          "circular",
          bottomCuts,
          fragSeq.length,
          typeIISEnzymes.has(group.rightFragLeftCut.enzymeName),
          !groupMerged,
        ),
        rightEnd: makeFragmentEnd(
          group.leftFragRightCut,
          "right",
          seq,
          "circular",
          bottomCuts,
          fragSeq.length,
          typeIISEnzymes.has(group.leftFragRightCut.enzymeName),
          !groupMerged,
        ),
        leftEnzyme: group.rightFragLeftCut.enzymeName,
        rightEnzyme: group.leftFragRightCut.enzymeName,
        gcPercent: Number(gcContent(fragSeq).toFixed(2)),
      });
      return fragments;
    }

    for (let i = 0; i < cutGroups.length; i++) {
      const leftGroup = cutGroups[i];
      const rightGroup = cutGroups[(i + 1) % cutGroups.length];
      const leftGroupMerged = leftGroup.leftFragRightCut !== leftGroup.rightFragLeftCut;
      const rightGroupMerged = rightGroup.leftFragRightCut !== rightGroup.rightFragLeftCut;
      const start = leftGroup.topCut;
      const rawEnd = rightGroup.topCut;
      const isLast = i === cutGroups.length - 1;
      const wrapsOrigin = isLast && rawEnd > 0 && rawEnd <= start;
      const end = isLast && rawEnd === 0 ? len : rawEnd;
      const fragSeq = wrapsOrigin ? seq.slice(start) + seq.slice(0, end) : seq.slice(start, end);

      fragments.push({
        index: i,
        length: fragSeq.length,
        start,
        end,
        wrapsOrigin,
        sequence: fragSeq,
        leftEnd: makeFragmentEnd(
          leftGroup.rightFragLeftCut,
          "left",
          seq,
          "circular",
          bottomCuts,
          fragSeq.length,
          typeIISEnzymes.has(leftGroup.rightFragLeftCut.enzymeName),
          !leftGroupMerged,
        ),
        rightEnd: makeFragmentEnd(
          rightGroup.leftFragRightCut,
          "right",
          seq,
          "circular",
          bottomCuts,
          fragSeq.length,
          typeIISEnzymes.has(rightGroup.leftFragRightCut.enzymeName),
          !rightGroupMerged,
        ),
        leftEnzyme: leftGroup.rightFragLeftCut.enzymeName,
        rightEnzyme: rightGroup.leftFragRightCut.enzymeName,
        gcPercent: Number(gcContent(fragSeq).toFixed(2)),
      });
    }
    return fragments;
  }

  // Linear construct: k distinct top-strand cut sites yield k + 1 fragments
  let prevPos = 0;
  let prevCut: CutSite | undefined;
  let prevGroupMerged = false;

  for (let i = 0; i <= cutGroups.length; i++) {
    const nextGroup = i < cutGroups.length ? cutGroups[i] : undefined;
    const nextGroupMerged =
      nextGroup !== undefined &&
      nextGroup.leftFragRightCut !== nextGroup.rightFragLeftCut;
    const nextPos = nextGroup ? nextGroup.topCut : len;
    const fragSeq = seq.slice(prevPos, nextPos);

    fragments.push({
      index: i,
      length: fragSeq.length,
      start: prevPos,
      end: nextPos,
      wrapsOrigin: false,
      sequence: fragSeq,
      leftEnd: prevCut
        ? makeFragmentEnd(
            prevCut,
            "left",
            seq,
            "linear",
            bottomCuts,
            fragSeq.length,
            typeIISEnzymes.has(prevCut.enzymeName),
            !prevGroupMerged,
          )
        : { ...BLUNT_END },
      rightEnd: nextGroup
        ? makeFragmentEnd(
            nextGroup.leftFragRightCut,
            "right",
            seq,
            "linear",
            bottomCuts,
            fragSeq.length,
            typeIISEnzymes.has(nextGroup.leftFragRightCut.enzymeName),
            !nextGroupMerged,
          )
        : { ...BLUNT_END },
      leftEnzyme: prevCut?.enzymeName,
      rightEnzyme: nextGroup?.leftFragRightCut.enzymeName,
      gcPercent: Number(gcContent(fragSeq).toFixed(2)),
    });

    prevPos = nextPos;
    prevCut = nextGroup?.rightFragLeftCut;
    prevGroupMerged = nextGroupMerged;
  }

  return fragments;
}
