import { describe, expect, it } from "vitest";
import {
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
  PX330_CAS9_CONSTRUCT,
} from "../fixtures/starter-plasmids";
import { reverseComplement } from "../sequence/iupac";
import { sliceCircular } from "../sequence/operations";
import type { Ab1TraceData } from "../types/alignment";
import {
  alignMultipleSequences,
  alignPairwise,
  trimByMottQuality,
  verifySangerTraces,
  verifyWholePlasmid,
} from "./index";

/** Helper to construct a synthetic Ab1TraceData object for testing. */
function makeTrace(
  fileName: string,
  sequence: string,
  qualities?: number[],
): Ab1TraceData {
  const quals = qualities ?? new Array<number>(sequence.length).fill(45);
  return {
    fileName,
    sampleName: fileName.replace(/\.ab1$/, ""),
    sequence,
    qualities: quals,
    peakLocations: sequence.split("").map((_, i) => i * 10 + 5),
    traces: { A: [], C: [], G: [], T: [] },
    channelOrder: ["G", "A", "T", "C"],
    trimStart: 0,
    trimEnd: sequence.length,
    meanQuality:
      quals.length > 0 ? quals.reduce((a, b) => a + b, 0) / quals.length : 0,
  };
}

/** Deterministic PRNG (Mulberry32) for reproducible Nanopore read simulation. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("pairwise alignment (banded Smith-Waterman & Needleman-Wunsch)", () => {
  it("aligns local, semi-global, and global sequences with SNPs and indels", () => {
    const ref = "GCTAGCATCGAATGGTGAGCAAGGGCGAGGAGCTGTTCAC";
    // Introduce 1 substitution + 2-bp insertion + 1-bp deletion
    const read =
      ref.slice(0, 8) +
      "G" + // SNP (C->G)
      ref.slice(9, 18) +
      "TT" + // 2-bp insertion
      ref.slice(18, 28) +
      ref.slice(29); // 1-bp deletion

    const globalAln = alignPairwise(ref, read, {
      mode: "global",
      autoOrient: false,
    });
    expect(globalAln.alignedRef.length).toBe(globalAln.alignedRead.length);
    expect(globalAln.alignedRef.replace(/-/g, "")).toBe(ref);
    expect(globalAln.alignedRead.replace(/-/g, "")).toBe(read);
    expect(globalAln.variants.length).toBe(3);

    const localAln = alignPairwise(ref, "TTTTT" + ref.slice(6, 28) + "CCCCC", {
      mode: "local",
      autoOrient: false,
    });
    expect(localAln.identityPercent).toBe(100);
    expect(localAln.refStart).toBe(6);
    expect(localAln.refEnd).toBe(28);
  });

  it("auto-orients reverse-complement reads wrapping across circular origin 0", () => {
    const seq = PET28A_EGFP_CONSTRUCT.sequence;
    const len = seq.length;
    const rawOriginRead = sliceCircular(seq, len - 250, 250, "circular");
    const rcRead = reverseComplement(rawOriginRead, false);

    const aln = alignPairwise(seq, rcRead, {
      mode: "semi_global",
      autoOrient: true,
      circularReference: true,
      readName: "origin-rc",
    });

    expect(aln.strand).toBe(-1);
    expect(aln.wrapsOrigin).toBe(true);
    expect(aln.refStart).toBe(len - 250);
    expect(aln.refEnd).toBe(250);
    expect(aln.identityPercent).toBe(100);
    expect(aln.variants).toHaveLength(0);
  });

  it("aligns a 1 kb Sanger read and an 8 kb Nanopore read against a 15 kb circular plasmid rapidly", () => {
    // Build deterministic 15 kb synthetic plasmid by concatenating starter plasmids
    const plasmid15kb = (
      PX330_CAS9_CONSTRUCT.sequence +
      PET28A_EGFP_CONSTRUCT.sequence +
      PUC19_CONSTRUCT.sequence
    ).slice(0, 15000);
    expect(plasmid15kb.length).toBe(15000);

    // 1 kb Sanger read wrapping circular origin with 1 SNP + 1 bp deletion
    const sangerCore = sliceCircular(plasmid15kb, 14500, 500, "circular");
    const sangerMut =
      sangerCore.slice(0, 300) +
      (sangerCore[300] === "A" ? "G" : "A") +
      sangerCore.slice(301, 700) +
      sangerCore.slice(701);

    const t0 = performance.now();
    const sangerAln = alignPairwise(plasmid15kb, sangerMut, {
      mode: "semi_global",
      circularReference: true,
    });
    const sangerMs = performance.now() - t0;

    expect(sangerAln.wrapsOrigin).toBe(true);
    expect(sangerAln.variants.length).toBe(2);
    expect(sangerMs).toBeLessThan(500); // generous ceiling for CI runners (typically <5ms)

    // 8 kb Nanopore read with 2 SNPs and 1 bp insertion
    const nanoCore = sliceCircular(plasmid15kb, 11000, 4000, "circular");
    const nanoMut =
      nanoCore.slice(0, 2000) +
      (nanoCore[2000] === "C" ? "T" : "C") +
      nanoCore.slice(2001, 5000) +
      "G" +
      nanoCore.slice(5000);

    const t1 = performance.now();
    const nanoAln = alignPairwise(plasmid15kb, nanoMut, {
      mode: "semi_global",
      circularReference: true,
    });
    const nanoMs = performance.now() - t1;

    expect(nanoAln.wrapsOrigin).toBe(true);
    expect(nanoAln.variants.length).toBe(2);
    expect(nanoAln.identityPercent).toBeGreaterThan(99.9);
    expect(nanoMs).toBeLessThan(1000); // generous ceiling for CI runners (typically <5ms)
  });
});

describe("Mott quality trimming", () => {
  it("trims low-quality 5' and 3' Sanger ends while preserving the high-quality core", () => {
    const quals = [
      ...new Array<number>(25).fill(6),  // Q6 errorProb=0.251 -> trimmed
      ...new Array<number>(200).fill(45), // Q45 errorProb=0.00003 -> kept
      ...new Array<number>(30).fill(5),  // Q5 errorProb=0.316 -> trimmed
    ];
    const res = trimByMottQuality(quals, 0.05);
    expect(res.trimStart).toBe(25);
    expect(res.trimEnd).toBe(225);
    expect(res.trimmedLength).toBe(200);
    expect(res.meanQuality).toBe(45);
  });

  it("returns empty interval when entire trace is below quality cutoff", () => {
    const res = trimByMottQuality(new Array<number>(50).fill(4), 0.05);
    expect(res.trimmedLength).toBe(0);
    expect(res.trimStart).toBe(0);
    expect(res.trimEnd).toBe(0);
  });
});

describe("Sanger trace verification on pET28a-eGFP", () => {
  it("verifies exact forward and reverse-complement traces wrapping across circular origin", () => {
    const seq = PET28A_EGFP_CONSTRUCT.sequence;
    const len = seq.length;

    const fwdOriginSeq = sliceCircular(seq, len - 350, 350, "circular");
    const revOriginSeq = reverseComplement(
      sliceCircular(seq, len - 250, 450, "circular"),
      false,
    );

    const report = verifySangerTraces(
      PET28A_EGFP_CONSTRUCT,
      [
        makeTrace("origin_fwd.ab1", fwdOriginSeq),
        makeTrace("origin_rev.ab1", revOriginSeq),
      ],
      {
        targetIntervals: [{ start: len - 350, end: 450, label: "origin junction" }],
      },
    );

    expect(report.passed).toBe(true);
    expect(report.status).toBe("verified");
    expect(report.verificationStatus).toBe("verified");
    expect(report.verificationScope).toBe("target_intervals");
    expect(report.minCoveragePercentApplied).toBe(100);
    expect(report.targetCoveragePercent).toBe(100);
    expect(report.targetIntervalCoverage).toHaveLength(1);
    expect(report.targetIntervalCoverage![0].uncoveredIntervals).toEqual([]);
    expect(report.variants).toHaveLength(0);
    expect(report.alignments).toHaveLength(2);
    expect(report.alignments[0].strand).toBe(1);
    expect(report.alignments[0].wrapsOrigin).toBe(true);
    expect(report.alignments[1].strand).toBe(-1);
    expect(report.alignments[1].wrapsOrigin).toBe(true);
    expect(report.coverageByBase[0]).toBe(2);
    expect(report.coverageByBase[len - 1]).toBe(2);
    expect(report.coverageIntervals.length).toBeGreaterThanOrEqual(2);
  });

  it("trims Mott noisy ends and accurately classifies missense (Y66H/Y67H TAC->CAC), silent, nonsense, and 1-bp frameshift in eGFP", () => {
    const seq = PET28A_EGFP_CONSTRUCT.sequence;
    // Slice eGFP region [5250, 5600) containing:
    // - L65 (CTG) at 5322..5325 -> change 5324 G->C (CTC = L, silent L65L)
    // - Y67 / GFP-Y66 chromophore (TAC) at 5328..5331 -> change 5328 T->C (CAC = H, missense Y67H)
    // - Q70 (CAG) at 5337..5340 -> change 5337 C->T (TAG = *, nonsense Q70*)
    // - K80 (AAG) at 5367..5370 -> delete 1 bp at 5367 (frameshift K80fs)
    const sliceStart = 5250;
    const sliceEnd = 5600;
    const chars = seq.slice(sliceStart, sliceEnd).split("");

    // Verify reference codons before mutating
    expect(seq.slice(5322, 5325)).toBe("CTG"); // L65
    expect(seq.slice(5328, 5331)).toBe("TAC"); // Y67 (GFP Y66 chromophore)
    expect(seq.slice(5337, 5340)).toBe("CAG"); // Q70
    expect(seq.slice(5367, 5370)).toBe("AAG"); // K80

    chars[5324 - sliceStart] = "C"; // silent: CTG -> CTC (L65L)
    chars[5328 - sliceStart] = "C"; // missense: TAC -> CAC (Y67H)
    chars[5337 - sliceStart] = "T"; // nonsense: CAG -> TAG (Q70*)
    chars.splice(5367 - sliceStart, 1); // 1-bp deletion frameshift (K80fs)

    const mutatedCore = chars.join("");
    // Wrap with noisy low-quality 5' and 3' ends that Mott trimming must remove
    const noisy5 = "NNNNACGTACGTACGTTTTTAAAA";
    const noisy3 = "GGGGGCCCCCTTTTTNNNNACGT";
    const fullSeq = noisy5 + mutatedCore + noisy3;
    const fullQuals = [
      ...new Array<number>(noisy5.length).fill(5),
      ...new Array<number>(mutatedCore.length).fill(48),
      ...new Array<number>(noisy3.length).fill(4),
    ];

    const report = verifySangerTraces(PET28A_EGFP_CONSTRUCT, [
      makeTrace("egfp_mut4.ab1", fullSeq, fullQuals),
    ]);

    expect(report.passed).toBe(false);
    expect(report.status).toBe("mismatches");
    expect(report.verificationStatus).toBe("mismatches");
    expect(report.variants).toHaveLength(4);
    expect(report.impactSummary).toEqual({
      silent: 1,
      missense: 1,
      nonsense: 1,
      inFrameIndel: 0,
      frameshift: 1,
      nonCoding: 0,
    });

    const silentVar = report.variants.find((v) => v.impact === "silent");
    expect(silentVar).toMatchObject({
      refPos: 5324,
      refBase: "G",
      readBase: "C",
      type: "substitution",
      featureName: "eGFP",
      aaChange: "L65L",
    });

    const missenseVar = report.variants.find((v) => v.impact === "missense");
    expect(missenseVar).toMatchObject({
      refPos: 5328,
      refBase: "T",
      readBase: "C",
      type: "substitution",
      featureName: "eGFP",
      aaChange: "Y67H",
    });

    const nonsenseVar = report.variants.find((v) => v.impact === "nonsense");
    expect(nonsenseVar).toMatchObject({
      refPos: 5337,
      refBase: "C",
      readBase: "T",
      type: "substitution",
      featureName: "eGFP",
      aaChange: "Q70*",
    });

    const fsVar = report.variants.find((v) => v.impact === "frameshift");
    expect(fsVar).toMatchObject({
      refPos: 5367,
      refBase: "A",
      readBase: "",
      type: "deletion",
      featureName: "eGFP",
      aaChange: "K80fs",
    });
  });

  it("classifies a 3-bp in-frame deletion as in_frame_indel", () => {
    const seq = PET28A_EGFP_CONSTRUCT.sequence;
    const sliceStart = 5300;
    const sliceEnd = 5500;
    // Delete K86 (AAG at 5385..5388)
    const mutated =
      seq.slice(sliceStart, 5385) + seq.slice(5388, sliceEnd);

    const report = verifySangerTraces(PET28A_EGFP_CONSTRUCT, [
      makeTrace("egfp_inframe.ab1", mutated),
    ]);

    expect(report.variants).toHaveLength(1);
    expect(report.variants[0]).toMatchObject({
      refPos: 5385,
      refBase: "AAG",
      readBase: "",
      type: "deletion",
      impact: "in_frame_indel",
      featureName: "eGFP",
      aaChange: "K86del",
    });
    expect(report.impactSummary.inFrameIndel).toBe(1);
  });

  it("P0-PS-6: rejects partial-coverage clean traces with distinct 'insufficient_coverage' status by default and supports targetIntervals scope", () => {
    const seq = PET28A_EGFP_CONSTRUCT.sequence;
    const partialSlice = seq.slice(5200, 5400); // 200 bp of 6,052 bp (~3.3%)

    // 1. Default whole_construct scope requires 100% coverage -> MUST NOT silently pass
    const wholeReport = verifySangerTraces(PET28A_EGFP_CONSTRUCT, [
      makeTrace("partial_clean.ab1", partialSlice),
    ]);
    expect(wholeReport.passed).toBe(false);
    expect(wholeReport.status).toBe("insufficient_coverage");
    expect(wholeReport.verificationStatus).toBe("insufficient_coverage");
    expect(wholeReport.verificationScope).toBe("whole_construct");
    expect(wholeReport.minCoveragePercentApplied).toBe(100);
    expect(wholeReport.targetCoveragePercent).toBe(wholeReport.coveragePercent);
    expect(wholeReport.targetCoveragePercent).toBeLessThan(10);
    expect(wholeReport.variants).toHaveLength(0);

    // 2. Explicit targetIntervals fully covered -> passes at 100% target coverage
    const targetedPass = verifySangerTraces(
      PET28A_EGFP_CONSTRUCT,
      [makeTrace("partial_clean.ab1", partialSlice)],
      {
        targetIntervals: [{ start: 5200, end: 5400, label: "eGFP core" }],
      },
    );
    expect(targetedPass.passed).toBe(true);
    expect(targetedPass.status).toBe("verified");
    expect(targetedPass.verificationStatus).toBe("verified");
    expect(targetedPass.verificationScope).toBe("target_intervals");
    expect(targetedPass.minCoveragePercentApplied).toBe(100);
    expect(targetedPass.targetCoveragePercent).toBe(100);
    expect(targetedPass.targetIntervalCoverage).toEqual([
      {
        start: 5200,
        end: 5400,
        label: "eGFP core",
        coveredBases: 200,
        length: 200,
        coveragePercent: 100,
        uncoveredIntervals: [],
      },
    ]);

    // 3. Explicit targetIntervals only partially covered -> fails with exact uncoveredIntervals
    const targetedPartial = verifySangerTraces(
      PET28A_EGFP_CONSTRUCT,
      [makeTrace("partial_clean.ab1", partialSlice)],
      {
        targetIntervals: [
          { start: 5150, end: 5450, label: "eGFP extended" },
        ],
      },
    );
    expect(targetedPartial.passed).toBe(false);
    expect(targetedPartial.status).toBe("insufficient_coverage");
    expect(targetedPartial.verificationStatus).toBe("insufficient_coverage");
    expect(targetedPartial.targetCoveragePercent).toBeCloseTo(66.67, 1);
    expect(targetedPartial.targetIntervalCoverage).toEqual([
      {
        start: 5150,
        end: 5450,
        label: "eGFP extended",
        coveredBases: 200,
        length: 300,
        coveragePercent: 66.67,
        uncoveredIntervals: [
          { start: 5150, end: 5200 },
          { start: 5400, end: 5450 },
        ],
      },
    ]);

    // 4. Explicit minCoveragePercent: 0 STILL never passes when targetCoveredBases === 0 or coveredBases === 0
    const zeroTargetCov = verifySangerTraces(
      PET28A_EGFP_CONSTRUCT,
      [makeTrace("partial_clean.ab1", partialSlice)],
      {
        targetIntervals: [{ start: 100, end: 300, label: "uncovered backbone" }],
        minCoveragePercent: 0,
      },
    );
    expect(zeroTargetCov.passed).toBe(false);
    expect(zeroTargetCov.status).toBe("insufficient_coverage");
    expect(zeroTargetCov.verificationStatus).toBe("insufficient_coverage");
    expect(zeroTargetCov.targetCoveragePercent).toBe(0);

    const zeroReadsReport = verifySangerTraces(PET28A_EGFP_CONSTRUCT, [], {
      minCoveragePercent: 0,
    });
    expect(zeroReadsReport.passed).toBe(false);
    expect(zeroReadsReport.status).toBe("insufficient_coverage");
    expect(zeroReadsReport.verificationStatus).toBe("insufficient_coverage");
  });
});

describe("Whole-plasmid Plasmidsaurus & Nanopore verification on pUC19", () => {
  it("verifies a rotated & reverse-complemented Plasmidsaurus consensus FASTA with 1 known missense mutation", () => {
    const seq = PUC19_CONSTRUCT.sequence;
    // Mutate AmpR (reverse strand CDS 1625..2486) aa 53: K (AAG) -> E (GAG)
    // Forward coord 2329 is T -> C
    expect(seq[2329]).toBe("T");
    const mutated = seq.slice(0, 2329) + "C" + seq.slice(2330);

    // Rotate by 1123 bp and reverse-complement (simulating Plasmidsaurus arbitrary origin & strand)
    const rotated = mutated.slice(1123) + mutated.slice(0, 1123);
    const consensusFasta = reverseComplement(rotated, false);

    const report = verifyWholePlasmid(PUC19_CONSTRUCT, [
      { id: "plasmidsaurus_consensus_pUC19", sequence: consensusFasta },
    ]);

    expect(report.verificationMode).toBe("consensus");
    expect(report.passed).toBe(false);
    expect(report.status).toBe("mismatches");
    expect(report.coveragePercent).toBe(100);
    expect(report.alignments[0].strand).toBe(-1);
    expect(report.variants).toHaveLength(1);
    expect(report.variants[0]).toMatchObject({
      refPos: 2329,
      refBase: "T",
      readBase: "C",
      type: "substitution",
      impact: "missense",
      featureName: "AmpR",
      aaChange: "K53E",
    });
  });

  it("verifies an exact rotated & reverse-complemented consensus FASTA with 0 variants", () => {
    const seq = PUC19_CONSTRUCT.sequence;
    const rotatedRc = reverseComplement(seq.slice(900) + seq.slice(0, 900), false);

    const report = verifyWholePlasmid(PUC19_CONSTRUCT, [
      { id: "plasmidsaurus_exact", sequence: rotatedRc },
    ]);

    expect(report.passed).toBe(true);
    expect(report.status).toBe("verified");
    expect(report.coveragePercent).toBe(100);
    expect(report.variants).toHaveLength(0);
  });

  it("filters 1% random Nanopore sequencing errors across 20 reads and calls ONLY the true 95%-AF missense variant", () => {
    const seq = PUC19_CONSTRUCT.sequence;
    const len = seq.length;
    const rng = mulberry32(424242);
    const bases = ["A", "C", "G", "T"] as const;

    // True variant: AmpR K53E at refPos = 2329 (T -> C), present in 19 of 20 reads (95% AF)
    const trueMutPos = 2329;
    const trueMutBase = "C";

    const reads = [];
    for (let r = 0; r < 20; r++) {
      // Each read spans the full plasmid starting from a different circular offset (wrapping origin)
      const startOffset = (r * 137) % len;
      const hasTrueMut = r < 19; // 19/20 = 95% AF
      const chars: string[] = [];
      const quals: number[] = [];

      for (let i = 0; i < len; i++) {
        const refPos = (startOffset + i) % len;
        let base = seq[refPos];
        if (refPos === trueMutPos && hasTrueMut) {
          base = trueMutBase;
        } else if (refPos !== trueMutPos && rng() < 0.01) {
          // 1% random sequencing substitution error
          const alts = bases.filter((b) => b !== base);
          base = alts[Math.floor(rng() * alts.length)];
        }
        chars.push(base);
        quals.push(refPos === trueMutPos ? 30 : 22);
      }

      const rawSeq = chars.join("");
      const isRev = r % 2 === 1;
      reads.push({
        id: `ont_read_${r + 1}`,
        sequence: isRev ? reverseComplement(rawSeq, false) : rawSeq,
        qualities: isRev ? quals.slice().reverse() : quals,
      });
    }

    const report = verifyWholePlasmid(PUC19_CONSTRUCT, reads, {
      minAlleleFraction: 0.35,
      minDepth: 5,
    });

    expect(report.verificationMode).toBe("read_pile");
    expect(report.coveragePercent).toBe(100);
    expect(report.meanDepth).toBeGreaterThanOrEqual(19);
    expect(report.status).toBe("mismatches");
    expect(report.variants).toHaveLength(1);
    expect(report.variants[0]).toMatchObject({
      refPos: 2329,
      refBase: "T",
      readBase: "C",
      type: "substitution",
      impact: "missense",
      featureName: "AmpR",
      aaChange: "K53E",
    });
  });
});

describe("progressive Multi-Sequence Alignment (MSA)", () => {
  it("aligns 4 homologous sequences with SNPs and a shared 3-bp deletion", () => {
    const seqs = [
      { id: "s1", name: "WT", sequence: "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCC" },
      { id: "s2", name: "MutA", sequence: "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGAGTGGTGCCC" },
      { id: "s3", name: "DelB", sequence: "ATGGTGAGCAAGGGC---GAGCTGTTCACCGGGGTGGTGCCC".replace(/-/g, "") },
      { id: "s4", name: "DelC", sequence: "ATGGTGAGCAAGGGC---GAGCTGTTCACTGGGGTGGTGCCC".replace(/-/g, "") },
    ];

    const msa = alignMultipleSequences(seqs);

    expect(msa.sequences).toHaveLength(4);
    expect(msa.alignmentLength).toBeGreaterThanOrEqual(42);
    for (const row of msa.sequences) {
      expect(row.alignedSequence.length).toBe(msa.alignmentLength);
    }
    // Original ungapped sequences must be preserved losslessly
    for (let i = 0; i < seqs.length; i++) {
      expect(msa.sequences[i].alignedSequence.replace(/-/g, "")).toBe(seqs[i].sequence);
    }
    // Conservation values in [0, 1] and consensus length equals alignmentLength
    expect(msa.consensus.length).toBe(msa.alignmentLength);
    expect(msa.conservation.length).toBe(msa.alignmentLength);
    for (const c of msa.conservation) {
      expect(c).toBeGreaterThanOrEqual(0);
      expect(c).toBeLessThanOrEqual(1);
    }
    // Shared 3-bp deletion columns should have gaps in s3 and s4
    expect(msa.sequences[2].alignedSequence).toContain("---");
    expect(msa.sequences[3].alignedSequence).toContain("---");

    // Symmetric 4x4 identity matrix with 100 on diagonal
    expect(msa.identityMatrix).toHaveLength(4);
    for (let i = 0; i < 4; i++) {
      expect(msa.identityMatrix[i][i]).toBe(100);
      for (let j = 0; j < 4; j++) {
        expect(msa.identityMatrix[i][j]).toBe(msa.identityMatrix[j][i]);
        expect(msa.identityMatrix[i][j]).toBeGreaterThan(80);
      }
    }
  });
});
