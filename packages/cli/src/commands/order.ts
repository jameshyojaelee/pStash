import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import {
  EXPERIMENT_STRATEGIES,
  IDT_KINDS,
  type ExperimentOrderSpec,
  type IdtKind,
  type ImportedOligoEntry,
  type InventoryKind,
  type InventoryRecord,
  type PolymeraseId,
  type ReuseCandidate,
  type TwistKind,
  type VendorSequenceEntry,
  VendorOrderError,
  checkIdtLimits,
  checkTwistLimits,
  createBaseConstruct,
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
  parseExperimentTable,
  parseInventorySnapshot,
  planExperimentOrders,
} from "@pstash/bio-core";
import { VaultManager } from "@pstash/mcp-server";
import { ansi, printError, printJson, renderTable } from "../formatters";
import { VALID_POLYMERASES, assertDnaConstruct, assertOneOf, loadConstructFromArg, parseStrictInt } from "../io-helpers";
import { syncConstructCreated } from "../sync-client";

const EXPORT_FORMATS = [
  "idt_bulk_csv",
  "idt_bulk_tsv",
  "idt_plate",
  "idt_gblocks_csv",
  "idt_eblocks_plate",
  "idt_opools_csv",
  "twist_gene_fragments_csv",
  "twist_clonal_genes_csv",
] as const;
type ExportFormat = (typeof EXPORT_FORMATS)[number];

const collect = (value: string, previous: string[]): string[] => [...previous, value];
const sha256 = (data: string | Uint8Array): string => crypto.createHash("sha256").update(data).digest("hex");

function itemNameSeqKey(name: string, sequence: string, kind: InventoryKind = "fragment"): string {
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

function readTextFile(file: string): string {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`File not found: ${file}`);
  return fs.readFileSync(abs, "utf8");
}

