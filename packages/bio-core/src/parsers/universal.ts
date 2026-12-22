/**
 * Unified construct parser & serializer router across all pStash-supported formats.
 */

import type { Construct } from "../types/construct";
import { parsePstash, writePstash } from "./pstash";
import { collectionRowsToConstructs, parseCollectionTable } from "./csv-tables";
import { detectFormat } from "./detect";
import { parseEmblMulti, writeEmbl, writeEmblMulti } from "./embl";
import { parseFasta, writeFasta } from "./fasta";
import { parseFastq } from "./fastq";
import { parseGenBankMulti, writeGenBank, writeGenBankMulti } from "./genbank";
import { parseGff3, writeGff3, writeGff3Multi } from "./gff3";
import {
  parseClustal,
  parseGcg,
  parseGeneious,
  parseRawSequence,
  parseSbol,
  parseVectorNtiMulti,
  parseXdna,
} from "./legacy-formats";
import { parseSnapGene, writeSnapGene } from "./snapgene";
import { createBaseConstruct, detectMoleculeType, makeSlugId, toUint8Array } from "./utils";
import { gunzip } from "./zip";

export type ExportFormat =
  | "pstash"
  | "dna"
  | "rna"
  | "prot"
  | "genbank"
  | "ape"
  | "fasta"
  | "embl"
  | "gff3";

export class UnsupportedProprietaryFormatError extends Error {
  readonly software: string;
  readonly extension: string;
  readonly guidance: string;

  constructor(software: string, extension: string, guidance: string) {
    super(`Unsupported proprietary format (${software} ${extension}): ${guidance}`);
    this.name = "UnsupportedProprietaryFormatError";
    this.software = software;
    this.extension = extension;
    this.guidance = guidance;
  }
}

/**
 * Parse any supported sequence format into one or more canonical `Construct` objects.
 * Auto-detects format by magic bytes first, then headers, then filename extension.
 */
