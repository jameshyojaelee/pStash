/**
 * Open Science Infra (OSI) v2 cross-studio handoff builders, RFC 8785 JCS canonicalizer,
 * osi-core-identical XML-AST SVG firewall, and studio dispatcher.
 *
 * Produces strict, schema-validated `osi-handoff-v2` envelopes (`OpenScienceInfra/schemas/handoff.v2.schema.json`)
 * and `.strict()` SigCurve `SuiteHandoffPayloadSchema`-compatible wire payloads:
 * - SigCurve (`payloadContract: "osi.table/1"`, `protocol: "osi-handoff-v2"`)
 * - FigSmith (`payloadContract: "osi.panel.svg/1"`, canonical `osi-core::sanitize_svg` vector SVG)
 */

import {
  BIO_CORE_VERSION,
  type BuildPStashExpectedDigestInput,
  type Construct,
  type OsiSignedEnvelopeV2,
  type PStashExpectedDigestV2,
  exportCircularMapSvg,
  exportLinearMapSvg,
} from "@pstash/bio-core";
import {
  getOsiHost,
  osiPlatform,
} from "../components/common/platform";
import { bytesToBase64, saveExportFile } from "./file-export";
import {
  DEFAULT_PIXELOLOGY_OSI_WS_URL,
  OSI_LIVE_V2_PROTOCOL,
  buildPStashExpectedDigestV2,
  generateOsiNonce,
  resolveOsiHmacSecret,
  resolvePixelogyWsUrl,
  sendExpectedDigestToPixelogy,
  signOsiEnvelope,
  type SendOsiLiveEnvelopeOptions,
} from "./osi-live-v2";

export const OKABE_ITO_PALETTE = [
  "#E69F00",
  "#56B4E9",
  "#009E73",
  "#F0E442",
  "#0072B2",
  "#D55E00",
  "#CC79A7",
  "#000000",
] as const;

export const OSI_HANDOFF_V2_SCHEMA = "osi-handoff-v2" as const;

export const OSI_HANDOFF_V2_PAYLOAD_CONTRACTS = [
  "osi.panel.svg/1",
  "osi.panel.svg-raster/1",
  "osi.panel.png/1",
  "osi.table/1",
  "osi.plate/1",
  "osi.roi/1",
  "osi.design/1",
] as const;

export type OsiHandoffV2PayloadContract =
  (typeof OSI_HANDOFF_V2_PAYLOAD_CONTRACTS)[number];

export class OsiHandoffError extends Error {
  readonly code:
    | "HANDOFF_INVALID_ENVELOPE"
    | "HANDOFF_INVALID_DIGEST"
    | "HANDOFF_PAYLOAD_MISMATCH"
    | "HANDOFF_UNSAFE_PATH"
    | "HANDOFF_SVG_FIREWALL";

  constructor(
    code:
      | "HANDOFF_INVALID_ENVELOPE"
      | "HANDOFF_INVALID_DIGEST"
      | "HANDOFF_PAYLOAD_MISMATCH"
      | "HANDOFF_UNSAFE_PATH"
      | "HANDOFF_SVG_FIREWALL",
    message: string,
  ) {
    super(message);
    this.name = "OsiHandoffError";
    this.code = code;
  }
}

/** Closed `osi-core` styleContract (matches `OpenScienceInfra/schemas/handoff.v2.schema.json`). */
export interface OsiCoreStyleContract {
  paletteId: string;
  fontFloorPt: number;
  journalPreset?: string;
}

/** Extended inspection style contract returned on pStash summary objects. */
export interface OsiStyleContract extends OsiCoreStyleContract {
  paletteId: "okabe-ito";
  paletteColors: readonly string[];
  fontFloorPt: number;
}

/** Closed `osi-core` provenance block (matches `OpenScienceInfra/schemas/handoff.v2.schema.json`). */
export interface OsiHandoffV2EnvelopeProvenance {
  sourceSha256: string;
  rawInputSha256s: string[];
  reproScriptSha256?: string;
  runId?: string;
  designRef?: string;
}

/** Closed `osi-core` `envelope.json` schema (`additionalProperties: false`). */
export interface OsiHandoffV2Envelope {
  schemaVersion: "osi-handoff-v2";
  handoffId: string;
  fromApp: string;
  toApp: string;
  payloadContract: OsiHandoffV2PayloadContract;
  mimeType: string;
  label: string;
  artifactId: string;
  fileName: string;
  sizeBytes: number;
  rawSha256: string;
  cleanSha256?: string;
  styleContract?: OsiCoreStyleContract;
  provenance: OsiHandoffV2EnvelopeProvenance;
  createdAtIso: string;
  consumedAtIso?: string;
}

export interface OsiProvenance {
  sourceUri: string;
  sourceSha256: string;
  rawInputSha256s: string[];
  appVersion: string;
}

export interface OsiDesignSample {
  sampleId: string;
  unitId: string;
  condition: string;
  role: "test";
}

export interface OsiDesignV1 {
  schemaVersion: "design.v1";
  experimentalUnit: string;
  unitVsCondition: "nested" | "crossed";
  source: "user_confirmed" | "inferred_from_filename";
  samples: OsiDesignSample[];
}

export interface SigCurveTableColumn {
  id: string;
  name: string;
  unit: string;
  values: (number | null)[];
}

export interface SigCurveHandoffTable {
  id: string;
  title: string;
  yTitle: string;
  yUnits: "bp";
  kind: "column";
  rowTitles: string[];
  rowTypes: string[];
  columns: SigCurveTableColumn[];
}

/** Exact `.strict()` wire payload accepted by `SigCurve`'s `SuiteHandoffPayloadSchema`. */
export interface SigCurveSuiteWirePayload {
  protocol: "osi-handoff-v2";
  sourceApp: "pstash";
  sourceVersion: string;
  handoffId: string;
  sentAt: string;
  studyTitle: string;
  payloadContract: "osi.table/1";
  tables: Array<{
    id: string;
    title: string;
    yTitle: string;
    yUnits?: string;
    kind: "column";
    rowTitles: string[];
    columns: Array<{
      id: string;
      name: string;
      values: Array<number | null>;
    }>;
  }>;
  sampleMetadata?: Array<{
    sampleId: string;
    unitId: string;
    condition: string;
    role: "test";
  }>;
  design?: OsiDesignV1;
  provenance: {
    sourceSha256: string;
    rawInputSha256s: string[];
    appVersion: string;
  };
  styleContract: OsiCoreStyleContract;
}

export interface SigCurveHandoffPayload {
  schemaVersion: "osi-handoff-v2";
  compatProtocol: "sigcurve-handoff-v1";
  fromApp: "pstash";
  toApp: "sigcurve";
  payloadContract: "osi.table/1";
  mimeType: "application/json";
  appVersion: string;
  handoffId: string;
  artifactId: string;
  table: SigCurveHandoffTable;
  design: OsiDesignV1;
  /** True iff every condition in `design` has `n_bio >= 2` distinct biological units (safe for inferential tests in SigCurve). */
  designEligible: boolean;
  provenance: OsiProvenance;
  /** Exact SHA-256 of `wireCanonicalJson` (the exact bytes transmitted in `bytesBase64` / `.osi-handoff.json`). */
  rawSha256: string;
  styleContract: OsiStyleContract;
  /** Exact `.strict()` `SuiteHandoffPayloadSchema`-compliant wire payload transmitted to SigCurve. */
  wirePayload: SigCurveSuiteWirePayload;
  /** RFC 8785 JCS canonical JSON string of `wirePayload` (exact payload bytes). */
  wireCanonicalJson: string;
  /** Closed-schema `osi-core` `envelope.json` manifest matching `wireCanonicalJson`. */
  envelope: OsiHandoffV2Envelope;
  /** RFC 8785 JCS canonical JSON string of `envelope`. */
  envelopeCanonicalJson: string;
}

export interface FigSmithHandoffOptions {
  mapMode?: "circular" | "linear";
  enzymes?: string[];
  widthMm?: number;
  heightMm?: number;
}

export interface FigSmithSvgHandoffPayload {
  schemaVersion: "osi-handoff-v2";
  fromApp: "pstash";
  toApp: "figsmith";
  payloadContract: "osi.panel.svg/1";
  mimeType: "image/svg+xml";
  appVersion: string;
  handoffId: string;
  artifactId: string;
  label: string;
  widthMm: number;
  heightMm: number;
  /** Canonical `osi-core::sanitize_svg`-verified SVG XML string transmitted in `bytesBase64`. */
  svg: string;
  /** SHA-256 of the exact transmitted SVG bytes (`payload.svg`). */
  rawSha256: string;
  /** SHA-256 of the canonical `osi-core::sanitize_svg` output (matches `osi-core::accept_handoff`). */
  cleanSha256: string;
  styleContract: OsiStyleContract;
  provenance: OsiProvenance;
  /** Closed-schema `osi-core` `envelope.json` manifest. */
  envelope: OsiHandoffV2Envelope;
  /** RFC 8785 JCS canonical JSON string of `envelope`. */
  envelopeCanonicalJson: string;
}

export interface StudioHandoffResult {
  status: "sent" | "saved" | "cancelled" | "error";
  mode: "osi-host" | "standalone-export" | "osi-live-v2";
  targetApp: "figsmith" | "sigcurve" | "pixelogy";
  filename: string;
  handoffId?: string;
  path?: string;
  rawSha256?: string;
  cleanSha256?: string;
  envelopeId?: string;
  targetWsUrl?: string;
  note?: string;
  error?: string;
}

export interface PixelogyDigestHandoffOptions extends SendOsiLiveEnvelopeOptions {
  /** Shared HMAC-SHA256 secret (>= 16 bytes). Falls back to session/bridge secret or ephemeral local export secret. */
  hmacSecret?: string;
  /** Optional bridge token fallback when running inside pStash Desktop. */
  bridgeToken?: string | null;
  /** If true, skip live WebSocket push and export the signed `.osi-live-v2.json` file directly. */
  forceFileExport?: boolean;
}

export interface PixelogyDigestHandoffResult extends StudioHandoffResult {
  targetApp: "pixelogy";
  payload: PStashExpectedDigestV2;
  envelope: OsiSignedEnvelopeV2<PStashExpectedDigestV2>;
}

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const UUID_ANY_LOWER_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UUID_V7_LOWER_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_LOWER_RE = /^[0-9a-f]{64}$/;
const APP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministic RFC 8785 JSON Canonicalization Scheme (JCS) serializer.
 * Sorts object keys by UTF-16 code units, normalizes `-0` to `0`, and rejects
 * `NaN`, `Infinity`, and lone UTF-16 surrogates.
 */
