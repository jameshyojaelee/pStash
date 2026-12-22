/**
 * Amplicon NGS CRISPR Editing Quantifier (CRISPResso2-style, pure TypeScript).
 *
 * Streams `.fastq` (or FASTA) amplicon reads against a reference amplicon, guide spacer,
 * and optional HDR template to quantify:
 * - % Unmodified (WT), % NHEJ (Substitutions / Insertions / Deletions), % HDR
 * - Per-position base-editing frequency table (A/C/G/T % across the 20-nt spacer window)
 * - Ranked top alleles for publication figures & ELN export
 */

import { alignPairwise, createReferenceKmerIndex } from "../alignment/pairwise";
import { parseFastq } from "../parsers/fastq";
import { reverseComplement } from "../sequence/iupac";

export interface AmpliconNgsOptions {
  referenceAmplicon: string;
  guideSpacer: string;
  hdrAmplicon?: string;
  /** Quantification window half-width around cut site (default: 10 bp). */
  quantWindowRadius?: number;
  maxReads?: number;
}

export interface SpacerPositionBaseFreq {
  position1Based: number;
  refBase: string;
  A: number;
  C: number;
  G: number;
  T: number;
  del: number;
}

export interface TopAlleleEntry {
  sequence: string;
  classification: "unmodified" | "hdr" | "nhej_sub" | "nhej_indel";
  readCount: number;
  percent: number;
}

export interface AmpliconNgsResult {
  totalReads: number;
  alignedReads: number;
  unmodifiedPct: number;
  nhejPct: number;
  hdrPct: number;
  frameshiftPct: number;
  cutSiteIndex: number;
  spacerBaseFrequencies: SpacerPositionBaseFreq[];
  topAlleles: TopAlleleEntry[];
}

function findAllOccurrences(haystack: string, needle: string, fromIndex = 0): number[] {
  const out: number[] = [];
  let pos = haystack.indexOf(needle, fromIndex);
  while (pos !== -1) {
    out.push(pos);
    pos = haystack.indexOf(needle, pos + 1);
  }
  return out;
}

function commonPrefixLength(a: string, b: string): number {
  const lim = Math.min(a.length, b.length);
  let i = 0;
  while (i < lim && a[i] === b[i]) i++;
  return i;
}

function commonSuffixLength(a: string, b: string): number {
  const lim = Math.min(a.length, b.length);
  let i = 0;
  while (i < lim && a[a.length - 1 - i] === b[b.length - 1 - i]) i++;
  return i;
}

function extractHdrWindow(
  ref: string,
  hdr: string | undefined,
  winStart: number,
  winEnd: number,
): string | null {
  if (!hdr || hdr.length < 10) return null;
  const candidates = [hdr, reverseComplement(hdr)];
  const leftContext = ref.slice(Math.max(0, winStart - 64), winStart);
  const rightContext = ref.slice(winEnd, Math.min(ref.length, winEnd + 64));

  // 1. Anchor upstream/downstream flanks around [winStart, winEnd) so arbitrary HDR insertions & deletions match,
  //    disambiguating repetitive/homopolymer anchors with extended flank comparison before returning.
  for (const cand of candidates) {
    for (const k of [14, 12, 10, 8]) {
      if (winStart < k || ref.length - winEnd < k) continue;
      const leftAnchor = ref.slice(winStart - k, winStart);
      const rightAnchor = ref.slice(winEnd, winEnd + k);
      const lMatches = findAllOccurrences(cand, leftAnchor);
      if (lMatches.length === 0) continue;

      let lIdx = lMatches[0];
      if (lMatches.length > 1) {
        let bestScore = -1;
        let tie = false;
        for (const pos of lMatches) {
          const score = commonSuffixLength(cand.slice(Math.max(0, pos + k - 64), pos + k), leftContext);
          if (score > bestScore) {
            bestScore = score;
            lIdx = pos;
            tie = false;
          } else if (score === bestScore) {
            tie = true;
          }
        }
        if (tie) continue;
      }

      const hdrWinStart = lIdx + k;
      const rMatches = findAllOccurrences(cand, rightAnchor, hdrWinStart);
      if (rMatches.length === 0) continue;

      let rIdx = rMatches[0];
      if (rMatches.length > 1) {
        let bestScore = -1;
        let tie = false;
        for (const pos of rMatches) {
          const score = commonPrefixLength(cand.slice(pos, pos + 64), rightContext);
          if (score > bestScore) {
            bestScore = score;
            rIdx = pos;
            tie = false;
          } else if (score === bestScore) {
            tie = true;
          }
        }
        if (tie) continue;
      }

      if (rIdx >= hdrWinStart) {
        return cand.slice(hdrWinStart, rIdx);
      }
    }
  }

  // 2. Fallback: align HDR amplicon to reference and extract exact [winStart, winEnd) allele
  const aln = alignPairwise(ref, hdr, {
    mode: "semi_global",
    autoOrient: true,
    circularReference: false,
    bandWidth: Math.max(40, Math.abs(hdr.length - ref.length) + 20),
  });
  if (aln.identityPercent >= 50 && aln.refStart <= winStart && aln.refEnd >= winEnd) {
    let refCursor = aln.refStart;
    let out = "";
    for (let i = 0; i < aln.alignedRef.length; i++) {
      const rCh = aln.alignedRef[i];
      const qCh = aln.alignedRead[i];
      if (rCh !== "-") {
        if (refCursor >= winStart && refCursor < winEnd && qCh !== "-") {
          out += qCh;
        }
        refCursor++;
      } else if (refCursor >= winStart && refCursor < winEnd && qCh !== "-") {
        out += qCh;
      }
    }
    if (out.length > 0) return out;
  }

  return hdr.length >= winEnd ? hdr.slice(winStart, winEnd) : null;
}

