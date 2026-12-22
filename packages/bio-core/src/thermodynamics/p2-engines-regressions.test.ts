import { describe, expect, it } from "vitest";
import { PUC19_CONSTRUCT } from "../fixtures/starter-plasmids";
import { reverseComplement } from "../sequence/iupac";
import type { Ab1TraceData, BaseChannel } from "../types/alignment";
import type { Construct } from "../types/construct";
import { alignPairwise } from "../alignment/pairwise";
import { buildPhylogeneticTree, parseNewick } from "../alignment/phylogeny";
import { detectBlastProgram, runLocalBlast } from "../alignment/local-blast";
import { verifySangerTraces } from "../alignment/sanger-verify";
import { analyzeQpcrDdCt, parsePlateTable } from "../assays/assays";
import { quantifyAmpliconNgs } from "../crispr/amplicon-ngs";
import { designCas13Guides } from "../crispr/cas13";
import { designCrisprGuides } from "../crispr/designer";
import { designPrimeEditing } from "../crispr/prime-editing";
import { deconvolveSangerEditing } from "../crispr/sanger-ice";
import { foldRnaMfe } from "../rna/folding";
import {
  calculateCloningMix,
  calculateOligoResuspension,
  convertNucleicAcidUnits,
} from "./bench-calculators";
import { scanPrimerBindings } from "./freezer-scan";
import { designPcrPrimers } from "./primer-design";
import { designLampPrimers, designQpcrAssays } from "./qpcr-lamp";
import {
  calculateTm,
  computeExtinctionCoeff260,
  computeOligoMolecularWeight,
} from "./tm";

function deterministicSeq(len: number, seed: number): string {
  const bases = "ACGT";
  let s = seed >>> 0;
  let out = "";
  for (let i = 0; i < len; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out += bases[(s >>> 24) & 3];
  }
  return out;
}

function makeConstruct(
  seq: string,
  opts: Partial<Construct> = {},
): Construct {
  return {
    schemaVersion: "1.0.0",
    id: opts.id ?? "test-c",
    name: opts.name ?? "TestConstruct",
    topology: opts.topology ?? "linear",
    moleculeType: opts.moleculeType ?? "dsDNA",
    sequence: seq,
    features: opts.features ?? [],
    primers: [],
    history: [],
    alignments: [],
    metadata: {
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      sourceFormat: "fasta",
      methylation: { dam: false, dcm: false, cpg: false },
      tags: [],
    },
  };
}

function makeSyntheticTrace(
  seq: string,
  opts: {
    fileName?: string;
    qualities?: number[];
    mixedAt?: Array<{ pos: number; secondaryBase: BaseChannel; ratio: number }>;
  } = {},
): Ab1TraceData {
  const n = seq.length;
  const qualities = opts.qualities ?? new Array<number>(n).fill(50);
  const peakLocations = Array.from({ length: n }, (_, i) => i * 10 + 5);
  const traceLen = n * 10 + 10;
  const traces: Record<BaseChannel, number[]> = {
    A: new Array<number>(traceLen).fill(20),
    C: new Array<number>(traceLen).fill(20),
    G: new Array<number>(traceLen).fill(20),
    T: new Array<number>(traceLen).fill(20),
  };
  for (let i = 0; i < n; i++) {
    const b = seq[i] as BaseChannel;
    if (traces[b]) traces[b][peakLocations[i]] = 2000;
  }
  for (const m of opts.mixedAt ?? []) {
    if (m.pos >= 0 && m.pos < n) {
      traces[m.secondaryBase][peakLocations[m.pos]] = Math.round(2000 * m.ratio);
    }
  }
  return {
    fileName: opts.fileName ?? "trace.ab1",
    sampleName: opts.fileName ?? "trace",
    sequence: seq,
    qualities,
    peakLocations,
    traces,
    channelOrder: ["G", "A", "T", "C"],
    trimStart: 0,
    trimEnd: n,
    meanQuality:
      qualities.reduce((a, b) => a + b, 0) / Math.max(1, qualities.length),
  };
}

