/**
 * Experimental CRDT sync, blob storage, audit chain, and e-signature HTTP/WebSocket server.
 * NOTE: Reference implementation — not yet independently 21 CFR Part 11 validated.
 */
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import {
  assertPermission,
  assertTenantAccess,
  AuthError,
  ScopedApiTokenStore,
  TokenVerifier,
  type AuthPrincipal,
  type AuthVerifierConfig,
} from "./auth/rbac";
import {
  BlobIntegrityError,
  LocalFsBlobStore,
  S3HttpBlobStore,
  type BlobStore,
} from "./blobs/blob-store";
import {
  AuditChainStore,
  exportAuditCsv,
  exportAuditJson,
  InMemoryAuditBackingStore,
  type AuditBackingStore,
} from "./compliance/audit-chain";
import {
  ElectronicSignatureService,
  InMemoryStepUpVerifier,
  LocalTsaSigner,
  SignatureWorkflowError,
  type RecordLockState,
  type SignatureMeaning,
  type StepUpVerifier,
  type TsaSigner,
} from "./compliance/e-signatures";
import {
  CrdtDocumentEngine,
  detectThreeWaySequenceConflicts,
  FORBIDDEN_CRDT_KEYS,
  materializeDocument,
  type CrdtDocType,
  type CrdtOperation,
  type MaterializedDocument,
  type VectorClock,
} from "./crdt/doc-engine";

export interface SyncDeltaRecord {
  seq: number;
  id: string;
  orgId: string;
  workspaceId: string;
  docId: string;
  docType: CrdtDocType;
  clientId: string;
  actorId: string;
  vectorClock: VectorClock;
  operations: CrdtOperation[];
  reasonForChange: string;
  createdAt: string;
}

export interface SyncServerOptions {
  host?: string;
  port?: number;
  authConfig?: AuthVerifierConfig;
  blobStore?: BlobStore;
  auditBacking?: AuditBackingStore;
  auditStore?: AuditChainStore;
  crdtEngine?: CrdtDocumentEngine;
  stepUpVerifier?: StepUpVerifier;
  tsaSigner?: TsaSigner;
  tsaSigningSecret?: string;
  tsaPolicyOid?: string;
  allowLegacyQueryToken?: boolean;
  signatureService?: ElectronicSignatureService;
  enforceDistinctWitness?: boolean;
}

interface WsClientMeta {
  ws: WebSocket;
  principal: AuthPrincipal;
  clientId: string;
  rooms: Set<string>;
  presenceDocs: Set<string>;
}

const DEV_INSECURE_JWT_SECRET = "pstash-dev-insecure-secret-change-me";
const DEV_INSECURE_TSA_SECRET = "pstash-tsa-key";
const MIN_JWT_SECRET_LENGTH = 32;
const MAX_WS_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MAX_ROOMS_PER_WS_CLIENT = 100;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function defaultSyncBlobDir(): string {
  return path.join(os.homedir(), ".pstash", "sync-blobs");
}

function generateEphemeralSecret(): string {
  return crypto.randomBytes(32).toString("hex");
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function assertStartupJwtSecurity(
  host: string,
  jwtHmacSecret: string | undefined,
  jwksUri: string | undefined,
  opts?: {
    requireTsaSecret?: boolean;
    tsaSigningSecret?: string;
    jwtPublicKeyPem?: string;
  },
): void {
  const isProd = process.env.NODE_ENV === "production";
  const isNonLoopback = !isLoopbackHost(host);
  if (!isProd && !isNonLoopback) {
    return;
  }
  const hasAsymmetricOnly =
    !jwtHmacSecret &&
    (Boolean(jwksUri && jwksUri.trim().length > 0) ||
      Boolean(opts?.jwtPublicKeyPem && opts.jwtPublicKeyPem.trim().length > 0));
  if (!hasAsymmetricOnly) {
    const secret = jwtHmacSecret?.trim() ?? "";
    if (
      secret.length < MIN_JWT_SECRET_LENGTH ||
      secret === DEV_INSECURE_JWT_SECRET
    ) {
      throw new Error(
        `Refusing to start pStash sync-server on host "${host}" (NODE_ENV=${process.env.NODE_ENV ?? "unset"}): PSTASH_JWT_SECRET must be set to a strong secret of at least ${MIN_JWT_SECRET_LENGTH} characters.`,
      );
    }
  }
  if (opts?.requireTsaSecret) {
    const tsaSecret = opts.tsaSigningSecret?.trim() ?? "";
    if (
      tsaSecret.length < MIN_JWT_SECRET_LENGTH ||
      tsaSecret === DEV_INSECURE_TSA_SECRET
    ) {
      throw new Error(
        `Refusing to start pStash sync-server on host "${host}" (NODE_ENV=${process.env.NODE_ENV ?? "unset"}): PSTASH_TSA_SECRET must be set to a strong secret of at least ${MIN_JWT_SECRET_LENGTH} characters.`,
      );
    }
  }
}

function hasForbiddenOwnKey(obj: unknown): string | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return null;
  }
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_CRDT_KEYS.has(key)) {
      return key;
    }
  }
  return null;
}

