/**
 * Full Read + Write SnapGene Binary TLV Codec (.dna, .rna, .prot, .ftrs).
 *
 * Implements the 19-byte SnapGene cookie (`0x09 00 00 00 0E "SnapGene"` + header),
 * DNA/RNA/Protein sequence packets (`0x00`, `0x20`, `0x15`), Features XML (`0x0A`),
 * Primers XML (`0x05`), Notes XML (`0x06`), History Tree XML (`0x07`),
 * History Node blobs (`0x0B`), Oligos (`0x11`), Alignments/Colors (`0x14`),
 * and lossless verbatim preservation of unknown TLV packets in
 * `construct.metadata.preservedSnapGenePackets`.
 */

import type {
  AlignmentRecord,
  CloningHistoryNode,
  Construct,
  Feature,
  FeatureSegment,
  FeatureType,
  HistoryOperation,
  MoleculeType,
  Primer,
  SourceFormat,
  Strand,
  Topology,
} from "../types/construct";
import {
  base64ToBytes,
  bytesToBase64,
  concatBytes,
  createBaseConstruct,
  decodeLatin1,
  decodeUtf8,
  defaultFeatureColor,
  encodeUtf8,
  escapeXml,
  fileExtension,
  fileStem,
  makeSlugId,
  normalizeFeatureType,
  normalizeOneBasedRange,
  resolveColor,
  reverseComplement,
  snapGeneDirToStrand,
  strandToSnapGeneDir,
  stripHtmlTags,
  toUint8Array,
  unescapeXml,
} from "./utils";

import { inflateRaw, inflateZlib } from "./zip";

const SNAPGENE_MAGIC = "SnapGene";
const ECOKI_TAG = "methylation:ecoKI";
const MAX_SNAPGENE_PACKETS = 10_000;
const MAX_SNAPGENE_PACKET_INFLATE_BYTES = 64 * 1024 * 1024; // 64 MiB per compressed packet
const MAX_SNAPGENE_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MiB cumulative decoded/preserved packet budget

// Packet IDs that pStash regenerates on write (note: 0x01 Compressed DNA is NOT regenerated so unknown 0x01 payloads are preserved verbatim)
const REGENERATED_PACKETS = new Set<number>([
  0x00, // DNA sequence
  0x05, // Primers XML
  0x06, // Notes XML
  0x07, // History Tree XML
  0x09, // Cookie
  0x0a, // Features XML
  0x15, // Protein sequence
  0x20, // RNA sequence
]);

export interface SnapGeneCookie {
  seqType: number; // 1=DNA, 2=Protein, 3=RNA
  exportVersion: number;
  importVersion: number;
}

export interface SnapGeneSequenceFlags {
  circular: boolean;
  doubleStranded: boolean;
  dam: boolean;
  dcm: boolean;
  ecoKI: boolean;
}

export interface SnapGeneParseDetails {
  construct: Construct;
  cookie: SnapGeneCookie;
  flags: SnapGeneSequenceFlags;
  packetTypesSeen: number[];
}

export interface SnapGeneWriteOptions {
  format?: "dna" | "rna" | "prot" | "ftrs";
  exportVersion?: number;
  importVersion?: number;
  ecoKI?: boolean;
}

export interface SnapGeneCommonFeature {
  id: string;
  name: string;
  type: FeatureType;
  sequence: string;
  moleculeType: "DNA" | "RNA" | "protein";
  strand: Strand;
  color: string;
  notes?: string;
  qualifiers?: Record<string, string[]>;
  sourceFile: string;
}

// ============================================================================
// Lightweight Pure-TS XML Helpers for SnapGene Packet Payloads
// ============================================================================

