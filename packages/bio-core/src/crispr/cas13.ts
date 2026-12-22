/**
 * Cas13 RNA-Targeting Guide Designer (`RfxCas13d` / CasRx, `LwaCas13a`, `PspCas13b`).
 *
 * Implements Wessels et al. (Nature Biotech 2020) / CasRx-inspired RNA guide scoring:
 * - Targets the sense mRNA strand natively on `.rna` constructs AND strand-aware on `.dna` CDSs
 * - Evaluates crRNA Direct-Repeat + Spacer folding integrity (penalizes spacer–DR self-pairing)
 * - Evaluates local target-RNA accessibility (unpaired fraction / MFE around target window)
 * - Scores Cas13d seed-region sensitivity (spacer nt 15–21), GC balance, G-quadruplexes (`GGGG`),
 *   homopolymers, and Pol III `TTTT` terminators
 * - Generates ready-to-order duplex cloning oligos for `pXR003` (BbsI) & `pLentiRNAGuide` (BsmBI)
 *   plus full-length IVT / synthetic crRNA (`DR + spacer` or `spacer + DR` for Cas13b)
 */

import { CAS_ENZYMES, CRISPR_CLONING_VECTORS } from "@pstash/bio-data";
import type { Construct, CrisprGuide, Feature } from "../types/construct";
import type { CasEnzymeType, CrisprOptions, CrisprResult } from "../types/crispr";
import { gcContent, iupacMatches, reverseComplement } from "../sequence/iupac";
import { sliceCircular } from "../sequence/operations";
import { foldRnaMfe } from "../rna/folding";

export type Cas13EnzymeType = "RfxCas13d" | "LwaCas13a" | "PspCas13b";

export interface Cas13GuideMetadata {
  /** Sense target mRNA sequence (5'->3', U alphabet). */
  targetMrna: string;
  /** Antisense crRNA guide spacer (5'->3', U alphabet, reverse-complement of target mRNA). */
  guideRnaSpacer: string;
  /** Full-length IVT / synthetic crRNA (DR + spacer for Cas13d/a; spacer + DR for Cas13b). */
  fullCrRna: string;
  /** Direct repeat folding integrity score (0-100; 100 = DR hairpin preserved cleanly). */
  drIntegrityScore: number;
  /** Local target-RNA accessibility score (0-100; higher = less tightly folded target mRNA). */
  targetAccessibilityScore: number;
  /** Seed-region quality score (Cas13d nt 15-21). */
  seedScore: number;
  hasGQuadruplex: boolean;
  pfsContext: string;
  /** True when the guide spans across an exon-exon splice junction on a multi-exon DNA CDS. */
  isSpliceJunction?: boolean;
  /** Disjoint genomic exon intervals covered by this guide when targeting a multi-exon DNA CDS. */
  exonSegments?: Array<{ start: number; end: number }>;
  pXR003Oligos: { forward: string; reverse: string };
  pLentiRNAGuideOligos: { forward: string; reverse: string };
  pC0043Oligos?: { forward: string; reverse: string };
}

export interface Cas13Guide extends CrisprGuide {
  cas13: Cas13GuideMetadata;
}

export interface Cas13Result extends CrisprResult {
  guides: Cas13Guide[];
}

export function isCas13Enzyme(enzyme: CasEnzymeType | string): enzyme is Cas13EnzymeType {
  return enzyme === "RfxCas13d" || enzyme === "LwaCas13a" || enzyme === "PspCas13b";
}

function toRna(seq: string): string {
  return seq.toUpperCase().replace(/T/g, "U");
}

function toDna(seq: string): string {
  return seq.toUpperCase().replace(/U/g, "T");
}

