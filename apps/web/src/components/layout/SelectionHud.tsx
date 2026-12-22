import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  BookmarkPlus,
  Check,
  CheckCircle2,
  Copy,
  Crosshair,
  FlaskConical,
  Lock,
  MoreHorizontal,
  Pencil,
  Plus,
  Radio,
  RotateCw,
  Scissors,
  Sparkles,
  Terminal,
  Unlock,
  X,
} from "lucide-react";
import {
  type Construct,
  type FeatureType,
  calculateTm,
  checkEditCdsImpact,
  cleanPastedDna,
  gcContent,
  reverseComplement,
  sliceCircular,
  translateDna,
} from "@pstash/bio-core";
import { useWorkbenchStore } from "../../store/workbench-store";
import {
  getSequenceClipboardSnapshot,
  matchesClipboardSequence,
} from "../../lib/sequence-clipboard";
import { formatShortcut, isOsiMobileHost } from "../common";

export interface SelectionHudProps {
  construct: Construct | null;
}

const FEATURE_COLOR_BY_TYPE: Partial<Record<FeatureType, string>> = {
  CDS: "#6366F1",
  promoter: "#F59E0B",
  terminator: "#F43F5E",
  tag: "#14B8A6",
  reporter: "#06B6D4",
  resistance: "#10B981",
  rep_origin: "#A855F7",
  misc_feature: "#64748B",
};

const POLYMERASE_LABEL: Record<string, string> = {
  q5: "Q5",
  phusion: "Phusion",
  taq: "Taq",
  basic: "Basic",
};

