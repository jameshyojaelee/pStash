/**
 * LinearMapCanvas — 120fps Retina HTML5 Canvas 2D zoomable linear construct strip.
 *
 * Features:
 * - LOD-adaptive ruler ticks & coordinates with batched minor ticks and 1× hairline snapping.
 * - Directional feature arrows packed into non-overlapping horizontal lanes with arrowhead-offset
 *   ellipsized labels and WCAG 2.1 contrast text.
 * - 2-pass unique-first restriction enzyme label placement (unique bold, methylation `*`).
 * - Primer binding arrows with 5' flap tails.
 * - Interactive selection brush (drag to create, drag edges to resize including origin-wrapping
 *   selections, drag body to slide), throttled at ~30Hz during drag with instant 120fps canvas preview.
 */

import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from "react";
import type { Construct, CutSite, Feature, Primer } from "@pstash/bio-core";
import {
  type CanvasThemeMode,
  type FontPreset,
  drawCanvasTooltip,
  getCanvasTheme,
  getContrastTextColor,
  getFeatureColor,
  setupRetinaCanvas,
  snapHairline,
  traceRoundedRect,
  truncateTextWithEllipsis,
  useCanvasFontPreset,
  useCanvasFontReady,
  useDevicePixelRatio,
  withAlpha,
} from "./theme";
import {
  type RectHitTarget,
  type SequenceSelection,
  clampBp,
  computeLinearLod,
  formatBp,
  getFeatureCircularSpan,
  getLinearFeatureSpans,
  hitTestRects,
  normalizeCircularRange,
  packIntervalsIntoLanes,
} from "./geometry";
import {
  type SpringValue,
  computeFrameDtSec,
  createWheelGestureClassifier,
  damp,
  stepSpring,
} from "./motion";
import { resolveMapCommitFocusBp } from "./sequence-scroll-memory";
import {
  TouchGestureController,
  createSyntheticContextMenuEvent,
} from "./touch-gestures";

export type LinearCanvasHit =
  | { kind: "feature"; feature: Feature; x: number; y: number }
  | { kind: "enzyme"; site: CutSite; x: number; y: number }
  | { kind: "primer"; primer: Primer; x: number; y: number };

export interface LinearMapCanvasProps {
  construct: Construct;
  cutSites?: CutSite[];
  selection?: SequenceSelection | null;
  selectedFeatureId?: string | null;
  theme?: CanvasThemeMode;
  fontPreset?: FontPreset;
  colorBlindSafe?: boolean;
  showEnzymes?: boolean;
  uniqueCuttersOnly?: boolean;
  showPrimers?: boolean;
  publicationMode?: boolean;
  className?: string;
  onSelectionChange?: (selection: SequenceSelection | null) => void;
  onSelectionCommit?: (selection: SequenceSelection | null, focusBp?: number) => void;
  onFeatureClick?: (feature: Feature) => void;
  onFeatureDoubleClick?: (feature: Feature) => void;
  onCutSiteClick?: (site: CutSite) => void;
  onCutSiteDoubleClick?: (site: CutSite) => void;
  onPrimerClick?: (primer: Primer) => void;
  onPrimerDoubleClick?: (primer: Primer) => void;
  onViewportChange?: (range: { start: number; end: number }) => void;
  onContextMenuCanvas?: (
    e: React.MouseEvent<HTMLCanvasElement>,
    hit: LinearCanvasHit | null
  ) => void;
}

export interface LinearMapCanvasHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  resetView: () => void;
  focusRange: (start: number, end: number) => void;
}

interface LinearCamera {
  viewStart: number;
  viewEnd: number;
  targetStart: number;
  targetEnd: number;
}

type BrushDragMode =
  | "none"
  | "create"
  | "move"
  | "resize-left"
  | "resize-right"
  | "pan";

interface DragState {
  mode: BrushDragMode;
  startX: number;
  anchorBp: number;
  origSelStart: number;
  origSelEnd: number;
  origWrapsOrigin: boolean;
  origViewStart: number;
  origViewEnd: number;
  moved: boolean;
}

type LastClickTarget =
  | { kind: "feature"; data: Feature; clientX: number; clientY: number; time: number }
  | { kind: "primer"; data: Primer; clientX: number; clientY: number; time: number }
  | { kind: "enzyme"; data: CutSite; clientX: number; clientY: number; time: number };

function getLinearHoverSig(h: LinearCanvasHit | null): string | null {
  if (!h) return null;
  if (h.kind === "feature") return `f:${h.feature.id}`;
  if (h.kind === "enzyme") return `e:${h.site.enzymeName}@${h.site.topCut}`;
  return `p:${h.primer.id}`;
}

function traceHorizontalArrow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  strand: 1 | -1 | 0
): number {
  const head = strand === 0 ? 0 : Math.min(11, Math.max(5, w * 0.35), h * 0.85);
  const r = Math.min(3, h / 2, w / 4);
  ctx.beginPath();
  if (strand === 0 || w < 8) {
    traceRoundedRect(ctx, x, y, Math.max(2, w), h, r);
    return 0;
  }
  if (strand === 1) {
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - head, y);
    ctx.lineTo(x + w, y + h / 2);
    ctx.lineTo(x + w - head, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  } else {
    ctx.moveTo(x + head, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + head, y + h);
    ctx.lineTo(x, y + h / 2);
    ctx.closePath();
  }
  return head;
}

