/**
 * Zero-dependency pure-TypeScript RFC 1951 Inflate, Zlib, Gzip, and ZIP reader/writer.
 * Runs synchronously in Web Workers, Tauri, Node CLI, and MCP with zero Node imports.
 */

import { decodeUtf8, encodeUtf8, toText } from "./utils";

export interface ZipEntry {
  path: string;
  data: Uint8Array;
  compressionMethod: number;
  uncompressedSize: number;
  isDirectory: boolean;
}

export interface ReadZipOptions {
  /** Maximum uncompressed bytes allowed for a single ZIP entry (default: 128 MiB). */
  maxEntryBytes?: number;
  /** Maximum cumulative uncompressed bytes allowed across the entire ZIP archive (default: 256 MiB). */
  maxTotalBytes?: number;
}

/** Maximum single-entry uncompressed allocation limit (128 MiB). */
export const MAX_ZIP_ENTRY_BYTES = 128 * 1024 * 1024;
/** Maximum total archive uncompressed allocation limit (256 MiB). */
export const MAX_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * Sanitize a relative archive/entry path to prevent ZIP-slip path traversal:
 * - Normalizes backslashes (`\`) to forward slashes (`/`)
 * - Strips null bytes and Windows drive prefixes (e.g. `C:`)
 * - Strips leading slashes and resolves/drops `.` and `..` traversal segments
 */
export function sanitizeZipEntryPath(rawPath: string): string {
  const cleaned = rawPath
    .replace(/\0/g, "")
    .replace(/\\/g, "/")
    .replace(/^[A-Za-z]:/, "");
  const isDir = cleaned.endsWith("/");
  const safeParts: string[] = [];
  for (const seg of cleaned.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (safeParts.length > 0) safeParts.pop();
      continue;
    }
    safeParts.push(seg);
  }
  if (safeParts.length === 0) return "";
  return isDir ? `${safeParts.join("/")}/` : safeParts.join("/");
}

// ============================================================================
// CRC-32 (IEEE 802.3)
// ============================================================================

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Compute RFC 1950 Adler-32 checksum over uncompressed bytes. */
export function adler32(data: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  let i = 0;
  while (i < data.length) {
    const blockEnd = Math.min(i + 5552, data.length);
    while (i < blockEnd) {
      s1 += data[i++];
      s2 += s1;
    }
    s1 %= 65521;
    s2 %= 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

// ============================================================================
// Pure-TS RFC 1951 Inflate (Stored, Fixed Huffman, Dynamic Huffman)
// ============================================================================

interface HuffmanTable {
  counts: Int32Array;
  symbols: Int32Array;
  maxBits: number;
}

const LEN_BASE = new Int32Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Int32Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
]);
const DIST_BASE = new Int32Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Int32Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
]);
const CL_ORDER = new Int32Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

function buildHuffman(lengths: Int32Array, numSymbols: number): HuffmanTable {
  const maxBits = 15;
  const counts = new Int32Array(maxBits + 1);
  for (let i = 0; i < numSymbols; i++) {
    const len = lengths[i];
    if (len > 0) counts[len]++;
  }
  const offsets = new Int32Array(maxBits + 1);
  let sum = 0;
  for (let b = 1; b <= maxBits; b++) {
    offsets[b] = sum;
    sum += counts[b];
  }
  const symbols = new Int32Array(Math.max(1, sum));
  for (let s = 0; s < numSymbols; s++) {
    const len = lengths[s];
    if (len > 0) {
      symbols[offsets[len]++] = s;
    }
  }
  return { counts, symbols, maxBits };
}

// Precompute fixed Huffman tables
const FIXED_LIT_LENGTHS = new Int32Array(288);
for (let i = 0; i <= 143; i++) FIXED_LIT_LENGTHS[i] = 8;
for (let i = 144; i <= 255; i++) FIXED_LIT_LENGTHS[i] = 9;
for (let i = 256; i <= 279; i++) FIXED_LIT_LENGTHS[i] = 7;
for (let i = 280; i <= 287; i++) FIXED_LIT_LENGTHS[i] = 8;
const FIXED_LIT_TABLE = buildHuffman(FIXED_LIT_LENGTHS, 288);

const FIXED_DIST_LENGTHS = new Int32Array(32).fill(5);
const FIXED_DIST_TABLE = buildHuffman(FIXED_DIST_LENGTHS, 32);

class BitReader {
  private pos = 0;
  private bitBuf = 0;
  private bitCnt = 0;
  constructor(private readonly data: Uint8Array) {}

  readBits(n: number): number {
    while (this.bitCnt < n) {
      if (this.pos >= this.data.length) {
        throw new Error("Unexpected end of deflate stream");
      }
      this.bitBuf |= this.data[this.pos++] << this.bitCnt;
      this.bitCnt += 8;
    }
    const val = this.bitBuf & ((1 << n) - 1);
    this.bitBuf >>>= n;
    this.bitCnt -= n;
    return val;
  }

  alignToByte(): void {
    this.bitBuf = 0;
    this.bitCnt = 0;
  }

  /** Exact input bytes consumed up to the current byte boundary (excluding unread buffered whole bytes). */
  getBytesConsumed(): number {
    return this.pos - Math.floor(this.bitCnt / 8);
  }

  readU16LE(): number {
    this.alignToByte();
    if (this.pos + 2 > this.data.length) {
      throw new Error("Unexpected end of stored deflate block");
    }
    const lo = this.data[this.pos++];
    const hi = this.data[this.pos++];
    return lo | (hi << 8);
  }

  readBytes(n: number): Uint8Array {
    this.alignToByte();
    if (this.pos + n > this.data.length) {
      throw new Error("Unexpected end of stored deflate payload");
    }
    const slice = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return slice;
  }

  decodeSymbol(table: HuffmanTable): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      code |= this.readBits(1);
      const count = table.counts[len];
      if (code - count < first) {
        return table.symbols[index + (code - first)];
      }
      index += count;
      first += count;
      first <<= 1;
      code <<= 1;
    }
    throw new Error("Invalid Huffman code in deflate stream");
  }
}

function inflateRawWithConsumed(
  compressed: Uint8Array,
  maxOutputBytes = MAX_ZIP_ENTRY_BYTES
): { output: Uint8Array; bytesConsumed: number } {
  const cap = Math.max(0, maxOutputBytes);
  const reader = new BitReader(compressed);
  let out = new Uint8Array(Math.min(Math.max(256, cap), Math.max(256, compressed.length * 2)));
  let outPos = 0;

  const ensureCapacity = (extra: number) => {
    if (outPos + extra > cap) {
      throw new Error(
        `Deflate decompression exceeded maximum allowed size (${cap} bytes)`
      );
    }
    if (outPos + extra <= out.length) return;
    let nextLen = out.length * 2;
    while (nextLen < outPos + extra) nextLen *= 2;
    nextLen = Math.min(cap, Math.max(outPos + extra, nextLen));
    const grown = new Uint8Array(nextLen);
    grown.set(out.subarray(0, outPos));
    out = grown;
  };

  let isFinal = 0;
  while (isFinal === 0) {
    isFinal = reader.readBits(1);
    const blockType = reader.readBits(2);

    if (blockType === 0) {
      // Uncompressed block
      const len = reader.readU16LE();
      const nlen = reader.readU16LE();
      if ((len ^ 0xffff) !== nlen) {
        throw new Error("Corrupted stored deflate block length");
      }
      const bytes = reader.readBytes(len);
      ensureCapacity(len);
      out.set(bytes, outPos);
      outPos += len;
    } else if (blockType === 1 || blockType === 2) {
      let litTable: HuffmanTable;
      let distTable: HuffmanTable;

      if (blockType === 1) {
        litTable = FIXED_LIT_TABLE;
        distTable = FIXED_DIST_TABLE;
      } else {
        const hlit = reader.readBits(5) + 257;
        const hdist = reader.readBits(5) + 1;
        const hclen = reader.readBits(4) + 4;
        const clLengths = new Int32Array(19);
        for (let i = 0; i < hclen; i++) {
          clLengths[CL_ORDER[i]] = reader.readBits(3);
        }
        const clTable = buildHuffman(clLengths, 19);

        const lengths = new Int32Array(hlit + hdist);
        let idx = 0;
        while (idx < hlit + hdist) {
          const sym = reader.decodeSymbol(clTable);
          if (sym < 16) {
            lengths[idx++] = sym;
          } else if (sym === 16) {
            if (idx === 0) throw new Error("Invalid repeat code in deflate header");
            const repeat = reader.readBits(2) + 3;
            if (idx + repeat > hlit + hdist) {
              throw new Error("Deflate code-length repeat exceeds header size");
            }
            const prev = lengths[idx - 1];
            for (let r = 0; r < repeat; r++) lengths[idx++] = prev;
          } else if (sym === 17) {
            const repeat = reader.readBits(3) + 3;
            if (idx + repeat > hlit + hdist) {
              throw new Error("Deflate zero-repeat exceeds header size");
            }
            for (let r = 0; r < repeat; r++) lengths[idx++] = 0;
          } else if (sym === 18) {
            const repeat = reader.readBits(7) + 11;
            if (idx + repeat > hlit + hdist) {
              throw new Error("Deflate long zero-repeat exceeds header size");
            }
            for (let r = 0; r < repeat; r++) lengths[idx++] = 0;
          } else {
            throw new Error(`Invalid code-length symbol: ${sym}`);
          }
        }
        litTable = buildHuffman(lengths.subarray(0, hlit), hlit);
        distTable = buildHuffman(lengths.subarray(hlit, hlit + hdist), hdist);
      }

      for (;;) {
        const sym = reader.decodeSymbol(litTable);
        if (sym < 256) {
          ensureCapacity(1);
          out[outPos++] = sym;
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LEN_BASE.length) {
            throw new Error(`Invalid length symbol: ${sym}`);
          }
          const length = LEN_BASE[lenIdx] + reader.readBits(LEN_EXTRA[lenIdx]);
          const distSym = reader.decodeSymbol(distTable);
          if (distSym < 0 || distSym >= DIST_BASE.length) {
            throw new Error(`Invalid distance symbol: ${distSym}`);
          }
          const dist = DIST_BASE[distSym] + reader.readBits(DIST_EXTRA[distSym]);
          if (dist > outPos) {
            throw new Error("Deflate back-reference exceeds output buffer");
          }
          ensureCapacity(length);
          for (let k = 0; k < length; k++) {
            out[outPos] = out[outPos - dist];
            outPos++;
          }
        }
      }
    } else {
      throw new Error("Reserved deflate block type 3");
    }
  }

  return {
    output: out.subarray(0, outPos),
    bytesConsumed: reader.getBytesConsumed(),
  };
}

/** Decompress a raw RFC 1951 deflate stream with decompression-bomb cap. */
export function inflateRaw(
  compressed: Uint8Array,
  maxOutputBytes = MAX_ZIP_ENTRY_BYTES
): Uint8Array {
  return inflateRawWithConsumed(compressed, maxOutputBytes).output;
}

/** Decompress a Zlib (RFC 1950) stream and verify its Adler-32 checksum. */
export function inflateZlib(
  zlibBytes: Uint8Array,
  maxOutputBytes = MAX_ZIP_ENTRY_BYTES
): Uint8Array {
  if (zlibBytes.length < 6) {
    throw new Error("Zlib stream too short");
  }
  const cmf = zlibBytes[0];
  const flg = zlibBytes[1];
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) + flg) % 31 !== 0) {
    throw new Error("Invalid Zlib header");
  }
  const hasDict = (flg & 0x20) !== 0;
  const start = hasDict ? 6 : 2;
  if (start > zlibBytes.length - 4) {
    throw new Error("Truncated Zlib stream");
  }
  const { output, bytesConsumed } = inflateRawWithConsumed(
    zlibBytes.subarray(start),
    maxOutputBytes
  );
  const adlerOffset = start + bytesConsumed;
  if (adlerOffset + 4 > zlibBytes.length) {
    throw new Error("Truncated Zlib Adler-32 trailer");
  }
  const expectedAdler =
    ((zlibBytes[adlerOffset] << 24) |
      (zlibBytes[adlerOffset + 1] << 16) |
      (zlibBytes[adlerOffset + 2] << 8) |
      zlibBytes[adlerOffset + 3]) >>>
    0;
  const actualAdler = adler32(output);
  if (actualAdler !== expectedAdler) {
    throw new Error(
      `Zlib Adler-32 mismatch: expected 0x${expectedAdler.toString(16).padStart(8, "0")}, got 0x${actualAdler.toString(16).padStart(8, "0")}`
    );
  }
  for (let i = adlerOffset + 4; i < zlibBytes.length; i++) {
    if (zlibBytes[i] !== 0) {
      throw new Error("Corrupted Zlib stream: unexpected trailing non-zero bytes");
    }
  }
  return output;
}

/** Decompress a single- or multi-member Gzip (RFC 1952) / BGZF stream with CRC-32 & ISIZE checks. */
export function gunzip(
  gzBytes: Uint8Array,
  maxOutputBytes = MAX_ZIP_ENTRY_BYTES
): Uint8Array {
  if (gzBytes.length < 18 || gzBytes[0] !== 0x1f || gzBytes[1] !== 0x8b) {
    throw new Error("Invalid Gzip header");
  }

  const chunks: Uint8Array[] = [];
  let totalOutput = 0;
  let memberStart = 0;

  while (memberStart < gzBytes.length) {
    if (chunks.length > 0) {
      // Allow ONLY another valid gzip member (`1f 8b`) or pure trailing `0x00` padding
      if (
        memberStart + 1 >= gzBytes.length ||
        gzBytes[memberStart] !== 0x1f ||
        gzBytes[memberStart + 1] !== 0x8b
      ) {
        for (let k = memberStart; k < gzBytes.length; k++) {
          if (gzBytes[k] !== 0) {
            throw new Error(
              `Corrupted Gzip stream: unexpected non-zero trailing byte 0x${gzBytes[k].toString(16).padStart(2, "0")} at offset ${k}`
            );
          }
        }
        break;
      }
    }
    if (memberStart + 18 > gzBytes.length) {
      throw new Error("Truncated Gzip member");
    }
    if (gzBytes[memberStart] !== 0x1f || gzBytes[memberStart + 1] !== 0x8b) {
      throw new Error("Invalid Gzip header");
    }
    if (gzBytes[memberStart + 2] !== 8) {
      throw new Error(`Unsupported Gzip compression method: ${gzBytes[memberStart + 2]}`);
    }
    const flg = gzBytes[memberStart + 3];
    let offset = memberStart + 10;
    if ((flg & 0x04) !== 0) {
      // FEXTRA (used by BGZF)
      if (offset + 2 > gzBytes.length) throw new Error("Truncated Gzip FEXTRA header");
      const xlen = gzBytes[offset] | (gzBytes[offset + 1] << 8);
      offset += 2 + xlen;
    }
    if ((flg & 0x08) !== 0) {
      // FNAME
      while (offset < gzBytes.length && gzBytes[offset] !== 0) offset++;
      if (offset >= gzBytes.length) throw new Error("Truncated Gzip FNAME header");
      offset++;
    }
    if ((flg & 0x10) !== 0) {
      // FCOMMENT
      while (offset < gzBytes.length && gzBytes[offset] !== 0) offset++;
      if (offset >= gzBytes.length) throw new Error("Truncated Gzip FCOMMENT header");
      offset++;
    }
    if ((flg & 0x02) !== 0) {
      // RFC 1952 FHCRC: lower 16 bits of CRC-32 of all header bytes up to (not including) FHCRC
      if (offset + 2 > gzBytes.length) {
        throw new Error("Truncated Gzip FHCRC header");
      }
      const expectedHcrc = gzBytes[offset] | (gzBytes[offset + 1] << 8);
      const actualHcrc = crc32(gzBytes.subarray(memberStart, offset)) & 0xffff;
      if (actualHcrc !== expectedHcrc) {
        throw new Error(
          `Gzip FHCRC mismatch: expected 0x${expectedHcrc.toString(16).padStart(4, "0")}, got 0x${actualHcrc.toString(16).padStart(4, "0")}`
        );
      }
      offset += 2;
    }
    if (offset > gzBytes.length - 8) {
      throw new Error("Truncated Gzip header");
    }

    const remainingBudget = Math.max(0, maxOutputBytes - totalOutput);
    const { output, bytesConsumed } = inflateRawWithConsumed(
      gzBytes.subarray(offset),
      remainingBudget
    );
    const trailerOffset = offset + bytesConsumed;
    const trailerEnd = trailerOffset + 8;
    if (trailerEnd > gzBytes.length) {
      throw new Error("Truncated Gzip trailer");
    }

    const tv = new DataView(gzBytes.buffer, gzBytes.byteOffset + trailerOffset, 8);
    const expectedCrc = tv.getUint32(0, true);
    const expectedIsize = tv.getUint32(4, true);
    const actualCrc = crc32(output);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `Gzip CRC-32 mismatch: expected 0x${expectedCrc.toString(16).padStart(8, "0")}, got 0x${actualCrc.toString(16).padStart(8, "0")}`
      );
    }
    const actualIsize = output.length >>> 0;
    if (actualIsize !== expectedIsize) {
      throw new Error(
        `Gzip ISIZE mismatch: expected ${expectedIsize} bytes, got ${actualIsize}`
      );
    }

    totalOutput += output.length;
    if (totalOutput > maxOutputBytes) {
      throw new Error(
        `Gzip decompression exceeded maximum allowed size (${maxOutputBytes} bytes)`
      );
    }
    chunks.push(output);
    memberStart = trailerEnd;
  }

  if (chunks.length === 1) return chunks[0];
  const merged = new Uint8Array(totalOutput);
  let p = 0;
  for (const ch of chunks) {
    merged.set(ch, p);
    p += ch.length;
  }
  return merged;
}

/** Minimal pure-TS stored-block Zlib wrapper (useful for tests & ZTR generation). */
export function wrapZlibStored(raw: Uint8Array): Uint8Array {
  // Build RFC 1951 stored blocks (max 65535 bytes each)
  const blocks: Uint8Array[] = [];
  let offset = 0;
  do {
    const chunkLen = Math.min(65535, raw.length - offset);
    const isFinal = offset + chunkLen >= raw.length ? 1 : 0;
    const hdr = new Uint8Array(5);
    hdr[0] = isFinal; // BFINAL=isFinal, BTYPE=00
    hdr[1] = chunkLen & 0xff;
    hdr[2] = (chunkLen >> 8) & 0xff;
    const nlen = chunkLen ^ 0xffff;
    hdr[3] = nlen & 0xff;
    hdr[4] = (nlen >> 8) & 0xff;
    blocks.push(hdr);
    if (chunkLen > 0) {
      blocks.push(raw.subarray(offset, offset + chunkLen));
    }
    offset += chunkLen;
  } while (offset < raw.length);

  // Adler-32 checksum
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < raw.length; i++) {
    s1 = (s1 + raw[i]) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  const adler = ((s2 << 16) | s1) >>> 0;

  let bodyLen = 0;
  for (const b of blocks) bodyLen += b.length;
  const out = new Uint8Array(2 + bodyLen + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let p = 2;
  for (const b of blocks) {
    out.set(b, p);
    p += b.length;
  }
  out[p++] = (adler >>> 24) & 0xff;
  out[p++] = (adler >>> 16) & 0xff;
  out[p++] = (adler >>> 8) & 0xff;
  out[p++] = adler & 0xff;
  return out;
}

// ============================================================================
// Pure-TS ZIP Reader & Writer (Stored method 0 + Deflate method 8)
// ============================================================================

/** Check if bytes begin with a ZIP local file header (`PK\x03\x04` or empty `PK\x05\x06`). */
export function isZipBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

/**
 * Read all entries from a ZIP archive using its Central Directory (with Local File Header fallback).
 * Supports both Stored (method 0) and Deflate (method 8) entries.
 * Enforces ZIP-slip path sanitization, binary bounds validation, decompression bomb caps,
 * and CRC-32 integrity verification.
 */
export function readZipEntries(
  bytes: Uint8Array,
  options: ReadZipOptions = {}
): ZipEntry[] {
  if (!isZipBytes(bytes)) {
    throw new Error("Not a valid ZIP archive (missing PK signature)");
  }
  const maxEntryBytes = options.maxEntryBytes ?? MAX_ZIP_ENTRY_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? MAX_ZIP_TOTAL_BYTES;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD: 0x06054b50) scanning backward,
  // validating EOCD comment length matches EOF and Central Directory offset points to PK\x01\x02.
  let eocdOffset = -1;
  const minSearch = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minSearch; i--) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    const commentLen = view.getUint16(i + 20, true);
    if (i + 22 + commentLen !== bytes.length) continue;
    const cdEntries = view.getUint16(i + 10, true);
    const cdOffset = view.getUint32(i + 16, true);
    if (cdEntries > 0 && cdEntries !== 0xffff && cdOffset !== 0xffffffff) {
      if (cdOffset + 4 > i || view.getUint32(cdOffset, true) !== 0x02014b50) {
        continue;
      }
    }
    eocdOffset = i;
    break;
  }

  const entries: ZipEntry[] = [];
  let totalUncompressedBytes = 0;

  if (eocdOffset >= 0) {
    const cdEntries = view.getUint16(eocdOffset + 10, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (cdEntries === 0xffff || cdOffset === 0xffffffff) {
      throw new Error("ZIP64 archives are not supported");
    }
    if (cdOffset > bytes.length) {
      throw new Error("Invalid ZIP central directory offset extends past end of file");
    }
    let pos = cdOffset;

    for (let i = 0; i < cdEntries; i++) {
      if (pos + 46 > bytes.length) {
        throw new Error(`Truncated ZIP central directory at entry ${i}`);
      }
      if (view.getUint32(pos, true) !== 0x02014b50) {
        throw new Error(`Invalid ZIP central directory signature at entry ${i}`);
      }
      const flags = view.getUint16(pos + 8, true);
      const method = view.getUint16(pos + 10, true);
      const expectedCrc = view.getUint32(pos + 16, true);
      const compSize = view.getUint32(pos + 20, true);
      const uncompSize = view.getUint32(pos + 24, true);
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const localHeaderOffset = view.getUint32(pos + 42, true);

      if (pos + 46 + nameLen + extraLen + commentLen > bytes.length) {
        throw new Error(`Truncated ZIP central directory header at entry ${i}`);
      }

      const nameBytes = bytes.subarray(pos + 46, pos + 46 + nameLen);
      const rawPath = (flags & 0x0800) !== 0 ? decodeUtf8(nameBytes) : toText(nameBytes);
      pos += 46 + nameLen + extraLen + commentLen;

      const isDirectory = rawPath.replace(/\\/g, "/").endsWith("/");
      const path = sanitizeZipEntryPath(rawPath);

      if (isDirectory) {
        if (path) {
          entries.push({
            path,
            data: new Uint8Array(0),
            compressionMethod: method,
            uncompressedSize: 0,
            isDirectory: true,
          });
        }
        continue;
      }

      if (!path) {
        throw new Error(`Invalid ZIP entry path "${rawPath}"`);
      }

      if (
        compSize === 0xffffffff ||
        uncompSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff
      ) {
        throw new Error(`ZIP64 entries are not supported (entry "${path}")`);
      }

      if (uncompSize > maxEntryBytes) {
        throw new Error(
          `ZIP entry "${path}" exceeds maximum allowed size (${uncompSize} > ${maxEntryBytes} bytes)`
        );
      }

      if (
        localHeaderOffset + 30 > bytes.length ||
        view.getUint32(localHeaderOffset, true) !== 0x04034b50
      ) {
        throw new Error(`Invalid ZIP local header for entry: ${path}`);
      }
      const lhNameLen = view.getUint16(localHeaderOffset + 26, true);
      const lhExtraLen = view.getUint16(localHeaderOffset + 28, true);
      const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
      if (dataStart > bytes.length || compSize > bytes.length - dataStart) {
        throw new Error(`Truncated ZIP entry payload for "${path}"`);
      }
      const compressed = bytes.subarray(dataStart, dataStart + compSize);

      const remainingBudget = maxTotalBytes - totalUncompressedBytes;
      if (remainingBudget < 0) {
        throw new Error(
          `ZIP archive exceeds maximum total uncompressed size (${maxTotalBytes} bytes)`
        );
      }
      const entryBudget = Math.min(maxEntryBytes, remainingBudget);

      let data: Uint8Array;
      if (method === 0) {
        if (compSize > entryBudget) {
          throw new Error(
            `ZIP entry "${path}" exceeds maximum allowed size (${compSize} > ${entryBudget} bytes)`
          );
        }
        if (uncompSize !== compSize) {
          throw new Error(
            `Corrupted stored ZIP entry "${path}": compressed size (${compSize}) does not match uncompressed size (${uncompSize})`
          );
        }
        data = compressed.slice();
      } else if (method === 8) {
        data = inflateRaw(compressed, entryBudget);
      } else {
        throw new Error(`Unsupported ZIP compression method ${method} for ${path}`);
      }

      if (data.length !== uncompSize) {
        throw new Error(
          `ZIP entry "${path}" size mismatch: expected ${uncompSize} bytes, got ${data.length}`
        );
      }

      const actualCrc = crc32(data);
      if (actualCrc !== expectedCrc) {
        throw new Error(
          `ZIP CRC-32 mismatch for "${path}": expected 0x${expectedCrc.toString(16).padStart(8, "0")}, got 0x${actualCrc.toString(16).padStart(8, "0")}`
        );
      }

      totalUncompressedBytes += data.length;
      if (totalUncompressedBytes > maxTotalBytes) {
        throw new Error(
          `ZIP archive exceeds maximum total uncompressed size (${maxTotalBytes} bytes)`
        );
      }

      entries.push({
        path,
        data,
        compressionMethod: method,
        uncompressedSize: data.length,
        isDirectory: false,
      });
    }
    return entries;
  }

  // Fallback: sequential Local File Header walk
  let pos = 0;
  while (pos + 30 <= bytes.length && view.getUint32(pos, true) === 0x04034b50) {
    const flags = view.getUint16(pos + 6, true);
    const method = view.getUint16(pos + 8, true);
    const expectedCrc = view.getUint32(pos + 14, true);
    const compSize = view.getUint32(pos + 18, true);
    const uncompSize = view.getUint32(pos + 22, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);

    if (pos + 30 + nameLen + extraLen > bytes.length) {
      throw new Error("Truncated ZIP local file header");
    }

    const rawPath = decodeUtf8(bytes.subarray(pos + 30, pos + 30 + nameLen));
    const dataStart = pos + 30 + nameLen + extraLen;
    if (compSize > bytes.length - dataStart) {
      throw new Error(`Truncated ZIP entry payload for "${rawPath}"`);
    }
    const compressed = bytes.subarray(dataStart, dataStart + compSize);
    pos = dataStart + compSize;

    const isDirectory = rawPath.replace(/\\/g, "/").endsWith("/");
    const path = sanitizeZipEntryPath(rawPath);

    if (isDirectory) {
      if (path) {
        entries.push({
          path,
          data: new Uint8Array(0),
          compressionMethod: method,
          uncompressedSize: 0,
          isDirectory: true,
        });
      }
      continue;
    }

    if (!path) {
      throw new Error(`Invalid ZIP entry path "${rawPath}"`);
    }

    const remainingBudget = maxTotalBytes - totalUncompressedBytes;
    const entryBudget = Math.min(maxEntryBytes, Math.max(0, remainingBudget));

    let data: Uint8Array;
    if (method === 0) {
      if (compSize > entryBudget) {
        throw new Error(
          `ZIP entry "${path}" exceeds maximum allowed size (${compSize} > ${entryBudget} bytes)`
        );
      }
      data = compressed.slice();
    } else if (method === 8) {
      data = inflateRaw(compressed, entryBudget);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${path}`);
    }

    if ((flags & 0x08) === 0) {
      if (uncompSize > 0 && data.length !== uncompSize) {
        throw new Error(
          `ZIP entry "${path}" size mismatch: expected ${uncompSize} bytes, got ${data.length}`
        );
      }
      const actualCrc = crc32(data);
      if (actualCrc !== expectedCrc) {
        throw new Error(
          `ZIP CRC-32 mismatch for "${path}": expected 0x${expectedCrc.toString(16).padStart(8, "0")}, got 0x${actualCrc.toString(16).padStart(8, "0")}`
        );
      }
    }

    totalUncompressedBytes += data.length;
    if (totalUncompressedBytes > maxTotalBytes) {
      throw new Error(
        `ZIP archive exceeds maximum total uncompressed size (${maxTotalBytes} bytes)`
      );
    }

    entries.push({
      path,
      data,
      compressionMethod: method,
      uncompressedSize: data.length,
      isDirectory: false,
    });
  }

  if (entries.length === 0) {
    throw new Error("Invalid or truncated ZIP archive (no valid entries or EOCD)");
  }

  return entries;
}

