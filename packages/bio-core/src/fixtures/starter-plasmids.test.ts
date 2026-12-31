import { describe, expect, it } from "vitest";
import {
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
  PX330_CAS9_CONSTRUCT,
  STARTER_PLASMIDS,
} from "./starter-plasmids";

const COMPLEMENT: Record<string, string> = {
  A: "T",
  T: "A",
  C: "G",
  G: "C",
};

const CODON_TABLE: Record<string, string> = {
  TTT: "F", TTC: "F", TTA: "L", TTG: "L",
  CTT: "L", CTC: "L", CTA: "L", CTG: "L",
  ATT: "I", ATC: "I", ATA: "I", ATG: "M",
  GTT: "V", GTC: "V", GTA: "V", GTG: "V",
  TCT: "S", TCC: "S", TCA: "S", TCG: "S",
  AGT: "S", AGC: "S", CCT: "P", CCC: "P",
  CCA: "P", CCG: "P", ACT: "T", ACC: "T",
  ACA: "T", ACG: "T", GCT: "A", GCC: "A",
  GCA: "A", GCG: "A", TAT: "Y", TAC: "Y",
  TAA: "*", TAG: "*", TGA: "*", CAT: "H",
  CAC: "H", CAA: "Q", CAG: "Q", AAT: "N",
  AAC: "N", AAA: "K", AAG: "K", GAT: "D",
  GAC: "D", GAA: "E", GAG: "E", TGT: "C",
  TGC: "C", TGG: "W", CGT: "R", CGC: "R",
  CGA: "R", CGG: "R", AGA: "R", AGG: "R",
  GGT: "G", GGC: "G", GGA: "G", GGG: "G",
};

function revComp(seq: string): string {
  return [...seq]
    .reverse()
    .map((base) => COMPLEMENT[base] ?? base)
    .join("");
}

function translate(dna: string): string {
  let aa = "";
  for (let i = 0; i + 3 <= dna.length; i += 3) {
    aa += CODON_TABLE[dna.slice(i, i + 3)] ?? "X";
  }
  return aa;
}

function findAllOccurrences(seq: string, motif: string): number[] {
  const hits: number[] = [];
  let idx = seq.indexOf(motif);
  while (idx !== -1) {
    hits.push(idx);
    idx = seq.indexOf(motif, idx + 1);
  }
  return hits;
}

