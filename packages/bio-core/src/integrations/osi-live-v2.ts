/**
 * Canonical `osi-live-v2` wire protocol codec, cryptographic HMAC-SHA256
 * signer/verifier, replay guard, strict loopback enforcement, and
 * bidirectional `Pixelogy <-> pStash` Cloning-to-Gel Verification Loop
 * builders & construct ingestion helpers.
 *
 * Wire-compatible 100% with Pixelogy's `packages/pixelogy-core/src/osi-live-v2.ts`:
 * - Protocol literal: `"osi-live-v2"`
 * - Signing input: `UTF-8("osi-live-v2\n" + canonicalJson(unsignedEnvelope))`
 * - Algorithm: `HMAC-SHA256` with constant-time digest comparison
 * - Replay protection: `(sourceApp, nonce)` TTL cache recorded only post-auth
 * - Loopback-only hosts: `127.0.0.1`, `localhost`, `[::1]`
 * - Port mapping: `pStash :47821`, `Pixelogy :47851`
 */

import { DEFAULT_LADDER_ID, getDnaLadder, type DnaLadder } from "@pstash/bio-data";
import { simulateDigest } from "../enzymes/digest";
import type {
  Construct,
  ConstructGelVerificationSummary,
  GelVerificationVerdict,
} from "../types/construct";
import type { DigestFragment, GelSimulationResult } from "../types/enzymes";

// ===========================================================================
// 1. Protocol Constants, Peer Allowlist, Port Mapping & Typed Errors
// ===========================================================================

export const OSI_LIVE_V2_PROTOCOL = "osi-live-v2" as const;

export const OSI_LIVE_V2_APPS = [
  "pixelogy",
  "flowcyto",
  "pstash",
  "figsmith",
  "sigcurve",
  "openscienceinfra-ios",
] as const;

export type OsiLiveAppId = (typeof OSI_LIVE_V2_APPS)[number];

export const OSI_LIVE_V2_PORTS: Readonly<Record<OsiLiveAppId, number>> = {
  pstash: 47821,
  flowcyto: 47831,
  sigcurve: 47841,
  pixelogy: 47851,
  figsmith: 47871,
  "openscienceinfra-ios": 47881,
};

export const MIN_OSI_HMAC_SECRET_BYTES = 16;
export const DEFAULT_OSI_MAX_AGE_MS = 5 * 60 * 1000;
export const DEFAULT_OSI_MAX_FUTURE_SKEW_MS = 30 * 1000;
export const DEFAULT_OSI_REPLAY_CACHE_MAX = 10_000;

export type OsiLiveErrorCode =
  | "OSI_NON_LOOPBACK_HOST"
  | "OSI_INVALID_ENVELOPE"
  | "OSI_INVALID_SIGNATURE"
  | "OSI_REPLAY_DETECTED"
  | "OSI_EXPIRED_ENVELOPE"
  | "OSI_FUTURE_TIMESTAMP"
  | "OSI_WEAK_SECRET"
  | "OSI_APP_MISMATCH"
  | "OSI_THUMBNAIL_DIGEST_MISMATCH";

export class OsiLiveError extends Error {
  readonly code: OsiLiveErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: OsiLiveErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "OsiLiveError";
    this.code = code;
    this.details = details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const STRICT_RAW_LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])$/i;
const ISO_DATETIME_OFFSET_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const APP_SET = new Set<string>(OSI_LIVE_V2_APPS);
const textEncoder = new TextEncoder();

// ===========================================================================
// 2. Strict Loopback-Only URL Validation
// ===========================================================================

export type LoopbackProtocol = "ws:" | "wss:" | "http:" | "https:";

export interface LoopbackUrlValidationOptions {
  allowedProtocols?: ReadonlyArray<LoopbackProtocol>;
  requirePort?: boolean;
}

export interface ValidatedLoopbackOsiUrl {
  url: URL;
  protocol: LoopbackProtocol;
  host: "127.0.0.1" | "::1" | "localhost";
  port: number | null;
}

const DEFAULT_LOOPBACK_PROTOCOLS: ReadonlyArray<LoopbackProtocol> = [
  "ws:",
  "wss:",
  "http:",
  "https:",
];

/**
 * Strictly validates that a URL targets ONLY a local loopback endpoint
 * (`127.0.0.1`, `::1`, or `localhost`), rejecting all external hosts, LAN IPs,
 * IPv4-mapped IPv6 bypasses, octal/decimal/shortened IPv4 encodings, trailing dots,
 * embedded credentials (`user@host`), port `:0`, control characters, and unsupported schemes.
 */
export function parseLoopbackOsiUrl(
  rawUrl: string,
  options?: LoopbackUrlValidationOptions,
): ValidatedLoopbackOsiUrl | null {
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > 2048) {
    return null;
  }
  if (/[\s\x00-\x1f\x7f]/.test(rawUrl)) {
    return null;
  }

  const allowedProtocols = options?.allowedProtocols ?? DEFAULT_LOOPBACK_PROTOCOLS;

  const schemeMatch = rawUrl.match(/^([a-zA-Z][a-zA-Z0-9+.-]*:)\/\//);
  if (!schemeMatch) {
    return null;
  }
  const rawScheme = schemeMatch[1].toLowerCase() as LoopbackProtocol;
  if (!allowedProtocols.includes(rawScheme)) {
    return null;
  }

  const afterScheme = rawUrl.slice(schemeMatch[0].length);
  const authority = afterScheme.split(/[/?#]/)[0] ?? "";
  if (authority.length === 0 || authority.includes("@") || authority.includes("\\")) {
    return null;
  }

  let rawHostPart = authority;
  let rawPortPart: string | null = null;
  if (authority.startsWith("[")) {
    const closeBracket = authority.indexOf("]");
    if (closeBracket < 0) return null;
    rawHostPart = authority.slice(0, closeBracket + 1);
    const rest = authority.slice(closeBracket + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) return null;
      rawPortPart = rest.slice(1);
    }
  } else {
    const firstColon = authority.indexOf(":");
    if (firstColon >= 0) {
      if (authority.indexOf(":", firstColon + 1) >= 0) return null;
      rawHostPart = authority.slice(0, firstColon);
      rawPortPart = authority.slice(firstColon + 1);
    }
  }

  if (!STRICT_RAW_LOOPBACK_HOST_RE.test(rawHostPart)) {
    return null;
  }

  let validatedPort: number | null = null;
  if (rawPortPart !== null) {
    if (!/^\d{1,5}$/.test(rawPortPart)) {
      return null;
    }
    const portNum = Number(rawPortPart);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
    validatedPort = portNum;
  } else if (options?.requirePort) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }

  if (!allowedProtocols.includes(parsed.protocol as LoopbackProtocol)) {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }

  const parsedHost = parsed.hostname.toLowerCase();
  let normalizedHost: "127.0.0.1" | "::1" | "localhost";
  if (parsedHost === "127.0.0.1") {
    normalizedHost = "127.0.0.1";
  } else if (parsedHost === "localhost") {
    normalizedHost = "localhost";
  } else if (parsedHost === "::1" || parsedHost === "[::1]") {
    normalizedHost = "::1";
  } else {
    return null;
  }

  return {
    url: parsed,
    protocol: parsed.protocol as LoopbackProtocol,
    host: normalizedHost,
    port: validatedPort,
  };
}

export function isLoopbackOsiUrl(
  rawUrl: string,
  options?: LoopbackUrlValidationOptions,
): boolean {
  return parseLoopbackOsiUrl(rawUrl, options) !== null;
}

export function assertLoopbackOsiUrl(
  rawUrl: string,
  options?: LoopbackUrlValidationOptions,
): ValidatedLoopbackOsiUrl {
  const validated = parseLoopbackOsiUrl(rawUrl, options);
  if (!validated) {
    throw new OsiLiveError(
      "OSI_NON_LOOPBACK_HOST",
      `Rejected non-loopback or malformed OSI endpoint URL "${rawUrl}". Only strict loopback hosts (127.0.0.1, ::1, localhost) are permitted.`,
      { url: rawUrl },
    );
  }
  return validated;
}

export function buildLoopbackAppWsUrl(
  app: OsiLiveAppId,
  host: "127.0.0.1" | "localhost" | "::1" = "127.0.0.1",
  portOverride?: number,
): string {
  const port = portOverride ?? OSI_LIVE_V2_PORTS[app];
  const hostLiteral = host === "::1" ? "[::1]" : host;
  const candidate = `ws://${hostLiteral}:${port}`;
  assertLoopbackOsiUrl(candidate, { allowedProtocols: ["ws:"], requirePort: true });
  return candidate;
}

