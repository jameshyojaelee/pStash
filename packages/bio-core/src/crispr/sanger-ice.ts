/**
 * Sanger CRISPR Editing Deconvolution Engine (Synthego ICE / TIDE Algorithm).
 *
 * Takes an unedited wild-type control `.ab1` trace and an edited sample `.ab1` trace
 * (plus the target sgRNA spacer and optional HDR donor sequence), aligns the pre-cut
 * fluorescence baseline, constructs shifted indel trace templates for shifts k in [-15..+15],
 * and solves Non-Negative Least Squares (Lawson-Hanson NNLS) to quantify:
 * - Total Indel / Editing Efficiency (%)
 * - Knockout Score (% out-of-frame indels + large deletions)
 * - HDR Efficiency (%) when an HDR template is provided
 * - Model fit R² and per-indel contribution histogram
 */

import type { Ab1TraceData, BaseChannel } from "../types/alignment";
import { reverseComplement } from "../sequence/iupac";

export interface SangerIceOptions {
  /** 20-nt (or Cas-specific) guide spacer sequence (5'->3'). */
  guideSpacer: string;
  /** Optional expected HDR edited sequence spanning the cut window. */
  hdrSequence?: string;
  /** Maximum deletion/insertion size modeled (default: 15 bp). */
  maxIndelSize?: number;
  /** Inference window length downstream of cut site in bp (default: 80 bp). */
  inferenceWindowBp?: number;
}

export interface IndelContribution {
  /** 0 = WT unedited, negative = deletion bp, positive = insertion bp, "HDR" = knock-in. */
  indelSize: number | "HDR";
  label: string;
  percent: number;
  isFrameshift: boolean;
}

export interface SangerIceResult {
  ok: boolean;
  guideCutIndexControl: number;
  editingEfficiencyPct: number;
  knockoutScorePct: number;
  hdrEfficiencyPct: number;
  rSquared: number;
  contributions: IndelContribution[];
  warnings: string[];
}

const CHANNELS: BaseChannel[] = ["A", "C", "G", "T"];

function extractPerBaseFluorescence(trace: Ab1TraceData): number[][] {
  const n = trace.sequence.length;
  const rows: number[][] = [];
  for (let i = 0; i < n; i++) {
    const pk = trace.peakLocations[i] ?? i;
    const vec = CHANNELS.map((ch) => {
      const arr = trace.traces[ch];
      if (!arr || arr.length === 0) return trace.sequence[i] === ch ? 1000 : 0;
      const idx = Math.max(0, Math.min(arr.length - 1, pk));
      return Math.max(0, arr[idx] ?? 0);
    });
    const sum = vec[0] + vec[1] + vec[2] + vec[3];
    if (sum > 0) {
      rows.push([vec[0] / sum, vec[1] / sum, vec[2] / sum, vec[3] / sum]);
    } else {
      rows.push([0.25, 0.25, 0.25, 0.25]);
    }
  }
  return rows;
}

/**
 * Projected gradient descent NNLS solver: min_{x >= 0} || A x - b ||_2^2
 * Fast, numerically stable, and guarantees non-negative allele weights.
 */
function solveNnls(A: number[][], b: number[], iterations = 250): number[] {
  const m = A.length;
  const k = A[0]?.length ?? 0;
  if (m === 0 || k === 0) return [];

  // Precompute Gram matrix G = A^T A and c = A^T b
  const G: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const c = new Array<number>(k).fill(0);
  for (let r = 0; r < m; r++) {
    const row = A[r];
    const br = b[r];
    for (let i = 0; i < k; i++) {
      const ari = row[i];
      if (ari === 0) continue;
      c[i] += ari * br;
      for (let j = i; j < k; j++) {
        G[i][j] += ari * row[j];
      }
    }
  }
  for (let i = 0; i < k; i++) {
    for (let j = 0; j < i; j++) G[i][j] = G[j][i];
  }

  const x = new Array<number>(k).fill(0);
  x[0] = 1; // initialize at WT

  // Exact cyclic coordinate descent (Gauss-Seidel NNLS): converges rapidly even for collinear WT vs HDR columns
  for (let iter = 0; iter < iterations; iter++) {
    let maxDelta = 0;
    for (let i = 0; i < k; i++) {
      const diag = G[i][i];
      if (diag <= 1e-12) continue;
      let grad = -c[i];
      for (let j = 0; j < k; j++) grad += G[i][j] * x[j];
      const next = Math.max(0, x[i] - grad / diag);
      const d = Math.abs(next - x[i]);
      if (d > maxDelta) maxDelta = d;
      x[i] = next;
    }
    if (maxDelta < 1e-7) break;
  }
  return x;
}

