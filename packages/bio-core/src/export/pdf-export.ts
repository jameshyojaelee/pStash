/**
 * True Vector PDF 1.4 Construct Report Generator (zero external dependencies).
 *
 * Emits a crisp multi-page vector PDF packet ready for journal supplements,
 * lab notebooks, and 21 CFR Part 11 archival:
 * - Page 1: Vector circular/linear plasmid map with colored feature arcs, coordinate
 *   ticks, backbone ring, and center title / bp readout.
 * - Page 2: Structured Feature Table, Primer Table, and Construct Metadata summary.
 */

import type { Construct } from "../types/construct";
import { gcContent } from "../sequence/iupac";

export interface PdfExportOptions {
  title?: string;
  includeFeatureTable?: boolean;
  includePrimerTable?: boolean;
  pageSize?: "letter" | "a4";
}

const PDF_UNICODE_TRANSLITERATIONS: ReadonlyArray<[RegExp, string]> = [
  [/α/g, "alpha"],
  [/β/g, "beta"],
  [/γ/g, "gamma"],
  [/δ/g, "delta"],
  [/ε/g, "epsilon"],
  [/λ/g, "lambda"],
  [/σ/g, "sigma"],
  [/τ/g, "tau"],
  [/φ|ϕ/g, "phi"],
  [/ψ/g, "psi"],
  [/ω/g, "omega"],
  [/Α/g, "Alpha"],
  [/Β/g, "Beta"],
  [/Γ/g, "Gamma"],
  [/Δ/g, "Delta"],
  [/Λ/g, "Lambda"],
  [/Ω/g, "Ohm"],
  [/[µμ]/g, "u"],
  [/°/g, " deg"],
  [/±/g, "+/-"],
  [/≤/g, "<="],
  [/≥/g, ">="],
  [/×/g, "x"],
  [/→/g, "->"],
  [/←/g, "<-"],
  [/[–—]/g, "-"],
  [/·/g, "."],
  [/∞/g, "inf"],
  [/[‘’]/g, "'"],
  [/[“”]/g, '"'],
];

function escapePdfText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PDF_UNICODE_TRANSLITERATIONS) {
    out = out.replace(pattern, replacement);
  }
  return out
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function hexToPdfRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return [0.39, 0.4, 0.95];
  const n = parseInt(m[1], 16);
  return [
    Number((((n >> 16) & 255) / 255).toFixed(3)),
    Number((((n >> 8) & 255) / 255).toFixed(3)),
    Number(((n & 255) / 255).toFixed(3)),
  ];
}

function drawVectorArc(
  cx: number,
  cy: number,
  radius: number,
  startAngleRad: number,
  endAngleRad: number,
  steps = 28,
): string {
  const cmds: string[] = [];
  const totalSteps = Math.max(4, steps);
  for (let i = 0; i <= totalSteps; i++) {
    const a = startAngleRad + ((endAngleRad - startAngleRad) * i) / totalSteps;
    const x = cx + Math.cos(a) * radius;
    const y = cy + Math.sin(a) * radius;
    cmds.push(`${x.toFixed(2)} ${y.toFixed(2)} ${i === 0 ? "m" : "l"}`);
  }
  cmds.push("S");
  return cmds.join("\n");
}

