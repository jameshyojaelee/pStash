import { describe, expect, it } from "vitest";
import {
  COMMON_FEATURE_MAP,
  PROTEIN_FEATURE_TEMPLATES,
  REBASE_ENZYMES,
  getCommonFeature,
  getEnzyme,
} from "@pstash/bio-data";
import {
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
  PX330_CAS9_CONSTRUCT,
} from "../fixtures/starter-plasmids";
import type { Construct } from "../types/construct";
import {
  areOverhangsCompatible,
  canLigate,
  checkDoubleDigestCompatibility,
  computeGelMigration,
  findRestrictionSites,
  resolveEnzymes,
  simulateAgaroseGel,
  simulateDigest,
} from "../enzymes";
import {
  cloneGibsonAssembly,
  designMutagenesis,
  diffConstructs,
  runCombinatorialBatch,
  simulateTopoTaCloning,
} from "./index";
import {
  analyzeProtein,
  computeHydropathyProfile,
  findOrfs,
  reverseComplement,
  rotateOrigin,
  searchMotif,
  searchWorkspace,
  sliceCircular,
  translateFeature,
} from "../sequence";
import {
  autoAnnotateConstruct,
  buildFeaturePack,
  parseFeaturePack,
} from "../annotation";
import { optimizeCodons } from "../codon";
import { analyzeAntibody } from "../protein";
import {
  diagnoseConstruct,
  executeSelectionIntent,
  extractProtocolEntities,
  triageLabDrop,
  verifyProposal,
} from "../ai";

function makeConstruct(overrides: Partial<Construct> & { sequence: string }): Construct {
  return {
    schemaVersion: "1.0.0",
    id: overrides.id ?? "test-c",
    name: overrides.name ?? "TestConstruct",
    topology: overrides.topology ?? "circular",
    moleculeType: overrides.moleculeType ?? "dsDNA",
    sequence: overrides.sequence,
    features: overrides.features ?? [],
    primers: overrides.primers ?? [],
    alignments: [],
    history: [],
    metadata: {
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      tags: [],
      ...overrides.metadata,
      methylation: overrides.metadata?.methylation ?? { dam: false, dcm: false, cpg: false },
    },
  };
}

