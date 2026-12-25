/**
 * Flagship Type IIS Golden Gate assembly engine:
 * - 1-click codon-aware silent domestication (`domesticateSequence`) with 100% protein identity guarantee
 * - Potapov / Pryor empirical ligation fidelity scoring & heatmap matrix (`scoreGoldenGateOverhangs`)
 * - Optimal high-fidelity overhang auto-selection (`selectOptimalOverhangs`)
 * - 1-to-20+ part Type IIS assembly (`cloneGoldenGate`) for BsaI, BsmBI, BbsI, Esp3I, SapI, PaqCI
 *   with flanking Type IIS tailed PCR primer design, virtual digest + ligation verification,
 *   feature/primer remapping, and provenance DAG tracking.
 */

import {
  ALL_4BP_OVERHANGS,
  RECOMMENDED_GG_SETS,
  computePotapovMatrix,
  getEnzyme,
  isPalindromicOverhang,
  reverseComplementOverhang,
} from "@pstash/bio-data";
import type {
  CloningResult,
  DomesticationMutation,
  DomesticationResult,
  GoldenGateEnzyme,
  GoldenGateFidelityReport,
  GoldenGateOptions,
  JunctionPreview,
  OverhangPairScore,
  PrimerOrderEntry,
} from "../types/cloning";
import type {
  Construct,
  Feature,
  HistorySourceSpan,
  Primer,
} from "../types/construct";
import type { TargetOrganism } from "../types/crispr";
import type { CutSite, DigestFragment, RestrictionEnzyme } from "../types/enzymes";
import type { ThermoParams } from "../types/thermo";
import { findSilentDomesticationCandidates } from "../codon/optimizer";
import { findRestrictionSites, resolveEnzymes, simulateDigest } from "../enzymes/digest";
import { canLigate } from "../enzymes/overhangs";
import { gcContent, reverseComplement } from "../sequence/iupac";
import { translateFeature } from "../sequence/translation";
import { designPcrPrimers } from "../thermodynamics/primer-design";
import { calculateTm } from "../thermodynamics/tm";
import { generateBenchProtocol } from "../export/protocol";
import { createHistoryNode, mergeHistories, pickProvenanceColor } from "./history";
import {
  buildAssembledConstruct,
  buildPrimerOrderEntry,
  extractPart,
  makeUniqueId,
  mod,
  remapFeaturesFromSpan,
  remapPrimersFromSpan,
} from "./utils";

export type ExtendedGoldenGateEnzyme = GoldenGateEnzyme | "Esp3I";

export interface DomesticationOptions {
  /** Target Type IIS (or restriction) enzyme to eliminate (default: "BsaI"). */
  enzyme?: ExtendedGoldenGateEnzyme | string;
  /** Optional list of enzymes to eliminate simultaneously (overrides `enzyme` if provided). */
  enzymes?: string[];
  /** Host organism for codon-aware synonymous substitutions (default: "ecoli"). */
  organism?: TargetOrganism;
  /** Additional forbidden motifs to avoid introducing during mutagenesis. */
  avoidMotifs?: string[];
}

export interface ExtendedDomesticationResult extends DomesticationResult {
  /** Alias for `proteinIdentityPreserved` guaranteed true iff all CDS translations match 100%. */
  proteinIdentityVerified: boolean;
  /** Alias for `sitesRemaining` (target: 0). */
  remainingSites: number;
}

export interface OverhangSubstitutionSuggestion {
  index: number;
  currentOverhang: string;
  suggestedOverhang: string;
  expectedOverallFidelity: number;
  reason: string;
}

export interface ExtendedGoldenGateFidelityReport extends GoldenGateFidelityReport {
  /** Recommended high-fidelity drop-in replacements for weak/palindromic/colliding overhangs. */
  recommendedSubstitutions: OverhangSubstitutionSuggestion[];
}

export interface GoldenGatePrimerCacheEntry {
  fwdSeq: string;
  revSeq: string;
  fwdAnnealLen: number;
  revAnnealLen: number;
  fwdTm: number;
  revTm: number;
  fwdFullTm: number;
  revFullTm: number;
}

export interface ExtendedGoldenGateOptions
  extends Omit<GoldenGateOptions, "enzyme"> {
  enzyme: ExtendedGoldenGateEnzyme;
  /** Optional primer design memoization cache reused across combinatorial batches. */
  primerCache?: Map<string, GoldenGatePrimerCacheEntry>;
}

export interface GoldenGateCloningResult extends CloningResult {
  goldenGateReport: ExtendedGoldenGateFidelityReport;
  domesticationResults?: ExtendedDomesticationResult[];
}

/**
 * Complete canonical collision-free set of all 32 reverse-complement-disjoint 3-bp overhangs
 * (4^3 / 2 = 32; zero duplicates, zero reverse-complement pairs), ordered with balanced 1–2 GC
 * overhangs first and extreme 0%/100% GC homopolymers last.
 */
const CURATED_3BP_OVERHANGS = [
  "ATG", "GCT", "CCA", "GAA", "ACC", "TGT", "CGA", "AAC",
  "GAG", "CTG", "TAC", "AGG", "GCA", "AGA", "GAC", "ACT",
  "TCA", "TAG", "ATC", "CGT", "AAG", "CAC", "CAA", "GGA",
  "CCG", "GGC", "CGC", "ATA", "AAT", "TAA", "CCC", "AAA",
] as const;

const CODING_FEATURE_TYPES = new Set<Feature["type"]>([
  "CDS",
  "reporter",
  "resistance",
]);

function normalizeTypeIISEnzyme(name: string): {
  enzyme: RestrictionEnzyme;
  reportEnzyme: GoldenGateEnzyme;
  potapovEnzyme: "BsaI" | "BsmBI" | "BbsI" | "Esp3I";
  overhangLength: number;
  spacerLength: number;
} {
  const cleaned = name
    .trim()
    .replace(/\s*\(hf\)\s*$/i, "")
    .replace(/(?:[-_ ]?(?:hf|v\d+|fd|fastdigest))+$/i, "");
  const enz = getEnzyme(cleaned) as RestrictionEnzyme | undefined;
  if (!enz) {
    throw new Error(`Unknown Type IIS enzyme "${name}".`);
  }

  const lower = enz.name.toLowerCase();
  let reportEnzyme: GoldenGateEnzyme = "BsaI";
  let potapovEnzyme: "BsaI" | "BsmBI" | "BbsI" | "Esp3I" = "BsaI";

  if (lower === "bsai") {
    reportEnzyme = "BsaI";
    potapovEnzyme = "BsaI";
  } else if (lower === "bsmbi") {
    reportEnzyme = "BsmBI";
    potapovEnzyme = "BsmBI";
  } else if (lower === "esp3i") {
    reportEnzyme = "BsmBI";
    potapovEnzyme = "Esp3I";
  } else if (lower === "bbsi") {
    reportEnzyme = "BbsI";
    potapovEnzyme = "BbsI";
  } else if (lower === "sapi") {
    reportEnzyme = "SapI";
    potapovEnzyme = "BsaI";
  } else if (lower === "paqci") {
    reportEnzyme = "PaqCI";
    potapovEnzyme = "BsaI";
  }

  const overhangLength = Math.abs(enz.bottomCutOffset - enz.topCutOffset);
  const spacerLength = Math.max(0, Math.min(enz.topCutOffset, enz.bottomCutOffset) - enz.recognitionSeq.length);

  return {
    enzyme: enz,
    reportEnzyme,
    potapovEnzyme,
    overhangLength,
    spacerLength,
  };
}

