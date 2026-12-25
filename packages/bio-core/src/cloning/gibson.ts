/**
 * Gibson / NEBuilder HiFi / In-Fusion seamless multi-fragment assembly engine.
 *
 * Supports 2-12+ fragment circular or linear assembly, automatic tailed PCR
 * primer design via `designPcrPrimers`, tunable overlap length (15-40 bp) and
 * target overlap Tm (48-60°C), junction hairpin/dimer screening, amplicon
 * verification, feature/primer remapping, and provenance DAG tracking.
 */

import type {
  CloningResult,
  GibsonOptions,
  JunctionPreview,
  PrimerOrderEntry,
} from "../types/cloning";
import type {
  Feature,
  HistorySourceSpan,
  Primer,
} from "../types/construct";
import type { ThermoParams } from "../types/thermo";
import { gcContent, reverseComplement } from "../sequence/iupac";
import { designPcrPrimers } from "../thermodynamics/primer-design";
import { analyzeSecondaryStructure } from "../thermodynamics/secondary-structure";
import { calculateTm } from "../thermodynamics/tm";
import { generateBenchProtocol } from "../export/protocol";
import { createHistoryNode, mergeHistories, pickProvenanceColor } from "./history";
import {
  buildAssembledConstruct,
  buildPrimerOrderEntry,
  extractPart,
  makeUniqueId,
  remapFeaturesFromSpan,
  remapPrimersFromSpan,
} from "./utils";

interface JunctionOverlapSpec {
  leftIdx: number;
  rightIdx: number;
  overlapLength: number;
  leftHalfLen: number;
  rightHalfLen: number;
  leftTail: string; // 5' tail added to rightPart's forward primer
  rightTail: string; // 5' tail added to leftPart's reverse primer (5'->3' on rev strand)
  overlapSeq: string;
  overlapTm: number;
  warnings: string[];
}