function resolveSenseTarget(
  construct: Construct,
  options: Omit<CrisprOptions, "cloningVector"> & { cloningVector?: string },
  warnings: string[],
): {
  senseDna: string;
  offsetStart: number;
  targetEnd: number;
  senseCoords: number[];
  strand: 1 | -1;
  targetName: string;
  found: boolean;
} {
  const fullDna = toDna(construct.sequence);
  const n = fullDna.length;
  const circular = construct.topology === "circular";

  const sliceRange = (
    rawStart: number | undefined,
    rawEnd: number | undefined,
  ): {
    senseDna: string;
    offsetStart: number;
    targetEnd: number;
    senseCoords: number[];
    found: boolean;
  } => {
    if (n === 0) {
      return { senseDna: "", offsetStart: 0, targetEnd: 0, senseCoords: [], found: false };
    }
    const start = rawStart ?? 0;
    const end = rawEnd ?? n;

    if (start <= end) {
      const s = Math.max(0, Math.min(n, start));
      const e = Math.max(0, Math.min(n, end));
      const senseCoords: number[] = [];
      for (let i = s; i < e; i++) senseCoords.push(i);
      return {
        senseDna: fullDna.slice(s, e),
        offsetStart: s,
        targetEnd: e,
        senseCoords,
        found: e > s,
      };
    }

    if (circular) {
      const s0 = ((start % n) + n) % n;
      const e0 = ((end % n) + n) % n;
      const senseCoords: number[] = [];
      for (let i = s0; i < n; i++) senseCoords.push(i);
      for (let i = 0; i < e0; i++) senseCoords.push(i);
      return {
        senseDna: sliceCircular(fullDna, s0, e0, "circular"),
        offsetStart: s0,
        targetEnd: e0,
        senseCoords,
        found: senseCoords.length > 0,
      };
    }

    warnings.push(`Invalid linear target range [${start}, ${end}).`);
    return { senseDna: "", offsetStart: 0, targetEnd: 0, senseCoords: [], found: false };
  };

  if (construct.moleculeType === "RNA" && !options.targetFeatureName) {
    const sliced = sliceRange(options.targetStart, options.targetEnd);
    return {
      ...sliced,
      strand: 1,
      targetName: construct.name,
    };
  }

  // On DNA constructs (or when targetFeatureName is explicitly provided), resolve target CDS feature
  // (strand-aware, spliced multi-exon & circular-wrap safe) or explicit range
  let targetFeat: Feature | undefined;
  if (options.targetFeatureName) {
    const query = options.targetFeatureName.trim().toLowerCase();
    targetFeat =
      construct.features.find(
        (f) =>
          f.name.toLowerCase() === query ||
          (f.label && f.label.toLowerCase() === query),
      ) ??
      construct.features.find(
        (f) =>
          f.name.toLowerCase().includes(query) ||
          (f.label && f.label.toLowerCase().includes(query)),
      );
    if (!targetFeat || targetFeat.segments.length === 0) {
      warnings.push(
        `Target feature "${options.targetFeatureName}" was not found on construct "${construct.name}".`,
      );
      return {
        senseDna: "",
        offsetStart: 0,
        targetEnd: 0,
        senseCoords: [],
        strand: 1,
        targetName: options.targetFeatureName,
        found: false,
      };
    }
  } else if (options.targetStart !== undefined && options.targetEnd !== undefined) {
    const reqStart = options.targetStart;
    const reqEnd = options.targetEnd;
    if (reqStart <= reqEnd) {
      targetFeat = construct.features.find(
        (f) =>
          (f.type === "CDS" || f.type === "reporter" || f.type === "gene") &&
          f.segments.some((s) =>
            s.start <= s.end
              ? s.start <= reqStart && s.end >= reqEnd
              : reqStart >= s.start || reqEnd <= s.end,
          ),
      );
    } else if (circular && n > 0) {
      const s0 = ((reqStart % n) + n) % n;
      const e0 = ((reqEnd % n) + n) % n;
      targetFeat = construct.features.find((f) => {
        if (f.type !== "CDS" && f.type !== "reporter" && f.type !== "gene") {
          return false;
        }
        if (s0 <= e0) {
          return f.segments.some((s) =>
            s.start <= s.end
              ? s.start <= s0 && s.end >= e0
              : s0 >= s.start || e0 <= s.end,
          );
        }
        if (
          f.segments.some((s) =>
            s.start <= s.end
              ? s.start <= 0 && s.end >= n
              : s.start <= s0 && e0 <= s.end,
          )
        ) {
          return true;
        }
        // Also support multi-segment features explicitly split at the origin boundary
        const covered = new Uint8Array(n);
        for (const s of f.segments) {
          if (s.start <= s.end) {
            const lo = Math.max(0, s.start);
            const hi = Math.min(n, s.end);
            for (let i = lo; i < hi; i++) covered[i] = 1;
          } else {
            for (let i = Math.max(0, s.start); i < n; i++) covered[i] = 1;
            for (let i = 0; i < Math.min(n, s.end); i++) covered[i] = 1;
          }
        }
        for (let i = s0; i < n; i++) if (!covered[i]) return false;
        for (let i = 0; i < e0; i++) if (!covered[i]) return false;
        return true;
      });
    }
  } else {
    targetFeat = construct.features.find(
      (f) => (f.type === "CDS" || f.type === "reporter") && f.segments.length > 0,
    );
  }

  if (targetFeat && targetFeat.segments.length > 0 && n > 0) {
    // Concatenate all exon segments without slicing across introns, handling circular origin wrap-around (seg.start > seg.end)
    let coordMap: number[] = [];
    for (const seg of targetFeat.segments) {
      if (circular && seg.start > seg.end) {
        const s0 = ((seg.start % n) + n) % n;
        const e0 = ((seg.end % n) + n) % n;
        for (let i = s0; i < n; i++) coordMap.push(i);
        for (let i = 0; i < e0; i++) coordMap.push(i);
      } else {
        const s0 = Math.max(0, Math.min(n, seg.start));
        const e0 = Math.max(s0, Math.min(n, seg.end));
        for (let i = s0; i < e0; i++) coordMap.push(i);
      }
    }

    if (options.targetStart !== undefined || options.targetEnd !== undefined) {
      const lo = options.targetStart ?? 0;
      const hi = options.targetEnd ?? n;
      if (lo <= hi) {
        coordMap = coordMap.filter((idx) => idx >= lo && idx < hi);
      } else if (circular) {
        const s0 = ((lo % n) + n) % n;
        const e0 = ((hi % n) + n) % n;
        coordMap = coordMap.filter((idx) => idx >= s0 || idx < e0);
      } else {
        warnings.push(`Invalid linear target range [${lo}, ${hi}).`);
        return {
          senseDna: "",
          offsetStart: 0,
          targetEnd: 0,
          senseCoords: [],
          strand: 1,
          targetName: targetFeat.name,
          found: false,
        };
      }
    }

    const rawChars: string[] = new Array(coordMap.length);
    for (let i = 0; i < coordMap.length; i++) rawChars[i] = fullDna[coordMap[i]];
    const raw = rawChars.join("");
    const strand: 1 | -1 = targetFeat.strand === -1 ? -1 : 1;
    const senseCoords = strand === -1 ? [...coordMap].reverse() : coordMap;
    const offsetStart = coordMap.length > 0 ? coordMap[0] : (targetFeat.segments[0].start ?? 0);
    const targetEnd =
      coordMap.length > 0
        ? coordMap[coordMap.length - 1] + 1
        : (targetFeat.segments[targetFeat.segments.length - 1].end ?? n);
    return {
      senseDna: strand === -1 ? reverseComplement(raw) : raw,
      offsetStart,
      targetEnd,
      senseCoords,
      strand,
      targetName: targetFeat.name,
      found: coordMap.length > 0,
    };
  }

  const sliced = sliceRange(options.targetStart, options.targetEnd);
  return {
    ...sliced,
    strand: 1,
    targetName: construct.name,
  };
}

