/**
 * Pure-TypeScript utilities for pStash sequence & trace codecs.
 * Zero Node-only imports: runs identically in Web Workers, Tauri, CLI, and MCP.
 */

import type {
  Construct,
  FeatureSegment,
  FeatureType,
  MoleculeType,
  SourceFormat,
  Strand,
  Topology,
} from "../types/construct";

declare module "../types/construct" {
  interface ConstructMetadata {
    /** Format-specific preserved metadata fields (e.g., GenBank headers, SnapGene comments). */
    customFields?: Record<string, string>;
  }
}

const _textEncoder =
  typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
const _textDecoder =
  typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8", { fatal: false }) : null;
const _utf8FatalDecoder =
  typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8", { fatal: true }) : null;
const _win1252Decoder =
  typeof TextDecoder !== "undefined"
    ? (() => {
        try {
          return new TextDecoder("windows-1252");
        } catch {
          return null;
        }
      })()
    : null;

/** Encode a JS string into UTF-8 bytes without Node dependencies. */
export function encodeUtf8(str: string): Uint8Array {
  if (_textEncoder) {
    return _textEncoder.encode(str);
  }
  const out: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let codePoint = str.charCodeAt(i);
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(++i);
      codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
    }
    if (codePoint < 0x80) {
      out.push(codePoint);
    } else if (codePoint < 0x800) {
      out.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint < 0x10000) {
      out.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f)
      );
    } else {
      out.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f)
      );
    }
  }
  return new Uint8Array(out);
}

/** Decode UTF-8 bytes into a JS string without Node dependencies. */
export function decodeUtf8(bytes: Uint8Array): string {
  if (_textDecoder) {
    return _textDecoder.decode(bytes);
  }
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++];
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      out += String.fromCharCode(
        ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f)
      );
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      const cp =
        (((b0 & 0x07) << 18) |
          ((b1 & 0x3f) << 12) |
          ((b2 & 0x3f) << 6) |
          (b3 & 0x3f)) -
        0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += "\uFFFD";
    }
  }
  return out;
}

/** Decode ASCII/Latin-1 bytes directly into a string (1 byte = 1 code unit). */
export function decodeLatin1(bytes: Uint8Array, start = 0, end = bytes.length): string {
  let out = "";
  const clampedEnd = Math.min(end, bytes.length);
  for (let i = start; i < clampedEnd; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

/** Convert Uint8Array | ArrayBuffer | string to Uint8Array. */
export function toUint8Array(input: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof input === "string") {
    return encodeUtf8(input);
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  return new Uint8Array(input);
}

/** Strict UTF-8 check/decode for environments without TextDecoder. */
function decodeUtf8StrictFallback(bytes: Uint8Array): string | null {
  let out = "";
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i >= bytes.length) return null;
      const b1 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80) return null;
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) return null;
      out += String.fromCharCode(cp);
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 1 >= bytes.length) return null;
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return null;
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return null;
      out += String.fromCharCode(cp);
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 2 >= bytes.length) return null;
      const b1 = bytes[i++];
      const b2 = bytes[i++];
      const b3 = bytes[i++];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null;
      const cp =
        ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) return null;
      const adj = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
    } else {
      return null;
    }
  }
  return out;
}

/**
 * Convert Uint8Array | ArrayBuffer | string to text.
 * Tries fatal UTF-8 first and falls back to Windows-1252 / Latin-1 on invalid UTF-8 bytes,
 * stripping any leading UTF-8 BOM.
 */
export function toText(input: Uint8Array | ArrayBuffer | string): string {
  let str: string;
  if (typeof input === "string") {
    str = input;
  } else {
    const bytes = toUint8Array(input);
    if (_utf8FatalDecoder) {
      try {
        str = _utf8FatalDecoder.decode(bytes);
      } catch {
        str = _win1252Decoder ? _win1252Decoder.decode(bytes) : decodeLatin1(bytes);
      }
    } else {
      str = decodeUtf8StrictFallback(bytes) ?? decodeLatin1(bytes);
    }
  }
  return str.charCodeAt(0) === 0xfeff ? str.slice(1) : str;
}

