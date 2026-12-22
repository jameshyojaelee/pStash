/**
 * CRISPR guide RNA designer supporting SpCas9, SaCas9, Cas12a, SpRY, and xCas9
 * with Doench 2016 Rule Set 2 scoring, seed-weighted local off-target screening,
 * hairpin/self-complementarity analysis, CBE/ABE base-editing window prediction,
 * and ready-to-order duplex cloning oligo generation.
 */

import {
  CAS_ENZYMES,
  CRISPR_CLONING_VECTORS,
  scoreDoenchRS2,
  type CasEnzymeSpec,
} from "@pstash/bio-data";
import type { Construct, CrisprGuide, Feature } from "../types/construct";
import type {
  CasEnzymeType,
  CrisprOptions,
  CrisprResult,
} from "../types/crispr";
import {
  gcContent,
  iupacMatches,
  reverseComplement,
} from "../sequence/iupac";
import {
  classifySingleSubstitution,
  indexCodingFeatures,
} from "../alignment/variant-classifier";
import { designCas13Guides, isCas13Enzyme } from "./cas13";

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function extractWindow(
  seq: string,
  start: number,
  end: number,
  circular: boolean,
): string {
  const n = seq.length;
  const len = end - start;
  if (len <= 0 || n === 0) return "";

  if (!circular && start >= 0 && end <= n) {
    return seq.slice(start, end);
  }
  if (circular && start >= 0 && end <= n) {
    return seq.slice(start, end);
  }

  let out = "";
  for (let i = start; i < end; i++) {
    if (circular) {
      out += seq[mod(i, n)];
    } else if (i < 0 || i >= n) {
      out += "N";
    } else {
      out += seq[i];
    }
  }
  return out;
}

interface PamSite {
  /** 0-indexed start of spacer on forward construct strand. */
  start: number;
  /** 0-indexed exclusive end of spacer on forward construct strand (mod N if wrapping). */
  end: number;
  strand: 1 | -1;
  spacer: string;
  pam: string;
  cutPosition: number;
}

/**
 * Scan the entire construct on both +1 and -1 strands for all PAM-adjacent protospacers.
 */
