/**
 * Open Science Infra (OSI) v2 cross-studio handoff builders & dispatcher.
 *
 * Produces structured `osi-handoff-v2` payloads for:
 * - SigCurve (`payloadContract: "osi.table/1"`, compat `sigcurve-handoff-v1`)
 * - FigSmith (`payloadContract: "osi.panel.svg/1"`, publication vector SVG)
 *
 * Works seamlessly inside OSI Desktop/Mobile Hub (`window.__OSI_HOST__`) and
 * standalone Desktop/Web builds (saving `.osi-handoff.json` / `.svg` via `saveExportFile`).
 */

import {
  BIO_CORE_VERSION,
  type Construct,
  exportCircularMapSvg,
  exportLinearMapSvg,
} from "@pstash/bio-core";
import {
  getOsiHost,
  osiPlatform,
} from "../components/common/platform";
import { bytesToBase64, saveExportFile } from "./file-export";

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

export interface OsiStyleContract {
  paletteId: "okabe-ito";
  paletteColors: readonly string[];
  fontFloorPt: number;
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
  experimentalUnit: "construct_feature";
  unitVsCondition: "nested";
  source: "inferred_from_filename";
  samples: OsiDesignSample[];
}

export interface SigCurveTableColumn {
  name: string;
  unit: string;
  values: (number | null)[];
}

export interface SigCurveHandoffTable {
  title: string;
  yUnits: "bp";
  rowTitles: string[];
  rowTypes: string[];
  columns: SigCurveTableColumn[];
}

export interface SigCurveHandoffPayload {
  schemaVersion: "osi-handoff-v2";
  compatProtocol: "sigcurve-handoff-v1";
  fromApp: "pstash";
  toApp: "sigcurve";
  payloadContract: "osi.table/1";
  mimeType: "application/json";
  appVersion: string;
  table: SigCurveHandoffTable;
  design: OsiDesignV1;
  provenance: OsiProvenance;
  rawSha256: string;
  styleContract: OsiStyleContract;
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
  label: string;
  widthMm: number;
  heightMm: number;
  svg: string;
  rawSha256: string;
  cleanSha256: string;
  styleContract: OsiStyleContract;
  provenance: OsiProvenance;
}

export interface StudioHandoffResult {
  status: "sent" | "saved" | "cancelled" | "error";
  mode: "osi-host" | "standalone-export";
  targetApp: "figsmith" | "sigcurve";
  filename: string;
  handoffId?: string;
  path?: string;
  rawSha256?: string;
  cleanSha256?: string;
  note?: string;
  error?: string;
}

export function sanitizeHandoffSlug(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "construct";
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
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

/**
 * Defense-in-depth sanitizer for vector SVG handoffs: strips `<script>`,
 * `<switch>`, and `<metadata>` blocks before transmitting to FigSmith.
 */
export function sanitizeSvgForHandoff(svg: string): string {
  return svg
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "")
    .replace(/<switch\b[^>]*>[\s\S]*?<\/switch>/gi, "")
    .replace(/<switch\b[^>]*\/>/gi, "")
    .replace(/<metadata\b[^>]*>[\s\S]*?<\/metadata>/gi, "")
    .replace(/<metadata\b[^>]*\/>/gi, "");
}

function buildStyleContract(): OsiStyleContract {
  return {
    paletteId: "okabe-ito",
    paletteColors: [...OKABE_ITO_PALETTE],
    fontFloorPt: 7,
  };
}

async function buildConstructProvenance(construct: Construct): Promise<OsiProvenance> {
  const slug = sanitizeHandoffSlug(construct.name);
  const canonicalSource = JSON.stringify({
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

/**
 * Build a structured `osi-handoff-v2` + `sigcurve-handoff-v1` JSON payload for SigCurve.
 * Replaces raw CSV handoffs so feature names, types, coordinates, and design metadata
 * are preserved losslessly without null-coercion.
 */
export async function buildSigCurveHandoffPayload(
  construct: Construct,
): Promise<SigCurveHandoffPayload> {
  const seq = construct.sequence ?? "";
  const seqLen = seq.length;
  const slug = sanitizeHandoffSlug(construct.name);

  const rowTitles: string[] = [];
  const rowTypes: string[] = [];
  const starts: (number | null)[] = [];
  const ends: (number | null)[] = [];
  const lengths: (number | null)[] = [];
  const strands: (number | null)[] = [];
  const samples: OsiDesignSample[] = [];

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

    const title = (feat.name || feat.label || "").trim() || `Feature ${i + 1}`;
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
      sampleId: `feature-${i + 1}-${sanitizeHandoffSlug(title)}`,
      unitId: `${slug}:feature:${i + 1}`,
      condition: type,
      role: "test",
    });
  }

  const primers = construct.primers ?? [];
  for (let i = 0; i < primers.length; i++) {
    const primer = primers[i];
    const pSeq = primer.sequence ?? "";
    const title = (primer.name || "").trim() || `Primer ${i + 1}`;
    const startBp = (primer.start ?? 0) + 1;
    const endBp = primer.end ?? pSeq.length;
    const lengthBp =
      pSeq.length > 0 ? pSeq.length : Math.max(0, (primer.end ?? 0) - (primer.start ?? 0));
    const strand = typeof primer.strand === "number" ? primer.strand : 1;

    rowTitles.push(title);
    rowTypes.push("primer");
    starts.push(startBp);
    ends.push(endBp);
    lengths.push(lengthBp);
    strands.push(strand);
    samples.push({
      sampleId: `primer-${i + 1}-${sanitizeHandoffSlug(title)}`,
      unitId: `${slug}:primer:${i + 1}`,
      condition: "primer",
      role: "test",
    });
  }

  // Ensure constructs with no annotations still emit a valid construct-level row
  if (rowTitles.length === 0) {
    const title = construct.name.trim() || "Construct";
    const type = construct.topology || "circular";
    rowTitles.push(title);
    rowTypes.push(type);
    starts.push(seqLen > 0 ? 1 : 0);
    ends.push(seqLen);
    lengths.push(seqLen);
    strands.push(1);
    samples.push({
      sampleId: `construct-1-${slug}`,
      unitId: `${slug}:construct:1`,
      condition: type,
      role: "test",
    });
  }

  const table: SigCurveHandoffTable = {
    title: `${construct.name} Features & Primers`,
    yUnits: "bp",
    rowTitles,
    rowTypes,
    columns: [
      { name: "Start (bp)", unit: "bp", values: starts },
      { name: "End (bp)", unit: "bp", values: ends },
      { name: "Length (bp)", unit: "bp", values: lengths },
      { name: "Strand", unit: "strand", values: strands },
    ],
  };

  const design: OsiDesignV1 = {
    schemaVersion: "design.v1",
    experimentalUnit: "construct_feature",
    unitVsCondition: "nested",
    source: "inferred_from_filename",
    samples,
  };

  const [provenance, rawSha256] = await Promise.all([
    buildConstructProvenance(construct),
    sha256Hex(JSON.stringify(table)),
  ]);

  return {
    schemaVersion: "osi-handoff-v2",
    compatProtocol: "sigcurve-handoff-v1",
    fromApp: "pstash",
    toApp: "sigcurve",
    payloadContract: "osi.table/1",
    mimeType: "application/json",
    appVersion: BIO_CORE_VERSION,
    table,
    design,
    provenance,
    rawSha256,
    styleContract: buildStyleContract(),
  };
}

