import React, { useEffect, useMemo, useRef, useState } from "react";
import { saveExportFile } from "../../lib/file-export";
import {
  analyzeSecondaryStructure,
  cleanPastedDna,
  exportPrimerOrder,
  type CloningPart,
  type Construct,
  type Feature,
  type PolymeraseId,
  type Primer,
  type PrimerOrderEntry,
  type PrimerOrderFormat,
  type SecondaryStructureResult,
  type TargetOrganism,
} from "@pstash/bio-core";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileText,
  Info,
  Terminal,
} from "lucide-react";
import {
  copyToClipboard,
  getFeatureSpan as panelGetFeatureSpan,
  isDnaConstruct,
} from "../panels/panelTheme";
import { MetricHelpPopover, SCIENTIFIC_HELP } from "../panels/MetricHelpPopover";

export { isDnaConstruct };

export interface WizardThemeTokens {
  isDark: boolean;
  modalBg: string;
  surface: string;
  surfaceSubtle: string;
  surfaceElevated: string;
  border: string;
  borderStrong: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  input: string;
  select: string;
  buttonSecondary: string;
  buttonGhost: string;
  pillIdle: string;
  pillActive: string;
  tableHeader: string;
  tableRowHover: string;
  cliBar: string;
}

export function getWizardTheme(theme: "dark" | "light"): WizardThemeTokens {
  const isDark = theme === "dark";
  return {
    isDark,
    modalBg: isDark
      ? "bg-[#0B0D12]/95 text-slate-100 border-white/10"
      : "bg-white/95 text-slate-900 border-slate-200",
    surface: isDark
      ? "bg-[#12151E] border-white/10"
      : "bg-slate-50/80 border-slate-200",
    surfaceSubtle: isDark
      ? "bg-[#161A25] border-white/8"
      : "bg-white border-slate-200",
    surfaceElevated: isDark
      ? "bg-[#1A1E2B] border-white/12"
      : "bg-white border-slate-200 shadow-xs",
    border: isDark ? "border-white/10" : "border-slate-200",
    borderStrong: isDark ? "border-white/20" : "border-slate-300",
    textPrimary: isDark ? "text-slate-100" : "text-slate-900",
    textSecondary: isDark ? "text-slate-300" : "text-slate-700",
    textMuted: isDark ? "text-slate-400" : "text-slate-600",
    input: isDark
      ? "bg-[#0B0D12] border-white/12 text-slate-100 placeholder:text-slate-400 focus:border-indigo-400/70 focus:ring-2 focus:ring-indigo-500/20"
      : "bg-white border-slate-300 text-slate-900 placeholder:text-slate-500 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-500/15",
    select: isDark
      ? "bg-[#0B0D12] border-white/12 text-slate-100 focus:border-indigo-400/70 focus:ring-2 focus:ring-indigo-500/20"
      : "bg-white border-slate-300 text-slate-900 focus:border-indigo-600 focus:ring-2 focus:ring-indigo-500/15",
    buttonSecondary: isDark
      ? "bg-white/[0.05] hover:bg-white/[0.09] text-slate-200 border-white/12"
      : "bg-white hover:bg-slate-50 text-slate-700 border-slate-200 shadow-2xs",
    buttonGhost: isDark
      ? "hover:bg-white/[0.06] text-slate-400 hover:text-slate-100"
      : "hover:bg-slate-100 text-slate-600 hover:text-slate-900",
    pillIdle: isDark
      ? "bg-white/[0.04] hover:bg-white/[0.08] text-slate-300 border-white/10"
      : "bg-slate-100 hover:bg-slate-200/70 text-slate-700 border-slate-200",
    pillActive: isDark
      ? "bg-indigo-500/20 text-indigo-200 border-indigo-400/40"
      : "bg-indigo-50 text-indigo-800 border-indigo-300",
    tableHeader: isDark
      ? "bg-[#0E1119] text-slate-300 border-white/10"
      : "bg-slate-100/90 text-slate-700 border-slate-200",
    tableRowHover: isDark ? "hover:bg-white/[0.03]" : "hover:bg-slate-50",
    cliBar: isDark
      ? "bg-[#080A0F] border-white/10 text-emerald-300"
      : "bg-slate-900 border-slate-800 text-emerald-300",
  };
}

