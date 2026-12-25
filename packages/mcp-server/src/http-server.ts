/**
 * Streamable HTTP MCP & OpenAPI 3.1.0 Server for pStash.
 *
 * Designed for ChatGPT Work / Web Connectors, Custom GPT Actions, and remote
 * browser/cloud MCP clients via the official `@modelcontextprotocol/sdk`
 * `StreamableHTTPServerTransport` mounted on `/mcp`.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import {
  type PStashMcpServerInstance,
  type PStashMcpServerOptions,
  MCP_SERVER_VERSION,
  createPStashMcpServer,
} from "./server";
import { ALL_TOOL_NAMES } from "./tools/register-tools";
import { atomicWriteFileSync } from "./vault-io";

export const DEFAULT_HTTP_MCP_PORT = 47822;
export const DEFAULT_HTTP_MCP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_HTTP_MAX_SESSIONS = 64;
const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024; // 16 MiB

export interface PStashHttpMcpServerOptions extends PStashMcpServerOptions {
  /** TCP port to bind (default 47822; pass 0 for an ephemeral port). */
  port?: number;
  /** Host interface to bind (default "127.0.0.1"). */
  host?: string;
  /**
   * Bearer token required on `/mcp` requests.
   * Falls back to `process.env.PSTASH_MCP_TOKEN` when omitted.
   * Always required when binding to a non-loopback interface (auto-generated if omitted).
   */
  token?: string;
  /**
   * Explicitly allow unauthenticated requests on loopback (`127.0.0.1` / `localhost` / `::1`).
   * Defaults to `false` (mandatory per-launch Bearer token auth even on loopback). Ignored on non-loopback binds.
   */
  allowNoAuth?: boolean;
  /** Force Bearer token authentication even on localhost (auto-generates a random token if `token` is omitted). */
  requireAuth?: boolean;
  /** Optional file path where runtime HTTP MCP token metadata is written with strict `0600` permissions. */
  tokenFilePath?: string;
  /** Explicit allowlist of additional browser `Origin` values (only packaged Tauri app origins are allowed by default). */
  allowedOrigins?: string[];
  /** Explicit allowlist of additional `Host` hostnames or `host:port` values (for reverse proxies/tunnels). */
  allowedHosts?: string[];
  /** Idle session expiry in milliseconds (default: 30 minutes). */
  sessionTtlMs?: number;
  /** Maximum concurrent stateful MCP sessions (default: 64). */
  maxSessions?: number;
}

export interface PStashHttpMcpServerInstance {
  url: string;
  mcpEndpoint: string;
  openApiEndpoint: string;
  healthEndpoint: string;
  port: number;
  host: string;
  tokenProtected: boolean;
  /** Non-undefined when the server auto-generated a random Bearer token at startup. */
  generatedToken?: string;
  getActiveSessionCount: () => number;
  server: http.Server;
  close: () => Promise<void>;
}

