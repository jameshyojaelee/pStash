/**
 * Prime Editing (`pegRNA` / `epegRNA` + PE3/PE3b nicking `ngRNA`) Designer (`@pstash/bio-core`).
 *
 * Designs complete engineered prime editing guides:
 * - Locates optimal SpCas9-H840A (`NGG`) or SpRY (`NRN`) nicking spacers near the edit locus
 * - Optimizes 3' Primer Binding Site (PBS, 9–16 nt, target Tm ~37–42°C)
 * - Designs Reverse Transcriptase Template (RTT, 10–28 nt) incorporating desired substitution,
 *   insertion, or deletion plus optional silent PAM disruption to prevent nickase re-cutting
 * - Appends optional `epegRNA` 3' stability motif (`tevopreQ1` or `mpknot`) with linker folding screen
 * - Auto-pairs PE3 / PE3b opposite-strand nicking `ngRNA` (40–100 bp downstream)
 * - Outputs ready-to-order Golden Gate cloning oligos (`pU6-pegRNA-GG-acceptor` BsaI)
 */

import type { Construct } from "../types/index";
import { gcContent, iupacMatches, reverseComplement } from "../sequence/iupac";
import { calculateTm } from "../thermodynamics/tm";
import { foldRnaMfe } from "../rna/folding";

export type PrimeEditMode = "substitution" | "insertion" | "deletion";
export type EpegMotif = "tevopreQ1" | "mpknot" | "none";

export interface PrimeEditingOptions {
  /** 0-indexed edit start coordinate on the construct. */
  editPosition: number;
  mode: PrimeEditMode;
  /** Number of reference bases replaced or deleted (0 for insertion). */
  refLength?: number;
  /** Replacement or inserted DNA sequence (5'->3' on forward strand). */
  newSequence?: string;
  /** Target PBS length (default: auto-select 11-15 nt closest to 40°C Tm). */
  pbsLength?: number;
  /** Post-edit homology arm length in RT template (default: 10 nt). */
  rttHomologyLength?: number;
  /** Structured 3' epegRNA protection motif (default: "tevopreQ1"). */
  epegMotif?: EpegMotif;
  /** Allow near-PAMless SpRY (NRN) spacers if no canonical NGG is in range. */
  useSpRY?: boolean;
  maxDesigns?: number;
}

export interface PrimeEditingDesign {
  id: string;
  casEnzyme: "SpCas9-H840A" | "SpRY-H840A";
  spacer: string;
  pam: string;
  strand: 1 | -1;
  nickPosition: number;
  nickToEditDistance: number;
  pbsSequence: string;
  pbsLength: number;
  pbsTm: number;
  rttSequence: string;
  rttLength: number;
  /** 3' extension (`RTT + PBS`, 5'->3' RNA orientation) before optional epegRNA motif. */
  extension3Prime: string;
  epegMotif: EpegMotif;
  epegLinker?: string;
  fullPegRna: string;
  /** PE3 opposite-strand nicking guide RNA (if found 40-100 bp away). */
  pe3NickGuide?: {
    spacer: string;
    pam: string;
    nickPosition: number;
    distanceFromPegNick: number;
  };
  /** Ready-to-order BsaI Golden Gate oligos for pU6-pegRNA-GG-acceptor. */
  cloningOligos: {
    spacerForward: string;
    spacerReverse: string;
    extensionForward: string;
    extensionReverse: string;
  };
  score: number;
  warnings: string[];
}

export interface PrimeEditingResult {
  constructId: string;
  editPosition: number;
  mode: PrimeEditMode;
  designs: PrimeEditingDesign[];
  warnings: string[];
}

const TEVOPREQ1_MOTIF = "CGCGGTTCTATCTAGTTACGCGTTAAACCAACTAGAA";
const MPKNOT_MOTIF = "GGGTCAGGCCGGCGAAAGUCGCCACAGUUUGGGGAAAUUGCACUAUCCCC";
const PEGRNA_SCAFFOLD =
  "GTTTTAGAGCTAGAAATAGCAAGTTAAAATAAGGCTAGTCCGTTATCAACTTGAAAAAGTGGCACCGAGTCGGTGC";
const EPEG_LINKERS = ["GTGAACAA", "AATCGACG", "CGAATTCA", "TCAGCGAT", "AGCTGCTA"];

/**
 * Design ranked Prime Editing pegRNA / epegRNA + PE3 nicking guide sets.
 */