describe("P2 Regressions — 1. qPCR/LAMP, Thermo & Assays", () => {
  it("designQpcrAssays scans across [minAmpliconBp, maxAmpliconBp], hits exon junctions, filters low-GC/inverted probes, and formats negative tmGap cleanly", () => {
    const seq = deterministicSeq(1200, 4242);
    const c = makeConstruct(seq, { name: "GAPDH_like" });

    // Sweep exon junctions across the template
    let hits = 0;
    for (let j = 200; j <= 1000; j += 100) {
      const res = designQpcrAssays(c, {
        minAmpliconBp: 75,
        maxAmpliconBp: 150,
        spanExonJunctionBp: j,
        maxAssays: 5,
      });
      if (res.some((a) => a.spansExonJunction)) hits++;
    }
    expect(hits).toBeGreaterThanOrEqual(8);

    // Non-midpoint amplicon lengths should be explored
    const multi = designQpcrAssays(c, {
      minAmpliconBp: 75,
      maxAmpliconBp: 150,
      maxAssays: 5,
    });
    expect(multi.length).toBeGreaterThan(0);
    for (const a of multi) {
      expect(a.ampliconLength).toBeGreaterThanOrEqual(75);
      expect(a.ampliconLength).toBeLessThanOrEqual(150);
      expect(a.probe.gcPercent).toBeGreaterThanOrEqual(30);
      expect(a.probe.tm).toBeGreaterThan((a.forward.tm + a.reverse.tm) / 2);
      for (const w of a.warnings) {
        expect(w).not.toContain("+-");
      }
    }
  });

  it("designLampPrimers scans template windows and dynamically sizes all 8 LAMP primers toward Bst 2.0 Tm targets", () => {
    const seq = deterministicSeq(2500, 7777);
    const sets = designLampPrimers(makeConstruct(seq, { name: "ViralTarget" }), {
      maxSets: 3,
    });
    expect(sets.length).toBeGreaterThan(0);
    const top = sets[0];
    expect(top.f3.strand).toBe(1);
    expect(top.f2.strand).toBe(1);
    expect(top.loopF?.strand).toBe(-1);
    expect(top.f1c.strand).toBe(-1);
    expect(top.b1c.strand).toBe(1);
    expect(top.loopB?.strand).toBe(1);
    expect(top.b2.strand).toBe(-1);
    expect(top.b3.strand).toBe(-1);
    expect(top.fipSequence).toBe(top.f1c.sequence + top.f2.sequence);
    expect(top.bipSequence).toBe(top.b1c.sequence + top.b2.sequence);
    // Dynamic sizing keeps F3/B3/F2/B2 near 60°C and F1c/B1c near 65°C
    expect(top.f3.tm).toBeGreaterThanOrEqual(55);
    expect(top.f3.tm).toBeLessThanOrEqual(65);
    expect(top.b3.tm).toBeGreaterThanOrEqual(55);
    expect(top.b3.tm).toBeLessThanOrEqual(65);
    expect(top.f1c.tm).toBeGreaterThanOrEqual(60);
    expect(top.b1c.tm).toBeGreaterThanOrEqual(60);
  });

  it("tm.ts guards monovalentMm <= 0 and differentiates degenerate IUPAC ε260 (S20 vs W20)", () => {
    const zeroSalt = calculateTm("GACCCCAAAATCAGCGAAAT", {
      polymerase: "basic",
      monovalentMm: 0,
      mg2Mm: 0,
      dntpMm: 0,
    });
    expect(Number.isFinite(zeroSalt.tm)).toBe(true);
    expect(zeroSalt.tm).toBeGreaterThan(0);
    expect(zeroSalt.deltaG).toBeLessThan(10);

    const epsS = computeExtinctionCoeff260("S".repeat(20));
    const epsW = computeExtinctionCoeff260("W".repeat(20));
    expect(epsS).not.toBe(epsW);
    expect(epsW).toBeGreaterThan(epsS);
  });

  it("primer-design.ts rejects empty circular [x, x) ranges instead of expanding to full plasmid", () => {
    expect(() => designPcrPrimers(PUC19_CONSTRUCT, 100, 100)).toThrow(RangeError);
    const full = designPcrPrimers(PUC19_CONSTRUCT, 0, PUC19_CONSTRUCT.sequence.length);
    expect(full.length).toBeGreaterThan(0);
  });

  it("bench-calculators.ts emits top-level vector <0.5 µL warning, guards negatives & impossible dilutions, and matches tm.ts ssDNA MW", () => {
    const lowVol = calculateCloningMix({
      method: "gibson",
      vectorName: "pUC19",
      vectorLengthBp: 2686,
      vectorMassNg: 50,
      vectorConcentrationNgUl: 500, // 0.1 µL < 0.5 µL
      inserts: [],
    });
    expect(lowVol.lines[0].warning).toBeDefined();
    expect(lowVol.warnings.some((w) => w.includes("pUC19") && w.includes("0.5 µL"))).toBe(true);

    expect(() =>
      calculateCloningMix({
        method: "gibson",
        vectorName: "pUC19",
        vectorLengthBp: 2686,
        vectorMassNg: -50,
        vectorConcentrationNgUl: 50,
        inserts: [],
      }),
    ).toThrow(RangeError);

    expect(() => calculateOligoResuspension(25, 10, 100, 100)).toThrow(RangeError);
    expect(() =>
      convertNucleicAcidUnits({ molecule: "ssDNA", lengthNt: 20, value: -5, unit: "ng_per_ul" }),
    ).toThrow(RangeError);

    // ssDNA MW parity vs tm.ts unmodified 5'-OH / 3'-OH oligo MW
    const conv = convertNucleicAcidUnits({
      molecule: "ssDNA",
      lengthNt: 20,
      value: 100,
      unit: "ng_per_ul",
    });
    const tmMw = computeOligoMolecularWeight("ACGT".repeat(5));
    expect(Math.abs(conv.molecularWeightDa - tmMw)).toBeLessThanOrEqual(1);
  });

  it("freezer-scan.ts applies mismatch destabilization penalty to annealingTm", () => {
    const seq = deterministicSeq(400, 8888);
    const c = makeConstruct(seq, { topology: "linear" });
    const exactPrimer = seq.slice(100, 120);
    // Replace internal A/T with G/C so naive oligo self-Tm increases, while real duplex Tm drops due to mismatch
    const mid = 8;
    const altBase = exactPrimer[mid] === "G" ? "C" : "G";
    const mmPrimer = exactPrimer.slice(0, mid) + altBase + exactPrimer.slice(mid + 1);

    const res = scanPrimerBindings(
      c,
      [
        { id: "p1", name: "exact", sequence: exactPrimer, start: 0, end: 0, strand: 1, tm: 0, gcPercent: 0 },
        { id: "p2", name: "mm1", sequence: mmPrimer, start: 0, end: 0, strand: 1, tm: 0, gcPercent: 0 },
      ],
      { maxMismatches: 2, polymerase: "q5" },
    );
    const hitExact = res.hits.find((h) => h.oligoId === "p1")!;
    const hitMm = res.hits.find((h) => h.oligoId === "p2")!;
    expect(hitExact.mismatches).toBe(0);
    expect(hitMm.mismatches).toBe(1);
    expect(hitMm.annealingTm).toBeLessThan(hitExact.annealingTm);
  });

  it("assays.ts enforces strict plate parsing, 1-col matrix rows, negative Ct rejection, and Welch's t-test p-values", () => {
    const parsed = parsePlateTable(
      "A00, 1.0\nA25, 2.0\nA99, 3.0\nA1, 4.0\nA01, 5.0\nB01, 23.4xyz\nC, 0.42",
    );
    expect(parsed.wells.map((w) => w.well)).toEqual(["A01", "C01"]);
    expect(parsed.wells[0].value).toBe(5.0);
    expect(parsed.wells[1].value).toBe(0.42);

    const qpcr = analyzeQpcrDdCt([
      { sampleName: "Ctrl", isControl: true, targetCt: [25.0, 25.1, 24.9], referenceCt: [18.0, 18.0, 18.0] },
      { sampleName: "Treated", targetCt: [22.0, 22.1, 21.9], referenceCt: [18.0, 18.0, 18.0] },
      { sampleName: "BadNeg", targetCt: [-5, 0], referenceCt: [18.0, 18.0] },
    ]);
    expect(qpcr[0].pValue).toBe(1);
    expect(qpcr[1].pValue).toBeDefined();
    expect(qpcr[1].pValue!).toBeLessThan(0.001);
    expect(qpcr[1].foldChange).toBeCloseTo(8, 0);
    expect(Number.isNaN(qpcr[2].foldChange)).toBe(true);
  });
});

