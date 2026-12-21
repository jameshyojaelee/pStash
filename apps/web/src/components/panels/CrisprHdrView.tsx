import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookPlus,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CopyPlus,
  Dna,
  Plus,
  Scissors,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  deleteRange,
  designHdrDonors,
  insertSequence,
  replaceRange,
  type CloningHistoryNode,
  type Construct,
  type Feature,
  type HdrArmSymmetry,
  type HdrBlockingMutation,
  type HdrCasEnzymeType,
  type HdrDesignCandidate,
  type HdrDesignOptions,
  type HdrDesignResult,
  type HdrDonorFormat,
  type HdrDonorStrand,
  type HdrEditMode,
  type Primer,
  type TargetOrganism,
} from "@pstash/bio-core";
import { CAS_ENZYMES } from "@pstash/bio-data";
import {
  copyToClipboard,
  getFeatureSpan,
  getPanelPalette,
  isDnaConstruct,
} from "./panelTheme";
import { MetricHelpPopover, NonDnaGuard } from "./MetricHelpPopover";

export interface CrisprHdrPrefill {
  editMode: "substitution";
  targetFeatureName?: string;
  aaMutation?: string;
  editPosition?: number;
  newSequence?: string;
  nonce?: number;
}

export interface CrisprHdrViewProps {
  construct: Construct;
  selection: { start: number; end: number; wrapsOrigin?: boolean } | null;
  theme: "dark" | "light";
  prefill?: CrisprHdrPrefill | null;
  onConsumePrefill?: () => void;
  onSelectRange: (start: number, end: number) => void;
  onAddPrimer: (primer: Primer) => void;
  onCreateConstruct?: (construct: Construct) => void;
  onLogToTodaysNote?: (sectionMarkdown: string, linkedConstructName?: string) => void;
}

type SubstitutionInputMode = "aa" | "dna";
type HdrCloningVector = NonNullable<HdrDesignOptions["cloningVector"]>;

const HDR_CAS_ENZYMES: readonly HdrCasEnzymeType[] = [
  "SpCas9",
  "SaCas9",
  "Cas12a",
  "SpRY",
  "xCas9",
];

const HOST_ORGANISMS: ReadonlyArray<{ id: TargetOrganism; label: string }> = [
  { id: "human", label: "Human" },
  { id: "mouse", label: "Mouse" },
  { id: "ecoli", label: "E. coli" },
  { id: "yeast", label: "Yeast" },
  { id: "cho", label: "CHO" },
  { id: "insect", label: "Insect" },
];

interface TagPreset {
  id: string;
  label: string;
  sequence: string;
  bp: number;
  description: string;
}

const KNOCK_IN_TAG_PRESETS: readonly TagPreset[] = [
  {
    id: "hibit",
    label: "HiBiT",
    sequence: "GTGAGCGGCTGGCGGCTGTTCAAGAAGATTAGC",
    bp: 33,
    description: "11-aa luminescent NanoBiT complementation tag (VSGWRLFKKIS)",
  },
  {
    id: "flag",
    label: "FLAG",
    sequence: "GACTACAAAGACGATGACGACAAG",
    bp: 24,
    description: "8-aa epitope tag (DYKDDDDK)",
  },
  {
    id: "ha",
    label: "HA",
    sequence: "TACCCATACGATGTTCCAGATTACGCT",
    bp: 27,
    description: "9-aa influenza hemagglutinin epitope tag (YPYDVPDYA)",
  },
  {
    id: "6xhis",
    label: "6xHis",
    sequence: "CATCACCATCACCATCAC",
    bp: 18,
    description: "6-aa polyhistidine affinity purification tag (HHHHHH)",
  },
];

const HDR_HELP_BODY = (
  <div className="space-y-1.5">
    <p>
      <strong>Cut-to-Edit Distance</strong> is the primary driver of HDR
      efficiency: edits within <strong>&le;10 bp</strong> of the Cas cleavage
      site integrate efficiently; efficiency drops sharply beyond{" "}
      <strong>20 bp</strong>.
    </p>
    <p>
      <strong>Asymmetric ssODN (Richardson et al., 2016)</strong> uses a{" "}
      <strong>36 nt PAM-distal / 91 nt PAM-proximal</strong> non-target strand
      donor to capture the released 3&prime; flap after Cas9 cleavage.
    </p>
    <p>
      <strong>Silent PAM/Seed Blocking</strong> introduces a synonymous codon
      change (verified 100% AA-identical) to prevent Cas recutting of the
      repaired allele.
    </p>
  </div>
);

function sanitizeDnaInput(raw: string): string {
  return raw.toUpperCase().replace(/[^ACGT]/g, "");
}

function computeGcPercent(seq: string): number {
  const clean = seq.toUpperCase().replace(/[^ACGTU]/g, "");
  if (clean.length === 0) return 0;
  let gc = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "G" || ch === "C") gc++;
  }
  return Number(((gc / clean.length) * 100).toFixed(1));
}

function computeSelectionLength(
  selection: { start: number; end: number; wrapsOrigin?: boolean } | null,
  seqLen: number,
  topology: Construct["topology"]
): number {
  if (!selection || seqLen <= 0) return 0;
  const wraps =
    selection.wrapsOrigin ??
    (topology === "circular" && selection.start > selection.end);
  if (wraps) {
    return Math.max(1, seqLen - selection.start + selection.end);
  }
  return Math.max(0, selection.end - selection.start);
}

function defaultVectorForCas(cas: HdrCasEnzymeType): HdrCloningVector {
  if (cas === "Cas12a") return "cas12a_default";
  if (cas === "SaCas9") return "pX601_BsaI";
  return "pX330_BbsI";
}

function splitOligoHighlight(
  oligo: string,
  spacerLength: number,
  isReverse: boolean
): { prefix: string; core: string; suffix: string } {
  const extra = Math.max(0, oligo.length - spacerLength);
  if (extra === 0) {
    return { prefix: "", core: oligo, suffix: "" };
  }
  if (!isReverse) {
    return {
      prefix: oligo.slice(0, extra),
      core: oligo.slice(extra),
      suffix: "",
    };
  }
  const hasTrailingC = extra > 4 && oligo.endsWith("C");
  const prefixLen = hasTrailingC ? extra - 1 : extra;
  return {
    prefix: oligo.slice(0, prefixLen),
    core: oligo.slice(prefixLen, prefixLen + spacerLength),
    suffix: hasTrailingC ? oligo.slice(prefixLen + spacerLength) : "",
  };
}

function clampCoord(pos: number, seqLen: number, circular: boolean): number {
  if (seqLen <= 0) return 0;
  if (circular) {
    return ((pos % seqLen) + seqLen) % seqLen;
  }
  return Math.max(0, Math.min(seqLen, pos));
}

function isSelectableCodingFeature(f: Feature): boolean {
  return (
    f.segments.length > 0 &&
    (f.type === "CDS" ||
      f.type === "reporter" ||
      f.type === "resistance" ||
      (f.type === "gene" && f.translationTable !== undefined))
  );
}

function formatCodonChange(raw?: string): string {
  if (!raw) return "";
  return raw.replace(/->/g, "→");
}

function buildEditedConstructName(
  baseName: string,
  editSummary: string
): string {
  const slug = editSummary
    .replace(/[^a-zA-Z0-9*_-]+/g, "_")
    .replace(/\*/g, "Stop")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return slug ? `${baseName}_${slug}` : `${baseName}_HDR`;
}

