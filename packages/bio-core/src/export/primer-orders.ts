/**
 * Oligonucleotide / primer ordering export utilities for IDT, Twist Bioscience,
 * and GenScript, including 96-well plate coordinate assignment (A1..H12).
 */

import type { PrimerOrderEntry } from "../types/cloning";

export type PrimerOrderFormat =
  | "idt_bulk_tsv"
  | "idt_bulk_csv"
  | "idt_plate"
  | "twist_csv"
  | "genscript_csv";

export const MAX_STANDARD_OLIGO_BP = 200;
export const MAX_LONG_OLIGO_BP = 300;

export interface PrimerOrderExportOptions {
  /** Include header row (default: true). */
  includeHeader?: boolean;
  /** Default plate name/number prefix for plate layouts (default: "Plate1"). */
  plateNamePrefix?: string;
  /** Zero-pad well column (e.g. "A01" vs "A1", default: false -> "A1..H12"). */
  zeroPadWell?: boolean;
  /** Fill wells by row ("A1, A2, ..., A12, B1") or by column ("A1, B1, ..., H1, A2") (default: "row"). */
  plateFillOrder?: "row" | "column";
  /** Optional array populated with non-fatal synthesis warnings (e.g. >200 bp / >300 bp oligos). */
  warnings?: string[];
  /** Optional callback invoked for each synthesis warning. */
  onWarning?: (warning: string) => void;
}

/** Collect synthesis-length warnings for primer order entries (>200 bp / >300 bp). */
export function validatePrimerOrderEntries(
  entries: readonly PrimerOrderEntry[],
): string[] {
  const warnings: string[] = [];
  for (const e of entries) {
    const seqLen = e.sequence.replace(/\s+/g, "").length;
    const len = seqLen > 0 ? seqLen : e.length;
    if (len > MAX_LONG_OLIGO_BP) {
      warnings.push(
        `Oligo "${e.name}" is ${len} bp (> ${MAX_LONG_OLIGO_BP} bp), exceeding standard/Ultramer oligo synthesis limits; order as a dsDNA gene fragment (gBlock/eBlock/Twist fragment) instead.`,
      );
    } else if (len > MAX_STANDARD_OLIGO_BP) {
      warnings.push(
        `Oligo "${e.name}" is ${len} bp (> ${MAX_STANDARD_OLIGO_BP} bp), exceeding standard 200 nt oligo limits (may require oPool or dsDNA fragment ordering).`,
      );
    }
  }
  return warnings;
}

const WELL_ROWS = ["A", "B", "C", "D", "E", "F", "G", "H"] as const;