const B64_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < B64_CHARS.length; i++) {
  B64_LOOKUP[B64_CHARS.charCodeAt(i)] = i;
}

/** Pure-TS Base64 encoder. */
export function bytesToBase64(bytes: Uint8Array): string {
  let result = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    result += B64_CHARS[(triplet >> 18) & 63];
    result += B64_CHARS[(triplet >> 12) & 63];
    result += has1 ? B64_CHARS[(triplet >> 6) & 63] : "=";
    result += has2 ? B64_CHARS[triplet & 63] : "=";
  }
  return result;
}

/** Pure-TS Base64 decoder. */
export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[\r\n\s]/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  let pad = 0;
  if (clean.endsWith("==")) pad = 2;
  else if (clean.endsWith("=")) pad = 1;
  const outLen = Math.floor((clean.length * 3) / 4) - pad;
  const out = new Uint8Array(Math.max(0, outLen));
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)] ?? 0;
    const c1 = B64_LOOKUP[clean.charCodeAt(i + 1)] ?? 0;
    const c2 = clean[i + 2] === "=" ? 0 : (B64_LOOKUP[clean.charCodeAt(i + 2)] ?? 0);
    const c3 = clean[i + 3] === "=" ? 0 : (B64_LOOKUP[clean.charCodeAt(i + 3)] ?? 0);
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (p < out.length) out[p++] = (triplet >> 16) & 0xff;
    if (p < out.length) out[p++] = (triplet >> 8) & 0xff;
    if (p < out.length) out[p++] = triplet & 0xff;
  }
  return out;
}

/** Concatenate multiple Uint8Arrays into a single buffer. */
export function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

const DNA_COMPLEMENT: Record<string, string> = {
  A: "T",
  T: "A",
  G: "C",
  C: "G",
  U: "A",
  R: "Y",
  Y: "R",
  S: "S",
  W: "W",
  K: "M",
  M: "K",
  B: "V",
  V: "B",
  D: "H",
  H: "D",
  N: "N",
  a: "t",
  t: "a",
  g: "c",
  c: "g",
  u: "a",
  r: "y",
  y: "r",
  s: "s",
  w: "w",
  k: "m",
  m: "k",
  b: "v",
  v: "b",
  d: "h",
  h: "d",
  n: "n",
};

/** Compute reverse complement of a DNA or RNA sequence. */
export function reverseComplement(seq: string, isRna = false): string {
  let out = "";
  for (let i = seq.length - 1; i >= 0; i--) {
    const ch = seq[i];
    let comp = DNA_COMPLEMENT[ch] ?? ch;
    if (isRna && (comp === "T" || comp === "t")) {
      comp = comp === "T" ? "U" : "u";
    }
    out += comp;
  }
  return out;
}

/** Auto-detect whether an uppercase sequence string is dsDNA, RNA, or protein. */
export function detectMoleculeType(seq: string): MoleculeType {
  const clean = seq.replace(/[^A-Za-z*]/g, "").toUpperCase();
  if (clean.length === 0) return "dsDNA";

  // Protein-exclusive amino acid letters (including pyrrolysine 'O'; never valid IUPAC DNA/RNA codes)
  const proteinOnly = /[EFILOPQZJ*]/;
  if (proteinOnly.test(clean)) {
    return "protein";
  }

  let uCount = 0;
  let tCount = 0;
  let coreNuc = 0;
  let iupacNuc = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === "U") {
      uCount++;
      coreNuc++;
      iupacNuc++;
    } else if (c === "T") {
      tCount++;
      coreNuc++;
      iupacNuc++;
    } else if (c === "A" || c === "C" || c === "G" || c === "N") {
      coreNuc++;
      iupacNuc++;
    } else if (
      c === "R" ||
      c === "Y" ||
      c === "S" ||
      c === "W" ||
      c === "K" ||
      c === "M" ||
      c === "B" ||
      c === "D" ||
      c === "H" ||
      c === "V"
    ) {
      iupacNuc++;
    }
  }

  if (iupacNuc / clean.length < 0.75 || coreNuc === 0) {
    return "protein";
  }
  if (uCount > 0 && uCount >= tCount) {
    return "RNA";
  }
  return "dsDNA";
}