describe("Starter Plasmid Fixtures", () => {
  it("bundles 3 circular dsDNA starter plasmids with strictly valid DNA sequences", () => {
    expect(STARTER_PLASMIDS).toHaveLength(3);
    for (const plasmid of STARTER_PLASMIDS) {
      expect(plasmid.schemaVersion).toBe("1.0.0");
      expect(plasmid.topology).toBe("circular");
      expect(plasmid.moleculeType).toBe("dsDNA");
      expect(plasmid.sequence).toMatch(/^[ACGT]+$/);

      for (const feature of plasmid.features) {
        expect(feature.segments.length).toBeGreaterThan(0);
        for (const seg of feature.segments) {
          expect(seg.start).toBeGreaterThanOrEqual(0);
          expect(seg.end).toBeLessThanOrEqual(plasmid.sequence.length);
          expect(seg.end).toBeGreaterThan(seg.start);
        }
      }

      for (const primer of plasmid.primers) {
        const expected =
          primer.strand === 1 ? primer.sequence : revComp(primer.sequence);
        expect(plasmid.sequence.slice(primer.start, primer.end)).toBe(expected);
      }
    }
  });

  it("provides authentic 2,686 bp pUC19 (L09137.2) with exact EcoRI, HindIII, BsaI, and PvuII sites", () => {
    const seq = PUC19_CONSTRUCT.sequence;
    expect(seq.length).toBe(2686);

    // Canonical pUC19 (L09137.2) restriction sites (0-indexed)
    expect(findAllOccurrences(seq, "GAATTC")).toEqual([395]); // Unique EcoRI
    expect(findAllOccurrences(seq, "AAGCTT")).toEqual([446]); // Unique HindIII
    expect(findAllOccurrences(seq, "GGTCTC")).toEqual([]); // BsaI (+)
    expect(findAllOccurrences(seq, "GAGACC")).toEqual([1765]); // Unique BsaI (-) inside AmpR
    expect(findAllOccurrences(seq, "CAGCTG")).toEqual([305, 627]); // Dual PvuII -> 322 bp + 2364 bp

    const featureNames = PUC19_CONSTRUCT.features.map((f) => f.name);
    for (const required of [
      "AmpR",
      "ori",
      "lacZ-alpha",
      "MCS",
      "lac promoter",
      "CAP binding site",
    ]) {
      expect(featureNames).toContain(required);
    }

    // Verify AmpR translates cleanly on minus strand (286 aa + stop)
    const ampr = PUC19_CONSTRUCT.features.find((f) => f.name === "AmpR")!;
    const amprDna = revComp(seq.slice(ampr.segments[0].start, ampr.segments[0].end));
    const amprProt = translate(amprDna);
    expect(amprProt.startsWith("MSIQHFRVALIPFF")).toBe(true);
    expect(amprProt.endsWith("*")).toBe(true);
    expect(amprProt.indexOf("*")).toBe(amprProt.length - 1);
  });

  it("provides authentic pET28a-eGFP with in-frame 6xHis-eGFP and Y66 chromophore codon TAC", () => {
    const seq = PET28A_EGFP_CONSTRUCT.sequence;
    expect(seq.length).toBe(6052);

    const featureNames = PET28A_EGFP_CONSTRUCT.features.map((f) => f.name);
    for (const required of [
      "T7 promoter",
      "lacO",
      "RBS",
      "6xHis-eGFP",
      "eGFP",
      "T7 terminator",
      "KanR",
      "f1 ori",
      "pBR322 ori",
      "lacI",
    ]) {
      expect(featureNames).toContain(required);
    }

    const egfp = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "eGFP")!;
    const egfpDna = seq.slice(egfp.segments[0].start, egfp.segments[0].end);
    const egfpProt = translate(egfpDna);
    expect(egfpProt.startsWith("MVSKGEELFT")).toBe(true);
    expect(egfpProt.endsWith("MDELYK*")).toBe(true);
    expect(egfpProt.indexOf("*")).toBe(egfpProt.length - 1);

    // Verify chromophore TYG motif has TAC codon for Tyr (GFP Y66 / eGFP pos 67)
    const tygIndex = egfpProt.indexOf("TYGVQ");
    expect(tygIndex).toBe(65);
    const tyrCodon = egfpDna.slice((tygIndex + 1) * 3, (tygIndex + 2) * 3);
    expect(tyrCodon).toBe("TAC");

    // Verify full 6xHis-eGFP fusion is in-frame with zero premature stop codons
    const fusion = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "6xHis-eGFP")!;
    const fusionProt = translate(seq.slice(fusion.segments[0].start, fusion.segments[0].end));
    expect(fusionProt.startsWith("MGSSHHHHHHSSGLVPRGSHMVSKGEELFT")).toBe(true);
    expect(fusionProt.indexOf("*")).toBe(fusionProt.length - 1);
  });

  it("provides authentic pX330-Cas9 with dual inverted BbsI sites and intact SpCas9 CDS", () => {
    const seq = PX330_CAS9_CONSTRUCT.sequence;
    expect(seq.length).toBe(8506);

    // Exactly two BbsI sites in inverted orientation inside the gRNA cloning cassette
    expect(findAllOccurrences(seq, "GTCTTC")).toEqual([8314]);
    expect(findAllOccurrences(seq, "GAAGAC")).toEqual([8322]);

    const featureNames = PX330_CAS9_CONSTRUCT.features.map((f) => f.name);
    for (const required of [
      "U6 promoter",
      "Dual BbsI gRNA cloning site",
      "gRNA scaffold",
      "CBh promoter",
      "SpCas9",
      "bGH polyA",
      "AmpR",
      "ori",
    ]) {
      expect(featureNames).toContain(required);
    }

    const cas9 = PX330_CAS9_CONSTRUCT.features.find((f) => f.name === "SpCas9")!;
    const cas9Prot = translate(seq.slice(cas9.segments[0].start, cas9.segments[0].end));
    expect(cas9Prot.startsWith("MDYKDHDGDYKDHDIDYKDDDDKMAPKKKRKV")).toBe(true);
    expect(cas9Prot.endsWith("KKK*")).toBe(true);
    expect(cas9Prot.indexOf("*")).toBe(cas9Prot.length - 1);
  });
});
