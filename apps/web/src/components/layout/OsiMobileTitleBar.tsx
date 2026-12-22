import React, { useEffect, useRef, useState } from "react";
import {
  BookOpen,
  Camera,
  ChevronDown,
  CircleDot,
  Columns2,
  Command,
  Database,
  Download,
  GitMerge,
  HelpCircle,
  Keyboard,
  Link2,
  Moon,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  Redo2,
  Settings,
  Share2,
  ShieldCheck,
  Sparkles,
  Sun,
  Undo2,
  X,
} from "lucide-react";
import { type ViewMode, useWorkbenchStore } from "../../store/workbench-store";
import { VerificationStatusIcon, osiPlatform } from "../common";
import { useStrictOffline } from "../../lib/offline";
import {
  EXPORT_ITEMS,
  LinearDnaIcon,
  STUDIO_MENU_ITEMS,
  copyConstructDeepLink,
  copyConstructEmbedLink,
} from "./title-bar-shared";

const VIEW_SEGMENTS: ReadonlyArray<{ id: ViewMode; label: string; name: string }> = [
  { id: "map", label: "Map", name: "Map view" },
  { id: "sequence", label: "Seq", name: "Sequence view" },
  { id: "split", label: "Split", name: "Split map and sequence view" },
];

/**
 * Map / Seq / Split switch for the hosted iOS/iPadOS chrome. Lives in the bottom bar on
 * phones and in `OsiMobileTitleBar` from 640px up. Each segment is a full 44px target with
 * a smaller visual pill, so it never outgrows the bar that holds it.
 */
