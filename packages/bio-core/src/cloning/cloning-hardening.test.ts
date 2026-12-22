import { describe, expect, it } from "vitest";
import { CRISPR_CLONING_VECTORS, reverseComplementOverhang } from "@pstash/bio-data";
import { PET28A_EGFP_CONSTRUCT, PUC19_CONSTRUCT } from "../fixtures/starter-plasmids";
import type { Construct, Feature, Primer } from "../types/construct";
import { findRestrictionSites } from "../enzymes/digest";
import { reverseComplement } from "../sequence/iupac";
import { extractFeatureSequence, translateFeature } from "../sequence/translation";
import { findSilentDomesticationCandidates, optimizeCodons } from "../codon/optimizer";
import { designCas13Guides } from "../crispr/cas13";
import { designCrisprGuides } from "../crispr/designer";
import { scanPrimerBindings } from "../thermodynamics/freezer-scan";
import { computeBasicTm } from "../thermodynamics/tm";
import { GATEWAY_ATT_SITES, simulateGatewayBP, simulateGatewayLR } from "./gateway";
import { cloneGibsonAssembly } from "./gibson";
import { cloneGoldenGate, domesticateSequence, scoreGoldenGateOverhangs } from "./golden-gate";
import { simulateSeamlessHomology } from "./in-fusion";
import { designMutagenesis, simulatePcr } from "./pcr-sdm";
import { cloneRestrictionLigation } from "./restriction-ligation";
import { simulateTopoTaCloning } from "./topo-ta";
import { remapFeaturesFromSpan } from "./utils";

function makeConstruct(
  name: string,
  sequence: string,
  opts?: {
    id?: string;
    topology?: "circular" | "linear";
    features?: Feature[];
    primers?: Primer[];
  },
): Construct {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: "1.0.0",
    id: opts?.id ?? `test-${name}`,
    name,
    topology: opts?.topology ?? "circular",
    moleculeType: "dsDNA",
    sequence: sequence.toUpperCase(),
    features: opts?.features ?? [],
    primers: opts?.primers ?? [],
    history: [],
    alignments: [],
    metadata: {
      createdAt: now,
      updatedAt: now,
      sourceFormat: "pstash",
      methylation: { dam: false, dcm: false, cpg: false },
      tags: [],
    },
  };
}

describe("Hardening Fix 1 — TOPO / TA Cloning (topo-ta.ts)", () => {
  it("produces chemically accurate 5'->3' T-[insert]-A junctions on topo_ta and ta_ligation", () => {
    const vecLeft = "GCTAGCTAGCTAGCATGCATGCAT";
    const vecRight = "CCGGTTAACCGGTTAACCGGTTAA";
    const vector = makeConstruct("pCR21", vecLeft + vecRight, {
      features: [
        {
          id: "feat-lacz",
          name: "lacZ_alpha",
          type: "CDS",
          segments: [{ start: 6, end: vecLeft.length + 12 }],
          strand: 1,
          color: "#3B82F6",
        },
      ],
    });
    const payload = "ATGGTGAGCAAGGGCGAGGAGCTGTTCACC";
    const insert = makeConstruct("GOI", payload, { topology: "linear" });

    for (const mode of ["topo_ta", "ta_ligation"] as const) {
      const fwd = simulateTopoTaCloning({
        mode,
        insert,
        vector,
        insertionSite: vecLeft.length,
        orientation: "forward",
      });
      expect(fwd.construct.sequence).toBe(`${vecLeft}T${payload}A${vecRight}`);
      expect(fwd.junctions[0].junctionSequence).toBe("T");
      expect(fwd.junctions[1].junctionSequence).toBe("A");

      const rev = simulateTopoTaCloning({
        mode,
        insert,
        vector,
        insertionSite: vecLeft.length,
        orientation: "reverse",
      });
      expect(rev.construct.sequence).toBe(
        `${vecLeft}T${reverseComplement(payload, false)}A${vecRight}`,
      );
      expect(rev.junctions[0].junctionSequence).toBe("T");
      expect(rev.junctions[1].junctionSequence).toBe("A");
    }
  });

  it("emits unique feature and primer IDs when splitting spanning vector features", () => {
    const vecSeq = "ATGC".repeat(40);
    const vector = makeConstruct("pTOPO", vecSeq, {
      features: [
        {
          id: "feat-span",
          name: "SpanningLacZ",
          type: "CDS",
          segments: [{ start: 20, end: 120 }],
          strand: 1,
          color: "#3B82F6",
        },
      ],
      primers: [
        {
          id: "p-left",
          name: "M13F",
          sequence: vecSeq.slice(0, 18),
          start: 0,
          end: 18,
          strand: 1,
        },
        {
          id: "p-right",
          name: "M13R",
          sequence: reverseComplement(vecSeq.slice(130, 148), false),
          start: 130,
          end: 148,
          strand: -1,
        },
      ],
    });
    const insert = makeConstruct("Ins", "ATGGCTAGCGCTAGCGCTAGCTAA", { topology: "linear" });

    const res = simulateTopoTaCloning({
      mode: "topo_ta",
      insert,
      vector,
      insertionSite: 60,
    });

    const splitParts = res.construct.features.filter((f) => f.name === "SpanningLacZ");
    expect(splitParts).toHaveLength(2);
    const featIds = res.construct.features.map((f) => f.id);
    expect(new Set(featIds).size).toBe(featIds.length);
    const primerIds = res.construct.primers.map((p) => p.id);
    expect(new Set(primerIds).size).toBe(primerIds.length);
  });
});

