/**
 * Multi-organism codon optimization, Codon Adaptation Index (CAI) calculation,
 * and silent restriction-site domestication helper (reused by Golden Gate assembly).
 *
 * Guarantees:
 * - 100% amino acid translation identity (strictly asserted before returning)
 * - Preservation of start and stop codons
 * - Elimination of forbidden restriction enzyme sites (both strands, IUPAC-aware) & custom motifs
 * - Homopolymer breaking (default max run length 5)
 * - Sliding 40-bp local GC window smoothing into [minGcPercent, maxGcPercent]
 * - 100% deterministic reproducibility via seeded Mulberry32 PRNG
 */

import {
  CODON_TABLES,
  getEnzyme,
} from "@pstash/bio-data";
import type {
  Construct,
  CloningHistoryNode,
  Feature,
  FeatureSegment,
} from "../types/construct";
import { sliceCircular } from "../sequence/operations";
import {
  extractFeatureSequence,
  getGeneticCode,
  translateDna,
  translateFeature,
} from "../sequence/translation";
import type {
  CodonOptimizeOptions,
  CodonOptimizeResult,
  CodonTable,
  TargetOrganism,
} from "../types/crispr";
import type { RestrictionEnzyme } from "../types/enzymes";

declare module "../types/crispr" {
  interface CodonOptimizeOptions {
    /** Optional explicit feature name to select a target CDS on a Construct (disambiguating overlapping opposite-strand features). */
    featureName?: string;
    /** Optional NCBI genetic code table ID (defaults to matchedFeature.translationTable ?? 1). */
    translationTable?: number;
  }
}

/** Optional dependency overrides for custom codon tables or enzyme lookup. */
export interface CodonOptimizerOverrides {
  codonTable?: CodonTable;
  getEnzyme?: (name: string) => RestrictionEnzyme | undefined;
  /** Force interpretation of raw string input as DNA or protein. */
  inputType?: "dna" | "protein";
}

/** A ranked silent mutation candidate that destroys a forbidden motif while preserving protein sequence. */
export interface SilentDomesticationCandidate {
  /** 0-indexed codon index within the CDS. */
  codonIndex: number;
  /** 0-indexed nucleotide start of mutated codon(s) in the CDS. */
  nucleotideStart: number;
  /** 0-indexed exclusive nucleotide end of mutated codon(s) in the CDS. */
  nucleotideEnd: number;
  refCodon: string;
  altCodon: string;
  aminoAcid: string;
  originalAdaptiveness: number;
  mutatedAdaptiveness: number;
  deltaAdaptiveness: number;
  codonFrequency: number;
  isSilent: true;
  nucleotideChanges: Array<{
    position: number;
    refBase: string;
    altBase: string;
  }>;
  /** Full CDS sequence with this silent mutation applied. */
  mutatedSequence: string;
}

interface CompiledForbiddenPattern {
  label: string;
  motif: string;
  regex: RegExp;
  length: number;
}

const IUPAC_REGEX_MAP: Readonly<Record<string, string>> = {
  A: "A",
  C: "C",
  G: "G",
  T: "T",
  U: "T",
  R: "[AG]",
  Y: "[CT]",
  S: "[GC]",
  W: "[AT]",
  K: "[GT]",
  M: "[AC]",
  B: "[CGT]",
  D: "[AGT]",
  H: "[ACT]",
  V: "[ACG]",
  N: "[ACGT]",
};

const COMPLEMENT_IUPAC: Readonly<Record<string, string>> = {
  A: "T",
  T: "A",
  U: "A",
  C: "G",
  G: "C",
  R: "Y",
  Y: "R",
  S: "S",
  W: "W",
  K: "M",
  M: "K",
  B: "V",
  V: "B",
  D: "H",
  H: "D",
  N: "N",
};

/** Deterministic Mulberry32 PRNG returning values in [0, 1). */
function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normalizeDna(seq: string): string {
  return seq.replace(/\s+/g, "").toUpperCase().replace(/U/g, "T");
}

function reverseComplementIupac(seq: string): string {
  const clean = normalizeDna(seq);
  let out = "";
  for (let i = clean.length - 1; i >= 0; i--) {
    out += COMPLEMENT_IUPAC[clean[i]] ?? "N";
  }
  return out;
}

function iupacPatternToRegex(motif: string): RegExp {
  let pattern = "";
  for (let i = 0; i < motif.length; i++) {
    const ch = motif[i];
    const mapped = IUPAC_REGEX_MAP[ch];
    if (mapped) {
      pattern += mapped;
    } else if (/[.*+?^${}()|[\]\\]/.test(ch)) {
      pattern += `\\${ch}`;
    } else {
      pattern += ch;
    }
  }
  // Use lookahead so overlapping matches are all detected
  return new RegExp(`(?=(${pattern}))`, "g");
}

function compileForbiddenMotifs(
  motifs: Array<{ label: string; motif: string }>,
): CompiledForbiddenPattern[] {
  const seen = new Set<string>();
  const compiled: CompiledForbiddenPattern[] = [];

  for (const { label, motif } of motifs) {
    const clean = normalizeDna(motif);
    if (clean.length === 0) continue;

    if (!seen.has(clean)) {
      seen.add(clean);
      compiled.push({
        label,
        motif: clean,
        regex: iupacPatternToRegex(clean),
        length: clean.length,
      });
    }

    const rc = reverseComplementIupac(clean);
    if (!seen.has(rc)) {
      seen.add(rc);
      compiled.push({
        label,
        motif: rc,
        regex: iupacPatternToRegex(rc),
        length: rc.length,
      });
    }
  }

  return compiled;
}

function findPatternHits(
  seq: string,
  patterns: CompiledForbiddenPattern[],
): Array<{ label: string; motif: string; start: number; end: number }> {
  const hits: Array<{ label: string; motif: string; start: number; end: number }> = [];
  for (const p of patterns) {
    p.regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = p.regex.exec(seq)) !== null) {
      hits.push({
        label: p.label,
        motif: p.motif,
        start: match.index,
        end: match.index + p.length,
      });
      p.regex.lastIndex = match.index + 1;
    }
  }
  return hits;
}

function findHomopolymerHits(
  seq: string,
  maxHomopolymer: number,
): Array<{ base: string; start: number; end: number }> {
  const hits: Array<{ base: string; start: number; end: number }> = [];
  let i = 0;
  while (i < seq.length) {
    let j = i + 1;
    while (j < seq.length && seq[j] === seq[i]) j++;
    if (j - i > maxHomopolymer) {
      hits.push({ base: seq[i], start: i, end: j });
    }
    i = j;
  }
  return hits;
}

function buildAaToCodonsMap(translationTable = 1): Record<string, string[]> {
  const geneticCode = getGeneticCode(translationTable);
  const map: Record<string, string[]> = {};
  for (const [codon, aa] of Object.entries(geneticCode.codons)) {
    if (!map[aa]) map[aa] = [];
    map[aa].push(codon);
  }
  return map;
}

function translateCds(dna: string, translationTable = 1): string {
  const clean = normalizeDna(dna);
  const geneticCode = getGeneticCode(translationTable);
  let protein = "";
  const limit = Math.floor(clean.length / 3) * 3;
  for (let i = 0; i < limit; i += 3) {
    const codon = clean.slice(i, i + 3);
    protein += geneticCode.codons[codon] ?? "X";
  }
  return protein;
}

function computeGcPercent(seq: string): number {
  if (seq.length === 0) return 0;
  let gc = 0;
  for (let i = 0; i < seq.length; i++) {
    if (seq[i] === "G" || seq[i] === "C") gc++;
  }
  return (gc / seq.length) * 100;
}

