import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Edit3,
  Plus,
  RotateCcw,
  SlidersHorizontal,
  Snowflake,
  Sparkles,
  Thermometer,
  Trash2,
  X,
} from "lucide-react";
import {
  DEFAULT_PRIMER_HYBRIDIZATION_PARAMS,
  analyzeHeteroDimer,
  analyzeSecondaryStructure,
  calculatePairTa,
  calculateTm,
  cleanPastedDna,
  designPcrPrimers,
  exportPrimerOrder,
  findPrimerBindingSites,
  reverseComplement,
  scanPrimerBindings,
  type Construct,
  type PolymeraseId,
  type Primer,
  type PrimerBindingHit,
  type PrimerHybridizationParams,
  type PrimerOrderEntry,
  type PrimerOrderFormat,
  type PrimerPairResult,
  type SecondaryStructureResult,
} from "@pstash/bio-core";

type DetectedBindingSite = ReturnType<typeof findPrimerBindingSites>[number];
import type { InspectorPanelProps } from "./types";
import {
  copyToClipboard,
  downloadTextFile,
  getFeatureSpan,
  getPanelPalette,
  isDnaConstruct,
  type PanelPalette,
} from "./panelTheme";
import {
  MetricHelpPopover,
  NonDnaGuard,
  SCIENTIFIC_HELP,
} from "./MetricHelpPopover";

const POLYMERASES: Array<{ id: PolymeraseId; label: string }> = [
  { id: "q5", label: "NEB Q5" },
  { id: "phusion", label: "Phusion" },
  { id: "taq", label: "Taq" },
  { id: "basic", label: "Basic" },
];

const EXPORT_FORMATS: Array<{ id: PrimerOrderFormat; label: string; ext: string }> = [
  { id: "idt_bulk_csv", label: "IDT Bulk CSV", ext: "csv" },
  { id: "idt_bulk_tsv", label: "IDT Bulk TSV", ext: "tsv" },
  { id: "idt_plate", label: "IDT 96-Well Plate CSV", ext: "csv" },
  { id: "twist_csv", label: "Twist Bioscience CSV", ext: "csv" },
  { id: "genscript_csv", label: "GenScript CSV", ext: "csv" },
];

const PRIMER_COLOR_SWATCHES = [
  "#14B8A6",
  "#6366F1",
  "#EC4899",
  "#F59E0B",
  "#10B981",
  "#3B82F6",
  "#A855F7",
  "#EF4444",
] as const;

const HYBRIDIZATION_HELP_BODY = (
  <div className="space-y-1.5">
    <p>
      <strong>3&prime;-End Seed-and-Extend:</strong> scans both strands
      (circular-aware) for at least <code>min3PrimeMatch</code> complementary
      bases at the primer&apos;s 3&prime; end, then extends 5&prime;-ward.
    </p>
    <p>
      <strong>Single Isolated Mismatch:</strong> when enabled, tolerates one
      internal mismatch while enforcing strict 3&prime;-terminal base pairing
      for polymerase extension and requiring a &ge;3 bp continuous match bridge
      so non-annealing 5&prime; overhangs (RE, Gibson, Golden Gate tails) are
      auto-detected rather than absorbed.
    </p>
    <p>
      <strong>Thermodynamic Filter:</strong> computes SantaLucia/Owczarzy
      nearest-neighbor Tm with a <code>&minus;85/len °C</code> mismatch penalty;
      sites below <code>minTmC</code> are excluded.
    </p>
    <p>
      <strong>5&prime;-Only Secondary Sites:</strong> optionally flags
      non-extensible binding sites that fail 3&prime; matching but match at
      least <code>min5PrimeMatch</code> bases at the 5&prime; end.
    </p>
  </div>
);

interface EditPrimerFormState {
  id: string;
  name: string;
  sequence: string;
  autoRebind: boolean;
  selectedSiteIdx: number;
  strand: 1 | -1;
  tailLen: string;
  color: string;
  notes: string;
  originalStart: number;
  originalEnd: number;
  originalStrand: 1 | -1;
  originalTailLength: number;
  originalThreePrimeTailLength: number;
  originalBindingKind?: "3prime" | "5prime_only";
  originalSequence: string;
}

function severityBadgeClass(
  severity: SecondaryStructureResult["severity"],
  isDark: boolean
): string {
  if (severity === "critical") {
    return isDark
      ? "bg-rose-500/20 text-rose-300 border border-rose-500/35"
      : "bg-rose-50 text-rose-800 border border-rose-300";
  }
  if (severity === "warning") {
    return isDark
      ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
      : "bg-amber-50 text-amber-900 border border-amber-300";
  }
  return isDark
    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/25"
    : "bg-emerald-50 text-emerald-800 border border-emerald-300";
}

function getAnnealingSeq(primer: Primer): string {
  const len = primer.sequence.length;
  const tail5 = Math.max(0, primer.tailLength ?? 0);
  const tail3 = Math.max(0, primer.threePrimeTailLength ?? 0);
  const endIdx = len - tail3;
  if (tail5 < endIdx && (tail5 > 0 || tail3 > 0)) {
    return primer.sequence.slice(tail5, endIdx);
  }
  return primer.sequence;
}

function computeManualBindingCoords(
  construct: Construct,
  anneal: string,
  strand: 1 | -1,
  fallbackStart: number
): { start: number; end: number } {
  const upperSeq = construct.sequence.toUpperCase();
  const seqLen = upperSeq.length;
  if (seqLen === 0) return { start: 0, end: 0 };

  const searchTarget = strand === 1 ? anneal : reverseComplement(anneal, false);
  const searchHaystack =
    construct.topology === "circular" && anneal.length > 1
      ? upperSeq + upperSeq.slice(0, Math.min(seqLen, anneal.length - 1))
      : upperSeq;
  const foundIdx = searchHaystack.indexOf(searchTarget);

  if (foundIdx >= 0) {
    const start = foundIdx % seqLen;
    const rawEnd = start + anneal.length;
    const end =
      construct.topology === "circular" && rawEnd > seqLen
        ? rawEnd % seqLen
        : Math.min(seqLen, rawEnd);
    return { start, end };
  }

  const start = Math.max(0, Math.min(seqLen - 1, fallbackStart));
  const rawEnd = start + anneal.length;
  const end =
    construct.topology === "circular" && rawEnd > seqLen
      ? rawEnd % seqLen
      : Math.min(seqLen, rawEnd);
  return { start, end };
}

function formatHybSummary(params: PrimerHybridizationParams): string {
  const parts = [
    `3' ≥${params.min3PrimeMatch} bp`,
    params.allowSingleIsolatedMismatch ? "1 mm" : "0 mm",
    `Tm ≥${params.minTmC}°C`,
  ];
  if (params.show5PrimeBindingSites) {
    parts.push(`5' ≥${params.min5PrimeMatch} bp`);
  }
  return parts.join(" · ");
}

interface BindingSitesPreviewProps {
  sites: DetectedBindingSite[];
  selectedIndex: number;
  onSelectIndex: (index: number) => void;
  seqLength: number;
  hybParams: PrimerHybridizationParams;
  palette: PanelPalette;
  onSwitchToManual: () => void;
  onOpenHybDrawer: () => void;
  preserveExistingNotice?: string;
}

