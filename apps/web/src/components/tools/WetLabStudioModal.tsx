/**
 * WetLabStudioModal — Unified Bioinformatics & Wet-Lab Studio.
 *
 * 5 integrated workspaces powered purely by `@pstash/bio-core`:
 * 1. Cas13 & Prime Editing (`designCas13Guides`, `designPrimeEditing`)
 * 2. ICE & Amplicon NGS (`deconvolveSangerEditing`, `quantifyAmpliconNgs`, `parseTrace`)
 * 3. qPCR & LAMP (`designQpcrAssays`, `designLampPrimers`)
 * 4. 3D · Antibody · Viral · RNA (`Protein3DViewer`, `analyzeAntibody`, `auditViralVector`, `foldRnaMfe`, `optimizeMrnaIvt`, `RnaArcCanvas`)
 * 5. Assay Studio (`parsePlateTable`, `analyzeQpcrDdCt`, `fitDoseResponse4PL`, `analyzeGrowthCurve`, `rowsToGoogleSheetsTsv`)
 */

import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  BookOpen,
  Box,
  CheckCircle2,
  Copy,
  Dna,
  FileSpreadsheet,
  FlaskConical,
  Grid3X3,
  Microscope,
  Plus,
  Scissors,
  ShieldAlert,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import {
  type Ab1TraceData,
  type BaseChannel,
  type Cas13EnzymeType,
  type Cas13Guide,
  type Construct,
  type DoseResponsePoint,
  type EpegMotif,
  type GrowthPoint,
  type PrimeEditMode,
  type QpcrSampleInput,
  type TargetOrganism,
  analyzeAntibody,
  analyzeGrowthCurve,
  analyzeQpcrDdCt,
  auditViralVector,
  createBaseConstruct,
  deconvolveSangerEditing,
  designCas13Guides,
  designLampPrimers,
  designPrimeEditing,
  designQpcrAssays,
  fitDoseResponse4PL,
  foldRnaMfe,
  optimizeMrnaIvt,
  parsePlateTable,
  parseTrace,
  quantifyAmpliconNgs,
  reverseComplement,
  rowsToGoogleSheetsTsv,
  sliceCircular,
  translateDna,
} from "@pstash/bio-core";
import { useWorkbenchStore } from "../../store/workbench-store";
import { useModalFocusTrap } from "../common";
import { RnaArcCanvas } from "../../canvas/RnaArcCanvas";
import {
  Protein3DViewer,
  type Protein3DStructureSummary,
} from "../panels/Protein3DViewer";

export type WetLabStudioTab = "editing" | "quant" | "qpcr" | "structure" | "assays";

export interface WetLabStudioModalProps {
  isOpen: boolean;
  initialTab?: WetLabStudioTab;
  onClose: () => void;
}

// ============================================================================
// Demo Fixtures & Helpers (so every tool renders rich, interactive science immediately)
// ============================================================================

const DEMO_TRASTUZUMAB_VH =
  "EVQLVESGGGLVQPGGSLRLSCAASGFNIKDTYIHWVRQAPGKGLEWVARIYPTNGYTRYADSVKGRFTISADTSKNTAYLQMNSLRAEDTAVYYCSRWGGDGFYAMDYWGQGTLVTVSS";

const DEMO_VHH_NANOBODY =
  "QVQLVESGGGLVQAGGSLRLSCAASGRTFSSYAMGWFRQAPGKEREFVAAISWSGGSTYYADSVKGRFTISRDNAKNTVYLQMNSLKPEDTAVYYCAADNGWSDYWGQGTQVTVSS";

const DEMO_PLATE_CSV = [
  ",1,2,3,4,5,6,7,8,9,10,11,12",
  "A,0.08,0.12,0.22,0.41,0.68,0.92,1.15,1.38,1.52,1.61,1.65,1.68",
  "B,0.09,0.14,0.25,0.45,0.72,0.96,1.19,1.40,1.55,1.63,1.66,1.70",
  "C,0.07,0.11,0.19,0.34,0.58,0.81,1.02,1.24,1.39,1.48,1.51,1.53",
  "D,0.08,0.13,0.21,0.38,0.61,0.85,1.07,1.27,1.42,1.50,1.54,1.57",
  "E,0.06,0.09,0.15,0.24,0.39,0.55,0.74,0.91,1.08,1.18,1.22,1.25",
  "F,0.06,0.10,0.16,0.26,0.42,0.58,0.77,0.95,1.10,1.21,1.26,1.29",
  "G,0.05,0.06,0.07,0.09,0.12,0.18,0.27,0.39,0.52,0.66,0.78,0.86",
  "H,0.05,0.05,0.06,0.08,0.11,0.16,0.25,0.36,0.49,0.62,0.75,0.82",
].join("\n");

const DEMO_DDCT_TEXT = [
  "WT_Control,true,21.4;21.6;21.5,18.2;18.1;18.3",
  "Cas13d_Guide1,false,24.8;25.0;24.9,18.3;18.2;18.4",
  "Cas13d_Guide2,false,23.2;23.4;23.1,18.1;18.2;18.2",
  "PE3_Edited,false,22.9;23.5;22.7,18.2;18.4;18.1",
].join("\n");

const DEMO_IC50_TEXT = [
  "0.001,98.4",
  "0.01,96.2",
  "0.05,91.5",
  "0.1,84.0",
  "0.5,58.2",
  "1,39.5",
  "5,16.4",
  "10,10.2",
  "50,5.8",
  "100,4.9",
].join("\n");

const DEMO_GROWTH_TEXT = [
  "0,0.04",
  "1,0.05",
  "2,0.09",
  "3,0.19",
  "4,0.42",
  "5,0.88",
  "6,1.52",
  "7,2.14",
  "8,2.45",
  "10,2.58",
  "12,2.61",
].join("\n");

const DEMO_NGS_REF =
  "GCTAGCTAGGCTACGTACGTACGTCAGTCCGATCGATCGATCGTACGATCGGATCCATGGAAGCTAGCTAGGCTACGTACGTACGT";
const DEMO_NGS_SPACER = "GTCAGTCCGATCGATCGATC";
const DEMO_NGS_HDR =
  "GCTAGCTAGGCTACGTACGTACGTCAGTCCGATCGATCAATCGTACGATCGGATCCATGGAAGCTAGCTAGGCTACGTACGTACGT";

function buildDemoFastq(): string {
  const reads: string[] = [];
  const qual = (s: string) => "I".repeat(s.length);
  const del1 = DEMO_NGS_REF.slice(0, 40) + DEMO_NGS_REF.slice(41);
  const del4 = DEMO_NGS_REF.slice(0, 38) + DEMO_NGS_REF.slice(42);
  const ins1 = DEMO_NGS_REF.slice(0, 40) + "A" + DEMO_NGS_REF.slice(40);
  const subCtoT = DEMO_NGS_REF.slice(0, 31) + "T" + DEMO_NGS_REF.slice(32);

  for (let i = 0; i < 18; i++) reads.push(`@wt_${i}\n${DEMO_NGS_REF}\n+\n${qual(DEMO_NGS_REF)}`);
  for (let i = 0; i < 16; i++) reads.push(`@del1_${i}\n${del1}\n+\n${qual(del1)}`);
  for (let i = 0; i < 12; i++) reads.push(`@del4_${i}\n${del4}\n+\n${qual(del4)}`);
  for (let i = 0; i < 8; i++) reads.push(`@ins1_${i}\n${ins1}\n+\n${qual(ins1)}`);
  for (let i = 0; i < 14; i++) reads.push(`@hdr_${i}\n${DEMO_NGS_HDR}\n+\n${qual(DEMO_NGS_HDR)}`);
  for (let i = 0; i < 6; i++) reads.push(`@be_${i}\n${subCtoT}\n+\n${qual(subCtoT)}`);
  return reads.join("\n");
}

function buildSyntheticIceDemoTraces(): {
  control: Ab1TraceData;
  edited: Ab1TraceData;
  spacer: string;
  hdr: string;
} {
  const upstream = "ATCGATCGTTAGCTAGGCTACGTACGTCAGTCCGATCGAT";
  const spacer = "GTCAGTCCGATCGATCGATC";
  const downstream =
    "GGATCCATGGAAGCTAGCTAGGCTACGTACGTACGTCCGGAATTCCGATAGCGATCGATCGTACGATCGTAGCTGATCGATGCTAGCATCGATCG";
  const wtSeq = `${upstream}${spacer}${downstream}`;
  const cutIdx = upstream.length + spacer.length - 3;

  const makePureTrace = (seq: string, fileName: string): Ab1TraceData => {
    const traces: Record<BaseChannel, number[]> = { A: [], C: [], G: [], T: [] };
    const peakLocations: number[] = [];
    const qualities: number[] = [];
    for (let i = 0; i < seq.length; i++) {
      peakLocations.push(i);
      qualities.push(45);
      for (const ch of ["A", "C", "G", "T"] as BaseChannel[]) {
        traces[ch].push(seq[i] === ch ? 1000 : 12);
      }
    }
    return {
      fileName,
      sampleName: fileName,
      sequence: seq,
      qualities,
      peakLocations,
      traces,
      channelOrder: ["G", "A", "T", "C"],
      trimStart: 0,
      trimEnd: seq.length,
      meanQuality: 45,
    };
  };

  // Mix 32% WT + 38% (-1 bp del) + 20% (-4 bp del) + 10% (+1 bp ins) downstream of cut
  const ctrl = makePureTrace(wtSeq, "demo_WT_control.ab1");
  const editedTraces: Record<BaseChannel, number[]> = { A: [], C: [], G: [], T: [] };
  const calledChars: string[] = [];
  const peakLocations: number[] = [];
  const qualities: number[] = [];

  for (let i = 0; i < wtSeq.length; i++) {
    peakLocations.push(i);
    const vec: Record<BaseChannel, number> = { A: 10, C: 10, G: 10, T: 10 };
    if (i < cutIdx + 2) {
      const b = wtSeq[i] as BaseChannel;
      vec[b] = 1000;
      qualities.push(45);
    } else {
      const addAllele = (shift: number, weight: number) => {
        const srcIdx = i - shift;
        if (srcIdx >= 0 && srcIdx < wtSeq.length) {
          const b = wtSeq[srcIdx] as BaseChannel;
          vec[b] += 1000 * weight;
        }
      };
      addAllele(0, 0.32);
      addAllele(-1, 0.38);
      addAllele(-4, 0.2);
      addAllele(1, 0.1);
      qualities.push(24);
    }
    let bestBase: BaseChannel = "A";
    let bestVal = -1;
    for (const ch of ["A", "C", "G", "T"] as BaseChannel[]) {
      editedTraces[ch].push(Math.round(vec[ch]));
      if (vec[ch] > bestVal) {
        bestVal = vec[ch];
        bestBase = ch;
      }
    }
    calledChars.push(bestBase);
  }

  const edited: Ab1TraceData = {
    fileName: "demo_CRISPR_edited.ab1",
    sampleName: "demo_CRISPR_edited.ab1",
    sequence: calledChars.join(""),
    qualities,
    peakLocations,
    traces: editedTraces,
    channelOrder: ["G", "A", "T", "C"],
    trimStart: 0,
    trimEnd: wtSeq.length,
    meanQuality: 32,
  };

  return {
    control: ctrl,
    edited,
    spacer,
    hdr: "",
  };
}

function buildDemoViralConstruct(kind: "aav" | "lentivirus"): Construct {
  const unit = "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC";
  if (kind === "aav") {
    const seq = unit.repeat(82); // ~4920 bp
    const c = createBaseConstruct({
      id: "demo-aav-qc",
      name: "pAAV-CAG-Cas9-WPRE (Demo)",
      sequence: seq,
      topology: "circular",
    });
    c.features = [
      {
        id: "itr5",
        name: "5' AAV2 ITR",
        type: "misc_feature",
        segments: [{ start: 0, end: 141 }],
        strand: 1,
        color: "#6366f1",
      },
      {
        id: "itr3",
        name: "3' AAV2 ITR",
        type: "misc_feature",
        segments: [{ start: 4680, end: 4821 }],
        strand: 1,
        color: "#6366f1",
      },
    ];
    return c;
  }
  const seq = unit.repeat(145).slice(0, 3200) + "AATAAA" + unit.repeat(95);
  const c = createBaseConstruct({
    id: "demo-lenti-qc",
    name: "pLenti-EF1a-Payload-P2A-Puro (Demo)",
    sequence: seq,
    topology: "circular",
  });
  c.features = [
    {
      id: "ltr5",
      name: "5' LTR",
      type: "LTR",
      segments: [{ start: 100, end: 734 }],
      strand: 1,
      color: "#10b981",
    },
    {
      id: "ltr3",
      name: "3' SIN-LTR",
      type: "LTR",
      segments: [{ start: 8250, end: 8650 }],
      strand: 1,
      color: "#10b981",
    },
  ];
  return c;
}

function extractFeatureDna(
  sequence: string,
  feature: Construct["features"][number],
): string {
  if (!sequence || feature.segments.length === 0) return "";
  const seqLen = sequence.length;
  const raw = feature.segments
    .map((seg) => {
      const s = Math.max(0, Math.min(seqLen, seg.start));
      const e = Math.max(0, Math.min(seqLen, seg.end));
      if (s > e) {
        return sliceCircular(sequence, s, e);
      }
      return sequence.slice(s, e);
    })
    .join("");
  return feature.strand === -1 ? reverseComplement(raw) : raw;
}

function doesStructureMatchAntibody(
  structure: Protein3DStructureSummary | null,
  antibodySeqRaw: string,
): boolean {
  if (!structure || structure.source === "demo") return false;
  const cleanAb = antibodySeqRaw.replace(/[^A-Z]/gi, "").toUpperCase();
  if (cleanAb.length < 30) return false;
  const probeLen = Math.min(24, cleanAb.length);
  const probes = [
    cleanAb.slice(0, probeLen),
    cleanAb.slice(Math.floor((cleanAb.length - probeLen) / 2), Math.floor((cleanAb.length - probeLen) / 2) + probeLen),
    cleanAb.slice(cleanAb.length - probeLen),
  ];
  for (const chainSeq of Object.values(structure.chainSequences)) {
    const cleanChain = chainSeq.toUpperCase();
    if (cleanChain.length < 24) continue;
    if (probes.some((p) => cleanChain.includes(p))) return true;
    const chainProbe = cleanChain.slice(0, Math.min(24, cleanChain.length));
    if (cleanAb.includes(chainProbe)) return true;
  }
  return false;
}

function extractPrimaryProteinFromConstruct(construct: Construct | null): string {
  if (!construct) return DEMO_TRASTUZUMAB_VH;
  if (construct.moleculeType === "protein") return construct.sequence;
  const cds = construct.features.find(
    (f) => (f.type === "CDS" || f.type === "reporter" || f.type === "gene") && f.segments.length > 0,
  );
  if (cds) {
    const dna = extractFeatureDna(construct.sequence, cds);
    const aa = translateDna(dna, { stopAtFirstStop: true });
    if (aa.length >= 30) return aa;
  }
  const translated = translateDna(construct.sequence.slice(0, 900), { stopAtFirstStop: false });
  return translated.length >= 30 ? translated : DEMO_TRASTUZUMAB_VH;
}

