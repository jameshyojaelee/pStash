/**
 * Menu data and actions shared by the desktop `TitleBar` and the hosted iOS/iPadOS
 * `OsiMobileTitleBar`, so both chromes always offer the same studios and exports.
 */

import React from "react";
import {
  buildPStashDeepLink,
  encodeEmbedConstructPayload,
  type Construct,
} from "@pstash/bio-core";
import { type ExportFileFormat, useWorkbenchStore } from "../../store/workbench-store";

export const LinearDnaIcon: React.FC<{ className?: string }> = ({ className = "w-3.5 h-3.5" }) => (
  <svg viewBox="0 0 16 16" className={className} fill="none" aria-hidden="true">
    <line x1="2" y1="6.5" x2="14" y2="6.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    <line x1="2" y1="9.5" x2="14" y2="9.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" opacity="0.6" />
    <line x1="5" y1="4.5" x2="5" y2="11.5" stroke="currentColor" strokeWidth="1.2" opacity="0.45" />
    <line x1="11" y1="4.5" x2="11" y2="11.5" stroke="currentColor" strokeWidth="1.2" opacity="0.45" />
  </svg>
);

export const EXPORT_ITEMS: ReadonlyArray<{
  format: ExportFileFormat;
  label: string;
  ext: string;
}> = [
  { format: "dna", label: "SnapGene Binary", ext: ".dna" },
  { format: "gb", label: "GenBank Flatfile", ext: ".gb" },
  { format: "ape", label: "ApE Plasmid", ext: ".ape" },
  { format: "fasta", label: "FASTA Sequence", ext: ".fasta" },
  { format: "pstash", label: "pStash JSON", ext: ".pstash.json" },
  { format: "svg", label: "Publication Vector SVG", ext: ".svg" },
  { format: "pdf", label: "Vector PDF Report", ext: ".pdf" },
];

const store = () => useWorkbenchStore.getState();

export const STUDIO_MENU_ITEMS: ReadonlyArray<{ label: string; onClick: () => void }> = [
  { label: "Public Bio-DBs (Addgene · NCBI · UniProt · Ensembl)", onClick: () => store().openWave1Tools("databases") },
  { label: "Local Vault & NCBI BLAST", onClick: () => store().openWave1Tools("blast") },
  { label: "MSA & Phylogenetic Tree Studio", onClick: () => store().openWave1Tools("msa") },
  { label: "Synthesis Pre-Flight & Bench Calculators", onClick: () => store().openWave1Tools("synthesis") },
  { label: "Cas13 RNA & Prime Editing (pegRNA)", onClick: () => store().openWave2Studio("editing") },
  { label: "ICE Sanger & Amplicon NGS Editing", onClick: () => store().openWave2Studio("quant") },
  { label: "qPCR TaqMan & LAMP Primer Designer", onClick: () => store().openWave2Studio("qpcr") },
  { label: "3D AlphaFold · Antibody · Viral QC · RNA Fold", onClick: () => store().openWave2Studio("structure") },
  { label: "Assay Studio (Plate · ΔΔCt · IC50 · OD600)", onClick: () => store().openWave2Studio("assays") },
  { label: "Cloning Campaign Kanban Board", onClick: () => store().setCampaignBoardOpen(true) },
  { label: "Order Planner (IDT / Twist)", onClick: () => store().setOrderPlannerOpen(true) },
  { label: "Multiplayer Room & Pinned Comments", onClick: () => store().setCollabModalOpen(true) },
];

export function copyConstructDeepLink(construct: Construct): void {
  const url = buildPStashDeepLink({
    construct: construct.name,
    view: store().viewMode,
  });
  void store().copyToClipboard(url, "pstash:// deep link");
}

export function copyConstructEmbedLink(construct: Construct): void {
  try {
    const token = encodeEmbedConstructPayload(construct);
    const base =
      typeof window !== "undefined" && /^https?:$/i.test(window.location.protocol)
        ? `${window.location.origin}${window.location.pathname}`
        : "https://jameshyojaelee.github.io/pStash/";
    void store().copyToClipboard(`${base}#embed=${token}`, "Read-only #embed link");
  } catch (err) {
    store().addToast({
      kind: "warning",
      title: "Construct exceeds #embed URL limit",
      description:
        err instanceof Error
          ? err.message
          : "Use Notion PNG upload or pstash:// deep link instead.",
    });
  }
}
