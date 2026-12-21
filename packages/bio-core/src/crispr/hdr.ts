/**
 * Wet-lab-accurate CRISPR HDR Donor Template Designer (`ssODN` & `dsDNA`).
 *
 * Capabilities:
 * - Supports nucleotide substitutions, codon-aware amino-acid mutations (e.g. `Y67H` / `Y66H` on `eGFP`),
 *   insertions (e.g. epitope/HiBiT tags), and precise deletions on linear and circular constructs
 * - Discovers Cas9/Cas12a/SpRY/xCas9 guides near the edit with exact circular-aware cut-to-edit distances
 * - Automatically designs silent PAM-disrupting (priority) or PAM-proximal seed-disrupting blocking
 *   mutations verified for 100% protein identity across ALL overlapping CDS features on both strands
 * - Builds Richardson et al. (2016) asymmetric ssODNs (36 nt PAM-distal / 91 nt PAM-proximal on
 *   non-target strand), symmetric ssODNs, and dsDNA homology-arm templates
 * - Detects diagnostic RFLP restriction site gain/loss around the edit locus using REBASE 6-cutters
 * - Designs flanking genotyping PCR primers and ~250 bp Sanger ICE / Amplicon NGS reference windows
 */

import {
  CAS_ENZYMES,
  CODON_TABLES,
  REBASE_ENZYMES,
  type CasEnzymeSpec,
  type RestrictionEnzyme,
} from "@pstash/bio-data";
import type { Construct, CrisprGuide, Feature } from "../types/construct";
import type {
  HdrArmSymmetry,
  HdrBlockingMutation,
  HdrCasEnzymeType,
  HdrDesignCandidate,
  HdrDesignOptions,
  HdrDesignResult,
  HdrDonorFormat,
  HdrDonorStrand,
  HdrGenotypingPrimerPair,
  HdrRflpChange,
  TargetOrganism,
} from "../types/crispr";
import { complement, iupacMatches, reverseComplement } from "../sequence/iupac";
import { deleteRange, insertSequence, replaceRange } from "../sequence/operations";
import { getGeneticCode, translateCodon, translateDna } from "../sequence/translation";
import {
  indexCodingFeatures,
  type IndexedCodingFeature,
} from "../alignment/variant-classifier";
import { designPcrPrimers } from "../thermodynamics/primer-design";
import {
  designCrisprGuides,
  type ExtendedCrisprCloningVector,
} from "./designer";

const DNA_BASES = ["A", "C", "G", "T"] as const;

const VALID_HDR_CAS_ENZYMES = new Set<HdrCasEnzymeType>([
  "SpCas9",
  "SaCas9",
  "Cas12a",
  "SpRY",
  "xCas9",
]);

const CODING_FEATURE_TYPES = new Set<Feature["type"]>([
  "CDS",
  "reporter",
  "resistance",
]);

/**
 * Deduplicated canonical 6-bp palindromic ACGT restriction enzymes from REBASE
 * (preferring common NEB/Thermo workhorse enzymes when isoschizomers share a site).
 */
const RFLP_ENZYMES: RestrictionEnzyme[] = (() => {
  const candidates = REBASE_ENZYMES.filter(
    (e) =>
      e.recognitionSeq.length === 6 &&
      e.isPalindromic &&
      /^[ACGT]{6}$/.test(e.recognitionSeq),
  );
  // Sort common enzymes first, preserving REBASE catalog ordering within each tier
  const ordered = [
    ...candidates.filter((e) => e.isCommon),
    ...candidates.filter((e) => !e.isCommon),
  ];
  const seenSites = new Set<string>();
  const deduped: RestrictionEnzyme[] = [];
  for (const enz of ordered) {
    if (seenSites.has(enz.recognitionSeq)) continue;
    seenSites.add(enz.recognitionSeq);
    deduped.push(enz);
  }
  return deduped;
})();

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Extract `len` consecutive bases starting at `start` (0-indexed), wrapping cleanly if `circular`.
 */
function sliceLen(
  seq: string,
  start: number,
  len: number,
  circular: boolean,
): string {
  const n = seq.length;
  if (len <= 0 || n === 0) return "";
  if (!circular) {
    const s = Math.max(0, Math.min(n, start));
    const e = Math.max(s, Math.min(n, start + len));
    return seq.slice(s, e);
  }
  const s = mod(start, n);
  let out = "";
  let remaining = len;
  let cursor = s;
  while (remaining > 0) {
    const chunk = Math.min(remaining, n - cursor);
    out += seq.slice(cursor, cursor + chunk);
    remaining -= chunk;
    cursor = 0;
  }
  return out;
}

/**
 * Signed shortest distance `(toPos - fromPos)` accounting for circular wrap-around.
 */
function circularSignedDelta(
  fromPos: number,
  toPos: number,
  seqLen: number,
  circular: boolean,
): number {
  if (!circular || seqLen === 0) return toPos - fromPos;
  let d = mod(toPos - fromPos, seqLen);
  if (d > seqLen / 2) d -= seqLen;
  return d;
}

/**
 * Shortest non-negative distance from `cutPosition` to the edit span `[editStart, editStart + refLen]`.
 */
function computeCutToEditDistance(
  cutPosition: number,
  editStart: number,
  refLen: number,
  seqLen: number,
  circular: boolean,
): number {
  if (refLen === 0) {
    return Math.abs(circularSignedDelta(editStart, cutPosition, seqLen, circular));
  }
  if (!circular) {
    const editEnd = editStart + refLen;
    if (cutPosition >= editStart && cutPosition <= editEnd) return 0;
    return cutPosition < editStart ? editStart - cutPosition : cutPosition - editEnd;
  }
  const rel = mod(cutPosition - editStart, seqLen);
  if (rel <= refLen) return 0;
  return Math.min(rel - refLen, seqLen - rel);
}

/**
 * Return true iff `wtPos` lies inside the replaced/deleted WT span `[editStart, editStart + refLen)`.
 */
function isPosInEditSpan(
  wtPos: number,
  editStart: number,
  refLen: number,
  seqLen: number,
  circular: boolean,
): boolean {
  if (refLen <= 0) return false;
  if (!circular) {
    return wtPos >= editStart && wtPos < editStart + refLen;
  }
  const rel = mod(wtPos - editStart, seqLen);
  return rel < refLen;
}

/**
 * Map a WT position strictly outside `[editStart, editStart + refLen)` to its exact 0-indexed
 * coordinate in `targetEditedConstruct` produced by `applyEditToConstruct`.
 */
function mapWtPosToEdited(
  wtPos: number,
  editStart: number,
  refLen: number,
  newLen: number,
  wtLen: number,
  circular: boolean,
): number | null {
  if (isPosInEditSpan(wtPos, editStart, refLen, wtLen, circular)) {
    return null;
  }
  if (circular && refLen > 0 && editStart + refLen > wtLen) {
    // Wrap-around replacement covering [editStart, wtLen) U [0, wrapEnd)
    // replaceRange produces: seq.slice(wrapEnd, editStart) + newSeq
    const wrapEnd = mod(editStart + refLen, wtLen);
    return wtPos - wrapEnd;
  }
  if (wtPos < editStart) {
    return wtPos;
  }
  return wtPos + (newLen - refLen);
}

/**
 * Apply the user's edit (`substitution` | `insertion` | `deletion`) to a Construct
 * and return the updated Construct alongside the edit coordinates in the edited sequence.
 */
function applyEditToConstruct(
  construct: Construct,
  editMode: HdrDesignOptions["editMode"],
  editStart: number,
  refLen: number,
  newSeq: string,
): {
  editedConstruct: Construct;
  editedEditStart: number;
  editedEditEnd: number;
} {
  const n = construct.sequence.length;
  const circular = construct.topology === "circular";

  if (editMode === "insertion" || refLen === 0) {
    const pos = circular ? (editStart === n ? n : mod(editStart, n)) : clamp(editStart, 0, n);
    const editedConstruct = insertSequence(construct, pos, newSeq);
    return {
      editedConstruct,
      editedEditStart: pos,
      editedEditEnd: pos + newSeq.length,
    };
  }

  const wrapsOrigin = circular && editStart + refLen > n;
  const rawEnd = wrapsOrigin ? mod(editStart + refLen, n) : editStart + refLen;

  if (editMode === "deletion" || newSeq.length === 0) {
    if (wrapsOrigin) {
      // replaceRange with "" gives exact deterministic layout: seq.slice(rawEnd, editStart)
      const editedConstruct = replaceRange(construct, editStart, rawEnd, "");
      const editedEditStart = editStart - rawEnd;
      return {
        editedConstruct,
        editedEditStart,
        editedEditEnd: editedEditStart,
      };
    }
    const editedConstruct = deleteRange(construct, editStart, rawEnd);
    return {
      editedConstruct,
      editedEditStart: editStart,
      editedEditEnd: editStart,
    };
  }

  const editedConstruct = replaceRange(construct, editStart, rawEnd, newSeq);
  if (wrapsOrigin) {
    const editedEditStart = editStart - rawEnd;
    return {
      editedConstruct,
      editedEditStart,
      editedEditEnd: editedEditStart + newSeq.length,
    };
  }
  return {
    editedConstruct,
    editedEditStart: editStart,
    editedEditEnd: editStart + newSeq.length,
  };
}