export const LinearMapCanvas = forwardRef<LinearMapCanvasHandle, LinearMapCanvasProps>(
  function LinearMapCanvas(
    {
      construct,
      cutSites = [],
      selection = null,
      selectedFeatureId = null,
      theme: themeMode = "dark",
      fontPreset,
      colorBlindSafe = false,
      showEnzymes = true,
      uniqueCuttersOnly = false,
      showPrimers = true,
      publicationMode = false,
      className = "",
      onSelectionChange,
      onSelectionCommit,
      onFeatureClick,
      onFeatureDoubleClick,
      onCutSiteClick,
      onCutSiteDoubleClick,
      onPrimerClick,
      onPrimerDoubleClick,
      onViewportChange,
      onContextMenuCanvas,
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const sizeRef = useRef({ width: 720, height: 180 });
    const rafIdRef = useRef<number | null>(null);
    const lastFrameTsRef = useRef<number>(0);
    const hoverSpringsRef = useRef<Map<string, SpringValue>>(new Map());
    const pendingSelectionRef = useRef<{ hasPending: boolean; sel: SequenceSelection | null }>({
      hasPending: false,
      sel: null,
    });
    const selectionEmitRafRef = useRef<number | null>(null);
    const wheelClassifierRef = useRef(createWheelGestureClassifier());
    const wheelAxisLockRef = useRef<{ axis: "zoom" | "pan" | null; lastMs: number }>({
      axis: null,
      lastMs: -Infinity,
    });

    const activeFontPreset = useCanvasFontPreset(fontPreset);
    const seqLength = Math.max(1, construct.sequence.length);
    const effectiveThemeMode: CanvasThemeMode = publicationMode ? "light" : themeMode;
    const theme = useMemo(
      () => getCanvasTheme(effectiveThemeMode, { colorBlindSafe, fontPreset: activeFontPreset }),
      [effectiveThemeMode, colorBlindSafe, activeFontPreset]
    );

    const cameraRef = useRef<LinearCamera>({
      viewStart: 0,
      viewEnd: seqLength,
      targetStart: 0,
      targetEnd: seqLength,
    });

    // Reset viewport when construct changes
    useEffect(() => {
      cameraRef.current = {
        viewStart: 0,
        viewEnd: seqLength,
        targetStart: 0,
        targetEnd: seqLength,
      };
      hoverRef.current = null;
      lastClickTargetRef.current = null;
    }, [construct.id, seqLength]);

    const activeSelectionRef = useRef<SequenceSelection | null>(selection);
    const dragRef = useRef<DragState>({
      mode: "none",
      startX: 0,
      anchorBp: 0,
      origSelStart: 0,
      origSelEnd: 0,
      origWrapsOrigin: false,
      origViewStart: 0,
      origViewEnd: seqLength,
      moved: false,
    });

    useEffect(() => {
      if (dragRef.current.mode === "none") {
        activeSelectionRef.current = selection;
      }
    }, [selection]);

    const hoverRef = useRef<LinearCanvasHit | null>(null);
    const touchControllerRef = useRef<TouchGestureController | null>(null);
    const lastClickTargetRef = useRef<LastClickTarget | null>(null);
    const featureRectsRef = useRef<RectHitTarget<Feature>[]>([]);
    const enzymeRectsRef = useRef<RectHitTarget<CutSite>[]>([]);
    const primerRectsRef = useRef<RectHitTarget<Primer>[]>([]);

    // Pack linear feature spans into non-overlapping lanes
    const packedFeatures = useMemo(() => {
      const items: Array<{
        id: string;
        start: number;
        end: number;
        priority: number;
        data: Feature;
      }> = [];
      for (const feat of construct.features) {
        const spans = getLinearFeatureSpans(feat, seqLength);
        const prio =
          feat.type === "CDS" || feat.type === "resistance" || feat.type === "rep_origin"
            ? 3
            : 1;
        spans.forEach((span, idx) => {
          items.push({
            id: `${feat.id}:${idx}`,
            start: span.start,
            end: span.end,
            priority: prio,
            data: feat,
          });
        });
      }
      return packIntervalsIntoLanes(items, seqLength, {
        circular: false,
        minGapBp: Math.max(4, Math.round(seqLength * 0.002)),
        maxLanes: 6,
      });
    }, [construct.features, seqLength]);

    const packedPrimers = useMemo(() => {
      const items: Array<{
        id: string;
        start: number;
        end: number;
        priority: number;
        data: Primer;
      }> = [];
      for (const pr of construct.primers) {
        if (construct.topology === "circular" && pr.start > pr.end) {
          const spans = getLinearFeatureSpans(
            { segments: [{ start: pr.start, end: pr.end }] },
            seqLength
          );
          spans.forEach((sp, i) => {
            items.push({
              id: `${pr.id}:${i}`,
              start: sp.start,
              end: sp.end,
              priority: 1,
              data: pr,
            });
          });
        } else {
          items.push({
            id: pr.id,
            start: Math.min(pr.start, pr.end),
            end: Math.max(pr.start, pr.end),
            priority: 1,
            data: pr,
          });
        }
      }
      return packIntervalsIntoLanes(items, seqLength, {
        circular: false,
        minGapBp: 2,
        maxLanes: 3,
      });
    }, [construct.primers, construct.topology, seqLength]);

    const visibleCutSites = useMemo(() => {
      if (!showEnzymes) return [];
      const list =
        publicationMode || uniqueCuttersOnly
          ? cutSites.filter((s) => (s.totalCutsForEnzyme ?? 1) === 1)
          : cutSites;
      const sorted = [...list].sort((a, b) => a.topCut - b.topCut);
      if (!publicationMode || sorted.length <= 10) return sorted;
      const picked: CutSite[] = [];
      const minSpacing = seqLength / 11;
      for (const site of sorted) {
        if (picked.length === 0 || site.topCut - picked[picked.length - 1].topCut >= minSpacing) {
          picked.push(site);
          if (picked.length >= 10) break;
        }
      }
      return picked;
    }, [cutSites, showEnzymes, uniqueCuttersOnly, publicationMode, seqLength]);

    const propsRef = useRef({
      construct,
      theme,
      seqLength,
      packedFeatures,
      packedPrimers,
      visibleCutSites,
      selectedFeatureId,
      showEnzymes,
      showPrimers,
      publicationMode,
      onSelectionChange,
      onSelectionCommit,
      onFeatureClick,
      onFeatureDoubleClick,
      onCutSiteClick,
      onCutSiteDoubleClick,
      onPrimerClick,
      onPrimerDoubleClick,
      onViewportChange,
      onContextMenuCanvas,
    });

    propsRef.current = {
      construct,
      theme,
      seqLength,
      packedFeatures,
      packedPrimers,
      visibleCutSites,
      selectedFeatureId,
      showEnzymes,
      showPrimers,
      publicationMode,
      onSelectionChange,
      onSelectionCommit,
      onFeatureClick,
      onFeatureDoubleClick,
      onCutSiteClick,
      onCutSiteDoubleClick,
      onPrimerClick,
      onPrimerDoubleClick,
      onViewportChange,
      onContextMenuCanvas,
    };

    const padLeft = 18;
    const padRight = 18;

    const bpToX = useCallback((bp: number, width: number, cam: LinearCamera): number => {
      const usableW = Math.max(1, width - padLeft - padRight);
      const span = Math.max(1, cam.viewEnd - cam.viewStart);
      return padLeft + ((bp - cam.viewStart) / span) * usableW;
    }, []);

    const xToBp = useCallback(
      (x: number, width: number, cam: LinearCamera, useTarget = false): number => {
        const usableW = Math.max(1, width - padLeft - padRight);
        const start = useTarget ? cam.targetStart : cam.viewStart;
        const end = useTarget ? cam.targetEnd : cam.viewEnd;
        const span = Math.max(1, end - start);
        const raw = start + ((x - padLeft) / usableW) * span;
        return clampBp(raw, propsRef.current.seqLength);
      },
      []
    );

    // Frame-coalesced selection sync during drag + immediate commit on release (M4)
    const emitThrottledSelection = useCallback((sel: SequenceSelection | null, immediate = false) => {
      if (immediate) {
        if (selectionEmitRafRef.current !== null) {
          cancelAnimationFrame(selectionEmitRafRef.current);
          selectionEmitRafRef.current = null;
        }
        pendingSelectionRef.current = { hasPending: false, sel: null };
        propsRef.current.onSelectionChange?.(sel);
        return;
      }
      pendingSelectionRef.current = { hasPending: true, sel };
      if (selectionEmitRafRef.current === null) {
        selectionEmitRafRef.current = requestAnimationFrame(() => {
          selectionEmitRafRef.current = null;
          if (pendingSelectionRef.current.hasPending) {
            const next = pendingSelectionRef.current.sel;
            pendingSelectionRef.current = { hasPending: false, sel: null };
            propsRef.current.onSelectionChange?.(next);
          }
        });
      }
    }, []);

    const drawFrame = useCallback(
      (nowTs?: number) => {
        rafIdRef.current = null;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const { width, height } = sizeRef.current;
        if (width <= 0 || height <= 0) return;

        const dpr =
          typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 3) : 1;
        const ctx = setupRetinaCanvas(canvas, width, height, { dpr, alpha: false });
        if (!ctx) return;

        const frameNow = typeof nowTs === "number" ? nowTs : performance.now();
        const dt = computeFrameDtSec(frameNow, lastFrameTsRef.current);
        lastFrameTsRef.current = frameNow;

        const cam = cameraRef.current;
        let needsAnotherFrame = false;

        if (
          Math.abs(cam.targetStart - cam.viewStart) > 0.25 ||
          Math.abs(cam.targetEnd - cam.viewEnd) > 0.25
        ) {
          cam.viewStart = damp(cam.viewStart, cam.targetStart, 15, dt);
          cam.viewEnd = damp(cam.viewEnd, cam.targetEnd, 15, dt);
          if (
            Math.abs(cam.targetStart - cam.viewStart) > 0.25 ||
            Math.abs(cam.targetEnd - cam.viewEnd) > 0.25
          ) {
            needsAnotherFrame = true;
          } else {
            cam.viewStart = cam.targetStart;
            cam.viewEnd = cam.targetEnd;
          }
        } else {
          cam.viewStart = cam.targetStart;
          cam.viewEnd = cam.targetEnd;
        }

        const p = propsRef.current;
        const t = p.theme;
        const len = p.seqLength;
        const pub = p.publicationMode;
        const visibleSpan = Math.max(1, cam.viewEnd - cam.viewStart);
        const usableW = Math.max(1, width - padLeft - padRight);
        const lod = computeLinearLod(visibleSpan, usableW);
        const hover = hoverRef.current;

        ctx.fillStyle = t.bg;
        ctx.fillRect(0, 0, width, height);

        const featureRects: RectHitTarget<Feature>[] = [];
        const enzymeRects: RectHitTarget<CutSite>[] = [];
        const primerRects: RectHitTarget<Primer>[] = [];

        const enzymeBandY = p.showEnzymes && p.visibleCutSites.length > 0 ? 24 : 8;
        const rulerY = enzymeBandY + 14;
        const backboneY = rulerY + 14;

        // 1. Selection Brush Overlay (supports split origin-wrapping ranges + draggable handles on BOTH ends!)
        const sel = activeSelectionRef.current;
        if (!pub && sel) {
          const norm = normalizeCircularRange(
            sel.start,
            sel.end,
            len,
            p.construct.topology === "circular",
            sel.wrapsOrigin
          );
          if (norm.length > 0) {
            const resolvedEnd = norm.end === 0 && norm.length === len ? len : norm.end;
            const ranges: Array<{ s: number; e: number; drawLeftHandle: boolean; drawRightHandle: boolean }> =
              norm.wrapsOrigin
                ? [
                    { s: norm.start, e: len, drawLeftHandle: true, drawRightHandle: false },
                    ...(resolvedEnd > 0
                      ? [{ s: 0, e: resolvedEnd, drawLeftHandle: false, drawRightHandle: true }]
                      : []),
                  ]
                : [{ s: norm.start, e: resolvedEnd, drawLeftHandle: true, drawRightHandle: true }];

            ctx.save();
            for (const r of ranges) {
              const x1 = Math.max(padLeft, bpToX(r.s, width, cam));
              const x2 = Math.min(width - padRight, bpToX(r.e, width, cam));
              if (x2 <= x1) continue;

              ctx.fillStyle = t.selectionFill;
              ctx.fillRect(x1, rulerY - 2, x2 - x1, height - rulerY - 8);

              ctx.fillStyle = t.selectionStroke;
              ctx.fillRect(x1, rulerY - 2, x2 - x1, 2.5);

              ctx.strokeStyle = t.selectionStroke;
              ctx.lineWidth = 1.5;
              ctx.beginPath();
              ctx.moveTo(x1, rulerY - 2);
              ctx.lineTo(x1, height - 10);
              ctx.moveTo(x2, rulerY - 2);
              ctx.lineTo(x2, height - 10);
              ctx.stroke();

              if (r.drawLeftHandle) {
                traceRoundedRect(ctx, x1 - 3, backboneY - 9, 6, 18, 3);
                ctx.fillStyle = t.selectionHandle;
                ctx.fill();
              }
              if (r.drawRightHandle) {
                traceRoundedRect(ctx, x2 - 3, backboneY - 9, 6, 18, 3);
                ctx.fillStyle = t.selectionHandle;
                ctx.fill();
              }
            }
            ctx.restore();
          }
        }

        // 2. Restriction Enzyme Site Ticks & 2-Pass Unique-First De-Collided Top Labels
        if (p.showEnzymes && p.visibleCutSites.length > 0) {
          ctx.save();
          const inViewSites: Array<{
            site: CutSite;
            x: number;
            isUnique: boolean;
            isBlocked: boolean;
            isHovered: boolean;
          }> = [];

          for (const site of p.visibleCutSites) {
            if (site.topCut < cam.viewStart || site.topCut > cam.viewEnd) continue;
            const x = bpToX(site.topCut, width, cam);
            const isUnique = (site.totalCutsForEnzyme ?? 1) === 1;
            const isBlocked = site.methylationBlocked;
            const isHovered =
              hover?.kind === "enzyme" &&
              hover.site.enzymeName === site.enzymeName &&
              hover.site.topCut === site.topCut;
            inViewSites.push({ site, x, isUnique, isBlocked, isHovered });

            const sx = snapHairline(x, dpr);
            ctx.beginPath();
            ctx.moveTo(sx, enzymeBandY + 2);
            ctx.lineTo(sx, backboneY + 3);
            ctx.strokeStyle = isBlocked
              ? t.enzymeBlocked
              : isHovered
                ? t.selectionStroke
                : isUnique
                  ? withAlpha(t.enzymeUnique, 0.55)
                  : withAlpha(t.enzymeMulti, 0.32);
            ctx.lineWidth = isHovered ? 1.8 : isUnique ? 1.15 : 0.75;
            if (isBlocked) ctx.setLineDash([2, 2]);
            ctx.stroke();
            if (isBlocked) ctx.setLineDash([]);
          }

          // 2-pass label placement: unique cutters first, multi-cutters second in remaining gaps!
          const placedIntervals: Array<[number, number]> = [];
          const labeledSiteSet = new Set<CutSite>();
          let drawnLabels = 0;

          const overlapsPlaced = (lx: number, rx: number): boolean => {
            for (const [a, b] of placedIntervals) {
              if (lx < b + 6 && rx + 6 > a) return true;
            }
            return false;
          };

          const tryPlaceLabel = (entry: (typeof inViewSites)[number], enforceBudget: boolean) => {
            if (enforceBudget && drawnLabels >= lod.maxEnzymeLabels) return;
            const text = entry.isBlocked ? `${entry.site.enzymeName}*` : entry.site.enzymeName;
            ctx.font = `${entry.isUnique ? 600 : 400} 10.5px ${t.fontMono}`;
            const tw = ctx.measureText(text).width;
            const lx = entry.x - tw / 2;
            const rx = lx + tw;
            if (lx < padLeft || rx > width - padRight) return;
            if (overlapsPlaced(lx, rx)) return;

            ctx.fillStyle = entry.isBlocked
              ? t.enzymeBlocked
              : entry.isHovered
                ? t.selectionStroke
                : entry.isUnique
                  ? t.enzymeUnique
                  : t.enzymeMulti;
            ctx.textAlign = "left";
            ctx.textBaseline = "bottom";
            ctx.fillText(text, lx, enzymeBandY);
            placedIntervals.push([lx, rx]);
            labeledSiteSet.add(entry.site);
            drawnLabels++;

            enzymeRects.push({
              id: `${entry.site.enzymeName}@${entry.site.topCut}`,
              x: lx - 2,
              y: enzymeBandY - 13,
              width: tw + 4,
              height: 16,
              data: entry.site,
            });
          };

          // Pass 1: Unique cutters
          for (const entry of inViewSites) {
            if (entry.isUnique) tryPlaceLabel(entry, false);
          }
          // Pass 2: Multi-cutters (skip measureText once budget exhausted)
          if (drawnLabels < lod.maxEnzymeLabels) {
            for (const entry of inViewSites) {
              if (drawnLabels >= lod.maxEnzymeLabels) break;
              if (!entry.isUnique) tryPlaceLabel(entry, true);
            }
          }
          // Hit boxes for unlabeled ticks
          for (const entry of inViewSites) {
            if (!labeledSiteSet.has(entry.site)) {
              enzymeRects.push({
                id: `${entry.site.enzymeName}@${entry.site.topCut}`,
                x: entry.x - 3,
                y: enzymeBandY,
                width: 6,
                height: backboneY - enzymeBandY + 4,
                data: entry.site,
              });
            }
          }
          ctx.restore();
        }

        // 3. Coordinate Ruler + Backbone Line (batched minor ticks + snapped hairlines!)
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(padLeft, snapHairline(backboneY, dpr));
        ctx.lineTo(width - padRight, snapHairline(backboneY, dpr));
        ctx.strokeStyle = pub ? "#1E293B" : t.ringBackbone;
        ctx.lineWidth = pub ? 2.2 : 2;
        ctx.stroke();

        const firstMinor = Math.ceil(cam.viewStart / lod.minorTickStep) * lod.minorTickStep;
        ctx.beginPath();
        for (let bp = firstMinor; bp <= cam.viewEnd; bp += lod.minorTickStep) {
          if (bp % lod.majorTickStep === 0) continue;
          const x = snapHairline(bpToX(bp, width, cam), dpr);
          ctx.moveTo(x, backboneY - 4);
          ctx.lineTo(x, backboneY);
        }
        ctx.strokeStyle = t.ringTick;
        ctx.lineWidth = 1;
        ctx.stroke();

        const firstMajor = Math.ceil(cam.viewStart / lod.majorTickStep) * lod.majorTickStep;
        ctx.font = `500 10px ${t.fontMono}`;
        ctx.fillStyle = t.textMuted;
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.beginPath();
        for (let bp = firstMajor; bp <= cam.viewEnd; bp += lod.majorTickStep) {
          const rawX = bpToX(bp, width, cam);
          const x = snapHairline(rawX, dpr);
          ctx.moveTo(x, backboneY - 7);
          ctx.lineTo(x, backboneY + 1);
          const label =
            p.construct.sequence.length === 0
              ? bp === 0
                ? "0 bp"
                : ""
              : bp === 0
                ? "1"
                : bp >= 10000
                  ? `${(bp / 1000).toFixed(1)}k`
                  : `${bp}`;
          if (label) {
            ctx.fillText(label, rawX, backboneY - 8);
          }
        }
        ctx.strokeStyle = t.ringTickMajor;
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.restore();

        // 4. Packed Feature Lanes (arrowhead-offset ellipsized text + WCAG contrast!)
        const lanesTop = backboneY + 10;
        const laneCount = Math.max(1, p.packedFeatures.laneCount);
        const primerReserve =
          !pub && p.showPrimers && p.packedPrimers.items.length > 0
            ? 14 + Math.max(1, p.packedPrimers.laneCount) * 11
            : 10;
        const availFeatureH = Math.max(24, height - lanesTop - primerReserve);
        const lanePitch = Math.min(24, Math.max(15, availFeatureH / laneCount));
        const barH = Math.max(11, lanePitch - 5);

        const hoverSprings = hoverSpringsRef.current;
        const seenFeatIds = new Set<string>();

        for (const item of p.packedFeatures.items) {
          if (item.end < cam.viewStart || item.start > cam.viewEnd) continue;
          const feat = item.data;
          seenFeatIds.add(feat.id);
          const x1 = Math.max(padLeft, bpToX(item.start, width, cam));
          const x2 = Math.min(width - padRight, bpToX(item.end, width, cam));
          const w = Math.max(3, x2 - x1);
          const baseY = lanesTop + item.lane * lanePitch;
          const color = getFeatureColor(feat, t);
          const isHovered = !pub && hover?.kind === "feature" && hover.feature.id === feat.id;
          const isSelected = !pub && p.selectedFeatureId === feat.id;

          let sp = hoverSprings.get(feat.id);
          if (isHovered && !sp) {
            sp = { value: 0, velocity: 0 };
            hoverSprings.set(feat.id, sp);
          }
          let hoverVal = 0;
          if (sp) {
            const target = isHovered ? 1 : 0;
            const moving = stepSpring(sp, target, 320, 26, dt);
            if (moving) needsAnotherFrame = true;
            hoverVal = Math.max(0, Math.min(1.2, sp.value));
            if (!moving && target === 0) hoverSprings.delete(feat.id);
          }
          const y = baseY - hoverVal * 1.6;

          const head = traceHorizontalArrow(ctx, x1, y, w, barH, feat.strand);
          const glowBlur = isSelected ? 10 : 10 * hoverVal;
          if (glowBlur > 0.2) {
            ctx.shadowColor = withAlpha(color, 0.55);
            ctx.shadowBlur = glowBlur;
          }
          const baseAlpha = pub ? 0.94 : t.mode === "dark" ? 0.85 : 0.89;
          ctx.fillStyle = withAlpha(
            color,
            isSelected ? 0.97 : baseAlpha + (0.97 - baseAlpha) * Math.min(1, hoverVal)
          );
          ctx.fill();
          if (glowBlur > 0.2) {
            ctx.shadowColor = "transparent";
            ctx.shadowBlur = 0;
          }

          ctx.strokeStyle = isSelected
            ? t.mode === "dark"
              ? "#FFFFFF"
              : "#0F172A"
            : hoverVal > 0.15
              ? t.hoverGlow
              : withAlpha(color, 1);
          ctx.lineWidth = isSelected ? 1.8 : 0.85 + 0.55 * Math.min(1, hoverVal);
          ctx.stroke();

          // Offset inline feature name away from arrowhead tip + truncate with ellipsis!
          if (lod.showInlineFeatureText && w >= 34) {
            const text = feat.label || feat.name;
            ctx.font = `600 10.5px ${t.fontSans}`;
            const textBudget = Math.max(0, w - head - 10);
            if (textBudget >= 14) {
              const display = truncateTextWithEllipsis(ctx, text, textBudget);
              const centerX =
                x1 + w / 2 + (feat.strand === 1 ? -head / 3 : feat.strand === -1 ? head / 3 : 0);
              ctx.fillStyle = getContrastTextColor(color);
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.fillText(display, centerX, y + barH / 2 + 0.5);
            }
          }

          featureRects.push({
            id: feat.id,
            x: x1,
            y: baseY,
            width: w,
            height: barH,
            data: feat,
          });
        }

        for (const id of hoverSprings.keys()) {
          if (!seenFeatIds.has(id)) hoverSprings.delete(id);
        }

        // 5. Primer Arrows with 5' Flap Tails
        if (!pub && p.showPrimers && p.packedPrimers.items.length > 0) {
          const primerBaseY = lanesTop + laneCount * lanePitch + 6;
          for (const item of p.packedPrimers.items) {
            if (item.end < cam.viewStart || item.start > cam.viewEnd) continue;
            const pr = item.data;
            const x1 = Math.max(padLeft, bpToX(item.start, width, cam));
            const x2 = Math.min(width - padRight, bpToX(item.end, width, cam));
            const w = Math.max(8, x2 - x1);
            const y = primerBaseY + item.lane * 11;
            const color = pr.color || t.primerDefault;
            const isHovered = hover?.kind === "primer" && hover.primer.id === pr.id;

            ctx.save();
            ctx.strokeStyle = color;
            ctx.fillStyle = color;
            ctx.lineWidth = isHovered ? 2.6 : 1.8;

            ctx.beginPath();
            ctx.moveTo(x1, y);
            ctx.lineTo(x1 + w, y);
            ctx.stroke();

            const tipX = pr.strand === 1 ? x1 + w : x1;
            const dir = pr.strand === 1 ? -1 : 1;
            ctx.beginPath();
            ctx.moveTo(tipX, y);
            ctx.lineTo(tipX + dir * 6, y - 3.5);
            ctx.lineTo(tipX + dir * 6, y + 3.5);
            ctx.closePath();
            ctx.fill();

            if (pr.tailLength && pr.tailLength > 0) {
              const fiveX = pr.strand === 1 ? x1 : x1 + w;
              ctx.beginPath();
              ctx.moveTo(fiveX, y);
              ctx.lineTo(fiveX + dir * 7, y + 6);
              ctx.strokeStyle = t.primerFlap;
              ctx.lineWidth = 1.4;
              ctx.setLineDash([2, 2]);
              ctx.stroke();
              ctx.setLineDash([]);
            }
            ctx.restore();

            primerRects.push({
              id: pr.id,
              x: x1 - 2,
              y: y - 5,
              width: w + 4,
              height: 11,
              data: pr,
            });
          }
        }

        featureRectsRef.current = featureRects;
        enzymeRectsRef.current = enzymeRects;
        primerRectsRef.current = primerRects;

        // 6. Hover Tooltip
        if (hover && dragRef.current.mode === "none") {
          if (hover.kind === "feature") {
            const f = hover.feature;
            const spans = getLinearFeatureSpans(f, len);
            const totalLen = spans.reduce((acc, s) => acc + (s.end - s.start), 0);
            const first = spans[0];
            const lines = [
              `${f.type} · ${f.strand === 1 ? "+" : f.strand === -1 ? "−" : "·"}`,
              first
                ? `${first.start + 1}..${first.end} (${formatBp(totalLen)})`
                : formatBp(totalLen),
            ];
            if (p.onFeatureDoubleClick) lines.push("Double-click to edit");
            drawCanvasTooltip(
              ctx,
              t,
              width,
              height,
              hover.x,
              hover.y,
              f.name,
              lines,
              getFeatureColor(f, t)
            );
          } else if (hover.kind === "enzyme") {
            const s = hover.site;
            const lines = [`${s.recognitionSeq} · cut ${s.topCut + 1}`];
            if (s.methylationBlocked) {
              lines.push(`⚠ Blocked (${s.methylationWarnings.join(", ").toUpperCase()})`);
            }
            if (p.onCutSiteDoubleClick) lines.push("Double-click to inspect");
            drawCanvasTooltip(
              ctx,
              t,
              width,
              height,
              hover.x,
              hover.y,
              s.methylationBlocked ? `${s.enzymeName}*` : s.enzymeName,
              lines,
              s.methylationBlocked ? t.enzymeBlocked : t.selectionStroke
            );
          } else if (hover.kind === "primer") {
            const pr = hover.primer;
            const lines = [
              `${pr.strand === 1 ? "Fwd (+)" : "Rev (−)"} · ${pr.start + 1}..${pr.end}`,
              pr.tm ? `Tm ${pr.tm.toFixed(1)}°C` : `${pr.sequence.length} nt`,
            ];
            if (p.onPrimerDoubleClick) lines.push("Double-click to edit");
            drawCanvasTooltip(
              ctx,
              t,
              width,
              height,
              hover.x,
              hover.y,
              pr.name,
              lines,
              pr.color || t.primerDefault
            );
          }
        }

        if (needsAnotherFrame) {
          rafIdRef.current = requestAnimationFrame(drawFrame);
        } else {
          lastFrameTsRef.current = 0;
        }
      },
      [bpToX]
    );

    const scheduleRender = useCallback(() => {
      if (rafIdRef.current === null) {
        rafIdRef.current = requestAnimationFrame(drawFrame);
      }
    }, [drawFrame]);

    useDevicePixelRatio(scheduleRender);
    useCanvasFontReady(scheduleRender);

    useEffect(() => {
      scheduleRender();
    }, [
      construct,
      cutSites,
      selection,
      selectedFeatureId,
      themeMode,
      activeFontPreset,
      colorBlindSafe,
      showEnzymes,
      uniqueCuttersOnly,
      showPrimers,
      publicationMode,
      scheduleRender,
    ]);

    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;
      const update = () => {
        const rect = container.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          sizeRef.current = { width: rect.width, height: rect.height };
          scheduleRender();
        }
      };
      update();
      const observer = new ResizeObserver(update);
      observer.observe(container);
      return () => {
        observer.disconnect();
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
      };
    }, [scheduleRender]);

    const applyZoom = useCallback(
      (factor: number, anchorBp?: number) => {
        const cam = cameraRef.current;
        const len = propsRef.current.seqLength;
        const minSpan = Math.min(len, Math.max(1, Math.min(10, len)));
        const curSpan = Math.max(minSpan, cam.targetEnd - cam.targetStart);
        const nextSpan = Math.max(minSpan, Math.min(len, curSpan / factor));
        const anchor = anchorBp ?? (cam.targetStart + cam.targetEnd) / 2;
        const ratio = (anchor - cam.targetStart) / curSpan;
        let nextStart = anchor - ratio * nextSpan;
        let nextEnd = nextStart + nextSpan;

        if (nextStart < 0) {
          nextEnd -= nextStart;
          nextStart = 0;
        }
        if (nextEnd > len) {
          nextStart -= nextEnd - len;
          nextEnd = len;
        }
        cam.targetStart = Math.max(0, nextStart);
        cam.targetEnd = Math.min(len, nextEnd);
        propsRef.current.onViewportChange?.({
          start: Math.round(cam.targetStart),
          end: Math.round(cam.targetEnd),
        });
        scheduleRender();
      },
      [scheduleRender]
    );

    const resetView = useCallback(() => {
      const len = propsRef.current.seqLength;
      cameraRef.current.targetStart = 0;
      cameraRef.current.targetEnd = len;
      propsRef.current.onViewportChange?.({ start: 0, end: len });
      scheduleRender();
    }, [scheduleRender]);

    useImperativeHandle(
      ref,
      () => ({
        zoomIn: () => applyZoom(1.4),
        zoomOut: () => applyZoom(1 / 1.4),
        resetView,
        focusRange: (start: number, end: number) => {
          const len = propsRef.current.seqLength;
          if (start > end && propsRef.current.construct.topology === "circular") {
            const wrapLen = len - start + end;
            if (wrapLen >= len * 0.65) {
              cameraRef.current.targetStart = 0;
              cameraRef.current.targetEnd = len;
            } else if (len - start >= end) {
              const pad = Math.max(20, Math.round((len - start) * 0.15));
              cameraRef.current.targetStart = Math.max(0, start - pad);
              cameraRef.current.targetEnd = len;
            } else {
              const pad = Math.max(20, Math.round(end * 0.15));
              cameraRef.current.targetStart = 0;
              cameraRef.current.targetEnd = Math.min(len, end + pad);
            }
            scheduleRender();
            return;
          }
          const lo = Math.min(start, end);
          const hi = Math.max(start, end);
          const pad = Math.max(20, Math.round((hi - lo) * 0.12));
          cameraRef.current.targetStart = Math.max(0, lo - pad);
          cameraRef.current.targetEnd = Math.min(len, hi + pad);
          scheduleRender();
        },
      }),
      [applyZoom, resetView, scheduleRender]
    );

    // Wheel zoom (anchored strictly on targetStart/targetEnd to prevent drift!) & horizontal pan
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const cam = cameraRef.current;
        const len = propsRef.current.seqLength;

        const w = wheelClassifierRef.current.classify(e);
        const nowMs = performance.now();
        if (nowMs - wheelAxisLockRef.current.lastMs > 160 || wheelAxisLockRef.current.axis === null) {
          wheelAxisLockRef.current.axis =
            w.isPinchZoom || Math.abs(w.dy) >= Math.abs(w.dx) ? "zoom" : "pan";
        }
        wheelAxisLockRef.current.lastMs = nowMs;

        if (w.isPinchZoom || wheelAxisLockRef.current.axis === "zoom") {
          const anchor = xToBp(mx, sizeRef.current.width, cam, true);
          const factor = Math.exp(-w.dy * (w.isPinchZoom ? 0.009 : 0.0028));
          applyZoom(factor, anchor);
        } else {
          const span = cam.viewEnd - cam.viewStart;
          const deltaBp =
            (w.dx / Math.max(1, sizeRef.current.width - padLeft - padRight)) * span;
          let nextStart = cam.viewStart + deltaBp;
          let nextEnd = cam.viewEnd + deltaBp;
          if (nextStart < 0) {
            nextEnd -= nextStart;
            nextStart = 0;
          }
          if (nextEnd > len) {
            nextStart -= nextEnd - len;
            nextEnd = len;
          }
          const clampedStart = Math.max(0, nextStart);
          const clampedEnd = Math.min(len, nextEnd);
          cam.viewStart = clampedStart;
          cam.viewEnd = clampedEnd;
          cam.targetStart = clampedStart;
          cam.targetEnd = clampedEnd;
          scheduleRender();
        }
      };
      canvas.addEventListener("wheel", onWheel, { passive: false });
      return () => {
        canvas.removeEventListener("wheel", onWheel);
        if (selectionEmitRafRef.current !== null) {
          cancelAnimationFrame(selectionEmitRafRef.current);
          selectionEmitRafRef.current = null;
        }
      };
    }, [applyZoom, scheduleRender, xToBp]);

    const handlePointerDown = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (e.button === 2) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;

        const touchRes = touchControllerRef.current?.handlePointerDown({
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          x,
          y,
          clientX: e.clientX,
          clientY: e.clientY,
        });
        if (touchRes?.consumed) {
          if (touchRes.isPinching) {
            try {
              canvas.setPointerCapture(e.pointerId);
            } catch {
              // ignore
            }
          }
          return;
        }

        const cam = cameraRef.current;
        const width = sizeRef.current.width;
        const bp = xToBp(x, width, cam);
        canvas.setPointerCapture(e.pointerId);

        if (e.shiftKey || e.button === 1) {
          dragRef.current = {
            mode: "pan",
            startX: x,
            anchorBp: bp,
            origSelStart: 0,
            origSelEnd: 0,
            origWrapsOrigin: false,
            origViewStart: cam.targetStart,
            origViewEnd: cam.targetEnd,
            moved: false,
          };
          return;
        }

        // Check existing selection brush handles / body (supports BOTH normal & origin-wrapping selections!)
        const sel = activeSelectionRef.current;
        if (sel) {
          const norm = normalizeCircularRange(
            sel.start,
            sel.end,
            propsRef.current.seqLength,
            propsRef.current.construct.topology === "circular",
            sel.wrapsOrigin
          );
          if (norm.length > 0) {
            const len = propsRef.current.seqLength;
            const resolvedEnd = norm.end === 0 && norm.length === len ? len : norm.end;
            const startX = bpToX(norm.start, width, cam);
            const endX = bpToX(resolvedEnd, width, cam);
            if (Math.abs(x - startX) <= 8) {
              dragRef.current = {
                mode: "resize-left",
                startX: x,
                anchorBp: bp,
                origSelStart: norm.start,
                origSelEnd: resolvedEnd,
                origWrapsOrigin: norm.wrapsOrigin,
                origViewStart: cam.targetStart,
                origViewEnd: cam.targetEnd,
                moved: false,
              };
              return;
            }
            if (Math.abs(x - endX) <= 8) {
              dragRef.current = {
                mode: "resize-right",
                startX: x,
                anchorBp: bp,
                origSelStart: norm.start,
                origSelEnd: resolvedEnd,
                origWrapsOrigin: norm.wrapsOrigin,
                origViewStart: cam.targetStart,
                origViewEnd: cam.targetEnd,
                moved: false,
              };
              return;
            }
            if (!norm.wrapsOrigin && x > startX + 8 && x < endX - 8) {
              dragRef.current = {
                mode: "move",
                startX: x,
                anchorBp: bp,
                origSelStart: norm.start,
                origSelEnd: resolvedEnd,
                origWrapsOrigin: false,
                origViewStart: cam.targetStart,
                origViewEnd: cam.targetEnd,
                moved: false,
              };
              return;
            }
          }
        }

        dragRef.current = {
          mode: "create",
          startX: x,
          anchorBp: bp,
          origSelStart: bp,
          origSelEnd: bp,
          origWrapsOrigin: false,
          origViewStart: cam.targetStart,
          origViewEnd: cam.targetEnd,
          moved: false,
        };
      },
      [bpToX, xToBp]
    );

    const handlePointerMove = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;

        const touchRes = touchControllerRef.current?.handlePointerMove({
          pointerId: e.pointerId,
          pointerType: e.pointerType,
          x,
          y,
          clientX: e.clientX,
          clientY: e.clientY,
        });
        if (touchRes?.consumed) {
          return;
        }

        const width = sizeRef.current.width;
        const cam = cameraRef.current;
        const len = propsRef.current.seqLength;
        const drag = dragRef.current;

        if (drag.mode !== "none") {
          if (Math.abs(x - drag.startX) > 3) drag.moved = true;
          if (!drag.moved) return;

          if (drag.mode === "pan") {
            const span = drag.origViewEnd - drag.origViewStart;
            const deltaBp = ((drag.startX - x) / Math.max(1, width - padLeft - padRight)) * span;
            const clampedStart = Math.max(0, Math.min(len - span, drag.origViewStart + deltaBp));
            // 1:1 direct pointer tracking during captured drag (M1)
            cam.viewStart = clampedStart;
            cam.viewEnd = clampedStart + span;
            cam.targetStart = clampedStart;
            cam.targetEnd = clampedStart + span;
            canvas.style.cursor = "grabbing";
            scheduleRender();
            return;
          }

          const curBp = xToBp(x, width, cam);
          let nextSel: SequenceSelection | null = null;

          if (drag.mode === "create") {
            const s = Math.min(drag.anchorBp, curBp);
            const en = Math.max(drag.anchorBp, curBp);
            nextSel = { start: s, end: Math.max(s + 1, en), wrapsOrigin: false };
          } else if (drag.mode === "resize-left") {
            if (drag.origWrapsOrigin) {
              if (curBp > drag.origSelEnd) {
                nextSel = {
                  start: clampBp(curBp, len),
                  end: drag.origSelEnd,
                  wrapsOrigin: true,
                };
              } else {
                const s = Math.min(curBp, Math.max(0, drag.origSelEnd - 1));
                nextSel = {
                  start: clampBp(s, len),
                  end: drag.origSelEnd,
                  wrapsOrigin: false,
                };
              }
            } else if (
              propsRef.current.construct.topology === "circular" &&
              curBp > drag.origSelEnd
            ) {
              nextSel = {
                start: Math.min(len - 1, curBp),
                end: drag.origSelEnd,
                wrapsOrigin: true,
              };
            } else {
              const s = Math.min(curBp, drag.origSelEnd - 1);
              nextSel = { start: clampBp(s, len), end: drag.origSelEnd, wrapsOrigin: false };
            }
          } else if (drag.mode === "resize-right") {
            if (drag.origWrapsOrigin) {
              if (curBp < drag.origSelStart) {
                nextSel = {
                  start: drag.origSelStart,
                  end: Math.max(1, clampBp(curBp, len)),
                  wrapsOrigin: true,
                };
              } else {
                nextSel = {
                  start: drag.origSelStart,
                  end: Math.max(drag.origSelStart + 1, clampBp(curBp, len)),
                  wrapsOrigin: false,
                };
              }
            } else if (
              propsRef.current.construct.topology === "circular" &&
              curBp < drag.origSelStart
            ) {
              nextSel = {
                start: drag.origSelStart,
                end: Math.max(1, curBp),
                wrapsOrigin: true,
              };
            } else {
              const en = Math.max(curBp, drag.origSelStart + 1);
              nextSel = { start: drag.origSelStart, end: clampBp(en, len), wrapsOrigin: false };
            }
          } else if (drag.mode === "move") {
            const delta = curBp - drag.anchorBp;
            const selLen = drag.origSelEnd - drag.origSelStart;
            const s = Math.max(0, Math.min(len - selLen, drag.origSelStart + delta));
            nextSel = { start: s, end: s + selLen, wrapsOrigin: false };
          }

          if (nextSel) {
            activeSelectionRef.current = nextSel;
            emitThrottledSelection(nextSel, false);
            scheduleRender();
          }
          return;
        }

        // Idle hover
        const prevSig = getLinearHoverSig(hoverRef.current);
        const enz = hitTestRects(x, y, enzymeRectsRef.current, 2);
        if (enz) {
          hoverRef.current = { kind: "enzyme", site: enz.data, x, y };
          canvas.style.cursor = "pointer";
          scheduleRender();
          return;
        }
        const feat = hitTestRects(x, y, featureRectsRef.current, 1);
        if (feat) {
          hoverRef.current = { kind: "feature", feature: feat.data, x, y };
          canvas.style.cursor = "pointer";
          scheduleRender();
          return;
        }
        const pr = hitTestRects(x, y, primerRectsRef.current, 2);
        if (pr) {
          hoverRef.current = { kind: "primer", primer: pr.data, x, y };
          canvas.style.cursor = "pointer";
          scheduleRender();
          return;
        }

        hoverRef.current = null;
        // Cursor hints for brush handles (including wrapped selections!)
        const sel = activeSelectionRef.current;
        if (sel) {
          const norm = normalizeCircularRange(
            sel.start,
            sel.end,
            len,
            propsRef.current.construct.topology === "circular",
            sel.wrapsOrigin
          );
          const resolvedEnd = norm.end === 0 && norm.length === len ? len : norm.end;
          const lx = bpToX(norm.start, width, cam);
          const rx = bpToX(resolvedEnd, width, cam);
          if (Math.abs(x - lx) <= 8 || Math.abs(x - rx) <= 8) {
            canvas.style.cursor = "ew-resize";
          } else if (!norm.wrapsOrigin && x > lx + 8 && x < rx - 8) {
            canvas.style.cursor = "grab";
          } else {
            canvas.style.cursor = "crosshair";
          }
        } else {
          canvas.style.cursor = "crosshair";
        }

        // Bail out of redraws when empty background pointermove has no hover change!
        if (prevSig !== null) {
          scheduleRender();
        }
      },
      [bpToX, emitThrottledSelection, scheduleRender, xToBp]
    );

    const handlePointerUp = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        const canvas = canvasRef.current;
        if (!canvas) return;

        const touchRes = touchControllerRef.current?.handlePointerUp({
          pointerId: e.pointerId,
          pointerType: e.pointerType,
        });
        if (touchRes?.consumed) {
          if (canvas.hasPointerCapture(e.pointerId)) {
            try {
              canvas.releasePointerCapture(e.pointerId);
            } catch {
              // ignore
            }
          }
          return;
        }

        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const drag = dragRef.current;

        if (drag.moved && drag.mode !== "pan" && drag.mode !== "none") {
          lastClickTargetRef.current = null;
          const committedSel = activeSelectionRef.current;
          emitThrottledSelection(committedSel, true);
          if (committedSel) {
            propsRef.current.onSelectionCommit?.(
              committedSel,
              resolveMapCommitFocusBp(drag.mode, committedSel, propsRef.current.seqLength),
            );
          }
        } else if (drag.moved) {
          lastClickTargetRef.current = null;
        } else if (!drag.moved) {
          const prevTarget = lastClickTargetRef.current;
          const nowTs = performance.now();
          const isSecondClickOfDblClick =
            prevTarget !== null &&
            nowTs - prevTarget.time <= 650 &&
            Math.hypot(e.clientX - prevTarget.clientX, e.clientY - prevTarget.clientY) <= 12;
          if (!isSecondClickOfDblClick) {
            const enz = hitTestRects(x, y, enzymeRectsRef.current, 2);
            const feat = hitTestRects(x, y, featureRectsRef.current, 1);
            const pr = hitTestRects(x, y, primerRectsRef.current, 2);

            if (enz) {
              lastClickTargetRef.current = {
                kind: "enzyme",
                data: enz.data,
                clientX: e.clientX,
                clientY: e.clientY,
                time: nowTs,
              };
              propsRef.current.onCutSiteClick?.(enz.data);
            } else if (feat) {
              lastClickTargetRef.current = {
                kind: "feature",
                data: feat.data,
                clientX: e.clientX,
                clientY: e.clientY,
                time: nowTs,
              };
              propsRef.current.onFeatureClick?.(feat.data);
              const len = propsRef.current.seqLength;
              if (propsRef.current.construct.topology === "circular") {
                const span = getFeatureCircularSpan(feat.data, len);
                if (span.length > 0) {
                  const sel: SequenceSelection = {
                    start: span.start,
                    end: span.end,
                    wrapsOrigin: span.wrapsOrigin,
                  };
                  activeSelectionRef.current = sel;
                  emitThrottledSelection(sel, true);
                }
              } else {
                const spans = getLinearFeatureSpans(feat.data, len);
                if (spans.length > 0) {
                  const sel: SequenceSelection = {
                    start: spans[0].start,
                    end: spans[spans.length - 1].end,
                    wrapsOrigin: false,
                  };
                  activeSelectionRef.current = sel;
                  emitThrottledSelection(sel, true);
                }
              }
            } else if (pr) {
              lastClickTargetRef.current = {
                kind: "primer",
                data: pr.data,
                clientX: e.clientX,
                clientY: e.clientY,
                time: nowTs,
              };
              propsRef.current.onPrimerClick?.(pr.data);
            } else {
              lastClickTargetRef.current = null;
              if (activeSelectionRef.current) {
                activeSelectionRef.current = null;
                emitThrottledSelection(null, true);
                propsRef.current.onSelectionCommit?.(null);
              }
            }
          }
        }

        drag.mode = "none";
        drag.moved = false;
        if (canvas.hasPointerCapture(e.pointerId)) {
          canvas.releasePointerCapture(e.pointerId);
        }
        scheduleRender();
      },
      [emitThrottledSelection, scheduleRender]
    );

    // Shared drag cancellation recovery across pointercancel, lostpointercapture, and blur (H4)
    const cancelActiveDrag = useCallback(
      (e?: React.PointerEvent<HTMLCanvasElement> | FocusEvent) => {
        const drag = dragRef.current;
        if (drag.mode === "none") return;
        const prevMode = drag.mode;
        const wasSelectionDrag = drag.moved && prevMode !== "pan";
        drag.mode = "none";
        drag.moved = false;
        const canvas = canvasRef.current;
        if (
          canvas &&
          e &&
          "pointerId" in e &&
          typeof e.pointerId === "number" &&
          canvas.hasPointerCapture(e.pointerId)
        ) {
          try {
            canvas.releasePointerCapture(e.pointerId);
          } catch {
            // ignore
          }
        }
        if (wasSelectionDrag) {
          const committedSel = activeSelectionRef.current;
          emitThrottledSelection(committedSel, true);
          if (committedSel) {
            propsRef.current.onSelectionCommit?.(
              committedSel,
              resolveMapCommitFocusBp(prevMode, committedSel, propsRef.current.seqLength),
            );
          }
        }
        scheduleRender();
      },
      [emitThrottledSelection, scheduleRender]
    );

    const handlePointerCancel = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        touchControllerRef.current?.handlePointerCancel({
          pointerId: e.pointerId,
          pointerType: e.pointerType,
        });
        cancelActiveDrag(e);
      },
      [cancelActiveDrag]
    );

    // Wire Touch & Apple Pencil gesture controller (pinch-zoom/pan, 500ms long-press, palm rejection)
    useEffect(() => {
      const controller = new TouchGestureController({
        canLongPress: () => Boolean(propsRef.current.onContextMenuCanvas),
        onCancelSinglePointer: () => {
          dragRef.current.mode = "none";
          dragRef.current.moved = false;
        },
        onPinchMove: (delta) => {
          const cam = cameraRef.current;
          const len = propsRef.current.seqLength;
          const width = sizeRef.current.width;
          const usableW = Math.max(1, width - padLeft - padRight);
          const minSpan = Math.min(len, Math.max(1, Math.min(10, len)));
          const curSpan = Math.max(minSpan, cam.viewEnd - cam.viewStart);
          const prevMidX = delta.midX - delta.dx;
          const anchorBp = cam.viewStart + ((prevMidX - padLeft) / usableW) * curSpan;
          const safeScale = Math.max(0.1, delta.scaleFactor);
          const nextSpan = Math.max(minSpan, Math.min(len, curSpan / safeScale));
          let nextStart = anchorBp - ((delta.midX - padLeft) / usableW) * nextSpan;
          let nextEnd = nextStart + nextSpan;

          if (nextStart < 0) {
            nextEnd -= nextStart;
            nextStart = 0;
          }
          if (nextEnd > len) {
            nextStart -= nextEnd - len;
            nextEnd = len;
          }
          const clampedStart = Math.max(0, nextStart);
          const clampedEnd = Math.min(len, nextEnd);
          cam.viewStart = clampedStart;
          cam.viewEnd = clampedEnd;
          cam.targetStart = clampedStart;
          cam.targetEnd = clampedEnd;
          propsRef.current.onViewportChange?.({
            start: Math.round(clampedStart),
            end: Math.round(clampedEnd),
          });
          scheduleRender();
        },
        onLongPress: (evt) => {
          const canvas = canvasRef.current;
          const cb = propsRef.current.onContextMenuCanvas;
          if (!canvas || !cb) return;
          const synthetic = createSyntheticContextMenuEvent(canvas, evt.clientX, evt.clientY);
          const enz = hitTestRects(evt.x, evt.y, enzymeRectsRef.current, 2);
          if (enz) {
            cb(synthetic, { kind: "enzyme", site: enz.data, x: evt.x, y: evt.y });
            return;
          }
          const feat = hitTestRects(evt.x, evt.y, featureRectsRef.current, 1);
          if (feat) {
            cb(synthetic, { kind: "feature", feature: feat.data, x: evt.x, y: evt.y });
            return;
          }
          const pr = hitTestRects(evt.x, evt.y, primerRectsRef.current, 2);
          if (pr) {
            cb(synthetic, { kind: "primer", primer: pr.data, x: evt.x, y: evt.y });
            return;
          }
          cb(synthetic, null);
        },
      });
      touchControllerRef.current = controller;
      return () => {
        controller.dispose();
        if (touchControllerRef.current === controller) {
          touchControllerRef.current = null;
        }
      };
    }, [scheduleRender]);

    useEffect(() => {
      const onBlur = () => {
        touchControllerRef.current?.reset();
        cancelActiveDrag();
      };
      window.addEventListener("blur", onBlur);
      return () => window.removeEventListener("blur", onBlur);
    }, [cancelActiveDrag]);

    // Keyboard navigation for LinearMapCanvas (M11)
    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLCanvasElement>) => {
        const cam = cameraRef.current;
        const len = propsRef.current.seqLength;
        const span = cam.targetEnd - cam.targetStart;
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          applyZoom(1.35);
        } else if (e.key === "-" || e.key === "_") {
          e.preventDefault();
          applyZoom(1 / 1.35);
        } else if (e.key === "0") {
          e.preventDefault();
          resetView();
        } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault();
          const step = Math.max(10, span * 0.15) * (e.key === "ArrowRight" ? 1 : -1);
          const nextStart = Math.max(0, Math.min(Math.max(0, len - span), cam.targetStart + step));
          cam.targetStart = nextStart;
          cam.targetEnd = Math.min(len, nextStart + span);
          scheduleRender();
        }
      },
      [applyZoom, resetView, scheduleRender]
    );

    const handlePointerLeave = useCallback(() => {
      if (dragRef.current.mode === "none") {
        const hadHover = hoverRef.current !== null;
        hoverRef.current = null;
        if (hadHover) {
          scheduleRender();
        }
      }
    }, [scheduleRender]);

    const handleContextMenu = useCallback((e: React.MouseEvent<HTMLCanvasElement>) => {
      if (!propsRef.current.onContextMenuCanvas) return;
      e.preventDefault();
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const enz = hitTestRects(x, y, enzymeRectsRef.current, 2);
      if (enz) {
        propsRef.current.onContextMenuCanvas(e, { kind: "enzyme", site: enz.data, x, y });
        return;
      }
      const feat = hitTestRects(x, y, featureRectsRef.current, 1);
      if (feat) {
        propsRef.current.onContextMenuCanvas(e, { kind: "feature", feature: feat.data, x, y });
        return;
      }
      const pr = hitTestRects(x, y, primerRectsRef.current, 2);
      if (pr) {
        propsRef.current.onContextMenuCanvas(e, { kind: "primer", primer: pr.data, x, y });
        return;
      }
      propsRef.current.onContextMenuCanvas(e, null);
    }, []);

    const handleDoubleClick = useCallback(
      (e: React.MouseEvent<HTMLCanvasElement>) => {
        const last = lastClickTargetRef.current;
        lastClickTargetRef.current = null;
        const now = performance.now();
        const recentTarget =
          last &&
          now - last.time <= 650 &&
          Math.hypot(e.clientX - last.clientX, e.clientY - last.clientY) <= 12
            ? last
            : null;

        if (recentTarget) {
          if (recentTarget.kind === "enzyme") {
            propsRef.current.onCutSiteDoubleClick?.(recentTarget.data);
            return;
          }
          if (recentTarget.kind === "feature") {
            propsRef.current.onFeatureDoubleClick?.(recentTarget.data);
            return;
          }
          if (recentTarget.kind === "primer") {
            propsRef.current.onPrimerDoubleClick?.(recentTarget.data);
            return;
          }
        }

        const canvas = canvasRef.current;
        if (!canvas) {
          resetView();
          return;
        }
        const rect = canvas.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;

        const enz = hitTestRects(x, y, enzymeRectsRef.current, 2);
        const feat = hitTestRects(x, y, featureRectsRef.current, 1);
        const pr = hitTestRects(x, y, primerRectsRef.current, 2);

        if (enz) {
          propsRef.current.onCutSiteDoubleClick?.(enz.data);
          return;
        }
        if (feat) {
          propsRef.current.onFeatureDoubleClick?.(feat.data);
          return;
        }
        if (pr) {
          propsRef.current.onPrimerDoubleClick?.(pr.data);
          return;
        }
        resetView();
      },
      [resetView]
    );

    return (
      <div
        ref={containerRef}
        className={`relative h-full w-full overflow-hidden select-none ${className}`}
        style={{ backgroundColor: theme.bg }}
      >
        <canvas
          ref={canvasRef}
          role="application"
          tabIndex={0}
          className="block h-full w-full touch-none"
          style={{ touchAction: "none" }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={cancelActiveDrag}
          onPointerLeave={handlePointerLeave}
          onContextMenu={handleContextMenu}
          onKeyDown={handleKeyDown}
          onDoubleClick={handleDoubleClick}
          aria-label={`Linear map overview of ${construct.name}, ${construct.sequence.length.toLocaleString()} bp, ${construct.features.length} features. Use arrow keys to pan and plus, minus, or zero to zoom.`}
        />
      </div>
    );
  }
);