export function designPrimeEditing(
  construct: Construct,
  options: PrimeEditingOptions,
): PrimeEditingResult {
  const seq = construct.sequence.toUpperCase().replace(/U/g, "T");
  const n = seq.length;
  const editPos = Math.max(0, Math.min(n - 1, options.editPosition));
  const refLen =
    options.mode === "insertion" ? 0 : Math.max(1, options.refLength ?? 1);
  const newSeq =
    options.mode === "deletion"
      ? ""
      : (options.newSequence ?? "").toUpperCase().replace(/[^ACGT]/g, "");
  const rttHomology = Math.max(7, Math.min(20, options.rttHomologyLength ?? 10));
  const epegMotif: EpegMotif = options.epegMotif ?? "tevopreQ1";
  const maxDesigns = options.maxDesigns ?? 8;
  const pamPattern = options.useSpRY ? "NRN" : "NGG";
  const casLabel: PrimeEditingDesign["casEnzyme"] = options.useSpRY
    ? "SpRY-H840A"
    : "SpCas9-H840A";

  const warnings: string[] = [];
  if (n < 80) {
    return {
      constructId: construct.id,
      editPosition: editPos,
      mode: options.mode,
      designs: [],
      warnings: ["Construct too short (< 80 bp) for Prime Editing design."],
    };
  }

  if (options.mode !== "deletion" && newSeq.length === 0) {
    return {
      constructId: construct.id,
      editPosition: editPos,
      mode: options.mode,
      designs: [],
      warnings: [`newSequence cannot be empty for Prime Editing ${options.mode} mode.`],
    };
  }
  if (options.mode === "substitution" && newSeq === seq.slice(editPos, editPos + refLen)) {
    return {
      constructId: construct.id,
      editPosition: editPos,
      mode: options.mode,
      designs: [],
      warnings: ["Replacement sequence is identical to the wild-type reference (no-op edit)."],
    };
  }

  // Construct the edited full sequence so RTT extraction is exact for sub/ins/del
  const editedSeq = seq.slice(0, editPos) + newSeq + seq.slice(editPos + refLen);
  const deltaLen = newSeq.length - refLen;

  const designs: PrimeEditingDesign[] = [];

  // Search forward (+1) spacers whose nick (spacerEnd - 3) is 0..18 bp upstream of editPos
  for (let start = Math.max(0, editPos - 36); start <= Math.min(n - 23, editPos + 5); start++) {
    const spacerEnd = start + 20;
    const pam = seq.slice(spacerEnd, spacerEnd + 3);
    if (pam.length < 3 || !iupacMatches(pamPattern, pam)) continue;

    const nickPos = spacerEnd - 3; // Cas9 H840A nicks non-target (+1) strand 3 bp upstream of PAM
    const nickToEdit = editPos - nickPos;
    if (nickToEdit < 0 || nickToEdit > 18) continue;

    const spacer = seq.slice(start, spacerEnd);
    const design = buildSinglePegDesign({
      id: `peg-fwd-${start}`,
      casLabel,
      spacer,
      pam,
      strand: 1,
      nickPos,
      nickToEdit,
      refSeq: seq,
      editedSeq,
      editPos,
      newSeqLen: newSeq.length,
      deltaLen,
      pbsLengthOverride: options.pbsLength,
      rttHomology,
      epegMotif,
      useSpRY: Boolean(options.useSpRY),
    });
    if (design) designs.push(design);
  }

  // Search reverse (-1) spacers whose nick is 0..18 bp downstream of edit end
  const editEnd = editPos + refLen;
  for (let pamStart = Math.max(0, editEnd - 6); pamStart <= Math.min(n - 23, editEnd + 36); pamStart++) {
    const pamRevComp = reverseComplement(seq.slice(pamStart, pamStart + 3));
    if (!iupacMatches(pamPattern, pamRevComp)) continue;
    const spacerStart = pamStart + 3;
    const spacerEnd = spacerStart + 20;
    if (spacerEnd > n) continue;

    const nickPos = spacerStart + 3; // nick on -1 strand 3 bp downstream of PAM on +1 coordinates
    const nickToEdit = nickPos - editEnd;
    if (nickToEdit < 0 || nickToEdit > 18) continue;

    const spacer = reverseComplement(seq.slice(spacerStart, spacerEnd));
    // Mirror sequences so the exact same RTT/PBS builder works in target-strand coordinates
    const rcRef = reverseComplement(seq);
    const rcEdited = reverseComplement(editedSeq);
    const rcNickPos = n - nickPos;
    const rcEditPos = n - editEnd;

    const design = buildSinglePegDesign({
      id: `peg-rev-${pamStart}`,
      casLabel,
      spacer,
      pam: pamRevComp,
      strand: -1,
      nickPos,
      nickToEdit,
      refSeq: rcRef,
      editedSeq: rcEdited,
      editPos: rcEditPos,
      newSeqLen: newSeq.length,
      deltaLen,
      pbsLengthOverride: options.pbsLength,
      rttHomology,
      epegMotif,
      useSpRY: Boolean(options.useSpRY),
      origSeqForPe3: seq,
    });
    if (design) designs.push(design);
  }

  designs.sort((a, b) => b.score - a.score);
  if (designs.length === 0) {
    warnings.push(
      `No ${pamPattern} spacers found within 18 bp of bp ${editPos + 1}. Try enabling SpRY (NRN).`,
    );
  }

  return {
    constructId: construct.id,
    editPosition: editPos,
    mode: options.mode,
    designs: designs.slice(0, maxDesigns),
    warnings,
  };
}

