/**
 * Third-party & legacy molecular biology format readers:
 * - DNA Strider / SerialCloner (.xdna)
 * - Vector NTI (.ma4, .pa4)
 * - Geneious Prime (.geneious ZIP+XML)
 * - SBOL 2 / SBOL 3 RDF/XML (.sbol, .xml)
 * - GCG Wisconsin (.gcg)
 * - Clustal Multiple Sequence Alignment (.aln, .clustal)
 * - Raw plain-text sequence (.txt, .seq)
 */

import type { MsaResult } from "../types/alignment";
import type {
  Construct,
  Feature,
  FeatureSegment,
  MoleculeType,
  Primer,
  Strand,
  Topology,
} from "../types/construct";
import { extractFeatureSequence } from "../sequence/translation";
import { parseGenBankMulti } from "./genbank";
import {
  createBaseConstruct,
  decodeLatin1,
  defaultFeatureColor,
  detectMoleculeType,
  fileStem,
  makeSlugId,
  normalizeFeatureType,
  normalizeOneBasedRange,
  resolveColor,
  toText,
  toUint8Array,
  unescapeXml,
} from "./utils";
import { isZipBytes, readZipEntries } from "./zip";

// ============================================================================
// 1. DNA Strider / SerialCloner (.xdna)
// ============================================================================

/**
 * Parse a DNA Strider / SerialCloner `.xdna` binary file.
 * Header layout (112 bytes big-endian):
 *   [0] version (0)
 *   [1] seqType (1=DNA, 2=DegDNA, 3=RNA, 4=Protein)
 *   [2] topology (0=linear, 1=circular)
 *   [28..31] u32be seqLen
 *   [32..35] u32be negLen
 *   [96..99] u32be commentLen
 * Followed by `seqLen` ASCII bytes, `commentLen` ASCII bytes, and optional
 * SerialCloner feature table starting with `0xFF`.
 */