const SafeCrdtKeySchema = z
  .string()
  .min(1)
  .refine((k) => !FORBIDDEN_CRDT_KEYS.has(k), {
    message: 'Forbidden CRDT key ("__proto__", "constructor", or "prototype")',
  });

const SafeFieldsRecordSchema = z.custom<Record<string, unknown>>(
  (val) => {
    if (!val || typeof val !== "object" || Array.isArray(val)) return false;
    return hasForbiddenOwnKey(val) === null;
  },
  {
    message:
      'Fields must be a JSON object without forbidden keys ("__proto__", "constructor", "prototype")',
  },
).transform((val) => {
  const safe = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(val)) {
    safe[k] = v;
  }
  return safe;
});

const SafeVectorClockSchema = z
  .custom<Record<string, number>>(
    (val) => {
      if (!val || typeof val !== "object" || Array.isArray(val)) return false;
      if (hasForbiddenOwnKey(val) !== null) return false;
      for (const v of Object.values(val as Record<string, unknown>)) {
        if (typeof v !== "number" || !Number.isInteger(v) || v < 0) return false;
      }
      return true;
    },
    {
      message:
        "vectorClock must be a map of safe clientId keys to non-negative integers",
    },
  )
  .transform((val) => {
    const safe = Object.create(null) as Record<string, number>;
    for (const [k, v] of Object.entries(val)) {
      safe[k] = v;
    }
    return safe;
  });

const LamportStampSchema = z.object({
  lamport: z.number().int().nonnegative(),
  wallTimeMs: z.number().nonnegative(),
  clientId: SafeCrdtKeySchema,
});

const CrdtOperationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("set_field"),
    key: SafeCrdtKeySchema,
    value: z.unknown(),
    stamp: LamportStampSchema,
  }),
  z.object({
    type: z.literal("insert_block"),
    blockId: SafeCrdtKeySchema,
    afterId: SafeCrdtKeySchema.nullable(),
    kind: z.string().min(1),
    fields: SafeFieldsRecordSchema,
    stamp: LamportStampSchema,
  }),
  z.object({
    type: z.literal("update_block_field"),
    blockId: SafeCrdtKeySchema,
    key: SafeCrdtKeySchema,
    value: z.unknown(),
    stamp: LamportStampSchema,
  }),
  z.object({
    type: z.literal("delete_block"),
    blockId: SafeCrdtKeySchema,
    stamp: LamportStampSchema,
  }),
]);

const SyncPushSchema = z.object({
  orgId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  docId: z.string().min(1),
  docType: z
    .enum(["eln_entry", "construct_metadata", "construct_sequence"])
    .optional(),
  clientId: SafeCrdtKeySchema,
  vectorClock: SafeVectorClockSchema.optional(),
  operations: z.array(CrdtOperationSchema).min(1),
  reasonForChange: z.string().min(1).default("crdt_sync_push"),
  idempotencyKey: z.string().min(1).max(256).optional(),
});

const SignatureTransitionSchema = z.object({
  orgId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  docId: z.string().min(1),
  targetState: z.enum(["draft", "in_review", "witnessed", "locked"]),
  meaning: z.enum(["Author", "Reviewer", "QA_Approver"]),
  stepUp: z.object({
    method: z.enum(["password", "totp", "webauthn", "oidc_acr"]),
    credential: z.string().min(1),
  }),
  reasonForChange: z.string().min(1),
  includeTsaTimestamp: z.boolean().optional(),
  expectedContentSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .optional(),
});

const ConflictCheckSchema = z.object({
  orgId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  baseSequence: z.string(),
  localSequence: z.string(),
  remoteSequence: z.string(),
});

class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

async function readBodyBuffer(
  req: http.IncomingMessage,
  maxBytes = 50 * 1024 * 1024,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new HttpError(413, "payload_too_large", "Request body exceeds limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const buf = await readBodyBuffer(req, 5 * 1024 * 1024);
  if (buf.byteLength === 0) {
    throw new HttpError(400, "empty_body", "JSON request body is required");
  }
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json", "Malformed JSON body");
  }
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function validateHostHeaderForUrl(rawHost: string | undefined): string {
  const trimmed = (rawHost ?? "localhost").trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@") || /\s/.test(trimmed)) {
    throw new HttpError(400, "invalid_host", "Malformed Host header");
  }
  if (trimmed.startsWith("[")) {
    const endIdx = trimmed.indexOf("]");
    if (endIdx === -1) {
      throw new HttpError(400, "invalid_host", "Malformed IPv6 Host header");
    }
    const tail = trimmed.slice(endIdx + 1);
    if (tail && !/^:\d+$/.test(tail)) {
      throw new HttpError(400, "invalid_host", "Malformed IPv6 Host port");
    }
    return trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1 && !/^\d+$/.test(trimmed.slice(colonIdx + 1))) {
    throw new HttpError(400, "invalid_host", "Malformed Host port");
  }
  return trimmed;
}

function parseRequestUrl(req: http.IncomingMessage): URL {
  const safeHost = validateHostHeaderForUrl(req.headers.host);
  try {
    return new URL(req.url ?? "/", `http://${safeHost}`);
  } catch {
    throw new HttpError(400, "invalid_uri", "Malformed request URL");
  }
}

function decodePathSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, "invalid_uri", "Malformed percent-encoding in URL path");
  }
}