/**
 * Create a standards-compliant Stored (method 0) ZIP archive in pure TypeScript.
 */
export function createZipArchive(
  files: Array<{ path: string; data: Uint8Array | string }>
): Uint8Array {
  if (files.length > 0xffff) {
    throw new Error(
      `ZIP archive exceeds 65,535-entry limit without ZIP64 (received ${files.length} files)`
    );
  }
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBytes = encodeUtf8(file.path);
    const payload =
      typeof file.data === "string" ? encodeUtf8(file.data) : file.data;
    if (payload.length > 0xffffffff || offset > 0xffffffff) {
      throw new Error("ZIP archive exceeds 4 GiB limit without ZIP64");
    }
    const checksum = crc32(payload);

    // Local File Header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true); // version needed
    lhv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lhv.setUint16(8, 0, true); // method 0 = stored
    lhv.setUint16(10, 0, true); // mod time
    lhv.setUint16(12, 0, true); // mod date
    lhv.setUint32(14, checksum, true);
    lhv.setUint32(18, payload.length, true);
    lhv.setUint32(22, payload.length, true);
    lhv.setUint16(26, nameBytes.length, true);
    lhv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, payload);

    // Central Directory Header (46 bytes + name)
    const ch = new Uint8Array(46 + nameBytes.length);
    const chv = new DataView(ch.buffer);
    chv.setUint32(0, 0x02014b50, true);
    chv.setUint16(4, 20, true);
    chv.setUint16(6, 20, true);
    chv.setUint16(8, 0x0800, true);
    chv.setUint16(10, 0, true);
    chv.setUint16(12, 0, true);
    chv.setUint16(14, 0, true);
    chv.setUint32(16, checksum, true);
    chv.setUint32(20, payload.length, true);
    chv.setUint32(24, payload.length, true);
    chv.setUint16(28, nameBytes.length, true);
    chv.setUint16(30, 0, true);
    chv.setUint16(32, 0, true);
    chv.setUint16(34, 0, true);
    chv.setUint16(36, 0, true);
    chv.setUint32(38, 0, true);
    chv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);

    centralParts.push(ch);
    offset += lh.length + payload.length;
  }

  let cdSize = 0;
  for (const c of centralParts) cdSize += c.length;

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + cdSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let p = 0;
  for (const part of localParts) {
    out.set(part, p);
    p += part.length;
  }
  for (const part of centralParts) {
    out.set(part, p);
    p += part.length;
  }
  out.set(eocd, p);
  return out;
}
