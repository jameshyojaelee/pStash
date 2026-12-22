/**
 * Fast workspace-wide search across all Vault constructs: matches construct names,
 * descriptions, tags, features (name/label/type/notes), and (>= 8 bp) exact or
 * reverse-complement circular DNA motif hits with bp coordinates.
 */

import type { Construct, Strand } from "../types/construct";
import { cleanPastedDna } from "./iupac";
import { searchMotif } from "./operations";

export type WorkspaceSearchHitKind = "construct" | "feature" | "sequence";

export interface WorkspaceSearchHit {
  kind: WorkspaceSearchHitKind;
  constructId: string;
  constructName: string;
  title: string;
  subtitle: string;
  /** 0-indexed start coordinate on the construct. */
  start: number;
  /** 0-indexed exclusive end coordinate on the construct. */
  end: number;
  strand: Strand;
  wrapsOrigin: boolean;
  color?: string;
  /** Specific match category for UI filtering/badges. */
  matchType: "name" | "tag" | "feature" | "dna_motif";
  featureId?: string;
  featureType?: string;
  matchedSequence?: string;
}

export interface WorkspaceSearchOptions {
  /** Maximum total hits returned across all constructs (default: 36). */
  maxHits?: number;
  /** Minimum DNA bases required before running circular DNA motif search (default: 8). */
  minDnaMotifLength?: number;
  /** Maximum DNA motif hits per construct (default: 5). */
  maxMotifHitsPerConstruct?: number;
}

/**
 * Common >= 8-letter English words composed solely of IUPAC nucleotide letters (`ACGTRYSWKMBDHVNU`)
 * that should not trigger degenerate DNA motif search unless explicitly marked with 5'/3' ends.
 */
const IUPAC_ENGLISH_WORDS = new Set([
  "ABSTRACT",
  "ABSTRACTS",
  "ARCHWAYS",
  "BACKYARD",
  "BACKYARDS",
  "BARNYARD",
  "BARNYARDS",
  "CARAVANS",
  "CATAMARAN",
  "CATARACT",
  "CATARACTS",
  "CHARLATAN",
  "GANGWAYS",
  "GRAMMARS",
  "GUARANTY",
  "HANDYMAN",
  "HATCHWAY",
  "MASCARAS",
  "MUSTANGS",
  "RAMPARTS",
  "SABBATHS",
  "SAVANNAH",
  "SCABBARD",
  "SCRATCHY",
  "STANDARD",
  "STANDARDS",
  "STARCHYS",
  "TRAMWAYS",
  "TRASHCAN",
  "VANGUARD",
  "WARPATHS",
  "WARRANTY",
  "WATCHMAN",
  "YARDARMS",
]);

/**
 * Determine whether a raw user search query looks like a nucleic acid motif (>= minLen bases)
 * rather than English text (e.g. "terminator", "STANDARD", or "CATARACT" must NOT trigger IUPAC motif search).
 */