describe("Hardening Fix 2 — Gateway Recombination (gateway.ts)", () => {
  const pad = "ACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGT";
  const ccdB =
    "ATGCAGTTTAAGGTTTACACCTATAAAAGAGAGAGCCGTTATCGTCTGTTTGTGGATGTACAGAGTGATATTATTGACACGCCCGGGCGACGGATGGTG";

  it("flips CDS strand & coordinates accurately on inverted entry clones (l2.end < l1.start) in simulateGatewayLR", () => {
    // True forward ORF: ATG GCT GAA GTT AAA TAA (MAEVK*)
    const trueOrf = "ATGGCTGAAGTTAAAGCTTCCGGTGACTAA";
    const revOrf = reverseComplement(trueOrf, false);
    const attL2 = GATEWAY_ATT_SITES.attL2;
    const attL1Rev = reverseComplement(GATEWAY_ATT_SITES.attL1, false);
    const entrySeq = pad + attL2 + revOrf + attL1Rev + pad;
    const cdsStart = pad.length + attL2.length;
    const cdsEnd = cdsStart + revOrf.length;

    const invertedEntry = makeConstruct("pENTR_inv", entrySeq, {
      features: [
        {
          id: "feat-goi",
          name: "GOI",
          type: "CDS",
          segments: [{ start: cdsStart, end: cdsEnd }],
          strand: -1,
          color: "#22C55E",
        },
      ],
    });
    const origProtein = translateFeature(invertedEntry, invertedEntry.features[0]);
    expect(origProtein).toBe("MAEVKASGD*");

    const dest = makeConstruct(
      "pDEST",
      pad + GATEWAY_ATT_SITES.attR1 + ccdB + GATEWAY_ATT_SITES.attR2 + pad,
    );

    const lr = simulateGatewayLR({
      entryClones: [invertedEntry],
      destinationVector: dest,
    });

    const remappedGoi = lr.construct.features.find((f) => f.name === "GOI");
    expect(remappedGoi).toBeDefined();
    expect(remappedGoi!.strand).toBe(1);
    expect(extractFeatureSequence(lr.construct, remappedGoi!)).toBe(trueOrf);
    expect(translateFeature(lr.construct, remappedGoi!)).toBe(origProtein);
  });

  it("validates attB1 fusion frame from index 0: flags attB1+'GA'+ORF stop and passes 2-bp-padded attB1+'TC'+ORF", () => {
    const dest = makeConstruct(
      "pDEST17",
      pad + GATEWAY_ATT_SITES.attR1 + ccdB + GATEWAY_ATT_SITES.attR2 + pad,
    );
    const orf = "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAG";
    const attL1 = GATEWAY_ATT_SITES.attL1;
    const attL2Rev = reverseComplement(GATEWAY_ATT_SITES.attL2, false);

    // Official 2-bp-padded N-terminal fusion clone (25 bp attB1 + "TC" + ORF = 27 + 3k bp; T+TC = Phe)
    const inFrameEntry = makeConstruct("pENTR_TC", pad + attL1 + "TC" + orf + attL2Rev + pad);
    const okRes = simulateGatewayLR({
      entryClones: [inFrameEntry],
      destinationVector: dest,
    });
    expect(okRes.inFrameAcrossScars).toBe(true);
    expect(okRes.warnings.some((w) => w.includes("in-frame stop codon"))).toBe(false);

    // Premature stop codon across attB1 junction (25 bp attB1 ends in 'T' + "GA" = TGA stop!)
    const stopEntry = makeConstruct("pENTR_GA", pad + attL1 + "GA" + orf + attL2Rev + pad);
    const stopRes = simulateGatewayLR({
      entryClones: [stopEntry],
      destinationVector: dest,
    });
    expect(stopRes.inFrameAcrossScars).toBe(false);
    expect(stopRes.warnings.some((w) => w.includes("in-frame stop codon"))).toBe(true);
  });

  it("shifts insert features by +6 in simulateGatewayBP whenever GCCACC Kozak is prepended (even if attB1 alone existed)", () => {
    const donor = makeConstruct(
      "pDONR221",
      pad + GATEWAY_ATT_SITES.attP1 + ccdB + GATEWAY_ATT_SITES.attP2 + pad,
    );
    // Insert contains an attB1 motif but NO attB2 -> else branch runs and prepends GCCACC
    const cds = "ATGGCTGAAGTTAAAGCTTCCGGTGACTAA";
    const insSeq = GATEWAY_ATT_SITES.attB1 + cds;
    const insert = makeConstruct("PartialB1Insert", insSeq, {
      topology: "linear",
      features: [
        {
          id: "feat-cds",
          name: "MyCDS",
          type: "CDS",
          segments: [{ start: GATEWAY_ATT_SITES.attB1.length, end: insSeq.length }],
          strand: 1,
          color: "#22C55E",
        },
      ],
    });

    const bp = simulateGatewayBP({
      insert,
      donorVector: donor,
      addKozak: true,
    });

    const remapped = bp.construct.features.find((f) => f.name === "MyCDS");
    expect(remapped).toBeDefined();
    expect(extractFeatureSequence(bp.construct, remapped!)).toBe(cds);
  });

  it("remaps destination vector primers downstream of attR2 and avoids duplicate IDs on split spanning features", () => {
    const before = "GCTAGCTAGCTAGCATGCATGCATGCTAGCTAGCTAGCATGCATGCAT";
    const after = "CCGGAATTCCGGTTAACCGGTTAACCGGTTAACCGGTTAACCGGTTAA";
    const destSeq = before + GATEWAY_ATT_SITES.attR1 + ccdB + GATEWAY_ATT_SITES.attR2 + after;
    const afterStart = destSeq.length - after.length;

    const dest = makeConstruct("pDEST_primers", destSeq, {
      features: [
        {
          id: "feat-cassette",
          name: "ExpressionCassette",
          type: "misc_feature",
          segments: [{ start: 10, end: destSeq.length - 10 }],
          strand: 1,
          color: "#8B5CF6",
        },
      ],
      primers: [
        {
          id: "p-up",
          name: "T7_F",
          sequence: before.slice(0, 20),
          start: 0,
          end: 20,
          strand: 1,
        },
        {
          id: "p-down",
          name: "T7_Term_R",
          sequence: reverseComplement(after.slice(10, 30), false),
          start: afterStart + 10,
          end: afterStart + 30,
          strand: -1,
        },
      ],
    });

    const entry = makeConstruct(
      "pENTR",
      pad +
        GATEWAY_ATT_SITES.attL1 +
        "TCATGGCTGAAGTTAAAGCTTCCGGTGACTAA" +
        reverseComplement(GATEWAY_ATT_SITES.attL2, false) +
        pad,
    );

    const lr = simulateGatewayLR({
      entryClones: [entry],
      destinationVector: dest,
    });

    expect(lr.primers.some((p) => p.name === "T7_F")).toBe(true);
    const downPrimer = lr.primers.find((p) => p.name === "T7_Term_R");
    expect(downPrimer).toBeDefined();
    expect(
      reverseComplement(
        lr.construct.sequence.slice(downPrimer!.start, downPrimer!.end),
        false,
      ),
    ).toBe(downPrimer!.sequence);

    const featIds = lr.construct.features.map((f) => f.id);
    expect(new Set(featIds).size).toBe(featIds.length);
  });
});