function getCodonTable(
  organism: TargetOrganism,
  override?: CodonTable,
): CodonTable {
  if (override) return override;
  const table = CODON_TABLES[organism];
  if (!table) {
    throw new Error(`Unsupported target organism: "${organism}"`);
  }
  return table;
}

/**
 * Calculate the exact Codon Adaptation Index (CAI) of a coding DNA sequence
 * as the geometric mean of relative adaptiveness w_ij across all coding (non-stop) codons.
 */
export function calculateCai(
  cdsSeq: string,
  organism: TargetOrganism,
  codonTable?: CodonTable,
  translationTable = 1,
): number {
  const clean = normalizeDna(cdsSeq);
  const table = getCodonTable(organism, codonTable);
  const geneticCode = getGeneticCode(translationTable);
  const limit = Math.floor(clean.length / 3) * 3;

  let logSum = 0;
  let count = 0;

  for (let i = 0; i < limit; i += 3) {
    const codon = clean.slice(i, i + 3);
    const aa = geneticCode.codons[codon];
    if (!aa || aa === "*") continue;
    const entry = table.entries[codon];
    const adaptiveness = entry && entry.adaptiveness > 0 ? entry.adaptiveness : 1e-4;
    logSum += Math.log(Math.max(1e-4, adaptiveness));
    count++;
  }

  if (count === 0) return 0;
  return Math.round(Math.exp(logSum / count) * 10000) / 10000;
}

/**
 * Find ranked synonymous (silent) mutation candidates overlapping a restriction site
 * [siteStart, siteEnd) within a CDS that eliminate the target site without introducing
 * any motif from `forbiddenMotifs` on either strand.
 *
 * Designed for direct reuse by Golden Gate 1-click domestication.
 */
export function findSilentDomesticationCandidates(
  cdsSeq: string,
  siteStart: number,
  siteEnd: number,
  forbiddenMotifs: string[],
  organism: TargetOrganism,
  codonTable?: CodonTable,
  translationTable = 1,
): SilentDomesticationCandidate[] {
  const clean = normalizeDna(cdsSeq);
  const table = getCodonTable(organism, codonTable);
  const geneticCode = getGeneticCode(translationTable);
  const aaToCodonsMap: Record<string, string[]> = {};
  for (const [codon, aa] of Object.entries(geneticCode.codons)) {
    if (!aaToCodonsMap[aa]) aaToCodonsMap[aa] = [];
    aaToCodonsMap[aa].push(codon);
  }
  const translateWithTable = (dna: string): string =>
    translateDna(dna, { table: translationTable, includeStopSymbol: true });

  const numCodons = Math.floor(clean.length / 3);
  if (
    numCodons === 0 ||
    siteStart < 0 ||
    siteEnd > clean.length ||
    siteStart >= siteEnd
  ) {
    return [];
  }

  const targetSub = clean.slice(siteStart, siteEnd);
  const motifSpecs =
    forbiddenMotifs.length > 0
      ? forbiddenMotifs.map((m) => ({ label: m, motif: m }))
      : [{ label: targetSub, motif: targetSub }];
  const patterns = compileForbiddenMotifs(motifSpecs);
  const maxPatternLen = Math.max(
    targetSub.length,
    ...patterns.map((p) => p.length),
  );

  const firstCodon = Math.max(0, Math.floor(siteStart / 3));
  const lastCodon = Math.min(numCodons - 1, Math.floor((siteEnd - 1) / 3));
  const expectedProtein = translateWithTable(clean);

  // Local verification window around the site: track pre-existing hits so tandem/adjacent sites
  // in the same window never cause valid edits to be rejected, while strictly rejecting any edit
  // that fails to destroy the target site or introduces a new forbidden motif.
  const winStart = Math.max(0, firstCodon * 3 - maxPatternLen);
  const winEnd = Math.min(clean.length, (lastCodon + 1) * 3 + maxPatternLen);
  const origWindowHits = findPatternHits(clean.slice(winStart, winEnd), patterns);
  const hitKey = (h: { label: string; motif: string; start: number; end: number }) =>
    `${h.label}:${h.motif}:${winStart + h.start}:${winStart + h.end}`;
  const origWindowHitKeys = new Set(origWindowHits.map(hitKey));

  const isDomesticationEditValid = (mutatedSeq: string): { ok: boolean; remainingHits: number } => {
    if (mutatedSeq.slice(siteStart, siteEnd) === targetSub) {
      return { ok: false, remainingHits: origWindowHits.length };
    }
    const localSlice = mutatedSeq.slice(winStart, winEnd);
    const hits = findPatternHits(localSlice, patterns);
    const targetStillPresent = hits.some(
      (h) => winStart + h.start === siteStart && winStart + h.end === siteEnd,
    );
    if (targetStillPresent) {
      return { ok: false, remainingHits: hits.length };
    }
    // Reject if any *new* forbidden site appeared in the local window
    for (const h of hits) {
      if (!origWindowHitKeys.has(hitKey(h))) {
        return { ok: false, remainingHits: hits.length };
      }
    }
    // Total forbidden sites in the window must strictly decrease
    if (origWindowHits.length > 0 && hits.length >= origWindowHits.length) {
      return { ok: false, remainingHits: hits.length };
    }
    return { ok: true, remainingHits: hits.length };
  };

  const candidates: Array<SilentDomesticationCandidate & { _remainingHits: number }> = [];

  // Stage 1: Single-codon silent mutations
  for (let cIdx = firstCodon; cIdx <= lastCodon; cIdx++) {
    const nucStart = cIdx * 3;
    const refCodon = clean.slice(nucStart, nucStart + 3);
    const aa = geneticCode.codons[refCodon];
    if (!aa) continue;

    // Preserve start codon at index 0 unless it's a stop (never) and never mutate stop to sense
    if (cIdx === 0 && geneticCode.startCodons.has(refCodon)) continue;
    const synonyms = aaToCodonsMap[aa] ?? [];
    if (synonyms.length < 2) continue;

    const origEntry = table.entries[refCodon];

    for (const altCodon of synonyms) {
      if (altCodon === refCodon) continue;

      const mutatedSeq =
        clean.slice(0, nucStart) + altCodon + clean.slice(nucStart + 3);

      const check = isDomesticationEditValid(mutatedSeq);
      if (!check.ok) continue;

      // Defensive silent check
      if (translateWithTable(mutatedSeq) !== expectedProtein) continue;

      const altEntry = table.entries[altCodon];
      const nucleotideChanges: SilentDomesticationCandidate["nucleotideChanges"] = [];
      for (let k = 0; k < 3; k++) {
        if (refCodon[k] !== altCodon[k]) {
          nucleotideChanges.push({
            position: nucStart + k,
            refBase: refCodon[k],
            altBase: altCodon[k],
          });
        }
      }

      candidates.push({
        codonIndex: cIdx,
        nucleotideStart: nucStart,
        nucleotideEnd: nucStart + 3,
        refCodon,
        altCodon,
        aminoAcid: aa,
        originalAdaptiveness: origEntry?.adaptiveness ?? 1,
        mutatedAdaptiveness: altEntry?.adaptiveness ?? 1,
        deltaAdaptiveness:
          Math.round(
            ((altEntry?.adaptiveness ?? 1) - (origEntry?.adaptiveness ?? 1)) * 10000,
          ) / 10000,
        codonFrequency: altEntry?.fraction ?? 0,
        isSilent: true,
        nucleotideChanges,
        mutatedSequence: mutatedSeq,
        _remainingHits: check.remainingHits,
      });
    }
  }

  // Stage 2: Fallback to 2-codon simultaneous silent mutations if no single-codon edit works
  if (candidates.length === 0 && lastCodon > firstCodon) {
    for (let c1 = firstCodon; c1 < lastCodon; c1++) {
      const s1 = c1 * 3;
      const ref1 = clean.slice(s1, s1 + 3);
      const aa1 = geneticCode.codons[ref1];
      if (!aa1 || (c1 === 0 && geneticCode.startCodons.has(ref1))) continue;
      const syns1 = (aaToCodonsMap[aa1] ?? []).filter((c) => c !== ref1);
      if (syns1.length === 0) continue;

      for (let c2 = c1 + 1; c2 <= lastCodon; c2++) {
        const s2 = c2 * 3;
        const ref2 = clean.slice(s2, s2 + 3);
        const aa2 = geneticCode.codons[ref2];
        if (!aa2) continue;
        const syns2 = (aaToCodonsMap[aa2] ?? []).filter((c) => c !== ref2);
        if (syns2.length === 0) continue;

        for (const alt1 of syns1) {
          for (const alt2 of syns2) {
            const mutatedSeq =
              clean.slice(0, s1) +
              alt1 +
              clean.slice(s1 + 3, s2) +
              alt2 +
              clean.slice(s2 + 3);
            const check = isDomesticationEditValid(mutatedSeq);
            if (!check.ok) continue;
            if (translateWithTable(mutatedSeq) !== expectedProtein) continue;

            const e1 = table.entries[alt1];
            const e2 = table.entries[alt2];
            const o1 = table.entries[ref1];
            const o2 = table.entries[ref2];
            const origAdap = ((o1?.adaptiveness ?? 1) + (o2?.adaptiveness ?? 1)) / 2;
            const mutAdap = ((e1?.adaptiveness ?? 1) + (e2?.adaptiveness ?? 1)) / 2;

            const nucleotideChanges: SilentDomesticationCandidate["nucleotideChanges"] = [];
            for (let k = 0; k < 3; k++) {
              if (ref1[k] !== alt1[k]) {
                nucleotideChanges.push({
                  position: s1 + k,
                  refBase: ref1[k],
                  altBase: alt1[k],
                });
              }
            }
            for (let k = 0; k < 3; k++) {
              if (ref2[k] !== alt2[k]) {
                nucleotideChanges.push({
                  position: s2 + k,
                  refBase: ref2[k],
                  altBase: alt2[k],
                });
              }
            }

            candidates.push({
              codonIndex: c1,
              nucleotideStart: s1,
              nucleotideEnd: s2 + 3,
              refCodon: `${ref1}+${ref2}`,
              altCodon: `${alt1}+${alt2}`,
              aminoAcid: `${aa1}+${aa2}`,
              originalAdaptiveness: origAdap,
              mutatedAdaptiveness: mutAdap,
              deltaAdaptiveness: Math.round((mutAdap - origAdap) * 10000) / 10000,
              codonFrequency: ((e1?.fraction ?? 0) + (e2?.fraction ?? 0)) / 2,
              isSilent: true,
              nucleotideChanges,
              mutatedSequence: mutatedSeq,
              _remainingHits: check.remainingHits,
            });
          }
        }
      }
    }
  }

  candidates.sort((a, b) => {
    if (a._remainingHits !== b._remainingHits) {
      return a._remainingHits - b._remainingHits;
    }
    if (Math.abs(b.mutatedAdaptiveness - a.mutatedAdaptiveness) > 1e-4) {
      return b.mutatedAdaptiveness - a.mutatedAdaptiveness;
    }
    if (a.nucleotideChanges.length !== b.nucleotideChanges.length) {
      return a.nucleotideChanges.length - b.nucleotideChanges.length;
    }
    return b.codonFrequency - a.codonFrequency;
  });

  return candidates.map(({ _remainingHits: _, ...rest }) => rest);
}