function chooseOptimalMutantCodon(
  refCodon: string,
  targetAa: string,
  organism: TargetOrganism,
  tableId: number,
): string | null {
  const code = getGeneticCode(tableId);
  const upperAa = targetAa.toUpperCase();
  const candidates: string[] = [];
  for (const [codon, aa] of Object.entries(code.codons)) {
    if (aa === upperAa) candidates.push(codon);
  }
  if (candidates.length === 0) return null;

  const table = CODON_TABLES[organism] ?? CODON_TABLES.human;
  const hamming = (a: string, b: string): number => {
    let d = 0;
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) d++;
    }
    return d;
  };

  candidates.sort((a, b) => {
    const da = hamming(refCodon, a);
    const db = hamming(refCodon, b);
    if (da !== db) return da - db;
    const wa = table.entries[a]?.adaptiveness ?? 0;
    const wb = table.entries[b]?.adaptiveness ?? 0;
    return wb - wa;
  });

  return candidates[0];
}

function findTargetCodingFeature(
  construct: Construct,
  codingFeatures: IndexedCodingFeature[],
  targetFeatureName?: string,
): IndexedCodingFeature | undefined {
  if (codingFeatures.length === 0) return undefined;

  if (targetFeatureName) {
    const query = targetFeatureName.trim().toLowerCase();
    const exact = codingFeatures.find(
      (cf) =>
        cf.feature.name.toLowerCase() === query ||
        cf.feature.label?.toLowerCase() === query,
    );
    if (exact) return exact;

    const partial = codingFeatures.find(
      (cf) =>
        cf.feature.name.toLowerCase().includes(query) ||
        cf.feature.label?.toLowerCase().includes(query),
    );
    if (partial) return partial;
    return undefined;
  }

  // Prefer explicit CDS / reporter / resistance feature in construct declaration order
  const firstAnnotated = construct.features.find((f) => CODING_FEATURE_TYPES.has(f.type));
  if (firstAnnotated) {
    const match = codingFeatures.find((cf) => cf.feature.id === firstAnnotated.id);
    if (match) return match;
  }
  return codingFeatures[0];
}

interface ResolvedEdit {
  editPosition: number;
  refLength: number;
  refSequence: string;
  newSequence: string;
  editSummary: string;
  warnings: string[];
}

function resolveRequestedEdit(
  construct: Construct,
  seq: string,
  options: HdrDesignOptions,
  organism: TargetOrganism,
): { edit?: ResolvedEdit; error?: string } {
  const n = seq.length;
  const circular = construct.topology === "circular";
  const warnings: string[] = [];

  if (options.editMode === "substitution" && options.aaMutation) {
    const rawMut = options.aaMutation.trim();
    const match = rawMut.match(/^([A-Z*])?(\d+)([A-Z*])$/i);
    if (!match) {
      return {
        error: `Invalid amino-acid mutation notation "${options.aaMutation}". Expected format like "Y67H", "G12D", or "Q184*".`,
      };
    }
    const requestedRefAa = match[1]?.toUpperCase();
    const requestedResidueNum = parseInt(match[2], 10);
    const targetAa = match[3].toUpperCase();

    const codingFeatures = indexCodingFeatures(construct);
    const targetCf = findTargetCodingFeature(
      construct,
      codingFeatures,
      options.targetFeatureName,
    );
    if (!targetCf) {
      return {
        error: options.targetFeatureName
          ? `Coding feature "${options.targetFeatureName}" was not found on construct "${construct.name}".`
          : `No coding feature (CDS/reporter/resistance) found on construct "${construct.name}" for amino-acid mutation "${rawMut}".`,
      };
    }

    const tableId = targetCf.translationTable;
    const protein = translateDna(targetCf.cdsSequence, {
      table: tableId,
      includeStopSymbol: true,
      convertStartCodonToM: true,
    });

    let codonIdx = requestedResidueNum - 1;
    if (codonIdx < 0 || codonIdx >= protein.length) {
      return {
        error: `Residue ${requestedResidueNum} is out of bounds for "${targetCf.feature.name}" (${protein.length} aa).`,
      };
    }

    let resolvedFromAlias = false;
    if (requestedRefAa && protein[codonIdx] !== requestedRefAa) {
      // Canonical wtGFP -> eGFP Val2 insertion offset convention (e.g. Y66H -> Y67H)
      if (
        /gfp/i.test(targetCf.feature.name) &&
        protein[1] === "V" &&
        codonIdx + 1 < protein.length &&
        protein[codonIdx + 1] === requestedRefAa
      ) {
        codonIdx += 1;
        resolvedFromAlias = true;
        warnings.push(
          `Resolved wtGFP numbering ${rawMut.toUpperCase()} to ${targetCf.feature.name} residue ${codonIdx + 1} (${requestedRefAa}${codonIdx + 1}${targetAa}) accounting for N-terminal Val2 insertion.`,
        );
      } else {
        return {
          error: `Residue mismatch at position ${requestedResidueNum} of "${targetCf.feature.name}": expected ${requestedRefAa}, found ${protein[codonIdx]} (codon ${targetCf.cdsSequence.slice(codonIdx * 3, codonIdx * 3 + 3)}).`,
        };
      }
    }

    const actualRefAa = protein[codonIdx];
    const refCodon = targetCf.cdsSequence.slice(codonIdx * 3, codonIdx * 3 + 3);
    if (actualRefAa === targetAa) {
      return {
        error: `No-op amino-acid mutation: residue ${codonIdx + 1} of "${targetCf.feature.name}" is already ${actualRefAa} (${refCodon}).`,
      };
    }

    const altCodon = chooseOptimalMutantCodon(refCodon, targetAa, organism, tableId);
    if (!altCodon) {
      return {
        error: `Invalid target amino acid "${targetAa}" for genetic code table ${tableId}.`,
      };
    }

    const codonPositions = [
      targetCf.cdsToConstruct[codonIdx * 3],
      targetCf.cdsToConstruct[codonIdx * 3 + 1],
      targetCf.cdsToConstruct[codonIdx * 3 + 2],
    ];
    if (codonPositions.some((p) => p === undefined)) {
      return {
        error: `Incomplete codon at residue ${codonIdx + 1} of "${targetCf.feature.name}".`,
      };
    }

    const isRev = targetCf.feature.strand === -1;
    const orderedFwdPositions = isRev
      ? [codonPositions[2], codonPositions[1], codonPositions[0]]
      : codonPositions;
    const altFwdCodon = isRev ? reverseComplement(altCodon, false) : altCodon;
    const refFwdCodon =
      seq[orderedFwdPositions[0]] +
      seq[orderedFwdPositions[1]] +
      seq[orderedFwdPositions[2]];

    const isContiguousLinear =
      orderedFwdPositions[1] === orderedFwdPositions[0] + 1 &&
      orderedFwdPositions[2] === orderedFwdPositions[1] + 1;
    const isContiguousCircular =
      circular &&
      mod(orderedFwdPositions[0] + 1, n) === orderedFwdPositions[1] &&
      mod(orderedFwdPositions[1] + 1, n) === orderedFwdPositions[2];

    if (!isContiguousLinear && !isContiguousCircular) {
      // Check if all mutated bases reside contiguously within one exon
      const changed: Array<{ pos: number; alt: string }> = [];
      for (let k = 0; k < 3; k++) {
        if (refFwdCodon[k] !== altFwdCodon[k]) {
          changed.push({ pos: orderedFwdPositions[k], alt: altFwdCodon[k] });
        }
      }
      const changedContiguous = changed.every(
        (c, idx) =>
          idx === 0 ||
          c.pos === changed[idx - 1].pos + 1 ||
          (circular && mod(changed[idx - 1].pos + 1, n) === c.pos),
      );
      if (!changedContiguous || changed.length === 0) {
        return {
          error: `Codon ${codonIdx + 1} of "${targetCf.feature.name}" spans an intron splice junction with non-contiguous mutations; specify nucleotide coordinates directly.`,
        };
      }
      const editPosition = changed[0].pos;
      const refLength = changed.length;
      const refSequence = sliceLen(seq, editPosition, refLength, circular);
      const newSequence = changed.map((c) => c.alt).join("");
      const notation = `${actualRefAa}${codonIdx + 1}${targetAa}`;
      const editSummary = resolvedFromAlias
        ? `${targetCf.feature.name} ${notation} (from ${rawMut.toUpperCase()}, ${refCodon}→${altCodon})`
        : `${targetCf.feature.name} ${notation} (${refCodon}→${altCodon})`;
      return {
        edit: { editPosition, refLength, refSequence, newSequence, editSummary, warnings },
      };
    }

    // Trim unchanged flanking bases inside the codon for minimal HDR edit span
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

    const editPosition = orderedFwdPositions[trimLeft];
    const refLength = 3 - trimLeft - trimRight;
    const refSequence = refFwdCodon.slice(trimLeft, 3 - trimRight);
    const newSequence = altFwdCodon.slice(trimLeft, 3 - trimRight);
    const notation = `${actualRefAa}${codonIdx + 1}${targetAa}`;
    const editSummary = resolvedFromAlias
      ? `${targetCf.feature.name} ${notation} (from ${rawMut.toUpperCase()}, ${refCodon}→${altCodon})`
      : `${targetCf.feature.name} ${notation} (${refCodon}→${altCodon})`;

    return {
      edit: { editPosition, refLength, refSequence, newSequence, editSummary, warnings },
    };
  }

  // Nucleotide-coordinate edit modes
  if (
    options.editPosition === undefined ||
    !Number.isFinite(options.editPosition) ||
    !Number.isInteger(options.editPosition)
  ) {
    return {
      error: `Valid integer \`editPosition\` is required for "${options.editMode}" HDR design.`,
    };
  }

  if (options.editMode === "insertion") {
    if (options.editPosition < 0 || options.editPosition > n) {
      return {
        error: `Insertion position ${options.editPosition} is out of bounds for ${n} bp construct.`,
      };
    }
    const cleanNew = (options.newSequence ?? "")
      .toUpperCase()
      .replace(/U/g, "T")
      .replace(/[^ACGT]/g, "");
    if (cleanNew.length === 0) {
      return {
        error: "`newSequence` must contain at least 1 valid DNA base (A/C/G/T) for insertion mode.",
      };
    }
    const editPosition = circular && options.editPosition === n ? 0 : options.editPosition;
    return {
      edit: {
        editPosition,
        refLength: 0,
        refSequence: "",
        newSequence: cleanNew,
        editSummary: `Insert ${cleanNew.length} bp at bp ${editPosition + 1}`,
        warnings,
      },
    };
  }

  if (options.editPosition < 0 || options.editPosition >= n) {
    return {
      error: `Edit position ${options.editPosition} is out of bounds for ${n} bp construct (expected 0..${n - 1}).`,
    };
  }

  if (options.editMode === "deletion") {
    const refLength = options.refLength ?? 1;
    if (!Number.isInteger(refLength) || refLength <= 0 || refLength >= n) {
      return {
        error: `Invalid deletion \`refLength\` (${String(refLength)}) for ${n} bp construct.`,
      };
    }
    if (!circular && options.editPosition + refLength > n) {
      return {
        error: `Linear deletion [${options.editPosition}, ${options.editPosition + refLength}) exceeds construct length ${n}.`,
      };
    }
    const refSequence = sliceLen(seq, options.editPosition, refLength, circular);
    return {
      edit: {
        editPosition: options.editPosition,
        refLength,
        refSequence,
        newSequence: "",
        editSummary: `Delete ${refLength} bp at bp ${options.editPosition + 1}`,
        warnings,
      },
    };
  }

  // Substitution (nucleotide)
  const cleanNew = (options.newSequence ?? "")
    .toUpperCase()
    .replace(/U/g, "T")
    .replace(/[^ACGT]/g, "");
  if (cleanNew.length === 0) {
    return {
      error: "`newSequence` (or `aaMutation`) is required for substitution HDR design.",
    };
  }
  const refLength = options.refLength ?? 1;
  if (!Number.isInteger(refLength) || refLength <= 0 || refLength > n) {
    return {
      error: `Invalid substitution \`refLength\` (${String(refLength)}) for ${n} bp construct.`,
    };
  }
  if (!circular && options.editPosition + refLength > n) {
    return {
      error: `Linear substitution [${options.editPosition}, ${options.editPosition + refLength}) exceeds construct length ${n}.`,
    };
  }
  const refSequence = sliceLen(seq, options.editPosition, refLength, circular);
  if (cleanNew === refSequence) {
    return {
      error: `No-op substitution: replacement sequence "${cleanNew}" is identical to reference at bp ${options.editPosition + 1}.`,
    };
  }
  return {
    edit: {
      editPosition: options.editPosition,
      refLength,
      refSequence,
      newSequence: cleanNew,
      editSummary: `Substitute ${refSequence}→${cleanNew} at bp ${options.editPosition + 1}`,
      warnings,
    },
  };
}

