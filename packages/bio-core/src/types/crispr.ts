/**
 * CRISPR guide RNA design, Cas enzyme models, and multi-organism codon optimization contracts.
 */

import type { Construct, CrisprGuide } from "./construct";

export type CasEnzymeType =
  | "SpCas9"
  | "SaCas9"
  | "Cas12a"
  | "SpRY"
  | "xCas9"
  | "RfxCas13d"
  | "LwaCas13a"
  | "PspCas13b";

export interface CasEnzymeSpec {
  id: CasEnzymeType;
  name: string;
  /** IUPAC PAM motif (5' -> 3'). */
  pam: string;
  /** Whether the PAM is downstream (3', e.g. SpCas9) or upstream (5', e.g. Cas12a) of the protospacer. */
  pamSide: "3_prime" | "5_prime";
  /** Standard protospacer length in nt (20 for SpCas9, 21 for SaCas9, 23 for Cas12a). */
  spacerLength: number;
  /** Cut offset relative to PAM boundary (e.g. -3 upstream of NGG for SpCas9). */
  cutOffsetFromPam: number;
  /** Default cloning vector overhang adapter pair (e.g. pX330 BbsI CACC/AAAC). */
  defaultCloningAdapters?: {
    vector: string;
    forwardPrefix: string;
    reversePrefix: string;
    prependGForU6: boolean;
  };
}

export interface CrisprOptions {
  casEnzyme?: CasEnzymeType;
  /** Optional 0-indexed half-open region to scan (defaults to full construct or specified feature). */
  targetStart?: number;
  targetEnd?: number;
  /** Optional feature name to restrict guide search to (e.g. "eGFP"). */
  targetFeatureName?: string;
  /** Minimum GC% filter (default: 20). */
  minGcPercent?: number;
  /** Maximum GC% filter (default: 80). */
  maxGcPercent?: number;
  /** Exclude guides containing Pol III TTTT termination sequences (default: true). */
  excludePolyT?: boolean;
  /** Evaluate CBE (C->T) and ABE (A->G) base-editing windows (positions 4-8). */
  includeBaseEditing?: boolean;
  /** Cloning vector preset for duplex oligo generation (default: "pX330_BbsI", or "pXR003_BbsI"/"pLentiRNAGuide_BsmBI"/"pC0043_BbsI" for Cas13). */
  cloningVector?:
    | "pX330_BbsI"
    | "lentiCRISPRv2_BsmBI"
    | "pXR003_BbsI"
    | "pLentiRNAGuide_BsmBI"
    | "pC0043_BbsI"
    | "none";
  /** Maximum ranked guides to return (default: 25). */
  maxGuides?: number;
}

export interface CrisprResult {
  constructId: string;
  casEnzyme: CasEnzymeType;
  targetStart: number;
  targetEnd: number;
  totalCandidatesScanned: number;
  guides: CrisprGuide[];
  warnings: string[];
}

export type TargetOrganism =
  | "ecoli"
  | "human"
  | "mouse"
  | "yeast"
  | "cho"
  | "insect";

export interface CodonUsageEntry {
  codon: string;
  aminoAcid: string;
  /** Frequency per thousand codons in host genome. */
  perThousand: number;
  /** Relative synonymous fraction (0.0 - 1.0, sums to 1.0 per amino acid). */
  fraction: number;
  /** Relative adaptiveness w_ij (fraction / max_fraction_for_aa) used for CAI. */
  adaptiveness: number;
}

export interface CodonTable {
  organism: TargetOrganism;
  displayName: string;
  taxonomyId: number;
  geneticCode: number;
  entries: Record<string, CodonUsageEntry>;
}

export interface CodonOptimizeOptions {
  organism: TargetOrganism;
  /** Restriction enzyme names whose recognition sites must be eliminated (e.g. ["BsaI", "BsmBI", "EcoRI"]). */
  avoidEnzymes?: string[];
  /** Custom forbidden DNA motifs to eliminate (e.g. ["TTTTTT", "AAAAAA"]). */
  avoidMotifs?: string[];
  /** Target local GC window bounds (default: 35% - 65% over 40 bp window). */
  minGcPercent?: number;
  maxGcPercent?: number;
  /** Maximum tolerated homopolymer run length (default: 5). */
  maxHomopolymer?: number;
  /** Optional 0-indexed CDS range on a Construct (if optimizing an embedded CDS rather than raw sequence). */
  cdsStart?: number;
  cdsEnd?: number;
  /** Optional explicit coding strand (`1` or `-1`) when optimizing a CDS on a Construct. Automatically inferred from matching CDS feature if omitted. */
  cdsStrand?: 1 | -1;
  /** Deterministic PRNG seed for reproducible weighted sampling. */
  seed?: number;
}

