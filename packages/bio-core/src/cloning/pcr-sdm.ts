/**
 * In-silico PCR amplification simulator (circular templates & 5' tails) and
 * site-directed mutagenesis (SDM) primer designer supporting substitution,
 * insertion, deletion, and codon-aware amino-acid notation (e.g. `Y66H` on `eGFP`)
 * with both NEB Q5 back-to-back and QuikChange overlapping primer strategies.
 */

import { CODON_TABLES } from "@pstash/bio-data";
import type {
  CloningResult,
  JunctionPreview,
  MutagenesisOptions,
  PcrOptions,
  PrimerOrderEntry,
} from "../types/cloning";
import type {
  Construct,
  Feature,
  HistorySourceSpan,
  Primer,
} from "../types/construct";
import type { TargetOrganism } from "../types/crispr";
import type { ThermoParams } from "../types/thermo";
import { gcContent, reverseComplement } from "../sequence/iupac";
import { replaceRange, rotateOrigin, sliceCircular } from "../sequence/operations";
import {
  extractFeatureSequence,
  getGeneticCode,
  translateCodon,
  translateDna,
  translateFeature,
} from "../sequence/translation";
import { designPcrPrimers } from "../thermodynamics/primer-design";
import { analyzeSecondaryStructure } from "../thermodynamics/secondary-structure";
import { calculatePairTa, calculateTm, normalizeOligoSequence } from "../thermodynamics/tm";
import { generateBenchProtocol } from "../export/protocol";
import { createHistoryNode, mergeHistories, pickProvenanceColor } from "./history";
import {
  buildAssembledConstruct,
  buildPrimerOrderEntry,
  makeUniqueId,
  mod,
  remapFeaturesFromSpan,
} from "./utils";

export interface PrimerBindingSite {
  strand: 1 | -1;
  /** 0-indexed inclusive start of annealing region on template forward strand. */
  start: number;
  /** 0-indexed exclusive end of annealing region on template forward strand (may wrap if circular). */
  end: number;
  wrapsOrigin: boolean;
  annealingSequence: string;
  tailSequence: string;
  mismatches: number;
  tm: number;
  tmFull: number;
}

export interface SimulatePcrOptions {
  forwardPrimerName?: string;
  reversePrimerName?: string;
  thermo?: ThermoParams;
  productName?: string;
  /** Minimum 3' annealing length required to call a binding site (default: 12). */
  minAnnealingLength?: number;
  /** Maximum mismatches allowed outside the 3'-terminal 6 bases (default: 3). */
  maxMismatches?: number;
}

export interface PcrSimulationResult extends CloningResult {
  recommendedTa: number;
  forwardTm: number;
  reverseTm: number;
  ampliconLength: number;
  forwardBinding: PrimerBindingSite;
  reverseBinding: PrimerBindingSite;
}

export interface CodonChangeInfo {
  featureName: string;
  /** 1-indexed amino acid residue coordinate within the CDS. */
  residueNumber: number;
  refAa: string;
  altAa: string;
  refCodon: string;
  altCodon: string;
  notation: string;
  /** Requested notation if an offset alias (e.g. wtGFP Y66H -> eGFP Y67H) was resolved. */
  requestedNotation?: string;
}

export interface MutagenesisResult extends CloningResult {
  strategy: "q5_back_to_back" | "quikchange_overlapping";
  recommendedTa: number;
  forwardTm: number;
  reverseTm: number;
  mutationSummary: string;
  codonChange?: CodonChangeInfo;
}

/**
 * Locate the best binding site of a primer (5' -> 3', potentially carrying a non-annealing 5' tail)
 * on a circular or linear template on the specified strand.
 */
function findPrimerBindingSite(
  template: Construct,
  primerSeq: string,
  strand: 1 | -1,
  thermo: ThermoParams,
  minAnnealLen = 12,
  maxMismatches = 3,
): PrimerBindingSite | undefined {
  const seq = template.sequence.toUpperCase();
  const n = seq.length;
  const cleanPrimer = normalizeOligoSequence(primerSeq);
  const pLen = cleanPrimer.length;
  if (n === 0 || pLen === 0) return undefined;

  const effectiveMin = Math.min(minAnnealLen, pLen);
  const searchSeq =
    template.topology === "circular"
      ? seq + seq.slice(0, Math.min(n, pLen))
      : seq;
  const maxStart = template.topology === "circular" ? n : n;

  // Stage 1: Exact 3' suffix match (longest exact annealing suffix)
  let exactHit: PrimerBindingSite | undefined;
  for (let len = Math.min(pLen, n); len >= effectiveMin; len--) {
    const suffix = cleanPrimer.slice(pLen - len);
    const targetPattern = strand === 1 ? suffix : reverseComplement(suffix, false);
    const limit = template.topology === "circular" ? n : n - len + 1;
    const idx = searchSeq.indexOf(targetPattern);
    if (idx !== -1 && idx < limit) {
      const wrapsOrigin = template.topology === "circular" && idx + len > n;
      const end = wrapsOrigin ? mod(idx + len, n) : idx + len;
      const tail = cleanPrimer.slice(0, pLen - len);
      const tmRes = calculateTm(suffix, thermo);
      const tmFullRes = tail ? calculateTm(cleanPrimer, thermo) : tmRes;
      exactHit = {
        strand,
        start: idx,
        end,
        wrapsOrigin,
        annealingSequence: suffix,
        tailSequence: tail,
        mismatches: 0,
        tm: tmRes.tm,
        tmFull: tmFullRes.tm,
      };
      break;
    }
  }

  // Fast path: full-length exact match or mismatch search disabled
  if (exactHit && (exactHit.annealingSequence.length === pLen || maxMismatches <= 0)) {
    return exactHit;
  }

  // Stage 2: Allow up to maxMismatches away from the critical 3'-terminal 6 bp and
  // compare against Stage 1 exact suffix so a primer with internal mismatch(es) is not
  // truncated into a short exact suffix + fake 5' tail.
  if (maxMismatches > 0) {
    const strict3Len = Math.min(6, effectiveMin);
    const minStage2Len = exactHit
      ? Math.max(effectiveMin, exactHit.annealingSequence.length + 4)
      : effectiveMin;
    let best: PrimerBindingSite | undefined;

    for (let len = Math.min(pLen, n); len >= minStage2Len; len--) {
      const suffix = cleanPrimer.slice(pLen - len);
      const targetPattern = strand === 1 ? suffix : reverseComplement(suffix, false);
      const limit = template.topology === "circular" ? maxStart : n - len + 1;

      for (let i = 0; i < limit; i++) {
        let mm = 0;
        let blocked = false;
        for (let k = 0; k < len; k++) {
          if (searchSeq[i + k] !== targetPattern[k]) {
            const inStrict3 = strand === 1 ? k >= len - strict3Len : k < strict3Len;
            const atFivePrimeEdge = strand === 1 ? k === 0 : k === len - 1;
            if (inStrict3 || atFivePrimeEdge) {
              blocked = true;
              break;
            }
            mm++;
            if (mm > maxMismatches) break;
          }
        }
        if (!blocked && mm > 0 && mm <= maxMismatches) {
          const wrapsOrigin = template.topology === "circular" && i + len > n;
          const end = wrapsOrigin ? mod(i + len, n) : i + len;
          const tail = cleanPrimer.slice(0, pLen - len);
          const tmRes = calculateTm(suffix, thermo);
          const tmFullRes = tail ? calculateTm(cleanPrimer, thermo) : tmRes;
          const cand: PrimerBindingSite = {
            strand,
            start: i,
            end,
            wrapsOrigin,
            annealingSequence: suffix,
            tailSequence: tail,
            mismatches: mm,
            tm: tmRes.tm,
            tmFull: tmFullRes.tm,
          };
          if (
            !best ||
            cand.annealingSequence.length - cand.mismatches * 4 >
              best.annealingSequence.length - best.mismatches * 4 ||
            (cand.annealingSequence.length - cand.mismatches * 4 ===
              best.annealingSequence.length - best.mismatches * 4 &&
              cand.mismatches < best.mismatches)
          ) {
            best = cand;
          }
        }
      }
      if (best) break;
    }

    if (best) {
      if (!exactHit) return best;
      const extraBases = best.annealingSequence.length - exactHit.annealingSequence.length;
      const extraMatches = extraBases - best.mismatches;
      const identity =
        (best.annealingSequence.length - best.mismatches) / best.annealingSequence.length;
      const minRequiredExtraMatches =
        best.tailSequence.length === 0 ? best.mismatches * 3 : best.mismatches * 4;
      if (
        extraBases >= Math.max(4, best.mismatches * 4) &&
        extraMatches >= minRequiredExtraMatches &&
        identity >= 0.85
      ) {
        return best;
      }
    }
  }

  return exactHit;
}

