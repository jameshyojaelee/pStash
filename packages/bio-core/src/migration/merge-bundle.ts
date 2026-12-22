/**
 * Unified migration router (`migrateFromFiles`) and deterministic, idempotent
 * vault merge planner (`mergeMigrationBundle`) with skip / rename / overwrite
 * conflict strategies and dry-run preview statistics.
 */

import type { Construct } from "../types/construct";
import { detectFormat, isSnapGeneBytes } from "../parsers/detect";
import { decodeUtf8, fileExtension } from "../parsers/utils";
import { migrateApeFiles } from "./ape-migrator";
import { isZipBytes, readZipEntries } from "./archive-utils";
import { migrateBenchlingFiles } from "./benchling-migrator";
import { migrateGeneiousFiles } from "./geneious-migrator";
import { migrateSnapGeneFiles } from "./snapgene-migrator";
import type {
  CategoryMergeStats,
  ConcreteMigrationSource,
  ExistingVaultState,
  MergeBundleOptions,
  MigrateOptions,
  MigrationBundle,
  MigrationCategory,
  MigrationConflictStrategy,
  MigrationFileEntry,
  MigrationMergeResult,
} from "./types";

const ALL_CATEGORIES: readonly MigrationCategory[] = [
  "constructs",
  "customFeatures",
  "enzymeSets",
  "oligos",
  "preferences",
  "crisprGuides",
  "labNotes",
];

/** Create an empty `ExistingVaultState` snapshot. */
export function createEmptyVaultState(): ExistingVaultState {
  return {
    constructs: [],
    customFeatures: [],
    enzymeSets: [],
    oligos: [],
    crisprGuides: [],
    labNotes: [],
  };
}

/**
 * Automatically infer which legacy platform (`snapgene`, `benchling`, `ape`, `geneious`)
 * produced a given set of migration files.
 */
export function detectMigrationSource(
  entries: MigrationFileEntry[]
): ConcreteMigrationSource {
  const scores: Record<ConcreteMigrationSource, number> = {
    snapgene: 0,
    benchling: 0,
    ape: 0,
    geneious: 0,
  };

  for (const entry of entries) {
    const lower = entry.relativePath.toLowerCase();
    const ext = fileExtension(entry.relativePath);

    // Binary magic bytes first
    if (isSnapGeneBytes(entry.bytes)) {
      scores.snapgene += ext === ".ftrs" ? 10 : 5;
      continue;
    }

    if (ext === ".geneious") {
      scores.geneious += 10;
      continue;
    }

    if (ext === ".zip" && isZipBytes(entry.bytes)) {
      const det = detectFormat(entry.bytes, entry.relativePath);
      if (det.format === "geneious") {
        scores.geneious += 10;
      } else if (det.format === "benchling-zip") {
        scores.benchling += 10;
      } else {
        // Peek inside zip entries for hints
        try {
          const zEntries = readZipEntries(entry.bytes);
          for (const z of zEntries) {
            const zp = z.path.toLowerCase();
            if (zp.endsWith(".geneious")) scores.geneious += 8;
            if (zp.endsWith(".html") || zp.endsWith(".htm")) scores.benchling += 4;
            if (zp.endsWith(".csv")) scores.benchling += 3;
            if (zp.endsWith(".gb") || zp.endsWith(".gbk")) scores.benchling += 2;
            if (zp.endsWith(".dna") || zp.endsWith(".ftrs")) scores.snapgene += 5;
            if (zp.endsWith(".ape")) scores.ape += 5;
          }
        } catch {
          // ignore corrupted zip during sniff
        }
      }
      continue;
    }

    // Filename & path cues
    if (
      lower.includes("snapgene") ||
      ext === ".dna" ||
      ext === ".rna" ||
      ext === ".prot" ||
      ext === ".ftrs" ||
      lower.includes("dna files/") ||
      lower.includes("protein files/")
    ) {
      scores.snapgene += 6;
    }
    if (
      ext === ".ape" ||
      lower.includes("default_features") ||
      lower.includes("default_enzymes") ||
      lower.includes("/ape/")
    ) {
      scores.ape += 8;
    }
    if (
      lower.includes("benchling") ||
      ext === ".html" ||
      ext === ".htm"
    ) {
      scores.benchling += 5;
    }
    if (lower.includes("geneious")) {
      scores.geneious += 6;
    }

    // Content cues for text files
    if (ext === ".gb" || ext === ".gbk" || ext === ".txt" || ext === ".csv") {
      const preview = decodeUtf8(entry.bytes.subarray(0, 2048));
      if (preview.includes("/ApEinfo_")) scores.ape += 6;
      if (preview.includes("benchling") || /\bseq_[A-Za-z0-9]{6,}\b/.test(preview)) {
        scores.benchling += 6;
      }
      if (preview.includes("Geneious")) scores.geneious += 6;
      if (preview.includes("SnapGene")) scores.snapgene += 6;
    }
  }

  let best: ConcreteMigrationSource = "snapgene";
  let bestScore = -1;
  const order: ConcreteMigrationSource[] = [
    "snapgene",
    "benchling",
    "ape",
    "geneious",
  ];
  for (const src of order) {
    if (scores[src] > bestScore) {
      bestScore = scores[src];
      best = src;
    }
  }
  return best;
}