describe("Hardening Fix 3 — Restriction Ligation uncut circular insert rejection (restriction-ligation.ts)", () => {
  it("rejects an uncut circular insert instead of silently ligating it into a blunt-cut vector", () => {
    // Blunt-cut vector with single EcoRV site (GATATC)
    const vecSeq = "GCTAGCTAGCTAGCATGCATGATATCGCATGCATGCATGCTAGCTAGC";
    const vector = makeConstruct("pBluntVec", vecSeq, { topology: "circular" });
    // Circular insert with NO EcoRV site
    const uncutCircularInsert = makeConstruct(
      "pUncutDonor",
      "ATGGCTAGCAAAGGAGAAGAACTTTTCACTGGAGTTGTCCCAATTCTTGTTGAATTATAA",
      { topology: "circular" },
    );

    expect(() =>
      cloneRestrictionLigation({
        vector,
        inserts: [{ construct: uncutCircularInsert }],
        vectorEnzymes: ["EcoRV"],
      }),
    ).toThrow(/not cut|linearization/i);

    // Linear blunt insert without EcoRV should still ligate into the blunt vector cleanly
    const linearBluntInsert = makeConstruct(
      "LinearPcrInsert",
      "ATGGCTAGCAAAGGAGAAGAACTTTTCACTGGAGTTGTCCCAATTCTTGTTGAATTATAA",
      { topology: "linear" },
    );
    const ok = cloneRestrictionLigation({
      vector,
      inserts: [{ construct: linearBluntInsert }],
      vectorEnzymes: ["EcoRV"],
    });
    expect(ok.construct.sequence.length).toBe(
      vecSeq.length + linearBluntInsert.sequence.length,
    );
  });
});

