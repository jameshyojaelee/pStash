/**
 * PhyloTreeCanvas — High-DPI Retina HTML5 Canvas 2D Phylogenetic Tree Viewer.
 *
 * Renders:
 * - Orthogonal phylogram (branch lengths proportional to evolutionary distance)
 *   or flush-right cladogram (topological depth)
 * - Crisp internal node dots, terminal leaf dots, and non-overlapping leaf labels
 * - Optional branch length callouts and bottom evolutionary distance scale bar
 * - Interactive node/leaf hover HUD tooltip
 * - Standalone vector SVG and Newick (`.nwk`) copy/download helpers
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
import type { PhyloNode, PhyloTreeResult } from "@pstash/bio-core";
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
} from "./theme";

export interface PhyloTreeCanvasProps {
  tree: PhyloTreeResult;
  theme?: CanvasThemeMode;
  cladogram?: boolean;
  fontPreset?: FontPreset;
  height?: number;
  className?: string;
  onLeafClick?: (leaf: PhyloNode) => void;
}

export interface PhyloTreeCanvasHandle {
  exportSvg: () => string;
  exportNewick: () => string;
  downloadSvg: (fileName?: string) => void;
  downloadNewick: (fileName?: string) => void;
}

interface LayoutNode {
  node: PhyloNode;
  parent: LayoutNode | null;
  children: LayoutNode[];
  isLeaf: boolean;
  leafCount: number;
  depthFromRoot: number;
  distFromRoot: number;
  heightToLeaf: number;
  x: number;
  y: number;
}

interface TreeLayout {
  nodes: LayoutNode[];
  leaves: LayoutNode[];
  root: LayoutNode;
  maxDist: number;
  usedTopologicalFallback: boolean;
  plotLeft: number;
  plotRight: number;
  plotTop: number;
  plotBottom: number;
  labelAreaWidth: number;
}

const PAD_LEFT = 24;
const PAD_TOP = 24;
const PAD_BOTTOM = 48;
const PAD_RIGHT = 16;

function computeTreeLayout(
  root: PhyloNode,
  width: number,
  height: number,
  cladogram: boolean,
): TreeLayout {
  const allNodes: LayoutNode[] = [];
  const leaves: LayoutNode[] = [];

  const build = (
    node: PhyloNode,
    parent: LayoutNode | null,
    depth: number,
    dist: number,
  ): LayoutNode => {
    const ln: LayoutNode = {
      node,
      parent,
      children: [],
      isLeaf: node.children.length === 0,
      leafCount: 0,
      depthFromRoot: depth,
      distFromRoot: dist,
      heightToLeaf: 0,
      x: 0,
      y: 0,
    };
    allNodes.push(ln);

    if (node.children.length === 0) {
      ln.leafCount = 1;
      ln.heightToLeaf = 0;
      leaves.push(ln);
    } else {
      let maxH = 0;
      let count = 0;
      for (const c of node.children) {
        const len = Number.isFinite(c.branchLength) ? Math.max(0, c.branchLength) : 0;
        const childLn = build(c, ln, depth + 1, dist + len);
        ln.children.push(childLn);
        count += childLn.leafCount;
        if (childLn.heightToLeaf + 1 > maxH) maxH = childLn.heightToLeaf + 1;
      }
      ln.leafCount = count;
      ln.heightToLeaf = maxH;
    }
    return ln;
  };

  const layoutRoot = build(root, null, 0, 0);

  const longestLabelChars = leaves.reduce(
    (max, l) => Math.max(max, (l.node.name || l.node.id).length),
    8,
  );
  const labelAreaWidth = Math.min(Math.max(115, longestLabelChars * 7.2 + 20), Math.floor(width * 0.42));
  const plotLeft = PAD_LEFT;
  const plotRight = Math.max(plotLeft + 80, width - labelAreaWidth - PAD_RIGHT);
  const plotTop = PAD_TOP;
  const plotBottom = Math.max(plotTop + 40, height - PAD_BOTTOM);
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  // Vertical coordinates: evenly distribute leaves, center internal nodes between first & last child
  const leafSpan = Math.max(1, leaves.length - 1);
  for (let i = 0; i < leaves.length; i++) {
    leaves[i].y =
      leaves.length === 1
        ? plotTop + plotH / 2
        : plotTop + (i / leafSpan) * plotH;
  }

  const assignInternalY = (ln: LayoutNode): number => {
    if (ln.isLeaf) return ln.y;
    for (const c of ln.children) {
      assignInternalY(c);
    }
    const firstY = ln.children[0].y;
    const lastY = ln.children[ln.children.length - 1].y;
    ln.y = (firstY + lastY) / 2;
    return ln.y;
  };
  assignInternalY(layoutRoot);

  // Horizontal coordinates
  const maxDist = leaves.reduce((m, l) => Math.max(m, l.distFromRoot), 0);
  const maxHeight = Math.max(1, layoutRoot.heightToLeaf);
  const usedTopologicalFallback = !cladogram && maxDist <= 1e-9;

  for (const ln of allNodes) {
    if (cladogram || usedTopologicalFallback) {
      if (ln.isLeaf) {
        ln.x = plotRight;
      } else {
        const frac = (maxHeight - ln.heightToLeaf) / maxHeight;
        ln.x = plotLeft + frac * plotW;
      }
    } else {
      ln.x = plotLeft + (ln.distFromRoot / maxDist) * plotW;
    }
  }

  return {
    nodes: allNodes,
    leaves,
    root: layoutRoot,
    maxDist,
    usedTopologicalFallback,
    plotLeft,
    plotRight,
    plotTop,
    plotBottom,
    labelAreaWidth,
  };
}

function computeNiceScaleBar(maxDist: number): number {
  if (maxDist <= 0 || !Number.isFinite(maxDist)) return 0.1;
  const target = maxDist * 0.25;
  const exp = Math.floor(Math.log10(target));
  const base = Math.pow(10, exp);
  const norm = target / base;
  const mult = norm <= 1.5 ? 1 : norm <= 3.5 ? 2 : norm <= 7.5 ? 5 : 10;
  return Number((mult * base).toPrecision(2));
}

function formatMethodLabel(tree: PhyloTreeResult): string {
  const method = tree.method === "upgma" ? "UPGMA" : "Neighbor-Joining";
  const modelMap: Record<PhyloTreeResult["model"], string> = {
    p_distance: "p-distance",
    jukes_cantor: "Jukes-Cantor",
    kimura_2p: "Kimura 2P",
    poisson: "Poisson",
  };
  return `${method} · ${modelMap[tree.model] ?? tree.model}`;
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
 * Render a phylogenetic tree to a publication-ready vector SVG string.
 */