function checkPfs(
  senseDna: string,
  pos: number,
  spacerLen: number,
  enzyme: Cas13EnzymeType,
): { ok: boolean; pfsLabel: string; pfsBonus: number; pfsOptimal: boolean } {
  const spec = CAS_ENZYMES[enzyme];
  const fivePrimeBase = pos > 0 ? senseDna[pos - 1] : "";
  const threePrimeSeq = senseDna.slice(pos + spacerLen, pos + spacerLen + 3);

  if (enzyme === "RfxCas13d") {
    return { ok: true, pfsLabel: "PFS-free", pfsBonus: 0, pfsOptimal: true };
  }
  if (enzyme === "LwaCas13a") {
    const pfs3 = threePrimeSeq[0] ?? "";
    const isH = Boolean(pfs3 && iupacMatches("H", pfs3));
    // Mammalian LwaCas13a is largely PFS-independent; 3' H is a soft scoring bonus rather than a hard filter
    return {
      ok: true,
      pfsLabel: isH
        ? `3′ ${toRna(pfs3)} (preferred H)`
        : pfs3
          ? `3′ ${toRna(pfs3)} (non-H · mammalian-active)`
          : "3′ end",
      pfsBonus: isH ? 4 : 0,
      pfsOptimal: isH,
    };
  }
  // PspCas13b: bacterial 5' D + 3' NAN/NNA is a soft scoring bonus; mammalian targeting is PFS-independent
  const ok5 = Boolean(fivePrimeBase && iupacMatches(spec.pfs5Prime ?? "D", fivePrimeBase));
  const ok3 =
    threePrimeSeq.length >= 3 &&
    (iupacMatches("NAN", threePrimeSeq) || iupacMatches("NNA", threePrimeSeq));
  const lbl5 = fivePrimeBase ? toRna(fivePrimeBase) : "—";
  const lbl3 = threePrimeSeq ? toRna(threePrimeSeq) : "—";
  if (ok5 && ok3) {
    return {
      ok: true,
      pfsLabel: `5′ ${lbl5} / 3′ ${lbl3} (preferred PFS)`,
      pfsBonus: 5,
      pfsOptimal: true,
    };
  }
  return {
    ok: true,
    pfsLabel: `5′ ${lbl5} / 3′ ${lbl3} (mammalian PFS-independent)`,
    pfsBonus: ok5 || ok3 ? 1.5 : 0,
    pfsOptimal: false,
  };
}