describe("P2 Regressions — 2. RNA Folding (Tetraloops, Multiloops, Temperature, Truncation)", () => {
  it("applies GNRA/UNCG tetraloop bonuses, folds 1EHZ tRNA-Phe cloverleaf and SpCas9 sgRNA scaffold, scales with temperatureC, and reports truncation", () => {
    // UNCG tetraloop bonus stabilizes C(UUCG)G over C(AAAA)G
    const uncg = foldRnaMfe("GGGGCUUCGGCCCC");
    const aaaa = foldRnaMfe("GGGGCAAAAGCCCC");
    expect(uncg.mfeKcalMol).toBeLessThan(aaaa.mfeKcalMol - 1.5);

    // Yeast tRNA-Phe (PDB 1EHZ) forms a multiloop acceptor-stem cloverleaf
    const trna1ehz = "GCGGAUUUAGCUCAGUUGGGAGAGCGCCAGACUGAAGAUCUGGAGGUCCUGUGUUCGAUCCACAGAAUUCGCACCA";
    const fold1ehz = foldRnaMfe(trna1ehz);
    expect(fold1ehz.dotBracket.startsWith("(((((((")).toBe(true);
    expect(fold1ehz.dotBracket.endsWith(")))))))....")).toBe(true);

    // 78-nt SpCas9 sgRNA scaffold recovers repeat:anti-repeat stem-loop with GAAA tetraloop
    const sgrna78 = "GUUUUAGAGCUAGAAAUAGCAAGUUAAAAUAAGGCUAGUCCGUUAUCAACUUGAAAAAGUGGCACCGAGUCGGUGCUU";
    const foldSg = foldRnaMfe(sgrna78);
    expect(foldSg.dotBracket.slice(0, 30)).toBe("(((((((.((((....))))...)))))))");

    // Temperature scaling: lower temp stabilizes, higher temp destabilizes
    const f25 = foldRnaMfe("GCGCGCUUCGGCGCGC", { temperatureC: 25 });
    const f37 = foldRnaMfe("GCGCGCUUCGGCGCGC", { temperatureC: 37 });
    const f65 = foldRnaMfe("GCGCGCUUCGGCGCGC", { temperatureC: 65 });
    expect(f25.mfeKcalMol).toBeLessThan(f37.mfeKcalMol);
    expect(f37.mfeKcalMol).toBeLessThan(f65.mfeKcalMol);
    expect(f65.temperatureC).toBe(65);

    // Explicit truncated metadata
    const trunc = foldRnaMfe("ACGU".repeat(100), 120);
    expect(trunc.truncated).toBe(true);
    expect(trunc.originalLength).toBe(400);
    expect(trunc.sequence.length).toBe(120);
  });
});

