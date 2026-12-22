import React, { useEffect, useMemo, useRef, useState } from "react";
import { saveExportFile } from "../../lib/file-export";
import {
  type Construct,
  type Primer,
  type PrimerOrderEntry,
  type PrimerOrderFormat,
  type SecondaryStructureResult,
  type TmResult,
  analyzeSecondaryStructure,
  calculateTm,
  cleanPastedDna,
  exportPrimerOrder,
  normalizeOligoSequence,
  parseOligoTable,
  reverseComplement,
} from "@pstash/bio-core";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileSpreadsheet,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type { OligoLibraryPanelProps } from "./types";
import { getRailTheme } from "./themeClasses";

interface ComputedOligoMetrics {
  oligo: Primer;
  cleanSeq: string;
  tmResult: TmResult | null;
  hairpin: SecondaryStructureResult | null;
  selfDimer: SecondaryStructureResult | null;
  worstSeverity: SecondaryStructureResult["severity"];
  matchingConstructs: string[];
}

const SEVERITY_RANK: Record<SecondaryStructureResult["severity"], number> = {
  none: 0,
  low: 1,
  warning: 2,
  critical: 3,
};

function getWorstSeverity(
  hairpin: SecondaryStructureResult | null,
  selfDimer: SecondaryStructureResult | null,
): SecondaryStructureResult["severity"] {
  const h = hairpin?.severity ?? "none";
  const d = selfDimer?.severity ?? "none";
  return SEVERITY_RANK[h] >= SEVERITY_RANK[d] ? h : d;
}

function triggerTextDownload(content: string, filename: string, mimeType: string): void {
  void saveExportFile({ filename, content, mimeType });
}

function defaultScaleForLength(len: number): PrimerOrderEntry["scale"] {
  if (len > 60) return "100nm";
  return "25nm";
}

function defaultPurificationForLength(len: number): PrimerOrderEntry["purification"] {
  if (len > 60) return "PAGE";
  return "STD";
}

function createOligoId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 28);
  const rand = Math.random().toString(36).slice(2, 7);
  return `oligo-${slug || "primer"}-${Date.now().toString(36)}-${rand}`;
}

const EXPORT_OPTIONS: ReadonlyArray<{
  format: PrimerOrderFormat;
  label: string;
  sublabel: string;
  filename: string;
  mime: string;
}> = [
  {
    format: "idt_bulk_tsv",
    label: "IDT Bulk Input TSV",
    sublabel: ".tsv",
    filename: "pstash-oligos-idt.tsv",
    mime: "text/tab-separated-values;charset=utf-8",
  },
  {
    format: "idt_plate",
    label: "96-Well IDT Plate CSV",
    sublabel: "A1..H12",
    filename: "pstash-oligos-96well-idt.csv",
    mime: "text/csv;charset=utf-8",
  },
  {
    format: "twist_csv",
    label: "Twist Bioscience CSV",
    sublabel: ".csv",
    filename: "pstash-oligos-twist.csv",
    mime: "text/csv;charset=utf-8",
  },
  {
    format: "genscript_csv",
    label: "GenScript Order CSV",
    sublabel: ".csv",
    filename: "pstash-oligos-genscript.csv",
    mime: "text/csv;charset=utf-8",
  },
];

const POLYMERASE_SHORT_LABEL: Record<string, string> = {
  q5: "Q5",
  phusion: "Phusion",
  taq: "Taq",
  basic: "Basic",
};

const POLYMERASE_FULL_LABEL: Record<string, string> = {
  q5: "NEB Q5",
  phusion: "Phusion HF",
  taq: "Standard Taq",
  basic: "Basic Salt",
};

