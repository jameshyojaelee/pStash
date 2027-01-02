/**
 * pStash Web/Desktop `osi-live-v2` client & codec helper.
 *
 * Re-exports the canonical wire schemas, strict loopback validator, RFC 8785
 * canonical JSON serializer, constant-time HMAC-SHA256 signer/verifier,
 * replay-nonce guard, and Cloning-to-Gel builders/ingestion helpers from
 * `@pstash/bio-core`, and adds the browser/Tauri loopback WebSocket transport
 * for live `pStash (:47821) <-> Pixelogy (:47851)` verification.
 */

export {
  OSI_LIVE_V2_PROTOCOL,
  OSI_LIVE_V2_APPS,
  OSI_LIVE_V2_PORTS,
  MIN_OSI_HMAC_SECRET_BYTES,
  DEFAULT_OSI_MAX_AGE_MS,
  DEFAULT_OSI_MAX_FUTURE_SKEW_MS,
  DEFAULT_OSI_REPLAY_CACHE_MAX,
  OsiLiveError,
  OsiReplayGuard,
  parseLoopbackOsiUrl,
  isLoopbackOsiUrl,
  assertLoopbackOsiUrl,
  buildLoopbackAppWsUrl,
  canonicalJson,
  osiSha256Bytes,
  osiSha256Hex,
  osiBase64ToBytes,
  hmacSha256BytesSync,
  generateOsiNonce,
  constantTimeEqualBytes,
  validatePStashExpectedDigestV2,
  validatePixelogyGelVerificationV2,
  isOsiLiveV2Frame,
  isOsiLiveAckV2,
  signOsiEnvelope,
  verifyOsiEnvelope,
  buildPStashExpectedDigestV2,
  applyGelVerificationRecordToConstruct,
  ingestPixelogyGelVerification,
  type OsiLiveAppId,
  type OsiLiveErrorCode,
  type LoopbackProtocol,
  type LoopbackUrlValidationOptions,
  type ValidatedLoopbackOsiUrl,
  type PStashExpectedAssayKind,
  type PStashExpectedLaneV2,
  type PStashExpectedDigestV2,
  type GelLaneVerdict,
  type GelMatchedBandV2,
  type GelPartialDigestBandV2,
  type PixelogyGelLaneVerdictV2,
  type VerifiedThumbnailPayloadV2,
  type PixelogyGelVerificationV2,
  type OsiLivePStashPayloadV2,
  type OsiLiveGenericPayloadV2,
  type OsiLivePayloadV2,
  type OsiSignedEnvelopeV2,
  type OsiLiveAckV2,
  type SignOsiEnvelopeInput,
  type VerifyOsiEnvelopeOptions,
  type VerifiedOsiEnvelopeResult,
  type ExpectedGelLaneSpecInput,
  type BuildPStashExpectedDigestInput,
  type ConstructGelVerificationRecord,
  type GelVerificationIngestionResult,
} from "@pstash/bio-core";

import {
  OSI_LIVE_V2_PORTS,
  OsiLiveError,
  OsiReplayGuard,
  assertLoopbackOsiUrl,
  buildLoopbackAppWsUrl,
  isOsiLiveAckV2,
  signOsiEnvelope,
  verifyOsiEnvelope,
  type OsiLiveAckV2,
  type OsiLivePayloadV2,
  type OsiSignedEnvelopeV2,
  type PStashExpectedDigestV2,
  type PixelogyGelVerificationV2,
  type VerifiedOsiEnvelopeResult,
  type VerifyOsiEnvelopeOptions,
} from "@pstash/bio-core";

export const DEFAULT_PSTASH_OSI_WS_URL = `ws://127.0.0.1:${OSI_LIVE_V2_PORTS.pstash}`;
export const DEFAULT_PIXELOLOGY_OSI_WS_URL = `ws://127.0.0.1:${OSI_LIVE_V2_PORTS.pixelogy}`;
export const OSI_LIVE_V2_SECRET_STORAGE_KEY = "pstash.osiLiveV2.hmacSecret";
export const PIXELOLOGY_WS_URL_STORAGE_KEY = "pstash.osiLiveV2.pixelogyWsUrl";