/** Semantic default feature color palette for pStash. */
export const FEATURE_COLOR_PALETTE: Record<FeatureType, string> = {
  promoter: "#F59E0B",
  enhancer: "#D97706",
  RBS: "#EAB308",
  operator: "#F97316",
  CDS: "#6366F1",
  gene: "#4F46E5",
  terminator: "#F43F5E",
  polyA_signal: "#E11D48",
  rep_origin: "#A855F7",
  resistance: "#10B981",
  tag: "#14B8A6",
  signal_peptide: "#0EA5E9",
  linker: "#94A3B8",
  reporter: "#06B6D4",
  misc_feature: "#64748B",
  misc_binding: "#84CC16",
  protein_bind: "#84CC16",
  primer_bind: "#14B8A6",
  gRNA: "#EC4899",
  sgRNA_scaffold: "#06B6D4",
  MCS: "#EC4899",
  LTR: "#8B5CF6",
  intron: "#CBD5E1",
  exon: "#3B82F6",
  ncRNA: "#2DD4BF",
  regulatory: "#FB923C",
  oriT: "#C084FC",
  recombination_site: "#F472B6",
  source: "#94A3B8",
};

/**
 * Comprehensive X11 / Tcl/Tk named color lookup table (lowercase keys -> #RRGGBB).
 * Covers standard ApE (`Default_Features.txt`, `/ApEinfo_fwdcolor`) and CSS/Tk color names.
 */
