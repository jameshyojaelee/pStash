import { describe, expect, it } from "vitest";
import { REBASE_ENZYMES } from "@pstash/bio-data";
import {
  type Ab1TraceData,
  type Construct,
  type NanoporeReadInput,
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
  autoAnnotateConstruct,
  bytesToBase64,
  cloneGoldenGate,
  createBaseConstruct,
  createEmptyVaultState,
  createZipArchive,
  designCrisprGuides,
  designMutagenesis,
  detectFormat,
  diffConstructs,
  domesticateSequence,
  encodeUtf8,
  exportCircularMapSvg,
  exportGelSvg,
  exportPrimerOrder,
  extractFeatureSequence,
  findRestrictionSites,
  generateBenchProtocol,
  insertSequence,
  mergeMigrationBundle,
  migrateFromFiles,
  optimizeCodons,
  parseFasta,
  parseFastq,
  parseSnapGene,
  reverseComplement,
  rotateOrigin,
  scoreGoldenGateOverhangs,
  simulateAgaroseGel,
  simulateDigest,
  translateDna,
  translateFeature,
  verifySangerTraces,
  verifyWholePlasmid,
  writeFasta,
  writeGenBank,
  writeSnapGene,
  writeSnapGeneFtrs,
} from "./index";

/**
 * Helper to synthesize realistic Sanger ABIF trace data (with noisy low-Q 5'/3'
 * flanking tails that Mott's trimming trims away and a high-Q Q45 core).
 */
function buildSyntheticSangerTrace(
  fileName: string,
  sampleName: string,
  coreSequence: string,
  lowQualityFlank = "NNATGCGNNTCG",
): Ab1TraceData {
  const sequence = `${lowQualityFlank}${coreSequence}${lowQualityFlank}`;
  const qualities: number[] = [
    ...Array.from({ length: lowQualityFlank.length }, () => 5),
    ...Array.from({ length: coreSequence.length }, () => 45),
    ...Array.from({ length: lowQualityFlank.length }, () => 6),
  ];
  const samplesPerBase = 10;
  const totalSamples = sequence.length * samplesPerBase;
  const traces = {
    A: new Array<number>(totalSamples).fill(20),
    C: new Array<number>(totalSamples).fill(20),
    G: new Array<number>(totalSamples).fill(20),
    T: new Array<number>(totalSamples).fill(20),
  };
  const peakLocations: number[] = [];

  for (let i = 0; i < sequence.length; i++) {
    const peak = i * samplesPerBase + 5;
    peakLocations.push(peak);
    const base = sequence[i];
    if (base === "A" || base === "C" || base === "G" || base === "T") {
      const amp = qualities[i] >= 20 ? 1200 : 180;
      traces[base][peak] = amp;
      if (peak > 0) traces[base][peak - 1] = Math.round(amp * 0.65);
      if (peak + 1 < totalSamples) traces[base][peak + 1] = Math.round(amp * 0.65);
    }
  }

  return {
    fileName,
    sampleName,
    sequence,
    qualities,
    peakLocations,
    traces,
    channelOrder: ["G", "A", "T", "C"],
    trimStart: 0,
    trimEnd: sequence.length,
    meanQuality: 40,
  };
}

/** Deterministic pseudo-random base substitution helper for synthetic Nanopore noise. */
function mutateWithDeterministicNoise(
  seq: string,
  readSeed: number,
  errorRate: number,
): string {
  const bases = ["A", "C", "G", "T"] as const;
  const chars = seq.split("");
  let state = (readSeed * 2654435761) >>> 0;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let i = 0; i < chars.length; i++) {
    if (nextRand() < errorRate) {
      const orig = chars[i];
      const idx = bases.indexOf(orig as (typeof bases)[number]);
      if (idx >= 0) {
        chars[i] = bases[(idx + 1 + Math.floor(nextRand() * 3)) % 4];
      }
    }
  }
  return chars.join("");
}

