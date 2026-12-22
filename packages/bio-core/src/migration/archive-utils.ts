/**
 * Pure-TS archive & configuration file parsers for pStash migration:
 * - ZIP reader/writer + RFC 1951 Inflate (re-exported from `../parsers/zip`)
 * - Qt QSettings / SnapGene INI parser (`parseIni`)
 * - macOS XML Property List parser (`parseXmlPlist`)
 * - Benchling HTML Notebook -> Markdown converter (`htmlToMarkdown`)
 * - Canonical REBASE enzyme name validation helper (`canonicalizeEnzymeList`)
 */

import { base64ToBytes, fileExtension, unescapeXml } from "../parsers/utils";
import { isZipBytes, readZipEntries, sanitizeZipEntryPath } from "../parsers/zip";
import type { MigrationDiagnostic, MigrationFileEntry } from "./types";
export {
  createZipArchive,
  gunzip,
  inflateRaw,
  inflateZlib,
  isZipBytes,
  readZipEntries,
  sanitizeZipEntryPath,
  type ReadZipOptions,
  type ZipEntry,
} from "../parsers/zip";

// ============================================================================
// 1. Pure-TS INI Parser (SnapGene.ini / Qt QSettings)
// ============================================================================

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function decodeQtKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function createSafeRecord<V>(): Record<string, V> {
  return Object.create(null) as Record<string, V>;
}

/**
 * Parse an INI / Qt QSettings file (`SnapGene.ini`) into a nested section -> key -> value map.
 * Keys outside any section are placed under `"General"`.
 */
export function parseIni(text: string): Record<string, Record<string, string>> {
  const result = createSafeRecord<Record<string, string>>();
  let currentSection = "General";

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    if (line.startsWith("[") && line.endsWith("]")) {
      const candidateSection = decodeQtKey(line.slice(1, -1).trim()) || "General";
      if (FORBIDDEN_PROTO_KEYS.has(candidateSection)) {
        currentSection = "";
        continue;
      }
      currentSection = candidateSection;
      if (!result[currentSection]) result[currentSection] = createSafeRecord<string>();
      continue;
    }

    if (!currentSection) continue;

    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;

    const rawKey = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }

    // Handle section/key style paths inside General (Qt QSettings format)
    let targetSection = currentSection;
    let key = decodeQtKey(rawKey);
    if (currentSection === "General" && key.includes("/")) {
      const slash = key.indexOf("/");
      targetSection = key.slice(0, slash);
      key = key.slice(slash + 1);
    }

    if (
      !targetSection ||
      !key ||
      FORBIDDEN_PROTO_KEYS.has(targetSection) ||
      FORBIDDEN_PROTO_KEYS.has(key)
    ) {
      continue;
    }

    if (!result[targetSection]) result[targetSection] = createSafeRecord<string>();
    result[targetSection][key] = val;
  }

  return result;
}

// ============================================================================
// 2. Pure-TS macOS XML Property List (.plist) Parser
// ============================================================================

/**
 * Parse a macOS XML Property List (`com.gslbiotech.SnapGene.plist`) into a plain JS object.
 * Supports `<dict>`, `<array>`, `<string>`, `<integer>`, `<real>`, `<true/>`, `<false/>`, `<date>`, `<data>`.
 */