export function rfc8785CanonicalJson(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new OsiHandoffError(
        "HANDOFF_INVALID_ENVELOPE",
        `RFC 8785 canonical JSON forbids non-finite number: ${String(num)}`,
      );
    }
    return Object.is(num, -0) ? "0" : JSON.stringify(num);
  }
  if (t === "string") {
    const str = value as string;
    if (hasLoneSurrogate(str)) {
      throw new OsiHandoffError(
        "HANDOFF_INVALID_ENVELOPE",
        "RFC 8785 canonical JSON forbids lone UTF-16 surrogate code units",
      );
    }
    return JSON.stringify(str);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => rfc8785CanonicalJson(item)).join(",")}]`;
  }
  if (t === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries = keys.map((k) => {
      if (hasLoneSurrogate(k)) {
        throw new OsiHandoffError(
          "HANDOFF_INVALID_ENVELOPE",
          "RFC 8785 canonical JSON forbids lone UTF-16 surrogate object keys",
        );
      }
      return `${JSON.stringify(k)}:${rfc8785CanonicalJson(obj[k])}`;
    });
    return `{${entries.join(",")}}`;
  }
  throw new OsiHandoffError(
    "HANDOFF_INVALID_ENVELOPE",
    `RFC 8785 canonical JSON cannot serialize value of type "${t}"`,
  );
}

/** Exact match for `osi-core/src/handoff.rs` `has_absolute` path-leak check. */
export function hasOsiAbsolutePathToken(value: unknown): boolean {
  if (typeof value === "string") {
    if (value.includes("\\")) return true;
    const tokens = value.trim().length === 0 ? [] : value.trim().split(/\s+/);
    for (const w of tokens) {
      if (
        w.startsWith("/") ||
        w.startsWith("~/") ||
        w.slice(1, 3) === ":/" ||
        /^file:/i.test(w)
      ) {
        return true;
      }
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasOsiAbsolutePathToken(item));
  }
  if (value && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((v) =>
      hasOsiAbsolutePathToken(v),
    );
  }
  return false;
}

function stripLoneSurrogates(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i++;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // drop unpaired low surrogate
    } else {
      out += s[i];
    }
  }
  return out;
}

function truncateUtf16Safe(s: string, maxCodeUnits: number): string {
  if (s.length <= maxCodeUnits) return s;
  let end = maxCodeUnits;
  if (end > 0) {
    const lastCode = s.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return s.slice(0, end);
}

function sanitizeOsiPathToken(tok: string): string {
  let cur = tok;
  let prev = "";
  let guard = 0;
  while (cur !== prev && guard < 16) {
    prev = cur;
    guard++;
    if (cur === "/") {
      cur = "-";
      break;
    }
    if (cur.startsWith("~/")) {
      cur = cur.slice(2);
    } else if (cur.startsWith("/")) {
      cur = cur.replace(/^\/+/, "");
    } else if (cur.length >= 3 && cur[1] === ":" && cur[2] === "/") {
      cur = cur.slice(3);
    } else if (/^file:/i.test(cur)) {
      cur = cur.replace(/^file:\/*/i, "");
    }
  }
  return cur || "construct";
}

function sanitizeEnvelopeLabel(raw: string): string {
  const cleaned = stripLoneSurrogates(raw.normalize("NFC"))
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\\/g, "-")
    .split(/\s+/)
    .filter((tok) => tok.length > 0)
    .map(sanitizeOsiPathToken)
    .join(" ")
    .trim();
  return truncateUtf16Safe(cleaned || "pStash Construct", 512).trim() || "pStash Construct";
}

export function sanitizeHandoffSlug(name: string): string {
  const cleaned = name
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "");
  return (cleaned || "construct").slice(0, 120);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function randomBytes16(seed?: string): Uint8Array {
  if (seed !== undefined) {
    const hex = sha256HexFallback(seed);
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  const out = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(out);
    return out;
  }
  const fallback = sha256HexFallback(`pstash-uuid:${Date.now()}:${Math.random()}`);
  for (let i = 0; i < 16; i++) {
    out[i] = Number.parseInt(fallback.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function formatUuidBytes(bytes: Uint8Array): string {
  const hex = bytesToHex(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function generateOsiUuidV4(seed?: string): string {
  const bytes = randomBytes16(seed !== undefined ? `osi-uuid-v4:${seed}` : undefined);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return formatUuidBytes(bytes);
}

export function generateOsiUuidV7(nowMs = Date.now(), seed?: string): string {
  const bytes = randomBytes16(seed !== undefined ? `osi-uuid-v7:${nowMs}:${seed}` : undefined);
  let rest = Math.max(0, Math.floor(nowMs));
  for (let i = 5; i >= 0; i--) {
    bytes[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return formatUuidBytes(bytes);
}

// FIPS 180-4 SHA-256 constants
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

/**
 * Pure-TypeScript FIPS 180-4 SHA-256 fallback for environments where
 * `crypto.subtle` is unavailable (e.g., non-HTTPS browser contexts or restricted runtimes).
 */
export function sha256HexFallback(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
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

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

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

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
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

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return bytesToHex(out);
}

/**
 * Compute lowercase hex SHA-256 digest via WebCrypto `crypto.subtle.digest`
 * with an automatic pure-TypeScript fallback.
 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const buf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(buf).set(bytes);
      const digest = await subtle.digest("SHA-256", buf);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Fall through to pure-TS SHA-256 fallback
    }
  }
  return sha256HexFallback(bytes);
}

// ============================================================================
// Pure-TS XML AST Parser + osi-core::sanitize_svg Byte-Identical SVG Firewall
// ============================================================================

interface SvgXmlNode {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: SvgXmlNode[];
  items: Array<{ kind: "text"; text: string } | { kind: "el"; node: SvgXmlNode }>;
  text: string;
}

function isValidXml10CodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

function assertValidXml10RawString(s: string): void {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          "SVG contains unpaired UTF-16 high surrogate",
        );
      }
      i++;
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        "SVG contains unpaired UTF-16 low surrogate",
      );
    }
    if (!isValidXml10CodePoint(c)) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG contains illegal XML 1.0 character U+${c.toString(16).toUpperCase().padStart(4, "0")}`,
      );
    }
  }
}

const STRICT_XML_ENTITY_AT_START_RE =
  /^&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/;