function scanAllPamSites(
  seq: string,
  spec: CasEnzymeSpec,
  circular: boolean,
): PamSite[] {
  const n = seq.length;
  const L = spec.spacerLength;
  const P = spec.pam.length;
  if (n < L + P) return [];

  const sites: PamSite[] = [];
  const is3Prime = spec.pamSide === "3_prime";

  for (let s = 0; s < n; s++) {
    // 1. Forward strand (+1)
    if (is3Prime) {
      // [spacer: s..s+L][PAM: s+L..s+L+P]
      if (circular || s + L + P <= n) {
        const pam = extractWindow(seq, s + L, s + L + P, circular);
        if (iupacMatches(spec.pam, pam)) {
          const spacer = extractWindow(seq, s, s + L, circular);
          if (/^[ACGT]+$/.test(spacer)) {
            const rawEnd = s + L;
            const end = circular && rawEnd > n ? mod(rawEnd, n) : rawEnd;
            const cutPos = circular
              ? mod(s + L + spec.cutOffsetFromPam, n)
              : Math.max(0, Math.min(n, s + L + spec.cutOffsetFromPam));
            sites.push({
              start: s,
              end,
              strand: 1,
              spacer,
              pam,
              cutPosition: cutPos,
            });
          }
        }
      }
    } else {
      // 5_prime PAM: [PAM: s-P..s][spacer: s..s+L]
      if (circular || (s - P >= 0 && s + L <= n)) {
        const pam = extractWindow(seq, s - P, s, circular);
        if (iupacMatches(spec.pam, pam)) {
          const spacer = extractWindow(seq, s, s + L, circular);
          if (/^[ACGT]+$/.test(spacer)) {
            const rawEnd = s + L;
            const end = circular && rawEnd > n ? mod(rawEnd, n) : rawEnd;
            const cutPos = circular
              ? mod(s + spec.cutOffsetFromPam, n)
              : Math.max(0, Math.min(n, s + spec.cutOffsetFromPam));
            sites.push({
              start: s,
              end,
              strand: 1,
              spacer,
              pam,
              cutPosition: cutPos,
            });
          }
        }
      }
    }

    // 2. Reverse strand (-1)
    if (is3Prime) {
      // On forward strand: [RC(PAM): s-P..s][RC(spacer): s..s+L]
      if (circular || (s - P >= 0 && s + L <= n)) {
        const rawPam = extractWindow(seq, s - P, s, circular);
        const pam = reverseComplement(rawPam, false);
        if (iupacMatches(spec.pam, pam)) {
          const spacer = reverseComplement(extractWindow(seq, s, s + L, circular), false);
          if (/^[ACGT]+$/.test(spacer)) {
            const rawEnd = s + L;
            const end = circular && rawEnd > n ? mod(rawEnd, n) : rawEnd;
            const cutPos = circular
              ? mod(s - spec.cutOffsetFromPam, n)
              : Math.max(0, Math.min(n, s - spec.cutOffsetFromPam));
            sites.push({
              start: s,
              end,
              strand: -1,
              spacer,
              pam,
              cutPosition: cutPos,
            });
          }
        }
      }
    } else {
      // 5_prime PAM on -1 strand: forward [RC(spacer): s..s+L][RC(PAM): s+L..s+L+P]
      if (circular || s + L + P <= n) {
        const rawPam = extractWindow(seq, s + L, s + L + P, circular);
        const pam = reverseComplement(rawPam, false);
        if (iupacMatches(spec.pam, pam)) {
          const spacer = reverseComplement(extractWindow(seq, s, s + L, circular), false);
          if (/^[ACGT]+$/.test(spacer)) {
            const rawEnd = s + L;
            const end = circular && rawEnd > n ? mod(rawEnd, n) : rawEnd;
            const cutPos = circular
              ? mod(s + L - spec.cutOffsetFromPam, n)
              : Math.max(0, Math.min(n, s + L - spec.cutOffsetFromPam));
            sites.push({
              start: s,
              end,
              strand: -1,
              spacer,
              pam,
              cutPosition: cutPos,
            });
          }
        }
      }
    }
  }

  return sites;
}

/**
 * Compute the 30-nt Doench 2016 context string for a PAM site and return its Rule Set 2 score (0-100).
 */
function scoreGuideOnTarget(
  seq: string,
  site: PamSite,
  spec: CasEnzymeSpec,
  circular: boolean,
): number {
  const L = spec.spacerLength;

  if (spec.pamSide === "3_prime" && L === 20) {
    // Canonical 30-mer: 4 bp upstream + 20 bp spacer + 3 bp PAM + 3 bp downstream
    let context30: string;
    if (site.strand === 1) {
      context30 = extractWindow(seq, site.start - 4, site.start + 26, circular);
    } else {
      context30 = reverseComplement(
        extractWindow(seq, site.start - 6, site.start + 24, circular),
        false,
      );
    }
    return scoreDoenchRS2(context30);
  }

  if (spec.pamSide === "3_prime" && L > 20) {
    // e.g. SaCas9 (21-nt spacer): align the 20 PAM-proximal spacer bases into Doench [4..23]
    const shift = L - 20;
    let context30: string;
    if (site.strand === 1) {
      context30 = extractWindow(
        seq,
        site.start + shift - 4,
        site.start + shift + 26,
        circular,
      );
    } else {
      context30 = reverseComplement(
        extractWindow(seq, site.start - 6, site.start + 24, circular),
        false,
      );
    }
    return scoreDoenchRS2(context30);
  }

  // 5'-PAM Cas12a (23-nt spacer): reverse the 20-nt PAM-proximal core so Cas12a's 5' seed
  // aligns with Doench's PAM-proximal positions [16..23] instead of the PAM-distal end,
  // and incorporate 5' TTTV PAM preference (TTTC/TTTG slightly preferred over TTTA) + distal 21-23 checks.
  const reversedCore20 = site.spacer.slice(0, 20).split("").reverse().join("");
  const baseScore = scoreDoenchRS2(`NNNN${reversedCore20}NNNNNN`);
  const pamAdjust = site.pam === "TTTC" || site.pam === "TTTG" ? 1.5 : site.pam === "TTTA" ? -1.5 : 0;
  const tail3 = site.spacer.slice(20);
  const tailPenalty = tail3 === "TTT" || tail3 === "GGG" ? -2.0 : 0;
  return Math.max(0, Math.min(100, Math.round((baseScore + pamAdjust + tailPenalty) * 10) / 10));
}