function parseXmlAttrs(attrString: string): Record<string, string> {
  const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrString)) !== null) {
    attrs[m[1]] = unescapeXml(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

function findTagEnd(xml: string, startIdx: number): number {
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

interface ScannedXmlTag {
  index: number;
  end: number;
  isClose: boolean;
  selfClosing: boolean;
  rawHeader: string;
}

/**
 * Quote-aware XML tag scanner that finds the next opening or closing `<tagName ...>`
 * starting at `fromPos`, ignoring `>` inside single- or double-quoted attribute values.
 */
function findNextTag(
  xml: string,
  tagName: string,
  fromPos: number,
  caseInsensitive = false
): ScannedXmlTag | null {
  const target = caseInsensitive ? tagName.toLowerCase() : tagName;
  let pos = fromPos;

  while (pos < xml.length) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) return null;

    // Skip XML comments, CDATA, and processing instructions
    if (xml.startsWith("<!--", lt)) {
      const endComment = xml.indexOf("-->", lt + 4);
      pos = endComment === -1 ? xml.length : endComment + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const endCdata = xml.indexOf("]]>", lt + 9);
      pos = endCdata === -1 ? xml.length : endCdata + 3;
      continue;
    }
    if (xml[lt + 1] === "?") {
      const endPi = xml.indexOf("?>", lt + 2);
      pos = endPi === -1 ? xml.length : endPi + 2;
      continue;
    }

    // Only match opening/closing XML tags whose boundaries are outside quotes.
    const nextChar = xml[lt + 1];
    const isTagLike =
      (nextChar !== undefined && /[A-Za-z_:]/.test(nextChar)) ||
      (nextChar === "/" && xml[lt + 2] !== undefined && /[A-Za-z_:]/.test(xml[lt + 2]));

    let cursor = lt + 1;
    const isClose = nextChar === "/";
    if (isClose) cursor++;

    const nameEnd = cursor + tagName.length;
    const candidate = nameEnd <= xml.length ? xml.slice(cursor, nameEnd) : "";
    const matchesName =
      nameEnd <= xml.length &&
      (caseInsensitive ? candidate.toLowerCase() === target : candidate === target);

    if (matchesName) {
      const nextCh = xml[nameEnd];
      if (
        nextCh === ">" ||
        nextCh === "/" ||
        nextCh === " " ||
        nextCh === "\t" ||
        nextCh === "\r" ||
        nextCh === "\n"
      ) {
        const tagEnd = findTagEnd(xml, nameEnd);
        if (tagEnd === -1) return null;
        const rawHeader = xml.slice(nameEnd, tagEnd);
        const selfClosing = !isClose && rawHeader.trimEnd().endsWith("/");
        return {
          index: lt,
          end: tagEnd + 1,
          isClose,
          selfClosing,
          rawHeader,
        };
      }
    }

    if (isTagLike) {
      const skipEnd = findTagEnd(xml, cursor);
      if (skipEnd !== -1) {
        pos = skipEnd + 1;
        continue;
      }
    }

    pos = lt + 1;
  }

  return null;
}

function getTagText(xml: string, tag: string): string | undefined {
  let pos = 0;
  while (pos < xml.length) {
    const open = findNextTag(xml, tag, pos, true);
    if (!open) return undefined;
    if (open.isClose) {
      pos = open.end;
      continue;
    }
    if (open.selfClosing) {
      return "";
    }
    let depth = 1;
    let scanPos = open.end;
    while (scanPos < xml.length) {
      const tok = findNextTag(xml, tag, scanPos, true);
      if (!tok) return undefined;
      if (tok.isClose) {
        depth--;
        if (depth === 0) {
          return unescapeXml(xml.slice(open.end, tok.index)).trim();
        }
      } else if (!tok.selfClosing) {
        depth++;
      }
      scanPos = tok.end;
    }
    return undefined;
  }
  return undefined;
}

interface XmlElementNode {
  tag: string;
  attrs: Record<string, string>;
  body: string;
}

/** Extract top-level occurrences of a named element (quote-aware, supports nested & self-closing elements). */
function extractTopLevelElements(xml: string, tagName: string): XmlElementNode[] {
  const results: XmlElementNode[] = [];
  const closeTag = `</${tagName}>`;
  let searchPos = 0;

  while (searchPos < xml.length) {
    const open = findNextTag(xml, tagName, searchPos, false);
    if (!open) break;
    if (open.isClose) {
      searchPos = open.end;
      continue;
    }

    const trimmedHeader = open.rawHeader.trimEnd();
    const attrPart = open.selfClosing ? trimmedHeader.slice(0, -1) : open.rawHeader;
    const attrs = parseXmlAttrs(attrPart);
    const afterOpen = open.end;

    if (open.selfClosing) {
      results.push({ tag: tagName, attrs, body: "" });
      searchPos = afterOpen;
      continue;
    }

    // Track nesting depth to find the matching closing tag
    let depth = 1;
    let scanPos = afterOpen;
    let bodyEnd = xml.length;
    let nextPos = xml.length;

    while (scanPos < xml.length) {
      const tok = findNextTag(xml, tagName, scanPos, false);
      if (!tok) break;
      if (tok.isClose) {
        depth--;
        if (depth === 0) {
          bodyEnd = tok.index;
          nextPos = tok.end;
          break;
        }
      } else if (!tok.selfClosing) {
        depth++;
      }
      scanPos = tok.end;
    }

    if (depth > 0) {
      const fallbackClose = xml.indexOf(closeTag, afterOpen);
      if (fallbackClose >= 0) {
        bodyEnd = fallbackClose;
        nextPos = fallbackClose + closeTag.length;
      }
    }

    results.push({
      tag: tagName,
      attrs,
      body: xml.slice(afterOpen, bodyEnd),
    });
    searchPos = nextPos;
  }

  return results;
}

// ============================================================================
// Packet Decoders
// ============================================================================

function decodeFeaturesXml(
  xml: string,
  seqLen: number,
  circular: boolean
): Feature[] {
  const features: Feature[] = [];
  const featureEls = extractTopLevelElements(xml, "Feature");

  for (let idx = 0; idx < featureEls.length; idx++) {
    const el = featureEls[idx];
    const name = el.attrs.name || `Feature_${idx + 1}`;
    const type = normalizeFeatureType(el.attrs.type);
    const strand = snapGeneDirToStrand(el.attrs.directionality);

    // Segments
    const segEls = extractTopLevelElements(el.body, "Segment");
    const segments: FeatureSegment[] = [];
    let color: string | undefined;

    for (const segEl of segEls) {
      if (segEl.attrs.type === "gap") continue;
      if (!color && segEl.attrs.color) {
        color = resolveColor(segEl.attrs.color, type);
      }
      const rangeStr = segEl.attrs.range;
      if (rangeStr) {
        const rangeMatch = /^(\d+)(?:-(\d+))?$/.exec(rangeStr.trim());
        if (rangeMatch) {
          const s1 = parseInt(rangeMatch[1], 10);
          const e1 = rangeMatch[2] !== undefined ? parseInt(rangeMatch[2], 10) : s1;
          segments.push(...normalizeOneBasedRange(s1, e1, seqLen, circular));
        }
      }
    }

    // Qualifiers (<Q name="..."><V text="..." | int="..."/></Q>)
    const qualifiers: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
    const qEls = extractTopLevelElements(el.body, "Q");
    for (const qEl of qEls) {
      const rawQName = qEl.attrs.name;
      if (!rawQName) continue;
      const qName = rawQName.replace(/[\r\n\x00-\x1f\x7f]+/g, " ").trim();
      if (!qName || qName.startsWith("_")) continue;
      const vEls = extractTopLevelElements(qEl.body, "V");
      const values: string[] = [];
      for (const vEl of vEls) {
        if (vEl.attrs.text !== undefined) {
          const cleaned = stripHtmlTags(vEl.attrs.text);
          if (cleaned) values.push(cleaned);
        } else if (vEl.attrs.predef !== undefined) {
          const cleaned = stripHtmlTags(vEl.attrs.predef);
          if (cleaned) values.push(cleaned);
        } else if (vEl.attrs.int !== undefined) {
          values.push(vEl.attrs.int);
        } else if (vEl.body.trim()) {
          const cleaned = stripHtmlTags(unescapeXml(vEl.body.trim()));
          if (cleaned) values.push(cleaned);
        }
      }
      if (values.length > 0) {
        if (!Object.hasOwn(qualifiers, qName)) qualifiers[qName] = [];
        qualifiers[qName].push(...values);
      }
    }

    const rawNote = Object.hasOwn(qualifiers, "note") ? qualifiers.note?.[0] : undefined;
    const notes = rawNote ? stripHtmlTags(rawNote) : undefined;
    const label = Object.hasOwn(qualifiers, "label") ? qualifiers.label?.[0] : undefined;
    const translTableStr = Object.hasOwn(qualifiers, "transl_table")
      ? qualifiers.transl_table?.[0]
      : undefined;
    const translationTable = translTableStr ? parseInt(translTableStr, 10) : undefined;

    if (!color) {
      color = defaultFeatureColor(type);
    }

    features.push({
      id: makeSlugId("feat", name, idx),
      name,
      type,
      segments: segments.length > 0 ? segments : [{ start: 0, end: Math.min(1, seqLen) }],
      strand,
      color,
      ...(notes ? { notes } : {}),
      ...(label && label !== name ? { label } : {}),
      ...(translationTable && !Number.isNaN(translationTable) ? { translationTable } : {}),
      ...(Object.keys(qualifiers).length > 0 ? { qualifiers } : {}),
    });
  }

  return features;
}

function decodePrimersXml(xml: string, seqLen: number): Primer[] {
  const primers: Primer[] = [];
  const hybParams = extractTopLevelElements(xml, "HybridizationParams")[0];
  const minMatchLen = hybParams?.attrs.minContinuousMatchLen
    ? parseInt(hybParams.attrs.minContinuousMatchLen, 10)
    : 0;
  const minMeltTemp = hybParams?.attrs.minMeltingTemperature
    ? parseFloat(hybParams.attrs.minMeltingTemperature)
    : 0;

  const primerEls = extractTopLevelElements(xml, "Primer");

  for (let idx = 0; idx < primerEls.length; idx++) {
    const el = primerEls[idx];
    const name = el.attrs.name || `Primer_${idx + 1}`;
    const sequence = (el.attrs.sequence || "").replace(/\s+/g, "").toUpperCase();
    if (!sequence) continue;

    const description = el.attrs.description ? stripHtmlTags(el.attrs.description) : undefined;
    const color = el.attrs.color ? resolveColor(el.attrs.color, "primer_bind") : "#14B8A6";

    const allSites = extractTopLevelElements(el.body, "BindingSite");
    const nonSimplifiedSites = allSites.filter((s) => s.attrs.simplified !== "1");
    const sites = nonSimplifiedSites.length > 0 ? nonSimplifiedSites : allSites;

    const baseTmAttr = el.attrs.meltingTemperature
      ? parseFloat(el.attrs.meltingTemperature)
      : undefined;

    if (sites.length > 0) {
      const checkHybParams = (
        annealedBases: string | undefined,
        tmVal: number | undefined,
      ): boolean => {
        if (minMatchLen > 0 && annealedBases !== undefined && annealedBases.length < minMatchLen) {
          return false;
        }
        if (
          minMeltTemp > 0 &&
          tmVal !== undefined &&
          !Number.isNaN(tmVal) &&
          tmVal < minMeltTemp
        ) {
          return false;
        }
        return true;
      };

      interface ParsedSiteHalf {
        site: XmlElementNode;
        idx: number;
        start: number;
        end: number;
        strandKey: string;
        strand: 1 | -1;
        tm?: number;
        annealed?: string;
      }

      const parsedHalves: ParsedSiteHalf[] = sites.map((site, idx) => {
        let start = 0;
        let end = Math.min(sequence.length, seqLen);
        const loc = site.attrs.location;
        if (loc) {
          const m = /^(\d+)-(\d+)$/.exec(loc.trim());
          if (m) {
            // SnapGene <BindingSite location="s-e"> is 0-based inclusive (e.g. "0-62" => [0,63), "3921-0" => [3921,1))
            const s0 = parseInt(m[1], 10);
            const e0 = parseInt(m[2], 10);
            start = Math.max(0, s0);
            end = seqLen > 0 ? Math.min(seqLen, e0 + 1) : e0 + 1;
          }
        }
        let tmAttr = baseTmAttr;
        if (site.attrs.meltingTemperature !== undefined) {
          const siteTm = parseFloat(site.attrs.meltingTemperature);
          if (!Number.isNaN(siteTm)) tmAttr = siteTm;
        }
        const bs = site.attrs.boundStrand;
        const strand: 1 | -1 =
          bs === "1" || bs === "-1" || bs === "bottom" ? -1 : 1;
        return {
          site,
          idx,
          start,
          end,
          strandKey: bs ?? "0",
          strand,
          tm: tmAttr,
          annealed: site.attrs.annealedBases,
        };
      });

      // Pair same-strand origin-wrapping BindingSite halves (`sTail-(seqLen-1)` + `0-eHead`)
      // regardless of whether SnapGene serialized `[tail, head]` or `[head, tail]`.
      interface ResolvedSite {
        site: XmlElementNode;
        start: number;
        end: number;
        strand: 1 | -1;
        tm?: number;
        tailLength?: number;
        passesHyb: boolean;
      }
      const consumed = new Set<number>();
      const resolvedSites: ResolvedSite[] = [];

      for (let i = 0; i < parsedHalves.length; i++) {
        if (consumed.has(i)) continue;
        const h = parsedHalves[i];

        if (seqLen > 0) {
          const isTail = h.start > 0 && h.end === seqLen;
          const isHead = h.start === 0 && h.end > 0 && h.end < seqLen;

          if (isTail || isHead) {
            let partnerIdx = -1;
            for (let j = i + 1; j < parsedHalves.length; j++) {
              if (consumed.has(j)) continue;
              const cand = parsedHalves[j];
              if (cand.strand !== h.strand) continue;
              if (isTail && cand.start === 0 && cand.end > 0 && cand.end <= h.start) {
                partnerIdx = j;
                break;
              }
              if (isHead && cand.start >= h.end && cand.end === seqLen) {
                partnerIdx = j;
                break;
              }
            }

            if (partnerIdx >= 0) {
              const p = parsedHalves[partnerIdx];
              consumed.add(i);
              consumed.add(partnerIdx);
              const tailHalf = isTail ? h : p;
              const headHalf = isTail ? p : h;

              const mergedAnnealed =
                tailHalf.annealed !== undefined || headHalf.annealed !== undefined
                  ? tailHalf.strand === 1
                    ? `${tailHalf.annealed ?? ""}${headHalf.annealed ?? ""}`
                    : `${headHalf.annealed ?? ""}${tailHalf.annealed ?? ""}`
                  : undefined;

              let mergedTm: number | undefined;
              if (tailHalf.tm !== undefined && headHalf.tm !== undefined) {
                mergedTm = Math.max(tailHalf.tm, headHalf.tm);
              } else {
                mergedTm = tailHalf.tm ?? headHalf.tm ?? baseTmAttr;
              }

              const tailLength =
                mergedAnnealed !== undefined && mergedAnnealed.length < sequence.length
                  ? sequence.length - mergedAnnealed.length
                  : undefined;

              resolvedSites.push({
                site: tailHalf.site,
                start: tailHalf.start,
                end: headHalf.end,
                strand: tailHalf.strand,
                tm: mergedTm,
                tailLength,
                passesHyb: checkHybParams(mergedAnnealed, mergedTm),
              });
              continue;
            }
          }
        }

        consumed.add(i);
        const tailLength =
          h.annealed !== undefined && h.annealed.length < sequence.length
            ? sequence.length - h.annealed.length
            : undefined;
        resolvedSites.push({
          site: h.site,
          start: h.start,
          end: h.end,
          strand: h.strand,
          tm: h.tm,
          tailLength,
          passesHyb: checkHybParams(h.annealed, h.tm),
        });
      }

      const passing = resolvedSites.filter((r) => r.passesHyb);
      const chosen = passing.length > 0 ? passing : [resolvedSites[0]];
      const seenCoords = new Set<string>();
      let emittedForPrimer = 0;

      for (const r of chosen) {
        const coordKey = `${r.start}:${r.end}:${r.strand}`;
        if (seenCoords.has(coordKey)) continue;
        seenCoords.add(coordKey);
        const id =
          emittedForPrimer === 0
            ? makeSlugId("primer", name, idx)
            : `${makeSlugId("primer", name, idx)}-site-${emittedForPrimer}`;
        emittedForPrimer++;
        primers.push({
          id,
          name,
          sequence,
          start: r.start,
          end: r.end,
          strand: r.strand,
          ...(r.tailLength !== undefined && r.tailLength > 0 ? { tailLength: r.tailLength } : {}),
          ...(r.tm !== undefined && !Number.isNaN(r.tm) ? { tm: r.tm } : {}),
          color,
          ...(description ? { notes: description } : {}),
        });
      }
    } else {
      let start = 0;
      let end = Math.min(sequence.length, seqLen);
      if (el.attrs.hybridizedRange) {
        const m = /^(\d+)-(\d+)$/.exec(el.attrs.hybridizedRange.trim());
        if (m) {
          const s0 = parseInt(m[1], 10);
          const e0 = parseInt(m[2], 10);
          start = Math.max(0, s0);
          end = seqLen > 0 ? Math.min(seqLen, e0 + 1) : e0 + 1;
        }
      }
      primers.push({
        id: makeSlugId("primer", name, idx),
        name,
        sequence,
        start,
        end,
        strand: 1,
        ...(baseTmAttr !== undefined && !Number.isNaN(baseTmAttr) ? { tm: baseTmAttr } : {}),
        color,
        ...(description ? { notes: description } : {}),
      });
    }
  }

  return primers;
}

function decodeNotesXml(xml: string): {
  uuid?: string;
  description?: string;
  customMapLabel?: string;
  useCustomMapLabel?: boolean;
  createdAt?: string;
  updatedAt?: string;
  confirmedExperimentally?: boolean;
  tags: string[];
  notesText?: string;
} {
  const uuid = getTagText(xml, "UUID");
  const rawDesc = getTagText(xml, "Description");
  const rawComments = getTagText(xml, "Comments");
  const customMapLabel = getTagText(xml, "CustomMapLabel");
  const useCustomMapLabelRaw = getTagText(xml, "UseCustomMapLabel");
  const useCustomMapLabel =
    useCustomMapLabelRaw === undefined
      ? true
      : useCustomMapLabelRaw !== "0" && useCustomMapLabelRaw.toLowerCase() !== "false";
  const createdAt = getTagText(xml, "Created");
  const updatedAt = getTagText(xml, "LastModified");
  const confirmed = getTagText(xml, "ConfirmedExperimentally");
  const seqClass = getTagText(xml, "SequenceClass");

  const tags: string[] = [];
  if (seqClass) tags.push(`snapgene:${seqClass.toLowerCase()}`);

  const descClean = rawDesc ? stripHtmlTags(rawDesc) : undefined;
  const commentsClean = rawComments ? stripHtmlTags(rawComments) : undefined;
  const labelClean = customMapLabel ? stripHtmlTags(customMapLabel) : undefined;

  return {
    ...(uuid ? { uuid } : {}),
    ...(descClean ? { description: descClean } : commentsClean ? { description: commentsClean } : {}),
    ...(labelClean ? { customMapLabel: labelClean } : {}),
    useCustomMapLabel,
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    confirmedExperimentally: confirmed === "1" || confirmed === "true",
    tags,
    ...(commentsClean ? { notesText: commentsClean } : {}),
  };
}

function mapSnapGeneOperation(op?: string): HistoryOperation {
  if (!op) return "import";
  const lower = op.toLowerCase();
  if (lower.includes("crispr")) return "crispr_edit";
  if (lower.includes("domesticat")) return "domestication";
  if (lower.includes("codon") || lower.includes("optimiz")) return "codon_optimization";
  if (lower.includes("combinatorial")) return "combinatorial_batch";
  if (lower.includes("gibson")) return "gibson_assembly";
  if (lower.includes("golden")) return "golden_gate";
  if (lower.includes("pcr") || lower.includes("amplify")) return "pcr_amplification";
  if (lower.includes("ligat") || lower.includes("digest") || lower.includes("insert")) {
    return "restriction_ligation";
  }
  if (lower.includes("muta")) return "site_directed_mutagenesis";
  if (lower.includes("gateway")) return "gateway_recombination";
  if (lower.includes("topo")) return "topo_cloning";
  if (lower.includes("linear")) return "linearize";
  if (lower.includes("circular")) return "circularize";
  if (lower.includes("edit") || lower.includes("replace") || lower.includes("delete")) {
    return "edit";
  }
  if (lower.includes("create") || lower.includes("new")) return "create";
  return "import";
}

function decodeHistoryTreeXml(xml: string): CloningHistoryNode[] {
  const nodes: CloningHistoryNode[] = [];

  interface NodeFrame {
    id: string;
    name?: string;
    operation?: string;
    timestamp?: string;
    summary?: string;
    parentIds: string[];
    parentNames: string[];
    enzymesUsed: string[];
    primersUsed: string[];
    sourceSpans: NonNullable<CloningHistoryNode["sourceSpans"]>;
  }

  const stack: NodeFrame[] = [];
  let nodeCounter = 0;

  const finalizeFrame = (frame: NodeFrame) => {
    const op = mapSnapGeneOperation(frame.operation);
    const summary =
      frame.summary ||
      (frame.operation
        ? `${frame.operation}: ${frame.name ?? "construct"}`
        : `SnapGene node: ${frame.name ?? frame.id}`);
    nodes.push({
      id: frame.id,
      timestamp: frame.timestamp || new Date().toISOString(),
      operation: op,
      summary,
      parentIds: frame.parentIds,
      ...(frame.parentNames.length > 0 ? { parentNames: frame.parentNames } : {}),
      ...(frame.enzymesUsed.length > 0 ? { enzymesUsed: frame.enzymesUsed } : {}),
      ...(frame.primersUsed.length > 0 ? { primersUsed: frame.primersUsed } : {}),
      ...(frame.sourceSpans.length > 0 ? { sourceSpans: frame.sourceSpans } : {}),
    });
  };

  let pos = 0;
  const len = xml.length;
  while (pos < len) {
    const lt = xml.indexOf("<", pos);
    if (lt === -1) break;
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      pos = end === -1 ? len : end + 3;
      continue;
    }
    if (xml[lt + 1] === "?") {
      const end = xml.indexOf("?>", lt + 2);
      pos = end === -1 ? len : end + 2;
      continue;
    }

    const isClose = xml[lt + 1] === "/";
    const nameStart = isClose ? lt + 2 : lt + 1;
    let nameEnd = nameStart;
    while (nameEnd < len) {
      const ch = xml[nameEnd];
      if (
        ch === ">" ||
        ch === "/" ||
        ch === " " ||
        ch === "\t" ||
        ch === "\r" ||
        ch === "\n"
      ) {
        break;
      }
      nameEnd++;
    }
    const tagEnd = findTagEnd(xml, nameEnd);
    if (tagEnd === -1) break;
    const tagName = xml.slice(nameStart, nameEnd);
    const rawHeader = xml.slice(nameEnd, tagEnd);
    const selfClosing = !isClose && rawHeader.trimEnd().endsWith("/");
    pos = tagEnd + 1;

    if (isClose) {
      if (tagName === "Node" && stack.length > 0) {
        finalizeFrame(stack.pop()!);
      }
      continue;
    }

    if (tagName === "Node") {
      const attrs = parseXmlAttrs(selfClosing ? rawHeader.slice(0, -1) : rawHeader);
      const id = attrs.ID
        ? attrs.ID.startsWith("sg-node-")
          ? attrs.ID
          : `sg-node-${attrs.ID}`
        : makeSlugId("sg-node", attrs.name ?? "step", nodeCounter++);
      if (stack.length > 0) {
        const enclosing = stack[stack.length - 1];
        enclosing.parentIds.push(id);
        if (attrs.name) enclosing.parentNames.push(attrs.name);
      }
      const frame: NodeFrame = {
        id,
        name: attrs.name,
        operation: attrs.operation,
        timestamp: attrs.timestamp,
        summary: attrs.summary,
        parentIds: [],
        parentNames: [],
        enzymesUsed: [],
        primersUsed: [],
        sourceSpans: [],
      };
      if (selfClosing) {
        finalizeFrame(frame);
      } else {
        stack.push(frame);
      }
      continue;
    }

    if (stack.length === 0) continue;
    const current = stack[stack.length - 1];

    if (tagName === "InputSeq" && selfClosing) {
      const attrs = parseXmlAttrs(rawHeader.slice(0, -1));
      const refId = attrs.refID ?? attrs.ID;
      if (refId) {
        current.parentIds.push(refId.startsWith("sg-node-") ? refId : `sg-node-${refId}`);
      }
      if (attrs.name) current.parentNames.push(attrs.name);
    } else if (tagName === "SourceSpan") {
      const attrs = parseXmlAttrs(selfClosing ? rawHeader.slice(0, -1) : rawHeader);
      const parentId = attrs.parentId;
      const parentName = attrs.parentName ?? parentId ?? "";
      const pStart = parseInt(attrs.parentStart ?? "", 10);
      const pEnd = parseInt(attrs.parentEnd ?? "", 10);
      const cStart = parseInt(attrs.childStart ?? "", 10);
      const cEnd = parseInt(attrs.childEnd ?? "", 10);
      if (
        parentId &&
        !Number.isNaN(pStart) &&
        !Number.isNaN(pEnd) &&
        !Number.isNaN(cStart) &&
        !Number.isNaN(cEnd)
      ) {
        current.sourceSpans.push({
          parentId,
          parentName,
          parentStart: pStart,
          parentEnd: pEnd,
          childStart: cStart,
          childEnd: cEnd,
          ...(attrs.inverted === "1" ? { inverted: true } : {}),
          ...(attrs.color ? { color: attrs.color } : {}),
        });
      }
    } else if (tagName === "Enzyme") {
      const attrs = parseXmlAttrs(selfClosing ? rawHeader.slice(0, -1) : rawHeader);
      if (attrs.name) current.enzymesUsed.push(attrs.name);
    } else if (tagName === "Oligo") {
      const attrs = parseXmlAttrs(selfClosing ? rawHeader.slice(0, -1) : rawHeader);
      if (attrs.name) current.primersUsed.push(attrs.name);
    }
  }

  while (stack.length > 0) {
    finalizeFrame(stack.pop()!);
  }

  return nodes;
}