function extractWsSubprotocolToken(req: http.IncomingMessage): string | undefined {
  const raw = req.headers["sec-websocket-protocol"];
  const headerVal = Array.isArray(raw) ? raw.join(",") : raw;
  if (!headerVal) return undefined;
  for (const entry of headerVal.split(",")) {
    const trimmed = entry.trim();
    if (trimmed.startsWith("pstash.auth.") && trimmed.length > "pstash.auth.".length) {
      return trimmed.slice("pstash.auth.".length);
    }
  }
  return undefined;
}

export class PstashSyncServer {
  readonly host: string;
  readonly port: number;
  readonly tokenVerifier: TokenVerifier;
  readonly blobStore: BlobStore;
  readonly auditStore: AuditChainStore;
  readonly crdtEngine: CrdtDocumentEngine;
  readonly stepUpVerifier: StepUpVerifier;
  readonly signatureService: ElectronicSignatureService;

  private readonly deltas = new Map<string, SyncDeltaRecord[]>();
  private readonly pushIdempotencyCache = new Map<string, Record<string, unknown>>();
  private readonly wsClients = new Set<WsClientMeta>();
  private readonly signatureDocLocks = new Map<string, Promise<void>>();
  private readonly httpServer: http.Server;
  private readonly wss: WebSocketServer;
  private readonly allowLegacyQueryToken: boolean;
  private listeningPort: number | null = null;

