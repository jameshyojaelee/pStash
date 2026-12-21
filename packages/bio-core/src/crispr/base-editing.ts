import { CAS_ENZYMES, CRISPR_CLONING_VECTORS, scoreDoenchRS2 } from "@pstash/bio-data";
import {
  classifySingleSubstitution,
  indexCodingFeatures,
  type IndexedCodingFeature,
  type SingleSubstitutionEffect,
} from "../alignment/variant-classifier";
import { gcContent, iupacMatches, reverseComplement } from "../sequence/iupac";
import { getGeneticCode, translateDna } from "../sequence/translation";
import { computeSelfComplementarityScore } from "./designer";
import type {
  BaseEditBystander,
  BaseEditingCandidate,
  CrisprGuide,
  BaseEditorPresetId,
  BaseEditorSpec,
  BaseEditingDesignOptions,
  BaseEditingDesignResult,
  Construct,
  Feature,
} from "../types/index";

function getFeatureCodonStartFrame(feature: Pick<Feature, "qualifiers">): 0 | 1 | 2 {
  const raw = feature.qualifiers?.codon_start?.[0];
  if (!raw) return 0;
  const parsed = parseInt(String(raw).trim(), 10);
  if (parsed === 2) return 1;
  if (parsed === 3) return 2;
  return 0;
}

export const BASE_EDITOR_PRESETS: Record<
  Exclude<BaseEditorPresetId, "auto">,
  BaseEditorSpec
> = {
  BE4max: {
    id: "BE4max",
    name: "BE4max (SpCas9 CBE)",
    editorClass: "CBE",
    casEnzyme: "SpCas9",
    pam: "NGG",
    pamSide: "3_prime",
    spacerLength: 20,
    windowStart: 4,
    windowEnd: 8,
    fringeStart: 3,
    fringeEnd: 9,
    conversion: "C->T",
    description: "Canonical cytosine base editor (C->T, NGG PAM, window 4-8).",
  },
  "YE1-BE4max": {
    id: "YE1-BE4max",
    name: "YE1-BE4max (Narrow CBE)",
    editorClass: "CBE",
    casEnzyme: "SpCas9",
    pam: "NGG",
    pamSide: "3_prime",
    spacerLength: 20,
    windowStart: 5,
    windowEnd: 7,
    fringeStart: 4,
    fringeEnd: 8,
    conversion: "C->T",
    description: "High-precision narrowed cytosine base editor (window 5-7) minimizing bystanders.",
  },
  ABE8e: {
    id: "ABE8e",
    name: "ABE8e (SpCas9 ABE)",
    editorClass: "ABE",
    casEnzyme: "SpCas9",
    pam: "NGG",
    pamSide: "3_prime",
    spacerLength: 20,
    windowStart: 4,
    windowEnd: 8,
    fringeStart: 3,
    fringeEnd: 9,
    conversion: "A->G",
    description: "High-activity adenine base editor (A->G, NGG PAM, window 4-8).",
  },
  "CBE-SpG": {
    id: "CBE-SpG",
    name: "BE4max-SpG (NGN CBE)",
    editorClass: "CBE",
    casEnzyme: "xCas9",
    pam: "NGN",
    pamSide: "3_prime",
    spacerLength: 20,
    windowStart: 4,
    windowEnd: 8,
    fringeStart: 3,
    fringeEnd: 9,
    conversion: "C->T",
    description: "Relaxed-PAM SpG cytosine base editor (NGN PAM, window 4-8).",
  },
  "ABE-SpG": {
    id: "ABE-SpG",
    name: "ABE8e-SpG (NGN ABE)",
    editorClass: "ABE",
    casEnzyme: "xCas9",
    pam: "NGN",
    pamSide: "3_prime",
    spacerLength: 20,
    windowStart: 4,
    windowEnd: 8,
    fringeStart: 3,
    fringeEnd: 9,
    conversion: "A->G",
    description: "Relaxed-PAM SpG adenine base editor (NGN PAM, window 4-8).",
  },
  "CBE-SpRY": {
    id: "CBE-SpRY",
    name: "BE4max-SpRY (NRN CBE)",
    editorClass: "CBE",
    casEnzyme: "SpRY",
    pam: "NRN",
    pamSide: "3_prime",
    spacerLength: 20,
    windowStart: 4,
    windowEnd: 8,
    fringeStart: 3,
    fringeEnd: 9,
    conversion: "C->T",
    description: "Near-PAMless SpRY cytosine base editor (NRN PAM, window 4-8).",
  },
  "ABE8e-SpRY": {
    id: "ABE8e-SpRY",
    name: "ABE8e-SpRY (NRN ABE)",
    editorClass: "ABE",
    casEnzyme: "SpRY",
    pam: "NRN",
    pamSide: "3_prime",
    spacerLength: 20,
    windowStart: 4,
    windowEnd: 8,
    fringeStart: 3,
    fringeEnd: 9,
    conversion: "A->G",
    description: "Near-PAMless SpRY adenine base editor (NRN PAM, window 4-8).",
  },
  SaBE4: {
    id: "SaBE4",
    name: "SaBE4 (SaCas9 CBE)",
    editorClass: "CBE",
    casEnzyme: "SaCas9",
    pam: "NNGRRT",
    pamSide: "3_prime",
    spacerLength: 21,
    windowStart: 3,
    windowEnd: 9,
    fringeStart: 2,
    fringeEnd: 12,
    conversion: "C->T",
    description: "Compact AAV-compatible SaCas9 cytosine base editor (NNGRRT PAM).",
  },
  SaABE8e: {
    id: "SaABE8e",
    name: "SaABE8e (SaCas9 ABE)",
    editorClass: "ABE",
    casEnzyme: "SaCas9",
    pam: "NNGRRT",
    pamSide: "3_prime",
    spacerLength: 21,
    windowStart: 3,
    windowEnd: 12,
    fringeStart: 2,
    fringeEnd: 14,
    conversion: "A->G",
    description: "Compact AAV-compatible SaCas9 adenine base editor (NNGRRT PAM).",
  },
};