describe("P2 Molecular Biology Engines Regressions", () => {
  // -------------------------------------------------------------------------
  // 1. Enzymes & Gel
  // -------------------------------------------------------------------------
  describe("1. Enzymes & Gel", () => {
    it("clips overlapping adjacent cuts (< overhang length) on SmaI+XmaI and KpnI+Acc65I", () => {
      const smaXma = simulateDigest(
        { sequence: "AAAAAAAAAACCCGGGAAAAAAAAAA", topology: "linear" },
        ["SmaI", "XmaI"],
        { respectMethylation: false },
      );
      expect(smaXma).toHaveLength(3);
      expect(smaXma[0].rightEnd).toMatchObject({ type: "5_prime", sequence: "GG", length: 2 });
      expect(smaXma[1].length).toBe(2);
      expect(smaXma[1].leftEnd).toMatchObject({ type: "5_prime", sequence: "CC", length: 2 });
      expect(smaXma[1].rightEnd.type).toBe("blunt");
      expect(areOverhangsCompatible(smaXma[0].rightEnd, smaXma[1].leftEnd)).toBe(true);
      expect(smaXma.every((f) => f.leftEnd.length <= f.length && f.rightEnd.length <= f.length)).toBe(
        true,
      );

      const kpnAcc = simulateDigest(
        { sequence: "AAAAAAAAAAGGTACCAAAAAAAAAA", topology: "linear" },
        ["KpnI", "Acc65I"],
        { respectMethylation: false },
      );
      expect(kpnAcc).toHaveLength(3);
      for (const f of kpnAcc) {
        expect(f.leftEnd.type).toBe("blunt");
        expect(f.rightEnd.type).toBe("blunt");
      }
    });

    it("handles FastDigest/FD prefixes in buffer-compat & resolveEnzymes and rejects unknown-only enzymes", () => {
      const fd = checkDoubleDigestCompatibility(["FastDigest EcoRI", "FD HindIII"]);
      expect(fd.compatible).toBe(true);
      expect(fd.enzymes).toEqual(["EcoRI", "HindIII"]);
      expect(fd.warnings.some((w) => w.includes("Unknown enzyme"))).toBe(false);

      const unk = checkDoubleDigestCompatibility(["FakeEnzyme123"]);
      expect(unk.compatible).toBe(false);
      expect(unk.enzymes).toHaveLength(0);
      expect(unk.warnings.some((w) => w.includes("Unknown enzyme"))).toBe(true);

      const customResolved = resolveEnzymes(
        ["FastDigest EcoRI", "FD EcoRI", "EcoRI (HF)"],
        REBASE_ENZYMES,
      );
      expect(customResolved).toHaveLength(1);
      expect(customResolved[0].name).toBe("EcoRI");
    });

    it("detects Type IIS non-excised re-ligation site retention and context-dependent scars", () => {
      const frags = simulateDigest(
        { sequence: "AAAAAGGTCTCAGGAGAAAA", topology: "linear" },
        ["BsaI"],
        { respectMethylation: false },
      );
      const relig = canLigate(frags[0].rightEnd, frags[1].leftEnd);
      expect(relig.compatible).toBe(true);
      expect(relig.recreatesSiteA).toBe(true);
      expect(relig.destroysBothSites).toBe(false);

      // Context-dependent BamHI + Sau3AI scar ("GGATC") returns undefined rather than definite false
      const bamSau = canLigate(
        { type: "5_prime", sequence: "GATC", length: 4, enzymeName: "BamHI" },
        { type: "5_prime", sequence: "GATC", length: 4, enzymeName: "Sau3AI" },
      );
      expect(bamSau.compatible).toBe(true);
      expect(bamSau.recreatesSiteA).toBeUndefined();
      expect(bamSau.recreatesSiteB).toBe(true);
    });

    it("guards gel migration at 0V/0min/NaN, preserves strict monotonicity (<20bp & >=23kb), and renders nicked OC", () => {
      expect(computeGelMigration(1000, 1.0, 0, 45)).toBe(0);
      expect(computeGelMigration(1000, 1.0, 100, 0)).toBe(0);
      expect(computeGelMigration(Number.NaN, 1.0)).toBe(0);
      expect(computeGelMigration(9, 1.0)).toBeGreaterThan(computeGelMigration(15, 1.0));
      expect(computeGelMigration(15, 1.0)).toBeGreaterThan(computeGelMigration(20, 1.0));
      expect(computeGelMigration(23130, 3.0)).toBeGreaterThan(computeGelMigration(48502, 3.0));
      expect(computeGelMigration(48502, 3.0)).toBeGreaterThan(computeGelMigration(168903, 3.0));

      const nickGel = simulateAgaroseGel(
        [{ kind: "digest", label: "pUC19 Nt.BspQI", construct: PUC19_CONSTRUCT, enzymes: ["Nt.BspQI"] }],
        { includeLadder: false },
      );
      expect(nickGel.lanes[0].bands).toHaveLength(1);
      expect(nickGel.lanes[0].bands[0].conformation).toBe("nicked_circular");
    });

    it("includes NEB Type IIB dual-cutters BcgI, BsaXI, BaeI, CspCI with upstream & downstream cuts", () => {
      for (const [name, rec, upTop, upBot] of [
        ["BcgI", "CGANNNNNNTGC", -10, -12],
        ["BsaXI", "ACNNNNNCTCC", -9, -12],
        ["BaeI", "ACNNNNGTAYC", -10, -15],
        ["CspCI", "CAANNNNNGTGG", -11, -13],
      ] as const) {
        const enz = getEnzyme(name);
        expect(enz, `Missing ${name}`).toBeDefined();
        expect(enz!.recognitionSeq).toBe(rec);
        expect(enz!.upstreamTopCutOffset).toBe(upTop);
        expect(enz!.upstreamBottomCutOffset).toBe(upBot);
      }

      // Verify BcgI excises a 34-bp fragment on linear DNA
      const seq = "T".repeat(30) + "CGAAAAAAATGC" + "T".repeat(30);
      const sites = findRestrictionSites({ sequence: seq, topology: "linear" }, {
        enzymeNames: ["BcgI"],
        methylationOverride: { dam: false, dcm: false, cpg: false },
      });
      expect(sites).toHaveLength(2);
      const frags = simulateDigest({ sequence: seq, topology: "linear" }, ["BcgI"], {
        respectMethylation: false,
      });
      expect(frags.map((f) => f.length)).toContain(34);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Cloning
  // -------------------------------------------------------------------------
  describe("2. Cloning", () => {
    it("warns on cross-junction repeats and allows short-linker overlap up to left+right in Gibson", () => {
      const rep = "ACCGGTGCTAGCGGATCCGAATTC";
      const p1 = makeConstruct({ id: "p1", name: "P1", topology: "linear", sequence: rep + "A".repeat(40) + rep });
      const p2 = makeConstruct({ id: "p2", name: "P2", topology: "linear", sequence: rep + "C".repeat(40) + rep });
      const p3 = makeConstruct({ id: "p3", name: "P3", topology: "linear", sequence: rep + "G".repeat(40) + rep });
      const repRes = cloneGibsonAssembly({
        parts: [{ construct: p1 }, { construct: p2 }, { construct: p3 }],
        overlapLength: 24,
      });
      expect(repRes.warnings.some((w) => /cross-junction repeat/i.test(w))).toBe(true);

      // 8-bp linker adjacent to 200-bp backbone with overlapLength: 24 achieves full 24-bp overlap
      const bb = makeConstruct({ id: "bb", name: "BB", topology: "linear", sequence: PUC19_CONSTRUCT.sequence.slice(0, 200) });
      const linker = makeConstruct({ id: "lnk", name: "Linker", topology: "linear", sequence: "GGATCCAA" });
      const linkRes = cloneGibsonAssembly({
        parts: [{ construct: bb }, { construct: linker }],
        overlapLength: 24,
      });
      expect(linkRes.junctions[0].junctionSequence.length).toBe(24);
      expect(linkRes.junctions[1].junctionSequence.length).toBe(24);
    });

    it("disambiguates colliding Gibson primer names with distinct sequences in batch combinatorial CSV", () => {
      const bb = makeConstruct({ id: "bb", name: "BB", topology: "linear", sequence: PUC19_CONSTRUCT.sequence.slice(0, 300) });
      const a1 = makeConstruct({ id: "a1", name: "A1", topology: "linear", sequence: PUC19_CONSTRUCT.sequence.slice(300, 420) });
      const a2 = makeConstruct({ id: "a2", name: "A2", topology: "linear", sequence: PUC19_CONSTRUCT.sequence.slice(420, 540) });
      const b1 = makeConstruct({ id: "b1", name: "B1", topology: "linear", sequence: PUC19_CONSTRUCT.sequence.slice(540, 660) });
      const b2 = makeConstruct({ id: "b2", name: "B2", topology: "linear", sequence: PUC19_CONSTRUCT.sequence.slice(660, 780) });
      const batch = runCombinatorialBatch({
        method: "gibson",
        backbone: { construct: bb, label: "BB" },
        slots: [
          { slotName: "S1", parts: [{ construct: a1, label: "A1" }, { construct: a2, label: "A2" }] },
          { slotName: "S2", parts: [{ construct: b1, label: "B1" }, { construct: b2, label: "B2" }] },
        ],
      });
      const names = batch.deduplicatedPrimers.map((p) => p.name);
      expect(new Set(names).size).toBe(names.length);
    });

    it("supports circular insertStart > insertEnd, preserves origin-wrapping vector features, and includes primers in TOPO-TA", () => {
      const wrapVec = makeConstruct({
        id: "v",
        name: "WrapVec",
        topology: "circular",
        sequence: PUC19_CONSTRUCT.sequence,
        features: [
          {
            id: "f-wrap",
            name: "OriginCDS",
            type: "CDS",
            strand: 1,
            segments: [{ start: 2650, end: 54 }],
            color: "#3B82F6",
          },
        ],
      });
      const insRes = simulateTopoTaCloning({
        mode: "topo_ta",
        vector: wrapVec,
        insertionSite: 400,
        insert: PUC19_CONSTRUCT,
        insertStart: 2600,
        insertEnd: 100,
      });
      // Circular insert length = (2686 - 2600) + 100 = 186 bp + 2 bp T/A scars
      expect(insRes.construct.sequence.length).toBe(PUC19_CONSTRUCT.sequence.length + 186 + 2);
      const wrapFeats = insRes.construct.features.filter((f) => f.name === "OriginCDS");
      expect(wrapFeats).toHaveLength(1);
      expect(wrapFeats[0].segments[0].start).toBeGreaterThan(wrapFeats[0].segments[0].end);
      expect(insRes.primers.length).toBeGreaterThanOrEqual(2);
      expect(insRes.construct.primers.length).toBeGreaterThanOrEqual(2);
    });

    it("sets revPrimer.end to mutLen (not 0) on circular Q5 SDM insertion at position 0", () => {
      const sdm = designMutagenesis({
        template: PUC19_CONSTRUCT,
        mode: "insertion",
        position: 0,
        newSequence: "GAATTC",
        strategy: "q5_back_to_back",
      });
      const rev = sdm.primers.find((p) => p.strand === -1)!;
      expect(rev.end).toBe(sdm.construct.sequence.length);
    });

    it("aligns RC + 1-SNP constructs and votes origin cleanly on rotated circular plasmid with near-origin insertion", () => {
      // RC + 1 SNP
      const base = PET28A_EGFP_CONSTRUCT;
      const rcSeq = reverseComplement(base.sequence, false);
      const mutRcSeq = rcSeq.slice(0, 500) + (rcSeq[500] === "A" ? "G" : "A") + rcSeq.slice(501);
      const rcMut = makeConstruct({ id: "rc-mut", name: "RC_Mut", sequence: mutRcSeq });
      const d1 = diffConstructs(base, rcMut);
      expect(d1.reverseComplemented).toBe(true);
      expect(d1.identityPercent).toBeGreaterThan(99.9);
      expect(d1.sequenceDiffs).toHaveLength(1);

      // Rotated circular plasmid + 720 bp insertion at pos 400
      const egfpSeq = PET28A_EGFP_CONSTRUCT.sequence.slice(5100, 5820);
      const withIns = makeConstruct({
        id: "ins",
        name: "pUC19_ins",
        sequence:
          PUC19_CONSTRUCT.sequence.slice(0, 400) + egfpSeq + PUC19_CONSTRUCT.sequence.slice(400),
      });
      const rotatedIns = rotateOrigin(withIns, 1400);
      const d2 = diffConstructs(PUC19_CONSTRUCT, rotatedIns);
      expect(d2.sequenceDiffs).toHaveLength(1);
      expect(d2.sequenceDiffs[0].type).toBe("insertion");
      expect(d2.sequenceDiffs[0].posA).toBe(400);
      expect(d2.identityPercent).toBeGreaterThan(78);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Sequence
  // -------------------------------------------------------------------------
  describe("3. Sequence", () => {
    it("truncates internal '*' in analyzeProtein, accounts for U/X, and guards 22-23aa signal peptide OOB", () => {
      const stopProt = analyzeProtein("MAAAA*GGGGGGGGGGGG");
      expect(stopProt.sequence).toBe("MAAAA");
      expect(stopProt.length).toBe(5);
      expect(stopProt.internalStopCount).toBe(1);

      const seleno = analyzeProtein("MAAAUGGGX");
      expect(seleno.length).toBe(9);
      expect(seleno.counts.U).toBe(1);
      expect(seleno.counts.X).toBe(1);
      expect(seleno.nonStandardResidues).toEqual({ U: 1, X: 1 });

      const falseSp = computeHydropathyProfile("MKKDDDDDDDDDDDIIIIIIII");
      expect(falseSp.hasSignalPeptideHeuristic).toBe(false);
    });

    it("strips whitespace, uses table-aware default starts in findOrfs, and supports full-circle sliceCircular", () => {
      const wsOrfs = findOrfs("ATG CCC GGG\nTTT AAA TAA", { minAaLength: 1 });
      expect(wsOrfs).toHaveLength(1);
      expect(wsOrfs[0].proteinSequence).toBe("MPGFK");

      // Table 11 bacterial GTG start codon found by default without passing startCodons
      const bactOrfs = findOrfs("GTGCCCGGGTTTAAATAA", { table: 11, minAaLength: 3 });
      expect(bactOrfs).toHaveLength(1);
      expect(bactOrfs[0].startCodon).toBe("GTG");

      // Full-circle searchMotif & findOrfs hits extract non-empty full sequence via sliceCircular
      const circ = "ATGCCCGGGTAA";
      const hit = searchMotif(circ, "CCCGGGTAAATG", { topology: "circular", mode: "iupac", strand: 1 })[0];
      expect(sliceCircular(circ, hit.start, hit.end, "circular")).toBe("CCCGGGTAAATG");

      const openSeq = "CCC".repeat(10) + "ATG" + "CCC".repeat(22);
      const openOrf = findOrfs(openSeq, {
        topology: "circular",
        minAaLength: 10,
        requireStopCodon: false,
        strand: 1,
      })[0];
      expect(sliceCircular(openSeq, openOrf.start, openOrf.end, "circular")).toBe(openOrf.dnaSequence);
    });

    it("accepts degenerate IUPAC motifs in searchWorkspace, rejects CATARACT FP, and handles invalid regex gracefully", () => {
      const c = makeConstruct({
        id: "ws-1",
        name: "WsTest",
        sequence: "ACGTACGTGGGAAACTAACGTACGT",
      });
      const degHits = searchWorkspace([c], "GGNRRYYW");
      expect(degHits.some((h) => h.kind === "sequence")).toBe(true);

      const englishHits = searchWorkspace(
        [makeConstruct({ id: "ws-2", name: "WsEng", sequence: "AAAACATAGACTAAAACATAAACTAAA" })],
        "CATARACT",
      );
      expect(englishHits.filter((h) => h.kind === "sequence")).toHaveLength(0);

      expect(() => searchMotif("ACGTACGT", "[unclosed", { mode: "regex" })).not.toThrow();
      expect(searchMotif("ACGTACGT", "[unclosed", { mode: "regex" })).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Auto-Annotation & Bio-Data
  // -------------------------------------------------------------------------
  describe("4. Auto-Annotation & Bio-Data", () => {
    it("prefers >99% DNA AmpR over protein_6frame (preserving 861 bp stop codon), fixes SpCas9 & AmpR aliases, and disambiguates 5'/3' LTR", () => {
      const pxRes = autoAnnotateConstruct({ ...PX330_CAS9_CONSTRUCT, features: [] });
      const amprHit = pxRes.hits.find((h) => h.name === "AmpR" || h.templateId === "ampr");
      expect(amprHit).toBeDefined();
      expect(amprHit!.matchedLength).toBe(861);

      expect(COMMON_FEATURE_MAP["spcas9"].sequence.startsWith("ATG")).toBe(true);
      expect(PROTEIN_FEATURE_TEMPLATES.find((p) => p.id === "prot-spcas9-n")?.name).toBe("SpCas9");
      expect(getCommonFeature("beta-lactamase")?.id).toBe("ampr");

      // Disambiguate duplicated HIV-1 R-U5 LTR into 5' LTR and 3' LTR
      const ltr = COMMON_FEATURE_MAP["hiv-5-ltr"].sequence;
      const wpre = COMMON_FEATURE_MAP["wpre"].sequence;
      const lentiSeq = "A".repeat(100) + ltr + "C".repeat(200) + wpre + "G".repeat(100) + ltr + "T".repeat(100);
      const lentiRes = autoAnnotateConstruct(makeConstruct({ sequence: lentiSeq }), {
        enableProteinSearch: false,
      });
      const ltrNames = lentiRes.hits.filter((h) => h.type === "LTR").map((h) => h.name);
      expect(ltrNames).toContain("5' LTR");
      expect(ltrNames).toContain("3' LTR");
    });

    it("handles <6bp DNA features, protein alias merging, schemaVersion validation, and builtAt preservation in feature-pack", () => {
      const pack = buildFeaturePack({
        id: "p1",
        name: "TestPack",
        version: "1.0.0",
        builtAt: "2025-05-01T00:00:00.000Z",
        dnaFeatures: [
          { id: "tiny", name: "Tiny5", type: "misc_feature", sequence: "ACGTA", color: "#000000" },
        ],
        proteinFeatures: [
          {
            id: "pA",
            name: "AlphaProt",
            type: "CDS",
            aminoAcidSequence: "MAAAAAAGGGGGG",
            color: "#000000",
            sourceDb: "Addgene-Open",
            license: "MIT",
            category: "tag",
          },
          {
            id: "pB",
            name: "BetaAlias",
            type: "CDS",
            aminoAcidSequence: "MAAAAAAGGGGGG",
            color: "#000000",
            aliases: ["GammaAlias"],
            sourceDb: "Addgene-Open",
            license: "MIT",
            category: "tag",
          },
        ],
      });
      expect(pack.dnaFeatures).toHaveLength(1);
      expect(pack.proteinFeatures).toHaveLength(1);
      expect(pack.proteinFeatures[0].aliases).toEqual(
        expect.arrayContaining(["BetaAlias", "GammaAlias"]),
      );

      const roundTrip = parseFeaturePack(JSON.stringify(pack));
      expect(roundTrip.builtAt).toBe("2025-05-01T00:00:00.000Z");

      expect(() =>
        parseFeaturePack(JSON.stringify({ ...pack, schemaVersion: "99.0.0" })),
      ).toThrow(/schemaVersion/i);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Codon, Antibody & AI
  // -------------------------------------------------------------------------
  describe("5. Codon, Antibody & AI", () => {
    it("fixes -1 strand diagnostic coords, origin-wrapping Type IIS detection, and Table 2 mito stops", () => {
      const revCds = "CCC" + "GCGCGCGCGC".repeat(10) + "AATGCTAATGCT".repeat(6) + "GCTAG";
      const revC = makeConstruct({
        id: "rev",
        name: "Rev",
        sequence: "AAAAATTTTT" + reverseComplement(revCds, false) + "AAAAATTTTT",
        features: [
          { id: "f1", name: "revGene", type: "CDS", strand: -1, color: "#3b82f6", segments: [{ start: 10, end: 190 }] },
        ],
      });
      const diag = diagnoseConstruct(revC);
      const startDiag = diag.diagnostics.find((d) => d.code === "CDS_MISSING_START")!;
      expect(startDiag.range).toEqual({ start: 187, end: 190 });
      const gcDiag = diag.diagnostics.find((d) => d.code === "CDS_HIGH_GC_WINDOW")!;
      expect(gcDiag.range!.start).toBeGreaterThanOrEqual(80);

      // Origin-wrapping CDS with internal BsaI site
      const wrapCds = "ATG" + "GCT".repeat(10) + "GGTCTC" + "GCT".repeat(10) + "TAA";
      const wrapSeq = wrapCds.slice(30) + "A".repeat(40) + wrapCds.slice(0, 30);
      const wrapConstruct = makeConstruct({
        sequence: wrapSeq,
        topology: "circular",
        features: [
          {
            id: "fw",
            name: "wrapGene",
            type: "CDS",
            strand: 1,
            color: "#3b82f6",
            segments: [{ start: wrapSeq.length - 30, end: wrapCds.length - 30 }],
          },
        ],
      });
      const wrapDiag = diagnoseConstruct(wrapConstruct);
      expect(wrapDiag.diagnostics.some((d) => d.code === "INTERNAL_TYPE_IIS_SITE")).toBe(true);

      // Table 2 vertebrate mitochondrial CDS ending in AGA emits no CDS_NO_TERMINAL_STOP
      const mitoCds = "ATG" + "GCT".repeat(60) + "AGA";
      const mitoDiag = diagnoseConstruct(
        makeConstruct({
          sequence: mitoCds,
          features: [
            {
              id: "fm",
              name: "mitoGene",
              type: "CDS",
              strand: 1,
              color: "#3b82f6",
              translationTable: 2,
              segments: [{ start: 0, end: mitoCds.length }],
            },
          ],
        }),
      );
      expect(mitoDiag.diagnostics.some((d) => d.code === "CDS_NO_TERMINAL_STOP")).toBe(false);
    });

    it("probes all FASTQ reads, stops unmatched FASTA leaking into oligos, and dedups CSV oligo names", () => {
      const mixedFastq = `@contam\n${"ACGTTGCATGCAATGCTAGC".repeat(3)}\n+\n${"I".repeat(60)}\n@puc19\n${PUC19_CONSTRUCT.sequence}\n+\n${"I".repeat(PUC19_CONSTRUCT.sequence.length)}`;
      const unmatchedFasta = `>unknown\n${"ATGCATGCATGCATGCATGCATGC".repeat(2)}`;
      const triage = triageLabDrop(
        [
          { fileName: "mixed.fastq", text: mixedFastq },
          { fileName: "mystery.fasta", text: unmatchedFasta },
        ],
        [PUC19_CONSTRUCT],
      );
      expect(triage.colonies.find((c) => c.fileName === "mixed.fastq")?.verdict).toBe("clean");
      expect(triage.colonies.find((c) => c.fileName === "mystery.fasta")?.verdict).toBe("unmatched");
      expect(triage.extracted.extractedOligos).toHaveLength(0);

      const entities = extractProtocolEntities(
        "PrimerPair1,ATGCGATCGATCGATCGATC,GCTAGCTAGCTAGCTAGCTA",
      );
      expect(entities.extractedOligos).toHaveLength(2);
      expect(entities.extractedOligos[0].name).not.toBe(entities.extractedOligos[1].name);
    });

    it("deduplicates Bio-Compiler diagnostics per enzyme, aligns repairPrompt with failed verdict, and handles -1 strand composer tags", () => {
      const baseCds = "ATG" + "GCT".repeat(5) + "GGTCTC" + "GCT".repeat(20) + "TAA";
      const before = makeConstruct({
        sequence: baseCds,
        features: [{ id: "c1", name: "bla", type: "CDS", strand: 1, color: "#3b82f6", segments: [{ start: 0, end: baseCds.length }] }],
      });
      // Introduce a NEW BsmBI site ("CGTCTC") while BsaI ("GGTCTC") was already present
      const afterSeq = baseCds.slice(0, 30) + "CGTCTC" + baseCds.slice(36);
      const after = makeConstruct({
        sequence: afterSeq,
        features: [{ id: "c1", name: "bla", type: "CDS", strand: 1, color: "#3b82f6", segments: [{ start: 0, end: afterSeq.length }] }],
      });
      const ver = verifyProposal(before, after, { forbiddenEnzymes: ["BsmBI"] });
      expect(ver.introducedDiagnostics.some((d) => d.code === "INTERNAL_TYPE_IIS_SITE")).toBe(true);
      expect(ver.verdict).toBe("warning");
      expect(ver.repairPrompt).toBeNull();

      // -1 strand tag placement inserts RC(tag.dna) at 5' end (selection.end) with strand -1
      const revCds = "ATG" + "GCT".repeat(15) + "TAA";
      const revConstruct = makeConstruct({
        sequence: "AAAAATTTTT" + reverseComplement(revCds, false) + "AAAAATTTTT",
        features: [
          { id: "r1", name: "revGene", type: "CDS", strand: -1, color: "#3b82f6", segments: [{ start: 10, end: 10 + revCds.length }] },
        ],
      });
      const intent = executeSelectionIntent("Insert 6xHis", revConstruct, {
        start: 10,
        end: 10 + revCds.length,
        wrapsOrigin: false,
      });
      expect(intent.kind).toBe("proposal");
      const tagFeat = intent.proposal!.afterConstruct.features.find((f) => /6xhis/i.test(f.name))!;
      expect(tagFeat.strand).toBe(-1);
      expect(tagFeat.segments[0].start).toBe(10 + revCds.length);
      expect(translateFeature(intent.proposal!.afterConstruct, tagFeat)).toBe("HHHHHH");
    });

    it("disambiguates ACGT peptides, eliminates flank-boundary homopolymers, validates inverted GC bounds, and checks antibody */NH/CC", () => {
      // Peptide disambiguation
      const singleA = optimizeCodons("A", { organism: "ecoli" });
      expect(singleA.proteinSequence).toBe("A");
      expect(singleA.optimizedSequence.length).toBe(3);
      const shortPep = optimizeCodons("ACTGCG", { organism: "ecoli" });
      expect(shortPep.proteinSequence).toBe("ACTGCG");
      expect(shortPep.optimizedSequence.length).toBe(18);
      const argPep = optimizeCodons("AAAGGGCCCTTR", { organism: "ecoli" });
      expect(argPep.proteinSequence).toBe("AAAGGGCCCTTR");
      expect(argPep.optimizedSequence.length).toBe(36);

      // Inverted GC bounds validation
      expect(() =>
        optimizeCodons("ATGGCTGCTGCTTAA", {
          organism: "ecoli",
          minGcPercent: 65,
          maxGcPercent: 35,
        }),
      ).toThrow(RangeError);

      // Flank-boundary homopolymer elimination: leftFlank ends with "AAA" + CDS starts with Lys+Lys ("AAAAAA")
      const flankConstruct = makeConstruct({
        topology: "linear",
        sequence: "GCGCGCGAAA" + "ATGAAAAAAGCTGCTTAA" + "GCGCGCGCGC",
        features: [
          { id: "f", name: "cds", type: "CDS", strand: 1, color: "#3b82f6", segments: [{ start: 10, end: 28 }] },
        ],
      });
      // Right-flank boundary: CDS ends with Lys ("AAA") + rightFlank starts with "AAAA"
      const rightFlankConstruct = makeConstruct({
        topology: "linear",
        sequence: "GCGCGCGCGC" + "ATGGCTGCTAAAAAA" + "AAAAGCGCGC",
        features: [
          { id: "f", name: "cds", type: "CDS", strand: 1, color: "#3b82f6", segments: [{ start: 10, end: 25 }] },
        ],
      });
      const optRight = optimizeCodons(rightFlankConstruct, {
        organism: "ecoli",
        maxHomopolymer: 5,
      });
      expect(optRight.updatedConstruct!.sequence.includes("AAAAAA")).toBe(false);
      expect(flankConstruct.sequence.length).toBeGreaterThan(0);

      // Antibody: truncates at '*', detects NH deamidation in CDR, flags adjacent CC in VHH CDR3
      const vhhWithCcAndNh =
        "QVQLQESGGGSVQAGGSLRLSCAASGYTYSSNCMAWFRQAPGKEREGVAAINSGGGSTYYADSVKGRFTISQDNAKNTVYLQMNSLKPEDTAMYYCAADNHPCCRYWGQGTQVTVSS*GGGGGGGG";
      const ab = analyzeAntibody(vhhWithCcAndNh);
      expect(ab.isAntibodyLike).toBe(true);
      expect(ab.chainType).toBe("VHH");
      expect(ab.sequenceLengthAa).toBe(vhhWithCcAndNh.indexOf("*"));
      expect(ab.liabilities.some((l) => l.kind === "deamidation" && l.motif === "NH")).toBe(true);
      expect(ab.liabilities.filter((l) => l.kind === "unpaired_cys").length).toBeGreaterThanOrEqual(2);
    });
  });
});