interface ActiveMcpSession {
  transport: StreamableHTTPServerTransport;
  instance: PStashMcpServerInstance;
  lastActivityAt: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const PACKAGED_APP_ORIGINS = new Set([
  "tauri://localhost",
  "https://tauri.localhost",
  "http://tauri.localhost",
]);

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function parseHostHeader(rawHostHeader: string): { hostname: string; port?: number } | null {
  const trimmed = rawHostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@") || /\s/.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const endIdx = trimmed.indexOf("]");
    if (endIdx === -1) return null;
    const hostname = trimmed.slice(0, endIdx + 1);
    const rest = trimmed.slice(endIdx + 1);
    if (!rest) return { hostname };
    if (!/^:\d+$/.test(rest)) return null;
    const port = Number.parseInt(rest.slice(1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname, port };
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    const portPart = trimmed.slice(colonIdx + 1);
    if (!/^\d+$/.test(portPart)) return null;
    const port = Number.parseInt(portPart, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { hostname: trimmed.slice(0, colonIdx), port };
  }
  return { hostname: trimmed };
}

function isAllowedOrigin(origin: string, allowedOrigins: ReadonlySet<string>): boolean {
  const trimmed = origin.trim();
  if (PACKAGED_APP_ORIGINS.has(trimmed.toLowerCase())) return true;
  return allowedOrigins.has(trimmed);
}

function isAllowedHostHeader(
  rawHostHeader: string | undefined,
  bindHost: string,
  boundPort: number,
  allowedHosts: ReadonlySet<string>,
): boolean {
  if (!rawHostHeader) return false;
  const normalizedRaw = rawHostHeader.trim().toLowerCase();
  const parsed = parseHostHeader(normalizedRaw);
  if (!parsed) return false;
  if (allowedHosts.has(normalizedRaw) || allowedHosts.has(parsed.hostname)) return true;

  const portMatches = boundPort <= 0 || (parsed.port ?? 80) === boundPort;
  if (LOOPBACK_HOSTS.has(parsed.hostname)) {
    return portMatches;
  }
  const normalizedBind = bindHost.trim().toLowerCase();
  if (!isLoopbackHost(normalizedBind) && normalizedBind !== "0.0.0.0" && normalizedBind !== "::") {
    const bindWithBrackets = normalizedBind.includes(":") ? `[${normalizedBind}]` : normalizedBind;
    if (parsed.hostname === normalizedBind || parsed.hostname === bindWithBrackets) {
      return portMatches;
    }
  }
  return false;
}

function applyCorsHeaders(res: ServerResponse, matchedOrigin?: string): void {
  if (matchedOrigin) {
    res.setHeader("Access-Control-Allow-Origin", matchedOrigin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID, Mcp-Protocol-Version",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", String(Buffer.byteLength(payload, "utf8")));
  res.end(payload);
}

function isAuthorized(req: IncomingMessage, expectedToken: string | undefined): boolean {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization;
  if (!authHeader || typeof authHeader !== "string") return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  const providedBuf = Buffer.from(match[1], "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

class PayloadTooLargeError extends Error {
  constructor(message = "Request body exceeds maximum allowed size (16 MiB).") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

function drainBoundedOversizedBody(req: IncomingMessage): void {
  let discarded = 0;
  const maxDiscardBytes = 2 * 1024 * 1024;
  const cleanup = () => {
    req.off("data", onDiscard);
    req.off("end", cleanup);
    req.off("error", cleanup);
  };
  const onDiscard = (chunk: Buffer | string) => {
    discarded += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
    if (discarded >= maxDiscardBytes) {
      cleanup();
      req.pause();
    }
  };
  req.on("data", onDiscard);
  req.once("end", cleanup);
  req.once("error", cleanup);
  req.resume();
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const rawContentLength = req.headers["content-length"];
  const contentLength =
    typeof rawContentLength === "string"
      ? Number(rawContentLength)
      : Array.isArray(rawContentLength)
        ? Number(rawContentLength[0])
        : Number.NaN;
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    drainBoundedOversizedBody(req);
    throw new PayloadTooLargeError();
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_JSON_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        cleanup();
        drainBoundedOversizedBody(req);
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON request body."));
      }
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
  });
}

function getHeaderSingleValue(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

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

function isJsonContentTypeHeader(rawContentType: string | undefined): boolean {
  if (!rawContentType) return false;
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function isInitPayload(body: unknown): boolean {
  if (Array.isArray(body)) {
    return body.some((item) => isInitializeRequest(item));
  }
  return isInitializeRequest(body);
}

/**
 * Build a clean OpenAPI 3.1.0 schema describing the pStash Streamable HTTP
 * MCP server and its core cloning, inspection, verification, and digest tools
 * for ChatGPT Custom GPT / Actions compatibility.
 */
export function buildPStashOpenApiSchema(baseUrl: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "pStash Molecular Biology MCP & Actions API",
      version: MCP_SERVER_VERSION,
      summary: "Deterministic DNA cloning, plasmid inspection, virtual digests, and sequencing verification.",
      description: `pStash Streamable HTTP Model Context Protocol (MCP) server exposing ${ALL_TOOL_NAMES.length} deterministic, Zod-validated molecular biology tools powered by @pstash/bio-core. Connect ChatGPT Work / Web Connectors directly to \`/mcp\` or inspect capabilities via \`/health\` and \`/openapi.json\`.`,
      license: {
        name: "MIT",
      },
    },
    servers: [
      {
        url: baseUrl,
        description: "pStash Streamable HTTP MCP Server",
      },
    ],
    tags: [
      { name: "MCP", description: `Streamable HTTP Model Context Protocol endpoint (${ALL_TOOL_NAMES.length} tools, 4 resources, 2 prompts)` },
      { name: "Inspect", description: "Plasmid topology, GC%, auto-annotation, ORF, and motif inspection" },
      { name: "Digest", description: "REBASE restriction mapping, in-silico digests, and Ferguson-plot agarose gels" },
      { name: "Cloning", description: "Golden Gate, Gibson/HiFi, restriction/ligation, PCR, SDM, and domestication" },
      { name: "Verify", description: "Sanger .ab1 and Plasmidsaurus Nanopore whole-plasmid verification" },
      { name: "System", description: "Health checks and OpenAPI discovery" },
    ],
    paths: {
      "/health": {
        get: {
          operationId: "getHealth",
          tags: ["System"],
          summary: "Check server health and MCP transport metadata",
          responses: {
            "200": {
              description: "Server is healthy and ready to accept MCP connections.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/HealthResponse" },
                },
              },
            },
          },
        },
      },
      "/mcp": {
        post: {
          operationId: "callMcpJsonRpc",
          tags: ["MCP", "Inspect", "Digest", "Cloning", "Verify"],
          summary: "Execute Streamable HTTP MCP JSON-RPC requests (initialize, tools/list, tools/call)",
          description: `Primary Model Context Protocol Streamable HTTP endpoint. Supports \`initialize\`, \`tools/list\`, \`tools/call\` across all ${ALL_TOOL_NAMES.length} pStash tools (construct_get, construct_create, construct_auto_annotate, construct_simulate_digest, construct_simulate_gel, clone_golden_gate, clone_gibson_assembly, clone_restriction_ligation, sequence_domesticate, pcr_design_primers, mutagenesis_design, verify_sanger_ab1, verify_whole_plasmid, crispr_design_guides, codon_optimize, construct_diff, etc.), \`resources/list\`, and \`prompts/list\`.`,
          security: [{ BearerAuth: [] }, {}],
          parameters: [
            {
              name: "Mcp-Session-Id",
              in: "header",
              required: false,
              description: "Session identifier returned by the initial `initialize` response.",
              schema: { type: "string" },
            },
          ],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/McpJsonRpcRequest" },
                examples: {
                  listTools: {
                    summary: `List all ${ALL_TOOL_NAMES.length} pStash MCP tools`,
                    value: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
                  },
                  inspectConstruct: {
                    summary: "Inspect a construct in the active vault",
                    value: {
                      jsonrpc: "2.0",
                      id: 2,
                      method: "tools/call",
                      params: {
                        name: "construct_get",
                        arguments: { construct: "pUC19" },
                      },
                    },
                  },
                  simulateDigest: {
                    summary: "Simulate EcoRI + HindIII restriction digest",
                    value: {
                      jsonrpc: "2.0",
                      id: 3,
                      method: "tools/call",
                      params: {
                        name: "construct_simulate_digest",
                        arguments: { construct: "pUC19", enzymes: ["EcoRI", "HindIII"] },
                      },
                    },
                  },
                  cloneGoldenGate: {
                    summary: "Design multi-part BsaI Golden Gate assembly with overhang fidelity",
                    value: {
                      jsonrpc: "2.0",
                      id: 4,
                      method: "tools/call",
                      params: {
                        name: "clone_golden_gate",
                        arguments: {
                          enzyme: "BsaI",
                          backbone: { construct: "pUC19", start: 400, end: 2200 },
                          inserts: [{ construct: "InsertWithBsaI" }],
                          autoDomesticate: true,
                        },
                      },
                    },
                  },
                  verifySanger: {
                    summary: "Verify Sanger .ab1 sequencing reads against a reference plasmid",
                    value: {
                      jsonrpc: "2.0",
                      id: 5,
                      method: "tools/call",
                      params: {
                        name: "verify_sanger_ab1",
                        arguments: {
                          reference: "pET28a-eGFP",
                          tracePaths: ["reads/clone1_fwd.ab1"],
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "JSON-RPC response payload or SSE event stream.",
              headers: {
                "Mcp-Session-Id": {
                  description: "Active MCP session identifier.",
                  schema: { type: "string" },
                },
              },
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/McpJsonRpcResponse" },
                },
                "text/event-stream": {
                  schema: { type: "string" },
                },
              },
            },
            "401": {
              description: "Missing or invalid Bearer token when token auth is enabled.",
            },
          },
        },
        get: {
          operationId: "openMcpEventStream",
          tags: ["MCP"],
          summary: "Open an MCP Server-Sent Events (SSE) stream for an active session",
          security: [{ BearerAuth: [] }, {}],
          parameters: [
            {
              name: "Mcp-Session-Id",
              in: "header",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": {
              description: "Server-Sent Events stream.",
              content: {
                "text/event-stream": {
                  schema: { type: "string" },
                },
              },
            },
            "401": { description: "Unauthorized." },
            "404": { description: "Session not found." },
          },
        },
        delete: {
          operationId: "closeMcpSession",
          tags: ["MCP"],
          summary: "Terminate an active MCP HTTP session",
          security: [{ BearerAuth: [] }, {}],
          parameters: [
            {
              name: "Mcp-Session-Id",
              in: "header",
              required: true,
              schema: { type: "string" },
            },
          ],
          responses: {
            "200": { description: "Session terminated." },
            "401": { description: "Unauthorized." },
            "404": { description: "Session not found." },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Optional Bearer token configured via `--token` or `PSTASH_MCP_TOKEN`.",
        },
      },
      schemas: {
        HealthResponse: {
          type: "object",
          required: ["status", "name", "version", "transport", "tools", "mcpEndpoint"],
          properties: {
            status: { type: "string", enum: ["ok"] },
            name: { type: "string", example: "pstash-mcp" },
            version: { type: "string", example: MCP_SERVER_VERSION },
            transport: { type: "string", enum: ["streamable-http"] },
            tools: { type: "integer", example: ALL_TOOL_NAMES.length },
            mcpEndpoint: { type: "string", example: "/mcp" },
          },
        },
        PStashToolName: {
          type: "string",
          enum: [...ALL_TOOL_NAMES],
          description: `All ${ALL_TOOL_NAMES.length} deterministic molecular biology tools exposed by pStash MCP.`,
        },
        McpJsonRpcRequest: {
          type: "object",
          required: ["jsonrpc", "method"],
          properties: {
            jsonrpc: { type: "string", enum: ["2.0"] },
            id: { oneOf: [{ type: "string" }, { type: "integer" }] },
            method: {
              type: "string",
              description: "MCP method such as `initialize`, `tools/list`, `tools/call`, `resources/list`, or `prompts/list`.",
            },
            params: {
              type: "object",
              additionalProperties: true,
            },
          },
        },
        McpJsonRpcResponse: {
          type: "object",
          required: ["jsonrpc"],
          properties: {
            jsonrpc: { type: "string", enum: ["2.0"] },
            id: { oneOf: [{ type: "string" }, { type: "integer" }, { type: "null" }] },
            result: { type: "object", additionalProperties: true },
            error: {
              type: "object",
              properties: {
                code: { type: "integer" },
                message: { type: "string" },
              },
            },
          },
        },
        CoreCapabilities: {
          type: "object",
          description: "Summary of pStash's core deterministic bioinformatics capabilities.",
          properties: {
            inspect: {
              type: "array",
              items: { type: "string" },
              default: [
                "vault_list_constructs",
                "construct_get",
                "construct_create",
                "construct_auto_annotate",
                "construct_find_orfs",
                "construct_search_motif",
                "construct_diff",
              ],
            },
            digest: {
              type: "array",
              items: { type: "string" },
              default: [
                "construct_find_restriction_sites",
                "construct_simulate_digest",
                "construct_simulate_gel",
              ],
            },
            cloning: {
              type: "array",
              items: { type: "string" },
              default: [
                "clone_golden_gate",
                "clone_gibson_assembly",
                "clone_restriction_ligation",
                "sequence_domesticate",
                "pcr_design_primers",
                "pcr_amplify",
                "mutagenesis_design",
                "clone_combinatorial_batch",
              ],
            },
            verify: {
              type: "array",
              items: { type: "string" },
              default: ["verify_sanger_ab1", "verify_whole_plasmid", "assemble_sanger_contig"],
            },
          },
        },
      },
    },
    "x-pstash-tools": [...ALL_TOOL_NAMES],
  };
}

/**
 * Start the pStash Streamable HTTP MCP + OpenAPI server.
 */
export async function startPStashHttpMcpServer(
  options: PStashHttpMcpServerOptions = {},
): Promise<PStashHttpMcpServerInstance> {
  const host = options.host ?? DEFAULT_HTTP_MCP_HOST;
  const requestedPort = options.port ?? DEFAULT_HTTP_MCP_PORT;
  const loopback = isLoopbackHost(host);
  const sessionTtlMs = Math.max(1000, options.sessionTtlMs ?? DEFAULT_HTTP_SESSION_TTL_MS);
  const maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_HTTP_MAX_SESSIONS);