const TRANSITIONS = {
  C: { alt: "T", editorClass: "CBE", strand: 1 },
  G: { alt: "A", editorClass: "CBE", strand: -1 },
  A: { alt: "G", editorClass: "ABE", strand: 1 },
  T: { alt: "C", editorClass: "ABE", strand: -1 },
} as const;

function transition(base: string) {
  return Object.hasOwn(TRANSITIONS, base)
    ? TRANSITIONS[base as keyof typeof TRANSITIONS]
    : undefined;
}

type Target = (typeof TRANSITIONS)[keyof typeof TRANSITIONS] & {
  pos: number;
  aaChange?: string;
  percent?: number;
};

type Request = { summary: string; targets: Target[] } | { error: string; fallback?: boolean };

// Only the first complete triplet needs local handling. The shared classifier
// does not know whether a frame offset was removed from the indexed CDS.
function classifyEdit(
  construct: Construct,
  pos: number,
  alt: string,
  coding: IndexedCodingFeature[],
): SingleSubstitutionEffect {
  if (!coding.some((cf) => (cf.constructToCds.get(pos) ?? 3) < 3)) {
    return classifySingleSubstitution(construct, pos, alt, coding);
  }

  // Retain the most severe overlapping effect, breaking ties in index order.
  const severity = { exact: 0, non_coding: 0, silent: 1, missense: 2, in_frame_indel: 3, nonsense: 4, frameshift: 5 };
  let best: SingleSubstitutionEffect | undefined;
  for (const cf of coding) {
    const offset = cf.constructToCds.get(pos);
    let effect: SingleSubstitutionEffect;
    if (offset === undefined || offset >= 3 || cf.cdsSequence.length < 3) {
      effect = classifySingleSubstitution(construct, pos, alt, [cf]);
    } else {
      const ref = cf.cdsSequence.slice(0, 3);
      const base = cf.feature.strand === -1 ? reverseComplement(alt, false) : alt;
      const mut = ref.slice(0, offset) + base + ref.slice(offset + 1);
      const code = getGeneticCode(cf.translationTable);
      const initiation = getFeatureCodonStartFrame(cf.feature) === 0;
      const refStart = initiation && code.startCodons.has(ref);
      const mutStart = initiation && code.startCodons.has(mut);
      const featureName = cf.feature.name;
      if (!code.startCodons.has(ref) && !code.startCodons.has(mut)) {
        effect = classifySingleSubstitution(construct, pos, alt, [cf]);
      } else if (refStart && !mutStart) {
        effect = { featureName, impact: "frameshift", aaChange: "M1?" };
      } else {
        const refAa = refStart ? "M" : translateDna(ref, { table: cf.translationTable });
        const mutAa = mutStart ? "M" : translateDna(mut, { table: cf.translationTable });
        effect = {
          featureName, aaChange: `${refAa}1${mutAa}`,
          impact: refAa === mutAa ? "silent" : mutAa === "*" ? "nonsense" : "missense",
        };
      }
    }
    if (!best || severity[effect.impact] > severity[best.impact]) best = effect;
  }
  return best!;
}

