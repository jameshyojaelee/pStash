/**
 * Classical restriction digest & T4 DNA ligation cloning simulator.
 *
 * Supports single- and multi-insert directional or non-directional cloning,
 * smart backbone/insert fragment selection, methylation-block detection,
 * exact 5'/3'/blunt physical end compatibility & reverse-complement ligation,
 * CDS reading-frame continuity verification across junctions, feature/primer
 * remapping, and CloningHistoryNode provenance tracking.
 */

import { getEnzyme } from "@pstash/bio-data";
import type {
  CloningResult,
  JunctionPreview,
  RestrictionCloningOptions,
} from "../types/cloning";
import type {
  Construct,
  Feature,
  HistorySourceSpan,
  Primer,
} from "../types/construct";
import type { DigestFragment, OverhangInfo, RestrictionEnzyme } from "../types/enzymes";
import { canLigate } from "../enzymes/overhangs";
import { findRestrictionSites, simulateDigest } from "../enzymes/digest";
import { reverseComplement } from "../sequence/iupac";
import { sliceCircular } from "../sequence/operations";
import { extractFeatureSequence, translateCodon } from "../sequence/translation";
import { generateBenchProtocol } from "../export/protocol";
import { createHistoryNode, mergeHistories, pickProvenanceColor } from "./history";
import {
  buildAssembledConstruct,
  extractPart,
  makeUniqueId,
  remapFeaturesFromSpan,
  remapPrimersFromSpan,
} from "./utils";

export interface ExtendedRestrictionCloningOptions extends RestrictionCloningOptions {
  /** Optional explicit fragment index to retain from digested vector. */
  vectorFragmentIndex?: number;
  /** Optional feature name that must reside on the retained vector fragment. */
  vectorKeepFeature?: string;
  /** Optional explicit fragment indices to retain from each digested insert. */
  insertFragmentIndices?: Array<number | undefined>;
  /** Optional feature names that must reside on each retained insert fragment. */
  insertKeepFeatures?: Array<string | undefined>;
  /** Force insert orientation ("auto" checks forward first, then inverted if incompatible). */
  forceOrientation?: "auto" | "forward" | "reverse";
  /** Optional custom enzyme definitions. */
  enzymes?: readonly RestrictionEnzyme[];
}

interface PhysicalFragment {
  parent: Construct;
  label: string;
  fragment: DigestFragment;
  sequence: string;
  leftEnd: OverhangInfo;
  rightEnd: OverhangInfo;
  inverted: boolean;
  /** Offset shift for feature remapping when fragment is physically flipped. */
  leftTrimForFlip: number;
  rightTrimForFlip: number;
}

function fragmentContainsFeature(
  construct: Construct,
  frag: DigestFragment,
  featureName: string,
): boolean {
  const lower = featureName.trim().toLowerCase();
  const len = construct.sequence.length;
  for (const f of construct.features) {
    if (f.name.toLowerCase() !== lower && f.label?.toLowerCase() !== lower) continue;
    for (const seg of f.segments) {
      const mid =
        seg.start <= seg.end
          ? Math.floor((seg.start + seg.end) / 2)
          : Math.floor((seg.start + seg.end + len) / 2) % len;
      if (frag.wrapsOrigin) {
        if (mid >= frag.start || mid < frag.end) return true;
      } else if (frag.start === frag.end) {
        return true;
      } else {
        if (mid >= frag.start && mid < frag.end) return true;
      }
    }
  }
  return false;
}

