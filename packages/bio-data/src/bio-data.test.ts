import { describe, it, expect } from "vitest";
import {
  BIO_DATA_VERSION,
  REBASE_ENZYMES,
  REBASE_ENZYME_MAP,
  getEnzyme,
  ENZYME_SETS,
  COMMON_FEATURES,
  COMMON_FEATURE_MAP,
  getCommonFeature,
  POTAPOV_ENZYMES,
  RECOMMENDED_GG_SETS,
  ALL_4BP_OVERHANGS,
  getOverhangPairScore,
  computePotapovMatrix,
  isPalindromicOverhang,
  reverseComplementOverhang,
  CODON_TABLES,
  GENETIC_CODE_1,
  AA_TO_CODONS,
  getCodonTable,
  DNA_LADDERS,
  DNA_LADDER_LIST,
  DEFAULT_LADDER_ID,
  getDnaLadder,
  CAS_ENZYMES,
  CRISPR_CLONING_VECTORS,
  DOENCH_RS2_WEIGHTS,
  scoreDoenchRS2,
} from "./index";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TargetOrganism } from "./codon-tables";

function loadStarterPlasmidSequences(): {
  puc19: string;
  pet28aEgfp: string;
  px330Cas9: string;
} {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const fixturePath = path.resolve(
    here,
    "../../bio-core/src/fixtures/starter-plasmids.ts",
  );
  const src = fs.readFileSync(fixturePath, "utf8");

  const extractConst = (constName: string): string => {
    const re = new RegExp(`const\\s+${constName}\\s*=([\\s\\S]*?);`);
    const match = src.match(re);
    if (!match) {
      throw new Error(`Could not extract ${constName} from starter-plasmids.ts`);
    }
    return Array.from(match[1].matchAll(/"([ACGT]+)"/g))
      .map((m) => m[1])
      .join("");
  };

  return {
    puc19: extractConst("PUC19_SEQUENCE"),
    pet28aEgfp: extractConst("PET28A_EGFP_SEQUENCE"),
    px330Cas9: extractConst("PX330_CAS9_SEQUENCE"),
  };
}

const STARTER_SEQS = loadStarterPlasmidSequences();

const COMP: Record<string, string> = { A: "T", T: "A", C: "G", G: "C" };
function rc(seq: string): string {
  let out = "";
  for (let i = seq.length - 1; i >= 0; i--) {
    out += COMP[seq[i]] ?? "N";
  }
  return out;
}

function sequenceContainsOnEitherStrand(haystack: string, needle: string): boolean {
  const doubled = haystack + haystack;
  return doubled.includes(needle) || doubled.includes(rc(needle));
}

function bestIdentityMatch(haystack: string, needle: string): number {
  const doubled = haystack + haystack;
  if (doubled.includes(needle) || doubled.includes(rc(needle))) return 1.0;

  let best = 0;
  for (const query of [needle, rc(needle)]) {
    // Seed with 15-mer slices to quickly locate homologous region
    const k = Math.min(15, query.length);
    for (let offset = 0; offset <= query.length - k; offset += k) {
      const seed = query.slice(offset, offset + k);
      let idx = doubled.indexOf(seed);
      while (idx !== -1 && idx < haystack.length) {
        const start = idx - offset;
        if (start >= 0 && start + query.length <= doubled.length) {
          let matches = 0;
          for (let i = 0; i < query.length; i++) {
            if (doubled[start + i] === query[i]) matches++;
          }
          const ident = matches / query.length;
          if (ident > best) best = ident;
        }
        idx = doubled.indexOf(seed, idx + 1);
      }
    }
  }
  return best;
}

