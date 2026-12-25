import { describe, expect, it } from "vitest";
import {
  STARTER_PLASMIDS,
  type Ab1TraceData,
  analyzeChromatogramQc,
  analyzeHairpin,
  analyzeSelfDimer,
  createBaseConstruct,
  designLampPrimers,
  designQpcrAssays,
  recommendDiagnosticDigests,
  reverseComplement,
} from "./index";

describe("Loop 10 @pstash/bio-core Scientific Hardening & Diagnostic Digest Recommender", () => {
  it("P0-PS-1 & P1-PS-1: analyzeChromatogramQc subtracts channel DC baseline offset, passes effectiveQualities to detectMixedPeaks, and guards OOB peakLocations", () => {
    // 1. Live repro R1_dc_baseline_catastrophe: 140 bp clean homozygous Q45 trace with 500 RFU DC baseline,
    //    5 RFU noise amplitude, and 1500 RFU peak height above baseline (true SNR = 300:1)
    const seq = "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTACGGCAAGCTGACCCTGAAGTT".slice(
      0,
      140,
    );
    const traceLen = seq.length * 10 + 20;
    const baseline = 500;
    const jitter = (idx: number, chIdx: number) =>
      baseline + (((idx * 7 + chIdx * 13) % 11) - 5); // deterministic [-5, +5] RFU scatter around 500 RFU

    const traces = {
      A: Array.from({ length: traceLen }, (_, s) => jitter(s, 0)),
      C: Array.from({ length: traceLen }, (_, s) => jitter(s, 1)),
      G: Array.from({ length: traceLen }, (_, s) => jitter(s, 2)),
      T: Array.from({ length: traceLen }, (_, s) => jitter(s, 3)),
    };
    const peakLocations: number[] = [];
    for (let i = 0; i < seq.length; i++) {
      const p = i * 10 + 8;
      peakLocations.push(p);
      const ch = seq[i] as "A" | "C" | "G" | "T";
      traces[ch][p] = baseline + 1500;
    }

    const dcTrace: Ab1TraceData = {
      fileName: "dc_baseline_q45.ab1",
      sampleName: "DC_Clean_Q45",
      sequence: seq,
      qualities: new Array<number>(seq.length).fill(45),
      peakLocations,
      traces,
      channelOrder: ["G", "A", "T", "C"],
      trimStart: 0,
      trimEnd: seq.length,
      meanQuality: 45,
    };

    const qcDc = analyzeChromatogramQc(dcTrace);
    expect(qcDc.qcStatus).toBe("pass");
    expect(qcDc.trimmedLength).toBe(140);
    expect(qcDc.snr.medianSnr).toBeGreaterThan(200);
    expect(qcDc.mixedBases.totalCount).toBe(0);
    expect(qcDc.mixedBases.indelOnsetPosition).toBeNull();
    expect(qcDc.flags).toEqual([]);

    // 2. Live repro R2_unscored_minMixedPeakPhred_bug: unscored trace (all-0 qualities) with 3 clean 50/50 het peaks
    const hetTraces = {
      A: [...traces.A],
      C: [...traces.C],
      G: [...traces.G],
      T: [...traces.T],
    };
    for (const pos of [30, 50, 70]) {
      const p = peakLocations[pos];
      const pri = seq[pos] as "A" | "C" | "G" | "T";
      const alt: "A" | "C" | "G" | "T" = pri === "A" ? "G" : "A";
      hetTraces[alt][p] = baseline + 900;
    }
    const unscoredHet: Ab1TraceData = {
      ...dcTrace,
      qualities: new Array<number>(seq.length).fill(0),
      traces: hetTraces,
    };
    const qcHet = analyzeChromatogramQc(unscoredHet, { minMixedPeakPhred: 20 });
    expect(qcHet.qualitySource).toBe("snr_estimated");
    expect(qcHet.mixedBases.totalCount).toBe(3);

    // 3. Live repro R3_oob_peakLocation_reads_last_sample: end-of-trace 4000 RFU spike + OOB peakLocations[5] = 999999
    const oobTraces = {
      A: new Array<number>(120).fill(5),
      C: new Array<number>(120).fill(5),
      G: new Array<number>(120).fill(5),
      T: new Array<number>(120).fill(5),
    };
    oobTraces.A[119] = 4000;
    const shortSeq = "ACGTACGTAC";
    const oobLocs = shortSeq.split("").map((_, i) => i * 10 + 5);
    for (let i = 0; i < shortSeq.length; i++) {
      const ch = shortSeq[i] as "A" | "C" | "G" | "T";
      oobTraces[ch][oobLocs[i]] = 600;
    }
    oobLocs[5] = 999999; // corrupted OOB peak location must NOT read oobTraces.A[119] = 4000
    const qcOob = analyzeChromatogramQc({
      fileName: "oob.ab1",
      sampleName: "OOB",
      sequence: shortSeq,
      qualities: new Array<number>(shortSeq.length).fill(30),
      peakLocations: oobLocs,
      traces: oobTraces,
      channelOrder: ["G", "A", "T", "C"],
      trimStart: 0,
      trimEnd: shortSeq.length,
      meanQuality: 30,
    });
    expect(qcOob.snr.lowSnrBaseCount).toBe(1);
    expect(qcOob.snr.meanSnr).toBeLessThan(700);
  });

  it("P1-PS-2: analyzeHairpin discovers stronger inner G·C stems flanked by destabilizing outer A·T runs, and degenerate self_dimer adjusts cross-species Tm", () => {
    const pcrParams = { temperatureC: 60, monovalentMm: 10, mg2Mm: 0, dntpMm: 0 };
    const coreWithNonPairFlank = analyzeHairpin(
      "CCCCCCCCC" + "GGGGGG" + "AAAA" + "CCCCCC" + "CCCCCCCCC",
      pcrParams,
    );
    const coreWithOuterATFlank = analyzeHairpin(
      "TATATATAT" + "GGGGGG" + "AAAA" + "CCCCCC" + "ATATATATA",
      pcrParams,
    );
    expect(coreWithNonPairFlank.stemLength).toBe(6);
    // Trims 8 of the 9 destabilizing outer T·A pairs while retaining the stabilizing 5'-TG-3'/3'-AC-5' closing stack (stemLength >= 6)
    expect(coreWithOuterATFlank.stemLength).toBeGreaterThanOrEqual(6);
    expect(coreWithOuterATFlank.deltaG).toBeLessThanOrEqual(coreWithNonPairFlank.deltaG + 0.01);
    expect(coreWithOuterATFlank.tm).toBeGreaterThanOrEqual(coreWithNonPairFlank.tm - 0.1);

    // At 65°C standard Q5 buffer, outer T·A flanks must never depress predicted Tm of an inner G·C stem
    const q565 = { temperatureC: 65, polymerase: "q5" as const };
    const core65 = analyzeHairpin("AAACCCCCCCCGAAAACGGGGGGGTTT", q565);
    const unFlanked65 = analyzeHairpin("TTTCCCCCCCCGAAAACGGGGGGGTTT", q565);
    expect(core65.deltaG).toBeLessThanOrEqual(unFlanked65.deltaG + 0.05);

    // Degenerate odd-shift self_dimer uses cross-species pool concentration & symDivisor=4
    const s6 = analyzeSelfDimer("SSSSSS");
    expect(s6.deltaG).toBeLessThan(0);
    expect(s6.tm).toBeGreaterThan(0);
  });

  it("P1-PS-3: designQpcrAssays & designLampPrimers discover origin-wrapping assays by default, reject negative coordinates, and block 0%-GC homopolymer LAMP primers", () => {
    // 300 bp circular plasmid whose ONLY 50%-GC amplifiable region wraps across origin 0 ([245..300) + [0..55))
    const gcWrapArmA = "ACGTGCATGCATCGATCGATGCATGCATCGATCGATGCATGCATCGATCGATGCA"; // 55 bp, ~50% GC
    const gcWrapArmB = "TGCATCGATCGATGCATGCATCGATCGATGCATGCATCGATCGATGCATGCACGT"; // 55 bp, ~50% GC
    const polyATSpacer = "A".repeat(190); // unamplifiable 0% GC interior
    const circOriginOnly = createBaseConstruct({
      name: "pOriginOnly",
      sequence: gcWrapArmB + polyATSpacer + gcWrapArmA,
      topology: "circular",
    });

    const defaultAssays = designQpcrAssays(circOriginOnly, { minAmpliconBp: 70, maxAmpliconBp: 110 });
    expect(defaultAssays.length).toBeGreaterThan(0);

    const junc0Assays = designQpcrAssays(circOriginOnly, {
      minAmpliconBp: 70,
      maxAmpliconBp: 110,
      spanExonJunctionBp: 0,
    });
    expect(junc0Assays.length).toBeGreaterThan(0);
    expect(junc0Assays[0].spansExonJunction).toBe(true);

    // Negative / out-of-bounds targetStart or targetEnd must throw RangeError
    expect(() => designQpcrAssays(circOriginOnly, { targetStart: 100, targetEnd: -10 })).toThrow(RangeError);
    expect(() => designQpcrAssays(circOriginOnly, { targetStart: -1, targetEnd: 80 })).toThrow(RangeError);
    expect(() => designLampPrimers(circOriginOnly, { targetStart: 50, targetEnd: -5 })).toThrow(RangeError);

    // LAMP on hybrid GC + poly-T construct must NEVER emit 0%-GC poly-T B2/B3 primers
    const gc240 = "ATGCTAGCTAGCTGATCGATCGTAGCTAGCTAGCGATCGATCGATGCTAGCTAGCGATCG".repeat(4); // 240 bp balanced GC
    const hybridLamp = createBaseConstruct({
      name: "pLampPolyTGuard",
      sequence: gc240 + "T".repeat(120),
      topology: "circular",
    });
    const lampSets = designLampPrimers(hybridLamp);
    expect(lampSets.length).toBeGreaterThan(0);
    for (const s of lampSets) {
      for (const oligo of [s.f3, s.b3, s.f2, s.f1c, s.b2, s.b1c, s.loopF!, s.loopB!]) {
        expect(oligo.gcPercent).toBeGreaterThanOrEqual(30);
        expect(oligo.gcPercent).toBeLessThanOrEqual(70);
        expect(oligo.sequence).not.toMatch(/(A{5,}|C{5,}|G{5,}|T{5,})/);
      }
    }
  });

  it("Loop 10 Feature: recommendDiagnosticDigests ranks well-spaced gel digests and discriminates forward vs reverse insert orientation", () => {
    const puc19 = STARTER_PLASMIDS[0];
    const stdReport = recommendDiagnosticDigests(puc19, {
      minBands: 2,
      maxBands: 4,
      maxRecommendations: 5,
    });
    expect(stdReport.recommendations.length).toBeGreaterThan(0);
    const top = stdReport.recommendations[0];
    expect(top.fragmentCount).toBeGreaterThanOrEqual(2);
    expect(top.fragmentCount).toBeLessThanOrEqual(4);
    expect(top.unresolvedDoubletCount).toBe(0);
    expect(top.bufferCompatibility.compatible).toBe(true);
    expect(top.minAdjacentLog10Ratio).toBeGreaterThanOrEqual(0.075);

    // Orientation discrimination test: clone an asymmetric 1,000 bp insert (with an off-center BamHI site at +200 bp)
    // into a 3,000 bp vector containing a single EcoRI site at position 500 bp (no BamHI/HindIII in backbone).
    // Flanking HindIII sites at [1200, 2200) excise 1,000 + 3,000 bp in BOTH orientations (non-discriminating!),
    // whereas EcoRI + BamHI yields [3100, 900] bp in Forward vs [2500, 1500] bp in Reverse!
    const makeNeutralDna = (len: number, seed: number) => {
      const alphabet = ["A", "C", "G", "T"];
      let out = "";
      let x = seed;
      while (out.length < len) {
        x = (x * 1103515245 + 12345) & 0x7fffffff;
        out += alphabet[(x >>> 16) & 3];
      }
      // Scrub EcoRI (GAATTC), BamHI (GGATCC), HindIII (AAGCTT) from filler
      return out
        .replace(/GAATTC/g, "GACTTC")
        .replace(/GGATCC/g, "GGCTCC")
        .replace(/AAGCTT/g, "AAGCTG");
    };

    const backboneLeft = makeNeutralDna(500, 11) + "GAATTC" + makeNeutralDna(694, 22); // 1200 bp, EcoRI at 500
    const asymmetricInsert = makeNeutralDna(194, 33) + "GGATCC" + makeNeutralDna(800, 44); // 1000 bp, BamHI at +194
    const backboneRight = makeNeutralDna(1788, 55);
    const forwardSeq = `${backboneLeft}AAGCTT${asymmetricInsert}AAGCTT${backboneRight}`;
    const insertStart = backboneLeft.length + 6;
    const insertEnd = insertStart + asymmetricInsert.length;

    const fwdConstruct = createBaseConstruct({
      name: "pClone_Fwd",
      sequence: forwardSeq,
      topology: "circular",
    });

    const orientReport = recommendDiagnosticDigests(fwdConstruct, {
      insertRange: { start: insertStart, end: insertEnd },
      enzymeNames: ["EcoRI", "BamHI", "HindIII"],
      maxRecommendations: 6,
    });

    expect(orientReport.comparisonMode).toBe("insert_orientation");
    expect(orientReport.recommendations.length).toBeGreaterThan(0);
    const bestOrient = orientReport.recommendations[0];
    expect(bestOrient.enzymes.sort()).toEqual(["BamHI", "EcoRI"]);
    expect(bestOrient.comparison?.discriminates).toBe(true);
    expect(bestOrient.comparison?.maxBandShiftBp).toBeGreaterThan(400);

    // HindIII single digest cuts both flanking sites symmetrically -> discriminates === false and ranks below EcoRI+BamHI
    const hindEntry = orientReport.recommendations.find(
      (r) => r.enzymes.length === 1 && r.enzymes[0] === "HindIII",
    );
    if (hindEntry) {
      expect(hindEntry.comparison?.discriminates).toBe(false);
      expect(hindEntry.score).toBeLessThan(bestOrient.score);
    }

    // Explicit comparisonConstruct mode against reverse-insert plasmid gives identical top digest
    const revSeq = `${backboneLeft}AAGCTT${reverseComplement(asymmetricInsert, false)}AAGCTT${backboneRight}`;
    const revConstruct = createBaseConstruct({
      name: "pClone_Rev",
      sequence: revSeq,
      topology: "circular",
    });
    const compReport = recommendDiagnosticDigests(fwdConstruct, {
      comparisonConstruct: revConstruct,
      enzymeNames: ["EcoRI", "BamHI", "HindIII"],
    });
    expect(compReport.comparisonMode).toBe("comparison_construct");
    expect(compReport.recommendations[0].enzymes.sort()).toEqual(["BamHI", "EcoRI"]);
  });
});
