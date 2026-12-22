import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { saveDataUrlFile } from "../../lib/file-export";
import {
  ArrowLeftRight,
  BookOpen,
  Camera,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  Crosshair,
  Dna,
  Download,
  Eye,
  FileUp,
  Filter,
  FlaskConical,
  GitMerge,
  Globe,
  Loader2,
  Lock,
  Maximize2,
  Plus,
  RotateCw,
  Search,
  Sparkles,
  Unlock,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  type Construct,
  type CrisprGuide,
  type CutSite,
  type Feature,
  type Primer,
  reverseComplement,
  sliceCircular,
  translateDna,
} from "@pstash/bio-core";
import {
  CircularMapCanvas,
  type CircularCanvasHit,
  type CircularMapCanvasHandle,
  type DirectEditKeyAction,
  LinearMapCanvas,
  type LinearMapCanvasHandle,
  SequenceCanvas,
  type SequenceCanvasHandle,
  type SequenceSelection,
  type TranslationTrackMode,
} from "../../canvas";
import { useWorkbenchStore } from "../../store/workbench-store";
import {
  type FindMaxMismatches,
  type FindMatch,
  type FindMode,
  searchConstructMatches,
} from "./find-matches";
import { ContextMenu, type ContextMenuItem, isOsiMobileHost } from "../common";

export interface SplitWorkbenchProps {
  construct: Construct | null;
  cutSites: CutSite[];
  isScanningCutSites?: boolean;
}

const TRANSLATION_MODES: Array<{ id: TranslationTrackMode; label: string }> = [
  { id: "none", label: "AA Off" },
  { id: "cds", label: "CDS AA" },
  { id: "frames_forward", label: "3-Frame" },
  { id: "frames_6", label: "6-Frame" },
];

