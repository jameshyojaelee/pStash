import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  createBaseConstruct,
  crc32,
  detectDelimiter,
  detectFormat,
  encodeUtf8,
  formatGenBankLocation,
  gunzip,
  migrateApeFiles,
  migrateBenchlingFiles,
  parseAb1,
  parseEmbl,
  parseFasta,
  parseFastq,
  parseGenBank,
  parseGenBankLocation,
  parseGff3,
  parseOligoTable,
  parsePstash,
  parseSnapGene,
  parseTrace,
  writeEmbl,
  writeFasta,
  writeGenBank,
  writeGff3,
  writeSnapGene,
} from "../index";

function makeSnapGenePacket(type: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  const view = new DataView(out.buffer);
  out[0] = type;
  view.setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

function buildCustomSnapGene(
  seqType: number,
  seqPacketType: number,
  seq: string,
  extraPackets: Array<{ type: number; xml: string }>,
): Uint8Array {
  const cookie = new Uint8Array(14);
  cookie.set(encodeUtf8("SnapGene"), 0);
  const cv = new DataView(cookie.buffer);
  cv.setUint16(8, seqType, false);
  cv.setUint16(10, 14, false);
  cv.setUint16(12, 4, false);

  const seqBytes = encodeUtf8(seq);
  const seqPayload = new Uint8Array(1 + seqBytes.length);
  seqPayload[0] = 0x02; // linear dsDNA/prot
  seqPayload.set(seqBytes, 1);

  const chunks: Uint8Array[] = [
    makeSnapGenePacket(0x09, cookie),
    makeSnapGenePacket(seqPacketType, seqPayload),
    ...extraPackets.map((p) => makeSnapGenePacket(p.type, encodeUtf8(p.xml))),
  ];
  const total = chunks.reduce((a, b) => a + b.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    out.set(ch, off);
    off += ch.length;
  }
  return out;
}

function buildSyntheticAbif(
  tags: Array<{
    name: string;
    num: number;
    elemType: number;
    elemSize: number;
    numElems: number;
    data: Uint8Array;
  }>,
): Uint8Array {
  const headerSize = 128;
  let dataCursor = headerSize;
  const offsets: number[] = [];
  for (const t of tags) {
    if (t.data.length > 4) {
      offsets.push(dataCursor);
      dataCursor += t.data.length;
    } else {
      offsets.push(0);
    }
  }
  const dirOffset = dataCursor;
  const totalSize = dirOffset + tags.length * 28;
  const buf = new Uint8Array(totalSize);
  const view = new DataView(buf.buffer);

  buf.set(encodeUtf8("ABIF"), 0);
  view.setUint16(4, 101, false);
  // Root directory entry at offset 6
  buf.set(encodeUtf8("tdir"), 6);
  view.setUint32(10, 1, false);
  view.setUint16(14, 1023, false);
  view.setUint16(16, 28, false);
  view.setUint32(18, tags.length, false);
  view.setUint32(22, tags.length * 28, false);
  view.setUint32(26, dirOffset, false);

  for (let i = 0; i < tags.length; i++) {
    const t = tags[i];
    const dirPos = dirOffset + i * 28;
    buf.set(encodeUtf8(t.name.slice(0, 4)), dirPos);
    view.setUint32(dirPos + 4, t.num, false);
    view.setUint16(dirPos + 8, t.elemType, false);
    view.setUint16(dirPos + 10, t.elemSize, false);
    view.setUint32(dirPos + 12, t.numElems, false);
    view.setUint32(dirPos + 16, t.data.length, false);
    if (t.data.length <= 4) {
      buf.set(t.data, dirPos + 20);
    } else {
      view.setUint32(dirPos + 20, offsets[i], false);
      buf.set(t.data, offsets[i]);
    }
  }
  return buf;
}

describe("Batch 2 P2 regressions", () => {
  it("GenBank & EMBL: trims trailing space on 48-char /note fallback, preserves multi-/note & newlines, partial bounds, order(), unquoted INSDC qualifiers, <=80-col wrapping, CONTIG-only, EMBL SV/AC & valueless /citation", () => {
    const seq = "ATGC".repeat(30); // 120 bp
    const longDef =
      "Synthetic plasmid carrying a very long definition line that clearly exceeds eighty columns in width and must wrap cleanly.";
    const longJoin =
      "join(1..5,10..15,20..25,30..35,40..45,50..55,60..65,70..75,80..85,90..95,100..105)";
    const gb = [
      `LOCUS       P2TEST                   120 bp    DNA     linear   SYN 01-JAN-2026`,
      `DEFINITION  ${longDef}`,
      `ACCESSION   P2TEST`,
      `VERSION     P2TEST.1`,
      `FEATURES             Location/Qualifiers`,
      `     misc_feature    1..20`,
      `                     /note="corresponds to one of the 38bp repeats found in pBR322"`,
      `     CDS             <1..>60`,
      `                     /gene="g1"`,
      `                     /codon_start=1`,
      `                     /citation=[1]`,
      `                     /transl_except=(pos:complement(31..33),`,
      `                     aa:Sec)`,
      `                     /anticodon=(pos:complement(31..33),aa:Trp,seq:cca,extra:longtoken)`,
      `                     /note="First note line"`,
      `                     /note="Second note line"`,
      `     repeat_region   order(10..20,30..40)`,
      `                     /rpt_type=inverted`,
      `     misc_feature    ${longJoin}`,
      `                     /label="LongJoin"`,
      `ORIGIN`,
      `        1 ${seq.slice(0, 60).toLowerCase()}`,
      `       61 ${seq.slice(60).toLowerCase()}`,
      `//`,
    ].join("\n");

    const parsed = parseGenBank(gb);
    // 1. Trailing-space name drift fixed
    expect(parsed.features[0].name).toBe("corresponds to one of the 38bp repeats found in");
    expect(parsed.features[0].name.endsWith(" ")).toBe(false);
    // 2. Wrapped unquoted paren qualifier has no spurious space
    expect(parsed.features[1].qualifiers?.transl_except?.[0]).toBe(
      "(pos:complement(31..33),aa:Sec)",
    );
    // 3. Partial bounds & order() preserved
    const written = writeGenBank(parsed, { apeColors: false });
    expect(written).toContain("     CDS             <1..>60");
    expect(written).toContain("     repeat_region   order(10..20,30..40)");
    // 4. Unquoted INSDC qualifiers
    expect(written).toContain("/codon_start=1");
    expect(written).toContain("/citation=[1]");
    expect(written).toContain("/rpt_type=inverted");
    expect(written).toContain("/transl_except=(pos:complement(31..33),aa:Sec)");
    expect(written).not.toContain('/codon_start="1"');
    expect(written).not.toContain('/rpt_type="inverted"');
    // 5. <= 80-col wrapping on DEFINITION, long location, and anticodon
    for (const line of written.split("\n")) {
      if (
        line.startsWith("DEFINITION") ||
        line.startsWith("     misc_feature    join(") ||
        line.includes("/anticodon=")
      ) {
        expect(line.length).toBeLessThanOrEqual(80);
      }
    }
    // 6. Multi-/note & newline round-trip
    const reparsed = parseGenBank(written);
    expect(reparsed.features[0].name).toBe(parsed.features[0].name);
    expect(reparsed.features[1].qualifiers?.note).toEqual([
      "First note line",
      "Second note line",
    ]);
    expect(reparsed.features[1].notes).toBe("First note line\nSecond note line");
    expect(reparsed.features[1].qualifiers?._gb_segment_partials).toEqual(["<>"]);
    expect(reparsed.features[2].qualifiers?._gb_loc_op).toEqual(["order"]);
    expect(reparsed.features[3].segments).toHaveLength(11);

    // 7. CONTIG-only record preservation
    const contigGb = [
      "LOCUS       NC_000913            4641652 bp    DNA     circular CON 09-MAR-2022",
      "DEFINITION  Escherichia coli str. K-12.",
      "ACCESSION   NC_000913",
      "FEATURES             Location/Qualifiers",
      "     source          1..4641652",
      "CONTIG      join(U00096.3:1..4641652)",
      "//",
    ].join("\n");
    const contigParsed = parseGenBank(contigGb);
    expect(contigParsed.metadata.customFields?.gb_contig).toBe("join(U00096.3:1..4641652)");
    expect(contigParsed.metadata.customFields?.gb_declared_length).toBe("4641652");
    const contigWritten = writeGenBank(contigParsed, { apeColors: false });
    expect(contigWritten).toContain("4641652 bp");
    expect(contigWritten).toContain("CONTIG      join(U00096.3:1..4641652)");
    expect(contigWritten).not.toContain("\nORIGIN\n");

    // 8. EMBL SV, secondary AC, valueless /citation, multi-/note, <=80-col /translation wrapping
    const longAa = "MVSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICTTGKLPVPWPTLVTTLTYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK";
    const embl = [
      "ID   J01749; SV 3; circular; other DNA; SYN; UNC; 20 BP.",
      "XX",
      "AC   J01749; K00005; L08654; M10282;",
      "XX",
      "DE   Test EMBL record",
      "XX",
      "FH   Key             Location/Qualifiers",
      "FH",
      "FT   CDS             <1..>18",
      "FT                   /citation",
      "FT                   /codon_start=1",
      'FT                   /note="first note"',
      'FT                   /note="second note"',
      `FT                   /translation="${longAa}"`,
      "XX",
      "SQ   Sequence 20 BP; 5 A; 5 C; 5 G; 5 T; 0 other;",
      "     acgtacgtac gtacgtacgt                                                   20",
      "//",
    ].join("\n");
    const e1 = parseEmbl(embl);
    const eWritten = writeEmbl(e1);
    expect(eWritten).toContain("ID   J01749; SV 3;");
    expect(eWritten).toContain("AC   J01749; K00005; L08654; M10282;");
    expect(eWritten).toContain("FT                   /citation\n");
    expect(eWritten).not.toContain('/citation="true"');
    expect(eWritten).toContain("FT                   /codon_start=1\n");
    expect(eWritten).toContain("FT   CDS             <1..>18");
    for (const line of eWritten.split("\n")) {
      if (line.startsWith("FT                   ") && !line.includes("http")) {
        expect(line.length).toBeLessThanOrEqual(80);
      }
    }
    const e2 = parseEmbl(eWritten);
    expect(e2.features[0].notes).toBe("first note\nsecond note");
    expect(e2.features[0].qualifiers?.note).toEqual(["first note", "second note"]);
    expect(e2.features[0].qualifiers?.translation?.[0]).toBe(longAa);
    expect(e2.metadata.customFields?.embl_sv).toBe("3");
    expect(e2.metadata.customFields?.embl_secondary_accessions).toBe("K00005; L08654; M10282");

    // Helper sanity for formatGenBankLocation with partials + order
    const locObj = parseGenBankLocation("order(<5..20,30..>45)", 100, false);
    expect(
      formatGenBankLocation(
        locObj.segments,
        locObj.strand,
        100,
        "linear",
        locObj.segmentStrands,
        locObj.segmentAccessions,
        locObj.operator,
        locObj.segmentPartials,
      ),
    ).toBe("order(<5..20,30..>45)");
  });

  it("GFF3 & detect: safe % + %3B decode without double-encoding, multi-value Note=a,b, unset CDS phase '.', non-1-based ##sequence-region, and headerless GFF3 detection", () => {
    const gff = [
      "##gff-version 3",
      "##sequence-region chr17 7661779 7687550",
      "chr17\tEnsembl\tgene\t7661779\t7687550\t.\t-\t.\tID=g1;Name=TP53;Note=100% identity%3B ok",
      "chr17\tEnsembl\tgene\t7662000\t7663000\t.\t+\t.\tID=g2;Name=Multi;Note=first note,second note",
      "chr17\tEnsembl\tCDS\t7665000\t7666000\t.\t-\t.\tID=c1;Name=NoPhaseCds",
    ].join("\n");

    const c1 = parseGff3(gff).constructs[0];
    expect(c1.features[0].notes).toBe("100% identity; ok");
    expect(c1.features[1].qualifiers?.Note).toEqual(["first note", "second note"]);
    expect(c1.features[2].qualifiers?._gff_phases).toEqual(["."]);

    const out = writeGff3(c1, { includeFasta: false });
    expect(out).toContain("##sequence-region chr17 7661779 7687550");
    expect(out).toContain("Note=100%25 identity%3B ok");
    expect(out).not.toContain("%253B");
    expect(out).toContain("Note=first note,second note");
    expect(out).toContain("\tCDS\t7665000\t7666000\t.\t-\t.\t");

    const c2 = parseGff3(out).constructs[0];
    expect(c2.features[0].notes).toBe("100% identity; ok");
    expect(c2.features[1].qualifiers?.Note).toEqual(["first note", "second note"]);
    expect(c2.features[2].qualifiers?._gff_phases).toEqual(["."]);

    // Non-1-based ##sequence-region with embedded ##FASTA
    const hybrid = [
      "##gff-version 3",
      "##sequence-region chr17 62467934 62469545",
      "chr17\tTest\tgene\t62467934\t62469545\t.\t+\t.\tID=g9;Name=g9",
      "##FASTA",
      ">chr17",
      "ACGTACGTACGTAC",
    ].join("\n");
    const h1 = parseGff3(hybrid).constructs[0];
    const hOut = writeGff3(h1, { includeFasta: true });
    expect(hOut).toContain("##sequence-region chr17 62467934 62469545");

    // Headerless GFF3 detection without filename
    const headerless =
      "I\tCoding_transcript\tCDS\t12759745\t12759828\t.\t-\t0\tID=CDS:B0019.1;Parent=Transcript:B0019.1\n";
    expect(detectFormat(headerless).format).toBe("gff3");
  });

  it("FASTA, FASTQ & zip: writeFasta space-in-name RT, detectFormat/parseFastq parity, and RFC 1952 FHCRC verification", () => {
    // writeFasta space-in-name round-trip
    const c = createBaseConstruct({
      name: "my plasmid 1",
      description: "cloning vector",
      sequence: "ATGCGTACGT",
    });
    const rt = parseFasta(writeFasta(c))[0];
    expect(rt.name).toBe("my_plasmid_1");
    expect(rt.description).toBe("cloning vector");

    // FASTQ empty '@' header parity (both accept)
    const emptyHeaderFq = "@\nACGT\n+\nIIII\n";
    expect(detectFormat(emptyHeaderFq).format).toBe("fastq");
    expect(parseFastq(emptyHeaderFq)[0].id).toBe("read_1");

    // FASTQ whitespace-only sequence line parity (both reject)
    const wsSeqFq = "@r1\nACGT\n   \nTGCA\n+\nIIIIIIII\n";
    expect(detectFormat(wsSeqFq).format).not.toBe("fastq");
    expect(() => parseFastq(wsSeqFq)).toThrow(/whitespace/i);

    // RFC 1952 FHCRC check in gunzip
    const baseGz = new Uint8Array(gzipSync(Buffer.from("hello world")));
    // Build a gzip with FLG |= 0x02 (FHCRC) by inserting 2-byte CRC16 after the 10-byte header
    const withHcrc = new Uint8Array(baseGz.length + 2);
    withHcrc.set(baseGz.subarray(0, 10), 0);
    withHcrc[3] |= 0x02;
    const hcrc = crc32(withHcrc.subarray(0, 10)) & 0xffff;
    withHcrc[10] = hcrc & 0xff;
    withHcrc[11] = (hcrc >> 8) & 0xff;
    withHcrc.set(baseGz.subarray(10), 12);

    expect(new TextDecoder().decode(gunzip(withHcrc))).toBe("hello world");
    // Corrupt 1 bit in FHCRC -> must throw
    const badHcrc = withHcrc.slice();
    badHcrc[10] ^= 0x01;
    expect(() => gunzip(badHcrc)).toThrow(/FHCRC mismatch/i);
  });

  it("SnapGene & ABIF: .prot sourceFormat, UseCustomMapLabel=0, single-base Segment, multi-site primers; ABIF PBAS1 spaces, empty DATA9..12, PLOC guard, SMPL1 NUL, and .ab1.gz", () => {
    // 1. SnapGene .prot -> sourceFormat: "prot"
    const protBuf = buildCustomSnapGene(2, 0x15, "MVSKGEELFT", []);
    const prot = parseSnapGene(protBuf, "gfp.prot");
    expect(prot.moleculeType).toBe("protein");
    expect(prot.metadata.sourceFormat).toBe("prot");

    // 2. UseCustomMapLabel=0, single-base <Segment range="5">, and multi-site primer
    const dnaBuf = buildCustomSnapGene(1, 0x00, "A".repeat(100), [
      {
        type: 0x06,
        xml: "<Notes><CustomMapLabel>STALE_WRONG</CustomMapLabel><UseCustomMapLabel>0</UseCustomMapLabel></Notes>",
      },
      {
        type: 0x0a,
        xml: '<Features><Feature name="PointMut" type="misc_feature" directionality="1"><Segment range="5" color="#ff0000"/></Feature></Features>',
      },
      {
        type: 0x05,
        xml: [
          "<Primers>",
          '  <Primer name="DupPrimer" sequence="AAAAAAAAAA" color="#14B8A6">',
          '    <BindingSite location="10-19" boundStrand="0" annealedBases="AAAAAAAAAA"/>',
          '    <BindingSite location="60-69" boundStrand="1" annealedBases="AAAAAAAAAA"/>',
          "  </Primer>",
          "</Primers>",
        ].join("\n"),
      },
    ]);
    const parsedDna = parseSnapGene(dnaBuf, "real_plasmid.dna");
    expect(parsedDna.name).toBe("real_plasmid");
    expect(parsedDna.features[0].segments).toEqual([{ start: 4, end: 5 }]);
    expect(parsedDna.primers).toHaveLength(2);
    expect(parsedDna.primers.map((p) => [p.start, p.end, p.strand])).toEqual([
      [10, 20, 1],
      [60, 70, -1],
    ]);
    // Round-trip multi-site primers through writeSnapGene
    const rtDna = parseSnapGene(writeSnapGene(parsedDna), "real_plasmid.dna");
    expect(rtDna.primers).toHaveLength(2);
    expect(rtDna.primers.map((p) => [p.start, p.end, p.strand])).toEqual([
      [10, 20, 1],
      [60, 70, -1],
    ]);

    // 3. ABIF edge cases: all-spaces PBAS1 -> PBAS2, empty DATA9..12 -> DATA1..4, PLOC length guard, SMPL1 embedded NUL, .ab1.gz
    const makeInt16Be = (vals: number[]): Uint8Array => {
      const b = new Uint8Array(vals.length * 2);
      const v = new DataView(b.buffer);
      vals.forEach((n, i) => v.setInt16(i * 2, n, false));
      return b;
    };
    const makeUint16Be = (vals: number[]): Uint8Array => {
      const b = new Uint8Array(vals.length * 2);
      const v = new DataView(b.buffer);
      vals.forEach((n, i) => v.setUint16(i * 2, n, false));
      return b;
    };

    const abif = buildSyntheticAbif([
      { name: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: encodeUtf8("GATC") },
      { name: "DATA", num: 1, elemType: 4, elemSize: 2, numElems: 4, data: makeInt16Be([10, 20, 30, 40]) },
      { name: "DATA", num: 2, elemType: 4, elemSize: 2, numElems: 4, data: makeInt16Be([15, 25, 35, 45]) },
      { name: "DATA", num: 3, elemType: 4, elemSize: 2, numElems: 4, data: makeInt16Be([12, 22, 32, 42]) },
      { name: "DATA", num: 4, elemType: 4, elemSize: 2, numElems: 4, data: makeInt16Be([18, 28, 38, 48]) },
      // Empty DATA9..12 should NOT shadow populated DATA1..4
      { name: "DATA", num: 9, elemType: 4, elemSize: 2, numElems: 0, data: new Uint8Array(0) },
      { name: "DATA", num: 10, elemType: 4, elemSize: 2, numElems: 0, data: new Uint8Array(0) },
      { name: "DATA", num: 11, elemType: 4, elemSize: 2, numElems: 0, data: new Uint8Array(0) },
      { name: "DATA", num: 12, elemType: 4, elemSize: 2, numElems: 0, data: new Uint8Array(0) },
      // All-spaces PBAS1 must fall back to PBAS2
      { name: "PBAS", num: 1, elemType: 2, elemSize: 1, numElems: 6, data: encodeUtf8("      ") },
      { name: "PBAS", num: 2, elemType: 2, elemSize: 1, numElems: 8, data: encodeUtf8("ACGTACGT") },
      { name: "PCON", num: 2, elemType: 2, elemSize: 1, numElems: 8, data: new Uint8Array([40, 40, 40, 40, 40, 40, 40, 40]) },
      // Mismatched PLOC2 (only 5 peaks for 8 bases) -> guarded to empty instead of partial misalignment
      { name: "PLOC", num: 2, elemType: 4, elemSize: 2, numElems: 5, data: makeUint16Be([0, 1, 2, 3, 3]) },
      // SMPL1 with embedded NUL + trailing junk
      { name: "SMPL", num: 1, elemType: 19, elemSize: 1, numElems: 12, data: new Uint8Array([...encodeUtf8("SAMPLE"), 0, ...encodeUtf8("JUNK"), 0]) },
    ]);

    const trace = parseAb1(abif, "edge.ab1");
    expect(trace.sequence).toBe("ACGTACGT");
    expect(trace.traces.G).toEqual([10, 20, 30, 40]);
    expect(trace.peakLocations).toEqual([]);
    expect(trace.sampleName).toBe("SAMPLE");

    // .ab1.gz via parseTrace
    const gzAbif = new Uint8Array(gzipSync(Buffer.from(abif)));
    expect(detectFormat(gzAbif, "edge.ab1.gz").format).toBe("ab1");
    const gzTrace = parseTrace(gzAbif, "edge.ab1.gz");
    expect(gzTrace.sequence).toBe("ACGTACGT");
    expect(gzTrace.fileName).toBe("edge.ab1");
  });

  it("CSV tables, .pstash.json strict bounds, ApE *oligo*.fasta guard, and Benchling truncated .gb diagnostic", () => {
    // 1. Semicolon CSV & quoted-header newline in detectDelimiter + mid-cell quote
    const semiCsv = "Name;Sequence;Tm\nP1;ATGCGTACGT;60.5\n";
    expect(detectDelimiter(semiCsv)).toBe(";");
    expect(detectFormat(semiCsv).format).toBe("csv-oligos");
    expect(parseOligoTable(semiCsv)).toHaveLength(1);
    expect(parseOligoTable(semiCsv)[0].sequence).toBe("ATGCGTACGT");

    const quotedHeaderTsv = '"Oligo\nName"\t"Sequence\n5\'-3\'"\tNotes\nP1\tATGCGTACGT\tok\n';
    expect(detectDelimiter(quotedHeaderTsv)).toBe("\t");
    expect(parseOligoTable(quotedHeaderTsv)[0].name).toBe("P1");

    const midQuoteCsv = 'Name,Sequence,Notes\npUC19-5"end,ATGCGTACGT,ok\nP2,GCTAGCTAGC,ok2\n';
    expect(parseOligoTable(midQuoteCsv)).toHaveLength(2);

    // 2. pstash.ts strict validation
    const basePstash = {
      schemaVersion: "1.0.0",
      id: "c1",
      name: "Test",
      topology: "linear",
      moleculeType: "dsDNA",
      sequence: "ATGCGTACGT",
      features: [] as unknown[],
      primers: [] as unknown[],
      history: [],
      alignments: [] as unknown[],
      metadata: {
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        methylation: { dam: false, dcm: false, cpg: false },
        tags: [],
      },
    };
    // Empty-sequence feature bounds rejected
    expect(() =>
      parsePstash(
        JSON.stringify({
          ...basePstash,
          sequence: "",
          features: [
            { id: "f1", name: "F", type: "CDS", segments: [{ start: 0, end: 5 }], strand: 1, color: "#fff" },
          ],
        }),
      ),
    ).toThrow(/exceeds sequence length/i);
    // Inverted linear primer rejected
    expect(() =>
      parsePstash(
        JSON.stringify({
          ...basePstash,
          primers: [{ id: "p1", name: "P", sequence: "ATGC", start: 8, end: 2, strand: 1 }],
        }),
      ),
    ).toThrow(/linear primer must have start <= end/i);
    // Out-of-bounds alignment rejected
    expect(() =>
      parsePstash(
        JSON.stringify({
          ...basePstash,
          alignments: [
            { id: "a1", readName: "r1", readFormat: "ab1", strand: 1, refStart: 99, refEnd: 100, alignedLength: 1, identityPercent: 100, variants: [], passed: true, createdAt: "2026-01-01T00:00:00Z" },
          ],
        }),
      ),
    ).toThrow(/exceed sequence length/i);

    // 3. ApE *oligo*.fasta guard
    const apeMig = migrateApeFiles([
      {
        relativePath: "Plasmids/pUC19_oligo_insert.fasta",
        bytes: encodeUtf8(`>pUC19_oligo_insert\n${"ATGC".repeat(500)}\n`),
      },
      {
        relativePath: "Primers/my_oligos.fasta",
        bytes: encodeUtf8(">Fwd_1\nATGCGTACGTACGTACGT\n"),
      },
    ]);
    expect(apeMig.constructs.map((c) => c.construct.name)).toContain("pUC19_oligo_insert");
    expect(apeMig.oligos.map((o) => o.name)).toEqual(["Fwd_1"]);

    // 4. Benchling truncated .gb diagnostic
    const benchMig = migrateBenchlingFiles([
      {
        relativePath: "Projects/Broken/corrupted.gb",
        bytes: encodeUtf8("LOCUS       broken\nFEATURES\n/broken\n"),
      },
    ]);
    expect(benchMig.constructs).toHaveLength(0);
    expect(
      benchMig.diagnostics.some(
        (d) => d.level === "error" && d.code === "PARSE_ERROR" && /missing ORIGIN/i.test(d.message),
      ),
    ).toBe(true);
  });
});