function isCodingFeature(f: Feature): boolean {
  return (
    (CODING_FEATURE_TYPES.has(f.type) || f.translationTable !== undefined) &&
    f.segments.length > 0 &&
    f.strand !== 0
  );
}

/** Build ordered list of 0-indexed construct base positions belonging to a feature in 5'->3' coding order. */
function buildFeatureCoordinateMap(construct: Construct, feature: Feature): number[] {
  const len = construct.sequence.length;
  const fwdCoords: number[] = [];

  for (const seg of feature.segments) {
    if (seg.start <= seg.end) {
      const s = Math.max(0, Math.min(len, seg.start));
      const e = Math.max(0, Math.min(len, seg.end));
      for (let i = s; i < e; i++) fwdCoords.push(i);
    } else if (construct.topology === "circular") {
      for (let i = seg.start; i < len; i++) fwdCoords.push(i);
      for (let i = 0; i < seg.end; i++) fwdCoords.push(i);
    }
  }

  if (feature.strand === -1) {
    fwdCoords.reverse();
  }
  return fwdCoords;
}

const COMP_BASE: Record<string, string> = {
  A: "T",
  T: "A",
  C: "G",
  G: "C",
};

function applySinglePointEdits(
  seq: string,
  edits: Array<{ position: number; altBase: string }>,
): string {
  const chars = seq.split("");
  for (const e of edits) {
    if (e.position >= 0 && e.position < chars.length) {
      chars[e.position] = e.altBase;
    }
  }
  return chars.join("");
}

function verifyAllProteinsIdentical(
  original: Construct,
  candidateSeq: string,
  codingFeatures: Feature[],
  expectedTranslations: Map<string, string>,
): boolean {
  const testConstruct = { sequence: candidateSeq, topology: original.topology };
  for (const feat of codingFeatures) {
    const actual = translateFeature(testConstruct, feat);
    if (actual !== expectedTranslations.get(feat.id)) {
      return false;
    }
  }
  return true;
}

function siteSpansPosition(
  siteStart: number,
  siteLen: number,
  pos: number,
  seqLen: number,
  topology: Construct["topology"],
): boolean {
  for (let k = 0; k < siteLen; k++) {
    const p = topology === "circular" ? mod(siteStart + k, seqLen) : siteStart + k;
    if (p === pos) return true;
  }
  return false;
}

/**
 * Scan all internal recognition motifs on a construct (circular or linear), including
 * linear edge sites whose distal Type IIS cut offsets extend past [0, seq.length] and
 * become active once cloning adapters/primers or circular junctions are attached.
 */
function scanInternalRecognitionSites(
  seq: string,
  topology: Construct["topology"],
  enzymeNames: readonly string[],
): CutSite[] {
  if (seq.length === 0) return [];
  const opts = {
    enzymeNames,
    includeBlocked: true,
    includeNicking: false,
    methylationOverride: { dam: false, dcm: false, cpg: false },
  };
  if (topology === "circular") {
    return findRestrictionSites({ sequence: seq, topology }, opts);
  }
  const enzymes = resolveEnzymes(enzymeNames);
  let padLen = 40;
  for (const enz of enzymes) {
    padLen = Math.max(
      padLen,
      Math.abs(enz.topCutOffset) + enz.recognitionSeq.length + 4,
      Math.abs(enz.bottomCutOffset) + enz.recognitionSeq.length + 4,
      Math.abs(enz.upstreamTopCutOffset ?? 0) + enz.recognitionSeq.length + 4,
      Math.abs(enz.upstreamBottomCutOffset ?? 0) + enz.recognitionSeq.length + 4,
    );
  }
  const pad = "A".repeat(padLen);
  const padded = pad + seq + pad;
  const minStart = padLen;
  const maxEnd = padLen + seq.length;
  const filtered = findRestrictionSites({ sequence: padded, topology: "linear" }, opts)
    .filter((s) => s.recognitionStart >= minStart && s.recognitionEnd <= maxEnd)
    .map((s) => ({
      ...s,
      recognitionStart: s.recognitionStart - padLen,
      recognitionEnd: s.recognitionEnd - padLen,
      topCut: s.topCut - padLen,
      bottomCut: s.bottomCut - padLen,
    }));

  const countByEnzyme = new Map<string, number>();
  for (const s of filtered) {
    countByEnzyme.set(s.enzymeName, (countByEnzyme.get(s.enzymeName) ?? 0) + 1);
  }
  for (const s of filtered) {
    s.totalCutsForEnzyme = countByEnzyme.get(s.enzymeName) ?? 0;
  }
  return filtered;
}

/**
 * Detect and eliminate ALL internal Type IIS (or restriction) recognition sites from a
 * Construct or DNA sequence using codon-aware synonymous mutations inside CDS features
 * (guaranteeing 100% protein identity) and minimal single-base edits in non-coding regions.
 */