/**
 * Simulate PCR amplification of a circular or linear template construct with explicit
 * forward/reverse primers (including 5' non-annealing tails) OR auto-designed primers
 * from `PcrOptions` (`targetStart`/`targetEnd`).
 */
export function simulatePcr(
  template: Construct,
  fwdPrimer: string,
  revPrimer: string,
  options?: SimulatePcrOptions,
): PcrSimulationResult;
export function simulatePcr(options: PcrOptions): PcrSimulationResult;
export function simulatePcr(
  templateOrOptions: Construct | PcrOptions,
  maybeFwd?: string,
  maybeRev?: string,
  maybeOptions?: SimulatePcrOptions,
): PcrSimulationResult {
  let template: Construct;
  let fwdSeq: string;
  let revSeq: string;
  let opts: SimulatePcrOptions;

  if (typeof maybeFwd === "string" && typeof maybeRev === "string") {
    template = templateOrOptions as Construct;
    fwdSeq = maybeFwd;
    revSeq = maybeRev;
    opts = maybeOptions ?? {};
  } else {
    const pcrOpts = templateOrOptions as PcrOptions;
    template = pcrOpts.template;
    opts = {
      thermo: pcrOpts.thermo,
      productName: pcrOpts.productName,
    };

    if (pcrOpts.forwardPrimer && pcrOpts.reversePrimer) {
      fwdSeq = pcrOpts.forwardPrimer;
      revSeq = pcrOpts.reversePrimer;
    } else if (pcrOpts.targetStart !== undefined && pcrOpts.targetEnd !== undefined) {
      const designed = designPcrPrimers(template, pcrOpts.targetStart, pcrOpts.targetEnd, {
        forwardTail: pcrOpts.forwardTail,
        reverseTail: pcrOpts.reverseTail,
        thermo: pcrOpts.thermo,
        maxPairs: 1,
      });
      if (designed.length === 0) {
        throw new Error(
          `Could not auto-design PCR primers for target [${pcrOpts.targetStart}, ${pcrOpts.targetEnd}).`,
        );
      }
      fwdSeq = designed[0].forward.sequence;
      revSeq = designed[0].reverse.sequence;
      opts.forwardPrimerName = designed[0].forward.name;
      opts.reversePrimerName = designed[0].reverse.name;
    } else {
      throw new Error(
        "simulatePcr requires either (forwardPrimer, reversePrimer) or (targetStart, targetEnd).",
      );
    }
  }

  const thermo: ThermoParams = {
    polymerase: "q5",
    ...opts.thermo,
  };
  const warnings: string[] = [];
  const cleanFwd = normalizeOligoSequence(fwdSeq);
  const cleanRev = normalizeOligoSequence(revSeq);

  const minAnnealLen = opts.minAnnealingLength ?? 12;
  const maxMismatches = opts.maxMismatches ?? 3;

  const directFwdBind = findPrimerBindingSite(
    template,
    cleanFwd,
    1,
    thermo,
    minAnnealLen,
    maxMismatches,
  );
  const directRevBind = findPrimerBindingSite(
    template,
    cleanRev,
    -1,
    thermo,
    minAnnealLen,
    maxMismatches,
  );

  let invertedPair = false;
  let plusBind: PrimerBindingSite;
  let minusBind: PrimerBindingSite;
  let plusSeq: string;
  let minusSeq: string;

  if (directFwdBind && directRevBind) {
    plusBind = directFwdBind;
    minusBind = directRevBind;
    plusSeq = cleanFwd;
    minusSeq = cleanRev;
  } else {
    // Auto-pair reverseComplement: true cloning primers (fwd binds -1, rev binds +1)
    const swappedFwdOnMinus = findPrimerBindingSite(
      template,
      cleanFwd,
      -1,
      thermo,
      minAnnealLen,
      maxMismatches,
    );
    const swappedRevOnPlus = findPrimerBindingSite(
      template,
      cleanRev,
      1,
      thermo,
      minAnnealLen,
      maxMismatches,
    );
    if (swappedFwdOnMinus && swappedRevOnPlus) {
      invertedPair = true;
      plusBind = swappedRevOnPlus;
      minusBind = swappedFwdOnMinus;
      plusSeq = cleanRev;
      minusSeq = cleanFwd;
    } else if (!directFwdBind) {
      throw new Error(`Forward primer "${cleanFwd}" does not bind on template "${template.name}".`);
    } else {
      throw new Error(`Reverse primer "${cleanRev}" does not bind on template "${template.name}".`);
    }
  }

  const tplLen = template.sequence.length;
  const spanStart = plusBind.start;
  const spanEnd = minusBind.end;
  const plusAnnealLen = plusBind.annealingSequence.length;
  const minusAnnealLen = minusBind.annealingSequence.length;

  if (
    template.topology === "linear" &&
    (spanEnd <= spanStart ||
      plusBind.start > minusBind.start ||
      plusBind.end > minusBind.end)
  ) {
    throw new Error(
      `Forward primer (${plusBind.start}..${plusBind.end}) and reverse primer (${minusBind.start}..${minusBind.end}) are diverging on linear template "${template.name}".`,
    );
  }

  let wrapsOrigin = false;
  let fullCircleOverlap = false;
  let templateCore: string;
  if (template.topology === "circular") {
    const rawClockwiseSpan = mod(spanEnd - spanStart, tplLen);
    if (spanStart === spanEnd) {
      wrapsOrigin = true;
      templateCore =
        template.sequence.slice(spanStart) + template.sequence.slice(0, spanStart);
    } else if (rawClockwiseSpan < Math.max(plusAnnealLen, minusAnnealLen)) {
      // Overlapping diverging inverse PCR (e.g. fwd [105..125), rev [100..120)):
      // amplifies the full circular plasmid plus the overlapping region (~tplLen + overlap).
      wrapsOrigin = true;
      fullCircleOverlap = true;
      templateCore =
        spanStart < spanEnd
          ? template.sequence.slice(spanStart) + template.sequence.slice(0, spanEnd)
          : template.sequence.slice(spanStart) +
            template.sequence +
            template.sequence.slice(0, spanEnd);
    } else if (spanEnd < spanStart) {
      wrapsOrigin = true;
      templateCore = sliceCircular(template.sequence, spanStart, spanEnd, "circular");
    } else {
      wrapsOrigin = false;
      templateCore = template.sequence.slice(spanStart, spanEnd);
    }
  } else {
    templateCore = template.sequence.slice(spanStart, spanEnd);
  }

  // Replace primer-covered ends with the exact primer sequences (propagating any 5' tails or point mutations,
  // including overlapping forward/reverse primer pairs such as short amplicons or QuikChange mutagenesis!)
  const minusEndTopStrand = reverseComplement(minusSeq, false);
  let templateAmpliconSeq: string;

  if (templateCore.length >= plusAnnealLen + minusAnnealLen) {
    const innerStart = plusAnnealLen;
    const innerEnd = templateCore.length - minusAnnealLen;
    const middle = templateCore.slice(innerStart, innerEnd);
    templateAmpliconSeq = plusSeq + middle + minusEndTopStrand;
  } else {
    // Overlapping annealing regions: construct core base-by-base so mutations encoded in either or both primers are preserved
    const coreLen = templateCore.length;
    const plusAnneal = plusBind.annealingSequence;
    const minusAnnealTop = reverseComplement(minusBind.annealingSequence, false);
    const minusStartInCore = coreLen - minusAnnealLen;
    const mergedChars = templateCore.split("");
    let conflictingOverlap = false;

    for (let i = 0; i < coreLen; i++) {
      const fBase = i < plusAnnealLen ? plusAnneal[i] : undefined;
      const rIdx = i - minusStartInCore;
      const rBase = rIdx >= 0 && rIdx < minusAnnealLen ? minusAnnealTop[rIdx] : undefined;

      if (fBase !== undefined && rBase !== undefined) {
        if (fBase === rBase) {
          mergedChars[i] = fBase;
        } else if (fBase !== templateCore[i] && rBase === templateCore[i]) {
          mergedChars[i] = fBase;
        } else if (rBase !== templateCore[i] && fBase === templateCore[i]) {
          mergedChars[i] = rBase;
        } else {
          mergedChars[i] = fBase;
          conflictingOverlap = true;
        }
      } else if (fBase !== undefined) {
        mergedChars[i] = fBase;
      } else if (rBase !== undefined) {
        mergedChars[i] = rBase;
      }
    }

    if (conflictingOverlap) {
      warnings.push(
        "Forward and reverse primers carry conflicting mismatches in their overlapping region; forward primer base retained.",
      );
    }
    templateAmpliconSeq =
      plusBind.tailSequence +
      mergedChars.join("") +
      reverseComplement(minusBind.tailSequence, false);
  }

  const ampliconSeq = invertedPair
    ? reverseComplement(templateAmpliconSeq, false)
    : templateAmpliconSeq;
  const fwdBind = invertedPair ? minusBind : plusBind;
  const revBind = invertedPair ? plusBind : minusBind;

  const pairTa = calculatePairTa(
    fwdBind.annealingSequence,
    revBind.annealingSequence,
    thermo,
  );
  warnings.push(...pairTa.warnings);

  if (fwdBind.mismatches > 0) {
    warnings.push(`Forward primer binds with ${fwdBind.mismatches} mismatch(es).`);
  }
  if (revBind.mismatches > 0) {
    warnings.push(`Reverse primer binds with ${revBind.mismatches} mismatch(es).`);
  }

  const tailOffset = fwdBind.tailSequence.length;
  let remappedFeatures: Feature[];
  if (fullCircleOverlap && tplLen > 0) {
    // Full-circle overlapping inverse PCR spans the complete rotated template [spanStart..spanStart+tplLen)
    // plus the primer overlap extension; rotateOrigin preserves all features cleanly without dropping the middle plasmid.
    const rotatedTpl = rotateOrigin(template, spanStart);
    const extraLen = Math.max(0, templateCore.length - tplLen);
    const fullCircleChildOffset = invertedPair ? tailOffset + extraLen : tailOffset;
    remappedFeatures = remapFeaturesFromSpan(
      rotatedTpl,
      0,
      tplLen,
      tplLen,
      false,
      invertedPair,
      fullCircleChildOffset,
      "pcr",
    );
  } else {
    remappedFeatures = remapFeaturesFromSpan(
      template,
      spanStart,
      spanEnd,
      templateCore.length,
      wrapsOrigin,
      invertedPair,
      tailOffset,
      "pcr",
    );
  }

  const fwdName = opts.forwardPrimerName ?? `${template.name}_PCR_F`;
  const revName = opts.reversePrimerName ?? `${template.name}_PCR_R`;

  const fwdPrimerObj: Primer = {
    id: makeUniqueId("primer-pcr-f"),
    name: fwdName,
    sequence: cleanFwd,
    start: tailOffset,
    end: tailOffset + fwdBind.annealingSequence.length,
    strand: 1,
    tailLength: fwdBind.tailSequence.length,
    tm: Number(fwdBind.tm.toFixed(1)),
    tmFull: Number(fwdBind.tmFull.toFixed(1)),
    gcPercent: Number(gcContent(cleanFwd).toFixed(1)),
    color: "#14B8A6",
  };

  const revPrimerObj: Primer = {
    id: makeUniqueId("primer-pcr-r"),
    name: revName,
    sequence: cleanRev,
    start: Math.max(0, ampliconSeq.length - revBind.tailSequence.length - revBind.annealingSequence.length),
    end: Math.max(0, ampliconSeq.length - revBind.tailSequence.length),
    strand: -1,
    tailLength: revBind.tailSequence.length,
    tm: Number(revBind.tm.toFixed(1)),
    tmFull: Number(revBind.tmFull.toFixed(1)),
    gcPercent: Number(gcContent(cleanRev).toFixed(1)),
    color: "#14B8A6",
  };

  const productId = makeUniqueId("construct-pcr");
  const productName = opts.productName ?? `${template.name}_amplicon`;

  const sourceSpans: HistorySourceSpan[] = [
    {
      parentId: template.id,
      parentName: template.name,
      parentStart: spanStart,
      parentEnd: spanEnd,
      childStart: tailOffset,
      childEnd: tailOffset + templateCore.length,
      ...(invertedPair ? { inverted: true } : {}),
      color: pickProvenanceColor(0),
    },
  ];

  const historyNode = createHistoryNode({
    operation: "pcr_amplification",
    summary: `PCR-amplified ${ampliconSeq.length} bp region [${spanStart + 1}..${spanEnd}] from ${template.name} (Ta = ${pairTa.recommendedTa.toFixed(1)}°C)`,
    parents: [template],
    primersUsed: [fwdName, revName],
    sourceSpans,
    parameters: {
      productId,
      ampliconLength: ampliconSeq.length,
      recommendedTa: pairTa.recommendedTa,
      polymerase: thermo.polymerase ?? "q5",
    },
  });

  const ampliconConstruct = buildAssembledConstruct({
    id: productId,
    name: productName,
    description: `Linear PCR amplicon (${ampliconSeq.length} bp) amplified from ${template.name}.`,
    topology: "linear",
    sequence: ampliconSeq,
    features: remappedFeatures,
    primers: [fwdPrimerObj, revPrimerObj],
    history: mergeHistories([template], historyNode),
    tags: ["pcr-amplicon"],
    methylation: { dam: false, dcm: false, cpg: false },
  });

  const primerOrders: PrimerOrderEntry[] = [
    buildPrimerOrderEntry(fwdPrimerObj, thermo),
    buildPrimerOrderEntry(revPrimerObj, thermo),
  ];

  const protocolMarkdown = generateBenchProtocol({
    kind: "pcr",
    productName,
    polymerase: thermo.polymerase ?? "q5",
    annealingTempC: pairTa.recommendedTa,
    ampliconLengthBp: ampliconSeq.length,
    primers: [
      { name: fwdName, sequence: cleanFwd, tm: fwdBind.tm },
      { name: revName, sequence: cleanRev, tm: revBind.tm },
    ],
    notes: warnings,
  });

  const junctions: JunctionPreview[] = [];
  if (fwdBind.tailSequence.length > 0) {
    junctions.push({
      index: 0,
      leftPartName: fwdName,
      rightPartName: template.name,
      position: tailOffset,
      junctionSequence: fwdBind.tailSequence,
      metricValue: Number(fwdBind.tm.toFixed(1)),
      metricLabel: "Fwd Annealing Tm (°C)",
      warnings: [],
    });
  }
  if (revBind.tailSequence.length > 0) {
    junctions.push({
      index: junctions.length,
      leftPartName: template.name,
      rightPartName: revName,
      position: ampliconSeq.length - revBind.tailSequence.length,
      junctionSequence: reverseComplement(revBind.tailSequence, false),
      metricValue: Number(revBind.tm.toFixed(1)),
      metricLabel: "Rev Annealing Tm (°C)",
      warnings: [],
    });
  }

  return {
    construct: ampliconConstruct,
    primers: [fwdPrimerObj, revPrimerObj],
    primerOrders,
    junctions,
    warnings,
    protocolMarkdown,
    recommendedTa: pairTa.recommendedTa,
    forwardTm: fwdBind.tm,
    reverseTm: revBind.tm,
    ampliconLength: ampliconSeq.length,
    forwardBinding: fwdBind,
    reverseBinding: revBind,
  };
}

