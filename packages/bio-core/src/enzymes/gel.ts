/**
 * Virtual agarose gel electrophoresis simulator using a Ferguson-plot non-linear
 * mobility model (0.5% - 3.0% agarose), supercoiled/nicked circular conformations,
 * mass-proportional fluorescence intensity, and commercial DNA ladders.
 */

import { DEFAULT_LADDER_ID, DNA_LADDERS } from "@pstash/bio-data";
import type { Construct } from "../types/construct";
import type {
  DigestFragment,
  DnaConformation,
  DnaLadder,
  GelBand,
  GelLane,
  GelSimulationResult,
  RestrictionEnzyme,
} from "../types/enzymes";
import { findRestrictionSites, simulateDigest } from "./digest";

/** Apparent size multipliers for circular plasmid conformations relative to linear DNA. */
const SUPERCOILED_APPARENT_FACTOR = 0.72;
const NICKED_CIRCULAR_APPARENT_FACTOR = 1.35;

export interface GelSimulationOptions {
  /** Agarose gel percentage w/v (0.5 - 3.0, default: 1.0). */
  agarosePercent?: number;
  /** Electrophoresis voltage in V (default: 100). */
  voltageV?: number;
  /** Run duration in minutes (default: 45). */
  runTimeMin?: number;
  /** Ladder ID from `DNA_LADDERS` (default: `DEFAULT_LADDER_ID` = "neb_1kb_plus"). */
  ladderId?: string;
  /** Optional custom ladder definitions overriding/extending `DNA_LADDERS`. */
  ladders?: Record<string, DnaLadder>;
  /** Automatically prepend a ladder lane if none is explicitly supplied (default: true). */
  includeLadder?: boolean;
  /** Optional custom enzyme list forwarded to digest lanes. */
  enzymes?: readonly RestrictionEnzyme[];
}

export type GelLaneInput =
  | {
      id?: string;
      label?: string;
      kind: "ladder";
      ladderId?: string;
      ladder?: DnaLadder;
    }
  | {
      id?: string;
      label: string;
      kind: "digest";
      construct?: Pick<Construct, "id" | "sequence" | "topology"> & {
        metadata?: Construct["metadata"];
      };
      enzymes?: readonly string[];
      fragments?: readonly DigestFragment[];
      constructId?: string;
    }
  | {
      id?: string;
      label: string;
      kind: "undigested";
      construct: Pick<Construct, "id" | "sequence" | "topology">;
      /** Fraction of circular plasmid that is supercoiled vs nicked (default: 0.80). */
      supercoiledFraction?: number;
    }
  | {
      id?: string;
      label: string;
      kind: "pcr";
      bandSizesBp: readonly number[];
      constructId?: string;
    };

/**
 * Format a fragment size cleanly for gel band labeling (e.g., "2.69 kb", "322 bp").
 */
function formatBandSize(bp: number): string {
  if (bp >= 1000) {
    const kb = bp / 1000;
    return `${kb >= 10 ? kb.toFixed(1) : kb.toFixed(2)} kb`;
  }
  return `${Math.round(bp)} bp`;
}

/**
 * Compute normalized relative migration distance (0.0 = well, 1.0 = dye front)
 * using an Ogston / Ferguson non-linear mobility model for 0.5% - 3.0% agarose gels.
 *
 * Strictly monotonically decreasing with `apparentSizeBp` (smaller fragments migrate further)
 * and decreasing with higher `agarosePercent`.
 */
export function computeGelMigration(
  apparentSizeBp: number,
  agarosePercent = 1.0,
  voltageV = 100,
  runTimeMin = 45,
): number {
  if (!Number.isFinite(apparentSizeBp) || apparentSizeBp <= 0) return 0;
  if (
    !Number.isFinite(voltageV) ||
    !Number.isFinite(runTimeMin) ||
    voltageV <= 0 ||
    runTimeMin <= 0
  ) {
    return 0;
  }

  const safeGel = Number.isFinite(agarosePercent) ? agarosePercent : 1.0;
  const clampedGel = Math.max(0.5, Math.min(3.0, safeGel));
  const clampedSize = Math.max(1, apparentSizeBp);
  const runScale = (voltageV * runTimeMin) / (100 * 45);

  // Ferguson retardation coefficient K_R(L) increases smoothly and strictly monotonically for all L >= 1 bp
  const logTerm = Math.log10(clampedSize + 5);
  const kr = 0.04 + 0.16 * Math.pow(logTerm, 1.15);

  // Relative electrophoretic mobility mu = mu0 * 10^(-K_R * C^0.72 * 0.52)
  const rawMobility = Math.pow(10, -kr * Math.pow(clampedGel, 0.72) * 0.52);

  // Scale by run progress (V * t) and soft-bound into (0, 1) without flat-clamping large/small fragments
  const scaled = rawMobility * Math.pow(runScale, 0.55);
  const normalized = scaled / (scaled + 0.22);
  return Number(Math.max(0.0001, Math.min(0.9999, normalized)).toFixed(6));
}

