/**
 * TOPO & TA Cloning Engine (`topo_ta`, `zero_blunt`, `directional_topo`, `ta_ligation`).
 *
 * Simulates topoisomerase-mediated and T4-ligase TA/blunt cloning with:
 * - Automatic 3'-A overhang addition (Taq / A-tailing) for TOPO TA & T-vector ligation
 * - Automatic 5'-CACC directional tailing + GTGG vector overhang pairing for Directional TOPO
 * - Forward vs. Reverse orientation simulation
 * - Diagnostic restriction digest comparison (ranks enzymes whose gel band sizes
 *   cleanly distinguish Forward vs. Reverse insert orientation!)
 */

import type {
  CloningResult,
  JunctionPreview,
  PrimerOrderEntry,
} from "../types/cloning";
import type {
  Construct,
  Feature,
  HistorySourceSpan,
  Primer,
} from "../types/construct";
import type { ThermoParams } from "../types/thermo";
import { simulateDigest } from "../enzymes/digest";
import { gcContent, reverseComplement } from "../sequence/iupac";
import { designPcrPrimers } from "../thermodynamics/primer-design";
import { calculateTm } from "../thermodynamics/tm";
import { createHistoryNode, mergeHistories, pickProvenanceColor } from "./history";
import {
  buildAssembledConstruct,
  buildPrimerOrderEntry,
  makeUniqueId,
  remapFeaturesFromSpan,
  remapPrimersFromSpan,
} from "./utils";

export type TopoTaMode = "topo_ta" | "zero_blunt" | "directional_topo" | "ta_ligation";

export interface TopoTaOptions {
  mode: TopoTaMode;
  insert: Construct;
  insertStart?: number;
  insertEnd?: number;
  vector: Construct;
  insertionSite?: number;
  orientation?: "forward" | "reverse";
  outputName?: string;
  thermo?: ThermoParams;
}

export interface DiagnosticOrientationEnzyme {
  enzymeName: string;
  forwardBandsBp: number[];
  reverseBandsBp: number[];
  discriminationBp: number;
}

export interface TopoTaResult extends CloningResult {
  mode: TopoTaMode;
  orientation: "forward" | "reverse";
  diagnosticEnzymes: DiagnosticOrientationEnzyme[];
}

const COMMON_DIAGNOSTIC_ENZYMES = [
  "EcoRI",
  "BamHI",
  "HindIII",
  "XhoI",
  "NcoI",
  "NdeI",
  "PstI",
  "KpnI",
  "SacI",
  "SalI",
  "XbaI",
  "SpeI",
  "NotI",
  "BglII",
  "EcoRV",
  "PvuII",
  "ScaI",
  "ApaI",
];

function buildOrientedSequence(
  vecSeq: string,
  insSite: number,
  payload: string,
  mode: TopoTaMode,
  orientation: "forward" | "reverse",
): {
  assembled: string;
  insertOffset: number;
  insertLen: number;
  leftJunctionSeq: string;
  rightJunctionSeq: string;
} {
  const vecLeft = vecSeq.slice(0, insSite);
  const vecRight = vecSeq.slice(insSite);

  let oriented = orientation === "reverse" ? reverseComplement(payload, false) : payload;
  let leftJunctionSeq = "";
  let rightJunctionSeq = "";
  let leadPad = 0;

  if (mode === "topo_ta" || mode === "ta_ligation") {
    // Top strand (5'->3'): vector 3'-T overhang ligates to insert 5' end, and insert 3'-A overhang ligates to vector 5' end -> vecLeft + T + insert + A + vecRight
    leftJunctionSeq = "T";
    rightJunctionSeq = "A";
    oriented = `T${oriented}A`;
    leadPad = 1;
  } else if (mode === "directional_topo") {
    const hasCacc = oriented.startsWith("CACC");
    if (!hasCacc) {
      oriented = `CACC${oriented}`;
      leadPad = 4;
    }
    leftJunctionSeq = "CACC";
    rightJunctionSeq = "BLUNT";
  } else {
    leftJunctionSeq = "BLUNT";
    rightJunctionSeq = "BLUNT";
  }

  return {
    assembled: vecLeft + oriented + vecRight,
    insertOffset: vecLeft.length + leadPad,
    insertLen: payload.length,
    leftJunctionSeq,
    rightJunctionSeq,
  };
}