  constructor(options: SyncServerOptions = {}) {
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.allowLegacyQueryToken = options.allowLegacyQueryToken ?? false;

    const envJwtSecret = process.env.PSTASH_JWT_SECRET?.trim();
    const tsaSigningSecret =
      options.tsaSigningSecret?.trim() || process.env.PSTASH_TSA_SECRET?.trim();
    const requireTsaSecret = !options.tsaSigner && !options.signatureService;

    const authConfig: AuthVerifierConfig = options.authConfig ?? {
      jwtHmacSecret:
        envJwtSecret && envJwtSecret.length > 0
          ? envJwtSecret
          : generateEphemeralSecret(),
      apiTokenStore: new ScopedApiTokenStore(),
    };
    assertStartupJwtSecurity(
      this.host,
      options.authConfig
        ? authConfig.jwtHmacSecret
        : (envJwtSecret ?? authConfig.jwtHmacSecret),
      authConfig.jwksUri,
      {
        requireTsaSecret,
        tsaSigningSecret,
        jwtPublicKeyPem: authConfig.jwtPublicKeyPem,
      },
    );
    // Reject explicitly passed weak placeholder secrets even on loopback dev
    if (
      authConfig.jwtHmacSecret === DEV_INSECURE_JWT_SECRET ||
      (!options.authConfig && envJwtSecret && (process.env.NODE_ENV === "production" || !isLoopbackHost(this.host)) && envJwtSecret.length < MIN_JWT_SECRET_LENGTH)
    ) {
      throw new Error("Refusing to configure PstashSyncServer with placeholder JWT secret");
    }

    this.tokenVerifier = new TokenVerifier(authConfig);

    this.blobStore =
      options.blobStore ??
      new LocalFsBlobStore(defaultSyncBlobDir());

    const backing = options.auditBacking ?? new InMemoryAuditBackingStore();
    this.auditStore = options.auditStore ?? new AuditChainStore(backing);
    this.crdtEngine = options.crdtEngine ?? new CrdtDocumentEngine();
    this.stepUpVerifier = options.stepUpVerifier ?? new InMemoryStepUpVerifier();
    const tsaSigner =
      options.tsaSigner ??
      new LocalTsaSigner(
        "urn:pstash:local-tsa",
        tsaSigningSecret,
        options.tsaPolicyOid?.trim() || undefined,
      );

    this.signatureService =
      options.signatureService ??
      new ElectronicSignatureService({
        stepUpVerifier: this.stepUpVerifier,
        auditStore: this.auditStore,
        tsaSigner,
        enforceDistinctWitness: options.enforceDistinctWitness ?? true,
      });

    this.httpServer = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      handleProtocols: (protocols) => {
        if (protocols.has("pstash.v1")) {
          return "pstash.v1";
        }
        for (const protocol of protocols) {
          if (
            protocol.startsWith("pstash.auth.") &&
            protocol.length > "pstash.auth.".length
          ) {
            return protocol;
          }
        }
        return false;
      },
    });
    this.httpServer.on("upgrade", (req, socket, head) => {
      void this.handleWsUpgrade(req, socket, head);
    });
  }

  private tenantKey(orgId: string, workspaceId: string): string {
    return JSON.stringify([orgId, workspaceId]);
  }

  private roomKey(orgId: string, workspaceId: string, docId: string): string {
    return JSON.stringify([orgId, workspaceId, docId]);
  }

  private async withSignatureDocLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.signatureDocLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.signatureDocLocks.set(key, current);
    await previous;
    try {
      return await fn();
    } finally {
      if (this.signatureDocLocks.get(key) === current) {
        this.signatureDocLocks.delete(key);
      }
      release();
    }
  }

  private getTenantDeltas(orgId: string, workspaceId: string): SyncDeltaRecord[] {
    const k = this.tenantKey(orgId, workspaceId);
    let list = this.deltas.get(k);
    if (!list) {
      list = [];
      this.deltas.set(k, list);
    }
    return list;
  }

  private broadcastToRoom(
    orgId: string,
    workspaceId: string,
    docId: string,
    message: Record<string, unknown>,
  ): void {
    const targetRoom = this.roomKey(orgId, workspaceId, docId);
    const wildcardRoom = this.roomKey(orgId, workspaceId, "*");
    const encoded = JSON.stringify(message);

    for (const client of this.wsClients) {
      if (
        client.principal.orgId === orgId &&
        client.principal.workspaceId === workspaceId &&
        (client.rooms.has(targetRoom) || client.rooms.has(wildcardRoom)) &&
        client.ws.readyState === WebSocket.OPEN
      ) {
        client.ws.send(encoded);
      }
    }
  }

  private async handleWsUpgrade(
    req: http.IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ): Promise<void> {
    socket.on("error", () => {
      socket.destroy();
    });
    try {
      const url = parseRequestUrl(req);
      const subprotocolToken = extractWsSubprotocolToken(req);
      const queryToken = this.allowLegacyQueryToken
        ? url.searchParams.get("token")
        : null;
      const presentedToken = subprotocolToken ?? queryToken;
      const principal = presentedToken
        ? await this.tokenVerifier.verifyBearerToken(presentedToken)
        : await this.tokenVerifier.verifyAuthorizationHeader(
            req.headers.authorization,
          );
      assertPermission(principal, "sync:pull");

      const clientId = url.searchParams.get("clientId") ?? crypto.randomUUID();
      const docId = url.searchParams.get("docId");

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("error", () => {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        });
        const meta: WsClientMeta = {
          ws,
          principal,
          clientId,
          rooms: new Set(),
          presenceDocs: new Set(),
        };
        if (docId) {
          meta.rooms.add(
            this.roomKey(principal.orgId, principal.workspaceId, docId),
          );
        } else {
          meta.rooms.add(
            this.roomKey(principal.orgId, principal.workspaceId, "*"),
          );
        }
        this.wsClients.add(meta);

        ws.send(
          JSON.stringify({
            type: "connected",
            clientId,
            orgId: principal.orgId,
            workspaceId: principal.workspaceId,
          }),
        );

        ws.on("message", (raw) => {
          this.handleWsMessage(meta, raw);
        });

        ws.on("close", () => {
          this.wsClients.delete(meta);
          for (const presenceDocId of meta.presenceDocs) {
            const remaining = this.crdtEngine.removePresence(
              principal.orgId,
              principal.workspaceId,
              presenceDocId,
              meta.clientId,
            );
            this.broadcastToRoom(
              principal.orgId,
              principal.workspaceId,
              presenceDocId,
              {
                type: "presence",
                docId: presenceDocId,
                presence: remaining,
              },
            );
          }
          meta.presenceDocs.clear();
          meta.rooms.clear();
        });
      });
    } catch {
      try {
        if (!socket.destroyed && socket.writable) {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        }
      } catch {
        // ignore
      }
      socket.destroy();
    }
  }

  private handleWsMessage(meta: WsClientMeta, raw: WebSocket.RawData): void {
    try {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      const type = msg.type;
      const { orgId, workspaceId } = meta.principal;

      if (type === "ping") {
        meta.ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        return;
      }

      if (type === "subscribe" && typeof msg.docId === "string" && msg.docId.length > 0) {
        const key = this.roomKey(orgId, workspaceId, msg.docId);
        if (!meta.rooms.has(key) && meta.rooms.size >= MAX_ROOMS_PER_WS_CLIENT) {
          meta.ws.send(
            JSON.stringify({
              type: "error",
              code: "room_limit_exceeded",
              maxRooms: MAX_ROOMS_PER_WS_CLIENT,
            }),
          );
          return;
        }
        meta.rooms.add(key);
        meta.ws.send(
          JSON.stringify({ type: "subscribed", docId: msg.docId }),
        );
        return;
      }

      if (type === "unsubscribe" && typeof msg.docId === "string") {
        meta.rooms.delete(this.roomKey(orgId, workspaceId, msg.docId));
        if (meta.presenceDocs.delete(msg.docId)) {
          const remaining = this.crdtEngine.removePresence(
            orgId,
            workspaceId,
            msg.docId,
            meta.clientId,
          );
          this.broadcastToRoom(orgId, workspaceId, msg.docId, {
            type: "presence",
            docId: msg.docId,
            presence: remaining,
          });
        }
        return;
      }

      if (
        type === "presence_update" &&
        typeof msg.docId === "string" &&
        msg.docId.length > 0 &&
        msg.docId !== "*"
      ) {
        if (
          !meta.presenceDocs.has(msg.docId) &&
          meta.presenceDocs.size >= MAX_ROOMS_PER_WS_CLIENT
        ) {
          meta.ws.send(
            JSON.stringify({
              type: "error",
              code: "room_limit_exceeded",
              maxRooms: MAX_ROOMS_PER_WS_CLIENT,
            }),
          );
          return;
        }
        meta.presenceDocs.add(msg.docId);
        const presenceList = this.crdtEngine.updatePresence(
          orgId,
          workspaceId,
          msg.docId,
          {
            clientId: meta.clientId,
            userId: meta.principal.userId,
            displayName: meta.principal.displayName,
            cursor:
              msg.cursor && typeof msg.cursor === "object"
                ? (msg.cursor as { blockId?: string; offset?: number; positionBp?: number })
                : undefined,
            selection:
              msg.selection && typeof msg.selection === "object"
                ? (msg.selection as { start: number; end: number })
                : undefined,
            lastSeenAt: new Date().toISOString(),
          },
        );
        this.broadcastToRoom(orgId, workspaceId, msg.docId, {
          type: "presence",
          docId: msg.docId,
          presence: presenceList,
        });
      }
    } catch {
      // Ignore malformed WS frames cleanly
    }
  }

  private async handleHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const url = parseRequestUrl(req);
      const pathname = url.pathname;

      if (method === "GET" && pathname === "/health") {
        sendJson(res, 200, {
          status: "ok",
          service: "@pstash/sync-server",
          version: "0.2.3",
          timestamp: new Date().toISOString(),
        });
        return;
      }

      const principal = await this.tokenVerifier.verifyAuthorizationHeader(
        req.headers.authorization,
      );

      // -----------------------------------------------------------------
      // POST /v1/sync/push
      // -----------------------------------------------------------------
      if (method === "POST" && pathname === "/v1/sync/push") {
        assertPermission(principal, "sync:push");
        assertPermission(principal, "doc:write");

        const rawBody = await readJsonBody(req);
        const parsed = SyncPushSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new HttpError(400, "validation_error", parsed.error.message);
        }

        const data = parsed.data;
        const orgId = data.orgId ?? principal.orgId;
        const workspaceId = data.workspaceId ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const headerIdem = Array.isArray(req.headers["x-idempotency-key"])
          ? req.headers["x-idempotency-key"][0]
          : req.headers["x-idempotency-key"];
        const rawIdemKey = data.idempotencyKey ?? headerIdem?.trim();
        const idemCacheKey = rawIdemKey
          ? JSON.stringify([orgId, workspaceId, data.docId, rawIdemKey])
          : null;
        if (idemCacheKey && this.pushIdempotencyCache.has(idemCacheKey)) {
          sendJson(res, 200, this.pushIdempotencyCache.get(idemCacheKey)!);
          return;
        }

        const currentLockState = this.signatureService.getState(
          orgId,
          workspaceId,
          data.docId,
        );
        if (
          currentLockState === "in_review" ||
          currentLockState === "witnessed" ||
          currentLockState === "locked"
        ) {
          this.auditStore.append({
            orgId,
            workspaceId,
            actorId: principal.userId,
            actorName: principal.displayName,
            entityType: "crdt_document",
            entityId: data.docId,
            action:
              currentLockState === "locked"
                ? "mutation_blocked_locked"
                : `mutation_blocked_${currentLockState}`,
            before: { lockState: currentLockState },
            after: { attemptedOperations: data.operations.length },
            reasonForChange:
              currentLockState === "locked"
                ? "Attempted write to 21 CFR Part 11 locked record"
                : `Attempted write to record in '${currentLockState}' signature workflow state`,
          });
          throw new HttpError(
            423,
            currentLockState === "locked"
              ? "document_locked"
              : `document_${currentLockState}`,
            currentLockState === "locked"
              ? `Document '${data.docId}' is locked and immutable`
              : `Document '${data.docId}' is in '${currentLockState}' state and immutable`,
          );
        }

        const existingState = this.crdtEngine.getDocument(
          orgId,
          workspaceId,
          data.docId,
        );
        const beforeSnapshot = existingState
          ? materializeDocument(existingState)
          : null;

        const operations: CrdtOperation[] = data.operations.map((op) => {
          if (op.type === "set_field") {
            return {
              type: "set_field",
              key: op.key,
              value: op.value ?? null,
              stamp: op.stamp,
            };
          }
          if (op.type === "update_block_field") {
            return {
              type: "update_block_field",
              blockId: op.blockId,
              key: op.key,
              value: op.value ?? null,
              stamp: op.stamp,
            };
          }
          return op;
        });

        const materialized = this.crdtEngine.applyOperations({
          orgId,
          workspaceId,
          docId: data.docId,
          docType: data.docType,
          operations,
          incomingClock: data.vectorClock,
        });

        const tenantDeltas = this.getTenantDeltas(orgId, workspaceId);
        const delta: SyncDeltaRecord = {
          seq: tenantDeltas.length + 1,
          id: crypto.randomUUID(),
          orgId,
          workspaceId,
          docId: data.docId,
          docType: materialized.docType,
          clientId: data.clientId,
          actorId: principal.userId,
          vectorClock: materialized.vectorClock,
          operations,
          reasonForChange: data.reasonForChange,
          createdAt: new Date().toISOString(),
        };
        tenantDeltas.push(delta);

        const auditEvent = this.auditStore.append({
          orgId,
          workspaceId,
          actorId: principal.userId,
          actorName: principal.displayName,
          entityType: "crdt_document",
          entityId: data.docId,
          action: "sync_push",
          before: beforeSnapshot,
          after: materialized,
          reasonForChange: data.reasonForChange,
        });

        this.broadcastToRoom(orgId, workspaceId, data.docId, {
          type: "sync_delta",
          delta,
          document: materialized,
        });

        const responsePayload = {
          accepted: true,
          seq: delta.seq,
          deltaId: delta.id,
          document: materialized,
          lockState: this.signatureService.getState(orgId, workspaceId, data.docId),
          auditEventHash: auditEvent.eventHash,
        };
        if (idemCacheKey) {
          if (this.pushIdempotencyCache.size >= 10_000) {
            const oldestKey = this.pushIdempotencyCache.keys().next().value;
            if (oldestKey !== undefined) {
              this.pushIdempotencyCache.delete(oldestKey);
            }
          }
          this.pushIdempotencyCache.set(idemCacheKey, responsePayload);
        }
        sendJson(res, 200, responsePayload);
        return;
      }

      // -----------------------------------------------------------------
      // GET /v1/sync/pull
      // -----------------------------------------------------------------
      if (method === "GET" && pathname === "/v1/sync/pull") {
        assertPermission(principal, "sync:pull");
        const orgId = url.searchParams.get("orgId") ?? principal.orgId;
        const workspaceId =
          url.searchParams.get("workspaceId") ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const sinceSeq = Number(url.searchParams.get("sinceSeq") ?? "0");
        const docIdFilter = url.searchParams.get("docId");
        const allDeltas = this.getTenantDeltas(orgId, workspaceId);
        const filtered = allDeltas.filter(
          (d) =>
            d.seq > (Number.isFinite(sinceSeq) ? sinceSeq : 0) &&
            (!docIdFilter || d.docId === docIdFilter),
        );

        sendJson(res, 200, {
          orgId,
          workspaceId,
          headSeq: allDeltas.length,
          deltas: filtered,
        });
        return;
      }

      // -----------------------------------------------------------------
      // POST /v1/crdt/:docId/conflict-check
      // -----------------------------------------------------------------
      const conflictMatch = /^\/v1\/crdt\/([^/]+)\/conflict-check$/.exec(pathname);
      if (method === "POST" && conflictMatch) {
        assertPermission(principal, "doc:read");
        const rawBody = await readJsonBody(req);
        const parsed = ConflictCheckSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new HttpError(400, "validation_error", parsed.error.message);
        }
        const orgId = parsed.data.orgId ?? principal.orgId;
        const workspaceId = parsed.data.workspaceId ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const result = detectThreeWaySequenceConflicts(
          parsed.data.baseSequence,
          parsed.data.localSequence,
          parsed.data.remoteSequence,
        );
        sendJson(res, 200, {
          docId: decodePathSegment(conflictMatch[1]),
          ...result,
        });
        return;
      }

      // -----------------------------------------------------------------
      // GET /v1/crdt/:docId
      // -----------------------------------------------------------------
      const docMatch = /^\/v1\/crdt\/([^/]+)$/.exec(pathname);
      if (method === "GET" && docMatch) {
        assertPermission(principal, "doc:read");
        const orgId = url.searchParams.get("orgId") ?? principal.orgId;
        const workspaceId =
          url.searchParams.get("workspaceId") ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const docId = decodePathSegment(docMatch[1]);
        const doc = this.crdtEngine.getDocument(orgId, workspaceId, docId);
        if (!doc) {
          throw new HttpError(404, "document_not_found", `Document '${docId}' not found`);
        }

        sendJson(res, 200, {
          document: materializeDocument(doc),
          lockState: this.signatureService.getState(orgId, workspaceId, docId),
          presence: this.crdtEngine.getPresence(orgId, workspaceId, docId),
        });
        return;
      }

      // -----------------------------------------------------------------
      // PUT /v1/blobs/:sha256 | POST /v1/blobs
      // -----------------------------------------------------------------
      const blobMatch = /^\/v1\/blobs\/([a-f0-9]{64})$/i.exec(pathname);
      if (
        (method === "PUT" && blobMatch) ||
        (method === "POST" && pathname === "/v1/blobs")
      ) {
        assertPermission(principal, "blob:write");
        const orgId = url.searchParams.get("orgId") ?? principal.orgId;
        const workspaceId =
          url.searchParams.get("workspaceId") ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const expectedSha256 = blobMatch ? blobMatch[1].toLowerCase() : undefined;
        const contentType =
          req.headers["content-type"]?.toString() ?? "application/octet-stream";
        const originalFilename = url.searchParams.get("filename") ?? undefined;
        const data = await readBodyBuffer(req);

        const metadata = await this.blobStore.put({
          orgId,
          workspaceId,
          data,
          contentType,
          originalFilename,
          createdBy: principal.userId,
          expectedSha256,
        });

        this.auditStore.append({
          orgId,
          workspaceId,
          actorId: principal.userId,
          actorName: principal.displayName,
          entityType: "blob",
          entityId: metadata.sha256,
          action: "blob_put",
          before: null,
          after: {
            sha256: metadata.sha256,
            byteLength: metadata.byteLength,
            contentType: metadata.contentType,
            originalFilename: metadata.originalFilename ?? null,
          },
          reasonForChange: "Upload content-addressed scientific artifact",
        });

        sendJson(res, 201, { metadata });
        return;
      }

      // -----------------------------------------------------------------
      // GET /v1/blobs/:sha256 | HEAD /v1/blobs/:sha256
      // -----------------------------------------------------------------
      if ((method === "GET" || method === "HEAD") && blobMatch) {
        assertPermission(principal, "blob:read");
        const orgId = url.searchParams.get("orgId") ?? principal.orgId;
        const workspaceId =
          url.searchParams.get("workspaceId") ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const sha256 = blobMatch[1].toLowerCase();
        if (method === "HEAD") {
          const headMeta = await this.blobStore.head(orgId, workspaceId, sha256);
          if (!headMeta) {
            throw new HttpError(404, "blob_not_found", `Blob '${sha256}' not found`);
          }
          res.writeHead(200, {
            "content-type": headMeta.contentType,
            "content-length": String(headMeta.byteLength),
            etag: `"${headMeta.sha256}"`,
            "x-content-sha256": headMeta.sha256,
            "x-content-type-options": "nosniff",
            "content-disposition": "attachment",
            "content-security-policy": "default-src 'none'; sandbox",
          });
          res.end();
          return;
        }

        const result = await this.blobStore.get(orgId, workspaceId, sha256);
        if (!result) {
          throw new HttpError(404, "blob_not_found", `Blob '${sha256}' not found`);
        }
        res.writeHead(200, {
          "content-type": result.metadata.contentType,
          "content-length": String(result.data.byteLength),
          etag: `"${result.metadata.sha256}"`,
          "x-content-sha256": result.metadata.sha256,
          "x-content-type-options": "nosniff",
          "content-disposition": "attachment",
          "content-security-policy": "default-src 'none'; sandbox",
        });
        res.end(result.data);
        return;
      }

      // -----------------------------------------------------------------
      // GET /v1/audit
      // -----------------------------------------------------------------
      if (method === "GET" && pathname === "/v1/audit") {
        assertPermission(principal, "audit:read");
        const format = url.searchParams.get("format") ?? "json";
        if (format === "csv" || url.searchParams.get("export") === "true") {
          assertPermission(principal, "audit:export");
        }
        const orgId = url.searchParams.get("orgId") ?? principal.orgId;
        const workspaceId =
          url.searchParams.get("workspaceId") ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const entityType = url.searchParams.get("entityType") ?? undefined;
        const entityId = url.searchParams.get("entityId") ?? undefined;
        const limitRaw = url.searchParams.get("limit");
        const limit = limitRaw ? Number(limitRaw) : undefined;

        const events = this.auditStore.list(orgId, workspaceId, {
          entityType,
          entityId,
          limit: limit && Number.isFinite(limit) ? limit : undefined,
        });

        if (format === "csv") {
          const csv = exportAuditCsv(events);
          res.writeHead(200, {
            "content-type": "text/csv; charset=utf-8",
            "content-length": Buffer.byteLength(csv),
          });
          res.end(csv);
          return;
        }

        if (url.searchParams.get("export") === "true") {
          const exported = exportAuditJson(events);
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(exported),
          });
          res.end(exported);
          return;
        }

        sendJson(res, 200, {
          orgId,
          workspaceId,
          count: events.length,
          events,
        });
        return;
      }

      // -----------------------------------------------------------------
      // GET /v1/audit/verify
      // -----------------------------------------------------------------
      if (method === "GET" && pathname === "/v1/audit/verify") {
        assertPermission(principal, "audit:verify");
        const orgId = url.searchParams.get("orgId") ?? principal.orgId;
        const workspaceId =
          url.searchParams.get("workspaceId") ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const verification = this.auditStore.verify(orgId, workspaceId);
        sendJson(res, verification.valid ? 200 : 409, {
          orgId,
          workspaceId,
          ...verification,
        });
        return;
      }

      // -----------------------------------------------------------------
      // POST /v1/signatures/sign | POST /v1/signatures/transition
      // -----------------------------------------------------------------
      if (
        method === "POST" &&
        (pathname === "/v1/signatures/sign" ||
          pathname === "/v1/signatures/transition")
      ) {
        const rawBody = await readJsonBody(req);
        const parsed = SignatureTransitionSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new HttpError(400, "validation_error", parsed.error.message);
        }

        const data = parsed.data;
        const orgId = data.orgId ?? principal.orgId;
        const workspaceId = data.workspaceId ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const result = await this.withSignatureDocLock(
          this.roomKey(orgId, workspaceId, data.docId),
          async () => {
            const resolveLatestDocument = (): MaterializedDocument => {
              const latestDoc = this.crdtEngine.getDocument(
                orgId,
                workspaceId,
                data.docId,
              );
              if (!latestDoc) {
                throw new HttpError(
                  404,
                  "document_not_found",
                  `Document '${data.docId}' not found`,
                );
              }
              return materializeDocument(latestDoc);
            };
            const initialMaterialized = resolveLatestDocument();
            return this.signatureService.signAndTransition({
              principal,
              document: initialMaterialized,
              resolveDocument: resolveLatestDocument,
              targetState: data.targetState as RecordLockState,
              meaning: data.meaning as SignatureMeaning,
              stepUp: data.stepUp,
              reasonForChange: data.reasonForChange,
              includeTsaTimestamp: data.includeTsaTimestamp,
              expectedContentSha256: data.expectedContentSha256,
            });
          },
        );

        this.broadcastToRoom(orgId, workspaceId, data.docId, {
          type: "signature_transition",
          docId: data.docId,
          state: result.state,
          signature: result.signature,
          manifestSha256: result.manifest.manifestSha256,
        });

        sendJson(res, 200, result);
        return;
      }

      // -----------------------------------------------------------------
      // GET /v1/signatures/:docId
      // -----------------------------------------------------------------
      const sigMatch = /^\/v1\/signatures\/([^/]+)$/.exec(pathname);
      if (method === "GET" && sigMatch) {
        assertPermission(principal, "signature:read");
        const orgId = url.searchParams.get("orgId") ?? principal.orgId;
        const workspaceId =
          url.searchParams.get("workspaceId") ?? principal.workspaceId;
        assertTenantAccess(principal, orgId, workspaceId);

        const docId = decodePathSegment(sigMatch[1]);
        sendJson(res, 200, {
          docId,
          state: this.signatureService.getState(orgId, workspaceId, docId),
          signatures: this.signatureService.getSignatures(orgId, workspaceId, docId),
          manifest: this.signatureService.getManifest(orgId, workspaceId, docId),
        });
        return;
      }

      throw new HttpError(404, "not_found", `Route ${method} ${pathname} not found`);
    } catch (err) {
      if (
        err instanceof AuthError ||
        err instanceof HttpError ||
        err instanceof BlobIntegrityError ||
        err instanceof SignatureWorkflowError
      ) {
        sendJson(res, err.statusCode, {
          error: "code" in err ? err.code : "error",
          message: err.message,
        });
        return;
      }

      sendJson(res, 500, {
        error: "internal_server_error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  async start(): Promise<{ port: number; url: string; wsUrl: string }> {
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(this.port, this.host, () => {
        this.httpServer.off("error", reject);
        resolve();
      });
    });

    const address = this.httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected server address format");
    }
    this.listeningPort = address.port;
    const baseHost = this.host === "0.0.0.0" ? "127.0.0.1" : this.host;
    return {
      port: address.port,
      url: `http://${baseHost}:${address.port}`,
      wsUrl: `ws://${baseHost}:${address.port}/ws`,
    };
  }

  async close(): Promise<void> {
    for (const client of this.wsClients) {
      try {
        client.ws.terminate();
      } catch {
        // ignore
      }
    }
    this.wsClients.clear();

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
    if (this.listeningPort !== null) {
      await new Promise<void>((resolve, reject) => {
        this.httpServer.close((err) => (err ? reject(err) : resolve()));
      });
      this.listeningPort = null;
    }
  }
}

