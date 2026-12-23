import { describe, expect, it } from "vitest";
import {
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
} from "../fixtures/starter-plasmids";
import type { Construct } from "../types/construct";
import {
  bytesToBase64,
  computeConstructContentHash,
  concatBytes,
  createBaseConstruct,
  createZipArchive,
  detectFormat,
  encodeUtf8,
  makeSlugId,
  parseAb1,
  parsePstash,
  parseClustal,
  parseConstruct,
  parseEmbl,
  parseFasta,
  parseFastq,
  parseFeatureTable,
  parseGcg,
  parseGenBank,
  parseGeneious,
  parseGff3,
  parseMultipleConstructs,
  parseOligoTable,
  parseRawSequence,
  parseSbol,
  parseScf,
  parseSnapGene,
  parseSnapGeneDetailed,
  parseSnapGeneFtrs,
  parseTrace,
  parseVectorNti,
  parseXdna,
  parseZtr,
  resolveColor,
  serializeConstruct,
  UnsupportedProprietaryFormatError,
  wrapZlibStored,
  writePstash,
  writeEmbl,
  writeFasta,
  writeFastq,
  writeFeatureTable,
  writeGenBank,
  writeGff3,
  writeOligoTable,
  writeSnapGene,
  writeSnapGeneFtrs,
} from "./index";

// ============================================================================
// Synthetic Binary Fixture Builders (ABIF .ab1, Staden .scf v3, ZTR v1.2, .xdna)
// ============================================================================

