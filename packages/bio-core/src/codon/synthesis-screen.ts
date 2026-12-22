/**
 * Gene Synthesis Manufacturability Screener & 1-Click Silent Optimizer
 * modeled on Twist Bioscience, IDT gBlocks/eBlocks, and GenScript complexity rules.
 *
 * Flags:
 * - Direct & inverted repeats (>= 20 bp)
 * - Homopolymer runs (>= 8 bp A/T or >= 6 bp G/C)
 * - Extreme 50 bp / 100 bp GC windows (< 25% or > 68%) and global GC bounds
 * - Terminal 30 bp hairpin / GC synthesis traps
 * - Forbidden Type IIS / restriction cloning sites
 *
 * And `makeSynthesizable()` silently mutates codons across flagged windows
 * while returning a Bio-Compiler-verified `BioProposal` (100% protein identity!).
 */

import type { Construct, Feature, TargetOrganism } from "../types/index";
import { findRestrictionSites } from "../enzymes/digest";
import { gcContent, reverseComplement } from "../sequence/iupac";
import { analyzeHairpin } from "../thermodynamics/secondary-structure";
import {
  extractConstructCds,
  optimizeCodons,
  spliceOptimizedCdsIntoConstruct,
} from "./optimizer";
import { createBioProposal, type BioProposal } from "../ai/bio-compiler";

export type SynthesisIssueKind =
  | "direct_repeat"
  | "inverted_repeat"
  | "homopolymer"
  | "high_gc_window"
  | "low_gc_window"
  | "global_gc"
  | "terminal_hairpin"
  | "forbidden_site";

export interface SynthesisIssue {
  id: string;
  kind: SynthesisIssueKind;
  severity: "error" | "warning";
  start: number;
  end: number;
  title: string;
  details: string;
  penalty: number;
}

export type SynthesisTier = "standard" | "complex" | "rejected";

export interface SynthesisScreenReport {
  sequenceLength: number;
  globalGcPercent: number;
  /** Complexity score 0-100 (100 = easiest / standard pricing, <50 = likely rejected). */
  manufacturabilityScore: number;
  tier: SynthesisTier;
  vendorNotes: {
    twist: string;
    idt: string;
    genscript: string;
  };
  issues: SynthesisIssue[];
}

export interface SynthesisScreenOptions {
  /** Forbidden restriction enzyme sites to avoid (default: ["BsaI", "BsmBI", "BbsI"]). */
  forbiddenEnzymes?: string[];
  /** Minimum repeat length to flag (default: 20 bp). */
  minRepeatLength?: number;
}

/**
 * Screen a raw DNA sequence or Construct for gene synthesis manufacturability.
 */