describe("Hardening Fix 4 — PCR Simulation & SDM (pcr-sdm.ts)", () => {
  it("rejects overlapping diverging primers on linear templates and amplifies full plasmid+overlap on circular templates", () => {
    const seq = PUC19_CONSTRUCT.sequence.slice(0, 1200);
    // Overlapping diverging pair: fwd [105..125), rev [100..120) -> 15 bp overlap
    const fwdPrimer = seq.slice(105, 125);
    const revPrimer = reverseComplement(seq.slice(100, 120), false);

    const linearTpl = makeConstruct("LinTpl", seq, { topology: "linear" });
    expect(() => simulatePcr(linearTpl, fwdPrimer, revPrimer)).toThrow(/diverging/i);

    const circTpl = makeConstruct("CircTpl", seq, { topology: "circular" });
    const circRes = simulatePcr(circTpl, fwdPrimer, revPrimer);
    // Full circular plasmid (1200) + 15 bp overlap = 1215 bp (NOT a 15 bp stub!)
    expect(circRes.ampliconLength).toBe(seq.length + 15);
    expect(circRes.construct.sequence.startsWith(fwdPrimer)).toBe(true);
    expect(circRes.construct.sequence.endsWith(reverseComplement(revPrimer, false))).toBe(true);
  });

  it("auto-pairs reverseComplement: true primers from cloneGibsonAssembly and cloneGoldenGate in simulatePcr", () => {
    const egfpFeat = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "eGFP")!;
    const { start, end } = egfpFeat.segments[0];
    const backbone = makeConstruct("BB", PUC19_CONSTRUCT.sequence.slice(700, 1200), {
      topology: "linear",
    });

    // 1. Gibson with reverseComplement: true
    const gib = cloneGibsonAssembly({
      parts: [
        { construct: backbone, label: "BB" },
        {
          construct: PET28A_EGFP_CONSTRUCT,
          start,
          end,
          reverseComplement: true,
          label: "eGFP_RC",
        },
      ],
    });
    const gibF = gib.primers.find((p) => p.name === "eGFP_RC_Gib_F")!;
    const gibR = gib.primers.find((p) => p.name === "eGFP_RC_Gib_R")!;
    const gibPcr = simulatePcr(PET28A_EGFP_CONSTRUCT, gibF.sequence, gibR.sequence);
    const expectedCoreRc = reverseComplement(
      PET28A_EGFP_CONSTRUCT.sequence.slice(start, end),
      false,
    );
    expect(gibPcr.construct.sequence).toContain(expectedCoreRc);
    expect(gibPcr.construct.sequence.startsWith(gibF.sequence)).toBe(true);
    expect(
      gibPcr.construct.sequence.endsWith(reverseComplement(gibR.sequence, false)),
    ).toBe(true);
    const ampEgfp = gibPcr.construct.features.find((f) => f.name === "eGFP");
    expect(ampEgfp).toBeDefined();
    expect(translateFeature(gibPcr.construct, ampEgfp!)).toBe(
      translateFeature(PET28A_EGFP_CONSTRUCT, egfpFeat),
    );

    // 2. Golden Gate with reverseComplement: true
    const gg = cloneGoldenGate({
      backbone: { construct: backbone, label: "BB" },
      inserts: [
        {
          construct: PET28A_EGFP_CONSTRUCT,
          start,
          end,
          reverseComplement: true,
          label: "eGFP_GG_RC",
        },
      ],
      enzyme: "BsaI",
      autoDomesticate: false,
    });
    const ggF = gg.primers.find((p) => p.name.includes("eGFP_GG_RC") && p.strand === 1)!;
    const ggR = gg.primers.find((p) => p.name.includes("eGFP_GG_RC") && p.strand === -1)!;
    const ggPcr = simulatePcr(PET28A_EGFP_CONSTRUCT, ggF.sequence, ggR.sequence);
    expect(ggPcr.construct.sequence).toContain(expectedCoreRc);
    expect(ggPcr.construct.sequence.startsWith(ggF.sequence)).toBe(true);
    expect(ggPcr.construct.sequence.endsWith(reverseComplement(ggR.sequence, false))).toBe(true);
  });

  it("prefers full-length mismatch binding over truncated exact suffix + fake 5' tail", () => {
    const tplSeq = PET28A_EGFP_CONSTRUCT.sequence.slice(5100, 5600);
    const tpl = makeConstruct("EgfpRegion", tplSeq, { topology: "linear" });

    // 28-bp primer with 1 internal mismatch at index 8 (leaving 19-bp exact 3' suffix)
    const orig28 = tplSeq.slice(30, 58);
    const mutatedBase = orig28[8] === "A" ? "G" : "A";
    const fwdWithInternalMm = orig28.slice(0, 8) + mutatedBase + orig28.slice(9);
    const revExact = reverseComplement(tplSeq.slice(300, 322), false);

    const pcr = simulatePcr(tpl, fwdWithInternalMm, revExact);
    expect(pcr.forwardBinding.annealingSequence).toBe(fwdWithInternalMm);
    expect(pcr.forwardBinding.tailSequence).toBe("");
    expect(pcr.forwardBinding.mismatches).toBe(1);
    expect(pcr.forwardBinding.start).toBe(30);
    expect(pcr.ampliconLength).toBe(322 - 30);

    // Real 10-bp non-homologous 5' tail + 22-bp exact match must STILL keep its 10-bp tail
    const realTail = "TTACGAATTC";
    const fwdWithRealTail = realTail + tplSeq.slice(30, 52);
    const pcrTail = simulatePcr(tpl, fwdWithRealTail, revExact);
    expect(pcrTail.forwardBinding.tailSequence).toBe(realTail);
    expect(pcrTail.forwardBinding.annealingSequence).toBe(tplSeq.slice(30, 52));
    expect(pcrTail.forwardBinding.mismatches).toBe(0);
  });

  it("prefers coding features (CDS/reporter/resistance) over same-named promoter in designMutagenesis", () => {
    const egfpFeat = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "eGFP")!;
    const shadowedConstruct: Construct = {
      ...PET28A_EGFP_CONSTRUCT,
      features: [
        {
          id: "feat-egfp-prom",
          name: "eGFP",
          type: "promoter",
          segments: [{ start: 100, end: 140 }],
          strand: 1,
          color: "#F59E0B",
        },
        ...PET28A_EGFP_CONSTRUCT.features,
      ],
    };

    const sdm = designMutagenesis(shadowedConstruct, {
      mode: "codon_change",
      cdsFeatureName: "eGFP",
      aaMutation: "Y66H",
    });
    expect(sdm.codonChange?.refAa).toBe("Y");
    expect(sdm.codonChange?.altAa).toBe("H");
    const origProt = translateFeature(PET28A_EGFP_CONSTRUCT, egfpFeat);
    const mutProt = translateFeature(
      sdm.construct,
      sdm.construct.features.find((f) => f.id === egfpFeat.id)!,
    );
    expect(mutProt.length).toBe(origProt.length);
    expect(mutProt).not.toBe(origProt);
  });
});

