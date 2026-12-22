/**
 * Open Feature Pack (`.cgpack`) compiler, validator, and ingestion pipeline.
 *
 * Enables scaling pStash's auto-annotation database to 8,000+ curated open features
 * from FPbase, pLannotate/Swiss-Prot, Addgene open consensus, NCBI UniVec, and iGEM/SEVA/YTK
 * without bloating the core JS bundle.
 */

import type { ProteinFeatureTemplate } from "@pstash/bio-data";
import type { FeatureType } from "../types/construct";
import { normalizeSequence, reverseComplement } from "../sequence/iupac";
import type { FeatureTemplate } from "./auto-annotate";

export type FeaturePackLicense =
  | "MIT"
  | "CC0"
  | "CC-BY-4.0"
  | "CC-BY-SA-4.0"
  | "Apache-2.0"
  | "Public-Domain"
  | "Custom";

export interface FeaturePackEntry extends FeatureTemplate {
  sourceDb?: string;
  accession?: string;
  license?: FeaturePackLicense;
  category?: string;
  /** Optional amino acid sequence when entry can also be matched via 6-frame translation. */
  aminoAcidSequence?: string;
}

export interface FeaturePack {
  schemaVersion: "1.0.0";
  id: string;
  name: string;
  version: string;
  description?: string;
  license: FeaturePackLicense;
  builtAt: string;
  dnaFeatures: FeaturePackEntry[];
  proteinFeatures: ProteinFeatureTemplate[];
  stats: {
    dnaCount: number;
    proteinCount: number;
    deduplicatedCount: number;
  };
}

const VALID_FEATURE_TYPES = new Set<FeatureType>([
  "promoter",
  "enhancer",
  "RBS",
  "operator",
  "CDS",
  "gene",
  "terminator",
  "polyA_signal",
  "rep_origin",
  "resistance",
  "tag",
  "signal_peptide",
  "linker",
  "reporter",
  "misc_feature",
  "misc_binding",
  "protein_bind",
  "primer_bind",
  "gRNA",
  "sgRNA_scaffold",
  "MCS",
  "LTR",
  "intron",
  "exon",
  "ncRNA",
  "regulatory",
  "oriT",
  "recombination_site",
  "source",
]);

function coerceFeatureType(raw?: string): FeatureType {
  if (!raw) return "misc_feature";
  const trimmed = raw.trim() as FeatureType;
  if (VALID_FEATURE_TYPES.has(trimmed)) return trimmed;
  const lower = trimmed.toLowerCase();
  if (lower.includes("promot")) return "promoter";
  if (lower.includes("terminat")) return "terminator";
  if (lower.includes("polya")) return "polyA_signal";
  if (lower.includes("origin") || lower === "ori") return "rep_origin";
  if (lower.includes("resist") || lower.includes("antibiot")) return "resistance";
  if (lower.includes("report") || lower.includes("fluor")) return "reporter";
  if (lower.includes("tag")) return "tag";
  if (lower.includes("link")) return "linker";
  if (lower.includes("cds") || lower.includes("orf")) return "CDS";
  if (lower.includes("recomb") || lower.includes("att")) return "recombination_site";
  return "misc_feature";
}

function defaultColorForType(type: FeatureType): string {
  switch (type) {
    case "promoter":
    case "enhancer":
      return "#F59E0B";
    case "resistance":
      return "#10B981";
    case "rep_origin":
    case "oriT":
      return "#A855F7";
    case "reporter":
      return "#22C55E";
    case "terminator":
    case "polyA_signal":
      return "#EF4444";
    case "tag":
    case "linker":
      return "#14B8A6";
    case "recombination_site":
      return "#EC4899";
    default:
      return "#6366F1";
  }
}

/**
 * Canonical orientation-independent DNA deduplication key (min of seq and revcomp).
 */
export function canonicalDnaKey(seq: string): string {
  const clean = normalizeSequence(seq, "dsDNA");
  const rc = reverseComplement(clean, false);
  return clean <= rc ? clean : rc;
}

/**
 * Compile and deduplicate DNA + protein feature templates into a validated `.cgpack`.
 */