// ===========================================================================
// 3. RFC 8785 Canonical JSON + Pure-TS SHA-256 + RFC 2104 HMAC-SHA256
// ===========================================================================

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

const SHA256_H_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function osiSha256Bytes(input: string | Uint8Array): Uint8Array {
  const data = typeof input === "string" ? textEncoder.encode(input) : input;
  const bitLenHi = Math.floor((data.length * 8) / 0x100000000);
  const bitLenLo = (data.length * 8) >>> 0;

  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[data.length] = 0x80;

  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  const H = new Uint32Array(SHA256_H_INIT);
  const W = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = W[i - 15];
      const w2 = W[i - 2];
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }

    let a = H[0];
    let b = H[1];
    let c = H[2];
    let d = H[3];
    let e = H[4];
    let f = H[5];
    let g = H[6];
    let h = H[7];

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + W[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i += 1) {
    outView.setUint32(i * 4, H[i], false);
  }
  return out;
}

export function osiSha256Hex(input: string | Uint8Array): string {
  return bytesToHex(osiSha256Bytes(input));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64url");
  }
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function osiBase64ToBytes(b64: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, "");
  if (
    cleaned.length === 0 ||
    cleaned.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)
  ) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", "Invalid base64 payload encoding.");
  }
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(cleaned, "base64"));
  }
  const bin = atob(cleaned);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function hasLoneUtf16Surrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministic RFC 8785 (JCS) canonical JSON stringification matching Pixelogy's
 * `canonicalJson` byte-for-byte.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new OsiLiveError(
        "OSI_INVALID_ENVELOPE",
        "RFC 8785 canonicalJson forbids NaN and Infinity.",
      );
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") {
    if (hasLoneUtf16Surrogate(value)) {
      throw new OsiLiveError(
        "OSI_INVALID_ENVELOPE",
        "RFC 8785 canonicalJson forbids unpaired UTF-16 surrogates.",
      );
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = new Array<string>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      if (value[i] === undefined) {
        throw new OsiLiveError(
          "OSI_INVALID_ENVELOPE",
          `RFC 8785 canonicalJson forbids undefined array element at index ${i}.`,
        );
      }
      items[i] = canonicalJson(value[i]);
    }
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const parts: string[] = [];
    for (const key of keys) {
      if (hasLoneUtf16Surrogate(key)) {
        throw new OsiLiveError(
          "OSI_INVALID_ENVELOPE",
          "RFC 8785 canonicalJson forbids unpaired UTF-16 surrogates in object keys.",
        );
      }
      const v = obj[key];
      if (v === undefined) continue;
      parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new OsiLiveError(
    "OSI_INVALID_ENVELOPE",
    `RFC 8785 canonicalJson cannot serialize value of type "${typeof value}".`,
  );
}

/**
 * Pure-TS RFC 2104 HMAC-SHA256 fallback (exact parity with WebCrypto & Rust `sha2`).
 */
export function hmacSha256BytesSync(
  secretBytes: Uint8Array,
  messageBytes: Uint8Array,
): Uint8Array {
  const blockSize = 64;
  const keyBlock = new Uint8Array(blockSize);
  if (secretBytes.byteLength > blockSize) {
    keyBlock.set(osiSha256Bytes(secretBytes));
  } else {
    keyBlock.set(secretBytes);
  }

  const ipad = new Uint8Array(blockSize + messageBytes.byteLength);
  const opad = new Uint8Array(blockSize + 32);
  for (let i = 0; i < blockSize; i += 1) {
    ipad[i] = keyBlock[i] ^ 0x36;
    opad[i] = keyBlock[i] ^ 0x5c;
  }
  ipad.set(messageBytes, blockSize);
  const innerHash = osiSha256Bytes(ipad);
  opad.set(innerHash, blockSize);
  return osiSha256Bytes(opad);
}

async function computeHmacSha256Bytes(
  secretBytes: Uint8Array,
  messageBytes: Uint8Array,
): Promise<Uint8Array> {
  if (typeof globalThis.crypto?.subtle?.importKey === "function") {
    try {
      const keyCopy = new Uint8Array(secretBytes.byteLength);
      keyCopy.set(secretBytes);
      const msgCopy = new Uint8Array(messageBytes.byteLength);
      msgCopy.set(messageBytes);
      const key = await globalThis.crypto.subtle.importKey(
        "raw",
        keyCopy,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sigBuf = await globalThis.crypto.subtle.sign("HMAC", key, msgCopy);
      return new Uint8Array(sigBuf);
    } catch {
      // Fall through to pure-TS RFC 2104 HMAC-SHA256
    }
  }
  return hmacSha256BytesSync(secretBytes, messageBytes);
}

function toSecretBytes(secret: string | Uint8Array): Uint8Array {
  const bytes = typeof secret === "string" ? textEncoder.encode(secret) : secret;
  if (bytes.byteLength < MIN_OSI_HMAC_SECRET_BYTES) {
    throw new OsiLiveError(
      "OSI_WEAK_SECRET",
      `OSI HMAC secret must be at least ${MIN_OSI_HMAC_SECRET_BYTES} bytes; received ${bytes.byteLength} bytes.`,
    );
  }
  return bytes;
}

/**
 * Generates a cryptographically random URL-safe replay-protection nonce.
 */
export function generateOsiNonce(byteLength = 24): string {
  const len = Math.max(12, Math.min(64, Math.floor(byteLength)));
  const bytes = new Uint8Array(len);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
    return bytesToBase64Url(bytes);
  }
  const fallback = osiSha256Bytes(`osi-live-v2-nonce:${Date.now()}:${Math.random()}`);
  return bytesToBase64Url(fallback.subarray(0, len));
}

/**
 * Constant-time byte-buffer equality check (zero early exits on byte mismatch).
 */
export function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

// ===========================================================================
// 4. Pixelogy <-> pStash Wire Schemas (`osi-live-v2`)
// ===========================================================================

export type PStashExpectedAssayKind =
  | "restriction_digest"
  | "colony_pcr"
  | "uncut_control"
  | "negative_control"
  | "ladder";

export interface PStashExpectedLaneV2 {
  laneIndex: number;
  constructId: string;
  constructName: string;
  assayKind: PStashExpectedAssayKind;
  enzymes?: string[];
  expectedFragmentsBp: number[];
  expectedTotalSizeBp?: number;
  tolerancePct?: number;
  isUncutControl: boolean;
}

export interface PStashExpectedDigestV2 {
  kind: "pstash.expected_digest.v2";
  assayId: string;
  studyTitle: string;
  gelPercentAgarose?: number;
  tolerancePct: number;
  minPeakSnr: number;
  lanes: PStashExpectedLaneV2[];
}

export type GelLaneVerdict = GelVerificationVerdict;

export interface GelMatchedBandV2 {
  expectedBp: number;
  observedBp: number;
  residualBp: number;
  errorPct: number;
}

export interface GelPartialDigestBandV2 {
  observedBp: number;
  constituentFragmentsBp: number[];
  expectedSumBp: number;
  residualBp: number;
  errorPct: number;
}

export interface PixelogyGelLaneVerdictV2 {
  laneIndex: number;
  constructId: string;
  constructName: string;
  assayKind: PStashExpectedAssayKind;
  verdict: GelLaneVerdict;
  reason: string;
  expectedFragmentsBp: number[];
  observedFragmentsBp: number[];
  matchedBands: GelMatchedBandV2[];
  partialDigestBands: GelPartialDigestBandV2[];
  missingFragmentsBp: number[];
  unexpectedFragmentsBp: number[];
  maxAbsResidualBp: number;
  meanAbsResidualBp: number;
  maxAbsErrorPct: number;
  uncutControlDetected: boolean;
}

export interface VerifiedThumbnailPayloadV2 {
  mimeType: "image/png" | "image/webp" | "image/svg+xml";
  widthPx: number;
  heightPx: number;
  sha256: string;
  dataBase64: string;
}

export interface PixelogyGelVerificationV2 {
  kind: "pixelogy.gel_verification.v2";
  assayId: string;
  rawGelSha256: string;
  calibrationR2: number;
  overallVerdict: GelLaneVerdict;
  verifiedAtIso: string;
  lanes: PixelogyGelLaneVerdictV2[];
  thumbnail: VerifiedThumbnailPayloadV2;
}

export type OsiLivePStashPayloadV2 =
  | PStashExpectedDigestV2
  | PixelogyGelVerificationV2;

export interface OsiLiveGenericPayloadV2 {
  kind: string;
  [key: string]: unknown;
}