/**
 * Build a publication vector SVG `osi-handoff-v2` payload for FigSmith (`osi.panel.svg/1`).
 */
export async function buildFigSmithSvgHandoffPayload(
  construct: Construct,
  options?: FigSmithHandoffOptions,
): Promise<FigSmithSvgHandoffPayload> {
  const useCircular =
    construct.topology === "circular" && (options?.mapMode ?? "circular") === "circular";

  const rawSvg = useCircular
    ? exportCircularMapSvg(construct, {
        theme: "light",
        enzymes: options?.enzymes,
        maxEnzymes: 12,
        showScaleBar: true,
      })
    : exportLinearMapSvg(construct, {
        theme: "light",
        enzymes: options?.enzymes,
        maxEnzymes: 12,
        showScaleBar: true,
      });

  const cleanSvg = sanitizeSvgForHandoff(rawSvg);
  const widthMm = options?.widthMm ?? (useCircular ? 90 : 120);
  const heightMm = options?.heightMm ?? (useCircular ? 90 : 60);

  const [provenance, rawSha256, cleanSha256] = await Promise.all([
    buildConstructProvenance(construct),
    sha256Hex(rawSvg),
    sha256Hex(cleanSvg),
  ]);

  return {
    schemaVersion: "osi-handoff-v2",
    fromApp: "pstash",
    toApp: "figsmith",
    payloadContract: "osi.panel.svg/1",
    mimeType: "image/svg+xml",
    appVersion: BIO_CORE_VERSION,
    label: `${construct.name} Plasmid Map`,
    widthMm,
    heightMm,
    svg: cleanSvg,
    rawSha256,
    cleanSha256,
    styleContract: buildStyleContract(),
    provenance,
  };
}

/**
 * Dispatch an `osi-handoff-v2` payload to FigSmith or SigCurve.
 *
 * - Inside OSI Hub (`window.__OSI_HOST__` on Desktop OR Mobile): invokes
 *   `osiPlatform.createHandoff(...)` and calls `host.openStudio(targetApp, { handoffId })`.
 * - Standalone Desktop/Web: exports the handoff file via `saveExportFile`
 *   (`.osi-handoff.json` for SigCurve, `.svg` with manifest note for FigSmith).
 */
export async function dispatchStudioHandoff(
  targetApp: "figsmith" | "sigcurve",
  construct: Construct,
  options?: FigSmithHandoffOptions,
): Promise<StudioHandoffResult> {
  const host = getOsiHost();
  const slug = sanitizeHandoffSlug(construct.name);

  if (targetApp === "sigcurve") {
    const payload = await buildSigCurveHandoffPayload(construct);
    const filename = `${slug}.osi-handoff.json`;
    const serialized = JSON.stringify(payload, null, 2);

    if (host) {
      const bytesBase64 = bytesToBase64(new TextEncoder().encode(serialized));
      const handoff = await osiPlatform.createHandoff({
        fromStudio: "pstash",
        toStudio: "sigcurve",
        mimeType: "application/json",
        fileName: filename,
        filename,
        bytesBase64,
        label: payload.table.title,
        metadata: {
          schemaVersion: payload.schemaVersion,
          compatProtocol: payload.compatProtocol,
          payloadContract: payload.payloadContract,
          rawSha256: payload.rawSha256,
          styleContract: payload.styleContract,
          provenance: payload.provenance,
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
  const filename = `${slug}.svg`;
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
      label: payload.label,
      metadata: {
        schemaVersion: payload.schemaVersion,
        payloadContract: payload.payloadContract,
        widthMm: payload.widthMm,
        heightMm: payload.heightMm,
        rawSha256: payload.rawSha256,
        cleanSha256: payload.cleanSha256,
        styleContract: payload.styleContract,
        provenance: payload.provenance,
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