export function domesticateSequence(
  constructOrSeq: Construct | string,
  options: DomesticationOptions = {},
): ExtendedDomesticationResult {
  const organism: TargetOrganism = options.organism ?? "ecoli";
  const targetEnzymeNames =
    options.enzymes && options.enzymes.length > 0
      ? options.enzymes
      : [options.enzyme ?? "BsaI"];
  const primaryEnzymeName = targetEnzymeNames[0];

  const resolvedEnzymes: RestrictionEnzyme[] = targetEnzymeNames.map((name) => {
    const info = normalizeTypeIISEnzyme(name);
    return info.enzyme;
  });

  const forbiddenMotifs = [
    ...resolvedEnzymes.map((e) => e.recognitionSeq),
    ...(options.avoidMotifs ?? []),
  ];

  const originalConstruct: Construct =
    typeof constructOrSeq === "string"
      ? buildAssembledConstruct({
          id: makeUniqueId("seq-dom"),
          name: "Sequence",
          topology: "linear",
          sequence: constructOrSeq.toUpperCase(),
          features: [],
          primers: [],
          history: [],
        })
      : constructOrSeq;

  const codingFeatures = originalConstruct.features.filter(isCodingFeature);
  const expectedTranslations = new Map<string, string>();
  const featureCoordMaps = new Map<string, number[]>();

  for (const feat of codingFeatures) {
    expectedTranslations.set(feat.id, translateFeature(originalConstruct, feat));
    featureCoordMaps.set(feat.id, buildFeatureCoordinateMap(originalConstruct, feat));
  }

  let currentSeq = originalConstruct.sequence.toUpperCase();
  const seqLen = currentSeq.length;
  const mutations: DomesticationMutation[] = [];
  const warnings: string[] = [];

  const scanSites = (seq: string) =>
    scanInternalRecognitionSites(seq, originalConstruct.topology, targetEnzymeNames);

  const initialSites = scanSites(currentSeq);
  const maxIterations = Math.max(10, initialSites.length * 4 + 8);
  const unresolvableKeys = new Set<string>();

  // Precompute all coding base positions across all coding features for partially-coding boundary sites
  const allCodingPositions = new Set<number>();
  for (const coords of featureCoordMaps.values()) {
    for (const pos of coords) allCodingPositions.add(pos);
  }

  for (let iter = 0; iter < maxIterations; iter++) {
    const sites = scanSites(currentSeq);
    const unresolvedSites = sites.filter(
      (s) => !unresolvableKeys.has(`${s.enzymeName}:${s.recognitionStart}:${s.strand}`),
    );
    if (unresolvedSites.length === 0) break;

    const site = unresolvedSites[0];
    const siteKey = `${site.enzymeName}:${site.recognitionStart}:${site.strand}`;
    const siteLen = site.recognitionSeq.length;
    const sitePositions: number[] = [];
    for (let k = 0; k < siteLen; k++) {
      sitePositions.push(
        originalConstruct.topology === "circular"
          ? mod(site.recognitionStart + k, seqLen)
          : site.recognitionStart + k,
      );
    }

    // Find all coding features overlapping this recognition site
    const overlappingCoding = codingFeatures.filter((feat) => {
      const coords = featureCoordMaps.get(feat.id) ?? [];
      return coords.some((c) => sitePositions.includes(c));
    });

    let applied = false;

    if (overlappingCoding.length > 0) {
      // Try each overlapping coding feature (prefer shortest / most specific CDS first)
      const orderedCoding = [...overlappingCoding].sort(
        (a, b) =>
          (featureCoordMaps.get(a.id)?.length ?? 0) -
          (featureCoordMaps.get(b.id)?.length ?? 0),
      );

      for (const feat of orderedCoding) {
        const coords = featureCoordMaps.get(feat.id)!;
        const coordToLocal = new Map<number, number>();
        coords.forEach((pos, localIdx) => coordToLocal.set(pos, localIdx));

        const localIndices = sitePositions
          .map((p) => coordToLocal.get(p))
          .filter((idx): idx is number => idx !== undefined)
          .sort((a, b) => a - b);

        if (localIndices.length === 0) continue;

        const localStart = localIndices[0];
        const localEnd = localIndices[localIndices.length - 1] + 1;

        // Extract current strand-oriented CDS DNA
        let cdsSeq = "";
        for (const pos of coords) {
          const base = currentSeq[pos];
          cdsSeq += feat.strand === -1 ? (COMP_BASE[base] ?? base) : base;
        }

        const candidates = findSilentDomesticationCandidates(
          cdsSeq,
          localStart,
          localEnd,
          forbiddenMotifs,
          organism,
          undefined,
          feat.translationTable ?? 1,
        );

        for (const cand of candidates) {
          const constructEdits = cand.nucleotideChanges.map((chg) => {
            const constructPos = coords[chg.position];
            const refFwd = currentSeq[constructPos];
            const altFwd =
              feat.strand === -1 ? (COMP_BASE[chg.altBase] ?? chg.altBase) : chg.altBase;
            return { position: constructPos, refBase: refFwd, altBase: altFwd };
          });

          const nextSeq = applySinglePointEdits(currentSeq, constructEdits);

          // Ensure strict reduction in sites & no new sites touching the edited positions
          const nextSites = scanSites(nextSeq);
          const siteStillPresent = nextSites.some(
            (s) =>
              s.recognitionStart === site.recognitionStart &&
              s.enzymeName === site.enzymeName,
          );
          if (siteStillPresent || nextSites.length >= sites.length) continue;

          // Ensure EVERY overlapping coding feature still translates identically
          if (
            !verifyAllProteinsIdentical(
              originalConstruct,
              nextSeq,
              codingFeatures,
              expectedTranslations,
            )
          ) {
            continue;
          }

          currentSeq = nextSeq;
          for (const edit of constructEdits) {
            mutations.push({
              position: edit.position,
              refBase: edit.refBase,
              altBase: edit.altBase,
              cdsName: feat.name,
              refCodon: cand.refCodon,
              altCodon: cand.altCodon,
              aminoAcid: cand.aminoAcid,
              codonFrequency: cand.codonFrequency,
              isSilent: true,
            });
          }
          applied = true;
          break;
        }
        if (applied) break;
      }
    }

    // Try mutating non-coding base(s) within the site (covers both purely non-coding sites
    // and partially coding sites straddling a CDS/non-coding boundary where the coding codon is immutable).
    if (!applied) {
      const transitions: Record<string, string[]> = {
        A: ["G", "C", "T"],
        G: ["A", "T", "C"],
        C: ["T", "A", "G"],
        T: ["C", "G", "A"],
      };
      // Prefer mutating inner bases of the motif first, restricted to non-coding positions
      const orderedOffsets = Array.from({ length: siteLen }, (_, k) => k)
        .filter((offset) => !allCodingPositions.has(sitePositions[offset]))
        .sort(
          (a, b) => Math.abs(a - (siteLen - 1) / 2) - Math.abs(b - (siteLen - 1) / 2),
        );

      for (const offset of orderedOffsets) {
        const pos = sitePositions[offset];
        const refBase = currentSeq[pos];
        const alts = transitions[refBase] ?? ["A", "C", "G", "T"];
        for (const altBase of alts) {
          if (altBase === refBase) continue;
          const nextSeq = applySinglePointEdits(currentSeq, [{ position: pos, altBase }]);
          const nextSites = scanSites(nextSeq);
          const touchesEdited = nextSites.some((s) =>
            siteSpansPosition(
              s.recognitionStart,
              s.recognitionSeq.length,
              pos,
              seqLen,
              originalConstruct.topology,
            ),
          );
          if (
            !touchesEdited &&
            nextSites.length < sites.length &&
            verifyAllProteinsIdentical(
              originalConstruct,
              nextSeq,
              codingFeatures,
              expectedTranslations,
            )
          ) {
            currentSeq = nextSeq;
            mutations.push({
              position: pos,
              refBase,
              altBase,
              isSilent: true,
            });
            applied = true;
            break;
          }
        }
        if (applied) break;
      }
    }

    if (!applied) {
      unresolvableKeys.add(siteKey);
      warnings.push(
        `Could not silently eliminate ${site.enzymeName} site at ${site.recognitionStart + 1} bp without altering overlapping coding sequence.`,
      );
      continue;
    }
  }

  const remaining = scanSites(currentSeq);
  const proteinIdentityPreserved = verifyAllProteinsIdentical(
    originalConstruct,
    currentSeq,
    codingFeatures,
    expectedTranslations,
  );
  const sitesRemoved = Math.max(0, initialSites.length - remaining.length);

  const historyNode = createHistoryNode({
    operation: "domestication",
    summary: `Domesticated ${originalConstruct.name} for ${targetEnzymeNames.join("/")} (${sitesRemoved} site${sitesRemoved === 1 ? "" : "s"} removed, ${mutations.length} base edit${mutations.length === 1 ? "" : "s"}, protein identity ${proteinIdentityPreserved ? "100% preserved" : "CHANGED"})`,
    parents: [originalConstruct],
    enzymesUsed: targetEnzymeNames,
    parameters: {
      enzymes: targetEnzymeNames,
      organism,
      sitesRemoved,
      sitesRemaining: remaining.length,
      mutationsCount: mutations.length,
    },
  });

  const domesticatedConstruct: Construct = {
    ...originalConstruct,
    id:
      mutations.length > 0
        ? `${originalConstruct.id}-dom-${primaryEnzymeName.toLowerCase()}`
        : originalConstruct.id,
    name:
      mutations.length > 0
        ? `${originalConstruct.name}_dom`
        : originalConstruct.name,
    sequence: currentSeq,
    history:
      mutations.length > 0
        ? mergeHistories([originalConstruct], historyNode)
        : [...originalConstruct.history],
    metadata: {
      ...originalConstruct.metadata,
      updatedAt: new Date().toISOString(),
      tags: Array.from(
        new Set([...originalConstruct.metadata.tags, `domesticated-${primaryEnzymeName}`]),
      ),
    },
  };

  return {
    originalConstruct,
    domesticatedConstruct,
    enzyme: primaryEnzymeName,
    organism,
    sitesRemoved,
    sitesRemaining: remaining.length,
    remainingSites: remaining.length,
    mutations,
    proteinIdentityPreserved,
    proteinIdentityVerified: proteinIdentityPreserved,
    warnings,
  };
}

