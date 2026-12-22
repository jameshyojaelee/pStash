/**
 * Wet-Lab Bench Calculators & Commercial Vendor Ordering Exporters (`@pstash/bio-core`).
 *
 * - Cloning Molar-Ratio Mass & Master-Mix Calculator (Gibson / Golden Gate / Ligation)
 * - dsDNA / ssDNA / RNA Unit Converter (ng/µL <-> nM <-> pmol/µL <-> copies/µL)
 * - Oligo Resuspension Calculator (nmol -> µL TE for 100 µM stock + 10 µM working aliquot)
 * - Serial Dilution Planner (standard curves, IC50 titration plates)
 * - Commercial Vendor Order Exporters (IDT, Twist, GenScript, Azenta, Eurofins)
 */

import type { PrimerOrderEntry } from "../types/index";

export interface CloningMixInsertInput {
  name: string;
  lengthBp: number;
  concentrationNgUl: number;
  /** Molar ratio relative to vector (e.g. 2 for 2:1 Gibson, 3 for 3:1 ligation). */
  molarRatio: number;
}

export interface CloningMixInput {
  method: "gibson" | "golden_gate" | "ligation";
  vectorName: string;
  vectorLengthBp: number;
  vectorMassNg: number;
  vectorConcentrationNgUl: number;
  inserts: CloningMixInsertInput[];
  totalReactionVolumeUl?: number;
  /** Number of reactions to scale master mix (adds optional 10% pipetting overage). */
  reactionCount?: number;
  includeTenPercentOverage?: boolean;
}

export interface CloningMixLine {
  reagent: string;
  requiredMassNg?: number;
  pmol?: number;
  volumePerRxnUl: number;
  totalMasterMixUl: number;
  warning?: string;
}

export interface CloningMixResult {
  method: CloningMixInput["method"];
  vectorPmol: number;
  totalDnaPmol: number;
  scaleFactor: number;
  waterPerRxnUl: number;
  lines: CloningMixLine[];
  warnings: string[];
}

const AVOGADRO = 6.02214076e23;

/**
 * Exact molar-ratio mass & pipetting recipe calculator for Gibson, Golden Gate, and Ligation.
 */