export function exportPhyloTreeToSvg(
  tree: PhyloTreeResult,
  options: {
    theme?: CanvasThemeMode;
    cladogram?: boolean;
    width?: number;
    height?: number;
  } = {},
): string {
  const themeMode = options.theme ?? "light";
  const isDark = themeMode === "dark";
  const cladogram = Boolean(options.cladogram);
  const width = options.width ?? 760;
  const leafCount = Math.max(2, tree.labels.length);
  const height = options.height ?? Math.max(240, leafCount * 32 + 90);
  const layout = computeTreeLayout(tree.root, width, height, cladogram);

  const bg = isDark ? "#0D1118" : "#FFFFFF";
  const branchColor = isDark ? "#94A3B8" : "#475569";
  const nodeColor = isDark ? "#818CF8" : "#4F46E5";
  const leafDotColor = isDark ? "#34D399" : "#059669";
  const fg = isDark ? "#E2E8F0" : "#0F172A";
  const muted = isDark ? "#94A3B8" : "#64748B";

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="${bg}" />`,
    `<g stroke-linecap="round" stroke-linejoin="round">`,
  ];

  // Orthogonal branches
  for (const ln of layout.nodes) {
    if (!ln.isLeaf && ln.children.length > 0) {
      const yMin = ln.children[0].y;
      const yMax = ln.children[ln.children.length - 1].y;
      parts.push(
        `<line x1="${ln.x.toFixed(1)}" y1="${yMin.toFixed(1)}" x2="${ln.x.toFixed(1)}" y2="${yMax.toFixed(1)}" stroke="${branchColor}" stroke-width="1.6" />`,
      );
      for (const child of ln.children) {
        parts.push(
          `<line x1="${ln.x.toFixed(1)}" y1="${child.y.toFixed(1)}" x2="${child.x.toFixed(1)}" y2="${child.y.toFixed(1)}" stroke="${branchColor}" stroke-width="1.6" />`,
        );
        if (!cladogram && !layout.usedTopologicalFallback && child.x - ln.x > 40) {
          const midX = (ln.x + child.x) / 2;
          parts.push(
            `<text x="${midX.toFixed(1)}" y="${(child.y - 4).toFixed(1)}" text-anchor="middle" fill="${muted}" font-family="ui-monospace, Menlo, monospace" font-size="9">${child.node.branchLength.toFixed(3)}</text>`,
          );
        }
      }
    }
  }

  // Nodes & labels
  for (const ln of layout.nodes) {
    if (ln.isLeaf) {
      parts.push(
        `<circle cx="${ln.x.toFixed(1)}" cy="${ln.y.toFixed(1)}" r="3.2" fill="${leafDotColor}" stroke="${bg}" stroke-width="1" />`,
      );
      const label = ln.node.name || ln.node.id;
      parts.push(
        `<text x="${(ln.x + 10).toFixed(1)}" y="${(ln.y + 4).toFixed(1)}" fill="${fg}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="11.5" font-weight="500">${escapeXml(label)}</text>`,
      );
    } else {
      parts.push(
        `<circle cx="${ln.x.toFixed(1)}" cy="${ln.y.toFixed(1)}" r="3.4" fill="${nodeColor}" stroke="${bg}" stroke-width="1.2" />`,
      );
    }
  }

  // Bottom scale bar
  const scaleY = height - 20;
  if (!cladogram && !layout.usedTopologicalFallback && layout.maxDist > 0) {
    const barUnit = computeNiceScaleBar(layout.maxDist);
    const plotW = layout.plotRight - layout.plotLeft;
    const barPx = Math.max(24, (barUnit / layout.maxDist) * plotW);
    const x0 = layout.plotLeft;
    const x1 = x0 + barPx;
    parts.push(
      `<line x1="${x0.toFixed(1)}" y1="${scaleY}" x2="${x1.toFixed(1)}" y2="${scaleY}" stroke="${fg}" stroke-width="1.5" />`,
      `<line x1="${x0.toFixed(1)}" y1="${scaleY - 4}" x2="${x0.toFixed(1)}" y2="${scaleY + 4}" stroke="${fg}" stroke-width="1.5" />`,
      `<line x1="${x1.toFixed(1)}" y1="${scaleY - 4}" x2="${x1.toFixed(1)}" y2="${scaleY + 4}" stroke="${fg}" stroke-width="1.5" />`,
      `<text x="${((x0 + x1) / 2).toFixed(1)}" y="${scaleY - 7}" text-anchor="middle" fill="${muted}" font-family="ui-monospace, Menlo, monospace" font-size="10">${barUnit} subst/site</text>`,
    );
  } else {
    parts.push(
      `<text x="${layout.plotLeft}" y="${scaleY}" fill="${muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="10">${cladogram ? "Cladogram (topology only)" : "Zero divergence (identical sequences)"}</text>`,
    );
  }

  parts.push(
    `<text x="${width - PAD_RIGHT}" y="${scaleY}" text-anchor="end" fill="${muted}" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="10">${escapeXml(formatMethodLabel(tree))}</text>`,
  );

  parts.push("</g></svg>");
  return parts.join("\n");
}