function selectBackboneFragment(
  vector: Construct,
  fragments: DigestFragment[],
  options: ExtendedRestrictionCloningOptions,
): DigestFragment {
  if (fragments.length === 0) {
    throw new Error(`Vector "${vector.name}" produced no digest fragments.`);
  }
  if (options.vectorFragmentIndex !== undefined) {
    const idx = options.vectorFragmentIndex;
    if (idx < 0 || idx >= fragments.length) {
      throw new RangeError(
        `vectorFragmentIndex ${idx} out of range (0..${fragments.length - 1}).`,
      );
    }
    return fragments[idx];
  }
  if (options.vectorKeepFeature) {
    const found = fragments.find((f) =>
      fragmentContainsFeature(vector, f, options.vectorKeepFeature!),
    );
    if (found) return found;
  }

  // Smart heuristic: prioritize fragment carrying origin of replication / resistance marker, then largest
  let best = fragments[0];
  let bestScore = -1;
  for (const frag of fragments) {
    let score = frag.length;
    for (const feat of vector.features) {
      if (feat.type === "rep_origin" || feat.type === "resistance") {
        if (fragmentContainsFeature(vector, frag, feat.name)) {
          score += 50_000;
        }
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = frag;
    }
  }
  return best;
}

function selectInsertFragment(
  insertConstruct: Construct,
  fragments: DigestFragment[],
  expectedEnzymes: string[],
  explicitIndex?: number,
  keepFeature?: string,
): DigestFragment {
  if (fragments.length === 0) {
    throw new Error(`Insert "${insertConstruct.name}" produced no digest fragments.`);
  }
  if (explicitIndex !== undefined) {
    if (explicitIndex < 0 || explicitIndex >= fragments.length) {
      throw new RangeError(
        `insertFragmentIndex ${explicitIndex} out of range (0..${fragments.length - 1}).`,
      );
    }
    return fragments[explicitIndex];
  }
  if (keepFeature) {
    const found = fragments.find((f) =>
      fragmentContainsFeature(insertConstruct, f, keepFeature),
    );
    if (found) return found;
  }

  const enzSet = new Set(expectedEnzymes.map((e) => e.toLowerCase()));

  let best = fragments[0];
  let bestScore = -1;
  for (const frag of fragments) {
    let score = frag.length;
    const leftMatches = frag.leftEnzyme && enzSet.has(frag.leftEnzyme.toLowerCase());
    const rightMatches = frag.rightEnzyme && enzSet.has(frag.rightEnzyme.toLowerCase());
    if (leftMatches && rightMatches) score += 100_000;
    else if (leftMatches || rightMatches) score += 20_000;

    // Prefer CDS / reporter / gene over empty vector backbone when excising from a donor plasmid
    let hasCoding = false;
    let hasOri = false;
    for (const feat of insertConstruct.features) {
      if (!fragmentContainsFeature(insertConstruct, frag, feat.name)) continue;
      if (feat.type === "CDS" || feat.type === "reporter" || feat.type === "gene") {
        hasCoding = true;
      }
      if (feat.type === "rep_origin") {
        hasOri = true;
      }
    }
    if (hasCoding && !hasOri) score += 40_000;
    if (score > bestScore) {
      bestScore = score;
      best = frag;
    }
  }
  return best;
}

/**
 * Physically invert a digested duplex fragment (180° rotation), preserving exact
 * 5'/3'/blunt single-stranded overhangs and bottom-strand topCut-to-topCut coordinates.
 */
function flipDigestFragment(
  parent: Construct,
  label: string,
  frag: DigestFragment,
): PhysicalFragment {
  let seq = reverseComplement(frag.sequence, false);
  let leftTrim = 0;
  let rightTrim = 0;

  // Original rightEnd becomes new leftEnd
  if (frag.rightEnd.type === "5_prime") {
    seq = frag.rightEnd.sequence + seq;
    leftTrim = -frag.rightEnd.length;
  } else if (frag.rightEnd.type === "3_prime") {
    seq = seq.slice(frag.rightEnd.length);
    leftTrim = frag.rightEnd.length;
  }

  // Original leftEnd becomes new rightEnd
  if (frag.leftEnd.type === "5_prime") {
    seq = seq.slice(0, Math.max(0, seq.length - frag.leftEnd.length));
    rightTrim = frag.leftEnd.length;
  } else if (frag.leftEnd.type === "3_prime") {
    // frag.leftEnd.sequence is already the 5'->3' protruding bottom strand overhang
    seq = seq + frag.leftEnd.sequence;
    rightTrim = -frag.leftEnd.length;
  }

  return {
    parent,
    label,
    fragment: frag,
    sequence: seq,
    leftEnd: { ...frag.rightEnd },
    rightEnd: { ...frag.leftEnd },
    inverted: true,
    leftTrimForFlip: leftTrim,
    rightTrimForFlip: rightTrim,
  };
}

function forwardPhysicalFragment(
  parent: Construct,
  label: string,
  frag: DigestFragment,
): PhysicalFragment {
  return {
    parent,
    label,
    fragment: frag,
    sequence: frag.sequence,
    leftEnd: { ...frag.leftEnd },
    rightEnd: { ...frag.rightEnd },
    inverted: false,
    leftTrimForFlip: 0,
    rightTrimForFlip: 0,
  };
}

function checkJunctionReadingFrame(
  product: Construct,
  junctionPos: number,
): { inFrame?: boolean; warning?: string } {
  const seqLen = product.sequence.length;
  if (seqLen === 0) return {};
  const codingTypes = new Set(["CDS", "reporter", "tag", "gene"]);
  const codingFeatures = product.features.filter(
    (f) => codingTypes.has(f.type) && f.segments.length > 0 && f.strand !== 0,
  );

  const checkFusionPair = (
    strand: 1 | -1,
    upstream: { feature: Feature; boundary: number },
    downstream: { feature: Feature; boundary: number },
  ): { inFrame?: boolean; warning?: string } => {
    const tableId = upstream.feature.translationTable ?? 1;

    // Warn if the upstream coding feature retains its own terminal stop codon before the junction
    const upDna = extractFeatureSequence(product, upstream.feature);
    if (upDna.length >= 3 && upDna.length % 3 === 0) {
      const terminalCodon = upDna.slice(-3);
      if (translateCodon(terminalCodon, tableId) === "*") {
        return {
          inFrame: false,
          warning: `Upstream coding feature "${upstream.feature.name}" retains terminal stop codon (${terminalCodon}) before junction with "${downstream.feature.name}".`,
        };
      }
    }

    const gap =
      strand === 1
        ? (downstream.boundary - upstream.boundary + seqLen) % seqLen
        : (upstream.boundary - downstream.boundary + seqLen) % seqLen;

    if (gap % 3 !== 0) {
      return {
        inFrame: false,
        warning: `Out-of-frame junction between "${upstream.feature.name}" and "${downstream.feature.name}" (linker gap = ${gap} bp, not divisible by 3).`,
      };
    }

    // Check for in-frame stop codons in the linker gap (in coding 5'->3' orientation)
    const rawLinker =
      strand === 1
        ? sliceCircular(product.sequence, upstream.boundary, downstream.boundary, "circular")
        : sliceCircular(product.sequence, downstream.boundary, upstream.boundary, "circular");
    const linkerSeq = strand === 1 ? rawLinker : reverseComplement(rawLinker, false);

    for (let i = 0; i + 3 <= linkerSeq.length; i += 3) {
      const codon = linkerSeq.slice(i, i + 3);
      if (translateCodon(codon, tableId) === "*") {
        return {
          inFrame: false,
          warning: `In-frame stop codon (${codon}) detected in linker between "${upstream.feature.name}" and "${downstream.feature.name}".`,
        };
      }
    }

    return { inFrame: true };
  };

  // Check +1 strand fusion (upstream ends before junction, downstream starts after junction)
  let fwdUpstream: { feature: Feature; boundary: number } | undefined;
  let fwdDownstream: { feature: Feature; boundary: number } | undefined;
  // Check -1 strand fusion (5'->3' runs right-to-left: upstream 3' end is after junction, downstream 5' start is before junction)
  let revUpstream: { feature: Feature; boundary: number } | undefined;
  let revDownstream: { feature: Feature; boundary: number } | undefined;

  for (const f of codingFeatures) {
    const start = f.segments[0].start;
    const end = f.segments[f.segments.length - 1].end;
    if (f.strand === 1) {
      const distBefore = (junctionPos - end + seqLen) % seqLen;
      if (distBefore >= 0 && distBefore <= 30) {
        if (!fwdUpstream || distBefore < (junctionPos - fwdUpstream.boundary + seqLen) % seqLen) {
          fwdUpstream = { feature: f, boundary: end };
        }
      }
      const distAfter = (start - junctionPos + seqLen) % seqLen;
      if (distAfter >= 0 && distAfter <= 30) {
        if (!fwdDownstream || distAfter < (fwdDownstream.boundary - junctionPos + seqLen) % seqLen) {
          fwdDownstream = { feature: f, boundary: start };
        }
      }
    } else if (f.strand === -1) {
      const distAfter = (start - junctionPos + seqLen) % seqLen;
      if (distAfter >= 0 && distAfter <= 30) {
        if (!revUpstream || distAfter < (revUpstream.boundary - junctionPos + seqLen) % seqLen) {
          revUpstream = { feature: f, boundary: start };
        }
      }
      const distBefore = (junctionPos - end + seqLen) % seqLen;
      if (distBefore >= 0 && distBefore <= 30) {
        if (!revDownstream || distBefore < (junctionPos - revDownstream.boundary + seqLen) % seqLen) {
          revDownstream = { feature: f, boundary: end };
        }
      }
    }
  }

  if (fwdUpstream && fwdDownstream && fwdUpstream.feature.id !== fwdDownstream.feature.id) {
    return checkFusionPair(1, fwdUpstream, fwdDownstream);
  }
  if (revUpstream && revDownstream && revUpstream.feature.id !== revDownstream.feature.id) {
    return checkFusionPair(-1, revUpstream, revDownstream);
  }

  return {};
}

/**
 * Simulate classical restriction enzyme digestion and T4 DNA ligase assembly of a
 * vector backbone with one or more insert fragments into a circular construct.
 */
export function cloneRestrictionLigation(
  options: ExtendedRestrictionCloningOptions,
): CloningResult {
  const {
    vector,
    inserts,
    vectorEnzymes,
    insertEnzymes = vectorEnzymes,
    dephosphorylateVector = false,
    forceOrientation = "auto",
  } = options;

  if (vectorEnzymes.length === 0) {
    throw new Error("At least one vector restriction enzyme must be specified.");
  }
  if (inserts.length === 0) {
    throw new Error("At least one insert part must be specified for restriction ligation.");
  }

  const warnings: string[] = [];
  const resolveEnzyme = (name: string): RestrictionEnzyme | undefined => {
    if (options.enzymes) {
      const lower = name.toLowerCase();
      return options.enzymes.find((e) => e.name.toLowerCase() === lower);
    }
    return getEnzyme(name) as RestrictionEnzyme | undefined;
  };

  // Check methylation-blocked sites on vector
  const vectorAllSites = findRestrictionSites(vector, {
    enzymeNames: vectorEnzymes,
    enzymes: options.enzymes,
    includeBlocked: true,
    includeNicking: false,
  });
  for (const s of vectorAllSites) {
    if (s.methylationBlocked) {
      warnings.push(
        `${s.enzymeName} site at ${s.recognitionStart + 1} bp on "${vector.name}" is blocked by ${s.methylationWarnings.join("/")} methylation.`,
      );
    }
  }

  // Digest vector and select backbone fragment
  const vectorFragments = simulateDigest(vector, vectorEnzymes, {
    enzymes: options.enzymes,
  });
  const unblockedVectorCuts = vectorAllSites.filter((s) => !s.methylationBlocked);
  if (unblockedVectorCuts.length === 0) {
    throw new Error(
      `Vector "${vector.name}" is not cut by ${vectorEnzymes.join(", ")}.`,
    );
  }
  const backboneFrag = selectBackboneFragment(vector, vectorFragments, options);
  const backbonePhys = forwardPhysicalFragment(vector, vector.name, backboneFrag);

  // Check vector self-ligation risk
  const selfLig = canLigate(backbonePhys.rightEnd, backbonePhys.leftEnd, { resolveEnzyme });
  if (selfLig.compatible) {
    if (dephosphorylateVector) {
      warnings.push(
        `Vector ends are self-compatible (${selfLig.junctionType}); rSAP/CIP dephosphorylation enabled to suppress empty-vector background.`,
      );
    } else {
      warnings.push(
        `Vector ends are compatible (${backbonePhys.leftEnd.enzymeName ?? "left"}/${backbonePhys.rightEnd.enzymeName ?? "right"}) and can self-ligate; consider rSAP/CIP dephosphorylation or directional double digest.`,
      );
    }
  }

  // Digest inserts and resolve physical orientations
  const resolvedInserts: PhysicalFragment[] = [];
  const parentConstructs: Construct[] = [vector];

  for (let i = 0; i < inserts.length; i++) {
    const part = inserts[i];
    parentConstructs.push(part.construct);

    // If a subregion or reverseComplement was specified on CloningPart, materialize a temporary construct first
    let workingConstruct = part.construct;
    if (part.start !== undefined || part.end !== undefined || part.reverseComplement) {
      const extracted = extractPart(part, `Insert_${i + 1}`);
      workingConstruct = buildAssembledConstruct({
        id: part.construct.id,
        name: extracted.label,
        topology: "linear",
        sequence: extracted.sequence,
        features: remapFeaturesFromSpan(
          part.construct,
          extracted.parentStart,
          extracted.parentEnd,
          extracted.sequence.length,
          extracted.wrapsOrigin,
          extracted.reversed,
          0,
        ),
        primers: remapPrimersFromSpan(
          part.construct,
          extracted.parentStart,
          extracted.parentEnd,
          extracted.sequence.length,
          extracted.wrapsOrigin,
          extracted.reversed,
          0,
          "",
          undefined,
          false,
        ),
        history: part.construct.history,
        methylation: part.construct.metadata.methylation,
      });
    }

    const insSites = findRestrictionSites(workingConstruct, {
      enzymeNames: insertEnzymes,
      enzymes: options.enzymes,
      includeBlocked: true,
      includeNicking: false,
    });
    for (const s of insSites) {
      if (s.methylationBlocked) {
        warnings.push(
          `${s.enzymeName} site at ${s.recognitionStart + 1} bp on insert "${workingConstruct.name}" is blocked by ${s.methylationWarnings.join("/")} methylation.`,
        );
      }
    }

    const unblockedInsertCuts = insSites.filter((s) => !s.methylationBlocked);
    if (unblockedInsertCuts.length === 0 && workingConstruct.topology === "circular") {
      throw new Error(
        `Circular insert "${workingConstruct.name}" is not cut by ${insertEnzymes.join(", ")} and cannot be ligated without linearization.`,
      );
    }

    const insFrags = simulateDigest(workingConstruct, insertEnzymes, {
      enzymes: options.enzymes,
    });
    const chosenFrag = selectInsertFragment(
      workingConstruct,
      insFrags,
      insertEnzymes,
      options.insertFragmentIndices?.[i],
      options.insertKeepFeatures?.[i],
    );

    const fwdPhys = forwardPhysicalFragment(
      workingConstruct,
      part.label ?? workingConstruct.name,
      chosenFrag,
    );
    const revPhys = flipDigestFragment(
      workingConstruct,
      part.label ?? workingConstruct.name,
      chosenFrag,
    );

    const prevEnd = i === 0 ? backbonePhys.rightEnd : resolvedInserts[i - 1].rightEnd;
    const isLast = i === inserts.length - 1;

    const fwdFitsLeft = canLigate(prevEnd, fwdPhys.leftEnd, { resolveEnzyme }).compatible;
    const fwdFitsRight = !isLast
      ? true
      : canLigate(fwdPhys.rightEnd, backbonePhys.leftEnd, { resolveEnzyme }).compatible;
    const fwdOk = fwdFitsLeft && fwdFitsRight;

    const revFitsLeft = canLigate(prevEnd, revPhys.leftEnd, { resolveEnzyme }).compatible;
    const revFitsRight = !isLast
      ? true
      : canLigate(revPhys.rightEnd, backbonePhys.leftEnd, { resolveEnzyme }).compatible;
    const revOk = revFitsLeft && revFitsRight;

    if (forceOrientation === "forward") {
      if (!fwdOk) {
        throw new Error(
          `Insert "${fwdPhys.label}" is incompatible in forced forward orientation (${prevEnd.type}:${prevEnd.sequence} -> ${fwdPhys.leftEnd.type}:${fwdPhys.leftEnd.sequence}).`,
        );
      }
      resolvedInserts.push(fwdPhys);
    } else if (forceOrientation === "reverse") {
      if (!revOk) {
        throw new Error(
          `Insert "${revPhys.label}" is incompatible in forced reverse orientation.`,
        );
      }
      resolvedInserts.push(revPhys);
    } else {
      if (fwdOk && revOk) {
        warnings.push(
          `Non-directional ligation for "${fwdPhys.label}": both forward and reverse orientations are compatible (50% reverse-insertion risk).`,
        );
        resolvedInserts.push(fwdPhys);
      } else if (fwdOk) {
        resolvedInserts.push(fwdPhys);
      } else if (revOk) {
        warnings.push(
          `Insert "${revPhys.label}" automatically flipped to reverse-complement orientation to match compatible sticky ends.`,
        );
        resolvedInserts.push(revPhys);
      } else {
        const leftCheck = canLigate(prevEnd, fwdPhys.leftEnd, { resolveEnzyme });
        const rightCheck = isLast
          ? canLigate(fwdPhys.rightEnd, backbonePhys.leftEnd, { resolveEnzyme })
          : undefined;
        throw new Error(
          `Incompatible ends for insert "${fwdPhys.label}": ${leftCheck.reason ?? rightCheck?.reason ?? "overhang mismatch"}.`,
        );
      }
    }
  }

  // Final circular closure check across the full ordered chain
  const chain: PhysicalFragment[] = [backbonePhys, ...resolvedInserts];
  const ligationChecks = chain.map((frag, idx) => {
    const next = chain[(idx + 1) % chain.length];
    const check = canLigate(frag.rightEnd, next.leftEnd, { resolveEnzyme });
    if (!check.compatible) {
      throw new Error(
        `Incompatible ligation junction between "${frag.label}" and "${next.label}": ${check.reason ?? "overhang mismatch"}.`,
      );
    }
    return check;
  });

  // Assemble sequence, features, primers, junctions, and provenance spans.
  // If backbone wraps around vector origin 0 (e.g. pUC19 EcoRI/HindIII), restore vector
  // origin 0 at index 0 so vector features (ori, AmpR) stay contiguous and unsplit!
  const preserveVectorOrigin =
    vector.topology === "circular" &&
    backboneFrag.wrapsOrigin &&
    backboneFrag.start > backboneFrag.end;

  let assembledSeq = "";
  const features: Feature[] = [];
  const primers: Primer[] = [];
  const sourceSpans: HistorySourceSpan[] = [];
  const junctions: JunctionPreview[] = [];

  if (preserveVectorOrigin) {
    const prefixLen = backboneFrag.end;
    const suffixStart = backboneFrag.start;
    const suffixLen = vector.sequence.length - suffixStart;

    // 1. Vector prefix [0, backboneFrag.end)
    const vecPrefixSeq = vector.sequence.slice(0, prefixLen);
    assembledSeq += vecPrefixSeq;
    const vec1Features = remapFeaturesFromSpan(vector, 0, prefixLen, prefixLen, false, false, 0, "");
    const vec1Primers = remapPrimersFromSpan(vector, 0, prefixLen, prefixLen, false, false, 0, "vec1");
    sourceSpans.push({
      parentId: vector.id,
      parentName: vector.name,
      parentStart: 0,
      parentEnd: prefixLen,
      childStart: 0,
      childEnd: prefixLen,
      color: pickProvenanceColor(0),
    });

    // 2. Inserts
    const insertFeatures: Feature[] = [];
    const insertPrimers: Primer[] = [];
    for (let i = 0; i < resolvedInserts.length; i++) {
      const ins = resolvedInserts[i];
      const junctionPos = assembledSeq.length;
      const lig = ligationChecks[i];
      const leftLabel = i === 0 ? backbonePhys.label : resolvedInserts[i - 1].label;
      const jWarnings: string[] = [];
      if (lig.destroysBothSites) {
        jWarnings.push(
          `Hybrid junction (${chain[i].rightEnd.enzymeName ?? "left"}/${ins.leftEnd.enzymeName ?? "right"}) destroys both parent restriction sites.`,
        );
      }
      junctions.push({
        index: i,
        leftPartName: leftLabel,
        rightPartName: ins.label,
        position: junctionPos,
        junctionSequence: lig.scarSequence ?? ins.leftEnd.sequence,
        metricLabel: lig.junctionType,
        warnings: jWarnings,
      });

      const startOffset = assembledSeq.length;
      assembledSeq += ins.sequence;
      const flipOpts = ins.inverted
        ? { origSpanLen: ins.fragment.length, flipCoordOffset: -ins.leftTrimForFlip }
        : undefined;
      insertFeatures.push(
        ...remapFeaturesFromSpan(
          ins.parent,
          ins.fragment.start,
          ins.fragment.end,
          ins.sequence.length,
          ins.fragment.wrapsOrigin,
          ins.inverted,
          startOffset,
          `ins${i + 1}`,
          flipOpts,
        ),
      );
      insertPrimers.push(
        ...remapPrimersFromSpan(
          ins.parent,
          ins.fragment.start,
          ins.fragment.end,
          ins.sequence.length,
          ins.fragment.wrapsOrigin,
          ins.inverted,
          startOffset,
          `ins${i + 1}`,
          flipOpts,
        ),
      );
      sourceSpans.push({
        parentId: ins.parent.id,
        parentName: ins.label,
        parentStart: ins.fragment.start,
        parentEnd: ins.fragment.end,
        childStart: startOffset,
        childEnd: startOffset + ins.sequence.length,
        inverted: ins.inverted,
        color: pickProvenanceColor(i + 1),
      });
    }

    // 3. Closing junction into vector suffix [backboneFrag.start, vector.length)
    const closeJunctionPos = assembledSeq.length;
    const closeLig = ligationChecks[ligationChecks.length - 1];
    const closeWarnings: string[] = [];
    if (closeLig.destroysBothSites) {
      closeWarnings.push(
        `Hybrid junction (${chain[chain.length - 1].rightEnd.enzymeName ?? "left"}/${backbonePhys.leftEnd.enzymeName ?? "right"}) destroys both parent restriction sites.`,
      );
    }
    junctions.push({
      index: resolvedInserts.length,
      leftPartName: resolvedInserts[resolvedInserts.length - 1].label,
      rightPartName: backbonePhys.label,
      position: closeJunctionPos,
      junctionSequence: closeLig.scarSequence ?? backbonePhys.leftEnd.sequence,
      metricLabel: closeLig.junctionType,
      warnings: closeWarnings,
    });

    const suffixOffset = assembledSeq.length;
    assembledSeq += vector.sequence.slice(suffixStart);
    const totalLen = assembledSeq.length;
    const vec2Features = remapFeaturesFromSpan(
      vector,
      suffixStart,
      vector.sequence.length,
      suffixLen,
      false,
      false,
      suffixOffset,
      "",
    );
    const vec2Primers = remapPrimersFromSpan(
      vector,
      suffixStart,
      vector.sequence.length,
      suffixLen,
      false,
      false,
      suffixOffset,
      "vec2",
    );

    // Merge origin-wrapping vector features split across vec2 (ending at totalLen) and vec1 (starting at 0)
    // back into a single wrapping segment with a single feature ID.
    const vec2ById = new Map<string, Feature>();
    for (const f2 of vec2Features) {
      vec2ById.set(f2.id, f2);
    }
    const mergedOriginIds = new Set<string>();

    for (const f1 of vec1Features) {
      const f2 = vec2ById.get(f1.id);
      if (
        f2 &&
        f2.segments.length > 0 &&
        f1.segments.length > 0 &&
        f2.segments[f2.segments.length - 1].end === totalLen &&
        f1.segments[0].start === 0
      ) {
        const vec2Last = f2.segments[f2.segments.length - 1];
        const vec1First = f1.segments[0];
        features.push({
          ...f1,
          id: `${f1.id}-vec`,
          segments: [
            ...f2.segments.slice(0, -1),
            { start: vec2Last.start, end: vec1First.end },
            ...f1.segments.slice(1),
          ],
        });
        mergedOriginIds.add(f1.id);
      } else {
        features.push({
          ...f1,
          id: `${f1.id}-vec1`,
        });
      }
    }

    features.push(...insertFeatures);

    for (const f2 of vec2Features) {
      if (mergedOriginIds.has(f2.id)) continue;
      features.push({
        ...f2,
        id: `${f2.id}-vec2`,
      });
    }

    // Preserve origin-wrapping vector primers intact across vec2 + vec1 with a single ID
    const wrappingVecPrimers: Primer[] = [];
    for (const p of vector.primers) {
      if (p.start > p.end && p.start >= suffixStart && p.end <= prefixLen) {
        wrappingVecPrimers.push({
          ...p,
          id: `${p.id}-vec`,
          start: suffixOffset + (p.start - suffixStart),
          end: p.end,
        });
      }
    }

    primers.push(...vec1Primers, ...insertPrimers, ...vec2Primers, ...wrappingVecPrimers);
    sourceSpans.push({
      parentId: vector.id,
      parentName: vector.name,
      parentStart: suffixStart,
      parentEnd: vector.sequence.length,
      childStart: suffixOffset,
      childEnd: suffixOffset + suffixLen,
      color: pickProvenanceColor(0),
    });
  } else {
    // Direct sequential assembly: backbone -> insert0 -> ... -> insertN-1
    for (let i = 0; i < chain.length; i++) {
      const piece = chain[i];
      const offset = assembledSeq.length;
      if (i > 0) {
        const lig = ligationChecks[i - 1];
        const jWarnings: string[] = [];
        if (lig.destroysBothSites) {
          jWarnings.push(
            `Hybrid junction (${chain[i - 1].rightEnd.enzymeName ?? "left"}/${piece.leftEnd.enzymeName ?? "right"}) destroys both parent restriction sites.`,
          );
        }
        junctions.push({
          index: i - 1,
          leftPartName: chain[i - 1].label,
          rightPartName: piece.label,
          position: offset,
          junctionSequence: lig.scarSequence ?? piece.leftEnd.sequence,
          metricLabel: lig.junctionType,
          warnings: jWarnings,
        });
      }

      assembledSeq += piece.sequence;
      const flipOpts = piece.inverted
        ? { origSpanLen: piece.fragment.length, flipCoordOffset: -piece.leftTrimForFlip }
        : undefined;
      features.push(
        ...remapFeaturesFromSpan(
          piece.parent,
          piece.fragment.start,
          piece.fragment.end,
          piece.sequence.length,
          piece.fragment.wrapsOrigin,
          piece.inverted,
          offset,
          i === 0 ? "vec" : `ins${i}`,
          flipOpts,
        ),
      );
      primers.push(
        ...remapPrimersFromSpan(
          piece.parent,
          piece.fragment.start,
          piece.fragment.end,
          piece.sequence.length,
          piece.fragment.wrapsOrigin,
          piece.inverted,
          offset,
          i === 0 ? "vec" : `ins${i}`,
          flipOpts,
        ),
      );
      sourceSpans.push({
        parentId: piece.parent.id,
        parentName: piece.label,
        parentStart: piece.fragment.start,
        parentEnd: piece.fragment.end,
        childStart: offset,
        childEnd: offset + piece.sequence.length,
        inverted: piece.inverted,
        color: pickProvenanceColor(i),
      });
    }

    // Wrap-around closing junction at position 0
    const closeLig = ligationChecks[ligationChecks.length - 1];
    junctions.push({
      index: chain.length - 1,
      leftPartName: chain[chain.length - 1].label,
      rightPartName: chain[0].label,
      position: 0,
      junctionSequence: closeLig.scarSequence ?? chain[0].leftEnd.sequence,
      metricLabel: closeLig.junctionType,
      warnings: closeLig.destroysBothSites
        ? ["Hybrid closing junction destroys both parent restriction sites."]
        : [],
    });
  }

  const allEnzymes = Array.from(new Set([...vectorEnzymes, ...insertEnzymes]));
  const productId = makeUniqueId("construct-rl");
  const defaultName = `${vector.name}-${resolvedInserts.map((ins) => ins.label).join("-")}`;
  const productName = options.productName ?? defaultName;

  const historyNode = createHistoryNode({
    operation: "restriction_ligation",
    summary: `Restriction-ligated ${resolvedInserts.map((r) => r.label).join(" + ")} into ${vector.name} (${allEnzymes.join("/")})`,
    parents: parentConstructs,
    enzymesUsed: allEnzymes,
    sourceSpans,
    parameters: {
      productId,
      vectorEnzymes,
      insertEnzymes,
      dephosphorylateVector,
      directional: !selfLig.compatible,
    },
  });

  const mergedHistory = mergeHistories(parentConstructs, historyNode);

  const product = buildAssembledConstruct({
    id: productId,
    name: productName,
    description: `Restriction/ligation product (${assembledSeq.length} bp) using ${allEnzymes.join(", ")}.`,
    topology: "circular",
    sequence: assembledSeq,
    features,
    primers,
    history: mergedHistory,
    tags: ["restriction-ligation", ...allEnzymes],
    methylation: vector.metadata.methylation,
  });

  // Reading frame check across each junction
  for (const j of junctions) {
    const frameCheck = checkJunctionReadingFrame(product, j.position);
    if (frameCheck.inFrame !== undefined) {
      j.inFrame = frameCheck.inFrame;
    }
    if (frameCheck.warning) {
      j.warnings.push(frameCheck.warning);
      warnings.push(frameCheck.warning);
    }
  }

  const protocolMarkdown = generateBenchProtocol({
    kind: "restriction_ligation",
    productName,
    enzymes: allEnzymes,
    dephosphorylateVector,
    notes: warnings,
  });

  return {
    construct: product,
    primers: [],
    primerOrders: [],
    junctions,
    warnings,
    protocolMarkdown,
  };
}