export function buildFeaturePack(options: {
  id: string;
  name: string;
  version: string;
  description?: string;
  license?: FeaturePackLicense;
  builtAt?: string;
  dnaFeatures?: readonly FeaturePackEntry[];
  proteinFeatures?: readonly ProteinFeatureTemplate[];
}): FeaturePack {
  const seenDna = new Map<string, FeaturePackEntry>();
  let deduplicatedCount = 0;

  const seenProt = new Map<string, ProteinFeatureTemplate>();

  const upsertProtein = (entry: ProteinFeatureTemplate) => {
    const existing = seenProt.get(entry.aminoAcidSequence);
    if (existing) {
      deduplicatedCount += 1;
      const mergedAliases = new Set<string>([
        ...(existing.aliases ?? []),
        ...(entry.aliases ?? []),
        ...(entry.name && entry.name !== existing.name ? [entry.name] : []),
      ]);
      if (mergedAliases.size > 0) {
        existing.aliases = Array.from(mergedAliases);
      }
      return;
    }
    seenProt.set(entry.aminoAcidSequence, entry);
  };

  for (const raw of options.dnaFeatures ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const type = coerceFeatureType(raw.type);
    const color = raw.color || defaultColorForType(type);

    // Promote optional `aminoAcidSequence` on DNA FeaturePackEntry into 6-frame protein templates
    if (typeof raw.aminoAcidSequence === "string" && raw.aminoAcidSequence.trim().length > 0) {
      const cleanAa = raw.aminoAcidSequence.toUpperCase().replace(/[^ACDEFGHIKLMNPQRSTVWY]/g, "");
      if (cleanAa.length >= 6) {
        upsertProtein({
          id: `${raw.id || "pack"}-prot`,
          name: raw.name || "Unnamed",
          type,
          aminoAcidSequence: cleanAa,
          color,
          aliases: raw.aliases,
          description: raw.description,
          sourceDb: "Addgene-Open",
          accession: raw.accession,
          license: "CC-BY-4.0",
          category: type === "reporter" ? "reporter" : type === "resistance" ? "resistance" : "tag",
        });
      }
    }

    if (typeof raw.sequence !== "string") continue;
    const clean = normalizeSequence(raw.sequence, "dsDNA");
    if (clean.length === 0) continue;
    const key = canonicalDnaKey(clean);
    const existing = seenDna.get(key);
    if (existing) {
      deduplicatedCount += 1;
      // Merge aliases if distinct
      const mergedAliases = new Set<string>([
        ...(existing.aliases ?? []),
        ...(raw.aliases ?? []),
        ...(raw.name !== existing.name ? [raw.name] : []),
      ]);
      existing.aliases = Array.from(mergedAliases);
      continue;
    }
    seenDna.set(key, {
      ...raw,
      type,
      sequence: clean,
      color,
    });
  }

  for (const raw of options.proteinFeatures ?? []) {
    if (!raw || typeof raw !== "object" || typeof raw.aminoAcidSequence !== "string") continue;
    const cleanAa = raw.aminoAcidSequence.toUpperCase().replace(/[^ACDEFGHIKLMNPQRSTVWY]/g, "");
    if (cleanAa.length < 6) continue;
    const type = coerceFeatureType(raw.type);
    upsertProtein({
      ...raw,
      aminoAcidSequence: cleanAa,
      type,
      color: raw.color || defaultColorForType(type),
    });
  }

  const dnaFeatures = Array.from(seenDna.values());
  const proteinFeatures = Array.from(seenProt.values());

  return {
    schemaVersion: "1.0.0",
    id: options.id,
    name: options.name,
    version: options.version,
    description: options.description,
    license: options.license ?? "MIT",
    builtAt:
      typeof options.builtAt === "string" && options.builtAt.trim().length > 0
        ? options.builtAt
        : new Date().toISOString(),
    dnaFeatures,
    proteinFeatures,
    stats: {
      dnaCount: dnaFeatures.length,
      proteinCount: proteinFeatures.length,
      deduplicatedCount,
    },
  };
}

/**
 * Parse and validate a serialized `.cgpack` JSON string.
 */