export const TK_NAMED_COLORS: Record<string, string> = {
  red: "#FF0000",
  green: "#008000",
  blue: "#0000FF",
  yellow: "#FFFF00",
  cyan: "#00FFFF",
  magenta: "#FF00FF",
  orange: "#FFA500",
  purple: "#800080",
  pink: "#FFC0CB",
  white: "#FFFFFF",
  black: "#000000",
  gray: "#808080",
  grey: "#808080",
  lightgray: "#D3D3D3",
  lightgrey: "#D3D3D3",
  darkgray: "#A9A9A9",
  darkgrey: "#A9A9A9",
  dimgray: "#696969",
  silver: "#C0C0C0",
  maroon: "#800000",
  olive: "#808000",
  lime: "#00FF00",
  limegreen: "#32CD32",
  aqua: "#00FFFF",
  teal: "#008080",
  navy: "#000080",
  fuchsia: "#FF00FF",
  violet: "#EE82EE",
  indigo: "#4B0082",
  gold: "#FFD700",
  goldenrod: "#DAA520",
  brown: "#A52A2A",
  coral: "#FF7F50",
  salmon: "#FA8072",
  lightsalmon: "#FFA07A",
  darksalmon: "#E9967A",
  crimson: "#DC143C",
  tomato: "#FF6347",
  orangered: "#FF4500",
  darkorange: "#FF8C00",
  hotpink: "#FF69B4",
  deeppink: "#FF1493",
  lightpink: "#FFB6C1",
  palevioletred: "#DB7093",
  mediumvioletred: "#C71585",
  lavender: "#E6E6FA",
  thistle: "#D8BFD8",
  plum: "#DDA0DD",
  orchid: "#DA70D6",
  mediumorchid: "#BA55D3",
  mediumpurple: "#9370DB",
  blueviolet: "#8A2BE2",
  darkviolet: "#9400D3",
  darkorchid: "#9932CC",
  darkmagenta: "#8B008B",
  slateblue: "#6A5ACD",
  darkslateblue: "#483D8B",
  mediumslateblue: "#7B68EE",
  greenyellow: "#ADFF2F",
  chartreuse: "#7FFF00",
  lawngreen: "#7CFC00",
  lightgreen: "#90EE90",
  palegreen: "#98FB98",
  mediumspringgreen: "#00FA9A",
  springgreen: "#00FF7F",
  mediumseagreen: "#3CB371",
  seagreen: "#2E8B57",
  forestgreen: "#228B22",
  darkgreen: "#006400",
  yellowgreen: "#9ACD32",
  olivedrab: "#6B8E23",
  darkolivegreen: "#556B2F",
  mediumaquamarine: "#66CDAA",
  darkseagreen: "#8FBC8F",
  lightseagreen: "#20B2AA",
  darkcyan: "#008B8B",
  lightcyan: "#E0FFFF",
  paleturquoise: "#AFEEEE",
  aquamarine: "#7FFFD4",
  turquoise: "#40E0D0",
  mediumturquoise: "#48D1CC",
  darkturquoise: "#00CED1",
  cadetblue: "#5F9EA0",
  steelblue: "#4682B4",
  lightsteelblue: "#B0C4DE",
  powderblue: "#B0E0E6",
  lightblue: "#ADD8E6",
  skyblue: "#87CEEB",
  lightskyblue: "#87CEFA",
  deepskyblue: "#00BFFF",
  dodgerblue: "#1E90FF",
  cornflowerblue: "#6495ED",
  royalblue: "#4169E1",
  mediumblue: "#0000CD",
  darkblue: "#00008B",
  midnightblue: "#191970",
  cornsilk: "#FFF8DC",
  blanchedalmond: "#FFEBCD",
  bisque: "#FFE4C4",
  navajowhite: "#FFDEAD",
  wheat: "#F5DEB3",
  burlywood: "#DEB887",
  tan: "#D2B48C",
  rosybrown: "#BC8F8F",
  sandybrown: "#F4A460",
  darkgoldenrod: "#B8860B",
  peru: "#CD853F",
  chocolate: "#D2691E",
  saddlebrown: "#8B4513",
  sienna: "#A0522D",
  khaki: "#F0E68C",
  darkkhaki: "#BDB76B",
  lightyellow: "#FFFFE0",
  lemonchiffon: "#FFFACD",
  papayawhip: "#FFEFD5",
  moccasin: "#FFE4B5",
  peachpuff: "#FFDAB9",
  palegoldenrod: "#EEE8AA",
  beige: "#F5F5DC",
  ivory: "#FFFFF0",
  linen: "#FAF0E6",
  mistyrose: "#FFE4E1",
  mintcream: "#F5FFFA",
  aliceblue: "#F0F8FF",
  azure: "#F0FFFF",
  honeydew: "#F0FFF0",
  seashell: "#FFF5EE",
  snow: "#FFFAFA",
  whitesmoke: "#F5F5F5",
  gainsboro: "#DCDCDC",
  slategray: "#708090",
  slategrey: "#708090",
  lightslategray: "#778899",
  darkslategray: "#2F4F4F",
  darkred: "#8B0000",
  firebrick: "#B22222",
  indianred: "#CD5C5C",
  lightcoral: "#F08080",
  // Common Tcl/Tk numbered color variants used by ApE
  red1: "#FF0000",
  red2: "#EE0000",
  red3: "#CD0000",
  green1: "#00FF00",
  green2: "#00EE00",
  green3: "#00CD00",
  blue1: "#0000FF",
  blue2: "#0000EE",
  blue3: "#0000CD",
  cyan1: "#00FFFF",
  cyan2: "#00EEEE",
  yellow1: "#FFFF00",
  yellow2: "#EEEE00",
  magenta1: "#FF00FF",
  orange1: "#FFA500",
  pink1: "#FFB5C5",
  gray50: "#7F7F7F",
  gray75: "#BFBFBF",
  grey50: "#7F7F7F",
  grey75: "#BFBFBF",
};

/** Return the default semantic hex color for a canonical FeatureType. */
export function defaultFeatureColor(type: FeatureType): string {
  return FEATURE_COLOR_PALETTE[type] ?? "#64748B";
}

/**
 * Normalize a hex color (`#RGB`, `#RRGGBB`, `RRGGBB`, `rgb(r,g,b)`),
 * or Tcl/Tk/X11 named color (e.g. `pink`, `LightBlue`, `cyan`) into `#RRGGBB`.
 */