export type OsiLivePayloadV2 = OsiLivePStashPayloadV2 | OsiLiveGenericPayloadV2;

export interface OsiSignedEnvelopeV2<
  TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2,
> {
  protocol: typeof OSI_LIVE_V2_PROTOCOL;
  envelopeId: string;
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  messageType: TPayload["kind"];
  sentAtIso: string;
  nonce: string;
  seq?: number;
  payload: TPayload;
  hmacAlg: "HMAC-SHA256";
  hmacSha256: string;
}

export interface OsiLiveAckV2 {
  protocol: typeof OSI_LIVE_V2_PROTOCOL;
  kind: "osi.ack.v2";
  ok: boolean;
  envelopeId?: string;
  messageType?: string;
  sourceApp?: OsiLiveAppId;
  targetApp?: OsiLiveAppId;
  code?: OsiLiveErrorCode | string;
  error?: string;
  receivedAtMs: number;
}

// ===========================================================================
// 5. Strict Runtime Schema Validators (Zero-Dependency Parity with Pixelogy)
// ===========================================================================

const ASSAY_KIND_SET = new Set<string>([
  "restriction_digest",
  "colony_pcr",
  "uncut_control",
  "negative_control",
  "ladder",
]);
const VERDICT_SET = new Set<string>(["PASS", "PARTIAL_DIGEST", "FAIL"]);
const THUMB_MIME_SET = new Set<string>(["image/png", "image/webp", "image/svg+xml"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertNonEmptyString(v: unknown, path: string): string {
  if (typeof v !== "string" || v.length === 0) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", `${path} must be a non-empty string.`);
  }
  return v;
}

function assertPositiveFinite(v: unknown, path: string, max?: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", `${path} must be a positive finite number.`);
  }
  if (max !== undefined && v > max) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", `${path} must be <= ${max}.`);
  }
  return v;
}

function assertNonNegativeFinite(v: unknown, path: string, max?: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `${path} must be a non-negative finite number.`,
    );
  }
  if (max !== undefined && v > max) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", `${path} must be <= ${max}.`);
  }
  return v;
}

function assertPositiveInt(v: unknown, path: string): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", `${path} must be a positive integer.`);
  }
  return v;
}

function assertPositiveNumberArray(v: unknown, path: string): number[] {
  if (!Array.isArray(v)) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", `${path} must be an array.`);
  }
  return v.map((item, idx) => assertPositiveFinite(item, `${path}[${idx}]`));
}

export function validatePStashExpectedDigestV2(raw: unknown): PStashExpectedDigestV2 {
  if (!isPlainObject(raw)) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", "PStashExpectedDigestV2 must be an object.");
  }
  if (raw.kind !== "pstash.expected_digest.v2") {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `Expected kind "pstash.expected_digest.v2", received "${String(raw.kind)}".`,
    );
  }
  const assayId = assertNonEmptyString(raw.assayId, "assayId");
  const studyTitle = assertNonEmptyString(raw.studyTitle, "studyTitle");
  const gelPercentAgarose =
    raw.gelPercentAgarose !== undefined
      ? assertPositiveFinite(raw.gelPercentAgarose, "gelPercentAgarose", 20)
      : undefined;
  const tolerancePct =
    raw.tolerancePct !== undefined
      ? assertPositiveFinite(raw.tolerancePct, "tolerancePct", 50)
      : 6;
  const minPeakSnr =
    raw.minPeakSnr !== undefined
      ? assertPositiveFinite(raw.minPeakSnr, "minPeakSnr")
      : 3.5;

  if (!Array.isArray(raw.lanes) || raw.lanes.length === 0) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", "lanes must contain at least 1 lane.");
  }

  const seenLaneIndices = new Set<number>();
  const lanes: PStashExpectedLaneV2[] = raw.lanes.map((laneRaw, i) => {
    if (!isPlainObject(laneRaw)) {
      throw new OsiLiveError("OSI_INVALID_ENVELOPE", `lanes[${i}] must be an object.`);
    }
    const laneIndex = assertPositiveInt(laneRaw.laneIndex, `lanes[${i}].laneIndex`);
    if (seenLaneIndices.has(laneIndex)) {
      throw new OsiLiveError(
        "OSI_INVALID_ENVELOPE",
        `Duplicate laneIndex ${laneIndex} in PStashExpectedDigestV2.`,
      );
    }
    seenLaneIndices.add(laneIndex);

    const constructId = assertNonEmptyString(laneRaw.constructId, `lanes[${i}].constructId`);
    const constructName = assertNonEmptyString(
      laneRaw.constructName,
      `lanes[${i}].constructName`,
    );
    if (typeof laneRaw.assayKind !== "string" || !ASSAY_KIND_SET.has(laneRaw.assayKind)) {
      throw new OsiLiveError(
        "OSI_INVALID_ENVELOPE",
        `lanes[${i}].assayKind "${String(laneRaw.assayKind)}" is invalid.`,
      );
    }
    const assayKind = laneRaw.assayKind as PStashExpectedAssayKind;

    let enzymes: string[] | undefined;
    if (laneRaw.enzymes !== undefined) {
      if (!Array.isArray(laneRaw.enzymes)) {
        throw new OsiLiveError("OSI_INVALID_ENVELOPE", `lanes[${i}].enzymes must be an array.`);
      }
      enzymes = laneRaw.enzymes.map((e, j) =>
        assertNonEmptyString(e, `lanes[${i}].enzymes[${j}]`),
      );
    }

    const expectedFragmentsBp =
      laneRaw.expectedFragmentsBp !== undefined
        ? assertPositiveNumberArray(
            laneRaw.expectedFragmentsBp,
            `lanes[${i}].expectedFragmentsBp`,
          )
        : [];
    const expectedTotalSizeBp =
      laneRaw.expectedTotalSizeBp !== undefined
        ? assertPositiveFinite(
            laneRaw.expectedTotalSizeBp,
            `lanes[${i}].expectedTotalSizeBp`,
          )
        : undefined;
    const laneTol =
      laneRaw.tolerancePct !== undefined
        ? assertPositiveFinite(laneRaw.tolerancePct, `lanes[${i}].tolerancePct`, 50)
        : undefined;
    const isUncutControl =
      laneRaw.isUncutControl !== undefined ? Boolean(laneRaw.isUncutControl) : false;
    if (
      laneRaw.isUncutControl !== undefined &&
      typeof laneRaw.isUncutControl !== "boolean"
    ) {
      throw new OsiLiveError(
        "OSI_INVALID_ENVELOPE",
        `lanes[${i}].isUncutControl must be a boolean.`,
      );
    }

    return {
      laneIndex,
      constructId,
      constructName,
      assayKind,
      ...(enzymes !== undefined ? { enzymes } : {}),
      expectedFragmentsBp,
      ...(expectedTotalSizeBp !== undefined ? { expectedTotalSizeBp } : {}),
      ...(laneTol !== undefined ? { tolerancePct: laneTol } : {}),
      isUncutControl,
    };
  });

  return {
    kind: "pstash.expected_digest.v2",
    assayId,
    studyTitle,
    ...(gelPercentAgarose !== undefined ? { gelPercentAgarose } : {}),
    tolerancePct,
    minPeakSnr,
    lanes,
  };
}

