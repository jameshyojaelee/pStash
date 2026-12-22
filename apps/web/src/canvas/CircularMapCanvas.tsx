/**
 * CircularMapCanvas — 120fps Retina HTML5 Canvas 2D polar plasmid map renderer.
 *
 * Features:
 * - Zero React re-renders during pan, zoom, drag-selection, or hover (ref-backed camera + coalesced rAF).
 * - Dynamic horizontal/vertical radius budgeting so radial callout labels never collide with arcs or squash.
 * - Automatic inner/outer concentric track lane packing with directional 5'->3' curved arrow polygons.
 * - Radial de-colliding callout labels with clean elbow leaders & ellipsis truncation.
 * - Unique cutters in bold; methylation-blocked sites with `*` warning indicator; culled sites as 5px backbone ticks.
 * - Primer binding arrows with angled 5' flap tails & optional CRISPR gRNA score pins.
 * - Optional GC% radial sparkline ring & Sequencing Verification Coverage Ring (with color-blind-safe mismatch triangles).
 * - Origin-wrapping interactive selection arc with draggable endpoint handles (`onSelectionChange`).
 * - Crisp 1800×1800 offscreen Publication Mode PNG export & 280ms construct-switch entrance reveal.
 */

import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from "react";
import type {
  Construct,
  CrisprGuide,
  CutSite,
  Feature,
  Primer,
  Strand,
  VerificationReport,
} from "@pstash/bio-core";
import {
  type CanvasTheme,
  type CanvasThemeMode,
  type FontPreset,
  drawCanvasTooltip,
  getCanvasTheme,
  getFeatureColor,
  setupRetinaCanvas,
  traceRoundedRect,
  truncateTextWithEllipsis,
  useCanvasFontPreset,
  useCanvasFontReady,
  useDevicePixelRatio,
  withAlpha,
} from "./theme";
import {
  type CircularArcHitTarget,
  type NormalizedRange,
  type PackedInterval,
  type Point2D,
  type PositionedRadialLabel,
  type RadialLabelInput,
  type SequenceSelection,
  HALF_PI,
  TWO_PI,
  angleToBp,
  bpToAngle,
  circularDragToSelection,
  computeCircularLod,
  computeGcContent,
  computeGcProfile,
  formatBp,
  getFeatureCircularSpan,
  hitTestCircularArcs,
  layoutRadialLabels,
  normalizeCircularRange,
  packIntervalsIntoLanes,
  polarToCartesian,
  traceCurvedArrowArc,
} from "./geometry";
import {
  type SpringValue,
  computeFrameDtSec,
  createWheelGestureClassifier,
  damp,
  easeOutCubic,
  easeOutQuart,
  prefersReducedMotion,
  stepSpring,
} from "./motion";
import { resolveMapCommitFocusBp } from "./sequence-scroll-memory";
import {
  TouchGestureController,
  createSyntheticContextMenuEvent,
} from "./touch-gestures";

export interface RevealedCircularArcSegment {
  startAngle: number;
  endAngle: number;
  hasStart: boolean;
  hasEnd: boolean;
}

/**
 * Resolves visible canvas arc segments for a feature or primer under the entrance
 * reveal sweep. Once `arcReveal >= 0.999`, returns the unbroken full arc (extending
 * past 3*PI/2 for origin-wrapping items). During animation (`arcReveal < 0.999`),
 * items extending past 3*PI/2 are split into a pre-origin `[startAngle, 3*PI/2]`
 * slice and a post-origin `[-PI/2, postOriginEnd]` slice clipped to `revealEndAngle`.
 */
export function resolveRevealedCircularArcSegments(
  startBp: number,
  lengthBp: number,
  seqLength: number,
  minSweepRad: number,
  arcReveal: number,
): RevealedCircularArcSegment[] {
  if (seqLength <= 0 || lengthBp <= 0) return [];
  const startAngle = bpToAngle(startBp, seqLength);
  const rawSweep = (Math.min(lengthBp, seqLength) / seqLength) * TWO_PI;
  const effectiveSweep = Math.min(TWO_PI, Math.max(rawSweep, minSweepRad));
  const fullEnd = startAngle + effectiveSweep;

  if (arcReveal >= 0.999) {
    return [{ startAngle, endAngle: fullEnd, hasStart: true, hasEnd: true }];
  }

  const originEndAngle = -HALF_PI + TWO_PI;
  const revealEndAngle = -HALF_PI + TWO_PI * Math.max(0, arcReveal);

  if (fullEnd <= originEndAngle + 1e-6) {
    if (startAngle > revealEndAngle) return [];
    const endAngle = Math.min(fullEnd, revealEndAngle);
    if (endAngle <= startAngle + 0.001) return [];
    return [{ startAngle, endAngle, hasStart: true, hasEnd: true }];
  }

  const segments: RevealedCircularArcSegment[] = [];
  const postOriginEnd = fullEnd - TWO_PI;

  const preEnd = Math.min(originEndAngle, revealEndAngle);
  if (preEnd > startAngle + 0.001) {
    segments.push({
      startAngle,
      endAngle: preEnd,
      hasStart: true,
      hasEnd: false,
    });
  }

  const postEnd = Math.min(postOriginEnd, revealEndAngle);
  if (postEnd > -HALF_PI + 0.001) {
    segments.push({
      startAngle: -HALF_PI,
      endAngle: postEnd,
      hasStart: false,
      hasEnd: true,
    });
  }

  return segments;
}

export type CircularCanvasHit =
  | { kind: "feature"; feature: Feature; x: number; y: number }
  | { kind: "enzyme"; site: CutSite; x: number; y: number }
  | { kind: "primer"; primer: Primer; x: number; y: number }
  | { kind: "crispr"; guide: CrisprGuide; x: number; y: number }
  | { kind: "ring"; bp: number; x: number; y: number };

export interface CircularMapCanvasProps {
  construct: Construct;
  cutSites?: CutSite[];
  verification?: VerificationReport | null;
  crisprGuides?: CrisprGuide[];
  selection?: SequenceSelection | null;
  selectedFeatureId?: string | null;
  selectedCutSiteKey?: string | null;
  theme?: CanvasThemeMode;
  fontPreset?: FontPreset;
  colorBlindSafe?: boolean;
  showEnzymes?: boolean;
  uniqueCuttersOnly?: boolean;
  showPrimers?: boolean;
  showCrispr?: boolean;
  showGcRing?: boolean;
  showVerificationRing?: boolean;
  showLabels?: boolean;
  /** Show bottom-right floating +/-/1:1 zoom buttons (defaults to false since SplitWorkbench provides controls). */
  showZoomControls?: boolean;
  /** Timestamp (e.g. Date.now()) triggering a 650ms luminous live-sync ripple pulse. */
  syncPulseAt?: number;
  /** Clean print-white manuscript publication mode (<=10 unique cutters, zero UI overlays). */
  publicationMode?: boolean;
  className?: string;
  onSelectionChange?: (selection: SequenceSelection | null) => void;
  onSelectionCommit?: (selection: SequenceSelection | null, focusBp?: number) => void;
  onFeatureClick?: (feature: Feature) => void;
  onFeatureDoubleClick?: (feature: Feature) => void;
  onFeatureHover?: (feature: Feature | null) => void;
  onCutSiteClick?: (site: CutSite) => void;
  onCutSiteDoubleClick?: (site: CutSite) => void;
  onPrimerClick?: (primer: Primer) => void;
  onPrimerDoubleClick?: (primer: Primer) => void;
  onCrisprClick?: (guide: CrisprGuide) => void;
  onContextMenuCanvas?: (
    e: React.MouseEvent<HTMLCanvasElement>,
    hit: CircularCanvasHit | null
  ) => void;
}

export interface CircularMapCanvasHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  resetView: () => void;
  exportPng: () => string | null;
}

interface LabelHitBox {
  x: number;
  y: number;
  width: number;
  height: number;
  payload:
    | { kind: "feature"; feature: Feature }
    | { kind: "enzyme"; site: CutSite };
}

interface PointHitTarget<T> {
  x: number;
  y: number;
  radius: number;
  data: T;
}

interface CameraState {
  zoom: number;
  panX: number;
  panY: number;
  targetZoom: number;
  targetPanX: number;
  targetPanY: number;
}

interface DragState {
  mode: "none" | "pan" | "select" | "resize-start" | "resize-end";
  startX: number;
  startY: number;
  startPanX: number;
  startPanY: number;
  anchorBp: number;
  fixedBp: number;
  lastAngle: number;
  cumulativeDeltaAngle: number;
  moved: boolean;
}

interface SelectionHandleCache {
  startPt: Point2D;
  endPt: Point2D;
  norm: NormalizedRange;
}

type LastClickTarget =
  | { kind: "feature"; data: Feature; clientX: number; clientY: number; time: number }
  | { kind: "primer"; data: Primer; clientX: number; clientY: number; time: number }
  | { kind: "enzyme"; data: CutSite; clientX: number; clientY: number; time: number };

function getCutSiteKey(site: CutSite): string {
  return `${site.enzymeName}@${site.topCut}`;
}

function getHoverSignature(hit: CircularCanvasHit | null): string | null {
  if (!hit || hit.kind === "ring") return null;
  if (hit.kind === "feature") return `f:${hit.feature.id}`;
  if (hit.kind === "enzyme") return `e:${getCutSiteKey(hit.site)}`;
  if (hit.kind === "primer") return `p:${hit.primer.id}`;
  if (hit.kind === "crispr") return `c:${hit.guide.id}`;
  return null;
}