export function resolveColor(
  rawColor?: string | null,
  fallbackType: FeatureType = "misc_feature"
): string {
  if (!rawColor) return defaultFeatureColor(fallbackType);
  const trimmed = rawColor.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return defaultFeatureColor(fallbackType);

  // #RRGGBB or #RRGGBBAA
  const hex6 = /^#?([0-9a-fA-F]{6})([0-9a-fA-F]{2})?$/.exec(trimmed);
  if (hex6) {
    return `#${hex6[1].toUpperCase()}`;
  }
  // #RGB
  const hex3 = /^#?([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/.exec(trimmed);
  if (hex3) {
    return `#${hex3[1]}${hex3[1]}${hex3[2]}${hex3[2]}${hex3[3]}${hex3[3]}`.toUpperCase();
  }
  // rgb(r, g, b) or rgba(r, g, b, a)
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(trimmed);
  if (rgb) {
    const r = Math.min(255, Math.max(0, Number(rgb[1]))).toString(16).padStart(2, "0");
    const g = Math.min(255, Math.max(0, Number(rgb[2]))).toString(16).padStart(2, "0");
    const b = Math.min(255, Math.max(0, Number(rgb[3]))).toString(16).padStart(2, "0");
    return `#${r}${g}${b}`.toUpperCase();
  }
  // Bare CSV RGB triplet from XDNA / legacy formats: "R,G,B" or "R,G,B,"
  const csvRgb = /^(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,?$/.exec(trimmed);
  if (csvRgb) {
    const r = Math.min(255, Math.max(0, Number(csvRgb[1]))).toString(16).padStart(2, "0");
    const g = Math.min(255, Math.max(0, Number(csvRgb[2]))).toString(16).padStart(2, "0");
    const b = Math.min(255, Math.max(0, Number(csvRgb[3]))).toString(16).padStart(2, "0");
    return `#${r}${g}${b}`.toUpperCase();
  }
  // Named X11/Tk color (ignore spaces/underscores)
  const key = trimmed.toLowerCase().replace(/[\s_-]+/g, "");
  if (TK_NAMED_COLORS[key]) {
    return TK_NAMED_COLORS[key];
  }
  return defaultFeatureColor(fallbackType);
}

const FEATURE_TYPE_ALIASES: Record<string, FeatureType> = {
  promoter: "promoter",
  "so:0000167": "promoter",
  enhancer: "enhancer",
  rbs: "RBS",
  ribosome_binding_site: "RBS",
  shine_dalgarno_sequence: "RBS",
  "so:0000139": "RBS",
  operator: "operator",
  cds: "CDS",
  "so:0000316": "CDS",
  coding_sequence: "CDS",
  gene: "gene",
  "so:0000704": "gene",
  terminator: "terminator",
  "so:0000141": "terminator",
  polya_signal: "polyA_signal",
  polya_site: "polyA_signal",
  polyadenylation_signal: "polyA_signal",
  rep_origin: "rep_origin",
  origin_of_replication: "rep_origin",
  ori: "rep_origin",
  "so:0000296": "rep_origin",
  resistance: "resistance",
  selectable_marker: "resistance",
  tag: "tag",
  epitope_tag: "tag",
  sig_peptide: "signal_peptide",
  signal_peptide: "signal_peptide",
  transit_peptide: "signal_peptide",
  linker: "linker",
  reporter: "reporter",
  misc_feature: "misc_feature",
  region: "misc_feature",
  engineered_region: "misc_feature",
  misc_binding: "misc_binding",
  protein_bind: "protein_bind",
  primer_bind: "primer_bind",
  primer: "primer_bind",
  oligo: "primer_bind",
  grna: "gRNA",
  sgrna: "gRNA",
  guide_rna: "gRNA",
  sgrna_scaffold: "sgRNA_scaffold",
  mcs: "MCS",
  multiple_cloning_site: "MCS",
  ltr: "LTR",
  long_terminal_repeat: "LTR",
  intron: "intron",
  exon: "exon",
  ncrna: "ncRNA",
  misc_rna: "ncRNA",
  trna: "ncRNA",
  rrna: "ncRNA",
  regulatory: "regulatory",
  orit: "oriT",
  recombination_site: "recombination_site",
  misc_recomb: "recombination_site",
  att_site: "recombination_site",
  loxp: "recombination_site",
  source: "source",
};

/** Normalize arbitrary GenBank / SnapGene / ApE / Geneious / SBOL feature types. */
export function normalizeFeatureType(rawType?: string | null): FeatureType {
  if (!rawType) return "misc_feature";
  const cleaned = rawType.trim();
  if (!cleaned) return "misc_feature";
  // Handle SBOL SO URIs like http://identifiers.org/so/SO:0000167
  const soMatch = /SO[_:](\d{7})/i.exec(cleaned);
  if (soMatch) {
    const soKey = `so:${soMatch[1]}`;
    if (FEATURE_TYPE_ALIASES[soKey]) return FEATURE_TYPE_ALIASES[soKey];
  }
  const lower = cleaned.toLowerCase().replace(/[\s-]+/g, "_");
  return FEATURE_TYPE_ALIASES[lower] ?? "misc_feature";
}

/** Escape special characters for XML text & attribute values. */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Unescape XML entities (named & numeric, safely guarding invalid/out-of-range Unicode code points). */
export function unescapeXml(value: string): string {
  const safeFromCodePoint = (cp: number): string => {
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      return "\uFFFD";
    }
    return String.fromCodePoint(cp);
  };
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      safeFromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec: string) =>
      safeFromCodePoint(parseInt(dec, 10))
    )
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const HTML_STYLE_BLOCK_RE = /<style\b[^>]*>[\s\S]*?<\/style>/gi;
const REAL_HTML_TAG_RE =
  /<\/?(?:html|head|meta|style|body|div|span|p|br|b|i|u|em|strong|a|font|ul|ol|li|sup|sub|table|tr|td|th)\b[^>]*>/gi;

