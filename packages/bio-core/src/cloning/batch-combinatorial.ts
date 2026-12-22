/**
 * High-throughput combinatorial batch assembly engine (Golden Gate & Gibson).
 *
 * Expands multi-slot part libraries (e.g. [Promoters] x [Genes] x [Tags]),
 * executes fast cached assemblies across all combinations (<200ms),
 * deduplicates shared primers across constructs, and outputs a ready-to-order
 * 96-well plate layout (`A1..H12`) + IDT plate CSV.
 */

import type {
  BatchAssemblyResult,
  BatchAssemblySpec,
  CloningPart,
  PrimerOrderEntry,
} from "../types/cloning";
import type { Construct, Primer } from "../types/construct";
import { assignWellCoordinates, exportPrimerOrder } from "../export/primer-orders";
import { cloneGibsonAssembly, type GibsonPrimerCacheEntry } from "./gibson";
import {
  cloneGoldenGate,
  selectOptimalOverhangs,
  type GoldenGatePrimerCacheEntry,
} from "./golden-gate";
import { createHistoryNode, mergeHistories } from "./history";

function cartesianProduct<T>(arrays: T[][]): T[][] {
  if (arrays.length === 0) return [[]];
  return arrays.reduce<T[][]>(
    (acc, curr) => {
      const next: T[][] = [];
      for (const prefix of acc) {
        for (const item of curr) {
          next.push([...prefix, item]);
        }
      }
      return next;
    },
    [[]],
  );
}

/**
 * Expand a combinatorial part specification across all slot combinations,
 * run Golden Gate or Gibson assembly for each combination, deduplicate shared
 * primers, and assign 96-well plate coordinates (`A1..H12`).
 */
