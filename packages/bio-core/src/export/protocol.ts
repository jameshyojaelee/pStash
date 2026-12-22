/**
 * Wet-lab bench protocol generator (Markdown and standalone HTML) for:
 * - PCR amplification (NEB Q5 / Phusion / Taq Master Mix & thermocycler tables)
 * - Site-directed mutagenesis (NEB Q5 SDM + KLD or QuikChange + DpnI)
 * - Restriction digest & T4 DNA ligation
 * - Gibson / NEBuilder HiFi DNA assembly
 * - Type IIS Golden Gate assembly (BsaI-HFv2, BsmBI-v2, BbsI-HF, Esp3I, SapI, PaqCI)
 */

import { getEnzyme } from "@pstash/bio-data";
import type { PolymeraseId } from "../types/thermo";
import { getPolymeraseProfile } from "../thermodynamics/nn-params";

export type BenchProtocolKind =
  | "pcr"
  | "mutagenesis"
  | "restriction_ligation"
  | "gibson"
  | "golden_gate";

export interface BenchProtocolInput {
  kind: BenchProtocolKind;
  title?: string;
  productName?: string;
  /** Polymerase preset for PCR / mutagenesis / amplicon prep (default: "q5"). */
  polymerase?: PolymeraseId;
  /** Recommended annealing temperature Ta in °C. */
  annealingTempC?: number;
  /** Amplicon or construct size in bp (used for extension time calculation). */
  ampliconLengthBp?: number;
  /** Reaction volume in µL (default: 25 for PCR, 50 for digest, 20 for ligation/Gibson/GG). */
  reactionVolumeUl?: number;
  /** Number of reactions to scale Master Mix table (default: 1). */
  reactionCount?: number;
  /** Extra overage fraction when scaling Master Mix for >1 reaction (default: 0.1). */
  overageFraction?: number;
  /** Restriction or Type IIS enzyme names. */
  enzymes?: string[];
  /** Fragment / part names and lengths for multi-part assembly. */
  parts?: Array<{ name: string; lengthBp: number }>;
  /** Primer names & sequences to include in bench table. */
  primers?: Array<{ name: string; sequence: string; tm?: number }>;
  /** Mutagenesis strategy ("q5_back_to_back" | "quikchange_overlapping"). */
  mutagenesisStrategy?: "q5_back_to_back" | "quikchange_overlapping";
  /** Whether vector is dephosphorylated (rSAP/CIP) during restriction cloning. */
  dephosphorylateVector?: boolean;
  /** Estimated Golden Gate Potapov fidelity (0-1). */
  goldenGateFidelity?: number;
  /** Additional bench notes or warnings. */
  notes?: string[];
}

export interface BenchProtocolOptions {
  /** Output format: "markdown" (default) or "html". */
  format?: "markdown" | "html";
}

interface MixRow {
  component: string;
  stock: string;
  perRxnUl: number | string;
  finalConc: string;
}

function fmtUl(val: number): string {
  if (Number.isInteger(val)) return `${val.toFixed(1)}`;
  return val < 1 ? val.toFixed(2) : val.toFixed(1);
}

function escapeMdTableCell(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
}