/**
 * Fast O(L) pre-score proxy used in Stage 1 to rank 100% of positions on long transcripts
 * without skipping positions or running O(N^3) Zuker MFE on every single base.
 */
function quickPreScoreCas13(
  guideDna: string,
  targetWindowDna: string,
  drRna: string,
  enzyme: Cas13EnzymeType,
  pfsBonus: number,
  kmerHits: number,
): number {
  const spec = CAS_ENZYMES[enzyme];
  const guideRna = toRna(guideDna);
  const [seedStart1, seedEnd1] = spec.baseEditingWindow;
  const seed = guideDna.slice(Math.max(0, seedStart1 - 1), Math.min(guideDna.length, seedEnd1));
  const seedGc = gcContent(seed);
  let seedScore = 88;
  if (seedGc < 28 || seedGc > 72) seedScore -= 22;
  if (/(.)\1{3,}/.test(seed)) seedScore -= 18;
  if (enzyme === "RfxCas13d" && guideRna[17] === "U") seedScore -= 8;

  const gc = gcContent(guideDna);
  let gcScore = 92;
  if (gc < 35) gcScore -= (35 - gc) * 2.2;
  else if (gc > 65) gcScore -= (gc - 65) * 2.2;

  // Cheap 5-mer reverse-complement proxy for spacer-DR self-pairing
  let drCrossHits = 0;
  const rcGuide = toRna(reverseComplement(guideDna, false));
  for (let i = 0; i <= rcGuide.length - 5; i += 2) {
    if (drRna.includes(rcGuide.slice(i, i + 5))) drCrossHits++;
  }
  const drProxy = Math.max(20, 100 - drCrossHits * 16);

  // Cheap target accessibility proxy (extreme high-GC target windows tend to fold tightly)
  const winGc = gcContent(targetWindowDna);
  const accessProxy = Math.max(25, 95 - Math.max(0, winGc - 52) * 1.6);

  let score = 0.34 * drProxy + 0.28 * accessProxy + 0.22 * seedScore + 0.16 * Math.max(0, gcScore) + pfsBonus;
  if (guideDna.includes("GGGG")) score -= 22;
  if (guideDna.includes("TTTT")) score -= 25;
  if (/(A{5,}|C{5,}|G{5,}|T{5,})/.test(guideDna)) score -= 10;
  if (kmerHits > 1) score -= Math.min(20, (kmerHits - 1) * 6);
  return score;
}