describe("Hardening Fix 5 — Codon Optimizer & Silent Domestication (codon/optimizer.ts)", () => {
  it("domesticates tandem/adjacent BsaI sites (GGTCTCGGTCTC) silently without rejecting site 1 due to site 2", () => {
    // ATG | AAA | GGT CTC | GGT CTC | GAA | TAA -> tandem BsaI sites at [6..12) and [12..18)
    const tandemCds = "ATGAAAGGTCTCGGTCTCGAATAA";
    const cands = findSilentDomesticationCandidates(
      tandemCds,
      6,
      12,
      ["GGTCTC"],
      "ecoli",
    );
    expect(cands.length).toBeGreaterThan(0);
    // Site 1 [6..12) must be destroyed, and no NEW site introduced
    expect(cands[0].mutatedSequence.slice(6, 12)).not.toBe("GGTCTC");

    // Full construct domestication should eliminate BOTH tandem sites with 100% protein identity
    const construct = makeConstruct("TandemBsaI", tandemCds, {
      topology: "linear",
      features: [
        {
          id: "f-tandem",
          name: "TandemCDS",
          type: "CDS",
          segments: [{ start: 0, end: tandemCds.length }],
          strand: 1,
          color: "#22C55E",
        },
      ],
    });
    const dom = domesticateSequence(construct, { enzyme: "BsaI", organism: "ecoli" });
    expect(dom.remainingSites).toBe(0);
    expect(dom.sitesRemoved).toBe(2);
    expect(dom.proteinIdentityVerified).toBe(true);
    expect(
      translateFeature(dom.domesticatedConstruct, dom.domesticatedConstruct.features[0]),
    ).toBe(translateFeature(construct, construct.features[0]));
  });

  it("honors non-standard translationTable (Vertebrate Mitochondrial Table 2: TGA=W, ATA=M, AGA/AGG=*)", () => {
    // Table 2 CDS: ATG(M) TGA(W) ATA(M) CGT(R) CGC(R) GGT(G) CTC(L) CCT(P) AGA(*)
    const mitoCds = "ATGTGATGAATA" + "CGTCGCGGTCTCCCTGCT" + "AGA";
    const mitoConstruct = makeConstruct("MitoGene", "AAAA" + mitoCds + "TTTT", {
      topology: "linear",
      features: [
        {
          id: "f-mito",
          name: "MT_ND1",
          type: "CDS",
          segments: [{ start: 4, end: 4 + mitoCds.length }],
          strand: 1,
          color: "#22C55E",
          translationTable: 2,
        },
      ],
    });
    const origProtein = translateFeature(mitoConstruct, mitoConstruct.features[0]);
    expect(origProtein).toBe("MWWMRRGLPA*");

    const opt = optimizeCodons(mitoConstruct, {
      organism: "human",
      featureName: "MT_ND1",
      avoidEnzymes: ["BsaI"],
      seed: 42,
    });

    expect(opt.proteinIdentityVerified).toBe(true);
    expect(opt.proteinSequence).toBe(origProtein);
    expect(opt.remainingForbiddenSites).toHaveLength(0);
    expect(opt.updatedConstruct).toBeDefined();
    expect(
      translateFeature(opt.updatedConstruct!, mitoConstruct.features[0]),
    ).toBe(origProtein);
    // Must NEVER emit AGA/AGG for internal Arg codons (positions 4..5) in Table 2!
    const internalCodons = opt.optimizedSequence.slice(0, -3).match(/.{3}/g) ?? [];
    expect(internalCodons).not.toContain("AGA");
    expect(internalCodons).not.toContain("AGG");
  });

  it("respects explicit cdsStrand and featureName with overlapping opposite-strand CDS features", () => {
    const revCoding = "ATGGCTGAACGTGGTCTCGACTTCAAACTGACCGTTTAA";
    const genomicSpan = reverseComplement(revCoding, false);
    const fullSeq = "CCCCCCCCCC" + genomicSpan + "GGGGGGGGGG";
    const start = 10;
    const end = 10 + genomicSpan.length;

    const fwdFeat: Feature = {
      id: "f-fwd",
      name: "FwdSense",
      type: "CDS",
      segments: [{ start, end }],
      strand: 1,
      color: "#3B82F6",
    };
    const revFeat: Feature = {
      id: "f-rev",
      name: "RevAntisense",
      type: "CDS",
      segments: [{ start, end }],
      strand: -1,
      color: "#EF4444",
    };
    const dualConstruct = makeConstruct("DualStrand", fullSeq, {
      topology: "linear",
      features: [fwdFeat, revFeat],
    });
    const expectedRevProt = translateFeature(dualConstruct, revFeat);

    // 1. Explicit cdsStrand: -1 with explicit range
    const byStrand = optimizeCodons(dualConstruct, {
      organism: "ecoli",
      cdsStart: start,
      cdsEnd: end,
      cdsStrand: -1,
      avoidEnzymes: ["BsaI"],
      seed: 7,
    });
    expect(byStrand.proteinIdentityVerified).toBe(true);
    expect(byStrand.remainingForbiddenSites).toHaveLength(0);
    expect(translateFeature(byStrand.updatedConstruct!, revFeat)).toBe(expectedRevProt);

    // 2. Explicit featureName: "RevAntisense"
    const byName = optimizeCodons(dualConstruct, {
      organism: "ecoli",
      featureName: "RevAntisense",
      avoidEnzymes: ["BsaI"],
      seed: 7,
    });
    expect(byName.proteinIdentityVerified).toBe(true);
    expect(byName.remainingForbiddenSites).toHaveLength(0);
    expect(translateFeature(byName.updatedConstruct!, revFeat)).toBe(expectedRevProt);
  });

  it("scales maxRepairRounds dynamically (>80 sites), checks multi-exon intron flanks, and throws RangeError on inverted linear ranges", () => {
    // 1. >80 forbidden BsaI sites in one CDS (90 copies of GGTCTC = Gly-Leu)
    const manySitesCds = "ATG" + "GGTCTC".repeat(90) + "TAA";
    const manyRes = optimizeCodons(manySitesCds, {
      organism: "ecoli",
      avoidEnzymes: ["BsaI"],
      seed: 123,
    });
    expect(manyRes.proteinIdentityVerified).toBe(true);
    expect(manyRes.remainingForbiddenSites).toHaveLength(0);
    expect(manyRes.optimizedSequence).not.toContain("GGTCTC");

    // 2. Multi-exon CDS where exon 1 ends in 'G' (codon GGG) and intron starts with 'GTCTC' -> genomic BsaI site GGTCTC!
    const exon1 = "ATGGCTGAACGTAAAGGG"; // 18 bp, ends in GGG (Gly)
    const intron = "GTCTCAAAAAAAAAAAAAAAAAAAA"; // starts with GTCTC -> exon1[-1]+intron[0..5] = GGTCTC!
    const exon2 = "CTGGACTTCAAACTGACCGTTTAA"; // 24 bp
    const multiSeq = "AAAA" + exon1 + intron + exon2 + "TTTT";
    const ex1Start = 4;
    const ex1End = ex1Start + exon1.length;
    const ex2Start = ex1End + intron.length;
    const ex2End = ex2Start + exon2.length;

    const multiFeat: Feature = {
      id: "f-multi",
      name: "SplicedGene",
      type: "CDS",
      segments: [
        { start: ex1Start, end: ex1End },
        { start: ex2Start, end: ex2End },
      ],
      strand: 1,
      color: "#22C55E",
    };
    const multiConstruct = makeConstruct("MultiExon", multiSeq, {
      topology: "linear",
      features: [multiFeat],
    });
    expect(findRestrictionSites(multiConstruct, { enzymeNames: ["BsaI"] })).toHaveLength(1);

    const multiOpt = optimizeCodons(multiConstruct, {
      organism: "ecoli",
      featureName: "SplicedGene",
      avoidEnzymes: ["BsaI"],
      seed: 55,
    });
    expect(multiOpt.proteinIdentityVerified).toBe(true);
    expect(multiOpt.remainingForbiddenSites).toHaveLength(0);
    expect(
      findRestrictionSites(multiOpt.updatedConstruct!, { enzymeNames: ["BsaI"] }),
    ).toHaveLength(0);
    expect(translateFeature(multiOpt.updatedConstruct!, multiFeat)).toBe(
      translateFeature(multiConstruct, multiFeat),
    );

    // 3. Inverted linear range throws RangeError
    expect(() =>
      optimizeCodons(multiConstruct, {
        organism: "ecoli",
        cdsStart: 40,
        cdsEnd: 10,
      }),
    ).toThrow(RangeError);
  });
});