/**
 * Resolves the loopback WebSocket endpoint for Pixelogy (`ws://127.0.0.1:47851` by default),
 * enforcing strict loopback-only host validation (`127.0.0.1`, `localhost`, `[::1]`).
 */
export function resolvePixelogyWsUrl(overrideUrl?: string): string {
  const candidate =
    overrideUrl?.trim() ||
    (typeof window !== "undefined"
      ? window.localStorage?.getItem(PIXELOLOGY_WS_URL_STORAGE_KEY)?.trim()
      : undefined) ||
    buildLoopbackAppWsUrl("pixelogy");

  assertLoopbackOsiUrl(candidate, {
    allowedProtocols: ["ws:", "wss:"],
    requirePort: true,
  });
  return candidate;
}

/**
 * Resolves the shared HMAC-SHA256 secret for `osi-live-v2` envelopes.
 * Prefers explicit secret, then session-configured `localStorage` secret,
 * then an optional desktop bridge token if >= 16 bytes.
 */
export function resolveOsiHmacSecret(
  explicitSecret?: string,
  bridgeToken?: string | null,
): string | null {
  const candidates = [
    explicitSecret,
    typeof window !== "undefined"
      ? window.localStorage?.getItem(OSI_LIVE_V2_SECRET_STORAGE_KEY)
      : null,
    bridgeToken,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && new TextEncoder().encode(c).byteLength >= 16) {
      return c;
    }
  }
  return null;
}

export interface SendOsiLiveEnvelopeOptions {
  targetWsUrl?: string;
  timeoutMs?: number;
  webSocketFactory?: (url: string) => WebSocket;
}

export interface SendOsiLiveEnvelopeResult<
  TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2,
> {
  delivered: boolean;
  targetWsUrl: string;
  envelope: OsiSignedEnvelopeV2<TPayload>;
  ack?: OsiLiveAckV2;
  error?: string;
}

/**
 * Sends a signed `osi-live-v2` envelope over a strictly loopback WebSocket endpoint
 * (default `ws://127.0.0.1:47851` for Pixelogy) with a bounded timeout.
 * Rejects any non-loopback target URL immediately with `OsiLiveError("OSI_NON_LOOPBACK_HOST")`.
 */
export async function sendOsiLiveEnvelopeOverWs<
  TPayload extends OsiLivePayloadV2 = OsiLivePayloadV2,