interface GuideGeometry {
  /** Construct positions of the PAM in 5'->3' PAM orientation. */
  pamPositions: number[];
  /** Construct positions of PAM-proximal seed bases (index 0 = 1 nt from PAM, up to 8 nt). */
  seedPositions: number[];
  /** Forward-strand boundary coordinate between spacer and PAM. */
  junctionPos: number;
  /** True if PAM lies on the forward-strand RIGHT of the spacer; false if on the LEFT. */
  pamOnFwdRight: boolean;
}

function getGuideGeometry(
  guide: CrisprGuide,
  spec: CasEnzymeSpec,
  seqLen: number,
  circular: boolean,
): GuideGeometry | null {
  const L = spec.spacerLength;
  const P = spec.pam.length;
  const s = guide.start;

  const norm = (pos: number): number | null => {
    if (circular) return mod(pos, seqLen);
    if (pos < 0 || pos >= seqLen) return null;
    return pos;
  };

  const pamPositions: number[] = [];
  const seedPositions: number[] = [];
  let junctionPos: number;
  let pamOnFwdRight: boolean;

  if (spec.pamSide === "3_prime") {
    if (guide.strand === 1) {
      // [spacer: s..s+L][PAM: s+L..s+L+P]
      pamOnFwdRight = true;
      junctionPos = circular ? mod(s + L, seqLen) : s + L;
      for (let i = 0; i < P; i++) {
        const p = norm(s + L + i);
        if (p === null) return null;
        pamPositions.push(p);
      }
      for (let d = 1; d <= Math.min(8, L); d++) {
        const p = norm(s + L - d);
        if (p === null) return null;
        seedPositions.push(p);
      }
    } else {
      // [RC(PAM): s-P..s][RC(spacer): s..s+L]
      pamOnFwdRight = false;
      junctionPos = s;
      for (let i = 0; i < P; i++) {
        const p = norm(s - 1 - i);
        if (p === null) return null;
        pamPositions.push(p);
      }
      for (let d = 1; d <= Math.min(8, L); d++) {
        const p = norm(s + (d - 1));
        if (p === null) return null;
        seedPositions.push(p);
      }
    }
  } else {
    // 5'-PAM (Cas12a)
    if (guide.strand === 1) {
      // [PAM: s-P..s][spacer: s..s+L]
      pamOnFwdRight = false;
      junctionPos = s;
      for (let i = 0; i < P; i++) {
        const p = norm(s - P + i);
        if (p === null) return null;
        pamPositions.push(p);
      }
      for (let d = 1; d <= Math.min(8, L); d++) {
        const p = norm(s + (d - 1));
        if (p === null) return null;
        seedPositions.push(p);
      }
    } else {
      // [RC(spacer): s..s+L][RC(PAM): s+L..s+L+P]
      pamOnFwdRight = true;
      junctionPos = circular ? mod(s + L, seqLen) : s + L;
      for (let i = 0; i < P; i++) {
        const p = norm(s + L + P - 1 - i);
        if (p === null) return null;
        pamPositions.push(p);
      }
      for (let d = 1; d <= Math.min(8, L); d++) {
        const p = norm(s + L - d);
        if (p === null) return null;
        seedPositions.push(p);
      }
    }
  }

  return { pamPositions, seedPositions, junctionPos, pamOnFwdRight };
}

/**
 * Evaluate the PAM and 6-nt proximal seed sequences on `targetEditedSeq` to check whether
 * the user's edit ALREADY disrupts PAM recognition or proximal seed pairing.
 */
