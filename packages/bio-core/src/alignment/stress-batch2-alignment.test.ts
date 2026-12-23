import { describe, expect, it } from "vitest";
import { createBaseConstruct } from "../index";
import { reverseComplement } from "../sequence/iupac";
import type { Ab1TraceData, BaseChannel } from "../types/alignment";
import type { Construct, Feature } from "../types/construct";
import {
  assembleSangerContig,
  classifySingleSubstitution,
  classifyVariants,
  contigToConstruct,
  detectMixedPeaks,
  verifySangerTraces,
  verifyWholePlasmid,
} from "./index";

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

function flipBase(b: string): BaseChannel {
  if (b === "A") return "G";
  if (b === "C") return "T";
  if (b === "G") return "A";
  return "C";
}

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

function makeTrace(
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
      traces[ch][center] = 1400;
      const mix = mixedMap.get(i);
      if (mix) {
        traces[mix.secondaryBase][center] = Math.round(1400 * mix.ratio);
      }
    }
  }
  const qualities = opts.qualities ?? new Array<number>(n).fill(50);
  return {
    fileName: opts.fileName ?? "read.ab1",
    sampleName: opts.sampleName ?? "read",
    sequence,
    qualities,
    peakLocations,
    traces,
    channelOrder: ["G", "A", "T", "C"],
    trimStart: opts.trimStart ?? 0,
    trimEnd: opts.trimEnd ?? n,
    meanQuality:
      qualities.length > 0 ? qualities.reduce((a, b) => a + b, 0) / qualities.length : 0,
  };
}