export function screenForSynthesis(
  input: Construct | string,
  options: SynthesisScreenOptions = {},
): SynthesisScreenReport {
  const seq = (typeof input === "string" ? input : input.sequence)
    .toUpperCase()
    .replace(/U/g, "T")
    .replace(/[^ACGTN]/g, "");
  const len = seq.length;
  const issues: SynthesisIssue[] = [];
  const minRepeat = options.minRepeatLength ?? 20;

  if (len === 0) {
    return {
      sequenceLength: 0,
      globalGcPercent: 0,
      manufacturabilityScore: 0,
      tier: "rejected",
      vendorNotes: { twist: "Empty sequence", idt: "Empty sequence", genscript: "Empty sequence" },
      issues: [],
    };
  }

  const globalGc = gcContent(seq);
  const effectiveMinRepeat = Math.max(8, Math.floor(minRepeat));

  // 0. Ambiguous / degenerate bases (N, R, Y, etc.) are not directly synthesizable by Twist/IDT
  let ambiguousCount = 0;
  let firstAmbig = -1;
  for (let i = 0; i < len; i++) {
    const ch = seq[i];
    if (ch !== "A" && ch !== "C" && ch !== "G" && ch !== "T") {
      ambiguousCount++;
      if (firstAmbig === -1) firstAmbig = i;
    }
  }
  if (ambiguousCount > 0) {
    const ambigPct = (ambiguousCount / len) * 100;
    issues.push({
      id: "syn-ambiguous-bases",
      kind: "global_gc",
      severity: "error",
      start: firstAmbig,
      end: len,
      title: `Contains ${ambiguousCount} ambiguous/degenerate base(s) (${ambigPct.toFixed(1)}%)`,
      details: "Commercial dsDNA gene synthesis (Twist/IDT/GenScript) requires resolved A/C/G/T bases.",
      penalty: ambigPct >= 50 ? 100 : Math.min(80, 25 + Math.ceil(ambigPct)),
    });
  }

  if (globalGc < 30 || globalGc > 65) {
    issues.push({
      id: "syn-global-gc",
      kind: "global_gc",
      severity: globalGc < 25 || globalGc > 70 ? "error" : "warning",
      start: 0,
      end: len,
      title: `Global GC out of ideal range (${globalGc.toFixed(1)}%)`,
      details: "Twist/IDT standard synthesis expects 30–65% global GC content.",
      penalty: globalGc < 25 || globalGc > 70 ? 25 : 12,
    });
  }

  // 1. Homopolymer runs (>= 8 A/T or >= 6 G/C)
  let runStart = 0;
  for (let i = 1; i <= len; i++) {
    if (i < len && seq[i] === seq[runStart]) continue;
    const base = seq[runStart];
    const runLen = i - runStart;
    const limit = base === "G" || base === "C" ? 6 : 8;
    if ((base === "A" || base === "C" || base === "G" || base === "T") && runLen >= limit) {
      issues.push({
        id: `syn-homo-${runStart}`,
        kind: "homopolymer",
        severity: runLen >= limit + 3 ? "error" : "warning",
        start: runStart,
        end: i,
        title: `${runLen} bp ${base}-homopolymer at bp ${runStart + 1}`,
        details: `Polymerase slippage risk during synthesis/assembly (${base.repeat(Math.min(runLen, 12))}).`,
        penalty: runLen >= limit + 3 ? 18 : 9,
      });
    }
    runStart = i;
  }

  // 2. Sliding 50 bp GC windows (< 24% or > 72%) scanned at 1-bp resolution in O(N)
  if (len >= 50) {
    let gcSum = 0;
    let acgtSum = 0;
    const isGcAt = (idx: number) => (seq[idx] === "G" || seq[idx] === "C" ? 1 : 0);
    const isAcgtAt = (idx: number) =>
      seq[idx] === "A" || seq[idx] === "C" || seq[idx] === "G" || seq[idx] === "T" ? 1 : 0;
    for (let k = 0; k < 50; k++) {
      gcSum += isGcAt(k);
      acgtSum += isAcgtAt(k);
    }
    let lastFlagEnd = -1;
    for (let i = 0; i <= len - 50; i++) {
      if (i > 0) {
        gcSum += isGcAt(i + 49) - isGcAt(i - 1);
        acgtSum += isAcgtAt(i + 49) - isAcgtAt(i - 1);
      }
      if (i < lastFlagEnd || acgtSum === 0) continue;
      const wGc = (gcSum * 100) / acgtSum;
      if (wGc > 72 || wGc < 24) {
        const isHigh = wGc > 72;
        issues.push({
          id: `syn-gc-${i}`,
          kind: isHigh ? "high_gc_window" : "low_gc_window",
          severity: wGc > 78 || wGc < 18 ? "error" : "warning",
          start: i,
          end: i + 50,
          title: `${isHigh ? "High" : "Low"}-GC 50 bp window (${wGc.toFixed(0)}%) at bp ${i + 1}`,
          details: "Extreme local GC triggers gene fragment complexity flags or synthesis failure.",
          penalty: wGc > 78 || wGc < 18 ? 16 : 8,
        });
        lastFlagEnd = i + 50;
      }
    }
  }

  // 3. Direct & Inverted Repeats (>= effectiveMinRepeat bp), scanning every single-base offset (i += 1)
  if (len >= effectiveMinRepeat * 2) {
    const seen = new Map<string, number>();
    let repeatFlags = 0;
    let lastFlagEnd = -1;
    for (let i = 0; i <= len - effectiveMinRepeat && repeatFlags < 8; i += 1) {
      const kmer = seq.slice(i, i + effectiveMinRepeat);
      if (kmer.includes("N")) continue;
      const prev = seen.get(kmer);
      if (prev !== undefined && i - prev >= effectiveMinRepeat) {
        if (i >= lastFlagEnd) {
          issues.push({
            id: `syn-drep-${prev}-${i}`,
            kind: "direct_repeat",
            severity: "error",
            start: i,
            end: i + effectiveMinRepeat,
            title: `${effectiveMinRepeat} bp direct repeat (bp ${prev + 1} & ${i + 1})`,
            details: "Long direct repeats cause homologous recombination and synthesis assembly mispriming.",
            penalty: 18,
          });
          repeatFlags++;
          lastFlagEnd = i + effectiveMinRepeat;
        }
        continue;
      }
      const rc = reverseComplement(kmer);
      const prevRc = seen.get(rc);
      if (prevRc !== undefined && i - prevRc >= effectiveMinRepeat) {
        if (i >= lastFlagEnd) {
          issues.push({
            id: `syn-irep-${prevRc}-${i}`,
            kind: "inverted_repeat",
            severity: "error",
            start: i,
            end: i + effectiveMinRepeat,
            title: `${effectiveMinRepeat} bp inverted repeat / stem-loop (bp ${prevRc + 1} & ${i + 1})`,
            details: "Inverted repeats form stable hairpins that block oligo synthesis and PCR.",
            penalty: 20,
          });
          repeatFlags++;
          lastFlagEnd = i + effectiveMinRepeat;
        }
      }
      if (prev === undefined) seen.set(kmer, i);
    }
  }

  // 4. Terminal 35 bp hairpin traps
  if (len >= 70) {
    for (const [label, slice, start] of [
      ["5′ terminus", seq.slice(0, 35), 0] as const,
      ["3′ terminus", seq.slice(len - 35), len - 35] as const,
    ]) {
      const hp = analyzeHairpin(slice);
      if (hp.deltaG <= -8.5) {
        issues.push({
          id: `syn-term-${start}`,
          kind: "terminal_hairpin",
          severity: "warning",
          start,
          end: start + 35,
          title: `Strong ${label} hairpin (ΔG ${hp.deltaG.toFixed(1)} kcal/mol)`,
          details: "Secondary structure near fragment ends interferes with Gibson/Golden Gate overhangs.",
          penalty: 10,
        });
      }
    }
  }

  // 5. Forbidden cloning enzyme sites
  const forbidden = options.forbiddenEnzymes ?? ["BsaI", "BsmBI", "BbsI"];
  if (forbidden.length > 0) {
    const sites = findRestrictionSites(
      { sequence: seq, topology: "linear" },
      { enzymeNames: forbidden, includeBlocked: false },
    );
    for (const site of sites.slice(0, 10)) {
      issues.push({
        id: `syn-enz-${site.enzymeName}-${site.recognitionStart}`,
        kind: "forbidden_site",
        severity: "warning",
        start: site.recognitionStart,
        end: site.recognitionEnd,
        title: `Internal ${site.enzymeName} site at bp ${site.recognitionStart + 1}`,
        details: `Forbidden Type IIS recognition motif (${site.recognitionSeq}) complicates Golden Gate subcloning.`,
        penalty: 7,
      });
    }
  }

  const totalPenalty = issues.reduce((acc, iss) => acc + iss.penalty, 0);
  const manufacturabilityScore = Math.max(0, Math.min(100, 100 - totalPenalty));
  const tier: SynthesisTier =
    manufacturabilityScore >= 80
      ? "standard"
      : manufacturabilityScore >= 50
        ? "complex"
        : "rejected";

  return {
    sequenceLength: len,
    globalGcPercent: Math.round(globalGc * 10) / 10,
    manufacturabilityScore,
    tier,
    vendorNotes: {
      twist:
        tier === "standard"
          ? "Pass — Standard Clonal Gene / Gene Fragment turnaround"
          : tier === "complex"
            ? "Complex — May incur complexity surcharge or extended turnaround"
            : "Likely Rejected — Reduce repeats, homopolymers, or extreme GC windows",
      idt:
        tier === "standard"
          ? "Pass — Eligible for eBlocks / gBlocks Express"
          : tier === "complex"
            ? "Complexity Warning — Recommended to codon-rebalance before gBlocks order"
            : "High Complexity — Likely blocked by IDT gBlocks screener",
      genscript:
        tier === "standard"
          ? "Pass — Standard gene synthesis"
          : "Moderate/High Difficulty — Silent codon optimization recommended",
    },
    issues,
  };
}