/**
 * Score a 3-bp overhang set (used by SapI) using base-pair match / cross-talk analysis.
 */
function score3bpOverhangs(overhangs: string[]): ExtendedGoldenGateFidelityReport {
  const norm = overhangs.map((o) => o.trim().toUpperCase());
  const n = norm.length;
  const warnings: string[] = [];
  const perOverhangFidelity: Record<string, number> = {};
  const heatmapMatrix: number[][] = Array.from({ length: n }, () => Array<number>(n).fill(0));
  const crossTalkPairs: OverhangPairScore[] = [];
  const rcs = norm.map((oh) => reverseComplementOverhang(oh));

  const seen = new Set<string>();
  for (let i = 0; i < n; i++) {
    const oh = norm[i];
    if (oh.length !== 3 || !/^[ACGT]{3}$/.test(oh)) {
      warnings.push(`SapI overhang "${oh}" must be a valid 3-bp A/C/G/T sequence.`);
    }
    if (seen.has(oh)) warnings.push(`Duplicate overhang "${oh}" detected.`);
    if (seen.has(rcs[i])) warnings.push(`Overhang "${oh}" is reverse complement of "${rcs[i]}".`);
    seen.add(oh);
  }

  const pairScore3 = (a: string, b: string): number => {
    if (a.length !== 3 || b.length !== 3) return 0;
    let wc = 0;
    let gt = 0;
    for (let k = 0; k < 3; k++) {
      const x = a[k];
      const y = b[2 - k];
      if (COMP_BASE[x] === y) wc++;
      else if ((x === "G" && y === "T") || (x === "T" && y === "G")) gt++;
    }
    if (wc === 3) return 400;
    if (wc === 2 && gt === 1) return 18;
    if (wc === 2) return 2.5;
    return 0;
  };

  let overallFidelity = 1;
  for (let i = 0; i < n; i++) {
    const ohI = norm[i];
    const rcI = rcs[i];
    const cognate = pairScore3(ohI, rcI);
    heatmapMatrix[i][i] = cognate;
    let offTarget = (pairScore3(ohI, ohI) + pairScore3(rcI, rcI)) * 0.5;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const ohJ = norm[j];
      const rcJ = rcs[j];
      const scores = [
        pairScore3(ohI, ohJ),
        pairScore3(ohI, rcJ),
        pairScore3(rcI, ohJ),
        pairScore3(rcI, rcJ),
      ];
      const maxS = Math.max(...scores);
      heatmapMatrix[i][j] = maxS;
      offTarget += scores.reduce((a, b) => a + b, 0) * 0.5;
      if (maxS >= 2.0) {
        crossTalkPairs.push({
          overhangA: ohI,
          overhangB: ohJ,
          ligationScore: maxS,
          isCognate: false,
        });
      }
    }
    const fid = cognate + offTarget > 0 ? cognate / (cognate + offTarget) : 0;
    perOverhangFidelity[ohI] = Math.round(fid * 10000) / 10000;
    overallFidelity *= fid;
  }

  // Recommend drop-in 3-bp replacements for weak overhangs
  const recommendedSubstitutions: OverhangSubstitutionSuggestion[] = [];
  const usedSet = new Set([...norm, ...rcs]);
  for (let i = 0; i < n; i++) {
    if ((perOverhangFidelity[norm[i]] ?? 0) < 0.95) {
      const replacement = CURATED_3BP_OVERHANGS.find(
        (c) => !usedSet.has(c) && !usedSet.has(reverseComplementOverhang(c)),
      );
      if (replacement) {
        recommendedSubstitutions.push({
          index: i,
          currentOverhang: norm[i],
          suggestedOverhang: replacement,
          expectedOverallFidelity: Math.min(0.995, overallFidelity + 0.05),
          reason: `Low 3-bp overhang fidelity (${((perOverhangFidelity[norm[i]] ?? 0) * 100).toFixed(1)}%).`,
        });
        usedSet.add(replacement);
        usedSet.add(reverseComplementOverhang(replacement));
      }
    }
  }

  return {
    enzyme: "SapI",
    overhangs: norm,
    overallFidelity: Math.round(overallFidelity * 10000) / 10000,
    perOverhangFidelity,
    heatmapMatrix,
    crossTalkPairs: crossTalkPairs.sort((a, b) => b.ligationScore - a.ligationScore).slice(0, 20),
    internalSites: [],
    warnings,
    recommendedSubstitutions,
  };
}

/**
 * Compute exact Potapov/Pryor Golden Gate overhang ligation fidelity, N×N mismatch
 * heatmap matrix, cross-talk warnings, and recommended high-fidelity drop-in overhang
 * substitutions from `RECOMMENDED_GG_SETS`.
 */
export function scoreGoldenGateOverhangs(
  enzyme: ExtendedGoldenGateEnzyme | string,
  overhangs: string[],
): ExtendedGoldenGateFidelityReport {
  const info = normalizeTypeIISEnzyme(enzyme);
  if (info.overhangLength === 3) {
    return score3bpOverhangs(overhangs);
  }

  const matrix = computePotapovMatrix(info.potapovEnzyme, overhangs);
  const recommendedSubstitutions: OverhangSubstitutionSuggestion[] = [];

  // Pool of curated high-fidelity candidates from RECOMMENDED_GG_SETS
  const candidatePool = Array.from(
    new Set([
      ...RECOMMENDED_GG_SETS[12],
      ...RECOMMENDED_GG_SETS[15],
      ...RECOMMENDED_GG_SETS[20],
    ]),
  );

  const norm = matrix.overhangs;
  const workingNorm = [...norm];
  const reserved = new Set<string>();
  for (const oh of norm) {
    reserved.add(oh);
    reserved.add(reverseComplementOverhang(oh));
  }
  const seenCount = new Map<string, number>();
  for (const oh of norm) {
    seenCount.set(oh, (seenCount.get(oh) ?? 0) + 1);
  }

  for (let i = 0; i < norm.length; i++) {
    const oh = norm[i];
    const fid = matrix.perOverhangFidelity[oh] ?? 0;
    const isPal = isPalindromicOverhang(oh);
    const isDup = (seenCount.get(oh) ?? 0) > 1;
    const rc = reverseComplementOverhang(oh);
    const isRcClash = oh !== rc && norm.includes(rc);

    if (isPal || isDup || isRcClash || fid < 0.97) {
      let bestCand: string | undefined;
      let bestOverall = -1;
      const baseFidelity = computePotapovMatrix(info.potapovEnzyme, workingNorm).overallFidelity;

      for (const cand of candidatePool) {
        const candRc = reverseComplementOverhang(cand);
        if (reserved.has(cand) || reserved.has(candRc)) {
          continue;
        }
        const trial = [...workingNorm];
        trial[i] = cand;
        const trialRes = computePotapovMatrix(info.potapovEnzyme, trial);
        if (trialRes.overallFidelity > bestOverall) {
          bestOverall = trialRes.overallFidelity;
          bestCand = cand;
        }
      }

      if (bestCand && (bestOverall > baseFidelity + 1e-4 || isPal || isDup || isRcClash)) {
        workingNorm[i] = bestCand;
        reserved.add(bestCand);
        reserved.add(reverseComplementOverhang(bestCand));
        const reason = isPal
          ? `Palindromic overhang "${oh}" self-ligates in inverted orientation.`
          : isDup
            ? `Duplicate overhang "${oh}" causes mis-assembly.`
            : isRcClash
              ? `Overhang "${oh}" is reverse complement of "${rc}" in the same assembly.`
              : `Overhang "${oh}" has suboptimal fidelity (${(fid * 100).toFixed(1)}%).`;

        recommendedSubstitutions.push({
          index: i,
          currentOverhang: oh,
          suggestedOverhang: bestCand,
          expectedOverallFidelity: bestOverall,
          reason,
        });
      }
    }
  }

  return {
    enzyme: info.reportEnzyme,
    overhangs: matrix.overhangs,
    overallFidelity: matrix.overallFidelity,
    perOverhangFidelity: matrix.perOverhangFidelity,
    heatmapMatrix: matrix.heatmapMatrix,
    crossTalkPairs: matrix.crossTalkPairs,
    internalSites: [],
    warnings: [...matrix.warnings],
    recommendedSubstitutions,
  };
}