function chooseOptimalMutantCodon(
  refCodon: string,
  targetAa: string,
  organism: TargetOrganism,
  tableId = 1,
): string {
  const code = getGeneticCode(tableId);
  const upperAa = targetAa.toUpperCase();
  const candidates: string[] = [];
  for (const [codon, aa] of Object.entries(code.codons)) {
    if (aa === upperAa) candidates.push(codon);
  }
  if (candidates.length === 0) {
    throw new Error(`Invalid target amino acid "${targetAa}" for genetic code table ${tableId}.`);
  }
  const table = CODON_TABLES[organism] ?? CODON_TABLES.ecoli;

  const hamming = (a: string, b: string): number => {
    let d = 0;
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) d++;
    }
    return d;
  };

  const sorted = [...candidates].sort((a, b) => {
    const da = hamming(refCodon, a);
    const db = hamming(refCodon, b);
    if (da !== db) return da - db; // Minimize nucleotide mismatches for highest SDM efficiency!
    const wa = table.entries[a]?.adaptiveness ?? 0;
    const wb = table.entries[b]?.adaptiveness ?? 0;
    return wb - wa;
  });

  return sorted[0];
}

const MUTAGENESIS_CODING_TYPES = new Set<Feature["type"]>([
  "CDS",
  "reporter",
  "resistance",
]);

