/**
 * Canonical domain model for nucleic acid & protein constructs in pStash.
 *
 * Coordinate convention:
 * - All internal sequence coordinates are 0-indexed half-open intervals `[start, end)`.
 * - UI layers display 1-indexed inclusive intervals `[start + 1, end]`.
 * - Circular origin-wrapping features are represented either by multiple ordered
 *   `FeatureSegment` entries (e.g., `[{ start: 2500, end: 2686 }, { start: 0, end: 120 }]`)
 *   or by a segment with `start > end` normalized by helpers.
 */

export type Topology = "circular" | "linear";

export type MoleculeType = "dsDNA" | "ssDNA" | "RNA" | "protein";

export type Strand = 1 | -1 | 0;

export type SourceFormat =
  | "pstash"
  | "dna"
  | "genbank"
  | "embl"
  | "fasta"
  | "fastq"
  | "gff3"
  | "addgene"
  | "ncbi"
  | "ensembl"
  | "uniprot";

export type VerificationStatus =
  | "unverified"
  | "verified"
  | "mismatches"
  | "insufficient_coverage";

export type FeatureType =
  | "promoter"
  | "enhancer"
  | "RBS"
  | "operator"
  | "CDS"
  | "gene"
  | "terminator"
  | "polyA_signal"
  | "rep_origin"
  | "resistance"
  | "tag"
  | "signal_peptide"
  | "linker"
  | "reporter"
  | "misc_feature"
  | "misc_binding"
  | "protein_bind"
  | "primer_bind"
  | "gRNA"
  | "sgRNA_scaffold"
  | "MCS"
  | "LTR"
  | "intron"
  | "exon"
  | "ncRNA"
  | "regulatory"
  | "oriT"
  | "recombination_site"
  | "source";

export interface FeatureSegment {
  /** 0-indexed inclusive start coordinate on the construct sequence. */
  start: number;
  /** 0-indexed exclusive end coordinate on the construct sequence. */
  end: number;
}

export interface Feature {
  id: string;
  name: string;
  type: FeatureType;
  /** Ordered segments supporting spliced eukaryotic exons and circular origin-wrapping features. */
  segments: FeatureSegment[];
  strand: Strand;
  /** Semantic palette token or hex color (e.g. "#6366F1"). */
  color: string;
  notes?: string;
  /** Preserves arbitrary GenBank / SnapGene qualifiers for lossless roundtrips. */
  qualifiers?: Record<string, string[]>;
  /** NCBI genetic code table (default: 1 = Standard, 11 = Bacterial/Archaeal). */
  translationTable?: number;
  /** Optional display label override (e.g. GenBank `/label`). */
  label?: string;
}

export interface Primer {
  id: string;
  name: string;
  /** Full 5' -> 3' oligo sequence (including any non-annealing 5' tail). */
  sequence: string;
  /** Annealing region on the construct (0-indexed half-open). */
  start: number;
  end: number;
  strand: 1 | -1;
  /** Non-annealing 5' tail length in bp (Gibson overlaps, Golden Gate BsaI sites, RE tails). */
  tailLength?: number;
  /** Non-annealing 3' tail length in bp (for 5'-only secondary binding sites or U6 trailing overhangs). */
  threePrimeTailLength?: number;
  /** Whether this primer binding is a productive 3'-anchored match or a secondary 5'-only binding site. */
  bindingKind?: "3prime" | "5prime_only";
  /** Calculated melting temperature (°C) for the annealing portion. */
  tm?: number;
  /** Calculated full-length melting temperature (°C). */
  tmFull?: number;
  /** GC content percentage (0-100). */
  gcPercent?: number;
  color?: string;
  notes?: string;
  /** Optional link to an oligo in the global vault oligo library. */
  oligoId?: string;
}

export type HistoryOperation =
  | "import"
  | "create"
  | "edit"
  | "restriction_ligation"
  | "gibson_assembly"
  | "golden_gate"
  | "pcr_amplification"
  | "site_directed_mutagenesis"
  | "gateway_recombination"
  | "topo_cloning"
  | "domestication"
  | "codon_optimization"
  | "combinatorial_batch"
  | "crispr_edit"
  | "linearize"
  | "circularize";

export interface HistorySourceSpan {
  parentId: string;
  parentName: string;
  /** 0-indexed half-open span in the parent construct. */
  parentStart: number;
  parentEnd: number;
  /** 0-indexed half-open span in the resulting child construct. */
  childStart: number;
  childEnd: number;
  inverted?: boolean;
  color?: string;
}

export interface CloningHistoryNode {
  id: string;
  timestamp: string;
  operation: HistoryOperation;
  summary: string;
  /** IDs of parent constructs or history nodes used to create this node. */
  parentIds: string[];
  parentNames?: string[];
  enzymesUsed?: string[];
  primersUsed?: string[];
  /** Provenance spans mapping bases in this construct back to parent constructs. */
  sourceSpans?: HistorySourceSpan[];
  parameters?: Record<string, unknown>;
  /** Optional SnapGene-compatible ancestor snapshot metadata. */
  notes?: string;
}

export interface AlignmentVariant {
  id: string;
  /** 0-indexed reference coordinate. */
  refPos: number;
  /** 0-indexed exclusive reference end coordinate. */
  refEnd: number;
  /** 0-indexed read coordinate. */
  readPos: number;
  refBase: string;
  readBase: string;
  type: "substitution" | "insertion" | "deletion" | "ambiguous";
  impact:
    | "exact"
    | "non_coding"
    | "silent"
    | "missense"
    | "nonsense"
    | "in_frame_indel"
    | "frameshift";
  /** Feature name if this variant falls inside an annotated CDS/feature. */
  featureName?: string;
  /** Human-readable protein change notation (e.g. "Y66H", "Q88*", "K142fs"). */
  aaChange?: string;
  /** Phred quality score at the variant position if available. */
  quality?: number;
}