export function calculateCloningMix(input: CloningMixInput): CloningMixResult {
  if (!Number.isFinite(input.vectorLengthBp) || input.vectorLengthBp <= 0) {
    throw new RangeError("vectorLengthBp must be a positive finite number.");
  }
  if (!Number.isFinite(input.vectorMassNg) || input.vectorMassNg < 0) {
    throw new RangeError("vectorMassNg must be a non-negative finite number.");
  }
  if (!Number.isFinite(input.vectorConcentrationNgUl) || input.vectorConcentrationNgUl <= 0) {
    throw new RangeError("vectorConcentrationNgUl must be a positive finite number.");
  }
  const totalVol = input.totalReactionVolumeUl ?? 20;
  if (!Number.isFinite(totalVol) || totalVol <= 0) {
    throw new RangeError("totalReactionVolumeUl must be a positive finite number.");
  }
  const rxns = Math.max(1, Math.floor(input.reactionCount ?? 1));
  const scale = input.includeTenPercentOverage && rxns > 1 ? rxns * 1.1 : rxns;
  const warnings: string[] = [];

  // dsDNA average MW = lengthBp * 617.96 + 36.04 Da
  const dsDnaMw = (bp: number) => Math.max(1, bp) * 617.96 + 36.04;
  const vectorMw = dsDnaMw(input.vectorLengthBp);
  // pmol = (ng * 1000) / MW_Da
  const vectorPmol = (input.vectorMassNg * 1000) / vectorMw;
  const vectorVol = input.vectorMassNg / Math.max(0.01, input.vectorConcentrationNgUl);

  const vectorWarn =
    vectorVol < 0.5
      ? "Volume < 0.5 µL — dilute vector 1:10 for accurate pipetting"
      : undefined;
  if (vectorWarn) warnings.push(`${input.vectorName}: ${vectorWarn}`);

  const lines: CloningMixLine[] = [
    {
      reagent: `Vector: ${input.vectorName} (${input.vectorLengthBp.toLocaleString()} bp)`,
      requiredMassNg: round2(input.vectorMassNg),
      pmol: round4(vectorPmol),
      volumePerRxnUl: round2(vectorVol),
      totalMasterMixUl: round2(vectorVol * scale),
      warning: vectorWarn,
    },
  ];

  let totalDnaPmol = vectorPmol;
  let usedVol = vectorVol;

  for (const ins of input.inserts) {
    if (!Number.isFinite(ins.lengthBp) || ins.lengthBp <= 0) {
      throw new RangeError(`Insert "${ins.name}" lengthBp must be a positive finite number.`);
    }
    if (!Number.isFinite(ins.concentrationNgUl) || ins.concentrationNgUl <= 0) {
      throw new RangeError(`Insert "${ins.name}" concentrationNgUl must be a positive finite number.`);
    }
    if (!Number.isFinite(ins.molarRatio) || ins.molarRatio < 0) {
      throw new RangeError(`Insert "${ins.name}" molarRatio must be a non-negative finite number.`);
    }
    const insPmol = vectorPmol * ins.molarRatio;
    const insNg = (insPmol * dsDnaMw(ins.lengthBp)) / 1000;
    const insVol = insNg / Math.max(0.01, ins.concentrationNgUl);
    totalDnaPmol += insPmol;
    usedVol += insVol;
    const warn =
      insVol < 0.5
        ? `Volume ${round2(insVol)} µL < 0.5 µL — make a 1:10 dilution first`
        : undefined;
    if (warn) warnings.push(`${ins.name}: ${warn}`);
    lines.push({
      reagent: `Insert: ${ins.name} (${ins.lengthBp.toLocaleString()} bp · ${ins.molarRatio}:1)`,
      requiredMassNg: round2(insNg),
      pmol: round4(insPmol),
      volumePerRxnUl: round2(insVol),
      totalMasterMixUl: round2(insVol * scale),
      warning: warn,
    });
  }

  // Standard NEB master mix & enzyme additions
  if (input.method === "gibson") {
    const mmVol = totalVol / 2;
    usedVol += mmVol;
    lines.push({
      reagent: "NEBuilder HiFi / Gibson 2× Master Mix",
      volumePerRxnUl: round2(mmVol),
      totalMasterMixUl: round2(mmVol * scale),
    });
    if (totalDnaPmol < 0.03 || totalDnaPmol > 0.5) {
      warnings.push(
        `Total DNA is ${round4(totalDnaPmol)} pmol (NEBuilder recommends 0.03–0.2 pmol for 2–3 fragments, 0.2–0.5 pmol for 4–6 fragments).`,
      );
    }
  } else if (input.method === "golden_gate") {
    const bufVol = totalVol * 0.1;
    const enzVol = 1.0;
    usedVol += bufVol + enzVol;
    lines.push(
      {
        reagent: "T4 DNA Ligase Reaction Buffer (10×)",
        volumePerRxnUl: round2(bufVol),
        totalMasterMixUl: round2(bufVol * scale),
      },
      {
        reagent: "NEB Golden Gate Enzyme Mix (Type IIS + T4 Ligase)",
        volumePerRxnUl: enzVol,
        totalMasterMixUl: round2(enzVol * scale),
      },
    );
  } else {
    const bufVol = totalVol * 0.1;
    const ligVol = 1.0;
    usedVol += bufVol + ligVol;
    lines.push(
      {
        reagent: "T4 DNA Ligase Buffer (10×)",
        volumePerRxnUl: round2(bufVol),
        totalMasterMixUl: round2(bufVol * scale),
      },
      {
        reagent: "T4 DNA Ligase (400 U/µL)",
        volumePerRxnUl: ligVol,
        totalMasterMixUl: round2(ligVol * scale),
      },
    );
  }

  const waterPerRxnUl = Math.max(0, totalVol - usedVol);
  if (usedVol > totalVol) {
    warnings.push(
      `Reagent volumes (${round2(usedVol)} µL) exceed ${totalVol} µL reaction volume — concentrate DNA or increase reaction volume.`,
    );
  }
  lines.push({
    reagent: "Nuclease-Free H₂O (to volume)",
    volumePerRxnUl: round2(waterPerRxnUl),
    totalMasterMixUl: round2(waterPerRxnUl * scale),
  });

  return {
    method: input.method,
    vectorPmol: round4(vectorPmol),
    totalDnaPmol: round4(totalDnaPmol),
    scaleFactor: round2(scale),
    waterPerRxnUl: round2(waterPerRxnUl),
    lines,
    warnings,
  };
}

export interface NucleicAcidConversionResult {
  molecule: "dsDNA" | "ssDNA" | "RNA";
  lengthNt: number;
  molecularWeightDa: number;
  ngPerUl: number;
  nM: number;
  pmolPerUl: number;
  copiesPerUl: number;
}