/**
 * Estimate spacer self-complementarity / hairpin & scaffold interference risk (0-100).
 * 0 indicates no significant stem-loop (>= 4 bp); higher values indicate stronger secondary structure.
 */
export function computeSelfComplementarityScore(
  spacer: string,
  casEnzyme: CasEnzymeType,
): number {
  const len = spacer.length;
  let maxInternalStem = 0;

  // Check internal reverse-complement stems separated by a loop of >= 3 nt
  for (let stemLen = 4; stemLen <= Math.min(9, Math.floor((len - 3) / 2)); stemLen++) {
    let found = false;
    for (let i = 0; i <= len - 2 * stemLen - 3; i++) {
      const left = spacer.slice(i, i + stemLen);
      const rcLeft = reverseComplement(left, false);
      const searchRegion = spacer.slice(i + stemLen + 3);
      if (searchRegion.includes(rcLeft)) {
        found = true;
        break;
      }
    }
    if (found) {
      maxInternalStem = stemLen;
    } else {
      break;
    }
  }

  // Check complementarity against proximal sgRNA/crRNA scaffold repeat handle
  const scaffoldHandle =
    casEnzyme === "Cas12a"
      ? "TAATTTCTACTAAGTGTAGAT"
      : casEnzyme === "SaCas9"
        ? "GTTTTAGTACTCTGGAAACAG"
        : "GTTTTAGAGCTAGAAATAGC";
  let maxScaffoldStem = 0;
  for (let stemLen = 4; stemLen <= 9; stemLen++) {
    let found = false;
    for (let i = 0; i <= len - stemLen; i++) {
      const rcSub = reverseComplement(spacer.slice(i, i + stemLen), false);
      if (scaffoldHandle.includes(rcSub)) {
        found = true;
        break;
      }
    }
    if (found) {
      maxScaffoldStem = stemLen;
    } else {
      break;
    }
  }

  let score = 0;
  if (maxInternalStem >= 4) {
    score += (maxInternalStem - 3) * 18;
  }
  if (maxScaffoldStem >= 5) {
    score += (maxScaffoldStem - 4) * 14;
  }
  return Math.min(100, Math.round(score));
}

/**
 * Pigeonhole 4-partition index over all PAM sites on the construct for exact <= 3 mismatch
 * off-target screening in O(1) amortized time per candidate guide.
 */
class OffTargetIndex {
  private readonly sites: PamSite[];
  private readonly blockLen: number;
  private readonly tables: Array<Map<string, number[]>>;
  private readonly pamSide: "3_prime" | "5_prime";
  private readonly seenStamp: Int32Array;
  private stamp = 0;

  constructor(sites: PamSite[], spacerLength: number, pamSide: "3_prime" | "5_prime") {
    this.sites = sites;
    this.pamSide = pamSide;
    this.blockLen = Math.max(3, Math.floor(spacerLength / 4));
    this.tables = [new Map(), new Map(), new Map(), new Map()];
    this.seenStamp = new Int32Array(sites.length);

    for (let idx = 0; idx < sites.length; idx++) {
      const sp = sites[idx].spacer;
      for (let b = 0; b < 4; b++) {
        const key = sp.slice(b * this.blockLen, (b + 1) * this.blockLen);
        let bucket = this.tables[b].get(key);
        if (!bucket) {
          bucket = [idx];
          this.tables[b].set(key, bucket);
        } else {
          bucket.push(idx);
        }
      }
    }
  }

