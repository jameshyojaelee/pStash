/**
 * DNA methylation site detection (Dam: GATC, Dcm: CCWGG, CpG: CG)
 * and fast circular-aware overlap checking for restriction enzyme sensitivity.
 */

import type { MethylationState, Topology } from "../types/construct";
import type { MethylationSensitivity } from "../types/enzymes";

export type MethylationSiteType = "dam" | "dcm" | "cpg";

export interface MethylationSite {
  type: MethylationSiteType;
  /** 0-indexed start of recognition motif on the sequence. */
  start: number;
  /** 0-indexed exclusive end of recognition motif (wraps if wrapsOrigin is true). */
  end: number;
  length: number;
  motif: string;
  matchedSequence: string;
  /** 0-indexed positions on the construct where methylation occurs (top & bottom strand positions). */
  methylatedPositions: number[];
  wrapsOrigin: boolean;
}

export interface MethylationMasks {
  length: number;
  dam: Uint8Array;
  dcm: Uint8Array;
  cpg: Uint8Array;
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

/**
 * Locate Dam (GATC), Dcm (CCWGG), and CpG (CG) methylation sites on circular or linear DNA.
 */
export function detectMethylationSites(
  seq: string,
  topology: Topology = "linear",
  types: MethylationSiteType[] = ["dam", "dcm", "cpg"],
): MethylationSite[] {
  const upper = seq.toUpperCase();
  const len = upper.length;
  if (len === 0) return [];

  const typeSet = new Set(types);
  const sites: MethylationSite[] = [];
  const maxMotifLen = 5;
  const searchStr =
    topology === "circular" ? upper + upper.slice(0, Math.min(len, maxMotifLen - 1)) : upper;

  // Dam: GATC (methylated at A on pos+1 and T-opposite-A on pos+2)
  if (typeSet.has("dam") && len >= 4) {
    const limit = topology === "circular" ? len : len - 3;
    for (let i = 0; i < limit; i++) {
      if (
        searchStr[i] === "G" &&
        searchStr[i + 1] === "A" &&
        searchStr[i + 2] === "T" &&
        searchStr[i + 3] === "C"
      ) {
        const wrapsOrigin = i + 4 > len;
        sites.push({
          type: "dam",
          start: i,
          end: wrapsOrigin ? mod(i + 4, len) : i + 4,
          length: 4,
          motif: "GATC",
          matchedSequence: "GATC",
          methylatedPositions: [mod(i + 1, len), mod(i + 2, len)],
          wrapsOrigin,
        });
      }
    }
  }

  // Dcm: CCWGG (CCAGG or CCTGG; methylated at inner C pos+1 and opposite G pos+3)
  if (typeSet.has("dcm") && len >= 5) {
    const limit = topology === "circular" ? len : len - 4;
    for (let i = 0; i < limit; i++) {
      if (
        searchStr[i] === "C" &&
        searchStr[i + 1] === "C" &&
        (searchStr[i + 2] === "A" || searchStr[i + 2] === "T") &&
        searchStr[i + 3] === "G" &&
        searchStr[i + 4] === "G"
      ) {
        const wrapsOrigin = i + 5 > len;
        sites.push({
          type: "dcm",
          start: i,
          end: wrapsOrigin ? mod(i + 5, len) : i + 5,
          length: 5,
          motif: "CCWGG",
          matchedSequence: searchStr.slice(i, i + 5),
          methylatedPositions: [mod(i + 1, len), mod(i + 3, len)],
          wrapsOrigin,
        });
      }
    }
  }

  // CpG: CG (methylated at C pos+0 and opposite G pos+1)
  if (typeSet.has("cpg") && len >= 2) {
    const limit = topology === "circular" ? len : len - 1;
    for (let i = 0; i < limit; i++) {
      if (searchStr[i] === "C" && searchStr[i + 1] === "G") {
        const wrapsOrigin = i + 2 > len;
        sites.push({
          type: "cpg",
          start: i,
          end: wrapsOrigin ? mod(i + 2, len) : i + 2,
          length: 2,
          motif: "CG",
          matchedSequence: "CG",
          methylatedPositions: [i, mod(i + 1, len)],
          wrapsOrigin,
        });
      }
    }
  }

  sites.sort((a, b) => a.start - b.start || a.type.localeCompare(b.type));
  return sites;
}

/**
 * Precompute O(1)-lookup methylated position masks for Dam, Dcm, and CpG on a sequence.
 */
export function buildMethylationMasks(
  seq: string,
  topology: Topology,
  state: MethylationState,
): MethylationMasks {
  const len = seq.length;
  const dam = new Uint8Array(len);
  const dcm = new Uint8Array(len);
  const cpg = new Uint8Array(len);

  const activeTypes: MethylationSiteType[] = [];
  if (state.dam) activeTypes.push("dam");
  if (state.dcm) activeTypes.push("dcm");
  if (state.cpg) activeTypes.push("cpg");

  if (activeTypes.length === 0 || len === 0) {
    return { length: len, dam, dcm, cpg };
  }

  const sites = detectMethylationSites(seq, topology, activeTypes);
  for (const site of sites) {
    const mask = site.type === "dam" ? dam : site.type === "dcm" ? dcm : cpg;
    for (const pos of site.methylatedPositions) {
      mask[pos] = 1;
    }
  }

  return { length: len, dam, dcm, cpg };
}

/**
 * Evaluate whether a restriction enzyme recognition site `[recStart, recStart + recLength)`
 * is blocked or impaired by the construct's active methylation masks (or blocked due to
 * missing required methylation for modification-dependent enzymes like DpnI).
 *
 * When `recognitionSeq` is provided, non-contacted `N` spacer positions inside interrupted
 * palindromes (e.g. BstXI `CCANNNNNNTGG`, SfiI `GGCCNNNNNGGCC`) are ignored so methylation
 * solely within the `N` spacer does not trigger false-positive blocking.
 */
export function evaluateSiteMethylation(
  recStart: number,
  recLength: number,
  sensitivity: MethylationSensitivity,
  state: MethylationState,
  masks: MethylationMasks,
  recognitionSeq?: string,
  strand: 1 | -1 = 1,
): { blocked: boolean; warnings: MethylationSiteType[] } {
  const len = masks.length;
  if (len === 0) return { blocked: false, warnings: [] };

  let blocked = false;
  const warnings: MethylationSiteType[] = [];
  const normRec = recognitionSeq ? recognitionSeq.toUpperCase() : undefined;

  const isNonContactedSpacer = (offset: number): boolean => {
    if (!normRec || normRec.length !== recLength) return false;
    const motifIdx = strand === -1 ? recLength - 1 - offset : offset;
    return normRec[motifIdx] === "N";
  };

  const checkType = (
    type: MethylationSiteType,
    active: boolean,
    level: "blocked" | "impaired" | "insensitive" | "required" | undefined,
    mask: Uint8Array,
  ) => {
    if (!level || level === "insensitive") return;

    if (level === "required") {
      // Modification-dependent endonucleases (e.g. DpnI, GlaI, FspEI, LpnPI, MspJI, PvuRts1I, SgeI)
      // require methylation at specific target base(s) in the recognition site; unmethylated DNA is blocked.
      if (!active) {
        blocked = true;
        warnings.push(type);
        return;
      }
      if (type === "cpg" && normRec && normRec.length === recLength) {
        // Position-specific CpG 5-mC requirement:
        // - MspJI (mCNNR), SgeI (mCNNG), PvuRts1I (mCN11G) require methylated C specifically at motif pos 0.
        // - Other CpG-required enzymes (FspEI CC, LpnPI CCDG, GlaI GCGC) require a methylated C position,
        //   not merely a downstream G overlapping an unrelated CpG.
        if (normRec.startsWith("CN")) {
          const targetOffset = strand === -1 ? recLength - 1 : 0;
          const idx = (recStart + targetOffset) % len;
          if (mask[idx] === 1) return;
          blocked = true;
          warnings.push(type);
          return;
        }
        for (let offset = 0; offset < recLength; offset++) {
          if (isNonContactedSpacer(offset)) continue;
          const motifIdx = strand === -1 ? recLength - 1 - offset : offset;
          if (normRec[motifIdx] !== "C") continue;
          const idx = (recStart + offset) % len;
          if (mask[idx] === 1) return;
        }
        blocked = true;
        warnings.push(type);
        return;
      }
      for (let offset = 0; offset < recLength; offset++) {
        if (isNonContactedSpacer(offset)) continue;
        const idx = (recStart + offset) % len;
        if (mask[idx] === 1) {
          return;
        }
      }
      blocked = true;
      warnings.push(type);
      return;
    }

    if (!active) return;
    for (let offset = 0; offset < recLength; offset++) {
      if (isNonContactedSpacer(offset)) continue;
      const idx = (recStart + offset) % len;
      if (mask[idx] === 1) {
        warnings.push(type);
        if (level === "blocked") {
          blocked = true;
        }
        return;
      }
    }
  };

  checkType("dam", state.dam, sensitivity.dam, masks.dam);
  checkType("dcm", state.dcm, sensitivity.dcm, masks.dcm);
  checkType("cpg", state.cpg, sensitivity.cpg, masks.cpg);

  return { blocked, warnings };
}