function heatColor(norm: number, isDark: boolean): string {
  const t = Math.max(0, Math.min(1, norm));
  if (isDark) {
    // Deep slate-indigo -> cyan -> emerald -> amber
    if (t < 0.35) {
      const k = t / 0.35;
      return `rgb(${Math.round(30 + k * 14)}, ${Math.round(41 + k * 65)}, ${Math.round(78 + k * 90)})`;
    }
    if (t < 0.7) {
      const k = (t - 0.35) / 0.35;
      return `rgb(${Math.round(44 - k * 24)}, ${Math.round(106 + k * 78)}, ${Math.round(168 - k * 38)})`;
    }
    const k = (t - 0.7) / 0.3;
    return `rgb(${Math.round(20 + k * 225)}, ${Math.round(184 - k * 26)}, ${Math.round(130 - k * 100)})`;
  }
  // Light: pale blue -> teal -> amber
  if (t < 0.5) {
    const k = t / 0.5;
    return `rgb(${Math.round(238 - k * 170)}, ${Math.round(244 - k * 54)}, ${Math.round(255 - k * 45)})`;
  }
  const k = (t - 0.5) / 0.5;
  return `rgb(${Math.round(68 + k * 177)}, ${Math.round(190 - k * 38)}, ${Math.round(210 - k * 170)})`;
}