function writeText(file: string, content: string): string {
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

/** Vault oligos and DNA constructs as inventory records. */
function vaultInventory(vault: VaultManager, warnings: string[]): InventoryRecord[] {
  const out: InventoryRecord[] = [];
  for (const o of vault.readOligos()) {
    out.push({ id: `vault-oligo:${o.id}`, name: o.name, sequence: o.sequence, kind: "oligo", source: "vault:oligos", location: o.boxLocation });
  }
  for (const summary of vault.listConstructs()) {
    if (summary.moleculeType === "protein") continue;
    try {
      const { construct } = vault.loadConstruct(summary.relativePath);
      out.push({ id: `vault:${summary.id}`, name: summary.name, sequence: construct.sequence, kind: "construct", source: "vault", location: summary.relativePath, topology: construct.topology });
    } catch (e) {
      warnings.push(`vault construct ${summary.relativePath} skipped: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return out;
}

function loadInventorySheets(files: string[]): { records: InventoryRecord[]; hashes: Array<{ file: string; sha256: string; records: number }> } {
  const records: InventoryRecord[] = [];
  const hashes: Array<{ file: string; sha256: string; records: number }> = [];
  for (const f of files) {
    const text = readTextFile(f);
    const parsed = parseInventorySnapshot(text, path.basename(f));
    records.push(...parsed);
    hashes.push({ file: path.basename(f), sha256: sha256(text), records: parsed.length });
  }
  return { records, hashes };
}

function readSpec(file: string): { spec: ExperimentOrderSpec; text: string } {
  const text = readTextFile(file);
  if (/\.json$/i.test(file)) {
    const parsed = JSON.parse(text) as unknown;
    const spec = Array.isArray(parsed) ? { constructs: parsed } : (parsed as ExperimentOrderSpec);
    if (!spec || !Array.isArray(spec.constructs) || spec.constructs.length === 0) {
      throw new Error(`${file}: expected {"constructs": [...]} (or a bare array) with at least one construct`);
    }
    const bad = spec.constructs.filter((c) => !c || typeof c.id !== "string" || !(EXPERIMENT_STRATEGIES as readonly string[]).includes(c.strategy));
    if (bad.length) throw new Error(`${file}: every construct needs an id and a strategy (${EXPERIMENT_STRATEGIES.join(" | ")})`);
    return { spec, text };
  }
  return { spec: parseExperimentTable(text), text };
}

/**
 * Publish a complete set of files as ONE new run directory under `baseDir`.
 * Files are staged in a hidden directory inside `baseDir` and made visible with a single rename to
 * `<runPrefix>-<UTC time>-<8 hex>`. A failure removes the staging directory; earlier runs and any other files in
 * `baseDir` are never modified. `baseDir` must not be a symlink (checked just before use, not atomically).
 */
export function publishOrderRunDirectory(
  baseDir: string,
  files: Record<string, string>,
  options: { runPrefix?: string; onBeforeWriteFile?: (name: string) => void } = {},
): { runDir: string; writtenFiles: string[] } {
  const baseAbs = path.resolve(baseDir);
  for (const name of Object.keys(files)) {
    if (name === "" || name === "." || name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0")) {
      throw new Error(`Unsafe output file name "${name.replace(/\0/g, "\\0")}"`);
    }
  }
  try {
    const st = fs.lstatSync(baseAbs);
    if (st.isSymbolicLink()) throw new Error(`Refusing to write through symlink "${baseDir}"`);
    if (!st.isDirectory()) throw new Error(`Output path "${baseDir}" exists and is not a directory`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  fs.mkdirSync(baseAbs, { recursive: true });
  const stage = fs.mkdtempSync(path.join(baseAbs, ".pstash-order-stage-"));
  try {
    const writtenFiles: string[] = [];
    for (const [name, content] of Object.entries(files)) {
      options.onBeforeWriteFile?.(name);
      fs.writeFileSync(path.join(stage, name), content, "utf8");
      writtenFiles.push(name);
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
    const finalDir = path.join(baseAbs, `${options.runPrefix ?? "run"}-${stamp}-${crypto.randomBytes(4).toString("hex")}`);
    if (fs.existsSync(finalDir)) throw new Error(`Run directory "${path.basename(finalDir)}" already exists`);
    fs.renameSync(stage, finalDir);
    return { runDir: finalDir, writtenFiles };
  } catch (err) {
    fs.rmSync(stage, { recursive: true, force: true });
    throw err;
  }
}

function describeError(e: unknown): string {
  if (e instanceof VendorOrderError) return `${e.message}${e.issues.length ? `\n  - ${e.issues.join("\n  - ")}` : ""}`;
  return e instanceof Error ? e.message : String(e);
}

function fail(e: unknown, json?: boolean): void {
  printError(describeError(e), json, e instanceof VendorOrderError ? { issues: e.issues } : undefined);
  process.exitCode = 1;
}

interface ItemRow {
  name: string;
  sequence: string;
  scale?: VendorSequenceEntry["scale"];
  purification?: VendorSequenceEntry["purification"];
  vector?: string;
  insertionSite?: string;
  notes?: string;
  kind?: InventoryKind;
}

function readItems(file: string): ItemRow[] {
  const text = readTextFile(file);
  if (/\.json$/i.test(file)) {
    const parsed = JSON.parse(text) as unknown;
    const arr = Array.isArray(parsed) ? parsed : (parsed as { items?: unknown }).items;
    if (!Array.isArray(arr) || arr.length === 0) throw new Error(`${file}: expected an array of {name, sequence} items`);
    return arr.map((x, i) => {
      const o = x as Record<string, unknown>;
      if (typeof o?.name !== "string" || typeof o?.sequence !== "string") throw new Error(`${file}: item ${i + 1} needs string name and sequence`);
      return o as unknown as ItemRow;
    });
  }
  const rows = parseInventorySnapshot(text, path.basename(file));
  if (rows.length === 0) throw new Error(`${file}: no sequences found (need a Name/Sequence table or FASTA)`);
  return rows.map((r) => ({ name: r.name, sequence: r.sequence }));
}

export function registerOrderCommand(program: Command): void {
  const order = program
    .command("order")
    .description("Vendor order sheets and experiment-to-order planning (IDT, Twist): plan, export, check-twist, check-idt, import")
    .addHelpText(
      "after",
      [
        "",
        "Offline planning: no vendor network call is made and no order is submitted. Upload the files in the vendor's portal.\n`plan` publishes each run as a new run-<time>-<id> directory under --out; `--sync` only pushes locally saved constructs to the local pStash Desktop.",
        "",
        "Examples:",
        "  $ pstash order plan constructs.tsv --out orders/ --vault ./vault --inventory past_order.csv --json",
        "  $ pstash order plan constructs.tsv --out orders/ --vault ./vault --save-constructs --sync",
        "  $ pstash order export primers.csv --format idt_bulk_csv --out idt_oligos.csv --inventory freezer.tsv",
        "  $ pstash order check-twist fragments.fasta --kind gene_fragment --out twist_limits.tsv",
        "  $ pstash order check-idt blocks.fasta --kind gblock",
        "  $ pstash order import past_order.csv --vault ./vault",
        "",
        "constructs table columns: construct_id, strategy, backbone, insert, enzymes, fwd_primer, rev_primer, mutation,",
        "cds_feature, vendor, verify_enzymes, notes. Strategies: " + EXPERIMENT_STRATEGIES.join(", ") + ".",
        "Parts accept slices: pUC19:400-2200:rc.",
      ].join("\n"),
    );

  // ------------------------------------------------------------------ plan
  order
    .command("plan <spec>")
    .description("Plan every oligo, fragment and PCR for a batch of constructs from a manifest (.json) or a construct table (.csv/.tsv)")
    .requiredOption("-o, --out <dir>", "Base directory; the run is published as a new run-<time>-<id> subdirectory")
    .option("--vault <dir>", "Vault whose constructs and oligos count as already owned and resolve construct names")
    .option("--inventory <sheet>", "Past order sheet or inventory table (CSV/TSV/FASTA); repeatable", collect, [] as string[])
    .option("--plate-threshold <n>", "Switch IDT tube orders to a 96-well plate at this many oligos", "24")
    .option("--polymerase <id>", `Polymerase profile (${VALID_POLYMERASES.join(", ")})`, "q5")
    .option("--save-constructs", "Save every planned product construct into --vault")
    .option("--sync", "Push saved product constructs to a running pStash Desktop (needs --save-constructs)")
    .option("--json", "Output strict JSON")
    .action(
      async (
        specFile: string,
        opts: {
          out: string;
          vault?: string;
          inventory: string[];
          plateThreshold: string;
          polymerase: string;
          saveConstructs?: boolean;
          sync?: boolean;
          json?: boolean;
        },
      ) => {
        try {
          if (opts.saveConstructs && !opts.vault) throw new Error("--save-constructs needs --vault <dir>");
          if (opts.sync && !opts.saveConstructs) throw new Error("--sync needs --save-constructs (nothing is pushed otherwise)");
          const plateThreshold = parseStrictInt(opts.plateThreshold, "--plate-threshold", { min: 1, max: 96 });
          const polymerase = assertOneOf(opts.polymerase, VALID_POLYMERASES, "--polymerase", false) as PolymeraseId;
          const { spec, text: specText } = readSpec(specFile);
          const warnings: string[] = [];
          const vault = opts.vault ? new VaultManager(opts.vault) : undefined;
          const oligos: InventoryRecord[] = [];
          const inventory: InventoryRecord[] = [];
          if (vault) for (const r of vaultInventory(vault, warnings)) (r.kind === "oligo" ? oligos : inventory).push(r);
          const sheets = loadInventorySheets(opts.inventory);
          for (const r of sheets.records) (r.kind === "oligo" ? oligos : inventory).push(r);

          const plan = planExperimentOrders(
            spec,
            {
              loadConstruct: (ref) => {
                if (vault) {
                  try {
                    return vault.loadConstruct(ref).construct;
                  } catch {
                    // fall through to files / bundled starters
                  }
                }
                const c = loadConstructFromArg(ref).construct;
                assertDnaConstruct(c, "order plan");
                return c;
              },
              oligos,
              inventory,
            },
            { plateThreshold, polymerase },
          );

          const emitted = Object.entries(plan.files).map(([file, content]) => ({ file, sha256: sha256(content) }));
          const ledger = {
            tool: "pstash order plan",
            note: "Offline calculation. No vendor was contacted and nothing was ordered.",
            input: { file: path.basename(specFile), sha256: sha256(specText) },
            inventorySheets: sheets.hashes,
            vaultChecked: Boolean(vault),
            options: { plateThreshold, polymerase },
            emitted,
            problems: plan.problems,
          };
          const allFiles: Record<string, string> = { ...plan.files, "order_ledger.json": `${JSON.stringify(ledger, null, 2)}\n` };
          const published = publishOrderRunDirectory(opts.out, allFiles);
          const outDir = published.runDir;

          const saved: Array<{ id: string; path: string; synced: boolean }> = [];
          if (opts.saveConstructs && vault) {
            for (const [id, construct] of Object.entries(plan.products)) {
              const s = vault.saveConstruct(construct, {});
              const synced = opts.sync ? await syncConstructCreated(construct, s.absolutePath) : false;
              saved.push({ id, path: s.absolutePath, synced });
            }
          }

          const payload = {
            ok: plan.ok,
            outDir,
            constructs: plan.constructs,
            pcrReactions: plan.pcrReactions,
            reusedItems: plan.reusedItems,
            orderBlocks: plan.orderBlocks,
            files: [...Object.keys(plan.files), "order_ledger.json"],
            savedConstructs: saved,
            problems: plan.problems,
            warnings: [...warnings, ...plan.warnings],
          };
          if (!plan.ok) process.exitCode = 1;
          if (opts.json) {
            printJson(payload);
            return;
          }
          console.log(`${plan.ok ? ansi.boldGreen("Planned") : ansi.boldRed("Planned with problems")} ${plan.constructs.length} construct(s) → ${outDir}`);
          console.log(
            renderTable(
              [{ header: "Construct" }, { header: "Strategy" }, { header: "Product bp", align: "right" }, { header: "QC" }],
              plan.constructs.map((c) => [c.constructId, c.strategy, String(c.productBp), c.qcStatus]),
            ),
          );
          for (const b of plan.orderBlocks) {
            console.log(`  ${b.bucket}: ${b.ordered} to order, ${b.reused} in stock${b.blocked ? ` ${ansi.red("BLOCKED")}` : ""}${b.files.length ? ` → ${b.files.join(", ")}` : ""}`);
          }
          const rc = plan.reusedItems.filter((r) => r.status === "REUSE_CANDIDATE").length;
          if (rc) console.log(`  ${rc} freezer oligo pair(s) could already amplify a template (see reused_items.tsv)`);
          for (const p of plan.problems) console.log(`  ${ansi.yellow("!")} ${p.replace(/\s+/g, " ").slice(0, 200)}`);
          for (const s of saved) console.log(ansi.dim(`Construct ${s.id} → ${s.path}${s.synced ? " (synced)" : ""}`));
          console.log(ansi.dim(`Summary → ${path.join(outDir, "order_summary.md")}`));
        } catch (e) {
          fail(e, opts.json);
        }
      },
    );

  // ---------------------------------------------------------------- export
  order
    .command("export <items>")
    .description("Write one validated vendor upload sheet from a list of items (.csv/.tsv/.fasta/.json), skipping what you already own")
    .requiredOption("--format <format>", `Vendor format (${EXPORT_FORMATS.join(", ")})`)
    .option("-o, --out <file>", "Write the upload sheet here (default: print to stdout)")
    .option("--inventory <sheet>", "Past order sheet or inventory table; repeatable", collect, [] as string[])
    .option("--vault <dir>", "Also treat this vault's constructs and oligos as already owned")
    .option("--pool-name <name>", "Pool name (idt_opools_csv)")
    .option("--json", "Output strict JSON")
    .action(
      (
        itemsFile: string,
        opts: { format: string; out?: string; inventory: string[]; vault?: string; poolName?: string; json?: boolean },
      ) => {
        try {
          const fmt = assertOneOf(opts.format, EXPORT_FORMATS, "--format", false) as ExportFormat;
          const items = readItems(itemsFile);
          const defaultKind: InventoryKind = fmt.startsWith("idt_bulk") || fmt === "idt_plate" || fmt === "idt_opools_csv" ? "oligo" : "fragment";
          const candidates: ReuseCandidate[] = items.map((i) => ({ name: i.name, sequence: i.sequence, kind: i.kind ?? defaultKind }));
          const warnings: string[] = [];
          const inventory: InventoryRecord[] = [];
          if (opts.vault) inventory.push(...vaultInventory(new VaultManager(opts.vault), warnings));
          inventory.push(...loadInventorySheets(opts.inventory).records);
          const matched = matchInventory(candidates, inventory);
          const byNameSeq = new Map(
            items.map((i) => [itemNameSeqKey(i.name, i.sequence, i.kind ?? defaultKind), i]),
          );
          const byName = new Map(items.map((i) => [i.name, i]));
          const toOrder = matched.filter((m) => m.status === "ORDER");
          const entries: VendorSequenceEntry[] = toOrder.map((m) => {
            const src = byNameSeq.get(itemNameSeqKey(m.name, m.sequence, m.kind)) ?? byName.get(m.name);
            return { name: m.name, sequence: m.sequence, scale: src?.scale, purification: src?.purification, vector: src?.vector, insertionSite: src?.insertionSite, notes: src?.notes, usedIn: m.usedIn };
          });
          const files: Record<string, string> = {};
          if (entries.length > 0) {
            if (fmt === "idt_bulk_csv" || fmt === "idt_bulk_tsv" || fmt === "idt_plate") files.main = exportIdtOligoOrder(entries, fmt);
            else if (fmt === "idt_gblocks_csv") files.main = exportIdtGblocksCsv(entries);
            else if (fmt === "idt_eblocks_plate") files.main = exportIdtEblocksPlateCsv(entries);
            else if (fmt === "idt_opools_csv") {
              if (!opts.poolName) throw new Error("--pool-name is required for idt_opools_csv");
              const pool = exportIdtOpoolsCsv(entries, opts.poolName);
              files.main = pool.csv;
              files.key = pool.keyTsv;
            } else {
              const kind: TwistKind = fmt === "twist_clonal_genes_csv" ? "clonal_gene" : "gene_fragment";
              files.main = exportTwistUploadCsv(entries, kind);
              files.fasta = exportTwistFasta(entries, kind);
              files.limits = formatTwistLimitsTsv(entries.map((e) => checkTwistLimits(e.name, e.sequence, kind)));
              if (kind === "clonal_gene") files.key = exportTwistClonalManifestTsv(entries);
            }
          } else warnings.push("Nothing to order after the reuse check; no file was written.");
          const written: string[] = [];
          if (opts.out && files.main) {
            const base = path.resolve(opts.out);
            written.push(writeText(base, files.main));
            const stem = base.replace(/\.[^./\\]+$/, "");
            if (files.fasta) written.push(writeText(`${stem}.fasta`, files.fasta));
            if (files.limits) written.push(writeText(`${stem}_limits.tsv`, files.limits));
            if (files.key) written.push(writeText(`${stem}_key.tsv`, files.key));
          }
          const payload = {
            ok: true,
            format: fmt,
            inputItems: items.length,
            uniqueItems: matched.length,
            reused: matched.filter((m) => m.status === "HAVE_IT").map((m) => ({ name: m.name, matchedName: m.matchedName, matchedSource: m.matchedSource, matchMode: m.matchMode, usedIn: m.usedIn })),
            ordered: toOrder.map((m) => m.name),
            written,
            warnings,
            ...(opts.out ? {} : { content: files.main ?? "" }),
          };
          if (opts.json) {
            printJson(payload);
            return;
          }
          if (!opts.out && files.main) process.stdout.write(files.main);
          for (const w of warnings) process.stderr.write(`${ansi.yellow("!")} ${w}\n`);
          process.stderr.write(ansi.dim(`${toOrder.length} to order, ${matched.length - toOrder.length} already owned\n`));
          for (const w of written) process.stderr.write(ansi.dim(`→ ${w}\n`));
        } catch (e) {
          fail(e, opts.json);
        }
      },
    );

  // ---------------------------------------------------------- check-twist
  order
    .command("check-twist <file>")
    .description("Screen sequences against Twist's published synthesis limits (length, GC, homopolymer, repeats). Offline")
    .option("--kind <kind>", "gene_fragment (300-5000 bp) or clonal_gene (300-7000 bp)", "gene_fragment")
    .option("-o, --out <file>", "Write the limits table (TSV)")
    .option("--json", "Output strict JSON")
    .action((file: string, opts: { kind: string; out?: string; json?: boolean }) => {
      try {
        const kind = assertOneOf(opts.kind, ["gene_fragment", "clonal_gene"] as const, "--kind", false) as TwistKind;
        const items = readItems(file);
        const reports = [];
        const errors: string[] = [];
        for (const it of items) {
          try {
            reports.push(checkTwistLimits(it.name, it.sequence, kind));
          } catch (e) {
            errors.push(`${it.name}: ${describeError(e).replace(/\n\s*-?\s*/g, " ")}`);
          }
        }
        if (opts.out) writeText(opts.out, formatTwistLimitsTsv(reports));
        const counts = { pass: reports.filter((r) => r.overall === "PASS").length, flag: reports.filter((r) => r.overall === "FLAG").length, fail: reports.filter((r) => r.overall === "FAIL").length };
        if (counts.fail > 0 || errors.length > 0) process.exitCode = 1;
        if (opts.json) {
          printJson({ ok: counts.fail === 0 && errors.length === 0, basis: "offline_published_limits", kind, counts, reports, errors, ...(opts.out ? { out: path.resolve(opts.out) } : {}) });
          return;
        }
        console.log(
          renderTable(
            [{ header: "Name" }, { header: "bp", align: "right" }, { header: "GC %", align: "right" }, { header: "Homopoly", align: "right" }, { header: "Result" }],
            reports.map((r) => [r.name, String(r.length), r.avgGcPct.toFixed(1), String(r.longestHomopolymer), r.overall]),
          ),
        );
        console.log(`PASS ${counts.pass}  FLAG ${counts.flag}  FAIL ${counts.fail}  (offline check of Twist's published limits; the Twist portal decides)`);
        for (const e of errors) console.log(`  ${ansi.yellow("!")} ${e}`);
        if (opts.out) console.log(ansi.dim(`Limits → ${path.resolve(opts.out)}`));
      } catch (e) {
        fail(e, opts.json);
      }
    });

  // ------------------------------------------------------------ check-idt
  order
    .command("check-idt <file>")
    .description("Check sequences against IDT's published guidelines (length, GC, homopolymers, mods). Offline, not IDT's live Complexity Score")
    .option("--kind <kind>", `One of ${IDT_KINDS.join(", ")}`, "gblock")
    .option("-o, --out <file>", "Write the limits table (TSV)")
    .option("--json", "Output strict JSON")
    .action((file: string, opts: { kind: string; out?: string; json?: boolean }) => {
      try {
        const kind = assertOneOf(opts.kind, IDT_KINDS, "--kind", false) as IdtKind;
        const items = readItems(file);
        const reports = [];
        const errors: string[] = [];
        for (const it of items) {
          try {
            reports.push(checkIdtLimits(it.name, it.sequence, kind));
          } catch (e) {
            errors.push(`${it.name}: ${describeError(e).replace(/\n\s*-?\s*/g, " ")}`);
          }
        }
        if (opts.out) writeText(opts.out, formatIdtLimitsTsv(reports));
        const counts = { pass: reports.filter((r) => r.overall === "PASS").length, flag: reports.filter((r) => r.overall === "FLAG").length, fail: reports.filter((r) => r.overall === "FAIL").length };
        if (counts.fail > 0 || errors.length > 0) process.exitCode = 1;
        if (opts.json) {
          printJson({ ok: counts.fail === 0 && errors.length === 0, basis: "offline_published_guidelines", kind, counts, reports, errors, ...(opts.out ? { out: path.resolve(opts.out) } : {}) });
          return;
        }
        console.log(
          renderTable(
            [{ header: "Name" }, { header: "len", align: "right" }, { header: "GC %", align: "right" }, { header: "A/T run", align: "right" }, { header: "G/C run", align: "right" }, { header: "Result" }],
            reports.map((r) => [r.name, String(r.length), r.avgGcPct.toFixed(1), String(r.longestAtHomopolymer), String(r.longestGcHomopolymer), r.overall]),
          ),
        );
        console.log(`PASS ${counts.pass}  FLAG ${counts.flag}  FAIL ${counts.fail}  (offline check of IDT's published guidelines, not the live IDT Complexity Score; the IDT portal decides)`);
        for (const e of errors) console.log(`  ${ansi.yellow("!")} ${e}`);
        if (opts.out) console.log(ansi.dim(`Limits → ${path.resolve(opts.out)}`));
      } catch (e) {
        fail(e, opts.json);
      }
    });

  // ---------------------------------------------------------------- import
  order
    .command("import <sheet>")
    .description("Add the oligos and fragments of a past IDT/Twist order sheet (CSV/TSV/FASTA) to a vault, skipping what it already holds")
    .requiredOption("--vault <dir>", "Vault to add to")
    .option("--dry-run", "Report what would be added without writing")
    .option("--json", "Output strict JSON")
    .action((sheet: string, opts: { vault: string; dryRun?: boolean; json?: boolean }) => {
      try {
        const vault = new VaultManager(opts.vault);
        const text = readTextFile(sheet);
        const label = path.basename(sheet);
        const records = parseInventorySnapshot(text, label);
        if (records.length === 0) throw new Error(`${sheet}: no sequences found (need a Name/Sequence table or FASTA)`);
        const warnings: string[] = [];
        const unsafe = records.filter((r) => isUnsafeItemName(r.name));
        for (const r of unsafe) warnings.push(`skipped "${r.name.replace(/[\u0000-\u001f]/g, " ")}": the name starts with a spreadsheet formula character or has control characters; rename it in the sheet`);
        const existing = vaultInventory(vault, warnings);
        const usable = records.filter((r) => !isUnsafeItemName(r.name));
        const candidates: ReuseCandidate[] = usable.map((r) => ({ name: r.name, sequence: r.sequence, kind: r.kind === "oligo" ? "oligo" : "fragment" }));
        const matched = matchInventory(candidates, existing);
        const byNameSeq = new Map(
          usable.map((r) => [itemNameSeqKey(r.name, r.sequence, r.kind === "oligo" ? "oligo" : "fragment"), r]),
        );
        const byName = new Map(usable.map((r) => [r.name, r]));
        const skipped = matched.filter((m) => m.status === "HAVE_IT");
        const fresh = matched.filter((m) => m.status === "ORDER");
        const oligos = vault.readOligos();
        const usedNames = new Set(oligos.map((o) => o.name));
        const newOligos: ImportedOligoEntry[] = [];
        const newConstructs: string[] = [];
        for (const m of fresh) {
          const src = byNameSeq.get(itemNameSeqKey(m.name, m.sequence, m.kind)) ?? byName.get(m.name);
          const isOligo = (src?.kind ?? "oligo") === "oligo";
          if (isOligo) {
            let name = m.name;
            if (usedNames.has(name)) {
              warnings.push(`oligo name "${name}" already exists with a different sequence; imported as "${name}_${sha256(m.sequence).slice(0, 6)}"`);
              name = `${name}_${sha256(m.sequence).slice(0, 6)}`;
            }
            usedNames.add(name);
            newOligos.push({
              id: `order-${sha256(m.sequence).slice(0, 12)}`,
              name,
              sequence: m.sequence,
              notes: `Imported from order sheet ${label}`,
              boxLocation: src?.location,
              tags: ["imported-order-sheet"],
              sourceFile: label,
            });
          } else {
            const construct = createBaseConstruct({ name: m.name, sequence: m.sequence, topology: "linear", tags: ["imported-order-sheet"] });
            if (!opts.dryRun) vault.saveConstruct(construct, { folder: "imported-orders", format: "pstash" });
            newConstructs.push(m.name);
          }
        }
        if (!opts.dryRun && newOligos.length > 0) vault.writeOligos([...oligos, ...newOligos]);
        const payload = {
          ok: true,
          dryRun: Boolean(opts.dryRun),
          sheet: label,
          records: records.length,
          addedOligos: newOligos.map((o) => o.name),
          addedConstructs: newConstructs,
          skippedExisting: skipped.map((m) => ({ name: m.name, matchedName: m.matchedName, matchedSource: m.matchedSource, matchMode: m.matchMode })),
          warnings,
        };
        if (opts.json) {
          printJson(payload);
          return;
        }
        console.log(
          `${opts.dryRun ? "Would add" : ansi.boldGreen("Added")} ${newOligos.length} oligo(s) and ${newConstructs.length} fragment(s); ${skipped.length} already in the vault`,
        );
        for (const w of warnings) console.log(`  ${ansi.yellow("!")} ${w}`);
      } catch (e) {
        fail(e, opts.json);
      }
    });
}