export const SplitWorkbench: React.FC<SplitWorkbenchProps> = ({
  construct,
  cutSites,
  isScanningCutSites = false,
}) => {
  const viewMode = useWorkbenchStore((s) => s.viewMode);
  const mapMode = useWorkbenchStore((s) => s.mapMode);
  const theme = useWorkbenchStore((s) => s.theme);
  const fontPreset = useWorkbenchStore((s) => s.fontPreset);
  const colorBlindSafe = useWorkbenchStore((s) => s.colorBlindSafe);
  const selection = useWorkbenchStore((s) => s.selection);
  const directEditMode = useWorkbenchStore((s) => s.directEditMode);
  const cursorBp = useWorkbenchStore((s) => s.cursorBp);
  const selectedFeatureId = useWorkbenchStore((s) => s.selectedFeatureId);
  const sequenceTracks = useWorkbenchStore((s) => s.sequenceTracks);
  const pendingScrollBp = useWorkbenchStore((s) => s.pendingScrollBp);
  const verificationReports = useWorkbenchStore((s) => s.verificationReports);
  const publicationMode = useWorkbenchStore((s) => s.publicationMode);
  const lastSyncPulseAt = useWorkbenchStore((s) => s.lastSyncPulseAt);
  const findBarOpen = useWorkbenchStore((s) => s.findBarOpen);

  const setSelection = useWorkbenchStore((s) => s.setSelection);
  const setDirectEditMode = useWorkbenchStore((s) => s.setDirectEditMode);
  const setCursorBp = useWorkbenchStore((s) => s.setCursorBp);
  const editActiveSequence = useWorkbenchStore((s) => s.editActiveSequence);
  const copyActiveSelection = useWorkbenchStore((s) => s.copyActiveSelection);
  const pasteIntoActiveConstruct = useWorkbenchStore((s) => s.pasteIntoActiveConstruct);
  const setSelectedFeatureId = useWorkbenchStore((s) => s.setSelectedFeatureId);
  const setHoverBp = useWorkbenchStore((s) => s.setHoverBp);
  const requestScrollToBp = useWorkbenchStore((s) => s.requestScrollToBp);
  const clearPendingScrollBp = useWorkbenchStore((s) => s.clearPendingScrollBp);
  const setViewMode = useWorkbenchStore((s) => s.setViewMode);
  const updateSequenceTracks = useWorkbenchStore((s) => s.updateSequenceTracks);
  const togglePublicationMode = useWorkbenchStore((s) => s.togglePublicationMode);
  const exportConstruct = useWorkbenchStore((s) => s.exportConstruct);
  const setNewConstructOpen = useWorkbenchStore((s) => s.setNewConstructOpen);
  const setMigrationWizardOpen = useWorkbenchStore((s) => s.setMigrationWizardOpen);
  const setCommandPaletteOpen = useWorkbenchStore((s) => s.setCommandPaletteOpen);
  const setFindBarOpen = useWorkbenchStore((s) => s.setFindBarOpen);
  const setRightInspectorTab = useWorkbenchStore((s) => s.setRightInspectorTab);
  const primerHybridization = useWorkbenchStore((s) => s.primerHybridization);
  const focusInspectorObject = useWorkbenchStore((s) => s.focusInspectorObject);
  const openWizard = useWorkbenchStore((s) => s.openWizard);
  const importFiles = useWorkbenchStore((s) => s.importFiles);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const rotateActiveOrigin = useWorkbenchStore((s) => s.rotateActiveOrigin);
  const flipActiveConstruct = useWorkbenchStore((s) => s.flipActiveConstruct);
  const duplicateConstruct = useWorkbenchStore((s) => s.duplicateConstruct);
  const toggleTopology = useWorkbenchStore((s) => s.toggleTopology);
  const addToast = useWorkbenchStore((s) => s.addToast);

  const containerRef = useRef<HTMLDivElement>(null);
  const circularRef = useRef<CircularMapCanvasHandle>(null);
  const linearRef = useRef<LinearMapCanvasHandle>(null);
  const sequenceRef = useRef<SequenceCanvasHandle>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const emptyImportRef = useRef<HTMLInputElement>(null);

  const [splitRatio, setSplitRatio] = useState(0.47);
  const [containerWidth, setContainerWidth] = useState(1000);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [showGcRing, setShowGcRing] = useState(false);
  const [showLabels, setShowLabels] = useState(true);
  const [uniqueCuttersOnly, setUniqueCuttersOnly] = useState(false);

  // Floating Cmd+F Find-in-Construct state
  const [findQuery, setFindQuery] = useState("");
  const [findMode, setFindMode] = useState<FindMode>("dna");
  const [findRevComp, setFindRevComp] = useState(true);
  const [findIupac, setFindIupac] = useState(true);
  const [findMaxMismatches, setFindMaxMismatches] = useState<FindMaxMismatches>(0);
  const [findIdx, setFindIdx] = useState(0);

  // Right-click canvas context menu state
  const [canvasMenu, setCanvasMenu] = useState<{
    x: number;
    y: number;
    hit: CircularCanvasHit | null;
    bp?: number;
    source: "map" | "sequence";
  } | null>(null);

  const isDark = theme === "dark";
  const verificationReport = construct
    ? (verificationReports[construct.id] ?? null)
    : null;

  const clampRatioToMinPane = useCallback((ratio: number, width: number) => {
    const minPanePx = 280;
    if (width <= minPanePx * 2) return 0.5;
    const minR = Math.max(0.25, minPanePx / width);
    const maxR = Math.min(0.75, 1 - minPanePx / width);
    return Math.min(maxR, Math.max(minR, ratio));
  }, []);

  const clampedRatio = clampRatioToMinPane(splitRatio, containerWidth);
  const canFitSplit = containerWidth >= 560;
  // Too narrow for side-by-side panes: the iOS host stacks them, other shells fall back to Map
  const stackSplit = viewMode === "split" && !canFitSplit && isOsiMobileHost();
  const effectiveViewMode =
    viewMode === "split" && !canFitSplit && !stackSplit ? "map" : viewMode;
  const showMap = effectiveViewMode === "map" || effectiveViewMode === "split";
  const showSeq = effectiveViewMode === "sequence" || effectiveViewMode === "split";

  const prevShowSeqRef = useRef(showSeq);
  const prevConstructIdRef = useRef<string | null>(construct?.id ?? null);
  const lastLinearFocusedRef = useRef<string | null>(null);

  const navigateSequenceTo = useCallback(
    (bp: number) => {
      if (showSeq && sequenceRef.current) {
        sequenceRef.current.scrollToPosition(bp, "smooth");
        clearPendingScrollBp();
      } else {
        requestScrollToBp(bp);
      }
    },
    [showSeq, clearPendingScrollBp, requestScrollToBp],
  );

  // Memoize effective sequence track config so SequenceCanvas doesn't churn draw/observers on every parent render
  const effectiveSequenceTracks = useMemo(
    () => ({
      ...sequenceTracks,
      uniqueCuttersOnly: sequenceTracks.uniqueCuttersOnly || uniqueCuttersOnly,
    }),
    [sequenceTracks, uniqueCuttersOnly],
  );

  // Track container width to enforce >= 280px min split pane widths
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) setContainerWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Focus find input whenever Cmd+F opens it
  useEffect(() => {
    if (findBarOpen) {
      setTimeout(() => {
        findInputRef.current?.focus();
        findInputRef.current?.select();
      }, 10);
    }
  }, [findBarOpen]);

  const findMatches = useMemo<FindMatch[]>(() => {
    if (!findBarOpen || !construct || !findQuery.trim()) return [];
    return searchConstructMatches(
      construct,
      cutSites,
      findQuery,
      findMode,
      findRevComp,
      findIupac,
      findMaxMismatches,
    );
  }, [
    findBarOpen,
    construct,
    cutSites,
    findQuery,
    findMode,
    findRevComp,
    findIupac,
    findMaxMismatches,
  ]);

  // Jump to first match when query/matches update
  useEffect(() => {
    setFindIdx(0);
    if (findBarOpen && findMatches.length > 0) {
      const first = findMatches[0];
      setSelection({
        start: first.start,
        end: first.end,
        wrapsOrigin: first.wrapsOrigin,
      });
      navigateSequenceTo(first.start);
    }
  }, [
    findBarOpen,
    findQuery,
    findMode,
    findRevComp,
    findIupac,
    findMaxMismatches,
    construct?.id,
    cutSites,
  ]);

  const jumpToFindMatch = useCallback(
    (nextIdx: number) => {
      if (findMatches.length === 0) return;
      const wrapped =
        ((nextIdx % findMatches.length) + findMatches.length) % findMatches.length;
      setFindIdx(wrapped);
      const target = findMatches[wrapped];
      setSelection({
        start: target.start,
        end: target.end,
        wrapsOrigin: target.wrapsOrigin,
      });
      navigateSequenceTo(target.start);
      if (construct && (mapMode === "linear" || construct.topology === "linear")) {
        const span = Math.min(800, Math.max(200, Math.floor(construct.sequence.length * 0.25)));
        const start = Math.max(0, target.start - Math.floor(span / 4));
        const end = Math.min(construct.sequence.length, start + span);
        linearRef.current?.focusRange(start, end);
      }
    },
    [findMatches, setSelection, construct, mapMode, navigateSequenceTo],
  );

  // Respond to external jump-to-bp requests (immediate if Sequence view is visible, deferred until Sequence mounts otherwise)
  useEffect(() => {
    const wasSeqVisible = prevShowSeqRef.current;
    const sameConstruct = prevConstructIdRef.current === (construct?.id ?? null);
    prevShowSeqRef.current = showSeq;
    prevConstructIdRef.current = construct?.id ?? null;

    if (pendingScrollBp === null || !construct) {
      lastLinearFocusedRef.current = null;
      return;
    }

    const focusKey = `${construct.id}:${pendingScrollBp}`;
    if (
      (mapMode === "linear" || construct.topology === "linear") &&
      lastLinearFocusedRef.current !== focusKey
    ) {
      lastLinearFocusedRef.current = focusKey;
      const span = Math.min(800, Math.max(200, Math.floor(construct.sequence.length * 0.25)));
      const start = Math.max(0, pendingScrollBp - Math.floor(span / 4));
      const end = Math.min(construct.sequence.length, start + span);
      linearRef.current?.focusRange(start, end);
    }

    if (showSeq && sequenceRef.current) {
      const behavior = wasSeqVisible && sameConstruct ? "smooth" : "instant";
      sequenceRef.current.scrollToPosition(pendingScrollBp, behavior);
      clearPendingScrollBp();
    }
  }, [pendingScrollBp, construct, mapMode, showSeq, clearPendingScrollBp]);

  const handleExportPng = useCallback(() => {
    const dataUrl = circularRef.current?.exportPng();
    if (!dataUrl || !construct) {
      addToast({ kind: "warning", title: "Switch to Circular Map to snapshot PNG" });
      return;
    }
    const safeName = construct.name.replace(/[^a-zA-Z0-9._-]+/g, "_");
    void saveDataUrlFile(dataUrl, `${safeName}.png`).then((res) => {
      if (res.status === "saved") {
        addToast({
          kind: "success",
          title: `Saved ${construct.name}.png`,
          ...(res.path ? { description: res.path } : {}),
        });
      } else if (res.status === "error") {
        addToast({ kind: "error", title: `Could not save ${construct.name}.png`, description: res.error });
      }
    });
  }, [construct, addToast]);

  // Listen for TitleBar Export -> Retina PNG event
  useEffect(() => {
    const handler = () => handleExportPng();
    window.addEventListener("pstash:export-png", handler);
    return () => window.removeEventListener("pstash:export-png", handler);
  }, [handleExportPng]);

  // Split divider pointer dragging with pointer capture & full cancel/blur/unmount cleanup
  const activeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      activeCleanupRef.current?.();
    };
  }, []);

  const handleDividerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.preventDefault();
      const targetEl = e.currentTarget;
      const pointerId = e.pointerId;
      try {
        targetEl.setPointerCapture(pointerId);
      } catch {
        // ignore if unsupported
      }
      setDraggingSplit(true);
      const container = containerRef.current;
      if (!container) return;

      // Cache container rect once on drag start & coalesce updates to 1 rAF per frame (M3)
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) {
        setDraggingSplit(false);
        return;
      }
      let pendingRatio: number | null = null;
      let rafId = 0;

      const onMove = (ev: PointerEvent) => {
        const ratio = (ev.clientX - rect.left) / rect.width;
        pendingRatio = clampRatioToMinPane(ratio, rect.width);
        if (rafId === 0) {
          rafId = requestAnimationFrame(() => {
            rafId = 0;
            if (pendingRatio !== null) {
              setSplitRatio(pendingRatio);
              pendingRatio = null;
            }
          });
        }
      };

      const cleanup = () => {
        if (rafId !== 0) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
        if (pendingRatio !== null) {
          setSplitRatio(pendingRatio);
          pendingRatio = null;
        }
        setDraggingSplit(false);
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
        activeCleanupRef.current = null;
      };

      activeCleanupRef.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
      window.addEventListener("blur", cleanup);
    },
    [clampRatioToMinPane],
  );

  const handleFeatureClick = useCallback(
    (feature: Feature) => {
      const firstSeg = feature.segments[0];
      const lastSeg = feature.segments[feature.segments.length - 1];
      if (!firstSeg || !lastSeg) return;
      setSelectedFeatureId(feature.id);
      const hasWrappingSeg = feature.segments.some((sg) => sg.start > sg.end);
      const wrapsOrigin =
        construct?.topology === "circular" &&
        (hasWrappingSeg || lastSeg.end < firstSeg.start);
      setSelection({
        start: firstSeg.start,
        end: lastSeg.end,
        wrapsOrigin,
      });
      navigateSequenceTo(firstSeg.start);
    },
    [construct?.topology, setSelection, setSelectedFeatureId, navigateSequenceTo],
  );

  const handleCutSiteClick = useCallback(
    (site: CutSite) => {
      setSelectedFeatureId(null);
      setSelection({
        start: site.recognitionStart,
        end: site.recognitionEnd,
        wrapsOrigin: site.recognitionStart > site.recognitionEnd,
      });
      navigateSequenceTo(site.topCut);
    },
    [setSelection, setSelectedFeatureId, navigateSequenceTo],
  );

  const handlePrimerClick = useCallback(
    (primer: Primer) => {
      setSelectedFeatureId(null);
      setSelection({
        start: primer.start,
        end: primer.end,
        wrapsOrigin: primer.start > primer.end,
      });
      navigateSequenceTo(primer.start);
    },
    [setSelection, setSelectedFeatureId, navigateSequenceTo],
  );

  const handleFeatureDoubleClick = useCallback(
    (feature: Feature) => {
      handleFeatureClick(feature);
      focusInspectorObject({ kind: "feature", id: feature.id, mode: "edit" });
    },
    [handleFeatureClick, focusInspectorObject],
  );

  const handlePrimerDoubleClick = useCallback(
    (primer: Primer) => {
      handlePrimerClick(primer);
      focusInspectorObject({ kind: "primer", id: primer.id, mode: "edit" });
    },
    [handlePrimerClick, focusInspectorObject],
  );

  const handleCutSiteDoubleClick = useCallback(
    (site: CutSite) => {
      handleCutSiteClick(site);
      focusInspectorObject({ kind: "enzyme", name: site.enzymeName, position: site.topCut });
    },
    [handleCutSiteClick, focusInspectorObject],
  );

  const handleCrisprClick = useCallback(
    (guide: CrisprGuide) => {
      setSelectedFeatureId(null);
      setSelection({
        start: guide.start,
        end: guide.end,
        wrapsOrigin: guide.start > guide.end,
      });
      navigateSequenceTo(guide.cutPosition ?? guide.start);
    },
    [setSelection, setSelectedFeatureId, navigateSequenceTo],
  );

  const handleMapSelectionCommit = useCallback(
    (sel: SequenceSelection | null, focusBp?: number) => {
      if (!sel) {
        clearPendingScrollBp();
        return;
      }
      navigateSequenceTo(focusBp ?? sel.start);
    },
    [clearPendingScrollBp, navigateSequenceTo],
  );

  const cycleTranslationMode = useCallback(() => {
    const idx = TRANSLATION_MODES.findIndex(
      (m) => m.id === sequenceTracks.translation,
    );
    const next = TRANSLATION_MODES[(idx + 1) % TRANSLATION_MODES.length];
    updateSequenceTracks({ translation: next.id });
  }, [sequenceTracks.translation, updateSequenceTracks]);

  const handleDirectEditKey = useCallback(
    (action: DirectEditKeyAction) => {
      if (!construct || !directEditMode || construct.moleculeType === "protein") return;
      if (action.kind === "type") {
        if (selection) {
          editActiveSequence("replace", selection.start, selection.end, action.base, {
            silentToast: true,
            warnOnCdsImpact: true,
            preserveCaret: true,
          });
        } else {
          const caret = Math.max(0, Math.min(construct.sequence.length, cursorBp ?? 0));
          editActiveSequence("insert", caret, caret, action.base, {
            silentToast: true,
            warnOnCdsImpact: true,
            preserveCaret: true,
          });
        }
        return;
      }
      if (action.kind === "backspace") {
        if (selection) {
          editActiveSequence("delete", selection.start, selection.end, "", {
            silentToast: true,
            warnOnCdsImpact: true,
            preserveCaret: true,
          });
        } else {
          const caret = Math.max(0, Math.min(construct.sequence.length, cursorBp ?? 0));
          if (caret > 0) {
            editActiveSequence("delete", caret - 1, caret, "", {
              silentToast: true,
              warnOnCdsImpact: true,
              preserveCaret: true,
            });
          }
        }
        return;
      }
      if (selection) {
        editActiveSequence("delete", selection.start, selection.end, "", {
          silentToast: true,
          warnOnCdsImpact: true,
          preserveCaret: true,
        });
      } else {
        const caret = Math.max(0, Math.min(construct.sequence.length, cursorBp ?? 0));
        if (caret < construct.sequence.length) {
          editActiveSequence("delete", caret, caret + 1, "", {
            silentToast: true,
            warnOnCdsImpact: true,
            preserveCaret: true,
          });
        }
      }
    },
    [construct, cursorBp, directEditMode, editActiveSequence, selection],
  );

  // Build right-click context menu items for Map & Sequence canvases
  const canvasMenuItems = useMemo<ContextMenuItem[]>(() => {
    if (!canvasMenu || !construct) return [];
    const items: ContextMenuItem[] = [];
    const isProtein = construct.moleculeType === "protein";
    const isRna = construct.moleculeType === "RNA";
    const unit = isProtein ? "aa" : isRna ? "nt" : "bp";

    const activeRange = selection;
    const selectedSeq = activeRange
      ? (activeRange.wrapsOrigin ??
          (construct.topology === "circular" && activeRange.start > activeRange.end))
        ? sliceCircular(construct.sequence, activeRange.start, activeRange.end)
        : construct.sequence.slice(activeRange.start, activeRange.end)
      : "";

    if (selectedSeq) {
      if (activeRange) {
        items.push({
          id: "reveal-in-seq",
          label:
            effectiveViewMode === "map"
              ? "Show Selection in Sequence View"
              : "Scroll to Selection",
          icon: <Crosshair className="w-3.5 h-3.5" />,
          onSelect: () => {
            if (effectiveViewMode === "map") {
              requestScrollToBp(activeRange.start);
              setViewMode("sequence");
            } else {
              sequenceRef.current?.scrollToPosition(activeRange.start, "smooth");
            }
          },
        });
      }
      items.push({
        id: "copy-sel",
        label: `Copy Selected ${isProtein ? "Protein" : isRna ? "RNA" : "DNA"} (${selectedSeq.length} ${unit})`,
        icon: <Copy className="w-3.5 h-3.5" />,
        onSelect: () => {
          if (activeRange && activeRange !== selection) {
            setSelection(activeRange);
          }
          if (activeRange && activeRange === selection) {
            void copyActiveSelection({ revComp: false });
          } else {
            void copyToClipboard(selectedSeq, `${selectedSeq.length} ${unit}`);
          }
        },
      });
      if (!isProtein) {
        items.push(
          {
            id: "copy-rc",
            label: "Copy Reverse Complement",
            icon: <ArrowLeftRight className="w-3.5 h-3.5" />,
            onSelect: () => {
              if (activeRange && activeRange === selection) {
                void copyActiveSelection({ revComp: true });
              } else {
                void copyToClipboard(
                  reverseComplement(selectedSeq, isRna),
                  `${selectedSeq.length} ${unit} RevComp`,
                );
              }
            },
          },
          {
            id: "copy-aa",
            label: "Copy Translation (Frame +1)",
            icon: <Sparkles className="w-3.5 h-3.5" />,
            onSelect: () => {
              const aa = translateDna(selectedSeq, { frame: 0 });
              void copyToClipboard(aa, `${aa.length} aa translation`);
            },
          },
        );
      }
    }

    if (directEditMode && !isProtein) {
      items.push(
        {
          id: "paste-seq",
          label: "Paste Sequence",
          icon: <ClipboardPaste className="w-3.5 h-3.5" />,
          separatorBefore: items.length > 0 && !selectedSeq,
          onSelect: () => void pasteIntoActiveConstruct({ revComp: false }),
        },
        {
          id: "paste-rc",
          label: "Paste Reverse Complement",
          icon: <ArrowLeftRight className="w-3.5 h-3.5" />,
          onSelect: () => void pasteIntoActiveConstruct({ revComp: true }),
        },
      );
    }

    if (construct.topology === "circular" && !isProtein) {
      const originTarget =
        canvasMenu.hit?.kind === "ring"
          ? canvasMenu.hit.bp
          : canvasMenu.bp !== undefined
            ? canvasMenu.bp
            : activeRange?.start ?? null;
      if (originTarget !== null) {
        items.push({
          id: "set-origin",
          label: `Set Origin (bp 1) Here (bp ${originTarget + 1})`,
          icon: <RotateCw className="w-3.5 h-3.5" />,
          separatorBefore: items.length > 0,
          onSelect: () => rotateActiveOrigin(originTarget),
        });
      }
    }

    items.push(
      {
        id: "find-in-construct",
        label: "Find in Construct…",
        icon: <Search className="w-3.5 h-3.5" />,
        separatorBefore: items.length > 0,
        onSelect: () => setFindBarOpen(true),
      },
      {
        id: "sdm",
        label: "Site-Directed Mutagenesis (SDM)…",
        icon: <FlaskConical className="w-3.5 h-3.5" />,
        disabled: isProtein,
        onSelect: () => openWizard("pcr_sdm", "sdm"),
      },
      {
        id: "crispr",
        label: "Design CRISPR gRNAs",
        icon: <Crosshair className="w-3.5 h-3.5" />,
        disabled: isProtein,
        onSelect: () => setRightInspectorTab("crispr"),
      },
      {
        id: "flip",
        label: "Flip Construct (5'↔3' RevComp)",
        icon: <ArrowLeftRight className="w-3.5 h-3.5" />,
        disabled: isProtein,
        separatorBefore: true,
        onSelect: () => flipActiveConstruct(),
      },
      {
        id: "toggle-topo",
        label:
          construct.topology === "circular"
            ? "Convert to Linear"
            : "Convert to Circular",
        icon: <Dna className="w-3.5 h-3.5" />,
        disabled: isProtein,
        onSelect: () => toggleTopology(construct.id),
      },
      {
        id: "dup",
        label: "Duplicate Construct",
        icon: <Copy className="w-3.5 h-3.5" />,
        onSelect: () => duplicateConstruct(construct.id),
      },
      {
        id: "export-dna",
        label: "Export SnapGene (.dna)",
        icon: <Download className="w-3.5 h-3.5" />,
        separatorBefore: true,
        onSelect: () => exportConstruct(construct, "dna"),
      },
      {
        id: "export-svg",
        label: "Export Publication SVG",
        icon: <Download className="w-3.5 h-3.5" />,
        onSelect: () => exportConstruct(construct, "svg"),
      },
    );

    return items;
  }, [
    canvasMenu,
    construct,
    selection,
    setSelection,
    directEditMode,
    copyToClipboard,
    copyActiveSelection,
    pasteIntoActiveConstruct,
    rotateActiveOrigin,
    setFindBarOpen,
    openWizard,
    setRightInspectorTab,
    flipActiveConstruct,
    toggleTopology,
    duplicateConstruct,
    exportConstruct,
    effectiveViewMode,
    requestScrollToBp,
    setViewMode,
  ]);

  if (!construct) {
    return (
      <div
        className={`flex-1 flex flex-col items-center justify-center p-8 text-center ${
          isDark ? "bg-[#0B0D12] text-slate-300" : "bg-white text-slate-700"
        }`}
      >
        <input
          ref={emptyImportRef}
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
        <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-indigo-500/20 to-cyan-500/20 border border-indigo-500/30 flex items-center justify-center mb-4">
          <Dna className={`w-6 h-6 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />
        </div>
        <h2 className="text-base font-semibold">No Construct Open</h2>
        <p className={`text-xs mt-1 max-w-md ${isDark ? "text-slate-400" : "text-slate-600"}`}>
          Open a plasmid from the Vault sidebar, drag &amp; drop any{" "}
          <code className="font-mono">.dna</code>,{" "}
          <code className="font-mono">.gb</code>,{" "}
          <code className="font-mono">.ape</code>, or{" "}
          <code className="font-mono">.ab1</code> file, or start a cloning wizard.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={() => setNewConstructOpen(true)}
            className="h-8 px-3 rounded-lg text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white flex items-center gap-1.5 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            New Construct
          </button>
          <button
            type="button"
            onClick={() => emptyImportRef.current?.click()}
            className={`h-8 px-3 rounded-lg text-xs font-medium border flex items-center gap-1.5 cursor-pointer ${
              isDark
                ? "bg-[#1A1E2B] border-white/10 text-slate-200 hover:bg-white/10"
                : "bg-slate-50 border-slate-300 text-slate-800 hover:bg-slate-100"
            }`}
          >
            <Upload className={`w-3.5 h-3.5 ${isDark ? "text-indigo-300" : "text-indigo-700"}`} />
            Import File
          </button>
          <button
            type="button"
            onClick={() => setCommandPaletteOpen(true)}
            className={`h-8 px-3 rounded-lg text-xs font-medium border flex items-center gap-1.5 cursor-pointer ${
              isDark
                ? "bg-[#1A1E2B] border-white/10 text-slate-200 hover:bg-white/10"
                : "bg-slate-50 border-slate-300 text-slate-800 hover:bg-slate-100"
            }`}
          >
            <Globe className={`w-3.5 h-3.5 ${isDark ? "text-cyan-300" : "text-cyan-700"}`} />
            Fetch NCBI / Addgene
          </button>
          <button
            type="button"
            onClick={() => openWizard("golden_gate")}
            className={`h-8 px-3 rounded-lg text-xs font-medium border flex items-center gap-1.5 cursor-pointer ${
              isDark
                ? "bg-[#1A1E2B] border-white/10 text-slate-200 hover:bg-white/10"
                : "bg-slate-50 border-slate-300 text-slate-800 hover:bg-slate-100"
            }`}
          >
            <GitMerge className={`w-3.5 h-3.5 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />
            Cloning Wizard
          </button>
          <button
            type="button"
            onClick={() => setMigrationWizardOpen(true)}
            className={`h-8 px-3 rounded-lg text-xs font-medium border flex items-center gap-1.5 cursor-pointer ${
              isDark
                ? "bg-[#1A1E2B] border-white/10 text-slate-200 hover:bg-white/10"
                : "bg-slate-50 border-slate-300 text-slate-800 hover:bg-slate-100"
            }`}
          >
            <FileUp className={`w-3.5 h-3.5 ${isDark ? "text-emerald-400" : "text-emerald-700"}`} />
            Migrate Library
          </button>
        </div>
      </div>
    );
  }

  const effectiveMapMode =
    construct.topology === "linear" ? "linear" : mapMode;
  const currentTranslationLabel =
    TRANSLATION_MODES.find((m) => m.id === sequenceTracks.translation)?.label ??
    "CDS AA";

  return (
    <div
      ref={containerRef}
      className={`flex-1 min-h-0 min-w-0 flex relative overflow-hidden ${
        draggingSplit ? "select-none cursor-col-resize" : ""
      } ${isDark ? "bg-[#0B0D12]" : "bg-white"}${stackSplit ? " flex-col" : ""}`}
    >
      {/* Floating Cmd+F Inline Sequence Find Bar */}
      {findBarOpen && (
        <div
          role="search"
          aria-label="Find in active construct"
          className={`absolute top-2.5 right-2.5 z-30 w-[360px] max-w-[calc(100%-20px)] rounded-xl border p-2 shadow-2xl backdrop-blur-xl cg-modal-in ${
            isDark
              ? "bg-[#161A26]/95 border-white/15 text-slate-100"
              : "bg-white/98 border-slate-300 text-slate-900"
          }`}
        >
          <div className="flex items-center gap-1.5">
            <Search className={`w-3.5 h-3.5 shrink-0 ${isDark ? "text-cyan-400" : "text-indigo-600"}`} />
            <input
              ref={findInputRef}
              type="text"
              value={findQuery}
              onChange={(e) => setFindQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setFindBarOpen(false);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  jumpToFindMatch(e.shiftKey ? findIdx - 1 : findIdx + 1);
                }
              }}
              placeholder={
                findMode === "dna"
                  ? "Find DNA (≥3 bp), bp 1420, or 1200..1850"
                  : findMode === "protein"
                    ? "Find peptide motif (e.g. MVSKG)"
                    : "Find feature or enzyme name (e.g. eGFP, EcoRI)"
              }
              aria-label="Search sequence, peptide, feature, or enzyme"
              className={`flex-1 min-w-0 bg-transparent text-xs font-mono ${
                isDark
                  ? "text-slate-100 placeholder:text-slate-400"
                  : "text-slate-900 placeholder:text-slate-500"
              }`}
            />
            <span
              className={`font-mono text-[11px] tabular-nums shrink-0 ${
                findMatches.length > 0
                  ? isDark
                    ? "text-cyan-300"
                    : "text-cyan-700"
                  : isDark
                    ? "text-slate-400"
                    : "text-slate-500"
              }`}
            >
              {findQuery.trim()
                ? findMatches.length > 0
                  ? `${findIdx + 1}/${findMatches.length}`
                  : "0/0"
                : ""}
            </span>
            <button
              type="button"
              disabled={findMatches.length === 0}
              onClick={() => jumpToFindMatch(findIdx - 1)}
              aria-label="Previous match"
              title="Previous match (Shift+Enter)"
              className={`p-1 rounded cursor-pointer disabled:opacity-35 ${
                isDark ? "hover:bg-white/10" : "hover:bg-slate-100"
              }`}
            >
              <ChevronUp className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              disabled={findMatches.length === 0}
              onClick={() => jumpToFindMatch(findIdx + 1)}
              aria-label="Next match"
              title="Next match (Enter)"
              className={`p-1 rounded cursor-pointer disabled:opacity-35 ${
                isDark ? "hover:bg-white/10" : "hover:bg-slate-100"
              }`}
            >
              <ChevronDown className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setFindBarOpen(false)}
              aria-label="Close find bar"
              className={`p-1 rounded cursor-pointer ${
                isDark ? "text-slate-400 hover:bg-white/10 hover:text-slate-100" : "text-slate-500 hover:bg-slate-100 hover:text-slate-900"
              }`}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-1">
              {(
                [
                  ["dna", "DNA"],
                  ["protein", "Protein"],
                  ["feature", "Feat / Enz"],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={findMode === m}
                  onClick={() => setFindMode(m)}
                  className={`px-1.5 py-0.5 rounded font-medium cursor-pointer ${
                    findMode === m
                      ? isDark
                        ? "bg-indigo-500/25 text-indigo-200"
                        : "bg-indigo-100 text-indigo-800"
                      : isDark
                        ? "text-slate-400 hover:bg-white/[0.06]"
                        : "text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {findMode !== "feature" && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  aria-pressed={findRevComp}
                  onClick={() => setFindRevComp((v) => !v)}
                  className={`px-1.5 py-0.5 rounded font-mono cursor-pointer ${
                    findRevComp
                      ? isDark
                        ? "bg-cyan-500/20 text-cyan-300"
                        : "bg-cyan-100 text-cyan-800"
                      : isDark
                        ? "text-slate-400 hover:bg-white/[0.06]"
                        : "text-slate-600 hover:bg-slate-100"
                  }`}
                >
                  RC
                </button>
                {findMode === "dna" && (
                  <>
                    <button
                      type="button"
                      aria-pressed={findIupac}
                      onClick={() => setFindIupac((v) => !v)}
                      className={`px-1.5 py-0.5 rounded font-mono cursor-pointer ${
                        findIupac
                          ? isDark
                            ? "bg-emerald-500/20 text-emerald-300"
                            : "bg-emerald-100 text-emerald-800"
                          : isDark
                            ? "text-slate-400 hover:bg-white/[0.06]"
                            : "text-slate-600 hover:bg-slate-100"
                      }`}
                    >
                      IUPAC
                    </button>
                    <button
                      type="button"
                      aria-label="Allowed mismatches"
                      aria-pressed={findMaxMismatches > 0}
                      title="Cycle allowed mismatches (0–3 bp; requires ≥4 bp query)"
                      onClick={() =>
                        setFindMaxMismatches((m) => ((m + 1) % 4) as FindMaxMismatches)
                      }
                      className={`px-1.5 py-0.5 rounded font-mono cursor-pointer ${
                        findMaxMismatches > 0
                          ? isDark
                            ? "bg-amber-500/20 text-amber-300"
                            : "bg-amber-100 text-amber-900"
                          : isDark
                            ? "text-slate-400 hover:bg-white/[0.06]"
                            : "text-slate-600 hover:bg-slate-100"
                      }`}
                    >
                      {findMaxMismatches} mm
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Map Pane */}
      {showMap && (
        <div
          style={
            stackSplit
              ? { width: "100%", height: "50%" }
              : effectiveViewMode === "split"
                ? { width: `${clampedRatio * 100}%` }
                : { width: "100%" }
          }
          className="h-full min-w-0 relative flex flex-col overflow-hidden"
          onContextMenu={(e) => {
            if (effectiveMapMode === "linear") {
              e.preventDefault();
              setCanvasMenu({ x: e.clientX, y: e.clientY, hit: null, source: "map" });
            }
          }}
        >
          {/* Floating Map Controls (wraps cleanly on narrow panes) */}
          <div
            className={`absolute top-2.5 left-2.5 z-10 flex flex-wrap items-center gap-1 px-1.5 py-1 max-w-[calc(100%-20px)] rounded-lg border backdrop-blur-md text-[11px] ${
              isDark
                ? "bg-[#12151E]/85 border-white/[0.09] text-slate-300"
                : "bg-white/95 border-slate-200 text-slate-700 shadow-xs"
            }`}
          >
            <button
              type="button"
              onClick={() =>
                effectiveMapMode === "circular"
                  ? circularRef.current?.zoomIn()
                  : linearRef.current?.zoomIn()
              }
              aria-label="Zoom In Map"
              title="Zoom In"
              className={`p-1 rounded transition-colors cursor-pointer ${
                isDark ? "hover:bg-white/10" : "hover:bg-slate-100"
              }`}
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                effectiveMapMode === "circular"
                  ? circularRef.current?.zoomOut()
                  : linearRef.current?.zoomOut()
              }
              aria-label="Zoom Out Map"
              title="Zoom Out"
              className={`p-1 rounded transition-colors cursor-pointer ${
                isDark ? "hover:bg-white/10" : "hover:bg-slate-100"
              }`}
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() =>
                effectiveMapMode === "circular"
                  ? circularRef.current?.resetView()
                  : linearRef.current?.resetView()
              }
              aria-label="Reset Map Zoom"
              title="Reset Zoom"
              className={`p-1 rounded transition-colors cursor-pointer ${
                isDark ? "hover:bg-white/10" : "hover:bg-slate-100"
              }`}
            >
              <Maximize2 className="w-3.5 h-3.5" />
            </button>

            <span
              className={`w-px h-3.5 mx-0.5 ${
                isDark ? "bg-white/10" : "bg-slate-200"
              }`}
            />

            <button
              type="button"
              aria-pressed={uniqueCuttersOnly}
              onClick={() => setUniqueCuttersOnly((v) => !v)}
              title="Show Unique Cutters Only"
              className={`px-1.5 py-0.5 rounded flex items-center gap-1 font-medium transition-colors cursor-pointer ${
                uniqueCuttersOnly
                  ? isDark
                    ? "bg-cyan-500/20 text-cyan-300"
                    : "bg-cyan-100 text-cyan-800 border border-cyan-300"
                  : isDark
                    ? "hover:bg-white/10 text-slate-300"
                    : "hover:bg-slate-100 text-slate-600"
              }`}
            >
              <Filter className="w-3 h-3" />
              <span>1×</span>
            </button>

            {effectiveMapMode === "circular" && (
              <>
                <button
                  type="button"
                  aria-pressed={showGcRing}
                  onClick={() => setShowGcRing((v) => !v)}
                  title="Toggle GC% Sparkline Ring"
                  className={`px-1.5 py-0.5 rounded flex items-center gap-1 font-medium transition-colors cursor-pointer ${
                    showGcRing
                      ? isDark
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-emerald-100 text-emerald-800 border border-emerald-300"
                      : isDark
                        ? "hover:bg-white/10 text-slate-300"
                        : "hover:bg-slate-100 text-slate-600"
                  }`}
                >
                  <Sparkles className="w-3 h-3" />
                  <span>GC</span>
                </button>
                <button
                  type="button"
                  aria-label="Toggle Callout Labels"
                  aria-pressed={showLabels}
                  onClick={() => setShowLabels((v) => !v)}
                  title="Toggle Callout Labels"
                  className={`p-1 rounded transition-colors cursor-pointer ${
                    showLabels
                      ? isDark
                        ? "text-slate-200 hover:bg-white/10"
                        : "text-slate-800 hover:bg-slate-100"
                      : isDark
                        ? "text-slate-500 opacity-60 hover:opacity-100"
                        : "text-slate-400 hover:text-slate-700"
                  }`}
                >
                  <Eye className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  aria-label="Save Map PNG Snapshot"
                  onClick={handleExportPng}
                  title="Save Map PNG Snapshot"
                  className={`cg-press p-1 rounded cursor-pointer ${
                    isDark ? "hover:bg-white/10" : "hover:bg-slate-100"
                  }`}
                >
                  <Camera className="w-3.5 h-3.5" />
                </button>
              </>
            )}

            <span
              className={`w-px h-3.5 mx-0.5 ${
                isDark ? "bg-white/10" : "bg-slate-200"
              }`}
            />

            <button
              type="button"
              aria-pressed={publicationMode}
              onClick={togglePublicationMode}
              title="Toggle Clean Publication Mode (Print-white vector layout, ≤10 unique cutters)"
              className={`cg-press px-1.5 py-0.5 rounded flex items-center gap-1 font-medium cursor-pointer ${
                publicationMode
                  ? "bg-indigo-600 text-white shadow-xs"
                  : isDark
                    ? "hover:bg-white/10 text-slate-300"
                    : "hover:bg-slate-100 text-slate-700"
              }`}
            >
              <BookOpen className="w-3 h-3" />
              <span>Pub</span>
            </button>

            {publicationMode && (
              <>
                <button
                  type="button"
                  onClick={() => exportConstruct(construct, "svg")}
                  title="Export Publication SVG"
                  className={`cg-press px-1.5 py-0.5 rounded flex items-center gap-1 font-medium cursor-pointer ${
                    isDark
                      ? "bg-emerald-500/20 text-emerald-300 hover:bg-emerald-500/30"
                      : "bg-emerald-100 text-emerald-800 hover:bg-emerald-200 border border-emerald-300"
                  }`}
                >
                  <Download className="w-3 h-3" />
                  <span>Export SVG</span>
                </button>
                {effectiveMapMode === "circular" && (
                  <button
                    type="button"
                    onClick={handleExportPng}
                    title="Export 2× Retina PNG"
                    className={`cg-press px-1.5 py-0.5 rounded flex items-center gap-1 font-medium cursor-pointer ${
                      isDark
                        ? "bg-cyan-500/20 text-cyan-300 hover:bg-cyan-500/30"
                        : "bg-cyan-100 text-cyan-800 hover:bg-cyan-200 border border-cyan-300"
                    }`}
                  >
                    <Camera className="w-3 h-3" />
                    <span>2× PNG</span>
                  </button>
                )}
              </>
            )}

            {isScanningCutSites && (
              <span
                aria-busy="true"
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] ${
                  isDark ? "text-cyan-300" : "text-cyan-700"
                }`}
              >
                <Loader2 className="w-3 h-3 animate-spin" />
                <span>Scanning…</span>
              </span>
            )}
          </div>

          <div className="flex-1 min-h-0 w-full">
            {effectiveMapMode === "circular" ? (
              <CircularMapCanvas
                ref={circularRef}
                construct={construct}
                cutSites={cutSites}
                verification={verificationReport}
                crisprGuides={construct.crisprGuides}
                selection={selection}
                selectedFeatureId={selectedFeatureId}
                theme={theme}
                fontPreset={fontPreset}
                colorBlindSafe={colorBlindSafe}
                showZoomControls={false}
                showEnzymes
                uniqueCuttersOnly={uniqueCuttersOnly}
                showPrimers
                showCrispr={Boolean(construct.crisprGuides?.length)}
                showGcRing={showGcRing}
                showVerificationRing={
                  Boolean(verificationReport) || construct.alignments.length > 0
                }
                showLabels={showLabels}
                syncPulseAt={lastSyncPulseAt}
                publicationMode={publicationMode}
                className="w-full h-full"
                onSelectionChange={setSelection}
                onSelectionCommit={handleMapSelectionCommit}
                onFeatureClick={handleFeatureClick}
                onFeatureDoubleClick={handleFeatureDoubleClick}
                onCutSiteClick={handleCutSiteClick}
                onCutSiteDoubleClick={handleCutSiteDoubleClick}
                onPrimerClick={handlePrimerClick}
                onPrimerDoubleClick={handlePrimerDoubleClick}
                onCrisprClick={handleCrisprClick}
                onContextMenuCanvas={(e, hit) => {
                  e.preventDefault();
                  setCanvasMenu({ x: e.clientX, y: e.clientY, hit, source: "map" });
                }}
              />
            ) : (
              <LinearMapCanvas
                ref={linearRef}
                construct={construct}
                cutSites={cutSites}
                selection={selection}
                selectedFeatureId={selectedFeatureId}
                theme={theme}
                fontPreset={fontPreset}
                colorBlindSafe={colorBlindSafe}
                showEnzymes
                uniqueCuttersOnly={uniqueCuttersOnly}
                showPrimers
                publicationMode={publicationMode}
                className="w-full h-full"
                onSelectionChange={setSelection}
                onSelectionCommit={handleMapSelectionCommit}
                onFeatureClick={handleFeatureClick}
                onFeatureDoubleClick={handleFeatureDoubleClick}
                onCutSiteClick={handleCutSiteClick}
                onCutSiteDoubleClick={handleCutSiteDoubleClick}
                onPrimerClick={handlePrimerClick}
                onPrimerDoubleClick={handlePrimerDoubleClick}
              />
            )}
          </div>
        </div>
      )}

      {/* Draggable & Keyboard-Accessible Split Divider with visible center grip pill */}
      {effectiveViewMode === "split" && !stackSplit && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize map and sequence panes"
          aria-valuenow={Math.round(clampedRatio * 100)}
          aria-valuemin={25}
          aria-valuemax={75}
          tabIndex={0}
          onPointerDown={handleDividerPointerDown}
          onDoubleClick={() => setSplitRatio(0.46)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              setSplitRatio((r) => clampRatioToMinPane(r - 0.03, containerWidth));
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              setSplitRatio((r) => clampRatioToMinPane(r + 0.03, containerWidth));
            } else if (e.key === "Home") {
              e.preventDefault();
              setSplitRatio(0.46);
            }
          }}
          title="Drag or use Left/Right arrows to resize · Double-click to reset"
          className={`w-2 shrink-0 cursor-col-resize relative group transition-colors ${
            draggingSplit
              ? "bg-indigo-500/50"
              : isDark
                ? "bg-white/[0.03] hover:bg-indigo-500/35"
                : "bg-slate-200/70 hover:bg-indigo-500/30"
          }`}
        >
          <div
            className={`absolute inset-y-0 left-1/2 -translate-x-1/2 w-px ${
              isDark ? "bg-white/[0.08]" : "bg-slate-300"
            }`}
          />
          <div
            aria-hidden="true"
            className={`absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-1.5 h-9 rounded-full flex flex-col items-center justify-center gap-0.5 transition-colors ${
              draggingSplit
                ? "bg-indigo-500"
                : isDark
                  ? "bg-white/20 group-hover:bg-indigo-400"
                  : "bg-slate-400/80 group-hover:bg-indigo-500"
            }`}
          />
        </div>
      )}

      {/* Sequence Pane */}
      {showSeq && (
        <div
          style={
            stackSplit
              ? { width: "100%", height: "50%" }
              : effectiveViewMode === "split"
                ? { width: `${(1 - clampedRatio) * 100}%` }
                : { width: "100%" }
          }
          className={`h-full min-w-0 flex flex-col overflow-hidden${
            stackSplit ? ` border-t ${isDark ? "border-white/[0.08]" : "border-slate-300"}` : ""
          }`}
          onContextMenu={(e) => {
            e.preventDefault();
            setCanvasMenu({ x: e.clientX, y: e.clientY, hit: null, source: "sequence" });
          }}
        >
          {/* Compact Sequence Track Toggle Bar — scrollable tracks + always-reachable pinned Find (M10) */}
          <div
            className={`h-8 shrink-0 px-2.5 flex items-center justify-between gap-2 border-b text-[11px] ${
              isDark
                ? "bg-[#10131C]/80 border-white/[0.07] text-slate-400"
                : "bg-slate-50/90 border-slate-200 text-slate-600"
            }`}
          >
            <div className="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto no-scrollbar">
              <button
                type="button"
                aria-pressed={sequenceTracks.translation !== "none"}
                onClick={cycleTranslationMode}
                title="Cycle Amino Acid Translation Track"
                className={`px-2 py-0.5 rounded font-medium shrink-0 transition-colors cursor-pointer ${
                  sequenceTracks.translation !== "none"
                    ? isDark
                      ? "bg-indigo-500/20 text-indigo-300"
                      : "bg-indigo-100 text-indigo-800 border border-indigo-300"
                    : isDark
                      ? "hover:bg-white/[0.06] text-slate-400"
                      : "hover:bg-slate-200/70 text-slate-600"
                }`}
              >
                {currentTranslationLabel}
              </button>

              {sequenceTracks.translation !== "none" && (
                <button
                  type="button"
                  onClick={() =>
                    updateSequenceTracks({
                      aminoAcidFormat:
                        sequenceTracks.aminoAcidFormat === "1-letter"
                          ? "3-letter"
                          : "1-letter",
                    })
                  }
                  title="Toggle 1-letter / 3-letter Amino Acid Codes"
                  className={`px-1.5 py-0.5 rounded font-mono text-[11px] shrink-0 transition-colors cursor-pointer ${
                    isDark
                      ? "bg-white/[0.06] text-slate-200 hover:bg-white/10"
                      : "bg-slate-200/80 text-slate-800 hover:bg-slate-300/70"
                  }`}
                >
                  {sequenceTracks.aminoAcidFormat === "1-letter"
                    ? "AA: 1-let"
                    : "AA: 3-let"}
                </button>
              )}

              {(
                [
                  ["complement", "Comp"],
                  ["features", "Features"],
                  ["enzymes", "Cut Sites"],
                  ["primers", "Primers"],
                  ["alignments", "Reads"],
                ] as const
              ).map(([key, label]) => {
                const active = sequenceTracks[key];
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => updateSequenceTracks({ [key]: !active })}
                    className={`px-1.5 py-0.5 rounded font-medium shrink-0 transition-colors cursor-pointer ${
                      active
                        ? isDark
                          ? "bg-white/[0.09] text-slate-100"
                          : "bg-white text-slate-900 shadow-2xs border border-slate-300"
                        : isDark
                          ? "text-slate-400 hover:text-slate-200"
                          : "text-slate-600 hover:text-slate-900"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {construct.moleculeType !== "protein" && (
                <button
                  type="button"
                  data-testid="direct-edit-toggle"
                  aria-label="Toggle Direct Sequence Editing"
                  aria-pressed={directEditMode}
                  onClick={() => setDirectEditMode(!directEditMode)}
                  title="Toggle Direct Sequence Editing (Cmd+E / Ctrl+E)"
                  className={`px-1.5 py-0.5 rounded font-medium flex items-center gap-1 transition-colors cursor-pointer ${
                    directEditMode
                      ? isDark
                        ? "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                        : "bg-amber-100 text-amber-900 border border-amber-300"
                      : isDark
                        ? "text-slate-300 hover:bg-white/[0.06] hover:text-slate-100"
                        : "text-slate-700 hover:bg-slate-200/70 hover:text-slate-900"
                  }`}
                >
                  {directEditMode ? (
                    <Unlock className="w-3 h-3" />
                  ) : (
                    <Lock className="w-3 h-3" />
                  )}
                  <span>{directEditMode ? "Editing" : "Locked"}</span>
                </button>
              )}

              <button
                type="button"
                aria-label="Find in construct"
                aria-pressed={findBarOpen}
                onClick={() => setFindBarOpen(!findBarOpen)}
                title="Find in Construct (Cmd+F / Ctrl+F)"
                className={`px-1.5 py-0.5 rounded font-medium flex items-center gap-1 transition-colors cursor-pointer ${
                  findBarOpen
                    ? isDark
                      ? "bg-cyan-500/20 text-cyan-300"
                      : "bg-cyan-100 text-cyan-800 border border-cyan-300"
                    : isDark
                      ? "text-slate-300 hover:bg-white/[0.06] hover:text-slate-100"
                      : "text-slate-700 hover:bg-slate-200/70 hover:text-slate-900"
                }`}
              >
                <Search className="w-3 h-3" />
                <span>Find</span>
              </button>

              <span
                className={`cg-mono-num text-[11px] shrink-0 hidden xl:inline ${
                  isDark ? "text-slate-400" : "text-slate-600"
                }`}
              >
                {construct.sequence.length.toLocaleString()} bp
              </span>
            </div>
          </div>

          <div className="flex-1 min-h-0 w-full">
            <SequenceCanvas
              ref={sequenceRef}
              construct={construct}
              cutSites={cutSites}
              alignments={construct.alignments}
              selection={selection}
              selectedFeatureId={selectedFeatureId}
              searchHighlights={
                findBarOpen && findMatches.length > 0 ? findMatches : undefined
              }
              activeSearchIndex={findIdx}
              directEditMode={directEditMode && construct.moleculeType !== "protein"}
              cursorBp={cursorBp}
              theme={theme}
              fontPreset={fontPreset}
              colorBlindSafe={colorBlindSafe}
              tracks={effectiveSequenceTracks}
              primerHybridization={primerHybridization}
              className="w-full h-full"
              onSelectionChange={setSelection}
              onCursorChange={setCursorBp}
              onDirectEditKey={handleDirectEditKey}
              onFeatureClick={handleFeatureClick}
              onFeatureDoubleClick={handleFeatureDoubleClick}
              onCutSiteClick={handleCutSiteClick}
              onCutSiteDoubleClick={handleCutSiteDoubleClick}
              onPrimerClick={handlePrimerClick}
              onPrimerDoubleClick={handlePrimerDoubleClick}
              onHoverPositionChange={setHoverBp}
              onContextMenuCanvas={(e, hit) => {
                e.preventDefault();
                setCanvasMenu({
                  x: e.clientX,
                  y: e.clientY,
                  hit: null,
                  bp: hit?.bp,
                  source: "sequence",
                });
              }}
            />
          </div>
        </div>
      )}

      {/* Right-Click Canvas Context Menu */}
      <ContextMenu
        isOpen={Boolean(canvasMenu)}
        x={canvasMenu?.x ?? 0}
        y={canvasMenu?.y ?? 0}
        items={canvasMenuItems}
        isDark={isDark}
        ariaLabel="Workbench canvas actions"
        onClose={() => setCanvasMenu(null)}
      />
    </div>
  );
};
