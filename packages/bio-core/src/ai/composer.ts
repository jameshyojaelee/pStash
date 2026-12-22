/**
 * Goal-Driven Natural-Language Cloning Composer & Inline Selection Intent Engine.
 *
 * Works 100% deterministically offline (zero API key required) AND serves as the
 * structured execution backend for BYOK Cloud / Ollama / MCP AI agents.
 *
 * Capabilities:
 * - Inline selection edits (`executeSelectionIntent`):
 *   domesticate Type IIS, codon-optimize (ecoli/human/mouse/yeast/cho),
 *   site-directed mutagenesis (`Y66H`, `G12D`), insert standard tags/linkers
 *   (6xHis, 6xHis-TEV, FLAG, HA, Myc, GSG/GGGGS linker, Kozak, Stop codon, T7),
 *   reverse-complement selection, auto-annotate, design Q5 primers, design CRISPR guides.
 * - Multi-step Cloning Composer (`composeCloningPlan`):
 *   Parses natural-language cloning goals ("Clone GFP into pUC19 via Golden Gate / Gibson /
 *   Restriction / Gateway / TOPO with N-term 6xHis-TEV, domesticate BsaI, reuse freezer oligos,
 *   pick diagnostic digest"), executes each deterministic `@pstash/bio-core` step, checks
 *   freezer oligo reuse, selects a recombinant-vs-empty-vector diagnostic digest on 1% agarose,
 *   and returns a Bio-Compiler-verified `BioProposal`.
 */

import type {
  CloningPart,
  Construct,
  Feature,
  GoldenGateEnzyme,
  PrimerOrderEntry,
  TargetOrganism,
} from "../types/index";

export interface FreezerOligoRef {
  name: string;
  sequence: string;
  location?: string;
  notes?: string;
  tm?: number;
}
import { getEnzyme } from "@pstash/bio-data";
import { autoAnnotateConstruct } from "../annotation/auto-annotate";
import { optimizeCodons } from "../codon/optimizer";
import { cloneGibsonAssembly } from "../cloning/gibson";
import { cloneGoldenGate, domesticateSequence } from "../cloning/golden-gate";
import { designMutagenesis } from "../cloning/pcr-sdm";
import { cloneRestrictionLigation } from "../cloning/restriction-ligation";
import { simulateTopoTaCloning } from "../cloning/topo-ta";
import { designCrisprGuides } from "../crispr/designer";
import { findRestrictionSites, simulateDigest } from "../enzymes/digest";
import { insertSequence, replaceRange, sliceCircular } from "../sequence/operations";
import { reverseComplement } from "../sequence/iupac";
import { designPcrPrimers } from "../thermodynamics/primer-design";
import {
  createBioProposal,
  type BioPlanStepSummary,
  type BioProposal,
  type DiagnosticGelPreview,
} from "./bio-compiler";

export interface SelectionRangeInput {
  start: number;
  end: number;
  wrapsOrigin?: boolean;
}

export interface SelectionIntentResult {
  kind: "proposal" | "analysis" | "error";
  title: string;
  summary: string;
  proposal?: BioProposal;
  /** Optional non-mutating tool outputs (primers, CRISPR guides, etc.). */
  primers?: PrimerOrderEntry[];
  guides?: Array<{
    spacer: string;
    pam: string;
    position: number;
    strand: 1 | -1;
    score: number;
  }>;
  focusRange?: { start: number; end: number };
}

export interface CloningComposerInput {
  prompt: string;
  vaultConstructs: ReadonlyArray<Construct>;
  activeConstructId?: string | null;
  freezerOligos?: ReadonlyArray<FreezerOligoRef>;
  /** Explicit overrides when invoked from structured composer UI. */
  backboneId?: string;
  insertConstructId?: string;
  insertFeatureName?: string;
  method?: "golden_gate" | "gibson" | "restriction" | "topo";
  enzyme?: GoldenGateEnzyme;
  organism?: TargetOrganism;
  nTermTag?: string;
  domesticate?: boolean;
}

export interface CloningComposerResult {
  ok: boolean;
  summary: string;
  proposal?: BioProposal;
  error?: string;
}

/** Standard synthetic biology tags & linkers (frame-safe multiples of 3 where coding). */
export const STANDARD_BIO_TAGS: Record<
  string,
  { name: string; dna: string; type: Feature["type"]; note: string }