export const OsiViewModeSwitch: React.FC<{ className?: string; onSwitch?: () => void }> = ({
  className = "",
  onSwitch,
}) => {
  const viewMode = useWorkbenchStore((s) => s.viewMode);
  const setViewMode = useWorkbenchStore((s) => s.setViewMode);
  const isDark = useWorkbenchStore((s) => s.theme) === "dark";

  return (
    <div
      role="group"
      aria-label="Workbench layout view"
      className={`relative grid grid-cols-3 h-11 min-w-0 ${className}`}
    >
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute inset-x-0 inset-y-1 rounded-lg border ${
          isDark ? "bg-[#0B0D12] border-white/[0.08]" : "bg-slate-200/70 border-slate-300/70"
        }`}
      />
      {VIEW_SEGMENTS.map((seg) => {
        const active = viewMode === seg.id;
        return (
          <button
            key={seg.id}
            type="button"
            aria-label={seg.name}
            aria-pressed={active}
            onClick={() => {
              void osiPlatform.triggerHaptic("selection");
              onSwitch?.();
              setViewMode(seg.id);
            }}
            className="relative h-11 min-w-11 px-0.5 py-1.5 cursor-pointer"
          >
            <span
              className={`h-full px-2 rounded-md flex items-center justify-center text-xs font-semibold transition-colors ${
                active
                  ? isDark
                    ? "bg-violet-500/25 text-violet-100"
                    : "bg-white text-violet-800 shadow-xs"
                  : isDark
                    ? "text-slate-400"
                    : "text-slate-600"
              }`}
            >
              {seg.label}
            </span>
          </button>
        );
      })}
    </div>
  );
};

/**
 * Touch-first title bar rendered instead of the desktop toolbar when pStash runs inside the
 * OpenScienceInfra-iOS host. One 44px row: a horizontally scrolling construct switcher that
 * absorbs all the slack, then a few pinned controls. Everything else lives in the ⋯ menu.
 */
export const OsiMobileTitleBar: React.FC = () => {
  const constructs = useWorkbenchStore((s) => s.constructs);
  const openTabIds = useWorkbenchStore((s) => s.openTabIds);
  const activeConstructId = useWorkbenchStore((s) => s.activeConstructId);
  const dirtyConstructIds = useWorkbenchStore((s) => s.dirtyConstructIds);
  const persistenceStatus = useWorkbenchStore((s) => s.persistenceStatus);
  const viewMode = useWorkbenchStore((s) => s.viewMode);
  const mapMode = useWorkbenchStore((s) => s.mapMode);
  const isDark = useWorkbenchStore((s) => s.theme) === "dark";
  const leftSidebarOpen = useWorkbenchStore((s) => s.leftSidebarOpen);
  const rightInspectorOpen = useWorkbenchStore((s) => s.rightInspectorOpen);
  const aiSidebarOpen = useWorkbenchStore((s) => s.aiSidebarOpen);
  const undoSummary = useWorkbenchStore((s) => s.undoStack[s.undoStack.length - 1]?.summary);
  const redoSummary = useWorkbenchStore((s) => s.redoStack[s.redoStack.length - 1]?.summary);
  const canUndo = useWorkbenchStore((s) => s.undoStack.length > 0);
  const canRedo = useWorkbenchStore((s) => s.redoStack.length > 0);
  const selectConstruct = useWorkbenchStore((s) => s.selectConstruct);
  const offline = useStrictOffline();

  const [openMenu, setOpenMenu] = useState<"help" | "more" | null>(null);
  const [openSection, setOpenSection] = useState<"studios" | "export" | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const menusRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLElement>());

  const openTabs = openTabIds
    .map((id) => constructs.find((c) => c.id === id))
    .filter((c): c is NonNullable<typeof c> => Boolean(c));
  const activeConstruct = constructs.find((c) => c.id === activeConstructId) ?? null;
  const isLinearConstruct = activeConstruct?.topology === "linear";
  const showsLinearMap = isLinearConstruct || mapMode === "linear";
  const showsMap = viewMode === "map" || viewMode === "split";

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!menusRef.current?.contains(e.target as Node)) setOpenMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    // Capture phase: the map and sequence canvases handle their own pointer events
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  // Keep the active construct visible when it changes from the Library, an import, a rename, etc.
  useEffect(() => {
    if (!activeConstructId) return;
    tabRefs.current
      .get(activeConstructId)
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeConstructId, activeConstruct?.name, openTabIds, renamingId]);

  const toggleMenu = (menu: "help" | "more") => {
    void osiPlatform.triggerHaptic("selection");
    setOpenSection(null);
    setOpenMenu((cur) => (cur === menu ? null : menu));
  };

  const focusTab = (index: number) => {
    const next = openTabs[(index + openTabs.length) % openTabs.length];
    if (!next) return;
    selectConstruct(next.id);
    tabRefs.current.get(next.id)?.focus();
  };

  const commitRename = () => {
    if (renamingId && renameDraft.trim()) {
      useWorkbenchStore.getState().renameConstruct(renamingId, renameDraft.trim());
    }
    setRenamingId(null);
  };

  const iconButton = (active = false) =>
    `h-11 w-11 shrink-0 flex items-center justify-center rounded-lg transition-colors cursor-pointer ${
      active
        ? isDark
          ? "bg-white/[0.1] text-slate-100"
          : "bg-slate-200 text-slate-900"
        : isDark
          ? "text-slate-300 active:bg-white/[0.1]"
          : "text-slate-600 active:bg-slate-200"
    }`;
  const menuPanel = `absolute right-0 top-full mt-1 z-50 max-w-[calc(100vw-16px)] overflow-y-auto overscroll-contain rounded-xl border p-1.5 shadow-2xl cg-modal-in ${
    isDark
      ? "bg-[#161A26] border-white/15 text-slate-100"
      : "bg-white border-slate-200 text-slate-900"
  }`;
  const menuPanelStyle = {
    maxHeight:
      "calc(100dvh - 116px - var(--osi-safe-top, 0px) - var(--osi-safe-bottom, 0px))",
  };
  const menuItem = `w-full min-h-11 px-3 rounded-lg text-left text-xs font-medium flex items-center gap-2.5 cursor-pointer disabled:opacity-40 ${
    isDark ? "text-slate-200 active:bg-white/10" : "text-slate-700 active:bg-slate-100"
  }`;
  const divider = (
    <div className={`my-1 border-t ${isDark ? "border-white/[0.08]" : "border-slate-200"}`} />
  );

  /** Render one menu row; choosing it always closes the menu first. */
  const row = (
    label: React.ReactNode,
    icon: React.ReactNode,
    onSelect: () => void,
    opts: { disabled?: boolean; trailing?: React.ReactNode; key?: string } = {},
  ) => (
    <button
      key={opts.key}
      type="button"
      role="menuitem"
      disabled={opts.disabled}
      onClick={() => {
        setOpenMenu(null);
        onSelect();
      }}
      className={menuItem}
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {opts.trailing && (
        <span className={`shrink-0 text-[11px] ${isDark ? "text-slate-400" : "text-slate-500"}`}>
          {opts.trailing}
        </span>
      )}
    </button>
  );

  const section = (
    id: "studios" | "export",
    label: string,
    icon: React.ReactNode,
    children: React.ReactNode,
  ) => (
    <>
      <button
        type="button"
        role="menuitem"
        aria-expanded={openSection === id}
        onClick={() => setOpenSection((cur) => (cur === id ? null : id))}
        className={menuItem}
      >
        {icon}
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <ChevronDown
          className={`w-4 h-4 shrink-0 opacity-70 transition-transform ${
            openSection === id ? "rotate-180" : ""
          }`}
        />
      </button>
      {openSection === id && (
        <div
          role="group"
          aria-label={label}
          className={`ml-4 pl-1 border-l ${isDark ? "border-white/10" : "border-slate-200"}`}
        >
          {children}
        </div>
      )}
    </>
  );

  const store = useWorkbenchStore.getState;

  return (
    <header
      style={{
        paddingLeft: "max(var(--osi-safe-left, env(safe-area-inset-left, 0px)), 8px)",
        paddingRight: "max(var(--osi-safe-right, env(safe-area-inset-right, 0px)), 8px)",
      }}
      className={`shrink-0 flex items-center gap-1 border-b select-none transition-colors ${
        isDark
          ? "bg-[#10131C] border-white/[0.07] text-slate-200"
          : "bg-[#F8FAFC] border-slate-200/90 text-slate-800"
      }`}
    >
      {/* Phones reach the Library and Inspector from the bottom bar instead */}
      <button
        type="button"
        onClick={() => store().setLeftSidebarOpen(!leftSidebarOpen)}
        aria-label="Toggle Library"
        aria-pressed={leftSidebarOpen}
        className={`${iconButton(leftSidebarOpen)} max-sm:hidden`}
      >
        <PanelLeft className="w-4 h-4" />
      </button>

      <div
        role="tablist"
        aria-label="Open constructs"
        className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto overscroll-x-contain no-scrollbar"
      >
        {openTabs.map((construct, idx) => {
          if (construct.id === renamingId) {
            return (
              <input
                key={construct.id}
                type="text"
                autoFocus
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onFocus={(e) => e.target.select()}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitRename();
                  else if (e.key === "Escape") setRenamingId(null);
                }}
                aria-label={`Rename ${construct.name}`}
                // 16px+ text: iOS zooms the page when a smaller input takes focus
                className={`h-9 w-48 shrink-0 px-3 rounded-full border text-base ${
                  isDark
                    ? "bg-[#0B0D12] border-cyan-400 text-slate-100"
                    : "bg-white border-indigo-500 text-slate-900"
                }`}
              />
            );
          }
          const isActive = construct.id === activeConstructId;
          const isDirty =
            dirtyConstructIds.includes(construct.id) && persistenceStatus !== "saved";
          const verifyStatus = construct.metadata.inventory?.sequenceVerified ?? "unverified";
          const TopologyIcon = construct.topology === "circular" ? CircleDot : LinearDnaIcon;
          return (
            <button
              key={construct.id}
              ref={(el) => {
                if (el) tabRefs.current.set(construct.id, el);
                else tabRefs.current.delete(construct.id);
              }}
              type="button"
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              onClick={() => selectConstruct(construct.id)}
              onKeyDown={(e) => {
                if (e.key === "ArrowRight") focusTab(idx + 1);
                else if (e.key === "ArrowLeft") focusTab(idx - 1);
                else return;
                e.preventDefault();
              }}
              className="h-11 min-w-11 shrink-0 flex items-center cursor-pointer"
            >
              <span
                className={`h-8 max-w-[200px] px-2.5 rounded-full border flex items-center gap-1.5 text-xs font-medium transition-colors ${
                  isActive
                    ? isDark
                      ? "bg-[#1A1E2B] border-white/[0.16] text-slate-100"
                      : "bg-white border-slate-300 text-slate-900 shadow-xs"
                    : isDark
                      ? "border-transparent text-slate-400"
                      : "border-transparent text-slate-600"
                }`}
              >
                {isActive && (
                  <TopologyIcon
                    className={`w-3 h-3 shrink-0 ${isDark ? "text-cyan-400" : "text-cyan-700"}`}
                  />
                )}
                <span className="truncate">{construct.name}</span>
                {verifyStatus !== "unverified" && (
                  <VerificationStatusIcon status={verifyStatus} isDark={isDark} size="xs" />
                )}
                {isDirty && (
                  <span
                    aria-label="Unsaved changes"
                    className="text-[11px] font-bold text-indigo-400 leading-none"
                  >
                    *
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      <button
        type="button"
        onClick={() => store().setNewConstructOpen(true)}
        aria-label="New Construct"
        className={`${iconButton()} max-md:hidden`}
      >
        <Plus className="w-4 h-4" />
      </button>

      <OsiViewModeSwitch className="shrink-0 w-48 max-sm:hidden" />

      <button
        type="button"
        onClick={() => store().openWizard()}
        className="h-11 shrink-0 flex items-center cursor-pointer max-lg:hidden"
      >
        <span className="h-8 px-3 rounded-lg flex items-center gap-1.5 text-xs font-medium bg-indigo-600 text-white">
          <GitMerge className="w-3.5 h-3.5" />
          Clone
        </span>
      </button>

      <div ref={menusRef} className="shrink-0 flex items-center">
        {/* Help (?) */}
        <div className="relative">
          <button
            type="button"
            onClick={() => toggleMenu("help")}
            aria-label="Help and Quick-Start Tour"
            aria-haspopup="menu"
            aria-expanded={openMenu === "help"}
            className={iconButton(openMenu === "help")}
          >
            <HelpCircle className="w-[18px] h-[18px]" />
          </button>
          {openMenu === "help" && (
            <div
              role="menu"
              aria-label="Help menu"
              style={menuPanelStyle}
              className={`${menuPanel} w-64`}
            >
              {row("Quick-Start Tour", <Sparkles className="w-4 h-4 text-cyan-500" />, () =>
                store().setQuickStartOpen(true),
              )}
              {row("User Guide Book", <BookOpen className="w-4 h-4 text-violet-400" />, () =>
                store().openGuide(),
              )}
              {row("Shortcuts & Gestures", <Keyboard className="w-4 h-4 text-indigo-400" />, () =>
                store().setShortcutsOpen(true),
              )}
              {row(
                "Scientific Validation",
                <ShieldCheck className="w-4 h-4 text-emerald-400" />,
                () => store().setScientificValidationOpen(true),
              )}
            </div>
          )}
        </div>

        {/* More (⋯) */}
        <div className="relative">
          <button
            type="button"
            onClick={() => toggleMenu("more")}
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={openMenu === "more"}
            className={iconButton(openMenu === "more")}
          >
            <MoreHorizontal className="w-5 h-5" />
          </button>
          {openMenu === "more" && (
            <div
              role="menu"
              aria-label="More actions"
              style={menuPanelStyle}
              className={`${menuPanel} w-80`}
            >
              {row("New Construct…", <Plus className="w-4 h-4" />, () =>
                store().setNewConstructOpen(true),
              )}
              {activeConstruct && (
                <>
                  {row(`Rename ${activeConstruct.name}…`, <Pencil className="w-4 h-4" />, () => {
                    setRenameDraft(activeConstruct.name);
                    setRenamingId(activeConstruct.id);
                  })}
                  {row(`Close ${activeConstruct.name}`, <X className="w-4 h-4" />, () =>
                    store().closeTab(activeConstruct.id),
                  )}
                </>
              )}
              {row(
                undoSummary ? `Undo: ${undoSummary}` : "Undo",
                <Undo2 className="w-4 h-4" />,
                () => store().undo(),
                { disabled: !canUndo },
              )}
              {row(
                redoSummary ? `Redo: ${redoSummary}` : "Redo",
                <Redo2 className="w-4 h-4" />,
                () => store().redo(),
                { disabled: !canRedo },
              )}
              {divider}
              {row(
                showsLinearMap ? "Show Circular Map" : "Show Linear Map",
                showsLinearMap ? (
                  <CircleDot className="w-4 h-4 text-cyan-500" />
                ) : (
                  <LinearDnaIcon className="w-4 h-4 text-cyan-500" />
                ),
                () => {
                  store().setMapMode(showsLinearMap ? "circular" : "linear");
                  if (!showsMap) store().setViewMode("map");
                },
                { disabled: !activeConstruct || isLinearConstruct },
              )}
              {row("Lab Notebook", <BookOpen className="w-4 h-4 text-violet-400" />, () =>
                store().setViewMode("notebook"),
              )}
              {divider}
              {row("Cloning Studio", <GitMerge className="w-4 h-4 text-indigo-400" />, () =>
                store().openWizard(),
              )}
              {section(
                "studios",
                "Scientific Studios",
                <Columns2 className="w-4 h-4 text-sky-400" />,
                STUDIO_MENU_ITEMS.map((item) =>
                  row(item.label, null, item.onClick, { key: item.label }),
                ),
              )}
              {row("LIMS Registry & Inventory", <Database className="w-4 h-4 text-emerald-400" />, () =>
                store().setLimsOpen(true),
              )}
              {row("Bio-AI Copilot", <Sparkles className="w-4 h-4 text-indigo-400" />, () =>
                store().setAiSidebarOpen(!aiSidebarOpen),
              )}
              {row("Search & Commands", <Command className="w-4 h-4" />, () =>
                store().setCommandPaletteOpen(true),
              )}
              {activeConstruct &&
                section(
                  "export",
                  "Export",
                  <Download className="w-4 h-4" />,
                  <>
                    {EXPORT_ITEMS.map((item) =>
                      row(
                        item.label,
                        null,
                        () => store().exportConstruct(activeConstruct, item.format),
                        { key: item.format, trailing: item.ext },
                      ),
                    )}
                    {!showsLinearMap &&
                      showsMap &&
                      row(
                        "Retina Map Snapshot",
                        <Camera className="w-4 h-4" />,
                        () => window.dispatchEvent(new CustomEvent("pstash:export-png")),
                        { trailing: ".png" },
                      )}
                    {row("Copy pstash:// Deep Link", <Link2 className="w-4 h-4 text-cyan-400" />, () =>
                      copyConstructDeepLink(activeConstruct),
                    )}
                    {row(
                      "Copy Read-Only #embed Link",
                      <Share2 className="w-4 h-4 text-indigo-400" />,
                      () => copyConstructEmbedLink(activeConstruct),
                    )}
                  </>,
                )}
              {divider}
              {row(
                isDark ? "Light Mode" : "Dark Mode",
                isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />,
                () => store().toggleTheme(),
              )}
              {row("Settings", <Settings className="w-4 h-4" />, () => store().setSettingsOpen(true), {
                trailing: offline ? "Offline" : undefined,
              })}
            </div>
          )}
        </div>
      </div>

      <button
        type="button"
        onClick={() => store().setRightInspectorOpen(!rightInspectorOpen)}
        aria-label="Toggle Inspector"
        aria-pressed={rightInspectorOpen}
        className={`${iconButton(rightInspectorOpen)} max-sm:hidden`}
      >
        <PanelRight className="w-4 h-4" />
      </button>
    </header>
  );
};
