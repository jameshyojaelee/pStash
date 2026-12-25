/**
 * Full Read + Write FASTA / Multi-FASTA (.fa, .fasta, .fna, .faa, .fas) codec.
 * Automatically detects DNA / RNA / protein alphabet per record.
 */

import type { Construct, MoleculeType } from "../types/construct";
import {
  createBaseConstruct,
  detectMoleculeType,
  fileExtension,
  fileStem,
  makeSlugId,
  toText,
  toUint8Array,
} from "./utils";
import { gunzip } from "./zip";

export interface ParseFastaOptions {
  /** Reject records containing digits, corrupt non-sequence symbols, or empty sequence bodies. */
  strict?: boolean;
}

function assertNoBinaryBytes(bytes: Uint8Array): void {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0x00 || (b < 0x09) || (b > 0x0d && b < 0x20)) {
      throw new Error("Invalid FASTA input: binary data detected");
    }
  }
}

/** Parse a single- or multi-record FASTA file into `Construct[]`. */
export function parseFasta(
  input: Uint8Array | ArrayBuffer | string,
  filenameOrOptions?: string | ParseFastaOptions,
  maybeOptions?: ParseFastaOptions
): Construct[] {
  const filename = typeof filenameOrOptions === "string" ? filenameOrOptions : undefined;
  const options: ParseFastaOptions =
    (typeof filenameOrOptions === "object" && filenameOrOptions !== null
      ? filenameOrOptions
      : maybeOptions) ?? {};
  const strict = Boolean(options.strict);

  let effectiveFilename = filename;
  let text: string;
  if (typeof input === "string") {
    for (let i = 0; i < input.length; i++) {
      const code = input.charCodeAt(i);
      if (code === 0 || code < 0x09 || (code > 0x0d && code < 0x20)) {
        throw new Error("Invalid FASTA input: binary data detected");
      }
    }
    text = input;
  } else {
    const bytes = toUint8Array(input);
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      // Auto-gunzip compressed FASTA (.fa.gz, .fna.gz, .faa.gz, .bgz)
      const decompressed = gunzip(bytes);
      assertNoBinaryBytes(decompressed);
      text = toText(decompressed);
      effectiveFilename = filename?.replace(/\.(?:gz|bgz|bgzf)$/i, "");
    } else {
      // Guard full buffer against non-text binary streams (ZIP/SnapGene/ABIF/NUL/control bytes)
      assertNoBinaryBytes(bytes);
      text = toText(bytes);
    }
  }

  const lines = text.split(/\r\n|\n|\r/);
  const constructs: Construct[] = [];
  const usedIds = new Set<string>();

  let seenHeader = false;
  let currentName = "";
  let currentDesc: string | undefined;
  let seqParts: string[] = [];

  const ext = fileExtension(effectiveFilename);

  const extractHeaderMolType = (
    desc?: string
  ): { mol?: MoleculeType; cleanedDesc?: string } => {
    if (!desc) return {};
    const m = /\s*\[(?:mol_?type|molecule)=([^\]]+)\]/i.exec(desc);
    if (!m) return { cleanedDesc: desc };
    const raw = m[1].trim().toLowerCase();
    let mol: MoleculeType | undefined;
    if (/^(?:ss-?)?(?:m|t|r|nc)?rna$/.test(raw)) mol = "RNA";
    else if (/^ss-?dna$/.test(raw)) mol = "ssDNA";
    else if (/^protein$|^prt$/.test(raw)) mol = "protein";
    else if (/^(?:ds-?)?dna$/.test(raw)) mol = "dsDNA";
    const cleaned = desc.replace(m[0], "").trim();
    return { mol, cleanedDesc: cleaned || undefined };
  };

  const flush = () => {
    if (!seenHeader) {
      seqParts = [];
      return;
    }
    const rawJoined = seqParts.join("");
    const nonWhitespace = rawJoined.replace(/\s+/g, "");
    const name =
      currentName || fileStem(effectiveFilename) || `Sequence_${constructs.length + 1}`;

    let gapCount = 0;
    let digitCount = 0;
    const corruptChars: string[] = [];
    for (let i = 0; i < nonWhitespace.length; i++) {
      const ch = nonWhitespace[i];
      if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "*") {
        continue;
      }
      if (ch === "-" || ch === ".") {
        gapCount++;
      } else if (ch >= "0" && ch <= "9") {
        digitCount++;
      } else {
        if (corruptChars.length < 16) corruptChars.push(ch);
      }
    }

    const sequence = nonWhitespace.replace(/[^A-Za-z*]/g, "").toUpperCase();
    const parseWarnings: string[] = [];

    if (corruptChars.length > 0 || digitCount > 0) {
      const details: string[] = [];
      if (digitCount > 0) details.push(`${digitCount} digit(s)`);
      if (corruptChars.length > 0) {
        details.push(
          `invalid symbol(s) "${Array.from(new Set(corruptChars)).join("")}"`
        );
      }
      const msg = `Stripped ${details.join(" and ")} from FASTA record "${name}".`;
      if (strict) {
        throw new Error(`Invalid FASTA sequence in record "${name}": ${msg}`);
      }
      parseWarnings.push(msg);
    }

    if (gapCount > 0) {
      parseWarnings.push(
        `Stripped ${gapCount} alignment gap character(s) ('-'/'.') from FASTA record "${name}".`
      );
    }

    if (nonWhitespace.length > 0 && sequence.length === 0 && gapCount === 0) {
      throw new Error(
        `Invalid FASTA sequence in record "${name}": sequence contains no valid residues.`
      );
    }
    if (strict && sequence.length === 0) {
      throw new Error(`Invalid FASTA record "${name}": empty sequence.`);
    }

    if (!currentName && !sequence) return;

    const { mol: headerMol, cleanedDesc } = extractHeaderMolType(currentDesc);
    const mol =
      headerMol ?? (ext === ".faa" ? "protein" : detectMoleculeType(sequence));
    let id = makeSlugId("construct", name);
    if (usedIds.has(id)) {
      id = makeSlugId("construct", name, constructs.length);
      let suffix = constructs.length + 1;
      while (usedIds.has(id)) {
        id = makeSlugId("construct", name, suffix++);
      }
    }
    usedIds.add(id);
    const created = createBaseConstruct({
      id,
      name,
      description: cleanedDesc,
      sequence,
      topology: "linear",
      moleculeType: mol,
      sourceFormat: "fasta",
    });
    if (parseWarnings.length > 0) {
      created.metadata.parseWarnings = parseWarnings;
    }
    constructs.push(created);
    currentName = "";
    currentDesc = undefined;
    seqParts = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";")) continue;

    if (line.startsWith(">")) {
      flush();
      seenHeader = true;
      const header = line.slice(1).trim();
      const spaceIdx = header.search(/\s/);
      if (spaceIdx === -1) {
        currentName = header || fileStem(effectiveFilename) || "Untitled";
        currentDesc = undefined;
      } else {
        currentName = header.slice(0, spaceIdx);
        const rest = header.slice(spaceIdx + 1).trim();
        currentDesc = rest || undefined;
      }
    } else if (seenHeader) {
      seqParts.push(line);
    }
    // Pre-header prose lines before the first `>` (Pearson FASTA) are ignored rather than fabricated as a sequence.
  }
  flush();

  if (constructs.length === 0) {
    throw new Error("No valid FASTA records found");
  }
  return constructs;
}