function makeBand(
  sizeBp: number,
  conformation: DnaConformation,
  intensity: number,
  agarosePercent: number,
  voltageV: number,
  runTimeMin: number,
  extra?: Partial<Pick<GelBand, "label" | "isReferenceBand" | "fragmentIndex">>,
): GelBand {
  const apparentSizeBp =
    conformation === "supercoiled"
      ? Math.round(sizeBp * SUPERCOILED_APPARENT_FACTOR)
      : conformation === "nicked_circular"
        ? Math.round(sizeBp * NICKED_CIRCULAR_APPARENT_FACTOR)
        : sizeBp;

  return {
    sizeBp,
    apparentSizeBp,
    relativeMigration: computeGelMigration(apparentSizeBp, agarosePercent, voltageV, runTimeMin),
    intensity: Number(Math.max(0.08, Math.min(1.0, intensity)).toFixed(3)),
    conformation,
    label: extra?.label ?? formatBandSize(sizeBp),
    isReferenceBand: extra?.isReferenceBand,
    fragmentIndex: extra?.fragmentIndex,
  };
}

function buildLadderLane(
  ladder: DnaLadder,
  id: string,
  label: string | undefined,
  agarosePercent: number,
  voltageV: number,
  runTimeMin: number,
): GelLane {
  const maxWeight = Math.max(...ladder.bands.map((b) => b.weight), 1);
  const bands: GelBand[] = ladder.bands.map((b) => {
    // Reference bands glow noticeably brighter; non-reference bands scale modestly with log(size)
    const sizeMassFactor = 0.55 + 0.45 * (Math.log10(Math.max(b.sizeBp, 50)) / 4.5);
    const intensity = Math.min(1.0, (b.weight / maxWeight) * (b.weight >= 2.0 ? 1.0 : sizeMassFactor));
    return makeBand(b.sizeBp, "linear", intensity, agarosePercent, voltageV, runTimeMin, {
      label: b.label ?? formatBandSize(b.sizeBp),
      isReferenceBand: b.weight >= 2.0,
    });
  });
  bands.sort((a, b) => a.relativeMigration - b.relativeMigration);

  return {
    id,
    label: label ?? ladder.name,
    kind: "ladder",
    bands,
  };
}

/**
 * Simulate a multi-lane virtual agarose gel with commercial ladders, restriction digests,
 * undigested circular/linear constructs, and PCR amplicons.
 */