export function parseXdna(
  input: Uint8Array | ArrayBuffer,
  filename?: string
): Construct {
  const bytes = toUint8Array(input);
  if (bytes.length < 112) {
    throw new Error("Invalid .xdna file: header shorter than 112 bytes");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seqTypeCode = bytes[1];
  const topoCode = bytes[2];
  const seqLen = view.getUint32(28, false);
  const commentLen = view.getUint32(96, false);

  if (112 + seqLen > bytes.length) {
    throw new Error(
      `Invalid .xdna file: declared sequence length (${seqLen}) exceeds file size`
    );
  }

  const moleculeType: MoleculeType =
    seqTypeCode === 4 ? "protein" : seqTypeCode === 3 ? "RNA" : "dsDNA";
  const topology: Topology = topoCode === 1 ? "circular" : "linear";

  const sequence = decodeLatin1(bytes, 112, 112 + seqLen)
    .replace(/\s+/g, "")
    .toUpperCase();

  let pos = 112 + seqLen;
  let description: string | undefined;
  if (commentLen > 0 && pos + commentLen <= bytes.length) {
    const rawComment = toText(bytes.subarray(pos, pos + commentLen)).trim();
    if (rawComment) description = rawComment;
    pos += commentLen;
  }

  const features: Feature[] = [];
  if (pos < bytes.length) {
    const readPascalStr = (): string => {
      if (pos >= bytes.length) return "";
      const len = bytes[pos++];
      if (pos + len > bytes.length) {
        pos = bytes.length;
        return "";
      }
      const s = toText(bytes.subarray(pos, pos + len));
      pos += len;
      return s;
    };

    const looksLikeOverhangAt = (off: number): boolean => {
      if (off >= bytes.length) return false;
      const len1 = bytes[off];
      if (len1 === 0 || len1 > 8 || off + 1 + len1 >= bytes.length) return false;
      const s1 = decodeLatin1(bytes, off + 1, off + 1 + len1);
      if (!/^-?\d+$/.test(s1)) return false;
      const ohBytes1 = Math.abs(parseInt(s1, 10));
      const off2 = off + 1 + len1 + ohBytes1;
      if (off2 >= bytes.length) return false;
      const len2 = bytes[off2];
      if (len2 === 0 || len2 > 8 || off2 + 1 + len2 >= bytes.length) return false;
      const s2 = decodeLatin1(bytes, off2 + 1, off2 + 1 + len2);
      return /^-?\d+$/.test(s2);
    };

    const isLegacySyntheticMarker =
      bytes[pos] === 0xff && bytes[111] !== 0xff && !looksLikeOverhangAt(pos + 1);

    if (isLegacySyntheticMarker) {
      // Legacy synthetic SerialCloner marker: [0xff][version: u8][count: u8]... (1-byte strand)
      pos++; // skip 0xFF
      if (pos + 2 <= bytes.length) {
        pos++; // skip version byte
        const count = bytes[pos++];
        for (let i = 0; i < count && pos < bytes.length; i++) {
          const name = readPascalStr();
          const desc = readPascalStr();
          const rawType = readPascalStr();
          const startStr = readPascalStr();
          const endStr = readPascalStr();
          const strandByte = pos < bytes.length ? bytes[pos++] : 1;
          const colorStr = readPascalStr();

          const s1 = parseInt(startStr, 10);
          const e1 = parseInt(endStr, 10);
          if (Number.isNaN(s1) || Number.isNaN(e1)) break;

          const type = normalizeFeatureType(rawType);
          const strand: Strand = strandByte === 0 || strandByte === 2 ? -1 : 1;
          const segments = normalizeOneBasedRange(
            s1,
            e1,
            sequence.length,
            topology === "circular"
          );
          features.push({
            id: makeSlugId("xdna-feat", name || `feat-${i}`, i),
            name: name || `Feature_${i + 1}`,
            type,
            segments,
            strand,
            color: colorStr ? resolveColor(colorStr, type) : defaultFeatureColor(type),
            ...(desc ? { notes: desc.replace(/\r\n?/g, "\n") } : {}),
          });
        }
      }
    } else {
      // Standard XDNA / SerialCloner binary overhang + feature table:
      // [overhangFlag: u8][pStr 5'-oh (+ ohBytes)][pStr 3'-oh (+ ohBytes)][numFeatures: u8]
      pos++; // skip overhangFlag byte
      const skipOverhang = () => {
        const lenStr = readPascalStr();
        const ohLen = parseInt(lenStr, 10);
        if (!Number.isNaN(ohLen) && ohLen !== 0) {
          pos = Math.min(bytes.length, pos + Math.abs(ohLen));
        }
      };
      skipOverhang();
      skipOverhang();

      if (pos < bytes.length) {
        const count = bytes[pos++];
        for (let i = 0; i < count && pos < bytes.length; i++) {
          const name = readPascalStr();
          const desc = readPascalStr();
          const rawType = readPascalStr();
          const startStr = readPascalStr();
          const endStr = readPascalStr();
          if (pos + 4 > bytes.length) break;
          const strandByte = bytes[pos];
          pos += 4; // consume all 4 per-feature flag bytes (strand, display, unk, arrow)
          const colorStr = readPascalStr();

          let s1 = parseInt(startStr, 10);
          let e1 = parseInt(endStr, 10);
          if (Number.isNaN(s1) || Number.isNaN(e1)) break;

          const type = normalizeFeatureType(rawType);
          const strand: Strand = strandByte === 0 || strandByte === 2 ? -1 : 1;
          if (strand === -1) {
            [s1, e1] = [e1, s1];
          }
          const segments = normalizeOneBasedRange(
            s1,
            e1,
            sequence.length,
            topology === "circular"
          );
          const cleanDesc = desc ? desc.replace(/\r\n?/g, "\n").trim() : undefined;
          features.push({
            id: makeSlugId("xdna-feat", name || `feat-${i}`, i),
            name: name || `Feature_${i + 1}`,
            type,
            segments,
            strand,
            color: colorStr ? resolveColor(colorStr, type) : defaultFeatureColor(type),
            ...(cleanDesc ? { notes: cleanDesc } : {}),
          });
        }
      }
    }
  }

  const construct = createBaseConstruct({
    name: fileStem(filename) || "Strider Construct",
    description,
    sequence,
    topology,
    moleculeType,
    tags: ["xdna"],
  });
  construct.features = features;
  return construct;
}

// ============================================================================
// 2. Vector NTI (.ma4 / .pa4)
// ============================================================================

const VNTI_KEY_COLORS: Record<string, string> = {
  "1": "#F59E0B", // promoter
  "4": "#6366F1", // CDS
  "21": "#64748B", // misc_feature
  "30": "#F59E0B", // promoter
  "33": "#A855F7", // rep_origin
  "43": "#F43F5E", // terminator
};

function applyVectorNtiPostProcessing(construct: Construct): Construct {
  if (!construct.metadata.tags.includes("vector-nti")) {
    construct.metadata.tags.push("vector-nti");
  }
  // Apply Vector NTI vntifkey colors where no explicit color was set
  for (const f of construct.features) {
    const vntKey = f.qualifiers?.vntifkey?.[0]?.trim();
    if (vntKey && VNTI_KEY_COLORS[vntKey] && !f.qualifiers?.ApEinfo_fwdcolor) {
      f.color = VNTI_KEY_COLORS[vntKey];
    }
  }
  return construct;
}

/**
 * Parse single- or multi-record Vector NTI text `.ma4` / `.pa4` archives
 * (both GenBank-derived multi-record files and standalone `VNTNAME|` format).
 */
export function parseVectorNtiMulti(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct[] {
  const bytes = toUint8Array(input);
  // Reject binary Microsoft OLE2/Compound File Binary (.ma4 database) instead of scraping ASCII noise
  if (
    bytes.length >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  ) {
    throw new Error(
      `Binary OLE2 Vector NTI file "${filename ?? "input.ma4"}" is a proprietary database format; export as GenBank (.gb) from Vector NTI first.`
    );
  }
  const text = toText(bytes);

  // Standard Vector NTI text .ma4/.pa4 is GenBank-formatted with VNTNAME| or Vector NTI comments
  if (/^LOCUS\s+/m.test(text)) {
    const constructs = parseGenBankMulti(text, filename);
    if (constructs.length > 0) {
      return constructs.map((c) => applyVectorNtiPostProcessing(c));
    }
  }

  // Fallback: standalone VNTNAME| key-value + sequence section
  const nameMatch = /VNTNAME\|([^|\r\n]+)/.exec(text);
  const descMatch = /VNTDESC\|([^|\r\n]+)/.exec(text);
  const circular = /circular/i.test(text);
  const seqMatch = /(?:ORIGIN|SEQUENCE)\s*([\s\S]*?)(?:\/\/|$)/i.exec(text);
  const rawSeq = seqMatch
    ? seqMatch[1].replace(/[^A-Za-z*]/g, "").toUpperCase()
    : text
        .split(/\r\n|\n|\r/)
        .filter((l) => !l.includes("|"))
        .join("")
        .replace(/[^A-Za-z*]/g, "")
        .toUpperCase();

  return [
    createBaseConstruct({
      name: nameMatch?.[1]?.trim() || fileStem(filename) || "VectorNTI Construct",
      description: descMatch?.[1]?.trim(),
      sequence: rawSeq,
      topology: circular ? "circular" : "linear",
      moleculeType: detectMoleculeType(rawSeq),
      tags: ["vector-nti"],
    }),
  ];
}

/**
 * Parse Vector NTI text `.ma4` / `.pa4` archives (both GenBank-derived and VNTNAME| format).
 */
export function parseVectorNti(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct {
  return parseVectorNtiMulti(input, filename)[0];
}

// ============================================================================
// 3. Geneious Prime (.geneious ZIP + XML)
// ============================================================================

export interface GeneiousParsedDocument {
  folder: string;
  sourceEntry: string;
  construct: Construct;
  isOligoDocument: boolean;
}

function xmlTagValue(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m = re.exec(xml);
  return m ? unescapeXml(m[1]).trim() : undefined;
}

function xmlAllBlocks(xml: string, tag: string): string[] {
  const results: string[] = [];
  const openRe = new RegExp(`<${tag}(?:\\s[^>]*)?>`, "gi");
  const closeStr = `</${tag}>`;
  let pos = 0;
  while (pos < xml.length) {
    openRe.lastIndex = pos;
    const m = openRe.exec(xml);
    if (!m) break;
    const startBody = m.index + m[0].length;
    // Handle nested tags of same name
    let depth = 1;
    let cursor = startBody;
    const tokRe = new RegExp(`<(\\/?)${tag}(?:\\s[^>]*)?>`, "gi");
    tokRe.lastIndex = cursor;
    let endBody = -1;
    let nextPos = xml.length;
    let tok: RegExpExecArray | null;
    while ((tok = tokRe.exec(xml)) !== null) {
      if (tok[1] === "/") {
        depth--;
        if (depth === 0) {
          endBody = tok.index;
          nextPos = tok.index + tok[0].length;
          break;
        }
      } else {
        depth++;
      }
    }
    if (endBody === -1) {
      const idx = xml.indexOf(closeStr, startBody);
      if (idx === -1) break;
      endBody = idx;
      nextPos = idx + closeStr.length;
    }
    results.push(xml.slice(startBody, endBody));
    pos = nextPos;
  }
  return results;
}

function findXmlTagEnd(xml: string, startIdx: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = startIdx; i < xml.length; i++) {
    const ch = xml[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function extractRootElementBody(xml: string): string {
  let pos = 0;
  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) return xml;
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      pos = end === -1 ? xml.length : end + 3;
      continue;
    }
    if (xml[lt + 1] === "?" || xml[lt + 1] === "!") {
      const end = xml.indexOf(">", lt + 2);
      pos = end === -1 ? xml.length : end + 1;
      continue;
    }
    const nameMatch = /^<([A-Za-z_][\w:.-]*)/.exec(xml.slice(lt));
    if (!nameMatch) {
      pos = lt + 1;
      continue;
    }
    const rootTag = nameMatch[1];
    const openEnd = findXmlTagEnd(xml, lt + 1 + rootTag.length);
    if (openEnd === -1) return xml;
    if (xml.slice(lt, openEnd).trimEnd().endsWith("/")) return "";
    const closeIdx = xml.lastIndexOf(`</${rootTag}>`);
    return closeIdx > openEnd ? xml.slice(openEnd + 1, closeIdx) : xml.slice(openEnd + 1);
  }
  return xml;
}

function extractDirectChildTagValue(rootBody: string, targetTag: string): string | undefined {
  const targetLower = targetTag.toLowerCase();
  let pos = 0;
  while (pos < rootBody.length) {
    const lt = rootBody.indexOf("<", pos);
    if (lt === -1) return undefined;
    if (rootBody.startsWith("<!--", lt)) {
      const end = rootBody.indexOf("-->", lt + 4);
      pos = end === -1 ? rootBody.length : end + 3;
      continue;
    }
    if (rootBody.startsWith("<![CDATA[", lt)) {
      const end = rootBody.indexOf("]]>", lt + 9);
      pos = end === -1 ? rootBody.length : end + 3;
      continue;
    }
    if (rootBody[lt + 1] === "?" || rootBody[lt + 1] === "/") {
      const end = findXmlTagEnd(rootBody, lt + 2);
      pos = end === -1 ? rootBody.length : end + 1;
      continue;
    }
    const nameMatch = /^<([A-Za-z_][\w:.-]*)/.exec(rootBody.slice(lt));
    if (!nameMatch) {
      pos = lt + 1;
      continue;
    }
    const tag = nameMatch[1];
    const openEnd = findXmlTagEnd(rootBody, lt + 1 + tag.length);
    if (openEnd === -1) return undefined;
    const header = rootBody.slice(lt + 1 + tag.length, openEnd);
    const selfClosing = header.trimEnd().endsWith("/");
    if (selfClosing) {
      if (tag.toLowerCase() === targetLower) return "";
      pos = openEnd + 1;
      continue;
    }
    // Skip to matching closing tag for `tag`
    let depth = 1;
    let scan = openEnd + 1;
    let closeStart = rootBody.length;
    let afterClose = rootBody.length;
    const tagLower = tag.toLowerCase();
    while (scan < rootBody.length) {
      const innerLt = rootBody.indexOf("<", scan);
      if (innerLt === -1) break;
      if (rootBody.startsWith("<!--", innerLt)) {
        const end = rootBody.indexOf("-->", innerLt + 4);
        scan = end === -1 ? rootBody.length : end + 3;
        continue;
      }
      if (rootBody.startsWith("<![CDATA[", innerLt)) {
        const end = rootBody.indexOf("]]>", innerLt + 9);
        scan = end === -1 ? rootBody.length : end + 3;
        continue;
      }
      const isClose = rootBody[innerLt + 1] === "/";
      const m = /^<\/?([A-Za-z_][\w:.-]*)/.exec(rootBody.slice(innerLt));
      if (!m) {
        scan = innerLt + 1;
        continue;
      }
      const tokEnd = findXmlTagEnd(rootBody, innerLt + (isClose ? 2 : 1) + m[1].length);
      if (tokEnd === -1) break;
      if (m[1].toLowerCase() === tagLower) {
        const tokSelfClose =
          !isClose && rootBody.slice(innerLt + 1 + m[1].length, tokEnd).trimEnd().endsWith("/");
        if (isClose) {
          depth--;
          if (depth === 0) {
            closeStart = innerLt;
            afterClose = tokEnd + 1;
            break;
          }
        } else if (!tokSelfClose) {
          depth++;
        }
      }
      scan = tokEnd + 1;
    }
    if (tagLower === targetLower) {
      return unescapeXml(rootBody.slice(openEnd + 1, closeStart)).trim();
    }
    pos = afterClose;
  }
  return undefined;
}

function parseGeneiousXmlDocument(
  xml: string,
  entryPath: string
): GeneiousParsedDocument | null {
  let rootBody = extractRootElementBody(xml);
  // Real Geneious Prime exports wrap `<geneiousDocument>` inside `<geneious version="...">`
  const innerDoc = extractDirectChildTagValue(rootBody, "geneiousDocument");
  if (innerDoc !== undefined) {
    rootBody = innerDoc;
  }

  const seqRaw =
    extractDirectChildTagValue(rootBody, "charSequence") ??
    xmlTagValue(rootBody, "charSequence") ??
    xmlTagValue(xml, "charSequence");
  if (!seqRaw) return null;

  const sequence = seqRaw.replace(/\s+/g, "").toUpperCase();
  const hiddenFields = xmlTagValue(rootBody, "hiddenFields") ?? "";
  const name =
    extractDirectChildTagValue(rootBody, "name") ||
    xmlTagValue(hiddenFields, "override_cache_name") ||
    fileStem(entryPath) ||
    "Geneious Construct";
  const description =
    extractDirectChildTagValue(rootBody, "description") ||
    xmlTagValue(hiddenFields, "override_description");
  const isCircularStr =
    extractDirectChildTagValue(rootBody, "isCircular") ??
    xmlTagValue(rootBody, "isCircular");
  const fieldsTopology = xmlTagValue(rootBody, "topology")?.toLowerCase();
  const topology: Topology =
    isCircularStr?.toLowerCase() === "true" || fieldsTopology === "circular"
      ? "circular"
      : "linear";

  const isOligoDocument =
    /OligoSequenceDocument|OligoDocument/i.test(xml.slice(0, 1024)) &&
    topology === "linear" &&
    sequence.length <= 200;

  const folderParts = entryPath.split("/").filter(Boolean);
  folderParts.pop(); // remove filename
  const folder = folderParts.join("/");

  const construct = createBaseConstruct({
    name,
    description: description || undefined,
    sequence,
    topology,
    moleculeType: detectMoleculeType(sequence),
    tags: ["geneious", ...(folder ? [`folder:${folder}`] : [])],
  });

  const features: Feature[] = [];
  const primers: Primer[] = [];

  const annContainer = xmlTagValue(rootBody, "sequenceAnnotations") ?? rootBody;
  const annBlocks = xmlAllBlocks(annContainer, "annotation");

  for (let i = 0; i < annBlocks.length; i++) {
    const block = annBlocks[i];
    // Real Geneious Prime stores annotation labels in direct child `<description>`,
    // while synthetic/older XML may use direct child `<name>`. Never dive into `<qualifiers><qualifier><name>`!
    const annName =
      extractDirectChildTagValue(block, "description") ||
      extractDirectChildTagValue(block, "name") ||
      `Annotation_${i + 1}`;
    const rawType =
      extractDirectChildTagValue(block, "type") ||
      xmlTagValue(block, "type") ||
      "misc_feature";
    const type = normalizeFeatureType(rawType);

    // Intervals
    const intervalBlocks = xmlAllBlocks(block, "interval");
    const segments: FeatureSegment[] = [];
    let strand: Strand = 1;

    for (const iv of intervalBlocks) {
      const minStr = xmlTagValue(iv, "minimumIndex");
      const maxStr = xmlTagValue(iv, "maximumIndex");
      const dirStr = xmlTagValue(iv, "direction")?.toLowerCase();
      if (dirStr === "righttoleft" || dirStr === "reverse" || dirStr === "-1") {
        strand = -1;
      } else if (dirStr === "none" || dirStr === "0") {
        strand = 0;
      }
      if (minStr && maxStr) {
        const s1 = parseInt(minStr, 10);
        const e1 = parseInt(maxStr, 10);
        if (!Number.isNaN(s1) && !Number.isNaN(e1)) {
          segments.push(
            ...normalizeOneBasedRange(s1, e1, sequence.length, topology === "circular")
          );
        }
      }
    }

    // Qualifiers
    const qualifiers: Record<string, string[]> = {};
    const qualBlocks = xmlAllBlocks(block, "qualifier");
    for (const qb of qualBlocks) {
      const rawQName = xmlTagValue(qb, "name");
      const qVal = xmlTagValue(qb, "value");
      if (!rawQName || qVal === undefined) continue;
      const qName = rawQName.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim();
      if (!qName || qName.startsWith("_")) continue;
      if (!qualifiers[qName]) qualifiers[qName] = [];
      qualifiers[qName].push(qVal);
    }

    const rawColor =
      qualifiers[".color"]?.[0] ??
      qualifiers["color"]?.[0] ??
      xmlTagValue(block, "color");
    const color = rawColor ? resolveColor(rawColor, type) : defaultFeatureColor(type);
    const notes = qualifiers.note?.[0] ?? qualifiers.description?.[0];

    const feature: Feature = {
      id: makeSlugId("gen-feat", annName, i),
      name: annName,
      type,
      segments: segments.length > 0 ? segments : [{ start: 0, end: Math.min(1, sequence.length) }],
      strand,
      color,
      ...(notes ? { notes } : {}),
      ...(Object.keys(qualifiers).length > 0 ? { qualifiers } : {}),
    };

    // If primer annotation, also add to construct.primers using extractFeatureSequence
    // so reverse-strand (-1) and origin-wrapping primers get their exact 5'->3' sequence.
    if (type === "primer_bind" || rawType.toLowerCase().includes("primer")) {
      const ext5 = (qualifiers["5' extension"]?.[0] ?? "").replace(/\s+/g, "").toUpperCase();
      const firstSeg = feature.segments[0] ?? { start: 0, end: 0 };
      const lastSeg = feature.segments[feature.segments.length - 1] ?? firstSeg;
      const boundSeq =
        qualifiers["binding region"]?.[0]?.replace(/\s+/g, "").toUpperCase() ||
        extractFeatureSequence(construct, feature);
      const primerSeq = (ext5 + boundSeq).toUpperCase();
      if (primerSeq) {
        primers.push({
          id: makeSlugId("gen-primer", annName, primers.length),
          name: annName,
          sequence: primerSeq,
          start: firstSeg.start,
          end: lastSeg.end,
          strand: strand === -1 ? -1 : 1,
          ...(ext5.length > 0 ? { tailLength: ext5.length } : {}),
          color,
          ...(notes ? { notes } : {}),
        });
      }
    }

    features.push(feature);
  }

  construct.features = features;
  construct.primers = primers;

  return { folder, sourceEntry: entryPath, construct, isOligoDocument };
}

/**
 * Parse a Geneious `.geneious` archive (ZIP + XML) or raw Geneious XML document
 * with folder and oligo-document metadata.
 */
export function parseGeneiousDetailed(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): GeneiousParsedDocument[] {
  const bytes = toUint8Array(input);
  const docs: GeneiousParsedDocument[] = [];

  if (isZipBytes(bytes)) {
    const entries = readZipEntries(bytes);
    for (const entry of entries) {
      if (entry.isDirectory) continue;
      const lower = entry.path.toLowerCase();
      if (!lower.endsWith(".geneious") && !lower.endsWith(".xml")) continue;
      const xml = toText(entry.data);
      const parsed = parseGeneiousXmlDocument(xml, entry.path);
      if (parsed) docs.push(parsed);
    }
    return docs;
  }

  // Raw XML fallback
  const xml = toText(bytes);
  const parsed = parseGeneiousXmlDocument(xml, filename ?? "document.geneious");
  if (parsed) docs.push(parsed);
  return docs;
}

/** Parse a Geneious `.geneious` archive into `Construct[]`. */
export function parseGeneious(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct[] {
  const docs = parseGeneiousDetailed(input, filename);
  if (docs.length === 0) {
    throw new Error("No valid Geneious sequence documents found");
  }
  return docs.map((d) => d.construct);
}

// ============================================================================
// 4. SBOL 2 / SBOL 3 RDF/XML (.sbol, .xml)
// ============================================================================

function extractAttr(tagHeader: string, attrName: string): string | undefined {
  const re = new RegExp(`${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
  const m = re.exec(tagHeader);
  return m ? unescapeXml(m[1] ?? m[2] ?? "") : undefined;
}

function extractXmlElementBlocks(
  xml: string,
  tagName: string
): Array<{ header: string; body: string }> {
  const out: Array<{ header: string; body: string }> = [];
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  const lowerXml = xml.toLowerCase();
  const lowerOpen = openToken.toLowerCase();
  const lowerClose = closeToken.toLowerCase();
  let pos = 0;
  while (pos < xml.length) {
    const idx = lowerXml.indexOf(lowerOpen, pos);
    if (idx === -1) break;
    const afterName = xml[idx + openToken.length];
    if (
      afterName !== undefined &&
      !/[\s/>]/.test(afterName)
    ) {
      pos = idx + openToken.length;
      continue;
    }
    const openEnd = findXmlTagEnd(xml, idx + openToken.length);
    if (openEnd === -1) break;
    const header = xml.slice(idx + openToken.length, openEnd);
    if (header.trimEnd().endsWith("/")) {
      // Self-closing reference tag (e.g. `<sbol:Sequence rdf:about="..."/>`) — skip!
      pos = openEnd + 1;
      continue;
    }
    const closeIdx = lowerXml.indexOf(lowerClose, openEnd + 1);
    if (closeIdx === -1) break;
    out.push({ header, body: xml.slice(openEnd + 1, closeIdx) });
    pos = closeIdx + closeToken.length;
  }
  return out;
}

/**
 * Parse an SBOL 1, SBOL 2, or SBOL 3 RDF/XML document into `Construct[]`.
 */
export function parseSbol(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct[] {
  const xml = toText(input);

  // 1. Index all non-self-closing <sbol:Sequence> elements by rdf:about URI
  const seqMap = new Map<string, { elements: string; displayId?: string; encoding?: string }>();
  for (const el of extractXmlElementBlocks(xml, "sbol:Sequence")) {
    const uri = extractAttr(el.header, "rdf:about") ?? `seq_${seqMap.size}`;
    const elements = (xmlTagValue(el.body, "sbol:elements") ?? "")
      .replace(/\s+/g, "")
      .toUpperCase();
    if (!elements) continue;
    const displayId =
      xmlTagValue(el.body, "sbol:displayId") ??
      xmlTagValue(el.body, "sbol:name");
    const encMatch = /<sbol:(?:encoding|hasEncoding)[^>]*rdf:resource="([^"]+)"/i.exec(el.body);
    seqMap.set(uri, {
      elements,
      ...(displayId ? { displayId } : {}),
      ...(encMatch ? { encoding: encMatch[1] } : {}),
    });
  }

  // 2. Parse <sbol:ComponentDefinition> (SBOL2) and <sbol:Component> (SBOL3)
  const constructs: Construct[] = [];
  const compElements = [
    ...extractXmlElementBlocks(xml, "sbol:ComponentDefinition"),
    ...extractXmlElementBlocks(xml, "sbol:Component"),
  ];
  const usedSeqUris = new Set<string>();

  for (const comp of compElements) {
    const body = comp.body;
    const displayId =
      xmlTagValue(body, "dcterms:title") ??
      xmlTagValue(body, "sbol:name") ??
      xmlTagValue(body, "sbol:displayId") ??
      fileStem(filename);
    const description =
      xmlTagValue(body, "dcterms:description") ??
      xmlTagValue(body, "sbol:description");

    // Link sequence URI via `<sbol:sequence rdf:resource="..."/>`, `<sbol:hasSequence rdf:resource="..."/>`,
    // or SBOL3 nested `<sbol:hasSequence><sbol:Sequence rdf:about="..."/></sbol:hasSequence>`
    const seqRefMatch =
      /<sbol:(?:sequence|hasSequence)[^>]*rdf:resource="([^"]+)"/i.exec(body) ??
      /<sbol:hasSequence[^>]*>[\s\S]*?<sbol:Sequence[^>]*rdf:about="([^"]+)"/i.exec(body);
    const seqUri = seqRefMatch?.[1];
    const seqEntry = seqUri ? seqMap.get(seqUri) : undefined;
    if (seqUri && seqEntry) usedSeqUris.add(seqUri);

    const sequence = seqEntry?.elements ?? "";
    if (!sequence) continue;

    const circular = /SO_0000988|circular/i.test(body);
    const isProt = /IUPACProtein|protein/i.test(seqEntry?.encoding ?? body);
    const isRna = /IUPACRNA/i.test(seqEntry?.encoding ?? "");
    const moleculeType: MoleculeType = isProt
      ? "protein"
      : isRna
        ? "RNA"
        : detectMoleculeType(sequence);

    const construct = createBaseConstruct({
      name: displayId || "SBOL Construct",
      description: description || undefined,
      sequence,
      topology: circular ? "circular" : "linear",
      moleculeType,
      tags: ["sbol"],
    });

    // Parse SBOL2 <sbol:SequenceAnnotation> and SBOL3 <sbol:SequenceFeature> / <sbol:SubComponent>
    const annBlocks = [
      ...extractXmlElementBlocks(body, "sbol:SequenceAnnotation").map((b) => b.body),
      ...extractXmlElementBlocks(body, "sbol:SequenceFeature").map((b) => b.body),
      ...extractXmlElementBlocks(body, "sbol:SubComponent").map((b) => b.body),
    ];
    for (let i = 0; i < annBlocks.length; i++) {
      const ab = annBlocks[i];
      const fName =
        xmlTagValue(ab, "dcterms:title") ??
        xmlTagValue(ab, "sbol:name") ??
        xmlTagValue(ab, "sbol:displayId") ??
        `Part_${i + 1}`;
      const roleMatch = /<sbol:role[^>]*rdf:resource="([^"]+)"/i.exec(ab);
      const type = normalizeFeatureType(roleMatch?.[1]);

      const rangeBlocks = extractXmlElementBlocks(ab, "sbol:Range");
      const locSources = rangeBlocks.length > 0 ? rangeBlocks.map((r) => r.body) : [ab];
      const segments: FeatureSegment[] = [];
      let strand: Strand = 1;
      for (const loc of locSources) {
        const startStr = xmlTagValue(loc, "sbol:start");
        const endStr = xmlTagValue(loc, "sbol:end");
        const orientMatch = /<sbol:orientation[^>]*rdf:resource="([^"]+)"/i.exec(loc);
        if (orientMatch && /reverseComplement/i.test(orientMatch[1])) {
          strand = -1;
        }
        if (startStr && endStr) {
          const s1 = parseInt(startStr, 10);
          const e1 = parseInt(endStr, 10);
          if (!Number.isNaN(s1) && !Number.isNaN(e1)) {
            segments.push(...normalizeOneBasedRange(s1, e1, sequence.length, circular));
          }
        }
      }
      if (segments.length > 0) {
        construct.features.push({
          id: makeSlugId("sbol-feat", fName, i),
          name: fName,
          type,
          segments,
          strand,
          color: defaultFeatureColor(type),
        });
      }
    }

    constructs.push(construct);
  }

  // 3. Emit any standalone <sbol:Sequence> not referenced by a ComponentDefinition / Component
  for (const [uri, entry] of seqMap.entries()) {
    if (usedSeqUris.has(uri) || !entry.elements) continue;
    constructs.push(
      createBaseConstruct({
        name: entry.displayId || fileStem(filename) || "SBOL Sequence",
        sequence: entry.elements,
        topology: "linear",
        moleculeType: detectMoleculeType(entry.elements),
        tags: ["sbol"],
      })
    );
  }

  // 4. Fallback: SBOL 1.x (`<DnaComponent>` / `<DnaSequence>` / `<nucleotides>`)
  if (constructs.length === 0) {
    const dnaComponents = extractXmlElementBlocks(xml, "DnaComponent");
    for (let cIdx = 0; cIdx < dnaComponents.length; cIdx++) {
      const body = dnaComponents[cIdx].body;
      const nucs = (xmlTagValue(body, "nucleotides") ?? "")
        .replace(/\s+/g, "")
        .toUpperCase();
      if (!nucs) continue;
      const name =
        extractDirectChildTagValue(body, "name") ||
        extractDirectChildTagValue(body, "displayId") ||
        xmlTagValue(body, "name") ||
        xmlTagValue(body, "displayId") ||
        fileStem(filename) ||
        `SBOL1_${cIdx + 1}`;
      const desc =
        extractDirectChildTagValue(body, "description") ||
        xmlTagValue(body, "description");
      const construct = createBaseConstruct({
        name,
        description: desc || undefined,
        sequence: nucs,
        topology: "linear",
        moleculeType: detectMoleculeType(nucs),
        tags: ["sbol", "sbol1"],
      });
      const anns = extractXmlElementBlocks(body, "SequenceAnnotation");
      for (let i = 0; i < anns.length; i++) {
        const ab = anns[i].body;
        const sStr = xmlTagValue(ab, "bioStart");
        const eStr = xmlTagValue(ab, "bioEnd");
        if (!sStr || !eStr) continue;
        const s1 = parseInt(sStr, 10);
        const e1 = parseInt(eStr, 10);
        if (Number.isNaN(s1) || Number.isNaN(e1)) continue;
        const subName =
          xmlTagValue(ab, "name") ??
          xmlTagValue(ab, "displayId") ??
          `Part_${i + 1}`;
        const strandVal = xmlTagValue(ab, "strand")?.trim();
        const strand: Strand = strandVal === "-" || strandVal === "-1" ? -1 : 1;
        construct.features.push({
          id: makeSlugId("sbol1-feat", subName, i),
          name: subName,
          type: "misc_feature",
          segments: normalizeOneBasedRange(s1, e1, nucs.length, false),
          strand,
          color: defaultFeatureColor("misc_feature"),
        });
      }
      constructs.push(construct);
    }
    if (constructs.length === 0) {
      for (const ds of extractXmlElementBlocks(xml, "DnaSequence")) {
        const nucs = (xmlTagValue(ds.body, "nucleotides") ?? "")
          .replace(/\s+/g, "")
          .toUpperCase();
        if (!nucs) continue;
        constructs.push(
          createBaseConstruct({
            name: fileStem(filename) || "SBOL1 Sequence",
            sequence: nucs,
            topology: "linear",
            moleculeType: detectMoleculeType(nucs),
            tags: ["sbol", "sbol1"],
          })
        );
      }
    }
  }

  if (constructs.length === 0) {
    throw new Error("No valid SBOL sequences found in XML");
  }
  return constructs;
}

// ============================================================================
// 5. GCG Wisconsin (.gcg)
// ============================================================================

/** Parse a GCG Wisconsin sequence file (`.gcg`). */
export function parseGcg(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct {
  const text = toText(input);
  const lines = text.split(/\r\n|\n|\r/);

  let dividerIdx = -1;
  let name = fileStem(filename) || "GCG Construct";
  const headerLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().endsWith("..")) {
      dividerIdx = i;
      const m = /^\s*(\S+)\s+Length:/i.exec(line);
      if (m && m[1]) name = m[1];
      break;
    }
    if (line.trim()) headerLines.push(line.trim());
  }

  if (dividerIdx === -1) {
    throw new Error('Invalid GCG file: missing ".." sequence divider line');
  }

  const seqParts: string[] = [];
  for (let i = dividerIdx + 1; i < lines.length; i++) {
    seqParts.push(lines[i].replace(/[^A-Za-z*]/g, ""));
  }
  const sequence = seqParts.join("").toUpperCase();
  const description = headerLines.join(" ").trim() || undefined;

  return createBaseConstruct({
    name,
    description,
    sequence,
    topology: "linear",
    moleculeType: detectMoleculeType(sequence),
    tags: ["gcg"],
  });
}

// ============================================================================
// 6. Clustal Multiple Sequence Alignment (.aln / .clustal)
// ============================================================================

export interface ClustalParseResult {
  constructs: Construct[];
  alignment: MsaResult;
}

/** Parse a Clustal (.aln / .clustal) multiple sequence alignment file. */
export function parseClustal(
  input: Uint8Array | ArrayBuffer | string,
  _filename?: string
): ClustalParseResult {
  const text = toText(input);
  const lines = text.split(/\r\n|\n|\r/);

  const order: string[] = [];
  const alignedMap = new Map<string, string>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (i === 0 && /^CLUSTAL\b/i.test(line.trim())) continue;
    if (!line.trim()) continue;
    // Skip consensus indicator line (only spaces, *, :, .)
    if (/^[\s*:.]+$/.test(line)) continue;

    const match = /^(\S+)\s+([A-Za-z\-.*]+)(?:\s+\d+)?\s*$/.exec(line);
    if (!match) continue;
    const seqId = match[1];
    const chunk = match[2].toUpperCase();
    if (!alignedMap.has(seqId)) {
      order.push(seqId);
      alignedMap.set(seqId, chunk);
    } else {
      alignedMap.set(seqId, alignedMap.get(seqId)! + chunk);
    }
  }

  if (order.length === 0) {
    throw new Error("No aligned sequences found in Clustal file");
  }

  const sequences = order.map((id) => ({
    id,
    name: id,
    alignedSequence: alignedMap.get(id)!,
  }));

  const alignmentLength = Math.max(
    ...sequences.map((s) => s.alignedSequence.length)
  );
  const conservation = new Array<number>(alignmentLength);
  let consensus = "";

  for (let col = 0; col < alignmentLength; col++) {
    const counts = new Map<string, number>();
    let nonGap = 0;
    for (const s of sequences) {
      const ch = s.alignedSequence[col] ?? "-";
      if (ch !== "-" && ch !== ".") {
        nonGap++;
        counts.set(ch, (counts.get(ch) ?? 0) + 1);
      }
    }
    let bestChar = "-";
    let bestCount = 0;
    for (const [ch, cnt] of counts.entries()) {
      if (cnt > bestCount) {
        bestCount = cnt;
        bestChar = ch;
      }
    }
    consensus += bestChar;
    conservation[col] =
      sequences.length > 0
        ? Math.round((bestCount / sequences.length) * 1000) / 1000
        : 0;
  }

  const constructs = sequences.map((s) => {
    const ungapped = s.alignedSequence.replace(/[-.]/g, "");
    return createBaseConstruct({
      name: s.name,
      sequence: ungapped,
      topology: "linear",
      moleculeType: detectMoleculeType(ungapped),
      tags: ["clustal"],
    });
  });

  return {
    constructs,
    alignment: {
      sequences,
      consensus,
      conservation,
      alignmentLength,
    },
  };
}

// ============================================================================
// 7. Raw Plain-Text Sequence (.txt / .seq)
// ============================================================================

/** Parse a raw plain-text DNA, RNA, or protein sequence file. */
export function parseRawSequence(
  input: Uint8Array | ArrayBuffer | string,
  filename?: string
): Construct {
  const text = toText(input);
  const sequence = text.replace(/[^A-Za-z*]/g, "").toUpperCase();
  if (!sequence) {
    throw new Error("Empty sequence in plain-text file");
  }
  return createBaseConstruct({
    name: fileStem(filename) || "Raw Sequence",
    sequence,
    topology: "linear",
    moleculeType: detectMoleculeType(sequence),
    tags: ["raw-text"],
  });
}