/**
 * Convert between ng/µL, nM, pmol/µL, and copies/µL for dsDNA, ssDNA, or RNA.
 */
export function convertNucleicAcidUnits(params: {
  molecule: "dsDNA" | "ssDNA" | "RNA";
  lengthNt: number;
  value: number;
  unit: "ng_per_ul" | "nM";
}): NucleicAcidConversionResult {
  if (!Number.isFinite(params.lengthNt) || params.lengthNt <= 0) {
    throw new RangeError("lengthNt must be a positive finite number.");
  }
  if (!Number.isFinite(params.value) || params.value < 0) {
    throw new RangeError("value must be a non-negative finite number.");
  }
  const len = Math.max(1, params.lengthNt);
  // Unmodified 5'-OH / 3'-OH synthetic ssDNA MW matches computeOligoMolecularWeight in tm.ts (mean 308.95 - 61.96 Da)
  const mw =
    params.molecule === "dsDNA"
      ? len * 617.96 + 36.04
      : params.molecule === "ssDNA"
        ? Math.max(1, len * 308.95 - 61.96)
        : len * 321.47 + 18.02;

  // 1 ng/µL = 1e6 / MW_Da nM
  const ngPerUl =
    params.unit === "ng_per_ul" ? params.value : (params.value * mw) / 1e6;
  const nM =
    params.unit === "nM" ? params.value : (params.value * 1e6) / mw;
  const pmolPerUl = nM / 1000;
  // copies/µL = (pmol/µL * 1e-12) * Avogadro
  const copiesPerUl = pmolPerUl * 1e-12 * AVOGADRO;

  return {
    molecule: params.molecule,
    lengthNt: len,
    molecularWeightDa: Math.round(mw),
    ngPerUl: round4(ngPerUl),
    nM: round4(nM),
    pmolPerUl: round6(pmolPerUl),
    copiesPerUl,
  };
}

export interface OligoResuspensionResult {
  yieldNmol: number;
  targetStockUm: number;
  bufferToAddUl: number;
  workingStockUm: number;
  workingStockTransferUl: number;
  workingWaterUl: number;
}

/**
 * Calculate exact TE/water volume to resuspend lyophilized oligos to target stock µM (default 100 µM)
 * plus a 100 µL working aliquot at 10 µM.
 */
export function calculateOligoResuspension(
  yieldNmol: number,
  targetStockUm = 100,
  workingStockUm = 10,
  workingTotalUl = 100,
): OligoResuspensionResult {
  if (!Number.isFinite(yieldNmol) || yieldNmol < 0) {
    throw new RangeError("yieldNmol must be a non-negative finite number.");
  }
  if (!Number.isFinite(targetStockUm) || targetStockUm <= 0) {
    throw new RangeError("targetStockUm must be a positive finite number.");
  }
  if (!Number.isFinite(workingStockUm) || workingStockUm < 0) {
    throw new RangeError("workingStockUm must be a non-negative finite number.");
  }
  if (!Number.isFinite(workingTotalUl) || workingTotalUl < 0) {
    throw new RangeError("workingTotalUl must be a non-negative finite number.");
  }
  if (workingStockUm > targetStockUm) {
    throw new RangeError(
      `workingStockUm (${workingStockUm} µM) cannot exceed targetStockUm (${targetStockUm} µM).`,
    );
  }
  // 1 nmol in 10 µL = 100 µM -> volume (µL) = (nmol * 1000) / µM
  const bufferToAddUl = (yieldNmol * 1000) / Math.max(0.1, targetStockUm);
  const transferUl = (workingTotalUl * workingStockUm) / Math.max(0.1, targetStockUm);
  return {
    yieldNmol,
    targetStockUm,
    bufferToAddUl: round2(bufferToAddUl),
    workingStockUm,
    workingStockTransferUl: round2(transferUl),
    workingWaterUl: round2(Math.max(0, workingTotalUl - transferUl)),
  };
}

export interface SerialDilutionStep {
  step: number;
  label: string;
  concentration: number;
  transferFromPrevUl: number;
  diluentUl: number;
  finalVolumeUl: number;
}

/**
 * Plan a geometric serial dilution series (e.g. 8-point 1:3 IC50 dose curve or 1:10 qPCR standard curve).
 */
