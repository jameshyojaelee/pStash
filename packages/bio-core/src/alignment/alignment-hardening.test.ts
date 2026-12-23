import { describe, expect, it } from "vitest";
import { PET28A_EGFP_CONSTRUCT, PUC19_CONSTRUCT } from "../fixtures/starter-plasmids";
import { createBaseConstruct } from "../index";
import { complement, reverseComplement } from "../sequence/iupac";
import type { Ab1TraceData, BaseChannel } from "../types/alignment";
import type { Construct, Feature } from "../types/construct";
import {
  alignMultipleSequences,
  alignPairwise,
  classifyVariants,
  createReferenceKmerIndex,
  detectMixedPeaks,
  findSeedClusters,
  isCodingFeature,
  trimByMottQuality,
  verifySangerTraces,
  verifyWholePlasmid,
} from "./index";

function makeConstruct(params: {
  name: string;
  sequence: string;
  topology: "circular" | "linear";
  features?: Feature[];
}): Construct {
  const c = createBaseConstruct({
    name: params.name,
    sequence: params.sequence,
    topology: params.topology,
  });
  if (params.features) c.features = params.features;
  return c;
}

function makeSyntheticTrace(
  sequence: string,
  opts: {
    fileName?: string;
    sampleName?: string;
    qualities?: number[];
    trimStart?: number;
    trimEnd?: number;
    mixedAt?: Array<{ pos: number; secondaryBase: BaseChannel; ratio: number }>;
  } = {},
): Ab1TraceData {
  const n = sequence.length;
  const spacing = 10;
  const totalSamples = n * spacing + spacing;
  const traces: Record<BaseChannel, number[]> = {
    A: new Array<number>(totalSamples).fill(10),
    C: new Array<number>(totalSamples).fill(10),
    G: new Array<number>(totalSamples).fill(10),
    T: new Array<number>(totalSamples).fill(10),
  };
  const mixedMap = new Map<number, { secondaryBase: BaseChannel; ratio: number }>();
  for (const m of opts.mixedAt ?? []) {
    mixedMap.set(m.pos, { secondaryBase: m.secondaryBase, ratio: m.ratio });
  }
  const peakLocations: number[] = [];
  for (let i = 0; i < n; i++) {
    const center = i * spacing + 5;
    peakLocations.push(center);
    const ch = sequence[i] as BaseChannel;
    if (ch === "A" || ch === "C" || ch === "G" || ch === "T") {
      traces[ch][center] = 1200;
      const mix = mixedMap.get(i);
      if (mix) {
        traces[mix.secondaryBase][center] = Math.round(1200 * mix.ratio);
      }
    }
  }
  const qualities = opts.qualities ?? new Array<number>(n).fill(45);
  return {
    fileName: opts.fileName ?? "test.ab1",
    sampleName: opts.sampleName ?? "test",
    sequence,
    qualities,
    peakLocations,
    traces,
    channelOrder: ["G", "A", "T", "C"],
    trimStart: opts.trimStart ?? 0,
    trimEnd: opts.trimEnd ?? n,
    meanQuality:
      qualities.length > 0
        ? qualities.reduce((a, b) => a + b, 0) / qualities.length
        : 0,
  };
}

function flipBase(b: string): string {
  if (b === "A") return "G";
  if (b === "C") return "T";
  if (b === "G") return "A";
  return "C";
}

function deterministicSeq(length: number, seed: number): string {
  const bases = "ACGT";
  let state = seed >>> 0;
  let out = "";
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += bases[(state >>> 24) & 3];
  }
  return out;
}