/**
 * Migrate a list of virtual file entries from SnapGene, Benchling, ApE, or Geneious
 * into a unified `MigrationBundle` (auto-detecting source when `source` is `"auto"` or omitted).
 */
export function migrateFromFiles(
  entries: MigrationFileEntry[],
  options: MigrateOptions = {}
): MigrationBundle {
  const source: ConcreteMigrationSource =
    !options.source || options.source === "auto"
      ? detectMigrationSource(entries)
      : options.source;

  switch (source) {
    case "snapgene":
      return migrateSnapGeneFiles(entries, options);
    case "benchling":
      return migrateBenchlingFiles(entries, options);
    case "ape":
      return migrateApeFiles(entries, options);
    case "geneious":
      return migrateGeneiousFiles(entries, options);
    default: {
      const exhaustive: never = source;
      throw new Error(`Unsupported migration source: ${String(exhaustive)}`);
    }
  }
}

// ============================================================================
// Idempotent Vault Merge Planner
// ============================================================================

function emptyStats(): CategoryMergeStats {
  return { imported: 0, skipped: 0, renamed: 0, overwritten: 0, failed: 0 };
}

function generateUniqueName(
  baseName: string,
  existingLowerNames: { has(key: string): boolean }
): string {
  let n = 2;
  let candidate = `${baseName} (imported ${n})`;
  while (existingLowerNames.has(candidate.toLowerCase())) {
    n++;
    candidate = `${baseName} (imported ${n})`;
  }
  return candidate;
}

