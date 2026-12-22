import { reverseComplement, type Construct, type Feature, type FeatureType } from "@pstash/bio-core";
import { saveDataUrlFile, saveExportFile } from "../../lib/file-export";

export type PanelThemeMode = "dark" | "light";

export interface PanelPalette {
  isDark: boolean;
  root: string;
  surface: string;
  surfaceElevated: string;
  surfaceHover: string;
  border: string;
  borderSubtle: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  input: string;
  buttonSecondary: string;
  buttonPrimary: string;
  buttonGhost: string;
  chipInactive: string;
  chipActive: string;
  badgeNeutral: string;
  divider: string;
}

export function getPanelPalette(theme: PanelThemeMode): PanelPalette {
  const isDark = theme === "dark";
  if (isDark) {
    return {
      isDark: true,
      root: "bg-[#0B0D12] text-slate-100",
      surface: "bg-[#12151E]",
      surfaceElevated: "bg-[#1A1E2B]",
      surfaceHover: "hover:bg-white/[0.04]",
      border: "border-white/10",
      borderSubtle: "border-white/[0.06]",
      textPrimary: "text-slate-100",
      textSecondary: "text-slate-300",
      textMuted: "text-slate-400",
      input:
        "bg-[#0B0D12] border border-white/10 text-slate-100 placeholder:text-slate-400 focus:border-indigo-400/70 focus:outline-none focus:ring-1 focus:ring-indigo-400/40",
      buttonSecondary:
        "bg-[#1A1E2B] hover:bg-[#23283A] text-slate-200 border border-white/10 transition-colors",
      buttonPrimary:
        "bg-indigo-600 hover:bg-indigo-500 text-white border border-indigo-400/30 shadow-sm shadow-indigo-950/50 transition-colors",
      buttonGhost:
        "text-slate-400 hover:text-slate-100 hover:bg-white/[0.06] transition-colors",
      chipInactive:
        "bg-white/[0.03] text-slate-300 border border-white/10 hover:bg-white/[0.07] hover:text-slate-100",
      chipActive:
        "bg-indigo-500/20 text-indigo-200 border border-indigo-400/40",
      badgeNeutral:
        "bg-white/[0.06] text-slate-200 border border-white/10",
      divider: "divide-white/[0.06]",
    };
  }
  return {
    isDark: false,
    root: "bg-white text-slate-900",
    surface: "bg-slate-50/80",
    surfaceElevated: "bg-white",
    surfaceHover: "hover:bg-slate-100/80",
    border: "border-slate-200",
    borderSubtle: "border-slate-100",
    textPrimary: "text-slate-900",
    textSecondary: "text-slate-700",
    textMuted: "text-slate-600",
    input:
      "bg-white border border-slate-300 text-slate-900 placeholder:text-slate-500 focus:border-indigo-600 focus:outline-none focus:ring-1 focus:ring-indigo-500/30",
    buttonSecondary:
      "bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 shadow-2xs transition-colors",
    buttonPrimary:
      "bg-indigo-600 hover:bg-indigo-700 text-white border border-indigo-600 shadow-2xs transition-colors",
    buttonGhost:
      "text-slate-600 hover:text-slate-900 hover:bg-slate-100 transition-colors",
    chipInactive:
      "bg-white text-slate-700 border border-slate-200 hover:bg-slate-50 hover:text-slate-900",
    chipActive:
      "bg-indigo-50 text-indigo-800 border border-indigo-300",
    badgeNeutral:
      "bg-slate-100 text-slate-700 border border-slate-200",
    divider: "divide-slate-100",
  };
}

export const JEWEL_FEATURE_COLORS: Record<string, string> = {
  promoter: "#F59E0B",
  enhancer: "#FBBF24",
  RBS: "#FB923C",
  operator: "#F97316",
  regulatory: "#F59E0B",
  CDS: "#6366F1",
  gene: "#06B6D4",
  exon: "#38BDF8",
  intron: "#64748B",
  reporter: "#22D3EE",
  tag: "#38BDF8",
  signal_peptide: "#818CF8",
  linker: "#94A3B8",
  resistance: "#10B981",
  rep_origin: "#A855F7",
  oriT: "#C084FC",
  terminator: "#F43F5E",
  polyA_signal: "#FB7185",
  primer_bind: "#14B8A6",
  gRNA: "#2DD4BF",
  sgRNA_scaffold: "#0EA5E9",
  MCS: "#E879F9",
  LTR: "#EC4899",
  recombination_site: "#A78BFA",
  protein_bind: "#FBBF24",
  misc_binding: "#94A3B8",
  ncRNA: "#06B6D4",
  misc_feature: "#64748B",
  source: "#475569",
};

