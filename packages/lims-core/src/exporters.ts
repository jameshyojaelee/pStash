/**
 * @pstash/lims-core — Lab Printer & Liquid-Handler Worklist Exporters
 *
 * - Zebra ZPL II thermal cryo-label generator (QR + Code128)
 * - Inventory CSV export
 * - Beckman Coulter / Labcyte Echo Acoustic CSV worklist (nL droplet-quantized)
 * - Opentrons OT-2 / Flex Python Protocol API v2 script generator
 * - Hamilton STAR / Tecan worklist CSV generator
 */

import type {
  BoxOrPlate,
  Container,
  EchoWorklistOptions,
  HamiltonWorklistOptions,
  LiquidTransferTask,
  OpentronsExportOptions,
  RegistryEntity,
  ZplLabelOptions,
} from "./types";

export interface ContainerExportContext {
  box?: BoxOrPlate;
  locationPath?: string;
  entity?: RegistryEntity;
}

export type ContainerContextResolver = (
  container: Container
) => ContainerExportContext;

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

function csvEscape(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  const safe = FORMULA_TRIGGER_RE.test(value) ? `'${value}` : value;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function assertValidTransferTasks(tasks: LiquidTransferTask[]): void {
  for (let i = 0; i < tasks.length; i++) {
    const vol = tasks[i].volumeUl;
    if (!Number.isFinite(vol) || vol <= 0) {
      throw new Error(
        `Invalid transfer volume at task ${i + 1} (${vol} uL): volumeUl must be a finite number greater than 0.`
      );
    }
  }
}

function zplSanitize(value: string): string {
  return value.replace(/[\^~\\]/g, " ").replace(/[\r\n]+/g, " ").trim();
}

function pyEscape(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]+/g, " ");
}

/**
 * Generate Zebra ZPL II cryo-tube / plate labels (`^XA ... ^XZ` blocks).
 */
export function generateZplLabels(
  containers: Container[],
  resolveContext: ContainerContextResolver = () => ({}),
  options: ZplLabelOptions = {}
): string {
  const dpi = options.dpi ?? 300;
  const scale = dpi === 300 ? 1 : 0.68;
  const width = options.labelWidthDots ?? Math.round(406 * (dpi === 300 ? 1.48 : 1));
  const height = options.labelHeightDots ?? Math.round(203 * (dpi === 300 ? 1.48 : 1));
  const includeQr = options.includeQr ?? true;
  const includeLinear = options.includeLinearBarcode ?? false;

  const blocks = containers.map((container) => {
    const ctx = resolveContext(container);
    const registryId = ctx.entity?.registryId ?? "UNASSIGNED";
    const entityName = zplSanitize(ctx.entity?.name ?? container.notes ?? "Sample");
    const boxLabel = zplSanitize(ctx.box?.name ?? container.boxId);
    const concStr =
      container.concentrationNgUl !== undefined
        ? `${container.concentrationNgUl} ${container.concentrationUnit ?? "ng/uL"}`
        : "Conc: N/A";
    const volStr = `${container.volumeUl} uL`;
    const ftStr = `FT:${container.freezeThawCount}`;
    const qrPayload = zplSanitize(
      `${container.barcode}|${registryId}|${entityName}|${boxLabel}:${container.well}`
    );

    const lines: string[] = [
      "^XA",
      `^PW${width}`,
      `^LL${height}`,
      "^CI28",
    ];

    const qrX = Math.round(20 * scale);
    const textX = includeQr ? Math.round(150 * scale) : Math.round(20 * scale);

    if (includeQr) {
      const mag = dpi === 300 ? 4 : 3;
      lines.push(`^FO${qrX},${Math.round(18 * scale)}^BQN,2,${mag}^FDQA,${qrPayload}^FS`);
    }

    lines.push(
      `^FO${textX},${Math.round(18 * scale)}^A0N,${Math.round(28 * scale)},${Math.round(28 * scale)}^FD${zplSanitize(registryId)} [${zplSanitize(container.well)}]^FS`,
      `^FO${textX},${Math.round(52 * scale)}^A0N,${Math.round(22 * scale)},${Math.round(22 * scale)}^FD${entityName.slice(0, 26)}^FS`,
      `^FO${textX},${Math.round(82 * scale)}^A0N,${Math.round(18 * scale)},${Math.round(18 * scale)}^FD${zplSanitize(concStr)} | ${volStr} | ${ftStr}^FS`,
      `^FO${textX},${Math.round(108 * scale)}^A0N,${Math.round(16 * scale)},${Math.round(16 * scale)}^FD${boxLabel.slice(0, 28)}^FS`,
      `^FO${textX},${Math.round(132 * scale)}^A0N,${Math.round(16 * scale)},${Math.round(16 * scale)}^FD${zplSanitize(container.barcode)}^FS`
    );

    if (includeLinear) {
      lines.push(
        `^FO${qrX},${Math.round(160 * scale)}^BY2^BCN,${Math.round(36 * scale)},N,N,N^FD${zplSanitize(container.barcode)}^FS`
      );
    }

    lines.push("^XZ");
    return lines.join("\n");
  });

  return blocks.join("\n\n");
}

