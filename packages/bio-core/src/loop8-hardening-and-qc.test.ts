import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  STARTER_PLASMIDS,
  type Ab1TraceData,
  type Construct,
  analyzeChromatogramQc,
  analyzeHairpin,
  analyzeHeteroDimer,
  analyzeSelfDimer,
  calculateTm,
  createBaseConstruct,
  designLampPrimers,
  designQpcrAssays,
  exportCircularMapSvg,
  exportGelSvg,
  exportLinearMapSvg,
  parseAb1,
  parseScf,
  parseSnapGene,
  parseZtr,
  simulateAgaroseGel,
  simulateDigest,
  writeSnapGene,
} from "./index";

function encodeU16BE(vals: readonly number[]): Uint8Array {
  const out = new Uint8Array(vals.length * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < vals.length; i++) dv.setUint16(i * 2, vals[i], false);
  return out;
}

function encodeI16BE(vals: readonly number[]): Uint8Array {
  const out = new Uint8Array(vals.length * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < vals.length; i++) dv.setInt16(i * 2, vals[i], false);
  return out;
}

function buildAb1Buffer(entries: Array<{
  tag: string;
  num: number;
  elemType: number;
  elemSize: number;
  numElems: number;
  data: Uint8Array;
}>): Uint8Array {
  const dirOffset = 128;
  const dirBytes = entries.length * 28;
  let dataCursor = dirOffset + dirBytes;
  const chunks: Uint8Array[] = [];

  const header = new Uint8Array(128);
  header.set([0x41, 0x42, 0x49, 0x46], 0); // "ABIF"
  const hdv = new DataView(header.buffer);
  hdv.setInt16(4, 101, false);
  // Root directory entry at offset 6
  header.set([0x74, 0x64, 0x69, 0x72], 6); // "tdir"
  hdv.setInt32(10, 1, false);
  hdv.setInt16(14, 1023, false);
  hdv.setInt16(16, 28, false);
  hdv.setInt32(18, entries.length, false);
  hdv.setInt32(22, dirBytes, false);
  hdv.setInt32(26, dirOffset, false);

  const dirBuf = new Uint8Array(dirBytes);
  const ddv = new DataView(dirBuf.buffer);
  entries.forEach((e, idx) => {
    const off = idx * 28;
    for (let c = 0; c < 4; c++) dirBuf[off + c] = e.tag.charCodeAt(c);
    ddv.setInt32(off + 4, e.num, false);
    ddv.setInt16(off + 8, e.elemType, false);
    ddv.setInt16(off + 10, e.elemSize, false);
    ddv.setInt32(off + 12, e.numElems, false);
    ddv.setInt32(off + 16, e.data.byteLength, false);
    if (e.data.byteLength <= 4) {
      dirBuf.set(e.data, off + 20);
    } else {
      ddv.setInt32(off + 20, dataCursor, false);
      chunks.push(e.data);
      dataCursor += e.data.byteLength;
    }
  });

  const total = new Uint8Array(dataCursor);
  total.set(header, 0);
  total.set(dirBuf, dirOffset);
  let pos = dirOffset + dirBytes;
  for (const c of chunks) {
    total.set(c, pos);
    pos += c.byteLength;
  }
  return total;
}

function makeSnapGenePacket(packetType: number, payload: Uint8Array): Uint8Array {
  const pkt = new Uint8Array(5 + payload.byteLength);
  pkt[0] = packetType;
  new DataView(pkt.buffer).setUint32(1, payload.byteLength, false);
  pkt.set(payload, 5);
  return pkt;
}

function makeSnapGeneCookie(): Uint8Array {
  const cookie = new Uint8Array(19);
  cookie[0] = 0x09;
  const dv = new DataView(cookie.buffer);
  dv.setUint32(1, 14, false);
  const magic = "SnapGene";
  for (let i = 0; i < magic.length; i++) cookie[5 + i] = magic.charCodeAt(i);
  dv.setUint16(13, 1, false); // DNA
  dv.setUint16(15, 6, false);
  dv.setUint16(17, 6, false);
  return cookie;
}