function findFeatureByName(construct: Construct, name?: string): Feature {
  if (name) {
    const lower = name.trim().toLowerCase();
    const exactMatches = construct.features.filter(
      (f) => f.name.toLowerCase() === lower || f.label?.toLowerCase() === lower,
    );
    if (exactMatches.length > 0) {
      return (
        exactMatches.find((f) => MUTAGENESIS_CODING_TYPES.has(f.type)) ??
        exactMatches[0]
      );
    }
    const partialMatches = construct.features.filter(
      (f) => f.name.toLowerCase().includes(lower) || f.label?.toLowerCase().includes(lower),
    );
    if (partialMatches.length > 0) {
      return (
        partialMatches.find((f) => MUTAGENESIS_CODING_TYPES.has(f.type)) ??
        partialMatches[0]
      );
    }
    throw new Error(`Feature "${name}" not found on construct "${construct.name}".`);
  }
  const fallback = construct.features.find((f) => MUTAGENESIS_CODING_TYPES.has(f.type));
  if (!fallback) {
    throw new Error(`No CDS or reporter feature found on construct "${construct.name}".`);
  }
  return fallback;
}

function tuneAnnealingArm(
  seq: string,
  anchorPos: number,
  direction: "downstream" | "upstream",
  topology: Construct["topology"],
  targetTm: number,
  thermo: ThermoParams,
  minLen = 18,
  maxLen = 30,
): { annealingSeq: string; tm: number; length: number } {
  const n = seq.length;
  let bestSeq = "";
  let bestTm = 0;
  let bestScore = Infinity;

  for (let len = minLen; len <= Math.min(maxLen, n); len++) {
    let slice: string;
    if (direction === "downstream") {
      if (topology === "linear" && anchorPos + len > n) break;
      slice = sliceCircular(seq, anchorPos, anchorPos + len, topology);
    } else {
      if (topology === "linear" && anchorPos - len < 0) break;
      const start = topology === "circular" ? mod(anchorPos - len, n) : anchorPos - len;
      const topSlice = sliceCircular(seq, start, start + len, topology);
      slice = reverseComplement(topSlice, false);
    }

    const tmRes = calculateTm(slice, thermo);
    let score = Math.abs(tmRes.tm - targetTm) * 3.0;
    if (tmRes.hasGcClamp) score -= 2.0;
    if (tmRes.maxHomopolymer > 4) score += (tmRes.maxHomopolymer - 4) * 5;
    if (score < bestScore) {
      bestScore = score;
      bestSeq = slice;
      bestTm = tmRes.tm;
    }
  }

  if (!bestSeq) {
    const safeLen = Math.max(12, Math.min(minLen, n));
    if (direction === "downstream") {
      bestSeq = sliceCircular(seq, anchorPos, anchorPos + safeLen, topology);
    } else {
      const start = Math.max(0, anchorPos - safeLen);
      bestSeq = reverseComplement(seq.slice(start, anchorPos), false);
    }
    bestTm = calculateTm(bestSeq, thermo).tm;
  }

  return { annealingSeq: bestSeq, tm: bestTm, length: bestSeq.length };
}