function unescapeSvgXmlEntities(s: string): string {
  if (!s.includes("&")) return s;
  let out = "";
  let pos = 0;
  while (pos < s.length) {
    const amp = s.indexOf("&", pos);
    if (amp < 0) {
      out += s.slice(pos);
      break;
    }
    out += s.slice(pos, amp);
    const tail = s.slice(amp);
    const m = STRICT_XML_ENTITY_AT_START_RE.exec(tail);
    if (!m) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG contains unescaped "&" or undeclared XML entity near "${tail.slice(0, 16)}"`,
      );
    }
    const [full, dec, hex, named] = m;
    if (dec !== undefined) {
      const cp = Number.parseInt(dec, 10);
      if (!Number.isFinite(cp) || !isValidXml10CodePoint(cp)) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG contains illegal XML 1.0 numeric entity "${full}"`,
        );
      }
      out += String.fromCodePoint(cp);
    } else if (hex !== undefined) {
      const cp = Number.parseInt(hex, 16);
      if (!Number.isFinite(cp) || !isValidXml10CodePoint(cp)) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG contains illegal XML 1.0 hex entity "${full}"`,
        );
      }
      out += String.fromCodePoint(cp);
    } else {
      switch (named) {
        case "amp":
          out += "&";
          break;
        case "lt":
          out += "<";
          break;
        case "gt":
          out += ">";
          break;
        case "quot":
          out += '"';
          break;
        case "apos":
          out += "'";
          break;
        default:
          throw new OsiHandoffError(
            "HANDOFF_SVG_FIREWALL",
            `SVG contains unsupported XML entity "${full}"`,
          );
      }
    }
    pos = amp + full.length;
  }
  return out;
}

function getSvgLocalName(tag: string): string {
  const idx = tag.indexOf(":");
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function parseSvgXmlAst(xml: string): SvgXmlNode {
  const len = xml.length;
  let pos = 0;

  const skipWs = () => {
    while (pos < len && /\s/.test(xml[pos])) pos++;
  };

  const consumeStrictComment = () => {
    const end = xml.indexOf("-->", pos + 4);
    if (end < 0) throw new Error("Unterminated XML comment");
    const body = xml.slice(pos + 4, end);
    if (body.includes("--") || body.endsWith("-")) {
      throw new Error('XML comment contains forbidden "--" sequence');
    }
    pos = end + 3;
  };

  const skipCommentsAndDecl = () => {
    while (pos < len) {
      skipWs();
      if (xml.startsWith("<?", pos)) {
        const end = xml.indexOf("?>", pos + 2);
        if (end < 0) throw new Error("Unterminated XML processing instruction");
        pos = end + 2;
      } else if (xml.startsWith("<!--", pos)) {
        consumeStrictComment();
      } else {
        break;
      }
    }
  };

  const readName = (): string => {
    const start = pos;
    while (pos < len && !/[\s/>=<"'!]/.test(xml[pos])) pos++;
    return xml.slice(start, pos);
  };

  const parseOpeningTag = (): { node: SvgXmlNode; selfClosing: boolean } => {
    if (xml[pos] !== "<") throw new Error(`Expected '<' at offset ${pos}`);
    pos++;
    const tag = readName();
    if (!tag) throw new Error(`Empty XML tag name at offset ${pos}`);
    const attrs: Record<string, string> = Object.create(null) as Record<string, string>;
    let selfClosing = false;
    let closed = false;

    while (pos < len) {
      const wsStart = pos;
      skipWs();
      if (xml.startsWith("/>", pos)) {
        pos += 2;
        selfClosing = true;
        closed = true;
        break;
      }
      if (xml[pos] === ">") {
        pos++;
        closed = true;
        break;
      }
      if (pos === wsStart) {
        throw new Error(`Missing whitespace before attribute in <${tag}>`);
      }
      const attrName = readName();
      if (!attrName) {
        throw new Error(`Unexpected character "${xml[pos]}" inside <${tag}>`);
      }
      if (Object.hasOwn(attrs, attrName)) {
        throw new Error(`Duplicate XML attribute "${attrName}" on <${tag}>`);
      }
      skipWs();
      if (xml[pos] !== "=") {
        throw new Error(`XML attribute "${attrName}" on <${tag}> must have a quoted value`);
      }
      pos++;
      skipWs();
      const quote = xml[pos];
      if (quote !== '"' && quote !== "'") {
        throw new Error(`XML attribute "${attrName}" on <${tag}> must be quoted`);
      }
      pos++;
      const start = pos;
      const end = xml.indexOf(quote, start);
      if (end < 0) throw new Error(`Unterminated attribute value for ${attrName}`);
      const rawVal = xml.slice(start, end);
      if (rawVal.includes("<")) {
        throw new Error(`XML attribute "${attrName}" on <${tag}> contains illegal "<"`);
      }
      attrs[attrName] = unescapeSvgXmlEntities(rawVal);
      pos = end + 1;
    }
    if (!closed) throw new Error(`Unterminated opening tag <${tag}>`);
    return {
      node: {
        tag,
        localName: getSvgLocalName(tag),
        attrs,
        children: [],
        items: [],
        text: "",
      },
      selfClosing,
    };
  };

  const skipTrailingCommentsAndWs = () => {
    while (pos < len) {
      skipWs();
      if (xml.startsWith("<!--", pos)) {
        consumeStrictComment();
      } else {
        break;
      }
    }
  };

  skipCommentsAndDecl();
  if (pos >= len || xml[pos] !== "<") {
    throw new Error(`Expected '<' at offset ${pos}`);
  }
  const first = parseOpeningTag();
  if (first.selfClosing) {
    skipTrailingCommentsAndWs();
    if (pos < len) {
      throw new Error(`Unexpected trailing content after self-closing root <${first.node.tag}/>`);
    }
    return first.node;
  }

  const stack: Array<{ node: SvgXmlNode; textParts: string[] }> = [
    { node: first.node, textParts: [] },
  ];

  while (stack.length > 0) {
    if (pos >= len) {
      throw new Error(`Unclosed XML tag <${stack[stack.length - 1].node.tag}>`);
    }
    const top = stack[stack.length - 1];
    if (xml.startsWith("</", pos)) {
      pos += 2;
      skipWs();
      const closeTag = readName();
      skipWs();
      if (pos >= len || xml[pos] !== ">") {
        throw new Error(`Malformed closing tag </${closeTag}>`);
      }
      pos++;
      if (closeTag !== top.node.tag) {
        throw new Error(`Mismatched closing tag </${closeTag}> for <${top.node.tag}>`);
      }
      top.node.text = top.textParts.join("").trim();
      stack.pop();
      if (stack.length === 0) {
        skipTrailingCommentsAndWs();
        if (pos < len) {
          throw new Error(`Unexpected trailing content after closing </${top.node.tag}> tag`);
        }
        return top.node;
      }
      const parent = stack[stack.length - 1];
      parent.node.children.push(top.node);
      parent.node.items.push({ kind: "el", node: top.node });
    } else if (xml.startsWith("<!--", pos)) {
      consumeStrictComment();
    } else if (xml.startsWith("<![CDATA[", pos)) {
      const end = xml.indexOf("]]>", pos + 9);
      if (end < 0) throw new Error("Unterminated CDATA");
      const rawText = xml.slice(pos + 9, end);
      top.textParts.push(rawText);
      if (rawText.length > 0) top.node.items.push({ kind: "text", text: rawText });
      pos = end + 3;
    } else if (xml.startsWith("<?", pos)) {
      throw new Error("Forbidden embedded XML processing instruction");
    } else if (xml[pos] === "<") {
      const child = parseOpeningTag();
      if (child.selfClosing) {
        top.node.children.push(child.node);
        top.node.items.push({ kind: "el", node: child.node });
      } else {
        if (stack.length >= 256) throw new Error("XML nesting depth exceeds 256");
        stack.push({ node: child.node, textParts: [] });
      }
    } else {
      const nextLt = xml.indexOf("<", pos);
      const raw = nextLt >= 0 ? xml.slice(pos, nextLt) : xml.slice(pos);
      const decoded = unescapeSvgXmlEntities(raw);
      top.textParts.push(decoded);
      if (decoded.length > 0) top.node.items.push({ kind: "text", text: decoded });
      pos = nextLt >= 0 ? nextLt : len;
    }
  }
  return first.node;
}

const OSI_CORE_SVG_ELEMENTS: ReadonlyMap<string, string> = new Map([
  ["svg", "svg"],
  ["g", "g"],
  ["defs", "defs"],
  ["path", "path"],
  ["rect", "rect"],
  ["line", "line"],
  ["circle", "circle"],
  ["ellipse", "ellipse"],
  ["polygon", "polygon"],
  ["polyline", "polyline"],
  ["text", "text"],
  ["tspan", "tspan"],
  ["clipPath", "clipPath"],
  ["linearGradient", "linearGradient"],
  ["radialGradient", "radialGradient"],
  ["stop", "stop"],
  ["use", "use"],
  ["image", "image"],
  ["a", "a"],
]);

const OSI_CORE_NON_VISUAL_INERT_ELEMENTS = new Set(["metadata", "title", "desc", "style"]);

const OSI_CORE_UNSUPPORTED_ELEMENTS = new Set([
  "switch",
  "foreignobject",
  "filter",
  "mask",
  "pattern",
  "marker",
  "symbol",
  "textpath",
]);

const OSI_CORE_ATTRIBUTES = new Set([
  "viewBox",
  "preserveAspectRatio",
  "width",
  "height",
  "x",
  "y",
  "dx",
  "dy",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "fx",
  "fy",
  "fr",
  "points",
  "d",
  "transform",
  "fill",
  "opacity",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "fill-opacity",
  "fill-rule",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "font-size",
  "font-family",
  "font-style",
  "font-weight",
  "font-stretch",
  "font-variant",
  "text-anchor",
  "dominant-baseline",
  "alignment-baseline",
  "baseline-shift",
  "letter-spacing",
  "word-spacing",
  "text-decoration",
  "textLength",
  "lengthAdjust",
  "rotate",
  "writing-mode",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "clip-path",
  "clip-rule",
  "clipPathUnits",
  "color",
  "display",
  "visibility",
  "overflow",
  "paint-order",
  "vector-effect",
  "shape-rendering",
  "text-rendering",
  "image-rendering",
]);

const OSI_CORE_CSS_ONLY = new Set([
  "font",
  "line-height",
  "white-space",
  "mix-blend-mode",
  "isolation",
  "font-variant-numeric",
  "font-feature-settings",
  "font-kerning",
  "text-transform",
  "background",
  "background-color",
]);

const OSI_CORE_HARMLESS_ATTRS = new Set([
  "id",
  "class",
  "role",
  "version",
  "baseProfile",
  "lang",
  "tabindex",
  "focusable",
  "cursor",
  "pointer-events",
  "user-select",
  "transition",
  "enable-background",
  "zoomAndPan",
  "contentScriptType",
  "contentStyleType",
  "shape-inside",
  "stroke-dashadjust",
]);

const INTERNAL_FRAGMENT_ID_RE = /^#[A-Za-z0-9_.-]+$/;
const SAFE_RASTER_DATA_URI_RE =
  /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;
const OSI_PAINT_URL_RE = /^url\(#([A-Za-z0-9_.-]+)\)( none)?$/;
const OSI_COLOR_FN_RE = /^(rgba?|hsla?)\([0-9 ,.%]+\)$/;

function isOsiLocalId(id: string): boolean {
  return id.length > 0 && /^[A-Za-z0-9_.-]+$/.test(id);
}

function escapeOsiSvgText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function isOsiHarmlessAttr(name: string, value: string): boolean {
  return (
    OSI_CORE_HARMLESS_ATTRS.has(name) ||
    name.startsWith("data-") ||
    name.startsWith("aria-") ||
    name.startsWith("-") ||
    ((name === "filter" || name === "mask" || name === "marker" || name.startsWith("marker-")) &&
      value === "none")
  );
}

function isOsiSafeAttrValue(name: string, value: string): boolean {
  if (
    /[\\:;@!<{}`]/.test(value) ||
    /[\x00-\x1f\x7f-\x9f]/.test(value) ||
    value.includes("/*") ||
    (value.includes("/") && name !== "font") ||
    (value.split('"').length - 1) % 2 !== 0 ||
    (value.split("'").length - 1) % 2 !== 0
  ) {
    return false;
  }
  if (OSI_PAINT_URL_RE.test(value)) {
    return name === "fill" || name === "stroke" || name === "clip-path";
  }
  const lower = value.toLowerCase();
  if (lower.includes("url") || lower.includes("expression")) {
    return false;
  }
  return (
    (!value.includes("(") && !value.includes(")")) ||
    name === "transform" ||
    name === "gradientTransform" ||
    OSI_COLOR_FN_RE.test(lower)
  );
}

function decodeCssEscapes(css: string): string {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      if (cp >= 0 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {
          return "";
        }
      }
      return "";
    })
    .replace(/\\(.)/g, "$1");
}

function validateSafeSvgCss(cssText: string, context: string): void {
  const decoded = decodeCssEscapes(cssText);
  if (
    /@import\b|@charset\b|@namespace\b|image-set\s*\(|expression\s*\(|-moz-binding\b|behavior\s*:/i.test(
      decoded,
    )
  ) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      `SVG ${context} contains forbidden CSS directive`,
    );
  }
  if (/(?:https?:|ftp:|file:|javascript:|vbscript:|data:|\/\/)/i.test(decoded)) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      `SVG ${context} contains forbidden external or data URI`,
    );
  }
  const lower = decoded.toLowerCase();
  let searchPos = 0;
  while (true) {
    const idx = lower.indexOf("url(", searchPos);
    if (idx < 0) break;
    if (idx > 0 && /[a-z0-9_-]/i.test(lower[idx - 1])) {
      searchPos = idx + 4;
      continue;
    }
    const closeIdx = decoded.indexOf(")", idx + 4);
    if (closeIdx < 0) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG ${context} contains unclosed CSS url( reference`,
      );
    }
    let target = decoded.slice(idx + 4, closeIdx).trim();
    if (
      (target.startsWith('"') && target.endsWith('"')) ||
      (target.startsWith("'") && target.endsWith("'"))
    ) {
      target = target.slice(1, -1).trim();
    }
    if (!INTERNAL_FRAGMENT_ID_RE.test(target)) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG ${context} contains forbidden non-fragment url("${target}") reference`,
      );
    }
    searchPos = closeIdx + 1;
  }
}

function parseOsiCssDeclarations(css: string): string[] {
  const kept: string[] = [];
  for (const rawItem of css.split(";")) {
    const item = rawItem.trim();
    if (!item) continue;
    const colon = item.indexOf(":");
    if (colon < 0) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        "SVG style declaration is malformed (missing colon)",
      );
    }
    const name = item.slice(0, colon).trim().toLowerCase();
    const value = item.slice(colon + 1).trim().split(/\s+/).filter(Boolean).join(" ");
    if (
      (OSI_CORE_ATTRIBUTES.has(name) || OSI_CORE_CSS_ONLY.has(name)) &&
      isOsiSafeAttrValue(name, value)
    ) {
      kept.push(`${name}: ${value}`);
    } else if (!isOsiHarmlessAttr(name, value)) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG style declaration "${name}" uses unsupported or unsafe CSS`,
      );
    }
  }
  return kept;
}

interface OsiCssRule {
  selector: string;
  specificity: number;
  css: string[];
}

function parseOsiStylesheet(css: string, rules: OsiCssRule[]): void {
  const blockRe = /\s*([^{}]+)\{([^{}]*)\}\s*/gy;
  const simpleRe = /^(\*|[.#]?[A-Za-z][A-Za-z0-9_-]*)$/;
  let end = 0;
  for (;;) {
    blockRe.lastIndex = end;
    const m = blockRe.exec(css);
    if (!m || m.index !== end) break;
    end = blockRe.lastIndex;
    const body = parseOsiCssDeclarations(m[2]);
    for (const rawSel of m[1].split(",")) {
      const selector = rawSel.trim();
      if (!simpleRe.test(selector)) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG <style> contains unsupported complex CSS selector "${selector}"`,
        );
      }
      const specificity =
        selector[0] === "*" ? 0 : selector[0] === "." ? 2 : selector[0] === "#" ? 3 : 1;
      rules.push({ selector, specificity, css: [...body] });
    }
  }
  if (css.slice(end).trim().length > 0) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      "SVG <style> contains unparseable or unsupported @-rule CSS",
    );
  }
}

function matchesOsiCssRule(rule: OsiCssRule, node: SvgXmlNode, canonicalTag: string): boolean {
  if (rule.specificity === 0) return true;
  if (rule.specificity === 2) {
    const cls = Object.hasOwn(node.attrs, "class") ? node.attrs.class : "";
    return cls.split(/\s+/).includes(rule.selector.slice(1));
  }
  if (rule.specificity === 3) {
    return (Object.hasOwn(node.attrs, "id") ? node.attrs.id : "") === rule.selector.slice(1);
  }
  return canonicalTag === rule.selector;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeBase64StdBytes(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.byteLength;
    const has2 = i + 2 < bytes.byteLength;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    parts.push(
      B64_ALPHABET[b0 >> 2],
      B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)],
      has1 ? B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=",
      has2 ? B64_ALPHABET[b2 & 0x3f] : "=",
    );
  }
  return parts.join("");
}