function selectOptimalOverlap(
  leftSeq: string,
  rightSeq: string,
  explicitLength: number | undefined,
  targetTm: number,
  thermo: ThermoParams,
): Omit<JunctionOverlapSpec, "leftIdx" | "rightIdx"> {
  const maxPossible = Math.min(40, leftSeq.length + rightSeq.length);
  const minAllowed = Math.min(15, maxPossible);
  const warnings: string[] = [];

  const evaluateLength = (ovLen: number) => {
    const clamped = Math.max(minAllowed, Math.min(maxPossible, ovLen));
    const maxLeft = Math.min(leftSeq.length, clamped);
    const maxRight = Math.min(rightSeq.length, clamped);
    let leftHalfLen = Math.min(maxLeft, Math.floor(clamped / 2));
    let rightHalfLen = Math.min(maxRight, clamped - leftHalfLen);
    if (leftHalfLen + rightHalfLen < clamped && leftHalfLen < maxLeft) {
      leftHalfLen = Math.min(maxLeft, clamped - rightHalfLen);
    }

    const leftChunk = leftHalfLen > 0 ? leftSeq.slice(-leftHalfLen) : "";
    const rightChunk = rightHalfLen > 0 ? rightSeq.slice(0, rightHalfLen) : "";
    const overlapSeq = leftChunk + rightChunk;
    const tmRes = calculateTm(overlapSeq, thermo);
    const sec = analyzeSecondaryStructure(overlapSeq, thermo);

    let penalty = Math.abs(tmRes.tm - targetTm) * 3.0;
    if (sec.hairpin.severity === "critical") penalty += 15;
    else if (sec.hairpin.severity === "warning") penalty += 6;
    if (sec.selfDimer.severity === "critical") penalty += 15;
    else if (sec.selfDimer.severity === "warning") penalty += 6;

    return {
      overlapLength: overlapSeq.length,
      leftHalfLen,
      rightHalfLen,
      leftTail: leftChunk,
      rightTail: rightChunk ? reverseComplement(rightChunk, false) : "",
      overlapSeq,
      overlapTm: tmRes.tm,
      sec,
      penalty,
    };
  };

  let chosen: ReturnType<typeof evaluateLength>;

  if (explicitLength !== undefined) {
    const clampedReq = Math.max(15, Math.min(40, Math.round(explicitLength)));
    chosen = evaluateLength(clampedReq);
  } else {
    // Tune overlap length within [15, 40] (preferring 20-30 bp) toward targetOverlapTm
    let best = evaluateLength(Math.min(25, maxPossible));
    for (let len = Math.max(minAllowed, 15); len <= maxPossible; len++) {
      const cand = evaluateLength(len);
      // Slight preference for canonical 20-30 bp Gibson overlap window
      const lenBias = len >= 20 && len <= 30 ? 0 : 1.5;
      if (cand.penalty + lenBias < best.penalty + (best.overlapLength >= 20 && best.overlapLength <= 30 ? 0 : 1.5)) {
        best = cand;
      }
    }
    chosen = best;
  }

  if (chosen.overlapTm < 48) {
    warnings.push(
      `Overlap Tm (${chosen.overlapTm.toFixed(1)}°C) is below 48°C recommended for Gibson/NEBuilder HiFi.`,
    );
  } else if (chosen.overlapTm > 68) {
    warnings.push(
      `Overlap Tm (${chosen.overlapTm.toFixed(1)}°C) is high (>68°C); check for secondary structure.`,
    );
  }
  if (chosen.sec.hairpin.severity === "warning" || chosen.sec.hairpin.severity === "critical") {
    warnings.push(
      `Junction overlap hairpin (${chosen.sec.hairpin.severity}, ΔG = ${chosen.sec.hairpin.deltaG} kcal/mol).`,
    );
  }
  if (chosen.sec.selfDimer.severity === "warning" || chosen.sec.selfDimer.severity === "critical") {
    warnings.push(
      `Junction overlap self-dimer (${chosen.sec.selfDimer.severity}, ΔG = ${chosen.sec.selfDimer.deltaG} kcal/mol).`,
    );
  }

  return {
    overlapLength: chosen.overlapLength,
    leftHalfLen: chosen.leftHalfLen,
    rightHalfLen: chosen.rightHalfLen,
    leftTail: chosen.leftTail,
    rightTail: chosen.rightTail,
    overlapSeq: chosen.overlapSeq,
    overlapTm: chosen.overlapTm,
    warnings,
  };
}

export interface GibsonPrimerCacheEntry {
  fwdSeq: string;
  revSeq: string;
  fwdAnnealLen: number;
  revAnnealLen: number;
  fwdTmVal: number;
  revTmVal: number;
  fwdFullTm: number;
  revFullTm: number;
  pairWarnings: string[];
}

export interface ExtendedGibsonOptions extends GibsonOptions {
  /** Optional primer design memoization cache reused across combinatorial batches. */
  primerCache?: Map<string, GibsonPrimerCacheEntry>;
}

/**
 * Simulate Gibson / NEBuilder HiFi seamless multi-fragment assembly (2-12+ fragments)
 * and auto-design tailed PCR primers with overlap Tm and secondary-structure QC.
 */