/**
 * WCAG AA (≥4.6:1 on #FFFFFF / #F8FAFC) Light-Mode badge text colors for all feature types.
 */
export const LIGHT_BADGE_FEATURE_COLORS: Record<string, string> = {
  promoter: "#92400E",
  enhancer: "#92400E",
  RBS: "#9A3412",
  operator: "#9A3412",
  regulatory: "#92400E",
  CDS: "#3730A3",
  gene: "#0E7490",
  exon: "#0369A1",
  intron: "#475569",
  reporter: "#0E7490",
  tag: "#0369A1",
  signal_peptide: "#4338CA",
  linker: "#475569",
  resistance: "#047857",
  rep_origin: "#6B21A8",
  oriT: "#7E22CE",
  terminator: "#BE123C",
  polyA_signal: "#BE123C",
  primer_bind: "#0F766E",
  gRNA: "#0F766E",
  sgRNA_scaffold: "#0369A1",
  MCS: "#A21CAF",
  LTR: "#BE185D",
  recombination_site: "#5B21B6",
  protein_bind: "#92400E",
  misc_binding: "#475569",
  ncRNA: "#0E7490",
  misc_feature: "#475569",
  source: "#334155",
};

export const ALL_FEATURE_TYPES: FeatureType[] = [
  "CDS",
  "promoter",
  "terminator",
  "rep_origin",
  "resistance",
  "reporter",
  "tag",
  "RBS",
  "enhancer",
  "polyA_signal",
  "gene",
  "primer_bind",
  "gRNA",
  "sgRNA_scaffold",
  "MCS",
  "operator",
  "signal_peptide",
  "linker",
  "LTR",
  "oriT",
  "recombination_site",
  "protein_bind",
  "regulatory",
  "exon",
  "intron",
  "ncRNA",
  "misc_binding",
  "misc_feature",
  "source",
];

export const FEATURE_SWATCHES = [
  "#6366F1",
  "#22D3EE",
  "#10B981",
  "#F59E0B",
  "#F43F5E",
  "#A855F7",
  "#14B8A6",
  "#EC4899",
  "#FB923C",
  "#64748B",
];

export function resolveFeatureColor(feature: Pick<Feature, "type" | "color">): string {
  if (feature.color && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(feature.color.trim())) {
    return feature.color.trim();
  }
  return JEWEL_FEATURE_COLORS[feature.type] ?? "#64748B";
}