export const POLYMERASE_OPTIONS: Array<{
  id: PolymeraseId;
  label: string;
  shortLabel: string;
  note: string;
}> = [
  { id: "q5", label: "NEB Q5 High-Fidelity", shortLabel: "NEB Q5", note: "Ta = min(Tm)+1°C" },
  {
    id: "phusion",
    label: "Phusion High-Fidelity",
    shortLabel: "Phusion",
    note: "Ta = min(Tm)+3°C (>20nt)",
  },
  { id: "taq", label: "Taq DNA Polymerase", shortLabel: "Taq", note: "Ta = min(Tm)-5°C" },
];

export const ORGANISM_OPTIONS: Array<{ id: TargetOrganism; label: string }> = [
  { id: "ecoli", label: "E. coli" },
  { id: "human", label: "Human" },
  { id: "yeast", label: "S. cerevisiae" },
  { id: "mouse", label: "Mouse" },
  { id: "cho", label: "CHO" },
  { id: "insect", label: "Insect (Sf9)" },
];

export function filterDnaConstructs(constructs: Construct[]): {
  dnaConstructs: Construct[];
  excludedCount: number;
} {
  const dnaConstructs = constructs.filter(isDnaConstruct);
  return {
    dnaConstructs,
    excludedCount: constructs.length - dnaConstructs.length,
  };
}