function evaluateEditOnGuideSite(
  wtSeq: string,
  targetEditedSeq: string,
  guide: CrisprGuide,
  geom: GuideGeometry,
  spec: CasEnzymeSpec,
  editStart: number,
  refLen: number,
  newLen: number,
  editedEditStart: number,
  editedEditEnd: number,
  circular: boolean,
): {
  editDisruptsPam: boolean;
  editDisruptsSeed: boolean;
  editedPam: string;
} {
  const wtLen = wtSeq.length;
  const edLen = targetEditedSeq.length;
  const P = spec.pam.length;
  const seedCheckLen = Math.min(6, geom.seedPositions.length);

  // Build WT 6-nt seed in spacer orientation (closest-to-PAM first)
  let wtSeed6 = "";
  for (let i = 0; i < seedCheckLen; i++) {
    const b = wtSeq[geom.seedPositions[i]];
    wtSeed6 += guide.strand === -1 ? complement(b, false) : b;
  }

  // Helper to read P bases starting at `fwdStart` on targetEditedSeq, converting to guide-strand PAM orientation
  const readPamAt = (fwdStart: number): string => {
    const raw = sliceLen(targetEditedSeq, fwdStart, P, circular);
    if (raw.length < P) return raw;
    return guide.strand === -1 ? reverseComplement(raw, false) : raw;
  };

  // Helper to read `seedCheckLen` proximal seed bases from `fwdStart`, returning closest-to-PAM first in guide strand
  const readSeed6 = (fwdStart: number, pamOnRight: boolean): string => {
    const raw = sliceLen(targetEditedSeq, fwdStart, seedCheckLen, circular);
    if (raw.length < seedCheckLen) return raw;
    if (pamOnRight) {
      // Closest to PAM is the rightmost base of `raw`
      let out = "";
      for (let i = raw.length - 1; i >= 0; i--) {
        out += guide.strand === -1 ? complement(raw[i], false) : raw[i];
      }
      return out;
    }
    // Closest to PAM is the leftmost base of `raw`
    let out = "";
    for (let i = 0; i < raw.length; i++) {
      out += guide.strand === -1 ? complement(raw[i], false) : raw[i];
    }
    return out;
  };

  // Equal-length substitution fast path (no coordinate shifts!)
  if (refLen === newLen && !(circular && editStart + refLen > wtLen)) {
    let editedPam = "";
    for (let i = 0; i < P; i++) {
      const b = targetEditedSeq[geom.pamPositions[i]];
      editedPam += guide.strand === -1 ? complement(b, false) : b;
    }
    let editedSeed6 = "";
    for (let i = 0; i < seedCheckLen; i++) {
      const b = targetEditedSeq[geom.seedPositions[i]];
      editedSeed6 += guide.strand === -1 ? complement(b, false) : b;
    }
    return {
      editDisruptsPam: !iupacMatches(spec.pam, editedPam),
      editDisruptsSeed: editedSeed6 !== wtSeed6,
      editedPam,
    };
  }

  // General path (insertions, deletions, unequal substitutions, circular origin-wrapping edits)
  let editedPam = guide.pam;
  let editedSeed6 = wtSeed6;

  if (geom.pamOnFwdRight) {
    // Spacer is immediately LEFT of junctionPos; PAM is [junctionPos, junctionPos + P)
    const lastSpacerWtPos = circular
      ? mod(geom.junctionPos - 1, wtLen)
      : geom.junctionPos - 1;
    const mappedLastSpacer =
      lastSpacerWtPos >= 0 && lastSpacerWtPos < wtLen
        ? mapWtPosToEdited(lastSpacerWtPos, editStart, refLen, newLen, wtLen, circular)
        : null;

    if (mappedLastSpacer !== null) {
      const pamStartInEd = circular ? mod(mappedLastSpacer + 1, edLen) : mappedLastSpacer + 1;
      editedPam = readPamAt(pamStartInEd);
      const seedStartInEd = circular
        ? mod(mappedLastSpacer - seedCheckLen + 1, edLen)
        : mappedLastSpacer - seedCheckLen + 1;
      editedSeed6 = readSeed6(seedStartInEd, true);
    } else {
      // The spacer-PAM boundary itself was deleted or replaced by the edit!
      // Check if an intact PAM sits at editedEditEnd or editedEditStart
      const pamCand = readPamAt(editedEditStart);
      editedPam = pamCand;
      editedSeed6 = ""; // spacer boundary was altered directly
    }

    // Also handle insertion strictly inside the spacer-side seed or PAM when lastSpacer was unchanged
    if (refLen === 0 && newLen > 0) {
      // Check if insertion fell inside the PAM: junctionPos < editStart < junctionPos + P
      const relFromJunction = circular
        ? mod(editStart - geom.junctionPos, wtLen)
        : editStart - geom.junctionPos;
      if (relFromJunction > 0 && relFromJunction < P) {
        editedPam = readPamAt(
          mappedLastSpacer !== null
            ? circular
              ? mod(mappedLastSpacer + 1, edLen)
              : mappedLastSpacer + 1
            : editedEditStart,
        );
      }
      // Check if insertion fell inside proximal seed 1..6 (between junctionPos-6 and junctionPos)
      const relBeforeJunction = circular
        ? mod(geom.junctionPos - editStart, wtLen)
        : geom.junctionPos - editStart;
      if (relBeforeJunction > 0 && relBeforeJunction < seedCheckLen) {
        editedSeed6 = ""; // insertion splits proximal seed
      }
    }
  } else {
    // PAM is [junctionPos - P, junctionPos); spacer starts at junctionPos
    const firstSpacerWtPos = geom.junctionPos;
    const mappedFirstSpacer =
      firstSpacerWtPos >= 0 && firstSpacerWtPos < wtLen
        ? mapWtPosToEdited(firstSpacerWtPos, editStart, refLen, newLen, wtLen, circular)
        : null;

    if (mappedFirstSpacer !== null) {
      const pamStartInEd = circular
        ? mod(mappedFirstSpacer - P, edLen)
        : mappedFirstSpacer - P;
      editedPam = readPamAt(pamStartInEd);
      editedSeed6 = readSeed6(mappedFirstSpacer, false);
    } else {
      const pamStartInEd = circular ? mod(editedEditEnd - P, edLen) : editedEditEnd - P;
      editedPam = readPamAt(pamStartInEd);
      editedSeed6 = "";
    }

    if (refLen === 0 && newLen > 0) {
      const relBeforeJunction = circular
        ? mod(geom.junctionPos - editStart, wtLen)
        : geom.junctionPos - editStart;
      if (relBeforeJunction > 0 && relBeforeJunction < P) {
        editedPam = readPamAt(
          mappedFirstSpacer !== null
            ? circular
              ? mod(mappedFirstSpacer - P, edLen)
              : mappedFirstSpacer - P
            : editedEditStart,
        );
      }
      const relAfterJunction = circular
        ? mod(editStart - geom.junctionPos, wtLen)
        : editStart - geom.junctionPos;
      if (relAfterJunction > 0 && relAfterJunction < seedCheckLen) {
        editedSeed6 = "";
      }
    }
  }

  return {
    editDisruptsPam: editedPam.length !== P || !iupacMatches(spec.pam, editedPam),
    editDisruptsSeed: editedSeed6 !== wtSeed6,
    editedPam,
  };
}

function isValidStartCodon(codon: string, tableId: number): boolean {
  if (codon === "ATG") return true;
  if (tableId === 11) {
    return codon === "GTG" || codon === "TTG";
  }
  return false;
}

interface SilentCheckResult {
  allowed: boolean;
  isNonCoding: boolean;
  proteinIdentityVerified: boolean;
  codonChange?: string;
  adaptiveness: number;
}

/**
 * Verify that substituting `editedPos` to `altFwdBase` on `targetEditedConstruct` preserves
 * 100% amino-acid identity across ALL overlapping CDS features (and does not disrupt splice sites).
 */
function verifySilentBlockingSubstitution(
  editedPos: number,
  altFwdBase: string,
  editedCodingFeatures: IndexedCodingFeature[],
  targetProteins: Map<string, string>,
  organism: TargetOrganism,
): SilentCheckResult {
  const codonTable = CODON_TABLES[organism] ?? CODON_TABLES.human;
  let overlappedCoding = false;
  let primaryCodonChange: string | undefined;
  let minAdaptiveness = 1.0;

  for (const cf of editedCodingFeatures) {
    // Reject mutations hitting canonical GT-AG intronic splice donor/acceptor dinucleotides
    const spliceSites = (
      cf as IndexedCodingFeature & { spliceSites?: ReadonlySet<number> }
    ).spliceSites;
    if (spliceSites?.has(editedPos)) {
      return {
        allowed: false,
        isNonCoding: false,
        proteinIdentityVerified: false,
        adaptiveness: 0,
      };
    }

    const cdsIdx = cf.constructToCds.get(editedPos);
    if (cdsIdx === undefined) continue;

    overlappedCoding = true;
    const codonIdx = Math.floor(cdsIdx / 3);
    const codonOff = cdsIdx % 3;
    if (codonIdx * 3 + 3 > cf.cdsSequence.length) {
      // Partial trailing base beyond complete codons — safe
      continue;
    }

    const refCodon = cf.cdsSequence.slice(codonIdx * 3, codonIdx * 3 + 3);
    const altCodingBase =
      cf.feature.strand === -1 ? complement(altFwdBase, false) : altFwdBase;
    const mutCodon =
      refCodon.slice(0, codonOff) + altCodingBase + refCodon.slice(codonOff + 1);

    // Protect initiation codon integrity
    if (codonIdx === 0 && isValidStartCodon(refCodon, cf.translationTable)) {
      if (!isValidStartCodon(mutCodon, cf.translationTable)) {
        return {
          allowed: false,
          isNonCoding: false,
          proteinIdentityVerified: false,
          adaptiveness: 0,
        };
      }
    }

    const refAa = translateCodon(refCodon, cf.translationTable);
    const mutAa = translateCodon(mutCodon, cf.translationTable);
    if (mutAa !== refAa) {
      return {
        allowed: false,
        isNonCoding: false,
        proteinIdentityVerified: false,
        adaptiveness: 0,
      };
    }

    // Full-length CDS translation verification against target-edited protein
    const mutCds =
      cf.cdsSequence.slice(0, cdsIdx) + altCodingBase + cf.cdsSequence.slice(cdsIdx + 1);
    const mutProtein = translateDna(mutCds, {
      table: cf.translationTable,
      includeStopSymbol: true,
      convertStartCodonToM: true,
    });
    const expectedProtein = targetProteins.get(cf.feature.id);
    if (expectedProtein !== undefined && mutProtein !== expectedProtein) {
      return {
        allowed: false,
        isNonCoding: false,
        proteinIdentityVerified: false,
        adaptiveness: 0,
      };
    }

    const adapt = codonTable.entries[mutCodon]?.adaptiveness ?? 0.5;
    if (adapt < minAdaptiveness) minAdaptiveness = adapt;
    if (!primaryCodonChange) {
      primaryCodonChange = `${refCodon}->${mutCodon} (${refAa}->${refAa})`;
    }
  }

  return {
    allowed: true,
    isNonCoding: !overlappedCoding,
    proteinIdentityVerified: true,
    codonChange: primaryCodonChange,
    adaptiveness: overlappedCoding ? minAdaptiveness : 1.0,
  };
}

interface BlockingDesignOutcome {
  blockingMutation?: HdrBlockingMutation;
  /** Mapped position of extra blocking substitution on `targetEditedConstruct` (undefined if no extra sub). */
  blockEditedPos?: number;
  /** Forward-strand replacement base at `blockEditedPos`. */
  blockAltFwdBase?: string;
  /** Seed distance (1..8) if region === "seed" (used for scoring). */
  seedPos?: number;
  warning?: string;
}

/**
 * Design the optimal silent PAM or proximal-seed blocking mutation for a guide on `targetEditedConstruct`.
 */
