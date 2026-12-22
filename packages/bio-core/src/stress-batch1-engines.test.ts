import { describe, expect, it } from "vitest";
import { COMMON_FEATURES, PROTEIN_FEATURE_TEMPLATES } from "@pstash/bio-data";
import type { Construct, Feature } from "./types/construct";
import type { Ab1TraceData, BaseChannel } from "./types/alignment";
import { PET28A_EGFP_CONSTRUCT, PUC19_CONSTRUCT } from "./fixtures/starter-plasmids";
import { reverseComplement } from "./sequence/iupac";
import {
  insertSequence,
  replaceRange,
  reverseComplementConstruct,
  rotateOrigin,
  searchMotif,
} from "./sequence/operations";
import {
  extractFeatureSequence,
  getGeneticCode,
  translateDna,
  translateFeature,
} from "./sequence/translation";
import { checkEditCdsImpact } from "./sequence/cds-impact";
import { findOrfs } from "./sequence/orfs";
import { searchWorkspace } from "./sequence/workspace-search";
import { foldRnaMfe, optimizeMrnaIvt } from "./rna/folding";
import { computePairwiseDistance } from "./alignment/phylogeny";
import { alignPairwise } from "./alignment/pairwise";
import { alignMultipleSequences } from "./alignment/msa";
import { runLocalBlast } from "./alignment/local-blast";
import { screenOffTargetsInFasta } from "./crispr/offtarget";
import { deconvolveSangerEditing } from "./crispr/sanger-ice";
import { quantifyAmpliconNgs } from "./crispr/amplicon-ngs";
import { GATEWAY_ATT_SITES, simulateGatewayBP, simulateGatewayLR } from "./cloning/gateway";
import { simulatePcr } from "./cloning/pcr-sdm";
import { buildLineageGraph } from "./cloning/history";
import { cloneGibsonAssembly } from "./cloning/gibson";
import { simulateSeamlessHomology } from "./cloning/in-fusion";
import { scoreGoldenGateOverhangs } from "./cloning/golden-gate";
import { findRestrictionSites, simulateDigest } from "./enzymes/digest";
import { autoAnnotateConstruct } from "./annotation/auto-annotate";
import { buildFeaturePack, parseFeaturePack } from "./annotation/feature-pack";
import { composeCloningPlan, executeSelectionIntent } from "./ai/composer";
import { analyzeGrowthCurve, fitDoseResponse4PL } from "./assays/assays";
import { exportCommercialVendorOrder } from "./thermodynamics/bench-calculators";
import { analyzeAntibody } from "./protein/antibody";
import { optimizeCodons } from "./codon/optimizer";
import { makeSynthesizable, screenForSynthesis } from "./codon/synthesis-screen";
import { calculatePairTa, calculateTm } from "./thermodynamics/tm";
import { analyzeHeteroDimer, analyzeSelfDimer } from "./thermodynamics/secondary-structure";
import { designPcrPrimers } from "./thermodynamics/primer-design";

function makeConstruct(overrides: Partial<Construct> & { sequence: string }): Construct {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: "1.0.0",
    id: overrides.id ?? "c-test",
    name: overrides.name ?? "TestConstruct",
    topology: overrides.topology ?? "circular",
    moleculeType: overrides.moleculeType ?? "dsDNA",
    sequence: overrides.sequence,
    features: overrides.features ?? [],
    primers: overrides.primers ?? [],
    history: overrides.history ?? [],
    alignments: overrides.alignments ?? [],
    metadata: {
      createdAt: now,
      updatedAt: now,
      methylation: { dam: true, dcm: true, cpg: false },
      tags: [],
      ...(overrides.metadata ?? {}),
    },
  };
}

function makeSeqTrace(traceSeq: string): Ab1TraceData {
  const bases: BaseChannel[] = ["A", "C", "G", "T"];
  const traces: Record<BaseChannel, number[]> = { A: [], C: [], G: [], T: [] };
  const peaks: number[] = [];
  for (let i = 0; i < traceSeq.length; i++) {
    peaks.push(i);
    for (const ch of bases) traces[ch].push(traceSeq[i] === ch ? 1000 : 0);
  }
  return {
    fileName: "synth.ab1",
    sequence: traceSeq,
    qualities: new Array(traceSeq.length).fill(45),
    peakLocations: peaks,
    traces,
    channelOrder: ["G", "A", "T", "C"],
    trimStart: 0,
    trimEnd: traceSeq.length,
    meanQuality: 45,
  };
}