describe("Loop 8 @pstash/bio-core Security, Biophysics & Chromatogram QC Regressions", () => {
  describe("P0-PS2-3: SnapGene .dna prototype safety, origin-wrapping <BindingSite>, and packet/decompression caps", () => {
    it("parses <Q name='toString|constructor|valueOf|__proto__'> without Object.prototype crash", () => {
      const baseBytes = writeSnapGene(createBaseConstruct({
        name: "ProtoSafe",
        sequence: "ATGC".repeat(25),
        topology: "circular",
      }));
      const featuresXml = new TextEncoder().encode(
        `<Features>
          <Feature name="TestCDS" type="CDS" directionality="1">
            <Segment range="1-60" color="#3b82f6" />
            <Q name="toString"><V text="safe_tostring" /></Q>
            <Q name="constructor"><V text="safe_ctor" /></Q>
            <Q name="valueOf"><V text="safe_val" /></Q>
            <Q name="__proto__"><V text="ignored_underscore" /></Q>
            <Q name="note"><V text="legit_note" /></Q>
          </Feature>
        </Features>`,
      );
      const custom = new Uint8Array(baseBytes.byteLength + 5 + featuresXml.byteLength);
      custom.set(baseBytes, 0);
      custom.set(makeSnapGenePacket(0x0a, featuresXml), baseBytes.byteLength);

      const parsed = parseSnapGene(custom, "ProtoSafe.dna");
      expect(parsed.features).toHaveLength(1);
      expect(parsed.features[0].notes).toBe("legit_note");
      expect(parsed.features[0].qualifiers?.toString).toEqual(["safe_tostring"]);
      expect(parsed.features[0].qualifiers?.constructor).toEqual(["safe_ctor"]);
    });

    it("merges split origin-wrapping <BindingSite> pairs in both [tail, head] and [head, tail] orders with combined annealedBases", () => {
      const seq = "ACGTACGTAC".repeat(10); // 100 bp circular
      const baseBytes = writeSnapGene(createBaseConstruct({
        name: "WrapPrimers",
        sequence: seq,
        topology: "circular",
      }));
      const primersXml = new TextEncoder().encode(
        `<Primers>
          <HybridizationParams minContinuousMatchLen="15" minMeltingTemperature="50" />
          <Primer name="WrapDesc" sequence="ACGTACGTACACGTACGTAC">
            <BindingSite location="90-99" boundStrand="0" annealedBases="ACGTACGTAC" meltingTemperature="58.5" />
            <BindingSite location="0-9" boundStrand="0" annealedBases="ACGTACGTAC" meltingTemperature="60.2" />
          </Primer>
          <Primer name="WrapAsc" sequence="ACGTACGTACACGTACGTAC">
            <BindingSite location="0-9" boundStrand="0" annealedBases="ACGTACGTAC" meltingTemperature="59.0" />
            <BindingSite location="90-99" boundStrand="0" annealedBases="ACGTACGTAC" meltingTemperature="61.0" />
          </Primer>
        </Primers>`,
      );
      const buf = new Uint8Array(baseBytes.byteLength + 5 + primersXml.byteLength);
      buf.set(baseBytes, 0);
      buf.set(makeSnapGenePacket(0x05, primersXml), baseBytes.byteLength);

      const parsed = parseSnapGene(buf, "WrapPrimers.dna");
      expect(parsed.primers).toHaveLength(2);
      const desc = parsed.primers.find((p) => p.name === "WrapDesc")!;
      const asc = parsed.primers.find((p) => p.name === "WrapAsc")!;
      expect(desc).toMatchObject({ start: 90, end: 10, strand: 1, tm: 60.2 });
      expect(desc.tailLength).toBeUndefined();
      expect(asc).toMatchObject({ start: 90, end: 10, strand: 1, tm: 61.0 });
      expect(asc.tailLength).toBeUndefined();
    });

    it("refuses packet-flood (>10,000 packets) and cumulative multi-0x01 decompression bombs", () => {
      const cookie = makeSnapGeneCookie();
      const dnaPkt = makeSnapGenePacket(0x00, new Uint8Array([0x03, 0x41, 0x43, 0x47, 0x54]));
      const emptyUnknown = makeSnapGenePacket(0x7f, new Uint8Array(0));
      const floodCount = 10_005;
      const floodBuf = new Uint8Array(cookie.length + dnaPkt.length + floodCount * emptyUnknown.length);
      let pos = 0;
      floodBuf.set(cookie, pos);
      pos += cookie.length;
      floodBuf.set(dnaPkt, pos);
      pos += dnaPkt.length;
      for (let i = 0; i < floodCount; i++) {
        floodBuf.set(emptyUnknown, pos);
        pos += emptyUnknown.length;
      }
      expect(() => parseSnapGene(floodBuf, "flood.dna")).toThrow(/maximum packet count/i);

      // Cumulative 0x01 zlib bomb: 5 x 30 MiB = 150 MiB > 128 MiB budget
      const thirtyMiB = Buffer.alloc(30 * 1024 * 1024, 0x41);
      thirtyMiB[0] = 0x03;
      const compressed = new Uint8Array(zlib.deflateSync(thirtyMiB, { level: 1 }));
      const pkt01 = makeSnapGenePacket(0x01, compressed);
      const bombBuf = new Uint8Array(cookie.length + pkt01.length * 5);
      bombBuf.set(cookie, 0);
      for (let k = 0; k < 5; k++) {
        bombBuf.set(pkt01, cookie.length + k * pkt01.length);
      }
      expect(() => parseSnapGene(bombBuf, "bomb.dna")).toThrow(/maximum|exceed/i);
    });
  });

  describe("P1-PS2-1: AB1 / SCF / ZTR trace parser invariants", () => {
    it("preserves peakLocations when PBAS1 has leading/embedded spaces and rejects duplicate FWO_1", () => {
      const traceSamples = new Array<number>(60).fill(10);
      const encText = (s: string) => Uint8Array.from(s.split("").map((c) => c.charCodeAt(0)));

      const ab1LeadingSpace = buildAb1Buffer([
        { tag: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: encText("GATC") },
        { tag: "PBAS", num: 1, elemType: 2, elemSize: 1, numElems: 5, data: encText(" ACGT") },
        { tag: "PCON", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: new Uint8Array([40, 42, 44, 46]) },
        { tag: "PLOC", num: 2, elemType: 4, elemSize: 2, numElems: 4, data: encodeU16BE([10, 20, 30, 40]) },
        { tag: "DATA", num: 9, elemType: 4, elemSize: 2, numElems: 60, data: encodeI16BE(traceSamples) },
        { tag: "DATA", num: 10, elemType: 4, elemSize: 2, numElems: 60, data: encodeI16BE(traceSamples) },
        { tag: "DATA", num: 11, elemType: 4, elemSize: 2, numElems: 60, data: encodeI16BE(traceSamples) },
        { tag: "DATA", num: 12, elemType: 4, elemSize: 2, numElems: 60, data: encodeI16BE(traceSamples) },
      ]);

      const parsed = parseAb1(ab1LeadingSpace, "leading_space.ab1");
      expect(parsed.sequence).toBe("ACGT");
      expect(parsed.peakLocations).toEqual([10, 20, 30, 40]);
      expect(parsed.qualities).toEqual([40, 42, 44, 46]);

      const dupFwo = buildAb1Buffer([
        { tag: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: encText("GATG") },
        { tag: "PBAS", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: encText("ACGT") },
      ]);
      expect(() => parseAb1(dupFwo, "dup_fwo.ab1")).toThrow(/FWO_1/i);
    });

    it("strips embedded NUL bytes and clamps out-of-bounds peakLocations in SCF v3, and rejects ZTR DELTA level > 3", () => {
      const numSamples = 10;
      const numBases = 4;
      const samplesOffset = 128;
      const sampleBytes = numSamples * 4 * 2;
      const basesOffset = samplesOffset + sampleBytes;
      const baseBytes = numBases * 9;
      const scf = new Uint8Array(basesOffset + baseBytes);
      scf.set([0x2e, 0x73, 0x63, 0x66], 0); // ".scf"
      const dv = new DataView(scf.buffer);
      dv.setUint32(4, numSamples, false);
      dv.setUint32(8, samplesOffset, false);
      dv.setUint32(12, numBases, false);
      dv.setUint32(24, basesOffset, false);
      scf.set([0x33, 0x2e, 0x30, 0x30], 36); // "3.00"
      dv.setUint32(40, 2, false);

      // Peaks: [999999, 2, 5, 8]
      dv.setUint32(basesOffset + 0, 999999, false);
      dv.setUint32(basesOffset + 4, 2, false);
      dv.setUint32(basesOffset + 8, 5, false);
      dv.setUint32(basesOffset + 12, 8, false);
      // Probs A,C,G,T (4 x 4 bytes = 16 bytes)
      for (let i = 0; i < 16; i++) scf[basesOffset + 16 + i] = 35;
      // Bases: 'A', 'C', '\0', 'T'
      scf.set([65, 67, 0, 84], basesOffset + 32);

      const parsedScf = parseScf(scf, "nul_oob.scf");
      expect(parsedScf.sequence).toBe("ACT");
      expect(parsedScf.peakLocations).toEqual([9, 2, 8]);
      expect(parsedScf.qualities).toHaveLength(3);

      // ZTR with DELTA1 level = 200 -> must reject
      const ztrMagic = [0xae, 0x5a, 0x54, 0x52, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2];
      const chunkPayload = new Uint8Array([64, 200, 0, 65, 67, 71, 84]);
      const ztr = new Uint8Array(10 + 12 + chunkPayload.length);
      ztr.set(ztrMagic, 0);
      ztr.set([0x42, 0x41, 0x53, 0x45], 10); // "BASE"
      const zdv = new DataView(ztr.buffer);
      zdv.setUint32(14, 0, false); // metaLen = 0
      zdv.setUint32(18, chunkPayload.length, false);
      ztr.set(chunkPayload, 22);
      expect(() => parseZtr(ztr, "dos.ztr")).toThrow(/DELTA1 level/i);
    });
  });

  describe("P1-PS2-2 & P2-PS2-1: Thermodynamics NaN/Inf guards, IUPAC folding, and circular qPCR/LAMP", () => {
    it("rejects NaN, Infinity, and non-physical salt/concentration ThermoParams across calculateTm and folding", () => {
      const primer = "ATGGTGAGCAAGGGCGAGGA";
      expect(() => calculateTm(primer, { monovalentMm: Number.NaN })).toThrow(RangeError);
      expect(() => calculateTm(primer, { mg2Mm: -1 })).toThrow(RangeError);
      expect(() => calculateTm(primer, { primerConcentrationNm: Number.NaN })).toThrow(RangeError);
      expect(() => calculateTm(primer, { primerConcentrationNm: Number.POSITIVE_INFINITY })).toThrow(RangeError);
      expect(() => calculateTm(primer, { primerConcentrationNm: 0 })).toThrow(RangeError);
      expect(() => analyzeHairpin("GGCCGGTTTTCCGGCC", { monovalentMm: Number.NaN })).toThrow(RangeError);
      expect(() => analyzeSelfDimer("GGCCGGCC", { temperatureC: Number.NaN })).toThrow(RangeError);
      expect(() => analyzeHairpin("ACGT".repeat(300))).toThrow(RangeError);
    });

    it("detects strong worst-case hairpins and dimers on IUPAC degenerate primers", () => {
      const degenHairpin = analyzeHairpin("GGSSGGTTTTCCSSCC");
      expect(degenHairpin.stemLength).toBeGreaterThanOrEqual(6);
      expect(degenHairpin.deltaG).toBeLessThan(-5.0);
      expect(degenHairpin.severity).toBe("critical");

      const degenSelfDimer = analyzeSelfDimer("SSSSSSSS");
      expect(degenSelfDimer.stemLength).toBeGreaterThanOrEqual(7);
      expect(degenSelfDimer.involves3PrimeEnd).toBe(true);
      expect(degenSelfDimer.deltaG).toBeLessThan(-9.0);
      expect(degenSelfDimer.severity).toBe("critical");

      const degenHetero = analyzeHeteroDimer("RRRRRRRR", "YYYYYYYY");
      expect(degenHetero.stemLength).toBeGreaterThanOrEqual(7);
      expect(degenHetero.involves3PrimeEnd).toBe(true);
      expect(degenHetero.deltaG).toBeLessThan(-7.5);
    });

    it("designs qPCR/TaqMan assays and 6-primer LAMP sets across circular plasmid origin-wrapping windows", () => {
      const puc19 = STARTER_PLASMIDS[0];
      expect(puc19.topology).toBe("circular");
      const len = puc19.sequence.length;

      const qpcrWrap = designQpcrAssays(puc19, {
        targetStart: len - 90,
        targetEnd: 90,
        minAmpliconBp: 75,
        maxAmpliconBp: 140,
      });
      expect(qpcrWrap.length).toBeGreaterThan(0);
      for (const assay of qpcrWrap) {
        expect(assay.ampliconLength).toBeGreaterThanOrEqual(75);
        expect(assay.ampliconLength).toBeLessThanOrEqual(140);
        expect(assay.forward.start).toBeGreaterThanOrEqual(0);
        expect(assay.forward.start).toBeLessThan(len);
        expect(assay.reverse.end).toBeGreaterThan(0);
        expect(assay.reverse.end).toBeLessThanOrEqual(len);
      }

      const lampWrap = designLampPrimers(puc19, {
        targetStart: len - 140,
        targetEnd: 140,
      });
      expect(lampWrap.length).toBeGreaterThan(0);
      expect(lampWrap[0].ampliconLength).toBeGreaterThanOrEqual(180);
      expect(lampWrap[0].fipSequence.length).toBeGreaterThan(30);
      expect(lampWrap[0].bipSequence.length).toBeGreaterThan(30);
    });
  });

  describe("P1-PS2-3 / P0-XS-4: osi-core-clean SVG exports (zero <filter>, zero user-select: none)", () => {
    it("exports circular, linear, and dark/light agarose gel SVGs free of <filter> and user-select", () => {
      const puc19 = STARTER_PLASMIDS[0];
      const circ = exportCircularMapSvg(puc19, { theme: "light" });
      const lin = exportLinearMapSvg(puc19, { theme: "dark" });
      const fragments = simulateDigest(puc19, ["EcoRI", "HindIII"]);
      const gel = simulateAgaroseGel([
        { id: "lane-1", kind: "digest", label: "EcoRI + HindIII", fragments },
      ]);
      const gelDark = exportGelSvg(gel, { theme: "dark" });
      const gelLight = exportGelSvg(gel, { theme: "light" });

      for (const svg of [circ, lin, gelDark, gelLight]) {
        expect(svg).not.toMatch(/<filter\b/i);
        expect(svg).not.toMatch(/filter="url\(/i);
        expect(svg).not.toContain("user-select");
      }
    });
  });

  describe("Loop 8 Feature: analyzeChromatogramQc (SNR, Mott HQ trimming, Q20/Q30, and secondary-peak mixed-base IUPAC QC)", () => {
    function makeSyntheticTrace(opts: {
      seq: string;
      qualities?: number[];
      baselineNoise?: number;
      signalHeight?: number;
      lowSnrHeadBases?: number;
      lowSnrTailBases?: number;
      mixedSites?: Array<{ pos: number; secBase: "A" | "C" | "G" | "T"; ratio: number }>;
    }): Ab1TraceData {
      const n = opts.seq.length;
      const traceLen = n * 10 + 10;
      const baseNoise = opts.baselineNoise ?? 8;
      const sig = opts.signalHeight ?? 900;
      const traces = {
        A: new Array<number>(traceLen).fill(baseNoise),
        C: new Array<number>(traceLen).fill(baseNoise),
        G: new Array<number>(traceLen).fill(baseNoise),
        T: new Array<number>(traceLen).fill(baseNoise),
      };
      const peakLocations: number[] = [];
      for (let i = 0; i < n; i++) {
        const p = i * 10 + 5;
        peakLocations.push(p);
        const ch = opts.seq[i] as "A" | "C" | "G" | "T";
        const inNoisyHead = i < (opts.lowSnrHeadBases ?? 0);
        const inNoisyTail = i >= n - (opts.lowSnrTailBases ?? 0);
        if (inNoisyHead || inNoisyTail) {
          traces.A[p] = baseNoise * 1.4;
          traces.C[p] = baseNoise * 1.3;
          traces.G[p] = baseNoise * 1.35;
          traces.T[p] = baseNoise * 1.25;
          traces[ch][p] = baseNoise * 1.6;
        } else {
          traces[ch][p] = sig;
        }
      }
      for (const m of opts.mixedSites ?? []) {
        const p = peakLocations[m.pos];
        const primaryCh = opts.seq[m.pos] as "A" | "C" | "G" | "T";
        traces[m.secBase][p] = Math.round(traces[primaryCh][p] * m.ratio);
      }
      return {
        fileName: "clone_check.ab1",
        sampleName: "Clone_A1",
        sequence: opts.seq,
        qualities: opts.qualities ?? new Array<number>(n).fill(45),
        peakLocations,
        traces,
        channelOrder: ["G", "A", "T", "C"],
        trimStart: 0,
        trimEnd: n,
        meanQuality: 45,
      };
    }

    it("passes clean high-SNR Sanger traces with full Q30 HQ window and 0 mixed bases", () => {
      const seq = "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTACGGCAAGCTGACCCTGAAGTTCATCTGCACC";
      const trace = makeSyntheticTrace({ seq });
      const qc = analyzeChromatogramQc(trace);

      expect(qc.qcStatus).toBe("pass");
      expect(qc.flags).toEqual([]);
      expect(qc.hqStart).toBe(0);
      expect(qc.hqEnd).toBe(seq.length);
      expect(qc.trimmedLength).toBe(seq.length);
      expect(qc.hqFraction).toBe(1);
      expect(qc.q30Fraction).toBe(1);
      expect(qc.snr.available).toBe(true);
      expect(qc.snr.medianSnr).toBeGreaterThan(50);
      expect(qc.mixedBases.hqCount).toBe(0);
      expect(qc.iupacSequence).toBe(seq);
    });

    it("trims low-SNR 5' dye-blob and 3' decay tails even when native PCON qualities are missing or inflated", () => {
      const core = "GCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTA";
      const fullSeq = `${"ACGT".repeat(4)}${core}${"TGCA".repeat(6)}`; // 16 head + 108 core + 24 tail = 148 bp
      // Case 1: Quality-less AB1 (all-zero PCON) -> SNR-estimated Phred trims noisy 5' and 3' tails!
      const unscored = makeSyntheticTrace({
        seq: fullSeq,
        qualities: new Array<number>(fullSeq.length).fill(0),
        lowSnrHeadBases: 16,
        lowSnrTailBases: 24,
      });
      const qcUnscored = analyzeChromatogramQc(unscored);
      expect(qcUnscored.qualitySource).toBe("snr_estimated");
      expect(qcUnscored.hqStart).toBe(16);
      expect(qcUnscored.hqEnd).toBe(16 + core.length);
      expect(qcUnscored.trimmedSequence).toBe(core);

      // Case 2: Inflated native PCON=35 on collapsing low-SNR 5'/3' ends -> native_phred_snr_guarded trims ends!
      const inflated = makeSyntheticTrace({
        seq: fullSeq,
        qualities: new Array<number>(fullSeq.length).fill(35),
        lowSnrHeadBases: 16,
        lowSnrTailBases: 24,
      });
      const qcGuarded = analyzeChromatogramQc(inflated);
      expect(qcGuarded.qualitySource).toBe("native_phred_snr_guarded");
      expect(qcGuarded.hqStart).toBe(16);
      expect(qcGuarded.hqEnd).toBe(16 + core.length);
      expect(qcGuarded.snr.lowSnrBaseCount).toBe(40);
    });

    it("classifies clean heterozygous double peaks into IUPAC consensus codes while warning on mixed template", () => {
      const seq = "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTAC";
      // Position 20 is 'G'; add secondary 'A' peak at 0.55 ratio -> IUPAC 'R'
      // Position 50 is 'C'; add secondary 'T' peak at 0.48 ratio -> IUPAC 'Y'
      const trace = makeSyntheticTrace({
        seq,
        mixedSites: [
          { pos: 20, secBase: "A", ratio: 0.55 },
          { pos: 50, secBase: "T", ratio: 0.48 },
        ],
      });
      const qc = analyzeChromatogramQc(trace);
      expect(qc.qcStatus).toBe("warn");
      expect(qc.flags).toContain("MIXED_BASE_PEAKS_DETECTED");
      expect(qc.mixedBases.hqCount).toBe(2);
      expect(qc.mixedBases.calls[0].classification).toBe("heterozygous_candidate");
      expect(qc.iupacSequence[20]).toBe("R");
      expect(qc.iupacSequence[50]).toBe("Y");
      expect(qc.trimmedIupacSequence[20]).toBe("R");
    });
  });
});
