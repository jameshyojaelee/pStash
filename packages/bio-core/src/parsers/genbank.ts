/**
 * Full Read + Write GenBank (.gb, .gbk, .genbank, .gp) & ApE (.ape) codec.
 *
 * Supports:
 * - Circular & linear LOCUS parsing (modern NCBI, SnapGene, Benchling, ApE, Vector NTI)
 * - Complex locations: `complement(join(...))` origin-wrapping segments, `order(...)`, fuzzy bounds
 * - Multi-line quoted & unquoted qualifiers
 * - `/ApEinfo_fwdcolor` & `/ApEinfo_revcolor` including Tcl/Tk named colors -> `#RRGGBB`
 * - Benchling & Vector NTI (`VNTNAME|`) comment metadata extraction
 */

import type {
  Construct,
  Feature,
  FeatureSegment,
  MoleculeType,
  Strand,
  Topology,
} from "../types/construct";
import {
  createBaseConstruct,
  defaultFeatureColor,
  detectMoleculeType,
  fileStem,
  isValidInsdcFeatureKey,
  makeSlugId,
  normalizeFeatureType,
  normalizeOneBasedRange,
  resolveColor,
  sanitizeInsdcQualifierKey,
  sanitizeSingleLineHeader,
  toText,
} from "./utils";

export interface GenBankWriteOptions {
  /** Include `/ApEinfo_fwdcolor` and `/ApEinfo_revcolor` qualifiers (default: true). */
  apeColors?: boolean;
}

// ============================================================================
// GenBank / EMBL Location Expression Parser (shared with embl.ts!)
// ============================================================================

export interface ParsedLocation {
  segments: FeatureSegment[];
  strand: Strand;
  /** Present only when `join(complement(...),...)` mixes `+1` and `-1` segment strands. */
  segmentStrands?: (1 | -1)[];
  /** Present only when any segment references a remote accession (e.g. `U18269.1:82..128`). */
  segmentAccessions?: (string | undefined)[];
  /** Present only when location uses `order(...)` or `bond(...)` instead of `join(...)`. */
  operator?: "order" | "bond";
  /** Present only when any segment carries `<` and/or `>` partial fuzzy flags. */
  segmentPartials?: string[];
}

function resolveFuzzyBound(token: string, pick: "min" | "max"): string {
  const oneOf = /^([<>]?)one-of\(([^)]+)\)$/i.exec(token);
  if (oneOf) {
    const nums = oneOf[2]
      .split(",")
      .map((part) => {
        const cleanPart = part.includes(":") ? part.slice(part.lastIndexOf(":") + 1) : part;
        return parseInt(cleanPart.replace(/^[<>]/, ""), 10);
      })
      .filter((n) => !Number.isNaN(n));
    if (nums.length === 0) return token;
    const chosen = pick === "min" ? Math.min(...nums) : Math.max(...nums);
    return `${oneOf[1]}${chosen}`;
  }
  // INSDC 3.4.2.1 range-of-positions fuzzy bound: `(a.b)`
  const rangePos = /^([<>]?)\((\d+)\.(\d+)\)$/.exec(token);
  if (rangePos) {
    const a = parseInt(rangePos[2], 10);
    const b = parseInt(rangePos[3], 10);
    const chosen = pick === "min" ? Math.min(a, b) : Math.max(a, b);
    return `${rangePos[1]}${chosen}`;
  }
  return token;
}

/**
 * Parse a GenBank/EMBL location string (e.g. `complement(join(2500..2686,1..120))`)
 * into 0-indexed half-open `FeatureSegment[]` and `Strand`.
 */
