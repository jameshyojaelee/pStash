import { getPanelPalette, type PanelPalette } from "../panels/panelTheme";
import { saveExportFile } from "../../lib/file-export";

export type LimsThemeMode = "dark" | "light";

export type LimsWorkspaceTab = "registry" | "inventory" | "eln" | "schemas";

export interface LimsPalette extends PanelPalette {
  modalBackdrop: string;
  modalShell: string;
  headerBg: string;
  tableHeader: string;
  pillIdle: string;
  pillActive: string;
  badgeSuccess: string;
  badgeWarning: string;
  badgeDanger: string;
}

export function getLimsPalette(theme: LimsThemeMode): LimsPalette {
  const base = getPanelPalette(theme);
  const isDark = theme === "dark";
  return {
    ...base,
    modalBackdrop: isDark ? "bg-black/75 backdrop-blur-xs" : "bg-slate-900/40 backdrop-blur-xs",
    modalShell: isDark
      ? "bg-[#0B0D12] text-slate-100 border border-white/12 shadow-2xl shadow-black/70"
      : "bg-white text-slate-900 border border-slate-200 shadow-2xl shadow-slate-900/15",
    headerBg: isDark
      ? "bg-[#10131C] border-white/10"
      : "bg-slate-50/90 border-slate-200",
    tableHeader: isDark
      ? "bg-white/[0.04] text-slate-300 border-white/10"
      : "bg-slate-100/80 text-slate-700 border-slate-200",
    pillIdle: isDark
      ? "bg-white/[0.04] hover:bg-white/[0.08] text-slate-300 border border-white/10"
      : "bg-white hover:bg-slate-100 text-slate-700 border border-slate-200",
    pillActive: isDark
      ? "bg-indigo-500/20 text-indigo-200 border border-indigo-400/50"
      : "bg-indigo-50 text-indigo-800 border border-indigo-400",
    badgeSuccess: isDark
      ? "bg-emerald-500/15 text-emerald-300 border border-emerald-400/30"
      : "bg-emerald-50 text-emerald-800 border border-emerald-300",
    badgeWarning: isDark
      ? "bg-amber-500/15 text-amber-300 border border-amber-400/30"
      : "bg-amber-50 text-amber-800 border border-amber-300",
    badgeDanger: isDark
      ? "bg-rose-500/15 text-rose-300 border border-rose-400/30"
      : "bg-rose-50 text-rose-800 border border-rose-300",
  };
}

export function downloadTextFile(
  filename: string,
  content: string,
  mimeType = "text/plain;charset=utf-8"
): void {
  void saveExportFile({ filename, content, mimeType });
}