describe("Hardening regressions — 1. nanopore-verify.ts", () => {
  it("adapts effectiveMinDepth on a 4-read pile when minDepth is omitted instead of falsely reporting verified", () => {
    const refSeq = PUC19_CONSTRUCT.sequence.slice(0, 500);
    const ref = makeConstruct({ name: "LowDepth4", topology: "circular", sequence: refSeq });
    const mutPos = 220;
    const alt = flipBase(refSeq[mutPos]);
    const mutSeq = refSeq.slice(0, mutPos) + alt + refSeq.slice(mutPos + 1);

    // 4 reads, 3 carry a true SNP -> default minDepth omitted must adapt to min(5, 4) = 4 and call the SNP
    const reads = [
      { id: "r1", sequence: mutSeq },
      { id: "r2", sequence: mutSeq },
      { id: "r3", sequence: mutSeq },
      { id: "r4", sequence: refSeq },
    ];

    const report = verifyWholePlasmid(ref, reads, { verificationMode: "read_pile" });
    expect(report.passed).toBe(false);
    expect(report.status).toBe("mismatches");
    expect(report.verificationStatus).toBe("mismatches");
    expect(report.variants.some((v) => v.refPos === mutPos && v.readBase === alt)).toBe(true);
  });

  it("rejects local low-depth dips below effectiveMinDepth as insufficient_coverage (never false-verified)", () => {
    const refSeq = deterministicSeq(1000, 101);
    const ref = makeConstruct({ name: "LocalDip", topology: "linear", sequence: refSeq });

    // 8 reads cover [0..880) at 8x depth; only 2 reads cover [880..1000) (12% of construct) with a hidden SNP
    const hiddenPos = 940;
    const mutTail =
      refSeq.slice(800, hiddenPos) + flipBase(refSeq[hiddenPos]) + refSeq.slice(hiddenPos + 1);
    const reads = [
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `cov-left-${i}`,
        sequence: refSeq.slice(0, 880),
      })),
      { id: "dip-1", sequence: mutTail },
      { id: "dip-2", sequence: mutTail },
    ];

    const report = verifyWholePlasmid(ref, reads, {
      verificationMode: "read_pile",
      minDepth: 5,
      minCoveragePercent: 95,
    });

    // 100% covered at >=1x, but only 88% covered at >=5x callable depth -> MUST fail as insufficient_coverage
    expect(report.coveragePercent).toBe(100);
    expect(report.passed).toBe(false);
    expect(report.status).toBe("insufficient_coverage");
    expect(report.verificationStatus).toBe("unverified");
  });

  it("calls variants when refCount / depth < 0.5 (split multi-allelic SNPs, all-N bases, and noisy-length homopolymer deletions)", () => {
    const refSeq = deterministicSeq(400, 202);
    const ref = makeConstruct({ name: "LowRefSupport", topology: "linear", sequence: refSeq });

    // Case A: Split multi-allelic SNP at pos 150 (1 ref + 3 each of the 3 alt bases -> max single alt 30% < 35%, ref 10% < 50%)
    const posA = 150;
    const refBaseA = refSeq[posA];
    const altsA = ["A", "C", "G", "T"].filter((b) => b !== refBaseA);
    const splitReads = [
      { id: "ref-1", sequence: refSeq },
      ...altsA.flatMap((alt, ai) =>
        [0, 1, 2].map((k) => ({
          id: `alt-${ai}-${k}`,
          sequence: refSeq.slice(0, posA) + alt + refSeq.slice(posA + 1),
        })),
      ),
    ];
    const splitReport = verifyWholePlasmid(ref, splitReads, {
      verificationMode: "read_pile",
      minDepth: 5,
      minAlleleFraction: 0.35,
    });
    expect(splitReport.passed).toBe(false);
    expect(splitReport.status).toBe("mismatches");
    expect(splitReport.variants.some((v) => v.refPos === posA)).toBe(true);

    // Case B: Mostly-N bases at pos 200 (8 N + 2 ref -> refCount/depth = 0.2 < 0.5)
    const posB = 200;
    const nReads = [
      ...Array.from({ length: 8 }, (_, i) => ({
        id: `n-${i}`,
        sequence: refSeq.slice(0, posB) + "N" + refSeq.slice(posB + 1),
      })),
      { id: "wt-1", sequence: refSeq },
      { id: "wt-2", sequence: refSeq },
    ];
    const nReport = verifyWholePlasmid(ref, nReads, {
      verificationMode: "read_pile",
      minDepth: 5,
      minAlleleFraction: 0.35,
    });
    expect(nReport.passed).toBe(false);
    expect(nReport.status).toBe("mismatches");
    expect(nReport.variants.some((v) => v.refPos === posB && v.type === "ambiguous")).toBe(true);

    // Case C: Noisy-length deletions at pos 250 (2x 1-bp, 2x 2-bp, 2x 3-bp del + 4 WT -> each del 20% < 35%, total 60% >= 35%)
    const posC = 250;
    const delReads = [
      ...[1, 1, 2, 2, 3, 3].map((dLen, i) => ({
        id: `del-${i}`,
        sequence: refSeq.slice(0, posC) + refSeq.slice(posC + dLen),
      })),
      ...Array.from({ length: 4 }, (_, i) => ({ id: `wt-${i}`, sequence: refSeq })),
    ];
    const delReport = verifyWholePlasmid(ref, delReads, {
      verificationMode: "read_pile",
      minDepth: 5,
      minAlleleFraction: 0.35,
    });
    expect(delReport.passed).toBe(false);
    expect(delReport.status).toBe("mismatches");
    expect(delReport.variants.some((v) => v.type === "deletion")).toBe(true);
  });

  it("never claims '100% identity' in summary when accepted reads contain per-read sequencing errors", () => {
    const refSeq = deterministicSeq(500, 303);
    const ref = makeConstruct({ name: "NoisyVerified", topology: "linear", sequence: refSeq });

    // 10 reads, each has 2 distinct private SNPs -> consensus matches ref 100%, mean read identity ~99.6%
    const reads = Array.from({ length: 10 }, (_, r) => {
      const p1 = 20 + r * 20;
      const p2 = 250 + r * 20;
      const chars = refSeq.split("");
      chars[p1] = flipBase(chars[p1]);
      chars[p2] = flipBase(chars[p2]);
      return { id: `noisy-${r}`, sequence: chars.join("") };
    });

    const report = verifyWholePlasmid(ref, reads, {
      verificationMode: "read_pile",
      minDepth: 5,
    });
    expect(report.passed).toBe(true);
    expect(report.status).toBe("verified");
    expect(report.summary).not.toContain("100% identity");
    expect(report.summary).toContain("mean read identity");
  });

  it("calls linear 3'-end insertions at pos === refLen", () => {
    const refSeq = deterministicSeq(300, 404);
    const ref = makeConstruct({ name: "Linear3PrimeIns", topology: "linear", sequence: refSeq });
    // Choose a 3'-end insertion whose bases cannot left-shift across refSeq[refLen - 1]
    const lastBase = refSeq[refSeq.length - 1];
    const ins3 = lastBase === "C" ? "GATG" : "CCCC";
    const reads = Array.from({ length: 6 }, (_, i) => ({
      id: `r-${i}`,
      sequence: refSeq + ins3,
    }));

    const report = verifyWholePlasmid(ref, reads, {
      verificationMode: "read_pile",
      minDepth: 5,
    });
    expect(report.passed).toBe(false);
    expect(report.status).toBe("mismatches");
    expect(
      report.variants.some(
        (v) => v.type === "insertion" && v.refPos === refSeq.length && v.readBase === ins3,
      ),
    ).toBe(true);
    expect(report.consensusSequence.endsWith(ins3)).toBe(true);
  });

  it("prevents >1x concatemer reads from inflating per-base pileup depth", () => {
    const refSeq = deterministicSeq(250, 505);
    const ref = makeConstruct({ name: "ConcatemerGuard", topology: "circular", sequence: refSeq });
    const concatemer = refSeq + refSeq + refSeq.slice(0, 100); // 2.4x circular concatemer

    const report = verifyWholePlasmid(ref, [{ id: "concat-1", sequence: concatemer }], {
      verificationMode: "read_pile",
      minDepth: 2,
    });

    // Single read MUST contribute at most 1x depth per reference base
    expect(report.maxDepth).toBe(1);
    expect(report.meanDepth).toBe(1);
    expect(report.status).toBe("insufficient_coverage");
    expect(report.passed).toBe(false);
  });

  it("does not silently discard reads #2..N when verificationMode is 'consensus', and labels linear consensus accurately", () => {
    const refSeq = deterministicSeq(400, 606);
    const linearRef = makeConstruct({ name: "LinCons", topology: "linear", sequence: refSeq });

    // Single exact linear consensus -> summary says "linear consensus verified"
    const singleReport = verifyWholePlasmid(
      linearRef,
      [{ id: "lin-1", sequence: refSeq }],
      { verificationMode: "consensus" },
    );
    expect(singleReport.passed).toBe(true);
    expect(singleReport.summary).toContain("linear consensus verified");
    expect(singleReport.summary).not.toContain("circular consensus");

    // 2 reads in explicit consensus mode where read #2 carries a SNP -> read #2 must NOT be dropped!
    const mutPos = 180;
    const alt = flipBase(refSeq[mutPos]);
    const mutSeq = refSeq.slice(0, mutPos) + alt + refSeq.slice(mutPos + 1);
    const multiReport = verifyWholePlasmid(
      linearRef,
      [
        { id: "cons-1", sequence: refSeq },
        { id: "cons-2", sequence: mutSeq },
      ],
      { verificationMode: "consensus" },
    );
    expect(multiReport.alignments).toHaveLength(2);
    expect(multiReport.passed).toBe(false);
    expect(multiReport.status).toBe("mismatches");
    expect(multiReport.variants.some((v) => v.refPos === mutPos && v.readBase === alt)).toBe(true);
  });

  it("aligns a 150-bp deletion in a full-length linear consensus cleanly as 1 deletion", () => {
    const refSeq = deterministicSeq(2000, 707);
    const ref = makeConstruct({ name: "LinLargeDel", topology: "linear", sequence: refSeq });
    const delStart = 900;
    const delLen = 150;
    const mutSeq = refSeq.slice(0, delStart) + refSeq.slice(delStart + delLen);

    const report = verifyWholePlasmid(ref, [{ id: "lin-del-150", sequence: mutSeq }], {
      verificationMode: "consensus",
    });

    expect(report.passed).toBe(false);
    expect(report.status).toBe("mismatches");
    expect(report.variants).toHaveLength(1);
    const v = report.variants[0];
    expect(v.type).toBe("deletion");
    expect(v.refBase.length).toBe(delLen);
    // Applying the called deletion must reconstruct the exact mutated sequence (accounting for left-normalization)
    expect(refSeq.slice(0, v.refPos) + refSeq.slice(v.refEnd)).toBe(mutSeq);
  });

  it("maps circular -1 strand variant readPos back to raw input read coordinates", () => {
    const refSeq = PUC19_CONSTRUCT.sequence;
    const mutPos = 2329; // T -> C
    const mutated = refSeq.slice(0, mutPos) + "C" + refSeq.slice(mutPos + 1);
    const rotated = mutated.slice(1123) + mutated.slice(0, 1123);
    const rawRcInput = reverseComplement(rotated, false);

    const report = verifyWholePlasmid(PUC19_CONSTRUCT, [
      { id: "rc-consensus", sequence: rawRcInput },
    ]);

    expect(report.alignments[0].strand).toBe(-1);
    expect(report.variants).toHaveLength(1);
    const v = report.variants[0];
    // At v.readPos in the raw RC input, the base must be the complement of v.readBase ("C" -> "G")
    expect(rawRcInput[v.readPos]).toBe(complement(v.readBase, false));
  });

  it("rejects unrelated same-length junk that shares a random 11-mer with a circular plasmid", () => {
    const refSeq = PUC19_CONSTRUCT.sequence;
    const junk = deterministicSeq(refSeq.length, 99991);
    // Splice a single exact 11-mer from pUC19 into random junk
    const junkWith11mer = junk.slice(0, 500) + refSeq.slice(200, 211) + junk.slice(511);

    const report = verifyWholePlasmid(PUC19_CONSTRUCT, [
      { id: "junk-11mer", sequence: junkWith11mer },
    ]);

    expect(report.passed).toBe(false);
    expect(report.status).toBe("insufficient_coverage");
    expect(report.verificationStatus).toBe("unverified");
    expect(report.coveragePercent).toBeLessThan(100);
  });

  it("records failed AlignmentRecords for short <20 bp reads instead of silently omitting them", () => {
    const refSeq = deterministicSeq(300, 808);
    const ref = makeConstruct({ name: "ShortReadAudit", topology: "linear", sequence: refSeq });
    const reads = [
      ...Array.from({ length: 5 }, (_, i) => ({ id: `good-${i}`, sequence: refSeq })),
      { id: "too-short", sequence: "ACGTACGTACGT" }, // 12 bp < 20 bp
    ];

    const report = verifyWholePlasmid(ref, reads, { verificationMode: "read_pile" });
    expect(report.alignments).toHaveLength(6);
    const shortRec = report.alignments.find((a) => a.readName === "too-short");
    expect(shortRec).toBeDefined();
    expect(shortRec!.passed).toBe(false);
    expect(shortRec!.alignedLength).toBe(0);
  });
});

