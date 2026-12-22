/**
 * SnapGene migration engine:
 * - `customCommonFeatures.ftrs` -> `CustomFeatureEntry[]`
 * - `SnapGene.ini` & `com.gslbiotech.SnapGene.plist` -> enzyme sets, suppliers, methylation & display prefs, feature colors
 * - Exported Enzyme Set `.txt` files -> `CustomEnzymeSet[]`
 * - SnapGene Collection folders (`DNA Files/`, `RNA Files/`, `Protein Files/`) & standalone `.dna`/`.rna`/`.prot` files
 * - Primer CSV/TSV/TXT files + optional embedded primer extraction from `.dna` constructs
 */

import type { FeatureType } from "../types/construct";
import { parseOligoTable } from "../parsers/csv-tables";
import { detectFormat, isSnapGeneBytes } from "../parsers/detect";
import { parseSnapGeneFtrs } from "../parsers/snapgene";
import { parseMultipleConstructs } from "../parsers/universal";
import {
  decodeUtf8,
  fileExtension,
  fileStem,
  makeSlugId,
  normalizeFeatureType,
  resolveColor,
} from "../parsers/utils";
import {
  canonicalizeEnzymeList,
  expandMigrationZipEntries,
  isExpectedConstructFile,
  parseIni,
  parseXmlPlist,
  sanitizeZipEntryPath,
} from "./archive-utils";
import type {
  CustomEnzymeSet,
  CustomFeatureEntry,
  ImportedConstructEntry,
  ImportedOligoEntry,
  MigrateOptions,
  MigrationBundle,
  MigrationDiagnostic,
  MigrationFileEntry,
  UserPreferencesMigration,
} from "./types";

const KNOWN_SUPPLIERS = ["NEB", "Thermo", "Promega", "Takara", "Roche", "SibEnzyme", "Agilent"];

function normalizeSuppliers(rawList: string[]): string[] {
  const out: string[] = [];
  for (const raw of rawList) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const match = KNOWN_SUPPLIERS.find((s) =>
      trimmed.toLowerCase().includes(s.toLowerCase())
    );
    const label = match ?? trimmed;
    if (!out.includes(label)) out.push(label);
  }
  return out;
}

function splitConfigList(raw: string): string[] {
  return raw
    .replace(/^@?Variant\([^)]*\)$/i, "")
    .replace(/^\[|\]$/g, "")
    .split(/[,;\n|]+/)
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function parseBool(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") return raw !== 0;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes") return true;
    if (lower === "false" || lower === "0" || lower === "no") return false;
  }
  return undefined;
}

function parseIntOpt(raw: unknown): number | undefined {
  if (typeof raw === "number" && !Number.isNaN(raw)) return Math.trunc(raw);
  if (typeof raw === "string") {
    const n = parseInt(raw.trim(), 10);
    if (!Number.isNaN(n)) return n;
  }
  return undefined;
}

function extractFolderFromPath(relativePath: string): string {
  const safe = sanitizeZipEntryPath(relativePath);
  const parts = safe.split("/").filter(Boolean);
  parts.pop(); // remove filename
  // Strip top-level SnapGene Collection standard bucket names when nested
  const cleaned = parts.filter(
    (p) =>
      !/^(DNA Files|RNA Files|Protein Files|Miscellaneous Files)$/i.test(p)
  );
  return cleaned.join("/");
}

