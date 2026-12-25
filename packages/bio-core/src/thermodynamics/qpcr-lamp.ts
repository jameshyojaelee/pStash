/**
 * qPCR / TaqMan Hydrolysis Probe Designer & 6-Primer Isothermal LAMP Designer (`@pstash/bio-core`).
 */

import type { Construct } from "../types/index";
import { gcContent, reverseComplement } from "../sequence/iupac";
import { analyzeSecondaryStructure } from "./secondary-structure";
import { calculateTm } from "./tm";

export interface QpcrAssayOptions {
  targetStart?: number;
  targetEnd?: number;
  /** Desired amplicon size range (default: 75-150 bp for high qPCR efficiency). */
  minAmpliconBp?: number;
  maxAmpliconBp?: number;
  /** Target primer Tm (default: 60°C); TaqMan probe targets +8 to +10°C above primers. */
  targetPrimerTm?: number;
  /** Optional exon junction coordinate (0-indexed) that a primer or probe should span. */
  spanExonJunctionBp?: number;
  maxAssays?: number;
}

export interface QpcrOligoSpec {
  sequence: string;
  start: number;
  end: number;
  strand: 1 | -1;
  tm: number;
  gcPercent: number;
}

export interface QpcrTaqManAssay {
  id: string;
  forward: QpcrOligoSpec;
  reverse: QpcrOligoSpec;
  probe: QpcrOligoSpec;
  ampliconLength: number;
  spansExonJunction: boolean;
  score: number;
  warnings: string[];
}

export interface LampPrimerSet {
  id: string;
  f3: QpcrOligoSpec;
  b3: QpcrOligoSpec;
  f2: QpcrOligoSpec;
  f1c: QpcrOligoSpec;
  b2: QpcrOligoSpec;
  b1c: QpcrOligoSpec;
  /** Composite Inner Primers ready to order. */
  fipSequence: string;
  bipSequence: string;
  loopF?: QpcrOligoSpec;
  loopB?: QpcrOligoSpec;
  ampliconLength: number;
  score: number;
}

function makeOligoSpec(
  seq: string,
  start: number,
  end: number,
  strand: 1 | -1,
): QpcrOligoSpec {
  return {
    sequence: seq,
    start,
    end,
    strand,
    tm: Math.round(calculateTm(seq, { polymerase: "taq" }).tm * 10) / 10,
    gcPercent: Math.round(gcContent(seq) * 10) / 10,
  };
}

function remapCircularOligoSpec(
  spec: QpcrOligoSpec,
  originOffset: number,
  seqLen: number,
): QpcrOligoSpec {
  const start = (originOffset + spec.start) % seqLen;
  const rawEnd = (originOffset + spec.end) % seqLen;
  const end = rawEnd === 0 && spec.end > spec.start ? seqLen : rawEnd;
  return { ...spec, start, end };
}

function validateTargetCoordinate(
  val: number | undefined,
  name: string,
  seqLen: number,
  allowSeqLen: boolean,
): void {
  if (val === undefined) return;
  const maxAllowed = allowSeqLen ? seqLen : Math.max(0, seqLen - 1);
  if (!Number.isInteger(val) || val < 0 || val > maxAllowed) {
    throw new RangeError(
      `Invalid ${name} (${String(val)}): expected integer in [0, ${maxAllowed}]`,
    );
  }
}

/**
 * Design ranked qPCR / TaqMan primer + hydrolysis probe assays (70-150 bp amplicons,
 * probe Tm 8-10°C above primers, avoiding 5'-G fluorescence quenching, optional exon-junction spanning).
 */