describe("Hardening regressions — 2. sanger-verify.ts", () => {
  it("fails verification on severe heterozygous indel decomposition even when primary basecalls match reference 100%", () => {
    const refSlice = PET28A_EGFP_CONSTRUCT.sequence.slice(5130, 5230); // 100 bp exact match
    const indelMixed: Array<{ pos: number; secondaryBase: BaseChannel; ratio: number }> = [];
    for (let pos = 45; pos < 65; pos++) {
      indelMixed.push({ pos, secondaryBase: flipBase(refSlice[pos]) as BaseChannel, ratio: 0.55 });
    }
    const trace = makeSyntheticTrace(refSlice, {
      fileName: "het_indel.ab1",
      sampleName: "HetIndel",
      mixedAt: indelMixed,
    });

    const report = verifySangerTraces(PET28A_EGFP_CONSTRUCT, [trace]);
    expect(report.variants).toHaveLength(0);
    expect(report.passed).toBe(false);
    expect(report.status).toBe("mismatches");
    expect(report.verificationStatus).toBe("mismatches");
    expect(report.alignments[0].passed).toBe(false);
    expect(report.summary.toLowerCase()).toMatch(/mixed peak|indel onset|heterozygous/);
  });

  it("fails verification when mixedPeakRate >= 0.15 even without a contiguous 10-bp indel window", () => {
    const refSlice = PET28A_EGFP_CONSTRUCT.sequence.slice(5130, 5230); // 100 bp
    // Place 16 spaced mixed peaks (every 6 bp -> 16% rate >= 15%, < 5 per 10-bp window)
    const spacedMixed: Array<{ pos: number; secondaryBase: BaseChannel; ratio: number }> = [];
    for (let pos = 2; pos < 98; pos += 6) {
      spacedMixed.push({ pos, secondaryBase: flipBase(refSlice[pos]) as BaseChannel, ratio: 0.45 });
    }
    const trace = makeSyntheticTrace(refSlice, { mixedAt: spacedMixed });

    const report = verifySangerTraces(PET28A_EGFP_CONSTRUCT, [trace]);
    expect(report.mixedPeaks!.indelOnsetPosition).toBeNull();
    expect(report.mixedPeaks!.mixedPeakRate).toBeGreaterThanOrEqual(0.15);
    expect(report.passed).toBe(false);
    expect(report.status).toBe("mismatches");
    expect(report.verificationStatus).toBe("mismatches");
    expect(report.summary.toLowerCase()).toContain("mixed peak");
  });

  it("respects empty [0, 0) trim on rejected Q2 junk trace when retrimWithMott is false and in detectMixedPeaks", () => {
    const refSlice = PET28A_EGFP_CONSTRUCT.sequence.slice(5130, 5230);
    const junkTrace = makeSyntheticTrace(refSlice, {
      qualities: new Array<number>(refSlice.length).fill(2),
      trimStart: 0,
      trimEnd: 0,
      mixedAt: [{ pos: 20, secondaryBase: flipBase(refSlice[20]) as BaseChannel, ratio: 0.5 }],
    });

    const mixed = detectMixedPeaks(junkTrace);
    expect(mixed.evaluatedBases).toBe(0);
    expect(mixed.peaks).toHaveLength(0);

    const report = verifySangerTraces(PET28A_EGFP_CONSTRUCT, [junkTrace], {
      retrimWithMott: false,
    });
    expect(report.passed).toBe(false);
    expect(report.status).toBe("insufficient_coverage");
    expect(report.alignments[0].alignedLength).toBe(0);
  });

  it("retains full sequence for quality-less AB1 traces (all-zero PCON)", () => {
    const zeroQuals = new Array<number>(120).fill(0);
    const trim = trimByMottQuality(zeroQuals);
    expect(trim.trimStart).toBe(0);
    expect(trim.trimEnd).toBe(120);
    expect(trim.trimmedLength).toBe(120);

    const refSlice = PET28A_EGFP_CONSTRUCT.sequence.slice(5130, 5250);
    const trace = makeSyntheticTrace(refSlice, { qualities: zeroQuals });
    const report = verifySangerTraces(PET28A_EGFP_CONSTRUCT, [trace], {
      targetIntervals: [{ start: 5130, end: 5250, label: "eGFP window" }],
    });
    expect(report.passed).toBe(true);
    expect(report.status).toBe("verified");
    expect(report.alignments[0].alignedLength).toBe(120);
  });

  it("marks 100% coverage in markCoverageSpan for >1x circular Sanger reads", () => {
    const refSeq = deterministicSeq(300, 1212);
    const ref = makeConstruct({ name: "MiniCircSanger", topology: "circular", sequence: refSeq });
    // 1.3x circular read starting at 0
    const overFullRead = refSeq + refSeq.slice(0, 90);
    const report = verifySangerTraces(ref, [makeSyntheticTrace(overFullRead)]);

    expect(report.passed).toBe(true);
    expect(report.coveragePercent).toBe(100);
    expect(report.coverageByBase.every((d) => d === 1)).toBe(true);
  });

  it("maps -1 strand multi-bp insertion rawReadPos and variantQuality accurately even when qualities is shorter than sequence", () => {
    // Build reference with distinct flanking bases around insPos so the 4-bp insertion cannot shift
    const refLeft = deterministicSeq(119, 1313) + "A";
    const refRight = "A" + deterministicSeq(119, 1314);
    const refSeq = refLeft + refRight;
    const ref = makeConstruct({ name: "RevInsQual", topology: "linear", sequence: refSeq });
    const insPos = 120;
    const insFwd = "CGCG"; // neither C nor G matches flanking 'A's -> unambiguous anchor
    const mutFwd = refSeq.slice(0, insPos) + insFwd + refSeq.slice(insPos);
    const rawRcSeq = reverseComplement(mutFwd, false);
    const expectedInsStartInRaw = rawRcSeq.length - (insPos + insFwd.length);

    // Build qualities shorter than sequence (missing last 30 bases) with distinct Q38 at the insertion site
    const quals = new Array<number>(rawRcSeq.length - 30).fill(45);
    for (let k = 0; k < insFwd.length; k++) {
      quals[expectedInsStartInRaw + k] = 38;
    }

    const trace = makeSyntheticTrace(rawRcSeq, {
      qualities: quals,
      trimStart: 0,
      trimEnd: rawRcSeq.length,
    });

    const report = verifySangerTraces(ref, [trace], { retrimWithMott: false });
    expect(report.alignments[0].strand).toBe(-1);
    expect(report.variants).toHaveLength(1);
    const insVar = report.variants[0];
    expect(insVar.type).toBe("insertion");
    expect(insVar.readBase).toBe(insFwd);
    expect(insVar.readPos).toBe(expectedInsStartInRaw);
    expect(rawRcSeq.slice(insVar.readPos, insVar.readPos + insFwd.length)).toBe(
      reverseComplement(insFwd, false),
    );
    expect(insVar.quality).toBe(38);
  });
});