function extractSnapGeneConfig(
  sections: Record<string, Record<string, string>>,
  sourceFile: string,
  knownEnzymes?: Iterable<string>
): {
  enzymeSets: CustomEnzymeSet[];
  preferences: UserPreferencesMigration;
  diagnostics: MigrationDiagnostic[];
} {
  const enzymeSets: CustomEnzymeSet[] = [];
  const diagnostics: MigrationDiagnostic[] = [];
  const prefs: UserPreferencesMigration = { sourceFile };
  const featureTypeColors: Partial<Record<FeatureType, string>> = {};

  for (const [sectionName, kv] of Object.entries(sections)) {
    const secLower = sectionName.toLowerCase();

    if (secLower.includes("enzymeset")) {
      for (const [setName, rawEnzymes] of Object.entries(kv)) {
        const parsedNames = splitConfigList(rawEnzymes);
        if (parsedNames.length === 0) continue;
        const { enzymes, unresolvedEnzymes } = canonicalizeEnzymeList(
          parsedNames,
          knownEnzymes
        );
        if (unresolvedEnzymes.length > 0) {
          diagnostics.push({
            level: "warning",
            code: "UNRESOLVED_ENZYMES",
            file: sourceFile,
            message: `Enzyme set "${setName}" had ${unresolvedEnzymes.length} unrecognized enzyme(s): ${unresolvedEnzymes.join(", ")}`,
          });
        }
        enzymeSets.push({
          id: makeSlugId("sg-enzset", setName, enzymeSets.length),
          name: setName,
          enzymes,
          unresolvedEnzymes,
          sourceFile,
        });
      }
      continue;
    }

    if (secLower.includes("color")) {
      for (const [rawKey, rawColor] of Object.entries(kv)) {
        const fType = normalizeFeatureType(rawKey);
        featureTypeColors[fType] = resolveColor(rawColor, fType);
      }
      continue;
    }

    // General / Enzymes / Preferences / Display / GeneticCodes keys
    for (const [k, v] of Object.entries(kv)) {
      const kl = k.toLowerCase();
      if (kl.includes("defaultenzymeset") || kl === "activeenzymeset" || kl === "enzymeset") {
        prefs.defaultEnzymeSet = v.trim();
      } else if (kl.includes("supplier") || kl.includes("vendor")) {
        const list = normalizeSuppliers(splitConfigList(v));
        if (list.length > 0) prefs.preferredSuppliers = list;
      } else if (kl.includes("uniquecutter") || kl === "maxcuts") {
        const b = parseBool(v);
        if (b !== undefined) prefs.uniqueCuttersOnly = b;
        else if (v.trim() === "1") prefs.uniqueCuttersOnly = true;
      } else if (kl.includes("minrecognition") || kl.includes("minsitelength")) {
        const n = parseIntOpt(v);
        if (n !== undefined && n >= 4 && n <= 12) prefs.minRecognitionLength = n;
      } else if (kl.includes("dam") && (kl.includes("methyl") || kl.includes("block") || kl.includes("show"))) {
        const b = parseBool(v);
        if (b !== undefined) prefs.showDamMethylation = b;
      } else if (kl.includes("dcm") && (kl.includes("methyl") || kl.includes("block") || kl.includes("show"))) {
        const b = parseBool(v);
        if (b !== undefined) prefs.showDcmMethylation = b;
      } else if (kl.includes("cpg") && (kl.includes("methyl") || kl.includes("block") || kl.includes("show"))) {
        const b = parseBool(v);
        if (b !== undefined) prefs.showCpGMethylation = b;
      } else if (kl.includes("geneticcode") || kl.includes("translationtable")) {
        const n = parseIntOpt(v);
        if (n !== undefined && n >= 1 && n <= 33) prefs.defaultGeneticCode = n;
      } else if (kl.endsWith("color") && kl !== "color") {
        const baseType = kl.replace(/color$/i, "");
        const fType = normalizeFeatureType(baseType);
        featureTypeColors[fType] = resolveColor(v, fType);
      }
    }
  }

  if (Object.keys(featureTypeColors).length > 0) {
    prefs.featureTypeColors = featureTypeColors;
  }

  // Attach preferred suppliers to extracted enzyme sets if present
  if (prefs.preferredSuppliers && prefs.preferredSuppliers.length > 0) {
    for (const es of enzymeSets) {
      es.suppliers = [...prefs.preferredSuppliers];
    }
  }

  return { enzymeSets, preferences: prefs, diagnostics };
}

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasForbiddenProtoSegment(key: string): boolean {
  if (!key || FORBIDDEN_PROTO_KEYS.has(key)) return true;
  if (key.includes(".")) {
    return key.split(".").some((seg) => FORBIDDEN_PROTO_KEYS.has(seg));
  }
  return false;
}

function safeJsonStringify(val: unknown): string {
  try {
    return (
      JSON.stringify(val, (_key, item) => {
        if (typeof item === "bigint") return item.toString();
        if (item instanceof Uint8Array) return Array.from(item);
        return item;
      }) ?? ""
    );
  } catch {
    return "";
  }
}

function formatPlistValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  if (typeof val === "bigint") {
    return val.toString();
  }
  if (val instanceof Uint8Array) {
    return Array.from(val).join(",");
  }
  if (Array.isArray(val)) {
    const allPrimitives = val.every(
      (item) =>
        item === null ||
        item === undefined ||
        typeof item === "string" ||
        typeof item === "number" ||
        typeof item === "boolean"
    );
    if (allPrimitives) {
      return val
        .map((item) => (item === null || item === undefined ? "" : String(item)))
        .join(",");
    }
    return safeJsonStringify(val);
  }
  if (typeof val === "object") {
    return safeJsonStringify(val);
  }
  return "";
}