export function parseMultipleConstructs(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct[] {
  let payload: Uint8Array | ArrayBuffer | string = input;
  let effectiveFilename = filename;

  // Gunzip ONCE upfront before format detection to avoid decompressing multi-MB `.gz` files twice
  if (typeof input !== "string") {
    const rawBytes = toUint8Array(input);
    if (rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b) {
      const lowerFile = (filename?.split(/[\\/]/).pop() ?? "").toLowerCase();
      if (lowerFile.endsWith(".bam")) {
        throw new UnsupportedProprietaryFormatError(
          "BAM Binary Alignment",
          ".bam",
          "Convert BAM to SAM or FASTQ using `samtools fastq` or `samtools view` before importing."
        );
      }
      const decompressed = gunzip(rawBytes);
      if (
        decompressed.length >= 4 &&
        decompressed[0] === 0x42 &&
        decompressed[1] === 0x41 &&
        decompressed[2] === 0x4d &&
        decompressed[3] === 0x01
      ) {
        throw new UnsupportedProprietaryFormatError(
          "BAM Binary Alignment",
          ".bam",
          "Convert BAM to SAM or FASTQ using `samtools fastq` or `samtools view` before importing."
        );
      }
      payload = decompressed;
      effectiveFilename = filename
        ? filename.replace(/\.(?:gz|bgz|bgzf)$/i, "")
        : undefined;
    }
  }

  const detected = detectFormat(payload, effectiveFilename);

  switch (detected.format) {
    case "pstash":
      return [parsePstash(payload)];

    case "snapgene-dna":
    case "snapgene-rna":
    case "snapgene-prot":
    case "snapgene-ftrs":
      return [parseSnapGene(toUint8Array(payload), effectiveFilename)];

    case "genbank":
    case "ape":
      return parseGenBankMulti(payload, effectiveFilename);

    case "vector-nti":
      return parseVectorNtiMulti(payload, effectiveFilename);

    case "fasta":
      return parseFasta(payload, effectiveFilename);

    case "embl":
    case "uniprot":
      return parseEmblMulti(payload, effectiveFilename);

    case "gff3":
      return parseGff3(payload, effectiveFilename).constructs;

    case "xdna":
      return [parseXdna(toUint8Array(payload), effectiveFilename)];

    case "geneious":
      return parseGeneious(payload, effectiveFilename);

    case "sbol":
      return parseSbol(payload, effectiveFilename);

    case "gcg":
      return [parseGcg(payload, effectiveFilename)];

    case "clustal":
      return parseClustal(payload, effectiveFilename).constructs;

    case "fastq":
    case "fastq-gz":
      return parseFastq(payload).map((read, idx) =>
        createBaseConstruct({
          id: makeSlugId("fastq", read.id, idx),
          name: read.id,
          description: read.description,
          sequence: read.sequence,
          topology: "linear",
          moleculeType: detectMoleculeType(read.sequence),
          sourceFormat: "fastq",
          tags: ["fastq"],
        })
      );

    case "csv-collection": {
      const rows = parseCollectionTable(payload);
      const constructs = collectionRowsToConstructs(rows);
      if (constructs.length === 0) {
        throw new Error("CSV collection contains no sequence column");
      }
      return constructs;
    }

    case "raw-text":
      return [parseRawSequence(payload, effectiveFilename)];

    case "ab1":
    case "scf":
    case "ztr":
      throw new Error(
        `Chromatogram trace (${detected.format}) should be parsed with parseTrace() / parseAb1() / parseScf() / parseZtr().`
      );

    case "unsupported-proprietary":
      throw new UnsupportedProprietaryFormatError(
        detected.software ?? "Proprietary Software",
        detected.extension ?? "",
        detected.guidance ??
          "Export as GenBank (.gb) or FASTA (.fasta) and drag into pStash."
      );

    default:
      throw new Error(
        `Unable to recognize sequence format${filename ? ` for "${filename}"` : ""}`
      );
  }
}

/** Parse any supported sequence format into a single canonical `Construct`. */
export function parseConstruct(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct {
  const results = parseMultipleConstructs(input, filename);
  if (results.length === 0) {
    throw new Error(`No construct parsed${filename ? ` from "${filename}"` : ""}`);
  }
  return results[0];
}

/**
 * Serialize a canonical `Construct` to any Tier 1 writable format.
 * Returns `Uint8Array` for binary formats (`dna`, `rna`, `prot`) and `string` for text formats.
 */
export function serializeConstruct(
  construct: Construct,
  format: ExportFormat
): Uint8Array | string {
  switch (format) {
    case "pstash":
      return writePstash(construct);
    case "dna":
      return writeSnapGene(construct, { format: "dna" });
    case "rna":
      return writeSnapGene(construct, { format: "rna" });
    case "prot":
      return writeSnapGene(construct, { format: "prot" });
    case "genbank":
      return writeGenBank(construct, { apeColors: false });
    case "ape":
      return writeGenBank(construct, { apeColors: true });
    case "fasta":
      return writeFasta(construct);
    case "embl":
      return writeEmbl(construct);
    case "gff3":
      return writeGff3(construct, { includeFasta: true });
    default: {
      const exhaustive: never = format;
      throw new Error(`Unsupported export format: ${String(exhaustive)}`);
    }
  }
}

/**
 * Serialize multiple canonical `Construct` objects to any multi-record Tier 1 writable format
 * (or a single-construct format when `constructs.length === 1`).
 */
export function serializeMultipleConstructs(
  constructs: Construct[],
  format: ExportFormat
): string | Uint8Array {
  if (constructs.length === 0) {
    throw new Error("Cannot serialize an empty construct list");
  }
  if (constructs.length === 1) {
    return serializeConstruct(constructs[0], format);
  }
  switch (format) {
    case "genbank":
      return writeGenBankMulti(constructs, { apeColors: false });
    case "ape":
      return writeGenBankMulti(constructs, { apeColors: true });
    case "fasta":
      return writeFasta(constructs);
    case "embl":
      return writeEmblMulti(constructs);
    case "gff3":
      return writeGff3Multi(constructs, { includeFasta: true });
    case "pstash":
    case "dna":
    case "rna":
    case "prot":
      throw new Error(
        `Format "${format}" supports only a single construct (got ${constructs.length}); use genbank, ape, fasta, embl, or gff3 for multi-record export.`
      );
    default: {
      const exhaustive: never = format;
      throw new Error(`Unsupported export format: ${String(exhaustive)}`);
    }
  }
}