function buildSinglePegDesign(ctx: {
  id: string;
  casLabel: PrimeEditingDesign["casEnzyme"];
  spacer: string;
  pam: string;
  strand: 1 | -1;
  nickPos: number;
  nickToEdit: number;
  refSeq: string;
  editedSeq: string;
  editPos: number;
  newSeqLen: number;
  deltaLen: number;
  pbsLengthOverride?: number;
  rttHomology: number;
  epegMotif: EpegMotif;
  useSpRY?: boolean;
  origSeqForPe3?: string;
}): PrimeEditingDesign | null {
  const { refSeq, editedSeq } = ctx;
  const localNick = ctx.strand === 1 ? ctx.nickPos : refSeq.length - ctx.nickPos;
  if (localNick < 18 || localNick + 25 > editedSeq.length) return null;

  const warnings: string[] = [];

  // 1. Optimize PBS (8-18 nt upstream of nick, targeting ~40°C Tm under Taq/physiological salt)
  let bestPbsLen = ctx.pbsLengthOverride ?? 13;
  let bestPbsTm = 0;
  let bestPbsDna = "";
  if (ctx.pbsLengthOverride !== undefined) {
    const rawReq = Math.floor(ctx.pbsLengthOverride);
    const clampedLen = Math.max(8, Math.min(18, rawReq));
    if (clampedLen !== rawReq) {
      warnings.push(
        `Requested pbsLength (${rawReq} nt) clamped to valid prime-editing range [8–18 nt] (${clampedLen} nt).`,
      );
    }
    if (clampedLen > localNick) return null;
    bestPbsLen = clampedLen;
    const slice = refSeq.slice(localNick - bestPbsLen, localNick);
    bestPbsDna = reverseComplement(slice);
    bestPbsTm = calculateTm(bestPbsDna, { polymerase: "taq" }).tm;
  } else {
    let bestDelta = Infinity;
    for (let L = 10; L <= 15; L++) {
      if (localNick - L < 0) continue;
      const cand = reverseComplement(refSeq.slice(localNick - L, localNick));
      const tm = calculateTm(cand, { polymerase: "taq" }).tm;
      const delta = Math.abs(tm - 40);
      if (delta < bestDelta) {
        bestDelta = delta;
        bestPbsLen = L;
        bestPbsTm = tm;
        bestPbsDna = cand;
      }
    }
  }

  // 2. Build RTT: from nick through edit + post-edit homology arm on edited strand (reverse-complemented for 3' extension)
  const rttEnd = Math.min(
    editedSeq.length,
    ctx.editPos + ctx.newSeqLen + ctx.rttHomology,
  );
  const rttSense = editedSeq.slice(localNick, rttEnd);
  if (rttSense.length < 8) return null;
  const rttDna = reverseComplement(rttSense);
  const extension3Prime = `${rttDna}${bestPbsDna}`;

  // 3. Pick best epegRNA linker minimizing PBS-linker folding
  let chosenLinker: string | undefined;
  let motifTail = "";
  if (ctx.epegMotif !== "none") {
    const motifSeq = ctx.epegMotif === "tevopreQ1" ? TEVOPREQ1_MOTIF : MPKNOT_MOTIF;
    let bestLinker = EPEG_LINKERS[0];
    let leastStableMfe = -Infinity;
    for (const linker of EPEG_LINKERS) {
      const f = foldRnaMfe(`${bestPbsDna}${linker}`, 40);
      if (f.mfeKcalMol > leastStableMfe) {
        leastStableMfe = f.mfeKcalMol;
        bestLinker = linker;
      }
    }
    chosenLinker = bestLinker;
    motifTail = `${bestLinker}${motifSeq}`;
  }

  const fullPegRna = `${ctx.spacer}${PEGRNA_SCAFFOLD}${extension3Prime}${motifTail}`.replace(/T/g, "U");

  // 4. Find PE3 opposite-strand nicking guide with nick distance strictly in [40, 100] bp.
  // Prefer canonical NGG first; if useSpRY is enabled and no NGG exists in range, fall back to SpRY NRN.
  const origSeq = ctx.origSeqForPe3 ?? refSeq;
  const pe3Patterns = ctx.useSpRY ? ["NGG", "NRN"] : ["NGG"];
  let pe3NickGuide: PrimeEditingDesign["pe3NickGuide"];
  for (const pe3PamPattern of pe3Patterns) {
    if (pe3NickGuide) break;
    if (ctx.strand === 1) {
      // Opposite strand is -1: PAM is at [pos, pos+3), nick is at pos + 6 -> dist = pos + 6 - ctx.nickPos in [40, 100]
      const minPos = Math.max(0, ctx.nickPos + 40 - 6);
      const maxPos = Math.min(origSeq.length - 23, ctx.nickPos + 100 - 6);
      for (let pos = minPos; pos <= maxPos; pos++) {
        const pamRc = reverseComplement(origSeq.slice(pos, pos + 3));
        if (iupacMatches(pe3PamPattern, pamRc)) {
          const nickPosition = pos + 6;
          const dist = nickPosition - ctx.nickPos;
          if (dist < 40 || dist > 100) continue;
          const sp = reverseComplement(origSeq.slice(pos + 3, pos + 23));
          pe3NickGuide = {
            spacer: sp,
            pam: pamRc,
            nickPosition,
            distanceFromPegNick: dist,
          };
          break;
        }
      }
    } else {
      // Opposite strand is +1: spacer is [pos, pos+20), PAM [pos+20, pos+23), nick is at pos + 17
      // dist = ctx.nickPos - (pos + 17) in [40, 100] <=> pos in [ctx.nickPos - 117, ctx.nickPos - 57]
      const minPos = Math.max(0, ctx.nickPos - 117);
      const maxPos = Math.min(origSeq.length - 23, ctx.nickPos - 57);
      for (let pos = minPos; pos <= maxPos; pos++) {
        const pam = origSeq.slice(pos + 20, pos + 23);
        if (pam.length === 3 && iupacMatches(pe3PamPattern, pam)) {
          const nickPosition = pos + 17;
          const dist = ctx.nickPos - nickPosition;
          if (dist < 40 || dist > 100) continue;
          const sp = origSeq.slice(pos, pos + 20);
          pe3NickGuide = {
            spacer: sp,
            pam,
            nickPosition,
            distanceFromPegNick: dist,
          };
          break;
        }
      }
    }
  }

  // 5. Score design (closer nick-to-edit, balanced GC, avoid 5'-C on RTT which inhibits pegRNA, avoid TTTT)
  let score = 92 - ctx.nickToEdit * 2.2 - Math.abs(bestPbsTm - 40) * 1.1;
  if (rttDna.startsWith("C")) {
    score -= 12;
    warnings.push("First 5′ base of RTT is C (can pair with G81 of sgRNA scaffold — consider extending RTT by 1 nt).");
  }
  if (extension3Prime.includes("TTTT") || ctx.spacer.includes("TTTT")) {
    score -= 20;
    warnings.push("Contains Pol III TTTT termination motif.");
  }
  const extGc = gcContent(extension3Prime);
  if (extGc < 30 || extGc > 70) {
    score -= 10;
    warnings.push(`3′ extension GC (${extGc.toFixed(0)}%) outside 30–70% sweet spot.`);
  }
  if (pe3NickGuide) score += 5;

  // Standard pU6-pegRNA-GG-acceptor (Addgene #132777) BsaI overhangs; include epegLinker + epegMotif (DNA alphabet) when enabled
  const spacerForOligo = ctx.spacer.startsWith("G") ? ctx.spacer : `G${ctx.spacer}`;
  const motifTailDna = motifTail.replace(/U/g, "T");
  const extensionForOligo =
    ctx.epegMotif !== "none" ? `${extension3Prime}${motifTailDna}` : extension3Prime;
  const cloningOligos = {
    spacerForward: `CACC${spacerForOligo}GTTTT`,
    spacerReverse: `CTCTAAAAC${reverseComplement(spacerForOligo)}`,
    extensionForward: `GTGC${extensionForOligo}`,
    extensionReverse: `AAAA${reverseComplement(extensionForOligo)}`,
  };

  return {
    id: ctx.id,
    casEnzyme: ctx.casLabel,
    spacer: ctx.spacer,
    pam: ctx.pam,
    strand: ctx.strand,
    nickPosition: ctx.nickPos,
    nickToEditDistance: ctx.nickToEdit,
    pbsSequence: bestPbsDna,
    pbsLength: bestPbsLen,
    pbsTm: Math.round(bestPbsTm * 10) / 10,
    rttSequence: rttDna,
    rttLength: rttDna.length,
    extension3Prime,
    epegMotif: ctx.epegMotif,
    epegLinker: chosenLinker,
    fullPegRna,
    pe3NickGuide,
    cloningOligos,
    score: Math.max(5, Math.min(99, Math.round(score * 10) / 10)),
    warnings,
  };
}