describe("P2 Regressions — 3. Alignment, Phylogeny, Local BLAST & Sanger", () => {
  it("phylogeny.ts midpoint-roots NJ trees, guards empty Newick '();', and escapes '['/']' in labels", () => {
    // 4-taxon asymmetric tree: A/B 1% apart, C 10% apart, D 45% apart
    const base = "A".repeat(100);
    const makeMut = (n: number) => "C".repeat(n) + base.slice(n);
    const tree = buildPhylogeneticTree(
      [
        { id: "A", name: "TaxonA [clade 1]", alignedSequence: base },
        { id: "B", name: "TaxonB [clade 1]", alignedSequence: makeMut(1) },
        { id: "C", name: "TaxonC", alignedSequence: makeMut(10) },
        { id: "D", name: "TaxonD", alignedSequence: makeMut(45) },
      ],
      { method: "neighbor_joining", model: "p_distance" },
    );

    const maxDepth = (node: typeof tree.root): number =>
      node.children.length === 0
        ? node.branchLength
        : node.branchLength + Math.max(...node.children.map(maxDepth));
    const leftMax = maxDepth(tree.root.children[0]);
    const rightMax = maxDepth(tree.root.children[1]);
    expect(Math.abs(leftMax - rightMax)).toBeLessThan(1e-6);

    // Brackets escaped in Newick labels
    expect(tree.newick).not.toContain("[");
    expect(tree.newick).not.toContain("]");

    // Empty Newick "();" parses with 0 children (no phantom child)
    expect(parseNewick("();").children).toHaveLength(0);
  });

  it("pairwise.ts treats N-vs-N consistently and uses seed pre-screen for global+autoOrient", () => {
    const res = alignPairwise("ACGTNNNNNNACGT", "ACGTNNNNNNACGT", {
      mode: "global",
      autoOrient: false,
    });
    expect(res.matches).toBe(8);
    expect(res.mismatches).toBe(6);
    expect(res.identityPercent).toBeLessThan(100);

    // Large reverse-complement global alignment with autoOrient stays fast & exact
    const seq4k = deterministicSeq(4000, 9191);
    const rc4k = reverseComplement(seq4k, false);
    const t0 = performance.now();
    const gRes = alignPairwise(seq4k, rc4k, { mode: "global", autoOrient: true });
    expect(gRes.strand).toBe(-1);
    expect(gRes.identityPercent).toBe(100);
    expect(performance.now() - t0).toBeLessThan(200);
  });

  it("local-blast.ts classifies >10% IUPAC DNA as blastn and marks wrapsOrigin on circular HSPs", () => {
    expect(detectBlastProgram("ACGTACGTACGTACGTACGTNRYSW")).toBe("blastn");
    expect(detectBlastProgram("MKGEELFTGVVPILVELDGDVNGHK")).toBe("blastp");

    const qWrap =
      PUC19_CONSTRUCT.sequence.slice(PUC19_CONSTRUCT.sequence.length - 120) +
      PUC19_CONSTRUCT.sequence.slice(0, 120);
    const blast = runLocalBlast(qWrap, [PUC19_CONSTRUCT], { program: "blastn" });
    expect(blast.hits.length).toBeGreaterThan(0);
    expect(blast.hits[0].wrapsOrigin).toBe(true);
  });

  it("sanger-verify.ts flags isolated high-ratio Q40 het SNP double peak and ignores single Q8 read error in multi-read verification", () => {
    const seq = deterministicSeq(300, 5555);
    const ref = makeConstruct(seq, { name: "SangerRef" });

    // 1. Isolated 80%-ratio het SNP double peak at Q45 in interior -> must NOT silently pass
    const altBase = (["A", "C", "G", "T"].find((b) => b !== seq[150]) ?? "A") as BaseChannel;
    const hetTrace = makeSyntheticTrace(seq, {
      fileName: "het_snp.ab1",
      mixedAt: [{ pos: 150, secondaryBase: altBase, ratio: 0.8 }],
    });
    const hetReport = verifySangerTraces(ref, [hetTrace]);
    expect(hetReport.passed).toBe(false);
    expect(hetReport.status).toBe("mismatches");

    // 2. Multi-read verification: 1 clean Q50 read + 1 read with single Q8 error -> passes!
    const cleanTrace = makeSyntheticTrace(seq, { fileName: "clean_q50.ab1" });
    const noisySeq = seq.slice(0, 150) + altBase + seq.slice(151);
    const noisyQuals = new Array<number>(seq.length).fill(45);
    noisyQuals[150] = 8;
    const q8Trace = makeSyntheticTrace(noisySeq, {
      fileName: "q8_err.ab1",
      qualities: noisyQuals,
    });
    const multiReport = verifySangerTraces(ref, [cleanTrace, q8Trace]);
    expect(multiReport.passed).toBe(true);
    expect(multiReport.variants).toHaveLength(0);
  });
});