const FORMULA_TRIGGER_RE = /^[\t\r]|^["'\s]*[=+\-@]/;

function neutralizeSpreadsheetFormula(str: string): string {
  if (
    FORMULA_TRIGGER_RE.test(str) &&
    !/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(str)
  ) {
    return `'${str}`;
  }
  return str;
}

function escapeCsvCell(value: string | number | undefined): string {
  if (value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const safe = neutralizeSpreadsheetFormula(value);
  if (safe.includes(",") || safe.includes('"') || safe.includes("\n") || safe.includes("\r")) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function escapeTsvCell(value: string | number | undefined): string {
  if (value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  const safe = neutralizeSpreadsheetFormula(value);
  return safe.replace(/[\t\r\n]+/g, " ");
}

function formatCsvFixedNumber(value: number | undefined, decimals = 1): string {
  if (value === undefined || !Number.isFinite(value)) return "";
  return value.toFixed(decimals);
}

/**
 * Compute the 96-well coordinate for a 0-based index (e.g. 0 -> { plateNumber: 1, wellPosition: "A1" }).
 */
export function indexToWellCoordinate(
  index: number,
  options: { zeroPadWell?: boolean; plateFillOrder?: "row" | "column" } = {},
): { plateNumber: number; wellPosition: string } {
  const safeIndex = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0;
  const plateNumber = Math.floor(safeIndex / 96) + 1;
  const withinPlate = safeIndex % 96;

  let rowIdx: number;
  let colNum: number;
  if (options.plateFillOrder === "column") {
    colNum = Math.floor(withinPlate / 8) + 1;
    rowIdx = withinPlate % 8;
  } else {
    rowIdx = Math.floor(withinPlate / 12);
    colNum = (withinPlate % 12) + 1;
  }

  const colStr = options.zeroPadWell ? String(colNum).padStart(2, "0") : String(colNum);
  return {
    plateNumber,
    wellPosition: `${WELL_ROWS[rowIdx]}${colStr}`,
  };
}

function normalizeWellKey(plateNumber: number, wellPosition: string): string {
  const m = /^([A-H])0*(\d{1,2})$/i.exec(wellPosition.trim());
  const normWell = m ? `${m[1].toUpperCase()}${Number(m[2])}` : wellPosition.trim().toUpperCase();
  return `${plateNumber}:${normWell}`;
}

/**
 * Assign 96-well plate coordinates (`A1..H12`, incrementing `plateNumber` every 96 oligos)
 * to any primer entries that do not already carry well positions (or unconditionally when `overwrite` is true).
 * Tracks already-occupied wells to avoid duplicate well collisions.
 */
export function assignWellCoordinates(
  entries: readonly PrimerOrderEntry[],
  options: {
    zeroPadWell?: boolean;
    plateFillOrder?: "row" | "column";
    overwrite?: boolean;
  } = {},
): PrimerOrderEntry[] {
  if (options.overwrite) {
    return entries.map((entry, idx) => {
      const coord = indexToWellCoordinate(idx, options);
      return {
        ...entry,
        wellPosition: coord.wellPosition,
        plateNumber: coord.plateNumber,
      };
    });
  }

  const occupied = new Set<string>();
  for (const entry of entries) {
    if (entry.wellPosition && entry.plateNumber) {
      occupied.add(normalizeWellKey(entry.plateNumber, entry.wellPosition));
    }
  }

  let nextIdx = 0;
  return entries.map((entry) => {
    if (entry.wellPosition && entry.plateNumber) {
      return { ...entry };
    }
    let coord = indexToWellCoordinate(nextIdx++, options);
    while (occupied.has(normalizeWellKey(coord.plateNumber, coord.wellPosition))) {
      coord = indexToWellCoordinate(nextIdx++, options);
    }
    const wellPosition = entry.wellPosition ?? coord.wellPosition;
    const plateNumber = entry.plateNumber ?? coord.plateNumber;
    occupied.add(normalizeWellKey(plateNumber, wellPosition));
    return {
      ...entry,
      wellPosition,
      plateNumber,
    };
  });
}

function mapIdtPurification(p: PrimerOrderEntry["purification"]): string {
  if (p === "STD") return "STD";
  if (p === "PAGE") return "PAGE";
  return "HPLC";
}

function mapGenScriptPurification(p: PrimerOrderEntry["purification"]): string {
  if (p === "STD") return "Desalted";
  if (p === "PAGE") return "PAGE";
  return "HPLC";
}

function mapScaleForVendor(
  scale: PrimerOrderEntry["scale"],
  vendor: "idt" | "twist" | "genscript",
): string {
  if (vendor === "idt") return scale;
  if (vendor === "twist") {
    switch (scale) {
      case "25nm":
        return "25 nmol";
      case "100nm":
        return "100 nmol";
      case "250nm":
        return "250 nmol";
      case "1um":
        return "1 umol";
    }
  }
  switch (scale) {
    case "25nm":
      return "25 nmol";
    case "100nm":
      return "100 nmol";
    case "250nm":
      return "250 nmol";
    case "1um":
      return "1 umol";
  }
}

/**
 * Export primer order entries to commercial vendor bulk-upload formats:
 * - `"idt_bulk_tsv"`: IDT Bulk Input TSV (`Name\tSequence\tScale\tPurification`)
 * - `"idt_bulk_csv"`: IDT Bulk Input CSV (`Name,Sequence,Scale,Purification`)
 * - `"idt_plate"`: IDT 96-Well Plate CSV (`Plate,Well Position,Name,Sequence,Scale,Purification`)
 * - `"twist_csv"`: Twist Bioscience CSV (`Name,Sequence,Length,Scale,Purification,Notes`)
 * - `"genscript_csv"`: GenScript CSV (`Primer Name,Sequence (5'-3'),Length,Scale,Purification,Tm (C),GC%`)
 */
export function exportPrimerOrder(
  entries: readonly PrimerOrderEntry[],
  format: PrimerOrderFormat,
  options: PrimerOrderExportOptions = {},
): string {
  const collectedWarnings = validatePrimerOrderEntries(entries);
  if (collectedWarnings.length > 0) {
    if (options.warnings) {
      options.warnings.push(...collectedWarnings);
    }
    if (options.onWarning) {
      for (const w of collectedWarnings) options.onWarning(w);
    }
  }

  const includeHeader = options.includeHeader ?? true;
  const platePrefix = options.plateNamePrefix ?? "Plate";
  const lines: string[] = [];

  if (format === "idt_bulk_tsv") {
    if (includeHeader) {
      lines.push(["Name", "Sequence", "Scale", "Purification"].join("\t"));
    }
    for (const e of entries) {
      lines.push(
        [
          escapeTsvCell(e.name),
          escapeTsvCell(e.sequence.toUpperCase()),
          escapeTsvCell(mapScaleForVendor(e.scale, "idt")),
          escapeTsvCell(mapIdtPurification(e.purification)),
        ].join("\t"),
      );
    }
    return lines.join("\n");
  }

  if (format === "idt_bulk_csv") {
    if (includeHeader) {
      lines.push("Name,Sequence,Scale,Purification");
    }
    for (const e of entries) {
      lines.push(
        [
          escapeCsvCell(e.name),
          escapeCsvCell(e.sequence.toUpperCase()),
          escapeCsvCell(mapScaleForVendor(e.scale, "idt")),
          escapeCsvCell(mapIdtPurification(e.purification)),
        ].join(","),
      );
    }
    return lines.join("\n");
  }

  if (format === "idt_plate") {
    const plated = assignWellCoordinates(entries, {
      zeroPadWell: options.zeroPadWell ?? false,
      plateFillOrder: options.plateFillOrder ?? "row",
    });
    if (includeHeader) {
      lines.push("Plate,Well Position,Name,Sequence,Scale,Purification");
    }
    for (const e of plated) {
      const plateLabel = `${platePrefix}${e.plateNumber ?? 1}`;
      lines.push(
        [
          escapeCsvCell(plateLabel),
          escapeCsvCell(e.wellPosition ?? "A1"),
          escapeCsvCell(e.name),
          escapeCsvCell(e.sequence.toUpperCase()),
          escapeCsvCell(mapScaleForVendor(e.scale, "idt")),
          escapeCsvCell(mapIdtPurification(e.purification)),
        ].join(","),
      );
    }
    return lines.join("\n");
  }

  if (format === "twist_csv") {
    if (includeHeader) {
      lines.push("Name,Sequence,Length,Scale,Purification,Notes");
    }
    for (const e of entries) {
      lines.push(
        [
          escapeCsvCell(e.name),
          escapeCsvCell(e.sequence.toUpperCase()),
          escapeCsvCell(e.length || e.sequence.length),
          escapeCsvCell(mapScaleForVendor(e.scale, "twist")),
          escapeCsvCell(e.purification),
          escapeCsvCell(e.notes ?? ""),
        ].join(","),
      );
    }
    return lines.join("\n");
  }

  // genscript_csv
  if (includeHeader) {
    lines.push("Primer Name,Sequence (5'-3'),Length,Scale,Purification,Tm (C),GC%");
  }
  for (const e of entries) {
    lines.push(
      [
        escapeCsvCell(e.name),
        escapeCsvCell(e.sequence.toUpperCase()),
        escapeCsvCell(e.length || e.sequence.length),
        escapeCsvCell(mapScaleForVendor(e.scale, "genscript")),
        escapeCsvCell(mapGenScriptPurification(e.purification)),
        formatCsvFixedNumber(e.tm, 1),
        formatCsvFixedNumber(e.gcPercent, 1),
      ].join(","),
    );
  }
  return lines.join("\n");
}