function designBlockingMutation(ctx: {
  wtSeq: string;
  targetEditedSeq: string;
  guide: CrisprGuide;
  geom: GuideGeometry;
  spec: CasEnzymeSpec;
  editStart: number;
  refLen: number;
  newLen: number;
  refSequence: string;
  newSequence: string;
  editedEditStart: number;
  editedEditEnd: number;
  circular: boolean;
  editedCodingFeatures: IndexedCodingFeature[];
  targetProteins: Map<string, string>;
  organism: TargetOrganism;
  preventRecutting: boolean;
}): BlockingDesignOutcome {
  if (!ctx.preventRecutting) {
    return {};
  }

  const { wtSeq, targetEditedSeq, guide, geom, spec, editStart, refLen, newLen, circular } = ctx;
  const wtLen = wtSeq.length;

  const siteStatus = evaluateEditOnGuideSite(
    wtSeq,
    targetEditedSeq,
    guide,
    geom,
    spec,
    editStart,
    refLen,
    newLen,
    ctx.editedEditStart,
    ctx.editedEditEnd,
    circular,
  );

  // Priority 1: User's edit ALREADY disrupts the PAM motif -> no extra mutation needed!
  if (siteStatus.editDisruptsPam) {
    return {
      blockingMutation: {
        position: editStart,
        refBase: ctx.refSequence,
        altBase: ctx.newSequence,
        region: "edit_disrupts_pam",
        isSilent: true,
        proteinIdentityVerified: true,
        description: `Desired edit disrupts ${spec.id} PAM (${guide.pam}→${siteStatus.editedPam}); no additional blocking mutation needed.`,
      },
    };
  }

  // Priority 2: Search single-base silent substitutions in PAM critical positions
  interface CandidateBlock {
    wtPos: number;
    editedPos: number;
    refFwdBase: string;
    altFwdBase: string;
    candPam?: string;
    seedPos?: number;
    check: SilentCheckResult;
    rankScore: number;
  }

  const pamCandidates: CandidateBlock[] = [];
  const basePam = siteStatus.editedPam.length === spec.pam.length ? siteStatus.editedPam : guide.pam;

  for (let pamIdx = 0; pamIdx < geom.pamPositions.length; pamIdx++) {
    const wtPos = geom.pamPositions[pamIdx];
    const editedPos = mapWtPosToEdited(wtPos, editStart, refLen, newLen, wtLen, circular);
    if (editedPos === null) continue; // Never overwrite the user's edit span!
    const refFwdBase = targetEditedSeq[editedPos];
    if (!refFwdBase) continue;

    for (const altFwdBase of DNA_BASES) {
      if (altFwdBase === refFwdBase) continue;
      const altPamBase = guide.strand === -1 ? complement(altFwdBase, false) : altFwdBase;
      const candPam = basePam.slice(0, pamIdx) + altPamBase + basePam.slice(pamIdx + 1);
      // Must genuinely abolish the Cas enzyme's PAM motif
      if (iupacMatches(spec.pam, candPam)) continue;

      const check = verifySilentBlockingSubstitution(
        editedPos,
        altFwdBase,
        ctx.editedCodingFeatures,
        ctx.targetProteins,
        ctx.organism,
      );
      if (!check.allowed) continue;

      // Prefer non-NAG (SpCas9 has weak residual NAG cleavage), higher host adaptiveness, closer to edit
      const isWeakNag = spec.id === "SpCas9" && candPam.slice(1) === "AG";
      const distToEdit = Math.abs(circularSignedDelta(editStart, wtPos, wtLen, circular));
      const rankScore =
        (isWeakNag ? 0 : 10) +
        check.adaptiveness * 8 -
        distToEdit * 0.05;

      pamCandidates.push({
        wtPos,
        editedPos,
        refFwdBase,
        altFwdBase,
        candPam,
        check,
        rankScore,
      });
    }
  }

  if (pamCandidates.length > 0) {
    pamCandidates.sort((a, b) => b.rankScore - a.rankScore || a.wtPos - b.wtPos);
    const best = pamCandidates[0];
    const description = best.check.isNonCoding
      ? `Non-coding PAM-disrupting mutation at bp ${best.wtPos + 1} (${best.refFwdBase}→${best.altFwdBase}; PAM ${basePam}→${best.candPam})`
      : `Silent PAM-disrupting mutation at bp ${best.wtPos + 1} (${best.refFwdBase}→${best.altFwdBase}, ${best.check.codonChange}; PAM ${basePam}→${best.candPam})`;

    return {
      blockingMutation: {
        position: best.wtPos,
        refBase: best.refFwdBase,
        altBase: best.altFwdBase,
        region: "pam",
        isSilent: true,
        proteinIdentityVerified: best.check.proteinIdentityVerified,
        ...(best.check.codonChange ? { codonChange: best.check.codonChange } : {}),
        description,
      },
      blockEditedPos: best.editedPos,
      blockAltFwdBase: best.altFwdBase,
    };
  }

  // Priority 3: If no silent PAM block exists, check if the user's edit already disrupts proximal seed (1..6)
  if (siteStatus.editDisruptsSeed) {
    return {
      blockingMutation: {
        position: editStart,
        refBase: ctx.refSequence,
        altBase: ctx.newSequence,
        region: "edit_disrupts_seed",
        isSilent: true,
        proteinIdentityVerified: true,
        description: `Desired edit disrupts ${spec.id} PAM-proximal seed (positions 1–6); no silent PAM mutation available.`,
      },
    };
  }

  // Priority 4: Search single-base silent substitutions in PAM-proximal seed (positions 1..8, preferring 1..4)
  const seedCandidates: CandidateBlock[] = [];
  for (let i = 0; i < geom.seedPositions.length; i++) {
    const seedPos = i + 1; // 1-based distance from PAM
    const wtPos = geom.seedPositions[i];
    const editedPos = mapWtPosToEdited(wtPos, editStart, refLen, newLen, wtLen, circular);
    if (editedPos === null) continue;
    const refFwdBase = targetEditedSeq[editedPos];
    if (!refFwdBase) continue;

    for (const altFwdBase of DNA_BASES) {
      if (altFwdBase === refFwdBase) continue;
      const check = verifySilentBlockingSubstitution(
        editedPos,
        altFwdBase,
        ctx.editedCodingFeatures,
        ctx.targetProteins,
        ctx.organism,
      );
      if (!check.allowed) continue;

      const distToEdit = Math.abs(circularSignedDelta(editStart, wtPos, wtLen, circular));
      const proximityBonus = seedPos <= 4 ? 20 - seedPos * 2 : 10 - seedPos;
      const rankScore = proximityBonus + check.adaptiveness * 6 - distToEdit * 0.04;

      seedCandidates.push({
        wtPos,
        editedPos,
        refFwdBase,
        altFwdBase,
        seedPos,
        check,
        rankScore,
      });
    }
  }

  if (seedCandidates.length > 0) {
    seedCandidates.sort((a, b) => b.rankScore - a.rankScore || (a.seedPos ?? 9) - (b.seedPos ?? 9));
    const best = seedCandidates[0];
    const description = best.check.isNonCoding
      ? `Non-coding proximal-seed mutation at bp ${best.wtPos + 1} (seed pos ${best.seedPos}, ${best.refFwdBase}→${best.altFwdBase})`
      : `Silent proximal-seed mutation at bp ${best.wtPos + 1} (seed pos ${best.seedPos}, ${best.refFwdBase}→${best.altFwdBase}, ${best.check.codonChange})`;

    return {
      blockingMutation: {
        position: best.wtPos,
        refBase: best.refFwdBase,
        altBase: best.altFwdBase,
        region: "seed",
        isSilent: true,
        proteinIdentityVerified: best.check.proteinIdentityVerified,
        ...(best.check.codonChange ? { codonChange: best.check.codonChange } : {}),
        description,
      },
      blockEditedPos: best.editedPos,
      blockAltFwdBase: best.altFwdBase,
      seedPos: best.seedPos,
    };
  }

  // Priority 5: No silent PAM or seed mutation available
  const refB = wtSeq[editStart] ?? "";
  return {
    blockingMutation: {
      position: editStart,
      refBase: ctx.refSequence || refB,
      altBase: ctx.newSequence || refB,
      region: "none",
      isSilent: false,
      proteinIdentityVerified: true,
      description:
        "No silent PAM or proximal-seed blocking mutation available without altering overlapping CDS translation.",
    },
    warning:
      "No silent PAM or proximal-seed blocking mutation found — Cas9/Cas12a recutting of the edited allele may reduce HDR efficiency.",
  };
}

/**
 * Resolve donor strand and forward-strand homology arm lengths (before orientation flip).
 */
function resolveDonorGeometry(
  guide: CrisprGuide,
  spec: CasEnzymeSpec,
  donorFormat: HdrDonorFormat,
  armSymmetry: HdrArmSymmetry,
  requestedStrand: HdrDonorStrand,
  reqLeftArm?: number,
  reqRightArm?: number,
): {
  donorStrand: "sense" | "antisense";
  fwdLeftLen: number;
  fwdRightLen: number;
} {
  let donorStrand: "sense" | "antisense";
  if (requestedStrand === "sense" || requestedStrand === "antisense") {
    donorStrand = requestedStrand;
  } else if (donorFormat === "dsDNA") {
    donorStrand = "sense";
  } else {
    // ssODN "auto": Richardson 2016 non-target strand
    // 3'-PAM (SpCas9/SaCas9/SpRY/xCas9): same strand as spacer
    // 5'-PAM (Cas12a): opposite strand to spacer
    if (spec.pamSide === "3_prime") {
      donorStrand = guide.strand === 1 ? "sense" : "antisense";
    } else {
      donorStrand = guide.strand === 1 ? "antisense" : "sense";
    }
  }

  if (donorFormat === "dsDNA") {
    const left = clamp(Math.round(reqLeftArm ?? 300), 50, 1500);
    const right = clamp(Math.round(reqRightArm ?? 300), 50, 1500);
    return donorStrand === "sense"
      ? { donorStrand, fwdLeftLen: left, fwdRightLen: right }
      : { donorStrand, fwdLeftLen: right, fwdRightLen: left };
  }

  // ssODN
  if (armSymmetry === "asymmetric") {
    // Richardson et al. (2016) Nature Biotechnology: 36 nt PAM-distal, 91 nt PAM-proximal
    const pamOnFwdRight =
      (spec.pamSide === "3_prime" && guide.strand === 1) ||
      (spec.pamSide === "5_prime" && guide.strand === -1);
    const fwdLeftLen = pamOnFwdRight ? 36 : 91;
    const fwdRightLen = pamOnFwdRight ? 91 : 36;
    return { donorStrand, fwdLeftLen, fwdRightLen };
  }

  // Symmetric ssODN
  const left = clamp(Math.round(reqLeftArm ?? 60), 15, 250);
  const right = clamp(Math.round(reqRightArm ?? 60), 15, 250);
  return donorStrand === "sense"
    ? { donorStrand, fwdLeftLen: left, fwdRightLen: right }
    : { donorStrand, fwdLeftLen: right, fwdRightLen: left };
}