function decodeAlignmentsXml(xml: string): AlignmentRecord[] {
  const records: AlignmentRecord[] = [];
  const seqEls = extractTopLevelElements(xml, "Sequence");
  for (let i = 0; i < seqEls.length; i++) {
    const el = seqEls[i];
    const readName = el.attrs.name || `AlignedRead_${i + 1}`;
    const start = el.attrs.start ? Math.max(0, parseInt(el.attrs.start, 10) - 1) : 0;
    const end = el.attrs.end ? parseInt(el.attrs.end, 10) : 0;
    const strand: 1 | -1 = el.attrs.strand === "-1" || el.attrs.reversed === "1" ? -1 : 1;
    records.push({
      id: makeSlugId("aln", readName, i),
      readName,
      readFormat: "ab1",
      strand,
      refStart: start,
      refEnd: end,
      alignedLength: Math.max(0, end - start),
      identityPercent: el.attrs.identity ? parseFloat(el.attrs.identity) : 100,
      variants: [],
      passed: true,
      createdAt: new Date().toISOString(),
    });
  }
  return records;
}

// ============================================================================
// Main SnapGene Binary Reader
// ============================================================================

/**
 * Parse a SnapGene binary file (`.dna`, `.rna`, `.prot`, `.ftrs`) and return
 * full parsing details alongside the canonical `Construct`.
 */