function decodeBase64StrictBytes(b64: string): Uint8Array | null {
  if (b64.length === 0 || b64.length % 4 !== 0) return null;
  const val = (c: number): number => {
    if (c >= 65 && c <= 90) return c - 65;
    if (c >= 97 && c <= 122) return c - 97 + 26;
    if (c >= 48 && c <= 57) return c - 48 + 52;
    if (c === 43) return 62;
    if (c === 47) return 63;
    return -1;
  };
  const out: number[] = [];
  const totalChunks = b64.length / 4;
  for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
    const off = chunkIdx * 4;
    const isLast = chunkIdx + 1 === totalChunks;
    const c0 = b64.charCodeAt(off);
    const c1 = b64.charCodeAt(off + 1);
    const c2 = b64.charCodeAt(off + 2);
    const c3 = b64.charCodeAt(off + 3);
    const a = val(c0);
    const b = val(c1);
    if (a < 0 || b < 0) return null;
    out.push((a << 2) | (b >> 4));
    if (c2 === 61) {
      if (!isLast || c3 !== 61 || (b & 0x0f) !== 0) return null;
      break;
    }
    const c = val(c2);
    if (c < 0) return null;
    out.push(((b & 0x0f) << 4) | (c >> 2));
    if (c3 === 61) {
      if (!isLast || (c & 0x03) !== 0) return null;
      break;
    }
    const d = val(c3);
    if (d < 0) return null;
    out.push(((c & 0x03) << 6) | d);
  }
  return Uint8Array.from(out);
}

const PNG_CRC32_TABLE: Uint32Array = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function computePngCrc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let i = start; i < end; i++) {
    crc = PNG_CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sanitizePngDataBytes(bytes: Uint8Array): Uint8Array | null {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.byteLength > 16 * 1024 * 1024 || bytes.byteLength < 33) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== sig[i]) return null;
  }
  const keptKinds = new Set([
    "IHDR",
    "PLTE",
    "tRNS",
    "gAMA",
    "cHRM",
    "sRGB",
    "sBIT",
    "bKGD",
    "pHYs",
    "IDAT",
    "IEND",
  ]);
  const chunks: Uint8Array[] = [bytes.subarray(0, 8)];
  let totalLen = 8;
  let pos = 8;
  let first = true;
  let sawIdat = false;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  while (pos < bytes.byteLength) {
    if (pos + 12 > bytes.byteLength) return null;
    const len = dv.getUint32(pos, false);
    const end = pos + 12 + len;
    if (end > bytes.byteLength) return null;
    const kind = String.fromCharCode(
      bytes[pos + 4],
      bytes[pos + 5],
      bytes[pos + 6],
      bytes[pos + 7],
    );
    const expectedCrc = dv.getUint32(pos + 8 + len, false);
    const actualCrc = computePngCrc32(bytes, pos + 4, pos + 8 + len);
    if (actualCrc !== expectedCrc) return null;
    if (kind === "acTL" || kind === "fcTL" || kind === "fdAT") return null;
    if (first) {
      if (kind !== "IHDR" || len !== 13) return null;
      const width = dv.getUint32(pos + 8, false);
      const height = dv.getUint32(pos + 12, false);
      const bitDepth = bytes[pos + 16];
      const colorType = bytes[pos + 17];
      const compression = bytes[pos + 18];
      const filter = bytes[pos + 19];
      const interlace = bytes[pos + 20];
      if (compression !== 0 || filter !== 0 || (interlace !== 0 && interlace !== 1)) {
        return null;
      }
      let channels = 0;
      if (colorType === 0 && (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16)) {
        channels = 1;
      } else if (colorType === 2 && (bitDepth === 8 || bitDepth === 16)) {
        channels = 3;
      } else if (colorType === 3 && (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8)) {
        channels = 1;
      } else if (colorType === 4 && (bitDepth === 8 || bitDepth === 16)) {
        channels = 2;
      } else if (colorType === 6 && (bitDepth === 8 || bitDepth === 16)) {
        channels = 4;
      } else {
        return null;
      }
      const rowBytes = Math.ceil((width * channels * bitDepth) / 8) + 1;
      if (
        width === 0 ||
        height === 0 ||
        width > 32768 ||
        height > 32768 ||
        width * height > 32_000_000 ||
        rowBytes * height > 32 * 1024 * 1024
      ) {
        return null;
      }
      first = false;
    } else if (kind === "IHDR") {
      return null;
    }
    if (kind === "IDAT") sawIdat = true;
    if (keptKinds.has(kind)) {
      const slice = bytes.subarray(pos, end);
      chunks.push(slice);
      totalLen += slice.byteLength;
    }
    pos = end;
    if (kind === "IEND") {
      if (len !== 0 || !sawIdat || pos !== bytes.byteLength) return null;
      const out = new Uint8Array(totalLen);
      let off = 0;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    }
  }
  return null;
}

function sanitizeJpegDataBytes(bytes: Uint8Array): Uint8Array | null {
  if (
    bytes.byteLength > 16 * 1024 * 1024 ||
    bytes.byteLength < 4 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8
  ) {
    return null;
  }
  const out: number[] = [0xff, 0xd8];
  let pos = 2;
  let sawSof = false;
  let sawSos = false;

  while (pos < bytes.byteLength) {
    if (bytes[pos] !== 0xff) return null;
    while (pos < bytes.byteLength && bytes[pos] === 0xff) pos++;
    if (pos >= bytes.byteLength) return null;
    const marker = bytes[pos++];
    if (marker === 0x00 || marker === 0xd8) return null;
    if (marker === 0xd9) {
      if (!sawSof || !sawSos || pos !== bytes.byteLength) return null;
      out.push(0xff, 0xd9);
      return Uint8Array.from(out);
    }
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      out.push(0xff, marker);
      continue;
    }
    if (pos + 2 > bytes.byteLength) return null;
    const segLen = (bytes[pos] << 8) | bytes[pos + 1];
    if (segLen < 2 || pos + segLen > bytes.byteLength) return null;
    if (
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    ) {
      sawSof = true;
    }
    if (marker === 0xfe || (marker >= 0xe1 && marker <= 0xef)) {
      pos += segLen;
    } else if (marker === 0xe0) {
      const segStart = pos + 2;
      const segEnd = pos + segLen;
      if (
        segEnd - segStart >= 14 &&
        bytes[segStart] === 0x4a &&
        bytes[segStart + 1] === 0x46 &&
        bytes[segStart + 2] === 0x49 &&
        bytes[segStart + 3] === 0x46 &&
        bytes[segStart + 4] === 0x00
      ) {
        out.push(0xff, 0xe0, 0x00, 0x10);
        for (let i = 0; i < 12; i++) out.push(bytes[segStart + i]);
        out.push(0x00, 0x00);
      }
      pos += segLen;
    } else if (marker === 0xda) {
      sawSos = true;
      out.push(0xff, marker);
      for (let i = 0; i < segLen; i++) out.push(bytes[pos + i]);
      pos += segLen;
      const scanStart = pos;
      while (pos < bytes.byteLength) {
        if (bytes[pos] !== 0xff) {
          pos++;
          continue;
        }
        const ffPos = pos;
        let look = pos + 1;
        while (look < bytes.byteLength && bytes[look] === 0xff) look++;
        if (look >= bytes.byteLength) return null;
        const nextMarker = bytes[look];
        if (nextMarker === 0x00 || (nextMarker >= 0xd0 && nextMarker <= 0xd7)) {
          pos = look + 1;
        } else {
          pos = ffPos;
          break;
        }
      }
      for (let i = scanStart; i < pos; i++) out.push(bytes[i]);
    } else {
      out.push(0xff, marker);
      for (let i = 0; i < segLen; i++) out.push(bytes[pos + i]);
      pos += segLen;
    }
  }
  return null;
}

function validateAndSanitizeImageDataUri(uri: string): string {
  const compact = uri.replace(/\s+/g, "");
  const m = SAFE_RASTER_DATA_URI_RE.exec(compact);
  if (!m) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      "SVG <image> href must be an inline base64-encoded PNG or JPEG data URI",
    );
  }
  const kind = m[1];
  const raw = decodeBase64StrictBytes(m[2]);
  if (!raw) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      "SVG <image> base64 data URI has malformed padding or length",
    );
  }
  const stripped = kind === "png" ? sanitizePngDataBytes(raw) : sanitizeJpegDataBytes(raw);
  if (!stripped) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      `SVG <image> embedded ${kind.toUpperCase()} data is malformed, animated, or exceeds 16 MiB`,
    );
  }
  return `data:image/${kind};base64,${encodeBase64StdBytes(stripped)}`;
}

/**
 * Pure-TS XML-AST SVG firewall matching `osi-core::sanitize_svg` byte-for-byte.
 * Refuses `<script>`, `<svg:script>`, `<foreignObject>`, `<switch>`, `<filter>`,
 * `<mask>`, `<pattern>`, `<marker>`, `<symbol>`, `<textPath>`, `on*` event attributes,
 * external URLs, DTD/XXE declarations, and nested `<use>` expansion bombs.
 */