export function designQpcrAssays(
  construct: Construct,
  options: QpcrAssayOptions = {},
): QpcrTaqManAssay[] {
  const fullSeq = construct.sequence.toUpperCase().replace(/U/g, "T");
  validateTargetCoordinate(options.targetStart, "targetStart", fullSeq.length, true);
  validateTargetCoordinate(options.targetEnd, "targetEnd", fullSeq.length, true);
  if (fullSeq.length > 0) {
    validateTargetCoordinate(options.spanExonJunctionBp, "spanExonJunctionBp", fullSeq.length, false);
  }

  if (
    construct.topology === "circular" &&
    fullSeq.length > 0 &&
    options.targetStart !== undefined &&
    options.targetEnd !== undefined &&
    options.targetStart > options.targetEnd
  ) {
    const seqLen = fullSeq.length;
    if (options.targetStart >= seqLen) {
      throw new RangeError(`Invalid circular wrap targetStart (${options.targetStart}) >= sequence length (${seqLen})`);
    }
    const originOffset = options.targetStart;
    const headEnd = Math.min(originOffset, options.targetEnd);
    const tailLen = seqLen - originOffset;
    const unwrappedSeq = fullSeq.slice(originOffset) + fullSeq.slice(0, headEnd);
    let mappedJunc: number | undefined;
    if (options.spanExonJunctionBp !== undefined) {
      if (options.spanExonJunctionBp >= originOffset && options.spanExonJunctionBp < seqLen) {
        mappedJunc = options.spanExonJunctionBp - originOffset;
      } else if (options.spanExonJunctionBp >= 0 && options.spanExonJunctionBp <= headEnd) {
        mappedJunc = tailLen + options.spanExonJunctionBp;
      }
    }
    const unwrappedAssays = designQpcrAssays(
      { ...construct, topology: "linear", sequence: unwrappedSeq },
      {
        ...options,
        targetStart: 0,
        targetEnd: unwrappedSeq.length,
        spanExonJunctionBp: mappedJunc,
      },
    );
    return unwrappedAssays.map((a) => {
      const forward = remapCircularOligoSpec(a.forward, originOffset, seqLen);
      const reverse = remapCircularOligoSpec(a.reverse, originOffset, seqLen);
      const probe = remapCircularOligoSpec(a.probe, originOffset, seqLen);
      return {
        ...a,
        id: `qpcr-${forward.start}-${reverse.end}`,
        forward,
        reverse,
        probe,
      };
    });
  }

  const minAmp = Math.max(60, options.minAmpliconBp ?? 75);
  const maxAmp = Math.max(minAmp, options.maxAmpliconBp ?? 150);

  // Full-plasmid circular scan (no explicit sub-window): append wrap-around overhang so amplicons
  // crossing origin 0 (including `spanExonJunctionBp: 0`) are discovered seamlessly.
  if (
    construct.topology === "circular" &&
    fullSeq.length >= minAmp &&
    options.targetStart === undefined &&
    options.targetEnd === undefined
  ) {
    const seqLen = fullSeq.length;
    const wrapPad = Math.min(seqLen, maxAmp);
    const wrappedSeq = fullSeq + fullSeq.slice(0, wrapPad);
    const mappedJunc =
      options.spanExonJunctionBp === 0 ? seqLen : options.spanExonJunctionBp;
    const rawAssays = designQpcrAssays(
      { ...construct, topology: "linear", sequence: wrappedSeq },
      {
        ...options,
        targetStart: 0,
        targetEnd: wrappedSeq.length,
        spanExonJunctionBp: mappedJunc,
        maxAssays: (options.maxAssays ?? 5) * 3,
      },
    );
    const maxOut = options.maxAssays ?? 5;
    const deduped: QpcrTaqManAssay[] = [];
    for (const a of rawAssays) {
      if (a.forward.start >= seqLen) continue;
      const forward = remapCircularOligoSpec(a.forward, 0, seqLen);
      const reverse = remapCircularOligoSpec(a.reverse, 0, seqLen);
      const probe = remapCircularOligoSpec(a.probe, 0, seqLen);
      const tooClose = deduped.some(
        (s) =>
          Math.abs(s.forward.start - forward.start) < 6 &&
          Math.abs(s.reverse.end - reverse.end) < 6,
      );
      if (!tooClose) {
        deduped.push({
          ...a,
          id: `qpcr-${forward.start}-${reverse.end}`,
          forward,
          reverse,
          probe,
        });
        if (deduped.length >= maxOut) break;
      }
    }
    return deduped;
  }

  const startBound = Math.max(0, options.targetStart ?? 0);
  const endBound = Math.min(fullSeq.length, options.targetEnd ?? fullSeq.length);
  const targetPrimerTm = options.targetPrimerTm ?? 60;
  const targetProbeTm = targetPrimerTm + 9;
  const maxAssays = options.maxAssays ?? 5;
  const junc = options.spanExonJunctionBp;

  if (endBound - startBound < minAmp) return [];

  // Build candidate forward-start positions spanning the whole template,
  // plus dense junction-anchored positions when `spanExonJunctionBp` is specified.
  const fStartSet = new Set<number>();
  const span = endBound - startBound - minAmp;
  const step = Math.max(4, Math.floor(span / 28));
  for (let fStart = startBound; fStart <= endBound - minAmp; fStart += step) {
    fStartSet.add(fStart);
  }
  if (junc !== undefined && junc > startBound && junc < endBound) {
    // Anchor windows where forward primer, internal probe, or reverse primer spans `junc`
    for (let f = Math.max(startBound, junc - 20); f <= Math.min(endBound - minAmp, junc - 4); f += 4) {
      fStartSet.add(f);
    }
    for (let f = Math.max(startBound, junc - maxAmp + 24); f <= Math.min(endBound - minAmp, junc - 24); f += 8) {
      fStartSet.add(f);
    }
    for (let f = Math.max(startBound, junc - maxAmp + 4); f <= Math.min(endBound - minAmp, junc - minAmp + 20); f += 8) {
      fStartSet.add(f);
    }
  }

  // Candidate amplicon lengths across [minAmp, maxAmp] instead of locking to midpoint
  const ampLengths: number[] = [];
  if (maxAmp === minAmp) {
    ampLengths.push(minAmp);
  } else {
    const mid = Math.round((minAmp + maxAmp) / 2);
    const q1 = Math.round(minAmp + (maxAmp - minAmp) / 3);
    const q3 = Math.round(minAmp + ((maxAmp - minAmp) * 2) / 3);
    for (const a of [minAmp, q1, mid, q3, maxAmp]) {
      if (!ampLengths.includes(a)) ampLengths.push(a);
    }
  }

  const assays: QpcrTaqManAssay[] = [];
  const fStarts = [...fStartSet].sort((a, b) => a - b);

  for (const fStart of fStarts) {
    // Pick best forward primer length 18-26 nt
    let bestF: QpcrOligoSpec | null = null;
    let bestFDelta = Infinity;
    for (let fLen = 18; fLen <= 26; fLen++) {
      if (fStart + fLen > endBound) break;
      const fSeq = fullSeq.slice(fStart, fStart + fLen);
      if (fSeq.length < fLen || fSeq.includes("N") || !/^[ACGT]+$/.test(fSeq)) continue;
      const spec = makeOligoSpec(fSeq, fStart, fStart + fLen, 1);
      if (spec.gcPercent < 30 || spec.gcPercent > 70) continue;
      const gcPen = spec.gcPercent < 35 ? (35 - spec.gcPercent) * 0.25 : spec.gcPercent > 65 ? (spec.gcPercent - 65) * 0.25 : 0;
      const d = Math.abs(spec.tm - targetPrimerTm) + gcPen;
      if (d < bestFDelta) {
        bestFDelta = d;
        bestF = spec;
      }
    }
    if (!bestF || bestFDelta > 5.5) continue;

    // Candidate reverse end coordinates across [minAmp, maxAmp], plus junction-anchored R ends
    const rEndSet = new Set<number>();
    for (const amp of ampLengths) {
      const rEnd = fStart + amp;
      if (rEnd <= endBound) rEndSet.add(rEnd);
    }
    if (junc !== undefined) {
      for (let off = 4; off <= 20; off += 4) {
        const rEnd = junc + off;
        const amp = rEnd - fStart;
        if (amp >= minAmp && amp <= maxAmp && rEnd <= endBound) {
          rEndSet.add(rEnd);
        }
      }
    }

    let bestPairForF: QpcrTaqManAssay | null = null;

    for (const rTargetEnd of rEndSet) {
      let bestR: QpcrOligoSpec | null = null;
      let bestRDelta = Infinity;
      for (let rLen = 18; rLen <= 26; rLen++) {
        const rStart = rTargetEnd - rLen;
        if (rStart <= bestF.end + 22) continue;
        const rSeq = reverseComplement(fullSeq.slice(rStart, rTargetEnd));
        if (rSeq.includes("N") || !/^[ACGT]+$/.test(rSeq)) continue;
        const spec = makeOligoSpec(rSeq, rStart, rTargetEnd, -1);
        if (spec.gcPercent < 30 || spec.gcPercent > 70) continue;
        const gcPen = spec.gcPercent < 35 ? (35 - spec.gcPercent) * 0.25 : spec.gcPercent > 65 ? (spec.gcPercent - 65) * 0.25 : 0;
        const d = Math.abs(spec.tm - bestF.tm) + gcPen;
        if (d < bestRDelta) {
          bestRDelta = d;
          bestR = spec;
        }
      }
      if (!bestR || bestRDelta > 4.5) continue;

      const primerAvgTm = (bestF.tm + bestR.tm) / 2;
      const innerStart = bestF.end + 2;
      const innerEnd = bestR.start - 2;
      if (innerEnd - innerStart < 18) continue;

      // Pick best internal TaqMan probe between bestF.end + 2 and bestR.start - 2
      let bestProbe: QpcrOligoSpec | null = null;
      let bestProbeCost = Infinity;
      const fOrRSpansJunc =
        junc !== undefined &&
        ((bestF.start < junc && bestF.end > junc) || (bestR.start < junc && bestR.end > junc));

      for (let pStart = innerStart; pStart <= innerEnd - 18; pStart += 3) {
        for (let pLen = 18; pLen <= 32; pLen += 2) {
          if (pStart + pLen > innerEnd) break;
          const rawFwd = fullSeq.slice(pStart, pStart + pLen);
          if (rawFwd.includes("N") || !/^[ACGT]+$/.test(rawFwd)) continue;
          const rawGc = gcContent(rawFwd);
          if (rawGc < 30 || rawGc > 75) continue;
          const rawRev = reverseComplement(rawFwd);
          // Prefer strand with more C than G and no 5'-G (which quenches FAM)
          const cFwd = (rawFwd.match(/C/g) ?? []).length;
          const gFwd = (rawFwd.match(/G/g) ?? []).length;
          const useFwd = cFwd >= gFwd && !rawFwd.startsWith("G");
          const chosenSeq = useFwd ? rawFwd : !rawRev.startsWith("G") ? rawRev : rawFwd;
          const strand: 1 | -1 = chosenSeq === rawFwd ? 1 : -1;
          const spec = makeOligoSpec(chosenSeq, pStart, pStart + pLen, strand);
          if (spec.tm <= primerAvgTm) continue;

          const probeSpansJunc = junc !== undefined && pStart < junc && pStart + pLen > junc;
          const juncBonus = junc !== undefined && (fOrRSpansJunc || probeSpansJunc) ? -6 : 0;
          const gcPen =
            spec.gcPercent < 35
              ? (35 - spec.gcPercent) * 0.5
              : spec.gcPercent > 65
                ? (spec.gcPercent - 65) * 0.5
                : 0;
          const cost =
            Math.abs(spec.tm - targetProbeTm) +
            (chosenSeq.startsWith("G") ? 6 : 0) +
            gcPen +
            juncBonus;
          if (cost < bestProbeCost) {
            bestProbeCost = cost;
            bestProbe = spec;
          }
        }
      }

      if (!bestProbe) continue;

      const warnings: string[] = [];
      if (bestProbe.sequence.startsWith("G")) {
        warnings.push("Probe starts with 5′ G (may partially quench FAM reporter).");
      }
      const tmGap = bestProbe.tm - primerAvgTm;
      if (tmGap < 5) {
        const gapStr = `${tmGap >= 0 ? "+" : ""}${tmGap.toFixed(1)}°C`;
        warnings.push(`Probe Tm delta (${gapStr}) is narrower than ideal +8–10°C.`);
      }
      const sec = analyzeSecondaryStructure(bestProbe.sequence, { polymerase: "taq" });
      if (sec.hairpin.severity === "critical") {
        warnings.push("Probe has strong predicted hairpin.");
      }

      const spansExonJunction =
        junc !== undefined &&
        ((bestF.start < junc && bestF.end > junc) ||
          (bestR.start < junc && bestR.end > junc) ||
          (bestProbe.start < junc && bestProbe.end > junc));

      const score = Math.max(
        10,
        Math.min(
          99,
          Math.round(
            (95 -
              bestFDelta * 3 -
              bestRDelta * 4 -
              Math.abs(tmGap - 9) * 2.5 -
              warnings.length * 8 +
              (spansExonJunction ? 10 : 0)) *
              10,
          ) / 10,
        ),
      );

      const candidate: QpcrTaqManAssay = {
        id: `qpcr-${fStart}-${rTargetEnd}`,
        forward: bestF,
        reverse: bestR,
        probe: bestProbe,
        ampliconLength: rTargetEnd - fStart,
        spansExonJunction,
        score,
        warnings,
      };

      if (
        !bestPairForF ||
        (candidate.spansExonJunction && !bestPairForF.spansExonJunction) ||
        (candidate.spansExonJunction === bestPairForF.spansExonJunction &&
          candidate.score > bestPairForF.score)
      ) {
        bestPairForF = candidate;
      }
    }

    if (bestPairForF) {
      assays.push(bestPairForF);
    }
  }

  assays.sort((a, b) => {
    if (junc !== undefined && a.spansExonJunction !== b.spansExonJunction) {
      return a.spansExonJunction ? -1 : 1;
    }
    return b.score - a.score;
  });

  // Return top distinct assays (avoid returning near-identical shifted duplicates)
  const selected: QpcrTaqManAssay[] = [];
  for (const a of assays) {
    if (selected.length >= maxAssays) break;
    const tooClose = selected.some(
      (s) => Math.abs(s.forward.start - a.forward.start) < 6 && Math.abs(s.reverse.end - a.reverse.end) < 6,
    );
    if (!tooClose) selected.push(a);
  }
  return selected;
}