  const allowedOrigins = new Set<string>(
    (options.allowedOrigins ?? []).map((o) => o.trim()).filter(Boolean),
  );
  const allowedHosts = new Set<string>(
    (options.allowedHosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean),
  );
  for (const origin of allowedOrigins) {
    try {
      const parsed = new URL(origin);
      allowedHosts.add(parsed.hostname.toLowerCase());
    } catch {
      // ignore invalid origin URLs
    }
  }

  let effectiveToken =
    options.token !== undefined
      ? options.token.trim() || undefined
      : process.env.PSTASH_MCP_TOKEN?.trim() || undefined;
  let generatedToken: string | undefined;

  const mustRequireAuth =
    !loopback || Boolean(options.requireAuth) || options.allowNoAuth !== true;
  if (mustRequireAuth && !effectiveToken) {
    generatedToken = `cg_${randomBytes(24).toString("base64url")}`;
    effectiveToken = generatedToken;
  }

  const sessions = new Map<string, ActiveMcpSession>();

  const sweepExpiredSessions = (): void => {
    const now = Date.now();
    for (const [sid, session] of sessions.entries()) {
      if (now - session.lastActivityAt > sessionTtlMs) {
        sessions.delete(sid);
        void session.transport.close().catch(() => undefined);
        void session.instance.close().catch(() => undefined);
      }
    }
  };