export interface CodonOptimizeResult {
  organism: TargetOrganism;
  originalSequence: string;
  optimizedSequence: string;
  proteinSequence: string;
  /** Guaranteed true iff translated protein matches 100% identically. */
  proteinIdentityVerified: boolean;
  /** Codon Adaptation Index (0.0 - 1.0) before and after optimization. */
  originalCai: number;
  optimizedCai: number;
  originalGcPercent: number;
  optimizedGcPercent: number;
  /** Number of synonymous codons changed. */
  codonsChanged: number;
  /** Number of forbidden restriction sites remaining (target: 0). */
  remainingForbiddenSites: Array<{
    motif: string;
    position: number;
  }>;
  /** Optional updated construct when optimizing a CDS within a Construct. */
  updatedConstruct?: Construct;
  warnings: string[];
}

// ============================================================================
// CRISPR HDR Donor Template Designer (ssODN / dsDNA + Silent PAM Blocking)
// ============================================================================

export type HdrEditMode = "substitution" | "insertion" | "deletion";
export type HdrDonorFormat = "ssODN" | "dsDNA";
export type HdrArmSymmetry = "asymmetric" | "symmetric";
export type HdrDonorStrand = "auto" | "sense" | "antisense";
export type HdrBlockingRegion =
  | "pam"
  | "seed"
  | "edit_disrupts_pam"
  | "edit_disrupts_seed"
  | "none";

export type HdrCasEnzymeType = "SpCas9" | "SaCas9" | "Cas12a" | "SpRY" | "xCas9";

export interface HdrBlockingMutation {
  /** 0-indexed construct position of the blocking substitution (or edit start if edit itself disrupts PAM/seed). */
  position: number;
  /** Reference base on forward construct strand. */
  refBase: string;
  /** Substituted base on forward construct strand. */
  altBase: string;
  region: HdrBlockingRegion;
  /** True when the blocking mutation preserves 100% amino-acid identity across all overlapping CDS features (or falls in non-coding DNA). */
  isSilent: boolean;
  /** True when translated protein of overlapping CDS matches target edited protein 100%. */
  proteinIdentityVerified: boolean;
  /** Optional codon change label (e.g. "AGG->AGA (R->R)"). */
  codonChange?: string;
  description: string;
}

export interface HdrRflpChange {
  enzyme: string;
  site: string;
  change: "gained" | "lost";
  /** 0-indexed position on construct near the edit locus. */
  position: number;
}

export interface HdrGenotypingPrimerPair {
  forward: string;
  reverse: string;
  forwardTm: number;
  reverseTm: number;
  wtAmpliconLength: number;
  hdrAmpliconLength: number;
  forwardStart: number;
  reverseEnd: number;
}

