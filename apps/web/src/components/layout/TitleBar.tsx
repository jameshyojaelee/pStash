import React, { useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Camera,
  ChevronDown,
  CircleDot,
  Columns2,
  Command,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileSpreadsheet,
  GitMerge,
  HelpCircle,
  Keyboard,
  Link2,
  Moon,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  Radio,
  Redo2,
  RefreshCw,
  Send,
  Settings,
  Share2,
  ShieldCheck,
  Sparkles,
  Sun,
  Terminal,
  Undo2,
  X,
} from "lucide-react";
import { type Construct } from "@pstash/bio-core";
import {
  type MapMode,
  type ViewMode,
  useWorkbenchStore,
} from "../../store/workbench-store";
import {
  ContextMenu,
  type ContextMenuItem,
  VerificationStatusIcon,
  formatShortcut,
  isMacPlatform,
  isOsiMobileHost,
  isTauriEnvironment,
} from "../common";
import { useStrictOffline } from "../../lib/offline";
import { dispatchStudioHandoff } from "../../lib/osi-handoff";
import {
  formatPlatformLabel,
  installSignedDesktopUpdate,
  openReleaseDownload,
} from "../../lib/update-checker";
import { OsiMobileTitleBar } from "./OsiMobileTitleBar";
import {
  EXPORT_ITEMS,
  LinearDnaIcon,
  STUDIO_MENU_ITEMS,
  copyConstructDeepLink,
  copyConstructEmbedLink,
} from "./title-bar-shared";

