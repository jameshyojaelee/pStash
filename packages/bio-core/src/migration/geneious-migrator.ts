/**
 * Geneious Prime migrator:
 * - `.geneious` ZIP + XML multi-document archives (preserving folder hierarchy, annotations, colors, primers)
 * - Geneious `.gb` / `.gbk` exports
 * - Geneious CSV / TSV primer & document table exports
 * - Exported enzyme list `.txt` / `.csv` files
 */

import { parseOligoTable } from "../parsers/csv-tables";
import { detectFormat } from "../parsers/detect";
import { parseGeneiousDetailed } from "../parsers/legacy-formats";
import { parseMultipleConstructs } from "../parsers/universal";
import { decodeUtf8, fileExtension, fileStem, makeSlugId } from "../parsers/utils";
import { canonicalizeEnzymeList, isExpectedConstructFile, sanitizeZipEntryPath } from "./archive-utils";
import type {
  CustomEnzymeSet,
  ImportedConstructEntry,
  ImportedOligoEntry,
  MigrateOptions,
  MigrationBundle,
  MigrationDiagnostic,
  MigrationFileEntry,
} from "./types";

function folderOf(relativePath: string): string {
  const safe = sanitizeZipEntryPath(relativePath);
  const parts = safe.split("/").filter(Boolean);
  parts.pop();
  return parts.join("/");
}

/**
 * Migrate Geneious Prime exports (`.geneious`, `.gb`, primer `.csv`/`.tsv`, enzyme lists)
 * into a canonical `MigrationBundle`.
 */
export function migrateGeneiousFiles(
  entries: MigrationFileEntry[],
  options: MigrateOptions = {}
): MigrationBundle {
  const constructs: ImportedConstructEntry[] = [];
  const enzymeSets: CustomEnzymeSet[] = [];
  const oligos: ImportedOligoEntry[] = [];
  const diagnostics: MigrationDiagnostic[] = [];

  for (const entry of entries) {
    const ext = fileExtension(entry.relativePath);
    const lower = entry.relativePath.toLowerCase();
    const baseFolder = folderOf(entry.relativePath);

    try {
      const detected = detectFormat(entry.bytes, entry.relativePath);

      // 1. Native .geneious ZIP+XML archive
      if (detected.format === "geneious" || ext === ".geneious") {
        const docs = parseGeneiousDetailed(entry.bytes, entry.relativePath);
        if (docs.length === 0) {
          diagnostics.push({
            level: "error",
            code: "PARSE_ERROR",
            file: entry.relativePath,
            message: `No valid documents could be parsed from Geneious archive "${entry.relativePath}".`,
          });
        }
        for (const doc of docs) {
          const combinedFolder =
            doc.sourceEntry === entry.relativePath
              ? doc.folder
              : [baseFolder, doc.folder].filter(Boolean).join("/");
          if (doc.isOligoDocument) {
            oligos.push({
              id: makeSlugId("gen-oligo", doc.construct.name, oligos.length),
              name: doc.construct.name,
              sequence: doc.construct.sequence,
              ...(doc.construct.description ? { notes: doc.construct.description } : {}),
              tags: ["geneious", ...(combinedFolder ? [`folder:${combinedFolder}`] : [])],
              sourceFile: `${entry.relativePath}:${doc.sourceEntry}`,
            });
            continue;
          }

          constructs.push({
            folder: combinedFolder,
            construct: doc.construct,
            sourceFile: `${entry.relativePath}:${doc.sourceEntry}`,
            originalFormat: "geneious",
          });

          if (options.extractEmbeddedPrimers && doc.construct.primers.length > 0) {
            for (const p of doc.construct.primers) {
              oligos.push({
                id: makeSlugId("gen-primer", p.name, oligos.length),
                name: p.name,
                sequence: p.sequence,
                ...(p.notes ? { notes: p.notes } : {}),
                tags: [`from:${doc.construct.name}`, "geneious"],
                sourceFile: `${entry.relativePath}:${doc.sourceEntry}`,
              });
            }
          }
        }
        continue;
      }

      // 2. CSV / TSV primer tables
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
              tags: [...r.tags, "geneious"],
              sourceFile: entry.relativePath,
            });
          }
          continue;
        }
      }

      // 3. Exported enzyme lists (.txt)
      if (ext === ".txt" && lower.includes("enzyme")) {
        const text = decodeUtf8(entry.bytes);
        const rawNames = text
          .split(/[\r\n,;]+/)
          .map((s) => s.trim())
          .filter((s) => s && !s.startsWith("#"));
        const { enzymes, unresolvedEnzymes } = canonicalizeEnzymeList(
          rawNames,
          options.knownEnzymes
        );
        if (enzymes.length > 0 || unresolvedEnzymes.length > 0) {
          const name = fileStem(entry.relativePath).replace(/_/g, " ");
          if (unresolvedEnzymes.length > 0) {
            diagnostics.push({
              level: "warning",
              code: "UNRESOLVED_ENZYMES",
              file: entry.relativePath,
              message: `Geneious enzyme list "${name}" had unrecognized enzyme(s): ${unresolvedEnzymes.join(", ")}`,
            });
          }
          enzymeSets.push({
            id: makeSlugId("gen-enzset", name, enzymeSets.length),
            name,
            enzymes,
            unresolvedEnzymes,
            sourceFile: entry.relativePath,
          });
          continue;
        }
      }

      // 4. Geneious GenBank / FASTA exports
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
        detected.format === "genbank" ||
        detected.format === "ape" ||
        detected.format === "fasta" ||
        detected.format === "snapgene-dna" ||
        detected.format === "pstash" ||
        detected.format === "embl"
      ) {
        const parsed = parseMultipleConstructs(entry.bytes, entry.relativePath);
        for (const c of parsed) {
          constructs.push({
            folder: baseFolder,
            construct: c,
            sourceFile: entry.relativePath,
            originalFormat: detected.format,
          });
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
    source: "geneious",
    detectedAt: new Date().toISOString(),
    constructs,
    customFeatures: [],
    enzymeSets,
    oligos,
    crisprGuides: [],
    labNotes: [],
    diagnostics,
  };
}
