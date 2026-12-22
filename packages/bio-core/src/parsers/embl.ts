/**
 * Full Read + Write EMBL / ENA flat-file (.embl, .emb, .dat) & UniProt (.uniprot, .swiss) codec.
 */

import type { Construct, MoleculeType, Topology } from "../types/construct";
import {
  formatGenBankLocation,
  isUnquotedInsdcQualifier,
  parseFeatureTableLines,
  VALUELESS_GENBANK_QUALIFIERS,
  wrapInsdcLocation,
  wrapUnquotedInsdcQualifier,
} from "./genbank";
import {
  createBaseConstruct,
  detectMoleculeType,
  fileStem,
  isValidInsdcFeatureKey,
  normalizeFeatureType,
  resolveColor,
  sanitizeInsdcQualifierKey,
  sanitizeSingleLineHeader,
  toText,
} from "./utils";

function parseSingleEmblRecord(
  recordText: string,
  filename?: string
): Construct {
  const lines = recordText.split(/\r\n|\n|\r/);

  let name = fileStem(filename) || "Untitled";
  let topology: Topology = "linear";
  let moleculeType: MoleculeType | undefined;
  let accession = "";
  const secondaryAccessions: string[] = [];
  let seqVersion = "";
  const descParts: string[] = [];
  const featureLines: string[] = [];
  const seqParts: string[] = [];
  let inSeq = false;
  let isUniprot = false;
  let inOldUniprotFt = false;
  let oldUniprotDesc: string[] = [];
  let oldUniprotFtId: string | undefined;

  const flushOldUniprotFt = () => {
    if (!inOldUniprotFt) return;
    const descText = oldUniprotDesc.join(" ").trim();
    if (descText) {
      const escaped = descText.replace(/"/g, '""');
      featureLines.push(`                     /note="${escaped}"`);
    }
    if (oldUniprotFtId) {
      const escapedId = oldUniprotFtId.replace(/"/g, '""');
      featureLines.push(`                     /FTId="${escapedId}"`);
    }
    inOldUniprotFt = false;
    oldUniprotDesc = [];
    oldUniprotFtId = undefined;
  };

  for (const line of lines) {
    if (/^\s*\/\/\s*$/.test(line)) {
      flushOldUniprotFt();
      break;
    }

    if (inSeq) {
      if (line.trim() === "") {
        // Ignore blank lines inside SQ block
        continue;
      }
      if (line.startsWith("     ") || /^\s+[A-Za-z]/.test(line)) {
        seqParts.push(line.replace(/[\d\s]/g, ""));
        continue;
      } else {
        inSeq = false;
      }
    }

    if (/^ID\s{2,}/.test(line)) {
      flushOldUniprotFt();
      const rest = line.replace(/^ID\s{2,}/, "").trim();
      const semiParts = rest.split(";").map((p) => p.trim());
      if (semiParts[0]) {
        name = semiParts[0].split(/\s+/)[0] || name;
      }
      if (semiParts[1]) {
        const svMatch = /^SV\s+(\S+)$/i.exec(semiParts[1]);
        if (svMatch) seqVersion = svMatch[1];
      }
      // Strip construct name (semiParts[0]) before inspecting topology / molecule type
      // so entry names like `circular_rna_test` never trigger false classification.
      // For UniProt ID lines like `ID   GFP_AEQVI   Reviewed;   238 AA.`, strip only the entry name token.
      const idMeta =
        semiParts.length >= 2 &&
        !/\b(?:reviewed|unreviewed|standard)\b/i.test(semiParts[0])
          ? semiParts.slice(1).join("; ")
          : rest.replace(/^\S+\s*;?\s*/, "");
      const lower = idMeta.toLowerCase();

      if (lower.includes("circular")) topology = "circular";
      else if (lower.includes("linear")) topology = "linear";

      if (
        /\baa\./i.test(lower) ||
        /\b\d+\s+aa\b/i.test(lower) ||
        lower.includes("reviewed;") ||
        lower.includes("unreviewed;") ||
        /\bprotein\b/i.test(lower)
      ) {
        moleculeType = "protein";
        if (lower.includes("reviewed;") || lower.includes("unreviewed;")) {
          isUniprot = true;
        }
      } else if (/\bss-?dna\b/i.test(lower)) {
        moleculeType = "ssDNA";
      } else if (/\b(?:[a-z]{1,4}-?)?rna\b/i.test(lower)) {
        moleculeType = "RNA";
      } else if (/\b(?:ds-?)?dna\b|\bbp\b/i.test(lower)) {
        moleculeType = "dsDNA";
      }
      continue;
    }

    if (/^AC\s{2,}/.test(line)) {
      flushOldUniprotFt();
      const accTokens = line
        .replace(/^AC\s{2,}/, "")
        .trim()
        .split(/[;\s]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      for (const acc of accTokens) {
        if (!accession) {
          accession = acc;
        } else if (acc !== accession && !secondaryAccessions.includes(acc)) {
          secondaryAccessions.push(acc);
        }
      }
      continue;
    }

    if (/^SV\s{2,}/.test(line)) {
      flushOldUniprotFt();
      const svVal = line.replace(/^SV\s{2,}/, "").trim();
      const dotIdx = svVal.lastIndexOf(".");
      if (dotIdx !== -1 && svVal.slice(dotIdx + 1)) {
        seqVersion = svVal.slice(dotIdx + 1);
      } else if (svVal && !seqVersion) {
        seqVersion = svVal;
      }
      continue;
    }

    if (/^DE\s{2,}/.test(line)) {
      flushOldUniprotFt();
      const de = line.replace(/^DE\s{2,}/, "").trim();
      if (de.startsWith("RecName:")) isUniprot = true;
      descParts.push(de);
      continue;
    }

    if (/^FT\s{2,}/.test(line)) {
      const headerMatch = /^FT {2,4}([^\s/].*)$/.exec(line);
      if (headerMatch) {
        flushOldUniprotFt();
        const body = headerMatch[1];
        // Detect pre-2019 UniProt FT coordinate columns: e.g. `CHAIN         1    380       Desc.`
        const oldUniprot = /^(\S+)\s+([<>?]?\d+|\?)\s+([<>?]?\d+|\?)(?:\s+(.*))?$/.exec(
          body
        );
        if (oldUniprot) {
          isUniprot = true;
          const ftKey = oldUniprot[1];
          const sTok = oldUniprot[2];
          const eTok = oldUniprot[3];
          const desc = oldUniprot[4]?.trim();
          let loc: string;
          if (sTok === "?" && eTok === "?") {
            loc = "1..1";
          } else if (sTok === "?") {
            loc = `${eTok}..${eTok}`;
          } else if (eTok === "?") {
            loc = `${sTok}..${sTok}`;
          } else {
            loc = sTok === eTok ? sTok : `${sTok}..${eTok}`;
          }
          const keyPad = ftKey.length >= 16 ? `${ftKey} ` : ftKey.padEnd(16);
          featureLines.push(`     ${keyPad}${loc}`);
          inOldUniprotFt = true;
          if (desc) oldUniprotDesc.push(desc);
        } else {
          featureLines.push("     " + body);
        }
      } else {
        const trimmedBody = line.slice(2).trim();
        if (inOldUniprotFt && trimmedBody && !trimmedBody.startsWith("/")) {
          oldUniprotDesc.push(trimmedBody);
        } else if (inOldUniprotFt && trimmedBody.startsWith("/FTId=")) {
          oldUniprotFtId = trimmedBody.slice(6).replace(/\.$/, "").trim();
        } else {
          flushOldUniprotFt();
          if (trimmedBody) {
            featureLines.push("                     " + trimmedBody);
          }
        }
      }
      continue;
    }

    if (/^SQ(?:\s{2,}|\s*$)/.test(line)) {
      flushOldUniprotFt();
      if (/\bAA\b/.test(line)) {
        moleculeType = "protein";
        isUniprot = true;
      }
      inSeq = true;
      continue;
    }
    flushOldUniprotFt();
  }
  flushOldUniprotFt();

  const sequence = seqParts.join("").toUpperCase();
  if (!sequence && featureLines.length === 0) {
    throw new Error("No valid EMBL/UniProt record found");
  }

  const resolvedMol = moleculeType ?? detectMoleculeType(sequence);
  const description = descParts.join("\n").trim() || undefined;

  const construct = createBaseConstruct({
    name,
    description,
    sequence,
    topology,
    moleculeType: resolvedMol,
    sourceFormat: isUniprot ? "uniprot" : "embl",
    tags: isUniprot ? ["uniprot"] : ["embl"],
  });

  if (accession) {
    construct.metadata.inventory = {
      ...(construct.metadata.inventory ?? {}),
      ncbiAccession: accession,
    };
  }
  const emblCustomFields: Record<string, string> = {};
  if (seqVersion) {
    emblCustomFields.embl_sv = seqVersion;
  }
  if (secondaryAccessions.length > 0) {
    emblCustomFields.embl_secondary_accessions = secondaryAccessions.join("; ");
  }
  if (Object.keys(emblCustomFields).length > 0) {
    construct.metadata.customFields = {
      ...(construct.metadata.customFields ?? {}),
      ...emblCustomFields,
    };
  }

  construct.features = parseFeatureTableLines(
    featureLines,
    sequence.length,
    topology === "circular"
  );
  return construct;
}

/** Parse a single- or multi-record EMBL / ENA or UniProt flat-file into `Construct[]`. */
export function parseEmblMulti(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct[] {
  const text = toText(input).replace(/\r\n|\r/g, "\n");
  const rawRecords = text
    .split(/^\s*\/\/\s*$/m)
    .map((r) => r.trim())
    .filter(
      (r) =>
        r.length > 0 &&
        (/^ID\s{2,}/m.test(r) || /^SQ(?:\s{2,}|\s*$)/m.test(r) || /^FT\s{2,}/m.test(r))
    );

  if (rawRecords.length === 0) {
    return [parseSingleEmblRecord(text, filename)];
  }
  return rawRecords.map((rec) => parseSingleEmblRecord(rec, filename));
}

/** Parse an EMBL / ENA or UniProt flat-file into a single `Construct`. */
export function parseEmbl(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct {
  const constructs = parseEmblMulti(input, filename);
  if (constructs.length === 0) {
    throw new Error("No valid EMBL/UniProt record found");
  }
  return constructs[0];
}

function formatEmblQualifier(
  key: string,
  value: string,
  unquoted = false
): string[] {
  const safeKey = sanitizeInsdcQualifierKey(key);
  if (!safeKey || !/[A-Za-z0-9]/.test(safeKey)) return [];
  const prefix = "FT                   ";
  const maxWidth = 58; // 80 - 21 chars prefix
  const normalized = value.replace(/\r\n?/g, "\n");

  if (
    VALUELESS_GENBANK_QUALIFIERS.has(safeKey) &&
    (normalized.trim() === "true" || normalized.trim() === "")
  ) {
    return [`${prefix}/${safeKey}`];
  }

  if (unquoted || isUnquotedInsdcQualifier(safeKey, normalized)) {
    return wrapUnquotedInsdcQualifier(prefix, safeKey, normalized, 80);
  }

  if (safeKey === "translation") {
    const escaped = normalized.replace(/\s+/g, "").replace(/"/g, '""');
    const out: string[] = [];
    let remaining = `/${safeKey}="${escaped}"`;
    while (remaining.length > maxWidth) {
      out.push(prefix + remaining.slice(0, maxWidth));
      remaining = remaining.slice(maxWidth);
    }
    if (remaining.length > 0) {
      out.push(prefix + remaining);
    }
    return out;
  }

  const escaped = normalized.replace(/"/g, '""');
  const rawLines = escaped.split("\n");
  const out: string[] = [];

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx++) {
    const isFirstLogical = lineIdx === 0;
    const isLastLogical = lineIdx === rawLines.length - 1;
    let remaining =
      (isFirstLogical ? `/${safeKey}="` : "") +
      rawLines[lineIdx] +
      (isLastLogical ? '"' : "");

    if (remaining.length === 0) {
      out.push(prefix);
      continue;
    }

    let isFirstWrap = true;
    const minPrefixSplit = isFirstLogical ? safeKey.length + 3 : 1;
    while (remaining.length > maxWidth) {
      const searchStart = isFirstLogical && isFirstWrap ? minPrefixSplit : 1;
      let splitIdx = remaining.lastIndexOf(" ", maxWidth);
      if (splitIdx < searchStart) {
        const nextSpace = remaining.indexOf(" ", Math.max(maxWidth, searchStart));
        if (nextSpace === -1) break;
        splitIdx = nextSpace;
      }
      out.push(prefix + remaining.slice(0, splitIdx));
      remaining = remaining.slice(splitIdx + 1);
      isFirstWrap = false;
    }
    if (remaining.length > 0) {
      out.push(prefix + remaining);
    }
  }
  return out;
}

/** Serialize a canonical `Construct` into an EMBL / ENA flat file. */
export function writeEmbl(construct: Construct): string {
  const lines: string[] = [];
  const cf = construct.metadata.customFields;
  const idName = construct.name.replace(/[^A-Za-z0-9_.-]/g, "_") || "Construct";
  const topo = construct.topology;
  const molClass =
    construct.moleculeType === "protein"
      ? "protein"
      : construct.moleculeType === "RNA"
        ? "other RNA"
        : construct.moleculeType === "ssDNA"
          ? "ss-DNA"
          : "other DNA";
  const unit = construct.moleculeType === "protein" ? "AA" : "BP";
  const accession =
    sanitizeSingleLineHeader(construct.metadata.inventory?.ncbiAccession ?? idName).replace(
      /;/g,
      ""
    ) || idName;
  const sv = sanitizeSingleLineHeader(cf?.embl_sv ?? "1").replace(/;/g, "") || "1";

  lines.push(
    `ID   ${idName}; SV ${sv}; ${topo}; ${molClass}; SYN; UNC; ${construct.sequence.length} ${unit}.`
  );
  lines.push("XX");
  const secAccs = (cf?.embl_secondary_accessions ?? "")
    .split(/[;\s]+/)
    .map((s) => sanitizeSingleLineHeader(s).replace(/;/g, ""))
    .filter((s) => s.length > 0 && s !== accession);
  const allAccs = [accession, ...secAccs];
  let acLine = "AC   ";
  for (const acc of allAccs) {
    const tok = `${acc};`;
    if (acLine.length > 5 && acLine.length + 1 + tok.length > 80) {
      lines.push(acLine);
      acLine = `AC   ${tok}`;
    } else {
      acLine += acLine.length === 5 ? tok : ` ${tok}`;
    }
  }
  lines.push(acLine);
  lines.push("XX");
  const descText = (construct.description ?? construct.name).replace(/\r\n?/g, "\n");
  for (const deLine of descText.split("\n")) {
    lines.push(`DE   ${deLine}`);
  }
  lines.push("XX");
  lines.push("FH   Key             Location/Qualifiers");
  lines.push("FH");

  for (const f of construct.features) {
    const origKey = f.qualifiers?._gb_key?.[0];
    const defaultInsdcKey =
      f.type === "signal_peptide" ? "sig_peptide" : f.type;
    const keyStr =
      origKey && isValidInsdcFeatureKey(origKey) && normalizeFeatureType(origKey) === f.type
        ? origKey
        : defaultInsdcKey;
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
      construct.sequence.length,
      construct.topology,
      segStrands,
      remoteAccs,
      locOperator,
      segPartials
    );
    lines.push(...wrapInsdcLocation(`FT   ${key}`, loc, "FT                   ", 80));
    lines.push(...formatEmblQualifier("label", f.label || f.name));
    if (f.notes) {
      const noteEntries = f.notes
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .filter((n) => n.trim().length > 0);
      for (const noteEntry of noteEntries) {
        lines.push(...formatEmblQualifier("note", noteEntry));
      }
    }
    if (f.color) {
      lines.push(...formatEmblQualifier("color", resolveColor(f.color, f.type)));
    }
    if (f.translationTable) {
      lines.push(
        ...formatEmblQualifier("transl_table", String(f.translationTable), true)
      );
    }
    if (f.qualifiers) {
      for (const [k, vals] of Object.entries(f.qualifiers)) {
        if (
          k.startsWith("_") ||
          k === "label" ||
          k === "note" ||
          k === "color" ||
          k === "transl_table"
        ) {
          continue;
        }
        for (const v of vals) {
          lines.push(...formatEmblQualifier(k, v));
        }
      }
    }
  }

  lines.push("XX");
  const seqLower = construct.sequence.toLowerCase();
  let a = 0;
  let c = 0;
  let g = 0;
  let t = 0;
  let other = 0;
  for (let i = 0; i < seqLower.length; i++) {
    const ch = seqLower[i];
    if (ch === "a") a++;
    else if (ch === "c") c++;
    else if (ch === "g") g++;
    else if (ch === "t" || ch === "u") t++;
    else other++;
  }
  lines.push(
    `SQ   Sequence ${seqLower.length} ${unit}; ${a} A; ${c} C; ${g} G; ${t} T; ${other} other;`
  );

  for (let i = 0; i < seqLower.length; i += 60) {
    const row = seqLower.slice(i, i + 60);
    const chunks: string[] = [];
    for (let j = 0; j < row.length; j += 10) {
      chunks.push(row.slice(j, j + 10));
    }
    const padded = chunks.join(" ").padEnd(65);
    const endPos = Math.min(i + 60, seqLower.length);
    lines.push(`     ${padded} ${String(endPos).padStart(9)}`);
  }
  lines.push("//");

  return lines.join("\n") + "\n";
}

/** Serialize multiple canonical `Construct` objects into a multi-record EMBL / ENA flat file. */
export function writeEmblMulti(constructs: Construct[]): string {
  return constructs.map((c) => writeEmbl(c)).join("");
}
