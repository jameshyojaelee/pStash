/**
 * Sanger ABIF (.ab1), Nanopore (.fastq/.fasta), pairwise/MSA alignment,
 * and whole-plasmid sequencing verification contracts.
 */

import type { AlignmentRecord, AlignmentVariant } from "./construct";

export type BaseChannel = "A" | "C" | "G" | "T";

export interface Ab1TraceData {
  fileName: string;
  sampleName?: string;
  /** Raw called nucleotide string (uppercase IUPAC). */
  sequence: string;
  /** Per-base Phred quality scores (0-93), same length as `sequence`. */
  qualities: number[];
  /** Trace array index of the fluorescence peak for each called base. */
  peakLocations: number[];
  /** 4-dye fluorescence intensity traces keyed by nucleotide channel. */
  traces: Record<BaseChannel, number[]>;
  /** Channel order reported in ABIF `FWO_1` tag (typically "GATC"). */
  channelOrder: [BaseChannel, BaseChannel, BaseChannel, BaseChannel];
  /** 0-indexed half-open Mott quality-trimmed region `[trimStart, trimEnd)`. */
  trimStart: number;
  trimEnd: number;
  meanQuality: number;
}

export interface MixedPeakCall {
  /** 0-indexed base index in the Sanger trace (`trace.sequence[readPos]`). */
  readPos: number;
  /** Fluorescence sample index (`trace.peakLocations[readPos]`). */
  sampleIndex: number;
  primaryBase: BaseChannel;
  secondaryBase: BaseChannel;
  /** IUPAC ambiguity code for the primary + secondary base pair (R, Y, S, W, K, M). */
  iupacCode: string;
  /** Ratio `secondaryHeight / primaryHeight` in `(0, 1]`. */
  secondaryRatio: number;
  primaryHeight: number;
  secondaryHeight: number;
  /** Phred quality score at `readPos`, if available. */
  phred?: number;
}

export interface MixedPeakSummary {
  /** All detected heterozygous / mixed-colony double peaks within the evaluated trace window. */
  peaks: MixedPeakCall[];
  /** First 0-indexed base position where sustained (>= 10-bp window) indel trace decomposition begins, or `null`. */
  indelOnsetPosition: number | null;
  /** Alias for `indelOnsetPosition`. */
  indelOnsetReadPos: number | null;
  /** Fraction of evaluated bases exhibiting mixed peaks (0..1). */
  mixedPeakRate: number;
  /** Number of trace bases evaluated. */
  evaluatedBases: number;
}

export interface FastqRead {
  id: string;
  description?: string;
  sequence: string;
  /** ASCII Phred+33 quality string. */
  qualityString: string;
  /** Decoded Phred quality scores. */
  qualities: number[];
}

export interface AlignmentOptions {
  /** Alignment mode: local (Smith-Waterman) or semi-global/global (Needleman-Wunsch). */
  mode?: "local" | "semi_global" | "global";
  /** Automatically test both forward and reverse-complement orientations (default: true). */
  autoOrient?: boolean;
  /** Handle circular reference wrap-around across index 0 (default: true for circular constructs). */
  circularReference?: boolean;
  /** Scoring matrix weights. */
  matchScore?: number;
  mismatchPenalty?: number;
  gapOpenPenalty?: number;
  gapExtendPenalty?: number;
  /** Band half-width for banded dynamic programming (improves speed on long Nanopore reads). */
  bandWidth?: number;
  /** Mott trimming Phred threshold for Sanger reads (default: 20). */
  trimQualityThreshold?: number;
}

export type VariantCall = AlignmentVariant;

export interface AlignmentResult {
  readName: string;
  strand: 1 | -1;
  /** 0-indexed half-open reference span. */
  refStart: number;
  refEnd: number;
  wrapsOrigin: boolean;
  /** 0-indexed half-open read span. */
  readStart: number;
  readEnd: number;
  /** Gapped aligned reference string. */
  alignedRef: string;
  /** Gapped aligned read string. */
  alignedRead: string;
  /** Midline match indicator ("|" match, "." mismatch, " " gap). */
  matchLine: string;
  score: number;
  identityPercent: number;
  matches: number;
  mismatches: number;
  insertions: number;
  deletions: number;
  variants: VariantCall[];
}

