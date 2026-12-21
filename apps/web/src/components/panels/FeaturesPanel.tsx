import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Edit3,
  Minus,
  Plus,
  RotateCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  autoAnnotateConstruct,
  reverseComplement,
  type Construct,
  type Feature,
  type FeatureTemplate,
  type FeatureType,
  type Strand,
} from "@pstash/bio-core";
import type { InspectorPanelProps } from "./types";
import {
  ALL_FEATURE_TYPES,
  FEATURE_SWATCHES,
  JEWEL_FEATURE_COLORS,
  copyToClipboard,
  getFeatureSpan,
  getPanelPalette,
  resolveFeatureBadgeTextColor,
  resolveFeatureColor,
} from "./panelTheme";

type FilterCategory =
  | "all"
  | "coding"
  | "regulatory"
  | "backbone"
  | "other";

const CATEGORY_TYPES: Record<
  Exclude<FilterCategory, "all" | "other">,
  Set<string>
> = {
  coding: new Set([
    "CDS",
    "gene",
    "reporter",
    "tag",
    "signal_peptide",
    "linker",
    "exon",
  ]),
  regulatory: new Set([
    "promoter",
    "enhancer",
    "RBS",
    "operator",
    "terminator",
    "polyA_signal",
    "regulatory",
  ]),
  backbone: new Set([
    "rep_origin",
    "resistance",
    "oriT",
    "LTR",
    "MCS",
    "recombination_site",
  ]),
};

interface FeatureFormState {
  name: string;
  type: FeatureType;
  start1: string;
  end1: string;
  originalStart1: string;
  originalEnd1: string;
  exonCount: number;
  strand: Strand;
  color: string;
  notes: string;
}

function makeDefaultForm(
  selection: InspectorPanelProps["selection"],
  seqLen: number,
  isProtein: boolean
): FeatureFormState {
  const start = selection ? selection.start + 1 : 1;
  const end = selection ? selection.end : Math.min(seqLen, isProtein ? 100 : 300);
  return {
    name: "",
    type: isProtein ? "misc_feature" : "CDS",
    start1: String(Math.max(1, start)),
    end1: String(Math.max(1, end)),
    originalStart1: String(Math.max(1, start)),
    originalEnd1: String(Math.max(1, end)),
    exonCount: 1,
    strand: isProtein ? 0 : 1,
    color: JEWEL_FEATURE_COLORS[isProtein ? "misc_feature" : "CDS"],
    notes: "",
  };
}

function extractFeatureSequence(
  sequence: string,
  feature: Feature,
  isProtein: boolean,
  topology: Construct["topology"] = "circular",
  isRna = false
): string {
  const seqLen = sequence.length;
  if (seqLen === 0 || !feature.segments || feature.segments.length === 0) {
    return "";
  }
  let raw = "";
  for (const seg of feature.segments) {
    if (seg.start <= seg.end) {
      raw += sequence.slice(seg.start, seg.end);
    } else if (topology === "circular") {
      raw += sequence.slice(seg.start) + sequence.slice(0, seg.end);
    }
  }
  if (!isProtein && feature.strand === -1) {
    return reverseComplement(raw, isRna);
  }
  return raw;
}