describe("Hardening regressions — 3. pairwise.ts", () => {
  it("sets wrapsOrigin = true on >1x circular reads starting at index 0", () => {
    const refSeq = deterministicSeq(400, 2001);
    const read = refSeq + refSeq.slice(0, 120);
    const aln = alignPairwise(refSeq, read, {
      mode: "semi_global",
      autoOrient: false,
      circularReference: true,
    });

    expect(aln.wrapsOrigin).toBe(true);
    expect(aln.refStart).toBe(0);
    expect(aln.refEnd).toBe(120);
    expect(aln.identityPercent).toBe(100);
  });

  it("falls back to opposite strand in autoOrient pre-screen when seed-preferred strand has <80% identity", () => {
    const refSeq = deterministicSeq(3000, 2002);
    // Construct a 600-bp read whose true alignment is RC of ref[1000..1600) with heavy 15% divergence
    // (breaking most 11-mers), EXCEPT prepend a 60-bp forward exact copy of ref[100..160) so forward has >4 k-mer hits!
    const trueRcCore = reverseComplement(refSeq.slice(1000, 1540), false).split("");
    // Introduce 1 mismatch every 10 bp so RC has zero 11-mers, yet ~90% true identity!
    for (let i = 5; i < trueRcCore.length; i += 10) {
      trueRcCore[i] = flipBase(trueRcCore[i]);
    }
    const query = refSeq.slice(100, 160) + trueRcCore.join(""); // 600 bp; 3000*600 > 160_000 -> triggers pre-screen!

    const aln = alignPairwise(refSeq, query, {
      mode: "semi_global",
      autoOrient: true,
      circularReference: false,
    });

    expect(aln.strand).toBe(-1);
    expect(aln.identityPercent).toBeGreaterThan(75);
  });

  it("aligns >96 bp indels in banded semi_global and clamps explicit bandWidth in global mode", () => {
    const refSeq = deterministicSeq(3000, 2003);
    // 150-bp deletion inside a 900-bp Sanger read against a 3000-bp linear ref
    const read = refSeq.slice(800, 1200) + refSeq.slice(1350, 1750);
    const semi = alignPairwise(refSeq, read, {
      mode: "semi_global",
      autoOrient: false,
      circularReference: false,
    });
    expect(semi.variants).toHaveLength(1);
    expect(semi.variants[0].type).toBe("deletion");
    expect(semi.variants[0].refBase.length).toBe(150);

    // Global mode with explicit tiny bandWidth: 20 on a 150-bp length difference must clamp band >= ceil(150/2)+8
    const globalRef = deterministicSeq(1000, 2004);
    const globalRead = globalRef.slice(0, 400) + globalRef.slice(550);
    const glob = alignPairwise(globalRef, globalRead, {
      mode: "global",
      autoOrient: false,
      bandWidth: 20,
    });
    expect(glob.alignedRef.length).toBeGreaterThan(0);
    expect(glob.variants).toHaveLength(1);
    expect(glob.variants[0].type).toBe("deletion");
    expect(glob.variants[0].refBase.length).toBe(150);
  });

  it("compares competing tandem repeat copies instead of early-breaking at 97%, and deduplicates seed clusters / guards tiny circular numBins=1", () => {
    const copy = deterministicSeq(600, 2005);
    // Copy 1 has 2 SNPs (99.67% identity); Copy 2 is 100% exact
    const copy1 =
      copy.slice(0, 150) +
      flipBase(copy[150]) +
      copy.slice(151, 450) +
      flipBase(copy[450]) +
      copy.slice(451);
    const flankA = deterministicSeq(1000, 2006);
    const flankB = deterministicSeq(1000, 2007);
    const flankC = deterministicSeq(1000, 2008);
    const ref = flankA + copy1 + flankB + copy + flankC;

    const aln = alignPairwise(ref, copy, {
      mode: "semi_global",
      autoOrient: false,
      circularReference: false,
    });
    expect(aln.identityPercent).toBe(100);
    expect(aln.variants).toHaveLength(0);
    expect(aln.refStart).toBe(flankA.length + copy1.length + flankB.length);

    // Deduplicated diagonals in findSeedClusters
    const idx = createReferenceKmerIndex(ref, false, 11);
    const clusters = findSeedClusters(idx, copy, 3);
    const uniqueDiags = new Set(clusters.map((c) => c.diagonal));
    expect(uniqueDiags.size).toBe(clusters.length);

    // Tiny circular reference (refLength <= 16 -> numBins === 1) with unique 7-mers must not triple-count hits
    const tinyRef = "AACCGGTTACGTCA"; // 14 bp -> numBins = 1, all 7-mers unique
    const tinyIdx = createReferenceKmerIndex(tinyRef, true, 7);
    const tinyClusters = findSeedClusters(tinyIdx, tinyRef, 3);
    expect(tinyClusters).toHaveLength(1);
    // Exact 7-mer count in a 14-bp query with unique 7-mers is 14 - 7 + 1 = 8 (never tripled to 24!)
    expect(tinyClusters[0].hits).toBe(8);
  });

  it("aligns small circular >2x concatemers without truncating refSearch", () => {
    const smallRef = deterministicSeq(150, 2009);
    const concatemer = smallRef.slice(80) + smallRef + smallRef + smallRef.slice(0, 40); // ~2.7x
    const aln = alignPairwise(smallRef, concatemer, {
      mode: "semi_global",
      autoOrient: false,
      circularReference: true,
    });
    expect(aln.identityPercent).toBe(100);
    expect(aln.variants).toHaveLength(0);
    expect(aln.wrapsOrigin).toBe(true);
  });

  it("trims negative-scoring prefixes in local ungapped fast path and does not score N === N as +matchScore", () => {
    const ref = deterministicSeq(2000, 2010);
    const sub = ref.slice(500, 600);
    // Introduce 1 mismatch at index 1 (+2, -3 -> net -1 prefix!) so optimal local alignment starts at index 2
    const readWithBadPrefix = sub[0] + flipBase(sub[1]) + sub.slice(2);
    const localAln = alignPairwise(ref, readWithBadPrefix, {
      mode: "local",
      autoOrient: false,
      circularReference: false,
    });
    expect(localAln.readStart).toBe(2);
    expect(localAln.refStart).toBe(502);
    expect(localAln.identityPercent).toBe(100);

    // N === N must not receive positive +2 match score
    const nSeq = "N".repeat(30);
    const nAln = alignPairwise(nSeq, nSeq, {
      mode: "global",
      autoOrient: false,
    });
    expect(nAln.score).toBeLessThanOrEqual(0);
  });

  it("H4.3: bridges >25% (600 bp in 2,000 bp) deletions & insertions in circular and linear verifyWholePlasmid and direct alignPairwise", () => {
    const refSeq = deterministicSeq(2000, 3030);
    const delStart = 700;
    const delLen = 600;
    const delSeq = refSeq.slice(0, delStart) + refSeq.slice(delStart + delLen); // 1,400 bp (30% deleted)

    // 1. Circular 2,000 bp plasmid with 600 bp internal deletion (rotated & RC)
    const circularConstruct = makeConstruct({
      name: "Circ2kDel600",
      topology: "circular",
      sequence: refSeq,
    });
    const rotatedDel = delSeq.slice(400) + delSeq.slice(0, 400);
    const rcRotatedDel = reverseComplement(rotatedDel, false);

    const circReport = verifyWholePlasmid(
      circularConstruct,
      [{ id: "circ-del-600", sequence: rcRotatedDel }],
      { verificationMode: "consensus" },
    );
    expect(circReport.status).toBe("mismatches");
    expect(circReport.coveragePercent).toBe(100);
    expect(circReport.variants).toHaveLength(1);
    expect(circReport.variants[0].type).toBe("deletion");
    expect(circReport.variants[0].refBase.length).toBe(600);

    // 2. Linear 2,000 bp plasmid with 600 bp internal deletion
    const linearConstruct = makeConstruct({
      name: "Lin2kDel600",
      topology: "linear",
      sequence: refSeq,
    });
    const linReport = verifyWholePlasmid(
      linearConstruct,
      [{ id: "lin-del-600", sequence: delSeq }],
      { verificationMode: "consensus" },
    );
    expect(linReport.status).toBe("mismatches");
    expect(linReport.coveragePercent).toBe(100);
    expect(linReport.variants).toHaveLength(1);
    expect(linReport.variants[0].type).toBe("deletion");
    expect(linReport.variants[0].refBase.length).toBe(600);

    // 3. Circular 2,000 bp plasmid with 600 bp internal insertion
    const insPayload = deterministicSeq(600, 3031);
    const insSeq = refSeq.slice(0, 1000) + insPayload + refSeq.slice(1000);
    const insReport = verifyWholePlasmid(
      circularConstruct,
      [{ id: "circ-ins-600", sequence: insSeq.slice(500) + insSeq.slice(0, 500) }],
      { verificationMode: "consensus" },
    );
    expect(insReport.status).toBe("mismatches");
    expect(insReport.coveragePercent).toBe(100);
    expect(insReport.variants).toHaveLength(1);
    expect(insReport.variants[0].type).toBe("insertion");
    expect(insReport.variants[0].readBase.length).toBe(600);

    // 4. Direct alignPairwise without explicit bandWidth on >25% deletion (verifies flanking-cluster lenDiffHint + prevScore escalation)
    const directCircular = alignPairwise(refSeq, rotatedDel, {
      mode: "semi_global",
      autoOrient: true,
      circularReference: true,
    });
    expect(directCircular.mismatches).toBe(0);
    expect(directCircular.variants).toHaveLength(1);
    expect(directCircular.variants[0].type).toBe("deletion");
    expect(directCircular.variants[0].refBase.length).toBe(600);

    const directLinear = alignPairwise(refSeq, delSeq, {
      mode: "semi_global",
      autoOrient: false,
      circularReference: false,
    });
    expect(directLinear.mismatches).toBe(0);
    expect(directLinear.variants).toHaveLength(1);
    expect(directLinear.variants[0].type).toBe("deletion");
    expect(directLinear.variants[0].refBase.length).toBe(600);

    // 5. Semi-global alignment bridges a 400 bp deletion with 220 bp left flank in 2,000 bp linear ref
    const shortFlankDel = refSeq.slice(0, 220) + refSeq.slice(620);
    const escalated = alignPairwise(refSeq, shortFlankDel, {
      mode: "semi_global",
      autoOrient: false,
      circularReference: false,
    });
    expect(escalated.mismatches).toBe(0);
    expect(escalated.variants).toHaveLength(1);
    expect(escalated.variants[0].refBase.length).toBe(400);

    // 6. Two-stage widerBand*3 escalation when flanking clusters are absent (lenDiff > 25% of 1,400 bp)
    const ref1400 = deterministicSeq(1400, 3032);
    const blkA = ref1400.slice(0, 320); // diag 0 (only 11-mer cluster)
    const blkB = ref1400
      .slice(512, 760)
      .split("")
      .map((b, idx, arr) => (idx >= 10 && idx < arr.length - 10 && idx % 10 === 0 ? flipBase(b) : b))
      .join(""); // +192 del (touches stage-1 band edge, no 11-mers)
    const blkC = ref1400
      .slice(928, 1400)
      .split("")
      .map((b, idx, arr) => (idx >= 10 && idx < arr.length - 10 && idx % 10 === 0 ? flipBase(b) : b))
      .join(""); // +168 del -> diag +360 (bridged by stage-2 192*3=576)
    const twoStage = alignPairwise(ref1400, blkA + blkB + blkC, {
      mode: "semi_global",
      autoOrient: false,
      circularReference: false,
    });
    expect(twoStage.deletions).toBe(360);
    expect(
      twoStage.variants.filter((v) => v.type === "deletion" && v.refBase.length >= 160),
    ).toHaveLength(2);
    expect(twoStage.identityPercent).toBeGreaterThan(68);
  });
});

