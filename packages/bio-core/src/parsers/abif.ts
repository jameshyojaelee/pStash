/**
 * Full binary chromatogram trace parsers:
 * - Applied Biosystems ABIF (.ab1, .abi, .fsa)
 * - Staden Standard Chromatogram Format (.scf v2 & v3 delta-delta)
 * - Staden ZTR v1.2 (.ztr chunked trace decoder with RLE, Zlib, delta, follow filters)
 */

import type { Ab1TraceData, BaseChannel } from "../types/alignment";
import {
  computeMottTrim,
  decodeLatin1,
  toText,
  toUint8Array,
} from "./utils";
import { gunzip, inflateZlib, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_TOTAL_BYTES } from "./zip";

const VALID_CHANNELS = new Set<BaseChannel>(["A", "C", "G", "T"]);
const MAX_TRACE_ALLOC_BYTES = MAX_ZIP_ENTRY_BYTES; // 128 MiB per trace chunk/section
const MAX_TRACE_TOTAL_BYTES = MAX_ZIP_TOTAL_BYTES; // 256 MiB cumulative per trace file

function toBaseChannel(ch: string, fallback: BaseChannel): BaseChannel {
  const upper = ch.toUpperCase() as BaseChannel;
  return VALID_CHANNELS.has(upper) ? upper : fallback;
}

// ============================================================================
// Applied Biosystems ABIF (.ab1 / .abi / .fsa)
// ============================================================================

interface AbifDirEntry {
  tagName: string;
  tagNum: number;
  elemType: number;
  elemSize: number;
  numElems: number;
  dataSize: number;
  dataOffset: number;
  inlineOffset: number; // byte offset in file where the 4-byte dataOffset field sits
}

function getAbifEntryBytes(
  bytes: Uint8Array,
  entry: AbifDirEntry
): Uint8Array {
  if (entry.dataSize <= 4) {
    if (entry.inlineOffset + entry.dataSize > bytes.length) {
      throw new Error(
        `Truncated ABIF file: inline entry "${entry.tagName}${entry.tagNum}" extends past end of file`
      );
    }
    return bytes.subarray(entry.inlineOffset, entry.inlineOffset + entry.dataSize);
  }
  if (entry.dataSize > MAX_TRACE_ALLOC_BYTES) {
    throw new Error(
      `ABIF entry "${entry.tagName}${entry.tagNum}" exceeds maximum allowed size (${entry.dataSize} > ${MAX_TRACE_ALLOC_BYTES} bytes)`
    );
  }
  if (
    entry.dataOffset > bytes.length ||
    entry.dataSize > bytes.length - entry.dataOffset
  ) {
    throw new Error(
      `Truncated ABIF file: entry "${entry.tagName}${entry.tagNum}" (offset ${entry.dataOffset}, size ${entry.dataSize}) extends past end of file (${bytes.length} bytes)`
    );
  }
  return bytes.subarray(entry.dataOffset, entry.dataOffset + entry.dataSize);
}

function readInt16ArrayBE(slice: Uint8Array): number[] {
  const count = Math.floor(slice.length / 2);
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt16(i * 2, false);
  }
  return out;
}

function readUint16ArrayBE(slice: Uint8Array): number[] {
  const count = Math.floor(slice.length / 2);
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getUint16(i * 2, false);
  }
  return out;
}

function readInt32ArrayBE(slice: Uint8Array): number[] {
  const count = Math.floor(slice.length / 4);
  const view = new DataView(slice.buffer, slice.byteOffset, slice.byteLength);
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    out[i] = view.getInt32(i * 4, false);
  }
  return out;
}

function readUint8Array(slice: Uint8Array): number[] {
  const out = new Array<number>(slice.length);
  for (let i = 0; i < slice.length; i++) {
    out[i] = slice[i];
  }
  return out;
}

function readPascalOrCString(slice: Uint8Array, elemType: number): string {
  if (slice.length === 0) return "";
  if (elemType === 18) {
    // pString: 1-byte length prefix
    const len = Math.min(slice[0], slice.length - 1);
    const sub = slice.subarray(1, 1 + len);
    const nulIdx = sub.indexOf(0);
    return toText(nulIdx === -1 ? sub : sub.subarray(0, nulIdx)).trim();
  }
  // cString / char array: truncate at first embedded NUL byte
  const nulIdx = slice.indexOf(0);
  const end = nulIdx === -1 ? slice.length : nulIdx;
  return toText(slice.subarray(0, end)).trim();
}