  const sweepInterval = setInterval(sweepExpiredSessions, Math.min(60_000, sessionTtlMs));
  sweepInterval.unref?.();

  let resolvedUrl = `http://${host}:${requestedPort}`;
  let activeBoundPort = requestedPort;

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // 1. Validate Host header against DNS rebinding (exact host + bound port)
    if (!isAllowedHostHeader(req.headers.host, host, activeBoundPort, allowedHosts)) {
      sendJson(res, 403, {
        error: "Forbidden",
        message: "Rejected invalid Host header (DNS rebinding protection).",
      });
      return;
    }

    // 2. Enforce strict Origin allowlist (reject duplicate/comma-joined Origin headers; never Access-Control-Allow-Origin: *)
    const rawOrigins = extractRawHeaderValues(req, "origin");
    if (rawOrigins.length > 1 || (rawOrigins.length === 1 && rawOrigins[0].includes(","))) {
      sendJson(res, 403, {
        error: "Forbidden",
        message: "Multiple or duplicate Origin headers are not permitted.",
      });
      return;
    }
    const requestOrigin = rawOrigins[0]?.trim() || undefined;
    if (requestOrigin) {
      if (!isAllowedOrigin(requestOrigin, allowedOrigins)) {
        sendJson(res, 403, {
          error: "Forbidden",
          message: `Origin "${requestOrigin}" is not permitted.`,
        });
        return;
      }
      applyCorsHeaders(res, requestOrigin);
    } else {
      applyCorsHeaders(res);
    }