/**
 * Design site-directed mutagenesis (SDM) primers and produce the mutated Construct.
 * Supports `substitution`, `insertion`, `deletion`, and `codon_change` (e.g. `Y66H` on `eGFP`),
 * using either NEB Q5 back-to-back (exponential) or QuikChange overlapping primer strategies.
 */
export function designMutagenesis(
  construct: Construct,
  options: Omit<MutagenesisOptions, "template">,
): MutagenesisResult;
export function designMutagenesis(options: MutagenesisOptions): MutagenesisResult;
export function designMutagenesis(
  constructOrOptions: Construct | MutagenesisOptions,
  maybeOptions?: Omit<MutagenesisOptions, "template">,
): MutagenesisResult {
  const opts: MutagenesisOptions =
    maybeOptions !== undefined
      ? { template: constructOrOptions as Construct, ...maybeOptions }
      : (constructOrOptions as MutagenesisOptions);

  const {
    template,
    mode,
    strategy = "q5_back_to_back",
    organism = "ecoli",
  } = opts;

  const thermo: ThermoParams = {
    polymerase: "q5",
    ...opts.thermo,
  };
  const warnings: string[] = [];
  const tplSeq = template.sequence.toUpperCase();
  const tplLen = tplSeq.length;

  if (template.moleculeType === "protein") {
    throw new Error(
      `Cannot design mutagenesis primers for protein construct "${template.name}".`,
    );
  }
  if (tplLen === 0) {
    throw new Error(`Template construct "${template.name}" has an empty sequence.`);
  }

  let editStart: number;
  let editEnd: number;
  let replacementSeq: string;
  let mutationSummary: string;
  let codonChange: CodonChangeInfo | undefined;
  let splitBaseEdits: Array<{ pos: number; altBase: string }> | undefined;

  if (mode === "codon_change") {
    if (!opts.aaMutation) {
      throw new Error("`aaMutation` (e.g. 'Y66H') is required for codon_change mutagenesis.");
    }
    const match = opts.aaMutation.trim().match(/^([A-Z*])?(\d+)([A-Z*])$/i);
    if (!match) {
      throw new Error(
        `Invalid amino acid mutation notation "${opts.aaMutation}". Expected format like "Y66H" or "Q88*".`,
      );
    }
    const requestedRefAa = match[1]?.toUpperCase();
    const requestedResidueNum = parseInt(match[2], 10);
    const targetAa = match[3].toUpperCase();

    const feature = findFeatureByName(template, opts.cdsFeatureName);
    const cdsDna = extractFeatureSequence(template, feature);
    const tableId = feature.translationTable ?? 1;
    const protein = translateDna(cdsDna, {
      table: tableId,
      includeStopSymbol: true,
      convertStartCodonToM: true,
    });

    let codonIdx = requestedResidueNum - 1;
    let resolvedOffsetNote: string | undefined;

    if (codonIdx < 0 || codonIdx >= protein.length) {
      throw new RangeError(
        `Residue ${requestedResidueNum} is out of bounds for "${feature.name}" (${protein.length} aa).`,
      );
    }

    if (requestedRefAa && protein[codonIdx] !== requestedRefAa) {
      // Handle canonical eGFP Val2 insertion convention (e.g. wtGFP Y66H -> eGFP codon 67 TAC->CAC)
      if (
        /gfp/i.test(feature.name) &&
        protein[1] === "V" &&
        codonIdx + 1 < protein.length &&
        protein[codonIdx + 1] === requestedRefAa
      ) {
        codonIdx = codonIdx + 1;
        resolvedOffsetNote = `Resolved wtGFP numbering ${opts.aaMutation} to eGFP residue ${codonIdx + 1} (${requestedRefAa}${codonIdx + 1}${targetAa}) accounting for N-terminal Val2 insertion.`;
        warnings.push(resolvedOffsetNote);
      } else {
        throw new Error(
          `Residue mismatch at position ${requestedResidueNum} of "${feature.name}": expected ${requestedRefAa}, found ${protein[codonIdx]} (codon ${cdsDna.slice(codonIdx * 3, codonIdx * 3 + 3)}).`,
        );
      }
    }

    const actualRefAa = protein[codonIdx];
    const refCodon = cdsDna.slice(codonIdx * 3, codonIdx * 3 + 3);
    if (actualRefAa === targetAa) {
      throw new Error(
        `No-op codon mutation: residue ${codonIdx + 1} of "${feature.name}" is already ${actualRefAa} (${refCodon}). Specify a different target amino acid.`,
      );
    }
    const altCodon = chooseOptimalMutantCodon(refCodon, targetAa, organism, tableId);

    // Map coding codon back to construct forward-strand coordinates
    const fwdCoords: number[] = [];
    for (const seg of feature.segments) {
      if (seg.start <= seg.end) {
        for (let i = seg.start; i < seg.end; i++) fwdCoords.push(i);
      } else if (template.topology === "circular") {
        for (let i = seg.start; i < tplLen; i++) fwdCoords.push(i);
        for (let i = 0; i < seg.end; i++) fwdCoords.push(i);
      }
    }
    if (feature.strand === -1) fwdCoords.reverse();

    const codonPositions = [
      fwdCoords[codonIdx * 3],
      fwdCoords[codonIdx * 3 + 1],
      fwdCoords[codonIdx * 3 + 2],
    ];
    if (codonPositions.some((p) => p === undefined)) {
      throw new RangeError(
        `Incomplete codon at residue ${codonIdx + 1} of "${feature.name}".`,
      );
    }

    // Forward-strand codon representation
    const altFwdCodon =
      feature.strand === -1 ? reverseComplement(altCodon, false) : altCodon;
    // Order codon positions in forward-strand 5'->3' order
    const orderedFwdPositions =
      feature.strand === -1
        ? [codonPositions[2], codonPositions[1], codonPositions[0]]
        : codonPositions;

    const refFwdCodon =
      tplSeq[orderedFwdPositions[0]] +
      tplSeq[orderedFwdPositions[1]] +
      tplSeq[orderedFwdPositions[2]];

    const changedBases: Array<{ pos: number; altBase: string }> = [];
    for (let k = 0; k < 3; k++) {
      if (refFwdCodon[k] !== altFwdCodon[k]) {
        changedBases.push({ pos: orderedFwdPositions[k], altBase: altFwdCodon[k] });
      }
    }

    const isContiguousLinear =
      orderedFwdPositions[1] === orderedFwdPositions[0] + 1 &&
      orderedFwdPositions[2] === orderedFwdPositions[1] + 1;
    const isContiguousCircular =
      template.topology === "circular" &&
      mod(orderedFwdPositions[0] + 1, tplLen) === orderedFwdPositions[1] &&
      mod(orderedFwdPositions[1] + 1, tplLen) === orderedFwdPositions[2];

    const changedSpanIsContiguousLinear =
      changedBases.length <= 1 ||
      changedBases.every((c, idx) => idx === 0 || c.pos === changedBases[idx - 1].pos + 1);
    const changedSpanIsContiguousCircular =
      template.topology === "circular" &&
      changedBases.length > 1 &&
      changedBases.every(
        (c, idx) => idx === 0 || mod(changedBases[idx - 1].pos + 1, tplLen) === c.pos,
      );

    if (isContiguousLinear || isContiguousCircular) {
      // Trim unchanged flanking bases inside the codon so Q5 primers minimize non-annealing mismatch length!
      let trimLeft = 0;
      while (trimLeft < 3 && refFwdCodon[trimLeft] === altFwdCodon[trimLeft]) {
        trimLeft++;
      }
      let trimRight = 0;
      while (
        trimRight < 3 - trimLeft &&
        refFwdCodon[2 - trimRight] === altFwdCodon[2 - trimRight]
      ) {
        trimRight++;
      }

      editStart = orderedFwdPositions[trimLeft];
      const lastChangedPos = orderedFwdPositions[2 - trimRight];
      editEnd =
        lastChangedPos + 1 === tplLen && isContiguousLinear
          ? tplLen
          : mod(lastChangedPos + 1, tplLen) || tplLen;
      if (!isContiguousLinear && editStart > lastChangedPos) {
        // Codon change itself wraps the circular origin (e.g. [tplLen - 1, 0])
        editEnd = mod(lastChangedPos + 1, tplLen);
      }
      replacementSeq = altFwdCodon.slice(trimLeft, 3 - trimRight);
    } else if (changedSpanIsContiguousLinear || changedSpanIsContiguousCircular) {
      // Codon spans an exon-exon splice junction, but all mutated base(s) reside contiguously on one exon!
      editStart = changedBases[0].pos;
      const lastChangedPos = changedBases[changedBases.length - 1].pos;
      editEnd =
        lastChangedPos + 1 === tplLen && changedSpanIsContiguousLinear
          ? tplLen
          : mod(lastChangedPos + 1, tplLen) || tplLen;
      if (!changedSpanIsContiguousLinear && editStart > lastChangedPos) {
        editEnd = mod(lastChangedPos + 1, tplLen);
      }
      replacementSeq = changedBases.map((c) => c.altBase).join("");
    } else {
      // Changed bases span both sides of an intron: apply per-position point edits without deleting the intron
      splitBaseEdits = changedBases;
      editStart = changedBases[0].pos;
      editEnd = editStart + 1;
      replacementSeq = changedBases[0].altBase;
      warnings.push(
        `Codon ${codonIdx + 1} of "${feature.name}" spans an exon-exon splice junction (${orderedFwdPositions.join(", ")}) with changes on both exons; mutated construct preserves the intron cleanly, but wet-lab mutagenesis requires separate oligo pairs or a cDNA template.`,
      );
    }

    const notation = `${actualRefAa}${codonIdx + 1}${targetAa}`;
    codonChange = {
      featureName: feature.name,
      residueNumber: codonIdx + 1,
      refAa: actualRefAa,
      altAa: targetAa,
      refCodon,
      altCodon,
      notation,
      ...(resolvedOffsetNote ? { requestedNotation: opts.aaMutation.toUpperCase() } : {}),
    };
    mutationSummary = `${feature.name} ${notation} (${refCodon} → ${altCodon})`;
  } else if (mode === "substitution") {
    if (opts.position === undefined || !opts.newSequence) {
      throw new Error("`position` and `newSequence` are required for substitution mutagenesis.");
    }
    if (
      !Number.isFinite(opts.position) ||
      !Number.isInteger(opts.position) ||
      opts.position < 0 ||
      opts.position >= tplLen
    ) {
      throw new RangeError(
        `Invalid mutagenesis position ${String(opts.position)}: must be an integer in [0, ${tplLen - 1}].`,
      );
    }
    const cleanNew = normalizeOligoSequence(opts.newSequence);
    if (cleanNew.length === 0) {
      throw new Error("`newSequence` must contain at least 1 valid nucleotide for substitution mutagenesis.");
    }
    const delLen = opts.length ?? cleanNew.length;
    if (
      !Number.isFinite(delLen) ||
      !Number.isInteger(delLen) ||
      delLen < 0 ||
      (template.topology === "linear" && opts.position + delLen > tplLen) ||
      delLen > tplLen
    ) {
      throw new RangeError(
        `Invalid substitution length ${String(delLen)} at position ${opts.position} for ${tplLen} bp template.`,
      );
    }
    editStart = opts.position;
    editEnd =
      template.topology === "circular" && opts.position + delLen > tplLen
        ? mod(opts.position + delLen, tplLen)
        : opts.position + delLen;
    replacementSeq = cleanNew;
    mutationSummary = `Substitution at ${editStart + 1}..${editEnd}: ${sliceCircular(tplSeq, editStart, editEnd, template.topology)} → ${cleanNew}`;
  } else if (mode === "insertion") {
    if (opts.position === undefined || !opts.newSequence) {
      throw new Error("`position` and `newSequence` are required for insertion mutagenesis.");
    }
    if (
      !Number.isFinite(opts.position) ||
      !Number.isInteger(opts.position) ||
      opts.position < 0 ||
      opts.position > tplLen
    ) {
      throw new RangeError(
        `Invalid mutagenesis position ${String(opts.position)}: must be an integer in [0, ${tplLen}].`,
      );
    }
    const cleanIns = normalizeOligoSequence(opts.newSequence);
    if (cleanIns.length === 0) {
      throw new Error("`newSequence` must contain at least 1 valid nucleotide for insertion mutagenesis.");
    }
    editStart = opts.position;
    editEnd = opts.position;
    replacementSeq = cleanIns;
    mutationSummary = `Insertion of ${cleanIns.length} bp (${cleanIns}) at position ${editStart + 1}`;
  } else {
    // deletion
    if (opts.position === undefined || opts.length === undefined) {
      throw new Error("`position` and positive `length` are required for deletion mutagenesis.");
    }
    if (
      !Number.isFinite(opts.position) ||
      !Number.isInteger(opts.position) ||
      opts.position < 0 ||
      opts.position >= tplLen
    ) {
      throw new RangeError(
        `Invalid mutagenesis position ${String(opts.position)}: must be an integer in [0, ${tplLen - 1}].`,
      );
    }
    if (
      !Number.isFinite(opts.length) ||
      !Number.isInteger(opts.length) ||
      opts.length <= 0 ||
      opts.length >= tplLen ||
      (template.topology === "linear" && opts.position + opts.length > tplLen)
    ) {
      throw new RangeError(
        `Invalid deletion length ${String(opts.length)} at position ${opts.position} for ${tplLen} bp template.`,
      );
    }
    editStart = opts.position;
    editEnd =
      template.topology === "circular" && opts.position + opts.length > tplLen
        ? mod(opts.position + opts.length, tplLen)
        : opts.position + opts.length;
    replacementSeq = "";
    mutationSummary = `Deletion of ${opts.length} bp at ${editStart + 1}..${editEnd}`;
  }

  // Whole-plasmid SDM (Q5 KLD / QuikChange) requires >=20 bp flanking sequence on linear templates to prevent 0-nt primers
  if (template.topology === "linear") {
    const MIN_LINEAR_FLANK = 20;
    if (editStart < MIN_LINEAR_FLANK || tplLen - editEnd < MIN_LINEAR_FLANK) {
      throw new RangeError(
        `Linear-template whole-plasmid SDM requires at least ${MIN_LINEAR_FLANK} bp of flanking sequence on both sides of the edit (edit at ${editStart + 1}..${editEnd} on ${tplLen} bp linear template).`,
      );
    }
    warnings.push(
      `Whole-plasmid SDM (${strategy === "q5_back_to_back" ? "Q5 KLD" : "QuikChange"}) normally requires a circular plasmid template; verify linear PCR strategy before ordering primers.`,
    );
  }

  // Apply mutation to template construct (applying per-position edits for split splice-junction codons)
  let mutatedBase: Construct;
  if (splitBaseEdits && splitBaseEdits.length > 0) {
    mutatedBase = template;
    for (const edit of splitBaseEdits) {
      mutatedBase = replaceRange(mutatedBase, edit.pos, edit.pos + 1, edit.altBase);
    }
  } else {
    mutatedBase = replaceRange(template, editStart, editEnd, replacementSeq);
  }

  // Verify amino acid mutation succeeded cleanly in codon_change mode
  if (codonChange) {
    const mutFeature = findFeatureByName(mutatedBase, codonChange.featureName);
    const mutTableId = mutFeature.translationTable ?? 1;
    const mutCds = extractFeatureSequence(mutatedBase, mutFeature);
    const mutCodon = mutCds.slice(
      (codonChange.residueNumber - 1) * 3,
      codonChange.residueNumber * 3,
    );
    const actualMutAa =
      codonChange.residueNumber === 1 && codonChange.altAa === "M"
        ? translateFeature(mutatedBase, mutFeature, {
            table: mutTableId,
            includeStopSymbol: true,
            convertStartCodonToM: true,
          })[0]
        : translateCodon(mutCodon, mutTableId);
    if (actualMutAa !== codonChange.altAa) {
      throw new Error(
        `Codon verification failed: expected ${codonChange.altAa} at residue ${codonChange.residueNumber}, got ${actualMutAa}.`,
      );
    }
  }

  // Design mutagenesis primers
  let fwdPrimerSeq: string;
  let revPrimerSeq: string;
  let fwdAnnealSeq: string;
  let revAnnealSeq: string;
  let fwdTailLen = 0;
  let revTailLen = 0;
  let fwdStartCoord: number;
  let fwdEndCoord: number;
  let revStartCoord: number;
  let revEndCoord: number;
  let recommendedTa: number;
  let fwdTmVal: number;
  let revTmVal: number;
  let fwdFullTmVal: number;
  let revFullTmVal: number;

  const mutLen = mutatedBase.sequence.length;
  const isWrapEdit =
    !splitBaseEdits && template.topology === "circular" && editStart > editEnd;
  const mutEditStart = isWrapEdit ? editStart - editEnd : editStart;
  const mutEditEnd = mutEditStart + replacementSeq.length;

  if (strategy === "q5_back_to_back") {
    // NEB Q5 Site-Directed Mutagenesis (non-overlapping exponential back-to-back primers)
    const targetTm = 63;

    let fwdTail = "";
    let revTail = "";
    if (mode === "insertion" && replacementSeq.length > 15) {
      const mid = Math.ceil(replacementSeq.length / 2);
      fwdTail = replacementSeq.slice(mid);
      revTail = reverseComplement(replacementSeq.slice(0, mid), false);
    } else {
      fwdTail = replacementSeq;
      revTail = "";
    }

    const fwdArm = tuneAnnealingArm(
      tplSeq,
      editEnd,
      "downstream",
      template.topology,
      targetTm,
      thermo,
      18,
      28,
    );
    const revArm = tuneAnnealingArm(
      tplSeq,
      editStart,
      "upstream",
      template.topology,
      targetTm,
      thermo,
      18,
      28,
    );

    fwdAnnealSeq = fwdArm.annealingSeq;
    revAnnealSeq = revArm.annealingSeq;
    fwdTailLen = fwdTail.length;
    revTailLen = revTail.length;
    fwdPrimerSeq = fwdTail + fwdAnnealSeq;
    revPrimerSeq = revTail + revAnnealSeq;

    fwdStartCoord =
      mutatedBase.topology === "circular" && mutLen > 0
        ? mod(mutEditEnd, mutLen)
        : mutEditEnd;
    fwdEndCoord = mod(fwdStartCoord + fwdAnnealSeq.length, mutLen) || mutLen;
    revEndCoord =
      mutatedBase.topology === "circular" && mutLen > 0
        ? mod(mutEditStart, mutLen) || mutLen
        : mutEditStart;
    revStartCoord =
      mutatedBase.topology === "circular"
        ? mod(mutEditStart - revAnnealSeq.length, mutLen)
        : Math.max(0, mutEditStart - revAnnealSeq.length);

    const pairTa = calculatePairTa(fwdAnnealSeq, revAnnealSeq, thermo);
    recommendedTa = pairTa.recommendedTa;
    fwdTmVal = fwdArm.tm;
    revTmVal = revArm.tm;
    fwdFullTmVal = calculateTm(fwdPrimerSeq, thermo).tm;
    revFullTmVal = calculateTm(revPrimerSeq, thermo).tm;
    warnings.push(...pairTa.warnings);
  } else {
    // QuikChange overlapping complementary primer pair centered on the mutation
    let bestFwd = "";
    let bestTm = 0;
    let bestFlank = 15;

    for (let flank = 12; flank <= 21; flank++) {
      const leftStart =
        template.topology === "circular"
          ? mod(editStart - flank, tplLen)
          : Math.max(0, editStart - flank);
      const leftSeq = sliceCircular(tplSeq, leftStart, editStart, template.topology);
      const rightSeq = sliceCircular(tplSeq, editEnd, editEnd + flank, template.topology);
      const candidate = leftSeq + replacementSeq + rightSeq;
      const tmRes = calculateTm(candidate, thermo);
      bestFwd = candidate;
      bestTm = tmRes.tm;
      bestFlank = flank;
      if (tmRes.tm >= 78 && candidate.length >= 25) {
        break;
      }
    }

    fwdPrimerSeq = bestFwd;
    revPrimerSeq = reverseComplement(bestFwd, false);
    fwdAnnealSeq = fwdPrimerSeq;
    revAnnealSeq = revPrimerSeq;
    fwdStartCoord =
      mutatedBase.topology === "circular"
        ? mod(mutEditStart - bestFlank, mutLen)
        : Math.max(0, mutEditStart - bestFlank);
    fwdEndCoord = mod(fwdStartCoord + fwdPrimerSeq.length, mutLen) || mutLen;
    revStartCoord = fwdStartCoord;
    revEndCoord = fwdEndCoord;

    fwdTmVal = bestTm;
    revTmVal = bestTm;
    fwdFullTmVal = bestTm;
    revFullTmVal = bestTm;
    recommendedTa = Math.min(68, Math.max(55, Number((bestTm - 5).toFixed(1))));

    if (bestTm < 75) {
      warnings.push(
        `QuikChange primer Tm (${bestTm.toFixed(1)}°C) is below the classic 78°C QuikChange guideline; consider Q5 back-to-back strategy.`,
      );
    }
  }

  // Secondary structure screening on designed primers
  const fwdSec = analyzeSecondaryStructure(fwdPrimerSeq, thermo);
  const revSec = analyzeSecondaryStructure(revPrimerSeq, thermo);
  if (fwdSec.hairpin.severity === "critical") {
    warnings.push(`Forward mutagenesis primer has strong hairpin (ΔG = ${fwdSec.hairpin.deltaG} kcal/mol).`);
  }
  if (revSec.hairpin.severity === "critical") {
    warnings.push(`Reverse mutagenesis primer has strong hairpin (ΔG = ${revSec.hairpin.deltaG} kcal/mol).`);
  }

  const labelTag = codonChange ? codonChange.notation : mode;
  const fwdName = `${template.name}_${labelTag}_SDM_F`;
  const revName = `${template.name}_${labelTag}_SDM_R`;

  const fwdPrimer: Primer = {
    id: makeUniqueId("primer-sdm-f"),
    name: fwdName,
    sequence: fwdPrimerSeq,
    start: fwdStartCoord,
    end: fwdEndCoord,
    strand: 1,
    tailLength: fwdTailLen,
    tm: Number(fwdTmVal.toFixed(1)),
    tmFull: Number(fwdFullTmVal.toFixed(1)),
    gcPercent: Number(gcContent(fwdPrimerSeq).toFixed(1)),
    color: "#EC4899",
    notes: `${strategy} forward SDM primer (${mutationSummary})`,
  };

  const revPrimer: Primer = {
    id: makeUniqueId("primer-sdm-r"),
    name: revName,
    sequence: revPrimerSeq,
    start: revStartCoord,
    end: revEndCoord,
    strand: -1,
    tailLength: revTailLen,
    tm: Number(revTmVal.toFixed(1)),
    tmFull: Number(revFullTmVal.toFixed(1)),
    gcPercent: Number(gcContent(revPrimerSeq).toFixed(1)),
    color: "#EC4899",
    notes: `${strategy} reverse SDM primer (${mutationSummary})`,
  };

  const productId = makeUniqueId("construct-sdm");
  const productName = opts.productName ?? `${template.name}_${labelTag}`;

  const historyNode = createHistoryNode({
    operation: "site_directed_mutagenesis",
    summary: `Site-directed mutagenesis (${strategy}): ${mutationSummary}`,
    parents: [template],
    primersUsed: [fwdName, revName],
    sourceSpans: [
      {
        parentId: template.id,
        parentName: template.name,
        parentStart: 0,
        parentEnd: tplLen,
        childStart: 0,
        childEnd: mutLen,
        color: pickProvenanceColor(0),
      },
    ],
    parameters: {
      productId,
      mode,
      strategy,
      editStart,
      editEnd,
      replacementSeq,
      recommendedTa,
      ...(codonChange ? { codonChange } : {}),
    },
  });

  const mutatedConstruct: Construct = {
    ...mutatedBase,
    id: productId,
    name: productName,
    description: `${template.name} mutated via ${strategy}: ${mutationSummary}.`,
    primers: [...mutatedBase.primers, fwdPrimer, revPrimer],
    history: mergeHistories([template], historyNode),
    metadata: {
      ...mutatedBase.metadata,
      updatedAt: new Date().toISOString(),
      tags: Array.from(new Set([...mutatedBase.metadata.tags, "sdm", labelTag])),
    },
  };

  const primerOrders: PrimerOrderEntry[] = [
    buildPrimerOrderEntry(fwdPrimer, thermo),
    buildPrimerOrderEntry(revPrimer, thermo),
  ];

  const junctions: JunctionPreview[] = [
    {
      index: 0,
      leftPartName: template.name,
      rightPartName: productName,
      position: editStart,
      junctionSequence: replacementSeq || "(deleted)",
      metricValue: Number(recommendedTa.toFixed(1)),
      metricLabel: "Recommended Ta (°C)",
      warnings: [],
    },
  ];

  const protocolMarkdown = generateBenchProtocol({
    kind: "mutagenesis",
    productName,
    polymerase: thermo.polymerase ?? "q5",
    annealingTempC: recommendedTa,
    ampliconLengthBp: mutLen,
    mutagenesisStrategy: strategy,
    primers: [
      { name: fwdName, sequence: fwdPrimerSeq, tm: fwdTmVal },
      { name: revName, sequence: revPrimerSeq, tm: revTmVal },
    ],
    notes: [mutationSummary, ...warnings],
  });

  return {
    construct: mutatedConstruct,
    primers: [fwdPrimer, revPrimer],
    primerOrders,
    junctions,
    warnings,
    protocolMarkdown,
    strategy,
    recommendedTa,
    forwardTm: fwdTmVal,
    reverseTm: revTmVal,
    mutationSummary,
    ...(codonChange ? { codonChange } : {}),
  };
}