describe("Hardening Fix 6 — Seamless Homology (in-fusion.ts, gibson.ts) & Golden Gate 3-bp (golden-gate.ts)", () => {
  it("tunes CPEC overlaps toward 62°C (unclamped up to 68°C) and respects explicit overlapLength", () => {
    const p1 = { construct: PUC19_CONSTRUCT, start: 0, end: 1200, label: "Part1" };
    const p2 = { construct: PUC19_CONSTRUCT, start: 1200, end: 2200, label: "Part2" };

    const cpec = simulateSeamlessHomology({
      method: "cpec",
      parts: [p1, p2],
    });
    // CPEC targets 62°C -> overlaps should tune dynamically (not clamped at 60°C or locked at 22 bp)
    for (const j of cpec.junctions) {
      expect(j.metricValue).toBeGreaterThan(60);
      expect(j.metricValue).toBeLessThanOrEqual(66);
    }

    const explicitInf = simulateSeamlessHomology({
      method: "in_fusion",
      parts: [p1, p2],
      overlapLength: 16,
    });
    for (const j of explicitInf.junctions) {
      expect(j.junctionSequence.length).toBe(16);
    }

    // Gibson targetOverlapTm supports up to 68°C
    const highTmGib = cloneGibsonAssembly({
      parts: [p1, p2],
      targetOverlapTm: 66,
    });
    expect(highTmGib.junctions.every((j) => (j.metricValue ?? 0) > 61)).toBe(true);
  });

  it("never suggests reverse-complement colliding 3-bp overhangs in scoreGoldenGateOverhangs('SapI', ...)", () => {
    // Provide multiple weak/duplicate 3-bp overhangs so multiple substitutions are recommended
    const report = scoreGoldenGateOverhangs("SapI", [
      "AAA",
      "AAA",
      "TTT",
      "CCC",
      "GGG",
    ]);
    expect(report.recommendedSubstitutions.length).toBeGreaterThanOrEqual(2);
    const suggested = report.recommendedSubstitutions.map((s) => s.suggestedOverhang);
    const seen = new Set<string>();
    for (const oh of suggested) {
      expect(seen.has(oh)).toBe(false);
      expect(seen.has(reverseComplementOverhang(oh))).toBe(false);
      seen.add(oh);
    }
  });
});

describe("Hardening Fix 7 — Freezer Scan & IUPAC Basic Tm (freezer-scan.ts, tm.ts)", () => {
  it("honors minAnnealLength < 15 in scanPrimerBindings even with stale oligo.tailLength", () => {
    const templateSeq = PUC19_CONSTRUCT.sequence.slice(0, 600);
    const tpl = makeConstruct("ScanTpl", templateSeq, { topology: "linear" });
    // 12-bp annealing region + 14-bp strictly non-matching 5' tail, with stale tailLength: 2
    const anneal12 = templateSeq.slice(100, 112);
    const nonMatchingEdge = templateSeq[99] === "T" ? "C" : "T";
    const tail14 = "AAAAAAAAAAAAA" + nonMatchingEdge;
    const tailedShortPrimer: Primer = {
      id: "oligo-short12",
      name: "Short12_Tailed",
      sequence: tail14 + anneal12,
      start: 0,
      end: 26,
      strand: 1,
      tailLength: 2, // stale metadata that previously inflated seedLen to 18!
    };

    const res = scanPrimerBindings(tpl, [tailedShortPrimer], {
      minAnnealLength: 12,
      maxMismatches: 0,
    });
    expect(res.hits.length).toBeGreaterThanOrEqual(1);
    const hit = res.hits.find((h) => h.start === 100 && h.strand === 1);
    expect(hit).toBeDefined();
    expect(hit!.annealingSequence).toBe(anneal12);
    expect(hit!.tailLength).toBe(14);
  });

  it("weights IUPAC S (100% GC), W (0% GC), B/V (2/3 GC), D/H (1/3 GC) accurately in computeBasicTm", () => {
    // < 14 nt (Wallace rule: 2*AT + 4*GC)
    expect(computeBasicTm("SSSSSSSSSS")).toBe(40); // 10 * 4
    expect(computeBasicTm("WWWWWWWWWW")).toBe(20); // 10 * 2
    expect(computeBasicTm("BBBBBB")).toBe(20); // 6 * (4*(2/3) + 2*(1/3)) = 20
    expect(computeBasicTm("VVVVVV")).toBe(20);
    expect(computeBasicTm("DDDDDD")).toBe(16); // 6 * (4*(1/3) + 2*(2/3)) = 16
    expect(computeBasicTm("HHHHHH")).toBe(16);

    // >= 14 nt (Marmur-Doty: 64.9 + 41*(GC - 16.4)/N)
    expect(computeBasicTm("S".repeat(20))).toBe(computeBasicTm("GC".repeat(10)));
    expect(computeBasicTm("W".repeat(20))).toBe(computeBasicTm("AT".repeat(10)));
    expect(computeBasicTm("B".repeat(18))).toBeGreaterThan(computeBasicTm("D".repeat(18)));
  });
});