export function inspectAndValidateOsiSvg(svgText: string): {
  cleanSvg: string;
  cleanSha256: string;
  hasEmbeddedRaster: boolean;
} {
  assertValidXml10RawString(svgText);
  // XML 1.0 §2.11 end-of-line normalization: \r\n and standalone \r -> \n before parsing
  const normalizedXml = svgText.replace(/\r\n?/g, "\n");
  const trimmed = normalizedXml.trim();
  if (!trimmed.startsWith("<")) {
    throw new OsiHandoffError("HANDOFF_SVG_FIREWALL", "SVG payload must begin with XML/SVG markup");
  }
  if (/<![ \t\r\n]*(?:DOCTYPE|ENTITY|ATTLIST|ELEMENT|NOTATION)\b/i.test(trimmed)) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      "SVG contains forbidden DTD / ENTITY declaration",
    );
  }
  const afterXmlDecl = trimmed.replace(/^<\?xml\s[^?]*\?>\s*/i, "");
  if (/<\?/.test(afterXmlDecl)) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      "SVG contains forbidden XML processing instruction",
    );
  }

  let root: SvgXmlNode;
  try {
    root = parseSvgXmlAst(trimmed);
  } catch (err) {
    if (err instanceof OsiHandoffError) throw err;
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      `Malformed SVG XML: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (root.localName !== "svg") {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      `SVG root element must be <svg>, got <${root.tag}>`,
    );
  }

  const SVG_NS = "http://www.w3.org/2000/svg";
  const XML_NS = "http://www.w3.org/XML/1998/namespace";
  type NsScope = Readonly<Record<string, string>>;

  const extendNsScope = (node: SvgXmlNode, parentScope: NsScope): NsScope => {
    let next: Record<string, string> | null = null;
    for (const rawKey of Object.keys(node.attrs)) {
      if (rawKey === "xmlns") {
        if (!next) next = { ...parentScope };
        next[""] = node.attrs[rawKey];
      } else if (rawKey.startsWith("xmlns:")) {
        const pref = rawKey.slice(6);
        if (!pref) {
          throw new OsiHandoffError("HANDOFF_SVG_FIREWALL", "Empty xmlns prefix declaration");
        }
        if (!next) next = { ...parentScope };
        next[pref] = node.attrs[rawKey];
      }
    }
    return next ?? parentScope;
  };

  const resolveElementNs = (node: SvgXmlNode, scope: NsScope, isRoot: boolean): string => {
    const colonIdx = node.tag.indexOf(":");
    if (colonIdx >= 0) {
      const pref = node.tag.slice(0, colonIdx);
      if (pref === "xml") return XML_NS;
      const uri = Object.hasOwn(scope, pref) ? scope[pref] : undefined;
      if (!uri) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `Undeclared XML namespace prefix "${pref}" on <${node.tag}>`,
        );
      }
      return uri;
    }
    if (Object.hasOwn(scope, "")) return scope[""];
    return isRoot ? SVG_NS : SVG_NS;
  };

  const rootScope = extendNsScope(root, { xml: XML_NS });
  const rootNs = resolveElementNs(root, rootScope, true);
  if (rootNs !== SVG_NS) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      `SVG root namespace must be "${SVG_NS}", got "${rootNs}"`,
    );
  }

  const rules: OsiCssRule[] = [];
  const ids = new Map<string, SvgXmlNode>();
  const duplicateIds = new Set<string>();
  const sanitizedImageUris = new WeakMap<SvgXmlNode, string>();
  const resolvedNodeNs = new WeakMap<SvgXmlNode, string>();
  let hasEmbeddedRaster = false;

  const collectKept = (
    node: SvgXmlNode,
    depth: number,
    insideMeta: boolean,
    parentScope: NsScope,
  ): void => {
    if (depth > 128) {
      throw new OsiHandoffError("HANDOFF_SVG_FIREWALL", "SVG exceeds maximum nesting depth (128)");
    }
    const scope = depth === 0 ? rootScope : extendNsScope(node, parentScope);
    const elemNs = depth === 0 ? rootNs : resolveElementNs(node, scope, false);
    resolvedNodeNs.set(node, elemNs);

    const localExact = node.localName;
    const local = localExact.toLowerCase();
    if (elemNs !== SVG_NS) {
      if (
        OSI_CORE_UNSUPPORTED_ELEMENTS.has(local) ||
        local === "script" ||
        local === "iframe" ||
        local === "embed" ||
        local === "object"
      ) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG contains forbidden element <${node.tag}>`,
        );
      }
      for (const rawAttrName of Object.keys(node.attrs)) {
        const fullLower = rawAttrName.toLowerCase();
        const attrLocal = getSvgLocalName(fullLower);
        if (fullLower.startsWith("on") || attrLocal.startsWith("on")) {
          throw new OsiHandoffError(
            "HANDOFF_SVG_FIREWALL",
            `SVG contains forbidden inline event handler attribute "${rawAttrName}"`,
          );
        }
      }
      return;
    }
    if (local === "script" || OSI_CORE_UNSUPPORTED_ELEMENTS.has(local)) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG uses unsupported or forbidden element <${node.tag}> rejected by osi-core SVG firewall`,
      );
    }
    if (
      !insideMeta &&
      !OSI_CORE_SVG_ELEMENTS.has(localExact) &&
      !OSI_CORE_NON_VISUAL_INERT_ELEMENTS.has(localExact)
    ) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG contains forbidden or unknown element <${node.tag}>`,
      );
    }

    const isMetaNode = localExact === "metadata" || localExact === "title" || localExact === "desc";
    if (insideMeta && (local === "style" || local === "use" || local === "image")) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG forbids <${node.tag}> nested inside metadata/title/desc`,
      );
    }

    for (const rawAttrName of Object.keys(node.attrs)) {
      const attrVal = node.attrs[rawAttrName];
      const fullLower = rawAttrName.toLowerCase();
      const attrLocal = getSvgLocalName(fullLower);
      if (fullLower.startsWith("on") || attrLocal.startsWith("on")) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG contains forbidden inline event handler attribute "${rawAttrName}"`,
        );
      }
      if (attrLocal === "src" || attrLocal === "action" || attrLocal === "formaction") {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG contains forbidden URI attribute "${rawAttrName}"`,
        );
      }
      if (!insideMeta && !isMetaNode && attrLocal === "href" && fullLower !== "xmlns:xlink") {
        const trimmedUri = attrVal.trim();
        if (localExact === "image") {
          sanitizedImageUris.set(node, validateAndSanitizeImageDataUri(trimmedUri));
          hasEmbeddedRaster = true;
        } else if (localExact === "use") {
          if (!INTERNAL_FRAGMENT_ID_RE.test(trimmedUri)) {
            throw new OsiHandoffError(
              "HANDOFF_SVG_FIREWALL",
              `SVG <use> href "${trimmedUri}" must reference a valid local "#id"`,
            );
          }
        } else if (localExact === "a") {
          // <a> is unwrapped to <g>/<tspan> with href stripped (matching osi-core::sanitize_svg),
          // while still rejecting active javascript:/vbscript:/data: URI payloads.
          if (/javascript:|vbscript:|data:/i.test(decodeCssEscapes(trimmedUri.replace(/[\x00-\x20]+/g, "")))) {
            throw new OsiHandoffError(
              "HANDOFF_SVG_FIREWALL",
              `SVG <a> attribute "${rawAttrName}" contains forbidden URI scheme`,
            );
          }
        } else {
          throw new OsiHandoffError(
            "HANDOFF_SVG_FIREWALL",
            `SVG attribute "${rawAttrName}" is not permitted on <${node.tag}>`,
          );
        }
      } else if (!insideMeta && !isMetaNode && attrLocal === "style") {
        validateSafeSvgCss(attrVal, `style attribute on <${node.tag}>`);
        parseOsiCssDeclarations(attrVal);
      } else if (
        !insideMeta &&
        !isMetaNode &&
        (/url\s*\(/i.test(attrVal) || /javascript:|vbscript:|data:/i.test(attrVal))
      ) {
        validateSafeSvgCss(attrVal, `attribute "${rawAttrName}" on <${node.tag}>`);
        if (/javascript:|vbscript:|data:/i.test(decodeCssEscapes(attrVal))) {
          throw new OsiHandoffError(
            "HANDOFF_SVG_FIREWALL",
            `SVG attribute "${rawAttrName}" contains forbidden URI scheme`,
          );
        }
      }
    }

    if (insideMeta || isMetaNode) {
      for (const child of node.children) {
        collectKept(child, depth + 1, true, scope);
      }
      return;
    }

    if (local === "style") {
      if (node.text.length > 0) {
        validateSafeSvgCss(node.text, "<style> block");
        parseOsiStylesheet(node.text, rules);
      }
      return;
    }

    const idVal = Object.hasOwn(node.attrs, "id") ? node.attrs.id : undefined;
    if (idVal !== undefined && isOsiLocalId(idVal)) {
      if (ids.has(idVal)) {
        duplicateIds.add(idVal);
      } else {
        ids.set(idVal, node);
      }
    }

    for (const child of node.children) {
      collectKept(child, depth + 1, false, scope);
    }
  };

  collectKept(root, 0, false, { xml: XML_NS });

  const sortedRules = rules
    .map((r, idx) => ({ r, idx }))
    .sort((a, b) => a.r.specificity - b.r.specificity || a.idx - b.idx)
    .map((x) => x.r);

  const countUseExpansion = (target: SvgXmlNode): number => {
    let count = 0;
    const stack: SvgXmlNode[] = [target];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur !== target && cur.localName.toLowerCase() === "use") {
        return 0;
      }
      count++;
      for (const c of cur.children) stack.push(c);
    }
    return count;
  };
  let totalUseNodes = 0;
  const useCostCache = new WeakMap<SvgXmlNode, number>();

  const outParts: string[] = [];
  const emitNode = (node: SvgXmlNode, depth: number, insideText = false): void => {
    const elemNs = resolvedNodeNs.get(node);
    if (elemNs !== SVG_NS) return;

    const localExact = node.localName;
    if (OSI_CORE_NON_VISUAL_INERT_ELEMENTS.has(localExact)) return;
    const mapped = OSI_CORE_SVG_ELEMENTS.get(localExact);
    if (!mapped) {
      throw new OsiHandoffError(
        "HANDOFF_SVG_FIREWALL",
        `SVG element <${node.tag}> cannot be emitted cleanly`,
      );
    }
    const isAnchor = localExact === "a";
    const canonicalName = isAnchor ? (insideText ? "tspan" : "g") : mapped;

    let resolvedHref: string | undefined;
    if (canonicalName === "image") {
      resolvedHref = sanitizedImageUris.get(node);
      if (!resolvedHref) {
        const rawHref =
          (Object.hasOwn(node.attrs, "href") ? node.attrs.href : undefined) ??
          (Object.hasOwn(node.attrs, "xlink:href") ? node.attrs["xlink:href"] : undefined) ??
          "";
        resolvedHref = validateAndSanitizeImageDataUri(rawHref);
        hasEmbeddedRaster = true;
      }
    } else if (canonicalName === "use") {
      const rawHref = (
        (Object.hasOwn(node.attrs, "href") ? node.attrs.href : undefined) ??
        (Object.hasOwn(node.attrs, "xlink:href") ? node.attrs["xlink:href"] : undefined) ??
        ""
      ).trim();
      const targetId = rawHref.startsWith("#") ? rawHref.slice(1) : "";
      if (!isOsiLocalId(targetId) || duplicateIds.has(targetId)) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG <use> target "#${targetId}" is missing or ambiguous`,
        );
      }
      const found = ids.get(targetId);
      if (!found || found === node) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG <use> target "#${targetId}" does not resolve to a valid non-self element`,
        );
      }
      let cost = useCostCache.get(found);
      if (cost === undefined) {
        cost = countUseExpansion(found);
        useCostCache.set(found, cost);
      }
      if (cost <= 0) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG <use> target "#${targetId}" nests another <use>`,
        );
      }
      totalUseNodes += cost;
      if (totalUseNodes > 1_000_000) {
        throw new OsiHandoffError("HANDOFF_SVG_FIREWALL", "SVG <use> expansion exceeds 1,000,000 nodes");
      }
      resolvedHref = `#${targetId}`;
    }

    outParts.push(`<${canonicalName}`);
    if (depth === 0) {
      outParts.push(' xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"');
    }
    if (resolvedHref !== undefined) {
      outParts.push(` xlink:href="${resolvedHref}"`);
    }

    let inlineStyle = "";
    for (const rawKey of Object.keys(node.attrs)) {
      const value = node.attrs[rawKey];
      if (rawKey === "xml:space" && value === "preserve") {
        outParts.push(' xml:space="preserve"');
        continue;
      }
      if (rawKey === "xmlns" || rawKey.includes(":")) {
        if (
          rawKey.toLowerCase() === "xlink:href" &&
          canonicalName !== "use" &&
          canonicalName !== "image" &&
          !isAnchor
        ) {
          throw new OsiHandoffError(
            "HANDOFF_SVG_FIREWALL",
            `SVG attribute "${rawKey}" is not permitted on <${canonicalName}>`,
          );
        }
        continue;
      }
      if (rawKey === "style") {
        inlineStyle = value;
      } else if (
        (rawKey === "id" && isOsiLocalId(value)) ||
        (OSI_CORE_ATTRIBUTES.has(rawKey) && isOsiSafeAttrValue(rawKey, value))
      ) {
        outParts.push(` ${rawKey}="${escapeOsiSvgText(value)}"`);
      } else if (
        !(rawKey === "href" && (canonicalName === "use" || canonicalName === "image" || isAnchor)) &&
        !isOsiHarmlessAttr(rawKey, value)
      ) {
        throw new OsiHandoffError(
          "HANDOFF_SVG_FIREWALL",
          `SVG attribute "${rawKey}" on <${canonicalName}> is unsupported or unsafe under osi-core SVG firewall`,
        );
      }
    }

    const cssDecls: string[] = [];
    for (const rule of sortedRules) {
      if (matchesOsiCssRule(rule, node, canonicalName)) {
        cssDecls.push(...rule.css);
      }
    }
    if (inlineStyle.length > 0) {
      cssDecls.push(...parseOsiCssDeclarations(inlineStyle));
    }
    if (cssDecls.length > 0) {
      outParts.push(` style="${escapeOsiSvgText(cssDecls.join("; "))}"`);
    }
    outParts.push(">");

    const nextInsideText = insideText || canonicalName === "text" || canonicalName === "tspan";
    if (canonicalName === "text" || canonicalName === "tspan") {
      for (const item of node.items) {
        if (item.kind === "text") {
          outParts.push(escapeOsiSvgText(item.text));
        } else {
          emitNode(item.node, depth + 1, nextInsideText);
        }
      }
    } else {
      for (const child of node.children) {
        emitNode(child, depth + 1, nextInsideText);
      }
    }

    outParts.push(`</${canonicalName}>`);
  };

  emitNode(root, 0, false);
  const cleanSvg = outParts.join("");
  if (!cleanSvg.startsWith("<svg ")) {
    throw new OsiHandoffError(
      "HANDOFF_SVG_FIREWALL",
      "Sanitized SVG output is empty or missing canonical <svg> root",
    );
  }
  return {
    cleanSvg,
    cleanSha256: sha256HexFallback(cleanSvg),
    hasEmbeddedRaster,
  };
}

