/**
 * ApE (A plasmid Editor) migrator:
 * - `.ape` plasmid files (preserving `/ApEinfo_fwdcolor` & `/ApEinfo_revcolor` including Tk named colors)
 * - Tab-delimited `Default_Features.txt` & custom ApE feature libraries (with resilient column sniffing + Tk colors -> hex)
 * - `Default_Enzymes.txt` & enzyme group files -> `CustomEnzymeSet[]`
 * - ApE primer lists (TSV or FASTA) -> `ImportedOligoEntry[]`
 */

import { parseOligoTable } from "../parsers/csv-tables";
import { detectFormat } from "../parsers/detect";
import { parseFasta } from "../parsers/fasta";
import { parseMultipleConstructs } from "../parsers/universal";
import {
  decodeUtf8,
  defaultFeatureColor,
  detectMoleculeType,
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
} from "./types";

function isIupacSequenceToken(token: string): boolean {
  // ApE feature patterns may include `<`, `>`, `+`, `#` flanking/boundary/degenerate markers
  const clean = token.replace(/[\s<>+#]/g, "");
  return clean.length >= 4 && /^[ACGTURYSWKMBDHVNacgturyswkmbdhvn]+$/.test(clean);
}

/**
 * Parse ApE tab-delimited `Default_Features.txt` (tolerant of 4–9 columns and
 * column-order variations across ApE versions).
 */
export function parseApeFeaturesTxt(
  text: string,
  sourceFile = "Default_Features.txt"
): CustomFeatureEntry[] {
  const entries: CustomFeatureEntry[] = [];
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    const cols = rawLine.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;

    // Skip optional header line
    if (/^name$/i.test(cols[0]) && (/^seq/i.test(cols[1]) || /^type$/i.test(cols[1]))) {
      continue;
    }

    const name = cols[0];
    if (!name) continue;

    // Resilient column sniffer:
    // Classic Wayne Davis layout: Name \t Sequence \t Type \t FwdColor \t RevColor [\t ...]
    // Alternate layout:          Name \t Type \t FwdColor \t RevColor \t Sequence
    let seq = "";
    let rawType = "misc_feature";
    let fwdColorRaw: string | undefined;
    let revColorRaw: string | undefined;
    let notes: string | undefined;

    if (isIupacSequenceToken(cols[1])) {
      seq = cols[1];
      rawType = cols[2] || "misc_feature";
      fwdColorRaw = cols[3];
      revColorRaw = cols[4];
      notes = cols[6] || undefined;
    } else if (cols[4] && isIupacSequenceToken(cols[4])) {
      rawType = cols[1] || "misc_feature";
      fwdColorRaw = cols[2];
      revColorRaw = cols[3];
      seq = cols[4];
      notes = cols[5] || undefined;
    } else if (cols[2] && isIupacSequenceToken(cols[2])) {
      rawType = cols[1] || "misc_feature";
      seq = cols[2];
      fwdColorRaw = cols[3];
      revColorRaw = cols[4];
    } else {
      continue;
    }

    const rawPattern = seq.replace(/\s+/g, "");
    const cleanSeq = rawPattern.replace(/[<>+#]/g, "").toUpperCase();
    const type = normalizeFeatureType(rawType);
    const color = fwdColorRaw
      ? resolveColor(fwdColorRaw, type)
      : revColorRaw
        ? resolveColor(revColorRaw, type)
        : defaultFeatureColor(type);

    const mol = detectMoleculeType(cleanSeq);
    const moleculeType: "DNA" | "RNA" | "protein" =
      mol === "protein" ? "protein" : mol === "RNA" ? "RNA" : "DNA";

    const qualifiers: Record<string, string[]> = {};
    if (fwdColorRaw) qualifiers.ApEinfo_fwdcolor = [resolveColor(fwdColorRaw, type)];
    if (revColorRaw) qualifiers.ApEinfo_revcolor = [resolveColor(revColorRaw, type)];
    if (/[<>+#]/.test(rawPattern)) qualifiers.ape_pattern = [rawPattern];

    entries.push({
      id: makeSlugId("ape-ftr", name, entries.length),
      name,
      type,
      sequence: cleanSeq,
      moleculeType,
      color,
      strand: 1,
      ...(notes ? { notes } : {}),
      ...(Object.keys(qualifiers).length > 0 ? { qualifiers } : {}),
      sourceFile,
    });
  }

  return entries;
}

/**
 * Parse ApE `Default_Enzymes.txt` and enzyme group files.
 * Supports:
 * - Tab-delimited ApE enzyme definitions: `EcoRI\tG^AATTC\t...[\tGroupName]`
 * - Sectioned enzyme groups: `[6-Cutters]` / `Group: Golden Gate` followed by enzyme names
 * - Group list lines: `GroupName\tEcoRI,BamHI,HindIII`
 */
export function parseApeEnzymesTxt(
  text: string,
  sourceFile = "Default_Enzymes.txt",
  knownEnzymes?: Iterable<string>
): CustomEnzymeSet[] {
  const groups = new Map<string, string[]>();
  const defaultGroupName = fileStem(sourceFile).replace(/_/g, " ");
  let currentGroup = defaultGroupName;

  const addEnzyme = (groupName: string, enz: string) => {
    const clean = enz.trim();
    if (!clean) return;
    if (!groups.has(groupName)) groups.set(groupName, []);
    groups.get(groupName)!.push(clean);
  };

  // Official ApE Tcl enzyme files (`tkDNAview enzymes file type 2` & `Supplier groups_*.txt`)
  const looksLikeTcl =
    /tkDNAview\s+enzymes/i.test(text) ||
    /\{[A-Za-z][A-Za-z0-9_-]{1,15}\s+[ACGTURYSWKMBDHVN.^()/\d-]+\b[^}]*\}/.test(text) ||
    /^(?:"[^"]+"|\{[^}]+\})\s+\{[^}]+\}\s*$/m.test(text);

  if (looksLikeTcl) {
    // 1. Supplier groups format: `"Fermentas AB" {AarI AasI ...}` or `{Group Name} {EcoRI BamHI}`
    // Never run supplier group matching on `tkDNAview enzymes` definition files!
    const isTkDnaView = /tkDNAview\s+enzymes/i.test(text);
    let foundSupplierGroups = false;
    if (!isTkDnaView) {
      const supplierGroupRe = /^(?:"([^"]+)"|\{([^}]+)\})\s+\{([^}]+)\}/gm;
      let sgMatch: RegExpExecArray | null;
      while ((sgMatch = supplierGroupRe.exec(text)) !== null) {
        const grpName = (sgMatch[1] ?? sgMatch[2] ?? "").trim();
        const body = sgMatch[3].trim();
        if (!grpName || !body) continue;
        // Skip if `{Name SITE ...}` looks like an enzyme definition rather than a group list
        const grpParts = grpName.split(/\s+/);
        if (grpParts.length >= 2 && /^[ACGTURYSWKMBDHVN.^()/\d-]+$/i.test(grpParts[1])) {
          continue;
        }
        const tokens = body.split(/\s+/).filter(Boolean);
        const enzTokens = tokens.filter((t) => /^[A-Za-z][A-Za-z0-9_-]{2,15}$/.test(t));
        if (enzTokens.length >= 2) {
          foundSupplierGroups = true;
          for (const e of enzTokens) addEnzyme(grpName, e);
        }
      }
    }

    // 2. `tkDNAview enzymes file type 2` format: `{AlwNI CAG...CTG ...} {AscI GGCGCGCC ...}`
    if (!foundSupplierGroups) {
      const tclEnzRe = /\{([A-Za-z][A-Za-z0-9_-]{1,15})\s+([^}]+)\}/g;
      let m: RegExpExecArray | null;
      while ((m = tclEnzRe.exec(text)) !== null) {
        const enzName = m[1].trim();
        const rest = m[2].trim();
        // Verify second token resembles a DNA recognition site (not prose)
        const siteToken = rest.split(/\s+/)[0] ?? "";
        if (/[ACGTURYSWKMBDHVN]{4,}/i.test(siteToken.replace(/[^A-Za-z]/g, ""))) {
          addEnzyme(defaultGroupName, enzName);
        }
      }
    }
  }

  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;

    // Bracketed section header: [Unique 6-Cutters]
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      currentGroup = trimmed.slice(1, -1).trim() || defaultGroupName;
      continue;
    }

    // Explicit `Group: Name` header
    const grpHeader = /^(?:group|set)\s*:\s*(.+)$/i.exec(trimmed);
    if (grpHeader) {
      currentGroup = grpHeader[1].trim() || defaultGroupName;
      continue;
    }

    const cols = rawLine.split("\t").map((c) => c.trim());
    if (cols.length >= 2) {
      // Check if col[1] is a comma/space-separated enzyme group list: `GoldenGate\tBsaI,BsmBI,BbsI`
      if (cols[1].includes(",") && !/[ACGTN]{4,}\^/i.test(cols[1])) {
        const gName = cols[0];
        for (const e of cols[1].split(/[,;\s]+/)) {
          addEnzyme(gName, e);
        }
        continue;
      }

      // Standard ApE enzyme definition line: Name \t RecognitionSite [\t ...]
      const enzName = cols[0];
      if (/^[A-Za-z][A-Za-z0-9_-]{2,15}$/.test(enzName)) {
        addEnzyme(currentGroup, enzName);
        // Optional trailing group column (e.g. col 3 or 4 not looking like a site/number)
        for (let c = 2; c < cols.length; c++) {
          const val = cols[c];
          if (
            val &&
            !/^[\d\-+./^]+$/.test(val) &&
            !/^[ACGTURYSWKMBDHVN^()/\d\s]+$/i.test(val)
          ) {
            for (const g of val.split(/[,;]/)) {
              if (g.trim()) addEnzyme(g.trim(), enzName);
            }
          }
        }
        continue;
      }
    }

    // Single enzyme name per line
    if (/^[A-Za-z][A-Za-z0-9_-]{2,15}$/.test(trimmed)) {
      addEnzyme(currentGroup, trimmed);
    }
  }

  const sets: CustomEnzymeSet[] = [];
  for (const [name, rawEnzymes] of groups.entries()) {
    const { enzymes, unresolvedEnzymes } = canonicalizeEnzymeList(
      rawEnzymes,
      knownEnzymes
    );
    if (enzymes.length === 0 && unresolvedEnzymes.length === 0) continue;
    sets.push({
      id: makeSlugId("ape-enzset", name, sets.length),
      name,
      enzymes,
      unresolvedEnzymes,
      sourceFile,
    });
  }
  return sets;
}