export function parseXmlPlist(text: string): Record<string, unknown> {
  // Strip XML declaration, DOCTYPE, and comments
  const cleaned = text
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");

  const plistMatch = /<plist[^>]*>([\s\S]*?)<\/plist>/i.exec(cleaned);
  const body = plistMatch ? plistMatch[1] : cleaned;

  let pos = 0;
  const MAX_PLIST_DEPTH = 64;

  function skipWs(): void {
    while (pos < body.length && /\s/.test(body[pos])) pos++;
  }

  function parseValue(depth = 0): unknown {
    if (depth > MAX_PLIST_DEPTH) {
      throw new Error("Malformed XML plist: maximum nesting depth exceeded");
    }
    skipWs();
    if (pos >= body.length || body[pos] !== "<") return undefined;

    const tagEnd = body.indexOf(">", pos);
    if (tagEnd === -1) {
      throw new Error(`Malformed XML plist: unclosed tag at offset ${pos}`);
    }
    const rawTag = body.slice(pos + 1, tagEnd).trim();
    if (!rawTag || rawTag.startsWith("/")) {
      throw new Error(`Malformed XML plist: unexpected tag <${rawTag}> at offset ${pos}`);
    }
    pos = tagEnd + 1;

    if (rawTag === "true/" || rawTag === "true /") return true;
    if (rawTag === "false/" || rawTag === "false /") return false;

    const tagName = rawTag.split(/\s+/)[0].replace(/\/$/, "").toLowerCase();
    const isSelfClosing = rawTag.endsWith("/");
    if (isSelfClosing) {
      if (tagName === "dict") return createSafeRecord<unknown>();
      if (tagName === "array") return [];
      if (tagName === "string") return "";
      return undefined;
    }

    if (tagName === "dict") {
      const obj = createSafeRecord<unknown>();
      for (;;) {
        skipWs();
        if (pos >= body.length) {
          throw new Error("Malformed XML plist: unclosed <dict> element");
        }
        if (body.slice(pos, pos + 7).toLowerCase() === "</dict>") {
          pos += 7;
          break;
        }
        const prevPos = pos;
        const keyVal = parseValue(depth + 1);
        if (pos <= prevPos || typeof keyVal !== "string") {
          throw new Error(
            `Malformed XML plist: expected <key> inside <dict> at offset ${prevPos}`
          );
        }
        const valPos = pos;
        const val = parseValue(depth + 1);
        if (pos <= valPos) {
          throw new Error(
            `Malformed XML plist: expected value for key "${keyVal}" inside <dict> at offset ${valPos}`
          );
        }
        if (FORBIDDEN_PROTO_KEYS.has(keyVal)) {
          continue;
        }
        obj[keyVal] = val;
      }
      return obj;
    }

    if (tagName === "array") {
      const arr: unknown[] = [];
      for (;;) {
        skipWs();
        if (pos >= body.length) {
          throw new Error("Malformed XML plist: unclosed <array> element");
        }
        if (body.slice(pos, pos + 8).toLowerCase() === "</array>") {
          pos += 8;
          break;
        }
        const prevPos = pos;
        const item = parseValue(depth + 1);
        if (pos <= prevPos) {
          throw new Error(
            `Malformed XML plist: unexpected token inside <array> at offset ${prevPos}`
          );
        }
        if (item !== undefined) arr.push(item);
      }
      return arr;
    }

    const closeToken = `</${tagName}>`;
    const closeIdx = body.toLowerCase().indexOf(closeToken, pos);
    if (closeIdx === -1) {
      throw new Error(`Malformed XML plist: unclosed <${tagName}> element`);
    }
    const inner = body.slice(pos, closeIdx);
    pos = closeIdx + closeToken.length;

    switch (tagName) {
      case "key":
      case "string":
      case "date":
        return unescapeXml(inner);
      case "integer":
        return parseInt(inner.trim(), 10);
      case "real":
        return parseFloat(inner.trim());
      case "data":
        return base64ToBytes(inner);
      default:
        return unescapeXml(inner);
    }
  }

  const root = parseValue(0);
  if (root && typeof root === "object" && !Array.isArray(root)) {
    return root as Record<string, unknown>;
  }
  return {};
}

// ============================================================================
// 3. HTML -> Clean Markdown Converter (Benchling ELN Notebook Exports)
// ============================================================================

/**
 * Convert Benchling HTML notebook entries into clean Markdown.
 */