export const TitleBar: React.FC = () => {
  const constructs = useWorkbenchStore((s) => s.constructs);
  const openTabIds = useWorkbenchStore((s) => s.openTabIds);
  const activeConstructId = useWorkbenchStore((s) => s.activeConstructId);
  const dirtyConstructIds = useWorkbenchStore((s) => s.dirtyConstructIds);
  const persistenceStatus = useWorkbenchStore((s) => s.persistenceStatus);
  const viewMode = useWorkbenchStore((s) => s.viewMode);
  const mapMode = useWorkbenchStore((s) => s.mapMode);
  const theme = useWorkbenchStore((s) => s.theme);
  const leftSidebarOpen = useWorkbenchStore((s) => s.leftSidebarOpen);
  const rightInspectorOpen = useWorkbenchStore((s) => s.rightInspectorOpen);
  const terminalOpen = useWorkbenchStore((s) => s.terminalOpen);
  const wsBridgeStatus = useWorkbenchStore((s) => s.wsBridgeStatus);
  const undoStack = useWorkbenchStore((s) => s.undoStack);
  const redoStack = useWorkbenchStore((s) => s.redoStack);

  const selectConstruct = useWorkbenchStore((s) => s.selectConstruct);
  const closeTab = useWorkbenchStore((s) => s.closeTab);
  const renameConstruct = useWorkbenchStore((s) => s.renameConstruct);
  const duplicateConstruct = useWorkbenchStore((s) => s.duplicateConstruct);
  const toggleTopology = useWorkbenchStore((s) => s.toggleTopology);
  const exportConstruct = useWorkbenchStore((s) => s.exportConstruct);
  const setNewConstructOpen = useWorkbenchStore((s) => s.setNewConstructOpen);
  const setViewMode = useWorkbenchStore((s) => s.setViewMode);
  const setMapMode = useWorkbenchStore((s) => s.setMapMode);
  const toggleTheme = useWorkbenchStore((s) => s.toggleTheme);
  const setLeftSidebarOpen = useWorkbenchStore((s) => s.setLeftSidebarOpen);
  const setRightInspectorOpen = useWorkbenchStore((s) => s.setRightInspectorOpen);
  const setTerminalOpen = useWorkbenchStore((s) => s.setTerminalOpen);
  const setCommandPaletteOpen = useWorkbenchStore((s) => s.setCommandPaletteOpen);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const setLimsOpen = useWorkbenchStore((s) => s.setLimsOpen);
  const aiSidebarOpen = useWorkbenchStore((s) => s.aiSidebarOpen);
  const setAiSidebarOpen = useWorkbenchStore((s) => s.setAiSidebarOpen);
  const bioProposalsCount = useWorkbenchStore((s) => s.bioProposals.length);
  const setOrderPlannerOpen = useWorkbenchStore((s) => s.setOrderPlannerOpen);
  const setQuickStartOpen = useWorkbenchStore((s) => s.setQuickStartOpen);
  const setShortcutsOpen = useWorkbenchStore((s) => s.setShortcutsOpen);
  const setScientificValidationOpen = useWorkbenchStore(
    (s) => s.setScientificValidationOpen,
  );
  const openGuide = useWorkbenchStore((s) => s.openGuide);
  const openWizard = useWorkbenchStore((s) => s.openWizard);
  const undo = useWorkbenchStore((s) => s.undo);
  const redo = useWorkbenchStore((s) => s.redo);
  const offline = useStrictOffline();
  const updateInfo = useWorkbenchStore((s) => s.updateInfo);
  const updateSkippedVersion = useWorkbenchStore((s) => s.updateSkippedVersion);
  const updateChecking = useWorkbenchStore((s) => s.updateChecking);
  const checkForUpdates = useWorkbenchStore((s) => s.checkForUpdates);
  const skipUpdateVersion = useWorkbenchStore((s) => s.skipUpdateVersion);

  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [helpMenuOpen, setHelpMenuOpen] = useState(false);
  const [studiosMenuOpen, setStudiosMenuOpen] = useState(false);
  const [updateMenuOpen, setUpdateMenuOpen] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateInstallError, setUpdateInstallError] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [tabContextMenu, setTabContextMenu] = useState<{
    x: number;
    y: number;
    construct: Construct;
  } | null>(null);

  const exportMenuRef = useRef<HTMLDivElement>(null);
  const helpMenuRef = useRef<HTMLDivElement>(null);
  const studiosMenuRef = useRef<HTMLDivElement>(null);
  const updateMenuRef = useRef<HTMLDivElement>(null);
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!exportMenuOpen && !helpMenuOpen && !studiosMenuOpen && !updateMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (exportMenuOpen && exportMenuRef.current && !exportMenuRef.current.contains(target)) {
        setExportMenuOpen(false);
      }
      if (helpMenuOpen && helpMenuRef.current && !helpMenuRef.current.contains(target)) {
        setHelpMenuOpen(false);
      }
      if (studiosMenuOpen && studiosMenuRef.current && !studiosMenuRef.current.contains(target)) {
        setStudiosMenuOpen(false);
      }
      if (updateMenuOpen && updateMenuRef.current && !updateMenuRef.current.contains(target)) {
        setUpdateMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setExportMenuOpen(false);
        setHelpMenuOpen(false);
        setStudiosMenuOpen(false);
        setUpdateMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [exportMenuOpen, helpMenuOpen, studiosMenuOpen, updateMenuOpen]);

  const isDark = theme === "dark";
  const osiMobile = isOsiMobileHost();
  const isMacTauri = isTauriEnvironment() && isMacPlatform() && !osiMobile;
  const openTabs = openTabIds
    .map((id) => constructs.find((c) => c.id === id))
    .filter((c): c is NonNullable<typeof c> => Boolean(c));
  const activeConstruct =
    constructs.find((c) => c.id === activeConstructId) ?? null;

  const canUndo = undoStack.length > 0;
  const canRedo = redoStack.length > 0;
  const lastUndoSummary = undoStack[undoStack.length - 1]?.summary;
  const lastRedoSummary = redoStack[redoStack.length - 1]?.summary;
  const undoTooltip = canUndo
    ? `Undo: ${lastUndoSummary} (${formatShortcut("Z", { mod: true })})`
    : `Undo (${formatShortcut("Z", { mod: true })})`;
  const redoTooltip = canRedo
    ? `Redo: ${lastRedoSummary} (${formatShortcut("Z", { mod: true, shift: true })})`
    : `Redo (${formatShortcut("Z", { mod: true, shift: true })})`;

  const isLinearActive = activeConstruct?.topology === "linear";
  const displayedMapMode: MapMode = isLinearActive ? "linear" : mapMode;

  const viewOptions: Array<{ id: ViewMode; label: string; shortcut: string }> = [
    { id: "map", label: "Map", shortcut: formatShortcut("1", { alt: true, shift: true }) },
    { id: "split", label: "Split", shortcut: formatShortcut("2", { alt: true, shift: true }) },
    { id: "sequence", label: "Sequence", shortcut: formatShortcut("3", { alt: true, shift: true }) },
    { id: "notebook", label: "Notebook", shortcut: formatShortcut("N", { mod: true, shift: true }) },
  ];

  const mapOptions: Array<{ id: MapMode; label: string; icon: React.ReactNode }> = [
    { id: "circular", label: "Circular", icon: <CircleDot className="w-3.5 h-3.5" /> },
    { id: "linear", label: "Linear", icon: <LinearDnaIcon className="w-3.5 h-3.5" /> },
  ];

  const commitRename = () => {
    if (renamingId && renameDraft.trim()) {
      renameConstruct(renamingId, renameDraft.trim());
    }
    setRenamingId(null);
    setRenameDraft("");
  };

  const handleStudioHandoff = async (targetApp: "figsmith" | "sigcurve") => {
    if (!activeConstruct) return;
    setExportMenuOpen(false);
    const { activeEnzymes, addToast } = useWorkbenchStore.getState();
    const label = targetApp === "figsmith" ? "FigSmith" : "SigCurve";
    try {
      const res = await dispatchStudioHandoff(
        targetApp,
        activeConstruct,
        targetApp === "figsmith"
          ? { mapMode: displayedMapMode, enzymes: activeEnzymes }
          : undefined,
      );
      if (res.status === "sent") {
        addToast({
          kind: "success",
          title: `Sent ${activeConstruct.name} to ${label}`,
          description: res.filename,
        });
      } else if (res.status === "saved") {
        addToast({
          kind: "success",
          title: `Saved ${label} handoff (${res.filename})`,
          description: res.path ?? res.note,
        });
      } else if (res.status === "error") {
        addToast({
          kind: "error",
          title: `Handoff to ${label} failed`,
          description: res.error,
        });
      }
    } catch (err) {
      addToast({
        kind: "error",
        title: `Handoff to ${label} failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const tabMenuItems: ContextMenuItem[] = tabContextMenu
    ? [
        {
          id: "rename",
          label: "Rename Construct",
          icon: <Pencil className="w-3.5 h-3.5" />,
          onSelect: () => {
            setRenamingId(tabContextMenu.construct.id);
            setRenameDraft(tabContextMenu.construct.name);
          },
        },
        {
          id: "duplicate",
          label: "Duplicate Construct",
          icon: <Copy className="w-3.5 h-3.5" />,
          onSelect: () => duplicateConstruct(tabContextMenu.construct.id),
        },
        {
          id: "topology",
          label:
            tabContextMenu.construct.topology === "circular"
              ? "Convert to Linear"
              : "Convert to Circular",
          icon: <RefreshCw className="w-3.5 h-3.5" />,
          disabled: tabContextMenu.construct.moleculeType === "protein",
          onSelect: () => toggleTopology(tabContextMenu.construct.id),
        },
        {
          id: "export-dna",
          label: "Export SnapGene (.dna)",
          icon: <Download className="w-3.5 h-3.5" />,
          separatorBefore: true,
          onSelect: () => exportConstruct(tabContextMenu.construct, "dna"),
        },
        {
          id: "export-gb",
          label: "Export GenBank (.gb)",
          icon: <Download className="w-3.5 h-3.5" />,
          onSelect: () => exportConstruct(tabContextMenu.construct, "gb"),
        },
        {
          id: "export-svg",
          label: "Export Vector Map (.svg)",
          icon: <Download className="w-3.5 h-3.5" />,
          onSelect: () => exportConstruct(tabContextMenu.construct, "svg"),
        },
        {
          id: "export-pdf",
          label: "Export Vector PDF Report (.pdf)",
          icon: <Download className="w-3.5 h-3.5" />,
          onSelect: () => exportConstruct(tabContextMenu.construct, "pdf"),
        },
        {
          id: "close-tab",
          label: "Close Tab",
          icon: <X className="w-3.5 h-3.5" />,
          separatorBefore: true,
          onSelect: () => closeTab(tabContextMenu.construct.id),
        },
      ]
    : [];

  // The hosted iOS/iPadOS chrome is touch-first and never has room for this toolbar
  if (osiMobile) return <OsiMobileTitleBar />;

  return (
    <header
      data-tauri-drag-region
      className={`h-11 shrink-0 flex items-center gap-1.5 border-b px-2.5 select-none transition-colors ${
        isMacTauri ? "pl-[76px]" : "pl-2.5"
      } ${
        isDark
          ? "bg-[#10131C]/95 border-white/[0.07] text-slate-200"
          : "bg-[#F8FAFC]/95 border-slate-200/90 text-slate-800"
      }`}
    >
      {/* Left: Brand & Sidebar Toggle */}
      <div data-tauri-drag-region className="flex items-center gap-1.5 shrink-0">
        <div data-tauri-drag-region className="flex items-center gap-1.5 pr-0.5">
          <img
            data-tauri-drag-region
            src="./favicon.svg"
            alt=""
            aria-hidden="true"
            className="w-6 h-6 rounded-md pointer-events-none select-none shadow-2xs"
          />
          <span
            data-tauri-drag-region
            className="text-[13px] font-semibold tracking-[-0.015em] hidden 2xl:inline"
          >
            pStash
          </span>
        </div>

        <button
          type="button"
          onClick={() => setLeftSidebarOpen(!leftSidebarOpen)}
          aria-label="Toggle Left Vault Sidebar"
          aria-pressed={leftSidebarOpen}
          title={`Toggle Vault Sidebar (${formatShortcut("B", { mod: true })})`}
          className={`p-1.5 rounded-md transition-colors cursor-pointer ${
            leftSidebarOpen
              ? isDark
                ? "bg-white/[0.08] text-slate-100"
                : "bg-slate-200/80 text-slate-900"
              : isDark
                ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200"
                : "text-slate-600 hover:bg-slate-200/60 hover:text-slate-900"
          }`}
        >
          <PanelLeft className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Center-Left: Keyboard-Accessible Construct Tablist + Non-Scrolling Native Drag Spacer (M5) */}
      <div className="flex-1 min-w-0 h-full flex items-center gap-1">
        <div className="min-w-0 max-w-full flex items-center gap-1 py-1">
          <div
            role="tablist"
            aria-label="Open constructs"
            className="flex items-center gap-1 min-w-0 overflow-x-auto no-scrollbar"
          >
          {openTabs.map((construct, tabIdx) => {
            const isActive = construct.id === activeConstructId;
            const isDirty = dirtyConstructIds.includes(construct.id) && persistenceStatus !== "saved";
            const verifyStatus = construct.metadata.inventory?.sequenceVerified ?? "unverified";
            const isRenaming = renamingId === construct.id;

            return (
              <div
                key={construct.id}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabContextMenu({ x: e.clientX, y: e.clientY, construct });
                }}
                className={`group flex items-center gap-0.5 h-7 rounded-md text-xs font-medium shrink-0 max-w-[200px] border transition-all ${
                  isActive
                    ? isDark
                      ? "bg-[#1A1E2B] border-white/[0.12] text-slate-100 shadow-sm"
                      : "bg-white border-slate-300/90 text-slate-900 shadow-xs"
                    : isDark
                      ? "bg-transparent border-transparent text-slate-400 hover:bg-white/[0.04] hover:text-slate-200"
                      : "bg-transparent border-transparent text-slate-600 hover:bg-slate-200/60 hover:text-slate-900"
                }`}
              >
                {isRenaming ? (
                  <input
                    type="text"
                    autoFocus
                    value={renameDraft}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onBlur={commitRename}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitRename();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setRenamingId(null);
                      }
                    }}
                    aria-label={`Rename ${construct.name}`}
                    className={`min-h-6 py-0.5 px-2 mx-0.5 w-32 rounded border text-xs ${
                      isDark
                        ? "bg-[#0B0D12] border-cyan-400 text-slate-100"
                        : "bg-white border-indigo-500 text-slate-900"
                    }`}
                  />
                ) : (
                  <button
                    ref={(el) => {
                      tabButtonRefs.current[tabIdx] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => selectConstruct(construct.id)}
                    onDoubleClick={() => {
                      setRenamingId(construct.id);
                      setRenameDraft(construct.name);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowRight") {
                        e.preventDefault();
                        const nextIdx = (tabIdx + 1) % openTabs.length;
                        const next = openTabs[nextIdx];
                        if (next) {
                          selectConstruct(next.id);
                          tabButtonRefs.current[nextIdx]?.focus();
                        }
                      } else if (e.key === "ArrowLeft") {
                        e.preventDefault();
                        const prevIdx = (tabIdx - 1 + openTabs.length) % openTabs.length;
                        const prev = openTabs[prevIdx];
                        if (prev) {
                          selectConstruct(prev.id);
                          tabButtonRefs.current[prevIdx]?.focus();
                        }
                      } else if (e.key === "Home") {
                        e.preventDefault();
                        const first = openTabs[0];
                        if (first) {
                          selectConstruct(first.id);
                          tabButtonRefs.current[0]?.focus();
                        }
                      } else if (e.key === "End") {
                        e.preventDefault();
                        const lastIdx = openTabs.length - 1;
                        const last = openTabs[lastIdx];
                        if (last) {
                          selectConstruct(last.id);
                          tabButtonRefs.current[lastIdx]?.focus();
                        }
                      } else if (e.key === "F2") {
                        e.preventDefault();
                        setRenamingId(construct.id);
                        setRenameDraft(construct.name);
                      }
                    }}
                    title={`${construct.name} · Double-click to rename · Right-click for actions`}
                    className="flex items-center gap-1.5 h-full pl-2 pr-1 min-w-0 cursor-pointer"
                  >
                    {construct.topology === "circular" ? (
                      <CircleDot
                        className={`w-3 h-3 shrink-0 ${
                          isActive
                            ? isDark
                              ? "text-cyan-400"
                              : "text-cyan-700"
                            : isDark
                              ? "text-slate-400"
                              : "text-slate-500"
                        }`}
                      />
                    ) : (
                      <LinearDnaIcon
                        className={`w-3 h-3 shrink-0 ${
                          isActive
                            ? isDark
                              ? "text-indigo-400"
                              : "text-indigo-700"
                            : isDark
                              ? "text-slate-400"
                              : "text-slate-500"
                        }`}
                      />
                    )}
                    <span className="truncate">{construct.name}</span>

                    {verifyStatus !== "unverified" && (
                      <VerificationStatusIcon
                        status={verifyStatus}
                        isDark={isDark}
                        size="xs"
                      />
                    )}
                    {isDirty && (
                      <span
                        title="Saving changes..."
                        aria-label="Unsaved changes"
                        className="text-[11px] font-bold text-indigo-400 shrink-0 leading-none"
                      >
                        *
                      </span>
                    )}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => closeTab(construct.id)}
                  aria-label={`Close ${construct.name}`}
                  title={`Close ${construct.name}`}
                  className={`mr-1 p-0.5 rounded opacity-60 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity cursor-pointer ${
                    isDark ? "hover:bg-white/10" : "hover:bg-slate-200"
                  }`}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>

          <button
            type="button"
            onClick={() => setNewConstructOpen(true)}
            aria-label="New Construct"
            title="New Construct (paste DNA/FASTA or import)"
            className={`p-1 rounded-md shrink-0 transition-colors cursor-pointer ${
              isDark
                ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200"
                : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
            }`}
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Dedicated non-scrolling native Tauri drag spacer filling remaining tab strip */}
        <div data-tauri-drag-region className="flex-1 min-w-[28px] h-full" />
      </div>

      {/* Right Controls */}
      <div className="flex items-center gap-1 shrink-0" data-no-drag>
        {/* Undo / Redo (hidden below xl so 1024px tabs stay roomy) */}
        <div className="hidden xl:flex items-center gap-0.5 mr-0.5">
          <button
            type="button"
            disabled={!canUndo}
            onClick={undo}
            aria-label={undoTooltip}
            title={undoTooltip}
            className={`p-1.5 rounded-md transition-colors cursor-pointer disabled:opacity-30 disabled:pointer-events-none ${
              isDark
                ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
            }`}
          >
            <Undo2 className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={!canRedo}
            onClick={redo}
            aria-label={redoTooltip}
            title={redoTooltip}
            className={`p-1.5 rounded-md transition-colors cursor-pointer disabled:opacity-30 disabled:pointer-events-none ${
              isDark
                ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
            }`}
          >
            <Redo2 className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* View Mode Segmented Control */}
        <div
          role="group"
          aria-label="Workbench layout view"
          className={`relative h-7 grid grid-cols-4 items-center p-0.5 rounded-lg border text-[11px] font-medium ${
            isDark
              ? "bg-[#0B0D12] border-white/[0.08]"
              : "bg-slate-200/70 border-slate-300/70"
          }`}
        >
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-[calc((100%-4px)/4)] rounded-md transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
              isDark ? "bg-[#1A1E2B] shadow-xs" : "bg-white shadow-xs"
            }`}
            style={{
              transform: `translateX(${Math.max(
                0,
                viewOptions.findIndex((o) => o.id === viewMode),
              ) * 100}%)`,
            }}
          />
          {viewOptions.map((opt) => {
            const active = viewMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                onClick={() => setViewMode(opt.id)}
                title={`${opt.label} View (${opt.shortcut})`}
                className={`relative z-10 h-full px-2 rounded-md transition-colors flex items-center justify-center gap-1 leading-none cursor-pointer ${
                  active
                    ? isDark
                      ? "text-slate-100"
                      : "text-slate-900"
                    : isDark
                      ? "text-slate-400 hover:text-slate-200"
                      : "text-slate-600 hover:text-slate-900"
                }`}
              >
                {opt.id === "split" && <Columns2 className="w-3 h-3" />}
                {opt.id === "notebook" && <BookOpen className="w-3 h-3" />}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>

        {/* Map Mode Switch (Circular / Linear) */}
        {viewMode !== "sequence" && viewMode !== "notebook" && (
          <div
            role="group"
            aria-label="Map projection"
            className={`relative h-7 hidden sm:grid grid-cols-2 items-center p-0.5 rounded-lg border ${
              isDark
                ? "bg-[#0B0D12] border-white/[0.08]"
                : "bg-slate-200/70 border-slate-300/70"
            }`}
          >
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute top-0.5 bottom-0.5 left-0.5 w-[calc((100%-4px)/2)] rounded-md transition-transform duration-200 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                isDark ? "bg-[#1A1E2B]" : "bg-white shadow-xs"
              }`}
              style={{
                transform: `translateX(${displayedMapMode === "linear" ? 100 : 0}%)`,
              }}
            />
            {mapOptions.map((opt) => {
              const active = displayedMapMode === opt.id;
              const disabled = opt.id === "circular" && Boolean(isLinearActive);
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={disabled}
                  aria-label={`${opt.label} Map`}
                  aria-pressed={active}
                  onClick={() => setMapMode(opt.id)}
                  title={
                    disabled
                      ? "Linear construct — convert to circular to view circular map"
                      : `${opt.label} Map`
                  }
                  className={`relative z-10 h-full px-1.5 rounded-md transition-colors flex items-center justify-center cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed ${
                    active
                      ? isDark
                        ? "text-cyan-300"
                        : "text-cyan-700"
                      : isDark
                        ? "text-slate-400 hover:text-slate-200"
                        : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {opt.icon}
                </button>
              );
            })}
          </div>
        )}

        {/* Studios Dropdown: Public DBs, BLAST, MSA/Phylo, Synthesis/Calc, Cas13/Prime/ICE/NGS, 3D/Biologics, Assays, Campaign, Collab */}
        <div ref={studiosMenuRef} className="relative">
          <button
            type="button"
            onClick={() => {
              setExportMenuOpen(false);
              setHelpMenuOpen(false);
              setStudiosMenuOpen((v) => !v);
            }}
            aria-haspopup="menu"
            aria-expanded={studiosMenuOpen}
            aria-label="Open Scientific Studios"
            title="Public DBs, BLAST, MSA/Tree, Synthesis QC, Cas13/Prime/ICE, 3D AlphaFold, Assays & Campaigns"
            className={`cg-press h-7 px-2 rounded-md border text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer ${
              studiosMenuOpen
                ? "bg-indigo-600 border-indigo-400/40 text-white"
                : isDark
                  ? "bg-[#0B0D12] border-white/[0.09] text-sky-300 hover:border-sky-400/40 hover:bg-sky-500/10"
                  : "bg-white border-slate-300 text-sky-700 hover:bg-sky-50"
            }`}
          >
            <Columns2 className="w-3.5 h-3.5" />
            <span className="hidden xl:inline">Studios</span>
            <ChevronDown className="w-3 h-3 opacity-70" />
          </button>

          {studiosMenuOpen && (
            <div
              role="menu"
              aria-label="pStash Scientific Studios"
              className={`absolute right-0 top-full mt-1.5 z-50 w-72 rounded-xl border p-1.5 shadow-2xl backdrop-blur-xl cg-modal-in space-y-0.5 ${
                isDark
                  ? "bg-[#161A26]/98 border-white/15 text-slate-100"
                  : "bg-white border-slate-200 text-slate-900"
              }`}
            >
              {STUDIO_MENU_ITEMS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setStudiosMenuOpen(false);
                    item.onClick();
                  }}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer ${
                    isDark
                      ? "text-slate-200 hover:bg-indigo-500/20 hover:text-white"
                      : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* LIMS / Registry / Inventory / Structured ELN CTA */}
        <button
          type="button"
          onClick={() => setLimsOpen(true)}
          aria-label="Open LIMS Registry, Inventory and ELN"
          title="Bio-Registry, Freezer/Plate Inventory & Structured ELN"
          className={`cg-press h-7 px-2 rounded-md border text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer ${
            isDark
              ? "bg-[#0B0D12] border-white/[0.09] text-emerald-300 hover:border-emerald-400/40 hover:bg-emerald-500/10"
              : "bg-white border-slate-300 text-emerald-700 hover:bg-emerald-50"
          }`}
        >
          <Database className="w-3.5 h-3.5" />
          <span className="hidden xl:inline">LIMS</span>
        </button>

        {/* IDT / Twist order sheets and experiment planner */}
        <button
          type="button"
          onClick={() => setOrderPlannerOpen(true)}
          aria-label="Open IDT and Twist Order Planner"
          title="Offline IDT & Twist order sheets, experiment planner and limit checks"
          className={`cg-press hidden 2xl:flex h-7 px-2 rounded-md border text-[11px] font-medium items-center gap-1 transition-colors cursor-pointer ${
            isDark
              ? "bg-[#0B0D12] border-white/[0.09] text-cyan-300 hover:border-cyan-400/40 hover:bg-cyan-500/10"
              : "bg-white border-slate-300 text-cyan-700 hover:bg-cyan-50"
          }`}
        >
          <FileSpreadsheet className="w-3.5 h-3.5" />
          <span>Orders</span>
        </button>

        {/* AI Copilot, Cloning Composer, Wet-Lab Triage & Notion/Google Hub */}
        <button
          type="button"
          onClick={() => setAiSidebarOpen(!aiSidebarOpen)}
          aria-pressed={aiSidebarOpen}
          aria-label="Toggle Bio-AI Copilot and Integrations"
          title={`Bio-AI Copilot, Composer & Notion/Google Hub (${formatShortcut("I", { mod: true })})`}
          className={`cg-press relative h-7 px-2 rounded-md border text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer ${
            aiSidebarOpen
              ? "bg-indigo-600 border-indigo-400/40 text-white"
              : isDark
                ? "bg-[#0B0D12] border-white/[0.09] text-indigo-300 hover:border-indigo-400/40 hover:bg-indigo-500/10"
                : "bg-white border-slate-300 text-indigo-700 hover:bg-indigo-50"
          }`}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span className="hidden xl:inline">Bio-AI</span>
          {bioProposalsCount > 0 && (
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
          )}
        </button>

        {/* Quick Clone Wizard CTA */}
        <button
          type="button"
          onClick={() => openWizard()}
          className="cg-press h-7 px-2.5 rounded-md text-xs font-medium tracking-[-0.01em] flex items-center gap-1.5 bg-indigo-600 hover:bg-indigo-500 text-white border border-indigo-400/20 shadow-2xs cursor-pointer"
        >
          <GitMerge className="w-3.5 h-3.5" />
          <span>Clone</span>
        </button>

        {/* Top-Level Export Dropdown */}
        {activeConstruct && (
          <div ref={exportMenuRef} className="relative">
            <button
              type="button"
              onClick={() => {
                setHelpMenuOpen(false);
                setExportMenuOpen((v) => !v);
              }}
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              aria-label="Export active construct"
              title={`Export ${activeConstruct.name}`}
              className={`h-7 px-2 rounded-md border text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer ${
                isDark
                  ? "bg-[#0B0D12] border-white/[0.09] text-slate-200 hover:border-white/20 hover:bg-white/[0.06]"
                  : "bg-white border-slate-300 text-slate-700 hover:bg-slate-100"
              }`}
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Export</span>
              <ChevronDown className="w-3 h-3 opacity-70" />
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                aria-label="Export formats"
                className={`absolute right-0 top-full mt-1.5 z-50 w-64 rounded-xl border p-1 shadow-2xl backdrop-blur-xl cg-modal-in ${
                  isDark
                    ? "bg-[#161A26]/98 border-white/15 text-slate-100"
                    : "bg-white border-slate-200 text-slate-900"
                }`}
              >
                <div
                  className={`px-2.5 py-1 text-[11px] font-semibold truncate ${
                    isDark ? "text-slate-400" : "text-slate-600"
                  }`}
                >
                  Export {activeConstruct.name}
                </div>
                {EXPORT_ITEMS.map((item) => (
                  <button
                    key={item.format}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportMenuOpen(false);
                      exportConstruct(activeConstruct, item.format);
                    }}
                    className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 cursor-pointer ${
                      isDark
                        ? "text-slate-200 hover:bg-indigo-500/20 hover:text-white"
                        : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                    }`}
                  >
                    <span>{item.label}</span>
                    <span
                      className={`font-mono text-[11px] ${
                        isDark ? "text-slate-400" : "text-slate-500"
                      }`}
                    >
                      {item.ext}
                    </span>
                  </button>
                ))}
                {activeConstruct.topology === "circular" && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setExportMenuOpen(false);
                      window.dispatchEvent(new CustomEvent("pstash:export-png"));
                    }}
                    className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 cursor-pointer ${
                      isDark
                        ? "text-slate-200 hover:bg-indigo-500/20 hover:text-white"
                        : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Camera className="w-3.5 h-3.5" />
                      Retina Map Snapshot
                    </span>
                    <span
                      className={`font-mono text-[11px] ${
                        isDark ? "text-slate-400" : "text-slate-500"
                      }`}
                    >
                      .png
                    </span>
                  </button>
                )}
                <div
                  className={`my-1 border-t ${
                    isDark ? "border-white/[0.08]" : "border-slate-200"
                  }`}
                />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    copyConstructDeepLink(activeConstruct);
                  }}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 cursor-pointer ${
                    isDark
                      ? "text-slate-200 hover:bg-indigo-500/20 hover:text-white"
                      : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <Link2 className="w-3.5 h-3.5 text-cyan-400" />
                    <span>Copy pstash:// Deep Link</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setExportMenuOpen(false);
                    copyConstructEmbedLink(activeConstruct);
                  }}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 cursor-pointer ${
                    isDark
                      ? "text-slate-200 hover:bg-indigo-500/20 hover:text-white"
                      : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <Share2 className="w-3.5 h-3.5 text-indigo-400" />
                    <span>Copy Read-Only #embed Link</span>
                  </span>
                </button>
                <div
                  className={`my-1 border-t ${
                    isDark ? "border-white/[0.08]" : "border-slate-200"
                  }`}
                />
                <div
                  className={`px-2.5 py-1 text-[10.5px] font-semibold uppercase tracking-wider ${
                    isDark ? "text-slate-400" : "text-slate-500"
                  }`}
                >
                  Open Science Infra Handoff
                </div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void handleStudioHandoff("figsmith")}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 cursor-pointer ${
                    isDark
                      ? "text-slate-200 hover:bg-violet-500/20 hover:text-white"
                      : "text-slate-700 hover:bg-violet-50 hover:text-violet-800"
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <Send className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                    <span>Send to FigSmith (Vector SVG)</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => void handleStudioHandoff("sigcurve")}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 cursor-pointer ${
                    isDark
                      ? "text-slate-200 hover:bg-violet-500/20 hover:text-white"
                      : "text-slate-700 hover:bg-violet-50 hover:text-violet-800"
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <Send className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span>Send to SigCurve (Structured Table)</span>
                  </span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* Cmd+K Command Palette Trigger Pill */}
        <button
          type="button"
          onClick={() => setCommandPaletteOpen(true)}
          aria-label={`Command Palette (${formatShortcut("K", { mod: true })})`}
          title={`Command Palette (${formatShortcut("K", { mod: true })})`}
          className={`h-7 px-2 rounded-md border text-[11px] font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
            isDark
              ? "bg-[#0B0D12] border-white/[0.09] text-slate-300 hover:border-white/20 hover:text-slate-100"
              : "bg-white border-slate-300/90 text-slate-700 hover:border-slate-400 hover:text-slate-900"
          }`}
        >
          <Command className="w-3 h-3" />
          <span className="hidden xl:inline">Search</span>
          <kbd
            className={`px-1 py-0.5 rounded text-[11px] font-mono leading-none ${
              isDark ? "bg-white/[0.07] text-slate-300" : "bg-slate-100 text-slate-700"
            }`}
          >
            {formatShortcut("K", { mod: true })}
          </kbd>
        </button>

        {/* Live Bridge Status Pill (desktop only) */}
        {!osiMobile && wsBridgeStatus === "connected" && (
          <span
            title="Connected to local pStash CLI / MCP live bridge"
            className={`hidden 2xl:inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium border ${
              isDark
                ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                : "bg-emerald-50 text-emerald-800 border-emerald-300"
            }`}
          >
            <Radio className="w-2.5 h-2.5" />
            Live
          </span>
        )}

        {offline && (
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            title="Strict offline mode is on · Settings → General"
            className={`h-7 px-2 rounded-full border text-[11px] font-medium cursor-pointer transition-colors ${
              isDark
                ? "bg-amber-500/15 border-amber-400/40 text-amber-200 hover:bg-amber-500/25"
                : "bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100"
            }`}
          >
            Offline
          </button>
        )}

        {/* Available Release Update Pill (desktop only) */}
        {!osiMobile && !offline && updateInfo?.updateAvailable && updateInfo.latestVersion !== updateSkippedVersion && (
          <div ref={updateMenuRef} className="relative">
            <button
              type="button"
              onClick={() => {
                setExportMenuOpen(false);
                setHelpMenuOpen(false);
                setStudiosMenuOpen(false);
                setUpdateMenuOpen((v) => !v);
              }}
              aria-expanded={updateMenuOpen}
              aria-haspopup="dialog"
              title={`pStash v${updateInfo.latestVersion} is available — click to download`}
              className={`h-7 px-2 rounded-full border text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer ${
                isDark
                  ? "bg-emerald-500/15 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/25"
                  : "bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100"
              }`}
            >
              <Download className="w-3 h-3" />
              <span>Update v{updateInfo.latestVersion}</span>
            </button>

            {updateMenuOpen && (
              <div
                role="dialog"
                aria-label="Update available"
                className={`absolute right-0 top-full mt-1.5 z-50 w-72 rounded-xl border p-3 shadow-2xl backdrop-blur-xl cg-modal-in ${
                  isDark
                    ? "bg-[#161A26]/98 border-white/15 text-slate-100"
                    : "bg-white border-slate-200 text-slate-900"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold">
                      pStash v{updateInfo.latestVersion} available
                    </div>
                    <div
                      className={`text-[11px] mt-0.5 ${
                        isDark ? "text-slate-400" : "text-slate-500"
                      }`}
                    >
                      Current: v{updateInfo.currentVersion}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label="Close update notice"
                    onClick={() => setUpdateMenuOpen(false)}
                    className={`p-1 rounded cursor-pointer ${
                      isDark
                        ? "text-slate-400 hover:bg-white/[0.08] hover:text-slate-200"
                        : "text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                    }`}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>

                {updateInfo.downloadAssetName && (
                  <div
                    className={`mt-2 px-2 py-1 rounded-md border font-mono text-[10.5px] truncate ${
                      isDark
                        ? "bg-[#0B0D12] border-white/[0.08] text-slate-300"
                        : "bg-slate-50 border-slate-200 text-slate-700"
                    }`}
                  >
                    {updateInfo.downloadAssetName}
                  </div>
                )}

                <button
                  type="button"
                  disabled={updateInstalling}
                  onClick={() => {
                    setUpdateInstallError(null);
                    if (isTauriEnvironment()) {
                      setUpdateInstalling(true);
                      void installSignedDesktopUpdate()
                        .then((outcome) => {
                          if (outcome === "fallback") {
                            setUpdateMenuOpen(false);
                            void openReleaseDownload(updateInfo.downloadUrl);
                          }
                        })
                        .catch((err) => {
                          setUpdateInstallError(
                            err instanceof Error ? err.message : String(err),
                          );
                        })
                        .finally(() => setUpdateInstalling(false));
                    } else {
                      setUpdateMenuOpen(false);
                      void openReleaseDownload(updateInfo.downloadUrl);
                    }
                  }}
                  className="mt-2.5 w-full h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>
                    {updateInstalling
                      ? "Installing signed update…"
                      : isTauriEnvironment()
                        ? "Install & Restart (Signed)"
                        : `Download for ${formatPlatformLabel(updateInfo.platform)}`}
                  </span>
                </button>
                {updateInstallError && (
                  <div className="mt-1.5 text-[10.5px] text-rose-400 break-words">
                    {updateInstallError}
                  </div>
                )}

                <div className="mt-2 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setUpdateMenuOpen(false);
                      void openReleaseDownload(updateInfo.releaseUrl);
                    }}
                    className={`px-2 py-1 rounded-md text-[11px] font-medium flex items-center gap-1 cursor-pointer ${
                      isDark
                        ? "text-cyan-300 hover:bg-white/[0.06]"
                        : "text-indigo-700 hover:bg-slate-100"
                    }`}
                  >
                    <ExternalLink className="w-3 h-3" />
                    <span>Release Notes</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      skipUpdateVersion(updateInfo.latestVersion);
                      setUpdateMenuOpen(false);
                    }}
                    className={`px-2 py-1 rounded-md text-[11px] cursor-pointer ${
                      isDark
                        ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200"
                        : "text-slate-500 hover:bg-slate-100 hover:text-slate-800"
                    }`}
                  >
                    Skip v{updateInfo.latestVersion}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Terminal Drawer Toggle (desktop only) */}
        {!osiMobile && (
          <button
            type="button"
            onClick={() => setTerminalOpen(!terminalOpen)}
            aria-label="Toggle Bio Console & Shell"
            aria-pressed={terminalOpen}
            title={`Bio Console & Shell (${formatShortcut("`", { ctrl: true })})`}
            className={`cg-press p-1.5 rounded-md cursor-pointer ${
              terminalOpen
                ? isDark
                  ? "bg-cyan-500/20 text-cyan-300"
                  : "bg-cyan-100 text-cyan-800"
                : isDark
                  ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200"
                  : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
            }`}
          >
            <Terminal className="w-3.5 h-3.5" />
          </button>
        )}

        {/* Help & Onboarding Menu (?) */}
        <div ref={helpMenuRef} className="relative">
          <button
            type="button"
            onClick={() => {
              setExportMenuOpen(false);
              setHelpMenuOpen((v) => !v);
            }}
            aria-label="Help, Quick-Start Tour & Keyboard Shortcuts"
            aria-haspopup="menu"
            aria-expanded={helpMenuOpen}
            title={`Help & Shortcuts (? / ${formatShortcut("/", { mod: true })})`}
            className={`p-1.5 rounded-md transition-colors cursor-pointer ${
              helpMenuOpen
                ? isDark
                  ? "bg-white/[0.1] text-cyan-300"
                  : "bg-slate-200 text-indigo-700"
                : isDark
                  ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
                  : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
            }`}
          >
            <HelpCircle className="w-3.5 h-3.5" />
          </button>

          {helpMenuOpen && (
            <div
              role="menu"
              aria-label="Help menu"
              className={`absolute right-0 top-full mt-1.5 z-50 w-56 rounded-xl border p-1 shadow-2xl backdrop-blur-xl cg-modal-in ${
                isDark
                  ? "bg-[#161A26]/98 border-white/15 text-slate-100"
                  : "bg-white border-slate-200 text-slate-900"
              }`}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setHelpMenuOpen(false);
                  openGuide();
                }}
                className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 cursor-pointer ${
                  isDark
                    ? "text-slate-200 hover:bg-indigo-500/20"
                    : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                }`}
              >
                <span className="flex items-center gap-2">
                  <BookOpen className="w-3.5 h-3.5 text-violet-400" />
                  <span>User Guide Book</span>
                </span>
                <span
                  className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                    isDark
                      ? "bg-violet-500/20 text-violet-300"
                      : "bg-violet-100 text-violet-700"
                  }`}
                >
                  8 ch
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setHelpMenuOpen(false);
                  setQuickStartOpen(true);
                }}
                className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-2 cursor-pointer ${
                  isDark
                    ? "text-slate-200 hover:bg-indigo-500/20"
                    : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                }`}
              >
                <Sparkles className="w-3.5 h-3.5 text-cyan-500" />
                <span>Quick-Start Tour (4 steps)</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setHelpMenuOpen(false);
                  setShortcutsOpen(true);
                }}
                className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-between gap-2 cursor-pointer ${
                  isDark
                    ? "text-slate-200 hover:bg-indigo-500/20"
                    : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                }`}
              >
                <span className="flex items-center gap-2">
                  <Keyboard className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Keyboard Shortcuts</span>
                </span>
                <kbd
                  className={`font-mono text-[11px] ${
                    isDark ? "text-slate-400" : "text-slate-500"
                  }`}
                >
                  ?
                </kbd>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setHelpMenuOpen(false);
                  setScientificValidationOpen(true);
                }}
                className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-2 cursor-pointer ${
                  isDark
                    ? "text-slate-200 hover:bg-indigo-500/20"
                    : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                <span>Scientific Validation &amp; Self-Test…</span>
              </button>
              {!osiMobile && (
                <button
                  type="button"
                  role="menuitem"
                  disabled={offline || updateChecking}
                  onClick={() => {
                    setHelpMenuOpen(false);
                    void checkForUpdates({ force: true, silent: false });
                  }}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-2 cursor-pointer disabled:opacity-60 ${
                    isDark
                      ? "text-slate-200 hover:bg-indigo-500/20"
                      : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-800"
                  }`}
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 text-emerald-400 ${
                      updateChecking ? "animate-spin" : ""
                    }`}
                  />
                  <span>{updateChecking ? "Checking for Updates…" : "Check for Updates…"}</span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Theme Toggle */}
        <button
          type="button"
          onClick={toggleTheme}
          aria-label={`Switch to ${isDark ? "Light" : "Dark"} Mode`}
          title={`Switch to ${isDark ? "Light" : "Dark"} Mode`}
          className={`cg-press p-1.5 rounded-md cursor-pointer ${
            isDark
              ? "text-slate-400 hover:bg-white/[0.06] hover:text-amber-300"
              : "text-slate-600 hover:bg-slate-200/70 hover:text-indigo-700"
          }`}
        >
          {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
        </button>

        {/* Settings */}
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          aria-label="Settings and AI Agent Setup"
          title="Settings & AI Agent Setup"
          className={`p-1.5 rounded-md transition-colors cursor-pointer ${
            isDark
              ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-100"
              : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
          }`}
        >
          <Settings className="w-3.5 h-3.5" />
        </button>

        {/* Inspector Toggle */}
        <button
          type="button"
          onClick={() => setRightInspectorOpen(!rightInspectorOpen)}
          aria-label="Toggle Right Inspector Panel"
          aria-pressed={rightInspectorOpen}
          title={`Toggle Right Inspector (${formatShortcut("B", { mod: true, shift: true })})`}
          className={`p-1.5 rounded-md transition-colors cursor-pointer ${
            rightInspectorOpen
              ? isDark
                ? "bg-white/[0.08] text-slate-100"
                : "bg-slate-200/80 text-slate-900"
              : isDark
                ? "text-slate-400 hover:bg-white/[0.06] hover:text-slate-200"
                : "text-slate-600 hover:bg-slate-200/70 hover:text-slate-900"
          }`}
        >
          <PanelRight className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Right-Click Tab Context Menu */}
      <ContextMenu
        isOpen={Boolean(tabContextMenu)}
        x={tabContextMenu?.x ?? 0}
        y={tabContextMenu?.y ?? 0}
        items={tabMenuItems}
        isDark={isDark}
        ariaLabel="Construct tab actions"
        onClose={() => setTabContextMenu(null)}
      />
    </header>
  );
};