/**
 * Strip simple HTML comments and HTML tags (SnapGene often wraps feature notes in `<html><body>...</body></html>`).
 * Strips ONLY HTML comments and real HTML tags before unescaping HTML entities so literal `< B && C >` or `<EcoRI>`
 * is preserved and already-unescaped plain text is never double-unescaped.
 */
export function stripHtmlTags(raw: string): string {
  HTML_COMMENT_RE.lastIndex = 0;
  REAL_HTML_TAG_RE.lastIndex = 0;
  const hadHtml = HTML_COMMENT_RE.test(raw) || REAL_HTML_TAG_RE.test(raw);
  HTML_COMMENT_RE.lastIndex = 0;
  REAL_HTML_TAG_RE.lastIndex = 0;
  if (!hadHtml) {
    return raw.trim();
  }
  const stripped = raw
    .replace(HTML_COMMENT_RE, "")
    .replace(HTML_STYLE_BLOCK_RE, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(REAL_HTML_TAG_RE, "");
  return unescapeXml(stripped).trim();
}

/** Generate a clean deterministic ID slug from a prefix and label. */
export function makeSlugId(prefix: string, label: string, index?: number): string {
  const base = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "item";
  return index !== undefined ? `${prefix}-${base}-${index}` : `${prefix}-${base}`;
}

const CONSTRUCT_SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/** Pure-TS synchronous SHA-256 hex digest (browser + Node + Worker safe). */
function sha256HexSync(message: string): string {
  const bytes = new TextEncoder().encode(message);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = sha256Rotr(w[i - 15], 7) ^ sha256Rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = sha256Rotr(w[i - 2], 17) ^ sha256Rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const s1 = sha256Rotr(e, 6) ^ sha256Rotr(e, 11) ^ sha256Rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + CONSTRUCT_SHA256_K[i] + w[i]) >>> 0;
      const s0 = sha256Rotr(a, 2) ^ sha256Rotr(a, 13) ^ sha256Rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  return Array.from(h)
    .map((x) => x.toString(16).padStart(8, "0"))
    .join("");
}

