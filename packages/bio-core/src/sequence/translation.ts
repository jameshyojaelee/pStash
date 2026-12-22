/**
 * Standard, bacterial, and mitochondrial genetic code translation utilities.
 */

import type { Construct, Feature, Topology } from "../types/construct";
import { IUPAC_DNA_CODES, reverseComplement, usesUracilAlphabet } from "./iupac";
import { sliceCircular } from "./operations";

export interface GeneticCodeTable {
  id: number;
  name: string;
  codons: Readonly<Record<string, string>>;
  startCodons: ReadonlySet<string>;
  stopCodons: ReadonlySet<string>;
}

const STANDARD_CODONS: Record<string, string> = {
  TTT: "F", TTC: "F", TTA: "L", TTG: "L",
  CTT: "L", CTC: "L", CTA: "L", CTG: "L",
  ATT: "I", ATC: "I", ATA: "I", ATG: "M",
  GTT: "V", GTC: "V", GTA: "V", GTG: "V",
  TCT: "S", TCC: "S", TCA: "S", TCG: "S",
  AGT: "S", AGC: "S", CCT: "P", CCC: "P",
  CCA: "P", CCG: "P", ACT: "T", ACC: "T",
  ACA: "T", ACG: "T", GCT: "A", GCC: "A",
  GCA: "A", GCG: "A", TAT: "Y", TAC: "Y",
  TAA: "*", TAG: "*", TGA: "*", CAT: "H",
  CAC: "H", CAA: "Q", CAG: "Q", AAT: "N",
  AAC: "N", AAA: "K", AAG: "K", GAT: "D",
  GAC: "D", GAA: "E", GAG: "E", TGT: "C",
  TGC: "C", TGG: "W", CGT: "R", CGC: "R",
  CGA: "R", CGG: "R", AGA: "R", AGG: "R",
  GGT: "G", GGC: "G", GGA: "G", GGG: "G",
};

const VERTEBRATE_MITO_CODONS: Record<string, string> = {
  ...STANDARD_CODONS,
  AGA: "*",
  AGG: "*",
  ATA: "M",
  TGA: "W",
};

const INVERTEBRATE_MITO_CODONS: Record<string, string> = {
  ...STANDARD_CODONS,
  AGA: "S",
  AGG: "S",
  ATA: "M",
  TGA: "W",
};

const YEAST_MITO_CODONS: Record<string, string> = {
  ...STANDARD_CODONS,
  ATA: "M",
  CTT: "T",
  CTC: "T",
  CTA: "T",
  CTG: "T",
  TGA: "W",
};

const MOLD_PROTOZOAN_MITO_CODONS: Record<string, string> = {
  ...STANDARD_CODONS,
  TGA: "W",
};

function buildStopSet(codons: Record<string, string>): ReadonlySet<string> {
  return new Set(Object.entries(codons).filter(([, aa]) => aa === "*").map(([c]) => c));
}

export const GENETIC_CODES: Readonly<Record<number, GeneticCodeTable>> = {
  1: {
    id: 1,
    name: "Standard",
    codons: STANDARD_CODONS,
    startCodons: new Set(["ATG", "TTG", "CTG"]),
    stopCodons: buildStopSet(STANDARD_CODONS),
  },
  2: {
    id: 2,
    name: "Vertebrate Mitochondrial",
    codons: VERTEBRATE_MITO_CODONS,
    startCodons: new Set(["ATG", "ATA", "ATT", "ATC", "GTG"]),
    stopCodons: buildStopSet(VERTEBRATE_MITO_CODONS),
  },
  3: {
    id: 3,
    name: "Yeast Mitochondrial",
    codons: YEAST_MITO_CODONS,
    startCodons: new Set(["ATG", "ATA", "GTG"]),
    stopCodons: buildStopSet(YEAST_MITO_CODONS),
  },
  4: {
    id: 4,
    name: "Mold, Protozoan, and Coelenterate Mitochondrial; Mycoplasma/Spiroplasma",
    codons: MOLD_PROTOZOAN_MITO_CODONS,
    startCodons: new Set(["TTA", "TTG", "CTG", "ATT", "ATC", "ATA", "ATG", "GTG"]),
    stopCodons: buildStopSet(MOLD_PROTOZOAN_MITO_CODONS),
  },
  5: {
    id: 5,
    name: "Invertebrate Mitochondrial",
    codons: INVERTEBRATE_MITO_CODONS,
    startCodons: new Set(["ATG", "ATA", "ATT", "ATC", "GTG", "TTG"]),
    stopCodons: buildStopSet(INVERTEBRATE_MITO_CODONS),
  },
  11: {
    id: 11,
    name: "Bacterial, Archaeal and Plant Plastid",
    codons: STANDARD_CODONS,
    startCodons: new Set(["ATG", "GTG", "TTG", "ATT", "ATC", "ATA", "CTG"]),
    stopCodons: buildStopSet(STANDARD_CODONS),
  },
};

