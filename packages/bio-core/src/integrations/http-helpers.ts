/**
 * Shared resilient HTTP helpers for Notion, Google Workspace, and AI integrations.
 */

import { base64ToBytes, bytesToBase64, decodeUtf8 } from "../parsers/utils";
import type { HttpTransport, HttpTransportRequest, HttpTransportResponse } from "./notion";

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return v;
    }
  }
  return undefined;
}

export function parseRetryAfterMs(
  headers: Record<string, string> | undefined,
  maxDelayMs = 30_000,
): number | undefined {
  const raw = getHeaderCaseInsensitive(headers, "retry-after");
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(maxDelayMs, Math.round(secs * 1000));
    }
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isFinite(parsedMs)) {
    const delta = parsedMs - Date.now();
    return Math.min(maxDelayMs, Math.max(0, delta));
  }

  return undefined;
}

function stripHtmlForError(raw: string): string {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const cleaned = raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim();
  if (title && cleaned && !cleaned.startsWith(title)) {
    return `${title} — ${cleaned}`.slice(0, 280);
  }
  return (title || cleaned || "HTML error page").slice(0, 280);
}

function looksLikeHtml(text: string): boolean {
  const trimmed = text.trimStart().slice(0, 256).toLowerCase();
  return (
    trimmed.startsWith("<!doctype html") ||
    trimmed.startsWith("<html") ||
    trimmed.startsWith("<?xml") ||
    trimmed.startsWith("<head") ||
    trimmed.startsWith("<body")
  );
}

/**
 * Scrub API keys, OAuth tokens, Authorization credentials, and sensitive query parameters
 * from upstream error bodies and log messages before surfacing them to UI/CLI/MCP callers.
 */
export function redactSecrets(text: string): string {
  if (!text) return text;
  return text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 [REDACTED]")
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/sk-(?:proj-|live-|test-|svcacct-)[A-Za-z0-9_-]{10,}/g, "[REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[REDACTED]")
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, "[REDACTED]")
    .replace(/ntn_[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/secret_[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
    .replace(/ya29\.[A-Za-z0-9._-]{8,}/g, "[REDACTED]")
    .replace(/1\/\/[0-9A-Za-z_-]{16,}/g, "[REDACTED]")
    .replace(/(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})/g, "[REDACTED]")
    .replace(
      /([?&](?:key|api_key|apikey|token|access_token|refresh_token|client_secret)=)[^&\s"'<>]+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /("(?:access_token|refresh_token|client_secret|api_key|apiKey)"\s*:\s*")[^"]+(")/g,
      "$1[REDACTED]$2",
    )
    .replace(/\b(client_secret=)[^&\s"'<>]+/gi, "$1[REDACTED]");
}

export function formatHttpApiError(prefix: string, res: HttpTransportResponse): string {
  const trimmed = redactSecrets((res.text ?? "").trim());
  if (!trimmed) {
    return `${prefix} (HTTP ${res.status}: empty response body)`;
  }
  if (looksLikeHtml(trimmed)) {
    return `${prefix} (HTTP ${res.status}: non-JSON HTML response: ${stripHtmlForError(trimmed)})`;
  }
  return `${prefix} (${res.status}): ${trimmed.slice(0, 300)}`;
}

export function parseJsonResponse<T>(providerLabel: string, res: HttpTransportResponse): T {
  const trimmed = (res.text ?? "").trim();
  if (res.status === 204 || trimmed.length === 0) {
    return {} as T;
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const safeTrimmed = redactSecrets(trimmed);
    const detail = looksLikeHtml(safeTrimmed)
      ? `non-JSON HTML response (${stripHtmlForError(safeTrimmed)})`
      : `invalid JSON (${safeTrimmed.slice(0, 180)})`;
    throw new Error(`${providerLabel} HTTP ${res.status}: ${detail}`);
  }
}

export function createDefaultFetchTransport(): HttpTransport {
  return async (req) => {
    const rawBody =
      req.bodyBase64 !== undefined
        ? new Uint8Array(base64ToBytes(req.bodyBase64))
        : req.body;
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: rawBody,
    });
    const headers: Record<string, string> = {};
    res.headers?.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    let text = "";
    let bytesBase64: string | undefined;
    if (typeof res.arrayBuffer === "function") {
      const buf = new Uint8Array(await res.arrayBuffer());
      bytesBase64 = bytesToBase64(buf);
      text = decodeUtf8(buf);
    } else {
      text = await res.text();
    }

    return {
      status: res.status,
      ok: res.ok,
      text,
      headers,
      bytesBase64,
    };
  };
}

export interface RetryHttpOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onUnauthorized?: () => Promise<Record<string, string> | null | undefined>;
}

export async function executeHttpWithRetry(
  transport: HttpTransport,
  req: HttpTransportRequest,
  options: RetryHttpOptions = {},
): Promise<HttpTransportResponse> {
  const maxRetries = Math.max(0, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 200);
  const maxDelayMs = Math.max(0, options.maxDelayMs ?? 30_000);

  let currentHeaders = { ...req.headers };
  let attemptedAuthRefresh = false;

  for (let attempt = 0; ; attempt++) {
    const res = await transport({
      ...req,
      headers: currentHeaders,
    });

    if (res.status === 401 && !attemptedAuthRefresh && options.onUnauthorized) {
      attemptedAuthRefresh = true;
      const updatedHeaders = await options.onUnauthorized();
      if (updatedHeaders) {
        currentHeaders = { ...currentHeaders, ...updatedHeaders };
        continue;
      }
    }

    if (!RETRYABLE_STATUSES.has(res.status) || attempt >= maxRetries) {
      return res;
    }

    const retryAfter = parseRetryAfterMs(res.headers, maxDelayMs);
    const expDelay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
    const waitMs = retryAfter !== undefined ? retryAfter : expDelay;
    await sleep(waitMs);
  }
}
