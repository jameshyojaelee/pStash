/**
 * Pure helpers for the Order Planner modal. Everything here is a thin adapter over @pstash/bio-core:
 * no bio logic is duplicated and nothing touches the network.
 */
import {
  type Construct,
  type ExperimentConstructSpec,
  type ExperimentOrderSpec,
  type IdtKind,
  type InventoryKind,
  type InventoryRecord,
  type Primer,
  type TwistKind,
  type VendorSequenceEntry,
  VendorOrderError,
  checkIdtLimits,
  checkTwistLimits,
  createBaseConstruct,
  createZipArchive,
  exportIdtEblocksPlateCsv,
  exportIdtGblocksCsv,
  exportIdtOligoOrder,
  exportIdtOpoolsCsv,
  exportTwistClonalManifestTsv,
  exportTwistFasta,
  exportTwistUploadCsv,
  formatIdtLimitsTsv,
  formatTwistLimitsTsv,
  isUnsafeItemName,
  matchInventory,
  normalizeVendorOligoSequence,
  simulateDigest,
  parseInventorySnapshot,
  planExperimentOrders,
  sanitizeZipEntryPath,
  type PolymeraseId,
} from "@pstash/bio-core";
import { type SaveFileResult, saveExportFile } from "../../lib/file-export";

export type PlannerExportFormat =
  | "idt_bulk_tsv"
  | "idt_bulk_csv"
  | "idt_plate_csv"
  | "idt_gblocks_csv"
  | "idt_eblocks_plate_csv"
  | "idt_opools_csv"
  | "twist_fragments_csv"
  | "twist_clonal_csv"
  | "twist_fasta";

export const PLANNER_EXPORT_FORMATS: ReadonlyArray<{ id: PlannerExportFormat; label: string }> = [
  { id: "idt_bulk_tsv", label: "IDT oligos (bulk TSV)" },
  { id: "idt_bulk_csv", label: "IDT oligos (bulk CSV)" },
  { id: "idt_plate_csv", label: "IDT oligos (96-well plate CSV)" },
  { id: "idt_gblocks_csv", label: "IDT gBlocks (CSV)" },
  { id: "idt_eblocks_plate_csv", label: "IDT eBlocks (plate CSV)" },
  { id: "idt_opools_csv", label: "IDT oPools (CSV + key)" },
  { id: "twist_fragments_csv", label: "Twist gene fragments (CSV)" },
  { id: "twist_clonal_csv", label: "Twist clonal genes (CSV + manifest)" },
  { id: "twist_fasta", label: "Twist gene fragments (FASTA)" },
];

export const PLANNER_STRATEGIES = ["restriction_swap", "gibson", "golden_gate", "pcr_amplicon", "sdm", "direct_fragment", "clonal_gene"] as const;

/** Workspace constructs and oligos as inventory, kept apart so oligos also drive the REUSE_CANDIDATE scan. */
export function workspaceInventory(constructs: readonly Construct[], oligos: readonly Primer[]): { oligos: InventoryRecord[]; inventory: InventoryRecord[] } {
  return {
    oligos: oligos.map((o) => ({ id: `ws-oligo:${o.id}`, name: o.name, sequence: o.sequence, kind: "oligo" as const, source: "workspace oligos", location: o.notes })),
    inventory: constructs
      .filter((c) => c.moleculeType !== "protein")
      .map((c) => ({ id: `ws:${c.id}`, name: c.name, sequence: c.sequence, kind: "construct" as const, source: "workspace", topology: c.topology })),
  };
}

export function findConstruct(constructs: readonly Construct[], ref: string): Construct {
  const q = ref.trim().toLowerCase();
  const hit = constructs.find((c) => c.name.toLowerCase() === q || c.id.toLowerCase() === q);
  if (!hit) throw new Error(`"${ref}" is not a construct in the open workspace`);
  if (hit.moleculeType === "protein") throw new Error(`"${ref}" is a protein; planning needs DNA`);
  return hit;
}

export interface PlannerInputs {
  spec: ExperimentOrderSpec;
  constructs: readonly Construct[];
  oligos: readonly Primer[];
  sheets: readonly InventoryRecord[];
  plateThreshold: number;
  polymerase: PolymeraseId;
  poolName?: string;
}