function folderOf(relativePath: string): string {
  const safe = sanitizeZipEntryPath(relativePath);
  const parts = safe.split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

/**
 * Migrate ApE files (`.ape`, `Default_Features.txt`, `Default_Enzymes.txt`, primer lists)
 * into a canonical `MigrationBundle`.
 */
export function migrateApeFiles(
  entries: MigrationFileEntry[],
  options: MigrateOptions = {}
): MigrationBundle {
  const constructs: ImportedConstructEntry[] = [];
  const customFeatures: CustomFeatureEntry[] = [];
  const enzymeSets: CustomEnzymeSet[] = [];
  const oligos: ImportedOligoEntry[] = [];
  const diagnostics: MigrationDiagnostic[] = [];

  const flatEntries = expandMigrationZipEntries(entries, diagnostics);

  for (const entry of flatEntries) {
    const ext = fileExtension(entry.relativePath);
    const lower = entry.relativePath.toLowerCase();
    const folder = folderOf(entry.relativePath);

    try {
      // 1. ApE Default_Features.txt / custom feature libraries
      if (
        (ext === ".txt" || ext === ".tsv") &&
        (lower.includes("feature") || lower.includes("default_features"))
      ) {
        const text = decodeUtf8(entry.bytes);
        const parsed = parseApeFeaturesTxt(text, entry.relativePath);
        if (parsed.length > 0) {
          customFeatures.push(...parsed);
          continue;
        }
      }

      // 2. ApE Default_Enzymes.txt / enzyme group files
      if (
        (ext === ".txt" || ext === ".tsv") &&
        (lower.includes("enzyme") || lower.includes("default_enzymes"))
      ) {
        const text = decodeUtf8(entry.bytes);
        const parsed = parseApeEnzymesTxt(
          text,
          entry.relativePath,
          options.knownEnzymes
        );
        for (const es of parsed) {
          if (es.unresolvedEnzymes.length > 0) {
            diagnostics.push({
              level: "warning",
              code: "UNRESOLVED_ENZYMES",
              file: entry.relativePath,
              message: `ApE enzyme group "${es.name}" had unrecognized enzyme(s): ${es.unresolvedEnzymes.join(", ")}`,
            });
          }
          enzymeSets.push(es);
        }
        if (parsed.length > 0) continue;
      }

      // 3. ApE primer lists (TSV, CSV, TXT, or FASTA named *primer*/*oligo* containing oligo-sized entries <= 200 nt)
      if (lower.includes("primer") || lower.includes("oligo")) {
        const text = decodeUtf8(entry.bytes);
        if (text.trimStart().startsWith(">")) {
          const recs = parseFasta(text, entry.relativePath);
          const allOligoSized =
            recs.length > 0 &&
            recs.every((rec) => rec.sequence.length <= 200 && rec.moleculeType !== "protein");
          if (allOligoSized) {
            for (const rec of recs) {
              oligos.push({
                id: makeSlugId("ape-oligo", rec.name, oligos.length),
                name: rec.name,
                sequence: rec.sequence,
                ...(rec.description ? { notes: rec.description } : {}),
                tags: ["ape"],
                sourceFile: entry.relativePath,
              });
            }
            continue;
          }
          // Fall through to construct import for plasmid/long FASTA files (e.g. `pUC19_oligo_insert.fasta`)
        } else {
          const rows = parseOligoTable(text);
          if (rows.length > 0) {
            for (const r of rows) {
              oligos.push({
                id: r.id,
                name: r.name,
                sequence: r.sequence,
                ...(r.notes ? { notes: r.notes } : {}),
                ...(r.tm !== undefined ? { tmReported: r.tm } : {}),
                tags: [...r.tags, "ape"],
                sourceFile: entry.relativePath,
              });
            }
            continue;
          }
        }
      }

      // 4. ApE / GenBank / FASTA sequence files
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
        detected.format === "ape" ||
        detected.format === "genbank" ||
        detected.format === "fasta" ||
        detected.format === "snapgene-dna" ||
        detected.format === "pstash"
      ) {
        const parsed = parseMultipleConstructs(entry.bytes, entry.relativePath);
        for (const c of parsed) {
          constructs.push({
            folder,
            construct: c,
            sourceFile: entry.relativePath,
            originalFormat: detected.format,
          });
        }
        continue;
      }

      if (isExpectedConstructFile(entry.relativePath)) {
        diagnostics.push({
          level: "error",
          code: "PARSE_ERROR",
          file: entry.relativePath,
          message: `Unrecognized or corrupt construct file "${entry.relativePath}" (detected format: ${detected.format}).`,
        });
        continue;
      }

      // Fallback heuristic for unnamed tab-delimited ApE feature files
      if (ext === ".txt") {
        const text = decodeUtf8(entry.bytes);
        const feats = parseApeFeaturesTxt(text, entry.relativePath);
        if (feats.length > 0) {
          customFeatures.push(...feats);
          continue;
        }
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
    source: "ape",
    detectedAt: new Date().toISOString(),
    constructs,
    customFeatures,
    enzymeSets,
    oligos,
    crisprGuides: [],
    labNotes: [],
    diagnostics,
  };
}