let fallbackConstructIdCounter = 0;

function generateUniqueHex8(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  }
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    const buf = new Uint8Array(4);
    globalThis.crypto.getRandomValues(buf);
    return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  fallbackConstructIdCounter = (fallbackConstructIdCounter + 1) >>> 0;
  const mixed =
    (((Date.now() & 0xffff) << 16) ^
      ((Math.floor(Math.random() * 0xffff) & 0xffff) << 8) ^
      fallbackConstructIdCounter) >>>
    0;
  return mixed.toString(16).padStart(8, "0");
}

/**
 * Compute an 8-hex-char deterministic SHA-256 content digest for construct identity
 * over normalized sequence, topology, and name.
 */
export function computeConstructContentHash(
  name: string,
  sequence: string,
  topology: Topology = "linear"
): string {
  const normalizedSeq = sequence.replace(/\s+/g, "").toUpperCase();
  const normalizedName = name || "Untitled";
  return sha256HexSync(`${topology}\0${normalizedName}\0${normalizedSeq}`).slice(0, 8);
}

/**
 * Generate a collision-free construct ID combining a readable slug, deterministic
 * 8-hex content hash (sequence + topology + name), and an 8-hex random UUID suffix:
 * `construct-<slug>-<contentHash8>-<uuid8>`.
 */
export function generateConstructId(
  name: string,
  sequence: string,
  topology: Topology = "linear"
): string {
  const slugBase = makeSlugId("construct", name || "Untitled");
  const contentHash8 = computeConstructContentHash(name, sequence, topology);
  const uuid8 = generateUniqueHex8();
  return `${slugBase}-${contentHash8}-${uuid8}`;
}

/** Extract file stem (basename without extension) from a path/filename. */
export function fileStem(filename?: string): string {
  if (!filename) return "Untitled";
  const base = filename.split(/[\\/]/).pop() ?? filename;
  // Handle compound .pstash.json and compressed .*.gz / .*.bgz / .*.bgzf
  const stem = base
    .replace(/\.pstash\.json$/i, "")
    .replace(/\.(?:gz|bgz|bgzf)$/i, "")
    .replace(/\.[^.]+$/, "");
  return stem || "Untitled";
}

/** Extract lowercase file extension including dot (or empty string). */
export function fileExtension(filename?: string): string {
  if (!filename) return "";
  const base = (filename.split(/[\\/]/).pop() ?? "").toLowerCase();
  if (base.endsWith(".pstash.json")) return ".pstash.json";
  if (base.endsWith(".fastq.gz")) return ".fastq.gz";
  if (base.endsWith(".fq.gz")) return ".fq.gz";
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot) : "";
}

/** Create a canonical Construct skeleton with safe defaults. */
export function createBaseConstruct(params: {
  id?: string;
  name: string;
  description?: string;
  sequence: string;
  topology?: Topology;
  moleculeType?: MoleculeType;
  sourceFormat?: SourceFormat;
  createdAt?: string;
  updatedAt?: string;
  tags?: string[];
}): Construct {
  const now = params.createdAt ?? new Date().toISOString();
  const seq = params.sequence.replace(/\s+/g, "").toUpperCase();
  const topology: Topology = params.topology ?? "linear";
  const name = params.name || "Untitled";
  return {
    schemaVersion: "1.0.0",
    id: params.id ?? generateConstructId(name, seq, topology),
    name,
    ...(params.description ? { description: params.description } : {}),
    topology,
    moleculeType: params.moleculeType ?? detectMoleculeType(seq),
    sequence: seq,
    features: [],
    primers: [],
    history: [],
    alignments: [],
    metadata: {
      createdAt: now,
      updatedAt: params.updatedAt ?? now,
      ...(params.sourceFormat ? { sourceFormat: params.sourceFormat } : {}),
      methylation: { dam: false, dcm: false, cpg: false },
      tags: params.tags ?? [],
    },
  };
}

/**
 * Normalize a 1-based inclusive segment into 0-indexed half-open segments.
 * If `start1 > end1` on a circular sequence of length `seqLen`, splits across origin.
 */