describe("@pstash/bio-data", () => {
  it("exports version string", () => {
    expect(BIO_DATA_VERSION).toBe("0.2.1");
  });

  // =========================================================================
  // 1. REBASE ENZYMES
  // =========================================================================
  describe("REBASE_ENZYMES", () => {
    it("contains 250-650+ unique commercial enzymes with valid IUPAC motifs", () => {
      expect(REBASE_ENZYMES.length).toBeGreaterThanOrEqual(250);
      expect(REBASE_ENZYMES.length).toBeLessThanOrEqual(700);
      expect(Object.keys(REBASE_ENZYME_MAP).length).toBe(REBASE_ENZYMES.length);

      for (const enz of REBASE_ENZYMES) {
        expect(enz.name.length).toBeGreaterThan(0);
        expect(enz.recognitionSeq).toMatch(/^[ACGTRYSWKMBDHVN]+$/);
        expect(["5_prime", "3_prime", "blunt"]).toContain(enz.overhangType);
        expect(["TypeII", "TypeIIS", "Nicking", "Homing"]).toContain(enz.enzymeClass);
        expect(enz.suppliers && enz.suppliers.length).toBeGreaterThan(0);

        // Verify palindromic Type II cut symmetry
        if (enz.enzymeClass === "TypeII" && enz.isPalindromic) {
          expect(enz.topCutOffset + enz.bottomCutOffset).toBe(
            enz.recognitionSeq.length,
          );
        }
      }
    });

    it("verifies exact cut offsets for Type IIS Golden Gate enzymes", () => {
      const expected: Array<[string, string, number, number, string]> = [
        ["BsaI", "GGTCTC", 7, 11, "5_prime"],
        ["BsmBI", "CGTCTC", 7, 11, "5_prime"],
        ["Esp3I", "CGTCTC", 7, 11, "5_prime"],
        ["BbsI", "GAAGAC", 8, 12, "5_prime"],
        ["SapI", "GCTCTTC", 8, 11, "5_prime"],
        ["PaqCI", "CACCTGC", 11, 15, "5_prime"],
        ["AarI", "CACCTGC", 11, 15, "5_prime"],
        ["BtgZI", "GCGATG", 16, 20, "5_prime"],
        ["BfuAI", "ACCTGC", 10, 14, "5_prime"],
      ];

      for (const [name, seq, top, bot, oh] of expected) {
        const enz = getEnzyme(name);
        expect(enz, `Missing enzyme ${name}`).toBeDefined();
        expect(enz!.recognitionSeq).toBe(seq);
        expect(enz!.topCutOffset).toBe(top);
        expect(enz!.bottomCutOffset).toBe(bot);
        expect(enz!.overhangType).toBe(oh);
        expect(enz!.enzymeClass).toBe("TypeIIS");
        expect(enz!.isPalindromic).toBe(false);
      }
    });

    it("verifies canonical 6-cutters, 8-cutters, blunt cutters, nicking, and homing enzymes", () => {
      const required = [
        "EcoRI", "BamHI", "HindIII", "XbaI", "SpeI", "NheI", "AvrII", "SalI",
        "XhoI", "PstI", "NsiI", "SbfI", "SphI", "KpnI", "Acc65I", "SacI",
        "SacII", "SmaI", "XmaI", "EcoRV", "PvuI", "PvuII", "NcoI", "NdeI",
        "BglII", "BclI", "ClaI", "AgeI", "AflII", "BsrGI", "EagI", "HpaI",
        "MfeI", "MluI", "ScaI", "SnaBI", "StuI", "NotI", "AscI", "PacI",
        "PmeI", "FseI", "SwaI", "MboI", "DpnI", "DpnII", "Sau3AI", "EcoRII",
        "Nt.BspQI", "Nb.BbvCI", "Nt.BbvCI", "Nb.BsmI", "Nt.AlwI",
        "I-SceI", "PI-SceI",
      ];
      for (const name of required) {
        expect(getEnzyme(name), `Missing required enzyme ${name}`).toBeDefined();
      }

      // Spot-check classic cut offsets & overhang types
      expect(getEnzyme("EcoRI")).toMatchObject({
        recognitionSeq: "GAATTC",
        topCutOffset: 1,
        bottomCutOffset: 5,
        overhangType: "5_prime",
      });
      expect(getEnzyme("PstI")).toMatchObject({
        recognitionSeq: "CTGCAG",
        topCutOffset: 5,
        bottomCutOffset: 1,
        overhangType: "3_prime",
      });
      expect(getEnzyme("EcoRV")).toMatchObject({
        recognitionSeq: "GATATC",
        topCutOffset: 3,
        bottomCutOffset: 3,
        overhangType: "blunt",
      });
      expect(getEnzyme("NotI")).toMatchObject({
        recognitionSeq: "GCGGCCGC",
        topCutOffset: 2,
        bottomCutOffset: 6,
        overhangType: "5_prime",
      });
      expect(getEnzyme("Nt.BspQI")).toMatchObject({
        enzymeClass: "Nicking",
        nickingStrand: 1,
      });
      expect(getEnzyme("Nb.BbvCI")).toMatchObject({
        enzymeClass: "Nicking",
        nickingStrand: -1,
      });
      expect(getEnzyme("I-SceI")).toMatchObject({
        enzymeClass: "Homing",
        overhangType: "3_prime",
      });
    });

    it("verifies Dam, Dcm, and CpG methylation sensitivities", () => {
      expect(getEnzyme("BclI")?.methylation.dam).toBe("blocked");
      expect(getEnzyme("ClaI")?.methylation.dam).toBe("blocked");
      expect(getEnzyme("XbaI")?.methylation.dam).toBe("blocked");
      expect(getEnzyme("MboI")?.methylation.dam).toBe("blocked");
      expect(getEnzyme("DpnII")?.methylation.dam).toBe("blocked");
      expect(getEnzyme("StuI")?.methylation.dcm).toBe("blocked");
      expect(getEnzyme("EcoRII")?.methylation.dcm).toBe("blocked");
      expect(getEnzyme("NotI")?.methylation.cpg).toBe("blocked");
      expect(getEnzyme("SacII")?.methylation.cpg).toBe("blocked");
      expect(getEnzyme("EagI")?.methylation.cpg).toBe("blocked");
      expect(getEnzyme("AgeI")?.methylation.cpg).toBe("blocked");
    });

    it("resolves case-insensitive names and HF/v2 commercial aliases via getEnzyme()", () => {
      expect(getEnzyme("ecori")?.name).toBe("EcoRI");
      expect(getEnzyme("EcoRI-HF")?.name).toBe("EcoRI");
      expect(getEnzyme("BsaI-HFv2")?.name).toBe("BsaI");
      expect(getEnzyme("BsmBI-v2")?.name).toBe("BsmBI");
      expect(getEnzyme("BamHI-HF")?.name).toBe("BamHI");
      expect(getEnzyme("FastDigest HindIII")?.name).toBe("HindIII");
      expect(getEnzyme("NotI (HF)")?.name).toBe("NotI");
      expect(getEnzyme("NonExistentEnzyme123")).toBeUndefined();
    });

    it("populates all ENZYME_SETS accurately", () => {
      expect(ENZYME_SETS.common.length).toBeGreaterThanOrEqual(80);
      expect(ENZYME_SETS.golden_gate).toEqual(
        expect.arrayContaining(["BsaI", "BsmBI", "Esp3I", "BbsI", "SapI", "PaqCI"]),
      );
      expect(ENZYME_SETS.eight_cutters).toEqual(
        expect.arrayContaining(["NotI", "AscI", "PacI", "SbfI", "PmeI", "FseI", "SwaI"]),
      );
      expect(ENZYME_SETS.blunt_cutters).toEqual(
        expect.arrayContaining(["EcoRV", "SmaI", "PvuII", "HpaI", "ScaI", "StuI"]),
      );
      expect(ENZYME_SETS.six_cutters).toEqual(
        expect.arrayContaining(["EcoRI", "BamHI", "HindIII", "XhoI"]),
      );
      expect(ENZYME_SETS.nicking).toEqual(
        expect.arrayContaining(["Nt.BspQI", "Nb.BbvCI", "Nt.BbvCI", "Nb.BsmI", "Nt.AlwI"]),
      );
      expect(ENZYME_SETS.neb_rcutsmart.length).toBeGreaterThan(100);
    });
  });

  // =========================================================================
  // 2. COMMON PLASMID FEATURES
  // =========================================================================
  describe("COMMON_FEATURES", () => {
    it("contains 120+ unique authentic plasmid features with valid DNA sequences", () => {
      expect(COMMON_FEATURES.length).toBeGreaterThanOrEqual(120);
      expect(Object.keys(COMMON_FEATURE_MAP).length).toBe(COMMON_FEATURES.length);

      for (const f of COMMON_FEATURES) {
        expect(f.id.length).toBeGreaterThan(0);
        expect(f.name.length).toBeGreaterThan(0);
        expect(f.sequence).toMatch(/^[ACGT]+$/);
        expect(f.color).toMatch(/^#[0-9A-Fa-f]{6}$/);
      }
    });

    it("resolves features by id, name, and alias", () => {
      expect(getCommonFeature("egfp")?.name).toBe("eGFP");
      expect(getCommonFeature("AmpR")?.id).toBe("ampr");
      expect(getCommonFeature("bla")?.id).toBe("ampr");
      expect(getCommonFeature("Woodchuck PRE")?.id).toBe("wpre");
    });

    it("matches canonical features in pUC19, pET28a-eGFP, and pX330-Cas9", () => {
      // pUC19 exact matches
      for (const id of [
        "ampr",
        "ampr-promoter",
        "puc-ori",
        "lacz-alpha",
        "puc19-mcs",
        "lac-operator",
        "lac-promoter",
        "cap-binding-site",
        "m13-fwd-20",
        "m13-rev",
      ]) {
        const feat = COMMON_FEATURE_MAP[id];
        expect(feat, `Missing feature ${id}`).toBeDefined();
        expect(
          sequenceContainsOnEitherStrand(STARTER_SEQS.puc19, feat.sequence),
          `Expected pUC19 to contain ${id}`,
        ).toBe(true);
      }

      // pET28a-eGFP exact matches
      for (const id of [
        "f1-ori",
        "kanr",
        "pbr322-ori",
        "rop",
        "laci",
        "laci-promoter",
        "t7-promoter",
        "t7lac-promoter",
        "6xhis-cat",
        "thrombin-site",
        "egfp",
        "pet28a-mcs",
        "t7-terminator",
        "t7-fwd-primer",
        "t7-term-rev-primer",
      ]) {
        const feat = COMMON_FEATURE_MAP[id];
        expect(feat, `Missing feature ${id}`).toBeDefined();
        expect(
          sequenceContainsOnEitherStrand(STARTER_SEQS.pet28aEgfp, feat.sequence),
          `Expected pET28a-eGFP to contain ${id}`,
        ).toBe(true);
      }

      // pX330-Cas9 exact & >99% homologous matches
      for (const id of [
        "cbh-promoter",
        "3xflag-tag",
        "sv40-nls",
        "nucleoplasmin-nls",
        "bgh-polya",
        "hu6-promoter",
        "grna-scaffold",
        "px330-bbsi-cassette",
        "lko1-5-primer",
        "pbr322-ori",
      ]) {
        const feat = COMMON_FEATURE_MAP[id];
        expect(feat, `Missing feature ${id}`).toBeDefined();
        expect(
          sequenceContainsOnEitherStrand(STARTER_SEQS.px330Cas9, feat.sequence),
          `Expected pX330-Cas9 to contain ${id}`,
        ).toBe(true);
      }
      // pX330 AmpR differs from pUC19 AmpR by 4 silent SNPs (>99.5% identity), and pX330 fuses SpCas9 at D2 (>99.9% identity)
      expect(
        bestIdentityMatch(STARTER_SEQS.px330Cas9, COMMON_FEATURE_MAP["ampr"].sequence),
      ).toBeGreaterThan(0.99);
      expect(
        bestIdentityMatch(STARTER_SEQS.px330Cas9, COMMON_FEATURE_MAP["spcas9"].sequence),
      ).toBeGreaterThan(0.99);
    });
  });

  // =========================================================================
  // 3. POTAPOV OVERHANG FIDELITY
  // =========================================================================
  describe("Potapov Golden Gate Fidelity", () => {
    it("covers all 256 4-bp overhangs and 4 Type IIS enzymes with exact symmetry", () => {
      expect(ALL_4BP_OVERHANGS).toHaveLength(256);
      expect(POTAPOV_ENZYMES).toEqual(["BsaI", "BsmBI", "BbsI", "Esp3I"]);

      for (const enzyme of POTAPOV_ENZYMES) {
        // Symmetry check across sample pairs
        const samples = ["GGAG", "CTCC", "GCTA", "TAGT", "AATG", "CATT", "GATC", "TTTT"];
        for (const a of samples) {
          for (const b of samples) {
            expect(getOverhangPairScore(enzyme, a, b)).toBe(
              getOverhangPairScore(enzyme, b, a),
            );
          }
        }
      }
    });

    it("scores canonical Watson-Crick matches high and G:T wobble cross-reactivity above non-wobble mismatches", () => {
      const cognate = getOverhangPairScore("BsaI", "GCTA", "TAGC");
      const gtWobble = getOverhangPairScore("BsaI", "GCTA", "TAGT");
      const ccMismatch = getOverhangPairScore("BsaI", "GCTA", "CAGC");
      const orthogonal = getOverhangPairScore("BsaI", "GCTA", "AAAA");

      expect(cognate).toBeGreaterThan(350);
      expect(gtWobble).toBeGreaterThan(15);
      expect(gtWobble).toBeGreaterThan(ccMismatch * 5);
      expect(orthogonal).toBe(0);
    });

    it("reproduces published fidelity ranges for NEB/Pryor sets and penalizes palindromes", () => {
      // Canonical NEB 4-part set >98%
      const fourPart = computePotapovMatrix("BsaI", RECOMMENDED_GG_SETS[4]);
      expect(fourPart.overallFidelity).toBeGreaterThan(0.98);
      expect(fourPart.warnings).toHaveLength(0);
      expect(fourPart.heatmapMatrix).toHaveLength(4);

      // Pryor 20-part high-fidelity set >95%
      for (const enz of POTAPOV_ENZYMES) {
        const twentyPart = computePotapovMatrix(enz, RECOMMENDED_GG_SETS[20]);
        expect(twentyPart.overallFidelity).toBeGreaterThan(0.95);
        expect(twentyPart.warnings).toHaveLength(0);
      }

      // Every recommended set (4, 6, 8, 10, 12, 15, 20) has zero palindromes / RC collisions and >95% fidelity
      for (const count of [4, 6, 8, 10, 12, 15, 20]) {
        const set = RECOMMENDED_GG_SETS[count];
        expect(set).toHaveLength(count);
        for (const oh of set) {
          expect(isPalindromicOverhang(oh)).toBe(false);
          expect(set).not.toContain(reverseComplementOverhang(oh));
        }
        const rep = computePotapovMatrix("BsaI", set);
        expect(rep.overallFidelity).toBeGreaterThan(0.95);
      }

      // Palindromic overhangs (GATC, AATT, CATG) severely penalized
      for (const pal of ["GATC", "AATT", "CATG"]) {
        const bad = computePotapovMatrix("BsaI", ["GGAG", pal, "AATG", "GCTT"]);
        expect(bad.overallFidelity).toBeLessThan(0.5);
        expect(bad.perOverhangFidelity[pal]).toBeLessThan(0.5);
        expect(bad.warnings.some((w) => w.includes("palindromic"))).toBe(true);
      }
    });
  });

  // =========================================================================
  // 4. CODON USAGE TABLES
  // =========================================================================
  describe("CODON_TABLES", () => {
    const organisms: TargetOrganism[] = [
      "ecoli",
      "human",
      "mouse",
      "yeast",
      "cho",
      "insect",
    ];

    it("defines all 64 codons in GENETIC_CODE_1 and AA_TO_CODONS", () => {
      expect(Object.keys(GENETIC_CODE_1)).toHaveLength(64);
      const totalFromAa = Object.values(AA_TO_CODONS).reduce(
        (sum, list) => sum + list.length,
        0,
      );
      expect(totalFromAa).toBe(64);
      expect(AA_TO_CODONS["M"]).toEqual(["ATG"]);
      expect(AA_TO_CODONS["W"]).toEqual(["TGG"]);
      expect(AA_TO_CODONS["*"].sort()).toEqual(["TAA", "TAG", "TGA"]);
    });

    it("normalizes synonymous fractions to 1.0 and max adaptiveness to 1.0 for every AA in all 6 organisms", () => {
      for (const org of organisms) {
        const table = getCodonTable(org);
        expect(table).toBe(CODON_TABLES[org]);
        expect(Object.keys(table.entries)).toHaveLength(64);

        // Sum of perThousand across 64 codons should be ~1000
        const totalPerThousand = Object.values(table.entries).reduce(
          (sum, e) => sum + e.perThousand,
          0,
        );
        expect(totalPerThousand).toBeGreaterThan(990);
        expect(totalPerThousand).toBeLessThan(1010);

        for (const [aa, codons] of Object.entries(AA_TO_CODONS)) {
          const fracSum = codons.reduce(
            (sum, c) => sum + table.entries[c].fraction,
            0,
          );
          const maxAdapt = Math.max(
            ...codons.map((c) => table.entries[c].adaptiveness),
          );
          expect(fracSum, `${org} AA=${aa} fraction sum`).toBeCloseTo(1.0, 6);
          expect(maxAdapt, `${org} AA=${aa} max adaptiveness`).toBeCloseTo(1.0, 6);
          for (const c of codons) {
            expect(table.entries[c].aminoAcid).toBe(aa);
            expect(table.entries[c].adaptiveness).toBeGreaterThan(0);
            expect(table.entries[c].adaptiveness).toBeLessThanOrEqual(1.000001);
          }
        }
      }

      // Organism-specific biological sanity checks
      expect(CODON_TABLES.ecoli.entries["CTG"].adaptiveness).toBe(1);
      expect(CODON_TABLES.ecoli.entries["AGG"].adaptiveness).toBeLessThan(0.1);
      expect(CODON_TABLES.human.entries["CTG"].adaptiveness).toBe(1);
      expect(CODON_TABLES.yeast.entries["AGA"].adaptiveness).toBe(1);
    });
  });

  // =========================================================================
  // 5. DNA LADDERS
  // =========================================================================
  describe("DNA_LADDERS", () => {
    it("exports all 5 commercial ladders with strictly descending bands and bright references", () => {
      expect(DEFAULT_LADDER_ID).toBe("neb_1kb_plus");
      expect(DNA_LADDER_LIST).toHaveLength(5);

      const expectedIds = [
        "neb_1kb_plus",
        "neb_1kb",
        "neb_100bp",
        "thermo_generuler_1kb_plus",
        "lambda_hindiii",
      ];
      for (const id of expectedIds) {
        const ladder = getDnaLadder(id);
        expect(ladder).toBeDefined();
        expect(ladder).toBe(DNA_LADDERS[id]);
        expect(ladder!.bands.length).toBeGreaterThanOrEqual(8);
        for (let i = 1; i < ladder!.bands.length; i++) {
          expect(ladder!.bands[i - 1].sizeBp).toBeGreaterThan(
            ladder!.bands[i].sizeBp,
          );
        }
      }

      // Verify bright reference bands on neb_1kb_plus (3 kb, 1 kb, 500 bp)
      const nebPlus = DNA_LADDERS.neb_1kb_plus;
      for (const refBp of [3000, 1000, 500]) {
        const band = nebPlus.bands.find((b) => b.sizeBp === refBp);
        expect(band).toBeDefined();
        expect(band!.weight).toBeGreaterThanOrEqual(2.0);
      }
    });
  });

  // =========================================================================
  // 6. CRISPR MODELS
  // =========================================================================
  describe("CRISPR Models", () => {
    it("defines all 5 Cas enzymes with exact PAM, side, spacer length, and cut offset", () => {
      expect(CAS_ENZYMES.SpCas9).toMatchObject({
        pam: "NGG",
        pamSide: "3_prime",
        spacerLength: 20,
        cutOffsetFromPam: -3,
        defaultCloningAdapters: {
          vector: "pX330_BbsI",
          forwardPrefix: "CACC",
          reversePrefix: "AAAC",
          prependGForU6: true,
        },
      });
      expect(CAS_ENZYMES.SaCas9).toMatchObject({
        pam: "NNGRRT",
        pamSide: "3_prime",
        spacerLength: 21,
        cutOffsetFromPam: -3,
      });
      expect(CAS_ENZYMES.Cas12a).toMatchObject({
        pam: "TTTV",
        pamSide: "5_prime",
        spacerLength: 23,
        cutOffsetFromPam: 18,
      });
      expect(CAS_ENZYMES.SpRY).toMatchObject({
        pam: "NRN",
        pamSide: "3_prime",
        spacerLength: 20,
        cutOffsetFromPam: -3,
      });
      expect(CAS_ENZYMES.xCas9).toMatchObject({
        pam: "NG",
        pamSide: "3_prime",
        spacerLength: 20,
        cutOffsetFromPam: -3,
      });
      expect(CRISPR_CLONING_VECTORS.pX330_BbsI.enzyme).toBe("BbsI");
      expect(CRISPR_CLONING_VECTORS.lentiCRISPRv2_BsmBI.enzyme).toBe("BsmBI");
    });

    it("provides calibrated Doench Rule Set 2 weights distinguishing high vs low efficacy guides", () => {
      expect(DOENCH_RS2_WEIGHTS.contextLength).toBe(30);
      expect(Object.keys(DOENCH_RS2_WEIGHTS.singleNt).length).toBeGreaterThan(20);
      expect(Object.keys(DOENCH_RS2_WEIGHTS.dinucleotide).length).toBeGreaterThan(10);

      // Optimal guide: 50% GC, G at spacer pos 20, C at PAM N, no TTTT
      const strongContext = "CAAC" + "GGCGAGGAAGTCAGACCAGG" + "CGG" + "CAT";
      // Poor guide: low GC, TTTT poly-T terminator, C at spacer pos 20, T at PAM N, G at +1
      const weakContext = "GGGG" + "TTTTAAATTTAAATTTAAAC" + "TGG" + "GGG";

      const strongScore = scoreDoenchRS2(strongContext);
      const weakScore = scoreDoenchRS2(weakContext);

      expect(strongScore).toBeGreaterThan(65);
      expect(strongScore).toBeLessThanOrEqual(100);
      expect(weakScore).toBeGreaterThanOrEqual(0);
      expect(weakScore).toBeLessThan(35);
      expect(strongScore).toBeGreaterThan(weakScore + 35);
    });
  });
});