describe("Hardening Fix 8 — CRISPR Vectors & Cas13 Edge Cases (crispr-models.ts, designer.ts, cas13.ts)", () => {
  it("registers pY010_BsmBI and pX601_BsaI in CRISPR_CLONING_VECTORS and emits authentic cloning oligos", () => {
    expect(CRISPR_CLONING_VECTORS.pY010_BsmBI).toBeDefined();
    expect(CRISPR_CLONING_VECTORS.pX601_BsaI).toBeDefined();

    const cas12a = designCrisprGuides(PET28A_EGFP_CONSTRUCT, {
      casEnzyme: "Cas12a",
      targetFeatureName: "eGFP",
      cloningVector: "pY010_BsmBI",
      maxGuides: 5,
    });
    expect(cas12a.guides.length).toBeGreaterThan(0);
    for (const g of cas12a.guides) {
      expect(g.cloningOligos?.vector).toBe("pY010_BsmBI");
      expect(g.cloningOligos?.forward.startsWith("AGAT")).toBe(true);
      expect(g.cloningOligos?.reverse.startsWith("AAAA")).toBe(true);
    }

    const saCas9 = designCrisprGuides(PET28A_EGFP_CONSTRUCT, {
      casEnzyme: "SaCas9",
      targetFeatureName: "eGFP",
      cloningVector: "pX601_BsaI",
      maxGuides: 5,
    });
    expect(saCas9.guides.length).toBeGreaterThan(0);
    for (const g of saCas9.guides) {
      expect(g.cloningOligos?.vector).toBe("pX601_BsaI");
      expect(g.cloningOligos?.forward.startsWith("CACC")).toBe(true);
      expect(g.cloningOligos?.reverse.startsWith("AAAC")).toBe(true);
    }
  });

  it("returns empty guides + warning for missing targetFeatureName and handles circular wrap [targetStart > targetEnd] in Cas13", () => {
    const missing = designCrisprGuides(PET28A_EGFP_CONSTRUCT, {
      casEnzyme: "RfxCas13d",
      targetFeatureName: "NonExistentGeneXYZ",
    });
    expect(missing.guides).toHaveLength(0);
    expect(missing.totalCandidatesScanned).toBe(0);
    expect(missing.warnings.some((w) => w.includes("NonExistentGeneXYZ"))).toBe(true);

    // Circular wrap [targetStart > targetEnd] across origin of pUC19
    const n = PUC19_CONSTRUCT.sequence.length;
    const wrapRes = designCas13Guides(PUC19_CONSTRUCT, {
      casEnzyme: "RfxCas13d",
      targetStart: n - 40,
      targetEnd: 40,
      maxGuides: 10,
    });
    expect(wrapRes.guides.length).toBeGreaterThan(0);
    expect(wrapRes.targetStart).toBe(n - 40);
    expect(wrapRes.targetEnd).toBe(40);
    // At least one guide must actually span across the circular origin (start >= n - 40 && end <= 40)
    expect(wrapRes.guides.some((g) => g.start >= n - 40 && g.end <= 40)).toBe(true);
  });
});