/**
 * Export physical containers & registry metadata as a standard CSV inventory sheet.
 */
export function exportInventoryCsv(
  containers: Container[],
  resolveContext: ContainerContextResolver = () => ({})
): string {
  const headers = [
    "Barcode",
    "Registry ID",
    "Entity Name",
    "Prefix",
    "Location Path",
    "Box / Plate",
    "Well",
    "Volume (uL)",
    "Initial Volume (uL)",
    "Concentration",
    "Unit",
    "Freeze-Thaw Count",
    "Status",
    "Lot Number",
    "Updated At",
  ];

  const rows = containers.map((c) => {
    const ctx = resolveContext(c);
    return [
      csvEscape(c.barcode),
      csvEscape(ctx.entity?.registryId ?? ""),
      csvEscape(ctx.entity?.name ?? ""),
      csvEscape(ctx.entity?.prefix ?? ""),
      csvEscape(ctx.locationPath ?? ""),
      csvEscape(ctx.box?.name ?? c.boxId),
      csvEscape(c.well),
      csvEscape(c.volumeUl),
      csvEscape(c.initialVolumeUl),
      csvEscape(c.concentrationNgUl ?? ""),
      csvEscape(c.concentrationUnit ?? "ng/uL"),
      csvEscape(c.freezeThawCount),
      csvEscape(c.status),
      csvEscape(c.lotNumber ?? ""),
      csvEscape(c.updatedAt),
    ].join(",");
  });

  return [headers.join(","), ...rows].join("\n");
}

/**
 * Export liquid transfers for Beckman Coulter / Labcyte Echo Acoustic Liquid Handlers.
 * Converts volume from uL to nL, quantized to 2.5 nL Echo droplet increments.
 */
export function exportEchoWorklistCsv(
  tasks: LiquidTransferTask[],
  options: EchoWorklistOptions = {}
): string {
  assertValidTransferTasks(tasks);
  const srcType = options.sourcePlateType ?? "384PP_AQ_BP";
  const dstType = options.destinationPlateType ?? "384LDV_Plus";
  const defaultSrcName = options.defaultSourcePlateName ?? "Source_Plate_1";
  const defaultDstName = options.defaultDestinationPlateName ?? "Dest_Plate_1";

  const headers = [
    "Source Plate Name",
    "Source Plate Barcode",
    "Source Plate Type",
    "Source Well",
    "Destination Plate Name",
    "Destination Plate Barcode",
    "Destination Plate Type",
    "Destination Well",
    "Transfer Volume",
    "Sample Name",
    "Registry ID",
  ];

  const rows = tasks.map((task, idx) => {
    const rawNl = task.volumeUl * 1000;
    // Echo acoustic droplets are multiples of 2.5 nL
    const quantizedNl = Math.round(rawNl / 2.5) * 2.5;
    if (rawNl < 2.5 || quantizedNl <= 0) {
      throw new Error(
        `Invalid Echo transfer volume at task ${idx + 1} (${task.volumeUl} uL): below minimum Echo droplet resolution of 2.5 nL (0.0025 uL).`
      );
    }
    const volNum = Number.isInteger(quantizedNl)
      ? quantizedNl
      : Number(quantizedNl.toFixed(1));

    return [
      csvEscape(task.sourcePlateName ?? defaultSrcName),
      csvEscape(task.sourceBarcode ?? ""),
      csvEscape(srcType),
      csvEscape(task.sourceWell),
      csvEscape(task.destinationPlateName ?? defaultDstName),
      csvEscape(task.destinationBarcode ?? ""),
      csvEscape(dstType),
      csvEscape(task.destinationWell),
      csvEscape(volNum),
      csvEscape(task.sampleName ?? ""),
      csvEscape(task.registryId ?? ""),
    ].join(",");
  });

  return [headers.join(","), ...rows].join("\n");
}

