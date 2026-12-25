/**
 * Registration of all 56 typed, Zod-validated pStash MCP tools.
 *
 * Every tool wraps deterministic `@pstash/bio-core` algorithms, reads/writes
 * safely via `VaultManager`, and emits non-blocking live updates via `SyncBridge`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  type AssembledContig,
  type CanvasCallout,
  type CloningPart,
  type CodonOptimizeOptions,
  type Construct,
  type ExportFormat,
  type Feature,
  type GoldenGateEnzyme,
  type MigrationCategory,
  type NanoporeReadInput,
  type PolymeraseId,
  type ProteaseId,
  type TargetOrganism,
  type TopoTaMode,
  GoogleWorkspaceClient,
  NotionClient,
  analyzeAntibody,
  analyzeChromatogramQc,
  analyzeGrowthCurve,
  analyzeHeteroDimer,
  assembleSangerContig,
  contigToConstruct,
  analyzeProtein,
  analyzeQpcrDdCt,
  analyzeSecondaryStructure,
  autoAnnotateConstruct,
  buildConstructNotionPayload,
  buildElnNotionPayload,
  buildGoogleDocHtml,
  buildPlasmidSheetRows,
  bytesToBase64,
  calculatePairTa,
  calculateTm,
  cloneGibsonAssembly,
  cloneGoldenGate,
  cloneRestrictionLigation,
  composeCloningPlan,
  computeChargeTitrationCurve,
  computeHydropathyProfile,
  createBaseConstruct,
  createBioProposal,
  deleteRange,
  designBaseEditing,
  designCrisprGuides,
  designHdrDonors,
  designMutagenesis,
  designPcrPrimers,
  designPrimeEditing,
  diagnoseConstruct,
  diffConstructs,
  digestProteinWithProteases,
  domesticateSequence,
  exportCircularMapSvg,
  exportConstructPdf,
  exportLinearMapSvg,
  exportPrimerOrder,
  fetchAddgenePlasmid,
  fetchEnsemblGene,
  fetchIgemPart,
  fetchNcbiGenBank,
  fetchUniProtEntry,
  findOrfs,
  findPrimerBindingSites,
  findRestrictionSites,
  fitDoseResponse4PL,
  foldRnaMfe,
  gcContent,
  insertSequence,
  isCas13Enzyme,
  mergeMigrationBundle,
  migrateFromFiles,
  normalizeSequence,
  optimizeCodons,
  parsePlateTable,
  predictSecondaryStructure,
  recommendDiagnosticDigests,
  redactSecrets,
  replaceRange,
  resolveEnzymes,
  rotateOrigin,
  runCombinatorialBatch,
  runLocalBlast,
  screenForSynthesis,
  searchMotif,
  serializeConstruct,
  simulateAgaroseGel,
  EXPERIMENT_STRATEGIES,
  VENDOR_BUCKETS,
  VendorOrderError,
  checkTwistLimits,
  exportIdtEblocksPlateCsv,
  exportIdtGblocksCsv,
  exportIdtOligoOrder,
  exportIdtOpoolsCsv,
  exportTwistClonalManifestTsv,
  exportTwistFasta,
  exportTwistUploadCsv,
  formatTwistLimitsTsv,
  matchInventory,
  normalizeVendorOligoSequence,
  parseExperimentTable,
  parseInventorySnapshot,
  planExperimentOrders,
  planIdtOligoOrder,
  type ExperimentOrderSpec,
  type InventoryKind,
  type InventoryRecord,
  type ReuseCandidate,
  type VendorSequenceEntry,
  simulateDigest,
  simulateGatewayBP,
  simulateGatewayLR,
  simulatePcr,
  simulateTopoTaCloning,
  sliceCircular,
  translateDna,
  translateFeature,
  verifySangerTraces,
  verifyWholePlasmid,
} from "@pstash/bio-core";
import {
  LimsDatabase,
  createDefaultLimsDatabase,
  exportEchoWorklistCsv,
  exportHamiltonWorklistCsv,
  exportOpentronsPython,
  generateZplLabels,
  type LiquidTransferTask,
  type SchemaFieldValue,
} from "@pstash/lims-core";
import type { PStashPrivacyTier } from "../server";
import type { SyncBridge } from "../sync-bridge";
import {
  type VaultManager,
  atomicWriteFileSync,
  formatFromFilename,
  sanitizeFilename,
} from "../vault-io";

export const ALL_TOOL_NAMES = [
  "vault_list_constructs",
  "construct_get",
  "construct_create",
  "construct_edit_sequence",
  "construct_search_motif",
  "construct_export",
  "construct_auto_annotate",
  "construct_find_orfs",
  "construct_find_restriction_sites",
  "construct_simulate_digest",
  "construct_simulate_gel",
  "protein_analyze",
  "clone_restriction_ligation",
  "clone_gibson_assembly",
  "clone_golden_gate",
  "sequence_domesticate",
  "pcr_design_primers",
  "pcr_amplify",
  "mutagenesis_design",
  "clone_combinatorial_batch",
  "oligo_thermodynamics",
  "verify_sanger_ab1",
  "verify_whole_plasmid",
  "crispr_design_guides",
  "codon_optimize",
  "construct_diff",
  "vault_migrate_import",
  "clone_gateway",
  "clone_topo_ta",
  "protein_analyze_digest",
  "construct_export_pdf",
  "lims_registry_search",
  "lims_registry_register",
  "lims_inventory_locate",
  "lims_export_worklist",
  "ui_get_active_context",
  "ui_focus_range",
  "ui_add_callout",
  "construct_diagnose",
  "construct_propose_edit",
  "cloning_compose_plan",
  "notion_sync",
  "google_workspace_sync",
  "db_fetch_public_sequence",
  "sequence_blast_local",
  "construct_synthesis_screen",
  "crispr_design_prime_editing",
  "protein_analyze_antibody",
  "rna_fold_mfe",
  "assay_analyze_plate",
  "assemble_sanger_contig",
  "notion_sync_database",
  "order_export_vendor_sheet",
  "order_plan_experiment",
  "crispr_design_hdr",
  "crispr_design_base_editing",
  "construct_find_primer_binding_sites",
  "chromatogram_qc",
  "construct_recommend_diagnostic_digest",
] as const;

export type PStashToolName = (typeof ALL_TOOL_NAMES)[number];

const READ_ONLY_LOCAL: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ADDITIVE_LOCAL: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const WRITE_DESTRUCTIVE_LOCAL: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const WRITE_DESTRUCTIVE_IDEMPOTENT_LOCAL: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};

export const TOOL_ANNOTATIONS: Record<PStashToolName, ToolAnnotations> = {
  vault_list_constructs: READ_ONLY_LOCAL,
  construct_get: READ_ONLY_LOCAL,
  construct_create: WRITE_DESTRUCTIVE_LOCAL,
  construct_edit_sequence: WRITE_DESTRUCTIVE_LOCAL,
  construct_search_motif: READ_ONLY_LOCAL,
  construct_export: WRITE_DESTRUCTIVE_IDEMPOTENT_LOCAL,
  construct_auto_annotate: WRITE_DESTRUCTIVE_IDEMPOTENT_LOCAL,
  construct_find_orfs: READ_ONLY_LOCAL,
  construct_find_restriction_sites: READ_ONLY_LOCAL,
  construct_simulate_digest: READ_ONLY_LOCAL,
  construct_simulate_gel: READ_ONLY_LOCAL,
  protein_analyze: READ_ONLY_LOCAL,
  clone_restriction_ligation: WRITE_ADDITIVE_LOCAL,
  clone_gibson_assembly: WRITE_ADDITIVE_LOCAL,
  clone_golden_gate: WRITE_ADDITIVE_LOCAL,
  sequence_domesticate: WRITE_ADDITIVE_LOCAL,
  pcr_design_primers: READ_ONLY_LOCAL,
  pcr_amplify: WRITE_ADDITIVE_LOCAL,
  mutagenesis_design: WRITE_ADDITIVE_LOCAL,
  clone_combinatorial_batch: WRITE_ADDITIVE_LOCAL,
  oligo_thermodynamics: READ_ONLY_LOCAL,
  verify_sanger_ab1: WRITE_DESTRUCTIVE_IDEMPOTENT_LOCAL,
  verify_whole_plasmid: READ_ONLY_LOCAL,
  crispr_design_guides: READ_ONLY_LOCAL,
  codon_optimize: WRITE_DESTRUCTIVE_LOCAL,
  construct_diff: READ_ONLY_LOCAL,
  vault_migrate_import: WRITE_DESTRUCTIVE_LOCAL,
  clone_gateway: WRITE_ADDITIVE_LOCAL,
  clone_topo_ta: WRITE_ADDITIVE_LOCAL,
  protein_analyze_digest: READ_ONLY_LOCAL,
  construct_export_pdf: WRITE_DESTRUCTIVE_IDEMPOTENT_LOCAL,
  lims_registry_search: READ_ONLY_LOCAL,
  lims_registry_register: WRITE_ADDITIVE_LOCAL,
  lims_inventory_locate: READ_ONLY_LOCAL,
  lims_export_worklist: READ_ONLY_LOCAL,
  ui_get_active_context: READ_ONLY_LOCAL,
  ui_focus_range: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  ui_add_callout: WRITE_ADDITIVE_LOCAL,
  construct_diagnose: READ_ONLY_LOCAL,
  construct_propose_edit: WRITE_ADDITIVE_LOCAL,
  cloning_compose_plan: WRITE_ADDITIVE_LOCAL,
  notion_sync: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  google_workspace_sync: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  db_fetch_public_sequence: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
  sequence_blast_local: READ_ONLY_LOCAL,
  construct_synthesis_screen: READ_ONLY_LOCAL,
  crispr_design_prime_editing: READ_ONLY_LOCAL,
  protein_analyze_antibody: READ_ONLY_LOCAL,
  rna_fold_mfe: READ_ONLY_LOCAL,
  assay_analyze_plate: READ_ONLY_LOCAL,
  assemble_sanger_contig: WRITE_DESTRUCTIVE_LOCAL,
  notion_sync_database: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
  order_export_vendor_sheet: WRITE_DESTRUCTIVE_IDEMPOTENT_LOCAL,
  order_plan_experiment: WRITE_ADDITIVE_LOCAL,
  crispr_design_hdr: READ_ONLY_LOCAL,
  crispr_design_base_editing: READ_ONLY_LOCAL,
  construct_find_primer_binding_sites: READ_ONLY_LOCAL,
  chromatogram_qc: READ_ONLY_LOCAL,
  construct_recommend_diagnostic_digest: READ_ONLY_LOCAL,
};

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) ni++;
  }
  return ni === needle.length;
}

function findClosestKey(
  unknownKey: string,
  declaredKeys: readonly string[],
  maxDistance = 3,
): string | undefined {
  const lowerUnknown = unknownKey.toLowerCase();
  let bestKey: string | undefined;
  let bestDist = maxDistance + 1;
  for (const key of declaredKeys) {
    const dist = levenshteinDistance(lowerUnknown, key.toLowerCase());
    if (dist < bestDist) {
      bestDist = dist;
      bestKey = key;
    }
  }
  if (bestDist <= maxDistance) {
    return bestKey;
  }

  // Fallback for common camelCase abbreviations (e.g. `reverseComp` / `revComp` -> `reverseComplement`)
  if (lowerUnknown.length >= 4) {
    let prefixCandidate: string | undefined;
    let prefixLenDiff = Number.POSITIVE_INFINITY;
    for (const key of declaredKeys) {
      const lk = key.toLowerCase();
      if (lk.startsWith(lowerUnknown) || (lk.length >= 4 && lowerUnknown.startsWith(lk))) {
        const diff = Math.abs(lk.length - lowerUnknown.length);
        if (diff < prefixLenDiff) {
          prefixLenDiff = diff;
          prefixCandidate = key;
        }
      }
    }
    if (prefixCandidate) return prefixCandidate;

    let subseqCandidate: string | undefined;
    let subseqLenDiff = Number.POSITIVE_INFINITY;
    for (const key of declaredKeys) {
      const lk = key.toLowerCase();
      if (
        lk.length > lowerUnknown.length &&
        lk.slice(0, 3) === lowerUnknown.slice(0, 3) &&
        isOrderedSubsequence(lowerUnknown, lk)
      ) {
        const diff = lk.length - lowerUnknown.length;
        if (diff < subseqLenDiff) {
          subseqLenDiff = diff;
          subseqCandidate = key;
        }
      }
    }
    if (subseqCandidate) return subseqCandidate;
  }

  return undefined;
}

interface UntrustedTextRef {
  trust: "untrusted";
  field: string;
  ref: string;
  sha256: string;
  byteLength: number;
}

function makeUntrustedTextRef(field: string, ref: string, text: string): UntrustedTextRef {
  return {
    trust: "untrusted",
    field,
    ref,
    sha256: crypto.createHash("sha256").update(text, "utf8").digest("hex"),
    byteLength: Buffer.byteLength(text, "utf8"),
  };
}

const OrganismEnum = z.enum(["ecoli", "human", "mouse", "yeast", "cho", "insect"]);
const PolymeraseEnum = z.enum(["q5", "phusion", "taq", "basic"]);
const GoldenGateEnzymeEnum = z.enum(["BsaI", "BsmBI", "BbsI", "Esp3I", "SapI", "PaqCI"]);
const CasEnzymeEnum = z.enum([
  "SpCas9",
  "SaCas9",
  "Cas12a",
  "SpRY",
  "xCas9",
  "RfxCas13d",
  "LwaCas13a",
  "PspCas13b",
]);
const HdrCasEnzymeEnum = z.enum(["SpCas9", "SaCas9", "Cas12a", "SpRY", "xCas9"]);
const BaseEditorPresetEnum = z.enum([
  "auto",
  "BE4max",
  "YE1-BE4max",
  "ABE8e",
  "CBE-SpG",
  "ABE-SpG",
  "CBE-SpRY",
  "ABE8e-SpRY",
  "SaBE4",
  "SaABE8e",
]);

const KNOWN_DNA_LADDER_IDS = [
  "neb_1kb_plus",
  "neb_1kb",
  "neb_100bp",
  "thermo_generuler_1kb_plus",
  "lambda_hindiii",
] as const;

const KNOWN_DNA_LADDER_SET = new Set<string>(KNOWN_DNA_LADDER_IDS);
const VALID_OLIGO_SEQ_RE = /^[ACGTURYKMSWBDHVN]+$/i;
const VALID_PROTEIN_SEQ_RE = /^[ACDEFGHIKLMNPQRSTVWYBXZJUO*]+$/i;
const VALID_RNA_SEQ_RE = /^[ACGTU]+$/i;

function assertKnownEnzymes(enzymes: readonly string[]): void {
  const unknown = enzymes.filter((name) => resolveEnzymes([name]).length === 0);
  if (unknown.length > 0) {
    throw new Error(
      `Unknown restriction enzyme(s): ${unknown.join(", ")}. Verify spelling against REBASE (e.g. EcoRI, HindIII, BsaI).`,
    );
  }
}

function assertKnownLadder(ladderId: string): void {
  if (!KNOWN_DNA_LADDER_SET.has(ladderId)) {
    throw new Error(
      `Unknown DNA ladder "${ladderId}". Known ladders: ${KNOWN_DNA_LADDER_IDS.join(", ")}.`,
    );
  }
}

function assertValidOligoSequence(seq: string, label: string): string {
  const cleaned = seq.replace(/\s+/g, "").toUpperCase();
  if (cleaned.length < 5 || !VALID_OLIGO_SEQ_RE.test(cleaned)) {
    throw new Error(
      `Invalid ${label} "${seq}". Expected an IUPAC nucleotide sequence of at least 5 valid bases (A/C/G/T/U/R/Y/K/M/S/W/B/D/H/V/N).`,
    );
  }
  return cleaned;
}

function assertValidProteinSequence(seq: string, label: string, minLength = 1): string {
  const cleaned = seq.replace(/\s+/g, "").toUpperCase();
  const residueCount = cleaned.replace(/\*/g, "").length;
  if (residueCount < minLength || !VALID_PROTEIN_SEQ_RE.test(cleaned)) {
    throw new Error(
      `Invalid ${label}: expected at least ${minLength} valid amino-acid residue(s) (A-Z / *).`,
    );
  }
  return cleaned;
}

function assertValidRnaSequence(seq: string, minLength = 6): string {
  const cleaned = seq.replace(/\s+/g, "").toUpperCase();
  if (cleaned.length < minLength || !VALID_RNA_SEQ_RE.test(cleaned)) {
    throw new Error(
      `Invalid RNA sequence "${seq}". Expected at least ${minLength} valid RNA/DNA nucleotide bases (A, C, G, U, T).`,
    );
  }
  return cleaned;
}

function assertExportFormatCompatible(construct: Construct, format: ExportFormat | "svg"): void {
  if (construct.moleculeType === "protein" && (format === "dna" || format === "rna")) {
    throw new Error(
      `Cannot export protein construct "${construct.name}" to nucleotide format "${format}". Use "prot", "fasta", "genbank", "pstash", or "svg".`,
    );
  }
  if (construct.moleculeType !== "protein" && format === "prot") {
    throw new Error(
      `Cannot export ${construct.moleculeType} construct "${construct.name}" as a SnapGene protein (.prot) file.`,
    );
  }
  if (construct.moleculeType === "RNA" && format === "dna") {
    throw new Error(
      `Cannot export RNA construct "${construct.name}" as a SnapGene DNA (.dna) file. Use "rna" (.rna), "fasta", "genbank", or "pstash" instead.`,
    );
  }
}

function replaceFastaExtWithPstash(filePath: string): string {
  return filePath.replace(/\.(fasta|fas|fna|faa|fa)$/i, ".pstash.json");
}

function resolveRichMetadataSaveTarget(
  vault: VaultManager,
  loaded: {
    absolutePath: string;
    relativePath: string;
    sourceRecordIndex?: number;
  },
  explicitOutputPath: string | undefined,
  hasRichMetadata: boolean,
): {
  relativePath: string | undefined;
  format: ExportFormat | undefined;
  sourceRecordIndex: number | undefined;
  warning: string | undefined;
} {
  const defaultRel =
    vault.isInsideVault(loaded.absolutePath) || vault.allowExternalPaths
      ? loaded.relativePath
      : undefined;
  const targetRel = explicitOutputPath ?? defaultRel;
  if (targetRel && hasRichMetadata && formatFromFilename(targetRel) === "fasta") {
    const pstashPath = replaceFastaExtWithPstash(targetRel);
    return {
      relativePath: pstashPath,
      format: "pstash",
      sourceRecordIndex: undefined,
      warning: `FASTA format cannot store features or alignments; saved construct to "${pstashPath}" instead and left "${targetRel}" untouched.`,
    };
  }
  const sameFile = !explicitOutputPath || explicitOutputPath === loaded.relativePath;
  return {
    relativePath: targetRel,
    format: undefined,
    sourceRecordIndex: sameFile ? loaded.sourceRecordIndex : undefined,
    warning: undefined,
  };
}

function optimizeConstructFeature(
  construct: Construct,
  feat: Feature,
  options: Omit<CodonOptimizeOptions, "cdsStart" | "cdsEnd" | "cdsStrand">,
) {
  if (feat.segments.length === 0) {
    throw new Error(`Feature "${feat.name}" on "${construct.name}" has no coordinate segments.`);
  }
  const cdsStart = feat.segments[0].start;
  const cdsEnd = feat.segments[feat.segments.length - 1].end;
  const cdsStrand: 1 | -1 = feat.strand === -1 ? -1 : 1;
  // Isolate the matched feature so optimizeCodons always extracts & splices its exact segments and strand
  const isolated: Construct = {
    ...construct,
    features: [feat],
  };
  const result = optimizeCodons(isolated, {
    ...options,
    cdsStart,
    cdsEnd,
    cdsStrand,
  });
  if (result.updatedConstruct) {
    result.updatedConstruct = {
      ...result.updatedConstruct,
      features: construct.features,
    };
  }
  return result;
}

function validateLinearOrCircularRange(
  construct: Construct,
  start: number,
  end: number,
  label: string,
): void {
  const len = construct.sequence.length;
  if (start < 0 || start > len || end < 0 || end > len) {
    throw new Error(
      `${label} coordinates [${start}, ${end}) are out of bounds for construct "${construct.name}" of length ${len}.`,
    );
  }
  if (construct.topology === "linear" && start > end) {
    throw new Error(
      `Invalid linear ${label} range [${start}, ${end}): start (${start}) cannot exceed end (${end}) for linear construct "${construct.name}".`,
    );
  }
}

function assertDnaConstruct(construct: Construct, toolName: string): void {
  if (construct.moleculeType === "protein" || construct.moleculeType === "RNA") {
    throw new Error(
      `Tool "${toolName}" requires a DNA construct, but "${construct.name}" has moleculeType "${construct.moleculeType}".`,
    );
  }
}

function assertNucleicConstruct(construct: Construct, toolName: string): void {
  if (construct.moleculeType === "protein") {
    throw new Error(
      `Tool "${toolName}" requires a DNA or RNA construct, but "${construct.name}" is a protein construct.`,
    );
  }
}

const CloningPartInputSchema = z
  .object({
    construct: z.string().describe("Construct name, ID, or path inside the vault"),
    start: z.number().int().min(0).optional().describe("Optional 0-indexed start coordinate"),
    end: z.number().int().min(0).optional().describe("Optional 0-indexed exclusive end coordinate"),
    reverseComplement: z.boolean().optional().describe("Reverse-complement this part"),
    label: z.string().optional().describe("Optional display label for provenance/primers"),
  })
  .strict();

function okResult(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errResult(error: unknown) {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = redactSecrets(rawMessage);
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ ok: false, error: message }, null, 2),
      },
    ],
  };
}

function resolveCloningPart(
  vault: VaultManager,
  input: z.infer<typeof CloningPartInputSchema>,
  toolName = "cloning",
): CloningPart {
  const { construct } = vault.loadConstruct(input.construct);
  assertDnaConstruct(construct, toolName);
  return {
    construct,
    start: input.start,
    end: input.end,
    reverseComplement: input.reverseComplement,
    label: input.label,
  };
}

