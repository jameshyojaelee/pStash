/**
 * Canonical `pstash://` deep-link builder & strict navigation-only parser, plus
 * lightweight self-contained `#embed=` payload codecs for read-only interactive viewers.
 */

import type { Construct, Feature, Primer } from "../types/index";

export type PStashDeepLinkView = "split" | "map" | "sequence" | "notebook";

export interface PStashDeepLinkTarget {
  construct?: string;
  view?: PStashDeepLinkView;
  feature?: string;
  range?: { start: number; end: number; wrapsOrigin?: boolean };
  tab?: string;
  entity?: string;
  note?: string;
}

export interface CompactEmbedConstructPayload {
  v: 1;
  name: string;
  topology: "circular" | "linear";
  moleculeType: Construct["moleculeType"];
  sequence: string;
  features: Array<{
    name: string;
    type: Feature["type"];
    strand: Feature["strand"];
    segments: Array<{ start: number; end: number }>;
    color?: string;
  }>;
  primers: Array<{
    name: string;
    sequence: string;
    start?: number;
    end?: number;
    strand?: 1 | -1;
    tm?: number;
  }>;
}

const ALLOWED_VIEWS = new Set<string>(["split", "map", "sequence", "notebook"]);
const ALLOWED_TABS = new Set<string>([
  "features",
  "enzymes",
  "primers",
  "verify",
  "crispr",
  "codon",
  "gel",
  "protein",
  "history",
]);
const MAX_PARAM_LEN = 256;
const MAX_EMBED_HASH_CHARS = 32_000;

function sanitizeShortParam(raw: string | null, disallowPathChars = false): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PARAM_LEN) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f<>]/.test(trimmed)) return undefined;
  if (disallowPathChars && (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\"))) {
    return undefined;
  }
  return trimmed;
}

function cleanBuiltParam(raw: string, disallowPathChars = false): string {
  // eslint-disable-next-line no-control-regex
  let cleaned = raw.trim().replace(/[\x00-\x1f\x7f<>]/g, "");
  if (disallowPathChars) {
    cleaned = cleaned.replace(/\.\./g, "").replace(/[/\\]+/g, "_");
  }
  return cleaned.slice(0, MAX_PARAM_LEN);
}

function parseRangeParam(
  raw: string | null,
): { start: number; end: number; wrapsOrigin?: boolean } | undefined {
  if (!raw) return undefined;
  const match = /^(\d{1,9})\.\.(\d{1,9})$/.exec(raw.trim());
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < 0) {
    return undefined;
  }
  return start > end ? { start, end, wrapsOrigin: true } : { start, end };
}

/**
 * Construct a strict read-only navigation deep link (`pstash://open?...`) suitable for
 * Notion pages, Google Docs, Markdown ELN notes, and CLI/MCP summaries.
 */
export function buildPStashDeepLink(target: PStashDeepLinkTarget): string {
  const params = new URLSearchParams();
  if (target.construct?.trim()) {
    const clean = cleanBuiltParam(target.construct, true);
    if (clean) params.set("construct", clean);
  }
  if (target.view && ALLOWED_VIEWS.has(target.view)) {
    params.set("view", target.view);
  }
  if (target.feature?.trim()) {
    const clean = cleanBuiltParam(target.feature, false);
    if (clean) params.set("feature", clean);
  }
  if (target.range && target.range.start >= 0 && target.range.end >= 0) {
    params.set("range", `${Math.trunc(target.range.start)}..${Math.trunc(target.range.end)}`);
  }
  if (target.tab && ALLOWED_TABS.has(target.tab)) {
    params.set("tab", target.tab);
  }
  if (target.entity?.trim()) {
    const clean = cleanBuiltParam(target.entity, true);
    if (clean) params.set("entity", clean);
  }
  if (target.note?.trim()) {
    const clean = cleanBuiltParam(target.note, true);
    if (clean) params.set("note", clean);
  }
  const query = params.toString();
  return query ? `pstash://open?${query}` : "pstash://open";
}

/**
 * Validate and parse a `pstash://open?...` deep link strictly for UI navigation.
 * Rejects unknown schemes, non-`open` hosts/actions, path traversal, and invalid tokens.
 */