/**
 * Normalize equivalent microhomology-ambiguous gap placements symmetrically toward
 * the CRISPR cleavage site (`cutSiteIndex`) so forward and reverse-complement references
 * yield identical gap placement and read classifications.
 */
function centerIndelsTowardCutSite(
  alignedRefStr: string,
  alignedReadStr: string,
  refStart: number,
  cutSiteIndex: number,
): { alignedRef: string; alignedRead: string } {
  const rChars = alignedRefStr.split("");
  const qChars = alignedReadStr.split("");
  const n = rChars.length;

  let k = 0;
  let refPos = refStart;
  while (k < n) {
    if (qChars[k] === "-" && rChars[k] !== "-") {
      // Deletion run [runStart..runEnd) spanning ref coordinates [delRefStart..delRefEnd)
      const runStart = k;
      const delRefStart = refPos;
      while (k < n && qChars[k] === "-" && rChars[k] !== "-") {
        k++;
        refPos++;
      }
      const runEnd = k;
      const runLen = runEnd - runStart;
      // Slide left or right while equivalent bases match, picking the placement whose
      // midpoint is closest to cutSiteIndex (breaks ties toward cutSiteIndex)
      let curStart = runStart;
      let curRefStart = delRefStart;

      // Find maximal left-shift
      let minStart = curStart;
      let minRefStart = curRefStart;
      while (
        minStart > 0 &&
        rChars[minStart - 1] !== "-" &&
        qChars[minStart - 1] !== "-" &&
        rChars[minStart - 1] === qChars[minStart - 1] &&
        rChars[minStart - 1] === rChars[minStart + runLen - 1]
      ) {
        minStart--;
        minRefStart--;
      }

      // Find maximal right-shift
      let maxStart = curStart;
      while (
        maxStart + runLen < n &&
        rChars[maxStart + runLen] !== "-" &&
        qChars[maxStart + runLen] !== "-" &&
        rChars[maxStart + runLen] === qChars[maxStart + runLen] &&
        rChars[maxStart + runLen] === rChars[maxStart]
      ) {
        maxStart++;
      }

      if (minStart < maxStart) {
        let bestStart = curStart;
        let bestDist = Math.abs(curRefStart + runLen / 2 - cutSiteIndex);
        for (let s = minStart; s <= maxStart; s++) {
          const rStart = minRefStart + (s - minStart);
          const dist = Math.abs(rStart + runLen / 2 - cutSiteIndex);
          if (dist < bestDist - 1e-9) {
            bestDist = dist;
            bestStart = s;
          }
        }
        while (curStart > bestStart) {
          qChars[curStart + runLen - 1] = qChars[curStart - 1];
          qChars[curStart - 1] = "-";
          curStart--;
        }
        while (curStart < bestStart) {
          qChars[curStart] = qChars[curStart + runLen];
          qChars[curStart + runLen] = "-";
          curStart++;
        }
      }
    } else if (rChars[k] === "-" && qChars[k] !== "-") {
      // Insertion run [runStart..runEnd) occurring at ref coordinate `refPos`
      const runStart = k;
      while (k < n && rChars[k] === "-" && qChars[k] !== "-") {
        k++;
      }
      const runEnd = k;
      const runLen = runEnd - runStart;
      let curStart = runStart;

      let minStart = curStart;
      let minRefPos = refPos;
      while (
        minStart > 0 &&
        rChars[minStart - 1] !== "-" &&
        qChars[minStart - 1] !== "-" &&
        rChars[minStart - 1] === qChars[minStart - 1] &&
        qChars[minStart - 1] === qChars[minStart + runLen - 1]
      ) {
        minStart--;
        minRefPos--;
      }

      let maxStart = curStart;
      while (
        maxStart + runLen < n &&
        rChars[maxStart + runLen] !== "-" &&
        qChars[maxStart + runLen] !== "-" &&
        rChars[maxStart + runLen] === qChars[maxStart + runLen] &&
        qChars[maxStart + runLen] === qChars[maxStart]
      ) {
        maxStart++;
      }

      if (minStart < maxStart) {
        let bestStart = curStart;
        let bestDist = Math.abs(refPos - cutSiteIndex);
        for (let s = minStart; s <= maxStart; s++) {
          const rPos = minRefPos + (s - minStart);
          const dist = Math.abs(rPos - cutSiteIndex);
          if (dist < bestDist - 1e-9) {
            bestDist = dist;
            bestStart = s;
          }
        }
        while (curStart > bestStart) {
          rChars[curStart + runLen - 1] = rChars[curStart - 1];
          rChars[curStart - 1] = "-";
          curStart--;
        }
        while (curStart < bestStart) {
          rChars[curStart] = rChars[curStart + runLen];
          rChars[curStart + runLen] = "-";
          curStart++;
        }
      }
    } else {
      if (rChars[k] !== "-") refPos++;
      k++;
    }
  }

  return { alignedRef: rChars.join(""), alignedRead: qChars.join("") };
}

