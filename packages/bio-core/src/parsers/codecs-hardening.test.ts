import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
} from "../fixtures/starter-plasmids";
import { extractFeatureSequence } from "../sequence/translation";
import type { Construct, HistoryOperation } from "../types/construct";
import {
  concatBytes,
  createBaseConstruct,
  detectFormat,
  encodeUtf8,
  parseAb1,
  parseEmbl,
  parseEmblMulti,
  parseFasta,
  parseFastq,
  parseGenBank,
  parseGenBankLocation,
  parseGenBankMulti,
  parseGff3,
  parseMultipleConstructs,
  parsePstash,
  parseSnapGene,
  parseZtr,
  serializeMultipleConstructs,
  stripHtmlTags,
  wrapZlibStored,
  writeEmbl,
  writeEmblMulti,
  writeFasta,
  writeFastq,
  writeGenBank,
  writeGenBankMulti,
  writeGff3,
  writeGff3Multi,
  writePstash,
  writeSnapGene,
} from "./index";

// ============================================================================
// Helper Builders for Synthetic Binary Tests (SnapGene TLV, ABIF elemType=5, ZTR CNF4)
// ============================================================================

function makeTlv(packetType: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = packetType & 0xff;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

function buildCustomSnapGene(extraPackets: Array<{ type: number; payload: Uint8Array }>): Uint8Array {
  const cookie = new Uint8Array(14);
  cookie.set(encodeUtf8("SnapGene"), 0);
  const cv = new DataView(cookie.buffer);
  cv.setUint16(8, 1, false); // DNA
  cv.setUint16(10, 14, false);
  cv.setUint16(12, 4, false);

  const seq = "ATGCGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTAC";
  const seqPayload = new Uint8Array(1 + seq.length);
  seqPayload[0] = 0x03; // circular + dsDNA
  seqPayload.set(encodeUtf8(seq), 1);

  return concatBytes([
    makeTlv(0x09, cookie),
    makeTlv(0x00, seqPayload),
    ...extraPackets.map((p) => makeTlv(p.type, p.payload)),
  ]);
}

function buildAb1WithDataElemType(elemType: number, traceVals: number[]): Uint8Array {
  const encodeU16BE = (arr: number[]) => {
    const buf = new Uint8Array(arr.length * 2);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < arr.length; i++) dv.setUint16(i * 2, arr[i], false);
    return buf;
  };
  const seq = "GATC";
  const quals = [40, 40, 40, 40];
  const peaks = [0, 1, 2, 3];
  const specs = [
    { tag: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: encodeUtf8("GATC") },
    { tag: "DATA", num: 9, elemType, elemSize: 2, numElems: traceVals.length, data: encodeU16BE(traceVals) },
    { tag: "DATA", num: 10, elemType, elemSize: 2, numElems: traceVals.length, data: encodeU16BE(traceVals) },
    { tag: "DATA", num: 11, elemType, elemSize: 2, numElems: traceVals.length, data: encodeU16BE(traceVals) },
    { tag: "DATA", num: 12, elemType, elemSize: 2, numElems: traceVals.length, data: encodeU16BE(traceVals) },
    { tag: "PBAS", num: 2, elemType: 2, elemSize: 1, numElems: seq.length, data: encodeUtf8(seq) },
    { tag: "PCON", num: 2, elemType: 1, elemSize: 1, numElems: quals.length, data: new Uint8Array(quals) },
    { tag: "PLOC", num: 2, elemType: 5, elemSize: 2, numElems: peaks.length, data: encodeU16BE(peaks) },
  ];

  let dataOffset = 128;
  const payloadChunks: Uint8Array[] = [];
  const offsets: number[] = [];
  for (const s of specs) {
    if (s.data.length <= 4) {
      offsets.push(0);
    } else {
      offsets.push(dataOffset);
      payloadChunks.push(s.data);
      dataOffset += s.data.length;
    }
  }

  const dirOffset = dataOffset;
  const dirBytes = new Uint8Array(specs.length * 28);
  const dirView = new DataView(dirBytes.buffer);
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const off = i * 28;
    dirBytes.set(encodeUtf8(s.tag), off);
    dirView.setUint32(off + 4, s.num, false);
    dirView.setUint16(off + 8, s.elemType, false);
    dirView.setUint16(off + 10, s.elemSize, false);
    dirView.setUint32(off + 12, s.numElems, false);
    dirView.setUint32(off + 16, s.data.length, false);
    if (s.data.length <= 4) {
      dirBytes.set(s.data, off + 20);
    } else {
      dirView.setUint32(off + 20, offsets[i], false);
    }
  }

  const header = new Uint8Array(128);
  const hv = new DataView(header.buffer);
  header.set(encodeUtf8("ABIF"), 0);
  hv.setUint16(4, 101, false);
  header.set(encodeUtf8("tdir"), 6);
  hv.setUint32(10, 1, false);
  hv.setUint16(14, 1023, false);
  hv.setUint16(16, 28, false);
  hv.setUint32(18, specs.length, false);
  hv.setUint32(22, specs.length * 28, false);
  hv.setUint32(26, dirOffset, false);

  return concatBytes([header, ...payloadChunks, dirBytes]);
}

