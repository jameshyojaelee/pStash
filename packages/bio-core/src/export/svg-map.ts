/**
 * Publication-quality vector SVG generators for:
 * - Circular plasmid maps (`exportCircularMapSvg`)
 * - Linear construct maps (`exportLinearMapSvg`)
 * - Virtual agarose electrophoresis gels (`exportGelSvg`)
 *
 * Supports Light (print/journal) and Dark (pStash studio) themes, directional
 * feature arrows, overlap-free lane/track packing, radial de-colliding labels,
 * restriction enzyme cut ticks, and bp scale bars.
 */

import type { Construct, Feature, FeatureType } from "../types/construct";
import type { CutSite, GelSimulationResult } from "../types/enzymes";
import { findRestrictionSites } from "../enzymes/digest";
import { gcContent } from "../sequence/iupac";

export type SvgTheme = "light" | "dark";
export type SvgPalette = "okabe-ito" | "feature";

/**
 * Canonical Okabe-Ito colorblind-safe categorical palette (OSI v2 publication standard).
 */
export const OKABE_ITO_PALETTE = [
  "#E69F00",
  "#56B4E9",
  "#009E73",
  "#F0E442",
  "#0072B2",
  "#D55E00",
  "#CC79A7",
  "#000000",
] as const;

const OKABE_ITO_FEATURE_TYPE_INDEX: Readonly<Partial<Record<FeatureType, number>>> = {
  rep_origin: 0,
  oriT: 0,
  terminator: 1,
  polyA_signal: 1,
  promoter: 2,
  enhancer: 2,
  regulatory: 2,
  RBS: 3,
  operator: 3,
  primer_bind: 3,
  gRNA: 3,
  sgRNA_scaffold: 3,
  CDS: 4,
  gene: 4,
  exon: 4,
  resistance: 5,
  reporter: 6,
  tag: 6,
  signal_peptide: 6,
  linker: 6,
};

function resolveFeatureFillColor(
  feature: Feature,
  index: number,
  palette: SvgPalette,
): string {
  if (palette === "feature") {
    return sanitizeSvgColor(feature.color);
  }
  const mappedIdx = OKABE_ITO_FEATURE_TYPE_INDEX[feature.type];
  if (mappedIdx !== undefined) {
    return OKABE_ITO_PALETTE[mappedIdx];
  }
  // Deterministic categorical assignment over chromatic Okabe-Ito entries (0..6)
  let hash = 0;
  for (let i = 0; i < feature.type.length; i++) {
    hash = ((hash * 31) + feature.type.charCodeAt(i)) >>> 0;
  }
  return OKABE_ITO_PALETTE[(hash + index) % 7];
}

function pxToMm(px: number): number {
  return Math.round(((px / 96) * 25.4) * 100) / 100;
}

function resolveDimensionMm(explicitMm: number | undefined, fallbackPx: number): number {
  if (explicitMm !== undefined && Number.isFinite(explicitMm) && explicitMm > 0) {
    return Math.round(explicitMm * 100) / 100;
  }
  return pxToMm(fallbackPx);
}

