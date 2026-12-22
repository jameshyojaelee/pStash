/**
 * ChromatogramCanvas — 120fps Retina HTML5 Canvas 2D Sanger electropherogram renderer.
 *
 * Features:
 * - 4-dye fluorescence traces (Standard & Okabe-Ito Color-Blind Safe) aligned to PLOC2 peakLocations.
 * - True 98th-percentile peak auto-scaling (immune to primer-dimer dye blobs) + (min, max) envelope
 *   decimation when zoomed out (`samplesPerPx > 1.5`) for zero aliasing.
 * - Overlaid Phred quality histogram bars with Q20/Q30 threshold guides and crisp pill badges drawn
 *   cleanly on top of traces.
 * - Mott quality-trimmed region shading (`[0, trimStart)` & `[trimEnd, len)`).
 * - Reference sequence comparison row with clipped 36px READ/REF gutter, indel-accurate `refCursor`,
 *   reverse-strand (`strand === -1`) mapping, and trimmed-region mismatch filtering.
 * - Smooth damped horizontal zoom/pan & vertical gain (`targetGain`), 500ms mismatch focus pulse,
 *   and interactive clickable/draggable bottom minimap scrubber.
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
import type {
  Ab1TraceData,
  AlignmentResult,
  AlignmentVariant,
  BaseChannel,
} from "@pstash/bio-core";
import {
  type CanvasThemeMode,
  type FontPreset,
  drawCanvasTooltip,
  getCanvasTheme,
  getContrastTextColor,
  setupRetinaCanvas,
  snapHairline,
  traceRoundedRect,
  useCanvasFontPreset,
  useCanvasFontReady,
  useDevicePixelRatio,
  withAlpha,
} from "./theme";
import { complementBase, reverseComplement } from "./geometry";
import {
  computeFrameDtSec,
  damp,
  easeOutQuart,
  normalizeWheelDelta,
  prefersReducedMotion,
} from "./motion";
import {
  TouchGestureController,
  createSyntheticContextMenuEvent,
} from "./touch-gestures";

/** Structural mixed-peak / heterozygous base marker rendered on the chromatogram. */
export interface ChromatogramMixedPeak {
  readPos: number;
  sampleIndex?: number;
  primaryBase: BaseChannel | string;
  secondaryBase: BaseChannel | string;
  iupacCode: string;
  secondaryRatio: number;
}

export interface ChromatogramCanvasProps {
  trace: Ab1TraceData;
  alignment?: AlignmentResult | null;
  variants?: AlignmentVariant[];
  mixedPeaks?: ChromatogramMixedPeak[];
  referenceSequence?: string;
  referenceOffset?: number;
  /** When explicitly set, skips prefix-matching heuristic (e.g. VerificationPanel pre-flipped RC traces). */
  isPreOriented?: boolean;
  /** Optional raw trace trim offset applied when alignment coordinates are relative to trimmed sequence. */
  alignedOffset?: number;
  theme?: CanvasThemeMode;
  fontPreset?: FontPreset;
  colorBlindSafe?: boolean;
  showQualityBars?: boolean;
  showTrimRegions?: boolean;
  showReferenceRow?: boolean;
  /** Render floating top-right Diff/Gain/Zoom overlay pills (defaults to true; VerificationPanel sets false). */
  showOverlayControls?: boolean;
  className?: string;
  onBaseClick?: (baseIndex: number, refPos?: number) => void;
  onVariantSelect?: (variant: AlignmentVariant) => void;
  onContextMenuCanvas?: (
    e: React.MouseEvent<HTMLCanvasElement>,
    baseIndex: number | null
  ) => void;
}

export interface ChromatogramCanvasHandle {
  scrollToBase: (baseIndex: number) => void;
  jumpToNextMismatch: () => AlignmentVariant | null;
  jumpToPrevMismatch: () => AlignmentVariant | null;
  zoomIn: () => void;
  zoomOut: () => void;
  resetView: () => void;
  adjustGain?: (multiplier: number) => void;
}

interface TraceCamera {
  /** Leftmost trace sample index currently in view. */
  sampleStart: number;
  /** Trace sample points per CSS pixel (lower = more zoomed in). */
  samplesPerPx: number;
  targetSampleStart: number;
  targetSamplesPerPx: number;
  /** Vertical fluorescence amplitude multiplier (damped smoothly). */
  gain: number;
  targetGain: number;
}

const CHANNELS: BaseChannel[] = ["A", "C", "G", "T"];
const LEFT_GUTTER_W = 36;

/** Counts matching characters between two DNA strings (up to maxLen). */
function countPrefixMatches(a: string, b: string, maxLen = 24): number {
  const n = Math.min(a.length, b.length, maxLen);
  let score = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] === b[i]) score++;
  }
  return score;
}

export const ChromatogramCanvas = forwardRef<
  ChromatogramCanvasHandle,
  ChromatogramCanvasProps
