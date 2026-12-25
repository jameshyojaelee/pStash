/**
 * Stateless Local & Self-Hostable CRISPR Whole-Genome Off-Target HTTP API (`@pstash/genome-api`).
 *
 * Endpoints:
 * - `GET  /health`        Service status, binary availability, and loaded genome count
 * - `GET  /v1/genomes`    List available `.pvgenome` binary indices and FASTA references
 * - `POST /v1/offtargets` Screen candidate spacers via `pstash-offtarget` CLI binary or pure-TS FASTA fallback
 */

import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  screenOffTargetsInFasta,
  type CasEnzymeType,
  type WholeGenomeOffTargetReport,
} from "@pstash/bio-core";

const execFileAsync = promisify(execFile);

export const DEFAULT_GENOME_API_PORT = 47825;
export const DEFAULT_GENOME_API_HOST = "127.0.0.1";
export const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB

export interface GenomeApiServerOptions {
  port?: number;
  host?: string;
  genomesDir?: string;
  binaryPath?: string | null;
  maxBodyBytes?: number;
  corsOrigin?: string;
  /** Additional permitted Host header hostnames (loopback hosts allowed by default). */
  allowedHosts?: string[];
  /** Optional Bearer token protecting `/v1/genomes` and `/v1/offtargets` (falls back to `PSTASH_GENOME_API_TOKEN`). */
  token?: string;
  /** Maximum concurrent `POST /v1/offtargets` searches (default: 4). */
  maxConcurrentJobs?: number;
  /** Sliding-window 60-second request cap on `POST /v1/offtargets` (default: 60). */
  rateLimitPerMinute?: number;
}

export interface GenomeEntry {
  id: string;
  name: string;
  enzyme?: string;
  spacerLen?: number;
  numChroms?: number;
  numSites?: number;
  path: string;
  source: "binary" | "fasta";
}

export interface GenomeApiServerInstance {
  url: string;
  port: number;
  host: string;
  genomesDir: string;
  binaryPath: string | null;
  server: http.Server;
  close: () => Promise<void>;
}

const PVGENOME_MAGIC = "PVGENOM1";
const SPACER_REGEX = /^[ACGTU]{15,35}$/i;
const BINARY_QUERY_TIMEOUT_MS = 30_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ENZYME_BY_ID: Record<number, string> = {
  0: "SpCas9",
  1: "SaCas9",
  2: "Cas12a",
};
const VALID_CAS_ENZYMES = new Set<CasEnzymeType>([
  "SpCas9",
  "SaCas9",
  "Cas12a",
  "SpRY",
  "xCas9",
  "RfxCas13d",
  "LwaCas13a",
  "PspCas13b",
]);

function extractHostHeaderHostname(rawHostHeader: string): string | null {
  const trimmed = rawHostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@") || /\s/.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const endIdx = trimmed.indexOf("]");
    if (endIdx === -1) return null;
    const rest = trimmed.slice(endIdx + 1);
    if (rest && !/^:\d+$/.test(rest)) return null;
    return trimmed.slice(0, endIdx + 1);
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    if (!/^\d+$/.test(trimmed.slice(colonIdx + 1))) return null;
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
}

function formatHostForUrl(host: string): string {
  const trimmed = host.trim();
  return trimmed.includes(":") && !trimmed.startsWith("[")
    ? `[${trimmed}]`
    : trimmed;
}

function isAllowedHostHeader(
  rawHostHeader: string | undefined,
  bindHost: string,
  allowedHosts: ReadonlySet<string>,
): boolean {
  if (!rawHostHeader) return false;
  const hostname = extractHostHeaderHostname(rawHostHeader);
  if (!hostname) return false;
  if (LOOPBACK_HOSTS.has(hostname)) return true;
  if (allowedHosts.has(hostname)) return true;
  const normalizedBind = bindHost.trim().toLowerCase();
  if (normalizedBind !== "0.0.0.0" && normalizedBind !== "::") {
    const bindWithBrackets =
      normalizedBind.includes(":") && !normalizedBind.startsWith("[")
        ? `[${normalizedBind}]`
        : normalizedBind;
    if (hostname === normalizedBind || hostname === bindWithBrackets) {
      return true;
    }
  }
  return false;
}