/**
 * Strict XML-AST SVG firewall returning canonical `osi-core::sanitize_svg` SVG XML.
 * Throws `OsiHandoffError("HANDOFF_SVG_FIREWALL", ...)` on any unsafe or unsupported element/attribute.
 */
export function sanitizeSvgForHandoff(svg: string): string {
  return inspectAndValidateOsiSvg(svg).cleanSvg;
}

function buildStyleContract(): OsiStyleContract {
  return {
    paletteId: "okabe-ito",
    paletteColors: [...OKABE_ITO_PALETTE],
    fontFloorPt: 7,
  };
}

function buildCoreStyleContract(): OsiCoreStyleContract {
  return {
    paletteId: "okabe-ito",
    fontFloorPt: 7,
  };
}

const ALLOWED_ENVELOPE_KEYS = new Set([
  "schemaVersion",
  "handoffId",
  "fromApp",
  "toApp",
  "payloadContract",
  "mimeType",
  "label",
  "artifactId",
  "fileName",
  "sizeBytes",
  "rawSha256",
  "cleanSha256",
  "calibration",
  "styleContract",
  "provenance",
  "createdAtIso",
  "consumedAtIso",
]);
const ALLOWED_PROVENANCE_KEYS = new Set([
  "sourceSha256",
  "rawInputSha256s",
  "reproScriptSha256",
  "runId",
  "designRef",
]);
const ALLOWED_STYLE_CONTRACT_KEYS = new Set(["paletteId", "fontFloorPt", "journalPreset"]);
const ALLOWED_PAYLOAD_CONTRACTS = new Set([
  "osi.panel.svg/1",
  "osi.panel.svg-raster/1",
  "osi.panel.png/1",
  "osi.table/1",
  "osi.plate/1",
  "osi.roi/1",
  "osi.design/1",
]);
const MIME_BASE_RE =
  /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const MIME_PARAM_RE = /^ *[A-Za-z0-9_.-]+=[ !#-<>-~]+$/;
const ISO_DATETIME_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidRfc2045MimeType(mime: string): boolean {
  if (typeof mime !== "string" || mime.length < 3 || mime.length > 256) return false;
  const parts = mime.split(";");
  if (!MIME_BASE_RE.test(parts[0])) return false;
  for (let i = 1; i < parts.length; i++) {
    if (!MIME_PARAM_RE.test(parts[i])) return false;
  }
  return true;
}

export function validateOsiHandoffV2Envelope(envelope: OsiHandoffV2Envelope): OsiHandoffV2Envelope {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", "Envelope must be a JSON object");
  }
  for (const key of Object.keys(envelope as unknown as Record<string, unknown>)) {
    if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
      throw new OsiHandoffError(
        "HANDOFF_INVALID_ENVELOPE",
        `Unknown top-level envelope property "${key}" (additionalProperties: false)`,
      );
    }
  }
  if (envelope.schemaVersion !== OSI_HANDOFF_V2_SCHEMA) {
    throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", "Invalid schemaVersion");
  }
  if (!UUID_ANY_LOWER_RE.test(envelope.handoffId)) {
    throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", `Invalid handoffId "${envelope.handoffId}"`);
  }
  if (!APP_SLUG_RE.test(envelope.fromApp) || !APP_SLUG_RE.test(envelope.toApp)) {
    throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", "Invalid fromApp or toApp slug");
  }
  if (!ALLOWED_PAYLOAD_CONTRACTS.has(envelope.payloadContract)) {
    throw new OsiHandoffError(
      "HANDOFF_INVALID_ENVELOPE",
      `Unsupported payloadContract "${String(envelope.payloadContract)}"`,
    );
  }
  if (!isValidRfc2045MimeType(envelope.mimeType)) {
    throw new OsiHandoffError(
      "HANDOFF_INVALID_ENVELOPE",
      `Invalid RFC 2045 mimeType "${String(envelope.mimeType)}"`,
    );
  }
  if (
    typeof envelope.label !== "string" ||
    envelope.label.length > 512 ||
    /[\x00-\x1f\x7f-\x9f]/.test(envelope.label) ||
    hasLoneSurrogate(envelope.label) ||
    envelope.label !== envelope.label.normalize("NFC")
  ) {
    throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", "Invalid envelope label");
  }
  if (!UUID_V7_LOWER_RE.test(envelope.artifactId)) {
    throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", `Invalid UUIDv7 artifactId "${envelope.artifactId}"`);
  }
  if (
    typeof envelope.fileName !== "string" ||
    !FILE_NAME_RE.test(envelope.fileName) ||
    envelope.fileName.endsWith(".") ||
    envelope.fileName.toLowerCase() === "envelope.json" ||
    envelope.fileName.toLowerCase() === "handoff.json"
  ) {
    throw new OsiHandoffError("HANDOFF_UNSAFE_PATH", `Invalid fileName "${envelope.fileName}"`);
  }
  if (
    typeof envelope.sizeBytes !== "number" ||
    !Number.isInteger(envelope.sizeBytes) ||
    envelope.sizeBytes < 0
  ) {
    throw new OsiHandoffError(
      "HANDOFF_INVALID_ENVELOPE",
      `Invalid sizeBytes "${String(envelope.sizeBytes)}"`,
    );
  }
  if (typeof envelope.createdAtIso !== "string" || !ISO_DATETIME_RE.test(envelope.createdAtIso)) {
    throw new OsiHandoffError(
      "HANDOFF_INVALID_ENVELOPE",
      `Invalid createdAtIso "${String(envelope.createdAtIso)}"`,
    );
  }
  const maybeConsumed = (envelope as unknown as Record<string, unknown>).consumedAtIso;
  if (
    maybeConsumed !== undefined &&
    (typeof maybeConsumed !== "string" || !ISO_DATETIME_RE.test(maybeConsumed))
  ) {
    throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", "Invalid consumedAtIso");
  }
  if (hasOsiAbsolutePathToken(envelope)) {
    throw new OsiHandoffError(
      "HANDOFF_UNSAFE_PATH",
      "Envelope contains a host filesystem path or backslash token disallowed by osi-core",
    );
  }
  if (!SHA256_LOWER_RE.test(envelope.rawSha256)) {
    throw new OsiHandoffError("HANDOFF_INVALID_DIGEST", "Invalid rawSha256");
  }
  if (envelope.payloadContract.startsWith("osi.panel.svg")) {
    if (!envelope.cleanSha256 || !SHA256_LOWER_RE.test(envelope.cleanSha256)) {
      throw new OsiHandoffError("HANDOFF_INVALID_DIGEST", "SVG envelope requires cleanSha256");
    }
  } else if (envelope.cleanSha256 !== undefined && !SHA256_LOWER_RE.test(envelope.cleanSha256)) {
    throw new OsiHandoffError("HANDOFF_INVALID_DIGEST", "Invalid cleanSha256");
  }
  if (!envelope.provenance || typeof envelope.provenance !== "object" || Array.isArray(envelope.provenance)) {
    throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", "Envelope requires provenance object");
  }
  for (const pKey of Object.keys(envelope.provenance as unknown as Record<string, unknown>)) {
    if (!ALLOWED_PROVENANCE_KEYS.has(pKey)) {
      throw new OsiHandoffError(
        "HANDOFF_INVALID_ENVELOPE",
        `Unknown provenance property "${pKey}" (additionalProperties: false)`,
      );
    }
  }
  if (!SHA256_LOWER_RE.test(envelope.provenance.sourceSha256)) {
    throw new OsiHandoffError("HANDOFF_INVALID_DIGEST", "Invalid provenance.sourceSha256");
  }
  if (
    !Array.isArray(envelope.provenance.rawInputSha256s) ||
    !envelope.provenance.rawInputSha256s.every((h) => typeof h === "string" && SHA256_LOWER_RE.test(h))
  ) {
    throw new OsiHandoffError("HANDOFF_INVALID_DIGEST", "Invalid provenance.rawInputSha256s");
  }
  if (
    envelope.provenance.reproScriptSha256 !== undefined &&
    !SHA256_LOWER_RE.test(envelope.provenance.reproScriptSha256)
  ) {
    throw new OsiHandoffError("HANDOFF_INVALID_DIGEST", "Invalid provenance.reproScriptSha256");
  }
  if (envelope.styleContract !== undefined) {
    if (!envelope.styleContract || typeof envelope.styleContract !== "object" || Array.isArray(envelope.styleContract)) {
      throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", "Invalid styleContract");
    }
    for (const sKey of Object.keys(envelope.styleContract as unknown as Record<string, unknown>)) {
      if (!ALLOWED_STYLE_CONTRACT_KEYS.has(sKey)) {
        throw new OsiHandoffError(
          "HANDOFF_INVALID_ENVELOPE",
          `Unknown styleContract property "${sKey}" (additionalProperties: false)`,
        );
      }
    }
    if (
      typeof envelope.styleContract.paletteId !== "string" ||
      envelope.styleContract.paletteId.trim().length === 0 ||
      typeof envelope.styleContract.fontFloorPt !== "number" ||
      !Number.isFinite(envelope.styleContract.fontFloorPt) ||
      envelope.styleContract.fontFloorPt < 7
    ) {
      throw new OsiHandoffError("HANDOFF_INVALID_ENVELOPE", "Invalid styleContract fields");
    }
  }
  rfc8785CanonicalJson(envelope);
  return envelope;
}