export function simulateAgaroseGel(
  lanesInput: readonly GelLaneInput[],
  options: GelSimulationOptions = {},
): GelSimulationResult {
  const agarosePercent = Math.max(0.5, Math.min(3.0, options.agarosePercent ?? 1.0));
  const voltageV = options.voltageV ?? 100;
  const runTimeMin = options.runTimeMin ?? 45;
  const ladderMap: Record<string, DnaLadder> = {
    ...(DNA_LADDERS as Record<string, DnaLadder>),
    ...(options.ladders ?? {}),
  };
  const ladderId = options.ladderId ?? DEFAULT_LADDER_ID;
  const includeLadder = options.includeLadder ?? true;

  const lanes: GelLane[] = [];
  const hasExplicitLadder = lanesInput.some((l) => l.kind === "ladder");

  if (includeLadder && !hasExplicitLadder) {
    const defaultLadder = ladderMap[ladderId] ?? Object.values(ladderMap)[0];
    if (defaultLadder) {
      lanes.push(
        buildLadderLane(defaultLadder, "lane-ladder", "Ladder", agarosePercent, voltageV, runTimeMin),
      );
    }
  }

  lanesInput.forEach((input, idx) => {
    const laneId = input.id ?? `lane-${idx + 1}`;

    if (input.kind === "ladder") {
      const ladder =
        input.ladder ??
        ladderMap[input.ladderId ?? ladderId] ??
        Object.values(ladderMap)[0];
      if (ladder) {
        lanes.push(
          buildLadderLane(ladder, laneId, input.label, agarosePercent, voltageV, runTimeMin),
        );
      }
      return;
    }

    if (input.kind === "undigested") {
      const sizeBp = input.construct.sequence.length;
      const bands: GelBand[] = [];
      if (sizeBp > 0) {
        if (input.construct.topology === "circular") {
          const scFrac = Math.max(0.1, Math.min(0.95, input.supercoiledFraction ?? 0.8));
          const ocFrac = 1 - scFrac;
          bands.push(
            makeBand(sizeBp, "supercoiled", scFrac, agarosePercent, voltageV, runTimeMin, {
              label: `${formatBandSize(sizeBp)} (SC)`,
            }),
            makeBand(sizeBp, "nicked_circular", Math.max(0.2, ocFrac * 1.2), agarosePercent, voltageV, runTimeMin, {
              label: `${formatBandSize(sizeBp)} (OC)`,
            }),
          );
        } else {
          bands.push(makeBand(sizeBp, "linear", 0.9, agarosePercent, voltageV, runTimeMin));
        }
        bands.sort((a, b) => a.relativeMigration - b.relativeMigration);
      }
      lanes.push({
        id: laneId,
        label: input.label,
        kind: "undigested",
        bands,
        constructId: input.construct.id,
      });
      return;
    }

    if (input.kind === "pcr") {
      const maxBp = Math.max(...input.bandSizesBp, 1);
      const bands = input.bandSizesBp
        .filter((bp) => bp > 0)
        .map((bp) =>
          makeBand(
            bp,
            "linear",
            Math.max(0.25, Math.pow(bp / maxBp, 0.75)),
            agarosePercent,
            voltageV,
            runTimeMin,
          ),
        );
      bands.sort((a, b) => a.relativeMigration - b.relativeMigration);
      lanes.push({
        id: laneId,
        label: input.label,
        kind: "pcr",
        bands,
        constructId: input.constructId,
      });
      return;
    }

    // kind === "digest"
    const fragments: readonly DigestFragment[] =
      input.fragments ??
      (input.construct
        ? simulateDigest(input.construct, input.enzymes ?? [], { enzymes: options.enzymes })
        : []);

    const isUncutCircular =
      input.construct?.topology === "circular" &&
      fragments.length === 1 &&
      !fragments[0].leftEnzyme &&
      !fragments[0].rightEnzyme;

    // Check whether an active nicking endonuclease relaxed supercoiled plasmid DNA into open-circular (OC)
    const isNickedCircular =
      isUncutCircular &&
      input.construct !== undefined &&
      (input.enzymes?.length ?? 0) > 0 &&
      findRestrictionSites(input.construct, {
        enzymes: options.enzymes,
        enzymeNames: input.enzymes,
        includeBlocked: false,
        includeNicking: true,
      }).length > 0;

    let bands: GelBand[];
    if (isNickedCircular) {
      const sizeBp = fragments[0].length;
      bands = [
        makeBand(sizeBp, "nicked_circular", 0.9, agarosePercent, voltageV, runTimeMin, {
          label: `${formatBandSize(sizeBp)} (OC)`,
          fragmentIndex: 0,
        }),
      ];
    } else if (isUncutCircular) {
      const sizeBp = fragments[0].length;
      bands = [
        makeBand(sizeBp, "supercoiled", 0.8, agarosePercent, voltageV, runTimeMin, {
          label: `${formatBandSize(sizeBp)} (SC)`,
          fragmentIndex: 0,
        }),
        makeBand(sizeBp, "nicked_circular", 0.3, agarosePercent, voltageV, runTimeMin, {
          label: `${formatBandSize(sizeBp)} (OC)`,
          fragmentIndex: 0,
        }),
      ];
    } else {
      // Equimolar restriction fragments: fluorescence intensity proportional to fragment mass (bp)
      const maxLen = Math.max(...fragments.map((f) => f.length), 1);
      bands = fragments.map((frag) => {
        const massRatio = frag.length / maxLen;
        const intensity = Math.max(0.12, Math.pow(massRatio, 0.85));
        return makeBand(frag.length, "linear", intensity, agarosePercent, voltageV, runTimeMin, {
          fragmentIndex: frag.index,
        });
      });
    }

    bands.sort((a, b) => a.relativeMigration - b.relativeMigration);
    lanes.push({
      id: laneId,
      label: input.label,
      kind: "digest",
      bands,
      enzymes: input.enzymes ? [...input.enzymes] : undefined,
      constructId: input.constructId ?? input.construct?.id,
    });
  });

  return {
    agarosePercent,
    voltageV,
    runTimeMin,
    ladderId,
    lanes,
  };
}