export function runPlanner(i: PlannerInputs) {
  const ws = workspaceInventory(i.constructs, i.oligos);
  const sheetOligos = i.sheets.filter((r) => r.kind === "oligo");
  const sheetOther = i.sheets.filter((r) => r.kind !== "oligo");
  return planExperimentOrders(
    i.spec,
    {
      loadConstruct: (ref) => {
        // a slice like pUC19:400-2200:rc is resolved by the planner; only the name reaches this lookup
        return findConstruct(i.constructs, ref);
      },
      oligos: [...ws.oligos, ...sheetOligos],
      inventory: [...ws.inventory, ...sheetOther],
    },
    { plateThreshold: i.plateThreshold, polymerase: i.polymerase, poolName: i.poolName || undefined },
  );
}

/** Empty row for the interactive builder. */
export function blankRow(n: number): ExperimentConstructSpec {
  return { id: `C${n}`, strategy: "restriction_swap" };
}

/** Seed a runnable example from whatever DNA constructs are open. */
export function sampleSpec(constructs: readonly Construct[]): ExperimentOrderSpec {
  const dna = constructs.filter((c) => c.moleculeType !== "protein" && c.sequence.length >= 1500);
  const backbone = dna.find((c) => c.topology === "circular") ?? dna[0];
  if (!backbone) return { constructs: [blankRow(1)] };
  const cds = backbone.features.find((f) => f.type === "CDS" && f.segments.length > 0);
  const rows: ExperimentConstructSpec[] = [
    { id: "SAMPLE_PCR_1", strategy: "pcr_amplicon", backbone: backbone.name, insert: `${Math.floor(backbone.sequence.length * 0.2)}-${Math.floor(backbone.sequence.length * 0.2) + 600}` },
  ];
  if (cds) rows.push({ id: "SAMPLE_PCR_2", strategy: "pcr_amplicon", backbone: backbone.name, cdsFeature: cds.name });
  rows.push({ id: "SAMPLE_FRAGMENT_1", strategy: "direct_fragment", insert: sampleSequence(420) });
  // a cloning row with a diagnostic digest so one click on Plan Orders also shows the expected gel
  if (backbone.topology === "circular") {
    const cutters = ["EcoRI", "HindIII", "BamHI", "XbaI", "NdeI", "SalI", "PstI"];
    const enzyme = cutters.find((e) => { try { return simulateDigest(backbone, [e]).length >= 2; } catch { return false; } }) ?? cutters.find((e) => { try { return simulateDigest(backbone, [e]).length >= 1; } catch { return false; } });
    if (enzyme) rows.push({ id: "SAMPLE_GIBSON_1", strategy: "gibson", backbone: backbone.name, insert: sampleSequence(500), verifyEnzymes: [enzyme] });
  }
  return { constructs: rows };
}

function sampleSequence(n: number): string {
  let x = 12345;
  let s = "";
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    s += "ACGT"[(x >> 16) & 3];
  }
  return s;
}

export interface SheetPreviewRow {
  name: string;
  kind: "oligo" | "fragment" | "plasmid";
  length: number;
  snippet: string;
  record: InventoryRecord;
  inWorkspace: boolean;
  /** The name starts with a spreadsheet formula character or has control characters: it is not imported. */
  unsafeName: boolean;
  matchedName?: string;
}

function previewMatchKey(kind: InventoryKind, name: string, seq: string): string {
  const clean = seq.replace(/\s+/g, "");
  if (kind === "oligo") {
    try {
      return `o\0${name}\0${normalizeVendorOligoSequence(clean)}`;
    } catch {
      return `o\0${name}\0${clean.toUpperCase()}`;
    }
  }
  return `f\0${name}\0${clean.toUpperCase()}`;
}