function relativeLuminance(hex: string): number {
  let clean = hex.replace("#", "").trim();
  if (clean.length === 3) {
    clean = clean
      .split("")
      .map((c) => c + c)
      .join("");
  }
  if (clean.length < 6) return 0.5;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const toLinear = (c: number) =>
    c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * Returns WCAG AA text color for a feature badge/chip on dark or light surfaces.
 * In Light Mode, guarantees ≥4.6:1 contrast against white/light-tinted badge surfaces.
 */
export function resolveFeatureBadgeTextColor(
  feature: Pick<Feature, "type" | "color">,
  isDark: boolean
): string {
  if (isDark) {
    return resolveFeatureColor(feature);
  }
  const mapped = LIGHT_BADGE_FEATURE_COLORS[feature.type];
  if (!feature.color && mapped) {
    return mapped;
  }
  const raw = resolveFeatureColor(feature);
  // Check contrast against white (#FFFFFF, L = 1.0): (1.05) / (L + 0.05) >= 4.6 => L <= 0.178
  const lum = relativeLuminance(raw);
  if (lum <= 0.178) {
    return raw;
  }
  return mapped ?? "#334155";
}

export function isDnaConstruct(construct: Pick<Construct, "moleculeType">): boolean {
  return construct.moleculeType === "dsDNA" || construct.moleculeType === "ssDNA";
}

export function getFeatureSpan(
  feature: Feature,
  seqLen: number
): { start: number; end: number; length: number; wrapsOrigin: boolean } {
  if (!feature.segments || feature.segments.length === 0) {
    return { start: 0, end: 0, length: 0, wrapsOrigin: false };
  }
  if (feature.segments.length === 1) {
    const seg = feature.segments[0];
    if (seg.start < seg.end) {
      return {
        start: seg.start,
        end: seg.end,
        length: seg.end - seg.start,
        wrapsOrigin: false,
      };
    }
    if (seg.start === seg.end) {
      return {
        start: seg.start,
        end: seg.end,
        length: 0,
        wrapsOrigin: false,
      };
    }
    return {
      start: seg.start,
      end: seg.end,
      length: Math.max(0, seqLen - seg.start + seg.end),
      wrapsOrigin: true,
    };
  }
  const first = feature.segments[0];
  const last = feature.segments[feature.segments.length - 1];
  const totalLen = feature.segments.reduce((acc, seg) => {
    if (seg.start <= seg.end) return acc + (seg.end - seg.start);
    return acc + Math.max(0, seqLen - seg.start + seg.end);
  }, 0);
  const wrapsOrigin =
    first.start > last.end ||
    (first.start === last.end && totalLen > 0) ||
    (first.end === seqLen && last.start === 0);
  return {
    start: first.start,
    end: last.end,
    length: totalLen,
    wrapsOrigin,
  };
}

export function extractFeatureExonDna(
  sequence: string,
  feature: Feature,
  topology: Construct["topology"] = "circular",
  moleculeType: Construct["moleculeType"] = "dsDNA"
): string {
  const seqLen = sequence.length;
  if (seqLen === 0 || !feature.segments || feature.segments.length === 0) {
    return "";
  }
  let raw = "";
  for (const seg of feature.segments) {
    const s = Math.max(0, Math.min(seqLen, seg.start));
    const e = Math.max(0, Math.min(seqLen, seg.end));
    if (s <= e) {
      raw += sequence.slice(s, e);
    } else if (topology === "circular") {
      raw += sequence.slice(s) + sequence.slice(0, e);
    }
  }
  if (moleculeType !== "protein" && feature.strand === -1) {
    return reverseComplement(raw, moleculeType === "RNA");
  }
  return raw;
}

export function mapFeatureOffsetToConstructRange(
  feature: Feature,
  offsetStart: number,
  offsetEnd: number,
  seqLen: number,
  topology: Construct["topology"] = "circular"
): { start: number; end: number; wrapsOrigin: boolean } {
  if (seqLen === 0 || !feature.segments || feature.segments.length === 0) {
    return { start: 0, end: 0, wrapsOrigin: false };
  }
  const segLengths = feature.segments.map((seg) => {
    if (seg.start <= seg.end) return seg.end - seg.start;
    return topology === "circular" ? Math.max(0, seqLen - seg.start + seg.end) : 0;
  });
  const totalLen = segLengths.reduce((sum, len) => sum + len, 0);
  if (totalLen === 0) {
    return { start: 0, end: 0, wrapsOrigin: false };
  }

  const clampStart = Math.max(0, Math.min(totalLen, offsetStart));
  const clampEnd = Math.max(clampStart, Math.min(totalLen, offsetEnd));
  const fwdStart =
    feature.strand === -1 ? Math.max(0, totalLen - clampEnd) : clampStart;
  const fwdEnd =
    feature.strand === -1
      ? Math.max(fwdStart, totalLen - clampStart)
      : clampEnd;

  const mapForwardPos = (pos: number, isEnd: boolean): number => {
    let acc = 0;
    for (let i = 0; i < feature.segments.length; i++) {
      const seg = feature.segments[i];
      const len = segLengths[i];
      if (len === 0) continue;
      if ((!isEnd && pos < acc + len) || (isEnd && pos <= acc + len)) {
        const local = Math.max(0, Math.min(len, pos - acc));
        if (seg.start <= seg.end) {
          return Math.min(seqLen, seg.start + local);
        }
        const sum = seg.start + local;
        if (isEnd && sum === seqLen) return seqLen;
        return ((sum % seqLen) + seqLen) % seqLen;
      }
      acc += len;
    }
    const last = feature.segments[feature.segments.length - 1];
    return Math.min(seqLen, last.end);
  };

  const start = mapForwardPos(fwdStart, false);
  const end = fwdEnd > fwdStart ? mapForwardPos(fwdEnd, true) : Math.min(seqLen, start + 1);
  const wrapsOrigin = topology === "circular" && start > end;
  return { start, end, wrapsOrigin };
}

export function formatBpCompact(bp: number, unit: "bp" | "aa" = "bp"): string {
  const n = Math.round(bp);
  if (n >= 1000) {
    return `${n.toLocaleString("en-US")} ${unit}`;
  }
  return `${n} ${unit}`;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    if (typeof document !== "undefined") {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    }
  } catch {
    // Ignore
  }
  return false;
}

export function downloadTextFile(
  content: string,
  filename: string,
  mimeType = "text/plain;charset=utf-8"
): void {
  void saveExportFile({ filename, content, mimeType });
}

export function downloadDataUrl(dataUrl: string, filename: string): void {
  void saveDataUrlFile(dataUrl, filename);
}