function resolveTargets(
  construct: Construct,
  options: BaseEditingDesignOptions,
  coding: IndexedCodingFeature[],
  warnings: string[],
): Request {
  const { sequence } = construct;
  if (options.mode === "dna_substitution") {
    const { editPosition: pos, altBase } = options;
    if (pos === undefined || !Number.isInteger(pos) || pos < 0 || pos >= sequence.length) {
      return { error: `Edit position must be an integer from 0 to ${sequence.length - 1}.` };
    }
    if (!altBase || !transition(altBase)) return { error: "Specify an alternate base A, C, G or T." };
    const ref = sequence[pos];
    const edit = transition(ref);
    if (!edit) return { error: `Ambiguous reference base at bp ${pos + 1}.` };
    if (ref === altBase) return { error: `No change requested. Base ${pos + 1} is already ${ref}.` };
    if (edit.alt !== altBase) {
      return {
        error: `Transversion ${ref}->${altBase} cannot be made by CBE (C->T) or ABE (A->G) on either strand. Try HDR Donor Designer or Prime Editing.`,
        fallback: true,
      };
    }
    const { aaChange } = classifyEdit(construct, pos, altBase, coding);
    return { summary: `bp ${pos + 1} ${ref}->${altBase}`, targets: [{ ...edit, pos, aaChange }] };
  }

  // The impact index is sorted by specificity. Default selection follows annotation order.
  const name = options.targetFeatureName?.trim().toLowerCase();
  const byFeature = new Map(coding.map((cf) => [cf.feature, cf]));
  const feature = construct.features.find((f) => byFeature.has(f) &&
    (!name || f.name.toLowerCase() === name || f.label?.toLowerCase() === name));
  if (!feature) {
    return { error: name ? `Coding feature "${options.targetFeatureName}" not found.` : "No coding feature found." };
  }
  const cds = byFeature.get(feature)!;
  const code = getGeneticCode(cds.translationTable);
  const frame = getFeatureCodonStartFrame(feature);
  const protein = translateDna(cds.cdsSequence, {
    table: cds.translationTable,
    convertStartCodonToM: frame === 0,
  });
  const knockout = options.mode === "knockout_stop";
  let first = 0;
  let last = protein.length;
  let altAa = "*";
  let summary = `${feature.name} iSTOP`;
  if (!knockout) {
    const match = /^([A-Z*])(\d+)([A-Z*])$/.exec(options.aaMutation?.trim().toUpperCase() ?? "");
    if (!match || !Object.values(code.codons).includes(match[3])) {
      return { error: "Invalid amino acid mutation. Use notation such as Y67H or Q184*." };
    }
    const refAa = match[1];
    first = Number(match[2]) - 1;
    altAa = match[3];
    if (first < 0 || first >= protein.length) {
      return { error: `Residue ${match[2]} is out of bounds for ${feature.name} (${protein.length} codons).` };
    }
    if (protein[first] !== refAa) {
      if (/gfp/i.test(feature.name) && protein[1] === "V" && protein[first + 1] === refAa) {
        first++;
        warnings.push(`Resolved wtGFP numbering ${match[0]} to eGFP ${refAa}${first + 1}${altAa} (Val2 insertion).`);
      } else {
        return { error: `Residue mismatch at ${feature.name} ${first + 1}. Expected ${refAa}, found ${protein[first]}.` };
      }
    }
    if (refAa === altAa) return { error: `Residue ${first + 1} is already ${altAa}.` };
    last = first + 1;
    summary = `${feature.name} ${refAa}${first + 1}${altAa}`;
  }

  // Each nucleotide has exactly one transition. Test all three neighbors against
  // this CDS's genetic code, including both independent G->A routes out of TGG.
  const targets: Target[] = [];
  let preservedStart: string | undefined;
  for (let i = first; i < last; i++) {
    const codon = cds.cdsSequence.slice(3 * i, 3 * i + 3);
    if (knockout && protein[i] === "*") continue;
    for (let offset = 0; offset < 3; offset++) {
      const codingEdit = transition(codon[offset]);
      if (!codingEdit || (knockout && codingEdit.editorClass !== "CBE")) continue;
      const mutated = codon.slice(0, offset) + codingEdit.alt + codon.slice(offset + 1);
      const isStart = i === 0 && frame === 0 && code.startCodons.has(mutated);
      if (isStart && code.codons[mutated] === altAa && altAa !== "M") {
        preservedStart = `${codon}->${mutated}`;
      }
      if ((isStart ? "M" : code.codons[mutated]) !== altAa) continue;
      const pos = cds.cdsToConstruct[3 * i + offset];
      // Complementation commutes with transition, so read the forward base directly.
      const edit = transition(sequence[pos])!;
      targets.push({
        ...edit, pos, aaChange: `${protein[i]}${i + 1}${altAa}`,
        percent: knockout ? ((i + 1) / protein.length) * 100 : undefined,
      });
    }
  }
  if (!targets.length) {
    if (preservedStart) {
      return { error: `${summary} is unavailable. ${preservedStart} encodes initiator M under translation table ${code.id}.` };
    }
    const codon = cds.cdsSequence.slice(first * 3, first * 3 + 3);
    return {
      error: knockout
        ? `No CBE-convertible stop codon site found in ${feature.name}.`
        : `${summary} from ${codon} requires a transversion or a multi-base edit. Try HDR Donor Designer or Prime Editing.`,
      fallback: true,
    };
  }
  return { summary, targets };
}