export function parseGenBankLocation(
  locationRaw: string,
  seqLen = 0,
  circular = false
): ParsedLocation {
  const loc = locationRaw.replace(/\s+/g, "");
  const segments: FeatureSegment[] = [];
  const segmentStrands: (1 | -1)[] = [];
  const segmentAccessions: (string | undefined)[] = [];
  const segmentPartials: string[] = [];
  let outerOperator: "order" | "bond" | undefined;

  const pushRange = (
    s1Raw: number,
    e1Raw: number,
    currentStrand: 1 | -1,
    remoteAcc?: string,
    leftPartial = "",
    rightPartial = ""
  ) => {
    if (s1Raw <= 0 && e1Raw <= 0) {
      segments.push({ start: 0, end: 0 });
      segmentStrands.push(currentStrand);
      segmentAccessions.push(remoteAcc);
      segmentPartials.push(`${leftPartial}${rightPartial}`);
      return;
    }
    let s1 = s1Raw;
    let e1 = e1Raw;
    if (s1 <= 0) s1 = 1;
    if (e1 <= 0) e1 = 1;
    // Do not clamp remote accession coordinates against the local sequence length
    const effectiveLen = remoteAcc ? 0 : seqLen;
    const effectiveCirc = remoteAcc ? false : circular;
    const pushed = normalizeOneBasedRange(s1, e1, effectiveLen, effectiveCirc);
    for (let i = 0; i < pushed.length; i++) {
      segments.push(pushed[i]);
      segmentStrands.push(currentStrand);
      segmentAccessions.push(remoteAcc);
      if (pushed.length === 1) {
        segmentPartials.push(`${leftPartial}${rightPartial}`);
      } else if (i === 0) {
        segmentPartials.push(leftPartial);
      } else if (i === pushed.length - 1) {
        segmentPartials.push(rightPartial);
      } else {
        segmentPartials.push("");
      }
    }
  };

  function parseExpr(expr: string, currentStrand: 1 | -1): void {
    const lowerExpr = expr.toLowerCase();
    if (lowerExpr.startsWith("complement(") && expr.endsWith(")")) {
      const inner = expr.slice("complement(".length, -1);
      parseExpr(inner, currentStrand === 1 ? -1 : 1);
      return;
    }
    if (
      (lowerExpr.startsWith("join(") ||
        lowerExpr.startsWith("order(") ||
        lowerExpr.startsWith("bond(")) &&
      expr.endsWith(")")
    ) {
      if (!outerOperator) {
        if (lowerExpr.startsWith("order(")) outerOperator = "order";
        else if (lowerExpr.startsWith("bond(")) outerOperator = "bond";
      }
      const openIdx = expr.indexOf("(");
      const inner = expr.slice(openIdx + 1, -1);
      const parts = splitTopLevelCommas(inner);
      const beforeLen = segments.length;
      const allPartsIndividuallyComplemented =
        currentStrand === 1 &&
        parts.length > 1 &&
        parts.every(
          (p) => p.toLowerCase().startsWith("complement(") && p.endsWith(")")
        );
      for (const part of parts) {
        parseExpr(part, currentStrand);
      }
      // INSDC/NCBI `join(complement(high),complement(low))` lists exons in 5'->3'
      // transcriptional order (descending forward coordinates). Reverse collected
      // segments so internal `segments` always follow forward-strand ascending order,
      // matching `extractFeatureSequence`'s `RC(concat)` invariant.
      if (allPartsIndividuallyComplemented && segments.length - beforeLen > 1) {
        const reversed = segments.slice(beforeLen).reverse();
        segments.splice(beforeLen, reversed.length, ...reversed);
        const reversedStrands = segmentStrands.slice(beforeLen).reverse();
        segmentStrands.splice(beforeLen, reversedStrands.length, ...reversedStrands);
        const reversedAccs = segmentAccessions.slice(beforeLen).reverse();
        segmentAccessions.splice(beforeLen, reversedAccs.length, ...reversedAccs);
        const reversedPartials = segmentPartials.slice(beforeLen).reverse();
        segmentPartials.splice(beforeLen, reversedPartials.length, ...reversedPartials);
      }
      return;
    }

    // Range: <100..>200, (100.105)..200, one-of(1888,1901)..2200, -2..492, or remote U18269.1:82..>128
    const dotIdx = expr.indexOf("..");
    if (dotIdx !== -1) {
      const rawLeft = expr.slice(0, dotIdx);
      const rawRight = expr.slice(dotIdx + 2);
      const leftColon = rawLeft.lastIndexOf(":");
      const rightColon = rawRight.lastIndexOf(":");
      const remoteAcc =
        leftColon !== -1
          ? rawLeft.slice(0, leftColon)
          : rightColon !== -1
            ? rawRight.slice(0, rightColon)
            : undefined;
      const leftClean = leftColon !== -1 ? rawLeft.slice(leftColon + 1) : rawLeft;
      const rightClean = rightColon !== -1 ? rawRight.slice(rightColon + 1) : rawRight;
      const leftResolved = resolveFuzzyBound(leftClean, "min");
      const rightResolved = resolveFuzzyBound(rightClean, "max");
      const leftMatch = /^([<>]?)(-?\d+)$/.exec(leftResolved);
      const rightMatch = /^([<>]?)(-?\d+)$/.exec(rightResolved);
      if (leftMatch && rightMatch) {
        const leftPartial = leftMatch[1] === "<" ? "<" : "";
        const rightPartial = rightMatch[1] === ">" ? ">" : "";
        const s1 = parseInt(leftMatch[2], 10);
        const e1 = parseInt(rightMatch[2], 10);
        pushRange(s1, e1, currentStrand, remoteAcc, leftPartial, rightPartial);
        return;
      }
    }

    // Capture remote accession prefix if present (e.g. J00194.1:100)
    const colonIdx = expr.lastIndexOf(":");
    const remoteAcc = colonIdx !== -1 ? expr.slice(0, colonIdx) : undefined;
    const clean = colonIdx !== -1 ? expr.slice(colonIdx + 1) : expr;

    // INSDC 3.4.2.1 uncertain single-base range: `a.b` (e.g. `102.110`)
    const singleDotMatch = /^(\d+)\.(\d+)$/.exec(clean);
    if (singleDotMatch) {
      const s1 = parseInt(singleDotMatch[1], 10);
      const e1 = parseInt(singleDotMatch[2], 10);
      pushRange(Math.min(s1, e1), Math.max(s1, e1), currentStrand, remoteAcc);
      return;
    }

    // Between bases: 42^43
    const caretMatch = /^(-?\d+)\^(-?\d+)$/.exec(clean);
    if (caretMatch) {
      const rawPos = Math.max(0, parseInt(caretMatch[1], 10));
      const pos = !remoteAcc && seqLen > 0 ? Math.min(rawPos, seqLen) : rawPos;
      segments.push({ start: pos, end: pos });
      segmentStrands.push(currentStrand);
      segmentAccessions.push(remoteAcc);
      segmentPartials.push("");
      return;
    }

    // Single base or standalone one-of(a,b) / (a.b): 42 or <1 or -2
    const singleResolved = resolveFuzzyBound(clean, "min");
    const singleMatch = /^([<>]?)(-?\d+)$/.exec(singleResolved);
    if (singleMatch) {
      const p1 = parseInt(singleMatch[2], 10);
      if (p1 <= 0) {
        segments.push({ start: 0, end: 0 });
      } else {
        const rawStart = Math.max(0, p1 - 1);
        const rawEnd = Math.max(0, p1);
        const start = !remoteAcc && seqLen > 0 ? Math.min(rawStart, seqLen) : rawStart;
        const end = !remoteAcc && seqLen > 0 ? Math.min(rawEnd, seqLen) : rawEnd;
        segments.push({ start: Math.min(start, end), end });
      }
      segmentStrands.push(currentStrand);
      segmentAccessions.push(remoteAcc);
      segmentPartials.push(singleMatch[1] || "");
    }
  }

  parseExpr(loc, 1);

  if (segments.length === 0) {
    return {
      segments: [{ start: 0, end: 0 }],
      strand: 1,
    };
  }

  const hasPlus = segmentStrands.includes(1);
  const hasMinus = segmentStrands.includes(-1);
  let strand: Strand = 1;
  let mixedStrands: (1 | -1)[] | undefined;

  if (!hasPlus && hasMinus) {
    strand = -1;
  } else if (hasPlus && hasMinus) {
    let plusBp = 0;
    let minusBp = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const bp =
        circular && seqLen > 0 && seg.start > seg.end && seg.end > 0
          ? seqLen - seg.start + seg.end
          : Math.max(0, seg.end - seg.start);
      if (segmentStrands[i] === -1) minusBp += bp;
      else plusBp += bp;
    }
    strand = minusBp > plusBp ? -1 : plusBp > minusBp ? 1 : segmentStrands[0];
    mixedStrands = segmentStrands;
  }

  const hasRemoteAcc = segmentAccessions.some((a) => Boolean(a));
  const hasPartials = segmentPartials.some((p) => p.length > 0);
  return {
    segments,
    strand,
    ...(mixedStrands ? { segmentStrands: mixedStrands } : {}),
    ...(hasRemoteAcc ? { segmentAccessions } : {}),
    ...(outerOperator ? { operator: outerOperator } : {}),
    ...(hasPartials ? { segmentPartials } : {}),
  };
}

function splitTopLevelCommas(str: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts.filter((p) => p.length > 0);
}

