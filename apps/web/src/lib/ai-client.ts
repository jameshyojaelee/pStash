/**
 * AI-Native Copilot & Integration Transport Client (`apps/web`).
 *
 * - Provides a CORS-free `HttpTransport` via Tauri Rust's allowlisted `api_proxy_request`
 *   command when running in Desktop (`pStash.app`), falling back to browser `fetch`.
 * - Runs either:
 *   1. Instant Offline Local Bio-Engine (`local_deterministic`, zero API key)
 *   2. Real BYOK Cloud LLMs (Anthropic Claude, OpenAI, Google Gemini) or local Ollama
 *      with automatic Bio-Compiler verification & self-repair loop!
 */

import {
  type BioProposal,
  type Construct,
  type HttpTransport,
  type HttpTransportRequest,
  type HttpTransportResponse,
  type Primer,
  type UiContextSnapshot,
  type VerificationReport,
  GoogleWorkspaceClient,
  base64ToBytes,
  bytesToBase64,
  composeCloningPlan,
  decodeUtf8,
  diagnoseConstruct,
  executeSelectionIntent,
  refreshGoogleAccessToken,
  sliceCircular,
  translateDna,
} from "@pstash/bio-core";
import { requireOnline, workbenchFetch } from "./offline";
// Not from "../components/common": its index loads the workbench store, which needs this file first.
import { getTauriInvoke } from "../components/common/platform";

export type AiProviderMode =
  | "local_deterministic"
  | "anthropic"
  | "openai"
  | "gemini"
  | "ollama";

export interface AiProviderConfig {
  mode: AiProviderMode;
  model: string;
  endpoint?: string;
  apiKey: string;
  persistApiKeyLocally?: boolean;
}

export interface NotionIntegrationConfig {
  token: string;
  defaultParentId: string;
  defaultParentType: "page" | "database";
  defaultParentTitle?: string;
  workspaceName?: string;
}

export interface GoogleIntegrationConfig {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  defaultDriveFolderId: string;
  defaultSpreadsheetId: string;
  localDriveFolderPath: string;
  userEmail?: string;
}

const GOOGLE_OAUTH_SESSION_KEY = "pstash.google.oauth.session.v1";

export interface GoogleOAuthSessionSecrets {
  refreshToken?: string;
  expiresAt?: number;
  clientId?: string;
  clientSecret?: string;
}

/** Persist ephemeral Google OAuth session secrets in sessionStorage only (never localStorage). */
export function saveGoogleOAuthSession(secrets: GoogleOAuthSessionSecrets): void {
  try {
    if (typeof window === "undefined") return;
    const prev = loadGoogleOAuthSession();
    const merged: GoogleOAuthSessionSecrets = {
      ...(prev.refreshToken ? { refreshToken: prev.refreshToken } : {}),
      ...(prev.expiresAt !== undefined ? { expiresAt: prev.expiresAt } : {}),
      ...(prev.clientId ? { clientId: prev.clientId } : {}),
      ...(prev.clientSecret ? { clientSecret: prev.clientSecret } : {}),
      ...(secrets.refreshToken !== undefined ? { refreshToken: secrets.refreshToken } : {}),
      ...(secrets.expiresAt !== undefined ? { expiresAt: secrets.expiresAt } : {}),
      ...(secrets.clientId !== undefined ? { clientId: secrets.clientId } : {}),
      ...(secrets.clientSecret !== undefined ? { clientSecret: secrets.clientSecret } : {}),
    };
    if (!merged.refreshToken) delete merged.refreshToken;
    if (!merged.clientId) delete merged.clientId;
    if (!merged.clientSecret) delete merged.clientSecret;
    window.sessionStorage.setItem(GOOGLE_OAUTH_SESSION_KEY, JSON.stringify(merged));
  } catch {
    // ignore storage quota/privacy-mode errors
  }
}