/** Serialize one or more `Construct` objects to standard wrapped FASTA text. */
export function writeFasta(
  constructs: Construct | Construct[],
  lineWidth = 80
): string {
  const list = Array.isArray(constructs) ? constructs : [constructs];
  const width =
    Number.isFinite(lineWidth) && lineWidth > 0 ? Math.floor(lineWidth) : 0;
  const blocks: string[] = [];

  for (const c of list) {
    // Replace internal whitespace in FASTA IDs with '_' so name/description round-trip cleanly
    const safeName = c.name.trim().replace(/\s+/g, "_") || "Construct";
    let safeDesc = c.description?.replace(/[\r\n]+/g, " ").trim();
    const seq = c.sequence.toUpperCase();
    // Preserve RNA moleculeType when sequence uses T (NCBI convention) and would otherwise auto-detect as dsDNA
    if (
      c.moleculeType === "RNA" &&
      detectMoleculeType(seq) !== "RNA" &&
      !/\[(?:mol_?type|molecule)=/i.test(safeDesc ?? "")
    ) {
      safeDesc = safeDesc ? `${safeDesc} [mol_type=RNA]` : "[mol_type=RNA]";
    }
    const header = safeDesc ? `>${safeName} ${safeDesc}` : `>${safeName}`;
    const lines = [header];
    if (width === 0) {
      if (seq.length > 0) lines.push(seq);
    } else {
      for (let i = 0; i < seq.length; i += width) {
        lines.push(seq.slice(i, i + width));
      }
    }
    blocks.push(lines.join("\n"));
  }

  return blocks.join("\n") + "\n";
}
