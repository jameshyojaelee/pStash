import { describe, expect, it } from "vitest";
import { STARTER_PLASMIDS } from "../fixtures/starter-plasmids";
import { iupacMatches, reverseComplement } from "../sequence/iupac";
import { translateFeature } from "../sequence/translation";
import type { Construct, Feature } from "../types/index";
import { BASE_EDITOR_PRESETS, designBaseEditing } from "./base-editing";

const egfp = STARTER_PLASMIDS.find((p) => p.name === "pET28a-eGFP")!;
const puc = STARTER_PLASMIDS.find((p) => p.name === "pUC19")!;
const reporter = egfp.features.find((f) => f.name === "eGFP")!;
const cds: Feature = {
  id: "cds", name: "test", type: "CDS", strand: 1, color: "#000000",
  segments: [{ start: 0, end: 21 }],
};

function linear(sequence: string, features: Feature[] = []): Construct {
  return { ...egfp, sequence, features, topology: "linear" };
}

const cRich = "AAACACACAA" + "TATATATATA" + "TGG";
const editC = { mode: "dna_substitution", editPosition: 5, altBase: "T", editorPreset: "BE4max" } as const;

describe("mutation-first base editing", () => {
  it("resolves the GFP alias only on a reference mismatch and edits TAC to CAC", () => {
    const options = { mode: "aa_mutation", targetFeatureName: "eGFP" } as const;
    const direct = designBaseEditing(egfp, { ...options, aaMutation: "Y67H" });
    const alias = designBaseEditing(egfp, { ...options, aaMutation: "Y66H" });
    expect(direct.feasible).toBe(true);
    expect(alias.candidates).toEqual(direct.candidates);
    expect(alias.warnings.join(" ")).toMatch(/Y66H.*Y67H/);
    expect(direct.warnings.join(" ")).not.toContain("wtGFP");
    expect(egfp.sequence.slice(5328, 5331)).toBe("TAC");
    for (const c of direct.candidates) {
      expect(c).toMatchObject({
        editorClass: "ABE", targetConstructPosition: 5328, targetAaChange: "Y67H",
        targetRefBase: "A", targetEditedBase: "G", targetStrandEdit: "T->C", guide: { strand: -1 },
      });
      expect(c.editedConstructSequence.slice(5328, 5331)).toBe("CAC");
      expect(c.guide.start + c.guide.spacer.length - c.targetSpacerPosition).toBe(5328);
      expect(iupacMatches(BASE_EDITOR_PRESETS[c.editorId].pam, c.guide.pam)).toBe(true);
      expect(c.targetSpacerPosition).toBeGreaterThanOrEqual(c.windowStart);
      expect(c.targetSpacerPosition).toBeLessThanOrEqual(c.windowEnd);
    }
  });

  it("introduces Q184* by a single CBE substitution on the selected reporter", () => {
    const r = designBaseEditing(egfp, { mode: "aa_mutation", targetFeatureName: "egfp", aaMutation: "Q184*" });
    expect(r.feasible).toBe(true);
    expect(egfp.sequence.slice(5679, 5682)).toBe("CAG");
    for (const c of r.candidates) {
      expect(c).toMatchObject({ targetAaChange: "Q184*", editorClass: "CBE", targetStrandEdit: "C->T" });
      expect(c.editedConstructSequence.slice(5679, 5682)).toBe("TAG");
    }
  });

  it.each(["Y67F", "Y67K"])("explains the unavailable single transition for %s", (aaMutation) => {
    const r = designBaseEditing(egfp, { mode: "aa_mutation", targetFeatureName: "eGFP", aaMutation });
    expect(r).toMatchObject({ feasible: false, suggestedFallback: "hdr", candidates: [] });
    expect(r.infeasibilityReason).toMatch(/TAC.*transversion.*multi-base/);
  });

  it.each(["Y67Y", "Y0H", "Y400H", "A67H", "Y67?", "67H"])("rejects invalid or unchanged %s", (aaMutation) => {
    const r = designBaseEditing(egfp, { mode: "aa_mutation", targetFeatureName: "eGFP", aaMutation });
    expect(r.feasible).toBe(false);
    expect(r.warnings).toContain(r.infeasibilityReason);
  });

  it.each([
    ["C", "T", "CBE", 1], ["G", "A", "CBE", -1],
    ["A", "G", "ABE", 1], ["T", "C", "ABE", -1],
  ] as const)("maps forward %s->%s to the correct editor and strand", (ref, altBase, editorClass, strand) => {
    const editable = editorClass === "CBE" ? "C" : "A";
    const spacer = "TTTTG" + editable + "TATATATATATATA";
    const site = spacer + "TGG";
    const sequence = strand === 1 ? site : reverseComplement(site, false);
    const editPosition = strand === 1 ? 5 : 17;
    const r = designBaseEditing({ ...linear(sequence), moleculeType: "ssDNA" }, {
      mode: "dna_substitution", editPosition, altBase,
      editorPreset: editorClass === "CBE" ? "BE4max" : "ABE8e",
      cloningVector: "lentiCRISPRv2_BsmBI",
    });
    expect(sequence[editPosition]).toBe(ref);
    expect(r.candidates).toHaveLength(1);
    const [c] = r.candidates;
    expect(c).toMatchObject({
      editorClass, targetStrandEdit: `${ref}->${altBase}`, targetSpacerPosition: 6,
      targetConstructPosition: editPosition, targetRefBase: editable,
      guide: {
        strand, spacer, pam: "TGG", hasPolyT: true, specificityScore: 100,
        gcPercent: editorClass === "CBE" ? 10 : 5,
        cloningOligos: {
          vector: "lentiCRISPRv2_BsmBI", forward: "CACCG" + spacer,
          reverse: "AAAC" + reverseComplement(spacer, false) + "C",
        },
      },
    });
    expect(c.editedConstructSequence).toBe(sequence.slice(0, editPosition) + altBase + sequence.slice(editPosition + 1));
    expect(c.guide.onTargetScore).toBeGreaterThan(0);
  });

  it.each([["A", "T"], ["C", "G"]] as const)("rejects transversion %s->%s before PAM search", (ref, altBase) => {
    const r = designBaseEditing(linear(ref), { ...editC, editPosition: 0, altBase });
    expect(r).toMatchObject({ feasible: false, suggestedFallback: "hdr", candidates: [] });
    expect(r.infeasibilityReason).toMatch(/transversion.*CBE.*ABE.*HDR.*Prime Editing/i);
  });

  it("distinguishes invalid inputs, incompatible editors and missing PAMs", () => {
    const template = linear(cRich);
    for (const moleculeType of ["RNA", "protein"] as const) {
      expect(designBaseEditing({ ...template, moleculeType }, editC).infeasibilityReason).toMatch(/DNA/);
    }
    expect(designBaseEditing(linear(""), editC).infeasibilityReason).toMatch(/non-empty/);
    for (const editPosition of [-1, 1.1, cRich.length, undefined]) {
      expect(designBaseEditing(template, { ...editC, editPosition }).infeasibilityReason).toMatch(/position/);
    }
    expect(designBaseEditing(template, { ...editC, altBase: "C" }).infeasibilityReason).toMatch(/already/);
    expect(designBaseEditing(template, { ...editC, editorPreset: "ABE8e" }).infeasibilityReason).toMatch(/CBE/);
    expect(designBaseEditing(template, { mode: "knockout_stop" }).infeasibilityReason).toMatch(/coding/);
    const missing = designBaseEditing(linear(cRich.slice(0, -1)), editC);
    expect(missing).toMatchObject({ feasible: false, suggestedFallback: "hdr" });
    expect(missing.infeasibilityReason).toMatch(/PAM.*window/);
  });
});