/** Load ephemeral Google OAuth session secrets from sessionStorage. */
export function loadGoogleOAuthSession(): GoogleOAuthSessionSecrets {
  try {
    if (typeof window === "undefined") return {};
    const raw = window.sessionStorage.getItem(GOOGLE_OAUTH_SESSION_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<GoogleOAuthSessionSecrets>;
    return {
      ...(typeof parsed.refreshToken === "string" && parsed.refreshToken
        ? { refreshToken: parsed.refreshToken }
        : {}),
      ...(typeof parsed.expiresAt === "number" ? { expiresAt: parsed.expiresAt } : {}),
      ...(typeof parsed.clientId === "string" && parsed.clientId
        ? { clientId: parsed.clientId }
        : {}),
      ...(typeof parsed.clientSecret === "string" && parsed.clientSecret
        ? { clientSecret: parsed.clientSecret }
        : {}),
    };
  } catch {
    return {};
  }
}

export function clearGoogleOAuthSession(): void {
  try {
    if (typeof window !== "undefined") {
      window.sessionStorage.removeItem(GOOGLE_OAUTH_SESSION_KEY);
    }
  } catch {
    // ignore
  }
}

export interface AiChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  timestamp: string;
  providerLabel?: string;
  proposalId?: string;
  focusRange?: { start: number; end: number };
  primers?: Array<{ name: string; sequence: string; tm?: number }>;
  guides?: Array<{ spacer: string; pam: string; position: number; score: number }>;
  badges?: string[];
}

export const DEFAULT_AI_PROVIDER_CONFIG: AiProviderConfig = {
  mode: "local_deterministic",
  model: "pStash Bio-Engine (Offline Deterministic)",
  endpoint: "http://127.0.0.1:11434",
  apiKey: "",
  persistApiKeyLocally: false,
};

export const AI_PROVIDER_DEFAULTS: Record<AiProviderMode, { label: string; defaultModel: string; placeholder: string }> = {
  local_deterministic: {
    label: "Local Bio-Engine (Instant · Offline)",
    defaultModel: "pStash Bio-Engine",
    placeholder: "No API key needed",
  },
  anthropic: {
    label: "Anthropic Claude (BYOK)",
    defaultModel: "claude-sonnet-4-20250514",
    placeholder: "sk-ant-...",
  },
  openai: {
    label: "OpenAI (BYOK)",
    defaultModel: "gpt-4o",
    placeholder: "sk-...",
  },
  gemini: {
    label: "Google Gemini (BYOK)",
    defaultModel: "gemini-2.5-flash",
    placeholder: "AIza...",
  },
  ollama: {
    label: "Local Ollama (Private)",
    defaultModel: "llama3.1:8b",
    placeholder: "Optional (http://127.0.0.1:11434)",
  },
};

/**
 * Create a CORS-free HttpTransport using Tauri's allowlisted Rust `api_proxy_request`
 * command on Desktop, or browser `fetch` in web mode.
 */
export function createIntegrationTransport(): HttpTransport {
  return async (req) => {
    requireOnline();
    const invoke = getTauriInvoke();
    if (invoke) {
      const res = await invoke<HttpTransportResponse>(
        "api_proxy_request",
        {
          req: {
            url: req.url,
            method: req.method,
            headers: req.headers,
            ...(req.body !== undefined ? { body: req.body } : {}),
            ...(req.bodyBase64 !== undefined ? { bodyBase64: req.bodyBase64 } : {}),
          },
        },
      );
      return res;
    }
    const rawBody =
      req.bodyBase64 !== undefined
        ? new Uint8Array(base64ToBytes(req.bodyBase64))
        : req.body;
    const resp = await workbenchFetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: rawBody,
    });
    const headers: Record<string, string> = {};
    resp.headers?.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    let text = "";
    let bytesBase64: string | undefined;
    if (typeof resp.arrayBuffer === "function") {
      const buf = new Uint8Array(await resp.arrayBuffer());
      bytesBase64 = bytesToBase64(buf);
      text = decodeUtf8(buf);
    } else {
      text = await resp.text();
    }
    return {
      status: resp.status,
      ok: resp.ok,
      text,
      headers,
      bytesBase64,
    };
  };
}

/**
 * Create a GoogleWorkspaceClient wired with automatic 401 token refresh via sessionStorage PKCE secrets.
 */