/** Format 0-indexed half-open segments + strand into a GenBank/EMBL location string. */
export function formatGenBankLocation(
  segments: FeatureSegment[],
  strand: Strand,
  seqLen = 0,
  topology: Topology = "linear",
  segmentStrands?: (1 | -1)[],
  segmentAccessions?: (string | undefined)[],
  locOperator?: "join" | "order" | "bond",
  segmentPartials?: string[]
): string {
  const validSegs = segments.length > 0 ? segments : [{ start: 0, end: 0 }];
  const useMixedStrands =
    segmentStrands &&
    segmentStrands.length === validSegs.length &&
    segmentStrands.includes(1) &&
    segmentStrands.includes(-1);
  const hasRemoteAccs =
    segmentAccessions !== undefined &&
    segmentAccessions.length === validSegs.length;
  const hasPartials =
    segmentPartials !== undefined &&
    segmentPartials.length === validSegs.length;
  const formattedSegs: string[] = [];

  for (let idx = 0; idx < validSegs.length; idx++) {
    const seg = validSegs[idx];
    const partial = hasPartials ? (segmentPartials![idx] ?? "") : "";
    const leftP = partial.includes("<") ? "<" : "";
    const rightP = partial.includes(">") ? ">" : "";
    const remotePrefix =
      hasRemoteAccs && segmentAccessions![idx]
        ? `${segmentAccessions![idx]}:`
        : "";
    const wrapPart = (locText: string): string => {
      const withAcc = `${remotePrefix}${locText}`;
      return useMixedStrands && segmentStrands![idx] === -1
        ? `complement(${withAcc})`
        : withAcc;
    };

    if (seg.start > seg.end) {
      // Explicit circular origin-wrapping segment (e.g. { start: 25, end: 5 } on circular seqLen=30)
      if (topology === "circular" && seqLen > 0) {
        const start1 = seg.start + 1;
        if (start1 <= seqLen) {
          formattedSegs.push(
            wrapPart(start1 === seqLen ? `${leftP}${seqLen}` : `${leftP}${start1}..${seqLen}`)
          );
        }
        if (seg.end > 0) {
          formattedSegs.push(wrapPart(seg.end === 1 ? `${rightP}1` : `1..${rightP}${seg.end}`));
        }
      } else {
        formattedSegs.push(wrapPart(`${leftP}${seg.start + 1}..${rightP}${seg.end}`));
      }
      continue;
    }

    if (seg.start === seg.end) {
      // Caret inter-base site: { start: p, end: p } represents `p^p+1` (between 1-based p and p+1)
      const p = seg.start;
      if (p > 0) {
        if (topology === "circular" && seqLen > 0 && p >= seqLen) {
          formattedSegs.push(wrapPart(`${seqLen}^1`));
        } else {
          formattedSegs.push(wrapPart(`${p}^${p + 1}`));
        }
      } else if (topology === "circular" && seqLen > 0) {
        formattedSegs.push(wrapPart(`${seqLen}^1`));
      } else {
        formattedSegs.push(wrapPart("1^2"));
      }
      continue;
    }

    const start1 = seg.start + 1;
    const end1 = seg.end;
    if (start1 === end1) {
      const singleP = leftP || rightP;
      formattedSegs.push(wrapPart(`${singleP}${start1}`));
    } else {
      formattedSegs.push(wrapPart(`${leftP}${start1}..${rightP}${end1}`));
    }
  }

  const op = locOperator === "order" || locOperator === "bond" ? locOperator : "join";
  const base =
    formattedSegs.length === 1
      ? op === "bond"
        ? `bond(${formattedSegs[0]})`
        : formattedSegs[0]
      : `${op}(${formattedSegs.join(",")})`;

  if (useMixedStrands) {
    return base;
  }
  return strand === -1 ? `complement(${base})` : base;
}

// ============================================================================
// GenBank Feature Table Parser
// ============================================================================