/** Fast deterministic dual-32-bit FNV-1a sequence fingerprint for O(1) conflict indexing. */
function hashSequenceKey(seq: string, salt: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < seq.length; i++) {
    const ch = seq.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${salt}:${seq.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

function cloneQualifiers(
  qualifiers?: Record<string, string[]>
): Record<string, string[]> | undefined {
  if (!qualifiers) return undefined;
  const copy: Record<string, string[]> = {};
  for (const [k, vals] of Object.entries(qualifiers)) {
    copy[k] = [...vals];
  }
  return copy;
}

function cloneCrisprGuide(g: NonNullable<Construct["crisprGuides"]>[number]): NonNullable<Construct["crisprGuides"]>[number] {
  return {
    ...g,
    ...(g.cloningOligos ? { cloningOligos: { ...g.cloningOligos } } : {}),
    ...(g.baseEditingHits
      ? { baseEditingHits: g.baseEditingHits.map((b) => ({ ...b })) }
      : {}),
  };
}

function cloneConstruct(c: Construct): Construct {
  return {
    ...c,
    features: c.features.map((f) => ({
      ...f,
      segments: f.segments.map((s) => ({ ...s })),
      ...(f.qualifiers ? { qualifiers: cloneQualifiers(f.qualifiers) } : {}),
    })),
    primers: c.primers.map((p) => ({ ...p })),
    history: c.history.map((h) => ({
      ...h,
      parentIds: [...h.parentIds],
      ...(h.parentNames ? { parentNames: [...h.parentNames] } : {}),
      ...(h.enzymesUsed ? { enzymesUsed: [...h.enzymesUsed] } : {}),
      ...(h.primersUsed ? { primersUsed: [...h.primersUsed] } : {}),
      ...(h.sourceSpans
        ? { sourceSpans: h.sourceSpans.map((sp) => ({ ...sp })) }
        : {}),
    })),
    alignments: c.alignments.map((a) => ({
      ...a,
      variants: a.variants.map((v) => ({ ...v })),
    })),
    ...(c.crisprGuides
      ? { crisprGuides: c.crisprGuides.map(cloneCrisprGuide) }
      : {}),
    metadata: {
      ...c.metadata,
      methylation: { ...c.metadata.methylation },
      tags: [...c.metadata.tags],
      ...(c.metadata.inventory ? { inventory: { ...c.metadata.inventory } } : {}),
      ...(c.metadata.preservedSnapGenePackets
        ? {
            preservedSnapGenePackets: c.metadata.preservedSnapGenePackets.map((p) => ({
              ...p,
            })),
          }
        : {}),
    },
  };
}

function cloneVaultState(state: ExistingVaultState): ExistingVaultState {
  return {
    constructs: state.constructs.map(cloneConstruct),
    customFeatures: state.customFeatures.map((f) => ({
      ...f,
      ...(f.qualifiers ? { qualifiers: cloneQualifiers(f.qualifiers) } : {}),
    })),
    enzymeSets: state.enzymeSets.map((e) => ({
      ...e,
      enzymes: [...e.enzymes],
      unresolvedEnzymes: [...e.unresolvedEnzymes],
      ...(e.suppliers ? { suppliers: [...e.suppliers] } : {}),
    })),
    oligos: state.oligos.map((o) => ({ ...o, tags: [...o.tags] })),
    ...(state.preferences
      ? {
          preferences: {
            ...state.preferences,
            ...(state.preferences.preferredSuppliers
              ? { preferredSuppliers: [...state.preferences.preferredSuppliers] }
              : {}),
            ...(state.preferences.featureTypeColors
              ? { featureTypeColors: { ...state.preferences.featureTypeColors } }
              : {}),
          },
        }
      : {}),
    crisprGuides: state.crisprGuides.map((g) => ({
      ...g,
      guide: cloneCrisprGuide(g.guide),
    })),
    labNotes: state.labNotes.map((n) => ({
      ...n,
      linkedConstructNames: [...n.linkedConstructNames],
      attachments: n.attachments.map((a) => ({ ...a })),
    })),
  };
}

/**
 * Merge a `MigrationBundle` into an existing pStash vault state deterministically
 * and idempotently, honoring `conflictStrategy` (`"skip" | "rename" | "overwrite"`)
 * and `dryRun` preview mode.
 */
export function mergeMigrationBundle(
  existingState: ExistingVaultState,
  bundle: MigrationBundle,
  conflictStrategy: MigrationConflictStrategy = "skip",
  options: MergeBundleOptions = {}
): MigrationMergeResult {
  const dryRun = options.dryRun ?? false;
  const includeSet = new Set<MigrationCategory>(
    options.include ?? ALL_CATEGORIES
  );

  // Work on a deep clone so existingState is never mutated
  const working = cloneVaultState(existingState);
  const counts = {
    constructs: emptyStats(),
    customFeatures: emptyStats(),
    enzymeSets: emptyStats(),
    oligos: emptyStats(),
    preferences: { applied: false },
    crisprGuides: emptyStats(),
    labNotes: emptyStats(),
  };
  const renamedItems: Array<{
    category: MigrationCategory;
    originalName: string;
    newName: string;
  }> = [];

  // 1. Constructs (O(1) Map lookup by normalized name OR sequence hash + topology)
  if (includeSet.has("constructs")) {
    counts.constructs.failed = bundle.diagnostics.filter((d) => d.level === "error").length;
    const byName = new Map<string, number>();
    const bySeqHash = new Map<string, number[]>();

    const indexConstruct = (c: Construct, idx: number) => {
      const lower = c.name.toLowerCase();
      if (!byName.has(lower)) byName.set(lower, idx);
      if (c.sequence.length > 0) {
        const hk = hashSequenceKey(c.sequence, c.topology);
        const bucket = bySeqHash.get(hk);
        if (bucket) {
          if (!bucket.includes(idx)) bucket.push(idx);
        } else {
          bySeqHash.set(hk, [idx]);
        }
      }
    };

    const deindexConstruct = (c: Construct, idx: number) => {
      const lower = c.name.toLowerCase();
      if (byName.get(lower) === idx) byName.delete(lower);
      if (c.sequence.length > 0) {
        const hk = hashSequenceKey(c.sequence, c.topology);
        const bucket = bySeqHash.get(hk);
        if (bucket) {
          const pos = bucket.indexOf(idx);
          if (pos !== -1) bucket.splice(pos, 1);
          if (bucket.length === 0) bySeqHash.delete(hk);
        }
      }
    };

    for (let i = 0; i < working.constructs.length; i++) {
      indexConstruct(working.constructs[i], i);
    }

    for (const item of bundle.constructs) {
      const incoming = cloneConstruct(item.construct);
      const lower = incoming.name.toLowerCase();
      let conflictIdx = byName.get(lower) ?? -1;

      if (incoming.sequence.length > 0) {
        const hk = hashSequenceKey(incoming.sequence, incoming.topology);
        const bucket = bySeqHash.get(hk);
        if (bucket) {
          for (const candidateIdx of bucket) {
            const existing = working.constructs[candidateIdx];
            if (
              existing.sequence === incoming.sequence &&
              existing.topology === incoming.topology
            ) {
              if (conflictIdx === -1 || candidateIdx < conflictIdx) {
                conflictIdx = candidateIdx;
              }
              break;
            }
          }
        }
      }

      if (conflictIdx === -1) {
        const newIdx = working.constructs.length;
        working.constructs.push(incoming);
        indexConstruct(incoming, newIdx);
        counts.constructs.imported++;
      } else if (conflictStrategy === "skip") {
        counts.constructs.skipped++;
      } else if (conflictStrategy === "overwrite") {
        const nameConflictIdx = byName.get(lower);
        const prev = working.constructs[conflictIdx];
        deindexConstruct(prev, conflictIdx);
        working.constructs[conflictIdx] = incoming;
        indexConstruct(incoming, conflictIdx);
        // If incoming conflicted by sequence with one construct and by name with a *different* construct,
        // remove the extra colliding name entry and rebuild indices so no duplicate names remain.
        if (nameConflictIdx !== undefined && nameConflictIdx !== conflictIdx) {
          working.constructs.splice(nameConflictIdx, 1);
          byName.clear();
          bySeqHash.clear();
          for (let i = 0; i < working.constructs.length; i++) {
            indexConstruct(working.constructs[i], i);
          }
        }
        counts.constructs.overwritten++;
      } else {
        const newName = generateUniqueName(incoming.name, byName);
        renamedItems.push({
          category: "constructs",
          originalName: incoming.name,
          newName,
        });
        incoming.name = newName;
        incoming.id = `${incoming.id}-${working.constructs.length + 1}`;
        const newIdx = working.constructs.length;
        working.constructs.push(incoming);
        indexConstruct(incoming, newIdx);
        counts.constructs.renamed++;
        counts.constructs.imported++;
      }
    }
  }

  // 2. Custom Features (O(1) Map lookup by normalized name OR sequence hash + type)
  if (includeSet.has("customFeatures")) {
    const byName = new Map<string, number>();
    const bySeqType = new Map<string, number[]>();

    const indexFeature = (f: (typeof working.customFeatures)[number], idx: number) => {
      const lower = f.name.toLowerCase();
      if (!byName.has(lower)) byName.set(lower, idx);
      const hk = hashSequenceKey(f.sequence, f.type);
      const bucket = bySeqType.get(hk);
      if (bucket) {
        if (!bucket.includes(idx)) bucket.push(idx);
      } else {
        bySeqType.set(hk, [idx]);
      }
    };

    const deindexFeature = (f: (typeof working.customFeatures)[number], idx: number) => {
      const lower = f.name.toLowerCase();
      if (byName.get(lower) === idx) byName.delete(lower);
      const hk = hashSequenceKey(f.sequence, f.type);
      const bucket = bySeqType.get(hk);
      if (bucket) {
        const pos = bucket.indexOf(idx);
        if (pos !== -1) bucket.splice(pos, 1);
        if (bucket.length === 0) bySeqType.delete(hk);
      }
    };

    for (let i = 0; i < working.customFeatures.length; i++) {
      indexFeature(working.customFeatures[i], i);
    }

    for (const item of bundle.customFeatures) {
      const incoming = { ...item };
      let conflictIdx = byName.get(incoming.name.toLowerCase()) ?? -1;
      const hk = hashSequenceKey(incoming.sequence, incoming.type);
      const bucket = bySeqType.get(hk);
      if (bucket) {
        for (const candidateIdx of bucket) {
          const existing = working.customFeatures[candidateIdx];
          if (
            existing.sequence === incoming.sequence &&
            existing.type === incoming.type
          ) {
            if (conflictIdx === -1 || candidateIdx < conflictIdx) {
              conflictIdx = candidateIdx;
            }
            break;
          }
        }
      }

      if (conflictIdx === -1) {
        const newIdx = working.customFeatures.length;
        working.customFeatures.push(incoming);
        indexFeature(incoming, newIdx);
        counts.customFeatures.imported++;
      } else if (conflictStrategy === "skip") {
        counts.customFeatures.skipped++;
      } else if (conflictStrategy === "overwrite") {
        deindexFeature(working.customFeatures[conflictIdx], conflictIdx);
        working.customFeatures[conflictIdx] = incoming;
        indexFeature(incoming, conflictIdx);
        counts.customFeatures.overwritten++;
      } else {
        const newName = generateUniqueName(incoming.name, byName);
        renamedItems.push({
          category: "customFeatures",
          originalName: incoming.name,
          newName,
        });
        incoming.name = newName;
        incoming.id = `${incoming.id}-${working.customFeatures.length + 1}`;
        const newIdx = working.customFeatures.length;
        working.customFeatures.push(incoming);
        indexFeature(incoming, newIdx);
        counts.customFeatures.renamed++;
        counts.customFeatures.imported++;
      }
    }
  }

  // 3. Enzyme Sets (O(1) Map lookup by normalized name)
  if (includeSet.has("enzymeSets")) {
    const byName = new Map<string, number>();
    for (let i = 0; i < working.enzymeSets.length; i++) {
      const lower = working.enzymeSets[i].name.toLowerCase();
      if (!byName.has(lower)) byName.set(lower, i);
    }

    for (const item of bundle.enzymeSets) {
      const incoming = {
        ...item,
        enzymes: [...item.enzymes],
        unresolvedEnzymes: [...item.unresolvedEnzymes],
        ...(item.suppliers ? { suppliers: [...item.suppliers] } : {}),
      };
      const lower = incoming.name.toLowerCase();
      const conflictIdx = byName.get(lower) ?? -1;

      if (conflictIdx === -1) {
        const newIdx = working.enzymeSets.length;
        working.enzymeSets.push(incoming);
        byName.set(lower, newIdx);
        counts.enzymeSets.imported++;
      } else if (conflictStrategy === "skip") {
        counts.enzymeSets.skipped++;
      } else if (conflictStrategy === "overwrite") {
        working.enzymeSets[conflictIdx] = incoming;
        counts.enzymeSets.overwritten++;
      } else {
        const newName = generateUniqueName(incoming.name, byName);
        renamedItems.push({
          category: "enzymeSets",
          originalName: incoming.name,
          newName,
        });
        incoming.name = newName;
        incoming.id = `${incoming.id}-${working.enzymeSets.length + 1}`;
        const newIdx = working.enzymeSets.length;
        working.enzymeSets.push(incoming);
        byName.set(newName.toLowerCase(), newIdx);
        counts.enzymeSets.renamed++;
        counts.enzymeSets.imported++;
      }
    }
  }

  // 4. Oligos (O(1) Map lookup by normalized name OR uppercase sequence)
  if (includeSet.has("oligos")) {
    const byName = new Map<string, number>();
    const bySeq = new Map<string, number>();

    const indexOligo = (o: (typeof working.oligos)[number], idx: number) => {
      const lower = o.name.toLowerCase();
      if (!byName.has(lower)) byName.set(lower, idx);
      const upperSeq = o.sequence.toUpperCase();
      if (!bySeq.has(upperSeq)) bySeq.set(upperSeq, idx);
    };

    const deindexOligo = (o: (typeof working.oligos)[number], idx: number) => {
      const lower = o.name.toLowerCase();
      if (byName.get(lower) === idx) byName.delete(lower);
      const upperSeq = o.sequence.toUpperCase();
      if (bySeq.get(upperSeq) === idx) bySeq.delete(upperSeq);
    };

    for (let i = 0; i < working.oligos.length; i++) {
      indexOligo(working.oligos[i], i);
    }

    for (const item of bundle.oligos) {
      const incoming = { ...item, tags: [...item.tags] };
      const nameIdx = byName.get(incoming.name.toLowerCase());
      const seqIdx = bySeq.get(incoming.sequence.toUpperCase());
      let conflictIdx = -1;
      if (nameIdx !== undefined && seqIdx !== undefined) {
        conflictIdx = Math.min(nameIdx, seqIdx);
      } else if (nameIdx !== undefined) {
        conflictIdx = nameIdx;
      } else if (seqIdx !== undefined) {
        conflictIdx = seqIdx;
      }

      if (conflictIdx === -1) {
        const newIdx = working.oligos.length;
        working.oligos.push(incoming);
        indexOligo(incoming, newIdx);
        counts.oligos.imported++;
      } else if (conflictStrategy === "skip") {
        counts.oligos.skipped++;
      } else if (conflictStrategy === "overwrite") {
        deindexOligo(working.oligos[conflictIdx], conflictIdx);
        working.oligos[conflictIdx] = incoming;
        indexOligo(incoming, conflictIdx);
        counts.oligos.overwritten++;
      } else {
        const newName = generateUniqueName(incoming.name, byName);
        renamedItems.push({
          category: "oligos",
          originalName: incoming.name,
          newName,
        });
        incoming.name = newName;
        incoming.id = `${incoming.id}-${working.oligos.length + 1}`;
        const newIdx = working.oligos.length;
        working.oligos.push(incoming);
        indexOligo(incoming, newIdx);
        counts.oligos.renamed++;
        counts.oligos.imported++;
      }
    }
  }

  // 5. Preferences
  if (includeSet.has("preferences") && bundle.preferences) {
    if (!working.preferences || conflictStrategy === "overwrite") {
      working.preferences = {
        ...(working.preferences ?? {}),
        ...bundle.preferences,
        featureTypeColors: {
          ...(working.preferences?.featureTypeColors ?? {}),
          ...(bundle.preferences.featureTypeColors ?? {}),
        },
      };
      counts.preferences.applied = true;
    } else if (conflictStrategy === "skip") {
      // Fill in only missing fields when skipping existing preferences
      working.preferences = {
        ...bundle.preferences,
        ...working.preferences,
        featureTypeColors: {
          ...(bundle.preferences.featureTypeColors ?? {}),
          ...(working.preferences.featureTypeColors ?? {}),
        },
      };
      counts.preferences.applied = true;
    } else {
      working.preferences = {
        ...working.preferences,
        ...bundle.preferences,
        featureTypeColors: {
          ...(working.preferences.featureTypeColors ?? {}),
          ...(bundle.preferences.featureTypeColors ?? {}),
        },
      };
      counts.preferences.applied = true;
    }
  }

  // 6. CRISPR Guides (O(1) Map lookup by constructName + spacer + pam)
  if (includeSet.has("crisprGuides")) {
    const guideKey = (g: (typeof working.crisprGuides)[number]) =>
      `${(g.constructName ?? "").toLowerCase()}\0${g.guide.spacer}\0${g.guide.pam}`;
    const byKey = new Map<string, number>();
    for (let i = 0; i < working.crisprGuides.length; i++) {
      const k = guideKey(working.crisprGuides[i]);
      if (!byKey.has(k)) byKey.set(k, i);
    }

    for (const item of bundle.crisprGuides) {
      const incoming = { ...item, guide: { ...item.guide } };
      const k = guideKey(incoming);
      const conflictIdx = byKey.get(k) ?? -1;

      if (conflictIdx === -1) {
        const newIdx = working.crisprGuides.length;
        working.crisprGuides.push(incoming);
        byKey.set(k, newIdx);
        counts.crisprGuides.imported++;
      } else if (conflictStrategy === "skip") {
        counts.crisprGuides.skipped++;
      } else if (conflictStrategy === "overwrite") {
        working.crisprGuides[conflictIdx] = incoming;
        counts.crisprGuides.overwritten++;
      } else {
        incoming.guide.id = `${incoming.guide.id}-${working.crisprGuides.length + 1}`;
        working.crisprGuides.push(incoming);
        counts.crisprGuides.renamed++;
        counts.crisprGuides.imported++;
      }
    }
  }

  // 7. Lab Notes (O(1) Map lookup by title + folder)
  if (includeSet.has("labNotes")) {
    const noteKey = (title: string, folder: string) =>
      `${title.toLowerCase()}\0${folder.toLowerCase()}`;
    const titles = new Set<string>();
    const byTitleFolder = new Map<string, number>();
    for (let i = 0; i < working.labNotes.length; i++) {
      const n = working.labNotes[i];
      titles.add(n.title.toLowerCase());
      const k = noteKey(n.title, n.folder);
      if (!byTitleFolder.has(k)) byTitleFolder.set(k, i);
    }

    for (const item of bundle.labNotes) {
      const incoming = {
        ...item,
        linkedConstructNames: [...item.linkedConstructNames],
        attachments: item.attachments.map((a) => ({ ...a })),
      };
      const k = noteKey(incoming.title, incoming.folder);
      const conflictIdx = byTitleFolder.get(k) ?? -1;

      if (conflictIdx === -1) {
        const newIdx = working.labNotes.length;
        working.labNotes.push(incoming);
        titles.add(incoming.title.toLowerCase());
        byTitleFolder.set(k, newIdx);
        counts.labNotes.imported++;
      } else if (conflictStrategy === "skip") {
        counts.labNotes.skipped++;
      } else if (conflictStrategy === "overwrite") {
        working.labNotes[conflictIdx] = incoming;
        counts.labNotes.overwritten++;
      } else {
        const newTitle = generateUniqueName(incoming.title, titles);
        renamedItems.push({
          category: "labNotes",
          originalName: incoming.title,
          newName: newTitle,
        });
        incoming.title = newTitle;
        incoming.id = `${incoming.id}-${working.labNotes.length + 1}`;
        const newIdx = working.labNotes.length;
        working.labNotes.push(incoming);
        titles.add(newTitle.toLowerCase());
        byTitleFolder.set(noteKey(newTitle, incoming.folder), newIdx);
        counts.labNotes.renamed++;
        counts.labNotes.imported++;
      }
    }
  }

  return {
    summary: {
      dryRun,
      conflictStrategy,
      source: bundle.source,
      counts,
      renamedItems,
    },
    mergedState: dryRun ? cloneVaultState(existingState) : working,
    diagnostics: [...bundle.diagnostics],
  };
}
