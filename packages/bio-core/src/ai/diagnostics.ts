/**
 * Continuous Biological Linter (`diagnoseConstruct`) for AI-native IDE diagnostics.
 *
 * Scans a Construct (plus optional VerificationReport and sibling vault constructs)
 * and emits deterministic, actionable biological diagnostics with 1-click quick fixes:
 * - CDS integrity: missing start/stop codon, non-multiple-of-3 frameshift, internal premature stop
 * - Golden Gate / Type IIS site collisions inside CDS features (BsaI, BsmBI, BbsI)
 * - Sequencing verification variants (frameshift, nonsense, missense, indel) -> reversion SDM
 * - Unannotated constructs -> DNA + 6-frame protein auto-annotation
 * - Exact circular-rotation duplicates across the vault / LIMS
 * - Extreme GC windows (>75% or <25% over 100 bp inside CDS) -> codon optimization
 */

import type { Construct, Feature, GoldenGateEnzyme, VerificationReport } from "../types/index";
import { findRestrictionSites } from "../enzymes/digest";
import { gcContent, reverseComplement } from "../sequence/iupac";
import { extractFeatureSequence, getGeneticCode, translateDna } from "../sequence/translation";
import { auditViralVector } from "./viral-qc";

export type BioDiagnosticSeverity = "error" | "warning" | "info";

export type BioDiagnosticCategory =
  | "cds_integrity"
  | "cloning_site"
  | "sequencing"
  | "annotation"
  | "duplicate"
  | "composition";

export type BioQuickFixAction =
  | {
      kind: "domesticate_silent";
      label: string;
      enzyme: GoldenGateEnzyme;
      featureId?: string;
    }
  | {
      kind: "auto_annotate";
      label: string;
    }
  | {
      kind: "codon_optimize";
      label: string;
      featureId: string;
      organism: "ecoli" | "human";
    }
  | {
      kind: "revert_variant_sdm";
      label: string;
      position: number;
      refBase: string;
      altBase: string;
      featureName?: string;
      aaNotation?: string;
    }
  | {
      kind: "open_construct";
      label: string;
      constructId: string;
    }
  | {
      kind: "focus_range";
      label: string;
      start: number;
      end: number;
    };

export interface BioDiagnostic {
  id: string;
  severity: BioDiagnosticSeverity;
  category: BioDiagnosticCategory;
  code: string;
  title: string;
  message: string;
  range?: { start: number; end: number };
  featureId?: string;
  featureName?: string;
  quickFix?: BioQuickFixAction;
}

export interface DiagnoseConstructOptions {
  /** Optional sequencing verification report attached to this construct. */
  verificationReport?: VerificationReport | null;
  /** Other constructs in the vault to detect exact circular-rotation duplicates. */
  vaultConstructs?: ReadonlyArray<Construct>;
  /** Type IIS enzymes to check for internal cloning collisions (default: ["BsaI", "BsmBI", "BbsI"]). */
  goldenGateEnzymes?: GoldenGateEnzyme[];
}

export interface DiagnosticsSummary {
  constructId: string;
  errors: number;
  warnings: number;
  infos: number;
  total: number;
  diagnostics: BioDiagnostic[];
}

const CODING_FEATURE_TYPES = new Set<Feature["type"]>(["CDS", "reporter", "resistance"]);
const VALID_START_CODONS = new Set(["ATG", "GTG", "TTG", "CTG"]);
const STOP_CODONS = new Set(["TAA", "TAG", "TGA"]);

/**
 * Booth's O(n) lexicographically minimal rotation for exact circular duplicate detection.
 */
export function minimalCircularRotation(seq: string): string {
  const s = seq.toUpperCase();
  const n = s.length;
  if (n <= 1) return s;
  const ss = s + s;
  const f = new Int32Array(2 * n).fill(-1);
  let k = 0;
  for (let j = 1; j < 2 * n; j++) {
    const sj = ss.charCodeAt(j);
    let i = f[j - k - 1];
    while (i !== -1 && sj !== ss.charCodeAt(k + i + 1)) {
      if (sj < ss.charCodeAt(k + i + 1)) {
        k = j - i - 1;
      }
      i = f[i];
    }
    if (sj !== ss.charCodeAt(k + i + 1)) {
      if (sj < ss.charCodeAt(k)) {
        k = j;
      }
      f[j - k] = -1;
    } else {
      f[j - k] = i + 1;
    }
  }
  return ss.slice(k, k + n);
}