/**
 * Select `count` optimal high-fidelity Golden Gate overhangs for the given Type IIS enzyme.
 */
export function selectOptimalOverhangs(
  count: number,
  enzyme: ExtendedGoldenGateEnzyme | string = "BsaI",
): string[] {
  if (count <= 0) return [];
  const info = normalizeTypeIISEnzyme(enzyme);

  if (info.overhangLength === 3) {
    if (count > CURATED_3BP_OVERHANGS.length) {
      throw new RangeError(
        `Cannot select ${count} non-colliding 3-bp overhangs for ${info.enzyme.name}: at most ${CURATED_3BP_OVERHANGS.length} canonical reverse-complement-free 3-bp overhangs exist.`,
      );
    }
    return CURATED_3BP_OVERHANGS.slice(0, count);
  }

  // Pick from the smallest curated Potapov/Pryor high-fidelity set >= count
  const presetSizes = [4, 6, 8, 10, 12, 15, 20];
  for (const sz of presetSizes) {
    if (count <= sz && RECOMMENDED_GG_SETS[sz]) {
      return RECOMMENDED_GG_SETS[sz].slice(0, count);
    }
  }

  // For >20 parts, start from the 20-part high-fidelity set and greedily extend
  const chosen = [...RECOMMENDED_GG_SETS[20]];
  const blocked = new Set<string>();
  for (const oh of chosen) {
    blocked.add(oh);
    blocked.add(reverseComplementOverhang(oh));
  }

  while (chosen.length < count) {
    let bestOh: string | undefined;
    let bestFidelity = -1;

    for (const cand of ALL_4BP_OVERHANGS) {
      if (blocked.has(cand) || isPalindromicOverhang(cand)) continue;
      // Avoid 0% or 100% GC extremes for higher T4 ligase efficiency
      let gc = 0;
      for (let k = 0; k < 4; k++) {
        if (cand[k] === "G" || cand[k] === "C") gc++;
      }
      if (gc === 0 || gc === 4) continue;

      const trial = [...chosen, cand];
      const res = computePotapovMatrix(info.potapovEnzyme, trial);
      if (res.overallFidelity > bestFidelity) {
        bestFidelity = res.overallFidelity;
        bestOh = cand;
        if (bestFidelity >= 0.97) break;
      }
    }

    if (!bestOh) {
      throw new Error(`Unable to find ${count} non-colliding 4-bp overhangs.`);
    }
    chosen.push(bestOh);
    blocked.add(bestOh);
    blocked.add(reverseComplementOverhang(bestOh));
  }

  return chosen;
}

/**
 * Simulate 1-to-20+ part Type IIS Golden Gate assembly (`BsaI`, `BsmBI`, `BbsI`, `Esp3I`,
 * `SapI`, `PaqCI`), with optional 1-click silent domestication, optimal Potapov overhang
 * selection, flanking Type IIS PCR primer design, virtual digestion & ligation verification,
 * feature/primer remapping, and provenance DAG tracking.
 */