function mod(position: number, length: number): number {
  return ((position % length) + length) % length;
}

// Store only spacer sequences for local specificity. Four disjoint blocks ensure
// that every site with <=3 mismatches shares at least one exact block.
function localSpecificity(
  sequences: Record<1 | -1, string>,
  circular: boolean,
  editor: BaseEditorSpec,
) {
  const { spacerLength: length, pam } = editor;
  const blocks = Array.from({ length: 4 }, () => new Map<string, number[]>());
  const sites: string[] = [];
  const width = Math.floor(length / 4);
  const key = (spacer: string, b: number) => spacer.slice(b * width, (b + 1) * width);
  for (const strand of Object.values(sequences)) {
    const seq = circular ? strand + strand.slice(0, length + pam.length - 1) : strand;
    for (let start = 0; start + length + pam.length <= seq.length; start++) {
      const end = start + length;
      if (!iupacMatches(pam, seq.slice(end, end + pam.length))) continue;
      const spacer = seq.slice(start, end);
      if (!/^[ACGT]+$/.test(spacer)) continue;
      const index = sites.push(spacer) - 1;
      blocks.forEach((block, b) => {
        const k = key(spacer, b);
        const bucket = block.get(k);
        if (bucket) bucket.push(index);
        else block.set(k, [index]);
      });
    }
  }

  const scores = new Map<string, { specificityScore: number; hits: number }>();
  return (spacer: string) => {
    const cached = scores.get(spacer);
    if (cached) return cached;
    const seen = new Set<number>();
    let risk = 0;
    let hits = 0;
    let skippedSelf = false;
    for (const [b, block] of blocks.entries()) {
      for (const index of block.get(key(spacer, b)) ?? []) {
        if (seen.has(index)) continue;
        seen.add(index);
        // Exclude one exact occurrence. Any additional copies are off-targets.
        if (!skippedSelf && sites[index] === spacer) {
          skippedSelf = true;
          continue;
        }
        let mismatches = 0;
        let weight = 1;
        for (let p = 0; p < length; p++) {
          if (spacer[p] === sites[index][p]) continue;
          if (++mismatches > 3) break;
          const distance = length - p - 1;
          weight *= distance < 8 ? 0.22 : distance < 12 ? 0.42 : 0.68;
        }
        if (mismatches <= 3) {
          risk += weight;
          hits++;
        }
      }
    }
    const score = { specificityScore: Math.round(1000 / (1 + risk)) / 10, hits };
    scores.set(spacer, score);
    return score;
  };
}

