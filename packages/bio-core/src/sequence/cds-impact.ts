/**
 * Live CDS edit impact analyzer: checks every overlapping coding feature before and after
 * a proposed sequence replacement / insertion / deletion to flag frameshifts, premature
 * stop codons (nonsense), in-frame indels, missense, and silent mutations before applying.
 */

import type { Construct, Feature, FeatureSegment } from "../types/construct";
import { cleanPastedDna, normalizeSequence, usesUracilAlphabet } from "./iupac";
import { replaceRange } from "./operations";
import {
  extractFeatureSequence,
  getFeatureCodonStartFrame,
  getGeneticCode,
  translateDna,
} from "./translation";

export type CdsEditImpactKind =
  | "none"
  | "silent"
  | "missense"
  | "nonsense"
  | "in_frame_indel"
  | "frameshift"
  | "start_loss"
  | "stop_loss"
  | "splice_site";

export interface CdsEditImpact {
  featureId: string;
  featureName: string;
  impact: CdsEditImpactKind;
  /** Net change in coding sequence length (bp) for this feature (`newLen - oldLen`). */
  deltaBp: number;
  /** Human-readable impact summary for UI banners and tooltips. */
  summary: string;
  /** True if the edit introduces a new premature stop codon (`*`) before the terminal stop. */
  introducesPrematureStop: boolean;
  /** Alias for `introducesPrematureStop`. */
  prematureStop: boolean;
  /** True when the edit shifts the coding reading frame (`deltaBp % 3 !== 0`). */
  frameshift: boolean;
  /** Original translated protein length in aa (excluding terminal stop codon). */
  oldAaLength: number;
  /** Resulting translated protein length in aa (up to first stop codon or end). */
  newAaLength: number;
}

export interface CdsEditImpactReport {
  severity: "ok" | "warning" | "danger";
  affectedFeatures: CdsEditImpact[];
  /** Alias for `affectedFeatures`. */
  impacts: CdsEditImpact[];
}

function isEvaluatedCodingFeature(feature: Feature): boolean {
  if (feature.type === "CDS") return true;
  if (feature.type === "reporter") return true;
  if (
    (feature.type === "gene" || feature.type === "resistance") &&
    feature.translationTable !== undefined
  ) {
    return true;
  }
  return false;
}

function expandSegments(segments: readonly FeatureSegment[], seqLen: number): FeatureSegment[] {
  const out: FeatureSegment[] = [];
  if (seqLen === 0) return out;
  for (const seg of segments) {
    if (seg.start <= seg.end) {
      const s = Math.max(0, Math.min(seqLen, seg.start));
      const e = Math.max(0, Math.min(seqLen, seg.end));
      if (e > s) out.push({ start: s, end: e });
    } else {
      if (seg.start < seqLen) out.push({ start: seg.start, end: seqLen });
      if (seg.end > 0) out.push({ start: 0, end: Math.min(seqLen, seg.end) });
    }
  }
  return out;
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

function extractFeatureCodingSequence(construct: Construct, feature: Feature): string {
  return extractFeatureSequence(construct, feature).toUpperCase();
}

interface IntronSpliceSite {
  start: number;
  end: number;
  role: "donor" | "acceptor";
  expectedCanonical: readonly string[];
}

function getCanonicalSpliceSites(feature: Feature, seqLen: number): IntronSpliceSite[] {
  if (feature.segments.length < 2 || seqLen < 4) return [];
  const segs = expandSegments(feature.segments, seqLen);
  if (segs.length < 2) return [];
  const sorted = [...segs].sort((a, b) => a.start - b.start);
  const sites: IntronSpliceSite[] = [];
  for (let i = 0; i + 1 < sorted.length; i++) {
    const intronStart = sorted[i].end;
    const intronEnd = sorted[i + 1].start;
    if (intronEnd - intronStart < 4) continue;
    if (feature.strand === -1) {
      // On -1 strand: genomic intron start is 3' acceptor (CT = RC of AG), intron end is 5' donor (AC/GC = RC of GT/GC)
      sites.push({
        start: intronStart,
        end: intronStart + 2,
        role: "acceptor",
        expectedCanonical: ["CT"],
      });
      sites.push({
        start: intronEnd - 2,
        end: intronEnd,
        role: "donor",
        expectedCanonical: ["AC", "GC"],
      });
    } else {
      sites.push({
        start: intronStart,
        end: intronStart + 2,
        role: "donor",
        expectedCanonical: ["GT", "GC"],
      });
      sites.push({
        start: intronEnd - 2,
        end: intronEnd,
        role: "acceptor",
        expectedCanonical: ["AG"],
      });
    }
  }
  return sites;
}

function isIncompleteStopPrefix(
  tail: string,
  stopCodons: ReadonlySet<string>,
): boolean {
  if (tail.length !== 1 && tail.length !== 2) return false;
  for (const stop of stopCodons) {
    if (stop.startsWith(tail)) return true;
  }
  return false;
}

function featureWrapsOrigin(feature: Feature, seqLen: number): boolean {
  if (seqLen === 0) return false;
  const segs = feature.segments;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg.start > seg.end && seg.start < seqLen && seg.end > 0) {
      return true;
    }
    if (
      i + 1 < segs.length &&
      seg.start <= seg.end &&
      segs[i + 1].start <= segs[i + 1].end &&
      seg.end === seqLen &&
      segs[i + 1].start === 0
    ) {
      return true;
    }
  }
  return false;
}