function redactServerErrorMessage(
  err: unknown,
  knownPaths: readonly (string | null | undefined)[],
): string {
  const raw = err instanceof Error ? err.message : "Off-target query failed";
  if (/^Command failed:/i.test(raw)) {
    return "Off-target binary query execution failed";
  }
  let sanitized = raw;
  for (const p of knownPaths) {
    if (!p) continue;
    for (const variant of [p, path.resolve(p)]) {
      if (variant) {
        sanitized = sanitized.split(variant).join("[redacted-path]");
      }
    }
  }
  sanitized = sanitized
    .replace(/(^|[\s'":=(])(\/[^\s'":)]+)/g, "$1[redacted-path]")
    .replace(/[A-Za-z]:\\[^\s'":)]+/g, "[redacted-path]");
  return sanitized;
}

function constantTimeTokenMatch(headerVal: string | undefined, expectedToken: string): boolean {
  if (!headerVal) return false;
  const m = /^Bearer\s+(.+)$/i.exec(headerVal.trim());
  if (!m) return false;
  const presentedBuf = Buffer.from(m[1].trim(), "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  return (
    presentedBuf.length === expectedBuf.length &&
    crypto.timingSafeEqual(presentedBuf, expectedBuf)
  );
}

function isAllowedDefaultOrigin(origin: string): boolean {
  const lower = origin.trim().toLowerCase();
  if (
    lower === "tauri://localhost" ||
    lower === "https://tauri.localhost" ||
    lower === "http://tauri.localhost"
  ) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function resolveCorsOrigin(
  requestOrigin: string | undefined,
  configuredOrigin: string | undefined,
): { allowed: boolean; headerOrigin?: string } {
  if (configuredOrigin === "*") {
    return { allowed: true, headerOrigin: "*" };
  }
  if (!requestOrigin) {
    return { allowed: true, headerOrigin: undefined };
  }
  const trimmed = requestOrigin.trim();
  if (configuredOrigin && trimmed === configuredOrigin.trim()) {
    return { allowed: true, headerOrigin: trimmed };
  }
  if (isAllowedDefaultOrigin(trimmed)) {
    return { allowed: true, headerOrigin: trimmed };
  }
  return { allowed: false };
}

function sanitizeGenomeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "");
}

function readPvgenomeHeader(filePath: string): {
  id: string;
  enzyme: string;
  spacerLen: number;
  numChroms: number;
  numSites: number;
} | null {
  try {
    const fd = fs.openSync(filePath, "r");
    try {
      const header = Buffer.alloc(32);
      const bytesRead = fs.readSync(fd, header, 0, 32, 0);
      if (bytesRead < 32) return null;
      if (header.subarray(0, 8).toString("ascii") !== PVGENOME_MAGIC) return null;
      const version = header.readUInt32LE(8);
      if (version !== 1) return null;
      const enzymeId = header.readUInt8(12);
      const spacerLen = header.readUInt8(13) || 20;
      const numChroms = header.readUInt32LE(16);
      const numSitesBig = header.readBigUInt64LE(24);
      // Header offsets: 0..8 magic, 8..12 version, 12 enzyme, 13 spacer_len,
      // 14 include_nag, 15 pad, 16..20 num_chroms, 20..24 num_genes,
      // 24..32 num_sites, 32..36 gid_len, 36.. genome_id UTF-8 bytes.
      const gidLenBuf = Buffer.alloc(4);
      fs.readSync(fd, gidLenBuf, 0, 4, 32);
      const gidLen = gidLenBuf.readUInt32LE(0);
      let id = path.basename(filePath, ".pvgenome");
      if (gidLen > 0 && gidLen <= 256) {
        const gidBuf = Buffer.alloc(gidLen);
        fs.readSync(fd, gidBuf, 0, gidLen, 36);
        const parsedId = gidBuf.toString("utf8").trim();
        if (parsedId) id = parsedId;
      }
      return {
        id,
        enzyme: ENZYME_BY_ID[enzymeId] ?? "SpCas9",
        spacerLen,
        numChroms,
        numSites: Number(numSitesBig),
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function resolveOfftargetBinary(explicitPath?: string | null): string | null {
  if (explicitPath === null) return null;
  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  if (process.env.PSTASH_OFFTARGET_BIN) candidates.push(process.env.PSTASH_OFFTARGET_BIN);

  const here = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(here, "../../..");
  const exe = process.platform === "win32" ? "pstash-offtarget.exe" : "pstash-offtarget";
  candidates.push(
    path.join(repoRoot, "packages/crispr-index/target/release", exe),
    path.join(repoRoot, "packages/crispr-index/target/debug", exe),
  );

  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, exe));
  }

  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        return c;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function scanGenomesDir(genomesDir: string): GenomeEntry[] {
  if (!fs.existsSync(genomesDir)) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(genomesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: GenomeEntry[] = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const full = path.join(genomesDir, ent.name);
    if (ent.name.endsWith(".pvgenome")) {
      const hdr = readPvgenomeHeader(full);
      const stem = path.basename(ent.name, ".pvgenome");
      out.push({
        id: hdr?.id ?? stem,
        name: hdr?.id ?? stem,
        enzyme: hdr?.enzyme,
        spacerLen: hdr?.spacerLen,
        numChroms: hdr?.numChroms,
        numSites: hdr?.numSites,
        path: full,
        source: "binary",
      });
    } else if (/\.(fa|fasta|fna)$/i.test(ent.name)) {
      const stem = ent.name.replace(/\.(fa|fasta|fna)$/i, "");
      out.push({
        id: stem,
        name: stem,
        path: full,
        source: "fasta",
      });
    }
  }
  return out;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  corsOrigin?: string,
): void {
  const payload = JSON.stringify(body);
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  if (corsOrigin) {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
  }
  res.writeHead(status, headers);
  res.end(payload);
}

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body exceeds limit of ${limit} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

const MAX_FASTA_FALLBACK_BYTES = 64 * 1024 * 1024; // 64 MiB cap for pure-TS FASTA off-target fallback
const MAX_GTF_FALLBACK_BYTES = 64 * 1024 * 1024; // 64 MiB cap for GTF/GFF annotation fallback

function extractRawHeaderValues(req: IncomingMessage, targetName: string): string[] {
  const lower = targetName.toLowerCase();
  const out: string[] = [];
  const raw = req.rawHeaders;
  if (Array.isArray(raw) && raw.length >= 2) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      if (raw[i]?.toLowerCase() === lower) {
        out.push(raw[i + 1] ?? "");
      }
    }
    return out;
  }
  const fallback = req.headers[lower];
  if (Array.isArray(fallback)) return fallback;
  if (typeof fallback === "string") return [fallback];
  return [];
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const contentLength = Number(req.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    req.pause();
    throw new PayloadTooLargeError(maxBytes);
  }

  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      chunks.length = 0;
      req.pause();
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    throw new SyntaxError("Empty JSON body");
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SyntaxError("JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

interface OffTargetRequestPayload {
  genomeId: string;
  guides: Array<{ id?: string; spacer: string; casEnzyme?: CasEnzymeType }>;
  casEnzyme?: CasEnzymeType;
  maxMismatches?: number;
  includeNag?: boolean;
  allowBulge?: boolean;
  maxHits?: number;
  fastaText?: string;
  gtfText?: string;
}

function validateOffTargetPayload(
  raw: Record<string, unknown>,
): OffTargetRequestPayload {
  const genomeId = typeof raw.genomeId === "string" ? raw.genomeId.trim() : "";
  if (!genomeId) {
    throw new Error("Missing required string field 'genomeId'");
  }
  if (!Array.isArray(raw.guides) || raw.guides.length === 0) {
    throw new Error("Field 'guides' must be a non-empty array");
  }
  if (raw.guides.length > 100) {
    throw new Error("Maximum 100 guides per request");
  }

  const guides: OffTargetRequestPayload["guides"] = raw.guides.map((g, idx) => {
    if (typeof g === "string") {
      const spacer = g.trim();
      if (!SPACER_REGEX.test(spacer)) {
        throw new Error(
          `Guide at index ${idx} has invalid spacer (expected 15-35 ACGTU bases)`,
        );
      }
      return { spacer };
    }
    if (!g || typeof g !== "object") {
      throw new Error(`Invalid guide entry at index ${idx}`);
    }
    const obj = g as Record<string, unknown>;
    if (typeof obj.spacer !== "string" || !obj.spacer.trim()) {
      throw new Error(`Guide at index ${idx} is missing a 'spacer' string`);
    }
    const spacer = obj.spacer.trim();
    if (!SPACER_REGEX.test(spacer)) {
      throw new Error(
        `Guide at index ${idx} has invalid spacer (expected 15-35 ACGTU bases)`,
      );
    }
    if (obj.casEnzyme !== undefined) {
      if (
        typeof obj.casEnzyme !== "string" ||
        !VALID_CAS_ENZYMES.has(obj.casEnzyme as CasEnzymeType)
      ) {
        throw new Error(
          `Guide at index ${idx} has invalid 'casEnzyme' "${String(obj.casEnzyme)}" (expected one of: ${[...VALID_CAS_ENZYMES].join(", ")})`,
        );
      }
    }
    return {
      ...(typeof obj.id === "string" ? { id: obj.id } : {}),
      spacer,
      ...(typeof obj.casEnzyme === "string"
        ? { casEnzyme: obj.casEnzyme as CasEnzymeType }
        : {}),
    };
  });

  if (raw.casEnzyme !== undefined) {
    if (
      typeof raw.casEnzyme !== "string" ||
      !VALID_CAS_ENZYMES.has(raw.casEnzyme as CasEnzymeType)
    ) {
      throw new Error(
        `Invalid 'casEnzyme' "${String(raw.casEnzyme)}" (expected one of: ${[...VALID_CAS_ENZYMES].join(", ")})`,
      );
    }
  }

  let maxMismatches = 4;
  if (raw.maxMismatches !== undefined) {
    if (
      typeof raw.maxMismatches !== "number" ||
      !Number.isInteger(raw.maxMismatches) ||
      raw.maxMismatches < 0 ||
      raw.maxMismatches > 4
    ) {
      throw new Error("Field 'maxMismatches' must be an integer between 0 and 4");
    }
    maxMismatches = raw.maxMismatches;
  }

  let maxHits = 200;
  if (raw.maxHits !== undefined) {
    if (
      typeof raw.maxHits !== "number" ||
      !Number.isInteger(raw.maxHits) ||
      raw.maxHits < 1 ||
      raw.maxHits > 2000
    ) {
      throw new Error("Field 'maxHits' must be an integer between 1 and 2000");
    }
    maxHits = raw.maxHits;
  }

  return {
    genomeId,
    guides,
    casEnzyme:
      typeof raw.casEnzyme === "string"
        ? (raw.casEnzyme as CasEnzymeType)
        : undefined,
    maxMismatches,
    includeNag: typeof raw.includeNag === "boolean" ? raw.includeNag : true,
    allowBulge: typeof raw.allowBulge === "boolean" ? raw.allowBulge : false,
    maxHits,
    fastaText: typeof raw.fastaText === "string" ? raw.fastaText : undefined,
    gtfText: typeof raw.gtfText === "string" ? raw.gtfText : undefined,
  };
}

async function runBinaryQuery(
  binaryPath: string,
  indexPath: string,
  payload: OffTargetRequestPayload,
): Promise<WholeGenomeOffTargetReport[]> {
  const args = [
    "query",
    "--index",
    indexPath,
    "--max-mm",
    String(Math.max(0, Math.min(4, payload.maxMismatches ?? 4))),
    "--max-hits",
    String(Math.max(1, Math.min(2000, payload.maxHits ?? 200))),
    "--json",
  ];
  if (payload.includeNag === false) {
    args.push("--no-nag");
  }
  if (payload.allowBulge) {
    args.push("--bulge");
  }
  for (const g of payload.guides) {
    args.push("--guide", g.spacer);
  }

  const { stdout } = await execFileAsync(binaryPath, args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: BINARY_QUERY_TIMEOUT_MS,
  });
  const parsed = JSON.parse(stdout) as {
    ok?: boolean;
    results?: WholeGenomeOffTargetReport[];
  };
  if (!parsed.ok || !Array.isArray(parsed.results)) {
    throw new Error("pstash-offtarget binary returned malformed JSON output");
  }
  return parsed.results.map((r, i) => ({
    ...r,
    guideId: payload.guides[i]?.id,
    source: "binary",
  }));
}

export async function createGenomeApiServer(
  options: GenomeApiServerOptions = {},
): Promise<GenomeApiServerInstance> {
  const host = options.host ?? DEFAULT_GENOME_API_HOST;
  const port = options.port ?? DEFAULT_GENOME_API_PORT;
  const genomesDir =
    options.genomesDir ??
    process.env.PSTASH_GENOMES_DIR ??
    path.join(os.homedir(), ".pstash", "genomes");
  const binaryPath = resolveOfftargetBinary(options.binaryPath);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const configuredCorsOrigin = options.corsOrigin;
  const allowedHosts = new Set<string>();
  for (const rawAllowed of options.allowedHosts ?? []) {
    const norm = rawAllowed.trim().toLowerCase();
    if (!norm) continue;
    allowedHosts.add(norm);
    if (norm.includes(":") && !norm.startsWith("[")) {
      allowedHosts.add(`[${norm}]`);
    }
  }
  const authToken =
    options.token !== undefined
      ? options.token.trim() || undefined
      : process.env.PSTASH_GENOME_API_TOKEN?.trim() || undefined;
  const maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs ?? 4);
  const rateLimitPerMinute = Math.max(1, options.rateLimitPerMinute ?? 60);
  let activeJobs = 0;
  const recentPostTimestamps: number[] = [];

  const server = http.createServer(async (req, res) => {
    const rawHostHeader = Array.isArray(req.headers.host)
      ? req.headers.host[0]
      : req.headers.host;
    if (!isAllowedHostHeader(rawHostHeader, host, allowedHosts)) {
      sendJson(res, 403, {
        ok: false,
        error: "Rejected invalid Host header (DNS rebinding protection).",
      });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const urlPath = (req.url ?? "/").split("?")[0];
    const rawOrigins = extractRawHeaderValues(req, "origin");
    if (rawOrigins.length > 1 || (rawOrigins.length === 1 && rawOrigins[0].includes(","))) {
      sendJson(res, 403, {
        ok: false,
        error: "Multiple or duplicate Origin headers are not permitted.",
      });
      return;
    }
    const rawOrigin = rawOrigins[0]?.trim() || undefined;
    const cors = resolveCorsOrigin(rawOrigin, configuredCorsOrigin);

    if (!cors.allowed) {
      sendJson(res, 403, {
        ok: false,
        error: `Origin "${rawOrigin}" is not permitted.`,
      });
      return;
    }

    const corsOrigin = cors.headerOrigin;

    if (method === "OPTIONS") {
      const optHeaders: Record<string, string> = {
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
      };
      if (corsOrigin) {
        optHeaders["Access-Control-Allow-Origin"] = corsOrigin;
      }
      res.writeHead(204, optHeaders);
      res.end();
      return;
    }

    if (method === "GET" && urlPath === "/health") {
      const genomes = scanGenomesDir(genomesDir);
      sendJson(
        res,
        200,
        {
          ok: true,
          service: "pstash-genome-api",
          version: "0.2.5",
          backend: binaryPath ? "binary" : "fasta_fallback",
          genomesCount: genomes.length,
        },
        corsOrigin,
      );
      return;
    }

    if (authToken && (urlPath === "/v1/genomes" || urlPath === "/v1/offtargets")) {
      const rawAuth = Array.isArray(req.headers.authorization)
        ? req.headers.authorization[0]
        : req.headers.authorization;
      if (!constantTimeTokenMatch(rawAuth, authToken)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="pstash-genome-api"');
        sendJson(
          res,
          401,
          { ok: false, error: "Missing or invalid Bearer token." },
          corsOrigin,
        );
        return;
      }
    }

    if (method === "GET" && urlPath === "/v1/genomes") {
      const genomes = scanGenomesDir(genomesDir).map(({ path: _path, ...rest }) => rest);
      sendJson(res, 200, { ok: true, genomes }, corsOrigin);
      return;
    }

    if (method === "POST" && urlPath === "/v1/offtargets") {
      const now = Date.now();
      while (recentPostTimestamps.length > 0 && now - recentPostTimestamps[0] >= 60_000) {
        recentPostTimestamps.shift();
      }
      if (recentPostTimestamps.length >= rateLimitPerMinute) {
        sendJson(
          res,
          429,
          {
            ok: false,
            error: `Rate limit exceeded (max ${rateLimitPerMinute} queries per minute).`,
          },
          corsOrigin,
        );
        return;
      }
      if (activeJobs >= maxConcurrentJobs) {
        sendJson(
          res,
          503,
          {
            ok: false,
            error: `Server busy (max ${maxConcurrentJobs} concurrent off-target searches).`,
          },
          corsOrigin,
        );
        return;
      }
      recentPostTimestamps.push(now);

      let bodyObj: Record<string, unknown>;
      try {
        bodyObj = await readJsonBody(req, maxBodyBytes);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          res.setHeader("Connection", "close");
          res.once("finish", () => {
            req.destroy();
          });
          sendJson(res, 413, { ok: false, error: err.message }, corsOrigin);
          return;
        }
        sendJson(
          res,
          400,
          {
            ok: false,
            error: err instanceof Error ? err.message : "Invalid JSON request body",
          },
          corsOrigin,
        );
        return;
      }

      let payload: OffTargetRequestPayload;
      try {
        payload = validateOffTargetPayload(bodyObj);
      } catch (err) {
        sendJson(
          res,
          400,
          {
            ok: false,
            error: err instanceof Error ? err.message : "Invalid request payload",
          },
          corsOrigin,
        );
        return;
      }

      activeJobs++;
      try {
        // 1. Inline FASTA provided in request
        if (payload.fastaText) {
          const reports = screenOffTargetsInFasta(
            payload.fastaText,
            payload.guides,
            {
              casEnzyme: payload.casEnzyme,
              genomeId: payload.genomeId,
              maxMismatches: payload.maxMismatches,
              includeNag: payload.includeNag,
              allowBulge: payload.allowBulge,
              maxHits: payload.maxHits,
              gtfText: payload.gtfText,
            },
          ).map((r) => ({ ...r, source: "genome_api" as const }));

          sendJson(
            res,
            200,
            { ok: true, genomeId: payload.genomeId, reports },
            corsOrigin,
          );
          return;
        }

        // 2. Installed genome in genomesDir (.pvgenome binary index or .fa/.fasta)
        const cleanId = sanitizeGenomeId(payload.genomeId);
        const genomes = scanGenomesDir(genomesDir);
        const binaryMatch = genomes.find(
          (g) =>
            g.source === "binary" &&
            (g.id === payload.genomeId || g.id === cleanId),
        );
        const fastaMatch = genomes.find(
          (g) =>
            g.source === "fasta" &&
            (g.id === payload.genomeId || g.id === cleanId),
        );

        const requestedEnzymes = new Set<string>();
        if (payload.casEnzyme) requestedEnzymes.add(payload.casEnzyme);
        for (const g of payload.guides) {
          if (g.casEnzyme) requestedEnzymes.add(g.casEnzyme);
        }

        if (binaryMatch && binaryPath) {
          const indexEnzyme = binaryMatch.enzyme;
          const requiredSpacerLen = binaryMatch.spacerLen ?? 20;
          const binaryCompatible =
            requestedEnzymes.size === 0 ||
            (Boolean(indexEnzyme) &&
              [...requestedEnzymes].every((e) => e === indexEnzyme));

          if (binaryCompatible) {
            const badSpacer = payload.guides.find(
              (g) => g.spacer.length !== requiredSpacerLen,
            );
            if (badSpacer) {
              if (!fastaMatch) {
                sendJson(
                  res,
                  400,
                  {
                    ok: false,
                    error: `Genome '${payload.genomeId}' binary index requires ${requiredSpacerLen}-nt spacers (received ${badSpacer.spacer.length}-nt spacer).`,
                  },
                  corsOrigin,
                );
                return;
              }
            } else {
              const reports = await runBinaryQuery(
                binaryPath,
                binaryMatch.path,
                payload,
              );
              sendJson(
                res,
                200,
                { ok: true, genomeId: payload.genomeId, reports },
                corsOrigin,
              );
              return;
            }
          }
          if (!fastaMatch) {
            sendJson(
              res,
              400,
              {
                ok: false,
                error: `Genome '${payload.genomeId}' binary index is built for '${indexEnzyme ?? "unknown"}' and cannot serve requested casEnzyme (${[...requestedEnzymes].join(", ")}) without a FASTA fallback.`,
              },
              corsOrigin,
            );
            return;
          }
        }

        if (fastaMatch) {
          const fastaStat = fs.statSync(fastaMatch.path);
          if (fastaStat.size > MAX_FASTA_FALLBACK_BYTES) {
            sendJson(
              res,
              413,
              {
                ok: false,
                error: `Genome '${payload.genomeId}' FASTA file (${fastaStat.size} bytes) exceeds the ${MAX_FASTA_FALLBACK_BYTES}-byte pure-TS fallback limit; build a .pvgenome binary index first.`,
              },
              corsOrigin,
            );
            return;
          }
          const fastaText = fs.readFileSync(fastaMatch.path, "utf8");
          const stemPath = fastaMatch.path.replace(/\.(fa|fasta|fna)$/i, "");
          let gtfText: string | undefined;
          for (const ext of [".gtf", ".gff3", ".gff"]) {
            const candidateGtf = stemPath + ext;
            if (fs.existsSync(candidateGtf)) {
              const gtfStat = fs.statSync(candidateGtf);
              if (gtfStat.size <= MAX_GTF_FALLBACK_BYTES) {
                gtfText = fs.readFileSync(candidateGtf, "utf8");
              }
              break;
            }
          }
          const reports = screenOffTargetsInFasta(fastaText, payload.guides, {
            casEnzyme: payload.casEnzyme,
            genomeId: payload.genomeId,
            maxMismatches: payload.maxMismatches,
            includeNag: payload.includeNag,
            allowBulge: payload.allowBulge,
            maxHits: payload.maxHits,
            gtfText,
          }).map((r) => ({ ...r, source: "genome_api" as const }));

          sendJson(
            res,
            200,
            { ok: true, genomeId: payload.genomeId, reports },
            corsOrigin,
          );
          return;
        }

        sendJson(
          res,
          404,
          {
            ok: false,
            error: `Genome '${payload.genomeId}' is not installed and no inline fastaText was provided.`,
          },
          corsOrigin,
        );
      } catch (err) {
        sendJson(
          res,
          500,
          {
            ok: false,
            error: redactServerErrorMessage(err, [binaryPath, genomesDir]),
          },
          corsOrigin,
        );
      } finally {
        activeJobs = Math.max(0, activeJobs - 1);
      }
      return;
    }

    sendJson(
      res,
      404,
      { ok: false, error: `Route not found: ${method} ${urlPath}` },
      corsOrigin,
    );
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 60_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const boundPort = addr.port;
  const url = `http://${formatHostForUrl(host)}:${boundPort}`;

  return {
    url,
    port: boundPort,
    host,
    genomesDir,
    binaryPath,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

// Run as standalone HTTP server when invoked directly
const isDirectMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectMain) {
  const port = Number(process.env.PORT ?? DEFAULT_GENOME_API_PORT);
  const host = process.env.HOST ?? DEFAULT_GENOME_API_HOST;
  createGenomeApiServer({ port, host })
    .then((inst) => {
      console.log(
        `[pstash-genome-api] listening on ${inst.url} (genomesDir=${inst.genomesDir}, backend=${inst.binaryPath ?? "fasta_fallback"})`,
      );
    })
    .catch((err) => {
      console.error("[pstash-genome-api] failed to start:", err);
      process.exit(1);
    });
}
