import { describe, expect, it } from "vitest";
import { PET28A_EGFP_CONSTRUCT, STARTER_PLASMIDS } from "../fixtures/starter-plasmids";
import { iupacMatches, reverseComplement } from "../sequence/iupac";
import { translateFeature } from "../sequence/translation";
import type { Construct } from "../types/construct";
import { designHdrDonors } from "./hdr";

function makeTestConstruct(
  sequence: string,
  overrides: Partial<Construct> = {},
): Construct {
  return {
    schemaVersion: "1.0.0",
    id: "test-hdr-construct",
    name: "TestHDR",
    description: "Synthetic HDR test construct",
    topology: "linear",
    moleculeType: "dsDNA",
    sequence,
    features: [],
    primers: [],
    history: [],
    alignments: [],
    metadata: {
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sourceFormat: "pstash",
      methylation: { dam: false, dcm: false, cpg: false },
      tags: ["test"],
    },
    ...overrides,
  };
}

/** Check whether `sub` occurs in `host` (allowing circular wrap-around when `circular` is true). */
function containsSequence(host: string, sub: string, circular: boolean): boolean {
  if (sub.length === 0) return true;
  const hay = circular ? host + host : host;
  return hay.includes(sub);
}

describe("CRISPR HDR Donor Template Designer (designHdrDonors)", () => {
  it("designs codon-aware eGFP Y67H and Y66H alias HDR donors on pET28a-eGFP with 100% verified silent blocking", () => {
    const pet28aEgfp =
      STARTER_PLASMIDS.find((p) => p.name.includes("pET28a-eGFP")) ?? PET28A_EGFP_CONSTRUCT;
    const egfpFeature = pet28aEgfp.features.find((f) => f.name === "eGFP")!;
    const hisEgfpFeature = pet28aEgfp.features.find((f) => f.name === "6xHis-eGFP")!;
    const wtEgfpProtein = translateFeature(pet28aEgfp, egfpFeature, {
      includeStopSymbol: true,
      convertStartCodonToM: true,
    });
    const wtHisProtein = translateFeature(pet28aEgfp, hisEgfpFeature, {
      includeStopSymbol: true,
      convertStartCodonToM: true,
    });

    // Exact eGFP numbering: Y67H
    const res67 = designHdrDonors(pet28aEgfp, {
      editMode: "substitution",
      targetFeatureName: "eGFP",
      aaMutation: "Y67H",
      casEnzyme: "SpCas9",
      donorFormat: "ssODN",
      armSymmetry: "asymmetric",
      organism: "ecoli",
      maxDesigns: 8,
    });

    expect(res67.constructId).toBe(pet28aEgfp.id);
    expect(res67.editMode).toBe("substitution");
    expect(res67.refSequence).toBe("T");
    expect(res67.newSequence).toBe("C");
    expect(res67.editPosition).toBe(5130 + 66 * 3);
    expect(res67.editSummary).toContain("Y67H");
    expect(res67.designs.length).toBeGreaterThan(0);

    // Scores sorted descending
    for (let i = 1; i < res67.designs.length; i++) {
      expect(res67.designs[i - 1].score).toBeGreaterThanOrEqual(res67.designs[i].score);
    }

    // Verify every returned design preserves 100% target protein identity across BOTH overlapping CDSs
    let foundSilentPamOrSeed = false;
    for (const d of res67.designs) {
      expect(d.donorSequence).toBe(
        d.leftArmSequence + d.insertedOrEditedCore + d.rightArmSequence,
      );
      expect(d.donorLength).toBe(d.donorSequence.length);
      expect(d.leftArmLength).toBe(d.leftArmSequence.length);
      expect(d.rightArmLength).toBe(d.rightArmSequence.length);
      expect(d.cutToEditDistance).toBeLessThanOrEqual(35);

      // Donor (oriented to forward strand) must appear verbatim inside editedConstructSequence
      const fwdDonor =
        d.donorStrand === "sense"
          ? d.donorSequence
          : reverseComplement(d.donorSequence, false);
      expect(containsSequence(d.editedConstructSequence, fwdDonor, true)).toBe(true);

      // Translate BOTH overlapping CDS features on editedConstructSequence and verify exact Y67H ONLY!
      const editedConstruct: Construct = {
        ...pet28aEgfp,
        sequence: d.editedConstructSequence,
      };
      const editedEgfpProtein = translateFeature(editedConstruct, egfpFeature, {
        includeStopSymbol: true,
        convertStartCodonToM: true,
      });
      const editedHisProtein = translateFeature(editedConstruct, hisEgfpFeature, {
        includeStopSymbol: true,
        convertStartCodonToM: true,
      });

      const expectedEgfp =
        wtEgfpProtein.slice(0, 66) + "H" + wtEgfpProtein.slice(67);
      expect(editedEgfpProtein).toBe(expectedEgfp);

      // 6xHis-eGFP starts at 5070 (20 residues upstream of eGFP at 5130 -> residue 87 = index 86)
      const expectedHis =
        wtHisProtein.slice(0, 86) + "H" + wtHisProtein.slice(87);
      expect(editedHisProtein).toBe(expectedHis);

      if (d.blockingMutation && d.blockingMutation.region !== "none") {
        expect(d.blockingMutation.isSilent).toBe(true);
        expect(d.blockingMutation.proteinIdentityVerified).toBe(true);
        if (d.blockingMutation.region === "pam" || d.blockingMutation.region === "seed") {
          foundSilentPamOrSeed = true;
          expect(d.blockingMutation.codonChange).toBeDefined();
        }
      }
    }
    expect(foundSilentPamOrSeed).toBe(true);

    // wtGFP numbering alias: Y66H resolves to the exact same eGFP Y67H locus with a helpful note
    const res66 = designHdrDonors(pet28aEgfp, {
      editMode: "substitution",
      targetFeatureName: "eGFP",
      aaMutation: "Y66H",
      casEnzyme: "SpCas9",
      organism: "ecoli",
    });

    expect(res66.editPosition).toBe(res67.editPosition);
    expect(res66.refSequence).toBe(res67.refSequence);
    expect(res66.newSequence).toBe(res67.newSequence);
    expect(res66.designs.length).toBe(res67.designs.length);
    expect(res66.warnings.some((w) => /Val2|Y66H|67/i.test(w))).toBe(true);
  });

  it("supports codon-aware AA mutations on reverse-strand (-1) CDS features", () => {
    const lacIFeature = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "lacI")!;
    const wtLacI = translateFeature(PET28A_EGFP_CONSTRUCT, lacIFeature, {
      includeStopSymbol: true,
      convertStartCodonToM: true,
    });
    // Pick residue 10 of lacI and mutate it to Alanine (or Glycine if already A)
    const refAa10 = wtLacI[9];
    const targetAa = refAa10 === "A" ? "G" : "A";

    const res = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "substitution",
      targetFeatureName: "lacI",
      aaMutation: `${refAa10}10${targetAa}`,
      casEnzyme: "SpCas9",
      organism: "ecoli",
    });

    expect(res.designs.length).toBeGreaterThan(0);
    const top = res.designs[0];
    const editedConstruct: Construct = {
      ...PET28A_EGFP_CONSTRUCT,
      sequence: top.editedConstructSequence,
    };
    const editedLacI = translateFeature(editedConstruct, lacIFeature, {
      includeStopSymbol: true,
      convertStartCodonToM: true,
    });
    const expected = wtLacI.slice(0, 9) + targetAa + wtLacI.slice(10);
    expect(editedLacI).toBe(expected);
  });

  it("designs 33 bp HiBiT tag knock-in insertion in Richardson asymmetric ssODN (36/91) and dsDNA (300/300) formats", () => {
    // 33 bp HiBiT tag (VSGWRLFKKIS) inserted immediately before eGFP stop codon (bp 5847)
    const hibitDna = "GTGAGCGGCTGGCGGCTGTTCAAGAAGATTAGC";
    expect(hibitDna).toHaveLength(33);
    const insertPos = 5847; // immediately before TAA stop of eGFP (5847..5850)

    const ssRes = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "insertion",
      editPosition: insertPos,
      newSequence: hibitDna,
      casEnzyme: "SpCas9",
      donorFormat: "ssODN",
      armSymmetry: "asymmetric",
      donorStrand: "auto",
    });

    expect(ssRes.editMode).toBe("insertion");
    expect(ssRes.refSequence).toBe("");
    expect(ssRes.newSequence).toBe(hibitDna);
    expect(ssRes.designs.length).toBeGreaterThan(0);

    for (const d of ssRes.designs) {
      expect(d.donorFormat).toBe("ssODN");
      // Richardson 2016 non-target strand: same strand as SpCas9 spacer
      expect(d.donorStrand).toBe(d.guide.strand === 1 ? "sense" : "antisense");
      // Richardson 2016 geometry: 36 nt PAM-distal (5' left arm) / 91 nt PAM-proximal (3' right arm)
      expect(d.leftArmLength).toBe(36);
      expect(d.rightArmLength).toBe(91);
      expect(d.insertedOrEditedCore).toBe(
        d.donorStrand === "sense" ? hibitDna : reverseComplement(hibitDna, false),
      );
      expect(d.donorSequence).toBe(
        d.leftArmSequence + d.insertedOrEditedCore + d.rightArmSequence,
      );
      expect(d.donorLength).toBe(36 + 33 + 91);
      expect(d.editedConstructSequence.length).toBe(
        PET28A_EGFP_CONSTRUCT.sequence.length + 33,
      );

      // Verify genotyping amplicon length reflects +33 bp knock-in
      if (d.genotypingPrimers) {
        expect(d.genotypingPrimers.hdrAmpliconLength).toBe(
          d.genotypingPrimers.wtAmpliconLength + 33,
        );
      }
    }

    // dsDNA format with default 300/300 homology arms
    const dsRes = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "insertion",
      editPosition: insertPos,
      newSequence: hibitDna,
      casEnzyme: "SpCas9",
      donorFormat: "dsDNA",
    });

    expect(dsRes.donorFormat).toBe("dsDNA");
    expect(dsRes.designs.length).toBeGreaterThan(0);
    const topDs = dsRes.designs[0];
    expect(topDs.donorFormat).toBe("dsDNA");
    expect(topDs.donorStrand).toBe("sense");
    expect(topDs.leftArmLength).toBe(300);
    expect(topDs.rightArmLength).toBe(300);
    expect(topDs.insertedOrEditedCore).toBe(hibitDna);
    expect(topDs.donorSequence).toBe(
      topDs.leftArmSequence + topDs.insertedOrEditedCore + topDs.rightArmSequence,
    );
    expect(topDs.donorLength).toBe(633);
    expect(containsSequence(topDs.editedConstructSequence, topDs.donorSequence, true)).toBe(true);

    // Symmetric ssODN > 200 nt should emit Ultramer length warning
    const longSsRes = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "insertion",
      editPosition: insertPos,
      newSequence: hibitDna,
      donorFormat: "ssODN",
      armSymmetry: "symmetric",
      leftArmLength: 90,
      rightArmLength: 90,
    });
    expect(longSsRes.designs.length).toBeGreaterThan(0);
    expect(longSsRes.designs[0].donorLength).toBe(213);
    expect(
      longSsRes.designs[0].warnings.some((w) => /200 nt|Ultramer/i.test(w)),
    ).toBe(true);
  });

  it("supports precise deletion edit mode with exact sequence removal and amplicon delta", () => {
    const delPos = 5400;
    const delLen = 15;
    const expectedDeleted = PET28A_EGFP_CONSTRUCT.sequence.slice(delPos, delPos + delLen);

    const res = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "deletion",
      editPosition: delPos,
      refLength: delLen,
      casEnzyme: "SpCas9",
      donorFormat: "ssODN",
      armSymmetry: "symmetric",
      leftArmLength: 55,
      rightArmLength: 55,
    });

    expect(res.editMode).toBe("deletion");
    expect(res.refSequence).toBe(expectedDeleted);
    expect(res.newSequence).toBe("");
    expect(res.designs.length).toBeGreaterThan(0);

    const top = res.designs[0];
    expect(top.insertedOrEditedCore).toBe("");
    expect(top.donorSequence).toBe(top.leftArmSequence + top.rightArmSequence);
    expect(top.donorLength).toBe(110);
    expect(top.editedConstructSequence.length).toBe(
      PET28A_EGFP_CONSTRUCT.sequence.length - delLen,
    );
    expect(top.genotypingPrimers).toBeDefined();
    expect(top.genotypingPrimers!.hdrAmpliconLength).toBe(
      top.genotypingPrimers!.wtAmpliconLength - delLen,
    );
  });

  it("recognizes when the user edit itself disrupts the guide PAM (region === 'edit_disrupts_pam')", () => {
    // Construct a deterministic linear sequence with a clear SpCas9 guide whose PAM is TGG at [150, 153)
    const leftFlank =
      "ATGCGTACGTTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCG" +
      "TTGCATGCAATGCATGCAATGCATGCAATGCATGCAATGCATGCAATGCATGCAATGC" +
      "GCTAGCTAGCGCTAGCTAGCGCTAGCTAGC"; // 146 bp
    // Spacer (20 bp) ending at 150? Let's make exact coordinates:
    const prefix130 = leftFlank.slice(0, 130);
    const spacer20 = "GACTACGTAGCTACGATCGA"; // [130..150), GC=50%, no TTTT
    const pam = "TGG"; // [150..153), G at 151 and 152
    const suffix =
      "CTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGA" +
      "TCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAG" +
      "CATCGATCGTAGCTAGCATCGATCGTAGCT";
    const fullSeq = prefix130 + spacer20 + pam + suffix;
    const construct = makeTestConstruct(fullSeq);

    // Mutate PAM position 151 (G -> A), turning TGG -> TAG (no longer matches NGG!)
    const res = designHdrDonors(construct, {
      editMode: "substitution",
      editPosition: 151,
      refLength: 1,
      newSequence: "A",
      casEnzyme: "SpCas9",
      maxCutDistance: 10,
      maxDesigns: 10,
    });

    const targetGuideDesign = res.designs.find(
      (d) => d.guide.start === 130 && d.guide.strand === 1,
    );
    expect(targetGuideDesign).toBeDefined();
    expect(targetGuideDesign!.blockingMutation).toBeDefined();
    expect(targetGuideDesign!.blockingMutation!.region).toBe("edit_disrupts_pam");
    expect(targetGuideDesign!.blockingMutation!.isSilent).toBe(true);
    expect(targetGuideDesign!.blockingMutation!.proteinIdentityVerified).toBe(true);

    // Confirm no extra base beyond bp 151 was altered!
    const expectedEdited = fullSeq.slice(0, 151) + "A" + fullSeq.slice(152);
    expect(targetGuideDesign!.editedConstructSequence).toBe(expectedEdited);
  });

  it("handles circular origin wrap-around edits, guides, homology arms, and amplicon windows", () => {
    // 400 bp circular plasmid with an SpCas9 PAM site right across the origin
    const blockA = "CGTACGATCGTAGCATCGATCGTAGCTAGCATCGATCGTAGCATCGATCA"; // 50 bp
    const blockB = "TGCAATGCATGCTAGCTAGCATGCATGCTAGCTAGCATGCATGCTAGCTA"; // 50 bp
    const coreSeq = (blockA + blockB).repeat(4); // 400 bp
    // Place an explicit SpCas9 +1 spacer at [380..400) and PAM "AGG" at [0..3) wrapping across origin!
    const spacerAtEnd = "GACTACGTAGCTACGATCGA"; // 20 bp at 380..400 -> cut at 397!
    const circSeq = "AGG" + coreSeq.slice(3, 380) + spacerAtEnd;
    expect(circSeq).toHaveLength(400);

    const circularConstruct = makeTestConstruct(circSeq, {
      name: "MiniCirc",
      topology: "circular",
    });

    // 1. Edit right after origin (bp 1 -> T), where left homology arm wraps around origin into [310..400)!
    const resNearOrigin = designHdrDonors(circularConstruct, {
      editMode: "substitution",
      editPosition: 1,
      refLength: 1,
      newSequence: "T",
      casEnzyme: "SpCas9",
      donorFormat: "ssODN",
      armSymmetry: "symmetric",
      leftArmLength: 50,
      rightArmLength: 50,
      maxCutDistance: 10,
    });

    expect(resNearOrigin.designs.length).toBeGreaterThan(0);
    const wrapGuideDesign = resNearOrigin.designs.find(
      (d) => d.guide.start === 380 && d.guide.strand === 1,
    );
    expect(wrapGuideDesign).toBeDefined();
    // Cut at 397, edit at [1, 2]: shortest circular distance across origin (397 -> 398 -> 399 -> 0 -> 1) = 4 bp
    expect(wrapGuideDesign!.cutToEditDistance).toBe(4);
    expect(wrapGuideDesign!.signedCutOffset).toBe(-4);
    expect(wrapGuideDesign!.blockingMutation?.region).toBe("edit_disrupts_pam");
    expect(wrapGuideDesign!.leftArmLength).toBe(50);
    expect(wrapGuideDesign!.rightArmLength).toBe(50);
    expect(wrapGuideDesign!.donorSequence).toBe(
      wrapGuideDesign!.leftArmSequence +
        wrapGuideDesign!.insertedOrEditedCore +
        wrapGuideDesign!.rightArmSequence,
    );
    // Verify wrapped left arm matches end of circular sequence + base 0
    const fwdDonor =
      wrapGuideDesign!.donorStrand === "sense"
        ? wrapGuideDesign!.donorSequence
        : reverseComplement(wrapGuideDesign!.donorSequence, false);
    expect(
      containsSequence(wrapGuideDesign!.editedConstructSequence, fwdDonor, true),
    ).toBe(true);
    expect(wrapGuideDesign!.hdrAmpliconWindow.length).toBe(250);
    expect(
      containsSequence(
        wrapGuideDesign!.editedConstructSequence,
        wrapGuideDesign!.hdrAmpliconWindow,
        true,
      ),
    ).toBe(true);

    // 2. Edit that ITSELF wraps across the origin: [398, 402) (4 bp -> 4 bp)
    const resSpanOrigin = designHdrDonors(circularConstruct, {
      editMode: "substitution",
      editPosition: 398,
      refLength: 4,
      newSequence: "CCTT",
      casEnzyme: "SpCas9",
      donorFormat: "ssODN",
      armSymmetry: "symmetric",
      leftArmLength: 40,
      rightArmLength: 40,
      maxCutDistance: 10,
    });
    expect(resSpanOrigin.designs.length).toBeGreaterThan(0);
    const topSpan = resSpanOrigin.designs[0];
    expect(topSpan.donorSequence).toBe(
      topSpan.leftArmSequence + topSpan.insertedOrEditedCore + topSpan.rightArmSequence,
    );
    const fwdSpanDonor =
      topSpan.donorStrand === "sense"
        ? topSpan.donorSequence
        : reverseComplement(topSpan.donorSequence, false);
    expect(containsSequence(topSpan.editedConstructSequence, fwdSpanDonor, true)).toBe(true);
  });

  it("detects diagnostic RFLP restriction site gain (EcoRI GAATTC) and loss accurately", () => {
    // Build sequence with GAATTA near a SpCas9 guide; substituting A->C creates EcoRI (GAATTC)
    const flankA =
      "CTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCG" +
      "TGCAATGCATGCTAGCTAGCATGCATGCTAGCTAGCATGCATGCTAGCTAGCATGCATGCTAGCTAGCATGCATGCT"; // 154 bp
    const targetRegion = "GAATTAGACTACGTAGCTACGATCGATGG"; // GAATTA at offset 0, PAM TGG at offset 26
    const flankB =
      "CTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCG" +
      "TGCAATGCATGCTAGCTAGCATGCATGCTAGCTAGCATGCATGCTAGCTAGCATGCATGCTAGCTAGCATGCATGCT";
    const wtSeq = flankA + targetRegion + flankB;
    const construct = makeTestConstruct(wtSeq);

    // Gain EcoRI: mutate GAATTA -> GAATTC at flankA.length + 5
    const gainRes = designHdrDonors(construct, {
      editMode: "substitution",
      editPosition: flankA.length + 5,
      refLength: 1,
      newSequence: "C",
      casEnzyme: "SpCas9",
      preventRecutting: false,
      maxCutDistance: 35,
    });

    expect(gainRes.designs.length).toBeGreaterThan(0);
    const ecoGain = gainRes.designs[0].rflpChanges.find(
      (r) => r.enzyme === "EcoRI" && r.site === "GAATTC" && r.change === "gained",
    );
    expect(ecoGain).toBeDefined();
    expect(ecoGain!.position).toBe(flankA.length);

    // Loss of EcoRI: start with GAATTC and mutate C->A
    const ecoConstruct = makeTestConstruct(
      flankA + "GAATTCGACTACGTAGCTACGATCGATGG" + flankB,
    );
    const lossRes = designHdrDonors(ecoConstruct, {
      editMode: "substitution",
      editPosition: flankA.length + 5,
      refLength: 1,
      newSequence: "A",
      casEnzyme: "SpCas9",
      preventRecutting: false,
      maxCutDistance: 35,
    });

    expect(lossRes.designs.length).toBeGreaterThan(0);
    const ecoLoss = lossRes.designs[0].rflpChanges.find(
      (r) => r.enzyme === "EcoRI" && r.site === "GAATTC" && r.change === "lost",
    );
    expect(ecoLoss).toBeDefined();
    expect(ecoLoss!.position).toBe(flankA.length);
  });

  it("designs valid flanking genotyping PCR primers and ~250 bp hdrAmpliconWindow", () => {
    const res = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "substitution",
      targetFeatureName: "eGFP",
      aaMutation: "Y67H",
      casEnzyme: "SpCas9",
      designGenotypingPrimers: true,
      maxDesigns: 5,
    });

    expect(res.designs.length).toBeGreaterThan(0);
    const top = res.designs[0];

    // Check ~250 bp hdrAmpliconWindow
    expect(top.hdrAmpliconWindow.length).toBe(250);
    expect(
      containsSequence(top.editedConstructSequence, top.hdrAmpliconWindow, true),
    ).toBe(true);

    // Check flanking genotyping PCR primers
    expect(top.genotypingPrimers).toBeDefined();
    const gp = top.genotypingPrimers!;
    expect(gp.forward.length).toBeGreaterThanOrEqual(18);
    expect(gp.reverse.length).toBeGreaterThanOrEqual(18);
    expect(gp.forwardTm).toBeGreaterThan(45);
    expect(gp.reverseTm).toBeGreaterThan(45);
    expect(gp.wtAmpliconLength).toBeGreaterThanOrEqual(180);
    expect(gp.hdrAmpliconLength).toBe(gp.wtAmpliconLength);
    // Forward primer binds WT and edited construct identically; reverse binds RC identically
    expect(containsSequence(PET28A_EGFP_CONSTRUCT.sequence, gp.forward, true)).toBe(true);
    expect(
      containsSequence(
        PET28A_EGFP_CONSTRUCT.sequence,
        reverseComplement(gp.reverse, false),
        true,
      ),
    ).toBe(true);
    expect(containsSequence(top.editedConstructSequence, gp.forward, true)).toBe(true);
    expect(
      containsSequence(
        top.editedConstructSequence,
        reverseComplement(gp.reverse, false),
        true,
      ),
    ).toBe(true);
  });

  it("supports Cas12a (5'-PAM TTTV) with opposite non-target strand and cas12a_default cloning oligos", () => {
    // Construct a sequence with both +1 (TTTC) and -1 (GAAA = RC of TTTC) Cas12a PAMs flanking bp 180
    const pad = "CGATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGCTAGCATCGATCGTAGC"; // 62 bp
    const prefix = (pad + pad + pad).slice(0, 155);
    // +1 Cas12a site: [PAM TTTC at 155..159][23 bp spacer at 159..182], cut at 159 + 18 = 177 (3 bp from edit at 180)
    const fwdPamAndSpacer = "TTTC" + "GACTACGTAGCTACGATCGACTG"; // 27 bp -> ends at 182
    // -1 Cas12a site: [23 bp RC spacer at 176..199][RC PAM GAAA at 199..203], cut at 199 - 18 = 181 (1 bp from edit at 180)
    const revTailAndPam = "CATCGATCGTAGCTAGC" + "GAAA"; // 17 + 4 = 21 bp -> ends at 203
    const suffix = (pad + pad + pad).slice(0, 180);
    const cas12aConstruct = makeTestConstruct(
      prefix + fwdPamAndSpacer + revTailAndPam + suffix,
      { name: "Cas12aTest" },
    );

    const res = designHdrDonors(cas12aConstruct, {
      editMode: "substitution",
      editPosition: 180,
      refLength: 1,
      newSequence: "A",
      casEnzyme: "Cas12a",
      donorFormat: "ssODN",
      armSymmetry: "asymmetric",
      cloningVector: "cas12a_default",
      maxCutDistance: 35,
    });

    expect(res.casEnzyme).toBe("Cas12a");
    expect(res.designs.length).toBeGreaterThanOrEqual(2);
    expect(res.designs.some((d) => d.guide.strand === 1)).toBe(true);
    expect(res.designs.some((d) => d.guide.strand === -1)).toBe(true);

    for (const d of res.designs) {
      expect(iupacMatches("TTTV", d.guide.pam)).toBe(true);
      // 5'-PAM Cas12a non-target strand is opposite to spacer strand
      expect(d.donorStrand).toBe(d.guide.strand === 1 ? "antisense" : "sense");
      expect(d.leftArmLength).toBe(36);
      expect(d.rightArmLength).toBe(91);
      expect(d.donorSequence).toBe(
        d.leftArmSequence + d.insertedOrEditedCore + d.rightArmSequence,
      );
      expect(d.guide.cloningOligos?.vector).toBe("pY010_BsmBI");
    }
  });

  it("warns and sets region='none' when overlapping dual-frame CDS blocks all silent PAM/seed substitutions", () => {
    // Construct a short locus where a +1 SpCas9 guide has PAM=TGG (Trp, invariant!) and seed=ATG ATG ATG (Met, invariant!)
    // so neither PAM nor proximal seed has any synonymous substitution in frame 0.
    const prefix = "GCTAGCTAGCGCTAGCTAGCGCTAGCTAGCGCTAGCTAGCGCTAGCTAGCGCTAGCTAGC"; // 60 bp
    // Frame-0 CDS starting at 60:
    // 12 bases before spacer, then 20 bp spacer ending with "ATGATGATG" (3 Met = invariant!), then "TGG" (Trp = invariant!)
    // Spacer = "GACTACGTAGCT" (12 bp) + "ATGATGAT" (wait: let's align codons cleanly!)
    // Codon-aligned: [60..72]=4 codons, [72..92]: let's start spacer at 71 so [72..90]=6 codons, [90..93]=TGG (PAM at 91..94 -> wait!)
    // Easier: put PAM TGG at [90..93) (codon = TGG = Trp, single codon!).
    // Then spacer is [70..90) (20 bp): last 9 bp [81..90) are 3 codons = ATG ATG ATG (Met, single codon each!).
    //Wait: seed is positions 1..8 from PAM = [82..90), all inside ATG ATG ATG (positions 81..90)!
    // Every base of [81..90) is ATG (Met, invariant!) and [90..93) is TGG (Trp, invariant!).
    const cdsStart = 60;
    const beforeSpacer = "GCTGCTGCCG"; // 10 bp -> [60..70)
    // Wait: [60..72) is 12 bp = 4 codons. Spacer starts at 70:
    // pos 70,71 = "GC" (completes codon 4: G,C + ?). Let's make [60..81) = 21 bp (7 codons)!
    // 21 bp: 10 bp before spacer ("GCTGCTGCCG") + 11 bp inside spacer ("CTGCTGCTGCG") = 21 bp (multiple of 3!).
    // Then [81..90) = "ATGATGATG" (9 bp = 3 Met codons, inside spacer [70..90)!).
    // Wait: 11 + 9 = 20 bp spacer! Spacer = "CTGCTGCTGCGATGATGATG" (20 bp, GC=55%, no TTTT!).
    // And PAM [90..93) = "TGG" (1 Trp codon!).
    // Let's check positions [82..90) = seed 1..8:
    // 89=G(ATG), 88=T(ATG), 87=A(ATG), 86=G(ATG), 85=T(ATG), 84=A(ATG), 83=G(ATG), 82=T(ATG) -> ALL 8 bases are in ATG codons (Met has ONLY 1 codon)!
    // And PAM [90..93) = TGG (Trp has ONLY 1 codon)!
    // Edit at pos 72 (far enough inside spacer, outside seed 1..8, 15 bp from cut at 87):
    const cdsBody = "GCTGCTGCCG" + "CTGCTGCTGCGATGATGATG" + "TGG" + "GCTGCTGCTGCTGCTGCTGCTGCTGCTGCTGCTGCTGCTGCTTAG";
    const suffix = "CGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGAT";
    const fullSeq = prefix + cdsBody + suffix;

    const invariantConstruct = makeTestConstruct(fullSeq, {
      features: [
        {
          id: "inv-cds",
          name: "InvariantCDS",
          type: "CDS",
          segments: [{ start: cdsStart, end: cdsStart + cdsBody.length }],
          strand: 1,
          color: "#22C55E",
          translationTable: 1,
        },
      ],
    });

    const res = designHdrDonors(invariantConstruct, {
      editMode: "substitution",
      editPosition: 72,
      refLength: 1,
      newSequence: "A", // G->A inside codon 5, outside seed 1..8 and PAM
      casEnzyme: "SpCas9",
      maxCutDistance: 20,
      maxDesigns: 20,
    });

    const invGuide = res.designs.find(
      (d) => d.guide.start === 70 && d.guide.strand === 1,
    );
    expect(invGuide).toBeDefined();
    expect(invGuide!.blockingMutation?.region).toBe("none");
    expect(invGuide!.blockingMutation?.isSilent).toBe(false);
    expect(invGuide!.warnings.some((w) => /No silent PAM/i.test(w))).toBe(true);
  });

  it("gracefully handles non-DNA, too-short, and invalid inputs with clear warnings", () => {
    const rnaConstruct = makeTestConstruct("AUGC".repeat(30), {
      moleculeType: "RNA",
    });
    const rnaRes = designHdrDonors(rnaConstruct, {
      editMode: "substitution",
      editPosition: 20,
      newSequence: "G",
    });
    expect(rnaRes.designs).toHaveLength(0);
    expect(rnaRes.warnings.some((w) => /DNA construct/i.test(w))).toBe(true);

    const proteinConstruct = makeTestConstruct("MVSKGEELFTGVVPILVELD".repeat(5), {
      moleculeType: "protein",
    });
    const protRes = designHdrDonors(proteinConstruct, {
      editMode: "substitution",
      editPosition: 10,
      newSequence: "A",
    });
    expect(protRes.designs).toHaveLength(0);
    expect(protRes.warnings.some((w) => /DNA construct/i.test(w))).toBe(true);

    const shortConstruct = makeTestConstruct("ACGT".repeat(10)); // 40 bp < 60
    const shortRes = designHdrDonors(shortConstruct, {
      editMode: "substitution",
      editPosition: 10,
      newSequence: "G",
    });
    expect(shortRes.designs).toHaveLength(0);
    expect(shortRes.warnings.some((w) => /too short/i.test(w))).toBe(true);

    // No-op substitution
    const noopRes = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "substitution",
      editPosition: 5130,
      refLength: 1,
      newSequence: PET28A_EGFP_CONSTRUCT.sequence[5130],
    });
    expect(noopRes.designs).toHaveLength(0);
    expect(noopRes.warnings.some((w) => /No-op/i.test(w))).toBe(true);

    // Invalid AA mutation notation
    const badAaRes = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "substitution",
      targetFeatureName: "eGFP",
      aaMutation: "not-a-mutation",
    });
    expect(badAaRes.designs).toHaveLength(0);
    expect(badAaRes.warnings.some((w) => /Invalid amino-acid/i.test(w))).toBe(true);
  });

  it("supports explicit donorStrand override, preventRecutting=false, and PAM-relaxed SpRY", () => {
    const res = designHdrDonors(PET28A_EGFP_CONSTRUCT, {
      editMode: "substitution",
      targetFeatureName: "eGFP",
      aaMutation: "Y67H",
      casEnzyme: "SpRY",
      donorFormat: "ssODN",
      armSymmetry: "symmetric",
      donorStrand: "antisense",
      leftArmLength: 45,
      rightArmLength: 55,
      preventRecutting: false,
      designGenotypingPrimers: false,
      maxDesigns: 5,
    });

    expect(res.casEnzyme).toBe("SpRY");
    expect(res.designs.length).toBe(5);
    for (const d of res.designs) {
      expect(iupacMatches("NRN", d.guide.pam)).toBe(true);
      expect(d.donorStrand).toBe("antisense");
      expect(d.leftArmLength).toBe(45);
      expect(d.rightArmLength).toBe(55);
      expect(d.donorSequence).toBe(
        d.leftArmSequence + d.insertedOrEditedCore + d.rightArmSequence,
      );
      expect(d.blockingMutation).toBeUndefined();
      expect(d.genotypingPrimers).toBeUndefined();
    }
  });
});