async function buildConstructProvenance(construct: Construct): Promise<OsiProvenance> {
  const slug = sanitizeHandoffSlug(construct.name);
  const canonicalSource = rfc8785CanonicalJson({
    id: construct.id,
    name: construct.name,
    topology: construct.topology,
    moleculeType: construct.moleculeType,
    sequence: construct.sequence ?? "",
    featureCount: construct.features?.length ?? 0,
    primerCount: construct.primers?.length ?? 0,
  });
  const sourceSha256 = await sha256Hex(canonicalSource);
  return {
    sourceUri: `vault://Plasmids/${slug}`,
    sourceSha256,
    rawInputSha256s: [sourceSha256],
    appVersion: BIO_CORE_VERSION,
  };
}

function isReplicateDesignEligible(samples: readonly OsiDesignSample[]): boolean {
  if (samples.length < 2) return false;
  const unitsByCondition = new Map<string, Set<string>>();
  for (const s of samples) {
    let set = unitsByCondition.get(s.condition);
    if (!set) {
      set = new Set<string>();
      unitsByCondition.set(s.condition, set);
    }
    set.add(s.unitId);
  }
  for (const units of unitsByCondition.values()) {
    if (units.size < 2) return false;
  }
  return true;
}

/**
 * Build a structured `osi-handoff-v2` + `.strict()` `SigCurve` `SuiteHandoffPayloadSchema`
 * payload and canonical `osi-core` `envelope.json` manifest for SigCurve.
 */
export async function buildSigCurveHandoffPayload(
  construct: Construct,
): Promise<SigCurveHandoffPayload> {
  const seq = construct.sequence ?? "";
  const seqLen = seq.length;
  const slug = sanitizeHandoffSlug(construct.name);
  const nowMs = Date.now();
  const sentAt = new Date(nowMs).toISOString();

  const rowTitles: string[] = [];
  const rowTypes: string[] = [];
  const starts: (number | null)[] = [];
  const ends: (number | null)[] = [];
  const lengths: (number | null)[] = [];
  const strands: (number | null)[] = [];
  const samples: OsiDesignSample[] = [];

  const usedRowTitles = new Set<string>();
  const allocateUniqueRowTitle = (rawTitle: string): string => {
    const clean = rawTitle.normalize("NFC").replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim() || "Row";
    if (!usedRowTitles.has(clean)) {
      usedRowTitles.add(clean);
      return clean;
    }
    let idx = 2;
    while (usedRowTitles.has(`${clean} (${idx})`)) idx++;
    const unique = `${clean} (${idx})`;
    usedRowTitles.add(unique);
    return unique;
  };

  const features = construct.features ?? [];
  for (let i = 0; i < features.length; i++) {
    const feat = features[i];
    const segs = feat.segments ?? [];
    const firstStart = segs[0]?.start ?? 0;
    const lastEnd = segs[segs.length - 1]?.end ?? firstStart;

    let lengthBp = 0;
    for (const seg of segs) {
      if (seqLen > 0) {
        const s0 = Math.max(0, Math.min(seqLen, seg.start));
        const e0 = Math.max(0, Math.min(seqLen, seg.end));
        lengthBp += e0 >= s0 ? e0 - s0 : (seqLen - s0) + e0;
      } else {
        lengthBp += Math.max(0, seg.end - seg.start);
      }
    }

    const title = allocateUniqueRowTitle((feat.name || feat.label || "").trim() || `Feature ${i + 1}`);
    const type = (feat.type || "").trim() || "misc_feature";
    const startBp = firstStart + 1;
    const endBp = lastEnd;
    const strand = typeof feat.strand === "number" ? feat.strand : 1;

    rowTitles.push(title);
    rowTypes.push(type);
    starts.push(startBp);
    ends.push(endBp);
    lengths.push(lengthBp);
    strands.push(strand);
    samples.push({
      sampleId: title,
      unitId: `${slug}_feature_${i + 1}`,
      condition: type,
      role: "test",
    });
  }

  const primers = construct.primers ?? [];
  for (let i = 0; i < primers.length; i++) {
    const primer = primers[i];
    const pSeq = primer.sequence ?? "";
    const title = allocateUniqueRowTitle((primer.name || "").trim() || `Primer ${i + 1}`);
    const rawStart = primer.start ?? 0;
    const rawEnd = primer.end ?? pSeq.length;
    const startBp = rawStart + 1;
    const endBp = rawEnd;
    let coordSpanBp: number;
    if (construct.topology === "circular" && seqLen > 0 && rawStart > rawEnd) {
      const s0 = Math.max(0, Math.min(seqLen, rawStart));
      const e0 = Math.max(0, Math.min(seqLen, rawEnd));
      coordSpanBp = (seqLen - s0) + e0;
    } else {
      coordSpanBp = Math.max(0, rawEnd - rawStart);
    }
    const lengthBp = pSeq.length > 0 ? pSeq.length : coordSpanBp;
    const strand = typeof primer.strand === "number" ? primer.strand : 1;

    rowTitles.push(title);
    rowTypes.push("primer");
    starts.push(startBp);
    ends.push(endBp);
    lengths.push(lengthBp);
    strands.push(strand);
    samples.push({
      sampleId: title,
      unitId: `${slug}_primer_${i + 1}`,
      condition: "primer",
      role: "test",
    });
  }

  if (rowTitles.length === 0) {
    const title = allocateUniqueRowTitle(construct.name.trim() || "Construct");
    const type = construct.topology || "circular";
    rowTitles.push(title);
    rowTypes.push(type);
    starts.push(seqLen > 0 ? 1 : 0);
    ends.push(seqLen);
    lengths.push(seqLen);
    strands.push(1);
    samples.push({
      sampleId: title,
      unitId: `${slug}_construct_1`,
      condition: type,
      role: "test",
    });
  }

  const studyTitle = truncateUtf16Safe(
    sanitizeEnvelopeLabel(`${construct.name} Features & Primers`),
    200,
  ).trim() || "pStash Features & Primers";
  const tableId = `pstash-${slug.slice(0, 48)}-annotations`;
  const table: SigCurveHandoffTable = {
    id: tableId,
    title: studyTitle,
    yTitle: "Coordinate / Length (bp)",
    yUnits: "bp",
    kind: "column",
    rowTitles,
    rowTypes,
    columns: [
      { id: "start-bp", name: "Start (bp)", unit: "bp", values: starts },
      { id: "end-bp", name: "End (bp)", unit: "bp", values: ends },
      { id: "length-bp", name: "Length (bp)", unit: "bp", values: lengths },
      { id: "strand", name: "Strand", unit: "strand", values: strands },
    ],
  };

  const design: OsiDesignV1 = {
    schemaVersion: "design.v1",
    experimentalUnit: "construct_feature",
    unitVsCondition: "nested",
    source: "inferred_from_filename",
    samples,
  };
  const designEligible = isReplicateDesignEligible(samples);

  const provenance = await buildConstructProvenance(construct);
  const handoffId = generateOsiUuidV4();
  const artifactId = generateOsiUuidV7(nowMs);
  const coreStyle = buildCoreStyleContract();

  const wirePayload: SigCurveSuiteWirePayload = {
    protocol: "osi-handoff-v2",
    sourceApp: "pstash",
    sourceVersion: BIO_CORE_VERSION,
    handoffId,
    sentAt,
    studyTitle,
    payloadContract: "osi.table/1",
    tables: [
      {
        id: table.id,
        title: table.title,
        yTitle: table.yTitle,
        yUnits: table.yUnits,
        kind: "column",
        rowTitles: table.rowTitles,
        columns: table.columns.map((c) => ({
          id: c.id,
          name: c.name,
          values: c.values,
        })),
      },
    ],
    // Omit sampleMetadata whenever !designEligible so SigCurve cannot
    // reconstruct an ineligible biological design / Nested REML model on plasmid descriptors.
    ...(designEligible
      ? {
          sampleMetadata: samples.map((s) => ({
            sampleId: s.sampleId,
            unitId: s.unitId,
            condition: s.condition,
            role: "test" as const,
          })),
          design,
        }
      : {}),
    provenance: {
      sourceSha256: provenance.sourceSha256,
      rawInputSha256s: provenance.rawInputSha256s,
      appVersion: provenance.appVersion,
    },
    styleContract: coreStyle,
  };

  const wireCanonicalJson = rfc8785CanonicalJson(wirePayload);
  const wireBytes = new TextEncoder().encode(wireCanonicalJson);
  const rawSha256 = await sha256Hex(wireBytes);

  const fileName = `${slug}.osi-handoff.json`;
  const envelope = validateOsiHandoffV2Envelope({
    schemaVersion: "osi-handoff-v2",
    handoffId,
    fromApp: "pstash",
    toApp: "sigcurve",
    payloadContract: "osi.table/1",
    mimeType: "application/json",
    label: studyTitle,
    artifactId,
    fileName,
    sizeBytes: wireBytes.byteLength,
    rawSha256,
    styleContract: coreStyle,
    provenance: {
      sourceSha256: provenance.sourceSha256,
      rawInputSha256s: provenance.rawInputSha256s,
    },
    createdAtIso: sentAt,
  });
  const envelopeCanonicalJson = rfc8785CanonicalJson(envelope);

  return {
    schemaVersion: "osi-handoff-v2",
    compatProtocol: "sigcurve-handoff-v1",
    fromApp: "pstash",
    toApp: "sigcurve",
    payloadContract: "osi.table/1",
    mimeType: "application/json",
    appVersion: BIO_CORE_VERSION,
    handoffId,
    artifactId,
    table,
    design,
    designEligible,
    provenance,
    rawSha256,
    styleContract: buildStyleContract(),
    wirePayload,
    wireCanonicalJson,
    envelope,
    envelopeCanonicalJson,
  };
}

/**
 * Build a publication vector SVG `osi-handoff-v2` payload for FigSmith (`osi.panel.svg/1`),
 * validated and canonicalized through the exact `osi-core::sanitize_svg` XML-AST firewall.
 */