export function runCombinatorialBatch(spec: BatchAssemblySpec): BatchAssemblyResult {
  if (spec.slots.length === 0) {
    throw new Error("BatchAssemblySpec requires at least one part slot.");
  }
  for (const slot of spec.slots) {
    if (slot.parts.length === 0) {
      throw new Error(`Batch slot "${slot.slotName}" contains no parts.`);
    }
  }

  const combinations = cartesianProduct(spec.slots.map((s) => s.parts));
  const totalCombinations = combinations.length;
  const warnings: string[] = [];
  const constructs: Construct[] = [];

  // Map uppercase primer sequence -> deduplicated PrimerOrderEntry + construct usage list
  const primerBySeq = new Map<
    string,
    { entry: PrimerOrderEntry; usedIn: Set<string> }
  >();

  // For Golden Gate, lock one shared optimal overhang set across all combinations so
  // every part at slot `k` uses identical primers across all combinations!
  const sharedGgEnzyme = spec.goldenGateEnzyme ?? "BsaI";
  const sharedGgOverhangs =
    spec.method === "golden_gate"
      ? selectOptimalOverhangs(1 + spec.slots.length, sharedGgEnzyme)
      : undefined;

  const fidelities: number[] = [];
  const ggPrimerCache = new Map<string, GoldenGatePrimerCacheEntry>();
  const gibsonPrimerCache = new Map<string, GibsonPrimerCacheEntry>();

  for (let idx = 0; idx < combinations.length; idx++) {
    const combo: CloningPart[] = combinations[idx];
    const partLabels = combo.map((p, sIdx) => p.label ?? p.construct.name ?? `Slot${sIdx + 1}`);
    const prefix = spec.namePrefix ?? spec.backbone.label ?? spec.backbone.construct.name;
    const productName = `${prefix}_${partLabels.join("_")}`;

    let assembled: Construct;
    let primerOrders: PrimerOrderEntry[];
    let stepPrimers: Primer[];

    if (spec.method === "golden_gate") {
      const res = cloneGoldenGate({
        backbone: spec.backbone,
        inserts: combo,
        enzyme: sharedGgEnzyme,
        overhangs: sharedGgOverhangs,
        autoDomesticate: true,
        organism: spec.organism ?? "ecoli",
        thermo: spec.thermo,
        productName,
        primerCache: ggPrimerCache,
      });
      assembled = res.construct;
      primerOrders = res.primerOrders;
      stepPrimers = res.primers;
      fidelities.push(res.goldenGateReport.overallFidelity);
      for (const w of res.warnings) {
        const tagged = `[${productName}] ${w}`;
        if (!warnings.includes(tagged)) warnings.push(tagged);
      }
    } else {
      const res = cloneGibsonAssembly({
        parts: [spec.backbone, ...combo],
        overlapLength: spec.overlapLength ?? 24,
        outputTopology: "circular",
        thermo: spec.thermo,
        productName,
        primerCache: gibsonPrimerCache,
      });
      assembled = res.construct;
      primerOrders = res.primerOrders;
      stepPrimers = res.primers;
      for (const w of res.warnings) {
        const tagged = `[${productName}] ${w}`;
        if (!warnings.includes(tagged)) warnings.push(tagged);
      }
    }

    // Tag with combinatorial batch provenance node
    const batchNode = createHistoryNode({
      operation: "combinatorial_batch",
      summary: `Combinatorial batch member #${idx + 1}/${totalCombinations} (${partLabels.join(" × ")})`,
      parents: [spec.backbone.construct, ...combo.map((c) => c.construct)],
      primersUsed: stepPrimers.map((p) => p.name),
      parameters: {
        batchIndex: idx,
        totalCombinations,
        method: spec.method,
        slotAssignments: Object.fromEntries(
          spec.slots.map((slot, sIdx) => [slot.slotName, partLabels[sIdx]]),
        ),
      },
    });

    const taggedConstruct: Construct = {
      ...assembled,
      history: mergeHistories([assembled], batchNode),
      metadata: {
        ...assembled.metadata,
        tags: Array.from(new Set([...assembled.metadata.tags, "combinatorial-batch"])),
      },
    };
    constructs.push(taggedConstruct);

    // Deduplicate primers by exact uppercase sequence
    for (const order of primerOrders) {
      const key = order.sequence.toUpperCase();
      const existing = primerBySeq.get(key);
      if (existing) {
        existing.usedIn.add(productName);
      } else {
        primerBySeq.set(key, {
          entry: { ...order },
          usedIn: new Set([productName]),
        });
      }
    }
  }

  const rawEntries = Array.from(primerBySeq.values()).map(({ entry, usedIn }) => ({
    ...entry,
    notes: `Used in ${usedIn.size} construct${usedIn.size === 1 ? "" : "s"} (${Array.from(usedIn).slice(0, 3).join(", ")}${usedIn.size > 3 ? ", ..." : ""})`,
  }));

  // Disambiguate colliding oligo names that correspond to distinct sequences (e.g. Gibson primers
  // with different 5' overlap tails for adjacent slot combinations).
  const nameCounts = new Map<string, number>();
  for (const entry of rawEntries) {
    nameCounts.set(entry.name, (nameCounts.get(entry.name) ?? 0) + 1);
  }
  const nameSeen = new Map<string, number>();
  const rawDeduped: PrimerOrderEntry[] = rawEntries.map((entry) => {
    if ((nameCounts.get(entry.name) ?? 0) <= 1) return entry;
    const idx = (nameSeen.get(entry.name) ?? 0) + 1;
    nameSeen.set(entry.name, idx);
    return {
      ...entry,
      name: `${entry.name}_${idx}`,
    };
  });

  // Assign 96-well coordinates (A1..H12)
  const deduplicatedPrimers = assignWellCoordinates(rawDeduped, {
    zeroPadWell: false,
    plateFillOrder: "row",
    overwrite: true,
  });

  const plateMapCsv = exportPrimerOrder(deduplicatedPrimers, "idt_plate", {
    zeroPadWell: false,
    plateFillOrder: "row",
  });

  const meanFidelity =
    fidelities.length > 0
      ? Math.round(
          (fidelities.reduce((acc, f) => acc + f, 0) / fidelities.length) * 10000,
        ) / 10000
      : undefined;

  return {
    constructs,
    deduplicatedPrimers,
    totalCombinations,
    ...(meanFidelity !== undefined ? { meanFidelity } : {}),
    warnings,
    plateMapCsv,
  };
}