  /**
   * Compute seed-weighted local off-target specificity score in [0, 100] (100 = unique site).
   */
  scoreSpecificity(candidate: PamSite): { specificityScore: number; offTargetHits: number } {
    const sp = candidate.spacer;
    const L = sp.length;
    const stamp = ++this.stamp;
    const seenStamp = this.seenStamp;
    let totalRisk = 0;
    let offTargetHits = 0;

    for (let b = 0; b < 4; b++) {
      const key = sp.slice(b * this.blockLen, (b + 1) * this.blockLen);
      const bucket = this.tables[b].get(key);
      if (!bucket) continue;

      for (let i = 0; i < bucket.length; i++) {
        const siteIdx = bucket[i];
        if (seenStamp[siteIdx] === stamp) continue;
        seenStamp[siteIdx] = stamp;

        const other = this.sites[siteIdx];
        if (other.start === candidate.start && other.strand === candidate.strand) {
          continue;
        }

        // Count mismatches (up to 3) and apply seed-weighted CFD/Hsu attenuation
        let mm = 0;
        let hitRisk = 1.0;
        const otherSp = other.spacer;
        for (let p = 0; p < L; p++) {
          if (sp[p] !== otherSp[p]) {
            mm++;
            if (mm > 3) break;
            // Distance from PAM: 0 is immediately adjacent to PAM (strongest seed)
            const distFromPam = this.pamSide === "3_prime" ? L - 1 - p : p;
            const mmWeight =
              distFromPam < 8 ? 0.22 : distFromPam < 12 ? 0.42 : 0.68;
            hitRisk *= mmWeight;
          }
        }

        if (mm <= 3) {
          offTargetHits++;
          totalRisk += hitRisk;
        }
      }
    }

    const specificityScore = Math.round((100 / (1 + totalRisk)) * 10) / 10;
    return { specificityScore, offTargetHits };
  }
}

export type ExtendedCrisprCloningVector =
  | NonNullable<CrisprOptions["cloningVector"]>
  | "pY010_BsmBI"
  | "pX601_BsaI";

export interface ExtendedCrisprOptions extends Omit<CrisprOptions, "cloningVector"> {
  cloningVector?: ExtendedCrisprCloningVector;
}

/**
 * Generate ready-to-order forward & reverse cloning duplex oligos with smart U6 G-prepend rule.
 */
function buildCloningOligos(
  spacer: string,
  casEnzyme: CasEnzymeType,
  cloningVector: ExtendedCrisprCloningVector | undefined,
): CrisprGuide["cloningOligos"] | undefined {
  if (cloningVector === "none") return undefined;

  let vectorName: string;
  let fwdPrefix: string;
  let revPrefix: string;
  let prependGForU6: boolean;

  if (cloningVector && CRISPR_CLONING_VECTORS[cloningVector]) {
    const preset = CRISPR_CLONING_VECTORS[cloningVector];
    vectorName = preset.id;
    fwdPrefix = preset.forwardPrefix;
    revPrefix = preset.reversePrefix;
    prependGForU6 = preset.prependGForU6;
  } else if (cloningVector === undefined && CAS_ENZYMES[casEnzyme]?.defaultCloningAdapters) {
    const def = CAS_ENZYMES[casEnzyme].defaultCloningAdapters!;
    vectorName = def.vector;
    fwdPrefix = def.forwardPrefix;
    revPrefix = def.reversePrefix;
    prependGForU6 = def.prependGForU6;
  } else {
    const preset = CRISPR_CLONING_VECTORS.pX330_BbsI;
    vectorName = preset.id;
    fwdPrefix = preset.forwardPrefix;
    revPrefix = preset.reversePrefix;
    prependGForU6 = preset.prependGForU6;
  }

  const rcSpacer = reverseComplement(spacer, false);
  if (prependGForU6 && !spacer.startsWith("G")) {
    return {
      vector: vectorName,
      forward: `${fwdPrefix}G${spacer}`,
      reverse: `${revPrefix}${rcSpacer}C`,
    };
  }
  return {
    vector: vectorName,
    forward: `${fwdPrefix}${spacer}`,
    reverse: `${revPrefix}${rcSpacer}`,
  };
}