interface AlignedHdrResult {
  windowSeq: string;
  /** Earliest control coordinate (< cutIdxCtrl + 2) where HDR differs from control, if any. */
  earliestUpstreamDiffCtrl: number | null;
}

function alignHdrToControl(
  ctrlSeq: string,
  hdrRaw: string,
  cutIdxCtrl: number,
): {
  hdrSeq: string;
  shift: number;
  earliestUpstreamDiffCtrl: number | null;
  hdrDelta: number | null;
} | null {
  const hdrClean = hdrRaw.toUpperCase().replace(/U/g, "T").replace(/[^ACGT]/g, "");
  if (hdrClean.length < 10) return null;

  const candidates = [hdrClean, reverseComplement(hdrClean)];
  for (const hdrSeq of candidates) {
    for (const k of [16, 14, 12, 10]) {
      if (cutIdxCtrl < k + 2 || hdrSeq.length < k) continue;
      for (let aEnd = cutIdxCtrl - 2; aEnd >= k; aEnd -= 2) {
        const aStart = aEnd - k;
        const kmer = ctrlSeq.slice(aStart, aEnd);
        if (kmer.includes("N")) continue;
        const hPos = hdrSeq.indexOf(kmer);
        if (hPos === -1) continue;
        const shift = hPos - aStart; // hdrIndex = ctrlIndex + shift
        // Check for upstream/cut-site substitutions in [max(0, cutIdxCtrl - 20), cutIdxCtrl + 2)
        const scanStart = Math.max(0, cutIdxCtrl - 20);
        const scanEnd = Math.min(ctrlSeq.length, cutIdxCtrl + 2);
        let earliestUpstreamDiffCtrl: number | null = null;
        for (let cPos = scanStart; cPos < scanEnd; cPos++) {
          const hIdx = cPos + shift;
          if (hIdx < 0 || hIdx >= hdrSeq.length) continue;
          const cb = ctrlSeq[cPos];
          const hb = hdrSeq[hIdx];
          if (cb !== "N" && hb !== "N" && cb !== hb) {
            earliestUpstreamDiffCtrl = cPos;
            break;
          }
        }
        // Detect net HDR indel length (hdrDelta) via downstream anchor matching ctrlSeq
        let hdrDelta: number | null = null;
        for (const rk of [14, 12, 10]) {
          if (hdrSeq.length < rk) continue;
          const tailStart = hdrSeq.length - rk;
          const tailKmer = hdrSeq.slice(tailStart);
          const ctrlTailPos = ctrlSeq.indexOf(tailKmer, Math.max(0, cutIdxCtrl - 5));
          if (ctrlTailPos !== -1) {
            hdrDelta = tailStart - ctrlTailPos - shift;
            break;
          }
        }
        return { hdrSeq, shift, earliestUpstreamDiffCtrl, hdrDelta };
      }
    }
  }
  return null;
}

function extractAlignedHdrWindow(
  ctrlSeq: string,
  aligned: { hdrSeq: string; shift: number } | null,
  hdrRaw: string,
  cutIdxCtrl: number,
  winStartCtrl: number,
  effWin: number,
): string | null {
  if (aligned) {
    const { hdrSeq, shift } = aligned;
    const hdrWinStart = winStartCtrl + shift;
    if (hdrWinStart >= 0 && hdrWinStart < hdrSeq.length) {
      let winSeq = hdrSeq.slice(hdrWinStart, hdrWinStart + effWin);
      if (winSeq.length < effWin) {
        for (const rk of [14, 12, 10]) {
          if (hdrSeq.length < rk) continue;
          const tailKmer = hdrSeq.slice(hdrSeq.length - rk);
          const ctrlTailPos = ctrlSeq.indexOf(tailKmer, Math.max(0, cutIdxCtrl - 5));
          if (ctrlTailPos !== -1) {
            const wtCont = ctrlSeq.slice(ctrlTailPos + rk);
            winSeq = (winSeq + wtCont).slice(0, effWin);
            break;
          }
        }
      }
      if (winSeq.length >= effWin) {
        return winSeq.slice(0, effWin);
      }
    }
  }

  // Backwards-compatible fallback when caller passes a pre-sliced window starting at winStartCtrl
  const hdrClean = hdrRaw.toUpperCase().replace(/U/g, "T").replace(/[^ACGT]/g, "");
  return hdrClean.length >= effWin ? hdrClean.slice(0, effWin) : null;
}