>(
  envelope: OsiSignedEnvelopeV2<TPayload>,
  options?: SendOsiLiveEnvelopeOptions,
): Promise<SendOsiLiveEnvelopeResult<TPayload>> {
  const targetWsUrl = resolvePixelogyWsUrl(
    options?.targetWsUrl ?? buildLoopbackAppWsUrl(envelope.targetApp),
  );
  const timeoutMs = options?.timeoutMs ?? 2000;

  const WsCtor = options?.webSocketFactory
    ? null
    : typeof WebSocket !== "undefined"
      ? WebSocket
      : null;

  if (!options?.webSocketFactory && !WsCtor) {
    return {
      delivered: false,
      targetWsUrl,
      envelope,
      error: "WebSocket transport is unavailable in this runtime.",
    };
  }

  return new Promise<SendOsiLiveEnvelopeResult<TPayload>>((resolve) => {
    let settled = false;
    let opened = false;
    let ws: WebSocket | null = null;

    const finish = (result: SendOsiLiveEnvelopeResult<TPayload>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ws) {
        try {
          if (ws.readyState === 0 || ws.readyState === 1) {
            ws.close();
          }
        } catch {
          // ignore close errors
        }
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      if (opened) {
        // Frame was sent over an open loopback socket; peer simply didn't return an optional ack in time.
        finish({ delivered: true, targetWsUrl, envelope });
      } else {
        finish({
          delivered: false,
          targetWsUrl,
          envelope,
          error: `Timed out connecting to loopback OSI peer at ${targetWsUrl}.`,
        });
      }
    }, timeoutMs);

    try {
      ws = options?.webSocketFactory
        ? options.webSocketFactory(targetWsUrl)
        : new WsCtor!(targetWsUrl);

      ws.onopen = () => {
        opened = true;
        try {
          ws?.send(JSON.stringify(envelope));
          // Give peer a brief window to return an `osi.ack.v2` before closing cleanly
          setTimeout(() => {
            if (!settled) {
              finish({ delivered: true, targetWsUrl, envelope });
            }
          }, Math.min(350, timeoutMs));
        } catch (err) {
          finish({
            delivered: false,
            targetWsUrl,
            envelope,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(String(ev.data)) as unknown;
          if (isOsiLiveAckV2(parsed)) {
            if (parsed.envelopeId && parsed.envelopeId !== envelope.envelopeId) {
              return;
            }
            finish({
              delivered: parsed.ok,
              targetWsUrl,
              envelope,
              ack: parsed,
              ...(parsed.ok ? {} : { error: parsed.error ?? parsed.code ?? "Peer rejected osi-live-v2 frame." }),
            });
          }
        } catch {
          // ignore unrelated frames
        }
      };

      ws.onerror = () => {
        finish({
          delivered: false,
          targetWsUrl,
          envelope,
          error: `Could not reach OSI peer at ${targetWsUrl}.`,
        });
      };

      ws.onclose = () => {
        if (!settled) {
          finish({
            delivered: opened,
            targetWsUrl,
            envelope,
            ...(opened ? {} : { error: `Loopback connection to ${targetWsUrl} closed before open.` }),
          });
        }
      };
    } catch (err) {
      if (err instanceof OsiLiveError) {
        clearTimeout(timer);
        settled = true;
        throw err;
      }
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
 * Signs a `PStashExpectedDigestV2` payload and transmits it to Pixelogy (`ws://127.0.0.1:47851`).
 */
export async function sendExpectedDigestToPixelogy(
  digest: PStashExpectedDigestV2,
  secret: string | Uint8Array,
  options?: SendOsiLiveEnvelopeOptions & {
    envelopeId?: string;
    sentAtIso?: string;
    nonce?: string;
    seq?: number;
  },
): Promise<SendOsiLiveEnvelopeResult<PStashExpectedDigestV2>> {
  const envelope = await signOsiEnvelope(
    {
      sourceApp: "pstash",
      targetApp: "pixelogy",
      payload: digest,
      ...(options?.envelopeId !== undefined ? { envelopeId: options.envelopeId } : {}),
      ...(options?.sentAtIso !== undefined ? { sentAtIso: options.sentAtIso } : {}),
      ...(options?.nonce !== undefined ? { nonce: options.nonce } : {}),
      ...(options?.seq !== undefined ? { seq: options.seq } : {}),
    },
    secret,
  );
  return sendOsiLiveEnvelopeOverWs(envelope, {
    targetWsUrl: options?.targetWsUrl ?? DEFAULT_PIXELOLOGY_OSI_WS_URL,
    timeoutMs: options?.timeoutMs,
    webSocketFactory: options?.webSocketFactory,
  });
}

/**
 * Verifies an inbound `pixelogy.gel_verification.v2` envelope from Pixelogy,
 * enforcing `sourceApp === "pixelogy"`, `targetApp === "pstash"`, constant-time HMAC-SHA256,
 * replay-nonce guard, and optional loopback origin check.
 */
export async function verifyInboundPixelogyGelEnvelope(
  rawEnvelope: unknown,
  secret: string | Uint8Array,
  options?: Omit<VerifyOsiEnvelopeOptions, "expectedSourceApp" | "expectedTargetApp">,
): Promise<VerifiedOsiEnvelopeResult<PixelogyGelVerificationV2>> {
  const verified = await verifyOsiEnvelope<PixelogyGelVerificationV2>(
    rawEnvelope,
    secret,
    {
      ...options,
      expectedSourceApp: "pixelogy",
      expectedTargetApp: "pstash",
    },
  );
  if (verified.envelope.payload.kind !== "pixelogy.gel_verification.v2") {
    throw new OsiLiveError(
      "OSI_INVALID_ENVELOPE",
      `Expected payload.kind "pixelogy.gel_verification.v2", received "${verified.envelope.payload.kind}".`,
    );
  }
  return verified;
}

/** Shared module-level replay guard for live WebView `osi-live-v2` listeners. */
export const sharedOsiReplayGuard = new OsiReplayGuard();