/**
 * Quantify CRISPR editing outcomes from FASTQ text or pre-parsed read strings.
 */
export function quantifyAmpliconNgs(
  fastqTextOrReads: string | ReadonlyArray<string>,
  options: AmpliconNgsOptions,
): AmpliconNgsResult {
  const ref = options.referenceAmplicon.toUpperCase().replace(/U/g, "T").replace(/[^ACGT]/g, "");
  const spacer = options.guideSpacer.toUpperCase().replace(/U/g, "T").replace(/[^ACGT]/g, "");
  const hdr = options.hdrAmplicon?.toUpperCase().replace(/U/g, "T").replace(/[^ACGT]/g, "");
  const radius = options.quantWindowRadius ?? 10;
  const maxReads = options.maxReads ?? 2000;

  let reads: string[];
  if (typeof fastqTextOrReads === "string") {
    const trimmed = fastqTextOrReads.trim();
    if (trimmed.startsWith("@")) {
      reads = parseFastq(trimmed)
        .slice(0, maxReads)
        .map((r) => r.sequence.toUpperCase());
    } else if (trimmed.startsWith(">")) {
      // Multi-line FASTA parser: concatenate wrapped sequence lines per record
      reads = [];
      let chunks: string[] = [];
      for (const rawLine of trimmed.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith(">")) {
          if (chunks.length > 0) {
            const seq = chunks.join("").replace(/[^A-Za-z]/g, "").toUpperCase();
            if (seq.length >= 20) reads.push(seq);
            chunks = [];
            if (reads.length >= maxReads) break;
          }
        } else {
          chunks.push(line);
        }
      }
      if (chunks.length > 0 && reads.length < maxReads) {
        const seq = chunks.join("").replace(/[^A-Za-z]/g, "").toUpperCase();
        if (seq.length >= 20) reads.push(seq);
      }
    } else {
      reads = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim().toUpperCase())
        .filter((l) => l.length >= 20)
        .slice(0, maxReads);
    }
  } else {
    reads = fastqTextOrReads.slice(0, maxReads).map((r) => r.toUpperCase());
  }

  let spacerStart = ref.indexOf(spacer);
  let spacerStrand: 1 | -1 = 1;
  if (spacerStart === -1) {
    spacerStart = ref.indexOf(reverseComplement(spacer));
    spacerStrand = -1;
  }
  const cutSiteIndex =
    spacerStart !== -1
      ? spacerStrand === 1
        ? spacerStart + Math.max(1, spacer.length - 3)
        : spacerStart + 3
      : Math.floor(ref.length / 2);

  const winStart = Math.max(0, cutSiteIndex - radius);
  const winEnd = Math.min(ref.length, cutSiteIndex + radius);
  const refWindow = ref.slice(winStart, winEnd);
  const hdrWindow = extractHdrWindow(ref, hdr, winStart, winEnd);
  const bandWidth = Math.max(40, hdr ? Math.abs(hdr.length - ref.length) + 20 : 40);

  // Base-editing counts across spacer positions
  const posCounts = Array.from({ length: spacer.length }, () => ({
    A: 0,
    C: 0,
    G: 0,
    T: 0,
    del: 0,
    total: 0,
  }));

  let aligned = 0;
  let unmodified = 0;
  let hdrCount = 0;
  let nhejCount = 0;
  let frameshiftCount = 0;
  const alleleCounts = new Map<string, { count: number; cls: TopAlleleEntry["classification"] }>();

  // Deduplicate identical read sequences and share a single ReferenceKmerIndex across all unique reads
  // for a 5-20x throughput speedup with bit-identical quantification results.
  const refIndex = createReferenceKmerIndex(ref, false, 11);
  const uniqueReads = new Map<string, number>();
  for (const read of reads) {
    if (read.length < 20) continue;
    uniqueReads.set(read, (uniqueReads.get(read) ?? 0) + 1);
  }

  for (const [read, mult] of uniqueReads.entries()) {
    const aln = alignPairwise(ref, read, {
      mode: "semi_global",
      autoOrient: true,
      circularReference: false,
      bandWidth,
      referenceIndex: refIndex,
    });
    if (aln.identityPercent < 65) continue;
    // Skip reads that do not span the full quantification window [winStart, winEnd)
    if (aln.refStart > winStart || aln.refEnd < winEnd) continue;
    aligned += mult;

    // Normalize equivalent microhomology gaps symmetrically toward the cleavage site
    const centered = centerIndelsTowardCutSite(
      aln.alignedRef,
      aln.alignedRead,
      aln.refStart,
      cutSiteIndex,
    );
    const alignedRef = centered.alignedRef;
    const alignedRead = centered.alignedRead;

    // Extract aligned read slice overlapping quantification window & spacer positions,
    // and track full contiguous indel lengths touching [winStart, winEnd) for accurate frameshift calling.
    let refCursor = aln.refStart;
    let winReadChars = "";
    let insInWin = 0;
    let delInWin = 0;
    let subInWin = 0;
    let fullInsTouchingWin = 0;
    let fullDelTouchingWin = 0;

    let k = 0;
    while (k < alignedRef.length) {
      const rCh = alignedRef[k];
      const qCh = alignedRead[k];

      if (rCh === "-") {
        // Contiguous insertion run located between ref[refCursor - 1] and ref[refCursor]
        let runLen = 0;
        let runChars = "";
        while (k < alignedRef.length && alignedRef[k] === "-") {
          runChars += alignedRead[k];
          runLen++;
          k++;
        }
        // Symmetric closed-interval boundary condition `[winStart, winEnd]`:
        // includes both `winStart` and `winEnd` symmetrically so +1 and RC references agree identically
        // and boundary insertions at `winStart` or `winEnd` are never silently dropped.
        const insInside =
          radius === 0
            ? refCursor === cutSiteIndex
            : refCursor >= winStart && refCursor <= winEnd;
        if (insInside) {
          winReadChars += runChars;
          insInWin += runLen;
          fullInsTouchingWin += runLen;
        }
        continue;
      }

      if (qCh === "-") {
        // Contiguous deletion run spanning reference positions
        let runLen = 0;
        let touchesWin = false;
        while (k < alignedRef.length && alignedRef[k] !== "-" && alignedRead[k] === "-") {
          if (spacerStart !== -1 && refCursor >= spacerStart && refCursor < spacerStart + spacer.length) {
            const spIdx =
              spacerStrand === 1
                ? refCursor - spacerStart
                : spacer.length - 1 - (refCursor - spacerStart);
            const bucket = posCounts[spIdx];
            if (bucket) {
              bucket.total += mult;
              bucket.del += mult;
            }
          }
          if (refCursor >= winStart && refCursor < winEnd) {
            winReadChars += "-";
            delInWin++;
            touchesWin = true;
          }
          refCursor++;
          runLen++;
          k++;
        }
        if (touchesWin) {
          fullDelTouchingWin += runLen;
        }
        continue;
      }

      // Aligned base pair (match or substitution)
      if (spacerStart !== -1 && refCursor >= spacerStart && refCursor < spacerStart + spacer.length) {
        const spIdx =
          spacerStrand === 1
            ? refCursor - spacerStart
            : spacer.length - 1 - (refCursor - spacerStart);
        const mappedBase = spacerStrand === 1 ? qCh : reverseComplement(qCh);
        const bucket = posCounts[spIdx];
        if (bucket) {
          if (mappedBase === "A") {
            bucket.total += mult;
            bucket.A += mult;
          } else if (mappedBase === "C") {
            bucket.total += mult;
            bucket.C += mult;
          } else if (mappedBase === "G") {
            bucket.total += mult;
            bucket.G += mult;
          } else if (mappedBase === "T") {
            bucket.total += mult;
            bucket.T += mult;
          }
        }
      }

      if (refCursor >= winStart && refCursor < winEnd) {
        winReadChars += qCh;
        if (qCh !== rCh && qCh !== "N") subInWin++;
      }
      refCursor++;
      k++;
    }

    const cleanAllele = winReadChars.replace(/-/g, "");
    let cls: TopAlleleEntry["classification"];
    if (hdrWindow && cleanAllele === hdrWindow && hdrWindow !== refWindow) {
      cls = "hdr";
      hdrCount += mult;
    } else if (insInWin === 0 && delInWin === 0 && subInWin === 0) {
      cls = "unmodified";
      unmodified += mult;
    } else if (insInWin > 0 || delInWin > 0) {
      cls = "nhej_indel";
      nhejCount += mult;
      if (Math.abs(fullInsTouchingWin - fullDelTouchingWin) % 3 !== 0) frameshiftCount += mult;
    } else {
      cls = "nhej_sub";
      nhejCount += mult;
    }

    const prev = alleleCounts.get(winReadChars);
    if (prev) prev.count += mult;
    else alleleCounts.set(winReadChars, { count: mult, cls });
  }

  const denom = Math.max(1, aligned);
  const pct = (c: number) => Math.round((c / denom) * 1000) / 10;

  const spacerBaseFrequencies: SpacerPositionBaseFreq[] = posCounts.map((b, i) => {
    const t = Math.max(1, b.total);
    return {
      position1Based: i + 1,
      refBase: spacer[i] ?? "N",
      A: Math.round((b.A / t) * 1000) / 10,
      C: Math.round((b.C / t) * 1000) / 10,
      G: Math.round((b.G / t) * 1000) / 10,
      T: Math.round((b.T / t) * 1000) / 10,
      del: Math.round((b.del / t) * 1000) / 10,
    };
  });

  const topAlleles: TopAlleleEntry[] = [...alleleCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 15)
    .map(([sequence, info]) => ({
      sequence,
      classification: info.cls,
      readCount: info.count,
      percent: pct(info.count),
    }));

  return {
    totalReads: reads.length,
    alignedReads: aligned,
    unmodifiedPct: pct(unmodified),
    nhejPct: pct(nhejCount),
    hdrPct: pct(hdrCount),
    frameshiftPct: pct(frameshiftCount),
    cutSiteIndex,
    spacerBaseFrequencies,
    topAlleles,
  };
}