describe("editor windows, ranking and local specificity", () => {
  it("separates core from fringe, filters only the disruptive core and edits the target alone", () => {
    const template = linear(cRich, [cds]);
    const [wide] = designBaseEditing(template, editC).candidates;
    const narrow = { ...editC, editorPreset: "YE1-BE4max" } as const;
    const [precise] = designBaseEditing(template, narrow).candidates;
    expect(wide).toMatchObject({
      nonSilentBystanderCount: 2, silentBystanderCount: 0, purityScore: 44, cleanEdit: false,
      bystanders: [
        { spacerPosition: 4, inCoreWindow: true, impact: "missense", aaChange: "H2Y" },
        { spacerPosition: 8, inCoreWindow: true, impact: "missense", aaChange: "T3I" },
      ],
    });
    expect(precise).toMatchObject({ nonSilentBystanderCount: 0, purityScore: 84, cleanEdit: true });
    expect(precise.bystanders.map((b) => b.inCoreWindow)).toEqual([false, false]);
    expect(precise.editedConstructSequence).toBe("AAACAT" + cRich.slice(6));
    const rejected = designBaseEditing(template, { ...editC, cleanOnly: true });
    expect(rejected.feasible).toBe(false);
    expect(rejected.infeasibilityReason).toMatch(/cleanOnly/);
    expect(designBaseEditing(template, { ...narrow, cleanOnly: true }).candidates).toEqual([precise]);
  });

  it("counts synonymous and noncoding penalties separately from disruptive edits", () => {
    const template = linear(cRich, [{ ...cds, segments: [{ start: 0, end: 6 }] }]);
    const [c] = designBaseEditing(template, { ...editC, editPosition: 3, cleanOnly: true }).candidates;
    expect(c).toMatchObject({
      silentBystanderCount: 1, nonSilentBystanderCount: 0, purityScore: 88, cleanEdit: true,
      bystanders: [{ impact: "silent", aaChange: "H2H" }, { impact: "non_coding" }],
    });
    const [narrow] = designBaseEditing(linear(cRich), { ...editC, editorPreset: "YE1-BE4max" }).candidates;
    expect(narrow.purityScore).toBe(96);
  });

  it("uses the exact editor PAM, canonical preference, explicit override and requested cap", () => {
    expect(Object.keys(BASE_EDITOR_PRESETS)).toHaveLength(9);
    const template = linear(cRich);
    const auto = { ...editC, editorPreset: "auto", cloningVector: "none" } as const;
    const all = designBaseEditing(template, auto).candidates;
    expect(all.map((c) => c.editorId)).toEqual(["YE1-BE4max", "BE4max", "CBE-SpG", "CBE-SpRY"]);
    expect(all[1].compositeScore - all[2].compositeScore).toBeCloseTo(2.5);
    expect(all[1].compositeScore - all[3].compositeScore).toBeCloseTo(5);
    expect(all.every((c) => c.guide.cloningOligos === undefined)).toBe(true);
    expect(designBaseEditing(template, { ...auto, maxDesigns: 2 }).candidates).toEqual(all.slice(0, 2));
    const canonical = { ...auto, includePamRelaxed: false };
    expect(designBaseEditing(template, canonical).candidates).toEqual(all.slice(0, 2));
    const spg = { ...canonical, editorPreset: "CBE-SpG" } as const;
    expect(designBaseEditing(template, spg).candidates).toEqual([all[2]]);
    expect(designBaseEditing(linear(cRich.slice(0, -1)), spg).feasible).toBe(false);
    expect(designBaseEditing(linear(cRich.slice(0, -1) + "A"), spg).candidates[0].guide.pam).toBe("TGA");
  });

  it("scores both strands, includes three mismatches and excludes four or a missing PAM", () => {
    const score = (other: string) => designBaseEditing(linear(cRich + "NNNN" + other), editC).candidates[0].guide.specificityScore;
    expect(score(reverseComplement(cRich, false))).toBe(50);
    expect(score("TTT" + cRich.slice(3))).toBeCloseTo(76.1, 1);
    expect(score("TTTT" + cRich.slice(4))).toBe(100);
    expect(score(cRich.slice(0, -1) + "A")).toBe(100);
  });

  it("deduplicates repeated spacers per target while counting other matching loci", () => {
    const r = designBaseEditing(linear("A".repeat(26)), {
      mode: "dna_substitution", editPosition: 7, altBase: "G", editorPreset: "ABE8e-SpRY",
    });
    expect(r.candidates).toHaveLength(1);
    // Four complete 20+3 nt sites, each with the same spacer.
    expect(r.candidates[0].guide.specificityScore).toBe(25);
    expect(r.candidates[0].guide.notes).toMatch(/3 local off-target/);
  });

  it.each([
    ["SaABE8e", "A", "G", true],
    ["SaBE4", "C", "T", false],
  ] as const)("audits position 12 in the %s window", (editorPreset, base, altBase, inCoreWindow) => {
    const spacer = "TTTTT" + base + "TTTTT" + base + "T" + base + "TTTTTTT";
    const [candidate] = designBaseEditing(linear(spacer + "TTGAAT"), {
      mode: "dna_substitution", editPosition: 5, altBase, editorPreset,
    }).candidates;
    expect(candidate.bystanders.map((b) => [b.spacerPosition, b.inCoreWindow])).toEqual(
      editorPreset === "SaABE8e" ? [[12, inCoreWindow], [14, false]] : [[12, inCoreWindow]],
    );
  });

  it("uses the SaCas9 spacer length, PAM and default vector", () => {
    const template = linear(cRich.slice(0, 20) + "A" + "TTGAAT");
    const [c] = designBaseEditing(template, { ...editC, editorPreset: "SaBE4" }).candidates;
    expect(c.guide.spacer).toHaveLength(21);
    expect(c.guide.pam).toBe("TTGAAT");
    expect(c.guide.cloningOligos?.vector).toBe("pX601_BsaI");
  });
});