export function simulateTopoTaCloning(options: TopoTaOptions): TopoTaResult {
  const { mode, insert, vector } = options;
  const warnings: string[] = [];
  const insSeq = insert.sequence.toUpperCase();
  const vecSeq = vector.sequence.toUpperCase();

  const insLen = insSeq.length;
  const mod = (n: number, m: number) => (m === 0 ? 0 : ((n % m) + m) % m);
  let start: number;
  let end: number;
  let insertWrapsOrigin = false;
  let rawPayload: string;

  if (
    insert.topology === "circular" &&
    insLen > 0 &&
    options.insertStart !== undefined &&
    options.insertEnd !== undefined &&
    options.insertStart > options.insertEnd
  ) {
    start = mod(options.insertStart, insLen);
    end = mod(options.insertEnd, insLen);
    insertWrapsOrigin = start > end;
    rawPayload = insertWrapsOrigin
      ? insSeq.slice(start) + insSeq.slice(0, end)
      : insSeq.slice(start, end);
  } else {
    start = Math.max(0, options.insertStart ?? 0);
    end = Math.min(insLen, options.insertEnd ?? insLen);
    rawPayload = insSeq.slice(start, end);
  }

  if (rawPayload.length < 6) {
    throw new Error("TOPO/TA insert sequence must be at least 6 bp.");
  }

  const orientation: "forward" | "reverse" =
    mode === "directional_topo" ? "forward" : (options.orientation ?? "forward");
  if (mode === "directional_topo" && options.orientation === "reverse") {
    warnings.push("Directional TOPO enforces 5'-CACC → forward orientation; using forward orientation.");
  }

  const mcsFeature = vector.features.find((f) => f.type === "MCS");
  const defaultSite = mcsFeature?.segments[0]
    ? Math.floor((mcsFeature.segments[0].start + mcsFeature.segments[0].end) / 2)
    : 0;
  const insSite = Math.max(0, Math.min(vecSeq.length, options.insertionSite ?? defaultSite));

  const built = buildOrientedSequence(vecSeq, insSite, rawPayload, mode, orientation);
  const afterOffset = insSite + (built.assembled.length - vecSeq.length);

  const pcrPairs = insertWrapsOrigin
    ? designPcrPrimers(rawPayload, 0, rawPayload.length, {
        topology: "linear",
        thermo: options.thermo,
      })
    : designPcrPrimers(insSeq, start, end, { thermo: options.thermo });
  const bestPair = pcrPairs[0];
  const fwdAnneal = bestPair?.forward.sequence ?? rawPayload.slice(0, Math.min(20, rawPayload.length));
  const revAnneal =
    bestPair?.reverse.sequence ??
    reverseComplement(rawPayload.slice(Math.max(0, rawPayload.length - 20)), false);
  const fwdTail = mode === "directional_topo" && !rawPayload.startsWith("CACC") ? "CACC" : "";

  const fwdSeq = fwdTail + fwdAnneal;
  const revSeq = revAnneal;
  const thermoParams: ThermoParams = { polymerase: "q5", ...options.thermo };
  const isRev = orientation === "reverse";

  const designedPrimers: Primer[] = [
    {
      id: makeUniqueId("primer-topo-f"),
      name: `${insert.name}_${mode}_F`,
      sequence: fwdSeq,
      start: isRev ? built.insertOffset + rawPayload.length - fwdAnneal.length : built.insertOffset,
      end: isRev ? built.insertOffset + rawPayload.length : built.insertOffset + fwdAnneal.length,
      strand: isRev ? -1 : 1,
      tailLength: fwdTail.length,
      tm: Number(calculateTm(fwdAnneal, thermoParams).tm.toFixed(1)),
      tmFull: Number(calculateTm(fwdSeq, thermoParams).tm.toFixed(1)),
      gcPercent: Number(gcContent(fwdSeq).toFixed(1)),
      color: "#14B8A6",
      notes:
        mode === "directional_topo"
          ? "Directional TOPO forward primer with 5'-CACC overhang tail"
          : `${mode.toUpperCase()} forward PCR primer`,
    },
    {
      id: makeUniqueId("primer-topo-r"),
      name: `${insert.name}_${mode}_R`,
      sequence: revSeq,
      start: isRev ? built.insertOffset : built.insertOffset + rawPayload.length - revAnneal.length,
      end: isRev ? built.insertOffset + revAnneal.length : built.insertOffset + rawPayload.length,
      strand: isRev ? 1 : -1,
      tailLength: 0,
      tm: Number(calculateTm(revAnneal, thermoParams).tm.toFixed(1)),
      tmFull: Number(calculateTm(revSeq, thermoParams).tm.toFixed(1)),
      gcPercent: Number(gcContent(revSeq).toFixed(1)),
      color: "#14B8A6",
      notes: `${mode.toUpperCase()} reverse PCR primer`,
    },
  ];

  const primerOrders: PrimerOrderEntry[] = designedPrimers.map((p) =>
    buildPrimerOrderEntry(p, options.thermo),
  );

  // Remap vector features and merge any circular origin-wrapping vector features split across vec2 + vec1
  const vec1Features = remapFeaturesFromSpan(vector, 0, insSite, insSite, false, false, 0, "");
  const insertFeatures = remapFeaturesFromSpan(
    insert,
    start,
    end,
    rawPayload.length,
    insertWrapsOrigin,
    isRev,
    built.insertOffset,
    "ins",
  );
  const vec2Features = remapFeaturesFromSpan(
    vector,
    insSite,
    vecSeq.length,
    vecSeq.length - insSite,
    false,
    false,
    afterOffset,
    "",
  );

  const totalLen = built.assembled.length;
  const vec2ById = new Map<string, Feature>();
  for (const f2 of vec2Features) {
    vec2ById.set(f2.id, f2);
  }
  const mergedOriginIds = new Set<string>();
  const features: Feature[] = [];

  for (const f1 of vec1Features) {
    const f2 = vec2ById.get(f1.id);
    if (
      vector.topology === "circular" &&
      f2 &&
      f2.segments.length > 0 &&
      f1.segments.length > 0 &&
      f2.segments[f2.segments.length - 1].end === totalLen &&
      f1.segments[0].start === 0
    ) {
      const vec2Last = f2.segments[f2.segments.length - 1];
      const vec1First = f1.segments[0];
      features.push({
        ...f1,
        id: `${f1.id}-vec`,
        segments: [
          ...f2.segments.slice(0, -1),
          { start: vec2Last.start, end: vec1First.end },
          ...f1.segments.slice(1),
        ],
      });
      mergedOriginIds.add(f1.id);
    } else {
      features.push({
        ...f1,
        id: `${f1.id}-vec1`,
      });
    }
  }

  features.push(...insertFeatures);

  for (const f2 of vec2Features) {
    if (mergedOriginIds.has(f2.id)) continue;
    features.push({
      ...f2,
      id: `${f2.id}-vec2`,
    });
  }

  const wrappingVectorPrimers: Primer[] = [];
  if (vector.topology === "circular") {
    for (const p of vector.primers) {
      if (p.start > p.end && p.start >= insSite && p.end <= insSite) {
        wrappingVectorPrimers.push({
          ...p,
          id: `${p.id}-vec`,
          start: afterOffset + (p.start - insSite),
          end: p.end,
        });
      }
    }
  }

  const remappedVectorPrimers: Primer[] = [
    ...remapPrimersFromSpan(vector, 0, insSite, insSite, false, false, 0, "vec1", undefined, false),
    ...remapPrimersFromSpan(
      vector,
      insSite,
      vecSeq.length,
      vecSeq.length - insSite,
      false,
      false,
      afterOffset,
      "vec2",
      undefined,
      false,
    ),
    ...wrappingVectorPrimers,
  ];
  const primers: Primer[] = [...remappedVectorPrimers, ...designedPrimers];

  const sourceSpans: HistorySourceSpan[] = [
    {
      parentId: vector.id,
      parentName: vector.name,
      parentStart: 0,
      parentEnd: insSite,
      childStart: 0,
      childEnd: insSite,
      color: pickProvenanceColor(0),
    },
    {
      parentId: insert.id,
      parentName: insert.name,
      parentStart: start,
      parentEnd: end,
      childStart: built.insertOffset,
      childEnd: built.insertOffset + rawPayload.length,
      inverted: isRev,
      color: pickProvenanceColor(1),
    },
    {
      parentId: vector.id,
      parentName: vector.name,
      parentStart: insSite,
      parentEnd: vecSeq.length,
      childStart: afterOffset,
      childEnd: built.assembled.length,
      color: pickProvenanceColor(0),
    },
  ];

  const modeLabel: Record<TopoTaMode, string> = {
    topo_ta: "TOPO TA",
    zero_blunt: "Zero Blunt TOPO",
    directional_topo: "Directional TOPO",
    ta_ligation: "TA Ligation",
  };

  const outputName =
    options.outputName ??
    `${vector.name}-${insert.name}_${orientation === "forward" ? "fwd" : "rev"}`;
  const historyNode = createHistoryNode({
    operation: "topo_cloning",
    summary: `${modeLabel[mode]} (${orientation}): ${insert.name} → ${vector.name}`,
    parentIds: [vector.id, insert.id],
    parentNames: [vector.name, insert.name],
    enzymesUsed: [mode === "ta_ligation" ? "T4 DNA Ligase" : "Vaccinia Topoisomerase I"],
    primersUsed: primerOrders.map((p) => p.name),
    sourceSpans,
  });

  const construct = buildAssembledConstruct({
    name: outputName,
    description: `${modeLabel[mode]} clone (${orientation} orientation) of ${insert.name} in ${vector.name}.`,
    sequence: built.assembled,
    topology: "circular",
    features,
    primers,
    history: mergeHistories([vector, insert], historyNode),
    tags: [mode, orientation],
  });

  const fwdBuild = buildOrientedSequence(vecSeq, insSite, rawPayload, mode, "forward");
  const revBuild = buildOrientedSequence(vecSeq, insSite, rawPayload, mode, "reverse");
  const fwdDummy: Construct = { ...construct, sequence: fwdBuild.assembled };
  const revDummy: Construct = { ...construct, sequence: revBuild.assembled };

  const diagnosticEnzymes: DiagnosticOrientationEnzyme[] = [];
  for (const enzName of COMMON_DIAGNOSTIC_ENZYMES) {
    try {
      const df = simulateDigest(fwdDummy, [enzName]);
      const dr = simulateDigest(revDummy, [enzName]);
      if (df.length < 2 || df.length > 6 || df.length !== dr.length) continue;
      const fwdBands = df.map((f) => f.length).sort((a, b) => b - a);
      const revBands = dr.map((f) => f.length).sort((a, b) => b - a);
      let maxDiff = 0;
      for (let i = 0; i < fwdBands.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(fwdBands[i] - revBands[i]));
      }
      if (maxDiff >= 100) {
        diagnosticEnzymes.push({
          enzymeName: enzName,
          forwardBandsBp: fwdBands,
          reverseBandsBp: revBands,
          discriminationBp: maxDiff,
        });
      }
    } catch {
      // ignore
    }
  }
  diagnosticEnzymes.sort((a, b) => b.discriminationBp - a.discriminationBp);

  const junctions: JunctionPreview[] = [
    {
      index: 0,
      leftPartName: vector.name,
      rightPartName: insert.name,
      position: insSite,
      junctionSequence: built.leftJunctionSeq,
      metricLabel: modeLabel[mode],
      warnings: [],
    },
    {
      index: 1,
      leftPartName: insert.name,
      rightPartName: vector.name,
      position: afterOffset,
      junctionSequence: built.rightJunctionSeq,
      metricLabel: modeLabel[mode],
      warnings: [],
    },
  ];

  const protocolMarkdown =
    mode === "ta_ligation"
      ? [
          `# TA Ligation Protocol — ${outputName}`,
          "",
          "1. **A-Tailing (if proofreading polymerase used):** Incubate purified PCR product with Taq + 0.2 mM dATP at 72°C for 15 min.",
          `2. **Ligation:** Mix 50 ng ${vector.name} T-vector + 3:1 molar insert + 1 µL 10× T4 buffer + 1 µL T4 DNA Ligase (10 µL total). Incubate 16°C 1 hr or 22°C 15 min.`,
          "3. **Transform:** Transform 2 µL into chemically competent *E. coli*.",
        ].join("\n")
      : [
          `# ${modeLabel[mode]} Cloning Protocol — ${outputName}`,
          "",
          `- **Fresh PCR product (${insert.name}):** 0.5–4 µL`,
          `- **Salt Solution (1.2 M NaCl / 0.06 M MgCl2):** 1 µL`,
          `- **TOPO Vector (${vector.name}):** 1 µL (water to 6 µL)`,
          "",
          "1. Mix gently and incubate **5 min at room temperature (22–23°C)**.",
          "2. Place on ice and transform 2 µL into One Shot TOP10 competent cells.",
        ].join("\n");

  return {
    construct,
    primers,
    primerOrders,
    junctions,
    warnings,
    protocolMarkdown,
    mode,
    orientation,
    diagnosticEnzymes: diagnosticEnzymes.slice(0, 6),
  };
}