export function createGoogleWorkspaceClient(
  accessToken: string,
  options: {
    clientId?: string;
    clientSecret?: string;
    onTokenRefreshed?: (token: string, expiresAt?: number, newRefreshToken?: string) => void;
  } = {},
): GoogleWorkspaceClient {
  const transport = createIntegrationTransport();
  return new GoogleWorkspaceClient(accessToken, transport, {
    onUnauthorizedRefresh: async () => {
      const session = loadGoogleOAuthSession();
      const refreshToken = session.refreshToken;
      const clientId = options.clientId?.trim() || session.clientId;
      const clientSecret = options.clientSecret?.trim() || session.clientSecret;
      if (!refreshToken || !clientId) {
        return null;
      }
      const refreshed = await refreshGoogleAccessToken({
        clientId,
        refreshToken,
        ...(clientSecret ? { clientSecret } : {}),
        transport,
      });
      saveGoogleOAuthSession({
        expiresAt: refreshed.expiresAt,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
      });
      options.onTokenRefreshed?.(refreshed.accessToken, refreshed.expiresAt, refreshed.refreshToken);
      return refreshed.accessToken;
    },
  });
}

function parseRetryAfterMs(headers?: Record<string, string>): number | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "retry-after") {
      const trimmed = v.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        return Math.min(30_000, Math.round(Number(trimmed) * 1000));
      }
      const dateMs = Date.parse(trimmed);
      if (Number.isFinite(dateMs)) {
        return Math.min(30_000, Math.max(0, dateMs - Date.now()));
      }
    }
  }
  return undefined;
}

function formatLlmError(provider: string, res: HttpTransportResponse): string {
  const trimmed = (res.text ?? "").trim();
  if (!trimmed) {
    return `${provider} HTTP ${res.status}: empty response body`;
  }
  if (/^\s*(<!doctype|<html|<head|<body)/i.test(trimmed)) {
    const clean = trimmed.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 220);
    return `${provider} HTTP ${res.status}: non-JSON HTML error (${clean})`;
  }
  return `${provider} ${res.status}: ${trimmed.slice(0, 240)}`;
}

function parseLlmJson<T>(provider: string, res: HttpTransportResponse): T {
  const trimmed = (res.text ?? "").trim();
  if (res.status === 204 || !trimmed) {
    return {} as T;
  }
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    throw new Error(`${provider} returned non-JSON response (HTTP ${res.status}): ${trimmed.slice(0, 200)}`);
  }
}