describe("Hardening regressions — 4. variant-classifier.ts", () => {
  it("treats reporter and resistance features as coding by default even without translationTable", () => {
    const cdsDna = "ATGAAATACGGGTTTTAA"; // M K Y G F *
    const construct = makeConstruct({
      name: "ReporterResist",
      topology: "linear",
      sequence: "CCCC" + cdsDna + "GGGG" + cdsDna + "AAAA",
      features: [
        {
          id: "rep-1",
          name: "mCherry",
          type: "reporter",
          segments: [{ start: 4, end: 22 }],
          strand: 1,
          color: "#EC4899",
        },
        {
          id: "res-1",
          name: "KanR",
          type: "resistance",
          segments: [{ start: 26, end: 44 }],
          strand: 1,
          color: "#F59E0B",
        },
      ],
    });

    expect(isCodingFeature(construct.features[0])).toBe(true);
    expect(isCodingFeature(construct.features[1])).toBe(true);

    const classified = classifyVariants(construct, [
      {
        id: "v-rep",
        refPos: 10, // Y3 TAC -> CAC (H)
        refEnd: 11,
        readPos: 10,
        refBase: "T",
        readBase: "C",
        type: "substitution",
        impact: "non_coding",
      },
      {
        id: "v-res",
        refPos: 29, // K2 AAA -> TAA (*)
        refEnd: 30,
        readPos: 29,
        refBase: "A",
        readBase: "T",
        type: "substitution",
        impact: "non_coding",
      },
    ]);

    expect(classified[0]).toMatchObject({
      impact: "missense",
      featureName: "mCherry",
      aaChange: "Y3H",
    });
    expect(classified[1]).toMatchObject({
      impact: "nonsense",
      featureName: "KanR",
      aaChange: "K2*",
    });
  });

  it("classifies in-frame indels splitting codons or inserting stop codons accurately on both +1 and -1 strands", () => {
    // +1 CDS: ATG (M1) AAA (K2) TAC (Y3) AGG (R4) GGG (G5) TAA (*6)
    const fwdCds = "ATGAAATACAGGGGGTAA";
    const fwdConstruct = makeConstruct({
      name: "InFramePlus",
      topology: "linear",
      sequence: "CCCC" + fwdCds + "GGGG", // CDS [4, 22)
      features: [
        {
          id: "cds-plus",
          name: "PlusCDS",
          type: "CDS",
          segments: [{ start: 4, end: 22 }],
          strand: 1,
          color: "#6366F1",
        },
      ],
    });

    const plusResults = classifyVariants(fwdConstruct, [
      // 1. In-frame stop codon insertion at codon boundary (before Y3 at refPos = 10)
      {
        id: "ins-stop-boundary",
        refPos: 10,
        refEnd: 10,
        readPos: 10,
        refBase: "",
        readBase: "TAA",
        type: "insertion",
        impact: "non_coding",
      },
      // 2. In-frame 3-bp insertion splitting Y3 (TAC) after T (refPos = 11): T + AAA + AC = TAA (*) + AAC (N)
      {
        id: "ins-split-stop",
        refPos: 11,
        refEnd: 11,
        readPos: 11,
        refBase: "",
        readBase: "AAA",
        type: "insertion",
        impact: "non_coding",
      },
      // 3. Cross-codon 3-bp deletion spanning Y3 (TAC) and R4 (AGG): delete [12, 15) = "CAG" -> TA + G = TAG (*)
      {
        id: "del-chimeric-stop",
        refPos: 12,
        refEnd: 15,
        readPos: 12,
        refBase: "CAG",
        readBase: "",
        type: "deletion",
        impact: "non_coding",
      },
      // 4. Cross-codon 3-bp chimeric deletion spanning K2 (AAA) and Y3 (TAC): delete [8, 11) = "AAT" -> A + AC = AAC (N)
      {
        id: "del-chimeric-aa",
        refPos: 8,
        refEnd: 11,
        readPos: 8,
        refBase: "AAT",
        readBase: "",
        type: "deletion",
        impact: "non_coding",
      },
    ]);

    expect(plusResults[0].impact).toBe("nonsense");
    expect(plusResults[0].aaChange).toContain("*");
    expect(plusResults[1].impact).toBe("nonsense");
    expect(plusResults[1].aaChange).toBe("Y3delins*N");
    expect(plusResults[2].impact).toBe("nonsense");
    expect(plusResults[2].aaChange).toBe("Y3_R4delins*");
    expect(plusResults[3].impact).toBe("in_frame_indel");
    expect(plusResults[3].aaChange).toBe("K2_Y3delinsN");

    // -1 strand CDS: same coding sequence on reverse strand
    const revSeq = "CCCC" + reverseComplement(fwdCds, false) + "GGGG"; // CDS [4, 22) on -1
    const revConstruct = makeConstruct({
      name: "InFrameMinus",
      topology: "linear",
      sequence: revSeq,
      features: [
        {
          id: "cds-minus",
          name: "MinusCDS",
          type: "CDS",
          segments: [{ start: 4, end: 22 }],
          strand: -1,
          color: "#6366F1",
        },
      ],
    });
    // On -1 strand: cdsIdx 0..2 = [21,20,19], 3..5 = [18,17,16], 6..8 (Y3=TAC) = [15,14,13]
    // Split Y3 after coding base 0 (pos 15) = insert immediately BEFORE forward pos 15!
    // Forward insert "TTT" -> RC coding insert "AAA" -> T + AAA + AC = TAA (*) + AAC (N)
    const [revSplitStop] = classifyVariants(revConstruct, [
      {
        id: "rev-ins-split-stop",
        refPos: 15,
        refEnd: 15,
        readPos: 15,
        refBase: "",
        readBase: "TTT",
        type: "insertion",
        impact: "non_coding",
      },
    ]);
    expect(revSplitStop.impact).toBe("nonsense");
    expect(revSplitStop.aaChange).toBe("Y3delins*N");
  });

  it("does not overwrite conflicting variants at the same refPos while still combining distinct codon positions", () => {
    const construct = makeConstruct({
      name: "ConflictVar",
      topology: "linear",
      sequence: "ATGCTGTAA", // M1, L2 (CTG), *3
      features: [
        {
          id: "cds-1",
          name: "Gene1",
          type: "CDS",
          segments: [{ start: 0, end: 9 }],
          strand: 1,
          color: "#6366F1",
        },
      ],
    });

    // Two conflicting alleles at refPos=5 (3rd base of CTG): G->C (CTC = L, silent) vs G->A (CTA = L) and at refPos=3 (1st base): C->A (ATG = M) vs C->T (TTG = L)
    const classified = classifyVariants(construct, [
      {
        id: "v-c-to-a",
        refPos: 3,
        refEnd: 4,
        readPos: 3,
        refBase: "C",
        readBase: "A", // ATG -> M (missense L2M)
        type: "substitution",
        impact: "non_coding",
      },
      {
        id: "v-c-to-t",
        refPos: 3,
        refEnd: 4,
        readPos: 3,
        refBase: "C",
        readBase: "T", // TTG -> L (silent L2L)
        type: "substitution",
        impact: "non_coding",
      },
    ]);

    expect(classified[0]).toMatchObject({ impact: "missense", aaChange: "L2M" });
    expect(classified[1]).toMatchObject({ impact: "silent", aaChange: "L2L" });
  });

  it("flags exact START and STOP codon deletions as severe impacts and ignores intronic insertions before exon 2", () => {
    // Multi-exon CDS: Exon 1 [10, 19) = ATG AAA CCC (M1 K2 P3), Intron [19, 35), Exon 2 [35, 44) = GGG TTT TAA (G4 F5 *6)
    const seq =
      "CCCCCCCCCC" + // [0, 10)
      "ATGAAACCC" + // [10, 19) Exon 1
      "TTTTTTTTTTTTTTTT" + // [19, 35) Intron
      "GGGTTTTAA" + // [35, 44) Exon 2
      "AAAAAA"; // [44, 50)
    const construct = makeConstruct({
      name: "MultiExon",
      topology: "linear",
      sequence: seq,
      features: [
        {
          id: "cds-multi",
          name: "SplicedGene",
          type: "CDS",
          segments: [
            { start: 10, end: 19 },
            { start: 35, end: 44 },
          ],
          strand: 1,
          color: "#6366F1",
        },
      ],
    });

    const classified = classifyVariants(construct, [
      // Exact 3-bp START codon deletion [10, 13)
      {
        id: "del-start",
        refPos: 10,
        refEnd: 13,
        readPos: 10,
        refBase: "ATG",
        readBase: "",
        type: "deletion",
        impact: "non_coding",
      },
      // Exact 3-bp STOP codon deletion [41, 44)
      {
        id: "del-stop",
        refPos: 41,
        refEnd: 44,
        readPos: 41,
        refBase: "TAA",
        readBase: "",
        type: "deletion",
        impact: "non_coding",
      },
      // Intronic 1-bp insertion right before exon 2 (refPos = 35, between intron base 34 and exon 2 base 35)
      {
        id: "ins-intron-boundary",
        refPos: 35,
        refEnd: 35,
        readPos: 35,
        refBase: "",
        readBase: "A",
        type: "insertion",
        impact: "non_coding",
      },
      // True exonic 1-bp insertion inside exon 2 (refPos = 36)
      {
        id: "ins-exon2-interior",
        refPos: 36,
        refEnd: 36,
        readPos: 36,
        refBase: "",
        readBase: "A",
        type: "insertion",
        impact: "non_coding",
      },
    ]);

    expect(classified[0].impact).toBe("frameshift");
    expect(classified[0].aaChange).toBe("M1?");
    expect(classified[1].impact).toBe("nonsense");
    expect(classified[1].aaChange).toContain("*6");
    expect(classified[2].impact).toBe("non_coding");
    expect(classified[3].impact).toBe("frameshift");
    expect(classified[3].featureName).toBe("SplicedGene");
  });
});

