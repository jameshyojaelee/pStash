import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileUp,
  FolderOpen,
  Globe,
  Layers,
  Loader2,
  Moon,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Square,
  Sun,
  Terminal,
  Trash2,
  Type,
  X,
  Zap,
} from "lucide-react";
import {
  type FeatureType,
  type PolymeraseId,
  cleanPastedDna,
} from "@pstash/bio-core";
import { REBASE_ENZYMES } from "@pstash/bio-data";
import { setStrictOffline, useStrictOffline } from "../../lib/offline";
import {
  clearDefaultExportFolder,
  pickDefaultExportFolder,
  setAskExportDestination,
  useExportPrefs,
} from "../../lib/file-export";
import { FONT_PRESET_LIST, UI_SCALE_LIST } from "../../canvas";
import { APP_VERSION, formatPlatformLabel, openReleaseDownload } from "../../lib/update-checker";
import { useWorkbenchStore } from "../../store/workbench-store";
import {
  ConfirmModal,
  detectPlatform,
  formatShortcut,
  getTauriInvoke,
  isOsiMobileHost,
  isTauriEnvironment,
  useModalFocusTrap,
} from "../common";
import { IntegrationsSettingsTab } from "./IntegrationsSettingsTab";

type SettingsTab = "general" | "libraries" | "agents" | "integrations";

type AgentTargetId = "claude_code" | "claude_desktop" | "antigravity" | "codex";

interface AgentClientStatus {
  id: AgentTargetId | string;
  name: string;
  configPath: string;
  displayPath: string;
  configExists: boolean;
  parentExists: boolean;
  installed: boolean;
  detected: boolean;
  format: "json" | "toml" | string;
}

interface CliPathStatus {
  installed: boolean;
  binPath: string | null;
  localBinPath: string;
  systemBinPath: string;
  onPath: boolean;
  resolvedCliEntrypoint: string | null;
}

interface HttpMcpStatus {
  running: boolean;
  port: number;
  host: string;
  url: string;
  mcpEndpoint: string;
  openApiEndpoint: string;
  healthEndpoint: string;
  pid: number | null;
  vaultPath: string | null;
  command: string | null;
  lastError: string | null;
}

interface AgentDetectionReport {
  platform: string;
  clients: AgentClientStatus[];
  cliPath: CliPathStatus;
  httpMcp: HttpMcpStatus;
}

interface InstallAgentResult {
  ok: boolean;
  target: string;
  configPath: string;
  backupPath: string | null;
  alreadyConfigured: boolean;
  message: string;
}

interface InstallCliResult {
  ok: boolean;
  binPath: string;
  onPath: boolean;
  shellHint: string;
}

const DEFAULT_HTTP_PORT = 47822;
const DEFAULT_HTTP_STATUS: HttpMcpStatus = {
  running: false,
  port: DEFAULT_HTTP_PORT,
  host: "127.0.0.1",
  url: `http://127.0.0.1:${DEFAULT_HTTP_PORT}`,
  mcpEndpoint: `http://127.0.0.1:${DEFAULT_HTTP_PORT}/mcp`,
  openApiEndpoint: `http://127.0.0.1:${DEFAULT_HTTP_PORT}/openapi.json`,
  healthEndpoint: `http://127.0.0.1:${DEFAULT_HTTP_PORT}/health`,
  pid: null,
  vaultPath: null,
  command: null,
  lastError: null,
};

interface AgentCardMeta {
  id: AgentTargetId;
  snippetId: string;
  name: string;
  subtitle: string;
  badge: string;
  cliTarget: string;
  defaultDisplayPath: string;
  fallbackConfig: string;
}

function claudeDesktopDefaultPath(): string {
  switch (detectPlatform()) {
    case "win32":
      return "%APPDATA%\\Claude\\claude_desktop_config.json";
    case "linux":
      return "~/.config/Claude/claude_desktop_config.json";
    default:
      return "~/Library/Application Support/Claude/claude_desktop_config.json";
  }
}

const LOCAL_AGENT_CARDS: AgentCardMeta[] = [
  {
    id: "claude_code",
    snippetId: "claude-code",
    name: "Claude Code",
    subtitle: "CLI + MCP · Non-destructive JSON merge",
    badge: "JSON MCP",
    cliTarget: "claude-code",
    defaultDisplayPath: "~/.claude.json",
    fallbackConfig: `{\n  "mcpServers": {\n    "pstash": {\n      "command": "pstash",\n      "args": ["mcp"]\n    }\n  }\n}`,
  },
  {
    id: "claude_desktop",
    snippetId: "claude-desktop",
    name: "Claude Desktop / Cowork",
    subtitle: "Claude Desktop & Cowork · Auto OS config path",
    badge: "JSON MCP",
    cliTarget: "claude-desktop",
    defaultDisplayPath: claudeDesktopDefaultPath(),
    fallbackConfig: `{\n  "mcpServers": {\n    "pstash": {\n      "command": "pstash",\n      "args": ["mcp"]\n    }\n  }\n}`,
  },
  {
    id: "antigravity",
    snippetId: "antigravity",
    name: "Antigravity",
    subtitle: "MCP + SKILL.md · Native workspace sync",
    badge: "JSON MCP",
    cliTarget: "antigravity",
    defaultDisplayPath: "~/.gemini/antigravity/mcp_config.json",
    fallbackConfig: `{\n  "mcpServers": {\n    "pstash": {\n      "command": "pstash",\n      "args": ["mcp"]\n    }\n  }\n}`,
  },
  {
    id: "codex",
    snippetId: "codex",
    name: "OpenAI Codex",
    subtitle: "TOML section merge · Preserves existing servers",
    badge: "TOML MCP",
    cliTarget: "codex",
    defaultDisplayPath: "~/.codex/config.toml",
    fallbackConfig: `[mcp_servers.pstash]\ncommand = "pstash"\nargs = ["mcp"]`,
  },
];

const AI_AGENT_SNIPPETS: Array<{
  id: string;
  name: string;
  badge: string;
  fileHint: string;
  code: string;
}> = [
  {
    id: "claude-code",
    name: "Claude Code",
    badge: "CLI + MCP",
    fileHint: "~/.claude.json · or run 1-line CLI command",
    code: `claude mcp add pstash -- pstash mcp\n\n# Or auto-merge non-destructively:\npstash install-agent claude-code\n\n# Or add to .mcp.json in your project:\n{\n  "mcpServers": {\n    "pstash": {\n      "command": "pstash",\n      "args": ["mcp"]\n    }\n  }\n}`,
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop / Cowork",
    badge: "MCP JSON",
    fileHint:
      "~/Library/Application Support/Claude/claude_desktop_config.json (macOS) · %APPDATA%\\Claude\\claude_desktop_config.json (Win) · ~/.config/Claude/claude_desktop_config.json (Linux)",
    code: `# Auto-merge with timestamped .bak backup:\npstash install-agent claude-desktop\n\n{\n  "mcpServers": {\n    "pstash": {\n      "command": "pstash",\n      "args": ["mcp"]\n    }\n  }\n}`,
  },
  {
    id: "antigravity",
    name: "Antigravity",
    badge: "MCP + SKILL.md",
    fileHint: "~/.gemini/antigravity/mcp_config.json + skills/pstash/SKILL.md",
    code: `# Auto-merge with timestamped .bak backup:\npstash install-agent antigravity\n\n{\n  "mcpServers": {\n    "pstash": {\n      "command": "pstash",\n      "args": ["mcp"]\n    }\n  }\n}`,
  },
  {
    id: "codex",
    name: "OpenAI Codex",
    badge: "TOML + CLI",
    fileHint: "~/.codex/config.toml",
    code: `# Auto-merge with timestamped .bak backup:\npstash install-agent codex\n\n[mcp_servers.pstash]\ncommand = "pstash"\nargs = ["mcp"]`,
  },
  {
    id: "chatgpt",
    name: "ChatGPT Work / Web",
    badge: "Streamable HTTP MCP",
    fileHint: "http://127.0.0.1:47822/mcp · GET /openapi.json",
    code: `# Start local Streamable HTTP MCP + OpenAPI 3.1 server (loopback only):\npstash mcp --http --port 47822\n\n# For remote connectors, enable Bearer authentication before exposing over HTTPS:\npstash mcp --http --port 47822 --auth`,
  },
];

// Canonical REBASE enzyme lookup (case-insensitive)
const REBASE_BY_LOWER = new Map<string, string>(
  REBASE_ENZYMES.map((e) => [e.name.toLowerCase(), e.name]),
);