export function downloadPhyloFile(
  content: string,
  fileName: string,
  mimeType: string,
): void {
  void saveExportFile({ filename: fileName, content, mimeType });
}

export const PhyloTreeCanvas = forwardRef<PhyloTreeCanvasHandle, PhyloTreeCanvasProps>(
  (
    {
      tree,
      theme = "dark",
      cladogram = false,
      fontPreset,
      height = 260,
      className = "",
      onLeafClick,
    },
    ref,
  ) => {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const [size, setSize] = useState<{ width: number; height: number }>({
      width: 720,
      height,
    });
    const [hoveredNode, setHoveredNode] = useState<{
      ln: LayoutNode;
      x: number;
      y: number;
    } | null>(null);

    const dpr = useDevicePixelRatio();
    const [fontTick, setFontTick] = useState(0);
    const bumpFontTick = useCallback(() => setFontTick((v) => v + 1), []);
    useCanvasFontReady(bumpFontTick);

    const effectiveHeight = useMemo(
      () => Math.max(height, Math.min(540, tree.labels.length * 28 + 84)),
      [height, tree.labels.length],
    );

    const layout = useMemo(
      () => computeTreeLayout(tree.root, size.width, effectiveHeight, cladogram),
      [tree.root, size.width, effectiveHeight, cladogram],
    );

    useImperativeHandle(
      ref,
      () => ({
        exportSvg: () =>
          exportPhyloTreeToSvg(tree, {
            theme,
            cladogram,
            width: Math.max(680, size.width),
            height: effectiveHeight,
          }),
        exportNewick: () => tree.newick,
        downloadSvg: (fileName = "pstash_phylo_tree.svg") =>
          downloadPhyloFile(
            exportPhyloTreeToSvg(tree, {
              theme,
              cladogram,
              width: Math.max(680, size.width),
              height: effectiveHeight,
            }),
            fileName,
            "image/svg+xml",
          ),
        downloadNewick: (fileName = "pstash_phylo_tree.nwk") =>
          downloadPhyloFile(tree.newick, fileName, "text/plain;charset=utf-8"),
      }),
      [tree, theme, cladogram, size.width, effectiveHeight],
    );

    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const update = () => {
        const rect = el.getBoundingClientRect();
        if (rect.width > 20) {
          setSize({
            width: Math.floor(rect.width),
            height: effectiveHeight,
          });
        }
      };
      update();
      if (typeof ResizeObserver === "undefined") return;
      const obs = new ResizeObserver(update);
      obs.observe(el);
      return () => obs.disconnect();
    }, [effectiveHeight]);

    const draw = useCallback(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const w = size.width;
      const h = effectiveHeight;
      const ctx = setupRetinaCanvas(canvas, w, h, { dpr });
      if (!ctx) return;

      const t = getCanvasTheme(theme, { fontPreset });
      const isDark = theme === "dark";

      ctx.fillStyle = t.bg;
      ctx.fillRect(0, 0, w, h);

      if (tree.labels.length === 0) {
        ctx.font = `500 12px ${t.fontSans}`;
        ctx.fillStyle = t.textMuted;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("Run MSA with 2+ sequences to reconstruct phylogenetic tree", w / 2, h / 2);
        return;
      }

      const branchColor = isDark ? "#64748B" : "#475569";
      const branchHighlight = isDark ? "#818CF8" : "#4F46E5";
      const internalDot = isDark ? "#818CF8" : "#4F46E5";
      const leafDot = isDark ? "#34D399" : "#059669";

      // 1. Orthogonal branches
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      for (const ln of layout.nodes) {
        if (ln.isLeaf || ln.children.length === 0) continue;
        const x = snapHairline(ln.x, dpr);
        const yMin = snapHairline(ln.children[0].y, dpr);
        const yMax = snapHairline(ln.children[ln.children.length - 1].y, dpr);
        const isHoveredClade = hoveredNode?.ln === ln;

        ctx.strokeStyle = isHoveredClade ? branchHighlight : branchColor;
        ctx.lineWidth = isHoveredClade ? 2.2 : 1.5;

        // Vertical clade bar
        ctx.beginPath();
        ctx.moveTo(x, yMin);
        ctx.lineTo(x, yMax);
        ctx.stroke();

        // Horizontal child branches
        for (const child of ln.children) {
          const cy = snapHairline(child.y, dpr);
          const isChildHovered = isHoveredClade || hoveredNode?.ln === child;
          ctx.strokeStyle = isChildHovered ? branchHighlight : branchColor;
          ctx.lineWidth = isChildHovered ? 2.2 : 1.5;
          ctx.beginPath();
          ctx.moveTo(x, cy);
          ctx.lineTo(child.x, cy);
          ctx.stroke();

          // Branch length label on sufficiently wide phylogram branches
          if (
            !cladogram &&
            !layout.usedTopologicalFallback &&
            child.x - ln.x >= 44 &&
            child.node.branchLength > 0
          ) {
            ctx.font = `500 9.5px ${t.fontMono}`;
            ctx.fillStyle = t.textMuted;
            ctx.textAlign = "center";
            ctx.textBaseline = "bottom";
            ctx.fillText(
              child.node.branchLength.toFixed(3),
              (ln.x + child.x) / 2,
              child.y - 3,
            );
          }
        }
      }

      // 2. Nodes & leaf labels
      for (const ln of layout.nodes) {
        const isHovered = hoveredNode?.ln === ln;
        if (ln.isLeaf) {
          ctx.beginPath();
          ctx.arc(ln.x, ln.y, isHovered ? 5 : 3.5, 0, Math.PI * 2);
          ctx.fillStyle = isHovered ? branchHighlight : leafDot;
          ctx.fill();
          ctx.strokeStyle = t.bg;
          ctx.lineWidth = 1.25;
          ctx.stroke();

          const label = ln.node.name || ln.node.id;
          ctx.font = `${isHovered ? "700" : "500"} 11.5px ${t.fontSans}`;
          ctx.fillStyle = isHovered ? branchHighlight : t.textPrimary;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          const maxLabelW = Math.max(40, w - (ln.x + 12) - PAD_RIGHT);
          ctx.fillText(truncateTextWithEllipsis(ctx, label, maxLabelW), ln.x + 10, ln.y);
        } else {
          ctx.beginPath();
          ctx.arc(ln.x, ln.y, isHovered ? 5 : 3.5, 0, Math.PI * 2);
          ctx.fillStyle = isHovered ? leafDot : internalDot;
          ctx.fill();
          ctx.strokeStyle = t.bg;
          ctx.lineWidth = 1.25;
          ctx.stroke();
        }
      }

      // 3. Bottom scale bar & method metadata
      const scaleY = snapHairline(h - 18, dpr);
      const dividerY = snapHairline(h - 36, dpr);
      ctx.strokeStyle = t.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, dividerY);
      ctx.lineTo(w, dividerY);
      ctx.stroke();

      if (!cladogram && !layout.usedTopologicalFallback && layout.maxDist > 0) {
        const barUnit = computeNiceScaleBar(layout.maxDist);
        const plotW = layout.plotRight - layout.plotLeft;
        const barPx = Math.max(28, Math.min(plotW * 0.55, (barUnit / layout.maxDist) * plotW));
        const x0 = snapHairline(layout.plotLeft, dpr);
        const x1 = snapHairline(layout.plotLeft + barPx, dpr);

        ctx.strokeStyle = t.textPrimary;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(x0, scaleY);
        ctx.lineTo(x1, scaleY);
        ctx.moveTo(x0, scaleY - 4);
        ctx.lineTo(x0, scaleY + 4);
        ctx.moveTo(x1, scaleY - 4);
        ctx.lineTo(x1, scaleY + 4);
        ctx.stroke();

        ctx.font = `500 10px ${t.fontMono}`;
        ctx.fillStyle = t.textSecondary;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(`${barUnit} substitutions / site`, x1 + 8, scaleY);
      } else {
        ctx.font = `500 10px ${t.fontSans}`;
        ctx.fillStyle = t.textMuted;
        ctx.textAlign = "left";
        ctx.textBaseline = "middle";
        ctx.fillText(
          cladogram
            ? "Cladogram mode (branch lengths unscaled)"
            : "0.000 substitutions / site (identical sequences)",
          layout.plotLeft,
          scaleY,
        );
      }

      ctx.font = `500 10px ${t.fontSans}`;
      ctx.fillStyle = t.textMuted;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(formatMethodLabel(tree), w - PAD_RIGHT, scaleY);

      // 4. Floating tooltip
      if (hoveredNode) {
        const { ln, x, y } = hoveredNode;
        const title = ln.isLeaf
          ? ln.node.name || ln.node.id
          : `Internal Node (${ln.leafCount} taxa)`;
        const lines = [
          `Branch length: ${ln.node.branchLength.toFixed(5)}`,
          `Root distance: ${ln.distFromRoot.toFixed(5)}`,
        ];
        drawCanvasTooltip(
          ctx,
          t,
          w,
          h,
          x,
          y,
          title,
          lines,
          ln.isLeaf ? leafDot : internalDot,
        );
      }
    }, [size.width, effectiveHeight, dpr, theme, fontPreset, fontTick, tree, layout, cladogram, hoveredNode]);

    useEffect(() => {
      draw();
    }, [draw]);

    const findNearestNode = (x: number, y: number): LayoutNode | null => {
      let best: LayoutNode | null = null;
      let bestD2 = 16 * 16;
      for (const ln of layout.nodes) {
        const dx = ln.x - x;
        const dy = ln.y - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bestD2) {
          bestD2 = d2;
          best = ln;
        }
        // Also allow hovering over a leaf label
        if (ln.isLeaf && x >= ln.x && x <= size.width - PAD_RIGHT && Math.abs(dy) <= 10) {
          return ln;
        }
      }
      return best;
    };

    const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const hit = findNearestNode(x, y);
      setHoveredNode(hit ? { ln: hit, x, y } : null);
    };

    const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
      if (!onLeafClick) return;
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const hit = findNearestNode(x, y);
      if (hit && hit.isLeaf) {
        onLeafClick(hit.node);
      }
    };

    return (
      <div
        ref={containerRef}
        className={`relative w-full select-none overflow-hidden rounded-lg border ${
          theme === "dark" ? "border-slate-800 bg-[#0D1118]" : "border-slate-200 bg-white"
        } ${className}`}
        style={{ height: effectiveHeight }}
      >
        <canvas
          ref={canvasRef}
          style={{ width: size.width, height: effectiveHeight, display: "block" }}
          className={hoveredNode ? "cursor-pointer" : "cursor-default"}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoveredNode(null)}
          onClick={handleClick}
        />
      </div>
    );
  },
);

PhyloTreeCanvas.displayName = "PhyloTreeCanvas";