    const method = (req.method ?? "GET").toUpperCase();
    let requestUrl: URL;
    try {
      requestUrl = new URL(req.url ?? "/", resolvedUrl);
    } catch {
      sendJson(res, 400, {
        error: "Bad Request",
        message: "Malformed request URL.",
      });
      return;
    }
    const pathname = requestUrl.pathname;

    // CORS preflight
    if (method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    // GET /health
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        name: options.name ?? "pstash-mcp",
        version: options.version ?? MCP_SERVER_VERSION,
        transport: "streamable-http",
        tools: ALL_TOOL_NAMES.length,
        mcpEndpoint: "/mcp",
      });
      return;
    }

    // GET /openapi.json
    if (method === "GET" && pathname === "/openapi.json") {
      sendJson(res, 200, buildPStashOpenApiSchema(resolvedUrl));
      return;
    }

    // Streamable HTTP MCP endpoint: POST / GET / DELETE /mcp
    if (pathname === "/mcp") {
      if (!isAuthorized(req, effectiveToken)) {
        res.setHeader("WWW-Authenticate", 'Bearer realm="pstash-mcp"');
        sendJson(res, 401, {
          error: "Unauthorized",
          message: "Missing or invalid Bearer token.",
        });
        return;
      }

      if (method !== "POST" && method !== "GET" && method !== "DELETE") {
        res.setHeader("Allow", "GET, POST, DELETE, OPTIONS");
        sendJson(res, 405, {
          jsonrpc: "2.0",
          error: { code: -32000, message: `Method ${method} not allowed on /mcp.` },
          id: null,
        });
        return;
      }

      sweepExpiredSessions();

      try {
        const sessionId = getHeaderSingleValue(req, "mcp-session-id");

        if (method === "POST") {
          const contentTypeHeader = getHeaderSingleValue(req, "content-type");
          if (!isJsonContentTypeHeader(contentTypeHeader)) {
            sendJson(res, 415, {
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: 'Unsupported Media Type: POST /mcp requires "Content-Type: application/json".',
              },
              id: null,
            });
            return;
          }

          let parsedBody: unknown;
          try {
            parsedBody = await readJsonBody(req);
          } catch (err) {
            if (err instanceof PayloadTooLargeError) {
              // Flush HTTP 413 without triggering an immediate TCP RST while the client may still
              // have bytes in flight (RFC 9112 §9.6 / Winsock ECONNRESET prevention), then close
              // gracefully once the client finishes or after a short bounded grace window.
              req.socket?.setNoDelay?.(true);
              sendJson(res, 413, {
                jsonrpc: "2.0",
                error: {
                  code: -32000,
                  message: err.message,
                },
                id: null,
              });
              const sock = req.socket;
              if (sock && !sock.destroyed) {
                const closeTimer = setTimeout(() => {
                  if (!sock.destroyed) {
                    sock.end();
                  }
                }, 250);
                closeTimer.unref?.();
                const cleanupTimer = () => clearTimeout(closeTimer);
                sock.once("close", cleanupTimer);
                req.once("end", () => {
                  cleanupTimer();
                  if (!sock.destroyed) {
                    sock.end();
                  }
                });
              }
              return;
            }
            sendJson(res, 400, {
              jsonrpc: "2.0",
              error: {
                code: -32700,
                message: err instanceof Error ? err.message : "Failed to parse JSON body.",
              },
              id: null,
            });
            return;
          }

          if (sessionId) {
            const existing = sessions.get(sessionId);
            if (!existing) {
              sendJson(res, 404, {
                jsonrpc: "2.0",
                error: { code: -32001, message: "MCP session not found or expired." },
                id: null,
              });
              return;
            }
            existing.lastActivityAt = Date.now();
            await existing.transport.handleRequest(req, res, parsedBody);
            return;
          }

          if (isInitPayload(parsedBody)) {
            if (sessions.size >= maxSessions) {
              sendJson(res, 429, {
                jsonrpc: "2.0",
                error: {
                  code: -32000,
                  message: `Maximum concurrent MCP sessions (${maxSessions}) reached. Close an existing session and retry.`,
                },
                id: null,
              });
              return;
            }

            const mcpInstance = createPStashMcpServer({
              vaultDir: options.vaultDir,
              allowExternalPaths: options.allowExternalPaths,
              wsUrl: options.wsUrl,
              enableSync: options.enableSync,
              privacyTier: options.privacyTier,
              name: options.name,
              version: options.version,
            });

            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => randomUUID(),
              onsessioninitialized: (newSessionId) => {
                sessions.set(newSessionId, {
                  transport,
                  instance: mcpInstance,
                  lastActivityAt: Date.now(),
                });
              },
              onsessionclosed: (closedSessionId) => {
                sessions.delete(closedSessionId);
              },
            });

            transport.onclose = () => {
              const sid = transport.sessionId;
              if (sid) sessions.delete(sid);
              void mcpInstance.close().catch(() => undefined);
            };

            await mcpInstance.server.connect(transport);
            await transport.handleRequest(req, res, parsedBody);
            return;
          }

          // Fallback stateless single-request handling when no session ID is supplied
          const statelessInstance = createPStashMcpServer({
            vaultDir: options.vaultDir,
            allowExternalPaths: options.allowExternalPaths,
            wsUrl: options.wsUrl,
            enableSync: options.enableSync,
            privacyTier: options.privacyTier,
            name: options.name,
            version: options.version,
          });
          const statelessTransport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          res.on("close", () => {
            void statelessTransport.close().catch(() => undefined);
            void statelessInstance.close().catch(() => undefined);
          });
          await statelessInstance.server.connect(statelessTransport);
          await statelessTransport.handleRequest(req, res, parsedBody);
          return;
        }

        // GET or DELETE /mcp require an active session ID
        if (!sessionId) {
          sendJson(res, 400, {
            jsonrpc: "2.0",
            error: { code: -32000, message: "Bad Request: Missing Mcp-Session-Id header." },
            id: null,
          });
          return;
        }

        const existing = sessions.get(sessionId);
        if (!existing) {
          sendJson(res, 404, {
            jsonrpc: "2.0",
            error: { code: -32001, message: "MCP session not found or expired." },
            id: null,
          });
          return;
        }

        existing.lastActivityAt = Date.now();
        await existing.transport.handleRequest(req, res);
        if (method === "DELETE") {
          sessions.delete(sessionId);
        }
        return;
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : "Internal MCP server error.",
            },
            id: null,
          });
        }
        return;
      }
    }

    sendJson(res, 404, {
      error: "Not Found",
      message: `Unknown route: ${method} ${pathname}`,
      endpoints: {
        mcp: "/mcp",
        health: "/health",
        openApi: "/openapi.json",
      },
    });
  });

  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, host);
  });

  const addr = server.address() as AddressInfo | null;
  const boundPort = addr ? addr.port : requestedPort;
  activeBoundPort = boundPort;
  const displayHost = host.includes(":") ? `[${host}]` : host;
  resolvedUrl = `http://${displayHost}:${boundPort}`;

  if (options.tokenFilePath && effectiveToken) {
    atomicWriteFileSync(
      options.tokenFilePath,
      `${JSON.stringify(
        {
          host,
          port: boundPort,
          url: resolvedUrl,
          mcpEndpoint: `${resolvedUrl}/mcp`,
          token: effectiveToken,
          pid: process.pid,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      0o600,
    );
  }

  const close = async (): Promise<void> => {
    clearInterval(sweepInterval);
    const active = [...sessions.values()];
    sessions.clear();
    await Promise.allSettled(
      active.map(async (s) => {
        await s.transport.close().catch(() => undefined);
        await s.instance.close().catch(() => undefined);
      }),
    );

    await new Promise<void>((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    });
  };

  return {
    url: resolvedUrl,
    mcpEndpoint: `${resolvedUrl}/mcp`,
    openApiEndpoint: `${resolvedUrl}/openapi.json`,
    healthEndpoint: `${resolvedUrl}/health`,
    port: boundPort,
    host,
    tokenProtected: Boolean(effectiveToken),
    generatedToken,
    getActiveSessionCount: () => {
      sweepExpiredSessions();
      return sessions.size;
    },
    server,
    close,
  };
}