export function calculateSerialDilution(params: {
  startConcentration: number;
  dilutionFactor: number;
  steps: number;
  finalVolumePerStepUl: number;
}): SerialDilutionStep[] {
  const factor =
    Number.isFinite(params.dilutionFactor) && params.dilutionFactor > 1
      ? params.dilutionFactor
      : 1.1;
  const steps = Math.max(2, Math.min(24, Math.floor(params.steps)));
  const finalVol = Math.max(0, Number.isFinite(params.finalVolumePerStepUl) ? params.finalVolumePerStepUl : 0);
  // Constant-total-volume serial dilution: transferUl / finalVol = 1 / factor
  const transferUl = finalVol / factor;
  const diluentUl = finalVol - transferUl;
  const rows: SerialDilutionStep[] = [];
  for (let i = 0; i < steps; i++) {
    const fold = Math.pow(factor, i);
    const conc = params.startConcentration / fold;
    const foldLabel =
      Math.abs(fold - Math.round(fold)) < 1e-6
        ? String(Math.round(fold))
        : Number(fold.toPrecision(3)).toString();
    rows.push({
      step: i + 1,
      label: i === 0 ? "Top Stock (S1)" : `S${i + 1} (1:${foldLabel})`,
      concentration: Number(conc.toPrecision(4)),
      transferFromPrevUl: i === 0 ? 0 : round2(transferUl),
      diluentUl: i === 0 ? 0 : round2(diluentUl),
      finalVolumeUl: round2(finalVol),
    });
  }
  return rows;
}

export type CommercialVendor = "idt" | "twist" | "genscript" | "azenta" | "eurofins";

/**
 * Format primer / gene fragment orders into commercial vendor upload CSV/TSV templates.
 * Applies spreadsheet formula-injection neutralization (`=`, `+`, `-`, `@`) and strips
 * control/delimiter characters (`\t`, `\r`, `\n`) in TSV exports.
 */
export function exportCommercialVendorOrder(
  entries: ReadonlyArray<PrimerOrderEntry>,
  vendor: CommercialVendor,
): { fileName: string; mimeType: string; content: string } {
  const neutralizeCell = (raw: string): string => {
    const trimmedLeading = raw.replace(/^[\s"']+/, "");
    if (/^[=+\-@\t\r]/.test(raw) || /^[=+\-@]/.test(trimmedLeading)) {
      return `'${raw}`;
    }
    return raw;
  };
  const csvEsc = (v: string) => {
    const safe = neutralizeCell(v);
    return safe.includes(",") || safe.includes('"') || safe.includes("\n") || safe.includes("\r")
      ? `"${safe.replace(/"/g, '""')}"`
      : safe;
  };
  const tsvEsc = (v: string) =>
    neutralizeCell(v.replace(/[\t\r\n]+/g, " "));

  if (vendor === "idt") {
    const lines = ["Name,Sequence,Scale,Purification"];
    for (const e of entries) {
      lines.push(
        [
          csvEsc(e.name),
          csvEsc(e.sequence.toUpperCase()),
          csvEsc(e.scale),
          csvEsc(e.purification),
        ].join(","),
      );
    }
    return { fileName: "pstash_idt_order.csv", mimeType: "text/csv", content: lines.join("\n") };
  }

  if (vendor === "twist") {
    const lines = ["Name,Sequence,Notes"];
    for (const e of entries) {
      lines.push(
        [csvEsc(e.name), csvEsc(e.sequence.toUpperCase()), csvEsc(e.notes ?? "")].join(","),
      );
    }
    return { fileName: "pstash_twist_order.csv", mimeType: "text/csv", content: lines.join("\n") };
  }

  if (vendor === "genscript") {
    const lines = ["Oligo Name,Sequence (5'-3'),Scale,Purification,Notes"];
    for (const e of entries) {
      lines.push(
        [
          csvEsc(e.name),
          csvEsc(e.sequence.toUpperCase()),
          csvEsc(e.scale),
          csvEsc(e.purification),
          csvEsc(e.notes ?? ""),
        ].join(","),
      );
    }
    return {
      fileName: "pstash_genscript_order.csv",
      mimeType: "text/csv",
      content: lines.join("\n"),
    };
  }

  // Azenta / Eurofins tab-delimited bulk paste
  const lines = ["Name\tSequence\tScale\tPurification"];
  for (const e of entries) {
    lines.push(
      `${tsvEsc(e.name)}\t${tsvEsc(e.sequence.toUpperCase())}\t${tsvEsc(e.scale)}\t${tsvEsc(e.purification)}`,
    );
  }
  return {
    fileName: `pstash_${vendor}_order.tsv`,
    mimeType: "text/tab-separated-values",
    content: lines.join("\n"),
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