function findUpstreamAnchorOffset(
  ctrlSeq: string,
  editSeq: string,
  cutIdxCtrl: number,
): { offsetDelta: number; identity: number; matched: boolean; exact: boolean } {
  const upstreamEnd = Math.max(0, cutIdxCtrl - 5);
  const upstreamStart = Math.max(0, upstreamEnd - 120);
  const upstreamLen = upstreamEnd - upstreamStart;

  if (upstreamLen < 12) {
    return { offsetDelta: 0, identity: 1, matched: true, exact: false };
  }

  // Fast path: exact 18-bp anchor near cut site
  const fastStart = Math.max(0, cutIdxCtrl - 45);
  const fastLen = Math.min(18, Math.max(0, cutIdxCtrl - fastStart - 2));
  if (fastLen >= 10) {
    const fastAnchor = ctrlSeq.slice(fastStart, fastStart + fastLen);
    if (!fastAnchor.includes("N")) {
      const pos = editSeq.indexOf(fastAnchor);
      if (pos !== -1) {
        return { offsetDelta: pos - fastStart, identity: 1, matched: true, exact: true };
      }
    }
  }

  // Robust k-mer offset voting across upstream region (tolerates 'N' calls, SNPs, and large trim shifts)
  const votes = new Map<number, number>();
  const k = Math.min(12, Math.max(8, Math.floor(upstreamLen / 3)));
  const kmerIndex = new Map<string, number[]>();
  for (let p = 0; p + k <= editSeq.length; p++) {
    const km = editSeq.slice(p, p + k);
    if (km.includes("N")) continue;
    const arr = kmerIndex.get(km);
    if (arr) {
      if (arr.length < 8) arr.push(p);
    } else {
      kmerIndex.set(km, [p]);
    }
  }

  for (let c = upstreamStart; c + k <= upstreamEnd; c += 2) {
    const km = ctrlSeq.slice(c, c + k);
    if (km.includes("N")) continue;
    const hits = kmerIndex.get(km);
    if (!hits) continue;
    for (const e of hits) {
      const delta = e - c;
      votes.set(delta, (votes.get(delta) ?? 0) + 1);
    }
  }

  const evalIdentity = (delta: number): { id: number; compared: number } => {
    let matches = 0;
    let compared = 0;
    for (let c = upstreamStart; c < upstreamEnd; c++) {
      const e = c + delta;
      if (e < 0 || e >= editSeq.length) continue;
      const cb = ctrlSeq[c];
      const eb = editSeq[e];
      if (cb === "N" || eb === "N") continue;
      compared++;
      if (cb === eb) matches++;
    }
    return { id: compared > 0 ? matches / compared : 0, compared };
  };

  let bestDelta = 0;
  let bestIdentity = -1;
  let bestCompared = 0;

  const topCandidates = [...votes.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([d]) => d);
  if (!topCandidates.includes(0)) topCandidates.push(0);

  for (const delta of topCandidates) {
    const { id, compared } = evalIdentity(delta);
    if (compared >= Math.min(15, Math.floor(upstreamLen * 0.5)) && id > bestIdentity) {
      bestIdentity = id;
      bestDelta = delta;
      bestCompared = compared;
    }
  }

  const matched = bestCompared >= Math.min(15, Math.floor(upstreamLen * 0.5)) && bestIdentity >= 0.65;
  return {
    offsetDelta: bestDelta,
    identity: Math.max(0, bestIdentity),
    matched,
    exact: false,
  };
}

/**
 * Deconvolve edited vs. control Sanger `.ab1` chromatograms for CRISPR editing efficiency.
 */