function isCodingFeature(feature: Feature): boolean {
  return (
    (CODING_FEATURE_TYPES.has(feature.type) || feature.translationTable !== undefined) &&
    feature.segments.length > 0
  );
}

function getFeaturePrimaryRange(feature: Feature): { start: number; end: number } | undefined {
  if (feature.segments.length === 0) return undefined;
  let start = feature.segments[0].start;
  let end = feature.segments[0].end;
  for (const seg of feature.segments) {
    if (seg.start < start) start = seg.start;
    if (seg.end > end) end = seg.end;
  }
  return { start, end };
}

function mod(n: number, m: number): number {
  return m <= 0 ? 0 : ((n % m) + m) % m;
}

function expandCircularInterval(
  start: number,
  end: number,
  seqLen: number,
): Array<{ start: number; end: number }> {
  if (seqLen <= 0 || start === end) return [];
  if (start < end) {
    return [{ start: Math.max(0, start), end: Math.min(seqLen, end) }];
  }
  const pieces: Array<{ start: number; end: number }> = [];
  if (start < seqLen) pieces.push({ start, end: seqLen });
  if (end > 0) pieces.push({ start: 0, end: Math.min(seqLen, end) });
  return pieces;
}

function rangesOverlap(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  seqLen = Number.MAX_SAFE_INTEGER,
): boolean {
  if (aStart <= aEnd && bStart <= bEnd) {
    return aStart < bEnd && bStart < aEnd;
  }
  const aPieces = expandCircularInterval(aStart, aEnd, seqLen);
  const bPieces = expandCircularInterval(bStart, bEnd, seqLen);
  for (const a of aPieces) {
    for (const b of bPieces) {
      if (a.start < b.end && b.start < a.end) return true;
    }
  }
  return false;
}

/**
 * Map a 5'->3' offset and length within a coding feature back to genomic coordinates,
 * properly accounting for `-1` strand orientation and circular origin wrapping.
 */
function cdsOffsetToGenomicRange(
  feat: Feature,
  cdsOffset: number,
  spanLen: number,
  seqLen: number,
  isCircular: boolean,
): { start: number; end: number } | undefined {
  const range = getFeaturePrimaryRange(feat);
  if (!range || seqLen <= 0) return undefined;

  if (feat.strand === -1) {
    // On -1 strand, 5' start is at the high genomic coordinate (`range.end`) and moves downward
    if (isCircular && range.start > range.end) {
      const end = mod(range.end - cdsOffset, seqLen) || seqLen;
      const start = mod(range.end - cdsOffset - spanLen, seqLen);
      return { start, end };
    }
    const end = Math.max(0, Math.min(seqLen, range.end - cdsOffset));
    const start = Math.max(0, Math.min(end, end - spanLen));
    return { start, end };
  }

  if (isCircular && range.start > range.end) {
    const start = mod(range.start + cdsOffset, seqLen);
    const end = mod(range.start + cdsOffset + spanLen, seqLen) || seqLen;
    return { start, end };
  }
  const start = Math.max(0, Math.min(seqLen - 1, range.start + cdsOffset));
  const end = Math.min(seqLen, start + spanLen);
  return { start, end };
}

/**
 * Run deterministic biological linting across a construct.
 */