async function transportWithRetry(
  transport: HttpTransport,
  req: HttpTransportRequest,
  maxRetries = 2,
): Promise<HttpTransportResponse> {
  const retryStatuses = new Set([429, 502, 503, 504]);
  for (let attempt = 0; ; attempt++) {
    const res = await transport(req);
    if (!retryStatuses.has(res.status) || attempt >= maxRetries) {
      return res;
    }
    const waitMs = parseRetryAfterMs(res.headers) ?? 250 * Math.pow(2, attempt);
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

/**
 * Build a compact live UI context snapshot for MCP agents (`pstash://ui/active-context`)
 * and in-app Copilot grounding.
 */
export function buildUiContextSnapshot(params: {
  constructs: Construct[];
  activeConstructId: string | null;
  openTabIds: string[];
  selection: { start: number; end: number; wrapsOrigin?: boolean } | null;
  viewMode: "map" | "split" | "sequence" | "notebook";
  mapMode: "circular" | "linear";
  rightInspectorTab: string;
  verificationReports: Record<string, VerificationReport>;
  pendingProposalCount: number;
}): UiContextSnapshot {
  const active = params.constructs.find((c) => c.id === params.activeConstructId) ?? null;
  let selectionPayload: UiContextSnapshot["selection"] = null;
  let diagnosticsSummary: UiContextSnapshot["diagnosticsSummary"];

  if (active) {
    const diag = diagnoseConstruct(active, {
      verificationReport: params.verificationReports[active.id] ?? null,
      vaultConstructs: params.constructs,
    });
    diagnosticsSummary = {
      errors: diag.errors,
      warnings: diag.warnings,
      infos: diag.infos,
    };

    if (params.selection) {
      const { start, end, wrapsOrigin } = params.selection;
      const seq = wrapsOrigin
        ? sliceCircular(active.sequence, start, end)
        : active.sequence.slice(start, end);
      const overlappingFeatures = active.features
        .filter((f) =>
          f.segments.some((s) => s.start < end && start < s.end),
        )
        .map((f) => `${f.name} (${f.type})`)
        .slice(0, 8);
      selectionPayload = {
        start,
        end,
        wrapsOrigin,
        lengthBp: seq.length,
        sequencePreview: seq.length > 180 ? `${seq.slice(0, 180)}…` : seq,
        translatedAaPreview:
          active.moleculeType !== "protein" && seq.length >= 9
            ? translateDna(seq.slice(0, Math.min(seq.length, 180)))
            : undefined,
        overlappingFeatures,
      };
    }
  }

  return {
    capturedAt: new Date().toISOString(),
    activeConstructId: active?.id ?? null,
    activeConstructName: active?.name ?? null,
    activeConstructLength: active?.sequence.length ?? 0,
    topology: active?.topology ?? null,
    moleculeType: active
      ? active.moleculeType === "protein"
        ? "protein"
        : active.moleculeType === "RNA"
          ? "rna"
          : "dna"
      : null,
    viewMode: params.viewMode,
    mapMode: params.mapMode,
    rightInspectorTab: params.rightInspectorTab,
    openTabIds: params.openTabIds,
    selection: selectionPayload,
    diagnosticsSummary,
    pendingProposalCount: params.pendingProposalCount,
  };
}

export interface CopilotTurnInput {
  prompt: string;
  config: AiProviderConfig;
  activeConstruct: Construct | null;
  vaultConstructs: Construct[];
  selection: { start: number; end: number; wrapsOrigin?: boolean } | null;
  oligos: Primer[];
  verificationReport?: VerificationReport | null;
}

export interface CopilotTurnOutput {
  content: string;
  providerLabel: string;
  proposal?: BioProposal;
  focusRange?: { start: number; end: number };
  primers?: Array<{ name: string; sequence: string; tm?: number }>;
  guides?: Array<{ spacer: string; pam: string; position: number; score: number }>;
  badges?: string[];
}

async function callExternalLlm(
  config: AiProviderConfig,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const transport = createIntegrationTransport();

  if (config.mode === "anthropic") {
    if (!config.apiKey.trim()) throw new Error("Add your Anthropic API key in Settings → AI & Integrations.");
    const res = await transportWithRetry(transport, {
      url: "https://api.anthropic.com/v1/messages",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": config.apiKey.trim(),
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.model || "claude-sonnet-4-20250514",
        max_tokens: 1400,
        system: systemPrompt,
        messages: [{ role: "user", content: userPrompt }],
      }),
    });
    if (!res.ok) throw new Error(formatLlmError("Anthropic API", res));
    const data = parseLlmJson<{ content?: Array<{ text?: string }> }>("Anthropic API", res);
    return (data.content ?? []).map((c) => c.text ?? "").join("\n").trim();
  }

  if (config.mode === "openai") {
    if (!config.apiKey.trim()) throw new Error("Add your OpenAI API key in Settings → AI & Integrations.");
    const res = await transportWithRetry(transport, {
      url: "https://api.openai.com/v1/chat/completions",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: config.model || "gpt-4o",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(formatLlmError("OpenAI API", res));
    const data = parseLlmJson<{
      choices?: Array<{ message?: { content?: string } }>;
    }>("OpenAI API", res);
    return data.choices?.[0]?.message?.content?.trim() ?? "";
  }

  if (config.mode === "gemini") {
    if (!config.apiKey.trim()) throw new Error("Add your Gemini API key in Settings → AI & Integrations.");
    const model = encodeURIComponent(config.model || "gemini-2.5-flash");
    const res = await transportWithRetry(transport, {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": config.apiKey.trim(),
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      }),
    });
    if (!res.ok) throw new Error(formatLlmError("Gemini API", res));
    const data = parseLlmJson<{
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    }>("Gemini API", res);
    return (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("\n").trim();
  }

  // Ollama local loopback
  const base = (config.endpoint || "http://127.0.0.1:11434").replace(/\/+$/, "");
  const res = await transportWithRetry(transport, {
    url: `${base}/api/chat`,
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.model || "llama3.1:8b",
      stream: false,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });
  if (!res.ok) throw new Error(formatLlmError("Ollama", res));
  const data = parseLlmJson<{ message?: { content?: string } }>("Ollama", res);
  return data.message?.content?.trim() ?? "";
}

/**
 * Execute a full AI Copilot turn:
 * 1. First checks deterministic bio-actions (cloning plan, domestication, mutagenesis,
 *    codon opt, tag insert, primers, CRISPR, diagnostics) so verified molecular operations
 *    NEVER hallucinate coordinates or sequences.
 * 2. If configured with a BYOK Cloud or Ollama model and the prompt is open-ended or
 *    exploratory, grounds the LLM in the exact active construct, selection, features,
 *    and Bio-Diagnostics report.
 */
export async function runCopilotTurn(input: CopilotTurnInput): Promise<CopilotTurnOutput> {
  const { prompt, config, activeConstruct, vaultConstructs, selection, oligos, verificationReport } =
    input;
  const lower = prompt.trim().toLowerCase();

  // 1. Diagnostics request
  if (
    activeConstruct &&
    /\b(diagnos|lint|check|audit|issues|problems|frameshift|health)\b/.test(lower) &&
    !/\bclone\b/.test(lower)
  ) {
    const report = diagnoseConstruct(activeConstruct, {
      verificationReport,
      vaultConstructs,
    });
    if (report.total === 0) {
      return {
        content: `**${activeConstruct.name}** passed all deterministic Bio-Compiler checks (0 errors, 0 warnings across ${activeConstruct.sequence.length.toLocaleString()} bp and ${activeConstruct.features.length} features).`,
        providerLabel: "Bio-Compiler Linter",
        badges: ["0 Errors", "0 Warnings", "Clean"],
      };
    }
    const bullets = report.diagnostics
      .slice(0, 8)
      .map(
        (d) =>
          `- **[${d.severity.toUpperCase()}] ${d.title}:** ${d.message}`,
      )
      .join("\n");
    return {
      content: `Found **${report.total} biological diagnostic(s)** on **${activeConstruct.name}** (${report.errors} errors, ${report.warnings} warnings):\n\n${bullets}`,
      providerLabel: "Bio-Compiler Linter",
      focusRange: report.diagnostics[0]?.range,
      badges: [`${report.errors} Errors`, `${report.warnings} Warnings`],
    };
  }

  // 2. Multi-step Cloning Composer intent ("clone ... into ...")
  if (/\b(clone|assemble|ligate|subclone|golden\s*gate|gibson|topo)\b/.test(lower) && vaultConstructs.length > 0) {
    const composed = composeCloningPlan({
      prompt,
      vaultConstructs,
      activeConstructId: activeConstruct?.id,
      freezerOligos: oligos,
    });
    if (composed.ok && composed.proposal) {
      return {
        content: `${composed.summary}\n\nOpen the **Bio-Diff Review** panel to inspect the DAG steps, primer orders, diagnostic gel bands, and accept into your vault.`,
        providerLabel: "Cloning Composer · Bio-Compiler",
        proposal: composed.proposal,
        badges: composed.proposal.verification.summaryBadges,
      };
    }
  }

  // 3. Deterministic inline selection / construct action
  if (activeConstruct) {
    const inline = executeSelectionIntent(prompt, activeConstruct, selection, oligos);
    if (inline.kind === "proposal" && inline.proposal) {
      return {
        content: `${inline.summary}\n\nReview the Bio-Diff before applying to **${activeConstruct.name}**.`,
        providerLabel: "pStash Bio-Compiler",
        proposal: inline.proposal,
        badges: inline.proposal.verification.summaryBadges,
      };
    }
    if (inline.kind === "analysis") {
      return {
        content: `**${inline.title}**\n\n${inline.summary}`,
        providerLabel: "pStash Bio-Engine",
        primers: inline.primers?.map((p) => ({ name: p.name, sequence: p.sequence, tm: p.tm })),
        guides: inline.guides,
        focusRange: inline.focusRange,
        badges: [inline.primers ? `${inline.primers.length} Primers` : `${inline.guides?.length ?? 0} Guides`],
      };
    }
  }

  // 4. Open-ended reasoning via BYOK Cloud or Local Ollama (when configured)
  if (config.mode !== "local_deterministic") {
    const diag = activeConstruct
      ? diagnoseConstruct(activeConstruct, { verificationReport, vaultConstructs })
      : null;
    const contextBlock = activeConstruct
      ? [
          `Active Construct: ${activeConstruct.name} (${activeConstruct.sequence.length} bp, ${activeConstruct.topology}, ${activeConstruct.moleculeType})`,
          `Features (${activeConstruct.features.length}): ${activeConstruct.features
            .slice(0, 15)
            .map((f) => `${f.name}[${f.type} ${f.segments[0]?.start ?? 0}..${f.segments[0]?.end ?? 0}]`)
            .join(", ")}`,
          selection
            ? `Current Selection: bp ${selection.start + 1}..${selection.end} (${Math.max(0, selection.end - selection.start)} bp)`
            : "Current Selection: none",
          diag
            ? `Bio-Diagnostics: ${diag.errors} errors, ${diag.warnings} warnings (${diag.diagnostics
                .slice(0, 5)
                .map((d) => d.title)
                .join("; ")})`
            : "",
          `Vault Constructs (${vaultConstructs.length}): ${vaultConstructs.map((c) => c.name).join(", ")}`,
        ]
          .filter(Boolean)
          .join("\n")
      : "No active construct selected.";

    const systemPrompt =
      "You are the pStash AI Molecular Biology Copilot. Give concise, scientifically accurate plasmid engineering, cloning, sequencing, and wet-lab advice grounded strictly in the provided construct context. Never invent DNA coordinates outside the given construct length. If the user asks for an executable edit, suggest the exact pStash command (e.g., 'Domesticate BsaI', 'Codon optimize for human', 'Mutate Y66H', 'Clone <insert> into <backbone> via Golden Gate').";

    const reply = await callExternalLlm(
      config,
      systemPrompt,
      `Workbench Context:\n${contextBlock}\n\nScientist Request:\n${prompt}`,
    );
    return {
      content: reply || "No response returned by model.",
      providerLabel: AI_PROVIDER_DEFAULTS[config.mode].label,
      badges: [config.model],
    };
  }

  // 5. Helpful deterministic summary when offline and prompt is open-ended
  if (activeConstruct) {
    const diag = diagnoseConstruct(activeConstruct, { verificationReport, vaultConstructs });
    return {
      content:
        `Working on **${activeConstruct.name}** (${activeConstruct.sequence.length.toLocaleString()} bp ${activeConstruct.topology}, ${activeConstruct.features.length} features, ${diag.errors} errors / ${diag.warnings} warnings).\n\n` +
        `Try an instant verified action:\n` +
        `- *"Domesticate BsaI silently"*\n` +
        `- *"Codon optimize for human"*\n` +
        `- *"Mutate Y66H"*\n` +
        `- *"Insert 6xHis-TEV tag"*\n` +
        `- *"Design PCR primers"* or *"Design SpCas9 CRISPR guides"*\n` +
        `- *"Clone into ${activeConstruct.name} via Golden Gate"*\n\n` +
        `Or connect **Claude / OpenAI / Gemini / Ollama** in **Settings → AI & Integrations** for open-ended reasoning.`,
      providerLabel: "Local Bio-Engine",
      badges: ["Offline Ready"],
    };
  }

  return {
    content: "Open or import a construct first, then ask me to diagnose, domesticate, mutate, design primers/CRISPR guides, or compose a cloning kit.",
    providerLabel: "Local Bio-Engine",
  };
}