export function deconvolveSangerEditing(
  controlTrace: Ab1TraceData,
  editedTrace: Ab1TraceData,
  options: SangerIceOptions,
): SangerIceResult {
  const warnings: string[] = [];
  const spacer = options.guideSpacer.toUpperCase().replace(/U/g, "T").replace(/[^ACGT]/g, "");
  const maxIndel = Math.max(5, Math.min(20, options.maxIndelSize ?? 15));
  const windowBp = Math.max(25, Math.min(140, options.inferenceWindowBp ?? 80));

  const ctrlSeq = controlTrace.sequence.toUpperCase();
  const editSeq = editedTrace.sequence.toUpperCase();

  // Locate guide in control trace (+1 or -1)
  let cutIdxCtrl = -1;
  const fwdPos = ctrlSeq.indexOf(spacer);
  if (fwdPos !== -1) {
    cutIdxCtrl = fwdPos + Math.max(1, spacer.length - 3);
  } else {
    const rcPos = ctrlSeq.indexOf(reverseComplement(spacer));
    if (rcPos !== -1) {
      cutIdxCtrl = rcPos + 3;
    }
  }

  if (cutIdxCtrl === -1) {
    return {
      ok: false,
      guideCutIndexControl: -1,
      editingEfficiencyPct: 0,
      knockoutScorePct: 0,
      hdrEfficiencyPct: 0,
      rSquared: 0,
      contributions: [],
      warnings: ["Guide spacer sequence was not found in the control Sanger trace."],
    };
  }

  // Align edited trace to control trace using robust upstream k-mer alignment
  const anchorResult = findUpstreamAnchorOffset(ctrlSeq, editSeq, cutIdxCtrl);
  if (!anchorResult.matched) {
    return {
      ok: false,
      guideCutIndexControl: cutIdxCtrl,
      editingEfficiencyPct: 0,
      knockoutScorePct: 0,
      hdrEfficiencyPct: 0,
      rSquared: 0,
      contributions: [],
      warnings: [
        `Failed to align edited trace to control upstream of cut site (best identity ${(anchorResult.identity * 100).toFixed(1)}%).`,
      ],
    };
  }
  if (!anchorResult.exact && anchorResult.identity < 0.92) {
    warnings.push(
      `Upstream anchor had minor base-call noise (identity ${(anchorResult.identity * 100).toFixed(1)}%); aligned by k-mer offset (${anchorResult.offsetDelta >= 0 ? "+" : ""}${anchorResult.offsetDelta} bp).`,
    );
  }
  const offsetDelta = anchorResult.offsetDelta;

  const ctrlFluoro = extractPerBaseFluorescence(controlTrace);
  const editFluoro = extractPerBaseFluorescence(editedTrace);

  // If HDR sequence edits bases upstream of cutIdxCtrl + 2 (e.g. seed/PAM substitution),
  // extend the inference window start upstream so those diagnostic HDR bases are included in NNLS.
  const alignedHdr = options.hdrSequence
    ? alignHdrToControl(ctrlSeq, options.hdrSequence, cutIdxCtrl)
    : null;
  const baseWinStart = cutIdxCtrl + 2;
  const hdrStartCandidate =
    alignedHdr && alignedHdr.earliestUpstreamDiffCtrl !== null
      ? Math.max(0, alignedHdr.earliestUpstreamDiffCtrl - 2)
      : baseWinStart;
  const winStartCtrl = Math.max(
    Math.max(0, -offsetDelta),
    Math.min(baseWinStart, hdrStartCandidate),
  );
  const upstreamExtension = Math.max(0, baseWinStart - winStartCtrl);

  const maxAvailCtrl = ctrlFluoro.length - winStartCtrl - maxIndel - 2;
  const maxAvailEdit = editFluoro.length - (winStartCtrl + offsetDelta) - 2;
  const effWin = Math.min(windowBp + upstreamExtension, maxAvailCtrl, maxAvailEdit);

  if (effWin < 15) {
    return {
      ok: false,
      guideCutIndexControl: cutIdxCtrl,
      editingEfficiencyPct: 0,
      knockoutScorePct: 0,
      hdrEfficiencyPct: 0,
      rSquared: 0,
      contributions: [],
      warnings: ["Insufficient Sanger trace length downstream of the cut site for ICE deconvolution."],
    };
  }

  // Build candidate shift list: 0 (WT), deletions (-1..-maxIndel), insertions (+1..+maxIndel), and optional HDR.
  // When an HDR knock-in has a non-zero net length shift `hdrDelta` (e.g. +14 bp knock-in), exclude the
  // collinear generic shift `k = hdrDelta` (matching Synthego ICE's proposal filter) so HDR signal does
  // not leak into the generic `+hdrDelta bp` indel column.
  const hdrWindowSeq = options.hdrSequence
    ? extractAlignedHdrWindow(ctrlSeq, alignedHdr, options.hdrSequence, cutIdxCtrl, winStartCtrl, effWin)
    : null;
  const hasHdr = Boolean(hdrWindowSeq && hdrWindowSeq.length >= effWin);
  const collinearHdrShift =
    hasHdr && alignedHdr && alignedHdr.hdrDelta !== null && alignedHdr.hdrDelta !== 0
      ? alignedHdr.hdrDelta
      : null;

  const shifts: Array<number | "HDR"> = [0];
  for (let k = 1; k <= maxIndel; k++) {
    if (-k !== collinearHdrShift) shifts.push(-k);
    if (k !== collinearHdrShift) shifts.push(k);
  }
  if (hasHdr) shifts.push("HDR");

  // Assemble NNLS matrix A (4*effWin rows x shifts.length cols) and observation vector b
  const A: number[][] = [];
  const b: number[] = [];

  for (let p = 0; p < effWin; p++) {
    const ctrlPos = winStartCtrl + p;
    const editIdx = ctrlPos + offsetDelta;
    const obsVec = editFluoro[editIdx];
    const relFromBase = ctrlPos - baseWinStart;
    for (let ch = 0; ch < 4; ch++) {
      const row: number[] = [];
      for (const sh of shifts) {
        if (sh === "HDR" && hdrWindowSeq) {
          const base = hdrWindowSeq[p] ?? "N";
          row.push(CHANNELS[ch] === base ? 1 : 0);
        } else if (typeof sh === "number") {
          // Upstream of the downstream decomposition boundary (ctrlPos < cutIdxCtrl + 2),
          // cut-site NHEJ indel alleles have not shifted the chromatogram yet and match WT control.
          if (sh === 0 || relFromBase < 0) {
            row.push(ctrlPos >= 0 && ctrlPos < ctrlFluoro.length ? ctrlFluoro[ctrlPos][ch] : 0.25);
          } else {
            // Deletion of d bases (sh = -d) shifts downstream control trace left by d (reads ctrl[pos + d])
            // Insertion of i bases (sh = +i) shifts downstream control trace right by i (reads ctrl[pos - i])
            // Inserted bases occupy [0, sh - 2) relative to baseWinStart = cutIdxCtrl + 2
            const srcIdx = ctrlPos - sh;
            if (sh > 0 && relFromBase < sh - 2) {
              row.push(0.25);
            } else if (srcIdx >= 0 && srcIdx < ctrlFluoro.length) {
              row.push(ctrlFluoro[srcIdx][ch]);
            } else {
              row.push(0.25);
            }
          }
        }
      }
      A.push(row);
      b.push(obsVec[ch]);
    }
  }

  const rawWeights = solveNnls(A, b, 300);
  const weightSum = rawWeights.reduce((acc, w) => acc + w, 0) || 1;
  const normWeights = rawWeights.map((w) => w / weightSum);

  // Compute R² fit quality
  const bMean = b.reduce((acc, v) => acc + v, 0) / Math.max(1, b.length);
  let ssRes = 0;
  let ssTot = 0;
  for (let r = 0; r < A.length; r++) {
    let pred = 0;
    for (let c = 0; c < rawWeights.length; c++) pred += A[r][c] * rawWeights[c];
    ssRes += (b[r] - pred) ** 2;
    ssTot += (b[r] - bMean) ** 2;
  }
  const rSquared = Math.max(0, Math.min(1, Math.round((1 - ssRes / Math.max(1e-9, ssTot)) * 1000) / 1000));

  const contributions: IndelContribution[] = [];
  let wtPct = 0;
  let hdrPct = 0;
  let koPct = 0;

  for (let i = 0; i < shifts.length; i++) {
    const pct = Math.round(normWeights[i] * 1000) / 10;
    const sh = shifts[i];
    if (sh === 0) {
      wtPct = pct;
    } else if (sh === "HDR") {
      hdrPct = pct;
    }
    if (pct >= 1.0 || sh === 0) {
      const isFs =
        typeof sh === "number" && sh !== 0 && (Math.abs(sh) % 3 !== 0 || Math.abs(sh) >= 21);
      if (isFs) koPct += pct;
      contributions.push({
        indelSize: sh,
        label: sh === 0 ? "WT (Unedited)" : sh === "HDR" ? "HDR Knock-in" : sh > 0 ? `+${sh} bp` : `${sh} bp`,
        percent: pct,
        isFrameshift: isFs,
      });
    }
  }

  contributions.sort((a, b) => b.percent - a.percent);
  const editingEfficiencyPct = Math.max(0, Math.min(100, Math.round((100 - wtPct) * 10) / 10));

  return {
    ok: true,
    guideCutIndexControl: cutIdxCtrl,
    editingEfficiencyPct,
    knockoutScorePct: Math.min(100, Math.round(koPct * 10) / 10),
    hdrEfficiencyPct: Math.round(hdrPct * 10) / 10,
    rSquared,
    contributions,
    warnings,
  };
}
