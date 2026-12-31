import { describe, expect, it } from "vitest";
import {
  type Ab1TraceData,
  analyzeChromatogramQc,
  createBaseConstruct,
  exportCircularMapSvg,
  exportLinearMapSvg,
  recommendDiagnosticDigests,
} from "./index";

function makeNeutralDna(len: number, seed: number): string {
  const alphabet = ["A", "C", "G", "T"];
  let out = "";
  let x = seed;
  while (out.length < len) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    out += alphabet[(x >>> 16) & 3];
  }
  return out
    .replace(/GAATTC/g, "GACTTC")
    .replace(/GGATCC/g, "GGCTCC")
    .replace(/AAGCTT/g, "AAGCTG");
}

describe("@pstash/bio-core Diagnostic Digest, QC & SVG Export Hardening", () => {
  it("P1-PS-1: diagnostic-digest ignores invisible <50bp fragments and discriminates 1-cut linear vs 0-cut uncut circular plasmids", () => {
    // 1. CloneA has [4000, 1000, 21] bp fragments vs CloneB [4000, 1021] bp.
    // The 21 bp stub is invisible (< minResolvableBp = 150) and 1000 vs 1021 is unresolvable on agarose!
    const seg4000 = makeNeutralDna(3994, 101);
    const seg1000 = makeNeutralDna(994, 202);
    const seg15 = makeNeutralDna(15, 303);
    const cloneA = createBaseConstruct({
      name: "CloneA",
      sequence: `GAATTC${seg4000}GAATTC${seg1000}GAATTC${seg15}`,
      topology: "circular",
    });
    const cloneB = createBaseConstruct({
      name: "CloneB",
      sequence: `GAATTC${seg4000}GAATTC${seg1000}${makeNeutralDna(21, 404)}`,
      topology: "circular",
    });

    const tinyReport = recommendDiagnosticDigests(cloneA, {
      comparisonConstruct: cloneB,
      enzymeNames: ["EcoRI"],
      minResolvableBp: 150,
    });
    expect(tinyReport.recommendations).toHaveLength(1);
    expect(tinyReport.recommendations[0].comparison?.discriminates).toBe(false);
    expect(tinyReport.recommendations[0].comparison?.maxBandShiftLog10).toBeLessThan(0.02);

    // 2. 1-cut linearized circular plasmid vs 0-cut uncut supercoiled circular plasmid (both [3000] bp!)
    const linSeq = `GAATTC${makeNeutralDna(2994, 505)}`;
    const uncutSeq = makeNeutralDna(3000, 606);
    const linearized = createBaseConstruct({
      name: "Linearized",
      sequence: linSeq,
      topology: "circular",
    });
    const uncut = createBaseConstruct({
      name: "Uncut",
      sequence: uncutSeq,
      topology: "circular",
    });
    const circReport = recommendDiagnosticDigests(linearized, {
      comparisonConstruct: uncut,
      enzymeNames: ["EcoRI"],
    });
    expect(circReport.recommendations).toHaveLength(1);
    expect(circReport.recommendations[0].comparison?.discriminates).toBe(true);
    expect(circReport.recommendations[0].score).toBeGreaterThan(20);
  });

  it("P1-PS-2: recommendDiagnosticDigests rejects NaN, Infinity, non-integer, and out-of-range options with RangeError", () => {
    const c = createBaseConstruct({
      name: "TestConstruct",
      sequence: `GAATTC${makeNeutralDna(1200, 707)}GGATCC${makeNeutralDna(800, 808)}`,
      topology: "circular",
    });

    expect(() => recommendDiagnosticDigests(c, { maxRecommendations: Number.NaN })).toThrow(RangeError);
    expect(() => recommendDiagnosticDigests(c, { maxPairwiseCandidates: Number.NaN })).toThrow(RangeError);
    expect(() => recommendDiagnosticDigests(c, { minRecognitionLength: Number.NaN })).toThrow(RangeError);
    expect(() => recommendDiagnosticDigests(c, { minRecognitionLength: 2 })).toThrow(RangeError);
    expect(() =>
      recommendDiagnosticDigests(c, { maxEnzymesPerDigest: 3 as unknown as 1 | 2 }),
    ).toThrow(RangeError);
    expect(() => recommendDiagnosticDigests(c, { minBands: Number.NaN })).toThrow(RangeError);
    expect(() => recommendDiagnosticDigests(c, { maxBands: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });

  it("P1-PS-3: analyzeChromatogramQc passes effectiveTrace to hqMixedSummary so unscored AB1 traces detect HQ indel onset instead of 5' pre-HQ artifacts", () => {
    const seq = makeNeutralDna(100, 909);
    const traceLen = seq.length * 10 + 20;
    const jitter = (idx: number, chIdx: number) => 20 + (((idx * 7 + chIdx * 13) % 11) - 5);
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
      // Dead zone [15..35) has signal at baseline (~0 SNR -> Q0), while [0..15) and HQ [35..100) have strong signal
      if (i >= 15 && i < 35) {
        traces[ch][p] = 20;
      } else {
        traces[ch][p] = 1220;
      }
      // 5' decoy mixed peaks in [0..15) AND true heterozygous indel onset at base 55..85
      if (i < 15 || (i >= 55 && i < 85)) {
        const alt: "A" | "C" | "G" | "T" = ch === "A" ? "G" : "A";
        traces[alt][p] = 720;
      }
    }

    const unscoredTrace: Ab1TraceData = {
      fileName: "unscored_indel_55.ab1",
      sampleName: "UnscoredIndel55",
      sequence: seq,
      qualities: new Array<number>(seq.length).fill(0),
      peakLocations,
      traces,
      channelOrder: ["G", "A", "T", "C"],
      trimStart: 0,
      trimEnd: seq.length,
      meanQuality: 0,
    };

    const qc = analyzeChromatogramQc(unscoredTrace, { minMixedPeakPhred: 20 });
    expect(qc.qualitySource).toBe("snr_estimated");
    expect(qc.hqStart).toBeGreaterThanOrEqual(35);
    expect(qc.mixedBases.indelOnsetPosition).toBe(55);
  });

  it("exportCircularMapSvg and exportLinearMapSvg enforce physical mm root dims and >=7pt font / >=0.25pt stroke floors", () => {
    const c = createBaseConstruct({
      name: "pPressTest",
      sequence: `GAATTC${makeNeutralDna(2400, 111)}`,
      topology: "circular",
    });

    const circ = exportCircularMapSvg(c, {
      widthMm: 90,
      heightMm: 90,
      minFontPt: 7,
      minStrokePt: 0.25,
    });
    expect(circ).toContain('width="90mm" height="90mm"');
    const ptPerUnitCirc = ((85 * 72) / 25.4) / 840;
    for (const m of circ.matchAll(/font-size="([0-9.]+)"/g)) {
      expect(Number(m[1]) * ptPerUnitCirc).toBeGreaterThanOrEqual(7.0 - 1e-6);
    }

    const lin = exportLinearMapSvg(c, {
      widthMm: 120,
      heightMm: 60,
      minFontPt: 7,
      minStrokePt: 0.25,
    });
    expect(lin).toContain('width="120mm" height="60mm"');
    const ptPerUnitLin = ((85 * 72) / 25.4) / 920;
    for (const m of lin.matchAll(/font-size="([0-9.]+)"/g)) {
      expect(Number(m[1]) * ptPerUnitLin).toBeGreaterThanOrEqual(7.0 - 1e-6);
    }
    for (const m of lin.matchAll(/stroke-width="([0-9.]+)"/g)) {
      expect(Number(m[1]) * ptPerUnitLin).toBeGreaterThanOrEqual(0.25 - 1e-6);
    }
  });
});