function cloningOligos(
  spacer: string,
  editor: BaseEditorSpec,
  vector: BaseEditingDesignOptions["cloningVector"],
): CrisprGuide["cloningOligos"] {
  if (vector === "none") return undefined;
  const id = vector ?? CAS_ENZYMES[editor.casEnzyme].defaultCloningAdapters?.vector ?? "pX330_BbsI";
  const preset = CRISPR_CLONING_VECTORS[id];
  const insert = preset.prependGForU6 && !spacer.startsWith("G") ? "G" + spacer : spacer;
  return {
    vector: preset.id,
    forward: preset.forwardPrefix + insert,
    reverse: preset.reversePrefix + reverseComplement(insert, false),
  };
}

function displayPercent(percent: number): number {
  return Math.round(percent * 10) / 10;
}

function auditWindow(
  construct: Construct,
  coding: IndexedCodingFeature[],
  editor: BaseEditorSpec,
  guide: CrisprGuide,
  target: Target,
  position: number,
) {
  const bystanders: BaseEditBystander[] = [];
  const warnings: string[] = [];
  let nonSilentBystanderCount = 0;
  let silentBystanderCount = 0;
  let purityScore = 100;
  const refBase = editor.editorClass === "CBE" ? "C" : "A";
  const editedBase = TRANSITIONS[refBase].alt;
  for (let p = editor.fringeStart; p <= editor.fringeEnd; p++) {
    if (p === position || guide.spacer[p - 1] !== refBase) continue;
    const pos = mod(target.pos + guide.strand * (p - position), construct.sequence.length);
    const effect = classifyEdit(construct, pos, target.alt, coding);
    const inCoreWindow = p >= editor.windowStart && p <= editor.windowEnd;
    let impact: BaseEditBystander["impact"];
    if (effect.impact === "silent" || effect.impact === "non_coding" ||
        effect.impact === "missense" || effect.impact === "nonsense") {
      impact = effect.impact;
    } else {
      // The shared classifier also flags start loss and splice disruption. The
      // four-state bystander contract has no such category. Never count these as clean.
      impact = "missense";
      warnings.push(`Bystander at bp ${pos + 1} has a ${effect.aaChange ?? effect.impact} annotation, counted as non-silent.`);
    }
    bystanders.push({
      spacerPosition: p, constructPosition: pos, refBase, editedBase, inCoreWindow,
      impact, aaChange: effect.aaChange, featureName: effect.featureName,
    });
    const nonSilent = impact === "missense" || impact === "nonsense";
    if (inCoreWindow) {
      if (nonSilent) nonSilentBystanderCount++;
      if (impact === "silent") silentBystanderCount++;
      purityScore -= nonSilent ? 28 : 6;
    } else {
      purityScore -= nonSilent ? 8 : 2;
    }
  }
  if (nonSilentBystanderCount) warnings.push(`${nonSilentBystanderCount} non-silent core bystander(s).`);
  if (target.percent !== undefined && target.percent > 70) {
    warnings.push(`Late stop at ${displayPercent(target.percent)}% of the CDS may retain protein function.`);
  }
  if (guide.notes) warnings.push(guide.notes);
  return {
    bystanders, nonSilentBystanderCount, silentBystanderCount, warnings,
    cleanEdit: nonSilentBystanderCount === 0,
    purityScore: Math.max(0, purityScore),
    targetRefBase: refBase, targetEditedBase: editedBase,
  };
}

function rankScore(
  editor: BaseEditorSpec,
  guide: CrisprGuide,
  position: number,
  purity: number,
  percent?: number,
): number {
  const center = (editor.windowStart + editor.windowEnd) / 2;
  const centrality = 1 - Math.abs(position - center) / (center - editor.windowStart + 1);
  const pamBonus = editor.pam === "NRN" ? 0 : editor.pam === "NGN" ? 2.5 : 5;
  const stopBonus = percent !== undefined && percent >= 5 && percent <= 65 ? 5 : 0;
  const score = 0.45 * purity + 0.25 * guide.onTargetScore + 0.15 * guide.specificityScore
    + 10 * centrality + pamBonus + stopBonus;
  return Math.min(100, Math.round(score * 100) / 100);
}