export interface CoverageInterval {
  start: number;
  end: number;
  depth: number;
}

export type VerificationScope = "whole_construct" | "target_intervals";

export interface TargetInterval {
  /** 0-indexed inclusive start coordinate on the construct sequence. */
  start: number;
  /** 0-indexed exclusive end coordinate on the construct sequence. */
  end: number;
  /** Optional human-readable label (e.g. "eGFP insert", "5' junction"). */
  label?: string;
}

export interface TargetIntervalCoverage {
  /** 0-indexed inclusive start coordinate on the construct sequence. */
  start: number;
  /** 0-indexed exclusive end coordinate on the construct sequence. */
  end: number;
  /** Optional label inherited from `TargetInterval`. */
  label?: string;
  /** Number of bases within this interval covered at >= 1x depth. */
  coveredBases: number;
  /** Total length in bp of this target interval. */
  length: number;
  /** Percentage of bases in this interval covered at >= 1x depth (0-100). */
  coveragePercent: number;
  /** Contiguous 0-indexed half-open intervals within this target region with 0x coverage. */
  uncoveredIntervals: Array<{ start: number; end: number }>;
}

export interface VerificationReport {
  constructId: string;
  constructName: string;
  constructLength: number;
  verifiedAt: string;
  /** Overall pass/fail verdict (true iff coverage >= threshold and 0 high-confidence coding/sequence discrepancies). */
  passed: boolean;
  status: "verified" | "mismatches" | "insufficient_coverage";
  /** Fraction of construct covered by >= 1 aligned read (0-100%). */
  coveragePercent: number;
  /** Per-base or interval coverage map for circular coverage ring rendering. */
  coverageIntervals: CoverageInterval[];
  /** Individual aligned reads / consensus records. */
  alignments: AlignmentRecord[];
  /** Consolidated deduplicated variants across all reads. */
  variants: VariantCall[];
  /** Count of variants by functional impact. */
  impactSummary: {
    silent: number;
    missense: number;
    nonsense: number;
    inFrameIndel: number;
    frameshift: number;
    nonCoding: number;
  };
  /** Human-readable verification summary (e.g. "100% identity across 2,686 bp (4/4 reads passed)"). */
  summary: string;
}

export interface MsaResult {
  sequences: Array<{
    id: string;
    name: string;
    alignedSequence: string;
  }>;
  consensus: string;
  /** Per-column conservation fraction (0.0 - 1.0). */
  conservation: number[];
  alignmentLength: number;
}

export type ContigAssemblyMode = "auto" | "reference_guided" | "de_novo";

export interface ContigReadPlacement {
  traceIndex: number;
  readName: string;
  fileName: string;
  strand: 1 | -1;
  contigStart: number;
  contigEnd: number;
  wrapsOrigin: boolean;
  trimStart: number;
  trimEnd: number;
  trimmedLength: number;
  meanQuality: number;
  identityToConsensus: number;
  alignedSequence: string;
  rawReadPosByContigPos: number[];
}

export interface ContigConflict {
  id: string;
  contigPos: number;
  refPos?: number;
  consensusBase: string;
  reason: "high_q_disagreement" | "mixed_peak" | "indel_conflict" | "low_quality";
  observations: Array<{
    traceIndex: number;
    readName: string;
    strand: 1 | -1;
    base: string;
    quality: number;
    rawReadPos: number;
    mixedPeakIupac?: string;
  }>;
}

export interface AssembledContig {
  id: string;
  name: string;
  sequence: string;
  consensusQualities: number[];
  depthByBase: number[];
  topology: "circular" | "linear";
  isCircularClosed: boolean;
  circularOverlapBp: number;
  meanDepth: number;
  minDepth: number;
  meanQuality: number;
  coveredPercent: number;
  gaps: Array<{ start: number; end: number }>;
  reads: ContigReadPlacement[];
  conflicts: ContigConflict[];
}

export interface SangerContigReport {
  mode: "reference_guided" | "de_novo";
  createdAt: string;
  totalTraces: number;
  placedTraces: number;
  unplacedTraces: Array<{
    traceIndex: number;
    readName: string;
    fileName: string;
    reason: string;
  }>;
  contigs: AssembledContig[];
  primaryContig: AssembledContig | null;
  referenceComparison?: VerificationReport;
  summary: string;
}
