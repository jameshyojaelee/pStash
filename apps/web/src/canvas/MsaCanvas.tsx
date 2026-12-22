/**
 * MsaCanvas — High-DPI Retina HTML5 Canvas 2D Multiple Sequence Alignment Viewer.
 *
 * Features:
 * - Fixed-width left sequence name gutter + sticky header rows (Ruler, Shannon-entropy Conservation, Consensus)
 * - Virtualized 2D scrolling (horizontal & vertical scrollbars, wheel scroll, click-drag panning)
 * - 3 biological color palettes: Nucleotide, ClustalX physicochemical, Diff-vs-Reference
 * - Interactive crosshair + zero-re-render Canvas HUD tooltip with Shannon entropy (bits) & un-gapped coordinate
 * - Vector SVG, Clustal (.aln), and aligned FASTA (.fasta) export helpers
 */

import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { saveExportFile } from "../lib/file-export";
import type { MsaFullResult } from "@pstash/bio-core";
import {
  type CanvasThemeMode,
  type FontPreset,
  drawCanvasTooltip,
  getCanvasTheme,
  setupRetinaCanvas,
  snapHairline,
  truncateTextWithEllipsis,
  useCanvasFontReady,
  useDevicePixelRatio,
  withAlpha,
} from "./theme";

export type MsaColorMode = "nucleotide" | "clustal" | "diff_ref";

export interface MsaCanvasProps {
  msa: MsaFullResult;
  theme?: CanvasThemeMode;
  colorMode?: MsaColorMode;
  fontPreset?: FontPreset;
  height?: number;
  className?: string;
  onColumnClick?: (colIndex: number) => void;
}

export interface MsaCanvasHandle {
  exportSvg: () => string;
  exportClustal: () => string;
  exportAlignedFasta: () => string;
  downloadSvg: (fileName?: string) => void;
  downloadClustal: (fileName?: string) => void;
  downloadAlignedFasta: (fileName?: string) => void;
}

const GUTTER_WIDTH = 160;
const RULER_HEIGHT = 24;
const ENTROPY_HEIGHT = 42;
const CONSENSUS_HEIGHT = 24;
const HEADER_HEIGHT = RULER_HEIGHT + ENTROPY_HEIGHT + CONSENSUS_HEIGHT;
const CELL_WIDTH = 14;
const ROW_HEIGHT = 22;
const SCROLLBAR_SIZE = 10;

const NUCLEOTIDE_COLORS_DARK: Record<string, { bg: string; fg: string }> = {
  A: { bg: "#065F46", fg: "#6EE7B7" },
  C: { bg: "#1E3A8A", fg: "#93C5FD" },
  G: { bg: "#78350F", fg: "#FCD34D" },
  T: { bg: "#881337", fg: "#FDA4AF" },
  U: { bg: "#881337", fg: "#FDA4AF" },
  N: { bg: "#334155", fg: "#CBD5E1" },
};

const NUCLEOTIDE_COLORS_LIGHT: Record<string, { bg: string; fg: string }> = {
  A: { bg: "#D1FAE5", fg: "#065F46" },
  C: { bg: "#DBEAFE", fg: "#1E40AF" },
  G: { bg: "#FEF3C7", fg: "#92400E" },
  T: { bg: "#FFE4E6", fg: "#9F1239" },
  U: { bg: "#FFE4E6", fg: "#9F1239" },
  N: { bg: "#E2E8F0", fg: "#475569" },
};

// Standard ClustalX physicochemical residue color palette
const CLUSTAL_COLORS_DARK: Record<string, { bg: string; fg: string }> = {
  // Hydrophobic (Blue)
  A: { bg: "#1D4ED8", fg: "#EFF6FF" },
  I: { bg: "#1D4ED8", fg: "#EFF6FF" },
  L: { bg: "#1D4ED8", fg: "#EFF6FF" },
  M: { bg: "#1D4ED8", fg: "#EFF6FF" },
  F: { bg: "#1D4ED8", fg: "#EFF6FF" },
  W: { bg: "#1D4ED8", fg: "#EFF6FF" },
  V: { bg: "#1D4ED8", fg: "#EFF6FF" },
  // Positive charge (Red)
  K: { bg: "#B91C1C", fg: "#FEF2F2" },
  R: { bg: "#B91C1C", fg: "#FEF2F2" },
  // Negative charge (Magenta)
  D: { bg: "#A21CAF", fg: "#FDF4FF" },
  E: { bg: "#A21CAF", fg: "#FDF4FF" },
  // Polar uncharged (Green)
  N: { bg: "#15803D", fg: "#F0FDF4" },
  Q: { bg: "#15803D", fg: "#F0FDF4" },
  S: { bg: "#15803D", fg: "#F0FDF4" },
  T: { bg: "#15803D", fg: "#F0FDF4" },
  // Cysteine (Pink)
  C: { bg: "#BE185D", fg: "#FDF2F8" },
  // Glycine (Orange)
  G: { bg: "#C2410C", fg: "#FFF7ED" },
  // Proline (Yellow/Amber)
  P: { bg: "#A16207", fg: "#FEFCE8" },
  // Aromatic / Histidine (Cyan)
  H: { bg: "#0E7490", fg: "#ECFEFF" },
  Y: { bg: "#0E7490", fg: "#ECFEFF" },
  U: { bg: "#9F1239", fg: "#FFE4E6" },
};

