import { describe, expect, it } from "vitest";
import {
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
} from "../fixtures/starter-plasmids";
import { simulateAgaroseGel } from "../enzymes/gel";
import type { PrimerOrderEntry } from "../types/cloning";
import {
  OKABE_ITO_PALETTE,
  assignWellCoordinates,
  exportCircularMapSvg,
  exportConstructPdf,
  exportGelSvg,
  exportLinearMapSvg,
  exportPrimerOrder,
  generateBenchProtocol,
  indexToWellCoordinate,
} from "./index";

describe("Publication SVG Exporters (svg-map.ts)", () => {
  it("generates valid circular plasmid map SVG in light and dark themes with features, enzyme labels, and scale bar", () => {
    const lightSvg = exportCircularMapSvg(PUC19_CONSTRUCT, {
      theme: "light",
      enzymes: ["EcoRI", "HindIII", "BamHI", "PstI"],
    });

    expect(lightSvg.startsWith("<svg ")).toBe(true);
    expect(lightSvg.endsWith("</svg>")).toBe(true);
    expect(lightSvg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(lightSvg).toContain('data-theme="light"');
    expect(lightSvg).toContain("pUC19");
    expect(lightSvg).toContain("2,686 bp");
    expect(lightSvg).toContain("AmpR");
    expect(lightSvg).toContain("ori");
    expect(lightSvg).toContain("EcoRI");
    expect(lightSvg).toContain("HindIII");
    expect(lightSvg).toContain('class="scale-bar"');

    const darkSvg = exportCircularMapSvg(PUC19_CONSTRUCT, {
      theme: "dark",
      enzymes: ["EcoRI", "HindIII"],
    });
    expect(darkSvg).toContain('data-theme="dark"');
    expect(darkSvg).toContain("#0B1120");
    expect(darkSvg).toContain("pUC19");
  });

  it("generates valid linear construct map SVG with directional arrows, enzyme ticks, and themes", () => {
    const svg = exportLinearMapSvg(PET28A_EGFP_CONSTRUCT, {
      theme: "dark",
      enzymes: ["NdeI", "BamHI", "EcoRI", "XhoI"],
    });

    expect(svg.startsWith("<svg ")).toBe(true);
    expect(svg.endsWith("</svg>")).toBe(true);
    expect(svg).toContain('data-theme="dark"');
    expect(svg).toContain("pET28a-eGFP");
    expect(svg).toContain("6,052 bp");
    expect(svg).toContain("<polygon");
    expect(svg).toContain("eGFP");
    expect(svg).toContain("KanR");
    expect(svg).toContain("BamHI");
  });

  it("generates valid virtual agarose gel SVG in dark UV glow and light print themes", () => {
    const gel = simulateAgaroseGel(
      [
        { label: "pUC19 Uncut", kind: "undigested", construct: PUC19_CONSTRUCT },
        {
          label: "pUC19 PvuII",
          kind: "digest",
          construct: PUC19_CONSTRUCT,
          enzymes: ["PvuII"],
        },
        {
          label: "eGFP PCR",
          kind: "pcr",
          bandSizesBp: [720],
        },
      ],
      { agarosePercent: 1.0, voltageV: 100, runTimeMin: 45 },
    );

    const darkGel = exportGelSvg(gel, { theme: "dark", title: "Diagnostic Digest" });
    expect(darkGel.startsWith("<svg ")).toBe(true);
    expect(darkGel.endsWith("</svg>")).toBe(true);
    expect(darkGel).toContain('id="gel-glow"');
    expect(darkGel).toContain("Diagnostic Digest");
    expect(darkGel).toContain("pUC19 PvuII");
    expect(darkGel).toContain("1.0% agarose");

    const lightGel = exportGelSvg(gel, { theme: "light" });
    expect(lightGel).toContain('data-theme="light"');
    expect(lightGel).not.toContain('id="gel-glow"');
  });

  it("uses native/publication default fonts (no Inter/JetBrains Mono) and supports custom fontSans/fontMono", () => {
    const defaultSvg = exportCircularMapSvg(PUC19_CONSTRUCT, { theme: "light" });
    expect(defaultSvg).toContain("Helvetica Neue");
    expect(defaultSvg).toContain("SF Mono");
    expect(defaultSvg).not.toContain("Inter");
    expect(defaultSvg).not.toContain("JetBrains Mono");

    const customSvg = exportLinearMapSvg(PUC19_CONSTRUCT, {
      fontSans: '"IBM Plex Sans", sans-serif',
      fontMono: '"IBM Plex Mono", monospace',
    });
    expect(customSvg).toContain("IBM Plex Sans");
    expect(customSvg).toContain("IBM Plex Mono");
  });
});

describe("Primer Order Exporters (primer-orders.ts)", () => {
  const sampleOrders: PrimerOrderEntry[] = [
    {
      name: "eGFP_BsaI_F",
      sequence: "TTACGGTCTCAGGAGATGGTGAGCAAGGGCGAG",
      length: 33,
      scale: "25nm",
      purification: "STD",
      tm: 63.4,
      gcPercent: 57.6,
      notes: "Golden Gate forward primer",
    },
    {
      name: "eGFP_BsaI_R",
      sequence: "TTACGGTCTCAAGTACTTGTACAGCTCGTCCAT",
      length: 33,
      scale: "25nm",
      purification: "STD",
      tm: 62.1,
      gcPercent: 48.5,
      notes: "Golden Gate reverse primer, 3' overhang TACT",
    },
  ];

  it("exports IDT Bulk TSV/CSV, IDT 96-well Plate CSV, Twist CSV, and GenScript CSV", () => {
    const idtTsv = exportPrimerOrder(sampleOrders, "idt_bulk_tsv");
    expect(idtTsv.split("\n")).toHaveLength(3);
    expect(idtTsv.split("\n")[0]).toBe("Name\tSequence\tScale\tPurification");
    expect(idtTsv).toContain("eGFP_BsaI_F\tTTACGGTCTCAGGAGATGGTGAGCAAGGGCGAG\t25nm\tSTD");

    const idtCsv = exportPrimerOrder(sampleOrders, "idt_bulk_csv");
    expect(idtCsv.split("\n")[0]).toBe("Name,Sequence,Scale,Purification");

    const idtPlate = exportPrimerOrder(sampleOrders, "idt_plate");
    expect(idtPlate.split("\n")[0]).toBe("Plate,Well Position,Name,Sequence,Scale,Purification");
    expect(idtPlate).toContain("Plate1,A1,eGFP_BsaI_F,");
    expect(idtPlate).toContain("Plate1,A2,eGFP_BsaI_R,");

    const twistCsv = exportPrimerOrder(sampleOrders, "twist_csv");
    expect(twistCsv.split("\n")[0]).toBe("Name,Sequence,Length,Scale,Purification,Notes");
    // Comma inside notes must be properly CSV-quoted
    expect(twistCsv).toContain('"Golden Gate reverse primer, 3\' overhang TACT"');

    const gsCsv = exportPrimerOrder(sampleOrders, "genscript_csv");
    expect(gsCsv.split("\n")[0]).toBe(
      "Primer Name,Sequence (5'-3'),Length,Scale,Purification,Tm (C),GC%",
    );
    expect(gsCsv).toContain("Desalted,63.4,57.6");
  });

  it("rolls over 96-well plate coordinates cleanly from H12 to Plate 2 A1", () => {
    const many: PrimerOrderEntry[] = Array.from({ length: 98 }, (_, i) => ({
      name: `Oligo_${i + 1}`,
      sequence: "ATGCGATCGATCGATCGATC",
      length: 20,
      scale: "25nm",
      purification: "STD",
    }));

    const plated = assignWellCoordinates(many);
    expect(plated[0]).toMatchObject({ plateNumber: 1, wellPosition: "A1" });
    expect(plated[11]).toMatchObject({ plateNumber: 1, wellPosition: "A12" });
    expect(plated[12]).toMatchObject({ plateNumber: 1, wellPosition: "B1" });
    expect(plated[95]).toMatchObject({ plateNumber: 1, wellPosition: "H12" });
    expect(plated[96]).toMatchObject({ plateNumber: 2, wellPosition: "A1" });
    expect(plated[97]).toMatchObject({ plateNumber: 2, wellPosition: "A2" });
  });
});

describe("Wet-Lab Bench Protocol Generator (protocol.ts)", () => {
  it("generates Q5 PCR Master Mix & thermocycler protocol in Markdown and HTML", () => {
    const md = generateBenchProtocol({
      kind: "pcr",
      productName: "eGFP_amplicon",
      polymerase: "q5",
      annealingTempC: 64.5,
      ampliconLengthBp: 720,
      reactionVolumeUl: 25,
      reactionCount: 4,
      primers: [
        { name: "eGFP_F", sequence: "ATGGTGAGCAAGGGCGAGGAG", tm: 63.2 },
        { name: "eGFP_R", sequence: "TTACTTGTACAGCTCGTCCATG", tm: 62.8 },
      ],
    });

    expect(md).toContain("Q5 High-Fidelity 2X Master Mix");
    expect(md).toContain("Master Mix (4x + 10%)");
    expect(md).toContain("64.5°C");
    expect(md).toContain("72°C");
    expect(md).toContain("eGFP_F");

    const html = generateBenchProtocol(
      {
        kind: "golden_gate",
        productName: "pET28a-GG-eGFP",
        enzymes: ["BsaI"],
        goldenGateFidelity: 0.992,
        parts: [
          { name: "pET28a", lengthBp: 5332 },
          { name: "eGFP", lengthBp: 720 },
        ],
      },
      { format: "html" },
    );

    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("<table>");
    expect(html).toContain("99.2%");
    expect(html).toContain("37°C");
    expect(html).toContain("16°C");
  });
});

describe("v0.1.6 Hardening Regressions (M4.6, M4.7)", () => {
  it("M4.6: neutralizes leading formula triggers across CSV and TSV primer exports while keeping numeric columns clean", () => {
    const evilPrimers: PrimerOrderEntry[] = [
      {
        name: "=CMD|'/C calc'!A0",
        sequence: "ATGGTGAGCAAGGGCGAG",
        length: 18,
        scale: "25nm",
        purification: "STD",
        tm: 60.0,
        gcPercent: 61.1,
        notes: "-1+1, @SUM(A1)",
      },
      {
        name: "+1+1",
        sequence: "CGTACGTACGTACGTACG",
        length: 18,
        scale: "25nm",
        purification: "STD",
        notes: "\t=2+2",
      },
      {
        name: "@HYPERLINK",
        sequence: "GTAAAACGACGGCCAGT",
        length: 17,
        scale: "25nm",
        purification: "STD",
        notes: "\r=3+3",
      },
    ];

    const tsv = exportPrimerOrder(evilPrimers, "idt_bulk_tsv");
    const tsvLines = tsv.split("\n");
    expect(tsvLines[1].startsWith("'=CMD|'/C calc'!A0\t")).toBe(true);
    expect(tsvLines[2].startsWith("'+1+1\t")).toBe(true);
    expect(tsvLines[3].startsWith("'@HYPERLINK\t")).toBe(true);

    const idtCsv = exportPrimerOrder(evilPrimers, "idt_bulk_csv");
    expect(idtCsv).toContain("'=CMD|'/C calc'!A0,");
    expect(idtCsv).toContain("'+1+1,");
    expect(idtCsv).toContain("'@HYPERLINK,");

    const twistCsv = exportPrimerOrder(evilPrimers, "twist_csv");
    expect(twistCsv).toContain('"-1+1, @SUM(A1)"'.replace("-1+1", "'-1+1"));
    expect(twistCsv).toContain(",18,25 nmol,STD,");
    expect(twistCsv).toContain("'\t=2+2");
    expect(twistCsv).toContain("'\r=3+3");

    const gsCsv = exportPrimerOrder(evilPrimers, "genscript_csv");
    expect(gsCsv).toContain("'=CMD|'/C calc'!A0,ATGGTGAGCAAGGGCGAG,18,25 nmol,Desalted,60.0,61.1");
  });

  it("M4.7: renders zero-length caret features (start === end) as crisp radial carets occupying 1 bp without 360-degree track hogging", () => {
    const construct = {
      ...PUC19_CONSTRUCT,
      features: [
        {
          id: "f-left",
          name: "LeftRegion",
          type: "misc_feature" as const,
          segments: [{ start: 100, end: 400 }],
          strand: 1 as const,
          color: "#10B981",
        },
        {
          id: "f-caret",
          name: "Cas9Cut",
          type: "misc_feature" as const,
          segments: [{ start: 500, end: 500 }],
          strand: 0 as const,
          color: "#EF4444",
        },
        {
          id: "f-right",
          name: "RightRegion",
          type: "misc_feature" as const,
          segments: [{ start: 600, end: 900 }],
          strand: 1 as const,
          color: "#3B82F6",
        },
      ],
    };

    const svg = exportCircularMapSvg(construct, { showEnzymes: false });
    expect(svg).toContain('data-caret="true"');
    expect(svg).toContain("Cas9Cut (500^501)");
    expect(svg).not.toContain("(501..500)");

    // Non-overlapping LeftRegion, Cas9Cut caret [500, 501), and RightRegion all fit on track 0 -> same radial arc path radius
    const featurePaths = svg.match(/<path d="[^"]+"/g) ?? [];
    expect(featurePaths).toHaveLength(3);
    // Caret path is a closed triangle (M ... L ... L ... Z), never a degenerate empty path or 360-deg arc
    const caretMatch = svg.match(/<path d="([^"]+)" data-caret="true"/);
    expect(caretMatch).not.toBeNull();
    expect(caretMatch![1]).toMatch(/^M .+ L .+ L .+ Z$/);
    // All 3 non-overlapping features share track 0, so LeftRegion and RightRegion keep the inner track radius (no unnecessary track 1 bump)
    expect(svg).toContain("LeftRegion (101..400)");
    expect(svg).toContain("RightRegion (601..900)");
    // Extract outer radius on LeftRegion and RightRegion arcs to confirm both sit on track 0
    const leftArc = svg.match(/<path d="M [^"]+ A ([\d.]+) [\d.]+[^"]+"[^>]*><title>LeftRegion/);
    const rightArc = svg.match(/<path d="M [^"]+ A ([\d.]+) [\d.]+[^"]+"[^>]*><title>RightRegion/);
    expect(leftArc?.[1]).toBe(rightArc?.[1]);
  });

  it("Batch 2: sanitizes SVG XSS payloads in fontSans, fontMono, and feature.color", () => {
    const hostile = {
      ...PUC19_CONSTRUCT,
      features: [
        {
          id: "f-xss",
          name: "HostileFeature",
          type: "CDS" as const,
          segments: [{ start: 100, end: 400 }],
          strand: 1 as const,
          color: 'red" onload="alert(1)',
        },
      ],
    };
    const circ = exportCircularMapSvg(hostile, {
      palette: "feature",
      fontSans: 'Arial}</style><script>alert(1)</script>',
      fontMono: 'Mono}</style><img src=x onerror=alert(1)>',
    });
    const lin = exportLinearMapSvg(hostile, {
      palette: "feature",
      fontSans: 'Arial}</style><script>alert(1)</script>',
      fontMono: 'Mono}</style><script>alert(2)</script>',
    });
    const gel = exportGelSvg(
      simulateAgaroseGel([{ label: "pUC19", kind: "pcr", bandSizesBp: [2686] }]),
      { fontSans: 'Arial}</style><script>alert(3)</script>' },
    );

    for (const svg of [circ, lin, gel]) {
      expect(svg).not.toContain("<script>");
      expect(svg).not.toContain("onload=");
      expect(svg).not.toContain("onerror=");
    }
    expect(circ).toContain('fill="#6366F1"');
    expect(lin).toContain('fill="#6366F1"');
  });

  it("Batch 2: renders linear SVG origin-wrapping features across both ends and clamps dense circular SVG", () => {
    const wrappingConstruct = {
      ...PUC19_CONSTRUCT,
      features: [
        {
          id: "f-wrap",
          name: "WrapGene",
          type: "CDS" as const,
          segments: [{ start: 2400, end: 250 }],
          strand: 1 as const,
          color: "#10B981",
        },
      ],
    };
    const linSvg = exportLinearMapSvg(wrappingConstruct, { showEnzymes: false });
    const wrapPolys = linSvg.match(/<polygon[^>]*><title>WrapGene \(2401\.\.250 \(wraps origin\)\)<\/title><\/polygon>/g) ?? [];
    expect(wrapPolys).toHaveLength(2);
    expect(linSvg).not.toContain("2401..2401");

    // Dense construct with 120 overlapping features stays bounded in viewBox & caps label pile-up
    const denseConstruct = {
      ...PUC19_CONSTRUCT,
      features: Array.from({ length: 120 }, (_, i) => ({
        id: `df-${i}`,
        name: `Feat_${i}`,
        type: "CDS" as const,
        segments: [{ start: (i * 19) % 2400, end: ((i * 19) % 2400) + 220 }],
        strand: (i % 2 === 0 ? 1 : -1) as 1 | -1,
        color: "#6366F1",
      })),
    };
    const circSvg = exportCircularMapSvg(denseConstruct, { width: 840, height: 720, showEnzymes: false });
    const labelYs = [...circSvg.matchAll(/<g class="labels">[\s\S]*?<\/g>/g)][0][0]
      .match(/\by="([\d.]+)"/g)!
      .map((m) => Number(m.slice(3, -1)));
    expect(labelYs.length).toBeLessThanOrEqual(80);
    expect(Math.min(...labelYs)).toBeGreaterThanOrEqual(20);
    expect(Math.max(...labelYs)).toBeLessThanOrEqual(710);
  });

  it("Batch 2: hardens primer CSV formulas, well indices, and pre-assigned well collisions", () => {
    const csv = exportPrimerOrder(
      [
        { name: ' "=1+1"', sequence: "ATGCATGCATGCATGCATGC", length: 20, scale: "25nm", purification: "STD" },
        { name: " =SUM(A1)", sequence: "GCTAGCTAGCTAGCTAGCTA", length: 20, scale: "25nm", purification: "STD" },
      ],
      "idt_bulk_csv",
    );
    expect(csv).not.toMatch(/^\s*"?=/m);
    expect(csv).toContain(`' ""=1+1""`);
    expect(csv).toContain(`' =SUM(A1)`);

    expect(indexToWellCoordinate(Number.NaN)).toEqual({ plateNumber: 1, wellPosition: "A1" });
    expect(indexToWellCoordinate(-5)).toEqual({ plateNumber: 1, wellPosition: "A1" });

    const assigned = assignWellCoordinates([
      { name: "p1", sequence: "ATGCATGCATGCATGCATGC", length: 20, scale: "25nm", purification: "STD" },
      { name: "p2", sequence: "GCTAGCTAGCTAGCTAGCTA", length: 20, scale: "25nm", purification: "STD", plateNumber: 1, wellPosition: "A1" },
      { name: "p3", sequence: "TTAAAGGCCCTTTAAAGGCC", length: 20, scale: "25nm", purification: "STD" },
    ]);
    const keys = assigned.map((e) => `${e.plateNumber}:${e.wellPosition}`);
    expect(new Set(keys).size).toBe(3);
    expect(assigned[1].wellPosition).toBe("A1");
  });

  it("Batch 2: preserves protocol rows with '---' / '|' and guards NaN temperatures", () => {
    const input = {
      kind: "pcr" as const,
      title: "PCR | Test --- Run",
      productName: "pUC19 --- v1 | ref",
      annealingTempC: Number.NaN,
      ampliconLengthBp: Number.NaN,
      primers: [
        { name: "Fwd---A|B", sequence: "ATGCATGCATGCATGCATGC", tm: Number.NaN },
      ],
    };
    const md = generateBenchProtocol(input, { format: "markdown" });
    const html = generateBenchProtocol(input, { format: "html" });
    expect(html).toContain("Fwd---A|B");
    expect(html).toContain("PCR | Test --- Run");
    expect(html).not.toContain("NaN°C");
    expect(md).not.toContain("NaN°C");
  });

  it("Batch 2: transliterates bio Unicode in PDF and emits truncation notice on large constructs", () => {
    const bigConstruct = {
      ...PUC19_CONSTRUCT,
      name: "pβ-Galα (10µL 37°C 100Ω)",
      features: Array.from({ length: 60 }, (_, i) => ({
        id: `pf-${i}`,
        name: `β-CDS_${i}`,
        type: "CDS" as const,
        segments: [{ start: i * 40, end: i * 40 + 35 }],
        strand: 1 as const,
        color: "#2563EB",
      })),
    };
    const pdfBytes = exportConstructPdf(bigConstruct);
    const pdfText = new TextDecoder("latin1").decode(pdfBytes);
    expect(pdfText).toContain("pbeta-Galalpha");
    expect(pdfText).toContain("10uL");
    expect(pdfText).toContain("37 degC");
    expect(pdfText).toContain("100Ohm");
    expect(pdfText).toContain("26 more features omitted");
  });

  it("Batch 2 P2: emits synthesis length warnings for >200 bp and >300 bp oligos in exportPrimerOrder", () => {
    const warnings: string[] = [];
    const seen: string[] = [];
    const csv = exportPrimerOrder(
      [
        { name: "short_p", sequence: "ATGC".repeat(6), length: 24, scale: "25nm", purification: "STD" },
        { name: "long_250", sequence: "ATGC".repeat(63), length: 252, scale: "100nm", purification: "PAGE" },
        { name: "huge_320", sequence: "ATGC".repeat(80), length: 320, scale: "100nm", purification: "PAGE" },
      ],
      "idt_bulk_csv",
      { warnings, onWarning: (w) => seen.push(w) },
    );
    expect(csv).toContain("huge_320");
    expect(warnings).toHaveLength(2);
    expect(seen).toEqual(warnings);
    expect(warnings[0]).toMatch(/long_250.*252 bp.*200 bp/);
    expect(warnings[1]).toMatch(/huge_320.*320 bp.*300 bp/);
  });

  it("P0-PS-7 & OSI v2: emits okabe-ito default palette, physical mm metadata, unique feature id/data-osi-ref, and FigSmith-safe SVG", () => {
    expect(OKABE_ITO_PALETTE).toEqual([
      "#E69F00",
      "#56B4E9",
      "#009E73",
      "#F0E442",
      "#0072B2",
      "#D55E00",
      "#CC79A7",
      "#000000",
    ]);

    const circDefault = exportCircularMapSvg(PUC19_CONSTRUCT);
    const linDefault = exportLinearMapSvg(PUC19_CONSTRUCT);

    // Default OSI v2 root metadata attributes (96 dpi -> mm)
    expect(circDefault).toContain('data-osi-palette="okabe-ito"');
    expect(circDefault).toContain('data-osi-width-mm="222.25"');
    expect(circDefault).toContain('data-osi-height-mm="190.5"');
    expect(linDefault).toContain('data-osi-palette="okabe-ito"');
    expect(linDefault).toContain('data-osi-width-mm="243.42"');

    // Explicit widthMm / heightMm overrides
    const circCustomMm = exportCircularMapSvg(PUC19_CONSTRUCT, {
      widthMm: 89,
      heightMm: 76.5,
      palette: "feature",
    });
    expect(circCustomMm).toContain('data-osi-palette="feature"');
    expect(circCustomMm).toContain('data-osi-width-mm="89"');
    expect(circCustomMm).toContain('data-osi-height-mm="76.5"');

    const linCustomMm = exportLinearMapSvg(PUC19_CONSTRUCT, {
      widthMm: 180,
      heightMm: 60,
    });
    expect(linCustomMm).toContain('data-osi-width-mm="180"');
    expect(linCustomMm).toContain('data-osi-height-mm="60"');

    // Every feature uses canonical Okabe-Ito colors by default and carries unique sanitized id + data-osi-ref + bp metadata
    const okabeSet = new Set<string>(OKABE_ITO_PALETTE);
    for (const [label, svg] of [
      ["circular", circDefault],
      ["linear", linDefault],
    ] as const) {
      // FigSmith SVG firewall compliance: no <switch>, <metadata>, <script>, <foreignObject>, or inline on* handlers
      expect(svg, `${label} must not contain <switch>`).not.toMatch(/<switch\b/i);
      expect(svg, `${label} must not contain <metadata>`).not.toMatch(/<metadata\b/i);
      expect(svg, `${label} must not contain <script>`).not.toMatch(/<script\b/i);
      expect(svg, `${label} must not contain <foreignObject>`).not.toMatch(/<foreignObject\b/i);
      expect(svg, `${label} must not contain inline event handlers`).not.toMatch(/\son[a-z]+\s*=/i);

      const featureIds = [...svg.matchAll(/id="(pstash-feat-[^"]+)"/g)].map((m) => m[1]);
      expect(featureIds.length).toBeGreaterThanOrEqual(PUC19_CONSTRUCT.features.length);
      expect(new Set(featureIds).size).toBe(featureIds.length);

      for (const feat of PUC19_CONSTRUCT.features) {
        expect(svg).toContain(`data-osi-ref="pstash:feature:${feat.id}"`);
        expect(svg).toContain(`data-feature-name="${feat.name}"`);
        expect(svg).toContain(`data-feature-type="${feat.type}"`);
        expect(svg).toContain(`data-bp-start="${feat.segments[0].start}"`);
        expect(svg).toContain(`data-bp-end="${feat.segments[feat.segments.length - 1].end}"`);
      }

      // Extract feature fills inside <g class="features">...</g> and verify every fill is in OKABE_ITO_PALETTE
      const featuresBlock = svg.match(/  <g class="features">[\s\S]*?\n  <\/g>/)?.[0] ?? "";
      const fills = [...featuresBlock.matchAll(/<(?:path|polygon)[^>]*\sfill="(#[0-9A-Fa-f]{6})"/g)].map(
        (m) => m[1].toUpperCase(),
      );
      expect(fills.length).toBeGreaterThanOrEqual(PUC19_CONSTRUCT.features.length);
      for (const fill of fills) {
        expect(okabeSet.has(fill), `${label} feature fill ${fill} must be in OKABE_ITO_PALETTE`).toBe(true);
      }
    }

    // Duplicate & origin-wrapping feature IDs stay unique in linear SVG
    const dupConstruct = {
      ...PUC19_CONSTRUCT,
      features: [
        {
          id: "dup/feat 1",
          name: "WrapGene",
          type: "CDS" as const,
          segments: [{ start: 2400, end: 200 }],
          strand: 1 as const,
          color: "#123456",
        },
        {
          id: "dup/feat 1",
          name: "DupGene",
          type: "promoter" as const,
          segments: [{ start: 500, end: 800 }],
          strand: 1 as const,
          color: "#654321",
        },
      ],
    };
    const dupLin = exportLinearMapSvg(dupConstruct, { showEnzymes: false });
    const dupIds = [...dupLin.matchAll(/id="(pstash-feat-[^"]+)"/g)].map((m) => m[1]);
    expect(dupIds).toEqual([
      "pstash-feat-dup-feat-1",
      "pstash-feat-dup-feat-1-2",
      "pstash-feat-dup-feat-1-3",
    ]);
  });
});