describe("pStash Wet-Lab End-to-End Integration Benchmarks", () => {
  // =========================================================================
  // Workflow 1: pUC19 Full Benchmark
  // =========================================================================
  it("Workflow 1: pUC19 SnapGene .dna lossless roundtrip -> digests -> Dam-blocked BclI -> Ferguson gel -> SVG export", () => {
    // 1. Attach an unknown SnapGene auxiliary TLV packet (0x1C) to verify byte-for-byte lossless preservation
    const opaquePayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x42]);
    const puc19WithOpaquePacket: Construct = {
      ...PUC19_CONSTRUCT,
      metadata: {
        ...PUC19_CONSTRUCT.metadata,
        methylation: { dam: true, dcm: true, cpg: false },
        preservedSnapGenePackets: [
          {
            packetType: 0x1c,
            payloadBase64: bytesToBase64(opaquePayload),
          },
        ],
      },
    };

    // 2. Write and re-read SnapGene binary .dna
    const dnaBytes = writeSnapGene(puc19WithOpaquePacket, { format: "dna" });
    expect(detectFormat(dnaBytes, "pUC19.dna").format).toBe("snapgene-dna");

    const roundtripped = parseSnapGene(dnaBytes, "pUC19.dna");
    expect(roundtripped.sequence).toBe(PUC19_CONSTRUCT.sequence);
    expect(roundtripped.sequence.length).toBe(2686);
    expect(roundtripped.topology).toBe("circular");
    expect(roundtripped.metadata.methylation.dam).toBe(true);
    expect(roundtripped.metadata.methylation.dcm).toBe(true);
    expect(roundtripped.features.length).toBe(PUC19_CONSTRUCT.features.length);
    expect(roundtripped.primers.length).toBe(PUC19_CONSTRUCT.primers.length);
    expect(roundtripped.history.length).toBeGreaterThanOrEqual(1);
    expect(roundtripped.metadata.preservedSnapGenePackets).toEqual([
      {
        packetType: 0x1c,
        payloadBase64: bytesToBase64(opaquePayload),
      },
    ]);

    // 3. Authentic pUC19 restriction digests: EcoRI+HindIII, PvuII, BsaI
    const ecoHindFragments = simulateDigest(roundtripped, ["EcoRI", "HindIII"]);
    const ecoHindSizes = ecoHindFragments.map((f) => f.length).sort((a, b) => b - a);
    expect(ecoHindSizes).toEqual([2635, 51]);
    expect(ecoHindSizes.reduce((a, b) => a + b, 0)).toBe(2686);
    expect(ecoHindFragments[0].leftEnd.type).toBe("5_prime");

    const pvuFragments = simulateDigest(roundtripped, ["PvuII"]);
    const pvuSizes = pvuFragments.map((f) => f.length).sort((a, b) => b - a);
    expect(pvuSizes).toEqual([2364, 322]);
    expect(pvuFragments.every((f) => f.leftEnd.type === "blunt" && f.rightEnd.type === "blunt")).toBe(
      true,
    );

    const bsaFragments = simulateDigest(roundtripped, ["BsaI"]);
    expect(bsaFragments).toHaveLength(1);
    expect(bsaFragments[0].length).toBe(2686);
    expect(bsaFragments[0].leftEnd.length).toBe(4);

    // 4. Dam methylation blocking check on BclI (TGATCA overlaps Dam GATC)
    const puc19WithBclI = insertSequence(roundtripped, 400, "TGATCA");
    const bclSitesDamPlus = findRestrictionSites(puc19WithBclI, {
      enzymeNames: ["BclI"],
      includeBlocked: true,
      methylationOverride: { dam: true, dcm: true, cpg: false },
    });
    expect(bclSitesDamPlus).toHaveLength(1);
    expect(bclSitesDamPlus[0].methylationBlocked).toBe(true);
    expect(bclSitesDamPlus[0].methylationWarnings).toContain("dam");

    // In Dam- E. coli (e.g. JM110 / dam-), BclI cuts cleanly
    const bclSitesDamMinus = findRestrictionSites(puc19WithBclI, {
      enzymeNames: ["BclI"],
      includeBlocked: true,
      methylationOverride: { dam: false, dcm: false, cpg: false },
    });
    expect(bclSitesDamMinus).toHaveLength(1);
    expect(bclSitesDamMinus[0].methylationBlocked).toBe(false);

    // 5. Virtual Ferguson agarose gel across multiple digests
    const gel = simulateAgaroseGel(
      [
        { label: "Uncut", kind: "undigested", construct: roundtripped },
        { label: "EcoRI+HindIII", kind: "digest", construct: roundtripped, enzymes: ["EcoRI", "HindIII"] },
        { label: "PvuII", kind: "digest", construct: roundtripped, enzymes: ["PvuII"] },
        { label: "BsaI", kind: "digest", construct: roundtripped, enzymes: ["BsaI"] },
      ],
      { agarosePercent: 1.2, voltageV: 100, runTimeMin: 45, ladderId: "neb_1kb_plus" },
    );

    expect(gel.lanes).toHaveLength(5); // Ladder + 4 sample lanes
    const pvuLane = gel.lanes.find((l) => l.label === "PvuII")!;
    expect(pvuLane.bands).toHaveLength(2);
    const largePvu = pvuLane.bands.find((b) => b.sizeBp === 2364)!;
    const smallPvu = pvuLane.bands.find((b) => b.sizeBp === 322)!;
    // Ferguson law: smaller fragments migrate farther down the gel
    expect(smallPvu.relativeMigration).toBeGreaterThan(largePvu.relativeMigration);

    // Supercoiled uncut plasmid migrates faster than nicked circular form
    const uncutLane = gel.lanes.find((l) => l.label === "Uncut")!;
    const supercoiled = uncutLane.bands.find((b) => b.conformation === "supercoiled")!;
    const nicked = uncutLane.bands.find((b) => b.conformation === "nicked_circular")!;
    expect(supercoiled.relativeMigration).toBeGreaterThan(nicked.relativeMigration);

    // 6. Publication SVG Circular Map & Virtual Gel Export
    const mapSvg = exportCircularMapSvg(roundtripped, {
      theme: "light",
      enzymes: ["EcoRI", "HindIII", "PvuII", "BsaI"],
    });
    expect(mapSvg.startsWith("<svg")).toBe(true);
    expect(mapSvg.endsWith("</svg>")).toBe(true);
    expect(mapSvg).toContain("pUC19");
    expect(mapSvg).toContain("AmpR");
    expect(mapSvg).toContain("EcoRI");

    const gelSvg = exportGelSvg(gel, {
      theme: "dark",
      title: "pUC19 Diagnostic Digest",
    });
    expect(gelSvg.startsWith("<svg")).toBe(true);
    expect(gelSvg.endsWith("</svg>")).toBe(true);
    expect(gelSvg).toContain("pUC19 Diagnostic Digest");
    expect(gelSvg).toContain("gel-glow");
    expect(gelSvg).toContain("PvuII");
  });

  // =========================================================================
  // Workflow 2: GFP -> BFP (Y66H) Mutagenesis + Sanger Verification
  // =========================================================================
  it("Workflow 2: pET28a-eGFP Q5 Y66H (TAC->CAC) mutagenesis -> semantic diff -> Sanger verification", () => {
    // 1. Design NEB Q5 back-to-back SDM primers for GFP -> BFP (Y66H)
    const sdm = designMutagenesis(PET28A_EGFP_CONSTRUCT, {
      mode: "codon_change",
      cdsFeatureName: "eGFP",
      aaMutation: "Y66H",
      strategy: "q5_back_to_back",
      organism: "ecoli",
      productName: "pET28a-eBFP (Y66H)",
    });

    expect(sdm.strategy).toBe("q5_back_to_back");
    expect(sdm.primers).toHaveLength(2);
    expect(sdm.recommendedTa).toBeGreaterThanOrEqual(50);
    expect(sdm.codonChange).toBeDefined();
    expect(sdm.codonChange!.refAa).toBe("Y");
    expect(sdm.codonChange!.altAa).toBe("H");
    expect(sdm.codonChange!.refCodon).toBe("TAC");
    expect(sdm.codonChange!.altCodon).toBe("CAC");
    expect(sdm.construct.sequence.length).toBe(PET28A_EGFP_CONSTRUCT.sequence.length);

    // Confirm translated eGFP protein now has Histidine at chromophore position
    const wtEgfpFeat = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "eGFP")!;
    const bfpEgfpFeat = sdm.construct.features.find((f) => f.name === "eGFP")!;
    const wtProt = translateFeature(PET28A_EGFP_CONSTRUCT, wtEgfpFeat);
    const bfpProt = translateFeature(sdm.construct, bfpEgfpFeat);
    expect(wtProt.length).toBe(bfpProt.length);
    const residueIdx = sdm.codonChange!.residueNumber - 1;
    expect(wtProt[residueIdx]).toBe("Y");
    expect(bfpProt[residueIdx]).toBe("H");

    // 2. Semantic construct diff confirms exact 1-bp substitution and Y->H missense in eGFP
    const diff = diffConstructs(PET28A_EGFP_CONSTRUCT, sdm.construct);
    expect(diff.identicalSequence).toBe(false);
    expect(diff.lengthDelta).toBe(0);
    expect(diff.sequenceDiffs).toHaveLength(1);
    const egfpMissense = diff.aminoAcidDiffs.find(
      (d) => d.featureName === "eGFP" && d.kind === "missense",
    );
    expect(egfpMissense).toBeDefined();
    expect(egfpMissense!.refAa).toBe("Y");
    expect(egfpMissense!.altAa).toBe("H");

    // 3. Synthesize forward & reverse Sanger .ab1 traces sequenced off the cloned BFP plasmid
    const egfpStart = bfpEgfpFeat.segments[0].start;
    const fwdCore = sdm.construct.sequence.slice(egfpStart - 60, egfpStart + 440);
    const revCore = reverseComplement(
      sdm.construct.sequence.slice(egfpStart + 40, egfpStart + 540),
      false,
    );
    const sangerTraces: Ab1TraceData[] = [
      buildSyntheticSangerTrace("clone1_T7fwd.ab1", "Clone1_T7_Fwd", fwdCore),
      buildSyntheticSangerTrace("clone1_eGFPrev.ab1", "Clone1_eGFP_Rev", revCore),
    ];

    // 4a. Verifying BFP Sanger traces against WT pET28a-eGFP flags Y->H missense mutation
    const vsWt = verifySangerTraces(PET28A_EGFP_CONSTRUCT, sangerTraces);
    expect(vsWt.passed).toBe(false);
    expect(vsWt.status).toBe("mismatches");
    expect(vsWt.impactSummary.missense).toBeGreaterThanOrEqual(1);
    expect(
      vsWt.variants.some(
        (v) =>
          v.impact === "missense" &&
          v.refBase === "T" &&
          v.readBase === "C" &&
          v.aaChange !== undefined &&
          /^Y\d+H$/.test(v.aaChange),
      ),
    ).toBe(true);

    // 4b. Verifying the same Sanger traces against the BFP mutant construct returns "verified" across the sequenced SDM window
    const vsMutant = verifySangerTraces(sdm.construct, sangerTraces, {
      targetIntervals: [{ start: egfpStart - 60, end: egfpStart + 540, label: "eGFP SDM region" }],
    });
    expect(vsMutant.passed).toBe(true);
    expect(vsMutant.status).toBe("verified");
    expect(vsMutant.verificationStatus).toBe("verified");
    expect(vsMutant.variants).toHaveLength(0);
    expect(vsMutant.alignments.every((a) => a.passed)).toBe(true);
  });

  // =========================================================================
  // Workflow 3: Golden Gate BsaI Assembly w/ 1-Click Domestication
  // =========================================================================
  it("Workflow 3: Golden Gate BsaI assembly w/ 1-click domestication -> Potapov >98% -> IDT CSV, NEB protocol & .dna History DAG", () => {
    // 1. Build a coding insert with an internal BsaI site (GGTCTC = Gly-Leu in-frame)
    //    using the authentic eGFP coding sequence with codons GGT-CTC injected cleanly in-frame
    const egfpFeat = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "eGFP")!;
    const rawEgfpCds = extractFeatureSequence(PET28A_EGFP_CONSTRUCT, egfpFeat);
    // Insert a 6-bp Gly-Leu linker encoding an internal BsaI recognition site (GGTCTC) after codon 10
    const cdsWithInternalBsaI =
      rawEgfpCds.slice(0, 30) + "GGTCTC" + rawEgfpCds.slice(30);
    const expectedProtein = translateDna(cdsWithInternalBsaI, { includeStopSymbol: true });

    const insertConstruct = createBaseConstruct({
      id: "part-egfp-bsai-internal",
      name: "eGFP_GL_InternalBsaI",
      sequence: cdsWithInternalBsaI,
      topology: "linear",
      moleculeType: "dsDNA",
    });
    insertConstruct.features.push({
      id: "cds-egfp-gl",
      name: "eGFP_GL",
      type: "CDS",
      segments: [{ start: 0, end: cdsWithInternalBsaI.length }],
      strand: 1,
      color: "#22C55E",
      translationTable: 11,
    });

    // Confirm the raw insert indeed has an internal BsaI site
    expect(
      findRestrictionSites(insertConstruct, { enzymeNames: ["BsaI"] }).length,
    ).toBeGreaterThanOrEqual(1);

    // 2. Run 1-click silent domestication and assert 0 sites remaining & 100% protein identity
    const domResult = domesticateSequence(insertConstruct, {
      enzyme: "BsaI",
      organism: "ecoli",
    });
    expect(domResult.sitesRemoved).toBeGreaterThanOrEqual(1);
    expect(domResult.sitesRemaining).toBe(0);
    expect(domResult.proteinIdentityPreserved).toBe(true);
    expect(domResult.proteinIdentityVerified).toBe(true);
    expect(domResult.mutations.every((m) => m.isSilent)).toBe(true);

    const domProt = translateFeature(
      domResult.domesticatedConstruct,
      domResult.domesticatedConstruct.features[0],
    );
    expect(domProt).toBe(expectedProtein);

    // 3. Score MoClo-style 4-bp overhangs with empirical Potapov/Pryor matrix (>98% fidelity)
    const moCloOverhangs = ["GGAG", "TACT", "AATG", "GCTT"];
    const fidelityReport = scoreGoldenGateOverhangs("BsaI", moCloOverhangs);
    expect(fidelityReport.overallFidelity).toBeGreaterThan(0.98);
    expect(fidelityReport.heatmapMatrix).toHaveLength(4);
    expect(fidelityReport.heatmapMatrix[0]).toHaveLength(4);

    // 4. Assemble multi-part Golden Gate plasmid (domesticated pUC19 backbone + T7 promoter + internal-BsaI insert)
    const promoterConstruct = createBaseConstruct({
      id: "part-t7-prom",
      name: "T7_Promoter_RBS",
      sequence:
        "CGAAATTAATACGACTCACTATAGGGGAATTGTGAGCGGATAACAATTCCCCTCTAGAAATAATTTTGTTTAACTTTAAGAAGGAGATATACC",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    promoterConstruct.features.push({
      id: "feat-t7-part",
      name: "T7 promoter",
      type: "promoter",
      segments: [{ start: 6, end: 25 }],
      strand: 1,
      color: "#F59E0B",
    });

    const ggResult = cloneGoldenGate({
      backbone: { construct: PUC19_CONSTRUCT, start: 460, end: 2686, label: "pUC19_BB" },
      inserts: [
        { construct: promoterConstruct, label: "T7_Promoter_RBS" },
        { construct: insertConstruct, label: "eGFP_GL_InternalBsaI" },
      ],
      enzyme: "BsaI",
      autoDomesticate: true,
      organism: "ecoli",
      productName: "pGG-T7-eGFP",
    });

    expect(ggResult.construct.topology).toBe("circular");
    expect(ggResult.goldenGateReport.overallFidelity).toBeGreaterThan(0.98);
    // All internal BsaI sites in backbone and insert were eliminated silently
    expect(
      findRestrictionSites(ggResult.construct, {
        enzymeNames: ["BsaI"],
        methylationOverride: { dam: false, dcm: false, cpg: false },
      }),
    ).toHaveLength(0);
    // Assembled eGFP_GL CDS preserves 100% protein identity
    const assembledCds = ggResult.construct.features.find((f) => f.name === "eGFP_GL")!;
    expect(assembledCds).toBeDefined();
    expect(translateFeature(ggResult.construct, assembledCds)).toBe(expectedProtein);
    expect(ggResult.primers.length).toBeGreaterThanOrEqual(6); // 2 primers x 3 parts
    expect(ggResult.construct.history.some((h) => h.operation === "golden_gate")).toBe(true);

    // 5. Export IDT primer CSV & NEB Golden Gate bench protocol
    const idtCsv = exportPrimerOrder(ggResult.primerOrders, "idt_bulk_csv");
    const csvLines = idtCsv.trim().split("\n");
    expect(csvLines[0]).toBe("Name,Sequence,Scale,Purification");
    expect(csvLines.length).toBe(ggResult.primerOrders.length + 1);

    const benchProtocol = generateBenchProtocol({
      kind: "golden_gate",
      productName: ggResult.construct.name,
      enzymes: ["BsaI"],
      parts: [
        { name: "pUC19_BB", lengthBp: 2226 },
        { name: "T7_Promoter_RBS", lengthBp: promoterConstruct.sequence.length },
        { name: "eGFP_GL", lengthBp: insertConstruct.sequence.length },
      ],
      primers: ggResult.primers.map((p) => ({ name: p.name, sequence: p.sequence, tm: p.tm })),
      goldenGateFidelity: ggResult.goldenGateReport.overallFidelity,
    });
    expect(benchProtocol).toContain("Golden Gate");
    expect(benchProtocol).toContain("BsaI");
    expect(benchProtocol).toContain("T4 DNA Ligase");
    expect(ggResult.protocolMarkdown).toContain("BsaI");

    // 6. Export assembled plasmid to SnapGene .dna and verify History DAG survives roundtrip
    const exportedDna = writeSnapGene(ggResult.construct, { format: "dna" });
    const reimported = parseSnapGene(exportedDna, "pGG-T7-eGFP.dna");
    expect(reimported.sequence).toBe(ggResult.construct.sequence);
    expect(reimported.history.some((h) => h.operation === "golden_gate")).toBe(true);
    expect(reimported.features.some((f) => f.name === "eGFP_GL")).toBe(true);
  });

  // =========================================================================
  // Workflow 4: Plasmidsaurus Whole-Plasmid Nanopore Verification
  // =========================================================================
  it("Workflow 4: Plasmidsaurus rotated+RC consensus FASTA & noisy FASTQ pileup -> exact pass/fail + frameshift detection", () => {
    // 1. Rotated + reverse-complemented Plasmidsaurus assembled consensus FASTA (exact match -> PASS)
    const rotated = rotateOrigin(PUC19_CONSTRUCT, 913);
    const rcConsensusSeq = reverseComplement(rotated.sequence, false);
    const consensusFastaText = writeFasta(
      createBaseConstruct({
        name: "Plasmidsaurus_pUC19_cloneA",
        sequence: rcConsensusSeq,
        topology: "circular",
      }),
    );
    const parsedFasta = parseFasta(consensusFastaText, "cloneA.fasta");
    expect(parsedFasta).toHaveLength(1);

    const consensusReport = verifyWholePlasmid(PUC19_CONSTRUCT, [
      { id: parsedFasta[0].name, sequence: parsedFasta[0].sequence },
    ]);
    expect(consensusReport.verificationMode).toBe("consensus");
    expect(consensusReport.passed).toBe(true);
    expect(consensusReport.status).toBe("verified");
    expect(consensusReport.coveragePercent).toBe(100);
    expect(consensusReport.variants).toHaveLength(0);

    // 2. Noisy Nanopore FASTQ read pile (16 reads across circular origin, ~1.5% random per-read errors -> noise filtered, PASS)
    const fastqLines: string[] = [];
    for (let i = 0; i < 16; i++) {
      const offset = (i * 173) % PUC19_CONSTRUCT.sequence.length;
      const rotSeq = rotateOrigin(PUC19_CONSTRUCT, offset).sequence;
      const noisySeq = mutateWithDeterministicNoise(rotSeq, 100 + i, 0.015);
      const readSeq = i % 2 === 0 ? noisySeq : reverseComplement(noisySeq, false);
      const qualStr = "I".repeat(readSeq.length); // Q40 Phred+33
      fastqLines.push(`@ont_read_${i + 1}`, readSeq, "+", qualStr);
    }
    const fastqReads = parseFastq(fastqLines.join("\n"));
    expect(fastqReads).toHaveLength(16);

    const nanoporeReads: NanoporeReadInput[] = fastqReads.map((r) => ({
      id: r.id,
      sequence: r.sequence,
      qualities: r.qualities,
    }));
    const pileupPass = verifyWholePlasmid(PUC19_CONSTRUCT, nanoporeReads, {
      minAlleleFraction: 0.35,
      minDepth: 5,
    });
    expect(pileupPass.verificationMode).toBe("read_pile");
    expect(pileupPass.passed).toBe(true);
    expect(pileupPass.status).toBe("verified");
    expect(pileupPass.coveragePercent).toBe(100);
    expect(pileupPass.meanDepth).toBeGreaterThanOrEqual(14);
    expect(pileupPass.variants).toHaveLength(0);

    // 3. Frameshift detection: introduce a 1-bp deletion inside eGFP CDS on pET28a-eGFP
    const egfpFeat = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "eGFP")!;
    const delPos = egfpFeat.segments[0].start + 125; // inside eGFP CDS
    const frameshiftSeq =
      PET28A_EGFP_CONSTRUCT.sequence.slice(0, delPos) +
      PET28A_EGFP_CONSTRUCT.sequence.slice(delPos + 1);
    const rotatedRcFrameshift = reverseComplement(
      frameshiftSeq.slice(1500) + frameshiftSeq.slice(0, 1500),
      false,
    );

    const frameshiftReport = verifyWholePlasmid(PET28A_EGFP_CONSTRUCT, [
      { id: "Plasmidsaurus_cloneB_bad", sequence: rotatedRcFrameshift },
    ]);
    expect(frameshiftReport.passed).toBe(false);
    expect(frameshiftReport.status).toBe("mismatches");
    expect(frameshiftReport.impactSummary.frameshift).toBeGreaterThanOrEqual(1);
    expect(
      frameshiftReport.variants.some(
        (v) => v.type === "deletion" && v.impact === "frameshift",
      ),
    ).toBe(true);
  });

  // =========================================================================
  // Workflow 5: CRISPR SpCas9 + Cas12a Design & Multi-Organism Codon Optimization
  // =========================================================================
  it("Workflow 5: pET28a-eGFP SpCas9 + Cas12a guides w/ pX330_BbsI oligos & human codon optimization avoiding BsaI/BsmBI/EcoRI", () => {
    // 1. SpCas9 guide design targeting eGFP with Doench RS2 scoring & pX330 BbsI duplex oligos
    const spCas9Res = designCrisprGuides(PET28A_EGFP_CONSTRUCT, {
      casEnzyme: "SpCas9",
      targetFeatureName: "eGFP",
      cloningVector: "pX330_BbsI",
      includeBaseEditing: true,
      maxGuides: 10,
    });

    expect(spCas9Res.casEnzyme).toBe("SpCas9");
    expect(spCas9Res.guides.length).toBeGreaterThanOrEqual(5);
    for (const g of spCas9Res.guides) {
      expect(g.spacer).toHaveLength(20);
      expect(/^[ACGT]GG$/.test(g.pam)).toBe(true);
      expect(g.onTargetScore).toBeGreaterThanOrEqual(0);
      expect(g.onTargetScore).toBeLessThanOrEqual(100);
      expect(g.specificityScore).toBeGreaterThanOrEqual(0);
      expect(g.specificityScore).toBeLessThanOrEqual(100);
      expect(g.hasPolyT).toBe(false);
      expect(g.cloningOligos).toBeDefined();
      expect(g.cloningOligos!.forward.startsWith("CACC")).toBe(true);
      expect(g.cloningOligos!.reverse.startsWith("AAAC")).toBe(true);
    }

    // 2. Cas12a (Cpf1) guide design targeting eGFP (5' TTTV PAM, 23-nt spacer)
    const cas12aRes = designCrisprGuides(PET28A_EGFP_CONSTRUCT, {
      casEnzyme: "Cas12a",
      targetFeatureName: "eGFP",
      maxGuides: 10,
    });
    expect(cas12aRes.casEnzyme).toBe("Cas12a");
    expect(cas12aRes.guides.length).toBeGreaterThanOrEqual(1);
    for (const g of cas12aRes.guides) {
      expect(g.spacer).toHaveLength(23);
      expect(/^TTT[ACG]$/.test(g.pam)).toBe(true);
    }

    // 3. Human codon optimization of eGFP CDS avoiding BsaI, BsmBI, and EcoRI
    const egfpFeat = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "eGFP")!;
    const egfpCds = extractFeatureSequence(PET28A_EGFP_CONSTRUCT, egfpFeat);
    // Inject forbidden sites in-frame (EcoRI GAATTC = Glu-Phe, BsaI GGTCTC = Gly-Leu, BsmBI CGTCTC = Arg-Leu)
    const unoptimizedCds =
      egfpCds.slice(0, 30) + "GAATTCGGTCTCCGTCTC" + egfpCds.slice(30);
    const expectedAa = translateDna(unoptimizedCds, { includeStopSymbol: true });

    const opt = optimizeCodons(unoptimizedCds, {
      organism: "human",
      avoidEnzymes: ["BsaI", "BsmBI", "EcoRI"],
      minGcPercent: 35,
      maxGcPercent: 68,
      maxHomopolymer: 5,
      seed: 20260401,
    });

    expect(opt.proteinIdentityVerified).toBe(true);
    expect(translateDna(opt.optimizedSequence, { includeStopSymbol: true })).toBe(expectedAa);
    expect(opt.remainingForbiddenSites).toHaveLength(0);
    expect(opt.optimizedCai).toBeGreaterThan(0.7);
    expect(opt.codonsChanged).toBeGreaterThan(0);

    // Independently verify zero BsaI, BsmBI, or EcoRI cut sites on the optimized DNA
    const optConstruct = createBaseConstruct({
      name: "hOpt_eGFP",
      sequence: opt.optimizedSequence,
      topology: "linear",
    });
    expect(
      findRestrictionSites(optConstruct, {
        enzymeNames: ["BsaI", "BsmBI", "EcoRI"],
        methylationOverride: { dam: false, dcm: false, cpg: false },
      }),
    ).toHaveLength(0);

    // Deterministic reproducibility with identical seed
    const optRepeat = optimizeCodons(unoptimizedCds, {
      organism: "human",
      avoidEnzymes: ["BsaI", "BsmBI", "EcoRI"],
      minGcPercent: 35,
      maxGcPercent: 68,
      maxHomopolymer: 5,
      seed: 20260401,
    });
    expect(optRepeat.optimizedSequence).toBe(opt.optimizedSequence);
  });

  // =========================================================================
  // Workflow 6: Multi-Platform Lab Migration -> Auto-Annotation
  // =========================================================================
  it("Workflow 6: SnapGene (.ftrs + .ini + enzyme .txt) + Benchling ZIP (w/ [[@...]] ELN) + ApE Default_Features.txt -> merge -> autoAnnotate", () => {
    const knownEnzymeNames = REBASE_ENZYMES.map((e) => e.name);

    // Custom lab-specific motifs that are NOT in the default COMMON_FEATURES catalog
    const spyTagMotif = "CGCGGTGTTCCGCACATCGTGATGGTGGATGCCTACAAACGCTACAAG"; // 48 bp SpyTag003-like DNA
    const tevLinkerMotif = "GAAAACCTGTATTTCCAGAGCGGAGGTAGCGGAGGA"; // 36 bp TEV + GS linker

    // 1. SnapGene migration bundle: binary .ftrs + SnapGene.ini + exported NEB enzyme .txt
    const ftrsBytes = writeSnapGeneFtrs([
      {
        name: "Lab_SpyTag003",
        type: "tag",
        sequence: spyTagMotif,
        strand: 1,
        color: "#0EA5E9",
        notes: "Custom lab SpyTag003 covalent catcher tag",
      },
    ]);
    const snapGeneIni = [
      "[EnzymeSets]",
      "GoldenGate_Core=BsaI,BsmBI,BbsI,SapI",
      "[Enzymes]",
      "PreferredSuppliers=NEB,Thermo",
      "UniqueCuttersOnly=true",
      "ShowDamMethylation=true",
      "[Colors]",
      "promoter=#F59E0B",
      "CDS=#6366F1",
    ].join("\n");
    const enzymeSetTxt = ["EcoRI", "HindIII", "BamHI", "NotI", "BsaI-HFv2"].join("\n");

    const sgBundle = migrateFromFiles(
      [
        { relativePath: "SnapGene/customCommonFeatures.ftrs", bytes: ftrsBytes },
        { relativePath: "SnapGene/SnapGene.ini", bytes: encodeUtf8(snapGeneIni) },
        { relativePath: "SnapGene/NEB_Lab_Favorites.txt", bytes: encodeUtf8(enzymeSetTxt) },
      ],
      { source: "snapgene", knownEnzymes: knownEnzymeNames },
    );

    expect(sgBundle.source).toBe("snapgene");
    expect(sgBundle.customFeatures.some((f) => f.name === "Lab_SpyTag003")).toBe(true);
    expect(sgBundle.enzymeSets.length).toBeGreaterThanOrEqual(2);
    expect(sgBundle.preferences?.uniqueCuttersOnly).toBe(true);
    expect(sgBundle.preferences?.preferredSuppliers).toContain("NEB");

    // 2. Benchling ZIP export containing a GenBank plasmid, oligos CSV, and HTML ELN note
    const benchlingPlasmid = createBaseConstruct({
      name: "pLab-SpyTag-Reporter",
      sequence:
        PUC19_CONSTRUCT.sequence.slice(0, 420) +
        spyTagMotif +
        "GGATCC" +
        tevLinkerMotif +
        PUC19_CONSTRUCT.sequence.slice(420),
      topology: "circular",
    });
    const benchlingGb = writeGenBank(benchlingPlasmid);
    const benchlingOligosCsv = [
      "Name,Bases,Melting Temp,Notes",
      "SpyTag_Verify_F,CGCGGTGTTCCGCACATCGT,64.2,Benchling oligo",
      "TEV_Verify_R,TCCTCCGCTACCTCCGCTCT,63.8,Benchling oligo",
    ].join("\n");
    const benchlingHtmlNote = `<html><body><h1>SpyTag Cloning Log</h1><p>Verified construct pLab-SpyTag-Reporter by Sanger sequencing after Golden Gate assembly.</p></body></html>`;

    const benchlingZip = createZipArchive([
      { path: "CloningProject/pLab-SpyTag-Reporter.gb", data: benchlingGb },
      { path: "CloningProject/Oligos.csv", data: benchlingOligosCsv },
      { path: "Notebook/SpyTag_Cloning_Log.html", data: benchlingHtmlNote },
    ]);

    const benchlingBundle = migrateFromFiles(
      [{ relativePath: "benchling-export-2026.zip", bytes: benchlingZip }],
      { source: "auto", knownEnzymes: knownEnzymeNames },
    );

    expect(benchlingBundle.source).toBe("benchling");
    expect(benchlingBundle.constructs).toHaveLength(1);
    expect(benchlingBundle.oligos).toHaveLength(2);
    expect(benchlingBundle.labNotes).toHaveLength(1);
    expect(benchlingBundle.labNotes[0].markdown).toContain("[[@pLab-SpyTag-Reporter]]");
    expect(benchlingBundle.labNotes[0].linkedConstructNames).toContain("pLab-SpyTag-Reporter");

    // 3. ApE Default_Features.txt with Tk named colors
    const apeFeaturesTxt = [
      "# Lab custom ApE features",
      `ApE_TEV_Linker\t${tevLinkerMotif}\tlinker\tcyan\tpink`,
    ].join("\n");

    const apeBundle = migrateFromFiles(
      [{ relativePath: "ApE/Default_Features.txt", bytes: encodeUtf8(apeFeaturesTxt) }],
      { source: "ape", knownEnzymes: knownEnzymeNames },
    );

    expect(apeBundle.source).toBe("ape");
    expect(apeBundle.customFeatures).toHaveLength(1);
    expect(apeBundle.customFeatures[0].name).toBe("ApE_TEV_Linker");
    expect(apeBundle.customFeatures[0].color).toBe("#00FFFF"); // Tk cyan -> hex

    // 4. Sequentially merge all 3 platform bundles into a single pStash vault state
    let vaultState = createEmptyVaultState();
    const mergeSg = mergeMigrationBundle(vaultState, sgBundle, "skip");
    vaultState = mergeSg.mergedState;
    const mergeBench = mergeMigrationBundle(vaultState, benchlingBundle, "skip");
    vaultState = mergeBench.mergedState;
    const mergeApe = mergeMigrationBundle(vaultState, apeBundle, "skip");
    vaultState = mergeApe.mergedState;

    expect(vaultState.constructs).toHaveLength(1);
    expect(vaultState.customFeatures).toHaveLength(2);
    expect(vaultState.enzymeSets.length).toBeGreaterThanOrEqual(2);
    expect(vaultState.oligos).toHaveLength(2);
    expect(vaultState.labNotes).toHaveLength(1);

    // Re-merging SnapGene bundle with conflict="skip" is 100% idempotent
    const idempotentCheck = mergeMigrationBundle(vaultState, sgBundle, "skip");
    expect(idempotentCheck.summary.counts.customFeatures.imported).toBe(0);
    expect(idempotentCheck.summary.counts.customFeatures.skipped).toBe(1);

    // 5. Run autoAnnotateConstruct on an unannotated plasmid using the migrated custom features!
    const unannotatedTarget = createBaseConstruct({
      name: "Unannotated_Fusion_Target",
      sequence: benchlingPlasmid.sequence,
      topology: "circular",
    });
    expect(unannotatedTarget.features).toHaveLength(0);

    const customFeatureTemplates = vaultState.customFeatures
      .filter((f) => f.moleculeType !== "protein")
      .map((f) => ({
        id: f.id,
        name: f.name,
        type: f.type,
        sequence: f.sequence,
        color: f.color,
        strand: f.strand,
        description: f.notes,
      }));

    const annotated = autoAnnotateConstruct(unannotatedTarget, {
      customFeatures: customFeatureTemplates,
      minIdentity: 0.95,
      minCoverage: 0.85,
    });

    const annotatedNames = annotated.construct.features.map((f) => f.name);
    expect(annotatedNames).toContain("Lab_SpyTag003");
    expect(annotatedNames).toContain("ApE_TEV_Linker");
    // Built-in pUC19 backbone features (e.g. AmpR / ori) are annotated simultaneously
    expect(annotatedNames.some((n) => /AmpR/i.test(n))).toBe(true);
  });
});