function sanitizeSvgIdToken(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function allocateUniqueFeatureSvgId(
  feature: Feature,
  index: number,
  usedIds: Set<string>,
): string {
  const token = sanitizeSvgIdToken(feature.id || feature.name || `f${index}`, `f${index}`);
  const base = `pstash-feat-${token}`;
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  let suffix = 2;
  while (usedIds.has(`${base}-${suffix}`)) {
    suffix++;
  }
  const unique = `${base}-${suffix}`;
  usedIds.add(unique);
  return unique;
}

function buildFeatureOsiAttrs(
  feature: Feature,
  index: number,
  bpStart: number,
  bpEnd: number,
  usedIds: Set<string>,
): string {
  const svgId = allocateUniqueFeatureSvgId(feature, index, usedIds);
  const refId = feature.id || sanitizeSvgIdToken(feature.name || `f${index}`, `f${index}`);
  return [
    `id="${svgId}"`,
    `data-osi-ref="${escapeXml(`pstash:feature:${refId}`)}"`,
    `data-feature-name="${escapeXml(feature.name)}"`,
    `data-feature-type="${escapeXml(feature.type)}"`,
    `data-bp-start="${bpStart}"`,
    `data-bp-end="${bpEnd}"`,
  ].join(" ");
}

export interface CircularMapSvgOptions {
  width?: number;
  height?: number;
  /** Physical width in millimeters for OSI v2 publication metadata (default: derived from `width` at 96 dpi). */
  widthMm?: number;
  /** Physical height in millimeters for OSI v2 publication metadata (default: derived from `height` at 96 dpi). */
  heightMm?: number;
  theme?: SvgTheme;
  /** Feature color palette mode: `"okabe-ito"` (colorblind-safe default) or `"feature"` (raw feature colors). */
  palette?: SvgPalette;
  /** Explicit restriction enzyme names to display (default: unique common cutters). */
  enzymes?: string[];
  /** Show restriction enzyme cut ticks & labels (default: true). */
  showEnzymes?: boolean;
  /** Maximum enzyme labels to render to prevent clutter (default: 14). */
  maxEnzymes?: number;
  /** Show bp ruler ticks along backbone (default: true). */
  showTicks?: boolean;
  /** Show scale bar in bottom-right corner (default: true). */
  showScaleBar?: boolean;
  /** Sans-serif font family override (alias: `fontSans`). */
  fontFamily?: string;
  /** Sans-serif font family override for titles and feature labels. */
  fontSans?: string;
  /** Monospace font family override for numeric coordinates, ruler ticks, and enzyme cut sites. */
  fontMono?: string;
  /** Minimum rendered typography floor in typographic points (e.g. `7` for OSI v2 FigSmith handoffs). */
  minFontPt?: number;
  /** Minimum rendered stroke width floor in typographic points (e.g. `0.25` for OSI v2 FigSmith handoffs). */
  minStrokePt?: number;
}

export interface LinearMapSvgOptions {
  width?: number;
  height?: number;
  /** Physical width in millimeters for OSI v2 publication metadata (default: derived from `width` at 96 dpi). */
  widthMm?: number;
  /** Physical height in millimeters for OSI v2 publication metadata (default: derived from `height` at 96 dpi). */
  heightMm?: number;
  theme?: SvgTheme;
  /** Feature color palette mode: `"okabe-ito"` (colorblind-safe default) or `"feature"` (raw feature colors). */
  palette?: SvgPalette;
  enzymes?: string[];
  showEnzymes?: boolean;
  maxEnzymes?: number;
  showScaleBar?: boolean;
  fontFamily?: string;
  fontSans?: string;
  fontMono?: string;
  /** Minimum rendered typography floor in typographic points (e.g. `7` for OSI v2 FigSmith handoffs). */
  minFontPt?: number;
  /** Minimum rendered stroke width floor in typographic points (e.g. `0.25` for OSI v2 FigSmith handoffs). */
  minStrokePt?: number;
}

export interface GelSvgOptions {
  width?: number;
  height?: number;
  theme?: SvgTheme;
  title?: string;
  showLadderLabels?: boolean;
  fontFamily?: string;
  fontSans?: string;
  fontMono?: string;
}

interface ThemeColors {
  bg: string;
  surface: string;
  textPrimary: string;
  textSecondary: string;
  backbone: string;
  tick: string;
  leader: string;
  enzymeText: string;
  enzymeTick: string;
  wellFill: string;
  gelBg: string;
  gelBorder: string;
  bandColor: string;
  refBandColor: string;
}

const THEMES: Record<SvgTheme, ThemeColors> = {
  light: {
    bg: "#FFFFFF",
    surface: "#F8FAFC",
    textPrimary: "#0F172A",
    textSecondary: "#475569",
    backbone: "#64748B",
    tick: "#94A3B8",
    leader: "#94A3B8",
    enzymeText: "#0369A1",
    enzymeTick: "#0284C7",
    wellFill: "#CBD5E1",
    gelBg: "#F1F5F9",
    gelBorder: "#CBD5E1",
    bandColor: "#1E293B",
    refBandColor: "#0F172A",
  },
  dark: {
    bg: "#0B1120",
    surface: "#111827",
    textPrimary: "#F8FAFC",
    textSecondary: "#94A3B8",
    backbone: "#64748B",
    tick: "#475569",
    leader: "#475569",
    enzymeText: "#38BDF8",
    enzymeTick: "#38BDF8",
    wellFill: "#1E293B",
    gelBg: "#050914",
    gelBorder: "#1E293B",
    bandColor: "#67E8F9",
    refBandColor: "#E0F2FE",
  },
};

const DEFAULT_FONT_SANS =
  '-apple-system, "Helvetica Neue", Helvetica, Arial, sans-serif';
const DEFAULT_FONT_MONO =
  '"SF Mono", Menlo, Consolas, monospace';

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeSvgCssFont(font: string | undefined, fallback: string): string {
  if (!font) return fallback;
  if (/[<>{};\\()\x00-\x1f\x7f]/.test(font)) {
    return fallback;
  }
  const cleaned = font.replace(/&/g, "&amp;").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

const SAFE_SVG_COLOR_RE =
  /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|[a-zA-Z]{3,24}|rgba?\(\s*\d{1,3}%?\s*,\s*\d{1,3}%?\s*,\s*\d{1,3}%?(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/;

function sanitizeSvgColor(color: string | undefined, fallback = "#6366F1"): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  return SAFE_SVG_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function fmtBp(bp: number): string {
  return `${bp.toLocaleString("en-US")} bp`;
}

function pickNiceStep(totalBp: number, targetTicks = 8): number {
  if (totalBp <= 0) return 100;
  const raw = totalBp / targetTicks;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  if (norm <= 1.5) return Math.max(10, mag);
  if (norm <= 3) return Math.max(10, 2 * mag);
  if (norm <= 7) return Math.max(10, 5 * mag);
  return Math.max(10, 10 * mag);
}

function polarToCartesian(
  cx: number,
  cy: number,
  radius: number,
  angleRad: number,
): { x: number; y: number } {
  return {
    x: cx + radius * Math.cos(angleRad),
    y: cy + radius * Math.sin(angleRad),
  };
}

/** Convert 0-indexed bp coordinate to radians (0 bp at 12 o'clock = -PI/2, clockwise). */
function bpToAngle(bp: number, totalBp: number): number {
  if (totalBp <= 0) return -Math.PI / 2;
  return -Math.PI / 2 + (bp / totalBp) * Math.PI * 2;
}

/** Pack intervals into non-overlapping tracks (greedy lane assignment). */
function packTracks(
  items: Array<{ start: number; end: number }>,
): number[] {
  const indexed = items.map((item, idx) => ({ ...item, idx }));
  indexed.sort((a, b) => a.start - b.start || a.end - b.end);

  const trackEnds: number[] = [];
  const assigned = new Array<number>(items.length).fill(0);

  for (const it of indexed) {
    let placed = -1;
    for (let t = 0; t < trackEnds.length; t++) {
      if (it.start >= trackEnds[t]) {
        placed = t;
        trackEnds[t] = it.end;
        break;
      }
    }
    if (placed === -1) {
      placed = trackEnds.length;
      trackEnds.push(it.end);
    }
    assigned[it.idx] = placed;
  }

  return assigned;
}

/** Resolve vertical label collisions on one side of a circular map or gel ladder. */
function decollideVerticalLabels<T extends { y: number }>(
  items: T[],
  minSpacing: number,
  minY: number,
  maxY: number,
): Array<T & { adjustedY: number }> {
  const sorted = [...items].sort((a, b) => a.y - b.y);
  const out = sorted.map((it) => ({ ...it, adjustedY: Math.max(minY, Math.min(maxY, it.y)) }));

  // Forward pass: push overlapping labels downward
  for (let i = 1; i < out.length; i++) {
    if (out[i].adjustedY - out[i - 1].adjustedY < minSpacing) {
      out[i].adjustedY = out[i - 1].adjustedY + minSpacing;
    }
  }

  // Clamp bottom and backward pass: push upward if bottom overflowed
  if (out.length > 0 && out[out.length - 1].adjustedY > maxY) {
    out[out.length - 1].adjustedY = maxY;
    for (let i = out.length - 2; i >= 0; i--) {
      if (out[i + 1].adjustedY - out[i].adjustedY < minSpacing) {
        out[i].adjustedY = Math.max(minY, out[i + 1].adjustedY - minSpacing);
      }
    }
  }

  return out;
}

/** Build a curved directional arrow SVG path along a circular arc. */
function buildCircularArrowPath(
  cx: number,
  cy: number,
  innerR: number,
  outerR: number,
  startAngle: number,
  endAngle: number,
  strand: Feature["strand"],
): string {
  const sweep = endAngle - startAngle;
  if (sweep <= 0.001) return "";

  const midR = (innerR + outerR) / 2;
  const arrowAngle = Math.min(sweep * 0.35, 0.14);
  const flare = 2.5;

  if (strand === 0 || sweep >= Math.PI * 1.98) {
    // Full-ring or strandless arc
    const largeArc = sweep > Math.PI ? 1 : 0;
    const p1 = polarToCartesian(cx, cy, outerR, startAngle);
    const p2 = polarToCartesian(cx, cy, outerR, endAngle);
    const p3 = polarToCartesian(cx, cy, innerR, endAngle);
    const p4 = polarToCartesian(cx, cy, innerR, startAngle);
    return [
      `M ${p1.x.toFixed(2)} ${p1.y.toFixed(2)}`,
      `A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`,
      `L ${p3.x.toFixed(2)} ${p3.y.toFixed(2)}`,
      `A ${innerR.toFixed(2)} ${innerR.toFixed(2)} 0 ${largeArc} 0 ${p4.x.toFixed(2)} ${p4.y.toFixed(2)}`,
      "Z",
    ].join(" ");
  }

  if (strand === 1) {
    // Clockwise arrow: body from startAngle -> bodyEnd, triangular tip at endAngle
    const bodyEnd = Math.max(startAngle, endAngle - arrowAngle);
    const largeArc = bodyEnd - startAngle > Math.PI ? 1 : 0;
    const sOut = polarToCartesian(cx, cy, outerR, startAngle);
    const bOut = polarToCartesian(cx, cy, outerR, bodyEnd);
    const fOut = polarToCartesian(cx, cy, outerR + flare, bodyEnd);
    const tip = polarToCartesian(cx, cy, midR, endAngle);
    const fIn = polarToCartesian(cx, cy, innerR - flare, bodyEnd);
    const bIn = polarToCartesian(cx, cy, innerR, bodyEnd);
    const sIn = polarToCartesian(cx, cy, innerR, startAngle);

    return [
      `M ${sOut.x.toFixed(2)} ${sOut.y.toFixed(2)}`,
      `A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${bOut.x.toFixed(2)} ${bOut.y.toFixed(2)}`,
      `L ${fOut.x.toFixed(2)} ${fOut.y.toFixed(2)}`,
      `L ${tip.x.toFixed(2)} ${tip.y.toFixed(2)}`,
      `L ${fIn.x.toFixed(2)} ${fIn.y.toFixed(2)}`,
      `L ${bIn.x.toFixed(2)} ${bIn.y.toFixed(2)}`,
      `A ${innerR.toFixed(2)} ${innerR.toFixed(2)} 0 ${largeArc} 0 ${sIn.x.toFixed(2)} ${sIn.y.toFixed(2)}`,
      "Z",
    ].join(" ");
  }

  // Counter-clockwise arrow (-1 strand): tip at startAngle, body from bodyStart -> endAngle
  const bodyStart = Math.min(endAngle, startAngle + arrowAngle);
  const largeArc = endAngle - bodyStart > Math.PI ? 1 : 0;
  const tip = polarToCartesian(cx, cy, midR, startAngle);
  const fOut = polarToCartesian(cx, cy, outerR + flare, bodyStart);
  const bOut = polarToCartesian(cx, cy, outerR, bodyStart);
  const eOut = polarToCartesian(cx, cy, outerR, endAngle);
  const eIn = polarToCartesian(cx, cy, innerR, endAngle);
  const bIn = polarToCartesian(cx, cy, innerR, bodyStart);
  const fIn = polarToCartesian(cx, cy, innerR - flare, bodyStart);

  return [
    `M ${tip.x.toFixed(2)} ${tip.y.toFixed(2)}`,
    `L ${fOut.x.toFixed(2)} ${fOut.y.toFixed(2)}`,
    `L ${bOut.x.toFixed(2)} ${bOut.y.toFixed(2)}`,
    `A ${outerR.toFixed(2)} ${outerR.toFixed(2)} 0 ${largeArc} 1 ${eOut.x.toFixed(2)} ${eOut.y.toFixed(2)}`,
    `L ${eIn.x.toFixed(2)} ${eIn.y.toFixed(2)}`,
    `A ${innerR.toFixed(2)} ${innerR.toFixed(2)} 0 ${largeArc} 0 ${bIn.x.toFixed(2)} ${bIn.y.toFixed(2)}`,
    `L ${fIn.x.toFixed(2)} ${fIn.y.toFixed(2)}`,
    "Z",
  ].join(" ");
}

function selectMapEnzymes(
  construct: Construct,
  explicitEnzymes: string[] | undefined,
  maxEnzymes: number,
): CutSite[] {
  if (construct.sequence.length === 0) return [];
  if (explicitEnzymes && explicitEnzymes.length > 0) {
    return findRestrictionSites(construct, {
      enzymeNames: explicitEnzymes,
      includeBlocked: false,
      includeNicking: false,
    }).slice(0, maxEnzymes);
  }

  // Prefer common 6+ bp unique cutters for clean plasmid maps
  const uniqueSites = findRestrictionSites(construct, {
    uniqueOnly: true,
    includeBlocked: false,
    includeNicking: false,
  });

  const sixCutters = uniqueSites.filter((s) => s.recognitionSeq.length >= 6);
  const pool = sixCutters.length > 0 ? sixCutters : uniqueSites;

  // Spread selections evenly around the construct if > maxEnzymes
  if (pool.length <= maxEnzymes) return pool;
  const step = pool.length / maxEnzymes;
  const picked: CutSite[] = [];
  for (let i = 0; i < maxEnzymes; i++) {
    picked.push(pool[Math.floor(i * step)]);
  }
  return picked;
}

function enforceSvgPressFloors(
  svgMarkup: string,
  viewBoxWidth: number,
  widthMm: number,
  minFontPt?: number,
  minStrokePt?: number,
): string {
  if ((!minFontPt || minFontPt <= 0) && (!minStrokePt || minStrokePt <= 0)) {
    return svgMarkup;
  }
  const effectiveWidthMm = Math.min(widthMm, 85);
  const ptPerUnit = ((effectiveWidthMm * 72) / 25.4) / viewBoxWidth;
  if (!(ptPerUnit > 0)) return svgMarkup;

  let out = svgMarkup;
  if (minFontPt && minFontPt > 0) {
    const minFontUser = Math.ceil((minFontPt / ptPerUnit) * 10) / 10;
    out = out.replace(/font-size="([0-9]+(?:\.[0-9]+)?)"/g, (_m, raw: string) => {
      const val = Number.parseFloat(raw);
      return `font-size="${val < minFontUser ? minFontUser.toFixed(1) : raw}"`;
    });
  }
  if (minStrokePt && minStrokePt > 0) {
    const minStrokeUser = Math.ceil((minStrokePt / ptPerUnit) * 100) / 100;
    out = out.replace(/stroke-width="([0-9]+(?:\.[0-9]+)?)"/g, (_m, raw: string) => {
      const val = Number.parseFloat(raw);
      return `stroke-width="${val < minStrokeUser ? minStrokeUser.toFixed(2) : raw}"`;
    });
  }
  return out;
}

/**
 * Generate a publication-quality Circular Plasmid Map SVG with directional feature
 * arrows, radial de-colliding labels, restriction enzyme cut ticks, and dark/light theme.
 */
export function exportCircularMapSvg(
  construct: Construct,
  options: CircularMapSvgOptions = {},
): string {
  const width = options.width ?? 840;
  const height = options.height ?? 720;
  const widthMm = resolveDimensionMm(options.widthMm, width);
  const heightMm = resolveDimensionMm(options.heightMm, height);
  const themeKey: SvgTheme = options.theme ?? "light";
  const palette: SvgPalette = options.palette ?? "okabe-ito";
  const t = THEMES[themeKey];
  const fontSans = sanitizeSvgCssFont(options.fontSans ?? options.fontFamily, DEFAULT_FONT_SANS);
  const fontMono = sanitizeSvgCssFont(options.fontMono, DEFAULT_FONT_MONO);
  const showEnzymes = options.showEnzymes ?? true;
  const maxEnzymes = options.maxEnzymes ?? 14;
  const showTicks = options.showTicks ?? true;
  const showScaleBar = options.showScaleBar ?? true;

  const seqLen = Math.max(1, construct.sequence.length);
  const gc = gcContent(construct.sequence);

  const cx = width / 2;
  const cy = height / 2;
  const backboneR = Math.min(width, height) * 0.27;
  const trackHeight = 14;
  const trackGap = 4;

  const rootW = options.widthMm !== undefined ? `${widthMm}mm` : `${width}`;
  const rootH = options.heightMm !== undefined ? `${heightMm}mm` : `${height}`;
  const svg: string[] = [];
  svg.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${rootW}" height="${rootH}" data-theme="${themeKey}" data-osi-palette="${palette}" data-osi-width-mm="${widthMm}" data-osi-height-mm="${heightMm}">`,
  );
  svg.push(
    `  <style>text { font-family: ${fontSans}; } .mono { font-family: ${fontMono}; font-variant-numeric: tabular-nums; }</style>`,
  );
  svg.push(`  <rect width="${width}" height="${height}" fill="${t.bg}" />`);

  // Backbone ring
  svg.push(
    `  <g class="backbone">`,
    `    <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${backboneR.toFixed(1)}" fill="none" stroke="${t.backbone}" stroke-width="2.5" />`,
    `  </g>`,
  );

  // Coordinate ticks
  if (showTicks && construct.sequence.length > 0) {
    const tickStep = pickNiceStep(seqLen, 8);
    svg.push(`  <g class="ruler-ticks">`);
    for (let bp = 0; bp < seqLen; bp += tickStep) {
      const ang = bpToAngle(bp, seqLen);
      const pIn = polarToCartesian(cx, cy, backboneR - 7, ang);
      const pOut = polarToCartesian(cx, cy, backboneR, ang);
      const pLbl = polarToCartesian(cx, cy, backboneR - 18, ang);
      svg.push(
        `    <line x1="${pIn.x.toFixed(1)}" y1="${pIn.y.toFixed(1)}" x2="${pOut.x.toFixed(1)}" y2="${pOut.y.toFixed(1)}" stroke="${t.tick}" stroke-width="1.2" />`,
        `    <text class="mono" x="${pLbl.x.toFixed(1)}" y="${(pLbl.y + 3).toFixed(1)}" font-size="9.5" fill="${t.textSecondary}" text-anchor="middle">${bp === 0 ? "1" : bp}</text>`,
      );
    }
    svg.push(`  </g>`);
  }

  // Pack features onto non-overlapping radial tracks
  const featureSpans = construct.features
    .filter((f) => f.segments.length > 0)
    .map((f) => {
      const s = f.segments[0].start;
      const e = f.segments[f.segments.length - 1].end;
      const isCaret = e === s;
      const linearEnd = isCaret ? s + 1 : e > s ? e : seqLen + e;
      return { feature: f, start: s, end: linearEnd, isCaret };
    });

  const tracks = packTracks(featureSpans.map((fs) => ({ start: fs.start, end: fs.end })));
  const maxTrack = tracks.length > 0 ? Math.max(...tracks) : 0;
  const numTracks = maxTrack + 1;
  const maxRadialSpan = Math.min(width, height) * 0.14;
  const defaultTrackStep = trackHeight + trackGap;
  let effTrackHeight = trackHeight;
  let effTrackGap = trackGap;
  let clampedTrackCount = numTracks;
  if (numTracks * defaultTrackStep > maxRadialSpan) {
    clampedTrackCount = Math.min(numTracks, 8);
    const step = maxRadialSpan / clampedTrackCount;
    effTrackHeight = Math.max(4, Math.min(trackHeight, step * 0.78));
    effTrackGap = Math.max(1.5, step - effTrackHeight);
  }

  // Draw directional feature arcs
  interface LabelCandidate {
    kind: "feature" | "enzyme";
    text: string;
    color: string;
    angle: number;
    anchorR: number;
    y: number;
    side: "left" | "right";
    spanBp: number;
  }

  const labelCandidates: LabelCandidate[] = [];
  const usedFeatureIds = new Set<string>();

  svg.push(`  <g class="features">`);
  featureSpans.forEach((fs, idx) => {
    const f = fs.feature;
    const trackIdx = tracks[idx] % clampedTrackCount;
    const innerR = backboneR + 6 + trackIdx * (effTrackHeight + effTrackGap);
    const outerR = innerR + effTrackHeight;
    const startAng = bpToAngle(fs.start, seqLen);
    const endAng = bpToAngle(fs.end, seqLen);
    const fill = resolveFeatureFillColor(f, idx, palette);
    const bpStart = f.segments[0].start;
    const bpEnd = f.segments[f.segments.length - 1].end;
    const osiAttrs = buildFeatureOsiAttrs(f, idx, bpStart, bpEnd, usedFeatureIds);

    if (fs.isCaret) {
      const tip = polarToCartesian(cx, cy, innerR, startAng);
      const outCenter = polarToCartesian(cx, cy, outerR, startAng);
      const tx = -Math.sin(startAng);
      const ty = Math.cos(startAng);
      const hw = 3.5;
      const leftX = outCenter.x - tx * hw;
      const leftY = outCenter.y - ty * hw;
      const rightX = outCenter.x + tx * hw;
      const rightY = outCenter.y + ty * hw;
      const caretPath = `M ${tip.x.toFixed(2)} ${tip.y.toFixed(2)} L ${leftX.toFixed(2)} ${leftY.toFixed(2)} L ${rightX.toFixed(2)} ${rightY.toFixed(2)} Z`;

      svg.push(
        `    <path d="${caretPath}" data-caret="true" ${osiAttrs} fill="${escapeXml(fill)}" fill-opacity="0.92" stroke="${t.bg}" stroke-width="0.9"><title>${escapeXml(f.name)} (${fs.start}^${fs.start + 1})</title></path>`,
      );
    } else {
      const pathD = buildCircularArrowPath(cx, cy, innerR, outerR, startAng, endAng, f.strand);
      svg.push(
        `    <path d="${pathD}" ${osiAttrs} fill="${escapeXml(fill)}" fill-opacity="0.88" stroke="${t.bg}" stroke-width="0.9"><title>${escapeXml(f.name)} (${fs.start + 1}..${fs.end > seqLen ? fs.end - seqLen : fs.end})</title></path>`,
      );
    }

    const midAng = fs.isCaret ? startAng : (startAng + endAng) / 2;
    const side: "left" | "right" = Math.cos(midAng) >= 0 ? "right" : "left";
    const pt = polarToCartesian(cx, cy, outerR + 28, midAng);
    labelCandidates.push({
      kind: "feature",
      text: f.label ?? f.name,
      color: fill,
      angle: midAng,
      anchorR: outerR + 2,
      y: pt.y,
      side,
      spanBp: fs.end - fs.start,
    });
  });
  svg.push(`  </g>`);

  // Restriction enzyme cut ticks & labels
  const outerFeatureR = backboneR + 10 + clampedTrackCount * (effTrackHeight + effTrackGap);
  if (showEnzymes) {
    const sites = selectMapEnzymes(construct, options.enzymes, maxEnzymes);
    if (sites.length > 0) {
      svg.push(`  <g class="enzymes">`);
      for (const site of sites) {
        const ang = bpToAngle(site.topCut, seqLen);
        const p1 = polarToCartesian(cx, cy, backboneR - 2, ang);
        const p2 = polarToCartesian(cx, cy, outerFeatureR + 6, ang);
        svg.push(
          `    <line x1="${p1.x.toFixed(1)}" y1="${p1.y.toFixed(1)}" x2="${p2.x.toFixed(1)}" y2="${p2.y.toFixed(1)}" stroke="${t.enzymeTick}" stroke-width="1" stroke-dasharray="2,2" />`,
        );

        const side: "left" | "right" = Math.cos(ang) >= 0 ? "right" : "left";
        const pt = polarToCartesian(cx, cy, outerFeatureR + 28, ang);
        labelCandidates.push({
          kind: "enzyme",
          text: `${site.enzymeName} (${site.topCut + 1})`,
          color: t.enzymeText,
          angle: ang,
          anchorR: outerFeatureR + 6,
          y: pt.y,
          side,
          spanBp: 0,
        });
      }
      svg.push(`  </g>`);
    }
  }

  // De-collide radial labels independently on left & right halves (cap to fit cleanly in viewBox)
  const maxLabelsPerSide = Math.max(6, Math.floor((height - 60) / 17));
  const selectSideLabels = (side: "left" | "right") => {
    const sideAll = labelCandidates.filter((l) => l.side === side);
    if (sideAll.length <= maxLabelsPerSide) return sideAll;
    const enzymes = sideAll.filter((l) => l.kind === "enzyme").slice(0, maxLabelsPerSide);
    const featureBudget = Math.max(0, maxLabelsPerSide - enzymes.length);
    const features = sideAll
      .filter((l) => l.kind === "feature")
      .sort((a, b) => b.spanBp - a.spanBp)
      .slice(0, featureBudget);
    return [...enzymes, ...features];
  };

  const rightLabels = decollideVerticalLabels(
    selectSideLabels("right"),
    17,
    28,
    height - 32,
  );
  const leftLabels = decollideVerticalLabels(
    selectSideLabels("left"),
    17,
    28,
    height - 32,
  );

  const elbowR = outerFeatureR + 22;
  const rightLabelX = Math.min(width - 140, cx + elbowR + 26);
  const leftLabelX = Math.max(140, cx - elbowR - 26);

  svg.push(`  <g class="labels">`);
  for (const lbl of [...rightLabels, ...leftLabels]) {
    const pAnchor = polarToCartesian(cx, cy, lbl.anchorR, lbl.angle);
    const pElbow = polarToCartesian(cx, cy, elbowR, lbl.angle);
    const textX = lbl.side === "right" ? rightLabelX : leftLabelX;
    const elbowX = lbl.side === "right" ? textX - 8 : textX + 8;
    const anchorAlign = lbl.side === "right" ? "start" : "end";
    const fontWeight = lbl.kind === "feature" ? "600" : "500";
    const fontSize = lbl.kind === "feature" ? "11.5" : "10.5";
    const textFill = lbl.kind === "feature" ? t.textPrimary : t.enzymeText;

    svg.push(
      `    <polyline points="${pAnchor.x.toFixed(1)},${pAnchor.y.toFixed(1)} ${pElbow.x.toFixed(1)},${pElbow.y.toFixed(1)} ${elbowX.toFixed(1)},${lbl.adjustedY.toFixed(1)}" fill="none" stroke="${t.leader}" stroke-width="0.9" />`,
    );
    if (lbl.kind === "feature") {
      const dotX = lbl.side === "right" ? textX - 5 : textX + 5;
      svg.push(
        `    <circle cx="${dotX.toFixed(1)}" cy="${lbl.adjustedY.toFixed(1)}" r="2.8" fill="${escapeXml(lbl.color)}" />`,
      );
    }
    svg.push(
      `    <text${lbl.kind === "enzyme" ? ' class="mono"' : ""} x="${(lbl.side === "right" ? textX + 2 : textX - 2).toFixed(1)}" y="${(lbl.adjustedY + 3.5).toFixed(1)}" font-size="${fontSize}" font-weight="${fontWeight}" fill="${textFill}" text-anchor="${anchorAlign}">${escapeXml(lbl.text)}</text>`,
    );
  }
  svg.push(`  </g>`);

  // Center title block
  svg.push(
    `  <g class="center-title">`,
    `    <text x="${cx.toFixed(1)}" y="${(cy - 10).toFixed(1)}" font-size="18" font-weight="700" fill="${t.textPrimary}" text-anchor="middle">${escapeXml(construct.name)}</text>`,
    `    <text class="mono" x="${cx.toFixed(1)}" y="${(cy + 12).toFixed(1)}" font-size="13" font-weight="500" fill="${t.textSecondary}" text-anchor="middle">${escapeXml(fmtBp(construct.sequence.length))}</text>`,
    `    <text class="mono" x="${cx.toFixed(1)}" y="${(cy + 30).toFixed(1)}" font-size="10.5" fill="${t.textSecondary}" text-anchor="middle">${escapeXml(construct.topology)} · ${gc.toFixed(1)}% GC</text>`,
    `  </g>`,
  );

  // Scale bar (bottom right)
  if (showScaleBar) {
    const scaleBp = pickNiceStep(seqLen, 6);
    const barW = 84;
    const bx = width - barW - 24;
    const by = height - 22;
    svg.push(
      `  <g class="scale-bar">`,
      `    <line x1="${bx}" y1="${by}" x2="${bx + barW}" y2="${by}" stroke="${t.textSecondary}" stroke-width="2" />`,
      `    <line x1="${bx}" y1="${by - 4}" x2="${bx}" y2="${by + 4}" stroke="${t.textSecondary}" stroke-width="1.5" />`,
      `    <line x1="${bx + barW}" y1="${by - 4}" x2="${bx + barW}" y2="${by + 4}" stroke="${t.textSecondary}" stroke-width="1.5" />`,
      `    <text class="mono" x="${(bx + barW / 2).toFixed(1)}" y="${by - 6}" font-size="10" fill="${t.textSecondary}" text-anchor="middle">Tick: ${escapeXml(fmtBp(scaleBp))}</text>`,
      `  </g>`,
    );
  }

  svg.push(`</svg>`);
  return enforceSvgPressFloors(
    svg.join("\n"),
    width,
    widthMm,
    options.minFontPt,
    options.minStrokePt,
  );
}

/**
 * Generate a publication-quality Linear Construct Map SVG with directional feature
 * arrows, non-overlapping lanes, restriction cut ticks, bp ruler, and scale bar.
 */
export function exportLinearMapSvg(
  construct: Construct,
  options: LinearMapSvgOptions = {},
): string {
  const width = options.width ?? 920;
  const themeKey: SvgTheme = options.theme ?? "light";
  const palette: SvgPalette = options.palette ?? "okabe-ito";
  const t = THEMES[themeKey];
  const fontSans = sanitizeSvgCssFont(options.fontSans ?? options.fontFamily, DEFAULT_FONT_SANS);
  const fontMono = sanitizeSvgCssFont(options.fontMono, DEFAULT_FONT_MONO);
  const showEnzymes = options.showEnzymes ?? true;
  const maxEnzymes = options.maxEnzymes ?? 16;
  const showScaleBar = options.showScaleBar ?? true;

  const seqLen = Math.max(1, construct.sequence.length);
  const gc = gcContent(construct.sequence);
  const padX = 48;
  const plotW = width - padX * 2;
  const bpToX = (bp: number) => padX + (bp / seqLen) * plotW;

  interface LinearFeatureSpan {
    feature: Feature;
    start: number;
    end: number;
    origStart: number;
    origEnd: number;
    isCaret?: boolean;
    wrappedPart?: "tail" | "head";
  }

  const featureItems: LinearFeatureSpan[] = [];
  for (const f of construct.features) {
    if (f.segments.length === 0) continue;
    const firstStart = Math.max(0, Math.min(seqLen - 1, f.segments[0].start));
    const lastEnd = Math.max(0, Math.min(seqLen, f.segments[f.segments.length - 1].end));
    const isCaret = f.segments.length === 1 && f.segments[0].start === f.segments[0].end;
    if (isCaret) {
      featureItems.push({
        feature: f,
        start: firstStart,
        end: Math.min(seqLen, firstStart + 1),
        origStart: firstStart,
        origEnd: firstStart,
        isCaret: true,
      });
    } else if (firstStart > lastEnd && lastEnd > 0) {
      // Origin-wrapping feature: split into tail [firstStart..seqLen] and head [0..lastEnd]
      featureItems.push({
        feature: f,
        start: firstStart,
        end: seqLen,
        origStart: firstStart,
        origEnd: lastEnd,
        wrappedPart: "tail",
      });
      featureItems.push({
        feature: f,
        start: 0,
        end: lastEnd,
        origStart: firstStart,
        origEnd: lastEnd,
        wrappedPart: "head",
      });
    } else {
      const clampedEnd = Math.max(firstStart + 1, lastEnd);
      featureItems.push({
        feature: f,
        start: firstStart,
        end: clampedEnd,
        origStart: firstStart,
        origEnd: clampedEnd,
      });
    }
  }

  const tracks = packTracks(featureItems.map((fi) => ({ start: fi.start, end: fi.end })));
  const numTracks = tracks.length > 0 ? Math.max(...tracks) + 1 : 1;

  const headerH = 54;
  const enzymeZoneH = showEnzymes ? 54 : 16;
  const backboneY = headerH + enzymeZoneH;
  const trackH = 22;
  const trackGap = 8;
  const featuresTopY = backboneY + 26;
  const autoHeight = featuresTopY + numTracks * (trackH + trackGap) + 46;
  const height = options.height ?? Math.max(240, autoHeight);
  const widthMm = resolveDimensionMm(options.widthMm, width);
  const heightMm = resolveDimensionMm(options.heightMm, height);

  const rootW = options.widthMm !== undefined ? `${widthMm}mm` : `${width}`;
  const rootH = options.heightMm !== undefined ? `${heightMm}mm` : `${height}`;
  const svg: string[] = [];
  svg.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${rootW}" height="${rootH}" data-theme="${themeKey}" data-osi-palette="${palette}" data-osi-width-mm="${widthMm}" data-osi-height-mm="${heightMm}">`,
  );
  svg.push(`  <style>text { font-family: ${fontSans}; } .mono { font-family: ${fontMono}; font-variant-numeric: tabular-nums; }</style>`);
  svg.push(`  <rect width="${width}" height="${height}" fill="${t.bg}" />`);

  // Header
  svg.push(
    `  <g class="header">`,
    `    <text x="${padX}" y="28" font-size="16" font-weight="700" fill="${t.textPrimary}">${escapeXml(construct.name)}</text>`,
    `    <text class="mono" x="${width - padX}" y="28" font-size="11.5" fill="${t.textSecondary}" text-anchor="end">${escapeXml(fmtBp(construct.sequence.length))} · ${escapeXml(construct.topology)} · ${gc.toFixed(1)}% GC</text>`,
    `  </g>`,
  );

  // Backbone bar & coordinate ruler
  const tickStep = pickNiceStep(seqLen, 10);
  svg.push(
    `  <g class="backbone">`,
    `    <line x1="${padX}" y1="${backboneY}" x2="${padX + plotW}" y2="${backboneY}" stroke="${t.backbone}" stroke-width="3" stroke-linecap="round" />`,
  );
  for (let bp = 0; bp <= seqLen; bp += tickStep) {
    const x = bpToX(bp);
    svg.push(
      `    <line x1="${x.toFixed(1)}" y1="${backboneY}" x2="${x.toFixed(1)}" y2="${backboneY + 6}" stroke="${t.tick}" stroke-width="1.2" />`,
      `    <text class="mono" x="${x.toFixed(1)}" y="${backboneY + 18}" font-size="9.5" fill="${t.textSecondary}" text-anchor="middle">${bp === 0 ? "1" : bp}</text>`,
    );
  }
  svg.push(`  </g>`);

  // Restriction enzyme cut ticks above backbone (staggered rows to avoid overlap)
  if (showEnzymes) {
    const sites = selectMapEnzymes(construct, options.enzymes, maxEnzymes);
    if (sites.length > 0) {
      svg.push(`  <g class="enzymes">`);
      const lastXByRow = [-999, -999, -999];
      for (const site of sites) {
        const x = bpToX(site.topCut);
        let row = 0;
        for (let r = 0; r < lastXByRow.length; r++) {
          if (x - lastXByRow[r] >= 78) {
            row = r;
            break;
          }
          row = r;
        }
        lastXByRow[row] = x;
        const labelY = backboneY - 12 - row * 14;
        svg.push(
          `    <line x1="${x.toFixed(1)}" y1="${backboneY}" x2="${x.toFixed(1)}" y2="${labelY + 3}" stroke="${t.enzymeTick}" stroke-width="1" />`,
          `    <text class="mono" x="${x.toFixed(1)}" y="${labelY}" font-size="10" font-weight="500" fill="${t.enzymeText}" text-anchor="middle">${escapeXml(site.enzymeName)} (${site.topCut + 1})</text>`,
        );
      }
      svg.push(`  </g>`);
    }
  }

  // Directional feature arrows
  const usedFeatureIds = new Set<string>();
  svg.push(`  <g class="features">`);
  featureItems.forEach((fi, idx) => {
    const f = fi.feature;
    const x1 = bpToX(fi.start);
    const x2 = bpToX(fi.end);
    const w = Math.max(4, x2 - x1);
    const y = featuresTopY + tracks[idx] * (trackH + trackGap);
    const h = trackH;
    const headW = Math.min(11, w * 0.35);
    const fill = resolveFeatureFillColor(f, idx, palette);
    const osiAttrs = buildFeatureOsiAttrs(f, idx, fi.origStart, fi.origEnd, usedFeatureIds);

    const drawForwardTip = f.strand === 1 && fi.wrappedPart !== "tail";
    const drawReverseTip = f.strand === -1 && fi.wrappedPart !== "head";

    let points: string;
    if (drawForwardTip) {
      points = [
        `${x1.toFixed(1)},${y}`,
        `${(x1 + w - headW).toFixed(1)},${y}`,
        `${(x1 + w).toFixed(1)},${(y + h / 2).toFixed(1)}`,
        `${(x1 + w - headW).toFixed(1)},${y + h}`,
        `${x1.toFixed(1)},${y + h}`,
      ].join(" ");
    } else if (drawReverseTip) {
      points = [
        `${(x1 + headW).toFixed(1)},${y}`,
        `${(x1 + w).toFixed(1)},${y}`,
        `${(x1 + w).toFixed(1)},${y + h}`,
        `${(x1 + headW).toFixed(1)},${y + h}`,
        `${x1.toFixed(1)},${(y + h / 2).toFixed(1)}`,
      ].join(" ");
    } else {
      points = [
        `${x1.toFixed(1)},${y}`,
        `${(x1 + w).toFixed(1)},${y}`,
        `${(x1 + w).toFixed(1)},${y + h}`,
        `${x1.toFixed(1)},${y + h}`,
      ].join(" ");
    }

    const label = f.label ?? f.name;
    const fitsInside = w >= label.length * 6.4 + 14;
    const titleCoords = fi.isCaret
      ? `${fi.origStart}^${fi.origStart + 1}`
      : fi.wrappedPart
        ? `${fi.origStart + 1}..${fi.origEnd} (wraps origin)`
        : `${fi.start + 1}..${fi.end}`;
    const insideTextFill = fill.toUpperCase() === "#F0E442" ? "#0F172A" : "#FFFFFF";

    svg.push(
      `    <g class="feature-item" ${osiAttrs}>`,
      `      <polygon points="${points}" fill="${escapeXml(fill)}" fill-opacity="0.88" stroke="${t.bg}" stroke-width="0.8"><title>${escapeXml(label)} (${titleCoords})</title></polygon>`,
    );

    if (fitsInside) {
      svg.push(
        `      <text x="${(x1 + w / 2).toFixed(1)}" y="${(y + h / 2 + 3.5).toFixed(1)}" font-size="10.5" font-weight="600" fill="${insideTextFill}" text-anchor="middle">${escapeXml(label)}</text>`,
      );
    } else {
      const labelX = x1 + w + 5 < width - padX - 40 ? x1 + w + 5 : Math.max(padX, x1 - 5);
      const anchor = x1 + w + 5 < width - padX - 40 ? "start" : "end";
      svg.push(
        `      <text x="${labelX.toFixed(1)}" y="${(y + h / 2 + 3.5).toFixed(1)}" font-size="10.5" font-weight="600" fill="${t.textPrimary}" text-anchor="${anchor}">${escapeXml(label)}</text>`,
      );
    }
    svg.push(`    </g>`);
  });
  svg.push(`  </g>`);

  // Scale bar
  if (showScaleBar) {
    const scaleBp = pickNiceStep(seqLen, 6);
    const barW = Math.max(36, Math.min(180, (scaleBp / seqLen) * plotW));
    const bx = width - padX - barW;
    const by = height - 18;
    svg.push(
      `  <g class="scale-bar">`,
      `    <line x1="${bx.toFixed(1)}" y1="${by}" x2="${(bx + barW).toFixed(1)}" y2="${by}" stroke="${t.textSecondary}" stroke-width="2" />`,
      `    <line x1="${bx.toFixed(1)}" y1="${by - 4}" x2="${bx.toFixed(1)}" y2="${by + 4}" stroke="${t.textSecondary}" stroke-width="1.5" />`,
      `    <line x1="${(bx + barW).toFixed(1)}" y1="${by - 4}" x2="${(bx + barW).toFixed(1)}" y2="${by + 4}" stroke="${t.textSecondary}" stroke-width="1.5" />`,
      `    <text class="mono" x="${(bx + barW / 2).toFixed(1)}" y="${by - 6}" font-size="10" fill="${t.textSecondary}" text-anchor="middle">${escapeXml(fmtBp(scaleBp))}</text>`,
      `  </g>`,
    );
  }

  svg.push(`</svg>`);
  return enforceSvgPressFloors(
    svg.join("\n"),
    width,
    widthMm,
    options.minFontPt,
    options.minStrokePt,
  );
}

/**
 * Generate a publication-quality Virtual Agarose Gel Electrophoresis SVG
 * supporting Dark UV transilluminator glow and Light print themes.
 */
export function exportGelSvg(
  gel: GelSimulationResult,
  options: GelSvgOptions = {},
): string {
  const themeKey: SvgTheme = options.theme ?? "dark";
  const t = THEMES[themeKey];
  const fontSans = sanitizeSvgCssFont(options.fontSans ?? options.fontFamily, DEFAULT_FONT_SANS);
  const fontMono = sanitizeSvgCssFont(options.fontMono, DEFAULT_FONT_MONO);
  const showLadderLabels = options.showLadderLabels ?? true;

  const laneCount = Math.max(1, gel.lanes.length);
  const leftMargin = showLadderLabels ? 86 : 30;
  const rightMargin = 28;
  const laneSpacing = 74;
  const width = options.width ?? Math.max(420, leftMargin + rightMargin + laneCount * laneSpacing);
  const height = options.height ?? 460;

  const headerY = 28;
  const gelTop = 64;
  const gelBottom = height - 38;
  const gelLeft = leftMargin;
  const gelRight = width - rightMargin;
  const gelW = gelRight - gelLeft;
  const gelH = gelBottom - gelTop;

  const wellY = gelTop + 14;
  const migrationTop = wellY + 18;
  const migrationH = gelBottom - migrationTop - 16;

  const svg: string[] = [];
  svg.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-theme="${themeKey}">`,
  );
  svg.push(`  <style>text { font-family: ${fontSans}; } .mono { font-family: ${fontMono}; font-variant-numeric: tabular-nums; }</style>`);
  // Outer canvas & gel slab (uses pure vector halo instead of <filter> for strict osi-core SVG firewall compatibility)
  if (themeKey === "dark") {
    svg.push(`  <defs><g id="gel-glow" /></defs>`);
  }
  svg.push(`  <rect width="${width}" height="${height}" fill="${t.bg}" />`);
  svg.push(
    `  <text x="${gelLeft}" y="${headerY}" font-size="14" font-weight="700" fill="${t.textPrimary}">${escapeXml(options.title ?? "Virtual Agarose Gel Electrophoresis")}</text>`,
    `  <text class="mono" x="${gelRight}" y="${headerY}" font-size="11" fill="${t.textSecondary}" text-anchor="end">${gel.agarosePercent.toFixed(1)}% agarose · ${gel.voltageV} V · ${gel.runTimeMin} min</text>`,
  );
  svg.push(
    `  <rect x="${gelLeft}" y="${gelTop}" width="${gelW}" height="${gelH}" rx="6" fill="${t.gelBg}" stroke="${t.gelBorder}" stroke-width="1.5" />`,
  );

  const slotW = gelW / laneCount;
  const bandW = Math.min(44, slotW * 0.62);

  // Render lanes, wells, and DNA bands
  gel.lanes.forEach((lane, laneIdx) => {
    const cx = gelLeft + slotW * (laneIdx + 0.5);
    const wellX = cx - bandW / 2;

    svg.push(`  <g class="gel-lane" data-lane="${escapeXml(lane.id)}">`);
    svg.push(
      `    <text x="${cx.toFixed(1)}" y="${gelTop - 8}" font-size="10.5" font-weight="600" fill="${t.textPrimary}" text-anchor="middle">${escapeXml(lane.label)}</text>`,
      `    <rect x="${wellX.toFixed(1)}" y="${wellY}" width="${bandW.toFixed(1)}" height="7" rx="1.5" fill="${t.wellFill}" />`,
    );

    for (const band of lane.bands) {
      const y = migrationTop + band.relativeMigration * migrationH;
      const bandH = band.isReferenceBand ? 4.4 : 3.0;
      const opacity = Math.max(0.2, Math.min(1.0, band.intensity));
      const fill = band.isReferenceBand ? t.refBandColor : t.bandColor;

      if (themeKey === "dark") {
        const haloPadX = 1.6;
        const haloPadY = 2.0;
        const haloOpacity = Math.min(0.32, opacity * 0.28);
        svg.push(
          `    <g class="gel-glow" data-effect="gel-glow"><rect x="${(wellX - haloPadX).toFixed(1)}" y="${(y - bandH / 2 - haloPadY).toFixed(1)}" width="${(bandW + haloPadX * 2).toFixed(1)}" height="${(bandH + haloPadY * 2).toFixed(1)}" rx="2.4" fill="${fill}" fill-opacity="${haloOpacity.toFixed(2)}" /></g>`,
        );
      }

      svg.push(
        `    <rect x="${wellX.toFixed(1)}" y="${(y - bandH / 2).toFixed(1)}" width="${bandW.toFixed(1)}" height="${bandH}" rx="1.2" fill="${fill}" fill-opacity="${opacity.toFixed(2)}"><title>${escapeXml(band.label ?? fmtBp(band.sizeBp))} (${band.sizeBp} bp)</title></rect>`,
      );
    }
    svg.push(`  </g>`);
  });

  // Left-side de-collided ladder size labels
  if (showLadderLabels) {
    const ladderLane = gel.lanes.find((l) => l.kind === "ladder");
    if (ladderLane && ladderLane.bands.length > 0) {
      const rawLabels = ladderLane.bands.map((b) => ({
        text: b.label ?? fmtBp(b.sizeBp),
        y: migrationTop + b.relativeMigration * migrationH,
        isRef: Boolean(b.isReferenceBand),
      }));
      const placed = decollideVerticalLabels(rawLabels, 13, migrationTop, gelBottom - 8);
      svg.push(`  <g class="ladder-labels">`);
      for (const lbl of placed) {
        svg.push(
          `    <line x1="${(gelLeft - 6).toFixed(1)}" y1="${lbl.adjustedY.toFixed(1)}" x2="${gelLeft}" y2="${lbl.y.toFixed(1)}" stroke="${t.tick}" stroke-width="0.8" />`,
          `    <text class="mono" x="${(gelLeft - 9).toFixed(1)}" y="${(lbl.adjustedY + 3.2).toFixed(1)}" font-size="${lbl.isRef ? "10" : "9"}" font-weight="${lbl.isRef ? "700" : "400"}" fill="${lbl.isRef ? t.textPrimary : t.textSecondary}" text-anchor="end">${escapeXml(lbl.text)}</text>`,
        );
      }
      svg.push(`  </g>`);
    }
  }

  // Footer
  svg.push(
    `  <text x="${gelLeft}" y="${height - 14}" font-size="10" fill="${t.textSecondary}">Ladder: ${escapeXml(gel.ladderId)} · ${gel.lanes.length} lane${gel.lanes.length === 1 ? "" : "s"}</text>`,
  );

  svg.push(`</svg>`);
  return svg.join("\n");
}