describe("iSTOP and CDS coordinate mapping", () => {
  const startSite = "TTT" + "ATG" + "A" + "T".repeat(13) + "TGG";
  const startFeature = { ...cds, translationTable: 11, segments: [{ start: 3, end: 21 }] };
  const nearbyEdit = { mode: "dna_substitution", editPosition: 6, altBase: "G", editorPreset: "ABE8e" } as const;

  it("treats the first complete ATG after codon_start=2 as an internal codon", () => {
    const phased = {
      ...startFeature, segments: [{ start: 2, end: 21 }], qualifiers: { codon_start: ["2"] },
    };
    const template = linear(startSite, [phased]);
    const [candidate] = designBaseEditing(template, nearbyEdit).candidates;
    expect(candidate.bystanders).toMatchObject([{ impact: "missense", aaChange: "M1V" }]);
    expect(candidate.cleanEdit).toBe(false);
    expect(designBaseEditing(template, {
      mode: "aa_mutation", aaMutation: "M1V", editorPreset: "ABE8e",
    }).candidates[0]).toMatchObject({ targetConstructPosition: 3, targetAaChange: "M1V" });
  });

  it.each([11, 2])("recognizes ATG and GTG initiation under table %i", (translationTable) => {
    const template = linear(startSite, [{ ...startFeature, translationTable }]);
    const result = designBaseEditing(template, {
      mode: "aa_mutation", aaMutation: "M1V", editorPreset: "ABE8e",
    });
    expect(result.feasible).toBe(false);
    expect(result.infeasibilityReason).toMatch(/ATG->GTG.*initiator/);
    const [candidate] = designBaseEditing(template, nearbyEdit).candidates;
    expect(candidate.bystanders).toMatchObject([{ impact: "silent", aaChange: "M1M" }]);
    expect(designBaseEditing(template, { ...nearbyEdit, editPosition: 3 }).candidates[0].targetAaChange).toBe("M1M");
  });

  it("uses table 2 initiation for both ATC and ATT", () => {
    const sequence = "TTT" + "ATC" + "C" + "T".repeat(13) + "TGG";
    const template = linear(sequence, [{ ...startFeature, translationTable: 2 }]);
    const [candidate] = designBaseEditing(template, { ...editC, editPosition: 6 }).candidates;
    expect(candidate.bystanders).toMatchObject([{ impact: "silent", aaChange: "M1M" }]);
  });

  it("retains a more severe overlapping effect when initiation is preserved", () => {
    const outer = { ...cds, id: "outer", name: "outer" };
    const [candidate] = designBaseEditing(linear(startSite, [startFeature, outer]), nearbyEdit).candidates;
    expect(candidate.bystanders).toMatchObject([{ featureName: "outer", impact: "missense", aaChange: "M2V" }]);
  });

  it.each(["GGG", "GGA"])("finds a table 2 stop from %s on the opposite strand", (codon) => {
    const sequence = "CCA" + "T".repeat(14) + codon + "TTT";
    const feature = { ...cds, segments: [{ start: 14, end: 23 }] };
    const options = { mode: "knockout_stop", editorPreset: "BE4max" } as const;
    const [candidate] = designBaseEditing(linear(sequence, [{ ...feature, translationTable: 2 }]), options).candidates;
    expect(candidate).toMatchObject({ targetAaChange: "G2*", targetConstructPosition: 17, guide: { strand: -1 } });
    expect(candidate.editedConstructSequence.slice(17, 20)).toBe("A" + codon.slice(1));
    expect(designBaseEditing(linear(sequence, [feature]), options).feasible).toBe(false);
  });

  it("awards the stop bonus using the unrounded CDS position at both boundaries", () => {
    function stopAt(residue: number, total: number) {
      const sequence = "AAA".repeat(residue - 1) + "CAA" + "AAA".repeat(4) + "AATGGA"
        + "AAA".repeat(total - residue - 6);
      const feature = { ...cds, segments: [{ start: 0, end: sequence.length }] };
      return designBaseEditing(linear(sequence, [feature]), {
        mode: "knockout_stop", editorPreset: "BE4max",
      }).candidates[0];
    }
    for (const [inside, outside, displayed] of [
      [stopAt(6, 120), stopAt(6, 121), 5],
      [stopAt(65, 100), stopAt(67, 103), 65],
    ] as const) {
      expect(inside.cdsPercentPosition).toBe(displayed);
      expect(outside.cdsPercentPosition).toBe(displayed);
      expect(inside.compositeScore - outside.compositeScore).toBeCloseTo(5);
    }
  });

  it("ranks and caps eGFP stops, reports CDS position and warns past 70%", () => {
    const options = { mode: "knockout_stop", targetFeatureName: "eGFP" } as const;
    const r = designBaseEditing(egfp, options);
    expect(r.candidates).toHaveLength(15);
    const unique = new Set<string>();
    for (const [i, c] of r.candidates.entries()) {
      expect(c.editorClass).toBe("CBE");
      expect(c.targetAaChange).toMatch(/^[QRW]\d+\*$/);
      const residue = Number(c.targetAaChange!.slice(1, -1));
      expect(c.cdsPercentPosition).toBe(Math.round(1000 * residue / 240) / 10);
      const protein = translateFeature({ ...egfp, sequence: c.editedConstructSequence }, reporter);
      expect(protein[residue - 1]).toBe("*");
      if (c.cdsPercentPosition! > 70) expect(c.warnings.join(" ")).toMatch(/late stop/i);
      expect(c.compositeScore).toBeLessThanOrEqual(i ? r.candidates[i - 1].compositeScore : 100);
      unique.add([c.editorId, c.guide.spacer, c.guide.strand, c.targetConstructPosition].join("/"));
    }
    expect(unique.size).toBe(15);
    expect(r.candidates.some((c) => c.cdsPercentPosition! > 70)).toBe(true);
    expect(designBaseEditing(egfp, { ...options, editorPreset: "ABE8e" }).feasible).toBe(false);
  });

  it("keeps both W58* routes independent and respects the CDS translation table", () => {
    const options = { mode: "aa_mutation", aaMutation: "W58*", targetFeatureName: "eGFP" } as const;
    const codons = (template: Construct) => new Set(
      designBaseEditing(template, options).candidates.map((c) => c.editedConstructSequence.slice(5301, 5304)),
    );
    expect(codons(egfp)).toEqual(new Set(["TAG", "TGA"]));
    expect(codons({ ...egfp, features: [{ ...reporter, translationTable: 2 }] })).toEqual(new Set(["TAG"]));
  });

  it("maps a reverse CDS stop to the forward strand of pUC19", () => {
    const feature = puc.features.find((f) => f.name === "AmpR")!;
    const r = designBaseEditing(puc, { mode: "knockout_stop", targetFeatureName: feature.name });
    expect(r.feasible).toBe(true);
    for (const c of r.candidates) {
      const residue = Number(c.targetAaChange!.slice(1, -1));
      const position = 2485 - c.targetConstructPosition;
      expect(Math.floor(position / 3) + 1).toBe(residue);
      const protein = translateFeature({ ...puc, sequence: c.editedConstructSequence }, feature);
      expect(protein[residue - 1]).toBe("*");
      expect(c.targetStrandEdit).toBe(c.targetAaChange!.startsWith("W") ? "C->T" : "G->A");
    }
  });

  it("wraps the spacer, CDS and bystanders without wrapping a linear template", () => {
    const sequence = cRich.slice(5) + cRich.slice(0, 5);
    const template = linear(sequence, [{ ...cds, segments: [{ start: 18, end: 16 }] }]);
    const options = { mode: "aa_mutation", aaMutation: "H2Y", editorPreset: "BE4max" } as const;
    expect(designBaseEditing(template, options).feasible).toBe(false);
    const [c] = designBaseEditing({ ...template, topology: "circular" }, options).candidates;
    expect(c).toMatchObject({
      guide: { start: 18, end: 15, spacer: cRich.slice(0, 20), pam: "TGG", cutPosition: 12 },
      targetConstructPosition: 21, targetSpacerPosition: 4, targetAaChange: "H2Y",
      bystanders: [
        { constructPosition: 0, impact: "silent", aaChange: "H2H" },
        { constructPosition: 2, impact: "missense", aaChange: "T3I" },
      ],
    });
    expect(c.editedConstructSequence[21]).toBe("T");
  });

  it("wraps a reverse-strand guide and maps its bystanders back to forward coordinates", () => {
    const sequence = reverseComplement(cRich.slice(5) + cRich.slice(0, 5), false);
    const template = { ...linear(sequence), topology: "circular" } as const;
    const [c] = designBaseEditing(template, { ...editC, editPosition: 22, altBase: "A" }).candidates;
    expect(c).toMatchObject({
      guide: { strand: -1, start: 8, end: 5, cutPosition: 11, pam: "TGG", spacer: cRich.slice(0, 20) },
      targetSpacerPosition: 6, targetStrandEdit: "G->A",
      bystanders: [
        { constructPosition: 1, refBase: "C", editedBase: "T" },
        { constructPosition: 20, refBase: "C", editedBase: "T" },
      ],
    });
    expect(c.editedConstructSequence).toBe(sequence.slice(0, -1) + "A");
  });

  it("maps a split codon through a phased CDS on both strands", () => {
    // After skipping the leading base the joined sequence begins AAA CAC.
    const sequence = "GAAAC" + "T" + "AC" + "ATATATATATATA" + "TGG";
    const split = {
      ...cds, segments: [{ start: 0, end: 5 }, { start: 6, end: 20 }], qualifiers: { codon_start: ["2"] },
    };
    const options = { mode: "aa_mutation", aaMutation: "H2Y", editorPreset: "BE4max" } as const;
    const [forward] = designBaseEditing(linear(sequence, [split]), options).candidates;
    expect(forward.targetConstructPosition).toBe(4);
    expect(forward.bystanders).toContainEqual(expect.objectContaining({ constructPosition: 7, aaChange: "H2H" }));
    const reverse: Feature = {
      ...split, strand: -1, segments: [{ start: 4, end: 18 }, { start: 19, end: 24 }],
    };
    const [back] = designBaseEditing(linear(reverseComplement(sequence, false), [reverse]), options).candidates;
    expect(back).toMatchObject({ targetConstructPosition: 19, targetStrandEdit: "G->A", guide: { strand: -1 } });
    expect(back.editedConstructSequence).toBe(reverseComplement(forward.editedConstructSequence, false));
  });
});