const CLUSTAL_COLORS_LIGHT: Record<string, { bg: string; fg: string }> = {
  A: { bg: "#BFDBFE", fg: "#1E3A8A" },
  I: { bg: "#BFDBFE", fg: "#1E3A8A" },
  L: { bg: "#BFDBFE", fg: "#1E3A8A" },
  M: { bg: "#BFDBFE", fg: "#1E3A8A" },
  F: { bg: "#BFDBFE", fg: "#1E3A8A" },
  W: { bg: "#BFDBFE", fg: "#1E3A8A" },
  V: { bg: "#BFDBFE", fg: "#1E3A8A" },
  K: { bg: "#FECACA", fg: "#991B1B" },
  R: { bg: "#FECACA", fg: "#991B1B" },
  D: { bg: "#F5D0FE", fg: "#701A75" },
  E: { bg: "#F5D0FE", fg: "#701A75" },
  N: { bg: "#BBF7D0", fg: "#166534" },
  Q: { bg: "#BBF7D0", fg: "#166534" },
  S: { bg: "#BBF7D0", fg: "#166534" },
  T: { bg: "#BBF7D0", fg: "#166534" },
  C: { bg: "#FBCFE8", fg: "#9D174D" },
  G: { bg: "#FED7AA", fg: "#9A3412" },
  P: { bg: "#FEF08A", fg: "#854D0E" },
  H: { bg: "#A5F3FC", fg: "#155E75" },
  Y: { bg: "#A5F3FC", fg: "#155E75" },
  U: { bg: "#FFE4E6", fg: "#9F1239" },
};

function isLikelyProteinMsa(msa: MsaFullResult): boolean {
  let checked = 0;
  let nonNuc = 0;
  for (const s of msa.sequences) {
    for (let i = 0; i < s.alignedSequence.length && checked < 600; i++) {
      const ch = s.alignedSequence[i].toUpperCase();
      if (ch === "-" || ch === ".") continue;
      checked++;
      if ("EFILPQZ*".includes(ch)) return true;
      if (!"ACGTUN".includes(ch)) nonNuc++;
    }
  }
  return checked > 0 && nonNuc / checked > 0.15;
}

interface ColumnEntropyStats {
  /** Shannon entropy H in bits (0 = invariant, higher = more variable). */
  entropyBits: number;
  /** Normalized information-content conservation score in [0, 1]. */
  infoScore: number;
  /** Gap fraction in [0, 1]. */
  gapFraction: number;
}

function computeColumnEntropies(msa: MsaFullResult): ColumnEntropyStats[] {
  const n = msa.sequences.length;
  const cols = msa.alignmentLength;
  if (n === 0 || cols === 0) return [];
  const isProtein = isLikelyProteinMsa(msa);
  const maxBits = Math.log2(isProtein ? 20 : 4);
  const out = new Array<ColumnEntropyStats>(cols);

  for (let c = 0; c < cols; c++) {
    const counts = new Map<string, number>();
    let nonGap = 0;
    for (let r = 0; r < n; r++) {
      const ch = msa.sequences[r].alignedSequence[c]?.toUpperCase() ?? "-";
      if (ch === "-" || ch === ".") continue;
      nonGap++;
      counts.set(ch, (counts.get(ch) ?? 0) + 1);
    }
    if (nonGap === 0) {
      out[c] = { entropyBits: 0, infoScore: 0, gapFraction: 1 };
      continue;
    }
    let h = 0;
    for (const cnt of counts.values()) {
      const p = cnt / nonGap;
      h -= p * Math.log2(p);
    }
    const occupancy = nonGap / n;
    const normalized = Math.max(0, Math.min(1, 1 - h / maxBits));
    out[c] = {
      entropyBits: h,
      infoScore: occupancy * normalized,
      gapFraction: 1 - occupancy,
    };
  }
  return out;
}