export function cloneGibsonAssembly(options: ExtendedGibsonOptions): CloningResult {
  const { parts, overlapLength, outputTopology = "circular" } = options;

  if (parts.length < 2) {
    throw new Error("Gibson assembly requires at least 2 DNA fragments.");
  }

  const thermo: ThermoParams = {
    polymerase: "q5",
    ...options.thermo,
  };
  const targetOverlapTm = Math.max(48, Math.min(68, options.targetOverlapTm ?? 52));
  const warnings: string[] = [];

  // 1. Extract ordered part sequences
  const extractedParts = parts.map((p, idx) => extractPart(p, `Part_${idx + 1}`));
  for (const ep of extractedParts) {
    if (ep.sequence.length === 0) {
      throw new Error(`Part "${ep.label}" has an empty DNA sequence.`);
    }
  }

  // 2. Compute seamless overlaps at every junction
  const numParts = extractedParts.length;
  const junctionCount = outputTopology === "circular" ? numParts : numParts - 1;
  const overlapSpecs: JunctionOverlapSpec[] = [];

  for (let j = 0; j < junctionCount; j++) {
    const leftIdx = j;
    const rightIdx = (j + 1) % numParts;
    const spec = selectOptimalOverlap(
      extractedParts[leftIdx].sequence,
      extractedParts[rightIdx].sequence,
      overlapLength,
      targetOverlapTm,
      thermo,
    );
    overlapSpecs.push({
      leftIdx,
      rightIdx,
      ...spec,
    });
  }

  // Map forward & reverse 5' tails onto each part
  const fwdTails: string[] = Array<string>(numParts).fill("");
  const revTails: string[] = Array<string>(numParts).fill("");

  for (const ov of overlapSpecs) {
    fwdTails[ov.rightIdx] = ov.leftTail;
    revTails[ov.leftIdx] = ov.rightTail;
  }

  // 3. Design tailed PCR primers for every part & simulate seamless assembly verification
  const assembledPartsOffsets: number[] = [];
  let assembledSeq = "";
  const remappedFeatures: Feature[] = [];
  const remappedPrimers: Primer[] = [];
  const sourceSpans: HistorySourceSpan[] = [];
  const designedPrimers: Primer[] = [];
  const primerOrders: PrimerOrderEntry[] = [];
  const ampliconSequences: string[] = [];

  for (let i = 0; i < numParts; i++) {
    const ep = extractedParts[i];
    const offset = assembledSeq.length;
    assembledPartsOffsets.push(offset);
    assembledSeq += ep.sequence;

    const partFeatures = remapFeaturesFromSpan(
      ep.part.construct,
      ep.parentStart,
      ep.parentEnd,
      ep.sequence.length,
      ep.wrapsOrigin,
      ep.reversed,
      offset,
      `p${i + 1}`,
    );

    // When a full circular construct is linearized at coordinate 0 and assembled with other
    // fragments, any feature that wrapped across origin 0 in that parent is physically split
    // by the inserted fragments at coordinate 0 (not spliced across them as an intron).
    const isLinearizedFullCircular =
      numParts > 1 &&
      ep.part.construct.topology === "circular" &&
      !ep.wrapsOrigin &&
      ep.parentStart === 0 &&
      ep.parentEnd === ep.part.construct.sequence.length;

    if (isLinearizedFullCircular) {
      const parentOriginWrapIds = new Set<string>();
      for (const origFeat of ep.part.construct.features) {
        const hasWrapSeg = origFeat.segments.some((s) => s.start > s.end);
        const touchesBothEnds =
          origFeat.segments.length >= 2 &&
          origFeat.segments.some((s) => s.end === ep.part.construct.sequence.length) &&
          origFeat.segments.some((s) => s.start === 0);
        if (hasWrapSeg || touchesBothEnds) {
          parentOriginWrapIds.add(`${origFeat.id}-p${i + 1}`);
        }
      }
      for (const feat of partFeatures) {
        if (parentOriginWrapIds.has(feat.id) && feat.segments.length >= 2) {
          const partEnd = offset + ep.sequence.length;
          const tailSegs = feat.segments.filter((s) => s.end === partEnd || s.start >= offset + Math.floor(ep.sequence.length / 2));
          const headSegs = feat.segments.filter((s) => !tailSegs.includes(s));
          if (tailSegs.length > 0 && headSegs.length > 0) {
            remappedFeatures.push(
              {
                ...feat,
                id: `${feat.id}-frag1`,
                name: `${feat.name} (fragment 1)`,
                segments: tailSegs,
              },
              {
                ...feat,
                id: `${feat.id}-frag2`,
                name: `${feat.name} (fragment 2)`,
                segments: headSegs,
              },
            );
            warnings.push(
              `Origin-wrapping feature "${feat.name}" on "${ep.label}" was split across the assembly junction at coordinate 0.`,
            );
            continue;
          }
        }
        remappedFeatures.push(feat);
      }
    } else {
      remappedFeatures.push(...partFeatures);
    }
    remappedPrimers.push(
      ...remapPrimersFromSpan(
        ep.part.construct,
        ep.parentStart,
        ep.parentEnd,
        ep.sequence.length,
        ep.wrapsOrigin,
        ep.reversed,
        offset,
        `p${i + 1}`,
        undefined,
        numParts === 1,
      ),
    );
    sourceSpans.push({
      parentId: ep.part.construct.id,
      parentName: ep.label,
      parentStart: ep.parentStart,
      parentEnd: ep.parentEnd,
      childStart: offset,
      childEnd: offset + ep.sequence.length,
      inverted: ep.reversed,
      color: pickProvenanceColor(i),
    });

    const fwdTail = fwdTails[i];
    const revTail = revTails[i];
    const minAnneal = Math.min(18, ep.sequence.length);
    const maxAnneal = Math.min(30, ep.sequence.length);

    let fwdSeq: string;
    let revSeq: string;
    let fwdAnnealLen: number;
    let revAnnealLen: number;
    let fwdTmVal: number;
    let revTmVal: number;
    let fwdFullTm: number;
    let revFullTm: number;
    let pairWarnings: string[] = [];

    const cacheKey = options.primerCache
      ? `${ep.sequence}|${fwdTail}|${revTail}|${thermo.polymerase ?? "q5"}`
      : undefined;
    const cached = cacheKey ? options.primerCache?.get(cacheKey) : undefined;

    if (cached) {
      fwdSeq = cached.fwdSeq;
      revSeq = cached.revSeq;
      fwdAnnealLen = cached.fwdAnnealLen;
      revAnnealLen = cached.revAnnealLen;
      fwdTmVal = cached.fwdTmVal;
      revTmVal = cached.revTmVal;
      fwdFullTm = cached.fwdFullTm;
      revFullTm = cached.revFullTm;
      pairWarnings = cached.pairWarnings;
    } else if (ep.sequence.length >= 18) {
      const pairs = designPcrPrimers(ep.sequence, 0, ep.sequence.length, {
        topology: "linear",
        namePrefix: ep.label,
        forwardTail: fwdTail,
        reverseTail: revTail,
        minLength: minAnneal,
        maxLength: maxAnneal,
        thermo,
        maxPairs: 1,
      });

      if (pairs.length > 0) {
        const best = pairs[0];
        fwdSeq = best.forward.sequence;
        revSeq = best.reverse.sequence;
        fwdAnnealLen = best.forward.annealingSequence.length;
        revAnnealLen = best.reverse.annealingSequence.length;
        fwdTmVal = best.forward.annealingTm.tm;
        revTmVal = best.reverse.annealingTm.tm;
        fwdFullTm = best.forward.fullTm.tm;
        revFullTm = best.reverse.fullTm.tm;
        pairWarnings = best.warnings;
      } else {
        const bindLen = Math.min(22, ep.sequence.length);
        const fBind = ep.sequence.slice(0, bindLen);
        const rBind = reverseComplement(ep.sequence.slice(-bindLen), false);
        fwdSeq = fwdTail + fBind;
        revSeq = revTail + rBind;
        fwdAnnealLen = fBind.length;
        revAnnealLen = rBind.length;
        fwdTmVal = calculateTm(fBind, thermo).tm;
        revTmVal = calculateTm(rBind, thermo).tm;
        fwdFullTm = calculateTm(fwdSeq, thermo).tm;
        revFullTm = calculateTm(revSeq, thermo).tm;
      }
      if (cacheKey) {
        options.primerCache?.set(cacheKey, {
          fwdSeq,
          revSeq,
          fwdAnnealLen,
          revAnnealLen,
          fwdTmVal,
          revTmVal,
          fwdFullTm,
          revFullTm,
          pairWarnings,
        });
      }
    } else {
      // Very short fragment (e.g. linker)
      const fBind = ep.sequence;
      const rBind = reverseComplement(ep.sequence, false);
      fwdSeq = fwdTail + fBind;
      revSeq = revTail + rBind;
      fwdAnnealLen = fBind.length;
      revAnnealLen = rBind.length;
      fwdTmVal = calculateTm(fBind, thermo).tm;
      revTmVal = calculateTm(rBind, thermo).tm;
      fwdFullTm = calculateTm(fwdSeq, thermo).tm;
      revFullTm = calculateTm(revSeq, thermo).tm;
      warnings.push(
        `Part "${ep.label}" is shorter than 18 bp (${ep.sequence.length} bp); consider encoding as primer overhang or annealed duplex.`,
      );
    }

    ampliconSequences.push(fwdTail + ep.sequence + reverseComplement(revTail, false));

    for (const w of pairWarnings) {
      if (w.includes("critical") || w.includes("hetero-dimer") || w.includes("off-target")) {
        warnings.push(`[${ep.label}] ${w}`);
      }
    }

    const fwdName = `${ep.label}_Gib_F`;
    const revName = `${ep.label}_Gib_R`;

    const fwdPrimer: Primer = {
      id: makeUniqueId("primer-gib-f"),
      name: fwdName,
      sequence: fwdSeq,
      start: offset,
      end: offset + fwdAnnealLen,
      strand: 1,
      tailLength: fwdTail.length,
      tm: Number(fwdTmVal.toFixed(1)),
      tmFull: Number(fwdFullTm.toFixed(1)),
      gcPercent: Number(gcContent(fwdSeq).toFixed(1)),
      color: "#14B8A6",
      notes: `Gibson forward primer for ${ep.label} (${fwdTail.length} bp 5' overlap tail)`,
    };

    const revPrimer: Primer = {
      id: makeUniqueId("primer-gib-r"),
      name: revName,
      sequence: revSeq,
      start: offset + ep.sequence.length - revAnnealLen,
      end: offset + ep.sequence.length,
      strand: -1,
      tailLength: revTail.length,
      tm: Number(revTmVal.toFixed(1)),
      tmFull: Number(revFullTm.toFixed(1)),
      gcPercent: Number(gcContent(revSeq).toFixed(1)),
      color: "#14B8A6",
      notes: `Gibson reverse primer for ${ep.label} (${revTail.length} bp 5' overlap tail)`,
    };

    designedPrimers.push(fwdPrimer, revPrimer);
    primerOrders.push(
      buildPrimerOrderEntry(fwdPrimer, thermo),
      buildPrimerOrderEntry(revPrimer, thermo),
    );
  }

  // 4. Verify seamless amplicon overlap recombination matches assembledSeq exactly
  const junctions: JunctionPreview[] = [];
  for (let j = 0; j < overlapSpecs.length; j++) {
    const ov = overlapSpecs[j];
    const leftAmp = ampliconSequences[ov.leftIdx];
    const rightAmp = ampliconSequences[ov.rightIdx];
    const verifiedOverlap =
      leftAmp.endsWith(ov.overlapSeq) && rightAmp.startsWith(ov.overlapSeq);

    const jWarnings = [...ov.warnings];
    if (!verifiedOverlap) {
      jWarnings.push(
        `Overlap verification failed at junction ${j + 1} (${extractedParts[ov.leftIdx].label} -> ${extractedParts[ov.rightIdx].label}).`,
      );
    }
    for (const w of jWarnings) warnings.push(w);

    const junctionPos =
      ov.rightIdx === 0 && outputTopology === "circular"
        ? 0
        : assembledPartsOffsets[ov.rightIdx];

    junctions.push({
      index: j,
      leftPartName: extractedParts[ov.leftIdx].label,
      rightPartName: extractedParts[ov.rightIdx].label,
      position: junctionPos,
      junctionSequence: ov.overlapSeq,
      metricValue: Number(ov.overlapTm.toFixed(1)),
      metricLabel: `Overlap Tm (${ov.overlapLength} bp)`,
      warnings: jWarnings,
    });
  }

  // Screen for cross-junction homology / repeated overlaps that risk mis-assembly or part deletion
  for (let i = 0; i < overlapSpecs.length; i++) {
    const seqI = overlapSpecs[i].overlapSeq.toUpperCase();
    const rcSeqI = reverseComplement(seqI, false);
    for (let j = i + 1; j < overlapSpecs.length; j++) {
      const seqJ = overlapSpecs[j].overlapSeq.toUpperCase();
      const minLen = Math.min(seqI.length, seqJ.length);
      if (minLen < 10) continue;

      let repeatFound = seqI === seqJ || rcSeqI === seqJ;
      if (!repeatFound) {
        const probeLen = Math.min(12, Math.max(10, Math.ceil(minLen * 0.75)));
        for (let k = 0; k <= seqI.length - probeLen; k++) {
          const sub = seqI.slice(k, k + probeLen);
          if (seqJ.includes(sub) || seqJ.includes(reverseComplement(sub, false))) {
            repeatFound = true;
            break;
          }
        }
      }

      if (repeatFound) {
        const msg = `Cross-junction repeat/homology between junction ${i + 1} (${extractedParts[overlapSpecs[i].leftIdx].label} -> ${extractedParts[overlapSpecs[i].rightIdx].label}) and junction ${j + 1} (${extractedParts[overlapSpecs[j].leftIdx].label} -> ${extractedParts[overlapSpecs[j].rightIdx].label}); risk of mis-assembly or part deletion.`;
        warnings.push(msg);
        junctions[i].warnings.push(msg);
        junctions[j].warnings.push(msg);
      }
    }
  }

  const productId = makeUniqueId("construct-gib");
  const productName =
    options.productName ?? extractedParts.map((ep) => ep.label).join("-");
  const parentConstructs = parts.map((p) => p.construct);

  const historyNode = createHistoryNode({
    operation: "gibson_assembly",
    summary: `Gibson/HiFi assembled ${numParts} fragments (${extractedParts.map((e) => e.label).join(" + ")}) into ${outputTopology} construct (${assembledSeq.length} bp)`,
    parents: parentConstructs,
    primersUsed: designedPrimers.map((p) => p.name),
    sourceSpans,
    parameters: {
      productId,
      outputTopology,
      partCount: numParts,
      targetOverlapTm,
      overlaps: overlapSpecs.map((o) => ({
        sequence: o.overlapSeq,
        length: o.overlapLength,
        tm: o.overlapTm,
      })),
    },
  });

  const mergedHistory = mergeHistories(parentConstructs, historyNode);

  const product = buildAssembledConstruct({
    id: productId,
    name: productName,
    description: `Gibson/NEBuilder HiFi ${outputTopology} assembly of ${numParts} fragments (${assembledSeq.length} bp).`,
    topology: outputTopology,
    sequence: assembledSeq,
    features: remappedFeatures,
    primers: [...remappedPrimers, ...designedPrimers],
    history: mergedHistory,
    tags: ["gibson-assembly", outputTopology],
    methylation: parts[0].construct.metadata.methylation,
  });

  const protocolMarkdown = generateBenchProtocol({
    kind: "gibson",
    productName,
    polymerase: thermo.polymerase,
    parts: extractedParts.map((e) => ({ name: e.label, lengthBp: e.sequence.length })),
    primers: designedPrimers.map((p) => ({ name: p.name, sequence: p.sequence, tm: p.tm })),
    notes: warnings,
  });

  return {
    construct: product,
    primers: designedPrimers,
    primerOrders,
    junctions,
    warnings,
    protocolMarkdown,
  };
}