export function htmlToMarkdown(html: string): string {
  // Extract <body> if present
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  let text = bodyMatch ? bodyMatch[1] : html;

  // Strip scripts and styles
  text = text
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "");

  // Headings
  text = text.replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n\n");
  text = text.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n\n");
  text = text.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n\n");
  text = text.replace(/<h4[^>]*>([\s\S]*?)<\/h4>/gi, "\n#### $1\n\n");

  // Links <a href="...">label</a> -> [label](href) (or plain label if internal benchling link)
  text = text.replace(
    /<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_, href: string, label: string) => {
      const cleanLabel = label.replace(/<[^>]+>/g, "").trim();
      if (!href || href.startsWith("#") || href.includes("benchling.com")) {
        return cleanLabel;
      }
      return `[${cleanLabel}](${href})`;
    }
  );

  // Simple HTML tables -> GFM tables
  text = text.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, tableBody: string) => {
    const rows: string[][] = [];
    const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let tr: RegExpExecArray | null;
    while ((tr = trRe.exec(tableBody)) !== null) {
      const cells: string[] = [];
      const tdRe = /<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let td: RegExpExecArray | null;
      while ((td = tdRe.exec(tr[1])) !== null) {
        cells.push(unescapeXml(td[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim()));
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length === 0) return "";
    const colCount = Math.max(...rows.map((r) => r.length));
    const padRow = (r: string[]) =>
      "| " +
      Array.from({ length: colCount }, (_, i) => r[i] ?? "").join(" | ") +
      " |";
    const sep = "| " + Array.from({ length: colCount }, () => "---").join(" | ") + " |";
    const mdLines = [padRow(rows[0]), sep, ...rows.slice(1).map(padRow)];
    return `\n${mdLines.join("\n")}\n\n`;
  });

  // Inline formatting
  text = text.replace(/<(?:strong|b)[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, "**$1**");
  text = text.replace(/<(?:em|i)[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, "*$1*");
  text = text.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`");

  // Lists
  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "- $1\n");
  text = text.replace(/<\/(?:ul|ol)>/gi, "\n");

  // Line breaks & paragraphs
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:p|div)>/gi, "\n\n");

  // Strip remaining HTML tags
  text = text.replace(/<[^>]+>/g, "");

  // Decode entities and normalize whitespace
  text = unescapeXml(text)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return text;
}

// ============================================================================
// 4. Canonical REBASE Restriction Enzyme Name Lookup
// ============================================================================

const COMMON_REBASE_ENZYMES: readonly string[] = [
  "AatII", "Acc65I", "AccI", "AciI", "AclI", "AcuI", "AfeI", "AflII", "AflIII",
  "AgeI", "AhdI", "AleI", "AluI", "AlwI", "AlwNI", "ApaI", "ApaLI", "ApeKI",
  "ApoI", "AscI", "AseI", "AsiSI", "AvaI", "AvaII", "AvrII", "BaeGI", "BaeI",
  "BamHI", "BanI", "BanII", "BbsI", "BbvCI", "BbvI", "BccI", "BceAI", "BcgI",
  "BciVI", "BclI", "BcoDI", "BfaI", "BfuAI", "BglI", "BglII", "BlpI", "BmgBI",
  "BmrI", "BmtI", "BpmI", "Bpu10I", "BpuEI", "BsaAI", "BsaBI", "BsaHI", "BsaI",
  "BsaJI", "BsaWI", "BsaXI", "BseRI", "BseYI", "BsgI", "BsiEI", "BsiHKAI",
  "BsiWI", "BslI", "BsmAI", "BsmBI", "BsmFI", "BsmI", "BsoBI", "Bsp1286I",
  "BspCNI", "BspDI", "BspEI", "BspHI", "BspMI", "BspQI", "BsrBI", "BsrDI",
  "BsrFI", "BsrGI", "BsrI", "BssHII", "BssSI", "BstAPI", "BstBI", "BstEII",
  "BstNI", "BstUI", "BstXI", "BstYI", "BstZ17I", "Bsu36I", "BtgI", "BtgZI",
  "BtsCI", "BtsI", "BtsIMutI", "Cac8I", "ClaI", "CspCI", "CviAII", "CviKI-1",
  "CviQI", "DdeI", "DpnI", "DpnII", "DraI", "DraIII", "DrdI", "EaeI", "EagI",
  "EarI", "EciI", "Eco53kI", "EcoNI", "EcoO109I", "EcoP15I", "EcoRI", "EcoRV",
  "Esp3I", "FatI", "FauI", "Fnu4HI", "FokI", "FseI", "FspEI", "FspI", "HaeII",
  "HaeIII", "HgaI", "HhaI", "HincII", "HindIII", "HinfI", "HinP1I", "HpaI",
  "HpaII", "HphI", "Hpy166II", "Hpy188I", "Hpy188III", "Hpy99I", "HpyAV",
  "HpyCH4III", "HpyCH4IV", "HpyCH4V", "I-CeuI", "I-SceI", "KasI", "KpnI",
  "LpnPI", "MboI", "MboII", "MfeI", "MluCI", "MluI", "MlyI", "MmeI", "MnlI",
  "MscI", "MseI", "MslI", "MspA1I", "MspI", "MspJI", "MwoI", "NaeI", "NarI",
  "NciI", "NcoI", "NdeI", "NgoMIV", "NheI", "NlaIII", "NlaIV", "NmeAIII",
  "NotI", "NruI", "NsiI", "NspI", "PacI", "PaeR7I", "PaqCI", "PciI", "PflFI",
  "PflMI", "PI-PspI", "PI-SceI", "PleI", "PluTI", "PmeI", "PmlI", "PpuMI",
  "PshAI", "PsiI", "PspGI", "PspOMI", "PspXI", "PstI", "PvuI", "PvuII", "RsaI",
  "RsrII", "SacI", "SacII", "SalI", "SapI", "Sau3AI", "Sau96I", "SbfI", "ScaI",
  "ScrFI", "SexAI", "SfaNI", "SfcI", "SfiI", "SfoI", "SgrAI", "SmaI", "SmlI",
  "SnaBI", "SpeI", "SphI", "SrfI", "SspI", "StuI", "StyD4I", "StyI", "SwaI",
  "TaqI", "TfiI", "TseI", "Tsp45I", "TspMI", "TspRI", "Tth111I", "XbaI", "XcmI",
  "XhoI", "XmaI", "XmnI", "ZraI",
];

// Common commercial / isoschizomer aliases mapped to canonical REBASE names
const ENZYME_ALIASES: Record<string, string> = {
  "bsai-hf": "BsaI",
  "bsai-hfv2": "BsaI",
  "bsmbi-v2": "BsmBI",
  "ecori-hf": "EcoRI",
  "bamhi-hf": "BamHI",
  "hindiii-hf": "HindIII",
  "kpni-hf": "KpnI",
  "nhei-hf": "NheI",
  "noti-hf": "NotI",
  "psti-hf": "PstI",
  "saci-hf": "SacI",
  "sali-hf": "SalI",
  "spei-hf": "SpeI",
  "sphi-hf": "SphI",
  "ecorv-hf": "EcoRV",
  "agei-hf": "AgeI",
  "ncoi-hf": "NcoI",
  "pvu-ii": "PvuII",
  "pvuii-hf": "PvuII",
  "bsrgi-hf": "BsrGI",
  "bgl2": "BglII",
  "eco52i": "EagI",
  "bpi1": "BbsI",
  "bpii": "BbsI",
  "eco31i": "BsaI",
  "aar1": "PaqCI",
  "aari": "PaqCI",
};

/**
 * Validate and normalize raw restriction enzyme names against canonical REBASE names.
 */
export function canonicalizeEnzymeList(
  rawNames: string[],
  extraKnown?: Iterable<string>
): { enzymes: string[]; unresolvedEnzymes: string[] } {
  const lookup = new Map<string, string>();
  for (const name of COMMON_REBASE_ENZYMES) {
    lookup.set(name.toLowerCase(), name);
  }
  if (extraKnown) {
    for (const name of extraKnown) {
      lookup.set(name.toLowerCase(), name);
    }
  }

  const enzymes: string[] = [];
  const unresolvedEnzymes: string[] = [];
  const seen = new Set<string>();
  const seenUnresolved = new Set<string>();

  for (const raw of rawNames) {
    const cleaned = raw.trim().replace(/^["']|["']$/g, "");
    if (!cleaned) continue;
    const lower = cleaned.toLowerCase();
    const alias = ENZYME_ALIASES[lower];
    const canonical = lookup.get((alias ?? cleaned).toLowerCase());
    if (canonical) {
      if (!seen.has(canonical)) {
        seen.add(canonical);
        enzymes.push(canonical);
      }
    } else {
      if (!seenUnresolved.has(cleaned)) {
        seenUnresolved.add(cleaned);
        unresolvedEnzymes.push(cleaned);
      }
    }
  }

  return { enzymes, unresolvedEnzymes };
}

/**
 * Recursively expand `.zip` archives into virtual `MigrationFileEntry[]`
 * (skipping macOS `__MACOSX/` and `._*` AppleDouble junk, bounded depth).
 */
export function expandMigrationZipEntries(
  entries: MigrationFileEntry[],
  diagnostics: MigrationDiagnostic[],
  maxDepth = 3
): MigrationFileEntry[] {
  const expanded: MigrationFileEntry[] = [];

  const visit = (list: MigrationFileEntry[], depth: number, prefix: string) => {
    for (const entry of list) {
      const ext = fileExtension(entry.relativePath);
      if (ext === ".zip") {
        if (depth >= maxDepth) {
          diagnostics.push({
            level: "warning",
            code: "PARSE_ERROR",
            file: entry.relativePath,
            message: `Skipped deeply nested ZIP archive beyond max depth (${maxDepth}).`,
          });
          continue;
        }
        if (!isZipBytes(entry.bytes)) {
          diagnostics.push({
            level: "error",
            code: "PARSE_ERROR",
            file: entry.relativePath,
            message: "Invalid or corrupted ZIP archive (missing PK signature)",
          });
          continue;
        }
        try {
          const zipFiles = readZipEntries(entry.bytes);
          const nested: MigrationFileEntry[] = [];
          for (const zf of zipFiles) {
            if (zf.isDirectory) continue;
            const safePath = sanitizeZipEntryPath(zf.path);
            if (!safePath) continue;
            if (
              safePath.startsWith("__MACOSX/") ||
              safePath.startsWith("._") ||
              safePath.includes("/._")
            ) {
              continue;
            }
            const joined = prefix ? `${prefix}/${safePath}` : safePath;
            nested.push({
              relativePath: joined,
              bytes: zf.data,
              modifiedAt: entry.modifiedAt,
            });
          }
          visit(nested, depth + 1, "");
        } catch (err) {
          diagnostics.push({
            level: "error",
            code: "PARSE_ERROR",
            file: entry.relativePath,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } else {
        const safePath = sanitizeZipEntryPath(entry.relativePath) || entry.relativePath;
        if (
          safePath.startsWith("__MACOSX/") ||
          safePath.startsWith("._") ||
          safePath.includes("/._")
        ) {
          continue;
        }
        expanded.push({
          ...entry,
          relativePath: safePath,
        });
      }
    }
  };

  visit(entries, 0, "");
  return expanded;
}

const EXPECTED_CONSTRUCT_EXTENSIONS = new Set([
  ".dna",
  ".rna",
  ".prot",
  ".gb",
  ".gbk",
  ".genbank",
  ".gp",
  ".ape",
  ".fa",
  ".fasta",
  ".fas",
  ".fna",
  ".faa",
  ".embl",
  ".gff",
  ".gff3",
  ".xdna",
  ".geneious",
  ".sbol",
  ".gcg",
]);

/**
 * Returns true if a file path has a recognized biological sequence/construct extension
 * (e.g. `.dna`, `.gb`, `.ape`, `.fasta`, `.pstash.json`) so corrupt or unreadable files
 * can be surfaced as diagnostics instead of silently dropped.
 */
export function isExpectedConstructFile(relativePath: string): boolean {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith(".pstash.json")) return true;
  return EXPECTED_CONSTRUCT_EXTENSIONS.has(fileExtension(lower));
}