export function validatePixelogyGelVerificationV2(
  raw: unknown,
  options?: { verifyThumbnailDigest?: boolean },
): PixelogyGelVerificationV2 {
  if (!isPlainObject(raw)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "PixelogyGelVerificationV2 must be an object.",
    );
  }
  if (raw.kind !== "pixelogy.gel_verification.v2") {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `Expected kind "pixelogy.gel_verification.v2", received "${String(raw.kind)}".`,
    );
  }
  const assayId = assertNonEmptyString(raw.assayId, "assayId");
  const rawGelSha256 = assertNonEmptyString(raw.rawGelSha256, "rawGelSha256");
  if (!SHA256_HEX_RE.test(rawGelSha256)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "rawGelSha256 must be a 64-character lowercase hex SHA-256 digest.",
    );
  }
  const calibrationR2 = assertNonNegativeFinite(raw.calibrationR2, "calibrationR2", 1);
  if (typeof raw.overallVerdict !== "string" || !VERDICT_SET.has(raw.overallVerdict)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `overallVerdict "${String(raw.overallVerdict)}" is invalid.`,
    );
  }
  const overallVerdict = raw.overallVerdict as GelLaneVerdict;
  const verifiedAtIso = assertNonEmptyString(raw.verifiedAtIso, "verifiedAtIso");
  if (!ISO_DATETIME_OFFSET_RE.test(verifiedAtIso) || !Number.isFinite(Date.parse(verifiedAtIso))) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `verifiedAtIso "${verifiedAtIso}" must be a valid ISO-8601 datetime with timezone offset.`,
    );
  }

  if (!Array.isArray(raw.lanes) || raw.lanes.length === 0) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", "lanes must contain at least 1 lane.");
  }

  const lanes: PixelogyGelLaneVerdictV2[] = raw.lanes.map((laneRaw, i) => {
    if (!isPlainObject(laneRaw)) {
      throw new OsiLiveError("OSI_INVALID_ENVELOPE", `lanes[${i}] must be an object.`);
    }
    const laneIndex = assertPositiveInt(laneRaw.laneIndex, `lanes[${i}].laneIndex`);
    const constructId = assertNonEmptyString(laneRaw.constructId, `lanes[${i}].constructId`);
    const constructName = assertNonEmptyString(
      laneRaw.constructName,
      `lanes[${i}].constructName`,
    );
    if (typeof laneRaw.assayKind !== "string" || !ASSAY_KIND_SET.has(laneRaw.assayKind)) {
      throw new OsiLiveError("OSI_INVALID_ENVELOPE", `lanes[${i}].assayKind is invalid.`);
    }
    if (typeof laneRaw.verdict !== "string" || !VERDICT_SET.has(laneRaw.verdict)) {
      throw new OsiLiveError("OSI_INVALID_ENVELOPE", `lanes[${i}].verdict is invalid.`);
    }
    const reason = assertNonEmptyString(laneRaw.reason, `lanes[${i}].reason`);
    const expectedFragmentsBp = assertPositiveNumberArray(
      laneRaw.expectedFragmentsBp,
      `lanes[${i}].expectedFragmentsBp`,
    );
    const observedFragmentsBp = assertPositiveNumberArray(
      laneRaw.observedFragmentsBp,
      `lanes[${i}].observedFragmentsBp`,
    );
    const missingFragmentsBp = assertPositiveNumberArray(
      laneRaw.missingFragmentsBp,
      `lanes[${i}].missingFragmentsBp`,
    );
    const unexpectedFragmentsBp = assertPositiveNumberArray(
      laneRaw.unexpectedFragmentsBp,
      `lanes[${i}].unexpectedFragmentsBp`,
    );

    if (!Array.isArray(laneRaw.matchedBands)) {
      throw new OsiLiveError("OSI_INVALID_ENVELOPE", `lanes[${i}].matchedBands must be an array.`);
    }
    const matchedBands: GelMatchedBandV2[] = laneRaw.matchedBands.map((b, j) => {
      if (!isPlainObject(b)) {
        throw new OsiLiveError(
          "OSI_INVALID_ENVELOPE",
          `lanes[${i}].matchedBands[${j}] must be an object.`,
        );
      }
      if (
        typeof b.residualBp !== "number" ||
        !Number.isFinite(b.residualBp) ||
        typeof b.errorPct !== "number" ||
        !Number.isFinite(b.errorPct)
      ) {
        throw new OsiLiveError(
          "OSI_INVALID_ENVELOPE",
          `lanes[${i}].matchedBands[${j}] residualBp/errorPct must be finite numbers.`,
        );
      }
      return {
        expectedBp: assertPositiveFinite(b.expectedBp, `lanes[${i}].matchedBands[${j}].expectedBp`),
        observedBp: assertPositiveFinite(b.observedBp, `lanes[${i}].matchedBands[${j}].observedBp`),
        residualBp: b.residualBp,
        errorPct: b.errorPct,
      };
    });

    if (!Array.isArray(laneRaw.partialDigestBands)) {
      throw new OsiLiveError(
        "OSI_INVALID_ENVELOPE",
        `lanes[${i}].partialDigestBands must be an array.`,
      );
    }
    const partialDigestBands: GelPartialDigestBandV2[] = laneRaw.partialDigestBands.map((b, j) => {
      if (!isPlainObject(b)) {
        throw new OsiLiveError(
          "OSI_INVALID_ENVELOPE",
          `lanes[${i}].partialDigestBands[${j}] must be an object.`,
        );
      }
      const constituents = assertPositiveNumberArray(
        b.constituentFragmentsBp,
        `lanes[${i}].partialDigestBands[${j}].constituentFragmentsBp`,
      );
      if (constituents.length < 2) {
        throw new OsiLiveError(
          "OSI_INVALID_ENVELOPE",
          `lanes[${i}].partialDigestBands[${j}].constituentFragmentsBp requires >= 2 fragments.`,
        );
      }
      if (
        typeof b.residualBp !== "number" ||
        !Number.isFinite(b.residualBp) ||
        typeof b.errorPct !== "number" ||
        !Number.isFinite(b.errorPct)
      ) {
        throw new OsiLiveError(
          "OSI_INVALID_ENVELOPE",
          `lanes[${i}].partialDigestBands[${j}] residualBp/errorPct must be finite numbers.`,
        );
      }
      return {
        observedBp: assertPositiveFinite(
          b.observedBp,
          `lanes[${i}].partialDigestBands[${j}].observedBp`,
        ),
        constituentFragmentsBp: constituents,
        expectedSumBp: assertPositiveFinite(
          b.expectedSumBp,
          `lanes[${i}].partialDigestBands[${j}].expectedSumBp`,
        ),
        residualBp: b.residualBp,
        errorPct: b.errorPct,
      };
    });

    if (typeof laneRaw.uncutControlDetected !== "boolean") {
      throw new OsiLiveError(
        "OSI_INVALID_ENVELOPE",
        `lanes[${i}].uncutControlDetected must be a boolean.`,
      );
    }

    return {
      laneIndex,
      constructId,
      constructName,
      assayKind: laneRaw.assayKind as PStashExpectedAssayKind,
      verdict: laneRaw.verdict as GelLaneVerdict,
      reason,
      expectedFragmentsBp,
      observedFragmentsBp,
      matchedBands,
      partialDigestBands,
      missingFragmentsBp,
      unexpectedFragmentsBp,
      maxAbsResidualBp: assertNonNegativeFinite(
        laneRaw.maxAbsResidualBp,
        `lanes[${i}].maxAbsResidualBp`,
      ),
      meanAbsResidualBp: assertNonNegativeFinite(
        laneRaw.meanAbsResidualBp,
        `lanes[${i}].meanAbsResidualBp`,
      ),
      maxAbsErrorPct: assertNonNegativeFinite(
        laneRaw.maxAbsErrorPct,
        `lanes[${i}].maxAbsErrorPct`,
      ),
      uncutControlDetected: laneRaw.uncutControlDetected,
    };
  });

  if (!isPlainObject(raw.thumbnail)) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", "thumbnail must be an object.");
  }
  const thumbRaw = raw.thumbnail;
  if (typeof thumbRaw.mimeType !== "string" || !THUMB_MIME_SET.has(thumbRaw.mimeType)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `thumbnail.mimeType "${String(thumbRaw.mimeType)}" is invalid.`,
    );
  }
  const thumbSha256 = assertNonEmptyString(thumbRaw.sha256, "thumbnail.sha256");
  if (!SHA256_HEX_RE.test(thumbSha256)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "thumbnail.sha256 must be a 64-character lowercase hex SHA-256 digest.",
    );
  }
  const dataBase64 = assertNonEmptyString(thumbRaw.dataBase64, "thumbnail.dataBase64");
  if (dataBase64.length > 2_000_000) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "thumbnail.dataBase64 exceeds 2,000,000 character limit.",
    );
  }

  const thumbnail: VerifiedThumbnailPayloadV2 = {
    mimeType: thumbRaw.mimeType as VerifiedThumbnailPayloadV2["mimeType"],
    widthPx: assertPositiveInt(thumbRaw.widthPx, "thumbnail.widthPx"),
    heightPx: assertPositiveInt(thumbRaw.heightPx, "thumbnail.heightPx"),
    sha256: thumbSha256,
    dataBase64,
  };

  if (options?.verifyThumbnailDigest) {
    const thumbBytes = osiBase64ToBytes(thumbnail.dataBase64);
    const computedBytes = osiSha256Bytes(thumbBytes);
    const expectedBytes = hexToBytes(thumbnail.sha256);
    if (!expectedBytes || !constantTimeEqualBytes(computedBytes, expectedBytes)) {
      throw new OsiLiveError(
        "OSI_THUMBNAIL_DIGEST_MISMATCH",
        `Gel thumbnail SHA-256 mismatch: expected ${thumbnail.sha256}, computed ${bytesToHex(computedBytes)}.`,
      );
    }
  }

  return {
    kind: "pixelogy.gel_verification.v2",
    assayId,
    rawGelSha256,
    calibrationR2,
    overallVerdict,
    verifiedAtIso,
    lanes,
    thumbnail,
  };
}