describe("Hardening regressions — 5. msa.ts", () => {
  it("does not trigger protein mode on degenerate DNA sequences containing >20% IUPAC ambiguity bases (RYSWKMBDHV)", () => {
    const seqs = [
      { id: "d1", sequence: "ACGTACGTWRYSKMBDHVACGTACGT" },
      { id: "d2", sequence: "ACGTACGTWRYSKMBDHVACGTACGT" },
      { id: "d3", sequence: "ACGTACGTWRYSKMBDHV---TACGT".replace(/-/g, "") },
    ];

    const msa = alignMultipleSequences(seqs);
    expect(msa.identityMatrix[0][1]).toBe(100);
    // In DNA mode gapOpen=5 vs protein gapOpen=10, and alignment length stays exact 26 with 3-bp gap in d3
    expect(msa.alignmentLength).toBe(26);
    expect(msa.sequences[2].alignedSequence).toContain("---");
  });

  it("normalizes U <-> T consistently in nucleotide MSA profile alignment, conservation, and identity matrix", () => {
    const msa = alignMultipleSequences([
      { id: "dna", sequence: "ATGCGTTACGTT" },
      { id: "rna", sequence: "AUGCGUUACGUU" },
    ]);

    expect(msa.alignmentLength).toBe(12);
    expect(msa.sequences[0].alignedSequence).toBe("ATGCGTTACGTT");
    expect(msa.sequences[1].alignedSequence).toBe("AUGCGUUACGUU");
    expect(msa.identityMatrix[0][1]).toBe(100);
    expect(msa.identityMatrix[1][0]).toBe(100);
    expect(msa.conservation.every((c) => c === 1)).toBe(true);
    expect(msa.consensus).toBe("ATGCGTTACGTT");
  });
});