/**
 * Scan diagnostic 6-bp palindromic REBASE sites gained or lost near the edited locus.
 */
function detectRflpChanges(
  wtSeq: string,
  editedSeq: string,
  wtEditStart: number,
  wtRefLen: number,
  editedEditStart: number,
  editedEditEnd: number,
  circular: boolean,
  flankBp = 30,
): HdrRflpChange[] {
  const wtLen = wtSeq.length;
  const edLen = editedSeq.length;

  const leftFlank = circular
    ? Math.min(flankBp, Math.floor((Math.min(wtLen, edLen) - Math.max(wtRefLen, editedEditEnd - editedEditStart)) / 2))
    : Math.min(flankBp, wtEditStart, editedEditStart);
  const rightFlank = circular
    ? leftFlank
    : Math.min(flankBp, wtLen - (wtEditStart + wtRefLen), edLen - editedEditEnd);

  const safeLeft = Math.max(0, leftFlank);
  const safeRight = Math.max(0, rightFlank);

  const wtWinStart = circular ? mod(wtEditStart - safeLeft, wtLen) : wtEditStart - safeLeft;
  const wtWinLen = safeLeft + wtRefLen + safeRight;
  const wtWindow = sliceLen(wtSeq, wtWinStart, wtWinLen, circular);

  const edWinStart = circular ? mod(editedEditStart - safeLeft, edLen) : editedEditStart - safeLeft;
  const edWinLen = safeLeft + (editedEditEnd - editedEditStart) + safeRight;
  const edWindow = sliceLen(editedSeq, edWinStart, edWinLen, circular);

  const findOccurrences = (haystack: string, needle: string): number[] => {
    const idxs: number[] = [];
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, from);
      if (idx === -1) break;
      idxs.push(idx);
      from = idx + 1;
    }
    return idxs;
  };

  const changes: Array<HdrRflpChange & { isCommon: boolean; distFromCenter: number }> = [];
  const edCenter = safeLeft + Math.floor((editedEditEnd - editedEditStart) / 2);
  const wtCenter = safeLeft + Math.floor(wtRefLen / 2);

  for (const enz of RFLP_ENZYMES) {
    const site = enz.recognitionSeq;
    const wtHits = findOccurrences(wtWindow, site);
    const edHits = findOccurrences(edWindow, site);

    if (edHits.length > wtHits.length) {
      // Pick the gained occurrence closest to the edit center
      const unchangedLeft = new Set(wtHits.filter((p) => p + 6 <= safeLeft));
      const delta = edWindow.length - wtWindow.length;
      const unchangedRight = new Set(
        wtHits.filter((p) => p >= safeLeft + wtRefLen).map((p) => p + delta),
      );
      const gainedHits = edHits.filter((p) => !unchangedLeft.has(p) && !unchangedRight.has(p));
      const pick =
        (gainedHits.length > 0 ? gainedHits : edHits).sort(
          (a, b) => Math.abs(a - edCenter) - Math.abs(b - edCenter),
        )[0];
      const pos = circular ? mod(edWinStart + pick, edLen) : edWinStart + pick;
      changes.push({
        enzyme: enz.name,
        site,
        change: "gained",
        position: pos,
        isCommon: Boolean(enz.isCommon),
        distFromCenter: Math.abs(pick - edCenter),
      });
    } else if (edHits.length < wtHits.length) {
      const unchangedLeft = new Set(edHits.filter((p) => p + 6 <= safeLeft));
      const delta = edWindow.length - wtWindow.length;
      const unchangedRight = new Set(
        edHits.filter((p) => p >= safeLeft + (editedEditEnd - editedEditStart)).map((p) => p - delta),
      );
      const lostHits = wtHits.filter((p) => !unchangedLeft.has(p) && !unchangedRight.has(p));
      const pick =
        (lostHits.length > 0 ? lostHits : wtHits).sort(
          (a, b) => Math.abs(a - wtCenter) - Math.abs(b - wtCenter),
        )[0];
      const pos = circular ? mod(wtWinStart + pick, wtLen) : wtWinStart + pick;
      changes.push({
        enzyme: enz.name,
        site,
        change: "lost",
        position: pos,
        isCommon: Boolean(enz.isCommon),
        distFromCenter: Math.abs(pick - wtCenter),
      });
    }
  }

  changes.sort((a, b) => {
    if (a.isCommon !== b.isCommon) return a.isCommon ? -1 : 1;
    if (a.change !== b.change) return a.change === "gained" ? -1 : 1;
    return a.distFromCenter - b.distFromCenter;
  });

  return changes.slice(0, 6).map(({ enzyme, site, change, position }) => ({
    enzyme,
    site,
    change,
    position,
  }));
}

/**
 * Design flanking genotyping PCR primers spanning the HDR edit locus (outside ssODN homology arms
 * or junction-spanning for dsDNA) with safe fallback on short templates.
 */
function designHdrGenotypingPrimers(
  construct: Construct,
  wtEditStart: number,
  wtRefLen: number,
  deltaLen: number,
  donorFormat: HdrDonorFormat,
  fwdLeftArmLen: number,
  fwdRightArmLen: number,
  blockWtPos?: number,
): HdrGenotypingPrimerPair | undefined {
  const n = construct.sequence.length;
  const circular = construct.topology === "circular";
  if (n < 70) return undefined;

  // Compute minimum safe clearance from edit and any blocking mutation so primers bind unchanged DNA
  let leftClearance = 25;
  let rightClearance = 25;
  if (blockWtPos !== undefined) {
    const dLeft = circularSignedDelta(blockWtPos, wtEditStart, n, circular);
    const dRight = circularSignedDelta(wtEditStart + wtRefLen, blockWtPos, n, circular);
    if (dLeft > 0 && dLeft < n / 2) {
      leftClearance = Math.max(leftClearance, dLeft + 10);
    } else if (dRight >= 0 && dRight < n / 2) {
      rightClearance = Math.max(rightClearance, dRight + 10);
    }
  }

  const baseLeft =
    donorFormat === "ssODN"
      ? Math.max(fwdLeftArmLen + 25, leftClearance + 25, 110)
      : Math.max(leftClearance + 25, 140);
  const baseRight =
    donorFormat === "ssODN"
      ? Math.max(fwdRightArmLen + 25, rightClearance + 25, 110)
      : Math.max(rightClearance + 25, 140);

  const offsets = [0, 15, -15, 30, -30];
  let bestPair:
    | {
        pair: HdrGenotypingPrimerPair;
        score: number;
      }
    | undefined;

  for (const offset of offsets) {
    let desiredLeft = Math.max(leftClearance + 20, baseLeft + offset);
    let desiredRight = Math.max(rightClearance + 20, baseRight + offset);

    if (!circular) {
      desiredLeft = Math.min(desiredLeft, wtEditStart);
      desiredRight = Math.min(desiredRight, n - (wtEditStart + wtRefLen));
      if (desiredLeft < 20 || desiredRight < 20) continue;
    } else {
      const maxTotalFlank = n - wtRefLen - 10;
      if (maxTotalFlank < 40) return undefined;
      if (desiredLeft + desiredRight > maxTotalFlank) {
        const half = Math.floor(maxTotalFlank / 2);
        desiredLeft = Math.min(desiredLeft, half);
        desiredRight = Math.min(desiredRight, maxTotalFlank - desiredLeft);
      }
      if (desiredLeft < 20 || desiredRight < 20) continue;
    }

    const targetStart = circular
      ? mod(wtEditStart - desiredLeft, n)
      : wtEditStart - desiredLeft;
    const targetEnd = circular
      ? mod(wtEditStart + wtRefLen + desiredRight, n)
      : wtEditStart + wtRefLen + desiredRight;

    if (circular && targetStart === targetEnd) continue;

    try {
      const pairs = designPcrPrimers(construct, targetStart, targetEnd, {
        minLength: 18,
        maxLength: 26,
        minGcPercent: 35,
        maxGcPercent: 65,
        requireGcClamp: false,
        maxPairs: 1,
      });
      if (pairs.length === 0) continue;
      const top = pairs[0];
      // Ensure forward and reverse annealing regions do not overlap the edit or blocking site
      if (
        top.forward.annealingSequence.length >= desiredLeft - 2 ||
        top.reverse.annealingSequence.length >= desiredRight - 2
      ) {
        continue;
      }
      const hdrLen = top.ampliconLength + deltaLen;
      if (hdrLen <= 0) continue;

      const candidatePair: HdrGenotypingPrimerPair = {
        forward: top.forward.sequence,
        reverse: top.reverse.sequence,
        forwardTm: Number(top.forward.annealingTm.tm.toFixed(1)),
        reverseTm: Number(top.reverse.annealingTm.tm.toFixed(1)),
        wtAmpliconLength: top.ampliconLength,
        hdrAmpliconLength: hdrLen,
        forwardStart: top.forward.start,
        reverseEnd: top.reverse.end,
      };
      if (!bestPair || top.score > bestPair.score) {
        bestPair = { pair: candidatePair, score: top.score };
      }
      if (top.score >= 82) break;
    } catch {
      // Try next flanking offset safely
    }
  }

  return bestPair?.pair;
}