const ALLOWED_OPENTRONS_ROBOT_TYPES = new Set(["OT-2", "Flex"]);
const ALLOWED_OPENTRONS_API_LEVELS = new Set(["2.16", "2.19", "2.20"]);
const ALLOWED_OPENTRONS_MOUNTS = new Set(["left", "right"]);
const OT2_DECK_SLOTS = ["1", "4", "7", "10", "2", "5", "8", "11", "3", "6", "9"];
const FLEX_DECK_SLOTS = [
  "C1",
  "B1",
  "A1",
  "D1",
  "C2",
  "B2",
  "A2",
  "D2",
  "C3",
  "B3",
  "A3",
  "D3",
];

/**
 * Generate a complete, runnable Opentrons OT-2 or Flex Python Protocol API v2 script.
 */
export function exportOpentronsPython(
  tasks: LiquidTransferTask[],
  options: OpentronsExportOptions = {}
): string {
  assertValidTransferTasks(tasks);
  const robotType = options.robotType ?? "OT-2";
  if (!ALLOWED_OPENTRONS_ROBOT_TYPES.has(robotType)) {
    throw new Error(
      `Invalid Opentrons robotType "${String(robotType)}": expected "OT-2" or "Flex".`
    );
  }
  const apiLevel = options.apiLevel ?? (robotType === "Flex" ? "2.19" : "2.16");
  if (!ALLOWED_OPENTRONS_API_LEVELS.has(apiLevel)) {
    throw new Error(
      `Invalid Opentrons apiLevel "${String(apiLevel)}": expected one of ${Array.from(ALLOWED_OPENTRONS_API_LEVELS).join(", ")}.`
    );
  }
  const protocolName = options.protocolName ?? "pStash LIMS Cherry-Pick & Normalization";
  const author = options.author ?? "pStash LIMS";
  const mount = options.pipetteMount ?? "left";
  if (!ALLOWED_OPENTRONS_MOUNTS.has(mount)) {
    throw new Error(
      `Invalid Opentrons pipetteMount "${String(mount)}": expected "left" or "right".`
    );
  }
  const mixAfter = options.mixAfter ?? true;

  const maxVol = tasks.reduce((acc, t) => Math.max(acc, t.volumeUl), 0);
  const pipetteName =
    options.pipetteName ??
    (robotType === "Flex"
      ? maxVol <= 50
        ? "flex_1channel_50"
        : "flex_1channel_1000"
      : maxVol <= 20
        ? "p20_single_gen2"
        : "p300_single_gen2");

  const tiprackLoadName =
    options.tiprackLoadName ??
    (robotType === "Flex"
      ? maxVol <= 50
        ? "opentrons_flex_96_tiprack_50ul"
        : "opentrons_flex_96_tiprack_1000ul"
      : maxVol <= 20
        ? "opentrons_96_tiprack_20ul"
        : "opentrons_96_tiprack_300ul");

  const sourceLabware = options.sourceLabware ?? "biorad_96_wellplate_200ul_pcr";
  const destLabware = options.destinationLabware ?? "biorad_96_wellplate_200ul_pcr";
  const tiprackSlot = options.tiprackSlot ?? (robotType === "Flex" ? "C1" : "1");
  const sourceSlot = options.sourceSlot ?? (robotType === "Flex" ? "C2" : "2");
  const destSlot = options.destinationSlot ?? (robotType === "Flex" ? "C3" : "3");

  const numTipRacks = Math.max(1, Math.ceil(tasks.length / 96));
  const allDeckSlots = robotType === "Flex" ? FLEX_DECK_SLOTS : OT2_DECK_SLOTS;
  const reservedSlots = new Set([sourceSlot, destSlot]);
  const tiprackSlots: string[] = [tiprackSlot];
  for (const slot of allDeckSlots) {
    if (tiprackSlots.length >= numTipRacks) break;
    if (slot !== tiprackSlot && !reservedSlots.has(slot)) {
      tiprackSlots.push(slot);
    }
  }
  if (tiprackSlots.length < numTipRacks) {
    throw new Error(
      `Protocol requires ${numTipRacks} tip racks for ${tasks.length} transfers with new_tip="always", exceeding available ${robotType} deck slots (${tiprackSlots.length}).`
    );
  }

  const tiprackVarNames =
    numTipRacks === 1
      ? ["tiprack"]
      : tiprackSlots.map((_, idx) => `tiprack_${idx + 1}`);
  const tiprackLoadLines = tiprackSlots.map(
    (slot, idx) =>
      `    ${tiprackVarNames[idx]} = protocol.load_labware("${pyEscape(tiprackLoadName)}", "${pyEscape(slot)}")`
  );

  const transferLines = tasks.map((task, idx) => {
    const formattedVol = Number(task.volumeUl.toFixed(2));
    if (formattedVol <= 0) {
      throw new Error(
        `Invalid Opentrons transfer volume at task ${idx + 1} (${task.volumeUl} uL): rounds to 0 uL at 0.01 uL protocol resolution.`
      );
    }
    const label = [task.registryId, task.sampleName].filter(Boolean).join(" - ");
    const comment = label ? `    # ${idx + 1}. ${pyEscape(label)}` : `    # Transfer ${idx + 1}`;
    const rawMix = Number((task.volumeUl * 0.8).toFixed(2));
    const mixVol = Math.min(50, formattedVol, rawMix > 0 ? rawMix : formattedVol);
    const mixArg = mixAfter ? `, mix_after=(3, ${mixVol})` : "";
    return [
      comment,
      `    pipette.transfer(${formattedVol}, source_plate["${pyEscape(task.sourceWell)}"], dest_plate["${pyEscape(task.destinationWell)}"], new_tip="always"${mixArg})`,
    ].join("\n");
  });

  return [
    `"""`,
    `${pyEscape(protocolName)}`,
    `Generated by pStash LIMS Exporter`,
    `"""`,
    `from opentrons import protocol_api`,
    ``,
    `metadata = {`,
    `    "protocolName": "${pyEscape(protocolName)}",`,
    `    "author": "${pyEscape(author)}",`,
    `    "description": "Automated cherry-pick / aliquot protocol exported from pStash LIMS",`,
    `}`,
    ``,
    `requirements = {`,
    `    "robotType": "${pyEscape(robotType)}",`,
    `    "apiLevel": "${pyEscape(apiLevel)}",`,
    `}`,
    ``,
    ``,
    `def run(protocol: protocol_api.ProtocolContext) -> None:`,
    ...tiprackLoadLines,
    `    source_plate = protocol.load_labware("${pyEscape(sourceLabware)}", "${pyEscape(sourceSlot)}", label="Source Plate")`,
    `    dest_plate = protocol.load_labware("${pyEscape(destLabware)}", "${pyEscape(destSlot)}", label="Destination Plate")`,
    ``,
    `    pipette = protocol.load_instrument("${pyEscape(pipetteName)}", mount="${pyEscape(mount)}", tip_racks=[${tiprackVarNames.join(", ")}])`,
    ``,
    ...(transferLines.length > 0
      ? transferLines
      : [`    protocol.comment("No transfers queued.")`]),
    ``,
  ].join("\n");
}