/**
 * Compute contiguous genomic exon intervals for a guide's sense coordinates.
 * Distinguishes circular origin wrap-around (jump between `seqLen - 1` and `0`)
 * from true multi-exon splice-junction jumps across an intron.
 */
function resolveGuideGenomicSpans(
  senseCoords: number[],
  pos: number,
  spacerLen: number,
  strand: 1 | -1,
  seqLen: number,
  circular: boolean,
  fallbackOffset: number,
  senseLen: number,
): {
  constructStart: number;
  constructEnd: number;
  isSpliceJunction: boolean;
  exonSegments: Array<{ start: number; end: number }>;
} {
  const slice = senseCoords.slice(pos, pos + spacerLen);
  if (slice.length === 0) {
    const start =
      strand === 1
        ? fallbackOffset + pos
        : Math.max(0, fallbackOffset + senseLen - (pos + spacerLen));
    return {
      constructStart: start,
      constructEnd: start + spacerLen,
      isSpliceJunction: false,
      exonSegments: [{ start, end: start + spacerLen }],
    };
  }

  // Group into contiguous runs along the sense transcript direction
  const runs: Array<{ start: number; end: number }> = [];
  let isSpliceJunction = false;
  let runMin = slice[0];
  let runMax = slice[0];

  for (let i = 1; i < slice.length; i++) {
    const prev = slice[i - 1];
    const curr = slice[i];
    const expectedStep = strand === 1 ? prev + 1 : prev - 1;
    if (curr === expectedStep) {
      if (curr < runMin) runMin = curr;
      if (curr > runMax) runMax = curr;
    } else {
      const isCircularWrap =
        circular &&
        seqLen > 0 &&
        ((strand === 1 && prev === seqLen - 1 && curr === 0) ||
          (strand === -1 && prev === 0 && curr === seqLen - 1));
      if (!isCircularWrap) {
        isSpliceJunction = true;
      }
      runs.push({ start: runMin, end: runMax + 1 });
      runMin = curr;
      runMax = curr;
    }
  }
  runs.push({ start: runMin, end: runMax + 1 });

  const constructStart = strand === 1 ? slice[0] : slice[slice.length - 1];
  const constructEnd = (strand === 1 ? slice[slice.length - 1] : slice[0]) + 1;
  return {
    constructStart,
    constructEnd,
    isSpliceJunction,
    exonSegments: runs,
  };
}

/**
 * Score Cas13 crRNA efficacy (0–100) following Wessels et al. / CasRx determinants.
 */