export const NonDnaExcludedNote: React.FC<{
  excludedCount: number;
  theme: "dark" | "light";
}> = ({ excludedCount, theme }) => {
  if (excludedCount <= 0) return null;
  const isDark = theme === "dark";
  return (
    <div
      className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] ${
        isDark
          ? "border-amber-500/25 bg-amber-500/10 text-amber-200"
          : "border-amber-200 bg-amber-50 text-amber-900"
      }`}
    >
      <Info className="h-3.5 w-3.5 shrink-0" />
      <span>
        {excludedCount} non-DNA construct{excludedCount === 1 ? "" : "s"}{" "}
        (protein/RNA) excluded from DNA cloning selectors.
      </span>
    </div>
  );
};

export function formatBp(bp: number): string {
  return `${Math.round(bp).toLocaleString()} bp`;
}

export function safeFileSlug(name: string): string {
  const cleaned = name
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "construct";
}

/**
 * Formats a CloningPart into a 100% valid `pstash` CLI part spec:
 * `<slug>.pstash.json[:start-end][:rc]` (matches `packages/cli/src/io-helpers.ts:parsePartSpec`).
 */
export function formatCliPartSpec(part: CloningPart): string {
  const file = `${safeFileSlug(part.construct.name)}.pstash.json`;
  const range =
    part.start !== undefined && part.end !== undefined
      ? `:${part.start}-${part.end}`
      : "";
  const rc = part.reverseComplement ? ":rc" : "";
  return `${file}${range}${rc}`;
}

export const getFeatureSpan = panelGetFeatureSpan;

export function cleanDnaInput(raw: string): string {
  return cleanPastedDna(raw, false).sequence;
}

export function createCustomDnaConstruct(
  id: string,
  name: string,
  rawSequence: string,
): Construct {
  const cleaned = cleanPastedDna(rawSequence, false);
  const sequence = cleaned.sequence;
  const now = new Date().toISOString();
  return {
    schemaVersion: "1.0.0",
    id,
    name: name.trim() || cleaned.extractedName || "Custom_DNA",
    description: `Custom DNA fragment (${sequence.length} bp)`,
    topology: "linear",
    moleculeType: "dsDNA",
    sequence,
    features: [],
    primers: [],
    history: [],
    alignments: [],
    metadata: {
      createdAt: now,
      updatedAt: now,
      methylation: { dam: false, dcm: false, cpg: false },
      tags: ["custom-fragment"],
    },
  };
}

export interface PartDraft {
  uid: string;
  sourceType: "construct" | "custom";
  constructId: string;
  /** "" means whole construct; otherwise Feature.id */
  featureId: string;
  customName: string;
  customSequence: string;
  reverseComplement: boolean;
}

export function resolveFeatureCloningPart(
  construct: Construct,
  feat: Feature,
  reverseComplement = false,
  label?: string,
): CloningPart {
  const seqLen = construct.sequence.length;
  const partLabel = label || feat.name;
  const isTwoSegCircularOriginWrap =
    feat.segments.length === 2 &&
    construct.topology === "circular" &&
    feat.segments[0].end === seqLen &&
    feat.segments[1].start === 0;

  if (feat.segments.length === 1 || isTwoSegCircularOriginWrap) {
    const span = getFeatureSpan(feat, seqLen);
    return {
      construct,
      start: span.start,
      end: span.end,
      reverseComplement,
      label: partLabel,
    };
  }

  // Multi-exon feature: splice exon segments directly (omitting introns) into a linear part construct
  const splicedSeq = feat.segments
    .map((seg) => {
      const s = Math.max(0, Math.min(seqLen, seg.start));
      const e = Math.max(0, Math.min(seqLen, seg.end));
      if (s <= e) return construct.sequence.slice(s, e);
      return construct.topology === "circular"
        ? construct.sequence.slice(s) + construct.sequence.slice(0, e)
        : "";
    })
    .join("");

  if (!splicedSeq) {
    const span = getFeatureSpan(feat, seqLen);
    return {
      construct,
      start: span.start,
      end: span.end,
      reverseComplement,
      label: partLabel,
    };
  }

  const splicedConstruct = createCustomDnaConstruct(
    `${construct.id}__${feat.id}`,
    partLabel,
    splicedSeq,
  );
  splicedConstruct.features = [
    {
      ...feat,
      segments: [{ start: 0, end: splicedConstruct.sequence.length }],
    },
  ];
  return {
    construct: splicedConstruct,
    reverseComplement,
    label: partLabel,
  };
}

export function resolvePartDraft(
  draft: PartDraft,
  constructs: Construct[],
  fallbackLabel: string,
): CloningPart | null {
  if (draft.sourceType === "custom") {
    const cleaned = cleanDnaInput(draft.customSequence);
    if (cleaned.length < 15) return null;
    const label = draft.customName.trim() || fallbackLabel;
    return {
      construct: createCustomDnaConstruct(`custom-${draft.uid}`, label, cleaned),
      reverseComplement: draft.reverseComplement,
      label,
    };
  }

  const construct = constructs.find(
    (c) => c.id === draft.constructId && isDnaConstruct(c),
  );
  if (!construct) return null;

  if (draft.featureId) {
    const feat = construct.features.find((f) => f.id === draft.featureId);
    if (feat && feat.segments.length > 0) {
      return resolveFeatureCloningPart(
        construct,
        feat,
        draft.reverseComplement,
        feat.name,
      );
    }
  }

  return {
    construct,
    reverseComplement: draft.reverseComplement,
    label: construct.name,
  };
}

export function triggerTextDownload(
  filename: string,
  content: string,
  mimeType = "text/plain;charset=utf-8",
): void {
  void saveExportFile({ filename, content, mimeType });
}

export function downloadIdtCsv(
  entries: PrimerOrderEntry[],
  baseName: string,
  format: PrimerOrderFormat = "idt_bulk_csv",
): void {
  const csv = exportPrimerOrder(entries, format);
  const suffix = format === "idt_plate" ? "idt_96well_plate.csv" : "idt_primers.csv";
  triggerTextDownload(`${safeFileSlug(baseName)}_${suffix}`, csv, "text/csv;charset=utf-8");
}

export function downloadBenchProtocol(markdown: string, baseName: string): void {
  triggerTextDownload(
    `${safeFileSlug(baseName)}_protocol.md`,
    markdown,
    "text/markdown;charset=utf-8",
  );
}

interface CliFooterBarProps {
  command: string;
  theme: "dark" | "light";
  onCopyCli?: (cmd: string) => void;
  actions?: React.ReactNode;
}

export const CliFooterBar: React.FC<CliFooterBarProps> = ({
  command,
  theme,
  onCopyCli,
  actions,
}) => {
  const t = getWizardTheme(theme);
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = () => {
    if (onCopyCli) {
      // Delegate clipboard write + toast to parent handler (avoids double clipboard write)
      onCopyCli(command);
    } else {
      void copyToClipboard(command);
    }
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div
      className={`shrink-0 border-t ${t.border} ${
        t.isDark ? "bg-[#0D1017]" : "bg-slate-50"
      } px-5 py-2.5 flex flex-col gap-2`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div
          className={`flex-1 min-w-[180px] flex items-center gap-2 rounded-lg border px-2.5 py-1.5 font-mono text-[11px] ${t.cliBar}`}
        >
          <Terminal className="w-3.5 h-3.5 shrink-0 text-emerald-400" />
          <code className="truncate select-all flex-1" title={command}>
            {command}
          </code>
          <button
            type="button"
            onClick={handleCopy}
            className="shrink-0 inline-flex items-center gap-1 rounded-md bg-white/10 hover:bg-white/20 px-2 py-0.5 text-[11px] font-sans font-medium text-slate-100 transition-colors cursor-pointer"
          >
            {copied ? (
              <>
                <Check className="w-3 h-3 text-emerald-400" />
                Copied
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                Copy CLI
              </>
            )}
          </button>
        </div>

        {actions && <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div>}
      </div>
    </div>
  );
};

function severityBadgeClasses(
  severity: SecondaryStructureResult["severity"],
  isDark: boolean,
): string {
  switch (severity) {
    case "critical":
      return isDark
        ? "bg-rose-500/15 text-rose-300 border-rose-500/30"
        : "bg-rose-50 text-rose-800 border-rose-300";
    case "warning":
      return isDark
        ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
        : "bg-amber-50 text-amber-900 border-amber-300";
    case "low":
      return isDark
        ? "bg-sky-500/15 text-sky-300 border-sky-500/30"
        : "bg-sky-50 text-sky-800 border-sky-300";
    default:
      return isDark
        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
        : "bg-emerald-50 text-emerald-800 border-emerald-300";
  }
}

interface PrimerTableProps {
  primers: Primer[];
  polymerase?: PolymeraseId;
  theme: "dark" | "light";
  compact?: boolean;
}

export const PrimerTable: React.FC<PrimerTableProps> = ({
  primers,
  polymerase = "q5",
  theme,
  compact = false,
}) => {
  const t = getWizardTheme(theme);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyPrimer = (primer: Primer) => {
    void copyToClipboard(primer.sequence);
    setCopiedId(primer.id);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500);
  };

  const analyzed = useMemo(
    () =>
      primers.map((primer) => {
        const sec = analyzeSecondaryStructure(primer.sequence, { polymerase });
        const tailLen = Math.max(0, Math.min(primer.tailLength ?? 0, primer.sequence.length));
        const tailSeq = primer.sequence.slice(0, tailLen);
        const annealSeq = primer.sequence.slice(tailLen);
        return { primer, sec, tailSeq, annealSeq };
      }),
    [primers, polymerase],
  );

  if (primers.length === 0) {
    return (
      <div
        className={`rounded-lg border ${t.border} ${t.surfaceSubtle} px-4 py-5 text-center text-xs ${t.textMuted}`}
      >
        No primers generated yet.
      </div>
    );
  }

  return (
    <div className={`rounded-lg border ${t.border} overflow-hidden`}>
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className={`border-b text-[11px] font-semibold uppercase tracking-wider ${t.tableHeader}`}>
              <th className="py-2 px-3">Primer</th>
              <th className="py-2 px-3">Sequence (5&apos; → 3&apos;)</th>
              <th className="py-2 px-2.5 text-right">Len</th>
              <th className="py-2 px-2.5 text-right">
                <span className="inline-flex items-center justify-end gap-1">
                  Anneal Tm
                  <MetricHelpPopover
                    title="Primer Tm, Ta & Secondary Structure"
                    body={SCIENTIFIC_HELP.owczarzy}
                    theme={theme}
                  />
                </span>
              </th>
              <th className="py-2 px-2.5 text-right">Full Tm</th>
              <th className="py-2 px-2.5 text-right">GC%</th>
              <th className="py-2 px-3">Hairpin / Dimer (kcal/mol)</th>
              <th className="py-2 px-2 text-right">
                <span className="sr-only">Copy</span>
              </th>
            </tr>
          </thead>
          <tbody className={`divide-y ${t.isDark ? "divide-white/6" : "divide-slate-200/80"}`}>
            {analyzed.map(({ primer, sec, tailSeq, annealSeq }) => (
              <tr
                key={primer.id}
                className={`${t.tableRowHover} transition-colors ${compact ? "text-[11px]" : "text-xs"}`}
              >
                <td className="py-2 px-3 font-medium whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`inline-flex items-center justify-center w-5 h-5 rounded text-[11px] font-mono font-bold ${
                        primer.strand === 1
                          ? t.isDark
                            ? "bg-teal-500/20 text-teal-300"
                            : "bg-teal-100 text-teal-800"
                          : t.isDark
                            ? "bg-indigo-500/20 text-indigo-300"
                            : "bg-indigo-100 text-indigo-800"
                      }`}
                    >
                      {primer.strand === 1 ? "F" : "R"}
                    </span>
                    <span className={t.textPrimary}>{primer.name}</span>
                  </div>
                </td>
                <td className="py-2 px-3 font-mono text-[11px] max-w-[340px]">
                  <div className="break-all leading-relaxed select-all">
                    {tailSeq && (
                      <span
                        className={t.isDark ? "text-cyan-300 font-semibold" : "text-cyan-700 font-semibold"}
                        title="5' non-annealing tail / overhang"
                      >
                        {tailSeq}
                      </span>
                    )}
                    <span className={t.textPrimary}>{annealSeq}</span>
                  </div>
                </td>
                <td className={`py-2 px-2.5 text-right font-mono tabular-nums ${t.textSecondary}`}>
                  {primer.sequence.length} nt
                </td>
                <td className="py-2 px-2.5 text-right font-mono tabular-nums font-medium">
                  <span className={t.isDark ? "text-emerald-300" : "text-emerald-700"}>
                    {primer.tm !== undefined ? `${primer.tm.toFixed(1)}°C` : "—"}
                  </span>
                </td>
                <td className={`py-2 px-2.5 text-right font-mono tabular-nums ${t.textSecondary}`}>
                  {primer.tmFull !== undefined ? `${primer.tmFull.toFixed(1)}°C` : "—"}
                </td>
                <td className={`py-2 px-2.5 text-right font-mono tabular-nums ${t.textSecondary}`}>
                  {primer.gcPercent !== undefined ? `${primer.gcPercent.toFixed(0)}%` : "—"}
                </td>
                <td className="py-2 px-3 whitespace-nowrap">
                  <div className="flex items-center gap-1.5">
                    <span
                      title={`Hairpin ΔG = ${sec.hairpin.deltaG.toFixed(1)} kcal/mol (Tm ${sec.hairpin.tm.toFixed(0)}°C)`}
                      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-mono tabular-nums ${severityBadgeClasses(
                        sec.hairpin.severity,
                        t.isDark,
                      )}`}
                    >
                      HP {sec.hairpin.severity === "none" ? "OK" : `${sec.hairpin.deltaG.toFixed(1)}`}
                    </span>
                    <span
                      title={`Self-Dimer ΔG = ${sec.selfDimer.deltaG.toFixed(1)} kcal/mol${
                        sec.selfDimer.involves3PrimeEnd ? " (3' extensible dimer risk!)" : ""
                      }`}
                      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-mono tabular-nums ${severityBadgeClasses(
                        sec.selfDimer.severity,
                        t.isDark,
                      )}`}
                    >
                      DM {sec.selfDimer.severity === "none" ? "OK" : `${sec.selfDimer.deltaG.toFixed(1)}`}
                      {sec.selfDimer.involves3PrimeEnd && (
                        <span className="font-bold">3&prime;!</span>
                      )}
                    </span>
                  </div>
                </td>
                <td className="py-2 px-2 text-right">
                  <button
                    type="button"
                    onClick={() => handleCopyPrimer(primer)}
                    aria-label={`Copy ${primer.name} sequence`}
                    title="Copy 5'→3' sequence"
                    className={`inline-flex items-center justify-center rounded-md border p-1 transition-colors cursor-pointer ${t.buttonSecondary}`}
                  >
                    {copiedId === primer.id ? (
                      <Check
                        className={`h-3.5 w-3.5 ${
                          t.isDark ? "text-emerald-300" : "text-emerald-700"
                        }`}
                      />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

interface ExportActionButtonsProps {
  primerOrders?: PrimerOrderEntry[];
  protocolMarkdown?: string;
  baseName: string;
  theme: "dark" | "light";
  plateFormat?: boolean;
}

export const ExportActionButtons: React.FC<ExportActionButtonsProps> = ({
  primerOrders,
  protocolMarkdown,
  baseName,
  theme,
  plateFormat = false,
}) => {
  const t = getWizardTheme(theme);

  return (
    <>
      {primerOrders && primerOrders.length > 0 && (
        <button
          type="button"
          onClick={() =>
            downloadIdtCsv(
              primerOrders,
              baseName,
              plateFormat ? "idt_plate" : "idt_bulk_csv",
            )
          }
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonSecondary}`}
        >
          <Download className="w-3.5 h-3.5" />
          {plateFormat ? "Download 96-Well IDT Plate CSV" : "Download IDT CSV"}
        </button>
      )}
      {protocolMarkdown && (
        <button
          type="button"
          onClick={() => downloadBenchProtocol(protocolMarkdown, baseName)}
          className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonSecondary}`}
        >
          <FileText className="w-3.5 h-3.5" />
          Download Bench Protocol
        </button>
      )}
    </>
  );
};

interface WarningsBannerProps {
  warnings: string[];
  theme: "dark" | "light";
}

export const WarningsBanner: React.FC<WarningsBannerProps> = ({ warnings, theme }) => {
  if (warnings.length === 0) return null;
  const isDark = theme === "dark";
  return (
    <div
      className={`rounded-lg border px-3.5 py-2.5 text-xs space-y-1 ${
        isDark
          ? "bg-amber-500/10 border-amber-500/30 text-amber-200"
          : "bg-amber-50 border-amber-300 text-amber-950"
      }`}
    >
      <div className="flex items-center gap-1.5 font-semibold">
        <AlertTriangle
          className={`w-3.5 h-3.5 shrink-0 ${isDark ? "text-amber-400" : "text-amber-700"}`}
        />
        <span>
          {warnings.length} Simulation {warnings.length === 1 ? "Warning" : "Warnings"}
        </span>
      </div>
      <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
        {warnings.map((w, i) => (
          <li key={i}>{w}</li>
        ))}
      </ul>
    </div>
  );
};

interface ErrorBannerProps {
  error: string | null;
  theme: "dark" | "light";
}

export const ErrorBanner: React.FC<ErrorBannerProps> = ({ error, theme }) => {
  if (!error) return null;
  const isDark = theme === "dark";
  return (
    <div
      role="alert"
      className={`rounded-lg border px-3.5 py-2.5 text-xs flex items-start gap-2 ${
        isDark
          ? "bg-rose-500/12 border-rose-500/35 text-rose-200"
          : "bg-rose-50 border-rose-300 text-rose-900"
      }`}
    >
      <AlertTriangle
        className={`w-4 h-4 shrink-0 mt-0.5 ${isDark ? "text-rose-400" : "text-rose-700"}`}
      />
      <div className="leading-relaxed">{error}</div>
    </div>
  );
};

export const VerifiedBadge: React.FC<{ label: string; theme: "dark" | "light" }> = ({
  label,
  theme,
}) => {
  const isDark = theme === "dark";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
        isDark
          ? "bg-emerald-500/15 border-emerald-400/35 text-emerald-300"
          : "bg-emerald-50 border-emerald-300 text-emerald-800"
      }`}
    >
      <CheckCircle2 className="w-3 h-3" />
      {label}
    </span>
  );
};