function extractDnaMotifQuery(rawQuery: string, minLen: number): string | null {
  const trimmed = rawQuery.trim();
  if (trimmed.length < minLen) return null;

  const hasStrandMarker = /[53]['′`´]/.test(trimmed);

  // Strip 5'- / -3' markers, whitespace, digits, and common separators
  const stripped = trimmed
    .replace(/[53]['′`´]\s*[-–—]?/g, "")
    .replace(/[-–—]?\s*[53]['′`´]/g, "")
    .replace(/[\s0-9\-–—_,;:/|]+/g, "");

  if (stripped.length < minLen) return null;

  // Every remaining letter must be a valid IUPAC nucleotide code (including RNA U)
  if (!/^[ACGTRYSWKMBDHVNU]+$/i.test(stripped)) {
    return null;
  }

  const upper = stripped.toUpperCase();
  let canonicalCount = 0;
  for (let i = 0; i < upper.length; i++) {
    const ch = upper[i];
    if (ch === "A" || ch === "C" || ch === "G" || ch === "T" || ch === "U") {
      canonicalCount++;
    }
  }

  const isPureCanonical = canonicalCount === upper.length;
  if (!isPureCanonical && !hasStrandMarker) {
    // Reject known English words spellable in IUPAC letters (e.g. "CATARACT", "STANDARD")
    if (IUPAC_ENGLISH_WORDS.has(upper)) {
      return null;
    }
    // Degenerate IUPAC queries entered as lowercase/TitleCase prose (e.g. "Cataract", "standard")
    // are treated as text searches; genuine degenerate motifs (e.g. "GGNRRYYW", "CCANNNNNNTGG")
    // use uppercase IUPAC notation and contain >= 25% (and >= 2) canonical A/C/G/T/U bases.
    if (stripped !== upper) {
      return null;
    }
    if (canonicalCount < 2 || canonicalCount / upper.length < 0.25) {
      return null;
    }
  }

  const cleaned = cleanPastedDna(trimmed, true).sequence;
  return cleaned.length >= minLen ? cleaned : null;
}

/**
 * Search across all Vault constructs by construct name, tags, feature annotations,
 * and (when the query has >= 8 DNA bases) exact + reverse-complement circular DNA motifs.
 */
export function searchWorkspace(
  constructs: readonly Construct[],
  rawQuery: string,
  maxHitsOrOptions: number | WorkspaceSearchOptions = 36,
): WorkspaceSearchHit[] {
  const opts: WorkspaceSearchOptions =
    typeof maxHitsOrOptions === "number" ? { maxHits: maxHitsOrOptions } : maxHitsOrOptions;
  const maxHits = opts.maxHits ?? 36;
  const minDnaMotifLength = opts.minDnaMotifLength ?? 8;
  const maxMotifHitsPerConstruct = opts.maxMotifHitsPerConstruct ?? 5;

  const trimmed = rawQuery.trim();
  if (trimmed.length === 0 || constructs.length === 0 || maxHits <= 0) {
    return [];
  }

  const qLower = trimmed.toLowerCase();
  const dnaMotif = extractDnaMotifQuery(trimmed, minDnaMotifLength);

  const constructHits: WorkspaceSearchHit[] = [];
  const featureHits: WorkspaceSearchHit[] = [];
  const sequenceHits: WorkspaceSearchHit[] = [];

  for (const c of constructs) {
    const seqLen = c.sequence.length;

    // 1. Construct name, description, and tags
    const nameMatch = c.name.toLowerCase().includes(qLower);
    const matchedTag = c.metadata.tags.find((t) => t.toLowerCase().includes(qLower));
    const descMatch = !nameMatch && !matchedTag && (c.description?.toLowerCase().includes(qLower) ?? false);

    if (nameMatch || matchedTag || descMatch) {
      constructHits.push({
        kind: "construct",
        constructId: c.id,
        constructName: c.name,
        title: c.name,
        subtitle: matchedTag
          ? `Tag #${matchedTag} · ${seqLen.toLocaleString()} bp · ${c.topology}`
          : `${seqLen.toLocaleString()} bp · ${c.topology}`,
        start: 0,
        end: seqLen,
        strand: 0,
        wrapsOrigin: false,
        matchType: matchedTag && !nameMatch ? "tag" : "name",
      });
    }

    // 2. Features (name, label, type, notes)
    for (const f of c.features) {
      const hitName = f.name.toLowerCase().includes(qLower);
      const hitLabel = f.label?.toLowerCase().includes(qLower) ?? false;
      const hitType = f.type.toLowerCase().includes(qLower);
      const hitNotes = f.notes?.toLowerCase().includes(qLower) ?? false;

      if (hitName || hitLabel || hitType || hitNotes) {
        const firstSeg = f.segments[0];
        const lastSeg = f.segments[f.segments.length - 1];
        const start = firstSeg?.start ?? 0;
        const end = lastSeg?.end ?? start;
        const wrapsOrigin =
          (f.segments.length > 1 && firstSeg.start > lastSeg.end) ||
          (f.segments.length === 1 && start > end);

        featureHits.push({
          kind: "feature",
          constructId: c.id,
          constructName: c.name,
          title: f.label || f.name,
          subtitle: `${c.name} · ${f.type} · ${(start + 1).toLocaleString()}..${end.toLocaleString()} bp`,
          start,
          end,
          strand: f.strand,
          wrapsOrigin,
          color: f.color,
          matchType: "feature",
          featureId: f.id,
          featureType: f.type,
        });
      }
    }

    // 3. Exact / IUPAC / reverse-complement circular DNA motif search (when >= 8 DNA bases)
    if (dnaMotif && seqLen >= dnaMotif.length) {
      const matches = searchMotif(c, dnaMotif, {
        mode: "iupac",
        strand: "both",
        allowOverlaps: false,
      });
      const limit = Math.min(matches.length, maxMotifHitsPerConstruct);
      const displayMotif =
        dnaMotif.length > 22 ? `${dnaMotif.slice(0, 22)}… (${dnaMotif.length} bp)` : dnaMotif;

      for (let i = 0; i < limit; i++) {
        const m = matches[i];
        const strandLabel = m.strand === 1 ? "+ strand" : "− strand (RC)";
        sequenceHits.push({
          kind: "sequence",
          constructId: c.id,
          constructName: c.name,
          title: displayMotif,
          subtitle: `${c.name} · ${strandLabel} · ${(m.start + 1).toLocaleString()}..${m.end.toLocaleString()} bp${m.wrapsOrigin ? " (wraps origin)" : ""}`,
          start: m.start,
          end: m.end,
          strand: m.strand,
          wrapsOrigin: m.wrapsOrigin,
          color: "#06B6D4",
          matchType: "dna_motif",
          matchedSequence: m.matchedSequence,
        });
      }
    }
  }

  // Prioritize DNA sequence matches first when user explicitly typed a DNA motif,
  // otherwise surface construct & feature matches first.
  const combined = dnaMotif
    ? [...sequenceHits, ...constructHits, ...featureHits]
    : [...constructHits, ...featureHits, ...sequenceHits];

  return combined.slice(0, maxHits);
}