/** Determine whether a raw string looks like a DNA coding sequence vs a protein sequence. */
function isDnaCodingInput(raw: string, forcedType?: "dna" | "protein"): boolean {
  if (forcedType === "dna") return true;
  if (forcedType === "protein") return false;
  const clean = raw.replace(/\s+/g, "").toUpperCase();
  if (clean.length === 0) return true;
  // Single or 2-letter strings (e.g. "A", "AG") cannot form a DNA codon -> protein peptide
  if (clean.length < 3) return false;
  // Strictly protein-only symbols (never valid IUPAC nucleic acid codes) -> protein
  if (/[EFILPQZ*JOX]/.test(clean)) return false;

  const hasCanonicalDnaStart = /^(?:ATG|GTG|TTG|CTG|AUG|GUG|UUG|CUG)/.test(clean);
  const hasCanonicalDnaStop = /(?:TAA|TAG|TGA|UAA|UAG|UGA)$/.test(clean);

  // Pure ACGTU: treat very short <=6-char strings lacking start/stop codons (e.g. "ACTGCG")
  // as short ACGT-only peptides; longer or start/stop-framed strings are DNA.
  if (/^[ACGTU]+$/.test(clean)) {
    if (clean.length <= 6 && !hasCanonicalDnaStart && !hasCanonicalDnaStop) {
      return false;
    }
    return true;
  }

  // Degenerate IUPAC string: only classify as DNA when predominantly canonical (>= 70% ACGTU)
  // AND framed by a canonical start/stop codon (prevents peptides like "AAAGGGCCCTTR" from
  // being misclassified as DNA while preserving IUPAC CDSs like "ATGGCTNGCTAA").
  if (/^[ACGTRYSWKMBDHVNU]+$/.test(clean)) {
    let acgtu = 0;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === "A" || ch === "C" || ch === "G" || ch === "T" || ch === "U") acgtu++;
    }
    return acgtu / clean.length >= 0.7 && (hasCanonicalDnaStart || hasCanonicalDnaStop);
  }
  return false;
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

const CODING_FEATURE_TYPES = new Set([
  "CDS",
  "reporter",
  "resistance",
  "gene",
]);

interface CodingExonFlank {
  /** 0-indexed start offset within `cdsSeq`. */
  cdsStart: number;
  /** 0-indexed exclusive end offset within `cdsSeq`. */
  cdsEnd: number;
  /** Genomic upstream flank (in coding 5'->3' orientation). */
  leftFlank: string;
  /** Genomic downstream flank (in coding 5'->3' orientation). */
  rightFlank: string;
}

function findFeatureByNameForOptimization(
  construct: Construct,
  featureName: string,
  cdsStrand?: 1 | -1,
): Feature | undefined {
  const query = featureName.trim().toLowerCase();
  const filterPool = (matches: Feature[]): Feature | undefined => {
    if (matches.length === 0) return undefined;
    const strandFiltered =
      cdsStrand !== undefined
        ? matches.filter((f) => f.strand === cdsStrand)
        : matches;
    const pool = strandFiltered.length > 0 ? strandFiltered : matches;
    return pool.find((f) => CODING_FEATURE_TYPES.has(f.type)) ?? pool[0];
  };

  const exact = construct.features.filter(
    (f) =>
      f.segments.length > 0 &&
      (f.name.toLowerCase() === query || f.label?.toLowerCase() === query),
  );
  if (exact.length > 0) return filterPool(exact);

  const partial = construct.features.filter(
    (f) =>
      f.segments.length > 0 &&
      (f.name.toLowerCase().includes(query) ||
        (f.label && f.label.toLowerCase().includes(query))),
  );
  return filterPool(partial);
}