// ===========================================================================
// 6. Replay Guard + HMAC-SHA256 Envelope Signing & Constant-Time Verification
// ===========================================================================

export class OsiReplayGuard {
  private readonly seen = new Map<string, number>();
  private readonly maxAgeMs: number;
  private readonly maxEntries: number;

  constructor(options?: { maxAgeMs?: number; maxEntries?: number }) {
    this.maxAgeMs = options?.maxAgeMs ?? DEFAULT_OSI_MAX_AGE_MS;
    this.maxEntries = options?.maxEntries ?? DEFAULT_OSI_REPLAY_CACHE_MAX;
  }

  get size(): number {
    return this.seen.size;
  }

  prune(nowMs = Date.now()): number {
    let removed = 0;
    for (const [key, expiresAt] of this.seen.entries()) {
      if (expiresAt <= nowMs) {
        this.seen.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  hasSeen(sourceApp: OsiLiveAppId, nonce: string, nowMs = Date.now()): boolean {
    const key = `${sourceApp}:${nonce}`;
    const expiresAt = this.seen.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt <= nowMs) {
      this.seen.delete(key);
      return false;
    }
    return true;
  }

  record(sourceApp: OsiLiveAppId, nonce: string, nowMs = Date.now()): void {
    this.prune(nowMs);
    const key = `${sourceApp}:${nonce}`;
    const existing = this.seen.get(key);
    if (existing !== undefined && existing > nowMs) {
      throw new OsiLiveError(
        "OSI_REPLAY_DETECTED",
        `Replayed OSI nonce detected for sourceApp="${sourceApp}".`,
        { sourceApp, nonce },
      );
    }
    while (this.seen.size >= this.maxEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.seen.delete(oldestKey);
    }
    this.seen.set(key, nowMs + this.maxAgeMs);
  }

  clear(): void {
    this.seen.clear();
  }
}

export interface SignOsiEnvelopeInput<TPayload extends OsiLivePayloadV2> {
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  payload: TPayload;
  envelopeId?: string;
  sentAtIso?: string;
  nonce?: string;
  seq?: number;
}

function normalizeKnownPayload<TPayload extends OsiLivePayloadV2>(
  payload: TPayload,
): TPayload {
  if (!isPlainObject(payload) || typeof payload.kind !== "string" || payload.kind.length === 0) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", "payload.kind must be a non-empty string.");
  }
  if (payload.kind === "pstash.expected_digest.v2") {
    return validatePStashExpectedDigestV2(payload) as unknown as TPayload;
  }
  if (payload.kind === "pixelogy.gel_verification.v2") {
    return validatePixelogyGelVerificationV2(payload) as unknown as TPayload;
  }
  return payload;
}

function buildEnvelopeSigningInput(unsigned: {
  protocol: typeof OSI_LIVE_V2_PROTOCOL;
  envelopeId: string;
  sourceApp: OsiLiveAppId;
  targetApp: OsiLiveAppId;
  messageType: string;
  sentAtIso: string;
  nonce: string;
  seq?: number;
  payload: OsiLivePayloadV2;
}): Uint8Array {
  const canonical = canonicalJson(unsigned);
  return textEncoder.encode(`${OSI_LIVE_V2_PROTOCOL}\n${canonical}`);
}

export function isOsiLiveV2Frame(value: unknown): value is OsiSignedEnvelopeV2 {
  return (
    isPlainObject(value) &&
    value.protocol === OSI_LIVE_V2_PROTOCOL &&
    typeof value.hmacSha256 === "string" &&
    typeof value.messageType === "string" &&
    isPlainObject(value.payload)
  );
}

export function isOsiLiveAckV2(value: unknown): value is OsiLiveAckV2 {
  return (
    isPlainObject(value) &&
    value.protocol === OSI_LIVE_V2_PROTOCOL &&
    value.kind === "osi.ack.v2" &&
    typeof value.ok === "boolean"
  );
}

/**
 * Signs a typed `osi-live-v2` payload with HMAC-SHA256 over its RFC 8785 canonical JSON
 * representation, attaching a replay-protection nonce and ISO-8601 timestamp.
 */
export async function signOsiEnvelope<TPayload extends OsiLivePayloadV2>(
  input: SignOsiEnvelopeInput<TPayload>,
  secret: string | Uint8Array,
): Promise<OsiSignedEnvelopeV2<TPayload>> {
  const secretBytes = toSecretBytes(secret);
  if (!APP_SET.has(input.sourceApp) || !APP_SET.has(input.targetApp)) {
    throw new OsiLiveError(
      "OSI_APP_MISMATCH",
      `Unsupported OSI app identifier: sourceApp="${String(input.sourceApp)}", targetApp="${String(input.targetApp)}".`,
    );
  }
  if (input.sourceApp === input.targetApp) {
    throw new OsiLiveError(
      "OSI_APP_MISMATCH",
      `sourceApp and targetApp must differ; both were "${input.sourceApp}".`,
    );
  }

  const normalizedPayload = normalizeKnownPayload(input.payload);
  const nonce = input.nonce ?? generateOsiNonce(24);
  if (!NONCE_RE.test(nonce)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "OSI nonce must be 16..128 URL-safe base64/alphanumeric characters.",
    );
  }

  const sentAtIso = input.sentAtIso ?? new Date().toISOString();
  if (!ISO_DATETIME_OFFSET_RE.test(sentAtIso) || !Number.isFinite(Date.parse(sentAtIso))) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `sentAtIso "${sentAtIso}" must be a valid ISO-8601 timestamp with timezone offset.`,
    );
  }

  const envelopeId =
    input.envelopeId ?? `osi_${Date.now().toString(36)}_${generateOsiNonce(12)}`;
  if (envelopeId.length === 0 || envelopeId.length > 128) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "envelopeId must be 1..128 characters.",
    );
  }

  if (input.seq !== undefined && (!Number.isInteger(input.seq) || input.seq < 0)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "seq must be a non-negative integer.",
    );
  }

  const unsigned = {
    protocol: OSI_LIVE_V2_PROTOCOL,
    envelopeId,
    sourceApp: input.sourceApp,
    targetApp: input.targetApp,
    messageType: normalizedPayload.kind,
    sentAtIso,
    nonce,
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
    payload: normalizedPayload,
  };

  const signingBytes = buildEnvelopeSigningInput(unsigned);
  const macBytes = await computeHmacSha256Bytes(secretBytes, signingBytes);
  const hmacSha256 = bytesToHex(macBytes);

  return {
    ...unsigned,
    hmacAlg: "HMAC-SHA256",
    hmacSha256,
  } as OsiSignedEnvelopeV2<TPayload>;
}

export interface VerifyOsiEnvelopeOptions {
  replayGuard?: OsiReplayGuard;
  nowMs?: number;
  maxAgeMs?: number;
  maxFutureSkewMs?: number;
  expectedSourceApp?: OsiLiveAppId;
  expectedTargetApp?: OsiLiveAppId;
  originUrl?: string;
}

export interface VerifiedOsiEnvelopeResult<
  TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2,
> {
  valid: true;
  envelope: OsiSignedEnvelopeV2<TPayload>;
  verifiedAtMs: number;
}

/**
 * Verifies an inbound `osi-live-v2` signed envelope using constant-time HMAC-SHA256
 * comparison, clock-skew / TTL bounds, optional loopback origin check, and replay-nonce
 * rejection. Nonces are recorded ONLY after cryptographic authentication succeeds.
 */
export async function verifyOsiEnvelope<
  TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2,