export function diagnoseConstruct(
  construct: Construct,
  options: DiagnoseConstructOptions = {},
): DiagnosticsSummary {
  const diagnostics: BioDiagnostic[] = [];
  const seq = construct.sequence.toUpperCase();
  const seqLen = seq.length;

  // 1. Unannotated construct check
  if (construct.moleculeType !== "protein" && seqLen >= 300 && construct.features.length === 0) {
    diagnostics.push({
      id: `diag-unannotated-${construct.id}`,
      severity: "info",
      category: "annotation",
      code: "UNANNOTATED_CONSTRUCT",
      title: "No features annotated",
      message: `${construct.name} (${seqLen.toLocaleString()} bp) has 0 annotations. Run DNA + 6-frame protein auto-annotation to map promoters, origins, markers, and CDSs.`,
      quickFix: {
        kind: "auto_annotate",
        label: "Auto-Annotate",
      },
    });
  }

  // Skip nucleotide checks for pure protein constructs
  if (construct.moleculeType !== "protein" && seqLen > 0) {
    // 2. CDS integrity & extreme GC window checks
    const codingFeatures = construct.features.filter(isCodingFeature);
    for (const feat of codingFeatures) {
      const range = getFeaturePrimaryRange(feat);
      const cdsSeq = extractFeatureSequence(construct, feat).toUpperCase().replace(/U/g, "T");
      if (cdsSeq.length < 9) continue;

      // Non-multiple-of-3 length (potential frameshift)
      if (cdsSeq.length % 3 !== 0) {
        diagnostics.push({
          id: `diag-frame-${feat.id}`,
          severity: "error",
          category: "cds_integrity",
          code: "CDS_FRAMESHIFT_LENGTH",
          title: `Frameshift in ${feat.name}`,
          message: `CDS "${feat.name}" is ${cdsSeq.length} bp (not divisible by 3; remainder ${cdsSeq.length % 3} bp), indicating an active frameshift.`,
          range,
          featureId: feat.id,
          featureName: feat.name,
          quickFix: range
            ? { kind: "focus_range", label: "Inspect CDS", start: range.start, end: range.end }
            : undefined,
        });
      }

      // Start codon check (skip partial fusion tags < 60 bp; table-aware for mitochondrial/bacterial codes)
      const tableId = feat.translationTable ?? 1;
      const geneticCode = getGeneticCode(tableId);
      const validStarts = tableId === 1 ? VALID_START_CODONS : geneticCode.startCodons;
      const validStops = tableId === 1 ? STOP_CODONS : geneticCode.stopCodons;
      const isCircular = construct.topology === "circular";

      const firstCodon = cdsSeq.slice(0, 3);
      if (cdsSeq.length >= 60 && !validStarts.has(firstCodon)) {
        const startRange = cdsOffsetToGenomicRange(feat, 0, 3, seqLen, isCircular);
        diagnostics.push({
          id: `diag-start-${feat.id}`,
          severity: "warning",
          category: "cds_integrity",
          code: "CDS_MISSING_START",
          title: `Non-canonical start codon in ${feat.name}`,
          message: `CDS "${feat.name}" starts with "${firstCodon}" instead of ${Array.from(validStarts).slice(0, 4).join("/")}.`,
          range: startRange,
          featureId: feat.id,
          featureName: feat.name,
          quickFix: startRange
            ? { kind: "focus_range", label: "Jump to 5′ end", start: startRange.start, end: startRange.end }
            : undefined,
        });
      }

      // Premature internal stop codon check
      const translation = translateDna(cdsSeq, {
        table: tableId,
        stopAtFirstStop: false,
      });
      const internalStopIdx = translation.slice(0, Math.max(0, translation.length - 1)).indexOf("*");
      if (internalStopIdx >= 0) {
        const ntOffset = internalStopIdx * 3;
        const stopRange = cdsOffsetToGenomicRange(feat, ntOffset, 3, seqLen, isCircular) ?? {
          start: 0,
          end: Math.min(seqLen, 3),
        };
        diagnostics.push({
          id: `diag-premature-stop-${feat.id}`,
          severity: "error",
          category: "cds_integrity",
          code: "CDS_PREMATURE_STOP",
          title: `Premature stop codon in ${feat.name}`,
          message: `Internal stop codon (*) at residue ${internalStopIdx + 1} (${cdsSeq.slice(ntOffset, ntOffset + 3)}) will truncate "${feat.name}" prematurely.`,
          range: stopRange,
          featureId: feat.id,
          featureName: feat.name,
          quickFix: {
            kind: "focus_range",
            label: `Jump to aa ${internalStopIdx + 1}`,
            start: stopRange.start,
            end: stopRange.end,
          },
        });
      }

      // Missing terminal stop codon check (only for standalone full CDS >= 180 bp; table-aware e.g. Table 2 AGA/AGG)
      const lastCodon = cdsSeq.length % 3 === 0 ? cdsSeq.slice(-3) : "";
      if (cdsSeq.length >= 180 && lastCodon && !validStops.has(lastCodon)) {
        const termRange = cdsOffsetToGenomicRange(
          feat,
          Math.max(0, cdsSeq.length - 3),
          3,
          seqLen,
          isCircular,
        );
        diagnostics.push({
          id: `diag-nostop-${feat.id}`,
          severity: "info",
          category: "cds_integrity",
          code: "CDS_NO_TERMINAL_STOP",
          title: `No terminal stop codon in ${feat.name}`,
          message: `CDS "${feat.name}" ends with "${lastCodon}" (no ${Array.from(validStops).join("/")}). Expected if this is an N-terminal fusion; otherwise add a stop codon.`,
          range: termRange,
          featureId: feat.id,
          featureName: feat.name,
        });
      }

      // Extreme GC 100 bp window inside CDS (>76% or <24%)
      if (cdsSeq.length >= 150) {
        let maxGc = 0;
        let minGc = 100;
        let maxPos = 0;
        let minPos = 0;
        for (let i = 0; i <= cdsSeq.length - 100; i += 25) {
          const wGc = gcContent(cdsSeq.slice(i, i + 100));
          if (wGc > maxGc) {
            maxGc = wGc;
            maxPos = i;
          }
          if (wGc < minGc) {
            minGc = wGc;
            minPos = i;
          }
        }
        if (maxGc >= 76 || minGc <= 24) {
          const isHigh = maxGc >= 76;
          const offset = isHigh ? maxPos : minPos;
          const gcRange = cdsOffsetToGenomicRange(feat, offset, 100, seqLen, isCircular) ?? {
            start: 0,
            end: Math.min(seqLen, 100),
          };
          diagnostics.push({
            id: `diag-gc-${feat.id}`,
            severity: "warning",
            category: "composition",
            code: isHigh ? "CDS_HIGH_GC_WINDOW" : "CDS_LOW_GC_WINDOW",
            title: isHigh
              ? `High-GC synthesis trap in ${feat.name} (${maxGc.toFixed(0)}%)`
              : `AT-rich window in ${feat.name} (${minGc.toFixed(0)}% GC)`,
            message: `100 bp window inside "${feat.name}" hits ${isHigh ? maxGc.toFixed(1) : minGc.toFixed(1)}% GC, which can impede PCR or Twist/IDT gene synthesis.`,
            range: gcRange,
            featureId: feat.id,
            featureName: feat.name,
            quickFix: {
              kind: "codon_optimize",
              label: "Codon Optimize",
              featureId: feat.id,
              organism: "human",
            },
          });
        }
      }
    }

    // 3. Internal Type IIS (Golden Gate) site collisions inside CDS features
    const ggEnzymes: GoldenGateEnzyme[] = options.goldenGateEnzymes ?? ["BsaI", "BsmBI", "BbsI"];
    if (codingFeatures.length > 0 && ggEnzymes.length > 0) {
      const ggSites = findRestrictionSites(construct, { enzymeNames: ggEnzymes });
      for (const enzyme of ggEnzymes) {
        const hits = ggSites.filter((s) => s.enzymeName === enzyme);
        if (hits.length === 0) continue;
        // Group hits that fall inside a coding feature (origin-wrap aware)
        const cdsHits = hits.filter((hit) =>
          codingFeatures.some((f) =>
            f.segments.some((seg) =>
              rangesOverlap(
                hit.recognitionStart,
                hit.recognitionEnd,
                seg.start,
                seg.end,
                seqLen,
              ),
            ),
          ),
        );
        if (cdsHits.length > 0) {
          const first = cdsHits[0];
          const hitFeature = codingFeatures.find((f) =>
            f.segments.some((seg) =>
              rangesOverlap(
                first.recognitionStart,
                first.recognitionEnd,
                seg.start,
                seg.end,
                seqLen,
              ),
            ),
          );
          diagnostics.push({
            id: `diag-gg-${enzyme}-${construct.id}`,
            severity: "warning",
            category: "cloning_site",
            code: "INTERNAL_TYPE_IIS_SITE",
            title: `${cdsHits.length} internal ${enzyme} site${cdsHits.length > 1 ? "s" : ""} in CDS`,
            message: `${enzyme} cuts inside "${hitFeature?.name ?? "CDS"}" at bp ${first.recognitionStart + 1}${cdsHits.length > 1 ? ` (+${cdsHits.length - 1} more)` : ""}. Domesticate silently before ${enzyme} Golden Gate assembly.`,
            range: { start: first.recognitionStart, end: first.recognitionEnd },
            featureId: hitFeature?.id,
            featureName: hitFeature?.name,
            quickFix: {
              kind: "domesticate_silent",
              label: `Domesticate ${enzyme} silently`,
              enzyme,
              featureId: hitFeature?.id,
            },
          });
        }
      }
    }
  }

  // 4. Sequencing verification variants -> actionable reversion SDM quick fixes
  const report = options.verificationReport;
  if (report && report.constructId === construct.id && report.variants.length > 0) {
    for (let idx = 0; idx < report.variants.length; idx++) {
      const v = report.variants[idx];
      if (v.impact === "silent" || v.impact === "non_coding" || v.impact === "exact") continue;
      const isCritical = v.impact === "frameshift" || v.impact === "nonsense";
      diagnostics.push({
        id: `diag-seq-var-${idx}-${v.refPos}`,
        severity: isCritical ? "error" : "warning",
        category: "sequencing",
        code: `SEQ_${v.impact.toUpperCase()}`,
        title: `${v.impact.replace("_", " ")} at bp ${v.refPos + 1}${v.aaChange ? ` (${v.aaChange})` : ""}`,
        message: `Sequencing trace detected ${v.refBase || "-"}→${v.readBase || "-"} inside ${v.featureName ?? "construct"}${v.aaChange ? ` causing ${v.aaChange}` : ""}.`,
        range: { start: v.refPos, end: Math.min(seqLen, v.refPos + Math.max(1, v.refBase.length)) },
        featureName: v.featureName,
        quickFix:
          v.type === "substitution" && v.refBase && v.readBase
            ? {
                kind: "revert_variant_sdm",
                label: "Design Reversion Primers",
                position: v.refPos,
                refBase: v.refBase,
                altBase: v.readBase,
                featureName: v.featureName,
                aaNotation: v.aaChange,
              }
            : {
                kind: "focus_range",
                label: "Inspect Trace",
                start: v.refPos,
                end: Math.min(seqLen, v.refPos + 10),
              },
      });
    }
  }

  // 5. Circular-rotation exact duplicate detection across vault
  if (options.vaultConstructs && options.vaultConstructs.length > 1 && seqLen >= 200) {
    const sameLenSiblings = options.vaultConstructs.filter(
      (c) =>
        c.id !== construct.id &&
        c.moleculeType === construct.moleculeType &&
        c.sequence.length === seqLen,
    );
    if (sameLenSiblings.length > 0) {
      const canonicalSelf =
        construct.topology === "circular" ? minimalCircularRotation(seq) : seq;
      const canonicalSelfRc =
        construct.moleculeType === "dsDNA"
          ? construct.topology === "circular"
            ? minimalCircularRotation(reverseComplement(seq, false))
            : reverseComplement(seq, false)
          : null;
      for (const sibling of sameLenSiblings) {
        const sibUpper = sibling.sequence.toUpperCase();
        const canonicalSibling =
          sibling.topology === "circular"
            ? minimalCircularRotation(sibUpper)
            : sibUpper;
        if (
          canonicalSelf === canonicalSibling ||
          (canonicalSelfRc !== null && canonicalSelfRc === canonicalSibling)
        ) {
          diagnostics.push({
            id: `diag-dup-${sibling.id}`,
            severity: "info",
            category: "duplicate",
            code: "EXACT_VAULT_DUPLICATE",
            title: `Exact sequence duplicate of "${sibling.name}"`,
            message: `${construct.name} has 100% identical ${construct.topology === "circular" ? "circular-rotated " : ""}sequence to "${sibling.name}" already in your vault.`,
            quickFix: {
              kind: "open_construct",
              label: `Open ${sibling.name}`,
              constructId: sibling.id,
            },
          });
          break;
        }
      }
    }
  }

  // 6. Viral Vector Packaging QC (AAV 4.7 kb / Lentivirus 9.5 kb + internal polyA)
  const viral = auditViralVector(construct);
  if (viral.vectorKind !== "none") {
    for (const vf of viral.findings) {
      if (vf.severity === "info") continue;
      diagnostics.push({
        id: vf.id,
        severity: vf.severity,
        category: "composition",
        code: viral.vectorKind === "aav" ? "AAV_PACKAGING_LIMIT" : "LENTI_PACKAGING_QC",
        title: vf.title,
        message: vf.message,
        range: vf.range,
        quickFix: vf.range
          ? { kind: "focus_range", label: "Inspect locus", start: vf.range.start, end: vf.range.end }
          : undefined,
      });
    }
  }

  // Sort: errors first, then warnings, then info
  const order: Record<BioDiagnosticSeverity, number> = { error: 0, warning: 1, info: 2 };
  diagnostics.sort((a, b) => order[a.severity] - order[b.severity]);

  const errors = diagnostics.filter((d) => d.severity === "error").length;
  const warnings = diagnostics.filter((d) => d.severity === "warning").length;
  const infos = diagnostics.filter((d) => d.severity === "info").length;

  return {
    constructId: construct.id,
    errors,
    warnings,
    infos,
    total: diagnostics.length,
    diagnostics,
  };
}