/**
 * Build ~250 bp edited amplicon window centered on the edit for Sanger ICE / Amplicon NGS QC.
 */
function buildHdrAmpliconWindow(
  editedSeq: string,
  editedEditStart: number,
  editedEditEnd: number,
  circular: boolean,
): string {
  const edLen = editedSeq.length;
  const coreLen = Math.max(0, editedEditEnd - editedEditStart);
  const targetWindowLen = Math.min(edLen, Math.max(250, coreLen + 160));
  const coreMid = Math.floor((editedEditStart + editedEditEnd) / 2);
  const half = Math.floor(targetWindowLen / 2);

  if (circular) {
    const winStart = mod(coreMid - half, edLen);
    return sliceLen(editedSeq, winStart, targetWindowLen, true);
  }
  const winStart = clamp(coreMid - half, 0, Math.max(0, edLen - targetWindowLen));
  return editedSeq.slice(winStart, winStart + targetWindowLen);
}

/**
 * Score an HDR candidate on a 0–100 composite scale.
 */
function scoreHdrCandidate(params: {
  cutToEditDistance: number;
  guide: CrisprGuide;
  blockingMutation?: HdrBlockingMutation;
  seedPos?: number;
  preventRecutting: boolean;
  donorFormat: HdrDonorFormat;
  donorLength: number;
}): number {
  const { cutToEditDistance: d, guide, blockingMutation, seedPos, preventRecutting } = params;

  // 1. Cut-to-edit distance (0-50 pts; Paquet 2016 exponential decay)
  const distFactor =
    d <= 3 ? 1.0 - d * 0.015 : Math.exp(-Math.pow((d - 2) / 16, 1.35));
  const distScore = distFactor * 50;

  // 2. Doench RS2 on-target efficiency (0-22 pts)
  const onTargetPts = (guide.onTargetScore / 100) * 22;

  // 3. Local specificity (0-13 pts)
  const specPts = (guide.specificityScore / 100) * 13;

  // 4. Silent recutting prevention bonus / unblocked penalty (up to +15 / -12)
  let blockPts = 8;
  if (preventRecutting) {
    switch (blockingMutation?.region) {
      case "edit_disrupts_pam":
        blockPts = 15;
        break;
      case "pam":
        blockPts = 13;
        break;
      case "edit_disrupts_seed":
        blockPts = 9;
        break;
      case "seed":
        blockPts = seedPos !== undefined && seedPos <= 4 ? 8 : 6;
        break;
      default:
        blockPts = -12;
        break;
    }
  }

  // 5. Practical oligo/guide penalties
  let penalty = 0;
  if (guide.hasPolyT) penalty += 6;
  if ((guide.selfComplementarityScore ?? 0) >= 36) penalty += 4;
  if (guide.gcPercent < 25 || guide.gcPercent > 75) penalty += 4;
  if (params.donorFormat === "ssODN" && params.donorLength > 200) penalty += 5;

  const raw = distScore + onTargetPts + specPts + blockPts - penalty;
  return Math.round(clamp(raw, 0, 100) * 10) / 10;
}

/**
 * Design ranked CRISPR HDR donor templates (`ssODN` or `dsDNA`) with automatic silent
 * PAM/proximal-seed blocking mutations, diagnostic RFLP changes, genotyping PCR primers,
 * and Sanger ICE / Amplicon NGS amplicon windows.
 */
