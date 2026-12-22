/**
 * Real-world vendor corpus & Wave-1 adversarial parser regression suite.
 *
 * Biopython public test fixtures under `./__fixtures__/` originate from the
 * `biopython/biopython` test suite (`Tests/`) and are dual-licensed under the
 * Biopython License Agreement and BSD 3-Clause License.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { migrateBenchlingFiles } from "../migration/benchling-migrator";
import { PUC19_CONSTRUCT } from "../fixtures/starter-plasmids";
import {
  concatBytes,
  createBaseConstruct,
  createZipArchive,
  detectFormat,
  encodeUtf8,
  gunzip,
  inflateZlib,
  parseAb1,
  parseConstruct,
  parseDelimitedRows,
  parseEmbl,
  parseFastq,
  parseGenBank,
  parseGenBankLocation,
  parseGeneious,
  parseGff3,
  parseMultipleConstructs,
  parseSnapGene,
  parseXdna,
  readZipEntries,
  stripHtmlTags,
  toText,
  writeEmbl,
  writeFasta,
  writeGenBank,
  writeGff3,
} from "./index";

const FIXTURES_DIR = join(__dirname, "__fixtures__");

function readFixture(relPath: string): Uint8Array {
  return new Uint8Array(readFileSync(join(FIXTURES_DIR, relPath)));
}

function buildAb1Custom(opts: {
  dataElemType: number;
  dataElemSize: number;
  dataPayload: Uint8Array;
  pbas1?: string;
  pbas2?: string;
  pcon1?: number[];
  pcon2?: number[];
  ploc1?: number[];
  ploc2?: number[];
  smplBytes?: Uint8Array;
  smplElemType?: number;
}): Uint8Array {
  const encodeU16BE = (arr: number[]) => {
    const buf = new Uint8Array(arr.length * 2);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < arr.length; i++) dv.setUint16(i * 2, arr[i], false);
    return buf;
  };
  const specs: Array<{
    tag: string;
    num: number;
    elemType: number;
    elemSize: number;
    numElems: number;
    data: Uint8Array;
  }> = [
    { tag: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: encodeUtf8("GATC") },
    {
      tag: "DATA",
      num: 9,
      elemType: opts.dataElemType,
      elemSize: opts.dataElemSize,
      numElems: Math.floor(opts.dataPayload.length / opts.dataElemSize),
      data: opts.dataPayload,
    },
    {
      tag: "DATA",
      num: 10,
      elemType: opts.dataElemType,
      elemSize: opts.dataElemSize,
      numElems: Math.floor(opts.dataPayload.length / opts.dataElemSize),
      data: opts.dataPayload,
    },
    {
      tag: "DATA",
      num: 11,
      elemType: opts.dataElemType,
      elemSize: opts.dataElemSize,
      numElems: Math.floor(opts.dataPayload.length / opts.dataElemSize),
      data: opts.dataPayload,
    },
    {
      tag: "DATA",
      num: 12,
      elemType: opts.dataElemType,
      elemSize: opts.dataElemSize,
      numElems: Math.floor(opts.dataPayload.length / opts.dataElemSize),
      data: opts.dataPayload,
    },
  ];
  if (opts.pbas1 !== undefined) {
    specs.push({ tag: "PBAS", num: 1, elemType: 2, elemSize: 1, numElems: opts.pbas1.length, data: encodeUtf8(opts.pbas1) });
  }
  if (opts.pbas2 !== undefined) {
    specs.push({ tag: "PBAS", num: 2, elemType: 2, elemSize: 1, numElems: opts.pbas2.length, data: encodeUtf8(opts.pbas2) });
  }
  if (opts.pcon1 !== undefined) {
    specs.push({ tag: "PCON", num: 1, elemType: 1, elemSize: 1, numElems: opts.pcon1.length, data: new Uint8Array(opts.pcon1) });
  }
  if (opts.pcon2 !== undefined) {
    specs.push({ tag: "PCON", num: 2, elemType: 1, elemSize: 1, numElems: opts.pcon2.length, data: new Uint8Array(opts.pcon2) });
  }
  if (opts.ploc1 !== undefined) {
    specs.push({ tag: "PLOC", num: 1, elemType: 4, elemSize: 2, numElems: opts.ploc1.length, data: encodeU16BE(opts.ploc1) });
  }
  if (opts.ploc2 !== undefined) {
    specs.push({ tag: "PLOC", num: 2, elemType: 4, elemSize: 2, numElems: opts.ploc2.length, data: encodeU16BE(opts.ploc2) });
  }
  if (opts.smplBytes !== undefined) {
    specs.push({
      tag: "SMPL",
      num: 1,
      elemType: opts.smplElemType ?? 19,
      elemSize: 1,
      numElems: opts.smplBytes.length,
      data: opts.smplBytes,
    });
  }

  let dataOffset = 128;
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  for (const s of specs) {
    if (s.data.length <= 4) {
      offsets.push(0);
    } else {
      offsets.push(dataOffset);
      chunks.push(s.data);
      dataOffset += s.data.length;
    }
  }
  const dirOffset = dataOffset;
  const dir = new Uint8Array(specs.length * 28);
  const dv = new DataView(dir.buffer);
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const off = i * 28;
    dir.set(encodeUtf8(s.tag), off);
    dv.setUint32(off + 4, s.num, false);
    dv.setUint16(off + 8, s.elemType, false);
    dv.setUint16(off + 10, s.elemSize, false);
    dv.setUint32(off + 12, s.numElems, false);
    dv.setUint32(off + 16, s.data.length, false);
    if (s.data.length <= 4) {
      dir.set(s.data, off + 20);
    } else {
      dv.setUint32(off + 20, offsets[i], false);
    }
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
  hv.setUint32(26, dirOffset, false);
  return concatBytes([hdr, ...chunks, dir]);
}

describe("Real-world Biopython vendor corpus", () => {
  it("parses ABI 310 chromatogram (abi/310.ab1.gz)", () => {
    const ab1Bytes = gunzip(readFixture("abi/310.ab1.gz"));
    expect(detectFormat(ab1Bytes, "310.ab1").format).toBe("ab1");
    const trace = parseAb1(ab1Bytes, "310.ab1");
    expect(trace.sampleName).toBe("D11F");
    expect(trace.sequence).toHaveLength(868);
    expect(trace.sequence.startsWith("TGATNTTNACNNTTTTGAAN")).toBe(true);
    expect(trace.peakLocations).toHaveLength(868);
    expect(trace.traces.A.length).toBe(9826);
    expect(Math.max(...trace.peakLocations)).toBeLessThan(9826);
  });

  it("parses SnapGene fixtures, strips HTML comments/tags before export, reads BindingSite Tm, and avoids cross-strand merging", () => {
    const lb = parseSnapGene(readFixture("snapgene/linebreak_in_qualifier_text.dna"), "linebreak_in_qualifier_text.dna");
    expect(lb.sequence).toHaveLength(246);
    expect(lb.features).toHaveLength(1);
    expect(lb.features[0].notes).toBe("Origin of transference region of RP4 plasmid");
    expect(lb.features[0].notes).not.toContain("<!--");
    expect(lb.features[0].notes).not.toContain("<html>");
    expect(lb.primers).toHaveLength(3);
    expect(lb.primers.map((p) => p.tm)).toEqual([45, 59, 58]);
    expect(lb.primers[0].notes).toBeUndefined();

    const pfa = parseSnapGene(readFixture("snapgene/pFA-KanMX4.dna"), "pFA-KanMX4.dna");
    expect(pfa.sequence).toHaveLength(3941);
    expect(pfa.topology).toBe("circular");
    const sp6 = pfa.features.find((f) => f.name === "SP6 promoter")!;
    expect(sp6.segments).toEqual([
      { start: 3924, end: 3941 },
      { start: 0, end: 2 },
    ]);
    const ampProm = pfa.features.find((f) => f.name === "AmpR promoter")!;
    expect(ampProm.qualifiers?.gene).toEqual(["bla"]);

    // Verify no raw HTML leaks into GenBank, EMBL, or GFF3 exports
    for (const exported of [
      writeGenBank(lb),
      writeEmbl(lb),
      writeGff3(lb),
      writeGenBank(pfa),
      writeEmbl(pfa),
      writeGff3(pfa),
    ]) {
      expect(exported).not.toMatch(/<html>|<body>|<!--|<i>/i);
    }

    const hyb = parseSnapGene(
      readFixture("snapgene/sample-hybridization-params.dna"),
      "sample-hybridization-params.dna"
    );
    expect(hyb.sequence).toHaveLength(2414);
    expect(hyb.primers).toHaveLength(2);
    // SnapGene <BindingSite location="497-515"> is 0-based inclusive -> [497, 516) matching annealedBases
    expect(hyb.primers[0].start).toBe(497);
    expect(hyb.primers[0].end).toBe(516);
    expect(hyb.sequence.slice(hyb.primers[0].start, hyb.primers[0].end)).toBe(
      "CTCGAGGAAAAGCTTCAAC"
    );
    expect(hyb.primers[0].strand).toBe(1);
    expect(hyb.primers[0].tm).toBe(55);
    expect(hyb.primers[1].tm).toBe(55);
  });

  it("parses real DNA Strider / SerialCloner .xdna and .xprt files with 4-byte flags & CSV RGB colors", () => {
    const a = parseXdna(readFixture("xdna/sample-a.xdna"), "sample-a.xdna");
    expect(a.topology).toBe("linear");
    expect(a.moleculeType).toBe("dsDNA");
    expect(a.sequence).toHaveLength(1000);
    expect(a.features).toHaveLength(2);
    expect(a.features[0]).toMatchObject({
      name: "FeatureA",
      type: "promoter",
      strand: 1,
      segments: [{ start: 49, end: 150 }],
      color: "#BFAF16",
    });
    expect(a.features[1]).toMatchObject({
      name: "FeatureB",
      type: "misc_binding",
      strand: -1,
      segments: [{ start: 499, end: 700 }],
      color: "#84A4C0",
    });

    const b = parseXdna(readFixture("xdna/sample-b.xdna"), "sample-b.xdna");
    expect(b.topology).toBe("circular");
    expect(b.features[0]).toMatchObject({
      name: "FeatureA",
      type: "rep_origin",
      strand: 1,
      segments: [{ start: 160, end: 241 }],
    });
    expect(b.features[1]).toMatchObject({
      name: "FeatureB",
      type: "terminator",
      strand: -1,
      segments: [{ start: 399, end: 750 }],
    });

    const c = parseXdna(readFixture("xdna/sample-c.xprt"), "sample-c.xprt");
    expect(c.moleculeType).toBe("protein");
    expect(c.sequence).toHaveLength(1000);
    expect(c.features).toHaveLength(2);
    expect(c.features[0].segments).toEqual([{ start: 10, end: 11 }]);
    expect(c.features[1].segments).toEqual([{ start: 164, end: 195 }]);
  });

  it("parses GenBank BGZF, unjoined circular origin wraps, one-of locations, and escaped qualifiers", () => {
    const cor = readFixture("genbank/cor6_6.gb.bgz");
    expect(detectFormat(cor, "cor6_6.gb.bgz").format).toBe("genbank");
    const corConstruct = parseConstruct(cor, "cor6_6.gb.bgz");
    expect(corConstruct.name).toBe("ATCOR66M");
    expect(corConstruct.sequence).toHaveLength(513);
    expect(corConstruct.moleculeType).toBe("RNA");

    const wrapCds = parseGenBank(readFixture("genbank/bad_origin_wrap_CDS.gb"));
    expect(wrapCds.topology).toBe("circular");
    const revCds = wrapCds.features.find((f) => f.name === "Reverse spanning CDS")!;
    const fwdCds = wrapCds.features.find((f) => f.name === "Forward spanning CDS")!;
    expect(revCds.strand).toBe(-1);
    expect(revCds.segments).toEqual([
      { start: 237, end: 256 },
      { start: 0, end: 50 },
    ]);
    expect(fwdCds.strand).toBe(1);
    expect(fwdCds.segments).toEqual([
      { start: 241, end: 256 },
      { start: 0, end: 45 },
    ]);

    const wrapFuzzy = parseGenBank(readFixture("genbank/bad_origin_wrap_fuzzy.gb"));
    expect(wrapFuzzy.topology).toBe("circular");
    const fuzzyFeat = wrapFuzzy.features.find((f) => f.type === "misc_feature")!;
    expect(fuzzyFeat.segments).toEqual([
      { start: 2643, end: 2686 },
      { start: 0, end: 159 },
    ]);

    const oneOf = parseGenBank(readFixture("genbank/one_of.gb"));
    const utr = oneOf.features.find((f) => f.qualifiers?._gb_key?.[0] === "5'UTR" || f.type === "misc_feature")!;
    expect(utr.segments[0]).toEqual({ start: 1887, end: 2200 });
    expect(oneOf.features.some((f) => f.segments.some((s) => s.start === 0 && s.end === 0))).toBe(false);

    const qEsc = parseGenBank(readFixture("genbank/qualifier_escaping_read.gb"));
    expect(qEsc.features).toHaveLength(5);
    expect(qEsc.features[0].notes).toBe('"This" is "already" "escaped"');
  });

  it("parses EMBL location wraps, pre-2019 UniProt FT columns, UniProt GFF3, gzipped protein FASTA, and FASTQ edge cases", () => {
    const locWrap = parseEmbl(readFixture("embl/location_wrap.embl"));
    expect(locWrap.sequence).toHaveLength(120);
    expect(locWrap.features[0].segments).toEqual([
      { start: 0, end: 100 },
      { start: 100, end: 110 },
    ]);

    const sp016Bytes = readFixture("embl/sp016");
    expect(detectFormat(sp016Bytes, "sp016").format).toBe("uniprot");
    const sp016 = parseEmbl(sp016Bytes, "sp016");
    expect(sp016.name).toBe("FOS_HUMAN");
    expect(sp016.moleculeType).toBe("protein");
    expect(sp016.sequence).toHaveLength(380);
    expect(sp016.features[0].segments).toEqual([{ start: 0, end: 380 }]);
    expect(sp016.features[0].notes).toBe("Proto-oncogene protein c-fos.");
    expect(sp016.features[0].qualifiers?.FTId).toEqual(["PRO_0000076465"]);
    const crosslnk = sp016.features.find((f) =>
      f.notes?.includes("Glycyl lysine isopeptide")
    )!;
    expect(crosslnk).toBeDefined();
    expect(crosslnk.segments).toEqual([{ start: 112, end: 113 }]);
    expect(crosslnk.notes).toContain("interchain with G-Cter in ubiquitin");

    const gff = parseGff3(readFixture("gff/multi_ex.gff"));
    expect(gff.constructs[0].name).toBe("P00750");
    expect(gff.constructs[0].features.length).toBeGreaterThan(20);

    const proGz = readFixture("fasta/flowers.pro.gz");
    expect(detectFormat(proGz, "flowers.pro.gz").format).toBe("fasta");
    const flowers = parseMultipleConstructs(proGz, "flowers.pro.gz");
    expect(flowers).toHaveLength(3);
    expect(flowers[0].moleculeType).toBe("protein");
    expect(flowers[0].sequence.startsWith("XAGLPVIMCLKSNN")).toBe(true);

    const dosBg = readFixture("fastq/example_dos.fastq.bgz");
    expect(detectFormat(dosBg, "example_dos.fastq.bgz").format).toBe("fastq-gz");
    const dosReads = parseFastq(dosBg);
    expect(dosReads).toHaveLength(3);

    const zlReads = parseFastq(readFixture("fastq/zero_length.fastq"));
    expect(zlReads).toHaveLength(5);
    expect(zlReads[2].id).toBe("EMWLCP001DHOHL");
    expect(zlReads[2].sequence).toBe("");
    expect(zlReads[2].qualities).toEqual([]);

    expect(() => parseFastq(readFixture("fastq/error_qual_space.fastq"))).toThrow(/quality/i);
  });
});

describe("Wave 1 16-bug torture & edge-case regressions", () => {
  it("handles gzipped non-FASTQ formats, multi-member concatenated .fastq.gz and .gb.gz, and BAM magic", () => {
    // Concatenated multi-member .fastq.gz
    const fq1 = new Uint8Array(gzipSync(Buffer.from("@r1\nACGT\n+\nIIII\n")));
    const fq2 = new Uint8Array(gzipSync(Buffer.from("@r2\nTTTT\n+\nHHHH\n")));
    const multiFqGz = concatBytes([fq1, fq2]);
    expect(detectFormat(multiFqGz, "multi.fastq.gz").format).toBe("fastq-gz");
    const parsedFq = parseMultipleConstructs(multiFqGz, "multi.fastq.gz");
    expect(parsedFq.map((c) => c.name)).toEqual(["r1", "r2"]);

    // Concatenated multi-member .gb.gz
    const gb1 = new Uint8Array(
      gzipSync(Buffer.from(writeGenBank(PUC19_CONSTRUCT, { apeColors: false })))
    );
    const c2 = createBaseConstruct({ name: "pMini", sequence: "ATGCGTACGTACGT", topology: "linear" });
    const gb2 = new Uint8Array(
      gzipSync(Buffer.from(writeGenBank(c2, { apeColors: false })))
    );
    const multiGbGz = concatBytes([gb1, gb2]);
    expect(detectFormat(multiGbGz, "bundle.gb.gz").format).toBe("genbank");
    const parsedGb = parseMultipleConstructs(multiGbGz, "bundle.gb.gz");
    expect(parsedGb).toHaveLength(2);
    expect(parsedGb[0].sequence).toBe(PUC19_CONSTRUCT.sequence);
    expect(parsedGb[1].name).toBe("pMini");

    // .faa.gz preserves protein detection for ACGT-only sequence
    const faaGz = new Uint8Array(gzipSync(Buffer.from(">pep1\nACGTACGT\n")));
    expect(detectFormat(faaGz, "peptides.faa.gz").format).toBe("fasta");
    expect(parseMultipleConstructs(faaGz, "peptides.faa.gz")[0].moleculeType).toBe("protein");

    // .gff3.gz & .embl.gz
    const gffGz = new Uint8Array(gzipSync(Buffer.from(writeGff3(PUC19_CONSTRUCT))));
    expect(detectFormat(gffGz, "pUC19.gff3.gz").format).toBe("gff3");
    expect(parseConstruct(gffGz, "pUC19.gff3.gz").sequence).toBe(PUC19_CONSTRUCT.sequence);

    const emblGz = new Uint8Array(gzipSync(Buffer.from(writeEmbl(PUC19_CONSTRUCT))));
    expect(detectFormat(emblGz, "pUC19.embl.gz").format).toBe("embl");
    expect(parseConstruct(emblGz, "pUC19.embl.gz").sequence).toBe(PUC19_CONSTRUCT.sequence);

    // BAM magic without .bam extension
    const bamMagicGz = new Uint8Array(gzipSync(Buffer.from("BAM\x01rest")));
    expect(detectFormat(bamMagicGz, "unnamed.gz").format).toBe("unsupported-proprietary");
  });

  it("handles EMBL circular unjoined wrapping, XDNA non-zero overhangs, and classic Mac \\r line endings", () => {
    const circEmbl = [
      "ID   pCirc; SV 1; circular; other DNA; SYN; UNC; 20 BP.",
      "XX",
      "FT   CDS             16..5",
      'FT                   /label="WrapEmbl"',
      "XX",
      "SQ   Sequence 20 BP;",
      "     atgcgtacgt acgtacgtac                                                20",
      "//",
    ].join("\r");
    expect(detectFormat(circEmbl).format).toBe("embl");
    const parsedEmbl = parseEmbl(circEmbl);
    expect(parsedEmbl.topology).toBe("circular");
    expect(parsedEmbl.features[0].segments).toEqual([
      { start: 15, end: 20 },
      { start: 0, end: 5 },
    ]);

    // Classic Mac CR-only across GenBank, FASTA, FASTQ, GFF3, CSV
    const crGb = writeGenBank(PUC19_CONSTRUCT, { apeColors: false }).replace(/\n/g, "\r");
    expect(detectFormat(crGb).format).toBe("genbank");
    expect(parseGenBank(crGb).sequence).toBe(PUC19_CONSTRUCT.sequence);

    const crFa = writeFasta(PUC19_CONSTRUCT).replace(/\n/g, "\r");
    expect(detectFormat(crFa).format).toBe("fasta");
    expect(parseMultipleConstructs(crFa)[0].sequence).toBe(PUC19_CONSTRUCT.sequence);

    const crFq = "@r1\rACGT\r+\rIIII\r@r2\rTTTT\r+\rHHHH\r";
    expect(detectFormat(crFq).format).toBe("fastq");
    expect(parseFastq(crFq)).toHaveLength(2);

    const crGff = writeGff3(PUC19_CONSTRUCT).replace(/\n/g, "\r");
    expect(detectFormat(crGff).format).toBe("gff3");
    expect(parseGff3(crGff).constructs[0].sequence).toBe(PUC19_CONSTRUCT.sequence);

    const crCsv = "Name,Sequence\rp1,ATGC\rp2,GGCC\r";
    expect(parseDelimitedRows(crCsv)).toHaveLength(3);

    // Real XDNA with non-zero 5' ("2" + "AA") and 3' ("-1" + "C") overhangs
    const hdr = new Uint8Array(112);
    hdr[0] = 0;
    hdr[1] = 1;
    hdr[2] = 0;
    new DataView(hdr.buffer).setUint32(28, 12, false);
    hdr[111] = 0xff;
    const pStr = (s: string) => concatBytes([new Uint8Array([s.length]), encodeUtf8(s)]);
    const xdnaWithOh = concatBytes([
      hdr,
      encodeUtf8("ATGCGTACGTAC"),
      new Uint8Array([0x03]), // overhangFlag
      pStr("2"),
      encodeUtf8("AA"),
      pStr("-1"),
      encodeUtf8("C"),
      new Uint8Array([1]), // 1 feature
      pStr("OverhangFeat"),
      pStr("With overhangs"),
      pStr("CDS"),
      pStr("1"),
      pStr("9"),
      new Uint8Array([1, 1, 0, 1]),
      pStr("10,20,30,"),
    ]);
    const xParsed = parseXdna(xdnaWithOh, "oh.xdna");
    expect(xParsed.features).toHaveLength(1);
    expect(xParsed.features[0].name).toBe("OverhangFeat");
    expect(xParsed.features[0].color).toBe("#0A141E");
  });

  it("handles SnapGene quoted <Tag>/< /Tag>, cross-strand BindingSite guard, HTML comments, and UTF-8/Windows-1252", () => {
    const cookie = new Uint8Array(14);
    cookie.set(encodeUtf8("SnapGene"), 0);
    const cv = new DataView(cookie.buffer);
    cv.setUint16(8, 1, false);
    cv.setUint16(10, 14, false);
    cv.setUint16(12, 4, false);
    const makePkt = (t: number, p: Uint8Array) => {
      const o = new Uint8Array(5 + p.length);
      o[0] = t;
      new DataView(o.buffer).setUint32(1, p.length, false);
      o.set(p, 5);
      return o;
    };
    const seqPkt = makePkt(0x00, concatBytes([new Uint8Array([0x03]), encodeUtf8("A".repeat(100))]));
    const featXml = `<Features>
  <Feature name="has <Segment range='1-2'/> and </Feature> inside attr" type="promoter" directionality="1">
    <Segment range="10-30" color="#F59E0B" type="standard"/>
    <Q name="note"><V text="<!--comment-->Real <b>note</b>"/></Q>
  </Feature>
</Features>`;
    const primerXml = `<Primers>
  <Primer name="CrossStrand" sequence="ATGCGTACGT">
    <BindingSite location="90-99" boundStrand="0" annealedBases="ATGCGTACGT" meltingTemperature="62.5"/>
    <BindingSite location="0-9" boundStrand="1" annealedBases="ATGCGTACGT" meltingTemperature="41.0"/>
  </Primer>
</Primers>`;
    const sgBuf = concatBytes([
      makePkt(0x09, cookie),
      seqPkt,
      makePkt(0x0a, encodeUtf8(featXml)),
      makePkt(0x05, encodeUtf8(primerXml)),
    ]);
    const parsedSg = parseSnapGene(sgBuf);
    expect(parsedSg.features).toHaveLength(1);
    expect(parsedSg.features[0].segments).toEqual([{ start: 9, end: 30 }]);
    expect(parsedSg.features[0].notes).toBe("Real note");
    expect(parsedSg.primers[0].start).toBe(90);
    expect(parsedSg.primers[0].end).toBe(100); // must NOT merge cross-strand 1-10!
    expect(parsedSg.primers[0].tm).toBe(62.5);

    expect(stripHtmlTags("<!--StartFragment-->Hello<!--EndFragment-->")).toBe("Hello");

    // Latin-1 / Windows-1252 fallback vs fatal UTF-8
    const win1252 = new Uint8Array([0x80, 0x20, 0xe4, 0xf6, 0xfc]); // "€ äöü" in Windows-1252
    expect(toText(win1252)).toBe("€ äöü");
    expect(toText(encodeUtf8("µg/mL — β-lactamase"))).toBe("µg/mL — β-lactamase");
  });

  it("handles ABIF elemType 3/4/5(int32), PBAS1 preference + fallback, SMPL1 encoding, and OOB PLOC clamping", () => {
    // 1. elemType=5 with elemSize=4 (int32) + PBAS1 edited preferred over PBAS2 + SMPL1 UTF-8 & Latin-1
    const i32 = new Uint8Array(16);
    const dv = new DataView(i32.buffer);
    dv.setInt32(0, -120, false);
    dv.setInt32(4, 500000, false);
    dv.setInt32(8, 1000, false);
    dv.setInt32(12, 20, false);
    const ab1Edited = buildAb1Custom({
      dataElemType: 5,
      dataElemSize: 4,
      dataPayload: i32,
      pbas1: "ATGC",
      pbas2: "TTTT",
      pcon1: [50, 50, 50, 50],
      pcon2: [10, 10, 10, 10],
      ploc1: [0, 1, 2, 999], // OOB 999 -> clamped to traceLen-1 = 3
      ploc2: [0, 0, 0, 0],
      smplBytes: new Uint8Array([0x53, 0x61, 0x6d, 0x70, 0xe4, 0x00]), // "Sampä" Latin-1
    });
    const t1 = parseAb1(ab1Edited);
    expect(t1.traces.G).toEqual([-120, 500000, 1000, 20]);
    expect(t1.sequence).toBe("ATGC");
    expect(t1.qualities).toEqual([50, 50, 50, 50]);
    expect(t1.peakLocations).toEqual([0, 1, 2, 3]);
    expect(t1.sampleName).toBe("Sampä");

    // 2. Empty PBAS1 falls back to PBAS2; elemType=3 uint16
    const u16 = new Uint8Array(8);
    new DataView(u16.buffer).setUint16(0, 60000, false);
    const ab1Fallback = buildAb1Custom({
      dataElemType: 3,
      dataElemSize: 2,
      dataPayload: u16,
      pbas1: "",
      pbas2: "GCTA",
      pcon2: [40, 40, 40, 40],
      ploc2: [0, 1, 2, 3],
      smplBytes: encodeUtf8("Sample_µL\0"),
    });
    const t2 = parseAb1(ab1Fallback);
    expect(t2.traces.G[0]).toBe(60000);
    expect(t2.sequence).toBe("GCTA");
    expect(t2.sampleName).toBe("Sample_µL");
  });

  it("enforces gunzip CRC32/ISIZE/trailing-bytes, inflateZlib Adler-32, and ZIP EOCD validation", () => {
    const gz = new Uint8Array(gzipSync(Buffer.from("HELLO WORLD")));
    // Valid trailing zero padding succeeds
    const padded = concatBytes([gz, new Uint8Array([0, 0, 0, 0])]);
    expect(toText(gunzip(padded))).toBe("HELLO WORLD");

    // Trailing non-zero garbage throws
    const nonZeroTail = concatBytes([gz, new Uint8Array([0, 0x42])]);
    expect(() => gunzip(nonZeroTail)).toThrow(/trailing/i);

    // Corrupted member #2 throws
    const corruptM2 = concatBytes([gz, new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0x00])]);
    expect(() => gunzip(corruptM2)).toThrow();

    // Corrupted CRC-32 in gzip trailer throws
    const badCrcGz = gz.slice();
    badCrcGz[badCrcGz.length - 6] ^= 0xff;
    expect(() => gunzip(badCrcGz)).toThrow(/CRC-32/i);

    // Corrupted ISIZE in gzip trailer throws
    const badIsizeGz = gz.slice();
    badIsizeGz[badIsizeGz.length - 1] ^= 0x01;
    expect(() => gunzip(badIsizeGz)).toThrow(/ISIZE/i);

    // Zlib Adler-32 check
    const zl = new Uint8Array(deflateSync(Buffer.from("ADLER CHECK")));
    expect(toText(inflateZlib(zl))).toBe("ADLER CHECK");
    const badAdler = zl.slice();
    badAdler[badAdler.length - 1] ^= 0xff;
    expect(() => inflateZlib(badAdler)).toThrow(/Adler-32/i);

    // ZIP with literal EOCD magic PK\x05\x06 inside payload still parses cleanly
    const decoy = new Uint8Array([0x50, 0x4b, 0x05, 0x06, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18]);
    const zipWithDecoy = createZipArchive([
      { path: "decoy.bin", data: decoy },
      { path: "seq.fasta", data: ">ok\nATGC\n" },
    ]);
    const zipEntries = readZipEntries(zipWithDecoy);
    expect(zipEntries).toHaveLength(2);
    expect(zipEntries[0].data).toEqual(decoy);
  });

  it("ignores root-level ._* AppleDouble files in benchling-migrator", () => {
    const zip = createZipArchive([
      { path: "._pUC19.gb", data: new Uint8Array([0x00, 0x05, 0x16, 0x07, 0xff]) },
      { path: "__MACOSX/._pUC19.gb", data: new Uint8Array([0x00, 0x05, 0x16, 0x07]) },
      { path: "Vectors/pUC19.gb", data: writeGenBank(PUC19_CONSTRUCT) },
    ]);
    const bundle = migrateBenchlingFiles([
      { relativePath: "benchling.zip", bytes: zip },
      { relativePath: "._loose.gb", bytes: new Uint8Array([0x00, 0x05, 0x16, 0x07]) },
    ]);
    expect(bundle.diagnostics).toEqual([]);
    expect(bundle.constructs).toHaveLength(1);
    expect(bundle.constructs[0].construct.name).toBe("pUC19");
  });

  it("handles GFF3 phase roundtrip, circular 0-bp, region qualifiers, + exon sort, key decoding, multiline header, and GenBank/EMBL/FASTQ/Geneious edge cases", () => {
    // GFF3: multiline ##gff-version 3, encoded attr key, + exon sorting, CDS phase roundtrip, region qualifiers, 0-bp circular
    const gffText = [
      "# comment before version",
      "##gff-version 3",
      "##sequence-region pTest 1 20",
      "pTest\tref\tregion\t1\t20\t.\t+\t.\tID=pTest;Name=pTest;Is_circular=true;Dbxref=taxon:562;Note=Plasmid%20backbone",
      "pTest\tref\tCDS\t11\t18\t.\t+\t2\tID=cds_plus;Name=PlusCDS;custom%3Bkey=val%3D1",
      "pTest\tref\tCDS\t2\t5\t.\t+\t1\tID=cds_plus;Name=PlusCDS;custom%3Bkey=val%3D1",
      "##FASTA",
      ">pTest",
      "ATGCGTACGTATGCGTACGT",
    ].join("\n");
    expect(detectFormat(gffText).format).toBe("gff3");
    const parsedGff = parseGff3(gffText);
    const plusCds = parsedGff.constructs[0].features.find((f) => f.name === "PlusCDS")!;
    expect(plusCds.segments).toEqual([
      { start: 1, end: 5 },
      { start: 10, end: 18 },
    ]);
    expect(plusCds.qualifiers?.["custom;key"]).toEqual(["val=1"]);
    const regFeat = parsedGff.constructs[0].features.find((f) => f.type === "misc_feature")!;
    expect(regFeat.qualifiers?.Dbxref).toEqual(["taxon:562"]);

    const rtGff = writeGff3(parsedGff.constructs[0]);
    const rtGffLines = rtGff.split("\n").filter((l) => l.includes("PlusCDS"));
    expect(rtGffLines[0].split("\t")[7]).toBe("1");
    expect(rtGffLines[1].split("\t")[7]).toBe("2");

    // 0-bp circular construct roundtrip in GFF3
    const emptyCirc = createBaseConstruct({ name: "EmptyCirc", sequence: "", topology: "circular" });
    const emptyGff = writeGff3(emptyCirc, { includeFasta: true });
    expect(emptyGff).toContain("Is_circular=true");
    const rtEmpty = parseGff3(emptyGff).constructs[0];
    expect(rtEmpty.topology).toBe("circular");
    expect(rtEmpty.sequence).toBe("");

    // EMBL 4-space ID/FT alignment
    const embl4 = [
      "ID    Test4Space; SV 1; linear; other DNA; SYN; UNC; 20 BP.",
      "XX",
      "FT    CDS             1..15",
      'FT                    /label="FourSpaceCDS"',
      "SQ    Sequence 20 BP;",
      "     atgcgtacgt acgtacgtac                                                20",
      "//",
    ].join("\n");
    expect(detectFormat(embl4).format).toBe("embl");
    const pEmbl4 = parseEmbl(embl4);
    expect(pEmbl4.name).toBe("Test4Space");
    expect(pEmbl4.features[0].name).toBe("FourSpaceCDS");
    expect(pEmbl4.features[0].segments).toEqual([{ start: 0, end: 15 }]);

    // GenBank: negative coords, mixed join(complement(...),...), split "" across lines, valueless /pseudo
    expect(parseGenBankLocation("complement(-2..492)", 1000).segments).toEqual([{ start: 0, end: 492 }]);
    const mixed = parseGenBankLocation("join(1..50,complement(60..80),100..200)", 300);
    expect(mixed.strand).toBe(1);
    expect(mixed.segments).toEqual([
      { start: 0, end: 50 },
      { start: 59, end: 80 },
      { start: 99, end: 200 },
    ]);
    expect(mixed.segmentStrands).toEqual([1, -1, 1]);

    const wrapQuoteGb = [
      "LOCUS       pQuoteTest                30 bp    ds-DNA  linear   SYN 01-JAN-2026",
      "FEATURES             Location/Qualifiers",
      "     CDS             join(1..10,complement(12..15),20..30)",
      '                     /label="MixedFeat"',
      '                     /note="He said "',
      '                     "hello"""',
      '                     /note="Trailing "',
      '                     "quote"',
      "                     /pseudo",
      "ORIGIN",
      "        1 atgcgtacgt acgtacgtac gtacgtacgt",
      "//",
    ].join("\n");
    const parsedWrapQuote = parseGenBank(wrapQuoteGb);
    expect(parsedWrapQuote.features[0].notes).toBe('He said "hello"\nTrailing "quote');
    expect(parsedWrapQuote.features[0].qualifiers?.pseudo).toEqual(["true"]);
    const emittedGb = writeGenBank(parsedWrapQuote);
    expect(emittedGb).toContain("join(1..10,complement(12..15),20..30)");
    expect(emittedGb).toContain("                     /pseudo\n");
    expect(emittedGb).not.toContain('/pseudo="true"');

    // FASTQ 0-length first record detection & invalid Phred chars
    const zeroFirstFq = "@empty_first\n\n+\n\n@valid_second\nACGT\n+\nIIII\n";
    expect(detectFormat(zeroFirstFq).format).toBe("fastq");
    expect(parseFastq(zeroFirstFq)).toHaveLength(2);
    expect(detectFormat("@only_empty\n\n+\n\n").format).toBe("fastq");
    expect(() => parseFastq("@bad\nACGT\n+\nII\x7fI\n")).toThrow(/quality/i);
    expect(() => parseFastq("@bad\nACGT\n+\nII\tI\n")).toThrow(/quality/i);

    // Geneious top-level <name> prioritized over nested annotation <name>
    const geneiousXml = `<?xml version="1.0" encoding="UTF-8"?>
<geneiousDocument>
  <sequenceAnnotations>
    <annotation>
      <name>NestedAnnotationName</name>
      <type>CDS</type>
      <intervals><interval><minimumIndex>1</minimumIndex><maximumIndex>12</maximumIndex><direction>leftToRight</direction></interval></intervals>
    </annotation>
  </sequenceAnnotations>
  <isCircular>true</isCircular>
  <name>TopLevelPlasmidName</name>
  <charSequence>ATGGTGAGCAAG</charSequence>
</geneiousDocument>`;
    const genDocs = parseGeneious(geneiousXml, "fallback.geneious");
    expect(genDocs[0].name).toBe("TopLevelPlasmidName");
    expect(genDocs[0].topology).toBe("circular");
    expect(genDocs[0].features[0].name).toBe("NestedAnnotationName");
  });
});