function segmentOverlapsEdit(
  seg: FeatureSegment,
  editStart: number,
  editEnd: number,
  seqLen: number,
  isCircular: boolean,
): boolean {
  if (editStart === editEnd) {
    // Pure insertion: strictly interior to the coding segment affects its reading frame/sequence
    return editStart > seg.start && editStart < seg.end;
  }
  if (isCircular && editStart > editEnd) {
    // Wrap-around edit covers [editStart, seqLen) and [0, editEnd)
    return (editStart < seg.end && seqLen > seg.start) || (0 < seg.end && editEnd > seg.start);
  }
  return editStart < seg.end && editEnd > seg.start;
}

function countProteinDifferences(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length);
  let diffs = Math.abs(a.length - b.length);
  for (let i = 0; i < minLen; i++) {
    if (a[i] !== b[i]) diffs++;
  }
  return diffs;
}

function formatSigned(n: number): string {
  return n >= 0 ? `+${n}` : `${n}`;
}

/**
 * Analyze the coding-sequence impact of replacing `[start, end)` with `replacementSeq`
 * (covers replacements, pure insertions when `start === end`, and deletions when `replacementSeq === ""`).
 */
export function checkEditCdsImpact(
  construct: Construct,
  start: number,
  end: number,
  replacementSeq: string,
): CdsEditImpactReport {
  const seqLen = construct.sequence.length;
  const isCircular = construct.topology === "circular";

  const cleanRep = usesUracilAlphabet(construct)
    ? normalizeSequence(replacementSeq, "RNA")
    : cleanPastedDna(replacementSeq, true).sequence;

  let editStart: number;
  let editEnd: number;
  if (isCircular && seqLen > 0) {
    if (start === end) {
      editStart = start === seqLen ? seqLen : mod(start, seqLen);
      editEnd = editStart;
    } else if (start < end && end - start >= seqLen) {
      editStart = 0;
      editEnd = seqLen;
    } else {
      editStart = mod(start, seqLen);
      editEnd = end === seqLen ? seqLen : mod(end, seqLen);
    }
  } else {
    editStart = Math.max(0, Math.min(seqLen, start));
    editEnd = Math.max(0, Math.min(seqLen, end));
  }

  const overlapping: Feature[] = [];
  const spliceAffected = new Map<string, { feature: Feature; roles: Set<"donor" | "acceptor"> }>();

  for (const f of construct.features) {
    if (!isEvaluatedCodingFeature(f)) continue;
    const segs = expandSegments(f.segments, seqLen);
    const originInsertionInterior =
      isCircular &&
      editStart === editEnd &&
      (editStart === 0 || editStart === seqLen) &&
      featureWrapsOrigin(f, seqLen);
    const overlapsCoding =
      originInsertionInterior ||
      segs.some((seg) => segmentOverlapsEdit(seg, editStart, editEnd, seqLen, isCircular));
    if (overlapsCoding) {
      overlapping.push(f);
    } else {
      const spliceSites = getCanonicalSpliceSites(f, seqLen);
      const seqDna = construct.sequence.toUpperCase().replace(/U/g, "T");
      for (const site of spliceSites) {
        const dinuc = seqDna.slice(site.start, site.end);
        if (!site.expectedCanonical.includes(dinuc)) continue;
        if (segmentOverlapsEdit({ start: site.start, end: site.end }, editStart, editEnd, seqLen, isCircular)) {
          let entry = spliceAffected.get(f.id);
          if (!entry) {
            entry = { feature: f, roles: new Set() };
            spliceAffected.set(f.id, entry);
          }
          entry.roles.add(site.role);
        }
      }
    }
  }

  if (overlapping.length === 0 && spliceAffected.size === 0) {
    return {
      severity: "ok",
      affectedFeatures: [],
      impacts: [],
    };
  }

  const editedConstruct = replaceRange(construct, editStart, editEnd, cleanRep);
  const editedById = new Map<string, Feature>();
  for (const f of editedConstruct.features) {
    editedById.set(f.id, f);
  }

  const affectedFeatures: CdsEditImpact[] = [];

  for (const f of overlapping) {
    const table = f.translationTable ?? 1;
    const code = getGeneticCode(table);
    const frame = getFeatureCodonStartFrame(f);
    const oldCds = extractFeatureCodingSequence(construct, f);
    const updatedFeature = editedById.get(f.id);
    const newCds = updatedFeature ? extractFeatureCodingSequence(editedConstruct, updatedFeature) : "";

    const oldCdsDna = oldCds.replace(/U/g, "T");
    const newCdsDna = newCds.replace(/U/g, "T");
    const deltaBp = newCds.length - oldCds.length;
    const convertStart = frame === 0;
    const oldProteinRaw = translateDna(oldCdsDna, {
      table,
      frame,
      includeStopSymbol: true,
      convertStartCodonToM: convertStart,
    });
    const newProteinRaw = translateDna(newCdsDna, {
      table,
      frame,
      includeStopSymbol: true,
      convertStartCodonToM: convertStart,
    });

    const oldHasTerminalStop = oldProteinRaw.endsWith("*");
    const oldFirstStop = oldProteinRaw.indexOf("*");
    const oldAaLength = oldFirstStop !== -1 ? oldFirstStop : oldProteinRaw.length;
    const oldHadInternalStop =
      oldFirstStop !== -1 && oldFirstStop < oldProteinRaw.length - 1;

    const newHasTerminalStop = newProteinRaw.endsWith("*");
    const newFirstStop = newProteinRaw.indexOf("*");
    const newAaLength = newFirstStop !== -1 ? newFirstStop : newProteinRaw.length;
    const newHasInternalStop =
      newFirstStop !== -1 && newFirstStop < newProteinRaw.length - 1;

    const frameshift = newCds.length > 0 && Math.abs(deltaBp) % 3 !== 0;

    // A premature stop is introduced if a stop codon now appears before the end of the translated
    // ORF (and wasn't already present at or before that codon) or truncates the original protein.
    const introducesPrematureStop =
      newCds.length > 0 &&
      newFirstStop !== -1 &&
      ((newHasInternalStop && (!oldHadInternalStop || newFirstStop < oldFirstStop)) ||
        (newFirstStop < oldAaLength && (!oldHasTerminalStop || newFirstStop < newProteinRaw.length - 1)));

    const oldStartCodon = frame === 0 && oldCdsDna.length >= 3 ? oldCdsDna.slice(0, 3) : "";
    const newStartCodon = frame === 0 && newCdsDna.length >= 3 ? newCdsDna.slice(0, 3) : "";
    const startLost =
      frame === 0 &&
      oldStartCodon.length === 3 &&
      code.startCodons.has(oldStartCodon) &&
      (newStartCodon.length < 3 || !code.startCodons.has(newStartCodon));

    const oldRem = (oldCdsDna.length - frame) % 3;
    const newRem = (newCdsDna.length - frame) % 3;
    const oldTail = oldRem > 0 ? oldCdsDna.slice(oldCdsDna.length - oldRem) : "";
    const newTail = newRem > 0 ? newCdsDna.slice(newCdsDna.length - newRem) : "";
    const incompleteStopLost =
      !oldHasTerminalStop &&
      !oldHadInternalStop &&
      oldRem > 0 &&
      isIncompleteStopPrefix(oldTail, code.stopCodons) &&
      !newHasTerminalStop &&
      (!isIncompleteStopPrefix(newTail, code.stopCodons) || newRem !== oldRem);

    const terminalStopLost =
      (oldHasTerminalStop && !oldHadInternalStop && !newHasTerminalStop && !introducesPrematureStop) ||
      incompleteStopLost;

    let impact: CdsEditImpactKind;
    let summary: string;

    if (newCds.length === 0) {
      impact = "frameshift";
      summary = `${f.name}: entire coding sequence deleted (${formatSigned(deltaBp)} bp)`;
    } else if (frameshift) {
      impact = "frameshift";
      summary = `${f.name}: frameshift (${formatSigned(deltaBp)} bp)${
        introducesPrematureStop ? ` — premature stop (*) at aa ${newFirstStop + 1}` : ""
      }`;
    } else if (startLost) {
      impact = "start_loss";
      summary = `${f.name}: start codon lost (${oldStartCodon} → ${newStartCodon || "deleted"})`;
    } else if (deltaBp !== 0) {
      const deltaAa = deltaBp / 3;
      if (introducesPrematureStop) {
        impact = "nonsense";
        summary = `${f.name}: in-frame ${deltaBp > 0 ? "insertion" : "deletion"} (${formatSigned(deltaBp)} bp) introduces premature stop (*) at aa ${newFirstStop + 1}`;
      } else if (terminalStopLost) {
        impact = "stop_loss";
        summary = `${f.name}: terminal stop codon lost (${formatSigned(deltaBp)} bp)`;
      } else {
        impact = "in_frame_indel";
        summary = `${f.name}: in-frame ${deltaBp > 0 ? "insertion" : "deletion"} (${formatSigned(deltaBp)} bp / ${formatSigned(deltaAa)} aa)`;
      }
    } else if (newCdsDna === oldCdsDna) {
      impact = "none";
      summary = `${f.name}: no sequence change`;
    } else if (terminalStopLost) {
      impact = "stop_loss";
      summary = incompleteStopLost
        ? `${f.name}: incomplete terminal stop codon lost (${oldTail} → ${newTail || "changed"})`
        : `${f.name}: stop-loss mutation — disrupts terminal stop codon`;
    } else if (newProteinRaw === oldProteinRaw) {
      impact = "silent";
      summary = `${f.name}: silent (synonymous) substitution`;
    } else if (introducesPrematureStop) {
      impact = "nonsense";
      summary = `${f.name}: nonsense mutation — introduces premature stop (*) at aa ${newFirstStop + 1}`;
    } else {
      impact = "missense";
      const aaDiffs = countProteinDifferences(oldProteinRaw, newProteinRaw);
      summary = `${f.name}: missense mutation (${aaDiffs} aa changed)`;
    }

    affectedFeatures.push({
      featureId: f.id,
      featureName: f.name,
      impact,
      deltaBp,
      summary,
      introducesPrematureStop,
      prematureStop: introducesPrematureStop,
      frameshift,
      oldAaLength,
      newAaLength,
    });
  }

  for (const { feature: f, roles } of spliceAffected.values()) {
    const updatedFeature = editedById.get(f.id);
    if (!updatedFeature) continue;
    const oldSites = getCanonicalSpliceSites(f, seqLen);
    const newSites = getCanonicalSpliceSites(updatedFeature, editedConstruct.sequence.length);
    const oldSeqDna = construct.sequence.toUpperCase().replace(/U/g, "T");
    const newSeqDna = editedConstruct.sequence.toUpperCase().replace(/U/g, "T");
    let disrupted = false;
    for (let i = 0; i < oldSites.length; i++) {
      const os = oldSites[i];
      if (!roles.has(os.role)) continue;
      const oldDinuc = oldSeqDna.slice(os.start, os.end);
      if (!os.expectedCanonical.includes(oldDinuc)) continue;
      const ns = newSites[i];
      const newDinuc = ns ? newSeqDna.slice(ns.start, ns.end) : "";
      if (!ns || !os.expectedCanonical.includes(newDinuc)) {
        disrupted = true;
        break;
      }
    }
    if (!disrupted) continue;
    const table = f.translationTable ?? 1;
    const frame = getFeatureCodonStartFrame(f);
    const oldCds = extractFeatureCodingSequence(construct, f);
    const oldProtein = translateDna(oldCds, { table, frame, includeStopSymbol: true });
    const oldFirstStop = oldProtein.indexOf("*");
    const oldAaLength = oldFirstStop !== -1 ? oldFirstStop : oldProtein.length;
    const roleLabel = Array.from(roles).join("/");
    affectedFeatures.push({
      featureId: f.id,
      featureName: f.name,
      impact: "splice_site",
      deltaBp: 0,
      summary: `${f.name}: canonical splice ${roleLabel} dinucleotide disrupted`,
      introducesPrematureStop: false,
      prematureStop: false,
      frameshift: false,
      oldAaLength,
      newAaLength: oldAaLength,
    });
  }

  let severity: "ok" | "warning" | "danger" = "ok";
  for (const item of affectedFeatures) {
    if (
      item.impact === "frameshift" ||
      item.impact === "nonsense" ||
      item.impact === "start_loss" ||
      item.impact === "stop_loss" ||
      item.impact === "splice_site" ||
      item.introducesPrematureStop
    ) {
      severity = "danger";
      break;
    }
    if (item.impact === "in_frame_indel" || item.impact === "missense") {
      severity = "warning";
    }
  }

  return {
    severity,
    affectedFeatures,
    impacts: affectedFeatures,
  };
}