export function parseFeaturePack(rawJson: string): FeaturePack {
  const parsed = JSON.parse(rawJson) as Partial<FeaturePack>;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Invalid feature pack: expected JSON object");
  }
  if (!parsed.id || !parsed.name) {
    throw new Error("Invalid feature pack: missing required `id` or `name`");
  }
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== "1.0.0") {
    throw new Error(
      `Unsupported feature pack schemaVersion "${String(parsed.schemaVersion)}" (expected "1.0.0")`,
    );
  }
  return buildFeaturePack({
    id: String(parsed.id),
    name: String(parsed.name),
    version: String(parsed.version ?? "1.0.0"),
    description: parsed.description ? String(parsed.description) : undefined,
    license: (parsed.license as FeaturePackLicense) ?? "MIT",
    builtAt: typeof parsed.builtAt === "string" ? parsed.builtAt : undefined,
    dnaFeatures: Array.isArray(parsed.dnaFeatures) ? parsed.dnaFeatures : [],
    proteinFeatures: Array.isArray(parsed.proteinFeatures) ? parsed.proteinFeatures : [],
  });
}

/**
 * Ingest FPbase JSON export (`[{ name, slug, seq, ex_max, em_max, ... }]`) into protein feature templates.
 */
export function ingestFpbaseJson(
  entries: ReadonlyArray<{
    name: string;
    slug?: string;
    seq?: string | null;
    ex_max?: number | null;
    em_max?: number | null;
    aliases?: string[];
  }>,
): ProteinFeatureTemplate[] {
  const out: ProteinFeatureTemplate[] = [];
  for (const e of entries) {
    if (!e.name || !e.seq) continue;
    const aa = e.seq.toUpperCase().replace(/[^ACDEFGHIKLMNPQRSTVWY]/g, "");
    if (aa.length < 15) continue;
    const em = e.em_max ?? undefined;
    const color =
      em && em >= 580
        ? "#F43F5E"
        : em && em >= 525
          ? "#EAB308"
          : em && em >= 495
            ? "#10B981"
            : "#38BDF8";
    out.push({
      id: `fpbase-${(e.slug ?? e.name).toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      name: e.name,
      type: "reporter",
      aminoAcidSequence: aa,
      color,
      aliases: e.aliases,
      description: `Fluorescent protein${e.ex_max && e.em_max ? ` (Ex ${e.ex_max} / Em ${e.em_max} nm)` : ""}.`,
      sourceDb: "FPbase",
      accession: e.slug,
      license: "CC-BY-4.0",
      category: "reporter",
      exMaxNm: e.ex_max ?? undefined,
      emMaxNm: e.em_max ?? undefined,
    });
  }
  return out;
}

/**
 * Ingest a TSV feature table (name\ttype\tsequence\tdescription\tlicense) into FeaturePackEntry items.
 */
export function ingestFeatureTsv(tsv: string, sourceDb = "Custom-TSV"): FeaturePackEntry[] {
  const lines = tsv.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  const out: FeaturePackEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i].split("\t");
    if (i === 0 && cols[0].toLowerCase() === "name" && cols[2]?.toLowerCase().includes("seq")) {
      continue;
    }
    const name = cols[0]?.trim();
    const type = coerceFeatureType(cols[1]);
    const seq = normalizeSequence(cols[2] ?? "", "dsDNA");
    if (!name || seq.length < 6) continue;
    out.push({
      id: `${sourceDb.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${i}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
      name,
      type,
      sequence: seq,
      color: defaultColorForType(type),
      description: cols[3]?.trim() || undefined,
      license: (cols[4]?.trim() as FeaturePackLicense) || "MIT",
      sourceDb,
    });
  }
  return out;
}

/**
 * Merge multiple feature packs into unified DNA and protein template arrays.
 */
export function mergeFeaturePacks(packs: readonly FeaturePack[]): {
  dnaFeatures: FeaturePackEntry[];
  proteinFeatures: ProteinFeatureTemplate[];
} {
  const merged = buildFeaturePack({
    id: "merged",
    name: "Merged Feature Packs",
    version: "1.0.0",
    dnaFeatures: packs.flatMap((p) => p.dnaFeatures),
    proteinFeatures: packs.flatMap((p) => p.proteinFeatures),
  });
  return {
    dnaFeatures: merged.dnaFeatures,
    proteinFeatures: merged.proteinFeatures,
  };
}