/**
 * Dynamically size a LAMP sub-primer anchored at `anchor` (5' end on top strand when `fromStart=true`,
 * or 3' end on top strand when `fromStart=false`) to hit `targetTm` within `[minLen, maxLen]`.
 */
function pickLampOligo(
  fullSeq: string,
  anchor: number,
  fromStart: boolean,
  strand: 1 | -1,
  minLen: number,
  maxLen: number,
  targetTm: number,
  minBound: number,
  maxBound: number,
): QpcrOligoSpec | null {
  let best: QpcrOligoSpec | null = null;
  let bestCost = Infinity;

  for (let shift = 0; shift <= 4; shift++) {
    const effAnchor = fromStart ? anchor + shift : anchor - shift;
    for (let len = minLen; len <= maxLen; len++) {
      const start = fromStart ? effAnchor : effAnchor - len;
      const end = fromStart ? effAnchor + len : effAnchor;
      if (start < minBound || end > maxBound) continue;
      const raw = fullSeq.slice(start, end);
      if (raw.length < len || raw.includes("N") || !/^[ACGT]+$/.test(raw)) continue;
      const seq = strand === 1 ? raw : reverseComplement(raw);
      if (/(A{6,}|C{6,}|G{6,}|T{6,})/.test(seq)) continue;
      const spec = makeOligoSpec(seq, start, end, strand);
      if (spec.gcPercent < 22 || spec.gcPercent > 78) continue;
      if (Math.abs(spec.tm - targetTm) > 9.0) continue;
      const gcPen =
        spec.gcPercent < 35
          ? (35 - spec.gcPercent) * 0.4
          : spec.gcPercent > 65
            ? (spec.gcPercent - 65) * 0.4
            : 0;
      const cost = Math.abs(spec.tm - targetTm) + gcPen + shift * 0.25;
      if (cost < bestCost) {
        bestCost = cost;
        best = spec;
      }
    }
  }
  return best;
}