export function createSyncServerFromEnv(): PstashSyncServer {
  const host = process.env.PSTASH_SYNC_HOST ?? "127.0.0.1";
  const port = Number(process.env.PSTASH_SYNC_PORT ?? "8787");
  const blobBackend = process.env.PSTASH_BLOB_BACKEND ?? "local";
  const envJwtSecret = process.env.PSTASH_JWT_SECRET?.trim();
  const envTsaSecret = process.env.PSTASH_TSA_SECRET?.trim();
  const jwksUri = process.env.PSTASH_JWKS_URI?.trim() || undefined;
  const jwtPublicKeyPem =
    process.env.PSTASH_JWT_PUBLIC_KEY_PEM?.trim() || undefined;

  assertStartupJwtSecurity(host, envJwtSecret, jwksUri, {
    requireTsaSecret: true,
    tsaSigningSecret: envTsaSecret,
    jwtPublicKeyPem,
  });

  const blobStore: BlobStore =
    blobBackend === "s3"
      ? new S3HttpBlobStore({
          endpoint: process.env.PSTASH_S3_ENDPOINT ?? "http://127.0.0.1:9000",
          bucket: process.env.PSTASH_S3_BUCKET ?? "pstash-blobs",
          region: process.env.PSTASH_S3_REGION ?? "us-east-1",
          accessKeyId: process.env.PSTASH_S3_ACCESS_KEY ?? "",
          secretAccessKey: process.env.PSTASH_S3_SECRET_KEY ?? "",
        })
      : new LocalFsBlobStore(
          process.env.PSTASH_BLOB_DIR ?? defaultSyncBlobDir(),
        );

  return new PstashSyncServer({
    host,
    port: Number.isFinite(port) ? port : 8787,
    blobStore,
    tsaSigningSecret: envTsaSecret,
    tsaPolicyOid: process.env.PSTASH_TSA_POLICY_OID?.trim() || undefined,
    authConfig: {
      jwtHmacSecret:
        envJwtSecret && envJwtSecret.length > 0
          ? envJwtSecret
          : jwksUri || jwtPublicKeyPem
            ? undefined
            : generateEphemeralSecret(),
      jwksUri,
      jwtPublicKeyPem,
      issuer: process.env.PSTASH_JWT_ISSUER,
      audience: process.env.PSTASH_JWT_AUDIENCE,
      apiTokenStore: new ScopedApiTokenStore(),
    },
  });
}

const isEntrypoint =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const server = createSyncServerFromEnv();
  void server.start().then((info) => {
    console.log(
      `[pstash-sync-server] listening on ${info.url} (ws: ${info.wsUrl})`,
    );
  });
}