>(function ChromatogramCanvas(
  {
    trace,
    alignment = null,
    variants: variantsProp,
    mixedPeaks = [],
    referenceSequence,
    referenceOffset = 0,
    isPreOriented,
    alignedOffset,
    theme: themeMode = "dark",
    fontPreset,
    colorBlindSafe = false,
    showQualityBars = true,
    showTrimRegions = true,
    showReferenceRow = true,
    showOverlayControls = true,
    className = "",
    onBaseClick,
    onVariantSelect,
    onContextMenuCanvas,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef({ width: 780, height: 280 });
  const rafIdRef = useRef<number | null>(null);
  const lastFrameTsRef = useRef<number>(0);

  const activeFontPreset = useCanvasFontPreset(fontPreset);
  const theme = useMemo(
    () => getCanvasTheme(themeMode, { colorBlindSafe, fontPreset: activeFontPreset }),
    [themeMode, colorBlindSafe, activeFontPreset]
  );

  const mixedPeakByReadIdx = useMemo(() => {
    const map = new Map<number, ChromatogramMixedPeak>();
    for (const mp of mixedPeaks) {
      map.set(mp.readPos, mp);
    }
    return map;
  }, [mixedPeaks]);

  const resolvedPeaks = useMemo(() => {
    if (trace.peakLocations && trace.peakLocations.length > 0) {
      return trace.peakLocations;
    }
    const n = trace.sequence.length;
    if (n === 0) return [];
    let maxLen = 0;
    for (const ch of CHANNELS) {
      maxLen = Math.max(maxLen, trace.traces[ch]?.length ?? 0);
    }
    const span = Math.max(1, maxLen - 1);
    return Array.from({ length: n }, (_, i) => Math.round(((i + 0.5) / n) * span));
  }, [trace]);

  // Compute trace length, true 2nd/98th percentile intensity bounds (including negative int16 baseline dips!)
  const traceStats = useMemo(() => {
    let maxLen = 0;
    for (const ch of CHANNELS) {
      const arr = trace.traces[ch] ?? [];
      maxLen = Math.max(maxLen, arr.length);
    }
    const totalSamples = Math.max(1, maxLen);

    const peaks = resolvedPeaks;
    const trimS = Math.max(0, Math.min(trace.sequence.length, trace.trimStart));
    const trimE = Math.max(trimS, Math.min(trace.sequence.length, trace.trimEnd));

    const samples: number[] = [];
    let minValFound = 0;
    if (peaks.length > 0 && trimE > trimS) {
      // Sample called peak heights across the trimmed high-quality region
      for (let i = trimS; i < trimE && i < peaks.length; i++) {
        const s = peaks[i];
        let peakMax = -Infinity;
        for (const ch of CHANNELS) {
          const v = trace.traces[ch]?.[s];
          if (v !== undefined) {
            if (v > peakMax) peakMax = v;
            if (v < minValFound) minValFound = v;
          }
        }
        if (peakMax > -Infinity) samples.push(peakMax);
      }
    }

    // Fallback to subsampled trace intensities if peaks are sparse
    if (samples.length < 10) {
      const step = Math.max(1, Math.floor(totalSamples / 400));
      for (let s = 0; s < totalSamples; s += step) {
        let localMax = -Infinity;
        for (const ch of CHANNELS) {
          const v = trace.traces[ch]?.[s];
          if (v !== undefined) {
            if (v > localMax) localMax = v;
            if (v < minValFound) minValFound = v;
          }
        }
        if (localMax > -Infinity) samples.push(localMax);
      }
    } else {
      const step = Math.max(1, Math.floor(totalSamples / 200));
      for (let s = 0; s < totalSamples; s += step) {
        for (const ch of CHANNELS) {
          const v = trace.traces[ch]?.[s];
          if (v !== undefined && v < minValFound) minValFound = v;
        }
      }
    }

    let p98 = 1;
    if (samples.length > 0) {
      samples.sort((a, b) => a - b);
      const idx = Math.min(samples.length - 1, Math.floor(samples.length * 0.98));
      p98 = Math.max(0, samples[idx]);
    }
    const minIntensity = Math.min(0, minValFound);

    return {
      totalSamples,
      minIntensity,
      maxIntensity: Math.max(1, p98 - minIntensity),
    };
  }, [resolvedPeaks, trace]);

  // Build base-index -> reference base, reference coordinate & variant lookup map
  // Properly handles Mott-trimmed bounds, indel-tracking refCursor, and reverse-strand (-1) traces!
  const { mismatchList, variantByReadIdx, refBaseByReadIdx, refPosByReadIdx } = useMemo(() => {
    const list: AlignmentVariant[] = [];
    const varMap = new Map<number, AlignmentVariant>();
    const refMap = new Map<number, string>();
    const refPosMap = new Map<number, number>();

    const seqLen = trace.sequence.length;
    const upperTraceSeq = trace.sequence.toUpperCase();
    const trimStart = Math.max(0, Math.min(seqLen, trace.trimStart));
    const trimEnd = Math.max(trimStart, Math.min(seqLen, trace.trimEnd));
    const hasExplicitVariants = variantsProp !== undefined;

    const sourceVariants = variantsProp ?? alignment?.variants ?? [];
    for (const v of sourceVariants) {
      if (v.readPos >= 0 && v.readPos < seqLen) {
        list.push(v);
        varMap.set(v.readPos, v);
        refPosMap.set(v.readPos, v.refPos);
      }
    }

    const refTotalLen = referenceSequence?.length ?? 0;

    if (alignment && alignment.alignedRef && alignment.alignedRead) {
      const cleanAlnRead = alignment.alignedRead.replace(/-/g, "").toUpperCase();
      const isReverse = alignment.strand === -1;

      let needsRcFlip: boolean;
      let forwardOffset: number;
      let reverseEndAnchor = seqLen;

      if (isPreOriented !== undefined) {
        needsRcFlip = isReverse && !isPreOriented;
        forwardOffset = alignedOffset ?? 0;
        reverseEndAnchor = seqLen - (alignedOffset ?? 0);
      } else {
        // Detect whether alignment is already oriented in raw trace 5'->3' coordinates vs raw bio-core RC orientation.
        const directFullScore = countPrefixMatches(
          cleanAlnRead,
          upperTraceSeq.slice(alignment.readStart, alignment.readStart + 24)
        );
        const directTrimScore = countPrefixMatches(
          cleanAlnRead,
          upperTraceSeq.slice(
            trimStart + alignment.readStart,
            trimStart + alignment.readStart + 24
          )
        );

        let rcFullScore = -1;
        let rcTrimScore = -1;
        if (isReverse) {
          const fullSliceStart = Math.max(0, seqLen - alignment.readStart - 24);
          const fullSliceEnd = Math.max(0, seqLen - alignment.readStart);
          rcFullScore = countPrefixMatches(
            cleanAlnRead,
            reverseComplement(upperTraceSeq.slice(fullSliceStart, fullSliceEnd))
          );

          const trimSliceStart = Math.max(0, trimEnd - alignment.readStart - 24);
          const trimSliceEnd = Math.max(0, trimEnd - alignment.readStart);
          rcTrimScore = countPrefixMatches(
            cleanAlnRead,
            reverseComplement(upperTraceSeq.slice(trimSliceStart, trimSliceEnd))
          );
        }

        const bestDirect = Math.max(directFullScore, directTrimScore);
        const bestRc = Math.max(rcFullScore, rcTrimScore);
        needsRcFlip = isReverse && bestRc > bestDirect;
        forwardOffset = alignedOffset ?? (directTrimScore > directFullScore ? trimStart : 0);
        reverseEndAnchor = rcTrimScore >= rcFullScore ? trimEnd : seqLen;
      }

      // For pre-oriented reverse alignments (already flipped to trace 5'->3'), refCursor walks backwards from refEnd - 1
      const refStep = isReverse && !needsRcFlip ? -1 : 1;
      let readCursor = alignment.readStart;
      let refCursor =
        refStep === -1
          ? alignment.wrapsOrigin && alignment.refEnd === 0 && refTotalLen > 0
            ? refTotalLen - 1
            : Math.max(0, alignment.refEnd - 1)
          : alignment.refStart;

      for (let i = 0; i < alignment.alignedRead.length; i++) {
        const rb = alignment.alignedRead[i].toUpperCase();
        const rf = alignment.alignedRef[i].toUpperCase();
        const currentRefPos =
          refTotalLen > 0 ? ((refCursor % refTotalLen) + refTotalLen) % refTotalLen : refCursor;

        if (rb !== "-") {
          const traceIdx = needsRcFlip
            ? reverseEndAnchor - 1 - readCursor
            : forwardOffset + readCursor;

          if (traceIdx >= 0 && traceIdx < seqLen) {
            const displayRefBase =
              rf === "-" ? "-" : needsRcFlip ? complementBase(rf) : rf;
            refMap.set(traceIdx, displayRefBase);
            refPosMap.set(traceIdx, currentRefPos);

            // Only synthesize diffs within Mott-trimmed region [trimStart, trimEnd) when explicit variants weren't provided
            const withinTrim = traceIdx >= trimStart && traceIdx < trimEnd;
            if (
              !hasExplicitVariants &&
              withinTrim &&
              rf !== rb &&
              rf !== "-" &&
              !varMap.has(traceIdx)
            ) {
              const synthetic: AlignmentVariant = {
                id: `diff-${traceIdx}`,
                refPos: currentRefPos,
                refEnd: currentRefPos + 1,
                readPos: traceIdx,
                refBase: rf,
                readBase: rb,
                type: "substitution",
                impact: "non_coding",
                quality: trace.qualities[traceIdx],
              };
              list.push(synthetic);
              varMap.set(traceIdx, synthetic);
            }
          }
          readCursor++;
        }

        if (rf !== "-") {
          refCursor += refStep;
        }
      }
    } else if (referenceSequence) {
      for (let i = 0; i < seqLen; i++) {
        const refIdx = i + referenceOffset;
        if (refIdx >= 0 && refIdx < referenceSequence.length) {
          const rf = referenceSequence[refIdx].toUpperCase();
          const rb = upperTraceSeq[i];
          refMap.set(i, rf);
          refPosMap.set(i, refIdx);

          const withinTrim = i >= trimStart && i < trimEnd;
          if (!hasExplicitVariants && withinTrim && rf !== rb && !varMap.has(i)) {
            const synthetic: AlignmentVariant = {
              id: `refdiff-${i}`,
              refPos: refIdx,
              refEnd: refIdx + 1,
              readPos: i,
              refBase: rf,
              readBase: rb,
              type: "substitution",
              impact: "non_coding",
              quality: trace.qualities[i],
            };
            list.push(synthetic);
            varMap.set(i, synthetic);
          }
        }
      }
    }

    list.sort((a, b) => a.readPos - b.readPos);
    return {
      mismatchList: list,
      variantByReadIdx: varMap,
      refBaseByReadIdx: refMap,
      refPosByReadIdx: refPosMap,
    };
  }, [
    alignment,
    alignedOffset,
    isPreOriented,
    referenceOffset,
    referenceSequence,
    trace.qualities,
    trace.sequence,
    trace.trimEnd,
    trace.trimStart,
    variantsProp,
  ]);

  const [activeMismatchIdx, setActiveMismatchIdx] = useState(0);

  const cameraRef = useRef<TraceCamera>({
    sampleStart: 0,
    samplesPerPx: 0.75,
    targetSampleStart: 0,
    targetSamplesPerPx: 0.75,
    gain: 1,
    targetGain: 1,
  });

  // 500ms mismatch focus pulse after jumpToNextMismatch / jumpToPrevMismatch
  const focusPulseRef = useRef<{ readPos: number; startTs: number } | null>(null);

  // Initialize view at trimStart when trace changes
  useEffect(() => {
    const startPeak = resolvedPeaks[Math.max(0, trace.trimStart - 2)] ?? 0;
    cameraRef.current = {
      sampleStart: startPeak,
      samplesPerPx: 0.75,
      targetSampleStart: startPeak,
      targetSamplesPerPx: 0.75,
      gain: 1,
      targetGain: 1,
    };
    focusPulseRef.current = null;
    setActiveMismatchIdx(0);
  }, [trace]);

  const hoverRef = useRef<{
    x: number;
    y: number;
    baseIndex: number | null;
    sample: number;
    overScrubber: boolean;
  } | null>(null);
  const touchControllerRef = useRef<TouchGestureController | null>(null);

  const dragRef = useRef<{
    mode: "none" | "pan" | "scrub";
    startX: number;
    startSample: number;
    moved: boolean;
  }>({
    mode: "none",
    startX: 0,
    startSample: 0,
    moved: false,
  });

  const propsRef = useRef({
    trace,
    resolvedPeaks,
    theme,
    traceStats,
    mismatchList,
    variantByReadIdx,
    refBaseByReadIdx,
    refPosByReadIdx,
    mixedPeaks,
    mixedPeakByReadIdx,
    showQualityBars,
    showTrimRegions,
    showReferenceRow,
    onBaseClick,
    onVariantSelect,
    onContextMenuCanvas,
  });

  propsRef.current = {
    trace,
    resolvedPeaks,
    theme,
    traceStats,
    mismatchList,
    variantByReadIdx,
    refBaseByReadIdx,
    refPosByReadIdx,
    mixedPeaks,
    mixedPeakByReadIdx,
    showQualityBars,
    showTrimRegions,
    showReferenceRow,
    onBaseClick,
    onVariantSelect,
    onContextMenuCanvas,
  };

  const getZoomBounds = useCallback((width: number, totalSamples: number) => {
    const minSpp = 0.15;
    const maxSpp = Math.max(2, totalSamples / Math.max(100, width - LEFT_GUTTER_W - 16));
    return { minSpp, maxSpp };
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

      const p = propsRef.current;
      const t = p.theme;
      const cam = cameraRef.current;
      const totalSamples = p.traceStats.totalSamples;

      const { minSpp, maxSpp } = getZoomBounds(width, totalSamples);
      cam.targetSamplesPerPx = Math.max(minSpp, Math.min(maxSpp, cam.targetSamplesPerPx));
      const maxStart = Math.max(0, totalSamples - (width - LEFT_GUTTER_W) * cam.targetSamplesPerPx * 0.6);
      cam.targetSampleStart = Math.max(0, Math.min(maxStart, cam.targetSampleStart));

      let needsAnotherFrame = false;

      // Damped horizontal pan & log-space zoom
      if (
        Math.abs(cam.targetSampleStart - cam.sampleStart) > 0.3 ||
        Math.abs(cam.targetSamplesPerPx - cam.samplesPerPx) > 0.002
      ) {
        cam.sampleStart = damp(cam.sampleStart, cam.targetSampleStart, 15, dt);
        const curLog = Math.log(Math.max(0.05, cam.samplesPerPx));
        const tgtLog = Math.log(Math.max(0.05, cam.targetSamplesPerPx));
        cam.samplesPerPx = Math.exp(damp(curLog, tgtLog, 15, dt));
        if (
          Math.abs(cam.targetSampleStart - cam.sampleStart) > 0.3 ||
          Math.abs(cam.targetSamplesPerPx - cam.samplesPerPx) > 0.002
        ) {
          needsAnotherFrame = true;
        } else {
          cam.sampleStart = cam.targetSampleStart;
          cam.samplesPerPx = cam.targetSamplesPerPx;
        }
      } else {
        cam.sampleStart = cam.targetSampleStart;
        cam.samplesPerPx = cam.targetSamplesPerPx;
      }

      // Smooth damped vertical signal gain (lambda = 16)
      if (Math.abs(cam.targetGain - cam.gain) > 0.004) {
        cam.gain = damp(cam.gain, cam.targetGain, 16, dt);
        if (Math.abs(cam.targetGain - cam.gain) > 0.004) {
          needsAnotherFrame = true;
        } else {
          cam.gain = cam.targetGain;
        }
      } else {
        cam.gain = cam.targetGain;
      }

      // 500ms mismatch focus glow pulse
      let focusPulseReadPos: number | null = null;
      let focusPulseAlpha = 0;
      if (focusPulseRef.current) {
        if (prefersReducedMotion()) {
          focusPulseRef.current = null;
        } else {
          if (focusPulseRef.current.startTs < 0) {
            focusPulseRef.current.startTs = frameNow;
          }
          const elapsed = Math.max(0, frameNow - focusPulseRef.current.startTs);
          if (elapsed < 500) {
            focusPulseReadPos = focusPulseRef.current.readPos;
            focusPulseAlpha = 1 - easeOutQuart(elapsed / 500);
            needsAnotherFrame = true;
          } else {
            focusPulseRef.current = null;
          }
        }
      }

      const sampleToX = (s: number) => LEFT_GUTTER_W + (s - cam.sampleStart) / cam.samplesPerPx;
      const xToSample = (x: number) => cam.sampleStart + (x - LEFT_GUTTER_W) * cam.samplesPerPx;

      // Clear canvas
      ctx.fillStyle = t.bg;
      ctx.fillRect(0, 0, width, height);

      const hasRef = p.showReferenceRow && p.refBaseByReadIdx.size > 0;
      const headerH = 22;
      const baseRowY = headerH + 6;
      const refRowY = baseRowY + 18;
      const traceTop = hasRef ? refRowY + 22 : baseRowY + 22;
      const traceBottom = height - 22;
      const traceH = Math.max(50, traceBottom - traceTop);

      const visSampleStart = Math.max(0, Math.floor(xToSample(0)) - 4);
      const visSampleEnd = Math.min(totalSamples - 1, Math.ceil(xToSample(width)) + 4);

      // 1. Trimmed low-quality region shading
      if (p.showTrimRegions && p.resolvedPeaks.length > 0) {
        const trimLeftSample =
          p.trace.trimStart > 0
            ? p.resolvedPeaks[
                Math.min(p.resolvedPeaks.length - 1, p.trace.trimStart)
              ] ?? 0
            : 0;
        const trimRightSample =
          p.trace.trimEnd < p.trace.sequence.length
            ? p.resolvedPeaks[Math.max(0, p.trace.trimEnd - 1)] ?? totalSamples
            : totalSamples;

        ctx.save();
        ctx.fillStyle =
          t.mode === "dark" ? "rgba(148, 163, 184, 0.10)" : "rgba(15, 23, 42, 0.06)";

        if (trimLeftSample > 0) {
          const xEnd = sampleToX(trimLeftSample);
          if (xEnd > 0) {
            ctx.fillRect(0, traceTop, Math.min(width, xEnd), traceH);
            ctx.strokeStyle = withAlpha(t.verificationWarn, 0.55);
            ctx.lineWidth = 1.25;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(xEnd, headerH);
            ctx.lineTo(xEnd, traceBottom);
            ctx.stroke();
          }
        }

        if (trimRightSample < totalSamples) {
          const xStart = sampleToX(trimRightSample);
          if (xStart < width) {
            ctx.fillRect(Math.max(0, xStart), traceTop, width - Math.max(0, xStart), traceH);
            ctx.strokeStyle = withAlpha(t.verificationWarn, 0.55);
            ctx.lineWidth = 1.25;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            ctx.moveTo(xStart, headerH);
            ctx.lineTo(xStart, traceBottom);
            ctx.stroke();
          }
        }
        ctx.restore();
      }

      // 2. Phred Quality Histogram Bars + Q20/Q30 Threshold Guides (behind traces)
      const peaks = p.resolvedPeaks;
      const quals = p.trace.qualities;
      const seq = p.trace.sequence;
      const maxQ = 60;
      const qToY = (q: number) =>
        traceBottom - (Math.max(0, Math.min(maxQ, q)) / maxQ) * (traceH * 0.92);
      const q20Y = qToY(20);
      const q30Y = qToY(30);

      if (p.showQualityBars && peaks.length > 0 && quals.length > 0) {
        ctx.save();
        ctx.setLineDash([3, 4]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = withAlpha(t.verificationWarn, 0.42);
        ctx.beginPath();
        const q20Snap = snapHairline(q20Y, dpr);
        ctx.moveTo(0, q20Snap);
        ctx.lineTo(width, q20Snap);
        ctx.stroke();

        ctx.strokeStyle = withAlpha(t.verificationOk, 0.38);
        ctx.beginPath();
        const q30Snap = snapHairline(q30Y, dpr);
        ctx.moveTo(0, q30Snap);
        ctx.lineTo(width, q30Snap);
        ctx.stroke();
        ctx.setLineDash([]);

        for (let i = 0; i < peaks.length; i++) {
          const s = peaks[i];
          if (s < visSampleStart - 20 || s > visSampleEnd + 20) continue;
          const x = sampleToX(s);
          const prevS = i > 0 ? peaks[i - 1] : s - 10;
          const nextS = i < peaks.length - 1 ? peaks[i + 1] : s + 10;
          const barW = Math.max(2, ((nextS - prevS) * 0.42) / cam.samplesPerPx);
          const q = Math.max(0, quals[i] ?? 0);
          const topY = qToY(q);
          const color =
            q >= 30 ? t.verificationOk : q >= 20 ? "#38BDF8" : t.verificationErr;

          ctx.fillStyle = withAlpha(color, t.mode === "dark" ? 0.14 : 0.12);
          ctx.fillRect(x - barW / 2, topY, barW, Math.max(0, traceBottom - topY));
        }
        ctx.restore();
      }

      // 3. 4-Dye Electropherogram Curves (using theme.traceDyes + (min, max) envelope decimation when samplesPerPx > 1.5!)
      const dyeColors = t.traceDyes;
      const yScale = (traceH * 0.88 * cam.gain) / p.traceStats.maxIntensity;
      const minInt = p.traceStats.minIntensity;

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, traceTop - 2, width, traceH + 4);
      ctx.clip();

      const useEnvelope = cam.samplesPerPx > 1.5;

      for (const ch of CHANNELS) {
        const arr = p.trace.traces[ch];
        if (!arr || arr.length === 0) continue;

        ctx.beginPath();
        let started = false;

        if (useEnvelope) {
          // Per-pixel (min, max) envelope decimation eliminates peak aliasing when zoomed out
          for (let px = 0; px < width; px++) {
            const s0 = Math.max(0, Math.floor(xToSample(px)));
            const s1 = Math.min(arr.length - 1, Math.ceil(xToSample(px + 1)));
            if (s1 < s0 || s0 >= arr.length) continue;
            let minV = arr[s0];
            let maxV = arr[s0];
            for (let s = s0 + 1; s <= s1; s++) {
              const v = arr[s];
              if (v < minV) minV = v;
              if (v > maxV) maxV = v;
            }
            const yMax = traceBottom - (maxV - minInt) * yScale;
            const yMin = traceBottom - (minV - minInt) * yScale;
            if (!started) {
              ctx.moveTo(px, yMax);
              if (yMin !== yMax) ctx.lineTo(px, yMin);
              started = true;
            } else {
              ctx.lineTo(px, yMax);
              if (yMin !== yMax) ctx.lineTo(px, yMin);
            }
          }
        } else {
          for (let s = visSampleStart; s <= visSampleEnd && s < arr.length; s++) {
            const x = sampleToX(s);
            const y = traceBottom - (arr[s] - minInt) * yScale;
            if (!started) {
              ctx.moveTo(x, y);
              started = true;
            } else {
              ctx.lineTo(x, y);
            }
          }
        }

        ctx.strokeStyle = dyeColors[ch];
        ctx.lineWidth = t.mode === "dark" ? 1.65 : 1.5;
        ctx.lineJoin = "round";
        ctx.stroke();
      }
      ctx.restore();

      // Draw Q20 / Q30 pill badges AFTER traces so fluorescence peaks never paint over them!
      if (p.showQualityBars && peaks.length > 0) {
        ctx.save();
        ctx.font = `600 10px ${t.fontMono}`;
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        const drawQBadge = (label: string, y: number, color: string) => {
          const bw = 28;
          const bh = 14;
          const bx = width - bw - 6;
          const by = Math.max(traceTop + 2, y - bh - 2);
          traceRoundedRect(ctx, bx, by, bw, bh, 3.5);
          ctx.fillStyle = t.surfaceGlass;
          ctx.fill();
          ctx.strokeStyle = withAlpha(color, 0.55);
          ctx.lineWidth = 0.85;
          ctx.stroke();
          ctx.fillStyle = color;
          ctx.fillText(label, bx + bw - 4, by + bh / 2 + 0.5);
        };
        drawQBadge("Q20", q20Y, t.verificationWarn);
        drawQBadge("Q30", q30Y, t.verificationOk);
        ctx.restore();
      }

      // Baseline divider (snapped on 1x)
      const baseLineY = snapHairline(traceBottom, dpr);
      ctx.strokeStyle = t.borderStrong;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, baseLineY);
      ctx.lineTo(width, baseLineY);
      ctx.stroke();

      // 4. Peak-Aligned Called Base Strip, Ruler Indices & Reference Comparison Row
      // Clipped cleanly behind the opaque 36px left READ/REF gutter!
      const pxPerBaseEstimate =
        peaks.length >= 2
          ? (peaks[peaks.length - 1] - peaks[0]) / peaks.length / cam.samplesPerPx
          : 12;
      const showBaseChars = pxPerBaseEstimate >= 6.5;

      // Mismatch highlights + mixed-peak diamonds in the trace area
      ctx.save();
      for (let i = 0; i < seq.length; i++) {
        const s = peaks[i];
        if (s === undefined || s < visSampleStart - 15 || s > visSampleEnd + 15) continue;
        const x = sampleToX(s);
        const variant = p.variantByReadIdx.get(i);
        const mixedPeak = p.mixedPeakByReadIdx.get(i);

        if (variant) {
          const vColor =
            variant.type === "deletion"
              ? t.verificationWarn
              : variant.type === "insertion"
                ? "#7C3AED"
                : t.verificationErr;
          ctx.fillStyle = withAlpha(vColor, t.mode === "dark" ? 0.16 : 0.12);
          const colW = Math.max(10, pxPerBaseEstimate);
          ctx.fillRect(x - colW / 2, baseRowY - 2, colW, traceBottom - baseRowY + 2);

          ctx.fillStyle = vColor;
          ctx.fillRect(x - 4, baseRowY - 3, 8, 2.5);
        }

        // 500ms focus pulse glow on jumped-to mismatch column
        if (focusPulseReadPos === i && focusPulseAlpha > 0.01) {
          const colW = Math.max(14, pxPerBaseEstimate * 1.25);
          ctx.fillStyle = withAlpha(t.verificationErr, 0.34 * focusPulseAlpha);
          ctx.fillRect(x - colW / 2, headerH, colW, traceBottom - headerH);
          ctx.strokeStyle = withAlpha(t.verificationErr, 0.85 * focusPulseAlpha);
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x - colW / 2, headerH + 1, colW, traceBottom - headerH - 2);
        }

        if (mixedPeak) {
          const amber = t.verificationWarn;
          if (!variant) {
            ctx.fillStyle = withAlpha(amber, t.mode === "dark" ? 0.1 : 0.08);
            ctx.fillRect(
              x - Math.max(4, pxPerBaseEstimate * 0.42),
              traceTop,
              Math.max(8, pxPerBaseEstimate * 0.84),
              traceBottom - traceTop
            );
          }
          const dy = traceTop + 7;
          const r = 4;
          ctx.beginPath();
          ctx.moveTo(x, dy - r);
          ctx.lineTo(x + r, dy);
          ctx.lineTo(x, dy + r);
          ctx.lineTo(x - r, dy);
          ctx.closePath();
          ctx.fillStyle = amber;
          ctx.fill();
          ctx.strokeStyle = t.bg;
          ctx.lineWidth = 1;
          ctx.stroke();

          if (showBaseChars) {
            ctx.font = `700 10px ${t.fontMono}`;
            ctx.fillStyle = amber;
            ctx.textAlign = "center";
            ctx.textBaseline = "top";
            ctx.fillText(mixedPeak.iupacCode, x, dy + r + 1.5);
          }
        }
      }
      ctx.restore();

      // Clipped ruler + READ/REF base letters strictly inside [LEFT_GUTTER_W, width]
      ctx.save();
      ctx.beginPath();
      ctx.rect(LEFT_GUTTER_W, 0, Math.max(0, width - LEFT_GUTTER_W), traceTop);
      ctx.clip();

      for (let i = 0; i < seq.length; i++) {
        const s = peaks[i];
        if (s === undefined || s < visSampleStart - 15 || s > visSampleEnd + 15) continue;
        const x = sampleToX(s);
        const base = seq[i].toUpperCase();
        const refBase = p.refBaseByReadIdx.get(i);
        const isTrimmed = i < p.trace.trimStart || i >= p.trace.trimEnd;

        if ((i + 1) % 10 === 0 || i === 0) {
          ctx.font = `500 10px ${t.fontMono}`;
          ctx.fillStyle = t.textMuted;
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          ctx.fillText(String(i + 1), x, headerH - 3);
        }

        if (showBaseChars) {
          ctx.font = `700 12px ${t.fontMono}`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          const baseColor = dyeColors[base as BaseChannel] ?? t.bases.N;
          ctx.fillStyle = isTrimmed ? withAlpha(baseColor, 0.45) : baseColor;
          ctx.fillText(base, x, baseRowY + 8);

          if (hasRef && refBase) {
            const isDiff = refBase !== base;
            if (isDiff) {
              traceRoundedRect(ctx, x - 6.5, refRowY + 1, 13, 15, 3);
              ctx.fillStyle = t.mismatchFill;
              ctx.fill();
              ctx.fillStyle = getContrastTextColor(t.mismatchFill);
            } else {
              ctx.fillStyle = t.textMuted;
            }
            ctx.font = `${isDiff ? 700 : 500} 11px ${t.fontMono}`;
            ctx.fillText(refBase, x, refRowY + 8.5);
          }
        }
      }
      ctx.restore();

      // Opaque 36px left READ/REF gutter (zero clipping over called base letters!)
      ctx.save();
      ctx.fillStyle = t.bgElevated;
      ctx.fillRect(0, 0, LEFT_GUTTER_W, traceTop);
      const gutterEdgeX = snapHairline(LEFT_GUTTER_W, dpr);
      ctx.strokeStyle = t.border;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(gutterEdgeX, 0);
      ctx.lineTo(gutterEdgeX, traceTop);
      ctx.stroke();

      ctx.font = `600 10px ${t.fontMono}`;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillStyle = t.textMuted;
      ctx.fillText("READ", 5, baseRowY + 8);
      if (hasRef) {
        ctx.fillText("REF", 5, refRowY + 8.5);
      }
      ctx.restore();

      // 5. Hover Crosshair & Tooltip
      const hover = hoverRef.current;
      if (hover && !hover.overScrubber && dragRef.current.mode === "none") {
        ctx.save();
        ctx.strokeStyle = withAlpha(t.textMuted, 0.45);
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        const hx = snapHairline(hover.x, dpr);
        ctx.moveTo(hx, headerH);
        ctx.lineTo(hx, traceBottom);
        ctx.stroke();
        ctx.restore();

        if (hover.baseIndex !== null && hover.baseIndex < seq.length) {
          const bi = hover.baseIndex;
          const base = seq[bi];
          const q = quals[bi] ?? 0;
          const refB = p.refBaseByReadIdx.get(bi);
          const variant = p.variantByReadIdx.get(bi);
          const mp = p.mixedPeakByReadIdx.get(bi);
          const sampleIdx = peaks[bi] ?? Math.round(hover.sample);

          const lines = [
            `Called: ${base} · Phred Q${q} · Peak #${sampleIdx}`,
            `A:${p.trace.traces.A[sampleIdx] ?? 0} C:${p.trace.traces.C[sampleIdx] ?? 0} G:${p.trace.traces.G[sampleIdx] ?? 0} T:${p.trace.traces.T[sampleIdx] ?? 0}`,
          ];
          if (mp) {
            lines.unshift(
              `Mixed Peak: ${mp.primaryBase}/${mp.secondaryBase} (${mp.iupacCode}, ${Math.round(mp.secondaryRatio * 100)}%)`
            );
          }
          if (refB) {
            lines.unshift(
              variant
                ? `Mismatch: Ref ${refB} → Read ${base}${variant.aaChange ? ` (${variant.aaChange})` : ""}`
                : `Reference: ${refB} (match)`
            );
          }

          drawCanvasTooltip(
            ctx,
            t,
            width,
            height,
            hover.x,
            hover.y,
            `Base ${bi + 1} (${p.trace.sampleName || p.trace.fileName})`,
            lines,
            variant
              ? t.verificationErr
              : mp
                ? t.verificationWarn
                : dyeColors[base as BaseChannel] ?? t.bases.N
          );
        }
      }

      // 6. Interactive Bottom Minimap Scrubber Bar (clickable & draggable!)
      const scrubY = height - 12;
      const scrubW = Math.max(40, width - 24);
      const scrubActive = dragRef.current.mode === "scrub" || Boolean(hover?.overScrubber);
      traceRoundedRect(ctx, 12, scrubY, scrubW, 6, 3);
      ctx.fillStyle = scrubActive ? t.borderStrong : t.bgSubtle;
      ctx.fill();

      const thumbStartFrac = cam.sampleStart / totalSamples;
      const thumbWidthFrac = Math.min(1, ((width - LEFT_GUTTER_W) * cam.samplesPerPx) / totalSamples);
      const thumbW = Math.max(18, thumbWidthFrac * scrubW);
      const thumbX = Math.max(
        12,
        Math.min(12 + scrubW - thumbW, 12 + thumbStartFrac * scrubW),
      );
      traceRoundedRect(ctx, thumbX, scrubY, thumbW, 6, 3);
      ctx.fillStyle = scrubActive ? t.selectionHandle : t.selectionStroke;
      ctx.fill();

      // Mark mixed peaks on bottom minimap scrubber
      for (const mp of p.mixedPeaks) {
        const s = mp.sampleIndex ?? peaks[mp.readPos];
        if (s === undefined) continue;
        const mx = 12 + (s / totalSamples) * scrubW;
        ctx.fillStyle = t.verificationWarn;
        ctx.fillRect(mx - 1, scrubY - 1.5, 2, 9);
      }

      // Mark mismatches on bottom minimap scrubber
      for (const v of p.mismatchList) {
        const s = peaks[v.readPos];
        if (s === undefined) continue;
        const mx = 12 + (s / totalSamples) * scrubW;
        ctx.fillStyle = t.verificationErr;
        ctx.fillRect(mx - 1, scrubY - 2, 2.5, 10);
      }

      if (needsAnotherFrame) {
        rafIdRef.current = requestAnimationFrame(drawFrame);
      } else {
        lastFrameTsRef.current = 0;
      }
    },
    [getZoomBounds]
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
    trace,
    alignment,
    variantsProp,
    mixedPeaks,
    referenceSequence,
    referenceOffset,
    themeMode,
    activeFontPreset,
    colorBlindSafe,
    showQualityBars,
    showTrimRegions,
    showReferenceRow,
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

  const scrollToBase = useCallback(
    (baseIndex: number) => {
      const peaks = propsRef.current.resolvedPeaks;
      const clamped = Math.max(0, Math.min(peaks.length - 1, baseIndex));
      const sample = peaks[clamped] ?? 0;
      const cam = cameraRef.current;
      const plotW = Math.max(80, sizeRef.current.width - LEFT_GUTTER_W);
      cam.targetSampleStart = Math.max(0, sample - plotW * cam.targetSamplesPerPx * 0.45);
      scheduleRender();
    },
    [scheduleRender]
  );

  const jumpToMismatchAt = useCallback(
    (nextIndex: number): AlignmentVariant | null => {
      const list = propsRef.current.mismatchList;
      if (list.length === 0) return null;
      const wrapped = ((nextIndex % list.length) + list.length) % list.length;
      setActiveMismatchIdx(wrapped);
      const target = list[wrapped];
      scrollToBase(target.readPos);
      if (!prefersReducedMotion()) {
        focusPulseRef.current = { readPos: target.readPos, startTs: -1 };
      }
      propsRef.current.onVariantSelect?.(target);
      scheduleRender();
      return target;
    },
    [scheduleRender, scrollToBase]
  );

  // Clamp nextSpp BEFORE computing targetSampleStart so zoom stays rock-solid at bounds!
  const zoomBy = useCallback(
    (factor: number, anchorX?: number) => {
      const cam = cameraRef.current;
      const { width } = sizeRef.current;
      const { minSpp, maxSpp } = getZoomBounds(width, propsRef.current.traceStats.totalSamples);
      const ax = (anchorX ?? (LEFT_GUTTER_W + width) / 2) - LEFT_GUTTER_W;
      const anchorSample = cam.targetSampleStart + ax * cam.targetSamplesPerPx;
      const nextSpp = Math.max(minSpp, Math.min(maxSpp, cam.targetSamplesPerPx / factor));
      cam.targetSamplesPerPx = nextSpp;
      cam.targetSampleStart = Math.max(0, anchorSample - ax * nextSpp);
      scheduleRender();
    },
    [getZoomBounds, scheduleRender]
  );

  const resetView = useCallback(() => {
    const startPeak =
      propsRef.current.resolvedPeaks[
        Math.max(0, propsRef.current.trace.trimStart - 2)
      ] ?? 0;
    cameraRef.current.targetSampleStart = startPeak;
    cameraRef.current.targetSamplesPerPx = 0.75;
    cameraRef.current.targetGain = 1;
    scheduleRender();
  }, [scheduleRender]);

  const adjustGain = useCallback(
    (multiplier: number) => {
      cameraRef.current.targetGain = Math.max(
        0.35,
        Math.min(4, cameraRef.current.targetGain * multiplier)
      );
      scheduleRender();
    },
    [scheduleRender]
  );

  useImperativeHandle(
    ref,
    () => ({
      scrollToBase,
      jumpToNextMismatch: () => jumpToMismatchAt(activeMismatchIdx + 1),
      jumpToPrevMismatch: () => jumpToMismatchAt(activeMismatchIdx - 1),
      zoomIn: () => zoomBy(1.35),
      zoomOut: () => zoomBy(1 / 1.35),
      resetView,
      adjustGain,
    }),
    [activeMismatchIdx, adjustGain, jumpToMismatchAt, resetView, scrollToBase, zoomBy]
  );

  // Wheel zoom & horizontal pan
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;

      const { dx, dy } = normalizeWheelDelta(e);
      if (e.ctrlKey || e.metaKey) {
        const factor = Math.exp(-dy * 0.008);
        zoomBy(factor, mx);
      } else {
        const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy;
        cameraRef.current.targetSampleStart += delta * cameraRef.current.targetSamplesPerPx * 1.1;
        scheduleRender();
      }
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    return () => canvas.removeEventListener("wheel", onWheel);
  }, [scheduleRender, zoomBy]);

  const findNearestBase = useCallback((sample: number): number | null => {
    const peaks = propsRef.current.resolvedPeaks;
    if (peaks.length === 0) return null;
    let lo = 0;
    let hi = peaks.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (peaks[mid] < sample) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(peaks[lo - 1] - sample) < Math.abs(peaks[lo] - sample)) {
      return lo - 1;
    }
    return lo;
  }, []);

  const scrubToClientX = useCallback(
    (x: number) => {
      const { width } = sizeRef.current;
      const scrubW = Math.max(40, width - 24);
      const frac = Math.max(0, Math.min(1, (x - 12) / scrubW));
      const totalSamples = propsRef.current.traceStats.totalSamples;
      const cam = cameraRef.current;
      const viewSpanSamples = (width - LEFT_GUTTER_W) * cam.targetSamplesPerPx;
      const nextSample = Math.max(
        0,
        Math.min(
          Math.max(0, totalSamples - viewSpanSamples * 0.6),
          frac * totalSamples - viewSpanSamples * 0.5
        )
      );
      cam.sampleStart = nextSample;
      cam.targetSampleStart = nextSample;
      scheduleRender();
    },
    [scheduleRender]
  );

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

      canvas.setPointerCapture(e.pointerId);

      // Click / drag on bottom minimap scrubber bar
      if (y >= sizeRef.current.height - 20) {
        dragRef.current = {
          mode: "scrub",
          startX: x,
          startSample: cameraRef.current.targetSampleStart,
          moved: true,
        };
        scrubToClientX(x);
        return;
      }

      dragRef.current = {
        mode: "pan",
        startX: x,
        startSample: cameraRef.current.targetSampleStart,
        moved: false,
      };
    },
    [scrubToClientX]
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

      if (drag.mode === "scrub") {
        canvas.style.cursor = "ew-resize";
        scrubToClientX(x);
        return;
      }

      if (drag.mode === "pan") {
        const dx = x - drag.startX;
        if (Math.abs(dx) > 3) drag.moved = true;
        // 1:1 direct pointer tracking during captured drag (M1)
        const nextSample = drag.startSample - dx * cameraRef.current.samplesPerPx;
        cameraRef.current.sampleStart = nextSample;
        cameraRef.current.targetSampleStart = nextSample;
        canvas.style.cursor = "grabbing";
        scheduleRender();
        return;
      }

      const overScrubber = y >= sizeRef.current.height - 20;
      if (overScrubber) {
        hoverRef.current = { x, y, baseIndex: null, sample: 0, overScrubber: true };
        canvas.style.cursor = "pointer";
        scheduleRender();
        return;
      }

      const sample =
        cameraRef.current.sampleStart + (x - LEFT_GUTTER_W) * cameraRef.current.samplesPerPx;
      const baseIndex = x >= LEFT_GUTTER_W ? findNearestBase(sample) : null;
      hoverRef.current = { x, y, baseIndex, sample, overScrubber: false };
      canvas.style.cursor = "grab";
      scheduleRender();
    },
    [findNearestBase, scheduleRender, scrubToClientX]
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
      const drag = dragRef.current;

      if (drag.mode === "pan" && !drag.moved && x >= LEFT_GUTTER_W) {
        const sample =
          cameraRef.current.sampleStart + (x - LEFT_GUTTER_W) * cameraRef.current.samplesPerPx;
        const baseIndex = findNearestBase(sample);
        if (baseIndex !== null) {
          const variant = propsRef.current.variantByReadIdx.get(baseIndex);
          const refPos = variant?.refPos ?? propsRef.current.refPosByReadIdx.get(baseIndex);
          propsRef.current.onBaseClick?.(baseIndex, refPos);
          if (variant) propsRef.current.onVariantSelect?.(variant);
        }
      }

      drag.mode = "none";
      drag.moved = false;
      if (canvas.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
      scheduleRender();
    },
    [findNearestBase, scheduleRender]
  );

  // Shared drag cancellation recovery across pointercancel, lostpointercapture, and blur (H4)
  const cancelActiveDrag = useCallback(
    (e?: React.PointerEvent<HTMLCanvasElement> | FocusEvent) => {
      const drag = dragRef.current;
      if (drag.mode === "none") return;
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
      scheduleRender();
    },
    [scheduleRender]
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

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLCanvasElement>) => {
      const cb = propsRef.current.onContextMenuCanvas;
      if (!cb) return;
      e.preventDefault();
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const sample =
        cameraRef.current.sampleStart + (x - LEFT_GUTTER_W) * cameraRef.current.samplesPerPx;
      const baseIndex = x >= LEFT_GUTTER_W ? findNearestBase(sample) : null;
      cb(e, baseIndex);
    },
    [findNearestBase]
  );

  // Wire Touch & Apple Pencil gesture controller (2-finger pinch horizontal zoom/pan, 500ms long-press, palm rejection)
  useEffect(() => {
    const controller = new TouchGestureController({
      canLongPress: () => Boolean(propsRef.current.onContextMenuCanvas),
      onCancelSinglePointer: () => {
        dragRef.current.mode = "none";
        dragRef.current.moved = false;
      },
      onPinchMove: (delta) => {
        const cam = cameraRef.current;
        const { width } = sizeRef.current;
        const totalSamples = propsRef.current.traceStats.totalSamples;
        const { minSpp, maxSpp } = getZoomBounds(width, totalSamples);
        const prevMidPlotX = delta.midX - delta.dx - LEFT_GUTTER_W;
        const curMidPlotX = delta.midX - LEFT_GUTTER_W;
        const anchorSample = cam.sampleStart + prevMidPlotX * cam.samplesPerPx;
        const safeScale = Math.max(0.1, delta.scaleFactor);
        const nextSpp = Math.max(minSpp, Math.min(maxSpp, cam.samplesPerPx / safeScale));
        const maxStart = Math.max(0, totalSamples - (width - LEFT_GUTTER_W) * nextSpp * 0.6);
        const nextStart = Math.max(
          0,
          Math.min(maxStart, anchorSample - curMidPlotX * nextSpp)
        );
        cam.samplesPerPx = nextSpp;
        cam.targetSamplesPerPx = nextSpp;
        cam.sampleStart = nextStart;
        cam.targetSampleStart = nextStart;
        scheduleRender();
      },
      onLongPress: (evt) => {
        const canvas = canvasRef.current;
        const cb = propsRef.current.onContextMenuCanvas;
        if (!canvas || !cb) return;
        const sample =
          cameraRef.current.sampleStart +
          (evt.x - LEFT_GUTTER_W) * cameraRef.current.samplesPerPx;
        const baseIndex = evt.x >= LEFT_GUTTER_W ? findNearestBase(sample) : null;
        const synthetic = createSyntheticContextMenuEvent(canvas, evt.clientX, evt.clientY);
        cb(synthetic, baseIndex);
      },
    });
    touchControllerRef.current = controller;
    return () => {
      controller.dispose();
      if (touchControllerRef.current === controller) {
        touchControllerRef.current = null;
      }
    };
  }, [findNearestBase, getZoomBounds, scheduleRender]);

  useEffect(() => {
    const onBlur = () => {
      touchControllerRef.current?.reset();
      cancelActiveDrag();
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [cancelActiveDrag]);

  // Keyboard navigation for ChromatogramCanvas (M11)
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLCanvasElement>) => {
      const cam = cameraRef.current;
      const viewSpan = Math.max(100, (sizeRef.current.width - LEFT_GUTTER_W) * cam.targetSamplesPerPx);
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        cam.targetSampleStart = Math.max(0, cam.targetSampleStart - viewSpan * 0.25);
        scheduleRender();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        cam.targetSampleStart += viewSpan * 0.25;
        scheduleRender();
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomBy(1.35);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomBy(1 / 1.35);
      } else if (e.key === "0") {
        e.preventDefault();
        resetView();
      } else if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        jumpToMismatchAt(activeMismatchIdx + 1);
      } else if (e.key === "p" || e.key === "P") {
        e.preventDefault();
        jumpToMismatchAt(activeMismatchIdx - 1);
      }
    },
    [activeMismatchIdx, jumpToMismatchAt, resetView, scheduleRender, zoomBy]
  );

  const handlePointerLeave = useCallback(() => {
    if (dragRef.current.mode === "none" && hoverRef.current !== null) {
      hoverRef.current = null;
      scheduleRender();
    }
  }, [scheduleRender]);

  const controlPillClass =
    themeMode === "light"
      ? "rounded-md border border-slate-200 bg-white/95 text-slate-700 shadow-xs"
      : "rounded-md border border-slate-700/70 bg-slate-900/90 text-slate-200 shadow-xs";

  const diffTextClass = themeMode === "light" ? "text-rose-700" : "text-rose-400";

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
        onDoubleClick={resetView}
        aria-label={`Sanger chromatogram for ${trace.fileName}, ${trace.sequence.length} bases, ${mismatchList.length} mismatches. Use arrow keys to pan, plus/minus/zero to zoom, and N/P for mismatches.`}
      />

      {/* Optional Top-Right Jump-to-Mismatch & Zoom/Gain Controls (VerificationPanel passes showOverlayControls={false}) */}
      {showOverlayControls && (
        <div className="pointer-events-auto absolute top-2 right-2 flex items-center gap-1.5 text-[11px]">
          {mismatchList.length > 0 && (
            <div className={`flex items-center gap-1 px-1.5 py-0.5 font-mono ${controlPillClass}`}>
              <button
                type="button"
                onClick={() => jumpToMismatchAt(activeMismatchIdx - 1)}
                className={`cg-press-sm px-1 ${themeMode === "light" ? "hover:text-rose-700" : "hover:text-rose-400"}`}
                title="Previous mismatch"
                aria-label="Previous mismatch"
              >
                ◀
              </button>
              <span className={diffTextClass}>
                Diff {Math.min(activeMismatchIdx + 1, mismatchList.length)}/{mismatchList.length}
              </span>
              <button
                type="button"
                onClick={() => jumpToMismatchAt(activeMismatchIdx + 1)}
                className={`cg-press-sm px-1 ${themeMode === "light" ? "hover:text-rose-700" : "hover:text-rose-400"}`}
                title="Next mismatch"
                aria-label="Next mismatch"
              >
                ▶
              </button>
            </div>
          )}

          <div className={`flex items-center gap-0.5 px-1 py-0.5 font-mono ${controlPillClass}`}>
            <button
              type="button"
              onClick={() => adjustGain(1.25)}
              className="cg-press-sm px-1.5 hover:opacity-80"
              title="Increase signal amplitude"
              aria-label="Increase signal amplitude"
            >
              ↑
            </button>
            <button
              type="button"
              onClick={() => adjustGain(0.8)}
              className="cg-press-sm px-1.5 hover:opacity-80"
              title="Decrease signal amplitude"
              aria-label="Decrease signal amplitude"
            >
              ↓
            </button>
            <span className="mx-0.5 opacity-30">|</span>
            <button
              type="button"
              onClick={() => zoomBy(1.35)}
              className="cg-press-sm px-1.5 hover:opacity-80"
              title="Zoom in horizontally"
              aria-label="Zoom in"
            >
              +
            </button>
            <button
              type="button"
              onClick={() => zoomBy(1 / 1.35)}
              className="cg-press-sm px-1.5 hover:opacity-80"
              title="Zoom out horizontally"
              aria-label="Zoom out"
            >
              −
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
