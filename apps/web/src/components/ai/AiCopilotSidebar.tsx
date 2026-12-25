import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  Bot,
  CheckCircle2,
  Cloud,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  FlaskConical,
  FolderSync,
  GitPullRequest,
  HardDrive,
  Loader2,
  Presentation,
  Send,
  Settings,
  Sparkles,
  Trash2,
  Upload,
  Wand2,
  X,
} from "lucide-react";
import {
  NotionClient,
  buildColonyTriageSheetRows,
  buildConstructNotionPayload,
  buildElnNotionPayload,
  buildGoogleDocHtml,
  buildOligoSheetRows,
  buildPlasmidSheetRows,
  bytesToBase64,
  composeCloningPlan,
  diagnoseConstruct,
  exportConstructNotionMarkdown,
  rowsToGoogleSheetsTsv,
  serializeConstruct,
  triageLabDrop,
  type GoldenGateEnzyme,
  type LabDropFileInput,
  type TargetOrganism,
  type WetLabTriageReport,
} from "@pstash/bio-core";
import {
  AI_PROVIDER_DEFAULTS,
  AI_PROVIDER_MODELS,
  createGoogleWorkspaceClient,
  createIntegrationTransport,
  getModelSafetyNotice,
  listenAiStream,
  loadGoogleOAuthSession,
  runCopilotTurn,
  validateModelName,
  type AiStreamEvent,
} from "../../lib/ai-client";
import { useStrictOffline } from "../../lib/offline";
import { useWorkbenchStore } from "../../store/workbench-store";
import { getTauriInvoke } from "../common";

type AiTab = "copilot" | "composer" | "triage" | "integrations";

interface LocalDriveFolder {
  account: string;
  label: string;
  path: string;
  kind: string;
}