>(
  rawEnvelope: unknown,
  secret: string | Uint8Array,
  options?: VerifyOsiEnvelopeOptions,
): Promise<VerifiedOsiEnvelopeResult<TPayload>> {
  const secretBytes = toSecretBytes(secret);

  if (options?.originUrl !== undefined) {
    assertLoopbackOsiUrl(options.originUrl);
  }

  if (!isPlainObject(rawEnvelope)) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", "osi-live-v2 envelope must be an object.");
  }
  if (rawEnvelope.protocol !== OSI_LIVE_V2_PROTOCOL) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `Expected protocol "${OSI_LIVE_V2_PROTOCOL}", received "${String(rawEnvelope.protocol)}".`,
    );
  }
  const envelopeId = assertNonEmptyString(rawEnvelope.envelopeId, "envelopeId");
  if (envelopeId.length > 128) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", "envelopeId exceeds 128 characters.");
  }
  if (typeof rawEnvelope.sourceApp !== "string" || !APP_SET.has(rawEnvelope.sourceApp)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `Invalid sourceApp "${String(rawEnvelope.sourceApp)}".`,
    );
  }
  if (typeof rawEnvelope.targetApp !== "string" || !APP_SET.has(rawEnvelope.targetApp)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `Invalid targetApp "${String(rawEnvelope.targetApp)}".`,
    );
  }
  const sourceApp = rawEnvelope.sourceApp as OsiLiveAppId;
  const targetApp = rawEnvelope.targetApp as OsiLiveAppId;
  if (sourceApp === targetApp) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "sourceApp and targetApp must differ to prevent reflection attacks.",
    );
  }

  const messageType = assertNonEmptyString(rawEnvelope.messageType, "messageType");
  const sentAtIso = assertNonEmptyString(rawEnvelope.sentAtIso, "sentAtIso");
  if (!ISO_DATETIME_OFFSET_RE.test(sentAtIso)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `Invalid sentAtIso timestamp "${sentAtIso}".`,
    );
  }
  const nonce = assertNonEmptyString(rawEnvelope.nonce, "nonce");
  if (!NONCE_RE.test(nonce)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "OSI nonce must be 16..128 URL-safe base64/alphanumeric characters.",
    );
  }
  let seq: number | undefined;
  if (rawEnvelope.seq !== undefined) {
    if (typeof rawEnvelope.seq !== "number" || !Number.isInteger(rawEnvelope.seq) || rawEnvelope.seq < 0) {
      throw new OsiLiveError("OSI_INVALID_ENVELOPE", "seq must be a non-negative integer.");
    }
    seq = rawEnvelope.seq;
  }

  if (rawEnvelope.hmacAlg !== "HMAC-SHA256") {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `Unsupported hmacAlg "${String(rawEnvelope.hmacAlg)}"; expected "HMAC-SHA256".`,
    );
  }
  const hmacSha256 = assertNonEmptyString(rawEnvelope.hmacSha256, "hmacSha256");
  if (!SHA256_HEX_RE.test(hmacSha256)) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      "hmacSha256 must be a 64-character lowercase hex SHA-256 digest.",
    );
  }

  const normalizedPayload = normalizeKnownPayload(rawEnvelope.payload as OsiLivePayloadV2);
  if (messageType !== normalizedPayload.kind) {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `messageType "${messageType}" does not match payload.kind "${normalizedPayload.kind}".`,
    );
  }

  if (options?.expectedSourceApp && sourceApp !== options.expectedSourceApp) {
    throw new OsiLiveError(
      "OSI_APP_MISMATCH",
      `Expected sourceApp="${options.expectedSourceApp}", received "${sourceApp}".`,
    );
  }
  if (options?.expectedTargetApp && targetApp !== options.expectedTargetApp) {
    throw new OsiLiveError(
      "OSI_APP_MISMATCH",
      `Expected targetApp="${options.expectedTargetApp}", received "${targetApp}".`,
    );
  }

  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_OSI_MAX_AGE_MS;
  const maxFutureSkewMs = options?.maxFutureSkewMs ?? DEFAULT_OSI_MAX_FUTURE_SKEW_MS;
  const sentAtMs = Date.parse(sentAtIso);
  if (!Number.isFinite(sentAtMs)) {
    throw new OsiLiveError("OSI_INVALID_ENVELOPE", `Invalid sentAtIso timestamp "${sentAtIso}".`);
  }
  if (nowMs - sentAtMs > maxAgeMs) {
    throw new OsiLiveError(
      "OSI_EXPIRED_ENVELOPE",
      `OSI envelope expired (${Math.round((nowMs - sentAtMs) / 1000)}s old; limit ${Math.round(maxAgeMs / 1000)}s).`,
    );
  }
  if (sentAtMs - nowMs > maxFutureSkewMs) {
    throw new OsiLiveError(
      "OSI_FUTURE_TIMESTAMP",
      `OSI envelope timestamp is ${Math.round((sentAtMs - nowMs) / 1000)}s in the future (limit ${Math.round(maxFutureSkewMs / 1000)}s).`,
    );
  }

  const unsigned = {
    protocol: OSI_LIVE_V2_PROTOCOL,
    envelopeId,
    sourceApp,
    targetApp,
    messageType,
    sentAtIso,
    nonce,
    ...(seq !== undefined ? { seq } : {}),
    payload: normalizedPayload,
  };

  const signingBytes = buildEnvelopeSigningInput(unsigned);
  const expectedMacBytes = await computeHmacSha256Bytes(secretBytes, signingBytes);
  const providedMacBytes = hexToBytes(hmacSha256);

  if (!providedMacBytes || !constantTimeEqualBytes(expectedMacBytes, providedMacBytes)) {
    throw new OsiLiveError(
      "OSI_INVALID_SIGNATURE",
      "HMAC-SHA256 verification failed: envelope payload or metadata was tampered or signed with the wrong secret.",
    );
  }

  // Record nonce strictly after authentication succeeds so invalid envelopes cannot poison the cache.
  if (options?.replayGuard) {
    options.replayGuard.record(sourceApp, nonce, nowMs);
  }

  return {
    valid: true,
    envelope: {
      ...unsigned,
      hmacAlg: "HMAC-SHA256",
      hmacSha256,
    } as OsiSignedEnvelopeV2<TPayload>,
    verifiedAtMs: nowMs,
  };
}

// ===========================================================================
// 7. Outbound `PStashExpectedDigestV2` Builder (Digest + Colony PCR + Ladder)
// ===========================================================================

export interface ExpectedGelLaneSpecInput {
  label?: string;
  construct?: Construct;
  constructId?: string;
  constructName?: string;
  assayKind: PStashExpectedAssayKind;
  enzymes?: string[];
  fragments?: DigestFragment[];
  expectedFragmentsBp?: number[];
  expectedTotalSizeBp?: number;
  tolerancePct?: number;
  isUncutControl?: boolean;
}

export interface BuildPStashExpectedDigestInput {
  construct: Construct;
  assayId?: string;
  studyTitle?: string;
  gelPercentAgarose?: number;
  tolerancePct?: number;
  minPeakSnr?: number;
  ladderId?: string;
  ladder?: DnaLadder;
  includeLadderLane?: boolean;
  /** Optional pre-computed simulation from `simulateAgaroseGel`. */
  simulation?: GelSimulationResult | null;
  /** Optional digest fragments keyed by lane id (from `AgaroseGelPanel`). */
  fragmentsByLane?: Record<string, DigestFragment[]>;
  /** Optional explicit lane specs (overrides `simulation` lanes when provided). */
  lanes?: ExpectedGelLaneSpecInput[];
}

function dedupeAndSortDescBp(values: number[]): number[] {
  return values
    .filter((v) => Number.isFinite(v) && v > 0)
    .map((v) => Math.round(v))
    .sort((a, b) => b - a);
}

/**
 * Builds a schema-verified `PStashExpectedDigestV2` payload ready for signing and
 * transmission to Pixelogy (`:47851`). Supports restriction digests, colony PCR
 * amplicons, uncut plasmid controls, negative controls, and commercial DNA ladders.
 */