export const CircularMapCanvas = forwardRef<CircularMapCanvasHandle, CircularMapCanvasProps>(
  function CircularMapCanvas(
    {
      construct,
      cutSites = [],
      verification = null,
      crisprGuides,
      selection = null,
      selectedFeatureId = null,
      selectedCutSiteKey = null,
      theme: themeMode = "dark",
      fontPreset,
      colorBlindSafe = false,
      showEnzymes = true,
      uniqueCuttersOnly = false,
      showPrimers = true,
      showCrispr = true,
      showGcRing = true,
      showVerificationRing = true,
      showLabels = true,
      showZoomControls = false,
      syncPulseAt,
      publicationMode = false,
      className = "",
      onSelectionChange,
      onSelectionCommit,
      onFeatureClick,
      onFeatureDoubleClick,
      onFeatureHover,
      onCutSiteClick,
      onCutSiteDoubleClick,
      onPrimerClick,
      onPrimerDoubleClick,
      onCrisprClick,
      onContextMenuCanvas,
    },
    ref
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const sizeRef = useRef({ width: 640, height: 520 });

    const cameraRef = useRef<CameraState>({
      zoom: 1,
      panX: 0,
      panY: 0,
      targetZoom: 1,
      targetPanX: 0,
      targetPanY: 0,
    });

    const dragRef = useRef<DragState>({
      mode: "none",
      startX: 0,
      startY: 0,
      startPanX: 0,
      startPanY: 0,
      anchorBp: 0,
      fixedBp: 0,
      lastAngle: 0,
      cumulativeDeltaAngle: 0,
      moved: false,
    });

    const hoverRef = useRef<CircularCanvasHit | null>(null);
    const touchControllerRef = useRef<TouchGestureController | null>(null);
    const lastClickTargetRef = useRef<LastClickTarget | null>(null);
    const lastNotifiedFeatureIdRef = useRef<string | null>(null);
    const activeSelectionRef = useRef<SequenceSelection | null>(selection);
    const pendingSelectionRef = useRef<{ hasPending: boolean; sel: SequenceSelection | null }>({
      hasPending: false,
      sel: null,
    });
    const selectionEmitRafRef = useRef<number | null>(null);
    const wheelClassifierRef = useRef(createWheelGestureClassifier());
    const rafIdRef = useRef<number | null>(null);
    const lastFrameTsRef = useRef<number>(0);
    const hoverSpringsRef = useRef<Map<string, SpringValue>>(new Map());
    const selRevealRef = useRef<SpringValue>({ value: 1, velocity: 0 });
    /** Sentinel `-1` means "initialize on next rAF frameNow" (avoids Safari/WebKit clock skew). */
    const pulseStartRef = useRef<number | null>(null);
    const lastSyncPulsePropRef = useRef<number | undefined>(syncPulseAt);
    const entranceStartRef = useRef<number | null>(null);
    const prevConstructIdRef = useRef<string>(construct.id);

    // Hit-test caches rebuilt on each render frame (zero React state!)
    const featureTargetsRef = useRef<CircularArcHitTarget<Feature>[]>([]);
    const primerTargetsRef = useRef<CircularArcHitTarget<Primer>[]>([]);
    const crisprTargetsRef = useRef<PointHitTarget<CrisprGuide>[]>([]);
    const enzymeTickTargetsRef = useRef<
      Array<{ x1: number; y1: number; x2: number; y2: number; site: CutSite }>
    >([]);
    const labelHitBoxesRef = useRef<LabelHitBox[]>([]);
    const selHandlesRef = useRef<SelectionHandleCache | null>(null);
    const geomCacheRef = useRef({ cx: 320, cy: 260, baseRadius: 150 });

    // Sync incoming controlled selection prop into ref without clobbering active drag
    useEffect(() => {
      if (
        dragRef.current.mode !== "select" &&
        dragRef.current.mode !== "resize-start" &&
        dragRef.current.mode !== "resize-end"
      ) {
        const prev = activeSelectionRef.current;
        const changed =
          selection !== null &&
          (!prev ||
            prev.start !== selection.start ||
            prev.end !== selection.end ||
            Boolean(prev.wrapsOrigin) !== Boolean(selection.wrapsOrigin));
        activeSelectionRef.current = selection;
        if (changed) {
          selRevealRef.current = prefersReducedMotion()
            ? { value: 1, velocity: 0 }
            : { value: 0.15, velocity: 0 };
        }
      }
    }, [selection]);

    const seqLength = Math.max(1, construct.sequence.length);
    const activeGuides = crisprGuides ?? construct.crisprGuides ?? [];
    const activeFontPreset = useCanvasFontPreset(fontPreset);
    const effectiveThemeMode: CanvasThemeMode = publicationMode ? "light" : themeMode;
    const theme = useMemo(
      () => getCanvasTheme(effectiveThemeMode, { colorBlindSafe, fontPreset: activeFontPreset }),
      [effectiveThemeMode, colorBlindSafe, activeFontPreset]
    );

    // Precompute GC% and radial GC profile (memoized on sequence)
    const gcPercent = useMemo(
      () => computeGcContent(construct.sequence),
      [construct.sequence]
    );
    const gcProfile = useMemo(
      () => computeGcProfile(construct.sequence, 180),
      [construct.sequence]
    );

    // Precompute lane-packed features split cleanly into outer (forward/undirected) and inner (reverse)
    const packedFeatures = useMemo(() => {
      const outerInput: Array<{
        id: string;
        start: number;
        end: number;
        wrapsOrigin: boolean;
        priority: number;
        data: Feature;
      }> = [];
      const innerInput: Array<{
        id: string;
        start: number;
        end: number;
        wrapsOrigin: boolean;
        priority: number;
        data: Feature;
      }> = [];

      const gapBp = Math.max(2, Math.round(seqLength * 0.0005));

      for (const f of construct.features) {
        const span = getFeatureCircularSpan(f, seqLength);
        if (span.length <= 0) continue;
        const priority =
          f.type === "CDS" || f.type === "resistance" || f.type === "rep_origin"
            ? 3
            : f.type === "promoter" || f.type === "terminator"
              ? 2
              : 1;
        const entry = {
          id: f.id,
          start: span.start,
          end: span.end,
          wrapsOrigin: span.wrapsOrigin,
          priority,
          data: f,
        };
        if (f.strand === -1) {
          innerInput.push(entry);
        } else {
          outerInput.push(entry);
        }
      }

      return {
        outer: packIntervalsIntoLanes(outerInput, seqLength, {
          circular: true,
          minGapBp: gapBp,
          maxLanes: 5,
        }),
        inner: packIntervalsIntoLanes(innerInput, seqLength, {
          circular: true,
          minGapBp: gapBp,
          maxLanes: 5,
        }),
      };
    }, [construct.features, seqLength]);

    // Precompute lane-packed primers
    const packedPrimers = useMemo(() => {
      const gapBp = Math.max(8, Math.round(seqLength * 0.004));
      return packIntervalsIntoLanes(
        construct.primers.map((p) => ({
          id: p.id,
          start: p.start,
          end: p.end,
          wrapsOrigin: p.start > p.end,
          priority: 1,
          data: p,
        })),
        seqLength,
        { circular: true, minGapBp: gapBp, maxLanes: 3 }
      );
    }, [construct.primers, seqLength]);

    // Filter cut sites (in publication mode: <=10 cleanly spaced unique cutters)
    const visibleCutSites = useMemo(() => {
      if (!showEnzymes || cutSites.length === 0) return [];
      const filtered =
        publicationMode || uniqueCuttersOnly
          ? cutSites.filter((s) => (s.totalCutsForEnzyme ?? 1) === 1)
          : cutSites;
      if (!publicationMode || filtered.length <= 10) return filtered;
      const sorted = [...filtered].sort((a, b) => a.topCut - b.topCut);
      const picked: CutSite[] = [];
      const minSpacing = seqLength / 11;
      for (const site of sorted) {
        if (picked.length === 0 || site.topCut - picked[picked.length - 1].topCut >= minSpacing) {
          picked.push(site);
          if (picked.length >= 10) break;
        }
      }
      if (picked.length < 10) {
        for (const site of sorted) {
          if (picked.length >= 10) break;
          if (!picked.includes(site)) picked.push(site);
        }
      }
      return picked;
    }, [cutSites, showEnzymes, uniqueCuttersOnly, publicationMode, seqLength]);

    // Latest props stored in ref for rAF draw loop (avoids re-binding listeners)
    const propsRef = useRef({
      construct,
      theme,
      seqLength,
      gcPercent,
      gcProfile,
      packedFeatures,
      packedPrimers,
      visibleCutSites,
      verification,
      activeGuides,
      selectedFeatureId,
      selectedCutSiteKey,
      showEnzymes,
      showPrimers,
      showCrispr,
      showGcRing,
      showVerificationRing,
      showLabels,
      publicationMode,
      colorBlindSafe,
      onSelectionChange,
      onSelectionCommit,
      onFeatureClick,
      onFeatureDoubleClick,
      onFeatureHover,
      onCutSiteClick,
      onCutSiteDoubleClick,
      onPrimerClick,
      onPrimerDoubleClick,
      onCrisprClick,
      onContextMenuCanvas,
    });

    propsRef.current = {
      construct,
      theme,
      seqLength,
      gcPercent,
      gcProfile,
      packedFeatures,
      packedPrimers,
      visibleCutSites,
      verification,
      activeGuides,
      selectedFeatureId,
      selectedCutSiteKey,
      showEnzymes,
      showPrimers,
      showCrispr,
      showGcRing,
      showVerificationRing,
      showLabels,
      publicationMode,
      colorBlindSafe,
      onSelectionChange,
      onSelectionCommit,
      onFeatureClick,
      onFeatureDoubleClick,
      onFeatureHover,
      onCutSiteClick,
      onCutSiteDoubleClick,
      onPrimerClick,
      onPrimerDoubleClick,
      onCrisprClick,
      onContextMenuCanvas,
    };

    const clampPan = useCallback((panX: number, panY: number) => {
      const { width, height } = sizeRef.current;
      const { baseRadius } = geomCacheRef.current;
      const limitX = baseRadius * 1.5 + width * 0.4;
      const limitY = baseRadius * 1.5 + height * 0.4;
      return {
        x: Math.max(-limitX, Math.min(limitX, panX)),
        y: Math.max(-limitY, Math.min(limitY, panY)),
      };
    }, []);

    /**
     * Core scene renderer shared between live interactive frames and crisp 1800×1800 offscreen export.
     */
    const renderScene = useCallback(
      (
        ctx: CanvasRenderingContext2D,
        width: number,
        height: number,
        opts: {
          zoom: number;
          panX: number;
          panY: number;
          dt: number;
          frameNow: number;
          arcReveal: number;
          scaleSettle: number;
          labelAlpha: number;
          isExport: boolean;
          overridePub?: boolean;
          overrideTheme?: CanvasTheme;
        }
      ): boolean => {
        const p = propsRef.current;
        const pub = opts.overridePub ?? p.publicationMode;
        const t = opts.overrideTheme ?? p.theme;
        const len = p.seqLength;
        const hover = opts.isExport ? null : hoverRef.current;
        let needsAnotherFrame = false;

        // Clear background
        ctx.fillStyle = t.bg;
        ctx.fillRect(0, 0, width, height);

        // Subtle radial ambient glow in Dark Mode for depth (hidden in publication mode)
        if (!pub && t.mode === "dark") {
          const glow = ctx.createRadialGradient(
            width / 2 + opts.panX,
            height / 2 + opts.panY,
            10,
            width / 2 + opts.panX,
            height / 2 + opts.panY,
            Math.max(width, height) * 0.55
          );
          glow.addColorStop(0, "rgba(99, 102, 241, 0.06)");
          glow.addColorStop(0.55, "rgba(15, 23, 42, 0.02)");
          glow.addColorStop(1, "rgba(11, 13, 18, 0)");
          ctx.fillStyle = glow;
          ctx.fillRect(0, 0, width, height);
        }

        // Dynamic horizontal & vertical budget sizing so outer tracks + elbow + labels NEVER collide or squash
        const minDim = Math.min(width, height);
        const outerLanes = Math.max(1, p.packedFeatures.outer.laneCount);
        const innerLanes = Math.max(1, p.packedFeatures.inner.laneCount);
        const hasVerification = !pub && p.showVerificationRing && Boolean(p.verification);
        const hasPrimers = !pub && p.showPrimers && p.packedPrimers.items.length > 0;
        const isCompact = width < 480;
        const labelColumnW = p.showLabels
          ? Math.max(54, Math.min(118, width * (isCompact ? 0.155 : 0.19)))
          : 12;
        const labelRingGap = p.showLabels ? (isCompact ? 8 : 16) : 6;
        const elbowLen = p.showLabels ? (isCompact ? 6 : 12) : 0;

        // 2-step fixed-point sizing for baseRadius given track thickness
        let unzoomedR = Math.max(76, minDim * 0.27);
        for (let iter = 0; iter < 2; iter++) {
          const tt = Math.max(6.5, Math.min(14.5, unzoomedR * 0.072));
          const tg = Math.max(2, tt * 0.26);
          const budgetOuterLanes = isCompact ? Math.min(outerLanes, 2) : Math.min(outerLanes, 3);
          const outerTracksPx = 6 + budgetOuterLanes * (tt + tg);
          const verExtra = hasVerification ? 11 : 0;
          const primerExtra = hasPrimers ? 6 + Math.min(p.packedPrimers.laneCount, 1) * 6 : 0;
          const outerStackPx = outerTracksPx + verExtra + primerExtra + 2;

          const horizAvail = width / 2 - outerStackPx - labelRingGap - elbowLen - labelColumnW - 4;
          const vertAvail = height / 2 - outerStackPx - (p.showLabels ? 24 : 14) - 14;
          const minR = Math.min(82, width * 0.215);
          unzoomedR = Math.max(minR, Math.min(minDim * 0.305, horizAvail, vertAvail));
        }

        const baseRadius = unzoomedR * opts.zoom * opts.scaleSettle;
        const cx = width / 2 + opts.panX;
        const cy = height / 2 + opts.panY;

        if (!opts.isExport) {
          geomCacheRef.current = { cx, cy, baseRadius };
        }

        const lod = computeCircularLod(len, opts.zoom, unzoomedR);
        const trackThickness = Math.max(6.5, Math.min(14.5, baseRadius * 0.072));
        const trackGap = Math.max(2, trackThickness * 0.26);
        const revealComplete = opts.arcReveal >= 0.999;
        const revealEndAngle = revealComplete
          ? -HALF_PI + TWO_PI
          : -HALF_PI + TWO_PI * opts.arcReveal;

        // Reset hit-test caches
        const featureHits: CircularArcHitTarget<Feature>[] = [];
        const primerHits: CircularArcHitTarget<Primer>[] = [];
        const crisprHits: PointHitTarget<CrisprGuide>[] = [];
        const labelHits: LabelHitBox[] = [];
        let nextSelHandles: SelectionHandleCache | null = null;

        // Compute inner/outer structural radii
        const innerFeatureFloor =
          baseRadius - 7 - innerLanes * (trackThickness + trackGap);
        const tickNumberR = innerFeatureFloor - 12;

        // 1. Optional GC% radial sparkline ring (placed cleanly inside coordinate numbers)
        let gcInnerEdgeR = tickNumberR - 5;
        if (!pub && p.showGcRing && tickNumberR > 62) {
          const gcMidR = Math.max(46, tickNumberR - 13);
          const gcAmp = Math.min(8, Math.max(4, baseRadius * 0.04));
          gcInnerEdgeR = gcMidR - gcAmp - 4;

          ctx.save();
          ctx.beginPath();
          ctx.arc(cx, cy, gcMidR, -Math.PI / 2, revealEndAngle);
          ctx.strokeStyle = t.gcBaseline;
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 3]);
          ctx.stroke();
          ctx.setLineDash([]);

          const bins = p.gcProfile.length;
          const maxBin = Math.max(1, Math.round(bins * opts.arcReveal));
          ctx.beginPath();
          for (let i = 0; i <= maxBin; i++) {
            const val = p.gcProfile[i % bins];
            const delta = (val - 0.5) * 2 * gcAmp;
            const a = -Math.PI / 2 + (i / bins) * TWO_PI;
            const pt = polarToCartesian(cx, cy, gcMidR + delta, a);
            if (i === 0) ctx.moveTo(pt.x, pt.y);
            else ctx.lineTo(pt.x, pt.y);
          }
          if (opts.arcReveal >= 0.999) {
            ctx.closePath();
            ctx.fillStyle = withAlpha("#06B6D4", t.mode === "dark" ? 0.12 : 0.1);
            ctx.fill();
          }
          ctx.strokeStyle = t.gcHigh;
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.restore();
        }

        // 2. Optional Sequencing Verification Coverage Ring (covered + mismatch ticks with outward triangles!)
        const outerFeatureCeiling =
          baseRadius + 7 + outerLanes * (trackThickness + trackGap);
        let outerCursorR = outerFeatureCeiling;

        if (hasVerification && p.verification) {
          const verR = outerCursorR + 8;
          outerCursorR = verR + 8;

          ctx.save();
          ctx.beginPath();
          ctx.arc(cx, cy, verR, -Math.PI / 2, revealEndAngle);
          ctx.strokeStyle = t.verificationUncovered;
          ctx.lineWidth = 4;
          ctx.stroke();

          ctx.lineWidth = 4.5;
          ctx.lineCap = "butt";
          ctx.strokeStyle = t.verificationOk;
          for (const interval of p.verification.coverageIntervals) {
            if (interval.depth <= 0) continue;
            const segs: Array<[number, number]> =
              interval.start > interval.end
                ? [
                    [interval.start, len],
                    ...(interval.end > 0 ? ([[0, interval.end]] as Array<[number, number]>) : []),
                  ]
                : [[interval.start, interval.end]];
            for (const [s, e] of segs) {
              const a1 = bpToAngle(s, len);
              const a2 = Math.min(revealEndAngle, bpToAngle(e, len));
              if (a2 <= a1) continue;
              ctx.beginPath();
              ctx.arc(cx, cy, verR, a1, a2, false);
              ctx.stroke();
            }
          }

          // Mismatch ticks + outward radial triangles (color-blind-safe redundant shape!)
          for (const variant of p.verification.variants) {
            const a = bpToAngle(variant.refPos, len);
            if (a > revealEndAngle) continue;
            const innerPt = polarToCartesian(cx, cy, verR - 5, a);
            const outerPt = polarToCartesian(cx, cy, verR + 4.5, a);
            ctx.beginPath();
            ctx.moveTo(innerPt.x, innerPt.y);
            ctx.lineTo(outerPt.x, outerPt.y);
            ctx.strokeStyle = t.verificationErr;
            ctx.lineWidth = 2;
            ctx.stroke();

            // Outward radial triangle at variant position
            const triTip = polarToCartesian(cx, cy, verR + 10.5, a);
            const baseAngleSpan = 4.2 / Math.max(30, verR + 4.5);
            const triLeft = polarToCartesian(cx, cy, verR + 4.2, a - baseAngleSpan);
            const triRight = polarToCartesian(cx, cy, verR + 4.2, a + baseAngleSpan);
            ctx.beginPath();
            ctx.moveTo(triTip.x, triTip.y);
            ctx.lineTo(triLeft.x, triLeft.y);
            ctx.lineTo(triRight.x, triRight.y);
            ctx.closePath();
            ctx.fillStyle = t.verificationErr;
            ctx.fill();
            ctx.strokeStyle = t.bg;
            ctx.lineWidth = 0.8;
            ctx.stroke();
          }
          ctx.restore();
        }

        // 3. Interactive Selection Arc (translucent luminous wedge + smooth reveal sweep + draggable handles)
        const sel = opts.isExport ? null : activeSelectionRef.current;
        if (!pub && sel) {
          const norm = normalizeCircularRange(
            sel.start,
            sel.end,
            len,
            p.construct.topology === "circular",
            sel.wrapsOrigin
          );
          if (norm.length > 0) {
            if (!opts.isExport && stepSpring(selRevealRef.current, 1, 260, 24, opts.dt)) {
              needsAnotherFrame = true;
            }
            const reveal = Math.max(0.05, Math.min(1, selRevealRef.current.value));
            const aStart = bpToAngle(norm.start, len);
            const sweep = (norm.length / len) * TWO_PI * reveal;
            const aEnd = aStart + sweep;
            const wedgeInner = Math.max(34, innerFeatureFloor - 4);
            const wedgeOuter = outerCursorR + 9;

            ctx.save();
            ctx.beginPath();
            ctx.arc(cx, cy, wedgeOuter, aStart, aEnd, false);
            ctx.arc(cx, cy, wedgeInner, aEnd, aStart, true);
            ctx.closePath();
            ctx.fillStyle = t.selectionFill;
            ctx.fill();

            ctx.beginPath();
            ctx.arc(cx, cy, baseRadius, aStart, aEnd, false);
            ctx.strokeStyle = t.selectionStroke;
            ctx.lineWidth = 3;
            ctx.stroke();

            const startPt = polarToCartesian(cx, cy, baseRadius, aStart);
            const endPt = polarToCartesian(cx, cy, baseRadius, aEnd);
            nextSelHandles = { startPt, endPt, norm };

            for (const [boundaryAngle, handlePt] of [
              [aStart, startPt],
              [aEnd, endPt],
            ] as const) {
              const p0 = polarToCartesian(cx, cy, wedgeInner, boundaryAngle);
              const p1 = polarToCartesian(cx, cy, wedgeOuter, boundaryAngle);
              ctx.beginPath();
              ctx.moveTo(p0.x, p0.y);
              ctx.lineTo(p1.x, p1.y);
              ctx.strokeStyle = t.selectionStroke;
              ctx.lineWidth = 1.5;
              ctx.stroke();

              ctx.beginPath();
              ctx.arc(handlePt.x, handlePt.y, 4.6, 0, TWO_PI);
              ctx.fillStyle = t.selectionHandle;
              ctx.fill();
              ctx.strokeStyle = t.bg;
              ctx.lineWidth = 1.5;
              ctx.stroke();
            }
            ctx.restore();
          }
        }

        // 4. Main Backbone Ring + Batched Coordinate Ticks
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, baseRadius, -Math.PI / 2, revealEndAngle);
        ctx.strokeStyle = pub ? "#1E293B" : t.ringBackbone;
        ctx.lineWidth = pub ? 2.4 : 2;
        ctx.stroke();

        // Optional 650ms CLI/MCP Live-Sync Concentric Ripple Pulse
        if (!pub && !opts.isExport && pulseStartRef.current !== null) {
          if (pulseStartRef.current < 0) {
            pulseStartRef.current = opts.frameNow;
          }
          const elapsed = opts.frameNow - pulseStartRef.current;
          const duration = 650;
          if (elapsed < duration) {
            const rawP = Math.max(0, Math.min(1, elapsed / duration));
            const eased = easeOutCubic(rawP);
            const rippleR = baseRadius + 48 * eased;
            const opacity = (1 - eased) * 0.52;
            ctx.save();
            ctx.beginPath();
            ctx.arc(cx, cy, rippleR, 0, TWO_PI);
            ctx.strokeStyle = withAlpha(t.mode === "dark" ? "#22D3EE" : "#4F46E5", opacity);
            ctx.lineWidth = 3 * (1 - rawP) + 0.8;
            ctx.stroke();

            ctx.beginPath();
            ctx.arc(cx, cy, baseRadius + 24 * eased, 0, TWO_PI);
            ctx.strokeStyle = withAlpha("#6366F1", opacity * 0.65);
            ctx.lineWidth = 1.6 * (1 - rawP) + 0.5;
            ctx.stroke();
            ctx.restore();
            needsAnotherFrame = true;
          } else {
            pulseStartRef.current = null;
          }
        }

        // Subtle outer track guide ring
        ctx.beginPath();
        ctx.arc(cx, cy, baseRadius + 4, -Math.PI / 2, revealEndAngle);
        ctx.strokeStyle = t.ringTrack;
        ctx.lineWidth = 1;
        ctx.stroke();

        // Origin 12 o'clock notch
        const originTop = polarToCartesian(cx, cy, baseRadius - 6, -Math.PI / 2);
        const originBot = polarToCartesian(cx, cy, baseRadius + 6, -Math.PI / 2);
        ctx.beginPath();
        ctx.moveTo(originTop.x, originTop.y);
        ctx.lineTo(originBot.x, originBot.y);
        ctx.strokeStyle = pub ? "#0F172A" : t.textSecondary;
        ctx.lineWidth = 1.8;
        ctx.stroke();

        // Batched minor ticks (single beginPath + stroke!)
        if (lod.showMinorTicks && lod.minorTickStep > 0) {
          ctx.beginPath();
          for (let bp = 0; bp < len; bp += lod.minorTickStep) {
            if (bp % lod.majorTickStep === 0) continue;
            const a = bpToAngle(bp, len);
            if (a > revealEndAngle) break;
            const p0 = polarToCartesian(cx, cy, baseRadius - 3, a);
            const p1 = polarToCartesian(cx, cy, baseRadius, a);
            ctx.moveTo(p0.x, p0.y);
            ctx.lineTo(p1.x, p1.y);
          }
          ctx.strokeStyle = t.ringTick;
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        // Batched major ticks on backbone
        ctx.beginPath();
        const majorTickBps: number[] = [];
        for (let bp = 0; bp < len; bp += lod.majorTickStep) {
          if (bp > 0 && len - bp < lod.majorTickStep * 0.45) continue;
          const a = bpToAngle(bp, len);
          if (a > revealEndAngle) break;
          majorTickBps.push(bp);
          const p0 = polarToCartesian(cx, cy, baseRadius - 6, a);
          const p1 = polarToCartesian(cx, cy, baseRadius + 1, a);
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
        }
        ctx.strokeStyle = t.ringTickMajor;
        ctx.lineWidth = 1.25;
        ctx.stroke();
        ctx.restore();

        // 5. Concentric Feature Tracks (outer = forward/undirected, inner = reverse)
        const hoverSprings = hoverSpringsRef.current;
        const activeFeatureIds = new Set<string>();

        const drawFeatureTrack = (
          packed: PackedInterval<Feature>[],
          direction: "outer" | "inner"
        ) => {
          for (const item of packed) {
            const feat = item.data;
            const sweep = (item.length / len) * TWO_PI;
            if (sweep < lod.minFeatureArcRad && feat.id !== p.selectedFeatureId) continue;

            const segments = resolveRevealedCircularArcSegments(
              item.start,
              item.length,
              len,
              0.014,
              opts.arcReveal,
            );
            if (segments.length === 0) continue;

            activeFeatureIds.add(feat.id);

            const baseInnerR =
              direction === "outer"
                ? baseRadius + 7 + item.lane * (trackThickness + trackGap)
                : Math.max(
                    26,
                    baseRadius - 7 - (item.lane + 1) * trackThickness - item.lane * trackGap
                  );
            const baseOuterR = baseInnerR + trackThickness;

            const color = getFeatureColor(feat, t);
            const isHovered =
              !pub && !opts.isExport && hover?.kind === "feature" && hover.feature.id === feat.id;
            const isSelected = !pub && !opts.isExport && p.selectedFeatureId === feat.id;

            let hoverProgress = 0;
            if (!opts.isExport) {
              let spring = hoverSprings.get(feat.id);
              if (isHovered && !spring) {
                spring = { value: 0, velocity: 0 };
                hoverSprings.set(feat.id, spring);
              }
              if (spring) {
                const target = isHovered ? 1 : 0;
                const moving = stepSpring(spring, target, 320, 26, opts.dt);
                if (moving) needsAnotherFrame = true;
                hoverProgress = Math.max(0, Math.min(1.25, spring.value));
                if (!moving && target === 0) {
                  hoverSprings.delete(feat.id);
                }
              }
            }

            const liftPx = hoverProgress * 3.5 * (direction === "outer" ? 1 : -1);
            const innerR = Math.max(22, baseInnerR + liftPx);
            const outerR = Math.max(innerR + 4, baseOuterR + liftPx);

            const glowBlur = isSelected ? Math.max(14, 13 * hoverProgress) : 13 * hoverProgress;
            const baseAlpha = pub ? 0.94 : t.mode === "dark" ? 0.85 : 0.89;
            const fillAlpha = isSelected
              ? 0.98
              : baseAlpha + (0.98 - baseAlpha) * Math.min(1, hoverProgress);
            const strokeColor = isSelected
              ? t.mode === "dark"
                ? "#FFFFFF"
                : "#0F172A"
              : hoverProgress > 0.15
                ? t.hoverGlow
                : withAlpha(color, 1);
            const strokeW = isSelected ? 2 : 0.9 + 0.65 * Math.min(1, hoverProgress);

            for (const seg of segments) {
              const segStrand: Strand =
                feat.strand === 0
                  ? 0
                  : feat.strand === 1
                    ? seg.hasEnd
                      ? 1
                      : 0
                    : seg.hasStart
                      ? -1
                      : 0;

              traceCurvedArrowArc(
                ctx,
                cx,
                cy,
                innerR,
                outerR,
                seg.startAngle,
                seg.endAngle,
                segStrand,
              );

              if (glowBlur > 0.2) {
                ctx.shadowColor = withAlpha(color, 0.45 + 0.25 * Math.min(1, hoverProgress));
                ctx.shadowBlur = glowBlur;
              }

              ctx.fillStyle = withAlpha(color, fillAlpha);
              ctx.fill();

              if (glowBlur > 0.2) {
                ctx.shadowColor = "transparent";
                ctx.shadowBlur = 0;
              }

              ctx.strokeStyle = strokeColor;
              ctx.lineWidth = strokeW;
              ctx.stroke();
            }

            featureHits.push({
              id: feat.id,
              start: item.start,
              end: item.end,
              wrapsOrigin: Boolean(item.wrapsOrigin),
              innerRadius: baseInnerR,
              outerRadius: baseOuterR,
              minSweepRad: 0.014,
              data: feat,
            });
          }
        };

        drawFeatureTrack(p.packedFeatures.outer.items, "outer");
        drawFeatureTrack(p.packedFeatures.inner.items, "inner");

        if (!opts.isExport) {
          for (const id of hoverSprings.keys()) {
            if (!activeFeatureIds.has(id)) hoverSprings.delete(id);
          }
        }

        // Draw coordinate tick numbers AFTER inner features, cleanly inside `innerFeatureFloor - 12`!
        if (tickNumberR > 42 && majorTickBps.length > 0) {
          ctx.save();
          ctx.font = `500 10px ${t.fontMono}`;
          ctx.fillStyle = t.textMuted;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          for (const bp of majorTickBps) {
            const a = bpToAngle(bp, len);
            const labelPt = polarToCartesian(cx, cy, tickNumberR, a);
            const labelStr = bp === 0 ? "1" : bp >= 10000 ? `${(bp / 1000).toFixed(0)}k` : `${bp}`;
            ctx.fillText(labelStr, labelPt.x, labelPt.y);
          }
          ctx.restore();
        }

        // 6. Primer Binding Arrows with 5' Flap Tails
        if (hasPrimers) {
          const primerBaseR = outerCursorR + 9;
          const primerStep = 8;
          outerCursorR = primerBaseR + p.packedPrimers.laneCount * primerStep + 4;

          for (const item of p.packedPrimers.items) {
            const primer = item.data;
            const r = primerBaseR + item.lane * primerStep;
            const segments = resolveRevealedCircularArcSegments(
              item.start,
              item.length,
              len,
              0.032,
              opts.arcReveal,
            );
            if (segments.length === 0) continue;

            const color = primer.color || t.primerDefault;
            const isHovered =
              !opts.isExport && hover?.kind === "primer" && hover.primer.id === primer.id;

            for (const seg of segments) {
              const segSweep = seg.endAngle - seg.startAngle;
              ctx.save();
              ctx.beginPath();
              ctx.arc(cx, cy, r, seg.startAngle, seg.endAngle, false);
              ctx.strokeStyle = color;
              ctx.lineWidth = isHovered ? 3.2 : 2.1;
              ctx.lineCap = "round";
              ctx.stroke();

              const drawTipAtEnd = primer.strand === 1 && seg.hasEnd;
              const drawTipAtStart = primer.strand === -1 && seg.hasStart;
              if ((drawTipAtEnd || drawTipAtStart) && ((seg.hasStart && seg.hasEnd) || segSweep >= 0.012)) {
                const arrowSpan = seg.hasStart && seg.hasEnd ? 0.035 : Math.min(0.035, segSweep);
                const tipAngle = drawTipAtEnd ? seg.endAngle : seg.startAngle;
                const backAngle = drawTipAtEnd
                  ? seg.endAngle - arrowSpan
                  : seg.startAngle + arrowSpan;
                const tipPt = polarToCartesian(cx, cy, r, tipAngle);
                const leftWing = polarToCartesian(cx, cy, r + 3.6, backAngle);
                const rightWing = polarToCartesian(cx, cy, r - 3.6, backAngle);
                ctx.beginPath();
                ctx.moveTo(tipPt.x, tipPt.y);
                ctx.lineTo(leftWing.x, leftWing.y);
                ctx.lineTo(rightWing.x, rightWing.y);
                ctx.closePath();
                ctx.fillStyle = color;
                ctx.fill();
              }

              const drawFlapAtStart = primer.strand === 1 && seg.hasStart;
              const drawFlapAtEnd = primer.strand === -1 && seg.hasEnd;
              if (primer.tailLength && primer.tailLength > 0 && (drawFlapAtStart || drawFlapAtEnd)) {
                const fivePrimeAngle = drawFlapAtStart ? seg.startAngle : seg.endAngle;
                const flapDir = primer.strand === 1 ? -0.055 : 0.055;
                const flapStart = polarToCartesian(cx, cy, r, fivePrimeAngle);
                const flapEnd = polarToCartesian(cx, cy, r + 9, fivePrimeAngle + flapDir);
                ctx.beginPath();
                ctx.moveTo(flapStart.x, flapStart.y);
                ctx.lineTo(flapEnd.x, flapEnd.y);
                ctx.strokeStyle = t.primerFlap;
                ctx.lineWidth = 1.6;
                ctx.setLineDash([2, 2]);
                ctx.stroke();
                ctx.setLineDash([]);
              }
              ctx.restore();
            }

            primerHits.push({
              id: primer.id,
              start: item.start,
              end: item.end,
              wrapsOrigin: Boolean(item.wrapsOrigin),
              innerRadius: r - 4,
              outerRadius: r + 4,
              minSweepRad: 0.032,
              data: primer,
            });
          }
        }

        // 7. Optional CRISPR gRNA Pins
        if (!pub && p.showCrispr && p.activeGuides.length > 0) {
          const pinR = baseRadius + 4;
          for (const guide of p.activeGuides.slice(0, 40)) {
            const a = bpToAngle(guide.cutPosition, len);
            if (a > revealEndAngle) continue;
            const basePt = polarToCartesian(cx, cy, baseRadius, a);
            const headPt = polarToCartesian(cx, cy, pinR + 10, a);
            const color =
              guide.onTargetScore >= 65
                ? t.crisprHigh
                : guide.onTargetScore >= 40
                  ? t.crisprMid
                  : t.crisprLow;
            const isHovered =
              !opts.isExport && hover?.kind === "crispr" && hover.guide.id === guide.id;

            ctx.beginPath();
            ctx.moveTo(basePt.x, basePt.y);
            ctx.lineTo(headPt.x, headPt.y);
            ctx.strokeStyle = withAlpha(color, 0.75);
            ctx.lineWidth = 1.25;
            ctx.stroke();

            const s = isHovered ? 4.8 : 3.6;
            ctx.beginPath();
            ctx.moveTo(headPt.x, headPt.y - s);
            ctx.lineTo(headPt.x + s, headPt.y);
            ctx.lineTo(headPt.x, headPt.y + s);
            ctx.lineTo(headPt.x - s, headPt.y);
            ctx.closePath();
            ctx.fillStyle = color;
            ctx.fill();
            ctx.strokeStyle = t.bg;
            ctx.lineWidth = 1;
            ctx.stroke();

            crisprHits.push({ x: headPt.x, y: headPt.y, radius: 7, data: guide });
          }
        }

        // 8. Radial De-Colliding Callout Layout FIRST, then draw enzyme ticks (full spokes ONLY for surviving labels; 5px backbone ticks for culled!)
        const enzymeTickR = outerCursorR + 4;
        const labelInputs: RadialLabelInput<
          { kind: "feature"; feature: Feature } | { kind: "enzyme"; site: CutSite }
        >[] = [];

        if (p.showLabels) {
          for (const hit of featureHits) {
            const feat = hit.data;
            const span = normalizeCircularRange(hit.start, hit.end, len, true, hit.wrapsOrigin);
            const midBp = (span.start + span.length / 2) % len;
            const angle = bpToAngle(midBp, len);
            const prio =
              feat.id === p.selectedFeatureId
                ? 100
                : feat.type === "CDS" || feat.type === "resistance" || feat.type === "rep_origin"
                  ? 44
                  : 28;
            // Anchor inner features cleanly at outer edge of backbone so leaders never cut across inner tracks
            const anchorR = Math.max(hit.outerRadius, baseRadius);
            labelInputs.push({
              id: `feat:${feat.id}`,
              text: feat.label || feat.name,
              angle,
              anchorRadius: anchorR,
              color: getFeatureColor(feat, t),
              bold: pub || feat.id === p.selectedFeatureId || feat.type === "CDS",
              priority: prio,
              data: { kind: "feature", feature: feat },
            });
          }

          for (const site of p.visibleCutSites) {
            const a = bpToAngle(site.topCut, len);
            const isUnique = (site.totalCutsForEnzyme ?? 1) === 1;
            const isBlocked = site.methylationBlocked;
            const isSelected = p.selectedCutSiteKey === getCutSiteKey(site);
            const labelText = isBlocked ? `${site.enzymeName}*` : site.enzymeName;
            labelInputs.push({
              id: `enz:${getCutSiteKey(site)}`,
              text: labelText,
              subtext: `${site.topCut + 1}`,
              angle: a,
              anchorRadius: enzymeTickR,
              color: isBlocked
                ? t.enzymeBlocked
                : isSelected
                  ? t.selectionStroke
                  : pub
                    ? "#334155"
                    : isUnique
                      ? t.enzymeUnique
                      : t.enzymeMulti,
              bold: !pub && (isUnique || isSelected),
              warning: isBlocked,
              priority: isSelected ? 110 : isUnique ? 35 : 12,
              data: { kind: "enzyme", site },
            });
          }
        }

        const labelRadius = outerCursorR + labelRingGap;
        const maxEnzymeBudget = width < 420 ? Math.min(lod.maxEnzymeLabels, 10) : lod.maxEnzymeLabels;
        const positioned: PositionedRadialLabel<
          { kind: "feature"; feature: Feature } | { kind: "enzyme"; site: CutSite }
        >[] =
          p.showLabels && labelInputs.length > 0
            ? layoutRadialLabels(labelInputs, {
                cx,
                cy,
                labelRadius,
                elbowLength: elbowLen,
                minVerticalGap: 16,
                minY: opts.isExport ? 36 : 46,
                maxY: height - (opts.isExport ? 36 : 38),
                maxLabels: lod.maxFeatureLabels + maxEnzymeBudget,
              })
            : [];

        const labeledEnzymeIds = new Set<string>();
        for (const lbl of positioned) {
          if (lbl.data?.kind === "enzyme") {
            labeledEnzymeIds.add(lbl.id);
          }
        }

        // Draw restriction cut site ticks: full spoke to enzymeTickR ONLY if labeled; short 5px backbone tick if culled!
        const nextEnzymeTickTargets: Array<{
          x1: number;
          y1: number;
          x2: number;
          y2: number;
          site: CutSite;
        }> = [];
        if (p.visibleCutSites.length > 0) {
          ctx.save();
          // Fast batched pass for unlabeled non-blocked short backbone ticks
          ctx.beginPath();
          for (const site of p.visibleCutSites) {
            const key = `enz:${getCutSiteKey(site)}`;
            if (labeledEnzymeIds.has(key) || site.methylationBlocked) continue;
            const a = bpToAngle(site.topCut, len);
            if (a > revealEndAngle) continue;
            const p0 = polarToCartesian(cx, cy, baseRadius, a);
            const p1 = polarToCartesian(cx, cy, baseRadius + 5, a);
            ctx.moveTo(p0.x, p0.y);
            ctx.lineTo(p1.x, p1.y);
            if (!opts.isExport) {
              nextEnzymeTickTargets.push({ x1: p0.x, y1: p0.y, x2: p1.x, y2: p1.y, site });
            }
          }
          ctx.strokeStyle = withAlpha(t.enzymeMulti, 0.42);
          ctx.lineWidth = 0.85;
          ctx.stroke();

          // Individual pass for labeled sites and blocked sites
          for (const site of p.visibleCutSites) {
            const key = `enz:${getCutSiteKey(site)}`;
            const isLabeled = labeledEnzymeIds.has(key);
            const isBlocked = site.methylationBlocked;
            if (!isLabeled && !isBlocked) continue;

            const a = bpToAngle(site.topCut, len);
            if (a > revealEndAngle) continue;
            const isUnique = (site.totalCutsForEnzyme ?? 1) === 1;
            const isSelected = p.selectedCutSiteKey === getCutSiteKey(site);

            const p0 = polarToCartesian(cx, cy, baseRadius, a);
            const p1 = polarToCartesian(
              cx,
              cy,
              isLabeled ? enzymeTickR : baseRadius + 5,
              a
            );
            if (!opts.isExport) {
              nextEnzymeTickTargets.push({ x1: p0.x, y1: p0.y, x2: p1.x, y2: p1.y, site });
            }

            ctx.beginPath();
            ctx.moveTo(p0.x, p0.y);
            ctx.lineTo(p1.x, p1.y);
            ctx.strokeStyle = isBlocked
              ? t.enzymeBlocked
              : isSelected
                ? t.selectionStroke
                : pub
                  ? "rgba(51, 65, 85, 0.55)"
                  : isUnique
                    ? withAlpha(t.enzymeUnique, 0.55)
                    : withAlpha(t.enzymeMulti, 0.35);
            ctx.lineWidth = isSelected ? 1.8 : isUnique ? 1.15 : 0.8;
            if (isBlocked) ctx.setLineDash([2, 2]);
            ctx.stroke();
            if (isBlocked) ctx.setLineDash([]);
          }
          ctx.restore();
        }
        if (!opts.isExport) {
          enzymeTickTargetsRef.current = nextEnzymeTickTargets;
        }

        // Draw positioned radial labels with crisp ellipsis truncation & staggered entrance fade
        if (positioned.length > 0 && opts.labelAlpha > 0.01) {
          ctx.save();
          ctx.globalAlpha = opts.labelAlpha;
          ctx.textBaseline = "middle";
          const edgePad = opts.isExport ? 20 : 8;

          for (const lbl of positioned) {
            const isFeat = lbl.data?.kind === "feature";
            const isHovered =
              !opts.isExport &&
              ((hover?.kind === "feature" &&
                lbl.data?.kind === "feature" &&
                hover.feature.id === lbl.data.feature.id) ||
                (hover?.kind === "enzyme" &&
                  lbl.data?.kind === "enzyme" &&
                  getCutSiteKey(hover.site) === getCutSiteKey(lbl.data.site)));

            // Keep label column outside outer arcs while staying safely inside narrow viewports
            const minLabelRoom = edgePad + 40;
            const rightCap = Math.max(cx + outerCursorR * 0.5, width - minLabelRoom);
            const minRightX = Math.min(cx + outerCursorR + 6, rightCap);
            const leftCap = Math.min(cx - outerCursorR * 0.5, minLabelRoom);
            const maxLeftX = Math.max(cx - outerCursorR - 6, leftCap);
            const clampedLabelX =
              lbl.side === "right"
                ? Math.max(minRightX, Math.min(lbl.labelPoint.x, rightCap))
                : Math.min(maxLeftX, Math.max(lbl.labelPoint.x, leftCap));
            const clampedKneeX =
              lbl.side === "right"
                ? Math.min(lbl.knee.x, clampedLabelX - 4)
                : Math.max(lbl.knee.x, clampedLabelX + 4);

            // Elbow leader line: anchor -> knee -> labelPoint
            ctx.beginPath();
            ctx.moveTo(lbl.anchor.x, lbl.anchor.y);
            ctx.lineTo(clampedKneeX, lbl.knee.y);
            ctx.lineTo(clampedLabelX, lbl.labelPoint.y);
            ctx.strokeStyle = isHovered
              ? lbl.color
              : lbl.warning
                ? withAlpha(t.enzymeBlocked, 0.58)
                : isFeat
                  ? withAlpha(lbl.color, 0.55)
                  : t.leaderLine;
            ctx.lineWidth = isHovered ? 1.5 : 0.9;
            ctx.stroke();

            if (isFeat) {
              ctx.beginPath();
              ctx.arc(clampedLabelX, lbl.labelPoint.y, 2.5, 0, TWO_PI);
              ctx.fillStyle = lbl.color;
              ctx.fill();
            }

            // Publication Mode visual hierarchy: bold #0F172A major feature names, clean #334155 monospace enzymes
            const fontWeight = pub
              ? isFeat
                ? 700
                : 500
              : lbl.bold
                ? 600
                : 400;
            const fontSize = isFeat ? (pub ? 11.5 : 11) : 10.5;
            ctx.font = `${fontWeight} ${fontSize}px ${isFeat ? t.fontSans : t.fontMono}`;
            ctx.textAlign = lbl.align;

            const textX = clampedLabelX + (lbl.side === "right" ? 5 : -5);
            const availW = Math.max(
              14,
              lbl.side === "right" ? width - edgePad - textX : textX - edgePad
            );

            // Reserve subtext space if it fits cleanly alongside label
            let subtextRendered = false;
            let subW = 0;
            if (lbl.subtext && baseRadius > 100) {
              ctx.font = `400 10px ${t.fontMono}`;
              subW = ctx.measureText(lbl.subtext).width;
              ctx.font = `${fontWeight} ${fontSize}px ${isFeat ? t.fontSans : t.fontMono}`;
            }

            const fullW = ctx.measureText(lbl.text).width;
            const canShowSub =
              Boolean(lbl.subtext) && subW > 0 && fullW + 5 + subW <= availW;
            const textBudget = canShowSub ? availW - subW - 5 : availW;
            const displayText = truncateTextWithEllipsis(ctx, lbl.text, textBudget);
            const renderedW = ctx.measureText(displayText).width;
            const totalHitW = canShowSub ? renderedW + 5 + subW : renderedW;

            if (isHovered) {
              const pillX = lbl.side === "right" ? textX - 4 : textX - totalHitW - 4;
              traceRoundedRect(ctx, pillX, lbl.y - 8, totalHitW + 8, 16, 4);
              ctx.fillStyle = withAlpha(lbl.color, t.mode === "dark" ? 0.18 : 0.12);
              ctx.fill();
            }

            ctx.fillStyle = pub
              ? isFeat
                ? "#0F172A"
                : lbl.warning
                  ? t.enzymeBlocked
                  : "#334155"
              : isFeat
                ? isHovered
                  ? t.textPrimary
                  : t.textSecondary
                : lbl.color;
            ctx.fillText(displayText, textX, lbl.y);

            if (canShowSub && lbl.subtext) {
              subtextRendered = true;
              ctx.font = `400 10px ${t.fontMono}`;
              ctx.fillStyle = t.textMuted;
              const subX =
                lbl.side === "right" ? textX + renderedW + 5 : textX - renderedW - 5;
              ctx.fillText(lbl.subtext, subX, lbl.y);
            }

            if (lbl.data) {
              const hitW = subtextRendered ? totalHitW : renderedW;
              const hitX = lbl.side === "right" ? textX - 4 : textX - hitW - 4;
              labelHits.push({
                x: hitX,
                y: lbl.y - 8,
                width: hitW + 8,
                height: 16,
                payload: lbl.data,
              });
            }
          }
          ctx.restore();
        }

        // 9. Central Construct Info Hub (guarded against innerFeatureFloor so it never collides!)
        if (baseRadius >= 56 && innerFeatureFloor >= 38) {
          ctx.save();
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";

          const compactHub = innerFeatureFloor < 78 || gcInnerEdgeR < 58;
          const maxCenterW = Math.max(
            84,
            Math.min(innerFeatureFloor * 1.72, gcInnerEdgeR * 1.94)
          );
          let titleSize = Math.max(11.5, Math.min(18, baseRadius * 0.11));
          ctx.font = `${pub ? 700 : 600} ${titleSize}px ${t.fontSans}`;
          if (ctx.measureText(p.construct.name).width > maxCenterW && titleSize > 11) {
            const fitted = Math.max(
              10.5,
              titleSize * (maxCenterW / Math.max(1, ctx.measureText(p.construct.name).width))
            );
            titleSize = Math.min(titleSize, fitted);
            ctx.font = `${pub ? 700 : 600} ${titleSize}px ${t.fontSans}`;
          }
          ctx.fillStyle = t.textPrimary;
          const titleY = compactHub ? cy - 8 : pub ? cy - 12 : cy - 18;
          ctx.fillText(
            truncateTextWithEllipsis(ctx, p.construct.name, maxCenterW),
            cx,
            titleY
          );

          const subFontSize = Math.max(10.5, titleSize * 0.72);
          ctx.font = `500 ${subFontSize}px ${t.fontMono}`;
          ctx.fillStyle = t.textSecondary;

          const actualSeqLen = p.construct.sequence.length;
          if (pub) {
            // Publication Mode: clean typographic subtitle without UI badge chrome
            const topoTitle =
              p.construct.topology === "circular" ? "Circular" : "Linear";
            ctx.fillText(
              truncateTextWithEllipsis(ctx, `${formatBp(actualSeqLen)} · ${topoTitle}`, maxCenterW),
              cx,
              cy + 7
            );
            if (!compactHub) {
              ctx.font = `400 10.5px ${t.fontMono}`;
              ctx.fillStyle = t.textMuted;
              ctx.fillText(`${p.gcPercent.toFixed(1)}% GC`, cx, cy + 22);
            }
          } else if (compactHub) {
            const compactSub =
              maxCenterW >= 104
                ? `${formatBp(actualSeqLen)} · ${p.gcPercent.toFixed(0)}% GC`
                : formatBp(actualSeqLen);
            ctx.fillText(
              truncateTextWithEllipsis(ctx, compactSub, maxCenterW),
              cx,
              cy + 9
            );
          } else {
            ctx.fillText(
              truncateTextWithEllipsis(
                ctx,
                `${formatBp(actualSeqLen)} · ${p.gcPercent.toFixed(1)}% GC`,
                maxCenterW
              ),
              cx,
              cy + 2
            );

            // Topology pill badge
            const badgeText = p.construct.topology === "circular" ? "CIRCULAR" : "LINEAR";
            ctx.font = `600 10px ${t.fontMono}`;
            const badgeW = ctx.measureText(badgeText).width + 14;
            const badgeY = cy + 16;
            traceRoundedRect(ctx, cx - badgeW / 2, badgeY, badgeW, 17, 8.5);
            ctx.fillStyle = t.bgSubtle;
            ctx.fill();
            ctx.strokeStyle = t.borderStrong;
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = t.textMuted;
            ctx.fillText(badgeText, cx, badgeY + 9);

            // Optional verification status micro-pill (only when ample inner room)
            if (p.verification && innerFeatureFloor > 86) {
              const vText = p.verification.passed
                ? `✓ VERIFIED ${p.verification.coveragePercent.toFixed(0)}%`
                : `▲ ${p.verification.variants.length} VARIANT${p.verification.variants.length === 1 ? "" : "S"}`;
              const vColor = p.verification.passed ? t.verificationOk : t.verificationErr;
              ctx.font = `600 10px ${t.fontMono}`;
              const vw = ctx.measureText(vText).width + 14;
              const vy = badgeY + 21;
              traceRoundedRect(ctx, cx - vw / 2, vy, vw, 17, 8.5);
              ctx.fillStyle = withAlpha(vColor, 0.14);
              ctx.fill();
              ctx.strokeStyle = withAlpha(vColor, 0.45);
              ctx.lineWidth = 1;
              ctx.stroke();
              ctx.fillStyle = vColor;
              ctx.fillText(vText, cx, vy + 9);
            }
          }
          ctx.restore();
        }

        // 10. Live Selection HUD Pill (top-left of canvas when selection is active; hidden in publication/export)
        if (!pub && !opts.isExport && sel) {
          const norm = normalizeCircularRange(
            sel.start,
            sel.end,
            len,
            p.construct.topology === "circular",
            sel.wrapsOrigin
          );
          if (norm.length > 0) {
            const dispStart = norm.start + 1;
            const dispEnd = norm.end === 0 ? len : norm.end;
            const selText = `${dispStart.toLocaleString()}..${dispEnd.toLocaleString()} · ${formatBp(norm.length)}${norm.wrapsOrigin ? " (origin wrap)" : ""}`;
            ctx.save();
            ctx.font = `500 11px ${t.fontMono}`;
            const maxPillW = Math.max(120, width - 28);
            const clippedSelText = truncateTextWithEllipsis(ctx, selText, maxPillW - 26);
            const tw = ctx.measureText(clippedSelText).width;
            traceRoundedRect(ctx, 14, 14, tw + 22, 26, 7);
            ctx.fillStyle = t.surfaceGlass;
            ctx.fill();
            ctx.strokeStyle = withAlpha(t.selectionStroke, 0.55);
            ctx.lineWidth = 1;
            ctx.stroke();
            ctx.fillStyle = t.selectionStroke;
            ctx.beginPath();
            ctx.arc(24, 27, 3.2, 0, TWO_PI);
            ctx.fill();
            ctx.fillStyle = t.textPrimary;
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(clippedSelText, 32, 27);
            ctx.restore();
          }
        }

        // Commit hit-test caches for live viewport
        if (!opts.isExport) {
          featureTargetsRef.current = featureHits;
          primerTargetsRef.current = primerHits;
          crisprTargetsRef.current = crisprHits;
          labelHitBoxesRef.current = labelHits;
          selHandlesRef.current = nextSelHandles;
        }

        // 11. Hover Tooltip (zero React re-renders!)
        if (!opts.isExport && hover && dragRef.current.mode === "none") {
          if (hover.kind === "feature") {
            const f = hover.feature;
            const span = getFeatureCircularSpan(f, len);
            const color = getFeatureColor(f, t);
            const lines = [
              `${f.type} · ${f.strand === 1 ? "5' → 3' (+)" : f.strand === -1 ? "3' ← 5' (−)" : "undirected"}`,
              `${span.start + 1}..${span.end === 0 ? len : span.end} (${formatBp(span.length)})`,
            ];
            if (f.notes) lines.push(f.notes.slice(0, 48));
            if (p.onFeatureDoubleClick) lines.push("Double-click to edit");
            drawCanvasTooltip(ctx, t, width, height, hover.x, hover.y, f.name, lines, color);
          } else if (hover.kind === "enzyme") {
            const s = hover.site;
            const uniqueTag =
              (s.totalCutsForEnzyme ?? 1) === 1
                ? "Unique cutter"
                : `${s.totalCutsForEnzyme} sites`;
            const lines = [
              `${s.recognitionSeq} · cut ${s.topCut + 1}/${s.bottomCut + 1}`,
              `${uniqueTag} · ${s.overhang.type.replace("_", "' ")}${s.overhang.sequence ? ` (${s.overhang.sequence})` : ""}`,
            ];
            if (s.methylationBlocked) {
              lines.push(
                `⚠ Blocked by ${s.methylationWarnings.join(", ").toUpperCase()} methylation`
              );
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
              `${pr.strand === 1 ? "Forward (+)" : "Reverse (−)"} · ${pr.sequence.length} nt`,
              `${pr.start + 1}..${pr.end}${pr.tm ? ` · Tm ${pr.tm.toFixed(1)}°C` : ""}`,
            ];
            if (pr.tailLength) lines.push(`5' flap tail: ${pr.tailLength} nt`);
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
          } else if (hover.kind === "crispr") {
            const g = hover.guide;
            const lines = [
              `${g.casEnzyme} · PAM ${g.pam} · cut ${g.cutPosition + 1}`,
              `On-target ${g.onTargetScore.toFixed(0)} · Spec ${g.specificityScore.toFixed(0)} · GC ${g.gcPercent.toFixed(0)}%`,
            ];
            drawCanvasTooltip(
              ctx,
              t,
              width,
              height,
              hover.x,
              hover.y,
              g.spacer,
              lines,
              t.crisprHigh
            );
          }
        }

        return needsAnotherFrame;
      },
      []
    );

    const drawFrame = useCallback(
      (nowTs?: number) => {
        rafIdRef.current = null;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const { width, height } = sizeRef.current;
        if (width <= 0 || height <= 0) return;

        const ctx = setupRetinaCanvas(canvas, width, height);
        if (!ctx) return;

        const frameNow = typeof nowTs === "number" ? nowTs : performance.now();
        const dt = computeFrameDtSec(frameNow, lastFrameTsRef.current);
        lastFrameTsRef.current = frameNow;

        const cam = cameraRef.current;
        const dz = cam.targetZoom - cam.zoom;
        const dx = cam.targetPanX - cam.panX;
        const dy = cam.targetPanY - cam.panY;
        let needsAnotherFrame = false;

        if (Math.abs(dz) > 0.0008 || Math.abs(dx) > 0.15 || Math.abs(dy) > 0.15) {
          cam.zoom = damp(cam.zoom, cam.targetZoom, 14, dt);
          cam.panX = damp(cam.panX, cam.targetPanX, 14, dt);
          cam.panY = damp(cam.panY, cam.targetPanY, 14, dt);
          if (
            Math.abs(cam.targetZoom - cam.zoom) > 0.0008 ||
            Math.abs(cam.targetPanX - cam.panX) > 0.15 ||
            Math.abs(cam.targetPanY - cam.panY) > 0.15
          ) {
            needsAnotherFrame = true;
          } else {
            cam.zoom = cam.targetZoom;
            cam.panX = cam.targetPanX;
            cam.panY = cam.targetPanY;
          }
        } else {
          cam.zoom = cam.targetZoom;
          cam.panX = cam.targetPanX;
          cam.panY = cam.targetPanY;
        }

        // 280ms easeOutQuart construct-switch entrance arc reveal (skipped in Publication Mode / reduced motion)
        let arcReveal = 1;
        let scaleSettle = 1;
        let labelAlpha = 1;
        if (entranceStartRef.current !== null) {
          if (propsRef.current.publicationMode || prefersReducedMotion()) {
            entranceStartRef.current = null;
          } else {
            if (entranceStartRef.current < 0) {
              entranceStartRef.current = frameNow;
            }
            const elapsed = Math.max(0, frameNow - entranceStartRef.current);
            const rawT = Math.min(1, elapsed / 280);
            const eased = easeOutQuart(rawT);
            arcReveal = Math.max(0.02, eased);
            scaleSettle = 0.96 + 0.04 * eased;
            labelAlpha = Math.max(0, Math.min(1, (elapsed - 60) / 220));
            if (rawT < 1 || labelAlpha < 1) {
              needsAnotherFrame = true;
            } else {
              entranceStartRef.current = null;
              arcReveal = 1;
              scaleSettle = 1;
              labelAlpha = 1;
            }
          }
        }

        const sceneNeedsMore = renderScene(ctx, width, height, {
          zoom: cam.zoom,
          panX: cam.panX,
          panY: cam.panY,
          dt,
          frameNow,
          arcReveal,
          scaleSettle,
          labelAlpha,
          isExport: false,
        });

        if (needsAnotherFrame || sceneNeedsMore) {
          rafIdRef.current = requestAnimationFrame(drawFrame);
        } else {
          lastFrameTsRef.current = 0;
        }
      },
      [renderScene]
    );

    const scheduleRender = useCallback(() => {
      if (rafIdRef.current === null) {
        rafIdRef.current = requestAnimationFrame(drawFrame);
      }
    }, [drawFrame]);

    // Multi-monitor Retina <-> 1x sharpness listener & offline font readiness
    useDevicePixelRatio(scheduleRender);
    useCanvasFontReady(scheduleRender);

    // Reset camera + clear hover/drag + play 280ms entrance reveal on construct switch
    useEffect(() => {
      if (prevConstructIdRef.current !== construct.id) {
        prevConstructIdRef.current = construct.id;
        cameraRef.current = {
          zoom: 1,
          panX: 0,
          panY: 0,
          targetZoom: 1,
          targetPanX: 0,
          targetPanY: 0,
        };
        hoverRef.current = null;
        lastClickTargetRef.current = null;
        dragRef.current.mode = "none";
        dragRef.current.moved = false;
        hoverSpringsRef.current.clear();
        if (!propsRef.current.publicationMode && !prefersReducedMotion()) {
          entranceStartRef.current = -1;
        } else {
          entranceStartRef.current = null;
        }
        scheduleRender();
      }
    }, [construct.id, scheduleRender]);

    // Trigger 650ms luminous live-sync ripple pulse when CLI/MCP updates construct
    useEffect(() => {
      if (syncPulseAt && syncPulseAt !== lastSyncPulsePropRef.current) {
        lastSyncPulsePropRef.current = syncPulseAt;
        if (!prefersReducedMotion()) {
          pulseStartRef.current = -1;
          scheduleRender();
        }
      }
    }, [syncPulseAt, scheduleRender]);

    // Trigger redraw when reactive props change
    useEffect(() => {
      scheduleRender();
    }, [
      construct,
      cutSites,
      verification,
      crisprGuides,
      selection,
      selectedFeatureId,
      selectedCutSiteKey,
      themeMode,
      activeFontPreset,
      colorBlindSafe,
      showEnzymes,
      uniqueCuttersOnly,
      showPrimers,
      showCrispr,
      showGcRing,
      showVerificationRing,
      showLabels,
      publicationMode,
      scheduleRender,
    ]);

    // ResizeObserver for crisp responsive Retina canvas
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const updateSize = () => {
        const rect = container.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          sizeRef.current = { width: rect.width, height: rect.height };
          scheduleRender();
        }
      };

      updateSize();
      const observer = new ResizeObserver(updateSize);
      observer.observe(container);
      return () => {
        observer.disconnect();
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
        if (selectionEmitRafRef.current !== null) {
          cancelAnimationFrame(selectionEmitRafRef.current);
          selectionEmitRafRef.current = null;
        }
      };
    }, [scheduleRender]);

    const zoomBy = useCallback(
      (factor: number) => {
        const cam = cameraRef.current;
        cam.targetZoom = Math.max(0.55, Math.min(6, cam.targetZoom * factor));
        const clamped = clampPan(cam.targetPanX, cam.targetPanY);
        cam.targetPanX = clamped.x;
        cam.targetPanY = clamped.y;
        scheduleRender();
      },
      [clampPan, scheduleRender]
    );

    const resetView = useCallback(() => {
      const cam = cameraRef.current;
      cam.targetZoom = 1;
      cam.targetPanX = 0;
      cam.targetPanY = 0;
      scheduleRender();
    }, [scheduleRender]);

    const exportPng = useCallback((): string | null => {
      const liveCanvas = canvasRef.current;
      if (!liveCanvas) return null;

      if (propsRef.current.publicationMode && typeof document !== "undefined") {
        // Render crisp centered 1800×1800 publication figure (900×900 CSS @ 2× DPR)
        const offscreen = document.createElement("canvas");
        const cssDim = 900;
        const ctx = setupRetinaCanvas(offscreen, cssDim, cssDim, { dpr: 2, alpha: false });
        if (ctx) {
          renderScene(ctx, cssDim, cssDim, {
            zoom: 1,
            panX: 0,
            panY: 0,
            dt: 1 / 60,
            frameNow: performance.now(),
            arcReveal: 1,
            scaleSettle: 1,
            labelAlpha: 1,
            isExport: true,
            overridePub: true,
            overrideTheme: getCanvasTheme("light", {
              colorBlindSafe: propsRef.current.colorBlindSafe,
              fontPreset: propsRef.current.theme.fontPreset,
            }),
          });
          return offscreen.toDataURL("image/png");
        }
      }

      return liveCanvas.toDataURL("image/png");
    }, [renderScene]);

    useImperativeHandle(
      ref,
      () => ({
        zoomIn: () => zoomBy(1.25),
        zoomOut: () => zoomBy(0.8),
        resetView,
        exportPng,
      }),
      [zoomBy, resetView, exportPng]
    );

    // Hit-testing helper in CSS pixel space
    const hitTestPoint = useCallback((x: number, y: number): CircularCanvasHit | null => {
      const { cx, cy, baseRadius } = geomCacheRef.current;
      const len = propsRef.current.seqLength;

      // 1. Labels first (topmost layer)
      for (let i = labelHitBoxesRef.current.length - 1; i >= 0; i--) {
        const box = labelHitBoxesRef.current[i];
        if (x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height) {
          if (box.payload.kind === "feature") {
            return { kind: "feature", feature: box.payload.feature, x, y };
          }
          return { kind: "enzyme", site: box.payload.site, x, y };
        }
      }

      // 2. CRISPR pins
      for (const pin of crisprTargetsRef.current) {
        if (Math.hypot(x - pin.x, y - pin.y) <= pin.radius) {
          return { kind: "crispr", guide: pin.data, x, y };
        }
      }

      // 2b. Cut site ticks (including unlabeled/culled short backbone ticks!)
      let bestTickDistSq = 25; // 5px hit radius
      let bestTickSite: CutSite | null = null;
      for (const tick of enzymeTickTargetsRef.current) {
        const vx = tick.x2 - tick.x1;
        const vy = tick.y2 - tick.y1;
        const lenSq = vx * vx + vy * vy;
        const tProj =
          lenSq > 0
            ? Math.max(0, Math.min(1, ((x - tick.x1) * vx + (y - tick.y1) * vy) / lenSq))
            : 0;
        const px = tick.x1 + tProj * vx;
        const py = tick.y1 + tProj * vy;
        const dSq = (x - px) * (x - px) + (y - py) * (y - py);
        if (dSq <= bestTickDistSq) {
          bestTickDistSq = dSq;
          bestTickSite = tick.site;
        }
      }
      if (bestTickSite) {
        return { kind: "enzyme", site: bestTickSite, x, y };
      }

      // 3. Primers (with angular minSweepRad padding)
      const primerHit = hitTestCircularArcs(x, y, cx, cy, len, primerTargetsRef.current, 4);
      if (primerHit) {
        return { kind: "primer", primer: primerHit.data, x, y };
      }

      // 4. Feature arcs (with angular minSweepRad padding)
      const featHit = hitTestCircularArcs(x, y, cx, cy, len, featureTargetsRef.current, 3);
      if (featHit) {
        return { kind: "feature", feature: featHit.data, x, y };
      }

      // 5. Backbone ring proximity (for drag-selection cursor)
      const dist = Math.hypot(x - cx, y - cy);
      if (Math.abs(dist - baseRadius) <= Math.max(24, baseRadius * 0.22)) {
        const bp = angleToBp(Math.atan2(y - cy, x - cx), len);
        return { kind: "ring", bp, x, y };
      }

      return null;
    }, []);

    // Pointer & wheel interactions (MacBook trackpad pinch-zoom vs 2-finger pan)
    useEffect(() => {
      const canvas = canvasRef.current;
      if (!canvas) return;

      const onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const cam = cameraRef.current;

        const w = wheelClassifierRef.current.classify(e);
        if (w.isPinchZoom || w.mode === "discrete") {
          const factor = Math.exp(-w.dy * (w.isPinchZoom ? 0.0085 : 0.0022));
          const nextZoom = Math.max(0.55, Math.min(6, cam.targetZoom * factor));
          const ratio = nextZoom / cam.targetZoom;
          const cx = sizeRef.current.width / 2 + cam.targetPanX;
          const cy = sizeRef.current.height / 2 + cam.targetPanY;
          const clamped = clampPan(
            cam.targetPanX + (mx - cx) * (1 - ratio),
            cam.targetPanY + (my - cy) * (1 - ratio)
          );
          cam.targetPanX = clamped.x;
          cam.targetPanY = clamped.y;
          cam.targetZoom = nextZoom;
        } else {
          // Direct zero-lag two-finger trackpad pan (M1 + M2)
          const clamped = clampPan(cam.panX - w.dx, cam.panY - w.dy);
          cam.panX = clamped.x;
          cam.panY = clamped.y;
          cam.targetPanX = clamped.x;
          cam.targetPanY = clamped.y;
        }
        scheduleRender();
      };

      canvas.addEventListener("wheel", onWheel, { passive: false });
      return () => canvas.removeEventListener("wheel", onWheel);
    }, [clampPan, scheduleRender]);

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

    const handlePointerDown = useCallback(
      (e: React.PointerEvent<HTMLCanvasElement>) => {
        if (e.button === 2) return; // Let contextmenu handle right-click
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

        canvas.setPointerCapture(e.pointerId);

        const { cx, cy, baseRadius } = geomCacheRef.current;
        const dist = Math.hypot(x - cx, y - cy);
        const angle = Math.atan2(y - cy, x - cx);
        const bp = angleToBp(angle, propsRef.current.seqLength);

        // 1. Check draggable selection endpoint handles first
        const handles = selHandlesRef.current;
        if (!propsRef.current.publicationMode && handles) {
          const hitStart = Math.hypot(x - handles.startPt.x, y - handles.startPt.y) <= 10;
          const hitEnd = Math.hypot(x - handles.endPt.x, y - handles.endPt.y) <= 10;
          if (hitStart || hitEnd) {
            dragRef.current = {
              mode: hitStart ? "resize-start" : "resize-end",
              startX: x,
              startY: y,
              startPanX: cameraRef.current.targetPanX,
              startPanY: cameraRef.current.targetPanY,
              anchorBp: hitStart ? handles.norm.start : handles.norm.end,
              fixedBp: hitStart ? handles.norm.end : handles.norm.start,
              lastAngle: angle,
              cumulativeDeltaAngle: 0,
              moved: false,
            };
            return;
          }
        }

        const isPanModifier = e.button === 1 || e.shiftKey || e.altKey;
        const nearRing = dist >= baseRadius * 0.52 && dist <= baseRadius * 1.48;

        if (isPanModifier || !nearRing) {
          dragRef.current = {
            mode: "pan",
            startX: x,
            startY: y,
            startPanX: cameraRef.current.targetPanX,
            startPanY: cameraRef.current.targetPanY,
            anchorBp: bp,
            fixedBp: bp,
            lastAngle: angle,
            cumulativeDeltaAngle: 0,
            moved: false,
          };
        } else {
          dragRef.current = {
            mode: "select",
            startX: x,
            startY: y,
            startPanX: cameraRef.current.targetPanX,
            startPanY: cameraRef.current.targetPanY,
            anchorBp: bp,
            fixedBp: bp,
            lastAngle: angle,
            cumulativeDeltaAngle: 0,
            moved: false,
          };
        }
      },
      []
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

        const drag = dragRef.current;

        if (drag.mode === "pan") {
          const dx = x - drag.startX;
          const dy = y - drag.startY;
          if (Math.hypot(dx, dy) > 3) drag.moved = true;
          const clamped = clampPan(drag.startPanX + dx, drag.startPanY + dy);
          // 1:1 direct pointer tracking during captured drag (no trailing lag — M1)
          cameraRef.current.panX = clamped.x;
          cameraRef.current.panY = clamped.y;
          cameraRef.current.targetPanX = clamped.x;
          cameraRef.current.targetPanY = clamped.y;
          canvas.style.cursor = "grabbing";
          scheduleRender();
          return;
        }

        if (drag.mode === "resize-start" || drag.mode === "resize-end") {
          const { cx, cy } = geomCacheRef.current;
          if (Math.hypot(x - drag.startX, y - drag.startY) > 2) drag.moved = true;
          if (drag.moved) {
            const len = propsRef.current.seqLength;
            const curBp = angleToBp(Math.atan2(y - cy, x - cx), len);
            const isCirc = propsRef.current.construct.topology === "circular";
            const rawStart = drag.mode === "resize-start" ? curBp : drag.fixedBp;
            const rawEnd = drag.mode === "resize-end" ? curBp : drag.fixedBp;
            if (rawStart !== rawEnd) {
              const norm = normalizeCircularRange(rawStart, rawEnd, len, isCirc);
              const nextSel: SequenceSelection = {
                start: norm.start,
                end: norm.end,
                wrapsOrigin: norm.wrapsOrigin,
              };
              activeSelectionRef.current = nextSel;
              emitThrottledSelection(nextSel, false);
              canvas.style.cursor = "grabbing";
              scheduleRender();
            }
          }
          return;
        }

        if (drag.mode === "select") {
          const { cx, cy } = geomCacheRef.current;
          const distFromStart = Math.hypot(x - drag.startX, y - drag.startY);
          if (distFromStart > 4) drag.moved = true;

          if (drag.moved) {
            const angle = Math.atan2(y - cy, x - cx);
            let step = angle - drag.lastAngle;
            if (step > Math.PI) step -= TWO_PI;
            if (step < -Math.PI) step += TWO_PI;
            drag.cumulativeDeltaAngle = Math.max(
              -TWO_PI,
              Math.min(TWO_PI, drag.cumulativeDeltaAngle + step)
            );
            drag.lastAngle = angle;

            const nextSel = circularDragToSelection(
              drag.anchorBp,
              drag.cumulativeDeltaAngle,
              propsRef.current.seqLength
            );
            activeSelectionRef.current = nextSel;
            emitThrottledSelection(nextSel, false);
            canvas.style.cursor = "crosshair";
            scheduleRender();
          }
          return;
        }

        // Idle hover: check selection handles for cursor cue first
        const handles = selHandlesRef.current;
        if (
          !propsRef.current.publicationMode &&
          handles &&
          (Math.hypot(x - handles.startPt.x, y - handles.startPt.y) <= 10 ||
            Math.hypot(x - handles.endPt.x, y - handles.endPt.y) <= 10)
        ) {
          canvas.style.cursor = "ew-resize";
          if (hoverRef.current && hoverRef.current.kind !== "ring") {
            hoverRef.current = null;
            scheduleRender();
          }
          return;
        }

        const prevSig = getHoverSignature(hoverRef.current);
        const hit = hitTestPoint(x, y);
        const nextSig = getHoverSignature(hit);
        hoverRef.current = hit;

        const hoveredFeat = hit?.kind === "feature" ? hit.feature : null;
        const nextFeatId = hoveredFeat?.id ?? null;
        if (nextFeatId !== lastNotifiedFeatureIdRef.current) {
          lastNotifiedFeatureIdRef.current = nextFeatId;
          propsRef.current.onFeatureHover?.(hoveredFeat);
        }

        if (hit && hit.kind !== "ring") {
          canvas.style.cursor = "pointer";
        } else if (hit?.kind === "ring") {
          canvas.style.cursor = "crosshair";
        } else {
          canvas.style.cursor = "grab";
        }

        // Bail out of redraws when hovering empty space / ring (zero idle GPU wakeups!)
        if (prevSig !== null || nextSig !== null) {
          scheduleRender();
        }
      },
      [clampPan, emitThrottledSelection, hitTestPoint, scheduleRender]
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

        if (
          drag.moved &&
          (drag.mode === "select" ||
            drag.mode === "resize-start" ||
            drag.mode === "resize-end")
        ) {
          lastClickTargetRef.current = null;
          // Commit final selection immediately on pointerup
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
            const hit = hitTestPoint(x, y);
            if (hit?.kind === "feature") {
              lastClickTargetRef.current = {
                kind: "feature",
                data: hit.feature,
                clientX: e.clientX,
                clientY: e.clientY,
                time: nowTs,
              };
              propsRef.current.onFeatureClick?.(hit.feature);
              const span = getFeatureCircularSpan(hit.feature, propsRef.current.seqLength);
              if (span.length > 0) {
                const featSel: SequenceSelection = {
                  start: span.start,
                  end: span.end,
                  wrapsOrigin: span.wrapsOrigin,
                };
                activeSelectionRef.current = featSel;
                emitThrottledSelection(featSel, true);
              }
            } else if (hit?.kind === "enzyme") {
              lastClickTargetRef.current = {
                kind: "enzyme",
                data: hit.site,
                clientX: e.clientX,
                clientY: e.clientY,
                time: nowTs,
              };
              propsRef.current.onCutSiteClick?.(hit.site);
            } else if (hit?.kind === "primer") {
              lastClickTargetRef.current = {
                kind: "primer",
                data: hit.primer,
                clientX: e.clientX,
                clientY: e.clientY,
                time: nowTs,
              };
              propsRef.current.onPrimerClick?.(hit.primer);
            } else if (hit?.kind === "crispr") {
              lastClickTargetRef.current = null;
              propsRef.current.onCrisprClick?.(hit.guide);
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
      [emitThrottledSelection, hitTestPoint, scheduleRender]
    );

    // Shared drag cancellation recovery across pointercancel, lostpointercapture, and blur (H4)
    const cancelActiveDrag = useCallback(
      (e?: React.PointerEvent<HTMLCanvasElement> | FocusEvent) => {
        const drag = dragRef.current;
        if (drag.mode === "none") return;
        const prevMode = drag.mode;
        const wasSelectionDrag =
          drag.moved &&
          (prevMode === "select" ||
            prevMode === "resize-start" ||
            prevMode === "resize-end");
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
          if (
            committedSel &&
            (prevMode === "select" ||
              prevMode === "resize-start" ||
              prevMode === "resize-end")
          ) {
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
          const prevZoom = cam.zoom;
          const nextZoom = Math.max(0.55, Math.min(6, prevZoom * delta.scaleFactor));
          const ratio = nextZoom / prevZoom;
          const cx = sizeRef.current.width / 2 + cam.panX;
          const cy = sizeRef.current.height / 2 + cam.panY;
          const prevMidX = delta.midX - delta.dx;
          const prevMidY = delta.midY - delta.dy;
          const clamped = clampPan(
            cam.panX + (prevMidX - cx) * (1 - ratio) + delta.dx,
            cam.panY + (prevMidY - cy) * (1 - ratio) + delta.dy
          );
          cam.zoom = nextZoom;
          cam.targetZoom = nextZoom;
          cam.panX = clamped.x;
          cam.panY = clamped.y;
          cam.targetPanX = clamped.x;
          cam.targetPanY = clamped.y;
          scheduleRender();
        },
        onLongPress: (evt) => {
          const canvas = canvasRef.current;
          const cb = propsRef.current.onContextMenuCanvas;
          if (!canvas || !cb) return;
          const hit = hitTestPoint(evt.x, evt.y);
          const synthetic = createSyntheticContextMenuEvent(canvas, evt.clientX, evt.clientY);
          cb(synthetic, hit);
        },
      });
      touchControllerRef.current = controller;
      return () => {
        controller.dispose();
        if (touchControllerRef.current === controller) {
          touchControllerRef.current = null;
        }
      };
    }, [clampPan, hitTestPoint, scheduleRender]);

    useEffect(() => {
      const onBlur = () => {
        touchControllerRef.current?.reset();
        cancelActiveDrag();
      };
      window.addEventListener("blur", onBlur);
      return () => window.removeEventListener("blur", onBlur);
    }, [cancelActiveDrag]);

    const handlePointerLeave = useCallback(() => {
      if (dragRef.current.mode === "none") {
        const hadTooltip = getHoverSignature(hoverRef.current) !== null;
        hoverRef.current = null;
        if (lastNotifiedFeatureIdRef.current !== null) {
          lastNotifiedFeatureIdRef.current = null;
          propsRef.current.onFeatureHover?.(null);
        }
        if (hadTooltip) {
          scheduleRender();
        }
      }
    }, [scheduleRender]);

    const handleContextMenu = useCallback(
      (e: React.MouseEvent<HTMLCanvasElement>) => {
        if (!propsRef.current.onContextMenuCanvas) return;
        e.preventDefault();
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const hit = hitTestPoint(e.clientX - rect.left, e.clientY - rect.top);
        propsRef.current.onContextMenuCanvas(e, hit);
      },
      [hitTestPoint]
    );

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
          if (recentTarget.kind === "feature") {
            propsRef.current.onFeatureDoubleClick?.(recentTarget.data);
            return;
          }
          if (recentTarget.kind === "enzyme") {
            propsRef.current.onCutSiteDoubleClick?.(recentTarget.data);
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
        const hit = hitTestPoint(x, y);
        if (hit?.kind === "feature") {
          propsRef.current.onFeatureDoubleClick?.(hit.feature);
          return;
        }
        if (hit?.kind === "enzyme") {
          propsRef.current.onCutSiteDoubleClick?.(hit.site);
          return;
        }
        if (hit?.kind === "primer") {
          propsRef.current.onPrimerDoubleClick?.(hit.primer);
          return;
        }
        resetView();
      },
      [hitTestPoint, resetView]
    );

    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLCanvasElement>) => {
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          zoomBy(1.25);
        } else if (e.key === "-" || e.key === "_") {
          e.preventDefault();
          zoomBy(0.8);
        } else if (e.key === "0") {
          e.preventDefault();
          resetView();
        }
      },
      [resetView, zoomBy]
    );

    const btnClass =
      themeMode === "light"
        ? "cg-press-sm h-7 w-7 rounded-md border border-slate-200 bg-white/90 text-slate-700 shadow-xs hover:bg-slate-100"
        : "cg-press-sm h-7 w-7 rounded-md border border-slate-700/70 bg-slate-900/85 text-slate-200 shadow-xs hover:bg-slate-800";

    return (
      <div
        ref={containerRef}
        className={`relative h-full w-full overflow-hidden select-none ${className}`}
        style={{ backgroundColor: theme.bg }}
      >
        <canvas
          ref={canvasRef}
          role="img"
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
          aria-label={`Circular plasmid map of ${construct.name}, ${construct.sequence.length.toLocaleString()} bp, ${construct.features.length} features. Press plus, minus, or zero to zoom.`}
        />

        {/* Optional Floating Zoom/Reset Controls (off by default when embedded in SplitWorkbench) */}
        {showZoomControls && !publicationMode && (
          <div className="pointer-events-auto absolute right-3 bottom-3 flex items-center gap-1">
            <button
              type="button"
              onClick={() => zoomBy(1.25)}
              className={btnClass}
              title="Zoom in (+)"
              aria-label="Zoom in"
            >
              +
            </button>
            <button
              type="button"
              onClick={() => zoomBy(0.8)}
              className={btnClass}
              title="Zoom out (-)"
              aria-label="Zoom out"
            >
              −
            </button>
            <button
              type="button"
              onClick={resetView}
              className={`${btnClass} w-auto px-2 font-mono text-[11px]`}
              title="Reset view (0 or double-click)"
              aria-label="Reset view"
            >
              1:1
            </button>
          </div>
        )}
      </div>
    );
  }
);