export const SettingsModal: React.FC = () => {
  const isOpen = useWorkbenchStore((s) => s.settingsOpen);
  const setOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const theme = useWorkbenchStore((s) => s.theme);
  const setTheme = useWorkbenchStore((s) => s.setTheme);
  const fontPreset = useWorkbenchStore((s) => s.fontPreset);
  const setFontPreset = useWorkbenchStore((s) => s.setFontPreset);
  const uiScale = useWorkbenchStore((s) => s.uiScale);
  const setUiScale = useWorkbenchStore((s) => s.setUiScale);
  const colorBlindSafe = useWorkbenchStore((s) => s.colorBlindSafe);
  const setColorBlindSafe = useWorkbenchStore((s) => s.setColorBlindSafe);
  const defaultPolymerase = useWorkbenchStore((s) => s.defaultPolymerase);
  const setDefaultPolymerase = useWorkbenchStore((s) => s.setDefaultPolymerase);
  const constructs = useWorkbenchStore((s) => s.constructs);
  const oligos = useWorkbenchStore((s) => s.oligos);
  const notes = useWorkbenchStore((s) => s.notes);
  const customFeatures = useWorkbenchStore((s) => s.customFeatures);
  const customEnzymeSets = useWorkbenchStore((s) => s.customEnzymeSets);
  const addCustomFeature = useWorkbenchStore((s) => s.addCustomFeature);
  const deleteCustomFeature = useWorkbenchStore((s) => s.deleteCustomFeature);
  const addCustomEnzymeSet = useWorkbenchStore((s) => s.addCustomEnzymeSet);
  const deleteCustomEnzymeSet = useWorkbenchStore((s) => s.deleteCustomEnzymeSet);
  const setMigrationWizardOpen = useWorkbenchStore((s) => s.setMigrationWizardOpen);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const resetStarterVault = useWorkbenchStore((s) => s.resetStarterVault);
  const addToast = useWorkbenchStore((s) => s.addToast);
  const updateInfo = useWorkbenchStore((s) => s.updateInfo);
  const offline = useStrictOffline();
  const exportPrefs = useExportPrefs();
  const updateAutoCheck = useWorkbenchStore((s) => s.updateAutoCheck);
  const updateChecking = useWorkbenchStore((s) => s.updateChecking);
  const updateError = useWorkbenchStore((s) => s.updateError);
  const updateLastCheckedAt = useWorkbenchStore((s) => s.updateLastCheckedAt);
  const updateSkippedVersion = useWorkbenchStore((s) => s.updateSkippedVersion);
  const checkForUpdates = useWorkbenchStore((s) => s.checkForUpdates);
  const setUpdateAutoCheck = useWorkbenchStore((s) => s.setUpdateAutoCheck);
  const skipUpdateVersion = useWorkbenchStore((s) => s.skipUpdateVersion);

  const osiMobile = isOsiMobileHost();
  const [tab, setTab] = useState<SettingsTab>("general");
  const [selectedAgent, setSelectedAgent] = useState(AI_AGENT_SNIPPETS[0].id);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  // Add custom enzyme set form
  const [newSetName, setNewSetName] = useState("");
  const [newSetEnzymes, setNewSetEnzymes] = useState("");
  const [enzymeFormError, setEnzymeFormError] = useState<string | null>(null);

  // Add custom feature form
  const [newFeatName, setNewFeatName] = useState("");
  const [newFeatType, setNewFeatType] = useState<FeatureType>("misc_feature");
  const [newFeatSeq, setNewFeatSeq] = useState("");
  const [featureFormError, setFeatureFormError] = useState<string | null>(null);

  // Tauri native 1-click installer & HTTP MCP state
  const [isTauriDesktop, setIsTauriDesktop] = useState(false);
  const [detecting, setDetecting] = useState(false);
  const [detection, setDetection] = useState<AgentDetectionReport | null>(null);
  const [httpStatus, setHttpStatus] = useState<HttpMcpStatus>(DEFAULT_HTTP_STATUS);
  const [installingTarget, setInstallingTarget] = useState<string | null>(null);
  const [installResults, setInstallResults] = useState<
    Record<string, { ok: boolean; message: string; backupPath?: string | null }>
  >({});
  const [installingCli, setInstallingCli] = useState(false);
  const [cliResult, setCliResult] = useState<InstallCliResult | null>(null);
  const [cliError, setCliError] = useState<string | null>(null);
  const [httpBusy, setHttpBusy] = useState(false);
  const [httpError, setHttpError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const fontRadioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const titleId = useId();

  useModalFocusTrap(isOpen, dialogRef, () => setOpen(false), { paused: confirmResetOpen });

  const refreshAgentDetection = useCallback(async () => {
    const invoke = getTauriInvoke();
    setIsTauriDesktop(Boolean(invoke));
    if (!invoke) return;

    setDetecting(true);
    try {
      const report = await invoke<AgentDetectionReport>("detect_agent_clients");
      setDetection(report);
      if (report.httpMcp) {
        setHttpStatus(report.httpMcp);
      }
    } catch {
      // Fallback gracefully if backend command unavailable
    } finally {
      setDetecting(false);
    }
  }, []);

  useEffect(() => {
    if (osiMobile && tab === "agents") {
      setTab("general");
    }
  }, [osiMobile, tab]);

  useEffect(() => {
    if (!isOpen || osiMobile || tab !== "agents") return;
    void refreshAgentDetection();
  }, [isOpen, osiMobile, tab, refreshAgentDetection]);

  const enzymeValidationPreview = useMemo(() => {
    const tokens = newSetEnzymes
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const resolved: string[] = [];
    const unresolved: string[] = [];
    const seen = new Set<string>();
    for (const tok of tokens) {
      const canonical = REBASE_BY_LOWER.get(tok.toLowerCase());
      if (canonical) {
        if (!seen.has(canonical)) {
          seen.add(canonical);
          resolved.push(canonical);
        }
      } else {
        unresolved.push(tok);
      }
    }
    return { resolved, unresolved };
  }, [newSetEnzymes]);

  if (!isOpen) return null;

  const isDark = theme === "dark";
  const mutedText = isDark ? "text-slate-400" : "text-slate-600";
  const sectionHeading = isDark
    ? "text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-400"
    : "text-[11px] font-semibold uppercase tracking-[0.05em] text-slate-500";

  const copyWithState = async (key: string, text: string, label: string) => {
    const ok = await copyToClipboard(text, label);
    if (ok) {
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((curr) => (curr === key ? null : curr)), 1600);
    }
  };

  const handleInstallAgent = async (meta: AgentCardMeta) => {
    const invoke = getTauriInvoke();
    if (!invoke) {
      void copyWithState(
        `cli-${meta.id}`,
        `pstash install-agent ${meta.cliTarget}`,
        `${meta.name} install command`,
      );
      return;
    }

    setInstallingTarget(meta.id);
    try {
      const res = await invoke<InstallAgentResult>("install_agent_mcp", {
        target: meta.id,
        vaultPath: null,
      });
      setInstallResults((prev) => ({
        ...prev,
        [meta.id]: {
          ok: res.ok,
          message: res.message,
          backupPath: res.backupPath,
        },
      }));
      addToast({
        kind: "success",
        title: `${meta.name} MCP ${res.alreadyConfigured ? "updated" : "installed"}`,
        description: res.backupPath
          ? `Saved to ${res.configPath} (backup created)`
          : `Saved to ${res.configPath}`,
      });
      await refreshAgentDetection();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setInstallResults((prev) => ({
        ...prev,
        [meta.id]: { ok: false, message },
      }));
      addToast({
        kind: "error",
        title: `Failed installing ${meta.name} MCP`,
        description: message,
      });
    } finally {
      setInstallingTarget(null);
    }
  };

  const handleInstallCliInPath = async () => {
    const invoke = getTauriInvoke();
    if (!invoke) {
      void copyWithState(
        "cli-path-fallback",
        "npm install -g @pstash/cli && pstash install-agent all",
        "CLI PATH install command",
      );
      return;
    }

    setInstallingCli(true);
    setCliError(null);
    try {
      const res = await invoke<InstallCliResult>("install_cli_in_path");
      setCliResult(res);
      addToast({
        kind: "success",
        title: "Installed `pstash` CLI shim",
        description: res.onPath
          ? `${res.binPath} is ready on your PATH.`
          : `Created ${res.binPath} — add ~/.local/bin to PATH to invoke globally.`,
      });
      await refreshAgentDetection();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setCliError(message);
      addToast({
        kind: "error",
        title: "CLI PATH install failed",
        description: message,
      });
    } finally {
      setInstallingCli(false);
    }
  };

  const handleToggleHttpMcp = async () => {
    const invoke = getTauriInvoke();
    if (!invoke) {
      void copyWithState(
        "http-start-cmd",
        `pstash mcp --http --port ${DEFAULT_HTTP_PORT}`,
        "Streamable HTTP MCP command",
      );
      return;
    }

    setHttpBusy(true);
    setHttpError(null);
    try {
      if (httpStatus.running) {
        const stopped = await invoke<HttpMcpStatus>("stop_http_mcp_server");
        setHttpStatus(stopped);
        addToast({
          kind: "info",
          title: "HTTP MCP Server stopped",
          description: `Released ${stopped.url}`,
        });
      } else {
        const started = await invoke<HttpMcpStatus>("start_http_mcp_server", {
          port: DEFAULT_HTTP_PORT,
          vaultPath: null,
        });
        setHttpStatus(started);
        addToast({
          kind: "success",
          title: "ChatGPT Work HTTP MCP Server started",
          description: `Listening on ${started.mcpEndpoint}`,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setHttpError(message);
      addToast({
        kind: "error",
        title: httpStatus.running
          ? "Failed to stop HTTP MCP server"
          : "Failed to start HTTP MCP server",
        description: message,
      });
    } finally {
      setHttpBusy(false);
    }
  };

  const handleAddEnzymeSet = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newSetName.trim();
    if (!trimmedName) {
      setEnzymeFormError("Enter a name for the custom enzyme set.");
      return;
    }
    const { resolved, unresolved } = enzymeValidationPreview;
    if (resolved.length === 0) {
      setEnzymeFormError(
        unresolved.length > 0
          ? `Unknown REBASE enzyme(s): ${unresolved.join(", ")}. Check spelling (e.g. EcoRI, BamHI, BsaI).`
          : "Enter at least one restriction enzyme name (e.g. EcoRI, BamHI).",
      );
      return;
    }
    addCustomEnzymeSet({
      id: `enzset-${Date.now()}`,
      name: trimmedName,
      enzymes: resolved,
      unresolvedEnzymes: unresolved,
      sourceFile: "user-settings",
    });
    setEnzymeFormError(null);
    setNewSetName("");
    setNewSetEnzymes("");
    addToast({
      kind: unresolved.length > 0 ? "warning" : "success",
      title: `Added enzyme set "${trimmedName}" (${resolved.length} enzymes)`,
      description:
        unresolved.length > 0
          ? `Ignored unknown REBASE names: ${unresolved.join(", ")}`
          : resolved.slice(0, 6).join(", "),
    });
  };

  const handleAddCustomFeature = (e: React.FormEvent) => {
    e.preventDefault();
    const res = cleanPastedDna(newFeatSeq, true);
    const cleaned = res.sequence;
    const resolvedName = newFeatName.trim() || res.extractedName || "";
    if (!resolvedName) {
      setFeatureFormError("Enter a feature name (or paste FASTA with a >Header).");
      return;
    }
    if (cleaned.length < 6) {
      setFeatureFormError("Feature DNA sequence must contain at least 6 valid bases.");
      return;
    }
    addCustomFeature({
      id: `cfeat-${Date.now()}`,
      name: resolvedName,
      type: newFeatType,
      sequence: cleaned,
      moleculeType: "DNA",
      color: "#6366F1",
      strand: 1,
      sourceFile: "user-settings",
    });
    setFeatureFormError(null);
    setNewFeatName("");
    setNewFeatSeq("");
    addToast({
      kind: "success",
      title: `Added custom feature "${resolvedName}"`,
      description: `${newFeatType} · ${cleaned.length} bp (used in Auto-Annotate)`,
    });
  };

  const activeSnippet =
    AI_AGENT_SNIPPETS.find((a) => a.id === selectedAgent) ?? AI_AGENT_SNIPPETS[0];

  const getClientStatus = (id: AgentTargetId): AgentClientStatus | undefined =>
    detection?.clients.find((c) => c.id === id);

  const renderClientBadge = (status?: AgentClientStatus) => {
    if (status?.installed) {
      return (
        <span
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
            isDark
              ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
              : "bg-emerald-50 text-emerald-800 border-emerald-300"
          }`}
        >
          <CheckCircle2 className="w-3 h-3" />
          Installed
        </span>
      );
    }
    if (status?.detected) {
      return (
        <span
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
            isDark
              ? "bg-cyan-500/15 text-cyan-300 border-cyan-500/30"
              : "bg-cyan-50 text-cyan-800 border-cyan-300"
          }`}
        >
          Detected
        </span>
      );
    }
    return (
      <span
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
          isDark
            ? "bg-white/[0.04] text-slate-300 border-white/[0.1]"
            : "bg-slate-100 text-slate-700 border-slate-300"
        }`}
      >
        Ready
      </span>
    );
  };

  const cliPathStatus = detection?.cliPath;

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs cg-backdrop-in"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) setOpen(false);
        }}
      >
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
          className={`w-full max-w-4xl max-h-[88vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden cg-modal-in ${
            isDark
              ? "bg-[#12151E] border-white/[0.12] text-slate-100"
              : "bg-white border-slate-200 text-slate-900"
          }`}
        >
          {/* Header */}
          <div
            className={`h-13 px-5 flex items-center justify-between border-b shrink-0 ${
              isDark ? "border-white/[0.08]" : "border-slate-200"
            }`}
          >
            <div className="flex items-center gap-2.5">
              <Settings className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />
              <h2 id={titleId} className="text-sm font-semibold">
                {osiMobile ? "Workbench Settings" : "Workbench Settings & Agent Setup"}
              </h2>
            </div>
            <button
              type="button"
              aria-label="Close settings"
              onClick={() => setOpen(false)}
              className={`p-1.5 rounded-lg cursor-pointer ${
                isDark
                  ? "text-slate-400 hover:text-slate-100 hover:bg-white/10"
                  : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
              }`}
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Responsive Body: Horizontal top tab bar below md, sidebar rail md+ */}
          <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
            {/* Navigation Rail */}
            <nav
              aria-label="Settings sections"
              className={`md:w-48 shrink-0 border-b md:border-b-0 md:border-r p-2.5 md:p-3 flex md:flex-col items-center md:items-stretch gap-1 overflow-x-auto no-scrollbar ${
                isDark
                  ? "bg-[#0E1118] border-white/[0.07]"
                  : "bg-slate-50 border-slate-200"
              }`}
            >
              <div
                role="tablist"
                aria-label="Settings tabs"
                className="flex md:flex-col gap-1 flex-1 md:flex-initial"
              >
                {(
                  [
                    ["general", "General", <Settings key="g" className="w-3.5 h-3.5" />],
                    ["libraries", "Enzymes & Features", <Layers key="l" className="w-3.5 h-3.5" />],
                    ...(!osiMobile
                      ? ([["agents", "CLI & AI Agents", <Bot key="a" className="w-3.5 h-3.5" />]] as const)
                      : []),
                    ["integrations", "AI & Integrations", <Globe key="i" className="w-3.5 h-3.5" />],
                  ] as const
                ).map(([id, label, icon]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    onClick={() => setTab(id)}
                    className={`md:w-full px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-2 shrink-0 transition-colors cursor-pointer ${
                      tab === id
                        ? isDark
                          ? "bg-indigo-500/20 text-indigo-200"
                          : "bg-indigo-100 text-indigo-800"
                        : isDark
                          ? "text-slate-400 hover:bg-white/[0.05] hover:text-slate-200"
                          : "text-slate-700 hover:bg-slate-200/60"
                    }`}
                  >
                    {icon}
                    <span>{label}</span>
                  </button>
                ))}
              </div>

              <div
                className={`md:pt-4 md:mt-4 md:border-t shrink-0 ${
                  isDark ? "border-white/[0.07]" : "border-slate-200"
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    setMigrationWizardOpen(true);
                  }}
                  className={`md:w-full px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-2 transition-colors cursor-pointer ${
                    isDark
                      ? "bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                      : "bg-emerald-50 text-emerald-800 hover:bg-emerald-100 border border-emerald-200"
                  }`}
                >
                  <FileUp className="w-3.5 h-3.5" />
                  <span>Migrate Library…</span>
                </button>
              </div>
            </nav>

            {/* Content Area */}
            <div role="tabpanel" className="flex-1 overflow-y-auto p-5 space-y-5">
              {tab === "general" && (
                <>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h3 className={sectionHeading}>Strict offline mode</h3>
                      <p id="offline-description" className={`mt-1 text-xs leading-relaxed ${mutedText}`}>
                        Pause workbench network requests, updates, live sync and external links,
                        including local HTTP services. Local editing and file export stay available.
                        This does not control terminal commands, other apps or cloud-synced folders.
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-label="Strict offline mode"
                      aria-describedby="offline-description"
                      aria-checked={offline}
                      onClick={() => {
                        if (!setStrictOffline(!offline)) {
                          addToast({
                            kind: "warning",
                            title: "Offline preference changed for this session only",
                            description: "Storage is unavailable. Check the setting again after restarting.",
                          });
                        }
                      }}
                      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                        offline ? "bg-emerald-600" : isDark ? "bg-white/15" : "bg-slate-300"
                      }`}
                    >
                      <span
                        className={`h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                          offline ? "translate-x-[18px]" : "translate-x-[3px]"
                        }`}
                      />
                    </button>
                  </div>
                  <div>
                    <h3 className={`${sectionHeading} mb-3`}>Appearance</h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      {(["dark", "light"] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          aria-pressed={theme === mode}
                          onClick={() => setTheme(mode)}
                          className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                            theme === mode
                              ? isDark
                                ? "border-indigo-500 bg-indigo-500/15"
                                : "border-indigo-600 bg-indigo-50"
                              : isDark
                                ? "border-white/[0.08] bg-[#1A1E2B]/50 hover:border-white/20"
                                : "border-slate-200 bg-slate-50 hover:border-slate-300"
                          }`}
                        >
                          <div className="flex items-center gap-2 text-xs font-semibold">
                            {mode === "dark" ? (
                              <Moon className="w-4 h-4 text-indigo-400" />
                            ) : (
                              <Sun className="w-4 h-4 text-amber-600" />
                            )}
                            <span>{mode === "dark" ? "Obsidian Dark" : "Lab Paper Light"}</span>
                          </div>
                          <p className={`text-[11px] mt-1 ${mutedText}`}>
                            {mode === "dark"
                              ? "Deep obsidian-slate canvas with jewel-toned tracks"
                              : "Crisp pure-white publication canvas"}
                          </p>
                        </button>
                      ))}
                    </div>

                    {/* Color-Blind Safe Palette (Okabe-Ito) Toggle */}
                    <div
                      className={`mt-3 p-3.5 rounded-xl border flex items-center justify-between gap-4 ${
                        isDark
                          ? "bg-[#1A1E2B]/50 border-white/[0.08]"
                          : "bg-slate-50 border-slate-200"
                      }`}
                    >
                      <div className="flex items-start gap-2.5">
                        <Eye
                          className={`w-4 h-4 mt-0.5 shrink-0 ${
                            isDark ? "text-cyan-400" : "text-cyan-700"
                          }`}
                        />
                        <div>
                          <div className="text-xs font-semibold">
                            Color-Blind Safe Palette (Okabe-Ito)
                          </div>
                          <p className={`text-[11px] mt-0.5 ${mutedText}`}>
                            High-separation deuteranopia &amp; protanopia safe colors for DNA nucleotides, 4-dye Sanger chromatograms, circular maps, and Golden Gate fidelity heatmaps.
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={colorBlindSafe}
                        aria-label="Toggle Color-Blind Safe Palette"
                        onClick={() => setColorBlindSafe(!colorBlindSafe)}
                        className={`relative w-10 h-6 rounded-full transition-colors shrink-0 cursor-pointer ${
                          colorBlindSafe
                            ? "bg-indigo-600"
                            : isDark
                              ? "bg-white/15"
                              : "bg-slate-300"
                        }`}
                      >
                        <span
                          className={`block w-4 h-4 rounded-full bg-white shadow-xs transition-transform ${
                            colorBlindSafe ? "translate-x-5" : "translate-x-1"
                          }`}
                        />
                      </button>
                    </div>
                  </div>

                  {/* Offline Typography Preset Switcher (2x2 Grid) */}
                  <div>
                    <div className="flex items-center justify-between gap-2 mb-3">
                      <h3 className={`${sectionHeading} flex items-center gap-1.5`}>
                        <Type className="w-3.5 h-3.5 opacity-80" />
                        <span>Typography</span>
                      </h3>
                      <span className={`text-[11px] ${mutedText}`}>
                        100% offline · UI, Canvas &amp; SVG export
                      </span>
                    </div>
                    <div
                      role="radiogroup"
                      aria-label="Typography font preset"
                      className="grid grid-cols-1 sm:grid-cols-2 gap-2.5"
                    >
                      {FONT_PRESET_LIST.map((preset, idx) => {
                        const selected = fontPreset === preset.id;
                        return (
                          <button
                            key={preset.id}
                            ref={(el) => {
                              fontRadioRefs.current[idx] = el;
                            }}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            tabIndex={selected ? 0 : -1}
                            onClick={() => setFontPreset(preset.id)}
                            onKeyDown={(e) => {
                              let nextIdx: number | null = null;
                              if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                                nextIdx = (idx + 1) % FONT_PRESET_LIST.length;
                              } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                                nextIdx =
                                  (idx - 1 + FONT_PRESET_LIST.length) %
                                  FONT_PRESET_LIST.length;
                              } else if (e.key === "Home") {
                                nextIdx = 0;
                              } else if (e.key === "End") {
                                nextIdx = FONT_PRESET_LIST.length - 1;
                              }
                              if (nextIdx !== null) {
                                e.preventDefault();
                                setFontPreset(FONT_PRESET_LIST[nextIdx].id);
                                fontRadioRefs.current[nextIdx]?.focus();
                              }
                            }}
                            className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                              selected
                                ? isDark
                                  ? "border-indigo-400/70 bg-indigo-500/12 ring-1 ring-indigo-400/25"
                                  : "border-indigo-600 bg-indigo-50/80 ring-1 ring-indigo-500/20"
                                : isDark
                                  ? "border-white/[0.08] bg-[#1A1E2B]/50 hover:border-white/20"
                                  : "border-slate-200 bg-slate-50/80 hover:border-slate-300"
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span
                                  className="text-xs font-semibold truncate"
                                  style={{ fontFamily: preset.sans }}
                                >
                                  {preset.name}
                                </span>
                                <span
                                  className={`text-[10.5px] px-1.5 py-0.5 rounded font-medium shrink-0 ${
                                    selected
                                      ? isDark
                                        ? "bg-indigo-400/20 text-indigo-200"
                                        : "bg-indigo-100 text-indigo-800"
                                      : isDark
                                        ? "bg-white/[0.06] text-slate-400"
                                        : "bg-slate-200/80 text-slate-600"
                                  }`}
                                >
                                  {preset.tagline}
                                </span>
                              </div>
                              {selected && (
                                <Check
                                  className={`w-3.5 h-3.5 shrink-0 ${
                                    isDark ? "text-indigo-300" : "text-indigo-600"
                                  }`}
                                />
                              )}
                            </div>

                            {/* Live real-font sans + mono specimen */}
                            <div
                              className={`mt-2 px-2.5 py-1.5 rounded-lg border text-[11.5px] flex items-center justify-between gap-2 ${
                                isDark
                                  ? "bg-[#0B0D12]/80 border-white/[0.07]"
                                  : "bg-white border-slate-200/90"
                              }`}
                            >
                              <span
                                className="font-semibold truncate"
                                style={{ fontFamily: preset.sans }}
                              >
                                pET28a-eGFP
                              </span>
                              <span className="opacity-35 shrink-0">·</span>
                              <span
                                className={`tabular-nums tracking-tight shrink-0 ${
                                  isDark ? "text-cyan-300" : "text-indigo-700"
                                }`}
                                style={{ fontFamily: preset.mono }}
                              >
                                ATGGTGAGCA
                              </span>
                            </div>

                            <div className={`text-[10.5px] mt-1.5 flex items-center justify-between gap-2 ${mutedText}`}>
                              <span className="truncate">{preset.sansLabel} + {preset.monoLabel}</span>
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {/* UI Text Size / Density Selector */}
                    <div
                      className={`mt-3 p-3.5 rounded-xl border ${
                        isDark
                          ? "bg-[#1A1E2B]/50 border-white/[0.08]"
                          : "bg-slate-50 border-slate-200"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 mb-2.5">
                        <div>
                          <div className="text-xs font-semibold">UI Text Size</div>
                          <p className={`text-[11px] mt-0.5 ${mutedText}`}>
                            Scales panels, inspectors, modals &amp; terminal without distorting canvas coordinates
                          </p>
                        </div>
                        <span className={`font-mono text-[10.5px] shrink-0 ${mutedText}`}>
                          {formatShortcut("+", { mod: true })} / {formatShortcut("-", { mod: true })} / {formatShortcut("0", { mod: true })}
                        </span>
                      </div>
                      <div
                        role="radiogroup"
                        aria-label="UI text size"
                        className="grid grid-cols-3 gap-2"
                      >
                        {UI_SCALE_LIST.map((opt) => {
                          const active = uiScale === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => setUiScale(opt.id)}
                              className={`px-3 py-2 rounded-lg border text-left transition-all cursor-pointer ${
                                active
                                  ? isDark
                                    ? "border-indigo-400/70 bg-indigo-500/15 ring-1 ring-indigo-400/25"
                                    : "border-indigo-600 bg-indigo-50 ring-1 ring-indigo-500/20"
                                  : isDark
                                    ? "border-white/[0.08] bg-[#12151E]/70 hover:border-white/20"
                                    : "border-slate-200 bg-white hover:border-slate-300"
                              }`}
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-xs font-semibold">{opt.name}</span>
                                <span className={`font-mono text-[10px] ${mutedText}`}>
                                  {opt.bodyPx}
                                </span>
                              </div>
                              <div className={`text-[10.5px] mt-0.5 ${mutedText}`}>
                                {opt.tagline}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  <div>
                    <h3 className={`${sectionHeading} mb-3`}>
                      Default PCR Polymerase (Tm &amp; Ta Engine)
                    </h3>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                      {(
                        [
                          ["q5", "NEB Q5", "Hi-Fi (+3°C Ta)"],
                          ["phusion", "Phusion", "HF Buffer"],
                          ["taq", "Standard Taq", "50 mM Na+"],
                          ["basic", "Basic", "Salt-adjusted"],
                        ] as Array<[PolymeraseId, string, string]>
                      ).map(([id, name, desc]) => (
                        <button
                          key={id}
                          type="button"
                          aria-pressed={defaultPolymerase === id}
                          onClick={() => setDefaultPolymerase(id)}
                          className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                            defaultPolymerase === id
                              ? isDark
                                ? "border-cyan-500 bg-cyan-500/15"
                                : "border-cyan-600 bg-cyan-50"
                              : isDark
                                ? "border-white/[0.08] bg-[#1A1E2B]/50 hover:border-white/20"
                                : "border-slate-200 bg-slate-50 hover:border-slate-300"
                          }`}
                        >
                          <div className="text-xs font-semibold">{name}</div>
                          <div className={`text-[11px] mt-0.5 ${mutedText}`}>{desc}</div>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Exports & Save Location Card */}
                  <div
                    className={`p-4 rounded-xl border space-y-3 ${
                      isDark
                        ? "bg-[#1A1E2B]/60 border-white/[0.08]"
                        : "bg-slate-50 border-slate-200"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <h3 className="text-xs font-semibold">Exports &amp; Save Location</h3>
                        <p id="export-location-description" className={`mt-1 text-[11px] leading-relaxed ${mutedText}`}>
                          {osiMobile
                            ? "Exported files open in the iOS Share Sheet so you can save to Files, AirDrop, or hand off to another studio."
                            : isTauriEnvironment()
                              ? "Prompt with the native Save As dialog when exporting plots and files, remembering your last chosen folder. Turn off to save directly into a default folder."
                              : "Prompt with your browser's Save As dialog (Chrome / Edge) when exporting plots and files. Other browsers fall back to standard Downloads."}
                        </p>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-label="Ask where to save plots and exported files"
                        aria-describedby="export-location-description"
                        aria-checked={exportPrefs.askDestination}
                        onClick={() => setAskExportDestination(!exportPrefs.askDestination)}
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                          exportPrefs.askDestination
                            ? "bg-emerald-600"
                            : isDark
                              ? "bg-white/15"
                              : "bg-slate-300"
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                            exportPrefs.askDestination ? "translate-x-[18px]" : "translate-x-[3px]"
                          }`}
                        />
                      </button>
                    </div>

                    {isTauriEnvironment() && !osiMobile && (
                      <div
                        className={`pt-2.5 border-t flex flex-wrap items-center justify-between gap-3 ${
                          isDark ? "border-white/[0.07]" : "border-slate-200"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-medium">Default export folder</div>
                          <div className={`text-[11px] font-mono truncate max-w-[340px] ${mutedText}`}>
                            {exportPrefs.defaultDirectory || "Not set (uses last saved folder)"}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              void pickDefaultExportFolder().catch((err) => {
                                addToast({
                                  kind: "error",
                                  title: "Could not choose export folder",
                                  description: err instanceof Error ? err.message : String(err),
                                });
                              });
                            }}
                            className={`h-8 px-3 rounded-lg border text-xs font-medium flex items-center gap-1.5 cursor-pointer ${
                              isDark
                                ? "border-white/15 bg-[#12151E] text-slate-200 hover:bg-white/[0.06]"
                                : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
                            }`}
                          >
                            <FolderOpen className="w-3.5 h-3.5" />
                            <span>Choose Folder…</span>
                          </button>
                          {exportPrefs.defaultDirectory && (
                            <button
                              type="button"
                              onClick={() => void clearDefaultExportFolder()}
                              className={`h-8 px-2.5 rounded-lg border text-xs font-medium cursor-pointer ${
                                isDark
                                  ? "border-white/15 text-slate-300 hover:bg-white/[0.06]"
                                  : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                              }`}
                            >
                              Clear
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* App Updates Card (desktop only) */}
                  {!osiMobile && (
                    <div
                      className={`p-4 rounded-xl border space-y-3 ${
                        isDark
                          ? "bg-[#1A1E2B]/60 border-white/[0.08]"
                          : "bg-slate-50 border-slate-200"
                      }`}
                    >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold">App Updates</span>
                          <span
                            className={`px-1.5 py-0.5 rounded font-mono text-[10.5px] ${
                              isDark
                                ? "bg-white/[0.07] text-slate-300"
                                : "bg-slate-200/80 text-slate-700"
                            }`}
                          >
                            pStash v{APP_VERSION}
                          </span>
                          {updateInfo?.updateAvailable ? (
                            <span
                              className={`px-1.5 py-0.5 rounded-full text-[10.5px] font-medium ${
                                isDark
                                  ? "bg-emerald-500/20 text-emerald-300"
                                  : "bg-emerald-100 text-emerald-800"
                              }`}
                            >
                              Update available: v{updateInfo.latestVersion}
                            </span>
                          ) : updateInfo ? (
                            <span
                              className={`px-1.5 py-0.5 rounded-full text-[10.5px] font-medium ${
                                isDark
                                  ? "bg-cyan-500/15 text-cyan-300"
                                  : "bg-cyan-50 text-cyan-800"
                              }`}
                            >
                              Up to date
                            </span>
                          ) : null}
                        </div>
                        <p className={`text-[11px] mt-0.5 ${mutedText}`}>
                          {updateLastCheckedAt
                            ? `Last checked ${new Date(updateLastCheckedAt).toLocaleString()}`
                            : "Not checked yet"}
                        </p>
                      </div>

                      <button
                        type="button"
                        disabled={offline || updateChecking}
                        onClick={() => void checkForUpdates({ force: true, silent: false })}
                        className={`h-8 px-3 rounded-lg border text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-60 ${
                          isDark
                            ? "border-white/15 bg-[#12151E] text-slate-200 hover:bg-white/[0.06]"
                            : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
                        }`}
                      >
                        {updateChecking ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="w-3.5 h-3.5" />
                        )}
                        <span>{updateChecking ? "Checking…" : "Check for Updates"}</span>
                      </button>
                    </div>

                    {updateError && (
                      <div
                        className={`px-3 py-2 rounded-lg border text-[11px] ${
                          isDark
                            ? "bg-amber-500/10 border-amber-400/30 text-amber-200"
                            : "bg-amber-50 border-amber-300 text-amber-900"
                        }`}
                      >
                        {updateError}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                      <div>
                        <div className="text-xs font-medium">
                          Automatically check for updates daily
                        </div>
                        <div className={`text-[11px] ${mutedText}`}>
                          {offline
                            ? "Paused while strict offline mode is on"
                            : "Queries GitHub Releases at most once every 24 hours on desktop startup"}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        disabled={offline}
                        aria-checked={updateAutoCheck}
                        aria-label="Automatically check for updates daily"
                        onClick={() => setUpdateAutoCheck(!updateAutoCheck)}
                        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                          updateAutoCheck
                            ? "bg-emerald-600"
                            : isDark
                              ? "bg-white/15"
                              : "bg-slate-300"
                        }`}
                      >
                        <span
                          className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white transition-transform ${
                            updateAutoCheck ? "translate-x-[18px]" : "translate-x-[3px]"
                          }`}
                        />
                      </button>
                    </div>

                    {!offline && updateInfo?.updateAvailable && (
                      <div
                        className={`pt-2 border-t flex flex-wrap items-center gap-2 ${
                          isDark ? "border-white/[0.07]" : "border-slate-200"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => void openReleaseDownload(updateInfo.downloadUrl)}
                          className="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>Download for {formatPlatformLabel(updateInfo.platform)}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void openReleaseDownload(updateInfo.releaseUrl)}
                          className={`h-8 px-3 rounded-lg border text-xs font-medium flex items-center gap-1.5 cursor-pointer ${
                            isDark
                              ? "border-white/15 text-slate-200 hover:bg-white/[0.06]"
                              : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                          }`}
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          <span>Release Notes</span>
                        </button>
                        {updateSkippedVersion === updateInfo.latestVersion && (
                          <button
                            type="button"
                            onClick={() => skipUpdateVersion(null)}
                            className={`h-8 px-2.5 rounded-lg text-[11px] font-medium cursor-pointer ${
                              isDark
                                ? "text-cyan-300 hover:bg-white/[0.06]"
                                : "text-indigo-700 hover:bg-slate-100"
                            }`}
                          >
                            Show top-bar notice
                          </button>
                        )}
                      </div>
                    )}
                    </div>
                  )}

                  <div
                    className={`p-4 rounded-xl border flex flex-wrap items-center justify-between gap-4 ${
                      isDark
                        ? "bg-[#1A1E2B]/60 border-white/[0.08]"
                        : "bg-slate-50 border-slate-200"
                    }`}
                  >
                    <div>
                      <div className="text-xs font-semibold">
                        Switching from SnapGene, Benchling, ApE, or Geneious?
                      </div>
                      <p className={`text-[11px] mt-0.5 ${mutedText}`}>
                        Import your plasmids, custom common features, enzyme sets, oligos, and lab notes in 1 click.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        setMigrationWizardOpen(true);
                      }}
                      className="h-8 px-3 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-medium shrink-0 cursor-pointer"
                    >
                      Open Migration Wizard
                    </button>
                  </div>

                  <div
                    className={`pt-3 border-t flex flex-wrap items-center justify-between gap-3 ${
                      isDark ? "border-white/[0.07]" : "border-slate-200"
                    }`}
                  >
                    <div>
                      <div className="text-xs font-medium">Reset Starter Vault</div>
                      <div className={`text-[11px] ${mutedText}`}>
                        Restores pET28a-eGFP, pUC19, pX330-Cas9, starter oligos, and lab notes (requires confirmation).
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setConfirmResetOpen(true)}
                      className={`h-8 px-3 rounded-lg border text-xs font-medium flex items-center gap-1.5 cursor-pointer ${
                        isDark
                          ? "border-rose-500/35 text-rose-300 hover:bg-rose-500/15"
                          : "border-rose-300 text-rose-700 hover:bg-rose-50"
                      }`}
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Reset Vault…
                    </button>
                  </div>
                </>
              )}

              {tab === "libraries" && (
                <>
                  {/* Custom Enzyme Sets */}
                  <div>
                    <h3 className={`${sectionHeading} mb-2`}>
                      Custom Enzyme Sets ({customEnzymeSets.length})
                    </h3>
                    <form onSubmit={handleAddEnzymeSet} className="space-y-1.5 mb-3">
                      <div className="flex flex-wrap gap-2">
                        <input
                          type="text"
                          value={newSetName}
                          onChange={(e) => {
                            setNewSetName(e.target.value);
                            setEnzymeFormError(null);
                          }}
                          placeholder="Set name (e.g. Lab Stock)"
                          aria-label="Custom enzyme set name"
                          className={`h-8 px-2.5 rounded-lg border text-xs w-44 ${
                            isDark
                              ? "bg-[#0B0D12] border-white/15 text-slate-100"
                              : "bg-white border-slate-300 text-slate-900"
                          }`}
                        />
                        <input
                          type="text"
                          value={newSetEnzymes}
                          onChange={(e) => {
                            setNewSetEnzymes(e.target.value);
                            setEnzymeFormError(null);
                          }}
                          placeholder="EcoRI, BamHI, NdeI, BsaI"
                          aria-label="Enzyme names"
                          className={`h-8 px-2.5 rounded-lg border text-xs font-mono flex-1 min-w-[180px] ${
                            isDark
                              ? "bg-[#0B0D12] border-white/15 text-slate-100"
                              : "bg-white border-slate-300 text-slate-900"
                          }`}
                        />
                        <button
                          type="submit"
                          className="h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Add
                        </button>
                      </div>
                      {newSetEnzymes.trim() && (
                        <div className={`text-[11px] ${mutedText}`}>
                          REBASE matched: <strong>{enzymeValidationPreview.resolved.length}</strong>
                          {enzymeValidationPreview.unresolved.length > 0 && (
                            <span className={isDark ? "text-amber-300 ml-2" : "text-amber-800 ml-2"}>
                              Unrecognized: {enzymeValidationPreview.unresolved.join(", ")}
                            </span>
                          )}
                        </div>
                      )}
                      {enzymeFormError && (
                        <div className={`text-[11px] font-medium ${isDark ? "text-rose-300" : "text-rose-700"}`}>
                          {enzymeFormError}
                        </div>
                      )}
                    </form>

                    {customEnzymeSets.length === 0 ? (
                      <div className={`text-xs py-3 ${mutedText}`}>
                        No custom enzyme sets yet. Add one above or migrate from SnapGene / ApE.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {customEnzymeSets.map((s) => (
                          <div
                            key={s.id}
                            className={`p-2.5 rounded-lg border flex items-center justify-between gap-2 ${
                              isDark
                                ? "bg-[#1A1E2B]/60 border-white/[0.07]"
                                : "bg-slate-50 border-slate-200"
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-semibold">{s.name}</div>
                              <div className={`text-[11px] font-mono truncate ${mutedText}`}>
                                {s.enzymes.join(", ")}
                              </div>
                            </div>
                            <button
                              type="button"
                              aria-label={`Delete enzyme set ${s.name}`}
                              onClick={() => deleteCustomEnzymeSet(s.id)}
                              className={`p-1.5 rounded cursor-pointer ${
                                isDark
                                  ? "text-slate-400 hover:text-rose-300"
                                  : "text-slate-500 hover:text-rose-700"
                              }`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Custom Common Features */}
                  <div>
                    <h3 className={`${sectionHeading} mb-2`}>
                      Custom Common Features for Auto-Annotation ({customFeatures.length})
                    </h3>
                    <form onSubmit={handleAddCustomFeature} className="space-y-2 mb-3">
                      <div className="flex flex-wrap gap-2">
                        <input
                          type="text"
                          value={newFeatName}
                          onChange={(e) => {
                            setNewFeatName(e.target.value);
                            setFeatureFormError(null);
                          }}
                          placeholder="Feature name (e.g. mCherry)"
                          aria-label="Custom feature name"
                          className={`h-8 px-2.5 rounded-lg border text-xs flex-1 min-w-[160px] ${
                            isDark
                              ? "bg-[#0B0D12] border-white/15 text-slate-100"
                              : "bg-white border-slate-300 text-slate-900"
                          }`}
                        />
                        <select
                          value={newFeatType}
                          aria-label="Custom feature type"
                          onChange={(e) => setNewFeatType(e.target.value as FeatureType)}
                          className={`h-8 px-2 rounded-lg border text-xs ${
                            isDark
                              ? "bg-[#0B0D12] border-white/15 text-slate-100"
                              : "bg-white border-slate-300 text-slate-900"
                          }`}
                        >
                          <option value="misc_feature">misc_feature</option>
                          <option value="CDS">CDS</option>
                          <option value="promoter">promoter</option>
                          <option value="tag">tag</option>
                          <option value="reporter">reporter</option>
                          <option value="resistance">resistance</option>
                        </select>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <input
                          type="text"
                          value={newFeatSeq}
                          onChange={(e) => {
                            const val = e.target.value;
                            setNewFeatSeq(val);
                            setFeatureFormError(null);
                            const res = cleanPastedDna(val, true);
                            if (res.hadFastaHeader && res.extractedName && !newFeatName.trim()) {
                              setNewFeatName(res.extractedName);
                            }
                          }}
                          placeholder="DNA motif sequence (FASTA / GenBank paste auto-cleaned, ≥6 bp)"
                          aria-label="Custom feature DNA sequence"
                          className={`h-8 px-2.5 rounded-lg border text-xs font-mono flex-1 min-w-[200px] ${
                            isDark
                              ? "bg-[#0B0D12] border-white/15 text-slate-100"
                              : "bg-white border-slate-300 text-slate-900"
                          }`}
                        />
                        <button
                          type="submit"
                          className="h-8 px-3 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          Add
                        </button>
                      </div>
                      {featureFormError && (
                        <div className={`text-[11px] font-medium ${isDark ? "text-rose-300" : "text-rose-700"}`}>
                          {featureFormError}
                        </div>
                      )}
                    </form>

                    {customFeatures.length === 0 ? (
                      <div className={`text-xs py-3 ${mutedText}`}>
                        No custom features yet. Migrating SnapGene{" "}
                        <code className="font-mono">.ftrs</code> or ApE{" "}
                        <code className="font-mono">Default_Features.txt</code> populates this automatically.
                      </div>
                    ) : (
                      <div className="space-y-1.5 max-h-48 overflow-y-auto">
                        {customFeatures.map((f) => (
                          <div
                            key={f.id}
                            className={`p-2 rounded-lg border flex items-center justify-between gap-2 ${
                              isDark
                                ? "bg-[#1A1E2B]/60 border-white/[0.07]"
                                : "bg-slate-50 border-slate-200"
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="text-xs font-semibold flex items-center gap-1.5">
                                <span
                                  className="w-2.5 h-2.5 rounded-full"
                                  style={{ backgroundColor: f.color }}
                                />
                                <span>{f.name}</span>
                                <span className={`text-[11px] font-mono ${mutedText}`}>
                                  {f.type} · {f.sequence.length} bp
                                </span>
                              </div>
                            </div>
                            <button
                              type="button"
                              aria-label={`Delete custom feature ${f.name}`}
                              onClick={() => deleteCustomFeature(f.id)}
                              className={`p-1 rounded cursor-pointer ${
                                isDark
                                  ? "text-slate-400 hover:text-rose-300"
                                  : "text-slate-500 hover:text-rose-700"
                              }`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              )}

              {!osiMobile && tab === "agents" && (
                <div className="space-y-4">
                  {/* Header & Desktop Detection Status */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className={sectionHeading}>
                        1-Click AI Agent Auto-Installer &amp; Live MCP
                      </h3>
                      <p className={`text-[11px] mt-0.5 ${mutedText}`}>
                        Non-destructively merges pStash MCP into your agent configs with timestamped{" "}
                        <code className="font-mono">.bak</code> backups.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border ${
                          isTauriDesktop
                            ? isDark
                              ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/30"
                              : "bg-emerald-50 text-emerald-800 border-emerald-300"
                            : isDark
                              ? "bg-white/[0.04] text-slate-300 border-white/[0.1]"
                              : "bg-slate-100 text-slate-700 border-slate-300"
                        }`}
                      >
                        <Zap className="w-3 h-3" />
                        {isTauriDesktop ? "Desktop Native Installer" : "Browser Preview · Copy CLI"}
                      </span>
                      {isTauriDesktop && (
                        <button
                          type="button"
                          onClick={() => void refreshAgentDetection()}
                          disabled={detecting}
                          aria-busy={detecting}
                          className={`h-7 px-2.5 rounded-lg border text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors ${
                            isDark
                              ? "border-white/[0.1] text-slate-200 hover:bg-white/[0.06]"
                              : "border-slate-300 text-slate-700 hover:bg-slate-100"
                          }`}
                        >
                          <RefreshCw
                            className={`w-3 h-3 ${detecting ? "animate-spin" : ""}`}
                          />
                          {detecting ? "Scanning…" : "Scan"}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 1-Click CLI PATH Install */}
                  <div
                    className={`p-3.5 rounded-xl border ${
                      isDark
                        ? "bg-[#0B0D12] border-cyan-500/25"
                        : "bg-cyan-50/70 border-cyan-300"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-xs font-semibold flex-wrap">
                          <Terminal className={`w-4 h-4 shrink-0 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />
                          <span>Install `pstash` CLI in PATH</span>
                          {cliPathStatus?.installed ? (
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                                isDark
                                  ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                                  : "bg-emerald-50 text-emerald-800 border-emerald-300"
                              }`}
                            >
                              <CheckCircle2 className="w-3 h-3" />
                              {cliPathStatus.onPath ? "Installed" : "Shim Created"}
                            </span>
                          ) : (
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium border ${
                                isDark
                                  ? "bg-white/[0.04] text-slate-300 border-white/[0.1]"
                                  : "bg-white text-slate-700 border-slate-300"
                              }`}
                            >
                              Zero sudo · ~/.local/bin
                            </span>
                          )}
                        </div>
                        <p className={`text-[11px] mt-1 font-mono truncate ${mutedText}`}>
                          {cliPathStatus?.binPath ?? "~/.local/bin/pstash"}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() => void handleInstallCliInPath()}
                          disabled={installingCli}
                          aria-busy={installingCli}
                          className="h-8 px-3 rounded-lg bg-cyan-700 hover:bg-cyan-600 disabled:opacity-60 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer transition-colors"
                        >
                          {installingCli ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : isTauriDesktop ? (
                            <Download className="w-3.5 h-3.5" />
                          ) : copiedKey === "cli-path-fallback" ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                          {installingCli
                            ? "Installing…"
                            : isTauriDesktop
                              ? cliPathStatus?.installed
                                ? "Reinstall in PATH"
                                : "Install in PATH"
                              : copiedKey === "cli-path-fallback"
                                ? "Copied CLI Command"
                                : "Copy CLI Install"}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void copyWithState(
                              "cli-install-all",
                              "pstash install-agent all",
                              "Install all agents command",
                            )
                          }
                          className={`h-8 px-2.5 rounded-lg border text-[11px] font-medium flex items-center gap-1 cursor-pointer ${
                            isDark
                              ? "border-white/[0.1] text-slate-200 hover:bg-white/[0.06]"
                              : "border-slate-300 bg-white text-slate-800 hover:bg-slate-50"
                          }`}
                          title="Copy `pstash install-agent all`"
                        >
                          {copiedKey === "cli-install-all" ? (
                            <Check className="w-3 h-3 text-emerald-500" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          <span>install-agent all</span>
                        </button>
                      </div>
                    </div>

                    {cliResult && (
                      <div
                        className={`mt-2.5 p-2.5 rounded-lg border text-[11px] space-y-1 ${
                          isDark
                            ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-200"
                            : "bg-emerald-50 border-emerald-300 text-emerald-900"
                        }`}
                      >
                        <div className="flex items-center gap-1.5 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                          <span>
                            Installed executable shim at{" "}
                            <code className="font-mono">{cliResult.binPath}</code>
                            {cliResult.onPath ? " (already on PATH!)" : "."}
                          </span>
                        </div>
                        {!cliResult.onPath && (
                          <div className="flex items-center justify-between gap-2 pt-1">
                            <code className="font-mono text-[11px] opacity-90 truncate">
                              {cliResult.shellHint}
                            </code>
                            <button
                              type="button"
                              onClick={() =>
                                void copyWithState(
                                  "shell-hint",
                                  cliResult.shellHint,
                                  "PATH export line",
                                )
                              }
                              className={`px-2 py-0.5 rounded text-[11px] font-medium shrink-0 cursor-pointer ${
                                isDark
                                  ? "bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200"
                                  : "bg-emerald-100 hover:bg-emerald-200 text-emerald-900"
                              }`}
                            >
                              {copiedKey === "shell-hint" ? "Copied" : "Copy PATH"}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {cliError && (
                      <div
                        className={`mt-2 text-[11px] font-mono ${
                          isDark ? "text-rose-300" : "text-rose-700"
                        }`}
                      >
                        {cliError}
                      </div>
                    )}
                  </div>

                  {/* 4 Local / Desktop AI Client Cards */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {LOCAL_AGENT_CARDS.map((card) => {
                      const status = getClientStatus(card.id);
                      const result = installResults[card.id];
                      const busy = installingTarget === card.id;
                      const cliCmd = `pstash install-agent ${card.cliTarget}`;

                      return (
                        <div
                          key={card.id}
                          className={`p-3.5 rounded-xl border flex flex-col justify-between gap-3 transition-colors ${
                            status?.installed
                              ? isDark
                                ? "bg-[#151B28] border-emerald-500/30"
                                : "bg-emerald-50/50 border-emerald-300"
                              : isDark
                                ? "bg-[#161A26]/70 border-white/[0.09] hover:border-white/[0.16]"
                                : "bg-slate-50 border-slate-200 hover:border-slate-300"
                          }`}
                        >
                          <div className="space-y-1.5">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="text-xs font-semibold flex items-center gap-1.5 flex-wrap">
                                  <span>{card.name}</span>
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[11px] font-mono ${
                                      isDark
                                        ? "bg-indigo-500/15 text-indigo-300"
                                        : "bg-indigo-100 text-indigo-800"
                                    }`}
                                  >
                                    {card.badge}
                                  </span>
                                </div>
                                <p className={`text-[11px] mt-0.5 ${mutedText}`}>
                                  {card.subtitle}
                                </p>
                              </div>
                              {renderClientBadge(status)}
                            </div>

                            <div
                              className={`text-[11px] font-mono px-2 py-1 rounded truncate ${
                                isDark
                                  ? "bg-black/30 text-slate-300"
                                  : "bg-white text-slate-700 border border-slate-200"
                              }`}
                              title={status?.configPath ?? card.defaultDisplayPath}
                            >
                              {status?.displayPath ?? card.defaultDisplayPath}
                            </div>
                          </div>

                          <div className="space-y-2">
                            <div className="flex items-center gap-2">
                              {isTauriDesktop ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => void handleInstallAgent(card)}
                                    disabled={busy}
                                    aria-busy={busy}
                                    className={`flex-1 h-8 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                                      status?.installed
                                        ? "bg-emerald-700 hover:bg-emerald-600 text-white"
                                        : "bg-indigo-600 hover:bg-indigo-500 text-white"
                                    }`}
                                  >
                                    {busy ? (
                                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                    ) : status?.installed ? (
                                      <Check className="w-3.5 h-3.5" />
                                    ) : (
                                      <Zap className="w-3.5 h-3.5" />
                                    )}
                                    {busy
                                      ? "Installing…"
                                      : status?.installed
                                        ? "Update Config"
                                        : "Install Now"}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copyWithState(
                                        `cli-${card.id}`,
                                        cliCmd,
                                        `${card.name} CLI command`,
                                      )
                                    }
                                    className={`h-8 px-2.5 rounded-lg border text-[11px] font-medium flex items-center gap-1 cursor-pointer ${
                                      isDark
                                        ? "border-white/[0.1] text-slate-200 hover:bg-white/[0.06]"
                                        : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
                                    }`}
                                    title={cliCmd}
                                  >
                                    {copiedKey === `cli-${card.id}` ? (
                                      <Check className="w-3 h-3 text-emerald-500" />
                                    ) : (
                                      <Terminal className="w-3 h-3" />
                                    )}
                                    CLI
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copyWithState(
                                        `cli-${card.id}`,
                                        cliCmd,
                                        `${card.name} CLI installer`,
                                      )
                                    }
                                    className="flex-1 h-8 px-2.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
                                    title={cliCmd}
                                  >
                                    {copiedKey === `cli-${card.id}` ? (
                                      <Check className="w-3.5 h-3.5" />
                                    ) : (
                                      <Terminal className="w-3.5 h-3.5" />
                                    )}
                                    {copiedKey === `cli-${card.id}`
                                      ? "Copied CLI"
                                      : "Copy CLI"}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copyWithState(
                                        `cfg-${card.id}`,
                                        card.fallbackConfig,
                                        `${card.name} MCP config`,
                                      )
                                    }
                                    className={`h-8 px-2.5 rounded-lg border text-[11px] font-medium flex items-center gap-1 cursor-pointer ${
                                      isDark
                                        ? "border-white/[0.1] text-slate-200 hover:bg-white/[0.06]"
                                        : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
                                    }`}
                                  >
                                    {copiedKey === `cfg-${card.id}` ? (
                                      <Check className="w-3 h-3 text-emerald-500" />
                                    ) : (
                                      <Copy className="w-3 h-3" />
                                    )}
                                    Config
                                  </button>
                                </>
                              )}
                            </div>

                            {result && (
                              <div
                                className={`text-[11px] px-2 py-1.5 rounded-lg border leading-snug ${
                                  result.ok
                                    ? isDark
                                      ? "bg-emerald-500/10 border-emerald-500/25 text-emerald-200"
                                      : "bg-emerald-50 border-emerald-300 text-emerald-900"
                                    : isDark
                                      ? "bg-rose-500/10 border-rose-500/25 text-rose-200"
                                      : "bg-rose-50 border-rose-300 text-rose-800"
                                }`}
                              >
                                {result.message}
                                {result.backupPath && (
                                  <div className="font-mono opacity-85 truncate mt-0.5">
                                    Backup: {result.backupPath}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* 5th Client Card: ChatGPT Work / Web — Streamable HTTP MCP Server */}
                  <div
                    className={`p-4 rounded-xl border space-y-3 ${
                      httpStatus.running
                        ? isDark
                          ? "bg-gradient-to-br from-emerald-500/10 via-[#121826] to-indigo-500/10 border-emerald-500/35"
                          : "bg-gradient-to-br from-emerald-50 via-white to-indigo-50 border-emerald-300"
                        : isDark
                          ? "bg-gradient-to-br from-indigo-500/10 via-[#131724] to-cyan-500/5 border-indigo-500/25"
                          : "bg-gradient-to-br from-indigo-50/70 via-white to-cyan-50/60 border-indigo-200"
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <div
                          className={`p-2 rounded-lg shrink-0 ${
                            httpStatus.running
                              ? isDark
                                ? "bg-emerald-500/20 text-emerald-300"
                                : "bg-emerald-100 text-emerald-800"
                              : isDark
                                ? "bg-indigo-500/20 text-indigo-300"
                                : "bg-indigo-100 text-indigo-800"
                          }`}
                        >
                          <Globe className="w-4 h-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-semibold">
                              ChatGPT Work / Web
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[11px] font-mono ${
                                isDark
                                  ? "bg-cyan-500/15 text-cyan-300"
                                  : "bg-cyan-100 text-cyan-800"
                              }`}
                            >
                              Streamable HTTP MCP · OpenAPI 3.1
                            </span>
                            <span
                              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                                httpStatus.running
                                  ? isDark
                                    ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                                    : "bg-emerald-50 text-emerald-800 border-emerald-300"
                                  : isDark
                                    ? "bg-white/[0.04] text-slate-300 border-white/[0.1]"
                                    : "bg-white text-slate-700 border-slate-300"
                              }`}
                            >
                              {httpStatus.running
                                ? `Running · :${httpStatus.port}`
                                : isTauriDesktop
                                  ? "Stopped"
                                  : "Ready"}
                            </span>
                          </div>
                          <p className={`text-[11px] mt-0.5 ${mutedText}`}>
                            Connect local MCP clients over Streamable HTTP (localhost loopback; enable Bearer auth via <code className="font-mono">--auth</code> before remote use).
                          </p>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleToggleHttpMcp()}
                        disabled={httpBusy || (offline && !httpStatus.running)}
                        aria-busy={httpBusy}
                        className={`h-8 px-3.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors text-white ${
                          httpStatus.running
                            ? "bg-rose-600 hover:bg-rose-500"
                            : "bg-emerald-700 hover:bg-emerald-600"
                        }`}
                      >
                        {httpBusy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : httpStatus.running ? (
                          <Square className="w-3 h-3 fill-current" />
                        ) : (
                          <Play className="w-3.5 h-3.5 fill-current" />
                        )}
                        {httpBusy
                          ? httpStatus.running
                            ? "Stopping…"
                            : "Starting…"
                          : httpStatus.running
                            ? "Stop HTTP Server"
                            : isTauriDesktop
                              ? "Start HTTP Server"
                              : "Copy Start Command"}
                      </button>
                    </div>

                    {/* Endpoints Row */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div
                        className={`px-2.5 py-2 rounded-lg border flex items-center justify-between gap-2 ${
                          isDark
                            ? "bg-black/35 border-white/[0.08]"
                            : "bg-white border-slate-200"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className={`text-[11px] uppercase tracking-wider font-semibold ${mutedText}`}>
                            Streamable HTTP MCP Endpoint
                          </div>
                          <code
                            className={`text-[11px] font-mono truncate block ${
                              isDark ? "text-emerald-300" : "text-emerald-800"
                            }`}
                          >
                            {httpStatus.mcpEndpoint}
                          </code>
                        </div>
                        <button
                          type="button"
                          aria-label="Copy MCP HTTP endpoint"
                          onClick={() =>
                            void copyWithState(
                              "http-mcp-url",
                              httpStatus.mcpEndpoint,
                              "MCP HTTP endpoint",
                            )
                          }
                          className={`p-1.5 rounded-md shrink-0 cursor-pointer ${
                            isDark
                              ? "text-slate-400 hover:text-indigo-300 hover:bg-white/[0.06]"
                              : "text-slate-600 hover:text-indigo-700 hover:bg-slate-100"
                          }`}
                          title="Copy MCP endpoint"
                        >
                          {copiedKey === "http-mcp-url" ? (
                            <Check className="w-3.5 h-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>

                      <div
                        className={`px-2.5 py-2 rounded-lg border flex items-center justify-between gap-2 ${
                          isDark
                            ? "bg-black/35 border-white/[0.08]"
                            : "bg-white border-slate-200"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className={`text-[11px] uppercase tracking-wider font-semibold ${mutedText}`}>
                            OpenAPI 3.1 Schema
                          </div>
                          <code
                            className={`text-[11px] font-mono truncate block ${
                              isDark ? "text-cyan-300" : "text-cyan-800"
                            }`}
                          >
                            GET /openapi.json ({httpStatus.openApiEndpoint})
                          </code>
                        </div>
                        <button
                          type="button"
                          aria-label="Copy OpenAPI schema URL"
                          onClick={() =>
                            void copyWithState(
                              "http-openapi-url",
                              httpStatus.openApiEndpoint,
                              "OpenAPI JSON URL",
                            )
                          }
                          className={`p-1.5 rounded-md shrink-0 cursor-pointer ${
                            isDark
                              ? "text-slate-400 hover:text-indigo-300 hover:bg-white/[0.06]"
                              : "text-slate-600 hover:text-indigo-700 hover:bg-slate-100"
                          }`}
                          title="Copy OpenAPI URL"
                        >
                          {copiedKey === "http-openapi-url" ? (
                            <Check className="w-3.5 h-3.5 text-emerald-500" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* CLI Command Row */}
                    <div
                      className={`px-2.5 py-1.5 rounded-lg border flex items-center justify-between gap-2 ${
                        isDark
                          ? "bg-black/30 border-white/[0.07]"
                          : "bg-white/90 border-slate-200"
                      }`}
                    >
                      <div className="min-w-0 flex items-center gap-2 text-[11px] font-mono">
                        <span className={`select-none ${mutedText}`}>$</span>
                        <span
                          className={`truncate ${
                            isDark ? "text-indigo-300" : "text-indigo-800"
                          }`}
                        >
                          pstash mcp --http --port {DEFAULT_HTTP_PORT} --auth
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          void copyWithState(
                            "http-cli-cmd",
                            `pstash mcp --http --port ${DEFAULT_HTTP_PORT} --auth`,
                            "Authenticated HTTP MCP CLI command",
                          )
                        }
                        className={`text-[11px] font-medium px-2 py-0.5 rounded shrink-0 flex items-center gap-1 cursor-pointer ${
                          isDark
                            ? "bg-indigo-500/20 text-indigo-200 hover:bg-indigo-500/30"
                            : "bg-indigo-100 text-indigo-800 hover:bg-indigo-200"
                        }`}
                      >
                        {copiedKey === "http-cli-cmd" ? (
                          <Check className="w-3 h-3" />
                        ) : (
                          <Copy className="w-3 h-3" />
                        )}
                        {copiedKey === "http-cli-cmd" ? "Copied" : "Copy"}
                      </button>
                    </div>

                    {(httpError || httpStatus.lastError) && (
                      <div
                        className={`text-[11px] font-mono rounded-lg px-2.5 py-1.5 border ${
                          isDark
                            ? "text-rose-300 bg-rose-500/10 border-rose-500/25"
                            : "text-rose-800 bg-rose-50 border-rose-300"
                        }`}
                      >
                        {httpError ?? httpStatus.lastError}
                      </div>
                    )}
                  </div>

                  {/* Manual Config & CLI Snippets Reference */}
                  <div>
                    <h3 className={`${sectionHeading} mb-2`}>
                      Manual Config &amp; CLI Reference
                    </h3>
                    <div className="flex flex-wrap gap-1.5 mb-2.5">
                      {AI_AGENT_SNIPPETS.map((agent) => (
                        <button
                          key={agent.id}
                          type="button"
                          aria-pressed={selectedAgent === agent.id}
                          onClick={() => setSelectedAgent(agent.id)}
                          className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                            selectedAgent === agent.id
                              ? isDark
                                ? "bg-indigo-500/20 border-indigo-500/60 text-indigo-200"
                                : "bg-indigo-100 border-indigo-400 text-indigo-900"
                              : isDark
                                ? "bg-[#1A1E2B]/60 border-white/[0.08] text-slate-300 hover:text-slate-100"
                                : "bg-slate-50 border-slate-200 text-slate-700 hover:text-slate-900"
                          }`}
                        >
                          {agent.name}
                        </button>
                      ))}
                    </div>

                    <div
                      className={`rounded-xl border overflow-hidden ${
                        isDark
                          ? "bg-[#0B0D12] border-white/[0.09]"
                          : "bg-slate-900 text-slate-100 border-slate-700"
                      }`}
                    >
                      <div className="px-3.5 py-2 border-b border-white/[0.08] flex items-center justify-between gap-2 text-[11px]">
                        <div className="min-w-0">
                          <span className="font-semibold text-slate-100">
                            {activeSnippet.name}
                          </span>
                          <span className="ml-2 px-1.5 py-0.5 rounded bg-indigo-500/25 text-indigo-200 text-[11px]">
                            {activeSnippet.badge}
                          </span>
                          <div className="text-[11px] font-mono text-slate-300 truncate mt-0.5">
                            {activeSnippet.fileHint}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() =>
                            void copyWithState(
                              activeSnippet.id,
                              activeSnippet.code,
                              `${activeSnippet.name} config`,
                            )
                          }
                          className="h-7 px-2.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-medium flex items-center gap-1 shrink-0 cursor-pointer"
                        >
                          {copiedKey === activeSnippet.id ? (
                            <Check className="w-3 h-3" />
                          ) : (
                            <Copy className="w-3 h-3" />
                          )}
                          {copiedKey === activeSnippet.id ? "Copied" : "Copy Config"}
                        </button>
                      </div>
                      <pre className="p-3.5 text-[11px] font-mono text-slate-200 overflow-x-auto leading-relaxed">
                        {activeSnippet.code}
                      </pre>
                    </div>
                  </div>
                </div>
              )}

              {tab === "integrations" && <IntegrationsSettingsTab isDark={isDark} />}
            </div>
          </div>
        </div>
      </div>

      {/* Explicit Typed Confirmation Modal for Reset Starter Vault */}
      <ConfirmModal
        isOpen={confirmResetOpen}
        title="Reset Starter Vault?"
        description="This will replace your current workspace with the 3 starter plasmids, starter oligos, and starter lab notes. A pre-reset recovery snapshot will be saved in local storage first."
        details={[
          `${constructs.length} construct(s) will be replaced`,
          `${oligos.length} oligo(s) and ${notes.length} lab note(s) will be replaced`,
          `${customFeatures.length} custom feature(s) and ${customEnzymeSets.length} custom enzyme set(s) will be cleared`,
        ]}
        requireTypedPhrase="RESET"
        confirmLabel="Reset Workspace"
        cancelLabel="Keep My Data"
        danger
        isDark={isDark}
        onCancel={() => setConfirmResetOpen(false)}
        onConfirm={() => {
          setConfirmResetOpen(false);
          resetStarterVault();
        }}
      />
    </>
  );
};