describe("Phase A Fix H3.1 — Origin-wrapping feature segment order (cloning/utils.ts)", () => {
  it("preserves 5'->3' biological segment order for origin-wrapping CDS across remapFeaturesFromSpan, Golden Gate, and Gibson", () => {
    // 36-bp CDS translating to MASEFLKPLAS* split equally across circular origin: 18 bp tail [258..276) + 18 bp head [0..18)
    const cdsTail = "ATGGCTAGCGAATTTCTG"; // MASEFL
    const cdsHead = "AAACCTCTGGCCTCCTAA"; // KPLAS*
    const seqLen = 276;
    const mid = "CGATCGATCGATCGATCGAT".repeat(12); // 240 bp
    const parentSeq = cdsHead + mid + cdsTail;
    expect(parentSeq.length).toBe(seqLen);

    const wrapFeat: Feature = {
      id: "f-wrap-cds",
      name: "WrapCDS",
      type: "CDS",
      segments: [{ start: 258, end: 18 }],
      strand: 1,
      color: "#10B981",
    };
    const parent = makeConstruct("pWrapParent", parentSeq, {
      topology: "circular",
      features: [wrapFeat],
    });
    expect(translateFeature(parent, wrapFeat)).toBe("MASEFLKPLAS*");

    // 1. Direct full-span projection preserves [258..276] before [0..18] (never sorts [0..18] ahead!)
    const linProjected = remapFeaturesFromSpan(parent, 0, seqLen, seqLen, false, false, 0);
    expect(linProjected).toHaveLength(1);
    expect(linProjected[0].segments).toEqual([
      { start: 258, end: 276 },
      { start: 0, end: 18 },
    ]);
    const linChild = makeConstruct("LinChild", parentSeq, {
      topology: "linear",
      features: linProjected,
    });
    expect(translateFeature(linChild, linProjected[0])).toBe("MASEFLKPLAS*");

    // 2. When isCircular=true on standalone construct, [258..276] + [0..18] re-wraps cleanly into [{ start: 258, end: 18 }]
    const circProjected = remapFeaturesFromSpan(
      parent,
      0,
      seqLen,
      seqLen,
      false,
      false,
      0,
      "",
      undefined,
      true,
    );
    expect(circProjected[0].segments).toEqual([{ start: 258, end: 18 }]);
    expect(
      translateFeature(
        makeConstruct("CircChild", parentSeq, { topology: "circular", features: circProjected }),
        circProjected[0],
      ),
    ).toBe("MASEFLKPLAS*");

    // 3. Reversed full-span projection flips strand to -1 while keeping 5'->3' translation intact
    const revProjected = remapFeaturesFromSpan(parent, 0, seqLen, seqLen, false, true, 0);
    const revChild = makeConstruct("RevChild", reverseComplement(parentSeq, false), {
      topology: "linear",
      features: revProjected,
    });
    expect(revProjected[0].strand).toBe(-1);
    expect(translateFeature(revChild, revProjected[0])).toBe("MASEFLKPLAS*");

    // 4. Wrapping span [200..100) un-wrapping WrapCDS merges [58..76] + [76..94] -> [{ start: 58, end: 94 }]
    const wrapSpanSeq = parentSeq.slice(200) + parentSeq.slice(0, 100);
    const unwrappedFwd = remapFeaturesFromSpan(parent, 200, 100, 176, true, false, 0);
    expect(unwrappedFwd[0].segments).toEqual([{ start: 58, end: 94 }]);
    expect(
      translateFeature(
        makeConstruct("UnwrapFwd", wrapSpanSeq, { topology: "linear", features: unwrappedFwd }),
        unwrappedFwd[0],
      ),
    ).toBe("MASEFLKPLAS*");

    const unwrappedRev = remapFeaturesFromSpan(parent, 200, 100, 176, true, true, 0);
    expect(unwrappedRev[0].segments).toEqual([{ start: 82, end: 118 }]);
    expect(
      translateFeature(
        makeConstruct("UnwrapRev", reverseComplement(wrapSpanSeq, false), {
          topology: "linear",
          features: unwrappedRev,
        }),
        unwrappedRev[0],
      ),
    ).toBe("MASEFLKPLAS*");

    // 5. Multi-exon feature with exon 1 wrapping origin + exon 2 downstream preserves biological order (fwd & rev)
    const multiExonParent = makeConstruct("pMultiWrap", parentSeq, {
      topology: "circular",
      features: [
        {
          id: "f-multi-wrap",
          name: "MultiWrap",
          type: "CDS",
          segments: [
            { start: 258, end: 18 },
            { start: 50, end: 68 },
          ],
          strand: 1,
          color: "#3B82F6",
        },
      ],
    });
    const origMultiProt = translateFeature(multiExonParent, multiExonParent.features[0]);
    const multiFwd = remapFeaturesFromSpan(multiExonParent, 0, seqLen, seqLen, false, false, 0);
    expect(multiFwd[0].segments).toEqual([
      { start: 258, end: 276 },
      { start: 0, end: 18 },
      { start: 50, end: 68 },
    ]);
    expect(
      translateFeature(
        makeConstruct("MultiFwd", parentSeq, { topology: "linear", features: multiFwd }),
        multiFwd[0],
      ),
    ).toBe(origMultiProt);

    const multiRev = remapFeaturesFromSpan(multiExonParent, 0, seqLen, seqLen, false, true, 0);
    expect(
      translateFeature(
        makeConstruct("MultiRev", reverseComplement(parentSeq, false), {
          topology: "linear",
          features: multiRev,
        }),
        multiRev[0],
      ),
    ).toBe(origMultiProt);

    // 6. Non-wrapping segment [50..250) sliced by wrapping span [200..100) keeps [50..100) before [200..250)
    const splitParent = makeConstruct("pSplitMid", parentSeq, {
      topology: "circular",
      features: [
        {
          id: "f-mid",
          name: "MidSpan",
          type: "CDS",
          segments: [{ start: 50, end: 250 }],
          strand: 1,
          color: "#A855F7",
        },
      ],
    });
    const splitProjected = remapFeaturesFromSpan(splitParent, 200, 100, 176, true, false, 0);
    expect(splitProjected[0].segments).toEqual([
      { start: 126, end: 176 },
      { start: 0, end: 50 },
    ]);

    // 7. End-to-end cloneGoldenGate and cloneGibsonAssembly keep MASEFLKPLAS* translation intact
    const bb = makeConstruct("BB_Wrap", PUC19_CONSTRUCT.sequence.slice(700, 1000), {
      topology: "linear",
    });
    const gg = cloneGoldenGate({
      backbone: { construct: bb, label: "BB" },
      inserts: [{ construct: parent, label: "WrapPart" }],
      enzyme: "BsaI",
      autoDomesticate: false,
    });
    const ggWrap = gg.construct.features.find((f) => f.name === "WrapCDS")!;
    expect(ggWrap).toBeDefined();
    expect(translateFeature(gg.construct, ggWrap)).toBe("MASEFLKPLAS*");

    const gib = cloneGibsonAssembly({
      parts: [
        { construct: parent, start: 200, end: 100, label: "WrapPart" },
        { construct: bb, label: "BB" },
      ],
      outputTopology: "circular",
    });
    const gibWrap = gib.construct.features.find((f) => f.name === "WrapCDS")!;
    expect(gibWrap).toBeDefined();
    expect(translateFeature(gib.construct, gibWrap)).toBe("MASEFLKPLAS*");

    // Full circular part linearized at origin 0 with another part physically splits origin-wrapping WrapCDS
    const gibSplit = cloneGibsonAssembly({
      parts: [
        { construct: parent, label: "WrapPart" },
        { construct: bb, label: "BB" },
      ],
      outputTopology: "circular",
    });
    const splitFrags = gibSplit.construct.features.filter((f) => f.name.startsWith("WrapCDS"));
    expect(splitFrags).toHaveLength(2);
    expect(gibSplit.warnings.some((w) => w.includes("Origin-wrapping feature"))).toBe(true);
  });
});