export function buildPStashExpectedDigestV2(
  input: BuildPStashExpectedDigestInput,
): PStashExpectedDigestV2 {
  const { construct } = input;
  const ladderId = input.ladder?.id ?? input.ladderId ?? input.simulation?.ladderId ?? DEFAULT_LADDER_ID;
  const ladder = input.ladder ?? getDnaLadder(ladderId) ?? getDnaLadder(DEFAULT_LADDER_ID);
  const includeLadderLane = input.includeLadderLane ?? true;
  const gelPercentAgarose = input.gelPercentAgarose ?? input.simulation?.agarosePercent ?? 1.0;
  const tolerancePct = input.tolerancePct ?? 6;
  const minPeakSnr = input.minPeakSnr ?? 3.5;

  const outLanes: PStashExpectedLaneV2[] = [];
  let nextLaneIndex = 1;

  const pushLadderLane = (resolvedLadder: DnaLadder | undefined) => {
    if (!resolvedLadder) return;
    outLanes.push({
      laneIndex: nextLaneIndex++,
      constructId: resolvedLadder.id,
      constructName: resolvedLadder.name,
      assayKind: "ladder",
      expectedFragmentsBp: dedupeAndSortDescBp(resolvedLadder.bands.map((b) => b.sizeBp)),
      isUncutControl: false,
    });
  };

  if (input.lanes && input.lanes.length > 0) {
    const hasExplicitLadder = input.lanes.some((l) => l.assayKind === "ladder");
    if (includeLadderLane && !hasExplicitLadder) {
      pushLadderLane(ladder);
    }

    for (const spec of input.lanes) {
      const targetConstruct = spec.construct ?? construct;
      const targetSeqLen = targetConstruct.sequence.length;
      const constructId = spec.constructId ?? targetConstruct.id;
      const constructName =
        spec.constructName ??
        (spec.label ? `${targetConstruct.name} (${spec.label})` : targetConstruct.name);

      if (spec.assayKind === "ladder") {
        const expectedBp =
          spec.expectedFragmentsBp && spec.expectedFragmentsBp.length > 0
            ? dedupeAndSortDescBp(spec.expectedFragmentsBp)
            : dedupeAndSortDescBp(ladder?.bands.map((b) => b.sizeBp) ?? [10000, 5000, 3000, 1000, 500]);
        outLanes.push({
          laneIndex: nextLaneIndex++,
          constructId: spec.constructId ?? ladder?.id ?? "ladder",
          constructName: spec.constructName ?? ladder?.name ?? "DNA Ladder",
          assayKind: "ladder",
          expectedFragmentsBp: expectedBp,
          isUncutControl: false,
        });
        continue;
      }

      if (spec.assayKind === "negative_control") {
        outLanes.push({
          laneIndex: nextLaneIndex++,
          constructId: spec.constructId ?? "ntc_control",
          constructName: spec.constructName ?? spec.label ?? "Negative Control (NTC)",
          assayKind: "negative_control",
          expectedFragmentsBp: [],
          ...(spec.tolerancePct !== undefined ? { tolerancePct: spec.tolerancePct } : {}),
          isUncutControl: false,
        });
        continue;
      }

      if (spec.assayKind === "uncut_control" || spec.isUncutControl) {
        const totalBp = spec.expectedTotalSizeBp ?? (targetSeqLen > 0 ? targetSeqLen : undefined);
        outLanes.push({
          laneIndex: nextLaneIndex++,
          constructId,
          constructName,
          assayKind: "uncut_control",
          expectedFragmentsBp: [],
          ...(totalBp !== undefined ? { expectedTotalSizeBp: totalBp } : {}),
          ...(spec.tolerancePct !== undefined ? { tolerancePct: spec.tolerancePct } : {}),
          isUncutControl: true,
        });
        continue;
      }

      if (spec.assayKind === "colony_pcr") {
        const expectedBp = dedupeAndSortDescBp(spec.expectedFragmentsBp ?? []);
        outLanes.push({
          laneIndex: nextLaneIndex++,
          constructId,
          constructName,
          assayKind: "colony_pcr",
          expectedFragmentsBp: expectedBp,
          ...(spec.expectedTotalSizeBp !== undefined
            ? { expectedTotalSizeBp: spec.expectedTotalSizeBp }
            : {}),
          ...(spec.tolerancePct !== undefined ? { tolerancePct: spec.tolerancePct } : {}),
          isUncutControl: false,
        });
        continue;
      }

      // restriction_digest
      const cleanEnzymes = (spec.enzymes ?? []).map((e) => e.trim()).filter(Boolean);
      let expectedBp: number[];
      if (spec.expectedFragmentsBp && spec.expectedFragmentsBp.length > 0) {
        expectedBp = dedupeAndSortDescBp(spec.expectedFragmentsBp);
      } else if (spec.fragments && spec.fragments.length > 0) {
        expectedBp = dedupeAndSortDescBp(spec.fragments.map((f) => f.length));
      } else if (cleanEnzymes.length > 0 && targetSeqLen > 0) {
        const simulated = simulateDigest(targetConstruct, cleanEnzymes);
        expectedBp = dedupeAndSortDescBp(simulated.map((f) => f.length));
      } else {
        expectedBp = targetSeqLen > 0 ? [targetSeqLen] : [];
      }

      const totalBp = spec.expectedTotalSizeBp ?? (targetSeqLen > 0 ? targetSeqLen : undefined);
      outLanes.push({
        laneIndex: nextLaneIndex++,
        constructId,
        constructName,
        assayKind: "restriction_digest",
        ...(cleanEnzymes.length > 0 ? { enzymes: cleanEnzymes } : {}),
        expectedFragmentsBp: expectedBp,
        ...(totalBp !== undefined ? { expectedTotalSizeBp: totalBp } : {}),
        ...(spec.tolerancePct !== undefined ? { tolerancePct: spec.tolerancePct } : {}),
        isUncutControl: false,
      });
    }
  } else if (input.simulation && input.simulation.lanes.length > 0) {
    const hasSimLadder = input.simulation.lanes.some((l) => l.kind === "ladder");
    if (includeLadderLane && !hasSimLadder) {
      pushLadderLane(ladder);
    }

    for (const lane of input.simulation.lanes) {
      if (lane.kind === "ladder") {
        const ladderBp =
          lane.bands.length > 0
            ? dedupeAndSortDescBp(lane.bands.map((b) => b.sizeBp))
            : dedupeAndSortDescBp(ladder?.bands.map((b) => b.sizeBp) ?? []);
        outLanes.push({
          laneIndex: nextLaneIndex++,
          constructId: ladder?.id ?? lane.id,
          constructName: ladder?.name ?? lane.label,
          assayKind: "ladder",
          expectedFragmentsBp: ladderBp,
          isUncutControl: false,
        });
        continue;
      }

      const laneConstructId = lane.constructId ?? construct.id;
      const laneConstructName = `${construct.name} (${lane.label})`;
      const totalBp = construct.sequence.length > 0 ? construct.sequence.length : undefined;

      if (lane.kind === "undigested") {
        outLanes.push({
          laneIndex: nextLaneIndex++,
          constructId: laneConstructId,
          constructName: laneConstructName,
          assayKind: "uncut_control",
          expectedFragmentsBp: [],
          ...(totalBp !== undefined ? { expectedTotalSizeBp: totalBp } : {}),
          isUncutControl: true,
        });
        continue;
      }

      if (lane.kind === "pcr") {
        outLanes.push({
          laneIndex: nextLaneIndex++,
          constructId: laneConstructId,
          constructName: laneConstructName,
          assayKind: "colony_pcr",
          expectedFragmentsBp: dedupeAndSortDescBp(lane.bands.map((b) => b.sizeBp)),
          ...(totalBp !== undefined ? { expectedTotalSizeBp: totalBp } : {}),
          isUncutControl: false,
        });
        continue;
      }

      // digest lane
      const frags = input.fragmentsByLane?.[lane.id];
      const expectedBp =
        frags && frags.length > 0
          ? dedupeAndSortDescBp(frags.map((f) => f.length))
          : dedupeAndSortDescBp(
              lane.bands
                .filter((b) => b.conformation === "linear")
                .map((b) => b.sizeBp),
            );
      const enzymes = (lane.enzymes ?? []).map((e) => e.trim()).filter(Boolean);

      outLanes.push({
        laneIndex: nextLaneIndex++,
        constructId: laneConstructId,
        constructName: laneConstructName,
        assayKind: "restriction_digest",
        ...(enzymes.length > 0 ? { enzymes } : {}),
        expectedFragmentsBp: expectedBp,
        ...(totalBp !== undefined ? { expectedTotalSizeBp: totalBp } : {}),
        isUncutControl: false,
      });
    }
  } else {
    if (includeLadderLane) {
      pushLadderLane(ladder);
    }
    const totalBp = construct.sequence.length > 0 ? construct.sequence.length : undefined;
    outLanes.push({
      laneIndex: nextLaneIndex++,
      constructId: construct.id,
      constructName: `${construct.name} (Uncut)`,
      assayKind: "uncut_control",
      expectedFragmentsBp: [],
      ...(totalBp !== undefined ? { expectedTotalSizeBp: totalBp } : {}),
      isUncutControl: true,
    });
  }

  const slug =
    construct.name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") ||
    "construct";
  const assayId = input.assayId ?? `pstash_gel_${slug}_${Date.now().toString(36)}`;
  const studyTitle =
    input.studyTitle ??
    `${construct.name} Gel Verification (${gelPercentAgarose.toFixed(1)}% agarose${ladder ? `, ${ladder.name}` : ""})`;

  return validatePStashExpectedDigestV2({
    kind: "pstash.expected_digest.v2",
    assayId,
    studyTitle,
    gelPercentAgarose,
    tolerancePct,
    minPeakSnr,
    lanes: outLanes,
  });
}

