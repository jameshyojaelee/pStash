/**
 * Double-digest (and multi-enzyme) buffer, incubation temperature, heat-inactivation,
 * and star-activity compatibility engine powered by REBASE / NEB metadata.
 */

import type { RestrictionEnzyme } from "../types/enzymes";
import { resolveEnzymes } from "./digest";

/** Enzymes well-known in NEB documentation to exhibit star activity under suboptimal conditions. */
const STAR_PRONE_ENZYMES = new Set<string>([
  "EcoRI",
  "BamHI",
  "HindIII",
  "SalI",
  "KpnI",
  "PstI",
  "PvuII",
  "ScaI",
  "EcoRV",
  "SphI",
  "SacI",
  "Bsu36I",
  "HhaI",
  "HpaI",
  "MboI",
  "SspI",
  "TaqI",
]);

export interface EnzymeCompatibilityNote {
  name: string;
  buffer: string;
  tempC: number;
  heatInactC: number | null;
  starProne: boolean;
  warning?: string;
}

export interface DigestCompatibilityReport {
  /** True iff all enzymes can be co-digested in one tube at a single temperature without sequential steps. */
  compatible: boolean;
  /** Recommended shared NEB buffer (e.g. `"rCutSmart"`, `"r2.1"`, `"r3.1"`), or `"Sequential"` on buffer conflict. */
  recommendedBuffer: string;
  /** True when buffer conflict or temperature mismatch requires sequential digestion. */
  sequentialRequired: boolean;
  /** Shared incubation temperature (°C), or `null` when enzymes require different incubation temperatures. */
  incubationTempC: number | null;
  /** Max heat-inactivation temperature (°C) if ALL enzymes heat-inactivate; otherwise `null` (spin-column cleanup needed). */
  heatInactivationTempC: number | null;
  /** Star-activity cautions for non-HF star-prone enzymes in the digest. */
  starActivityWarnings: string[];
  /** Per-enzyme reaction metadata and individual warnings. */
  enzymeNotes: EnzymeCompatibilityNote[];

  // Spec-compatible convenience fields
  enzymes: string[];
  incubationTempsC: number[];
  tempMismatch: boolean;
  heatInactivation: {
    allHeatInactivatable: boolean;
    maxTempC: number | null;
    nonInactivatable: string[];
  };
  perEnzyme: Array<{
    name: string;
    buffer: string;
    tempC: number;
    heatInactC?: number;
    starProne: boolean;
    warning?: string;
  }>;
  /** Combined human-readable warnings covering buffers, temps, heat inactivation, and star activity. */
  warnings: string[];
}

/**
 * Evaluate buffer compatibility, incubation temperatures, heat-inactivation feasibility,
 * and star-activity risks for a set of restriction enzymes (NEB Double Digest Finder logic).
 */