describe("Batch 1 Bio-Engine Stress Audit Regressions", () => {
  // =========================================================================
  // 1. Sequence & Translation
  // =========================================================================
  describe("1. Sequence & Translation (translation, operations, iupac, cds-impact, orfs)", () => {
    it("respects qualifiers._gb_segment_strands on mixed-strand trans-spliced CDS and /codon_start phase", () => {
      // Exon 1 on -1 strand (CAT -> RC = ATG), Exon 2 on +1 strand (CCCGGGTAA)
      const seq = "AAAAAC" + "CAT" + "TTTTT" + "CCCGGGTAA" + "GGGGG";
      const mixedFeat: Feature = {
        id: "rps12",
        name: "rps12",
        type: "CDS",
        strand: 1,
        color: "#3B82F6",
        segments: [
          { start: 6, end: 9 },
          { start: 14, end: 23 },
        ],
        qualifiers: { _gb_segment_strands: ["-1", "1"] },
      };
      const c = makeConstruct({ sequence: seq, topology: "linear", features: [mixedFeat] });
      expect(extractFeatureSequence(c, mixedFeat)).toBe("ATGCCCGGGTAA");
      expect(translateFeature(c, mixedFeat, { includeStopSymbol: false })).toBe("MPG");

      // /codon_start=2 phase offset
      const partialFeat: Feature = {
        id: "p1",
        name: "partialCds",
        type: "CDS",
        strand: 1,
        color: "#000",
        segments: [{ start: 0, end: 13 }],
        qualifiers: { codon_start: ["2"] },
      };
      const c2 = makeConstruct({ sequence: "GATGCCCGGGTTT", topology: "linear", features: [partialFeat] });
      expect(translateFeature(c2, partialFeat)).toBe("MPGF");
      expect(checkEditCdsImpact(c2, 4, 7, "TAA").impacts[0]?.impact).toBe("nonsense");

      // Unsupported genetic code table throws RangeError instead of silent Table 1 fallback
      expect(() => getGeneticCode(6)).toThrow(RangeError);
    });

    it("matches U-RNA and IUPAC-ambiguous targets in searchMotif/searchWorkspace, guards ReDoS, and respects allowOverlaps", () => {
      expect(searchMotif("ATGCNNNTGCA", "ATGCNNNTGCA", { mode: "iupac", maxMismatches: 0, strand: 1 })).toHaveLength(1);
      expect(searchMotif("AUGCGUAAACGU", "AUGCGUAA", { mode: "iupac", maxMismatches: 0, strand: 1 })).toHaveLength(1);

      const rnaConstruct = makeConstruct({
        id: "rna1",
        name: "TestRNA",
        topology: "linear",
        moleculeType: "RNA",
        sequence: "AUGCGUAAACGUAUGCGUAA",
      });
      const wsHits = searchWorkspace([rnaConstruct], "AUGCGUAA");
      expect(wsHits.some((h) => h.kind === "sequence")).toBe(true);

      // ReDoS guard rejects nested quantifiers immediately
      expect(() =>
        searchMotif("A".repeat(40) + "C", "(A+)+$", { mode: "regex", strand: 1 }),
      ).toThrow(/Unsafe regex/i);

      // allowOverlaps: false honored when maxMismatches > 0
      expect(
        searchMotif("AAAAAAAAAA", "AAAA", {
          mode: "iupac",
          strand: 1,
          maxMismatches: 1,
          allowOverlaps: false,
        }),
      ).toHaveLength(2);
    });

    it("preserves T-alphabet on GenBank cDNA-encoded RNA constructs across edits and double-RC", () => {
      const cds: Feature = {
        id: "f-cds",
        name: "HBB",
        type: "CDS",
        strand: 1,
        color: "#22C55E",
        segments: [{ start: 3, end: 18 }],
      };
      const gbRna = makeConstruct({
        topology: "linear",
        moleculeType: "RNA",
        sequence: "CCCATGGTGAGCAAGTAA",
        features: [cds],
      });
      const edited = replaceRange(gbRna, 6, 7, "T");
      expect(edited.sequence).not.toContain("U");
      expect(checkEditCdsImpact(gbRna, 4, 5, "T").impacts[0]?.impact).toBe("none");
      const rc2 = reverseComplementConstruct(reverseComplementConstruct(gbRna));
      expect(rc2.sequence).toBe(gbRna.sequence);
    });

    it("classifies start-loss, stop-loss, splice-site, mtDNA incomplete-stop, alt-start, circular wrap, and degenerate ORF stops", () => {
      const cds: Feature = {
        id: "c1",
        name: "Gene",
        type: "CDS",
        strand: 1,
        color: "#000",
        segments: [{ start: 0, end: 12 }],
      };
      const c = makeConstruct({ topology: "linear", sequence: "ATGCCCCCCTAA", features: [cds] });
      expect(checkEditCdsImpact(c, 1, 2, "C").impacts[0]?.impact).toBe("start_loss");
      expect(checkEditCdsImpact(c, 1, 2, "C").severity).toBe("danger");
      expect(checkEditCdsImpact(c, 9, 10, "C").impacts[0]?.impact).toBe("stop_loss");
      expect(checkEditCdsImpact(c, 9, 10, "C").severity).toBe("danger");

      // Canonical GT/AG splice donor disruption
      const spliced: Feature = {
        id: "sp",
        name: "Spliced",
        type: "CDS",
        strand: 1,
        color: "#000",
        segments: [
          { start: 0, end: 6 },
          { start: 16, end: 22 },
        ],
      };
      const cSplice = makeConstruct({
        topology: "linear",
        sequence: "ATGCCC" + "GTAAAAAAAG" + "GGGTAA",
        features: [spliced],
      });
      const spRes = checkEditCdsImpact(cSplice, 6, 7, "A");
      expect(spRes.severity).toBe("danger");
      expect(spRes.impacts[0]?.impact).toBe("splice_site");

      // mtDNA Table 2 incomplete stop TA -> CC
      const mtFeat: Feature = {
        id: "nd1",
        name: "ND1",
        type: "CDS",
        strand: 1,
        color: "#000",
        translationTable: 2,
        segments: [{ start: 0, end: 11 }],
      };
      const cMt = makeConstruct({ topology: "linear", sequence: "ATGCCCGGGTA", features: [mtFeat] });
      expect(checkEditCdsImpact(cMt, 9, 11, "CC").impacts[0]?.impact).toBe("stop_loss");

      // Table 11 alt start GTG -> ATG is silent (M -> M)
      const bacFeat: Feature = {
        id: "yaax",
        name: "yaaX",
        type: "CDS",
        strand: 1,
        color: "#000",
        translationTable: 11,
        segments: [{ start: 0, end: 12 }],
      };
      const cBac = makeConstruct({ topology: "linear", sequence: "GTGCCCCCCTAA", features: [bacFeat] });
      expect(checkEditCdsImpact(cBac, 0, 1, "A").impacts[0]?.impact).toBe("silent");

      // Circular negative coordinates wrap modulo seqLen (no false frameshift)
      const wrapFeat: Feature = {
        id: "w1",
        name: "WrapCDS",
        type: "CDS",
        strand: 1,
        color: "#000",
        segments: [{ start: 12, end: 6 }],
      };
      const cCirc = makeConstruct({
        topology: "circular",
        sequence: "GGGTAA" + "CCCCCC" + "ATGCCC",
        features: [wrapFeat],
      });
      const negRes = checkEditCdsImpact(cCirc, -1, 2, "GGG");
      expect(negRes.impacts[0]?.deltaBp).toBe(0);
      expect(negRes.impacts[0]?.frameshift).toBe(false);

      // Degenerate stop TAR terminates ORF cleanly
      const orfs = findOrfs("ATGCCCCCCTARGGGGGGTTTTAA", { minAaLength: 1, table: 1 });
      expect(orfs[0]?.stopCodon).toBe("TAR");
      expect(orfs[0]?.lengthAa).toBe(orfs[0]?.proteinSequence.length);
    });
  });

  // =========================================================================
  // 2. RNA Folding
  // =========================================================================
  describe("2. RNA MFE Folding (Turner 2004, N preservation, Bellman optimality, Float64)", () => {
    it("fixes Turner 2004 GU:UG sign flips, preserves N & strips FASTA headers, avoids -0 & parity cliff, and restores Bellman optimality", () => {
      // Tandem GU/UG is destabilizing (+1.3 / +0.3 kcal/mol) -> must not fold
      const gu = foldRnaMfe("GU".repeat(20));
      expect(gu.mfeKcalMol).toBe(0);
      expect(gu.pairs).toHaveLength(0);

      // GC:CG (-3.4) more stable than CG:GC (-2.4)
      expect(foldRnaMfe("GGCAAAGCC").mfeKcalMol).toBeLessThan(foldRnaMfe("CCGAAACGG").mfeKcalMol);

      // Ambiguous N preserved without coordinate shift; FASTA header stripped
      const withN = foldRnaMfe("GGGGNNNNCCCC");
      expect(withN.sequence).toBe("GGGGNNNNCCCC");
      expect(withN.dotBracket).toBe("((((....))))");
      const withHeader = foldRnaMfe(">CARROT_RNA_1\nGGGGAAAACCCC");
      expect(withHeader.sequence).toBe("GGGGAAAACCCC");
      expect(withHeader.dotBracket).toBe("((((....))))");

      // Bellman optimality: 5bp CG + 1nt bulge + 5bp AU inner stem preserved
      const nested = foldRnaMfe("CCCCCAAAAAAAAAUUUUUAGGGGG");
      expect(nested.mfeKcalMol).toBeLessThan(-10.5);
      expect(nested.pairs.length).toBeGreaterThanOrEqual(9);

      // No Float32 -0 spurious hairpins
      const zeroHp = foldRnaMfe("GGAAACC");
      expect(zeroHp.pairs).toHaveLength(0);
      expect(Object.is(zeroHp.mfeKcalMol, -0)).toBe(false);
      expect(zeroHp.mfeKcalMol).toBe(0);

      // No step=2 parity cliff at n=140 -> 141
      const hp13 = "GGGGAAAAACCCC";
      const f140 = foldRnaMfe(hp13 + hp13 + "A".repeat(114));
      const f141 = foldRnaMfe(hp13 + hp13 + "A".repeat(115));
      expect(f141.mfeKcalMol).toBe(f140.mfeKcalMol);
      expect(f141.pairs).toHaveLength(f140.pairs.length);

      // Negative/NaN maxLen & negative polyALength guarded
      expect(foldRnaMfe("GGGGAAAACCCC", -5).sequence).toBe("");
      expect(foldRnaMfe("GGGGAAAACCCC", Number.NaN).sequence).toBe("GGGGAAAACCCC");
      expect(optimizeMrnaIvt("ATGTTTTAA", { polyALength: -5 }).polyALength).toBe(0);
      expect(optimizeMrnaIvt("ATGTTTTAA").optimizedRna.endsWith("UAA")).toBe(true);
    });
  });

  // =========================================================================
  // 3. Alignment & Phylogeny
  // =========================================================================
  describe("3. Alignment & Phylogeny (Asparagine N, circular global, fast MSA, BLAST)", () => {
    it("counts Asparagine 'N' in protein poisson & p_distance", () => {
      expect(computePairwiseDistance("MNNNNNNNNNA", "MAAAAAAAAAA", "poisson")).toBeGreaterThan(1.5);
      expect(computePairwiseDistance("MNNNNNNNNNA", "MAAAAAAAAAA", "p_distance")).toBeCloseTo(9 / 11, 3);
    });

    it("supports circularReference: true in global mode and fast profile MSA + BLAST dedup/200bp indel", () => {
      const ref = PUC19_CONSTRUCT.sequence.slice(0, 600);
      const rotated = ref.slice(250) + ref.slice(0, 250);
      const aln = alignPairwise(ref, rotated, {
        mode: "global",
        circularReference: true,
        autoOrient: true,
      });
      expect(aln.identityPercent).toBeGreaterThan(99);
      expect(aln.strand).toBe(1);

      const msa = alignMultipleSequences([
        { id: "s1", name: "s1", sequence: "ATGGTGAGCAAGGGCGAGGAGCTGTTCACC" },
        { id: "s2", name: "s2", sequence: "ATGGTGAGCAAGGGCGAGGAGCTGTTCACC" },
        { id: "s3", name: "s3", sequence: "ATGGTGAGCAAGGGTGAGGAGCTGTTCACC" },
      ]);
      expect(msa.sequences).toHaveLength(3);

      // Local BLAST: 200 bp deletion does not clip HSP & no nested sub-alignment duplicates
      const longSubj = makeConstruct({
        id: "subj-del",
        name: "SubjDel",
        topology: "linear",
        sequence: PUC19_CONSTRUCT.sequence.slice(0, 1000),
      });
      const queryWith200Del = longSubj.sequence.slice(100, 400) + longSubj.sequence.slice(600, 900);
      const blast = runLocalBlast(queryWith200Del, [longSubj], { program: "blastn" });
      const plusHits = blast.hits.filter((h) => h.strand === 1);
      expect(plusHits).toHaveLength(1);
      expect(plusHits[0].queryCoveragePercent).toBeGreaterThan(95);
    });
  });

  // =========================================================================
  // 4. CRISPR TS Engines
  // =========================================================================
  describe("4. CRISPR (offtarget stack & GFF3, Sanger ICE upstream HDR/alignment, Amplicon NGS)", () => {
    it("handles >150k PAM sites without stack overflow and parses RefSeq GFF3 gene= cleanly", () => {
      // >150k SpCas9 sites would overflow Function.prototype.apply spread limit (~125k)
      const targetSite = "GAGTCCGAGCAGAAGAAGAAAGG"; // 20-nt spacer + AGG PAM at pos 100
      const prefix = "A".repeat(100) + targetSite + "T".repeat(100);
      const bigSeq = prefix + "ACGTAGGTCGA".repeat(45_000); // ~495 kb (>160k NGG/NAG sites)
      const gff3 = `chr1\tRefSeq\tCDS\t1\t500\t.\t+\t0\tID=cds-WP_001.1;Parent=gene-HI_RS00005;Name=WP_001.1;gene=gap\n`;
      // Put a 1-mm off-target inside chr1:1..500 so it's reported as an off-target hit (exact 0-mm is on-target)
      const querySpacer = "AAGTCCGAGCAGAAGAAGAA";
      const reports = screenOffTargetsInFasta(`>chr1\n${bigSeq}\n`, [{ spacer: querySpacer }], {
        gtfText: gff3,
        maxHits: 10,
      });
      expect(reports).toHaveLength(1);
      const exonicHit = reports[0].hits.find((h) => h.position < 500);
      expect(exonicHit?.gene).toBe("gap");
    });

    it("detects upstream HDR substitutions and rejects unrelated Sanger traces in deconvolveSangerEditing", () => {
      const seq = PUC19_CONSTRUCT.sequence.slice(100, 340);
      const spacer = seq.slice(70, 90); // cut = 87
      const cut = 87;
      // 2-bp substitution upstream of cut (at cut-5..cut-4)
      const alt2 = (seq.slice(cut - 5, cut - 3) === "TT" ? "AA" : "TT");
      const hdrSeq = seq.slice(0, cut - 5) + alt2 + seq.slice(cut - 3);
      const ctrl = makeSeqTrace(seq);
      const edit = makeSeqTrace(hdrSeq);

      const hdrRes = deconvolveSangerEditing(ctrl, edit, { guideSpacer: spacer, hdrSequence: hdrSeq });
      expect(hdrRes.ok).toBe(true);
      expect(hdrRes.hdrEfficiencyPct).toBeGreaterThan(85);

      // Unrelated trace must fail alignment (ok: false), not fabricate 100% editing
      const unrelated = makeSeqTrace("ACGT".repeat(60));
      const failRes = deconvolveSangerEditing(ctrl, unrelated, { guideSpacer: spacer });
      expect(failRes.ok).toBe(false);
    });

    it("uses full contiguous indel length for frameshift calling and is strand-symmetric on RC reference", () => {
      const ref =
        "CGGATGTTCCAATCAGTACGCAGAGAGTCGCCGTCTCCAAGGTGAAAGCGGAAGTAGGGCCTTCGCGCACCTCATGGAATCCCTTCTGCAGCACCTGGATCGCTTTTCCGAGCTTCTGGCGGTCTCAAGCACTACCTACGTCAGCACCTGGGACCCCGCCACCGTGCGCCGGGCCTTGCAGTGGGCGCGCTACCTGCGCCACATCCATCGGCGCTTTGGTCGG";
      const guide = "GGAATCCCTTCTGCAGCACC";
      const cut = ref.indexOf(guide) + 17;
      const del21InFrame = ref.slice(0, cut - 10) + ref.slice(cut + 11);

      const res = quantifyAmpliconNgs([del21InFrame], { referenceAmplicon: ref, guideSpacer: guide });
      expect(res.nhejPct).toBe(100);
      expect(res.frameshiftPct).toBe(0);

      // Boundary insertion symmetry: winStart and winEnd both classified symmetrically
      const insLeft = ref.slice(0, cut - 1) + "T" + ref.slice(cut - 1);
      const insRight = ref.slice(0, cut + 1) + "T" + ref.slice(cut + 1);
      const rL = quantifyAmpliconNgs([insLeft], { referenceAmplicon: ref, guideSpacer: guide, quantWindowRadius: 1 });
      const rR = quantifyAmpliconNgs([insRight], { referenceAmplicon: ref, guideSpacer: guide, quantWindowRadius: 1 });
      expect(rL.nhejPct).toBe(100);
      expect(rR.nhejPct).toBe(100);
    });
  });

  // =========================================================================
  // 5. Cloning Engines
  // =========================================================================
  describe("5. Cloning (Gateway, inverse PCR, lineage DAG, In-Fusion, Golden Gate)", () => {
    it("validates Gateway site classes, avoids P-arm duplication on SNP variants, preserves origin-wrapping backbone, and honors maintainFrame", () => {
      const pad = "ACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGT";
      const ccdB = "ATGCAGTTTAAGGTTTACACCTATAAAAGAGAGAGCCGTTATCGTCTGTTTGTGGATGTACAGAGTGATATTATTGACACGCCCGGGCGACGGATGGTG";
      // Variant attP1 with 2 SNPs flanking core1
      const mutP1 =
        GATEWAY_ATT_SITES.attP1.slice(0, 78) +
        (GATEWAY_ATT_SITES.attP1[78] === "C" ? "G" : "C") +
        GATEWAY_ATT_SITES.attP1.slice(79);
      const donor = makeConstruct({
        name: "pDONR_var",
        sequence: pad + mutP1 + ccdB + reverseComplement(GATEWAY_ATT_SITES.attP2, false) + pad,
      });
      const dest = makeConstruct({
        name: "pDEST_std",
        sequence: pad + GATEWAY_ATT_SITES.attR1 + ccdB + reverseComplement(GATEWAY_ATT_SITES.attR2, false) + pad,
      });
      const goi = makeConstruct({
        name: "GOI",
        topology: "linear",
        sequence: "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGTAA",
      });

      const bp = simulateGatewayBP({ insert: goi, donorVector: donor, addKozak: true, maintainFrame: true });
      const pArm = "AAATAATGATTTTATTTTGACTGATAGTGACCTGTTCGTTGCAACAAATTGATGAGCAA";
      expect(bp.construct.sequence.split(pArm).length - 1).toBe(1);

      // Cross-class reactions must throw
      expect(() => simulateGatewayBP({ insert: goi, donorVector: dest })).toThrow();
      expect(() => simulateGatewayLR({ entryClones: [bp.construct], destinationVector: donor })).toThrow();

      // maintainFrame: true -> inFrameAcrossScars: true in LR
      const lr = simulateGatewayLR({ entryClones: [bp.construct], destinationVector: dest });
      expect(lr.inFrameAcrossScars).toBe(true);

      // Origin-wrapping ccdB cassette preserves full backbone
      const wrapDonor = makeConstruct({
        name: "pDONR_wrap",
        sequence:
          ccdB +
          reverseComplement(GATEWAY_ATT_SITES.attP2, false) +
          PUC19_CONSTRUCT.sequence +
          GATEWAY_ATT_SITES.attP1,
      });
      const wrapBp = simulateGatewayBP({ insert: goi, donorVector: wrapDonor });
      expect(wrapBp.construct.sequence.length).toBeGreaterThan(PUC19_CONSTRUCT.sequence.length);
    });

    it("preserves features in origin-spanning inverse PCR, prevents bogus DAG edges, forwards In-Fusion overlap, and suggests distinct GG overhangs", () => {
      // Origin-spanning overlapping inverse PCR on pUC19
      const len = PUC19_CONSTRUCT.sequence.length;
      const fwd = PUC19_CONSTRUCT.sequence.slice(len - 6) + PUC19_CONSTRUCT.sequence.slice(0, 14);
      const rev = reverseComplement(
        PUC19_CONSTRUCT.sequence.slice(len - 11) + PUC19_CONSTRUCT.sequence.slice(0, 9),
        false,
      );
      const pcr = simulatePcr(PUC19_CONSTRUCT, fwd, rev);
      expect(pcr.construct.features.length).toBeGreaterThanOrEqual(PUC19_CONSTRUCT.features.length - 1);

      // Independent 2-PCR -> Gibson DAG has 2 roots (no bogus pcr1 -> pcr2 edge)
      const pcr1 = simulatePcr({ template: PUC19_CONSTRUCT, targetStart: 200, targetEnd: 1200 });
      const pcr2 = simulatePcr({ template: PET28A_EGFP_CONSTRUCT, targetStart: 500, targetEnd: 1200 });
      const gib = cloneGibsonAssembly({
        parts: [{ construct: pcr1.construct }, { construct: pcr2.construct }],
      });
      const dag = buildLineageGraph(gib.construct);
      expect(dag.roots.length).toBe(2);

      // In-Fusion forwards preset 15 bp overlap
      const inf = simulateSeamlessHomology({
        method: "in_fusion",
        parts: [
          { construct: PUC19_CONSTRUCT, start: 0, end: 800 },
          { construct: PUC19_CONSTRUCT, start: 800, end: 1600 },
        ],
      });
      expect(inf.junctions.every((j) => j.junctionSequence.length === 15)).toBe(true);

      // Golden Gate recommends distinct non-colliding overhangs
      const gg = scoreGoldenGateOverhangs("BsaI", ["GGAG", "GGAG", "GATC", "AATG", "CATT"]);
      const suggested = gg.recommendedSubstitutions.map((s) => s.suggestedOverhang);
      expect(new Set(suggested).size).toBe(suggested.length);
    });
  });

  // =========================================================================
  // 6. Enzymes & Methylation
  // =========================================================================
  describe("6. Enzymes & Methylation (DpnI respectMethylation, linear termini, MspJI/Sau3AI)", () => {
    it("allows DpnI when respectMethylation=false, excludes linear terminus cuts, and enforces position-specific CpG rules", () => {
      const damPlus = makeConstruct({
        topology: "linear",
        sequence: "AAAAAGATCAAAAAA",
        metadata: { createdAt: "", updatedAt: "", methylation: { dam: true, dcm: true, cpg: false }, tags: [] },
      });
      expect(simulateDigest(damPlus, ["DpnI"], { respectMethylation: false })).toHaveLength(2);

      const termLinear = makeConstruct({
        topology: "linear",
        sequence: "GATCAAAAAAAAAA",
        metadata: { createdAt: "", updatedAt: "", methylation: { dam: false, dcm: false, cpg: false }, tags: [] },
      });
      expect(findRestrictionSites(termLinear, { enzymeNames: ["DpnII"] })).toHaveLength(0);

      const pad = "T".repeat(25);
      const mspHits = findRestrictionSites(
        makeConstruct({
          topology: "linear",
          sequence: `${pad}CACG${pad}`,
          metadata: { createdAt: "", updatedAt: "", methylation: { dam: false, dcm: false, cpg: true }, tags: [] },
        }),
        { enzymeNames: ["MspJI", "SgeI"], includeBlocked: true },
      );
      for (const h of mspHits.filter((x) => x.strand === 1)) {
        expect(h.methylationBlocked).toBe(true);
      }

      const sauHits = findRestrictionSites(
        makeConstruct({
          topology: "linear",
          sequence: `${pad}GATCG${pad}`,
          metadata: { createdAt: "", updatedAt: "", methylation: { dam: false, dcm: false, cpg: true }, tags: [] },
        }),
        { enzymeNames: ["Sau3AI"], includeBlocked: true },
      );
      expect(sauHits[0]?.methylationBlocked).toBe(true);
    });
  });

  // =========================================================================
  // 7. Auto-Annotation & Feature Packs
  // =========================================================================
  describe("7. Auto-Annotation & Feature Packs (protein fallbacks, T7/lacUV5, indels, strands, pack safety)", () => {
    it("recalls NeoR/KanR via protein fallback, preserves T7 promoter over primer, avoids lacUV5 FP, handles indels & FeaturePack", () => {
      expect(PROTEIN_FEATURE_TEMPLATES.some((p) => p.id === "prot-neor-nptii")).toBe(true);
      expect(PROTEIN_FEATURE_TEMPLATES.some((p) => p.id === "prot-tetr")).toBe(true);
      expect(PROTEIN_FEATURE_TEMPLATES.some((p) => p.id === "prot-gst")).toBe(true);

      // T7 promoter not killed by T7 Promoter Primer; WT lac does not falsely call lacUV5
      const t7Seq = "AAAAATAATACGACTCACTATAGGGAAAAA";
      const t7Res = autoAnnotateConstruct(makeConstruct({ topology: "linear", sequence: t7Seq }));
      expect(t7Res.hits.some((h) => h.name === "T7 promoter")).toBe(true);

      const pucRes = autoAnnotateConstruct({ ...PUC19_CONSTRUCT, features: [] });
      expect(pucRes.hits.some((h) => h.name === "lacUV5 promoter")).toBe(false);

      // Banded indel handles 1-bp deletion + 4 SNPs on AmpR (>4 total edits)
      const ampr = COMMON_FEATURES.find((f) => f.id === "ampr")!;
      const pad = "ACGT".repeat(40);
      const arr = ampr.sequence.split("");
      for (const p of [50, 120, 190, 260]) arr[p] = arr[p] === "A" ? "G" : "A";
      const mutSnp = arr.slice(0, 430).join("") + arr.slice(431).join("");
      const indelRes = autoAnnotateConstruct(
        makeConstruct({ topology: "linear", sequence: pad + mutSnp + pad }),
        { featureLibrary: [ampr], enableProteinSearch: false },
      );
      expect(indelRes.hits).toHaveLength(1);

      // parseFeaturePack null-safe + aminoAcidSequence promoted
      const safePack = parseFeaturePack(
        JSON.stringify({ id: "p", name: "P", dnaFeatures: [{ id: "x", name: "X" }] }),
      );
      expect(safePack.dnaFeatures).toHaveLength(0);

      const dualPack = buildFeaturePack({
        id: "p2",
        name: "Dual",
        version: "1.0.0",
        dnaFeatures: [
          {
            id: "d",
            name: "DualTag",
            type: "reporter",
            sequence: "ATGGCTGCTGCTGCTGCTGCTGCTGCTGCT",
            color: "#0f0",
            aminoAcidSequence: "MAAAAAAAAA",
          },
        ],
      });
      const optDna = "CCCC".repeat(20) + "ATGGCAGCAGCAGCAGCAGCAGCAGCAGCA" + "GGGG".repeat(20);
      const dualRes = autoAnnotateConstruct(makeConstruct({ topology: "linear", sequence: optDna }), {
        featureLibrary: [],
        proteinLibrary: [],
        featurePacks: [dualPack],
      });
      expect(dualRes.hits.some((h) => h.name === "DualTag")).toBe(true);
    });
  });

  // =========================================================================
  // 8. Codon, Antibody, AI Composer, Assays & Thermodynamics
  // =========================================================================
  describe("8. Codon, Antibody, AI Composer, Assays & Thermodynamics", () => {
    it("fixes composer N-term tag truncation, circular codon-opt wrap, and sticky-end restriction cloning", () => {
      // N-term 6xHis tag must not truncate eGFP stop/C-terminus
      const plan = composeCloningPlan({
        prompt: "Clone eGFP into pUC19 via Gibson with N-term 6xHis",
        vaultConstructs: [PUC19_CONSTRUCT, PET28A_EGFP_CONSTRUCT],
      });
      expect(plan.proposal).toBeDefined();
      const egfpFeat = plan.proposal!.afterConstruct.features.find((f) =>
        f.name.toLowerCase().includes("egfp"),
      );
      expect(egfpFeat).toBeDefined();
      const egfpSeq = extractFeatureSequence(plan.proposal!.afterConstruct, egfpFeat!);
      expect(egfpSeq.length).toBeGreaterThanOrEqual(717);

      // Circular origin-wrapping CDS codon-opt preserves full length
      const wrapCds: Feature = {
        id: "wrap-cds",
        name: "WrapGene",
        type: "CDS",
        strand: 1,
        color: "#22C55E",
        segments: [{ start: 60, end: 30 }],
      };
      const wrapConstruct = makeConstruct({
        topology: "circular",
        sequence: "GCTGCTGCTGCTGCTGCTGCTGCTGCTTAA" + "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCC" + "ATGGCTGCTGCTGCTGCTGCTGCTGCTGCT",
        features: [wrapCds],
      });
      const intentRes = executeSelectionIntent("Codon optimize WrapGene for human", wrapConstruct, null);
      expect(intentRes.kind).toBe("proposal");
      expect(intentRes.proposal!.afterConstruct.sequence.length).toBe(wrapConstruct.sequence.length);

      // Sticky-end restriction cloning plan succeeds on pUC19 + pET28a-eGFP
      const rePlan = composeCloningPlan({
        prompt: "Clone eGFP into pUC19 via restriction",
        vaultConstructs: [PUC19_CONSTRUCT, PET28A_EGFP_CONSTRUCT],
      });
      expect(rePlan.proposal).toBeDefined();
      expect(rePlan.proposal!.afterConstruct.sequence.length).toBeGreaterThan(PUC19_CONSTRUCT.sequence.length);
    });

    it("fixes kinetic plate-reader growth curves, incomplete/0-conc 4PL curves, and vendor CSV/TSV injection", () => {
      // 2-min kinetic OD600 curve (dt = 1/30 h < 0.1 h)
      const pts = Array.from({ length: 120 }, (_, i) => {
        const t = i / 30; // 0 to 4 hours in 2-min intervals
        const od = 0.05 * Math.exp(0.7 * Math.max(0, t - 0.5));
        return { timeHours: t, od600: Math.min(1.8, od) };
      });
      const gr = analyzeGrowthCurve(pts);
      expect(gr.maxGrowthRatePerHour).toBeGreaterThan(0.5);
      expect(gr.doublingTimeMinutes).toBeGreaterThan(30);
      expect(gr.doublingTimeMinutes).toBeLessThan(90);

      // Incomplete noiseless 4PL with conc=0 vehicle control
      const trueIc50 = 100;
      const drPts = [0, 0.1, 1, 10, 30, 100, 300].map((c) => ({
        concentration: c,
        response: c === 0 ? 100 : 10 + 90 / (1 + Math.pow(c / trueIc50, 1.2)),
      }));
      const fit = fitDoseResponse4PL(drPts);
      expect(fit.rSquared).toBeGreaterThan(0.999);
      expect(fit.ic50).toBeGreaterThan(90);
      expect(fit.ic50).toBeLessThan(110);

      // CSV formula neutralization & TSV delimiter stripping
      const evilOrder = [
        {
          name: "=CMD|' /C calc'!A0\tEVIL\nROW2",
          sequence: "ACGTACGTACGTACGTACGT",
          length: 20,
          tm: 60,
          gcPercent: 50,
          scale: "25nm" as const,
          purification: "STD" as const,
          notes: "+1+1",
        },
      ];
      const idt = exportCommercialVendorOrder(evilOrder, "idt");
      expect(idt.content).toContain("'=CMD");
      const azenta = exportCommercialVendorOrder(evilOrder, "azenta");
      expect(azenta.content.split("\n")).toHaveLength(2);
      expect(azenta.content.split("\n")[1].split("\t")).toHaveLength(4);
      expect(azenta.content).toContain("'=CMD");
    });

    it("fixes antibody CDR/anchor/constant-Cys/FASTA, codon optimizer regex/GC, synthesis-screen, and thermo bugs", () => {
      // Trastuzumab VH with FASTA header + mock CH1 constant domain containing extra Cysteines
      const trastVh =
        ">Trastuzumab_VH_Fab\n" +
        "EVQLVESGGGLVQPGGSLRLSCAASGFNIKDTYIHWVRQAPGKGLEWVARIYPTNGYTRYADSVKGRFTISADTSKNTAYLQMNSLRAEDTAVYYCSRWGGDGFYAMDYWGQGTLVTVSS" +
        "ASTKGPSVFPLAPSSKSTSGGTAALGCLVKDYFPEPVTVSWNSGALTSGVHTFPAVLQSSGLYSLSSVVTVPSSSLGTQTYICNVNHKPSNTKVDKKVEPKSCDKTHT";
      const ab = analyzeAntibody(trastVh);
      expect(ab.isAntibodyLike).toBe(true);
      expect(ab.chainType).toBe("VH");
      expect(ab.regions.find((r) => r.name === "CDR2")?.sequence).toBe("IYPTNGYT");
      expect(ab.liabilities.filter((l) => l.kind === "unpaired_cys")).toHaveLength(0);

      // VL containing WGQG in CDR3 must remain VL (not VHH)
      const vlWgqg =
        "DIQMTQSPSSLSASVGDRVTITCRASQDVNTAVAWYQQKPGKAPKLLIYSASFLYSGVPSRFSGSRSGTDFTLTISSLQPEDFATYYCQQWGQGPPTFGQGTKVEIK";
      expect(analyzeAntibody(vlWgqg).chainType).toBe("VL");

      // Codon optimizer escapes regex metacharacters in avoidMotifs
      expect(() =>
        optimizeCodons("ATGGCTGCTGCTGCTTAA", { organism: "ecoli", avoidMotifs: ["GG[CTC"] }),
      ).not.toThrow();

      // Synthesis screen: 100%-N rejected, 84%-GC window detected, minRepeatLength<=0 clamped, makeSynthesizable eliminates junction BsaI
      expect(screenForSynthesis("N".repeat(200)).tier).toBe("rejected");
      const blindGc = "AT".repeat(6) + "GCGCGCGCGCGCGCGCGCGCATATC".repeat(2) + "AT".repeat(6) + "ATCG".repeat(15);
      expect(screenForSynthesis(blindGc).issues.some((i) => i.kind === "high_gc_window")).toBe(true);
      expect(
        screenForSynthesis("ACGT".repeat(50), { minRepeatLength: 0 }).issues.every(
          (i) => !i.title.startsWith("0 bp"),
        ),
      ).toBe(true);

      const juncC = makeConstruct({
        topology: "linear",
        sequence: "ACGTACGTACGT" + "ATGATTATTATTATTATTGAG" + "ACCACGTACGTACGT",
        features: [{ id: "f1", name: "cds", type: "CDS", strand: 1, color: "#0f0", segments: [{ start: 12, end: 33 }] }],
      });
      const synRes = makeSynthesizable(juncC, { organism: "human", forbiddenEnzymes: ["BsaI"] });
      expect(synRes.proposal.afterConstruct.sequence).not.toContain("GAGACC");

      // Thermodynamics: custom PolymeraseProfile honored in calculatePairTa, explicit salt without polymerase omits Q5 +100mM
      const pSeq = "ATGGTGAGCAAGGGCGAGGA";
      const customProf = {
        id: "basic" as const,
        name: "Custom",
        tmMethod: "santalucia_owczarzy" as const,
        monovalentMolarityMm: 50,
        mg2MolarityMm: 0,
        dntpMolarityMm: 0,
        primerConcentrationNm: 500,
        annealingOffsetC: -5,
        maxAnnealingTempC: 68,
        extensionSecPerKb: 60,
        notes: "",
      };
      const pairCustom = calculatePairTa(pSeq, pSeq, customProf);
      const tmDirect = calculateTm(pSeq, { monovalentMm: 50, mg2Mm: 0, dntpMm: 0, primerConcentrationNm: 500 });
      expect(pairCustom.forwardTm.tm).toBeCloseTo(tmDirect.tm, 2);

      // Flush non-extendable duplex is not flagged critical; short target does not return overlapping F/R primers
      const flush = analyzeHeteroDimer("ACGTACGT", "ACGTACGT");
      expect(flush.involves3PrimeEnd).toBe(false);
      expect(analyzeSelfDimer("TTTTAATTAAAA").severity).not.toBe("critical");
      expect(designPcrPrimers("ATGCGATCGATCGATCGATCGATCG", 0, 25)).toHaveLength(0);
    });
  });
});