function vaultInventory(vault: VaultManager, warnings: string[]): InventoryRecord[] {
  const out: InventoryRecord[] = [];
  for (const o of vault.readOligos()) {
    out.push({ id: `vault-oligo:${o.id}`, name: o.name, sequence: o.sequence, kind: "oligo", source: "vault:oligos", location: o.boxLocation });
  }
  for (const summary of vault.listConstructs()) {
    if (summary.moleculeType === "protein") continue;
    const ref =
      summary.recordCount > 1
        ? `${summary.relativePath}#${summary.recordIndex}`
        : summary.relativePath;
    try {
      const { construct } = vault.loadConstruct(ref);
      out.push({ id: `vault:${summary.id}`, name: summary.name, sequence: construct.sequence, kind: "construct", source: "vault", location: ref, topology: construct.topology });
    } catch (e) {
      warnings.push(`vault construct ${ref} skipped in reuse check: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

function orderItemNameSeqKey(name: string, sequence: string, kind: InventoryKind = "fragment"): string {
  const clean = sequence.replace(/\s+/g, "");
  if (kind === "oligo") {
    try {
      return `${name}\0${normalizeVendorOligoSequence(clean)}`;
    } catch {
      return `${name}\0${clean.toUpperCase()}`;
    }
  }
  return `${name}\0${clean.toUpperCase()}`;
}

function normalizeExportFormat(fmt: string): ExportFormat | "svg" {
  switch (fmt.toLowerCase()) {
    case "gb":
    case "gbk":
    case "genbank":
      return "genbank";
    case "fa":
    case "fasta":
      return "fasta";
    case "pstash":
    case "pstash.json":
    case "json":
      return "pstash";
    case "dna":
      return "dna";
    case "rna":
      return "rna";
    case "prot":
      return "prot";
    case "ape":
      return "ape";
    case "embl":
      return "embl";
    case "gff":
    case "gff3":
      return "gff3";
    case "svg":
      return "svg";
    default:
      throw new Error(`Unsupported export format "${fmt}"`);
  }
}

function findFeatureByName(construct: Construct, name: string) {
  const lower = name.trim().toLowerCase();
  const exactName = construct.features.filter((f) => f.name.toLowerCase() === lower);
  if (exactName.length === 1) return exactName[0];
  if (exactName.length > 1) {
    throw new Error(
      `Ambiguous feature name "${name}" on "${construct.name}": matched ${exactName.length} features (${exactName.map((f) => `${f.name}@${(f.segments[0]?.start ?? 0) + 1}`).join(", ")}).`,
    );
  }

  const exactLabel = construct.features.filter((f) => f.label?.toLowerCase() === lower);
  if (exactLabel.length === 1) return exactLabel[0];
  if (exactLabel.length > 1) {
    throw new Error(
      `Ambiguous feature label "${name}" on "${construct.name}": matched ${exactLabel.length} features.`,
    );
  }

  const partial = construct.features.filter((f) => f.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new Error(
      `Ambiguous feature query "${name}" on "${construct.name}": matches multiple features (${partial.map((f) => f.name).join(", ")}). Specify an exact feature name.`,
    );
  }
  return undefined;
}

export function registerAllTools(
  server: McpServer,
  vault: VaultManager,
  sync: SyncBridge,
  options?: { privacyTier?: PStashPrivacyTier },
): void {
  const privacyTier: PStashPrivacyTier = options?.privacyTier ?? "summary_only";
  const isSummaryOnly = privacyTier === "summary_only" || privacyTier === "strict_offline";
  const isStrictOffline = privacyTier === "strict_offline";

  const redactPath = (p: string): string => {
    if (!isSummaryOnly) return p;
    if (vault.isInsideVault(p)) {
      return path.relative(vault.rootDir, p).split(path.sep).join("/");
    }
    return path.basename(p);
  };

  const assertOnlineAllowed = (toolName: string): void => {
    if (isStrictOffline) {
      throw new Error(
        `STRICT_OFFLINE_BLOCKED: Tool "${toolName}" requires external network access, which is disabled under privacyTier "strict_offline".`,
      );
    }
  };

  const assertCloudSyncAllowed = (toolName: string): void => {
    assertOnlineAllowed(toolName);
    if (isSummaryOnly) {
      throw new Error(
        `SUMMARY_ONLY_CLOUD_EGRESS_BLOCKED: Tool "${toolName}" transmits vault data to external cloud APIs and is disabled under default privacyTier "summary_only". Set PSTASH_PRIVACY_TIER=open_local_default to explicitly allow cloud sync.`,
      );
    }
  };

  const redactConstructForInlineExport = (src: Construct): Construct => {
    const FREE_TEXT_QUALIFIER_KEYS = new Set([
      "note",
      "notes",
      "comment",
      "comments",
      "description",
      "function",
      "experiment",
      "inference",
    ]);
    return {
      ...src,
      description: undefined,
      features: src.features.map((f) => {
        let safeQualifiers: Record<string, string[]> | undefined;
        if (f.qualifiers) {
          const nextQ: Record<string, string[]> = {};
          for (const [k, vals] of Object.entries(f.qualifiers)) {
            if (!FREE_TEXT_QUALIFIER_KEYS.has(k.trim().toLowerCase())) {
              nextQ[k] = vals;
            }
          }
          if (Object.keys(nextQ).length > 0) {
            safeQualifiers = nextQ;
          }
        }
        return {
          ...f,
          notes: undefined,
          qualifiers: safeQualifiers,
        };
      }),
      primers: src.primers.map((p) => ({
        ...p,
        notes: undefined,
      })),
      metadata: {
        ...src.metadata,
        customFields: undefined,
        preservedSnapGenePackets: src.metadata.preservedSnapGenePackets?.filter(
          (pkt) => pkt.packetType !== 0x06,
        ),
      },
    };
  };

  const strictSchemasByTool = new Map<string, z.ZodTypeAny>();
  const origRegisterTool = server.registerTool.bind(server);

  function makeZodSchemaDeepStrict(schema: z.ZodTypeAny): z.ZodTypeAny {
    if (schema instanceof z.ZodObject) {
      const nextShape: Record<string, z.ZodTypeAny> = {};
      for (const [k, v] of Object.entries(schema.shape as Record<string, z.ZodTypeAny>)) {
        nextShape[k] = makeZodSchemaDeepStrict(v);
      }
      return new z.ZodObject({
        ...schema._def,
        shape: () => nextShape,
        unknownKeys: "strict",
      });
    }
    if (schema instanceof z.ZodArray) {
      return new z.ZodArray({
        ...schema._def,
        type: makeZodSchemaDeepStrict(schema.element),
      });
    }
    if (schema instanceof z.ZodOptional) {
      return new z.ZodOptional({
        ...schema._def,
        innerType: makeZodSchemaDeepStrict(schema._def.innerType),
      });
    }
    if (schema instanceof z.ZodNullable) {
      return new z.ZodNullable({
        ...schema._def,
        innerType: makeZodSchemaDeepStrict(schema._def.innerType),
      });
    }
    if (schema instanceof z.ZodDefault) {
      return new z.ZodDefault({
        ...schema._def,
        innerType: makeZodSchemaDeepStrict(schema._def.innerType),
      });
    }
    if (schema instanceof z.ZodReadonly) {
      return new z.ZodReadonly({
        ...schema._def,
        innerType: makeZodSchemaDeepStrict(schema._def.innerType),
      });
    }
    if (schema instanceof z.ZodCatch) {
      return new z.ZodCatch({
        ...schema._def,
        innerType: makeZodSchemaDeepStrict(schema._def.innerType),
      });
    }
    if (schema instanceof z.ZodEffects) {
      return new z.ZodEffects({
        ...schema._def,
        schema: makeZodSchemaDeepStrict(schema._def.schema),
      });
    }
    if (schema instanceof z.ZodPipeline) {
      return new z.ZodPipeline({
        ...schema._def,
        in: makeZodSchemaDeepStrict(schema._def.in),
        out: makeZodSchemaDeepStrict(schema._def.out),
      });
    }
    if (schema instanceof z.ZodRecord) {
      return new z.ZodRecord({
        ...schema._def,
        valueType: makeZodSchemaDeepStrict(schema._def.valueType),
      });
    }
    if (schema instanceof z.ZodTuple) {
      return new z.ZodTuple({
        ...schema._def,
        items: (schema._def.items as z.ZodTypeAny[]).map((it) =>
          makeZodSchemaDeepStrict(it),
        ) as never,
        rest: schema._def.rest ? makeZodSchemaDeepStrict(schema._def.rest) : null,
      });
    }
    if (schema instanceof z.ZodUnion) {
      return new z.ZodUnion({
        ...schema._def,
        options: (
          schema._def.options as readonly [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]
        ).map((opt) => makeZodSchemaDeepStrict(opt)) as unknown as [
          z.ZodTypeAny,
          z.ZodTypeAny,
          ...z.ZodTypeAny[],
        ],
      });
    }
    if (schema instanceof z.ZodDiscriminatedUnion) {
      const strictOptions = (schema.options as z.ZodObject<z.ZodRawShape>[]).map(
        (opt) => makeZodSchemaDeepStrict(opt) as z.ZodObject<z.ZodRawShape>,
      );
      const optionsMap = new Map<unknown, z.ZodObject<z.ZodRawShape>>();
      for (const opt of strictOptions) {
        const discSchema = unwrapZodSchema(opt.shape[schema.discriminator]);
        if (discSchema instanceof z.ZodLiteral) {
          optionsMap.set(discSchema.value, opt);
        } else if (discSchema instanceof z.ZodEnum) {
          for (const v of discSchema.options) optionsMap.set(v, opt);
        }
      }
      return new z.ZodDiscriminatedUnion({
        ...schema._def,
        options: strictOptions as never,
        optionsMap: optionsMap as never,
      });
    }
    if (schema instanceof z.ZodIntersection) {
      return new z.ZodIntersection({
        ...schema._def,
        left: makeZodSchemaDeepStrict(schema._def.left),
        right: makeZodSchemaDeepStrict(schema._def.right),
      });
    }
    return schema;
  }

  interface UnknownArgHit {
    path: string;
    closest?: string;
  }

  function unwrapZodSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
    let cur: z.ZodTypeAny = schema;
    while (true) {
      if (cur instanceof z.ZodOptional || cur instanceof z.ZodNullable) {
        cur = cur.unwrap();
      } else if (
        cur instanceof z.ZodDefault ||
        cur instanceof z.ZodReadonly ||
        cur instanceof z.ZodCatch
      ) {
        cur = cur._def.innerType;
      } else if (cur instanceof z.ZodEffects) {
        cur = cur._def.schema;
      } else if (cur instanceof z.ZodBranded) {
        cur = cur._def.type;
      } else if (cur instanceof z.ZodPipeline) {
        cur = cur._def.in;
      } else {
        return cur;
      }
    }
  }

  function collectUnknownSchemaArguments(
    rawSchema: z.ZodTypeAny,
    value: unknown,
    pathPrefix: string,
    out: UnknownArgHit[],
  ): void {
    if (value === undefined || value === null) return;
    const schema = unwrapZodSchema(rawSchema);
    if (schema instanceof z.ZodObject) {
      if (typeof value !== "object" || Array.isArray(value)) return;
      const shape = schema.shape as Record<string, z.ZodTypeAny>;
      const declaredKeys = Object.keys(shape);
      const declaredSet = new Set(declaredKeys);
      for (const [key, childVal] of Object.entries(value as Record<string, unknown>)) {
        const fullPath = pathPrefix ? `${pathPrefix}.${key}` : key;
        if (!declaredSet.has(key)) {
          out.push({
            path: fullPath,
            closest: findClosestKey(key, declaredKeys, 3),
          });
        } else {
          collectUnknownSchemaArguments(shape[key], childVal, fullPath, out);
        }
      }
      return;
    }
    if (schema instanceof z.ZodArray && Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const elemPath = `${pathPrefix}[${i}]`;
        collectUnknownSchemaArguments(schema.element, value[i], elemPath, out);
      }
      return;
    }
    if (schema instanceof z.ZodTuple && Array.isArray(value)) {
      const items = schema._def.items as z.ZodTypeAny[];
      const rest = schema._def.rest as z.ZodTypeAny | null;
      for (let i = 0; i < value.length; i++) {
        const elemSchema = i < items.length ? items[i] : rest;
        if (elemSchema) {
          collectUnknownSchemaArguments(elemSchema, value[i], `${pathPrefix}[${i}]`, out);
        }
      }
      return;
    }
    if (schema instanceof z.ZodRecord) {
      if (typeof value !== "object" || Array.isArray(value)) return;
      for (const [key, childVal] of Object.entries(value as Record<string, unknown>)) {
        const fullPath = pathPrefix ? `${pathPrefix}.${key}` : key;
        collectUnknownSchemaArguments(schema._def.valueType, childVal, fullPath, out);
      }
      return;
    }
    if (schema instanceof z.ZodDiscriminatedUnion) {
      if (typeof value !== "object" || Array.isArray(value)) return;
      const discVal = (value as Record<string, unknown>)[schema.discriminator];
      const matchedOpt = schema.optionsMap.get(discVal as never) as z.ZodTypeAny | undefined;
      if (matchedOpt) {
        collectUnknownSchemaArguments(matchedOpt, value, pathPrefix, out);
      }
      return;
    }
    if (schema instanceof z.ZodUnion) {
      if (typeof value !== "object" || Array.isArray(value)) return;
      const options = (schema._def.options as z.ZodTypeAny[]).map(unwrapZodSchema);
      if (options.length > 0 && options.every((opt) => opt instanceof z.ZodObject)) {
        let bestHits: UnknownArgHit[] | undefined;
        for (const opt of options) {
          const candidateHits: UnknownArgHit[] = [];
          collectUnknownSchemaArguments(opt, value, pathPrefix, candidateHits);
          if (candidateHits.length === 0) return;
          if (!bestHits || candidateHits.length < bestHits.length) {
            bestHits = candidateHits;
          }
        }
        if (bestHits) out.push(...bestHits);
      }
      return;
    }
    if (schema instanceof z.ZodIntersection) {
      const left = unwrapZodSchema(schema._def.left);
      const right = unwrapZodSchema(schema._def.right);
      if (
        left instanceof z.ZodObject &&
        right instanceof z.ZodObject &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        const mergedShape: Record<string, z.ZodTypeAny> = {
          ...(left.shape as Record<string, z.ZodTypeAny>),
          ...(right.shape as Record<string, z.ZodTypeAny>),
        };
        collectUnknownSchemaArguments(z.object(mergedShape).strict(), value, pathPrefix, out);
      }
    }
  }

  // Enforce closed-schema validation (additionalProperties: false) & MCP safety annotations on all tools
  (server as unknown as { registerTool: typeof server.registerTool }).registerTool = ((
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: unknown;
      outputSchema?: unknown;
      annotations?: ToolAnnotations;
      _meta?: Record<string, unknown>;
    },
    cb: unknown,
  ) => {
    const rawInputSchema = config.inputSchema;
    let strictInputSchema = rawInputSchema;
    if (
      rawInputSchema &&
      typeof rawInputSchema === "object" &&
      !(rawInputSchema instanceof z.ZodType)
    ) {
      const shape = rawInputSchema as z.ZodRawShape;
      const strictObj = makeZodSchemaDeepStrict(z.object(shape));
      strictSchemasByTool.set(name, strictObj);
      strictInputSchema = strictObj;
    } else if (rawInputSchema instanceof z.ZodObject) {
      const strictObj = makeZodSchemaDeepStrict(rawInputSchema);
      strictSchemasByTool.set(name, strictObj);
      strictInputSchema = strictObj;
    } else {
      const emptyStrict = z.object({}).strict();
      strictSchemasByTool.set(name, emptyStrict);
    }

    const annotations = config.annotations ?? TOOL_ANNOTATIONS[name as PStashToolName];
    return origRegisterTool(
      name,
      {
        ...config,
        inputSchema: strictInputSchema,
        annotations,
      } as never,
      cb as never,
    );
  }) as typeof server.registerTool;

  // Intercept top-level and nested unknown/misspelled arguments before tool execution to return structured error.v1
  const serverInternal = server as unknown as {
    validateToolInput: (tool: unknown, args: unknown, toolName: string) => Promise<unknown>;
  };
  const origValidateToolInput = serverInternal.validateToolInput.bind(server);
  serverInternal.validateToolInput = async (
    tool: unknown,
    args: unknown,
    toolName: string,
  ): Promise<unknown> => {
    const toolSchema = strictSchemasByTool.get(toolName);
    if (
      toolSchema &&
      args !== undefined &&
      args !== null &&
      typeof args === "object" &&
      !Array.isArray(args)
    ) {
      const hits: UnknownArgHit[] = [];
      collectUnknownSchemaArguments(toolSchema, args, "", hits);
      if (hits.length > 0) {
        const unknownArguments = hits.map((h) => h.path);
        const did_you_mean: Record<string, string> = {};
        for (const h of hits) {
          if (h.closest) {
            did_you_mean[h.path] = h.closest;
          }
        }
        throw new Error(
          JSON.stringify(
            {
              ok: false,
              schemaVersion: "error.v1",
              code: "UNKNOWN_ARGUMENT",
              executed: false,
              tool: toolName,
              unknownArguments,
              did_you_mean,
              didYouMean: did_you_mean,
              error: `Unknown argument(s) for tool "${toolName}": ${unknownArguments.join(", ")}.`,
            },
            null,
            2,
          ),
        );
      }
    }
    return origValidateToolInput(tool, args, toolName);
  };

  try {
  // 1. vault_list_constructs
  server.registerTool(
    "vault_list_constructs",
    {
      title: "List Vault Constructs",
      description:
        "List all sequence constructs (.pstash.json, .dna, .gb, .ape, .fa, .embl, .gff3) in the pStash vault with optional folder, tag, or text filters.",
      inputSchema: {
        folder: z.string().optional().describe("Optional subfolder relative to vault root"),
        tag: z.string().optional().describe("Filter constructs by metadata tag"),
        query: z.string().optional().describe("Case-insensitive substring search across name/id/path"),
      },
    },
    async (args) => {
      try {
        const rawConstructs = vault.listConstructs(args);
        const constructs = isSummaryOnly
          ? rawConstructs.map(({ absolutePath: _abs, ...rest }) => rest)
          : rawConstructs;
        return okResult({
          ok: true,
          ...(isSummaryOnly ? { privacyTier } : { vaultPath: vault.rootDir }),
          count: constructs.length,
          constructs,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 2. construct_get
  server.registerTool(
    "construct_get",
    {
      title: "Get Construct",
      description:
        "Load a construct from the vault by name, ID, or file path, returning metadata, features, primers, history, and optionally the full or sliced sequence.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or file path"),
        includeSequence: z
          .boolean()
          .optional()
          .default(true)
          .describe("Include full nucleotide/protein sequence (default: true)"),
        start: z.number().int().min(0).optional().describe("Optional 0-indexed slice start"),
        end: z.number().int().min(0).optional().describe("Optional 0-indexed exclusive slice end"),
      },
    },
    async (args) => {
      try {
        const loaded = vault.loadConstruct(args.construct);
        const c = loaded.construct;
        let seq: string | undefined;
        if (args.start !== undefined || args.end !== undefined) {
          const sliceStart = args.start ?? 0;
          const sliceEnd = args.end ?? c.sequence.length;
          validateLinearOrCircularRange(c, sliceStart, sliceEnd, "Slice");
          if (args.includeSequence) {
            seq =
              c.topology === "circular"
                ? sliceCircular(c.sequence, sliceStart, sliceEnd, "circular")
                : c.sequence.slice(sliceStart, sliceEnd);
          }
        } else if (args.includeSequence) {
          seq = c.sequence;
        }

        if (isSummaryOnly) {
          const untrustedRefs: UntrustedTextRef[] = [];
          if (c.description && c.description.trim().length > 0) {
            untrustedRefs.push(
              makeUntrustedTextRef(
                "description",
                `untrusted://construct/${c.id}/description`,
                c.description,
              ),
            );
          }
          const sanitizedFeatures = c.features.map((feat, idx) => {
            if (feat.notes && feat.notes.trim().length > 0) {
              untrustedRefs.push(
                makeUntrustedTextRef(
                  `features[${idx}].notes`,
                  `untrusted://construct/${c.id}/feature/${feat.id}/notes`,
                  feat.notes,
                ),
              );
              const { notes: _notes, ...rest } = feat;
              return rest;
            }
            return feat;
          });
          const sanitizedPrimers = c.primers.map((primer, idx) => {
            if (primer.notes && primer.notes.trim().length > 0) {
              untrustedRefs.push(
                makeUntrustedTextRef(
                  `primers[${idx}].notes`,
                  `untrusted://construct/${c.id}/primer/${primer.id}/notes`,
                  primer.notes,
                ),
              );
              const { notes: _notes, ...rest } = primer;
              return rest;
            }
            return primer;
          });
          const { description: _desc, ...constructWithoutDesc } = c;
          return okResult({
            ok: true,
            privacyTier,
            relativePath: loaded.relativePath,
            ...(loaded.sourceRecordCount && loaded.sourceRecordCount > 1
              ? {
                  sourceRecordIndex: loaded.sourceRecordIndex,
                  sourceRecordCount: loaded.sourceRecordCount,
                }
              : {}),
            construct: {
              ...constructWithoutDesc,
              features: sanitizedFeatures,
              primers: sanitizedPrimers,
              sequence: seq,
              sequenceLength: c.sequence.length,
              gcPercent:
                c.moleculeType === "protein" ? undefined : Number(gcContent(c.sequence).toFixed(2)),
            },
            untrusted: {
              trust: "untrusted" as const,
              redacted: true,
              refs: untrustedRefs,
            },
          });
        }

        return okResult({
          ok: true,
          relativePath: loaded.relativePath,
          absolutePath: loaded.absolutePath,
          ...(loaded.sourceRecordCount && loaded.sourceRecordCount > 1
            ? {
                sourceRecordIndex: loaded.sourceRecordIndex,
                sourceRecordCount: loaded.sourceRecordCount,
              }
            : {}),
          construct: {
            ...c,
            sequence: seq,
            sequenceLength: c.sequence.length,
            gcPercent:
              c.moleculeType === "protein" ? undefined : Number(gcContent(c.sequence).toFixed(2)),
          },
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 3. construct_create
  server.registerTool(
    "construct_create",
    {
      title: "Create Construct",
      description:
        "Create a new canonical pStash construct from a sequence, save it to the vault, and notify any live desktop window.",
      inputSchema: {
        name: z.string().min(1).describe("Construct name"),
        sequence: z.string().min(1).describe("DNA, RNA, or protein sequence"),
        topology: z.enum(["circular", "linear"]).optional().default("circular"),
        moleculeType: z.enum(["dsDNA", "ssDNA", "RNA", "protein"]).optional().default("dsDNA"),
        description: z.string().optional(),
        tags: z.array(z.string()).optional(),
        folder: z.string().optional().describe("Optional vault subfolder"),
        format: z
          .enum(["pstash", "dna", "rna", "prot", "genbank", "ape", "fasta", "embl", "gff3"])
          .optional()
          .default("pstash"),
        autoAnnotate: z
          .boolean()
          .optional()
          .default(false)
          .describe("Automatically run common-feature annotation on creation"),
        overwrite: z
          .boolean()
          .optional()
          .default(false)
          .describe("Allow overwriting an existing construct file with the same path (default: false)"),
      },
    },
    async (args) => {
      try {
        const cleanedSeq = normalizeSequence(args.sequence, args.moleculeType);
        if (!cleanedSeq) {
          throw new Error("Sequence contains no valid residues after normalization.");
        }
        let construct = createBaseConstruct({
          name: args.name,
          description: args.description,
          sequence: cleanedSeq,
          topology: args.topology,
          moleculeType: args.moleculeType,
          tags: args.tags ?? [],
        });

        assertExportFormatCompatible(construct, args.format);

        const target = vault.resolveSaveTargetPath(construct.name, {
          folder: args.folder,
          format: args.format,
        });
        if (fs.existsSync(target.absolutePath) && !args.overwrite) {
          throw new Error(
            `Construct file "${target.relativePath}" already exists; pass overwrite: true or choose a different name.`,
          );
        }

        let annotatedFeatureCount = 0;
        if (args.autoAnnotate && construct.moleculeType !== "protein") {
          const ann = autoAnnotateConstruct(construct);
          construct = ann.construct;
          annotatedFeatureCount = ann.newFeatures.length;
        }

        const saved = vault.saveConstruct(construct, {
          folder: args.folder,
          format: args.format,
        });
        sync.emitConstructCreated(construct, saved.absolutePath, true);

        return okResult({
          ok: true,
          id: construct.id,
          name: construct.name,
          length: construct.sequence.length,
          topology: construct.topology,
          moleculeType: construct.moleculeType,
          gcPercent:
            construct.moleculeType === "protein"
              ? undefined
              : Number(gcContent(construct.sequence).toFixed(2)),
          annotatedFeatureCount,
          relativePath: saved.relativePath,
          ...(isSummaryOnly ? {} : { absolutePath: saved.absolutePath }),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 4. construct_edit_sequence
  server.registerTool(
    "construct_edit_sequence",
    {
      title: "Edit Construct Sequence",
      description:
        "Perform circular-aware feature-preserving edits (insert, delete, replace, or rotate_origin) on a vault construct.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        operation: z.enum(["insert", "delete", "replace", "rotate_origin"]),
        position: z.number().int().min(0).optional().describe("0-indexed position for insert or rotate_origin"),
        start: z.number().int().min(0).optional().describe("0-indexed start for delete/replace"),
        end: z.number().int().min(0).optional().describe("0-indexed exclusive end for delete/replace"),
        sequence: z.string().optional().describe("Inserted or replacement sequence"),
        save: z.boolean().optional().default(true),
        outputPath: z.string().optional().describe("Optional alternative vault output path"),
      },
    },
    async (args) => {
      try {
        const loaded = vault.loadConstruct(args.construct);
        const target = loaded.construct;
        const seqLen = target.sequence.length;
        let updated: Construct;
        let summary: string;

        switch (args.operation) {
          case "insert": {
            const pos = args.position ?? args.start;
            if (pos === undefined || args.sequence === undefined) {
              throw new Error("insert requires `position` and `sequence`.");
            }
            if (pos < 0 || pos > seqLen) {
              throw new Error(
                `Insert position ${pos} is out of bounds for construct "${target.name}" of length ${seqLen} (valid range: 0..${seqLen}).`,
              );
            }
            const cleanInsert = normalizeSequence(args.sequence, target.moleculeType);
            if (!cleanInsert) {
              throw new Error(
                `Insert sequence "${args.sequence}" contains no valid ${target.moleculeType} residues.`,
              );
            }
            updated = insertSequence(target, pos, cleanInsert);
            summary = `Inserted ${cleanInsert.length} ${target.moleculeType === "protein" ? "aa" : "bp"} at position ${pos}`;
            break;
          }
          case "delete": {
            if (args.start === undefined || args.end === undefined) {
              throw new Error("delete requires `start` and `end`.");
            }
            validateLinearOrCircularRange(target, args.start, args.end, "Delete");
            updated = deleteRange(target, args.start, args.end);
            summary = `Deleted range [${args.start}, ${args.end})`;
            break;
          }
          case "replace": {
            if (args.start === undefined || args.end === undefined || args.sequence === undefined) {
              throw new Error("replace requires `start`, `end`, and `sequence`.");
            }
            validateLinearOrCircularRange(target, args.start, args.end, "Replace");
            const cleanRep = normalizeSequence(args.sequence, target.moleculeType);
            if (args.sequence.length > 0 && !cleanRep) {
              throw new Error(
                `Replacement sequence "${args.sequence}" contains no valid ${target.moleculeType} residues.`,
              );
            }
            updated = replaceRange(target, args.start, args.end, cleanRep);
            summary = `Replaced [${args.start}, ${args.end}) with ${cleanRep.length} ${target.moleculeType === "protein" ? "aa" : "bp"}`;
            break;
          }
          case "rotate_origin": {
            const pos = args.position ?? args.start;
            if (pos === undefined) {
              throw new Error("rotate_origin requires `position`.");
            }
            if (pos < 0 || (seqLen > 0 ? pos >= seqLen : pos > 0)) {
              throw new Error(
                `Origin rotation position ${pos} is out of bounds for construct "${target.name}" of length ${seqLen} (valid range: 0..${Math.max(0, seqLen - 1)}).`,
              );
            }
            updated = rotateOrigin(target, pos);
            summary = `Rotated circular origin to ${pos}`;
            break;
          }
        }

        let savedPath = loaded.relativePath;
        if (args.save) {
          const targetRel =
            args.outputPath ??
            (vault.isInsideVault(loaded.absolutePath) || vault.allowExternalPaths
              ? loaded.relativePath
              : undefined);
          const sameFile = !args.outputPath || args.outputPath === loaded.relativePath;
          const saved = vault.saveConstruct(updated, {
            relativePath: targetRel,
            sourceRecordIndex: sameFile ? loaded.sourceRecordIndex : undefined,
          });
          savedPath = saved.relativePath;
          sync.emitConstructUpdated(updated, saved.absolutePath, summary);
        }

        return okResult({
          ok: true,
          summary,
          name: updated.name,
          oldLength: loaded.construct.sequence.length,
          newLength: updated.sequence.length,
          featureCount: updated.features.length,
          savedPath: args.save ? savedPath : undefined,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 5. construct_search_motif
  server.registerTool(
    "construct_search_motif",
    {
      title: "Search Sequence Motif",
      description:
        "Search a construct for IUPAC nucleotide motifs, regular expressions, or 6-frame translated protein motifs with circular wrap-around support.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        query: z.string().min(1).describe("IUPAC pattern, regex, or amino acid query"),
        mode: z.enum(["iupac", "regex", "protein"]).optional().default("iupac"),
        strand: z.union([z.literal("both"), z.literal(1), z.literal(-1)]).optional().default("both"),
        maxMismatches: z.number().int().min(0).max(5).optional().default(0),
        allowOverlaps: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        const matches = searchMotif(construct, args.query, {
          mode: args.mode,
          strand: args.strand,
          maxMismatches: args.maxMismatches,
          allowOverlaps: args.allowOverlaps,
        });
        return okResult({
          ok: true,
          constructName: construct.name,
          query: args.query,
          mode: args.mode,
          matchCount: matches.length,
          matches,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 6. construct_export
  server.registerTool(
    "construct_export",
    {
      title: "Export Construct",
      description:
        "Export a construct to SnapGene (.dna/.rna/.prot), GenBank (.gb), ApE (.ape), FASTA (.fa), EMBL (.embl), GFF3 (.gff3), pStash (.pstash.json), or publication SVG (.svg).",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        format: z
          .enum(["dna", "rna", "prot", "gb", "genbank", "ape", "fa", "fasta", "embl", "gff3", "pstash", "svg"])
          .describe("Target export format"),
        outputPath: z.string().optional().describe("Optional output path (relative to vault or absolute)"),
        theme: z.enum(["dark", "light"]).optional().default("light").describe("SVG theme"),
        mapType: z.enum(["circular", "linear"]).optional().describe("SVG map layout (defaults to construct topology)"),
        includeContent: z
          .boolean()
          .optional()
          .describe("Include exported text/base64 content in tool response (default: true when no outputPath)"),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        const normalized = normalizeExportFormat(args.format);
        assertExportFormatCompatible(construct, normalized);

        const renderExportPayload = (targetConstruct: Construct): {
          data: string | Uint8Array;
          isBinary: boolean;
        } => {
          if (normalized === "svg") {
            const layout = args.mapType ?? targetConstruct.topology;
            const svg =
              layout === "circular"
                ? exportCircularMapSvg(targetConstruct, { theme: args.theme })
                : exportLinearMapSvg(targetConstruct, { theme: args.theme });
            return { data: svg, isBinary: false };
          }
          const serialized = serializeConstruct(targetConstruct, normalized);
          return { data: serialized, isBinary: serialized instanceof Uint8Array };
        };

        const fullRendered = renderExportPayload(construct);
        let writtenPath: string | undefined;
        if (args.outputPath) {
          writtenPath = vault.writeOutputFile(args.outputPath, fullRendered.data);
        }

        const shouldInclude = args.includeContent ?? !args.outputPath;
        // Under default summary_only / strict_offline, never leak unredacted free-text notes/descriptions
        // inline in MCP tool responses (P0-PS2-1). On-disk vault writes via outputPath retain full fidelity.
        const inlineRendered =
          shouldInclude && isSummaryOnly
            ? renderExportPayload(redactConstructForInlineExport(construct))
            : fullRendered;
        const reportedData = args.outputPath ? fullRendered.data : inlineRendered.data;
        const sizeBytes =
          typeof reportedData === "string"
            ? Buffer.byteLength(reportedData, "utf8")
            : reportedData.byteLength;
        const sha256 = crypto
          .createHash("sha256")
          .update(
            typeof reportedData === "string"
              ? Buffer.from(reportedData, "utf8")
              : reportedData,
          )
          .digest("hex");

        return okResult({
          ok: true,
          constructName: construct.name,
          format: normalized,
          isBinary: inlineRendered.isBinary,
          sizeBytes,
          sha256,
          ...(isSummaryOnly && shouldInclude ? { summaryOnlyRedacted: true } : {}),
          outputPath: writtenPath ? redactPath(writtenPath) : undefined,
          ...(shouldInclude
            ? inlineRendered.isBinary
              ? { contentBase64: bytesToBase64(inlineRendered.data as Uint8Array) }
              : { content: inlineRendered.data as string }
            : {}),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 7. construct_auto_annotate
  server.registerTool(
    "construct_auto_annotate",
    {
      title: "Auto-Annotate Construct",
      description:
        "Auto-annotate a construct against the curated pStash common-features database plus any custom vault features.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        minIdentity: z.number().min(0.5).max(1).optional().default(0.95),
        minCoverage: z.number().min(0.5).max(1).optional().default(0.85),
        preserveExisting: z.boolean().optional().default(true),
        save: z.boolean().optional().default(false),
        outputPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const loaded = vault.loadConstruct(args.construct);
        assertNucleicConstruct(loaded.construct, "construct_auto_annotate");
        const customVaultFeatures = vault
          .readCustomFeatures()
          .filter((f) => f.moleculeType !== "protein")
          .map((f) => ({
            id: f.id,
            name: f.name,
            type: f.type,
            sequence: f.sequence,
            color: f.color,
            description: f.notes,
            strand: f.strand,
          }));

        const result = autoAnnotateConstruct(loaded.construct, {
          customFeatures: customVaultFeatures.length > 0 ? customVaultFeatures : undefined,
          minIdentity: args.minIdentity,
          minCoverage: args.minCoverage,
          preserveExisting: args.preserveExisting,
        });

        let savedPath: string | undefined;
        let warning: string | undefined;
        if (args.save || args.outputPath) {
          const saveTarget = resolveRichMetadataSaveTarget(
            vault,
            loaded,
            args.outputPath,
            result.construct.features.length > 0 || result.construct.alignments.length > 0,
          );
          const saved = vault.saveConstruct(result.construct, {
            relativePath: saveTarget.relativePath,
            format: saveTarget.format,
            sourceRecordIndex: saveTarget.sourceRecordIndex,
          });
          savedPath = saved.relativePath;
          warning = saveTarget.warning;
          sync.emitConstructUpdated(
            result.construct,
            saved.absolutePath,
            `Auto-annotated ${result.newFeatures.length} features`,
          );
        }

        return okResult({
          ok: true,
          constructName: result.construct.name,
          newFeatureCount: result.newFeatures.length,
          totalFeatureCount: result.construct.features.length,
          newFeatures: result.newFeatures.map((f) => ({
            name: f.name,
            type: f.type,
            strand: f.strand,
            segments: f.segments,
            color: f.color,
          })),
          savedPath,
          ...(warning ? { warning } : {}),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 8. construct_find_orfs
  server.registerTool(
    "construct_find_orfs",
    {
      title: "Find Open Reading Frames (ORFs)",
      description:
        "Scan all 6 reading frames (circular-aware) for open reading frames meeting a minimum amino-acid length.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        minAaLength: z.number().int().min(10).optional().default(75),
        startCodons: z.array(z.string()).optional().default(["ATG"]),
        table: z.number().int().min(1).max(33).optional().default(1),
        nested: z.enum(["longest", "all"]).optional().default("longest"),
        strand: z.union([z.literal("both"), z.literal(1), z.literal(-1)]).optional().default("both"),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertNucleicConstruct(construct, "construct_find_orfs");
        const orfs = findOrfs(construct, {
          minAaLength: args.minAaLength,
          startCodons: args.startCodons,
          table: args.table,
          nested: args.nested,
          strand: args.strand,
        });
        return okResult({
          ok: true,
          constructName: construct.name,
          orfCount: orfs.length,
          orfs: orfs.map((o) => ({
            start: o.start,
            end: o.end,
            strand: o.strand,
            frame: o.frame,
            lengthBp: o.lengthBp,
            lengthAa: o.lengthAa,
            startCodon: o.startCodon,
            stopCodon: o.stopCodon,
            wrapsOrigin: o.wrapsOrigin,
            proteinPreview:
              o.proteinSequence.length > 40
                ? `${o.proteinSequence.slice(0, 40)}...`
                : o.proteinSequence,
          })),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 9. construct_find_restriction_sites
  server.registerTool(
    "construct_find_restriction_sites",
    {
      title: "Find Restriction Sites",
      description:
        "Find restriction enzyme cut sites on a construct with Dam/Dcm/CpG methylation blocking and unique-cutter filtering.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        enzymes: z.array(z.string()).optional().describe("Optional list of enzyme names (default: all REBASE)"),
        uniqueOnly: z.boolean().optional().default(false),
        minCuts: z.number().int().min(0).optional(),
        maxCuts: z.number().int().min(0).optional(),
        includeBlocked: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertDnaConstruct(construct, "construct_find_restriction_sites");
        if (args.enzymes && args.enzymes.length > 0) {
          assertKnownEnzymes(args.enzymes);
        }
        const sites = findRestrictionSites(construct, {
          enzymeNames: args.enzymes,
          uniqueOnly: args.uniqueOnly,
          minCuts: args.minCuts,
          maxCuts: args.maxCuts,
          includeBlocked: args.includeBlocked,
        });
        return okResult({
          ok: true,
          constructName: construct.name,
          siteCount: sites.length,
          sites,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 10. construct_simulate_digest
  server.registerTool(
    "construct_simulate_digest",
    {
      title: "Simulate Restriction Digest",
      description:
        "Perform an in-silico restriction digest with one or more enzymes, returning fragment coordinates, lengths, overhangs, and GC%.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        enzymes: z.array(z.string()).min(1).describe("Restriction enzyme names (e.g. ['EcoRI', 'HindIII'])"),
        includeSequences: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertDnaConstruct(construct, "construct_simulate_digest");
        assertKnownEnzymes(args.enzymes);
        const fragments = simulateDigest(construct, args.enzymes);
        return okResult({
          ok: true,
          constructName: construct.name,
          enzymes: args.enzymes,
          fragmentCount: fragments.length,
          fragmentSizesBp: fragments.map((f) => f.length).sort((a, b) => b - a),
          fragments: fragments.map((f) => ({
            index: f.index,
            length: f.length,
            start: f.start,
            end: f.end,
            wrapsOrigin: f.wrapsOrigin,
            leftEnzyme: f.leftEnzyme,
            rightEnzyme: f.rightEnzyme,
            leftEnd: f.leftEnd,
            rightEnd: f.rightEnd,
            gcPercent: f.gcPercent,
            ...(args.includeSequences ? { sequence: f.sequence } : {}),
          })),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 11. construct_simulate_gel
  server.registerTool(
    "construct_simulate_gel",
    {
      title: "Simulate Virtual Agarose Gel",
      description:
        "Simulate multi-lane agarose gel electrophoresis using a Ferguson-plot mobility model with commercial DNA ladders.",
      inputSchema: {
        lanes: z
          .array(
            z
              .object({
                label: z.string(),
                construct: z.string().describe("Construct name, ID, or path"),
                enzymes: z
                  .array(z.string())
                  .optional()
                  .describe("Enzyme names to digest with; omit for undigested supercoiled/nicked lane"),
              })
              .strict(),
          )
          .min(1),
        agarosePercent: z.number().min(0.5).max(3.0).optional().default(1.0),
        voltageV: z.number().min(20).max(300).optional().default(100),
        runTimeMin: z.number().min(5).max(240).optional().default(45),
        ladderId: z.string().optional().default("neb_1kb_plus"),
      },
    },
    async (args) => {
      try {
        assertKnownLadder(args.ladderId);
        const gelLanes = args.lanes.map((lane) => {
          const { construct } = vault.loadConstruct(lane.construct);
          assertDnaConstruct(construct, "construct_simulate_gel");
          if (lane.enzymes && lane.enzymes.length > 0) {
            assertKnownEnzymes(lane.enzymes);
            return {
              label: lane.label,
              kind: "digest" as const,
              construct,
              enzymes: lane.enzymes,
            };
          }
          return {
            label: lane.label,
            kind: "undigested" as const,
            construct,
          };
        });

        const simulation = simulateAgaroseGel(gelLanes, {
          agarosePercent: args.agarosePercent,
          voltageV: args.voltageV,
          runTimeMin: args.runTimeMin,
          ladderId: args.ladderId,
          includeLadder: true,
        });

        return okResult({ ok: true, simulation });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 12. protein_analyze
  server.registerTool(
    "protein_analyze",
    {
      title: "Analyze Protein Properties",
      description:
        "Compute molecular weight (Da/kDa), isoelectric point (pI), A280 extinction coefficients, GRAVY hydropathy, instability index, aliphatic index, and net charge at pH 7.4.",
      inputSchema: {
        proteinSequence: z.string().optional().describe("Raw amino acid sequence (single-letter)"),
        construct: z.string().optional().describe("Optional construct name/path to translate from"),
        featureName: z.string().optional().describe("Optional CDS feature name inside `construct`"),
        table: z.number().int().min(1).max(33).optional().default(1),
      },
    },
    async (args) => {
      try {
        let aaSeq = args.proteinSequence?.trim() ?? "";
        let sourceLabel = "raw_protein";

        if (!aaSeq && args.construct) {
          const { construct } = vault.loadConstruct(args.construct);
          if (construct.moleculeType === "protein") {
            aaSeq = construct.sequence;
            sourceLabel = construct.name;
          } else if (args.featureName) {
            const feat = findFeatureByName(construct, args.featureName);
            if (!feat) {
              throw new Error(`Feature "${args.featureName}" not found on construct "${construct.name}".`);
            }
            aaSeq = translateFeature(construct, feat, { table: args.table, stopAtFirstStop: true });
            sourceLabel = `${construct.name}:${feat.name}`;
          } else {
            aaSeq = translateDna(construct.sequence, { table: args.table, stopAtFirstStop: true });
            sourceLabel = construct.name;
          }
        }

        if (!aaSeq) {
          throw new Error("Provide either `proteinSequence` or `construct` (with optional `featureName`).");
        }
        aaSeq = assertValidProteinSequence(aaSeq, "proteinSequence", 1);

        const analysis = analyzeProtein(aaSeq);
        return okResult({
          ok: true,
          source: sourceLabel,
          analysis,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 13. clone_restriction_ligation
  server.registerTool(
    "clone_restriction_ligation",
    {
      title: "Clone via Restriction & Ligation",
      description:
        "Digest a vector and one or more inserts with restriction enzymes, verify overhang compatibility, ligate in-silico with cloning history, and save the product.",
      inputSchema: {
        vector: z.string().describe("Vector construct name, ID, or path"),
        inserts: z.array(CloningPartInputSchema).min(1),
        vectorEnzymes: z.array(z.string()).min(1),
        insertEnzymes: z.array(z.string()).optional(),
        dephosphorylateVector: z.boolean().optional().default(false),
        productName: z.string().optional(),
        save: z.boolean().optional().default(true),
        outputPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const vector = vault.loadConstruct(args.vector).construct;
        assertDnaConstruct(vector, "clone_restriction_ligation");
        assertKnownEnzymes(args.vectorEnzymes);
        if (args.insertEnzymes && args.insertEnzymes.length > 0) {
          assertKnownEnzymes(args.insertEnzymes);
        }
        const inserts = args.inserts.map((p) =>
          resolveCloningPart(vault, p, "clone_restriction_ligation"),
        );
        const result = cloneRestrictionLigation({
          vector,
          inserts,
          vectorEnzymes: args.vectorEnzymes,
          insertEnzymes: args.insertEnzymes,
          dephosphorylateVector: args.dephosphorylateVector,
          productName: args.productName,
        });

        let savedPath: string | undefined;
        if (args.save) {
          const saved = vault.saveConstruct(result.construct, { relativePath: args.outputPath });
          savedPath = saved.relativePath;
          sync.emitConstructCreated(result.construct, saved.absolutePath, true);
        }

        return okResult({
          ok: true,
          productName: result.construct.name,
          productId: result.construct.id,
          productLength: result.construct.sequence.length,
          topology: result.construct.topology,
          featureCount: result.construct.features.length,
          junctions: result.junctions,
          warnings: result.warnings,
          protocolMarkdown: result.protocolMarkdown,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 14. clone_gibson_assembly
  server.registerTool(
    "clone_gibson_assembly",
    {
      title: "Clone via Gibson / NEBuilder HiFi Assembly",
      description:
        "Design seamless Gibson/HiFi assembly primers with controlled overlap length and Tm, assemble the product construct, and generate primer orders & protocol.",
      inputSchema: {
        parts: z.array(CloningPartInputSchema).min(2),
        overlapLength: z.number().int().min(15).max(60).optional().default(25),
        targetOverlapTm: z.number().min(40).max(72).optional().default(52),
        outputTopology: z.enum(["circular", "linear"]).optional().default("circular"),
        polymerase: PolymeraseEnum.optional().default("q5"),
        productName: z.string().optional(),
        save: z.boolean().optional().default(true),
        outputPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const parts = args.parts.map((p) => resolveCloningPart(vault, p, "clone_gibson_assembly"));
        const result = cloneGibsonAssembly({
          parts,
          overlapLength: args.overlapLength,
          targetOverlapTm: args.targetOverlapTm,
          outputTopology: args.outputTopology,
          thermo: { polymerase: args.polymerase as PolymeraseId },
          productName: args.productName,
        });

        let savedPath: string | undefined;
        if (args.save) {
          const saved = vault.saveConstruct(result.construct, { relativePath: args.outputPath });
          savedPath = saved.relativePath;
          sync.emitConstructCreated(result.construct, saved.absolutePath, true);
        }

        return okResult({
          ok: true,
          productName: result.construct.name,
          productId: result.construct.id,
          productLength: result.construct.sequence.length,
          topology: result.construct.topology,
          primers: result.primers,
          primerOrders: result.primerOrders,
          junctions: result.junctions,
          warnings: result.warnings,
          protocolMarkdown: result.protocolMarkdown,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 15. clone_golden_gate
  server.registerTool(
    "clone_golden_gate",
    {
      title: "Clone via Golden Gate Assembly",
      description:
        "Design a Type IIS Golden Gate assembly (BsaI/BsmBI/BbsI/Esp3I/SapI/PaqCI) with overhang ligation fidelity scoring, optional 1-click silent domestication, tailed PCR primers, and assembled construct.",
      inputSchema: {
        backbone: CloningPartInputSchema,
        inserts: z.array(CloningPartInputSchema).min(1),
        enzyme: GoldenGateEnzymeEnum.optional().default("BsaI"),
        overhangs: z.array(z.string()).optional(),
        autoDomesticate: z.boolean().optional().default(true),
        organism: OrganismEnum.optional().default("ecoli"),
        polymerase: PolymeraseEnum.optional().default("q5"),
        productName: z.string().optional(),
        save: z.boolean().optional().default(true),
        outputPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const backbone = resolveCloningPart(vault, args.backbone, "clone_golden_gate");
        const inserts = args.inserts.map((p) => resolveCloningPart(vault, p, "clone_golden_gate"));
        const result = cloneGoldenGate({
          backbone,
          inserts,
          enzyme: args.enzyme as GoldenGateEnzyme,
          overhangs: args.overhangs,
          autoDomesticate: args.autoDomesticate,
          organism: args.organism as TargetOrganism,
          thermo: { polymerase: args.polymerase as PolymeraseId },
          productName: args.productName,
        });

        let savedPath: string | undefined;
        if (args.save) {
          const saved = vault.saveConstruct(result.construct, { relativePath: args.outputPath });
          savedPath = saved.relativePath;
          sync.emitConstructCreated(result.construct, saved.absolutePath, true);
        }

        return okResult({
          ok: true,
          productName: result.construct.name,
          productId: result.construct.id,
          productLength: result.construct.sequence.length,
          topology: result.construct.topology,
          fidelityReport: result.goldenGateReport,
          primers: result.primers,
          primerOrders: result.primerOrders,
          junctions: result.junctions,
          warnings: result.warnings,
          protocolMarkdown: result.protocolMarkdown,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 16. sequence_domesticate
  server.registerTool(
    "sequence_domesticate",
    {
      title: "Domesticate Internal Restriction Sites",
      description:
        "Eliminate internal Type IIS (or Type II) restriction sites via silent synonymous codon substitutions while preserving 100% protein translation identity.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        enzyme: z.string().optional().default("BsaI"),
        enzymes: z.array(z.string()).optional().describe("Multiple enzymes to remove simultaneously"),
        organism: OrganismEnum.optional().default("ecoli"),
        save: z.boolean().optional().default(false),
        outputPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const loaded = vault.loadConstruct(args.construct);
        assertDnaConstruct(loaded.construct, "sequence_domesticate");
        assertKnownEnzymes(args.enzymes && args.enzymes.length > 0 ? args.enzymes : [args.enzyme]);
        const result = domesticateSequence(loaded.construct, {
          enzyme: args.enzyme,
          enzymes: args.enzymes,
          organism: args.organism as TargetOrganism,
        });

        let savedPath: string | undefined;
        if (args.save || args.outputPath) {
          const saved = vault.saveConstruct(result.domesticatedConstruct, {
            relativePath: args.outputPath,
          });
          savedPath = saved.relativePath;
          sync.emitConstructCreated(result.domesticatedConstruct, saved.absolutePath, true);
        }

        return okResult({
          ok: true,
          constructName: result.domesticatedConstruct.name,
          enzyme: result.enzyme,
          organism: result.organism,
          sitesRemoved: result.sitesRemoved,
          sitesRemaining: result.sitesRemaining,
          proteinIdentityPreserved: result.proteinIdentityPreserved,
          mutations: result.mutations,
          warnings: result.warnings,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 17. pcr_design_primers
  server.registerTool(
    "pcr_design_primers",
    {
      title: "Design PCR Primers",
      description:
        "Design ranked polymerase-calibrated (Q5/Phusion/Taq) PCR primer pairs for a target region or named feature, checking hairpins, dimers, GC clamp, and off-targets.",
      inputSchema: {
        construct: z.string().describe("Template construct name, ID, or path"),
        targetStart: z.number().int().min(0).optional(),
        targetEnd: z.number().int().min(0).optional(),
        featureName: z.string().optional().describe("Optional feature name to amplify instead of start/end"),
        polymerase: PolymeraseEnum.optional().default("q5"),
        targetTm: z.number().optional(),
        forwardTail: z.string().optional(),
        reverseTail: z.string().optional(),
        maxPairs: z.number().int().min(1).max(20).optional().default(5),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertDnaConstruct(construct, "pcr_design_primers");
        let start = args.targetStart;
        let end = args.targetEnd;
        if ((start === undefined || end === undefined) && args.featureName) {
          const feat = findFeatureByName(construct, args.featureName);
          if (!feat || feat.segments.length === 0) {
            throw new Error(`Feature "${args.featureName}" not found on "${construct.name}".`);
          }
          start = feat.segments[0].start;
          end = feat.segments[feat.segments.length - 1].end;
        }
        if (start === undefined || end === undefined) {
          throw new Error("Specify either (`targetStart` and `targetEnd`) or `featureName`.");
        }

        const pairs = designPcrPrimers(construct, start, end, {
          targetTm: args.targetTm,
          forwardTail: args.forwardTail,
          reverseTail: args.reverseTail,
          thermo: { polymerase: args.polymerase as PolymeraseId },
          maxPairs: args.maxPairs,
        });

        return okResult({
          ok: true,
          constructName: construct.name,
          targetStart: start,
          targetEnd: end,
          polymerase: args.polymerase,
          pairCount: pairs.length,
          pairs,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 18. pcr_amplify
  server.registerTool(
    "pcr_amplify",
    {
      title: "Simulate In-Silico PCR Amplification",
      description:
        "Amplify a template construct with forward and reverse primers (supporting 5' tails and circular wrap-around), returning the linear amplicon construct and recommended Ta.",
      inputSchema: {
        template: z.string().describe("Template construct name, ID, or path"),
        forwardPrimer: z.string().min(10).describe("5'->3' forward primer sequence"),
        reversePrimer: z.string().min(10).describe("5'->3' reverse primer sequence"),
        polymerase: PolymeraseEnum.optional().default("q5"),
        productName: z.string().optional(),
        save: z.boolean().optional().default(false),
        outputPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const template = vault.loadConstruct(args.template).construct;
        assertDnaConstruct(template, "pcr_amplify");
        const result = simulatePcr(template, args.forwardPrimer, args.reversePrimer, {
          thermo: { polymerase: args.polymerase as PolymeraseId },
          productName: args.productName,
        });

        let savedPath: string | undefined;
        if (args.save || args.outputPath) {
          const saved = vault.saveConstruct(result.construct, { relativePath: args.outputPath });
          savedPath = saved.relativePath;
          sync.emitConstructCreated(result.construct, saved.absolutePath, true);
        }

        return okResult({
          ok: true,
          productName: result.construct.name,
          ampliconLength: result.ampliconLength,
          recommendedTa: result.recommendedTa,
          forwardTm: result.forwardTm,
          reverseTm: result.reverseTm,
          forwardBinding: result.forwardBinding,
          reverseBinding: result.reverseBinding,
          warnings: result.warnings,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 19. mutagenesis_design
  server.registerTool(
    "mutagenesis_design",
    {
      title: "Design Site-Directed Mutagenesis (SDM)",
      description:
        "Design Q5 back-to-back or QuikChange overlapping primers for substitutions, insertions, deletions, or codon-aware amino-acid mutations (e.g. Y66H on eGFP).",
      inputSchema: {
        template: z.string().describe("Template construct name, ID, or path"),
        mode: z.enum(["substitution", "insertion", "deletion", "codon_change"]),
        position: z.number().int().min(0).optional(),
        length: z.number().int().min(1).optional(),
        newSequence: z.string().optional(),
        cdsFeatureName: z.string().optional().describe("CDS feature name for codon_change mode (e.g. 'eGFP')"),
        aaMutation: z.string().optional().describe("Amino acid mutation notation (e.g. 'Y66H')"),
        strategy: z
          .enum(["q5_back_to_back", "quikchange_overlapping"])
          .optional()
          .default("q5_back_to_back"),
        organism: OrganismEnum.optional().default("ecoli"),
        polymerase: PolymeraseEnum.optional().default("q5"),
        productName: z.string().optional(),
        save: z.boolean().optional().default(true),
        outputPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const template = vault.loadConstruct(args.template).construct;
        assertDnaConstruct(template, "mutagenesis_design");
        const result = designMutagenesis(template, {
          mode: args.mode,
          position: args.position,
          length: args.length,
          newSequence: args.newSequence,
          cdsFeatureName: args.cdsFeatureName,
          aaMutation: args.aaMutation,
          strategy: args.strategy,
          organism: args.organism as TargetOrganism,
          thermo: { polymerase: args.polymerase as PolymeraseId },
          productName: args.productName,
        });

        let savedPath: string | undefined;
        if (args.save) {
          const saved = vault.saveConstruct(result.construct, { relativePath: args.outputPath });
          savedPath = saved.relativePath;
          sync.emitConstructCreated(result.construct, saved.absolutePath, true);
        }

        return okResult({
          ok: true,
          productName: result.construct.name,
          productLength: result.construct.sequence.length,
          strategy: result.strategy,
          mutationSummary: result.mutationSummary,
          codonChange: result.codonChange,
          recommendedTa: result.recommendedTa,
          forwardTm: result.forwardTm,
          reverseTm: result.reverseTm,
          primers: result.primers,
          primerOrders: result.primerOrders,
          warnings: result.warnings,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 20. clone_combinatorial_batch
  server.registerTool(
    "clone_combinatorial_batch",
    {
      title: "Run Combinatorial Batch Assembly",
      description:
        "Generate the Cartesian product of combinatorial Golden Gate or Gibson constructs across part slots with a deduplicated 96-well primer order sheet.",
      inputSchema: {
        method: z.enum(["golden_gate", "gibson"]),
        backbone: CloningPartInputSchema,
        slots: z
          .array(
            z
              .object({
                slotName: z.string(),
                parts: z.array(CloningPartInputSchema).min(1),
              })
              .strict(),
          )
          .min(1),
        goldenGateEnzyme: GoldenGateEnzymeEnum.optional().default("BsaI"),
        overlapLength: z.number().int().min(15).max(60).optional().default(25),
        organism: OrganismEnum.optional().default("ecoli"),
        namePrefix: z.string().optional(),
        saveFolder: z.string().optional().describe("Optional vault subfolder to save all generated constructs"),
        save: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const backbone = resolveCloningPart(vault, args.backbone, "clone_combinatorial_batch");
        const slots = args.slots.map((s) => ({
          slotName: s.slotName,
          parts: s.parts.map((p) => resolveCloningPart(vault, p, "clone_combinatorial_batch")),
        }));
        const result = runCombinatorialBatch({
          method: args.method,
          backbone,
          slots,
          goldenGateEnzyme: args.goldenGateEnzyme as GoldenGateEnzyme,
          overlapLength: args.overlapLength,
          organism: args.organism as TargetOrganism,
          namePrefix: args.namePrefix,
        });

        const savedPaths: string[] = [];
        const savedAbsolutePaths: string[] = [];
        if (args.save || args.saveFolder) {
          const usedRelPaths = new Set<string>();
          for (const c of result.constructs) {
            const baseStem = sanitizeFilename(c.name);
            let candidateName = `${baseStem}.pstash.json`;
            let relPath = args.saveFolder
              ? path.posix.join(args.saveFolder, candidateName)
              : candidateName;
            let suffix = 2;
            while (usedRelPaths.has(relPath.toLowerCase())) {
              candidateName = `${baseStem}_${suffix++}.pstash.json`;
              relPath = args.saveFolder
                ? path.posix.join(args.saveFolder, candidateName)
                : candidateName;
            }
            usedRelPaths.add(relPath.toLowerCase());
            const saved = vault.saveConstruct(c, { relativePath: relPath, format: "pstash" });
            savedPaths.push(saved.relativePath);
            savedAbsolutePaths.push(saved.absolutePath);
          }
          if (result.constructs[0]) {
            sync.emitConstructCreated(result.constructs[0], savedAbsolutePaths[0], false);
          }
        }

        return okResult({
          ok: true,
          totalCombinations: result.totalCombinations,
          meanFidelity: result.meanFidelity,
          constructs: result.constructs.map((c) => ({
            id: c.id,
            name: c.name,
            length: c.sequence.length,
          })),
          deduplicatedPrimerCount: result.deduplicatedPrimers.length,
          deduplicatedPrimers: result.deduplicatedPrimers,
          plateMapCsv: result.plateMapCsv,
          warnings: result.warnings,
          savedPaths: savedPaths.length > 0 ? savedPaths : undefined,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 21. oligo_thermodynamics
  server.registerTool(
    "oligo_thermodynamics",
    {
      title: "Analyze Oligo Thermodynamics",
      description:
        "Calculate SantaLucia+Owczarzy Tm, GC%, MW, ε260, hairpins, self-dimers, and optional pair Ta + hetero-dimer for 1 or 2 primers.",
      inputSchema: {
        sequence: z.string().min(5).describe("5'->3' oligo sequence"),
        pairSequence: z.string().min(5).optional().describe("Optional second oligo to evaluate pair Ta and hetero-dimer"),
        polymerase: PolymeraseEnum.optional().default("q5"),
        primerConcentrationNm: z.number().positive().optional(),
        monovalentMm: z.number().nonnegative().optional(),
        mg2Mm: z.number().nonnegative().optional(),
        dntpMm: z.number().nonnegative().optional(),
        exportOrderFormat: z
          .enum(["idt_bulk_tsv", "idt_bulk_csv", "idt_plate", "twist_csv", "genscript_csv"])
          .optional(),
      },
    },
    async (args) => {
      try {
        const cleanSeq = assertValidOligoSequence(args.sequence, "sequence");
        const cleanPairSeq =
          args.pairSequence !== undefined
            ? assertValidOligoSequence(args.pairSequence, "pairSequence")
            : undefined;
        const thermo = {
          polymerase: args.polymerase as PolymeraseId,
          primerConcentrationNm: args.primerConcentrationNm,
          monovalentMm: args.monovalentMm,
          mg2Mm: args.mg2Mm,
          dntpMm: args.dntpMm,
        };
        const tm = calculateTm(cleanSeq, thermo);
        const secondary = analyzeSecondaryStructure(cleanSeq, thermo);

        let pairAnalysis:
          | {
              tm: ReturnType<typeof calculateTm>;
              secondary: ReturnType<typeof analyzeSecondaryStructure>;
              pairTa: ReturnType<typeof calculatePairTa>;
              heteroDimer: ReturnType<typeof analyzeHeteroDimer>;
            }
          | undefined;

        if (cleanPairSeq) {
          pairAnalysis = {
            tm: calculateTm(cleanPairSeq, thermo),
            secondary: analyzeSecondaryStructure(cleanPairSeq, thermo),
            pairTa: calculatePairTa(cleanSeq, cleanPairSeq, thermo),
            heteroDimer: analyzeHeteroDimer(cleanSeq, cleanPairSeq, thermo),
          };
        }

        let orderSheet: string | undefined;
        if (args.exportOrderFormat) {
          const entries = [
            {
              name: "oligo_1",
              sequence: tm.sequence,
              length: tm.length,
              scale: "25nm" as const,
              purification: "STD" as const,
              tm: tm.tm,
              gcPercent: tm.gcPercent,
            },
            ...(pairAnalysis
              ? [
                  {
                    name: "oligo_2",
                    sequence: pairAnalysis.tm.sequence,
                    length: pairAnalysis.tm.length,
                    scale: "25nm" as const,
                    purification: "STD" as const,
                    tm: pairAnalysis.tm.tm,
                    gcPercent: pairAnalysis.tm.gcPercent,
                  },
                ]
              : []),
          ];
          orderSheet = exportPrimerOrder(entries, args.exportOrderFormat);
        }

        return okResult({
          ok: true,
          tm,
          secondary,
          pairAnalysis,
          orderSheet,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 22. verify_sanger_ab1
  server.registerTool(
    "verify_sanger_ab1",
    {
      title: "Verify Sanger Sequencing (.ab1/.scf/.ztr)",
      description:
        "Align one or more Sanger chromatogram trace files against a reference construct with Mott quality trimming, circular origin wrap-around, and CDS variant classification.",
      inputSchema: {
        reference: z.string().describe("Reference construct name, ID, or path"),
        tracePaths: z.array(z.string()).min(1).describe("Paths to .ab1, .scf, or .ztr chromatogram files"),
        minCoveragePercent: z.number().min(0).max(100).optional(),
        targetIntervals: z
          .array(
            z
              .object({
                start: z.number().int().min(0),
                end: z.number().int().min(1),
                label: z.string().optional(),
              })
              .strict(),
          )
          .optional()
          .describe("Optional required target intervals [start, end) that must be covered for verification"),
        updateConstruct: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const loaded = vault.loadConstruct(args.reference);
        assertDnaConstruct(loaded.construct, "verify_sanger_ab1");
        const traces = args.tracePaths.map((p) => vault.loadTrace(p));
        const verifyOpts: Parameters<typeof verifySangerTraces>[2] & {
          targetIntervals?: Array<{ start: number; end: number; label?: string }>;
        } = {
          minCoveragePercent: args.minCoveragePercent,
          ...(args.targetIntervals ? { targetIntervals: args.targetIntervals } : {}),
        };
        const report = verifySangerTraces(loaded.construct, traces, verifyOpts);

        let savedPath: string | undefined;
        let warning: string | undefined;
        if (args.updateConstruct) {
          const persistedVerificationStatus =
            report.status === "insufficient_coverage"
              ? ("insufficient_coverage" as unknown as typeof report.verificationStatus)
              : report.verificationStatus;
          const updated: Construct = {
            ...loaded.construct,
            alignments: [...loaded.construct.alignments, ...report.alignments],
            metadata: {
              ...loaded.construct.metadata,
              updatedAt: new Date().toISOString(),
              inventory: {
                ...loaded.construct.metadata.inventory,
                sequenceVerified: persistedVerificationStatus,
              },
            },
          };
          const saveTarget = resolveRichMetadataSaveTarget(
            vault,
            loaded,
            undefined,
            updated.features.length > 0 || updated.alignments.length > 0,
          );
          const saved = vault.saveConstruct(updated, {
            relativePath: saveTarget.relativePath,
            format: saveTarget.format,
            sourceRecordIndex: saveTarget.sourceRecordIndex,
          });
          savedPath = saved.relativePath;
          warning = saveTarget.warning;
          sync.emitConstructUpdated(updated, saved.absolutePath, "Updated Sanger verification alignments");
        }

        sync.emitVerificationCompleted(report);
        const traceQc = traces.map((t) => {
          const qc = analyzeChromatogramQc(t);
          return isSummaryOnly ? { ...qc, fileName: redactPath(qc.fileName) } : qc;
        });
        return okResult({
          ok: true,
          report,
          traceQc,
          ...(savedPath ? { savedPath } : {}),
          ...(warning ? { warning } : {}),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 23. verify_whole_plasmid
  server.registerTool(
    "verify_whole_plasmid",
    {
      title: "Verify Whole-Plasmid Sequencing (Nanopore / Plasmidsaurus)",
      description:
        "Verify a circular or linear plasmid against Plasmidsaurus assembled FASTA consensus or Nanopore FASTQ read piles, classifying every SNP/indel inside CDS features.",
      inputSchema: {
        reference: z.string().describe("Reference construct name, ID, or path"),
        readPaths: z.array(z.string()).optional().describe("Paths to .fastq, .fastq.gz, or .fasta read files"),
        inlineReads: z
          .array(
            z
              .object({
                id: z.string(),
                sequence: z.string(),
                qualities: z.array(z.number()).optional(),
              })
              .strict(),
          )
          .optional()
          .describe("Optional inline read records"),
        minCoveragePercent: z.number().min(0).max(100).optional().default(95),
        minAlleleFraction: z.number().min(0).max(1).optional().default(0.35),
        minDepth: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Minimum read depth for read-pile variant calling (defaults to adaptive up to 5)"),
        verificationMode: z.enum(["auto", "consensus", "read_pile"]).optional().default("auto"),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.reference);
        assertDnaConstruct(construct, "verify_whole_plasmid");
        const reads: NanoporeReadInput[] = [];
        for (const p of args.readPaths ?? []) {
          reads.push(...vault.loadSequencingReads(p));
        }
        for (const r of args.inlineReads ?? []) {
          reads.push(r);
        }
        if (reads.length === 0) {
          throw new Error("Provide at least one sequencing read via `readPaths` or `inlineReads`.");
        }

        const report = verifyWholePlasmid(construct, reads, {
          minCoveragePercent: args.minCoveragePercent,
          minAlleleFraction: args.minAlleleFraction,
          minDepth: args.minDepth,
          verificationMode: args.verificationMode,
        });

        sync.emitVerificationCompleted(report);
        return okResult({
          ok: true,
          report: {
            ...report,
            // Omit huge per-base depth array from compact MCP payload; preserve summary stats & intervals
            coverageByBase: undefined,
          },
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 24. crispr_design_guides
  server.registerTool(
    "crispr_design_guides",
    {
      title: "Design CRISPR Guide RNAs",
      description:
        "Scan a construct or feature for DNA-targeting (SpCas9, SaCas9, Cas12a, SpRY, xCas9) or RNA-targeting Cas13 (RfxCas13d/CasRx, LwaCas13a, PspCas13b) guide RNAs, rank by efficacy/specificity, and generate cloning duplex oligos + IVT crRNA.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        casEnzyme: CasEnzymeEnum.optional().default("SpCas9"),
        targetFeatureName: z.string().optional().describe("Restrict search to a named feature (e.g. 'eGFP')"),
        targetStart: z.number().int().min(0).optional(),
        targetEnd: z.number().int().min(0).optional(),
        maxGuides: z.number().int().min(1).max(100).optional().default(15),
        excludePolyT: z.boolean().optional().default(true),
        includeBaseEditing: z.boolean().optional().default(true),
        cloningVector: z
          .enum(["pX330_BbsI", "lentiCRISPRv2_BsmBI", "pXR003_BbsI", "pLentiRNAGuide_BsmBI", "none"])
          .optional(),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        if (isCas13Enzyme(args.casEnzyme)) {
          assertNucleicConstruct(construct, "crispr_design_guides");
        } else {
          assertDnaConstruct(construct, "crispr_design_guides");
        }
        const defaultVector = isCas13Enzyme(args.casEnzyme)
          ? args.casEnzyme === "PspCas13b"
            ? "pLentiRNAGuide_BsmBI"
            : "pXR003_BbsI"
          : "pX330_BbsI";
        const result = designCrisprGuides(construct, {
          casEnzyme: args.casEnzyme,
          targetFeatureName: args.targetFeatureName,
          targetStart: args.targetStart,
          targetEnd: args.targetEnd,
          maxGuides: args.maxGuides,
          excludePolyT: args.excludePolyT,
          includeBaseEditing: args.includeBaseEditing,
          cloningVector: args.cloningVector ?? defaultVector,
        });
        return okResult({ ok: true, result });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 25. codon_optimize
  server.registerTool(
    "codon_optimize",
    {
      title: "Codon Optimize CDS",
      description:
        "Optimize a coding sequence for a target host organism (E. coli, Human, Mouse, Yeast, CHO, Insect) while eliminating forbidden restriction sites and guaranteeing 100% protein identity.",
      inputSchema: {
        construct: z.string().optional().describe("Construct name, ID, or path"),
        sequence: z.string().optional().describe("Raw DNA coding sequence (if not using `construct`)"),
        featureName: z.string().optional().describe("Optional CDS feature name inside `construct`"),
        cdsStart: z.number().int().min(0).optional(),
        cdsEnd: z.number().int().min(0).optional(),
        organism: OrganismEnum,
        avoidEnzymes: z.array(z.string()).optional(),
        avoidMotifs: z.array(z.string()).optional(),
        maxHomopolymer: z.number().int().min(3).max(12).optional().default(5),
        seed: z.number().int().optional(),
        save: z.boolean().optional().default(false),
        outputPath: z.string().optional(),
      },
    },
    async (args) => {
      try {
        if (args.avoidEnzymes && args.avoidEnzymes.length > 0) {
          assertKnownEnzymes(args.avoidEnzymes);
        }
        let result: ReturnType<typeof optimizeCodons>;
        let loadedRef:
          | {
              absolutePath: string;
              relativePath: string;
              sourceRecordIndex?: number;
            }
          | undefined;

        if (args.construct) {
          const loaded = vault.loadConstruct(args.construct);
          assertDnaConstruct(loaded.construct, "codon_optimize");
          loadedRef = loaded;

          if (args.featureName && (args.cdsStart === undefined || args.cdsEnd === undefined)) {
            const feat = findFeatureByName(loaded.construct, args.featureName);
            if (!feat || feat.segments.length === 0) {
              throw new Error(`Feature "${args.featureName}" not found on "${loaded.construct.name}".`);
            }
            result = optimizeConstructFeature(loaded.construct, feat, {
              organism: args.organism as TargetOrganism,
              avoidEnzymes: args.avoidEnzymes,
              avoidMotifs: args.avoidMotifs,
              maxHomopolymer: args.maxHomopolymer,
              seed: args.seed,
            });
          } else {
            result = optimizeCodons(loaded.construct, {
              organism: args.organism as TargetOrganism,
              avoidEnzymes: args.avoidEnzymes,
              avoidMotifs: args.avoidMotifs,
              maxHomopolymer: args.maxHomopolymer,
              cdsStart: args.cdsStart,
              cdsEnd: args.cdsEnd,
              seed: args.seed,
            });
          }
        } else if (args.sequence) {
          result = optimizeCodons(args.sequence, {
            organism: args.organism as TargetOrganism,
            avoidEnzymes: args.avoidEnzymes,
            avoidMotifs: args.avoidMotifs,
            maxHomopolymer: args.maxHomopolymer,
            cdsStart: args.cdsStart,
            cdsEnd: args.cdsEnd,
            seed: args.seed,
          });
        } else {
          throw new Error("Provide either `construct` or `sequence`.");
        }

        let savedPath: string | undefined;
        if ((args.save || args.outputPath) && result.updatedConstruct) {
          const targetRel =
            args.outputPath ??
            (loadedRef &&
            (vault.isInsideVault(loadedRef.absolutePath) || vault.allowExternalPaths)
              ? loadedRef.relativePath
              : undefined);
          const sameFile =
            loadedRef !== undefined &&
            (!args.outputPath || args.outputPath === loadedRef.relativePath);
          const saved = vault.saveConstruct(result.updatedConstruct, {
            relativePath: targetRel,
            sourceRecordIndex: sameFile ? loadedRef?.sourceRecordIndex : undefined,
          });
          savedPath = saved.relativePath;
          sync.emitConstructUpdated(
            result.updatedConstruct,
            saved.absolutePath,
            `Codon-optimized for ${args.organism}`,
          );
        }

        return okResult({
          ok: true,
          organism: result.organism,
          proteinIdentityVerified: result.proteinIdentityVerified,
          originalCai: result.originalCai,
          optimizedCai: result.optimizedCai,
          originalGcPercent: result.originalGcPercent,
          optimizedGcPercent: result.optimizedGcPercent,
          codonsChanged: result.codonsChanged,
          remainingForbiddenSites: result.remainingForbiddenSites,
          optimizedSequenceLength: result.optimizedSequence.length,
          optimizedSequence: result.optimizedSequence,
          warnings: result.warnings,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 26. construct_diff
  server.registerTool(
    "construct_diff",
    {
      title: "Diff Two Constructs",
      description:
        "Compute a semantic circular-aware DNA, amino-acid (CDS), and feature diff between two constructs.",
      inputSchema: {
        constructA: z.string().describe("First construct name, ID, or path"),
        constructB: z.string().describe("Second construct name, ID, or path"),
      },
    },
    async (args) => {
      try {
        const a = vault.loadConstruct(args.constructA).construct;
        const b = vault.loadConstruct(args.constructB).construct;
        const diff = diffConstructs(a, b);
        return okResult({ ok: true, diff });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 27. vault_migrate_import
  server.registerTool(
    "vault_migrate_import",
    {
      title: "Migrate & Import from SnapGene / Benchling / ApE / Geneious",
      description:
        "Batch-import constructs, custom feature libraries, enzyme sets, oligos, preferences, CRISPR guides, and lab notes from SnapGene, Benchling, ApE, or Geneious files, folders, or ZIP archives into the vault.",
      inputSchema: {
        paths: z
          .array(z.string())
          .min(1)
          .describe("File, folder, or ZIP paths to import from"),
        source: z
          .enum(["snapgene", "benchling", "ape", "geneious", "auto"])
          .optional()
          .default("auto"),
        conflictStrategy: z.enum(["skip", "rename", "overwrite"]).optional().default("skip"),
        include: z
          .array(
            z.enum([
              "constructs",
              "customFeatures",
              "enzymeSets",
              "oligos",
              "preferences",
              "crisprGuides",
              "labNotes",
            ]),
          )
          .optional(),
        extractEmbeddedPrimers: z.boolean().optional().default(false),
        dryRun: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const { entries, scannedPaths, missingPaths } = vault.collectMigrationFiles(args.paths);
        if (entries.length === 0) {
          throw new Error(
            missingPaths.length > 0
              ? `No files found. Missing paths: ${missingPaths.join(", ")}`
              : "No files discovered in the provided migration paths.",
          );
        }

        const bundle = migrateFromFiles(entries, {
          source: args.source,
          extractEmbeddedPrimers: args.extractEmbeddedPrimers,
        });

        const existingState = vault.loadExistingVaultState();
        const merged = mergeMigrationBundle(existingState, bundle, args.conflictStrategy, {
          dryRun: args.dryRun,
          include: args.include as MigrationCategory[] | undefined,
        });

        let writtenConstructs: string[] = [];
        if (!args.dryRun) {
          const folderMap = new Map<string, string>();
          for (const item of bundle.constructs) {
            if (item.folder) {
              folderMap.set(item.construct.id, item.folder);
            }
          }
          const applied = vault.applyMergedVaultState(merged.mergedState, folderMap);
          writtenConstructs = applied.writtenConstructs;
          sync.emitMigrationCompleted(vault.rootDir, bundle.source, merged.summary);
        }

        return okResult({
          ok: true,
          dryRun: args.dryRun,
          source: bundle.source,
          ...(isSummaryOnly ? { privacyTier } : { vaultPath: vault.rootDir }),
          scannedPaths: scannedPaths.map((p) => redactPath(path.resolve(p))),
          missingPaths,
          counts: merged.summary.counts,
          renamedItems: merged.summary.renamedItems,
          writtenConstructs: args.dryRun ? undefined : writtenConstructs,
          diagnostics: merged.diagnostics,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // Helper for vault-scoped LIMS persistence (.pstash/lims.json)
  const loadVaultLims = (): { db: LimsDatabase; filePath: string } => {
    const filePath = path.join(vault.rootDir, ".pstash", "lims.json");
    if (fs.existsSync(filePath)) {
      const rawBytes = fs.readFileSync(filePath);
      try {
        return { db: LimsDatabase.fromJSON(rawBytes.toString("utf8")), filePath };
      } catch (err) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const quarantinePath = `${filePath}.corrupt.${stamp}`;
        atomicWriteFileSync(quarantinePath, new Uint8Array(rawBytes), 0o600);
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(
          `LIMS_CORRUPT: Failed to parse "${path.basename(filePath)}" (${reason}). Quarantined damaged file to "${path.basename(quarantinePath)}" (0600) and refused to reset to default LIMS database.`,
        );
      }
    }
    return { db: createDefaultLimsDatabase(), filePath };
  };
  const saveVaultLims = (db: LimsDatabase, filePath: string): void => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    atomicWriteFileSync(filePath, db.toJSON(), 0o600);
  };

  // 28. clone_gateway
  server.registerTool(
    "clone_gateway",
    {
      title: "Gateway BP / LR / MultiSite Recombination",
      description:
        "Simulate Gateway BP Clonase (attB x attP -> attL entry clone) or LR / MultiSite LR Clonase (attL x attR -> attB expression clone) with ccdB check and attB primer design.",
      inputSchema: {
        reaction: z.enum(["BP", "LR"]).describe("Gateway BP or LR recombination"),
        insert: z.string().optional().describe("Insert construct name/path (for BP)"),
        entryClones: z.array(z.string()).optional().describe("1–4 entry clone names/paths (for LR / MultiSite LR)"),
        vector: z.string().describe("Donor vector (BP) or Destination vector (LR)"),
        outputName: z.string().optional(),
        addKozak: z.boolean().optional().default(false),
        save: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const vec = vault.loadConstruct(args.vector).construct;
        assertDnaConstruct(vec, "clone_gateway");
        const result =
          args.reaction === "BP"
            ? (() => {
                if (!args.insert) throw new Error("`insert` is required for Gateway BP.");
                const ins = vault.loadConstruct(args.insert).construct;
                assertDnaConstruct(ins, "clone_gateway");
                return simulateGatewayBP({
                  insert: ins,
                  donorVector: vec,
                  outputName: args.outputName,
                  addKozak: args.addKozak,
                });
              })()
            : (() => {
                if (!args.entryClones || args.entryClones.length === 0) {
                  throw new Error("`entryClones` (1-4 entries) is required for Gateway LR.");
                }
                const entries = args.entryClones.map((c) => {
                  const entry = vault.loadConstruct(c).construct;
                  assertDnaConstruct(entry, "clone_gateway");
                  return entry;
                });
                return simulateGatewayLR({
                  entryClones: entries,
                  destinationVector: vec,
                  outputName: args.outputName,
                });
              })();

        let savedPath: string | undefined;
        if (args.save) {
          const saved = vault.saveConstruct(result.construct);
          savedPath = saved.relativePath;
          sync.emitConstructCreated(result.construct, saved.absolutePath, true);
        }
        return okResult({
          ok: true,
          reaction: result.reaction,
          constructName: result.construct.name,
          lengthBp: result.construct.sequence.length,
          ccdBRemoved: result.ccdBRemoved,
          inFrameAcrossScars: result.inFrameAcrossScars,
          scarSites: result.scarSites,
          primerOrders: result.primerOrders,
          warnings: result.warnings,
          protocolMarkdown: result.protocolMarkdown,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 29. clone_topo_ta
  server.registerTool(
    "clone_topo_ta",
    {
      title: "TOPO & TA Cloning",
      description:
        "Simulate TOPO TA, Zero Blunt TOPO, Directional TOPO (5'-CACC), or TA Ligation with orientation-discriminating diagnostic restriction digest ranking.",
      inputSchema: {
        mode: z.enum(["topo_ta", "zero_blunt", "directional_topo", "ta_ligation"]).default("topo_ta"),
        insert: z.string().describe("Insert construct name/path"),
        vector: z.string().describe("Vector construct name/path"),
        orientation: z.enum(["forward", "reverse"]).optional().default("forward"),
        outputName: z.string().optional(),
        save: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const ins = vault.loadConstruct(args.insert).construct;
        const vec = vault.loadConstruct(args.vector).construct;
        assertDnaConstruct(ins, "clone_topo_ta");
        assertDnaConstruct(vec, "clone_topo_ta");
        const result = simulateTopoTaCloning({
          mode: args.mode as TopoTaMode,
          insert: ins,
          vector: vec,
          orientation: args.orientation,
          outputName: args.outputName,
        });
        let savedPath: string | undefined;
        if (args.save) {
          const saved = vault.saveConstruct(result.construct);
          savedPath = saved.relativePath;
          sync.emitConstructCreated(result.construct, saved.absolutePath, true);
        }
        return okResult({
          ok: true,
          mode: result.mode,
          orientation: result.orientation,
          constructName: result.construct.name,
          lengthBp: result.construct.sequence.length,
          diagnosticEnzymes: result.diagnosticEnzymes,
          primerOrders: result.primerOrders,
          warnings: result.warnings,
          savedPath,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 30. protein_analyze_digest
  server.registerTool(
    "protein_analyze_digest",
    {
      title: "Protein Biophysical Tracks & Protease Digest",
      description:
        "Compute Kyte-Doolittle hydropathy, TM helices, Chou-Fasman secondary structure, pH 2-12 titration curve, and virtual SDS-PAGE protease digest (TEV, HRV 3C, Thrombin, Factor Xa, Trypsin, etc.).",
      inputSchema: {
        aminoAcidSequence: z.string().optional().describe("Raw 1-letter protein sequence"),
        construct: z.string().optional().describe("Construct name/path (if translating a CDS feature)"),
        featureName: z.string().optional().describe("CDS feature name to translate"),
        proteases: z
          .array(
            z.enum([
              "TEV",
              "HRV_3C",
              "Thrombin",
              "Factor_Xa",
              "Enterokinase",
              "Trypsin",
              "Chymotrypsin",
              "Lys_C",
              "Asp_N",
            ]),
          )
          .optional()
          .default(["TEV", "HRV_3C", "Thrombin"]),
        windowSize: z.number().int().min(3).max(25).optional().default(9),
      },
    },
    async (args) => {
      try {
        let aa = args.aminoAcidSequence ?? "";
        if (!aa && args.construct) {
          const c = vault.loadConstruct(args.construct).construct;
          if (c.moleculeType === "protein") {
            aa = c.sequence;
          } else if (args.featureName) {
            const feat = findFeatureByName(c, args.featureName);
            if (!feat) throw new Error(`Feature "${args.featureName}" not found.`);
            aa = translateFeature(c, feat);
          } else {
            aa = translateDna(c.sequence, { frame: 0 });
          }
        }
        if (!aa) throw new Error("Provide `aminoAcidSequence` or `construct`.");
        aa = assertValidProteinSequence(aa, "aminoAcidSequence", 1);

        const props = analyzeProtein(aa);
        const hydropathy = computeHydropathyProfile(aa, args.windowSize);
        const secondaryStructure = predictSecondaryStructure(aa);
        const titrationCurve = computeChargeTitrationCurve(aa);
        const digest = digestProteinWithProteases(aa, args.proteases as ProteaseId[]);

        return okResult({
          ok: true,
          properties: props,
          transmembraneHelices: hydropathy.transmembraneHelices,
          hasSignalPeptideHeuristic: hydropathy.hasSignalPeptideHeuristic,
          secondaryStructureSummary: {
            helixFraction: secondaryStructure.helixFraction,
            sheetFraction: secondaryStructure.sheetFraction,
            coilFraction: secondaryStructure.coilFraction,
          },
          titrationCurve,
          digest,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 31. construct_export_pdf
  server.registerTool(
    "construct_export_pdf",
    {
      title: "Export True Vector PDF Report",
      description:
        "Generate a multi-page vector PDF 1.4 plasmid map, feature table, and primer specification packet.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        pageSize: z.enum(["letter", "a4"]).optional().default("letter"),
        outputPath: z.string().optional().describe("Optional vault-relative PDF output path"),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        const pdfBytes = exportConstructPdf(construct, { pageSize: args.pageSize });
        let savedPath: string | undefined;
        if (args.outputPath) {
          savedPath = redactPath(
            vault.writeOutputFile(args.outputPath, pdfBytes, vault.allowExternalPaths),
          );
        }
        return okResult({
          ok: true,
          constructName: construct.name,
          byteLength: pdfBytes.length,
          savedPath,
          pdfBase64: args.outputPath ? undefined : bytesToBase64(pdfBytes),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 32. lims_registry_search
  server.registerTool(
    "lims_registry_search",
    {
      title: "Search Bio-Registry Entities",
      description:
        "Search registered plasmids (PLM), oligos (OLG), strains (STR), cell lines (CLN), and samples (SMP) in the local-first pStash LIMS database.",
      inputSchema: {
        query: z.string().optional().describe("Search substring across name, ID, and fields"),
        schemaPrefix: z.string().optional().describe("Optional prefix filter (PLM, OLG, STR, CLN, PRT, ABY, SMP)"),
      },
    },
    async (args) => {
      try {
        const { db } = loadVaultLims();
        if (args.schemaPrefix) {
          const schema = db.getSchema(args.schemaPrefix);
          if (!schema) {
            return okResult({
              ok: true,
              count: 0,
              entities: [],
            });
          }
          const entities = db.listEntities({
            query: args.query,
            schemaId: schema.id,
          });
          return okResult({
            ok: true,
            count: entities.length,
            entities,
          });
        }
        const entities = db.listEntities({
          query: args.query,
        });
        return okResult({
          ok: true,
          count: entities.length,
          entities,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 33. lims_registry_register
  server.registerTool(
    "lims_registry_register",
    {
      title: "Register Construct in Bio-Registry",
      description:
        "Register a vault construct into pStash LIMS with automatic canonical circular-rotation-invariant sequence deduplication.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        fields: z.record(z.unknown()).optional().default({}),
        allowDuplicateSequence: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        const { db, filePath } = loadVaultLims();
        const entity = db.registerConstruct(construct, {
          fields: args.fields as Record<string, SchemaFieldValue>,
          allowDuplicateSequence: args.allowDuplicateSequence,
        });
        saveVaultLims(db, filePath);
        return okResult({
          ok: true,
          entity,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 34. lims_inventory_locate
  server.registerTool(
    "lims_inventory_locate",
    {
      title: "Locate Freezer Boxes, Plates & Containers",
      description:
        "Query spatial inventory (freezers, racks, 9x9 cryo boxes, 96/384-well plates), sample containers, and low-stock volume alerts.",
      inputSchema: {
        entityIdOrRegistryId: z.string().optional().describe("Optional entity ID or Registry ID (e.g. PLM-0001)"),
        includeLowStockAlerts: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const { db } = loadVaultLims();
        const boxes = db.listBoxes();
        let containers = [] as ReturnType<typeof db.listContainers>;
        if (args.entityIdOrRegistryId) {
          const entity = db.getEntity(args.entityIdOrRegistryId);
          if (!entity) {
            return okResult({
              ok: true,
              boxCount: boxes.length,
              containerCount: 0,
              containers: [],
              lowStockAlerts: args.includeLowStockAlerts ? db.getLowStockAlerts() : undefined,
            });
          }
          containers = db.listContainers({ entityId: entity.id });
        } else {
          containers = db.listContainers();
        }
        const enriched = containers.map((c) => {
          const box = db.getBox(c.boxId);
          return {
            ...c,
            boxName: box?.name,
            locationPath: box ? db.getLocationPath(box.locationId) : undefined,
          };
        });
        return okResult({
          ok: true,
          boxCount: boxes.length,
          containerCount: enriched.length,
          containers: enriched,
          lowStockAlerts: args.includeLowStockAlerts ? db.getLowStockAlerts() : undefined,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 35. lims_export_worklist
  server.registerTool(
    "lims_export_worklist",
    {
      title: "Export Liquid-Handler Worklist or ZPL Labels",
      description:
        "Generate ready-to-run Beckman Echo CSV (2.5 nL quantized), Opentrons OT-2/Flex Python API v2 script, Hamilton/Tecan CSV, or Zebra ZPL II thermal barcode labels.",
      inputSchema: {
        format: z.enum(["echo_csv", "opentrons_py", "hamilton_csv", "zpl_labels"]),
        robotType: z.enum(["OT-2", "Flex"]).optional().default("OT-2"),
        tasks: z
          .array(
            z
              .object({
                sourcePlateName: z.string().optional(),
                sourceWell: z.string(),
                destinationPlateName: z.string().optional(),
                destinationWell: z.string(),
                volumeUl: z.number().positive(),
                sampleName: z.string().optional(),
                registryId: z.string().optional(),
              })
              .strict(),
          )
          .optional()
          .default([]),
      },
    },
    async (args) => {
      try {
        const { db } = loadVaultLims();
        if (args.format === "zpl_labels") {
          const containers = db.listContainers();
          const zpl = generateZplLabels(containers, (c) => ({
            entity: c.entityId ? db.getEntity(c.entityId) : undefined,
            box: db.getBox(c.boxId),
          }));
          return okResult({ ok: true, format: args.format, labelCount: containers.length, content: zpl });
        }
        const tasks: LiquidTransferTask[] = args.tasks;
        const content =
          args.format === "echo_csv"
            ? exportEchoWorklistCsv(tasks)
            : args.format === "opentrons_py"
              ? exportOpentronsPython(tasks, { robotType: args.robotType })
              : exportHamiltonWorklistCsv(tasks);
        return okResult({ ok: true, format: args.format, taskCount: tasks.length, content });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 36. ui_get_active_context
  server.registerTool(
    "ui_get_active_context",
    {
      title: "Get Active Desktop Canvas Context",
      description:
        "Query the running pStash Desktop app for the user's live active construct, highlighted nucleotide/AA range, overlapping features, diagnostics summary, and pending Bio-Proposals.",
      inputSchema: {
        timeoutMs: z.number().int().min(100).max(5000).optional().default(700),
      },
    },
    async (args) => {
      const snapshot = await sync.requestUiContext(args.timeoutMs);
      if (!snapshot) {
        return okResult({
          connected: false,
          message: "No live pStash Desktop canvas responded on the loopback bridge.",
        });
      }
      return okResult({ connected: true, ...snapshot });
    },
  );

  // 37. ui_focus_range
  server.registerTool(
    "ui_focus_range",
    {
      title: "Focus Canvas Range & View",
      description:
        "Navigate the user's live pStash Desktop canvas to a specific construct and 0-indexed nucleotide range, optionally switching view mode or opening an inspector tab.",
      inputSchema: {
        constructId: z.string().optional(),
        start: z.number().int().min(0).optional(),
        end: z.number().int().min(0).optional(),
        viewMode: z.enum(["map", "split", "sequence"]).optional(),
        inspectorTab: z.string().optional(),
        timeoutMs: z.number().int().min(100).max(5000).optional(),
      },
    },
    async (args) => {
      const { timeoutMs, ...focusPayload } = args;
      const delivered = await sync.sendUiFocus(focusPayload, timeoutMs);
      if (!delivered) {
        return okResult({
          ok: false,
          connected: false,
          error: "No live pStash Desktop canvas acknowledged the focus request.",
        });
      }
      return okResult({ ok: true, connected: true, focused: focusPayload });
    },
  );

  // 38. ui_add_callout
  server.registerTool(
    "ui_add_callout",
    {
      title: "Drop Review Callout Pin on Canvas",
      description:
        "Place an interactive visual callout pin on the user's live pStash Desktop canvas highlighting a nucleotide range with an explanation and severity.",
      inputSchema: {
        constructId: z.string(),
        start: z.number().int().min(0),
        end: z.number().int().min(0),
        label: z.string().min(1),
        note: z.string().optional(),
        severity: z.enum(["info", "warning", "error", "success"]).optional().default("info"),
      },
    },
    async (args) => {
      const callout: CanvasCallout = {
        id: `callout-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        constructId: args.constructId,
        start: args.start,
        end: args.end,
        label: args.label,
        note: args.note,
        severity: args.severity,
        source: "mcp",
        createdAt: new Date().toISOString(),
      };
      sync.emitUiCallout(callout);
      return okResult({ ok: true, callout });
    },
  );

  // 39. construct_diagnose
  server.registerTool(
    "construct_diagnose",
    {
      title: "Run Biological Linter Diagnostics",
      description:
        "Run deterministic biological diagnostics on a construct (CDS frameshifts, premature stop codons, internal Type IIS BsaI/BsmBI/BbsI sites, extreme GC synthesis traps, unannotated constructs, and exact circular vault duplicates).",
      inputSchema: {
        nameOrPath: z.string(),
        goldenGateEnzymes: z.array(z.enum(["BsaI", "BsmBI", "BbsI", "SapI", "PaqCI"])).optional(),
      },
    },
    async (args) => {
      try {
        const loaded = vault.loadConstruct(args.nameOrPath);
        const allSummaries = vault.listConstructs();
        const siblings: Construct[] = [];
        for (const s of allSummaries.slice(0, 50)) {
          try {
            const ref = s.recordCount > 1 ? `${s.relativePath}#${s.recordIndex}` : s.relativePath;
            siblings.push(vault.loadConstruct(ref).construct);
          } catch {
            // skip unreadable
          }
        }
        const report = diagnoseConstruct(loaded.construct, {
          vaultConstructs: siblings,
          goldenGateEnzymes: args.goldenGateEnzymes,
        });
        return okResult({ ok: true, ...report });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 40. construct_propose_edit
  server.registerTool(
    "construct_propose_edit",
    {
      title: "Propose Bio-Compiler Verified Construct Edit",
      description:
        "Apply a sequence edit in memory, verify it through the deterministic Bio-Compiler (frameshift, premature stop, protein identity, and forbidden Type IIS site checks), and send a reviewable Bio-Diff Proposal to the live pStash Desktop app instead of silently overwriting disk.",
      inputSchema: {
        nameOrPath: z.string(),
        operation: z.enum(["replace", "insert", "delete", "domesticate", "codon_optimize"]),
        position: z.number().int().min(0).optional(),
        start: z.number().int().min(0).optional(),
        end: z.number().int().min(0).optional(),
        sequence: z.string().optional(),
        featureName: z.string().optional(),
        enzyme: z.enum(["BsaI", "BsmBI", "BbsI", "SapI", "PaqCI"]).optional().default("BsaI"),
        organism: z.enum(["ecoli", "human", "mouse", "yeast", "cho", "insect"]).optional().default("ecoli"),
        title: z.string().optional(),
        rationale: z.string().optional(),
        preserveProteinIdentity: z.boolean().optional().default(false),
        forbiddenEnzymes: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      try {
        const loaded = vault.loadConstruct(args.nameOrPath);
        const before = loaded.construct;
        const seqLen = before.sequence.length;
        if (args.forbiddenEnzymes && args.forbiddenEnzymes.length > 0) {
          assertKnownEnzymes(args.forbiddenEnzymes);
        }
        let after: Construct = before;
        let defaultTitle = `Proposed ${args.operation} on ${before.name}`;

        if (args.operation === "domesticate") {
          assertDnaConstruct(before, "construct_propose_edit");
          const dom = domesticateSequence(before, { enzyme: args.enzyme, organism: args.organism });
          after = dom.domesticatedConstruct;
          defaultTitle = `Domesticate ${args.enzyme} silently (${dom.mutations.length} nt)`;
        } else if (args.operation === "codon_optimize") {
          assertDnaConstruct(before, "construct_propose_edit");
          const cds = args.featureName
            ? findFeatureByName(before, args.featureName)
            : before.features.find((f) => f.type === "CDS" || f.type === "reporter");
          if (!cds || cds.segments.length === 0) {
            throw new Error(
              args.featureName
                ? `Feature "${args.featureName}" not found on construct "${before.name}".`
                : "No CDS feature found on construct for codon optimization.",
            );
          }
          const opt = optimizeConstructFeature(before, cds, {
            organism: args.organism,
            avoidEnzymes: args.forbiddenEnzymes,
          });
          if (!opt.updatedConstruct) {
            throw new Error("Codon optimization did not produce an updated construct.");
          }
          after = opt.updatedConstruct;
          defaultTitle = `Codon-optimize ${cds.name} for ${args.organism}`;
        } else if (args.operation === "replace") {
          if (args.start === undefined || args.end === undefined || args.sequence === undefined) {
            throw new Error("construct_propose_edit replace requires explicit `start`, `end`, and `sequence`.");
          }
          validateLinearOrCircularRange(before, args.start, args.end, "Replace");
          const cleanRep = normalizeSequence(args.sequence, before.moleculeType);
          if (args.sequence.length > 0 && !cleanRep) {
            throw new Error(
              `Replacement sequence "${args.sequence}" contains no valid ${before.moleculeType} residues.`,
            );
          }
          after = replaceRange(before, args.start, args.end, cleanRep);
        } else if (args.operation === "insert") {
          const pos = args.position ?? args.start;
          if (pos === undefined || args.sequence === undefined) {
            throw new Error("construct_propose_edit insert requires explicit `position` (or `start`) and `sequence`.");
          }
          if (pos < 0 || pos > seqLen) {
            throw new Error(
              `Insert position ${pos} is out of bounds for construct "${before.name}" of length ${seqLen} (valid range: 0..${seqLen}).`,
            );
          }
          const cleanInsert = normalizeSequence(args.sequence, before.moleculeType);
          if (!cleanInsert) {
            throw new Error(
              `Insert sequence "${args.sequence}" contains no valid ${before.moleculeType} residues.`,
            );
          }
          after = insertSequence(before, pos, cleanInsert);
        } else {
          if (args.start === undefined || args.end === undefined) {
            throw new Error("construct_propose_edit delete requires explicit `start` and `end`.");
          }
          validateLinearOrCircularRange(before, args.start, args.end, "Delete");
          after = deleteRange(before, args.start, args.end);
        }

        const proposal = createBioProposal({
          title: args.title ?? defaultTitle,
          rationale: args.rationale ?? `Bio-Compiler verified ${args.operation} proposal from MCP agent.`,
          source: "mcp",
          beforeConstruct: before,
          afterConstruct: after,
          invariants: {
            preserveProteinIdentity:
              args.preserveProteinIdentity ||
              args.operation === "domesticate" ||
              args.operation === "codon_optimize",
            noNewFrameshiftsOrStops: true,
            forbiddenEnzymes:
              args.forbiddenEnzymes ?? (args.operation === "domesticate" ? [args.enzyme] : undefined),
          },
        });

        sync.emitProposalCreated(proposal);
        return okResult({
          ok: true,
          proposalId: proposal.id,
          verdict: proposal.verification.verdict,
          summaryBadges: proposal.verification.summaryBadges,
          checks: proposal.verification.checks,
          repairPrompt: proposal.verification.repairPrompt,
          sentToDesktopForReview: true,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 41. cloning_compose_plan
  server.registerTool(
    "cloning_compose_plan",
    {
      title: "Compose Verified Multi-Step Cloning Kit",
      description:
        "Execute an end-to-end natural-language cloning plan (Golden Gate, Gibson, Restriction, or TOPO) with optional N-term tag fusion, silent domestication, freezer oligo deduplication, diagnostic agarose gel selection, and Bio-Compiler verification.",
      inputSchema: {
        prompt: z.string().min(3),
        backboneNameOrPath: z.string().optional(),
        insertNameOrPath: z.string().optional(),
        method: z.enum(["golden_gate", "gibson", "restriction", "topo"]).optional(),
        enzyme: z.enum(["BsaI", "BsmBI", "BbsI", "SapI", "PaqCI"]).optional(),
        organism: z.enum(["ecoli", "human", "mouse", "yeast", "cho", "insect"]).optional(),
        proposeToDesktop: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const list = vault.listConstructs();
        const constructs: Construct[] = [];
        const seenIds = new Set<string>();
        const addConstruct = (c: Construct) => {
          if (!seenIds.has(c.id)) {
            seenIds.add(c.id);
            constructs.push(c);
          }
        };

        const backbone =
          args.backboneNameOrPath !== undefined
            ? vault.loadConstruct(args.backboneNameOrPath).construct
            : undefined;
        const insert =
          args.insertNameOrPath !== undefined
            ? vault.loadConstruct(args.insertNameOrPath).construct
            : undefined;

        if (args.backboneNameOrPath !== undefined && !backbone) {
          throw new Error(`Backbone construct "${args.backboneNameOrPath}" could not be loaded.`);
        }
        if (args.insertNameOrPath !== undefined && !insert) {
          throw new Error(`Insert construct "${args.insertNameOrPath}" could not be loaded.`);
        }

        if (backbone) addConstruct(backbone);
        if (insert) addConstruct(insert);

        const lowerPrompt = args.prompt.toLowerCase();
        for (const item of list.slice(0, 40)) {
          try {
            const ref =
              item.recordCount > 1 ? `${item.relativePath}#${item.recordIndex}` : item.relativePath;
            addConstruct(vault.loadConstruct(ref).construct);
          } catch {
            // skip
          }
        }
        for (const item of list.slice(40)) {
          if (
            lowerPrompt.includes(item.name.toLowerCase()) ||
            lowerPrompt.includes(item.id.toLowerCase())
          ) {
            try {
              const ref =
                item.recordCount > 1 ? `${item.relativePath}#${item.recordIndex}` : item.relativePath;
              addConstruct(vault.loadConstruct(ref).construct);
            } catch {
              // skip
            }
          }
        }
        const oligos = vault.readOligos();

        const composed = composeCloningPlan({
          prompt: args.prompt,
          vaultConstructs: constructs,
          backboneId: backbone?.id,
          insertConstructId: insert?.id,
          method: args.method,
          enzyme: args.enzyme,
          organism: args.organism,
          freezerOligos: oligos,
        });
        if (!composed.ok || !composed.proposal) {
          return errResult(composed.error ?? composed.summary);
        }
        if (args.proposeToDesktop) {
          sync.emitProposalCreated(composed.proposal);
        }
        return okResult({
          ok: true,
          summary: composed.summary,
          proposalId: composed.proposal.id,
          verdict: composed.proposal.verification.verdict,
          planSteps: composed.proposal.planSteps,
          primerOrders: composed.proposal.primerOrders,
          reusedFreezerOligos: composed.proposal.reusedFreezerOligos,
          estimatedOligoCostUsd: composed.proposal.estimatedOligoCostUsd,
          diagnosticGel: composed.proposal.diagnosticGel,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 42. notion_sync
  server.registerTool(
    "notion_sync",
    {
      title: "Sync Construct or ELN Note with Notion",
      description:
        "Push a plasmid construct or ELN markdown note to a Notion Page/Database, search shared Notion targets, or pull a Notion Lab Notebook page back into pStash with automatic DNA/primer/Addgene extraction. Authenticates strictly via NOTION_API_KEY / PSTASH_NOTION_TOKEN environment variables (raw token arguments are not accepted).",
      inputSchema: {
        action: z.enum(["search", "push_construct", "push_eln", "pull_page"]),
        parentId: z.string().optional(),
        parentType: z.enum(["page", "database"]).optional().default("page"),
        nameOrPath: z.string().optional(),
        title: z.string().optional(),
        markdownBody: z.string().optional(),
        pageId: z.string().optional(),
        query: z.string().optional(),
      },
    },
    async (args) => {
      try {
        assertCloudSyncAllowed("notion_sync");
        const token =
          process.env.NOTION_API_KEY?.trim() || process.env.PSTASH_NOTION_TOKEN?.trim();
        if (!token) {
          throw new Error(
            "Notion token required in environment (set NOTION_API_KEY or PSTASH_NOTION_TOKEN; raw token arguments are disallowed for credential hygiene).",
          );
        }
        const client = new NotionClient(token);
        if (args.action === "search") {
          const targets = await client.searchTargets(args.query ?? "");
          return okResult({ ok: true, count: targets.length, targets });
        }
        if (args.action === "pull_page") {
          if (!args.pageId) throw new Error("pageId is required for pull_page.");
          const pulled = await client.pullPage(args.pageId);
          return okResult({ ok: true, ...pulled });
        }
        if (!args.parentId) {
          throw new Error("parentId (Notion page_id or database_id) is required for push.");
        }
        const parent =
          args.parentType === "database"
            ? { database_id: args.parentId }
            : { page_id: args.parentId };
        if (args.action === "push_construct") {
          if (!args.nameOrPath) throw new Error("nameOrPath is required for push_construct.");
          const loaded = vault.loadConstruct(args.nameOrPath);
          const payload = buildConstructNotionPayload(loaded.construct, parent);
          const pushed = await client.pushPage(payload);
          return okResult({ ok: true, ...pushed });
        }
        const payload = buildElnNotionPayload(
          args.title ?? "pStash Lab Note",
          args.markdownBody ?? "",
          parent,
        );
        const pushed = await client.pushPage(payload);
        return okResult({ ok: true, ...pushed });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 43. google_workspace_sync
  server.registerTool(
    "google_workspace_sync",
    {
      title: "Sync with Google Drive, Docs, Sheets & Slides",
      description:
        "List/upload constructs to Google Drive (My Drive or Shared Drives), create or append Plasmid/Oligo Google Sheets, create or pull Google Docs protocols, or generate a Google Slides plasmid summary deck. Authenticates strictly via GOOGLE_ACCESS_TOKEN environment variable (raw accessToken arguments are not accepted).",
      inputSchema: {
        action: z.enum([
          "drive_list",
          "drive_upload_construct",
          "docs_create",
          "docs_pull",
          "sheets_export_vault",
          "sheets_read",
          "slides_create",
        ]),
        folderId: z.string().optional(),
        nameOrPath: z.string().optional(),
        format: z.enum(["pstash", "dna", "genbank", "fasta"]).optional().default("pstash"),
        title: z.string().optional(),
        markdownBody: z.string().optional(),
        documentId: z.string().optional(),
        spreadsheetId: z.string().optional(),
        range: z.string().optional().default("A1:Z200"),
        query: z.string().optional(),
      },
    },
    async (args) => {
      try {
        assertCloudSyncAllowed("google_workspace_sync");
        const token = process.env.GOOGLE_ACCESS_TOKEN?.trim();
        if (!token) {
          throw new Error(
            "Google OAuth access token required in environment (set GOOGLE_ACCESS_TOKEN; raw accessToken arguments are disallowed for credential hygiene).",
          );
        }
        const client = new GoogleWorkspaceClient(token);
        if (args.action === "drive_list") {
          const files = await client.listDriveFiles({
            folderId: args.folderId,
            query: args.query,
          });
          return okResult({ ok: true, count: files.length, files });
        }
        if (args.action === "drive_upload_construct") {
          if (!args.nameOrPath) throw new Error("nameOrPath is required.");
          const loaded = vault.loadConstruct(args.nameOrPath);
          const uploaded = await client.uploadConstructToDrive(loaded.construct, {
            format: args.format,
            folderId: args.folderId,
          });
          return okResult({ ok: true, file: uploaded });
        }
        if (args.action === "docs_create") {
          const construct = args.nameOrPath
            ? vault.loadConstruct(args.nameOrPath).construct
            : undefined;
          const html = buildGoogleDocHtml({
            title: args.title ?? construct?.name ?? "pStash Protocol",
            construct,
            markdownBody: args.markdownBody,
          });
          const doc = await client.createGoogleDoc({
            title: args.title ?? construct?.name ?? "pStash Protocol",
            html,
            folderId: args.folderId,
          });
          return okResult({ ok: true, ...doc });
        }
        if (args.action === "docs_pull") {
          if (!args.documentId) throw new Error("documentId is required.");
          const pulled = await client.pullGoogleDoc(args.documentId);
          return okResult({ ok: true, ...pulled });
        }
        if (args.action === "sheets_export_vault") {
          const constructs: Construct[] = [];
          for (const item of vault.listConstructs().slice(0, 100)) {
            try {
              const ref =
                item.recordCount > 1
                  ? `${item.relativePath}#${item.recordIndex}`
                  : item.relativePath;
              constructs.push(vault.loadConstruct(ref).construct);
            } catch {
              // Skip unreadable or malformed construct files cleanly
            }
          }
          const rows = buildPlasmidSheetRows(constructs);
          const sheet = args.spreadsheetId
            ? await client.appendGoogleSheetRows(args.spreadsheetId, args.range, rows.slice(1))
            : await client.createGoogleSheet(
                args.title ?? "pStash Plasmid Registry",
                "Plasmids",
                rows,
              );
          return okResult({ ok: true, ...sheet });
        }
        if (args.action === "sheets_read") {
          if (!args.spreadsheetId) throw new Error("spreadsheetId is required.");
          const rows = await client.readGoogleSheetRows(args.spreadsheetId, args.range);
          return okResult({ ok: true, rowCount: rows.length, rows });
        }
        if (!args.nameOrPath) throw new Error("nameOrPath is required for slides_create.");
        const loaded = vault.loadConstruct(args.nameOrPath);
        const deck = await client.createGoogleSlidesDeck(
          args.title ?? `${loaded.construct.name} Summary`,
          loaded.construct,
        );
        return okResult({ ok: true, ...deck });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 44. db_fetch_public_sequence
  server.registerTool(
    "db_fetch_public_sequence",
    {
      title: "Fetch Sequence from Addgene, NCBI, UniProt, Ensembl, or iGEM",
      description:
        "Fetch a fully annotated sequence from Addgene (#ID), NCBI GenBank/RefSeq, UniProt, Ensembl (with exon/intron/CDS), or iGEM Registry and optionally save it into the active vault.",
      inputSchema: {
        source: z.enum(["addgene", "ncbi", "uniprot", "ensembl", "igem"]),
        accessionOrSymbol: z.string().min(1),
        species: z.string().optional().default("homo_sapiens"),
        saveToVault: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        assertOnlineAllowed("db_fetch_public_sequence");
        const res =
          args.source === "addgene"
            ? await fetchAddgenePlasmid(args.accessionOrSymbol)
            : args.source === "ncbi"
              ? await fetchNcbiGenBank(args.accessionOrSymbol)
              : args.source === "uniprot"
                ? await fetchUniProtEntry(args.accessionOrSymbol)
                : args.source === "ensembl"
                  ? await fetchEnsemblGene(args.accessionOrSymbol, args.species)
                  : await fetchIgemPart(args.accessionOrSymbol);
        let savedPath: string | undefined;
        if (args.saveToVault) {
          const saved = vault.saveConstruct(res.construct);
          savedPath = saved.relativePath;
          sync.emitConstructCreated(res.construct, saved.absolutePath, true);
        }
        return okResult({
          ok: true,
          source: res.source,
          accession: res.accession,
          name: res.construct.name,
          length: res.construct.sequence.length,
          featureCount: res.construct.features.length,
          alphaFoldId: res.alphaFoldId,
          pdbIds: res.pdbIds,
          savedPath,
          externalUrl: res.externalUrl,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 45. sequence_blast_local
  server.registerTool(
    "sequence_blast_local",
    {
      title: "Run Local Vault BLAST (blastn / blastp / blastx)",
      description:
        "Run fast circular-aware local seed-and-extend BLAST across all constructs in the active pStash vault, returning bit-scores, E-values, % identity, and gapped HSP alignments.",
      inputSchema: {
        querySequence: z.string().min(11),
        program: z.enum(["blastn", "blastp", "blastx"]).optional(),
        maxHits: z.number().int().min(1).max(50).optional().default(10),
      },
    },
    async (args) => {
      try {
        const list = vault.listConstructs();
        const subjects: Construct[] = [];
        for (const item of list.slice(0, 100)) {
          try {
            const ref =
              item.recordCount > 1 ? `${item.relativePath}#${item.recordIndex}` : item.relativePath;
            subjects.push(vault.loadConstruct(ref).construct);
          } catch {
            // skip unreadable
          }
        }
        const report = runLocalBlast(args.querySequence, subjects, {
          program: args.program,
          maxHits: args.maxHits,
        });
        return okResult({ ok: true, ...report });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 46. construct_synthesis_screen
  server.registerTool(
    "construct_synthesis_screen",
    {
      title: "Screen Construct for Twist / IDT / GenScript Gene Synthesis",
      description:
        "Evaluate manufacturability (repeats, homopolymers, extreme GC windows, terminal hairpins, forbidden Type IIS sites) and return a 0-100 complexity score with vendor verdicts.",
      inputSchema: {
        nameOrPath: z.string().optional(),
        sequence: z.string().optional(),
        forbiddenEnzymes: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      try {
        if (args.forbiddenEnzymes && args.forbiddenEnzymes.length > 0) {
          assertKnownEnzymes(args.forbiddenEnzymes);
        }
        let target: string | Construct;
        if (args.sequence !== undefined) {
          const cleaned = normalizeSequence(args.sequence, "dsDNA");
          if (!cleaned) {
            throw new Error("Input DNA sequence contains no valid nucleotides after normalization.");
          }
          target = cleaned;
        } else if (args.nameOrPath) {
          const loaded = vault.loadConstruct(args.nameOrPath);
          assertDnaConstruct(loaded.construct, "construct_synthesis_screen");
          target = loaded.construct;
        } else {
          throw new Error("Provide either nameOrPath or sequence.");
        }
        const report = screenForSynthesis(target, { forbiddenEnzymes: args.forbiddenEnzymes });
        return okResult({ ok: true, ...report });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 47. crispr_design_prime_editing
  server.registerTool(
    "crispr_design_prime_editing",
    {
      title: "Design Prime Editing pegRNA / epegRNA + PE3 Nick Guides",
      description:
        "Design ranked Prime Editing pegRNAs with Tm-matched PBS, RT template, optional tevopreQ1/mpknot epegRNA protection motif, PE3 opposite-strand nicking ngRNA, and BsaI Golden Gate cloning oligos.",
      inputSchema: {
        construct: z.string(),
        editPosition: z.number().int().min(0),
        mode: z.enum(["substitution", "insertion", "deletion"]),
        refLength: z.number().int().min(0).optional(),
        newSequence: z.string().optional(),
        epegMotif: z.enum(["tevopreQ1", "mpknot", "none"]).optional().default("tevopreQ1"),
        useSpRY: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertDnaConstruct(construct, "crispr_design_prime_editing");
        if (
          construct.sequence.length === 0 ||
          args.editPosition < 0 ||
          args.editPosition >= construct.sequence.length
        ) {
          throw new Error(
            `editPosition ${args.editPosition} is out of bounds for construct "${construct.name}" of length ${construct.sequence.length} bp (valid range: 0..${Math.max(0, construct.sequence.length - 1)}).`,
          );
        }
        const result = designPrimeEditing(construct, {
          editPosition: args.editPosition,
          mode: args.mode,
          refLength: args.refLength,
          newSequence: args.newSequence,
          epegMotif: args.epegMotif,
          useSpRY: args.useSpRY,
        });
        return okResult({ ok: true, ...result });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 48. protein_analyze_antibody
  server.registerTool(
    "protein_analyze_antibody",
    {
      title: "Annotate Antibody CDRs (IMGT) & Scan Developability Liabilities",
      description:
        "Call VH/VL/VHH FR1–4 and CDR1–3 boundaries and scan chemical developability liabilities (deamidation, isomerization, oxidation, N-glycosylation, unpaired Cys, hydrophobic patches).",
      inputSchema: {
        aminoAcidSequence: z.string().min(20),
      },
    },
    async (args) => {
      try {
        const cleanAa = assertValidProteinSequence(
          args.aminoAcidSequence,
          "aminoAcidSequence",
          20,
        );
        return okResult({ ok: true, ...analyzeAntibody(cleanAa) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 49. rna_fold_mfe
  server.registerTool(
    "rna_fold_mfe",
    {
      title: "Predict RNA Secondary Structure (MFE & Dot-Bracket)",
      description:
        "Compute Turner nearest-neighbor minimum free energy (MFE) RNA secondary structure, dot-bracket notation, and base pairs for sgRNAs, pegRNAs, shRNAs, riboswitches, or 5'-UTRs.",
      inputSchema: {
        sequence: z.string().min(6),
      },
    },
    async (args) => {
      try {
        const cleanRna = assertValidRnaSequence(args.sequence, 6);
        return okResult({ ok: true, ...foldRnaMfe(cleanRna) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 50. assay_analyze_plate
  server.registerTool(
    "assay_analyze_plate",
    {
      title: "Analyze Plate Reader / qPCR ΔΔCt / IC50 4PL / Growth Curve Assays",
      description:
        "Parse 96/384-well plate matrices or run deterministic Livak 2^-ΔΔCt qPCR, 4-Parameter Logistic IC50/EC50 regression, or OD600 microbial doubling-time analysis.",
      inputSchema: {
        mode: z.enum(["plate_parse", "qpcr_ddct", "dose_response_4pl", "growth_curve"]),
        plateText: z.string().optional(),
        qpcrSamples: z
          .array(
            z
              .object({
                sampleName: z.string(),
                isControl: z.boolean().optional(),
                targetCt: z.array(z.number()),
                referenceCt: z.array(z.number()),
              })
              .strict(),
          )
          .optional(),
        dosePoints: z
          .array(z.object({ concentration: z.number().positive(), response: z.number() }).strict())
          .optional(),
        growthPoints: z
          .array(z.object({ timeHours: z.number(), od600: z.number().positive() }).strict())
          .optional(),
      },
    },
    async (args) => {
      try {
        if (args.mode === "plate_parse") {
          return okResult({ ok: true, ...parsePlateTable(args.plateText ?? "") });
        }
        if (args.mode === "qpcr_ddct") {
          return okResult({ ok: true, results: analyzeQpcrDdCt(args.qpcrSamples ?? []) });
        }
        if (args.mode === "dose_response_4pl") {
          if (!args.dosePoints || args.dosePoints.length === 0) {
            throw new Error(
              "dose_response_4pl requires a non-empty `dosePoints` array (provide concentration/response points).",
            );
          }
          return okResult({ ok: true, ...fitDoseResponse4PL(args.dosePoints) });
        }
        if (!args.growthPoints || args.growthPoints.length === 0) {
          throw new Error(
            "growth_curve requires a non-empty `growthPoints` array (provide timeHours/od600 points).",
          );
        }
        return okResult({ ok: true, ...analyzeGrowthCurve(args.growthPoints) });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 51. assemble_sanger_contig
  const compactAssembledContig = (contig: AssembledContig) => {
    const {
      consensusQualities: _consensusQualities,
      depthByBase: _depthByBase,
      reads,
      ...contigSummary
    } = contig;
    return {
      ...contigSummary,
      length: contig.sequence.length,
      reads: reads.map(
        ({
          alignedSequence: _alignedSequence,
          rawReadPosByContigPos: _rawReadPosByContigPos,
          ...readSummary
        }) => readSummary,
      ),
    };
  };

  server.registerTool(
    "assemble_sanger_contig",
    {
      title: "Assemble Sanger Sequencing Contig (.ab1/.scf/.ztr)",
      description:
        "Assemble overlapping Sanger chromatogram traces (.ab1/.scf/.ztr) into circular or linear consensus contigs using de novo OLC or reference-guided assembly, optionally comparing against a reference and saving the assembled construct.",
      inputSchema: {
        tracePaths: z
          .array(z.string().min(1))
          .min(1)
          .describe("Paths to Sanger trace files (.ab1, .scf, or .ztr) in the vault or workspace"),
        reference: z
          .string()
          .min(1)
          .optional()
          .describe("Optional reference construct name, ID, or path for guided assembly or verification"),
        mode: z
          .enum(["auto", "reference_guided", "de_novo"])
          .optional()
          .default("auto")
          .describe("Assembly mode: auto, reference_guided, or de_novo"),
        contigName: z
          .string()
          .min(1)
          .optional()
          .describe("Optional name for the primary assembled contig"),
        minOverlap: z
          .number()
          .int()
          .min(10)
          .optional()
          .default(20)
          .describe("Minimum overlap in bp for de novo OLC assembly (>= 10)"),
        minOverlapIdentity: z
          .number()
          .min(50)
          .max(100)
          .optional()
          .default(85)
          .describe("Minimum overlap percent identity (50-100)"),
        errorProbCutoff: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .default(0.05)
          .describe("Mott quality trimming error probability cutoff (0-1)"),
        saveTo: z
          .string()
          .min(1)
          .optional()
          .describe("Optional relative vault path to save the primary assembled contig construct"),
        overwrite: z
          .boolean()
          .optional()
          .default(false)
          .describe("Allow overwriting an existing file at saveTo"),
        transferFeatures: z
          .boolean()
          .optional()
          .default(false)
          .describe("Transfer non-disrupted reference features onto the saved construct (requires reference)"),
      },
    },
    async (args) => {
      try {
        if (args.mode === "reference_guided" && !args.reference) {
          throw new Error('reference is required when mode is "reference_guided".');
        }
        if (args.transferFeatures && !args.reference) {
          throw new Error("transferFeatures requires reference.");
        }

        let referenceConstruct: Construct | undefined;
        if (args.reference) {
          const loaded = vault.loadConstruct(args.reference);
          assertDnaConstruct(loaded.construct, "assemble_sanger_contig");
          referenceConstruct = loaded.construct;
        }

        const traces = args.tracePaths.map((p) => vault.loadTrace(p));
        const report = assembleSangerContig(traces, {
          mode: args.mode,
          reference: referenceConstruct,
          contigName: args.contigName,
          minOverlap: args.minOverlap,
          minOverlapIdentity: args.minOverlapIdentity,
          errorProbCutoff: args.errorProbCutoff,
        });

        let savedPath: string | undefined;
        if (args.saveTo) {
          if (!report.primaryContig) {
            throw new Error(
              `Cannot save contig to "${args.saveTo}": no contig could be assembled (${report.placedTraces}/${report.totalTraces} traces placed).`,
            );
          }
          const assembledConstruct = contigToConstruct(report.primaryContig, {
            name: args.contigName ?? report.primaryContig.name,
            transferFeaturesFrom: args.transferFeatures ? referenceConstruct : undefined,
            reference: referenceConstruct,
          });
          const target = vault.resolveSaveTargetPath(assembledConstruct.name, {
            relativePath: args.saveTo,
          });
          if (fs.existsSync(target.absolutePath) && !args.overwrite) {
            throw new Error(
              `Construct file "${target.relativePath}" already exists; pass overwrite: true or choose a different path.`,
            );
          }
          const saved = vault.saveConstruct(assembledConstruct, {
            relativePath: args.saveTo,
          });
          savedPath = saved.relativePath;
          sync.emitConstructCreated(assembledConstruct, saved.absolutePath, true);
        }

        if (report.referenceComparison) {
          sync.emitVerificationCompleted(report.referenceComparison);
        }

        const ok =
          report.placedTraces > 0 &&
          report.primaryContig !== null &&
          (!report.referenceComparison || report.referenceComparison.passed);

        return okResult({
          ok,
          mode: report.mode,
          totalTraces: report.totalTraces,
          placedTraces: report.placedTraces,
          primaryContig: report.primaryContig
            ? compactAssembledContig(report.primaryContig)
            : null,
          contigs: report.contigs.map(compactAssembledContig),
          unplacedTraces: report.unplacedTraces,
          referenceComparison: report.referenceComparison ?? null,
          summary: report.summary,
          ...(savedPath ? { savedPath } : {}),
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 52. notion_sync_database
  server.registerTool(
    "notion_sync_database",
    {
      title: "Two-Way Sync Constructs with a Notion Database",
      description:
        "Inspect a Notion database schema, optionally create missing typed plasmid registry columns, preview diffs (--dry-run), push local vault constructs, and/or pull new Notion database rows back into the vault. Authenticates strictly via NOTION_API_KEY or PSTASH_NOTION_TOKEN environment variable (raw token arguments are not accepted).",
      inputSchema: {
        databaseId: z.string().min(1).describe("Target Notion database ID or URL"),
        direction: z
          .enum(["push", "pull", "both"])
          .optional()
          .default("both")
          .describe("Sync direction: push, pull, or both"),
        dryRun: z
          .boolean()
          .optional()
          .default(false)
          .describe("Preview diff without writing to Notion or local vault"),
        createMissingColumns: z
          .boolean()
          .optional()
          .default(true)
          .describe("Ensure missing typed registry columns exist on the Notion database"),
        conflictPolicy: z
          .enum(["local_wins", "notion_wins", "skip"])
          .optional()
          .default("local_wins")
          .describe("Conflict resolution policy when both sides changed since Last Synced"),
        constructs: z
          .array(z.string().min(1))
          .optional()
          .describe("Optional subset of construct names, IDs, or vault paths to sync (defaults to all constructs in vault)"),
        savePulledToVault: z
          .boolean()
          .optional()
          .default(true)
          .describe("Save pulled Notion rows into the vault when dryRun is false"),
      },
    },
    async (args) => {
      try {
        assertCloudSyncAllowed("notion_sync_database");
        const token =
          process.env.NOTION_API_KEY?.trim() ||
          process.env.PSTASH_NOTION_TOKEN?.trim();
        if (!token) {
          throw new Error(
            "Notion token required in environment (set NOTION_API_KEY or PSTASH_NOTION_TOKEN; raw token arguments are disallowed for credential hygiene).",
          );
        }

        const constructList =
          args.constructs && args.constructs.length > 0
            ? args.constructs.map((ref) => vault.loadConstruct(ref).construct)
            : vault.loadExistingVaultState().constructs;

        const client = new NotionClient(token);
        const result = await client.syncConstructsWithNotionDatabase({
          databaseId: args.databaseId,
          constructs: constructList,
          direction: args.direction,
          dryRun: args.dryRun,
          createMissingColumns: args.createMissingColumns,
          conflictPolicy: args.conflictPolicy,
        });

        const savedPaths: string[] = [];
        if (
          !result.dryRun &&
          args.savePulledToVault &&
          (args.direction === "pull" || args.direction === "both") &&
          result.pulledConstructs.length > 0
        ) {
          for (const pulled of result.pulledConstructs) {
            const saved = vault.saveConstruct(pulled, { format: "pstash" });
            savedPaths.push(saved.relativePath);
            sync.emitConstructCreated(pulled, saved.absolutePath, true);
          }
        }

        return okResult({
          ok: true,
          dryRun: result.dryRun,
          databaseId: result.databaseId,
          databaseTitle: result.databaseTitle,
          titlePropertyName: result.titlePropertyName,
          created: result.created,
          updated: result.updated,
          pulled: result.pulled,
          conflicts: result.conflicts,
          ensuredColumns: result.ensuredColumns,
          savedPaths,
          items: result.items,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 53. order_export_vendor_sheet
  server.registerTool(
    "order_export_vendor_sheet",
    {
      title: "Export Vendor Order Sheet (IDT / Twist) with Reuse Check",
      description:
        "Build a deterministic, fail-closed order-ready upload file for IDT (oligos, plate, gBlocks, eBlocks, oPools) or Twist (gene fragments, clonal genes). Items already in the vault or in supplied inventory snapshots (exact, reverse-complement, or circular rotation) are marked HAVE_IT and excluded from the vendor file. No vendor network call is made.",
      inputSchema: {
        vendorFormat: z.enum([
          "idt_bulk_csv",
          "idt_bulk_tsv",
          "idt_plate",
          "idt_gblocks_csv",
          "idt_eblocks_plate",
          "idt_opools_csv",
          "twist_gene_fragments_csv",
          "twist_clonal_genes_csv",
        ]),
        items: z
          .array(
            z
              .object({
                name: z.string(),
                sequence: z.string(),
                kind: z.enum(["oligo", "fragment", "construct"]).optional(),
                scale: z.enum(["25nm", "100nm", "250nm", "1um"]).optional(),
                purification: z.enum(["STD", "PAGE", "HPLC"]).optional(),
                vector: z.string().optional(),
                insertionSite: z.string().optional(),
                notes: z.string().optional(),
                usedIn: z.array(z.string()).optional(),
              })
              .strict(),
          )
          .min(1),
        poolName: z.string().optional().describe("Required for idt_opools_csv"),
        plateNamePrefix: z.string().optional(),
        zeroPadWell: z.boolean().optional(),
        plateFillOrder: z.enum(["row", "column"]).optional(),
        checkVaultInventory: z.boolean().optional().default(true),
        inventorySnapshotItems: z
          .array(
            z
              .object({
                id: z.string(),
                name: z.string(),
                sequence: z.string(),
                kind: z.enum(["oligo", "fragment", "construct"]),
                source: z.string(),
                location: z.string().optional(),
              })
              .strict(),
          )
          .optional()
          .describe("Inventory passed in by the caller (e.g. parsed past order sheets); the server reads no files outside the vault"),
        outputPath: z.string().optional(),
        fastaOutputPath: z.string().optional(),
        limitsOutputPath: z.string().optional(),
        includeContent: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      try {
        const fmt = args.vendorFormat;
        const defaultKind: InventoryKind = fmt.startsWith("idt_bulk") || fmt === "idt_plate" || fmt === "idt_opools_csv" ? "oligo" : "fragment";
        const candidates: ReuseCandidate[] = args.items.map((it) => ({
          name: it.name,
          sequence: it.sequence,
          kind: it.kind ?? defaultKind,
          usedIn: it.usedIn,
        }));

        const inventory: InventoryRecord[] = [];
        const warnings: string[] = [];
        if (args.checkVaultInventory) inventory.push(...vaultInventory(vault, warnings));
        for (const r of args.inventorySnapshotItems ?? []) inventory.push(r);

        const matched = matchInventory(candidates, inventory);
        const reused = matched.filter((m) => m.status === "HAVE_IT");
        const toOrder = matched.filter((m) => m.status === "ORDER");
        const inputByNameSeq = new Map(
          args.items.map((it) => [orderItemNameSeqKey(it.name, it.sequence, it.kind ?? defaultKind), it]),
        );
        const inputByName = new Map(args.items.map((it) => [it.name, it]));
        const entries: VendorSequenceEntry[] = toOrder.map((m) => {
          const it = inputByNameSeq.get(orderItemNameSeqKey(m.name, m.sequence, m.kind)) ?? inputByName.get(m.name);
          return {
            name: m.name,
            sequence: m.sequence,
            scale: it?.scale,
            purification: it?.purification,
            notes: it?.notes,
            vector: it?.vector,
            insertionSite: it?.insertionSite,
            usedIn: m.usedIn,
          };
        });

        let content = "";
        let fastaContent: string | undefined;
        let keyTsv: string | undefined;
        let limitsTsv: string | undefined;
        let twistLimits: ReturnType<typeof checkTwistLimits>[] | undefined;
        let orderRows: Array<Record<string, unknown>> = [];
        const twistKind = fmt === "twist_clonal_genes_csv" ? ("clonal_gene" as const) : ("gene_fragment" as const);

        if (entries.length > 0) {
          if (fmt === "idt_bulk_csv" || fmt === "idt_bulk_tsv" || fmt === "idt_plate") {
            const opts = { plateNamePrefix: args.plateNamePrefix, zeroPadWell: args.zeroPadWell, plateFillOrder: args.plateFillOrder };
            content = exportIdtOligoOrder(entries, fmt, opts);
            orderRows = planIdtOligoOrder(entries, { ...opts, plate: fmt === "idt_plate" }).map((r, i) => ({
              name: r.name, length: r.baseLength, scale: r.scale, purification: r.purification,
              ...(r.wellPosition ? { wellPosition: r.wellPosition, plate: r.plateNumber } : {}),
              ...(r.notes.length ? { notes: r.notes } : {}), usedIn: entries[i].usedIn,
            }));
          } else if (fmt === "idt_gblocks_csv") {
            content = exportIdtGblocksCsv(entries);
          } else if (fmt === "idt_eblocks_plate") {
            content = exportIdtEblocksPlateCsv(entries, { plateNamePrefix: args.plateNamePrefix, zeroPadWell: args.zeroPadWell, plateFillOrder: args.plateFillOrder });
          } else if (fmt === "idt_opools_csv") {
            if (!args.poolName) throw new Error("poolName is required for idt_opools_csv");
            const pool = exportIdtOpoolsCsv(entries, args.poolName);
            content = pool.csv;
            keyTsv = pool.keyTsv;
          } else {
            content = exportTwistUploadCsv(entries, twistKind);
            fastaContent = exportTwistFasta(entries, twistKind);
            twistLimits = entries.map((e) => checkTwistLimits(e.name, e.sequence, twistKind));
            limitsTsv = formatTwistLimitsTsv(twistLimits);
            if (twistKind === "clonal_gene") keyTsv = exportTwistClonalManifestTsv(entries);
          }
          if (orderRows.length === 0) {
            orderRows = entries.map((e) => ({ name: e.name, length: e.sequence.replace(/\s+/g, "").length, usedIn: e.usedIn }));
          }
        }
        if (twistLimits) {
          const flagged = twistLimits.filter((r) => r.overall !== "PASS");
          for (const r of flagged) warnings.push(`${r.name}: Twist published-limits ${r.overall} (see twistLimits)`);
        }

        const writtenPaths: string[] = [];
        if (entries.length > 0) {
          if (args.outputPath) writtenPaths.push(redactPath(vault.writeOutputFile(args.outputPath, content, false)));
          if (args.fastaOutputPath && fastaContent) writtenPaths.push(redactPath(vault.writeOutputFile(args.fastaOutputPath, fastaContent, false)));
          if (args.limitsOutputPath && limitsTsv) writtenPaths.push(redactPath(vault.writeOutputFile(args.limitsOutputPath, limitsTsv, false)));
        } else if (args.outputPath || args.fastaOutputPath || args.limitsOutputPath) {
          warnings.push("Nothing to order after the reuse check; no vendor file was written.");
        }

        return okResult({
          ok: true,
          vendorFormat: fmt,
          totalInputItems: args.items.length,
          deduplicatedCount: matched.length,
          reusedCount: reused.length,
          orderCount: toOrder.length,
          reusedItems: reused.map((m) => ({
            name: m.name, aliases: m.aliases, matchedId: m.matchedId, matchedName: m.matchedName, matchedSource: m.matchedSource,
            matchedLocation: m.matchedLocation, matchMode: m.matchMode, usedIn: m.usedIn,
          })),
          orderItems: orderRows,
          ...(twistLimits ? { twistLimits: { passCount: twistLimits.filter((r) => r.overall === "PASS").length, flagCount: twistLimits.filter((r) => r.overall === "FLAG").length, failCount: twistLimits.filter((r) => r.overall === "FAIL").length, reports: twistLimits } } : {}),
          warnings,
          ...(args.includeContent ? { content, ...(fastaContent ? { fastaContent } : {}), ...(keyTsv ? { keyTsv } : {}), ...(limitsTsv ? { limitsTsv } : {}) } : {}),
          writtenPaths,
        });
      } catch (err) {
        if (err instanceof VendorOrderError) {
          return errResult(new Error(err.message));
        }
        return errResult(err);
      }
    },
  );

  // 54. order_plan_experiment
  server.registerTool(
    "order_plan_experiment",
    {
      title: "Plan an Experiment's Orders (cloning, PCR and synthesis, IDT + Twist)",
      description:
        "Plan a mixed batch of constructs (restriction_swap, gibson, golden_gate, pcr_amplicon, sdm, direct_fragment, clonal_gene) from a structured list or a CSV/TSV construct table. Designs/validates every primer pair (Tm, Ta, hairpin, self- and hetero-dimer dG), deduplicates all oligos and fragments, subtracts what the vault, the freezer oligo list and imported past order sheets already hold (HAVE_IT, plus REUSE_CANDIDATE freezer oligos that could amplify a template), and returns fail-closed IDT/Twist upload sheets, PCR and cloning tables, expected digest bands and gel, and a bench checklist. No vendor network call is made and no order is submitted.",
      inputSchema: {
        constructs: z
          .array(
            z
              .object({
                id: z.string(),
                strategy: z.enum(EXPERIMENT_STRATEGIES),
                backbone: z.string().optional().describe("Vector/template: vault construct (optionally `name:start-end:rc`) or raw DNA"),
                insert: z.string().optional().describe("Insert: raw DNA or vault construct (optionally sliced); several joined with `|`. For pcr_amplicon without primers: a 0-indexed `start-end` target range"),
                insertName: z.string().optional().describe("Name for the synthesized insert fragment (default <id>_insert)"),
                enzymes: z.array(z.string()).optional(),
                insertEnzymes: z.array(z.string()).optional(),
                fwdPrimer: z.string().optional(),
                revPrimer: z.string().optional(),
                fwdName: z.string().optional(),
                revName: z.string().optional(),
                mutation: z.string().optional().describe("sdm: protein-level change, e.g. Y66H"),
                cdsFeature: z.string().optional(),
                vendor: z.enum(VENDOR_BUCKETS).optional(),
                verifyEnzymes: z.array(z.string()).optional(),
                vector: z.string().optional(),
                insertionSite: z.string().optional(),
                notes: z.string().optional(),
              })
              .strict(),
          )
          .optional(),
        constructsTable: z.string().optional().describe("CSV/TSV text with a header row; alternative to `constructs`"),
        inventorySheets: z
          .array(
            z
              .object({
                name: z.string(),
                content: z.string(),
                kind: z.enum(["oligo", "fragment", "construct"]).optional(),
              })
              .strict(),
          )
          .optional()
          .describe("Past IDT/Twist order sheets or inventory tables (CSV/TSV/FASTA text) whose items count as already owned"),
        checkVaultInventory: z.boolean().optional().default(true),
        plateThreshold: z.number().int().min(1).max(96).optional().default(24),
        polymerase: PolymeraseEnum.optional().default("q5"),
        poolName: z.string().optional(),
        outputDir: z.string().optional().describe("Vault-relative base directory; each run is published atomically as a new run-<time>-<id> subdirectory, never into an existing one"),
        saveConstructs: z.boolean().optional().default(false).describe("Save each planned product construct into the vault"),
        includeFiles: z.boolean().optional().default(false).describe("Return the full text of every generated file"),
      },
    },
    async (args) => {
      try {
        if ((args.constructs ? 1 : 0) + (args.constructsTable ? 1 : 0) !== 1) {
          throw new Error("Provide exactly one of `constructs` or `constructsTable`.");
        }
        const spec: ExperimentOrderSpec = args.constructsTable
          ? parseExperimentTable(args.constructsTable)
          : { constructs: args.constructs as ExperimentOrderSpec["constructs"] };
        const warnings: string[] = [];
        const oligos: InventoryRecord[] = [];
        const inventory: InventoryRecord[] = [];
        if (args.checkVaultInventory) {
          for (const r of vaultInventory(vault, warnings)) (r.kind === "oligo" ? oligos : inventory).push(r);
        }
        for (const sheet of args.inventorySheets ?? []) {
          for (const r of parseInventorySnapshot(sheet.content, sheet.name, sheet.kind)) (r.kind === "oligo" ? oligos : inventory).push(r);
        }
        const plan = planExperimentOrders(
          spec,
          {
            loadConstruct: (ref) => {
              const c = vault.loadConstruct(ref).construct;
              assertDnaConstruct(c, "order_plan_experiment");
              return c;
            },
            oligos,
            inventory,
          },
          { plateThreshold: args.plateThreshold, polymerase: args.polymerase as PolymeraseId, poolName: args.poolName },
        );

        let writtenPaths: string[] = [];
        let publishedDir: string | undefined;
        if (args.outputDir) {
          const published = vault.writeOutputDirectory(args.outputDir, plan.files, false);
          writtenPaths = published.writtenPaths.map((p) => redactPath(p));
          publishedDir = published.runDir;
        }
        const savedConstructs: string[] = [];
        if (args.saveConstructs) {
          for (const [id, construct] of Object.entries(plan.products)) {
            const saved = vault.saveConstruct(construct, {});
            savedConstructs.push(saved.relativePath);
            sync.emitConstructCreated(construct, saved.absolutePath, true);
            void id;
          }
        }
        return okResult({
          ok: plan.ok,
          constructs: plan.constructs,
          pcrReactions: plan.pcrReactions,
          reusedItems: plan.reusedItems,
          orderBlocks: plan.orderBlocks,
          fileNames: Object.keys(plan.files),
          orderSummaryMarkdown: plan.files["order_summary.md"],
          problems: plan.problems,
          warnings: [...warnings, ...plan.warnings],
          ...(publishedDir ? { outputDir: publishedDir } : {}),
          writtenPaths,
          savedConstructs,
          ...(args.includeFiles ? { files: plan.files } : {}),
        });
      } catch (err) {
        if (err instanceof VendorOrderError) return errResult(new Error(`${err.message}${err.issues.length ? `: ${err.issues.join("; ")}` : ""}`));
        return errResult(err);
      }
    },
  );

  // 55. crispr_design_hdr
  server.registerTool(
    "crispr_design_hdr",
    {
      title: "Design CRISPR HDR Donor Templates (ssODN / dsDNA + Silent PAM Blocking)",
      description:
        "Design ranked CRISPR HDR repair donors (asymmetric Richardson 36/91 or symmetric ssODN and dsDNA homology arms) with automatic silent PAM/seed blocking mutations, RFLP screening sites, and flanking genotyping PCR primers.",
      inputSchema: {
        construct: z.string(),
        editMode: z.enum(["substitution", "insertion", "deletion"]),
        editPosition: z.number().int().min(0).optional(),
        refLength: z.number().int().min(0).optional(),
        newSequence: z.string().optional(),
        targetFeatureName: z.string().optional(),
        aaMutation: z.string().optional(),
        casEnzyme: HdrCasEnzymeEnum.optional().default("SpCas9"),
        donorFormat: z.enum(["ssODN", "dsDNA"]).optional().default("ssODN"),
        armSymmetry: z.enum(["asymmetric", "symmetric"]).optional().default("asymmetric"),
        donorStrand: z.enum(["auto", "sense", "antisense"]).optional().default("auto"),
        leftArmLength: z.number().int().min(10).optional(),
        rightArmLength: z.number().int().min(10).optional(),
        preventRecutting: z.boolean().optional().default(true),
        organism: OrganismEnum.optional().default("human"),
        maxCutDistance: z.number().int().min(0).max(500).optional().default(35),
        cloningVector: z
          .enum([
            "pX330_BbsI",
            "lentiCRISPRv2_BsmBI",
            "cas12a_default",
            "pX601_BsaI",
            "pY010_BsmBI",
            "none",
          ])
          .optional(),
        designGenotypingPrimers: z.boolean().optional().default(true),
        maxDesigns: z.number().int().min(1).max(100).optional().default(8),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertDnaConstruct(construct, "crispr_design_hdr");
        if (args.editPosition !== undefined) {
          const maxPos =
            args.editMode === "insertion"
              ? construct.sequence.length
              : construct.sequence.length - 1;
          if (
            construct.sequence.length === 0 ||
            args.editPosition < 0 ||
            args.editPosition > maxPos
          ) {
            throw new Error(
              `editPosition ${args.editPosition} is out of bounds for construct "${construct.name}" of length ${construct.sequence.length} bp (valid range: 0..${Math.max(0, maxPos)}).`,
            );
          }
        }
        const result = designHdrDonors(construct, {
          editMode: args.editMode,
          editPosition: args.editPosition,
          refLength: args.refLength,
          newSequence: args.newSequence,
          targetFeatureName: args.targetFeatureName,
          aaMutation: args.aaMutation,
          casEnzyme: args.casEnzyme,
          donorFormat: args.donorFormat,
          armSymmetry: args.armSymmetry,
          donorStrand: args.donorStrand,
          leftArmLength: args.leftArmLength,
          rightArmLength: args.rightArmLength,
          preventRecutting: args.preventRecutting,
          organism: args.organism as TargetOrganism,
          maxCutDistance: args.maxCutDistance,
          cloningVector: args.cloningVector,
          designGenotypingPrimers: args.designGenotypingPrimers,
          maxDesigns: args.maxDesigns,
        });
        return okResult({ ok: true, ...result });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 56. crispr_design_base_editing
  server.registerTool(
    "crispr_design_base_editing",
    {
      title: "Design Mutation-First CRISPR Base Editing (CBE / ABE / iSTOP)",
      description:
        "Design ranked CBE (C->T), ABE (A->G), and iSTOP premature stop-codon knockout base editing guides across canonical NGG (BE4max, YE1-BE4max, ABE8e, SaBE4, SaABE8e) and PAM-relaxed (SpG, SpRY) editors with bystander purity scoring.",
      inputSchema: {
        construct: z.string(),
        mode: z.enum(["aa_mutation", "dna_substitution", "knockout_stop"]),
        editorPreset: BaseEditorPresetEnum.optional().default("auto"),
        includePamRelaxed: z.boolean().optional().default(true),
        targetFeatureName: z.string().optional(),
        aaMutation: z.string().optional(),
        editPosition: z.number().int().min(0).optional(),
        altBase: z.enum(["A", "C", "G", "T"]).optional(),
        cleanOnly: z.boolean().optional().default(false),
        cloningVector: z
          .enum(["pX330_BbsI", "lentiCRISPRv2_BsmBI", "pX601_BsaI", "none"])
          .optional(),
        maxDesigns: z.number().int().min(1).max(100).optional().default(15),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertDnaConstruct(construct, "crispr_design_base_editing");
        if (args.editPosition !== undefined) {
          if (
            construct.sequence.length === 0 ||
            args.editPosition < 0 ||
            args.editPosition >= construct.sequence.length
          ) {
            throw new Error(
              `editPosition ${args.editPosition} is out of bounds for construct "${construct.name}" of length ${construct.sequence.length} bp (valid range: 0..${Math.max(0, construct.sequence.length - 1)}).`,
            );
          }
        }
        const result = designBaseEditing(construct, {
          mode: args.mode,
          editorPreset: args.editorPreset,
          includePamRelaxed: args.includePamRelaxed,
          targetFeatureName: args.targetFeatureName,
          aaMutation: args.aaMutation,
          editPosition: args.editPosition,
          altBase: args.altBase,
          cleanOnly: args.cleanOnly,
          cloningVector: args.cloningVector,
          maxDesigns: args.maxDesigns,
        });
        return okResult({ ok: true, ...result });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 57. construct_find_primer_binding_sites
  server.registerTool(
    "construct_find_primer_binding_sites",
    {
      title: "Find Primer Binding Sites (3'/5' Hybridization & Circular Origin Wrap)",
      description:
        "Discover all productive 3'-anchored and optional secondary 5'-only primer binding sites on a linear or circular DNA/RNA construct, supporting 5' non-annealing tails, single isolated internal mismatches, SantaLucia+Owczarzy Tm filtering, and circular origin wrap-around.",
      inputSchema: {
        construct: z.string().describe("Construct name, ID, or path"),
        primerSequence: z
          .string()
          .min(6)
          .describe("5'->3' primer / oligonucleotide sequence (min 6 nt, IUPAC supported)"),
        min3PrimeMatch: z
          .number()
          .int()
          .min(6)
          .max(60)
          .optional()
          .default(10)
          .describe("Minimum matching bases required at the 3' end of the primer (default: 10)"),
        allowSingleIsolatedMismatch: z
          .boolean()
          .optional()
          .default(true)
          .describe("Allow up to 1 isolated internal mismatch within the annealed region (default: true)"),
        minTmC: z
          .number()
          .min(0)
          .max(100)
          .optional()
          .default(40)
          .describe("Minimum mismatch-adjusted annealing Tm (°C) required (default: 40)"),
        show5PrimeBindingSites: z
          .boolean()
          .optional()
          .default(true)
          .describe("Include non-productive 5'-only binding sites that lack a 3' match (default: true)"),
        min5PrimeMatch: z
          .number()
          .int()
          .min(6)
          .max(60)
          .optional()
          .default(15)
          .describe("Minimum matching bases at the 5' end for secondary 5'-only sites (default: 15)"),
        polymerase: PolymeraseEnum.optional().default("q5"),
        strand: z
          .enum(["both", "forward", "reverse"])
          .optional()
          .default("both")
          .describe("Strand filter: both, forward (+1), or reverse (-1)"),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertNucleicConstruct(construct, "construct_find_primer_binding_sites");
        const cleanedPrimer = assertValidOligoSequence(args.primerSequence, "primerSequence");
        if (cleanedPrimer.length < 6) {
          throw new Error("primerSequence must contain at least 6 valid nucleotide bases.");
        }
        const strandOpt: "both" | 1 | -1 =
          args.strand === "forward" ? 1 : args.strand === "reverse" ? -1 : "both";
        const sites = findPrimerBindingSites(construct, cleanedPrimer, {
          min3PrimeMatch: args.min3PrimeMatch,
          allowSingleIsolatedMismatch: args.allowSingleIsolatedMismatch,
          minTmC: args.minTmC,
          show5PrimeBindingSites: args.show5PrimeBindingSites,
          min5PrimeMatch: args.min5PrimeMatch,
          polymerase: args.polymerase as PolymeraseId,
          strand: strandOpt,
        });
        return okResult({
          ok: true,
          constructName: construct.name,
          topology: construct.topology,
          primerSequence: cleanedPrimer,
          siteCount: sites.length,
          sites,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 58. chromatogram_qc
  server.registerTool(
    "chromatogram_qc",
    {
      title: "Analyze Sanger Chromatogram QC (.ab1/.scf/.ztr)",
      description:
        "Compute per-channel fluorescence baseline noise and SNR, Mott high-quality (HQ) trimmed window, Q20/Q30 metrics, secondary-peak mixed-base classifications, IUPAC ambiguity consensus sequences, and structured pass/warn/fail QC verdicts for one or more Sanger chromatogram trace files.",
      inputSchema: {
        tracePaths: z
          .array(z.string().min(1))
          .min(1)
          .max(96)
          .describe("One or more paths to .ab1, .scf, or .ztr chromatogram files (including .gz)"),
        phredCutoff: z
          .number()
          .min(1)
          .max(60)
          .optional()
          .describe("Optional Phred quality cutoff overriding errorProbCutoff via 10^(-phredCutoff/10)"),
        errorProbCutoff: z
          .number()
          .gt(0)
          .lt(1)
          .optional()
          .describe("Mott error probability cutoff in (0, 1) (default: 0.05, ~Q13.01)"),
        secondaryRatioThreshold: z
          .number()
          .gt(0)
          .max(1)
          .optional()
          .default(0.25)
          .describe("Minimum secondary/primary peak height ratio to call mixed bases (default: 0.25)"),
        minMixedPeakPhred: z
          .number()
          .min(0)
          .max(93)
          .optional()
          .default(0)
          .describe("Minimum Phred quality score to evaluate mixed-base peaks (default: 0)"),
        lowSnrThreshold: z
          .number()
          .gt(0)
          .max(100)
          .optional()
          .default(5.0)
          .describe("Primary-peak SNR threshold below which bases are flagged low-SNR (default: 5.0)"),
        penalizeLowSnrInTrim: z
          .boolean()
          .optional()
          .default(true)
          .describe("Guard Mott HQ trimming against low-SNR 5'/3' trace decay (default: true)"),
      },
    },
    async (args) => {
      try {
        const reports = args.tracePaths.map((tracePath) => {
          const trace = vault.loadTrace(tracePath);
          const qc = analyzeChromatogramQc(trace, {
            phredCutoff: args.phredCutoff,
            errorProbCutoff: args.errorProbCutoff,
            secondaryRatioThreshold: args.secondaryRatioThreshold,
            minMixedPeakPhred: args.minMixedPeakPhred,
            lowSnrThreshold: args.lowSnrThreshold,
            penalizeLowSnrInTrim: args.penalizeLowSnrInTrim,
          });
          return isSummaryOnly ? { ...qc, fileName: redactPath(qc.fileName) } : qc;
        });

        let passCount = 0;
        let warnCount = 0;
        let failCount = 0;
        let trimmedSum = 0;
        let hqPhredSum = 0;
        let medianSnrSum = 0;
        let tracesWithMixedBases = 0;

        for (const r of reports) {
          if (r.qcStatus === "pass") passCount++;
          else if (r.qcStatus === "warn") warnCount++;
          else failCount++;
          trimmedSum += r.trimmedLength;
          hqPhredSum += r.meanPhredHq;
          medianSnrSum += r.snr.medianSnr;
          if (r.mixedBases.hqCount > 0) tracesWithMixedBases++;
        }
        const n = reports.length;

        return okResult({
          ok: true,
          count: n,
          summary: {
            passCount,
            warnCount,
            failCount,
            meanTrimmedLength: Math.round((trimmedSum / n) * 100) / 100,
            meanHqPhred: Math.round((hqPhredSum / n) * 100) / 100,
            meanMedianSnr: Math.round((medianSnrSum / n) * 100) / 100,
            tracesWithMixedBases,
          },
          reports,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );

  // 59. construct_recommend_diagnostic_digest
  server.registerTool(
    "construct_recommend_diagnostic_digest",
    {
      title: "Recommend Diagnostic Restriction Digests",
      description:
        "Rank candidate 1-enzyme and 2-enzyme diagnostic restriction digests by agarose gel fragment resolution (log10 band-spacing score, Ferguson mobility separation, doublet avoidance, single-tube buffer compatibility) and optional variant or forward-vs-reverse insert orientation discrimination.",
      inputSchema: {
        construct: z.string().min(1).describe("Target construct name, ID, or path"),
        comparisonConstruct: z
          .string()
          .min(1)
          .optional()
          .describe("Optional parental/variant construct name, ID, or path to discriminate against"),
        insertStart: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional 0-indexed start of cloned insert for forward-vs-reverse orientation discrimination"),
        insertEnd: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional 0-indexed end of cloned insert (supports circular wrap when insertStart > insertEnd)"),
        candidateEnzymes: z
          .array(z.string().min(1))
          .min(1)
          .max(200)
          .optional()
          .describe("Optional candidate enzyme subset (defaults to commercial >=6-bp REBASE cutters)"),
        maxEnzymesPerDigest: z
          .union([z.literal(1), z.literal(2)])
          .optional()
          .default(2)
          .describe("Evaluate single digests only (1) or single + double digests (2, default)"),
        minBands: z.number().int().min(1).max(12).optional().default(2),
        maxBands: z.number().int().min(1).max(15).optional().default(6),
        minResolvableBp: z.number().int().min(25).max(5000).optional().default(150),
        maxResolvableBp: z.number().int().min(500).max(100000).optional().default(15000),
        minLog10Spacing: z.number().gt(0).max(1).optional().default(0.075),
        requireSingleTubeBuffer: z.boolean().optional().default(true),
        maxRecommendations: z.number().int().min(1).max(25).optional().default(8),
      },
    },
    async (args) => {
      try {
        const { construct } = vault.loadConstruct(args.construct);
        assertDnaConstruct(construct, "construct_recommend_diagnostic_digest");
        if (args.candidateEnzymes && args.candidateEnzymes.length > 0) {
          assertKnownEnzymes(args.candidateEnzymes);
        }
        if ((args.insertStart !== undefined) !== (args.insertEnd !== undefined)) {
          throw new Error(
            "construct_recommend_diagnostic_digest requires both insertStart and insertEnd when specifying an insert range",
          );
        }
        if (args.minBands > args.maxBands) {
          throw new RangeError(
            `minBands (${args.minBands}) cannot exceed maxBands (${args.maxBands})`,
          );
        }
        let compConstruct: Construct | undefined;
        if (args.comparisonConstruct) {
          const loadedComp = vault.loadConstruct(args.comparisonConstruct);
          assertDnaConstruct(loadedComp.construct, "construct_recommend_diagnostic_digest");
          compConstruct = loadedComp.construct;
        }

        const report = recommendDiagnosticDigests(construct, {
          comparisonConstruct: compConstruct,
          insertRange:
            args.insertStart !== undefined && args.insertEnd !== undefined
              ? { start: args.insertStart, end: args.insertEnd }
              : undefined,
          enzymeNames: args.candidateEnzymes,
          maxEnzymesPerDigest: args.maxEnzymesPerDigest,
          minBands: args.minBands,
          maxBands: args.maxBands,
          minResolvableBp: args.minResolvableBp,
          maxResolvableBp: args.maxResolvableBp,
          minLog10Spacing: args.minLog10Spacing,
          requireSingleTubeBuffer: args.requireSingleTubeBuffer,
          maxRecommendations: args.maxRecommendations,
        });

        return okResult({
          ok: true,
          ...report,
        });
      } catch (err) {
        return errResult(err);
      }
    },
  );
  } finally {
    (server as unknown as { registerTool: typeof server.registerTool }).registerTool =
      origRegisterTool;
  }
}