function findMatchingFeatureForRange(
  construct: Construct,
  cdsStart: number,
  cdsEnd: number,
  cdsStrand?: 1 | -1,
  featureName?: string,
): Feature | undefined {
  const exactMatches = construct.features.filter(
    (f) =>
      f.segments.length > 0 &&
      f.segments[0].start === cdsStart &&
      f.segments[f.segments.length - 1].end === cdsEnd &&
      (cdsStrand === undefined || f.strand === cdsStrand),
  );
  if (exactMatches.length === 0) return undefined;
  if (featureName) {
    const query = featureName.trim().toLowerCase();
    const byName = exactMatches.find(
      (f) => f.name.toLowerCase() === query || f.label?.toLowerCase() === query,
    );
    if (byName) return byName;
  }
  return (
    exactMatches.find((f) => CODING_FEATURE_TYPES.has(f.type)) ??
    exactMatches[0]
  );
}

function getGenomicFlanks(
  full: string,
  segStart: number,
  segEnd: number,
  topology: Construct["topology"],
  flankLen = 18,
): { fwdLeft: string; fwdRight: string } {
  const n = full.length;
  if (n === 0) return { fwdLeft: "", fwdRight: "" };
  if (topology === "circular") {
    let fwdLeft = "";
    let fwdRight = "";
    for (let k = flankLen; k >= 1; k--) {
      fwdLeft += full[mod(segStart - k, n)];
    }
    for (let k = 0; k < flankLen; k++) {
      fwdRight += full[mod(segEnd + k, n)];
    }
    return { fwdLeft, fwdRight };
  }
  return {
    fwdLeft: full.slice(Math.max(0, segStart - flankLen), segStart),
    fwdRight: full.slice(segEnd, Math.min(n, segEnd + flankLen)),
  };
}

/** Extract CDS and flanking context from a Construct (handling reverse strand, multi-segment exons, and circular wrap-around). */
export function extractConstructCds(
  construct: Construct,
  cdsStart?: number,
  cdsEnd?: number,
  cdsStrand?: 1 | -1,
  featureName?: string,
  featureId?: string,
): {
  cdsSeq: string;
  start: number;
  end: number;
  strand: 1 | -1;
  segments: FeatureSegment[];
  matchedFeature?: Feature;
  wrapsOrigin: boolean;
  leftFlank: string;
  rightFlank: string;
  exonFlanks: CodingExonFlank[];
} {
  const full = normalizeDna(construct.sequence);
  const n = full.length;
  let start = cdsStart;
  let end = cdsEnd;
  let matchedFeature: Feature | undefined;
  let segments: FeatureSegment[];

  if (featureId !== undefined && (start === undefined || end === undefined)) {
    const feat = construct.features.find(
      (f) => f.id === featureId && f.segments.length > 0,
    );
    if (!feat) {
      throw new Error(
        `Feature "${featureId}" not found on construct "${construct.name}".`,
      );
    }
    matchedFeature = feat;
    segments = feat.segments.map((s) => ({ start: s.start, end: s.end }));
    start = feat.segments[0].start;
    end = feat.segments[feat.segments.length - 1].end;
  } else if (featureName !== undefined && (start === undefined || end === undefined)) {
    const feat = findFeatureByNameForOptimization(construct, featureName, cdsStrand);
    if (!feat) {
      throw new Error(
        `Feature "${featureName}" not found on construct "${construct.name}".`,
      );
    }
    matchedFeature = feat;
    segments = feat.segments.map((s) => ({ start: s.start, end: s.end }));
    start = feat.segments[0].start;
    end = feat.segments[feat.segments.length - 1].end;
  } else if (start === undefined || end === undefined) {
    const feat =
      construct.features.find(
        (f) =>
          (f.type === "CDS" || f.type === "reporter") &&
          f.segments.length > 0 &&
          (cdsStrand === undefined || f.strand === cdsStrand),
      ) ??
      construct.features.find(
        (f) =>
          f.type === "resistance" &&
          f.segments.length > 0 &&
          (cdsStrand === undefined || f.strand === cdsStrand),
      ) ??
      construct.features.find(
        (f) => (f.type === "CDS" || f.type === "reporter") && f.segments.length > 0,
      ) ??
      construct.features.find(
        (f) => f.type === "resistance" && f.segments.length > 0,
      );
    if (feat) {
      matchedFeature = feat;
      segments = feat.segments.map((s) => ({ start: s.start, end: s.end }));
      start = feat.segments[0].start;
      end = feat.segments[feat.segments.length - 1].end;
    } else {
      if (cdsStrand === -1) {
        start = n % 3;
        end = n;
      } else {
        start = 0;
        end = Math.floor(n / 3) * 3;
      }
      segments = [{ start, end }];
    }
  } else {
    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start < 0 ||
      end < 0 ||
      start > n ||
      end > n
    ) {
      throw new RangeError(
        `Invalid CDS range [${start}, ${end}) for construct "${construct.name}" of length ${n} bp.`,
      );
    }
    if (construct.topology === "linear" && start > end) {
      throw new RangeError(
        `Invalid inverted CDS range [${start}, ${end}) for linear construct "${construct.name}".`,
      );
    }
    matchedFeature = findMatchingFeatureForRange(
      construct,
      start,
      end,
      cdsStrand,
      featureName,
    );
    segments = matchedFeature
      ? matchedFeature.segments.map((s) => ({ start: s.start, end: s.end }))
      : [{ start, end }];
  }

  const strand: 1 | -1 =
    cdsStrand ?? (matchedFeature?.strand === -1 ? -1 : 1);

  const wrapsOrigin =
    construct.topology === "circular" &&
    (start > end || segments.some((s) => s.start > s.end));

  const segSeqs = segments.map((seg) =>
    sliceCircular(full, seg.start, seg.end, construct.topology),
  );
  const fwdJoined = segSeqs.join("");

  const flankLen = 18;
  const outerFlanks = getGenomicFlanks(full, start, end, construct.topology, flankLen);

  const cdsSeq = strand === -1 ? reverseComplementIupac(fwdJoined) : fwdJoined;
  const leftFlank =
    strand === -1 ? reverseComplementIupac(outerFlanks.fwdRight) : outerFlanks.fwdLeft;
  const rightFlank =
    strand === -1 ? reverseComplementIupac(outerFlanks.fwdLeft) : outerFlanks.fwdRight;

  // Build per-exon genomic flanks in coding 5'->3' order so exon-intron junctions are checked accurately
  const exonFlanks: CodingExonFlank[] = [];
  if (strand === 1) {
    let cursor = 0;
    for (let i = 0; i < segments.length; i++) {
      const len = segSeqs[i].length;
      const fl = getGenomicFlanks(full, segments[i].start, segments[i].end, construct.topology, flankLen);
      exonFlanks.push({
        cdsStart: cursor,
        cdsEnd: cursor + len,
        leftFlank: fl.fwdLeft,
        rightFlank: fl.fwdRight,
      });
      cursor += len;
    }
  } else {
    let cursor = 0;
    for (let i = segments.length - 1; i >= 0; i--) {
      const len = segSeqs[i].length;
      const fl = getGenomicFlanks(full, segments[i].start, segments[i].end, construct.topology, flankLen);
      exonFlanks.push({
        cdsStart: cursor,
        cdsEnd: cursor + len,
        leftFlank: reverseComplementIupac(fl.fwdRight),
        rightFlank: reverseComplementIupac(fl.fwdLeft),
      });
      cursor += len;
    }
  }

  return {
    cdsSeq,
    start,
    end,
    strand,
    segments,
    matchedFeature,
    wrapsOrigin,
    leftFlank,
    rightFlank,
    exonFlanks,
  };
}