function buildPage1Stream(construct: Construct, w: number, h: number, title: string): string {
  const ops: string[] = [];
  const seqLen = Math.max(1, construct.sequence.length);
  const gc = gcContent(construct.sequence);

  // Header
  ops.push("0.06 0.09 0.16 rg");
  ops.push(`BT /F2 16 Tf 48 ${(h - 54).toFixed(1)} Td (${escapePdfText(title)}) Tj ET`);
  ops.push("0.32 0.38 0.45 rg");
  ops.push(
    `BT /F1 9.5 Tf 48 ${(h - 70).toFixed(1)} Td (${escapePdfText(
      `${construct.topology.toUpperCase()} ${construct.moleculeType}  |  ${seqLen.toLocaleString()} bp  |  GC ${gc.toFixed(1)}%  |  ${construct.features.length} features  |  ${construct.primers.length} primers`,
    )}) Tj ET`,
  );
  // Divider hairline
  ops.push("0.85 0.88 0.92 RG 0.7 w");
  ops.push(`48 ${(h - 80).toFixed(1)} m ${(w - 48).toFixed(1)} ${(h - 80).toFixed(1)} l S`);

  const cx = w / 2;
  const cy = h * 0.54;

  if (construct.topology === "circular") {
    const r = Math.min(w, h) * 0.25;
    // Backbone circle (72-segment vector loop)
    ops.push("0.20 0.25 0.33 RG 1.4 w");
    ops.push(drawVectorArc(cx, cy, r, 0, Math.PI * 2, 72));

    // Coordinate ticks (every 12th)
    ops.push("0.58 0.64 0.72 RG 0.7 w");
    for (let i = 0; i < 12; i++) {
      const ang = Math.PI / 2 - (i / 12) * Math.PI * 2;
      const x1 = cx + Math.cos(ang) * (r - 5);
      const y1 = cy + Math.sin(ang) * (r - 5);
      const x2 = cx + Math.cos(ang) * (r + 5);
      const y2 = cy + Math.sin(ang) * (r + 5);
      ops.push(`${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
    }

    // Colored vector feature arcs
    const laneStep = 13;
    construct.features.slice(0, 48).forEach((feat, idx) => {
      const seg = feat.segments[0];
      if (!seg) return;
      const [cr, cg, cb] = hexToPdfRgb(feat.color);
      const lane = idx % 3;
      const featR = r + (lane === 0 ? 10 : lane === 1 ? -11 : 22);
      const a0 = Math.PI / 2 - (seg.start / seqLen) * Math.PI * 2;
      const spanBp =
        seg.end >= seg.start ? seg.end - seg.start : seqLen - seg.start + seg.end;
      const a1 = a0 - Math.max(0.06, (spanBp / seqLen) * Math.PI * 2);
      ops.push(`${cr} ${cg} ${cb} RG 6.5 w 1 J`);
      ops.push(drawVectorArc(cx, cy, featR, a0, a1, Math.max(8, Math.ceil((spanBp / seqLen) * 60))));

      // Label callout for top 14 features
      if (idx < 14) {
        const mid = (a0 + a1) / 2;
        const lx = cx + Math.cos(mid) * (r + 44 + (idx % 2) * 14);
        const ly = cy + Math.sin(mid) * (r + 44 + (idx % 2) * 14);
        const sx = cx + Math.cos(mid) * (featR + 4);
        const sy = cy + Math.sin(mid) * (featR + 4);
        ops.push("0.65 0.70 0.76 RG 0.5 w");
        ops.push(`${sx.toFixed(2)} ${sy.toFixed(2)} m ${lx.toFixed(2)} ${ly.toFixed(2)} l S`);
        ops.push("0.09 0.13 0.20 rg");
        const textX = Math.cos(mid) >= 0 ? lx + 3 : lx - Math.min(95, feat.name.length * 4.6) - 3;
        ops.push(
          `BT /F1 8 Tf ${textX.toFixed(1)} ${(ly - 2.5).toFixed(1)} Td (${escapePdfText(
            feat.name.slice(0, 22),
          )}) Tj ET`,
        );
      }
    });

    // Center construct label
    ops.push("0.06 0.09 0.16 rg");
    ops.push(
      `BT /F2 12 Tf ${(cx - Math.min(80, construct.name.length * 3.4)).toFixed(1)} ${(cy + 6).toFixed(1)} Td (${escapePdfText(
        construct.name.slice(0, 26),
      )}) Tj ET`,
    );
    ops.push("0.32 0.38 0.45 rg");
    const bpLabel = `${seqLen.toLocaleString()} bp`;
    ops.push(
      `BT /F3 9.5 Tf ${(cx - bpLabel.length * 2.8).toFixed(1)} ${(cy - 10).toFixed(1)} Td (${escapePdfText(
        bpLabel,
      )}) Tj ET`,
    );
  } else {
    // Linear backbone bar
    const x0 = 60;
    const x1 = w - 60;
    const barW = x1 - x0;
    ops.push("0.20 0.25 0.33 RG 2 w");
    ops.push(`${x0} ${cy.toFixed(1)} m ${x1} ${cy.toFixed(1)} l S`);

    construct.features.slice(0, 32).forEach((feat, idx) => {
      const seg = feat.segments[0];
      if (!seg) return;
      const [cr, cg, cb] = hexToPdfRgb(feat.color);
      const fx = x0 + (seg.start / seqLen) * barW;
      const fw = Math.max(4, ((Math.max(seg.end, seg.start + 1) - seg.start) / seqLen) * barW);
      const fy = cy + 16 + (idx % 4) * 18;
      ops.push(`${cr} ${cg} ${cb} rg`);
      ops.push(`${fx.toFixed(1)} ${fy.toFixed(1)} ${fw.toFixed(1)} 10 re f`);
      ops.push("0.09 0.13 0.20 rg");
      ops.push(
        `BT /F1 7.5 Tf ${fx.toFixed(1)} ${(fy + 12).toFixed(1)} Td (${escapePdfText(
          feat.name.slice(0, 18),
        )}) Tj ET`,
      );
    });
  }

  const maxPage1Feats = construct.topology === "circular" ? 48 : 32;
  if (construct.features.length > maxPage1Feats) {
    const omitted = construct.features.length - maxPage1Feats;
    ops.push("0.45 0.50 0.58 rg");
    ops.push(
      `BT /F1 8 Tf 48 52 Td (${escapePdfText(
        `Map displays first ${maxPage1Feats} of ${construct.features.length} features (... and ${omitted} more omitted).`,
      )}) Tj ET`,
    );
  }

  // Footer
  ops.push("0.45 0.50 0.58 rg");
  ops.push(
    `BT /F1 8 Tf 48 34 Td (${escapePdfText(
      `Generated by pStash Vector PDF Engine  |  ${new Date().toISOString().slice(0, 10)}  |  Page 1`,
    )}) Tj ET`,
  );
  return ops.join("\n");
}

function buildPage2Stream(
  construct: Construct,
  w: number,
  h: number,
  includeFeatures: boolean,
  includePrimers: boolean,
): string {
  const ops: string[] = [];
  let y = h - 54;

  ops.push("0.06 0.09 0.16 rg");
  ops.push(
    `BT /F2 13 Tf 48 ${y.toFixed(1)} Td (${escapePdfText(
      `${construct.name} — Annotations & Oligos`,
    )}) Tj ET`,
  );
  y -= 24;

  if (includeFeatures) {
    ops.push("0.06 0.09 0.16 rg");
    ops.push(`BT /F2 10 Tf 48 ${y.toFixed(1)} Td (Features (${construct.features.length})) Tj ET`);
    y -= 14;
    ops.push("0.32 0.38 0.45 rg");
    ops.push(
      `BT /F3 8.5 Tf 48 ${y.toFixed(1)} Td (Name                        Type              Range              Strand  Length) Tj ET`,
    );
    y -= 4;
    ops.push("0.85 0.88 0.92 RG 0.6 w");
    ops.push(`48 ${y.toFixed(1)} m ${(w - 48).toFixed(1)} ${y.toFixed(1)} l S`);
    y -= 12;

    let renderedFeats = 0;
    for (const f of construct.features.slice(0, 34)) {
      if (y < 90) break;
      renderedFeats++;
      const s = f.segments[0]?.start ?? 0;
      const e = f.segments[f.segments.length - 1]?.end ?? s;
      const len = Math.max(0, e >= s ? e - s : construct.sequence.length - s + e);
      const row =
        f.name.slice(0, 26).padEnd(28) +
        f.type.slice(0, 16).padEnd(18) +
        `${s + 1}..${e}`.padEnd(19) +
        (f.strand === -1 ? "-1" : "+1").padEnd(8) +
        `${len} bp`;
      ops.push("0.12 0.16 0.24 rg");
      ops.push(`BT /F3 8 Tf 48 ${y.toFixed(1)} Td (${escapePdfText(row)}) Tj ET`);
      y -= 11;
    }
    if (construct.features.length > renderedFeats) {
      const omitted = construct.features.length - renderedFeats;
      ops.push("0.45 0.50 0.58 rg");
      ops.push(
        `BT /F1 8 Tf 48 ${y.toFixed(1)} Td (${escapePdfText(
          `... and ${omitted} more features omitted (showing ${renderedFeats} of ${construct.features.length})`,
        )}) Tj ET`,
      );
      y -= 12;
    }
    y -= 14;
  }

  if (includePrimers && construct.primers.length > 0 && y > 110) {
    ops.push("0.06 0.09 0.16 rg");
    ops.push(`BT /F2 10 Tf 48 ${y.toFixed(1)} Td (Primers (${construct.primers.length})) Tj ET`);
    y -= 14;
    ops.push("0.32 0.38 0.45 rg");
    ops.push(
      `BT /F3 8.5 Tf 48 ${y.toFixed(1)} Td (Name                  Len   Tm       Sequence (5' -> 3')) Tj ET`,
    );
    y -= 4;
    ops.push("0.85 0.88 0.92 RG 0.6 w");
    ops.push(`48 ${y.toFixed(1)} m ${(w - 48).toFixed(1)} ${y.toFixed(1)} l S`);
    y -= 12;

    let renderedPrimers = 0;
    for (const p of construct.primers.slice(0, 20)) {
      if (y < 60) break;
      renderedPrimers++;
      const row =
        p.name.slice(0, 20).padEnd(22) +
        `${p.sequence.length}nt`.padEnd(6) +
        `${p.tm ? `${p.tm.toFixed(1)}C` : "-"}`.padEnd(9) +
        p.sequence.slice(0, 48);
      ops.push("0.12 0.16 0.24 rg");
      ops.push(`BT /F3 8 Tf 48 ${y.toFixed(1)} Td (${escapePdfText(row)}) Tj ET`);
      y -= 11;
    }
    if (construct.primers.length > renderedPrimers) {
      const omitted = construct.primers.length - renderedPrimers;
      ops.push("0.45 0.50 0.58 rg");
      ops.push(
        `BT /F1 8 Tf 48 ${Math.max(48, y).toFixed(1)} Td (${escapePdfText(
          `... and ${omitted} more primers omitted (showing ${renderedPrimers} of ${construct.primers.length})`,
        )}) Tj ET`,
      );
    }
  } else if (includePrimers && construct.primers.length > 0) {
    ops.push("0.45 0.50 0.58 rg");
    ops.push(
      `BT /F1 8 Tf 48 48 Td (${escapePdfText(
        `... and ${construct.primers.length} primers omitted due to single-page table limit`,
      )}) Tj ET`,
    );
  }

  ops.push("0.45 0.50 0.58 rg");
  ops.push(
    `BT /F1 8 Tf 48 34 Td (${escapePdfText(
      `pStash Construct Specification  |  Page 2`,
    )}) Tj ET`,
  );
  return ops.join("\n");
}

/**
 * Generate a spec-compliant multi-page vector PDF 1.4 binary (`Uint8Array`) for `construct`.
 */
export function exportConstructPdf(
  construct: Construct,
  options: PdfExportOptions = {},
): Uint8Array {
  const pageW = options.pageSize === "a4" ? 595.28 : 612;
  const pageH = options.pageSize === "a4" ? 841.89 : 792;
  const title = options.title ?? construct.name;
  const includeFeatures = options.includeFeatureTable ?? true;
  const includePrimers = options.includePrimerTable ?? true;

  const page1Stream = buildPage1Stream(construct, pageW, pageH, title);
  const page2Stream = buildPage2Stream(construct, pageW, pageH, includeFeatures, includePrimers);

  const objects: string[] = [
    // 1: Catalog
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    // 2: Pages
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
    // 3: Page 1
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> /Contents 8 0 R >>\nendobj\n`,
    // 4: Page 2
    `4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R >> >> /Contents 9 0 R >>\nendobj\n`,
    // 5..7: Standard PDF Base-14 Fonts (Helvetica, Helvetica-Bold, Courier)
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
    "7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n",
    // 8: Page 1 stream
    `8 0 obj\n<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
    // 9: Page 2 stream
    `9 0 obj\n<< /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
  ];

  let body = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj;
  }

  const xrefOffset = body.length;
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  const bytes = new Uint8Array(body.length);
  for (let i = 0; i < body.length; i++) {
    bytes[i] = body.charCodeAt(i) & 0xff;
  }
  return bytes;
}