function renderBlockingBanner(
  bm: HdrBlockingMutation | undefined,
  preventRecutting: boolean,
  isDark: boolean
): React.ReactNode {
  if (bm && (bm.region === "edit_disrupts_pam" || bm.region === "edit_disrupts_seed")) {
    const label =
      bm.region === "edit_disrupts_pam"
        ? "Edit disrupts PAM — no extra mutation needed"
        : "Edit disrupts seed — no extra mutation needed";
    return (
      <div
        className={`flex flex-wrap items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
          isDark
            ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-300"
            : "border-emerald-200 bg-emerald-50 text-emerald-800"
        }`}
        title={bm.description}
      >
        <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
        <span className="font-medium leading-tight">{label}</span>
      </div>
    );
  }

  if (bm && (bm.region === "pam" || bm.region === "seed")) {
    const title =
      bm.region === "pam" ? "Silent PAM Block" : "Silent Seed Block";
    const codonLabel = formatCodonChange(bm.codonChange);
    const baseLabel =
      codonLabel ||
      `bp ${bm.position + 1}: ${bm.refBase}→${bm.altBase}`;
    return (
      <div
        className={`flex flex-wrap items-center justify-between gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
          bm.isSilent
            ? isDark
              ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-300"
              : "border-emerald-200 bg-emerald-50 text-emerald-800"
            : isDark
              ? "border-amber-500/35 bg-amber-500/12 text-amber-300"
              : "border-amber-200 bg-amber-50 text-amber-800"
        }`}
        title={bm.description}
      >
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          {bm.isSilent ? (
            <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
          ) : (
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          )}
          <span className="font-semibold">{title}</span>
          <span className="font-mono text-[10px] font-semibold">
            {baseLabel}
          </span>
        </div>
        {bm.proteinIdentityVerified && bm.isSilent && (
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
              isDark
                ? "bg-emerald-400/20 text-emerald-200"
                : "bg-emerald-100 text-emerald-900"
            }`}
          >
            100% AA identical
          </span>
        )}
      </div>
    );
  }

  return (
    <div
      className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] ${
        isDark
          ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
          : "border-amber-200 bg-amber-50 text-amber-800"
      }`}
    >
      <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
      <span className="leading-tight">
        {preventRecutting
          ? "No silent PAM/seed block available — Cas recutting risk"
          : "PAM/seed blocking disabled — Cas recutting risk"}
      </span>
    </div>
  );
}

function pickEgfpFeature(cdsFeatures: Feature[]): Feature | undefined {
  return (
    cdsFeatures.find((f) => /^e?gfp$/i.test(f.name.trim())) ??
    cdsFeatures.find((f) => /egfp/i.test(f.name)) ??
    cdsFeatures.find((f) => /gfp/i.test(f.name))
  );
}

function pickPrimaryCdsName(cdsFeatures: Feature[], seqLen: number): string {
  if (cdsFeatures.length === 0) return "";
  const gfp = pickEgfpFeature(cdsFeatures);
  if (gfp) return gfp.name;
  const reporter = cdsFeatures.find((f) => f.type === "reporter");
  if (reporter) return reporter.name;
  let best = cdsFeatures[0];
  let bestLen = getFeatureSpan(best, seqLen).length;
  for (let i = 1; i < cdsFeatures.length; i++) {
    const len = getFeatureSpan(cdsFeatures[i], seqLen).length;
    if (len > bestLen) {
      best = cdsFeatures[i];
      bestLen = len;
    }
  }
  return best.name;
}

export const CrisprHdrView: React.FC<CrisprHdrViewProps> = ({
  construct,
  selection,
  theme,
  prefill,
  onConsumePrefill,
  onSelectRange,
  onAddPrimer,
  onCreateConstruct,
  onLogToTodaysNote,
}) => {
  const p = getPanelPalette(theme);
  const seqLen = construct.sequence.length;
  const isCircular = construct.topology === "circular";

  const cdsFeatures = useMemo(
    () => construct.features.filter(isSelectableCodingFeature),
    [construct.features]
  );

  const egfpFeature = useMemo(() => pickEgfpFeature(cdsFeatures), [cdsFeatures]);

  // Edit specification state
  const [editMode, setEditMode] = useState<HdrEditMode>("substitution");
  const [subMode, setSubMode] = useState<SubstitutionInputMode>(() =>
    cdsFeatures.length > 0 ? "aa" : "dna"
  );
  const [targetFeatureName, setTargetFeatureName] = useState<string>(
    () => pickPrimaryCdsName(cdsFeatures, seqLen)
  );
  const [aaMutation, setAaMutation] = useState<string>("");

  const initialSelStart1 = selection ? selection.start + 1 : 1;
  const initialSelLen = Math.max(
    1,
    computeSelectionLength(selection, seqLen, construct.topology) || 1
  );

  const [dnaEditPos1, setDnaEditPos1] = useState<number>(initialSelStart1);
  const [dnaRefLen, setDnaRefLen] = useState<number>(initialSelLen);
  const [dnaNewSeq, setDnaNewSeq] = useState<string>("A");

  const [insertPos1, setInsertPos1] = useState<number>(initialSelStart1);
  const [insertPayload, setInsertPayload] = useState<string>(
    KNOCK_IN_TAG_PRESETS[0].sequence
  );

  const [deleteStart1, setDeleteStart1] = useState<number>(initialSelStart1);
  const [deleteLen, setDeleteLen] = useState<number>(
    selection ? initialSelLen : 3
  );

  // Donor & nuclease controls
  const [casEnzyme, setCasEnzyme] = useState<HdrCasEnzymeType>("SpCas9");
  const [donorFormat, setDonorFormat] = useState<HdrDonorFormat>("ssODN");
  const [armSymmetry, setArmSymmetry] = useState<HdrArmSymmetry>("asymmetric");
  const [ssodnSymArmLen, setSsodnSymArmLen] = useState<number>(60);
  const [donorStrand, setDonorStrand] = useState<HdrDonorStrand>("auto");
  const [dsdnaLeftArm, setDsdnaLeftArm] = useState<number>(300);
  const [dsdnaRightArm, setDsdnaRightArm] = useState<number>(300);
  const [preventRecutting, setPreventRecutting] = useState<boolean>(true);
  const [organism, setOrganism] = useState<TargetOrganism>("human");
  const [designGenotypingPrimers, setDesignGenotypingPrimers] =
    useState<boolean>(true);
  const [maxCutDistance, setMaxCutDistance] = useState<number>(35);
  const [cloningVector, setCloningVector] =
    useState<HdrCloningVector>("pX330_BbsI");

  // UI feedback & collapsible drawers
  const [expandedDonorIds, setExpandedDonorIds] = useState<Set<string>>(
    () => new Set()
  );
  const [expandedOligoIds, setExpandedOligoIds] = useState<Set<string>>(
    () => new Set()
  );
  const [expandedPcrIds, setExpandedPcrIds] = useState<Set<string>>(
    () => new Set()
  );
  const [copiedDonorId, setCopiedDonorId] = useState<string | null>(null);
  const [copiedAmpliconId, setCopiedAmpliconId] = useState<string | null>(null);
  const [copiedOligoId, setCopiedOligoId] = useState<string | null>(null);
  const [copiedPcrId, setCopiedPcrId] = useState<string | null>(null);

  // Prevent mount-time selection sync from overwriting an incoming prefill
  const skipNextSelectionSyncRef = useRef(false);
  const selectionEffectMountedRef = useRef(false);
  const onConsumePrefillRef = useRef(onConsumePrefill);
  onConsumePrefillRef.current = onConsumePrefill;

  useEffect(() => {
    if (!prefill) return;
    setEditMode(prefill.editMode);
    if (prefill.aaMutation) {
      setSubMode("aa");
      if (prefill.targetFeatureName) {
        setTargetFeatureName(prefill.targetFeatureName);
      }
      setAaMutation(prefill.aaMutation);
    } else if (prefill.editPosition !== undefined) {
      setSubMode("dna");
      setDnaEditPos1(
        Math.max(1, Math.min(Math.max(1, seqLen), prefill.editPosition + 1))
      );
      setDnaRefLen(1);
      if (prefill.newSequence) {
        setDnaNewSeq(prefill.newSequence.toUpperCase());
      }
    } else if (prefill.targetFeatureName) {
      setSubMode("aa");
      setTargetFeatureName(prefill.targetFeatureName);
      setAaMutation("");
    }
    if (!selectionEffectMountedRef.current) {
      skipNextSelectionSyncRef.current = true;
    }
    onConsumePrefillRef.current?.();
  }, [prefill, seqLen]);
  const [addedDesignId, setAddedDesignId] = useState<{
    id: string;
    count: number;
  } | null>(null);
  const [createdDesignId, setCreatedDesignId] = useState<string | null>(null);
  const [loggedDesignId, setLoggedDesignId] = useState<string | null>(null);

  // Prevent our own card-click onSelectRange from overwriting user edit coordinates
  const lastSelfSelectionRef = useRef<{ start: number; end: number } | null>(
    null
  );
  const prevConstructIdRef = useRef<string>(construct.id);

  // Reset construct-specific defaults on construct switch (not initial mount, so prefill survives handoff)
  useEffect(() => {
    if (prevConstructIdRef.current === construct.id) return;
    prevConstructIdRef.current = construct.id;
    const nextCds = construct.features.filter(isSelectableCodingFeature);
    const primaryName = pickPrimaryCdsName(nextCds, construct.sequence.length);
    setTargetFeatureName(primaryName);
    setSubMode(primaryName ? "aa" : "dna");
    setAaMutation("");
    const start1 = selection ? selection.start + 1 : 1;
    const len = Math.max(
      1,
      computeSelectionLength(selection, construct.sequence.length, construct.topology) || 1
    );
    setDnaEditPos1(start1);
    setDnaRefLen(len);
    setInsertPos1(start1);
    setDeleteStart1(start1);
    setDeleteLen(selection ? len : 3);
    setExpandedDonorIds(new Set());
    setExpandedOligoIds(new Set());
    setExpandedPcrIds(new Set());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [construct.id]);

  // Keep selected CDS valid if features change
  useEffect(() => {
    if (
      targetFeatureName &&
      !cdsFeatures.some((f) => f.name === targetFeatureName)
    ) {
      setTargetFeatureName(pickPrimaryCdsName(cdsFeatures, seqLen));
    } else if (!targetFeatureName && cdsFeatures.length > 0) {
      setTargetFeatureName(pickPrimaryCdsName(cdsFeatures, seqLen));
    }
  }, [cdsFeatures, targetFeatureName, seqLen]);

  // Auto-populate DNA / Delete / Insertion coordinates from external map selection
  useEffect(() => {
    selectionEffectMountedRef.current = true;
    const cleanup = () => {
      selectionEffectMountedRef.current = false;
    };
    if (skipNextSelectionSyncRef.current) {
      skipNextSelectionSyncRef.current = false;
      return cleanup;
    }
    if (!selection) return cleanup;
    if (
      lastSelfSelectionRef.current &&
      lastSelfSelectionRef.current.start === selection.start &&
      lastSelfSelectionRef.current.end === selection.end
    ) {
      lastSelfSelectionRef.current = null;
      return cleanup;
    }
    const selLen = computeSelectionLength(selection, seqLen, construct.topology);
    if (selLen <= 0) return cleanup;
    setDeleteStart1(selection.start + 1);
    setDeleteLen(selLen);
    setDnaEditPos1(selection.start + 1);
    setDnaRefLen(selLen);
    setInsertPos1(selection.start + 1);
    return cleanup;
  }, [
    selection?.start,
    selection?.end,
    selection?.wrapsOrigin,
    seqLen,
    construct.topology,
  ]);

  const selectRangeOnMap = (start: number, end: number) => {
    const s = Math.max(0, Math.min(seqLen, start));
    const e = Math.max(0, Math.min(seqLen, end));
    lastSelfSelectionRef.current = { start: s, end: e };
    onSelectRange(s, e);
  };

  const handleSelectCas = (cas: HdrCasEnzymeType) => {
    setCasEnzyme(cas);
    setCloningVector(defaultVectorForCas(cas));
  };

  const applySelectionToDna = () => {
    if (!selection) return;
    const selLen = Math.max(
      1,
      computeSelectionLength(selection, seqLen, construct.topology)
    );
    setDnaEditPos1(selection.start + 1);
    setDnaRefLen(selLen);
  };

  const applySelectionToInsert = () => {
    if (!selection) return;
    setInsertPos1(selection.start + 1);
  };

  const applySelectionToDelete = () => {
    if (!selection) return;
    const selLen = Math.max(
      1,
      computeSelectionLength(selection, seqLen, construct.topology)
    );
    setDeleteStart1(selection.start + 1);
    setDeleteLen(selLen);
  };

  const casSpec = CAS_ENZYMES[casEnzyme];

  const cleanDnaReplacement = sanitizeDnaInput(dnaNewSeq);
  const cleanInsertPayload = sanitizeDnaInput(insertPayload);
  const trimmedAaMutation = aaMutation.trim();

  // Compute HDR designs live via useMemo
  const computation = useMemo<{
    status: "ready" | "prompt" | "error";
    promptMessage?: string;
    errorMessage?: string;
    result?: HdrDesignResult;
  }>(() => {
    if (!isDnaConstruct(construct) || seqLen === 0) {
      return { status: "prompt", promptMessage: "DNA construct required." };
    }

    const baseOpts: Omit<
      HdrDesignOptions,
      "editMode" | "editPosition" | "refLength" | "newSequence" | "targetFeatureName" | "aaMutation"
    > = {
      casEnzyme,
      donorFormat,
      armSymmetry: donorFormat === "ssODN" ? armSymmetry : undefined,
      donorStrand: donorFormat === "ssODN" ? donorStrand : "sense",
      leftArmLength:
        donorFormat === "dsDNA"
          ? Math.max(40, dsdnaLeftArm)
          : armSymmetry === "symmetric"
            ? Math.max(20, ssodnSymArmLen)
            : undefined,
      rightArmLength:
        donorFormat === "dsDNA"
          ? Math.max(40, dsdnaRightArm)
          : armSymmetry === "symmetric"
            ? Math.max(20, ssodnSymArmLen)
            : undefined,
      preventRecutting,
      organism,
      maxCutDistance: Math.max(1, maxCutDistance),
      cloningVector,
      designGenotypingPrimers,
      maxDesigns: 8,
    };

    let options: HdrDesignOptions;

    if (editMode === "substitution") {
      if (subMode === "aa") {
        if (cdsFeatures.length === 0) {
          return {
            status: "prompt",
            promptMessage:
              "No annotated CDS features on this construct. Switch to DNA Position mode to edit by coordinate.",
          };
        }
        if (!trimmedAaMutation) {
          return {
            status: "prompt",
            promptMessage:
              "Enter an amino-acid mutation (e.g., Y66H, G12D, or Q184*) to design HDR donors.",
          };
        }
        options = {
          ...baseOpts,
          editMode: "substitution",
          targetFeatureName: targetFeatureName || cdsFeatures[0]?.name,
          aaMutation: trimmedAaMutation,
        };
      } else {
        if (cleanDnaReplacement.length === 0) {
          return {
            status: "prompt",
            promptMessage:
              "Enter one or more replacement DNA bases (A, C, G, T).",
          };
        }
        const editPos0 = Math.max(
          0,
          Math.min(seqLen - 1, Math.floor(dnaEditPos1) - 1)
        );
        options = {
          ...baseOpts,
          editMode: "substitution",
          editPosition: editPos0,
          refLength: Math.max(1, Math.min(seqLen, Math.floor(dnaRefLen))),
          newSequence: cleanDnaReplacement,
        };
      }
    } else if (editMode === "insertion") {
      if (cleanInsertPayload.length === 0) {
        return {
          status: "prompt",
          promptMessage:
            "Enter a DNA payload or choose a tag preset (HiBiT, FLAG, HA, 6xHis).",
        };
      }
      const editPos0 = Math.max(0, Math.min(seqLen, Math.floor(insertPos1) - 1));
      options = {
        ...baseOpts,
        editMode: "insertion",
        editPosition: editPos0,
        refLength: 0,
        newSequence: cleanInsertPayload,
      };
    } else {
      const editPos0 = Math.max(
        0,
        Math.min(seqLen - 1, Math.floor(deleteStart1) - 1)
      );
      const safeDeleteLen = Math.max(
        1,
        Math.min(Math.max(1, seqLen - 1), Math.floor(deleteLen))
      );
      options = {
        ...baseOpts,
        editMode: "deletion",
        editPosition: editPos0,
        refLength: safeDeleteLen,
        newSequence: "",
      };
    }

    try {
      const res = designHdrDonors(construct, options);
      return { status: "ready", result: res };
    } catch (err) {
      return {
        status: "error",
        errorMessage:
          err instanceof Error
            ? err.message
            : "Failed to design HDR donor templates.",
      };
    }
  }, [
    construct,
    seqLen,
    editMode,
    subMode,
    cdsFeatures,
    targetFeatureName,
    trimmedAaMutation,
    dnaEditPos1,
    dnaRefLen,
    cleanDnaReplacement,
    insertPos1,
    cleanInsertPayload,
    deleteStart1,
    deleteLen,
    casEnzyme,
    donorFormat,
    armSymmetry,
    ssodnSymArmLen,
    donorStrand,
    dsdnaLeftArm,
    dsdnaRightArm,
    preventRecutting,
    organism,
    maxCutDistance,
    cloningVector,
    designGenotypingPrimers,
  ]);

  if (!isDnaConstruct(construct)) {
    return (
      <NonDnaGuard
        construct={construct}
        panelName="CRISPR HDR Designer"
        theme={theme}
      />
    );
  }

  const toggleSetMember = (
    setter: React.Dispatch<React.SetStateAction<Set<string>>>,
    id: string
  ) => {
    setter((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSelectCandidateOnMap = (
    design: HdrDesignCandidate,
    res: HdrDesignResult
  ) => {
    const editStart = Math.max(0, Math.min(seqLen - 1, res.editPosition));
    const editEnd = Math.min(
      seqLen,
      editStart + Math.max(1, res.refSequence.length)
    );
    const spanStart = Math.min(design.guide.start, editStart);
    const spanEnd = Math.max(design.guide.end, editEnd);
    if (isCircular && spanEnd - spanStart > seqLen / 2) {
      selectRangeOnMap(design.guide.start, design.guide.end);
    } else {
      selectRangeOnMap(spanStart, spanEnd);
    }
  };

  const handleCopyDonor = async (design: HdrDesignCandidate) => {
    await copyToClipboard(design.donorSequence);
    setCopiedDonorId(design.id);
    setTimeout(
      () => setCopiedDonorId((prev) => (prev === design.id ? null : prev)),
      1600
    );
  };

  const handleCopyAmplicon = async (design: HdrDesignCandidate) => {
    await copyToClipboard(design.hdrAmpliconWindow);
    setCopiedAmpliconId(design.id);
    setTimeout(
      () => setCopiedAmpliconId((prev) => (prev === design.id ? null : prev)),
      1600
    );
  };

  const handleCopyGuideOligos = async (design: HdrDesignCandidate) => {
    const { guide } = design;
    const text = guide.cloningOligos
      ? `${design.id}_gRNA_F (${guide.cloningOligos.vector}):\t${guide.cloningOligos.forward}\n${design.id}_gRNA_R (${guide.cloningOligos.vector}):\t${guide.cloningOligos.reverse}`
      : `${guide.spacer} (PAM: ${guide.pam})`;
    await copyToClipboard(text);
    setCopiedOligoId(design.id);
    setTimeout(
      () => setCopiedOligoId((prev) => (prev === design.id ? null : prev)),
      1600
    );
  };

  const handleCopyGenotypingPrimers = async (design: HdrDesignCandidate) => {
    const gp = design.genotypingPrimers;
    if (!gp) return;
    const text = `${design.id}_HDR_PCR_F (Tm ${gp.forwardTm.toFixed(1)}°C):\t${gp.forward}\n${design.id}_HDR_PCR_R (Tm ${gp.reverseTm.toFixed(1)}°C):\t${gp.reverse}\n# WT amplicon: ${gp.wtAmpliconLength} bp | HDR amplicon: ${gp.hdrAmpliconLength} bp`;
    await copyToClipboard(text);
    setCopiedPcrId(design.id);
    setTimeout(
      () => setCopiedPcrId((prev) => (prev === design.id ? null : prev)),
      1600
    );
  };

  const handleAddDonorAndOligos = (
    design: HdrDesignCandidate,
    rankIdx: number,
    res: HdrDesignResult
  ) => {
    const now = Date.now();
    const prefix = `HDR_${rankIdx + 1}_${design.guide.casEnzyme}`;
    let addedCount = 0;

    // 1. Donor oligo / template
    // design.leftArmLength / rightArmLength are in donor 5'->3' orientation;
    // swap them for antisense donors to obtain genomic left/right arm lengths.
    const genomicLeftArm =
      design.donorStrand === "antisense"
        ? design.rightArmLength
        : design.leftArmLength;
    const genomicRightArm =
      design.donorStrand === "antisense"
        ? design.leftArmLength
        : design.rightArmLength;
    const donorSpan =
      genomicLeftArm + res.refSequence.length + genomicRightArm;
    let donorStart: number;
    let donorEnd: number;
    if (donorSpan >= seqLen) {
      donorStart = 0;
      donorEnd = seqLen;
    } else {
      donorStart = clampCoord(
        res.editPosition - genomicLeftArm,
        seqLen,
        isCircular
      );
      const rawDonorEnd =
        res.editPosition + res.refSequence.length + genomicRightArm;
      donorEnd =
        isCircular && rawDonorEnd === seqLen
          ? seqLen
          : clampCoord(rawDonorEnd, seqLen, isCircular);
    }
    const donorPrimer: Primer = {
      id: `hdr-donor-${design.id}-${now}`,
      name: `${prefix}_${design.donorFormat}_${design.donorLength}${design.donorFormat === "ssODN" ? "nt" : "bp"}`,
      sequence: design.donorSequence,
      start: donorStart,
      end: donorEnd,
      strand: design.donorStrand === "antisense" ? -1 : 1,
      gcPercent: computeGcPercent(design.donorSequence),
      color: "#6366F1",
      notes: `CRISPR HDR ${design.donorFormat} donor (${design.donorStrand}, L:${design.leftArmLength}/R:${design.rightArmLength}) for ${res.editSummary}${design.blockingMutation ? `; ${design.blockingMutation.description}` : ""}`,
    };
    onAddPrimer(donorPrimer);
    addedCount++;

    // 2. Guide cloning oligos
    const { guide } = design;
    if (guide.cloningOligos) {
      const fwdTailLen = Math.max(
        0,
        guide.cloningOligos.forward.length - guide.spacer.length
      );
      const revParts = splitOligoHighlight(
        guide.cloningOligos.reverse,
        guide.spacer.length,
        true
      );
      onAddPrimer({
        id: `hdr-grna-f-${design.id}-${now + 1}`,
        name: `${prefix}_gRNA_F`,
        sequence: guide.cloningOligos.forward,
        start: guide.start,
        end: guide.end,
        strand: guide.strand,
        tailLength: fwdTailLen,
        gcPercent: guide.gcPercent,
        color: "#14B8A6",
        notes: `${guide.casEnzyme} HDR guide top oligo (${guide.cloningOligos.vector}; PAM ${guide.pam}; cut-to-edit ${design.cutToEditDistance} bp)`,
      });
      onAddPrimer({
        id: `hdr-grna-r-${design.id}-${now + 2}`,
        name: `${prefix}_gRNA_R`,
        sequence: guide.cloningOligos.reverse,
        start: guide.start,
        end: guide.end,
        strand: guide.strand === 1 ? -1 : 1,
        tailLength: revParts.prefix.length,
        ...(revParts.suffix.length > 0
          ? { threePrimeTailLength: revParts.suffix.length }
          : {}),
        gcPercent: guide.gcPercent,
        color: "#0D9488",
        notes: `${guide.casEnzyme} HDR guide bottom oligo (${guide.cloningOligos.vector}; PAM ${guide.pam}; cut-to-edit ${design.cutToEditDistance} bp)`,
      });
      addedCount += 2;
    } else {
      onAddPrimer({
        id: `hdr-grna-${design.id}-${now + 1}`,
        name: `${prefix}_gRNA`,
        sequence: guide.spacer,
        start: guide.start,
        end: guide.end,
        strand: guide.strand,
        gcPercent: guide.gcPercent,
        color: "#14B8A6",
        notes: `${guide.casEnzyme} HDR protospacer (PAM ${guide.pam}; cut-to-edit ${design.cutToEditDistance} bp)`,
      });
      addedCount++;
    }

    // 3. Genotyping PCR primers
    if (design.genotypingPrimers) {
      const gp = design.genotypingPrimers;
      onAddPrimer({
        id: `hdr-pcr-f-${design.id}-${now + 3}`,
        name: `${prefix}_Genotype_F`,
        sequence: gp.forward,
        start: clampCoord(gp.forwardStart, seqLen, isCircular),
        end: clampCoord(
          gp.forwardStart + gp.forward.length,
          seqLen,
          isCircular
        ),
        strand: 1,
        tm: gp.forwardTm,
        gcPercent: computeGcPercent(gp.forward),
        color: "#F59E0B",
        notes: `HDR genotyping Fwd primer (WT ${gp.wtAmpliconLength} bp / HDR ${gp.hdrAmpliconLength} bp)`,
      });
      onAddPrimer({
        id: `hdr-pcr-r-${design.id}-${now + 4}`,
        name: `${prefix}_Genotype_R`,
        sequence: gp.reverse,
        start: clampCoord(gp.reverseEnd - gp.reverse.length, seqLen, isCircular),
        end: clampCoord(gp.reverseEnd, seqLen, isCircular),
        strand: -1,
        tm: gp.reverseTm,
        gcPercent: computeGcPercent(gp.reverse),
        color: "#D97706",
        notes: `HDR genotyping Rev primer (WT ${gp.wtAmpliconLength} bp / HDR ${gp.hdrAmpliconLength} bp)`,
      });
      addedCount += 2;
    }

    setAddedDesignId({ id: design.id, count: addedCount });
    setTimeout(
      () =>
        setAddedDesignId((prev) => (prev?.id === design.id ? null : prev)),
      1800
    );
  };

  const handleCreateEditedPlasmid = (
    design: HdrDesignCandidate,
    res: HdrDesignResult
  ) => {
    if (!onCreateConstruct) return;
    const now = new Date().toISOString();
    const newSeq = design.editedConstructSequence.toUpperCase();
    const editedName = buildEditedConstructName(
      construct.name,
      res.editSummary
    );

    const historyNode: CloningHistoryNode = {
      id: `hist-crispr-hdr-${Date.now()}`,
      timestamp: now,
      operation: "crispr_edit",
      summary: `CRISPR HDR (${design.guide.casEnzyme}): ${res.editSummary}${
        design.blockingMutation?.codonChange
          ? ` + silent block ${formatCodonChange(design.blockingMutation.codonChange)}`
          : ""
      }`,
      parentIds: [construct.id],
      parentNames: [construct.name],
      parameters: {
        editMode: res.editMode,
        editPosition: res.editPosition,
        casEnzyme: design.guide.casEnzyme,
        guideSpacer: design.guide.spacer,
        guidePam: design.guide.pam,
        donorFormat: design.donorFormat,
        donorStrand: design.donorStrand,
        donorLength: design.donorLength,
        cutToEditDistance: design.cutToEditDistance,
        blockingMutation: design.blockingMutation?.description ?? null,
      },
    };

    const refLen = res.refSequence.length;
    const editStart = res.editPosition;
    let shiftedConstruct: Construct;
    if (res.editMode === "insertion" || refLen === 0) {
      const pos =
        isCircular && seqLen > 0
          ? editStart === seqLen
            ? seqLen
            : ((editStart % seqLen) + seqLen) % seqLen
          : Math.max(0, Math.min(seqLen, editStart));
      shiftedConstruct = insertSequence(construct, pos, res.newSequence);
    } else {
      const wrapsOrigin = isCircular && seqLen > 0 && editStart + refLen > seqLen;
      const rawEnd = wrapsOrigin
        ? (((editStart + refLen) % seqLen) + seqLen) % seqLen
        : editStart + refLen;
      if (res.editMode === "deletion" || res.newSequence.length === 0) {
        shiftedConstruct = wrapsOrigin
          ? replaceRange(construct, editStart, rawEnd, "")
          : deleteRange(construct, editStart, rawEnd);
      } else {
        shiftedConstruct = replaceRange(
          construct,
          editStart,
          rawEnd,
          res.newSequence
        );
      }
    }

    const editedConstruct: Construct = {
      ...shiftedConstruct,
      id: `construct-hdr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: editedName,
      description: `HDR-edited derivative of ${construct.name}: ${res.editSummary} (${design.guide.casEnzyme}, ${design.donorFormat}).`,
      sequence: newSeq,
      alignments: [],
      crisprGuides: [],
      history: [...construct.history, historyNode],
      metadata: {
        ...construct.metadata,
        createdAt: now,
        updatedAt: now,
        tags: Array.from(new Set([...construct.metadata.tags, "CRISPR-HDR"])),
      },
    };

    onCreateConstruct(editedConstruct);
    setCreatedDesignId(design.id);
    setTimeout(
      () => setCreatedDesignId((prev) => (prev === design.id ? null : prev)),
      2000
    );
  };

  const handleLogCandidateToNote = (
    design: HdrDesignCandidate,
    rankIdx: number,
    res: HdrDesignResult
  ) => {
    if (!onLogToTodaysNote) return;
    const bm = design.blockingMutation;
    const blockingLine = bm
      ? `${bm.description}${bm.codonChange ? ` (\`${formatCodonChange(bm.codonChange)}\`)` : ""}${bm.proteinIdentityVerified && bm.isSilent ? " — 100% AA identical" : ""}`
      : "None (Cas recutting risk)";
    const rflpLine =
      design.rflpChanges.length > 0
        ? design.rflpChanges
            .map(
              (r) =>
                `${r.change === "gained" ? "+" : "-"}${r.enzyme} (\`${r.site}\` @ bp ${r.position + 1})`
            )
            .join(", ")
        : "None";

    const lines: string[] = [
      `### CRISPR HDR Design #${rankIdx + 1} (${res.editSummary}) — [[@${construct.name}]]`,
      "",
      `- **Construct:** [[@${construct.name}]] (${seqLen.toLocaleString()} bp) · **Edit:** ${res.editSummary}`,
      `- **Guide (${design.guide.casEnzyme}):** \`${design.guide.spacer}\` + PAM \`${design.guide.pam}\` (${design.guide.strand === 1 ? "+" : "-"} strand, cut @ bp ${design.guide.cutPosition + 1})`,
      `- **Metrics:** HDR Score **${design.score.toFixed(0)}/100** · Cut-to-Edit **${design.cutToEditDistance} bp** · Doench RS2 **${design.guide.onTargetScore.toFixed(1)}** · Spec **${design.guide.specificityScore.toFixed(1)}**`,
      `- **Silent Blocking Mutation:** ${blockingLine}`,
      `- **Donor (${design.donorFormat}, ${design.donorStrand}, ${design.donorLength} ${design.donorFormat === "ssODN" ? "nt" : "bp"}):** L=${design.leftArmLength} · Core=${design.insertedOrEditedCore.length} · R=${design.rightArmLength}`,
      `  - \`5'-${design.donorSequence}-3'\``,
      `- **RFLP Screening Sites:** ${rflpLine}`,
    ];

    if (design.guide.cloningOligos) {
      lines.push(
        `- **Guide Cloning Oligos (${design.guide.cloningOligos.vector}):**`,
        `  - Top: \`${design.guide.cloningOligos.forward}\``,
        `  - Bot: \`${design.guide.cloningOligos.reverse}\``
      );
    }

    if (design.genotypingPrimers) {
      const gp = design.genotypingPrimers;
      lines.push(
        `- **Genotyping PCR Primers** (WT ${gp.wtAmpliconLength} bp → HDR ${gp.hdrAmpliconLength} bp):`,
        `  - Fwd (${gp.forwardTm.toFixed(1)}°C): \`${gp.forward}\``,
        `  - Rev (${gp.reverseTm.toFixed(1)}°C): \`${gp.reverse}\``
      );
    }

    lines.push(
      `- **ICE / NGS HDR Amplicon Window (${design.hdrAmpliconWindow.length} bp):** \`${design.hdrAmpliconWindow}\``,
      "",
      `![[map:${construct.name}]]`
    );

    onLogToTodaysNote(lines.join("\n"), construct.name);
    setLoggedDesignId(design.id);
    setTimeout(
      () => setLoggedDesignId((prev) => (prev === design.id ? null : prev)),
      1800
    );
  };

  const distanceBadgeClass = (dist: number) => {
    if (dist <= 10) {
      return p.isDark
        ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
        : "bg-emerald-50 text-emerald-800 border border-emerald-200";
    }
    if (dist <= 20) {
      return p.isDark
        ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
        : "bg-amber-50 text-amber-800 border border-amber-200";
    }
    return p.isDark
      ? "bg-rose-500/20 text-rose-300 border border-rose-500/35"
      : "bg-rose-50 text-rose-800 border border-rose-200";
  };

  const hdrScoreBadgeClass = (score: number) => {
    if (score >= 70) {
      return p.isDark
        ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
        : "bg-emerald-50 text-emerald-800 border border-emerald-200";
    }
    if (score >= 45) {
      return p.isDark
        ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
        : "bg-amber-50 text-amber-800 border border-amber-200";
    }
    return p.isDark
      ? "bg-rose-500/20 text-rose-300 border border-rose-500/35"
      : "bg-rose-50 text-rose-800 border border-rose-200";
  };

  const result = computation.result;
  const activeSelLen = computeSelectionLength(
    selection,
    seqLen,
    construct.topology
  );

  return (
    <div className={`flex h-full flex-col overflow-y-auto ${p.root}`}>
      {/* Controls Section */}
      <div className={`border-b ${p.border} px-3 py-2.5 space-y-2.5`}>
        {/* Header */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Dna
              className={`h-3.5 w-3.5 shrink-0 ${
                p.isDark ? "text-indigo-400" : "text-indigo-700"
              }`}
            />
            <span className="truncate text-xs font-semibold tracking-tight">
              CRISPR HDR Donor Designer
            </span>
            <MetricHelpPopover
              title="HDR Donor & Silent PAM Blocking"
              body={HDR_HELP_BODY}
              theme={theme}
            />
          </div>
          <span
            className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] ${p.badgeNeutral}`}
          >
            {donorFormat}
          </span>
        </div>

        {/* 1. Edit Mode Pills */}
        <div
          role="tablist"
          aria-label="HDR Edit Mode"
          className={`grid grid-cols-3 gap-1 rounded-md border p-0.5 ${p.border} ${p.surface}`}
        >
          {(
            [
              { id: "substitution", label: "AA / Point" },
              { id: "insertion", label: "Knock-In / Tag" },
              { id: "deletion", label: "Delete" },
            ] as const
          ).map((mode) => {
            const active = editMode === mode.id;
            return (
              <button
                key={mode.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setEditMode(mode.id)}
                className={`cursor-pointer rounded px-1.5 py-1 text-[11px] font-medium transition-colors ${
                  active ? p.chipActive : p.buttonGhost
                }`}
              >
                {mode.label}
              </button>
            );
          })}
        </div>

        {/* Mode-Specific Edit Controls */}
        <div
          className={`rounded-md border px-2.5 py-2 space-y-2 ${p.border} ${p.surface}`}
        >
          {editMode === "substitution" && (
            <>
              <div className="flex items-center justify-between gap-1.5">
                <div className="inline-flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setSubMode("aa")}
                    className={`cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      subMode === "aa" ? p.chipActive : p.chipInactive
                    }`}
                  >
                    AA Mutation
                  </button>
                  <button
                    type="button"
                    onClick={() => setSubMode("dna")}
                    className={`cursor-pointer rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
                      subMode === "dna" ? p.chipActive : p.chipInactive
                    }`}
                  >
                    DNA Position
                  </button>
                </div>

                {subMode === "aa" && egfpFeature && (
                  <button
                    type="button"
                    onClick={() => {
                      setTargetFeatureName(egfpFeature.name);
                      setAaMutation("Y66H");
                    }}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${
                      p.isDark
                        ? "border-teal-500/35 bg-teal-500/15 text-teal-200 hover:bg-teal-500/25"
                        : "border-teal-300 bg-teal-50 text-teal-800 hover:bg-teal-100"
                    }`}
                    title={`Load ${egfpFeature.name} Y66H (eGFP -> BFP chromophore shift) example`}
                  >
                    <Sparkles className="h-2.5 w-2.5" />
                    Try {egfpFeature.name} Y66H
                  </button>
                )}

                {subMode === "dna" && selection && (
                  <button
                    type="button"
                    onClick={applySelectionToDna}
                    className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-medium ${p.buttonSecondary}`}
                    title={`Fill position from current selection (${selection.start + 1}..${selection.end})`}
                  >
                    Use Selection ({selection.start + 1})
                  </button>
                )}
              </div>

              {subMode === "aa" ? (
                <div className="grid grid-cols-2 gap-1.5">
                  <div>
                    <label
                      htmlFor="hdr-cds-feature"
                      className={`mb-0.5 block text-[10px] font-medium ${p.textMuted}`}
                    >
                      CDS Feature
                    </label>
                    <select
                      id="hdr-cds-feature"
                      value={targetFeatureName}
                      onChange={(e) => setTargetFeatureName(e.target.value)}
                      disabled={cdsFeatures.length === 0}
                      className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
                    >
                      {cdsFeatures.length === 0 ? (
                        <option value="">No CDS annotated</option>
                      ) : (
                        cdsFeatures.map((feat) => {
                          const span = getFeatureSpan(feat, seqLen);
                          const aaLen = Math.floor(span.length / 3);
                          return (
                            <option key={feat.id} value={feat.name}>
                              {feat.name} ({aaLen} aa)
                            </option>
                          );
                        })
                      )}
                    </select>
                  </div>
                  <div>
                    <label
                      htmlFor="hdr-aa-mutation"
                      className={`mb-0.5 block text-[10px] font-medium ${p.textMuted}`}
                    >
                      Mutation (e.g. Y66H)
                    </label>
                    <input
                      id="hdr-aa-mutation"
                      type="text"
                      value={aaMutation}
                      onChange={(e) => setAaMutation(e.target.value)}
                      placeholder="Y66H, G12D, Q184*"
                      spellCheck={false}
                      className={`w-full rounded-md px-2 py-1 font-mono text-[11px] ${p.input}`}
                    />
                  </div>
                </div>
              ) : (
                <div className="space-y-1.5">
                  <div className="grid grid-cols-2 gap-1.5">
                    <div>
                      <label
                        htmlFor="hdr-dna-pos"
                        className={`mb-0.5 block text-[10px] font-medium ${p.textMuted}`}
                      >
                        Position (1-based bp)
                      </label>
                      <input
                        id="hdr-dna-pos"
                        type="number"
                        min={1}
                        max={Math.max(1, seqLen)}
                        value={dnaEditPos1}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (!Number.isNaN(v)) {
                            setDnaEditPos1(Math.max(1, Math.min(seqLen, v)));
                          }
                        }}
                        className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
                      />
                    </div>
                    <div>
                      <label
                        htmlFor="hdr-dna-ref-len"
                        className={`mb-0.5 block text-[10px] font-medium ${p.textMuted}`}
                      >
                        Ref Length (bp)
                      </label>
                      <input
                        id="hdr-dna-ref-len"
                        type="number"
                        min={1}
                        max={Math.max(1, seqLen)}
                        value={dnaRefLen}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          if (!Number.isNaN(v)) {
                            setDnaRefLen(Math.max(1, Math.min(seqLen, v)));
                          }
                        }}
                        className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
                      />
                    </div>
                  </div>
                  <div>
                    <label
                      htmlFor="hdr-dna-replacement"
                      className={`mb-0.5 flex items-center justify-between text-[10px] font-medium ${p.textMuted}`}
                    >
                      <span>Replacement DNA (5&prime;→3&prime;)</span>
                      <span className="font-mono tabular-nums">
                        {cleanDnaReplacement.length} bp
                      </span>
                    </label>
                    <input
                      id="hdr-dna-replacement"
                      type="text"
                      value={dnaNewSeq}
                      onChange={(e) => setDnaNewSeq(e.target.value)}
                      placeholder="ACGT..."
                      spellCheck={false}
                      className={`w-full rounded-md px-2 py-1 font-mono text-[11px] uppercase ${p.input}`}
                    />
                  </div>
                </div>
              )}
            </>
          )}

          {editMode === "insertion" && (
            <div className="space-y-2">
              <div className="flex items-end gap-1.5">
                <div className="min-w-0 flex-1">
                  <label
                    htmlFor="hdr-insert-pos"
                    className={`mb-0.5 block text-[10px] font-medium ${p.textMuted}`}
                  >
                    Insertion Site (1-based bp)
                  </label>
                  <input
                    id="hdr-insert-pos"
                    type="number"
                    min={1}
                    max={Math.max(1, seqLen + 1)}
                    value={insertPos1}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!Number.isNaN(v)) {
                        setInsertPos1(Math.max(1, Math.min(seqLen + 1, v)));
                      }
                    }}
                    className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
                  />
                </div>
                {selection && (
                  <button
                    type="button"
                    onClick={applySelectionToInsert}
                    className={`shrink-0 cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium ${p.buttonSecondary}`}
                    title={`Use selection start (${selection.start + 1} bp)`}
                  >
                    Use Selection
                  </button>
                )}
              </div>

              {/* 1-click wet-lab knock-in tag presets */}
              <div>
                <div
                  className={`mb-1 text-[10px] font-medium ${p.textMuted}`}
                >
                  Wet-Lab Tag Presets
                </div>
                <div className="flex flex-wrap gap-1">
                  {KNOCK_IN_TAG_PRESETS.map((preset) => {
                    const isSelected = cleanInsertPayload === preset.sequence;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setInsertPayload(preset.sequence)}
                        title={preset.description}
                        className={`cursor-pointer rounded-md px-2 py-0.5 font-mono text-[10px] font-medium transition-colors ${
                          isSelected ? p.chipActive : p.chipInactive
                        }`}
                      >
                        {preset.label}{" "}
                        <span className="opacity-70">{preset.bp}bp</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label
                  htmlFor="hdr-insert-payload"
                  className={`mb-0.5 flex items-center justify-between text-[10px] font-medium ${p.textMuted}`}
                >
                  <span>DNA Payload (5&prime;→3&prime;)</span>
                  <span className="font-mono tabular-nums">
                    {cleanInsertPayload.length} bp
                    {cleanInsertPayload.length > 0 &&
                    cleanInsertPayload.length % 3 === 0
                      ? ` (${cleanInsertPayload.length / 3} aa)`
                      : ""}
                  </span>
                </label>
                <textarea
                  id="hdr-insert-payload"
                  rows={2}
                  value={insertPayload}
                  onChange={(e) => setInsertPayload(e.target.value)}
                  placeholder="Enter tag or knock-in DNA sequence (5'->3')"
                  spellCheck={false}
                  className={`w-full resize-none rounded-md px-2 py-1 font-mono text-[11px] uppercase leading-snug ${p.input}`}
                />
              </div>
            </div>
          )}

          {editMode === "deletion" && (
            <div className="space-y-1.5">
              <div className="grid grid-cols-2 gap-1.5">
                <div>
                  <label
                    htmlFor="hdr-delete-start"
                    className={`mb-0.5 block text-[10px] font-medium ${p.textMuted}`}
                  >
                    Start (1-based bp)
                  </label>
                  <input
                    id="hdr-delete-start"
                    type="number"
                    min={1}
                    max={Math.max(1, seqLen)}
                    value={deleteStart1}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!Number.isNaN(v)) {
                        setDeleteStart1(Math.max(1, Math.min(seqLen, v)));
                      }
                    }}
                    className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
                  />
                </div>
                <div>
                  <label
                    htmlFor="hdr-delete-len"
                    className={`mb-0.5 block text-[10px] font-medium ${p.textMuted}`}
                  >
                    Delete Length (bp)
                  </label>
                  <input
                    id="hdr-delete-len"
                    type="number"
                    min={1}
                    max={Math.max(1, seqLen - 1)}
                    value={deleteLen}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (!Number.isNaN(v)) {
                        setDeleteLen(
                          Math.max(1, Math.min(Math.max(1, seqLen - 1), v))
                        );
                      }
                    }}
                    className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
                  />
                </div>
              </div>
              {selection && activeSelLen > 0 && (
                <div className="flex items-center justify-between text-[10px]">
                  <span className={`font-mono ${p.textMuted}`}>
                    Map selection: {selection.start + 1}..{selection.end} (
                    {activeSelLen} bp)
                  </span>
                  <button
                    type="button"
                    onClick={applySelectionToDelete}
                    className={`cursor-pointer rounded px-1.5 py-0.5 font-medium ${p.buttonSecondary}`}
                  >
                    Use Selection
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

        {/* 2. Cas Enzyme Pills */}
        <div className="space-y-1">
          <div className="flex flex-wrap gap-1" role="group" aria-label="Cas Nuclease">
            {HDR_CAS_ENZYMES.map((cas) => (
              <button
                key={cas}
                type="button"
                aria-pressed={casEnzyme === cas}
                onClick={() => handleSelectCas(cas)}
                className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  casEnzyme === cas ? p.chipActive : p.chipInactive
                }`}
              >
                {cas}
              </button>
            ))}
          </div>
          <div
            className={`flex items-center justify-between font-mono text-[10px] ${p.textMuted}`}
          >
            <span>
              PAM: <strong className={p.textPrimary}>{casSpec.pam}</strong> (
              {casSpec.pamSide === "3_prime" ? "3'" : "5'"})
            </span>
            <span>Spacer: {casSpec.spacerLength} nt</span>
          </div>
        </div>

        {/* 3. Donor Format & Geometry */}
        <div
          className={`rounded-md border px-2.5 py-2 space-y-2 ${p.border} ${p.surface}`}
        >
          <div className="grid grid-cols-2 gap-1">
            <button
              type="button"
              aria-pressed={donorFormat === "ssODN"}
              onClick={() => setDonorFormat("ssODN")}
              className={`cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                donorFormat === "ssODN" ? p.chipActive : p.chipInactive
              }`}
            >
              ssODN (Oligo)
            </button>
            <button
              type="button"
              aria-pressed={donorFormat === "dsDNA"}
              onClick={() => setDonorFormat("dsDNA")}
              className={`cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium transition-colors ${
                donorFormat === "dsDNA" ? p.chipActive : p.chipInactive
              }`}
            >
              dsDNA (Homology Arms)
            </button>
          </div>

          {donorFormat === "ssODN" ? (
            <div className="space-y-1.5">
              <div className="grid grid-cols-2 gap-1">
                <button
                  type="button"
                  aria-pressed={armSymmetry === "asymmetric"}
                  onClick={() => setArmSymmetry("asymmetric")}
                  className={`cursor-pointer rounded px-1.5 py-1 text-[10px] font-medium transition-colors ${
                    armSymmetry === "asymmetric" ? p.chipActive : p.chipInactive
                  }`}
                  title="Richardson et al. (2016) 36 nt PAM-distal / 91 nt PAM-proximal non-target strand geometry"
                >
                  Asymmetric (36/91 nt)
                </button>
                <button
                  type="button"
                  aria-pressed={armSymmetry === "symmetric"}
                  onClick={() => setArmSymmetry("symmetric")}
                  className={`cursor-pointer rounded px-1.5 py-1 text-[10px] font-medium transition-colors ${
                    armSymmetry === "symmetric" ? p.chipActive : p.chipInactive
                  }`}
                >
                  Symmetric Arms
                </button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                {armSymmetry === "symmetric" && (
                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor="hdr-ssodn-arm-len"
                      className={`text-[10px] ${p.textMuted}`}
                    >
                      Arm (nt)
                    </label>
                    <input
                      id="hdr-ssodn-arm-len"
                      type="number"
                      min={20}
                      max={150}
                      value={ssodnSymArmLen}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        if (!Number.isNaN(v)) {
                          setSsodnSymArmLen(Math.max(20, Math.min(150, v)));
                        }
                      }}
                      className={`w-14 rounded px-1.5 py-0.5 text-center font-mono text-[11px] tabular-nums ${p.input}`}
                    />
                  </div>
                )}

                <div className="flex items-center gap-1 ml-auto">
                  <span className={`text-[10px] ${p.textMuted}`}>Strand:</span>
                  {(["auto", "sense", "antisense"] as const).map((st) => (
                    <button
                      key={st}
                      type="button"
                      aria-pressed={donorStrand === st}
                      onClick={() => setDonorStrand(st)}
                      className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-medium capitalize transition-colors ${
                        donorStrand === st ? p.chipActive : p.chipInactive
                      }`}
                    >
                      {st}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-1.5">
              <div>
                <label
                  htmlFor="hdr-dsdna-left-arm"
                  className={`mb-0.5 block text-[10px] ${p.textMuted}`}
                >
                  Left Arm (bp)
                </label>
                <input
                  id="hdr-dsdna-left-arm"
                  type="number"
                  min={40}
                  max={2000}
                  value={dsdnaLeftArm}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (!Number.isNaN(v)) {
                      setDsdnaLeftArm(Math.max(40, Math.min(2000, v)));
                    }
                  }}
                  className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
                />
              </div>
              <div>
                <label
                  htmlFor="hdr-dsdna-right-arm"
                  className={`mb-0.5 block text-[10px] ${p.textMuted}`}
                >
                  Right Arm (bp)
                </label>
                <input
                  id="hdr-dsdna-right-arm"
                  type="number"
                  min={40}
                  max={2000}
                  value={dsdnaRightArm}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (!Number.isNaN(v)) {
                      setDsdnaRightArm(Math.max(40, Math.min(2000, v)));
                    }
                  }}
                  className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
                />
              </div>
            </div>
          )}

          {/* Blocking, Organism, Genotyping & Max Cut Distance */}
          <div className="grid grid-cols-2 gap-1.5 pt-0.5">
            <div>
              <label
                htmlFor="hdr-host-organism"
                className={`mb-0.5 block text-[10px] ${p.textMuted}`}
              >
                Host Organism
              </label>
              <select
                id="hdr-host-organism"
                value={organism}
                onChange={(e) => setOrganism(e.target.value as TargetOrganism)}
                className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
              >
                {HOST_ORGANISMS.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label
                htmlFor="hdr-max-cut-dist"
                className={`mb-0.5 block text-[10px] ${p.textMuted}`}
              >
                Max Cut Dist (bp)
              </label>
              <input
                id="hdr-max-cut-dist"
                type="number"
                min={1}
                max={200}
                value={maxCutDistance}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (!Number.isNaN(v)) {
                    setMaxCutDistance(Math.max(1, Math.min(200, v)));
                  }
                }}
                className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[11px]">
            <label className="flex cursor-pointer items-center gap-1.5 select-none">
              <input
                type="checkbox"
                checked={preventRecutting}
                onChange={(e) => setPreventRecutting(e.target.checked)}
                className="h-3.5 w-3.5 accent-indigo-500"
              />
              <span>Silent PAM/Seed Block</span>
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 select-none">
              <input
                type="checkbox"
                checked={designGenotypingPrimers}
                onChange={(e) => setDesignGenotypingPrimers(e.target.checked)}
                className="h-3.5 w-3.5 accent-indigo-500"
              />
              <span>Genotyping PCR</span>
            </label>
          </div>
        </div>

        {/* Summary Bar */}
        {result && (
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className={`truncate font-semibold ${p.textPrimary}`}>
              {result.editSummary}
            </span>
            <span
              className={`shrink-0 font-mono tabular-nums ${p.textMuted}`}
            >
              {result.designs.length} design
              {result.designs.length === 1 ? "" : "s"}
            </span>
          </div>
        )}
      </div>

      {/* Results Area */}
      <div className="p-3 space-y-2.5">
        {computation.status === "prompt" && (
          <div
            className={`rounded-lg border border-dashed px-3 py-5 text-center text-[11px] space-y-2 ${p.border} ${p.surface}`}
          >
            <p className={p.textSecondary}>{computation.promptMessage}</p>
            {editMode === "substitution" && subMode === "aa" && egfpFeature && (
              <button
                type="button"
                onClick={() => {
                  setTargetFeatureName(egfpFeature.name);
                  setAaMutation("Y66H");
                }}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium ${p.buttonPrimary}`}
              >
                <Sparkles className="h-3 w-3" />
                Try {egfpFeature.name} Y66H
              </button>
            )}
          </div>
        )}

        {computation.status === "error" && (
          <div
            className={`flex items-start gap-2 rounded-md border px-2.5 py-2 text-[11px] ${
              p.isDark
                ? "border-amber-500/35 bg-amber-500/10 text-amber-300"
                : "border-amber-300 bg-amber-50 text-amber-800"
            }`}
          >
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span>{computation.errorMessage}</span>
          </div>
        )}

        {result &&
          result.warnings.length > 0 &&
          result.warnings.map((w, i) => (
            <div
              key={i}
              className={`flex items-start gap-1.5 rounded-md border px-2.5 py-1.5 text-[11px] ${
                p.isDark
                  ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                  : "border-amber-300 bg-amber-50 text-amber-800"
              }`}
            >
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{w}</span>
            </div>
          ))}

        {result && result.designs.length === 0 && (
          <div
            className={`rounded-lg border px-3 py-4 text-center text-[11px] ${p.border} ${p.surface} ${p.textMuted}`}
          >
            No compatible {casEnzyme} guides found within {maxCutDistance} bp of
            the edit locus. Try increasing Max Cut Distance or switching to a
            PAM-relaxed nuclease (SpRY or xCas9).
          </div>
        )}

        {/* Ranked HDR Candidate Cards */}
        {result &&
          result.designs.map((design, idx) => {
            const { guide, genotypingPrimers: gp } = design;
            const isDonorExpanded = expandedDonorIds.has(design.id);
            const isOligosExpanded = expandedOligoIds.has(design.id);
            const isPcrExpanded = expandedPcrIds.has(design.id);

            const totalVisualUnits = Math.max(
              1,
              design.leftArmLength +
                Math.max(4, design.insertedOrEditedCore.length) +
                design.rightArmLength
            );
            const leftPct = (design.leftArmLength / totalVisualUnits) * 100;
            const corePct =
              (Math.max(4, design.insertedOrEditedCore.length) /
                totalVisualUnits) *
              100;
            const rightPct = Math.max(0, 100 - leftPct - corePct);

            const donorUnit = design.donorFormat === "ssODN" ? "nt" : "bp";
            const fwdParts = guide.cloningOligos
              ? splitOligoHighlight(
                  guide.cloningOligos.forward,
                  guide.spacer.length,
                  false
                )
              : null;
            const revParts = guide.cloningOligos
              ? splitOligoHighlight(
                  guide.cloningOligos.reverse,
                  guide.spacer.length,
                  true
                )
              : null;

            const isAdded = addedDesignId?.id === design.id;
            const isCreated = createdDesignId === design.id;
            const isLogged = loggedDesignId === design.id;

            const isDeletionCore =
              result.editMode === "deletion" &&
              design.insertedOrEditedCore.length === 0;

            return (
              <div
                key={design.id}
                className={`rounded-lg border p-2.5 space-y-2 transition-colors ${p.border} ${p.surfaceElevated}`}
              >
                {/* Clickable Header Row */}
                <button
                  type="button"
                  onClick={() => handleSelectCandidateOnMap(design, result)}
                  aria-label={`Select HDR candidate #${idx + 1}, score ${design.score.toFixed(0)}, cut-to-edit distance ${design.cutToEditDistance} bp`}
                  className={`w-full cursor-pointer rounded-md p-1 -m-1 text-left transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500/50 ${p.surfaceHover}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <div className="flex flex-wrap items-center gap-1">
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-bold tabular-nums ${p.badgeNeutral}`}
                      >
                        #{idx + 1}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-bold tabular-nums ${hdrScoreBadgeClass(
                          design.score
                        )}`}
                        title="Composite HDR design score (0-100)"
                      >
                        HDR {design.score.toFixed(0)}
                      </span>
                      <span
                        className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums ${distanceBadgeClass(
                          design.cutToEditDistance
                        )}`}
                        title={`Distance from Cas cleavage site (bp ${guide.cutPosition + 1}) to edit locus (signed offset ${design.signedCutOffset >= 0 ? "+" : ""}${design.signedCutOffset} bp)`}
                      >
                        <Scissors className="h-2.5 w-2.5" />
                        {design.cutToEditDistance} bp
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5 font-mono text-[10px] tabular-nums">
                      <span className={p.textMuted}>
                        RS2{" "}
                        <strong className={p.textPrimary}>
                          {guide.onTargetScore.toFixed(0)}
                        </strong>
                      </span>
                      <span className={p.textMuted}>
                        Spec{" "}
                        <strong className={p.textPrimary}>
                          {guide.specificityScore.toFixed(0)}
                        </strong>
                      </span>
                      <span
                        className={`inline-flex items-center rounded px-1 py-0.5 ${p.badgeNeutral}`}
                        title={
                          guide.strand === 1
                            ? "Forward (+) strand guide"
                            : "Reverse (-) strand guide"
                        }
                      >
                        {guide.strand === 1 ? (
                          <>
                            <ArrowRight
                              className={`h-2.5 w-2.5 ${
                                p.isDark
                                  ? "text-emerald-400"
                                  : "text-emerald-700"
                              }`}
                            />
                            <span className="sr-only">+</span>
                          </>
                        ) : (
                          <>
                            <ArrowLeft
                              className={`h-2.5 w-2.5 ${
                                p.isDark ? "text-amber-400" : "text-amber-700"
                              }`}
                            />
                            <span className="sr-only">-</span>
                          </>
                        )}
                      </span>
                    </div>
                  </div>

                  {/* Spacer + PAM */}
                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1 font-mono text-[11px] tracking-wide">
                    <div className="flex flex-wrap items-center gap-1">
                      {casSpec.pamSide === "5_prime" && (
                        <span
                          className={`rounded px-1 py-0.5 text-[10px] font-bold ${
                            p.isDark
                              ? "bg-amber-500/20 text-amber-300"
                              : "bg-amber-100 text-amber-800"
                          }`}
                        >
                          {guide.pam}
                        </span>
                      )}
                      <span className="font-semibold break-all">
                        {guide.spacer}
                      </span>
                      {casSpec.pamSide === "3_prime" && (
                        <span
                          className={`rounded px-1 py-0.5 text-[10px] font-bold ${
                            p.isDark
                              ? "bg-amber-500/20 text-amber-300"
                              : "bg-amber-100 text-amber-800"
                          }`}
                        >
                          {guide.pam}
                        </span>
                      )}
                    </div>
                    <span className={`text-[10px] tabular-nums ${p.textMuted}`}>
                      Cut {guide.cutPosition + 1} bp ({guide.strand === 1 ? "+" : "-"})
                    </span>
                  </div>
                </button>

                {/* Silent Blocking Mutation Banner */}
                {renderBlockingBanner(
                  design.blockingMutation,
                  preventRecutting,
                  p.isDark
                )}

                {/* Visual Donor Anatomy Strip */}
                <div
                  className={`rounded-md border px-2 py-1.5 space-y-1.5 ${p.borderSubtle} ${p.surface}`}
                >
                  <div className="flex items-center justify-between gap-1.5 text-[10px]">
                    <span className={`font-medium ${p.textSecondary}`}>
                      Donor Anatomy
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono font-semibold tabular-nums ${p.badgeNeutral}`}
                    >
                      {design.donorLength} {donorUnit} {design.donorFormat} ·{" "}
                      {design.donorStrand}
                    </span>
                  </div>

                  <div
                    className="flex h-2.5 w-full overflow-hidden rounded-full gap-[1px]"
                    role="img"
                    aria-label={`Left arm ${design.leftArmLength} ${donorUnit}, ${isDeletionCore ? `deletion of ${result.refSequence.length} bp` : `edit core ${design.insertedOrEditedCore.length} ${donorUnit}`}, right arm ${design.rightArmLength} ${donorUnit}`}
                  >
                    <div
                      style={{ width: `${leftPct}%` }}
                      className="min-w-[8px] bg-indigo-500/85"
                      title={`Left Arm: ${design.leftArmLength} ${donorUnit}`}
                    />
                    <div
                      style={{ width: `${corePct}%` }}
                      className={`min-w-[10px] ${
                        isDeletionCore ? "bg-rose-500/85" : "bg-emerald-500/90"
                      }`}
                      title={
                        isDeletionCore
                          ? `Deletion junction (Δ${result.refSequence.length} bp)`
                          : `Edited / Inserted Core: ${design.insertedOrEditedCore.length} ${donorUnit}`
                      }
                    />
                    <div
                      style={{ width: `${rightPct}%` }}
                      className="min-w-[8px] bg-teal-500/85"
                      title={`Right Arm: ${design.rightArmLength} ${donorUnit}`}
                    />
                  </div>

                  <div
                    className={`flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] tabular-nums ${p.textMuted}`}
                  >
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block h-2 w-2 rounded-xs bg-indigo-500/85" />
                      L {design.leftArmLength} {donorUnit}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span
                        className={`inline-block h-2 w-2 rounded-xs ${
                          isDeletionCore ? "bg-rose-500/85" : "bg-emerald-500/90"
                        }`}
                      />
                      {isDeletionCore
                        ? `Δ${result.refSequence.length} bp`
                        : `Edit ${design.insertedOrEditedCore.length} ${donorUnit}`}
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <span className="inline-block h-2 w-2 rounded-xs bg-teal-500/85" />
                      R {design.rightArmLength} {donorUnit}
                    </span>
                  </div>
                </div>

                {/* RFLP Screening Chips */}
                {design.rflpChanges.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className={`text-[10px] font-medium ${p.textMuted}`}>
                      RFLP:
                    </span>
                    {design.rflpChanges.slice(0, 8).map((rflp, ri) => (
                      <span
                        key={`${rflp.enzyme}-${rflp.position}-${ri}`}
                        title={`${rflp.change === "gained" ? "Gained" : "Lost"} ${rflp.enzyme} site (${rflp.site}) at bp ${rflp.position + 1}`}
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                          rflp.change === "gained"
                            ? p.isDark
                              ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                              : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                            : p.isDark
                              ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
                              : "bg-amber-50 text-amber-800 border border-amber-200"
                        }`}
                      >
                        {rflp.change === "gained" ? "+" : "-"}
                        {rflp.enzyme}
                      </span>
                    ))}
                  </div>
                )}

                {/* Order-Ready Donor Sequence Box */}
                <div
                  className={`rounded-md border px-2 py-1.5 space-y-1 ${p.borderSubtle} ${p.surface}`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className={`text-[10px] font-medium ${p.textMuted}`}>
                      Order-Ready Donor (5&prime;→3&prime;)
                    </span>
                    <div className="flex items-center gap-1">
                      {design.donorSequence.length > 68 && (
                        <button
                          type="button"
                          onClick={() =>
                            toggleSetMember(setExpandedDonorIds, design.id)
                          }
                          className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-medium ${p.buttonGhost}`}
                        >
                          {isDonorExpanded ? "Collapse" : "Expand"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleCopyDonor(design)}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${p.buttonSecondary}`}
                        title="Copy 5'->3' HDR donor sequence"
                      >
                        {copiedDonorId === design.id ? (
                          <Check
                            className={`h-2.5 w-2.5 ${
                              p.isDark ? "text-emerald-400" : "text-emerald-700"
                            }`}
                          />
                        ) : (
                          <Copy className="h-2.5 w-2.5" />
                        )}
                        {copiedDonorId === design.id ? "Copied" : "Copy Donor"}
                      </button>
                    </div>
                  </div>

                  {isDonorExpanded ? (
                    <div className="break-all font-mono text-[10px] leading-relaxed select-all">
                      <span
                        className={
                          p.isDark ? "text-indigo-300" : "text-indigo-700"
                        }
                      >
                        {design.leftArmSequence}
                      </span>
                      {design.insertedOrEditedCore && (
                        <span
                          className={`rounded-[2px] px-[2px] font-bold ${
                            p.isDark
                              ? "bg-emerald-500/25 text-emerald-200"
                              : "bg-emerald-100 text-emerald-900"
                          }`}
                        >
                          {design.insertedOrEditedCore}
                        </span>
                      )}
                      <span
                        className={p.isDark ? "text-teal-300" : "text-teal-700"}
                      >
                        {design.rightArmSequence}
                      </span>
                    </div>
                  ) : (
                    <div
                      className="truncate font-mono text-[10px] select-all"
                      title={design.donorSequence}
                    >
                      {design.donorSequence}
                    </div>
                  )}
                </div>

                {/* Collapsible Guide Cloning Oligos */}
                {guide.cloningOligos && fwdParts && revParts && (
                  <div
                    className={`rounded-md border ${p.borderSubtle} ${p.surface}`}
                  >
                    <div className="flex items-center justify-between gap-1 px-2 py-1">
                      <button
                        type="button"
                        aria-expanded={isOligosExpanded}
                        onClick={() =>
                          toggleSetMember(setExpandedOligoIds, design.id)
                        }
                        className={`flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left text-[11px] font-medium ${p.textSecondary}`}
                      >
                        {isOligosExpanded ? (
                          <ChevronDown className="h-3 w-3 shrink-0" />
                        ) : (
                          <ChevronRight className="h-3 w-3 shrink-0" />
                        )}
                        <span className="truncate">
                          Guide Cloning Oligos ({guide.cloningOligos.vector})
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCopyGuideOligos(design)}
                        className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${p.buttonSecondary}`}
                      >
                        {copiedOligoId === design.id ? (
                          <Check
                            className={`h-2.5 w-2.5 ${
                              p.isDark ? "text-emerald-400" : "text-emerald-700"
                            }`}
                          />
                        ) : (
                          <Copy className="h-2.5 w-2.5" />
                        )}
                        {copiedOligoId === design.id ? "Copied" : "Copy"}
                      </button>
                    </div>
                    {isOligosExpanded && (
                      <div
                        className={`border-t px-2 py-1.5 font-mono text-[10px] leading-relaxed space-y-0.5 ${p.borderSubtle}`}
                      >
                        <div className="break-all">
                          <span className={p.textMuted}>Top: </span>
                          {fwdParts.prefix && (
                            <span
                              className={
                                p.isDark
                                  ? "font-semibold text-indigo-300"
                                  : "font-semibold text-indigo-700"
                              }
                            >
                              {fwdParts.prefix}
                            </span>
                          )}
                          <span>{fwdParts.core}</span>
                        </div>
                        <div className="break-all">
                          <span className={p.textMuted}>Bot: </span>
                          {revParts.prefix && (
                            <span
                              className={
                                p.isDark
                                  ? "font-semibold text-teal-300"
                                  : "font-semibold text-teal-700"
                              }
                            >
                              {revParts.prefix}
                            </span>
                          )}
                          <span>{revParts.core}</span>
                          {revParts.suffix && (
                            <span
                              className={
                                p.isDark
                                  ? "font-semibold text-teal-300"
                                  : "font-semibold text-teal-700"
                              }
                            >
                              {revParts.suffix}
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Collapsible Flanking Genotyping PCR Primers + ICE/NGS Amplicon */}
                {gp && (
                  <div
                    className={`rounded-md border ${p.borderSubtle} ${p.surface}`}
                  >
                    <div className="flex items-center justify-between gap-1 px-2 py-1">
                      <button
                        type="button"
                        aria-expanded={isPcrExpanded}
                        onClick={() =>
                          toggleSetMember(setExpandedPcrIds, design.id)
                        }
                        className={`flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left text-[11px] font-medium ${p.textSecondary}`}
                      >
                        {isPcrExpanded ? (
                          <ChevronDown className="h-3 w-3 shrink-0" />
                        ) : (
                          <ChevronRight className="h-3 w-3 shrink-0" />
                        )}
                        <span className="truncate">Genotyping PCR Primers</span>
                      </button>
                      <span
                        className={`shrink-0 font-mono text-[10px] tabular-nums ${p.textMuted}`}
                      >
                        WT {gp.wtAmpliconLength} → HDR {gp.hdrAmpliconLength} bp
                      </span>
                    </div>

                    {isPcrExpanded && (
                      <div
                        className={`border-t px-2 py-1.5 space-y-1.5 ${p.borderSubtle}`}
                      >
                        <div className="font-mono text-[10px] space-y-1">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 break-all">
                              <span className={p.textMuted}>Fwd: </span>
                              <span>{gp.forward}</span>
                            </div>
                            <span
                              className={`shrink-0 tabular-nums ${p.textMuted}`}
                            >
                              {gp.forwardTm.toFixed(1)}°C
                            </span>
                          </div>
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 break-all">
                              <span className={p.textMuted}>Rev: </span>
                              <span>{gp.reverse}</span>
                            </div>
                            <span
                              className={`shrink-0 tabular-nums ${p.textMuted}`}
                            >
                              {gp.reverseTm.toFixed(1)}°C
                            </span>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-0.5">
                          <button
                            type="button"
                            onClick={() =>
                              selectRangeOnMap(gp.forwardStart, gp.reverseEnd)
                            }
                            className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-medium ${p.buttonGhost}`}
                          >
                            Highlight Amplicon
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void handleCopyGenotypingPrimers(design)
                            }
                            className={`inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium ${p.buttonSecondary}`}
                          >
                            {copiedPcrId === design.id ? (
                              <Check
                                className={`h-2.5 w-2.5 ${
                                  p.isDark
                                    ? "text-emerald-400"
                                    : "text-emerald-700"
                                }`}
                              />
                            ) : (
                              <Copy className="h-2.5 w-2.5" />
                            )}
                            {copiedPcrId === design.id
                              ? "Copied"
                              : "Copy Primers"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Copy ICE / NGS HDR Amplicon Button */}
                {design.hdrAmpliconWindow && (
                  <div className="flex items-center justify-between gap-2">
                    <span className={`font-mono text-[10px] ${p.textMuted}`}>
                      ICE/NGS HDR Reference ({design.hdrAmpliconWindow.length}{" "}
                      bp)
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopyAmplicon(design)}
                      className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-medium ${p.buttonSecondary}`}
                      title="Copy ~250 bp edited HDR amplicon for Sanger ICE or Amplicon NGS QC"
                    >
                      {copiedAmpliconId === design.id ? (
                        <Check
                          className={`h-3 w-3 ${
                            p.isDark ? "text-emerald-400" : "text-emerald-700"
                          }`}
                        />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {copiedAmpliconId === design.id
                        ? "Copied Amplicon"
                        : "Copy ICE/NGS HDR Amplicon"}
                    </button>
                  </div>
                )}

                {/* Candidate-specific warnings */}
                {design.warnings.length > 0 && (
                  <div className="space-y-1">
                    {design.warnings.map((w, wi) => (
                      <p
                        key={wi}
                        className={`flex items-start gap-1 text-[10px] leading-snug ${
                          p.isDark ? "text-amber-300/90" : "text-amber-800"
                        }`}
                      >
                        <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                        <span>{w}</span>
                      </p>
                    ))}
                  </div>
                )}

                {/* Action Row */}
                <div
                  className={`flex flex-wrap items-center justify-end gap-1.5 border-t pt-2 ${p.borderSubtle}`}
                >
                  <button
                    type="button"
                    onClick={() => handleAddDonorAndOligos(design, idx, result)}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${p.buttonSecondary}`}
                    title="Add HDR donor, guide cloning oligos, and genotyping PCR primers to construct oligo list"
                  >
                    {isAdded ? (
                      <Check
                        className={`h-3 w-3 ${
                          p.isDark ? "text-emerald-400" : "text-emerald-700"
                        }`}
                      />
                    ) : (
                      <Plus className="h-3 w-3" />
                    )}
                    {isAdded
                      ? `Added (${addedDesignId.count})`
                      : "Add Donor + Oligos"}
                  </button>

                  {onCreateConstruct && (
                    <button
                      type="button"
                      onClick={() => handleCreateEditedPlasmid(design, result)}
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${p.buttonPrimary}`}
                      title="Create a new edited construct with this HDR edit + blocking mutation applied"
                    >
                      {isCreated ? (
                        <Check className="h-3 w-3" />
                      ) : (
                        <CopyPlus className="h-3 w-3" />
                      )}
                      {isCreated ? "Created" : "Create Edited Plasmid"}
                    </button>
                  )}

                  {onLogToTodaysNote && (
                    <button
                      type="button"
                      onClick={() =>
                        handleLogCandidateToNote(design, idx, result)
                      }
                      className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${p.buttonSecondary}`}
                      title="Append guide, HDR donor, blocking mutation, and genotyping primers to Today's Note"
                    >
                      {isLogged ? (
                        <Check
                          className={`h-3 w-3 ${
                            p.isDark ? "text-emerald-400" : "text-emerald-700"
                          }`}
                        />
                      ) : (
                        <BookPlus className="h-3 w-3" />
                      )}
                      {isLogged ? "Logged" : "Log to Note"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
      </div>
    </div>
  );
};