function isNonEmptyAbifEntry(
  bytes: Uint8Array,
  entry: AbifDirEntry | undefined
): entry is AbifDirEntry {
  if (!entry || entry.numElems === 0 || entry.dataSize === 0) return false;
  const raw = getAbifEntryBytes(bytes, entry);
  // Require at least one ASCII base letter (rejects NUL-only and whitespace-only PBAS1)
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i];
    if ((b >= 65 && b <= 90) || (b >= 97 && b <= 122)) return true;
  }
  return false;
}

/**
 * Parse an Applied Biosystems ABIF (`.ab1`, `.abi`, `.fsa`) binary buffer.
 */
export function parseAb1(
  input: Uint8Array | ArrayBuffer,
  fileName = "trace.ab1"
): Ab1TraceData {
  const bytes = toUint8Array(input);
  if (bytes.length < 34) {
    throw new Error("Invalid ABIF file: buffer shorter than 34 bytes");
  }
  if (decodeLatin1(bytes, 0, 4) !== "ABIF") {
    throw new Error('Invalid ABIF file: missing "ABIF" magic signature');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Root directory entry sits at bytes 6..33 (28 bytes)
  const numDirEntries = view.getUint32(18, false);
  const dirOffset = view.getUint32(26, false);

  if (
    dirOffset > bytes.length ||
    numDirEntries > Math.floor((bytes.length - dirOffset) / 28)
  ) {
    throw new Error("Invalid ABIF file: directory extends past end of file");
  }

  const entries = new Map<string, AbifDirEntry>();
  for (let i = 0; i < numDirEntries; i++) {
    const off = dirOffset + i * 28;
    const tagName = decodeLatin1(bytes, off, off + 4);
    const tagNum = view.getUint32(off + 4, false);
    const elemType = view.getUint16(off + 8, false);
    const elemSize = view.getUint16(off + 10, false);
    const numElems = view.getUint32(off + 12, false);
    const dataSize = view.getUint32(off + 16, false);
    const dataOffset = view.getUint32(off + 20, false);
    entries.set(`${tagName}${tagNum}`, {
      tagName,
      tagNum,
      elemType,
      elemSize,
      numElems,
      dataSize,
      dataOffset,
      inlineOffset: off + 20,
    });
  }

  // Channel order: FWO_1 (typically "GATC")
  let channelOrder: [BaseChannel, BaseChannel, BaseChannel, BaseChannel] = [
    "G",
    "A",
    "T",
    "C",
  ];
  const fwoEntry = entries.get("FWO_1");
  if (fwoEntry) {
    const fwoStr = decodeLatin1(getAbifEntryBytes(bytes, fwoEntry)).toUpperCase();
    if (fwoStr.length >= 4) {
      const fwoUpper = fwoStr.slice(0, 4).toUpperCase().split("");
      const validBases = fwoUpper.every(
        (c): c is BaseChannel => c === "A" || c === "C" || c === "G" || c === "T",
      );
      if (!validBases || new Set(fwoUpper).size !== 4) {
        throw new Error(
          `Invalid ABIF FWO_1 filter wheel order "${fwoStr.slice(0, 4)}": expected 4 distinct A/C/G/T channels`,
        );
      }
      channelOrder = [fwoUpper[0], fwoUpper[1], fwoUpper[2], fwoUpper[3]];
    } else if (fwoStr.trim().length > 0) {
      throw new Error(
        `Invalid ABIF FWO_1 filter wheel order "${fwoStr}": expected 4 A/C/G/T channels`,
      );
    }
  }

  // 4-dye processed traces: DATA9..DATA12 (fallback to raw DATA1..DATA4 when absent or empty)
  const traces: Record<BaseChannel, number[]> = { A: [], C: [], G: [], T: [] };
  const hasPopulatedData = (tag: string): boolean => {
    const e = entries.get(tag);
    return Boolean(e && e.numElems > 0 && e.dataSize > 0);
  };
  const hasProcessed =
    hasPopulatedData("DATA9") &&
    hasPopulatedData("DATA10") &&
    hasPopulatedData("DATA11") &&
    hasPopulatedData("DATA12");
  const baseDataNum = hasProcessed ? 9 : 1;

  for (let ch = 0; ch < 4; ch++) {
    const entry = entries.get(`DATA${baseDataNum + ch}`);
    const base = channelOrder[ch];
    if (entry) {
      const rawBytes = getAbifEntryBytes(bytes, entry);
      if (entry.elemType === 3) {
        traces[base] = readUint16ArrayBE(rawBytes);
      } else if (entry.elemType === 5) {
        traces[base] =
          entry.elemSize === 4
            ? readInt32ArrayBE(rawBytes)
            : readUint16ArrayBE(rawBytes);
      } else {
        traces[base] = readInt16ArrayBE(rawBytes);
      }
    }
  }

  // Prefer user-edited PBAS1 / PCON1 / PLOC1 when non-empty over raw basecaller PBAS2 / PCON2 / PLOC2.
  const pbas1 = entries.get("PBAS1");
  const pbas2 = entries.get("PBAS2");
  const useEditedCalls = isNonEmptyAbifEntry(bytes, pbas1);
  const pbasEntry = useEditedCalls ? pbas1 : pbas2;
  const rawSeq = pbasEntry ? decodeLatin1(getAbifEntryBytes(bytes, pbasEntry)) : "";

  const pcon1 = entries.get("PCON1");
  const pcon2 = entries.get("PCON2");
  const pconEntry = useEditedCalls
    ? (pcon1 && pcon1.numElems > 0 ? pcon1 : pcon2)
    : (pcon2 && pcon2.numElems > 0 ? pcon2 : pcon1);
  // ABIF PCON uses signed 8-bit char (elemType=2) where -1 (0xFF) marks uncalled/unscored bases -> clamp negative to 0
  const rawQualities = pconEntry
    ? readUint8Array(getAbifEntryBytes(bytes, pconEntry)).map((b) =>
        b >= 128 ? 0 : b
      )
    : new Array<number>(rawSeq.length).fill(0);

  const ploc1 = entries.get("PLOC1");
  const ploc2 = entries.get("PLOC2");
  let alphaBaseCount = 0;
  for (let i = 0; i < rawSeq.length; i++) {
    if (/[A-Za-z]/.test(rawSeq[i])) alphaBaseCount++;
  }
  const preferredPloc = useEditedCalls ? ploc1 : ploc2;
  const fallbackPloc = useEditedCalls ? ploc2 : ploc1;
  const plocEntry =
    preferredPloc && preferredPloc.numElems > 0
      ? preferredPloc
      : fallbackPloc &&
          fallbackPloc.numElems > 0 &&
          (fallbackPloc.numElems === rawSeq.length ||
            fallbackPloc.numElems === alphaBaseCount)
        ? fallbackPloc
        : undefined;
  const rawPeakLocations = plocEntry
    ? plocEntry.elemType === 5 && plocEntry.elemSize === 4
      ? readInt32ArrayBE(getAbifEntryBytes(bytes, plocEntry))
      : readUint16ArrayBE(getAbifEntryBytes(bytes, plocEntry))
    : [];

  const maxTraceLen = Math.max(
    traces.A.length,
    traces.C.length,
    traces.G.length,
    traces.T.length
  );

  const alphaIndices: number[] = [];
  let sequence = "";
  for (let i = 0; i < rawSeq.length; i++) {
    const ch = rawSeq[i];
    if (/[A-Za-z]/.test(ch)) {
      alphaIndices.push(i);
      sequence += ch.toUpperCase();
    }
  }
  const alphaCount = alphaIndices.length;
  const qualities: number[] = new Array<number>(alphaCount);
  const qualAlignedToAlpha = rawQualities.length === alphaCount;
  const qualAlignedToRaw = rawQualities.length === rawSeq.length;
  for (let bIdx = 0; bIdx < alphaCount; bIdx++) {
    if (qualAlignedToAlpha) {
      qualities[bIdx] = rawQualities[bIdx];
    } else if (qualAlignedToRaw) {
      qualities[bIdx] = rawQualities[alphaIndices[bIdx]];
    } else {
      qualities[bIdx] = bIdx < rawQualities.length ? rawQualities[bIdx] : 0;
    }
  }

  const peakLocations: number[] = [];
  if (rawPeakLocations.length > 0 && alphaCount > 0) {
    const peakAlignedToAlpha = rawPeakLocations.length === alphaCount;
    const peakAlignedToRaw = rawPeakLocations.length === rawSeq.length;
    if (peakAlignedToAlpha || peakAlignedToRaw) {
      for (let bIdx = 0; bIdx < alphaCount; bIdx++) {
        const rawPeak = peakAlignedToAlpha
          ? rawPeakLocations[bIdx]
          : rawPeakLocations[alphaIndices[bIdx]];
        const clampedPeak =
          maxTraceLen > 0
            ? Math.max(0, Math.min(maxTraceLen - 1, rawPeak))
            : Math.max(0, rawPeak);
        peakLocations.push(clampedPeak);
      }
    }
  }

  // Sample name: SMPL1
  const smplEntry = entries.get("SMPL1");
  const sampleName = smplEntry
    ? readPascalOrCString(getAbifEntryBytes(bytes, smplEntry), smplEntry.elemType)
    : undefined;

  const { trimStart, trimEnd, meanQuality } = computeMottTrim(qualities);

  return {
    fileName,
    ...(sampleName ? { sampleName } : {}),
    sequence,
    qualities,
    peakLocations,
    traces,
    channelOrder,
    trimStart,
    trimEnd,
    meanQuality,
  };
}

// ============================================================================
// Staden SCF v2 / v3 (.scf)
// ============================================================================

function deltaDeltaDecodeUint16(samples: number[]): number[] {
  const out = new Array<number>(samples.length);
  let pDelta = 0;
  let pSample = 0;
  for (let i = 0; i < samples.length; i++) {
    // Interpret stored value as signed 16-bit delta-of-delta
    const dd = (samples[i] << 16) >> 16;
    pDelta = ((pDelta + dd) << 16) >> 16;
    pSample = (pSample + pDelta) & 0xffff;
    out[i] = pSample;
  }
  return out;
}

function deltaDeltaDecodeUint8(samples: number[]): number[] {
  const out = new Array<number>(samples.length);
  let pDelta = 0;
  let pSample = 0;
  for (let i = 0; i < samples.length; i++) {
    const dd = (samples[i] << 24) >> 24;
    pDelta = ((pDelta + dd) << 24) >> 24;
    pSample = (pSample + pDelta) & 0xff;
    out[i] = pSample;
  }
  return out;
}

/**
 * Parse a Staden Standard Chromatogram Format (`.scf` v2.00 or v3.00) binary buffer.
 */
export function parseScf(
  input: Uint8Array | ArrayBuffer,
  fileName = "trace.scf"
): Ab1TraceData {
  const bytes = toUint8Array(input);
  if (bytes.length < 128) {
    throw new Error("Invalid SCF file: header shorter than 128 bytes");
  }
  if (decodeLatin1(bytes, 0, 4) !== ".scf") {
    throw new Error('Invalid SCF file: missing ".scf" magic signature');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numSamples = view.getUint32(4, false);
  const samplesOffset = view.getUint32(8, false);
  const numBases = view.getUint32(12, false);
  const basesOffset = view.getUint32(24, false);
  const commentsSize = view.getUint32(28, false);
  const commentsOffset = view.getUint32(32, false);
  const versionStr = decodeLatin1(bytes, 36, 40).trim();
  const version = parseFloat(versionStr) || 3.0;
  const sampleSize = view.getUint32(40, false) || 2; // 1 or 2 bytes per sample
  if (sampleSize !== 1 && sampleSize !== 2) {
    throw new Error(`Invalid SCF file: unsupported sample size ${sampleSize}`);
  }

  const sampleBytesNeeded = numSamples * 4 * sampleSize;
  if (
    sampleBytesNeeded > MAX_TRACE_ALLOC_BYTES ||
    samplesOffset > bytes.length ||
    sampleBytesNeeded > bytes.length - samplesOffset
  ) {
    throw new Error(
      `Invalid or truncated SCF file: sample section (offset ${samplesOffset}, ${numSamples} samples x ${sampleSize}B x 4) exceeds file length (${bytes.length} bytes)`
    );
  }

  const baseRecordBytes = version >= 3.0 ? 9 : 12;
  const baseBytesNeeded = numBases * baseRecordBytes;
  if (
    baseBytesNeeded > MAX_TRACE_ALLOC_BYTES ||
    basesOffset > bytes.length ||
    baseBytesNeeded > bytes.length - basesOffset
  ) {
    throw new Error(
      `Invalid or truncated SCF file: bases section (offset ${basesOffset}, ${numBases} bases) exceeds file length (${bytes.length} bytes)`
    );
  }

  const traces: Record<BaseChannel, number[]> = {
    A: new Array<number>(numSamples),
    C: new Array<number>(numSamples),
    G: new Array<number>(numSamples),
    T: new Array<number>(numSamples),
  };
  const channelKeys: BaseChannel[] = ["A", "C", "G", "T"];

  if (version >= 3.0) {
    // v3: sequential channels (A, then C, then G, then T), delta-delta encoded
    let pos = samplesOffset;
    for (const ch of channelKeys) {
      const raw = new Array<number>(numSamples);
      for (let i = 0; i < numSamples; i++) {
        if (sampleSize === 1) {
          raw[i] = bytes[pos++];
        } else {
          raw[i] = view.getUint16(pos, false);
          pos += 2;
        }
      }
      traces[ch] =
        sampleSize === 1
          ? deltaDeltaDecodeUint8(raw)
          : deltaDeltaDecodeUint16(raw);
    }

    // v3 bases layout:
    // peak_index[numBases] (u32be)
    // prob_A[numBases] (u8), prob_C[numBases] (u8), prob_G[numBases] (u8), prob_T[numBases] (u8)
    // bases[numBases] (ASCII u8)
    let bPos = basesOffset;
    const rawPeaks = new Array<number>(numBases);
    for (let i = 0; i < numBases; i++) {
      rawPeaks[i] = view.getUint32(bPos, false);
      bPos += 4;
    }
    const probA = bytes.subarray(bPos, bPos + numBases);
    bPos += numBases;
    const probC = bytes.subarray(bPos, bPos + numBases);
    bPos += numBases;
    const probG = bytes.subarray(bPos, bPos + numBases);
    bPos += numBases;
    const probT = bytes.subarray(bPos, bPos + numBases);
    bPos += numBases;
    const rawSeq = decodeLatin1(bytes, bPos, bPos + numBases);

    let sequence = "";
    const peakLocations: number[] = [];
    const qualities: number[] = [];
    for (let i = 0; i < numBases; i++) {
      const ch = rawSeq[i];
      if (!/[A-Za-z]/.test(ch)) continue;
      const b = ch.toUpperCase();
      sequence += b;
      const clampedPeak =
        numSamples > 0
          ? Math.max(0, Math.min(numSamples - 1, rawPeaks[i]))
          : 0;
      peakLocations.push(clampedPeak);
      if (b === "A") qualities.push(probA[i]);
      else if (b === "C") qualities.push(probC[i]);
      else if (b === "G") qualities.push(probG[i]);
      else if (b === "T") qualities.push(probT[i]);
      else qualities.push(Math.max(probA[i], probC[i], probG[i], probT[i]));
    }

    const sampleName = extractScfSampleName(bytes, commentsOffset, commentsSize);
    const { trimStart, trimEnd, meanQuality } = computeMottTrim(qualities);

    return {
      fileName,
      ...(sampleName ? { sampleName } : {}),
      sequence,
      qualities,
      peakLocations,
      traces,
      channelOrder: ["A", "C", "G", "T"],
      trimStart,
      trimEnd,
      meanQuality,
    };
  }

  // v2: interleaved sample points (A, C, G, T per sample)
  let pos = samplesOffset;
  for (let i = 0; i < numSamples; i++) {
    for (const ch of channelKeys) {
      if (sampleSize === 1) {
        traces[ch][i] = bytes[pos++];
      } else {
        traces[ch][i] = view.getUint16(pos, false);
        pos += 2;
      }
    }
  }

  // v2 bases: 12 bytes per base record
  const peakLocations: number[] = [];
  const qualities: number[] = [];
  let seq = "";
  let bPos = basesOffset;
  for (let i = 0; i < numBases; i++) {
    const rawPeak = view.getUint32(bPos, false);
    const pA = bytes[bPos + 4];
    const pC = bytes[bPos + 5];
    const pG = bytes[bPos + 6];
    const pT = bytes[bPos + 7];
    const rawCh = String.fromCharCode(bytes[bPos + 8]);
    bPos += 12;
    if (!/[A-Za-z]/.test(rawCh)) continue;
    const base = rawCh.toUpperCase();
    seq += base;
    peakLocations.push(
      numSamples > 0 ? Math.max(0, Math.min(numSamples - 1, rawPeak)) : 0,
    );
    if (base === "A") qualities.push(pA);
    else if (base === "C") qualities.push(pC);
    else if (base === "G") qualities.push(pG);
    else if (base === "T") qualities.push(pT);
    else qualities.push(Math.max(pA, pC, pG, pT));
  }

  const sampleName = extractScfSampleName(bytes, commentsOffset, commentsSize);
  const { trimStart, trimEnd, meanQuality } = computeMottTrim(qualities);

  return {
    fileName,
    ...(sampleName ? { sampleName } : {}),
    sequence: seq,
    qualities,
    peakLocations,
    traces,
    channelOrder: ["A", "C", "G", "T"],
    trimStart,
    trimEnd,
    meanQuality,
  };
}

function extractScfSampleName(
  bytes: Uint8Array,
  offset: number,
  size: number
): string | undefined {
  if (size <= 0 || offset + size > bytes.length) return undefined;
  const text = toText(bytes.subarray(offset, offset + size));
  const m = /^(?:NAME|SMPL)=(.+)$/m.exec(text);
  return m ? m[1].trim() : undefined;
}

// ============================================================================
// Staden ZTR v1.2 (.ztr) Chunked Trace Decoder
// ============================================================================

const ZTR_MAGIC = [0xae, 0x5a, 0x54, 0x52, 0x0d, 0x0a, 0x1a, 0x0a];

function decodeZtrFilterChain(payload: Uint8Array): Uint8Array {
  let buf = payload;
  // Unwrap nested ZTR filter headers until raw byte 0x00 is reached
  let guard = 0;
  while (buf.length > 0 && guard < 16) {
    guard++;
    const fmt = buf[0];
    if (fmt === 0) {
      // RAW
      return buf.subarray(1);
    } else if (fmt === 1) {
      // RLE: [1][uncompLen: u32le][guardByte: u8][encoded...]
      if (buf.length < 6) throw new Error("Truncated ZTR RLE chunk");
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const uncompLen = view.getUint32(1, true);
      if (uncompLen > MAX_TRACE_ALLOC_BYTES) {
        throw new Error(
          `ZTR RLE chunk exceeds maximum allowed size (${uncompLen} > ${MAX_TRACE_ALLOC_BYTES} bytes)`
        );
      }
      const guardByte = buf[5];
      const out = new Uint8Array(uncompLen);
      let src = 6;
      let dst = 0;
      while (src < buf.length && dst < uncompLen) {
        const b = buf[src++];
        if (b === guardByte) {
          if (src >= buf.length) {
            throw new Error("Truncated ZTR RLE escape sequence");
          }
          const runLen = buf[src++];
          if (runLen === 0) {
            out[dst++] = guardByte;
          } else {
            if (src >= buf.length) {
              throw new Error("Truncated ZTR RLE run value");
            }
            const val = buf[src++];
            for (let r = 0; r < runLen && dst < uncompLen; r++) {
              out[dst++] = val;
            }
          }
        } else {
          out[dst++] = b;
        }
      }
      buf = out;
    } else if (fmt === 2) {
      // ZLIB: [2][uncompLen: u32le][zlib stream...]
      if (buf.length < 6) throw new Error("Truncated ZTR ZLIB chunk");
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const uncompLen = view.getUint32(1, true);
      if (uncompLen > MAX_TRACE_ALLOC_BYTES) {
        throw new Error(
          `ZTR ZLIB chunk exceeds maximum allowed size (${uncompLen} > ${MAX_TRACE_ALLOC_BYTES} bytes)`
        );
      }
      buf = inflateZlib(buf.subarray(5), MAX_TRACE_ALLOC_BYTES);
    } else if (fmt === 64) {
      // DELTA1 (8-bit): [64][level: u8][data...]
      if (buf.length < 2) throw new Error("Truncated ZTR DELTA1 chunk");
      const level = buf[1];
      if (level < 1 || level > 3) {
        throw new Error(`Invalid ZTR DELTA1 level ${level} (expected 1..3)`);
      }
      const data = buf.subarray(2).slice();
      for (let pass = 0; pass < level; pass++) {
        for (let i = 1; i < data.length; i++) {
          data[i] = (data[i] + data[i - 1]) & 0xff;
        }
      }
      buf = data;
    } else if (fmt === 65) {
      // DELTA2 (16-bit BE): [65][level: u8][data...]
      if (buf.length < 2 || (buf.length - 2) % 2 !== 0) {
        throw new Error("Truncated or unaligned ZTR DELTA2 chunk");
      }
      const level = buf[1];
      if (level < 1 || level > 3) {
        throw new Error(`Invalid ZTR DELTA2 level ${level} (expected 1..3)`);
      }
      const data = buf.subarray(2).slice();
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const count = Math.floor(data.length / 2);
      const vals = new Uint16Array(count);
      for (let i = 0; i < count; i++) vals[i] = view.getUint16(i * 2, false);
      for (let pass = 0; pass < level; pass++) {
        for (let i = 1; i < count; i++) {
          vals[i] = (vals[i] + vals[i - 1]) & 0xffff;
        }
      }
      for (let i = 0; i < count; i++) view.setUint16(i * 2, vals[i], false);
      buf = data;
    } else if (fmt === 66) {
      // DELTA4 (32-bit BE): [66][level: u8][pad: 2B][data...]
      if (buf.length < 4 || (buf.length - 4) % 4 !== 0) {
        throw new Error("Truncated or unaligned ZTR DELTA4 chunk");
      }
      const level = buf[1];
      if (level < 1 || level > 3) {
        throw new Error(`Invalid ZTR DELTA4 level ${level} (expected 1..3)`);
      }
      const data = buf.subarray(4).slice();
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const count = Math.floor(data.length / 4);
      const vals = new Uint32Array(count);
      for (let i = 0; i < count; i++) vals[i] = view.getUint32(i * 4, false);
      for (let pass = 0; pass < level; pass++) {
        for (let i = 1; i < count; i++) {
          vals[i] = (vals[i] + vals[i - 1]) >>> 0;
        }
      }
      for (let i = 0; i < count; i++) view.setUint32(i * 4, vals[i], false);
      buf = data;
    } else if (fmt === 70) {
      // 16-to-8 bit (TSHIFT / signed byte packing)
      const outBytes: number[] = [];
      let i = 1;
      while (i < buf.length) {
        if (outBytes.length + 2 > MAX_TRACE_ALLOC_BYTES) {
          throw new Error(`ZTR 16-to-8 chunk exceeds maximum allowed size (${MAX_TRACE_ALLOC_BYTES} bytes)`);
        }
        const b = (buf[i++] << 24) >> 24;
        if (b === -128 && i + 1 < buf.length) {
          outBytes.push(buf[i++], buf[i++]);
        } else {
          const val16 = b & 0xffff;
          outBytes.push((val16 >> 8) & 0xff, val16 & 0xff);
        }
      }
      buf = new Uint8Array(outBytes);
    } else if (fmt === 71) {
      // 32-to-8 bit
      const outBytes: number[] = [];
      let i = 1;
      while (i < buf.length) {
        if (outBytes.length + 4 > MAX_TRACE_ALLOC_BYTES) {
          throw new Error(`ZTR 32-to-8 chunk exceeds maximum allowed size (${MAX_TRACE_ALLOC_BYTES} bytes)`);
        }
        const b = (buf[i++] << 24) >> 24;
        if (b === -128 && i + 3 < buf.length) {
          outBytes.push(buf[i++], buf[i++], buf[i++], buf[i++]);
        } else {
          const v = b >>> 0;
          outBytes.push(
            (v >>> 24) & 0xff,
            (v >>> 16) & 0xff,
            (v >>> 8) & 0xff,
            v & 0xff
          );
        }
      }
      buf = new Uint8Array(outBytes);
    } else if (fmt === 72) {
      // FOLLOW1: [72][followTable: 256B][data...]
      if (buf.length < 257) throw new Error("Truncated ZTR FOLLOW1 chunk");
      const table = buf.subarray(1, 257);
      const encoded = buf.subarray(257);
      const out = new Uint8Array(encoded.length);
      let prev = 0;
      for (let i = 0; i < encoded.length; i++) {
        const val = (table[prev] - encoded[i]) & 0xff;
        out[i] = val;
        prev = val;
      }
      buf = out;
    } else {
      // Unrecognized filter code or already-raw payload; return without stripping byte 0
      return buf;
    }
  }
  return buf;
}

/**
 * Parse a Staden ZTR v1.2 (`.ztr`) binary chromatogram file.
 */
export function parseZtr(
  input: Uint8Array | ArrayBuffer,
  fileName = "trace.ztr"
): Ab1TraceData {
  const bytes = toUint8Array(input);
  if (bytes.length < 10) {
    throw new Error("Invalid ZTR file: shorter than 10-byte header");
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== ZTR_MAGIC[i]) {
      throw new Error("Invalid ZTR file: magic header mismatch");
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 10; // skip 8-byte magic + major + minor

  let sequence = "";
  let qualities: number[] = [];
  let peakLocations: number[] = [];
  const traces: Record<BaseChannel, number[]> = { A: [], C: [], G: [], T: [] };
  let sampleName: string | undefined;

  let totalDecodedBytes = 0;

  while (pos + 12 <= bytes.length) {
    const chunkType = decodeLatin1(bytes, pos, pos + 4);
    const metaLen = view.getUint32(pos + 4, false);
    if (metaLen > bytes.length - (pos + 8)) {
      throw new Error(`Truncated ZTR chunk "${chunkType}": metadata extends past end of file`);
    }
    pos += 8 + metaLen;
    if (pos + 4 > bytes.length) {
      throw new Error(`Truncated ZTR chunk "${chunkType}": missing data length`);
    }
    const dataLen = view.getUint32(pos, false);
    pos += 4;
    if (dataLen > bytes.length - pos) {
      throw new Error(`Truncated ZTR chunk "${chunkType}": data extends past end of file`);
    }
    const rawChunkData = bytes.subarray(pos, pos + dataLen);
    pos += dataLen;

    const decoded = decodeZtrFilterChain(rawChunkData);
    totalDecodedBytes += decoded.length;
    if (totalDecodedBytes > MAX_TRACE_TOTAL_BYTES) {
      throw new Error(
        `ZTR file exceeds maximum total decoded size (${MAX_TRACE_TOTAL_BYTES} bytes)`
      );
    }

    if (chunkType === "BASE") {
      // Byte 0 is padding/format byte; remaining bytes are ASCII base calls
      const start = decoded.length > 0 && decoded[0] === 0 ? 1 : 0;
      sequence = decodeLatin1(decoded, start).replace(/[^A-Za-z]/g, "").toUpperCase();
    } else if (chunkType === "BPOS") {
      // ZTR v1.2 spec: [0x00 raw opcode][3B pad][u32be[] peak positions] -> 3 leading pad bytes after opcode removal
      const start =
        decoded.length >= 3 &&
        (decoded.length - 3) % 4 === 0 &&
        decoded[0] === 0 &&
        decoded[1] === 0 &&
        decoded[2] === 0
          ? 3
          : decoded.length >= 4 &&
              viewUint32BE(decoded, 0) === 0 &&
              (decoded.length - 4) % 4 === 0
            ? 4
            : 0;
      const count = Math.floor((decoded.length - start) / 4);
      peakLocations = new Array<number>(count);
      const dv = new DataView(decoded.buffer, decoded.byteOffset + start, count * 4);
      for (let i = 0; i < count; i++) {
        peakLocations[i] = dv.getUint32(i * 4, false);
      }
    } else if (chunkType === "CNF4") {
      // Byte 0 is padding; next N bytes are signed int8 called-base confidence scores (followed by 3*N uncalled)
      const start = decoded.length > 0 && decoded[0] === 0 ? 1 : 0;
      const numBases = sequence.length || Math.floor((decoded.length - start) / 4);
      qualities = new Array<number>(numBases);
      for (let i = 0; i < numBases; i++) {
        const rawByte = decoded[start + i];
        if (rawByte === undefined) {
          qualities[i] = 0;
        } else {
          const signed = (rawByte << 24) >> 24;
          qualities[i] = Math.max(0, signed);
        }
      }
    } else if (chunkType === "SMP4") {
      // ZTR v1.2 spec: [0x00 raw opcode][1B pad][4 sequential u16be channels A, C, G, T] -> 1 leading pad byte after opcode removal
      const start =
        decoded.length >= 1 && decoded.length % 8 === 1 && decoded[0] === 0
          ? 1
          : decoded.length >= 2 && decoded.length % 8 === 2 && decoded[0] === 0 && decoded[1] === 0
            ? 2
            : 0;
      const numSamples = Math.floor((decoded.length - start) / 8);
      const dv = new DataView(decoded.buffer, decoded.byteOffset + start, numSamples * 8);
      const channels: BaseChannel[] = ["A", "C", "G", "T"];
      for (let c = 0; c < 4; c++) {
        const arr = new Array<number>(numSamples);
        for (let i = 0; i < numSamples; i++) {
          arr[i] = dv.getUint16((c * numSamples + i) * 2, false);
        }
        traces[channels[c]] = arr;
      }
    } else if (chunkType === "TEXT") {
      const start = decoded.length > 0 && decoded[0] === 0 ? 1 : 0;
      const parts = toText(decoded.subarray(start)).split("\0");
      for (let i = 0; i + 1 < parts.length; i += 2) {
        if (parts[i] === "NAME" || parts[i] === "SMPL") {
          sampleName = parts[i + 1].trim();
        }
      }
    }
  }

  if (qualities.length === 0 && sequence.length > 0) {
    qualities = new Array<number>(sequence.length).fill(0);
  }
  const { trimStart, trimEnd, meanQuality } = computeMottTrim(qualities);

  return {
    fileName,
    ...(sampleName ? { sampleName } : {}),
    sequence,
    qualities,
    peakLocations,
    traces,
    channelOrder: ["A", "C", "G", "T"],
    trimStart,
    trimEnd,
    meanQuality,
  };
}

function viewUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

/** Auto-detect and parse `.ab1`, `.scf`, or `.ztr` chromatogram trace files (including gzip-compressed `.ab1.gz`). */
export function parseTrace(
  input: Uint8Array | ArrayBuffer,
  fileName = "trace"
): Ab1TraceData {
  let bytes = toUint8Array(input);
  let effectiveName = fileName;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    bytes = gunzip(bytes);
    effectiveName = fileName.replace(/\.(?:gz|bgz|bgzf)$/i, "");
  }
  if (bytes.length >= 4 && decodeLatin1(bytes, 0, 4) === "ABIF") {
    return parseAb1(bytes, effectiveName);
  }
  if (bytes.length >= 4 && decodeLatin1(bytes, 0, 4) === ".scf") {
    return parseScf(bytes, effectiveName);
  }
  if (
    bytes.length >= 8 &&
    ZTR_MAGIC.every((b, idx) => bytes[idx] === b)
  ) {
    return parseZtr(bytes, effectiveName);
  }
  throw new Error(`Unrecognized chromatogram trace format for "${fileName}"`);
}