> = {
  "6xhis": {
    name: "6xHis tag",
    dna: "CATCACCATCACCATCAC",
    type: "tag",
    note: "Hexahistidine affinity tag (HHHHHH)",
  },
  "6xhis-tev": {
    name: "6xHis-TEV",
    dna: "CATCACCATCACCATCACGAAAACCTGTATTTTCAGGGC",
    type: "tag",
    note: "Hexahistidine tag + TEV protease cleavage site (HHHHHH-ENLYFQG)",
  },
  flag: {
    name: "FLAG tag",
    dna: "GATTACAAGGATGACGACGATAAG",
    type: "tag",
    note: "DYKDDDDK epitope tag",
  },
  ha: {
    name: "HA tag",
    dna: "TACCCATACGATGTTCCAGATTACGCT",
    type: "tag",
    note: "YPYDVPDYA epitope tag",
  },
  myc: {
    name: "Myc tag",
    dna: "GAACAAAAACTCATCTCAGAAGAGGATCTG",
    type: "tag",
    note: "EQKLISEEDL epitope tag",
  },
  gsg: {
    name: "GSG linker",
    dna: "GGTAGCGGC",
    type: "linker",
    note: "Flexible Gly-Ser-Gly linker",
  },
  ggggs: {
    name: "GGGGS linker",
    dna: "GGTGGAGGCGGTTCA",
    type: "linker",
    note: "Flexible (G4S)1 peptide linker",
  },
  kozak: {
    name: "Kozak consensus",
    dna: "GCCACC",
    type: "RBS",
    note: "Mammalian Kozak translation initiation consensus (5' of ATG)",
  },
  stop: {
    name: "Double Stop",
    dna: "TAATGA",
    type: "terminator",
    note: "Tandem TAA-TGA stop codons",
  },
  t7: {
    name: "T7 promoter",
    dna: "TAATACGACTCACTATAGGG",
    type: "promoter",
    note: "Bacteriophage T7 RNA polymerase promoter",
  },
};

function detectOrganism(text: string): TargetOrganism {
  const lower = text.toLowerCase();
  if (/\b(human|mammalian|hek|hela|homo)\b/.test(lower)) return "human";
  if (/\b(mouse|murine|mus)\b/.test(lower)) return "mouse";
  if (/\b(yeast|cerevisiae|saccer)\b/.test(lower)) return "yeast";
  if (/\b(cho|hamster)\b/.test(lower)) return "cho";
  if (/\b(insect|sf9|baculo)\b/.test(lower)) return "insect";
  return "ecoli";
}

function detectGoldenGateEnzyme(text: string): GoldenGateEnzyme {
  const lower = text.toLowerCase();
  if (lower.includes("bsmbi") || lower.includes("esp3i")) return "BsmBI";
  if (lower.includes("bbsi")) return "BbsI";
  if (lower.includes("sapi")) return "SapI";
  if (lower.includes("paqci")) return "PaqCI";
  return "BsaI";
}

function detectTagKey(text: string): string | null {
  const lower = text.toLowerCase();
  if (/his[\s-]*tev|6xhis[\s-]*tev/.test(lower)) return "6xhis-tev";
  if (/6x?his|his[\s-]*tag|hexahis/.test(lower)) return "6xhis";
  if (/\bflag\b/.test(lower)) return "flag";
  if (/\bha[\s-]*tag\b|\bha\b/.test(lower) && /tag|insert|add|fuse/.test(lower)) return "ha";
  if (/\bmyc\b/.test(lower)) return "myc";
  if (/ggggs|g4s/.test(lower)) return "ggggs";
  if (/\bgsg\b/.test(lower)) return "gsg";
  if (/\bkozak\b/.test(lower)) return "kozak";
  if (/\bt7\b/.test(lower)) return "t7";
  if (/stop\s*codon|double\s*stop/.test(lower)) return "stop";
  return null;
}

function findOverlappingCodingFeature(
  construct: Construct,
  selection: SelectionRangeInput | null,
): Feature | null {
  const coding = construct.features.filter(
    (f) =>
      (f.type === "CDS" || f.type === "reporter" || f.type === "resistance") &&
      f.segments.length > 0,
  );
  if (coding.length === 0) return null;
  if (!selection) return coding[0];
  const hit = coding.find((f) =>
    f.segments.some((s) => s.start < selection.end && selection.start < s.end),
  );
  return hit ?? coding[0];
}

/**
 * Pick a common 1-enzyme diagnostic restriction digest that produces clearly
 * distinct agarose gel band patterns between the assembled recombinant construct
 * and the empty backbone vector.
 */
export function selectDiagnosticDigest(
  recombinant: Construct,
  backbone: Construct,
): DiagnosticGelPreview | undefined {
  const candidates = [
    "EcoRI",
    "BamHI",
    "HindIII",
    "XhoI",
    "NcoI",
    "NotI",
    "PstI",
    "SalI",
    "KpnI",
    "SacI",
    "XbaI",
    "NdeI",
    "PvuII",
    "BgIII",
    "BglII",
    "EcoRV",
    "SmaI",
  ];

  let best: DiagnosticGelPreview | undefined;
  let bestScore = -1;

  for (const enz of candidates) {
    try {
      const recFrags = simulateDigest(recombinant, [enz]);
      const vecFrags = simulateDigest(backbone, [enz]);
      if (recFrags.length === 0 || recFrags.length > 6) continue;
      const recBands = recFrags.map((f) => f.length).sort((a, b) => b - a);
      const vecBands = vecFrags.map((f) => f.length).sort((a, b) => b - a);

      // Prefer 2-4 well-separated bands (300..8000 bp) differing from empty vector
      const goodBandCount = recBands.length >= 2 && recBands.length <= 4 ? 30 : 10;
      const allResolvable = recBands.every((b) => b >= 200 && b <= 12000) ? 20 : 0;
      const bandDiff =
        recBands.length !== vecBands.length
          ? 35
          : recBands.reduce((acc, b, i) => acc + (Math.abs(b - (vecBands[i] ?? 0)) > 120 ? 15 : 0), 0);
      const score = goodBandCount + allResolvable + bandDiff;

      if (score > bestScore) {
        bestScore = score;
        const distinguishable = bandDiff >= 15;
        best = {
          enzymes: [enz],
          recombinantBandsBp: recBands,
          emptyVectorBandsBp: vecBands,
          distinguishable,
          note: distinguishable
            ? `${enz} digest separates recombinant (${recBands.join(" + ")} bp) from empty vector (${vecBands.join(" + ")} bp) on 1% agarose.`
            : `${enz} produces ${recBands.join(" + ")} bp fragments.`,
        };
      }
    } catch {
      // skip unavailable enzyme
    }
  }

  return best;
}

