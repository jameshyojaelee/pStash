import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  type Construct,
  type RestrictionEnzyme,
  PUC19_CONSTRUCT,
  createBaseConstruct,
  findPrimerBindingSites,
  findRestrictionSites,
  formatHttpApiError,
  parseFasta,
  parseGenBank,
  parseGenBankLocation,
  parseGenBankMulti,
  parseJsonResponse,
  redactSecrets,
  remapPrimersFromSpan,
  reverseComplement,
  simulateDigest,
  simulateGatewayBP,
  simulateTopoTaCloning,
  writeGenBank,
} from "./index";
import { GATEWAY_ATT_SITES } from "./cloning/gateway";

describe("Loop 2 Scientific Rigor & Parser/Security Hardening (@pstash/bio-core)", () => {
  describe("PS-P1-1: Circular vs linear shared-topCut double digest overhang preservation", () => {
    const ecoRv: RestrictionEnzyme = {
      name: "EcoRV",
      recognitionSeq: "GATATC",
      topCutOffset: 3,
      bottomCutOffset: 3,
      overhangType: "blunt",
      isPalindromic: true,
      enzymeClass: "TypeII",
      methylation: {},
      isCommon: true,
    };
    const testSticky5: RestrictionEnzyme = {
      name: "TestSticky5",
      recognitionSeq: "GATATC",
      topCutOffset: 3,
      bottomCutOffset: 7,
      overhangType: "5_prime",
      isPalindromic: true,
      enzymeClass: "TypeIIS",
      methylation: {},
      isCommon: false,
    };
    const ecoRI: RestrictionEnzyme = {
      name: "EcoRI",
      recognitionSeq: "GAATTC",
      topCutOffset: 1,
      bottomCutOffset: 5,
      overhangType: "5_prime",
      isPalindromic: true,
      enzymeClass: "TypeII",
      methylation: {},
      isCommon: true,
    };

    it("never zero-clips sticky overhangs to blunt on single-group circular shared-topCut double digests", () => {
      // GATATC at index 10 -> topCut = 13; EcoRV bottomCut = 13 (blunt), TestSticky5 bottomCut = 17 (5' overhang ATCA)
      const seq = "AAAAAAAAAA" + "GATATCAA" + "C".repeat(82);
      expect(seq).toHaveLength(100);

      const linFrags = simulateDigest(
        { sequence: seq, topology: "linear" },
        ["EcoRV", "TestSticky5"],
        { enzymes: [ecoRv, testSticky5] },
      );
      const circFrags = simulateDigest(
        { sequence: seq, topology: "circular" },
        ["EcoRV", "TestSticky5"],
        { enzymes: [ecoRv, testSticky5] },
      );

      expect(linFrags).toHaveLength(2);
      expect(linFrags[1].leftEnd).toMatchObject({
        type: "5_prime",
        sequence: "ATCA",
        length: 4,
        enzymeName: "TestSticky5",
      });

      expect(circFrags).toHaveLength(1);
      expect(circFrags[0].leftEnd).toEqual(linFrags[1].leftEnd);
      expect(circFrags[0].rightEnd).toMatchObject({
        type: "blunt",
        sequence: "",
        length: 0,
        enzymeName: "EcoRV",
      });
    });

    it("preserves sticky overhangs across multi-cut-group circular plasmids sharing topCut", () => {
      // Cut group 1 at index 10 (topCut = 13, shared EcoRV + TestSticky5); Cut group 2 at index 55 (EcoRI, topCut = 56)
      const seq =
        "AAAAAAAAAA" +
        "GATATCAA" +
        "C".repeat(37) +
        "GAATTC" +
        "G".repeat(39);
      expect(seq).toHaveLength(100);

      const circFrags = simulateDigest(
        { sequence: seq, topology: "circular" },
        ["EcoRV", "TestSticky5", "EcoRI"],
        { enzymes: [ecoRv, testSticky5, ecoRI] },
      );

      expect(circFrags).toHaveLength(2);
      // Fragment 0 runs from topCut 13 -> 56: leftEnd is TestSticky5 (5' ATCA), rightEnd is EcoRI (5' AATT)
      expect(circFrags[0].leftEnd).toMatchObject({
        type: "5_prime",
        sequence: "ATCA",
        length: 4,
        enzymeName: "TestSticky5",
      });
      expect(circFrags[0].rightEnd).toMatchObject({
        type: "5_prime",
        sequence: "AATT",
        length: 4,
        enzymeName: "EcoRI",
      });
      // Fragment 1 wraps 56 -> 13: leftEnd is EcoRI (5' AATT), rightEnd is EcoRV (blunt)
      expect(circFrags[1].wrapsOrigin).toBe(true);
      expect(circFrags[1].leftEnd.type).toBe("5_prime");
      expect(circFrags[1].rightEnd).toMatchObject({
        type: "blunt",
        sequence: "",
        length: 0,
        enzymeName: "EcoRV",
      });
    });
  });

  describe("PS-P1-2: Circular origin-spanning CutSite.wrapsOrigin, protein guard, primer remapping & hybridization", () => {
    it("populates wrapsOrigin on CutSite (motif wrap & Type IIS cut wrap), strips whitespace, and guards protein constructs", () => {
      // 1. Protein construct returns [] immediately even if amino acids spell GAATTC
      const prot = createBaseConstruct({
        name: "FakeEcoRIProtein",
        sequence: "MGAATTCKLM",
        topology: "linear",
        moleculeType: "protein",
      });
      expect(findRestrictionSites(prot, { enzymeNames: ["EcoRI"] })).toEqual([]);
      expect(simulateDigest(prot, ["EcoRI"])).toEqual([]);

      // 2. Origin-spanning EcoRI on 100-bp circular DNA (GAA at 97..100, TTC at 0..3) + internal whitespace
      const circSeqWithWs = "TTC" + "A".repeat(45) + " \n\t " + "A".repeat(49) + "GAA";
      const circ = createBaseConstruct({
        name: "OriginEcoRI",
        sequence: circSeqWithWs,
        topology: "circular",
        moleculeType: "dsDNA",
      });
      const ecoHits = findRestrictionSites(circ, { enzymeNames: ["EcoRI"] });
      expect(ecoHits).toHaveLength(1);
      expect(ecoHits[0]).toMatchObject({
        enzymeName: "EcoRI",
        recognitionStart: 97,
        recognitionEnd: 3,
        topCut: 98,
        bottomCut: 2,
        wrapsOrigin: true,
      });

      // Linear construct with same sequence does not wrap
      expect(
        findRestrictionSites({ ...circ, topology: "linear" }, { enzymeNames: ["EcoRI"] }),
      ).toEqual([]);

      // 3. Type IIS BsaI where recognition [91..97) does NOT wrap, but cleavage overhang [98..2) DOES wrap origin
      const bsaWrapSeq = "CC" + "T".repeat(89) + "GGTCTCA" + "GG";
      expect(bsaWrapSeq).toHaveLength(100);
      const bsaSites = findRestrictionSites(
        { sequence: bsaWrapSeq, topology: "circular" },
        { enzymeNames: ["BsaI"] },
      );
      expect(bsaSites).toHaveLength(1);
      expect(bsaSites[0].recognitionStart).toBe(91);
      expect(bsaSites[0].recognitionEnd).toBe(97);
      expect(bsaSites[0].topCut).toBe(98);
      expect(bsaSites[0].bottomCut).toBe(2);
      expect(bsaSites[0].wrapsOrigin).toBe(true);
    });

    it("preserves circular origin-wrapping primers across remapPrimersFromSpan (circular, reversed, unwrapped, TOPO, Gateway)", () => {
      const seq = "ATGCGTACGT".repeat(10); // 100 bp
      const wrapPrimerSeq = seq.slice(90) + seq.slice(0, 10); // 20 bp across origin
      const circParent: Construct = {
        ...createBaseConstruct({
          name: "pWrapPrimer",
          sequence: seq,
          topology: "circular",
          moleculeType: "dsDNA",
        }),
        primers: [
          {
            id: "prm-wrap",
            name: "OriginFwd",
            sequence: wrapPrimerSeq,
            start: 90,
            end: 10,
            strand: 1,
          },
        ],
      };

      // Default full-span [0, 100) projection on circular parent re-wraps { start: 90, end: 10 }
      const directRemap = remapPrimersFromSpan(circParent, 0, 100, 100, false, false, 0);
      expect(directRemap).toHaveLength(1);
      expect(directRemap[0]).toMatchObject({ start: 90, end: 10, strand: 1 });

      // Explicit isCircular=true reversed full-span flips strand and re-wraps { start: 90, end: 10 }
      const revCircRemap = remapPrimersFromSpan(
        circParent,
        0,
        100,
        100,
        false,
        true,
        0,
        "rc",
        undefined,
        true,
      );
      expect(revCircRemap).toHaveLength(1);
      expect(revCircRemap[0]).toMatchObject({ start: 90, end: 10, strand: -1 });

      // Explicit linear target (isCircular=false) drops origin-split primer cleanly
      expect(
        remapPrimersFromSpan(circParent, 0, 100, 100, false, false, 0, "", undefined, false),
      ).toEqual([]);

      // Unwrapping span [80, 20) (length 40, wrapsOrigin=true) merges [10..20) + [20..30) -> { start: 10, end: 30 }
      const unwrappedRemap = remapPrimersFromSpan(circParent, 80, 20, 40, true, false, 0);
      expect(unwrappedRemap).toHaveLength(1);
      expect(unwrappedRemap[0]).toMatchObject({ start: 10, end: 30, strand: 1 });

      // TOPO-TA preserves origin-wrapping vector primers when inserting at coordinate 50
      const topoVector: Construct = {
        ...createBaseConstruct({
          name: "pTopoVec",
          sequence: "G".repeat(45) + "CCCTT" + "AAGGG" + "C".repeat(45),
          topology: "circular",
          moleculeType: "dsDNA",
        }),
        primers: [
          {
            id: "p-vec-origin",
            name: "VecOriginPrm",
            sequence: "C".repeat(10) + "G".repeat(10),
            start: 90,
            end: 10,
            strand: 1,
          },
        ],
      };
      const topoIns = createBaseConstruct({
        name: "Ins",
        sequence: "ATGGCTAGCATGGCTAGCATGGCTAGCA",
        topology: "linear",
        moleculeType: "dsDNA",
      });
      const topoRes = simulateTopoTaCloning({
        mode: "zero_blunt",
        vector: topoVector,
        insert: topoIns,
        insertionSite: 50,
      });
      const preservedTopoPrm = topoRes.construct.primers.find((p) => p.name === "VecOriginPrm");
      expect(preservedTopoPrm).toBeDefined();
      expect(preservedTopoPrm!.start).toBeGreaterThan(preservedTopoPrm!.end);
      expect(preservedTopoPrm!.end).toBe(10);

      // Gateway BP preserves origin-wrapping donor vector primers outside [attP1..attP2]
      const donorSeq =
        "G".repeat(20) +
        GATEWAY_ATT_SITES.attP1 +
        "ATGC".repeat(15) +
        reverseComplement(GATEWAY_ATT_SITES.attP2, false) +
        "T".repeat(20);
      const donorVec: Construct = {
        ...createBaseConstruct({
          name: "pDONR_Wrap",
          sequence: donorSeq,
          topology: "circular",
          moleculeType: "dsDNA",
        }),
        primers: [
          {
            id: "p-donr-origin",
            name: "DonrOriginPrm",
            sequence: "T".repeat(10) + "G".repeat(10),
            start: donorSeq.length - 10,
            end: 10,
            strand: 1,
          },
        ],
      };
      const attBAmplicon = createBaseConstruct({
        name: "attB_PCR",
        sequence:
          "GGGG" +
          GATEWAY_ATT_SITES.attB1 +
          "ATGGTGAGCAAGGGCGAGGAGCTGTTC" +
          reverseComplement(GATEWAY_ATT_SITES.attB2, false) +
          "CCCC",
        topology: "linear",
        moleculeType: "dsDNA",
      });
      const bpRes = simulateGatewayBP({ insert: attBAmplicon, donorVector: donorVec });
      const preservedBpPrm = bpRes.construct.primers.find((p) => p.name === "DonrOriginPrm");
      expect(preservedBpPrm).toBeDefined();
      expect(preservedBpPrm!.start).toBeGreaterThan(preservedBpPrm!.end);
      expect(preservedBpPrm!.end).toBe(10);
    });

    it("resolves full-circle annealLen === seqLen without end === start ambiguity in findPrimerBindingSites", () => {
      const tinyCirc = createBaseConstruct({
        name: "Tiny24",
        sequence: "ATGGCTAGCGAATTTCTGAAACCT", // 24 bp
        topology: "circular",
        moleculeType: "dsDNA",
      });
      // Rotated 24-bp primer starting at index 6 wraps across origin 0 and spans all 24 bp
      const rotatedFullPrimer = tinyCirc.sequence.slice(6) + tinyCirc.sequence.slice(0, 6);
      const hits = findPrimerBindingSites(tinyCirc, rotatedFullPrimer, { strand: 1, minTmC: 20 });
      expect(hits).toHaveLength(1);
      expect(hits[0].start).toBe(6);
      expect(hits[0].wrapsOrigin).toBe(true);
      expect(hits[0].end).toBe(30); // start + seqLen (never collapsed to end === start === 6)
    });
  });

  describe("PS-P1-3: Malformed GenBank & FASTA resilience", () => {
    it("splits concatenated GenBank records missing // without injecting header tokens into ORIGIN DNA", () => {
      const malformedMulti = [
        "LOCUS       RecOne                  10 bp    DNA     linear   SYN 01-JAN-2026",
        "ORIGIN",
        "        1 atgcatgcat",
        "LOCUS       RecTwo                  10 bp    DNA     circular SYN 01-JAN-2026",
        "ORIGIN",
        "        1 gggggccccc",
      ].join("\n");

      const records = parseGenBankMulti(malformedMulti);
      expect(records).toHaveLength(2);
      expect(records[0].name).toBe("RecOne");
      expect(records[0].sequence).toBe("ATGCATGCAT");
      expect(records[1].name).toBe("RecTwo");
      expect(records[1].topology).toBe("circular");
      expect(records[1].sequence).toBe("GGGGGCCCCC");
    });

    it("handles uppercase COMPLEMENT/JOIN/ORDER/BOND locations, missing locus names, 2-8 space features, and safeKey wrapping", () => {
      // 1. Case-insensitive location operators
      expect(parseGenBankLocation("COMPLEMENT(10..20)", 100)).toEqual({
        segments: [{ start: 9, end: 20 }],
        strand: -1,
      });
      expect(parseGenBankLocation("JOIN(COMPLEMENT(30..40),COMPLEMENT(10..20))", 100)).toEqual({
        segments: [
          { start: 9, end: 20 },
          { start: 29, end: 40 },
        ],
        strand: -1,
      });
      expect(parseGenBankLocation("ORDER(1..5,10..15)", 100)).toMatchObject({
        segments: [
          { start: 0, end: 5 },
          { start: 9, end: 15 },
        ],
        operator: "order",
      });

      // 2. Missing locus name + 4-space feature header + lowercase origin
      const gbMissingNameAnd4Space = [
        "locus       20 bp    DNA     circular",
        "FEATURES             Location/Qualifiers",
        "    CDS             COMPLEMENT(4..18)",
        '                    /label="MyCDS"',
        '                    /note="wrapped prose',
        '    continuation line that is not a feature"',
        "origin",
        "        1 atgcgtacgt atgcgtacgt",
        "//",
      ].join("\n");

      const parsed = parseGenBank(gbMissingNameAnd4Space);
      expect(parsed.name).toBe("Untitled");
      expect(parsed.topology).toBe("circular");
      expect(parsed.sequence).toBe("ATGCGTACGTATGCGTACGT");
      expect(parsed.features).toHaveLength(1);
      expect(parsed.features[0]).toMatchObject({
        name: "MyCDS",
        type: "CDS",
        strand: -1,
        segments: [{ start: 3, end: 18 }],
      });
      expect(parsed.features[0].notes).toContain("continuation line that is not a feature");

      // 3. Qualifier key sanitization during writeGenBank wraps cleanly within 80 cols
      const withLongDirtyQual: Construct = {
        ...createBaseConstruct({
          name: "WrapQualTest",
          sequence: PUC19_CONSTRUCT.sequence.slice(0, 60),
          topology: "linear",
          moleculeType: "dsDNA",
        }),
        features: [
          {
            id: "f1",
            name: "TestFeat",
            type: "misc_feature",
            strand: 1,
            color: "#3B82F6",
            segments: [{ start: 0, end: 30 }],
            qualifiers: {
              "invalid!@#key$$$name": [
                "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron",
              ],
            },
          },
        ],
      };
      const serialized = writeGenBank(withLongDirtyQual);
      for (const line of serialized.split("\n")) {
        expect(line.length).toBeLessThanOrEqual(80);
      }
    });

    it("guards full FASTA buffers (and gunzip) against NUL bytes past 512B and flags/rejects corrupt sequence lines", () => {
      // 1. NUL byte at offset 900 (> 512) is rejected
      const lateNul = new Uint8Array(1024).fill(0x41);
      lateNul[0] = 0x3e; // '>'
      lateNul[1] = 0x73; // 's'
      lateNul[2] = 0x0a; // '\n'
      lateNul[900] = 0x00;
      expect(() => parseFasta(lateNul)).toThrow(/binary/i);

      // 2. Gzipped binary stream with NUL is rejected
      const gzLateNul = new Uint8Array(gzipSync(Buffer.from(lateNul)));
      expect(() => parseFasta(gzLateNul, "corrupt.fa.gz")).toThrow(/binary/i);

      // 3. Corrupt digits/symbols & gaps emit structured parseWarnings in permissive mode and throw in strict mode
      const corruptFasta = ">seq_corrupt\n1 ATGC-123!@#GTAC\n";
      const permissive = parseFasta(corruptFasta);
      expect(permissive).toHaveLength(1);
      expect(permissive[0].sequence).toBe("ATGCGTAC");
      expect(permissive[0].metadata.parseWarnings).toBeDefined();
      expect(permissive[0].metadata.parseWarnings!.join(" ")).toMatch(/digit/i);
      expect(permissive[0].metadata.parseWarnings!.join(" ")).toMatch(/!@#/);
      expect(permissive[0].metadata.parseWarnings!.join(" ")).toMatch(/gap/i);

      expect(() => parseFasta(corruptFasta, { strict: true })).toThrow(/Invalid FASTA sequence/i);

      // 4. Pure-garbage non-residue sequence body throws even in default mode
      expect(() => parseFasta(">garbage_only\n12345 !@#$%\n")).toThrow(/no valid residues/i);
    });
  });

  describe("PS-P1-4: Secret & Bearer token redaction across HTTP error formatters", () => {
    it("redacts Anthropic, OpenAI, Gemini, Notion, Google OAuth, Bearer/Basic, and URL query tokens even across slice boundaries", () => {
      const leakedBody = JSON.stringify({
        error: {
          message:
            "Invalid credentials: sk-ant-api03-SECRETKEY1234567890abcdef and sk-proj-OPENAISUPERSECRET1234567890 " +
            "and Bearer ntn_SECRETTOKEN987654321 and secret_NOTIONLEGACY987654321 and AIzaSySECRETKEY1234567890 " +
            "and ya29.a0AfH6SMBxGOOGLETOKEN12345 and https://example.org/v1?api_key=MYQUERYKEY999&refresh_token=1//0gREFRESHSECRET1234567890",
        },
      });

      const httpOut = formatHttpApiError("Notion", {
        status: 401,
        ok: false,
        text: leakedBody,
        headers: {},
      });

      for (const out of [httpOut, redactSecrets(leakedBody)]) {
        expect(out).not.toContain("sk-ant-");
        expect(out).not.toContain("SECRETKEY");
        expect(out).not.toContain("OPENAISUPERSECRET");
        expect(out).not.toContain("ntn_SECRETTOKEN");
        expect(out).not.toContain("secret_NOTIONLEGACY");
        expect(out).not.toContain("AIzaSy");
        expect(out).not.toContain("ya29.");
        expect(out).not.toContain("MYQUERYKEY999");
        expect(out).not.toContain("REFRESHSECRET");
        expect(out).toContain("[REDACTED]");
      }

      // Truncation-boundary test: secret starting at index 292 (straddling 300-char formatHttpApiError cap) is redacted BEFORE slicing
      const boundaryText = `${"x".repeat(292)}sk-ant-api03-BOUNDARYSECRET1234567890`;
      const boundaryHttp = formatHttpApiError("Notion", {
        status: 401,
        ok: false,
        text: boundaryText,
        headers: {},
      });
      expect(boundaryHttp).not.toContain("sk-ant");
      expect(boundaryHttp).not.toContain("BOUNDARYSECRET");

      // parseJsonResponse redacts secrets when upstream returns non-JSON text
      expect(() =>
        parseJsonResponse("Google", {
          status: 502,
          ok: false,
          text: "Upstream gateway failed for Bearer ya29.a0SECRETGATEWAYTOKEN12345",
          headers: {},
        }),
      ).toThrow(/Bearer \[REDACTED\]/);
    });
  });
});
