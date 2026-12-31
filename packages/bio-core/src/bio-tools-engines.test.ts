import { describe, expect, it } from "vitest";
import {
  STARTER_PLASMIDS,
  alignMultipleSequences,
  buildPhylogeneticTree,
  calculateCloningMix,
  calculateOligoResuspension,
  calculateSerialDilution,
  convertNucleicAcidUnits,
  exportCommercialVendorOrder,
  fetchAddgenePlasmid,
  fetchEnsemblGene,
  fetchIgemPart,
  fetchNcbiGenBank,
  fetchUniProtEntry,
  makeSynthesizable,
  parseNewick,
  reverseComplement,
  runLocalBlast,
  screenForSynthesis,
  searchNcbiNucleotide,
  searchUniProt,
  writeGenBank,
  type Construct,
  type HttpTransport,
} from "./index";

describe("Bio-Tools Engines — Public Bio-DBs, Local BLAST, Phylogenetics, Synthesis & Bench Calculators", () => {
  const gfp = STARTER_PLASMIDS[0];
  const second = STARTER_PLASMIDS[1] ?? STARTER_PLASMIDS[0];

  it("Track A: fetches Addgene, NCBI GenBank, UniProt, Ensembl exon/intron, and iGEM parts", async () => {
    const sampleGb = writeGenBank(gfp);
    const mockTransport: HttpTransport = async (req) => {
      if (req.url.includes("esearch.fcgi")) {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({ esearchresult: { idlist: ["12345"] } }),
        };
      }
      if (req.url.includes("esummary.fcgi")) {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({
            result: {
              "12345": {
                accessionversion: "NM_000546.6",
                title: "Homo sapiens TP53",
                organism: "Homo sapiens",
                slen: 2512,
                moltype: "mRNA",
              },
            },
          }),
        };
      }
      if (req.url.includes("efetch.fcgi")) {
        return { status: 200, ok: true, text: sampleGb };
      }
      if (req.url.includes("rest.uniprot.org/uniprotkb/search")) {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({
            results: [
              {
                primaryAccession: "P04637",
                uniProtkbId: "P53_HUMAN",
                organism: { scientificName: "Homo sapiens" },
                proteinDescription: { recommendedName: { fullName: { value: "Cellular tumor antigen p53" } } },
                sequence: { length: 393 },
                uniProtKBCrossReferences: [
                  { database: "AlphaFoldDB", id: "P04637" },
                  { database: "PDB", id: "1TUP" },
                ],
              },
            ],
          }),
        };
      }
      if (req.url.includes("rest.uniprot.org/uniprotkb/P04637.json")) {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({
            primaryAccession: "P04637",
            uniProtkbId: "P53_HUMAN",
            sequence: { value: "MEEPQSDPSVEPPLSQETFSDLWKLLPENNVLSPLPSQAMDDLMLSPDDIEQWFTEDPGP" },
            features: [
              {
                type: "Domain",
                description: "Transactivation domain",
                location: { start: { value: 1 }, end: { value: 42 } },
              },
            ],
            uniProtKBCrossReferences: [{ database: "AlphaFoldDB", id: "P04637" }],
          }),
        };
      }
      if (req.url.includes("rest.ensembl.org/lookup/symbol")) {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({
            id: "ENSG00000141510",
            display_name: "TP53",
            start: 1000,
            end: 1099,
            strand: 1,
            seq_region_name: "17",
            Transcript: [
              {
                id: "ENST00000269305",
                is_canonical: 1,
                Exon: [
                  { id: "ENSE1", start: 1000, end: 1029 },
                  { id: "ENSE2", start: 1060, end: 1099 },
                ],
                Translation: { start: 1006, end: 1090 },
              },
            ],
          }),
        };
      }
      if (req.url.includes("rest.ensembl.org/sequence/id")) {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({ seq: "ATGCGTACGT".repeat(10) }),
        };
      }
      if (req.url.includes("addgene.org/52961/sequences")) {
        return {
          status: 200,
          ok: true,
          text: '<a href="https://media.addgene.org/data/plasmids/52/52961/52961.gbk">GenBank</a>',
        };
      }
      if (req.url.includes("52961.gbk")) {
        return { status: 200, ok: true, text: sampleGb };
      }
      if (req.url.includes("parts.igem.org")) {
        return { status: 200, ok: true, text: ">BBa_J23100\nTTGACGGCTAGCTCAGTCCTAGGTACAGTGCTAGC\n" };
      }
      return { status: 404, ok: false, text: "Not found" };
    };

    const ncbiHits = await searchNcbiNucleotide("TP53", 5, mockTransport);
    expect(ncbiHits[0].id).toBe("NM_000546.6");

    const ncbiRes = await fetchNcbiGenBank("NM_000546.6", mockTransport);
    expect(ncbiRes.construct.sequence.length).toBe(gfp.sequence.length);

    const upHits = await searchUniProt("p53", 5, mockTransport);
    expect(upHits[0].alphaFoldId).toBe("P04637");
    expect(upHits[0].pdbIds).toContain("1TUP");

    const upEntry = await fetchUniProtEntry("P04637", mockTransport);
    expect(upEntry.construct.moleculeType).toBe("protein");
    expect(upEntry.construct.features.length).toBe(1);

    const ens = await fetchEnsemblGene("TP53", "homo_sapiens", mockTransport);
    expect(ens.construct.features.some((f) => f.type === "exon")).toBe(true);
    expect(ens.construct.features.some((f) => f.type === "intron")).toBe(true);
    expect(ens.construct.features.some((f) => f.type === "CDS")).toBe(true);

    const addgene = await fetchAddgenePlasmid("52961", mockTransport);
    expect(addgene.construct.metadata.inventory?.addgeneId).toBe("52961");

    const igem = await fetchIgemPart("BBa_J23100", mockTransport);
    expect(igem.construct.sequence).toBe("TTGACGGCTAGCTCAGTCCTAGGTACAGTGCTAGC");
  });

  it("Track A: Local BLAST finds exact + reverse-complement circular hits with valid bit-scores & E-values", () => {
    const subQuery = reverseComplement(gfp.sequence.slice(200, 380));
    const res = runLocalBlast(subQuery, [gfp, second], { program: "blastn" });
    expect(res.hits.length).toBeGreaterThanOrEqual(1);
    expect(res.hits[0].subjectId).toBe(gfp.id);
    expect(res.hits[0].strand).toBe(-1);
    expect(res.hits[0].identityPercent).toBeGreaterThan(95);
    expect(res.hits[0].bitScore).toBeGreaterThan(50);
  });

  it("Track B: MSA + Neighbor-Joining/UPGMA phylogeny builds valid trees & round-trips Newick", () => {
    const seqs = [
      { id: "A", name: "Clone_A", sequence: "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGT" },
      { id: "B", name: "Clone_B", sequence: "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGC" },
      { id: "C", name: "Clone_C", sequence: "ATGGTGAGCAAAGGCGAGGAACTGTTCACCGGGGTGGTACCCATCTTGGC" },
      { id: "D", name: "Outgroup", sequence: "ATGGTGTCCAAAGGGGAAGAATTGTTCACAGGAGTCGTGCCCATTTTGGT" },
    ];
    const msa = alignMultipleSequences(seqs);
    expect(msa.sequences.length).toBe(4);

    const nj = buildPhylogeneticTree(
      msa.sequences.map((s) => ({ id: s.id, name: s.name, alignedSequence: s.alignedSequence })),
      { method: "neighbor_joining", model: "jukes_cantor" },
    );
    expect(nj.newick.endsWith(";")).toBe(true);
    expect(nj.newick).toContain("Clone_A");
    const reparsed = parseNewick(nj.newick);
    expect(reparsed.children.length).toBeGreaterThanOrEqual(2);

    const upgma = buildPhylogeneticTree(
      msa.sequences.map((s) => ({ id: s.id, name: s.name, alignedSequence: s.alignedSequence })),
      { method: "upgma", model: "kimura_2p" },
    );
    expect(upgma.newick).toContain("Outgroup");
  });

  it("Track C: Synthesis Screener flags homopolymers/repeats/BsaI & makeSynthesizable preserves 100% protein identity", () => {
    // Craft a CDS with homopolymer + BsaI + high GC
    const badCds =
      "ATG" +
      "GGGGGGGGGGGG" + // 12 G's (G-G-G-G)
      "GGTCTC" + // BsaI (Gly-Leu)
      "GCGGCGGCGGCGGCGGCGGCGGCGGCGGCGGCG" + // high GC Ala repeat
      "AAAAAAAAAAAA" + // 12 A's (Lys x4)
      "CTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCTAA";
    const report = screenForSynthesis(badCds);
    expect(report.manufacturabilityScore).toBeLessThan(70);
    expect(report.issues.some((i) => i.kind === "homopolymer")).toBe(true);
    expect(report.issues.some((i) => i.kind === "forbidden_site")).toBe(true);

    const construct: Construct = {
      ...gfp,
      id: "syn-test-1",
      name: "pSynthesisTest",
      sequence: badCds + "A".repeat(40),
      features: [
        {
          id: "f-syn",
          name: "HardCDS",
          type: "CDS",
          strand: 1,
          segments: [{ start: 0, end: badCds.length }],
          color: "#10B981",
        },
      ],
    };

    const opt = makeSynthesizable(construct, { featureId: "f-syn", organism: "human" });
    expect(opt.afterReport.manufacturabilityScore).toBeGreaterThan(
      opt.beforeReport.manufacturabilityScore,
    );
    expect(opt.proposal.verification.verdict).toBe("verified");
    expect(opt.proposal.verification.summaryBadges).toContain("100% Protein Identity");
  });

  it("Track C: Wet-Lab Bench Calculators compute exact cloning mixes, unit conversions, resuspension & vendor CSV", () => {
    const mix = calculateCloningMix({
      method: "gibson",
      vectorName: "pUC19",
      vectorLengthBp: 2686,
      vectorMassNg: 50,
      vectorConcentrationNgUl: 50,
      inserts: [{ name: "eGFP", lengthBp: 720, concentrationNgUl: 25, molarRatio: 2 }],
      totalReactionVolumeUl: 20,
      reactionCount: 4,
      includeTenPercentOverage: true,
    });
    // Expected insert ng = 50 * (720/2686) * 2 ≈ 26.8 ng
    expect(mix.lines[1].requiredMassNg).toBeGreaterThan(25);
    expect(mix.lines[1].requiredMassNg).toBeLessThan(28);
    expect(mix.scaleFactor).toBeCloseTo(4.4, 1);

    const conv = convertNucleicAcidUnits({
      molecule: "dsDNA",
      lengthNt: 3000,
      value: 100,
      unit: "ng_per_ul",
    });
    expect(conv.nM).toBeGreaterThan(50);
    expect(conv.nM).toBeLessThan(58);

    const res = calculateOligoResuspension(25.4, 100, 10, 100);
    expect(res.bufferToAddUl).toBe(254);
    expect(res.workingStockTransferUl).toBe(10);
    expect(res.workingWaterUl).toBe(90);

    const dil = calculateSerialDilution({
      startConcentration: 100,
      dilutionFactor: 10,
      steps: 4,
      finalVolumePerStepUl: 100,
    });
    expect(dil[3].concentration).toBeCloseTo(0.1, 4);
    expect(dil[1].transferFromPrevUl).toBeCloseTo(10, 2);
    expect(dil[1].diluentUl).toBeCloseTo(90, 2);

    const idt = exportCommercialVendorOrder(
      [{ name: "P1", sequence: "ATGGTGAGCAAGGGCGAG", length: 18, scale: "25nm", purification: "STD" }],
      "idt",
    );
    expect(idt.content).toContain("Name,Sequence,Scale,Purification");
    expect(idt.content).toContain("P1,ATGGTGAGCAAGGGCGAG,25nm,STD");
  });
});
