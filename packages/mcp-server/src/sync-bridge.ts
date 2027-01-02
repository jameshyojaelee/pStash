/**
 * Non-blocking optional WebSocket sync bridge connecting MCP / CLI to the
 * running pStash Desktop app (`ws://127.0.0.1:47821` by default).
 *
 * Design guarantees:
 * - Zero delay / silent failure when the desktop app is not running.
 * - Never throws or blocks tool execution.
 * - Configurable via `PSTASH_WS_URL` env var or constructor option.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import {
  OSI_LIVE_V2_PORTS,
  OsiLiveError,
  OsiReplayGuard,
  assertLoopbackOsiUrl,
  buildLoopbackAppWsUrl,
  isOsiLiveAckV2,
  isOsiLiveV2Frame,
  signOsiEnvelope,
  verifyOsiEnvelope,
  type BioProposal,
  type CanvasCallout,
  type Construct,
  type MigrationMergeSummary,
  type OsiLiveAckV2,
  type OsiLivePayloadV2,
  type OsiSignedEnvelopeV2,
  type PStashExpectedDigestV2,
  type PixelogyGelVerificationV2,
  type SignOsiEnvelopeInput,
  type SyncEvent,
  type SyncSourceClient,
  type UiContextSnapshot,
  type VerificationReport,
  type VerifiedOsiEnvelopeResult,
  type VerifyOsiEnvelopeOptions,
} from "@pstash/bio-core";

export { isOsiLiveAckV2, isOsiLiveV2Frame, OSI_LIVE_V2_PORTS };

export const DEFAULT_WS_URL = `ws://127.0.0.1:${OSI_LIVE_V2_PORTS.pstash}`;
export const DEFAULT_PIXELOLOGY_WS_URL = `ws://127.0.0.1:${OSI_LIVE_V2_PORTS.pixelogy}`;

export interface WsBridgeRuntimeInfo {
  port: number;
  token: string;
  pid?: number;
}

export interface WsBridgeConnectionConfig {
  url: string;
  headers?: Record<string, string>;
}

export function getDefaultWsBridgeFilePath(): string {
  return path.join(os.homedir(), ".pstash", "ws-bridge.json");
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "127.0.0.1" ||
    lower === "localhost" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

export function readWsBridgeRuntimeInfo(
  bridgeFilePath = process.env.PSTASH_WS_BRIDGE_FILE ?? getDefaultWsBridgeFilePath(),
): WsBridgeRuntimeInfo | null {
  try {
    const stat = fs.lstatSync(bridgeFilePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    const raw = fs.readFileSync(bridgeFilePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const record = parsed as Record<string, unknown>;
    const port = record.port;
    const token = record.token;
    const pid = record.pid;
    if (
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof token !== "string" ||
      token.trim().length === 0
    ) {
      return null;
    }
    return {
      port,
      token: token.trim(),
      pid: typeof pid === "number" && Number.isInteger(pid) ? pid : undefined,
    };
  } catch {
    return null;
  }
}

export function resolveWsBridgeConnection(
  options: {
    wsUrl?: string;
    token?: string;
    bridgeFilePath?: string;
  } = {},
): WsBridgeConnectionConfig {
  const explicitWsUrl = options.wsUrl ?? process.env.PSTASH_WS_URL;
  const runtimeInfo = readWsBridgeRuntimeInfo(options.bridgeFilePath);
  const url =
    explicitWsUrl ??
    (runtimeInfo ? `ws://127.0.0.1:${runtimeInfo.port}` : DEFAULT_WS_URL);

  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }

  const hasQueryToken = Boolean(parsed?.searchParams.get("token")?.trim());
  const explicitToken = options.token?.trim() || process.env.PSTASH_WS_TOKEN?.trim() || "";

  let bearerToken: string | null = null;
  if (!hasQueryToken) {
    if (explicitToken.length > 0) {
      bearerToken = explicitToken;
    } else if (runtimeInfo && parsed && isLoopbackHost(parsed.hostname)) {
      const targetPort = parsed.port
        ? Number(parsed.port)
        : parsed.protocol === "wss:"
          ? 443
          : 80;
      if (targetPort === runtimeInfo.port) {
        bearerToken = runtimeInfo.token;
      }
    }
  }

  return bearerToken
    ? { url, headers: { Authorization: `Bearer ${bearerToken}` } }
    : { url };
}

export interface MigrationCompletedSyncEvent {
  type: "migration.completed";
  timestamp: string;
  source: SyncSourceClient;
  payload: {
    vaultPath: string;
    sourceSuite: string;
    summary: MigrationMergeSummary;
  };
}

export type ExtendedSyncEvent = SyncEvent | MigrationCompletedSyncEvent;

export interface SyncBridgeOptions {
  wsUrl?: string;
  token?: string;
  bridgeFilePath?: string;
  source?: SyncSourceClient;
  enabled?: boolean;
  connectTimeoutMs?: number;
  osiHmacSecret?: string;
  osiReplayGuard?: OsiReplayGuard;
}

export interface SendOsiLiveOptions {
  targetWsUrl?: string;
  token?: string;
  timeoutMs?: number;
  waitForAckMs?: number;
}

export interface SendOsiLiveResult<
  TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2,
> {
  delivered: boolean;
  targetWsUrl: string;
  envelope: OsiSignedEnvelopeV2<TPayload>;
  ack?: OsiLiveAckV2;
  error?: string;
}

export class SyncBridge {
  readonly wsUrl: string;
  readonly source: SyncSourceClient;
  readonly enabled: boolean;
  readonly connectTimeoutMs: number;
  private readonly explicitWsUrl: string | undefined;
  private readonly explicitToken: string | undefined;
  private readonly bridgeFilePath: string | undefined;
  private readonly explicitOsiHmacSecret: string | undefined;
  private readonly osiReplayGuard: OsiReplayGuard;
  private readonly emittedEvents: ExtendedSyncEvent[] = [];
  private readonly emittedOsiEnvelopes: OsiSignedEnvelopeV2[] = [];

  constructor(options: SyncBridgeOptions = {}) {
    this.explicitWsUrl = options.wsUrl ?? process.env.PSTASH_WS_URL;
    this.explicitToken = options.token;
    this.bridgeFilePath = options.bridgeFilePath;
    this.explicitOsiHmacSecret =
      options.osiHmacSecret ??
      process.env.OSI_LIVE_V2_HMAC_SECRET ??
      process.env.PSTASH_OSI_HMAC_SECRET;
    this.osiReplayGuard = options.osiReplayGuard ?? new OsiReplayGuard();
    this.wsUrl = resolveWsBridgeConnection({
      wsUrl: this.explicitWsUrl,
      token: this.explicitToken,
      bridgeFilePath: this.bridgeFilePath,
    }).url;
    this.source = options.source ?? "mcp";
    this.enabled = options.enabled ?? process.env.PSTASH_DISABLE_SYNC !== "1";
    this.connectTimeoutMs = options.connectTimeoutMs ?? 1500;
  }

  /** Recent events emitted during this process (useful for diagnostics & testing). */
  getRecentEvents(): readonly ExtendedSyncEvent[] {
    return this.emittedEvents;
  }

  /** Recent `osi-live-v2` envelopes sent during this process. */
  getRecentOsiEnvelopes(): readonly OsiSignedEnvelopeV2[] {
    return this.emittedOsiEnvelopes;
  }

  /**
   * Resolves the shared HMAC-SHA256 secret for `osi-live-v2` frames (explicit option,
   * `OSI_LIVE_V2_HMAC_SECRET` / `PSTASH_OSI_HMAC_SECRET`, or discovered pStash bridge token).
   */
  resolveOsiHmacSecret(overrideSecret?: string | Uint8Array): string | Uint8Array | null {
    if (overrideSecret) return overrideSecret;
    if (this.explicitOsiHmacSecret && Buffer.byteLength(this.explicitOsiHmacSecret, "utf8") >= 16) {
      return this.explicitOsiHmacSecret;
    }
    const runtime = readWsBridgeRuntimeInfo(this.bridgeFilePath);
    if (runtime?.token && Buffer.byteLength(runtime.token, "utf8") >= 16) {
      return runtime.token;
    }
    if (this.explicitToken && Buffer.byteLength(this.explicitToken, "utf8") >= 16) {
      return this.explicitToken;
    }
    return null;
  }

  /**
   * Verify an inbound `osi-live-v2` frame using constant-time HMAC-SHA256 and this
   * bridge's replay-nonce cache.
   */
  async verifyInboundOsiLiveFrame<TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2>(
    rawFrame: unknown,
    secret?: string | Uint8Array,
    options?: Omit<VerifyOsiEnvelopeOptions, "replayGuard"> & { replayGuard?: OsiReplayGuard },
  ): Promise<VerifiedOsiEnvelopeResult<TPayload>> {
    const resolvedSecret = this.resolveOsiHmacSecret(secret);
    if (!resolvedSecret) {
      throw new OsiLiveError(
        "OSI_WEAK_SECRET",
        "No valid osi-live-v2 HMAC-SHA256 secret (>= 16 bytes) is configured.",
      );
    }
    return verifyOsiEnvelope<TPayload>(rawFrame, resolvedSecret, {
      ...options,
      replayGuard: options?.replayGuard ?? this.osiReplayGuard,
    });
  }

  /**
   * Send a pre-signed `osi-live-v2` envelope over a strictly loopback WebSocket endpoint
   * (`127.0.0.1`, `localhost`, or `[::1]`), optionally collecting the peer's `osi.ack.v2`.
   */
  async sendOsiLiveEnvelope<TPayload extends OsiLivePayloadV2>(
    envelope: OsiSignedEnvelopeV2<TPayload>,
    options: SendOsiLiveOptions = {},
  ): Promise<SendOsiLiveResult<TPayload>> {
    const targetWsUrl =
      options.targetWsUrl ??
      (envelope.targetApp === "pstash"
        ? resolveWsBridgeConnection({
            wsUrl: this.explicitWsUrl,
            token: options.token ?? this.explicitToken,
            bridgeFilePath: this.bridgeFilePath,
          }).url
        : buildLoopbackAppWsUrl(envelope.targetApp));

    // Enforce strict loopback host policy BEFORE opening any socket.
    assertLoopbackOsiUrl(targetWsUrl, {
      allowedProtocols: ["ws:", "wss:"],
      requirePort: true,
    });

    this.recordOsiEnvelope(envelope);
    if (!this.enabled) {
      return {
        delivered: false,
        targetWsUrl,
        envelope,
        error: "SyncBridge is disabled.",
      };
    }

    const effectiveTimeout = options.timeoutMs ?? this.connectTimeoutMs;
    const waitForAckMs = options.waitForAckMs ?? Math.min(350, effectiveTimeout);
    const conn = resolveWsBridgeConnection({
      wsUrl: targetWsUrl,
      token: options.token ?? this.explicitToken,
      bridgeFilePath: this.bridgeFilePath,
    });

    return new Promise<SendOsiLiveResult<TPayload>>((resolve) => {
      let settled = false;
      let sentFrame = false;
      let ackTimer: ReturnType<typeof setTimeout> | null = null;
      let ws: WebSocket | null = null;

      const finish = (result: SendOsiLiveResult<TPayload>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ackTimer) clearTimeout(ackTimer);
        if (ws) {
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.close();
            } else if (ws.readyState === WebSocket.CONNECTING) {
              ws.terminate();
            }
          } catch {
            // ignore cleanup errors
          }
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        if (sentFrame) {
          finish({ delivered: true, targetWsUrl, envelope });
        } else {
          finish({
            delivered: false,
            targetWsUrl,
            envelope,
            error: `Timed out connecting to ${targetWsUrl}`,
          });
        }
      }, effectiveTimeout);
      if (typeof timer.unref === "function") timer.unref();

      try {
        ws = new WebSocket(conn.url, {
          handshakeTimeout: effectiveTimeout,
          ...(conn.headers ? { headers: conn.headers } : {}),
        });

        ws.once("open", () => {
          try {
            ws?.send(JSON.stringify(envelope), (err) => {
              if (err) {
                finish({
                  delivered: false,
                  targetWsUrl,
                  envelope,
                  error: err.message,
                });
                return;
              }
              sentFrame = true;
              ackTimer = setTimeout(() => {
                finish({ delivered: true, targetWsUrl, envelope });
              }, waitForAckMs);
              if (typeof ackTimer.unref === "function") ackTimer.unref();
            });
          } catch (err) {
            finish({
              delivered: false,
              targetWsUrl,
              envelope,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });

        ws.on("message", (raw) => {
          try {
            const parsed = JSON.parse(String(raw)) as unknown;
            if (isOsiLiveAckV2(parsed)) {
              if (parsed.envelopeId && parsed.envelopeId !== envelope.envelopeId) {
                return;
              }
              finish({
                delivered: parsed.ok,
                targetWsUrl,
                envelope,
                ack: parsed,
                ...(parsed.ok
                  ? {}
                  : { error: parsed.error ?? parsed.code ?? "Peer rejected osi-live-v2 frame." }),
              });
            }
          } catch {
            // ignore non-JSON or unrelated frames
          }
        });

        ws.once("error", (err) =>
          finish({
            delivered: false,
            targetWsUrl,
            envelope,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        ws.once("close", () => {
          if (!settled) {
            finish({
              delivered: sentFrame,
              targetWsUrl,
              envelope,
              ...(sentFrame ? {} : { error: `Connection to ${targetWsUrl} closed before delivery.` }),
            });
          }
        });
      } catch (err) {
        finish({
          delivered: false,
          targetWsUrl,
          envelope,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }

  /**
   * Signs an `osi-live-v2` payload and transmits it to the target loopback peer.
   */
  async signAndSendOsiLivePayload<TPayload extends OsiLivePayloadV2>(
    input: SignOsiEnvelopeInput<TPayload>,
    secret?: string | Uint8Array,
    options: SendOsiLiveOptions = {},
  ): Promise<SendOsiLiveResult<TPayload>> {
    const resolvedSecret = this.resolveOsiHmacSecret(secret);
    if (!resolvedSecret) {
      throw new OsiLiveError(
        "OSI_WEAK_SECRET",
        "No valid osi-live-v2 HMAC-SHA256 secret (>= 16 bytes) is configured.",
      );
    }
    const envelope = await signOsiEnvelope(input, resolvedSecret);
    return this.sendOsiLiveEnvelope(envelope, options);
  }

  /**
   * Convenience outbound `pstash -> pixelogy` (:47851) expected restriction-digest / PCR sender.
   */
  async sendExpectedDigestToPixelogy(
    digest: PStashExpectedDigestV2,
    secret?: string | Uint8Array,
    options: SendOsiLiveOptions = {},
  ): Promise<SendOsiLiveResult<PStashExpectedDigestV2>> {
    return this.signAndSendOsiLivePayload(
      {
        sourceApp: "pstash",
        targetApp: "pixelogy",
        payload: digest,
      },
      secret,
      {
        targetWsUrl: options.targetWsUrl ?? DEFAULT_PIXELOLOGY_WS_URL,
        ...options,
      },
    );
  }

  /**
   * Convenience `pixelogy -> pstash` (:47821) verified gel report relay onto pStash Desktop.
   */
  async sendGelVerificationToPStash(
    verification: PixelogyGelVerificationV2,
    secret?: string | Uint8Array,
    options: SendOsiLiveOptions = {},
  ): Promise<SendOsiLiveResult<PixelogyGelVerificationV2>> {
    return this.signAndSendOsiLivePayload(
      {
        sourceApp: "pixelogy",
        targetApp: "pstash",
        payload: verification,
      },
      secret,
      options,
    );
  }

  /**
   * Fire-and-forget non-blocking emit. Returns immediately without waiting for network I/O.
   */
  emitNonBlocking(event: ExtendedSyncEvent): void {
    this.recordEvent(event);
    if (!this.enabled) return;
    void this.deliverEvent(event).catch(() => {
      // Fail silently when desktop app is not running
    });
  }

  /**
   * Attempt to send a SyncEvent with a short bounded timeout.
   * Returns `true` if delivered, `false` if desktop app is unavailable. Never throws.
   */
  async sendEvent(event: ExtendedSyncEvent, timeoutMs?: number): Promise<boolean> {
    this.recordEvent(event);
    if (!this.enabled) return false;
    return this.deliverEvent(event, timeoutMs);
  }

  private deliverEvent(event: ExtendedSyncEvent, timeoutMs?: number): Promise<boolean> {
    const effectiveTimeout = timeoutMs ?? this.connectTimeoutMs;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let ws: WebSocket | null = null;

      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ws) {
          try {
            if (ws.readyState === WebSocket.OPEN) {
              ws.close();
            } else if (ws.readyState === WebSocket.CONNECTING) {
              ws.terminate();
            }
          } catch {
            // ignore cleanup errors
          }
        }
        resolve(ok);
      };

      const timer = setTimeout(() => finish(false), effectiveTimeout);
      if (typeof timer.unref === "function") {
        timer.unref();
      }

      try {
        const conn = resolveWsBridgeConnection({
          wsUrl: this.explicitWsUrl,
          token: this.explicitToken,
          bridgeFilePath: this.bridgeFilePath,
        });
        ws = new WebSocket(conn.url, {
          handshakeTimeout: effectiveTimeout,
          ...(conn.headers ? { headers: conn.headers } : {}),
        });

        ws.once("open", () => {
          try {
            ws?.send(JSON.stringify(event), (err) => {
              finish(!err);
            });
          } catch {
            finish(false);
          }
        });

        ws.once("error", () => finish(false));
        ws.once("close", () => finish(false));
      } catch {
        finish(false);
      }
    });
  }

  emitConstructCreated(construct: Construct, filePath?: string, openInTab = true): void {
    this.emitNonBlocking({
      type: "construct.created",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: { construct, filePath, openInTab },
    });
  }

  emitConstructUpdated(construct: Construct, filePath?: string, summary?: string): void {
    this.emitNonBlocking({
      type: "construct.updated",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: { construct, filePath, summary },
    });
  }

  emitConstructOpened(filePath: string, constructId?: string, focusWindow = true): void {
    this.emitNonBlocking({
      type: "construct.opened",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: { constructId, filePath, focusWindow },
    });
  }

  emitVerificationCompleted(report: VerificationReport): void {
    this.emitNonBlocking({
      type: "verification.completed",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: { report },
    });
  }

  emitMigrationCompleted(
    vaultPath: string,
    sourceSuite: string,
    summary: MigrationMergeSummary,
  ): void {
    this.emitNonBlocking({
      type: "migration.completed",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: { vaultPath, sourceSuite, summary },
    });
  }

  emitUiFocus(payload: {
    constructId?: string;
    start?: number;
    end?: number;
    viewMode?: "map" | "split" | "sequence";
    inspectorTab?: string;
  }): void {
    this.emitNonBlocking({
      type: "ui.focus",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload,
    });
  }

  async sendUiFocus(
    payload: {
      constructId?: string;
      start?: number;
      end?: number;
      viewMode?: "map" | "split" | "sequence";
      inspectorTab?: string;
    },
    timeoutMs?: number,
  ): Promise<boolean> {
    return this.sendEvent(
      {
        type: "ui.focus",
        timestamp: new Date().toISOString(),
        source: this.source,
        payload,
      },
      timeoutMs,
    );
  }

  emitUiCallout(callout: CanvasCallout): void {
    this.emitNonBlocking({
      type: "ui.callout",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: callout,
    });
  }

  emitProposalCreated(proposal: BioProposal): void {
    this.emitNonBlocking({
      type: "proposal.created",
      timestamp: new Date().toISOString(),
      source: this.source,
      payload: {
        proposal: proposal as unknown as Record<string, unknown>,
      },
    });
  }

  /**
   * Request live active canvas context (`UiContextSnapshot`) from the running pStash Desktop
   * loopback WebSocket hub (`ws://127.0.0.1:47821`). Returns `null` cleanly if desktop is closed.
   */
  requestUiContext(timeoutMs = 700): Promise<UiContextSnapshot | null> {
    if (!this.enabled) return Promise.resolve(null);
    return new Promise<UiContextSnapshot | null>((resolve) => {
      let settled = false;
      let ws: WebSocket | null = null;

      const finish = (snap: UiContextSnapshot | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
        resolve(snap);
      };

      const timer = setTimeout(() => finish(null), timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      try {
        const conn = resolveWsBridgeConnection({
          wsUrl: this.explicitWsUrl,
          token: this.explicitToken,
          bridgeFilePath: this.bridgeFilePath,
        });
        ws = new WebSocket(conn.url, {
          handshakeTimeout: Math.min(timeoutMs, 400),
          ...(conn.headers ? { headers: conn.headers } : {}),
        });
        ws.once("open", () => {
          const reqEvent: SyncEvent = {
            type: "ui.state.request",
            timestamp: new Date().toISOString(),
            source: this.source,
            payload: { requestId: `req-${Date.now().toString(36)}` },
          };
          ws?.send(JSON.stringify(reqEvent));
        });
        ws.on("message", (raw) => {
          try {
            const parsed = JSON.parse(String(raw)) as SyncEvent;
            if (parsed.type === "ui.state.snapshot") {
              finish(parsed.payload);
            }
          } catch {
            // ignore non-matching frames
          }
        });
        ws.once("error", () => finish(null));
        ws.once("close", () => finish(null));
      } catch {
        finish(null);
      }
    });
  }

  private recordEvent(event: ExtendedSyncEvent): void {
    this.emittedEvents.push(event);
    if (this.emittedEvents.length > 100) {
      this.emittedEvents.shift();
    }
  }

  private recordOsiEnvelope(envelope: OsiSignedEnvelopeV2): void {
    this.emittedOsiEnvelopes.push(envelope);
    if (this.emittedOsiEnvelopes.length > 100) {
      this.emittedOsiEnvelopes.shift();
    }
  }
}