/**
 * Design 6-primer isothermal LAMP primer sets (`F3`, `B3`, `FIP = F1c+F2`, `BIP = B1c+B2`, `LoopF`, `LoopB`).
 * Scans candidate windows across the template and dynamically sizes every region to meet Bst 2.0 Tm targets
 * (F3/B3/F2/B2 ~60°C, F1c/B1c ~65°C, LoopF/LoopB ~63°C).
 */
export function designLampPrimers(
  construct: Construct,
  options: { targetStart?: number; targetEnd?: number; maxSets?: number } = {},
): LampPrimerSet[] {
  const fullSeq = construct.sequence.toUpperCase().replace(/U/g, "T");
  validateTargetCoordinate(options.targetStart, "targetStart", fullSeq.length, true);
  validateTargetCoordinate(options.targetEnd, "targetEnd", fullSeq.length, true);

  if (
    construct.topology === "circular" &&
    fullSeq.length > 0 &&
    options.targetStart !== undefined &&
    options.targetEnd !== undefined &&
    options.targetStart > options.targetEnd
  ) {
    const seqLen = fullSeq.length;
    if (options.targetStart >= seqLen) {
      throw new RangeError(`Invalid circular wrap targetStart (${options.targetStart}) >= sequence length (${seqLen})`);
    }
    const originOffset = options.targetStart;
    const headEnd = Math.min(originOffset, options.targetEnd);
    const unwrappedSeq = fullSeq.slice(originOffset) + fullSeq.slice(0, headEnd);
    const unwrappedSets = designLampPrimers(
      { ...construct, topology: "linear", sequence: unwrappedSeq },
      { ...options, targetStart: 0, targetEnd: unwrappedSeq.length },
    );
    return unwrappedSets.map((s) => {
      const f3 = remapCircularOligoSpec(s.f3, originOffset, seqLen);
      const b3 = remapCircularOligoSpec(s.b3, originOffset, seqLen);
      const f2 = remapCircularOligoSpec(s.f2, originOffset, seqLen);
      const f1c = remapCircularOligoSpec(s.f1c, originOffset, seqLen);
      const b2 = remapCircularOligoSpec(s.b2, originOffset, seqLen);
      const b1c = remapCircularOligoSpec(s.b1c, originOffset, seqLen);
      const loopF = s.loopF ? remapCircularOligoSpec(s.loopF, originOffset, seqLen) : undefined;
      const loopB = s.loopB ? remapCircularOligoSpec(s.loopB, originOffset, seqLen) : undefined;
      return {
        ...s,
        id: `lamp-${f3.start}`,
        f3,
        b3,
        f2,
        f1c,
        b2,
        b1c,
        ...(loopF ? { loopF } : {}),
        ...(loopB ? { loopB } : {}),
      };
    });
  }

  if (
    construct.topology === "circular" &&
    fullSeq.length >= 190 &&
    options.targetStart === undefined &&
    options.targetEnd === undefined
  ) {
    const seqLen = fullSeq.length;
    const wrapPad = Math.min(seqLen, 260);
    const wrappedSeq = fullSeq + fullSeq.slice(0, wrapPad);
    const rawSets = designLampPrimers(
      { ...construct, topology: "linear", sequence: wrappedSeq },
      { targetStart: 0, targetEnd: wrappedSeq.length, maxSets: (options.maxSets ?? 3) * 3 },
    );
    const maxOut = options.maxSets ?? 3;
    const remapped: LampPrimerSet[] = [];
    for (const s of rawSets) {
      if (s.f3.start >= seqLen) continue;
      const f3 = remapCircularOligoSpec(s.f3, 0, seqLen);
      const b3 = remapCircularOligoSpec(s.b3, 0, seqLen);
      const f2 = remapCircularOligoSpec(s.f2, 0, seqLen);
      const f1c = remapCircularOligoSpec(s.f1c, 0, seqLen);
      const b2 = remapCircularOligoSpec(s.b2, 0, seqLen);
      const b1c = remapCircularOligoSpec(s.b1c, 0, seqLen);
      const loopF = s.loopF ? remapCircularOligoSpec(s.loopF, 0, seqLen) : undefined;
      const loopB = s.loopB ? remapCircularOligoSpec(s.loopB, 0, seqLen) : undefined;
      const overlaps = remapped.some((prev) => Math.abs(prev.f3.start - f3.start) < 20);
      if (!overlaps) {
        remapped.push({
          ...s,
          id: `lamp-${f3.start}`,
          f3,
          b3,
          f2,
          f1c,
          b2,
          b1c,
          ...(loopF ? { loopF } : {}),
          ...(loopB ? { loopB } : {}),
        });
        if (remapped.length >= maxOut) break;
      }
    }
    return remapped;
  }
  const start = Math.max(0, options.targetStart ?? 0);
  const end = Math.min(fullSeq.length, options.targetEnd ?? fullSeq.length);
  const maxSets = options.maxSets ?? 3;
  const availLen = end - start;
  if (availLen < 190) return [];

  const sets: LampPrimerSet[] = [];
  const minWindow = 190;
  const maxWindow = Math.min(availLen, 260);
  const scanRange = Math.max(0, availLen - minWindow);
  // Scan up to ~55 windows across the target template instead of <= 8 fixed slices
  const step = scanRange === 0 ? 1 : Math.max(8, Math.floor(scanRange / 55));

  for (let s = start; s <= end - minWindow; s += step) {
    const winEnd = Math.min(end, s + maxWindow);
    const winLen = winEnd - s;
    const compact = winLen < 210;

    // 1. F3 (+1) near window start, target Tm 60°C
    const f3 = pickLampOligo(fullSeq, s, true, 1, 16, 25, 60, s, winEnd);
    if (!f3) continue;

    // 2. F2 (+1) 1-6 bp downstream of F3, target Tm 60°C
    const f2Gap = compact ? 1 : 3;
    const f2 = pickLampOligo(fullSeq, f3.end + f2Gap, true, 1, 16, 25, 60, f3.end + 1, winEnd);
    if (!f2) continue;

    // 3. LoopF (-1) in the F2..F1c loop region (15-24 nt), target Tm 63°C
    const loopFGap = compact ? 1 : 2;
    const loopF = pickLampOligo(
      fullSeq,
      f2.end + loopFGap,
      true,
      -1,
      15,
      23,
      63,
      f2.end + 1,
      winEnd,
    );
    if (!loopF) continue;

    // 4. F1c (-1) downstream of LoopF, target Tm 65°C
    const f1cGap = compact ? 1 : 2;
    const f1c = pickLampOligo(
      fullSeq,
      loopF.end + f1cGap,
      true,
      -1,
      18,
      27,
      65,
      loopF.end + 1,
      winEnd,
    );
    if (!f1c) continue;

    // 5. B1c (+1) downstream of F1c (small central spacer 2-18 bp), target Tm 65°C
    const centerGap = compact ? 2 : 10;
    const b1c = pickLampOligo(
      fullSeq,
      f1c.end + centerGap,
      true,
      1,
      18,
      27,
      65,
      f1c.end + 1,
      winEnd,
    );
    if (!b1c) continue;

    // 6. LoopB (+1) in the B1c..B2 loop region, target Tm 63°C
    const loopBGap = compact ? 1 : 2;
    const loopB = pickLampOligo(
      fullSeq,
      b1c.end + loopBGap,
      true,
      1,
      15,
      23,
      63,
      b1c.end + 1,
      winEnd,
    );
    if (!loopB) continue;

    // 7. B2 (-1) downstream of LoopB, target Tm 60°C
    const b2Gap = compact ? 1 : 4;
    const b2 = pickLampOligo(
      fullSeq,
      loopB.end + b2Gap,
      true,
      -1,
      16,
      25,
      60,
      loopB.end + 1,
      winEnd,
    );
    if (!b2) continue;

    // 8. B3 (-1) downstream of B2, target Tm 60°C
    const b3Gap = compact ? 1 : 4;
    const b3 = pickLampOligo(
      fullSeq,
      b2.end + b3Gap,
      true,
      -1,
      16,
      25,
      60,
      b2.end + 1,
      winEnd,
    );
    if (!b3) continue;
    // Reject LAMP amplicons spanning ambiguous 'N' bases anywhere in the [F3..B3] dumbbell template
    if (!/^[ACGT]+$/.test(fullSeq.slice(f3.start, b3.end))) continue;

    const fipSequence = `${f1c.sequence}${f2.sequence}`;
    const bipSequence = `${b1c.sequence}${b2.sequence}`;

    const allOligos = [f3, b3, f2, b2, f1c, b1c, loopF, loopB];
    const tmSpread =
      Math.abs(f3.tm - 60) +
      Math.abs(b3.tm - 60) +
      Math.abs(f2.tm - 60) +
      Math.abs(b2.tm - 60) +
      Math.abs(f1c.tm - 65) +
      Math.abs(b1c.tm - 65) +
      Math.abs(loopF.tm - 63) * 0.7 +
      Math.abs(loopB.tm - 63) * 0.7;

    let gcPenalty = 0;
    let extremeTmPenalty = 0;
    for (const o of allOligos) {
      if (o.gcPercent < 35) gcPenalty += (35 - o.gcPercent) * 0.3;
      else if (o.gcPercent > 65) gcPenalty += (o.gcPercent - 65) * 0.3;
      if (o.tm < 52 || o.tm > 72) extremeTmPenalty += 8;
    }

    const fipSec = analyzeSecondaryStructure(fipSequence, { polymerase: "taq" });
    const bipSec = analyzeSecondaryStructure(bipSequence, { polymerase: "taq" });
    const secPenalty =
      (fipSec.hairpin.severity === "critical" ? 6 : 0) +
      (bipSec.hairpin.severity === "critical" ? 6 : 0) +
      (fipSec.selfDimer.severity === "critical" ? 5 : 0) +
      (bipSec.selfDimer.severity === "critical" ? 5 : 0);

    const score = Math.max(
      10,
      Math.min(
        98,
        Math.round((98 - tmSpread * 0.9 - gcPenalty - extremeTmPenalty - secPenalty) * 10) / 10,
      ),
    );

    sets.push({
      id: `lamp-${f3.start}`,
      f3,
      b3,
      f2,
      f1c,
      b2,
      b1c,
      fipSequence,
      bipSequence,
      loopF,
      loopB,
      ampliconLength: b3.end - f3.start,
      score,
    });
  }

  sets.sort((a, b) => b.score - a.score);

  // Deduplicate heavily overlapping sets so top results span distinct regions when available
  const selected: LampPrimerSet[] = [];
  for (const s of sets) {
    if (selected.length >= maxSets) break;
    const overlaps = selected.some((prev) => Math.abs(prev.f3.start - s.f3.start) < 30);
    if (!overlaps) selected.push(s);
  }
  if (selected.length < maxSets) {
    for (const s of sets) {
      if (selected.length >= maxSets) break;
      if (!selected.includes(s)) selected.push(s);
    }
  }
  return selected;
}
