/**
 * IUPAC nucleic acid codes, complementation, normalization, GC content, and composition.
 */

import type { MoleculeType } from "../types/construct";

/** Mapping from uppercase IUPAC nucleic acid code to matching canonical DNA bases. */
export const IUPAC_DNA_CODES: Readonly<Record<string, string>> = {
  A: "A",
  C: "C",
  G: "G",
  T: "T",
  U: "T",
  R: "AG",
  Y: "CT",
  S: "GC",
  W: "AT",
  K: "GT",
  M: "AC",
  B: "CGT",
  D: "AGT",
  H: "ACT",
  V: "ACG",
  N: "ACGT",
};

/** Mapping from uppercase IUPAC nucleic acid code to matching canonical RNA bases. */
export const IUPAC_RNA_CODES: Readonly<Record<string, string>> = {
  A: "A",
  C: "C",
  G: "G",
  U: "U",
  T: "U",
  R: "AG",
  Y: "CU",
  S: "GC",
  W: "AU",
  K: "GU",
  M: "AC",
  B: "CGU",
  D: "AGU",
  H: "ACU",
  V: "ACG",
  N: "ACGU",
};

/** Full IUPAC DNA complement table (preserves case). */
export const IUPAC_DNA_COMPLEMENT: Readonly<Record<string, string>> = {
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
  a: "t",
  t: "a",
  u: "a",
  c: "g",
  g: "c",
  r: "y",
  y: "r",
  s: "s",
  w: "w",
  k: "m",
  m: "k",
  b: "v",
  v: "b",
  d: "h",
  h: "d",
  n: "n",
  "-": "-",
  ".": ".",
};

/** Full IUPAC RNA complement table (preserves case). */
export const IUPAC_RNA_COMPLEMENT: Readonly<Record<string, string>> = {
  A: "U",
  U: "A",
  T: "A",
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
  a: "u",
  u: "a",
  t: "a",
  c: "g",
  g: "c",
  r: "y",
  y: "r",
  s: "s",
  w: "w",
  k: "m",
  m: "k",
  b: "v",
  v: "b",
  d: "h",
  h: "d",
  n: "n",
  "-": "-",
  ".": ".",
};

/** Fractional GC contribution of each IUPAC nucleotide code. */
const IUPAC_GC_WEIGHT: Readonly<Record<string, number>> = {
  A: 0,
  T: 0,
  U: 0,
  W: 0,
  C: 1,
  G: 1,
  S: 1,
  R: 0.5,
  Y: 0.5,
  K: 0.5,
  M: 0.5,
  N: 0.5,
  B: 2 / 3,
  V: 2 / 3,
  D: 1 / 3,
  H: 1 / 3,
};

/** Average nucleotide residue weights (ssDNA, Da) for rough MW estimation. */
const SSDNA_BASE_MW: Readonly<Record<string, number>> = {
  A: 313.21,
  C: 289.18,
  G: 329.21,
  T: 304.2,
  U: 290.17,
};
const AVG_SSDNA_BASE_MW = 308.95;

export interface IupacRegexOptions {
  /** Regex flags (default: "i"). */
  flags?: string;
  /** Treat pattern as RNA (U instead of T). Default: false. */
  rna?: boolean;
  /** Anchor regex to full string with ^...$. Default: false. */
  wholeSequence?: boolean;
  /**
   * Match IUPAC ambiguity codes and U/T interchangeably in target sequences
   * (consistent with `iupacMatchesBase`). Default: false.
   */
  matchAmbiguousTargets?: boolean;
}

const ALL_IUPAC_CHARS = "ACGTURYSWKMBDHVN";
const AMBIGUOUS_TARGET_CLASS_CACHE: Record<string, string> = {};

function getAmbiguousTargetClass(patternCharUpper: string): string {
  const cached = AMBIGUOUS_TARGET_CLASS_CACHE[patternCharUpper];
  if (cached !== undefined) return cached;
  let matched = "";
  for (let i = 0; i < ALL_IUPAC_CHARS.length; i++) {
    const t = ALL_IUPAC_CHARS[i];
    if (iupacMatchesBase(patternCharUpper, t)) {
      matched += t;
    }
  }
  const cls = matched.length === 1 ? matched : `[${matched}]`;
  AMBIGUOUS_TARGET_CLASS_CACHE[patternCharUpper] = cls;
  return cls;
}

/**
 * Determine whether a construct's sequence should use RNA uracil (`U`) alphabet.
 * Preserves thymine (`T`) on NCBI GenBank cDNA-encoded RNA records (`moleculeType: "RNA"`
 * whose sequence uses `T` and contains no `U`), while returning `true` for native `U`-RNA
 * and empty RNA constructs.
 */
