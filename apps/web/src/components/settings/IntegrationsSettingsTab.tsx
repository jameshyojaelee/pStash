import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  BookOpen,
  CheckCircle2,
  Cloud,
  Eye,
  HardDrive,
  Key,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
} from "lucide-react";
import {
  NotionClient,
  type NotionDatabaseSyncResult,
  type NotionSyncDirection,
  type NotionTargetSummary,
} from "@pstash/bio-core";
import {
  AI_PROVIDER_DEFAULTS,
  AI_PROVIDER_MODELS,
  type AiModelOption,
  type AiProviderMode,
  createGoogleWorkspaceClient,
  createIntegrationTransport,
  getModelSafetyNotice,
  listProviderModels,
  loadGoogleOAuthSession,
  saveGoogleOAuthSession,
  validateModelName,
} from "../../lib/ai-client";
import { rasterizeConstructMapPng } from "../../lib/snapshot-png";
import { useStrictOffline } from "../../lib/offline";
import { useWorkbenchStore } from "../../store/workbench-store";
import { getTauriInvoke } from "../common";

interface LocalDriveFolder {
  account: string;
  label: string;
  path: string;
  kind: string;
}

export const IntegrationsSettingsTab: React.FC<{ isDark: boolean }> = ({ isDark }) => {
  const offline = useStrictOffline();
  const aiProviderConfig = useWorkbenchStore((s) => s.aiProviderConfig);
  const setAiProviderConfig = useWorkbenchStore((s) => s.setAiProviderConfig);
  const notionConfig = useWorkbenchStore((s) => s.notionConfig);
  const setNotionConfig = useWorkbenchStore((s) => s.setNotionConfig);
  const googleConfig = useWorkbenchStore((s) => s.googleConfig);
  const setGoogleConfig = useWorkbenchStore((s) => s.setGoogleConfig);
  const constructs = useWorkbenchStore((s) => s.constructs);
  const verificationReports = useWorkbenchStore((s) => s.verificationReports);
  const addConstruct = useWorkbenchStore((s) => s.addConstruct);
  const addToast = useWorkbenchStore((s) => s.addToast);

  const [testingNotion, setTestingNotion] = useState(false);
  const [notionTargets, setNotionTargets] = useState<NotionTargetSummary[]>([]);
  const [fetchedModelsByMode, setFetchedModelsByMode] = useState<
    Partial<Record<AiProviderMode, AiModelOption[]>>
  >({});
  const [fetchingModels, setFetchingModels] = useState(false);
  const [customModelMode, setCustomModelMode] = useState(false);
  const [uploadMapPngOnSync, setUploadMapPngOnSync] = useState(true);
  const [syncDirection, setSyncDirection] = useState<NotionSyncDirection>("both");
  const [notionSyncBusy, setNotionSyncBusy] = useState<"preview" | "sync" | null>(null);
  const [dbSyncResult, setDbSyncResult] = useState<NotionDatabaseSyncResult | null>(null);
  const [testingGoogle, setTestingGoogle] = useState(false);
  const [oauthBusy, setOauthBusy] = useState<"google" | null>(null);
  const [googleClientId, setGoogleClientId] = useState(() => loadGoogleOAuthSession().clientId ?? "");
  const [googleClientSecret, setGoogleClientSecret] = useState(
    () => loadGoogleOAuthSession().clientSecret ?? "",
  );
  const [localDrives, setLocalDrives] = useState<LocalDriveFolder[]>([]);

  const normalizeNotionUuid = (id: string) => id.trim().toLowerCase().replace(/-/g, "");
  const matchedNotionTarget = notionTargets.find(
    (t) => normalizeNotionUuid(t.id) === normalizeNotionUuid(notionConfig.defaultParentId),
  );
  const notionSelectValue = matchedNotionTarget
    ? matchedNotionTarget.id
    : notionConfig.defaultParentId.trim();

  const cardClass = isDark
    ? "p-4 rounded-xl border border-white/[0.08] bg-[#0B0D12] space-y-3"
    : "p-4 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3";
  const inputClass = isDark
    ? "w-full h-8 px-2.5 rounded-lg border border-white/[0.1] bg-[#131722] text-xs text-slate-100 placeholder:text-slate-500 outline-none focus:border-indigo-500"
    : "w-full h-8 px-2.5 rounded-lg border border-slate-300 bg-white text-xs text-slate-900 placeholder:text-slate-400 outline-none focus:border-indigo-500";
  const mutedText = isDark ? "text-slate-400" : "text-slate-600";

  const handleTestNotion = async () => {
    if (!notionConfig.token.trim()) {
      addToast({ kind: "info", title: "Paste a Notion Internal Integration token first" });
      return;
    }
    setTestingNotion(true);
    try {
      const client = new NotionClient(notionConfig.token, createIntegrationTransport());
      const conn = await client.testConnection();
      const targets = await client.searchTargets();
      setNotionTargets(targets);
      const currentNorm = normalizeNotionUuid(notionConfig.defaultParentId);
      const matched = currentNorm
        ? targets.find((t) => normalizeNotionUuid(t.id) === currentNorm)
        : undefined;
      const chosen = matched ?? (!notionConfig.defaultParentId.trim() ? targets[0] : undefined);
      setNotionConfig({
        workspaceName: conn.workspaceName ?? conn.botName,
        ...(chosen
          ? {
              defaultParentId: chosen.id,
              defaultParentType: chosen.object,
              defaultParentTitle: chosen.title,
            }
          : {}),
      });
      addToast({
        kind: "success",
        title: `Connected to Notion (${conn.workspaceName ?? conn.botName})`,
        description: `Found ${targets.length} shared page(s)/database(s)`,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Notion connection failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingNotion(false);
    }
  };

  const handleNotionDbSync = async (dryRun: boolean) => {
    if (!notionConfig.token.trim()) {
      addToast({ kind: "info", title: "Paste a Notion Internal Integration token first" });
      return;
    }
    if (!notionConfig.defaultParentId.trim()) {
      addToast({
        kind: "info",
        title: "Select or enter a Notion Database ID first",
        description: "Click 'Test & List Pages' or paste a target Notion Database ID.",
      });
      return;
    }
    setNotionSyncBusy(dryRun ? "preview" : "sync");
    try {
      const client = new NotionClient(notionConfig.token, createIntegrationTransport());
      const result = await client.syncConstructsWithNotionDatabase({
        databaseId: notionConfig.defaultParentId.trim(),
        constructs,
        verificationById: verificationReports,
        direction: syncDirection,
        dryRun,
        createMissingColumns: true,
        renderMapPng:
          !dryRun && uploadMapPngOnSync
            ? async (construct) => rasterizeConstructMapPng(construct, { theme: "light" })
            : undefined,
      });
      setDbSyncResult(result);
      if (!dryRun && result.pulledConstructs.length > 0) {
        for (const pulled of result.pulledConstructs) {
          addConstruct(pulled, false);
        }
      }
      addToast({
        kind: "success",
        title: dryRun
          ? `Dry Run Preview: ${result.databaseTitle ?? "Notion DB"}`
          : `Synced ${result.databaseTitle ?? "Notion DB"}`,
        description: `Created ${result.created} · Updated ${result.updated} · Pulled ${result.pulled}${result.conflicts > 0 ? ` · Conflicts ${result.conflicts}` : ""}`,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: dryRun ? "Notion sync preview failed" : "Notion database sync failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setNotionSyncBusy(null);
    }
  };

  const handleTestGoogle = async () => {
    const session = loadGoogleOAuthSession();
    if (!googleConfig.accessToken.trim() && !session.refreshToken) {
      addToast({ kind: "info", title: "Paste a Google OAuth Access Token first" });
      return;
    }
    setTestingGoogle(true);
    try {
      const client = createGoogleWorkspaceClient(googleConfig.accessToken, {
        clientId: googleClientId.trim() || session.clientId,
        clientSecret: googleClientSecret.trim() || undefined,
        onTokenRefreshed: (token, expiresAt) => {
          setGoogleConfig({
            accessToken: token,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          });
        },
      });
      const user = await client.testConnection();
      setGoogleConfig({ userEmail: user.emailAddress ?? user.displayName });
      addToast({
        kind: "success",
        title: `Connected to Google Workspace`,
        description: user.emailAddress ?? user.displayName,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Google Workspace connection failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingGoogle(false);
    }
  };

  const handleGoogleOAuthPkce = async () => {
    const invoke = getTauriInvoke();
    if (!invoke) {
      addToast({
        kind: "info",
        title: "Desktop OAuth PKCE",
        description: "One-click browser OAuth PKCE sign-in runs inside the native pStash desktop app.",
      });
      return;
    }
    if (!googleClientId.trim()) {
      addToast({
        kind: "info",
        title: "Enter your Google OAuth Client ID",
        description: "Paste your lab's Desktop OAuth Client ID (loopback redirect http://127.0.0.1) to launch browser sign-in.",
      });
      return;
    }
    setOauthBusy("google");
    try {
      const res = await invoke<{
        provider: string;
        accessToken: string;
        refreshToken?: string;
        expiresIn?: number;
        redirectUri: string;
      }>("oauth_pkce_login", {
        req: {
          provider: "google",
          clientId: googleClientId.trim(),
          ...(googleClientSecret.trim()
            ? { clientSecret: googleClientSecret.trim() }
            : {}),
        },
      });
      const expiresAt =
        typeof res.expiresIn === "number" ? Date.now() + res.expiresIn * 1000 : undefined;
      saveGoogleOAuthSession({
        ...(res.refreshToken ? { refreshToken: res.refreshToken } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        clientId: googleClientId.trim(),
        ...(googleClientSecret.trim() ? { clientSecret: googleClientSecret.trim() } : {}),
      });

      let userEmail: string | undefined;
      try {
        const client = createGoogleWorkspaceClient(res.accessToken, {
          clientId: googleClientId.trim(),
          clientSecret: googleClientSecret.trim() || undefined,
        });
        const user = await client.testConnection();
        userEmail = user.emailAddress ?? user.displayName;
      } catch {
        // Token still valid for drive.file even if userinfo lookup fails offline
      }

      setGoogleConfig({
        accessToken: res.accessToken,
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(userEmail ? { userEmail } : {}),
      });
      addToast({
        kind: "success",
        title: "Signed in with Google Workspace (PKCE)",
        ...(userEmail ? { description: userEmail } : {}),
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Google OAuth PKCE failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setOauthBusy(null);
    }
  };

  const handleDetectLocalDrive = async () => {
    const invoke = getTauriInvoke();
    if (!invoke) {
      addToast({
        kind: "info",
        title: "Desktop-only detection",
        description: "Open the native pStash macOS/Windows app to auto-detect Google Drive for Desktop.",
      });
      return;
    }
    try {
      const found = await invoke<LocalDriveFolder[]>("detect_google_drive_folders");
      setLocalDrives(found);
      if (found.length > 0 && !googleConfig.localDriveFolderPath) {
        setGoogleConfig({ localDriveFolderPath: found[0].path });
      }
      addToast({
        kind: found.length > 0 ? "success" : "info",
        title: found.length > 0 ? `Detected ${found.length} Google Drive mount(s)` : "No mounted Google Drive found",
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Drive scan failed",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const availableModelOptions = useMemo(() => {
    const presets = AI_PROVIDER_MODELS[aiProviderConfig.mode] ?? [];
    const fetched = fetchedModelsByMode[aiProviderConfig.mode] ?? [];
    const seen = new Set<string>();
    const combined: AiModelOption[] = [];
    for (const item of [...fetched, ...presets]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        combined.push(item);
      }
    }
    return combined;
  }, [aiProviderConfig.mode, fetchedModelsByMode]);

  const groupedModelOptions = useMemo(() => {
    const groups = new Map<string, AiModelOption[]>();
    for (const opt of availableModelOptions) {
      const g = opt.group ?? "Models";
      const list = groups.get(g) ?? [];
      list.push(opt);
      groups.set(g, list);
    }
    return [...groups.entries()];
  }, [availableModelOptions]);

  const isCurrentModelPreset = availableModelOptions.some((o) => o.id === aiProviderConfig.model);
  const showCustomModelInput =
    aiProviderConfig.mode !== "local_deterministic" && (customModelMode || !isCurrentModelPreset);
  const customModelValidation = showCustomModelInput
    ? validateModelName(aiProviderConfig.model)
    : null;
  const modelSafetyNotice = getModelSafetyNotice(aiProviderConfig.mode, aiProviderConfig.model);

  const handleFetchProviderModels = async () => {
    if (fetchingModels || aiProviderConfig.mode === "local_deterministic") return;
    setFetchingModels(true);
    try {
      const models = await listProviderModels(aiProviderConfig);
      if (models.length === 0) {
        addToast({
          kind: "info",
          title: "No additional models returned",
          description: "Using built-in presets; you can also enter any custom model ID.",
        });
      } else {
        setFetchedModelsByMode((prev) => ({ ...prev, [aiProviderConfig.mode]: models }));
        addToast({
          kind: "success",
          title: `Loaded ${models.length} model(s)`,
          description: `Available for ${AI_PROVIDER_DEFAULTS[aiProviderConfig.mode].label}`,
        });
      }
    } catch (err) {
      addToast({
        kind: "error",
        title: "Failed fetching provider models",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setFetchingModels(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* 1. In-App Bio-AI Provider */}
      <div className={cardClass}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-indigo-400" />
            <h3 className="text-xs font-semibold">In-App Bio-AI Copilot Provider</h3>
          </div>
          <span className={`text-[11px] ${mutedText}`}>
            All DNA edits stay Bio-Compiler verified
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div>
            <label className={`block text-[11px] mb-1 ${mutedText}`}>Provider Mode</label>
            <select
              value={aiProviderConfig.mode}
              onChange={(e) => {
                const mode = e.target.value as AiProviderMode;
                setCustomModelMode(false);
                setAiProviderConfig({
                  mode,
                  model: AI_PROVIDER_DEFAULTS[mode].defaultModel,
                });
              }}
              className={inputClass}
            >
              {(Object.keys(AI_PROVIDER_DEFAULTS) as AiProviderMode[]).map((m) => (
                <option key={m} value={m}>
                  {AI_PROVIDER_DEFAULTS[m].label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="flex items-center justify-between mb-1">
              <label className={`block text-[11px] ${mutedText}`}>Model</label>
              {aiProviderConfig.mode !== "local_deterministic" && aiProviderConfig.mode !== "claude_cli" && (
                <button
                  type="button"
                  onClick={() => void handleFetchProviderModels()}
                  disabled={
                    fetchingModels ||
                    (offline && aiProviderConfig.mode !== "ollama") ||
                    (aiProviderConfig.mode !== "ollama" && !aiProviderConfig.apiKey.trim())
                  }
                  title={
                    aiProviderConfig.mode === "ollama"
                      ? "Query installed models from local Ollama"
                      : "Fetch exact available model IDs from your API account"
                  }
                  className={`inline-flex items-center gap-1 text-[10px] font-medium cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                    isDark
                      ? "text-indigo-400 hover:text-indigo-300"
                      : "text-indigo-600 hover:text-indigo-700"
                  }`}
                >
                  {fetchingModels ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3 h-3" />
                  )}
                  Fetch Models
                </button>
              )}
            </div>
            {aiProviderConfig.mode === "local_deterministic" ? (
              <input
                type="text"
                value={aiProviderConfig.model}
                disabled
                className={inputClass}
              />
            ) : (
              <select
                aria-label="Model preset"
                value={showCustomModelInput ? "__custom__" : aiProviderConfig.model}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === "__custom__") {
                    setCustomModelMode(true);
                  } else {
                    setCustomModelMode(false);
                    setAiProviderConfig({ model: val });
                  }
                }}
                className={inputClass}
              >
                {groupedModelOptions.map(([groupLabel, options]) => (
                  <optgroup key={groupLabel} label={groupLabel}>
                    {options.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </optgroup>
                ))}
                <option value="__custom__">Custom model ID…</option>
              </select>
            )}
          </div>
        </div>

        {showCustomModelInput && (
          <div className="space-y-1">
            <label className={`block text-[11px] mb-1 ${mutedText}`}>
              Custom Model ID (supports pinned tags such as <code className="font-mono">[1m]</code>)
            </label>
            <input
              type="text"
              aria-label="Custom model ID"
              value={aiProviderConfig.model}
              onChange={(e) => setAiProviderConfig({ model: e.target.value })}
              placeholder={
                aiProviderConfig.mode === "anthropic"
                  ? "e.g. claude-sonnet-5-5 or claude-opus-5-5[1m]"
                  : AI_PROVIDER_DEFAULTS[aiProviderConfig.mode].defaultModel
              }
              className={`${inputClass} font-mono`}
            />
            {customModelValidation && !customModelValidation.ok && (
              <p role="alert" className="text-[11px] text-rose-400">
                {customModelValidation.error}
              </p>
            )}
          </div>
        )}

        {modelSafetyNotice && (
          <div
            role="status"
            className={`rounded-lg border p-2.5 text-[11px] space-y-2 ${
              isDark
                ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                : "border-amber-300 bg-amber-50 text-amber-900"
            }`}
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-400" />
              <div className="space-y-0.5">
                <div className="font-semibold">{modelSafetyNotice.title}</div>
                <p className="opacity-90 leading-relaxed">{modelSafetyNotice.message}</p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5 pl-5">
              <span className="text-[10px] opacity-80">Quick switch:</span>
              {modelSafetyNotice.suggestedModels.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    setCustomModelMode(false);
                    setAiProviderConfig({ model: s.id });
                  }}
                  className={`px-2 py-0.5 rounded border text-[10px] font-medium cursor-pointer transition-colors ${
                    isDark
                      ? "border-amber-400/40 bg-amber-500/15 hover:bg-amber-500/30 text-amber-100"
                      : "border-amber-400 bg-white hover:bg-amber-100 text-amber-900"
                  }`}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {aiProviderConfig.mode === "ollama" && (
          <div>
            <label className={`block text-[11px] mb-1 ${mutedText}`}>Local Ollama Endpoint</label>
            <input
              type="text"
              value={aiProviderConfig.endpoint ?? "http://127.0.0.1:11434"}
              onChange={(e) => setAiProviderConfig({ endpoint: e.target.value })}
              className={inputClass}
            />
          </div>
        )}

        {aiProviderConfig.mode === "claude_cli" && (
          <div
            className={`rounded-lg border px-2.5 py-2 text-[11px] ${
              isDark
                ? "border-indigo-500/30 bg-indigo-500/10 text-indigo-200"
                : "border-indigo-200 bg-indigo-50 text-indigo-900"
            }`}
          >
            Uses your locally signed-in <code className="font-mono">claude</code> CLI subscription ($0 API fees) with real-time token &amp; reasoning streaming in pStash Desktop.
          </div>
        )}

        {aiProviderConfig.mode !== "local_deterministic" &&
          aiProviderConfig.mode !== "ollama" &&
          aiProviderConfig.mode !== "claude_cli" && (
          <div className="space-y-2">
            <div>
              <label className={`block text-[11px] mb-1 ${mutedText}`}>
                API Key (stored in session memory by default)
              </label>
              <div className="relative">
                <Key className="w-3.5 h-3.5 absolute left-2.5 top-2.5 opacity-50" />
                <input
                  type="password"
                  value={aiProviderConfig.apiKey}
                  onChange={(e) => setAiProviderConfig({ apiKey: e.target.value })}
                  placeholder={AI_PROVIDER_DEFAULTS[aiProviderConfig.mode].placeholder}
                  className={`${inputClass} pl-8`}
                />
              </div>
            </div>
            <label className="inline-flex items-center gap-2 text-[11px] cursor-pointer">
              <input
                type="checkbox"
                checked={Boolean(aiProviderConfig.persistApiKeyLocally)}
                onChange={(e) =>
                  setAiProviderConfig({ persistApiKeyLocally: e.target.checked })
                }
              />
              <span className={mutedText}>Remember key across restarts on this machine</span>
            </label>
          </div>
        )}
      </div>

      {/* 2. Notion Lab Notebook Integration */}
      <div className={cardClass}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-indigo-400" />
            <h3 className="text-xs font-semibold">Notion Lab Notebook &amp; Plasmid Registry</h3>
          </div>
          {notionConfig.workspaceName && (
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400 font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {notionConfig.workspaceName}
            </span>
          )}
        </div>
        <p className={`text-[11px] leading-relaxed ${mutedText}`}>
          Create a Notion Internal Integration at{" "}
          <code className="font-mono">notion.so/my-integrations</code>, share your Lab Notebook page
          or Plasmid Database with it, and paste the secret below. (Without a token, pStash copies
          Notion-flavored Markdown automatically.)
        </p>

        <div className="flex gap-2">
          <input
            type="password"
            value={notionConfig.token}
            onChange={(e) => setNotionConfig({ token: e.target.value })}
            placeholder="ntn_... or secret_..."
            className={inputClass}
          />
          <button
            type="button"
            disabled={offline || testingNotion}
            onClick={() => void handleTestNotion()}
            className="h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium shrink-0 inline-flex items-center gap-1.5 cursor-pointer"
          >
            {testingNotion ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Search className="w-3.5 h-3.5" />
            )}
            Test &amp; List Pages
          </button>
        </div>

        {notionTargets.length > 0 && (
          <div>
            <label className={`block text-[11px] mb-1 ${mutedText}`}>
              Default Notion Destination Page / Database
            </label>
            <select
              value={notionSelectValue}
              onChange={(e) => {
                const picked = notionTargets.find((t) => t.id === e.target.value);
                if (picked) {
                  setNotionConfig({
                    defaultParentId: picked.id,
                    defaultParentType: picked.object,
                    defaultParentTitle: picked.title,
                  });
                } else {
                  setNotionConfig({ defaultParentId: e.target.value });
                }
              }}
              className={inputClass}
            >
              {!notionSelectValue && (
                <option value="">Select a Notion page or database…</option>
              )}
              {notionSelectValue && !matchedNotionTarget && (
                <option value={notionSelectValue}>
                  Custom / Saved ID ({notionSelectValue})
                </option>
              )}
              {notionTargets.map((t) => (
                <option key={t.id} value={t.id}>
                  [{t.object.toUpperCase()}] {t.title}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <div className="sm:col-span-2">
            <label className={`block text-[11px] mb-1 ${mutedText}`}>
              Default Parent Page or Database ID
            </label>
            <input
              type="text"
              value={notionConfig.defaultParentId}
              onChange={(e) => setNotionConfig({ defaultParentId: e.target.value })}
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              className={inputClass}
            />
          </div>
          <div>
            <label className={`block text-[11px] mb-1 ${mutedText}`}>Parent Type</label>
            <select
              value={notionConfig.defaultParentType}
              onChange={(e) =>
                setNotionConfig({
                  defaultParentType: e.target.value === "database" ? "database" : "page",
                })
              }
              className={inputClass}
            >
              <option value="page">Page (Lab Notebook)</option>
              <option value="database">Database (Plasmid Registry)</option>
            </select>
          </div>
        </div>

        {/* Two-Way Database Sync (Benchling-Style Registry Sync) */}
        <div
          className={`p-3 rounded-lg border space-y-2.5 ${
            isDark ? "border-indigo-500/25 bg-indigo-950/15" : "border-indigo-200 bg-indigo-50/50"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium inline-flex items-center gap-1.5">
              <ArrowLeftRight className="w-3.5 h-3.5 text-indigo-400" />
              Two-Way Database Sync (Benchling-Style Registry Sync)
            </span>
            <span className={`text-[11px] font-mono ${mutedText}`}>
              {constructs.length} construct(s)
            </span>
          </div>

          {notionConfig.defaultParentType !== "database" && (
            <p className="text-[11px] text-amber-400">
              Select a <code className="font-mono">[DATABASE]</code> target above or set Parent
              Type to Database for registry sync.
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 text-[11px] cursor-pointer">
              <input
                type="checkbox"
                checked={uploadMapPngOnSync}
                onChange={(e) => setUploadMapPngOnSync(e.target.checked)}
              />
              <span className={mutedText}>Upload Plasmid Map PNG on Sync</span>
            </label>

            <select
              aria-label="Notion database sync direction"
              value={syncDirection}
              onChange={(e) =>
                setSyncDirection(e.target.value as NotionSyncDirection)
              }
              className={`${inputClass} w-auto min-w-[150px]`}
            >
              <option value="both">Both (Push ↔ Pull)</option>
              <option value="push">Push Only (pStash → DB)</option>
              <option value="pull">Pull Only (DB → pStash)</option>
            </select>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={offline || notionSyncBusy !== null}
              onClick={() => void handleNotionDbSync(true)}
              className={`h-8 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 ${
                isDark
                  ? "border-white/[0.12] bg-[#131722] text-slate-200 hover:bg-white/[0.06]"
                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
              }`}
            >
              {notionSyncBusy === "preview" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Eye className="w-3.5 h-3.5" />
              )}
              Preview Diff (Dry Run)
            </button>

            <button
              type="button"
              disabled={offline || notionSyncBusy !== null}
              onClick={() => void handleNotionDbSync(false)}
              className="h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
            >
              {notionSyncBusy === "sync" ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RefreshCw className="w-3.5 h-3.5" />
              )}
              Sync Constructs ↔ Notion DB
            </button>
          </div>

          {dbSyncResult && (
            <div
              className={`p-2.5 rounded-md border text-[11px] space-y-1.5 ${
                isDark ? "border-white/[0.08] bg-[#0B0D12]" : "border-slate-200 bg-white"
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">
                  {dbSyncResult.dryRun ? "Dry Run Diff Preview" : "Sync Complete"}
                  {dbSyncResult.databaseTitle ? ` · ${dbSyncResult.databaseTitle}` : ""}
                </span>
                <div className="flex flex-wrap items-center gap-2 font-mono">
                  <span className="text-emerald-400">+{dbSyncResult.created} created</span>
                  <span className="text-sky-400">~{dbSyncResult.updated} updated</span>
                  <span className="text-violet-400">↓{dbSyncResult.pulled} pulled</span>
                  {dbSyncResult.conflicts > 0 && (
                    <span className="text-amber-400">!{dbSyncResult.conflicts} conflicts</span>
                  )}
                </div>
              </div>
              {dbSyncResult.ensuredColumns.length > 0 && (
                <p className={mutedText}>
                  {dbSyncResult.dryRun ? "Would add columns:" : "Ensured columns:"}{" "}
                  {dbSyncResult.ensuredColumns.join(", ")}
                </p>
              )}
              {dbSyncResult.items.some((it) => it.action !== "unchanged") && (
                <div className="flex flex-wrap gap-1.5 pt-0.5">
                  {dbSyncResult.items
                    .filter((it) => it.action !== "unchanged")
                    .slice(0, 6)
                    .map((it) => (
                      <span
                        key={`${it.action}-${it.constructId}-${it.name}`}
                        className={`px-1.5 py-0.5 rounded font-mono text-[10px] ${
                          isDark ? "bg-white/[0.06] text-slate-200" : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        [{it.action}] {it.name}
                      </span>
                    ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 3. Google Workspace (Drive, Docs, Sheets, Slides + Local Drive for Desktop) */}
      <div className={cardClass}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cloud className="w-4 h-4 text-sky-400" />
            <h3 className="text-xs font-semibold">
              Google Workspace (Drive · Docs · Sheets · Slides)
            </h3>
          </div>
          {googleConfig.userEmail && (
            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-400 font-medium">
              <CheckCircle2 className="w-3.5 h-3.5" />
              {googleConfig.userEmail}
            </span>
          )}
        </div>

        {/* Zero-OAuth Local Google Drive for Desktop */}
        <div
          className={`p-3 rounded-lg border space-y-2 ${
            isDark ? "border-emerald-500/25 bg-emerald-950/15" : "border-emerald-200 bg-emerald-50/60"
          }`}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium inline-flex items-center gap-1.5">
              <HardDrive className="w-3.5 h-3.5 text-emerald-400" />
              Zero-OAuth Local Google Drive for Desktop
            </span>
            <button
              type="button"
              onClick={() => void handleDetectLocalDrive()}
              className="h-7 px-2.5 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              Auto-Detect
            </button>
          </div>
          {localDrives.length > 0 && (
            <select
              value={googleConfig.localDriveFolderPath}
              onChange={(e) => setGoogleConfig({ localDriveFolderPath: e.target.value })}
              className={inputClass}
            >
              {localDrives.map((d) => (
                <option key={d.path} value={d.path}>
                  {d.label}
                </option>
              ))}
            </select>
          )}
          <input
            type="text"
            value={googleConfig.localDriveFolderPath}
            onChange={(e) => setGoogleConfig({ localDriveFolderPath: e.target.value })}
            placeholder="~/Library/CloudStorage/GoogleDrive-you@lab.org/My Drive"
            className={inputClass}
          />
        </div>

        {/* Cloud Google API OAuth Token */}
        <div className="space-y-2">
          <p className={`text-[11px] ${mutedText}`}>
            For direct cloud creation &amp; two-way pull of Google Docs, Sheets, Slides, and Shared
            Drive files, paste a Google OAuth2 Access Token (scopes:{" "}
            <code className="font-mono">drive.file</code>, <code className="font-mono">spreadsheets</code>,{" "}
            <code className="font-mono">documents</code>). Without a token, pStash exports instant
            Google-Sheets TSV &amp; Docs-ready HTML.
          </p>
          <div className="space-y-2">
            <div className="flex gap-2">
              <input
                type="text"
                value={googleClientId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setGoogleClientId(nextId);
                  saveGoogleOAuthSession({ clientId: nextId.trim() });
                }}
                placeholder="Google Desktop OAuth Client ID (optional for 1-click PKCE browser sign-in)"
                className={inputClass}
              />
              <button
                type="button"
                disabled={offline || oauthBusy !== null}
                onClick={() => void handleGoogleOAuthPkce()}
                className="h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-medium shrink-0 inline-flex items-center gap-1.5 cursor-pointer"
              >
                {oauthBusy === "google" ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Sign in (PKCE)"}
              </button>
            </div>
            <div>
              <label className={`block text-[11px] mb-1 ${mutedText}`}>
                Google OAuth Client Secret (Desktop OAuth)
              </label>
              <input
                type="password"
                value={googleClientSecret}
                onChange={(e) => {
                  const nextSecret = e.target.value;
                  setGoogleClientSecret(nextSecret);
                  saveGoogleOAuthSession({ clientSecret: nextSecret.trim() });
                }}
                placeholder="Optional (required by Google Desktop OAuth clients for token exchange)"
                className={inputClass}
              />
            </div>
          </div>
          <div className="flex gap-2">
            <input
              type="password"
              value={googleConfig.accessToken}
              onChange={(e) => setGoogleConfig({ accessToken: e.target.value })}
              placeholder="ya29.a0..."
              className={inputClass}
            />
            <button
              type="button"
              disabled={testingGoogle}
              onClick={() => void handleTestGoogle()}
              className="h-8 px-3 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-medium shrink-0 inline-flex items-center gap-1.5 cursor-pointer"
            >
              {testingGoogle ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : "Test"}
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <div>
              <label className={`block text-[11px] mb-1 ${mutedText}`}>
                Default Shared Drive Folder ID (optional)
              </label>
              <input
                type="text"
                value={googleConfig.defaultDriveFolderId}
                onChange={(e) => setGoogleConfig({ defaultDriveFolderId: e.target.value })}
                placeholder="1AbCdEfGh..."
                className={inputClass}
              />
            </div>
            <div>
              <label className={`block text-[11px] mb-1 ${mutedText}`}>
                Master Plasmid Google Sheet ID (optional)
              </label>
              <input
                type="text"
                value={googleConfig.defaultSpreadsheetId}
                onChange={(e) => setGoogleConfig({ defaultSpreadsheetId: e.target.value })}
                placeholder="1XyZ..."
                className={inputClass}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