// Work in the protospacer orientation on each strand. Padding is used only
// for the 30-base scoring context, never to complete a linear spacer or PAM.
function guideFinder(construct: Construct, options: BaseEditingDesignOptions) {
  const n = construct.sequence.length;
  const circular = construct.topology === "circular";
  const sequences = { 1: construct.sequence, [-1]: reverseComplement(construct.sequence, false) };
  const screens = new Map<string, ReturnType<typeof localSpecificity>>();
  const guides = new Map<string, CrisprGuide>();
  return (editor: BaseEditorSpec, target: Target, position: number): CrisprGuide | undefined => {
    const { spacerLength: length, casEnzyme } = editor;
    const { strand, pos } = target;
    const sequence = sequences[strand];
    const start = (strand === 1 ? pos : n - 1 - pos) - (position - 1);
    const end = start + length;
    const span = length + editor.pam.length;
    if (n < span || (!circular && (start < 0 || start + span > n))) return;
    function read(from: number, count: number): string {
      if (from >= 0 && from + count <= n) return sequence.slice(from, from + count);
      let bases = "";
      for (let i = from; i < from + count; i++) {
        bases += circular ? sequence[mod(i, n)] : sequence[i] ?? "N";
      }
      return bases;
    }

    const forwardStart = mod(strand === 1 ? start : n - end, n);
    const id = `grna-${casEnzyme.toLowerCase()}-${forwardStart}-${strand === 1 ? "fwd" : "rev"}`;
    const cached = guides.get(id);
    if (cached) return cached;
    const pam = read(end, editor.pam.length);
    if (!iupacMatches(editor.pam, pam)) return;
    const spacer = read(start, length);
    if (!/^[ACGT]+$/.test(spacer)) return;
    let screen = screens.get(editor.pam);
    if (!screen) {
      screen = localSpecificity(sequences, circular, editor);
      screens.set(editor.pam, screen);
    }
    const { specificityScore, hits } = screen(spacer);
    const hasPolyT = spacer.includes("TTTT");
    const notes: string[] = [];
    if (hits) notes.push(`${hits} local off-target hit(s) with <=3 mismatches.`);
    if (hasPolyT) notes.push("Contains a Pol III TTTT termination tract.");
    const cut = end + CAS_ENZYMES[casEnzyme].cutOffsetFromPam;
    const guide: CrisprGuide = {
      id, spacer, pam, casEnzyme, strand,
      start: forwardStart,
      end: forwardStart + length > n ? forwardStart + length - n : forwardStart + length,
      cutPosition: mod(strand === 1 ? cut : n - cut, n),
      // Also align SaCas9's PAM-proximal 20 bases to the shared activity heuristic.
      onTargetScore: scoreDoenchRS2(read(end - 24, 30)),
      specificityScore, hasPolyT,
      gcPercent: Math.round(gcContent(spacer) * 10) / 10,
      selfComplementarityScore: computeSelfComplementarityScore(spacer, casEnzyme),
      cloningOligos: cloningOligos(spacer, editor, options.cloningVector),
      notes: notes.join(" ") || undefined,
    };
    guides.set(id, guide);
    return guide;
  };
}

