import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Download,
  Info,
  PanelLeft,
  PanelRight,
  RefreshCw,
  X,
} from "lucide-react";
import {
  type Construct,
  type SyncEvent,
  decodeEmbedConstructPayload,
} from "@pstash/bio-core";
import {
  DEFAULT_LEFT_SIDEBAR_WIDTH,
  DEFAULT_RIGHT_INSPECTOR_WIDTH,
  useWorkbenchStore,
} from "./store/workbench-store";
import { useConstructCutSites } from "./workers/useBioWorker";
import { OsiViewModeSwitch, SelectionHud, SplitWorkbench, TitleBar } from "./components/layout";
import { CommandPalette } from "./components/command";
import { TerminalDrawer } from "./components/terminal";
import { MigrationWizardModal, SettingsModal } from "./components/settings";
import { LeftSidebarRail } from "./components/vault";
import { RightInspectorPanel } from "./components/panels";
import { CloningWizardModal } from "./components/wizards";
import { LimsWorkspaceModal } from "./components/lims";
import { OrderPlannerModal } from "./components/orders";
import { BioToolsModal, WetLabStudioModal } from "./components/tools";
import { CloningCampaignBoard, MultiplayerPresenceBar } from "./components/campaign";
import {
  AiCopilotSidebar,
  BioDiagnosticsBar,
  BioProposalDrawer,
  InlineAiBar,
} from "./components/ai";
import { SplitNotebookView } from "./components/eln";
import { ReadOnlyEmbedViewer } from "./components/embed";
import { GuideBookModal } from "./guide/GuideBookModal";
import {
  hydrateNativeStrictOffline,
  isStrictOffline,
  syncOfflinePreference,
  useStrictOffline,
} from "./lib/offline";
import { buildUiContextSnapshot } from "./lib/ai-client";
import { applyPStashDeepLink } from "./lib/deep-link-nav";
import { pickMobileFiles } from "./lib/file-export";
import {
  isOsiLiveV2Frame,
  resolveOsiHmacSecret,
  sharedOsiReplayGuard,
  verifyInboundPixelogyGelEnvelope,
} from "./lib/osi-live-v2";
import {
  ErrorBoundary,
  NewConstructModal,
  OsiMobileHostBar,
  QuickStartModal,
  ScientificValidationModal,
  ShortcutsModal,
  getOsiHost,
  getTauriInvoke,
  getTauriListen,
  initOsiMobileDocument,
  isOsiMobileHost,
  isTauriEnvironment,
  listenOsiEvent,
  osiPlatform,
} from "./components/common";