export function cloneGoldenGate(
  options: ExtendedGoldenGateOptions,
): GoldenGateCloningResult {
  const {
    backbone,
    inserts,
    enzyme,
    autoDomesticate = false,
    organism = "ecoli",
    clampLength = 4,
  } = options;

  if (inserts.length === 0) {
    throw new Error("Golden Gate assembly requires at least 1 insert part alongside the backbone.");
  }

  const enzInfo = normalizeTypeIISEnzyme(enzyme);
  const thermo: ThermoParams = {
    polymerase: "q5",
    ...options.thermo,
  };
  const warnings: string[] = [];

  const allInputParts = [backbone, ...inserts];
  const numParts = allInputParts.length;

  // 1. Extract parts and detect / optionally domesticate internal Type IIS sites
  const extractedParts = allInputParts.map((part, idx) =>
    extractPart(part, idx === 0 ? backbone.construct.name : `Insert_${idx}`),
  );

  const internalSites: GoldenGateFidelityReport["internalSites"] = [];
  const domesticationResults: ExtendedDomesticationResult[] = [];

  // Materialize each part as a linear working construct so domestication & feature remapping are 100% faithful
  const workingParts: Array<{
    originalParent: Construct;
    label: string;
    construct: Construct;
    parentStart: number;
    parentEnd: number;
    wrapsOrigin: boolean;
    reversed: boolean;
  }> = [];

  for (let i = 0; i < extractedParts.length; i++) {
    const ep = extractedParts[i];
    if (ep.sequence.length === 0) {
      throw new Error(`Part "${ep.label}" has an empty DNA sequence.`);
    }

    let partConstruct = buildAssembledConstruct({
      id: ep.part.construct.id,
      name: ep.label,
      topology: "linear",
      sequence: ep.sequence,
      features: remapFeaturesFromSpan(
        ep.part.construct,
        ep.parentStart,
        ep.parentEnd,
        ep.sequence.length,
        ep.wrapsOrigin,
        ep.reversed,
        0,
      ),
      primers: remapPrimersFromSpan(
        ep.part.construct,
        ep.parentStart,
        ep.parentEnd,
        ep.sequence.length,
        ep.wrapsOrigin,
        ep.reversed,
        0,
        "",
        undefined,
        false,
      ),
      history: ep.part.construct.history,
      methylation: { dam: false, dcm: false, cpg: false },
    });

    const foundSites = scanInternalRecognitionSites(
      partConstruct.sequence,
      "linear",
      [enzInfo.enzyme.name],
    );

    if (foundSites.length > 0) {
      if (autoDomesticate) {
        const domRes = domesticateSequence(partConstruct, {
          enzyme: enzInfo.enzyme.name,
          organism,
        });
        domesticationResults.push(domRes);
        partConstruct = domRes.domesticatedConstruct;

        if (domRes.sitesRemaining > 0) {
          const rem = scanInternalRecognitionSites(
            partConstruct.sequence,
            "linear",
            [enzInfo.enzyme.name],
          );
          for (const s of rem) {
            internalSites.push({
              partName: ep.label,
              position: s.recognitionStart,
              strand: s.strand,
              recognitionSeq: s.recognitionSeq,
            });
          }
          warnings.push(...domRes.warnings);
        }
      } else {
        for (const s of foundSites) {
          internalSites.push({
            partName: ep.label,
            position: s.recognitionStart,
            strand: s.strand,
            recognitionSeq: s.recognitionSeq,
          });
        }
        warnings.push(
          `Part "${ep.label}" contains ${foundSites.length} internal ${enzInfo.enzyme.name} site(s); enable autoDomesticate to silently remove them.`,
        );
      }
    }

    workingParts.push({
      originalParent: ep.part.construct,
      label: ep.label,
      construct: partConstruct,
      parentStart: ep.parentStart,
      parentEnd: ep.parentEnd,
      wrapsOrigin: ep.wrapsOrigin,
      reversed: ep.reversed,
    });
  }

  // 2. Select or validate junction overhangs & compute Potapov fidelity report
  let overhangs: string[];
  const recUpper = enzInfo.enzyme.recognitionSeq.toUpperCase();
  const rcRecUpper = reverseComplement(recUpper, false);
  const safeClampLen = Math.max(2, Math.min(8, clampLength));
  const clamp = "TTACGACT".slice(0, safeClampLen);
  const rec = recUpper;
  const spacer = "AATG".slice(0, enzInfo.spacerLength);
  const rcSpacer = reverseComplement(spacer, false);

  const createsJunctionSite = (oh: string, leftPartSeq: string, rightPartSeq: string): boolean => {
    const overlap = Math.max(0, recUpper.length - 1);
    const leftTail = leftPartSeq.slice(-overlap);
    const rightHead = rightPartSeq.startsWith(oh)
      ? rightPartSeq.slice(oh.length, oh.length + overlap)
      : rightPartSeq.slice(0, overlap);
    const joined = leftTail + oh + rightHead;
    if (joined.includes(recUpper) || joined.includes(rcRecUpper)) {
      return true;
    }
    // Also guard both primer-flank + part-edge junctions inside PCR amplicons
    const fwdAmpliconEdge = recUpper.slice(1) + spacer + oh + rightHead;
    if (fwdAmpliconEdge.includes(recUpper) || fwdAmpliconEdge.includes(rcRecUpper)) {
      return true;
    }
    const revAmpliconEdge = leftTail + oh + rcSpacer + rcRecUpper.slice(0, -1);
    if (revAmpliconEdge.includes(recUpper) || revAmpliconEdge.includes(rcRecUpper)) {
      return true;
    }
    return false;
  };

  if (options.overhangs && options.overhangs.length > 0) {
    if (options.overhangs.length !== numParts) {
      throw new Error(
        `Expected ${numParts} Golden Gate overhangs for ${numParts} parts (1 backbone + ${inserts.length} insert(s)), got ${options.overhangs.length}.`,
      );
    }
    overhangs = options.overhangs.map((o) => o.trim().toUpperCase());
  } else {
    overhangs = selectOptimalOverhangs(numParts, enzyme);
    // Avoid auto-selected overhangs that accidentally form a Type IIS site across a part junction
    const candidatePool =
      enzInfo.overhangLength === 3
        ? [...CURATED_3BP_OVERHANGS]
        : Array.from(
            new Set([
              ...RECOMMENDED_GG_SETS[12],
              ...RECOMMENDED_GG_SETS[15],
              ...RECOMMENDED_GG_SETS[20],
              ...ALL_4BP_OVERHANGS.filter((o) => !isPalindromicOverhang(o)),
            ]),
          );
    for (let j = 0; j < numParts; j++) {
      const leftSeq = workingParts[(j - 1 + numParts) % numParts].construct.sequence;
      const rightSeq = workingParts[j].construct.sequence;
      if (createsJunctionSite(overhangs[j], leftSeq, rightSeq)) {
        const used = new Set<string>();
        for (let m = 0; m < numParts; m++) {
          if (m === j) continue;
          used.add(overhangs[m]);
          used.add(reverseComplementOverhang(overhangs[m]));
        }
        const replacement = candidatePool.find(
          (cand) =>
            !used.has(cand) &&
            !used.has(reverseComplementOverhang(cand)) &&
            !isPalindromicOverhang(cand) &&
            !createsJunctionSite(cand, leftSeq, rightSeq),
        );
        if (replacement) {
          overhangs[j] = replacement;
        }
      }
    }
  }

  const report = scoreGoldenGateOverhangs(enzyme, overhangs);
  report.internalSites = internalSites;
  for (const w of report.warnings) {
    if (!warnings.includes(w)) warnings.push(w);
  }

  // 3. Design flanking Type IIS tailed PCR primers for every part & simulate digestion
  const designedPrimers: Primer[] = [];
  const primerOrders: PrimerOrderEntry[] = [];
  const digestedParts: Array<{
    partIndex: number;
    fragment: DigestFragment;
    addedLeftOverhangLen: number;
    leftOverhang: string;
    rightOverhang: string;
  }> = [];

  for (let k = 0; k < numParts; k++) {
    const wp = workingParts[k];
    const partSeq = wp.construct.sequence;
    const ohLeft = overhangs[k];
    const ohRight = overhangs[(k + 1) % numParts];

    // If the part already begins with ohLeft, use it natively (0-bp scarless junction);
    // otherwise place ohLeft immediately 5' of the part (preserving any internal CDS intact!).
    const nativeLeftMatch = partSeq.startsWith(ohLeft);
    const addedLeftOverhangLen = nativeLeftMatch ? 0 : ohLeft.length;

    const fwdTail = nativeLeftMatch
      ? `${clamp}${rec}${spacer}`
      : `${clamp}${rec}${spacer}${ohLeft}`;
    const revTail = `${clamp}${rec}${spacer}${reverseComplement(ohRight, false)}`;

    let fwdSeq: string;
    let revSeq: string;
    let fwdAnnealLen: number;
    let revAnnealLen: number;
    let fwdTm: number;
    let revTm: number;
    let fwdFullTm: number;
    let revFullTm: number;

    const cacheKey = options.primerCache
      ? `${partSeq}|${fwdTail}|${revTail}|${thermo.polymerase ?? "q5"}`
      : undefined;
    const cachedPrimer = cacheKey ? options.primerCache?.get(cacheKey) : undefined;

    if (cachedPrimer) {
      fwdSeq = cachedPrimer.fwdSeq;
      revSeq = cachedPrimer.revSeq;
      fwdAnnealLen = cachedPrimer.fwdAnnealLen;
      revAnnealLen = cachedPrimer.revAnnealLen;
      fwdTm = cachedPrimer.fwdTm;
      revTm = cachedPrimer.revTm;
      fwdFullTm = cachedPrimer.fwdFullTm;
      revFullTm = cachedPrimer.revFullTm;
    } else if (partSeq.length >= 18) {
      const pairs = designPcrPrimers(partSeq, 0, partSeq.length, {
        topology: "linear",
        namePrefix: wp.label,
        forwardTail: fwdTail,
        reverseTail: revTail,
        minLength: Math.min(18, partSeq.length),
        maxLength: Math.min(30, partSeq.length),
        thermo,
        maxPairs: 1,
      });

      if (pairs.length > 0) {
        const best = pairs[0];
        fwdSeq = best.forward.sequence;
        revSeq = best.reverse.sequence;
        fwdAnnealLen = best.forward.annealingSequence.length;
        revAnnealLen = best.reverse.annealingSequence.length;
        fwdTm = best.forward.annealingTm.tm;
        revTm = best.reverse.annealingTm.tm;
        fwdFullTm = best.forward.fullTm.tm;
        revFullTm = best.reverse.fullTm.tm;
      } else {
        const bindLen = Math.min(22, partSeq.length);
        const fBind = partSeq.slice(0, bindLen);
        const rBind = reverseComplement(partSeq.slice(-bindLen), false);
        fwdSeq = fwdTail + fBind;
        revSeq = revTail + rBind;
        fwdAnnealLen = fBind.length;
        revAnnealLen = rBind.length;
        fwdTm = calculateTm(fBind, thermo).tm;
        revTm = calculateTm(rBind, thermo).tm;
        fwdFullTm = calculateTm(fwdSeq, thermo).tm;
        revFullTm = calculateTm(revSeq, thermo).tm;
      }
      if (cacheKey) {
        options.primerCache?.set(cacheKey, {
          fwdSeq,
          revSeq,
          fwdAnnealLen,
          revAnnealLen,
          fwdTm,
          revTm,
          fwdFullTm,
          revFullTm,
        });
      }
    } else {
      const fBind = partSeq;
      const rBind = reverseComplement(partSeq, false);
      fwdSeq = fwdTail + fBind;
      revSeq = revTail + rBind;
      fwdAnnealLen = fBind.length;
      revAnnealLen = rBind.length;
      fwdTm = calculateTm(fBind, thermo).tm;
      revTm = calculateTm(rBind, thermo).tm;
      fwdFullTm = calculateTm(fwdSeq, thermo).tm;
      revFullTm = calculateTm(revSeq, thermo).tm;
      if (cacheKey) {
        options.primerCache?.set(cacheKey, {
          fwdSeq,
          revSeq,
          fwdAnnealLen,
          revAnnealLen,
          fwdTm,
          revTm,
          fwdFullTm,
          revFullTm,
        });
      }
    }

    // Build exact PCR amplicon and simulate Type IIS restriction digest!
    const ampliconSeq = `${fwdTail}${partSeq}${reverseComplement(revTail, false)}`;
    const expectedCoreSeq = nativeLeftMatch ? partSeq : `${ohLeft}${partSeq}`;

    let chosenFrag: DigestFragment;
    const partHasInternalSites = internalSites.some((s) => s.partName === wp.label);

    if (!partHasInternalSites) {
      const digestFrags = simulateDigest(
        { sequence: ampliconSeq, topology: "linear" },
        [enzInfo.enzyme.name],
        { respectMethylation: false },
      );

      const expectedRightEnd = reverseComplement(ohRight, false);
      const exactMatch = digestFrags.find(
        (f) =>
          f.leftEnd.type === "5_prime" &&
          f.rightEnd.type === "5_prime" &&
          f.leftEnd.sequence === ohLeft &&
          f.rightEnd.sequence === expectedRightEnd &&
          f.sequence === expectedCoreSeq,
      );

      if (!exactMatch) {
        // Check if concatenating primer overhang with part boundary created an extra Type IIS site
        const ampliconSites = findRestrictionSites(
          { sequence: ampliconSeq, topology: "linear" },
          {
            enzymeNames: [enzInfo.enzyme.name],
            includeBlocked: true,
            includeNicking: false,
            methylationOverride: { dam: false, dcm: false, cpg: false },
          },
        );
        const expected5PrimeStart = safeClampLen;
        const expected3PrimeStart = ampliconSeq.length - safeClampLen - rec.length;
        const extraSites = ampliconSites.filter(
          (s) =>
            !(s.recognitionStart === expected5PrimeStart && s.strand === 1) &&
            !(s.recognitionStart === expected3PrimeStart && s.strand === -1),
        );
        if (ampliconSites.length > 2 || extraSites.length > 0) {
          warnings.push(
            `Junction overhang (${ohLeft}/${ohRight}) on part "${wp.label}" creates an extra ${enzInfo.enzyme.name} recognition site across the primer-part boundary; using intended full-length fragment for preview.`,
          );
          for (const extraSite of extraSites) {
            internalSites.push({
              partName: wp.label,
              position: Math.max(0, extraSite.recognitionStart - fwdTail.length),
              strand: extraSite.strand,
              recognitionSeq: extraSite.recognitionSeq,
            });
          }
          chosenFrag = {
            index: 1,
            length: expectedCoreSeq.length,
            start: fwdTail.length - addedLeftOverhangLen,
            end: fwdTail.length - addedLeftOverhangLen + expectedCoreSeq.length,
            wrapsOrigin: false,
            sequence: expectedCoreSeq,
            leftEnd: {
              type: "5_prime",
              sequence: ohLeft,
              length: ohLeft.length,
              enzymeName: enzInfo.enzyme.name,
            },
            rightEnd: {
              type: "5_prime",
              sequence: expectedRightEnd,
              length: ohRight.length,
              enzymeName: enzInfo.enzyme.name,
            },
            leftEnzyme: enzInfo.enzyme.name,
            rightEnzyme: enzInfo.enzyme.name,
          };
        } else {
          throw new Error(
            `Simulated ${enzInfo.enzyme.name} digest of part "${wp.label}" failed to yield expected sticky ends (${ohLeft} / ${expectedRightEnd}).`,
          );
        }
      } else {
        chosenFrag = exactMatch;
      }
    } else {
      // Un-domesticated part with internal sites: synthesize intended uncut full-length fragment
      // for preview while warning remains clearly surfaced in report.internalSites
      chosenFrag = {
        index: 1,
        length: expectedCoreSeq.length,
        start: fwdTail.length - addedLeftOverhangLen,
        end: fwdTail.length - addedLeftOverhangLen + expectedCoreSeq.length,
        wrapsOrigin: false,
        sequence: expectedCoreSeq,
        leftEnd: {
          type: "5_prime",
          sequence: ohLeft,
          length: ohLeft.length,
          enzymeName: enzInfo.enzyme.name,
        },
        rightEnd: {
          type: "5_prime",
          sequence: reverseComplement(ohRight, false),
          length: ohRight.length,
          enzymeName: enzInfo.enzyme.name,
        },
        leftEnzyme: enzInfo.enzyme.name,
        rightEnzyme: enzInfo.enzyme.name,
      };
    }

    digestedParts.push({
      partIndex: k,
      fragment: chosenFrag,
      addedLeftOverhangLen,
      leftOverhang: ohLeft,
      rightOverhang: ohRight,
    });

    const fwdPrimer: Primer = {
      id: makeUniqueId("primer-gg-f"),
      name: `${wp.label}_${enzInfo.enzyme.name}_F`,
      sequence: fwdSeq,
      start: 0, // updated after assembly offsets known
      end: fwdAnnealLen,
      strand: 1,
      tailLength: fwdTail.length,
      tm: Number(fwdTm.toFixed(1)),
      tmFull: Number(fwdFullTm.toFixed(1)),
      gcPercent: Number(gcContent(fwdSeq).toFixed(1)),
      color: "#F59E0B",
      notes: `Golden Gate (${enzInfo.enzyme.name}) forward primer; 5' overhang ${ohLeft}`,
    };

    const revPrimer: Primer = {
      id: makeUniqueId("primer-gg-r"),
      name: `${wp.label}_${enzInfo.enzyme.name}_R`,
      sequence: revSeq,
      start: Math.max(0, partSeq.length - revAnnealLen),
      end: partSeq.length,
      strand: -1,
      tailLength: revTail.length,
      tm: Number(revTm.toFixed(1)),
      tmFull: Number(revFullTm.toFixed(1)),
      gcPercent: Number(gcContent(revSeq).toFixed(1)),
      color: "#F59E0B",
      notes: `Golden Gate (${enzInfo.enzyme.name}) reverse primer; 3' junction overhang ${ohRight}`,
    };

    designedPrimers.push(fwdPrimer, revPrimer);
    primerOrders.push(
      buildPrimerOrderEntry(fwdPrimer, thermo),
      buildPrimerOrderEntry(revPrimer, thermo),
    );
  }

  // 4. Verify circular ligation compatibility across every junction and assemble product
  let assembledSeq = "";
  const remappedFeatures: Feature[] = [];
  const remappedPrimers: Primer[] = [];
  const sourceSpans: HistorySourceSpan[] = [];
  const junctions: JunctionPreview[] = [];

  for (let k = 0; k < numParts; k++) {
    const dp = digestedParts[k];
    const nextDp = digestedParts[(k + 1) % numParts];
    const ligCheck = canLigate(dp.fragment.rightEnd, nextDp.fragment.leftEnd);
    if (!ligCheck.compatible) {
      throw new Error(
        `Golden Gate ligation failed between "${workingParts[k].label}" and "${workingParts[(k + 1) % numParts].label}": ${ligCheck.reason ?? "incompatible overhangs"}.`,
      );
    }

    const wp = workingParts[k];
    const fragStartOffset = assembledSeq.length;
    const partBodyOffset = fragStartOffset + dp.addedLeftOverhangLen;
    const partBodyLen = wp.construct.sequence.length;

    assembledSeq += dp.fragment.sequence;

    // Remap features and primers from the (possibly domesticated) part construct
    remappedFeatures.push(
      ...remapFeaturesFromSpan(
        wp.construct,
        0,
        partBodyLen,
        partBodyLen,
        false,
        false,
        partBodyOffset,
        `gg${k + 1}`,
      ),
    );
    remappedPrimers.push(
      ...remapPrimersFromSpan(
        wp.construct,
        0,
        partBodyLen,
        partBodyLen,
        false,
        false,
        partBodyOffset,
        `gg${k + 1}`,
      ),
    );

    // Update designed primer annealing coordinates on the assembled construct
    const fPrimer = designedPrimers[k * 2];
    const rPrimer = designedPrimers[k * 2 + 1];
    fPrimer.start = partBodyOffset;
    fPrimer.end = partBodyOffset + (fPrimer.end - 0);
    rPrimer.start = partBodyOffset + rPrimer.start;
    rPrimer.end = partBodyOffset + rPrimer.end;

    sourceSpans.push({
      parentId: wp.originalParent.id,
      parentName: wp.label,
      parentStart: wp.parentStart,
      parentEnd: wp.parentEnd,
      childStart: partBodyOffset,
      childEnd: partBodyOffset + partBodyLen,
      inverted: wp.reversed,
      color: pickProvenanceColor(k),
    });

    const oh = dp.leftOverhang;
    const ohFidelity = report.perOverhangFidelity[oh];
    const jWarnings: string[] = [];
    if (ohFidelity !== undefined && ohFidelity < 0.95) {
      jWarnings.push(
        `Overhang "${oh}" fidelity is ${(ohFidelity * 100).toFixed(1)}% (<95%); consider substitution.`,
      );
    }

    junctions.push({
      index: k,
      leftPartName: workingParts[(k - 1 + numParts) % numParts].label,
      rightPartName: wp.label,
      position: fragStartOffset,
      junctionSequence: oh,
      metricValue: ohFidelity !== undefined ? Number((ohFidelity * 100).toFixed(2)) : undefined,
      metricLabel: "Potapov Fidelity (%)",
      warnings: jWarnings,
    });
  }

  // Verify no newly created Type IIS sites at junctions
  const postAssemblySites = findRestrictionSites(
    { sequence: assembledSeq, topology: "circular" },
    {
      enzymeNames: [enzInfo.enzyme.name],
      includeBlocked: true,
      includeNicking: false,
      methylationOverride: { dam: false, dcm: false, cpg: false },
    },
  );
  if (postAssemblySites.length > 0 && internalSites.length === 0) {
    warnings.push(
      `Assembled product contains ${postAssemblySites.length} ${enzInfo.enzyme.name} site(s) formed across a junction.`,
    );
  }

  const productId = makeUniqueId("construct-gg");
  const productName =
    options.productName ??
    `${workingParts[0].label}-${workingParts.slice(1).map((w) => w.label).join("-")}`;
  const parentConstructs = allInputParts.map((p) => p.construct);

  const historyNode = createHistoryNode({
    operation: "golden_gate",
    summary: `Golden Gate (${enzInfo.enzyme.name}) assembled ${numParts} parts (${workingParts.map((w) => w.label).join(" + ")}); Potapov fidelity ${(report.overallFidelity * 100).toFixed(1)}%`,
    parents: parentConstructs,
    enzymesUsed: [enzInfo.enzyme.name],
    primersUsed: designedPrimers.map((p) => p.name),
    sourceSpans,
    parameters: {
      productId,
      enzyme: enzInfo.enzyme.name,
      overhangs,
      overallFidelity: report.overallFidelity,
      domesticatedParts: domesticationResults.length,
    },
  });

  const mergedHistory = mergeHistories(parentConstructs, historyNode);

  const product = buildAssembledConstruct({
    id: productId,
    name: productName,
    description: `Golden Gate (${enzInfo.enzyme.name}) circular assembly of ${numParts} parts (${assembledSeq.length} bp, Potapov fidelity ${(report.overallFidelity * 100).toFixed(1)}%).`,
    topology: "circular",
    sequence: assembledSeq,
    features: remappedFeatures,
    primers: [...remappedPrimers, ...designedPrimers],
    history: mergedHistory,
    tags: ["golden-gate", enzInfo.enzyme.name],
    methylation: backbone.construct.metadata.methylation,
  });

  const protocolMarkdown = generateBenchProtocol({
    kind: "golden_gate",
    productName,
    enzymes: [enzInfo.enzyme.name],
    parts: workingParts.map((w) => ({ name: w.label, lengthBp: w.construct.sequence.length })),
    primers: designedPrimers.map((p) => ({ name: p.name, sequence: p.sequence, tm: p.tm })),
    goldenGateFidelity: report.overallFidelity,
    notes: warnings,
  });

  return {
    construct: product,
    primers: designedPrimers,
    primerOrders,
    junctions,
    warnings,
    protocolMarkdown,
    goldenGateReport: report,
    ...(domesticationResults.length > 0 ? { domesticationResults } : {}),
  };
}