/**
 * Export a Hamilton STAR / Tecan liquid-handler worklist CSV.
 */
export function exportHamiltonWorklistCsv(
  tasks: LiquidTransferTask[],
  options: HamiltonWorklistOptions = {}
): string {
  assertValidTransferTasks(tasks);
  const liquidClass = options.liquidClass ?? "HighVolumeFilter_Water_DispenseSurface";
  const defaultSrcRack = options.defaultSourceRack ?? "SrcPlate_01";
  const defaultDstRack = options.defaultDestinationRack ?? "DstPlate_01";

  const headers = [
    "SourceRack",
    "SourceBarcode",
    "SourcePosition",
    "DestinationRack",
    "DestinationBarcode",
    "DestinationPosition",
    "Volume_uL",
    "LiquidClass",
    "RegistryID",
    "SampleName",
  ];

  const rows = tasks.map((task, idx) => {
    const formattedVol = Number(task.volumeUl.toFixed(2));
    if (formattedVol <= 0) {
      throw new Error(
        `Invalid Hamilton transfer volume at task ${idx + 1} (${task.volumeUl} uL): rounds to 0 uL at 0.01 uL worklist resolution.`
      );
    }
    return [
      csvEscape(task.sourcePlateName ?? defaultSrcRack),
      csvEscape(task.sourceBarcode ?? ""),
      csvEscape(task.sourceWell),
      csvEscape(task.destinationPlateName ?? defaultDstRack),
      csvEscape(task.destinationBarcode ?? ""),
      csvEscape(task.destinationWell),
      csvEscape(formattedVol),
      csvEscape(liquidClass),
      csvEscape(task.registryId ?? ""),
      csvEscape(task.sampleName ?? ""),
    ].join(",");
  });

  return [headers.join(","), ...rows].join("\n");
}