export interface HdrDesignOptions {
  editMode: HdrEditMode;
  /** 0-indexed edit start coordinate on construct forward strand (optional when `aaMutation` is supplied). */
  editPosition?: number;
  /** Number of reference bases replaced or deleted (default: 1 for substitution/deletion, 0 for insertion). */
  refLength?: number;
  /** Replacement or inserted DNA sequence (5'->3' on forward strand). */
  newSequence?: string;
  /** Optional CDS feature name for codon-aware `aaMutation` (e.g. "eGFP"). */
  targetFeatureName?: string;
  /** Optional codon-aware amino-acid mutation notation (e.g. "Y66H", "G12D", "Q184*"). */
  aaMutation?: string;
  /** DNA-targeting Cas nuclease (default: "SpCas9"). */
  casEnzyme?: HdrCasEnzymeType;
  /** Donor template format: "ssODN" (oligo) or "dsDNA" (PCR/gBlock/plasmid homology arms). Default: "ssODN". */
  donorFormat?: HdrDonorFormat;
  /** ssODN arm geometry: "asymmetric" (Richardson 2016: 36 nt PAM-distal / 91 nt PAM-proximal on non-target strand) or "symmetric". */
  armSymmetry?: HdrArmSymmetry;
  /** Output strand for ssODN/dsDNA donor (default: "auto" -> optimal Richardson non-target strand for ssODN, sense for dsDNA). */
  donorStrand?: HdrDonorStrand;
  /** Left homology arm length in nt (default: 60 for symmetric ssODN, 300 for dsDNA). */
  leftArmLength?: number;
  /** Right homology arm length in nt (default: 60 for symmetric ssODN, 300 for dsDNA). */
  rightArmLength?: number;
  /** Automatically introduce a silent PAM or proximal-seed blocking mutation to prevent Cas recutting (default: true). */
  preventRecutting?: boolean;
  /** Host organism codon usage preference for silent blocking mutations and `aaMutation` (default: "human"). */
  organism?: TargetOrganism;
  /** Maximum allowed cut-to-edit distance in bp (default: 35). */
  maxCutDistance?: number;
  /** Cloning vector preset for guide duplex oligos. */
  cloningVector?:
    | "pX330_BbsI"
    | "lentiCRISPRv2_BsmBI"
    | "cas12a_default"
    | "pX601_BsaI"
    | "pY010_BsmBI"
    | "none";
  /** Design flanking genotyping PCR primers spanning the edit locus (default: true). */
  designGenotypingPrimers?: boolean;
  /** Maximum ranked HDR designs to return (default: 8). */
  maxDesigns?: number;
}

export interface HdrDesignCandidate {
  id: string;
  guide: CrisprGuide;
  /** Absolute shortest distance in bp between Cas cleavage site and edit locus. */
  cutToEditDistance: number;
  /** Signed offset (cutPosition - editPosition) accounting for circular wrap-around. */
  signedCutOffset: number;
  donorFormat: HdrDonorFormat;
  donorStrand: "sense" | "antisense";
  /** Order-ready 5'->3' HDR donor sequence (incorporating edit + any silent blocking mutation). */
  donorSequence: string;
  donorLength: number;
  leftArmLength: number;
  rightArmLength: number;
  /** Left homology arm in donor 5'->3' orientation. */
  leftArmSequence: string;
  /** Edited / inserted payload core in donor 5'->3' orientation. */
  insertedOrEditedCore: string;
  /** Right homology arm in donor 5'->3' orientation. */
  rightArmSequence: string;
  blockingMutation?: HdrBlockingMutation;
  /** Screening restriction sites gained or lost at the edited locus (RFLP). */
  rflpChanges: HdrRflpChange[];
  genotypingPrimers?: HdrGenotypingPrimerPair;
  /** Complete edited construct sequence on forward strand (incorporating edit + blocking mutation). */
  editedConstructSequence: string;
  /** ~250 bp edited amplicon centered on edit, ready to feed directly into Sanger ICE or Amplicon NGS QC. */
  hdrAmpliconWindow: string;
  /** Overall HDR design score (0-100). */
  score: number;
  warnings: string[];
}

export interface HdrDesignResult {
  constructId: string;
  editMode: HdrEditMode;
  editPosition: number;
  refSequence: string;
  newSequence: string;
  editSummary: string;
  casEnzyme: HdrCasEnzymeType;
  donorFormat: HdrDonorFormat;
  designs: HdrDesignCandidate[];
  warnings: string[];
}

// ============================================================================
// Mutation-First CRISPR Base Editing Designer (CBE / ABE / iSTOP)
// ============================================================================

export type BaseEditorClass = "CBE" | "ABE";

export type BaseEditorPresetId =
  | "auto"
  | "BE4max"
  | "YE1-BE4max"
  | "ABE8e"
  | "CBE-SpG"
  | "ABE-SpG"
  | "CBE-SpRY"
  | "ABE8e-SpRY"
  | "SaBE4"
  | "SaABE8e";

export interface BaseEditorSpec {
  id: Exclude<BaseEditorPresetId, "auto">;
  name: string;
  editorClass: BaseEditorClass;
  casEnzyme: HdrCasEnzymeType;
  pam: string;
  pamSide: "3_prime" | "5_prime";
  spacerLength: number;
  /** 1-based inclusive core editing window inside protospacer (e.g. 4..8 for BE4max/ABE8e, 5..7 for YE1-BE4max). */
  windowStart: number;
  windowEnd: number;
  /** 1-based inclusive fringe editing window for low-level bystander warnings. */
  fringeStart: number;
  fringeEnd: number;
  conversion: "C->T" | "A->G";
  description: string;
}