/**
 * Match generated primer orders against the user's existing freezer oligo library
 * (exact 5'->3' sequence match, case-insensitive).
 */
export function matchFreezerOligos(
  primerOrders: ReadonlyArray<PrimerOrderEntry>,
  freezerOligos: ReadonlyArray<FreezerOligoRef>,
): { reusedNames: string[]; newOrders: PrimerOrderEntry[] } {
  const bySeq = new Map<string, FreezerOligoRef>();
  for (const oligo of freezerOligos) {
    bySeq.set(oligo.sequence.toUpperCase().replace(/[^ACGT]/g, ""), oligo);
  }
  const reusedNames: string[] = [];
  const newOrders: PrimerOrderEntry[] = [];
  for (const order of primerOrders) {
    const clean = order.sequence.toUpperCase().replace(/[^ACGT]/g, "");
    const existing = bySeq.get(clean);
    if (existing) {
      reusedNames.push(`${existing.name} (reused for ${order.name})`);
    } else {
      newOrders.push(order);
    }
  }
  return { reusedNames, newOrders };
}

/**
 * Execute an inline natural-language AI edit or analysis on the active construct + selection.
 */
export function executeSelectionIntent(
  prompt: string,
  construct: Construct,
  selection: SelectionRangeInput | null,
  freezerOligos: ReadonlyArray<FreezerOligoRef> = [],
): SelectionIntentResult {
  const trimmed = prompt.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed) {
    return { kind: "error", title: "Empty prompt", summary: "Enter an edit or analysis instruction." };
  }

  // 1. Silent Domestication (e.g. "domesticate BsaI", "remove internal BsmBI sites")
  if (/\b(domesticate|remove.*(bsai|bsmbi|bbsi|sapi|paqci|type\s*iis)|eliminate.*(bsai|bsmbi|bbsi))\b/.test(lower)) {
    const enzyme = detectGoldenGateEnzyme(trimmed);
    const organism = detectOrganism(trimmed);
    const dom = domesticateSequence(construct, { enzyme, organism });
    const proposal = createBioProposal({
      title: `Domesticate ${enzyme} silently (${dom.mutations.length} nt)`,
      rationale: `Eliminated ${dom.mutations.length} internal ${enzyme} site(s) in ${construct.name} using ${organism} codon preferences while preserving 100% protein identity.`,
      source: "inline_ai",
      beforeConstruct: construct,
      afterConstruct: dom.domesticatedConstruct,
      invariants: {
        preserveProteinIdentity: true,
        noNewFrameshiftsOrStops: true,
        forbiddenEnzymes: [enzyme],
      },
    });
    return {
      kind: "proposal",
      title: proposal.title,
      summary:
        dom.mutations.length > 0
          ? `Proposed ${dom.mutations.length} silent nucleotide substitution(s) to remove ${enzyme} sites. Bio-Compiler verdict: ${proposal.verification.verdict}.`
          : `No internal ${enzyme} sites found in ${construct.name}.`,
      proposal,
    };
  }

  // 2. Codon Optimization (e.g. "codon optimize for human", "optimize eGFP for E. coli")
  if (/\b(codon\s*opt\w*|optimize\s*codon\w*|humanize|optimize\s+for)\b/.test(lower)) {
    const organism = detectOrganism(trimmed);
    const targetFeature = findOverlappingCodingFeature(construct, selection);
    if (!targetFeature) {
      return {
        kind: "error",
        title: "No CDS found",
        summary: "Select a CDS feature or auto-annotate the construct before codon optimization.",
      };
    }
    const seg = targetFeature.segments[0];
    const cdsSeq = sliceCircular(construct.sequence, seg.start, seg.end, construct.topology);
    const codingDna = targetFeature.strand === -1 ? reverseComplement(cdsSeq) : cdsSeq;
    const opt = optimizeCodons(codingDna, {
      organism,
      avoidEnzymes: ["BsaI", "BsmBI"],
    });
    const replacement =
      targetFeature.strand === -1
        ? reverseComplement(opt.optimizedSequence)
        : opt.optimizedSequence;
    const updated = replaceRange(construct, seg.start, seg.end, replacement);
    const proposal = createBioProposal({
      title: `Codon-optimize ${targetFeature.name} for ${organism}`,
      rationale: `Optimized ${targetFeature.name} (${cdsSeq.length} bp) for ${organism} (CAI ${opt.originalCai.toFixed(2)} → ${opt.optimizedCai.toFixed(2)}, GC ${opt.optimizedGcPercent.toFixed(1)}%), avoiding BsaI/BsmBI sites.`,
      source: "inline_ai",
      beforeConstruct: construct,
      afterConstruct: updated,
      invariants: {
        preserveProteinIdentity: true,
        noNewFrameshiftsOrStops: true,
      },
    });
    return {
      kind: "proposal",
      title: proposal.title,
      summary: `Optimized ${targetFeature.name} for ${organism} (CAI ${opt.originalCai.toFixed(2)} → ${opt.optimizedCai.toFixed(2)}). Ready to review.`,
      proposal,
    };
  }

  // 3. Site-Directed Mutagenesis (e.g. "mutate Y66H", "introduce G12D", "revert K42E")
  const aaMutMatch = trimmed.match(/\b([ACDEFGHIKLMNPQRSTVWY])(\d{1,4})([ACDEFGHIKLMNPQRSTVWY*])\b/);
  if (aaMutMatch || /\b(mutagenesis|sdm|mutate|point\s*mutation)\b/.test(lower)) {
    if (!aaMutMatch) {
      return {
        kind: "error",
        title: "Specify amino-acid notation",
        summary: "Include a codon mutation such as Y66H, G12D, or K42E (e.g. 'Mutate Y66H').",
      };
    }
    const notation = `${aaMutMatch[1]}${aaMutMatch[2]}${aaMutMatch[3]}`;
    const targetFeature = findOverlappingCodingFeature(construct, selection);
    const organism = detectOrganism(trimmed);
    const sdm = designMutagenesis({
      template: construct,
      mode: "codon_change",
      position: targetFeature?.segments[0]?.start ?? selection?.start ?? 0,
      cdsFeatureName: targetFeature?.name,
      aaMutation: notation,
      strategy: lower.includes("quikchange") ? "quikchange_overlapping" : "q5_back_to_back",
      organism,
    });
    const { reusedNames, newOrders } = matchFreezerOligos(sdm.primerOrders, freezerOligos);
    const proposal = createBioProposal({
      title: `Mutate ${targetFeature?.name ?? construct.name} ${notation} (SDM)`,
      rationale: `Designed ${lower.includes("quikchange") ? "QuikChange" : "NEB Q5"} mutagenesis primers for ${notation} and verified mutant construct.`,
      source: "inline_ai",
      beforeConstruct: construct,
      afterConstruct: sdm.construct,
      invariants: {
        preserveProteinIdentity: false,
        noNewFrameshiftsOrStops: aaMutMatch[3] !== "*",
      },
      primerOrders: newOrders,
      reusedFreezerOligos: reusedNames,
      protocolMarkdown: sdm.protocolMarkdown,
    });
    return {
      kind: "proposal",
      title: proposal.title,
      summary: `Generated ${sdm.primerOrders.length} SDM primers for ${notation} (${reusedNames.length} reused from freezer). Ready to review.`,
      proposal,
    };
  }

  // 4. Insert Standard Bio Tag / Linker / Promoter / Stop (e.g. "insert 6xHis-TEV", "add Kozak")
  const tagKey = detectTagKey(trimmed);
  if (tagKey && /\b(insert|add|append|prepend|fuse|tag)\b/.test(lower)) {
    const tag = STANDARD_BIO_TAGS[tagKey];
    const isEndRequest =
      lower.includes("end") || lower.includes("c-term") || lower.includes("after");
    const targetFeature = selection ? findOverlappingCodingFeature(construct, selection) : null;
    const isMinusStrand = targetFeature?.strand === -1;
    const insertAt = selection
      ? isMinusStrand
        ? isEndRequest
          ? selection.start
          : selection.end
        : isEndRequest
          ? selection.end
          : selection.start
      : 0;
    const insertDna = isMinusStrand ? reverseComplement(tag.dna) : tag.dna;
    const updated = insertSequence(construct, insertAt, insertDna);
    const newFeature: Feature = {
      id: `feat-ai-${Date.now().toString(36)}`,
      name: tag.name,
      type: tag.type,
      strand: isMinusStrand ? -1 : 1,
      segments: [{ start: insertAt, end: insertAt + insertDna.length }],
      color: "#8B5CF6",
      notes: tag.note,
    };
    const withFeat: Construct = {
      ...updated,
      features: [...updated.features, newFeature],
    };
    const proposal = createBioProposal({
      title: `Insert ${tag.name} at bp ${insertAt + 1}`,
      rationale: `Inserted ${tag.name} (${tag.dna.length} bp, ${tag.note}) at bp ${insertAt + 1} and annotated the new feature.`,
      source: "inline_ai",
      beforeConstruct: construct,
      afterConstruct: withFeat,
      invariants: { noNewFrameshiftsOrStops: true },
    });
    return {
      kind: "proposal",
      title: proposal.title,
      summary: `Proposed inserting ${tag.name} (${tag.dna.length} bp) at bp ${insertAt + 1}.`,
      proposal,
    };
  }

  // 5. Reverse-complement selected region
  if (/\b(reverse\s*complement|revcomp|flip\s*selection)\b/.test(lower) && selection) {
    const raw = selection.wrapsOrigin
      ? sliceCircular(construct.sequence, selection.start, selection.end)
      : construct.sequence.slice(selection.start, selection.end);
    const rc = reverseComplement(raw);
    const updated = replaceRange(construct, selection.start, selection.end, rc);
    const proposal = createBioProposal({
      title: `Reverse-complement bp ${selection.start + 1}–${selection.end}`,
      rationale: `Replaced ${raw.length} bp selection with its reverse complement.`,
      source: "inline_ai",
      beforeConstruct: construct,
      afterConstruct: updated,
      invariants: { noNewFrameshiftsOrStops: false },
    });
    return {
      kind: "proposal",
      title: proposal.title,
      summary: `Proposed reverse-complementing ${raw.length} bp selection.`,
      proposal,
    };
  }

  // 6. Auto-annotate construct
  if (/\b(auto[\s-]*annotate|annotate|find\s*features)\b/.test(lower)) {
    const annotated = autoAnnotateConstruct(construct);
    const addedCount = annotated.newFeatures.length;
    const proposal = createBioProposal({
      title: `Auto-annotate (+${Math.max(0, addedCount)} features)`,
      rationale: `Mapped standard DNA + 6-frame translated protein features across ${construct.name}.`,
      source: "inline_ai",
      beforeConstruct: construct,
      afterConstruct: annotated.construct,
      invariants: { preserveProteinIdentity: true, noNewFrameshiftsOrStops: false },
    });
    return {
      kind: "proposal",
      title: proposal.title,
      summary: `Detected ${Math.max(0, addedCount)} new feature annotation(s). Ready to review.`,
      proposal,
    };
  }

  // 7. Design PCR primers for selection
  if (/\b(primer|pcr|amplify)\b/.test(lower)) {
    const start = selection?.start ?? 0;
    const end = selection?.end ?? Math.min(construct.sequence.length, 600);
    const pairs = designPcrPrimers(construct, start, end);
    const pcr = pairs[0];
    if (!pcr) {
      return {
        kind: "error",
        title: "No PCR primers found",
        summary: `Could not design valid PCR primers flanking bp ${start + 1}–${end}.`,
      };
    }
    const orders: PrimerOrderEntry[] = [
      {
        name: `${construct.name}_F_${start + 1}`,
        sequence: pcr.forward.sequence,
        length: pcr.forward.sequence.length,
        scale: "25nm",
        purification: "STD",
        tm: pcr.forward.annealingTm.tm,
        gcPercent: pcr.forward.annealingTm.gcPercent,
      },
      {
        name: `${construct.name}_R_${end}`,
        sequence: pcr.reverse.sequence,
        length: pcr.reverse.sequence.length,
        scale: "25nm",
        purification: "STD",
        tm: pcr.reverse.annealingTm.tm,
        gcPercent: pcr.reverse.annealingTm.gcPercent,
      },
    ];
    return {
      kind: "analysis",
      title: `Q5 PCR Primers (bp ${start + 1}–${end})`,
      summary: `Forward Tm ${pcr.forward.annealingTm.tm.toFixed(1)}°C, Reverse Tm ${pcr.reverse.annealingTm.tm.toFixed(1)}°C, Recommended Ta ${pcr.recommendedTa.toFixed(1)}°C (${pcr.ampliconLength} bp amplicon).`,
      primers: orders,
      focusRange: { start, end },
    };
  }

  // 8. Design CRISPR guides for selection
  if (/\b(crispr|sgrna|guide|cas9|cas12a)\b/.test(lower)) {
    const casEnzyme = lower.includes("cas12a")
      ? "Cas12a"
      : lower.includes("sacas9")
        ? "SaCas9"
        : "SpCas9";
    const res = designCrisprGuides(construct, {
      casEnzyme,
      targetStart: selection?.start,
      targetEnd: selection?.end,
      maxGuides: 5,
    });
    const guides = res.guides;
    return {
      kind: "analysis",
      title: `Top ${guides.length} ${casEnzyme} Guides`,
      summary:
        guides.length > 0
          ? `Best guide: ${guides[0].spacer} (${guides[0].pam}) at bp ${guides[0].start + 1} with on-target score ${guides[0].onTargetScore.toFixed(1)}.`
          : `No ${casEnzyme} PAM sites found in the selected range.`,
      guides: guides.map((g) => ({
        spacer: g.spacer,
        pam: g.pam,
        position: g.start,
        strand: g.strand,
        score: g.onTargetScore,
      })),
      focusRange: guides[0] ? { start: guides[0].start, end: guides[0].end } : undefined,
    };
  }

  // 9. Explicit DNA replacement (e.g. "replace with ATGGTGAGCAAGGGCGAG")
  const rawDnaMatch = trimmed.match(/\b([ACGTacgt]{6,})\b/);
  if (rawDnaMatch && /\b(replace|insert|substitute|swap)\b/.test(lower)) {
    const dna = rawDnaMatch[1].toUpperCase();
    const updated =
      selection && /\b(replace|substitute|swap)\b/.test(lower)
        ? replaceRange(construct, selection.start, selection.end, dna)
        : insertSequence(construct, selection?.start ?? 0, dna);
    const proposal = createBioProposal({
      title: selection && !lower.includes("insert")
        ? `Replace bp ${selection.start + 1}–${selection.end} (${dna.length} bp)`
        : `Insert ${dna.length} bp at bp ${(selection?.start ?? 0) + 1}`,
      rationale: `Applied sequence edit "${dna.slice(0, 24)}${dna.length > 24 ? "…" : ""}" with Bio-Compiler frame verification.`,
      source: "inline_ai",
      beforeConstruct: construct,
      afterConstruct: updated,
      invariants: { noNewFrameshiftsOrStops: true },
    });
    return {
      kind: "proposal",
      title: proposal.title,
      summary: `Proposed ${dna.length} bp edit. Bio-Compiler verdict: ${proposal.verification.verdict}.`,
      proposal,
    };
  }

  return {
    kind: "error",
    title: "Intent not recognized offline",
    summary:
      'Try: "Domesticate BsaI", "Codon optimize for human", "Mutate Y66H", "Insert 6xHis-TEV", "Design PCR primers", "Design CRISPR guides", "Auto-annotate" — or configure a BYOK/Ollama model in Settings for open-ended reasoning.',
  };
}