export function parseFeatureTableLines(
  featureLines: string[],
  seqLen: number,
  circular = false
): Feature[] {
  const features: Feature[] = [];
  let currentKey = "";
  let currentLoc = "";
  let rawQualLines: string[] = [];

  const flushFeature = () => {
    if (!currentKey) return;
    const qualifiers: Record<string, string[]> = {};

    // Reassemble qualifiers (each starts with `/`)
    let qKey = "";
    let qVal = "";
    let qHasExplicitValue = false;
    let inQuotes = false;

    const flushQual = () => {
      if (!qKey) return;
      let val = qVal.trim();
      if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
        val = val.slice(1, -1).replace(/""/g, '"');
      }
      if (!qualifiers[qKey]) qualifiers[qKey] = [];
      qualifiers[qKey].push(qHasExplicitValue ? val : "true");
      qKey = "";
      qVal = "";
      qHasExplicitValue = false;
      inQuotes = false;
    };

    for (const line of rawQualLines) {
      const trimmed = line.trim();
      if (!inQuotes && trimmed.startsWith("/")) {
        flushQual();
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx === -1) {
          qKey = trimmed.slice(1).trim();
          qVal = "true";
          qHasExplicitValue = false;
        } else {
          qKey = trimmed.slice(1, eqIdx).trim();
          qVal = trimmed.slice(eqIdx + 1);
          qHasExplicitValue = true;
          if (qVal.startsWith('"')) {
            // Count unescaped quotes
            const withoutEscaped = qVal.slice(1).replace(/""/g, "");
            inQuotes = !withoutEscaped.includes('"');
          }
        }
      } else if (qKey) {
        // Continuation line: preserve split `""` pairs and wrapped unquoted parenthesized qualifiers (e.g. `/transl_except=(...,\n aa:Sec)`)
        const isSplitQuotePair =
          qKey !== "translation" &&
          qVal.startsWith('"') &&
          qVal.length > 1 &&
          qVal.endsWith('"') &&
          trimmed.startsWith('"');
        const isUnquotedParen = !qVal.startsWith('"') && qVal.startsWith("(");
        const sep =
          qKey === "translation" || isSplitQuotePair || isUnquotedParen ? "" : " ";
        qVal += sep + trimmed;
        if (qVal.startsWith('"')) {
          const withoutEscaped = qVal.slice(1).replace(/""/g, "");
          inQuotes = !withoutEscaped.includes('"');
        }
      }
    }
    flushQual();

    const parsedLoc = parseGenBankLocation(currentLoc, seqLen, circular);
    if (parsedLoc.segmentStrands) {
      qualifiers._gb_segment_strands = parsedLoc.segmentStrands.map(String);
    }
    if (parsedLoc.segmentAccessions) {
      qualifiers._gb_remote_accessions = parsedLoc.segmentAccessions.map((a) => a ?? "");
    }
    if (parsedLoc.operator) {
      qualifiers._gb_loc_op = [parsedLoc.operator];
    }
    if (parsedLoc.segmentPartials) {
      qualifiers._gb_segment_partials = parsedLoc.segmentPartials;
    }
    let type = normalizeFeatureType(currentKey);
    if (currentKey.toLowerCase() === "repeat_region") {
      const hintText = [
        qualifiers.label?.[0],
        qualifiers.note?.join(" "),
        qualifiers.rpt_type?.join(" "),
        qualifiers.standard_name?.[0],
      ]
        .filter(Boolean)
        .join(" ");
      if (/\bltr\b|long[\s_-]+terminal[\s_-]+repeat/i.test(hintText)) {
        type = "LTR";
      }
    }
    // Preserve exact original INSDC/GenPept feature key whenever normalization maps to a different canonical type
    if (currentKey !== type && isValidInsdcFeatureKey(currentKey)) {
      qualifiers._gb_key = [currentKey];
    }

    const cleanLabel = qualifiers.label?.[0]?.trim() || undefined;
    const cleanApeLabel = qualifiers.ApEinfo_label?.[0]?.trim() || undefined;
    const name =
      cleanLabel ||
      cleanApeLabel ||
      qualifiers.gene?.[0]?.trim() ||
      qualifiers.product?.[0]?.trim() ||
      qualifiers.standard_name?.[0]?.trim() ||
      qualifiers.note?.[0]?.trim().slice(0, 48).trim() ||
      currentKey;

    const label = cleanLabel || cleanApeLabel;
    const nonEmptyNotes = qualifiers.note?.filter((n) => n.trim().length > 0);
    const notes = nonEmptyNotes && nonEmptyNotes.length > 0 ? nonEmptyNotes.join("\n") : undefined;
    const translTable = qualifiers.transl_table?.[0]
      ? parseInt(qualifiers.transl_table[0], 10)
      : undefined;

    // Color priority: ApEinfo_fwdcolor / ApEinfo_revcolor (matching strand) -> /color -> /vntifkey -> semantic default
    const rawColor =
      parsedLoc.strand === -1
        ? qualifiers.ApEinfo_revcolor?.[0] ??
          qualifiers.ApEinfo_fwdcolor?.[0] ??
          qualifiers.color?.[0]
        : qualifiers.ApEinfo_fwdcolor?.[0] ??
          qualifiers.ApEinfo_revcolor?.[0] ??
          qualifiers.color?.[0];

    const color = rawColor
      ? resolveColor(rawColor, type)
      : defaultFeatureColor(type);

    features.push({
      id: makeSlugId("gb-feat", name, features.length),
      name,
      type,
      segments: parsedLoc.segments,
      strand: parsedLoc.strand,
      color,
      ...(notes ? { notes } : {}),
      ...(label && label !== name ? { label } : {}),
      ...(translTable && !Number.isNaN(translTable) ? { translationTable: translTable } : {}),
      ...(Object.keys(qualifiers).length > 0 ? { qualifiers } : {}),
    });

    currentKey = "";
    currentLoc = "";
    rawQualLines = [];
  };

  const TOP_LEVEL_GENBANK_KEYWORDS = new Set([
    "LOCUS",
    "DEFINITION",
    "ACCESSION",
    "FEATURES",
    "ORIGIN",
    "CONTIG",
  ]);

  const looksLikeGenBankLocationStart = (loc: string): boolean =>
    /^(?:complement\s*\(|join\s*\(|order\s*\(|bond\s*\(|one-of\s*\(|[<>]?\d|[<>]?\(\d|-\d|[A-Za-z0-9_]+(?:\.\d+)?:\s*[<>]?\d)/i.test(
      loc.trim()
    );

  for (const line of featureLines) {
    // New feature header: standard 5 spaces, tolerant of 2..8 leading spaces in malformed/hand-edited GenBank files
    const featHeaderMatch = /^ {2,8}([A-Za-z0-9_-][A-Za-z0-9_'-]*)\s+(.+)$/.exec(line);
    if (
      featHeaderMatch &&
      !featHeaderMatch[1].startsWith("/") &&
      !TOP_LEVEL_GENBANK_KEYWORDS.has(featHeaderMatch[1].toUpperCase()) &&
      looksLikeGenBankLocationStart(featHeaderMatch[2])
    ) {
      flushFeature();
      currentKey = featHeaderMatch[1];
      currentLoc = featHeaderMatch[2].trim();
      continue;
    }

    // Continuation of location or qualifier (typically 21 spaces, tolerant of 6+ spaces)
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (rawQualLines.length === 0 && !trimmed.startsWith("/")) {
      currentLoc += trimmed;
    } else {
      rawQualLines.push(trimmed);
    }
  }
  flushFeature();

  return features;
}

// ============================================================================
// Single & Multi-Record GenBank / ApE Parser
// ============================================================================

function parseSingleGenBankRecord(
  recordText: string,
  filename?: string
): Construct {
  const lines = recordText.split(/\r\n|\n|\r/);
  let name = fileStem(filename) || "Untitled";
  let topology: Topology = "linear";
  let moleculeType: MoleculeType | undefined;
  let description = "";
  let accession = "";
  let version = "";
  const keywordsLines: string[] = [];
  const sourceLines: string[] = [];
  const organismLines: string[] = [];
  const referenceLines: string[] = [];
  const comments: string[] = [];
  const contigLines: string[] = [];
  const featureLines: string[] = [];
  const seqParts: string[] = [];
  const tags: string[] = [];
  let declaredLength = 0;

  let section:
    | "header"
    | "definition"
    | "keywords"
    | "source"
    | "organism"
    | "reference"
    | "comment"
    | "contig"
    | "features"
    | "origin" = "header";

  for (const line of lines) {
    // Once inside ORIGIN, exit on `//` or a new concatenated `LOCUS` record without `//`;
    // never let unindented uppercase sequence lines switch sections.
    if (section === "origin") {
      if (/^\s*\/\/\s*$/.test(line) || /^\s*LOCUS\b/i.test(line)) break;
      const cleanedChunk = line.replace(/[\d\s]/g, "").replace(/[^A-Za-z*-]/g, "");
      if (cleanedChunk.length > 0) {
        seqParts.push(cleanedChunk);
      }
      continue;
    }

    // Outside ORIGIN: only column-0 or lightly-indented (`0..4` spaces) `//` ends the record,
    // so 12-space COMMENT/REFERENCE continuations and 21-space FEATURES continuations containing `//` never truncate it.
    if (/^ {0,4}\/\/\s*$/.test(line)) {
      break;
    }

    if (/^\s*LOCUS\b/i.test(line)) {
      section = "header";
      const afterLocus = line.replace(/^\s*LOCUS\b\s*/i, "").trim();
      const lenUnitMatch = /(?:^|\s+)(\d+)\s+(bp|aa|nt|rc)\b/i.exec(afterLocus);
      let locusMetaTail = afterLocus;
      if (lenUnitMatch) {
        declaredLength = parseInt(lenUnitMatch[1], 10);
        const rawNamePart = afterLocus.slice(0, lenUnitMatch.index).trim();
        if (rawNamePart && rawNamePart.toLowerCase() !== "exported") {
          name = rawNamePart;
        }
        locusMetaTail = afterLocus.slice(lenUnitMatch.index);
      } else {
        const tokens = afterLocus.split(/\s+/).filter(Boolean);
        const firstTok = tokens[0];
        if (
          firstTok &&
          !/^\d+$/.test(firstTok) &&
          !/^(?:exported|dna|rna|ss-?dna|ds-?dna|ms-?dna|protein|prt|circular|linear|bp|aa)$/i.test(
            firstTok
          )
        ) {
          name = firstTok;
          locusMetaTail = afterLocus.slice(firstTok.length);
        }
      }
      const lowerRest = locusMetaTail.toLowerCase();
      if (/\bcircular\b/.test(lowerRest)) {
        topology = "circular";
      } else if (/\blinear\b/.test(lowerRest)) {
        topology = "linear";
      }
      if (/\b\d+\s+aa\b/i.test(locusMetaTail) || /\bprotein\b|\bprt\b/i.test(lowerRest)) {
        moleculeType = "protein";
      } else if (/\bss-?dna\b/i.test(lowerRest)) {
        moleculeType = "ssDNA";
      } else if (/\b(?:[a-z]{1,4}-?)?rna\b/i.test(lowerRest)) {
        moleculeType = "RNA";
      } else if (/\b(?:ds-?)?dna\b/i.test(lowerRest)) {
        moleculeType = "dsDNA";
      }
      continue;
    }

    if (/^DEFINITION\b/i.test(line)) {
      section = "definition";
      description = line.slice(10).trim();
      continue;
    }

    if (/^ACCESSION\b/i.test(line)) {
      section = "header";
      accession = line.slice(9).trim().split(/\s+/)[0] ?? "";
      continue;
    }

    if (/^VERSION\b/i.test(line)) {
      section = "header";
      version = line.slice(7).trim();
      continue;
    }

    if (/^KEYWORDS\b/i.test(line)) {
      section = "keywords";
      keywordsLines.push(line.slice(8).trim());
      continue;
    }

    if (/^SOURCE\b/i.test(line)) {
      section = "source";
      sourceLines.push(line.slice(6).trim());
      continue;
    }

    if (/^\s{1,4}ORGANISM\b/i.test(line)) {
      section = "organism";
      organismLines.push(line.replace(/^\s*ORGANISM\s*/i, "").trim());
      continue;
    }

    if (/^REFERENCE\b/i.test(line)) {
      section = "reference";
      referenceLines.push(line);
      continue;
    }

    if (/^COMMENT\b/i.test(line)) {
      section = "comment";
      comments.push(line.slice(7).trim());
      continue;
    }

    if (/^CONTIG\b/i.test(line)) {
      section = "contig";
      contigLines.push(line.slice(6).trim());
      continue;
    }

    if (/^\s*FEATURES\b/i.test(line) && !/^\s{6,}FEATURES\b/i.test(line)) {
      section = "features";
      continue;
    }

    if (/^\s*ORIGIN\b/i.test(line) && !/^\s{6,}ORIGIN\b/i.test(line)) {
      section = "origin";
      continue;
    }

    if (/^[A-Z]{2,}\s/.test(line) && !line.startsWith(" ")) {
      section = "header";
      continue;
    }

    if (section === "definition" && line.startsWith(" ")) {
      description += " " + line.trim();
    } else if (section === "keywords" && line.startsWith(" ")) {
      keywordsLines.push(line.trim());
    } else if (section === "source" && line.startsWith(" ")) {
      sourceLines.push(line.trim());
    } else if (section === "organism" && line.startsWith(" ")) {
      organismLines.push(line.trim());
    } else if (section === "reference" && line.startsWith(" ")) {
      referenceLines.push(line);
    } else if (section === "comment" && line.startsWith(" ")) {
      comments.push(line.trim());
    } else if (section === "contig" && line.startsWith(" ")) {
      contigLines.push(line.trim());
    } else if (section === "features") {
      featureLines.push(line);
    }
  }

  const sequence = seqParts.join("").toUpperCase();
  const resolvedMolecule = moleculeType ?? detectMoleculeType(sequence);

  // Extract Vector NTI VNTNAME| or Benchling metadata from comments
  const commentBlock = comments.join("\n");
  const vntName = /VNTNAME\|([^|\r\n]+)/.exec(commentBlock);
  if (vntName && vntName[1].trim()) {
    name = vntName[1].trim();
  }
  const benchlingId = /\b(seq_[A-Za-z0-9]+)\b/.exec(commentBlock);
  if (benchlingId) {
    tags.push(`benchling:${benchlingId[1]}`);
  }
  if (recordText.includes("/ApEinfo_")) {
    tags.push("ape");
  }

  const cleanDesc =
    description && description !== "." ? description.replace(/\.$/, "") : undefined;

  const construct = createBaseConstruct({
    name,
    description: cleanDesc,
    sequence,
    topology,
    moleculeType: resolvedMolecule,
    sourceFormat: "genbank",
    tags,
  });

  if (accession && accession !== "." && accession !== name) {
    construct.metadata.inventory = {
      ...(construct.metadata.inventory ?? {}),
      ncbiAccession: accession,
    };
  }

  // Preserve GenBank header metadata for lossless roundtrip
  const customFields: Record<string, string> = {};
  if (version && version !== ".") {
    customFields.gb_version = version;
  }
  const keywordsStr = keywordsLines.join("\n").trim();
  if (keywordsStr && keywordsStr !== ".") {
    customFields.gb_keywords = keywordsStr;
  }
  const sourceStr = sourceLines.join("\n").trim();
  if (sourceStr) {
    customFields.gb_source = sourceStr;
  }
  const organismStr = organismLines.join("\n").trim();
  if (organismStr) {
    customFields.gb_organism = organismStr;
  }
  if (referenceLines.length > 0) {
    customFields.gb_references = referenceLines.join("\n");
  }
  if (comments.length > 0) {
    customFields.gb_comments = commentBlock;
  }
  const contigStr = contigLines.join("").trim();
  if (contigStr) {
    customFields.gb_contig = contigStr;
    if (sequence.length === 0 && declaredLength > 0) {
      customFields.gb_declared_length = String(declaredLength);
    }
  }
  if (Object.keys(customFields).length > 0) {
    construct.metadata.customFields = customFields;
  }

  construct.features = parseFeatureTableLines(
    featureLines,
    sequence.length || declaredLength,
    topology === "circular"
  );
  return construct;
}

function splitGenBankRecords(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/);
  const records: string[] = [];
  let current: string[] = [];
  let seenLocusInCurrent = false;
  let inFeatures = false;
  let inOrigin = false;

  for (const line of lines) {
    // A new top-level LOCUS line starts a new record even if the preceding record omitted `//`
    if (/^ {0,4}LOCUS\b/i.test(line)) {
      if (seenLocusInCurrent && current.length > 0) {
        records.push(current.join("\n"));
        current = [];
      }
      seenLocusInCurrent = true;
      inFeatures = false;
      inOrigin = false;
      current.push(line);
      continue;
    }

    if (inOrigin) {
      if (/^\s*\/\/\s*$/.test(line)) {
        records.push(current.join("\n"));
        current = [];
        seenLocusInCurrent = false;
        inFeatures = false;
        inOrigin = false;
        continue;
      }
      current.push(line);
      continue;
    }

    if (/^ {0,4}\/\/\s*$/.test(line)) {
      if (current.length > 0) {
        records.push(current.join("\n"));
        current = [];
      }
      seenLocusInCurrent = false;
      inFeatures = false;
      inOrigin = false;
      continue;
    }

    if (/^\s*FEATURES\b/i.test(line) && !/^\s{6,}FEATURES\b/i.test(line)) {
      inFeatures = true;
    } else if (/^\s*ORIGIN\b/i.test(line) && !/^\s{6,}ORIGIN\b/i.test(line)) {
      inFeatures = false;
      inOrigin = true;
    } else if (/^[A-Za-z]{2,}\s/.test(line) && !line.startsWith(" ")) {
      inFeatures = false;
    }

    current.push(line);
  }

  if (current.length > 0) {
    records.push(current.join("\n"));
  }

  return records
    .map((r) => r.trim())
    .filter((r) => r.length > 0 && /^\s*LOCUS\b/im.test(r));
}

/** Parse a GenBank or ApE text/buffer into a single `Construct`. */
export function parseGenBank(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct {
  const constructs = parseGenBankMulti(input, filename);
  if (constructs.length === 0) {
    throw new Error("No valid GenBank record found");
  }
  return constructs[0];
}

/** Parse a single- or multi-record GenBank / ApE file into `Construct[]`. */
export function parseGenBankMulti(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct[] {
  const text = toText(input).replace(/\r\n|\r/g, "\n");
  const rawRecords = splitGenBankRecords(text);

  if (rawRecords.length === 0 && /^\s*LOCUS\b/im.test(text)) {
    return [parseSingleGenBankRecord(text, filename)];
  }
  return rawRecords.map((rec) => parseSingleGenBankRecord(rec, filename));
}

// ============================================================================
// GenBank / ApE Writer
// ============================================================================

function formatGenBankDate(iso?: string): string {
  const months = [
    "JAN", "FEB", "MAR", "APR", "MAY", "JUN",
    "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
  ];
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return "01-JAN-2026";
  const day = String(d.getUTCDate()).padStart(2, "0");
  const mon = months[d.getUTCMonth()];
  const yr = d.getUTCFullYear();
  return `${day}-${mon}-${yr}`;
}

export const VALUELESS_GENBANK_QUALIFIERS = new Set([
  "pseudo",
  "partial",
  "ribosomal_slippage",
  "trans_splicing",
  "focus",
  "proviral",
  "macronuclear",
  "rearranged",
  "transgenic",
  "environmental_sample",
  "germline",
  "virion",
  "citation",
]);

/** Return true if an INSDC qualifier key+value should be emitted without surrounding quotes. */
export function isUnquotedInsdcQualifier(safeKey: string, value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  switch (safeKey) {
    case "transl_table":
      return /^\d+$/.test(trimmed);
    case "codon_start":
      return /^[123]$/.test(trimmed);
    case "transl_except":
    case "anticodon":
      return trimmed.startsWith("(") && trimmed.endsWith(")");
    case "citation":
      return /^\[\d+\]$/.test(trimmed);
    case "rpt_type":
      return /^[a-z][a-z0-9_]*$/i.test(trimmed);
    default:
      return false;
  }
}

/** Wrap a GenBank/EMBL location or CONTIG expression at commas to stay within maxCols (80). */
export function wrapInsdcLocation(
  prefix: string,
  loc: string,
  contIndent: string,
  maxCols = 80
): string[] {
  if (prefix.length + loc.length <= maxCols) {
    return [`${prefix}${loc}`];
  }
  const out: string[] = [];
  let currentPrefix = prefix;
  let remaining = loc;
  while (currentPrefix.length + remaining.length > maxCols) {
    const budget = maxCols - currentPrefix.length;
    // Prefer breaking right after a comma within budget
    let commaIdx = remaining.lastIndexOf(",", Math.max(0, budget - 1));
    if (commaIdx <= 0) {
      // No comma within budget: look for the next comma to avoid splitting numbers/identifiers
      commaIdx = remaining.indexOf(",");
      if (commaIdx === -1) break;
    }
    out.push(currentPrefix + remaining.slice(0, commaIdx + 1));
    remaining = remaining.slice(commaIdx + 1);
    currentPrefix = contIndent;
  }
  if (remaining.length > 0) {
    out.push(currentPrefix + remaining);
  }
  return out;
}

/** Wrap an unquoted INSDC qualifier (e.g. `/anticodon=(pos:...,aa:...)`) at commas within maxCols. */
export function wrapUnquotedInsdcQualifier(
  indent: string,
  safeKey: string,
  value: string,
  maxCols = 80
): string[] {
  const cleanVal = value.replace(/\r?\n+/g, "").trim();
  const full = `/${safeKey}=${cleanVal}`;
  if (indent.length + full.length <= maxCols) {
    return [`${indent}${full}`];
  }
  const maxWidth = maxCols - indent.length;
  const out: string[] = [];
  let remaining = full;
  const minPrefixSplit = safeKey.length + 2; // after `/key=`
  let isFirst = true;
  while (remaining.length > maxWidth) {
    const startSearch = isFirst ? minPrefixSplit : 1;
    let commaIdx = remaining.lastIndexOf(",", maxWidth - 1);
    if (commaIdx < startSearch) {
      commaIdx = remaining.indexOf(",", startSearch);
      if (commaIdx === -1) break;
    }
    out.push(indent + remaining.slice(0, commaIdx + 1));
    remaining = remaining.slice(commaIdx + 1);
    isFirst = false;
  }
  if (remaining.length > 0) {
    out.push(indent + remaining);
  }
  return out;
}

function wrapGenBankQualifier(key: string, value: string): string[] {
  const safeKey = sanitizeInsdcQualifierKey(key);
  if (!safeKey || !/[A-Za-z0-9]/.test(safeKey)) return [];
  const normalized = value.replace(/\r\n?/g, "\n");
  const maxWidth = 58; // 80 - 21 spaces indent
  const out: string[] = [];
  const indent = " ".repeat(21);

  if (
    VALUELESS_GENBANK_QUALIFIERS.has(safeKey) &&
    (normalized.trim() === "true" || normalized.trim() === "")
  ) {
    return [`${indent}/${safeKey}`];
  }

  if (isUnquotedInsdcQualifier(safeKey, normalized)) {
    return wrapUnquotedInsdcQualifier(indent, safeKey, normalized, 80);
  }

  if (safeKey === "translation") {
    // Translation qualifiers are rejoined without spaces on parse, so fixed-width wrapping is lossless
    const escaped = normalized.replace(/\s+/g, "").replace(/"/g, '""');
    let remaining = `/${safeKey}="${escaped}"`;
    while (remaining.length > maxWidth) {
      out.push(indent + remaining.slice(0, maxWidth));
      remaining = remaining.slice(maxWidth);
    }
    if (remaining.length > 0) {
      out.push(indent + remaining);
    }
    return out;
  }

  // Split embedded newlines first and indent EVERY continuation line with 21 spaces
  // so re-parsing never triggers header switches or `//` record breaks.
  const escaped = normalized.replace(/"/g, '""');
  const rawLines = escaped.split("\n");

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const isFirstLogical = lineIdx === 0;
    const isLastLogical = lineIdx === rawLines.length - 1;
    let remaining =
      (isFirstLogical ? `/${safeKey}="` : "") +
      rawLines[lineIdx] +
      (isLastLogical ? '"' : "");

    if (remaining.length === 0) {
      out.push(indent);
      continue;
    }

    let isFirstWrap = true;
    const minPrefixSplit = isFirstLogical ? safeKey.length + 3 : 1; // after `/key="`
    while (remaining.length > maxWidth) {
      const searchStart = isFirstLogical && isFirstWrap ? minPrefixSplit : 1;
      let splitIdx = remaining.lastIndexOf(" ", maxWidth);
      if (splitIdx < searchStart) {
        // No space within maxWidth: look for the next space after maxWidth so unbreakable tokens stay intact
        const nextSpace = remaining.indexOf(" ", Math.max(maxWidth, searchStart));
        if (nextSpace === -1) {
          break;
        }
        splitIdx = nextSpace;
      }
      out.push(indent + remaining.slice(0, splitIdx));
      remaining = remaining.slice(splitIdx + 1);
      isFirstWrap = false;
    }
    if (remaining.length > 0) {
      out.push(indent + remaining);
    }
  }
  return out;
}

function emitIndentedHeaderField(
  lines: string[],
  prefix: string,
  value: string,
  contIndent = "            ",
  maxCols = 80
): void {
  const parts = value.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < parts.length; i++) {
    let currentPrefix = i === 0 ? prefix : contIndent;
    let remaining = parts[i];
    if (remaining.length === 0) {
      lines.push(currentPrefix.trimEnd());
      continue;
    }
    while (currentPrefix.length + remaining.length > maxCols) {
      const budget = maxCols - currentPrefix.length;
      let splitIdx = remaining.lastIndexOf(" ", budget);
      if (splitIdx <= 0) {
        splitIdx = remaining.indexOf(" ", Math.max(1, budget));
        if (splitIdx === -1) break;
      }
      lines.push(`${currentPrefix}${remaining.slice(0, splitIdx)}`);
      remaining = remaining.slice(splitIdx + 1);
      currentPrefix = contIndent;
    }
    lines.push(`${currentPrefix}${remaining}`);
  }
}

/**
 * Serialize a canonical `Construct` to a standards-compliant GenBank / ApE flat file.
 */
export function writeGenBank(
  construct: Construct,
  options: GenBankWriteOptions = {}
): string {
  const includeApeColors = options.apeColors ?? true;
  const lines: string[] = [];
  const cf = construct.metadata.customFields;

  const locusName = construct.name
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9_.-]/g, "")
    .slice(0, 24) || "Construct";
  const unit = construct.moleculeType === "protein" ? "aa" : "bp";
  const molStr =
    construct.moleculeType === "protein"
      ? "PRT"
      : construct.moleculeType === "RNA"
        ? "RNA"
        : construct.moleculeType === "ssDNA"
          ? "ss-DNA"
          : "ds-DNA";
  const topoStr = construct.topology === "circular" ? "circular" : "linear";
  const dateStr = formatGenBankDate(construct.metadata.updatedAt);

  const declaredLenNum =
    construct.sequence.length === 0 && cf?.gb_contig && cf?.gb_declared_length
      ? parseInt(cf.gb_declared_length, 10)
      : 0;
  const locusLength =
    construct.sequence.length > 0
      ? construct.sequence.length
      : Number.isFinite(declaredLenNum) && declaredLenNum > 0
        ? declaredLenNum
        : 0;

  lines.push(
    `LOCUS       ${locusName.padEnd(16)} ${String(locusLength).padStart(11)} ${unit}    ${molStr.padEnd(7)} ${topoStr.padEnd(8)} SYN ${dateStr}`
  );
  const defText = construct.description
    ? construct.description.endsWith(".")
      ? construct.description
      : `${construct.description}.`
    : ".";
  emitIndentedHeaderField(lines, "DEFINITION  ", defText);
  const accessionHeader = sanitizeSingleLineHeader(
    construct.metadata.inventory?.ncbiAccession ?? locusName
  ) || locusName;
  const versionHeader = sanitizeSingleLineHeader(
    cf?.gb_version || accessionHeader
  ) || accessionHeader;
  lines.push(`ACCESSION   ${accessionHeader}`);
  lines.push(`VERSION     ${versionHeader}`);
  emitIndentedHeaderField(lines, "KEYWORDS    ", cf?.gb_keywords || ".");
  emitIndentedHeaderField(lines, "SOURCE      ", cf?.gb_source || "synthetic construct");
  if (cf?.gb_organism) {
    emitIndentedHeaderField(lines, "  ORGANISM  ", cf.gb_organism);
  } else {
    lines.push("  ORGANISM  synthetic construct");
    lines.push("            .");
  }

  if (cf?.gb_references) {
    const refLines = cf.gb_references.replace(/\r\n?/g, "\n").split("\n");
    for (const rl of refLines) {
      if (rl.startsWith("REFERENCE") || rl.startsWith(" ")) {
        lines.push(rl);
      } else {
        lines.push(`            ${rl}`);
      }
    }
  }

  if (cf?.gb_comments) {
    const commentLines = cf.gb_comments.replace(/\r\n?/g, "\n").split("\n");
    for (let i = 0; i < commentLines.length; i++) {
      const cl = commentLines[i];
      if (cl.startsWith("COMMENT")) {
        lines.push(cl);
      } else if (i === 0) {
        lines.push(`COMMENT     ${cl}`);
      } else {
        lines.push(`            ${cl}`);
      }
    }
  }

  lines.push("FEATURES             Location/Qualifiers");

  for (const f of construct.features) {
    const origKey = f.qualifiers?._gb_key?.[0];
    const defaultInsdcKey =
      f.type === "signal_peptide" ? "sig_peptide" : f.type;
    const keyStr =
      origKey && isValidInsdcFeatureKey(origKey) && normalizeFeatureType(origKey) === f.type
        ? origKey
        : defaultInsdcKey;
    // Never truncate 16-18 char keys like `recombination_site`; widen separator when >= 16 chars.
    const key = keyStr.length >= 16 ? `${keyStr} ` : keyStr.padEnd(16);
    const rawSegStrands = f.qualifiers?._gb_segment_strands;
    const segStrands =
      rawSegStrands &&
      rawSegStrands.length === f.segments.length &&
      rawSegStrands.every((s) => s === "1" || s === "-1")
        ? rawSegStrands.map((s) => (s === "-1" ? -1 : 1) as 1 | -1)
        : undefined;
    const rawRemoteAccs = f.qualifiers?._gb_remote_accessions;
    const remoteAccs =
      rawRemoteAccs && rawRemoteAccs.length === f.segments.length
        ? rawRemoteAccs.map((a) => a || undefined)
        : undefined;
    const rawOp = f.qualifiers?._gb_loc_op?.[0];
    const locOperator =
      rawOp === "order" || rawOp === "bond" ? rawOp : undefined;
    const rawPartials = f.qualifiers?._gb_segment_partials;
    const segPartials =
      rawPartials && rawPartials.length === f.segments.length
        ? rawPartials
        : undefined;
    const loc = formatGenBankLocation(
      f.segments,
      f.strand,
      locusLength,
      construct.topology,
      segStrands,
      remoteAccs,
      locOperator,
      segPartials
    );
    lines.push(...wrapInsdcLocation(`     ${key}`, loc, " ".repeat(21), 80));

    const emitted = new Set<string>(["_gb_key"]);
    const labelValue = f.label || f.name;
    lines.push(...wrapGenBankQualifier("label", labelValue));
    emitted.add("label");

    if (f.notes !== undefined) {
      emitted.add("note");
      if (f.notes.length > 0) {
        const noteEntries = f.notes
          .replace(/\r\n?/g, "\n")
          .split("\n")
          .filter((n) => n.trim().length > 0);
        for (const noteEntry of noteEntries) {
          lines.push(...wrapGenBankQualifier("note", noteEntry));
        }
      }
    }
    if (f.translationTable) {
      lines.push(
        ...wrapGenBankQualifier("transl_table", String(f.translationTable))
      );
      emitted.add("transl_table");
    }

    if (includeApeColors && f.color) {
      const hex = resolveColor(f.color, f.type);
      lines.push(...wrapGenBankQualifier("ApEinfo_fwdcolor", hex));
      lines.push(...wrapGenBankQualifier("ApEinfo_revcolor", hex));
      emitted.add("ApEinfo_fwdcolor");
      emitted.add("ApEinfo_revcolor");
    } else if (!includeApeColors) {
      // Suppress stale ApEinfo color qualifiers when apeColors is explicitly disabled
      emitted.add("ApEinfo_fwdcolor");
      emitted.add("ApEinfo_revcolor");
    }

    if (f.color && f.qualifiers?.color?.[0]) {
      const currentHex = resolveColor(f.color, f.type);
      const qualHex = resolveColor(f.qualifiers.color[0], f.type);
      if (currentHex !== qualHex) {
        emitted.add("color");
      }
    }

    if (f.qualifiers) {
      for (const [k, vals] of Object.entries(f.qualifiers)) {
        if (k.startsWith("_") || emitted.has(k)) continue;
        for (const v of vals) {
          lines.push(...wrapGenBankQualifier(k, v));
        }
      }
    }
  }

  // Emit construct.primers as `primer_bind` features when not already represented
  for (const p of construct.primers) {
    const alreadyPresent = construct.features.some((f) => {
      if (f.type !== "primer_bind") return false;
      const sameCoords =
        f.strand === p.strand &&
        f.segments.length === 1 &&
        f.segments[0].start === p.start &&
        f.segments[0].end === p.end;
      const sameName =
        f.strand === p.strand &&
        (f.name.toLowerCase() === p.name.toLowerCase() ||
          f.label?.toLowerCase() === p.name.toLowerCase());
      return sameCoords || sameName;
    });
    if (alreadyPresent) continue;

    const loc = formatGenBankLocation(
      [{ start: p.start, end: p.end }],
      p.strand,
      construct.sequence.length,
      construct.topology
    );
    lines.push(`     ${"primer_bind".padEnd(16)}${loc}`);
    lines.push(...wrapGenBankQualifier("label", p.name));
    if (p.notes) {
      lines.push(...wrapGenBankQualifier("note", p.notes));
    }
    if (p.sequence) {
      lines.push(...wrapGenBankQualifier("primer_seq", p.sequence));
    }
    if (includeApeColors && p.color) {
      const hex = resolveColor(p.color, "primer_bind");
      lines.push(...wrapGenBankQualifier("ApEinfo_fwdcolor", hex));
      lines.push(...wrapGenBankQualifier("ApEinfo_revcolor", hex));
    }
  }

  if (construct.sequence.length === 0 && cf?.gb_contig) {
    lines.push(
      ...wrapInsdcLocation(
        "CONTIG      ",
        cf.gb_contig.replace(/\s+/g, ""),
        "            ",
        80
      )
    );
  } else {
    lines.push("ORIGIN");
    const seqLower = construct.sequence.toLowerCase();
    for (let i = 0; i < seqLower.length; i += 60) {
      const idxStr = String(i + 1).padStart(9);
      const chunks: string[] = [];
      for (let j = i; j < Math.min(i + 60, seqLower.length); j += 10) {
        chunks.push(seqLower.slice(j, j + 10));
      }
      lines.push(`${idxStr} ${chunks.join(" ")}`);
    }
  }
  lines.push("//");

  return lines.join("\n") + "\n";
}

/**
 * Serialize multiple canonical `Construct` objects to a multi-record GenBank / ApE flat file.
 */
export function writeGenBankMulti(
  constructs: Construct[],
  options: GenBankWriteOptions = {}
): string {
  return constructs.map((c) => writeGenBank(c, options)).join("");
}