const BindingSitesPreview: React.FC<BindingSitesPreviewProps> = ({
  sites,
  selectedIndex,
  onSelectIndex,
  seqLength,
  hybParams,
  palette: p,
  onSwitchToManual,
  onOpenHybDrawer,
  preserveExistingNotice,
}) => {
  if (seqLength < 6) {
    return null;
  }

  if (sites.length === 0) {
    return (
      <div
        role="status"
        className={`rounded-md border p-2 text-[11px] space-y-1.5 ${
          p.isDark
            ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
            : "border-amber-300 bg-amber-50 text-amber-900"
        }`}
      >
        <div className="flex items-start gap-1.5">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            No binding site matched current hybridization parameters (3&prime;
            &ge; {hybParams.min3PrimeMatch} bp, Tm &ge; {hybParams.minTmC}°C).
            Adjust Hybridization Parameters above or switch to Manual placement.
          </span>
        </div>
        {preserveExistingNotice && (
          <p className="opacity-85">{preserveExistingNotice}</p>
        )}
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          <button
            type="button"
            onClick={onOpenHybDrawer}
            className={`rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
          >
            Hybridization Params
          </button>
          <button
            type="button"
            onClick={onSwitchToManual}
            className={`rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
          >
            Switch to Manual
          </button>
        </div>
      </div>
    );
  }

  const clampedIdx = Math.min(selectedIndex, sites.length - 1);

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span
          className={`text-[11px] font-medium ${
            p.isDark ? "text-teal-300" : "text-teal-800"
          }`}
        >
          {sites.length === 1
            ? "Auto-detected binding site"
            : `${sites.length} binding sites found — select target`}
        </span>
      </div>
      <div className="max-h-32 space-y-1 overflow-y-auto pr-0.5">
        {sites.map((site, idx) => {
          const isSelected = idx === clampedIdx;
          return (
            <button
              key={`${site.strand}-${site.start}-${site.end}-${site.bindingKind}-${idx}`}
              type="button"
              aria-pressed={isSelected}
              onClick={() => onSelectIndex(idx)}
              className={`w-full rounded-md border px-2 py-1.5 text-left transition-colors cursor-pointer ${
                isSelected
                  ? p.isDark
                    ? "border-teal-400/60 bg-teal-500/15 text-slate-100"
                    : "border-teal-500 bg-teal-50 text-slate-900"
                  : `${p.border} ${p.surfaceElevated} ${p.surfaceHover}`
              }`}
            >
              <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px] tabular-nums">
                <span
                  className={`inline-flex items-center gap-0.5 font-semibold ${
                    site.strand === 1
                      ? p.isDark
                        ? "text-emerald-300"
                        : "text-emerald-700"
                      : p.isDark
                        ? "text-amber-300"
                        : "text-amber-700"
                  }`}
                >
                  {site.strand === 1 ? (
                    <ArrowRight className="h-3 w-3 shrink-0" />
                  ) : (
                    <ArrowLeft className="h-3 w-3 shrink-0" />
                  )}
                  {site.strand === 1 ? "+" : "-"}
                </span>
                <span>
                  {site.start + 1}..{site.end}
                  {site.wrapsOrigin ? " (wraps)" : ""}
                </span>
                <span
                  className={`rounded px-1 py-0.5 text-[10px] leading-none ${
                    site.mismatches === 0
                      ? p.isDark
                        ? "bg-emerald-500/20 text-emerald-200"
                        : "bg-emerald-50 text-emerald-800"
                      : p.isDark
                        ? "bg-amber-500/20 text-amber-200"
                        : "bg-amber-50 text-amber-900"
                  }`}
                >
                  {site.mismatches} mm
                </span>
                {site.bindingKind === "5prime_only" && (
                  <span
                    className={`rounded border px-1 py-0.5 text-[10px] leading-none font-medium ${
                      p.isDark
                        ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                        : "border-amber-300 bg-amber-50 text-amber-900"
                    }`}
                  >
                    5&prime;-only
                  </span>
                )}
              </div>
              <div
                className={`mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] tabular-nums ${p.textMuted}`}
              >
                <span>Anneal {site.annealingSequence.length} nt</span>
                {site.tailLength > 0 && (
                  <span
                    className={
                      p.isDark
                        ? "text-indigo-300 font-medium"
                        : "text-indigo-700 font-medium"
                    }
                  >
                    5&prime; Tail {site.tailLength} nt
                  </span>
                )}
                {site.threePrimeTailLength > 0 && (
                  <span
                    className={
                      p.isDark
                        ? "text-amber-300 font-medium"
                        : "text-amber-700 font-medium"
                    }
                  >
                    3&prime; Tail {site.threePrimeTailLength} nt
                  </span>
                )}
                <span
                  className={
                    p.isDark
                      ? "text-teal-300 font-medium"
                      : "text-teal-800 font-medium"
                  }
                >
                  Tm {site.annealingTm.toFixed(1)}°C
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
};

interface TmPreviewBarProps {
  fullLength: number;
  annealTm: number;
  fullTm: number;
  gcPercent: number;
  tailLength: number;
  palette: PanelPalette;
}

const TmPreviewBar: React.FC<TmPreviewBarProps> = ({
  fullLength,
  annealTm,
  fullTm,
  gcPercent,
  tailLength,
  palette: p,
}) => (
  <div
    className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 rounded-md border px-2 py-1 font-mono text-[11px] tabular-nums ${p.border} ${p.surfaceElevated}`}
  >
    <span>{fullLength} nt</span>
    <span
      className={
        p.isDark ? "text-teal-300 font-medium" : "text-teal-800 font-medium"
      }
    >
      Anneal Tm {annealTm.toFixed(1)}°C
    </span>
    {tailLength > 0 && (
      <>
        <span className={p.textMuted}>Full Tm {fullTm.toFixed(1)}°C</span>
        <span
          className={
            p.isDark
              ? "text-indigo-300 font-medium"
              : "text-indigo-700 font-medium"
          }
        >
          5&prime; Overhang {tailLength} nt
        </span>
      </>
    )}
    <span>GC {gcPercent.toFixed(1)}%</span>
  </div>
);

export const PrimersPanel: React.FC<InspectorPanelProps> = ({
  construct,
  oligos = [],
  selection,
  theme,
  defaultPolymerase,
  primerHybridization,
  onPrimerHybridizationChange,
  inspectorFocus,
  onClearInspectorFocus,
  onSelectRange,
  onUpdateConstruct,
  onAddPrimer,
}) => {
  const p = getPanelPalette(theme);
  const isDna = isDnaConstruct(construct);

  const [polymerase, setPolymerase] = useState<PolymeraseId>(
    defaultPolymerase ?? "q5"
  );
  const [localHybParams, setLocalHybParams] =
    useState<PrimerHybridizationParams>(() => ({
      ...DEFAULT_PRIMER_HYBRIDIZATION_PARAMS,
    }));
  const hybParams: PrimerHybridizationParams =
    primerHybridization ?? localHybParams;

  const updateHybParams = useCallback(
    (next: PrimerHybridizationParams) => {
      if (!primerHybridization) {
        setLocalHybParams(next);
      }
      onPrimerHybridizationChange?.(next);
    },
    [primerHybridization, onPrimerHybridizationChange]
  );

  const [showHybDrawer, setShowHybDrawer] = useState(false);
  const [min3Draft, setMin3Draft] = useState(String(hybParams.min3PrimeMatch));
  const [minTmDraft, setMinTmDraft] = useState(String(hybParams.minTmC));
  const [min5Draft, setMin5Draft] = useState(String(hybParams.min5PrimeMatch));

  useEffect(() => {
    setMin3Draft(String(hybParams.min3PrimeMatch));
    setMinTmDraft(String(hybParams.minTmC));
    setMin5Draft(String(hybParams.min5PrimeMatch));
  }, [
    hybParams.min3PrimeMatch,
    hybParams.minTmC,
    hybParams.min5PrimeMatch,
  ]);

  const [exportFormat, setExportFormat] =
    useState<PrimerOrderFormat>("idt_bulk_csv");
  const [showAddForm, setShowAddForm] = useState(false);
  const [showFreezer, setShowFreezer] = useState(true);
  const [showAllFreezerHits, setShowAllFreezerHits] = useState(false);
  const [showAllFreezerAmplicons, setShowAllFreezerAmplicons] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const primerCardRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const lastHandledFocusSeqRef = useRef<number | null>(null);
  const [pairFwdId, setPairFwdId] = useState<string>("");
  const [pairRevId, setPairRevId] = useState<string>("");
  const [designedPairs, setDesignedPairs] = useState<PrimerPairResult[] | null>(
    null
  );
  const [designError, setDesignError] = useState<string | null>(null);
  const [pasteHint, setPasteHint] = useState<string | null>(null);
  const [manualError, setManualError] = useState<string | null>(null);

  // Add primer form state
  const [newName, setNewName] = useState("");
  const [newSeq, setNewSeq] = useState("");
  const [addAutoBind, setAddAutoBind] = useState(true);
  const [selectedAddSiteIdx, setSelectedAddSiteIdx] = useState(0);
  const [newStrand, setNewStrand] = useState<1 | -1>(1);
  const [newTailLen, setNewTailLen] = useState("0");

  // Inline edit primer state
  const [editForm, setEditForm] = useState<EditPrimerFormState | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [editPasteHint, setEditPasteHint] = useState<string | null>(null);

  // Sync polymerase when defaultPolymerase changes in settings
  useEffect(() => {
    if (defaultPolymerase) {
      setPolymerase(defaultPolymerase);
    }
  }, [defaultPolymerase]);

  // Reset all transient state on construct switch
  useEffect(() => {
    setDesignedPairs(null);
    setDesignError(null);
    setShowAddForm(false);
    setEditForm(null);
    setEditError(null);
    setEditPasteHint(null);
    setPairFwdId("");
    setPairRevId("");
    setExpandedId(null);
    setPasteHint(null);
    setManualError(null);
    setShowAllFreezerHits(false);
    setShowAllFreezerAmplicons(false);
  }, [construct.id]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const startEditPrimer = useCallback(
    (primer: Primer) => {
      setShowAddForm(false);
      setEditError(null);
      setEditPasteHint(null);
      const cleanedSeq = cleanPastedDna(primer.sequence, true).sequence;
      const initialSites =
        isDna && cleanedSeq.length >= 6
          ? findPrimerBindingSites(construct, cleanedSeq, {
              ...hybParams,
              polymerase,
            })
          : [];
      const matchingIdx = initialSites.findIndex(
        (site) =>
          site.start === primer.start &&
          site.end === primer.end &&
          site.strand === primer.strand &&
          site.tailLength === (primer.tailLength ?? 0) &&
          (site.threePrimeTailLength ?? 0) ===
            (primer.threePrimeTailLength ?? 0) &&
          (site.bindingKind ?? "3prime") === (primer.bindingKind ?? "3prime")
      );
      setEditForm({
        id: primer.id,
        name: primer.name,
        sequence: primer.sequence,
        autoRebind: matchingIdx >= 0,
        selectedSiteIdx: matchingIdx >= 0 ? matchingIdx : 0,
        strand: primer.strand,
        tailLen: String(primer.tailLength ?? 0),
        color: primer.color ?? PRIMER_COLOR_SWATCHES[0],
        notes: primer.notes ?? "",
        originalStart: primer.start,
        originalEnd: primer.end,
        originalStrand: primer.strand,
        originalTailLength: primer.tailLength ?? 0,
        originalThreePrimeTailLength: primer.threePrimeTailLength ?? 0,
        originalBindingKind: primer.bindingKind,
        originalSequence: cleanedSeq,
      });
    },
    [construct, hybParams, isDna, polymerase]
  );

  // Handle double-click / inspectorFocus targeting a specific primer
  useEffect(() => {
    if (!inspectorFocus || inspectorFocus.kind !== "primer") return;
    if (lastHandledFocusSeqRef.current === inspectorFocus.seq) return;
    const target = construct.primers.find((pr) => pr.id === inspectorFocus.id);
    if (!target) return;

    lastHandledFocusSeqRef.current = inspectorFocus.seq;
    setExpandedId(target.id);
    if (inspectorFocus.mode === "edit") {
      startEditPrimer(target);
    }
    const cardEl = primerCardRefs.current.get(target.id);
    if (cardEl) {
      window.requestAnimationFrame(() => {
        cardEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
    onClearInspectorFocus?.();
  }, [
    inspectorFocus,
    construct.primers,
    startEditPrimer,
    onClearInspectorFocus,
  ]);

  // Compute live thermodynamics & secondary structures for all construct primers
  const analyzedPrimers = useMemo(() => {
    if (!isDna) return [];
    return construct.primers.map((primer) => {
      const annealSeq = getAnnealingSeq(primer);
      const tmAnneal = calculateTm(annealSeq, { polymerase });
      const hasAnyTail =
        (primer.tailLength ?? 0) > 0 || (primer.threePrimeTailLength ?? 0) > 0;
      const tmFull = hasAnyTail
        ? calculateTm(primer.sequence, { polymerase })
        : tmAnneal;
      const secondary = analyzeSecondaryStructure(primer.sequence, {
        polymerase,
      });
      return {
        primer,
        annealSeq,
        tmAnneal,
        tmFull,
        secondary,
      };
    });
  }, [construct.primers, polymerase, isDna]);

  // Auto-resolve pair for live Ta + Hetero-Dimer calculation.
  const fwdPrimers = useMemo(
    () => construct.primers.filter((pr) => pr.strand === 1),
    [construct.primers]
  );
  const revPrimers = useMemo(
    () => construct.primers.filter((pr) => pr.strand === -1),
    [construct.primers]
  );

  const selectedFwd = useMemo(
    () =>
      construct.primers.find((pr) => pr.id === pairFwdId) ??
      fwdPrimers[0] ??
      construct.primers[0] ??
      null,
    [construct.primers, pairFwdId, fwdPrimers]
  );

  const selectedRev = useMemo(
    () =>
      construct.primers.find((pr) => pr.id === pairRevId) ??
      revPrimers.find((pr) => pr.id !== selectedFwd?.id) ??
      construct.primers.find((pr) => pr.id !== selectedFwd?.id) ??
      null,
    [construct.primers, pairRevId, revPrimers, selectedFwd]
  );

  const pairAnalysis = useMemo(() => {
    if (!isDna || !selectedFwd || !selectedRev) return null;
    const ta = calculatePairTa(
      getAnnealingSeq(selectedFwd),
      getAnnealingSeq(selectedRev),
      polymerase
    );
    const heteroDimer = analyzeHeteroDimer(
      selectedFwd.sequence,
      selectedRev.sequence,
      { polymerase }
    );
    const isSelfPair = selectedFwd.id === selectedRev.id;
    const isSameStrand = !isSelfPair && selectedFwd.strand === selectedRev.strand;
    return { ta, heteroDimer, isSelfPair, isSameStrand };
  }, [selectedFwd, selectedRev, polymerase, isDna]);

  // Check My Freezer: honor user hybridization settings + polymerase
  const freezerScan = useMemo(() => {
    if (!isDna || !oligos || oligos.length === 0 || construct.sequence.length < 12) {
      return { hits: [], amplicons: [] };
    }
    return scanPrimerBindings(construct, oligos, {
      hybridization: hybParams,
      polymerase,
    });
  }, [construct, oligos, hybParams, polymerase, isDna]);

  const attachedSeqSet = useMemo(
    () => new Set(construct.primers.map((pr) => pr.sequence.toUpperCase())),
    [construct.primers]
  );

  // Add form cleaned sequence & live auto-binding detection
  const cleanedNewSeq = useMemo(() => cleanPastedDna(newSeq, true), [newSeq]);

  const addBindingSites = useMemo<DetectedBindingSite[]>(() => {
    if (!isDna || !showAddForm || cleanedNewSeq.sequence.length < 6) {
      return [];
    }
    return findPrimerBindingSites(construct, cleanedNewSeq.sequence, {
      ...hybParams,
      polymerase,
    });
  }, [isDna, showAddForm, construct, cleanedNewSeq.sequence, hybParams, polymerase]);

  const selectedAddSite = useMemo<DetectedBindingSite | null>(() => {
    if (!addAutoBind || addBindingSites.length === 0) return null;
    return (
      addBindingSites[Math.min(selectedAddSiteIdx, addBindingSites.length - 1)] ??
      null
    );
  }, [addAutoBind, addBindingSites, selectedAddSiteIdx]);

  // Live Tm preview for Add Primer form (auto-detected site OR manual tail)
  const addTmPreview = useMemo(() => {
    if (!isDna) return null;
    const fullSeq = cleanedNewSeq.sequence;
    if (fullSeq.length < 6) return null;

    if (selectedAddSite) {
      return {
        fullLength: fullSeq.length,
        tailLength: selectedAddSite.tailLength,
        annealTm: selectedAddSite.annealingTm,
        fullTm: selectedAddSite.fullTm,
        gcPercent: selectedAddSite.gcPercent,
      };
    }

    const parsedTail = addAutoBind ? 0 : Math.max(0, parseInt(newTailLen, 10) || 0);
    const clampedTail = Math.min(Math.max(0, fullSeq.length - 6), parsedTail);
    const annealSeq = fullSeq.slice(clampedTail);
    if (annealSeq.length < 6) return null;
    const annealTmRes = calculateTm(annealSeq, { polymerase });
    const fullTmRes =
      clampedTail > 0 ? calculateTm(fullSeq, { polymerase }) : annealTmRes;
    return {
      fullLength: fullSeq.length,
      tailLength: clampedTail,
      annealTm: annealTmRes.tm,
      fullTm: fullTmRes.tm,
      gcPercent: annealTmRes.gcPercent,
    };
  }, [
    isDna,
    cleanedNewSeq.sequence,
    selectedAddSite,
    addAutoBind,
    newTailLen,
    polymerase,
  ]);

  // Inline Edit form cleaned sequence & live auto-binding detection
  const cleanedEditSeq = useMemo(
    () => cleanPastedDna(editForm?.sequence ?? "", true),
    [editForm?.sequence]
  );

  const editBindingSites = useMemo<DetectedBindingSite[]>(() => {
    if (!isDna || !editForm || cleanedEditSeq.sequence.length < 6) {
      return [];
    }
    return findPrimerBindingSites(construct, cleanedEditSeq.sequence, {
      ...hybParams,
      polymerase,
    });
  }, [isDna, editForm, construct, cleanedEditSeq.sequence, hybParams, polymerase]);

  const selectedEditSite = useMemo<DetectedBindingSite | null>(() => {
    if (!editForm || !editForm.autoRebind || editBindingSites.length === 0) {
      return null;
    }
    return (
      editBindingSites[
        Math.min(editForm.selectedSiteIdx, editBindingSites.length - 1)
      ] ?? null
    );
  }, [editForm, editBindingSites]);

  // Live Tm preview for Inline Edit form
  const editTmPreview = useMemo(() => {
    if (!isDna || !editForm) return null;
    const fullSeq = cleanedEditSeq.sequence;
    if (fullSeq.length < 6) return null;

    if (selectedEditSite) {
      return {
        fullLength: fullSeq.length,
        tailLength: selectedEditSite.tailLength,
        annealTm: selectedEditSite.annealingTm,
        fullTm: selectedEditSite.fullTm,
        gcPercent: selectedEditSite.gcPercent,
      };
    }

    const unchangedSeq = fullSeq === editForm.originalSequence;
    const fallbackTail =
      editForm.autoRebind && unchangedSeq
        ? editForm.originalTailLength
        : editForm.autoRebind
          ? 0
          : Math.max(0, parseInt(editForm.tailLen, 10) || 0);
    const clampedTail = Math.min(Math.max(0, fullSeq.length - 6), fallbackTail);
    const fallbackThreeTail =
      unchangedSeq &&
      (editForm.autoRebind ||
        (editForm.strand === editForm.originalStrand &&
          clampedTail === editForm.originalTailLength))
        ? Math.min(
            Math.max(0, fullSeq.length - clampedTail - 6),
            editForm.originalThreePrimeTailLength
          )
        : 0;
    const annealSeq = fullSeq.slice(
      clampedTail,
      fallbackThreeTail > 0 ? fullSeq.length - fallbackThreeTail : undefined
    );
    if (annealSeq.length < 6) return null;
    const annealTmRes = calculateTm(annealSeq, { polymerase });
    const fullTmRes =
      clampedTail > 0 || fallbackThreeTail > 0
        ? calculateTm(fullSeq, { polymerase })
        : annealTmRes;
    return {
      fullLength: fullSeq.length,
      tailLength: clampedTail,
      annealTm: annealTmRes.tm,
      fullTm: fullTmRes.tm,
      gcPercent: annealTmRes.gcPercent,
    };
  }, [isDna, editForm, cleanedEditSeq.sequence, selectedEditSite, polymerase]);

  if (!isDna) {
    return (
      <NonDnaGuard construct={construct} panelName="Primers" theme={theme} />
    );
  }

  const handleAttachFreezerHit = (hit: PrimerBindingHit) => {
    const clean = hit.sequence.toUpperCase();
    if (attachedSeqSet.has(clean)) return;
    const tmRes = calculateTm(clean, { polymerase });
    const attached: Primer = {
      id: `primer-freezer-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      oligoId: hit.oligoId,
      name: hit.oligoName,
      sequence: clean,
      start: hit.start,
      end: hit.end,
      strand: hit.strand,
      tailLength: hit.tailLength > 0 ? hit.tailLength : undefined,
      threePrimeTailLength:
        (hit.threePrimeTailLength ?? 0) > 0
          ? hit.threePrimeTailLength
          : undefined,
      bindingKind:
        hit.bindingKind === "5prime_only" ? "5prime_only" : undefined,
      tm: Number(hit.annealingTm.toFixed(1)),
      tmFull: Number(tmRes.tm.toFixed(1)),
      gcPercent: Number(tmRes.gcPercent.toFixed(1)),
      notes:
        hit.notes ??
        (hit.mismatches > 0
          ? `Freezer match (${hit.mismatches} mm)`
          : "From lab oligo freezer"),
      color: "#14B8A6",
    };
    onAddPrimer(attached);
    onSelectRange(hit.start, hit.end);
  };

  const handleDesignForSelection = () => {
    setDesignError(null);
    const seqLen = construct.sequence.length;
    if (seqLen < 40) {
      setDesignError(
        "Construct sequence is too short (<40 bp) to design PCR primers."
      );
      return;
    }

    let targetStart: number;
    let targetEnd: number;

    if (selection && selection.end !== selection.start) {
      targetStart = selection.start;
      targetEnd = selection.end;
    } else {
      const cds = construct.features.find(
        (f) => f.type === "CDS" || f.type === "reporter"
      );
      if (cds) {
        const span = getFeatureSpan(cds, seqLen);
        targetStart = span.start;
        targetEnd = span.end;
      } else {
        targetStart = Math.floor(seqLen * 0.15);
        targetEnd = Math.min(
          seqLen,
          targetStart + Math.min(800, Math.floor(seqLen * 0.5))
        );
      }
    }

    try {
      const pairs = designPcrPrimers(construct, targetStart, targetEnd, {
        thermo: { polymerase },
        maxPairs: 4,
      });
      if (pairs.length === 0) {
        setDesignError(
          "No candidate primer pairs satisfied Tm/length criteria for this region."
        );
        setDesignedPairs(null);
      } else {
        setDesignedPairs(pairs);
      }
    } catch (err) {
      setDesignError(
        err instanceof Error ? err.message : "Failed to design PCR primers."
      );
      setDesignedPairs(null);
    }
  };

  // Batch-add both designed primers in ONE onUpdateConstruct call (single undo step!)
  const handleAcceptDesignedPair = (pair: PrimerPairResult) => {
    const ts = Date.now();
    const fwd: Primer = {
      id: `primer-fwd-${ts}`,
      name: pair.forward.name,
      sequence: pair.forward.sequence,
      start: pair.forward.start,
      end: pair.forward.end,
      strand: 1,
      tailLength: pair.forward.tailSequence.length || undefined,
      tm: pair.forward.annealingTm.tm,
      tmFull: pair.forward.fullTm.tm,
      gcPercent: pair.forward.annealingTm.gcPercent,
      notes: `PCR Forward (Ta ${pair.recommendedTa.toFixed(1)}°C, ${pair.ampliconLength} bp amplicon)`,
    };
    const rev: Primer = {
      id: `primer-rev-${ts + 1}`,
      name: pair.reverse.name,
      sequence: pair.reverse.sequence,
      start: pair.reverse.start,
      end: pair.reverse.end,
      strand: -1,
      tailLength: pair.reverse.tailSequence.length || undefined,
      tm: pair.reverse.annealingTm.tm,
      tmFull: pair.reverse.fullTm.tm,
      gcPercent: pair.reverse.annealingTm.gcPercent,
      notes: `PCR Reverse (Ta ${pair.recommendedTa.toFixed(1)}°C, ${pair.ampliconLength} bp amplicon)`,
    };
    onUpdateConstruct(
      {
        ...construct,
        primers: [...construct.primers, fwd, rev],
        metadata: {
          ...construct.metadata,
          updatedAt: new Date().toISOString(),
        },
      },
      `Add primer pair (${fwd.name} / ${rev.name})`
    );
    setPairFwdId(fwd.id);
    setPairRevId(rev.id);
    setDesignedPairs(null);
    onSelectRange(fwd.start, rev.end);
  };

  const openManualAdd = () => {
    setEditForm(null);
    setShowAddForm(true);
    setManualError(null);
    setPasteHint(null);
    setAddAutoBind(true);
    setSelectedAddSiteIdx(0);
    setNewStrand(1);
    setNewTailLen("0");
    setNewName(`Primer_${construct.primers.length + 1}`);
    const seqLen = construct.sequence.length;
    if (selection && selection.start !== selection.end && seqLen > 0) {
      let region = "";
      if (selection.end > selection.start) {
        const len = Math.min(30, selection.end - selection.start);
        region = construct.sequence.slice(selection.start, selection.start + len);
      } else if (construct.topology === "circular") {
        const wrapped =
          construct.sequence.slice(selection.start) +
          construct.sequence.slice(0, selection.end);
        region = wrapped.slice(0, Math.min(30, wrapped.length));
      }
      setNewSeq(region || "");
    } else {
      setNewSeq("");
    }
  };

  const handleToggleAddAutoBind = (nextAuto: boolean) => {
    if (!nextAuto && selectedAddSite) {
      setNewStrand(selectedAddSite.strand);
      setNewTailLen(String(selectedAddSite.tailLength));
    }
    setAddAutoBind(nextAuto);
    setManualError(null);
  };

  const handleSaveManualPrimer = (e: React.FormEvent) => {
    e.preventDefault();
    setManualError(null);
    const cleaned = cleanPastedDna(newSeq, true);
    const cleanSeq = cleaned.sequence;
    const resolvedName = newName.trim() || cleaned.extractedName || "";
    if (!resolvedName) {
      setManualError("Enter a primer name.");
      return;
    }
    if (cleanSeq.length < 6) {
      setManualError(
        `Primer sequence must contain at least 6 DNA bases (currently ${cleanSeq.length} nt).`
      );
      return;
    }

    let start: number;
    let end: number;
    let strand: 1 | -1;
    let tailLength: number;
    let threePrimeTailLength: number | undefined;
    let bindingKind: "3prime" | "5prime_only" | undefined;
    let tmVal: number;
    let tmFullVal: number;
    let gcPercentVal: number;

    if (addAutoBind) {
      if (!selectedAddSite) {
        setManualError(
          `No binding site matched current hybridization parameters (3' ≥ ${hybParams.min3PrimeMatch} bp, Tm ≥ ${hybParams.minTmC}°C). Adjust Hybridization Parameters above or switch to Manual placement.`
        );
        return;
      }
      start = selectedAddSite.start;
      end = selectedAddSite.end;
      strand = selectedAddSite.strand;
      tailLength = selectedAddSite.tailLength;
      threePrimeTailLength =
        selectedAddSite.threePrimeTailLength > 0
          ? selectedAddSite.threePrimeTailLength
          : undefined;
      bindingKind =
        selectedAddSite.bindingKind === "5prime_only"
          ? "5prime_only"
          : undefined;
      tmVal = Number(selectedAddSite.annealingTm.toFixed(1));
      tmFullVal = Number(selectedAddSite.fullTm.toFixed(1));
      gcPercentVal = Number(selectedAddSite.gcPercent.toFixed(1));
    } else {
      const parsedTail = Math.max(0, parseInt(newTailLen, 10) || 0);
      if (parsedTail > cleanSeq.length - 6) {
        setManualError(
          `5' tail (${parsedTail} nt) leaves fewer than 6 annealing bases.`
        );
        return;
      }
      tailLength = parsedTail;
      threePrimeTailLength = undefined;
      bindingKind = undefined;
      strand = newStrand;
      const anneal = cleanSeq.slice(tailLength);
      const coords = computeManualBindingCoords(
        construct,
        anneal,
        strand,
        selection ? selection.start : 0
      );
      start = coords.start;
      end = coords.end;
      const tmRes = calculateTm(anneal, { polymerase });
      const fullTmRes =
        tailLength > 0 ? calculateTm(cleanSeq, { polymerase }) : tmRes;
      tmVal = Number(tmRes.tm.toFixed(1));
      tmFullVal = Number(fullTmRes.tm.toFixed(1));
      gcPercentVal = Number(tmRes.gcPercent.toFixed(1));
    }

    const primer: Primer = {
      id: `primer-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: resolvedName,
      sequence: cleanSeq,
      start,
      end,
      strand,
      tailLength: tailLength > 0 ? tailLength : undefined,
      threePrimeTailLength,
      bindingKind,
      tm: tmVal,
      tmFull: tmFullVal,
      gcPercent: gcPercentVal,
    };

    onAddPrimer(primer);
    onSelectRange(start, end);
    setShowAddForm(false);
    setNewName("");
    setNewSeq("");
    setNewTailLen("0");
    setSelectedAddSiteIdx(0);
    setPasteHint(null);
    setManualError(null);
  };

  const handleToggleEditAutoRebind = (nextAuto: boolean) => {
    if (!editForm) return;
    setEditError(null);
    if (!nextAuto && selectedEditSite) {
      setEditForm({
        ...editForm,
        autoRebind: false,
        strand: selectedEditSite.strand,
        tailLen: String(selectedEditSite.tailLength),
      });
    } else {
      setEditForm({
        ...editForm,
        autoRebind: nextAuto,
        selectedSiteIdx: 0,
      });
    }
  };

  const handleSaveEditPrimer = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editForm) return;
    setEditError(null);

    const cleaned = cleanPastedDna(editForm.sequence, true);
    const cleanSeq = cleaned.sequence;
    const resolvedName = editForm.name.trim() || cleaned.extractedName || "";

    if (!resolvedName) {
      setEditError("Enter a primer name.");
      return;
    }
    if (cleanSeq.length < 6) {
      setEditError(
        `Primer sequence must contain at least 6 DNA bases (currently ${cleanSeq.length} nt).`
      );
      return;
    }

    let start: number;
    let end: number;
    let strand: 1 | -1;
    let tailLength: number;
    let threePrimeTailLength: number | undefined;
    let bindingKind: "3prime" | "5prime_only" | undefined;
    let tmVal: number;
    let tmFullVal: number;
    let gcPercentVal: number;

    if (editForm.autoRebind) {
      if (selectedEditSite) {
        start = selectedEditSite.start;
        end = selectedEditSite.end;
        strand = selectedEditSite.strand;
        tailLength = selectedEditSite.tailLength;
        threePrimeTailLength =
          selectedEditSite.threePrimeTailLength > 0
            ? selectedEditSite.threePrimeTailLength
            : undefined;
        bindingKind =
          selectedEditSite.bindingKind === "5prime_only"
            ? "5prime_only"
            : undefined;
        tmVal = Number(selectedEditSite.annealingTm.toFixed(1));
        tmFullVal = Number(selectedEditSite.fullTm.toFixed(1));
        gcPercentVal = Number(selectedEditSite.gcPercent.toFixed(1));
      } else if (cleanSeq === editForm.originalSequence) {
        // Metadata-only edit on an existing primer that doesn't match strict params
        start = editForm.originalStart;
        end = editForm.originalEnd;
        strand = editForm.originalStrand;
        tailLength = Math.min(
          Math.max(0, cleanSeq.length - 6),
          editForm.originalTailLength
        );
        const origTail3 = Math.min(
          Math.max(0, cleanSeq.length - tailLength - 6),
          editForm.originalThreePrimeTailLength
        );
        threePrimeTailLength = origTail3 > 0 ? origTail3 : undefined;
        bindingKind = editForm.originalBindingKind;
        const anneal = cleanSeq.slice(
          tailLength,
          origTail3 > 0 ? cleanSeq.length - origTail3 : undefined
        );
        const tmRes = calculateTm(anneal, { polymerase });
        const fullTmRes =
          tailLength > 0 || origTail3 > 0
            ? calculateTm(cleanSeq, { polymerase })
            : tmRes;
        tmVal = Number(tmRes.tm.toFixed(1));
        tmFullVal = Number(fullTmRes.tm.toFixed(1));
        gcPercentVal = Number(tmRes.gcPercent.toFixed(1));
      } else {
        setEditError(
          `No binding site matched current hybridization parameters (3' ≥ ${hybParams.min3PrimeMatch} bp, Tm ≥ ${hybParams.minTmC}°C). Adjust Hybridization Parameters above or switch to Manual placement.`
        );
        return;
      }
    } else {
      const parsedTail = Math.max(0, parseInt(editForm.tailLen, 10) || 0);
      if (parsedTail > cleanSeq.length - 6) {
        setEditError(
          `5' tail (${parsedTail} nt) leaves fewer than 6 annealing bases.`
        );
        return;
      }
      tailLength = parsedTail;
      strand = editForm.strand;
      const isMetadataOnlyManual =
        cleanSeq === editForm.originalSequence &&
        strand === editForm.originalStrand &&
        tailLength === editForm.originalTailLength;

      if (isMetadataOnlyManual) {
        start = editForm.originalStart;
        end = editForm.originalEnd;
        const origTail3 = Math.min(
          Math.max(0, cleanSeq.length - tailLength - 6),
          editForm.originalThreePrimeTailLength
        );
        threePrimeTailLength = origTail3 > 0 ? origTail3 : undefined;
        bindingKind = editForm.originalBindingKind;
        const anneal = cleanSeq.slice(
          tailLength,
          origTail3 > 0 ? cleanSeq.length - origTail3 : undefined
        );
        const tmRes = calculateTm(anneal, { polymerase });
        const fullTmRes =
          tailLength > 0 || origTail3 > 0
            ? calculateTm(cleanSeq, { polymerase })
            : tmRes;
        tmVal = Number(tmRes.tm.toFixed(1));
        tmFullVal = Number(fullTmRes.tm.toFixed(1));
        gcPercentVal = Number(tmRes.gcPercent.toFixed(1));
      } else {
        threePrimeTailLength = undefined;
        bindingKind = undefined;
        const anneal = cleanSeq.slice(tailLength);
        const coords = computeManualBindingCoords(
          construct,
          anneal,
          strand,
          editForm.originalStart
        );
        start = coords.start;
        end = coords.end;
        const tmRes = calculateTm(anneal, { polymerase });
        const fullTmRes =
          tailLength > 0 ? calculateTm(cleanSeq, { polymerase }) : tmRes;
        tmVal = Number(tmRes.tm.toFixed(1));
        tmFullVal = Number(fullTmRes.tm.toFixed(1));
        gcPercentVal = Number(tmRes.gcPercent.toFixed(1));
      }
    }

    const trimmedNotes = editForm.notes.trim();
    const updatedPrimers = construct.primers.map((pr) =>
      pr.id === editForm.id
        ? {
            ...pr,
            name: resolvedName,
            sequence: cleanSeq,
            start,
            end,
            strand,
            tailLength: tailLength > 0 ? tailLength : undefined,
            threePrimeTailLength,
            bindingKind,
            tm: tmVal,
            tmFull: tmFullVal,
            gcPercent: gcPercentVal,
            color: editForm.color || pr.color,
            notes: trimmedNotes || undefined,
          }
        : pr
    );

    onUpdateConstruct(
      {
        ...construct,
        primers: updatedPrimers,
        metadata: {
          ...construct.metadata,
          updatedAt: new Date().toISOString(),
        },
      },
      `Edit primer ${resolvedName}`
    );
    onSelectRange(start, end);
    setEditForm(null);
    setEditError(null);
    setEditPasteHint(null);
  };

  const handleDeletePrimer = (primerId: string) => {
    const target = construct.primers.find((pr) => pr.id === primerId);
    if (editForm?.id === primerId) {
      setEditForm(null);
      setEditError(null);
      setEditPasteHint(null);
    }
    onUpdateConstruct(
      {
        ...construct,
        primers: construct.primers.filter((pr) => pr.id !== primerId),
        metadata: {
          ...construct.metadata,
          updatedAt: new Date().toISOString(),
        },
      },
      `Remove primer ${target?.name ?? ""}`.trim()
    );
  };

  const handleExportOrders = () => {
    if (construct.primers.length === 0) return;
    const entries: PrimerOrderEntry[] = analyzedPrimers.map(
      ({ primer, tmAnneal }) => ({
        name: primer.name,
        sequence: primer.sequence,
        length: primer.sequence.length,
        scale: primer.sequence.length > 60 ? "100nm" : "25nm",
        purification: primer.sequence.length > 60 ? "PAGE" : "STD",
        tm: tmAnneal.tm,
        gcPercent: tmAnneal.gcPercent,
        notes: primer.notes,
      })
    );
    const content = exportPrimerOrder(entries, exportFormat);
    const fmt = EXPORT_FORMATS.find((f) => f.id === exportFormat);
    const safeName = construct.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    downloadTextFile(
      content,
      `${safeName}_primers_${exportFormat}.${fmt?.ext ?? "csv"}`,
      fmt?.ext === "tsv" ? "text/tab-separated-values" : "text/csv"
    );
  };

  const handleCopySeq = async (id: string, seq: string) => {
    await copyToClipboard(seq);
    setCopiedId(id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(
      () => setCopiedId((prev) => (prev === id ? null : prev)),
      1500
    );
  };

  const visibleFreezerAmplicons = showAllFreezerAmplicons
    ? freezerScan.amplicons
    : freezerScan.amplicons.slice(0, 4);
  const visibleFreezerHits = showAllFreezerHits
    ? freezerScan.hits
    : freezerScan.hits.slice(0, 8);

  const isDefaultHyb =
    hybParams.min3PrimeMatch ===
      DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min3PrimeMatch &&
    hybParams.allowSingleIsolatedMismatch ===
      DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.allowSingleIsolatedMismatch &&
    hybParams.minTmC === DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.minTmC &&
    hybParams.show5PrimeBindingSites ===
      DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.show5PrimeBindingSites &&
    hybParams.min5PrimeMatch ===
      DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min5PrimeMatch;

  return (
    <div className={`flex h-full flex-col ${p.root}`}>
      {/* Header, Polymerase Selector & Hybridization Parameters */}
      <div className={`border-b ${p.border} px-3 py-2.5 space-y-2`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Thermometer
              className={`h-3.5 w-3.5 shrink-0 ${
                p.isDark ? "text-teal-300" : "text-teal-700"
              }`}
            />
            <span className="truncate text-xs font-semibold tracking-tight">
              Primers
            </span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[11px] font-mono tabular-nums ${p.badgeNeutral}`}
            >
              {construct.primers.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleDesignForSelection}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonPrimary}`}
              title={
                selection
                  ? `Design PCR primers for ${selection.start + 1}..${selection.end}`
                  : "Design PCR primers for primary CDS / region"
              }
            >
              <Sparkles className="h-3 w-3" />
              Design
            </button>
            <button
              type="button"
              onClick={openManualAdd}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
            >
              <Plus className="h-3 w-3" />
              Add
            </button>
          </div>
        </div>

        {/* Stacked Polymerase Segmented Selector (crisp zero-wrap fit at 300–360px) */}
        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <span
              className={`inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider ${p.textMuted}`}
            >
              Polymerase &amp; Salt Model
              <MetricHelpPopover
                title="Owczarzy Tm, Ta & Secondary Structure"
                body={SCIENTIFIC_HELP.owczarzy}
                theme={theme}
              />
            </span>
          </div>
          <div className="grid grid-cols-4 gap-1">
            {POLYMERASES.map((pol) => (
              <button
                key={pol.id}
                type="button"
                onClick={() => setPolymerase(pol.id)}
                className={`rounded-md px-1.5 py-1 text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                  polymerase === pol.id ? p.chipActive : p.chipInactive
                }`}
              >
                {pol.label}
              </button>
            ))}
          </div>
        </div>

        {/* Collapsible Hybridization Parameters Bar & Drawer */}
        <div className={`rounded-md border ${p.border} ${p.surface}`}>
          <button
            type="button"
            aria-expanded={showHybDrawer}
            aria-controls="primer-hybridization-drawer"
            onClick={() => setShowHybDrawer((v) => !v)}
            className={`flex w-full items-center justify-between gap-1.5 rounded-md px-2 py-1.5 text-left transition-colors cursor-pointer ${p.surfaceHover}`}
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <SlidersHorizontal
                className={`h-3 w-3 shrink-0 ${
                  p.isDark ? "text-teal-300" : "text-teal-700"
                }`}
              />
              <span
                className={`truncate rounded px-1.5 py-0.5 font-mono text-[10px] leading-tight tabular-nums ${p.badgeNeutral}`}
                title={formatHybSummary(hybParams)}
              >
                {formatHybSummary(hybParams)}
              </span>
            </div>
            {showHybDrawer ? (
              <ChevronUp className={`h-3.5 w-3.5 shrink-0 ${p.textMuted}`} />
            ) : (
              <ChevronDown className={`h-3.5 w-3.5 shrink-0 ${p.textMuted}`} />
            )}
          </button>

          {showHybDrawer && (
            <div
              id="primer-hybridization-drawer"
              className={`border-t ${p.border} px-2.5 py-2 space-y-2 text-[11px]`}
            >
              <div className="flex items-center justify-between gap-2">
                <span
                  className={`inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider ${p.textMuted}`}
                >
                  Hybridization Parameters
                  <MetricHelpPopover
                    title="Primer Hybridization Algorithm"
                    body={HYBRIDIZATION_HELP_BODY}
                    theme={theme}
                  />
                </span>
                <button
                  type="button"
                  disabled={isDefaultHyb}
                  onClick={() =>
                    updateHybParams({ ...DEFAULT_PRIMER_HYBRIDIZATION_PARAMS })
                  }
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    isDefaultHyb
                      ? `${p.textMuted} opacity-50 cursor-default`
                      : `${p.buttonGhost} cursor-pointer`
                  }`}
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                  Reset Defaults
                </button>
              </div>

              {/* 1. Min 3' bases */}
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="hyb-min-3prime" className={p.textSecondary}>
                  Match at least
                </label>
                <div className="flex items-center gap-1.5 shrink-0">
                  <input
                    id="hyb-min-3prime"
                    type="number"
                    min={6}
                    max={30}
                    value={min3Draft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setMin3Draft(raw);
                      const parsed = parseInt(raw, 10);
                      if (Number.isFinite(parsed) && parsed >= 6 && parsed <= 30) {
                        updateHybParams({ ...hybParams, min3PrimeMatch: parsed });
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseInt(min3Draft, 10);
                      const clamped = Number.isFinite(parsed)
                        ? Math.max(6, Math.min(30, parsed))
                        : DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min3PrimeMatch;
                      setMin3Draft(String(clamped));
                      if (clamped !== hybParams.min3PrimeMatch) {
                        updateHybParams({ ...hybParams, min3PrimeMatch: clamped });
                      }
                    }}
                    className={`w-14 rounded px-1.5 py-0.5 text-center font-mono text-[11px] tabular-nums ${p.input}`}
                  />
                  <span className={p.textMuted}>bases at 3&prime; end</span>
                </div>
              </div>

              {/* 2. Single isolated mismatch */}
              <label
                htmlFor="hyb-allow-mm"
                className={`flex items-center justify-between gap-2 cursor-pointer ${p.textSecondary}`}
              >
                <span className="flex items-center gap-1.5">
                  <input
                    id="hyb-allow-mm"
                    type="checkbox"
                    checked={hybParams.allowSingleIsolatedMismatch}
                    onChange={(e) =>
                      updateHybParams({
                        ...hybParams,
                        allowSingleIsolatedMismatch: e.target.checked,
                      })
                    }
                    className="h-3.5 w-3.5 rounded accent-indigo-500 cursor-pointer"
                  />
                  <span>Allow a single isolated mismatch</span>
                </span>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] ${
                    hybParams.allowSingleIsolatedMismatch
                      ? p.chipActive
                      : p.badgeNeutral
                  }`}
                >
                  {hybParams.allowSingleIsolatedMismatch ? "Yes" : "No"}
                </span>
              </label>

              {/* 3. Require Tm */}
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="hyb-min-tm" className={p.textSecondary}>
                  Require Tm of at least
                </label>
                <div className="flex items-center gap-1.5 shrink-0">
                  <input
                    id="hyb-min-tm"
                    type="number"
                    min={0}
                    max={85}
                    value={minTmDraft}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setMinTmDraft(raw);
                      const parsed = parseInt(raw, 10);
                      if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 85) {
                        updateHybParams({ ...hybParams, minTmC: parsed });
                      }
                    }}
                    onBlur={() => {
                      const parsed = parseInt(minTmDraft, 10);
                      const clamped = Number.isFinite(parsed)
                        ? Math.max(0, Math.min(85, parsed))
                        : DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.minTmC;
                      setMinTmDraft(String(clamped));
                      if (clamped !== hybParams.minTmC) {
                        updateHybParams({ ...hybParams, minTmC: clamped });
                      }
                    }}
                    className={`w-14 rounded px-1.5 py-0.5 text-center font-mono text-[11px] tabular-nums ${p.input}`}
                  />
                  <span className={p.textMuted}>°C</span>
                </div>
              </div>

              {/* 4. 5'-only binding sites */}
              <div className="space-y-1.5 pt-0.5">
                <label
                  htmlFor="hyb-show-5prime"
                  className={`flex items-center gap-1.5 cursor-pointer ${p.textSecondary}`}
                >
                  <input
                    id="hyb-show-5prime"
                    type="checkbox"
                    checked={hybParams.show5PrimeBindingSites}
                    onChange={(e) =>
                      updateHybParams({
                        ...hybParams,
                        show5PrimeBindingSites: e.target.checked,
                      })
                    }
                    className="h-3.5 w-3.5 rounded accent-indigo-500 cursor-pointer"
                  />
                  <span>Show 5&prime;-only binding sites (no 3&prime; match)</span>
                </label>
                <div
                  className={`flex items-center justify-between gap-2 pl-5 ${
                    hybParams.show5PrimeBindingSites ? "" : "opacity-50"
                  }`}
                >
                  <label htmlFor="hyb-min-5prime" className={p.textMuted}>
                    Minimum 5&prime; match
                  </label>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className={p.textMuted}>&ge;</span>
                    <input
                      id="hyb-min-5prime"
                      type="number"
                      min={6}
                      max={40}
                      disabled={!hybParams.show5PrimeBindingSites}
                      value={min5Draft}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setMin5Draft(raw);
                        const parsed = parseInt(raw, 10);
                        if (
                          Number.isFinite(parsed) &&
                          parsed >= 6 &&
                          parsed <= 40
                        ) {
                          updateHybParams({
                            ...hybParams,
                            min5PrimeMatch: parsed,
                          });
                        }
                      }}
                      onBlur={() => {
                        const parsed = parseInt(min5Draft, 10);
                        const clamped = Number.isFinite(parsed)
                          ? Math.max(6, Math.min(40, parsed))
                          : DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min5PrimeMatch;
                        setMin5Draft(String(clamped));
                        if (clamped !== hybParams.min5PrimeMatch) {
                          updateHybParams({
                            ...hybParams,
                            min5PrimeMatch: clamped,
                          });
                        }
                      }}
                      className={`w-14 rounded px-1.5 py-0.5 text-center font-mono text-[11px] tabular-nums ${p.input}`}
                    />
                    <span className={p.textMuted}>bases at 5&prime; end</span>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Export IDT / Twist CSV Row */}
        {construct.primers.length > 0 && (
          <div className="flex items-center gap-1.5">
            <select
              value={exportFormat}
              aria-label="Primer export format"
              onChange={(e) =>
                setExportFormat(e.target.value as PrimerOrderFormat)
              }
              className={`min-w-0 flex-1 rounded-md px-2 py-1 text-[11px] ${p.input}`}
            >
              {EXPORT_FORMATS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={handleExportOrders}
              className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
            >
              <Download className="h-3 w-3" />
              Export CSV
            </button>
          </div>
        )}
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto">
        {/* Design Error */}
        {designError && (
          <div
            role="alert"
            className={`mx-3 mt-2.5 flex items-start justify-between gap-2 rounded-md border px-2.5 py-2 text-[11px] ${
              p.isDark
                ? "border-rose-500/30 bg-rose-500/10 text-rose-200"
                : "border-rose-300 bg-rose-50 text-rose-800"
            }`}
          >
            <span>{designError}</span>
            <button
              type="button"
              aria-label="Dismiss design error"
              onClick={() => setDesignError(null)}
              className="cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Designed PCR Primer Candidates */}
        {designedPairs && designedPairs.length > 0 && (
          <div className={`border-b ${p.border} ${p.surface} p-3 space-y-2`}>
            <div className="flex items-center justify-between">
              <span
                className={`text-[11px] font-semibold uppercase tracking-wider ${
                  p.isDark ? "text-indigo-300" : "text-indigo-700"
                }`}
              >
                Designed Primer Pairs ({designedPairs.length})
              </span>
              <button
                type="button"
                aria-label="Close designed pairs"
                onClick={() => setDesignedPairs(null)}
                className={`rounded p-0.5 cursor-pointer ${p.buttonGhost}`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            {designedPairs.map((pair, idx) => (
              <div
                key={idx}
                className={`rounded-lg border p-2.5 space-y-1.5 ${p.border} ${p.surfaceElevated}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-semibold">Pair #{idx + 1}</span>
                    <span
                      className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] tabular-nums ${
                        p.isDark
                          ? "bg-emerald-500/20 text-emerald-300"
                          : "bg-emerald-50 text-emerald-800"
                      }`}
                    >
                      Ta {pair.recommendedTa.toFixed(1)}°C
                    </span>
                    <span
                      className={`font-mono text-[11px] tabular-nums ${p.textMuted}`}
                    >
                      {pair.ampliconLength.toLocaleString()} bp
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleAcceptDesignedPair(pair)}
                    className={`rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonPrimary}`}
                  >
                    + Add Pair
                  </button>
                </div>

                <div className="space-y-1 font-mono text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`truncate ${
                        p.isDark ? "text-emerald-300" : "text-emerald-800"
                      }`}
                    >
                      F: {pair.forward.sequence}
                    </span>
                    <span className={`shrink-0 tabular-nums ${p.textMuted}`}>
                      {pair.forward.annealingTm.tm.toFixed(1)}°C ·{" "}
                      {pair.forward.annealingTm.gcPercent.toFixed(0)}%
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`truncate ${
                        p.isDark ? "text-amber-300" : "text-amber-800"
                      }`}
                    >
                      R: {pair.reverse.sequence}
                    </span>
                    <span className={`shrink-0 tabular-nums ${p.textMuted}`}>
                      {pair.reverse.annealingTm.tm.toFixed(1)}°C ·{" "}
                      {pair.reverse.annealingTm.gcPercent.toFixed(0)}%
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono tabular-nums ${severityBadgeClass(
                      pair.heteroDimer.severity,
                      p.isDark
                    )}`}
                  >
                    Dimer ΔG {pair.heteroDimer.deltaG.toFixed(1)} kcal/mol
                  </span>
                  <span className={`font-mono tabular-nums ${p.textMuted}`}>
                    Score {pair.score.toFixed(0)}/100
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Smart Auto-Binding Add Primer Form */}
        {showAddForm && (
          <form
            onSubmit={handleSaveManualPrimer}
            className={`border-b ${p.border} ${p.surface} p-3 space-y-2`}
          >
            <div className="flex items-center justify-between">
              <span
                className={`text-[11px] font-semibold uppercase tracking-wider ${
                  p.isDark ? "text-teal-300" : "text-teal-700"
                }`}
              >
                Add Primer
              </span>
              <button
                type="button"
                aria-label="Close add primer form"
                onClick={() => setShowAddForm(false)}
                className={`rounded p-0.5 cursor-pointer ${p.buttonGhost}`}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            {manualError && (
              <div
                role="alert"
                className={`rounded-md border px-2 py-1.5 text-[11px] ${
                  p.isDark
                    ? "border-rose-500/35 bg-rose-500/12 text-rose-200"
                    : "border-rose-300 bg-rose-50 text-rose-800"
                }`}
              >
                {manualError}
              </div>
            )}

            <div className="space-y-2">
              <div>
                <label
                  htmlFor="add-primer-name"
                  className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                >
                  Name
                </label>
                <input
                  id="add-primer-name"
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. eGFP_Fwd"
                  className={`w-full rounded-md px-2 py-1 text-xs ${p.input}`}
                />
              </div>

              <div>
                <label
                  htmlFor="add-primer-seq"
                  className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                >
                  Sequence (5&apos; → 3&apos;, FASTA/numbered auto-cleaned)
                </label>
                <textarea
                  id="add-primer-seq"
                  rows={2}
                  required
                  value={newSeq}
                  onChange={(e) => {
                    const val = e.target.value;
                    setNewSeq(val);
                    setSelectedAddSiteIdx(0);
                    setManualError(null);
                    const res = cleanPastedDna(val, true);
                    if (
                      res.hadFastaHeader &&
                      res.extractedName &&
                      (!newName.trim() || /^Primer_\d+$/.test(newName.trim()))
                    ) {
                      setNewName(res.extractedName);
                    }
                    if (res.strippedCount > 0 || res.hadFastaHeader) {
                      setPasteHint(
                        res.hadFastaHeader
                          ? `Cleaned FASTA header${
                              res.extractedName ? ` (${res.extractedName})` : ""
                            } & formatting`
                          : `Cleaned ${res.strippedCount} non-DNA char(s)`
                      );
                    } else {
                      setPasteHint(null);
                    }
                  }}
                  placeholder="ATGGTGAGCAAGGGCGAGGAG or >eGFP_F"
                  className={`w-full rounded-md px-2 py-1 font-mono text-xs ${p.input}`}
                />
                {pasteHint && (
                  <p
                    className={`mt-0.5 text-[11px] ${
                      p.isDark ? "text-cyan-300" : "text-cyan-700"
                    }`}
                  >
                    {pasteHint}
                  </p>
                )}
              </div>

              {/* Auto-detect binding site & 5' overhang toggle */}
              <label
                htmlFor="add-primer-autobind"
                className={`flex items-center gap-1.5 text-[11px] cursor-pointer ${p.textSecondary}`}
              >
                <input
                  id="add-primer-autobind"
                  type="checkbox"
                  checked={addAutoBind}
                  onChange={(e) => handleToggleAddAutoBind(e.target.checked)}
                  className="h-3.5 w-3.5 rounded accent-teal-500 cursor-pointer"
                />
                <span>Auto-detect binding site &amp; 5&prime; overhang</span>
              </label>

              {addAutoBind ? (
                <BindingSitesPreview
                  sites={addBindingSites}
                  selectedIndex={selectedAddSiteIdx}
                  onSelectIndex={setSelectedAddSiteIdx}
                  seqLength={cleanedNewSeq.sequence.length}
                  hybParams={hybParams}
                  palette={p}
                  onSwitchToManual={() => handleToggleAddAutoBind(false)}
                  onOpenHybDrawer={() => setShowHybDrawer(true)}
                />
              ) : (
                <div className="space-y-1.5">
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <span className={`mb-0.5 block text-[11px] ${p.textMuted}`}>
                        Strand
                      </span>
                      <div className="grid grid-cols-2 gap-1">
                        {([1, -1] as const).map((st) => (
                          <button
                            key={st}
                            type="button"
                            onClick={() => setNewStrand(st)}
                            className={`rounded-md py-1 text-[11px] font-mono cursor-pointer ${
                              newStrand === st ? p.chipActive : p.chipInactive
                            }`}
                          >
                            {st === 1 ? "Fwd (+1)" : "Rev (-1)"}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div>
                      <label
                        htmlFor="add-primer-tail"
                        className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                      >
                        5&apos; Tail (nt)
                      </label>
                      <input
                        id="add-primer-tail"
                        type="number"
                        min={0}
                        value={newTailLen}
                        onChange={(e) => {
                          setNewTailLen(e.target.value);
                          setManualError(null);
                        }}
                        className={`w-full rounded-md px-2 py-1 font-mono text-xs tabular-nums ${p.input}`}
                      />
                    </div>
                  </div>
                  <p className={`text-[11px] ${p.textMuted}`}>
                    Manual placement uses exact match on selected strand, or{" "}
                    {selection
                      ? `current selection (bp ${selection.start + 1})`
                      : "bp 1"}
                    .
                  </p>
                </div>
              )}
            </div>

            {addTmPreview && (
              <TmPreviewBar
                fullLength={addTmPreview.fullLength}
                annealTm={addTmPreview.annealTm}
                fullTm={addTmPreview.fullTm}
                gcPercent={addTmPreview.gcPercent}
                tailLength={addTmPreview.tailLength}
                palette={p}
              />
            )}

            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setShowAddForm(false)}
                className={`rounded-md px-2.5 py-1 text-[11px] cursor-pointer ${p.buttonSecondary}`}
              >
                Cancel
              </button>
              <button
                type="submit"
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium cursor-pointer ${p.buttonPrimary}`}
              >
                Add Primer
              </button>
            </div>
          </form>
        )}

        {/* Pair Ta & Hetero-Dimer Inspector */}
        {pairAnalysis && selectedFwd && selectedRev && (
          <div
            className={`border-b ${p.border} ${p.surface} px-3 py-2.5 space-y-2`}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className={`inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider ${p.textMuted}`}
              >
                Pair Ta &amp; Hetero-Dimer
              </span>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                  p.isDark
                    ? "bg-teal-500/20 text-teal-200 border border-teal-500/35"
                    : "bg-teal-50 text-teal-800 border border-teal-300"
                }`}
              >
                Ta {pairAnalysis.ta.recommendedTa.toFixed(1)}°C
              </span>
            </div>

            <div className="grid grid-cols-2 gap-1.5">
              <select
                aria-label="First primer in pair"
                value={selectedFwd.id}
                onChange={(e) => setPairFwdId(e.target.value)}
                className={`rounded-md px-2 py-1 text-[11px] ${p.input}`}
              >
                {construct.primers.map((pr) => (
                  <option
                    key={pr.id}
                    value={pr.id}
                    disabled={
                      construct.primers.length > 1 && pr.id === selectedRev.id
                    }
                  >
                    {pr.strand === 1 ? "→ " : "← "}
                    {pr.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Second primer in pair"
                value={selectedRev.id}
                onChange={(e) => setPairRevId(e.target.value)}
                className={`rounded-md px-2 py-1 text-[11px] ${p.input}`}
              >
                {construct.primers.map((pr) => (
                  <option
                    key={pr.id}
                    value={pr.id}
                    disabled={
                      construct.primers.length > 1 && pr.id === selectedFwd.id
                    }
                  >
                    {pr.strand === 1 ? "→ " : "← "}
                    {pr.name}
                  </option>
                ))}
              </select>
            </div>

            {(pairAnalysis.isSelfPair || pairAnalysis.isSameStrand) && (
              <p
                className={`flex items-center gap-1 text-[11px] font-medium ${
                  p.isDark ? "text-amber-300" : "text-amber-900"
                }`}
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {pairAnalysis.isSelfPair
                  ? "Same primer selected in both slots."
                  : `Both primers bind the ${
                      selectedFwd.strand === 1 ? "forward (+1)" : "reverse (-1)"
                    } strand — PCR requires opposing strands.`}
              </p>
            )}

            <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono tabular-nums">
              <span className={`rounded px-1.5 py-0.5 ${p.badgeNeutral}`}>
                ΔTm {pairAnalysis.ta.tmDiff.toFixed(1)}°C
              </span>
              <span
                className={`rounded px-1.5 py-0.5 ${severityBadgeClass(
                  pairAnalysis.heteroDimer.severity,
                  p.isDark
                )}`}
              >
                Dimer ΔG {pairAnalysis.heteroDimer.deltaG.toFixed(1)} kcal/mol
                {pairAnalysis.heteroDimer.involves3PrimeEnd ? " (3'!)" : ""}
              </span>
            </div>
            {pairAnalysis.ta.warnings.length > 0 && (
              <p
                className={`flex items-center gap-1 text-[11px] ${
                  p.isDark ? "text-amber-300" : "text-amber-900"
                }`}
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                {pairAnalysis.ta.warnings[0]}
              </p>
            )}
          </div>
        )}

        {/* Check My Freezer — Workspace Oligo Binding Scan & Predicted PCR Amplicons */}
        {oligos.length > 0 && (
          <div className={`border-b ${p.border} ${p.surface}`}>
            <button
              type="button"
              onClick={() => setShowFreezer((v) => !v)}
              className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition-colors cursor-pointer ${p.surfaceHover}`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <Snowflake
                  className={`h-3.5 w-3.5 shrink-0 ${
                    p.isDark ? "text-cyan-300" : "text-cyan-700"
                  }`}
                />
                <span className="text-[11px] font-semibold tracking-tight">
                  Check My Freezer
                </span>
                <span
                  className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums ${
                    freezerScan.hits.length > 0
                      ? p.isDark
                        ? "bg-cyan-500/20 text-cyan-200 border border-cyan-500/35"
                        : "bg-cyan-50 text-cyan-800 border border-cyan-300"
                      : p.badgeNeutral
                  }`}
                >
                  {freezerScan.hits.length} hit
                  {freezerScan.hits.length === 1 ? "" : "s"}
                </span>
              </div>
              {showFreezer ? (
                <ChevronUp className={`h-3.5 w-3.5 shrink-0 ${p.textMuted}`} />
              ) : (
                <ChevronDown className={`h-3.5 w-3.5 shrink-0 ${p.textMuted}`} />
              )}
            </button>

            {showFreezer && (
              <div className="px-3 pb-2.5 space-y-2">
                {freezerScan.hits.length === 0 ? (
                  <p className={`text-[11px] ${p.textMuted}`}>
                    None of your {oligos.length} freezer oligos bind{" "}
                    {construct.name} under current hybridization settings (3&prime;
                    &ge; {hybParams.min3PrimeMatch} bp, Tm &ge; {hybParams.minTmC}°C).
                  </p>
                ) : (
                  <>
                    {/* Predicted PCR Amplicons from existing freezer pairs */}
                    {freezerScan.amplicons.length > 0 && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between">
                          <span
                            className={`text-[11px] font-semibold uppercase tracking-wider ${p.textMuted}`}
                          >
                            Predicted PCR Products ({freezerScan.amplicons.length})
                          </span>
                          {freezerScan.amplicons.length > 4 && (
                            <button
                              type="button"
                              onClick={() =>
                                setShowAllFreezerAmplicons((v) => !v)
                              }
                              className={`text-[11px] cursor-pointer hover:underline ${
                                p.isDark ? "text-indigo-300" : "text-indigo-700"
                              }`}
                            >
                              {showAllFreezerAmplicons
                                ? "Show fewer"
                                : `Show all (${freezerScan.amplicons.length})`}
                            </button>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-1">
                          {visibleFreezerAmplicons.map((amp, idx) => (
                            <button
                              key={`${amp.fwd.oligoId}-${amp.rev.oligoId}-${idx}`}
                              type="button"
                              onClick={() =>
                                onSelectRange(amp.fwd.start, amp.rev.end)
                              }
                              className={`cg-press inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] tabular-nums cursor-pointer ${
                                p.isDark
                                  ? "border-emerald-500/35 bg-emerald-500/12 text-emerald-200 hover:bg-emerald-500/20"
                                  : "border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
                              }`}
                              title="Click to highlight predicted PCR amplicon on map"
                            >
                              <span>
                                {amp.fwd.oligoName} + {amp.rev.oligoName}
                              </span>
                              <span>→</span>
                              <strong>
                                {amp.ampliconLength.toLocaleString()} bp
                              </strong>
                              <span className="opacity-85">
                                · Ta {amp.taC.toFixed(1)}°C
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Matching Freezer Oligo Rows */}
                    <div className="space-y-1">
                      {visibleFreezerHits.map((hit, idx) => {
                        const alreadyAttached = attachedSeqSet.has(
                          hit.sequence.toUpperCase()
                        );
                        return (
                          <div
                            key={`${hit.oligoId}-${hit.start}-${idx}`}
                            role="button"
                            tabIndex={0}
                            onClick={() => onSelectRange(hit.start, hit.end)}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return;
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                onSelectRange(hit.start, hit.end);
                              }
                            }}
                            className={`flex items-center justify-between gap-2 rounded-md border px-2 py-1.5 cursor-pointer transition-colors ${p.border} ${p.surfaceElevated} ${p.surfaceHover}`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                {hit.strand === 1 ? (
                                  <ArrowRight
                                    className={`h-3 w-3 shrink-0 ${
                                      p.isDark
                                        ? "text-emerald-300"
                                        : "text-emerald-700"
                                    }`}
                                  />
                                ) : (
                                  <ArrowLeft
                                    className={`h-3 w-3 shrink-0 ${
                                      p.isDark
                                        ? "text-amber-300"
                                        : "text-amber-700"
                                    }`}
                                  />
                                )}
                                <span className="truncate text-[11px] font-semibold">
                                  {hit.oligoName}
                                </span>
                                <span
                                  className={`shrink-0 rounded px-1 py-0.5 font-mono text-[11px] leading-none tabular-nums ${
                                    hit.mismatches === 0
                                      ? p.isDark
                                        ? "bg-emerald-500/20 text-emerald-200"
                                        : "bg-emerald-50 text-emerald-800"
                                      : p.isDark
                                        ? "bg-amber-500/20 text-amber-200"
                                        : "bg-amber-50 text-amber-900"
                                  }`}
                                >
                                  {hit.mismatches} mm
                                </span>
                                {hit.bindingKind === "5prime_only" && (
                                  <span
                                    className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[10px] leading-none font-medium ${
                                      p.isDark
                                        ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                                        : "border-amber-300 bg-amber-50 text-amber-900"
                                    }`}
                                  >
                                    5&prime;-only
                                  </span>
                                )}
                              </div>
                              <div
                                className={`mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums ${p.textMuted}`}
                              >
                                <span>
                                  {hit.start + 1}..{hit.end}
                                </span>
                                <span
                                  className={
                                    p.isDark ? "text-teal-300" : "text-teal-800"
                                  }
                                >
                                  Tm {hit.annealingTm.toFixed(1)}°C
                                </span>
                                {hit.tailLength > 0 && (
                                  <span
                                    className={
                                      p.isDark
                                        ? "text-indigo-300"
                                        : "text-indigo-700"
                                    }
                                  >
                                    +{hit.tailLength} nt tail
                                  </span>
                                )}
                              </div>
                            </div>
                            <button
                              type="button"
                              disabled={alreadyAttached}
                              onClick={(e) => {
                                e.stopPropagation();
                                handleAttachFreezerHit(hit);
                              }}
                              className={`cg-press shrink-0 rounded px-2 py-0.5 text-[11px] font-medium ${
                                alreadyAttached
                                  ? `${p.badgeNeutral} opacity-60 cursor-default`
                                  : `${p.buttonPrimary} cursor-pointer`
                              }`}
                            >
                              {alreadyAttached ? "Attached" : "+ Attach"}
                            </button>
                          </div>
                        );
                      })}

                      {freezerScan.hits.length > 8 && (
                        <button
                          type="button"
                          onClick={() => setShowAllFreezerHits((v) => !v)}
                          className={`w-full rounded-md border py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                        >
                          {showAllFreezerHits
                            ? "Show fewer hits"
                            : `Show all ${freezerScan.hits.length} freezer hits (+${
                                freezerScan.hits.length - 8
                              } more)`}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {/* Primer List */}
        {analyzedPrimers.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className={`text-xs font-medium ${p.textSecondary}`}>
              No primers attached to this construct
            </p>
            <p className={`mt-1 text-[11px] ${p.textMuted}`}>
              Select a region and click &ldquo;Design&rdquo; for automatic
              SantaLucia/Owczarzy PCR primer design.
            </p>
          </div>
        ) : (
          <div className={`divide-y ${p.divider}`}>
            {analyzedPrimers.map(({ primer, tmAnneal, tmFull, secondary }) => {
              const isExpanded = expandedId === primer.id;
              const isEditing = editForm?.id === primer.id;
              const tail5Len = Math.max(0, primer.tailLength ?? 0);
              const tail3Len = Math.max(0, primer.threePrimeTailLength ?? 0);
              const hasTail = tail5Len > 0;
              const hasThreePrimeTail = tail3Len > 0;
              const hasAnyTail = hasTail || hasThreePrimeTail;
              const annealEndIdx = Math.max(
                tail5Len,
                primer.sequence.length - tail3Len
              );

              return (
                <div
                  key={primer.id}
                  ref={(el) => {
                    if (el) {
                      primerCardRefs.current.set(primer.id, el);
                    } else {
                      primerCardRefs.current.delete(primer.id);
                    }
                  }}
                  role={isEditing ? undefined : "button"}
                  tabIndex={isEditing ? undefined : 0}
                  onClick={
                    isEditing
                      ? undefined
                      : () => onSelectRange(primer.start, primer.end)
                  }
                  onKeyDown={
                    isEditing
                      ? undefined
                      : (e) => {
                          if (e.target !== e.currentTarget) return;
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onSelectRange(primer.start, primer.end);
                          }
                        }
                  }
                  className={`px-3 py-2.5 transition-colors ${
                    isEditing ? p.surface : `cursor-pointer ${p.surfaceHover}`
                  }`}
                >
                  {isEditing && editForm ? (
                    <form
                      onSubmit={handleSaveEditPrimer}
                      onClick={(e) => e.stopPropagation()}
                      className="space-y-2"
                    >
                      <div className="flex items-center justify-between">
                        <span
                          className={`text-[11px] font-semibold uppercase tracking-wider ${
                            p.isDark ? "text-teal-300" : "text-teal-700"
                          }`}
                        >
                          Edit Primer
                        </span>
                        <button
                          type="button"
                          aria-label={`Cancel editing ${primer.name}`}
                          onClick={() => {
                            setEditForm(null);
                            setEditError(null);
                            setEditPasteHint(null);
                          }}
                          className={`rounded p-0.5 cursor-pointer ${p.buttonGhost}`}
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {editError && (
                        <div
                          role="alert"
                          className={`rounded-md border px-2 py-1.5 text-[11px] ${
                            p.isDark
                              ? "border-rose-500/35 bg-rose-500/12 text-rose-200"
                              : "border-rose-300 bg-rose-50 text-rose-800"
                          }`}
                        >
                          {editError}
                        </div>
                      )}

                      <div>
                        <label
                          htmlFor={`edit-primer-name-${primer.id}`}
                          className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                        >
                          Name
                        </label>
                        <input
                          id={`edit-primer-name-${primer.id}`}
                          type="text"
                          required
                          value={editForm.name}
                          onChange={(e) =>
                            setEditForm({ ...editForm, name: e.target.value })
                          }
                          className={`w-full rounded-md px-2 py-1 text-xs ${p.input}`}
                        />
                      </div>

                      <div>
                        <label
                          htmlFor={`edit-primer-seq-${primer.id}`}
                          className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                        >
                          Sequence (5&apos; → 3&apos;, FASTA/numbered auto-cleaned)
                        </label>
                        <textarea
                          id={`edit-primer-seq-${primer.id}`}
                          rows={2}
                          required
                          value={editForm.sequence}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEditError(null);
                            const res = cleanPastedDna(val, true);
                            if (res.strippedCount > 0 || res.hadFastaHeader) {
                              setEditPasteHint(
                                res.hadFastaHeader
                                  ? `Cleaned FASTA header${
                                      res.extractedName
                                        ? ` (${res.extractedName})`
                                        : ""
                                    } & formatting`
                                  : `Cleaned ${res.strippedCount} non-DNA char(s)`
                              );
                            } else {
                              setEditPasteHint(null);
                            }
                            setEditForm({
                              ...editForm,
                              sequence: val,
                              selectedSiteIdx: 0,
                            });
                          }}
                          className={`w-full rounded-md px-2 py-1 font-mono text-xs ${p.input}`}
                        />
                        {editPasteHint && (
                          <p
                            className={`mt-0.5 text-[11px] ${
                              p.isDark ? "text-cyan-300" : "text-cyan-700"
                            }`}
                          >
                            {editPasteHint}
                          </p>
                        )}
                      </div>

                      {/* Auto-rebind toggle */}
                      <label
                        htmlFor={`edit-primer-autorebind-${primer.id}`}
                        className={`flex items-center gap-1.5 text-[11px] cursor-pointer ${p.textSecondary}`}
                      >
                        <input
                          id={`edit-primer-autorebind-${primer.id}`}
                          type="checkbox"
                          checked={editForm.autoRebind}
                          onChange={(e) =>
                            handleToggleEditAutoRebind(e.target.checked)
                          }
                          className="h-3.5 w-3.5 rounded accent-teal-500 cursor-pointer"
                        />
                        <span>Auto-rebind &amp; detect 5&prime; overhang</span>
                      </label>

                      {editForm.autoRebind ? (
                        <BindingSitesPreview
                          sites={editBindingSites}
                          selectedIndex={editForm.selectedSiteIdx}
                          onSelectIndex={(idx) =>
                            setEditForm({ ...editForm, selectedSiteIdx: idx })
                          }
                          seqLength={cleanedEditSeq.sequence.length}
                          hybParams={hybParams}
                          palette={p}
                          onSwitchToManual={() =>
                            handleToggleEditAutoRebind(false)
                          }
                          onOpenHybDrawer={() => setShowHybDrawer(true)}
                          preserveExistingNotice={
                            cleanedEditSeq.sequence === editForm.originalSequence
                              ? `Sequence unchanged — saving will preserve current coordinates (${editForm.originalStart + 1}..${editForm.originalEnd}).`
                              : undefined
                          }
                        />
                      ) : (
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <span
                              className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                            >
                              Strand
                            </span>
                            <div className="grid grid-cols-2 gap-1">
                              {([1, -1] as const).map((st) => (
                                <button
                                  key={st}
                                  type="button"
                                  onClick={() =>
                                    setEditForm({ ...editForm, strand: st })
                                  }
                                  className={`rounded-md py-1 text-[11px] font-mono cursor-pointer ${
                                    editForm.strand === st
                                      ? p.chipActive
                                      : p.chipInactive
                                  }`}
                                >
                                  {st === 1 ? "Fwd (+1)" : "Rev (-1)"}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div>
                            <label
                              htmlFor={`edit-primer-tail-${primer.id}`}
                              className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                            >
                              5&apos; Tail (nt)
                            </label>
                            <input
                              id={`edit-primer-tail-${primer.id}`}
                              type="number"
                              min={0}
                              value={editForm.tailLen}
                              onChange={(e) => {
                                setEditError(null);
                                setEditForm({
                                  ...editForm,
                                  tailLen: e.target.value,
                                });
                              }}
                              className={`w-full rounded-md px-2 py-1 font-mono text-xs tabular-nums ${p.input}`}
                            />
                          </div>
                        </div>
                      )}

                      {editTmPreview && (
                        <TmPreviewBar
                          fullLength={editTmPreview.fullLength}
                          annealTm={editTmPreview.annealTm}
                          fullTm={editTmPreview.fullTm}
                          gcPercent={editTmPreview.gcPercent}
                          tailLength={editTmPreview.tailLength}
                          palette={p}
                        />
                      )}

                      {/* Color Swatch Picker */}
                      <div>
                        <span
                          className={`mb-1 block text-[11px] ${p.textMuted}`}
                        >
                          Color
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {PRIMER_COLOR_SWATCHES.map((hex) => {
                            const selected =
                              editForm.color.toUpperCase() === hex;
                            return (
                              <button
                                key={hex}
                                type="button"
                                aria-label={`Select primer color ${hex}`}
                                aria-pressed={selected}
                                onClick={() =>
                                  setEditForm({ ...editForm, color: hex })
                                }
                                style={{ backgroundColor: hex }}
                                className={`h-5 w-5 rounded-full transition-transform cursor-pointer ${
                                  selected
                                    ? p.isDark
                                      ? "scale-110 ring-2 ring-white ring-offset-2 ring-offset-[#12151E]"
                                      : "scale-110 ring-2 ring-slate-900 ring-offset-2 ring-offset-slate-50"
                                    : "opacity-80 hover:opacity-100"
                                }`}
                              />
                            );
                          })}
                        </div>
                      </div>

                      {/* Notes Input */}
                      <div>
                        <label
                          htmlFor={`edit-primer-notes-${primer.id}`}
                          className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                        >
                          Notes
                        </label>
                        <input
                          id={`edit-primer-notes-${primer.id}`}
                          type="text"
                          value={editForm.notes}
                          onChange={(e) =>
                            setEditForm({ ...editForm, notes: e.target.value })
                          }
                          placeholder="Optional annealing, cloning, or tube notes..."
                          className={`w-full rounded-md px-2 py-1 text-xs ${p.input}`}
                        />
                      </div>

                      <div className="flex justify-end gap-1.5 pt-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            setEditForm(null);
                            setEditError(null);
                            setEditPasteHint(null);
                          }}
                          className={`rounded-md px-2.5 py-1 text-[11px] cursor-pointer ${p.buttonSecondary}`}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className={`rounded-md px-2.5 py-1 text-[11px] font-medium cursor-pointer ${p.buttonPrimary}`}
                        >
                          Save Changes
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            {primer.color && (
                              <span
                                aria-hidden="true"
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ backgroundColor: primer.color }}
                              />
                            )}
                            {primer.strand === 1 ? (
                              <ArrowRight
                                className={`h-3.5 w-3.5 shrink-0 ${
                                  p.isDark
                                    ? "text-emerald-300"
                                    : "text-emerald-700"
                                }`}
                              />
                            ) : (
                              <ArrowLeft
                                className={`h-3.5 w-3.5 shrink-0 ${
                                  p.isDark ? "text-amber-300" : "text-amber-700"
                                }`}
                              />
                            )}
                            <span className="truncate text-xs font-semibold">
                              {primer.name}
                            </span>
                            {primer.bindingKind === "5prime_only" && (
                              <span
                                className={`shrink-0 rounded border px-1 py-0.5 font-mono text-[10px] leading-none font-medium ${
                                  p.isDark
                                    ? "border-amber-500/40 bg-amber-500/15 text-amber-300"
                                    : "border-amber-300 bg-amber-50 text-amber-900"
                                }`}
                              >
                                5&prime;-only
                              </span>
                            )}
                            <span
                              className={`font-mono text-[11px] tabular-nums ${p.textMuted}`}
                            >
                              {primer.sequence.length} nt
                            </span>
                          </div>

                          <div
                            className={`mt-1 truncate font-mono text-[11px] tracking-wide ${p.textSecondary}`}
                          >
                            {hasAnyTail ? (
                              <>
                                {hasTail && (
                                  <span
                                    className={
                                      p.isDark
                                        ? "text-indigo-300 font-semibold"
                                        : "text-indigo-700 font-semibold"
                                    }
                                  >
                                    {primer.sequence.slice(0, tail5Len)}
                                  </span>
                                )}
                                <span>
                                  {primer.sequence.slice(tail5Len, annealEndIdx)}
                                </span>
                                {hasThreePrimeTail && (
                                  <span
                                    className={
                                      p.isDark
                                        ? "text-amber-300 font-semibold"
                                        : "text-amber-700 font-semibold"
                                    }
                                  >
                                    {primer.sequence.slice(annealEndIdx)}
                                  </span>
                                )}
                              </>
                            ) : (
                              primer.sequence
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            aria-label={`Copy ${primer.name} sequence`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCopySeq(primer.id, primer.sequence);
                            }}
                            className={`rounded p-1 cursor-pointer ${p.buttonGhost}`}
                            title="Copy 5'->3' sequence"
                          >
                            {copiedId === primer.id ? (
                              <Check
                                className={`h-3.5 w-3.5 ${
                                  p.isDark
                                    ? "text-emerald-300"
                                    : "text-emerald-700"
                                }`}
                              />
                            ) : (
                              <Copy className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            aria-label={`Edit primer ${primer.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              startEditPrimer(primer);
                            }}
                            className={`rounded p-1 cursor-pointer ${p.buttonGhost}`}
                            title="Edit primer"
                          >
                            <Edit3 className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Toggle secondary structure for ${primer.name}`}
                            aria-expanded={isExpanded}
                            onClick={(e) => {
                              e.stopPropagation();
                              setExpandedId(isExpanded ? null : primer.id);
                            }}
                            className={`rounded p-1 cursor-pointer ${p.buttonGhost}`}
                            title="Secondary structure details"
                          >
                            {isExpanded ? (
                              <ChevronUp className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove primer ${primer.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeletePrimer(primer.id);
                            }}
                            className={`rounded p-1 transition-colors cursor-pointer ${
                              p.isDark
                                ? "text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                                : "text-slate-600 hover:bg-rose-50 hover:text-rose-700"
                            }`}
                            title="Remove primer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Thermo & Secondary Structure Pills */}
                      <div className="mt-1.5 flex flex-wrap items-center gap-1 font-mono text-[11px] tabular-nums">
                        <span
                          className={`rounded px-1.5 py-0.5 font-semibold ${
                            p.isDark
                              ? "bg-indigo-500/20 text-indigo-200"
                              : "bg-indigo-50 text-indigo-800"
                          }`}
                        >
                          Tm {tmAnneal.tm.toFixed(1)}°C
                          {hasAnyTail ? ` (${tmFull.tm.toFixed(1)}°C full)` : ""}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 ${p.badgeNeutral}`}
                        >
                          GC {tmAnneal.gcPercent.toFixed(0)}%
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 ${severityBadgeClass(
                            secondary.hairpin.severity,
                            p.isDark
                          )}`}
                          title={`Hairpin Tm ${secondary.hairpin.tm.toFixed(1)}°C`}
                        >
                          HP {secondary.hairpin.deltaG.toFixed(1)}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 ${severityBadgeClass(
                            secondary.selfDimer.severity,
                            p.isDark
                          )}`}
                          title={
                            secondary.selfDimer.involves3PrimeEnd
                              ? "Self-dimer involves 3' end!"
                              : "Self-dimer ΔG (kcal/mol)"
                          }
                        >
                          SD {secondary.selfDimer.deltaG.toFixed(1)}
                          {secondary.selfDimer.involves3PrimeEnd ? " 3'!" : ""}
                        </span>
                        <span className={`ml-auto ${p.textMuted}`}>
                          {primer.start + 1}..{primer.end}
                        </span>
                      </div>

                      {/* Expandable ASCII Structure Diagram & Notes */}
                      {isExpanded && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          className={`mt-2 rounded-md border p-2 font-mono text-[11px] space-y-1.5 ${p.border} ${p.surface}`}
                        >
                          {primer.notes && (
                            <p
                              className={`font-sans text-[11px] ${p.textSecondary}`}
                            >
                              {primer.notes}
                            </p>
                          )}
                          <div className="flex flex-wrap justify-between gap-2 text-[11px]">
                            <span className={p.textMuted}>
                              MW {(tmFull.molecularWeightDa / 1000).toFixed(2)}{" "}
                              kDa
                            </span>
                            <span className={p.textMuted}>
                              GC Clamp: {tmAnneal.hasGcClamp ? "Yes" : "No"}
                            </span>
                            <span className={p.textMuted}>
                              ΔG {tmAnneal.deltaG.toFixed(1)} kcal/mol
                            </span>
                          </div>
                          {secondary.hairpin.alignmentDiagram && (
                            <div>
                              <div
                                className={`text-[11px] uppercase ${p.textMuted}`}
                              >
                                Hairpin (ΔG{" "}
                                {secondary.hairpin.deltaG.toFixed(1)} kcal/mol,
                                Tm {secondary.hairpin.tm.toFixed(1)}°C)
                              </div>
                              <pre className="mt-0.5 overflow-x-auto whitespace-pre text-[11px] leading-tight">
                                {secondary.hairpin.alignmentDiagram}
                              </pre>
                            </div>
                          )}
                          {secondary.selfDimer.alignmentDiagram && (
                            <div>
                              <div
                                className={`text-[11px] uppercase ${p.textMuted}`}
                              >
                                Self-Dimer (ΔG{" "}
                                {secondary.selfDimer.deltaG.toFixed(1)} kcal/mol)
                              </div>
                              <pre className="mt-0.5 overflow-x-auto whitespace-pre text-[11px] leading-tight">
                                {secondary.selfDimer.alignmentDiagram}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