describe("P2 Regressions — 4. CRISPR (Cas13, Designer, Prime Editing, ICE, Amplicon NGS)", () => {
  it("cas13.ts scans 100% of long transcripts without subsampling and flags multi-exon splice-junction guides", () => {
    const longRna = makeConstruct(deterministicSeq(4000, 3131), {
      name: "LongViralRNA",
      moleculeType: "RNA",
    });
    const res = designCas13Guides(longRna, { casEnzyme: "RfxCas13d", maxGuides: 10 });
    expect(res.totalCandidatesScanned).toBe(4000 - 23 + 1);
    expect(res.guides.length).toBe(10);

    // Multi-exon DNA CDS with a 500-bp intron
    const exon1 = deterministicSeq(60, 1111);
    const intron = deterministicSeq(500, 2222);
    const exon2 = deterministicSeq(60, 3333);
    const multiExon = makeConstruct(exon1 + intron + exon2, {
      name: "MultiExon",
      features: [
        {
          id: "cds-1",
          name: "SplitGene",
          type: "CDS",
          strand: 1,
          color: "#3b82f6",
          segments: [
            { start: 0, end: 60 },
            { start: 560, end: 620 },
          ],
        },
      ],
    });
    const exonRes = designCas13Guides(multiExon, {
      casEnzyme: "RfxCas13d",
      targetFeatureName: "SplitGene",
      maxGuides: 100,
    });
    const juncGuides = exonRes.guides.filter((g) => g.cas13.isSpliceJunction);
    expect(juncGuides.length).toBeGreaterThan(0);
    expect(juncGuides[0].cas13.exonSegments!.length).toBe(2);
    expect(juncGuides[0].cloningOligos?.vector).toBe("pXR003_BbsI");
  });

  it("designer.ts reverses Cas12a 5'-PAM Doench frame so PAM-proximal seed carries the strong positional weight", () => {
    const flank = "ATATATATATATATATATAT";
    // Same Cas12a 23-nt spacer differing at PAM-proximal pos 1 (G vs C) vs PAM-distal pos 20 (G vs C)
    const mkCas12a = (sp: string) =>
      makeConstruct(`${flank}TTTC${sp}${flank}`, { name: "Cas12aFrame" });
    const gProx = designCrisprGuides(mkCas12a("GATCGATCGATCGATCGATCAAA"), {
      casEnzyme: "Cas12a",
      minGcPercent: 0,
      maxGcPercent: 100,
    }).guides.find((g) => g.pam === "TTTC" && g.strand === 1)!;
    const cProx = designCrisprGuides(mkCas12a("CATCGATCGATCGATCGATCAAA"), {
      casEnzyme: "Cas12a",
      minGcPercent: 0,
      maxGcPercent: 100,
    }).guides.find((g) => g.pam === "TTTC" && g.strand === 1)!;
    // PAM-proximal pos 1 (mapped to Doench PAM-proximal pos 20) prefers G over C strongly
    expect(gProx.onTargetScore).toBeGreaterThan(cProx.onTargetScore + 10);
  });

  it("prime-editing.ts rejects empty/no-op edits, clamps pbsLength, and supports SpRY non-NGG PE3 nicking", () => {
    // Sequence with NO NGG anywhere on either strand (no GG and no CC), only NRN PAMs
    const noNggSeq = "ATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACATAGATACAT";
    const c = makeConstruct(noNggSeq, { name: "NoNGG" });

    // 1. Reject empty insertion no-op
    const emptyIns = designPrimeEditing(c, {
      editPosition: 60,
      mode: "insertion",
      newSequence: "",
      useSpRY: true,
    });
    expect(emptyIns.designs).toHaveLength(0);
    expect(emptyIns.warnings.length).toBeGreaterThan(0);

    // 2. Reject identical substitution no-op
    const noopSub = designPrimeEditing(c, {
      editPosition: 60,
      mode: "substitution",
      refLength: 1,
      newSequence: noNggSeq[60],
      useSpRY: true,
    });
    expect(noopSub.designs).toHaveLength(0);

    // 3. SpRY PE3 nicking works even with zero NGG PAMs, and pbsLength=25 is clamped to 18 with warning
    const spryPe = designPrimeEditing(c, {
      editPosition: 60,
      mode: "insertion",
      newSequence: "GCT",
      pbsLength: 25,
      useSpRY: true,
    });
    expect(spryPe.designs.length).toBeGreaterThan(0);
    expect(spryPe.designs[0].pbsLength).toBe(18);
    expect(spryPe.designs[0].warnings.some((w) => w.includes("clamped"))).toBe(true);
    expect(spryPe.designs.some((d) => d.pe3NickGuide !== undefined)).toBe(true);
  });

  it("sanger-ice.ts excludes collinear generic +k shift when modeling an HDR knock-in, and amplicon-ngs.ts deduplicates identical reads cleanly", () => {
    const wt = deterministicSeq(260, 6161);
    const guide = wt.slice(100, 120);
    const cut = 117;
    const insert10 = "ACGTACGTAC";
    const hdrFull = wt.slice(0, cut) + insert10 + wt.slice(cut);

    // Synthetic 50% WT + 50% +10 bp HDR chromatogram mixture
    const ctrlTrace = makeSyntheticTrace(wt, { fileName: "ctrl.ab1" });
    const editTrace = makeSyntheticTrace(wt, { fileName: "edit.ab1" });
    for (let i = cut; i < wt.length; i++) {
      const hdrBase = hdrFull[i] as BaseChannel;
      if (hdrBase && hdrBase !== wt[i]) {
        editTrace.traces[hdrBase][editTrace.peakLocations[i]] = 2000;
      }
    }
    const ice = deconvolveSangerEditing(ctrlTrace, editTrace, {
      guideSpacer: guide,
      hdrSequence: hdrFull.slice(70, 200),
    });
    expect(ice.ok).toBe(true);
    expect(ice.hdrEfficiencyPct).toBeGreaterThan(35);
    expect(ice.contributions.some((c) => c.indelSize === 10)).toBe(false);

    // Amplicon NGS read deduplication gives exact counts on 200 repeated reads
    const refAmp = wt.slice(40, 220);
    const del3 = refAmp.slice(0, 75) + refAmp.slice(78);
    const reads = [...Array(120).fill(refAmp), ...Array(80).fill(del3)];
    const ngs = quantifyAmpliconNgs(reads, { referenceAmplicon: refAmp, guideSpacer: guide });
    expect(ngs.alignedReads).toBe(200);
    expect(ngs.unmodifiedPct).toBe(60);
    expect(ngs.nhejPct).toBe(40);
    expect(ngs.frameshiftPct).toBe(0);
  });
});