// ===========================================================================
// 8. Inbound `PixelogyGelVerificationV2` Construct Ingestion Helpers
// ===========================================================================

export interface ConstructGelVerificationRecord {
  assayId: string;
  constructId: string;
  constructName: string;
  verdict: GelLaneVerdict;
  overallVerdict: GelLaneVerdict;
  rawGelSha256: string;
  calibrationR2: number;
  verifiedAtIso: string;
  envelopeId?: string;
  lanes: PixelogyGelLaneVerdictV2[];
  maxAbsResidualBp: number;
  meanAbsResidualBp: number;
  maxAbsErrorPct: number;
  thumbnail: VerifiedThumbnailPayloadV2;
  thumbnailDataUrl: string;
  summary: string;
}

export interface GelVerificationIngestionResult {
  verification: PixelogyGelVerificationV2;
  overallVerdict: GelLaneVerdict;
  recordsByConstructId: Record<string, ConstructGelVerificationRecord>;
  updatedConstructs: Construct[];
  matchedConstructIds: string[];
  unmatchedConstructIds: string[];
}

const GEL_VERDICT_TAG_PREFIX = "gel:";

function aggregateGelVerdicts(verdicts: GelLaneVerdict[]): GelLaneVerdict {
  if (verdicts.includes("FAIL")) return "FAIL";
  if (verdicts.includes("PARTIAL_DIGEST")) return "PARTIAL_DIGEST";
  return "PASS";
}

function buildThumbnailDataUrl(thumbnail: VerifiedThumbnailPayloadV2): string {
  const cleaned = thumbnail.dataBase64.replace(/\s+/g, "");
  return `data:${thumbnail.mimeType};base64,${cleaned}`;
}

export function applyGelVerificationRecordToConstruct(
  construct: Construct,
  record: ConstructGelVerificationRecord,
): Construct {
  const verdictTag = `${GEL_VERDICT_TAG_PREFIX}${record.verdict.toLowerCase()}`;
  const existingTags = Array.isArray(construct.metadata?.tags)
    ? construct.metadata.tags.filter((t) => !t.startsWith(GEL_VERDICT_TAG_PREFIX))
    : [];
  const nextTags = [...existingTags, verdictTag];

  const gelSummary: ConstructGelVerificationSummary = {
    assayId: record.assayId,
    verdict: record.verdict,
    overallVerdict: record.overallVerdict,
    rawGelSha256: record.rawGelSha256,
    calibrationR2: record.calibrationR2,
    maxAbsResidualBp: record.maxAbsResidualBp,
    meanAbsResidualBp: record.meanAbsResidualBp,
    maxAbsErrorPct: record.maxAbsErrorPct,
    laneCount: record.lanes.length,
    verifiedAtIso: record.verifiedAtIso,
    thumbnailMimeType: record.thumbnail.mimeType,
    thumbnailSha256: record.thumbnail.sha256,
    summary: record.summary,
  };

  return {
    ...construct,
    metadata: {
      ...construct.metadata,
      updatedAt: new Date().toISOString(),
      tags: nextTags,
      gelVerification: gelSummary,
    },
  };
}

/**
 * Validates an inbound `PixelogyGelVerificationV2` (including strict thumbnail SHA-256
 * verification), matches calibrated lane verdicts to constructs, and returns both
 * per-construct `ConstructGelVerificationRecord` entries and updated `Construct` objects
 * carrying the verified gel badge & provenance summary.
 */
export function ingestPixelogyGelVerification(
  constructs: readonly Construct[],
  rawVerification: PixelogyGelVerificationV2,
  options?: { envelopeId?: string },
): GelVerificationIngestionResult {
  const verification = validatePixelogyGelVerificationV2(rawVerification, {
    verifyThumbnailDigest: true,
  });

  const constructById = new Map<string, Construct>();
  const constructByLowerName = new Map<string, Construct>();
  for (const c of constructs) {
    constructById.set(c.id, c);
    const key = c.name.trim().toLowerCase();
    if (!constructByLowerName.has(key)) {
      constructByLowerName.set(key, c);
    }
  }

  const lanesByMatchedId = new Map<string, PixelogyGelLaneVerdictV2[]>();
  const unmatchedSet = new Set<string>();

  for (const lane of verification.lanes) {
    let matched = constructById.get(lane.constructId);
    if (!matched) {
      // Fallback: match by exact construct name or prefix before " (" (e.g. "pUC19 (EcoRI)")
      const normalized = lane.constructName.trim().toLowerCase();
      matched = constructByLowerName.get(normalized);
      if (!matched) {
        const prefix = normalized.split(" (")[0]?.trim();
        if (prefix) {
          matched = constructByLowerName.get(prefix);
        }
      }
    }

    if (matched) {
      const bucket = lanesByMatchedId.get(matched.id) ?? [];
      bucket.push(lane);
      lanesByMatchedId.set(matched.id, bucket);
    } else if (lane.assayKind !== "ladder" && lane.assayKind !== "negative_control") {
      unmatchedSet.add(lane.constructId);
    }
  }

  const recordsByConstructId: Record<string, ConstructGelVerificationRecord> = {};
  const thumbnailDataUrl = buildThumbnailDataUrl(verification.thumbnail);

  for (const [constructId, matchedLanes] of lanesByMatchedId.entries()) {
    const construct = constructById.get(constructId)!;
    const verdict = aggregateGelVerdicts(matchedLanes.map((l) => l.verdict));
    const maxAbsResidualBp =
      matchedLanes.length > 0
        ? Math.max(...matchedLanes.map((l) => l.maxAbsResidualBp))
        : 0;
    const maxAbsErrorPct =
      matchedLanes.length > 0
        ? Math.max(...matchedLanes.map((l) => l.maxAbsErrorPct))
        : 0;

    // Mean residual across all matched + partial bands (fallback to lane means if no band rows)
    const allResiduals: number[] = [];
    for (const lane of matchedLanes) {
      for (const mb of lane.matchedBands) allResiduals.push(Math.abs(mb.residualBp));
      for (const pb of lane.partialDigestBands) allResiduals.push(Math.abs(pb.residualBp));
    }
    const meanAbsResidualBp =
      allResiduals.length > 0
        ? Number(
            (allResiduals.reduce((a, b) => a + b, 0) / allResiduals.length).toFixed(2),
          )
        : matchedLanes.length > 0
          ? Number(
              (
                matchedLanes.reduce((a, b) => a + b.meanAbsResidualBp, 0) /
                matchedLanes.length
              ).toFixed(2),
            )
          : 0;

    const passCount = matchedLanes.filter((l) => l.verdict === "PASS").length;
    const partialCount = matchedLanes.filter((l) => l.verdict === "PARTIAL_DIGEST").length;
    const failCount = matchedLanes.filter((l) => l.verdict === "FAIL").length;
    const summaryParts = [
      `Gel ${verdict}`,
      `${passCount}/${matchedLanes.length} lane${matchedLanes.length === 1 ? "" : "s"} passed`,
    ];
    if (partialCount > 0) summaryParts.push(`${partialCount} partial digest`);
    if (failCount > 0) summaryParts.push(`${failCount} failed`);
    summaryParts.push(`max |Δ| ${maxAbsResidualBp.toFixed(1)} bp`, `R²=${verification.calibrationR2.toFixed(4)}`);

    recordsByConstructId[constructId] = {
      assayId: verification.assayId,
      constructId,
      constructName: construct.name,
      verdict,
      overallVerdict: verification.overallVerdict,
      rawGelSha256: verification.rawGelSha256,
      calibrationR2: verification.calibrationR2,
      verifiedAtIso: verification.verifiedAtIso,
      ...(options?.envelopeId ? { envelopeId: options.envelopeId } : {}),
      lanes: matchedLanes,
      maxAbsResidualBp: Number(maxAbsResidualBp.toFixed(2)),
      meanAbsResidualBp,
      maxAbsErrorPct: Number(maxAbsErrorPct.toFixed(2)),
      thumbnail: verification.thumbnail,
      thumbnailDataUrl,
      summary: summaryParts.join(" · "),
    };
  }

  const updatedConstructs = constructs.map((c) => {
    const rec = recordsByConstructId[c.id];
    return rec ? applyGelVerificationRecordToConstruct(c, rec) : c;
  });

  return {
    verification,
    overallVerdict: verification.overallVerdict,
    recordsByConstructId,
    updatedConstructs,
    matchedConstructIds: Object.keys(recordsByConstructId),
    unmatchedConstructIds: [...unmatchedSet],
  };
}
