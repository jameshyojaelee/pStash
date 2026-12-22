/**
 * Six-frame Open Reading Frame (ORF) finder with circular wrap-around support,
 * configurable start codons, genetic code tables, and nested/longest filtering.
 */

import type { Construct, Topology } from "../types/construct";
import { reverseComplement } from "./iupac";
import { getGeneticCode, translateCodon, translateDna } from "./translation";

export interface FindOrfsOptions {
  /** Sequence topology (defaults to construct.topology if Construct passed, else "linear"). */
  topology?: Topology;
  /** Minimum amino acid length excluding stop codon (default: 75). */
  minAaLength?: number;
  /** Allowed start codons (default: ["ATG"]). */
  startCodons?: string[];
  /** NCBI genetic code table ID (default: 1 = Standard, 11 = Bacterial). */
  table?: number;
  /**
   * Nested ORF filtering mode:
   * - "longest": only keep the longest ORF per stop codon (default).
   * - "all": return all valid nested start-to-stop ORFs meeting minAaLength.
   */
  nested?: "longest" | "all";
  /** Require a terminating stop codon (default: true). */
  requireStopCodon?: boolean;
  /** Strands to scan: "both" (default), 1, or -1. */
  strand?: "both" | 1 | -1;
}

export interface OrfResult {
  /** 0-indexed start on the forward strand (for strand -1, genomic 5'-most forward coordinate). */
  start: number;
  /** 0-indexed exclusive end on the forward strand (if wrapsOrigin is true, end <= start). */
  end: number;
  strand: 1 | -1;
  frame: 1 | 2 | 3 | -1 | -2 | -3;
  /** Total DNA length in bp (including stop codon if present). */
  lengthBp: number;
  /** Amino acid length (excluding stop codon). */
  lengthAa: number;
  startCodon: string;
  stopCodon: string | null;
  wrapsOrigin: boolean;
  /** Coding DNA sequence oriented 5' -> 3'. */
  dnaSequence: string;
  /** Translated amino acid sequence (excluding trailing '*'). */
  proteinSequence: string;
}

function mod(n: number, m: number): number {
  return ((n % m) + m) % m;
}

/**
 * Find open reading frames across all 6 reading frames, supporting circular wrap-around.
 */
