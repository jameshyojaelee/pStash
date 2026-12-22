/**
 * Canonical Sequence Hashing with Booth's Lexicographically Minimal Rotation
 *
 * Ensures that circular DNA constructs (e.g. plasmids) produce the exact same
 * canonical hash regardless of origin rotation or strand orientation (forward vs
 * reverse-complement), enabling automatic duplicate detection before registration.
 */

import { reverseComplement, type MoleculeType, type Topology } from "@pstash/bio-core";

/**
 * Booth's O(n) algorithm for the lexicographically minimal rotation of a string.
 */
export function boothMinimalRotation(input: string): string {
  const n = input.length;
  if (n <= 1) return input;

  const ss = input + input;
  const f = new Int32Array(2 * n).fill(-1);
  let k = 0;

  for (let j = 1; j < 2 * n; j++) {
    let i = f[j - k - 1];
    while (i !== -1 && ss.charCodeAt(j) !== ss.charCodeAt(k + i + 1)) {
      if (ss.charCodeAt(j) < ss.charCodeAt(k + i + 1)) {
        k = j - i - 1;
      }
      i = f[i];
    }
    if (ss.charCodeAt(j) !== ss.charCodeAt(k + i + 1)) {
      if (ss.charCodeAt(j) < ss.charCodeAt(k)) {
        k = j;
      }
      f[j - k] = -1;
    } else {
      f[j - k] = i + 1;
    }
  }

  return ss.slice(k, k + n);
}

const ZERO_WIDTH_UNICODE_RE = /[\u200B-\u200D\u2060\uFEFF]/g;

/**
 * Normalize sequence whitespace/casing/zero-width Unicode prior to hashing.
 */
export function normalizeSequenceForHash(
  seq: string,
  moleculeType: MoleculeType = "dsDNA"
): string {
  const cleaned = seq
    .replace(ZERO_WIDTH_UNICODE_RE, "")
    .replace(/[\s\d*.-]+/g, "")
    .toUpperCase();
  if (moleculeType === "dsDNA" || moleculeType === "ssDNA") {
    return cleaned.replace(/U/g, "T");
  }
  return cleaned;
}

/**
 * Compute the canonical representative sequence string for a construct/entity.
 * - Circular dsDNA: lexicographically smallest between Booth minimal rotation of
 *   forward strand and Booth minimal rotation of reverse-complement strand.
 * - Linear dsDNA: lexicographically smallest between forward and reverse-complement.
 * - Single-stranded (ssDNA, RNA) or protein: strand-preserving canonical form
 *   (with Booth rotation only if circular).
 */
export function canonicalizeSequence(
  seq: string,
  topology: Topology = "circular",
  moleculeType: MoleculeType = "dsDNA"
): {
  canonical: string;
  forwardMinimal: string;
  reverseComplementMinimal?: string;
} {
  const normalized = normalizeSequenceForHash(seq, moleculeType);
  if (!normalized) {
    return { canonical: "", forwardMinimal: "" };
  }

  const isDoubleStranded = moleculeType === "dsDNA";
  const isProtein = moleculeType === "protein";

  if (topology === "circular" && !isProtein) {
    const fwdMin = boothMinimalRotation(normalized);
    if (!isDoubleStranded) {
      return { canonical: fwdMin, forwardMinimal: fwdMin };
    }
    const rc = reverseComplement(normalized, false);
    const rcMin = boothMinimalRotation(rc);
    const canonical = fwdMin <= rcMin ? fwdMin : rcMin;
    return {
      canonical,
      forwardMinimal: fwdMin,
      reverseComplementMinimal: rcMin,
    };
  }

  if (isDoubleStranded) {
    const rc = reverseComplement(normalized, false);
    const canonical = normalized <= rc ? normalized : rc;
    return {
      canonical,
      forwardMinimal: normalized,
      reverseComplementMinimal: rc,
    };
  }

  return { canonical: normalized, forwardMinimal: normalized };
}

// ============================================================================
// Pure-TypeScript Synchronous SHA-256 (Browser + Node + Worker safe)
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Hex(message: string): string {
  const bytes = new TextEncoder().encode(message);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  return Array.from(h)
    .map((x) => x.toString(16).padStart(8, "0"))
    .join("");
}

/**
 * Compute a deterministic canonical sequence hash suitable for duplicate plasmid
 * & sequence detection across rotated origins and reverse complements.
 */
export function canonicalSequenceHash(
  seq: string,
  topology: Topology = "circular",
  moleculeType: MoleculeType = "dsDNA"
): string {
  const { canonical } = canonicalizeSequence(seq, topology, moleculeType);
  if (!canonical) return "";
  const domainTag = `${topology}:${moleculeType}:${canonical.length}:`;
  return `sha256:${sha256Hex(domainTag + canonical)}`;
}
