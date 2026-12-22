/**
 * Deterministic, fail-closed vendor order files (IDT oligos / gBlocks / eBlocks / oPools, Twist gene fragments and
 * clonal genes), Twist published-limits checks, and a reuse-before-order inventory matcher.
 *
 * No network, no vendor APIs. Every exporter validates first and throws `VendorOrderError` (listing every problem)
 * rather than ever writing an invalid row.
 */

import { screenForSynthesis } from "../codon/synthesis-screen";
import { reverseComplement } from "../sequence/iupac";
import { analyzeHairpin, analyzeSelfDimer } from "../thermodynamics/secondary-structure";
import { calculateTm } from "../thermodynamics/tm";
import { indexToWellCoordinate } from "./primer-orders";

export class VendorOrderError extends Error {
  readonly issues: string[];
  constructor(message: string, issues: string[]) {
    super(`${message}\n - ${issues.join("\n - ")}`);
    this.name = "VendorOrderError";
    this.issues = issues;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// 1.1 Oligo normalization (IDT inline modification syntax is preserved verbatim)
// ---------------------------------------------------------------------------------------------------------------

const IUPAC_DNA = new Set("ACGTRYSWKMBDHVN".split(""));
const MOD_TOKEN = /\/[A-Za-z0-9\-+']{1,24}\//g;

/** All `/.../` modification tokens and `*` phosphorothioate bonds, in order of appearance. */
export function hasInlineOligoModification(seq: string): string[] {
  const s = seq.replace(/\s+/g, "");
  const tokens: string[] = [];
  const re = new RegExp(`${MOD_TOKEN.source}|\\*`, "g");
  for (const m of s.matchAll(re)) tokens.push(m[0]);
  return tokens;
}

/**
 * Strip whitespace, uppercase IUPAC DNA bases, keep `/MOD/` tokens and `*` bonds verbatim.
 * Throws on any other character (including a stray `/`).
 */
export function normalizeVendorOligoSequence(seq: string): string {
  const s = String(seq ?? "").replace(/\s+/g, "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "/") {
      MOD_TOKEN.lastIndex = i;
      const m = MOD_TOKEN.exec(s);
      if (!m || m.index !== i) throw new Error(`Malformed inline modification at position ${i + 1} of "${s.slice(0, 40)}"`);
      out += m[0];
      i += m[0].length;
      continue;
    }
    if (ch === "*") {
      out += "*";
      i++;
      continue;
    }
    const up = ch.toUpperCase();
    if (!IUPAC_DNA.has(up)) throw new Error(`Invalid base "${ch}" at position ${i + 1}`);
    out += up;
    i++;
  }
  return out;
}

/** Count nucleotides only: `/MOD/` tokens and `*` bonds are not bases. */
export function oligoBaseLength(seq: string): number {
  return normalizeVendorOligoSequence(seq).replace(new RegExp(`${MOD_TOKEN.source}|\\*`, "g"), "").length;
}

// ---------------------------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------------------------

export interface VendorSequenceEntry {
  name: string;
  sequence: string;
  scale?: "25nm" | "100nm" | "250nm" | "1um";
  purification?: "STD" | "PAGE" | "HPLC";
  notes?: string;
  vector?: string;
  insertionSite?: string;
  usedIn?: string[];
}

export interface VendorExportOptions {
  includeHeader?: boolean;
  plateNamePrefix?: string;
  zeroPadWell?: boolean;
  plateFillOrder?: "row" | "column";
}

/**
 * Neutralize selected leading spreadsheet formula characters: a text cell that starts with = + - @ tab or CR is prefixed
 * with a quote. Plain numbers (including negative ones such as -3.04) are left untouched. This is a targeted mitigation,
 * not a guarantee against every CSV-injection technique.
 */
export function safeCell(v: string | number | undefined): string {
  if (typeof v === "number") return String(v);
  const s = v === undefined ? "" : String(v);
  // Leading quotes and spaces are skipped so a quote-wrapped value such as "=1+1" is still neutralized after a
  // spreadsheet strips the quotes on import.
  if (/^[\t\r]/.test(s) || (/^["'\s]*[=+\-@]/.test(s) && !/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s))) return `'${s}`;
  return s;
}

/** True for an item name that would be read as a formula (or contains control characters) when opened in a spreadsheet. */
export function isUnsafeItemName(name: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f\u2028\u2029]/.test(name) || /^["'\s]*[=+\-@>]/.test(name);
}
function csvCell(v: string | number | undefined): string {
  const s = safeCell(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function tsvCell(v: string | number | undefined): string {
  return safeCell((v === undefined ? "" : String(v)).replace(/[\t\r\n]+/g, " "));
}

function checkNames(entries: readonly { name: string }[], issues: string[]): void {
  const seen = new Set<string>();
  entries.forEach((e, i) => {
    const raw = typeof e.name === "string" ? e.name : "";
    const n = raw.trim();
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(raw)) {
      issues.push(`entry ${i + 1}: name contains control characters or line breaks (would corrupt CSV/FASTA rows)`);
    } else if (!n) {
      issues.push(`entry ${i + 1}: empty name`);
    } else if (isUnsafeItemName(raw)) {
      issues.push(`${n}: unsafe formula name (starts with = + - @ > even after leading quotes/spaces)`);
    } else if (seen.has(n)) {
      issues.push(`duplicate name "${n}"`);
    }
    seen.add(n);
  });
}

/** Strict dsDNA cleaning: whitespace removed, uppercased, ACGT (optionally N) only. Returns null if invalid. */
function cleanDsDna(seq: string, allowN: boolean): string | null {
  const s = String(seq ?? "").replace(/\s+/g, "").toUpperCase();
  return (allowN ? /^[ACGTN]*$/ : /^[ACGT]*$/).test(s) ? s : null;
}

function rowsToText(lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------------------------
// 1.2 IDT oligos (tubes / plate)
// ---------------------------------------------------------------------------------------------------------------

export type IdtOligoFormat = "idt_bulk_csv" | "idt_bulk_tsv" | "idt_plate";

export interface IdtOligoRow {
  name: string;
  sequence: string;
  baseLength: number;
  scale: "25nm" | "100nm" | "250nm" | "1um";
  purification: "STD" | "PAGE" | "HPLC";
  modified: boolean;
  notes: string[];
  plateNumber?: number;
  wellPosition?: string;
}

export const IDT_OLIGO_MIN_NT = 5;
export const IDT_OLIGO_MAX_NT = 200;
export const IDT_ULTRAMER_THRESHOLD_NT = 60;

/** Validate and resolve scale/purification. Throws `VendorOrderError` listing every problem. */
export function planIdtOligoOrder(
  entries: readonly VendorSequenceEntry[],
  options: Pick<VendorExportOptions, "zeroPadWell" | "plateFillOrder"> & { plate?: boolean } = {},
): IdtOligoRow[] {
  const issues: string[] = [];
  checkNames(entries, issues);
  const rows: IdtOligoRow[] = [];
  entries.forEach((e) => {
    let seq: string;
    try {
      seq = normalizeVendorOligoSequence(e.sequence);
    } catch (err) {
      issues.push(`${e.name}: ${(err as Error).message}`);
      return;
    }
    const baseLength = oligoBaseLength(seq);
    const modified = hasInlineOligoModification(seq).length > 0;
    if (baseLength < IDT_OLIGO_MIN_NT) issues.push(`${e.name}: ${baseLength} nt is below the ${IDT_OLIGO_MIN_NT} nt minimum`);
    if (baseLength > IDT_OLIGO_MAX_NT) issues.push(`${e.name}: ${baseLength} nt exceeds the ${IDT_OLIGO_MAX_NT} nt oligo limit (order as a gBlock/eBlock/oPool instead)`);
    const notes: string[] = [];
    if (e.notes) notes.push(e.notes);
    if (baseLength > IDT_ULTRAMER_THRESHOLD_NT) notes.push("Ultramer (>60 nt)");
    rows.push({
      name: e.name.trim(),
      sequence: seq,
      baseLength,
      scale: e.scale ?? (baseLength <= IDT_ULTRAMER_THRESHOLD_NT && !modified ? "25nm" : "100nm"),
      purification: e.purification ?? "STD",
      modified,
      notes,
    });
  });
  if (issues.length) throw new VendorOrderError("IDT oligo order failed validation", issues);
  if (options.plate) {
    rows.forEach((r, i) => {
      const c = indexToWellCoordinate(i, { zeroPadWell: options.zeroPadWell, plateFillOrder: options.plateFillOrder });
      r.plateNumber = c.plateNumber;
      r.wellPosition = c.wellPosition;
    });
  }
  return rows;
}

export function exportIdtOligoOrder(
  entries: readonly VendorSequenceEntry[],
  format: IdtOligoFormat,
  options: VendorExportOptions = {},
): string {
  const rows = planIdtOligoOrder(entries, { ...options, plate: format === "idt_plate" });
  const header = options.includeHeader ?? true;
  const lines: string[] = [];
  if (format === "idt_bulk_csv") {
    if (header) lines.push("Name,Sequence,Scale,Purification");
    for (const r of rows) lines.push([r.name, r.sequence, r.scale, r.purification].map(csvCell).join(","));
  } else if (format === "idt_bulk_tsv") {
    if (header) lines.push("Name\tSequence\tScale\tPurification");
    for (const r of rows) lines.push([r.name, r.sequence, r.scale, r.purification].map(tsvCell).join("\t"));
  } else {
    const prefix = options.plateNamePrefix ?? "Plate";
    if (header) lines.push("Plate,Well Position,Name,Sequence,Scale,Purification");
    for (const r of rows) {
      lines.push([`${prefix}${r.plateNumber}`, r.wellPosition, r.name, r.sequence, r.scale, r.purification].map(csvCell).join(","));
    }
  }
  return rowsToText(lines);
}

// ---------------------------------------------------------------------------------------------------------------
// gBlocks / eBlocks / oPools
// ---------------------------------------------------------------------------------------------------------------

export const GBLOCK_RANGE = { min: 125, max: 3000 } as const;
export const EBLOCK_RANGE = { min: 300, max: 1500 } as const;
export const OPOOL_MAX_NT = 350;

function validateDsBlocks(
  label: string,
  entries: readonly VendorSequenceEntry[],
  range: { min: number; max: number },
): { name: string; sequence: string }[] {
  const issues: string[] = [];
  checkNames(entries, issues);
  const out: { name: string; sequence: string }[] = [];
  for (const e of entries) {
    if (hasInlineOligoModification(String(e.sequence ?? "")).length) {
      issues.push(`${e.name}: inline modifications are not accepted for ${label}`);
      continue;
    }
    const s = cleanDsDna(e.sequence, true);
    if (s === null) {
      issues.push(`${e.name}: ${label} sequences may contain only A, C, G, T, N`);
      continue;
    }
    if (s.length < range.min || s.length > range.max) {
      issues.push(`${e.name}: ${s.length} bp is outside the ${label} range ${range.min}..${range.max} bp`);
      continue;
    }
    out.push({ name: e.name.trim(), sequence: s });
  }
  if (issues.length) throw new VendorOrderError(`${label} order failed validation`, issues);
  return out;
}

export function exportIdtGblocksCsv(entries: readonly VendorSequenceEntry[]): string {
  const rows = validateDsBlocks("IDT gBlocks", entries, GBLOCK_RANGE);
  return rowsToText(["Name,Sequence", ...rows.map((r) => [r.name, r.sequence].map(csvCell).join(","))]);
}

export function exportIdtEblocksPlateCsv(entries: readonly VendorSequenceEntry[], options: VendorExportOptions = {}): string {
  const rows = validateDsBlocks("IDT eBlocks", entries, EBLOCK_RANGE);
  const prefix = options.plateNamePrefix ?? "Plate";
  const lines = ["Plate,Well Position,Name,Sequence"];
  rows.forEach((r, i) => {
    const c = indexToWellCoordinate(i, { zeroPadWell: options.zeroPadWell, plateFillOrder: options.plateFillOrder });
    lines.push([`${prefix}${c.plateNumber}`, c.wellPosition, r.name, r.sequence].map(csvCell).join(","));
  });
  return rowsToText(lines);
}

export function exportIdtOpoolsCsv(
  entries: readonly VendorSequenceEntry[],
  poolName: string,
): { csv: string; keyTsv: string } {
  const issues: string[] = [];
  if (!poolName || !poolName.trim()) issues.push("pool name is required");
  else if (isUnsafeItemName(poolName) || poolName.trim().startsWith(">")) {
    issues.push("pool name contains control characters or starts with = + - @ >");
  }
  checkNames(entries, issues);
  const rows: { name: string; sequence: string; length: number; notes: string }[] = [];
  for (const e of entries) {
    let seq: string;
    try {
      seq = normalizeVendorOligoSequence(e.sequence);
    } catch (err) {
      issues.push(`${e.name}: ${(err as Error).message}`);
      continue;
    }
    const mods = hasInlineOligoModification(seq);
    if (mods.length) {
      issues.push(
        `${e.name}: oPools do not accept 5'/3' or internal modifications (${mods.join(" ")}). Order it as a tube oligo, or order it unmodified and treat with T4 PNK.`,
      );
      continue;
    }
    const length = seq.length;
    if (length === 0) {
      issues.push(`${e.name}: oPool sequence cannot be empty`);
      continue;
    }
    if (length > OPOOL_MAX_NT) {
      issues.push(`${e.name}: ${length} nt exceeds the oPool limit of ${OPOOL_MAX_NT} nt`);
      continue;
    }
    rows.push({ name: e.name.trim(), sequence: seq, length, notes: e.notes ?? "" });
  }
  if (issues.length) throw new VendorOrderError("IDT oPool order failed validation", issues);
  const pool = poolName.trim();
  return {
    csv: rowsToText(["Pool name,Sequence", ...rows.map((r) => [pool, r.sequence].map(csvCell).join(","))]),
    keyTsv: rowsToText([
      "Pool name\tName\tSequence\tLength\tNotes",
      ...rows.map((r) => [pool, r.name, r.sequence, r.length, r.notes].map(tsvCell).join("\t")),
    ]),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Twist
// ---------------------------------------------------------------------------------------------------------------

export type TwistKind = "gene_fragment" | "clonal_gene";
export const TWIST_RANGES: Record<TwistKind, { min: number; max: number }> = {
  gene_fragment: { min: 300, max: 5000 },
  clonal_gene: { min: 300, max: 7000 },
};

function validateTwist(entries: readonly VendorSequenceEntry[], kind: TwistKind): { name: string; sequence: string; entry: VendorSequenceEntry }[] {
  const issues: string[] = [];
  checkNames(entries, issues);
  const range = TWIST_RANGES[kind];
  const out: { name: string; sequence: string; entry: VendorSequenceEntry }[] = [];
  for (const e of entries) {
    const s = cleanDsDna(e.sequence, false);
    if (s === null) {
      issues.push(`${e.name}: Twist sequences may contain only A, C, G, T (no N, modifications or other characters)`);
      continue;
    }
    if (s.length < range.min || s.length > range.max) {
      issues.push(`${e.name}: ${s.length} bp is outside the Twist ${kind.replace("_", " ")} range ${range.min}..${range.max} bp`);
      continue;
    }
    out.push({ name: e.name.trim(), sequence: s, entry: e });
  }
  if (issues.length) throw new VendorOrderError("Twist order failed validation", issues);
  return out;
}

export function exportTwistUploadCsv(entries: readonly VendorSequenceEntry[], kind: TwistKind): string {
  const rows = validateTwist(entries, kind);
  return rowsToText(["Name,Sequence", ...rows.map((r) => [r.name, r.sequence].map(csvCell).join(","))]);
}

export function exportTwistFasta(entries: readonly VendorSequenceEntry[], kind: TwistKind): string {
  const rows = validateTwist(entries, kind);
  return rowsToText(rows.map((r) => `>${r.name}\n${r.sequence}`));
}

export function exportTwistClonalManifestTsv(entries: readonly VendorSequenceEntry[]): string {
  const rows = validateTwist(entries, "clonal_gene");
  const lines = ["Name\tLength\tVector\tInsertionSite\tInternalSiteCheck\tTwistLimitsStatus"];
  for (const r of rows) {
    const rep = checkTwistLimits(r.name, r.sequence, "clonal_gene");
    const site = r.entry.insertionSite?.trim() ?? "";
    let siteCheck = "not_checked";
    if (/^[ACGT]+$/i.test(site)) {
      const n = countOccurrences(r.sequence, site.toUpperCase()) + (isPalindrome(site) ? 0 : countOccurrences(r.sequence, reverseComplement(site.toUpperCase())));
      siteCheck = n === 0 ? "no_internal_site" : `internal_site_x${n}`;
    }
    lines.push([r.name, r.sequence.length, r.entry.vector ?? "", site, siteCheck, rep.overall].map(tsvCell).join("\t"));
  }
  return rowsToText(lines);
}

function isPalindrome(s: string): boolean {
  return s.toUpperCase() === reverseComplement(s.toUpperCase());
}
function countOccurrences(hay: string, needle: string): number {
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) n++;
  return n;
}

// ---------------------------------------------------------------------------------------------------------------
// Twist published-limits checker.
//   tandem repeat : for unit length p = 1..150, region = p + longest run of s[i] == s[i+p]; needs >= 2 copies
//   direct repeat : longest exact substring (>= 10 nt) occurring at two different positions (overlap allowed)
//   inverted stem : longest exact substring (>= 4 nt) whose reverse complement occurs later without overlap
// ---------------------------------------------------------------------------------------------------------------

export type LimitStatus = "PASS" | "FLAG" | "FAIL" | "WARN";

export interface TwistLimitsReport {
  name: string;
  kind: TwistKind;
  length: number;
  lengthStatus: "PASS" | "FAIL";
  avgGcPct: number;
  avgGcStatus: LimitStatus;
  minWindowGcPct50bp: number;
  maxWindowGcPct50bp: number;
  localGcStatus: LimitStatus;
  longestHomopolymer: number;
  homopolymerLe30: LimitStatus;
  homopolymerLt14: LimitStatus;
  longestTandemRepeatNt: number;
  tandemDescription: string;
  tandemRepeatLe100: LimitStatus;
  longestDirectRepeatNt: number;
  directRepeatLe200: LimitStatus;
  longestInvertedRepeatStemNt: number;
  invertedRepeatLe100: LimitStatus;
  pstashScore: number;
  pstashTier: string;
  /** FAIL if length is out of range, FLAG if any published limit is exceeded, else PASS (advisories excluded). */
  overall: "PASS" | "FLAG" | "FAIL";
}

function gcFraction(s: string): number {
  if (!s.length) return 0;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 71 || c === 67) n++;
  }
  return n / s.length;
}

function longestRun(s: string): number {
  let best = 0;
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    run = i > 0 && s[i] === s[i - 1] ? run + 1 : 1;
    if (run > best) best = run;
  }
  return best;
}

function tandemMetric(s: string): { nt: number; desc: string } {
  const n = s.length;
  let tandem = 0;
  let desc = "";
  for (let p = 1; p <= 150; p++) {
    let run = 0;
    let best = 0;
    for (let i = 0; i < n - p; i++) {
      if (s[i] === s[i + p]) {
        run++;
        if (run > best) best = run;
      } else run = 0;
    }
    if (best >= p && p + best > tandem) {
      tandem = p + best;
      desc = `unit ${p} nt, region ${tandem} nt`;
    }
  }
  return { nt: tandem, desc };
}

function hasDirect(s: string, L: number): boolean {
  const seen = new Set<string>();
  for (let i = 0; i + L <= s.length; i++) {
    const k = s.slice(i, i + L);
    if (seen.has(k)) return true;
    seen.add(k);
  }
  return false;
}

function hasInverted(s: string, L: number): boolean {
  const pos = new Map<string, number[]>();
  for (let i = 0; i + L <= s.length; i++) {
    const k = s.slice(i, i + L);
    const a = pos.get(k);
    if (a) a.push(i);
    else pos.set(k, [i]);
  }
  for (let i = 0; i + L <= s.length; i++) {
    const hits = pos.get(reverseComplement(s.slice(i, i + L)));
    if (hits) for (const j of hits) if (j >= i + L) return true;
  }
  return false;
}

function maxLengthBySearch(has: (L: number) => boolean, lo0: number, hi0: number): number {
  if (hi0 < lo0 || !has(lo0)) return 0;
  let lo = lo0;
  let hi = hi0;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (has(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const r1 = (x: number): number => Math.round(x * 10) / 10;

const MAX_EXACT_REPEAT_SCAN_BP = 10_000;

export function checkTwistLimits(name: string, sequence: string, kind: TwistKind = "gene_fragment"): TwistLimitsReport {
  const s = String(sequence ?? "").replace(/\s+/g, "").toUpperCase();
  if (!/^[ACGT]+$/.test(s)) throw new VendorOrderError(`Twist limits check: ${name}`, ["sequence must be non-empty A, C, G, T only"]);
  const n = s.length;
  const range = TWIST_RANGES[kind];
  const avgGc = 100 * gcFraction(s);
  let minWin = avgGc;
  let maxWin = avgGc;
  if (n >= 50) {
    minWin = Infinity;
    maxWin = -Infinity;
    let gcCount = 0;
    for (let i = 0; i < 50; i++) if (s[i] === "G" || s[i] === "C") gcCount++;
    for (let i = 0; ; i++) {
      const v = (100 * gcCount) / 50;
      if (v < minWin) minWin = v;
      if (v > maxWin) maxWin = v;
      if (i + 50 >= n) break;
      if (s[i] === "G" || s[i] === "C") gcCount--;
      if (s[i + 50] === "G" || s[i + 50] === "C") gcCount++;
    }
  }
  const homo = longestRun(s);
  const skipExactRepeats = n > MAX_EXACT_REPEAT_SCAN_BP;
  const tandem = skipExactRepeats
    ? { nt: 0, desc: "skipped (>10 kb; exceeds vendor length limit)" }
    : tandemMetric(s);
  const direct = skipExactRepeats ? 0 : maxLengthBySearch((L) => hasDirect(s, L), 10, n);
  const inverted = skipExactRepeats ? 0 : maxLengthBySearch((L) => hasInverted(s, L), 4, Math.floor(n / 2));
  const screen = screenForSynthesis(s);

  const ok = (b: boolean): LimitStatus => (b ? "PASS" : "FLAG");
  const lengthOk = n >= range.min && n <= range.max;
  const rep: TwistLimitsReport = {
    name,
    kind,
    length: n,
    lengthStatus: lengthOk ? "PASS" : "FAIL",
    avgGcPct: r1(avgGc),
    avgGcStatus: ok(avgGc >= 25 && avgGc <= 75),
    minWindowGcPct50bp: r1(minWin),
    maxWindowGcPct50bp: r1(maxWin),
    localGcStatus: ok(minWin >= 10 && maxWin <= 90),
    longestHomopolymer: homo,
    homopolymerLe30: ok(homo <= 30),
    homopolymerLt14: homo >= 14 ? "WARN" : "PASS",
    longestTandemRepeatNt: tandem.nt,
    tandemDescription: tandem.desc,
    tandemRepeatLe100: ok(tandem.nt <= 100),
    longestDirectRepeatNt: direct,
    directRepeatLe200: ok(direct <= 200),
    longestInvertedRepeatStemNt: inverted,
    invertedRepeatLe100: ok(inverted <= 100),
    pstashScore: screen.manufacturabilityScore,
    pstashTier: String(screen.tier),
    overall: "PASS",
  };
  const flags = [rep.avgGcStatus, rep.localGcStatus, rep.homopolymerLe30, rep.tandemRepeatLe100, rep.directRepeatLe200, rep.invertedRepeatLe100];
  rep.overall = !lengthOk ? "FAIL" : flags.includes("FLAG") ? "FLAG" : "PASS";
  return rep;
}

/** Column order of the Twist limits report: 15 metric/flag columns, then length_ok and the pStash screen result. */
export const TWIST_LIMITS_COLUMNS = [
  "name", "length", "avg_GC_pct", "min_window_GC_pct_50bp", "max_window_GC_pct_50bp", "longest_homopolymer",
  "longest_tandem_repeat_nt", "longest_direct_repeat_nt", "longest_inverted_repeat_stem_nt", "avg_GC_25_75",
  "local_GC_50bp_10_90", "homopolymer_le30", "tandem_repeat_le100", "direct_repeat_le200", "inverted_repeat_le100",
] as const;

export function formatTwistLimitsTsv(reports: readonly TwistLimitsReport[]): string {
  const header = [...TWIST_LIMITS_COLUMNS, "length_ok", "pstash_score", "pstash_tier"];
  const lines = [header.join("\t")];
  for (const r of reports) {
    lines.push(
      [
        r.name, r.length, r.avgGcPct.toFixed(1), r.minWindowGcPct50bp.toFixed(1), r.maxWindowGcPct50bp.toFixed(1),
        r.longestHomopolymer, r.longestTandemRepeatNt, r.longestDirectRepeatNt, r.longestInvertedRepeatStemNt,
        r.avgGcStatus, r.localGcStatus, r.homopolymerLe30, r.tandemRepeatLe100, r.directRepeatLe200, r.invertedRepeatLe100,
        r.lengthStatus, r.pstashScore, r.pstashTier,
      ]
        .map(tsvCell)
        .join("\t"),
    );
  }
  return rowsToText(lines);
}

// ---------------------------------------------------------------------------------------------------------------
// IDT published-guideline checker (offline). This is NOT IDT's live Complexity Score: no request is sent to IDT.
// It applies IDT's published length ranges and sequence guidelines, plus pStash's own repeat/hairpin metrics, so
// problems can be found before the portal is opened. The portal's own verdict is the one that counts.
// ---------------------------------------------------------------------------------------------------------------

export type IdtKind = "gblock" | "gblock_hifi" | "eblock" | "oligo" | "opool";
export const IDT_KINDS: readonly IdtKind[] = ["gblock", "gblock_hifi", "eblock", "oligo", "opool"];

export const IDT_LENGTH_RANGES: Record<IdtKind, { min: number; max: number; label: string }> = {
  gblock: { min: 125, max: 3000, label: "gBlocks Gene Fragment 125-3000 bp" },
  gblock_hifi: { min: 1000, max: 3000, label: "gBlocks HiFi Gene Fragment 1000-3000 bp" },
  eblock: { min: 300, max: 1500, label: "eBlocks Gene Fragment 300-1500 bp" },
  oligo: { min: IDT_OLIGO_MIN_NT, max: IDT_OLIGO_MAX_NT, label: "DNA oligo 5-200 nt (standard up to 60 nt, Ultramer 61-200 nt)" },
  opool: { min: 1, max: OPOOL_MAX_NT, label: `oPool oligo up to ${OPOOL_MAX_NT} nt` },
};

export interface IdtLimitsReport {
  name: string;
  kind: IdtKind;
  /** Offline published-guideline check, never IDT's live Complexity Score. */
  basis: "offline_published_guidelines";
  length: number;
  lengthRange: string;
  lengthStatus: "PASS" | "FAIL";
  /** oligo only: standard desalted vs Ultramer; empty otherwise. */
  oligoClass: "" | "standard" | "ultramer";
  inlineModifications: string[];
  modificationStatus: "PASS" | "FAIL" | "NOTE";
  avgGcPct: number;
  avgGcStatus: LimitStatus;
  longestAtHomopolymer: number;
  atHomopolymerStatus: LimitStatus;
  longestGcHomopolymer: number;
  gcHomopolymerStatus: LimitStatus;
  longestTandemRepeatNt: number;
  longestDirectRepeatNt: number;
  longestInvertedRepeatStemNt: number;
  /** Hairpin dG (kcal/mol) of the first and last 40 nt (blocks) or of the whole oligo. */
  hairpin5pDg: number | "";
  hairpin3pDg: number | "";
  hairpinStatus: LimitStatus;
  /** oligo only. */
  tmC: number | "";
  selfDimerDg: number | "";
  pstashScore: number;
  pstashTier: string;
  notes: string[];
  overall: "PASS" | "FLAG" | "FAIL";
}

function longestRunOf(s: string, set: string): number {
  let best = 0;
  let run = 0;
  for (const ch of s) {
    run = set.includes(ch) ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

export function checkIdtLimits(name: string, sequence: string, kind: IdtKind = "gblock"): IdtLimitsReport {
  if (!(IDT_KINDS as readonly string[]).includes(kind)) throw new VendorOrderError(`IDT limits check: ${name}`, [`unknown kind "${kind}" (expected ${IDT_KINDS.join(" | ")})`]);
  let norm: string;
  try {
    norm = normalizeVendorOligoSequence(sequence);
  } catch (e) {
    throw new VendorOrderError(`IDT limits check: ${name}`, [(e as Error).message]);
  }
  const mods = hasInlineOligoModification(norm);
  const bare = norm.replace(/\/[^/]*\//g, "").replace(/\*/g, "");
  const n = oligoBaseLength(norm);
  const range = IDT_LENGTH_RANGES[kind];
  const notes: string[] = [];
  const block = kind === "gblock" || kind === "gblock_hifi" || kind === "eblock";
  const acgt = /^[ACGT]+$/.test(bare);
  const gcSource = bare.replace(/[^ACGT]/g, "");
  const avgGc = gcSource.length ? 100 * gcFraction(gcSource) : 0;
  const homoSource = bare.replace(/[^ACGT]/g, "N"); // an N breaks a run
  const atRun = Math.max(longestRunOf(homoSource, "A"), longestRunOf(homoSource, "T"));
  const gcRun = Math.max(longestRunOf(homoSource, "G"), longestRunOf(homoSource, "C"));
  const lengthOk = n >= range.min && n <= range.max;
  if (kind === "oligo" && lengthOk) notes.push(n > IDT_ULTRAMER_THRESHOLD_NT ? "Ultramer (61-200 nt)" : "standard (<= 60 nt)");
  let modStatus: IdtLimitsReport["modificationStatus"] = "PASS";
  if (mods.length) {
    if (kind === "oligo") {
      modStatus = "NOTE";
      notes.push(`inline modifications: ${mods.join(" ")}`);
    } else {
      modStatus = "FAIL";
      notes.push(kind === "opool" ? "oPools do not accept 5'/3' or internal modifications; order as a tube oligo or treat with T4 PNK" : "gBlocks/eBlocks are unmodified dsDNA");
    }
  }
  if (!acgt && !(kind === "oligo" || kind === "opool")) notes.push("non-ACGT bases are not accepted in double-stranded blocks");
  const stricter = block && !acgt;

  const core = gcSource;
  const skipExactRepeats = core.length > MAX_EXACT_REPEAT_SCAN_BP;
  const tandem = !skipExactRepeats && core.length >= 4 ? tandemMetric(core) : { nt: 0, desc: "" };
  const direct = !skipExactRepeats && core.length >= 20 ? maxLengthBySearch((L) => hasDirect(core, L), 10, core.length) : 0;
  const inverted = !skipExactRepeats && core.length >= 8 ? maxLengthBySearch((L) => hasInverted(core, L), 4, Math.floor(core.length / 2)) : 0;
  if (skipExactRepeats) notes.push("repeat scans skipped (>10 kb)");

  const hp = (seq: string): number => analyzeHairpin(seq).deltaG;
  let h5: number | "" = "";
  let h3: number | "" = "";
  let tm: number | "" = "";
  let sd: number | "" = "";
  if (core.length >= 8 && (block || !skipExactRepeats)) {
    const w = block ? 40 : core.length;
    h5 = r1(hp(core.slice(0, w)));
    h3 = r1(hp(core.slice(-w)));
  }
  if (kind === "oligo" && core.length >= 8 && !skipExactRepeats) {
    tm = r1(calculateTm(core).tm);
    sd = r1(analyzeSelfDimer(core).deltaG);
  }
  const hairpinBad = (typeof h5 === "number" && h5 <= -6) || (typeof h3 === "number" && h3 <= -6);
  const screen = core.length > 0 ? screenForSynthesis(core) : { manufacturabilityScore: 0, tier: "rejected" };

  const ok = (b: boolean): LimitStatus => (b ? "PASS" : "FLAG");
  const rep: IdtLimitsReport = {
    name, kind, basis: "offline_published_guidelines", length: n, lengthRange: range.label,
    lengthStatus: lengthOk ? "PASS" : "FAIL",
    oligoClass: kind === "oligo" && lengthOk ? (n > IDT_ULTRAMER_THRESHOLD_NT ? "ultramer" : "standard") : "",
    inlineModifications: mods, modificationStatus: modStatus,
    avgGcPct: r1(avgGc),
    avgGcStatus: block ? ok(avgGc >= 25 && avgGc <= 75) : "PASS",
    longestAtHomopolymer: atRun,
    atHomopolymerStatus: block ? ok(atRun < 10) : "PASS",
    longestGcHomopolymer: gcRun,
    gcHomopolymerStatus: block ? ok(gcRun < 6) : "PASS",
    longestTandemRepeatNt: tandem.nt, longestDirectRepeatNt: direct, longestInvertedRepeatStemNt: inverted,
    hairpin5pDg: h5, hairpin3pDg: h3, hairpinStatus: block && hairpinBad ? "WARN" : "PASS",
    tmC: tm, selfDimerDg: sd,
    pstashScore: screen.manufacturabilityScore, pstashTier: String(screen.tier),
    notes, overall: "PASS",
  };
  if (block && !acgt) rep.lengthStatus = "FAIL";
  const flags = [rep.avgGcStatus, rep.atHomopolymerStatus, rep.gcHomopolymerStatus];
  rep.overall = rep.lengthStatus === "FAIL" || modStatus === "FAIL" || stricter ? "FAIL" : flags.includes("FLAG") ? "FLAG" : "PASS";
  return rep;
}

export const IDT_LIMITS_COLUMNS = [
  "name", "kind", "basis", "length", "length_range", "length_ok", "oligo_class", "inline_mods", "mods_ok", "avg_GC_pct", "avg_GC_25_75",
  "longest_AT_homopolymer", "AT_homopolymer_lt10", "longest_GC_homopolymer", "GC_homopolymer_lt6", "longest_tandem_repeat_nt",
  "longest_direct_repeat_nt", "longest_inverted_repeat_stem_nt", "hairpin_5p_dG", "hairpin_3p_dG", "hairpin_status", "tm_C",
  "self_dimer_dG", "pstash_score", "pstash_tier", "overall", "notes",
] as const;

export function formatIdtLimitsTsv(reports: readonly IdtLimitsReport[]): string {
  const lines = [IDT_LIMITS_COLUMNS.join("\t")];
  for (const r of reports) {
    lines.push(
      [
        r.name, r.kind, r.basis, r.length, r.lengthRange, r.lengthStatus, r.oligoClass, r.inlineModifications.join(" "), r.modificationStatus,
        r.avgGcPct.toFixed(1), r.avgGcStatus, r.longestAtHomopolymer, r.atHomopolymerStatus, r.longestGcHomopolymer, r.gcHomopolymerStatus,
        r.longestTandemRepeatNt, r.longestDirectRepeatNt, r.longestInvertedRepeatStemNt, r.hairpin5pDg, r.hairpin3pDg, r.hairpinStatus,
        r.tmC, r.selfDimerDg, r.pstashScore, r.pstashTier, r.overall, r.notes.join("; "),
      ]
        .map(tsvCell)
        .join("\t"),
    );
  }
  return rowsToText(lines);
}

// ---------------------------------------------------------------------------------------------------------------
// 1.4 Inventory reuse-before-order
// ---------------------------------------------------------------------------------------------------------------

export type InventoryKind = "oligo" | "fragment" | "construct";

export interface InventoryRecord {
  id: string;
  name: string;
  sequence: string;
  kind: InventoryKind;
  source: string;
  location?: string;
  topology?: "circular" | "linear";
}

function splitDelimited(content: string, delim: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < content.length; i++) {
    const c = content[i];
    if (q) {
      if (c === '"') {
        if (content[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += c;
    } else if (c === '"' && cell === "") q = true;
    else if (c === delim) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && content[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

function detectDelimiter(text: string): string {
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const tabs = (first.match(/\t/g) ?? []).length;
  const commas = (first.match(/,/g) ?? []).length;
  return tabs > 0 && tabs >= commas ? "\t" : ",";
}

const norm = (h: string): string => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const SEQ_HEADERS = new Set(["sequence", "seq", "sequence_5_3", "sequence_5to3", "dna", "oligo_sequence"]);
const NAME_HEADERS = ["name", "oligo_name", "primer_name", "construct_id", "construct_name", "id", "label"];
const LOCATION_HEADERS = ["location", "freezer_location", "box", "tube"];

function kindFor(seq: string, hint: InventoryKind | undefined): InventoryKind {
  if (hint) return hint;
  return oligoBaseLength(seq) > 120 ? "fragment" : "oligo";
}

function pushRecord(out: InventoryRecord[], source: string, name: string, rawSeq: string, hint: InventoryKind | undefined, location: string | undefined, fallbackName: string): void {
  let seq: string;
  try {
    seq = normalizeVendorOligoSequence(rawSeq);
  } catch {
    return; // not a sequence cell
  }
  if (oligoBaseLength(seq) < 5) return;
  const nm = name.trim() || fallbackName;
  out.push({ id: `${source}:${nm}`, name: nm, sequence: seq, kind: kindFor(seq, hint), source, location: location?.trim() || undefined });
}

/**
 * Parse a lab inventory or a past vendor order sheet into inventory records. Accepts FASTA, and CSV/TSV with
 * a sequence column (IDT bulk and plate sheets, Twist `Name,Sequence` sheets, generic primer lists) or paired
 * forward/reverse columns such as `fwd_name,fwd_seq,rev_name,rev_seq`.
 */
export function parseInventorySnapshot(content: string, sourceLabel: string, kindHint?: InventoryKind): InventoryRecord[] {
  const text = content.replace(/^\uFEFF/, "");
  const out: InventoryRecord[] = [];
  if (text.trimStart().startsWith(">")) {
    for (const block of text.split(/^>/m).filter((b) => b.trim())) {
      const nl = block.indexOf("\n");
      const header = (nl < 0 ? block : block.slice(0, nl)).trim();
      const seq = nl < 0 ? "" : block.slice(nl + 1).replace(/\s+/g, "");
      pushRecord(out, sourceLabel, header.split(/\s+/)[0] ?? "", seq, kindHint, undefined, `${sourceLabel}#${out.length + 1}`);
    }
    return out;
  }
  const rows = splitDelimited(text, detectDelimiter(text));
  if (rows.length < 2) return out;
  const header = rows[0].map(norm);
  const find = (names: string[]): number => {
    for (const n of names) {
      const i = header.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  const singleSeq = header.map((h, i) => (SEQ_HEADERS.has(h) ? i : -1)).filter((i) => i >= 0);
  // Paired primer columns, matched by header pattern only: a sequence column carries a role token
  // (fwd|forward|rev|reverse|rt|f|r|left|right) plus a sequence word (seq|sequence|5_3|5to3|primer); its name column
  // carries the same role token and "name" (or "id"), e.g. fwd_name/fwd_seq, new_name_rt/rt_primer_5to3.
  const roleOf = (h: string): string | null => {
    const m = /(?:^|_)(fwd|forward|rev|reverse|rt|left|right|f|r)(?:_|$)/.exec(h);
    if (!m) return null;
    return { fwd: "f", forward: "f", f: "f", left: "f", rev: "r", reverse: "r", r: "r", right: "r", rt: "rt" }[m[1]] ?? null;
  };
  const isNameHeader = (h: string): boolean => /(?:^|_)(name|id)(?:_|$)/.test(h);
  const pairs: Array<{ seqI: number; nameI: number }> = [];
  header.forEach((h, i) => {
    const role = roleOf(h);
    if (!role || isNameHeader(h) || !/(seq|sequence|5_?3|5to3|primer)/.test(h)) return;
    const nameI = header.findIndex((n, j) => j !== i && isNameHeader(n) && roleOf(n) === role);
    pairs.push({ seqI: i, nameI });
  });
  const nameI = find(NAME_HEADERS);
  const plateI = find(["plate", "plate_name"]);
  const wellI = find(["well_position", "well"]);
  const locI = find(LOCATION_HEADERS);
  rows.slice(1).forEach((row, r) => {
    const plate = plateI >= 0 ? (row[plateI] ?? "").trim() : "";
    const well = wellI >= 0 ? (row[wellI] ?? "").trim() : "";
    const location = [plate, well, locI >= 0 ? (row[locI] ?? "").trim() : ""].filter(Boolean).join(" ") || undefined;
    for (const i of singleSeq) pushRecord(out, sourceLabel, nameI >= 0 ? row[nameI] ?? "" : "", row[i] ?? "", kindHint, location, `${sourceLabel}#row${r + 2}`);
    for (const p of pairs) pushRecord(out, sourceLabel, p.nameI >= 0 ? row[p.nameI] ?? "" : "", row[p.seqI] ?? "", kindHint, location, `${sourceLabel}#row${r + 2}:${header[p.seqI]}`);
  });
  return out;
}

export interface ReuseCandidate {
  name: string;
  sequence: string;
  kind: "oligo" | "fragment" | "construct";
  topology?: "circular" | "linear";
  usedIn?: string[];
}

export type MatchMode = "exact" | "reverse_complement" | "circular_rotation";

export interface ReuseItem {
  name: string;
  aliases: string[];
  sequence: string;
  kind: ReuseCandidate["kind"];
  usedIn: string[];
  status: "HAVE_IT" | "ORDER";
  matchedId?: string;
  matchedName?: string;
  matchedSource?: string;
  matchedLocation?: string;
  matchMode?: MatchMode;
}

function circularEqual(a: string, b: string): boolean {
  return a.length === b.length && (a + a).includes(b);
}

/** O(N) lexicographically minimal circular rotation (Booth's algorithm). */
function lexMinRotation(x: string): string {
  const n = x.length;
  if (n <= 1) return x;
  const ss = x + x;
  const f = new Int32Array(2 * n).fill(-1);
  let k = 0;
  for (let j = 1; j < 2 * n; j++) {
    const sj = ss.charCodeAt(j);
    let i = f[j - k - 1];
    while (i !== -1 && sj !== ss.charCodeAt(k + i + 1)) {
      if (sj < ss.charCodeAt(k + i + 1)) k = j - i - 1;
      i = f[i];
    }
    if (sj !== ss.charCodeAt(k + i + 1)) {
      if (sj < ss.charCodeAt(k)) k = j;
      f[j - k] = -1;
    } else {
      f[j - k] = i + 1;
    }
  }
  const offset = k % n;
  return offset === 0 ? x : x.slice(offset) + x.slice(0, offset);
}

function candidateKey(c: ReuseCandidate): string {
  if (c.kind === "oligo") return `o:${normalizeVendorOligoSequence(c.sequence)}`;
  const s = String(c.sequence).replace(/\s+/g, "").toUpperCase();
  const rc = reverseComplement(s);
  if (c.kind === "construct" && c.topology === "circular") {
    // rotation- and strand-invariant: smallest rotation of the smaller strand
    const minFwd = lexMinRotation(s);
    const minRc = lexMinRotation(rc);
    return `c:${minFwd < minRc ? minFwd : minRc}`;
  }
  return `f:${s < rc ? s : rc}`;
}

export function matchInventory(
  candidates: readonly ReuseCandidate[],
  inventory: readonly InventoryRecord[],
): ReuseItem[] {
  // 1. de-duplicate inside the batch, keeping every construct that needs the item
  const byKey = new Map<string, ReuseItem>();
  for (const c of candidates) {
    const key = candidateKey(c);
    const prior = byKey.get(key);
    if (prior) {
      if (c.name !== prior.name && !prior.aliases.includes(c.name)) prior.aliases.push(c.name);
      for (const u of c.usedIn ?? []) if (!prior.usedIn.includes(u)) prior.usedIn.push(u);
      continue;
    }
    const seq = c.kind === "oligo" ? normalizeVendorOligoSequence(c.sequence) : String(c.sequence).replace(/\s+/g, "").toUpperCase();
    byKey.set(key, { name: c.name, aliases: [], sequence: seq, kind: c.kind, usedIn: [...(c.usedIn ?? [])], status: "ORDER" });
  }
  // 2. match against inventory
  const invNorm = inventory.map((r) => {
    let seq: string;
    try {
      seq = normalizeVendorOligoSequence(r.sequence);
    } catch {
      seq = "";
    }
    return { r, seq };
  });
  const out: ReuseItem[] = [];
  for (const item of byKey.values()) {
    const rc = item.kind === "oligo" ? "" : reverseComplement(item.sequence);
    const circular = item.kind === "construct" && candidates.find((c) => c.name === item.name)?.topology === "circular";
    let found: { r: InventoryRecord; mode: MatchMode } | undefined;
    for (const { r, seq } of invNorm) {
      if (!seq) continue;
      if (seq === item.sequence) {
        found = { r, mode: "exact" };
        break;
      }
      if (item.kind !== "oligo" && seq === rc) found = found ?? { r, mode: "reverse_complement" };
      if (circular && (circularEqual(seq, item.sequence) || circularEqual(seq, rc))) found = found ?? { r, mode: "circular_rotation" };
    }
    if (found) {
      item.status = "HAVE_IT";
      item.matchedId = found.r.id;
      item.matchedName = found.r.name;
      item.matchedSource = found.r.source;
      item.matchedLocation = found.r.location;
      item.matchMode = found.mode;
    }
    out.push(item);
  }
  return out;
}


// ---------------------------------------------------------------------------------------------------------------
// Experiment specification (shared by the table parser, the planner, the CLI and the MCP tools)
// ---------------------------------------------------------------------------------------------------------------

export const EXPERIMENT_STRATEGIES = ["restriction_swap", "gibson", "golden_gate", "pcr_amplicon", "sdm", "direct_fragment", "clonal_gene"] as const;
export type ExperimentStrategy = (typeof EXPERIMENT_STRATEGIES)[number];

export const VENDOR_BUCKETS = ["idt_oligos", "idt_gblocks", "idt_eblocks", "idt_opools", "twist_gene_fragments", "twist_clonal_genes"] as const;
export type VendorBucket = (typeof VENDOR_BUCKETS)[number];

export interface ExperimentConstructSpec {
  id: string;
  strategy: ExperimentStrategy;
  /** Vector / template / backbone: a construct reference or a raw DNA sequence. */
  backbone?: string;
  /** Insert(s): raw DNA sequence or construct reference. Several inserts are separated by `|` (gibson, golden_gate). */
  insert?: string;
  /** Name for the synthesized insert fragment (default `<id>_insert`; several inserts separated by `|`). */
  insertName?: string;
  /** Restriction swap: enzymes cutting vector and insert. Golden Gate: the Type IIS enzyme (first entry). */
  enzymes?: string[];
  insertEnzymes?: string[];
  fwdPrimer?: string;
  revPrimer?: string;
  fwdName?: string;
  revName?: string;
  /** Protein-level mutation for `sdm`, e.g. `Y66H`. */
  mutation?: string;
  /** CDS feature (sdm), or the feature to amplify when pcr_amplicon has no primers. */
  cdsFeature?: string;
  /** Vendor bucket override for the synthesized item(s) of this row. */
  vendor?: VendorBucket;
  /** Enzymes for the expected verification digest / gel. */
  verifyEnzymes?: string[];
  vector?: string;
  insertionSite?: string;
  notes?: string;
}

export interface ExperimentOrderSpec {
  defaults?: { plateThreshold?: number; polymerase?: "q5" | "phusion" | "taq" | "basic"; poolName?: string };
  constructs: ExperimentConstructSpec[];
}

const TABLE_ALIASES: Record<string, keyof ExperimentConstructSpec | "ignore"> = {
  construct_id: "id", id: "id", name: "id", construct: "id", construct_name: "id",
  strategy: "strategy", method: "strategy", type: "strategy",
  backbone: "backbone", template: "backbone", vector: "backbone", parent: "backbone",
  insert: "insert", inserts: "insert", fragment: "insert",
  enzymes: "enzymes", enzyme: "enzymes", insert_enzymes: "insertEnzymes",
  fwd_primer: "fwdPrimer", forward_primer: "fwdPrimer", fwd: "fwdPrimer", fwd_seq: "fwdPrimer",
  rev_primer: "revPrimer", reverse_primer: "revPrimer", rev: "revPrimer", rev_seq: "revPrimer",
  fwd_name: "fwdName", rev_name: "revName",
  mutation: "mutation", cds_feature: "cdsFeature", feature: "cdsFeature",
  vendor: "vendor", verify_enzymes: "verifyEnzymes", verify: "verifyEnzymes", notes: "notes",
  insert_name: "insertName", vector_name: "vector", insertion_site: "insertionSite",
};

const VENDOR_SYNONYMS: Record<string, VendorBucket> = {
  idt_oligos: "idt_oligos", idt_oligo: "idt_oligos", idt_bulk_csv: "idt_oligos", idt_bulk_tsv: "idt_oligos", idt_plate: "idt_oligos",
  idt_gblocks_csv: "idt_gblocks", idt_eblocks_plate: "idt_eblocks", idt_opools_csv: "idt_opools", twist_gene_fragments_csv: "twist_gene_fragments",
  twist_clonal_genes_csv: "twist_clonal_genes", idt_gblocks: "idt_gblocks", gblock: "idt_gblocks", gblocks: "idt_gblocks",
  idt_eblocks: "idt_eblocks", eblock: "idt_eblocks", eblocks: "idt_eblocks", idt_opools: "idt_opools", opool: "idt_opools", opools: "idt_opools",
  twist_gene_fragments: "twist_gene_fragments", twist_fragment: "twist_gene_fragments", twist: "twist_gene_fragments", twist_clonal_genes: "twist_clonal_genes",
  twist_clonal_gene: "twist_clonal_genes",
};

const splitList = (v: string): string[] => v.split(/[,;+]/).map((x) => x.trim()).filter(Boolean);

/** Parse a compact construct table (CSV or TSV) into an experiment specification. Throws listing every row problem. */
export function parseExperimentTable(content: string): ExperimentOrderSpec {
  const text = content.replace(/^\uFEFF/, "");
  const rows = splitDelimited(text, detectDelimiter(text));
  if (rows.length < 2) throw new VendorOrderError("Experiment table is empty", ["need a header row and at least one construct row"]);
  const header = rows[0].map(norm);
  const cols = header.map((h) => TABLE_ALIASES[h]);
  const issues: string[] = [];
  if (!cols.includes("id")) issues.push("missing a construct_id (or name) column");
  if (!cols.includes("strategy")) issues.push("missing a strategy column");
  header.forEach((h, i) => {
    if (!cols[i]) issues.push(`unknown column "${rows[0][i]}"`);
  });
  const constructs: ExperimentConstructSpec[] = [];
  rows.slice(1).forEach((row, r) => {
    const rec: Record<string, string> = {};
    cols.forEach((c, i) => {
      if (c && c !== "ignore") rec[c] = (row[i] ?? "").trim();
    });
    const label = rec.id || `row ${r + 2}`;
    const strategy = (rec.strategy ?? "").toLowerCase().replace(/[\s-]+/g, "_");
    if (!rec.id) issues.push(`row ${r + 2}: empty construct_id`);
    if (!(EXPERIMENT_STRATEGIES as readonly string[]).includes(strategy)) {
      issues.push(`${label}: unknown strategy "${rec.strategy}" (expected ${EXPERIMENT_STRATEGIES.join(" | ")})`);
      return;
    }
    const c: ExperimentConstructSpec = { id: rec.id, strategy: strategy as ExperimentStrategy };
    if (rec.backbone) c.backbone = rec.backbone;
    if (rec.insert) c.insert = rec.insert;
    if (rec.insertName) c.insertName = rec.insertName;
    if (rec.enzymes) c.enzymes = splitList(rec.enzymes);
    if (rec.insertEnzymes) c.insertEnzymes = splitList(rec.insertEnzymes);
    if (rec.fwdPrimer) c.fwdPrimer = rec.fwdPrimer;
    if (rec.revPrimer) c.revPrimer = rec.revPrimer;
    if (rec.fwdName) c.fwdName = rec.fwdName;
    if (rec.revName) c.revName = rec.revName;
    if (rec.mutation) c.mutation = rec.mutation;
    if (rec.cdsFeature) c.cdsFeature = rec.cdsFeature;
    if (rec.verifyEnzymes) c.verifyEnzymes = splitList(rec.verifyEnzymes);
    if (rec.vector) c.vector = rec.vector;
    if (rec.insertionSite) c.insertionSite = rec.insertionSite;
    if (rec.notes) c.notes = rec.notes;
    if (rec.vendor) {
      const v = VENDOR_SYNONYMS[norm(rec.vendor)];
      if (!v) issues.push(`${label}: unknown vendor "${rec.vendor}" (expected ${VENDOR_BUCKETS.join(" | ")})`);
      else c.vendor = v;
    }
    constructs.push(c);
  });
  const seen = new Set<string>();
  for (const c of constructs) {
    if (seen.has(c.id)) issues.push(`duplicate construct_id "${c.id}"`);
    seen.add(c.id);
  }
  if (issues.length) throw new VendorOrderError("Experiment table failed validation", issues);
  return { constructs };
}