export const AiCopilotSidebar: React.FC = () => {
  const isOpen = useWorkbenchStore((s) => s.aiSidebarOpen);
  const setOpen = useWorkbenchStore((s) => s.setAiSidebarOpen);
  const constructs = useWorkbenchStore((s) => s.constructs);
  const activeConstructId = useWorkbenchStore((s) => s.activeConstructId);
  const selection = useWorkbenchStore((s) => s.selection);
  const oligos = useWorkbenchStore((s) => s.oligos);
  const notes = useWorkbenchStore((s) => s.notes);
  const activeNoteId = useWorkbenchStore((s) => s.activeNoteId);
  const verificationReports = useWorkbenchStore((s) => s.verificationReports);
  const bioProposals = useWorkbenchStore((s) => s.bioProposals);
  const wsBridgeStatus = useWorkbenchStore((s) => s.wsBridgeStatus);
  const offline = useStrictOffline();
  const theme = useWorkbenchStore((s) => s.theme);
  const aiProviderConfig = useWorkbenchStore((s) => s.aiProviderConfig);
  const notionConfig = useWorkbenchStore((s) => s.notionConfig);
  const googleConfig = useWorkbenchStore((s) => s.googleConfig);
  const aiChatMessages = useWorkbenchStore((s) => s.aiChatMessages);

  const appendAiChatMessage = useWorkbenchStore((s) => s.appendAiChatMessage);
  const clearAiChat = useWorkbenchStore((s) => s.clearAiChat);
  const proposeBioEdit = useWorkbenchStore((s) => s.proposeBioEdit);
  const setActiveProposalId = useWorkbenchStore((s) => s.setActiveProposalId);
  const selectRange = useWorkbenchStore((s) => s.selectRange);
  const createNoteWithContent = useWorkbenchStore((s) => s.createNoteWithContent);
  const addOligo = useWorkbenchStore((s) => s.addOligo);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const setAiProviderConfig = useWorkbenchStore((s) => s.setAiProviderConfig);
  const setGoogleConfig = useWorkbenchStore((s) => s.setGoogleConfig);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const addToast = useWorkbenchStore((s) => s.addToast);

  const [tab, setTab] = useState<AiTab>("copilot");
  const [chatInput, setChatInput] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [chatPhase, setChatPhase] = useState("Thinking…");
  const [streamingText, setStreamingText] = useState("");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [customModelMode, setCustomModelMode] = useState(false);
  const activeReqIdRef = useRef<string | null>(null);
  const streamEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenAiStream((ev: AiStreamEvent) => {
      if (disposed || !activeReqIdRef.current || ev.requestId !== activeReqIdRef.current) return;
      if (ev.kind === "status" && ev.phase) {
        setChatPhase(ev.phase);
      } else if (ev.kind === "tool_start") {
        setChatPhase(ev.tool ? `Running ${ev.tool}…` : (ev.phase ?? "Running tool…"));
      } else if (ev.kind === "delta" && ev.text) {
        setChatPhase("Responding…");
        setStreamingText((prev) => prev + ev.text);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isOpen]);

  useEffect(() => {
    if (!chatBusy) {
      setElapsedMs(0);
      return;
    }
    const started = performance.now();
    setElapsedMs(0);
    const id = window.setInterval(() => {
      setElapsedMs(Math.max(0, performance.now() - started));
    }, 100);
    return () => window.clearInterval(id);
  }, [chatBusy]);

  useEffect(() => {
    if (chatBusy) {
      streamEndRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [chatBusy, streamingText]);

  // Composer state
  const [composerPrompt, setComposerPrompt] = useState("");
  const [composerBackboneId, setComposerBackboneId] = useState<string>("");
  const [composerInsertId, setComposerInsertId] = useState<string>("");
  const [composerMethod, setComposerMethod] = useState<"golden_gate" | "gibson" | "restriction" | "topo">("golden_gate");
  const [composerEnzyme, setComposerEnzyme] = useState<GoldenGateEnzyme>("BsaI");
  const [composerOrganism, setComposerOrganism] = useState<TargetOrganism>("ecoli");
  const [composerTag, setComposerTag] = useState<string>("");

  // Wet-Lab Triage state
  const [triageText, setTriageText] = useState("");
  const [triageReport, setTriageReport] = useState<WetLabTriageReport | null>(null);
  const [triageBusy, setTriageBusy] = useState(false);
  const triageFileRef = useRef<HTMLInputElement>(null);

  // Notion / Google Integrations state
  const [syncBusy, setSyncBusy] = useState<string | null>(null);
  const [pullNotionId, setPullNotionId] = useState("");
  const [pullGoogleDocId, setPullGoogleDocId] = useState("");
  const [pullGoogleSheetId, setPullGoogleSheetId] = useState("");
  const [localDrives, setLocalDrives] = useState<LocalDriveFolder[]>([]);

  const activeConstruct = useMemo(
    () => constructs.find((c) => c.id === activeConstructId) ?? null,
    [constructs, activeConstructId],
  );
  const activeNote = useMemo(
    () => notes.find((n) => n.id === activeNoteId) ?? notes[0] ?? null,
    [notes, activeNoteId],
  );
  const diagSummary = useMemo(
    () =>
      isOpen && activeConstruct
        ? diagnoseConstruct(activeConstruct, {
            verificationReport: verificationReports[activeConstruct.id] ?? null,
            vaultConstructs: constructs,
          })
        : null,
    [isOpen, activeConstruct, verificationReports, constructs],
  );

  if (!isOpen) return null;
  const isDark = theme === "dark";

  const handleSendChat = async (overridePrompt?: string) => {
    const q = (overridePrompt ?? chatInput).trim();
    if (!q || chatBusy) return;
    setChatInput("");
    appendAiChatMessage({
      id: `u-${Date.now()}`,
      role: "user",
      content: q,
      timestamp: new Date().toISOString(),
    });
    const requestId = `ps-chat-${Date.now().toString(36)}`;
    activeReqIdRef.current = requestId;
    setStreamingText("");
    setChatPhase("Thinking…");
    setChatBusy(true);
    try {
      const turn = await runCopilotTurn({
        prompt: q,
        config: aiProviderConfig,
        activeConstruct,
        vaultConstructs: constructs,
        selection,
        oligos,
        verificationReport: activeConstruct ? verificationReports[activeConstruct.id] ?? null : null,
        requestId,
      });
      if (turn.proposal) {
        proposeBioEdit(turn.proposal, true);
      }
      appendAiChatMessage({
        id: `a-${Date.now()}`,
        role: "assistant",
        content: turn.content,
        timestamp: new Date().toISOString(),
        providerLabel: turn.providerLabel,
        proposalId: turn.proposal?.id,
        focusRange: turn.focusRange,
        primers: turn.primers,
        guides: turn.guides,
        badges: turn.badges,
      });
    } catch (err) {
      appendAiChatMessage({
        id: `e-${Date.now()}`,
        role: "assistant",
        content: `Error: ${err instanceof Error ? err.message : String(err)}`,
        timestamp: new Date().toISOString(),
        providerLabel: "System",
      });
    } finally {
      activeReqIdRef.current = null;
      setStreamingText("");
      setChatBusy(false);
    }
  };

  const handleRunComposer = () => {
    const res = composeCloningPlan({
      prompt:
        composerPrompt.trim() ||
        `Clone via ${composerMethod.replace("_", " ")} with ${composerEnzyme}`,
      vaultConstructs: constructs,
      activeConstructId,
      backboneId: composerBackboneId || activeConstructId || undefined,
      insertConstructId: composerInsertId || undefined,
      method: composerMethod,
      enzyme: composerEnzyme,
      organism: composerOrganism,
      nTermTag: composerTag || undefined,
      freezerOligos: oligos,
    });
    if (!res.ok || !res.proposal) {
      addToast({
        kind: "error",
        title: "Cloning Composer failed",
        description: res.error ?? res.summary,
      });
      return;
    }
    proposeBioEdit(res.proposal, true);
  };

  const handleTriageFiles = async (fileList: FileList | File[]) => {
    setTriageBusy(true);
    try {
      const inputs: LabDropFileInput[] = [];
      for (const f of Array.from(fileList)) {
        const lower = f.name.toLowerCase();
        if (/\.(ab1|scf|ztr)$/.test(lower)) {
          inputs.push({ fileName: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
        } else if (/\.(png|jpe?g|webp|tiff?)$/.test(lower)) {
          inputs.push({ fileName: f.name });
        } else {
          inputs.push({ fileName: f.name, text: await f.text() });
        }
      }
      if (triageText.trim()) {
        inputs.push({ fileName: "pasted_protocol.md", text: triageText });
      }
      const report = triageLabDrop(inputs, constructs);
      setTriageReport(report);
      const summaryParts: string[] = [];
      if (report.colonies.length > 0) {
        summaryParts.push(`${report.cleanCount} clean`, `${report.mutantCount} mutant`);
      }
      if (report.gelImageNames.length > 0) {
        summaryParts.push(`${report.gelImageNames.length} gel photo(s) attached`);
      }
      if (report.extracted.extractedOligos.length > 0) {
        summaryParts.push(`${report.extracted.extractedOligos.length} oligo(s) extracted`);
      }
      addToast({
        kind: "success",
        title: `Triaged ${report.totalFiles} wet-lab file(s)`,
        description:
          summaryParts.length > 0 ? summaryParts.join(" · ") : "Parsed protocol notes",
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Wet-lab triage failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTriageBusy(false);
    }
  };

  const handleDetectLocalDrive = async () => {
    const invoke = getTauriInvoke();
    if (!invoke) {
      addToast({
        kind: "info",
        title: "Desktop-only feature",
        description: "Local Google Drive for Desktop auto-detection runs inside the native pStash macOS/Windows app.",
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
        title: found.length > 0 ? `Detected ${found.length} Google Drive folder(s)` : "No mounted Google Drive found",
        description: found[0]?.label ?? "Install Google Drive for Desktop or use Cloud API token.",
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Drive detection failed",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleSyncToLocalDrive = async () => {
    if (!activeConstruct || !googleConfig.localDriveFolderPath) return;
    const invoke = getTauriInvoke();
    if (!invoke) return;
    setSyncBusy("local_drive");
    try {
      const safeName = activeConstruct.name.replace(/[^\w.-]+/g, "_");
      const pstashJson = serializeConstruct(activeConstruct, "pstash") as string;
      const dnaBytes = serializeConstruct(activeConstruct, "dna") as Uint8Array;
      const mdSummary = exportConstructNotionMarkdown(
        activeConstruct,
        verificationReports[activeConstruct.id] ?? null,
      );
      const written = await invoke<string[]>("write_local_drive_files", {
        folderPath: googleConfig.localDriveFolderPath,
        subfolderName: "pStash_Vault",
        files: [
          { fileName: `${safeName}.pstash.json`, contentUtf8: pstashJson },
          { fileName: `${safeName}.dna`, contentBase64: bytesToBase64(dnaBytes) },
          { fileName: `${safeName}_summary.md`, contentUtf8: mdSummary },
        ],
      });
      addToast({
        kind: "success",
        title: `Synced ${activeConstruct.name} to Google Drive`,
        description: `Wrote ${written.length} files (.dna, .pstash.json, .md) into pStash_Vault/`,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Local Drive sync failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handleNotionPushConstruct = async () => {
    if (!activeConstruct) return;
    if (!notionConfig.token || !notionConfig.defaultParentId) {
      await copyToClipboard(
        exportConstructNotionMarkdown(activeConstruct, verificationReports[activeConstruct.id] ?? null),
        "Notion Markdown (set token + parent in Settings for 1-click API sync)",
      );
      return;
    }
    setSyncBusy("notion_construct");
    try {
      const client = new NotionClient(notionConfig.token, createIntegrationTransport());
      const parent =
        notionConfig.defaultParentType === "database"
          ? { database_id: notionConfig.defaultParentId }
          : { page_id: notionConfig.defaultParentId };
      const res = await client.pushPage(
        buildConstructNotionPayload(activeConstruct, parent, {
          verification: verificationReports[activeConstruct.id] ?? null,
        }),
      );
      addToast({
        kind: "success",
        title: `Pushed ${activeConstruct.name} to Notion`,
        description: `${res.blockCount} blocks synced`,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Notion sync failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handleNotionPushEln = async () => {
    if (!activeNote) {
      addToast({ kind: "info", title: "No ELN note selected" });
      return;
    }
    if (!notionConfig.token || !notionConfig.defaultParentId) {
      await copyToClipboard(
        `# ${activeNote.title}\n\n${activeNote.content}`,
        "ELN Note Markdown for Notion",
      );
      return;
    }
    setSyncBusy("notion_eln");
    try {
      const client = new NotionClient(notionConfig.token, createIntegrationTransport());
      const parent =
        notionConfig.defaultParentType === "database"
          ? { database_id: notionConfig.defaultParentId }
          : { page_id: notionConfig.defaultParentId };
      const res = await client.pushPage(
        buildElnNotionPayload(activeNote.title, activeNote.content, parent),
      );
      addToast({
        kind: "success",
        title: "Pushed ELN Note to Notion",
        description: res.title,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Notion ELN push failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handleNotionPull = async () => {
    if (!pullNotionId.trim() || !notionConfig.token) {
      addToast({ kind: "info", title: "Enter a Notion Page ID and connect token in Settings" });
      return;
    }
    setSyncBusy("notion_pull");
    try {
      const client = new NotionClient(notionConfig.token, createIntegrationTransport());
      const pulled = await client.pullPage(pullNotionId.trim());
      createNoteWithContent(`Notion: ${pulled.title}`, pulled.markdown, ["notion-import"]);
      for (const o of pulled.extracted.extractedOligos) {
        addOligo({
          id: `oligo-notion-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
          name: o.name,
          sequence: o.sequence,
          start: 0,
          end: o.length,
          strand: 1,
          notes: `Extracted from Notion "${pulled.title}"`,
        });
      }
      addToast({
        kind: "success",
        title: `Imported "${pulled.title}" from Notion`,
        description: `Extracted ${pulled.extracted.extractedOligos.length} oligo(s) & ${pulled.extracted.addgeneIds.length} Addgene ID(s)`,
      });
      setPullNotionId("");
    } catch (err) {
      addToast({
        kind: "error",
        title: "Notion pull failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncBusy(null);
    }
  };

  const handleGoogleAction = async (
    kind: "drive_upload" | "sheet_plasmids" | "sheet_oligos" | "doc_construct" | "slides_construct" | "doc_pull" | "sheet_pull",
  ) => {
    // Zero-auth instant fallbacks for Sheets / Docs
    if (!googleConfig.accessToken && !loadGoogleOAuthSession().refreshToken) {
      if (kind === "sheet_plasmids") {
        await copyToClipboard(
          rowsToGoogleSheetsTsv(buildPlasmidSheetRows(constructs, verificationReports)),
          "Plasmid Registry TSV (paste into Google Sheets A1)",
        );
        return;
      }
      if (kind === "sheet_oligos") {
        await copyToClipboard(
          rowsToGoogleSheetsTsv(buildOligoSheetRows(oligos)),
          "Oligo Library TSV (paste into Google Sheets A1)",
        );
        return;
      }
      if (kind === "doc_construct" && activeConstruct) {
        await copyToClipboard(
          exportConstructNotionMarkdown(activeConstruct, verificationReports[activeConstruct.id] ?? null),
          "Construct report (add Google OAuth token in Settings for direct Google Docs)",
        );
        return;
      }
      addToast({
        kind: "info",
        title: "Google OAuth token not set",
        description: "Configure your Google Access Token in Settings → AI & Integrations (or use Local Google Drive Sync).",
      });
      return;
    }

    setSyncBusy(kind);
    try {
      const client = createGoogleWorkspaceClient(googleConfig.accessToken, {
        onTokenRefreshed: (accessToken, expiresAt) =>
          setGoogleConfig({
            accessToken,
            ...(expiresAt !== undefined ? { expiresAt } : {}),
          }),
      });
      if (kind === "drive_upload" && activeConstruct) {
        const uploaded = await client.uploadConstructToDrive(activeConstruct, {
          format: "dna",
          folderId: googleConfig.defaultDriveFolderId || undefined,
        });
        addToast({
          kind: "success",
          title: `Uploaded ${uploaded.name} to Google Drive`,
          description: uploaded.webViewLink ?? uploaded.id,
        });
      } else if (kind === "sheet_plasmids") {
        const rows = buildPlasmidSheetRows(constructs, verificationReports);
        const res = googleConfig.defaultSpreadsheetId
          ? await client.appendGoogleSheetRows(googleConfig.defaultSpreadsheetId, "A1", rows.slice(1))
          : await client.createGoogleSheet("pStash Plasmid Registry", "Plasmids", rows);
        addToast({
          kind: "success",
          title: `Synced ${res.updatedRows} rows to Google Sheets`,
          description: res.spreadsheetUrl,
        });
      } else if (kind === "sheet_oligos") {
        const rows = buildOligoSheetRows(oligos);
        const res = await client.createGoogleSheet("pStash Oligo Library", "Oligos", rows);
        addToast({
          kind: "success",
          title: `Created Google Sheet (${res.updatedRows} rows)`,
          description: res.spreadsheetUrl,
        });
      } else if (kind === "doc_construct" && activeConstruct) {
        const html = buildGoogleDocHtml({
          title: `${activeConstruct.name} — Construct Report`,
          construct: activeConstruct,
          markdownBody: activeNote?.content,
        });
        const doc = await client.createGoogleDoc({
          title: `${activeConstruct.name} — Construct Report`,
          html,
          folderId: googleConfig.defaultDriveFolderId || undefined,
        });
        addToast({ kind: "success", title: "Created Google Doc", description: doc.url });
      } else if (kind === "slides_construct" && activeConstruct) {
        const deck = await client.createGoogleSlidesDeck(
          `${activeConstruct.name} Lab Meeting`,
          activeConstruct,
        );
        addToast({ kind: "success", title: "Created Google Slides Deck", description: deck.url });
      } else if (kind === "doc_pull" && pullGoogleDocId.trim()) {
        const pulled = await client.pullGoogleDoc(pullGoogleDocId.trim());
        createNoteWithContent(`Google Doc: ${pulled.title}`, pulled.markdown, ["gdoc-import"]);
        for (const o of pulled.extracted.extractedOligos) {
          addOligo({
            id: `oligo-gdoc-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            name: o.name,
            sequence: o.sequence,
            start: 0,
            end: o.length,
            strand: 1,
            notes: `Extracted from Google Doc "${pulled.title}"`,
          });
        }
        addToast({
          kind: "success",
          title: `Imported "${pulled.title}" from Google Docs`,
          description: `${pulled.extracted.extractedOligos.length} oligo(s) & ${pulled.extracted.addgeneIds.length} Addgene ID(s) extracted`,
        });
        setPullGoogleDocId("");
      } else if (kind === "sheet_pull" && pullGoogleSheetId.trim()) {
        const rows = await client.readGoogleSheetRows(pullGoogleSheetId.trim(), "A1:F200");
        let added = 0;
        for (const row of rows.slice(1)) {
          const name = (row[0] ?? "").trim();
          const seq = (row[1] ?? "").toUpperCase().replace(/[^ACGT]/g, "");
          if (name && seq.length >= 12) {
            addOligo({
              id: `oligo-gsheet-${Date.now()}-${added}`,
              name,
              sequence: seq,
              start: 0,
              end: seq.length,
              strand: 1,
              notes: "Imported from Google Sheets",
            });
            added++;
          }
        }
        addToast({
          kind: "success",
          title: `Imported ${added} oligo(s) from Google Sheets`,
          description: `Scanned ${rows.length} rows`,
        });
        setPullGoogleSheetId("");
      }
    } catch (err) {
      addToast({
        kind: "error",
        title: "Google Workspace sync failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSyncBusy(null);
    }
  };

  return (
    <aside
      aria-label="pStash AI Copilot & Integrations"
      className={`w-[370px] shrink-0 h-full border-l flex flex-col overflow-hidden ${
        isDark
          ? "bg-[#0E121A] border-slate-800 text-slate-100"
          : "bg-white border-slate-200 text-slate-900"
      }`}
    >
      {/* Header */}
      <div
        className={`px-3 py-2.5 border-b flex items-center justify-between gap-2 ${
          isDark ? "border-slate-800 bg-[#0B0E15]" : "border-slate-200 bg-slate-50"
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Sparkles className="w-4 h-4 text-indigo-400 shrink-0" />
          <span className="font-semibold text-xs truncate">pStash Bio-AI</span>
          {chatBusy ? (
            <span
              className="inline-flex items-center gap-1.5 px-1.5 py-0.5 rounded-full text-[10px] font-mono font-semibold bg-indigo-500/15 text-indigo-400 border border-indigo-500/35 shrink-0"
              data-testid="pstash-ai-working-pill"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-pulse" />
              Working · {(elapsedMs / 1000).toFixed(1)}s
            </span>
          ) : (
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                wsBridgeStatus === "connected"
                  ? "bg-emerald-500/15 text-emerald-400"
                  : isDark
                    ? "bg-slate-800 text-slate-400"
                    : "bg-slate-200 text-slate-600"
              }`}
              title="Live MCP / Canvas Bridge status"
            >
              {wsBridgeStatus === "connected" ? "MCP Live" : "Local"}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="p-1 rounded hover:bg-slate-500/20 cursor-pointer"
            title="AI & Integration Settings"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="p-1 rounded hover:bg-slate-500/20 cursor-pointer"
            aria-label="Close AI Sidebar"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Sub-Tabs */}
      <div
        className={`grid grid-cols-4 border-b text-[11px] font-medium ${
          isDark ? "border-slate-800 bg-[#0B0E15]" : "border-slate-200 bg-slate-50"
        }`}
      >
        {(
          [
            { id: "copilot", label: "Copilot", icon: Bot },
            { id: "composer", label: "Composer", icon: Wand2 },
            { id: "triage", label: "Lab Drop", icon: FlaskConical },
            { id: "integrations", label: "Notion/G", icon: Cloud },
          ] as const
        ).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`py-2 flex items-center justify-center gap-1 border-b-2 transition-colors cursor-pointer ${
              tab === id
                ? "border-indigo-500 text-indigo-400 font-semibold"
                : isDark
                  ? "border-transparent text-slate-400 hover:text-slate-200"
                  : "border-transparent text-slate-600 hover:text-slate-900"
            }`}
          >
            <Icon className="w-3 h-3" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Live Canvas Context Strip */}
      {activeConstruct && (
        <div
          className={`px-3 py-1.5 border-b text-[11px] flex items-center justify-between gap-2 ${
            isDark
              ? "border-slate-800/80 bg-indigo-950/20 text-slate-300"
              : "border-slate-200 bg-indigo-50/50 text-slate-700"
          }`}
        >
          <span className="truncate font-mono">
            {activeConstruct.name}
            {selection
              ? ` · ${selection.start + 1}..${selection.end}`
              : ` · ${activeConstruct.sequence.length} bp`}
          </span>
          {diagSummary && (
            <span className="shrink-0 opacity-80">
              {diagSummary.errors}E / {diagSummary.warnings}W
            </span>
          )}
        </div>
      )}

      {/* TAB 1: COPILOT */}
      {tab === "copilot" && (
        <div className="flex-1 min-h-0 flex flex-col">
          {/* Quick inline Model Picker & Bio-Filter Notice */}
          {aiProviderConfig.mode !== "local_deterministic" && (() => {
            const presets = AI_PROVIDER_MODELS[aiProviderConfig.mode] ?? [];
            const isPreset = presets.some((m) => m.id === aiProviderConfig.model);
            const showCustomInput = customModelMode || !isPreset;
            const validation = showCustomInput ? validateModelName(aiProviderConfig.model) : null;
            const notice = getModelSafetyNotice(aiProviderConfig.mode, aiProviderConfig.model);
            return (
              <div
                className={`px-3 py-2 border-b space-y-1.5 ${
                  isDark ? "border-slate-800 bg-[#0B0E15]/80" : "border-slate-200 bg-slate-50/80"
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="text-[10px] font-semibold uppercase tracking-wider opacity-60 shrink-0">
                    Model
                  </span>
                  <select
                    aria-label="Active AI model"
                    value={showCustomInput ? "__custom__" : aiProviderConfig.model}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "__custom__") {
                        setCustomModelMode(true);
                      } else {
                        setCustomModelMode(false);
                        setAiProviderConfig({ model: val });
                      }
                    }}
                    className={`flex-1 min-w-0 px-2 py-1 rounded border text-[11px] font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                      isDark
                        ? "bg-slate-900 border-slate-700 text-slate-100"
                        : "bg-white border-slate-300 text-slate-900"
                    }`}
                  >
                    {Array.from(
                      presets.reduce((map, opt) => {
                        const g = opt.group ?? "Models";
                        map.set(g, [...(map.get(g) ?? []), opt]);
                        return map;
                      }, new Map<string, typeof AI_PROVIDER_MODELS.anthropic>()),
                    ).map(([groupLabel, options]) => (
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
                </div>
                {showCustomInput && (
                  <div className="space-y-1">
                    <input
                      type="text"
                      aria-label="Custom AI model ID"
                      value={aiProviderConfig.model}
                      onChange={(e) => setAiProviderConfig({ model: e.target.value })}
                      placeholder={
                        aiProviderConfig.mode === "anthropic" || aiProviderConfig.mode === "claude_cli"
                          ? "e.g. claude-sonnet-5-5 or claude-opus-5-5[1m]"
                          : AI_PROVIDER_DEFAULTS[aiProviderConfig.mode].defaultModel
                      }
                      className={`w-full px-2 py-1 rounded border text-[11px] font-mono focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                        isDark
                          ? "bg-slate-900 border-slate-700 text-slate-100 placeholder:text-slate-500"
                          : "bg-white border-slate-300 text-slate-900 placeholder:text-slate-400"
                      }`}
                    />
                    {validation && !validation.ok && (
                      <div className="text-[10px] text-rose-400">{validation.error}</div>
                    )}
                  </div>
                )}
                {notice && (
                  <div
                    role="status"
                    className={`rounded border px-2 py-1.5 text-[10px] space-y-1 ${
                      isDark
                        ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                        : "border-amber-300 bg-amber-50 text-amber-900"
                    }`}
                  >
                    <div className="flex items-center gap-1.5 font-semibold">
                      <AlertTriangle className="w-3 h-3 shrink-0 text-amber-400" />
                      <span>{notice.shortMessage}</span>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {notice.suggestedModels.map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => {
                            setCustomModelMode(false);
                            setAiProviderConfig({ model: s.id });
                          }}
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-medium cursor-pointer ${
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
              </div>
            );
          })()}
          <div className="flex-1 overflow-y-auto p-3 space-y-2.5 text-xs">
            {aiChatMessages.length === 0 ? (
              <div className="space-y-3 py-2">
                <div
                  className={`p-3 rounded-lg border ${
                    isDark ? "border-slate-800 bg-slate-900/50" : "border-slate-200 bg-slate-50"
                  }`}
                >
                  <div className="font-semibold mb-1 flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-indigo-400" />
                    Verified Bio-Compiler Copilot
                  </div>
                  <p className={`text-[11px] leading-relaxed ${isDark ? "text-slate-400" : "text-slate-600"}`}>
                    Engine: <strong>{AI_PROVIDER_DEFAULTS[aiProviderConfig.mode].label}</strong>.
                    Every DNA edit is verified for frameshifts, stop codons, protein identity, and
                    Type IIS sites before you apply it.
                  </p>
                </div>
                <div className="space-y-1">
                  <div className="text-[10px] uppercase tracking-wider opacity-60 font-semibold">
                    Quick Verified Actions
                  </div>
                  {[
                    "Audit this plasmid for cloning & CDS issues",
                    "Domesticate BsaI silently",
                    "Codon optimize for human",
                    "Design PCR primers for selection",
                    "Design SpCas9 CRISPR guides",
                  ].map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => void handleSendChat(q)}
                      className={`w-full text-left px-2.5 py-1.5 rounded-md border text-[11px] transition-colors cursor-pointer ${
                        isDark
                          ? "border-slate-800 bg-slate-900/40 hover:border-indigo-500/40 hover:bg-indigo-500/10"
                          : "border-slate-200 bg-white hover:border-indigo-300 hover:bg-indigo-50"
                      }`}
                    >
                      {q}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              aiChatMessages.map((m) => (
                <div
                  key={m.id}
                  className={`p-2.5 rounded-lg border ${
                    m.role === "user"
                      ? isDark
                        ? "border-indigo-500/30 bg-indigo-500/10 ml-6"
                        : "border-indigo-200 bg-indigo-50 ml-6"
                      : isDark
                        ? "border-slate-800 bg-slate-900/60 mr-2"
                        : "border-slate-200 bg-slate-50 mr-2"
                  }`}
                >
                  {m.providerLabel && (
                    <div className="text-[10px] font-semibold text-indigo-400 mb-1 flex items-center justify-between">
                      <span>{m.providerLabel}</span>
                      {m.badges && m.badges.length > 0 && (
                        <span className="opacity-75">{m.badges.slice(0, 2).join(" · ")}</span>
                      )}
                    </div>
                  )}
                  <div className="whitespace-pre-wrap leading-relaxed">{m.content}</div>
                  {(m.proposalId || m.focusRange) && (
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      {m.proposalId && bioProposals.some((p) => p.id === m.proposalId) && (
                        <button
                          type="button"
                          onClick={() => setActiveProposalId(m.proposalId!)}
                          className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <GitPullRequest className="w-3 h-3" />
                          Review Bio-Diff
                        </button>
                      )}
                      {m.focusRange && (
                        <button
                          type="button"
                          onClick={() =>
                            selectRange(m.focusRange!.start, m.focusRange!.end, false, true)
                          }
                          className={`px-2 py-1 rounded border text-[11px] cursor-pointer ${
                            isDark
                              ? "border-slate-700 hover:bg-slate-800"
                              : "border-slate-300 hover:bg-slate-100"
                          }`}
                        >
                          Focus bp {m.focusRange.start + 1}–{m.focusRange.end}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
            {chatBusy && (
              <div
                role="status"
                aria-live="polite"
                data-testid="pstash-ai-thinking-card"
                className={`p-2.5 rounded-lg border mr-2 space-y-2 ${
                  isDark
                    ? "border-indigo-500/45 bg-indigo-500/10 text-slate-100"
                    : "border-indigo-300 bg-indigo-50/70 text-slate-900"
                }`}
              >
                <div className="flex items-center gap-2 text-[11px]">
                  <span className="inline-flex items-center gap-1 shrink-0" aria-hidden="true">
                    <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-bounce [animation-delay:0ms]" />
                    <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-bounce [animation-delay:150ms]" />
                    <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-bounce [animation-delay:300ms]" />
                  </span>
                  <span className="flex-1 min-w-0 truncate">
                    <strong className="text-indigo-400">
                      {AI_PROVIDER_DEFAULTS[aiProviderConfig.mode].label.split(" (")[0]}
                    </strong>{" "}
                    · {chatPhase}
                  </span>
                  <span className="font-mono text-[10.5px] opacity-70 shrink-0">
                    {(elapsedMs / 1000).toFixed(1)}s
                  </span>
                </div>
                {streamingText && (
                  <div className="whitespace-pre-wrap leading-relaxed text-xs border-t border-indigo-500/20 pt-2">
                    {streamingText}
                    <span
                      className="inline-block w-1.5 h-3 ml-0.5 align-text-bottom bg-indigo-400 animate-pulse"
                      aria-hidden="true"
                    />
                  </div>
                )}
                <div ref={streamEndRef} />
              </div>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleSendChat();
            }}
            className={`p-2.5 border-t flex items-center gap-1.5 ${
              isDark ? "border-slate-800 bg-[#0B0E15]" : "border-slate-200 bg-slate-50"
            }`}
          >
            {aiChatMessages.length > 0 && (
              <button
                type="button"
                onClick={clearAiChat}
                className="p-1.5 rounded hover:bg-slate-500/20 opacity-65 hover:opacity-100 cursor-pointer"
                title="Clear chat"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
            )}
            <input
              type="text"
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              placeholder="Ask Bio-AI or run verified edit…"
              className={`flex-1 h-8 px-2.5 rounded-md text-xs outline-none border ${
                isDark
                  ? "bg-[#111622] border-slate-700 text-slate-100 placeholder:text-slate-500 focus:border-indigo-500"
                  : "bg-white border-slate-300 text-slate-900 placeholder:text-slate-400 focus:border-indigo-500"
              }`}
            />
            <button
              type="submit"
              disabled={chatBusy || !chatInput.trim()}
              className="h-8 px-2.5 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white cursor-pointer"
              aria-label="Send message"
            >
              {chatBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
            </button>
          </form>
        </div>
      )}

      {/* TAB 2: GOAL-DRIVEN CLONING COMPOSER */}
      {tab === "composer" && (
        <div className="flex-1 overflow-y-auto p-3 space-y-3 text-xs">
          <div
            className={`p-2.5 rounded-lg border ${
              isDark ? "border-indigo-500/30 bg-indigo-500/10" : "border-indigo-200 bg-indigo-50"
            }`}
          >
            <div className="font-semibold mb-0.5">Intent → Bench-Ready Cloning Kit</div>
            <p className={`text-[11px] ${isDark ? "text-slate-300" : "text-slate-700"}`}>
              Runs domestication, assembly, freezer oligo deduplication, and diagnostic gel
              selection in one Bio-Compiler-verified DAG.
            </p>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[11px] font-medium opacity-80">Cloning Goal</label>
            <textarea
              rows={3}
              value={composerPrompt}
              onChange={(e) => setComposerPrompt(e.target.value)}
              placeholder="e.g. Clone eGFP into pUC19 via Golden Gate with N-term 6xHis-TEV, avoid BsaI, reuse freezer oligos"
              className={`w-full p-2 rounded-md border text-xs outline-none ${
                isDark
                  ? "bg-[#0B0E14] border-slate-700 text-slate-100"
                  : "bg-white border-slate-300 text-slate-900"
              }`}
            />
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="block text-[11px] opacity-75 mb-1">Backbone</label>
              <select
                value={composerBackboneId || activeConstructId || ""}
                onChange={(e) => setComposerBackboneId(e.target.value)}
                className={`w-full h-8 px-2 rounded border text-xs ${
                  isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                }`}
              >
                {constructs.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] opacity-75 mb-1">Insert Source</label>
              <select
                value={composerInsertId}
                onChange={(e) => setComposerInsertId(e.target.value)}
                className={`w-full h-8 px-2 rounded border text-xs ${
                  isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                }`}
              >
                <option value="">Auto-detect</option>
                {constructs.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] opacity-75 mb-1">Method</label>
              <select
                value={composerMethod}
                onChange={(e) =>
                  setComposerMethod(
                    e.target.value as "golden_gate" | "gibson" | "restriction" | "topo",
                  )
                }
                className={`w-full h-8 px-2 rounded border text-xs ${
                  isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                }`}
              >
                <option value="golden_gate">Golden Gate</option>
                <option value="gibson">Gibson / NEBuilder HiFi</option>
                <option value="restriction">Restriction / Ligation</option>
                <option value="topo">TOPO TA</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] opacity-75 mb-1">Type IIS Enzyme</label>
              <select
                value={composerEnzyme}
                onChange={(e) => setComposerEnzyme(e.target.value as GoldenGateEnzyme)}
                className={`w-full h-8 px-2 rounded border text-xs ${
                  isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                }`}
              >
                {(["BsaI", "BsmBI", "BbsI", "SapI", "PaqCI"] as const).map((e) => (
                  <option key={e} value={e}>
                    {e}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] opacity-75 mb-1">N-Term Tag</label>
              <select
                value={composerTag}
                onChange={(e) => setComposerTag(e.target.value)}
                className={`w-full h-8 px-2 rounded border text-xs ${
                  isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                }`}
              >
                <option value="">None</option>
                <option value="6xhis-tev">6xHis-TEV</option>
                <option value="6xhis">6xHis</option>
                <option value="flag">FLAG</option>
                <option value="ha">HA</option>
                <option value="gsg">GSG Linker</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] opacity-75 mb-1">Host Organism</label>
              <select
                value={composerOrganism}
                onChange={(e) => setComposerOrganism(e.target.value as TargetOrganism)}
                className={`w-full h-8 px-2 rounded border text-xs ${
                  isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                }`}
              >
                <option value="ecoli">E. coli</option>
                <option value="human">Human</option>
                <option value="mouse">Mouse</option>
                <option value="yeast">Yeast</option>
                <option value="cho">CHO</option>
              </select>
            </div>
          </div>

          <button
            type="button"
            onClick={handleRunComposer}
            className="w-full h-9 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer shadow-sm"
          >
            <Wand2 className="w-4 h-4" />
            Compose Verified Cloning Kit
          </button>
        </div>
      )}

      {/* TAB 3: MULTIMODAL WET-LAB DROP TRIAGE */}
      {tab === "triage" && (
        <div className="flex-1 overflow-y-auto p-3 space-y-3 text-xs">
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (e.dataTransfer.files?.length) void handleTriageFiles(e.dataTransfer.files);
            }}
            className={`p-4 rounded-lg border-2 border-dashed text-center space-y-2 ${
              isDark
                ? "border-slate-700 bg-slate-900/40 hover:border-indigo-500/50"
                : "border-slate-300 bg-slate-50 hover:border-indigo-400"
            }`}
          >
            <Upload className="w-5 h-5 mx-auto text-indigo-400" />
            <div className="font-medium">Drop Sanger (.ab1), Nanopore (.fastq/.fasta), Gel Photos, or Protocol Text</div>
            <p className="text-[11px] opacity-70">
              Auto-matches every colony against all {constructs.length} vault constructs & ranks Clean vs. Mutant.
            </p>
            <input
              ref={triageFileRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) void handleTriageFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              onClick={() => triageFileRef.current?.click()}
              className="px-3 py-1.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold cursor-pointer"
            >
              {triageBusy ? "Triaging…" : "Select Wet-Lab Files"}
            </button>
          </div>

          <div className="space-y-1.5">
            <label className="block text-[11px] opacity-75">
              Or paste protocol / paper snippet / primer list
            </label>
            <textarea
              rows={3}
              value={triageText}
              onChange={(e) => setTriageText(e.target.value)}
              placeholder="Paste methods text, Addgene #IDs, or oligo sequences…"
              className={`w-full p-2 rounded border text-xs outline-none ${
                isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
              }`}
            />
            <button
              type="button"
              disabled={!triageText.trim()}
              onClick={() => void handleTriageFiles([])}
              className={`w-full h-8 rounded border text-xs font-medium disabled:opacity-40 cursor-pointer ${
                isDark
                  ? "border-slate-700 hover:bg-slate-800"
                  : "border-slate-300 hover:bg-slate-100"
              }`}
            >
              Extract Addgene IDs, Oligos & Enzymes
            </button>
          </div>

          {triageReport && (
            <div className="space-y-2.5 pt-1">
              <div className="flex items-center justify-between">
                <span className="font-semibold">
                  {triageReport.colonies.length > 0
                    ? `Triage Results (${triageReport.cleanCount}/${triageReport.colonies.length} Clean)`
                    : triageReport.gelImageNames.length > 0
                      ? `Triage Results (${triageReport.gelImageNames.length} Gel Photo${triageReport.gelImageNames.length === 1 ? "" : "s"})`
                      : `Triage Results (${triageReport.totalFiles} File${triageReport.totalFiles === 1 ? "" : "s"})`}
                </span>
                <div className="flex gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      createNoteWithContent(
                        `Colony Triage ${triageReport.createdAt.slice(0, 10)}`,
                        triageReport.elnMarkdown,
                        ["colony-triage", "sequencing"],
                      );
                      addToast({ kind: "success", title: "Saved Colony Triage to ELN" });
                    }}
                    className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold cursor-pointer"
                  >
                    Save to ELN
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void copyToClipboard(
                        rowsToGoogleSheetsTsv(buildColonyTriageSheetRows(triageReport)),
                        "Colony Triage TSV for Google Sheets",
                      )
                    }
                    className="px-2 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-semibold cursor-pointer"
                  >
                    Copy Sheet
                  </button>
                </div>
              </div>

              {triageReport.colonies.map((c, idx) => (
                <div
                  key={`${c.fileName}-${idx}`}
                  className={`p-2 rounded border space-y-0.5 ${
                    c.verdict === "clean" || c.verdict === "silent_only"
                      ? isDark
                        ? "border-emerald-500/30 bg-emerald-500/10"
                        : "border-emerald-300 bg-emerald-50"
                      : isDark
                        ? "border-rose-500/30 bg-rose-500/10"
                        : "border-rose-300 bg-rose-50"
                  }`}
                >
                  <div className="flex items-center justify-between font-medium">
                    <span className="truncate">{c.fileName}</span>
                    <span className="uppercase text-[10px] font-bold">{c.verdict}</span>
                  </div>
                  <div className="text-[11px] opacity-80">{c.note}</div>
                </div>
              ))}

              {triageReport.gelImageNames.length > 0 && (
                <div
                  className={`p-2.5 rounded border space-y-1.5 ${
                    isDark
                      ? "border-sky-500/30 bg-sky-500/10"
                      : "border-sky-200 bg-sky-50"
                  }`}
                >
                  <div className="flex items-center justify-between font-semibold text-[11px]">
                    <span>
                      Attached Gel Photos ({triageReport.gelImageNames.length})
                    </span>
                    <span className="uppercase text-[10px] font-bold opacity-80">
                      Visual Evidence
                    </span>
                  </div>
                  <ul className="space-y-1">
                    {triageReport.gelImageNames.map((name, idx) => (
                      <li
                        key={`${name}-${idx}`}
                        className={`px-2 py-1 rounded border font-mono text-[10px] truncate ${
                          isDark
                            ? "border-slate-800 bg-slate-900/70"
                            : "border-sky-200/80 bg-white"
                        }`}
                      >
                        {name}
                      </li>
                    ))}
                  </ul>
                  <p className="text-[11px] opacity-80 leading-snug">
                    Gel images are logged as visual evidence in the ELN report. For simulated restriction digest bands, open the Gel tab in the right inspector.
                  </p>
                </div>
              )}

              {triageReport.extracted.extractedOligos.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold">
                    Extracted Oligos ({triageReport.extracted.extractedOligos.length})
                  </div>
                  {triageReport.extracted.extractedOligos.slice(0, 8).map((o, idx) => (
                    <div
                      key={`${o.name}-${o.sequence}-${idx}`}
                      className={`flex items-center justify-between gap-2 px-2 py-1 rounded border font-mono text-[10px] ${
                        isDark ? "border-slate-800 bg-slate-900" : "border-slate-200 bg-white"
                      }`}
                    >
                      <span className="font-sans font-medium">{o.name}</span>
                      <span className="truncate opacity-75">{o.sequence}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: NOTION & GOOGLE WORKSPACE INTEGRATIONS HUB */}
      {tab === "integrations" && (
        <div className="flex-1 overflow-y-auto p-3 space-y-4 text-xs">
          {/* Notion Card */}
          <div
            className={`p-3 rounded-lg border space-y-2.5 ${
              isDark ? "border-slate-800 bg-slate-900/50" : "border-slate-200 bg-slate-50"
            }`}
          >
            <div className="flex items-center justify-between">
              <div className="font-semibold flex items-center gap-1.5">
                <BookOpen className="w-4 h-4 text-indigo-400" />
                Notion Lab Notebook
              </div>
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                  notionConfig.token
                    ? "bg-emerald-500/15 text-emerald-400"
                    : "bg-slate-500/15 text-slate-400"
                }`}
              >
                {notionConfig.token ? notionConfig.workspaceName || "Connected" : "Markdown Mode"}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={!activeConstruct || syncBusy !== null}
                onClick={() => void handleNotionPushConstruct()}
                className="h-8 px-2 rounded bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer"
              >
                {syncBusy === "notion_construct" ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Upload className="w-3 h-3" />
                )}
                Push Plasmid
              </button>
              <button
                type="button"
                disabled={syncBusy !== null}
                onClick={() => void handleNotionPushEln()}
                className={`h-8 px-2 rounded border text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer ${
                  isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                }`}
              >
                {syncBusy === "notion_eln" ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <BookOpen className="w-3 h-3" />
                )}
                Push ELN Note
              </button>
            </div>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={pullNotionId}
                onChange={(e) => setPullNotionId(e.target.value)}
                placeholder="Notion Page ID to pull into ELN…"
                className={`flex-1 h-7 px-2 rounded border text-[11px] ${
                  isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                }`}
              />
              <button
                type="button"
                disabled={syncBusy !== null}
                onClick={() => void handleNotionPull()}
                className={`h-7 px-2.5 rounded border text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                  isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                }`}
              >
                <Download className="w-3 h-3" />
                Pull
              </button>
            </div>
          </div>

          {/* Google Workspace Card */}
          <div
            className={`p-3 rounded-lg border space-y-2.5 ${
              isDark ? "border-slate-800 bg-slate-900/50" : "border-slate-200 bg-slate-50"
            }`}
          >
            <div className="flex items-center justify-between">
              <div className="font-semibold flex items-center gap-1.5">
                <Cloud className="w-4 h-4 text-sky-400" />
                Google Workspace (Drive · Docs · Sheets · Slides)
              </div>
              <span
                className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                  googleConfig.accessToken || loadGoogleOAuthSession().refreshToken
                    ? "bg-emerald-500/15 text-emerald-400"
                    : "bg-slate-500/15 text-slate-400"
                }`}
              >
                {googleConfig.accessToken || loadGoogleOAuthSession().refreshToken
                  ? "Cloud Live"
                  : "TSV / Local"}
              </span>
            </div>

            {/* Zero-OAuth Local Google Drive for Desktop */}
            <div
              className={`p-2 rounded border space-y-1.5 ${
                isDark ? "border-slate-800 bg-[#0B0E14]" : "border-slate-200 bg-white"
              }`}
            >
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-medium inline-flex items-center gap-1">
                  <HardDrive className="w-3.5 h-3.5 text-emerald-400" />
                  Google Drive for Desktop (Zero-OAuth)
                </span>
                <button
                  type="button"
                  onClick={() => void handleDetectLocalDrive()}
                  className="text-indigo-400 hover:underline cursor-pointer"
                >
                  Detect
                </button>
              </div>
              {localDrives.length > 0 && (
                <select
                  value={googleConfig.localDriveFolderPath}
                  onChange={(e) => setGoogleConfig({ localDriveFolderPath: e.target.value })}
                  className={`w-full h-7 px-1.5 rounded border text-[11px] ${
                    isDark ? "bg-slate-900 border-slate-700" : "bg-slate-50 border-slate-300"
                  }`}
                >
                  {localDrives.map((d) => (
                    <option key={d.path} value={d.path}>
                      {d.label}
                    </option>
                  ))}
                </select>
              )}
              {googleConfig.localDriveFolderPath && (
                <button
                  type="button"
                  disabled={offline || !activeConstruct || syncBusy !== null}
                  onClick={() => void handleSyncToLocalDrive()}
                  className="w-full h-7 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold inline-flex items-center justify-center gap-1 cursor-pointer"
                >
                  <FolderSync className="w-3 h-3" />
                  Sync {activeConstruct?.name ?? "Construct"} (.dna + .json + .md)
                </button>
              )}
            </div>

            {/* Cloud Google Drive / Docs / Sheets / Slides buttons */}
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={!activeConstruct || syncBusy !== null}
                onClick={() => void handleGoogleAction("drive_upload")}
                className={`h-8 px-2 rounded border text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer ${
                  isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                }`}
              >
                <Upload className="w-3 h-3 text-sky-400" />
                Drive (.dna)
              </button>
              <button
                type="button"
                disabled={!activeConstruct || syncBusy !== null}
                onClick={() => void handleGoogleAction("doc_construct")}
                className={`h-8 px-2 rounded border text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer ${
                  isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                }`}
              >
                <FileText className="w-3 h-3 text-blue-400" />
                Google Doc
              </button>
              <button
                type="button"
                disabled={syncBusy !== null}
                onClick={() => void handleGoogleAction("sheet_plasmids")}
                className={`h-8 px-2 rounded border text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer ${
                  isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                }`}
              >
                <FileSpreadsheet className="w-3 h-3 text-emerald-400" />
                Plasmids Sheet
              </button>
              <button
                type="button"
                disabled={syncBusy !== null}
                onClick={() => void handleGoogleAction("sheet_oligos")}
                className={`h-8 px-2 rounded border text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer ${
                  isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                }`}
              >
                <FileSpreadsheet className="w-3 h-3 text-emerald-400" />
                Oligos Sheet
              </button>
              <button
                type="button"
                disabled={!activeConstruct || syncBusy !== null}
                onClick={() => void handleGoogleAction("slides_construct")}
                className={`col-span-2 h-8 px-2 rounded border text-[11px] font-medium inline-flex items-center justify-center gap-1 cursor-pointer ${
                  isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                }`}
              >
                <Presentation className="w-3 h-3 text-amber-400" />
                Create Google Slides Plasmid Summary
              </button>
            </div>

            {/* Two-Way Pull from Google Docs & Sheets */}
            <div className="space-y-1.5 pt-1">
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={pullGoogleDocId}
                  onChange={(e) => setPullGoogleDocId(e.target.value)}
                  placeholder="Google Doc ID to pull protocol…"
                  className={`flex-1 h-7 px-2 rounded border text-[11px] ${
                    isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                  }`}
                />
                <button
                  type="button"
                  onClick={() => void handleGoogleAction("doc_pull")}
                  className={`h-7 px-2 rounded border text-[11px] cursor-pointer ${
                    isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                  }`}
                >
                  Pull Doc
                </button>
              </div>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={pullGoogleSheetId}
                  onChange={(e) => setPullGoogleSheetId(e.target.value)}
                  placeholder="Google Sheet ID to import oligos…"
                  className={`flex-1 h-7 px-2 rounded border text-[11px] ${
                    isDark ? "bg-[#0B0E14] border-slate-700" : "bg-white border-slate-300"
                  }`}
                />
                <button
                  type="button"
                  onClick={() => void handleGoogleAction("sheet_pull")}
                  className={`h-7 px-2 rounded border text-[11px] cursor-pointer ${
                    isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-white"
                  }`}
                >
                  Pull Oligos
                </button>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className={`w-full h-8 rounded-md border text-[11px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer ${
              isDark ? "border-slate-700 hover:bg-slate-800" : "border-slate-300 hover:bg-slate-100"
            }`}
          >
            <Settings className="w-3.5 h-3.5" />
            Configure Notion, Google & AI Provider Tokens
          </button>
        </div>
      )}
    </aside>
  );
};