export function getGeneticCode(tableId = 1): GeneticCodeTable {
  const code = GENETIC_CODES[tableId];
  if (!code) {
    const supported = Object.keys(GENETIC_CODES).join(", ");
    throw new RangeError(
      `Unsupported NCBI genetic code table: ${String(tableId)}. Supported tables: ${supported}.`,
    );
  }
  return code;
}

/**
 * Translate a single 3-nt codon (supports RNA U, degenerate IUPAC codons whose
 * resolutions encode a single amino acid, and IUPAC ambiguity amino acids B/Z/J).
 */
export function translateCodon(codon: string, tableId = 1): string {
  if (codon.length !== 3) return "X";
  const c = codon.toUpperCase().replace(/U/g, "T");
  const code = getGeneticCode(tableId);
  const exact = code.codons[c];
  if (exact !== undefined) return exact;

  const b0 = IUPAC_DNA_CODES[c[0]];
  const b1 = IUPAC_DNA_CODES[c[1]];
  const b2 = IUPAC_DNA_CODES[c[2]];
  if (!b0 || !b1 || !b2) return "X";

  let aa1: string | null = null;
  let aa2: string | null = null;
  for (let i = 0; i < b0.length; i++) {
    for (let j = 0; j < b1.length; j++) {
      for (let k = 0; k < b2.length; k++) {
        const aa = code.codons[b0[i] + b1[j] + b2[k]];
        if (!aa) return "X";
        if (aa1 === null) {
          aa1 = aa;
        } else if (aa !== aa1) {
          if (aa2 === null) {
            aa2 = aa;
          } else if (aa !== aa2) {
            return "X";
          }
        }
      }
    }
  }
  if (aa1 === null) return "X";
  if (aa2 === null) return aa1;
  if ((aa1 === "D" && aa2 === "N") || (aa1 === "N" && aa2 === "D")) return "B";
  if ((aa1 === "E" && aa2 === "Q") || (aa1 === "Q" && aa2 === "E")) return "Z";
  if ((aa1 === "I" && aa2 === "L") || (aa1 === "L" && aa2 === "I")) return "J";
  return "X";
}

export interface TranslateOptions {
  /** NCBI genetic code table ID (1=Standard, 2=Vertebrate Mito, 3=Yeast Mito, 4=Mold/Protozoan Mito & Mycoplasma, 5=Invertebrate Mito, 11=Bacterial). */
  table?: number;
  /** Reading frame offset 0, 1, or 2 (default: 0). */
  frame?: 0 | 1 | 2;
  /** Stop translation upon reaching the first stop codon (default: false). */
  stopAtFirstStop?: boolean;
  /** Include '*' symbol for stop codons (default: true). */
  includeStopSymbol?: boolean;
  /** Convert an alternative initiation codon (e.g. GTG/TTG in table 11) at codon 0 to 'M' (default: false). */
  convertStartCodonToM?: boolean;
}

