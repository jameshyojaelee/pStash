import { describe, expect, it } from "vitest";
import {
  STARTER_PLASMIDS,
  analyzeAntibody,
  analyzeGrowthCurve,
  analyzeQpcrDdCt,
  auditViralVector,
  createBaseConstruct,
  deconvolveSangerEditing,
  designCas13Guides,
  designCrisprGuides,
  designLampPrimers,
  designPrimeEditing,
  designQpcrAssays,
  diagnoseConstruct,
  fitDoseResponse4PL,
  foldRnaMfe,
  optimizeMrnaIvt,
  parsePlateTable,
  quantifyAmpliconNgs,
  type Ab1TraceData,
  type Construct,
} from "./index";

describe("Wet-Lab Studio Engines — Cas13 RNA, Prime Editing, ICE/TIDE, Amplicon NGS, qPCR/LAMP, RNA Folding, Biologics, Viral QC & Assays", () => {
  const gfp = STARTER_PLASMIDS[0];

  it("Track D: Cas13 designs RfxCas13d (CasRx), LwaCas13a, and PspCas13b guides on .dna CDS and native .rna", () => {
    // 1. Native RNA construct (e.g. mRNA transcript)
    const rnaSeq =
      "AUGGUGAGCAAGGGCGAGGAGCUGUUCACCGGGGUGGUGCCCAUCCUGGUCGAGCUGGACGGCGACGUAAACGGCCACAAGUUCAGCGUGUCCGGCGAGGGCGAGGGCGAUGCCACCUACGGCAAGCUGACCCUGAAGUUCAUCUGCACCACCGGCAAGCUGCCCGUGCCCUGGCCCACCCUCGUGACCACCCUGACCUACGGCGUGCAGUGCUUCAGCCGCUACCCCGACCACAUGAAGCAGCACGACUUCUUC";
    const rnaConstruct = createBaseConstruct({
      name: "EGFP_mRNA",
      sequence: rnaSeq,
      topology: "linear",
      moleculeType: "RNA",
    });

    const casRx = designCas13Guides(rnaConstruct, { casEnzyme: "RfxCas13d", maxGuides: 5 });
    expect(casRx.guides.length).toBe(5);
    expect(casRx.guides[0].spacer.length).toBe(23);
    expect(casRx.guides[0].cas13.fullCrRna).toContain("AACCCCUACCAACUGGUCGGGGUUUGAAAC");
    expect(casRx.guides[0].cas13.pXR003Oligos.forward.startsWith("AAAC")).toBe(true);
    expect(casRx.guides[0].cas13.pLentiRNAGuideOligos.forward.startsWith("AAAC")).toBe(true);
    expect(casRx.guides[0].cas13.pLentiRNAGuideOligos.reverse.startsWith("AAAA")).toBe(true);
    expect(casRx.guides[0].cas13.drIntegrityScore).toBeGreaterThan(0);

    // 2. Unified designCrisprGuides routes Cas13a & Cas13b cleanly on DNA plasmid
    const cas13a = designCrisprGuides(gfp, { casEnzyme: "LwaCas13a", maxGuides: 5 });
    expect(cas13a.guides.length).toBeGreaterThan(0);
    expect(cas13a.guides[0].spacer.length).toBe(28);

    const cas13b = designCrisprGuides(gfp, { casEnzyme: "PspCas13b", maxGuides: 5 });
    expect(cas13b.guides.length).toBeGreaterThan(0);
    expect(cas13b.guides[0].spacer.length).toBe(30);
  });

  it("Track D: Prime Editing designs pegRNA/epegRNA with PBS Tm, RTT, tevopreQ1 motif, PE3 nick & BsaI oligos", () => {
    const pe = designPrimeEditing(gfp, {
      editPosition: 250,
      mode: "substitution",
      refLength: 1,
      newSequence: "G",
      epegMotif: "tevopreQ1",
    });
    expect(pe.designs.length).toBeGreaterThan(0);
    const top = pe.designs[0];
    expect(top.pbsLength).toBeGreaterThanOrEqual(10);
    expect(top.rttLength).toBeGreaterThanOrEqual(8);
    expect(top.fullPegRna).toContain("CGCGGUUCUAUCUAGUUACGCGUUAAACCAACUAGAA");
    expect(top.cloningOligos.spacerForward.startsWith("CACC")).toBe(true);
    expect(top.cloningOligos.extensionForward.startsWith("GTGC")).toBe(true);
  });

  it("Track D: Sanger ICE NNLS deconvolution accurately recovers a synthetic 60% WT + 40% -3bp deletion mixture", () => {
    const seq = gfp.sequence.slice(100, 340);
    const guideSpacer = seq.slice(60, 80); // cut index = 60 + 17 = 77
    const cut = 77;
    const bases = ["A", "C", "G", "T"] as const;

    const makeTrace = (weights: Array<{ shift: number; w: number }>): Ab1TraceData => {
      const traces: Record<"A" | "C" | "G" | "T", number[]> = { A: [], C: [], G: [], T: [] };
      const peaks: number[] = [];
      let called = "";
      for (let i = 0; i < seq.length - 20; i++) {
        peaks.push(i);
        const probs = { A: 0, C: 0, G: 0, T: 0 };
        if (i <= cut + 1) {
          probs[seq[i] as "A" | "C" | "G" | "T"] = 1000;
        } else {
          for (const { shift, w } of weights) {
            const srcIdx = i - shift;
            const ch = seq[srcIdx] as "A" | "C" | "G" | "T";
            if (ch && probs[ch] !== undefined) probs[ch] += 1000 * w;
          }
        }
        for (const ch of bases) traces[ch].push(probs[ch]);
        called += bases.reduce((best, ch) => (probs[ch] > probs[best] ? ch : best), "A");
      }
      return {
        fileName: "synth.ab1",
        sequence: called,
        qualities: new Array(called.length).fill(45),
        peakLocations: peaks,
        traces,
        channelOrder: ["G", "A", "T", "C"],
        trimStart: 0,
        trimEnd: called.length,
        meanQuality: 45,
      };
    };

    const ctrl = makeTrace([{ shift: 0, w: 1 }]);
    const edited = makeTrace([
      { shift: 0, w: 0.6 },
      { shift: -3, w: 0.4 },
    ]);

    const ice = deconvolveSangerEditing(ctrl, edited, { guideSpacer });
    expect(ice.ok).toBe(true);
    expect(ice.rSquared).toBeGreaterThan(0.95);
    expect(ice.editingEfficiencyPct).toBeGreaterThan(35);
    expect(ice.editingEfficiencyPct).toBeLessThan(45);
    expect(ice.contributions.some((c) => c.indelSize === -3 && c.percent > 30)).toBe(true);
  });

  it("Track D: Amplicon NGS quantifier & qPCR/LAMP designers work accurately", () => {
    const ref = gfp.sequence.slice(200, 380);
    const guideSpacer = ref.slice(70, 90);
    const delRead = ref.slice(0, 85) + ref.slice(89); // 4-bp frameshift deletion at cut
    const hdrRead = ref.slice(0, 86) + "TT" + ref.slice(88);

    const ngs = quantifyAmpliconNgs([ref, ref, delRead, hdrRead], {
      referenceAmplicon: ref,
      guideSpacer,
      hdrAmplicon: hdrRead,
    });
    expect(ngs.alignedReads).toBe(4);
    expect(ngs.unmodifiedPct).toBeCloseTo(50, 0);
    expect(ngs.hdrPct).toBeCloseTo(25, 0);
    expect(ngs.nhejPct).toBeCloseTo(25, 0);
    expect(ngs.spacerBaseFrequencies.length).toBe(20);

    const qpcr = designQpcrAssays(gfp, { targetStart: 0, targetEnd: 600 });
    expect(qpcr.length).toBeGreaterThan(0);
    expect(qpcr[0].probe.tm).toBeGreaterThan(qpcr[0].forward.tm);

    const lamp = designLampPrimers(gfp, { targetStart: 0, targetEnd: 600 });
    expect(lamp.length).toBeGreaterThan(0);
    expect(lamp[0].fipSequence.length).toBeGreaterThan(35);
  });

  it("Track E: RNA MFE folding, mRNA uridine depletion, Antibody IMGT CDRs & Viral Vector QC", () => {
    // Classic 8-bp GC hairpin
    const fold = foldRnaMfe("GGGGCCCCAAAAGGGGCCCC");
    expect(fold.mfeKcalMol).toBeLessThan(-5);
    expect(fold.pairs.length).toBeGreaterThanOrEqual(4);

    // mRNA uridine depletion preserves 100% protein identity
    const ivt = optimizeMrnaIvt("ATGTTTTTATTATTGTTTTTAATCTATTAA", { organism: "human" });
    expect(ivt.optimizedUridinePercent).toBeLessThan(ivt.originalUridinePercent);
    expect(ivt.fullIvtTranscript.endsWith("A".repeat(100))).toBe(true);

    // Canonical VH antibody sequence with NG deamidation + N-glycan motif in CDR3
    const vhSeq =
      "EVQLVESGGGLVQPGGSLRLSCAASGFTFSSYAMSWVRQAPGKGLEWVSAISGSGGSTYYADSVKGRFTISRDNSKNTLYLQMNSLRAEDTAVYYCAKDRNGNTSFDYWGQGTLVTVSS";
    const ab = analyzeAntibody(vhSeq);
    expect(ab.isAntibodyLike).toBe(true);
    expect(ab.chainType).toBe("VH");
    expect(ab.regions.find((r) => r.name === "CDR3")?.sequence).toContain("DRNGNTSFDY");
    expect(ab.liabilities.some((l) => l.kind === "deamidation")).toBe(true);
    expect(ab.liabilities.some((l) => l.kind === "n_glycosylation")).toBe(true);

    // AAV over-cap vector (>4.75 kb) triggers viral QC + Bio-Diagnostics
    const overAav: Construct = {
      ...gfp,
      id: "aav-over",
      name: "pAAV_Oversized",
      topology: "linear",
      sequence: "ATGC".repeat(1300), // 5200 bp
      features: [
        { id: "itr5", name: "5' ITR", type: "misc_feature", strand: 1, segments: [{ start: 0, end: 145 }], color: "#F59E0B" },
        { id: "itr3", name: "3' ITR", type: "misc_feature", strand: 1, segments: [{ start: 5000, end: 5145 }], color: "#F59E0B" },
      ],
    };
    const vqc = auditViralVector(overAav);
    expect(vqc.vectorKind).toBe("aav");
    expect(vqc.status).toBe("over_limit");
    const diag = diagnoseConstruct(overAav);
    expect(diag.diagnostics.some((d) => d.code === "AAV_PACKAGING_LIMIT")).toBe(true);
  });

  it("Track F: Plate parser, Livak qPCR ΔΔCt, 4PL IC50 recovery (<3% error), and OD600 doubling time", () => {
    const plate = parsePlateTable("A,0.12,0.24,0.48\nB,0.15,0.30,0.60");
    expect(plate.wells.length).toBe(6);
    expect(plate.wells[0].well).toBe("A01");

    const ddct = analyzeQpcrDdCt([
      { sampleName: "Ctrl", isControl: true, targetCt: [25.0, 25.1, 24.9], referenceCt: [20.0, 20.1, 19.9] },
      { sampleName: "KO_gRNA1", targetCt: [28.0, 28.0, 28.0], referenceCt: [20.0, 20.0, 20.0] },
    ]);
    expect(ddct[0].foldChange).toBeCloseTo(1.0, 2);
    expect(ddct[1].foldChange).toBeCloseTo(0.125, 2); // 2^-3 = 0.125 (8x knockdown)

    // Synthetic 4PL curve with true IC50 = 10 nM, Bottom = 5, Top = 100, Hill = 1.2
    const concs = [0.01, 0.1, 0.5, 2, 5, 10, 25, 100, 500, 2000];
    const pts = concs.map((c) => ({
      concentration: c,
      response: 5 + 95 / (1 + Math.pow(c / 10, 1.2)),
    }));
    const fit = fitDoseResponse4PL(pts);
    expect(fit.rSquared).toBeGreaterThan(0.999);
    expect(Math.abs(fit.ic50 - 10) / 10).toBeLessThan(0.03);

    // Exponential E. coli growth doubling every 0.5 h (30 min)
    const growth = analyzeGrowthCurve([
      { timeHours: 0, od600: 0.05 },
      { timeHours: 1, od600: 0.05 },
      { timeHours: 1.5, od600: 0.1 },
      { timeHours: 2.0, od600: 0.2 },
      { timeHours: 2.5, od600: 0.4 },
      { timeHours: 3.0, od600: 0.8 },
    ]);
    expect(growth.doublingTimeMinutes).toBeCloseTo(30, 0);
  });
});
