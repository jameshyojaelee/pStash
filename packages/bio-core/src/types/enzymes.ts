/**
 * Restriction enzyme, digest, overhang, and virtual agarose gel contracts.
 */

export type OverhangType = "5_prime" | "3_prime" | "blunt";

export type EnzymeClass = "TypeII" | "TypeIIS" | "Nicking" | "Homing";

export type MethylationEffect = "blocked" | "impaired" | "insensitive" | "required";

export interface MethylationSensitivity {
  /** Blocked, impaired, insensitive, or required by Dam methylation (GATC). */
  dam?: MethylationEffect;
  /** Blocked, impaired, insensitive, or required by Dcm methylation (CCWGG). */
  dcm?: MethylationEffect;
  /** Blocked, impaired, insensitive, or required by CpG methylation (CG). */
  cpg?: MethylationEffect;
}

export interface RestrictionEnzyme {
  name: string;
  /** Uppercase IUPAC recognition site (5' -> 3' on top strand). */
  recognitionSeq: string;
  /** Cut offset on top (5'->3') strand relative to index 0 of recognitionSeq (can be negative or > length for Type IIS). */
  topCutOffset: number;
  /** Cut offset on bottom (3'->5') strand relative to index 0 of recognitionSeq. */
  bottomCutOffset: number;
  /** Optional upstream top-strand cut offset for Type IIB dual-cutting enzymes. */
  upstreamTopCutOffset?: number;
  /** Optional upstream bottom-strand cut offset for Type IIB dual-cutting enzymes. */
  upstreamBottomCutOffset?: number;
  overhangType: OverhangType;
  enzymeClass: EnzymeClass;
  /** Palindromic recognition sequence (same on reverse complement). */
  isPalindromic: boolean;
  /** True for nicking endonucleases (e.g. Nt.BspQI, Nb.BbvCI) that cleave only one strand. */
  nickingStrand?: 1 | -1;
  methylation: MethylationSensitivity;
  /** Commercial buffer / reaction metadata (e.g. NEB rCutSmart). */
  buffer?: string;
  incubationTempC?: number;
  heatInactivationTempC?: number;
  isoschizomers?: string[];
  suppliers?: string[];
  /** True for commonly used cloning enzymes (NEB standard set). */
  isCommon?: boolean;
}

export interface OverhangInfo {
  type: OverhangType;
  /** 5' -> 3' single-stranded overhang sequence (empty string for blunt ends). */
  sequence: string;
  length: number;
  /** Enzyme that generated this end (if applicable). */
  enzymeName?: string;
}

export interface CutSite {
  enzymeName: string;
  recognitionSeq: string;
  /** 0-indexed start of recognition sequence on construct. */
  recognitionStart: number;
  /** 0-indexed exclusive end of recognition sequence on construct. */
  recognitionEnd: number;
  /** 0-indexed cleavage position on top strand (modulo construct length for circular DNA). */
  topCut: number;
  /** 0-indexed cleavage position on bottom strand (modulo construct length for circular DNA). */
  bottomCut: number;
  /** Strand on which the asymmetric recognition motif matched (1 or -1; 1 for palindromes). */
  strand: 1 | -1;
  /** True when the recognition motif or cleavage overhang wraps across circular origin 0. */
  wrapsOrigin: boolean;
  overhang: OverhangInfo;
  /** Whether cleavage is blocked by the construct's active methylation state. */
  methylationBlocked: boolean;
  /** Specific methylation types blocking or impairing this site. */
  methylationWarnings: Array<"dam" | "dcm" | "cpg">;
  /** Total number of unblocked cuts by this enzyme on the construct (1 = unique cutter). */
  totalCutsForEnzyme?: number;
}

export interface DigestFragment {
  index: number;
  /** Fragment length in bp. */
  length: number;
  /** 0-indexed start coordinate on the parent construct. */
  start: number;
  /** 0-indexed exclusive end coordinate on the parent construct. */
  end: number;
  /** True if the fragment spans across the circular origin (position 0). */
  wrapsOrigin: boolean;
  sequence: string;
  leftEnd: OverhangInfo;
  rightEnd: OverhangInfo;
  leftEnzyme?: string;
  rightEnzyme?: string;
  /** GC percentage (0-100). */
  gcPercent?: number;
}

export type DnaConformation = "linear" | "supercoiled" | "nicked_circular";

export interface GelBand {
  /** True DNA length in bp. */
  sizeBp: number;
  /** Apparent migration size in bp (differs from sizeBp for supercoiled/nicked circular DNA). */
  apparentSizeBp: number;
  /** Normalized relative migration distance down the gel (0.0 = well, 1.0 = dye front). */
  relativeMigration: number;
  /** Relative fluorescence intensity (0.0 - 1.0, proportional to mass / ethidium or SYBR binding). */
  intensity: number;
  conformation: DnaConformation;
  label?: string;
  /** Reference band indicator (e.g. thick/brighter 1 kb / 3 kb ladder bands). */
  isReferenceBand?: boolean;
  fragmentIndex?: number;
}

export interface GelLane {
  id: string;
  label: string;
  kind: "ladder" | "digest" | "undigested" | "pcr";
  bands: GelBand[];
  enzymes?: string[];
  constructId?: string;
}

export interface LadderBand {
  sizeBp: number;
  /** Relative brightness weight (e.g. 2.5 for bright reference bands like 3 kb / 1 kb / 500 bp). */
  weight: number;
  label?: string;
}

export interface DnaLadder {
  id: string;
  name: string;
  vendor: string;
  catalogNumber?: string;
  bands: LadderBand[];
}

export interface GelSimulationResult {
  agarosePercent: number;
  voltageV: number;
  runTimeMin: number;
  ladderId: string;
  lanes: GelLane[];
}