export function parseSnapGeneDetailed(
  input: Uint8Array | ArrayBuffer,
  filename?: string
): SnapGeneParseDetails {
  const bytes = toUint8Array(input);
  if (bytes.length < 19) {
    throw new Error("Invalid SnapGene file: buffer shorter than 19-byte cookie header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const cookieType = bytes[0];
  const cookieLen = view.getUint32(1, false);
  const magic = decodeLatin1(bytes, 5, 13);

  if (cookieType !== 0x09 || cookieLen !== 14 || magic !== SNAPGENE_MAGIC) {
    throw new Error(
      `Invalid SnapGene magic header (type=0x${cookieType.toString(16)}, len=${cookieLen}, magic="${magic}")`
    );
  }

  const cookie: SnapGeneCookie = {
    seqType: view.getUint16(13, false),
    exportVersion: view.getUint16(15, false),
    importVersion: view.getUint16(17, false),
  };

  let sequence = "";
  let moleculeType: MoleculeType =
    cookie.seqType === 2 ? "protein" : cookie.seqType === 3 ? "RNA" : "dsDNA";
  let topology: Topology = "linear";
  const flags: SnapGeneSequenceFlags = {
    circular: false,
    doubleStranded: moleculeType === "dsDNA",
    dam: false,
    dcm: false,
    ecoKI: false,
  };

  let featuresXml: string | undefined;
  let primersXml: string | undefined;
  let oligosXml: string | undefined;
  let notesXml: string | undefined;
  let historyXml: string | undefined;
  let alignmentsXml: string | undefined;

  const preservedPackets: Array<{ packetType: number; payloadBase64: string }> = [];
  const packetTypesSeen: number[] = [0x09];
  let hasSequencePacket = false;
  let packetCount = 1; // includes initial 0x09 cookie
  let totalDecodedBytes = 19;
  const trackDecodedBytes = (delta: number, label: string): void => {
    totalDecodedBytes += delta;
    if (totalDecodedBytes > MAX_SNAPGENE_TOTAL_BYTES) {
      throw new Error(
        `SnapGene file exceeds maximum cumulative decoded size (${MAX_SNAPGENE_TOTAL_BYTES} bytes) while reading ${label}`
      );
    }
  };

  let pos = 19;
  while (pos + 5 <= bytes.length) {
    packetCount++;
    if (packetCount > MAX_SNAPGENE_PACKETS) {
      throw new Error(
        `SnapGene file exceeds maximum packet count (${MAX_SNAPGENE_PACKETS})`
      );
    }
    const packetType = bytes[pos];
    const payloadLen = view.getUint32(pos + 1, false);
    pos += 5;
    if (payloadLen > bytes.length - pos) {
      throw new Error(
        `Truncated SnapGene packet 0x${packetType.toString(16)}: expected ${payloadLen} bytes, remaining ${bytes.length - pos}`
      );
    }
    const payload = bytes.subarray(pos, pos + payloadLen);
    pos += payloadLen;
    packetTypesSeen.push(packetType);

    switch (packetType) {
      case 0x00: {
        // DNA (or legacy RNA) sequence: [flags: u8][ASCII sequence]
        trackDecodedBytes(payload.length, "0x00 DNA packet");
        hasSequencePacket = true;
        if (payload.length >= 1) {
          const prop = payload[0];
          flags.circular = (prop & 0x01) !== 0;
          flags.doubleStranded = (prop & 0x02) !== 0;
          flags.dam = (prop & 0x04) !== 0;
          flags.dcm = (prop & 0x08) !== 0;
          flags.ecoKI = (prop & 0x10) !== 0;
          topology = flags.circular ? "circular" : "linear";
          sequence = decodeLatin1(payload, 1).replace(/\s+/g, "").toUpperCase();
          if (cookie.seqType === 3 || fileExtension(filename) === ".rna" || sequence.includes("U")) {
            moleculeType = "RNA";
          } else {
            moleculeType = flags.doubleStranded ? "dsDNA" : "ssDNA";
          }
        }
        break;
      }
      case 0x01: {
        // Compressed DNA packet (zlib RFC 1950 or [flags: u8][zlib] or raw deflate)
        hasSequencePacket = true;
        if (payload.length >= 2) {
          const isZlibAt = (off: number): boolean =>
            off + 6 <= payload.length &&
            (payload[off] & 0x0f) === 8 &&
            ((payload[off] << 8) + payload[off + 1]) % 31 === 0;

          let prop: number | undefined;
          let seqRawBytes: Uint8Array | undefined;
          const remainingBudget = MAX_SNAPGENE_TOTAL_BYTES - totalDecodedBytes;
          if (remainingBudget <= 0) {
            throw new Error(
              `SnapGene file exceeds maximum cumulative decoded size (${MAX_SNAPGENE_TOTAL_BYTES} bytes)`
            );
          }
          const inflateCap = Math.min(MAX_SNAPGENE_PACKET_INFLATE_BYTES, remainingBudget);

          try {
            if (isZlibAt(0)) {
              const decompressed = inflateZlib(payload, inflateCap);
              if (decompressed.length >= 1 && decompressed[0] < 0x20) {
                prop = decompressed[0];
                seqRawBytes = decompressed.subarray(1);
              } else {
                seqRawBytes = decompressed;
              }
            } else if (isZlibAt(1)) {
              prop = payload[0];
              seqRawBytes = inflateZlib(payload.subarray(1), inflateCap);
            } else {
              const decompressed = inflateRaw(payload, inflateCap);
              if (decompressed.length >= 1 && decompressed[0] < 0x20) {
                prop = decompressed[0];
                seqRawBytes = decompressed.subarray(1);
              } else {
                seqRawBytes = decompressed;
              }
            }
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            if (/maximum|size|exceed/i.test(errMsg)) {
              throw new Error(
                `Failed to decompress SnapGene compressed DNA packet (0x01): ${errMsg}`
              );
            }
            if (sequence.length > 0) {
              // Non-compressed auxiliary 0x01 packet alongside an already-parsed 0x00 DNA packet:
              // preserve verbatim for lossless round-trip instead of aborting.
              trackDecodedBytes(payload.length, "auxiliary 0x01 packet");
              preservedPackets.push({
                packetType: 0x01,
                payloadBase64: bytesToBase64(payload),
              });
              break;
            }
            throw new Error(
              `Failed to decompress SnapGene compressed DNA packet (0x01): ${errMsg}`
            );
          }

          if (!seqRawBytes) {
            throw new Error("Failed to decompress SnapGene compressed DNA packet (0x01)");
          }
          trackDecodedBytes(seqRawBytes.length, "0x01 compressed DNA packet");
            if (prop !== undefined) {
              flags.circular = (prop & 0x01) !== 0;
              flags.doubleStranded = (prop & 0x02) !== 0;
              flags.dam = (prop & 0x04) !== 0;
              flags.dcm = (prop & 0x08) !== 0;
              flags.ecoKI = (prop & 0x10) !== 0;
              topology = flags.circular ? "circular" : "linear";
            }
            sequence = decodeLatin1(seqRawBytes, 0).replace(/\s+/g, "").toUpperCase();
            if (cookie.seqType === 3 || fileExtension(filename) === ".rna" || sequence.includes("U")) {
              moleculeType = "RNA";
            } else {
              moleculeType = flags.doubleStranded ? "dsDNA" : "ssDNA";
            }
        } else {
          throw new Error("Invalid SnapGene compressed DNA packet (0x01): payload too short");
        }
        break;
      }
      case 0x20: {
        // RNA sequence packet
        hasSequencePacket = true;
        if (payload.length >= 1) {
          const prop = payload[0];
          flags.circular = (prop & 0x01) !== 0;
          flags.doubleStranded = (prop & 0x02) !== 0;
          topology = flags.circular ? "circular" : "linear";
          sequence = decodeLatin1(payload, 1).replace(/\s+/g, "").toUpperCase();
          moleculeType = "RNA";
        }
        break;
      }
      case 0x15: {
        // Protein sequence packet
        hasSequencePacket = true;
        if (payload.length >= 1) {
          const prop = payload[0];
          flags.circular = (prop & 0x01) !== 0;
          topology = flags.circular ? "circular" : "linear";
          sequence = decodeLatin1(payload, 1).replace(/\s+/g, "").toUpperCase();
          moleculeType = "protein";
        }
        break;
      }
      case 0x0a:
        featuresXml = decodeUtf8(payload);
        break;
      case 0x05:
        primersXml = decodeUtf8(payload);
        break;
      case 0x06:
        notesXml = decodeUtf8(payload);
        break;
      case 0x07: {
        // SnapGene v6+ stores 0x07 HistoryTree as XZ-compressed XML (magic FD 37 7A 58 5A 00).
        // Preserve binary/XZ 0x07 verbatim so writeSnapGene never destroys it and orphans 0x0b blobs.
        const isXz =
          payload.length >= 6 &&
          payload[0] === 0xfd &&
          payload[1] === 0x37 &&
          payload[2] === 0x7a &&
          payload[3] === 0x58 &&
          payload[4] === 0x5a &&
          payload[5] === 0x00;
        if (isXz) {
          preservedPackets.push({
            packetType,
            payloadBase64: bytesToBase64(payload),
          });
        } else {
          const decoded = decodeUtf8(payload);
          if (decoded.includes("<HistoryTree") || decoded.includes("<Node")) {
            historyXml = decoded;
          } else {
            preservedPackets.push({
              packetType,
              payloadBase64: bytesToBase64(payload),
            });
          }
        }
        break;
      }
      case 0x11: {
        // Real SnapGene packet 0x11 is `<AlignableSequences>` XML; synthetic tests may also pass `<Primers>` XML.
        const text = decodeUtf8(payload);
        if (text.includes("<AlignableSequences")) {
          alignmentsXml = text;
          preservedPackets.push({
            packetType,
            payloadBase64: bytesToBase64(payload),
          });
        } else if (text.includes("<Primer")) {
          oligosXml = text;
        } else {
          preservedPackets.push({
            packetType,
            payloadBase64: bytesToBase64(payload),
          });
        }
        break;
      }
      case 0x10: {
        // Real SnapGene packet 0x10 is binary ZTR aligned trace data; avoid UTF-8 decoding binary bytes.
        if (payload.length > 0 && payload[0] === 0x3c /* '<' */) {
          const text = decodeUtf8(payload);
          if (text.includes("<AlignableSequences") || text.includes("<Sequence ")) {
            alignmentsXml = text;
          }
        }
        preservedPackets.push({
          packetType,
          payloadBase64: bytesToBase64(payload),
        });
        break;
      }
      case 0x14: {
        // CustomDNAColors / auxiliary XML: parse alignments if present AND preserve verbatim
        const text = decodeUtf8(payload);
        if (text.includes("<AlignableSequences") || text.includes("<Sequence ")) {
          alignmentsXml = text;
        }
        preservedPackets.push({
          packetType,
          payloadBase64: bytesToBase64(payload),
        });
        break;
      }
      default: {
        // Preserve 0x0B History Node blobs and all unknown/auxiliary packets verbatim!
        if (!REGENERATED_PACKETS.has(packetType)) {
          preservedPackets.push({
            packetType,
            payloadBase64: bytesToBase64(payload),
          });
        }
        break;
      }
    }
  }

  if (!hasSequencePacket) {
    throw new Error(
      "Invalid SnapGene file: missing required sequence packet (0x00, 0x01, 0x20, or 0x15)"
    );
  }

  const notes = notesXml ? decodeNotesXml(notesXml) : { tags: [] as string[], useCustomMapLabel: true };
  const name =
    (notes.useCustomMapLabel !== false ? notes.customMapLabel : undefined) ||
    fileStem(filename) ||
    "SnapGene Construct";
  const sourceFormat: SourceFormat =
    moleculeType === "protein" ? ("prot" as SourceFormat) : "dna";

  const construct = createBaseConstruct({
    id: notes.uuid || makeSlugId("sg", name),
    name,
    description: notes.description,
    sequence,
    topology,
    moleculeType,
    sourceFormat,
    createdAt: notes.createdAt,
    updatedAt: notes.updatedAt,
    tags: [...notes.tags],
  });

  construct.metadata.methylation = {
    dam: flags.dam,
    dcm: flags.dcm,
    cpg: false,
  };
  if (flags.ecoKI && !construct.metadata.tags.includes(ECOKI_TAG)) {
    construct.metadata.tags.push(ECOKI_TAG);
  }
  if (notes.confirmedExperimentally) {
    construct.metadata.inventory = {
      ...(construct.metadata.inventory ?? {}),
      sequenceVerified: "verified",
    };
  }
  if (notes.notesText) {
    construct.metadata.customFields = {
      ...(construct.metadata.customFields ?? {}),
      snapgene_comments: notes.notesText,
    };
  }
  if (preservedPackets.length > 0) {
    construct.metadata.preservedSnapGenePackets = preservedPackets;
  }

  if (featuresXml) {
    construct.features = decodeFeaturesXml(
      featuresXml,
      sequence.length,
      topology === "circular"
    );
  }
  if (primersXml) {
    construct.primers = decodePrimersXml(primersXml, sequence.length);
  }
  if (oligosXml) {
    const extraPrimers = decodePrimersXml(oligosXml, sequence.length);
    const seen = new Set(
      construct.primers.map((p) => `${p.name}::${p.sequence}::${p.start}::${p.end}::${p.strand}`)
    );
    for (const ep of extraPrimers) {
      const key = `${ep.name}::${ep.sequence}::${ep.start}::${ep.end}::${ep.strand}`;
      if (!seen.has(key)) {
        seen.add(key);
        construct.primers.push(ep);
      }
    }
  }
  if (historyXml) {
    construct.history = decodeHistoryTreeXml(historyXml);
  }
  if (alignmentsXml) {
    construct.alignments = decodeAlignmentsXml(alignmentsXml);
  }

  return { construct, cookie, flags, packetTypesSeen };
}

/** Parse a SnapGene binary file (`.dna`, `.rna`, `.prot`, `.ftrs`) into a canonical `Construct`. */
export function parseSnapGene(
  input: Uint8Array | ArrayBuffer,
  filename?: string
): Construct {
  return parseSnapGeneDetailed(input, filename).construct;
}

// ============================================================================
// Main SnapGene Binary Writer
// ============================================================================

function makeTlvPacket(packetType: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  const view = new DataView(out.buffer);
  out[0] = packetType & 0xff;
  view.setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

function encodeFeaturesXml(construct: Construct): string {
  const lines: string[] = ['<Features nextValidID="1">'];
  for (let i = 0; i < construct.features.length; i++) {
    const f = construct.features[i];
    const dir = strandToSnapGeneDir(f.strand);
    const color = resolveColor(f.color, f.type);
    lines.push(
      `  <Feature id="${i}" name="${escapeXml(f.name)}" type="${escapeXml(f.type)}" directionality="${dir}" allowSegmentOverlaps="0">`
    );
    const seqLen = construct.sequence.length;
    const isCircular = construct.topology === "circular";
    for (const seg of f.segments) {
      if (isCircular && seqLen > 0 && seg.start > seg.end && seg.end > 0) {
        lines.push(
          `    <Segment range="${seg.start + 1}-${seqLen}" color="${escapeXml(color)}" type="standard"/>`
        );
        lines.push(
          `    <Segment range="1-${seg.end}" color="${escapeXml(color)}" type="standard"/>`
        );
      } else {
        const start1 = seg.start + 1;
        const end1 = Math.max(start1, seg.end);
        lines.push(
          `    <Segment range="${start1}-${end1}" color="${escapeXml(color)}" type="standard"/>`
        );
      }
    }

    // Emit current f.notes, f.label, and f.translationTable FIRST so stale f.qualifiers
    // never overwrite user edits on roundtrip.
    const emittedKeys = new Set<string>(["_gb_key"]);
    if (f.notes !== undefined) {
      emittedKeys.add("note");
      if (f.notes.length > 0) {
        lines.push(`    <Q name="note"><V text="${escapeXml(f.notes)}"/></Q>`);
      }
    }
    if (f.label !== undefined) {
      emittedKeys.add("label");
      if (f.label.length > 0) {
        lines.push(`    <Q name="label"><V text="${escapeXml(f.label)}"/></Q>`);
      }
    }
    if (f.translationTable !== undefined) {
      emittedKeys.add("transl_table");
      lines.push(
        `    <Q name="transl_table"><V int="${f.translationTable}"/></Q>`
      );
    }
    if (f.qualifiers) {
      for (const [k, vals] of Object.entries(f.qualifiers)) {
        if (k.startsWith("_") || emittedKeys.has(k) || !vals || vals.length === 0) continue;
        emittedKeys.add(k);
        const vTags = vals
          .map((v) => `<V text="${escapeXml(v)}"/>`)
          .join("");
        lines.push(`    <Q name="${escapeXml(k)}">${vTags}</Q>`);
      }
    }

    lines.push("  </Feature>");
  }
  lines.push("</Features>");
  return lines.join("\n");
}

function encodePrimersXml(
  primers: Primer[],
  seqLen = 0,
  circular = false
): string {
  // Group multi-binding-site entries sharing the same (name, sequence) into one <Primer>
  const grouped = new Map<string, Primer[]>();
  for (const p of primers) {
    const key = `${p.name}\0${p.sequence}`;
    const list = grouped.get(key);
    if (list) list.push(p);
    else grouped.set(key, [p]);
  }

  const lines: string[] = ['<Primers>'];
  for (const group of grouped.values()) {
    const first = group[0];
    // SnapGene <BindingSite location="s-e"> and hybridizedRange are 0-based inclusive
    const firstStart0 = Math.max(0, first.start);
    const firstWrap = circular && seqLen > 0 && first.start > first.end && first.end > 0;
    const firstEnd0 = firstWrap ? first.end - 1 : Math.max(firstStart0, first.end - 1);
    const attrs = [
      `name="${escapeXml(first.name)}"`,
      `sequence="${escapeXml(first.sequence)}"`,
      `hybridizedRange="${firstStart0}-${firstEnd0}"`,
      first.color ? `color="${escapeXml(first.color)}"` : "",
      first.notes ? `description="${escapeXml(first.notes)}"` : "",
      first.tm !== undefined ? `meltingTemperature="${first.tm.toFixed(1)}"` : "",
    ]
      .filter(Boolean)
      .join(" ");

    lines.push(`  <Primer ${attrs}>`);
    for (const p of group) {
      const boundStrand = p.strand === -1 ? "1" : "0";
      const start0 = Math.max(0, p.start);
      const isWrapping = circular && seqLen > 0 && p.start > p.end && p.end > 0;
      const end0 = isWrapping ? p.end - 1 : Math.max(start0, p.end - 1);
      const annealed =
        p.tailLength && p.tailLength > 0 && p.tailLength < p.sequence.length
          ? p.sequence.slice(p.tailLength)
          : p.sequence;
      const siteTm =
        p.tm !== undefined ? ` meltingTemperature="${p.tm.toFixed(1)}"` : "";
      lines.push(
        `    <BindingSite location="${start0}-${end0}" boundStrand="${boundStrand}" annealedBases="${escapeXml(annealed)}"${siteTm}/>`
      );
    }
    lines.push("  </Primer>");
  }
  lines.push("</Primers>");
  return lines.join("\n");
}

function encodeNotesXml(construct: Construct): string {
  const lines: string[] = ["<Notes>"];
  lines.push(`  <UUID>${escapeXml(construct.id)}</UUID>`);
  lines.push(`  <Type>Synthetic</Type>`);
  lines.push(
    `  <ConfirmedExperimentally>${construct.metadata.inventory?.sequenceVerified === "verified" ? "1" : "0"}</ConfirmedExperimentally>`
  );
  lines.push(`  <Created>${escapeXml(construct.metadata.createdAt)}</Created>`);
  lines.push(`  <LastModified>${escapeXml(construct.metadata.updatedAt)}</LastModified>`);
  lines.push(`  <CustomMapLabel>${escapeXml(construct.name)}</CustomMapLabel>`);
  lines.push(`  <UseCustomMapLabel>1</UseCustomMapLabel>`);
  if (construct.description) {
    lines.push(`  <Description>${escapeXml(construct.description)}</Description>`);
  }
  const sgComments = construct.metadata.customFields?.snapgene_comments;
  if (sgComments) {
    lines.push(`  <Comments>${escapeXml(sgComments)}</Comments>`);
  }
  lines.push("</Notes>");
  return lines.join("\n");
}

function encodeHistoryTreeXml(construct: Construct): string {
  const lines: string[] = ["<HistoryTree>"];
  for (let i = 0; i < construct.history.length; i++) {
    const h = construct.history[i];
    const attrs = [
      `ID="${escapeXml(h.id.replace(/^sg-node-/, ""))}"`,
      `name="${escapeXml(construct.name)}"`,
      `type="${construct.moleculeType === "protein" ? "Protein" : construct.moleculeType === "RNA" ? "RNA" : "DNA"}"`,
      `seqLen="${construct.sequence.length}"`,
      `operation="${escapeXml(h.operation)}"`,
      `timestamp="${escapeXml(h.timestamp)}"`,
      `summary="${escapeXml(h.summary)}"`,
    ].join(" ");
    lines.push(`  <Node ${attrs}>`);
    const parentCount = Math.max(h.parentIds.length, h.parentNames?.length ?? 0);
    for (let pi = 0; pi < parentCount; pi++) {
      const pid = h.parentIds[pi];
      const pname = h.parentNames?.[pi];
      const inpAttrs = [
        pid ? `refID="${escapeXml(pid.replace(/^sg-node-/, ""))}"` : "",
        pname ? `name="${escapeXml(pname)}"` : "",
      ]
        .filter(Boolean)
        .join(" ");
      if (inpAttrs) {
        lines.push(`    <InputSeq ${inpAttrs}/>`);
      }
    }
    if (h.sourceSpans && h.sourceSpans.length > 0) {
      for (const sp of h.sourceSpans) {
        const spanAttrs = [
          `parentId="${escapeXml(sp.parentId)}"`,
          `parentName="${escapeXml(sp.parentName)}"`,
          `parentStart="${sp.parentStart}"`,
          `parentEnd="${sp.parentEnd}"`,
          `childStart="${sp.childStart}"`,
          `childEnd="${sp.childEnd}"`,
          sp.inverted ? 'inverted="1"' : "",
          sp.color ? `color="${escapeXml(sp.color)}"` : "",
        ]
          .filter(Boolean)
          .join(" ");
        lines.push(`    <SourceSpan ${spanAttrs}/>`);
      }
    }
    if (h.enzymesUsed && h.enzymesUsed.length > 0) {
      lines.push("    <Enzymes>");
      for (const e of h.enzymesUsed) {
        lines.push(`      <Enzyme name="${escapeXml(e)}"/>`);
      }
      lines.push("    </Enzymes>");
    }
    if (h.primersUsed && h.primersUsed.length > 0) {
      lines.push("    <Oligos>");
      for (const p of h.primersUsed) {
        lines.push(`      <Oligo name="${escapeXml(p)}"/>`);
      }
      lines.push("    </Oligos>");
    }
    lines.push("  </Node>");
  }
  lines.push("</HistoryTree>");
  return lines.join("\n");
}

/**
 * Serialize a canonical `Construct` into a SnapGene binary file (`.dna`, `.rna`, `.prot`, or `.ftrs`).
 * Re-emits any untouched `metadata.preservedSnapGenePackets` byte-for-byte for lossless roundtrip.
 */
export function writeSnapGene(
  construct: Construct,
  options: SnapGeneWriteOptions = {}
): Uint8Array {
  const inferredFormat =
    options.format ??
    (construct.moleculeType === "protein"
      ? "prot"
      : construct.moleculeType === "RNA"
        ? "rna"
        : "dna");

  if (
    construct.moleculeType === "protein" &&
    (inferredFormat === "dna" || inferredFormat === "rna")
  ) {
    throw new Error(
      `Cannot write protein construct "${construct.name}" as SnapGene .${inferredFormat} format; use format "prot" (.prot) instead.`
    );
  }
  if (construct.moleculeType !== "protein" && inferredFormat === "prot") {
    throw new Error(
      `Cannot write ${construct.moleculeType} construct "${construct.name}" as SnapGene .prot format.`
    );
  }

  const seqType =
    inferredFormat === "prot" ? 2 : inferredFormat === "rna" ? 3 : 1;
  const exportVersion = options.exportVersion ?? 14;
  const importVersion = options.importVersion ?? 4;

  // 1. Cookie packet (0x09, 14 bytes payload -> 19 bytes total)
  const cookiePayload = new Uint8Array(14);
  const magicBytes = encodeUtf8(SNAPGENE_MAGIC);
  cookiePayload.set(magicBytes, 0);
  const cookieView = new DataView(cookiePayload.buffer);
  cookieView.setUint16(8, seqType, false);
  cookieView.setUint16(10, exportVersion, false);
  cookieView.setUint16(12, importVersion, false);

  const packets: Uint8Array[] = [makeTlvPacket(0x09, cookiePayload)];

  // 2. Sequence packet (0x00 DNA, 0x20 RNA, 0x15 Protein)
  const seqBytes = encodeUtf8(construct.sequence.toUpperCase());
  const seqPayload = new Uint8Array(1 + seqBytes.length);
  let flagsByte = 0;
  if (construct.topology === "circular") flagsByte |= 0x01;
  if (construct.moleculeType === "dsDNA") flagsByte |= 0x02;
  if (construct.metadata.methylation.dam) flagsByte |= 0x04;
  if (construct.metadata.methylation.dcm) flagsByte |= 0x08;
  const ecoKI =
    options.ecoKI ?? construct.metadata.tags.includes(ECOKI_TAG);
  if (ecoKI) flagsByte |= 0x10;
  seqPayload[0] = flagsByte;
  seqPayload.set(seqBytes, 1);

  const seqPacketType =
    inferredFormat === "prot" ? 0x15 : inferredFormat === "rna" ? 0x20 : 0x00;
  packets.push(makeTlvPacket(seqPacketType, seqPayload));

  // 3. Features XML (0x0A)
  if (construct.features.length > 0) {
    packets.push(makeTlvPacket(0x0a, encodeUtf8(encodeFeaturesXml(construct))));
  }

  // 4. Primers XML (0x05)
  if (construct.primers.length > 0) {
    packets.push(
      makeTlvPacket(
        0x05,
        encodeUtf8(
          encodePrimersXml(
            construct.primers,
            construct.sequence.length,
            construct.topology === "circular"
          )
        )
      )
    );
  }

  // 5. Notes XML (0x06)
  packets.push(makeTlvPacket(0x06, encodeUtf8(encodeNotesXml(construct))));

  // 6. History Tree XML (0x07) — if construct.history is empty, preserve any opaque/XZ 0x07 packet verbatim
  const regeneratedHistory = construct.history.length > 0;
  if (regeneratedHistory) {
    packets.push(makeTlvPacket(0x07, encodeUtf8(encodeHistoryTreeXml(construct))));
  }

  // 7. Re-emit preserved unknown/auxiliary packets verbatim for lossless roundtrip
  const preserved = construct.metadata.preservedSnapGenePackets;
  if (preserved && preserved.length > 0) {
    for (const pkt of preserved) {
      if (pkt.packetType === 0x07 && !regeneratedHistory) {
        packets.push(makeTlvPacket(pkt.packetType, base64ToBytes(pkt.payloadBase64)));
        continue;
      }
      if (REGENERATED_PACKETS.has(pkt.packetType)) continue;
      packets.push(makeTlvPacket(pkt.packetType, base64ToBytes(pkt.payloadBase64)));
    }
  }

  return concatBytes(packets);
}

// ============================================================================
// SnapGene Custom Common Features (.ftrs) Codec
// ============================================================================

/**
 * Parse a SnapGene `customCommonFeatures.ftrs` binary file into individual
 * 5'→3' sense feature library entries ready for auto-annotation.
 */
export function parseSnapGeneFtrs(
  input: Uint8Array | ArrayBuffer,
  sourceFile = "customCommonFeatures.ftrs"
): SnapGeneCommonFeature[] {
  const construct = parseSnapGene(input, sourceFile);
  const isProt = construct.moleculeType === "protein";
  const isRna = construct.moleculeType === "RNA";
  const molType: "DNA" | "RNA" | "protein" = isProt ? "protein" : isRna ? "RNA" : "DNA";
  const entries: SnapGeneCommonFeature[] = [];

  for (let i = 0; i < construct.features.length; i++) {
    const f = construct.features[i];
    let slice = "";
    for (const seg of f.segments) {
      slice += construct.sequence.slice(seg.start, seg.end);
    }
    if (!slice) continue;
    // Normalize reverse-strand nucleotide features to 5'->3' sense motif
    const senseSeq =
      !isProt && f.strand === -1 ? reverseComplement(slice, isRna) : slice;

    entries.push({
      id: makeSlugId("sg-ftr", f.name, i),
      name: f.name,
      type: f.type,
      sequence: senseSeq.toUpperCase(),
      moleculeType: molType,
      strand: f.strand,
      color: resolveColor(f.color, f.type),
      ...(f.notes ? { notes: f.notes } : {}),
      ...(f.qualifiers ? { qualifiers: f.qualifiers } : {}),
      sourceFile,
    });
  }

  return entries;
}

/**
 * Serialize a list of custom common features into a valid SnapGene `.ftrs` binary file.
 */
export function writeSnapGeneFtrs(
  entries: Array<{
    name: string;
    type: FeatureType;
    sequence: string;
    strand?: Strand;
    color?: string;
    notes?: string;
    qualifiers?: Record<string, string[]>;
  }>
): Uint8Array {
  let concatSeq = "";
  const features: Feature[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const cleanSeq = entry.sequence.replace(/\s+/g, "").toUpperCase();
    if (!cleanSeq) continue;
    const strand: Strand = entry.strand ?? 1;
    const storedSeq = strand === -1 ? reverseComplement(cleanSeq) : cleanSeq;
    const start = concatSeq.length;
    concatSeq += storedSeq;
    const end = concatSeq.length;

    features.push({
      id: makeSlugId("ftr", entry.name, i),
      name: entry.name,
      type: entry.type,
      segments: [{ start, end }],
      strand,
      color: resolveColor(entry.color, entry.type),
      ...(entry.notes ? { notes: entry.notes } : {}),
      ...(entry.qualifiers ? { qualifiers: entry.qualifiers } : {}),
    });
  }

  const construct = createBaseConstruct({
    id: "snapgene-custom-common-features",
    name: "Custom Common Features",
    sequence: concatSeq,
    topology: "linear",
    moleculeType: "dsDNA",
    sourceFormat: "dna",
  });
  construct.features = features;

  return writeSnapGene(construct, { format: "ftrs" });
}