export async function buildFigSmithSvgHandoffPayload(
  construct: Construct,
  options?: FigSmithHandoffOptions,
): Promise<FigSmithSvgHandoffPayload> {
  const useCircular =
    construct.topology === "circular" && (options?.mapMode ?? "circular") === "circular";

  const widthMm = options?.widthMm ?? (useCircular ? 90 : 120);
  const heightMm = options?.heightMm ?? (useCircular ? 90 : 60);

  const rawSvg = useCircular
    ? exportCircularMapSvg(construct, {
        theme: "light",
        enzymes: options?.enzymes,
        maxEnzymes: 12,
        showScaleBar: true,
        widthMm,
        heightMm,
        minFontPt: 7,
        minStrokePt: 0.25,
      })
    : exportLinearMapSvg(construct, {
        theme: "light",
        enzymes: options?.enzymes,
        maxEnzymes: 12,
        showScaleBar: true,
        widthMm,
        heightMm,
        minFontPt: 7,
        minStrokePt: 0.25,
      });

  const checked = inspectAndValidateOsiSvg(rawSvg);
  const cleanSvg = checked.cleanSvg;
  const cleanSvgBytes = new TextEncoder().encode(cleanSvg);
  const nowMs = Date.now();
  const createdAtIso = new Date(nowMs).toISOString();
  const handoffId = generateOsiUuidV4();
  const artifactId = generateOsiUuidV7(nowMs);
  const slug = sanitizeHandoffSlug(construct.name);
  const fileName = `${slug}.svg`;
  const label = sanitizeEnvelopeLabel(`${construct.name} Plasmid Map`);

  const [provenance, rawSha256] = await Promise.all([
    buildConstructProvenance(construct),
    sha256Hex(cleanSvgBytes),
  ]);
  const cleanSha256 = checked.cleanSha256;

  const envelope = validateOsiHandoffV2Envelope({
    schemaVersion: "osi-handoff-v2",
    handoffId,
    fromApp: "pstash",
    toApp: "figsmith",
    payloadContract: "osi.panel.svg/1",
    mimeType: "image/svg+xml",
    label,
    artifactId,
    fileName,
    sizeBytes: cleanSvgBytes.byteLength,
    rawSha256,
    cleanSha256,
    styleContract: buildCoreStyleContract(),
    provenance: {
      sourceSha256: provenance.sourceSha256,
      rawInputSha256s: provenance.rawInputSha256s,
    },
    createdAtIso,
  });
  const envelopeCanonicalJson = rfc8785CanonicalJson(envelope);

  return {
    schemaVersion: "osi-handoff-v2",
    fromApp: "pstash",
    toApp: "figsmith",
    payloadContract: "osi.panel.svg/1",
    mimeType: "image/svg+xml",
    appVersion: BIO_CORE_VERSION,
    handoffId,
    artifactId,
    label,
    widthMm,
    heightMm,
    svg: cleanSvg,
    rawSha256,
    cleanSha256,
    styleContract: buildStyleContract(),
    provenance,
    envelope,
    envelopeCanonicalJson,
  };
}

/**
 * Dispatch an `osi-handoff-v2` payload to FigSmith or SigCurve.
 *
 * - Inside OSI Hub (`window.__OSI_HOST__` on Desktop OR Mobile): invokes
 *   `osiPlatform.createHandoff(...)` with exact RFC 8785 payload bytes matching `envelope.rawSha256`
 *   and calls `host.openStudio(targetApp, { handoffId })`.
 * - Standalone Desktop/Web: exports the canonical handoff file via `saveExportFile`
 *   (`.osi-handoff.json` for SigCurve, `.svg` with manifest note for FigSmith).
 */
export async function dispatchStudioHandoff(
  targetApp: "figsmith" | "sigcurve",
  construct: Construct,
  options?: FigSmithHandoffOptions,
): Promise<StudioHandoffResult> {
  const host = getOsiHost();

  if (targetApp === "sigcurve") {
    const payload = await buildSigCurveHandoffPayload(construct);
    const filename = payload.envelope.fileName;
    const serialized = payload.wireCanonicalJson;

    if (host) {
      const bytesBase64 = bytesToBase64(new TextEncoder().encode(serialized));
      const handoff = await osiPlatform.createHandoff({
        fromStudio: "pstash",
        toStudio: "sigcurve",
        mimeType: "application/json",
        fileName: filename,
        filename,
        bytesBase64,
        label: payload.envelope.label,
        payloadContract: payload.payloadContract,
        sourceSha256: payload.provenance.sourceSha256,
        rawInputSha256s: payload.provenance.rawInputSha256s,
        styleContract: payload.envelope.styleContract
          ? { ...payload.envelope.styleContract }
          : undefined,
        sourceUri: payload.provenance.sourceUri,
        appVersion: payload.appVersion,
        metadata: {
          ...payload.envelope,
          compatProtocol: payload.compatProtocol,
        },
      });
      await host.openStudio("sigcurve", { handoffId: handoff.handoffId });
      return {
        status: "sent",
        mode: "osi-host",
        targetApp: "sigcurve",
        filename,
        handoffId: handoff.handoffId,
        rawSha256: payload.rawSha256,
      };
    }

    const res = await saveExportFile({
      filename,
      content: serialized,
      mimeType: "application/json;charset=utf-8",
      filterName: "OSI Handoff JSON",
      extensions: ["json"],
    });
    return {
      status: res.status,
      mode: "standalone-export",
      targetApp: "sigcurve",
      filename,
      ...(res.path ? { path: res.path } : {}),
      rawSha256: payload.rawSha256,
      note: `osi-handoff-v2 (${payload.payloadContract}, sha256:${payload.rawSha256.slice(0, 12)})`,
      ...(res.error ? { error: res.error } : {}),
    };
  }

  // targetApp === "figsmith"
  const payload = await buildFigSmithSvgHandoffPayload(construct, options);
  const filename = payload.envelope.fileName;
  const manifestNote = `osi-handoff-v2 (${payload.payloadContract}, ${payload.widthMm}×${payload.heightMm} mm, Okabe-Ito, sha256:${payload.cleanSha256.slice(0, 12)})`;

  if (host) {
    const bytesBase64 = bytesToBase64(new TextEncoder().encode(payload.svg));
    const handoff = await osiPlatform.createHandoff({
      fromStudio: "pstash",
      toStudio: "figsmith",
      mimeType: "image/svg+xml",
      fileName: filename,
      filename,
      bytesBase64,
      label: payload.envelope.label,
      payloadContract: payload.payloadContract,
      cleanSha256: payload.cleanSha256,
      sourceSha256: payload.provenance.sourceSha256,
      rawInputSha256s: payload.provenance.rawInputSha256s,
      styleContract: payload.envelope.styleContract
        ? { ...payload.envelope.styleContract }
        : undefined,
      sourceUri: payload.provenance.sourceUri,
      appVersion: payload.appVersion,
      metadata: {
        ...payload.envelope,
        widthMm: payload.widthMm,
        heightMm: payload.heightMm,
      },
    });
    await host.openStudio("figsmith", { handoffId: handoff.handoffId });
    return {
      status: "sent",
      mode: "osi-host",
      targetApp: "figsmith",
      filename,
      handoffId: handoff.handoffId,
      rawSha256: payload.rawSha256,
      cleanSha256: payload.cleanSha256,
      note: manifestNote,
    };
  }

  const res = await saveExportFile({
    filename,
    content: payload.svg,
    mimeType: "image/svg+xml;charset=utf-8",
    filterName: "FigSmith Vector SVG",
    extensions: ["svg"],
  });
  return {
    status: res.status,
    mode: "standalone-export",
    targetApp: "figsmith",
    filename,
    ...(res.path ? { path: res.path } : {}),
    rawSha256: payload.rawSha256,
    cleanSha256: payload.cleanSha256,
    note: manifestNote,
    ...(res.error ? { error: res.error } : {}),
  };
}

/**
 * Build a `PStashExpectedDigestV2` (`osi-live-v2`) payload from a construct's simulated
 * restriction digest or colony-PCR lanes, agarose percentage, tolerance %, and DNA ladder spec.
 */
export function buildPixelogyExpectedDigestPayload(
  input: BuildPStashExpectedDigestInput,
): PStashExpectedDigestV2 {
  return buildPStashExpectedDigestV2(input);
}

/**
 * Dispatch an outbound `PStashExpectedDigestV2` (`osi-live-v2`) envelope to Pixelogy
 * (`ws://127.0.0.1:47851` by default):
 *
 * 1. Validates strict loopback target URL and signs the envelope with HMAC-SHA256.
 * 2. Attempts live loopback WebSocket delivery to Pixelogy (`:47851`) unless `forceFileExport` is set.
 * 3. If running inside OSI Hub (`window.__OSI_HOST__`) and direct WS is unreachable, delivers via
 *    `osiPlatform.createHandoff` + `host.openStudio("pixelogy", { handoffId })`.
 * 4. Otherwise exports the signed `.osi-live-v2.json` envelope cleanly via `saveExportFile`.
 */
export async function dispatchPixelogyExpectedDigest(
  input: BuildPStashExpectedDigestInput,
  options?: PixelogyDigestHandoffOptions,
): Promise<PixelogyDigestHandoffResult> {
  const payload = buildPStashExpectedDigestV2(input);
  const slug = sanitizeHandoffSlug(input.construct.name);
  const filename = `${slug}.expected-digest.osi-live-v2.json`;
  const targetWsUrl = resolvePixelogyWsUrl(
    options?.targetWsUrl ?? DEFAULT_PIXELOLOGY_OSI_WS_URL,
  );
  const secret =
    resolveOsiHmacSecret(options?.hmacSecret, options?.bridgeToken) ??
    `pstash_local_${generateOsiNonce(24)}`;

  const envelope = await signOsiEnvelope(
    {
      sourceApp: "pstash",
      targetApp: "pixelogy",
      payload,
    },
    secret,
  );

  const rawSha256 = await sha256Hex(JSON.stringify(payload));

  if (!options?.forceFileExport) {
    const liveRes = await sendExpectedDigestToPixelogy(payload, secret, {
      targetWsUrl,
      timeoutMs: options?.timeoutMs ?? 1500,
      webSocketFactory: options?.webSocketFactory,
      envelopeId: envelope.envelopeId,
      sentAtIso: envelope.sentAtIso,
      nonce: envelope.nonce,
    });
    if (liveRes.delivered) {
      return {
        status: "sent",
        mode: "osi-live-v2",
        targetApp: "pixelogy",
        filename,
        envelopeId: liveRes.envelope.envelopeId,
        targetWsUrl,
        rawSha256,
        payload,
        envelope: liveRes.envelope,
        note: `${OSI_LIVE_V2_PROTOCOL} -> ${targetWsUrl} (${payload.lanes.length} lanes, ±${payload.tolerancePct}%)`,
      };
    }
  }

  const host = getOsiHost();
  const serialized = JSON.stringify(envelope, null, 2);

  if (host && !options?.forceFileExport) {
    const bytesBase64 = bytesToBase64(new TextEncoder().encode(serialized));
    const handoff = await osiPlatform.createHandoff({
      fromStudio: "pstash",
      toStudio: "pixelogy",
      mimeType: "application/json",
      fileName: filename,
      filename,
      bytesBase64,
      label: payload.studyTitle,
      metadata: {
        protocol: OSI_LIVE_V2_PROTOCOL,
        messageType: payload.kind,
        assayId: payload.assayId,
        envelopeId: envelope.envelopeId,
        rawSha256,
        targetPort: 47851,
      },
    });
    await host.openStudio("pixelogy", { handoffId: handoff.handoffId });
    return {
      status: "sent",
      mode: "osi-host",
      targetApp: "pixelogy",
      filename,
      handoffId: handoff.handoffId,
      envelopeId: envelope.envelopeId,
      targetWsUrl,
      rawSha256,
      payload,
      envelope,
      note: `${OSI_LIVE_V2_PROTOCOL} via OSI Hub (${payload.lanes.length} lanes, ±${payload.tolerancePct}%)`,
    };
  }

  const res = await saveExportFile({
    filename,
    content: serialized,
    mimeType: "application/json;charset=utf-8",
    filterName: "OSI Live v2 Digest JSON",
    extensions: ["json"],
  });

  return {
    status: res.status,
    mode: "standalone-export",
    targetApp: "pixelogy",
    filename,
    ...(res.path ? { path: res.path } : {}),
    envelopeId: envelope.envelopeId,
    targetWsUrl,
    rawSha256,
    payload,
    envelope,
    note: `${OSI_LIVE_V2_PROTOCOL} (${payload.lanes.length} lanes, ±${payload.tolerancePct}%, sha256:${rawSha256.slice(0, 12)})`,
    ...(res.error ? { error: res.error } : {}),
  };
}