function resolveTargetMask(
  construct: Construct,
  options: ExtendedCrisprOptions,
  warnings: string[],
): { mask: Uint8Array; targetStart: number; targetEnd: number; found: boolean } {
  const n = construct.sequence.length;
  const circular = construct.topology === "circular";
  const mask = new Uint8Array(n);

  if (options.targetFeatureName) {
    const query = options.targetFeatureName.trim().toLowerCase();
    const match: Feature | undefined =
      construct.features.find(
        (f) =>
          f.name.toLowerCase() === query ||
          (f.label && f.label.toLowerCase() === query),
      ) ??
      construct.features.find(
        (f) =>
          f.name.toLowerCase().includes(query) ||
          (f.label && f.label.toLowerCase().includes(query)),
      );

    if (!match || match.segments.length === 0) {
      warnings.push(`Target feature "${options.targetFeatureName}" was not found on construct "${construct.name}".`);
      return { mask, targetStart: 0, targetEnd: 0, found: false };
    }

    let minStart = n;
    let maxEnd = 0;
    let explicitWrapStart: number | null = null;
    let explicitWrapEnd: number | null = null;
    let segEndingAtN: number | null = null;
    let segStartingAtZeroEnd: number | null = null;
    for (const seg of match.segments) {
      if (seg.start <= seg.end) {
        const s = Math.max(0, Math.min(n, seg.start));
        const e = Math.max(0, Math.min(n, seg.end));
        for (let p = s; p < e; p++) mask[p] = 1;
        if (s < minStart) minStart = s;
        if (e > maxEnd) maxEnd = e;
        if (circular && e === n && s > 0) {
          segEndingAtN = segEndingAtN === null ? s : Math.min(segEndingAtN, s);
        }
        if (circular && s === 0 && e < n) {
          segStartingAtZeroEnd = segStartingAtZeroEnd === null ? e : Math.max(segStartingAtZeroEnd, e);
        }
      } else if (circular) {
        const s = mod(seg.start, n);
        const e = mod(seg.end, n);
        for (let p = s; p < n; p++) mask[p] = 1;
        for (let p = 0; p < e; p++) mask[p] = 1;
        explicitWrapStart = explicitWrapStart === null ? s : Math.min(explicitWrapStart, s);
        explicitWrapEnd = explicitWrapEnd === null ? e : Math.max(explicitWrapEnd, e);
      }
    }

    let targetStart = minStart === n ? 0 : minStart;
    let targetEnd = maxEnd;
    if (explicitWrapStart !== null && explicitWrapEnd !== null) {
      targetStart = explicitWrapStart;
      targetEnd = explicitWrapEnd;
    } else if (
      circular &&
      segEndingAtN !== null &&
      segStartingAtZeroEnd !== null &&
      segStartingAtZeroEnd < segEndingAtN
    ) {
      // Multi-segment origin-wrapping feature (e.g. [900, 1000) + [0, 100)) -> report true wrap span
      targetStart = segEndingAtN;
      targetEnd = segStartingAtZeroEnd;
    }

    return {
      mask,
      targetStart,
      targetEnd,
      found: true,
    };
  }

  const start = options.targetStart ?? 0;
  const end = options.targetEnd ?? n;

  if (start <= end) {
    const s = Math.max(0, Math.min(n, start));
    const e = Math.max(0, Math.min(n, end));
    for (let p = s; p < e; p++) mask[p] = 1;
    return { mask, targetStart: s, targetEnd: e, found: e > s };
  }

  if (circular) {
    const s = mod(start, n);
    const e = mod(end, n);
    for (let p = s; p < n; p++) mask[p] = 1;
    for (let p = 0; p < e; p++) mask[p] = 1;
    return { mask, targetStart: s, targetEnd: e, found: true };
  }

  warnings.push(`Invalid linear target range [${start}, ${end}).`);
  return { mask, targetStart: 0, targetEnd: 0, found: false };
}

function isSpacerInMask(
  mask: Uint8Array,
  start: number,
  spacerLen: number,
  seqLen: number,
  circular: boolean,
): boolean {
  for (let i = 0; i < spacerLen; i++) {
    const p = circular ? mod(start + i, seqLen) : start + i;
    if (p < 0 || p >= seqLen || mask[p] === 0) return false;
  }
  return true;
}