function plistToIniSections(
  plist: Record<string, unknown>
): Record<string, Record<string, string>> {
  const sections = Object.create(null) as Record<string, Record<string, string>>;
  for (const [k, v] of Object.entries(plist)) {
    if (!k || FORBIDDEN_PROTO_KEYS.has(k)) continue;

    if (v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)) {
      if (hasForbiddenProtoSegment(k)) continue;
      const sub = sections[k] ?? (Object.create(null) as Record<string, string>);
      for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
        if (!sk || FORBIDDEN_PROTO_KEYS.has(sk)) continue;
        sub[sk] = formatPlistValue(sv);
      }
      sections[k] = sub;
    } else {
      const dotIdx = k.indexOf(".");
      const sec = dotIdx > 0 ? k.slice(0, dotIdx) : "Preferences";
      const key = dotIdx > 0 ? k.slice(dotIdx + 1) : k;
      if (
        !sec ||
        !key ||
        FORBIDDEN_PROTO_KEYS.has(sec) ||
        FORBIDDEN_PROTO_KEYS.has(key) ||
        hasForbiddenProtoSegment(k)
      ) {
        continue;
      }
      if (!sections[sec]) {
        sections[sec] = Object.create(null) as Record<string, string>;
      }
      sections[sec][key] = formatPlistValue(v);
    }
  }
  return sections;
}

function looksLikeEnzymeSetText(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("//"));
  if (lines.length === 0) return false;
  // Enzyme names are short alphanumeric tokens like EcoRI, BamHI, BsaI-HFv2, I-SceI, CviKI-1
  const enzymeLike = lines.filter((l) => /^[A-Za-z][A-Za-z0-9_-]{2,15}$/.test(l));
  return enzymeLike.length / lines.length >= 0.7;
}

function parseSnapGeneEnzymeSetTxt(
  text: string,
  relativePath: string,
  knownEnzymes?: Iterable<string>
): CustomEnzymeSet {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("//"));
  const { enzymes, unresolvedEnzymes } = canonicalizeEnzymeList(lines, knownEnzymes);
  const name = fileStem(relativePath).replace(/_/g, " ");
  return {
    id: makeSlugId("sg-enzset", name),
    name,
    enzymes,
    unresolvedEnzymes,
    sourceFile: relativePath,
  };
}

/**
 * Migrate a collection of SnapGene files (`.ftrs`, `.ini`, `.plist`, enzyme set `.txt`,
 * Collection folders of `.dna`/`.rna`/`.prot`, and primer `.csv`/`.tsv`) into a `MigrationBundle`.
 */
