import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  createEmptyVaultState,
  mergeMigrationBundle,
  migrateBenchlingFiles,
  migrateFromFiles,
  migrateGeneiousFiles,
  parseApeEnzymesTxt,
  parseApeFeaturesTxt,
} from "../migration/index";
import {
  concatBytes,
  createBaseConstruct,
  createZipArchive,
  detectFormat,
  detectMoleculeType,
  encodeUtf8,
  parseAb1,
  parseEmbl,
  parseFasta,
  parseFastq,
  parseGenBank,
  parseGenBankLocation,
  parseGeneiousDetailed,
  parseGff3,
  parseMultipleConstructs,
  parseOligoTable,
  parsePstash,
  parseSbol,
  parseSnapGene,
  parseSnapGeneDetailed,
  parseVectorNtiMulti,
  readZipEntries,
  unescapeXml,
  writeEmbl,
  writeFasta,
  writeFastq,
  writeGenBank,
  writeGff3,
  writeOligoTable,
  writeSnapGene,
} from "./index";

function makeSnapGeneTlv(packetType: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = packetType & 0xff;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

function buildMiniSnapGene(
  seq: string,
  extraPackets: Array<{ type: number; payload: Uint8Array }>,
  circular = true
): Uint8Array {
  const cookie = new Uint8Array(14);
  cookie.set(encodeUtf8("SnapGene"), 0);
  const cv = new DataView(cookie.buffer);
  cv.setUint16(8, 1, false);
  cv.setUint16(10, 14, false);
  cv.setUint16(12, 4, false);
  const seqPayload = concatBytes([new Uint8Array([circular ? 0x03 : 0x02]), encodeUtf8(seq)]);
  return concatBytes([
    makeSnapGeneTlv(0x09, cookie),
    makeSnapGeneTlv(0x00, seqPayload),
    ...extraPackets.map((p) => makeSnapGeneTlv(p.type, p.payload)),
  ]);
}

describe("Batch 1 Regressions: GFF3, GenBank, EMBL, Detect", () => {
  it("preserves annotation-only circular GFF3 coords/phases on RT, fixes - strand wrap phases, avoids duplicate region rows, and scales O(N)", () => {
    // P0: annotation-only circular GFF3 roundtrip (no ##FASTA)
    const gffCirc = [
      "##gff-version 3",
      "##sequence-region NC_000913.3 1 1000",
      "NC_000913.3\tRefSeq\tregion\t1\t1000\t.\t+\t.\tID=reg1;Dbxref=taxon:511145;Is_circular=true",
      "NC_000913.3\tRefSeq\tCDS\t190\t255\t.\t+\t0\tID=cds1;Name=thrL",
      // P1: circular origin-wrapping `-` strand CDS: 991..1004 (10 bp tail + 4 bp head, phase 0 at 5' end in seg2 -> seg1 phase 2, seg2 phase 0)
      "NC_000913.3\tRefSeq\tCDS\t991\t1004\t.\t-\t0\tID=cds_wrap;Name=WrapNeg",
    ].join("\n");

    const p1 = parseGff3(gffCirc);
    expect(p1.constructs).toHaveLength(1);
    const c1 = p1.constructs[0];
    expect(c1.topology).toBe("circular");
    expect(c1.sequence).toBe("");
    const wrapFeat = c1.features.find((f) => f.name === "WrapNeg")!;
    expect(wrapFeat.segments).toEqual([
      { start: 990, end: 1000 },
      { start: 0, end: 4 },
    ]);
    expect(wrapFeat.qualifiers?._gff_phases).toEqual(["2", "0"]);

    const rtText = writeGff3(c1, { includeFasta: false });
    expect(rtText).toContain("##sequence-region NC_000913.3 1 1000");
    // Must not duplicate Is_circular=true row
    expect(rtText.match(/Is_circular=true/g)).toHaveLength(1);
    const p2 = parseGff3(rtText);
    const thrL2 = p2.constructs[0].features.find((f) => f.name === "thrL")!;
    expect(thrL2.segments).toEqual([{ start: 189, end: 255 }]);
    const wrap2 = p2.constructs[0].features.find((f) => f.name === "WrapNeg")!;
    expect(wrap2.segments).toEqual([
      { start: 990, end: 1000 },
      { start: 0, end: 4 },
    ]);
    expect(wrap2.qualifiers?._gff_phases).toEqual(["2", "0"]);

    // P1: O(N) performance on 2,000 single-seqId features with IDs
    const bulkLines = ["##gff-version 3", "##sequence-region chr1 1 500000"];
    for (let i = 0; i < 2000; i++) {
      const s = i * 200 + 1;
      bulkLines.push(`chr1\tref\tCDS\t${s}\t${s + 100}\t.\t+\t0\tID=g${i};Name=g${i}`);
    }
    const t0 = Date.now();
    const bulk = parseGff3(bulkLines.join("\n"));
    expect(bulk.constructs[0].features).toHaveLength(2000);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("handles GenBank indented // in COMMENT/REFERENCE, bond(), fuzzy (a.b)..c / a.b, _gb_key preservation, remote accessions, and detect.ts hardening", () => {
    // P0: indented // inside COMMENT and REFERENCE must not truncate record
    const gbIndentedSlash = [
      "LOCUS       pSlashTest                20 bp    ds-DNA  circular SYN 01-JAN-2026",
      "REFERENCE   1  (bases 1 to 20)",
      "  TITLE     Example with indented divider",
      "            //",
      "COMMENT     See section:",
      "            //",
      "            continued comment",
      "FEATURES             Location/Qualifiers",
      "     tRNA            1..12",
      '                     /label="tRNA_Ala"',
      "     sig_peptide     1..9",
      '                     /label="SigPep"',
      "     mat_peptide     10..18",
      '                     /label="MatPep"',
      "     misc_recomb     1..10",
      '                     /label="attB"',
      "ORIGIN",
      "        1 atgcgtacgt acgtacgtac",
      "//",
    ].join("\n");

    const parsed = parseGenBank(gbIndentedSlash);
    expect(parsed.sequence).toBe("ATGCGTACGTACGTACGTAC");
    expect(parsed.features).toHaveLength(4);
    expect(parsed.features.map((f) => f.qualifiers?._gb_key?.[0])).toEqual([
      "tRNA",
      "sig_peptide",
      "mat_peptide",
      "misc_recomb",
    ]);

    const rewritten = writeGenBank(parsed, { apeColors: false });
    expect(rewritten).toContain("     tRNA            1..12");
    expect(rewritten).toContain("     sig_peptide     1..9");
    expect(rewritten).toContain("     mat_peptide     10..18");
    expect(rewritten).toContain("     misc_recomb     1..10");

    // Fresh pStash signal_peptide emits valid INSDC sig_peptide
    const freshSig = createBaseConstruct({ name: "pSig", sequence: "ATGCGTACGTAC" });
    freshSig.features.push({
      id: "s1",
      name: "SP",
      type: "signal_peptide",
      segments: [{ start: 0, end: 9 }],
      strand: 1,
      color: "#0EA5E9",
    });
    expect(writeGenBank(freshSig)).toContain("     sig_peptide     1..9");
    expect(writeEmbl(freshSig)).toContain("FT   sig_peptide     1..9");

    // P1: GenPept bond(), fuzzy (a.b)..c, a..(b.c), a.b
    expect(parseGenBankLocation("bond(6,11)", 110).segments).toEqual([
      { start: 5, end: 6 },
      { start: 10, end: 11 },
    ]);
    expect(parseGenBankLocation("(10.15)..40", 100).segments).toEqual([{ start: 9, end: 40 }]);
    expect(parseGenBankLocation("10..(40.45)", 100).segments).toEqual([{ start: 9, end: 45 }]);
    expect(parseGenBankLocation("20.25", 100).segments).toEqual([{ start: 19, end: 25 }]);

    // P1: remote accession locations roundtrip losslessly
    const remoteGb = [
      "LOCUS       pRemote                   300 bp   ds-DNA  linear   SYN 01-JAN-2026",
      "FEATURES             Location/Qualifiers",
      "     CDS             join(U18269.1:82..128,150..240)",
      '                     /label="RemoteJoin"',
      "ORIGIN",
      `        1 ${"a".repeat(60)}`,
      `       61 ${"c".repeat(60)}`,
      `      121 ${"g".repeat(60)}`,
      `      181 ${"t".repeat(60)}`,
      `      241 ${"a".repeat(60)}`,
      "//",
    ].join("\n");
    const remoteParsed = parseGenBank(remoteGb);
    expect(remoteParsed.features[0].qualifiers?._gb_remote_accessions).toEqual(["U18269.1", ""]);
    expect(writeGenBank(remoteParsed)).toContain("join(U18269.1:82..128,150..240)");

    // P1: detect.ts NCBI preamble >2KB, COMMENT mention false positives, UniProt case-insensitive SQ, EMBL sourceFormat
    const bigPreambleGb = `${"NCBI FTP HEADER LINE\n".repeat(150)}LOCUS       pBigPre 12 bp ds-DNA linear\nCOMMENT     Mentioned Vector NTI and /ApEinfo_ in prose\nORIGIN\n        1 atgcgtacgtac\n//\n`;
    expect(detectFormat(bigPreambleGb).format).toBe("genbank");

    const protEmbl = writeEmbl(
      createBaseConstruct({ name: "P42212", sequence: "MVSKGEELFT", moleculeType: "protein" })
    );
    expect(detectFormat(protEmbl).format).toBe("uniprot");

    const dnaEmbl = writeEmbl(createBaseConstruct({ name: "pEna", sequence: "ATGCGTACGT" }));
    expect(parseEmbl(dnaEmbl).metadata.sourceFormat).toBe("embl");
  });
});

describe("Batch 1 Regressions: FASTA, FASTQ, Utils, Universal", () => {
  it("guards parseFasta against gzip/binary, fixes writeFasta(c, <=0), ignores Pearson pre-header prose, and dedups IDs", () => {
    const gzFasta = new Uint8Array(gzipSync(Buffer.from(">rec1\nATGCGTACGT\n")));
    const fromGz = parseFasta(gzFasta, "genome.fna.gz");
    expect(fromGz).toHaveLength(1);
    expect(fromGz[0].sequence).toBe("ATGCGTACGT");

    // Binary NUL rejected
    expect(() => parseFasta(new Uint8Array([0x00, 0x01, 0x3e, 0x41, 0x43]))).toThrow(/binary/i);

    // writeFasta with lineWidth <= 0 must not infinite-loop
    const unwrapped0 = writeFasta(fromGz[0], 0);
    expect(unwrapped0).toBe(">rec1\nATGCGTACGT\n");
    expect(writeFasta(fromGz[0], -10)).toBe(">rec1\nATGCGTACGT\n");

    // Pearson FASTA pre-header prose ignored & detected
    const pearson = "Some header prose line\n>BAA31520.1 SAMIPF\n;comment\nGGHVNPAVTF\n";
    expect(detectFormat(pearson, "aster_pearson.pro").format).toBe("fasta");
    const pearsonRecs = parseFasta(pearson, "aster_pearson.pro");
    expect(pearsonRecs).toHaveLength(1);
    expect(pearsonRecs[0].name).toBe("BAA31520.1");
    expect(pearsonRecs[0].sequence).toBe("GGHVNPAVTF");

    // Duplicate FASTA names get unique construct IDs
    const dupFasta = parseFasta(">alpha\nATGC\n>alpha\nGGCC\n");
    expect(new Set(dupFasta.map((c) => c.id)).size).toBe(2);
  });

  it("fixes FASTQ Phred offset regimes, + header mismatch, writeFastq newline injection, >2048-line wrapped FASTQ, IUPAC/pyrrolysine, and RNA FASTQ constructs", () => {
    // Illumina 1.3+ Phred+64 Q41 ('i'=105)
    expect(parseFastq("@ill\nACGT\n+\nhhhi\n")[0].qualities).toEqual([40, 40, 40, 41]);
    // Illumina/Solexa Phred+64 max Q<=29 (ASCII 81..89)
    expect(parseFastq("@sol\nACGT\n+\nQQYY\n")[0].qualities).toEqual([17, 17, 25, 25]);
    // Solexa+64 with ASCII 59..63 (negative Solexa scores clamped to 0)
    expect(parseFastq("@solneg\nACGT\n+\n;?hh\n")[0].qualities).toEqual([0, 0, 40, 40]);
    // Explicit phredOffset: 64 rejects ASCII < 59
    expect(() => parseFastq("@bad64\nACGT\n+\n!#$%\n", { phredOffset: 64 })).toThrow(/Phred\+64/i);

    // P1: mismatched '+' header ID rejected
    expect(() => parseFastq("@readA\nACGT\n+readB\nIIII\n")).toThrow(/does not match/i);
    // Matching '+' header ID accepted
    expect(parseFastq("@readA desc\nACGT\n+readA\nIIII\n")[0].id).toBe("readA");

    // P1: writeFastq strips CR/LF from id and description
    const safeFq = writeFastq([
      { id: "r1\n@evil", description: "line1\r\nline2", sequence: "ACGT", qualityString: "IIII", qualities: [40, 40, 40, 40] },
    ]);
    expect(parseFastq(safeFq)).toHaveLength(1);

    // P1: detectMoleculeType IUPAC degenerate DNA/RNA & pyrrolysine O
    expect(detectMoleculeType("GATCRYWSMKHBVDNGATCRYWSMKHBVDN")).toBe("dsDNA");
    expect(detectMoleculeType("GAUCRYWSMKHBVDNGAUCRYWSMKHBVDN")).toBe("RNA");
    expect(detectMoleculeType("ACGTACGTACGTACGTO")).toBe("protein");
    expect(detectFormat("MVSKGEELFTGVVPILVELDO").format).toBe("raw-text");

    // P1: >2,048-line wrapped FASTQ & FASTA beating .aln/.gff/.gcg extensions
    const longWrappedFq =
      "@ont1\n" +
      ("ACGT".repeat(5) + "\n").repeat(2100) +
      "+\n" +
      ("I".repeat(20) + "\n").repeat(2100);
    expect(detectFormat(longWrappedFq, "long.fastq").format).toBe("fastq");
    expect(detectFormat(">s1\nACGT--TGCA\n", "aligned.aln").format).toBe("fasta");
    expect(detectFormat(">s1\nACGTACGT\n", "seq.gff").format).toBe("fasta");

    // P1: FASTQ parseMultipleConstructs detects RNA, sets sourceFormat, and avoids ID collisions
    const rnaFq = "@r1\nAUGCAUGC\n+\nIIIIIIII\n@r1\nAUGCAUGC\n+\nIIIIIIII\n";
    const fqConstructs = parseMultipleConstructs(rnaFq, "rna.fastq");
    expect(fqConstructs).toHaveLength(2);
    expect(fqConstructs[0].moleculeType).toBe("RNA");
    expect(fqConstructs[0].metadata.sourceFormat).toBe("fastq");
    expect(fqConstructs[0].id).not.toBe(fqConstructs[1].id);
  });
});

describe("Batch 1 Regressions: SnapGene, ABIF, Legacy, Pstash, CSV, ZIP, Migration", () => {
  it("fixes SnapGene 0-based BindingSite + origin wrap RT, XZ 0x07 preservation, 0x11 alignments, 0x01 error, HistoryTree scoping, unescapeXml, and ABIF signed PCON", () => {
    const seq = "ATGC" + "A".repeat(90) + "GCTAG"; // 99 bp -> wait: 4+90+5 = 99
    const pSeq = "GCTAGATGC"; // wraps [94..99) + [0..4) => 0-based inclusive 94-3
    const primersXml = `<Primers>
  <Primer name="BaseZero" sequence="ATGC">
    <BindingSite location="0-3" boundStrand="0" annealedBases="ATGC"/>
  </Primer>
  <Primer name="OriginWrap" sequence="${pSeq}">
    <BindingSite location="94-3" boundStrand="0" annealedBases="${pSeq}"/>
  </Primer>
</Primers>`;
    const xzHistory = new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x01, 0x02, 0x03]);
    const alignXml = `<AlignableSequences><Sequence name="CM417" ID="0" isTrace="1" sortOrder="0"/></AlignableSequences>`;

    const buf = buildMiniSnapGene(seq, [
      { type: 0x05, payload: encodeUtf8(primersXml) },
      { type: 0x07, payload: xzHistory },
      { type: 0x11, payload: encodeUtf8(alignXml) },
      { type: 0x10, payload: new Uint8Array([0x00, 0x01, 0xae, 0x5a, 0x54, 0x52]) },
    ]);

    const d1 = parseSnapGeneDetailed(buf, "test.dna");
    expect(d1.construct.primers[0]).toMatchObject({ start: 0, end: 4 });
    expect(d1.construct.primers[1]).toMatchObject({ start: 94, end: 4 });
    expect(d1.construct.alignments).toHaveLength(1);
    expect(d1.construct.alignments[0].readName).toBe("CM417");

    // Roundtrip preserves origin-wrap primer AND XZ 0x07 packet verbatim
    const rtBytes = writeSnapGene(d1.construct);
    const d2 = parseSnapGeneDetailed(rtBytes, "test.dna");
    expect(d2.construct.primers[1]).toMatchObject({ start: 94, end: 4 });
    expect(d2.packetTypesSeen).toContain(0x07);

    // P1: HistoryTree scoping — descendant <Oligo> must NOT leak into outer ancestor <Node>
    const nestedHistoryXml = `<HistoryTree>
  <Node ID="2" name="Final" operation="changeMethylation">
    <InputSeq>
      <Node ID="1" name="ParentPCR" operation="amplifyFragment">
        <Oligos><Oligo name="A206K.FOR"/></Oligos>
        <Enzymes><Enzyme name="EcoRI"/></Enzymes>
      </Node>
    </InputSeq>
  </Node>
</HistoryTree>`;
    const histParsed = parseSnapGene(
      buildMiniSnapGene("ATGCGTACGT", [{ type: 0x07, payload: encodeUtf8(nestedHistoryXml) }])
    );
    const finalNode = histParsed.history.find((h) => h.id === "sg-node-2")!;
    const parentNode = histParsed.history.find((h) => h.id === "sg-node-1")!;
    expect(finalNode.primersUsed).toBeUndefined();
    expect(finalNode.enzymesUsed).toBeUndefined();
    expect(parentNode.primersUsed).toEqual(["A206K.FOR"]);
    expect(parentNode.enzymesUsed).toEqual(["EcoRI"]);

    // P1: 0x01 corrupted compressed DNA throws instead of returning ""
    const cookie = new Uint8Array(14);
    cookie.set(encodeUtf8("SnapGene"), 0);
    new DataView(cookie.buffer).setUint16(8, 1, false);
    const bad01 = concatBytes([
      makeSnapGeneTlv(0x09, cookie),
      makeSnapGeneTlv(0x01, new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x11, 0x22, 0x33, 0x44])),
    ]);
    expect(() => parseSnapGene(bad01)).toThrow(/decompress/i);

    // P1: unescapeXml safe on > 0x10FFFF
    expect(unescapeXml("Bad &#x110000; and &#99999999; ok")).toBe("Bad \uFFFD and \uFFFD ok");

    // P1: ABIF signed -1 (0xFF) in PCON decoded as 0 (not 255)
    const dir = new Uint8Array(3 * 28);
    const dv = new DataView(dir.buffer);
    const specs = [
      { tag: "FWO_", num: 1, t: 2, sz: 1, n: 4, data: encodeUtf8("GATC") },
      { tag: "PBAS", num: 2, t: 2, sz: 1, n: 4, data: encodeUtf8("NNAC") },
      { tag: "PCON", num: 2, t: 2, sz: 1, n: 4, data: new Uint8Array([0xff, 0xff, 40, 42]) },
    ];
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const off = i * 28;
      dir.set(encodeUtf8(s.tag), off);
      dv.setUint32(off + 4, s.num, false);
      dv.setUint16(off + 8, s.t, false);
      dv.setUint16(off + 10, s.sz, false);
      dv.setUint32(off + 12, s.n, false);
      dv.setUint32(off + 16, s.data.length, false);
      dir.set(s.data, off + 20);
    }
    const hdr = new Uint8Array(128);
    const hv = new DataView(hdr.buffer);
    hdr.set(encodeUtf8("ABIF"), 0);
    hv.setUint16(4, 101, false);
    hdr.set(encodeUtf8("tdir"), 6);
    hv.setUint32(10, 1, false);
    hv.setUint16(14, 1023, false);
    hv.setUint16(16, 28, false);
    hv.setUint32(18, specs.length, false);
    hv.setUint32(22, specs.length * 28, false);
    hv.setUint32(26, 128, false);
    const ab1 = parseAb1(concatBytes([hdr, dir]));
    expect(ab1.qualities).toEqual([0, 0, 40, 42]);
  });

  it("fixes Geneious names/topology/raw-XML/folder, pstash prototype key, SBOL2 VNTNAME|/SBOL3/SBOL1, IDT oligos, ZIP limits, OLE2 .ma4, and migration bugs", () => {
    // P0: Geneious real Prime XML structure
    const geneiousPrimeXml = `<?xml version="1.0" encoding="UTF-8"?>
<geneious version="2023.0">
  <geneiousDocument>
    <hiddenFields><override_cache_name>pAN7-1</override_cache_name></hiddenFields>
    <originalElement><XMLSerialisableRootElement><isCircular>true</isCircular></XMLSerialisableRootElement></originalElement>
    <charSequence>ATGCGTACGTACGTACGTAC</charSequence>
    <sequenceAnnotations>
      <annotation>
        <description>HygR</description>
        <type>CDS</type>
        <intervals><interval><minimumIndex>1</minimumIndex><maximumIndex>12</maximumIndex><direction>leftToRight</direction></interval></intervals>
        <qualifiers><qualifier><name>codon_start</name><value>1</value></qualifier></qualifiers>
      </annotation>
    </sequenceAnnotations>
  </geneiousDocument>
</geneious>`;
    expect(detectFormat(geneiousPrimeXml, "pAN7-1.geneious").format).toBe("geneious");
    const [gDoc] = parseGeneiousDetailed(geneiousPrimeXml, "Fungi/pAN7-1.geneious");
    expect(gDoc.construct.name).toBe("pAN7-1");
    expect(gDoc.construct.topology).toBe("circular");
    expect(gDoc.construct.features[0].name).toBe("HygR");
    const gBundle = migrateGeneiousFiles([
      { relativePath: "Fungi/pAN7-1.geneious", bytes: encodeUtf8(geneiousPrimeXml) },
    ]);
    expect(gBundle.constructs[0].folder).toBe("Fungi");

    // P0: pstash prototype key crash guard
    const protoJson = JSON.stringify({
      schemaVersion: "1.0.0",
      id: "c1",
      name: "ProtoSafe",
      topology: "linear",
      moleculeType: "dsDNA",
      sequence: "ATGC",
      features: [
        {
          id: "f1",
          name: "F1",
          type: "CDS",
          segments: [{ start: 0, end: 4 }],
          strand: 1,
          color: "#6366F1",
          qualifiers: { constructor: ["boom"], toString: ["ok"], gene: ["gfp"] },
        },
      ],
      primers: [],
      history: [],
      alignments: [],
      metadata: {
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        methylation: { dam: false, dcm: false, cpg: false },
        tags: [],
      },
    });
    const pParsed = parsePstash(protoJson);
    expect(pParsed.features[0].qualifiers?.gene).toEqual(["gfp"]);
    expect(Object.prototype.hasOwnProperty.call(pParsed.features[0].qualifiers ?? {}, "constructor")).toBe(false);

    // P0: SBOL2 with VNTNAME| in comment detected as sbol (not vector-nti)
    const sbol2Vnt = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v2#" xmlns:dcterms="http://purl.org/dc/terms/">
  <sbol:ComponentDefinition rdf:about="http://example.org/pICH">
    <dcterms:title>pICH42211</dcterms:title>
    <dcterms:description>Comment with VNTNAME|legacy| inside</dcterms:description>
    <sbol:sequence rdf:resource="http://example.org/seq1"/>
  </sbol:ComponentDefinition>
  <sbol:Sequence rdf:about="http://example.org/seq1">
    <sbol:elements>atgcgtacgtacgt</sbol:elements>
  </sbol:Sequence>
</rdf:RDF>`;
    expect(detectFormat(sbol2Vnt, "pICH42211.xml").format).toBe("sbol");
    expect(parseMultipleConstructs(sbol2Vnt, "pICH42211.xml")[0].sequence).toBe("ATGCGTACGTACGT");

    // P1: SBOL3 self-closing Sequence reference + SequenceFeature & SBOL1 DnaComponent
    const sbol3 = `<?xml version="1.0"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:sbol="http://sbols.org/v3#">
  <sbol:Component rdf:about="https://example.org/E0040">
    <sbol:displayId>E0040</sbol:displayId>
    <sbol:hasSequence><sbol:Sequence rdf:about="https://example.org/E0040_Seq"/></sbol:hasSequence>
    <sbol:hasFeature>
      <sbol:SequenceFeature rdf:about="https://example.org/E0040/feat1">
        <sbol:displayId>StartCodon</sbol:displayId>
        <sbol:hasLocation><sbol:Range><sbol:start>1</sbol:start><sbol:end>3</sbol:end></sbol:Range></sbol:hasLocation>
      </sbol:SequenceFeature>
    </sbol:hasFeature>
  </sbol:Component>
  <sbol:Sequence rdf:about="https://example.org/E0040_Seq">
    <sbol:elements>atggtgagcaag</sbol:elements>
  </sbol:Sequence>
</rdf:RDF>`;
    const s3 = parseSbol(sbol3, "s3.rdf");
    expect(s3[0].name).toBe("E0040");
    expect(s3[0].features).toHaveLength(1);
    expect(s3[0].features[0].name).toBe("StartCodon");

    const sbol1 = `<?xml version="1.0"?><rdf:RDF xmlns="http://sbols.org/v1#"><DnaComponent><displayId>BBa_J23100</displayId><dnaSequence><DnaSequence><nucleotides>ttgacggctagctcagtcctaggtacagtgctagc</nucleotides></DnaSequence></dnaSequence></DnaComponent></rdf:RDF>`;
    expect(parseSbol(sbol1, "s1.xml")[0].name).toBe("BBa_J23100");

    // P1: IDT modified oligos & Sequence (5'-3')
    const idtOligos = parseOligoTable("Oligo Name,Sequence (5'-3')\nP1,/5Phos/ATGCTAGCTAGCTA\nP2,/56-FAM/GCTAG*C*T*A/3BHQ_1/\n");
    expect(idtOligos.map((o) => o.sequence)).toEqual(["ATGCTAGCTAGCTA", "GCTAGCTA"]);

    // P1: ZIP 65536 entry check & ZIP64 entry size sentinel error
    const tooMany = Array.from({ length: 65536 }, (_, i) => ({ path: `f${i}`, data: new Uint8Array(0) }));
    expect(() => createZipArchive(tooMany)).toThrow(/65,535/);
    const smallZip = createZipArchive([{ path: "a.txt", data: "hi" }]);
    // Patch CD uncompressedSize (offset = 30+5+2 + 24 = 61) to 0xFFFFFFFF to simulate entry-level ZIP64
    const z64Patch = smallZip.slice();
    const cdStart = 30 + 5 + 2;
    new DataView(z64Patch.buffer).setUint32(cdStart + 24, 0xffffffff, true);
    expect(() => readZipEntries(z64Patch)).toThrow(/ZIP64/i);

    // P1: OLE2 .ma4 rejected
    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0, 65, 67, 71, 84]);
    expect(detectFormat(ole2, "db.ma4").format).toBe("unsupported-proprietary");
    expect(() => parseVectorNtiMulti(ole2, "db.ma4")).toThrow(/OLE2/i);

    // P0: migrateFromFiles unzips SnapGene & ApE .zip archives
    const gbApe = writeGenBank(createBaseConstruct({ name: "pApe1", sequence: "ATGCGTACGTAC" }), { apeColors: true });
    const apeZip = createZipArchive([{ path: "Vectors/pApe1.ape", data: gbApe }]);
    const migApe = migrateFromFiles([{ relativePath: "ape_plasmids.zip", bytes: apeZip }]);
    expect(migApe.constructs).toHaveLength(1);
    expect(migApe.constructs[0].construct.name).toBe("pApe1");

    // P0: Benchling oligo CSV with Box Location -> oligos[] (not circular constructs!)
    const oligoCsv = writeOligoTable([
      { name: "Fwd_RFP", sequence: "ATGCGTACGTACGTACGT", tm: 60.2, boxLocation: "Box 1 A1" },
    ]);
    const benchBundle = migrateBenchlingFiles([
      { relativePath: "Oligos/primers.csv", bytes: encodeUtf8(oligoCsv) },
    ]);
    expect(benchBundle.oligos).toHaveLength(1);
    expect(benchBundle.constructs).toHaveLength(0);

    // P1: ApE Tcl Default_Enzymes.txt & Supplier groups + Default_Features.txt pattern chars
    const apeFtr = parseApeFeaturesTxt("T7\tgtgaattg<TAATACGACTCACTATAGGG\tpromoter\tblue\tblue\n");
    expect(apeFtr).toHaveLength(1);
    expect(apeFtr[0].sequence).toBe("GTGAATTGTAATACGACTCACTATAGGG");
    const apeEnzTcl = parseApeEnzymesTxt("tkDNAview enzymes file type 2\n{EcoRI GAATTC 1 5} {BamHI GGATCC 1 5}\n");
    expect(apeEnzTcl[0].enzymes).toEqual(["EcoRI", "BamHI"]);
    const apeSuppliers = parseApeEnzymesTxt('"NEB" {EcoRI BamHI HindIII}\n');
    expect(apeSuppliers[0].name).toBe("NEB");
    expect(apeSuppliers[0].enzymes).toEqual(["EcoRI", "BamHI", "HindIII"]);

    // P1: mergeMigrationBundle dual-conflict overwrite leaves no duplicate construct names
    const st = {
      ...createEmptyVaultState(),
      constructs: [
        createBaseConstruct({ name: "Alpha", sequence: "AAAAACCCCCGGGGGTTTTT", topology: "circular" }),
        createBaseConstruct({ name: "Beta", sequence: "TTTTTGGGGGCCCCCAAAAA", topology: "circular" }),
      ],
    };
    const merged = mergeMigrationBundle(
      st,
      {
        schemaVersion: "1.0.0",
        source: "benchling",
        detectedAt: "2026-01-01T00:00:00Z",
        constructs: [
          {
            folder: "",
            sourceFile: "x.gb",
            originalFormat: "genbank",
            construct: createBaseConstruct({
              name: "Beta",
              sequence: "AAAAACCCCCGGGGGTTTTT",
              topology: "circular",
            }),
          },
        ],
        customFeatures: [],
        enzymeSets: [],
        oligos: [],
        crisprGuides: [],
        labNotes: [],
        diagnostics: [],
      },
      "overwrite"
    );
    expect(merged.mergedState.constructs.map((c) => c.name)).toEqual(["Beta"]);
  });
});