/**
 * Design, score, screen, and rank CRISPR guide RNAs on a Construct for any supported Cas enzyme.
 */
export function designCrisprGuides(
  construct: Construct,
  options: ExtendedCrisprOptions = {},
): CrisprResult {
  const casEnzyme: CasEnzymeType = options.casEnzyme ?? "SpCas9";
  if (isCas13Enzyme(casEnzyme)) {
    return designCas13Guides(construct, { ...options, casEnzyme });
  }
  const spec = CAS_ENZYMES[casEnzyme];
  const seq = construct.sequence.toUpperCase().replace(/U/g, "T");
  const seqLen = seq.length;
  const circular = construct.topology === "circular";

  const minGc = options.minGcPercent ?? 20;
  const maxGc = options.maxGcPercent ?? 80;
  const excludePolyT = options.excludePolyT ?? true;
  const includeBaseEditing = options.includeBaseEditing ?? true;
  const maxGuides = options.maxGuides ?? 25;

  const warnings: string[] = [];

  if (!spec) {
    warnings.push(`Unsupported Cas enzyme: ${String(casEnzyme)}.`);
    return {
      constructId: construct.id,
      casEnzyme,
      targetStart: 0,
      targetEnd: 0,
      totalCandidatesScanned: 0,
      guides: [],
      warnings,
    };
  }

  const { mask, targetStart, targetEnd, found } = resolveTargetMask(
    construct,
    options,
    warnings,
  );
  if (!found || seqLen < spec.spacerLength + spec.pam.length) {
    return {
      constructId: construct.id,
      casEnzyme,
      targetStart,
      targetEnd,
      totalCandidatesScanned: 0,
      guides: [],
      warnings,
    };
  }

  // Scan ALL PAM sites across the entire construct (needed for local off-target screening)
  const allSites = scanAllPamSites(seq, spec, circular);
  const offTargetIdx = new OffTargetIndex(allSites, spec.spacerLength, spec.pamSide);
  const codingFeatures = includeBaseEditing ? indexCodingFeatures(construct) : [];

  const targetSites = allSites.filter((site) =>
    isSpacerInMask(mask, site.start, spec.spacerLength, seqLen, circular),
  );

  interface ScoredSite {
    site: PamSite;
    gc: number;
    hasPolyT: boolean;
    onTargetScore: number;
    specificityScore: number;
    offTargetHits: number;
    selfComp: number;
    compositeScore: number;
  }

  // Pass 1: filter by GC% / poly-T and compute fast Doench on-target score for all target sites
  const filteredSites: Array<{
    site: PamSite;
    gc: number;
    hasPolyT: boolean;
    onTargetScore: number;
  }> = [];

  for (const site of targetSites) {
    const gc = Math.round(gcContent(site.spacer) * 10) / 10;
    if (gc < minGc || gc > maxGc) continue;

    const hasPolyT = site.spacer.includes("TTTT");
    if (excludePolyT && hasPolyT) continue;

    const onTargetScore = scoreGuideOnTarget(seq, site, spec, circular);
    filteredSites.push({ site, gc, hasPolyT, onTargetScore });
  }

  // For massive PAM-relaxed scans (e.g. SpRY / xCas9 on 15-20 kb loci), pre-select a generous
  // top pool by on-target score before running off-target/hairpin scoring when pool >> maxGuides
  const shortlistCap = Math.max(maxGuides * 6, 1500);
  let sitesToEvaluate = filteredSites;
  if (filteredSites.length > shortlistCap) {
    filteredSites.sort((a, b) => b.onTargetScore - a.onTargetScore || a.site.start - b.site.start);
    sitesToEvaluate = filteredSites.slice(0, shortlistCap);
  }

  const ranked: ScoredSite[] = [];
  for (const item of sitesToEvaluate) {
    const { specificityScore, offTargetHits } = offTargetIdx.scoreSpecificity(item.site);
    const selfComp = computeSelfComplementarityScore(item.site.spacer, casEnzyme);
    const compositeScore =
      0.6 * item.onTargetScore + 0.4 * specificityScore - selfComp * 0.15;

    ranked.push({
      ...item,
      specificityScore,
      offTargetHits,
      selfComp,
      compositeScore,
    });
  }

  ranked.sort(
    (a, b) =>
      b.compositeScore - a.compositeScore ||
      b.onTargetScore - a.onTargetScore ||
      b.specificityScore - a.specificityScore ||
      a.site.start - b.site.start,
  );

  // Pass 2: defer cloning oligo construction & CDS base-editing annotation until AFTER top-K slice
  const guides: CrisprGuide[] = ranked.slice(0, maxGuides).map((r) => {
    const { site, gc, hasPolyT, onTargetScore, specificityScore, offTargetHits, selfComp } = r;
    const cloningOligos = buildCloningOligos(site.spacer, casEnzyme, options.cloningVector);

    let baseEditingHits: CrisprGuide["baseEditingHits"];
    if (includeBaseEditing) {
      const hits: NonNullable<CrisprGuide["baseEditingHits"]> = [];
      // Enzyme-specific CBE (C->T) and ABE (A->G) editing window in 1-based protospacer coordinates
      // (SpCas9/SaCas9/SpRY/xCas9: 4..8; 5'-PAM Cas12a: 8..13)
      const [winStart, winEnd] = spec.baseEditingWindow;
      for (let spPos = winStart; spPos <= winEnd && spPos <= site.spacer.length; spPos++) {
        const nt = site.spacer[spPos - 1];
        if (nt !== "C" && nt !== "A") continue;

        const constructPos =
          site.strand === 1
            ? mod(site.start + (spPos - 1), seqLen)
            : mod(site.start + (site.spacer.length - spPos), seqLen);

        if (nt === "C") {
          const forwardEditedBase = site.strand === 1 ? "T" : "A";
          const effect = classifySingleSubstitution(
            construct,
            constructPos,
            forwardEditedBase,
            codingFeatures,
          );
          hits.push({
            editor: "CBE",
            spacerPosition: spPos,
            constructPosition: constructPos,
            refBase: "C",
            editedBase: "T",
            aaChange: effect.aaChange,
          });
        } else {
          const forwardEditedBase = site.strand === 1 ? "G" : "C";
          const effect = classifySingleSubstitution(
            construct,
            constructPos,
            forwardEditedBase,
            codingFeatures,
          );
          hits.push({
            editor: "ABE",
            spacerPosition: spPos,
            constructPosition: constructPos,
            refBase: "A",
            editedBase: "G",
            aaChange: effect.aaChange,
          });
        }
      }
      baseEditingHits = hits;
    }

    const noteParts: string[] = [];
    if (offTargetHits > 0) {
      noteParts.push(`${offTargetHits} local off-target hit${offTargetHits === 1 ? "" : "s"} (<=3 mm)`);
    }
    if (selfComp >= 36) {
      noteParts.push("Elevated hairpin/self-complementarity risk");
    }
    if (hasPolyT) {
      noteParts.push("Contains Pol III TTTT termination tract");
    }

    return {
      id: `grna-${casEnzyme.toLowerCase()}-${site.start}-${site.strand === 1 ? "fwd" : "rev"}`,
      spacer: site.spacer,
      pam: site.pam,
      casEnzyme,
      start: site.start,
      end: site.end,
      strand: site.strand,
      cutPosition: site.cutPosition,
      onTargetScore,
      specificityScore,
      gcPercent: gc,
      hasPolyT,
      selfComplementarityScore: selfComp,
      cloningOligos,
      baseEditingHits,
      notes: noteParts.length > 0 ? noteParts.join("; ") : undefined,
    };
  });
  if (guides.length === 0 && targetSites.length > 0) {
    warnings.push(
      `All ${targetSites.length} candidate PAM sites were filtered out by GC% (${minGc}-${maxGc}%) or poly-T filters.`,
    );
  } else if (targetSites.length === 0) {
    warnings.push(`No ${spec.name} (${spec.pam}) PAM sites found in target region.`);
  }

  return {
    constructId: construct.id,
    casEnzyme,
    targetStart,
    targetEnd,
    totalCandidatesScanned: targetSites.length,
    guides,
    warnings,
  };
}
