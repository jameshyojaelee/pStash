/**
 * Full Read (+ Write) FASTQ (.fastq, .fq, .fastq.gz, .fq.gz) codec.
 * Supports Sanger / ONT / Plasmidsaurus Phred+33 and legacy Illumina Phred+64 detection.
 */

import type { FastqRead } from "../types/alignment";
import { toText, toUint8Array } from "./utils";
import { gunzip } from "./zip";

export interface FastqParseOptions {
  /** Force ASCII quality offset (33 or 64). Defaults to auto-detection (33 default). */
  phredOffset?: 33 | 64;
}

function decodeQualities(
  qualStr: string,
  offset: 33 | 64,
  strictOffset = false
): number[] {
  const out = new Array<number>(qualStr.length);
  for (let i = 0; i < qualStr.length; i++) {
    const code = qualStr.charCodeAt(i);
    if (strictOffset && offset === 64 && code < 59) {
      throw new Error(
        `Invalid Phred+64 quality character (ASCII ${code}); expected ASCII >= 59`
      );
    }
    out[i] = Math.max(0, code - offset);
  }
  return out;
}

function detectPhredOffset(rawQuals: string[]): 33 | 64 {
  let minCode = 255;
  let maxCode = 0;
  for (const q of rawQuals) {
    for (let i = 0; i < q.length; i++) {
      const code = q.charCodeAt(i);
      if (code < minCode) minCode = code;
      if (code > maxCode) maxCode = code;
    }
  }
  if (minCode > maxCode) return 33;
  // Standard Sanger / Illumina 1.8+ / ONT Phred+33 uses ASCII 33..83 (`!`..`S`, Q0..Q50),
  // and PacBio HiFi Phred+33 reaches Q73..Q93 (ASCII 106..126, up to `~`).
  // Legacy Illumina 1.3-1.7 Phred+64 uses ASCII 64..105 (Q0..Q41, `@`..`i`) and
  // Solexa+64 uses ASCII 59..105 (`;`..`i`, Q -5..41), peaking above Q19 (ASCII > 83)
  // while never dropping below 59 or exceeding 105.
  if (minCode >= 59 && maxCode > 83 && maxCode <= 105) {
    return 64;
  }
  return 33;
}

/**
 * Parse a FASTQ text, raw buffer, or gzipped `.fastq.gz` buffer into `FastqRead[]`.
 */
export function parseFastq(
  input: Uint8Array | ArrayBuffer | string,
  options: FastqParseOptions = {}
): FastqRead[] {
  let text: string;
  if (typeof input === "string") {
    text = input;
  } else {
    const bytes = toUint8Array(input);
    if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      text = toText(gunzip(bytes));
    } else {
      text = toText(bytes);
    }
  }

  const lines = text.split(/\r\n|\n|\r/);
  const rawRecords: Array<{
    id: string;
    description?: string;
    sequence: string;
    qualityString: string;
  }> = [];

  let i = 0;
  while (i < lines.length) {
    // Skip empty lines
    while (i < lines.length && lines[i].trim() === "") i++;
    if (i >= lines.length) break;

    const headerLine = lines[i].trim();
    if (!headerLine.startsWith("@")) {
      throw new Error(
        `Invalid FASTQ record at line ${i + 1}: expected '@' header`
      );
    }
    const headerContent = headerLine.slice(1).trim();
    const spaceIdx = headerContent.search(/\s/);
    const id = spaceIdx === -1 ? headerContent : headerContent.slice(0, spaceIdx);
    const description =
      spaceIdx === -1 ? undefined : headerContent.slice(spaceIdx + 1).trim() || undefined;
    i++;

    // Read sequence lines until '+' separator
    let seq = "";
    while (i < lines.length && !lines[i].startsWith("+")) {
      const seqLine = lines[i];
      if (/\s/.test(seqLine)) {
        throw new Error(
          `Invalid FASTQ record "${id}": whitespace inside sequence line ${i + 1}`
        );
      }
      seq += seqLine;
      i++;
    }
    if (i >= lines.length || !lines[i].startsWith("+")) {
      throw new Error(`Invalid FASTQ record "${id}": missing '+' separator`);
    }
    const plusRest = lines[i].slice(1).trim();
    if (plusRest.length > 0 && plusRest !== headerContent) {
      const plusId = plusRest.split(/\s/, 1)[0];
      if (plusId !== id) {
        throw new Error(
          `Invalid FASTQ record "${id}": '+' separator ID "${plusId}" does not match '@' header ID`
        );
      }
    }
    i++; // skip '+' line

    // Read quality lines matching sequence length (preserve spaces/tabs to reject invalid Phred chars)
    let qual = "";
    while (i < lines.length && qual.length < seq.length) {
      const qLine = lines[i];
      i++;
      if (qLine === "") continue;
      qual += qLine;
    }

    const sequence = seq.toUpperCase();
    const qualityString = qual;
    if (qualityString.length !== sequence.length) {
      throw new Error(
        `FASTQ record "${id}" sequence length (${sequence.length}) != quality length (${qualityString.length})`
      );
    }
    for (let k = 0; k < qualityString.length; k++) {
      const code = qualityString.charCodeAt(k);
      if (code < 33 || code > 126) {
        throw new Error(
          `Invalid FASTQ quality character (ASCII ${code}) in record "${id}"`
        );
      }
    }

    rawRecords.push({
      id: id || `read_${rawRecords.length + 1}`,
      ...(description ? { description } : {}),
      sequence,
      qualityString,
    });
  }

  if (rawRecords.length === 0) {
    throw new Error("No valid FASTQ records found");
  }

  const explicitOffset = options.phredOffset !== undefined;
  const offset =
    options.phredOffset ??
    detectPhredOffset(rawRecords.map((r) => r.qualityString));

  return rawRecords.map((r) => {
    const qualities = decodeQualities(r.qualityString, offset, explicitOffset);
    // Normalize stored qualityString to Phred+33 per FastqRead contract
    const normalizedQualStr =
      offset === 33
        ? r.qualityString
        : qualities.map((q) => String.fromCharCode(Math.min(126, q + 33))).join("");
    return {
      id: r.id,
      ...(r.description ? { description: r.description } : {}),
      sequence: r.sequence,
      qualityString: normalizedQualStr,
      qualities,
    };
  });
}

/** Serialize `FastqRead[]` into Phred+33 FASTQ text. */
export function writeFastq(reads: FastqRead[]): string {
  const lines: string[] = [];
  for (const r of reads) {
    const safeId = r.id.replace(/[\r\n]+/g, " ").trim() || "read";
    const safeDesc = r.description?.replace(/[\r\n]+/g, " ").trim();
    const header = safeDesc ? `@${safeId} ${safeDesc}` : `@${safeId}`;
    const qStr =
      r.qualities && r.qualities.length === r.sequence.length
        ? r.qualities
            .map((q) => String.fromCharCode(Math.min(126, Math.max(33, Math.round(q) + 33))))
            .join("")
        : r.qualityString;
    lines.push(header, r.sequence.toUpperCase(), "+", qStr);
  }
  return lines.join("\n") + "\n";
}