function scoreCas13Guide(
  guideDna: string,
  targetWindowDna: string,
  enzyme: Cas13EnzymeType,
  drFoldMfeKcalMol: number,
  targetFoldCache?: Map<string, { pairedFraction: number; mfeKcalMol: number }>,
): {
  onTargetScore: number;
  drIntegrityScore: number;
  targetAccessibilityScore: number;
  seedScore: number;
  hasGQuadruplex: boolean;
  hasPolyT: boolean;
  fullCrRna: string;
  selfCompScore: number;
} {
  const spec = CAS_ENZYMES[enzyme];
  const drRna = toRna(spec.directRepeat ?? "");
  const guideRna = toRna(guideDna);
  const fullCrRna =
    spec.directRepeatSide === "3_prime" ? `${guideRna}${drRna}` : `${drRna}${guideRna}`;

  // 1. Direct-repeat folding integrity (check if spacer pairs into DR stem-loop)
  const fullFold = foldRnaMfe(fullCrRna, 100);
  const drStart = spec.directRepeatSide === "3_prime" ? guideRna.length : 0;
  const drEnd = drStart + drRna.length;
  let crossPairs = 0;
  for (const p of fullFold.pairs) {
    const iInDr = p.i >= drStart && p.i < drEnd;
    const jInDr = p.j >= drStart && p.j < drEnd;
    if (iInDr !== jInDr) crossPairs++;
  }
  const drIntegrityScore = Math.max(0, Math.min(100, Math.round(100 - crossPairs * 14)));
  const selfCompScore = Math.min(
    100,
    Math.round(crossPairs * 12 + Math.abs(fullFold.mfeKcalMol - drFoldMfeKcalMol) * 3),
  );

  // 2. Local target-RNA accessibility (less negative MFE / lower paired fraction = more accessible)
  let targetFold = targetFoldCache?.get(targetWindowDna);
  if (!targetFold) {
    const folded = foldRnaMfe(targetWindowDna, 90);
    targetFold = { pairedFraction: folded.pairedFraction, mfeKcalMol: folded.mfeKcalMol };
    targetFoldCache?.set(targetWindowDna, targetFold);
  }
  const targetAccessibilityScore = Math.max(
    5,
    Math.min(100, Math.round(100 - targetFold.pairedFraction * 75 - Math.abs(targetFold.mfeKcalMol) * 1.4)),
  );

  // 3. Seed-region sensitivity (Cas13d nt 15-21 prefers balanced GC & avoids A/U extremes or homopolymers)
  const [seedStart1, seedEnd1] = spec.baseEditingWindow;
  const seed = guideDna.slice(Math.max(0, seedStart1 - 1), Math.min(guideDna.length, seedEnd1));
  const seedGc = gcContent(seed);
  let seedScore = 88;
  if (seedGc < 28 || seedGc > 72) seedScore -= 22;
  if (/(.)\1{3,}/.test(seed)) seedScore -= 18;
  // Wessels et al. CasRx nucleotide preference: G/C enrichment in seed boosts activity, U at pos 18 penalized
  if (enzyme === "RfxCas13d" && guideRna[17] === "U") seedScore -= 8;
  seedScore = Math.max(10, Math.min(100, seedScore));

  // 4. Overall GC, G-quadruplex (GGGG), homopolymers, Pol III TTTT
  const gc = gcContent(guideDna);
  const hasGQuadruplex = guideDna.includes("GGGG");
  const hasPolyT = guideDna.includes("TTTT");
  let gcScore = 92;
  if (gc < 35) gcScore -= (35 - gc) * 2.2;
  else if (gc > 65) gcScore -= (gc - 65) * 2.2;

  let composite =
    0.34 * drIntegrityScore +
    0.28 * targetAccessibilityScore +
    0.22 * seedScore +
    0.16 * Math.max(0, gcScore);

  if (hasGQuadruplex) composite -= 22;
  if (hasPolyT) composite -= 25;
  if (/(A{5,}|C{5,}|G{5,}|T{5,})/.test(guideDna)) composite -= 10;

  return {
    onTargetScore: Math.max(1, Math.min(99, Math.round(composite * 10) / 10)),
    drIntegrityScore,
    targetAccessibilityScore,
    seedScore,
    hasGQuadruplex,
    hasPolyT,
    fullCrRna,
    selfCompScore,
  };
}

/**
 * Design ranked Cas13 RNA-targeting guides (`RfxCas13d`, `LwaCas13a`, `PspCas13b`)
 * for either a native `.rna` construct or a `.dna` construct's coding sense strand.
 */