function safeEval<T>(fn: () => T): { data: T | null; error: string | null } {
  try {
    return { data: fn(), error: null };
  } catch (err) {
    return {
      data: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function InlineComputeAlert({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-400"
    >
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
      <span className="break-words">{error}</span>
    </div>
  );
}

// ============================================================================
// Main Modal Component
// ============================================================================

export const WetLabStudioModal: React.FC<WetLabStudioModalProps> = ({
  isOpen,
  initialTab = "editing",
  onClose,
}) => {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const constructs = useWorkbenchStore((s) => s.constructs);
  const activeConstructId = useWorkbenchStore((s) => s.activeConstructId);
  const selection = useWorkbenchStore((s) => s.selection);
  const theme = useWorkbenchStore((s) => s.theme);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const addOligo = useWorkbenchStore((s) => s.addOligo);
  const createNoteWithContent = useWorkbenchStore((s) => s.createNoteWithContent);
  const addToast = useWorkbenchStore((s) => s.addToast);

  useModalFocusTrap(isOpen, dialogRef, onClose);

  const activeConstruct = useMemo(
    () => constructs.find((c) => c.id === activeConstructId) ?? constructs[0] ?? null,
    [constructs, activeConstructId],
  );

  const [activeTab, setActiveTab] = useState<WetLabStudioTab>(initialTab);
  useEffect(() => {
    if (isOpen) setActiveTab(initialTab);
  }, [isOpen, initialTab]);

  // --------------------------------------------------------------------------
  // Tab 1: Cas13 & Prime Editing state
  // --------------------------------------------------------------------------
  const [editingSubTab, setEditingSubTab] = useState<"cas13" | "prime">("cas13");
  const [cas13Enzyme, setCas13Enzyme] = useState<Cas13EnzymeType>("RfxCas13d");
  const [cas13FeatureName, setCas13FeatureName] = useState<string>("");
  const [cas13ExcludePolyT, setCas13ExcludePolyT] = useState(true);
  const [selectedCas13Id, setSelectedCas13Id] = useState<string | null>(null);

  const [primeEditPos1, setPrimeEditPos1] = useState<number>(() =>
    selection ? selection.start + 1 : 120,
  );
  const [primeMode, setPrimeMode] = useState<PrimeEditMode>("substitution");
  const [primeRefLen, setPrimeRefLen] = useState<number>(1);
  const [primeNewSeq, setPrimeNewSeq] = useState<string>("G");
  const [primeMotif, setPrimeMotif] = useState<EpegMotif>("tevopreQ1");
  const [primeUseSpRY, setPrimeUseSpRY] = useState<boolean>(false);
  const [primeRttHomology, setPrimeRttHomology] = useState<number>(10);

  useEffect(() => {
    if (isOpen && activeConstruct) {
      const defPos = selection
        ? selection.start + 1
        : Math.min(Math.max(40, Math.floor(activeConstruct.sequence.length / 4)), Math.max(1, activeConstruct.sequence.length - 40));
      setPrimeEditPos1(defPos);
    }
  }, [isOpen, activeConstruct?.id, selection?.start]);

  const cas13Eval = useMemo(
    () =>
      safeEval(() => {
        if (!activeConstruct || activeConstruct.moleculeType === "protein") return null;
        return designCas13Guides(activeConstruct, {
          casEnzyme: cas13Enzyme,
          targetFeatureName: cas13FeatureName || undefined,
          excludePolyT: cas13ExcludePolyT,
          maxGuides: 20,
        });
      }),
    [activeConstruct, cas13Enzyme, cas13FeatureName, cas13ExcludePolyT],
  );
  const cas13Result = cas13Eval.data;

  const selectedCas13Guide: Cas13Guide | null = useMemo(() => {
    if (!cas13Result || cas13Result.guides.length === 0) return null;
    return (
      cas13Result.guides.find((g) => g.id === selectedCas13Id) ?? cas13Result.guides[0]
    );
  }, [cas13Result, selectedCas13Id]);

  const selectedCas13CrRnaFoldEval = useMemo(
    () =>
      safeEval(() => {
        if (!selectedCas13Guide) return null;
        return foldRnaMfe(selectedCas13Guide.cas13.fullCrRna, 120);
      }),
    [selectedCas13Guide],
  );
  const selectedCas13CrRnaFold = selectedCas13CrRnaFoldEval.data;

  const primeEval = useMemo(
    () =>
      safeEval(() => {
        if (!activeConstruct || activeConstruct.moleculeType === "protein") return null;
        return designPrimeEditing(activeConstruct, {
          editPosition: Math.max(0, primeEditPos1 - 1),
          mode: primeMode,
          refLength: primeRefLen,
          newSequence: primeNewSeq,
          epegMotif: primeMotif,
          useSpRY: primeUseSpRY,
          rttHomologyLength: primeRttHomology,
          maxDesigns: 8,
        });
      }),
    [
      activeConstruct,
      primeEditPos1,
      primeMode,
      primeRefLen,
      primeNewSeq,
      primeMotif,
      primeUseSpRY,
      primeRttHomology,
    ],
  );
  const primeResult = primeEval.data;

  // --------------------------------------------------------------------------
  // Tab 2: ICE & Amplicon NGS state
  // --------------------------------------------------------------------------
  const [quantSubTab, setQuantSubTab] = useState<"ice" | "ngs">("ice");
  const [iceControlTrace, setIceControlTrace] = useState<Ab1TraceData | null>(null);
  const [iceEditedTrace, setIceEditedTrace] = useState<Ab1TraceData | null>(null);
  const [iceSpacer, setIceSpacer] = useState<string>("GTCAGTCCGATCGATCGATC");
  const [iceHdrSeq, setIceHdrSeq] = useState<string>("");
  const [iceMaxIndel, setIceMaxIndel] = useState<number>(15);

  const [ngsRef, setNgsRef] = useState<string>(DEMO_NGS_REF);
  const [ngsSpacer, setNgsSpacer] = useState<string>(DEMO_NGS_SPACER);
  const [ngsHdr, setNgsHdr] = useState<string>(DEMO_NGS_HDR);
  const [ngsFastqText, setNgsFastqText] = useState<string>(() => buildDemoFastq());

  const iceEval = useMemo(
    () =>
      safeEval(() => {
        if (!iceControlTrace || !iceEditedTrace || iceSpacer.trim().length < 10) return null;
        return deconvolveSangerEditing(iceControlTrace, iceEditedTrace, {
          guideSpacer: iceSpacer,
          hdrSequence: iceHdrSeq.trim() || undefined,
          maxIndelSize: iceMaxIndel,
        });
      }),
    [iceControlTrace, iceEditedTrace, iceSpacer, iceHdrSeq, iceMaxIndel],
  );
  const iceResult = iceEval.data;

  const ngsEval = useMemo(
    () =>
      safeEval(() => {
        if (!ngsFastqText.trim() || ngsRef.trim().length < 25 || ngsSpacer.trim().length < 10) {
          return null;
        }
        return quantifyAmpliconNgs(ngsFastqText, {
          referenceAmplicon: ngsRef,
          guideSpacer: ngsSpacer,
          hdrAmplicon: ngsHdr.trim() || undefined,
          maxReads: 2000,
        });
      }),
    [ngsFastqText, ngsRef, ngsSpacer, ngsHdr],
  );
  const ngsResult = ngsEval.data;

  // --------------------------------------------------------------------------
  // Tab 3: qPCR & LAMP state
  // --------------------------------------------------------------------------
  const [qpcrSubTab, setQpcrSubTab] = useState<"taqman" | "lamp">("taqman");
  const [qpcrUseSelection, setQpcrUseSelection] = useState<boolean>(true);
  const [qpcrMinAmp, setQpcrMinAmp] = useState<number>(75);
  const [qpcrMaxAmp, setQpcrMaxAmp] = useState<number>(150);
  const [qpcrTargetTm, setQpcrTargetTm] = useState<number>(60);
  const [qpcrSpanExon, setQpcrSpanExon] = useState<boolean>(false);
  const [qpcrExonBp1, setQpcrExonBp1] = useState<number>(250);

  const selectionWraps = Boolean(
    selection && (selection.wrapsOrigin ?? selection.start > selection.end),
  );
  const selectionBpLen =
    selection && activeConstruct
      ? selectionWraps
        ? activeConstruct.sequence.length - selection.start + selection.end
        : Math.max(0, selection.end - selection.start)
      : 0;

  const qpcrEval = useMemo(
    () =>
      safeEval(() => {
        if (!activeConstruct || activeConstruct.moleculeType === "protein") return [];
        const range =
          qpcrUseSelection && selection && !selectionWraps && selectionBpLen >= qpcrMinAmp
            ? { targetStart: selection.start, targetEnd: selection.end }
            : {};
        return designQpcrAssays(activeConstruct, {
          ...range,
          minAmpliconBp: qpcrMinAmp,
          maxAmpliconBp: qpcrMaxAmp,
          targetPrimerTm: qpcrTargetTm,
          spanExonJunctionBp: qpcrSpanExon ? Math.max(0, qpcrExonBp1 - 1) : undefined,
          maxAssays: 6,
        });
      }),
    [
      activeConstruct,
      qpcrUseSelection,
      selection,
      selectionWraps,
      selectionBpLen,
      qpcrMinAmp,
      qpcrMaxAmp,
      qpcrTargetTm,
      qpcrSpanExon,
      qpcrExonBp1,
    ],
  );
  const qpcrAssays = qpcrEval.data ?? [];

  const lampEval = useMemo(
    () =>
      safeEval(() => {
        if (!activeConstruct || activeConstruct.moleculeType === "protein") return [];
        const range =
          qpcrUseSelection && selection && !selectionWraps && selectionBpLen >= 210
            ? { targetStart: selection.start, targetEnd: selection.end }
            : {};
        return designLampPrimers(activeConstruct, { ...range, maxSets: 4 });
      }),
    [activeConstruct, qpcrUseSelection, selection, selectionWraps, selectionBpLen],
  );
  const lampSets = lampEval.data ?? [];

  // --------------------------------------------------------------------------
  // Tab 4: 3D · Antibody · Viral · RNA state
  // --------------------------------------------------------------------------
  const [structureSubTab, setStructureSubTab] = useState<"3d_ab" | "viral" | "rna_ivt">("3d_ab");
  const [antibodyInput, setAntibodyInput] = useState<string>(DEMO_TRASTUZUMAB_VH);
  const [loaded3dStructure, setLoaded3dStructure] =
    useState<Protein3DStructureSummary | null>(null);
  const [selected3dResidue, setSelected3dResidue] = useState<{
    resSeq: number;
    aa1?: string;
    resName?: string;
    chain?: string;
  } | null>(null);
  const [viralDemoMode, setViralDemoMode] = useState<"active" | "demo_aav" | "demo_lenti">("active");

  const [rnaInput, setRnaInput] = useState<string>(
    "GGGAAACCCUGGUUACCAGGGUUUCCCUUUAAAUGCGCAUGCGCAUGGCUAGCUAGCUAGCCCGGGAUUCCCGGG",
  );
  const [ivtOrganism, setIvtOrganism] = useState<TargetOrganism>("human");
  const [ivtPolyALen, setIvtPolyALen] = useState<number>(100);

  // Sync default RNA/CDS slice when modal opens on a new construct
  useEffect(() => {
    if (!isOpen || !activeConstruct) return;
    if (activeConstruct.moleculeType !== "protein") {
      const slice =
        selection && selectionBpLen >= 18
          ? (selectionWraps
              ? sliceCircular(activeConstruct.sequence, selection.start, selection.end)
              : activeConstruct.sequence.slice(selection.start, selection.end)
            ).slice(0, 180)
          : activeConstruct.sequence.slice(0, Math.min(120, activeConstruct.sequence.length));
      if (slice.length >= 12) {
        setRnaInput(slice.toUpperCase().replace(/T/g, "U"));
      }
    }
  }, [isOpen, activeConstruct?.id]);

  const antibodyEval = useMemo(
    () => safeEval(() => analyzeAntibody(antibodyInput)),
    [antibodyInput],
  );
  const antibodyResult = antibodyEval.data;

  const structureMatchesAntibody = useMemo(() => {
    try {
      return doesStructureMatchAntibody(loaded3dStructure, antibodyInput);
    } catch {
      return false;
    }
  }, [loaded3dStructure, antibodyInput]);

  const highlightedResidues3D = useMemo(() => {
    const res: number[] =
      structureMatchesAntibody && antibodyResult
        ? antibodyResult.liabilities.map((l) => l.residueStart1)
        : [];
    if (selected3dResidue !== null && !res.includes(selected3dResidue.resSeq)) {
      res.push(selected3dResidue.resSeq);
    }
    return res;
  }, [structureMatchesAntibody, antibodyResult, selected3dResidue]);

  const viralTargetConstruct = useMemo(() => {
    if (viralDemoMode === "demo_aav") return buildDemoViralConstruct("aav");
    if (viralDemoMode === "demo_lenti") return buildDemoViralConstruct("lentivirus");
    return activeConstruct;
  }, [viralDemoMode, activeConstruct]);

  const viralQcEval = useMemo(
    () =>
      safeEval(() => (viralTargetConstruct ? auditViralVector(viralTargetConstruct) : null)),
    [viralTargetConstruct],
  );
  const viralQc = viralQcEval.data;

  const rnaFoldEval = useMemo(
    () => safeEval(() => foldRnaMfe(rnaInput, 260)),
    [rnaInput],
  );
  const rnaFold = rnaFoldEval.data;

  const mrnaIvtEval = useMemo(
    () =>
      safeEval(() => {
        const cdsSeq =
          activeConstruct && activeConstruct.moleculeType !== "protein"
            ? (() => {
                const cds = activeConstruct.features.find(
                  (f) => (f.type === "CDS" || f.type === "reporter") && f.segments.length > 0,
                );
                if (cds) {
                  const dna = extractFeatureDna(activeConstruct.sequence, cds);
                  if (dna.length > 0) return dna;
                }
                return rnaInput;
              })()
            : rnaInput;
        return optimizeMrnaIvt(cdsSeq, { organism: ivtOrganism, polyALength: ivtPolyALen });
      }),
    [activeConstruct, rnaInput, ivtOrganism, ivtPolyALen],
  );
  const mrnaIvt = mrnaIvtEval.data;

  // --------------------------------------------------------------------------
  // Tab 5: Assay Studio state
  // --------------------------------------------------------------------------
  const [assaySubTab, setAssaySubTab] = useState<"plate" | "ddct" | "ic50" | "od600">("plate");
  const [plateText, setPlateText] = useState<string>(DEMO_PLATE_CSV);
  const [hoveredWell, setHoveredWell] = useState<{ well: string; value: number } | null>(null);
  const [ddCtText, setDdCtText] = useState<string>(DEMO_DDCT_TEXT);
  const [ic50Text, setIc50Text] = useState<string>(DEMO_IC50_TEXT);
  const [growthText, setGrowthText] = useState<string>(DEMO_GROWTH_TEXT);

  const parsedPlateEval = useMemo(
    () => safeEval(() => parsePlateTable(plateText)),
    [plateText],
  );
  const parsedPlate = parsedPlateEval.data;

  const ddCtEval = useMemo(
    () =>
      safeEval(() => {
        const samples: QpcrSampleInput[] = [];
        for (const line of ddCtText.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith("#")) continue;
          const parts = trimmed.split(",").map((s) => s.trim());
          if (parts.length < 4) continue;
          const targetCt = parts[2]
            .split(/[;\s]+/)
            .map(Number)
            .filter((n) => Number.isFinite(n));
          const referenceCt = parts[3]
            .split(/[;\s]+/)
            .map(Number)
            .filter((n) => Number.isFinite(n));
          if (targetCt.length > 0 && referenceCt.length > 0) {
            samples.push({
              sampleName: parts[0],
              isControl: parts[1].toLowerCase() === "true" || parts[1] === "1",
              targetCt,
              referenceCt,
            });
          }
        }
        return analyzeQpcrDdCt(samples);
      }),
    [ddCtText],
  );
  const ddCtResults = ddCtEval.data ?? [];

  const ic50Eval = useMemo(
    () =>
      safeEval(() => {
        const pts: DoseResponsePoint[] = [];
        for (const line of ic50Text.split(/\r?\n/)) {
          const parts = line.trim().split(/[,\t\s]+/).map(Number);
          if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[0] > 0) {
            pts.push({ concentration: parts[0], response: parts[1] });
          }
        }
        return { points: pts, fit: fitDoseResponse4PL(pts) };
      }),
    [ic50Text],
  );
  const ic50Data = ic50Eval.data;

  const growthEval = useMemo(
    () =>
      safeEval(() => {
        const pts: GrowthPoint[] = [];
        for (const line of growthText.split(/\r?\n/)) {
          const parts = line.trim().split(/[,\t\s]+/).map(Number);
          if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1]) && parts[1] > 0) {
            pts.push({ timeHours: parts[0], od600: parts[1] });
          }
        }
        return { points: pts, result: analyzeGrowthCurve(pts) };
      }),
    [growthText],
  );
  const growthData = growthEval.data;

  if (!isOpen) return null;

  const isDark = theme === "dark";
  const shellBg = isDark
    ? "bg-slate-950 text-slate-100 border border-slate-700/80 shadow-2xl"
    : "bg-white text-slate-900 border border-slate-200 shadow-2xl";
  const cardBg = isDark
    ? "bg-slate-900/75 border-slate-800"
    : "bg-slate-50/90 border-slate-200";
  const inputBg = isDark
    ? "bg-slate-950 border-slate-700 text-slate-100 placeholder:text-slate-500"
    : "bg-white border-slate-300 text-slate-900 placeholder:text-slate-400";
  const mutedText = isDark ? "text-slate-400" : "text-slate-500";
  const btnSecondary = isDark
    ? "border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100";

  const saveOligoToLibrary = (name: string, sequence: string, notes?: string) => {
    addOligo({
      id: `oligo-w2-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      sequence,
      start: 0,
      end: sequence.length,
      strand: 1,
      notes,
    });
    addToast({
      kind: "success",
      title: `Saved "${name}" to Oligo Library`,
      description: `${sequence.length} nt`,
    });
  };

  const copyTsv = (rows: string[][], label: string) => {
    const tsv = rowsToGoogleSheetsTsv(rows);
    void copyToClipboard(tsv, label);
  };

  const saveMarkdownToEln = (title: string, markdown: string, tags: string[]) => {
    createNoteWithContent(title, markdown, tags);
    addToast({
      kind: "success",
      title: "Saved to Mini-ELN",
      description: title,
    });
  };

  const handleUploadTrace = async (
    file: File,
    setter: React.Dispatch<React.SetStateAction<Ab1TraceData | null>>,
  ) => {
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      const parsed = parseTrace(buf, file.name);
      setter(parsed);
      addToast({
        kind: "success",
        title: `Loaded ${file.name}`,
        description: `${parsed.sequence.length} bp · Mean Q${parsed.meanQuality.toFixed(0)}`,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: `Failed to parse ${file.name}`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const tabs: Array<{
    id: WetLabStudioTab;
    label: string;
    Icon: React.FC<{ className?: string }>;
  }> = [
    { id: "editing", label: "Cas13 & Prime Editing", Icon: Scissors },
    { id: "quant", label: "ICE & Amplicon NGS", Icon: BarChart3 },
    { id: "qpcr", label: "qPCR & LAMP", Icon: Dna },
    { id: "structure", label: "3D · Antibody · Viral · RNA", Icon: Box },
    { id: "assays", label: "Assay Studio", Icon: FlaskConical },
  ];

  // ==========================================================================
  // Render
  // ==========================================================================
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-3 sm:p-5 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`flex h-[91vh] w-full max-w-[1400px] flex-col overflow-hidden rounded-xl ${shellBg}`}
      >
        {/* Top Header */}
        <div
          className={`flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3 ${
            isDark ? "border-slate-800 bg-slate-900/90" : "border-slate-200 bg-slate-50"
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-600 to-violet-600 text-white shadow-sm">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="truncate text-sm font-bold tracking-tight">
                pStash Bio-Studio — Cas13 · Prime · ICE/NGS · qPCR/LAMP · 3D · Assays
              </h2>
              <p className={`truncate text-[11px] ${mutedText}`}>
                Active construct:{" "}
                <span className="font-mono font-semibold">
                  {activeConstruct
                    ? `${activeConstruct.name} (${activeConstruct.sequence.length.toLocaleString()} ${
                        activeConstruct.moleculeType === "protein" ? "aa" : "bp"
                      } · ${activeConstruct.moleculeType})`
                    : "None"}
                </span>
                {selection && (
                  <span className="ml-2 font-mono text-indigo-400">
                    Selection: {selection.start + 1}..{selection.end} ({selectionBpLen.toLocaleString()} bp
                    {selectionWraps ? ", wraps origin" : ""})
                  </span>
                )}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close Bio-Studio"
            className={`rounded-lg p-1.5 transition ${
              isDark ? "hover:bg-slate-800 text-slate-400" : "hover:bg-slate-200 text-slate-600"
            }`}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 5-Tab Bar */}
        <div
          className={`flex flex-wrap items-center gap-1.5 border-b px-4 py-2 ${
            isDark ? "border-slate-800 bg-slate-950/80" : "border-slate-200 bg-white"
          }`}
        >
          {tabs.map(({ id, label, Icon }) => {
            const active = activeTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveTab(id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  active
                    ? "bg-indigo-600 text-white shadow-sm"
                    : isDark
                      ? "text-slate-300 hover:bg-slate-800/90"
                      : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {label}
              </button>
            );
          })}
        </div>

        {/* Body Content */}
        <div className="flex-1 overflow-y-auto p-4">
          {/* ================================================================ */}
          {/* TAB 1: CAS13 & PRIME EDITING                                     */}
          {/* ================================================================ */}
          {activeTab === "editing" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-lg border border-slate-600/30 p-0.5">
                  <button
                    type="button"
                    onClick={() => setEditingSubTab("cas13")}
                    className={`rounded-md px-3 py-1 text-xs font-semibold transition ${
                      editingSubTab === "cas13"
                        ? "bg-indigo-600 text-white"
                        : isDark
                          ? "text-slate-300 hover:bg-slate-800"
                          : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    Cas13 RNA-Targeting (CasRx / 13a / 13b)
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingSubTab("prime")}
                    className={`rounded-md px-3 py-1 text-xs font-semibold transition ${
                      editingSubTab === "prime"
                        ? "bg-indigo-600 text-white"
                        : isDark
                          ? "text-slate-300 hover:bg-slate-800"
                          : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    Prime Editing (pegRNA / epegRNA + PE3)
                  </button>
                </div>

                {editingSubTab === "cas13" && cas13Result && cas13Result.guides.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      copyTsv(
                        [
                          [
                            "Enzyme",
                            "Score",
                            "DR_Integrity",
                            "Accessibility",
                            "Seed",
                            "PFS",
                            "Target_mRNA",
                            "Guide_Spacer",
                            "pXR003_Fwd",
                            "pXR003_Rev",
                            "pLentiRNAGuide_Fwd",
                            "pLentiRNAGuide_Rev",
                            "Full_IVT_crRNA",
                          ],
                          ...cas13Result.guides.map((g) => [
                            g.casEnzyme,
                            String(g.onTargetScore),
                            `${g.cas13.drIntegrityScore}%`,
                            `${g.cas13.targetAccessibilityScore}%`,
                            `${g.cas13.seedScore}%`,
                            g.cas13.pfsContext,
                            g.cas13.targetMrna,
                            g.cas13.guideRnaSpacer,
                            g.cas13.pXR003Oligos.forward,
                            g.cas13.pXR003Oligos.reverse,
                            g.cas13.pLentiRNAGuideOligos.forward,
                            g.cas13.pLentiRNAGuideOligos.reverse,
                            g.cas13.fullCrRna,
                          ]),
                        ],
                        "Cas13 guides TSV",
                      )
                    }
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${btnSecondary}`}
                  >
                    <FileSpreadsheet className="h-3.5 w-3.5" />
                    Copy for Google Sheets
                  </button>
                )}
              </div>

              {!activeConstruct || activeConstruct.moleculeType === "protein" ? (
                <div className={`rounded-xl border p-6 text-center text-xs ${cardBg} ${mutedText}`}>
                  Select a DNA or RNA construct in the workbench to design Cas13 or Prime Editing guides.
                </div>
              ) : editingSubTab === "cas13" ? (
                <div className="space-y-4">
                  {/* Controls */}
                  <div className={`grid grid-cols-1 gap-3 rounded-xl border p-3 sm:grid-cols-4 ${cardBg}`}>
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        Cas13 Effector
                      </label>
                      <select
                        value={cas13Enzyme}
                        onChange={(e) => setCas13Enzyme(e.target.value as Cas13EnzymeType)}
                        className={`w-full rounded-md border px-2 py-1.5 text-xs ${inputBg}`}
                      >
                        <option value="RfxCas13d">RfxCas13d (CasRx · 23 nt · PFS-free)</option>
                        <option value="LwaCas13a">LwaCas13a (28 nt · 3&apos; H PFS)</option>
                        <option value="PspCas13b">PspCas13b (30 nt · 5&apos; D / 3&apos; NAN)</option>
                      </select>
                    </div>

                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        Target CDS / Transcript
                      </label>
                      <select
                        value={cas13FeatureName}
                        onChange={(e) => setCas13FeatureName(e.target.value)}
                        className={`w-full rounded-md border px-2 py-1.5 text-xs ${inputBg}`}
                      >
                        <option value="">
                          Auto ({activeConstruct.moleculeType === "RNA" ? "Full RNA" : "Primary CDS sense strand"})
                        </option>
                        {activeConstruct.features
                          .filter((f) => f.type === "CDS" || f.type === "reporter" || f.type === "gene")
                          .map((f) => (
                            <option key={f.id} value={f.name}>
                              {f.name} ({f.strand === -1 ? "−" : "+"} strand)
                            </option>
                          ))}
                      </select>
                    </div>

                    <div className="flex items-end">
                      <label className="inline-flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={cas13ExcludePolyT}
                          onChange={(e) => setCas13ExcludePolyT(e.target.checked)}
                          className="rounded border-slate-500"
                        />
                        Exclude Pol III TTTT terminators
                      </label>
                    </div>

                    <div className="flex flex-col justify-end text-right text-[11px]">
                      <span className={mutedText}>Candidates scanned</span>
                      <span className="font-mono font-bold">
                        {cas13Result?.totalCandidatesScanned.toLocaleString() ?? 0} →{" "}
                        {cas13Result?.guides.length ?? 0} top guides
                      </span>
                    </div>
                  </div>

                  {/* Selected Guide Detail + Oligos + crRNA Arc Fold */}
                  <InlineComputeAlert error={cas13Eval.error ?? selectedCas13CrRnaFoldEval.error} />
                  {selectedCas13Guide && (
                    <div className={`grid grid-cols-1 gap-4 rounded-xl border p-3.5 lg:grid-cols-12 ${cardBg}`}>
                      <div className="space-y-3 lg:col-span-6">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <div className="text-xs font-bold">
                              Selected {selectedCas13Guide.casEnzyme} Guide · Score{" "}
                              <span className="text-emerald-400">{selectedCas13Guide.onTargetScore}</span>
                            </div>
                            <div className={`text-[11px] ${mutedText}`}>
                              Pos {selectedCas13Guide.start + 1}..{selectedCas13Guide.end} · PFS:{" "}
                              {selectedCas13Guide.cas13.pfsContext} · GC {selectedCas13Guide.gcPercent}%
                            </div>
                          </div>
                          {selectedCas13Guide.cas13.hasGQuadruplex && (
                            <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold text-amber-400">
                              GGGG Quadruplex
                            </span>
                          )}
                        </div>

                        <div className="grid grid-cols-3 gap-2">
                          <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                            <div className={`text-[10px] ${mutedText}`}>DR Integrity</div>
                            <div className="font-mono text-sm font-bold text-indigo-400">
                              {selectedCas13Guide.cas13.drIntegrityScore}%
                            </div>
                          </div>
                          <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                            <div className={`text-[10px] ${mutedText}`}>Target Access</div>
                            <div className="font-mono text-sm font-bold text-emerald-400">
                              {selectedCas13Guide.cas13.targetAccessibilityScore}%
                            </div>
                          </div>
                          <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                            <div className={`text-[10px] ${mutedText}`}>Seed Score</div>
                            <div className="font-mono text-sm font-bold text-sky-400">
                              {selectedCas13Guide.cas13.seedScore}%
                            </div>
                          </div>
                        </div>

                        {/* Oligos & Full IVT crRNA */}
                        <div className="space-y-2 text-[11px]">
                          {[
                            {
                              label: "Full-Length IVT / Synthetic crRNA (5'→3')",
                              seq: selectedCas13Guide.cas13.fullCrRna,
                              saveName: `${selectedCas13Guide.casEnzyme}_crRNA_${selectedCas13Guide.start + 1}`,
                            },
                            {
                              label: "pXR003 (BbsI) Forward Oligo",
                              seq: selectedCas13Guide.cas13.pXR003Oligos.forward,
                              saveName: `pXR003_F_${selectedCas13Guide.start + 1}`,
                            },
                            {
                              label: "pXR003 (BbsI) Reverse Oligo",
                              seq: selectedCas13Guide.cas13.pXR003Oligos.reverse,
                              saveName: `pXR003_R_${selectedCas13Guide.start + 1}`,
                            },
                            {
                              label: "pLentiRNAGuide (BsmBI) Forward Oligo",
                              seq: selectedCas13Guide.cas13.pLentiRNAGuideOligos.forward,
                              saveName: `pLentiRNAGuide_F_${selectedCas13Guide.start + 1}`,
                            },
                            {
                              label: "pLentiRNAGuide (BsmBI) Reverse Oligo",
                              seq: selectedCas13Guide.cas13.pLentiRNAGuideOligos.reverse,
                              saveName: `pLentiRNAGuide_R_${selectedCas13Guide.start + 1}`,
                            },
                          ].map((item) => (
                            <div
                              key={item.label}
                              className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 ${
                                isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"
                              }`}
                            >
                              <div className="min-w-0">
                                <div className={`text-[10px] font-medium ${mutedText}`}>{item.label}</div>
                                <div className="truncate font-mono text-[11px]">{item.seq}</div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => void copyToClipboard(item.seq, item.label)}
                                  className={`rounded border p-1 ${btnSecondary}`}
                                  title="Copy sequence"
                                >
                                  <Copy className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => saveOligoToLibrary(item.saveName, item.seq, item.label)}
                                  className={`rounded border p-1 ${btnSecondary}`}
                                  title="Save to Oligo Library"
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div className="lg:col-span-6">
                        {selectedCas13CrRnaFold && (
                          <RnaArcCanvas
                            fold={selectedCas13CrRnaFold}
                            theme={theme}
                            height={215}
                            title="crRNA Direct-Repeat + Spacer Fold"
                          />
                        )}
                      </div>
                    </div>
                  )}

                  {/* Ranked Cas13 Guides Table */}
                  <div className={`overflow-x-auto rounded-xl border ${cardBg}`}>
                    <table className="w-full text-left text-xs">
                      <thead className={`border-b text-[10px] uppercase ${isDark ? "border-slate-800 text-slate-400" : "border-slate-200 text-slate-500"}`}>
                        <tr>
                          <th className="px-3 py-2">Rank</th>
                          <th className="px-3 py-2">Score</th>
                          <th className="px-3 py-2">DR</th>
                          <th className="px-3 py-2">Access</th>
                          <th className="px-3 py-2">Seed</th>
                          <th className="px-3 py-2">PFS</th>
                          <th className="px-3 py-2">Guide RNA Spacer (5&apos;→3&apos;)</th>
                          <th className="px-3 py-2 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/40">
                        {(cas13Result?.guides ?? []).map((g, idx) => {
                          const isSel = selectedCas13Guide?.id === g.id;
                          return (
                            <tr
                              key={g.id}
                              onClick={() => setSelectedCas13Id(g.id)}
                              className={`cursor-pointer transition ${
                                isSel
                                  ? isDark
                                    ? "bg-indigo-950/50"
                                    : "bg-indigo-50"
                                  : isDark
                                    ? "hover:bg-slate-800/50"
                                    : "hover:bg-slate-100/70"
                              }`}
                            >
                              <td className="px-3 py-2 font-mono">#{idx + 1}</td>
                              <td className="px-3 py-2 font-mono font-bold text-emerald-400">
                                {g.onTargetScore}
                              </td>
                              <td className="px-3 py-2 font-mono">{g.cas13.drIntegrityScore}%</td>
                              <td className="px-3 py-2 font-mono">{g.cas13.targetAccessibilityScore}%</td>
                              <td className="px-3 py-2 font-mono">{g.cas13.seedScore}%</td>
                              <td className="px-3 py-2 font-mono text-[11px]">{g.cas13.pfsContext}</td>
                              <td className="px-3 py-2 font-mono text-[11px]">{g.cas13.guideRnaSpacer}</td>
                              <td className="px-3 py-2 text-right">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void copyToClipboard(g.cas13.fullCrRna, "Full IVT crRNA");
                                  }}
                                  className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] ${btnSecondary}`}
                                >
                                  <Copy className="h-3 w-3" />
                                  IVT crRNA
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : (
                /* PRIME EDITING SUB-TAB */
                <div className="space-y-4">
                  <div className={`grid grid-cols-2 gap-3 rounded-xl border p-3 sm:grid-cols-6 ${cardBg}`}>
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        Edit Pos (1-based bp)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={activeConstruct.sequence.length}
                        value={primeEditPos1}
                        onChange={(e) => setPrimeEditPos1(Math.max(1, Number(e.target.value) || 1))}
                        className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                      />
                    </div>
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        Edit Mode
                      </label>
                      <select
                        value={primeMode}
                        onChange={(e) => setPrimeMode(e.target.value as PrimeEditMode)}
                        className={`w-full rounded-md border px-2 py-1.5 text-xs ${inputBg}`}
                      >
                        <option value="substitution">Substitution</option>
                        <option value="insertion">Insertion</option>
                        <option value="deletion">Deletion</option>
                      </select>
                    </div>
                    {primeMode !== "insertion" && (
                      <div>
                        <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                          Ref Length (bp)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={30}
                          value={primeRefLen}
                          onChange={(e) => setPrimeRefLen(Math.max(1, Number(e.target.value) || 1))}
                          className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                        />
                      </div>
                    )}
                    {primeMode !== "deletion" && (
                      <div>
                        <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                          New Sequence (5&apos;→3&apos;)
                        </label>
                        <input
                          type="text"
                          value={primeNewSeq}
                          onChange={(e) => setPrimeNewSeq(e.target.value.toUpperCase())}
                          placeholder="e.g. G or ATCG"
                          className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                        />
                      </div>
                    )}
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        epegRNA 3&apos; Motif
                      </label>
                      <select
                        value={primeMotif}
                        onChange={(e) => setPrimeMotif(e.target.value as EpegMotif)}
                        className={`w-full rounded-md border px-2 py-1.5 text-xs ${inputBg}`}
                      >
                        <option value="tevopreQ1">tevopreQ1 (epegRNA)</option>
                        <option value="mpknot">mpknot (epegRNA)</option>
                        <option value="none">None (standard pegRNA)</option>
                      </select>
                    </div>
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        RTT Homology (nt)
                      </label>
                      <input
                        type="number"
                        min={7}
                        max={20}
                        value={primeRttHomology}
                        onChange={(e) => setPrimeRttHomology(Math.max(7, Math.min(20, Number(e.target.value) || 10)))}
                        className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                      />
                    </div>
                    <div className="col-span-2 flex items-center gap-3 sm:col-span-6">
                      <label className="inline-flex items-center gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={primeUseSpRY}
                          onChange={(e) => setPrimeUseSpRY(e.target.checked)}
                        />
                        Use near-PAMless SpRY-H840A (NRN PAM)
                      </label>
                      <span className={`text-[11px] font-mono ${mutedText}`}>
                        Ref base at {primeEditPos1}:{" "}
                        <strong>
                          {activeConstruct.sequence.slice(
                            Math.max(0, primeEditPos1 - 1),
                            Math.max(0, primeEditPos1 - 1) + Math.max(1, primeRefLen),
                          )}
                        </strong>
                      </span>
                    </div>
                  </div>

                  <InlineComputeAlert error={primeEval.error} />

                  {primeResult?.warnings.map((w, i) => (
                    <div
                      key={i}
                      className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-400"
                    >
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      {w}
                    </div>
                  ))}

                  <div className="space-y-3">
                    {(primeResult?.designs ?? []).map((d, idx) => (
                      <div key={d.id} className={`rounded-xl border p-3.5 space-y-2.5 ${cardBg}`}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="rounded bg-indigo-600 px-2 py-0.5 font-mono text-[11px] font-bold text-white">
                              #{idx + 1} · Score {d.score}
                            </span>
                            <span className="font-mono text-xs font-semibold">
                              {d.casEnzyme} ({d.strand === 1 ? "+" : "−"} strand)
                            </span>
                            <span className={`text-[11px] ${mutedText}`}>
                              Nick→Edit: +{d.nickToEditDistance} bp · PBS {d.pbsLength} nt ({d.pbsTm}°C) · RTT{" "}
                              {d.rttLength} nt · Motif: {d.epegMotif}
                              {d.epegLinker ? ` (linker ${d.epegLinker})` : ""}
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => void copyToClipboard(d.fullPegRna, "Full epegRNA")}
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium ${btnSecondary}`}
                          >
                            <Copy className="h-3 w-3" />
                            Copy Full pegRNA
                          </button>
                        </div>

                        <div className="grid grid-cols-1 gap-2 text-[11px] md:grid-cols-2">
                          <div className={`rounded-lg border p-2 font-mono ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                            <div className={`text-[10px] font-sans font-semibold ${mutedText}`}>
                              Spacer ({d.pam}) &amp; 3&apos; Extension (RTT + PBS)
                            </div>
                            <div className="mt-1">Spacer: <span className="text-indigo-400">{d.spacer}</span></div>
                            <div>PBS: <span className="text-emerald-400">{d.pbsSequence}</span></div>
                            <div className="break-all">RTT: <span className="text-amber-400">{d.rttSequence}</span></div>
                          </div>

                          <div className={`rounded-lg border p-2 font-mono ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                            <div className={`text-[10px] font-sans font-semibold ${mutedText}`}>
                              PE3 Opposite-Strand Nicking Guide (ngRNA)
                            </div>
                            {d.pe3NickGuide ? (
                              <div className="mt-1 space-y-0.5">
                                <div>Spacer: <span className="text-sky-400">{d.pe3NickGuide.spacer}</span> ({d.pe3NickGuide.pam})</div>
                                <div className={mutedText}>
                                  Nick bp {d.pe3NickGuide.nickPosition + 1} · {d.pe3NickGuide.distanceFromPegNick} bp from pegRNA nick
                                </div>
                              </div>
                            ) : (
                              <div className={`mt-1 font-sans ${mutedText}`}>No canonical NGG PE3 nick found 40–100 bp away.</div>
                            )}
                          </div>
                        </div>

                        {/* BsaI Golden Gate Cloning Oligos */}
                        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          {[
                            ["BsaI Spacer Fwd", d.cloningOligos.spacerForward],
                            ["BsaI Spacer Rev", d.cloningOligos.spacerReverse],
                            ["BsaI 3' Ext Fwd", d.cloningOligos.extensionForward],
                            ["BsaI 3' Ext Rev", d.cloningOligos.extensionReverse],
                          ].map(([lbl, seq]) => (
                            <div
                              key={lbl}
                              className={`flex items-center justify-between gap-2 rounded border px-2 py-1 font-mono text-[10px] ${
                                isDark ? "border-slate-800 bg-slate-950/60" : "border-slate-200 bg-white"
                              }`}
                            >
                              <span className="truncate">
                                <strong className={mutedText}>{lbl}:</strong> {seq}
                              </span>
                              <div className="flex shrink-0 gap-1">
                                <button
                                  type="button"
                                  onClick={() => void copyToClipboard(seq, lbl)}
                                  className={`rounded border p-0.5 ${btnSecondary}`}
                                  title="Copy oligo"
                                >
                                  <Copy className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => saveOligoToLibrary(`PE_${idx + 1}_${lbl}`, seq, `Prime Editing bp ${primeEditPos1}`)}
                                  className={`rounded border p-0.5 ${btnSecondary}`}
                                  title="Save to Oligo Library"
                                >
                                  <Plus className="h-3 w-3" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>

                        {d.warnings.length > 0 && (
                          <div className="text-[11px] text-amber-400">
                            {d.warnings.join(" · ")}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ================================================================ */}
          {/* TAB 2: ICE & AMPLICON NGS                                        */}
          {/* ================================================================ */}
          {activeTab === "quant" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-lg border border-slate-600/30 p-0.5">
                  <button
                    type="button"
                    onClick={() => setQuantSubTab("ice")}
                    className={`rounded-md px-3 py-1 text-xs font-semibold transition ${
                      quantSubTab === "ice"
                        ? "bg-indigo-600 text-white"
                        : isDark
                          ? "text-slate-300 hover:bg-slate-800"
                          : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    Sanger ICE NNLS Deconvolution (.ab1)
                  </button>
                  <button
                    type="button"
                    onClick={() => setQuantSubTab("ngs")}
                    className={`rounded-md px-3 py-1 text-xs font-semibold transition ${
                      quantSubTab === "ngs"
                        ? "bg-indigo-600 text-white"
                        : isDark
                          ? "text-slate-300 hover:bg-slate-800"
                          : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    Amplicon NGS Quantifier (.fastq)
                  </button>
                </div>

                {quantSubTab === "ice" ? (
                  <button
                    type="button"
                    onClick={() => {
                      const demo = buildSyntheticIceDemoTraces();
                      setIceControlTrace(demo.control);
                      setIceEditedTrace(demo.edited);
                      setIceSpacer(demo.spacer);
                      setIceHdrSeq(demo.hdr);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${btnSecondary}`}
                  >
                    <Sparkles className="h-3.5 w-3.5 text-indigo-400" />
                    Load Demo Synthetic Traces
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setNgsRef(DEMO_NGS_REF);
                      setNgsSpacer(DEMO_NGS_SPACER);
                      setNgsHdr(DEMO_NGS_HDR);
                      setNgsFastqText(buildDemoFastq());
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium ${btnSecondary}`}
                  >
                    <Sparkles className="h-3.5 w-3.5 text-indigo-400" />
                    Load Demo FASTQ
                  </button>
                )}
              </div>

              {quantSubTab === "ice" ? (
                <div className="space-y-4">
                  <div className={`grid grid-cols-1 gap-3 rounded-xl border p-3.5 md:grid-cols-4 ${cardBg}`}>
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        1. Control (WT) Trace (.ab1 / .scf / .ztr)
                      </label>
                      <label className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed px-3 py-2 text-xs ${btnSecondary}`}>
                        <Upload className="h-3.5 w-3.5" />
                        <span className="truncate">
                          {iceControlTrace ? iceControlTrace.fileName : "Upload Control .ab1"}
                        </span>
                        <input
                          type="file"
                          accept=".ab1,.abi,.scf,.ztr"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void handleUploadTrace(f, setIceControlTrace);
                            e.target.value = "";
                          }}
                        />
                      </label>
                    </div>

                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        2. Edited Sample Trace (.ab1)
                      </label>
                      <label className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-dashed px-3 py-2 text-xs ${btnSecondary}`}>
                        <Upload className="h-3.5 w-3.5" />
                        <span className="truncate">
                          {iceEditedTrace ? iceEditedTrace.fileName : "Upload Edited .ab1"}
                        </span>
                        <input
                          type="file"
                          accept=".ab1,.abi,.scf,.ztr"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void handleUploadTrace(f, setIceEditedTrace);
                            e.target.value = "";
                          }}
                        />
                      </label>
                    </div>

                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        3. Guide Spacer (20 nt)
                      </label>
                      <input
                        type="text"
                        value={iceSpacer}
                        onChange={(e) => setIceSpacer(e.target.value.toUpperCase())}
                        className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                      />
                    </div>

                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        Optional HDR Sequence / Max Indel (±{iceMaxIndel} bp)
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={iceHdrSeq}
                          onChange={(e) => setIceHdrSeq(e.target.value.toUpperCase())}
                          placeholder="Optional HDR template"
                          className={`min-w-0 flex-1 rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                        />
                        <input
                          type="number"
                          min={5}
                          max={20}
                          value={iceMaxIndel}
                          onChange={(e) => setIceMaxIndel(Math.max(5, Math.min(20, Number(e.target.value) || 15)))}
                          className={`w-14 rounded-md border px-1.5 py-1.5 font-mono text-xs ${inputBg}`}
                        />
                      </div>
                    </div>
                  </div>

                  {iceEval.error ? (
                    <InlineComputeAlert error={iceEval.error} />
                  ) : !iceResult ? (
                    <div className={`rounded-xl border p-8 text-center text-xs ${cardBg} ${mutedText}`}>
                      Upload wild-type control &amp; edited <code>.ab1</code> chromatograms — or click{" "}
                      <strong>Load Demo Synthetic Traces</strong> above — to run Synthego ICE NNLS indel deconvolution.
                    </div>
                  ) : !iceResult.ok ? (
                    <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-4 text-xs text-rose-400">
                      {iceResult.warnings.join(" ")}
                    </div>
                  ) : (
                    <div className="space-y-4">
                      {/* KPI Cards */}
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[11px] ${mutedText}`}>Editing Efficiency</div>
                          <div className="mt-1 font-mono text-2xl font-bold text-indigo-400">
                            {iceResult.editingEfficiencyPct}%
                          </div>
                        </div>
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[11px] ${mutedText}`}>Knockout (KO) Score</div>
                          <div className="mt-1 font-mono text-2xl font-bold text-emerald-400">
                            {iceResult.knockoutScorePct}%
                          </div>
                        </div>
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[11px] ${mutedText}`}>HDR Efficiency</div>
                          <div className="mt-1 font-mono text-2xl font-bold text-sky-400">
                            {iceResult.hdrEfficiencyPct}%
                          </div>
                        </div>
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[11px] ${mutedText}`}>Model Fit R²</div>
                          <div className="mt-1 font-mono text-2xl font-bold text-amber-400">
                            {iceResult.rSquared.toFixed(3)}
                          </div>
                        </div>
                      </div>

                      {/* Indel Distribution Bar Chart */}
                      <div className={`rounded-xl border p-4 space-y-3 ${cardBg}`}>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="text-xs font-bold">
                            Indel Contribution Spectrum (Cut at Control bp {iceResult.guideCutIndexControl + 1})
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                copyTsv(
                                  [
                                    ["Allele", "Percent", "Frameshift"],
                                    ...iceResult.contributions.map((c) => [
                                      c.label,
                                      String(c.percent),
                                      c.isFrameshift ? "Yes" : "No",
                                    ]),
                                  ],
                                  "ICE deconvolution TSV",
                                )
                              }
                              className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                            >
                              <FileSpreadsheet className="h-3 w-3" />
                              Copy TSV
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                saveMarkdownToEln(
                                  `ICE Deconvolution — ${iceEditedTrace?.fileName ?? "Sample"}`,
                                  `### Sanger ICE Editing Report\n- **Editing Efficiency:** ${iceResult.editingEfficiencyPct}%\n- **Knockout Score:** ${iceResult.knockoutScorePct}%\n- **HDR Efficiency:** ${iceResult.hdrEfficiencyPct}%\n- **Model R²:** ${iceResult.rSquared}\n\n| Allele | % | Frameshift |\n|---|---|---|\n${iceResult.contributions
                                    .map((c) => `| ${c.label} | ${c.percent}% | ${c.isFrameshift ? "Yes" : "No"} |`)
                                    .join("\n")}`,
                                  ["crispr", "ice", "sanger"],
                                )
                              }
                              className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                            >
                              <BookOpen className="h-3 w-3" />
                              Save to ELN
                            </button>
                          </div>
                        </div>

                        <div className="space-y-2">
                          {iceResult.contributions.map((c) => (
                            <div key={String(c.indelSize)} className="flex items-center gap-3 text-xs">
                              <div className="w-28 shrink-0 font-mono text-[11px] font-semibold">
                                {c.label}
                              </div>
                              <div className={`h-5 flex-1 overflow-hidden rounded-md ${isDark ? "bg-slate-800" : "bg-slate-200"}`}>
                                <div
                                  className={`h-full rounded-md transition-all ${
                                    c.indelSize === 0
                                      ? "bg-slate-500"
                                      : c.indelSize === "HDR"
                                        ? "bg-sky-500"
                                        : c.isFrameshift
                                          ? "bg-emerald-500"
                                          : "bg-amber-500"
                                  }`}
                                  style={{ width: `${Math.max(2, Math.min(100, c.percent))}%` }}
                                />
                              </div>
                              <div className="w-24 shrink-0 text-right font-mono text-[11px]">
                                <strong>{c.percent.toFixed(1)}%</strong>{" "}
                                {c.isFrameshift && (
                                  <span className="text-[10px] text-emerald-400">KO</span>
                                )}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                /* AMPLICON NGS SUB-TAB */
                <div className="space-y-4">
                  <div className={`grid grid-cols-1 gap-3 rounded-xl border p-3.5 lg:grid-cols-2 ${cardBg}`}>
                    <div className="space-y-2">
                      <div>
                        <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                          Reference Amplicon (5&apos;→3&apos;)
                        </label>
                        <input
                          type="text"
                          value={ngsRef}
                          onChange={(e) => setNgsRef(e.target.value.toUpperCase())}
                          className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                            Guide Spacer (20 nt)
                          </label>
                          <input
                            type="text"
                            value={ngsSpacer}
                            onChange={(e) => setNgsSpacer(e.target.value.toUpperCase())}
                            className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                          />
                        </div>
                        <div>
                          <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                            Optional HDR Amplicon
                          </label>
                          <input
                            type="text"
                            value={ngsHdr}
                            onChange={(e) => setNgsHdr(e.target.value.toUpperCase())}
                            className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                          />
                        </div>
                      </div>
                    </div>

                    <div>
                      <div className="mb-1 flex items-center justify-between">
                        <label className={`text-[11px] font-semibold ${mutedText}`}>
                          FASTQ / FASTA Amplicon Reads
                        </label>
                        <label className="cursor-pointer text-[11px] font-semibold text-indigo-400 hover:underline">
                          Upload .fastq
                          <input
                            type="file"
                            accept=".fastq,.fq,.fasta,.fa,.txt"
                            className="hidden"
                            onChange={async (e) => {
                              const f = e.target.files?.[0];
                              e.target.value = "";
                              if (!f) return;
                              try {
                                const text = await f.text();
                                setNgsFastqText(text);
                                addToast({
                                  kind: "success",
                                  title: `Loaded ${f.name}`,
                                  description: `${text.length.toLocaleString()} characters`,
                                });
                              } catch (err) {
                                addToast({
                                  kind: "error",
                                  title: `Failed to read ${f.name}`,
                                  description: err instanceof Error ? err.message : String(err),
                                });
                              }
                            }}
                          />
                        </label>
                      </div>
                      <textarea
                        rows={4}
                        value={ngsFastqText}
                        onChange={(e) => setNgsFastqText(e.target.value)}
                        className={`w-full rounded-md border p-2 font-mono text-[10px] ${inputBg}`}
                      />
                    </div>
                  </div>

                  <InlineComputeAlert error={ngsEval.error} />

                  {ngsResult && (
                    <div className="space-y-4">
                      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[10px] ${mutedText}`}>Aligned Reads</div>
                          <div className="mt-1 font-mono text-lg font-bold">
                            {ngsResult.alignedReads} / {ngsResult.totalReads}
                          </div>
                        </div>
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[10px] ${mutedText}`}>Unmodified (WT)</div>
                          <div className="mt-1 font-mono text-lg font-bold text-slate-400">
                            {ngsResult.unmodifiedPct}%
                          </div>
                        </div>
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[10px] ${mutedText}`}>NHEJ Edited</div>
                          <div className="mt-1 font-mono text-lg font-bold text-indigo-400">
                            {ngsResult.nhejPct}%
                          </div>
                        </div>
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[10px] ${mutedText}`}>HDR Knock-in</div>
                          <div className="mt-1 font-mono text-lg font-bold text-sky-400">
                            {ngsResult.hdrPct}%
                          </div>
                        </div>
                        <div className={`rounded-xl border p-3 ${cardBg}`}>
                          <div className={`text-[10px] ${mutedText}`}>Frameshift Indels</div>
                          <div className="mt-1 font-mono text-lg font-bold text-emerald-400">
                            {ngsResult.frameshiftPct}%
                          </div>
                        </div>
                      </div>

                      {/* Per-Position Base Editing Frequency Table */}
                      <div className={`overflow-x-auto rounded-xl border p-3 ${cardBg}`}>
                        <div className="mb-2 flex items-center justify-between">
                          <div className="text-xs font-bold">
                            Per-Position Base-Editing Frequency Table (Spacer nt 1–{ngsResult.spacerBaseFrequencies.length})
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              copyTsv(
                                [
                                  ["Pos", "Ref", "A%", "C%", "G%", "T%", "Del%"],
                                  ...ngsResult.spacerBaseFrequencies.map((r) => [
                                    String(r.position1Based),
                                    r.refBase,
                                    String(r.A),
                                    String(r.C),
                                    String(r.G),
                                    String(r.T),
                                    String(r.del),
                                  ]),
                                ],
                                "Amplicon NGS base-editing table",
                              )
                            }
                            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] ${btnSecondary}`}
                          >
                            <FileSpreadsheet className="h-3 w-3" />
                            Copy TSV
                          </button>
                        </div>
                        <table className="w-full text-center font-mono text-[10px]">
                          <thead>
                            <tr className={mutedText}>
                              <th className="px-1 py-1 text-left">Base</th>
                              {ngsResult.spacerBaseFrequencies.map((p) => (
                                <th key={p.position1Based} className="px-1 py-1">
                                  <div>{p.position1Based}</div>
                                  <div className="text-indigo-400">{p.refBase}</div>
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {(["A", "C", "G", "T", "del"] as const).map((rowKey) => (
                              <tr key={rowKey}>
                                <td className="px-1 py-1 text-left font-bold uppercase">{rowKey}</td>
                                {ngsResult.spacerBaseFrequencies.map((p) => {
                                  const val = p[rowKey];
                                  const isEdited = rowKey !== p.refBase && val >= 2;
                                  return (
                                    <td
                                      key={p.position1Based}
                                      className="rounded px-1 py-1"
                                      style={{
                                        backgroundColor: isEdited
                                          ? `rgba(245, 158, 11, ${Math.min(0.65, val / 100 + 0.12)})`
                                          : rowKey === p.refBase && val > 50
                                            ? isDark
                                              ? "rgba(99, 102, 241, 0.2)"
                                              : "rgba(99, 102, 241, 0.1)"
                                            : undefined,
                                      }}
                                    >
                                      {val > 0 ? val.toFixed(0) : "·"}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {/* Top Alleles Table */}
                      <div className={`overflow-x-auto rounded-xl border ${cardBg}`}>
                        <table className="w-full text-left text-xs">
                          <thead className={`border-b text-[10px] uppercase ${isDark ? "border-slate-800 text-slate-400" : "border-slate-200 text-slate-500"}`}>
                            <tr>
                              <th className="px-3 py-2">Quantification Window Allele</th>
                              <th className="px-3 py-2">Class</th>
                              <th className="px-3 py-2 text-right">Reads</th>
                              <th className="px-3 py-2 text-right">Percent</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/40 font-mono text-[11px]">
                            {ngsResult.topAlleles.map((a, idx) => (
                              <tr key={idx}>
                                <td className="px-3 py-1.5">{a.sequence}</td>
                                <td className="px-3 py-1.5">
                                  <span
                                    className={`rounded px-1.5 py-0.5 font-sans text-[10px] font-semibold ${
                                      a.classification === "unmodified"
                                        ? "bg-slate-600/30 text-slate-300"
                                        : a.classification === "hdr"
                                          ? "bg-sky-500/20 text-sky-400"
                                          : a.classification === "nhej_indel"
                                            ? "bg-emerald-500/20 text-emerald-400"
                                            : "bg-amber-500/20 text-amber-400"
                                    }`}
                                  >
                                    {a.classification}
                                  </span>
                                </td>
                                <td className="px-3 py-1.5 text-right">{a.readCount}</td>
                                <td className="px-3 py-1.5 text-right font-bold">{a.percent.toFixed(1)}%</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ================================================================ */}
          {/* TAB 3: qPCR & LAMP                                               */}
          {/* ================================================================ */}
          {activeTab === "qpcr" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex rounded-lg border border-slate-600/30 p-0.5">
                  <button
                    type="button"
                    onClick={() => setQpcrSubTab("taqman")}
                    className={`rounded-md px-3 py-1 text-xs font-semibold transition ${
                      qpcrSubTab === "taqman"
                        ? "bg-indigo-600 text-white"
                        : isDark
                          ? "text-slate-300 hover:bg-slate-800"
                          : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    TaqMan qPCR Hydrolysis Assays ({qpcrAssays.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setQpcrSubTab("lamp")}
                    className={`rounded-md px-3 py-1 text-xs font-semibold transition ${
                      qpcrSubTab === "lamp"
                        ? "bg-indigo-600 text-white"
                        : isDark
                          ? "text-slate-300 hover:bg-slate-800"
                          : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    6-Primer Isothermal LAMP ({lampSets.length})
                  </button>
                </div>

                {selection && (
                  <label className="inline-flex items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={qpcrUseSelection}
                      onChange={(e) => setQpcrUseSelection(e.target.checked)}
                    />
                    Restrict to active selection ({selection.start + 1}..{selection.end})
                  </label>
                )}
              </div>

              {!activeConstruct || activeConstruct.moleculeType === "protein" ? (
                <div className={`rounded-xl border p-6 text-center text-xs ${cardBg} ${mutedText}`}>
                  Select a DNA or RNA construct to design qPCR TaqMan or 6-primer LAMP assays.
                </div>
              ) : qpcrSubTab === "taqman" ? (
                <div className="space-y-4">
                  <div className={`grid grid-cols-2 gap-3 rounded-xl border p-3 sm:grid-cols-5 ${cardBg}`}>
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        Min Amplicon (bp)
                      </label>
                      <input
                        type="number"
                        value={qpcrMinAmp}
                        onChange={(e) => setQpcrMinAmp(Math.max(55, Number(e.target.value) || 75))}
                        className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                      />
                    </div>
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        Max Amplicon (bp)
                      </label>
                      <input
                        type="number"
                        value={qpcrMaxAmp}
                        onChange={(e) => setQpcrMaxAmp(Math.max(qpcrMinAmp + 10, Number(e.target.value) || 150))}
                        className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                      />
                    </div>
                    <div>
                      <label className={`mb-1 block text-[11px] font-semibold ${mutedText}`}>
                        Primer Target Tm (°C)
                      </label>
                      <input
                        type="number"
                        value={qpcrTargetTm}
                        onChange={(e) => setQpcrTargetTm(Number(e.target.value) || 60)}
                        className={`w-full rounded-md border px-2 py-1.5 font-mono text-xs ${inputBg}`}
                      />
                    </div>
                    <div className="col-span-2 flex flex-wrap items-end gap-3">
                      <label className="inline-flex items-center gap-1.5 text-xs">
                        <input
                          type="checkbox"
                          checked={qpcrSpanExon}
                          onChange={(e) => setQpcrSpanExon(e.target.checked)}
                        />
                        Span Exon Junction
                      </label>
                      {qpcrSpanExon && (
                        <input
                          type="number"
                          min={1}
                          max={activeConstruct.sequence.length}
                          value={qpcrExonBp1}
                          onChange={(e) => setQpcrExonBp1(Math.max(1, Number(e.target.value) || 1))}
                          className={`w-24 rounded-md border px-2 py-1 font-mono text-xs ${inputBg}`}
                          aria-label="Exon junction bp"
                        />
                      )}
                    </div>
                  </div>

                  <InlineComputeAlert error={qpcrEval.error} />
                  {qpcrAssays.length === 0 ? (
                    <div className={`rounded-xl border p-6 text-center text-xs ${cardBg} ${mutedText}`}>
                      No TaqMan assays matched these Tm/GC bounds in this window. Try broadening amplicon range or disabling selection restriction.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {qpcrAssays.map((a, idx) => (
                        <div key={a.id} className={`rounded-xl border p-3.5 space-y-2.5 ${cardBg}`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="rounded bg-indigo-600 px-2 py-0.5 font-mono text-[11px] font-bold text-white">
                                Assay #{idx + 1} · Score {a.score}
                              </span>
                              <span className="font-mono text-xs">
                                Amplicon: <strong>{a.ampliconLength} bp</strong> ({a.forward.start + 1}..{a.reverse.end})
                              </span>
                              <span className="font-mono text-[11px] text-emerald-400">
                                Probe ΔTm +{(a.probe.tm - (a.forward.tm + a.reverse.tm) / 2).toFixed(1)}°C
                              </span>
                              {a.spansExonJunction && (
                                <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-400">
                                  Spans Exon Junction
                                </span>
                              )}
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                copyTsv(
                                  [
                                    ["Role", "Sequence_5_to_3", "Tm_C", "GC_pct", "Start", "End"],
                                    ["Forward", a.forward.sequence, String(a.forward.tm), String(a.forward.gcPercent), String(a.forward.start + 1), String(a.forward.end)],
                                    ["Reverse", a.reverse.sequence, String(a.reverse.tm), String(a.reverse.gcPercent), String(a.reverse.start + 1), String(a.reverse.end)],
                                    ["TaqMan Probe (5'FAM-3'BHQ1)", a.probe.sequence, String(a.probe.tm), String(a.probe.gcPercent), String(a.probe.start + 1), String(a.probe.end)],
                                  ],
                                  `TaqMan Assay #${idx + 1}`,
                                )
                              }
                              className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                            >
                              <FileSpreadsheet className="h-3 w-3" />
                              Copy Assay TSV
                            </button>
                          </div>

                          <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                            {[
                              { label: "Forward Primer (+)", spec: a.forward, accent: "text-indigo-400" },
                              { label: "Reverse Primer (−)", spec: a.reverse, accent: "text-sky-400" },
                              { label: "Hydrolysis Probe (FAM)", spec: a.probe, accent: "text-emerald-400" },
                            ].map(({ label, spec, accent }) => (
                              <div
                                key={label}
                                className={`rounded-lg border p-2.5 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}
                              >
                                <div className="flex items-center justify-between">
                                  <span className={`text-[10px] font-semibold ${accent}`}>{label}</span>
                                  <div className="flex gap-1">
                                    <button
                                      type="button"
                                      onClick={() => void copyToClipboard(spec.sequence, label)}
                                      className={`rounded border p-0.5 ${btnSecondary}`}
                                    >
                                      <Copy className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => saveOligoToLibrary(`qPCR_${idx + 1}_${label.split(" ")[0]}`, spec.sequence, `Tm ${spec.tm}°C`)}
                                      className={`rounded border p-0.5 ${btnSecondary}`}
                                    >
                                      <Plus className="h-3 w-3" />
                                    </button>
                                  </div>
                                </div>
                                <div className="mt-1 break-all font-mono text-[11px]">{spec.sequence}</div>
                                <div className={`mt-1 font-mono text-[10px] ${mutedText}`}>
                                  {spec.sequence.length} nt · Tm {spec.tm}°C · GC {spec.gcPercent}%
                                </div>
                              </div>
                            ))}
                          </div>

                          {a.warnings.length > 0 && (
                            <div className="text-[11px] text-amber-400">{a.warnings.join(" · ")}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                /* LAMP 6-PRIMER SETS */
                <div className="space-y-3">
                  <InlineComputeAlert error={lampEval.error} />
                  {lampSets.length === 0 ? (
                    <div className={`rounded-xl border p-6 text-center text-xs ${cardBg} ${mutedText}`}>
                      Target window must be at least 210 bp for canonical 6-primer LAMP design.
                    </div>
                  ) : (
                    lampSets.map((set, idx) => {
                      const rows: Array<[string, string, string]> = [
                        ["F3 (Outer Fwd)", set.f3.sequence, `Tm ${set.f3.tm}°C · GC ${set.f3.gcPercent}%`],
                        ["B3 (Outer Rev)", set.b3.sequence, `Tm ${set.b3.tm}°C · GC ${set.b3.gcPercent}%`],
                        ["FIP (F1c + F2)", set.fipSequence, `${set.fipSequence.length} nt · F1c ${set.f1c.tm}°C / F2 ${set.f2.tm}°C`],
                        ["BIP (B1c + B2)", set.bipSequence, `${set.bipSequence.length} nt · B1c ${set.b1c.tm}°C / B2 ${set.b2.tm}°C`],
                        ...(set.loopF ? [["LoopF", set.loopF.sequence, `Tm ${set.loopF.tm}°C · GC ${set.loopF.gcPercent}%`] as [string, string, string]] : []),
                        ...(set.loopB ? [["LoopB", set.loopB.sequence, `Tm ${set.loopB.tm}°C · GC ${set.loopB.gcPercent}%`] as [string, string, string]] : []),
                      ];
                      return (
                        <div key={set.id} className={`rounded-xl border p-3.5 space-y-2.5 ${cardBg}`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="rounded bg-indigo-600 px-2 py-0.5 font-mono text-[11px] font-bold text-white">
                                LAMP Set #{idx + 1} · Score {set.score}
                              </span>
                              <span className={`font-mono text-xs ${mutedText}`}>
                                Region {set.f3.start + 1}..{set.b3.end} ({set.ampliconLength} bp)
                              </span>
                            </div>
                            <button
                              type="button"
                              onClick={() =>
                                copyTsv(
                                  [["Primer", "Sequence", "Metrics"], ...rows],
                                  `LAMP Set #${idx + 1} TSV`,
                                )
                              }
                              className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                            >
                              <FileSpreadsheet className="h-3 w-3" />
                              Copy All 6 Primers TSV
                            </button>
                          </div>

                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                            {rows.map(([name, seq, meta]) => (
                              <div
                                key={name}
                                className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}
                              >
                                <div className="flex items-center justify-between">
                                  <span className="text-[10px] font-bold text-indigo-400">{name}</span>
                                  <div className="flex gap-1">
                                    <button
                                      type="button"
                                      onClick={() => void copyToClipboard(seq, name)}
                                      className={`rounded border p-0.5 ${btnSecondary}`}
                                    >
                                      <Copy className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => saveOligoToLibrary(`LAMP_${idx + 1}_${name.split(" ")[0]}`, seq, meta)}
                                      className={`rounded border p-0.5 ${btnSecondary}`}
                                    >
                                      <Plus className="h-3 w-3" />
                                    </button>
                                  </div>
                                </div>
                                <div className="mt-1 break-all font-mono text-[10px]">{seq}</div>
                                <div className={`mt-0.5 font-mono text-[9.5px] ${mutedText}`}>{meta}</div>
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          )}

          {/* ================================================================ */}
          {/* TAB 4: 3D · ANTIBODY · VIRAL · RNA                               */}
          {/* ================================================================ */}
          {activeTab === "structure" && (
            <div className="space-y-4">
              <div className="inline-flex flex-wrap rounded-lg border border-slate-600/30 p-0.5">
                {(
                  [
                    ["3d_ab", "3D Structure & Antibody IMGT Scanner"],
                    ["viral", "AAV / Lentivirus Packaging QC"],
                    ["rna_ivt", "RNA MFE Folding & mRNA IVT Uridine Depletion"],
                  ] as Array<["3d_ab" | "viral" | "rna_ivt", string]>
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setStructureSubTab(id)}
                    className={`rounded-md px-3 py-1 text-xs font-semibold transition ${
                      structureSubTab === id
                        ? "bg-indigo-600 text-white"
                        : isDark
                          ? "text-slate-300 hover:bg-slate-800"
                          : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {structureSubTab === "3d_ab" && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  {/* Left: Interactive 3D Protein Viewer */}
                  <div className="space-y-2 lg:col-span-6">
                    <Protein3DViewer
                      theme={theme}
                      highlightResidues1Based={highlightedResidues3D}
                      onStructureChange={(summary) => {
                        setLoaded3dStructure(summary);
                        setSelected3dResidue(null);
                      }}
                      onSelectResidue={(res, meta) => {
                        setSelected3dResidue({
                          resSeq: res,
                          aa1: meta?.aa1,
                          resName: meta?.resName,
                          chain: meta?.chain,
                        });
                        addToast({
                          kind: "info",
                          title: `Selected 3D Residue #${res}${meta?.aa1 ? ` (${meta.aa1})` : ""}`,
                          description: "Highlighted on Cα backbone ribbon",
                        });
                      }}
                      height={380}
                    />
                    {selected3dResidue !== null && (
                      <div className={`rounded-lg border px-3 py-1.5 text-xs ${cardBg}`}>
                        Clicked 3D residue:{" "}
                        <strong className="font-mono text-indigo-400">
                          {selected3dResidue.resName
                            ? `${selected3dResidue.resName} ${selected3dResidue.resSeq}${
                                selected3dResidue.aa1 ? ` (${selected3dResidue.aa1})` : ""
                              }${selected3dResidue.chain ? ` · Chain ${selected3dResidue.chain}` : ""}`
                            : `aa ${selected3dResidue.resSeq}`}
                        </strong>
                        {structureMatchesAntibody && antibodyInput[selected3dResidue.resSeq - 1] && (
                          <span className={`ml-2 font-mono text-[11px] ${mutedText}`}>
                            · Antibody seq pos {selected3dResidue.resSeq} ({antibodyInput[selected3dResidue.resSeq - 1]})
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Right: Antibody IMGT CDR & Liability Scanner */}
                  <div className={`space-y-3 rounded-xl border p-3.5 lg:col-span-6 ${cardBg}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Microscope className="h-4 w-4 text-indigo-400" />
                        <span className="text-xs font-bold">
                          Antibody IMGT CDR &amp; Developability Scanner
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1">
                        <button
                          type="button"
                          onClick={() => setAntibodyInput(extractPrimaryProteinFromConstruct(activeConstruct))}
                          className={`rounded border px-2 py-0.5 text-[10px] font-medium ${btnSecondary}`}
                        >
                          From Active CDS
                        </button>
                        <button
                          type="button"
                          onClick={() => setAntibodyInput(DEMO_TRASTUZUMAB_VH)}
                          className={`rounded border px-2 py-0.5 text-[10px] font-medium ${btnSecondary}`}
                        >
                          Demo VH
                        </button>
                        <button
                          type="button"
                          onClick={() => setAntibodyInput(DEMO_VHH_NANOBODY)}
                          className={`rounded border px-2 py-0.5 text-[10px] font-medium ${btnSecondary}`}
                        >
                          Demo VHH
                        </button>
                      </div>
                    </div>

                    <textarea
                      rows={3}
                      value={antibodyInput}
                      onChange={(e) => setAntibodyInput(e.target.value.toUpperCase())}
                      placeholder="Paste VH, VL, or VHH amino acid sequence..."
                      className={`w-full rounded-md border p-2 font-mono text-[11px] ${inputBg}`}
                    />

                    <InlineComputeAlert error={antibodyEval.error} />
                    {antibodyResult && (
                    <>
                    {/* Summary & Developability Score */}
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-3 py-2">
                      <div className="text-xs">
                        <span className="mr-2 rounded bg-indigo-600 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                          {antibodyResult.chainType}
                        </span>
                        <span>{antibodyResult.summary}</span>
                      </div>
                      <div className="font-mono text-sm font-bold text-emerald-400">
                        {antibodyResult.developabilityScore}/100
                      </div>
                    </div>

                    {/* IMGT Region Strip */}
                    {antibodyResult.regions.length > 0 && (
                      <div className="space-y-1.5">
                        <div className={`text-[10px] font-semibold uppercase ${mutedText}`}>
                          IMGT Regions (FR1–4 · CDR1–3)
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {antibodyResult.regions.map((r) => {
                            const isCdr = r.name.startsWith("CDR");
                            return (
                              <div
                                key={r.name}
                                className={`rounded-md border px-2 py-1 font-mono text-[10px] ${
                                  isCdr
                                    ? "border-pink-500/50 bg-pink-500/15 text-pink-300"
                                    : isDark
                                      ? "border-slate-700 bg-slate-950/70 text-slate-300"
                                      : "border-slate-300 bg-white text-slate-700"
                                }`}
                              >
                                <span className="font-sans font-bold mr-1">{r.name}:</span>
                                {r.sequence}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}

                    {/* Liabilities Table */}
                    <div className="space-y-1.5">
                      <div className={`text-[10px] font-semibold uppercase ${mutedText}`}>
                        Developability Liabilities ({antibodyResult.liabilities.length}) —{" "}
                        {structureMatchesAntibody
                          ? "click to highlight in 3D"
                          : "load matching antibody PDB to map onto 3D"}
                      </div>
                      {antibodyResult.liabilities.length === 0 ? (
                        <div className="flex items-center gap-1.5 text-xs text-emerald-400">
                          <CheckCircle2 className="h-4 w-4" />
                          No canonical chemical/aggregation liabilities detected.
                        </div>
                      ) : (
                        <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                          {antibodyResult.liabilities.map((l, idx) => (
                            <button
                              key={`${l.id}-${idx}`}
                              type="button"
                              onClick={() => {
                                if (!structureMatchesAntibody) {
                                  addToast({
                                    kind: "info",
                                    title: "3D model does not match antibody sequence",
                                    description:
                                      "Fetch or drop a .pdb structure matching this antibody sequence to highlight liability residues in 3D.",
                                  });
                                  return;
                                }
                                setSelected3dResidue({ resSeq: l.residueStart1 });
                              }}
                              className={`w-full rounded-lg border p-2 text-left text-[11px] transition ${
                                isDark
                                  ? "border-slate-800 bg-slate-950/70 hover:border-pink-500/50"
                                  : "border-slate-200 bg-white hover:border-pink-400"
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-mono font-bold">
                                  aa {l.residueStart1} · {l.motif} ({l.region})
                                </span>
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[9.5px] font-bold uppercase ${
                                    l.severity === "high"
                                      ? "bg-rose-500/20 text-rose-400"
                                      : l.severity === "medium"
                                        ? "bg-amber-500/20 text-amber-400"
                                        : "bg-sky-500/20 text-sky-400"
                                  }`}
                                >
                                  {l.severity} · {l.kind}
                                </span>
                              </div>
                              <div className={`mt-0.5 ${mutedText}`}>{l.message}</div>
                              <div className="mt-0.5 text-[10px] text-indigo-400">
                                Hint: {l.remediationHint}
                              </div>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    </>
                    )}
                  </div>
                </div>
              )}

              {structureSubTab === "viral" && (
                <div className={`space-y-4 rounded-xl border p-4 ${cardBg}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <ShieldAlert className="h-4 w-4 text-indigo-400" />
                      <span className="text-xs font-bold">
                        AAV (4.7 kb) &amp; Lentivirus (9.5 kb) Packaging QC Gauge
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {(
                        [
                          ["active", "Active Construct"],
                          ["demo_aav", "Preview AAV Over-Cap"],
                          ["demo_lenti", "Preview Lenti + polyA"],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setViralDemoMode(id)}
                          className={`rounded-md border px-2 py-1 text-[11px] font-medium ${
                            viralDemoMode === id
                              ? "border-indigo-500 bg-indigo-600 text-white"
                              : btnSecondary
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <InlineComputeAlert error={viralQcEval.error} />
                  {viralQc && viralQc.status === "not_applicable" ? (
                    <div className={`rounded-lg border p-5 text-center text-xs ${isDark ? "border-slate-800 bg-slate-950/60" : "border-slate-200 bg-white"} ${mutedText}`}>
                      No AAV ITRs or Lentiviral 5&apos;/3&apos; LTR boundaries were detected on{" "}
                      <strong>{viralTargetConstruct?.name}</strong>. Use the preview buttons above or annotate ITR/LTR features on your plasmid.
                    </div>
                  ) : viralQc ? (
                    <div className="space-y-4">
                      <div className="flex flex-wrap items-end justify-between gap-3">
                        <div>
                          <div className={`text-[11px] uppercase ${mutedText}`}>
                            {viralQc.vectorKind.toUpperCase()} Packaged Payload · {viralTargetConstruct?.name}
                          </div>
                          <div className="mt-1 font-mono text-2xl font-bold">
                            {(viralQc.payloadLengthBp / 1000).toFixed(2)} kb{" "}
                            <span className={`text-sm font-normal ${mutedText}`}>
                              / {(viralQc.maxRecommendedBp / 1000).toFixed(1)} kb limit ({viralQc.utilizationPercent}%)
                            </span>
                          </div>
                        </div>
                        <span
                          className={`rounded-full px-3 py-1 text-xs font-bold uppercase ${
                            viralQc.status === "pass"
                              ? "bg-emerald-500/20 text-emerald-400"
                              : viralQc.status === "warning"
                                ? "bg-amber-500/20 text-amber-400"
                                : "bg-rose-500/20 text-rose-400"
                          }`}
                        >
                          {viralQc.status.replace("_", " ")}
                        </span>
                      </div>

                      {/* Packaging Utilization Gauge */}
                      <div className="space-y-1">
                        <div className={`relative h-5 w-full overflow-hidden rounded-full ${isDark ? "bg-slate-800" : "bg-slate-200"}`}>
                          <div
                            className={`h-full rounded-full transition-all ${
                              viralQc.status === "pass"
                                ? "bg-emerald-500"
                                : viralQc.status === "warning"
                                  ? "bg-amber-500"
                                  : "bg-rose-500"
                            }`}
                            style={{ width: `${Math.min(100, viralQc.utilizationPercent)}%` }}
                          />
                        </div>
                        <div className={`flex justify-between font-mono text-[10px] ${mutedText}`}>
                          <span>0 kb</span>
                          <span>50%</span>
                          <span>100% Cap ({(viralQc.maxRecommendedBp / 1000).toFixed(1)} kb)</span>
                        </div>
                      </div>

                      <div className="space-y-2">
                        {viralQc.findings.map((f) => (
                          <div
                            key={f.id}
                            className={`rounded-lg border p-3 text-xs ${
                              f.severity === "error"
                                ? "border-rose-500/40 bg-rose-500/10 text-rose-300"
                                : f.severity === "warning"
                                  ? "border-amber-500/40 bg-amber-500/10 text-amber-300"
                                  : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                            }`}
                          >
                            <div className="font-bold">{f.title}</div>
                            <div className="mt-0.5 opacity-90">{f.message}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              )}

              {structureSubTab === "rna_ivt" && (
                <div className="space-y-4">
                  {/* RNA MFE Folding + Arc Canvas */}
                  <div className={`space-y-3 rounded-xl border p-3.5 ${cardBg}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-bold">
                        RNA MFE Secondary Structure Folding (Turner Nearest-Neighbor DP)
                      </label>
                      <span className={`font-mono text-[11px] ${mutedText}`}>
                        {rnaFold ? `${rnaFold.sequence.length} nt folded (cap 260 nt for real-time speed)` : "Invalid RNA input"}
                      </span>
                    </div>
                    <textarea
                      rows={2}
                      value={rnaInput}
                      onChange={(e) => setRnaInput(e.target.value.toUpperCase())}
                      className={`w-full rounded-md border p-2 font-mono text-xs ${inputBg}`}
                    />
                    <InlineComputeAlert error={rnaFoldEval.error} />
                    {rnaFold && (
                      <RnaArcCanvas fold={rnaFold} theme={theme} height={240} title="RNA Base-Pair Arc Diagram" />
                    )}
                  </div>

                  {/* mRNA IVT Uridine Depletion */}
                  <div className={`space-y-3 rounded-xl border p-3.5 ${cardBg}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-bold">
                          mRNA Therapeutic IVT Uridine Depletion (N1-methylpseudouridine Ready)
                        </div>
                        <div className={`text-[11px] ${mutedText}`}>
                          Minimizes TLR7/8 innate immunogenicity while keeping 100% amino-acid identity
                          {mrnaIvt ? ` + ${mrnaIvt.utr5Preset} + ${mrnaIvt.utr3Preset}` : ""}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <select
                          value={ivtOrganism}
                          onChange={(e) => setIvtOrganism(e.target.value as TargetOrganism)}
                          className={`rounded-md border px-2 py-1 text-xs ${inputBg}`}
                        >
                          <option value="human">Human</option>
                          <option value="mouse">Mouse</option>
                          <option value="cho">CHO</option>
                          <option value="ecoli">E. coli</option>
                          <option value="yeast">Yeast</option>
                          <option value="insect">Insect</option>
                        </select>
                        <input
                          type="number"
                          min={20}
                          max={200}
                          value={ivtPolyALen}
                          onChange={(e) => setIvtPolyALen(Math.max(20, Math.min(200, Number(e.target.value) || 100)))}
                          className={`w-20 rounded-md border px-2 py-1 font-mono text-xs ${inputBg}`}
                          title="Poly(A) tail length"
                        />
                        {mrnaIvt && (
                          <button
                            type="button"
                            onClick={() => void copyToClipboard(mrnaIvt.fullIvtTranscript, "Full IVT mRNA transcript")}
                            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-xs font-semibold text-white hover:bg-indigo-500"
                          >
                            <Copy className="h-3.5 w-3.5" />
                            Copy Full IVT mRNA
                          </button>
                        )}
                      </div>
                    </div>

                    <InlineComputeAlert error={mrnaIvtEval.error} />
                    {mrnaIvt && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                        <div className={`rounded-lg border p-2.5 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                          <div className={`text-[10px] ${mutedText}`}>Original Uridine %</div>
                          <div className="font-mono text-lg font-bold text-amber-400">
                            {mrnaIvt.originalUridinePercent}%
                          </div>
                        </div>
                        <div className={`rounded-lg border p-2.5 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                          <div className={`text-[10px] ${mutedText}`}>Depleted Uridine %</div>
                          <div className="font-mono text-lg font-bold text-emerald-400">
                            {mrnaIvt.optimizedUridinePercent}%
                          </div>
                        </div>
                        <div className={`rounded-lg border p-2.5 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                          <div className={`text-[10px] ${mutedText}`}>Full IVT Transcript Length</div>
                          <div className="font-mono text-lg font-bold text-indigo-400">
                            {mrnaIvt.fullIvtTranscript.length.toLocaleString()} nt (PolyA {mrnaIvt.polyALength})
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ================================================================ */}
          {/* TAB 5: ASSAY STUDIO (PLATE · ΔΔCt · IC50 · OD600)                */}
          {/* ================================================================ */}
          {activeTab === "assays" && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex flex-wrap rounded-lg border border-slate-600/30 p-0.5">
                  {(
                    [
                      ["plate", "96/384-Well Plate Heatmap", Grid3X3],
                      ["ddct", "qPCR 2^-ΔΔCt", BarChart3],
                      ["ic50", "4PL IC50 / EC50 Fit", Activity],
                      ["od600", "OD600 Growth Curve", FlaskConical],
                    ] as Array<["plate" | "ddct" | "ic50" | "od600", string, React.FC<{ className?: string }>]>
                  ).map(([id, label, Icon]) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setAssaySubTab(id)}
                      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-semibold transition ${
                        assaySubTab === id
                          ? "bg-indigo-600 text-white"
                          : isDark
                            ? "text-slate-300 hover:bg-slate-800"
                            : "text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5" />
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 5A. 96/384-WELL PLATE HEATMAP */}
              {assaySubTab === "plate" && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  <div className={`space-y-2 rounded-xl border p-3.5 lg:col-span-5 ${cardBg}`}>
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold">Plate Reader CSV / TSV</span>
                      <label className="cursor-pointer text-[11px] font-semibold text-indigo-400 hover:underline">
                        Upload CSV/TSV
                        <input
                          type="file"
                          accept=".csv,.tsv,.txt"
                          className="hidden"
                          onChange={async (e) => {
                            const f = e.target.files?.[0];
                            e.target.value = "";
                            if (!f) return;
                            try {
                              const text = await f.text();
                              setPlateText(text);
                              addToast({
                                kind: "success",
                                title: `Loaded ${f.name}`,
                                description: "Plate reader table updated",
                              });
                            } catch (err) {
                              addToast({
                                kind: "error",
                                title: `Failed to read ${f.name}`,
                                description: err instanceof Error ? err.message : String(err),
                              });
                            }
                          }}
                        />
                      </label>
                    </div>
                    <textarea
                      rows={11}
                      value={plateText}
                      onChange={(e) => setPlateText(e.target.value)}
                      className={`w-full rounded-md border p-2 font-mono text-[10px] ${inputBg}`}
                    />
                    {parsedPlate && (
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          copyTsv(
                            [
                              ["Well", "Row", "Col", "Value"],
                              ...parsedPlate.wells.map((w) => [
                                w.well,
                                String.fromCharCode(65 + w.row),
                                String(w.col + 1),
                                String(w.value),
                              ]),
                            ],
                            "Plate readings TSV",
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                      >
                        <FileSpreadsheet className="h-3 w-3" />
                        Copy for Google Sheets
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          saveMarkdownToEln(
                            `Plate Reader Assay (${parsedPlate.format})`,
                            `### Plate Reader Summary (${parsedPlate.format})\n- **Wells parsed:** ${parsedPlate.wells.length}\n- **Range:** ${parsedPlate.minValue} – ${parsedPlate.maxValue}\n`,
                            ["assay", "plate"],
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                      >
                        <BookOpen className="h-3 w-3" />
                        Save to ELN
                      </button>
                    </div>
                    )}
                  </div>

                  <div className={`space-y-3 rounded-xl border p-3.5 lg:col-span-7 ${cardBg}`}>
                    <InlineComputeAlert error={parsedPlateEval.error} />
                    {parsedPlate && (
                    <>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="font-bold">
                        Interactive {parsedPlate.format} Heatmap ({parsedPlate.wells.length} wells)
                      </div>
                      <div className="font-mono text-[11px]">
                        {hoveredWell ? (
                          <span className="text-indigo-400">
                            Well {hoveredWell.well}: <strong>{hoveredWell.value}</strong>
                          </span>
                        ) : (
                          <span className={mutedText}>
                            Min {parsedPlate.minValue} · Max {parsedPlate.maxValue}
                          </span>
                        )}
                      </div>
                    </div>

                    {(() => {
                      const numRows = parsedPlate.format === "384-well" ? 16 : 8;
                      const numCols = parsedPlate.format === "384-well" ? 24 : 12;
                      const byKey = new Map(parsedPlate.wells.map((w) => [`${w.row}:${w.col}`, w]));
                      const span = Math.max(1e-9, parsedPlate.maxValue - parsedPlate.minValue);
                      return (
                        <div className="overflow-x-auto">
                          <div
                            className="grid gap-1"
                            style={{
                              gridTemplateColumns: `20px repeat(${numCols}, minmax(22px, 1fr))`,
                            }}
                          >
                            <div />
                            {Array.from({ length: numCols }, (_, c) => (
                              <div key={c} className={`text-center font-mono text-[9px] ${mutedText}`}>
                                {c + 1}
                              </div>
                            ))}
                            {Array.from({ length: numRows }, (_, r) => (
                              <React.Fragment key={r}>
                                <div className={`flex items-center justify-center font-mono text-[9px] font-bold ${mutedText}`}>
                                  {String.fromCharCode(65 + r)}
                                </div>
                                {Array.from({ length: numCols }, (_, c) => {
                                  const w = byKey.get(`${r}:${c}`);
                                  const norm = w ? (w.value - parsedPlate.minValue) / span : 0;
                                  return (
                                    <div
                                      key={c}
                                      onMouseEnter={() => w && setHoveredWell({ well: w.well, value: w.value })}
                                      onMouseLeave={() => setHoveredWell(null)}
                                      className="flex aspect-square items-center justify-center rounded-full border border-black/15 font-mono font-semibold transition hover:scale-110"
                                      style={{
                                        fontSize: "9px",
                                        backgroundColor: w
                                          ? heatColor(norm, isDark)
                                          : isDark
                                            ? "rgba(30,41,59,0.5)"
                                            : "#f1f5f9",
                                        color: w ? (norm > 0.65 && !isDark ? "#0f172a" : "#ffffff") : undefined,
                                      }}
                                      title={w ? `${w.well}: ${w.value}` : `${String.fromCharCode(65 + r)}${c + 1}: empty`}
                                    >
                                      {w && numCols <= 12 ? w.value.toFixed(1) : ""}
                                    </div>
                                  );
                                })}
                              </React.Fragment>
                            ))}
                          </div>
                        </div>
                      );
                    })()}
                    </>
                    )}
                  </div>
                </div>
              )}

              {/* 5B. qPCR 2^-ΔΔCt */}
              {assaySubTab === "ddct" && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  <div className={`space-y-2 rounded-xl border p-3.5 lg:col-span-5 ${cardBg}`}>
                    <div className="text-xs font-bold">
                      Conditions (`Sample, isControl, TargetCts;..., RefCts;...`)
                    </div>
                    <textarea
                      rows={7}
                      value={ddCtText}
                      onChange={(e) => setDdCtText(e.target.value)}
                      className={`w-full rounded-md border p-2 font-mono text-[11px] ${inputBg}`}
                    />
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          copyTsv(
                            [
                              ["Sample", "Mean_Target_Ct", "Target_SD", "Mean_Ref_Ct", "dCt", "ddCt", "FoldChange", "Low", "High", "HighVariance"],
                              ...ddCtResults.map((r) => [
                                r.sampleName,
                                String(r.meanTargetCt),
                                String(r.targetSd),
                                String(r.meanReferenceCt),
                                String(r.deltaCt),
                                String(r.deltaDeltaCt),
                                String(r.foldChange),
                                String(r.foldChangeLow),
                                String(r.foldChangeHigh),
                                r.highVarianceFlag ? "YES" : "NO",
                              ]),
                            ],
                            "qPCR ddCt TSV",
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                      >
                        <FileSpreadsheet className="h-3 w-3" />
                        Copy for Google Sheets
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          saveMarkdownToEln(
                            `qPCR 2^-ΔΔCt Relative Expression (${activeConstruct?.name ?? "Assay"})`,
                            `### Livak 2^-ΔΔCt Analysis\n\n| Sample | Mean Ct | ΔCt | ΔΔCt | Fold Change | Range |\n|---|---|---|---|---|---|\n${ddCtResults
                              .map(
                                (r) =>
                                  `| ${r.sampleName} | ${r.meanTargetCt} ± ${r.targetSd} | ${r.deltaCt} | ${r.deltaDeltaCt} | **${r.foldChange}×** | ${r.foldChangeLow}–${r.foldChangeHigh} |`,
                              )
                              .join("\n")}`,
                            ["assay", "qpcr", "ddct"],
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                      >
                        <BookOpen className="h-3 w-3" />
                        Save to ELN
                      </button>
                    </div>
                  </div>

                  <div className={`space-y-3 rounded-xl border p-3.5 lg:col-span-7 ${cardBg}`}>
                    <div className="text-xs font-bold">Relative Expression (Livak 2^-ΔΔCt)</div>
                    <InlineComputeAlert error={ddCtEval.error} />
                    {/* Inline SVG Fold-Change Bar Chart with Error Bars */}
                    {ddCtResults.length > 0 && (() => {
                      const maxFc = Math.max(1.2, ...ddCtResults.map((r) => r.foldChangeHigh));
                      const svgW = 520;
                      const svgH = 180;
                      const padL = 42;
                      const padB = 34;
                      const padT = 16;
                      const plotW = svgW - padL - 16;
                      const plotH = svgH - padT - padB;
                      const barSlot = plotW / ddCtResults.length;
                      const barW = Math.min(54, barSlot * 0.55);
                      const yOf = (v: number) => padT + plotH - (v / maxFc) * plotH;
                      return (
                        <svg viewBox={`0 0 ${svgW} ${svgH}`} className="w-full h-44">
                          {[0, 0.5, 1, maxFc].map((tick, i) => (
                            <g key={i}>
                              <line
                                x1={padL}
                                x2={svgW - 12}
                                y1={yOf(tick)}
                                y2={yOf(tick)}
                                stroke={isDark ? "#334155" : "#e2e8f0"}
                                strokeDasharray={tick === 1 ? "4 3" : undefined}
                              />
                              <text
                                x={padL - 6}
                                y={yOf(tick) + 3}
                                textAnchor="end"
                                fontSize="9"
                                fill={isDark ? "#94a3b8" : "#64748b"}
                              >
                                {tick.toFixed(1)}×
                              </text>
                            </g>
                          ))}
                          {ddCtResults.map((r, i) => {
                            const cx = padL + barSlot * (i + 0.5);
                            const yTop = yOf(r.foldChange);
                            const yBase = yOf(0);
                            return (
                              <g key={`${r.sampleName}-${i}`}>
                                <rect
                                  x={cx - barW / 2}
                                  y={yTop}
                                  width={barW}
                                  height={Math.max(2, yBase - yTop)}
                                  rx={4}
                                  fill={r.isControl ? "#64748b" : r.highVarianceFlag ? "#f59e0b" : "#6366f1"}
                                />
                                {/* Error bar */}
                                <line
                                  x1={cx}
                                  x2={cx}
                                  y1={yOf(r.foldChangeHigh)}
                                  y2={yOf(r.foldChangeLow)}
                                  stroke={isDark ? "#f8fafc" : "#0f172a"}
                                  strokeWidth={1.4}
                                />
                                <line
                                  x1={cx - 5}
                                  x2={cx + 5}
                                  y1={yOf(r.foldChangeHigh)}
                                  y2={yOf(r.foldChangeHigh)}
                                  stroke={isDark ? "#f8fafc" : "#0f172a"}
                                  strokeWidth={1.4}
                                />
                                <line
                                  x1={cx - 5}
                                  x2={cx + 5}
                                  y1={yOf(r.foldChangeLow)}
                                  y2={yOf(r.foldChangeLow)}
                                  stroke={isDark ? "#f8fafc" : "#0f172a"}
                                  strokeWidth={1.4}
                                />
                                <text
                                  x={cx}
                                  y={svgH - 12}
                                  textAnchor="middle"
                                  fontSize="9.5"
                                  fill={isDark ? "#cbd5e1" : "#334155"}
                                >
                                  {r.sampleName.slice(0, 14)}
                                </text>
                              </g>
                            );
                          })}
                        </svg>
                      );
                    })()}

                    <div className="overflow-x-auto">
                      <table className="w-full text-left font-mono text-[11px]">
                        <thead className={`border-b text-[10px] ${isDark ? "border-slate-800 text-slate-400" : "border-slate-200 text-slate-500"}`}>
                          <tr>
                            <th className="py-1.5">Sample</th>
                            <th className="py-1.5">Target Ct ± SD</th>
                            <th className="py-1.5">ΔCt</th>
                            <th className="py-1.5">ΔΔCt</th>
                            <th className="py-1.5">Fold Change</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/40">
                          {ddCtResults.map((r, idx) => (
                            <tr key={`${r.sampleName}-${idx}`}>
                              <td className="py-1.5 font-sans font-semibold">
                                {r.sampleName}
                                {r.highVarianceFlag && (
                                  <span className="ml-1.5 rounded bg-amber-500/20 px-1 py-0.5 text-[9px] text-amber-400">
                                    SD&gt;0.35
                                  </span>
                                )}
                              </td>
                              <td className="py-1.5">{r.meanTargetCt} ± {r.targetSd}</td>
                              <td className="py-1.5">{r.deltaCt}</td>
                              <td className="py-1.5">{r.deltaDeltaCt}</td>
                              <td className="py-1.5 font-bold text-indigo-400">
                                {r.foldChange}×{" "}
                                <span className={`font-normal ${mutedText}`}>
                                  ({r.foldChangeLow}–{r.foldChangeHigh})
                                </span>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {/* 5C. 4PL IC50 / EC50 DOSE-RESPONSE */}
              {assaySubTab === "ic50" && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  <div className={`space-y-2 rounded-xl border p-3.5 lg:col-span-4 ${cardBg}`}>
                    <div className="text-xs font-bold">Dose-Response (`Concentration, Response`)</div>
                    <textarea
                      rows={11}
                      value={ic50Text}
                      onChange={(e) => setIc50Text(e.target.value)}
                      className={`w-full rounded-md border p-2 font-mono text-xs ${inputBg}`}
                    />
                    {ic50Data && (
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          copyTsv(
                            [
                              ["Parameter", "Value"],
                              ["IC50 / EC50", String(ic50Data.fit.ic50)],
                              ["Hill Slope", String(ic50Data.fit.hillSlope)],
                              ["Top", String(ic50Data.fit.top)],
                              ["Bottom", String(ic50Data.fit.bottom)],
                              ["R_squared", String(ic50Data.fit.rSquared)],
                            ],
                            "4PL IC50 fit TSV",
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                      >
                        <FileSpreadsheet className="h-3 w-3" />
                        Copy for Google Sheets
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          saveMarkdownToEln(
                            `4PL Dose-Response Fit (IC50 = ${ic50Data.fit.ic50})`,
                            `### 4PL Dose-Response Curve Fit\n- **IC50 / EC50:** ${ic50Data.fit.ic50}\n- **Hill Slope:** ${ic50Data.fit.hillSlope}\n- **Top / Bottom:** ${ic50Data.fit.top} / ${ic50Data.fit.bottom}\n- **R²:** ${ic50Data.fit.rSquared}\n`,
                            ["assay", "ic50", "4pl"],
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                      >
                        <BookOpen className="h-3 w-3" />
                        Save to ELN
                      </button>
                    </div>
                    )}
                  </div>

                  <div className={`space-y-3 rounded-xl border p-3.5 lg:col-span-8 ${cardBg}`}>
                    <InlineComputeAlert error={ic50Eval.error} />
                    {ic50Data && (
                    <>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>IC50 / EC50</div>
                        <div className="font-mono text-base font-bold text-indigo-400">
                          {ic50Data.fit.ic50}
                        </div>
                      </div>
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>Hill Slope</div>
                        <div className="font-mono text-base font-bold">{ic50Data.fit.hillSlope}</div>
                      </div>
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>R² Fit</div>
                        <div className="font-mono text-base font-bold text-emerald-400">
                          {ic50Data.fit.rSquared.toFixed(4)}
                        </div>
                      </div>
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>Top</div>
                        <div className="font-mono text-base font-bold">{ic50Data.fit.top}</div>
                      </div>
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>Bottom</div>
                        <div className="font-mono text-base font-bold">{ic50Data.fit.bottom}</div>
                      </div>
                    </div>

                    {/* Inline SVG 4PL Sigmoid Curve Plot */}
                    {ic50Data.fit.curvePoints.length > 0 && (() => {
                      const svgW = 580;
                      const svgH = 240;
                      const padL = 48;
                      const padR = 20;
                      const padT = 18;
                      const padB = 34;
                      const plotW = svgW - padL - padR;
                      const plotH = svgH - padT - padB;

                      const logs = ic50Data.fit.curvePoints.map((c) => Math.log10(c.concentration));
                      const minLog = Math.min(...logs);
                      const maxLog = Math.max(...logs);
                      const allYs = [
                        ...ic50Data.points.map((p) => p.response),
                        ...ic50Data.fit.curvePoints.map((c) => c.predicted),
                      ];
                      const minY = Math.min(...allYs) - 5;
                      const maxY = Math.max(...allYs) + 5;

                      const xOf = (conc: number) =>
                        padL + ((Math.log10(Math.max(1e-18, conc)) - minLog) / Math.max(1e-6, maxLog - minLog)) * plotW;
                      const yOf = (y: number) =>
                        padT + plotH - ((y - minY) / Math.max(1e-6, maxY - minY)) * plotH;

                      const pathD = ic50Data.fit.curvePoints
                        .map((pt, i) => `${i === 0 ? "M" : "L"}${xOf(pt.concentration).toFixed(1)},${yOf(pt.predicted).toFixed(1)}`)
                        .join(" ");
                      const midY = (ic50Data.fit.top + ic50Data.fit.bottom) / 2;
                      const icX = xOf(ic50Data.fit.ic50);
                      const icY = yOf(midY);

                      return (
                        <svg viewBox={`0 0 ${svgW} ${svgH}`} className="w-full h-60">
                          {/* Axes */}
                          <line x1={padL} x2={padL} y1={padT} y2={padT + plotH} stroke={isDark ? "#475569" : "#94a3b8"} />
                          <line x1={padL} x2={svgW - padR} y1={padT + plotH} y2={padT + plotH} stroke={isDark ? "#475569" : "#94a3b8"} />

                          {/* IC50 dashed crosshair */}
                          <line x1={icX} x2={icX} y1={icY} y2={padT + plotH} stroke="#f59e0b" strokeDasharray="4 3" strokeWidth={1.3} />
                          <line x1={padL} x2={icX} y1={icY} y2={icY} stroke="#f59e0b" strokeDasharray="4 3" strokeWidth={1.3} />
                          <text x={icX + 6} y={icY - 6} fontSize="10" fontWeight="bold" fill="#f59e0b">
                            IC50 = {ic50Data.fit.ic50}
                          </text>

                          {/* Fitted 4PL Sigmoid */}
                          <path d={pathD} fill="none" stroke="#6366f1" strokeWidth={2.5} />

                          {/* Observed Data Points */}
                          {ic50Data.points.map((pt, i) => (
                            <circle
                              key={i}
                              cx={xOf(pt.concentration)}
                              cy={yOf(pt.response)}
                              r={4}
                              fill="#10b981"
                              stroke={isDark ? "#0f172a" : "#ffffff"}
                              strokeWidth={1.2}
                            />
                          ))}

                          <text
                            x={padL + plotW / 2}
                            y={svgH - 8}
                            textAnchor="middle"
                            fontSize="10"
                            fill={isDark ? "#94a3b8" : "#64748b"}
                          >
                            Log10 Concentration
                          </text>
                        </svg>
                      );
                    })()}
                    </>
                    )}
                  </div>
                </div>
              )}

              {/* 5D. OD600 GROWTH CURVE */}
              {assaySubTab === "od600" && (
                <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
                  <div className={`space-y-2 rounded-xl border p-3.5 lg:col-span-4 ${cardBg}`}>
                    <div className="text-xs font-bold">OD600 Time-Series (`Time_h, OD600`)</div>
                    <textarea
                      rows={11}
                      value={growthText}
                      onChange={(e) => setGrowthText(e.target.value)}
                      className={`w-full rounded-md border p-2 font-mono text-xs ${inputBg}`}
                    />
                    {growthData && (
                    <div className="flex flex-wrap gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          copyTsv(
                            [
                              ["Metric", "Value"],
                              ["Doubling_Time_min", String(growthData.result.doublingTimeMinutes)],
                              ["Mu_max_per_h", String(growthData.result.maxGrowthRatePerHour)],
                              ["Lag_Phase_h", String(growthData.result.lagPhaseHours)],
                              ["Max_OD600", String(growthData.result.maxOd)],
                              ["AUC_OD_h", String(growthData.result.auc)],
                            ],
                            "OD600 growth metrics TSV",
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                      >
                        <FileSpreadsheet className="h-3 w-3" />
                        Copy for Google Sheets
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          saveMarkdownToEln(
                            `OD600 Growth Curve (td = ${growthData.result.doublingTimeMinutes} min)`,
                            `### Microbial Growth Curve Analysis\n- **Doubling Time (t_d):** ${growthData.result.doublingTimeMinutes} min\n- **Max Growth Rate (µ_max):** ${growthData.result.maxGrowthRatePerHour} h⁻¹\n- **Lag Phase:** ${growthData.result.lagPhaseHours} h\n- **Max OD600:** ${growthData.result.maxOd}\n- **AUC:** ${growthData.result.auc} OD·h\n`,
                            ["assay", "od600", "growth"],
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] ${btnSecondary}`}
                      >
                        <BookOpen className="h-3 w-3" />
                        Save to ELN
                      </button>
                    </div>
                    )}
                  </div>

                  <div className={`space-y-3 rounded-xl border p-3.5 lg:col-span-8 ${cardBg}`}>
                    <InlineComputeAlert error={growthEval.error} />
                    {growthData && (
                    <>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>Doubling Time t_d</div>
                        <div className="font-mono text-base font-bold text-emerald-400">
                          {growthData.result.doublingTimeMinutes} min
                        </div>
                      </div>
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>µ_max (h⁻¹)</div>
                        <div className="font-mono text-base font-bold text-indigo-400">
                          {growthData.result.maxGrowthRatePerHour}
                        </div>
                      </div>
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>Lag Phase</div>
                        <div className="font-mono text-base font-bold">
                          {growthData.result.lagPhaseHours} h
                        </div>
                      </div>
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>Max OD600</div>
                        <div className="font-mono text-base font-bold">{growthData.result.maxOd}</div>
                      </div>
                      <div className={`rounded-lg border p-2 ${isDark ? "border-slate-800 bg-slate-950/70" : "border-slate-200 bg-white"}`}>
                        <div className={`text-[10px] ${mutedText}`}>AUC (OD·h)</div>
                        <div className="font-mono text-base font-bold">{growthData.result.auc}</div>
                      </div>
                    </div>

                    {/* Inline SVG Growth Curve */}
                    {growthData.points.length >= 2 && (() => {
                      const sorted = [...growthData.points].sort((a, b) => a.timeHours - b.timeHours);
                      const svgW = 580;
                      const svgH = 230;
                      const padL = 44;
                      const padR = 18;
                      const padT = 16;
                      const padB = 34;
                      const plotW = svgW - padL - padR;
                      const plotH = svgH - padT - padB;
                      const maxT = Math.max(1, sorted[sorted.length - 1].timeHours);
                      const maxOd = Math.max(0.5, ...sorted.map((p) => p.od600)) * 1.08;
                      const xOf = (t: number) => padL + (t / maxT) * plotW;
                      const yOf = (od: number) => padT + plotH - (od / maxOd) * plotH;
                      const lineD = sorted
                        .map((p, i) => `${i === 0 ? "M" : "L"}${xOf(p.timeHours).toFixed(1)},${yOf(p.od600).toFixed(1)}`)
                        .join(" ");
                      const areaD = `${lineD} L${xOf(sorted[sorted.length - 1].timeHours).toFixed(1)},${(padT + plotH).toFixed(1)} L${xOf(sorted[0].timeHours).toFixed(1)},${(padT + plotH).toFixed(1)} Z`;

                      return (
                        <svg viewBox={`0 0 ${svgW} ${svgH}`} className="w-full h-56">
                          <line x1={padL} x2={padL} y1={padT} y2={padT + plotH} stroke={isDark ? "#475569" : "#94a3b8"} />
                          <line x1={padL} x2={svgW - padR} y1={padT + plotH} y2={padT + plotH} stroke={isDark ? "#475569" : "#94a3b8"} />
                          <path d={areaD} fill="rgba(16, 185, 129, 0.14)" />
                          <path d={lineD} fill="none" stroke="#10b981" strokeWidth={2.5} />
                          {sorted.map((p, i) => (
                            <circle key={i} cx={xOf(p.timeHours)} cy={yOf(p.od600)} r={3.5} fill="#10b981" />
                          ))}
                          <text
                            x={padL + plotW / 2}
                            y={svgH - 8}
                            textAnchor="middle"
                            fontSize="10"
                            fill={isDark ? "#94a3b8" : "#64748b"}
                          >
                            Time (hours)
                          </text>
                        </svg>
                      );
                    })()}
                    </>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