export function checkDoubleDigestCompatibility(
  enzymeNames: readonly string[],
  customEnzymes?: readonly RestrictionEnzyme[],
): DigestCompatibilityReport {
  if (enzymeNames.length === 0) {
    return {
      compatible: true,
      recommendedBuffer: "rCutSmart",
      sequentialRequired: false,
      incubationTempC: 37,
      heatInactivationTempC: null,
      starActivityWarnings: [],
      enzymeNotes: [],
      enzymes: [],
      incubationTempsC: [],
      tempMismatch: false,
      heatInactivation: {
        allHeatInactivatable: false,
        maxTempC: null,
        nonInactivatable: [],
      },
      perEnzyme: [],
      warnings: [],
    };
  }

  // Track which raw names explicitly requested `-HF` / `-HFv2` high-fidelity variants
  const normalizeEnzymeQuery = (raw: string): string =>
    raw
      .trim()
      .toLowerCase()
      .replace(/\s*\(hf\)\s*$/i, "")
      .replace(/(?:[-_\s]+(?:hfv\d+|hf-v\d+|hf|v\d+|fastdigest|fd))+$/i, "")
      .replace(/^fastdigest\s+/i, "")
      .replace(/^fd\s+/i, "")
      .trim();

  const hfRequested = new Set<string>();
  for (const raw of enzymeNames) {
    const trimmed = raw.trim();
    if (/[-_ ]hf(?:[-_ ]?v\d+)?$/i.test(trimmed) || /\(hf\)\s*$/i.test(trimmed)) {
      hfRequested.add(normalizeEnzymeQuery(trimmed));
    }
  }

  const resolved = resolveEnzymes(enzymeNames, customEnzymes);
  const warnings: string[] = [];
  const starActivityWarnings: string[] = [];
  const enzymeNotes: EnzymeCompatibilityNote[] = [];
  const nonInactivatable: string[] = [];

  const buffers = new Set<string>();
  const temps = new Set<number>();

  for (const enz of resolved) {
    const buffer = enz.buffer ?? "rCutSmart";
    const tempC = enz.incubationTempC ?? 37;
    const heatInactC = enz.heatInactivationTempC ?? null;
    const isHf = hfRequested.has(enz.name.toLowerCase());
    const starProne = !isHf && STAR_PRONE_ENZYMES.has(enz.name);

    buffers.add(buffer);
    temps.add(tempC);

    const enzWarnings: string[] = [];
    if (heatInactC === null) {
      nonInactivatable.push(enz.name);
      enzWarnings.push("Cannot be heat-inactivated (use spin-column cleanup)");
    }
    if (starProne) {
      const starMsg = `${enz.name}: star-activity risk — keep glycerol <5% and digest ≤1 hr (or use ${enz.name}-HF)`;
      starActivityWarnings.push(starMsg);
      enzWarnings.push("Star-activity prone (use <5% glycerol, ≤1 hr, or -HF)");
    }

    enzymeNotes.push({
      name: enz.name,
      buffer,
      tempC,
      heatInactC,
      starProne,
      ...(enzWarnings.length > 0 ? { warning: enzWarnings.join("; ") } : {}),
    });
  }

  // Flag any unrecognized enzyme names cleanly
  const resolvedLower = new Set(resolved.map((e) => e.name.toLowerCase()));
  for (const raw of enzymeNames) {
    const clean = normalizeEnzymeQuery(raw);
    if (clean && !resolvedLower.has(clean)) {
      const matchedViaIso = resolved.some((e) =>
        e.isoschizomers?.some((iso) => iso.toLowerCase() === clean),
      );
      if (!matchedViaIso) {
        warnings.push(`Unknown enzyme "${raw}" not found in REBASE database`);
      }
    }
  }

  const incubationTempsC = Array.from(temps).sort((a, b) => a - b);
  const tempMismatch = incubationTempsC.length > 1;
  const incubationTempC = incubationTempsC.length === 1 ? incubationTempsC[0] : null;

  // Determine buffer compatibility
  let recommendedBuffer = resolved.length === 0 ? "Unknown" : "rCutSmart";
  let bufferConflict = false;

  if (buffers.size === 1) {
    recommendedBuffer = Array.from(buffers)[0];
  } else if (buffers.size > 1) {
    const bufArr = Array.from(buffers);
    const onlyCutSmartAnd21 = bufArr.every((b) => b === "rCutSmart" || b === "r2.1");
    if (onlyCutSmartAnd21) {
      recommendedBuffer = "r2.1";
      warnings.push(
        "Mixed rCutSmart + r2.1 enzymes — co-digest in NEBuffer r2.1 and verify rCutSmart enzyme activity",
      );
    } else {
      bufferConflict = true;
      recommendedBuffer = "Sequential";
      warnings.push(
        `Buffer conflict (${bufArr.join(" vs ")}) — perform sequential digest with spin-column cleanup between reactions`,
      );
    }
  }

  if (tempMismatch) {
    const tempSeq = incubationTempsC.map((t) => `${t}°C`).join(" → ");
    warnings.push(
      `Incubation temperature mismatch (${incubationTempsC.map((t) => `${t}°C`).join(" vs ")}) — digest sequentially: ${tempSeq}`,
    );
  }

  const allHeatInactivatable = resolved.length > 0 && nonInactivatable.length === 0;
  const heatInactivationTempC = allHeatInactivatable
    ? Math.max(...resolved.map((e) => e.heatInactivationTempC!))
    : null;

  if (nonInactivatable.length > 0) {
    warnings.push(
      `Heat inactivation not supported for ${nonInactivatable.join(", ")} — purify DNA by spin column before ligation`,
    );
  }

  for (const sw of starActivityWarnings) {
    warnings.push(sw);
  }

  const sequentialRequired = bufferConflict || tempMismatch;
  const compatible = resolved.length > 0 && !sequentialRequired;

  return {
    compatible,
    recommendedBuffer,
    sequentialRequired,
    incubationTempC,
    heatInactivationTempC,
    starActivityWarnings,
    enzymeNotes,
    enzymes: resolved.map((e) => e.name),
    incubationTempsC,
    tempMismatch,
    heatInactivation: {
      allHeatInactivatable,
      maxTempC: heatInactivationTempC,
      nonInactivatable,
    },
    perEnzyme: enzymeNotes.map((n) => ({
      name: n.name,
      buffer: n.buffer,
      tempC: n.tempC,
      ...(n.heatInactC !== null ? { heatInactC: n.heatInactC } : {}),
      starProne: n.starProne,
      ...(n.warning ? { warning: n.warning } : {}),
    })),
    warnings,
  };
}

/** Alias for `checkDoubleDigestCompatibility`. */
export const analyzeDoubleDigestCompatibility = checkDoubleDigestCompatibility;