/**
 * Multi-step Goal-Driven Cloning Composer ("Intent -> Bench-Ready Kit").
 */
export function composeCloningPlan(input: CloningComposerInput): CloningComposerResult {
  const { prompt, vaultConstructs, freezerOligos = [] } = input;
  const lower = prompt.toLowerCase();

  if (vaultConstructs.length === 0) {
    return { ok: false, summary: "No constructs available in the vault.", error: "Empty vault" };
  }

  // Resolve backbone & insert constructs from explicit IDs or natural-language matching
  let backbone =
    (input.backboneId
      ? vaultConstructs.find((c) => c.id === input.backboneId)
      : undefined) ??
    vaultConstructs.find((c) => lower.includes(`into ${c.name.toLowerCase()}`)) ??
    vaultConstructs.find((c) => c.id === input.activeConstructId) ??
    vaultConstructs[0];

  let insertSource =
    (input.insertConstructId
      ? vaultConstructs.find((c) => c.id === input.insertConstructId)
      : undefined) ??
    vaultConstructs.find(
      (c) =>
        c.id !== backbone.id &&
        (lower.includes(c.name.toLowerCase()) ||
          c.features.some((f) => lower.includes(f.name.toLowerCase()))),
    ) ??
    vaultConstructs.find((c) => c.id !== backbone.id) ??
    backbone;

  // Pick insert feature if mentioned (preferring CDS/reporter over short tags like 6xHis mentioned in "with N-term 6xHis")
  const insertFeature =
    (input.insertFeatureName
      ? insertSource.features.find(
          (f) => f.name.toLowerCase() === input.insertFeatureName!.toLowerCase(),
        )
      : undefined) ??
    insertSource.features.find(
      (f) =>
        (f.type === "reporter" || f.type === "CDS") &&
        f.name.length >= 3 &&
        lower.includes(f.name.toLowerCase()),
    ) ??
    insertSource.features.find(
      (f) => f.type !== "tag" && f.name.length >= 3 && lower.includes(f.name.toLowerCase()),
    ) ??
    insertSource.features.find(
      (f) => f.name.length >= 3 && lower.includes(f.name.toLowerCase()),
    ) ??
    insertSource.features.find(
      (f) => (f.type === "reporter" || f.type === "CDS") && f.segments.length > 0,
    );

  const method: "golden_gate" | "gibson" | "restriction" | "topo" =
    input.method ??
    (lower.includes("golden gate") || lower.includes("bsai") || lower.includes("bsmbi") || lower.includes("moclo")
      ? "golden_gate"
      : lower.includes("topo") || lower.includes("ta cloning")
        ? "topo"
        : lower.includes("restriction") || lower.includes("ligation")
          ? "restriction"
          : "gibson");

  const enzyme: GoldenGateEnzyme = input.enzyme ?? detectGoldenGateEnzyme(prompt);
  const organism: TargetOrganism = input.organism ?? detectOrganism(prompt);
  const shouldDomesticate =
    input.domesticate ??
    (method === "golden_gate" || /\b(domesticate|avoid\s+(bsai|bsmbi|bbsi))\b/.test(lower));
  const tagKey = input.nTermTag ? input.nTermTag.toLowerCase() : detectTagKey(prompt);

  const steps: BioPlanStepSummary[] = [];
  let workingInsert = insertSource;
  let workingBackbone = backbone;

  // Step 1: Optional N-term tag insertion at insert CDS start
  let tagInsertStart: number | undefined;
  let tagInsertLen = 0;
  if (tagKey && STANDARD_BIO_TAGS[tagKey] && insertFeature && insertFeature.segments.length > 0) {
    const tag = STANDARD_BIO_TAGS[tagKey];
    const insertAt = insertFeature.segments[0].start;
    tagInsertStart = insertAt;
    tagInsertLen = tag.dna.length;
    workingInsert = insertSequence(workingInsert, insertAt, tag.dna);
    steps.push({
      id: "step-tag",
      title: `Fuse ${tag.name}`,
      tool: "construct_edit_sequence",
      status: "completed",
      detail: `Inserted ${tag.name} (${tag.dna.length} bp) in-frame at ${insertFeature.name} 5' end.`,
    });
  }

  // Step 2: Optional silent domestication for Golden Gate
  if (shouldDomesticate && method === "golden_gate") {
    const domInsert = domesticateSequence(workingInsert, { enzyme, organism });
    const domBackbone = domesticateSequence(workingBackbone, { enzyme, organism });
    workingInsert = domInsert.domesticatedConstruct;
    workingBackbone = domBackbone.domesticatedConstruct;
    const totalMut = domInsert.mutations.length + domBackbone.mutations.length;
    steps.push({
      id: "step-domesticate",
      title: `Domesticate internal ${enzyme} sites`,
      tool: "sequence_domesticate",
      status: "completed",
      detail:
        totalMut > 0
          ? `Applied ${totalMut} silent substitution(s) (${organism} codons, 100% protein identity).`
          : `Both parts already clean of internal ${enzyme} sites.`,
    });
  }

  // Step 3: Execute deterministic cloning assembly
  // Re-fetch insertFeature from workingInsert so coordinates reflect any Step 1 tag insertion
  const activeInsertFeature = insertFeature
    ? workingInsert.features.find((f) => f.id === insertFeature.id) ?? insertFeature
    : undefined;
  const insertSeg = activeInsertFeature?.segments[0];
  const insertStartCoord =
    tagInsertStart !== undefined && tagInsertLen > 0
      ? tagInsertStart
      : (insertSeg?.start ?? 0);
  const insertEndCoord =
    insertSeg?.end ?? Math.min(workingInsert.sequence.length, 900);
  const insertPart: CloningPart = {
    construct: workingInsert,
    start: insertStartCoord,
    end: insertEndCoord,
    label: activeInsertFeature?.name ?? workingInsert.name,
  };

  // For backbone, use full circular plasmid or open at MCS/origin
  const backbonePart: CloningPart = {
    construct: workingBackbone,
    start: 0,
    end: workingBackbone.sequence.length,
    label: workingBackbone.name,
  };

  const productName = `${workingBackbone.name}_${insertPart.label ?? "Insert"}_${method}`;
  let assembledConstruct: Construct;
  let primerOrders: PrimerOrderEntry[] = [];
  let protocolMarkdown = "";

  try {
    if (method === "golden_gate") {
      const res = cloneGoldenGate({
        backbone: backbonePart,
        inserts: [insertPart],
        enzyme,
        autoDomesticate: true,
        organism,
        productName,
      });
      assembledConstruct = res.construct;
      primerOrders = res.primerOrders;
      protocolMarkdown = res.protocolMarkdown;
      const fidelityPct = res.goldenGateReport
        ? `${(res.goldenGateReport.overallFidelity * 100).toFixed(1)}%`
        : "verified";
      steps.push({
        id: "step-assemble",
        title: `Golden Gate (${enzyme}) Assembly`,
        tool: "clone_golden_gate",
        status: "completed",
        detail: `Assembled ${assembledConstruct.sequence.length.toLocaleString()} bp plasmid (${fidelityPct} Potapov fidelity, ${primerOrders.length} primers).`,
      });
    } else if (method === "topo") {
      const res = simulateTopoTaCloning({
        vector: workingBackbone,
        insert: workingInsert,
        insertStart: insertPart.start,
        insertEnd: insertPart.end,
        mode: "topo_ta",
        outputName: productName,
      });
      assembledConstruct = res.construct;
      protocolMarkdown = res.protocolMarkdown;
      steps.push({
        id: "step-assemble",
        title: "TOPO TA Cloning",
        tool: "clone_topo_ta",
        status: "completed",
        detail: `Inserted ${insertPart.label} into ${workingBackbone.name} (${assembledConstruct.sequence.length.toLocaleString()} bp forward orientation).`,
      });
    } else if (method === "restriction") {
      // Pick unique MCS cutters on backbone that do NOT cut inside the insert payload
      const common = ["EcoRI", "BamHI", "HindIII", "XhoI", "NotI", "NcoI", "PstI", "XbaI", "KpnI", "SalI", "SpeI", "SacI"];
      const insertRawSeq = sliceCircular(
        workingInsert.sequence,
        insertPart.start ?? 0,
        insertPart.end ?? workingInsert.sequence.length,
        workingInsert.topology,
      ).toUpperCase();
      const sites = findRestrictionSites(workingBackbone, { enzymeNames: common });
      const counts = new Map<string, number>();
      const firstPos = new Map<string, number>();
      for (const s of sites) {
        counts.set(s.enzymeName, (counts.get(s.enzymeName) ?? 0) + 1);
        if (!firstPos.has(s.enzymeName)) firstPos.set(s.enzymeName, s.topCut);
      }
      const uniqueEnzymes = [...counts.entries()]
        .filter(([name, count]) => {
          if (count !== 1) return false;
          const enz = getEnzyme(name);
          if (!enz) return false;
          const rec = enz.recognitionSeq.toUpperCase();
          return !insertRawSeq.includes(rec) && !insertRawSeq.includes(reverseComplement(rec, false));
        })
        .sort((a, b) => (firstPos.get(a[0]) ?? 0) - (firstPos.get(b[0]) ?? 0))
        .map(([name]) => name);

      if (uniqueEnzymes.length >= 1) {
        const chosen = uniqueEnzymes.slice(0, Math.min(2, uniqueEnzymes.length));
        const leftEnz = getEnzyme(chosen[0])!;
        const rightEnz = getEnzyme(chosen[chosen.length - 1])!;
        const clamp = "CGCGCG";
        const flankedSeq = `${clamp}${leftEnz.recognitionSeq}${insertRawSeq}${rightEnz.recognitionSeq}${clamp}`;
        const flankedOffset = clamp.length + leftEnz.recognitionSeq.length;
        const pcrInsertConstruct: Construct = {
          ...workingInsert,
          id: `${workingInsert.id}-re-amplicon`,
          name: `${insertPart.label ?? workingInsert.name}_RE`,
          topology: "linear",
          sequence: flankedSeq,
          features: workingInsert.features
            .filter((f) => {
              const s = f.segments[0];
              return s && s.start >= (insertPart.start ?? 0) && s.end <= (insertPart.end ?? workingInsert.sequence.length);
            })
            .map((f) => ({
              ...f,
              segments: f.segments.map((s) => ({
                start: s.start - (insertPart.start ?? 0) + flankedOffset,
                end: s.end - (insertPart.start ?? 0) + flankedOffset,
              })),
            })),
          primers: [],
          alignments: [],
        };

        const res = cloneRestrictionLigation({
          vector: workingBackbone,
          inserts: [{ construct: pcrInsertConstruct, label: insertPart.label }],
          vectorEnzymes: chosen,
          insertEnzymes: chosen,
          dephosphorylateVector: chosen.length === 1,
          productName,
        });
        assembledConstruct = res.construct;
        primerOrders = res.primerOrders;
        protocolMarkdown = res.protocolMarkdown;
        steps.push({
          id: "step-assemble",
          title: `Restriction/Ligation (${chosen.join(" / ")})`,
          tool: "clone_restriction_ligation",
          status: "completed",
          detail: `Ligated ${insertPart.label} into ${workingBackbone.name} via ${chosen.join(" + ")} (${assembledConstruct.sequence.length.toLocaleString()} bp).`,
        });
      } else {
        const res = cloneGibsonAssembly({
          parts: [backbonePart, insertPart],
          overlapLength: 25,
          productName,
        });
        assembledConstruct = res.construct;
        primerOrders = res.primerOrders;
        protocolMarkdown = res.protocolMarkdown;
        steps.push({
          id: "step-assemble",
          title: "Gibson Assembly (Fallback — no unique RE site)",
          tool: "clone_gibson_assembly",
          status: "warning",
          detail: `No unique standard MCS cutter found on ${workingBackbone.name}; seamlessly assembled via 25 bp Gibson HiFi.`,
        });
      }
    } else {
      const res = cloneGibsonAssembly({
        parts: [backbonePart, insertPart],
        overlapLength: 25,
        productName,
      });
      assembledConstruct = res.construct;
      primerOrders = res.primerOrders;
      protocolMarkdown = res.protocolMarkdown;
      steps.push({
        id: "step-assemble",
        title: "Gibson / NEBuilder HiFi Assembly",
        tool: "clone_gibson_assembly",
        status: "completed",
        detail: `Assembled ${assembledConstruct.sequence.length.toLocaleString()} bp seamless plasmid with 25 bp overlaps (${primerOrders.length} primers).`,
      });
    }
  } catch (err) {
    return {
      ok: false,
      summary: "Cloning assembly failed.",
      error: err instanceof Error ? err.message : String(err),
    };
  }

  // Step 4: Freezer oligo deduplication
  const { reusedNames, newOrders } = matchFreezerOligos(primerOrders, freezerOligos);
  steps.push({
    id: "step-freezer",
    title: "Freezer Oligo Deduplication",
    tool: "oligo_thermodynamics",
    status: "completed",
    detail:
      reusedNames.length > 0
        ? `Reused ${reusedNames.length} oligo(s) from freezer; ${newOrders.length} new primer(s) to order.`
        : `Checked ${freezerOligos.length} freezer oligos; ${newOrders.length} new primer(s) required.`,
  });

  // Step 5: Auto-select diagnostic restriction digest for colony screening
  const diagnosticGel = selectDiagnosticDigest(assembledConstruct, workingBackbone);
  if (diagnosticGel) {
    steps.push({
      id: "step-gel",
      title: `Diagnostic Digest (${diagnosticGel.enzymes.join(" + ")})`,
      tool: "construct_simulate_gel",
      status: diagnosticGel.distinguishable ? "completed" : "warning",
      detail: diagnosticGel.note,
    });
  }

  const proposal = createBioProposal({
    title: `Cloning Kit: ${assembledConstruct.name}`,
    rationale: `Composed ${method.replace("_", " ")} assembly of ${insertPart.label ?? insertSource.name} into ${workingBackbone.name}${tagKey ? ` with ${STANDARD_BIO_TAGS[tagKey].name}` : ""}.`,
    source: "composer",
    beforeConstruct: null,
    afterConstruct: assembledConstruct,
    invariants: {
      noNewFrameshiftsOrStops: true,
      forbiddenEnzymes: method === "golden_gate" ? [enzyme] : undefined,
    },
    planSteps: steps,
    primerOrders: newOrders,
    reusedFreezerOligos: reusedNames,
    diagnosticGel,
    protocolMarkdown,
  });

  return {
    ok: true,
    summary: `Built verified ${assembledConstruct.sequence.length.toLocaleString()} bp ${assembledConstruct.name} across ${steps.length} steps (${newOrders.length} new primers${proposal.estimatedOligoCostUsd ? `, ~$${proposal.estimatedOligoCostUsd.toFixed(2)}` : ""}).`,
    proposal,
  };
}