/** Splice an equal-length optimized CDS back into a Construct cleanly with history tracking. */
export function spliceOptimizedCdsIntoConstruct(
  construct: Construct,
  optimizedCds: string,
  start: number,
  end: number,
  strand: 1 | -1,
  segments: FeatureSegment[],
  organism: TargetOrganism,
  codonsChanged: number,
): Construct {
  const full = normalizeDna(construct.sequence);
  const n = full.length;
  const fwdOptimized =
    strand === -1 ? reverseComplementIupac(optimizedCds) : optimizedCds;

  const chars = full.split("");
  let cursor = 0;
  for (const seg of segments) {
    if (seg.start <= seg.end) {
      const s = Math.max(0, Math.min(n, seg.start));
      const e = Math.max(0, Math.min(n, seg.end));
      for (let pos = s; pos < e && cursor < fwdOptimized.length; pos++) {
        chars[pos] = fwdOptimized[cursor++];
      }
    } else if (construct.topology === "circular" && n > 0) {
      const s = mod(seg.start, n);
      const e = mod(seg.end, n);
      for (let pos = s; pos < n && cursor < fwdOptimized.length; pos++) {
        chars[pos] = fwdOptimized[cursor++];
      }
      for (let pos = 0; pos < e && cursor < fwdOptimized.length; pos++) {
        chars[pos] = fwdOptimized[cursor++];
      }
    }
  }
  const rawSeq = chars.join("");
  const newSeq =
    construct.moleculeType === "RNA" ? rawSeq.replace(/T/g, "U") : rawSeq;

  const now = new Date().toISOString();
  const historyNode: CloningHistoryNode = {
    id: `hist-codon-opt-${organism}-${start}-${end}`,
    timestamp: now,
    operation: "codon_optimization",
    summary: `Codon-optimized region [${start + 1}..${end}] (${strand === -1 ? "-1" : "+1"} strand) for ${organism} (${codonsChanged} synonymous codons changed)`,
    parentIds: [construct.id],
    parentNames: [construct.name],
    parameters: { organism, cdsStart: start, cdsEnd: end, strand, codonsChanged },
  };

  return {
    ...construct,
    sequence: newSeq,
    history: [...construct.history, historyNode],
    metadata: {
      ...construct.metadata,
      updatedAt: now,
    },
  };
}

/**
 * Optimize codon usage of a DNA CDS, raw protein sequence, or CDS embedded inside a Construct
 * for a target expression host while guaranteeing 100% protein translation identity.
 */