export function designCas13Guides(
  construct: Construct,
  options: (Omit<CrisprOptions, "cloningVector"> & {
    cloningVector?: string;
    casEnzyme?: Cas13EnzymeType;
  }) = {},
): Cas13Result {
  const enzyme: Cas13EnzymeType =
    options.casEnzyme && isCas13Enzyme(options.casEnzyme)
      ? options.casEnzyme
      : "RfxCas13d";
  const spec = CAS_ENZYMES[enzyme];
  const spacerLen = spec.spacerLength;
  const minGc = options.minGcPercent ?? 25;
  const maxGc = options.maxGcPercent ?? 75;
  const excludePolyT = options.excludePolyT ?? true;
  const maxGuides = options.maxGuides ?? 25;

  const warnings: string[] = [];
  const { senseDna, offsetStart, targetEnd, senseCoords, strand, targetName, found } =
    resolveSenseTarget(construct, options, warnings);

  if (!found) {
    return {
      constructId: construct.id,
      casEnzyme: enzyme,
      targetStart: offsetStart,
      targetEnd,
      totalCandidatesScanned: 0,
      guides: [],
      warnings,
    };
  }

  if (senseDna.length < spacerLen + 4) {
    return {
      constructId: construct.id,
      casEnzyme: enzyme,
      targetStart: offsetStart,
      targetEnd,
      totalCandidatesScanned: 0,
      guides: [],
      warnings: [
        ...warnings,
        `Target sequence (${senseDna.length} nt) is shorter than ${enzyme} spacer length (${spacerLen} nt).`,
      ],
    };
  }

  // Count exact 16-mer uniqueness across sense target for local specificity scoring
  const kmerCounts = new Map<string, number>();
  for (let i = 0; i <= senseDna.length - 16; i++) {
    const k = senseDna.slice(i, i + 16);
    kmerCounts.set(k, (kmerCounts.get(k) ?? 0) + 1);
  }

  const pXR003 = CRISPR_CLONING_VECTORS.pXR003_BbsI;
  const pLenti = CRISPR_CLONING_VECTORS.pLentiRNAGuide_BsmBI;
  const pC0043 = CRISPR_CLONING_VECTORS.pC0043_BbsI;
  const vectorChoice =
    options.cloningVector ??
    (spec.defaultCloningAdapters?.vector as CrisprOptions["cloningVector"]) ??
    (enzyme === "PspCas13b" ? "pC0043_BbsI" : "pXR003_BbsI");

  // Stage 1: scan 100% of positions (step = 1, zero silent subsampling even on 30 kb viral genomes!)
  // using fast O(L) sequence/DR-complementarity/accessibility pre-scoring, then Stage 2 runs full
  // Zuker MFE scoring on the top shortlist (or all candidates when <= 180 pass filters).
  const drRna = toRna(spec.directRepeat ?? "");
  const drFoldMfe = foldRnaMfe(drRna, 80).mfeKcalMol;
  const circular = construct.topology === "circular";
  const seqLen = construct.sequence.length;

  interface PreCandidate {
    pos: number;
    pfs: ReturnType<typeof checkPfs>;
    targetSliceDna: string;
    guideDna: string;
    gc: number;
    targetWindow: string;
    specificityScore: number;
    preScore: number;
  }

  const preCandidates: PreCandidate[] = [];
  let scanned = 0;

  for (let pos = 0; pos <= senseDna.length - spacerLen; pos++) {
    const pfs = checkPfs(senseDna, pos, spacerLen, enzyme);
    if (!pfs.ok) continue;
    scanned++;

    const targetSliceDna = senseDna.slice(pos, pos + spacerLen);
    if (targetSliceDna.includes("N")) continue;

    // Guide spacer is antisense (reverse-complement of sense mRNA target)
    const guideDna = reverseComplement(targetSliceDna);
    const gc = Math.round(gcContent(guideDna) * 10) / 10;
    if (gc < minGc || gc > maxGc) continue;
    if (excludePolyT && guideDna.includes("TTTT")) continue;

    const winStart = Math.max(0, pos - 20);
    const winEnd = Math.min(senseDna.length, pos + spacerLen + 20);
    const targetWindow = senseDna.slice(winStart, winEnd);
    const kmerHits = kmerCounts.get(targetSliceDna.slice(0, 16)) ?? 1;
    const specificityScore = kmerHits <= 1 ? 100 : Math.max(20, 100 - (kmerHits - 1) * 28);
    const preScore = quickPreScoreCas13(
      guideDna,
      targetWindow,
      drRna,
      enzyme,
      pfs.pfsBonus,
      kmerHits,
    );

    preCandidates.push({
      pos,
      pfs,
      targetSliceDna,
      guideDna,
      gc,
      targetWindow,
      specificityScore,
      preScore,
    });
  }

  // Shortlist for full Zuker MFE refinement (all candidates for short transcripts, top shortlist for long mRNAs/viral genomes)
  const refineLimit = Math.max(maxGuides * 6, 150);
  let toRefine = preCandidates;
  if (preCandidates.length > refineLimit) {
    preCandidates.sort((a, b) => b.preScore - a.preScore || b.specificityScore - a.specificityScore);
    toRefine = preCandidates.slice(0, refineLimit);
  }

  const targetFoldCache = new Map<string, { pairedFraction: number; mfeKcalMol: number }>();
  const candidates: Cas13Guide[] = [];

  for (const item of toRefine) {
    const { pos, pfs, targetSliceDna, guideDna, gc, targetWindow, specificityScore } = item;

    const scored = scoreCas13Guide(guideDna, targetWindow, enzyme, drFoldMfe, targetFoldCache);
    const onTargetWithPfs = Math.max(
      1,
      Math.min(99, Math.round((scored.onTargetScore + pfs.pfsBonus) * 10) / 10),
    );

    const spanInfo = resolveGuideGenomicSpans(
      senseCoords,
      pos,
      spacerLen,
      strand,
      seqLen,
      circular,
      offsetStart,
      senseDna.length,
    );
    const constructStart = spanInfo.constructStart;
    const constructEnd = spanInfo.constructEnd;
    const midCoord = senseCoords[pos + Math.floor(spacerLen / 2)] ?? constructStart + Math.floor(spacerLen / 2);

    const pXR003Oligos = {
      forward: `${pXR003.forwardPrefix}${guideDna}`,
      reverse: `${pXR003.reversePrefix}${reverseComplement(guideDna)}`,
    };
    const pLentiRNAGuideOligos = {
      forward: `${pLenti.forwardPrefix}${guideDna}`,
      reverse: `${pLenti.reversePrefix}${reverseComplement(guideDna)}`,
    };
    const pC0043Oligos = {
      forward: `${pC0043.forwardPrefix}${guideDna}`,
      reverse: `${pC0043.reversePrefix}${reverseComplement(guideDna)}`,
    };

    const chosenOligos =
      vectorChoice === "none"
        ? undefined
        : vectorChoice === "pC0043_BbsI"
          ? { vector: pC0043.id, ...pC0043Oligos }
          : vectorChoice === "pLentiRNAGuide_BsmBI"
            ? { vector: pLenti.id, ...pLentiRNAGuideOligos }
            : { vector: pXR003.id, ...pXR003Oligos };

    const spliceNote = spanInfo.isSpliceJunction ? " · Spans exon-exon splice junction" : "";

    candidates.push({
      id: `cas13-${enzyme}-${constructStart}-${pos}`,
      spacer: guideDna,
      pam: pfs.pfsLabel,
      casEnzyme: enzyme,
      start: constructStart,
      end: constructEnd,
      strand,
      cutPosition: midCoord,
      onTargetScore: onTargetWithPfs,
      specificityScore,
      gcPercent: gc,
      hasPolyT: scored.hasPolyT,
      selfComplementarityScore: scored.selfCompScore,
      cloningOligos: chosenOligos,
      notes: `Targets ${targetName} sense mRNA · DR ${scored.drIntegrityScore}% · Access ${scored.targetAccessibilityScore}% · Seed ${scored.seedScore}%${enzyme !== "RfxCas13d" ? ` · PFS: ${pfs.pfsLabel}` : ""}${spliceNote}`,
      cas13: {
        targetMrna: toRna(targetSliceDna),
        guideRnaSpacer: toRna(guideDna),
        fullCrRna: scored.fullCrRna,
        drIntegrityScore: scored.drIntegrityScore,
        targetAccessibilityScore: scored.targetAccessibilityScore,
        seedScore: scored.seedScore,
        hasGQuadruplex: scored.hasGQuadruplex,
        pfsContext: pfs.pfsLabel,
        isSpliceJunction: spanInfo.isSpliceJunction,
        exonSegments: spanInfo.exonSegments,
        pXR003Oligos,
        pLentiRNAGuideOligos,
        pC0043Oligos,
      },
    });
  }

  candidates.sort((a, b) => b.onTargetScore - a.onTargetScore || b.specificityScore - a.specificityScore);
  const top = candidates.slice(0, maxGuides);

  return {
    constructId: construct.id,
    casEnzyme: enzyme,
    targetStart: offsetStart,
    targetEnd,
    totalCandidatesScanned: scanned,
    guides: top,
    warnings,
  };
}