export function findOrfs(
  target: string | Pick<Construct, "sequence" | "topology">,
  options: FindOrfsOptions = {},
): OrfResult[] {
  const seq = (typeof target === "string" ? target : target.sequence)
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/U/g, "T");
  const topology: Topology =
    options.topology ?? (typeof target === "string" ? "linear" : target.topology);
  const {
    minAaLength = 75,
    startCodons,
    table = 1,
    nested = "longest",
    requireStopCodon = true,
    strand = "both",
  } = options;

  const len = seq.length;
  if (len < 3) return [];

  const code = getGeneticCode(table);
  const effectiveStartCodons =
    startCodons ?? (table === 1 ? ["ATG"] : Array.from(code.startCodons));
  const startSet = new Set(effectiveStartCodons.map((c) => c.toUpperCase().replace(/U/g, "T")));
  const results: OrfResult[] = [];
  const seen = new Set<string>();

  const scanStrand = (strandSeq: string, strandVal: 1 | -1) => {
    const scanSeq = topology === "circular" ? strandSeq + strandSeq : strandSeq;
    const scanLimit = topology === "circular" ? len * 2 : len;

    for (const offset of [0, 1, 2] as const) {
      const frame = (strandVal === 1 ? offset + 1 : -(offset + 1)) as 1 | 2 | 3 | -1 | -2 | -3;
      const pendingStarts: number[] = [];

      for (let pos = offset; pos + 3 <= scanLimit; pos += 3) {
        const codon = scanSeq.slice(pos, pos + 3);
        const isStop =
          code.stopCodons.has(codon) ||
          (!(codon in code.codons) && translateCodon(codon, table) === "*");

        if (isStop) {
          if (pendingStarts.length > 0) {
            const exceedsLen: number[] = [];
            const withinLen: number[] = [];
            for (const startPos of pendingStarts) {
              if (startPos >= len) continue;
              if (pos + 3 - startPos > len) {
                exceedsLen.push(startPos);
              } else {
                withinLen.push(startPos);
              }
            }

            // On circular plasmids with requireStopCodon: false, starts whose first stop occurs
            // past one full revolution (> len bp) represent open-ended full-circle ORFs.
            if (!requireStopCodon && topology === "circular" && exceedsLen.length > 0) {
              const openStarts = nested === "longest" ? [exceedsLen[0]] : exceedsLen;
              const fullCircleBp = Math.floor(len / 3) * 3;
              const fullCircleAa = fullCircleBp / 3;
              if (fullCircleAa >= minAaLength) {
                for (const startPos of openStarts) {
                  emitOrf(startPos, fullCircleBp, null, strandSeq, scanSeq, len, strandVal, frame, table, seen, results);
                }
              }
            }

            if (withinLen.length > 0) {
              const candidateStarts = nested === "longest" ? [withinLen[0]] : withinLen;
              for (const startPos of candidateStarts) {
                const lengthBp = pos + 3 - startPos;
                const lengthAa = lengthBp / 3 - 1;
                if (lengthAa < minAaLength) continue;

                emitOrf(startPos, lengthBp, codon, strandSeq, scanSeq, len, strandVal, frame, table, seen, results);
              }
            }
            pendingStarts.length = 0;
          }
          // In circular mode, once past len with no pending starts in [0, len), we're done with this frame
          if (pos >= len) break;
        } else if (pos < len && startSet.has(codon)) {
          pendingStarts.push(pos);
        }
      }

      // Open-ended ORFs (only when requireStopCodon is false)
      if (!requireStopCodon && pendingStarts.length > 0) {
        const candidateStarts = nested === "longest" ? [pendingStarts[0]] : pendingStarts;
        for (const startPos of candidateStarts) {
          if (startPos >= len) continue;
          const maxEnd = topology === "circular" ? startPos + Math.floor(len / 3) * 3 : startPos + Math.floor((len - startPos) / 3) * 3;
          const lengthBp = maxEnd - startPos;
          const lengthAa = lengthBp / 3;
          if (lengthAa < minAaLength) continue;

          emitOrf(startPos, lengthBp, null, strandSeq, scanSeq, len, strandVal, frame, table, seen, results);
        }
      }
    }
  };

  if (strand === "both" || strand === 1) {
    scanStrand(seq, 1);
  }
  if (strand === "both" || strand === -1) {
    scanStrand(reverseComplement(seq, false), -1);
  }

  // On circular sequences, an origin-wrapping ORF emitted on lap 2 can share the exact same
  // stop codon as an internal shorter ORF emitted on lap 1. When `nested === "longest"`,
  // deduplicate by (strand, stop coordinate) across both laps and retain only the longest span.
  let finalResults = results;
  if (topology === "circular" && nested === "longest" && results.length > 1) {
    const longestByStop = new Map<string, OrfResult>();
    const openEnded: OrfResult[] = [];
    for (const orf of results) {
      if (orf.stopCodon === null) {
        openEnded.push(orf);
        continue;
      }
      // On +1 strand, stop codon ends at mod(orf.end, len); on -1 strand, stop codon ends at mod(orf.start, len)
      const stopCoord = orf.strand === 1 ? mod(orf.end, len) : mod(orf.start, len);
      const stopKey = `${orf.strand}:${stopCoord}`;
      const existing = longestByStop.get(stopKey);
      if (!existing || orf.lengthBp > existing.lengthBp) {
        longestByStop.set(stopKey, orf);
      }
    }
    finalResults = [...longestByStop.values(), ...openEnded];
  }

  finalResults.sort((a, b) => b.lengthAa - a.lengthAa || a.start - b.start || b.strand - a.strand);
  return finalResults;
}

function emitOrf(
  strandStart: number,
  lengthBp: number,
  stopCodon: string | null,
  _strandSeq: string,
  scanSeq: string,
  len: number,
  strandVal: 1 | -1,
  frame: 1 | 2 | 3 | -1 | -2 | -3,
  table: number,
  seen: Set<string>,
  results: OrfResult[],
): void {
  let fwdStart: number;
  let fwdEnd: number;
  let wrapsOrigin: boolean;

  if (strandVal === 1) {
    fwdStart = strandStart;
    wrapsOrigin = strandStart + lengthBp > len;
    const rawEnd = wrapsOrigin ? mod(strandStart + lengthBp, len) : strandStart + lengthBp;
    // Preserve full-circle extraction when start === end (lengthBp === len && start > 0)
    fwdEnd = wrapsOrigin && rawEnd === fwdStart && lengthBp === len ? fwdStart + len : rawEnd;
  } else {
    const rcEnd = strandStart + lengthBp;
    fwdStart = mod(len - rcEnd, len);
    wrapsOrigin = fwdStart + lengthBp > len;
    const rawEnd = wrapsOrigin ? mod(fwdStart + lengthBp, len) : len - strandStart;
    fwdEnd = wrapsOrigin && rawEnd === fwdStart && lengthBp === len ? fwdStart + len : rawEnd;
  }

  const key = `${strandVal}:${fwdStart}:${fwdEnd}:${lengthBp}`;
  if (seen.has(key)) return;
  seen.add(key);

  const dnaSequence = scanSeq.slice(strandStart, strandStart + lengthBp);
  const translated = translateDna(dnaSequence, {
    table,
    includeStopSymbol: false,
    convertStartCodonToM: true,
  });

  results.push({
    start: fwdStart,
    end: fwdEnd,
    strand: strandVal,
    frame,
    lengthBp,
    lengthAa: stopCodon ? lengthBp / 3 - 1 : lengthBp / 3,
    startCodon: dnaSequence.slice(0, 3),
    stopCodon,
    wrapsOrigin,
    dnaSequence,
    proteinSequence: translated,
  });
}