export function normalizeOneBasedRange(
  start1: number,
  end1: number,
  seqLen: number,
  circular: boolean
): FeatureSegment[] {
  if (circular && seqLen > 0 && start1 > end1 && end1 > 0) {
    const s = Math.max(0, start1 - 1);
    const e = Math.max(0, end1);
    return [
      { start: Math.min(s, seqLen), end: seqLen },
      { start: 0, end: Math.min(e, seqLen) },
    ];
  }
  const s1 = Math.min(start1, end1);
  const e1 = Math.max(start1, end1);
  const lo = Math.max(0, s1 - 1);
  const hi = Math.max(0, e1);
  return [
    {
      start: seqLen > 0 ? Math.min(lo, seqLen) : lo,
      end: seqLen > 0 ? Math.min(hi, seqLen) : hi,
    },
  ];
}

/** Return true iff `key` is a valid single-token INSDC feature key (no spaces/newlines/control chars). */
export const INSDC_FEATURE_KEY_RE = /^[A-Za-z0-9_'-]{1,20}$/;

export function isValidInsdcFeatureKey(key: string): boolean {
  return INSDC_FEATURE_KEY_RE.test(key);
}

/**
 * Sanitize an INSDC qualifier key so control chars, newlines, quotes, `=`, `/`,
 * and spaces can never break GenBank/EMBL line framing or inject column-0 tokens.
 * Strips leading underscores so external keys cannot spoof internal `_`-prefixed keys.
 */
export function sanitizeInsdcQualifierKey(rawKey: string): string {
  return rawKey
    .replace(/[\x00-\x1f\x7f]+/g, "_")
    .trim()
    .replace(/\s+/g, "_")
    .replace(/[^A-Za-z0-9_.-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Collapse newlines and control characters inside single-line header fields (ACCESSION, VERSION, ID, AC). */
export function sanitizeSingleLineHeader(value: string): string {
  return value
    .replace(/[\r\n\x00-\x1f\x7f]+[ \t]*/g, " ")
    .trim();
}

/** Map a SnapGene directionality value to pStash Strand. */
export function snapGeneDirToStrand(dir: number | string | undefined): Strand {
  const n = typeof dir === "string" ? parseInt(dir, 10) : dir;
  if (n === 1) return 1;
  if (n === 2) return -1;
  return 0;
}

/** Map pStash Strand to SnapGene directionality integer. */
export function strandToSnapGeneDir(strand: Strand): number {
  if (strand === 1) return 1;
  if (strand === -1) return 2;
  return 0;
}

/**
 * Standard Mott quality trimming algorithm for Sanger chromatograms.
 * Returns 0-indexed half-open `[trimStart, trimEnd)`.
 */
export function computeMottTrim(
  qualities: number[],
  phredThreshold = 20
): { trimStart: number; trimEnd: number; meanQuality: number } {
  const n = qualities.length;
  if (n === 0) return { trimStart: 0, trimEnd: 0, meanQuality: 0 };

  let sumQ = 0;
  for (let i = 0; i < n; i++) sumQ += qualities[i];
  const meanQuality = Math.round((sumQ / n) * 100) / 100;

  const errorLimit = Math.pow(10, -phredThreshold / 10);
  let bestScore = 0;
  let currentScore = 0;
  let currentStart = 0;
  let bestStart = 0;
  let bestEnd = 0;

  for (let i = 0; i < n; i++) {
    const pErr = Math.pow(10, -Math.max(0, qualities[i]) / 10);
    currentScore += errorLimit - pErr;
    if (currentScore < 0) {
      currentScore = 0;
      currentStart = i + 1;
    } else if (currentScore > bestScore) {
      bestScore = currentScore;
      bestStart = currentStart;
      bestEnd = i + 1;
    }
  }

  if (bestScore <= 0) {
    return { trimStart: 0, trimEnd: 0, meanQuality };
  }
  return { trimStart: bestStart, trimEnd: bestEnd, meanQuality };
}