export function migrateSnapGeneFiles(
  entries: MigrationFileEntry[],
  options: MigrateOptions = {}
): MigrationBundle {
  const constructs: ImportedConstructEntry[] = [];
  const customFeatures: CustomFeatureEntry[] = [];
  const enzymeSets: CustomEnzymeSet[] = [];
  const oligos: ImportedOligoEntry[] = [];
  const diagnostics: MigrationDiagnostic[] = [];
  let preferences: UserPreferencesMigration | undefined;

  const flatEntries = expandMigrationZipEntries(entries, diagnostics);

  for (const entry of flatEntries) {
    const ext = fileExtension(entry.relativePath);
    const lowerPath = entry.relativePath.toLowerCase();

    try {
      // 1. Custom Common Features (.ftrs)
      if (ext === ".ftrs" || (lowerPath.includes("commonfeatures") && isSnapGeneBytes(entry.bytes))) {
        const parsed = parseSnapGeneFtrs(entry.bytes, entry.relativePath);
        customFeatures.push(...parsed);
        continue;
      }

      // 2. SnapGene.ini
      if (ext === ".ini" || lowerPath.endsWith("snapgene.ini") || lowerPath.endsWith("settings.ini")) {
        const text = decodeUtf8(entry.bytes);
        const sections = parseIni(text);
        const res = extractSnapGeneConfig(
          sections,
          entry.relativePath,
          options.knownEnzymes
        );
        enzymeSets.push(...res.enzymeSets);
        diagnostics.push(...res.diagnostics);
        preferences = mergePrefs(preferences, res.preferences);
        continue;
      }

      // 3. macOS XML .plist
      if (ext === ".plist") {
        const text = decodeUtf8(entry.bytes);
        if (text.includes("<plist")) {
          const plist = parseXmlPlist(text);
          const sections = plistToIniSections(plist);
          const res = extractSnapGeneConfig(
            sections,
            entry.relativePath,
            options.knownEnzymes
          );
          enzymeSets.push(...res.enzymeSets);
          diagnostics.push(...res.diagnostics);
          preferences = mergePrefs(preferences, res.preferences);
        } else {
          diagnostics.push({
            level: "warning",
            code: "BINARY_PLIST_UNSUPPORTED",
            file: entry.relativePath,
            message:
              "Binary .plist detected. Convert to XML via `plutil -convert xml1` before importing.",
          });
        }
        continue;
      }

      // 4. Exported Enzyme Set .txt file
      if (ext === ".txt") {
        const text = decodeUtf8(entry.bytes);
        if (
          lowerPath.includes("enzyme") ||
          looksLikeEnzymeSetText(text)
        ) {
          const enzSet = parseSnapGeneEnzymeSetTxt(
            text,
            entry.relativePath,
            options.knownEnzymes
          );
          if (enzSet.enzymes.length > 0 || enzSet.unresolvedEnzymes.length > 0) {
            if (enzSet.unresolvedEnzymes.length > 0) {
              diagnostics.push({
                level: "warning",
                code: "UNRESOLVED_ENZYMES",
                file: entry.relativePath,
                message: `Enzyme set "${enzSet.name}" has unrecognized enzyme(s): ${enzSet.unresolvedEnzymes.join(", ")}`,
              });
            }
            enzymeSets.push(enzSet);
            continue;
          }
        }
      }

      // 5. Primer / Oligo CSV or TSV
      if (ext === ".csv" || ext === ".tsv") {
        const text = decodeUtf8(entry.bytes);
        const rows = parseOligoTable(text);
        if (rows.length > 0) {
          for (const r of rows) {
            oligos.push({
              id: r.id,
              name: r.name,
              sequence: r.sequence,
              ...(r.notes ? { notes: r.notes } : {}),
              ...(r.tm !== undefined ? { tmReported: r.tm } : {}),
              ...(r.boxLocation ? { boxLocation: r.boxLocation } : {}),
              ...(r.registryId ? { registryId: r.registryId } : {}),
              tags: r.tags,
              sourceFile: entry.relativePath,
            });
          }
          continue;
        }
      }

      // 6. Sequence constructs (.dna, .rna, .prot, .gb, .fa, etc.)
      const detected = detectFormat(entry.bytes, entry.relativePath);
      if (detected.format === "unsupported-proprietary") {
        diagnostics.push({
          level: "warning",
          code: "PROPRIETARY_FORMAT",
          file: entry.relativePath,
          message: `${detected.software ?? "Proprietary"} file cannot be decoded natively.`,
          guidance: detected.guidance,
        });
        continue;
      }

      if (
        detected.format === "snapgene-dna" ||
        detected.format === "snapgene-rna" ||
        detected.format === "snapgene-prot" ||
        detected.format === "genbank" ||
        detected.format === "ape" ||
        detected.format === "fasta" ||
        detected.format === "pstash" ||
        detected.format === "embl" ||
        detected.format === "gff3"
      ) {
        const parsedList = parseMultipleConstructs(entry.bytes, entry.relativePath);
        const folder = extractFolderFromPath(entry.relativePath);
        for (const c of parsedList) {
          if (folder && !c.metadata.tags.includes(`folder:${folder}`)) {
            c.metadata.tags.push(`folder:${folder}`);
          }
          constructs.push({
            folder,
            construct: c,
            sourceFile: entry.relativePath,
            originalFormat: detected.format,
          });
          if (options.extractEmbeddedPrimers && c.primers.length > 0) {
            for (const p of c.primers) {
              oligos.push({
                id: makeSlugId("sg-primer", p.name, oligos.length),
                name: p.name,
                sequence: p.sequence,
                ...(p.notes ? { notes: p.notes } : {}),
                ...(p.tm !== undefined ? { tmReported: p.tm } : {}),
                tags: [`from:${c.name}`],
                sourceFile: entry.relativePath,
              });
            }
          }
        }
      } else if (isExpectedConstructFile(entry.relativePath)) {
        diagnostics.push({
          level: "error",
          code: "PARSE_ERROR",
          file: entry.relativePath,
          message: `Unrecognized or corrupt construct file "${entry.relativePath}" (detected format: ${detected.format}).`,
        });
      }
    } catch (err) {
      diagnostics.push({
        level: "error",
        code: "PARSE_ERROR",
        file: entry.relativePath,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    schemaVersion: "1.0.0",
    source: "snapgene",
    detectedAt: new Date().toISOString(),
    constructs,
    customFeatures,
    enzymeSets,
    oligos,
    ...(preferences ? { preferences } : {}),
    crisprGuides: [],
    labNotes: [],
    diagnostics,
  };
}

function mergePrefs(
  prev: UserPreferencesMigration | undefined,
  next: UserPreferencesMigration
): UserPreferencesMigration {
  if (!prev) return next;
  return {
    ...prev,
    ...next,
    featureTypeColors: {
      ...(prev.featureTypeColors ?? {}),
      ...(next.featureTypeColors ?? {}),
    },
  };
}