export const SelectionHud: React.FC<SelectionHudProps> = ({ construct }) => {
  const selection = useWorkbenchStore((s) => s.selection);
  const hoverBp = useWorkbenchStore((s) => s.hoverBp);
  const theme = useWorkbenchStore((s) => s.theme);
  const defaultPolymerase = useWorkbenchStore((s) => s.defaultPolymerase);
  const viewMode = useWorkbenchStore((s) => s.viewMode);
  const directEditMode = useWorkbenchStore((s) => s.directEditMode);
  const cursorBp = useWorkbenchStore((s) => s.cursorBp);
  const wsBridgeStatus = useWorkbenchStore((s) => s.wsBridgeStatus);
  const terminalOpen = useWorkbenchStore((s) => s.terminalOpen);

  const setSelection = useWorkbenchStore((s) => s.setSelection);
  const setDirectEditMode = useWorkbenchStore((s) => s.setDirectEditMode);
  const setViewMode = useWorkbenchStore((s) => s.setViewMode);
  const requestScrollToBp = useWorkbenchStore((s) => s.requestScrollToBp);
  const updateConstruct = useWorkbenchStore((s) => s.updateConstruct);
  const addPrimerToActive = useWorkbenchStore((s) => s.addPrimerToActive);
  const setRightInspectorTab = useWorkbenchStore((s) => s.setRightInspectorTab);
  const openWizard = useWorkbenchStore((s) => s.openWizard);
  const setTerminalOpen = useWorkbenchStore((s) => s.setTerminalOpen);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const setInlineAiOpen = useWorkbenchStore((s) => s.setInlineAiOpen);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const copyActiveSelection = useWorkbenchStore((s) => s.copyActiveSelection);
  const addToast = useWorkbenchStore((s) => s.addToast);
  const rotateActiveOrigin = useWorkbenchStore((s) => s.rotateActiveOrigin);
  const editActiveSequence = useWorkbenchStore((s) => s.editActiveSequence);

  const [addingFeature, setAddingFeature] = useState(false);
  const [featureTargetKey, setFeatureTargetKey] = useState<string | null>(null);
  const [featureName, setFeatureName] = useState("");
  const [featureType, setFeatureType] = useState<FeatureType>("misc_feature");
  const [featureStrand, setFeatureStrand] = useState<1 | -1>(1);

  // Inline Base Edit popover state (strictly bound to construct + selection snapshot — H2)
  const [editingBases, setEditingBases] = useState(false);
  const [editTargetKey, setEditTargetKey] = useState<string | null>(null);
  const [editMode, setEditMode] = useState<"replace" | "insert" | "delete">("replace");
  const [editSeqInput, setEditSeqInput] = useState("");

  // More overflow menu
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  const selectionTargetKey =
    construct && selection
      ? `${construct.id}:${construct.sequence.length}:${selection.start}:${selection.end}:${selection.wrapsOrigin ? 1 : 0}`
      : null;

  // Invalidate any open base-edit or feature draft whenever construct, sequence length,
  // or selection coordinates change so a draft can never apply to an unintended target (H2).
  useEffect(() => {
    if (editingBases && editTargetKey !== selectionTargetKey) {
      setEditingBases(false);
      setEditTargetKey(null);
      setEditSeqInput("");
    }
    if (addingFeature && featureTargetKey !== selectionTargetKey) {
      setAddingFeature(false);
      setFeatureTargetKey(null);
      setFeatureName("");
    }
  }, [
    selectionTargetKey,
    editingBases,
    editTargetKey,
    addingFeature,
    featureTargetKey,
  ]);

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMoreOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  const isDark = theme === "dark";

  const deferredSelection = useDeferredValue(selection);

  const metrics = useMemo(() => {
    if (!construct || !selection) return null;
    const seqLen = construct.sequence.length;
    if (seqLen === 0) return null;

    const isCircular = construct.topology === "circular";
    const isProtein = construct.moleculeType === "protein";
    const isRna = construct.moleculeType === "RNA";
    const unit = isProtein ? "aa" : isRna ? "nt" : "bp";

    const wraps =
      selection.wrapsOrigin ?? (isCircular && selection.start > selection.end);
    const selectedSeq = wraps
      ? sliceCircular(construct.sequence, selection.start, selection.end)
      : selection.start <= selection.end
        ? construct.sequence.slice(selection.start, selection.end)
        : "";

    if (!selectedSeq) return null;

    const bpLen = selectedSeq.length;
    const gc = isProtein ? 0 : gcContent(selectedSeq);
    const tmResult =
      !isProtein && bpLen <= 200
        ? calculateTm(selectedSeq, { polymerase: defaultPolymerase })
        : null;
    const aaCount = isProtein ? 0 : Math.floor(bpLen / 3);

    return {
      selectedSeq,
      bpLen,
      unit,
      isProtein,
      isRna,
      displayStart: selection.start + 1,
      displayEnd: selection.end === 0 ? seqLen : selection.end,
      gc,
      tm: tmResult ? tmResult.tm : null,
      aaCount,
    };
  }, [construct, selection, defaultPolymerase]);

  // Defer tooltip translation so live selection drags never stall translating large slices (M4)
  const deferredAaPreview = useMemo(() => {
    if (!construct || !deferredSelection || construct.moleculeType === "protein") return "";
    const seqLen = construct.sequence.length;
    if (seqLen === 0) return "";
    const wraps =
      deferredSelection.wrapsOrigin ??
      (construct.topology === "circular" && deferredSelection.start > deferredSelection.end);
    const raw = wraps
      ? sliceCircular(construct.sequence, deferredSelection.start, deferredSelection.end)
      : deferredSelection.start <= deferredSelection.end
        ? construct.sequence.slice(deferredSelection.start, deferredSelection.end)
        : "";
    if (raw.length < 3) return "";
    const capped = raw.slice(0, 240);
    const aa = translateDna(capped, { frame: 0 });
    return raw.length > 240 ? `${aa}…` : aa;
  }, [construct, deferredSelection]);

  const overallGc = useMemo(() => {
    if (!construct || construct.sequence.length === 0 || construct.moleculeType === "protein") {
      return 0;
    }
    return gcContent(construct.sequence);
  }, [construct]);

  const cleanedEdit = useMemo(() => {
    if (construct?.moleculeType === "RNA") {
      const cleaned = cleanPastedDna(editSeqInput, true);
      return {
        ...cleaned,
        sequence: cleaned.sequence.replace(/T/g, "U"),
        convertedRnaU: false,
      };
    }
    return cleanPastedDna(editSeqInput, true);
  }, [editSeqInput, construct?.moleculeType]);

  const editImpact = useMemo(() => {
    if (!editingBases || !construct || !selection || construct.moleculeType === "protein") {
      return null;
    }
    const isCircular = construct.topology === "circular";
    const wraps =
      selection.wrapsOrigin ?? (isCircular && selection.start > selection.end);
    if (wraps && !isCircular) return null;
    const start = selection.start;
    const end = editMode === "insert" ? selection.start : selection.end;
    const rep = editMode === "delete" ? "" : cleanedEdit.sequence;
    try {
      return checkEditCdsImpact(construct, start, end, rep);
    } catch {
      return null;
    }
  }, [editingBases, construct, selection, editMode, cleanedEdit.sequence]);

  const matchedClipboardFeatures = useMemo(() => {
    if (!editingBases || editMode === "delete" || !construct) return [];
    const snap = getSequenceClipboardSnapshot();
    if (!snap || snap.features.length === 0) return [];
    return matchesClipboardSequence(snap, editSeqInput, construct.moleculeType)
      ? snap.features
      : [];
  }, [editingBases, editMode, editSeqInput, construct]);

  const openEditBases = () => {
    if (!metrics || !selectionTargetKey || metrics.isProtein) return;
    setAddingFeature(false);
    setFeatureTargetKey(null);
    setMoreOpen(false);
    setEditMode("replace");
    setEditSeqInput(metrics.bpLen <= 120 ? metrics.selectedSeq : "");
    setEditingBases((v) => {
      const next = !v;
      setEditTargetKey(next ? selectionTargetKey : null);
      return next;
    });
  };

  const handleConfirmBaseEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!construct || !selection || !selectionTargetKey || editTargetKey !== selectionTargetKey) {
      setEditingBases(false);
      setEditTargetKey(null);
      return;
    }
    if (construct.moleculeType === "protein") {
      addToast({
        kind: "warning",
        title: "Protein sequences cannot be edited directly here",
      });
      return;
    }
    const isCircular = construct.topology === "circular";
    const wraps =
      selection.wrapsOrigin ?? (isCircular && selection.start > selection.end);
    if (wraps && !isCircular) {
      addToast({
        kind: "warning",
        title: "Invalid linear selection",
        description: "Origin-wrapping edits require a circular construct.",
      });
      return;
    }
    if (editMode !== "delete" && cleanedEdit.sequence.length === 0) return;
    try {
      editActiveSequence(editMode, selection.start, selection.end, editSeqInput, {
        ...(matchedClipboardFeatures.length > 0
          ? { carriedFeatures: matchedClipboardFeatures }
          : {}),
      });
      setEditingBases(false);
      setEditTargetKey(null);
      setEditSeqInput("");
    } catch (err) {
      addToast({
        kind: "error",
        title: "Sequence edit failed",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleQuickAddPrimer = () => {
    if (!construct || !selection || !metrics) return;
    if (metrics.bpLen > 120) {
      addToast({
        kind: "warning",
        title: "Selection is longer than 120 bp",
        description: "Select 15–60 bp for a direct primer, or click Design Primers.",
      });
      return;
    }
    const name = `${construct.name}_P${construct.primers.length + 1}`;
    addPrimerToActive({
      id: `primer-${Date.now()}`,
      name,
      sequence: metrics.selectedSeq,
      start: selection.start,
      end: selection.end,
      strand: 1,
      tm: metrics.tm ? Number(metrics.tm.toFixed(1)) : undefined,
      gcPercent: Number(metrics.gc.toFixed(1)),
      color: "#14B8A6",
    });
    addToast({
      kind: "success",
      title: `Added primer ${name}`,
      description: `${metrics.bpLen} nt · ${POLYMERASE_LABEL[defaultPolymerase]} Tm ${metrics.tm?.toFixed(1) ?? "—"}°C`,
    });
  };

  const handleConfirmAddFeature = (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !construct ||
      !selection ||
      !featureName.trim() ||
      !selectionTargetKey ||
      featureTargetKey !== selectionTargetKey
    ) {
      setAddingFeature(false);
      setFeatureTargetKey(null);
      return;
    }
    const wraps =
      selection.wrapsOrigin ??
      (construct.topology === "circular" && selection.start > selection.end);
    const segments =
      wraps && construct.topology === "circular"
        ? [
            { start: selection.start, end: construct.sequence.length },
            { start: 0, end: selection.end },
          ]
        : [{ start: selection.start, end: selection.end }];

    const newFeat = {
      id: `feat-${Date.now()}`,
      name: featureName.trim(),
      type: featureType,
      segments,
      strand: featureStrand,
      color: FEATURE_COLOR_BY_TYPE[featureType] ?? "#6366F1",
    };

    updateConstruct(
      { ...construct, features: [...construct.features, newFeat] },
      `Add feature ${newFeat.name}`,
    );
    setFeatureName("");
    setFeatureStrand(1);
    setAddingFeature(false);
    setFeatureTargetKey(null);
    addToast({
      kind: "success",
      title: `Annotated ${newFeat.name} (${featureStrand === 1 ? "+1" : "−1"})`,
      description: `${metrics?.displayStart.toLocaleString()}..${metrics?.displayEnd.toLocaleString()}`,
    });
  };

  // Active Selection HUD
  if (construct && selection && metrics) {
    const wraps = selection.wrapsOrigin ?? selection.start > selection.end;
    const hasDanger = editImpact?.severity === "danger";
    const hasWarning = editImpact?.severity === "warning";

    return (
      <footer
        className={`relative min-h-9 h-auto py-1 shrink-0 px-3 border-t flex flex-wrap items-center justify-between gap-1.5 text-xs backdrop-blur-md cg-hud-rise transition-colors ${
          isDark
            ? "bg-[#11141D]/95 border-white/[0.09] text-slate-100"
            : "bg-[#F8FAFC]/95 border-slate-200/90 text-slate-900"
        }`}
      >
        {/* Inline Base Edit + Live CDS Frameshift Warning Popover */}
        {editingBases && (
          <form
            role="dialog"
            aria-label="Edit Sequence Bases"
            onSubmit={handleConfirmBaseEdit}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setEditingBases(false);
                setEditTargetKey(null);
              }
            }}
            className={`absolute bottom-full mb-1.5 right-3 z-30 w-[348px] max-w-[92vw] space-y-2 p-3 rounded-xl border shadow-2xl cg-modal-in ${
              isDark
                ? "bg-[#1A1E2B] border-white/15 text-slate-100"
                : "bg-white border-slate-300 text-slate-900"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Pencil className={`w-3.5 h-3.5 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />
                <span className="text-xs font-semibold">Edit Sequence Bases</span>
                <span className={`font-mono text-[11px] ${isDark ? "text-slate-400" : "text-slate-600"}`}>
                  {metrics.displayStart}..{metrics.displayEnd}
                </span>
              </div>
              <button
                type="button"
                aria-label="Close base editor"
                onClick={() => setEditingBases(false)}
                className={`p-0.5 rounded cursor-pointer ${
                  isDark ? "text-slate-400 hover:text-slate-100" : "text-slate-500 hover:text-slate-900"
                }`}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Mode Pills */}
            <div className="grid grid-cols-3 gap-1 text-[11px]">
              {(
                [
                  ["replace", "Replace"],
                  ["insert", "Insert Before"],
                  ["delete", "Delete"],
                ] as const
              ).map(([m, label]) => (
                <button
                  key={m}
                  type="button"
                  aria-pressed={editMode === m}
                  onClick={() => setEditMode(m)}
                  className={`py-1 rounded-md font-medium transition-colors cursor-pointer ${
                    editMode === m
                      ? m === "delete"
                        ? isDark
                          ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                          : "bg-rose-100 text-rose-800 border border-rose-300"
                        : "bg-indigo-600 text-white"
                      : isDark
                        ? "bg-white/[0.06] text-slate-300 hover:bg-white/10"
                        : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {editMode !== "delete" && (
              <div className="space-y-1">
                <div className={`flex items-center justify-between text-[11px] ${isDark ? "text-slate-400" : "text-slate-600"}`}>
                  <span>{metrics.isRna ? "RNA Sequence (auto-cleaned)" : "DNA Sequence (auto-cleaned)"}</span>
                  <span className={`font-mono tabular-nums ${isDark ? "text-cyan-400" : "text-cyan-700"}`}>
                    {cleanedEdit.sequence.length} {metrics.unit}
                  </span>
                </div>
                <textarea
                  rows={2}
                  autoFocus
                  value={editSeqInput}
                  onChange={(e) => setEditSeqInput(e.target.value)}
                  placeholder="Paste or type ACGT bases..."
                  aria-label="Replacement DNA sequence"
                  spellCheck={false}
                  className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${
                    isDark
                      ? "bg-[#0B0D12] border-white/10 text-slate-100 focus:border-cyan-400"
                      : "bg-slate-50 border-slate-300 text-slate-900 focus:border-indigo-500"
                  }`}
                />
                {cleanedEdit.strippedCount > 0 && (
                  <div className={`text-[11px] ${isDark ? "text-cyan-300" : "text-cyan-700"}`}>
                    Cleaned {cleanedEdit.strippedCount} non-DNA char(s)
                    {cleanedEdit.hadFastaHeader ? " (FASTA header stripped)" : ""}
                    {cleanedEdit.convertedRnaU ? " · U→T" : ""}
                  </div>
                )}
                {matchedClipboardFeatures.length > 0 && (
                  <div className={`text-[11px] ${isDark ? "text-emerald-300" : "text-emerald-700"}`}>
                    +{matchedClipboardFeatures.length} copied feature
                    {matchedClipboardFeatures.length === 1 ? "" : "s"} will be preserved
                  </div>
                )}
              </div>
            )}

            {/* Live CDS Frame-Safety Banner */}
            {wraps && construct.topology !== "circular" ? (
              <div
                className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
                  isDark
                    ? "border-amber-500/35 bg-amber-500/10 text-amber-300"
                    : "border-amber-300 bg-amber-50 text-amber-900"
                }`}
              >
                Origin-wrapping range selected on a linear construct.
              </div>
            ) : null}
            {wraps && construct.topology === "circular" && (
              <div
                className={`rounded-lg border px-2.5 py-1.5 text-[11px] ${
                  isDark
                    ? "border-cyan-500/35 bg-cyan-500/10 text-cyan-200"
                    : "border-cyan-300 bg-cyan-50 text-cyan-900"
                }`}
              >
                Origin-wrapping circular edit ({metrics.displayStart} → {metrics.displayEnd}, {metrics.bpLen} {metrics.unit}).
              </div>
            )}
            {editImpact ? (
              <div
                className={`rounded-lg border px-2.5 py-2 text-[11px] space-y-1 ${
                  hasDanger
                    ? isDark
                      ? "border-rose-500/45 bg-rose-500/15 text-rose-200"
                      : "border-rose-300 bg-rose-50 text-rose-900"
                    : hasWarning
                      ? isDark
                        ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                        : "border-amber-300 bg-amber-50 text-amber-900"
                      : isDark
                        ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-300"
                        : "border-emerald-300 bg-emerald-50 text-emerald-900"
                }`}
              >
                {editImpact.affectedFeatures.length === 0 ? (
                  <div className="flex items-center gap-1.5 font-medium">
                    <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                    <span>Frame-safe edit (0 CDS disrupted)</span>
                  </div>
                ) : (
                  editImpact.affectedFeatures.map((af) => (
                    <div key={af.featureId} className="flex items-start gap-1.5">
                      {af.frameshift || af.introducesPrematureStop ? (
                        <AlertTriangle className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${isDark ? "text-rose-400" : "text-rose-700"}`} />
                      ) : af.impact === "in_frame_indel" || af.impact === "missense" ? (
                        <AlertTriangle className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${isDark ? "text-amber-400" : "text-amber-700"}`} />
                      ) : (
                        <CheckCircle2 className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${isDark ? "text-emerald-400" : "text-emerald-700"}`} />
                      )}
                      <div className="leading-snug">
                        <span className="font-bold uppercase tracking-wide mr-1">
                          {af.frameshift
                            ? "FRAMESHIFT"
                            : af.introducesPrematureStop
                              ? "PREMATURE STOP"
                              : af.impact === "in_frame_indel"
                                ? "IN-FRAME INDEL"
                                : af.impact === "missense"
                                  ? "MISSENSE"
                                  : "FRAME-SAFE"}
                        </span>
                        <span>in {af.featureName}: {af.summary}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            ) : null}

            <div className="flex items-center justify-end gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={() => setEditingBases(false)}
                className={`h-7 px-2.5 rounded-md text-[11px] font-medium cursor-pointer ${
                  isDark
                    ? "bg-white/[0.06] text-slate-300 hover:bg-white/10"
                    : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                }`}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  (wraps && construct.topology !== "circular") ||
                  (editMode !== "delete" && cleanedEdit.sequence.length === 0)
                }
                className={`cg-press h-7 px-3 rounded-md text-[11px] font-semibold text-white cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  hasDanger
                    ? "bg-rose-600 hover:bg-rose-500"
                    : "bg-indigo-600 hover:bg-indigo-500"
                }`}
              >
                {hasDanger
                  ? "Apply Anyway"
                  : editMode === "delete"
                    ? `Delete ${metrics.bpLen} ${metrics.unit}`
                    : "Apply Edit"}
              </button>
            </div>
          </form>
        )}

        {/* Inline Quick-Add Feature Popover (with +1/-1 strand toggle & Escape close) */}
        {addingFeature && (
          <form
            role="dialog"
            aria-label="Add Feature Annotation"
            onSubmit={handleConfirmAddFeature}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setAddingFeature(false);
              }
            }}
            className={`absolute bottom-full mb-1.5 left-3 z-30 flex flex-wrap items-center gap-1.5 p-2 rounded-xl border shadow-xl cg-modal-in max-w-[92vw] ${
              isDark
                ? "bg-[#1A1E2B] border-white/15 text-slate-100"
                : "bg-white border-slate-300 text-slate-900"
            }`}
          >
            <input
              type="text"
              autoFocus
              value={featureName}
              onChange={(e) => setFeatureName(e.target.value)}
              placeholder="Feature name (e.g. Linker)"
              aria-label="Feature name"
              className={`h-7 px-2 rounded-md border text-xs w-40 ${
                isDark
                  ? "bg-[#0B0D12] border-white/10 text-slate-100 focus:border-indigo-400"
                  : "bg-slate-50 border-slate-300 text-slate-900 focus:border-indigo-500"
              }`}
            />
            <select
              value={featureType}
              aria-label="Feature type"
              onChange={(e) => setFeatureType(e.target.value as FeatureType)}
              className={`h-7 px-1.5 rounded-md border text-xs ${
                isDark
                  ? "bg-[#0B0D12] border-white/10 text-slate-200"
                  : "bg-slate-50 border-slate-300 text-slate-800"
              }`}
            >
              <option value="misc_feature">misc_feature</option>
              <option value="CDS">CDS</option>
              <option value="promoter">promoter</option>
              <option value="terminator">terminator</option>
              <option value="tag">tag</option>
              <option value="reporter">reporter</option>
              <option value="resistance">resistance</option>
              <option value="rep_origin">rep_origin</option>
            </select>
            <div
              role="group"
              aria-label="Feature strand"
              className={`inline-flex rounded-md border overflow-hidden text-[11px] font-mono ${
                isDark ? "border-white/15" : "border-slate-300"
              }`}
            >
              <button
                type="button"
                aria-pressed={featureStrand === 1}
                onClick={() => setFeatureStrand(1)}
                title="Forward strand (+1)"
                className={`h-7 px-2 font-semibold cursor-pointer ${
                  featureStrand === 1
                    ? "bg-indigo-600 text-white"
                    : isDark
                      ? "bg-[#0B0D12] text-slate-300"
                      : "bg-slate-50 text-slate-700"
                }`}
              >
                +1
              </button>
              <button
                type="button"
                aria-pressed={featureStrand === -1}
                onClick={() => setFeatureStrand(-1)}
                title="Reverse strand (-1)"
                className={`h-7 px-2 font-semibold cursor-pointer ${
                  featureStrand === -1
                    ? "bg-indigo-600 text-white"
                    : isDark
                      ? "bg-[#0B0D12] text-slate-300"
                      : "bg-slate-50 text-slate-700"
                }`}
              >
                −1
              </button>
            </div>
            <button
              type="submit"
              disabled={!featureName.trim()}
              className="h-7 px-2.5 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-medium flex items-center gap-1 cursor-pointer"
            >
              <Check className="w-3 h-3" />
              Add
            </button>
            <button
              type="button"
              aria-label="Cancel add feature"
              onClick={() => setAddingFeature(false)}
              className={`p-1 rounded cursor-pointer ${
                isDark ? "text-slate-400 hover:text-slate-100" : "text-slate-500 hover:text-slate-900"
              }`}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </form>
        )}

        {/* Left: ApE-Style Real-Time Selection Telemetry */}
        <div className="flex items-center gap-1.5 flex-wrap cg-mono-num">
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-semibold shrink-0 ${
              isDark
                ? "bg-indigo-500/20 text-indigo-300"
                : "bg-indigo-600/15 text-indigo-800"
            }`}
          >
            {metrics.bpLen.toLocaleString()} {metrics.unit}
          </span>
          <button
            type="button"
            onClick={() => {
              requestScrollToBp(selection.start);
              if (viewMode === "map" || viewMode === "notebook") {
                setViewMode("sequence");
              }
            }}
            aria-label="Scroll to selection in Sequence view"
            title={
              viewMode === "map"
                ? "Show selection in Sequence view"
                : "Scroll Sequence view to selection"
            }
            className={`hover:underline cursor-pointer ${isDark ? "text-slate-300" : "text-slate-700"}`}
          >
            ({metrics.displayStart.toLocaleString()}..
            {metrics.displayEnd.toLocaleString()})
          </button>
          {!metrics.isProtein && (
            <>
              <span className={isDark ? "text-slate-500" : "text-slate-400"}>·</span>
              <span className="shrink-0">
                <span className={isDark ? "text-slate-400" : "text-slate-600"}>GC </span>
                <span
                  className={`font-semibold ${
                    isDark ? "text-cyan-400" : "text-cyan-700"
                  }`}
                >
                  {metrics.gc.toFixed(1)}%
                </span>
              </span>
            </>
          )}
          {!metrics.isProtein && metrics.tm !== null && (
            <>
              <span className={isDark ? "text-slate-500" : "text-slate-400"}>·</span>
              <span className="shrink-0">
                <span className={isDark ? "text-slate-400" : "text-slate-600"}>
                  {POLYMERASE_LABEL[defaultPolymerase]} Tm{" "}
                </span>
                <span
                  className={`font-semibold ${
                    isDark ? "text-emerald-400" : "text-emerald-700"
                  }`}
                >
                  {metrics.tm.toFixed(1)}°C
                </span>
              </span>
            </>
          )}
          {!metrics.isProtein && metrics.aaCount > 0 && (
            <>
              <span className={`hidden md:inline ${isDark ? "text-slate-500" : "text-slate-400"}`}>·</span>
              <span
                title={deferredAaPreview}
                className={`shrink-0 hidden md:inline ${
                  isDark ? "text-slate-300" : "text-slate-700"
                }`}
              >
                {metrics.aaCount} aa{" "}
                <span className={`hidden 2xl:inline ${isDark ? "text-slate-400" : "text-slate-600"}`}>(Frame +1)</span>
              </span>
            </>
          )}
        </div>

        {/* Right: 1-Click Action Chips + Always-Reachable More Overflow Menu */}
        <div className="flex items-center gap-1 flex-wrap">
          <button
            type="button"
            onClick={() => void copyActiveSelection({ revComp: false })}
            title={`Copy Selection (${formatShortcut("C", { mod: true })})`}
            className={`min-h-6 py-0.5 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 transition-colors cursor-pointer ${
              isDark
                ? "bg-white/[0.07] hover:bg-white/[0.13] text-slate-200"
                : "bg-white hover:bg-slate-100 text-slate-800 border border-slate-300"
            }`}
          >
            <Copy className="w-3 h-3" />
            Copy
          </button>

          {!metrics.isProtein && (
            <button
              type="button"
              onClick={() => void copyActiveSelection({ revComp: true })}
              title={`Copy Reverse Complement (${formatShortcut("C", { alt: true, shift: true })})`}
              className={`min-h-6 py-0.5 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 transition-colors cursor-pointer ${
                isDark
                  ? "bg-white/[0.07] hover:bg-white/[0.13] text-slate-200"
                  : "bg-white hover:bg-slate-100 text-slate-800 border border-slate-300"
              }`}
            >
              <ArrowLeftRight className="w-3 h-3" />
              RevComp
            </button>
          )}

          {!metrics.isProtein && (
            <button
              type="button"
              onClick={openEditBases}
              aria-pressed={editingBases}
              title="Edit selected bases with live CDS frameshift & stop-codon check"
              className={`cg-press min-h-6 py-0.5 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 cursor-pointer transition-colors ${
                editingBases
                  ? "bg-indigo-600 text-white"
                  : isDark
                    ? "bg-white/[0.07] hover:bg-white/[0.13] text-slate-200 border border-white/[0.08]"
                    : "bg-white hover:bg-slate-100 text-slate-800 border border-slate-300"
              }`}
            >
              <Pencil className={`w-3 h-3 ${editingBases ? "text-white" : isDark ? "text-cyan-400" : "text-cyan-700"}`} />
              Edit
            </button>
          )}

          {construct.topology === "circular" && (
            <button
              type="button"
              onClick={() => rotateActiveOrigin(selection.start)}
              aria-label="Set Origin"
              title={`Set plasmid origin (bp 1) to bp ${metrics.displayStart}`}
              className={`cg-press min-h-6 py-0.5 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 cursor-pointer transition-colors ${
                isDark
                  ? "bg-white/[0.07] hover:bg-white/[0.13] text-slate-200 border border-white/[0.08]"
                  : "bg-white hover:bg-slate-100 text-slate-800 border border-slate-300"
              }`}
            >
              <RotateCw className={`w-3 h-3 ${isDark ? "text-slate-300" : "text-slate-600"}`} />
              Origin
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              setEditingBases(false);
              setEditTargetKey(null);
              setMoreOpen(false);
              setAddingFeature((v) => {
                const next = !v;
                setFeatureTargetKey(next ? selectionTargetKey : null);
                return next;
              });
            }}
            aria-pressed={addingFeature}
            className={`cg-press min-h-6 py-0.5 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 cursor-pointer transition-colors ${
              addingFeature
                ? "bg-indigo-600 text-white"
                : isDark
                  ? "bg-white/[0.07] hover:bg-white/[0.13] text-slate-200 border border-white/[0.08]"
                  : "bg-white hover:bg-slate-100 text-slate-800 border border-slate-300"
            }`}
          >
            <BookmarkPlus className={`w-3 h-3 ${addingFeature ? "text-white" : isDark ? "text-indigo-400" : "text-indigo-600"}`} />
            Feature
          </button>

          <button
            type="button"
            onClick={() => setInlineAiOpen(true)}
            title={`Inline Bio-AI Edit (${formatShortcut("J", { mod: true })})`}
            className="cg-press min-h-6 py-0.5 px-2 rounded-md text-[11px] font-semibold flex items-center gap-1 shrink-0 transition-colors cursor-pointer bg-indigo-600 hover:bg-indigo-500 text-white"
          >
            <Sparkles className="w-3 h-3" />
            AI Edit
          </button>

          {!metrics.isProtein && (
            <button
              type="button"
              onClick={() => openWizard("pcr_sdm", "sdm")}
              title="Site-Directed Mutagenesis (SDM)"
              className={`min-h-6 py-0.5 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 transition-colors cursor-pointer ${
                isDark
                  ? "bg-white/[0.07] hover:bg-white/[0.13] text-slate-200 border border-white/[0.08]"
                  : "bg-white hover:bg-slate-100 text-slate-800 border border-slate-300"
              }`}
            >
              <FlaskConical className={`w-3 h-3 ${isDark ? "text-amber-400" : "text-amber-700"}`} />
              SDM
            </button>
          )}

          {/* More ▾ Overflow Menu (keeps Translate, + Primer, Design Primers, CRISPR, Bio Console ALWAYS reachable) */}
          <div ref={moreRef} className="relative">
            <button
              type="button"
              onClick={() => setMoreOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-label="More selection actions"
              className={`min-h-6 py-0.5 px-2 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 transition-colors cursor-pointer ${
                moreOpen
                  ? "bg-indigo-600 text-white"
                  : isDark
                    ? "bg-white/[0.07] hover:bg-white/[0.13] text-slate-200"
                    : "bg-white hover:bg-slate-100 text-slate-800 border border-slate-300"
              }`}
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
              <span>More</span>
            </button>

            {moreOpen && (
              <div
                role="menu"
                aria-label="Additional selection actions"
                className={`absolute bottom-full right-0 mb-1.5 z-40 w-48 rounded-xl border p-1 shadow-2xl backdrop-blur-xl cg-modal-in ${
                  isDark
                    ? "bg-[#161A26]/98 border-white/15 text-slate-100"
                    : "bg-white border-slate-200 text-slate-900"
                }`}
              >
                {!metrics.isProtein && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        const aa = translateDna(metrics.selectedSeq, { frame: 0 });
                        void copyToClipboard(aa, `${metrics.aaCount} aa translation`);
                      }}
                      className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-2 cursor-pointer ${
                        isDark ? "hover:bg-white/10 text-slate-200" : "hover:bg-slate-100 text-slate-800"
                      }`}
                    >
                      <Sparkles className={`w-3.5 h-3.5 ${isDark ? "text-amber-400" : "text-amber-700"}`} />
                      <span>Copy Translation (AA)</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        handleQuickAddPrimer();
                      }}
                      className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-2 cursor-pointer ${
                        isDark ? "hover:bg-white/10 text-slate-200" : "hover:bg-slate-100 text-slate-800"
                      }`}
                    >
                      <Plus className={`w-3.5 h-3.5 ${isDark ? "text-teal-400" : "text-teal-700"}`} />
                      <span>+ Add as Primer</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        setRightInspectorTab("primers");
                      }}
                      className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-2 cursor-pointer ${
                        isDark ? "hover:bg-white/10 text-slate-200" : "hover:bg-slate-100 text-slate-800"
                      }`}
                    >
                      <Scissors className={`w-3.5 h-3.5 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />
                      <span>Design Primers</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMoreOpen(false);
                        setRightInspectorTab("crispr");
                      }}
                      className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-2 cursor-pointer ${
                        isDark ? "hover:bg-white/10 text-slate-200" : "hover:bg-slate-100 text-slate-800"
                      }`}
                    >
                      <Crosshair className={`w-3.5 h-3.5 ${isDark ? "text-rose-400" : "text-rose-700"}`} />
                      <span>Design CRISPR gRNA</span>
                    </button>
                    <div className={`my-1 h-px ${isDark ? "bg-white/10" : "bg-slate-200"}`} />
                  </>
                )}
                {!isOsiMobileHost() && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      setTerminalOpen(!terminalOpen);
                    }}
                    className={`w-full px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-2 cursor-pointer ${
                      isDark ? "hover:bg-white/10 text-slate-200" : "hover:bg-slate-100 text-slate-800"
                    }`}
                  >
                    <Terminal className={`w-3.5 h-3.5 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />
                    <span>Bio Console ({formatShortcut("`", { ctrl: true })})</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => setSelection(null)}
            aria-label="Clear selection"
            title="Clear Selection (Esc)"
            className={`p-1 rounded shrink-0 ml-0.5 cursor-pointer ${
              isDark
                ? "hover:bg-white/10 text-slate-400 hover:text-slate-200"
                : "hover:bg-slate-200/80 text-slate-600 hover:text-slate-900"
            }`}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </footer>
    );
  }

  // Idle Subtle Status Bar (matches active HUD min-height to eliminate vertical canvas jump)
  return (
    <footer
      className={`min-h-9 h-auto py-1 shrink-0 px-3 border-t flex flex-wrap items-center justify-between gap-2 text-[11px] select-none transition-colors ${
        isDark
          ? "bg-[#10131C] border-white/[0.07] text-slate-400"
          : "bg-[#F8FAFC] border-slate-200 text-slate-600"
      }`}
    >
      <div className="flex items-center gap-2 min-w-0 cg-mono-num">
        {construct ? (
          <>
            <span
              className={`font-sans font-medium truncate ${
                isDark ? "text-slate-200" : "text-slate-800"
              }`}
            >
              {construct.name}
            </span>
            <span className="opacity-40">·</span>
            <span>{construct.sequence.length.toLocaleString()} bp</span>
            <span className="opacity-40">·</span>
            <span className="capitalize">{construct.topology}</span>
            {construct.moleculeType !== "protein" && (
              <>
                <span className="opacity-40 hidden sm:inline">·</span>
                <span className="hidden sm:inline">GC {overallGc.toFixed(1)}%</span>
              </>
            )}
            <span className="opacity-40 hidden md:inline">·</span>
            <span className="hidden md:inline">
              {construct.features.length} features · {construct.primers.length}{" "}
              primers
            </span>
            {(construct.metadata.methylation.dam ||
              construct.metadata.methylation.dcm ||
              construct.metadata.methylation.cpg) && (
              <span
                className={`hidden lg:inline-flex items-center gap-1 text-[11px] ${
                  isDark ? "text-amber-300" : "text-amber-800"
                }`}
              >
                {[
                  construct.metadata.methylation.dam ? "Dam+" : null,
                  construct.metadata.methylation.dcm ? "Dcm+" : null,
                  construct.metadata.methylation.cpg ? "CpG+" : null,
                ]
                  .filter(Boolean)
                  .join(" ")}
              </span>
            )}
          </>
        ) : (
          <span>Ready — Drag plasmid files to open</span>
        )}
      </div>

      <div className="flex items-center gap-3 shrink-0 cg-mono-num">
        {directEditMode && construct && construct.moleculeType !== "protein" && (
          <button
            type="button"
            onClick={() => setDirectEditMode(false)}
            title="Direct Edit ON — click to lock sequence (Cmd+E / Ctrl+E)"
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-sans text-[11px] font-medium border cursor-pointer transition-colors ${
              isDark
                ? "bg-amber-500/15 border-amber-500/35 text-amber-300 hover:bg-amber-500/25"
                : "bg-amber-50 border-amber-300 text-amber-900 hover:bg-amber-100"
            }`}
          >
            <Unlock className="w-3 h-3" />
            <span>Direct Edit · Caret bp {((cursorBp ?? 0) + 1).toLocaleString()}</span>
            <Lock className="w-2.5 h-2.5 opacity-75" />
          </button>
        )}

        {hoverBp !== null && (
          <span className={isDark ? "text-cyan-400" : "text-cyan-700 font-medium"}>
            bp {(hoverBp + 1).toLocaleString()}
          </span>
        )}

        {/* The iOS host never mounts the Bio Console drawer */}
        {!isOsiMobileHost() && (
          <button
            type="button"
            onClick={() => setTerminalOpen(!terminalOpen)}
            className={`inline-flex items-center gap-1 transition-colors cursor-pointer ${
              isDark ? "hover:text-cyan-300" : "hover:text-indigo-700"
            }`}
          >
            <Terminal className="w-3 h-3" />
            <span className="font-sans">Bio Console</span>
            <kbd className="text-[11px] opacity-75">
              {formatShortcut("`", { ctrl: true })}
            </kbd>
          </button>
        )}

        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          title={
            wsBridgeStatus === "connected"
              ? "Connected to local Desktop / CLI Live Bridge · Click to configure"
              : "Saved locally in browser · Click to set up Desktop / CLI / AI Agent Live Bridge"
          }
          className={`inline-flex items-center gap-1 font-sans transition-colors cursor-pointer ${
            wsBridgeStatus === "connected"
              ? isDark
                ? "text-emerald-400 hover:text-emerald-300"
                : "text-emerald-700 hover:text-emerald-800"
              : isDark
                ? "text-slate-400 hover:text-slate-200"
                : "text-slate-600 hover:text-slate-900"
          }`}
        >
          <Radio className="w-3 h-3" />
          <span>{wsBridgeStatus === "connected" ? "CLI Live" : "Local"}</span>
        </button>
      </div>
    </footer>
  );
};