function splitMdTableRow(line: string): string[] {
  const inner = line.slice(1, line.endsWith("|") ? -1 : line.length);
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && inner[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

const MD_TABLE_SEP_RE = /^\|\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|$/;

function safePositiveNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function safeFiniteNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function computeExtensionSeconds(lengthBp: number, polymerase: PolymeraseId): number {
  const profile = getPolymeraseProfile(polymerase);
  const kb = Math.max(0.25, lengthBp / 1000);
  return Math.max(15, Math.ceil(kb * profile.extensionSecPerKb));
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} sec`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return secs === 0 ? `${mins} min` : `${mins} min ${secs} sec`;
}

function renderMixTableMd(rows: MixRow[], reactionCount: number, overage: number): string[] {
  const scaleFactor = reactionCount > 1 ? reactionCount * (1 + overage) : 1;
  const showMaster = reactionCount > 1;
  const header = showMaster
    ? `| Component | Stock | 1x Rxn (µL) | Master Mix (${reactionCount}x + ${Math.round(overage * 100)}%) (µL) | Final |`
    : `| Component | Stock | Volume (µL) | Final |`;
  const sep = showMaster
    ? `| --- | --- | ---: | ---: | --- |`
    : `| --- | --- | ---: | --- |`;

  const lines = [header, sep];
  for (const r of rows) {
    if (typeof r.perRxnUl === "number") {
      const oneX = fmtUl(r.perRxnUl);
      if (showMaster) {
        lines.push(
          `| ${r.component} | ${r.stock} | ${oneX} | ${fmtUl(r.perRxnUl * scaleFactor)} | ${r.finalConc} |`,
        );
      } else {
        lines.push(`| ${r.component} | ${r.stock} | ${oneX} | ${r.finalConc} |`);
      }
    } else {
      if (showMaster) {
        lines.push(`| ${r.component} | ${r.stock} | ${r.perRxnUl} | ${r.perRxnUl} | ${r.finalConc} |`);
      } else {
        lines.push(`| ${r.component} | ${r.stock} | ${r.perRxnUl} | ${r.finalConc} |`);
      }
    }
  }
  return lines;
}

function buildPcrMasterMixRows(polymerase: PolymeraseId, totalVol: number): MixRow[] {
  const scale = totalVol / 25;
  if (polymerase === "q5") {
    return [
      { component: "Q5 High-Fidelity 2X Master Mix", stock: "2X", perRxnUl: 12.5 * scale, finalConc: "1X" },
      { component: "Forward Primer", stock: "10 µM", perRxnUl: 1.25 * scale, finalConc: "0.5 µM" },
      { component: "Reverse Primer", stock: "10 µM", perRxnUl: 1.25 * scale, finalConc: "0.5 µM" },
      { component: "Template DNA", stock: "1–10 ng/µL", perRxnUl: 1.0 * scale, finalConc: "<1,000 ng" },
      { component: "Nuclease-Free Water", stock: "—", perRxnUl: 9.0 * scale, finalConc: `to ${totalVol} µL` },
    ];
  }
  if (polymerase === "phusion") {
    return [
      { component: "Phusion High-Fidelity 2X Master Mix", stock: "2X", perRxnUl: 12.5 * scale, finalConc: "1X" },
      { component: "Forward Primer", stock: "10 µM", perRxnUl: 1.25 * scale, finalConc: "0.5 µM" },
      { component: "Reverse Primer", stock: "10 µM", perRxnUl: 1.25 * scale, finalConc: "0.5 µM" },
      { component: "Template DNA", stock: "1–10 ng/µL", perRxnUl: 1.0 * scale, finalConc: "1–10 ng" },
      { component: "Nuclease-Free Water", stock: "—", perRxnUl: 9.0 * scale, finalConc: `to ${totalVol} µL` },
    ];
  }
  return [
    { component: "Taq 2X Master Mix", stock: "2X", perRxnUl: 12.5 * scale, finalConc: "1X" },
    { component: "Forward Primer", stock: "10 µM", perRxnUl: 0.5 * scale, finalConc: "0.2 µM" },
    { component: "Reverse Primer", stock: "10 µM", perRxnUl: 0.5 * scale, finalConc: "0.2 µM" },
    { component: "Template DNA", stock: "1–10 ng/µL", perRxnUl: 1.0 * scale, finalConc: "<1,000 ng" },
    { component: "Nuclease-Free Water", stock: "—", perRxnUl: 10.5 * scale, finalConc: `to ${totalVol} µL` },
  ];
}

function buildThermocyclerTableMd(
  polymerase: PolymeraseId,
  annealingTempC: number,
  extensionSec: number,
  cycles: number,
): string[] {
  const initTemp = polymerase === "taq" ? 95 : 98;
  const extTemp = polymerase === "taq" ? 68 : 72;
  const denatTime = polymerase === "taq" ? "30 sec" : "10 sec";
  const annealTime = polymerase === "taq" ? "30 sec" : "20 sec";
  const finalExt = polymerase === "taq" ? "5 min" : "2 min";

  return [
    `| Step | Temp (°C) | Time | Cycles |`,
    `| --- | ---: | ---: | ---: |`,
    `| Initial Denaturation | ${initTemp}°C | 30 sec | 1 |`,
    `| Denaturation | ${initTemp}°C | ${denatTime} | ${cycles} |`,
    `| Annealing | ${annealingTempC.toFixed(1)}°C | ${annealTime} | ${cycles} |`,
    `| Extension | ${extTemp}°C | ${formatDuration(extensionSec)} | ${cycles} |`,
    `| Final Extension | ${extTemp}°C | ${finalExt} | 1 |`,
    `| Hold | 4°C | ∞ | — |`,
  ];
}

function markdownToSimpleHtml(md: string, title: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let inTable = false;
  let inList = false;

  const closeBlocks = () => {
    if (inTable) {
      out.push("</tbody></table>");
      inTable = false;
    }
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      closeBlocks();
      continue;
    }
    if (line.startsWith("# ")) {
      closeBlocks();
      out.push(`<h1>${escapeHtml(line.slice(2))}</h1>`);
    } else if (line.startsWith("## ")) {
      closeBlocks();
      out.push(`<h2>${escapeHtml(line.slice(3))}</h2>`);
    } else if (line.startsWith("### ")) {
      closeBlocks();
      out.push(`<h3>${escapeHtml(line.slice(4))}</h3>`);
    } else if (line.startsWith("|")) {
      if (MD_TABLE_SEP_RE.test(line)) continue;
      const cells = splitMdTableRow(line).map((c) => escapeHtml(c));
      if (!inTable) {
        inTable = true;
        out.push("<table><thead><tr>" + cells.map((c) => `<th>${c}</th>`).join("") + "</tr></thead><tbody>");
      } else {
        out.push("<tr>" + cells.map((c) => `<td>${c}</td>`).join("") + "</tr>");
      }
    } else if (line.startsWith("- ") || /^\d+\.\s/.test(line)) {
      if (!inList) {
        inList = true;
        out.push("<ul>");
      }
      const itemText = line.replace(/^(-|\d+\.)\s+/, "");
      out.push(`<li>${escapeHtml(itemText)}</li>`);
    } else {
      closeBlocks();
      out.push(`<p>${escapeHtml(line)}</p>`);
    }
  }
  closeBlocks();

  return [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8" />',
    `<title>${escapeHtml(title)}</title>`,
    "<style>body{font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;max-width:860px;margin:24px auto;padding:0 16px;color:#111827;line-height:1.5}table{border-collapse:collapse;width:100%;margin:12px 0}th,td{border:1px solid #d1d5db;padding:6px 10px;text-align:left;font-size:14px}th{background:#f3f4f6}code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:#f3f4f6;padding:1px 4px;border-radius:3px}</style>",
    "</head>",
    "<body>",
    ...out,
    "</body>",
    "</html>",
  ].join("\n");
}

/**
 * Generate a wet-lab bench protocol in Markdown (default) or HTML with exact
 * Master Mix µL volumes, thermocycler tables, and incubation parameters.
 */
export function generateBenchProtocol(
  input: BenchProtocolInput,
  options: BenchProtocolOptions = {},
): string {
  const format = options.format ?? "markdown";
  const polymerase: PolymeraseId = input.polymerase ?? "q5";
  const profile = getPolymeraseProfile(polymerase);
  const rxnCount = Math.max(1, Math.floor(safePositiveNumber(input.reactionCount, 1)));
  const overage = Math.max(0, safeFiniteNumber(input.overageFraction, 0.1));
  const productLabel = input.productName ?? "Construct";
  const lines: string[] = [];

  if (input.kind === "pcr" || input.kind === "mutagenesis") {
    const isSdm = input.kind === "mutagenesis";
    const vol = safePositiveNumber(input.reactionVolumeUl, 25);
    const ta = safeFiniteNumber(input.annealingTempC, polymerase === "taq" ? 58 : 65);
    const lenBp = safePositiveNumber(input.ampliconLengthBp, isSdm ? 5000 : 1000);
    const extSec = computeExtensionSeconds(lenBp, polymerase);
    const cycles = isSdm
      ? input.mutagenesisStrategy === "quikchange_overlapping"
        ? 18
        : 25
      : 30;

    const title =
      input.title ??
      (isSdm
        ? `Site-Directed Mutagenesis Protocol (${profile.name}): ${productLabel}`
        : `PCR Amplification Protocol (${profile.name}): ${productLabel}`);

    lines.push(`# ${title}`, "");
    lines.push(`## 1. Reaction Setup (${vol} µL per reaction)`, "");
    lines.push(...renderMixTableMd(buildPcrMasterMixRows(polymerase, vol), rxnCount, overage), "");

    if (input.primers && input.primers.length > 0) {
      lines.push(`### Primers`, "");
      lines.push(`| Primer | Length | Tm (°C) | Sequence (5' → 3') |`);
      lines.push(`| --- | ---: | ---: | --- |`);
      for (const p of input.primers) {
        const tmCell =
          p.tm !== undefined && Number.isFinite(p.tm) ? p.tm.toFixed(1) : "—";
        lines.push(
          `| ${escapeMdTableCell(p.name)} | ${p.sequence.length} nt | ${tmCell} | \`${escapeMdTableCell(p.sequence)}\` |`,
        );
      }
      lines.push("");
    }

    lines.push(`## 2. Thermocycler Conditions (${profile.name})`, "");
    lines.push(...buildThermocyclerTableMd(polymerase, ta, extSec, cycles), "");

    if (isSdm) {
      if (input.mutagenesisStrategy === "quikchange_overlapping") {
        lines.push(`## 3. Parental Template Digestion (DpnI)`, "");
        lines.push(`- Add 1.0 µL DpnI (20 U) directly to the ${vol} µL PCR reaction.`);
        lines.push(`- Incubate at 37°C for 1 hour to digest methylated parental plasmid.`);
        lines.push(`- Transform 2–5 µL into chemically competent E. coli (e.g. DH5α / NEB 5-alpha).`, "");
      } else {
        lines.push(`## 3. KLD Treatment (Kinase, Ligase & DpnI — NEB Q5 SDM)`, "");
        lines.push(
          ...renderMixTableMd(
            [
              { component: "PCR Product", stock: "unpurified", perRxnUl: 1.0, finalConc: "—" },
              { component: "2X KLD Reaction Buffer", stock: "2X", perRxnUl: 5.0, finalConc: "1X" },
              { component: "10X KLD Enzyme Mix", stock: "10X", perRxnUl: 1.0, finalConc: "1X" },
              { component: "Nuclease-Free Water", stock: "—", perRxnUl: 3.0, finalConc: "to 10 µL" },
            ],
            rxnCount,
            overage,
          ),
          "",
        );
        lines.push(`- Mix well and incubate at room temperature (20–25°C) for 5 minutes.`);
        lines.push(`- Transform 5 µL into 50 µL NEB 5-alpha competent E. coli.`, "");
      }
    }
  } else if (input.kind === "restriction_ligation") {
    const digestVol = safePositiveNumber(input.reactionVolumeUl, 50);
    const enzList = input.enzymes && input.enzymes.length > 0 ? input.enzymes : ["EcoRI", "HindIII"];
    const firstEnz = getEnzyme(enzList[0]);
    const bufferName = firstEnz?.buffer ?? "rCutSmart";
    const incubTemp = firstEnz?.incubationTempC ?? 37;
    const heatInact = firstEnz?.heatInactivationTempC ?? 80;
    const title = input.title ?? `Restriction Digest & Ligation Protocol: ${productLabel}`;

    lines.push(`# ${title}`, "");
    lines.push(`## 1. Restriction Digest (${digestVol} µL)`, "");
    const digestRows: MixRow[] = [
      { component: "DNA (Vector or Insert)", stock: "1 µg total", perRxnUl: "X µL", finalConc: "1 µg" },
      { component: `10X ${bufferName} Buffer`, stock: "10X", perRxnUl: digestVol * 0.1, finalConc: "1X" },
    ];
    for (const enz of enzList) {
      digestRows.push({
        component: `${enz} (10–20 U/µL)`,
        stock: "20 U/µL",
        perRxnUl: 1.0,
        finalConc: "10–20 U",
      });
    }
    if (input.dephosphorylateVector) {
      digestRows.push({
        component: "rSAP (Shrimp Alkaline Phosphatase, vector only)",
        stock: "1 U/µL",
        perRxnUl: 1.0,
        finalConc: "1 U",
      });
    }
    digestRows.push({
      component: "Nuclease-Free Water",
      stock: "—",
      perRxnUl: `to ${digestVol} µL`,
      finalConc: `to ${digestVol} µL`,
    });
    lines.push(...renderMixTableMd(digestRows, rxnCount, overage), "");
    lines.push(`- Incubate at ${incubTemp}°C for 15–60 minutes.`);
    lines.push(`- Heat inactivate at ${heatInact}°C for 20 minutes (or column/gel purify desired bands).`, "");

    lines.push(`## 2. T4 DNA Ligation (20 µL, 3:1 Insert:Vector Molar Ratio)`, "");
    lines.push(
      ...renderMixTableMd(
        [
          { component: "10X T4 DNA Ligase Buffer", stock: "10X", perRxnUl: 2.0, finalConc: "1X" },
          { component: "Digested Vector DNA", stock: "50 ng (0.02 pmol)", perRxnUl: "X µL", finalConc: "0.02 pmol" },
          { component: "Digested Insert DNA", stock: "0.06 pmol (3:1)", perRxnUl: "Y µL", finalConc: "0.06 pmol" },
          { component: "T4 DNA Ligase", stock: "400 U/µL", perRxnUl: 1.0, finalConc: "400 U" },
          { component: "Nuclease-Free Water", stock: "—", perRxnUl: "to 20 µL", finalConc: "to 20 µL" },
        ],
        rxnCount,
        overage,
      ),
      "",
    );
    lines.push(`- Incubate at room temperature (22°C) for 10–30 minutes (or 16°C overnight for blunt/multi-part ligations).`);
    lines.push(`- Heat inactivate at 65°C for 10 minutes, chill on ice, and transform 2–5 µL into competent cells.`, "");
  } else if (input.kind === "gibson") {
    const vol = safePositiveNumber(input.reactionVolumeUl, 20);
    const partCount = input.parts?.length ?? 2;
    const incubMin = partCount >= 4 ? 60 : 15;
    const title = input.title ?? `Gibson / NEBuilder HiFi DNA Assembly Protocol: ${productLabel}`;

    lines.push(`# ${title}`, "");
    lines.push(`## 1. NEBuilder HiFi / Gibson Assembly Mix (${vol} µL)`, "");
    const pmolNote = partCount >= 4 ? "0.2–0.5 pmol total (1:1 molar ratio)" : "0.03–0.2 pmol total (2:1 insert:vector)";
    lines.push(
      ...renderMixTableMd(
        [
          { component: "NEBuilder HiFi DNA Assembly 2X Master Mix", stock: "2X", perRxnUl: vol / 2, finalConc: "1X" },
          { component: `Purified DNA Fragments (${partCount} parts)`, stock: "equimolar", perRxnUl: "X µL", finalConc: pmolNote },
          { component: "Nuclease-Free Water", stock: "—", perRxnUl: `to ${vol} µL`, finalConc: `to ${vol} µL` },
        ],
        rxnCount,
        overage,
      ),
      "",
    );

    if (input.parts && input.parts.length > 0) {
      lines.push(`### Assembly Parts`, "");
      lines.push(`| # | Part | Length (bp) | Suggested Mass (0.05 pmol) |`);
      lines.push(`| ---: | --- | ---: | ---: |`);
      input.parts.forEach((p, idx) => {
        const len = safePositiveNumber(p.lengthBp, 0);
        const ng = ((0.05 * len * 650) / 1000).toFixed(1);
        lines.push(`| ${idx + 1} | ${escapeMdTableCell(p.name)} | ${len} | ${ng} ng |`);
      });
      lines.push("");
    }

    lines.push(`## 2. Incubation`, "");
    lines.push(`- Incubate in a thermocycler at **50°C for ${incubMin} minutes** (${partCount} fragments).`);
    lines.push(`- Store on ice or at -20°C until transformation.`);
    lines.push(`- Transform 2 µL into 50 µL NEB 5-alpha competent E. coli.`, "");
  } else {
    // golden_gate
    const vol = safePositiveNumber(input.reactionVolumeUl, 20);
    const enz = input.enzymes?.[0] ?? "BsaI";
    const partCount = input.parts?.length ?? 2;
    const cutTemp = enz.toLowerCase().includes("bsmbi") ? 42 : 37;
    const title = input.title ?? `Golden Gate Assembly Protocol (${enz}): ${productLabel}`;

    lines.push(`# ${title}`, "");
    if (input.goldenGateFidelity !== undefined) {
      lines.push(
        `> Predicted Potapov assembly fidelity: **${(input.goldenGateFidelity * 100).toFixed(1)}%** (${partCount} parts, ${enz})`,
        "",
      );
    }

    lines.push(`## 1. One-Pot Golden Gate Reaction (${vol} µL)`, "");
    lines.push(
      ...renderMixTableMd(
        [
          { component: "T4 DNA Ligase Buffer", stock: "10X", perRxnUl: 2.0, finalConc: "1X" },
          { component: `NEB Golden Gate Enzyme Mix (${enz} + T4 Ligase)`, stock: "10X", perRxnUl: partCount >= 5 ? 2.0 : 1.0, finalConc: "1X" },
          { component: "Destination Backbone", stock: "75 ng (0.05 pmol)", perRxnUl: "X µL", finalConc: "0.05 pmol" },
          { component: `Insert Parts (${Math.max(1, partCount - 1)} parts)`, stock: "0.05–0.1 pmol each", perRxnUl: "Y µL", finalConc: "2:1 molar" },
          { component: "Nuclease-Free Water", stock: "—", perRxnUl: `to ${vol} µL`, finalConc: `to ${vol} µL` },
        ],
        rxnCount,
        overage,
      ),
      "",
    );

    const cycles = partCount >= 5 ? 60 : 30;
    const stepTime = partCount >= 5 ? "5 min" : "1 min";
    lines.push(`## 2. Golden Gate Thermocycling (${enz})`, "");
    lines.push(`| Step | Temp (°C) | Time | Cycles |`);
    lines.push(`| --- | ---: | ---: | ---: |`);
    lines.push(`| Digestion (${enz}) | ${cutTemp}°C | ${stepTime} | ${cycles} |`);
    lines.push(`| Ligation (T4 Ligase) | 16°C | ${stepTime} | ${cycles} |`);
    lines.push(`| Final Digestion / Inactivation | 60°C | 5 min | 1 |`);
    lines.push(`| Hold | 4°C | ∞ | — |`);
    lines.push("");
    lines.push(`- Transform 2 µL of reaction into 50 µL chemically competent E. coli.`, "");
  }

  if (input.notes && input.notes.length > 0) {
    lines.push(`## Notes & Warnings`, "");
    for (const note of input.notes) {
      lines.push(`- ${note}`);
    }
    lines.push("");
  }

  const md = lines.join("\n").trim() + "\n";
  if (format === "html") {
    return markdownToSimpleHtml(md, input.title ?? `pStash Protocol - ${productLabel}`);
  }
  return md;
}