export type BaseEditMode = "aa_mutation" | "dna_substitution" | "knockout_stop";

export interface BaseEditBystander {
  /** 1-based position within protospacer. */
  spacerPosition: number;
  /** 0-indexed position on construct forward strand. */
  constructPosition: number;
  /** Base in protospacer orientation ("C" for CBE, "A" for ABE). */
  refBase: string;
  /** Edited base in protospacer orientation ("T" for CBE, "G" for ABE). */
  editedBase: string;
  /** True if inside core [windowStart..windowEnd]; false if only in fringe window. */
  inCoreWindow: boolean;
  impact: "silent" | "missense" | "nonsense" | "non_coding";
  aaChange?: string;
  featureName?: string;
}

export interface BaseEditingDesignOptions {
  mode: BaseEditMode;
  /** Specific base editor preset or "auto" to evaluate compatible editors. Default: "auto". */
  editorPreset?: BaseEditorPresetId;
  /** When `editorPreset === "auto"`, include PAM-relaxed SpG (NGN) & SpRY (NRN) editors alongside canonical NGG (default: true). */
  includePamRelaxed?: boolean;
  /** Target CDS feature name for `aa_mutation` or `knockout_stop`. */
  targetFeatureName?: string;
  /** Amino-acid mutation notation (e.g. "Y66H", "T65S", "Q184*") for `mode === "aa_mutation"`. */
  aaMutation?: string;
  /** 0-indexed construct position for `mode === "dna_substitution"`. */
  editPosition?: number;
  /** Desired nucleotide on construct forward strand for `mode === "dna_substitution"`. */
  altBase?: "A" | "C" | "G" | "T";
  /** Exclude candidates that cause missense or nonsense bystander edits in the core window (default: false). */
  cleanOnly?: boolean;
  /** Cloning vector preset for guide duplex oligos. */
  cloningVector?: "pX330_BbsI" | "lentiCRISPRv2_BsmBI" | "pX601_BsaI" | "none";
  /** Maximum ranked candidates to return (default: 15). */
  maxDesigns?: number;
}

export interface BaseEditingCandidate {
  id: string;
  editorId: Exclude<BaseEditorPresetId, "auto">;
  editorName: string;
  editorClass: BaseEditorClass;
  casEnzyme: HdrCasEnzymeType;
  guide: CrisprGuide;
  windowStart: number;
  windowEnd: number;
  /** 1-based position of target nucleotide inside protospacer. */
  targetSpacerPosition: number;
  /** 0-indexed construct position of target nucleotide. */
  targetConstructPosition: number;
  /** Reference base in protospacer orientation ("C" or "A"). */
  targetRefBase: string;
  /** Edited base in protospacer orientation ("T" or "G"). */
  targetEditedBase: string;
  /** Forward-strand nucleotide edit label (e.g. "C->T", "G->A", "A->G", "T->C"). */
  targetStrandEdit: string;
  /** Resulting target amino-acid change if inside a CDS (e.g. "Y67H" or "Q184*"). */
  targetAaChange?: string;
  /** For `knockout_stop` (iSTOP): 0-100% position of the induced stop codon along the CDS. */
  cdsPercentPosition?: number;
  bystanders: BaseEditBystander[];
  nonSilentBystanderCount: number;
  silentBystanderCount: number;
  /** True iff zero missense/nonsense bystanders occur inside the core editing window. */
  cleanEdit: boolean;
  /** Bystander purity score (0-100; 100 = zero bystanders in core or fringe window). */
  purityScore: number;
  /** Combined score factoring purity, on-target activity, specificity, and PAM stringency (0-100). */
  compositeScore: number;
  /** Full edited construct sequence on forward strand with the target base edit applied. */
  editedConstructSequence: string;
  warnings: string[];
}

export interface BaseEditingDesignResult {
  constructId: string;
  mode: BaseEditMode;
  requestedEditSummary: string;
  feasible: boolean;
  infeasibilityReason?: string;
  suggestedFallback?: "hdr" | "prime_editing";
  candidates: BaseEditingCandidate[];
  warnings: string[];
}