export const OligoLibraryPanel: React.FC<OligoLibraryPanelProps> = ({
  oligos,
  constructs,
  theme,
  defaultPolymerase = "q5",
  onAddOligo,
  onDeleteOligo,
  onOpenConstructByName,
  onOpenOrderPlanner,
}) => {
  const t = getRailTheme(theme);
  const polyShort = POLYMERASE_SHORT_LABEL[defaultPolymerase] ?? "Q5";
  const polyFull = POLYMERASE_FULL_LABEL[defaultPolymerase] ?? "NEB Q5";
  const [query, setQuery] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [newName, setNewName] = useState("");
  const [newSeq, setNewSeq] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const csvInputRef = useRef<HTMLInputElement | null>(null);

  // Close export dropdown on outside click / Escape
  useEffect(() => {
    if (!exportMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-oligo-export]")) return;
      setExportMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setExportMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [exportMenuOpen]);

  // Auto-clear transient toast banner
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(null), 3200);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  // Precompute construct search strings for fast oligo-to-construct binding badges
  const searchableConstructs = useMemo(() => {
    return constructs.map((c: Construct) => {
      const upper = c.sequence.toUpperCase();
      const searchSeq =
        c.topology === "circular" && upper.length > 0
          ? upper + upper.slice(0, Math.min(80, upper.length))
          : upper;
      const primerIdSet = new Set<string>();
      const primerSeqSet = new Set<string>();
      for (const p of c.primers) {
        if (p.oligoId) primerIdSet.add(p.oligoId);
        primerSeqSet.add(normalizeOligoSequence(p.sequence));
      }
      return {
        name: c.name,
        searchSeq,
        primerIdSet,
        primerSeqSet,
      };
    });
  }, [constructs]);

  // Compute live Polymerase Tm, GC%, secondary structures, and matching constructs
  const enrichedOligos = useMemo<ComputedOligoMetrics[]>(() => {
    return oligos.map((oligo) => {
      const cleanSeq = normalizeOligoSequence(oligo.sequence).replace(/[^ACGTURYSWKMBDHVN]/g, "");
      const hasValidSeq = cleanSeq.length >= 2;
      const tmResult = hasValidSeq
        ? calculateTm(cleanSeq, { polymerase: defaultPolymerase })
        : null;
      const sec =
        cleanSeq.length >= 6
          ? analyzeSecondaryStructure(cleanSeq, { polymerase: defaultPolymerase })
          : null;
      const hairpin = sec?.hairpin ?? null;
      const selfDimer = sec?.selfDimer ?? null;
      const worstSeverity = getWorstSeverity(hairpin, selfDimer);

      const anneal =
        oligo.tailLength && oligo.tailLength > 0 && oligo.tailLength < cleanSeq.length
          ? cleanSeq.slice(oligo.tailLength)
          : cleanSeq;
      const anchor = anneal.length >= 14 ? anneal : cleanSeq;
      const anchorRc = anchor.length >= 14 ? reverseComplement(anchor) : "";
      const threePrimeAnchor = cleanSeq.length >= 24 ? cleanSeq.slice(-18) : "";
      const threePrimeAnchorRc = threePrimeAnchor ? reverseComplement(threePrimeAnchor) : "";

      const matchingConstructs: string[] = [];
      for (const sc of searchableConstructs) {
        let matched =
          sc.primerIdSet.has(oligo.id) || (cleanSeq.length > 0 && sc.primerSeqSet.has(cleanSeq));
        if (!matched && anchor.length >= 14) {
          matched = sc.searchSeq.includes(anchor) || sc.searchSeq.includes(anchorRc);
        }
        if (!matched && threePrimeAnchor.length === 18) {
          matched =
            sc.searchSeq.includes(threePrimeAnchor) || sc.searchSeq.includes(threePrimeAnchorRc);
        }
        if (matched) {
          matchingConstructs.push(sc.name);
        }
      }

      return {
        oligo,
        cleanSeq,
        tmResult,
        hairpin,
        selfDimer,
        worstSeverity,
        matchingConstructs,
      };
    });
  }, [oligos, searchableConstructs, defaultPolymerase]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return enrichedOligos;
    return enrichedOligos.filter((item) => {
      if (item.oligo.name.toLowerCase().includes(q)) return true;
      if (item.cleanSeq.toLowerCase().includes(q)) return true;
      if (item.oligo.notes?.toLowerCase().includes(q)) return true;
      if (item.matchingConstructs.some((name) => name.toLowerCase().includes(q))) return true;
      return false;
    });
  }, [enrichedOligos, query]);

  // Live preview for the "+ Add Oligo" form (Smart DNA Paste Hygiene via cleanPastedDna)
  const cleanedNewResult = useMemo(() => cleanPastedDna(newSeq, true), [newSeq]);
  const cleanNewSeq = cleanedNewResult.sequence;
  const newPreview = useMemo(() => {
    if (cleanNewSeq.length < 4) return null;
    const tm = calculateTm(cleanNewSeq, { polymerase: defaultPolymerase });
    const sec =
      cleanNewSeq.length >= 6
        ? analyzeSecondaryStructure(cleanNewSeq, { polymerase: defaultPolymerase })
        : null;
    return {
      tm,
      hairpin: sec?.hairpin ?? null,
      selfDimer: sec?.selfDimer ?? null,
      worstSeverity: getWorstSeverity(sec?.hairpin ?? null, sec?.selfDimer ?? null),
    };
  }, [cleanNewSeq, defaultPolymerase]);

  const handleCopySequence = async (id: string, sequence: string) => {
    try {
      await navigator.clipboard.writeText(sequence);
      setCopiedId(id);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === id ? null : curr));
      }, 1500);
    } catch {
      setFeedback({ kind: "error", text: "Clipboard copy unavailable" });
    }
  };

  const handleAddSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = newName.trim() || cleanedNewResult.extractedName || "";
    if (!trimmedName || cleanNewSeq.length < 4) return;
    const tm = calculateTm(cleanNewSeq, { polymerase: defaultPolymerase });
    const primer: Primer = {
      id: createOligoId(trimmedName),
      name: trimmedName,
      sequence: cleanNewSeq,
      start: 0,
      end: cleanNewSeq.length,
      strand: 1,
      tm: tm.tm,
      tmFull: tm.tm,
      gcPercent: tm.gcPercent,
      ...(newNotes.trim() ? { notes: newNotes.trim() } : {}),
    };
    onAddOligo(primer);
    setNewName("");
    setNewSeq("");
    setNewNotes("");
    setShowAddForm(false);
    setFeedback({ kind: "ok", text: `Added ${trimmedName} (${cleanNewSeq.length} nt)` });
  };

  const handleImportCsv = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const rows = parseOligoTable(text);
      if (rows.length === 0) {
        setFeedback({
          kind: "error",
          text: "No valid Name/Sequence rows found in CSV/TSV",
        });
        return;
      }
      for (const row of rows) {
        const clean = normalizeOligoSequence(row.sequence).replace(/[^ACGTURYSWKMBDHVN]/g, "");
        if (!clean) continue;
        const tm =
          clean.length >= 2
            ? calculateTm(clean, { polymerase: defaultPolymerase })
            : null;
        const noteParts = [row.notes, row.boxLocation ? `Box: ${row.boxLocation}` : undefined].filter(
          Boolean,
        );
        const oligo: Primer = {
          id: createOligoId(row.name),
          name: row.name,
          sequence: clean,
          start: 0,
          end: clean.length,
          strand: 1,
          tm: tm?.tm ?? row.tm,
          tmFull: tm?.tm ?? row.tm,
          gcPercent: tm?.gcPercent,
          ...(noteParts.length > 0 ? { notes: noteParts.join(" · ") } : {}),
        };
        onAddOligo(oligo);
      }
      setFeedback({
        kind: "ok",
        text: `Imported ${rows.length} oligo${rows.length === 1 ? "" : "s"} from ${file.name}`,
      });
    } catch {
      setFeedback({ kind: "error", text: `Failed to read ${file.name}` });
    }
  };

  const buildOrderEntries = (): PrimerOrderEntry[] => {
    const source = filtered.length > 0 ? filtered : enrichedOligos;
    return source.map(({ oligo, cleanSeq, tmResult }) => ({
      name: oligo.name,
      sequence: cleanSeq,
      length: cleanSeq.length,
      scale: defaultScaleForLength(cleanSeq.length),
      purification: defaultPurificationForLength(cleanSeq.length),
      tm: tmResult?.tm ?? oligo.tm,
      gcPercent: tmResult?.gcPercent ?? oligo.gcPercent,
      notes: oligo.notes,
    }));
  };

  const handleExportOrder = (
    format: PrimerOrderFormat,
    filename: string,
    mime: string,
    label: string,
  ) => {
    const entries = buildOrderEntries();
    if (entries.length === 0) {
      setFeedback({ kind: "error", text: "No oligos to export" });
      setExportMenuOpen(false);
      return;
    }
    const content = exportPrimerOrder(entries, format);
    triggerTextDownload(content, filename, mime);
    setExportMenuOpen(false);
    setFeedback({ kind: "ok", text: `Exported ${entries.length} oligos (${label})` });
  };

  const handleCopyIdtTsv = async () => {
    const entries = buildOrderEntries();
    if (entries.length === 0) {
      setFeedback({ kind: "error", text: "No oligos to copy" });
      setExportMenuOpen(false);
      return;
    }
    const tsv = exportPrimerOrder(entries, "idt_bulk_tsv");
    try {
      await navigator.clipboard.writeText(tsv);
      setExportMenuOpen(false);
      setFeedback({ kind: "ok", text: `Copied ${entries.length} oligos as IDT TSV` });
    } catch {
      setFeedback({ kind: "error", text: "Clipboard copy unavailable" });
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <input
        ref={csvInputRef}
        type="file"
        accept=".csv,.tsv,.txt"
        onChange={handleImportCsv}
        className="hidden"
        aria-label="Import oligo CSV or TSV"
      />

      {/* Top Controls */}
      <div className={`shrink-0 space-y-2 border-b px-3 py-2.5 ${t.borderSubtle}`}>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowAddForm((prev) => !prev)}
            className={`inline-flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonPrimary}`}
          >
            {showAddForm ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
            <span>{showAddForm ? "Cancel" : "Add Oligo"}</span>
          </button>

          <button
            type="button"
            onClick={() => csvInputRef.current?.click()}
            title="Import oligos from CSV/TSV (IDT, Benchling, SnapGene, Twist)"
            className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonSecondary}`}
          >
            <Upload className="h-3.5 w-3.5" />
            <span>CSV</span>
          </button>

          {onOpenOrderPlanner && (
            <button
              type="button"
              onClick={onOpenOrderPlanner}
              title="Plan IDT / Twist orders (offline)"
              className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonSecondary}`}
            >
              <FileSpreadsheet className="h-3.5 w-3.5" />
              <span>Order Planner</span>
            </button>
          )}

          {/* Export Order Dropdown */}
          <div className="relative" data-oligo-export>
            <button
              type="button"
              onClick={() => setExportMenuOpen((prev) => !prev)}
              aria-expanded={exportMenuOpen}
              title="Export vendor primer order sheet"
              className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonSecondary}`}
            >
              <Download className="h-3.5 w-3.5" />
              <span>Order</span>
              <ChevronDown className="h-3 w-3 opacity-70" />
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                aria-label="Export oligo order formats"
                className={`absolute top-full right-0 z-30 mt-1 w-56 rounded-lg p-1 ${t.popoverBg}`}
              >
                <div
                  className={`px-2 py-1 text-[10px] font-semibold uppercase tracking-wider ${t.textMuted}`}
                >
                  Export Primer Order ({filtered.length})
                </div>
                {EXPORT_OPTIONS.map((opt) => (
                  <button
                    key={opt.format}
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      handleExportOrder(opt.format, opt.filename, opt.mime, opt.label)
                    }
                    className={`flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                      t.isDark
                        ? "text-slate-200 hover:bg-indigo-500/20 hover:text-white"
                        : "text-slate-700 hover:bg-indigo-50 hover:text-indigo-700"
                    }`}
                  >
                    <span className="truncate">{opt.label}</span>
                    <span className={`ml-2 shrink-0 font-mono text-[10px] ${t.textMuted}`}>
                      {opt.sublabel}
                    </span>
                  </button>
                ))}
                <div className={`my-1 border-t ${t.borderSubtle}`} />
                <button
                  type="button"
                  role="menuitem"
                  onClick={handleCopyIdtTsv}
                  className={`flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                    t.isDark
                      ? "text-cyan-300 hover:bg-cyan-500/15"
                      : "text-cyan-700 hover:bg-cyan-50"
                  }`}
                >
                  <Copy className="h-3 w-3" />
                  <span>Copy IDT Bulk TSV to Clipboard</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Transient Status Feedback */}
        {feedback && (
          <div
            className={`flex items-center justify-between rounded-md px-2.5 py-1.5 text-[11px] ${
              feedback.kind === "ok"
                ? t.isDark
                  ? "bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-400/25"
                  : "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200"
                : t.isDark
                  ? "bg-rose-500/15 text-rose-300 ring-1 ring-rose-400/25"
                  : "bg-rose-50 text-rose-700 ring-1 ring-rose-200"
            }`}
          >
            <span className="truncate">{feedback.text}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="ml-1.5 shrink-0 opacity-70 hover:opacity-100 cursor-pointer"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {/* Inline Quick "+ Add Oligo" Form with Instant Q5 Tm Preview */}
        {showAddForm && (
          <form
            onSubmit={handleAddSubmit}
            className={`space-y-2 rounded-lg border p-2.5 ${t.elevatedBg}`}
          >
            <div>
              <label className={`mb-1 block text-[10px] font-medium ${t.textMuted}`}>
                Oligo Name
              </label>
              <input
                type="text"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g. oCG_012_eGFP_F"
                required
                className={`w-full rounded-md border px-2 py-1 text-xs outline-none ${t.inputBg}`}
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className={`text-[10px] font-medium ${t.textMuted}`}>
                  Sequence (5&prime;&rarr;3&prime;)
                </label>
                <span className={`font-mono text-[10px] tabular-nums ${t.textMuted}`}>
                  {cleanNewSeq.length} nt
                </span>
              </div>
              <textarea
                rows={2}
                value={newSeq}
                onChange={(e) => {
                  const val = e.target.value;
                  setNewSeq(val);
                  const res = cleanPastedDna(val, true);
                  if (res.hadFastaHeader && res.extractedName && !newName.trim()) {
                    setNewName(res.extractedName);
                  }
                }}
                placeholder="ATGGTGAGCAAGGGCGAGGAG or >Primer_F\n5'-ATGGTG...-3'"
                required
                spellCheck={false}
                className={`w-full resize-none rounded-md border px-2 py-1 font-mono text-[11px] outline-none ${t.inputBg}`}
              />
              {(cleanedNewResult.strippedCount > 0 || cleanedNewResult.hadFastaHeader) && (
                <p className="mt-0.5 text-[10px] text-cyan-400">
                  Cleaned {cleanedNewResult.strippedCount} char(s)
                  {cleanedNewResult.hadFastaHeader ? " · FASTA header stripped" : ""}
                  {cleanedNewResult.convertedRnaU ? " · U→T" : ""}
                </p>
              )}
            </div>

            <input
              type="text"
              value={newNotes}
              onChange={(e) => setNewNotes(e.target.value)}
              placeholder="Notes / box location (optional)"
              className={`w-full rounded-md border px-2 py-1 text-[11px] outline-none ${t.inputBg}`}
            />

            {/* Instant Live Q5 Tm & Secondary Structure Preview */}
            {newPreview ? (
              <div
                className={`rounded-md border px-2 py-1.5 text-[11px] ${
                  t.isDark
                    ? "border-white/[0.08] bg-[#0B0D12]/80"
                    : "border-slate-200 bg-slate-50"
                }`}
              >
                <div className="flex items-center justify-between gap-2 font-mono tabular-nums">
                  <span className={t.isDark ? "text-cyan-300" : "text-cyan-800"}>
                    {polyShort} Tm {newPreview.tm.tm.toFixed(1)}°C
                  </span>
                  <span className={t.textSecondary}>
                    GC {newPreview.tm.gcPercent.toFixed(0)}%
                  </span>
                  <span
                    className={
                      newPreview.worstSeverity === "critical"
                        ? "text-rose-400"
                        : newPreview.worstSeverity === "warning"
                          ? "text-amber-400"
                          : t.isDark
                            ? "text-emerald-400"
                            : "text-emerald-600"
                    }
                  >
                    {newPreview.worstSeverity === "critical"
                      ? "3' Dimer!"
                      : newPreview.worstSeverity === "warning"
                        ? "Struct warn"
                        : "Clean"}
                  </span>
                </div>
                <div className={`mt-1 flex items-center justify-between text-[10px] ${t.textMuted}`}>
                  <span className="font-mono tabular-nums">
                    Hairpin ΔG {newPreview.hairpin ? newPreview.hairpin.deltaG.toFixed(1) : "0.0"} ·
                    Dimer ΔG {newPreview.selfDimer ? newPreview.selfDimer.deltaG.toFixed(1) : "0.0"}
                  </span>
                  <span>{newPreview.tm.hasGcClamp ? "GC clamp ✓" : "No GC clamp"}</span>
                </div>
              </div>
            ) : (
              <p className={`text-[11px] ${t.textMuted}`}>
                Enter ≥4 bases for live {polyFull} Tm &amp; dimer analysis.
              </p>
            )}

            <button
              type="submit"
              disabled={!newName.trim() || cleanNewSeq.length < 4}
              className={`w-full rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 ${t.buttonPrimary}`}
            >
              Save to Oligo Library
            </button>
          </form>
        )}

        {/* Search Input */}
        <div className="relative">
          <Search
            className={`pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 ${t.textMuted}`}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search oligos, sequences, constructs..."
            aria-label="Search oligos"
            className={`w-full rounded-md border py-1.5 pr-7 pl-8 text-xs outline-none transition-colors ${t.inputBg}`}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear oligo search"
              className={`absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 cursor-pointer ${t.buttonGhost}`}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Oligo Inventory List */}
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {oligos.length === 0 ? (
          <div
            className={`mt-4 flex flex-col items-center justify-center rounded-lg border border-dashed px-4 py-8 text-center ${
              t.isDark
                ? "border-white/10 bg-white/[0.015]"
                : "border-slate-300 bg-white/60"
            }`}
          >
            <FileSpreadsheet className={`mb-2.5 h-7 w-7 ${t.textMuted}`} />
            <p className={`text-xs font-medium ${t.textPrimary}`}>No oligos in library</p>
            <p className={`mt-1 text-[11px] leading-relaxed ${t.textMuted}`}>
              Add primers manually, import IDT/Benchling CSV/TSV sheets, or design primers in a
              cloning wizard.
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-3 py-8 text-center">
            <p className={`text-xs ${t.textMuted}`}>No oligos match &ldquo;{query}&rdquo;</p>
          </div>
        ) : (
          <ul className="space-y-1.5">
            {filtered.map(
              ({
                oligo,
                cleanSeq,
                tmResult,
                hairpin,
                selfDimer,
                worstSeverity,
                matchingConstructs,
              }) => {
                const isExpanded = expandedId === oligo.id;
                const isCopied = copiedId === oligo.id;
                const tmDisplay = tmResult ? tmResult.tm : oligo.tm;
                const gcDisplay = tmResult ? tmResult.gcPercent : oligo.gcPercent;

                const warningTooltip = [
                  hairpin
                    ? `Hairpin: ΔG ${hairpin.deltaG.toFixed(1)} kcal/mol, Tm ${hairpin.tm.toFixed(1)}°C (${hairpin.severity})`
                    : null,
                  selfDimer
                    ? `Self-dimer: ΔG ${selfDimer.deltaG.toFixed(1)} kcal/mol, Tm ${selfDimer.tm.toFixed(1)}°C${selfDimer.involves3PrimeEnd ? " [3' extendable]" : ""} (${selfDimer.severity})`
                    : null,
                ]
                  .filter(Boolean)
                  .join("\n");

                return (
                  <li
                    key={oligo.id}
                    className={`group rounded-lg border px-2.5 py-2 transition-colors ${t.cardBg} ${t.cardBgHover}`}
                  >
                    {/* Header Row */}
                    <div className="flex items-start justify-between gap-1.5">
                      <button
                        type="button"
                        onClick={() => setExpandedId(isExpanded ? null : oligo.id)}
                        className="flex min-w-0 items-center gap-1 text-left cursor-pointer"
                      >
                        {isExpanded ? (
                          <ChevronDown className={`h-3 w-3 shrink-0 ${t.textMuted}`} />
                        ) : (
                          <ChevronRight className={`h-3 w-3 shrink-0 ${t.textMuted}`} />
                        )}
                        <span
                          title={oligo.name}
                          className={`truncate text-xs font-medium ${t.textPrimary}`}
                        >
                          {oligo.name}
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-1">
                        {/* Dimer / Hairpin Status Badge */}
                        <button
                          type="button"
                          onClick={() => setExpandedId(isExpanded ? null : oligo.id)}
                          title={warningTooltip || "Secondary structure status"}
                          className="inline-flex items-center cursor-pointer"
                        >
                          {worstSeverity === "critical" ? (
                            <span
                              className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                                t.isDark
                                  ? "bg-rose-500/20 text-rose-300 ring-1 ring-rose-400/35"
                                  : "bg-rose-50 text-rose-800 ring-1 ring-rose-300"
                              }`}
                            >
                              <ShieldAlert className="h-3 w-3" />
                              <span>{selfDimer?.involves3PrimeEnd ? "3' Dimer" : "Struct"}</span>
                            </span>
                          ) : worstSeverity === "warning" ? (
                            <span
                              className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-semibold ${
                                t.isDark
                                  ? "bg-amber-500/20 text-amber-300 ring-1 ring-amber-400/35"
                                  : "bg-amber-50 text-amber-800 ring-1 ring-amber-300"
                              }`}
                            >
                              <AlertTriangle className="h-3 w-3" />
                              <span>Dimer</span>
                            </span>
                          ) : (
                            <ShieldCheck
                              className={`h-3.5 w-3.5 ${
                                t.isDark ? "text-emerald-400/80" : "text-emerald-700"
                              }`}
                            />
                          )}
                        </button>

                        {confirmDeleteId === oligo.id ? (
                          <div className="flex items-center gap-0.5">
                            <button
                              type="button"
                              title={`Confirm delete ${oligo.name}`}
                              aria-label={`Confirm delete ${oligo.name}`}
                              onClick={() => {
                                setConfirmDeleteId(null);
                                onDeleteOligo(oligo.id);
                              }}
                              className="rounded bg-rose-600 p-0.5 text-white hover:bg-rose-500 cursor-pointer"
                            >
                              <Check className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              title="Cancel delete"
                              aria-label="Cancel delete oligo"
                              onClick={() => setConfirmDeleteId(null)}
                              className={`rounded p-0.5 cursor-pointer ${t.buttonGhost}`}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(oligo.id)}
                            title={`Delete ${oligo.name}`}
                            aria-label={`Delete ${oligo.name}`}
                            className={`rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 cursor-pointer ${
                              t.isDark
                                ? "text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                                : "text-slate-500 hover:bg-rose-50 hover:text-rose-700"
                            }`}
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Sequence Strip with 1-Click Copy */}
                    <div
                      className={`mt-1.5 flex items-center justify-between gap-1 rounded px-1.5 py-1 ${
                        t.isDark ? "bg-[#0B0D12]/80" : "bg-slate-100/90"
                      }`}
                    >
                      <code
                        title={cleanSeq}
                        className={`min-w-0 truncate font-mono text-[10.5px] tracking-tight ${
                          t.isDark ? "text-slate-200" : "text-slate-800"
                        }`}
                      >
                        {cleanSeq}
                      </code>
                      <button
                        type="button"
                        onClick={() => handleCopySequence(oligo.id, cleanSeq)}
                        title="Copy 5'→3' sequence"
                        aria-label={`Copy sequence of ${oligo.name}`}
                        className={`shrink-0 rounded p-0.5 transition-colors cursor-pointer ${
                          isCopied
                            ? "text-emerald-400"
                            : t.buttonGhost
                        }`}
                      >
                        {isCopied ? (
                          <Check className="h-3 w-3" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                      </button>
                    </div>

                    {/* Live Polymerase Tm, GC%, Length Row */}
                    <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                      <span className={t.textMuted}>{cleanSeq.length} nt</span>
                      <div className="flex items-center gap-2">
                        <span
                          title={`${polyFull} Melting Temperature (SantaLucia + Owczarzy)`}
                          className={
                            t.isDark ? "text-cyan-300 font-medium" : "text-cyan-800 font-medium"
                          }
                        >
                          {polyShort} {tmDisplay !== undefined ? `${tmDisplay.toFixed(1)}°C` : "—"}
                        </span>
                        <span className={t.textSecondary}>
                          GC {gcDisplay !== undefined ? `${gcDisplay.toFixed(0)}%` : "—"}
                        </span>
                      </div>
                    </div>

                    {/* Matching Construct Badges */}
                    {matchingConstructs.length > 0 && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1">
                        {matchingConstructs.slice(0, 4).map((constructName) => (
                          <button
                            key={constructName}
                            type="button"
                            onClick={() => onOpenConstructByName(constructName)}
                            title={`Jump to ${constructName}`}
                            className={`inline-flex items-center rounded px-1.5 py-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                              t.isDark
                                ? "bg-indigo-500/15 text-indigo-300 ring-1 ring-inset ring-indigo-400/25 hover:bg-indigo-500/25"
                                : "bg-indigo-50 text-indigo-700 ring-1 ring-inset ring-indigo-200 hover:bg-indigo-100"
                            }`}
                          >
                            {constructName}
                          </button>
                        ))}
                        {matchingConstructs.length > 4 && (
                          <span className={`font-mono text-[10px] ${t.textMuted}`}>
                            +{matchingConstructs.length - 4}
                          </span>
                        )}
                      </div>
                    )}

                    {/* Expandable Secondary Structure & Biophysical Drawer */}
                    {isExpanded && tmResult && (
                      <div
                        className={`mt-2 space-y-1.5 border-t pt-2 text-[10.5px] ${t.borderSubtle}`}
                      >
                        <div className="grid grid-cols-2 gap-x-2 gap-y-1 font-mono tabular-nums">
                          <span className={t.textMuted}>
                            Hairpin:{" "}
                            <strong className={t.textPrimary}>
                              {hairpin ? `${hairpin.deltaG.toFixed(1)} kcal` : "—"}
                            </strong>
                          </span>
                          <span className={t.textMuted}>
                            Dimer:{" "}
                            <strong className={t.textPrimary}>
                              {selfDimer ? `${selfDimer.deltaG.toFixed(1)} kcal` : "—"}
                            </strong>
                          </span>
                          <span className={t.textMuted}>
                            MW:{" "}
                            <strong className={t.textPrimary}>
                              {(tmResult.molecularWeightDa / 1000).toFixed(2)} kDa
                            </strong>
                          </span>
                          <span className={t.textMuted}>
                            3&prime; GC:{" "}
                            <strong className={t.textPrimary}>
                              {tmResult.hasGcClamp ? "Clamp ✓" : "Weak"}
                            </strong>
                          </span>
                        </div>
                        {oligo.notes && (
                          <p className={`text-[10.5px] leading-snug ${t.textSecondary}`}>
                            {oligo.notes}
                          </p>
                        )}
                        {selfDimer &&
                          (selfDimer.severity === "warning" ||
                            selfDimer.severity === "critical") &&
                          selfDimer.alignmentDiagram && (
                            <pre
                              className={`overflow-x-auto rounded p-1.5 font-mono text-[9.5px] leading-tight ${
                                t.isDark
                                  ? "bg-[#0B0D12] text-rose-200"
                                  : "bg-rose-50 text-rose-900"
                              }`}
                            >
                              {selfDimer.alignmentDiagram}
                            </pre>
                          )}
                      </div>
                    )}
                  </li>
                );
              },
            )}
          </ul>
        )}
      </div>

      {/* Footer Summary */}
      <div
        className={`shrink-0 border-t px-3 py-1.5 text-[11px] flex items-center justify-between ${t.borderSubtle} ${t.textMuted}`}
      >
        <span>{polyFull} · SantaLucia/Owczarzy</span>
        <span className="font-mono tabular-nums">
          {filtered.length}/{oligos.length} oligos
        </span>
      </div>
    </div>
  );
};