export const FeaturesPanel: React.FC<InspectorPanelProps> = ({
  construct,
  selection,
  theme,
  customFeatures,
  inspectorFocus,
  onClearInspectorFocus,
  onSelectRange,
  onUpdateConstruct,
  onRotateOrigin,
}) => {
  const p = getPanelPalette(theme);
  const seqLen = construct.sequence.length;
  const isProtein = construct.moleculeType === "protein";
  const unit = isProtein ? "aa" : "bp";

  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<FilterCategory>("all");
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const focusRafRef = useRef<number | null>(null);
  const featureItemRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const formRef = useRef<HTMLFormElement | null>(null);
  const lastHandledFocusSeqRef = useRef<number | null>(null);
  const [form, setForm] = useState<FeatureFormState>(() =>
    makeDefaultForm(selection, seqLen, isProtein)
  );
  const [statusBanner, setStatusBanner] = useState<{
    kind: "success" | "info";
    text: string;
  } | null>(null);

  // Reset search, category filter, form, and banner on construct switch
  useEffect(() => {
    setQuery("");
    setCategory("all");
    setShowAddForm(false);
    setEditingId(null);
    setHighlightedId(null);
    setStatusBanner(null);
  }, [construct.id]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (focusRafRef.current !== null) {
        cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
    };
  }, []);

  // Keep add-form coordinates synced with selection when opening fresh
  useEffect(() => {
    if (showAddForm && !editingId && selection) {
      setForm((prev) => ({
        ...prev,
        start1: String(selection.start + 1),
        end1: String(selection.end),
      }));
    }
  }, [selection, showAddForm, editingId]);

  const sortedFeatures = useMemo(() => {
    return [...construct.features]
      .map((feature) => ({
        feature,
        span: getFeatureSpan(feature, seqLen),
        color: resolveFeatureColor(feature),
        badgeTextColor: resolveFeatureBadgeTextColor(feature, p.isDark),
      }))
      .sort(
        (a, b) => a.span.start - b.span.start || b.span.length - a.span.length
      );
  }, [construct.features, seqLen, p.isDark]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortedFeatures.filter(({ feature }) => {
      if (category !== "all") {
        if (category === "other") {
          const isKnown =
            CATEGORY_TYPES.coding.has(feature.type) ||
            CATEGORY_TYPES.regulatory.has(feature.type) ||
            CATEGORY_TYPES.backbone.has(feature.type);
          if (isKnown) return false;
        } else if (!CATEGORY_TYPES[category].has(feature.type)) {
          return false;
        }
      }
      if (!q) return true;
      return (
        feature.name.toLowerCase().includes(q) ||
        feature.type.toLowerCase().includes(q) ||
        (feature.notes?.toLowerCase().includes(q) ?? false) ||
        (feature.label?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [sortedFeatures, query, category]);

  const handleAutoAnnotate = () => {
    if (isProtein) return;
    const customTemplates: FeatureTemplate[] = (customFeatures ?? [])
      .filter((cf) => cf.moleculeType !== "protein" && cf.sequence.length > 0)
      .map((cf) => ({
        id: cf.id,
        name: cf.name,
        type: cf.type,
        sequence: cf.sequence,
        color: cf.color,
        strand: cf.strand,
        description: cf.notes,
      }));

    const result = autoAnnotateConstruct(construct, {
      customFeatures: customTemplates,
      preserveExisting: true,
    });

    if (result.newFeatures.length > 0) {
      onUpdateConstruct(
        result.construct,
        `Auto-annotated ${result.newFeatures.length} feature(s)`
      );
      setStatusBanner({
        kind: "success",
        text: `Added ${result.newFeatures.length} feature${
          result.newFeatures.length === 1 ? "" : "s"
        } from COMMON_FEATURES${
          customTemplates.length > 0 ? ` + ${customTemplates.length} custom` : ""
        }.`,
      });
    } else {
      setStatusBanner({
        kind: "info",
        text: "All matching features are already annotated on this construct.",
      });
    }
  };

  const openAddForm = () => {
    setEditingId(null);
    setForm(makeDefaultForm(selection, seqLen, isProtein));
    setShowAddForm(true);
  };

  const openEditForm = (feature: Feature) => {
    const span = getFeatureSpan(feature, seqLen);
    const startStr = String(span.start + 1);
    const endStr = String(span.end);
    setEditingId(feature.id);
    setForm({
      name: feature.name,
      type: feature.type,
      start1: startStr,
      end1: endStr,
      originalStart1: startStr,
      originalEnd1: endStr,
      exonCount: feature.segments?.length ?? 1,
      strand: isProtein ? 0 : feature.strand,
      color: resolveFeatureColor(feature),
      notes: feature.notes ?? "",
    });
    setShowAddForm(true);
  };

  // Handle external inspector focus requests (e.g. double-clicking a feature on a map canvas)
  useEffect(() => {
    if (!inspectorFocus || inspectorFocus.kind !== "feature") return;
    if (lastHandledFocusSeqRef.current === inspectorFocus.seq) return;

    const target = construct.features.find((f) => f.id === inspectorFocus.id);
    if (!target) return;

    lastHandledFocusSeqRef.current = inspectorFocus.seq;
    setQuery("");
    setCategory("all");

    if (focusRafRef.current !== null) {
      cancelAnimationFrame(focusRafRef.current);
      focusRafRef.current = null;
    }

    if (inspectorFocus.mode === "edit") {
      openEditForm(target);
      focusRafRef.current = requestAnimationFrame(() => {
        focusRafRef.current = null;
        formRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "nearest",
        });
      });
    } else {
      setHighlightedId(target.id);
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedId(null);
      }, 2500);
      focusRafRef.current = requestAnimationFrame(() => {
        focusRafRef.current = null;
        featureItemRefs.current
          .get(target.id)
          ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }

    onClearInspectorFocus?.();
  }, [inspectorFocus, construct.features, seqLen, isProtein, onClearInspectorFocus]);

  const handleSaveForm = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = form.name.trim();
    if (!trimmedName || seqLen === 0) return;

    const rawStart1 = Math.max(
      1,
      Math.min(seqLen, parseInt(form.start1, 10) || 1)
    );
    const rawEnd1 = Math.max(
      1,
      Math.min(seqLen, parseInt(form.end1, 10) || seqLen)
    );

    const coordsChanged =
      form.start1 !== form.originalStart1 || form.end1 !== form.originalEnd1;

    let start0: number;
    let end0: number;
    let computedSegments: Array<{ start: number; end: number }>;

    if (construct.topology === "circular") {
      start0 = rawStart1 - 1;
      end0 = rawEnd1;
      computedSegments =
        start0 < end0
          ? [{ start: start0, end: end0 }]
          : [
              { start: start0, end: seqLen },
              { start: 0, end: end0 },
            ];
    } else {
      // Normalize linear inverted coordinates cleanly (no off-by-1)
      start0 = Math.min(rawStart1, rawEnd1) - 1;
      end0 = Math.max(rawStart1, rawEnd1);
      computedSegments = [{ start: start0, end: end0 }];
    }

    const now = new Date().toISOString();
    if (editingId) {
      const updatedFeatures = construct.features.map((f) => {
        if (f.id !== editingId) return f;
        // Preserve multi-segment exons when coordinates weren't explicitly changed
        const nextSegments =
          f.segments.length > 1 && !coordsChanged
            ? f.segments
            : computedSegments;
        return {
          ...f,
          name: trimmedName,
          type: form.type,
          segments: nextSegments,
          strand: isProtein ? 0 : form.strand,
          color: form.color,
          notes: form.notes.trim() || undefined,
        };
      });
      onUpdateConstruct(
        {
          ...construct,
          features: updatedFeatures,
          metadata: { ...construct.metadata, updatedAt: now },
        },
        `Edit feature ${trimmedName}`
      );
    } else {
      const newFeat: Feature = {
        id: `feat-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: trimmedName,
        type: form.type,
        segments: computedSegments,
        strand: isProtein ? 0 : form.strand,
        color: form.color,
        notes: form.notes.trim() || undefined,
      };
      onUpdateConstruct(
        {
          ...construct,
          features: [...construct.features, newFeat],
          metadata: { ...construct.metadata, updatedAt: now },
        },
        `Add feature ${trimmedName}`
      );
      onSelectRange(start0, end0);
    }

    setShowAddForm(false);
    setEditingId(null);
  };

  const handleDelete = (featureId: string) => {
    const target = construct.features.find((f) => f.id === featureId);
    onUpdateConstruct(
      {
        ...construct,
        features: construct.features.filter((f) => f.id !== featureId),
        metadata: {
          ...construct.metadata,
          updatedAt: new Date().toISOString(),
        },
      },
      `Delete feature ${target?.name ?? ""}`.trim()
    );
    if (editingId === featureId) {
      setShowAddForm(false);
      setEditingId(null);
    }
  };

  const handleCopyFeatureSeq = async (feature: Feature) => {
    const seq = extractFeatureSequence(
      construct.sequence,
      feature,
      isProtein,
      construct.topology,
      construct.moleculeType === "RNA"
    );
    if (!seq) return;
    await copyToClipboard(seq);
    setCopiedId(feature.id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500);
  };

  return (
    <div className={`flex h-full flex-col ${p.root}`}>
      {/* Header Toolbar */}
      <div className={`border-b ${p.border} px-3 py-2.5 space-y-2`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-xs font-semibold tracking-tight">
              {isProtein ? "Domains / Features" : "Features"}
            </span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[11px] font-mono tabular-nums ${p.badgeNeutral}`}
            >
              {construct.features.length}
            </span>
            {isProtein && (
              <span
                className={`rounded-full px-1.5 py-0.5 text-[11px] font-medium ${
                  p.isDark
                    ? "bg-purple-500/20 text-purple-200"
                    : "bg-purple-100 text-purple-800"
                }`}
              >
                Protein
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {!isProtein && (
              <button
                type="button"
                onClick={handleAutoAnnotate}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonPrimary}`}
                title="Scan construct against COMMON_FEATURES and user custom feature libraries"
              >
                <Sparkles className="h-3 w-3" />
                Auto-Annotate
              </button>
            )}
            <button
              type="button"
              onClick={openAddForm}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
            >
              <Plus className="h-3 w-3" />
              Add
            </button>
          </div>
        </div>

        {/* Search input */}
        <div className="relative">
          <Search
            className={`pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 ${p.textMuted}`}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter features by name, type, or note..."
            aria-label="Filter features"
            className={`w-full rounded-md py-1.5 pl-8 pr-7 text-xs ${p.input}`}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear feature filter"
              className={`absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer ${p.textMuted} hover:text-indigo-500`}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>

        {/* Category Filter Pills */}
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ["all", "All"],
              ["coding", "CDS / Tags"],
              ["regulatory", "Promoters"],
              ["backbone", "Origins / Res"],
              ["other", "Other"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setCategory(key)}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                category === key ? p.chipActive : p.chipInactive
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* Status Banner */}
      {statusBanner && (
        <div
          className={`flex items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px] ${
            statusBanner.kind === "success"
              ? p.isDark
                ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-200"
                : "border-emerald-300 bg-emerald-50 text-emerald-900"
              : p.isDark
                ? "border-indigo-500/20 bg-indigo-500/10 text-indigo-200"
                : "border-indigo-300 bg-indigo-50 text-indigo-900"
          }`}
        >
          <span className="flex items-center gap-1.5">
            <Check className="h-3.5 w-3.5 shrink-0" />
            {statusBanner.text}
          </span>
          <button
            type="button"
            onClick={() => setStatusBanner(null)}
            aria-label="Dismiss status message"
            className="opacity-75 hover:opacity-100 cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {/* Inline Add / Edit Form */}
      {showAddForm && (
        <form
          ref={formRef}
          onSubmit={handleSaveForm}
          className={`border-b ${p.border} ${p.surface} px-3 py-2.5 space-y-2`}
        >
          <div className="flex items-center justify-between">
            <span
              className={`text-[11px] font-semibold uppercase tracking-wider ${
                p.isDark ? "text-indigo-300" : "text-indigo-700"
              }`}
            >
              {editingId ? "Edit Feature" : "New Feature"}
              {!editingId && selection && (
                <span className={`ml-1.5 font-mono normal-case ${p.textMuted}`}>
                  ({selection.start + 1}..{selection.end} {unit})
                </span>
              )}
            </span>
            <button
              type="button"
              onClick={() => {
                setShowAddForm(false);
                setEditingId(null);
              }}
              aria-label="Close feature form"
              className={`rounded p-0.5 cursor-pointer ${p.buttonGhost}`}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {editingId && form.exonCount > 1 && (
            <div
              className={`flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11px] ${
                p.isDark
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
                  : "border-amber-300 bg-amber-50 text-amber-900"
              }`}
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>
                Multi-segment feature ({form.exonCount} exons). Exon boundaries
                are preserved unless you modify Start/End coordinates.
              </span>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <div className="col-span-2">
              <label className={`mb-0.5 block text-[11px] font-medium ${p.textMuted}`}>
                Feature Name
              </label>
              <input
                type="text"
                required
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder={
                  isProtein
                    ? "e.g. Kinase domain, His-tag"
                    : "e.g. eGFP, T7 promoter, 6xHis"
                }
                className={`w-full rounded-md px-2 py-1 text-xs ${p.input}`}
              />
            </div>

            <div className={isProtein ? "col-span-2" : ""}>
              <label className={`mb-0.5 block text-[11px] font-medium ${p.textMuted}`}>
                Type
              </label>
              <select
                value={form.type}
                onChange={(e) => {
                  const nextType = e.target.value as FeatureType;
                  setForm({
                    ...form,
                    type: nextType,
                    color: JEWEL_FEATURE_COLORS[nextType] ?? form.color,
                  });
                }}
                className={`w-full rounded-md px-2 py-1 text-xs ${p.input}`}
              >
                {ALL_FEATURE_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </div>

            {!isProtein && (
              <div>
                <label className={`mb-0.5 block text-[11px] font-medium ${p.textMuted}`}>
                  Strand
                </label>
                <div className="grid grid-cols-3 gap-1">
                  {([1, -1, 0] as Strand[]).map((st) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => setForm({ ...form, strand: st })}
                      className={`rounded-md py-1 text-[11px] font-mono cursor-pointer ${
                        form.strand === st ? p.chipActive : p.chipInactive
                      }`}
                    >
                      {st === 1 ? "+1 →" : st === -1 ? "-1 ←" : "None"}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div>
              <label className={`mb-0.5 block text-[11px] font-medium ${p.textMuted}`}>
                Start (1-indexed {unit})
              </label>
              <input
                type="number"
                min={1}
                max={Math.max(1, seqLen)}
                value={form.start1}
                onChange={(e) => setForm({ ...form, start1: e.target.value })}
                className={`w-full rounded-md px-2 py-1 font-mono text-xs tabular-nums ${p.input}`}
              />
            </div>

            <div>
              <label className={`mb-0.5 block text-[11px] font-medium ${p.textMuted}`}>
                End (1-indexed {unit})
              </label>
              <input
                type="number"
                min={1}
                max={Math.max(1, seqLen)}
                value={form.end1}
                onChange={(e) => setForm({ ...form, end1: e.target.value })}
                className={`w-full rounded-md px-2 py-1 font-mono text-xs tabular-nums ${p.input}`}
              />
            </div>

            <div className="col-span-2">
              <label className={`mb-1 block text-[11px] font-medium ${p.textMuted}`}>
                Color
              </label>
              <div className="flex items-center gap-1.5">
                {FEATURE_SWATCHES.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    onClick={() => setForm({ ...form, color: hex })}
                    aria-label={`Feature color ${hex}`}
                    className={`h-4 w-4 rounded-full transition-transform cursor-pointer ${
                      form.color.toLowerCase() === hex.toLowerCase()
                        ? p.isDark
                          ? "scale-125 ring-2 ring-white/90"
                          : "scale-125 ring-2 ring-slate-900"
                        : "opacity-80 hover:opacity-100"
                    }`}
                    style={{ backgroundColor: hex }}
                    title={hex}
                  />
                ))}
              </div>
            </div>

            <div className="col-span-2">
              <label className={`mb-0.5 block text-[11px] font-medium ${p.textMuted}`}>
                Notes (optional)
              </label>
              <input
                type="text"
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                placeholder="Annotation notes..."
                className={`w-full rounded-md px-2 py-1 text-xs ${p.input}`}
              />
            </div>
          </div>

          <div className="flex items-center justify-end gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => {
                setShowAddForm(false);
                setEditingId(null);
              }}
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
            >
              Cancel
            </button>
            <button
              type="submit"
              className={`rounded-md px-2.5 py-1 text-[11px] font-medium cursor-pointer ${p.buttonPrimary}`}
            >
              {editingId ? "Save Changes" : "Add Feature"}
            </button>
          </div>
        </form>
      )}

      {/* Feature List */}
      <div className={`flex-1 overflow-y-auto divide-y ${p.divider}`}>
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
            <p className={`text-xs font-medium ${p.textSecondary}`}>
              {construct.features.length === 0
                ? "No features annotated yet"
                : "No features match your filter"}
            </p>
            <p className={`mt-1 text-[11px] ${p.textMuted}`}>
              {construct.features.length === 0
                ? isProtein
                  ? 'Click "Add" to annotate protein domains, motifs, or tags.'
                  : 'Click "Auto-Annotate" to detect promoters, origins, markers, and tags.'
                : "Try clearing the search box or switching category."}
            </p>
          </div>
        ) : (
          filtered.map(({ feature, span, color, badgeTextColor }) => {
            const isSelected =
              selection !== null &&
              selection.start === span.start &&
              selection.end === span.end;
            const aaLen =
              !isProtein && feature.type === "CDS" && span.length >= 3
                ? Math.floor(span.length / 3)
                : null;

            return (
              <div
                key={feature.id}
                ref={(el) => {
                  if (el) {
                    featureItemRefs.current.set(feature.id, el);
                  } else {
                    featureItemRefs.current.delete(feature.id);
                  }
                }}
                role="button"
                tabIndex={0}
                onClick={() => onSelectRange(span.start, span.end)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectRange(span.start, span.end);
                  }
                }}
                className={`group flex cursor-pointer items-start gap-2.5 px-3 py-2 transition-colors ${
                  highlightedId === feature.id
                    ? p.isDark
                      ? "bg-indigo-500/20 ring-1 ring-inset ring-indigo-400/70"
                      : "bg-indigo-50 ring-1 ring-inset ring-indigo-500/70"
                    : isSelected
                      ? p.isDark
                        ? "bg-indigo-500/15"
                        : "bg-indigo-50/90"
                      : p.surfaceHover
                }`}
              >
                {/* Jewel color dot */}
                <span
                  className="mt-1 h-2.5 w-2.5 shrink-0 rounded-full shadow-xs"
                  style={{
                    backgroundColor: color,
                    boxShadow: p.isDark ? `0 0 8px ${color}66` : undefined,
                  }}
                />

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-semibold">
                      {feature.label || feature.name}
                    </span>
                    <span
                      className="shrink-0 rounded px-1.5 py-0.5 text-[11px] leading-none font-semibold"
                      style={{
                        backgroundColor: `${color}${p.isDark ? "24" : "18"}`,
                        color: badgeTextColor,
                      }}
                    >
                      {feature.type}
                    </span>
                    {feature.segments.length > 1 && (
                      <span
                        className={`shrink-0 rounded px-1 py-0.5 font-mono text-[11px] leading-none ${p.badgeNeutral}`}
                        title={`${feature.segments.length} exons / segments`}
                      >
                        {feature.segments.length}×
                      </span>
                    )}
                  </div>

                  <div
                    className={`mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums ${p.textMuted}`}
                  >
                    <span>
                      {span.start + 1}..{span.end}
                      {span.wrapsOrigin ? " (wrap)" : ""}
                    </span>
                    {!isProtein && (
                      <span className="inline-flex items-center gap-0.5">
                        {feature.strand === 1 ? (
                          <ArrowRight
                            className={`h-3 w-3 ${
                              p.isDark ? "text-emerald-300" : "text-emerald-700"
                            }`}
                          />
                        ) : feature.strand === -1 ? (
                          <ArrowLeft
                            className={`h-3 w-3 ${
                              p.isDark ? "text-amber-300" : "text-amber-700"
                            }`}
                          />
                        ) : (
                          <Minus className="h-3 w-3" />
                        )}
                        {feature.strand === 1
                          ? "fwd"
                          : feature.strand === -1
                            ? "rev"
                            : "none"}
                      </span>
                    )}
                    <span>
                      {span.length.toLocaleString()} {unit}
                    </span>
                    {aaLen !== null && <span>{aaLen} aa</span>}
                  </div>

                  {feature.notes && (
                    <p className={`mt-0.5 truncate text-[11px] ${p.textMuted}`}>
                      {feature.notes}
                    </p>
                  )}
                </div>

                {/* Hover & Keyboard-Focus Actions */}
                <div className="flex shrink-0 items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleCopyFeatureSeq(feature);
                    }}
                    aria-label={`Copy ${feature.name} ${isProtein ? "protein" : "DNA"} sequence`}
                    className={`rounded p-1 cursor-pointer ${p.buttonGhost}`}
                    title={`Copy ${isProtein ? "protein" : "DNA"} sequence`}
                  >
                    {copiedId === feature.id ? (
                      <Check
                        className={`h-3 w-3 ${
                          p.isDark ? "text-emerald-300" : "text-emerald-700"
                        }`}
                      />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                  </button>
                  {!isProtein &&
                    construct.topology === "circular" &&
                    onRotateOrigin && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRotateOrigin(span.start);
                        }}
                        aria-label={`Set origin to ${feature.name} start`}
                        className={`rounded p-1 cursor-pointer ${p.buttonGhost}`}
                        title={`Set origin to ${feature.name} start (bp ${span.start + 1})`}
                      >
                        <RotateCw className="h-3 w-3" />
                      </button>
                    )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      openEditForm(feature);
                    }}
                    aria-label={`Edit ${feature.name}`}
                    className={`rounded p-1 cursor-pointer ${p.buttonGhost}`}
                    title="Edit feature"
                  >
                    <Edit3 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDelete(feature.id);
                    }}
                    aria-label={`Delete ${feature.name}`}
                    className={`rounded p-1 transition-colors cursor-pointer ${
                      p.isDark
                        ? "text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                        : "text-slate-600 hover:bg-rose-50 hover:text-rose-700"
                    }`}
                    title="Delete feature"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