function isUnambiguousStartCodon(codon: string, code: GeneticCodeTable): boolean {
  if (code.startCodons.has(codon)) return true;
  if (codon.length !== 3) return false;
  const b0 = IUPAC_DNA_CODES[codon[0]];
  const b1 = IUPAC_DNA_CODES[codon[1]];
  const b2 = IUPAC_DNA_CODES[codon[2]];
  if (!b0 || !b1 || !b2) return false;

  for (let i = 0; i < b0.length; i++) {
    for (let j = 0; j < b1.length; j++) {
      for (let k = 0; k < b2.length; k++) {
        if (!code.startCodons.has(b0[i] + b1[j] + b2[k])) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Translate a DNA or RNA sequence into a single-letter amino acid string.
 */
export function translateDna(seq: string, options: TranslateOptions = {}): string {
  const {
    table = 1,
    frame = 0,
    stopAtFirstStop = false,
    includeStopSymbol = true,
    convertStartCodonToM = false,
  } = options;

  const clean = seq.toUpperCase().replace(/\s+/g, "").replace(/U/g, "T");
  const code = getGeneticCode(table);
  let out = "";

  for (let i = frame; i + 3 <= clean.length; i += 3) {
    const codon = clean.slice(i, i + 3);
    let aa = code.codons[codon] ?? translateCodon(codon, table);
    if (i === frame && convertStartCodonToM && isUnambiguousStartCodon(codon, code)) {
      aa = "M";
    }
    if (aa === "*") {
      if (includeStopSymbol) out += "*";
      if (stopAtFirstStop) break;
    } else {
      out += aa;
    }
  }

  return out;
}

export interface FrameTranslation {
  frame: 1 | 2 | 3 | -1 | -2 | -3;
  strand: 1 | -1;
  offset: 0 | 1 | 2;
  protein: string;
}

export interface SixFrameTranslation {
  frames: [
    FrameTranslation,
    FrameTranslation,
    FrameTranslation,
    FrameTranslation,
    FrameTranslation,
    FrameTranslation,
  ];
  byFrame: Record<1 | 2 | 3 | -1 | -2 | -3, string>;
}

/**
 * Translate all 6 reading frames (+1, +2, +3, -1, -2, -3) of a DNA/RNA sequence.
 */
export function translateSixFrames(
  seq: string,
  options: { table?: number; includeStopSymbol?: boolean } = {},
): SixFrameTranslation {
  const { table = 1, includeStopSymbol = true } = options;
  const fwd = seq.toUpperCase().replace(/\s+/g, "").replace(/U/g, "T");
  const rev = reverseComplement(fwd, false);

  const p1 = translateDna(fwd, { table, frame: 0, includeStopSymbol });
  const p2 = translateDna(fwd, { table, frame: 1, includeStopSymbol });
  const p3 = translateDna(fwd, { table, frame: 2, includeStopSymbol });
  const m1 = translateDna(rev, { table, frame: 0, includeStopSymbol });
  const m2 = translateDna(rev, { table, frame: 1, includeStopSymbol });
  const m3 = translateDna(rev, { table, frame: 2, includeStopSymbol });

  const frames: SixFrameTranslation["frames"] = [
    { frame: 1, strand: 1, offset: 0, protein: p1 },
    { frame: 2, strand: 1, offset: 1, protein: p2 },
    { frame: 3, strand: 1, offset: 2, protein: p3 },
    { frame: -1, strand: -1, offset: 0, protein: m1 },
    { frame: -2, strand: -1, offset: 1, protein: m2 },
    { frame: -3, strand: -1, offset: 2, protein: m3 },
  ];

  return {
    frames,
    byFrame: {
      1: p1,
      2: p2,
      3: p3,
      [-1]: m1,
      [-2]: m2,
      [-3]: m3,
    },
  };
}

/**
 * Resolve GenBank `/codon_start` qualifier (1, 2, or 3) into a 0-indexed reading frame offset (0, 1, or 2).
 */
export function getFeatureCodonStartFrame(
  feature: Pick<Feature, "qualifiers">,
): 0 | 1 | 2 {
  const raw = feature.qualifiers?.codon_start?.[0];
  if (!raw) return 0;
  const parsed = parseInt(String(raw).trim(), 10);
  if (parsed === 2) return 1;
  if (parsed === 3) return 2;
  return 0;
}

/**
 * Extract the spliced, strand-oriented DNA/RNA sequence of a construct feature.
 * Handles multi-segment spliced exons, mixed-strand trans-spliced features
 * (`qualifiers._gb_segment_strands`), and circular origin-wrapping segments.
 */
export function extractFeatureSequence(
  construct: Pick<Construct, "sequence" | "topology"> & {
    moleculeType?: Construct["moleculeType"];
  },
  feature: Pick<Feature, "segments" | "strand"> & {
    qualifiers?: Feature["qualifiers"];
  },
): string {
  const topology: Topology = construct.topology;
  const isRna = usesUracilAlphabet(construct);
  const segStrands = feature.qualifiers?._gb_segment_strands;
  if (
    Array.isArray(segStrands) &&
    segStrands.length === feature.segments.length &&
    feature.segments.length > 0
  ) {
    return feature.segments
      .map((seg, idx) => {
        const sliced = sliceCircular(construct.sequence, seg.start, seg.end, topology);
        return String(segStrands[idx]) === "-1"
          ? reverseComplement(sliced, isRna)
          : sliced;
      })
      .join("");
  }
  const joined = feature.segments
    .map((seg) => sliceCircular(construct.sequence, seg.start, seg.end, topology))
    .join("");
  return feature.strand === -1 ? reverseComplement(joined, isRna) : joined;
}

/**
 * Translate a Construct feature (supporting circular wrap-around, multi-segment
 * spliced/trans-spliced CDS, and GenBank `/codon_start` phase offsets).
 */
export function translateFeature(
  construct: Pick<Construct, "sequence" | "topology"> & {
    moleculeType?: Construct["moleculeType"];
  },
  feature: Feature,
  options: TranslateOptions = {},
): string {
  const dna = extractFeatureSequence(construct, feature);
  const table = options.table ?? feature.translationTable ?? 1;
  const frame = options.frame ?? getFeatureCodonStartFrame(feature);
  return translateDna(dna, { ...options, table, frame });
}