function buildZtrWithSignedCnf4(sequence: string, signedBytes: number[]): Uint8Array {
  const makeChunk = (type: string, data: Uint8Array) => {
    const hdr = new Uint8Array(12);
    const dv = new DataView(hdr.buffer);
    hdr.set(encodeUtf8(type), 0);
    dv.setUint32(4, 0, false);
    dv.setUint32(8, data.length, false);
    return concatBytes([hdr, data]);
  };
  const header = new Uint8Array([0xae, 0x5a, 0x54, 0x52, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);
  const baseData = concatBytes([new Uint8Array([0, 0]), encodeUtf8(sequence)]);
  const cnfBytes = new Uint8Array(signedBytes.map((v) => v & 0xff));
  const cnfRaw = concatBytes([new Uint8Array([0, 0]), cnfBytes]);
  const cnfZlib = wrapZlibStored(cnfRaw);
  const cnfHdr = new Uint8Array(5);
  cnfHdr[0] = 2;
  new DataView(cnfHdr.buffer).setUint32(1, cnfRaw.length, true);
  const cnfData = concatBytes([cnfHdr, cnfZlib]);
  return concatBytes([header, makeChunk("BASE", baseData), makeChunk("CNF4", cnfData)]);
}

// ============================================================================
// 1. Multi-Record Readers & Writers
// ============================================================================

describe("Hardening 1: Multi-record readers, writers & Vector NTI multi-record routing", () => {
  it("parses and writes multi-record EMBL and UniProt flat files cleanly via parseEmblMulti, writeEmblMulti & parseMultipleConstructs", () => {
    const multiEmbl = writeEmblMulti([PUC19_CONSTRUCT, PET28A_EGFP_CONSTRUCT]);
    expect(detectFormat(multiEmbl).format).toBe("embl");

    const parsedDirect = parseEmblMulti(multiEmbl);
    expect(parsedDirect).toHaveLength(2);
    expect(parsedDirect[0].name).toBe("pUC19");
    expect(parsedDirect[0].sequence).toBe(PUC19_CONSTRUCT.sequence);
    expect(parsedDirect[1].name).toBe("pET28a-eGFP");
    expect(parsedDirect[1].sequence).toBe(PET28A_EGFP_CONSTRUCT.sequence);

    const parsedUniversal = parseMultipleConstructs(multiEmbl);
    expect(parsedUniversal).toHaveLength(2);
    expect(parsedUniversal[1].sequence).toBe(PET28A_EGFP_CONSTRUCT.sequence);

    // Multi-record UniProt flat file
    const multiUniprot = `ID   GFP_AEQVI               Reviewed;          10 AA.
AC   P42212;
DE   RecName: Full=Green fluorescent protein;
SQ   SEQUENCE   10 AA;
     MVSKGEELFT                                                        10
//
ID   INS_HUMAN               Reviewed;          10 AA.
AC   P01308;
DE   RecName: Full=Insulin;
SQ   SEQUENCE   10 AA;
     MALWMRLLPL                                                        10
//
`;
    expect(detectFormat(multiUniprot).format).toBe("uniprot");
    const uniprotList = parseMultipleConstructs(multiUniprot);
    expect(uniprotList).toHaveLength(2);
    expect(uniprotList[0].name).toBe("GFP_AEQVI");
    expect(uniprotList[0].moleculeType).toBe("protein");
    expect(uniprotList[0].sequence).toBe("MVSKGEELFT");
    expect(uniprotList[1].name).toBe("INS_HUMAN");
    expect(uniprotList[1].sequence).toBe("MALWMRLLPL");
  });

  it("roundtrips multi-record constructs via writeGenBankMulti, writeEmblMulti, writeGff3Multi & serializeMultipleConstructs", () => {
    const pair = [PUC19_CONSTRUCT, PET28A_EGFP_CONSTRUCT];

    for (const fmt of ["genbank", "ape", "fasta", "embl", "gff3"] as const) {
      const serialized = serializeMultipleConstructs(pair, fmt);
      expect(typeof serialized).toBe("string");
      const reparsed = parseMultipleConstructs(serialized);
      expect(reparsed).toHaveLength(2);
      expect(reparsed[0].sequence).toBe(PUC19_CONSTRUCT.sequence);
      expect(reparsed[1].sequence).toBe(PET28A_EGFP_CONSTRUCT.sequence);
    }

    // Verify dedicated helpers directly
    expect(parseGenBankMulti(writeGenBankMulti(pair))).toHaveLength(2);
    expect(parseGff3(writeGff3Multi(pair)).constructs).toHaveLength(2);
    // Single-record GFF3 multi has only ONE ##gff-version 3 and ONE ##FASTA header
    const gffMulti = writeGff3Multi(pair);
    expect(gffMulti.match(/^##gff-version 3$/gm)).toHaveLength(1);
    expect(gffMulti.match(/^##FASTA$/gm)).toHaveLength(1);

    // Single-construct export via serializeMultipleConstructs works for binary formats too
    const singleDna = serializeMultipleConstructs([PUC19_CONSTRUCT], "dna");
    expect(singleDna).toBeInstanceOf(Uint8Array);
    expect(parseSnapGene(singleDna as Uint8Array).sequence).toBe(PUC19_CONSTRUCT.sequence);

    // Multi-construct export to single-only formats throws a clear error
    expect(() => serializeMultipleConstructs(pair, "dna")).toThrow(/single construct/i);
    expect(() => serializeMultipleConstructs([], "genbank")).toThrow(/empty/i);
  });

  it("does not drop records 2..N when a multi-record GenBank file mentions 'Vector NTI' in COMMENT", () => {
    const multiVntGb = `LOCUS       pVector1                  30 bp    ds-DNA  circular SYN 01-JAN-2026
DEFINITION  First plasmid exported by Vector NTI.
COMMENT     This file is created by Vector NTI
COMMENT     VNTNAME|pVectorOne|
FEATURES             Location/Qualifiers
     CDS             1..24
                     /label="Gene1"
                     /vntifkey="4"
ORIGIN
        1 atgcgtacgt acgtacgtac gtacgtacgt
//
LOCUS       pVector2                  24 bp    ds-DNA  linear   SYN 01-JAN-2026
DEFINITION  Second plasmid in the same multi-record file.
FEATURES             Location/Qualifiers
     promoter        1..15
                     /label="Prom2"
                     /vntifkey="30"
ORIGIN
        1 ttgacagcta gctcagtcct aggt
//
LOCUS       pVector3                  18 bp    ds-DNA  circular SYN 01-JAN-2026
DEFINITION  Third plasmid.
ORIGIN
        1 ggccggccaa ttaattcc
//
`;
    expect(detectFormat(multiVntGb, "bundle.gb").format).toBe("vector-nti");
    const parsed = parseMultipleConstructs(multiVntGb, "bundle.gb");
    expect(parsed).toHaveLength(3);
    expect(parsed[0].name).toBe("pVectorOne");
    expect(parsed[0].features[0].color).toBe("#6366F1");
    expect(parsed[1].name).toBe("pVector2");
    expect(parsed[1].sequence).toBe("TTGACAGCTAGCTCAGTCCTAGGT");
    expect(parsed[1].features[0].color).toBe("#F59E0B");
    expect(parsed[2].name).toBe("pVector3");
    expect(parsed[2].sequence).toBe("GGCCGGCCAATTAATTCC");
  });
});

// ============================================================================
// 2. GenBank / ApE Newline, Metadata, Color & Feature-Type Preservation
// ============================================================================

describe("Hardening 2: GenBank / ApE newlines, metadata, primers, colors, feature types & minimal parsing", () => {
  it("indents embedded newlines in /note, qualifiers, and DEFINITION so re-parsing never triggers header switches or // breaks", () => {
    const adversarial = createBaseConstruct({
      name: "pNewlineSafe",
      description: "First line of definition\nORIGIN\nSecond line of definition",
      sequence: "ATGCGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGT",
      topology: "circular",
      moleculeType: "dsDNA",
    });
    adversarial.features.push({
      id: "f1",
      name: "AdversarialCDS",
      type: "CDS",
      segments: [{ start: 0, end: 30 }],
      strand: 1,
      color: "#6366F1",
      notes: "Line one\nORIGIN\n//\nLOCUS fake 10 bp\n/injected=\"bad\"\nFinal line",
      qualifiers: {
        custom_tag: ["val1\r\n//\r\nORIGIN\r\nval2"],
      },
    });

    const gb = writeGenBank(adversarial);

    // Check multiline DEFINITION continuation lines are indented with 12 spaces
    expect(gb).toContain("DEFINITION  First line of definition\n            ORIGIN\n            Second line of definition.");

    // Check EVERY qualifier continuation line inside FEATURES starts with 21 spaces
    const featSection = gb.slice(gb.indexOf("FEATURES"), gb.indexOf("\nORIGIN\n"));
    for (const line of featSection.split("\n").slice(1)) {
      expect(line.startsWith("     ")).toBe(true);
    }

    // Re-parse must recover a SINGLE intact construct with exact sequence and feature
    const parsedAll = parseGenBankMulti(gb);
    expect(parsedAll).toHaveLength(1);
    const parsed = parsedAll[0];
    expect(parsed.sequence).toBe(adversarial.sequence);
    expect(parsed.description).toContain("First line of definition");
    expect(parsed.description).toContain("Second line of definition");
    expect(parsed.features).toHaveLength(1);
    expect(parsed.features[0].notes).toContain("Line one");
    expect(parsed.features[0].notes).toContain("Final line");
    expect(parsed.features[0].qualifiers?.custom_tag?.[0]).toContain("val1");
    expect(parsed.features[0].qualifiers?.custom_tag?.[0]).toContain("val2");
  });

  it("preserves GenBank REFERENCE, COMMENT, KEYWORDS, SOURCE, ORGANISM, VERSION and emits construct.primers as primer_bind features", () => {
    const richGb = `LOCUS       pRichMeta                 48 bp    ds-DNA  circular SYN 15-MAR-2026
DEFINITION  Rich metadata test plasmid.
ACCESSION   ACC999888
VERSION     ACC999888.3  GI:424242
KEYWORDS    synthetic; expression vector.
SOURCE      Escherichia coli K-12
  ORGANISM  Escherichia coli
            Bacteria; Pseudomonadota; Gammaproteobacteria.
REFERENCE   1  (bases 1 to 48)
  AUTHORS   Lovelace,A. and Turing,A.
  TITLE     Synthetic plasmid metadata preservation
  JOURNAL   J. Mol. Cloning 12 (3), 45-60 (2026)
REFERENCE   2  (bases 1 to 48)
  AUTHORS   Hopper,G.
  TITLE     Direct Submission
  JOURNAL   Submitted (15-MAR-2026)
COMMENT     Built by cloning team.
            Verified by Plasmidsaurus sequencing.
FEATURES             Location/Qualifiers
     primer_bind     1..18
                     /label="ExistingPrimer"
ORIGIN
        1 atgcgtacgt acgtacgtac gtacgtacgt acgtacgtac gtacgtac
//
`;
    const parsed = parseGenBank(richGb);
    expect(parsed.metadata.customFields?.gb_version).toBe("ACC999888.3  GI:424242");
    expect(parsed.metadata.customFields?.gb_keywords).toBe("synthetic; expression vector.");
    expect(parsed.metadata.customFields?.gb_source).toBe("Escherichia coli K-12");
    expect(parsed.metadata.customFields?.gb_organism).toBe(
      "Escherichia coli\nBacteria; Pseudomonadota; Gammaproteobacteria."
    );
    expect(parsed.metadata.customFields?.gb_references).toContain("Lovelace,A.");
    expect(parsed.metadata.customFields?.gb_references).toContain("Hopper,G.");
    expect(parsed.metadata.customFields?.gb_comments).toBe(
      "Built by cloning team.\nVerified by Plasmidsaurus sequencing."
    );

    // Attach two primers: one already matching ExistingPrimer, one new
    parsed.primers = [
      {
        id: "p-existing",
        name: "ExistingPrimer",
        sequence: "ATGCGTACGTACGTACGT",
        start: 0,
        end: 18,
        strand: 1,
      },
      {
        id: "p-new",
        name: "NewRevPrimer",
        sequence: "GTACGTACGTACGTACGT",
        start: 30,
        end: 48,
        strand: -1,
        notes: "Reverse sequencing primer",
      },
    ];

    const rewritten = writeGenBank(parsed);
    const reparsed = parseGenBank(rewritten);
    expect(reparsed.metadata.customFields).toEqual(parsed.metadata.customFields);

    // ExistingPrimer should NOT be duplicated; NewRevPrimer MUST be emitted as primer_bind
    const primerFeatures = reparsed.features.filter((f) => f.type === "primer_bind");
    expect(primerFeatures).toHaveLength(2);
    expect(primerFeatures.map((f) => f.name)).toEqual(["ExistingPrimer", "NewRevPrimer"]);
    expect(primerFeatures[1].strand).toBe(-1);
    expect(primerFeatures[1].segments).toEqual([{ start: 30, end: 48 }]);
    expect(primerFeatures[1].notes).toBe("Reverse sequencing primer");
  });

  it("fixes apeColors: false stale ApEinfo color leak and respects edited f.color", () => {
    const c = createBaseConstruct({
      name: "pColorTest",
      sequence: "ATGCGTACGTACGTACGTACGTACGTACGT",
      topology: "circular",
    });
    c.features.push({
      id: "f1",
      name: "EditedColorCDS",
      type: "CDS",
      segments: [{ start: 0, end: 24 }],
      strand: 1,
      color: "#10B981", // updated green color
      qualifiers: {
        ApEinfo_fwdcolor: ["#FF0000"], // stale old red color!
        ApEinfo_revcolor: ["#FF0000"],
        color: ["#FF0000"],
      },
    });

    // apeColors: false must NEVER emit stale ApEinfo_fwdcolor / ApEinfo_revcolor or stale conflicting /color
    const noApe = writeGenBank(c, { apeColors: false });
    expect(noApe).not.toContain("ApEinfo_fwdcolor");
    expect(noApe).not.toContain("ApEinfo_revcolor");
    expect(noApe).not.toContain("#FF0000");

    // apeColors: true must emit the updated #10B981 color, NOT stale #FF0000
    const withApe = writeGenBank(c, { apeColors: true });
    expect(withApe).toContain('/ApEinfo_fwdcolor="#10B981"');
    expect(withApe).not.toContain("#FF0000");
    expect(parseGenBank(withApe).features[0].color).toBe("#10B981");
  });

  it("preserves recombination_site without 15-char truncation and prevents non-LTR repeat_region from mutating to LTR", () => {
    const c = createBaseConstruct({
      name: "pRecombRepeat",
      sequence: "ATGCGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGT",
      topology: "linear",
    });
    c.features.push({
      id: "attb1",
      name: "attB1",
      type: "recombination_site",
      segments: [{ start: 0, end: 25 }],
      strand: 1,
      color: "#F472B6",
    });

    const gb = writeGenBank(c);
    expect(gb).toContain("     recombination_site 1..25");
    expect(gb).not.toContain("recombination_s ");
    expect(parseGenBank(gb).features[0].type).toBe("recombination_site");

    // Same for EMBL
    const embl = writeEmbl(c);
    expect(embl).toContain("FT   recombination_site 1..25");
    expect(parseEmbl(embl).features[0].type).toBe("recombination_site");

    // repeat_region that is NOT an LTR must not become LTR, and original key is preserved
    const repeatGb = `LOCUS       pRepeat                   50 bp    ds-DNA  linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     repeat_region   1..20
                     /label="CRISPR_DirectRepeat"
                     /rpt_type="direct"
     repeat_region   25..45
                     /label="5' LTR"
                     /rpt_type="long_terminal_repeat"
ORIGIN
        1 atgcgtacgt acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt
//
`;
    const parsedRepeat = parseGenBank(repeatGb);
    expect(parsedRepeat.features[0].type).toBe("misc_feature");
    expect(parsedRepeat.features[0].type).not.toBe("LTR");
    expect(parsedRepeat.features[1].type).toBe("LTR");

    const rewrittenRepeat = writeGenBank(parsedRepeat);
    expect(rewrittenRepeat).toContain("     repeat_region   1..20");
    expect(rewrittenRepeat).not.toContain("_gb_key");
    const reparsedRepeat = parseGenBank(rewrittenRepeat);
    expect(reparsedRepeat.features[0].type).not.toBe("LTR");
    expect(reparsedRepeat.features[1].type).toBe("LTR");
  });

  it("parses tRNA/rRNA/ncRNA/ssDNA LOCUS lines, unindented ORIGIN lines, indented //, whitespace /label, out-of-range coords, and 0-bp caret features in .pstash.json", () => {
    const trnaGb = `LOCUS       tRNA_Ala                  24 bp    tRNA    linear   SYN 01-JAN-2026
ORIGIN
GGGCACGGGC AGCUUGCCGG AAAA
   //
`;
    const trna = parseGenBank(trnaGb);
    expect(trna.moleculeType).toBe("RNA");
    expect(trna.sequence).toBe("GGGCACGGGCAGCUUGCCGGAAAA");

    const rrnaGb = `LOCUS       16S_rRNA 16 bp rRNA linear\nORIGIN\nAUGCAUGCAUGCAUGC\n   //\n`;
    expect(parseGenBank(rrnaGb).moleculeType).toBe("RNA");

    const ncrnaGb = `LOCUS       MALAT1 16 bp ncRNA linear\nORIGIN\nAUGCAUGCAUGCAUGC\n//\n`;
    expect(parseGenBank(ncrnaGb).moleculeType).toBe("RNA");

    const ssdnaGb = `LOCUS       M13_ss 16 bp ssDNA circular\nORIGIN\nATGCATGCATGCATGC\n//\n`;
    const ssdna = parseGenBank(ssdnaGb);
    expect(ssdna.moleculeType).toBe("ssDNA");
    expect(ssdna.topology).toBe("circular");

    // Whitespace-only /label falls back to /gene or feature key; out-of-range coords clamp cleanly
    const edgeGb = `LOCUS       pEdge                     20 bp    ds-DNA  linear   SYN 01-JAN-2026
FEATURES             Location/Qualifiers
     CDS             10..999
                     /label="   "
                     /gene="FallbackGene"
     misc_feature    500..600
                     /label="BeyondEnd"
     misc_feature    10^11
                     /label="CutSite"
ORIGIN
        1 atgcgtacgt acgtacgtac
//
`;
    const edge = parseGenBank(edgeGb);
    expect(edge.features[0].name).toBe("FallbackGene");
    expect(edge.features[0].label).toBeUndefined();
    expect(edge.features[0].segments).toEqual([{ start: 9, end: 20 }]);
    expect(edge.features[1].segments).toEqual([{ start: 20, end: 20 }]);
    expect(edge.features[2].segments).toEqual([{ start: 10, end: 10 }]);

    // Clamp single-base & caret locations beyond seqLen too
    expect(parseGenBankLocation("250", 20).segments).toEqual([{ start: 20, end: 20 }]);
    expect(parseGenBankLocation("250^251", 20).segments).toEqual([{ start: 20, end: 20 }]);

    // 0-bp caret features (start === end) MUST roundtrip through .pstash.json cleanly on both linear & circular!
    const linearJson = writePstash(edge);
    const linearReparsed = parsePstash(linearJson);
    expect(linearReparsed.features[2].segments).toEqual([{ start: 10, end: 10 }]);

    const circularCaret: Construct = { ...edge, topology: "circular" };
    const circularReparsed = parsePstash(writePstash(circularCaret));
    expect(circularReparsed.features[2].segments).toEqual([{ start: 10, end: 10 }]);
  });
});

// ============================================================================
// 3. FASTA, EMBL, GFF3, FASTQ, ABIF & Format Detection
// ============================================================================

describe("Hardening 3: FASTA, EMBL, GFF3, FASTQ, ABIF & format detection", () => {
  it("sanitizes CR/LF in FASTA name/description and honors .faa extension as protein", () => {
    const c = createBaseConstruct({
      name: "My\nConstruct\rName",
      description: "Desc line 1\r\nDesc line 2",
      sequence: "ATGCGTACGT",
    });
    const fa = writeFasta(c);
    const headerLines = fa.split("\n").filter((l) => l.startsWith(">"));
    expect(headerLines).toHaveLength(1);
    expect(headerLines[0]).toBe(">My_Construct_Name Desc line 1 Desc line 2");
    const reparsedFa = parseFasta(fa)[0];
    expect(reparsedFa.name).toBe("My_Construct_Name");
    expect(reparsedFa.description).toBe("Desc line 1 Desc line 2");
    expect(reparsedFa.sequence).toBe("ATGCGTACGT");

    // .faa extension forces protein even when sequence contains only A/C/G/T
    const faaRecords = parseFasta(">pep1\nACGTACGT\n", "peptides.faa");
    expect(faaRecords[0].moleculeType).toBe("protein");
  });

  it("fixes EMBL multiline qualifiers, ID name stripping, 2-space records, blank lines in SQ, multiline DE, and ssDNA", () => {
    const emblTricky = `ID  circular_rna_test; SV 1; linear; ss-DNA; SYN; UNC; 24 BP.
XX
AC  TEST_EMBL_1;
XX
DE  Line one of EMBL description
DE  Line two of EMBL description
XX
FT  CDS             1..18
FT                  /label="TestCDS"
FT                  /note="First line
FT                  Second line"
XX
SQ  Sequence 24 BP;
     atgcgtacgt ac

     gtacgtacgt ac                                                         24
//
`;
    expect(detectFormat(emblTricky).format).toBe("embl");
    const parsed = parseEmbl(emblTricky);
    expect(parsed.name).toBe("circular_rna_test");
    expect(parsed.topology).toBe("linear");
    expect(parsed.moleculeType).toBe("ssDNA");
    expect(parsed.description).toBe("Line one of EMBL description\nLine two of EMBL description");
    expect(parsed.sequence).toBe("ATGCGTACGTACGTACGTACGTAC");
    expect(parsed.features).toHaveLength(1);

    // Roundtrip multiline /note, multiline DE, and ssDNA through writeEmbl -> parseEmbl
    parsed.features[0].notes = "Note line A\n//\nSQ\nNote line B";
    const written = writeEmbl(parsed);
    for (const line of written.split("\n")) {
      if (line.includes("Note line B")) {
        expect(line.startsWith("FT                   ")).toBe(true);
      }
    }
    const reparsed = parseEmbl(written);
    expect(reparsed.moleculeType).toBe("ssDNA");
    expect(reparsed.description).toBe("Line one of EMBL description\nLine two of EMBL description");
    expect(reparsed.sequence).toBe(parsed.sequence);
    expect(reparsed.features[0].notes).toContain("Note line A");
    expect(reparsed.features[0].notes).toContain("Note line B");
  });

  it("preserves GFF3 non-core qualifiers, sorts -1 strand shared-ID exons ascending for 5'->3' splicing, and keeps seqIds absent from ##FASTA", () => {
    const seq = "AAAAATTTTTGGGGGCCCCCAAAAATTTTT"; // 30 bp
    // Exon high = 21..25 (1-based: 21..25 => 0-based [20,25) = "AAAAA"), Exon low = 6..10 (0-based [5,10) = "TTTTT")
    // On -1 strand, 5'->3' spliced sequence must be RC("AAAAA") + RC("TTTTT") = "TTTTT" + "AAAAA" = "TTTTTAAAAA"
    const gff = `##gff-version 3
##sequence-region chr1 1 30
chr1\tref\tCDS\t21\t25\t.\t-\t0\tID=cds_rev;Name=RevGene;Parent=mrna_1;gene=revG;product=Reverse%20protein;Dbxref=GeneID:101,UniProt:P12345
chr1\tref\tCDS\t6\t10\t.\t-\t1\tID=cds_rev;Name=RevGene;Parent=mrna_1;gene=revG;product=Reverse%20protein;Dbxref=GeneID:101,UniProt:P12345
chr2_unlisted\tref\tgene\t1\t12\t.\t+\t.\tID=orphan_gene;Name=OrphanGene
##FASTA
>chr1
${seq}
`;
    const { constructs } = parseGff3(gff);
    // Must keep BOTH chr1 (in ##FASTA) AND chr2_unlisted (annotated only)!
    expect(constructs).toHaveLength(2);
    expect(constructs.map((c) => c.name)).toEqual(["chr1", "chr2_unlisted"]);
    expect(constructs[1].features[0].name).toBe("OrphanGene");

    const revFeat = constructs[0].features[0];
    expect(revFeat.segments).toEqual([
      { start: 5, end: 10 },
      { start: 20, end: 25 },
    ]);
    expect(extractFeatureSequence(constructs[0], revFeat)).toBe("TTTTTAAAAA");

    // Roundtrip all non-core qualifiers (Parent, gene, product, Dbxref) via writeGff3 -> parseGff3
    const rewritten = writeGff3(constructs[0], { includeFasta: true });
    expect(rewritten).toContain("Parent=mrna_1");
    expect(rewritten).toContain("gene=revG");
    expect(rewritten).toContain("product=Reverse protein");
    expect(rewritten).toContain("Dbxref=GeneID:101,UniProt:P12345");
    const reparsed = parseGff3(rewritten).constructs[0];
    expect(reparsed.features[0].qualifiers?.Parent).toEqual(["mrna_1"]);
    expect(reparsed.features[0].qualifiers?.gene).toEqual(["revG"]);
    expect(reparsed.features[0].qualifiers?.product).toEqual(["Reverse protein"]);
    expect(reparsed.features[0].qualifiers?.Dbxref).toEqual(["GeneID:101", "UniProt:P12345"]);

    // Verify circular origin-wrapping -1 strand GFF3 feature preserves wrap order!
    const circGff = `##gff-version 3
##sequence-region pCirc 1 20
pCirc\tpStash\tregion\t1\t20\t.\t+\t.\tID=pCirc;Name=pCirc;Is_circular=true
pCirc\tpStash\tCDS\t16\t25\t.\t-\t0\tID=wrap_rev;Name=WrapRev
##FASTA
>pCirc
CCCCCTTTTTGGGGGCCAAA
`;
    const circParsed = parseGff3(circGff).constructs[0];
    expect(circParsed.features[0].segments).toEqual([
      { start: 15, end: 20 },
      { start: 0, end: 5 },
    ]);
    // seq[15..20] + seq[0..5] = "CCAAA" + "CCCCC" = "CCAAACCCCC"; RC = "GGGGGTTTGG"
    expect(extractFeatureSequence(circParsed, circParsed.features[0])).toBe("GGGGGTTTGG");
  });

  it("hardens format detection for .gb.gz/.fasta.gz, wrapped FASTQ, ;-commented FASTA, English prose, and X in proteins", () => {
    // 1. Gzipped non-FASTQ files must NOT be misdetected as fastq-gz
    const gbGz = new Uint8Array(gzipSync(Buffer.from(writeGenBank(PUC19_CONSTRUCT))));
    const fastaGz = new Uint8Array(gzipSync(Buffer.from(writeFasta(PUC19_CONSTRUCT))));
    const fastqGz = new Uint8Array(gzipSync(Buffer.from("@r1\nACGT\n+\nIIII\n")));

    expect(detectFormat(gbGz, "pUC19.gb.gz").format).not.toBe("fastq-gz");
    expect(detectFormat(fastaGz, "seqs.fasta.gz").format).not.toBe("fastq-gz");
    expect(detectFormat(gbGz).format).not.toBe("fastq-gz");
    expect(detectFormat(fastqGz, "reads.fastq.gz").format).toBe("fastq-gz");
    expect(detectFormat(fastqGz).format).toBe("fastq-gz");

    // 2. Multi-line wrapped FASTQ
    const wrappedFastq = `@hifi_read_1
ACGTACGTACGTACGT
TTTTGGGGCCCCAAAA
+
IIIIIIIIIIIIIIII
~~~~~~~~~~~~~~~~
`;
    expect(detectFormat(wrappedFastq).format).toBe("fastq");

    // 3. Semicolon-commented FASTA
    const commentedFasta = `; Generated by sequencing pipeline
; Date: 2026-01-01
>seq1 test sequence
ATGCGTACGTACGT
`;
    expect(detectFormat(commentedFasta).format).toBe("fasta");
    expect(parseMultipleConstructs(commentedFasta)[0].sequence).toBe("ATGCGTACGTACGT");

    // 4. English prose must NOT be detected as raw-text
    expect(detectFormat("Please read this file carefully").format).toBe("unknown");
    expect(detectFormat("This is a test readme").format).toBe("unknown");
    expect(detectFormat("README").format).toBe("unknown");
    expect(detectFormat("Makefile").format).toBe("unknown");

    // 5. Protein containing X (unknown amino acid) IS detected as raw-text
    expect(detectFormat("MVSKGEEXXXGVVPILVELD").format).toBe("raw-text");
    expect(parseMultipleConstructs("MVSKGEEXXXGVVPILVELD")[0].moleculeType).toBe("protein");
  });

  it("keeps modern HiFi/Plasmidsaurus Q31-Q93 FASTQ as Phred+33, keeps legacy Phred+64 working, and respects edited r.qualities in writeFastq", () => {
    // High-Q PacBio HiFi / Plasmidsaurus read with Q40 ('I'=73) up to Q93 ('~'=126)
    const hifiFastq = `@hifi_consensus_1
ACGTACGTAC
+
IIII~~~~~~
`;
    const hifiReads = parseFastq(hifiFastq);
    expect(hifiReads[0].qualities).toEqual([40, 40, 40, 40, 93, 93, 93, 93, 93, 93]);

    // Legacy Illumina 1.3-1.7 Phred+64 (ASCII 64..104, e.g. 'h'=104 -> Q40, 'a'=97 -> Q33)
    const legacy64 = `@illumina_legacy\nACGTACGT\n+\nhhhhaaaa\n`;
    expect(parseFastq(legacy64)[0].qualities).toEqual([40, 40, 40, 40, 33, 33, 33, 33]);

    // Edited r.qualities MUST take precedence over stale r.qualityString in writeFastq
    const edited = {
      ...hifiReads[0],
      qualities: [10, 15, 20, 25, 30, 35, 40, 45, 50, 55],
    };
    const written = writeFastq([edited]);
    const reparsed = parseFastq(written);
    expect(reparsed[0].qualities).toEqual(edited.qualities);
  });

  it("reads ABIF DATA elemType=5 as unsigned uint16 and ZTR CNF4 as signed int8 clamped >= 0", () => {
    const ab1Unsigned = buildAb1WithDataElemType(5, [100, 32768, 45000, 65000]);
    const trace = parseAb1(ab1Unsigned, "unsigned.ab1");
    expect(trace.traces.G).toEqual([100, 32768, 45000, 65000]);

    const ztrSigned = buildZtrWithSignedCnf4("ACGTN", [42, -1, 35, -100, 0]);
    const ztrTrace = parseZtr(ztrSigned, "signed_cnf4.ztr");
    expect(ztrTrace.qualities).toEqual([42, 0, 35, 0, 0]);
  });
});

// ============================================================================
// 4. SnapGene Roundtrip Fidelity
// ============================================================================

describe("Hardening 4: SnapGene roundtrip fidelity (qualifiers, HTML/XML scanner, 0x11 oligos, Comments, HistoryTree)", () => {
  it("prioritizes edited f.notes, f.label, and f.translationTable over stale f.qualifiers on SnapGene roundtrip", () => {
    const c = createBaseConstruct({
      name: "pSgEdit",
      sequence: "ATGCGTACGTACGTACGTACGTACGTACGTACGTACGTACGT",
      topology: "circular",
    });
    c.features.push({
      id: "f-edit",
      name: "MyORF",
      type: "CDS",
      segments: [{ start: 0, end: 30 }],
      strand: 1,
      color: "#6366F1",
      notes: "Updated user note",
      label: "UpdatedLabel",
      translationTable: 11,
      qualifiers: {
        note: ["Stale old note"],
        label: ["StaleOldLabel"],
        transl_table: ["1"],
        gene: ["myGene"],
      },
    });

    const parsed = parseSnapGene(writeSnapGene(c));
    expect(parsed.features[0].notes).toBe("Updated user note");
    expect(parsed.features[0].label).toBe("UpdatedLabel");
    expect(parsed.features[0].translationTable).toBe(11);
    expect(parsed.features[0].qualifiers?.gene).toEqual(["myGene"]);

    // Clearing f.notes = "" should NOT resurrect stale qualifiers.note
    const cleared: Construct = {
      ...c,
      features: [{ ...c.features[0], notes: "" }],
    };
    const parsedCleared = parseSnapGene(writeSnapGene(cleared));
    expect(parsedCleared.features[0].notes).toBeUndefined();
  });

  it("strips only real HTML tags before unescaping, preserves < B && C > and <EcoRI>, and parses literal > in XML attributes", () => {
    // Direct stripHtmlTags behavior
    expect(stripHtmlTags("<html><body><p>Hello <b>world</b> &amp; &lt;EcoRI&gt;</p></body></html>")).toBe(
      "Hello world & <EcoRI>"
    );
    expect(stripHtmlTags("Check A < B && C > D at <EcoRI> site")).toBe(
      "Check A < B && C > D at <EcoRI> site"
    );
    expect(stripHtmlTags("Literal &amp; entity without HTML")).toBe(
      "Literal &amp; entity without HTML"
    );

    // Raw SnapGene XML containing literal unescaped `>` inside quoted attribute values (`5'->3'`, `A->G`)
    const rawFeaturesXml = `<Features nextValidID="2">
  <Feature id="0" name="5'->3' A->G promoter" type="promoter" directionality="1">
    <Segment range="1-20" color="#F59E0B" type="standard"/>
    <Q name="note"><V text="A->G mutation: check A &lt; B &amp;&amp; C &gt; D at &lt;EcoRI&gt;"/></Q>
  </Feature>
</Features>`;
    const rawPrimersXml = `<Primers>
  <Primer name="Fwd 5'->3'" sequence="ATGCGTACGTACGTACGT" hybridizedRange="1-18" description="Anneals 5'->3' at &lt;EcoRI&gt;">
    <BindingSite location="1-18" boundStrand="0" annealedBases="ATGCGTACGTACGTACGT"/>
  </Primer>
</Primers>`;

    const buf = buildCustomSnapGene([
      { type: 0x0a, payload: encodeUtf8(rawFeaturesXml) },
      { type: 0x05, payload: encodeUtf8(rawPrimersXml) },
    ]);
    const parsed = parseSnapGene(buf);
    expect(parsed.features).toHaveLength(1);
    expect(parsed.features[0].name).toBe("5'->3' A->G promoter");
    expect(parsed.features[0].notes).toBe("A->G mutation: check A < B && C > D at <EcoRI>");
    expect(parsed.primers).toHaveLength(1);
    expect(parsed.primers[0].name).toBe("Fwd 5'->3'");
    expect(parsed.primers[0].notes).toBe("Anneals 5'->3' at <EcoRI>");

    // Second roundtrip must keep `< B && C >`, `<EcoRI>`, and literal `&amp;` lossless (no double-unescape!)
    parsed.features[0].notes = "Keep A < B && C > D and <EcoRI> and &amp; literally";
    const reparsed = parseSnapGene(writeSnapGene(parsed));
    expect(reparsed.features[0].notes).toBe("Keep A < B && C > D and <EcoRI> and &amp; literally");
  });

  it("does not resurrect deleted primers from 0x11 Oligos packet on SnapGene roundtrip", () => {
    const oligosXml = `<Primers>
  <Primer name="OligoKeep" sequence="ATGCGTACGTACGTACGT" hybridizedRange="1-18">
    <BindingSite location="1-18" boundStrand="0" annealedBases="ATGCGTACGTACGTACGT"/>
  </Primer>
  <Primer name="OligoDeleteMe" sequence="GTACGTACGTACGTACGT" hybridizedRange="20-37">
    <BindingSite location="20-37" boundStrand="0" annealedBases="GTACGTACGTACGTACGT"/>
  </Primer>
</Primers>`;

    const buf = buildCustomSnapGene([{ type: 0x11, payload: encodeUtf8(oligosXml) }]);
    const parsed = parseSnapGene(buf);
    expect(parsed.primers.map((p) => p.name)).toEqual(["OligoKeep", "OligoDeleteMe"]);
    // 0x11 must NOT be retained in preservedSnapGenePackets once decoded
    expect(
      parsed.metadata.preservedSnapGenePackets?.some((p) => p.packetType === 0x11)
    ).toBeFalsy();

    // User deletes OligoDeleteMe and saves
    parsed.primers = parsed.primers.filter((p) => p.name !== "OligoDeleteMe");
    const reparsed = parseSnapGene(writeSnapGene(parsed));
    expect(reparsed.primers.map((p) => p.name)).toEqual(["OligoKeep"]);
  });

  it("preserves <Comments> from 0x06 Notes XML alongside <Description> and fixes HistoryTree IDs & operations", () => {
    const notesXml = `<Notes>
  <UUID>sg-notes-test-1</UUID>
  <CustomMapLabel>pNotesAndHistory</CustomMapLabel>
  <Description>Primary construct description</Description>
  <Comments>Important lab comments with &lt;EcoRI&gt; check</Comments>
</Notes>`;

    const historyXml = `<HistoryTree>
  <Node ID="sg-node-root" name="pNotesAndHistory" operation="domestication" timestamp="2026-01-01T00:00:00Z" summary="Removed BsaI sites"/>
</HistoryTree>`;

    const buf = buildCustomSnapGene([
      { type: 0x06, payload: encodeUtf8(notesXml) },
      { type: 0x07, payload: encodeUtf8(historyXml) },
    ]);

    const parsed = parseSnapGene(buf);
    expect(parsed.description).toBe("Primary construct description");
    expect(parsed.metadata.customFields?.snapgene_comments).toBe(
      "Important lab comments with <EcoRI> check"
    );
    // Must NOT double-prefix `sg-node-sg-node-root`!
    expect(parsed.history[0].id).toBe("sg-node-root");
    expect(parsed.history[0].operation).toBe("domestication");

    // Add all 4 newly mapped operations and roundtrip twice to verify idempotent IDs & operations
    const ops: HistoryOperation[] = [
      "domestication",
      "codon_optimization",
      "combinatorial_batch",
      "crispr_edit",
    ];
    parsed.history = ops.map((op, idx) => ({
      id: `sg-node-step-${idx + 1}`,
      timestamp: "2026-01-01T00:00:00Z",
      operation: op,
      summary: `Step ${op}`,
      parentIds: idx > 0 ? [`sg-node-step-${idx}`] : [],
    }));

    const rt1 = parseSnapGene(writeSnapGene(parsed));
    const rt2 = parseSnapGene(writeSnapGene(rt1));

    expect(rt2.description).toBe("Primary construct description");
    expect(rt2.metadata.customFields?.snapgene_comments).toBe(
      "Important lab comments with <EcoRI> check"
    );
    expect(rt2.history.map((h) => h.id)).toEqual([
      "sg-node-step-1",
      "sg-node-step-2",
      "sg-node-step-3",
      "sg-node-step-4",
    ]);
    expect(rt2.history.map((h) => h.operation)).toEqual(ops);
    expect(rt2.history[3].parentIds).toEqual(["sg-node-step-3"]);
  });
});

describe("Issue #5: INSDC feature-key, qualifier-key, and internal-metadata sanitization", () => {
  it("prevents decoded GFF3 newlines/quotes in attribute keys from corrupting GenBank or EMBL exports", () => {
    const gff =
      [
        "##gff-version 3",
        "##sequence-region pTest 1 60",
        "pTest\tTest\tCDS\t1\t30\t.\t+\t0\tID=c1;Name=eGFP;Target%20site=EcoRI;note_x%3D%22ok%22%0AORIGIN%0A%20%20%20%20%20%20%20%201%20aaaaaaaaaa%0A%2F%2F%0A%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20%20extra=val",
        "##FASTA",
        ">pTest",
        "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC",
      ].join("\n") + "\n";

    const parsed = parseGff3(gff, "test.gff3").constructs[0];
    expect(parsed.sequence.length).toBe(60);

    const gb = writeGenBank(parsed);
    expect(gb).not.toMatch(/\nORIGIN\s*\n\s+1\s+aaaaaaaaaa/i);
    const rtGb = parseGenBank(gb);
    expect(rtGb.sequence).toBe(
      "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC"
    );
    expect(rtGb.features[0].qualifiers?.Target_site).toEqual(["EcoRI"]);

    const embl = writeEmbl(parsed);
    const rtEmbl = parseEmbl(embl);
    expect(rtEmbl.sequence).toBe(
      "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC"
    );
  });

  it("ignores unsafe _gb_key values with spaces, newlines, or SO-term framing smuggling and strips untrusted _ keys from GFF3/.pstash.json", () => {
    const seq = "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC";
    const malicious = createBaseConstruct({
      name: "SanitizeTest",
      sequence: seq,
      topology: "circular",
    });
    malicious.metadata.inventory = {
      ncbiAccession: "ACC123\nORIGIN\n        1 aaaaaaaaaa\n//",
    };
    malicious.metadata.customFields = {
      gb_version: "ACC123.1\n//",
    };
    malicious.features = [
      {
        id: "f1",
        name: "BadKey",
        type: "misc_feature",
        segments: [{ start: 0, end: 30 }],
        strand: 1,
        color: "#6366F1",
        qualifiers: {
          _gb_key: ["misc_feature\nORIGIN\n        1 aaaaaaaaaa\n//"],
          _gb_segment_strands: ["-1", "1"], // length mismatch (ignored)
          "bad key\n//": ["val"],
        },
      },
      {
        id: "f2",
        name: "SoSmuggle",
        type: "promoter",
        segments: [{ start: 0, end: 30 }],
        strand: 1,
        color: "#6366F1",
        qualifiers: {
          _gb_key: ["bad SO:0000167 key\nORIGIN"],
        },
      },
    ];

    const gb = writeGenBank(malicious);
    const rtGb = parseGenBank(gb);
    expect(rtGb.sequence).toBe(seq);
    expect(rtGb.features[0].type).toBe("misc_feature");
    expect(rtGb.features[1].type).toBe("promoter");
    expect(gb).not.toContain("/bad key");
    expect(gb).not.toContain("        1 aaaaaaaaaa");

    const embl = writeEmbl(malicious);
    const rtEmbl = parseEmbl(embl);
    expect(rtEmbl.sequence).toBe(seq);
    expect(rtEmbl.features[0].type).toBe("misc_feature");
    expect(rtEmbl.features[1].type).toBe("promoter");

    // External GFF3 cannot smuggle `_gb_key` or `_gb_segment_strands`
    const gffSmuggle =
      [
        "##gff-version 3",
        "##sequence-region pSmug 1 60",
        "pSmug\tTest\tCDS\t1\t30\t.\t+\t0\tID=c1;Name=CDS1;_gb_key=CDS%20SO:0000167%0A;_gb_segment_strands=-1,1;%5Fgb_key=bogus",
        "pSmug\tTest\tCDS\t31\t60\t.\t+\t0\tID=c1;Name=CDS1",
        "##FASTA",
        `>pSmug\n${seq}`,
      ].join("\n") + "\n";
    const parsedSmuggle = parseGff3(gffSmuggle).constructs[0];
    expect(parsedSmuggle.features[0].qualifiers?._gb_key).toBeUndefined();
    expect(parsedSmuggle.features[0].qualifiers?._gb_segment_strands).toBeUndefined();
    const gbSmuggle = writeGenBank(parsedSmuggle);
    expect(gbSmuggle).toContain("join(1..30,31..60)");
    expect(gbSmuggle).not.toContain("complement(1..30)");

    // `.pstash.json` drops invalid `_gb_key` / `_gb_segment_strands` while preserving valid GenBank roundtrip
    const pstashPayload = JSON.parse(writePstash(malicious)) as Construct;
    const validated = parsePstash(JSON.stringify(pstashPayload));
    expect(validated.features[0].qualifiers?._gb_key).toBeUndefined();
    expect(validated.features[0].qualifiers?._gb_segment_strands).toBeUndefined();
    expect(validated.features[1].qualifiers?._gb_key).toBeUndefined();
    expect(writeGenBank(validated)).toContain("LOCUS       SanitizeTest");
    expect(parseGenBank(writeGenBank(validated)).sequence).toBe(seq);
  });
});