export function designBaseEditing(
  construct: Construct,
  options: BaseEditingDesignOptions,
): BaseEditingDesignResult {
  const warnings: string[] = [];
  const result: BaseEditingDesignResult = {
    constructId: construct.id,
    mode: options.mode,
    requestedEditSummary: options.aaMutation ?? options.mode,
    feasible: false,
    candidates: [],
    warnings,
  };
  function fail(reason: string, fallback = false): BaseEditingDesignResult {
    warnings.push(reason);
    return { ...result, infeasibilityReason: reason, suggestedFallback: fallback ? "hdr" : undefined };
  }

  if (!["dsDNA", "ssDNA"].includes(construct.moleculeType) || !construct.sequence.trim()) {
    return fail("Base editing requires a non-empty DNA construct (dsDNA or ssDNA).");
  }
  const maxDesigns = options.maxDesigns ?? 15;
  if (!Number.isInteger(maxDesigns) || maxDesigns < 1) return fail("maxDesigns must be a positive integer.");
  const dna = { ...construct, sequence: construct.sequence.toUpperCase() };
  const coding = indexCodingFeatures(dna);
  for (const cf of coding) {
    // The shared index does not apply GenBank /codon_start. Keep target and
    // bystander translation in the same frame, without changing the feature.
    const frame = getFeatureCodonStartFrame(cf.feature);
    if (frame) {
      cf.cdsSequence = cf.cdsSequence.slice(frame);
      cf.cdsToConstruct = cf.cdsToConstruct.slice(frame);
      cf.constructToCds = new Map(cf.cdsToConstruct.map((pos, i) => [pos, i]));
    }
    try {
      getGeneticCode(cf.translationTable);
    } catch (error) {
      return fail(`${cf.feature.name}: ${String(error)}`);
    }
  }
  const request = resolveTargets(dna, options, coding, warnings);
  if ("error" in request) return fail(request.error, request.fallback);
  result.requestedEditSummary = request.summary;

  const preset = options.editorPreset ?? "auto";
  const editors = Object.values(BASE_EDITOR_PRESETS).filter((editor) =>
    preset === "auto"
      ? options.includePamRelaxed !== false || (editor.pam !== "NGN" && editor.pam !== "NRN")
      : editor.id === preset,
  );
  const findGuide = guideFinder(dna, options);
  const ranked = new Map<string, Omit<BaseEditingCandidate, "editedConstructSequence">>();
  let compatible = false;
  let filtered = false;
  for (const editor of editors) {
    for (const target of request.targets) {
      if (target.editorClass !== editor.editorClass) continue;
      compatible = true;
      for (let p = editor.windowStart; p <= editor.windowEnd; p++) {
        const guide = findGuide(editor, target, p);
        if (!guide) continue;
        const audit = auditWindow(dna, coding, editor, guide, target, p);
        if (options.cleanOnly && !audit.cleanEdit) {
          filtered = true;
          continue;
        }
        const key = `${editor.id}:${guide.spacer}:${guide.strand}:${target.pos}`;
        const compositeScore = rankScore(editor, guide, p, audit.purityScore, target.percent);
        const previous = ranked.get(key);
        if (previous && previous.compositeScore >= compositeScore) continue;
        ranked.set(key, {
          id: `${editor.id}-${guide.id}-${target.pos}`,
          editorId: editor.id, editorName: editor.name, editorClass: editor.editorClass,
          casEnzyme: editor.casEnzyme, guide, windowStart: editor.windowStart, windowEnd: editor.windowEnd,
          targetSpacerPosition: p, targetConstructPosition: target.pos,
          targetStrandEdit: `${dna.sequence[target.pos]}->${target.alt}`,
          targetAaChange: target.aaChange,
          cdsPercentPosition: target.percent === undefined ? undefined : displayPercent(target.percent),
          ...audit, compositeScore,
        });
      }
    }
  }
  if (!compatible) return fail(`${preset} cannot make this edit. Select a ${request.targets[0].editorClass} preset or auto.`);
  if (filtered && !ranked.size) return fail("All matching guides have non-silent core bystanders and were excluded by cleanOnly.");
  if (!ranked.size) return fail("No matching PAM places the target in an editing window. Try HDR Donor Designer or Prime Editing.", true);

  // Defer full-length edited sequences until after deduplication and ranking.
  result.candidates = [...ranked.values()]
    .sort((a, b) => b.compositeScore - a.compositeScore || b.purityScore - a.purityScore)
    .slice(0, maxDesigns)
    .map((candidate) => {
      const pos = candidate.targetConstructPosition;
      const alt = transition(dna.sequence[pos])!.alt;
      return {
        ...candidate,
        editedConstructSequence: construct.sequence.slice(0, pos) + alt + construct.sequence.slice(pos + 1),
      };
    });
  result.feasible = result.candidates.length > 0;
  warnings.push("Scores are heuristic. Specificity covers only this construct. Edited sequences include only the target substitution.");
  return result;
}
