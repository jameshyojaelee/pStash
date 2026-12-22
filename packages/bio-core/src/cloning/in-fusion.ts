/**
 * Seamless Homology Assembly Presets: Takara In-Fusion, SLIC, and CPEC.
 *
 * Extends the core Gibson/HiFi multi-fragment engine with method-specific overlap
 * lengths, target Tm rules, and authentic bench protocols.
 */

import type { CloningResult, GibsonOptions } from "../types/cloning";
import { cloneGibsonAssembly } from "./gibson";

export type SeamlessHomologyMethod = "gibson" | "nebuilder_hifi" | "in_fusion" | "cpec" | "slic";

export interface SeamlessHomologyOptions extends GibsonOptions {
  method: SeamlessHomologyMethod;
}

export function simulateSeamlessHomology(options: SeamlessHomologyOptions): CloningResult {
  const { method } = options;
  const presetDefaults: Record<
    SeamlessHomologyMethod,
    { overlapLength: number; targetOverlapTm: number; title: string }
  > = {
    gibson: { overlapLength: 25, targetOverlapTm: 54, title: "Gibson Assembly (50°C Isothermal)" },
    nebuilder_hifi: { overlapLength: 20, targetOverlapTm: 52, title: "NEBuilder HiFi DNA Assembly" },
    in_fusion: { overlapLength: 15, targetOverlapTm: 50, title: "Takara In-Fusion Snap Assembly" },
    cpec: { overlapLength: 22, targetOverlapTm: 62, title: "Circular Polymerase Extension Cloning (CPEC)" },
    slic: { overlapLength: 20, targetOverlapTm: 52, title: "Sequence and Ligation-Independent Cloning (SLIC)" },
  };

  const preset = presetDefaults[method];
  const resolvedOverlapLength =
    options.overlapLength !== undefined
      ? options.overlapLength
      : method === "in_fusion"
        ? preset.overlapLength
        : undefined;
  const res = cloneGibsonAssembly({
    ...options,
    ...(resolvedOverlapLength !== undefined ? { overlapLength: resolvedOverlapLength } : {}),
    targetOverlapTm: options.targetOverlapTm ?? preset.targetOverlapTm,
  });

  if (method === "gibson") return res;

  const extraProtocol =
    method === "in_fusion"
      ? `\n\n### In-Fusion Snap Conditions\n- **Overlap:** ${options.overlapLength ?? 15} bp\n- **Incubation:** 50°C for 15 min in 10 µL (2 µL 5× In-Fusion Snap Master Mix), then immediately on ice.`
      : method === "cpec"
        ? `\n\n### CPEC Thermocycler Conditions\n- **Overlap Tm:** ~${options.targetOverlapTm ?? 62}°C\n- **Cycling:** 98°C 30 s; 15 cycles of (98°C 10 s, 60–62°C 30 s, 72°C 30 s/kb); final 72°C 5 min.`
        : method === "slic"
          ? `\n\n### SLIC Conditions\n- **Exonuclease chew-back:** T4 DNA polymerase (no dNTPs) 22°C for 2.5 min, quench with 10 mM dCTP on ice.`
          : "";

  return {
    ...res,
    construct: {
      ...res.construct,
      metadata: {
        ...res.construct.metadata,
        tags: Array.from(new Set([...res.construct.metadata.tags, method])),
      },
    },
    protocolMarkdown: `# ${preset.title}\n\n${res.protocolMarkdown}${extraProtocol}`,
  };
}