function getCellStyle(
  ch: string,
  refCh: string,
  rowIndex: number,
  colorMode: MsaColorMode,
  isDark: boolean,
): { bg: string | null; fg: string; glyph: string } {
  const upper = ch.toUpperCase();
  if (upper === "-") {
    if (colorMode === "diff_ref" && rowIndex > 0 && refCh !== "-") {
      return {
        bg: isDark ? "rgba(244, 63, 94, 0.22)" : "rgba(244, 63, 94, 0.16)",
        fg: isDark ? "#FDA4AF" : "#BE123C",
        glyph: "-",
      };
    }
    return {
      bg: null,
      fg: isDark ? "#475569" : "#94A3B8",
      glyph: "-",
    };
  }

  if (colorMode === "diff_ref") {
    if (rowIndex === 0) {
      const nuc = (isDark ? NUCLEOTIDE_COLORS_DARK : NUCLEOTIDE_COLORS_LIGHT)[upper];
      return {
        bg: nuc ? withAlpha(nuc.bg, isDark ? 0.55 : 0.7) : isDark ? "#1E293B" : "#F1F5F9",
        fg: nuc ? nuc.fg : isDark ? "#E2E8F0" : "#0F172A",
        glyph: upper,
      };
    }
    if (upper === refCh.toUpperCase()) {
      return {
        bg: null,
        fg: isDark ? "#64748B" : "#94A3B8",
        glyph: "·",
      };
    }
    return {
      bg: isDark ? "#9F1239" : "#FFE4E6",
      fg: isDark ? "#FFF1F2" : "#9F1239",
      glyph: upper,
    };
  }

  if (colorMode === "clustal") {
    const style = (isDark ? CLUSTAL_COLORS_DARK : CLUSTAL_COLORS_LIGHT)[upper];
    if (style) return { ...style, glyph: upper };
  }

  const nucStyle = (isDark ? NUCLEOTIDE_COLORS_DARK : NUCLEOTIDE_COLORS_LIGHT)[upper];
  if (nucStyle) return { ...nucStyle, glyph: upper };

  return {
    bg: isDark ? "#1E293B" : "#F1F5F9",
    fg: isDark ? "#CBD5E1" : "#334155",
    glyph: upper,
  };
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Serialize an MSA result to standard ClustalW (`.aln`) format.
 */
export function exportMsaToClustal(msa: MsaFullResult): string {
  const lines: string[] = ["CLUSTAL W (pStash progressive MSA)", ""];
  if (msa.sequences.length === 0 || msa.alignmentLength === 0) {
    return lines.join("\n");
  }
  const blockSize = 60;
  const maxNameLen = Math.min(
    24,
    Math.max(12, ...msa.sequences.map((s) => (s.name || s.id).length)),
  );
  const padName = (raw: string) => {
    const clean = raw.replace(/\s+/g, "_").slice(0, maxNameLen);
    return clean.padEnd(maxNameLen + 2, " ");
  };

  for (let start = 0; start < msa.alignmentLength; start += blockSize) {
    const end = Math.min(msa.alignmentLength, start + blockSize);
    for (const seq of msa.sequences) {
      lines.push(`${padName(seq.name || seq.id)}${seq.alignedSequence.slice(start, end)}`);
    }
    let mark = "";
    for (let c = start; c < end; c++) {
      const cons = msa.conservation[c] ?? 0;
      const hasGap = msa.sequences.some((s) => s.alignedSequence[c] === "-");
      if (!hasGap && cons >= 0.999) mark += "*";
      else if (cons >= 0.75) mark += ":";
      else if (cons >= 0.5) mark += ".";
      else mark += " ";
    }
    lines.push(`${" ".repeat(maxNameLen + 2)}${mark}`);
    lines.push("");
  }

  return lines.join("\n");
}

/**
 * Serialize an MSA result to aligned multi-FASTA (`.fasta`) format.
 */
export function exportMsaToAlignedFasta(msa: MsaFullResult): string {
  const lines: string[] = [];
  for (const seq of msa.sequences) {
    lines.push(`>${seq.name || seq.id}`);
    const s = seq.alignedSequence;
    for (let i = 0; i < s.length; i += 80) {
      lines.push(s.slice(i, i + 80));
    }
  }
  return lines.join("\n") + (lines.length > 0 ? "\n" : "");
}

/**
 * Render an MSA result to a clean, publication-ready standalone vector SVG string.
 */
export function exportMsaToSvg(
  msa: MsaFullResult,
  options: {
    theme?: CanvasThemeMode;
    colorMode?: MsaColorMode;
    maxCols?: number;
  } = {},
): string {
  const themeMode = options.theme ?? "light";
  const isDark = themeMode === "dark";
  const colorMode = options.colorMode ?? "nucleotide";
  const cols = Math.min(msa.alignmentLength, options.maxCols ?? 400);
  const rows = msa.sequences.length;
  const entropies = computeColumnEntropies(msa);

  const width = GUTTER_WIDTH + cols * CELL_WIDTH + 16;
  const height = HEADER_HEIGHT + rows * ROW_HEIGHT + 16;
  const bg = isDark ? "#0D1118" : "#FFFFFF";
  const headerBg = isDark ? "#111827" : "#F8FAFC";
  const border = isDark ? "#1E293B" : "#E2E8F0";
  const fg = isDark ? "#E2E8F0" : "#0F172A";
  const muted = isDark ? "#94A3B8" : "#64748B";

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="${bg}" />`,
    `<rect x="0" y="0" width="${width}" height="${HEADER_HEIGHT}" fill="${headerBg}" />`,
    `<rect x="0" y="0" width="${GUTTER_WIDTH}" height="${height}" fill="${headerBg}" />`,
    `<line x1="${GUTTER_WIDTH}" y1="0" x2="${GUTTER_WIDTH}" y2="${height}" stroke="${border}" stroke-width="1" />`,
    `<line x1="0" y1="${HEADER_HEIGHT}" x2="${width}" y2="${HEADER_HEIGHT}" stroke="${border}" stroke-width="1" />`,
    `<g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="11">`,
    `<text x="10" y="16" fill="${muted}" font-size="10" font-weight="600">POSITION</text>`,
    `<text x="10" y="${RULER_HEIGHT + 25}" fill="${muted}" font-size="10" font-weight="600">ENTROPY</text>`,
    `<text x="10" y="${RULER_HEIGHT + ENTROPY_HEIGHT + 16}" fill="${fg}" font-size="10" font-weight="700">Consensus</text>`,
  ];

  // Ruler, entropy bars, consensus
  for (let c = 0; c < cols; c++) {
    const x = GUTTER_WIDTH + c * CELL_WIDTH;
    const pos1 = c + 1;
    if (pos1 === 1 || pos1 % 10 === 0) {
      parts.push(
        `<line x1="${x + CELL_WIDTH / 2}" y1="${RULER_HEIGHT - 5}" x2="${x + CELL_WIDTH / 2}" y2="${RULER_HEIGHT}" stroke="${muted}" stroke-width="1" />`,
      );
      parts.push(
        `<text x="${x + 2}" y="14" fill="${muted}" font-size="9">${pos1}</text>`,
      );
    }
    const ent = entropies[c]?.infoScore ?? 0;
    const barH = Math.max(2, Math.round(ent * (ENTROPY_HEIGHT - 10)));
    const barColor =
      ent >= 0.85 ? "#10B981" : ent >= 0.5 ? "#6366F1" : "#F59E0B";
    parts.push(
      `<rect x="${x + 2}" y="${RULER_HEIGHT + ENTROPY_HEIGHT - 4 - barH}" width="${CELL_WIDTH - 4}" height="${barH}" rx="1.5" fill="${barColor}" />`,
    );
    const consCh = msa.consensus[c] ?? "-";
    parts.push(
      `<text x="${x + CELL_WIDTH / 2}" y="${RULER_HEIGHT + ENTROPY_HEIGHT + 16}" text-anchor="middle" fill="${fg}" font-weight="700">${escapeXml(consCh)}</text>`,
    );
  }

  // Rows
  const refSeq = msa.sequences[0]?.alignedSequence ?? "";
  for (let r = 0; r < rows; r++) {
    const seq = msa.sequences[r];
    const y = HEADER_HEIGHT + r * ROW_HEIGHT;
    const label = (seq.name || seq.id).slice(0, 20);
    parts.push(
      `<text x="10" y="${y + 15}" fill="${fg}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="11" font-weight="${r === 0 && colorMode === "diff_ref" ? "700" : "500"}">${escapeXml(label)}</text>`,
    );
    for (let c = 0; c < cols; c++) {
      const ch = seq.alignedSequence[c] ?? "-";
      const refCh = refSeq[c] ?? "-";
      const style = getCellStyle(ch, refCh, r, colorMode, isDark);
      const x = GUTTER_WIDTH + c * CELL_WIDTH;
      if (style.bg) {
        parts.push(
          `<rect x="${x + 0.5}" y="${y + 1}" width="${CELL_WIDTH - 1}" height="${ROW_HEIGHT - 2}" rx="2" fill="${style.bg}" />`,
        );
      }
      parts.push(
        `<text x="${x + CELL_WIDTH / 2}" y="${y + 15}" text-anchor="middle" fill="${style.fg}" font-weight="600">${escapeXml(style.glyph)}</text>`,
      );
    }
  }

  parts.push("</g></svg>");
  return parts.join("\n");
}