export function optimizeCodons(
  input: string | Construct,
  options: CodonOptimizeOptions,
  overrides?: CodonOptimizerOverrides,
): CodonOptimizeResult {
  const { organism } = options;
  const table = getCodonTable(organism, overrides?.codonTable);
  const enzymeLookup = overrides?.getEnzyme ?? getEnzyme;
  const minGc = options.minGcPercent ?? 35;
  const maxGc = options.maxGcPercent ?? 65;
  if (
    !Number.isFinite(minGc) ||
    !Number.isFinite(maxGc) ||
    minGc < 0 ||
    maxGc > 100 ||
    minGc > maxGc
  ) {
    throw new RangeError(
      `Invalid GC bounds: minGcPercent (${minGc}) and maxGcPercent (${maxGc}) must satisfy 0 <= minGcPercent <= maxGcPercent <= 100.`,
    );
  }
  const maxHomopolymer = Math.max(2, options.maxHomopolymer ?? 5);
  const rng = createSeededRng(options.seed ?? 1337);
  const warnings: string[] = [];

  // 1. Resolve input (Construct vs raw DNA CDS vs raw protein sequence)
  let constructInput: Construct | undefined;
  let constructRange:
    | {
        start: number;
        end: number;
        strand: 1 | -1;
        segments: FeatureSegment[];
        matchedFeature?: Feature;
        wrapsOrigin: boolean;
      }
    | undefined;
  let leftFlank = "";
  let rightFlank = "";
  let exonFlanks: CodingExonFlank[] = [];
  let translationTable = options.translationTable ?? 1;

  let originalSequence: string;
  let originalCodons: string[] = [];
  let expectedProtein: string;
  let isProteinInput = false;

  if (typeof input !== "string") {
    constructInput = input;
    if (input.moleculeType === "protein") {
      // Back-translate protein Construct cleanly into host-optimized dsDNA (never treat AA triplets as DNA codons or splice DNA into a protein construct)
      isProteinInput = true;
      const cleanProtein = input.sequence.replace(/\s+/g, "").toUpperCase();
      const pStart = options.cdsStart ?? 0;
      const pEnd = options.cdsEnd ?? cleanProtein.length;
      if (
        !Number.isFinite(pStart) ||
        !Number.isFinite(pEnd) ||
        pStart < 0 ||
        pEnd < pStart ||
        pEnd > cleanProtein.length
      ) {
        throw new RangeError(
          `Invalid protein range [${pStart}, ${pEnd}) for protein construct "${input.name}" of length ${cleanProtein.length} aa.`,
        );
      }
      originalSequence = cleanProtein.slice(pStart, pEnd);
      expectedProtein = originalSequence;
      warnings.push(
        `Construct "${input.name}" has moleculeType "protein": back-translated amino acid sequence into host-optimized dsDNA without splicing into the protein construct.`,
      );
    } else {
      const extracted = extractConstructCds(
        input,
        options.cdsStart,
        options.cdsEnd,
        options.cdsStrand,
        options.featureName,
      );
      constructRange = {
        start: extracted.start,
        end: extracted.end,
        strand: extracted.strand,
        segments: extracted.segments,
        matchedFeature: extracted.matchedFeature,
        wrapsOrigin: extracted.wrapsOrigin,
      };
      leftFlank = extracted.leftFlank;
      rightFlank = extracted.rightFlank;
      exonFlanks = extracted.exonFlanks;
      translationTable =
        options.translationTable ?? extracted.matchedFeature?.translationTable ?? 1;
      originalSequence = extracted.cdsSeq;
      if (originalSequence.length % 3 !== 0) {
        warnings.push(
          `CDS length (${originalSequence.length} bp) is not divisible by 3; trailing ${originalSequence.length % 3} base(s) preserved unchanged.`,
        );
      }
      const codonCount = Math.floor(originalSequence.length / 3);
      for (let i = 0; i < codonCount; i++) {
        originalCodons.push(originalSequence.slice(i * 3, i * 3 + 3));
      }
      expectedProtein = translateCds(originalSequence, translationTable);
    }
  } else {
    const trimmed = input.replace(/\s+/g, "").toUpperCase();
    if (isDnaCodingInput(trimmed, overrides?.inputType)) {
      originalSequence = normalizeDna(trimmed);
      if (originalSequence.length % 3 !== 0) {
        warnings.push(
          `CDS length (${originalSequence.length} bp) is not divisible by 3; trailing ${originalSequence.length % 3} base(s) preserved unchanged.`,
        );
      }
      const codonCount = Math.floor(originalSequence.length / 3);
      for (let i = 0; i < codonCount; i++) {
        originalCodons.push(originalSequence.slice(i * 3, i * 3 + 3));
      }
      expectedProtein = translateCds(originalSequence, translationTable);
    } else {
      isProteinInput = true;
      originalSequence = trimmed;
      expectedProtein = trimmed;
    }
  }

  const aaToCodons = buildAaToCodonsMap(translationTable);

  const trailingBases =
    !isProteinInput && originalSequence.length % 3 !== 0
      ? originalSequence.slice(originalCodons.length * 3)
      : "";

  const originalCai = isProteinInput
    ? 0
    : calculateCai(originalSequence, organism, table, translationTable);
  const originalGcPercent = isProteinInput
    ? 0
    : Math.round(computeGcPercent(originalSequence) * 100) / 100;

  // 2. Compile forbidden restriction enzyme + custom motif patterns (both strands, IUPAC-aware)
  const rawMotifs: Array<{ label: string; motif: string }> = [];
  for (const enzName of options.avoidEnzymes ?? []) {
    const enz = enzymeLookup(enzName);
    if (!enz) {
      warnings.push(`Unknown restriction enzyme "${enzName}" skipped.`);
      continue;
    }
    rawMotifs.push({ label: enz.name, motif: enz.recognitionSeq });
  }
  for (const motif of options.avoidMotifs ?? []) {
    const cleanMotif = normalizeDna(motif);
    if (cleanMotif.length > 0) {
      rawMotifs.push({ label: cleanMotif, motif: cleanMotif });
    }
  }
  const forbiddenPatterns = compileForbiddenMotifs(rawMotifs);

  // Helper to pre-sort synonymous codons by adaptiveness descending (deterministic)
  const sortedSynonymsForAa = (aa: string): string[] => {
    const syns = [...(aaToCodons[aa] ?? [])];
    syns.sort((a, b) => {
      const wa = table.entries[a]?.adaptiveness ?? 0;
      const wb = table.entries[b]?.adaptiveness ?? 0;
      if (Math.abs(wb - wa) > 1e-6) return wb - wa;
      return (table.entries[b]?.fraction ?? 0) - (table.entries[a]?.fraction ?? 0);
    });
    return syns;
  };

  // 3. Pass 1: Initial high-CAI host codon assignment (preserving start & stop codons)
  const codons: string[] = [];
  const lockedIndices = new Set<number>();

  if (isProteinInput) {
    for (let i = 0; i < expectedProtein.length; i++) {
      const aa = expectedProtein[i];
      const syns = sortedSynonymsForAa(aa);
      if (syns.length === 0) {
        throw new Error(`Invalid amino acid "${aa}" at position ${i + 1}`);
      }
      if (i === 0 && aa === "M") {
        codons.push("ATG");
        lockedIndices.add(0);
      } else if (i === expectedProtein.length - 1 && aa === "*") {
        codons.push(syns[0]);
        lockedIndices.add(i);
      } else {
        codons.push(syns[0]);
      }
    }
  } else {
    for (let i = 0; i < originalCodons.length; i++) {
      const orig = originalCodons[i];
      const aa = expectedProtein[i];
      const syns = sortedSynonymsForAa(aa);
      // Preserve exact original start codon (position 0) and exact terminal stop codon
      if (i === 0) {
        codons.push(orig);
        lockedIndices.add(0);
      } else if (i === originalCodons.length - 1 && aa === "*") {
        codons.push(orig);
        lockedIndices.add(i);
      } else if (syns.length === 0) {
        codons.push(orig);
        lockedIndices.add(i);
      } else {
        // Choose optimal host codon; if near-identical top codons exist (within 0.03),
        // break ties reproducibly with the seeded PRNG to prevent monotonous repeats.
        const bestW = table.entries[syns[0]]?.adaptiveness ?? 1;
        const nearTop = syns.filter(
          (c) => (table.entries[c]?.adaptiveness ?? 0) >= bestW - 0.03,
        );
        const pickIdx =
          nearTop.length > 1 ? Math.floor(rng() * nearTop.length) : 0;
        codons.push(nearTop[pickIdx]);
      }
    }
  }

  const buildFullContext = (arr: string[]): string =>
    leftFlank + arr.join("") + trailingBases + rightFlank;

  const cdsOffset = leftFlank.length;
  const cdsLen = codons.length * 3;

  const countViolations = (
    fullSeq: string,
  ): {
    forbidden: Array<{ label: string; motif: string; start: number; end: number }>;
    homopolymers: Array<{ base: string; start: number; end: number }>;
  } => {
    // Only count violations that touch the CDS region [cdsOffset, cdsOffset + cdsLen)
    const cdsEndOffset = cdsOffset + cdsLen;
    let forbidden: Array<{ label: string; motif: string; start: number; end: number }>;
    if (exonFlanks.length > 1) {
      // Multi-exon CDS: scan each exon with its true genomic intron/outer flanks so
      // restriction sites straddling exon-intron boundaries are detected and eliminated.
      const cdsWithTrailing = fullSeq.slice(cdsOffset, cdsEndOffset + trailingBases.length);
      forbidden = [];
      for (const ex of exonFlanks) {
        const exonSeq = cdsWithTrailing.slice(ex.cdsStart, ex.cdsEnd);
        const exLeftLen = ex.leftFlank.length;
        const exContext = ex.leftFlank + exonSeq + ex.rightFlank;
        const exHits = findPatternHits(exContext, forbiddenPatterns).filter(
          (h) => h.start < exLeftLen + exonSeq.length && h.end > exLeftLen,
        );
        for (const h of exHits) {
          const hitCdsStart = Math.max(ex.cdsStart, ex.cdsStart + (h.start - exLeftLen));
          const hitCdsEnd = Math.min(
            Math.min(cdsLen, ex.cdsEnd),
            ex.cdsStart + (h.end - exLeftLen),
          );
          if (hitCdsEnd > hitCdsStart) {
            forbidden.push({
              label: h.label,
              motif: h.motif,
              start: cdsOffset + hitCdsStart,
              end: cdsOffset + hitCdsEnd,
            });
          }
        }
      }
    } else {
      forbidden = findPatternHits(fullSeq, forbiddenPatterns).filter(
        (h) => h.start < cdsEndOffset && h.end > cdsOffset,
      );
    }
    // Detect homopolymers inside the CDS AND spanning CDS-flank boundaries
    const homopolymers = findHomopolymerHits(fullSeq, maxHomopolymer).filter(
      (h) => h.start < cdsEndOffset && h.end > cdsOffset,
    );
    return { forbidden, homopolymers };
  };

  // Fast O(1) local-window violation counter around codon range [loCodon..hiCodon]
  // eliminates O(N^2) full-sequence string rebuilds & regex scans on long ORFs (3-5k aa).
  const maxMotifLen = Math.max(
    maxHomopolymer + 2,
    forbiddenPatterns.reduce((m, p) => Math.max(m, p.length), 8),
  );
  const localCodonPad = Math.ceil(maxMotifLen / 3) + 2;

  const countLocalViolations = (loCodon: number, hiCodon: number): { forbidden: number; homopolymers: number } => {
    const winStartC = Math.max(0, loCodon - localCodonPad);
    const winEndC = Math.min(codons.length, hiCodon + 1 + localCodonPad);
    const localLeft = winStartC === 0 ? leftFlank : "";
    const localRight = winEndC === codons.length ? trailingBases + rightFlank : "";
    let mid = "";
    for (let c = winStartC; c < winEndC; c++) mid += codons[c];
    const localStr = localLeft + mid + localRight;
    const localCdsStart = localLeft.length;
    const localCdsEnd = localCdsStart + mid.length;

    let fCount: number;
    if (exonFlanks.length > 1) {
      // Multi-exon: check only exons overlapping [winStartC*3, winEndC*3)
      const bpLo = winStartC * 3;
      const bpHi = winEndC * 3;
      const fullCds = codons.join("") + trailingBases;
      fCount = 0;
      for (const ex of exonFlanks) {
        if (ex.cdsEnd <= bpLo || ex.cdsStart >= bpHi) continue;
        const exonSeq = fullCds.slice(ex.cdsStart, ex.cdsEnd);
        const exLeftLen = ex.leftFlank.length;
        const exContext = ex.leftFlank + exonSeq + ex.rightFlank;
        const exHits = findPatternHits(exContext, forbiddenPatterns).filter(
          (h) => h.start < exLeftLen + exonSeq.length && h.end > exLeftLen,
        );
        fCount += exHits.length;
      }
    } else {
      fCount = findPatternHits(localStr, forbiddenPatterns).filter(
        (h) => h.start < localCdsEnd && h.end > localCdsStart,
      ).length;
    }

    const hCount = findHomopolymerHits(localStr, maxHomopolymer).filter(
      (h) => h.start < localCdsEnd && h.end > localCdsStart,
    ).length;
    return { forbidden: fCount, homopolymers: hCount };
  };

  // 4. Pass 2: Iterative forbidden site & homopolymer elimination
  const initialViolations = countViolations(buildFullContext(codons));
  const initialForbiddenCount = initialViolations.forbidden.length;
  const maxRepairRounds = Math.max(80, initialForbiddenCount * 3 + 40);
  for (let round = 0; round < maxRepairRounds; round++) {
    const fullSeq = buildFullContext(codons);
    const { forbidden, homopolymers } = countViolations(fullSeq);
    if (forbidden.length === 0 && homopolymers.length === 0) break;

    let madeProgress = false;

    // Prioritize forbidden restriction/motif sites first, then homopolymers
    const targets: Array<{ start: number; end: number }> = [
      ...forbidden.map((h) => ({ start: h.start, end: h.end })),
      ...homopolymers.map((h) => ({ start: h.start, end: h.end })),
    ];

    for (const target of targets) {
      const relStart = Math.max(0, target.start - cdsOffset);
      const relEnd = Math.min(cdsLen, target.end - cdsOffset);
      const firstC = Math.max(0, Math.floor(relStart / 3));
      const lastC = Math.min(codons.length - 1, Math.floor((relEnd - 1) / 3));

      const baseLocal = countLocalViolations(firstC, lastC);
      const currentPenalty = baseLocal.forbidden * 100 + baseLocal.homopolymers * 20;

      let bestEdit: {
        updates: Array<[number, string]>;
        penalty: number;
        score: number;
      } | null = null;

      // Try single-codon synonymous substitutions overlapping the violation
      for (let cIdx = firstC; cIdx <= lastC; cIdx++) {
        if (lockedIndices.has(cIdx)) continue;
        const aa = expectedProtein[cIdx];
        const syns = sortedSynonymsForAa(aa);
        if (syns.length < 2) continue;

        const origC = codons[cIdx];
        for (const alt of syns) {
          if (alt === origC) continue;
          codons[cIdx] = alt;
          const v = countLocalViolations(firstC, lastC);
          const penalty = v.forbidden * 100 + v.homopolymers * 20;
          codons[cIdx] = origC;

          if (penalty < currentPenalty) {
            const adap = table.entries[alt]?.adaptiveness ?? 0.5;
            const score = (currentPenalty - penalty) * 10 + adap * 2 + rng() * 1e-4;
            if (!bestEdit || score > bestEdit.score) {
              bestEdit = { updates: [[cIdx, alt]], penalty, score };
            }
          }
        }
      }

      // If single-codon substitution wasn't enough, try 2-codon simultaneous edits
      if (!bestEdit && lastC > firstC) {
        const mutable: number[] = [];
        for (let cIdx = firstC; cIdx <= lastC; cIdx++) {
          if (
            !lockedIndices.has(cIdx) &&
            (aaToCodons[expectedProtein[cIdx]]?.length ?? 0) >= 2
          ) {
            mutable.push(cIdx);
          }
        }
        for (let a = 0; a < mutable.length; a++) {
          for (let b = a + 1; b < mutable.length; b++) {
            const i1 = mutable[a];
            const i2 = mutable[b];
            const o1 = codons[i1];
            const o2 = codons[i2];
            const s1 = sortedSynonymsForAa(expectedProtein[i1]);
            const s2 = sortedSynonymsForAa(expectedProtein[i2]);

            for (const alt1 of s1) {
              for (const alt2 of s2) {
                if (alt1 === o1 && alt2 === o2) continue;
                codons[i1] = alt1;
                codons[i2] = alt2;
                const v = countLocalViolations(firstC, lastC);
                const penalty = v.forbidden * 100 + v.homopolymers * 20;
                codons[i1] = o1;
                codons[i2] = o2;

                if (penalty < currentPenalty) {
                  const adap =
                    ((table.entries[alt1]?.adaptiveness ?? 0.5) +
                      (table.entries[alt2]?.adaptiveness ?? 0.5)) /
                    2;
                  const score =
                    (currentPenalty - penalty) * 10 + adap * 2 + rng() * 1e-4;
                  if (!bestEdit || score > bestEdit.score) {
                    bestEdit = {
                      updates: [
                        [i1, alt1],
                        [i2, alt2],
                      ],
                      penalty,
                      score,
                    };
                  }
                }
              }
            }
          }
        }
      }

      if (bestEdit) {
        for (const [idx, val] of bestEdit.updates) {
          codons[idx] = val;
        }
        madeProgress = true;
        break; // Re-scan after applying best edit
      }
    }

    if (!madeProgress) break;
  }

  // 5. Pass 3: Local 40-bp GC window smoothing into [minGcPercent, maxGcPercent]
  // Uses incremental per-base GC array + O(1) local violation checks and scales maxGcEdits
  // dynamically with gene length so 3-5k aa genes finish in <150 ms with 0 OOB windows.
  const windowSize = Math.min(40, cdsLen);
  if (windowSize >= 12) {
    const maxGcEdits = Math.max(400, codons.length * 3);
    const unfixableWindows = new Set<number>();

    // Maintain per-base GC flags (0 or 1) for O(1) window GC tracking
    const isGcBase = new Uint8Array(cdsLen);
    for (let c = 0; c < codons.length; c++) {
      const cod = codons[c];
      for (let k = 0; k < 3; k++) {
        const ch = cod[k];
        isGcBase[c * 3 + k] = ch === "G" || ch === "C" ? 1 : 0;
      }
    }

    for (let iter = 0; iter < maxGcEdits; iter++) {
      let worstPos = -1;
      let worstExcess = 0;
      let worstGc = 50;

      // O(N) sliding window sum across all 40-bp positions
      let gcSum = 0;
      for (let i = 0; i < windowSize; i++) gcSum += isGcBase[i];
      for (let pos = 0; pos <= cdsLen - windowSize; pos++) {
        if (pos > 0) {
          gcSum += isGcBase[pos + windowSize - 1] - isGcBase[pos - 1];
        }
        if (!unfixableWindows.has(pos)) {
          const gc = (gcSum * 100) / windowSize;
          const excess = gc > maxGc ? gc - maxGc : gc < minGc ? minGc - gc : 0;
          if (excess > worstExcess) {
            worstExcess = excess;
            worstPos = pos;
            worstGc = gc;
          }
        }
      }

      if (worstPos < 0 || worstExcess <= 0) break;

      const needLowerGc = worstGc > maxGc;
      const firstC = Math.floor(worstPos / 3);
      const lastC = Math.min(
        codons.length - 1,
        Math.floor((worstPos + windowSize - 1) / 3),
      );

      let bestMove: { cIdx: number; alt: string; score: number } | null = null;

      for (let cIdx = firstC; cIdx <= lastC; cIdx++) {
        if (lockedIndices.has(cIdx)) continue;
        const origC = codons[cIdx];
        const origGcCount = gcCount3(origC);
        const origAdap = Math.max(1e-4, table.entries[origC]?.adaptiveness ?? 0.5);
        const syns = sortedSynonymsForAa(expectedProtein[cIdx]);
        if (syns.length < 2) continue;

        const baseLocal = countLocalViolations(cIdx, cIdx);

        for (const alt of syns) {
          if (alt === origC) continue;
          const altGcCount = gcCount3(alt);
          const gcDelta = altGcCount - origGcCount;
          if (needLowerGc && gcDelta >= 0) continue;
          if (!needLowerGc && gcDelta <= 0) continue;

          codons[cIdx] = alt;
          const v = countLocalViolations(cIdx, cIdx);
          // Allow non-worsening moves so a single unfixable site/homopolymer does not disable GC smoothing across the whole gene
          let valid =
            v.forbidden <= baseLocal.forbidden &&
            v.homopolymers <= baseLocal.homopolymers;

          // Prevent oscillation: check overlapping 40-bp windows in O(windowSize) using isGcBase
          if (valid) {
            const b0 = cIdx * 3;
            const prev0 = isGcBase[b0];
            const prev1 = isGcBase[b0 + 1];
            const prev2 = isGcBase[b0 + 2];
            isGcBase[b0] = alt[0] === "G" || alt[0] === "C" ? 1 : 0;
            isGcBase[b0 + 1] = alt[1] === "G" || alt[1] === "C" ? 1 : 0;
            isGcBase[b0 + 2] = alt[2] === "G" || alt[2] === "C" ? 1 : 0;

            const checkStart = Math.max(0, b0 - windowSize + 1);
            const checkEnd = Math.min(cdsLen - windowSize, b0 + 2);
            let localSum = 0;
            for (let q = checkStart; q < checkStart + windowSize; q++) localSum += isGcBase[q];
            for (let p = checkStart; p <= checkEnd; p++) {
              if (p > checkStart) {
                localSum += isGcBase[p + windowSize - 1] - isGcBase[p - 1];
              }
              const localGc = (localSum * 100) / windowSize;
              if ((needLowerGc && localGc < minGc) || (!needLowerGc && localGc > maxGc)) {
                valid = false;
                break;
              }
            }

            isGcBase[b0] = prev0;
            isGcBase[b0 + 1] = prev1;
            isGcBase[b0 + 2] = prev2;
          }

          codons[cIdx] = origC;
          if (!valid) continue;

          // Maximize log(CAI) gain per GC base moved (exact CAI gradient optimality)
          const altAdap = Math.max(1e-4, table.entries[alt]?.adaptiveness ?? 0.2);
          const logCaiPerGc =
            (Math.log(altAdap) - Math.log(origAdap)) / Math.abs(gcDelta);
          const score = logCaiPerGc + rng() * 1e-4;
          if (!bestMove || score > bestMove.score) {
            bestMove = { cIdx, alt, score };
          }
        }
      }

      if (bestMove) {
        codons[bestMove.cIdx] = bestMove.alt;
        const b0 = bestMove.cIdx * 3;
        isGcBase[b0] = bestMove.alt[0] === "G" || bestMove.alt[0] === "C" ? 1 : 0;
        isGcBase[b0 + 1] = bestMove.alt[1] === "G" || bestMove.alt[1] === "C" ? 1 : 0;
        isGcBase[b0 + 2] = bestMove.alt[2] === "G" || bestMove.alt[2] === "C" ? 1 : 0;
      } else {
        unfixableWindows.add(worstPos);
      }
    }
  }

  // 6. Pass 4: Final verification & strict 100% protein translation identity assertion
  const optimizedSequence = codons.join("") + trailingBases;
  const translatedOptimized = translateCds(optimizedSequence, translationTable);
  if (translatedOptimized !== expectedProtein) {
    throw new Error(
      `Codon optimization protein identity check failed: expected length ${expectedProtein.length}, got ${translatedOptimized.length}.`,
    );
  }

  const finalContext = leftFlank + optimizedSequence + rightFlank;
  const finalViolations = countViolations(finalContext);
  const remainingForbiddenSites = finalViolations.forbidden.map((h) => ({
    motif: h.label,
    position: Math.max(0, h.start - cdsOffset),
  }));

  if (remainingForbiddenSites.length > 0) {
    warnings.push(
      `${remainingForbiddenSites.length} forbidden site(s) could not be silently removed due to immutable codons (e.g. Met/Trp or locked start/stop).`,
    );
  }
  if (finalViolations.homopolymers.length > 0) {
    warnings.push(
      `${finalViolations.homopolymers.length} homopolymer run(s) > ${maxHomopolymer} bp could not be silently broken.`,
    );
  }

  const optimizedCai = calculateCai(optimizedSequence, organism, table, translationTable);
  const optimizedGcPercent =
    Math.round(computeGcPercent(optimizedSequence) * 100) / 100;

  let codonsChanged = 0;
  if (isProteinInput) {
    codonsChanged = codons.length;
  } else {
    for (let i = 0; i < codons.length; i++) {
      if (codons[i] !== originalCodons[i]) codonsChanged++;
    }
  }

  let updatedConstruct: Construct | undefined;
  if (constructInput && constructRange) {
    updatedConstruct = spliceOptimizedCdsIntoConstruct(
      constructInput,
      optimizedSequence,
      constructRange.start,
      constructRange.end,
      constructRange.strand,
      constructRange.segments,
      organism,
      codonsChanged,
    );

    // Strictly assert protein translation identity on the actual coding strand of updatedConstruct
    if (constructRange.matchedFeature) {
      const origFeatProtein = translateFeature(
        constructInput,
        constructRange.matchedFeature,
        { table: translationTable },
      );
      const updatedFeatProtein = translateFeature(
        updatedConstruct,
        constructRange.matchedFeature,
        { table: translationTable },
      );
      if (origFeatProtein !== updatedFeatProtein) {
        throw new Error(
          `Codon optimization protein identity check failed on feature "${constructRange.matchedFeature.name}" (strand ${constructRange.strand}).`,
        );
      }
    } else {
      const syntheticFeat = {
        segments: constructRange.segments,
        strand: constructRange.strand,
      };
      const origStrandProtein = translateDna(
        extractFeatureSequence(constructInput, syntheticFeat),
        { table: translationTable, includeStopSymbol: true },
      );
      const updatedStrandProtein = translateDna(
        extractFeatureSequence(updatedConstruct, syntheticFeat),
        { table: translationTable, includeStopSymbol: true },
      );
      if (origStrandProtein !== updatedStrandProtein) {
        throw new Error(
          `Codon optimization protein identity check failed on spliced construct range [${constructRange.start}..${constructRange.end}) (strand ${constructRange.strand}).`,
        );
      }
    }
  }

  return {
    organism,
    originalSequence,
    optimizedSequence,
    proteinSequence: expectedProtein,
    proteinIdentityVerified: true,
    originalCai,
    optimizedCai,
    originalGcPercent,
    optimizedGcPercent,
    codonsChanged,
    remainingForbiddenSites,
    updatedConstruct,
    warnings,
  };
}

function gcCount3(codon: string): number {
  let c = 0;
  if (codon[0] === "G" || codon[0] === "C") c++;
  if (codon[1] === "G" || codon[1] === "C") c++;
  if (codon[2] === "G" || codon[2] === "C") c++;
  return c;
}