export function designHdrDonors(
  construct: Construct,
  options: HdrDesignOptions,
): HdrDesignResult {
  const casEnzyme: HdrCasEnzymeType = options.casEnzyme ?? "SpCas9";
  const donorFormat: HdrDonorFormat = options.donorFormat ?? "ssODN";
  const armSymmetry: HdrArmSymmetry = options.armSymmetry ?? "asymmetric";
  const requestedStrand: HdrDonorStrand = options.donorStrand ?? "auto";
  const preventRecutting = options.preventRecutting ?? true;
  const organism: TargetOrganism = options.organism ?? "human";
  const maxCutDistance = Math.max(0, options.maxCutDistance ?? 35);
  const designGenotyping = options.designGenotypingPrimers ?? true;
  const maxDesigns = Math.max(1, options.maxDesigns ?? 8);

  const emptyResult = (warning: string, editPosition = options.editPosition ?? 0): HdrDesignResult => ({
    constructId: construct.id,
    editMode: options.editMode,
    editPosition,
    refSequence: "",
    newSequence: options.newSequence ?? "",
    editSummary: "",
    casEnzyme,
    donorFormat,
    designs: [],
    warnings: [warning],
  });

  // 1. Validate construct & enzyme
  if (construct.moleculeType !== "dsDNA" && construct.moleculeType !== "ssDNA") {
    return emptyResult(
      `CRISPR HDR donor design requires a DNA construct ("dsDNA" or "ssDNA"); received "${construct.moleculeType}".`,
    );
  }

  const seq = construct.sequence.toUpperCase().replace(/\s+/g, "").replace(/U/g, "T");
  const n = seq.length;
  if (n < 60) {
    return emptyResult(
      `Construct "${construct.name}" is too short (${n} bp; minimum 60 bp required for HDR donor design).`,
    );
  }
  if (!/^[ACGTRYSWKMBDHVN]+$/.test(seq)) {
    return emptyResult(
      `Construct "${construct.name}" contains invalid non-DNA characters.`,
    );
  }
  if (!VALID_HDR_CAS_ENZYMES.has(casEnzyme)) {
    return emptyResult(
      `Unsupported HDR Cas nuclease "${String(casEnzyme)}". Supported enzymes: SpCas9, SaCas9, Cas12a, SpRY, xCas9.`,
    );
  }

  const spec = CAS_ENZYMES[casEnzyme];
  const circular = construct.topology === "circular";
  const normalizedConstruct: Construct =
    seq === construct.sequence ? construct : { ...construct, sequence: seq };

  // 2. Resolve edit (nucleotide or codon-aware aaMutation)
  const resolved = resolveRequestedEdit(normalizedConstruct, seq, options, organism);
  if (resolved.error || !resolved.edit) {
    return emptyResult(resolved.error ?? "Failed to resolve HDR edit.");
  }

  const { editPosition, refLength, refSequence, newSequence, editSummary } = resolved.edit;
  const topWarnings = [...resolved.edit.warnings];

  // Build target-edited construct (before any silent blocking mutation) and index its CDS translations
  const {
    editedConstruct: targetEditedConstruct,
    editedEditStart,
    editedEditEnd,
  } = applyEditToConstruct(
    normalizedConstruct,
    options.editMode,
    editPosition,
    refLength,
    newSequence,
  );
  const targetEditedSeq = targetEditedConstruct.sequence.toUpperCase();
  const editedCodingFeatures = indexCodingFeatures(targetEditedConstruct);
  const targetProteins = new Map<string, string>();
  for (const cf of editedCodingFeatures) {
    targetProteins.set(
      cf.feature.id,
      translateDna(cf.cdsSequence, {
        table: cf.translationTable,
        includeStopSymbol: true,
        convertStartCodonToM: true,
      }),
    );
  }

  // 3. Scan candidate guides near the edit locus
  const scanMargin = maxCutDistance + spec.spacerLength + spec.pam.length + 15;
  let scanStart: number;
  let scanEnd: number;
  if (!circular) {
    scanStart = Math.max(0, editPosition - scanMargin);
    scanEnd = Math.min(n, editPosition + refLength + scanMargin);
  } else if (2 * scanMargin + refLength >= n) {
    scanStart = 0;
    scanEnd = n;
  } else {
    scanStart = mod(editPosition - scanMargin, n);
    scanEnd = mod(editPosition + refLength + scanMargin, n);
    if (scanStart === scanEnd) {
      scanStart = 0;
      scanEnd = n;
    }
  }

  const resolvedCloningVector: ExtendedCrisprCloningVector | undefined =
    options.cloningVector === "cas12a_default"
      ? "pY010_BsmBI"
      : options.cloningVector;

  const guideScan = designCrisprGuides(normalizedConstruct, {
    casEnzyme,
    targetStart: scanStart,
    targetEnd: scanEnd,
    minGcPercent: 15,
    maxGcPercent: 85,
    excludePolyT: false,
    includeBaseEditing: false,
    cloningVector: resolvedCloningVector,
    maxGuides: 300,
  });

  // 4. Filter by cutToEditDistance <= maxCutDistance and construct HDR candidates
  interface PendingCandidate {
    candidate: HdrDesignCandidate;
    fwdLeftArmLen: number;
    fwdRightArmLen: number;
    blockWtPos?: number;
  }

  const pending: PendingCandidate[] = [];
  const deltaLen = newSequence.length - refLength;

  for (const guide of guideScan.guides) {
    const cutToEditDistance = computeCutToEditDistance(
      guide.cutPosition,
      editPosition,
      refLength,
      n,
      circular,
    );
    if (cutToEditDistance > maxCutDistance) continue;

    const signedCutOffset = circularSignedDelta(editPosition, guide.cutPosition, n, circular);
    const geom = getGuideGeometry(guide, spec, n, circular);
    if (!geom) continue;

    const candidateWarnings: string[] = [];

    // 4a. Design silent PAM / proximal-seed blocking mutation
    const blocking = designBlockingMutation({
      wtSeq: seq,
      targetEditedSeq,
      guide,
      geom,
      spec,
      editStart: editPosition,
      refLen: refLength,
      newLen: newSequence.length,
      refSequence,
      newSequence,
      editedEditStart,
      editedEditEnd,
      circular,
      editedCodingFeatures,
      targetProteins,
      organism,
      preventRecutting,
    });
    if (blocking.warning) {
      candidateWarnings.push(blocking.warning);
    }

    // Apply blocking substitution (if any) to produce final edited construct sequence
    let finalEditedSeq = targetEditedSeq;
    if (blocking.blockEditedPos !== undefined && blocking.blockAltFwdBase) {
      finalEditedSeq =
        targetEditedSeq.slice(0, blocking.blockEditedPos) +
        blocking.blockAltFwdBase +
        targetEditedSeq.slice(blocking.blockEditedPos + 1);
    }
    const edLen = finalEditedSeq.length;
    const coreLen = editedEditEnd - editedEditStart;

    // 4b. Determine donor strand and homology arm lengths
    const donorGeom = resolveDonorGeometry(
      guide,
      spec,
      donorFormat,
      armSymmetry,
      requestedStrand,
      options.leftArmLength,
      options.rightArmLength,
    );
    let { fwdLeftLen, fwdRightLen } = donorGeom;

    // Ensure any extra blocking substitution is physically contained inside the donor arms with >=10 nt flank
    if (blocking.blockEditedPos !== undefined) {
      if (!circular) {
        if (blocking.blockEditedPos < editedEditStart) {
          const distBefore = editedEditStart - blocking.blockEditedPos;
          if (distBefore >= fwdLeftLen) fwdLeftLen = distBefore + 10;
        } else if (blocking.blockEditedPos >= editedEditEnd) {
          const distAfter = blocking.blockEditedPos - editedEditEnd;
          if (distAfter + 1 >= fwdRightLen) fwdRightLen = distAfter + 11;
        }
      } else {
        const distBeforeCore = mod(editedEditStart - blocking.blockEditedPos, edLen);
        const distAfterCore = mod(blocking.blockEditedPos - editedEditEnd, edLen);
        if (distBeforeCore > 0 && distBeforeCore <= edLen / 2 && distBeforeCore >= fwdLeftLen) {
          fwdLeftLen = distBeforeCore + 10;
        } else if (distAfterCore >= 0 && distAfterCore < edLen / 2 && distAfterCore + 1 >= fwdRightLen) {
          fwdRightLen = distAfterCore + 11;
        }
      }
    }

    // Clamp homology arm lengths safely to construct bounds
    if (!circular) {
      fwdLeftLen = Math.min(fwdLeftLen, editedEditStart);
      fwdRightLen = Math.min(fwdRightLen, edLen - editedEditEnd);
    } else {
      const maxFlank = Math.max(0, edLen - coreLen);
      if (fwdLeftLen + fwdRightLen > maxFlank) {
        const scale = maxFlank / (fwdLeftLen + fwdRightLen);
        fwdLeftLen = Math.floor(fwdLeftLen * scale);
        fwdRightLen = Math.max(0, maxFlank - fwdLeftLen);
      }
    }

    // Extract forward-strand left arm, edited core, right arm from finalEditedSeq
    const fwdLeftStart = circular
      ? mod(editedEditStart - fwdLeftLen, edLen)
      : editedEditStart - fwdLeftLen;
    const fwdLeft = sliceLen(finalEditedSeq, fwdLeftStart, fwdLeftLen, circular);
    const fwdCore = finalEditedSeq.slice(editedEditStart, editedEditEnd);
    const fwdRightStart = circular ? mod(editedEditEnd, edLen) : editedEditEnd;
    const fwdRight = sliceLen(finalEditedSeq, fwdRightStart, fwdRightLen, circular);

    // Orient into donor 5'->3' strand so donorSequence === leftArmSequence + insertedOrEditedCore + rightArmSequence
    const leftArmSequence =
      donorGeom.donorStrand === "sense" ? fwdLeft : reverseComplement(fwdRight, false);
    const insertedOrEditedCore =
      donorGeom.donorStrand === "sense" ? fwdCore : reverseComplement(fwdCore, false);
    const rightArmSequence =
      donorGeom.donorStrand === "sense" ? fwdRight : reverseComplement(fwdLeft, false);
    const donorSequence = leftArmSequence + insertedOrEditedCore + rightArmSequence;
    const donorLength = donorSequence.length;

    // Practical donor & guide warnings
    if (donorFormat === "ssODN" && donorLength > 200) {
      candidateWarnings.push(
        `Exceeds standard 200 nt IDT Ultramer ssODN limit (${donorLength} nt) — consider shorter arms or dsDNA gBlock/Twist fragment.`,
      );
    } else if (donorFormat === "dsDNA" && donorLength < 200) {
      candidateWarnings.push(
        `dsDNA donor (${donorLength} bp) is shorter than 200 bp — consider ssODN format or longer homology arms.`,
      );
    } else if (donorFormat === "dsDNA" && donorLength > 5000) {
      candidateWarnings.push(
        `dsDNA donor (${donorLength} bp) exceeds 5,000 bp — consider a plasmid HDR targeting vector.`,
      );
    }
    if (guide.hasPolyT) {
      candidateWarnings.push(
        "Guide spacer contains a Pol III TTTT termination tract (prefer RNP or synthetic sgRNA over U6 plasmid).",
      );
    }
    if (cutToEditDistance > 20) {
      candidateWarnings.push(
        `Cut-to-edit distance is ${cutToEditDistance} bp (>20 bp); HDR incorporation efficiency declines steeply with distance from the DSB.`,
      );
    }

    // 4c. Diagnostic RFLP gain/loss around edit (and any blocking mutation)
    let rflpFlank = 30;
    if (blocking.blockEditedPos !== undefined) {
      const bDist = Math.abs(
        circularSignedDelta(editPosition, blocking.blockingMutation!.position, n, circular),
      );
      if (bDist + 6 > rflpFlank) {
        rflpFlank = Math.min(60, bDist + 6);
      }
    }
    const rflpChanges = detectRflpChanges(
      seq,
      finalEditedSeq,
      editPosition,
      refLength,
      editedEditStart,
      editedEditEnd,
      circular,
      rflpFlank,
    );

    // 4d. ~250 bp edited amplicon window for Sanger ICE / Amplicon NGS QC
    const hdrAmpliconWindow = buildHdrAmpliconWindow(
      finalEditedSeq,
      editedEditStart,
      editedEditEnd,
      circular,
    );

    // 4e. Composite HDR score
    const score = scoreHdrCandidate({
      cutToEditDistance,
      guide,
      blockingMutation: blocking.blockingMutation,
      seedPos: blocking.seedPos,
      preventRecutting,
      donorFormat,
      donorLength,
    });

    const candidate: HdrDesignCandidate = {
      id: `hdr-${casEnzyme.toLowerCase()}-${guide.start}-${guide.strand === 1 ? "fwd" : "rev"}`,
      guide,
      cutToEditDistance,
      signedCutOffset,
      donorFormat,
      donorStrand: donorGeom.donorStrand,
      donorSequence,
      donorLength,
      leftArmLength: leftArmSequence.length,
      rightArmLength: rightArmSequence.length,
      leftArmSequence,
      insertedOrEditedCore,
      rightArmSequence,
      ...(blocking.blockingMutation ? { blockingMutation: blocking.blockingMutation } : {}),
      rflpChanges,
      editedConstructSequence: finalEditedSeq,
      hdrAmpliconWindow,
      score,
      warnings: candidateWarnings,
    };

    pending.push({
      candidate,
      fwdLeftArmLen: fwdLeft.length,
      fwdRightArmLen: fwdRight.length,
      blockWtPos:
        blocking.blockEditedPos !== undefined ? blocking.blockingMutation?.position : undefined,
    });
  }

  // 5. Sort descending by composite HDR score and slice top `maxDesigns`
  pending.sort(
    (a, b) =>
      b.candidate.score - a.candidate.score ||
      a.candidate.cutToEditDistance - b.candidate.cutToEditDistance ||
      b.candidate.guide.onTargetScore - a.candidate.guide.onTargetScore ||
      a.candidate.guide.start - b.candidate.guide.start,
  );

  const topPending = pending.slice(0, maxDesigns);

  // 6. Design flanking genotyping PCR primers for the top ranked candidates (cached by arm/block clearance)
  const primerCache = new Map<string, HdrGenotypingPrimerPair | undefined>();
  const designs: HdrDesignCandidate[] = topPending.map((item) => {
    if (!designGenotyping) return item.candidate;

    const cacheKey = `${item.fwdLeftArmLen}:${item.fwdRightArmLen}:${item.blockWtPos ?? "none"}`;
    let genotypingPrimers: HdrGenotypingPrimerPair | undefined;
    if (primerCache.has(cacheKey)) {
      genotypingPrimers = primerCache.get(cacheKey);
    } else {
      genotypingPrimers = designHdrGenotypingPrimers(
        normalizedConstruct,
        editPosition,
        refLength,
        deltaLen,
        donorFormat,
        item.fwdLeftArmLen,
        item.fwdRightArmLen,
        item.blockWtPos,
      );
      primerCache.set(cacheKey, genotypingPrimers);
    }

    if (!genotypingPrimers) {
      return {
        ...item.candidate,
        warnings: [
          ...item.candidate.warnings,
          "Could not auto-design flanking genotyping PCR primers (sequence flanking the edit may be too short).",
        ],
      };
    }

    return {
      ...item.candidate,
      genotypingPrimers,
    };
  });

  if (designs.length === 0) {
    topWarnings.push(
      `No ${spec.name} (${spec.pam}) guides found within ${maxCutDistance} bp of bp ${editPosition + 1}. Consider increasing maxCutDistance or switching to SpRY/xCas9.`,
    );
  }

  return {
    constructId: construct.id,
    editMode: options.editMode,
    editPosition,
    refSequence,
    newSequence,
    editSummary,
    casEnzyme,
    donorFormat,
    designs,
    warnings: topWarnings,
  };
}