export function usesUracilAlphabet(construct: {
  moleculeType?: MoleculeType;
  sequence: string;
}): boolean {
  if (construct.moleculeType !== "RNA") return false;
  const hasT = /[Tt]/.test(construct.sequence);
  const hasU = /[Uu]/.test(construct.sequence);
  return hasU || !hasT;
}

/**
 * Convert an IUPAC nucleic acid motif string into a JavaScript RegExp.
 */
export function iupacToRegex(pattern: string, options: IupacRegexOptions = {}): RegExp {
  const {
    flags = "i",
    rna = false,
    wholeSequence = false,
    matchAmbiguousTargets = false,
  } = options;
  const table = rna ? IUPAC_RNA_CODES : IUPAC_DNA_CODES;
  let source = "";
  for (const ch of pattern.trim()) {
    const upper = ch.toUpperCase();
    const bases = table[upper];
    if (bases) {
      if (matchAmbiguousTargets) {
        source += getAmbiguousTargetClass(upper);
      } else {
        source += bases.length === 1 ? bases : `[${bases}]`;
      }
    } else if (/[.*+?^${}()|[\]\\]/.test(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  if (wholeSequence) {
    source = `^${source}$`;
  }
  return new RegExp(source, flags);
}

/**
 * Check whether a single IUPAC pattern base matches a target base (DNA/RNA aware).
 */
export function iupacMatchesBase(patternBase: string, targetBase: string): boolean {
  const p = patternBase.toUpperCase();
  const t = targetBase.toUpperCase();
  const pSet = IUPAC_DNA_CODES[p];
  const tSet = IUPAC_DNA_CODES[t];
  if (!pSet || !tSet) return p === t;
  // Target base matches pattern if every possible target base is permitted by pattern
  // (for canonical target bases A/C/G/T, this is exact membership in pSet).
  for (let i = 0; i < tSet.length; i++) {
    if (!pSet.includes(tSet[i])) return false;
  }
  return true;
}

/**
 * Check whether an equal-length IUPAC pattern matches a target sequence.
 */
export function iupacMatches(pattern: string, target: string): boolean {
  if (pattern.length !== target.length) return false;
  for (let i = 0; i < pattern.length; i++) {
    if (!iupacMatchesBase(pattern[i], target[i])) return false;
  }
  return true;
}

function shouldTreatAsRna(seq: string, rna?: boolean): boolean {
  if (rna !== undefined) return rna;
  return /[Uu]/.test(seq) && !/[Tt]/.test(seq);
}

/**
 * Return the complement of a DNA or RNA sequence (preserving full IUPAC ambiguity codes).
 * Auto-detects RNA when the sequence contains U and no T unless `rna` is explicitly specified.
 */
export function complement(seq: string, rna?: boolean): string {
  const table = shouldTreatAsRna(seq, rna) ? IUPAC_RNA_COMPLEMENT : IUPAC_DNA_COMPLEMENT;
  let out = "";
  for (let i = 0; i < seq.length; i++) {
    const ch = seq[i];
    out += table[ch] ?? ch;
  }
  return out;
}

/**
 * Return the reverse complement of a DNA or RNA sequence (full IUPAC support).
 * Auto-detects RNA when the sequence contains U and no T unless `rna` is explicitly specified.
 */
export function reverseComplement(seq: string, rna?: boolean): string {
  const table = shouldTreatAsRna(seq, rna) ? IUPAC_RNA_COMPLEMENT : IUPAC_DNA_COMPLEMENT;
  let out = "";
  for (let i = seq.length - 1; i >= 0; i--) {
    const ch = seq[i];
    out += table[ch] ?? ch;
  }
  return out;
}

/**
 * Check whether an IUPAC DNA/RNA motif is palindromic (equals its own reverse complement).
 */
export function isPalindromicIupac(seq: string, rna?: boolean): boolean {
  const clean = seq.trim().toUpperCase();
  if (clean.length === 0) return false;
  return clean === reverseComplement(clean, rna);
}

/**
 * Strip whitespace/numbers/non-sequence characters and normalize sequence to uppercase.
 * Defaults to dsDNA (converts U->T, keeps valid IUPAC DNA symbols).
 */
export function normalizeSequence(seq: string, moleculeType: MoleculeType = "dsDNA"): string {
  const upper = seq.toUpperCase();
  if (moleculeType === "protein") {
    return upper.replace(/[^ACDEFGHIKLMNPQRSTVWYBXZJUO*]/g, "");
  }
  if (moleculeType === "RNA") {
    return upper.replace(/T/g, "U").replace(/[^ACGURYSWKMBDHVN]/g, "");
  }
  return upper.replace(/U/g, "T").replace(/[^ACGTRYSWKMBDHVN]/g, "");
}

export interface CleanedDnaResult {
  /** Pure uppercase IUPAC (or strict ACGT) DNA sequence with U converted to T. */
  sequence: string;
  /** Total number of non-DNA characters (headers, digits, polarity markers, whitespace, punctuation) removed. */
  strippedCount: number;
  /** True if one or more FASTA header lines (`>...`) were detected and stripped. */
  hadFastaHeader: boolean;
  /** Primary identifier extracted from the first FASTA header line (`>name ...` -> `"name"`). */
  extractedName?: string;
  /** Alias for `extractedName`. */
  headerName?: string;
  /** True if RNA uracil (`U`/`u`) bases were converted to thymine (`T`). */
  convertedRnaU: boolean;
  /** Human-readable notes describing hygiene transformations applied. */
  notes: string[];
}

/**
 * Smart wet-lab DNA paste sanitizer.
 *
 * Strips FASTA header lines (`>name ...` without leaking header letters into DNA),
 * GenBank `ORIGIN` / `//` wrappers and line coordinate numbers, `5'-`/`-3'` polarity
 * annotations, whitespace, and punctuation; converts RNA `U -> T`; and returns pure
 * uppercase IUPAC DNA (or strict `ACGT` when `allowAmbiguous` is `false`).
 */
export function cleanPastedDna(raw: string, allowAmbiguous = true): CleanedDnaResult {
  if (!raw || raw.length === 0) {
    return {
      sequence: "",
      strippedCount: 0,
      hadFastaHeader: false,
      convertedRnaU: false,
      notes: [],
    };
  }

  const notes: string[] = [];
  let hadFastaHeader = false;
  let extractedName: string | undefined;
  let strippedGenBankWrapper = false;
  let strippedPolarity = false;

  const rawLines = raw.replace(/\r\n?/g, "\n").split("\n");

  // If a full GenBank block with an ORIGIN line is pasted, discard metadata headers above ORIGIN
  // and stop at the `//` record terminator so metadata prose never leaks IUPAC letters.
  const originIdx = rawLines.findIndex((line) => /^\s*ORIGIN\s*$/i.test(line));
  let workingLines = rawLines;
  if (originIdx !== -1) {
    strippedGenBankWrapper = true;
    const afterOrigin = rawLines.slice(originIdx + 1);
    const termIdx = afterOrigin.findIndex((line) => /^\s*\/\/\s*$/.test(line));
    workingLines = termIdx !== -1 ? afterOrigin.slice(0, termIdx) : afterOrigin;
  }

  const seqLines: string[] = [];
  for (const line of workingLines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    // Strip FASTA header lines (`>seq_name description...`)
    if (trimmed.startsWith(">")) {
      hadFastaHeader = true;
      if (!extractedName) {
        const headerBody = trimmed.slice(1).trim();
        if (headerBody.length > 0) {
          const firstToken = headerBody.split(/\s+/)[0];
          if (firstToken) {
            extractedName = firstToken;
          }
        }
      }
      continue;
    }

    // Strip standalone GenBank record terminators
    if (/^\/\/$/.test(trimmed)) {
      strippedGenBankWrapper = true;
      continue;
    }

    // Strip 5'- / -3' / 5′ / 3′ / 5'P- / -3'OH / 5p- / -3p polarity markers cleanly before base extraction
    let cleanedLine = line;
    const withoutPolarity = cleanedLine
      .replace(
        /(?:(?:^|[\s\-–—,;:])(?:po4|oh|p)\s*[-–—]+\s*|[-–—]+\s*)?[53]['′`´]\s*(?:[-–—]*\s*(?:po4|oh|p)(?=$|[\s\-–—,;:]|[acgturyswkmbdhvn]))?(?:\s*[-–—]+)?/gi,
        " ",
      )
      .replace(/(?:^|[\s\-–—,;:])[53]p?\s*[-–—]+/gi, " ")
      .replace(/[-–—]+\s*[53]p?(?=$|[\s\-–—,;:])/gi, " ");
    if (withoutPolarity !== cleanedLine) {
      strippedPolarity = true;
      cleanedLine = withoutPolarity;
    }

    seqLines.push(cleanedLine);
  }

  const joinedUpper = seqLines.join("").toUpperCase();
  const allowedPattern = allowAmbiguous ? /^[ACGTRYSWKMBDHVN]$/ : /^[ACGT]$/;

  let convertedRnaU = false;
  let sequence = "";
  for (let i = 0; i < joinedUpper.length; i++) {
    let ch = joinedUpper[i];
    if (ch === "U") {
      ch = "T";
      convertedRnaU = true;
    }
    if (allowedPattern.test(ch)) {
      sequence += ch;
    }
  }

  const strippedCount = Math.max(0, raw.length - sequence.length);

  if (hadFastaHeader) {
    notes.push(
      extractedName
        ? `Stripped FASTA header (>${extractedName})`
        : "Stripped FASTA header line",
    );
  }
  if (strippedGenBankWrapper) {
    notes.push("Stripped GenBank ORIGIN/metadata wrapper");
  }
  if (strippedPolarity) {
    notes.push("Stripped 5'/3' polarity markers");
  }
  if (convertedRnaU) {
    notes.push("Converted RNA uracil (U) to DNA thymine (T)");
  }
  if (strippedCount > 0 && notes.length === 0) {
    notes.push(`Removed ${strippedCount} non-DNA character${strippedCount === 1 ? "" : "s"}`);
  }

  return {
    sequence,
    strippedCount,
    hadFastaHeader,
    ...(extractedName ? { extractedName, headerName: extractedName } : {}),
    convertedRnaU,
    notes,
  };
}

/**
 * Validate whether a sequence contains only valid DNA bases (strict ACGT or full IUPAC).
 */
export function isValidDna(seq: string, allowAmbiguous = true): boolean {
  if (seq.length === 0) return false;
  return allowAmbiguous ? /^[ACGTRYSWKMBDHVN]+$/i.test(seq) : /^[ACGT]+$/i.test(seq);
}

/**
 * Validate whether a sequence contains only valid RNA bases (strict ACGU or full IUPAC).
 */
export function isValidRna(seq: string, allowAmbiguous = true): boolean {
  if (seq.length === 0) return false;
  return allowAmbiguous ? /^[ACGURYSWKMBDHVN]+$/i.test(seq) : /^[ACGU]+$/i.test(seq);
}

/**
 * Compute GC content as a percentage in `[0, 100]`.
 * Ambiguous IUPAC codes contribute their fractional GC weight (e.g. S=1, W=0, R/Y/K/M/N=0.5).
 */
export function gcContent(seq: string): number {
  let gcSum = 0;
  let validBases = 0;
  for (let i = 0; i < seq.length; i++) {
    const w = IUPAC_GC_WEIGHT[seq[i].toUpperCase()];
    if (w !== undefined) {
      gcSum += w;
      validBases++;
    }
  }
  if (validBases === 0) return 0;
  return (gcSum / validBases) * 100;
}

export interface BaseComposition {
  length: number;
  counts: {
    A: number;
    C: number;
    G: number;
    T: number;
    U: number;
    N: number;
    ambiguous: number;
    other: number;
  };
  gcPercent: number;
  atPercent: number;
  molecularWeightSsDnaDa: number;
  molecularWeightDsDnaDa: number;
}

/**
 * Compute nucleotide counts, GC/AT percentages, and estimated ssDNA/dsDNA molecular weights.
 */
export function baseComposition(seq: string): BaseComposition {
  const counts = {
    A: 0,
    C: 0,
    G: 0,
    T: 0,
    U: 0,
    N: 0,
    ambiguous: 0,
    other: 0,
  };

  let ssMw = 0;
  let validBases = 0;

  for (let i = 0; i < seq.length; i++) {
    const ch = seq[i].toUpperCase();
    switch (ch) {
      case "A":
        counts.A++;
        ssMw += SSDNA_BASE_MW.A;
        validBases++;
        break;
      case "C":
        counts.C++;
        ssMw += SSDNA_BASE_MW.C;
        validBases++;
        break;
      case "G":
        counts.G++;
        ssMw += SSDNA_BASE_MW.G;
        validBases++;
        break;
      case "T":
        counts.T++;
        ssMw += SSDNA_BASE_MW.T;
        validBases++;
        break;
      case "U":
        counts.U++;
        ssMw += SSDNA_BASE_MW.U;
        validBases++;
        break;
      case "N":
        counts.N++;
        counts.ambiguous++;
        ssMw += AVG_SSDNA_BASE_MW;
        validBases++;
        break;
      default:
        if (ch in IUPAC_DNA_CODES) {
          counts.ambiguous++;
          ssMw += AVG_SSDNA_BASE_MW;
          validBases++;
        } else {
          counts.other++;
        }
        break;
    }
  }

  const gc = gcContent(seq);
  const at = validBases > 0 ? 100 - gc : 0;
  // Standard ssDNA adjustment (-61.96 Da for 5'-OH without phosphate) and dsDNA MW (~617.96 Da/bp + 36.04 Da)
  const molecularWeightSsDnaDa = validBases > 0 ? Math.max(0, ssMw - 61.96) : 0;
  const molecularWeightDsDnaDa = validBases > 0 ? validBases * 617.96 + 36.04 : 0;

  return {
    length: seq.length,
    counts,
    gcPercent: gc,
    atPercent: at,
    molecularWeightSsDnaDa,
    molecularWeightDsDnaDa,
  };
}