export function downloadMsaFile(
  content: string,
  fileName: string,
  mimeType: string,
): void {
  void saveExportFile({ filename: fileName, content, mimeType });
}

export const MsaCanvas = forwardRef<MsaCanvasHandle, MsaCanvasProps>(
  (
    {
      msa,
      theme = "dark",
      colorMode = "nucleotide",
      fontPreset,
      height = 300,
      className = "",
      onColumnClick,
    },
    ref,
  ) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [size, setSize] = useState<{ width: number; height: number }>({
      width: 720,
      height,
    });
    const [scrollX, setScrollX] = useState(0);
    const [scrollY, setScrollY] = useState(0);
    const [hoverCell, setHoverCell] = useState<{
      row: number;
      col: number;
      x: number;
      y: number;
    } | null>(null);

    const dragRef = useRef<{
      active: boolean;
      mode: "pan" | "hscroll" | "vscroll";
      startX: number;
      startY: number;
      startScrollX: number;
      startScrollY: number;
      moved: boolean;
    }>({
      active: false,
      mode: "pan",
      startX: 0,
      startY: 0,
      startScrollX: 0,
      startScrollY: 0,
      moved: false,
    });

    const dpr = useDevicePixelRatio();
    const [fontTick, setFontTick] = useState(0);
    const bumpFontTick = useCallback(() => setFontTick((v) => v + 1), []);
    useCanvasFontReady(bumpFontTick);

    const entropies = useMemo(() => computeColumnEntropies(msa), [msa]);

    const ungappedCoords = useMemo(() => {
      return msa.sequences.map((s) => {
        const arr = new Int32Array(s.alignedSequence.length);
        let pos = 0;
        for (let i = 0; i < s.alignedSequence.length; i++) {
          if (s.alignedSequence[i] !== "-") {
            pos++;
            arr[i] = pos;
          } else {
            arr[i] = -1;
          }
        }
        return arr;
      });
    }, [msa]);

    const viewportW = Math.max(40, size.width - GUTTER_WIDTH - SCROLLBAR_SIZE);
    const viewportH = Math.max(40, size.height - HEADER_HEIGHT - SCROLLBAR_SIZE);
    const totalGridW = msa.alignmentLength * CELL_WIDTH;
    const totalGridH = msa.sequences.length * ROW_HEIGHT;
    const maxScrollX = Math.max(0, totalGridW - viewportW);
    const maxScrollY = Math.max(0, totalGridH - viewportH);

    useEffect(() => {
      setScrollX((prev) => Math.max(0, Math.min(prev, maxScrollX)));
      setScrollY((prev) => Math.max(0, Math.min(prev, maxScrollY)));
    }, [maxScrollX, maxScrollY]);

    useImperativeHandle(
      ref,
      () => ({
        exportSvg: () => exportMsaToSvg(msa, { theme, colorMode }),
        exportClustal: () => exportMsaToClustal(msa),
        exportAlignedFasta: () => exportMsaToAlignedFasta(msa),
        downloadSvg: (fileName = "pstash_msa.svg") =>
          downloadMsaFile(exportMsaToSvg(msa, { theme, colorMode }), fileName, "image/svg+xml"),
        downloadClustal: (fileName = "pstash_msa.aln") =>
          downloadMsaFile(exportMsaToClustal(msa), fileName, "text/plain;charset=utf-8"),
        downloadAlignedFasta: (fileName = "pstash_msa_aligned.fasta") =>
          downloadMsaFile(exportMsaToAlignedFasta(msa), fileName, "text/plain;charset=utf-8"),
      }),
      [msa, theme, colorMode],
    );

    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const update = () => {
        const rect = el.getBoundingClientRect();
        if (rect.width > 20) {
          setSize({
            width: Math.floor(rect.width),
            height,
          });
        }
      };
      update();
      if (typeof ResizeObserver === "undefined") return;
      const obs = new ResizeObserver(update);
      obs.observe(el);
      return () => obs.disconnect();
    }, [height]);

    const draw = useCallback(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const w = size.width;
      const h = size.height;
      const ctx = setupRetinaCanvas(canvas, w, h, { dpr });
      if (!ctx) return;

      const t = getCanvasTheme(theme, { fontPreset });
      const isDark = theme === "dark";

      // Clear background
      ctx.fillStyle = t.bg;
      ctx.fillRect(0, 0, w, h);

      if (msa.sequences.length === 0 || msa.alignmentLength === 0) {
        ctx.font = `500 12px ${t.fontSans}`;
        ctx.fillStyle = t.textMuted;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("Select 2+ sequences and run alignment to inspect MSA", w / 2, h / 2);
        return;
      }

      const gridRight = w - SCROLLBAR_SIZE;
      const gridBottom = h - SCROLLBAR_SIZE;
      const firstCol = Math.max(0, Math.floor(scrollX / CELL_WIDTH));
      const lastCol = Math.min(
        msa.alignmentLength - 1,
        Math.ceil((scrollX + viewportW) / CELL_WIDTH),
      );
      const firstRow = Math.max(0, Math.floor(scrollY / ROW_HEIGHT));
      const lastRow = Math.min(
        msa.sequences.length - 1,
        Math.ceil((scrollY + viewportH) / ROW_HEIGHT),
      );

      // 1. Virtualized sequence grid
      ctx.save();
      ctx.beginPath();
      ctx.rect(GUTTER_WIDTH, HEADER_HEIGHT, viewportW, viewportH);
      ctx.clip();

      const refSeq = msa.sequences[0]?.alignedSequence ?? "";
      ctx.font = `600 11px ${t.fontMono}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      for (let r = firstRow; r <= lastRow; r++) {
        const y = HEADER_HEIGHT + r * ROW_HEIGHT - scrollY;
        const seq = msa.sequences[r].alignedSequence;

        // Subtle zebra banding
        if (r % 2 === 1) {
          ctx.fillStyle = isDark ? "rgba(255,255,255,0.02)" : "rgba(15,23,42,0.02)";
          ctx.fillRect(GUTTER_WIDTH, y, viewportW, ROW_HEIGHT);
        }

        for (let c = firstCol; c <= lastCol; c++) {
          const x = GUTTER_WIDTH + c * CELL_WIDTH - scrollX;
          const ch = seq[c] ?? "-";
          const refCh = refSeq[c] ?? "-";
          const style = getCellStyle(ch, refCh, r, colorMode, isDark);
          if (style.bg) {
            ctx.fillStyle = style.bg;
            ctx.fillRect(x + 0.5, y + 1, CELL_WIDTH - 1, ROW_HEIGHT - 2);
          }
          ctx.fillStyle = style.fg;
          ctx.fillText(style.glyph, x + CELL_WIDTH / 2, y + ROW_HEIGHT / 2 + 0.5);
        }
      }

      // Hover column & row highlight
      if (hoverCell) {
        const hx = GUTTER_WIDTH + hoverCell.col * CELL_WIDTH - scrollX;
        const hy = HEADER_HEIGHT + hoverCell.row * ROW_HEIGHT - scrollY;
        ctx.fillStyle = isDark ? "rgba(99, 102, 241, 0.16)" : "rgba(79, 70, 229, 0.12)";
        ctx.fillRect(hx, HEADER_HEIGHT, CELL_WIDTH, viewportH);
        if (hoverCell.row >= 0 && hoverCell.row < msa.sequences.length) {
          ctx.strokeStyle = isDark ? "#818CF8" : "#4F46E5";
          ctx.lineWidth = 1.25;
          ctx.strokeRect(hx + 0.5, hy + 0.5, CELL_WIDTH - 1, ROW_HEIGHT - 1);
        }
      }
      ctx.restore();

      // 2. Top header (Ruler + Shannon Entropy Conservation + Consensus)
      ctx.save();
      ctx.fillStyle = t.bgElevated;
      ctx.fillRect(GUTTER_WIDTH, 0, viewportW, HEADER_HEIGHT);
      ctx.beginPath();
      ctx.rect(GUTTER_WIDTH, 0, viewportW, HEADER_HEIGHT);
      ctx.clip();

      for (let c = firstCol; c <= lastCol; c++) {
        const x = GUTTER_WIDTH + c * CELL_WIDTH - scrollX;
        const pos1 = c + 1;

        // Coordinate ruler ticks
        if (pos1 === 1 || pos1 % 10 === 0) {
          const tx = snapHairline(x + CELL_WIDTH / 2, dpr);
          ctx.strokeStyle = t.ringTickMajor;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(tx, RULER_HEIGHT - 6);
          ctx.lineTo(tx, RULER_HEIGHT);
          ctx.stroke();

          ctx.font = `500 9.5px ${t.fontMono}`;
          ctx.fillStyle = t.textMuted;
          ctx.textAlign = "left";
          ctx.textBaseline = "top";
          ctx.fillText(String(pos1), x + 2, 4);
        } else if (pos1 % 5 === 0) {
          const tx = snapHairline(x + CELL_WIDTH / 2, dpr);
          ctx.strokeStyle = t.ringTick;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(tx, RULER_HEIGHT - 3.5);
          ctx.lineTo(tx, RULER_HEIGHT);
          ctx.stroke();
        }

        // Shannon-entropy conservation bar
        const info = entropies[c]?.infoScore ?? 0;
        const barMaxH = ENTROPY_HEIGHT - 8;
        const barH = Math.max(1.5, info * barMaxH);
        const barY = RULER_HEIGHT + ENTROPY_HEIGHT - 3 - barH;
        ctx.fillStyle =
          info >= 0.85
            ? isDark
              ? "#10B981"
              : "#059669"
            : info >= 0.5
              ? isDark
                ? "#6366F1"
                : "#4F46E5"
              : isDark
                ? "#F59E0B"
                : "#D97706";
        ctx.fillRect(x + 2, barY, CELL_WIDTH - 4, barH);

        // Consensus row
        const consCh = msa.consensus[c] ?? "-";
        const consY = RULER_HEIGHT + ENTROPY_HEIGHT;
        if (hoverCell && hoverCell.col === c) {
          ctx.fillStyle = isDark ? "rgba(99, 102, 241, 0.25)" : "rgba(79, 70, 229, 0.15)";
          ctx.fillRect(x, consY, CELL_WIDTH, CONSENSUS_HEIGHT);
        }
        ctx.font = `700 11px ${t.fontMono}`;
        ctx.fillStyle = consCh === "-" ? t.textMuted : t.textPrimary;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(consCh, x + CELL_WIDTH / 2, consY + CONSENSUS_HEIGHT / 2 + 0.5);
      }
      ctx.restore();

      // 3. Left Name Gutter
      ctx.save();
      ctx.fillStyle = t.bgElevated;
      ctx.fillRect(0, 0, GUTTER_WIDTH, gridBottom);

      // Gutter header labels
      ctx.font = `600 9.5px ${t.fontSans}`;
      ctx.fillStyle = t.textMuted;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText("ALIGNMENT COL", 10, RULER_HEIGHT / 2);
      ctx.fillText("CONSERVATION (BITS)", 10, RULER_HEIGHT + ENTROPY_HEIGHT / 2);
      ctx.font = `700 10.5px ${t.fontSans}`;
      ctx.fillStyle = t.textPrimary;
      ctx.fillText("Consensus", 10, RULER_HEIGHT + ENTROPY_HEIGHT + CONSENSUS_HEIGHT / 2);

      // Gutter sequence names (clipped to row area)
      ctx.beginPath();
      ctx.rect(0, HEADER_HEIGHT, GUTTER_WIDTH, viewportH);
      ctx.clip();

      for (let r = firstRow; r <= lastRow; r++) {
        const y = HEADER_HEIGHT + r * ROW_HEIGHT - scrollY;
        const seq = msa.sequences[r];
        const isRef = r === 0 && colorMode === "diff_ref";
        if (hoverCell && hoverCell.row === r) {
          ctx.fillStyle = isDark ? "rgba(99, 102, 241, 0.14)" : "rgba(79, 70, 229, 0.1)";
          ctx.fillRect(0, y, GUTTER_WIDTH, ROW_HEIGHT);
        }
        ctx.font = `${isRef ? "700" : "500"} 11px ${t.fontSans}`;
        ctx.fillStyle = isRef ? (isDark ? "#6EE7B7" : "#047857") : t.textPrimary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        const displayName = isRef ? `★ ${seq.name || seq.id}` : seq.name || seq.id;
        ctx.fillText(
          truncateTextWithEllipsis(ctx, displayName, GUTTER_WIDTH - 18),
          10,
          y + ROW_HEIGHT / 2 + 0.5,
        );
      }
      ctx.restore();

      // 4. Crisp structural borders
      ctx.strokeStyle = t.border;
      ctx.lineWidth = 1;
      const gx = snapHairline(GUTTER_WIDTH, dpr);
      const ry = snapHairline(RULER_HEIGHT, dpr);
      const ey = snapHairline(RULER_HEIGHT + ENTROPY_HEIGHT, dpr);
      const hy = snapHairline(HEADER_HEIGHT, dpr);
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, gridBottom);
      ctx.moveTo(0, ry);
      ctx.lineTo(gridRight, ry);
      ctx.moveTo(0, ey);
      ctx.lineTo(gridRight, ey);
      ctx.moveTo(0, hy);
      ctx.lineTo(gridRight, hy);
      ctx.stroke();

      // 5. Scrollbars
      // Horizontal scrollbar track
      ctx.fillStyle = t.bgSubtle;
      ctx.fillRect(GUTTER_WIDTH, gridBottom, viewportW, SCROLLBAR_SIZE);
      if (maxScrollX > 0) {
        const thumbW = Math.max(28, (viewportW / totalGridW) * viewportW);
        const thumbX = GUTTER_WIDTH + (scrollX / maxScrollX) * (viewportW - thumbW);
        ctx.fillStyle = isDark ? "#475569" : "#94A3B8";
        ctx.fillRect(thumbX, gridBottom + 2, thumbW, SCROLLBAR_SIZE - 4);
      }

      // Vertical scrollbar track
      ctx.fillStyle = t.bgSubtle;
      ctx.fillRect(gridRight, HEADER_HEIGHT, SCROLLBAR_SIZE, viewportH);
      if (maxScrollY > 0) {
        const thumbH = Math.max(24, (viewportH / totalGridH) * viewportH);
        const thumbY = HEADER_HEIGHT + (scrollY / maxScrollY) * (viewportH - thumbH);
        ctx.fillStyle = isDark ? "#475569" : "#94A3B8";
        ctx.fillRect(gridRight + 2, thumbY, SCROLLBAR_SIZE - 4, thumbH);
      }

      // Corner cap
      ctx.fillStyle = t.bgElevated;
      ctx.fillRect(gridRight, gridBottom, SCROLLBAR_SIZE, SCROLLBAR_SIZE);

      // 6. Floating hover HUD tooltip
      if (hoverCell && hoverCell.col >= 0 && hoverCell.col < msa.alignmentLength) {
        const col = hoverCell.col;
        const ent = entropies[col];
        const consPct = Math.round((msa.conservation[col] ?? 0) * 100);
        const consChar = msa.consensus[col] ?? "-";
        const inRow = hoverCell.row >= 0 && hoverCell.row < msa.sequences.length;
        const seqEntry = inRow ? msa.sequences[hoverCell.row] : null;
        const seqCh = seqEntry ? seqEntry.alignedSequence[col] ?? "-" : consChar;
        const ungapped = inRow ? ungappedCoords[hoverCell.row]?.[col] ?? -1 : -1;

        const title = seqEntry
          ? `${seqEntry.name || seqEntry.id} · Col ${col + 1}`
          : `Alignment Column ${col + 1}`;
        const lines: string[] = [
          seqEntry
            ? `Residue: ${seqCh} ${ungapped > 0 ? `(pos ${ungapped})` : "(gap)"} · Consensus: ${consChar}`
            : `Consensus: ${consChar}`,
          `Conservation: ${consPct}% · Entropy: ${(ent?.entropyBits ?? 0).toFixed(2)} bits`,
        ];
        drawCanvasTooltip(ctx, t, w, h, hoverCell.x, hoverCell.y, title, lines, "#6366F1");
      }
    }, [
      size,
      dpr,
      theme,
      fontPreset,
      fontTick,
      msa,
      colorMode,
      entropies,
      ungappedCoords,
      scrollX,
      scrollY,
      viewportW,
      viewportH,
      totalGridW,
      totalGridH,
      maxScrollX,
      maxScrollY,
      hoverCell,
    ]);

    useEffect(() => {
      draw();
    }, [draw]);

    const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
      e.preventDefault();
      const dx = Math.abs(e.deltaX) > 0 ? e.deltaX : e.shiftKey ? e.deltaY : 0;
      const dy = !e.shiftKey && Math.abs(e.deltaX) === 0 ? e.deltaY : 0;
      if (dx !== 0) {
        setScrollX((prev) => Math.max(0, Math.min(maxScrollX, prev + dx)));
      }
      if (dy !== 0) {
        if (maxScrollY > 0) {
          setScrollY((prev) => Math.max(0, Math.min(maxScrollY, prev + dy)));
        } else if (maxScrollX > 0) {
          // If no vertical overflow, vertical wheel smoothly scrolls alignment horizontally!
          setScrollX((prev) => Math.max(0, Math.min(maxScrollX, prev + dy)));
        }
      }
    };

    const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const gridRight = size.width - SCROLLBAR_SIZE;
      const gridBottom = size.height - SCROLLBAR_SIZE;

      if (y >= gridBottom && x >= GUTTER_WIDTH && x <= gridRight && maxScrollX > 0) {
        dragRef.current = {
          active: true,
          mode: "hscroll",
          startX: x,
          startY: y,
          startScrollX: scrollX,
          startScrollY: scrollY,
          moved: true,
        };
        const frac = (x - GUTTER_WIDTH) / Math.max(1, viewportW);
        setScrollX(Math.max(0, Math.min(maxScrollX, frac * maxScrollX)));
        return;
      }

      if (x >= gridRight && y >= HEADER_HEIGHT && y <= gridBottom && maxScrollY > 0) {
        dragRef.current = {
          active: true,
          mode: "vscroll",
          startX: x,
          startY: y,
          startScrollX: scrollX,
          startScrollY: scrollY,
          moved: true,
        };
        const frac = (y - HEADER_HEIGHT) / Math.max(1, viewportH);
        setScrollY(Math.max(0, Math.min(maxScrollY, frac * maxScrollY)));
        return;
      }

      if (x >= GUTTER_WIDTH && x < gridRight) {
        dragRef.current = {
          active: true,
          mode: "pan",
          startX: x,
          startY: y,
          startScrollX: scrollX,
          startScrollY: scrollY,
          moved: false,
        };
      }
    };

    const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const drag = dragRef.current;

      if (drag.active) {
        const dx = x - drag.startX;
        const dy = y - drag.startY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;

        if (drag.mode === "hscroll" && maxScrollX > 0) {
          const frac = (x - GUTTER_WIDTH) / Math.max(1, viewportW);
          setScrollX(Math.max(0, Math.min(maxScrollX, frac * maxScrollX)));
        } else if (drag.mode === "vscroll" && maxScrollY > 0) {
          const frac = (y - HEADER_HEIGHT) / Math.max(1, viewportH);
          setScrollY(Math.max(0, Math.min(maxScrollY, frac * maxScrollY)));
        } else {
          setScrollX(Math.max(0, Math.min(maxScrollX, drag.startScrollX - dx)));
          setScrollY(Math.max(0, Math.min(maxScrollY, drag.startScrollY - dy)));
        }
        return;
      }

      const gridRight = size.width - SCROLLBAR_SIZE;
      const gridBottom = size.height - SCROLLBAR_SIZE;
      if (x >= GUTTER_WIDTH && x < gridRight && y >= 0 && y < gridBottom) {
        const col = Math.floor((x - GUTTER_WIDTH + scrollX) / CELL_WIDTH);
        const row =
          y >= HEADER_HEIGHT
            ? Math.floor((y - HEADER_HEIGHT + scrollY) / ROW_HEIGHT)
            : -1;
        if (col >= 0 && col < msa.alignmentLength) {
          setHoverCell({ row, col, x, y });
          return;
        }
      }
      setHoverCell(null);
    };

    const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const drag = dragRef.current;
      const wasClick = drag.active && !drag.moved && drag.mode === "pan";
      dragRef.current.active = false;
      if (wasClick && onColumnClick) {
        const rect = e.currentTarget.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const col = Math.floor((x - GUTTER_WIDTH + scrollX) / CELL_WIDTH);
        if (col >= 0 && col < msa.alignmentLength) {
          onColumnClick(col);
        }
      }
    };

    return (
      <div
        ref={containerRef}
        className={`relative w-full select-none overflow-hidden rounded-lg border ${
          theme === "dark" ? "border-slate-800 bg-[#0D1118]" : "border-slate-200 bg-white"
        } ${className}`}
        style={{ height }}
      >
        <canvas
          ref={canvasRef}
          style={{ width: size.width, height: size.height, display: "block" }}
          className="cursor-grab active:cursor-grabbing"
          onWheel={handleWheel}
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={handleMouseUp}
          onMouseLeave={() => {
            dragRef.current.active = false;
            setHoverCell(null);
          }}
        />
      </div>
    );
  },
);

MsaCanvas.displayName = "MsaCanvas";