const DEFAULT_WS_BRIDGE_URL = "ws://127.0.0.1:47821";

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = window.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function App() {
  const offline = useStrictOffline();
  const offlineHydratedRef = useRef(false);
  const lastSyncedOfflineRef = useRef<boolean | null>(null);

  useEffect(() => {
    window.addEventListener("storage", syncOfflinePreference);
    return () => window.removeEventListener("storage", syncOfflinePreference);
  }, []);

  useEffect(() => {
    const invoke = getTauriInvoke();
    if (!invoke) {
      offlineHydratedRef.current = true;
      return;
    }
    let cancelled = false;
    void hydrateNativeStrictOffline(invoke).then((merged) => {
      if (cancelled) return;
      lastSyncedOfflineRef.current = merged;
      offlineHydratedRef.current = true;
      const latest = isStrictOffline();
      if (latest !== merged) {
        lastSyncedOfflineRef.current = latest;
        void invoke("set_strict_offline", { enabled: latest }).catch(() => {});
        if (latest) void invoke("oauth_pkce_cancel").catch(() => {});
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!offlineHydratedRef.current) return;
    if (lastSyncedOfflineRef.current === offline) return;
    const invoke = getTauriInvoke();
    if (!invoke) return;
    lastSyncedOfflineRef.current = offline;
    void invoke("set_strict_offline", { enabled: offline }).catch(() => {});
    if (offline) void invoke("oauth_pkce_cancel").catch(() => {});
  }, [offline]);

  const constructs = useWorkbenchStore((s) => s.constructs);
  const openTabIds = useWorkbenchStore((s) => s.openTabIds);
  const constructRevisions = useWorkbenchStore((s) => s.constructRevisions);
  const activeConstructId = useWorkbenchStore((s) => s.activeConstructId);
  const selection = useWorkbenchStore((s) => s.selection);
  const theme = useWorkbenchStore((s) => s.theme);
  const colorBlindSafe = useWorkbenchStore((s) => s.colorBlindSafe);
  const defaultPolymerase = useWorkbenchStore((s) => s.defaultPolymerase);
  const primerHybridization = useWorkbenchStore((s) => s.primerHybridization);
  const setPrimerHybridization = useWorkbenchStore((s) => s.setPrimerHybridization);
  const inspectorFocus = useWorkbenchStore((s) => s.inspectorFocus);
  const clearInspectorFocus = useWorkbenchStore((s) => s.clearInspectorFocus);
  const activeEnzymes = useWorkbenchStore((s) => s.activeEnzymes);
  const customFeatures = useWorkbenchStore((s) => s.customFeatures);
  const customEnzymeSets = useWorkbenchStore((s) => s.customEnzymeSets);
  const oligos = useWorkbenchStore((s) => s.oligos);
  const notes = useWorkbenchStore((s) => s.notes);
  const activeNoteId = useWorkbenchStore((s) => s.activeNoteId);
  const loadedTracesByConstruct = useWorkbenchStore((s) => s.loadedTracesByConstruct);
  const verificationReports = useWorkbenchStore((s) => s.verificationReports);
  const vaultFolderPath = useWorkbenchStore((s) => s.vaultFolderPath);
  const diskSourcesByConstructId = useWorkbenchStore((s) => s.diskSourcesByConstructId);
  const pendingContigTraces = useWorkbenchStore((s) => s.pendingContigTraces);
  const verifySubMode = useWorkbenchStore((s) => s.verifySubMode);

  const leftSidebarOpen = useWorkbenchStore((s) => s.leftSidebarOpen);
  const setLeftSidebarOpen = useWorkbenchStore((s) => s.setLeftSidebarOpen);
  const rightInspectorOpen = useWorkbenchStore((s) => s.rightInspectorOpen);
  const setRightInspectorOpen = useWorkbenchStore((s) => s.setRightInspectorOpen);
  const leftSidebarWidth = useWorkbenchStore((s) => s.leftSidebarWidth);
  const rightInspectorWidth = useWorkbenchStore((s) => s.rightInspectorWidth);
  const viewMode = useWorkbenchStore((s) => s.viewMode);
  const setViewMode = useWorkbenchStore((s) => s.setViewMode);
  const rightInspectorTab = useWorkbenchStore((s) => s.rightInspectorTab);
  const sidebarTab = useWorkbenchStore((s) => s.sidebarTab);
  const wizardState = useWorkbenchStore((s) => s.wizardState);
  const newConstructOpen = useWorkbenchStore((s) => s.newConstructOpen);
  const quickStartOpen = useWorkbenchStore((s) => s.quickStartOpen);
  const shortcutsOpen = useWorkbenchStore((s) => s.shortcutsOpen);
  const scientificValidationOpen = useWorkbenchStore(
    (s) => s.scientificValidationOpen,
  );
  const setScientificValidationOpen = useWorkbenchStore(
    (s) => s.setScientificValidationOpen,
  );
  const guideOpen = useWorkbenchStore((s) => s.guideOpen);
  const guideChapterId = useWorkbenchStore((s) => s.guideChapterId);
  const openGuide = useWorkbenchStore((s) => s.openGuide);
  const closeGuide = useWorkbenchStore((s) => s.closeGuide);
  const toggleTheme = useWorkbenchStore((s) => s.toggleTheme);
  const limsOpen = useWorkbenchStore((s) => s.limsOpen);
  const limsSelectedEntityId = useWorkbenchStore((s) => s.limsSelectedEntityId);
  const persistenceStatus = useWorkbenchStore((s) => s.persistenceStatus);
  const persistenceError = useWorkbenchStore((s) => s.persistenceError);
  const corruptedStorageRecovered = useWorkbenchStore((s) => s.corruptedStorageRecovered);
  const toasts = useWorkbenchStore((s) => s.toasts);

  const selectConstruct = useWorkbenchStore((s) => s.selectConstruct);
  const closeTab = useWorkbenchStore((s) => s.closeTab);
  const openConstructByName = useWorkbenchStore((s) => s.openConstructByName);
  const selectRange = useWorkbenchStore((s) => s.selectRange);
  const setActiveEnzymes = useWorkbenchStore((s) => s.setActiveEnzymes);
  const setRightInspectorTab = useWorkbenchStore((s) => s.setRightInspectorTab);
  const setSidebarTab = useWorkbenchStore((s) => s.setSidebarTab);
  const setLeftSidebarWidth = useWorkbenchStore((s) => s.setLeftSidebarWidth);
  const setRightInspectorWidth = useWorkbenchStore((s) => s.setRightInspectorWidth);
  const updateConstruct = useWorkbenchStore((s) => s.updateConstruct);
  const renameConstruct = useWorkbenchStore((s) => s.renameConstruct);
  const duplicateConstruct = useWorkbenchStore((s) => s.duplicateConstruct);
  const toggleTopology = useWorkbenchStore((s) => s.toggleTopology);
  const addConstruct = useWorkbenchStore((s) => s.addConstruct);
  const addConstructsBatch = useWorkbenchStore((s) => s.addConstructsBatch);
  const createNewConstruct = useWorkbenchStore((s) => s.createNewConstruct);
  const deleteConstruct = useWorkbenchStore((s) => s.deleteConstruct);
  const addPrimerToActive = useWorkbenchStore((s) => s.addPrimerToActive);
  const addOligo = useWorkbenchStore((s) => s.addOligo);
  const deleteOligo = useWorkbenchStore((s) => s.deleteOligo);
  const selectNote = useWorkbenchStore((s) => s.selectNote);
  const createNote = useWorkbenchStore((s) => s.createNote);
  const updateNote = useWorkbenchStore((s) => s.updateNote);
  const deleteNote = useWorkbenchStore((s) => s.deleteNote);
  const importFiles = useWorkbenchStore((s) => s.importFiles);
  const exportConstruct = useWorkbenchStore((s) => s.exportConstruct);
  const exportWorkspaceJson = useWorkbenchStore((s) => s.exportWorkspaceJson);
  const openVaultFolder = useWorkbenchStore((s) => s.openVaultFolder);
  const saveConstructToVault = useWorkbenchStore((s) => s.saveConstructToVault);
  const clearPendingContigTraces = useWorkbenchStore((s) => s.clearPendingContigTraces);
  const setVerifySubMode = useWorkbenchStore((s) => s.setVerifySubMode);
  const retryPersist = useWorkbenchStore((s) => s.retryPersist);
  const setMigrationWizardOpen = useWorkbenchStore((s) => s.setMigrationWizardOpen);
  const setNewConstructOpen = useWorkbenchStore((s) => s.setNewConstructOpen);
  const dismissQuickStart = useWorkbenchStore((s) => s.dismissQuickStart);
  const setShortcutsOpen = useWorkbenchStore((s) => s.setShortcutsOpen);
  const setLimsOpen = useWorkbenchStore((s) => s.setLimsOpen);
  const openLimsEntity = useWorkbenchStore((s) => s.openLimsEntity);
  const bioToolsOpen = useWorkbenchStore((s) => s.bioToolsOpen);
  const bioToolsTab = useWorkbenchStore((s) => s.bioToolsTab);
  const closeBioTools = useWorkbenchStore((s) => s.closeBioTools);
  const wetLabStudioOpen = useWorkbenchStore((s) => s.wetLabStudioOpen);
  const wetLabStudioTab = useWorkbenchStore((s) => s.wetLabStudioTab);
  const closeWetLabStudio = useWorkbenchStore((s) => s.closeWetLabStudio);
  const campaignBoardOpen = useWorkbenchStore((s) => s.campaignBoardOpen);
  const setCampaignBoardOpen = useWorkbenchStore((s) => s.setCampaignBoardOpen);
  const orderPlannerOpen = useWorkbenchStore((s) => s.orderPlannerOpen);
  const setOrderPlannerOpen = useWorkbenchStore((s) => s.setOrderPlannerOpen);
  const collabModalOpen = useWorkbenchStore((s) => s.collabModalOpen);
  const setCollabModalOpen = useWorkbenchStore((s) => s.setCollabModalOpen);
  const setCommandPaletteOpen = useWorkbenchStore((s) => s.setCommandPaletteOpen);
  const setTerminalOpen = useWorkbenchStore((s) => s.setTerminalOpen);
  const openWizard = useWorkbenchStore((s) => s.openWizard);
  const closeWizard = useWorkbenchStore((s) => s.closeWizard);
  const dismissToast = useWorkbenchStore((s) => s.dismissToast);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const addToast = useWorkbenchStore((s) => s.addToast);
  const rotateActiveOrigin = useWorkbenchStore((s) => s.rotateActiveOrigin);

  const [dismissedCorruptBanner, setDismissedCorruptBanner] = useState(false);
  const [resizingPane, setResizingPane] = useState<"left" | "right" | null>(null);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const osiMobile = isOsiMobileHost();
  const [embedConstruct, setEmbedConstruct] = useState<Construct | null>(() => {
    if (typeof window === "undefined") return null;
    return window.location.hash
      ? decodeEmbedConstructPayload(window.location.hash)
      : null;
  });
  const hiddenOpenFileRef = useRef<HTMLInputElement>(null);
  const openedPathToConstructIdsRef = useRef<Map<string, string[]>>(new Map());

  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncFromHash = () => {
      setEmbedConstruct(
        window.location.hash
          ? decodeEmbedConstructPayload(window.location.hash)
          : null,
      );
    };
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  useEffect(() => {
    const existingIds = new Set(constructs.map((c) => c.id));
    const openIds = new Set(openTabIds);
    for (const [nativePath, cIds] of openedPathToConstructIdsRef.current.entries()) {
      const stillOpen = cIds.some((cid) => existingIds.has(cid) && openIds.has(cid));
      if (!stillOpen) {
        openedPathToConstructIdsRef.current.delete(nativePath);
      }
    }
  }, [constructs, openTabIds]);

  const activeConstruct = useMemo(
    () => constructs.find((c) => c.id === activeConstructId) ?? null,
    [constructs, activeConstructId],
  );

  const activeEvidence = useMemo(() => {
    if (!activeConstruct) return null;
    const rev = constructRevisions[activeConstruct.id] ?? 1;
    const ev = loadedTracesByConstruct[activeConstruct.id];
    if (ev && ev.revision === rev) return ev;
    return null;
  }, [activeConstruct, constructRevisions, loadedTracesByConstruct]);

  const activeVerificationReport = useMemo(() => {
    if (!activeConstruct) return null;
    return activeEvidence?.report ?? verificationReports[activeConstruct.id] ?? null;
  }, [activeConstruct, activeEvidence, verificationReports]);

  // Off-thread restriction site scanning via Bio Web Worker (clears stale results on construct switch)
  const { cutSites, isScanning } = useConstructCutSites(activeConstruct, activeEnzymes);

  // Responsive auto-collapse below 1280px so the center workbench never gets crushed
  useEffect(() => {
    if (typeof window === "undefined") return;
    let prevNarrow = window.innerWidth < 1280;
    let prevVeryNarrow = window.innerWidth < 1024;

    if (prevNarrow) {
      const store = useWorkbenchStore.getState();
      if (store.leftSidebarOpen && store.rightInspectorOpen) {
        useWorkbenchStore.setState({ rightInspectorOpen: false });
      }
    }
    if (prevVeryNarrow) {
      useWorkbenchStore.setState({ leftSidebarOpen: false, rightInspectorOpen: false });
    }

    const onResize = () => {
      const w = window.innerWidth;
      setViewportWidth(w);
      const isNarrow = w < 1280;
      const isVeryNarrow = w < 1024;
      if (isVeryNarrow && !prevVeryNarrow) {
        useWorkbenchStore.setState({ leftSidebarOpen: false, rightInspectorOpen: false });
      } else if (isNarrow && !prevNarrow) {
        const s = useWorkbenchStore.getState();
        if (s.leftSidebarOpen && s.rightInspectorOpen) {
          useWorkbenchStore.setState({ rightInspectorOpen: false });
        }
      }
      prevNarrow = isNarrow;
      prevVeryNarrow = isVeryNarrow;
    };

    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Sidebar pointer-resize handler with rAF coalescing, pointer capture & persist-on-release (M3)
  const startSidebarResize = useCallback(
    (side: "left" | "right", e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const targetEl = e.currentTarget;
      const pointerId = e.pointerId;
      const viewportWidth = window.innerWidth;
      let pendingWidth: number | null = null;
      let latestWidth = side === "left" ? e.clientX : viewportWidth - e.clientX;
      let rafId = 0;

      try {
        targetEl.setPointerCapture(pointerId);
      } catch {
        // ignore if unsupported in test env
      }
      setResizingPane(side);

      const onMove = (ev: PointerEvent) => {
        pendingWidth = side === "left" ? ev.clientX : viewportWidth - ev.clientX;
        latestWidth = pendingWidth;
        if (rafId === 0) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            if (pendingWidth !== null) {
              if (side === "left") {
                setLeftSidebarWidth(pendingWidth, false);
              } else {
                setRightInspectorWidth(pendingWidth, false);
              }
              pendingWidth = null;
            }
          });
        }
      };

      const cleanup = () => {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (side === "left") {
          setLeftSidebarWidth(latestWidth, true);
        } else {
          setRightInspectorWidth(latestWidth, true);
        }
        setResizingPane(null);
        try {
          if (targetEl.hasPointerCapture(pointerId)) {
            targetEl.releasePointerCapture(pointerId);
          }
        } catch {
          // ignore
        }
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
        window.removeEventListener("blur", cleanup);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
      window.addEventListener("blur", cleanup);
    },
    [setLeftSidebarWidth, setRightInspectorWidth],
  );

  // Import native file paths delivered by Tauri OS file associations or CLI argv
  const importNativePaths = useCallback(async (paths: string[]) => {
    const invoke = getTauriInvoke();
    if (!invoke || paths.length === 0) return;

    const fresh = paths.filter((p) => Boolean(p) && !openedPathToConstructIdsRef.current.has(p));
    if (fresh.length === 0) return;

    try {
      const readEntries = await invoke<
        Array<{
          relativePath: string;
          bytesBase64?: string;
          base64?: string;
          error?: string;
          modifiedAt?: string;
        }>
      >("read_migration_files", { paths: fresh });

      const files: File[] = [];
      const readOkPaths: string[] = [];
      const readErrors: string[] = [];

      readEntries.forEach((entry, idx) => {
        const b64 = entry.bytesBase64 ?? entry.base64;
        if (!b64 || entry.error) {
          readErrors.push(entry.error || `Missing file payload for ${entry.relativePath}`);
          return;
        }
        const bytes = decodeBase64ToBytes(b64);
        const name = entry.relativePath.split(/[/\\]/).pop() || entry.relativePath;
        const copyBuf = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(copyBuf).set(bytes);
        files.push(new File([copyBuf], name));
        if (fresh[idx]) readOkPaths.push(fresh[idx]);
      });

      if (readErrors.length > 0) {
        useWorkbenchStore.getState().addToast({
          kind: "warning",
          title: "Some native file(s) could not be read",
          description: readErrors[0],
        });
      }

      if (files.length > 0) {
        const beforeIds = new Set(useWorkbenchStore.getState().constructs.map((c) => c.id));
        await useWorkbenchStore.getState().importFiles(files);
        const afterConstructs = useWorkbenchStore.getState().constructs;
        const createdIds = afterConstructs
          .filter((c) => !beforeIds.has(c.id))
          .map((c) => c.id);
        if (createdIds.length > 0) {
          for (const p of readOkPaths) {
            openedPathToConstructIdsRef.current.set(p, createdIds);
          }
        }
      }
    } catch (err) {
      useWorkbenchStore.getState().addToast({
        kind: "error",
        title: "Failed opening native file(s)",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  }, []);

  // Open a file from the shared OpenScienceInfra iOS Vault via `plugin:osi-platform|vault_read_bytes`
  const openOsiVaultFile = useCallback(async (filePath: string) => {
    if (!filePath || openedPathToConstructIdsRef.current.has(filePath)) return;
    try {
      const { bytesBase64 } = await osiPlatform.vaultReadBytes(filePath);
      const bytes = decodeBase64ToBytes(bytesBase64);
      const copyBuf = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copyBuf).set(bytes);
      const name = filePath.split(/[/\\]/).pop() || "sequence.gb";
      const file = new File([copyBuf], name);

      const beforeIds = new Set(useWorkbenchStore.getState().constructs.map((c) => c.id));
      await useWorkbenchStore.getState().importFiles([file]);
      const afterConstructs = useWorkbenchStore.getState().constructs;
      const createdIds = afterConstructs
        .filter((c) => !beforeIds.has(c.id))
        .map((c) => c.id);
      if (createdIds.length > 0) {
        openedPathToConstructIdsRef.current.set(filePath, createdIds);
      }
    } catch (err) {
      useWorkbenchStore.getState().addToast({
        kind: "error",
        title: "Failed opening file from OSI Vault",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  }, []);

  const handlePickMobileFiles = useCallback(async () => {
    const files = await pickMobileFiles();
    if (files && files.length > 0) {
      await useWorkbenchStore.getState().importFiles(files);
    }
  }, []);

  // OSI mobile document initialization & lifecycle events (`osi:open-file`, `osi:memory-warning`)
  useEffect(() => {
    if (!isOsiMobileHost()) return;
    initOsiMobileDocument("pstash");
    const host = getOsiHost();
    let cancelled = false;
    let unlistenOpenFile: (() => void) | null = null;
    let unlistenMemoryWarning: (() => void) | null = null;

    if (host?.pendingOpenFile) {
      void openOsiVaultFile(host.pendingOpenFile);
    }

    void (async () => {
      const unOpen = await listenOsiEvent<{ path?: string }>(
        "osi:open-file",
        (payload) => {
          if (!cancelled && payload?.path) {
            void openOsiVaultFile(payload.path);
          }
        },
      );
      if (cancelled) {
        unOpen();
      } else {
        unlistenOpenFile = unOpen;
      }

      const unMem = await listenOsiEvent<unknown>("osi:memory-warning", () => {
        if (!cancelled) {
          useWorkbenchStore.getState().trimMemoryForWarning();
        }
      });
      if (cancelled) {
        unMem();
      } else {
        unlistenMemoryWarning = unMem;
      }
    })();

    return () => {
      cancelled = true;
      unlistenOpenFile?.();
      unlistenMemoryWarning?.();
    };
  }, [openOsiVaultFile]);

  // Wire Tauri native listeners (`pstash://open-files`, startup drain, `pstash://menu`)
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    const invoke = getTauriInvoke();
    if (!invoke) return;

    let unlistenOpen: (() => void) | null = null;
    let unlistenMenu: (() => void) | null = null;
    let unlistenDeepLink: (() => void) | null = null;
    let cancelled = false;
    const recentDeepLinks = new Map<string, number>();

    const dispatchDeepLinks = (rawList: string[]) => {
      const now = Date.now();
      for (const [k, ts] of recentDeepLinks.entries()) {
        if (now - ts >= 500) recentDeepLinks.delete(k);
      }
      for (const raw of rawList) {
        if (typeof raw !== "string") continue;
        const trimmed = raw.trim();
        if (!trimmed) continue;
        const lastTs = recentDeepLinks.get(trimmed);
        if (lastTs !== undefined && now - lastTs < 500) continue;
        recentDeepLinks.set(trimmed, now);
        applyPStashDeepLink(trimmed);
      }
    };

    // Drain desktop-only queued open files & deep links (skipped inside OSI iOS host)
    if (!isOsiMobileHost()) {
      void invoke<string[]>("get_pending_open_files")
        .then((paths) => {
          if (!cancelled && Array.isArray(paths) && paths.length > 0) {
            void importNativePaths(paths);
          }
        })
        .catch(() => {
          // ignore
        });

      void invoke<string[]>("get_pending_deep_links")
        .then((urls) => {
          if (!cancelled && Array.isArray(urls) && urls.length > 0) {
            dispatchDeepLinks(urls);
          }
        })
        .catch(() => {
          // ignore
        });
    }

    void (async () => {
      try {
        const listen = getTauriListen();
        if (!listen || cancelled) return;

        unlistenOpen = await listen<string[]>("pstash://open-files", (evt) => {
          if (Array.isArray(evt.payload)) {
            void importNativePaths(evt.payload);
          }
        });

        unlistenDeepLink = await listen<string[] | string>(
          "pstash://deep-link",
          (evt) => {
            if (Array.isArray(evt.payload)) {
              dispatchDeepLinks(evt.payload);
            } else if (typeof evt.payload === "string") {
              dispatchDeepLinks([evt.payload]);
            }
          },
        );

        unlistenMenu = await listen<string>("pstash://menu", (evt) => {
          const id = evt.payload;
          const store = useWorkbenchStore.getState();
          switch (id) {
            case "file.new":
              store.setNewConstructOpen(true);
              break;
            case "file.open":
              hiddenOpenFileRef.current?.click();
              break;
            case "file.open_vault":
              void invoke<string | null>("vault_pick_folder")
                .then(async (folder) => {
                  if (folder) {
                    await useWorkbenchStore.getState().openVaultFolder(folder, invoke);
                  }
                })
                .catch((err) => {
                  store.addToast({
                    kind: "error",
                    title: "Could not open vault folder",
                    description: err instanceof Error ? err.message : String(err),
                  });
                });
              break;
            case "file.save":
              void useWorkbenchStore.getState().saveConstructToVault(undefined, invoke);
              break;
            case "file.migrate":
              store.setMigrationWizardOpen(true);
              break;
            case "view.command_palette":
              store.setCommandPaletteOpen(!store.commandPaletteOpen);
              break;
            case "view.split":
              store.toggleSplitView();
              break;
            case "view.terminal":
              store.setTerminalOpen(!store.terminalOpen);
              break;
            case "view.sidebar":
              store.setLeftSidebarOpen(!store.leftSidebarOpen);
              break;
          }
        });
      } catch {
        // ignore if event API unavailable
      }
    })();

    return () => {
      cancelled = true;
      unlistenOpen?.();
      unlistenMenu?.();
      unlistenDeepLink?.();
    };
  }, [importNativePaths]);

  // Global keyboard shortcuts (WCAG 2.1.4 compliant + modal-guarded)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const store = useWorkbenchStore.getState();
      const anyModalOpen =
        store.commandPaletteOpen ||
        store.settingsOpen ||
        store.migrationWizardOpen ||
        store.wizardState.isOpen ||
        store.newConstructOpen ||
        store.quickStartOpen ||
        store.shortcutsOpen ||
        store.scientificValidationOpen ||
        store.guideOpen ||
        store.limsOpen ||
        Boolean(store.activeProposalId) ||
        store.bioToolsOpen ||
        store.wetLabStudioOpen ||
        store.campaignBoardOpen ||
        store.orderPlannerOpen ||
        store.collabModalOpen;

      // Cmd+K / Ctrl+K -> Command Palette (only when no other modal is open)
      if (mod && e.key.toLowerCase() === "k" && !e.shiftKey && !e.altKey) {
        if (!anyModalOpen || store.commandPaletteOpen) {
          e.preventDefault();
          store.setCommandPaletteOpen(!store.commandPaletteOpen);
        }
        return;
      }

      // Cmd+/ or Ctrl+/ -> Keyboard Shortcuts Modal
      if (mod && e.key === "/") {
        if (!anyModalOpen || store.shortcutsOpen) {
          e.preventDefault();
          store.setShortcutsOpen(!store.shortcutsOpen);
        }
        return;
      }

      // Cmd++ / Cmd+= / Cmd+- / Cmd+0 -> Adjust UI Text Size (Compact / Default / Large)
      if (mod && !e.altKey) {
        if (e.key === "=" || e.key === "+" || e.code === "Equal" || e.code === "NumpadAdd") {
          e.preventDefault();
          store.stepUiScale(1);
          return;
        }
        if (e.key === "-" || e.key === "_" || e.code === "Minus" || e.code === "NumpadSubtract") {
          e.preventDefault();
          store.stepUiScale(-1);
          return;
        }
        if (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0") {
          e.preventDefault();
          store.resetUiScale();
          return;
        }
      }

      // Guard remaining workbench shortcuts while a modal is open
      if (anyModalOpen) return;

      // Cmd+S / Ctrl+S -> Save active construct (vault disk or local persistence)
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void store.saveActiveConstruct();
        return;
      }

      // Cmd+N / Ctrl+N -> New Construct Modal (when not typing in a text field)
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "n" && !isEditableElement(e.target)) {
        e.preventDefault();
        store.setNewConstructOpen(true);
        return;
      }

      // Cmd+E / Ctrl+E -> Toggle Direct Sequence Edit mode
      if (
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "e" &&
        !isEditableElement(e.target) &&
        store.viewMode !== "notebook"
      ) {
        e.preventDefault();
        store.setDirectEditMode(!store.directEditMode);
        return;
      }

      // Cmd+A / Ctrl+A -> Select entire active construct
      if (
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "a" &&
        !isEditableElement(e.target) &&
        store.viewMode !== "notebook"
      ) {
        const active = store.constructs.find((c) => c.id === store.activeConstructId);
        if (active && active.sequence.length > 0) {
          e.preventDefault();
          store.setSelection({
            start: 0,
            end: active.sequence.length,
            wrapsOrigin: false,
          });
          if (store.viewMode === "split" || store.viewMode === "sequence") {
            (
              document.querySelector(
                'canvas[aria-label*="sequence viewer"]',
              ) as HTMLCanvasElement | null
            )?.focus({ preventScroll: true });
          }
        }
        return;
      }

      // Cmd+C / Ctrl+C -> Feature-preserving copy (only when no DOM text is selected)
      if (
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "c" &&
        !isEditableElement(e.target) &&
        store.viewMode !== "notebook"
      ) {
        const domSel = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
        if (!domSel && store.selection) {
          e.preventDefault();
          void store.copyActiveSelection({ revComp: false });
        }
        return;
      }

      // Cmd+X / Ctrl+X -> Cut selection in Direct Edit mode (only when no DOM text is selected)
      if (
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "x" &&
        !isEditableElement(e.target) &&
        store.viewMode !== "notebook"
      ) {
        const domSel = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
        if (!domSel && store.directEditMode && store.selection) {
          e.preventDefault();
          void store.copyActiveSelection({ revComp: false, cut: true });
        }
        return;
      }

      // Cmd+Shift+V / Ctrl+Shift+V -> Paste Reverse Complement in Direct Edit mode
      if (
        mod &&
        e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "v" &&
        !isEditableElement(e.target) &&
        store.viewMode !== "notebook" &&
        store.directEditMode
      ) {
        e.preventDefault();
        void store.pasteIntoActiveConstruct({ revComp: true });
        return;
      }

      // `?` (Shift+/) when not typing -> Keyboard Shortcuts Modal
      if (e.key === "?" && !mod && !e.altKey && !isEditableElement(e.target)) {
        e.preventDefault();
        store.setShortcutsOpen(true);
        return;
      }

      // Cmd+I / Ctrl+I -> Toggle Bio-AI Copilot & Integrations Sidebar
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "i" && !isEditableElement(e.target)) {
        e.preventDefault();
        store.setAiSidebarOpen(!store.aiSidebarOpen);
        return;
      }

      // Cmd+J / Ctrl+J -> Toggle Inline Bio-AI Selection Edit Bar
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j" && !isEditableElement(e.target)) {
        e.preventDefault();
        store.setInlineAiOpen(!store.inlineAiOpen);
        return;
      }

      // Cmd+F / Ctrl+F -> Inline Sequence Find Bar
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        store.setFindBarOpen(true);
        return;
      }

      // Ctrl+` -> Terminal / Bio Console Drawer (desktop only)
      if (!isOsiMobileHost() && e.ctrlKey && !e.metaKey && (e.key === "`" || e.code === "Backquote")) {
        e.preventDefault();
        store.setTerminalOpen(!store.terminalOpen);
        return;
      }

      // Cmd+Shift+N / Ctrl+Shift+N -> Toggle Split Notebook View
      if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === "n" && !isEditableElement(e.target)) {
        e.preventDefault();
        store.setViewMode(store.viewMode === "notebook" ? "split" : "notebook");
        return;
      }

      // Cmd+\ / Ctrl+\ -> Split View Toggle (VS Code convention)
      if (mod && !e.shiftKey && !e.altKey && (e.key === "\\" || e.code === "Backslash")) {
        e.preventDefault();
        store.toggleSplitView();
        return;
      }

      // Cmd+B / Ctrl+B -> Toggle Left Sidebar; Cmd+Shift+B -> Toggle Right Inspector
      if (mod && !e.altKey && e.key.toLowerCase() === "b" && !isEditableElement(e.target)) {
        e.preventDefault();
        if (e.shiftKey) {
          store.setRightInspectorOpen(!store.rightInspectorOpen);
        } else {
          store.setLeftSidebarOpen(!store.leftSidebarOpen);
        }
        return;
      }

      // Alt+Shift+1 / 2 / 3 (using e.code so macOS Option symbols don't break it!) -> Map / Split / Sequence
      if (e.altKey && e.shiftKey && !mod && !isEditableElement(e.target)) {
        if (e.code === "Digit1") {
          e.preventDefault();
          store.setViewMode("map");
          return;
        }
        if (e.code === "Digit2") {
          e.preventDefault();
          store.setViewMode("split");
          return;
        }
        if (e.code === "Digit3") {
          e.preventDefault();
          store.setViewMode("sequence");
          return;
        }
        if (e.code === "Digit4") {
          e.preventDefault();
          store.setViewMode("notebook");
          return;
        }
        // Alt+Shift+C -> Copy Reverse Complement of active selection (feature-preserving)
        if (e.code === "KeyC") {
          if (store.selection) {
            e.preventDefault();
            void store.copyActiveSelection({ revComp: true });
          }
          return;
        }
      }

      // Cmd+Z / Cmd+Shift+Z / Ctrl+Y -> Undo / Redo (when not typing in a text field)
      if (mod && !e.altKey && e.key.toLowerCase() === "z" && !isEditableElement(e.target)) {
        e.preventDefault();
        if (e.shiftKey) {
          store.redo();
        } else {
          store.undo();
        }
        return;
      }

      if (e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "y" && !isEditableElement(e.target)) {
        e.preventDefault();
        store.redo();
        return;
      }

      // Escape -> Close Find Bar or clear selection
      if (e.key === "Escape") {
        if (store.findBarOpen) {
          store.setFindBarOpen(false);
        } else if (store.selection && !isEditableElement(e.target)) {
          store.setSelection(null);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    const onPaste = (e: ClipboardEvent) => {
      const store = useWorkbenchStore.getState();
      const anyModalOpen =
        store.commandPaletteOpen ||
        store.settingsOpen ||
        store.migrationWizardOpen ||
        store.wizardState.isOpen ||
        store.newConstructOpen ||
        store.quickStartOpen ||
        store.shortcutsOpen ||
        store.scientificValidationOpen ||
        store.guideOpen ||
        store.limsOpen ||
        Boolean(store.activeProposalId) ||
        store.bioToolsOpen ||
        store.wetLabStudioOpen ||
        store.campaignBoardOpen ||
        store.orderPlannerOpen ||
        store.collabModalOpen;
      if (
        anyModalOpen ||
        isEditableElement(e.target) ||
        store.viewMode === "notebook" ||
        !store.directEditMode
      ) {
        return;
      }
      const text = e.clipboardData?.getData("text/plain") ?? "";
      if (!text) return;
      e.preventDefault();
      void store.pasteIntoActiveConstruct({ revComp: false, rawTextOverride: text });
    };
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("paste", onPaste);
    };
  }, []);

  // Live WebSocket bridge listener (dynamic port lookup in Tauri via get_bridge_status / ws_bridge_status)
  useEffect(() => {
    if (offline || isOsiMobileHost() || typeof WebSocket === "undefined" || typeof window === "undefined") return;
    const isTauri = isTauriEnvironment();
    const params = new URLSearchParams(window.location.search);
    const liveParam = params.get("live");
    const rawWsOverride = params.get("ws");
    const wsOverride = (() => {
      if (!rawWsOverride) return null;
      try {
        const parsed = new URL(rawWsOverride);
        if (
          parsed.protocol === "ws:" &&
          !parsed.username &&
          !parsed.password &&
          (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
        ) {
          return parsed.toString();
        }
      } catch {
        // Ignore invalid or non-loopback ?ws= overrides
      }
      return null;
    })();
    const liveOptIn =
      isTauri ||
      liveParam === "1" ||
      liveParam === "true" ||
      Boolean(wsOverride) ||
      window.localStorage.getItem("pstash.liveBridge") === "true";

    if (!liveOptIn) return;

    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let closedByCleanup = false;
    let backoffMs = 3000;
    let bridgeAuthToken: string | null = null;

    const resolveBridgeUrl = async (): Promise<string> => {
      if (wsOverride) return wsOverride;
      const invoke = getTauriInvoke();
      if (invoke) {
        for (const cmd of ["get_bridge_status", "ws_bridge_status"]) {
          try {
            const status = await invoke<{ url?: string; port?: number; token?: string }>(cmd);
            if (status?.token) {
              bridgeAuthToken = status.token;
            }
            const rawUrl =
              status?.url ??
              (status?.port ? `ws://127.0.0.1:${status.port}` : null);
            if (rawUrl) {
              if (status?.token) {
                const wsUrl = new URL(rawUrl);
                wsUrl.searchParams.set("token", status.token);
                return wsUrl.toString();
              }
              return rawUrl;
            }
          } catch {
            // try next command name
          }
        }
      }
      return DEFAULT_WS_BRIDGE_URL;
    };

    const connect = async () => {
      if (closedByCleanup) return;
      const targetUrl = await resolveBridgeUrl();
      if (closedByCleanup || isStrictOffline()) return;
      try {
        ws = new WebSocket(targetUrl);
      } catch {
        return;
      }

      ws.onopen = () => {
        if (closedByCleanup || isStrictOffline()) return;
        backoffMs = 3000;
        useWorkbenchStore.getState().setWsBridgeStatus("connected");
        // Publish initial live UI context snapshot immediately on connect
        const st = useWorkbenchStore.getState();
        const snap = buildUiContextSnapshot({
          constructs: st.constructs,
          activeConstructId: st.activeConstructId,
          openTabIds: st.openTabIds,
          selection: st.selection,
          viewMode: st.viewMode,
          mapMode: st.mapMode,
          rightInspectorTab: st.rightInspectorTab,
          verificationReports: st.verificationReports,
          pendingProposalCount: st.bioProposals.length,
        });
        const snapEvent: SyncEvent = {
          type: "ui.state.snapshot",
          timestamp: new Date().toISOString(),
          source: isTauri ? "desktop" : "web",
          payload: snap,
        };
        try {
          ws?.send(JSON.stringify(snapEvent));
        } catch {
          // ignore
        }
      };

      ws.onmessage = (event) => {
        if (closedByCleanup || isStrictOffline()) return;
        try {
          const parsed = JSON.parse(String(event.data)) as unknown;
          if (isOsiLiveV2Frame(parsed)) {
            const secret = resolveOsiHmacSecret(undefined, bridgeAuthToken);
            if (secret) {
              void verifyInboundPixelogyGelEnvelope(parsed, secret, {
                replayGuard: sharedOsiReplayGuard,
                originUrl: targetUrl,
              })
                .then((verified) => {
                  if (!closedByCleanup) {
                    useWorkbenchStore.getState().handleOsiLiveEnvelope(verified.envelope);
                  }
                })
                .catch(() => {
                  // Reject tampered/replayed/unmatched osi-live-v2 envelopes silently
                });
            }
            return;
          }
          const syncEvent = parsed as SyncEvent;
          if (syncEvent && typeof syncEvent.type === "string") {
            useWorkbenchStore.getState().handleSyncEvent(syncEvent);
            if (syncEvent.type === "ui.state.request" && ws?.readyState === WebSocket.OPEN) {
              const st = useWorkbenchStore.getState();
              const snap = buildUiContextSnapshot({
                constructs: st.constructs,
                activeConstructId: st.activeConstructId,
                openTabIds: st.openTabIds,
                selection: st.selection,
                viewMode: st.viewMode,
                mapMode: st.mapMode,
                rightInspectorTab: st.rightInspectorTab,
                verificationReports: st.verificationReports,
                pendingProposalCount: st.bioProposals.length,
              });
              ws.send(
                JSON.stringify({
                  type: "ui.state.snapshot",
                  timestamp: new Date().toISOString(),
                  source: isTauri ? "desktop" : "web",
                  payload: snap,
                } satisfies SyncEvent),
              );
            }
          }
        } catch {
          // Ignore malformed payloads
        }
      };

      ws.onclose = () => {
        useWorkbenchStore.getState().setWsBridgeStatus("disconnected");
        if (!closedByCleanup) {
          retryTimer = setTimeout(() => void connect(), backoffMs);
          backoffMs = Math.min(30000, Math.round(backoffMs * 1.6));
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    const bootTimer = setTimeout(() => void connect(), 1200);
    let unlistenOsiLive: (() => void) | null = null;
    const tauriListen = getTauriListen();
    if (tauriListen) {
      void tauriListen<unknown>("pstash://osi-live-v2", (ev) => {
        if (closedByCleanup || isStrictOffline()) return;
        if (isOsiLiveV2Frame(ev.payload)) {
          // Already HMAC + replay verified by Rust `mcp_bridge.rs` before Tauri emit
          try {
            useWorkbenchStore.getState().handleOsiLiveEnvelope(ev.payload);
          } catch {
            // Ignore malformed payload
          }
        }
      })
        .then((fn) => {
          if (closedByCleanup) {
            fn();
          } else {
            unlistenOsiLive = fn;
          }
        })
        .catch(() => {});
    }

    return () => {
      closedByCleanup = true;
      clearTimeout(bootTimer);
      if (retryTimer) clearTimeout(retryTimer);
      if (unlistenOsiLive) unlistenOsiLive();
      ws?.close();
    };
  }, [offline]);

  // Silent daily GitHub Release update check on Tauri desktop launch
  useEffect(() => {
    if (!isTauriEnvironment() || isOsiMobileHost() || isStrictOffline()) return;
    const timer = setTimeout(() => {
      void useWorkbenchStore.getState().checkForUpdates({ silent: true });
    }, 4000);
    return () => clearTimeout(timer);
  }, []);

  // Broadcast live UI context snapshot to Tauri WS hub whenever active construct / selection changes
  useEffect(() => {
    if (offline || isOsiMobileHost()) return;
    const invoke = getTauriInvoke();
    if (!invoke) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsub = useWorkbenchStore.subscribe((state, prev) => {
      if (
        state.activeConstructId === prev.activeConstructId &&
        state.selection === prev.selection &&
        state.viewMode === prev.viewMode &&
        state.mapMode === prev.mapMode &&
        state.rightInspectorTab === prev.rightInspectorTab &&
        state.bioProposals.length === prev.bioProposals.length &&
        state.uiSnapshotRequestNonce === prev.uiSnapshotRequestNonce
      ) {
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const snap = buildUiContextSnapshot({
          constructs: state.constructs,
          activeConstructId: state.activeConstructId,
          openTabIds: state.openTabIds,
          selection: state.selection,
          viewMode: state.viewMode,
          mapMode: state.mapMode,
          rightInspectorTab: state.rightInspectorTab,
          verificationReports: state.verificationReports,
          pendingProposalCount: state.bioProposals.length,
        });
        void invoke("ws_bridge_broadcast", {
          event: {
            type: "ui.state.snapshot",
            timestamp: new Date().toISOString(),
            source: "desktop",
            payload: snap,
          },
        }).catch(() => {});
      }, 150);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsub();
    };
  }, [offline]);

  if (embedConstruct) {
    return (
      <div className="h-[100dvh] w-screen overflow-hidden">
        <ReadOnlyEmbedViewer
          construct={embedConstruct}
          onOpenInWorkbench={(c) => {
            addConstruct(c, true);
            window.history.replaceState(
              null,
              "",
              window.location.pathname + window.location.search,
            );
            setEmbedConstruct(null);
          }}
        />
      </div>
    );
  }

  const isDark = theme === "dark";
  const isMobileDrawerMode = osiMobile && viewportWidth < 1024;
  const isCompactPhone = osiMobile && viewportWidth < 640;
  const canShowRightInspector =
    rightInspectorOpen &&
    Boolean(
      activeConstruct ||
        (rightInspectorTab === "verify" &&
          (pendingContigTraces.length > 0 || verifySubMode === "contig")),
    );

  const leftSidebarContent = (
    <ErrorBoundary
      variant="panel"
      paneName="Left Sidebar"
      isDark={isDark}
      resetKey={sidebarTab}
    >
      <LeftSidebarRail
        activeTab={sidebarTab}
        onTabChange={setSidebarTab}
        constructs={constructs}
        activeConstructId={activeConstructId}
        oligos={oligos}
        notes={notes}
        activeNoteId={activeNoteId}
        theme={theme}
        defaultPolymerase={defaultPolymerase}
        onSelectConstruct={(id) => {
          selectConstruct(id);
          if (isMobileDrawerMode) setLeftSidebarOpen(false);
        }}
        onSelectConstructRange={(id, start, end, wrapsOrigin) => {
          selectConstruct(id);
          selectRange(start, end, wrapsOrigin, true);
          if (isMobileDrawerMode) setLeftSidebarOpen(false);
        }}
        onImportFiles={(files) => void importFiles(files)}
        onCreateConstruct={() => setNewConstructOpen(true)}
        onDeleteConstruct={deleteConstruct}
        onRenameConstruct={renameConstruct}
        onDuplicateConstruct={duplicateConstruct}
        onToggleTopology={toggleTopology}
        onExportConstruct={exportConstruct}
        onOpenMigrationWizard={() => setMigrationWizardOpen(true)}
        onOpenOrderPlanner={() => setOrderPlannerOpen(true)}
        vaultFolderPath={vaultFolderPath}
        diskSourcesByConstructId={diskSourcesByConstructId}
        onOpenVaultFolder={
          isTauriEnvironment() && !osiMobile
            ? () => {
                const invoke = getTauriInvoke();
                if (!invoke) return;
                void invoke<string | null>("vault_pick_folder").then((folder) => {
                  if (folder) {
                    void openVaultFolder(folder, invoke);
                  }
                });
              }
            : undefined
        }
        onSaveConstructToDisk={(id) => {
          const invoke = getTauriInvoke();
          void saveConstructToVault(id, invoke);
        }}
        onAddOligo={addOligo}
        onDeleteOligo={deleteOligo}
        onSelectNote={selectNote}
        onCreateNote={createNote}
        onUpdateNote={updateNote}
        onDeleteNote={deleteNote}
        onOpenConstructByName={openConstructByName}
        onOpenRegistryEntity={openLimsEntity}
      />
    </ErrorBoundary>
  );

  const rightInspectorContent = (
    <ErrorBoundary
      variant="panel"
      paneName="Right Inspector"
      isDark={isDark}
      resetKey={`${activeConstruct?.id ?? "no-construct"}:${rightInspectorTab}`}
      onRecoverCloseTab={() => activeConstruct && closeTab(activeConstruct.id)}
    >
      <RightInspectorPanel
        activeTab={rightInspectorTab}
        onTabChange={setRightInspectorTab}
        construct={activeConstruct}
        allConstructs={constructs}
        oligos={oligos}
        selection={selection}
        theme={theme}
        defaultPolymerase={defaultPolymerase}
        primerHybridization={primerHybridization}
        onPrimerHybridizationChange={setPrimerHybridization}
        inspectorFocus={inspectorFocus}
        onClearInspectorFocus={clearInspectorFocus}
        colorBlindSafe={colorBlindSafe}
        storedVerificationReport={activeVerificationReport}
        storedTraces={activeEvidence?.traces}
        pendingContigTraces={pendingContigTraces}
        verifySubMode={verifySubMode}
        onVerifySubModeChange={setVerifySubMode}
        onClearPendingContigTraces={clearPendingContigTraces}
        onExportConstruct={(c, fmt) => exportConstruct(c, fmt)}
        activeEnzymes={activeEnzymes}
        customFeatures={customFeatures}
        customEnzymeSets={customEnzymeSets}
        onSelectRange={(start, end) =>
          selectRange(start, end, start > end, true)
        }
        onUpdateConstruct={(updated, summary) =>
          updateConstruct(updated, summary ?? "Inspector update")
        }
        onSelectEnzymes={setActiveEnzymes}
        onAddPrimer={addPrimerToActive}
        onOpenConstruct={selectConstruct}
        onCreateConstruct={(c) => {
          addConstruct(c, true);
          addToast({
            kind: "success",
            title: `Created ${c.name}`,
            description: `${c.sequence.length.toLocaleString()} bp`,
          });
        }}
        onLaunchCloningWizard={(tab) => openWizard(tab)}
        onCopyCli={(cmd) => void copyToClipboard(cmd, "CLI command")}
        onRotateOrigin={rotateActiveOrigin}
      />
    </ErrorBoundary>
  );

  return (
    <div
      className={`h-[100dvh] w-screen flex flex-col overflow-hidden transition-colors ${
        resizingPane ? "select-none cursor-col-resize" : ""
      } ${isDark ? "bg-[#0B0D12] text-slate-100" : "bg-[#FFFFFF] text-slate-900"}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
        }
      }}
      onDrop={(e) => {
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          if (e.defaultPrevented) return;
          e.preventDefault();
          void importFiles(e.dataTransfer.files);
        }
      }}
    >
      {/* Hidden input triggered by Desktop File → Open Sequence File menu */}
      <input
        ref={hiddenOpenFileRef}
        type="file"
        multiple
        className="hidden"
        accept=".gb,.gbk,.gp,.dna,.rna,.prot,.ape,.fasta,.fa,.fna,.fas,.faa,.embl,.emb,.gff,.gff3,.xdna,.fastq,.fq,.fastq.gz,.fq.gz,.ab1,.abi,.fsa,.scf,.ztr,.json,.pstash.json,.zip"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            void importFiles(e.target.files);
          }
          e.target.value = "";
        }}
      />

      {/* Persistent Storage Persistence Failure Warning Banner */}
      {persistenceStatus === "failed" && (
        <div
          role="alert"
          className={`shrink-0 px-3 py-2 border-b flex flex-wrap items-center justify-between gap-2 text-xs ${
            isDark
              ? "bg-rose-950/90 border-rose-500/40 text-rose-100"
              : "bg-rose-50 border-rose-300 text-rose-900"
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0" />
            <span className="font-semibold">Workspace failed to save locally:</span>
            <span className="truncate">
              {persistenceError ?? "Browser storage quota exceeded."} Export a JSON backup so your edits are not lost on reload.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => retryPersist()}
              className={`h-7 px-2.5 rounded-md border text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer ${
                isDark
                  ? "border-rose-400/40 bg-rose-500/20 text-rose-100 hover:bg-rose-500/30"
                  : "border-rose-300 bg-white text-rose-800 hover:bg-rose-100"
              }`}
            >
              <RefreshCw className="w-3 h-3" />
              Retry Save
            </button>
            <button
              type="button"
              onClick={exportWorkspaceJson}
              className="h-7 px-2.5 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
            >
              <Download className="w-3 h-3" />
              Export Workspace JSON
            </button>
          </div>
        </div>
      )}

      {/* Corrupted Storage Recovery Notice */}
      {corruptedStorageRecovered && !dismissedCorruptBanner && (
        <div
          role="status"
          className={`shrink-0 px-3 py-1.5 border-b flex flex-wrap items-center justify-between gap-2 text-xs ${
            isDark
              ? "bg-amber-950/80 border-amber-500/35 text-amber-100"
              : "bg-amber-50 border-amber-300 text-amber-900"
          }`}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
            <span>
              Recovered from corrupted saved workspace data. Your previous raw snapshot was preserved under local backup.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={exportWorkspaceJson}
              className={`h-6 px-2 rounded border text-[11px] font-medium cursor-pointer ${
                isDark
                  ? "border-amber-400/40 bg-amber-500/20 text-amber-100"
                  : "border-amber-300 bg-white text-amber-900"
              }`}
            >
              Export Backup
            </button>
            <button
              type="button"
              aria-label="Dismiss recovery notice"
              onClick={() => setDismissedCorruptBanner(true)}
              className="p-1 rounded hover:bg-black/10 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* OpenScienceInfra iOS/iPadOS Mobile Host Bar */}
      {osiMobile && (
        <OsiMobileHostBar
          activeConstruct={activeConstruct}
          theme={theme}
          onPickMobileFiles={handlePickMobileFiles}
        />
      )}

      {/* Top Unified macOS Overlay TitleBar */}
      <TitleBar />

      {/* Always-on Biological Linter, Agent Callouts & Pending Bio-Diffs Bar */}
      <BioDiagnosticsBar />

      {/* Main 3-Pane IDE Workbench */}
      <div className="relative flex-1 min-h-0 flex overflow-hidden">
        {/* Left Collapsible & Resizable Rail (Desktop / iPad Landscape) */}
        {!isMobileDrawerMode && leftSidebarOpen && (
          <>
            <div
              style={{ width: `${leftSidebarWidth}px` }}
              className="shrink-0 h-full overflow-hidden flex flex-col transition-[opacity] duration-150"
            >
              {leftSidebarContent}
            </div>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize left sidebar"
              aria-valuenow={leftSidebarWidth}
              aria-valuemin={220}
              aria-valuemax={440}
              tabIndex={0}
              onPointerDown={(e) => startSidebarResize("left", e)}
              onDoubleClick={() => setLeftSidebarWidth(DEFAULT_LEFT_SIDEBAR_WIDTH)}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  setLeftSidebarWidth(leftSidebarWidth - 16);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  setLeftSidebarWidth(leftSidebarWidth + 16);
                }
              }}
              title="Drag to resize left sidebar · Double-click to reset"
              className={`w-1.5 shrink-0 cursor-col-resize relative group transition-colors ${
                resizingPane === "left"
                  ? "bg-indigo-500/60"
                  : isDark
                    ? "bg-transparent hover:bg-indigo-500/35"
                    : "bg-transparent hover:bg-indigo-500/30"
              }`}
            >
              <span
                aria-hidden="true"
                className={`absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-1 h-7 rounded-full transition-colors ${
                  resizingPane === "left"
                    ? "bg-indigo-400"
                    : isDark
                      ? "bg-white/15 group-hover:bg-indigo-400"
                      : "bg-slate-300 group-hover:bg-indigo-500"
                }`}
              />
            </div>
          </>
        )}

        {/* Center Workbench: Synchronized Map + Sequence + Split ELN + Slide-Up Bio Console + Selection HUD */}
        <main className="@container flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
          {viewMode === "notebook" ? (
            <ErrorBoundary
              variant="panel"
              paneName="Split Lab Notebook"
              isDark={isDark}
              resetKey={activeNoteId ?? "notebook"}
            >
              <SplitNotebookView
                onExitNotebookMode={(m) => setViewMode(m ?? "split")}
                onOpenConstructInStudio={(id, m) => {
                  selectConstruct(id);
                  setViewMode(m ?? "split");
                }}
                onOpenVerify={(id) => {
                  selectConstruct(id);
                  setViewMode("split");
                  setRightInspectorTab("verify");
                  setRightInspectorOpen(true);
                }}
                onLaunchCloningWizard={(id) => {
                  selectConstruct(id);
                  openWizard("golden_gate");
                }}
              />
            </ErrorBoundary>
          ) : (
            <ErrorBoundary
              variant="panel"
              paneName="Sequence & Map Workbench"
              isDark={isDark}
              resetKey={activeConstructId}
              onRecoverCloseTab={
                activeConstructId ? () => closeTab(activeConstructId) : undefined
              }
            >
              <SplitWorkbench
                construct={activeConstruct}
                cutSites={cutSites}
                isScanningCutSites={isScanning}
              />
            </ErrorBoundary>
          )}
          {!osiMobile && <TerminalDrawer activeConstruct={activeConstruct} />}
          {viewMode !== "notebook" && (
            <SelectionHud construct={activeConstruct} />
          )}
        </main>

        {/* Right Contextual Inspector Panel (Desktop / iPad Landscape) */}
        {!isMobileDrawerMode && canShowRightInspector && (
          <>
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize right inspector"
              aria-valuenow={rightInspectorWidth}
              aria-valuemin={280}
              aria-valuemax={560}
              tabIndex={0}
              onPointerDown={(e) => startSidebarResize("right", e)}
              onDoubleClick={() => setRightInspectorWidth(DEFAULT_RIGHT_INSPECTOR_WIDTH)}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  setRightInspectorWidth(rightInspectorWidth + 16);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  setRightInspectorWidth(rightInspectorWidth - 16);
                }
              }}
              title="Drag to resize inspector · Double-click to reset"
              className={`w-1.5 shrink-0 cursor-col-resize relative group transition-colors ${
                resizingPane === "right"
                  ? "bg-indigo-500/60"
                  : isDark
                    ? "bg-transparent hover:bg-indigo-500/35"
                    : "bg-transparent hover:bg-indigo-500/30"
              }`}
            >
              <span
                aria-hidden="true"
                className={`absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-1 h-7 rounded-full transition-colors ${
                  resizingPane === "right"
                    ? "bg-indigo-400"
                    : isDark
                      ? "bg-white/15 group-hover:bg-indigo-400"
                      : "bg-slate-300 group-hover:bg-indigo-500"
                }`}
              />
            </div>
            <div
              style={{ width: `${rightInspectorWidth}px` }}
              className="shrink-0 h-full overflow-hidden flex flex-col transition-[opacity] duration-150"
            >
              {rightInspectorContent}
            </div>
          </>
        )}

        {/* Mobile / iPad Portrait Slide-Over Left Drawer */}
        {isMobileDrawerMode && leftSidebarOpen && (
          <>
            <div
              aria-hidden="true"
              onClick={() => setLeftSidebarOpen(false)}
              className="absolute inset-0 z-30 bg-black/50 backdrop-blur-[1px] cg-backdrop-in"
            />
            <div
              role="dialog"
              aria-label="Library Drawer"
              className={`absolute inset-y-0 left-0 z-40 w-[300px] max-w-[85vw] h-full flex flex-col shadow-2xl border-r ${
                isDark
                  ? "bg-[#10131C] border-white/[0.1]"
                  : "bg-[#F8FAFC] border-slate-200"
              }`}
            >
              {leftSidebarContent}
            </div>
          </>
        )}

        {/* Mobile / iPad Portrait Slide-Over Right Inspector Sheet */}
        {isMobileDrawerMode && canShowRightInspector && (
          <>
            <div
              aria-hidden="true"
              onClick={() => setRightInspectorOpen(false)}
              className="absolute inset-0 z-30 bg-black/50 backdrop-blur-[1px] cg-backdrop-in"
            />
            <div
              role="dialog"
              aria-label="Inspector Drawer"
              className={`absolute inset-y-0 right-0 z-40 w-[340px] max-w-[90vw] h-full flex flex-col shadow-2xl border-l ${
                isDark
                  ? "bg-[#10131C] border-white/[0.1]"
                  : "bg-[#F8FAFC] border-slate-200"
              }`}
            >
              {rightInspectorContent}
            </div>
          </>
        )}

        {/* Right AI-Native Copilot, Cloning Composer, Wet-Lab Triage & Notion/Google Hub */}
        <AiCopilotSidebar />
      </div>

      {/* Compact Mobile Bottom Safe-Area Bar (iPhone / <640px inside OSI Host) */}
      {isCompactPhone && (
        <nav
          aria-label="Mobile quick controls"
          style={{
            paddingBottom: "max(var(--osi-safe-bottom, env(safe-area-inset-bottom, 0px)), 4px)",
            paddingLeft: "max(var(--osi-safe-left, env(safe-area-inset-left, 0px)), 8px)",
            paddingRight: "max(var(--osi-safe-right, env(safe-area-inset-right, 0px)), 8px)",
          }}
          className={`shrink-0 pt-1 border-t grid grid-cols-[1fr_minmax(0,3fr)_1fr] gap-2 select-none z-30 ${
            isDark
              ? "bg-[#10131C]/95 border-white/[0.09] text-slate-200"
              : "bg-[#F8FAFC]/95 border-slate-200 text-slate-800"
          }`}
        >
          <button
            type="button"
            aria-pressed={leftSidebarOpen}
            onClick={() => {
              void osiPlatform.triggerHaptic("selection");
              if (!leftSidebarOpen) setRightInspectorOpen(false);
              setLeftSidebarOpen(!leftSidebarOpen);
            }}
            className={`osi-touch-target flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium cursor-pointer ${
              leftSidebarOpen
                ? isDark
                  ? "bg-violet-500/20 text-violet-200"
                  : "bg-violet-100 text-violet-800"
                : ""
            }`}
          >
            <PanelLeft className="w-4 h-4" />
            <span>Library</span>
          </button>

          <OsiViewModeSwitch
            onSwitch={() => {
              setLeftSidebarOpen(false);
              setRightInspectorOpen(false);
            }}
          />

          <button
            type="button"
            aria-pressed={rightInspectorOpen}
            onClick={() => {
              void osiPlatform.triggerHaptic("selection");
              if (!rightInspectorOpen) setLeftSidebarOpen(false);
              setRightInspectorOpen(!rightInspectorOpen);
            }}
            className={`osi-touch-target flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium cursor-pointer ${
              rightInspectorOpen
                ? isDark
                  ? "bg-violet-500/20 text-violet-200"
                  : "bg-violet-100 text-violet-800"
                : ""
            }`}
          >
            <PanelRight className="w-4 h-4" />
            <span>Inspector</span>
          </button>
        </nav>
      )}

      {/* Overlays & Modals */}
      <InlineAiBar />
      <BioProposalDrawer />
      {bioToolsOpen && (
        <BioToolsModal
          isOpen={bioToolsOpen}
          initialTab={bioToolsTab}
          onClose={closeBioTools}
        />
      )}
      {wetLabStudioOpen && (
        <WetLabStudioModal
          isOpen={wetLabStudioOpen}
          initialTab={wetLabStudioTab}
          onClose={closeWetLabStudio}
        />
      )}
      {campaignBoardOpen && (
        <CloningCampaignBoard
          isOpen={campaignBoardOpen}
          onClose={() => setCampaignBoardOpen(false)}
        />
      )}
      {orderPlannerOpen && (
        <OrderPlannerModal
          isOpen={orderPlannerOpen}
          onClose={() => setOrderPlannerOpen(false)}
          theme={theme}
          constructs={constructs}
          oligos={oligos}
          defaultPolymerase={defaultPolymerase}
          onAddOligo={addOligo}
          onAddConstructs={(items) => addConstructsBatch(items)}
          onSelectConstruct={(id) => {
            selectConstruct(id);
            setOrderPlannerOpen(false);
          }}
          onNotify={(toast) => addToast(toast)}
        />
      )}
      <MultiplayerPresenceBar
        isOpen={collabModalOpen}
        onClose={() => setCollabModalOpen(false)}
      />
      <CommandPalette activeConstruct={activeConstruct} cutSites={cutSites} />

      <CloningWizardModal
        isOpen={wizardState.isOpen}
        initialTab={wizardState.tab}
        initialSubMode={wizardState.initialSubMode}
        selection={selection}
        defaultPolymerase={defaultPolymerase}
        colorBlindSafe={colorBlindSafe}
        constructs={constructs}
        activeConstruct={activeConstruct}
        theme={theme}
        onClose={closeWizard}
        onConstructCreated={(construct, primers) => {
          addConstruct(construct, true);
          if (primers && primers.length > 0) {
            for (const p of primers) addOligo(p);
          }
          addToast({
            kind: "success",
            title: `Assembled ${construct.name}`,
            description: `${construct.sequence.length.toLocaleString()} bp${
              primers?.length ? ` · +${primers.length} primers` : ""
            }`,
          });
          closeWizard();
        }}
        onBatchCreated={(batchConstructs, batchPrimers) => {
          addConstructsBatch(batchConstructs, batchPrimers);
          addToast({
            kind: "success",
            title: `Generated ${batchConstructs.length} library constructs`,
            description: `${batchPrimers.length} deduplicated primers added to Oligo Library`,
          });
          closeWizard();
        }}
        onCopyCli={(cmd) => void copyToClipboard(cmd, "CLI command")}
      />

      <NewConstructModal
        isOpen={newConstructOpen}
        isDark={isDark}
        defaultCount={constructs.length + 1}
        onClose={() => setNewConstructOpen(false)}
        onCreate={(opts) => createNewConstruct(opts)}
        onImportFiles={(files) => void importFiles(files)}
        onOpenFetchPalette={() => setCommandPaletteOpen(true)}
      />

      <QuickStartModal
        isOpen={quickStartOpen}
        isDark={isDark}
        onClose={() => dismissQuickStart()}
        onTryCloningWizard={() => openWizard("golden_gate")}
        onTryMigrationWizard={() => setMigrationWizardOpen(true)}
        onTryCommandPalette={() => setCommandPaletteOpen(true)}
        onTryBioConsole={() => setTerminalOpen(true)}
        onOpenScientificValidation={() => {
          dismissQuickStart();
          setScientificValidationOpen(true);
        }}
        onOpenGuide={() => {
          dismissQuickStart();
          openGuide("quickstart");
        }}
      />

      <GuideBookModal
        isOpen={guideOpen}
        theme={theme}
        initialChapterId={guideChapterId}
        onToggleTheme={toggleTheme}
        onClose={closeGuide}
      />

      <ScientificValidationModal
        isOpen={scientificValidationOpen}
        isDark={isDark}
        onClose={() => setScientificValidationOpen(false)}
      />

      <ShortcutsModal
        isOpen={shortcutsOpen}
        isDark={isDark}
        onClose={() => setShortcutsOpen(false)}
      />

      <SettingsModal />
      <MigrationWizardModal />
      <LimsWorkspaceModal
        isOpen={limsOpen}
        onClose={() => setLimsOpen(false)}
        theme={theme}
        constructs={constructs}
        activeConstruct={activeConstruct}
        initialEntityId={limsSelectedEntityId}
        onSelectConstruct={(id) => {
          selectConstruct(id);
          setLimsOpen(false);
        }}
        onNotify={(toast) => addToast(toast)}
      />

      {/* Accessible Floating Toast Stack */}
      <div
        aria-live="polite"
        role="status"
        className="fixed bottom-12 right-4 z-[60] flex flex-col gap-2 pointer-events-none max-w-sm"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`pointer-events-auto px-3 py-2 rounded-xl border shadow-xl backdrop-blur-md flex items-start gap-2.5 text-xs cg-toast-in ${
              isDark
                ? "bg-[#1A1E2B]/95 border-white/[0.12] text-slate-100"
                : "bg-white/95 border-slate-200 text-slate-900"
            }`}
          >
            {toast.kind === "success" ? (
              <CheckCircle2
                className={`w-4 h-4 shrink-0 mt-0.5 ${
                  isDark ? "text-emerald-400" : "text-emerald-700"
                }`}
              />
            ) : toast.kind === "error" || toast.kind === "warning" ? (
              <AlertCircle
                className={`w-4 h-4 shrink-0 mt-0.5 ${
                  toast.kind === "error"
                    ? isDark
                      ? "text-rose-400"
                      : "text-rose-700"
                    : isDark
                      ? "text-amber-400"
                      : "text-amber-700"
                }`}
              />
            ) : (
              <Info
                className={`w-4 h-4 shrink-0 mt-0.5 ${
                  isDark ? "text-cyan-400" : "text-cyan-700"
                }`}
              />
            )}
            <div className="flex-1 min-w-0">
              <div className="font-medium leading-snug">{toast.title}</div>
              {toast.description && (
                <div
                  className={`text-[11px] truncate mt-0.5 ${
                    isDark ? "text-slate-300" : "text-slate-600"
                  }`}
                >
                  {toast.description}
                </div>
              )}
              {toast.action && (
                <button
                  type="button"
                  onClick={() => {
                    toast.action?.onClick();
                    dismissToast(toast.id);
                  }}
                  className={`mt-1.5 px-2 py-0.5 rounded text-[11px] font-semibold cursor-pointer ${
                    isDark
                      ? "bg-indigo-500/25 text-indigo-200 hover:bg-indigo-500/35"
                      : "bg-indigo-100 text-indigo-800 hover:bg-indigo-200"
                  }`}
                >
                  {toast.action.label}
                </button>
              )}
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              onClick={() => dismissToast(toast.id)}
              className={`p-0.5 rounded shrink-0 cursor-pointer ${
                isDark
                  ? "text-slate-400 hover:text-slate-100"
                  : "text-slate-500 hover:text-slate-900"
              }`}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export default App;