describe("Batch 2 Alignment & Verification Stress Regressions", () => {
  describe("P0-1 & P1-2: sanger-verify.ts", () => {
    it("ignores brief primer-proximal dye-blobs on clean homozygous traces while preserving sustained indel-onset detection", () => {
      const seq = deterministicSeq(400, 10101);
      const ref = makeConstruct({ name: "CleanTrace", topology: "linear", sequence: seq });

      // Simulate a 6-bp primer-proximal dye-blob immediately after trimStart=13 (Q18-24, 0.9% overall rate)
      const quals = new Array<number>(400).fill(55);
      for (let i = 0; i < 13; i++) quals[i] = 6;
      const dyeBlob: Array<{ pos: number; secondaryBase: BaseChannel; ratio: number }> = [];
      for (let pos = 15; pos < 21; pos++) {
        quals[pos] = 22;
        dyeBlob.push({ pos, secondaryBase: flipBase(seq[pos]), ratio: 0.32 });
      }
      const cleanTrace = makeTrace(seq, {
        fileName: "Dmel_clean.ab1",
        qualities: quals,
        trimStart: 13,
        trimEnd: 400,
        mixedAt: dyeBlob,
      });

      const mixed = detectMixedPeaks(cleanTrace);
      expect(mixed.peaks.length).toBe(6);
      expect(mixed.indelOnsetPosition).toBeNull();

      const report = verifySangerTraces(ref, [cleanTrace], {
        targetIntervals: [{ start: 13, end: 400, label: "trimmed core" }],
      });
      expect(report.passed).toBe(true);
      expect(report.status).toBe("verified");
      expect(report.variants).toHaveLength(0);

      // Sustained heterozygous indel decomposition (30 bp mixed run starting at pos 180) MUST still fail
      const sustained = Array.from({ length: 30 }, (_, k) => ({
        pos: 180 + k,
        secondaryBase: flipBase(seq[180 + k]),
        ratio: 0.55,
      }));
      const hetTrace = makeTrace(seq, { fileName: "het_indel.ab1", mixedAt: sustained });
      const hetReport = verifySangerTraces(ref, [hetTrace]);
      expect(hetReport.mixedPeaks!.indelOnsetPosition).toBe(180);
      expect(hetReport.passed).toBe(false);
      expect(hetReport.status).toBe("mismatches");
    });

    it("soft-clips linear reference 5' and 3' read overhangs instead of emitting fake terminal insertions", () => {
      const refSeq = deterministicSeq(350, 20202);
      const ref = makeConstruct({ name: "LinearAmplicon", topology: "linear", sequence: refSeq });
      const leftOverhang = deterministicSeq(25, 20203);
      const rightOverhang = deterministicSeq(32, 20204);
      const trace = makeTrace(leftOverhang + refSeq + rightOverhang, {
        fileName: "overhang.ab1",
      });

      const report = verifySangerTraces(ref, [trace]);
      expect(report.passed).toBe(true);
      expect(report.status).toBe("verified");
      expect(report.variants).toHaveLength(0);
      expect(report.coveragePercent).toBe(100);
      expect(report.alignments[0].identityPercent).toBe(100);
    });

    it("deduplicates repeated variants on >1x circular Sanger wraps within alignments[0].variants", () => {
      const refSeq = deterministicSeq(320, 20205);
      const ref = makeConstruct({ name: "CircWrap", topology: "circular", sequence: refSeq });
      const mutPos = 50;
      const mutSeq = refSeq.slice(0, mutPos) + flipBase(refSeq[mutPos]) + refSeq.slice(mutPos + 1);
      const overFull = mutSeq + mutSeq.slice(0, 180); // passes mutPos twice!
      const report = verifySangerTraces(ref, [makeTrace(overFull, { fileName: "wrap.ab1" })]);

      expect(report.variants).toHaveLength(1);
      expect(report.alignments[0].variants).toHaveLength(1);
    });
  });

  describe("P0-2, P0-3 & P1-4: nanopore-verify.ts & pairwise.ts", () => {
    it("fast-rejects unrelated/host ONT reads via k-mer pre-filter without DP stalls", () => {
      const refSeq = deterministicSeq(5000, 30301);
      const ref = makeConstruct({ name: "Plasmid5k", topology: "circular", sequence: refSeq });
      const hostReads = Array.from({ length: 15 }, (_, i) => ({
        id: `host-${i}`,
        sequence: deterministicSeq(4500, 90000 + i),
      }));

      const t0 = performance.now();
      const report = verifyWholePlasmid(ref, hostReads, { verificationMode: "read_pile" });
      const elapsedMs = performance.now() - t0;

      expect(report.passed).toBe(false);
      expect(report.status).toBe("insufficient_coverage");
      expect(report.alignments.every((a) => !a.passed && a.alignedLength === 0)).toBe(true);
      // Previously took 4,400-17,000 ms; with k-mer pre-filter should finish in <300 ms
      expect(elapsedMs).toBeLessThan(500);
    });

    it("soft-clips insert-bearing ONT reads cleanly against backbone without rejecting or smearing flanking FPs", () => {
      const backbone = deterministicSeq(2686, 30302);
      const ref = makeConstruct({ name: "pUC19Backbone", topology: "circular", sequence: backbone });
      const insert = deterministicSeq(1800, 30303);
      // Full plasmid with 1.8 kb insert at pos 400; 12 reads rotated around the insert-bearing plasmid
      const fullWithInsert = backbone.slice(0, 400) + insert + backbone.slice(400);
      const reads = Array.from({ length: 12 }, (_, i) => {
        const rot = (i * 317) % fullWithInsert.length;
        const seq = fullWithInsert.slice(rot) + fullWithInsert.slice(0, rot);
        return {
          id: `ins-read-${i}`,
          sequence: i % 2 === 0 ? seq : reverseComplement(seq, false),
        };
      });

      const report = verifyWholePlasmid(ref, reads, {
        verificationMode: "read_pile",
        minDepth: 5,
      });
      const accepted = report.alignments.filter((a) => a.passed).length;
      expect(accepted).toBeGreaterThanOrEqual(8);
      expect(report.coveragePercent).toBeGreaterThanOrEqual(98);
      // Backbone outside the insert junction at pos 400 must have 0 smeared false positives
      expect(report.variants.filter((v) => Math.abs(v.refPos - 400) > 10)).toHaveLength(0);
      expect(report.variants.length).toBeLessThanOrEqual(5);
    });

    it("keeps consensusSequence idempotent and never calls sub-minAlleleFraction alt alleles as substitutions", () => {
      const seq = deterministicSeq(600, 30304);
      const ref = makeConstruct({ name: "IdemTest", topology: "circular", sequence: seq });

      // Case 1: 48% ref, 22% alt0, 18% alt1, 12% alt2 at pos 300 with minAlleleFraction=0.35
      const pos = 300;
      const alts = (["A", "C", "G", "T"] as const).filter((b) => b !== seq[pos]);
      const splitReads = [
        ...Array.from({ length: 48 }, (_, i) => ({ id: `r-${i}`, sequence: seq })),
        ...Array.from({ length: 22 }, (_, i) => ({
          id: `a0-${i}`,
          sequence: seq.slice(0, pos) + alts[0] + seq.slice(pos + 1),
        })),
        ...Array.from({ length: 18 }, (_, i) => ({
          id: `a1-${i}`,
          sequence: seq.slice(0, pos) + alts[1] + seq.slice(pos + 1),
        })),
        ...Array.from({ length: 12 }, (_, i) => ({
          id: `a2-${i}`,
          sequence: seq.slice(0, pos) + alts[2] + seq.slice(pos + 1),
        })),
      ];

      const splitRep = verifyWholePlasmid(ref, splitReads, {
        verificationMode: "read_pile",
        minAlleleFraction: 0.35,
        minDepth: 5,
      });
      // Must NEVER call the 22%-AF alt0 as a substitution, and consensus keeps plurality ref base
      expect(splitRep.variants.some((v) => v.refPos === pos && v.type === "substitution")).toBe(false);
      expect(splitRep.variants.some((v) => v.refPos === pos && v.type === "ambiguous")).toBe(true);
      expect(splitRep.consensusSequence[pos]).toBe(seq[pos]);

      // Case 2: 60% ref + 40% minority 1-bp deletion at pos 200 with minAlleleFraction=0.35
      // Variant may be flagged as sub-clonal, but consensusSequence keeps majority (60%) ref -> idempotent at minAF=0.50!
      const delPos = 200;
      const minorDelReads = [
        ...Array.from({ length: 12 }, (_, i) => ({ id: `wt-${i}`, sequence: seq })),
        ...Array.from({ length: 8 }, (_, i) => ({
          id: `del-${i}`,
          sequence: seq.slice(0, delPos) + seq.slice(delPos + 1),
        })),
      ];
      const minorDelRep = verifyWholePlasmid(ref, minorDelReads, {
        verificationMode: "read_pile",
        minAlleleFraction: 0.35,
        minDepth: 5,
      });
      expect(minorDelRep.consensusSequence).toBe(seq);

      const selfCheck = verifyWholePlasmid(
        makeConstruct({
          name: "OwnConsensus",
          topology: "circular",
          sequence: minorDelRep.consensusSequence,
        }),
        minorDelReads,
        { verificationMode: "read_pile", minAlleleFraction: 0.5, minDepth: 5 },
      );
      expect(selfCheck.passed).toBe(true);
      expect(selfCheck.variants).toHaveLength(0);
    });

    it("handles rotated circular structural deletions >15% and >1,024 bp cleanly with origin-0 consensus rotation", () => {
      const refSeq = deterministicSeq(4812, 30305);
      const ref = makeConstruct({ name: "Circ4812", topology: "circular", sequence: refSeq });
      const delStart = 1800;
      const delLen = 1200; // 25% deletion > 1,024 bp!
      const deleted = refSeq.slice(0, delStart) + refSeq.slice(delStart + delLen);
      const rotated = deleted.slice(1500) + deleted.slice(0, 1500);

      const report = verifyWholePlasmid(
        ref,
        [{ id: "rot-del-1200", sequence: rotated }],
        { verificationMode: "consensus" },
      );

      expect(report.status).toBe("mismatches");
      expect(report.coveragePercent).toBe(100);
      expect(report.variants).toHaveLength(1);
      expect(report.variants[0].type).toBe("deletion");
      expect(report.variants[0].refBase.length).toBe(delLen);
      // Consensus must be rotated back to reference origin 0
      expect(report.consensusSequence.slice(0, 80)).toBe(refSeq.slice(0, 80));
    });
  });

  describe("P1-1 & P1-3: sanger-contig.ts", () => {
    it("does not corrupt clean bidirectional F/R pairs with single-strand dye shoulders", () => {
      const seq = deterministicSeq(300, 40401);
      // F strand has Q30-34 with 28% dye shoulders at 15 sites; R strand is spotless Q58
      const fQuals = new Array<number>(300).fill(50);
      const shoulders: Array<{ pos: number; secondaryBase: BaseChannel; ratio: number }> = [];
      for (let p = 30; p < 270; p += 16) {
        fQuals[p] = 32;
        shoulders.push({ pos: p, secondaryBase: flipBase(seq[p]), ratio: 0.28 });
      }
      const fwd = makeTrace(seq, { fileName: "F.ab1", qualities: fQuals, mixedAt: shoulders });
      const rev = makeTrace(reverseComplement(seq, false), {
        fileName: "R.ab1",
        qualities: new Array<number>(300).fill(58),
      });

      const rep = assembleSangerContig([fwd, rev], { mode: "de_novo", circular: false });
      const contig = rep.primaryContig!;
      const nonAcgt = (contig.sequence.match(/[^ACGT]/g) || []).length;
      expect(nonAcgt).toBe(0);
      expect(contig.conflicts).toHaveLength(0);
      expect([seq, reverseComplement(seq, false)]).toContain(contig.sequence);
    });

    it("transfers multi-exon spliced CDS/mRNA features intact in contigToConstruct", () => {
      // 3-exon spliced CDS modeled on human HBB structure (with 130 bp and 400 bp introns)
      const exon1 = "ATGGTGCATCTGACTCCTGAGGAGAAGTCTGCCGTTACTGCCCTGTGGGGCAAGGTGAACGTGGATGAAGTTGGTGGTGAGGCCCTGGGCAG"; // 92 bp
      const intron1 = "GT" + deterministicSeq(126, 40402) + "AG"; // 130 bp
      const exon2 = "GCTGCTGGTGGTCTACCCTTGGACCCAGAGGTTCTTTGAGTCCTTTGGGGATCTGTCCACTCCTGATGCTGTTATGGGCAACCCTAAGGTGAAGGCTCATGGCAAGAAAGTGCTCGGTGCCTTTAGTGATGGCCTGGCTCACCTGGACAACCTCAAGGGCACCTTTGCCACACTGAGTGAGCTGCACTGTGACAAGCTGCACGTGGATCCTGAGAACTTCAGG"; // 223 bp
      const intron2 = "GT" + deterministicSeq(396, 40403) + "AG"; // 400 bp
      const exon3 = "CTCCTGGGCAACGTGCTGGTCTGTGTGCTGGCCCATCACTTTGGCAAAGAATTCACCCCACCAGTGCAGGCTGCCTATCAGAAAGTGGTGGCTGGTGTGGCTAATGCCCTGGCCCACAAGTATCACTAA"; // 129 bp
      const fullSeq = deterministicSeq(100, 40404) + exon1 + intron1 + exon2 + intron2 + exon3 + deterministicSeq(100, 40405);

      const e1Start = 100;
      const e1End = e1Start + exon1.length;
      const e2Start = e1End + intron1.length;
      const e2End = e2Start + exon2.length;
      const e3Start = e2End + intron2.length;
      const e3End = e3Start + exon3.length;

      const hbbLike = makeConstruct({
        name: "HBB-like",
        topology: "linear",
        sequence: fullSeq,
        features: [
          {
            id: "cds-hbb",
            name: "HBB",
            type: "CDS",
            strand: 1,
            color: "#6366F1",
            segments: [
              { start: e1Start, end: e1End },
              { start: e2Start, end: e2End },
              { start: e3Start, end: e3End },
            ],
          },
        ],
      });

      const contig = {
        id: "c-hbb",
        name: "HBB-contig",
        sequence: fullSeq,
        consensusQualities: new Array<number>(fullSeq.length).fill(50),
        depthByBase: new Array<number>(fullSeq.length).fill(2),
        topology: "linear" as const,
        isCircularClosed: false,
        circularOverlapBp: 0,
        meanDepth: 2,
        minDepth: 2,
        meanQuality: 50,
        coveredPercent: 100,
        gaps: [],
        reads: [],
        conflicts: [],
      };

      const exported = contigToConstruct(contig, { transferFeaturesFrom: hbbLike });
      const cds = exported.features.find((f) => f.name === "HBB" && f.type === "CDS");
      expect(cds).toBeDefined();
      expect(cds!.segments).toEqual([
        { start: e1Start, end: e1End },
        { start: e2Start, end: e2End },
        { start: e3Start, end: e3End },
      ]);
    });
  });

  describe("P1-5: variant-classifier.ts", () => {
    it("classifies canonical splice donor/acceptor SNPs and exon-intron donor-destroying deletions as severe LoF", () => {
      // Exon 1 [10..19) = ATG AAA AGG, Intron [19..35) = GT...AG, Exon 2 [35..44) = GGG TTT TAA
      const seq =
        "CCCCCCCCCC" + // [0..10)
        "ATGAAAAGG" + // [10..19) Exon 1 (M1 K2 R3)
        "GTCCCCCCCCCCCCAG" + // [19..35) Canonical GT donor at 19-20, AG acceptor at 33-34
        "GGGTTTTAA" + // [35..44) Exon 2 (G4 F5 *6)
        "AAAAAA"; // [44..50)

      const construct = makeConstruct({
        name: "SplicedCanonical",
        topology: "linear",
        sequence: seq,
        features: [
          {
            id: "cds-splice",
            name: "HBB",
            type: "CDS",
            strand: 1,
            color: "#6366F1",
            segments: [
              { start: 10, end: 19 },
              { start: 35, end: 44 },
            ],
          },
        ],
      });

      const classified = classifyVariants(construct, [
        // Canonical splice donor +1 G->A
        { id: "d1", refPos: 19, refEnd: 20, readPos: 19, refBase: "G", readBase: "A", type: "substitution", impact: "non_coding" },
        // Canonical splice acceptor -1 G->T
        { id: "a1", refPos: 34, refEnd: 35, readPos: 34, refBase: "G", readBase: "T", type: "substitution", impact: "non_coding" },
        // Exon1-Intron1 6-bp deletion removing 3 coding bp (AGG) + 3 intronic bp (GTC) including GT donor
        { id: "del-donor", refPos: 16, refEnd: 22, readPos: 16, refBase: "AGGGTC", readBase: "", type: "deletion", impact: "non_coding" },
      ]);

      expect(classified[0]).toMatchObject({ impact: "frameshift", featureName: "HBB", aaChange: "splice_donor" });
      expect(classified[1]).toMatchObject({ impact: "frameshift", featureName: "HBB", aaChange: "splice_acceptor" });
      expect(classified[2]).toMatchObject({ impact: "frameshift", featureName: "HBB", aaChange: "splice_donor" });
    });

    it("elevates start-loss and stop-loss SNPs and split-codon 3-bp insertions, and handles bacterial Table-11 alt starts", () => {
      const c = makeConstruct({
        name: "StartStop",
        topology: "linear",
        sequence: "ATGGCTGCTTAA" + "CCCCCCCCCC",
        features: [
          {
            id: "f1",
            name: "G1",
            type: "CDS",
            strand: 1,
            color: "#6366F1",
            segments: [{ start: 0, end: 12 }],
          },
        ],
      });

      const res = classifyVariants(c, [
        { id: "v1", refPos: 10, refEnd: 10, readPos: 10, refBase: "", readBase: "GGG", type: "insertion", impact: "non_coding" }, // split STOP -> stop-loss
        { id: "v2", refPos: 1, refEnd: 1, readPos: 1, refBase: "", readBase: "TTT", type: "insertion", impact: "non_coding" }, // split START -> start-loss
        { id: "v3", refPos: 9, refEnd: 10, readPos: 9, refBase: "T", readBase: "C", type: "substitution", impact: "non_coding" }, // STOP SNP -> stop-loss
        { id: "v4", refPos: 0, refEnd: 1, readPos: 0, refBase: "A", readBase: "G", type: "substitution", impact: "non_coding" }, // START SNP -> start-loss
      ]);

      expect(res[0]).toMatchObject({ impact: "nonsense", aaChange: "*4ext*?" });
      expect(res[1]).toMatchObject({ impact: "frameshift", aaChange: "M1?" });
      expect(res[2]).toMatchObject({ impact: "nonsense", aaChange: "*4Qext*?" });
      expect(res[3]).toMatchObject({ impact: "frameshift", aaChange: "M1?" });

      // Bacterial Table-11 alt-start GTG -> ATG preserves initiation (silent M1M)
      const bact = makeConstruct({
        name: "BactAltStart",
        topology: "linear",
        sequence: "GTGGCTGCTTAA",
        features: [
          {
            id: "b1",
            name: "BactGene",
            type: "CDS",
            strand: 1,
            color: "#6366F1",
            translationTable: 11,
            segments: [{ start: 0, end: 12 }],
          },
        ],
      });
      const altStartEff = classifySingleSubstitution(bact, 0, "A");
      expect(altStartEff).toMatchObject({ impact: "silent", featureName: "BactGene", aaChange: "M1M" });
    });

    it("selects highest-severity impact across overlapping CDSs instead of letting a nested shorter CDS mask nonsense", () => {
      // Outer CDS A [0..30) in frame 0: ATG AAA CAA GGG CCC TTT AAA GGG CCC TAA (CAA at [6..9) = Q3)
      // Nested shorter CDS B [4..16) in frame +1: AAC AAG GGC CCT -> at pos 6 ('C'), C->T is silent in B (AAC->AAT = N1N)
      // while in outer CDS A (CAA->TAA) it is a NONSENSE mutation (Q3*)!
      const seq = "ATGAAACAAGGGCCCTTTAAAGGGCCCTAA";
      const construct = makeConstruct({
        name: "PhiXOverlap",
        topology: "linear",
        sequence: seq,
        features: [
          {
            id: "cds-A",
            name: "GeneA",
            type: "CDS",
            strand: 1,
            color: "#6366F1",
            segments: [{ start: 0, end: 30 }],
          },
          {
            id: "cds-B",
            name: "GeneB",
            type: "CDS",
            strand: 1,
            color: "#10B981",
            segments: [{ start: 4, end: 16 }],
          },
        ],
      });

      const [v] = classifyVariants(construct, [
        { id: "ov1", refPos: 6, refEnd: 7, readPos: 6, refBase: "C", readBase: "T", type: "substitution", impact: "non_coding" },
      ]);
      expect(v.impact).toBe("nonsense");
      expect(v.featureName).toBe("GeneA");
      expect(v.aaChange).toBe("Q3*");

      const single = classifySingleSubstitution(construct, 6, "T");
      expect(single).toMatchObject({ impact: "nonsense", featureName: "GeneA", aaChange: "Q3*" });
    });

    it("handles MNV substitutions cleanly without garbling codons to X and skips GenBank source features", () => {
      const c = makeConstruct({
        name: "MnvSource",
        topology: "linear",
        sequence: "CCCATGGCCTAA",
        features: [
          {
            id: "src-1",
            name: "source",
            type: "source",
            strand: 1,
            color: "#94A3B8",
            segments: [{ start: 0, end: 12 }],
          },
          {
            id: "cds-1",
            name: "G",
            type: "CDS",
            strand: 1,
            color: "#6366F1",
            segments: [{ start: 3, end: 12 }],
          },
        ],
      });

      const [intergenic, mnv] = classifyVariants(c, [
        { id: "ig", refPos: 1, refEnd: 2, readPos: 1, refBase: "C", readBase: "T", type: "substitution", impact: "non_coding" },
        // GCC (A2) -> TTC (F2) via 2-bp MNV GC -> TT at refPos 6
        { id: "mnv", refPos: 6, refEnd: 8, readPos: 6, refBase: "GC", readBase: "TT", type: "substitution", impact: "non_coding" },
      ]);
      expect(intergenic.impact).toBe("non_coding");
      expect(intergenic.featureName).toBeUndefined();
      expect(mnv).toMatchObject({ impact: "missense", featureName: "G", aaChange: "A2F" });
    });
  });
});