export function parsePStashDeepLink(rawUrl: string): PStashDeepLinkTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\0\r\n]/.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol.toLowerCase() !== "pstash:") {
    return null;
  }
  if (parsed.username || parsed.password || parsed.port) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const pathClean = parsed.pathname.replace(/^\/+/, "").toLowerCase();
  const isOpenAction =
    (host === "open" && pathClean === "") ||
    (host === "" && pathClean === "open");
  if (!isOpenAction) {
    return null;
  }

  const rawConstruct = parsed.searchParams.get("construct");
  const rawFeature = parsed.searchParams.get("feature");
  const rawEntity = parsed.searchParams.get("entity");
  const rawNote = parsed.searchParams.get("note");
  const rawViewParam = parsed.searchParams.get("view");
  const rawTabParam = parsed.searchParams.get("tab");
  const rawRangeParam = parsed.searchParams.get("range");

  const construct = sanitizeShortParam(rawConstruct, true);
  if (rawConstruct !== null && !construct) return null;

  const feature = sanitizeShortParam(rawFeature, false);
  if (rawFeature !== null && !feature) return null;

  const entity = sanitizeShortParam(rawEntity, true);
  if (rawEntity !== null && !entity) return null;

  const note = sanitizeShortParam(rawNote, true);
  if (rawNote !== null && !note) return null;

  const rawView = rawViewParam?.trim().toLowerCase();
  const view = rawView && ALLOWED_VIEWS.has(rawView) ? (rawView as PStashDeepLinkView) : undefined;
  if (rawViewParam !== null && !view) return null;

  const rawTab = rawTabParam?.trim().toLowerCase();
  const tab = rawTab && ALLOWED_TABS.has(rawTab) ? rawTab : undefined;
  if (rawTabParam !== null && !tab) return null;

  const range = parseRangeParam(rawRangeParam);
  if (rawRangeParam !== null && !range) return null;

  if (!construct && !entity && !note && !view && !feature && !range && !tab) {
    return { view: "split" };
  }

  return {
    ...(construct ? { construct } : {}),
    ...(view ? { view } : {}),
    ...(feature ? { feature } : {}),
    ...(range ? { range } : {}),
    ...(tab ? { tab } : {}),
    ...(entity ? { entity } : {}),
    ...(note ? { note } : {}),
  };
}

function encodeBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const b64 =
    typeof btoa === "function"
      ? btoa(binary)
      : Buffer.from(bytes).toString("base64");
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64UrlUtf8(encoded: string): string {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  if (typeof atob === "function") {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(padded, "base64").toString("utf8");
}

/**
 * Encode a construct into a self-contained static URL hash token (`v1.<base64url>`)
 * suitable for `#embed=<token>` static read-only viewers.
 */
export function encodeEmbedConstructPayload(construct: Construct): string {
  const basePayload: CompactEmbedConstructPayload = {
    v: 1,
    name: construct.name,
    topology: construct.topology,
    moleculeType: construct.moleculeType,
    sequence: construct.sequence,
    features: construct.features.map((f) => ({
      name: f.name,
      type: f.type,
      strand: f.strand,
      segments: f.segments.map((s) => ({ start: s.start, end: s.end })),
      ...(f.color ? { color: f.color } : {}),
    })),
    primers: construct.primers.map((p) => ({
      name: p.name,
      sequence: p.sequence,
      ...(p.start !== undefined ? { start: p.start } : {}),
      ...(p.end !== undefined ? { end: p.end } : {}),
      ...(p.strand ? { strand: p.strand } : {}),
      ...(p.tm !== undefined ? { tm: p.tm } : {}),
    })),
  };

  let token = `v1.${encodeBase64UrlUtf8(JSON.stringify(basePayload))}`;
  if (token.length > MAX_EMBED_HASH_CHARS) {
    // Shed verbose primer list or trim features to stay within practical URL limits
    const compact: CompactEmbedConstructPayload = {
      ...basePayload,
      primers: basePayload.primers.slice(0, 20),
      features: basePayload.features.slice(0, 80),
    };
    token = `v1.${encodeBase64UrlUtf8(JSON.stringify(compact))}`;
  }
  if (token.length > MAX_EMBED_HASH_CHARS) {
    throw new Error(
      `Construct '${construct.name}' exceeds static #embed URL size limit (${token.length} > ${MAX_EMBED_HASH_CHARS} chars). Use Notion PNG upload or pstash:// deep link instead.`,
    );
  }
  return token;
}

/**
 * Decode and validate a `#embed=<token>` hash payload into a read-only `Construct`.
 */
export function decodeEmbedConstructPayload(rawToken: string): Construct | null {
  const trimmed = rawToken.trim().replace(/^#?embed=/i, "");
  if (!trimmed.startsWith("v1.") || trimmed.length > MAX_EMBED_HASH_CHARS) {
    return null;
  }
  const body = trimmed.slice(3);
  if (!/^[A-Za-z0-9\-_]+$/.test(body)) {
    return null;
  }
  try {
    const parsed = JSON.parse(decodeBase64UrlUtf8(body)) as Partial<CompactEmbedConstructPayload>;
    if (
      !parsed ||
      parsed.v !== 1 ||
      typeof parsed.name !== "string" ||
      typeof parsed.sequence !== "string" ||
      (parsed.topology !== "circular" && parsed.topology !== "linear")
    ) {
      return null;
    }
    const molType = parsed.moleculeType ?? "dsDNA";
    const validSeqRe =
      molType === "protein"
        ? /^[ACDEFGHIKLMNOPQRSTUVWYBXZJ*]*$/i
        : /^[ACGTURYSWKMBDHVN]*$/i;
    if (!validSeqRe.test(parsed.sequence)) {
      return null;
    }
    if (parsed.features !== undefined && !Array.isArray(parsed.features)) {
      return null;
    }
    if (parsed.primers !== undefined && !Array.isArray(parsed.primers)) {
      return null;
    }
    const seqLen = parsed.sequence.length;
    const features: Feature[] = Array.isArray(parsed.features)
      ? parsed.features
          .filter(
            (f) =>
              f &&
              typeof f.name === "string" &&
              Array.isArray(f.segments) &&
              f.segments.length > 0,
          )
          .map((f, idx) => ({
            id: `embed-feat-${idx}`,
            name: f.name,
            type: f.type ?? "misc_feature",
            strand: (f.strand === -1 ? -1 : f.strand === 0 ? 0 : 1) as Feature["strand"],
            segments: f.segments
              .filter(
                (s) =>
                  s &&
                  typeof s.start === "number" &&
                  typeof s.end === "number" &&
                  s.start >= 0 &&
                  s.end <= seqLen,
              )
              .map((s) => ({ start: Math.trunc(s.start), end: Math.trunc(s.end) })),
            qualifiers: {},
            color:
              typeof f.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(f.color)
                ? f.color
                : "#6366F1",
          }))
          .filter((f) => f.segments.length > 0)
      : [];

    const primers: Primer[] = Array.isArray(parsed.primers)
      ? parsed.primers
          .filter((p) => p && typeof p.name === "string" && typeof p.sequence === "string")
          .map((p, idx) => ({
            id: `embed-primer-${idx}`,
            name: p.name,
            sequence: p.sequence,
            start: typeof p.start === "number" && p.start >= 0 ? Math.trunc(p.start) : 0,
            end:
              typeof p.end === "number" && p.end >= 0
                ? Math.trunc(p.end)
                : Math.min(seqLen, p.sequence.length),
            strand: p.strand === -1 ? -1 : 1,
            ...(typeof p.tm === "number" ? { tm: p.tm } : {}),
          }))
      : [];

    const now = new Date().toISOString();
    return {
      schemaVersion: "1.0.0",
      id: `embed-${parsed.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "construct"}`,
      name: parsed.name,
      topology: parsed.topology,
      moleculeType:
        parsed.moleculeType === "RNA" ||
        parsed.moleculeType === "ssDNA" ||
        parsed.moleculeType === "protein"
          ? parsed.moleculeType
          : "dsDNA",
      sequence: parsed.sequence,
      features,
      primers,
      alignments: [],
      history: [],
      metadata: {
        createdAt: now,
        updatedAt: now,
        methylation: { dam: false, dcm: false, cpg: false },
        tags: ["embed"],
      },
    };
  } catch {
    return null;
  }
}