/** Parse a pasted/uploaded past order sheet and mark what the workspace already holds. */
export function previewSheet(text: string, label: string, constructs: readonly Construct[], oligos: readonly Primer[]): SheetPreviewRow[] {
  const records = parseInventorySnapshot(text, label);
  const ws = workspaceInventory(constructs, oligos);
  const matched = matchInventory(
    records.map((r) => ({ name: r.name, sequence: r.sequence, kind: (r.kind === "oligo" ? "oligo" : "fragment") as InventoryKind })),
    [...ws.oligos, ...ws.inventory],
  );
  const byNameSeq = new Map<string, (typeof matched)[number]>();
  const byName = new Map<string, (typeof matched)[number]>();
  for (const m of matched) {
    byNameSeq.set(previewMatchKey(m.kind, m.name, m.sequence), m);
    if (!byName.has(m.name)) byName.set(m.name, m);
    for (const alias of m.aliases) {
      byNameSeq.set(previewMatchKey(m.kind, alias, m.sequence), m);
      if (!byName.has(alias)) byName.set(alias, m);
    }
  }
  return records.map((r) => {
    const kind: InventoryKind = r.kind === "oligo" ? "oligo" : "fragment";
    const m = byNameSeq.get(previewMatchKey(kind, r.name, r.sequence)) ?? byName.get(r.name);
    const bare = r.sequence.replace(/\/[^/]*\//g, "").replace(/\*/g, "");
    return {
      name: r.name,
      kind: r.kind === "oligo" ? "oligo" : r.kind === "construct" ? "plasmid" : "fragment",
      length: bare.length,
      snippet: bare.length > 36 ? `${bare.slice(0, 30)}…${bare.slice(-6)}` : bare,
      record: r,
      inWorkspace: m?.status === "HAVE_IT",
      unsafeName: isUnsafeItemName(r.name),
      matchedName: m?.matchedName,
    };
  });
}

let idCounter = 0;
export function oligoFromRecord(r: InventoryRecord): Primer {
  idCounter += 1;
  return {
    id: `order-${Date.now().toString(36)}-${idCounter}`,
    name: r.name,
    sequence: r.sequence,
    start: 0,
    end: 0,
    strand: 1,
    notes: r.location ? `Imported from order sheet ${r.source} (${r.location})` : `Imported from order sheet ${r.source}`,
  };
}

export function constructFromRecord(r: InventoryRecord): Construct {
  return createBaseConstruct({ name: r.name, sequence: r.sequence, topology: "linear", tags: ["imported-order-sheet"] });
}

export interface ExportOptions {
  scale?: VendorSequenceEntry["scale"];
  purification?: VendorSequenceEntry["purification"];
  vector?: string;
  poolName?: string;
}

export interface ExportResult {
  files: Array<{ name: string; content: string }>;
  error?: string;
}

/** Build one vendor sheet. A vendor-limit failure is returned as `error` (nothing partial is produced). */
export function buildExport(format: PlannerExportFormat, items: ReadonlyArray<{ name: string; sequence: string }>, o: ExportOptions): ExportResult {
  try {
    if (items.length === 0) throw new Error("Select at least one item");
    const entries: VendorSequenceEntry[] = items.map((i) => ({ name: i.name, sequence: i.sequence, scale: o.scale, purification: o.purification, vector: o.vector || undefined }));
    switch (format) {
      case "idt_bulk_tsv":
        return { files: [{ name: "idt_oligos.tsv", content: exportIdtOligoOrder(entries, "idt_bulk_tsv") }] };
      case "idt_bulk_csv":
        return { files: [{ name: "idt_oligos.csv", content: exportIdtOligoOrder(entries, "idt_bulk_csv") }] };
      case "idt_plate_csv":
        return { files: [{ name: "idt_oligo_plate.csv", content: exportIdtOligoOrder(entries, "idt_plate") }] };
      case "idt_gblocks_csv":
        return { files: [{ name: "idt_gblocks.csv", content: exportIdtGblocksCsv(entries) }] };
      case "idt_eblocks_plate_csv":
        return { files: [{ name: "idt_eblocks_plate.csv", content: exportIdtEblocksPlateCsv(entries) }] };
      case "idt_opools_csv": {
        if (!o.poolName?.trim()) throw new Error("Pool name is required for oPools");
        const pool = exportIdtOpoolsCsv(entries, o.poolName);
        return { files: [{ name: "idt_opools.csv", content: pool.csv }, { name: "idt_opools_key.tsv", content: pool.keyTsv }] };
      }
      case "twist_fragments_csv":
        return {
          files: [
            { name: "twist_gene_fragments.csv", content: exportTwistUploadCsv(entries, "gene_fragment") },
            { name: "twist_limits_check.tsv", content: formatTwistLimitsTsv(entries.map((e) => checkTwistLimits(e.name, e.sequence, "gene_fragment"))) },
          ],
        };
      case "twist_clonal_csv":
        return {
          files: [
            { name: "twist_clonal_genes.csv", content: exportTwistUploadCsv(entries, "clonal_gene") },
            { name: "twist_clonal_manifest.tsv", content: exportTwistClonalManifestTsv(entries) },
          ],
        };
      case "twist_fasta":
        return { files: [{ name: "twist_gene_fragments.fasta", content: exportTwistFasta(entries, "gene_fragment") }] };
    }
  } catch (e) {
    const msg = e instanceof VendorOrderError ? `${e.message}${e.issues.length ? `\n- ${e.issues.join("\n- ")}` : ""}` : e instanceof Error ? e.message : String(e);
    return { files: [], error: msg };
  }
}

export type LimitVendor = "twist" | "idt";
export interface LimitRow {
  name: string;
  length: number;
  gcPct: number;
  windowGc?: string;
  homopolymer: string;
  repeats: string;
  oligoClass: string;
  overall: "PASS" | "FLAG" | "FAIL";
  note: string;
}

export function runLimitCheck(vendor: LimitVendor, kind: string, items: ReadonlyArray<{ name: string; sequence: string }>): { rows: LimitRow[]; tsv: string; errors: string[] } {
  const rows: LimitRow[] = [];
  const errors: string[] = [];
  const twistReports = [];
  const idtReports = [];
  for (const it of items) {
    try {
      if (vendor === "twist") {
        const r = checkTwistLimits(it.name, it.sequence, kind as TwistKind);
        twistReports.push(r);
        rows.push({
          name: r.name, length: r.length, gcPct: r.avgGcPct, windowGc: `${r.minWindowGcPct50bp}–${r.maxWindowGcPct50bp}`,
          homopolymer: `${r.longestHomopolymer} nt`, repeats: `tandem ${r.longestTandemRepeatNt} · direct ${r.longestDirectRepeatNt} · inverted ${r.longestInvertedRepeatStemNt}`,
          oligoClass: "", overall: r.overall, note: r.lengthStatus === "FAIL" ? "length outside Twist range" : "",
        });
      } else {
        const r = checkIdtLimits(it.name, it.sequence, kind as IdtKind);
        idtReports.push(r);
        rows.push({
          name: r.name, length: r.length, gcPct: r.avgGcPct,
          homopolymer: `A/T ${r.longestAtHomopolymer} · G/C ${r.longestGcHomopolymer}`,
          repeats: `tandem ${r.longestTandemRepeatNt} · direct ${r.longestDirectRepeatNt} · inverted ${r.longestInvertedRepeatStemNt}`,
          oligoClass: r.oligoClass, overall: r.overall, note: r.notes.join("; "),
        });
      }
    } catch (e) {
      errors.push(`${it.name}: ${e instanceof VendorOrderError ? `${e.message} (${e.issues.join("; ")})` : e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { rows, tsv: vendor === "twist" ? formatTwistLimitsTsv(twistReports) : formatIdtLimitsTsv(idtReports), errors };
}

export function parseSequenceInput(text: string): Array<{ name: string; sequence: string }> {
  const t = text.trim();
  if (!t) return [];
  if (t.startsWith(">") || t.includes(",") || t.includes("\t")) {
    const recs = parseInventorySnapshot(t, "pasted");
    if (recs.length > 0) return recs.map((r) => ({ name: r.name, sequence: r.sequence }));
  }
  return t
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l, i) => ({ name: `sequence_${i + 1}`, sequence: l }));
}

/**
 * Bundle all generated text/SVG order-plan files into a single Stored (method 0) ZIP archive
 * so browsers and desktop WKWebView do not throttle multi-file downloads.
 */
export function buildOrderBundleZip(
  files: Record<string, string>,
  rootFolder = "pstash_order_plan",
): Uint8Array {
  const safeRoot = sanitizeZipEntryPath(rootFolder).replace(/\/+$/, "");
  const entries: Array<{ path: string; data: string }> = [];
  for (const [name, content] of Object.entries(files)) {
    const safeName = sanitizeZipEntryPath(name).replace(/^\/+/, "");
    if (!safeName || safeName.endsWith("/")) continue;
    entries.push({
      path: safeRoot ? `${safeRoot}/${safeName}` : safeName,
      data: content,
    });
  }
  if (entries.length === 0) return new Uint8Array(0);
  return createZipArchive(entries);
}

/** Package an order-plan file map into a `.zip` and save it through the destination-aware exporter. */
export function downloadOrderBundleZip(
  files: Record<string, string>,
  filename = "pstash_order_plan.zip",
): Promise<SaveFileResult> {
  const bytes = buildOrderBundleZip(files, filename.replace(/\.zip$/i, ""));
  if (bytes.length === 0) {
    return Promise.resolve({ status: "cancelled", method: "none" });
  }
  return downloadBlob(filename, bytes, "application/zip");
}

export function downloadBlob(
  filename: string,
  content: string | Uint8Array,
  mime = "text/plain;charset=utf-8",
): Promise<SaveFileResult> {
  return saveExportFile({ filename, content, mimeType: mime });
}