export interface AlignmentRecord {
  id: string;
  readName: string;
  readFormat: "ab1" | "fastq" | "fasta" | "consensus";
  strand: 1 | -1;
  /** 0-indexed half-open reference span covered by this read. */
  refStart: number;
  refEnd: number;
  /** Whether the alignment spans across the circular origin (refStart > refEnd). */
  wrapsOrigin?: boolean;
  /** Trimmed read length in bp. */
  alignedLength: number;
  /** Sequence identity percentage (0-100). */
  identityPercent: number;
  /** Mean Phred quality over the aligned region. */
  meanQuality?: number;
  variants: AlignmentVariant[];
  passed: boolean;
  /** Optional raw or relative vault path to the sequencing file. */
  sourceFile?: string;
  createdAt: string;
}

export interface CrisprGuide {
  id: string;
  /** 20-nt (or Cas-specific) protospacer sequence (5' -> 3', excluding PAM). */
  spacer: string;
  /** Adjacent PAM sequence (e.g. "AGG", "TTTC"). */
  pam: string;
  /** Cas enzyme identifier (e.g. "SpCas9", "SaCas9", "Cas12a", "SpRY"). */
  casEnzyme: string;
  /** 0-indexed start of spacer on the construct. */
  start: number;
  /** 0-indexed exclusive end of spacer on the construct. */
  end: number;
  strand: 1 | -1;
  /** 0-indexed cut position on the construct. */
  cutPosition: number;
  /** On-target efficacy score (0-100, e.g. Doench 2016 Rule Set 2). */
  onTargetScore: number;
  /** Local off-target specificity score (0-100; 100 = unique in construct/search space). */
  specificityScore: number;
  gcPercent: number;
  /** True if spacer contains a Pol III TTTT termination tract. */
  hasPolyT: boolean;
  /** Self-complementarity / hairpin warning score. */
  selfComplementarityScore?: number;
  /** Ready-to-order forward/reverse cloning oligos (e.g. CACC/AAAC for pX330). */
  cloningOligos?: {
    vector: string;
    forward: string;
    reverse: string;
  };
  /** Optional base-editing target annotations within editing window. */
  baseEditingHits?: Array<{
    editor: "CBE" | "ABE";
    spacerPosition: number;
    constructPosition: number;
    refBase: string;
    editedBase: string;
    aaChange?: string;
  }>;
  notes?: string;
}

export interface MethylationState {
  /** E. coli Dam methylase (methylates A in GATC). */
  dam: boolean;
  /** E. coli Dcm methylase (methylates inner C in CCWGG). */
  dcm: boolean;
  /** Mammalian / eukaryotic CpG methylation (methylates C in CG). */
  cpg: boolean;
}

export interface ConstructInventory {
  boxLocation?: string;
  resistance?: string[];
  strain?: string;
  concentrationNgUl?: number;
  sequenceVerified?: VerificationStatus;
  addgeneId?: string;
  ncbiAccession?: string;
}

export type GelVerificationVerdict = "PASS" | "PARTIAL_DIGEST" | "FAIL";

export interface ConstructGelVerificationSummary {
  assayId: string;
  verdict: GelVerificationVerdict;
  overallVerdict: GelVerificationVerdict;
  rawGelSha256: string;
  calibrationR2: number;
  maxAbsResidualBp: number;
  meanAbsResidualBp: number;
  maxAbsErrorPct: number;
  laneCount: number;
  verifiedAtIso: string;
  thumbnailMimeType: "image/png" | "image/webp" | "image/svg+xml";
  thumbnailSha256: string;
  summary: string;
}

export interface ConstructMetadata {
  createdAt: string;
  updatedAt: string;
  sourceFormat?: SourceFormat;
  methylation: MethylationState;
  tags: string[];
  inventory?: ConstructInventory;
  /** Structured parser diagnostics / stripped-character warnings emitted during import. */
  parseWarnings?: string[];
  /** Latest calibrated Pixelogy (`osi-live-v2`) gel verification summary & provenance digest. */
  gelVerification?: ConstructGelVerificationSummary;
  /** Preserved raw SnapGene TLV packets (base64) for unknown block lossless roundtrip. */
  preservedSnapGenePackets?: Array<{
    packetType: number;
    payloadBase64: string;
  }>;
}

export interface Construct {
  schemaVersion: "1.0.0";
  id: string;
  name: string;
  description?: string;
  topology: Topology;
  moleculeType: MoleculeType;
  /** Uppercase IUPAC sequence, 0-indexed internally (1-indexed in UI). */
  sequence: string;
  features: Feature[];
  primers: Primer[];
  /** Provenance DAG (SnapGene-compatible + richer metadata). */
  history: CloningHistoryNode[];
  /** Linked Sanger .ab1 / Nanopore verifications. */
  alignments: AlignmentRecord[];
  crisprGuides?: CrisprGuide[];
  metadata: ConstructMetadata;
}

export interface VaultMetadata {
  schemaVersion: "1.0.0";
  id: string;
  name: string;
  rootPath: string;
  createdAt: string;
  updatedAt: string;
  defaultOrganism?: "ecoli" | "human" | "mouse" | "yeast" | "cho" | "insect";
  defaultPolymerase?: "q5" | "phusion" | "taq" | "basic";
  constructCount?: number;
  oligoCount?: number;
  noteCount?: number;
  gitEnabled?: boolean;
}