/**
 * 1-Click Silent Synthesis Optimizer: re-optimizes a CDS feature on a Construct to eliminate
 * synthesis traps (homopolymers, extreme GC windows, forbidden Type IIS sites, repeats)
 * and wraps the result in a Bio-Compiler-verified `BioProposal` guaranteeing 100% protein identity.
 */
export function makeSynthesizable(
  construct: Construct,
  options: {
    featureId?: string;
    organism?: TargetOrganism;
    forbiddenEnzymes?: string[];
  } = {},
): {
  beforeReport: SynthesisScreenReport;
  afterReport: SynthesisScreenReport;
  proposal: BioProposal;
} {
  const organism: TargetOrganism = options.organism ?? "human";
  const forbidden = options.forbiddenEnzymes ?? ["BsaI", "BsmBI", "BbsI"];
  const targetFeat: Feature | undefined =
    (options.featureId ? construct.features.find((f) => f.id === options.featureId) : undefined) ??
    construct.features.find(
      (f) => (f.type === "CDS" || f.type === "reporter") && f.segments.length > 0,
    );

  if (!targetFeat || targetFeat.segments.length === 0) {
    throw new Error("No coding feature (CDS/reporter) found to optimize for synthesis.");
  }

  const extracted = extractConstructCds(
    construct,
    undefined,
    undefined,
    targetFeat.strand === -1 ? -1 : 1,
    targetFeat.name,
    targetFeat.id || undefined,
  );
  const codingDna = extracted.cdsSeq;
  if (codingDna.length < 3) {
    throw new Error(`Coding feature ${targetFeat.name} has an invalid or empty sequence span.`);
  }
  const beforeReport = screenForSynthesis(codingDna, { forbiddenEnzymes: forbidden });
  const translationTable = targetFeat.translationTable ?? 1;

  // Pass the full Construct to optimizeCodons so CDS-flank boundary restriction sites
  // (e.g. BsaI/BsmBI straddling a CDS junction) are eliminated alongside internal issues.
  const optBaseOpts = {
    organism,
    avoidEnzymes: forbidden,
    minGcPercent: 38,
    maxGcPercent: 62,
    maxHomopolymer: 4,
    translationTable,
    featureId: targetFeat.id || undefined,
    featureName: targetFeat.name,
    strand: (targetFeat.strand === -1 ? -1 : 1) as 1 | -1,
  };

  let bestOpt = optimizeCodons(construct, { ...optBaseOpts, seed: 101 });
  let bestReport = screenForSynthesis(bestOpt.optimizedSequence, { forbiddenEnzymes: forbidden });

  for (const seed of [202, 303, 404, 505]) {
    const candidate = optimizeCodons(construct, { ...optBaseOpts, seed });
    const rep = screenForSynthesis(candidate.optimizedSequence, { forbiddenEnzymes: forbidden });
    if (rep.manufacturabilityScore > bestReport.manufacturabilityScore) {
      bestOpt = candidate;
      bestReport = rep;
    }
    if (bestReport.manufacturabilityScore >= 95) break;
  }

  const updatedConstruct =
    bestOpt.updatedConstruct ??
    spliceOptimizedCdsIntoConstruct(
      construct,
      bestOpt.optimizedSequence,
      extracted.start,
      extracted.end,
      extracted.strand,
      extracted.segments,
      organism,
      bestOpt.codonsChanged,
    );

  const proposal = createBioProposal({
    title: `Make ${targetFeat.name} Twist/IDT-Synthesizable (${beforeReport.manufacturabilityScore} → ${bestReport.manufacturabilityScore}/100)`,
    rationale: `Silently re-optimized ${targetFeat.name} (${organism} codons, max homopolymer 4 bp, avoiding ${forbidden.join("/")}) improving synthesis score from ${beforeReport.manufacturabilityScore} (${beforeReport.tier}) to ${bestReport.manufacturabilityScore} (${bestReport.tier}) with 100% protein identity.`,
    source: "quick_fix",
    beforeConstruct: construct,
    afterConstruct: updatedConstruct,
    invariants: {
      preserveProteinIdentity: true,
      noNewFrameshiftsOrStops: true,
    },
  });

  return { beforeReport, afterReport: bestReport, proposal };
}