function buildSyntheticAb1(params: {
  sequence: string;
  qualities: number[];
  peakLocations: number[];
  traces: { G: number[]; A: number[]; T: number[]; C: number[] };
  sampleName: string;
}): Uint8Array {
  const { sequence, qualities, peakLocations, traces, sampleName } = params;
  const encodeI16BE = (arr: number[]) => {
    const buf = new Uint8Array(arr.length * 2);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < arr.length; i++) dv.setInt16(i * 2, arr[i], false);
    return buf;
  };
  const smplBytes = new Uint8Array(1 + sampleName.length);
  smplBytes[0] = sampleName.length;
  smplBytes.set(encodeUtf8(sampleName), 1);

  interface EntrySpec {
    tag: string;
    num: number;
    elemType: number;
    elemSize: number;
    numElems: number;
    data: Uint8Array;
  }

  const specs: EntrySpec[] = [
    { tag: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: encodeUtf8("GATC") },
    { tag: "DATA", num: 9, elemType: 4, elemSize: 2, numElems: traces.G.length, data: encodeI16BE(traces.G) },
    { tag: "DATA", num: 10, elemType: 4, elemSize: 2, numElems: traces.A.length, data: encodeI16BE(traces.A) },
    { tag: "DATA", num: 11, elemType: 4, elemSize: 2, numElems: traces.T.length, data: encodeI16BE(traces.T) },
    { tag: "DATA", num: 12, elemType: 4, elemSize: 2, numElems: traces.C.length, data: encodeI16BE(traces.C) },
    { tag: "PBAS", num: 2, elemType: 2, elemSize: 1, numElems: sequence.length, data: encodeUtf8(sequence) },
    { tag: "PCON", num: 2, elemType: 1, elemSize: 1, numElems: qualities.length, data: new Uint8Array(qualities) },
    { tag: "PLOC", num: 2, elemType: 4, elemSize: 2, numElems: peakLocations.length, data: encodeI16BE(peakLocations) },
    { tag: "SMPL", num: 1, elemType: 18, elemSize: 1, numElems: smplBytes.length, data: smplBytes },
  ];

  // Header is 128 bytes; data payloads start at offset 128; directory follows payloads
  let dataOffset = 128;
  const payloadChunks: Uint8Array[] = [];
  const offsets: number[] = [];

  for (const s of specs) {
    if (s.data.length <= 4) {
      offsets.push(0); // stored inline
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

function buildSyntheticScfV3(params: {
  sequence: string;
  qualities: number[];
  peakLocations: number[];
  traces: { A: number[]; C: number[]; G: number[]; T: number[] };
  sampleName: string;
}): Uint8Array {
  const { sequence, qualities, peakLocations, traces, sampleName } = params;
  const numSamples = traces.A.length;
  const numBases = sequence.length;

  const deltaDeltaEncode16 = (arr: number[]): Uint8Array => {
    const out = new Uint8Array(arr.length * 2);
    const dv = new DataView(out.buffer);
    let prevSample = 0;
    let prevDelta = 0;
    for (let i = 0; i < arr.length; i++) {
      const delta = (arr[i] - prevSample) & 0xffff;
      const dd = (delta - prevDelta) & 0xffff;
      dv.setUint16(i * 2, dd, false);
      prevSample = arr[i];
      prevDelta = delta;
    }
    return out;
  };

  const sampleChunk = concatBytes([
    deltaDeltaEncode16(traces.A),
    deltaDeltaEncode16(traces.C),
    deltaDeltaEncode16(traces.G),
    deltaDeltaEncode16(traces.T),
  ]);

  const peakBuf = new Uint8Array(numBases * 4);
  const pv = new DataView(peakBuf.buffer);
  for (let i = 0; i < numBases; i++) pv.setUint32(i * 4, peakLocations[i], false);

  const probA = new Uint8Array(numBases);
  const probC = new Uint8Array(numBases);
  const probG = new Uint8Array(numBases);
  const probT = new Uint8Array(numBases);
  for (let i = 0; i < numBases; i++) {
    const ch = sequence[i];
    if (ch === "A") probA[i] = qualities[i];
    else if (ch === "C") probC[i] = qualities[i];
    else if (ch === "G") probG[i] = qualities[i];
    else if (ch === "T") probT[i] = qualities[i];
  }
  const baseBytes = encodeUtf8(sequence);
  const spareBytes = new Uint8Array(numBases * 3);
  const basesChunk = concatBytes([peakBuf, probA, probC, probG, probT, baseBytes, spareBytes]);

  const commentBytes = encodeUtf8(`NAME=${sampleName}\n`);

  const header = new Uint8Array(128);
  const hv = new DataView(header.buffer);
  header.set(encodeUtf8(".scf"), 0);
  hv.setUint32(4, numSamples, false);
  hv.setUint32(8, 128, false); // samples_offset
  hv.setUint32(12, numBases, false);
  hv.setUint32(24, 128 + sampleChunk.length, false); // bases_offset
  hv.setUint32(28, commentBytes.length, false);
  hv.setUint32(32, 128 + sampleChunk.length + basesChunk.length, false);
  header.set(encodeUtf8("3.00"), 36);
  hv.setUint32(40, 2, false); // sample_size = 2 bytes

  return concatBytes([header, sampleChunk, basesChunk, commentBytes]);
}

function buildSyntheticZtr(params: {
  sequence: string;
  qualities: number[];
  peakLocations: number[];
  traces: { A: number[]; C: number[]; G: number[]; T: number[] };
  sampleName: string;
}): Uint8Array {
  const { sequence, qualities, peakLocations, traces, sampleName } = params;
  const makeChunk = (type: string, data: Uint8Array) => {
    const hdr = new Uint8Array(12);
    const dv = new DataView(hdr.buffer);
    hdr.set(encodeUtf8(type), 0);
    dv.setUint32(4, 0, false); // metaLen = 0
    dv.setUint32(8, data.length, false);
    return concatBytes([hdr, data]);
  };

  // Header: 8-byte magic + major(1) + minor(2)
  const header = new Uint8Array([0xae, 0x5a, 0x54, 0x52, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]);

  // BASE chunk (raw filter 0 + padding 0 + ASCII bases)
  const baseData = concatBytes([new Uint8Array([0, 0]), encodeUtf8(sequence)]);

  // BPOS chunk (ZTR v1.2 spec: raw filter 0 + 3B pad + u32be peaks)
  const bposBody = new Uint8Array(3 + peakLocations.length * 4);
  const bpv = new DataView(bposBody.buffer);
  for (let i = 0; i < peakLocations.length; i++) {
    bpv.setUint32(3 + i * 4, peakLocations[i], false);
  }
  const bposData = concatBytes([new Uint8Array([0]), bposBody]);

  // CNF4 chunk (zlib wrapped!)
  const cnfRaw = concatBytes([new Uint8Array([0, 0]), new Uint8Array(qualities)]);
  const cnfZlib = wrapZlibStored(cnfRaw);
  const cnfHdr = new Uint8Array(5);
  cnfHdr[0] = 2; // ZLIB filter
  new DataView(cnfHdr.buffer).setUint32(1, cnfRaw.length, true);
  const cnfData = concatBytes([cnfHdr, cnfZlib]);

  // SMP4 chunk (ZTR v1.2 spec: raw filter 0 + 1B pad + 4 channels u16be)
  const n = traces.A.length;
  const smpRaw = new Uint8Array(1 + n * 8);
  const sv = new DataView(smpRaw.buffer);
  const channels = [traces.A, traces.C, traces.G, traces.T];
  for (let c = 0; c < 4; c++) {
    for (let i = 0; i < n; i++) {
      sv.setUint16(1 + (c * n + i) * 2, channels[c][i], false);
    }
  }
  const smpData = concatBytes([new Uint8Array([0]), smpRaw]);

  // TEXT chunk
  const textData = concatBytes([
    new Uint8Array([0, 0]),
    encodeUtf8(`NAME\0${sampleName}\0`),
  ]);

  return concatBytes([
    header,
    makeChunk("BASE", baseData),
    makeChunk("BPOS", bposData),
    makeChunk("CNF4", cnfData),
    makeChunk("SMP4", smpData),
    makeChunk("TEXT", textData),
  ]);
}

function buildSyntheticXdna(params: {
  sequence: string;
  circular: boolean;
  comment: string;
  features: Array<{
    name: string;
    desc: string;
    type: string;
    start1: number;
    end1: number;
    strand: 1 | -1;
    color: string;
  }>;
}): Uint8Array {
  const header = new Uint8Array(112);
  const hv = new DataView(header.buffer);
  header[0] = 0; // version
  header[1] = 1; // DNA
  header[2] = params.circular ? 1 : 0;
  hv.setUint32(28, params.sequence.length, false);
  const commentBytes = encodeUtf8(params.comment);
  hv.setUint32(96, commentBytes.length, false);

  const pascal = (s: string) => {
    const b = encodeUtf8(s);
    const out = new Uint8Array(1 + b.length);
    out[0] = b.length;
    out.set(b, 1);
    return out;
  };

  const featParts: Uint8Array[] = [new Uint8Array([0xff, 0x01, params.features.length])];
  for (const f of params.features) {
    featParts.push(
      pascal(f.name),
      pascal(f.desc),
      pascal(f.type),
      pascal(String(f.start1)),
      pascal(String(f.end1)),
      new Uint8Array([f.strand === -1 ? 0 : 1]),
      pascal(f.color)
    );
  }

  return concatBytes([header, encodeUtf8(params.sequence), commentBytes, ...featParts]);
}

// ============================================================================
// Tests
// ============================================================================

describe("SnapGene TLV binary codec (.dna, .rna, .prot, .ftrs)", () => {
  it("performs bit-accurate .dna roundtrip on pUC19 preserving sequence, topology, methylation, features, primers, notes, history, AND unknown TLV packets", () => {
    const unknownBlob0B = new Uint8Array([0x09, 0x00, 0x00, 0x00, 0x0e, 0xde, 0xad, 0xbe, 0xef]);
    const unknownCustom1C = encodeUtf8("<CustomExtension flag='42'/>");
    const colorPacket14 = encodeUtf8("<CustomDNAColors><Range start='1' end='10' color='#FF00AA'/></CustomDNAColors>");

    const enriched: Construct = {
      ...PUC19_CONSTRUCT,
      metadata: {
        ...PUC19_CONSTRUCT.metadata,
        tags: [...PUC19_CONSTRUCT.metadata.tags, "methylation:ecoKI"],
        preservedSnapGenePackets: [
          { packetType: 0x0b, payloadBase64: bytesToBase64(unknownBlob0B) },
          { packetType: 0x14, payloadBase64: bytesToBase64(colorPacket14) },
          { packetType: 0x1c, payloadBase64: bytesToBase64(unknownCustom1C) },
        ],
      },
    };

    const bytes = writeSnapGene(enriched);
    expect(detectFormat(bytes, "renamed.bin").format).toBe("snapgene-dna");

    const { construct: parsed, flags, cookie } = parseSnapGeneDetailed(bytes, "pUC19.dna");
    expect(cookie.seqType).toBe(1);
    expect(parsed.sequence).toBe(PUC19_CONSTRUCT.sequence);
    expect(parsed.topology).toBe("circular");
    expect(parsed.moleculeType).toBe("dsDNA");
    expect(flags).toEqual({
      circular: true,
      doubleStranded: true,
      dam: true,
      dcm: true,
      ecoKI: true,
    });
    expect(parsed.metadata.methylation.dam).toBe(true);
    expect(parsed.metadata.methylation.dcm).toBe(true);
    expect(parsed.name).toBe("pUC19");
    expect(parsed.description).toBe(PUC19_CONSTRUCT.description);

    // Features
    expect(parsed.features).toHaveLength(PUC19_CONSTRUCT.features.length);
    for (let i = 0; i < PUC19_CONSTRUCT.features.length; i++) {
      expect(parsed.features[i].name).toBe(PUC19_CONSTRUCT.features[i].name);
      expect(parsed.features[i].type).toBe(PUC19_CONSTRUCT.features[i].type);
      expect(parsed.features[i].segments).toEqual(PUC19_CONSTRUCT.features[i].segments);
      expect(parsed.features[i].strand).toBe(PUC19_CONSTRUCT.features[i].strand);
      expect(parsed.features[i].color).toBe(PUC19_CONSTRUCT.features[i].color);
    }

    // Primers
    expect(parsed.primers).toHaveLength(PUC19_CONSTRUCT.primers.length);
    expect(parsed.primers[0].name).toBe("M13 Forward (-20)");
    expect(parsed.primers[0].sequence).toBe("GTAAAACGACGGCCAGT");
    expect(parsed.primers[0].strand).toBe(1);
    expect(parsed.primers[1].strand).toBe(-1);

    // History
    expect(parsed.history).toHaveLength(1);
    expect(parsed.history[0].operation).toBe("import");

    // Lossless unknown TLV preservation across second write -> read!
    expect(parsed.metadata.preservedSnapGenePackets).toEqual(
      enriched.metadata.preservedSnapGenePackets
    );
    const reSaved = writeSnapGene(parsed);
    const reParsed = parseSnapGene(reSaved);
    expect(reParsed.metadata.preservedSnapGenePackets).toEqual(
      enriched.metadata.preservedSnapGenePackets
    );
  });

  it("roundtrips pET28a-eGFP (6,052 bp) faithfully including multi-segment features and enzymesUsed", () => {
    const withMultiSeg: Construct = {
      ...PET28A_EGFP_CONSTRUCT,
      features: [
        ...PET28A_EGFP_CONSTRUCT.features,
        {
          id: "pet-spliced-origin-wrap",
          name: "OriginWrapFeature",
          type: "CDS",
          segments: [
            { start: 5900, end: 6052 },
            { start: 0, end: 120 },
          ],
          strand: 1,
          color: "#EC4899",
          qualifiers: {
            note: ["segment 1 note", "segment 2 note"],
            gene: ["wrapGene"],
          },
        },
      ],
    };

    const bytes = writeSnapGene(withMultiSeg);
    const parsed = parseSnapGene(bytes, "pET28a-eGFP.dna");
    expect(parsed.sequence).toBe(PET28A_EGFP_CONSTRUCT.sequence);
    expect(parsed.sequence.length).toBe(6052);
    expect(parsed.features).toHaveLength(withMultiSeg.features.length);
    const wrap = parsed.features.find((f) => f.name === "OriginWrapFeature")!;
    expect(wrap.segments).toEqual([
      { start: 5900, end: 6052 },
      { start: 0, end: 120 },
    ]);
    expect(wrap.qualifiers?.note).toEqual(["segment 1 note", "segment 2 note"]);
    expect(parsed.primers).toHaveLength(PET28A_EGFP_CONSTRUCT.primers.length);
    expect(parsed.history[0].enzymesUsed).toEqual(["NdeI", "BamHI"]);
  });

  it("supports SnapGene .rna, .prot, and .ftrs custom common features roundtrip", () => {
    const rnaConstruct: Construct = {
      ...PUC19_CONSTRUCT,
      id: "sg-rna-1",
      name: "sgRNA_eGFP",
      topology: "linear",
      moleculeType: "RNA",
      sequence: "GGGCACGGGCAGCUUGCCGGGUUUUAGAGCUAGAAAUAGCAAGUUAAAAUAAGGCUAGUCCG",
      features: [],
      primers: [],
    };
    const rnaBytes = writeSnapGene(rnaConstruct, { format: "rna" });
    expect(detectFormat(rnaBytes).format).toBe("snapgene-rna");
    const parsedRna = parseSnapGene(rnaBytes);
    expect(parsedRna.moleculeType).toBe("RNA");
    expect(parsedRna.sequence).toBe(rnaConstruct.sequence);

    const protConstruct: Construct = {
      ...PUC19_CONSTRUCT,
      id: "sg-prot-1",
      name: "eGFP_protein",
      topology: "linear",
      moleculeType: "protein",
      sequence: "MVSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICTTGKLPVPWPTLVTTLTYGVQCFSRYPDHMK",
      features: [],
      primers: [],
    };
    const protBytes = writeSnapGene(protConstruct, { format: "prot" });
    expect(detectFormat(protBytes).format).toBe("snapgene-prot");
    const parsedProt = parseSnapGene(protBytes);
    expect(parsedProt.moleculeType).toBe("protein");
    expect(parsedProt.sequence).toBe(protConstruct.sequence);

    // .ftrs custom common features (including a reverse-strand feature normalized back to 5'->3' sense)
    const ftrsBytes = writeSnapGeneFtrs([
      {
        name: "T7 promoter",
        type: "promoter",
        sequence: "TAATACGACTCACTATAGGG",
        strand: 1,
        color: "#F59E0B",
        notes: "Standard T7 promoter",
      },
      {
        name: "6xHis tag",
        type: "tag",
        sequence: "CATCATCATCATCATCAC",
        strand: -1,
        color: "#14B8A6",
      },
    ]);
    expect(detectFormat(ftrsBytes, "customCommonFeatures.ftrs").format).toBe("snapgene-ftrs");
    const ftrs = parseSnapGeneFtrs(ftrsBytes);
    expect(ftrs).toHaveLength(2);
    expect(ftrs[0].name).toBe("T7 promoter");
    expect(ftrs[0].sequence).toBe("TAATACGACTCACTATAGGG");
    expect(ftrs[1].name).toBe("6xHis tag");
    expect(ftrs[1].sequence).toBe("CATCATCATCATCATCAC"); // normalized 5'->3' sense!
  });
});

describe("GenBank / ApE codec", () => {
  it("roundtrips circular constructs, complement(join(...)) origin-wrapping segments, and Tk named ApE colors", () => {
    const apeSample = `LOCUS       pOriginWrap              200 bp    ds-DNA  circular SYN 01-JAN-2026
DEFINITION  Origin-wrapping test plasmid.
ACCESSION   TEST001
FEATURES             Location/Qualifiers
     CDS             complement(join(181..200,1..30))
                     /label="WrapGene"
                     /note="Spans the circular origin
                     across two lines"
                     /ApEinfo_fwdcolor="LightBlue"
                     /ApEinfo_revcolor="pink"
                     /transl_table=11
     promoter        40..75
                     /label="T7"
                     /ApEinfo_fwdcolor="#F59E0B"
ORIGIN
        1 atgcgtacgt acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt acgtacgtac
       61 gtacgtacgt acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt acgtacgtac
      121 gtacgtacgt acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt acgtacgtac
      181 gtacgtacgt acgtacgtac
//
`;
    expect(detectFormat(apeSample).format).toBe("ape");
    const parsed = parseGenBank(apeSample, "pOriginWrap.ape");
    expect(parsed.topology).toBe("circular");
    expect(parsed.sequence.length).toBe(200);
    expect(parsed.features).toHaveLength(2);

    const wrapFeat = parsed.features[0];
    expect(wrapFeat.name).toBe("WrapGene");
    expect(wrapFeat.strand).toBe(-1);
    expect(wrapFeat.segments).toEqual([
      { start: 180, end: 200 },
      { start: 0, end: 30 },
    ]);
    // Strand is -1 so ApEinfo_revcolor ("pink") resolves to #FFC0CB
    expect(wrapFeat.color).toBe("#FFC0CB");
    expect(resolveColor("LightBlue")).toBe("#ADD8E6");
    expect(wrapFeat.translationTable).toBe(11);
    expect(wrapFeat.notes).toContain("Spans the circular origin");

    // Roundtrip write -> read
    const written = writeGenBank(parsed, { apeColors: true });
    expect(written).toContain("complement(join(181..200,1..30))");
    expect(written).toContain('/ApEinfo_fwdcolor="#FFC0CB"');
    const reparsed = parseGenBank(written);
    expect(reparsed.sequence).toBe(parsed.sequence);
    expect(reparsed.features[0].segments).toEqual(wrapFeat.segments);
    expect(reparsed.features[0].strand).toBe(-1);
  });
});

describe("FASTA, EMBL, GFF3, .pstash.json, and FASTQ codecs", () => {
  it("reads and writes multi-record FASTA with auto-detected DNA, RNA, and protein alphabets", () => {
    const multiFasta = `>dna_seq pUC19 fragment
ATGCGTACGTACGTACGT
>rna_seq guide RNA
GGGCACGGGCAGCUUGCCGG
>prot_seq eGFP N-term
MVSKGEELFTGVVPILVELD
`;
    const list = parseFasta(multiFasta);
    expect(list).toHaveLength(3);
    expect(list[0].moleculeType).toBe("dsDNA");
    expect(list[1].moleculeType).toBe("RNA");
    expect(list[2].moleculeType).toBe("protein");

    const serialized = writeFasta(list, 10);
    const reParsed = parseFasta(serialized);
    expect(reParsed.map((c) => c.sequence)).toEqual(list.map((c) => c.sequence));
  });

  it("roundtrips EMBL flat files cleanly", () => {
    const emblText = writeEmbl(PUC19_CONSTRUCT);
    expect(detectFormat(emblText).format).toBe("embl");
    const parsed = parseEmbl(emblText);
    expect(parsed.sequence).toBe(PUC19_CONSTRUCT.sequence);
    expect(parsed.topology).toBe("circular");
    expect(parsed.features.length).toBe(PUC19_CONSTRUCT.features.length);
  });

  it("roundtrips GFF3 annotations with embedded ##FASTA", () => {
    const gffText = writeGff3(PUC19_CONSTRUCT, { includeFasta: true });
    expect(detectFormat(gffText).format).toBe("gff3");
    const { constructs } = parseGff3(gffText);
    expect(constructs).toHaveLength(1);
    expect(constructs[0].sequence).toBe(PUC19_CONSTRUCT.sequence);
    expect(constructs[0].topology).toBe("circular");
    expect(constructs[0].features.length).toBe(PUC19_CONSTRUCT.features.length);
  });

  it("validates and roundtrips .pstash.json", () => {
    const json = writePstash(PUC19_CONSTRUCT);
    expect(detectFormat(json).format).toBe("pstash");
    const parsed = parsePstash(json);
    expect(parsed.id).toBe(PUC19_CONSTRUCT.id);
    expect(parsed.sequence).toBe(PUC19_CONSTRUCT.sequence);
    expect(() => parsePstash('{"schemaVersion":"2.0.0"}')).toThrow(/schemaVersion/i);
  });

  it("parses and writes FASTQ with Phred+33 and legacy Illumina Phred+64 detection", () => {
    const fastq33 = `@read1 Plasmidsaurus ONT read
ACGTACGTAC
+
IIIIIIIIII
@read2
TTTTGGGGCC
+
!#$%&'()*+
`;
    expect(detectFormat(fastq33).format).toBe("fastq");
    const reads = parseFastq(fastq33);
    expect(reads).toHaveLength(2);
    expect(reads[0].qualities).toEqual(new Array(10).fill(40));
    expect(reads[1].qualities).toEqual([0, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    const rewritten = writeFastq(reads);
    expect(parseFastq(rewritten)[0].qualities).toEqual(reads[0].qualities);

    // Phred+64 auto-detection (ASCII 104 = 'h' -> Q40)
    const fastq64 = `@illumina_old\nACGTACGT\n+\nhhhhhhhh\n`;
    const reads64 = parseFastq(fastq64);
    expect(reads64[0].qualities).toEqual(new Array(8).fill(40));
  });
});

describe("Chromatogram trace binary parsers (.ab1, .scf v3, .ztr v1.2)", () => {
  const sampleSeq = "GATCGA";
  const sampleQuals = [42, 45, 38, 40, 44, 41];
  const samplePeaks = [2, 6, 10, 14, 18, 22];
  const sampleTraces = {
    G: [10, 50, 900, 40, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 40, 880, 40, 10, 10, 10, 10],
    A: [10, 10, 10, 10, 10, 50, 920, 40, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 40, 910, 30],
    T: [10, 10, 10, 10, 10, 10, 10, 10, 10, 45, 890, 35, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10],
    C: [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 40, 930, 35, 10, 10, 10, 10, 10, 10, 10, 10],
  };

  it("parses synthetic ABIF .ab1 binary buffers accurately", () => {
    const ab1 = buildSyntheticAb1({
      sequence: sampleSeq,
      qualities: sampleQuals,
      peakLocations: samplePeaks,
      traces: sampleTraces,
      sampleName: "pUC19_M13F",
    });
    expect(detectFormat(ab1, "unknown.bin").format).toBe("ab1");

    const trace = parseAb1(ab1, "pUC19_M13F.ab1");
    expect(trace.sampleName).toBe("pUC19_M13F");
    expect(trace.sequence).toBe(sampleSeq);
    expect(trace.qualities).toEqual(sampleQuals);
    expect(trace.peakLocations).toEqual(samplePeaks);
    expect(trace.channelOrder).toEqual(["G", "A", "T", "C"]);
    expect(trace.traces.G[2]).toBe(900);
    expect(trace.traces.A[6]).toBe(920);
    expect(trace.traces.T[10]).toBe(890);
    expect(trace.traces.C[14]).toBe(930);
    expect(trace.meanQuality).toBeGreaterThan(40);
  });

  it("parses Staden .scf v3 delta-delta decoded chromatograms", () => {
    const scf = buildSyntheticScfV3({
      sequence: sampleSeq,
      qualities: sampleQuals,
      peakLocations: samplePeaks,
      traces: sampleTraces,
      sampleName: "pET28a_T7F",
    });
    expect(detectFormat(scf).format).toBe("scf");
    const trace = parseScf(scf, "pET28a_T7F.scf");
    expect(trace.sampleName).toBe("pET28a_T7F");
    expect(trace.sequence).toBe(sampleSeq);
    expect(trace.qualities).toEqual(sampleQuals);
    expect(trace.peakLocations).toEqual(samplePeaks);
    expect(trace.traces.G).toEqual(sampleTraces.G);
    expect(trace.traces.A).toEqual(sampleTraces.A);
    expect(trace.traces.T).toEqual(sampleTraces.T);
    expect(trace.traces.C).toEqual(sampleTraces.C);
  });

  it("parses Staden .ztr v1.2 chunked traces (including zlib CNF4) via parseZtr & parseTrace", () => {
    const ztr = buildSyntheticZtr({
      sequence: sampleSeq,
      qualities: sampleQuals,
      peakLocations: samplePeaks,
      traces: sampleTraces,
      sampleName: "SnapGene_ZTR",
    });
    expect(detectFormat(ztr).format).toBe("ztr");
    const trace = parseZtr(ztr, "embedded.ztr");
    expect(trace.sampleName).toBe("SnapGene_ZTR");
    expect(trace.sequence).toBe(sampleSeq);
    expect(trace.qualities).toEqual(sampleQuals);
    expect(trace.peakLocations).toEqual(samplePeaks);
    expect(trace.traces.C).toEqual(sampleTraces.C);
    expect(parseTrace(ztr, "embedded.ztr").sequence).toBe(sampleSeq);
  });
});

describe("Legacy third-party formats, CSV tables, and Tier 3 detection", () => {
  it("parses DNA Strider / SerialCloner .xdna binary files", () => {
    const xdna = buildSyntheticXdna({
      sequence: "ATGCGATCGATCGATCGATCGATCGATCGATCGATCG",
      circular: true,
      comment: "SerialCloner test vector",
      features: [
        {
          name: "MyCDS",
          desc: "Synthetic ORF",
          type: "CDS",
          start1: 1,
          end1: 30,
          strand: 1,
          color: "#6366F1",
        },
      ],
    });
    expect(detectFormat(xdna, "noext").format).toBe("xdna");
    const parsed = parseXdna(xdna, "vector.xdna");
    expect(parsed.topology).toBe("circular");
    expect(parsed.sequence).toBe("ATGCGATCGATCGATCGATCGATCGATCGATCGATCG");
    expect(parsed.description).toBe("SerialCloner test vector");
    expect(parsed.features).toHaveLength(1);
    expect(parsed.features[0].name).toBe("MyCDS");
    expect(parsed.features[0].segments).toEqual([{ start: 0, end: 30 }]);
  });

  it("parses Vector NTI .ma4 text archives", () => {
    const ma4 = `LOCUS       Exported                  60 bp ds-DNA     circular SYN 01-JAN-2026
COMMENT     This file is created by Vector NTI
COMMENT     VNTNAME|pVNT_Test|
FEATURES             Location/Qualifiers
     CDS             1..45
                     /label="Reporter"
                     /vntifkey="4"
ORIGIN
        1 atgcgtacgt acgtacgtac gtacgtacgt acgtacgtac gtacgtacgt acgtacgtac
//
`;
    expect(detectFormat(ma4, "test.ma4").format).toBe("vector-nti");
    const parsed = parseVectorNti(ma4, "test.ma4");
    expect(parsed.name).toBe("pVNT_Test");
    expect(parsed.topology).toBe("circular");
    expect(parsed.features[0].color).toBe("#6366F1");
  });

  it("parses Geneious .geneious ZIP+XML archives", () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<geneiousDocument>
  <name>pGeneious_GFP</name>
  <description>Cloned in Geneious Prime</description>
  <isCircular>true</isCircular>
  <charSequence>ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC</charSequence>
  <sequenceAnnotations>
    <annotation>
      <name>eGFP_Nterm</name>
      <type>CDS</type>
      <intervals>
        <interval>
          <minimumIndex>1</minimumIndex>
          <maximumIndex>60</maximumIndex>
          <direction>leftToRight</direction>
        </interval>
      </intervals>
      <qualifiers>
        <qualifier><name>.color</name><value>#00CC66</value></qualifier>
      </qualifiers>
    </annotation>
    <annotation>
      <name>GFP_F</name>
      <type>primer_bind</type>
      <intervals>
        <interval>
          <minimumIndex>1</minimumIndex>
          <maximumIndex>18</maximumIndex>
          <direction>leftToRight</direction>
        </interval>
      </intervals>
      <qualifiers>
        <qualifier><name>5' extension</name><value>GAATTC</value></qualifier>
      </qualifiers>
    </annotation>
  </sequenceAnnotations>
</geneiousDocument>`;
    const zip = createZipArchive([{ path: "Plasmids/pGeneious_GFP.geneious", data: xml }]);
    expect(detectFormat(zip, "archive.bin").format).toBe("geneious");

    const constructs = parseGeneious(zip, "export.geneious");
    expect(constructs).toHaveLength(1);
    expect(constructs[0].name).toBe("pGeneious_GFP");
    expect(constructs[0].topology).toBe("circular");
    expect(constructs[0].features).toHaveLength(2);
    expect(constructs[0].features[0].color).toBe("#00CC66");
    expect(constructs[0].primers).toHaveLength(1);
    expect(constructs[0].primers[0].sequence).toBe("GAATTCATGGTGAGCAAGGGCGAG");
    expect(constructs[0].primers[0].tailLength).toBe(6);
  });

  it("parses SBOL2 XML, GCG, Clustal .aln, raw text, and CSV tables", () => {
    const sbol = `<?xml version="1.0" encoding="UTF-8"?>
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
         xmlns:sbol="http://sbols.org/v2#"
         xmlns:dcterms="http://purl.org/dc/terms/">
  <sbol:Sequence rdf:about="http://example.org/seq1">
    <sbol:displayId>seq1</sbol:displayId>
    <sbol:elements>ttgacagctagctcagtcctaggtataatgctagcATGGTGAGCAAGGGCGAG</sbol:elements>
  </sbol:Sequence>
  <sbol:ComponentDefinition rdf:about="http://example.org/part1">
    <sbol:displayId>J23100_eGFP</sbol:displayId>
    <dcterms:description>Constitutive promoter + eGFP</dcterms:description>
    <sbol:sequence rdf:resource="http://example.org/seq1"/>
    <sbol:sequenceAnnotation>
      <sbol:SequenceAnnotation>
        <sbol:displayId>J23100</sbol:displayId>
        <sbol:role rdf:resource="http://identifiers.org/so/SO:0000167"/>
        <sbol:Range>
          <sbol:start>1</sbol:start>
          <sbol:end>35</sbol:end>
          <sbol:orientation rdf:resource="http://sbols.org/v2#inline"/>
        </sbol:Range>
      </sbol:SequenceAnnotation>
    </sbol:sequenceAnnotation>
  </sbol:ComponentDefinition>
</rdf:RDF>`;
    expect(detectFormat(sbol).format).toBe("sbol");
    const sbolConstructs = parseSbol(sbol);
    expect(sbolConstructs).toHaveLength(1);
    expect(sbolConstructs[0].name).toBe("J23100_eGFP");
    expect(sbolConstructs[0].features[0].type).toBe("promoter");
    expect(sbolConstructs[0].features[0].segments).toEqual([{ start: 0, end: 35 }]);

    const gcg = `!!NA_SEQUENCE 1.0
Synthetic test GCG sequence
pGCG_Test  Length: 24  January 1, 2026  Check: 1234  ..
       1  ATGCGTACGT ACGTACGTAC GTAC
`;
    expect(detectFormat(gcg).format).toBe("gcg");
    expect(parseGcg(gcg).sequence).toBe("ATGCGTA" + "CGTACGTACGTACGTAC");

    const clustal = `CLUSTAL W (1.83) multiple sequence alignment

SeqA      ATGCGT-ACGT
SeqB      ATGCGTGACGT
          ****** ****
`;
    expect(detectFormat(clustal).format).toBe("clustal");
    const msa = parseClustal(clustal);
    expect(msa.alignment.sequences).toHaveLength(2);
    expect(msa.constructs[0].sequence).toBe("ATGCGTACGT");
    expect(msa.constructs[1].sequence).toBe("ATGCGTGACGT");

    expect(parseRawSequence("  atgc gtac 123\n").sequence).toBe("ATGCGTAC");

    // CSV oligo & feature table roundtrip
    const oligoCsv = writeOligoTable([
      { name: "M13-F, fwd", sequence: "GTAAAACGACGGCCAGT", tm: 58.2, notes: 'Quotes "test"' },
    ]);
    const parsedOligos = parseOligoTable(oligoCsv);
    expect(parsedOligos).toHaveLength(1);
    expect(parsedOligos[0].name).toBe("M13-F, fwd");
    expect(parsedOligos[0].notes).toBe('Quotes "test"');

    const featCsv = writeFeatureTable([
      { name: "Kozak", type: "RBS", sequence: "GCCACCATGG", color: "#EAB308", strand: 1 },
    ]);
    const parsedFeats = parseFeatureTable(featCsv);
    expect(parsedFeats).toHaveLength(1);
    expect(parsedFeats[0].name).toBe("Kozak");
    expect(parsedFeats[0].sequence).toBe("GCCACCATGG");
  });

  it("returns structured Tier 3 guided export hints for opaque proprietary binaries (.clc, .sbd, .cx5, .mv)", () => {
    const fakeBinary = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
    for (const [ext, expectedSoftware] of [
      [".clc", "QIAGEN CLC Workbench"],
      [".sbd", "DNASTAR Lasergene SeqBuilder"],
      [".cx5", "Clone Manager"],
      [".mv", "MacVector"],
    ]) {
      const info = detectFormat(fakeBinary, `plasmid${ext}`);
      expect(info.format).toBe("unsupported-proprietary");
      expect(info.tier).toBe(3);
      expect(info.software).toBe(expectedSoftware);
      expect(info.guidance).toContain("GenBank");
      expect(() => parseConstruct(fakeBinary, `plasmid${ext}`)).toThrow(
        UnsupportedProprietaryFormatError
      );
    }
  });

  it("dispatches cleanly across all writable formats via universal serializeConstruct / parseConstruct", () => {
    const formats = ["pstash", "dna", "genbank", "ape", "fasta", "embl", "gff3"] as const;
    for (const fmt of formats) {
      const serialized = serializeConstruct(PUC19_CONSTRUCT, fmt);
      const parsed = parseConstruct(serialized);
      expect(parsed.sequence).toBe(PUC19_CONSTRUCT.sequence);
    }
    expect(parseMultipleConstructs(writeFasta([PUC19_CONSTRUCT, PET28A_EGFP_CONSTRUCT]))).toHaveLength(2);
  });

  it("P0-PS-3: createBaseConstruct generates collision-free IDs with slug, content hash, and unique UUID suffix while preserving makeSlugId determinism", () => {
    const c1 = createBaseConstruct({
      name: "pUC19",
      sequence: "ATGCGTACGTACGT",
      topology: "circular",
    });
    const c2 = createBaseConstruct({
      name: "pUC19",
      sequence: "ATGCGTACGTACGT",
      topology: "circular",
    });
    const cDiffSeq = createBaseConstruct({
      name: "pUC19",
      sequence: "GGGGCCCCAAAATTTT",
      topology: "circular",
    });
    const cDiffTopo = createBaseConstruct({
      name: "pUC19",
      sequence: "ATGCGTACGTACGT",
      topology: "linear",
    });

    const expectedHash = computeConstructContentHash("pUC19", "ATGCGTACGTACGT", "circular");
    expect(expectedHash).toMatch(/^[0-9a-f]{8}$/);
    expect(c1.id).toMatch(new RegExp(`^construct-puc19-${expectedHash}-[0-9a-f]{8}$`));
    expect(c2.id).toMatch(new RegExp(`^construct-puc19-${expectedHash}-[0-9a-f]{8}$`));
    expect(c1.id).not.toBe(c2.id);

    const hashDiffSeq = computeConstructContentHash("pUC19", "GGGGCCCCAAAATTTT", "circular");
    const hashDiffTopo = computeConstructContentHash("pUC19", "ATGCGTACGTACGT", "linear");
    expect(hashDiffSeq).not.toBe(expectedHash);
    expect(hashDiffTopo).not.toBe(expectedHash);
    expect(cDiffSeq.id).toContain(`-${hashDiffSeq}-`);
    expect(cDiffTopo.id).toContain(`-${hashDiffTopo}-`);

    // Explicit params.id is preserved verbatim
    const explicit = createBaseConstruct({
      id: "custom-construct-id",
      name: "pUC19",
      sequence: "ATGCGTACGTACGT",
    });
    expect(explicit.id).toBe("custom-construct-id");

    // makeSlugId remains deterministic for feature/primer slugs
    expect(makeSlugId("feat", "AmpR Promoter", 0)).toBe("feat-ampr-promoter-0");
    expect(makeSlugId("feat", "AmpR Promoter", 0)).toBe(makeSlugId("feat", "AmpR Promoter", 0));
  });
});
