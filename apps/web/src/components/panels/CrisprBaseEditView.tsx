import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookPlus,
  Check,
  Copy,
  Crosshair,
  Dna,
  FilePlus2,
  Plus,
  Sparkles,
} from "lucide-react";
import {
  BASE_EDITOR_PRESETS,
  designBaseEditing,
  type BaseEditBystander,
  type BaseEditMode,
  type BaseEditingCandidate,
  type BaseEditingDesignResult,
  type BaseEditorPresetId,
  type Construct,
  type Feature,
  type Primer,
} from "@pstash/bio-core";
import { useWorkbenchStore } from "../../store/workbench-store";
import {
  copyToClipboard,
  getFeatureSpan,
  getPanelPalette,
  isDnaConstruct,
} from "./panelTheme";
import { MetricHelpPopover, NonDnaGuard } from "./MetricHelpPopover";

export interface CrisprBaseEditViewProps {
  construct: Construct;
  selection: { start: number; end: number; wrapsOrigin?: boolean } | null;
  theme: "dark" | "light";
  onSelectRange: (start: number, end: number) => void;
  onAddPrimer: (primer: Primer) => void;
  onCreateConstruct?: (construct: Construct) => void;
  onSwitchToHdr?: (prefill: {
    editMode: "substitution";
    targetFeatureName?: string;
    aaMutation?: string;
    editPosition?: number;
    newSequence?: string;
  }) => void;
  onLogToTodaysNote?: (
    sectionMarkdown: string,
    linkedConstructName?: string
  ) => void;
}

type BaseEditCloningVector =
  | "auto"
  | "pX330_BbsI"
  | "lentiCRISPRv2_BsmBI"
  | "pX601_BsaI"
  | "none";

type DnaBase = "A" | "C" | "G" | "T";

const DNA_BASES: readonly DnaBase[] = ["A", "C", "G", "T"];

const EDITOR_PRESET_OPTIONS: ReadonlyArray<{
  id: BaseEditorPresetId;
  label: string;
}> = [
  { id: "auto", label: "Auto (All Compatible)" },
  { id: "BE4max", label: "BE4max (CBE · NGG · win 4–8)" },
  { id: "YE1-BE4max", label: "YE1-BE4max (Narrow 5–7 · NGG)" },
  { id: "ABE8e", label: "ABE8e (ABE · NGG · win 4–8)" },
  { id: "CBE-SpG", label: "CBE-SpG (NGN · win 4–8)" },
  { id: "ABE-SpG", label: "ABE-SpG (NGN · win 4–8)" },
  { id: "CBE-SpRY", label: "CBE-SpRY (NRN · win 4–8)" },
  { id: "ABE8e-SpRY", label: "ABE8e-SpRY (NRN · win 4–8)" },
  { id: "SaBE4", label: "SaBE4 (SaCas9 CBE · NNGRRT)" },
  { id: "SaABE8e", label: "SaABE8e (SaCas9 ABE · NNGRRT)" },
];

const CLONING_VECTOR_OPTIONS: ReadonlyArray<{
  id: BaseEditCloningVector;
  label: string;
}> = [
  { id: "auto", label: "Auto (Vector by Cas)" },
  { id: "pX330_BbsI", label: "pX330 (BbsI)" },
  { id: "lentiCRISPRv2_BsmBI", label: "lentiCRISPRv2 (BsmBI)" },
  { id: "pX601_BsaI", label: "pX601 (SaCas9 BsaI)" },
  { id: "none", label: "None (Spacer Only)" },
];

const BASE_EDIT_HELP_BODY = (
  <div className="space-y-1.5">
    <p>
      <strong>Mutation-First Base Editing</strong> places your desired nucleotide
      or amino-acid transition inside the deaminase activity window without
      double-strand breaks.
    </p>
    <p>
      <strong>CBE</strong> catalyzes <code>C→T</code> (<code>G→A</code> on
      opposite strand); <strong>ABE</strong> catalyzes <code>A→G</code> (
      <code>T→C</code> on opposite strand). Transversions require{" "}
      <strong>HDR</strong> or Prime Editing.
    </p>
    <p>
      <strong>Purity Score (0–100)</strong> penalizes editable bystander bases
      in the core window (e.g. positions 4–8; or narrowed 5–7 for{" "}
      <code>YE1-BE4max</code>) and fringe positions.{" "}
      <strong>iSTOP</strong> targets <code>CAA/CAG/CGA/TGG</code> codons to
      induce premature stops in the ideal <strong>5%–65% NMD KO zone</strong>.
    </p>
  </div>
);

function formatArrow(label: string): string {
  return label.replace(/->/g, "→");
}

function classifyDnaTransition(
  refBase: string,
  altBase: DnaBase
): {
  kind: "cbe" | "abe" | "transversion" | "same";
  label: string;
  detail: string;
} {
  const r = refBase.toUpperCase();
  if (r === altBase) {
    return { kind: "same", label: "No change", detail: "Pick a different base" };
  }
  if ((r === "C" && altBase === "T") || (r === "G" && altBase === "A")) {
    return {
      kind: "cbe",
      label: "CBE Transition",
      detail: `${r}→${altBase} (Cytosine Base Editor)`,
    };
  }
  if ((r === "A" && altBase === "G") || (r === "T" && altBase === "C")) {
    return {
      kind: "abe",
      label: "ABE Transition",
      detail: `${r}→${altBase} (Adenine Base Editor)`,
    };
  }
  return {
    kind: "transversion",
    label: "Transversion",
    detail: `${r}→${altBase} is not CBE/ABE — use HDR donor`,
  };
}

function pickDefaultAltBase(refBase: string): DnaBase {
  switch (refBase.toUpperCase()) {
    case "C":
      return "T";
    case "G":
      return "A";
    case "A":
      return "G";
    case "T":
      return "C";
    default:
      return "T";
  }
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
  const strictCds = cdsFeatures.filter((f) => f.type === "CDS");
  const pool = strictCds.length > 0 ? strictCds : cdsFeatures;
  let best = pool[0];
  let bestLen = getFeatureSpan(best, seqLen).length;
  for (let i = 1; i < pool.length; i++) {
    const len = getFeatureSpan(pool[i], seqLen).length;
    if (len > bestLen) {
      best = pool[i];
      bestLen = len;
    }
  }
  return best.name;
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

function isSaEditorPreset(preset: BaseEditorPresetId): boolean {
  return preset === "SaBE4" || preset === "SaABE8e";
}

export const CrisprBaseEditView: React.FC<CrisprBaseEditViewProps> = ({
  construct,
  selection,
  theme,
  onSelectRange,
  onAddPrimer,
  onCreateConstruct,
  onSwitchToHdr,
  onLogToTodaysNote,
}) => {
  const p = getPanelPalette(theme);
  const seqLen = construct.sequence.length;

  const cdsFeatures = useMemo<Feature[]>(() => {
    return construct.features.filter(
      (f) =>
        f.segments.length > 0 &&
        (f.type === "CDS" ||
          f.type === "reporter" ||
          f.type === "resistance" ||
          (f.type === "gene" && f.translationTable !== undefined))
    );
  }, [construct.features]);

  const egfpFeature = useMemo<Feature | undefined>(
    () => pickEgfpFeature(cdsFeatures),
    [cdsFeatures]
  );

  const [mode, setMode] = useState<BaseEditMode>(() =>
    cdsFeatures.length > 0 ? "aa_mutation" : "dna_substitution"
  );
  const [targetFeatureName, setTargetFeatureName] = useState<string>(() =>
    pickPrimaryCdsName(cdsFeatures, seqLen)
  );
  const [aaMutation, setAaMutation] = useState<string>("");

  const initialBp1 = useMemo(() => {
    if (selection && seqLen > 0) {
      return Math.max(1, Math.min(seqLen, selection.start + 1));
    }
    return 1;
  }, [selection, seqLen]);

  const [bpInput, setBpInput] = useState<string>(() => String(initialBp1));
  const [altBase, setAltBase] = useState<DnaBase>(() => {
    const ch = construct.sequence[Math.max(0, initialBp1 - 1)] ?? "C";
    return pickDefaultAltBase(ch);
  });

  const [editorPreset, setEditorPreset] = useState<BaseEditorPresetId>("auto");
  const [cleanOnly, setCleanOnly] = useState<boolean>(false);
  const [includePamRelaxed, setIncludePamRelaxed] = useState<boolean>(true);
  const [cloningVector, setCloningVector] =
    useState<BaseEditCloningVector>("auto");

  // UI feedback states
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [addedOligoId, setAddedOligoId] = useState<string | null>(null);
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [loggedId, setLoggedId] = useState<string | null>(null);
  const [loggedHeader, setLoggedHeader] = useState<boolean>(false);

  // Track selections initiated by clicking inside this panel so we don't overwrite DNA bp input
  const lastSelfSelectionRef = useRef<{ start: number; end: number } | null>(
    null
  );

  const selectOnMap = (start: number, end: number) => {
    lastSelfSelectionRef.current = { start, end };
    onSelectRange(start, end);
  };

  // Reset construct-scoped state on construct.id change
  useEffect(() => {
    const primary = pickPrimaryCdsName(cdsFeatures, construct.sequence.length);
    setTargetFeatureName(primary);
    setMode((prev) =>
      cdsFeatures.length === 0 && prev !== "dna_substitution"
        ? "dna_substitution"
        : prev
    );
    setAaMutation("");
    const nextBp =
      selection && construct.sequence.length > 0
        ? Math.max(1, Math.min(construct.sequence.length, selection.start + 1))
        : 1;
    setBpInput(String(nextBp));
    const refCh = construct.sequence[Math.max(0, nextBp - 1)] ?? "C";
    setAltBase(pickDefaultAltBase(refCh));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [construct.id]);

  // Repair targetFeatureName only if removed from features list
  useEffect(() => {
    if (
      cdsFeatures.length > 0 &&
      !cdsFeatures.some((f) => f.name === targetFeatureName)
    ) {
      setTargetFeatureName(pickPrimaryCdsName(cdsFeatures, seqLen));
    }
  }, [cdsFeatures, targetFeatureName, seqLen]);

  // Sync external plasmid map selections into DNA Edit bp position
  useEffect(() => {
    if (!selection || seqLen === 0) return;
    const selfSel = lastSelfSelectionRef.current;
    if (
      selfSel &&
      selfSel.start === selection.start &&
      selfSel.end === selection.end
    ) {
      lastSelfSelectionRef.current = null;
      return;
    }
    const bp1 = Math.max(1, Math.min(seqLen, selection.start + 1));
    setBpInput(String(bp1));
    const refCh = (construct.sequence[bp1 - 1] ?? "C").toUpperCase();
    setAltBase((prev) => (prev === refCh ? pickDefaultAltBase(refCh) : prev));
  }, [selection, seqLen, construct.sequence]);

  // Resolved 1-based and 0-based position for DNA Edit
  const parsedBp1 = useMemo(() => {
    if (seqLen === 0) return 1;
    const n = Number.parseInt(bpInput, 10);
    if (!Number.isFinite(n)) return 1;
    return Math.max(1, Math.min(seqLen, n));
  }, [bpInput, seqLen]);

  const editPosition0 = Math.max(0, parsedBp1 - 1);
  const refBaseAtPos = (construct.sequence[editPosition0] ?? "N").toUpperCase();

  // Keep altBase distinct from refBase when user edits bp position
  useEffect(() => {
    if (altBase === refBaseAtPos && DNA_BASES.includes(refBaseAtPos as DnaBase)) {
      setAltBase(pickDefaultAltBase(refBaseAtPos));
    }
  }, [altBase, refBaseAtPos]);

  const dnaClassification = useMemo(
    () => classifyDnaTransition(refBaseAtPos, altBase),
    [refBaseAtPos, altBase]
  );

  const normalizedAaMutation = aaMutation.trim().replace(/^p\./i, "");

  // Ready state check before running engine
  const canDesign = useMemo(() => {
    if (!isDnaConstruct(construct) || seqLen < 20) return false;
    if (mode === "aa_mutation") {
      return Boolean(targetFeatureName && normalizedAaMutation.length > 0);
    }
    if (mode === "knockout_stop") {
      return Boolean(targetFeatureName);
    }
    return seqLen > 0 && altBase !== refBaseAtPos;
  }, [
    construct,
    seqLen,
    mode,
    targetFeatureName,
    normalizedAaMutation,
    altBase,
    refBaseAtPos,
  ]);

  const designResult = useMemo<BaseEditingDesignResult | null>(() => {
    if (!canDesign) return null;
    try {
      return designBaseEditing(construct, {
        mode,
        editorPreset,
        includePamRelaxed: editorPreset === "auto" ? includePamRelaxed : undefined,
        targetFeatureName:
          mode === "aa_mutation" || mode === "knockout_stop"
            ? targetFeatureName
            : undefined,
        aaMutation: mode === "aa_mutation" ? normalizedAaMutation : undefined,
        editPosition: mode === "dna_substitution" ? editPosition0 : undefined,
        altBase: mode === "dna_substitution" ? altBase : undefined,
        cleanOnly,
        cloningVector: cloningVector === "auto" ? undefined : cloningVector,
        maxDesigns: 15,
      });
    } catch (err) {
      return {
        constructId: construct.id,
        mode,
        requestedEditSummary:
          mode === "aa_mutation"
            ? `${targetFeatureName} ${normalizedAaMutation}`
            : mode === "knockout_stop"
              ? `${targetFeatureName} iSTOP`
              : `bp ${parsedBp1} ${refBaseAtPos}→${altBase}`,
        feasible: false,
        infeasibilityReason:
          err instanceof Error
            ? err.message
            : "Base editing design encountered an unexpected error.",
        suggestedFallback: "hdr",
        candidates: [],
        warnings: [],
      };
    }
  }, [
    canDesign,
    construct,
    mode,
    editorPreset,
    includePamRelaxed,
    targetFeatureName,
    normalizedAaMutation,
    editPosition0,
    altBase,
    cleanOnly,
    cloningVector,
    parsedBp1,
    refBaseAtPos,
  ]);

  if (!isDnaConstruct(construct)) {
    return (
      <NonDnaGuard
        construct={construct}
        panelName="CRISPR Base Editing"
        theme={theme}
      />
    );
  }

  const handleSelectEditorPreset = (next: BaseEditorPresetId) => {
    setEditorPreset(next);
    if (
      isSaEditorPreset(next) &&
      (cloningVector === "pX330_BbsI" ||
        cloningVector === "lentiCRISPRv2_BsmBI")
    ) {
      setCloningVector("pX601_BsaI");
    } else if (next === "auto" && cloningVector === "pX601_BsaI") {
      setCloningVector("auto");
    } else if (
      next !== "auto" &&
      !isSaEditorPreset(next) &&
      cloningVector === "pX601_BsaI"
    ) {
      setCloningVector("pX330_BbsI");
    }
  };

  const handleUseSelection = () => {
    if (!selection || seqLen === 0) return;
    const bp1 = Math.max(1, Math.min(seqLen, selection.start + 1));
    setBpInput(String(bp1));
    const refCh = (construct.sequence[bp1 - 1] ?? "C").toUpperCase();
    if (altBase === refCh) {
      setAltBase(pickDefaultAltBase(refCh));
    }
  };

  const handleApplyDemoChip = (mutation: string) => {
    if (!egfpFeature) return;
    setMode("aa_mutation");
    setTargetFeatureName(egfpFeature.name);
    setAaMutation(mutation);
    setEditorPreset("auto");
    setCleanOnly(false);
  };

  const handleSwitchToHdr = () => {
    if (!onSwitchToHdr) return;
    if (mode === "aa_mutation") {
      onSwitchToHdr({
        editMode: "substitution",
        targetFeatureName: targetFeatureName || undefined,
        aaMutation: normalizedAaMutation || undefined,
      });
    } else if (mode === "dna_substitution") {
      onSwitchToHdr({
        editMode: "substitution",
        editPosition: editPosition0,
        newSequence: altBase,
      });
    } else {
      onSwitchToHdr({
        editMode: "substitution",
        targetFeatureName: targetFeatureName || undefined,
      });
    }
  };

  const handleCopyCandidate = async (candidate: BaseEditingCandidate) => {
    const { guide } = candidate;
    const text = guide.cloningOligos
      ? `${candidate.editorId}_${candidate.targetAaChange ?? `bp${candidate.targetConstructPosition + 1}`}_F (${guide.cloningOligos.vector}):\t${guide.cloningOligos.forward}\n${candidate.editorId}_${candidate.targetAaChange ?? `bp${candidate.targetConstructPosition + 1}`}_R (${guide.cloningOligos.vector}):\t${guide.cloningOligos.reverse}`
      : `${guide.spacer} (PAM: ${guide.pam}, ${candidate.editorId})`;
    await copyToClipboard(text);
    setCopiedId(candidate.id);
    setTimeout(
      () => setCopiedId((prev) => (prev === candidate.id ? null : prev)),
      1600
    );
  };

  const handleAddCandidateToOligos = (
    candidate: BaseEditingCandidate,
    rankIdx: number
  ) => {
    const { guide } = candidate;
    const tag = (
      candidate.targetAaChange ?? `bp${candidate.targetConstructPosition + 1}`
    ).replace(/[^A-Za-z0-9*_]+/g, "");
    const baseName = `${candidate.editorId}_${tag}_g${rankIdx + 1}`;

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
      const fwdPrimer: Primer = {
        id: `oligo-be-${candidate.id}-fwd-${Date.now()}`,
        name: `${baseName}_F`,
        sequence: guide.cloningOligos.forward,
        start: guide.start,
        end: guide.end,
        strand: guide.strand,
        tailLength: fwdTailLen,
        gcPercent: guide.gcPercent,
        color: candidate.editorClass === "CBE" ? "#06B6D4" : "#8B5CF6",
        notes: `${candidate.editorName} top oligo (${guide.cloningOligos.vector}; ${formatArrow(candidate.targetStrandEdit)}; purity ${Math.round(candidate.purityScore)}/100; RS2 ${guide.onTargetScore.toFixed(1)})`,
      };
      const revPrimer: Primer = {
        id: `oligo-be-${candidate.id}-rev-${Date.now() + 1}`,
        name: `${baseName}_R`,
        sequence: guide.cloningOligos.reverse,
        start: guide.start,
        end: guide.end,
        strand: guide.strand === 1 ? -1 : 1,
        tailLength: revParts.prefix.length,
        ...(revParts.suffix.length > 0
          ? { threePrimeTailLength: revParts.suffix.length }
          : {}),
        gcPercent: guide.gcPercent,
        color: candidate.editorClass === "CBE" ? "#0891B2" : "#7C3AED",
        notes: `${candidate.editorName} bottom oligo (${guide.cloningOligos.vector}; ${formatArrow(candidate.targetStrandEdit)}; purity ${Math.round(candidate.purityScore)}/100; RS2 ${guide.onTargetScore.toFixed(1)})`,
      };
      onAddPrimer(fwdPrimer);
      onAddPrimer(revPrimer);
    } else {
      const spacerPrimer: Primer = {
        id: `oligo-be-${candidate.id}-${Date.now()}`,
        name: baseName,
        sequence: guide.spacer,
        start: guide.start,
        end: guide.end,
        strand: guide.strand,
        gcPercent: guide.gcPercent,
        color: candidate.editorClass === "CBE" ? "#06B6D4" : "#8B5CF6",
        notes: `${candidate.editorName} protospacer (PAM ${guide.pam}; ${formatArrow(candidate.targetStrandEdit)}; purity ${Math.round(candidate.purityScore)}/100)`,
      };
      onAddPrimer(spacerPrimer);
    }

    setAddedOligoId(candidate.id);
    setTimeout(
      () => setAddedOligoId((prev) => (prev === candidate.id ? null : prev)),
      1600
    );
  };

  const handlePreviewEditedPlasmid = (candidate: BaseEditingCandidate) => {
    if (!onCreateConstruct) return;
    const now = new Date().toISOString();
    const editTag =
      candidate.targetAaChange ??
      `${candidate.targetStrandEdit.replace("->", "to")}_bp${candidate.targetConstructPosition + 1}`;
    const safeTag = editTag.replace(/[^A-Za-z0-9*_.-]+/g, "_");
    const editedConstruct: Construct = {
      ...construct,
      id: `construct-be-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: `${construct.name}_${safeTag}`,
      sequence: candidate.editedConstructSequence,
      alignments: [],
      history: [
        ...construct.history,
        {
          id: `hist-be-${Date.now()}`,
          timestamp: now,
          operation: "crispr_edit",
          summary: `Base edit (${candidate.editorId}): ${
            candidate.targetAaChange ? `${candidate.targetAaChange} · ` : ""
          }${formatArrow(candidate.targetStrandEdit)} at bp ${candidate.targetConstructPosition + 1}`,
          parentIds: [construct.id],
          parentNames: [construct.name],
          parameters: {
            editorId: candidate.editorId,
            editorClass: candidate.editorClass,
            spacer: candidate.guide.spacer,
            pam: candidate.guide.pam,
            targetConstructPosition: candidate.targetConstructPosition,
            targetSpacerPosition: candidate.targetSpacerPosition,
            purityScore: candidate.purityScore,
            bystanderCount: candidate.bystanders.length,
          },
        },
      ],
      metadata: {
        ...construct.metadata,
        createdAt: now,
        updatedAt: now,
        tags: Array.from(
          new Set([
            ...(construct.metadata.tags ?? []),
            "base-edited",
            candidate.editorClass.toLowerCase(),
          ])
        ),
      },
    };
    onCreateConstruct(editedConstruct);
    setCreatedId(candidate.id);
    setTimeout(
      () => setCreatedId((prev) => (prev === candidate.id ? null : prev)),
      1800
    );
  };

  const handleLogToNote = (
    candidatesToLog: BaseEditingCandidate[],
    singleCandidateId?: string
  ) => {
    if (candidatesToLog.length === 0) return;
    const modeLabel =
      mode === "aa_mutation"
        ? `AA Mutation (${targetFeatureName} ${aaMutation.trim()})`
        : mode === "knockout_stop"
          ? `iSTOP Knockout (${targetFeatureName})`
          : `DNA Edit (bp ${parsedBp1} ${refBaseAtPos}→${altBase})`;

    const lines: string[] = [
      `### CRISPR Base Editing Design — [[@${construct.name}]]`,
      "",
      `- **Target Construct:** [[@${construct.name}]] (${seqLen.toLocaleString()} bp)`,
      `- **Mode:** ${modeLabel} · **Editor Filter:** \`${editorPreset}\``,
      "",
      `| Rank | Editor | Target Edit | Spacer (5'→3') + PAM | Target Pos | Purity | RS2 | Bystanders | Oligos |`,
      `| ---: | --- | --- | --- | ---: | ---: | ---: | --- | --- |`,
    ];

    candidatesToLog.forEach((c, idx) => {
      const editText = c.targetAaChange
        ? `${c.targetAaChange} (${formatArrow(c.targetStrandEdit)})`
        : formatArrow(c.targetStrandEdit);
      const bystanderText =
        c.bystanders.length === 0
          ? "Clean (0)"
          : c.bystanders
              .map(
                (b) =>
                  `pos${b.spacerPosition} ${b.refBase}→${b.editedBase} (${
                    b.aaChange ? `${b.aaChange} ` : ""
                  }${b.impact})`
              )
              .join("; ");
      const oligoText = c.guide.cloningOligos
        ? `F: \`${c.guide.cloningOligos.forward}\` / R: \`${c.guide.cloningOligos.reverse}\``
        : "Spacer only";
      lines.push(
        `| #${idx + 1} | \`${c.editorId}\` (${c.editorClass}) | ${editText} | \`${c.guide.spacer}\` + \`${c.guide.pam}\` | pos ${c.targetSpacerPosition} (win ${c.windowStart}–${c.windowEnd}) | ${Math.round(c.purityScore)} | ${c.guide.onTargetScore.toFixed(1)} | ${bystanderText} | ${oligoText} |`
      );
    });

    lines.push("", `![[map:${construct.name}]]`);
    const md = lines.join("\n");
    if (onLogToTodaysNote) {
      onLogToTodaysNote(md, construct.name);
    } else {
      useWorkbenchStore.getState().appendToTodaysNote(md, construct.name);
    }

    if (singleCandidateId) {
      setLoggedId(singleCandidateId);
      setTimeout(
        () => setLoggedId((prev) => (prev === singleCandidateId ? null : prev)),
        1800
      );
    } else {
      setLoggedHeader(true);
      setTimeout(() => setLoggedHeader(false), 1800);
    }
  };

  const scoreTextColor = (score: number): string => {
    if (score >= 75) return p.isDark ? "text-emerald-300" : "text-emerald-700";
    if (score >= 50) return p.isDark ? "text-amber-300" : "text-amber-800";
    return p.isDark ? "text-rose-300" : "text-rose-700";
  };

  const selectedPresetSpec =
    editorPreset !== "auto" ? BASE_EDITOR_PRESETS[editorPreset] : null;

  const candidates = designResult?.candidates ?? [];
  const nmdStopCount = useMemo(() => {
    if (mode !== "knockout_stop") return 0;
    return candidates.filter(
      (c) =>
        c.cdsPercentPosition !== undefined &&
        c.cdsPercentPosition >= 5 &&
        c.cdsPercentPosition <= 65
    ).length;
  }, [mode, candidates]);

  const aaFormatLooksInvalid =
    mode === "aa_mutation" &&
    aaMutation.trim().length > 0 &&
    !/^(?:p\.)?[A-Za-z*]\d+[A-Za-z*]$/.test(aaMutation.trim());

  return (
    <div className={`flex h-full flex-col ${p.root}`}>
      {/* Header & Mutation-First Controls */}
      <div className={`border-b ${p.border} px-3 py-2.5 space-y-2.5`}>
        {/* Title Row */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Dna
              className={`h-3.5 w-3.5 shrink-0 ${
                p.isDark ? "text-cyan-400" : "text-cyan-700"
              }`}
            />
            <span className="truncate text-xs font-semibold tracking-tight">
              CRISPR Base Editing
            </span>
            <MetricHelpPopover
              title="CBE / ABE Window & Bystander Purity"
              body={BASE_EDIT_HELP_BODY}
              theme={theme}
            />
          </div>
          {candidates.length > 0 && (
            <button
              type="button"
              onClick={() => handleLogToNote(candidates.slice(0, 5))}
              className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
              title="Log top ranked base editing guides to Today's Note"
            >
              {loggedHeader ? (
                <Check
                  className={`h-3 w-3 ${
                    p.isDark ? "text-emerald-400" : "text-emerald-700"
                  }`}
                />
              ) : (
                <BookPlus className="h-3 w-3" />
              )}
              {loggedHeader ? "Logged" : "Log Top"}
            </button>
          )}
        </div>

        {/* 3 Mutation-First Segmented Pills */}
        <div
          role="tablist"
          aria-label="Base editing mode"
          className={`grid grid-cols-3 gap-1 rounded-lg border p-0.5 ${p.border} ${p.surface}`}
        >
          {(
            [
              { id: "aa_mutation", label: "AA Mutation" },
              { id: "dna_substitution", label: "DNA Edit" },
              { id: "knockout_stop", label: "Stop KO (iSTOP)" },
            ] as const
          ).map((tab) => {
            const active = mode === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setMode(tab.id)}
                className={`rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors cursor-pointer truncate ${
                  active
                    ? p.chipActive
                    : p.isDark
                      ? "text-slate-300 hover:text-slate-100"
                      : "text-slate-600 hover:text-slate-900"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Sub-Mode Input Panel */}
        {mode === "aa_mutation" && (
          <div className="space-y-2">
            {cdsFeatures.length === 0 ? (
              <div
                className={`rounded-md border px-2.5 py-2 text-[11px] space-y-1.5 ${
                  p.isDark
                    ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                    : "border-amber-300 bg-amber-50 text-amber-800"
                }`}
              >
                <p>
                  No annotated CDS or reporter features found on{" "}
                  <strong>{construct.name}</strong>.
                </p>
                <button
                  type="button"
                  onClick={() => setMode("dna_substitution")}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                >
                  Switch to DNA Edit
                </button>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-1.5">
                  <div>
                    <label
                      htmlFor="be-aa-cds"
                      className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                    >
                      CDS Feature
                    </label>
                    <select
                      id="be-aa-cds"
                      value={targetFeatureName}
                      onChange={(e) => setTargetFeatureName(e.target.value)}
                      className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
                    >
                      {cdsFeatures.map((f) => (
                        <option key={f.id} value={f.name}>
                          {f.name} ({f.type})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="be-aa-mutation"
                      className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                    >
                      AA Mutation
                    </label>
                    <input
                      id="be-aa-mutation"
                      type="text"
                      value={aaMutation}
                      onChange={(e) => setAaMutation(e.target.value)}
                      placeholder="e.g. Y66H, Q184*, T65S"
                      spellCheck={false}
                      className={`w-full rounded-md px-2 py-1 font-mono text-[11px] ${p.input}`}
                    />
                  </div>
                </div>

                {aaFormatLooksInvalid && (
                  <p
                    className={`text-[10px] ${
                      p.isDark ? "text-amber-300" : "text-amber-800"
                    }`}
                  >
                    Use standard AA notation: reference AA + residue number +
                    mutant AA or <code>*</code> (e.g. <code>Y66H</code>,{" "}
                    <code>Q184*</code>).
                  </p>
                )}

                {egfpFeature && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className={`text-[10px] ${p.textMuted}`}>Try:</span>
                    <button
                      type="button"
                      onClick={() => handleApplyDemoChip("Y66H")}
                      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium cursor-pointer transition-colors ${
                        normalizedAaMutation.toUpperCase() === "Y66H" &&
                        targetFeatureName === egfpFeature.name
                          ? p.chipActive
                          : p.chipInactive
                      }`}
                    >
                      <Sparkles className="h-2.5 w-2.5 shrink-0" />
                      eGFP Y66H (ABE)
                    </button>
                    <button
                      type="button"
                      onClick={() => handleApplyDemoChip("Q184*")}
                      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium cursor-pointer transition-colors ${
                        normalizedAaMutation.toUpperCase() === "Q184*" &&
                        targetFeatureName === egfpFeature.name
                          ? p.chipActive
                          : p.chipInactive
                      }`}
                    >
                      <Sparkles className="h-2.5 w-2.5 shrink-0" />
                      eGFP Q184* (CBE)
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {mode === "dna_substitution" && (
          <div className="space-y-2">
            <div className="flex items-end gap-1.5">
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="be-dna-position"
                  className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                >
                  Position (1-based bp, 1–{seqLen.toLocaleString()})
                </label>
                <div className="flex items-center gap-1">
                  <input
                    id="be-dna-position"
                    type="number"
                    min={1}
                    max={Math.max(1, seqLen)}
                    value={bpInput}
                    onChange={(e) => setBpInput(e.target.value)}
                    onBlur={() => setBpInput(String(parsedBp1))}
                    className={`w-full rounded-md px-2 py-1 font-mono text-[11px] tabular-nums ${p.input}`}
                  />
                  <button
                    type="button"
                    disabled={!selection}
                    onClick={handleUseSelection}
                    title={
                      selection
                        ? `Use active map selection start (bp ${selection.start + 1})`
                        : "Select a base on the plasmid map first"
                    }
                    className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${
                      selection
                        ? `${p.buttonSecondary} cursor-pointer`
                        : `${p.buttonSecondary} opacity-45 cursor-not-allowed`
                    }`}
                  >
                    <Crosshair className="h-3 w-3 shrink-0" />
                    Use Selection
                  </button>
                </div>
              </div>
            </div>

            {/* Live Reference Base & 4 Nucleotide Target Toggles */}
            <div
              className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-2 py-1.5 ${p.border} ${p.surface}`}
            >
              <div className="flex items-center gap-1.5 font-mono text-[11px]">
                <span className={p.textMuted}>Ref:</span>
                <span
                  className={`inline-flex h-5 w-5 items-center justify-center rounded font-bold ${p.badgeNeutral}`}
                  aria-label={`Reference base ${refBaseAtPos} at position ${parsedBp1}`}
                >
                  {refBaseAtPos}
                </span>
                <span className={p.textMuted}>→</span>
                <div
                  role="group"
                  aria-label="Target replacement nucleotide"
                  className="inline-flex items-center gap-1"
                >
                  {DNA_BASES.map((base) => {
                    const isRef = base === refBaseAtPos;
                    const isSelected = base === altBase;
                    return (
                      <button
                        key={base}
                        type="button"
                        disabled={isRef}
                        aria-pressed={isSelected}
                        aria-label={`Change to ${base}${isRef ? " (reference base)" : ""}`}
                        onClick={() => setAltBase(base)}
                        className={`h-6 w-6 rounded font-mono text-[11px] font-bold transition-colors ${
                          isRef
                            ? "opacity-35 cursor-not-allowed border border-dashed border-slate-500/40"
                            : isSelected
                              ? "bg-indigo-600 text-white border border-indigo-400 cursor-pointer shadow-2xs"
                              : `${p.chipInactive} cursor-pointer`
                        }`}
                      >
                        {base}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Instant CBE / ABE / Transversion Classification Pill */}
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                  dnaClassification.kind === "cbe"
                    ? p.isDark
                      ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/35"
                      : "bg-cyan-50 text-cyan-800 border border-cyan-300"
                    : dnaClassification.kind === "abe"
                      ? p.isDark
                        ? "bg-purple-500/20 text-purple-300 border border-purple-500/35"
                        : "bg-purple-50 text-purple-800 border border-purple-300"
                      : dnaClassification.kind === "transversion"
                        ? p.isDark
                          ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
                          : "bg-amber-50 text-amber-900 border border-amber-300"
                        : p.badgeNeutral
                }`}
                title={dnaClassification.detail}
              >
                {dnaClassification.label}
              </span>
            </div>
          </div>
        )}

        {mode === "knockout_stop" && (
          <div className="space-y-1.5">
            {cdsFeatures.length === 0 ? (
              <div
                className={`rounded-md border px-2.5 py-2 text-[11px] space-y-1.5 ${
                  p.isDark
                    ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                    : "border-amber-300 bg-amber-50 text-amber-800"
                }`}
              >
                <p>
                  No annotated CDS features to scan for premature stop codons.
                </p>
                <button
                  type="button"
                  onClick={() => setMode("dna_substitution")}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                >
                  Switch to DNA Edit
                </button>
              </div>
            ) : (
              <>
                <div>
                  <label
                    htmlFor="be-istop-cds"
                    className={`mb-0.5 block text-[11px] ${p.textMuted}`}
                  >
                    Target CDS for Premature Stop Scan (CAA / CAG / CGA / TGG →
                    Stop)
                  </label>
                  <select
                    id="be-istop-cds"
                    value={targetFeatureName}
                    onChange={(e) => setTargetFeatureName(e.target.value)}
                    className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
                  >
                    {cdsFeatures.map((f) => (
                      <option key={f.id} value={f.name}>
                        {f.name} ({f.type})
                      </option>
                    ))}
                  </select>
                </div>
                <div
                  className={`flex items-center justify-between text-[10px] ${p.textMuted}`}
                >
                  <span>Ideal NMD KO zone: 5%–65% along CDS</span>
                  {candidates.length > 0 && (
                    <span
                      className={`font-mono font-semibold ${
                        nmdStopCount > 0
                          ? p.isDark
                            ? "text-emerald-300"
                            : "text-emerald-700"
                          : p.textMuted
                      }`}
                    >
                      {nmdStopCount} in NMD zone
                    </span>
                  )}
                </div>
              </>
            )}
          </div>
        )}

        {/* Editor Preset & Cloning Vector Controls */}
        <div className="grid grid-cols-2 gap-1.5">
          <div>
            <label
              htmlFor="be-editor-preset"
              className={`mb-0.5 block text-[11px] ${p.textMuted}`}
            >
              Base Editor
            </label>
            <select
              id="be-editor-preset"
              value={editorPreset}
              onChange={(e) =>
                handleSelectEditorPreset(e.target.value as BaseEditorPresetId)
              }
              className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
            >
              {EDITOR_PRESET_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="be-cloning-vector"
              className={`mb-0.5 block text-[11px] ${p.textMuted}`}
            >
              Cloning Vector
            </label>
            <select
              id="be-cloning-vector"
              value={cloningVector}
              onChange={(e) =>
                setCloningVector(e.target.value as BaseEditCloningVector)
              }
              className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
            >
              {CLONING_VECTOR_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Selected Preset Spec Bar */}
        {selectedPresetSpec && (
          <div
            className={`flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] ${p.textMuted}`}
          >
            <span>
              {selectedPresetSpec.editorClass} ({formatArrow(selectedPresetSpec.conversion)}) ·
              PAM <strong className={p.textPrimary}>{selectedPresetSpec.pam}</strong>
            </span>
            <span>
              Win {selectedPresetSpec.windowStart}–{selectedPresetSpec.windowEnd}{" "}
              (fringe {selectedPresetSpec.fringeStart}–
              {selectedPresetSpec.fringeEnd})
            </span>
          </div>
        )}

        {/* Bystander & PAM Filter Toggles */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <label className="flex cursor-pointer items-center gap-1.5 select-none">
            <input
              type="checkbox"
              checked={cleanOnly}
              onChange={(e) => setCleanOnly(e.target.checked)}
              className="h-3.5 w-3.5 accent-indigo-500"
            />
            <span>Clean edits only</span>
          </label>

          <label
            className={`flex items-center gap-1.5 select-none ${
              editorPreset === "auto"
                ? "cursor-pointer"
                : "opacity-45 cursor-not-allowed"
            }`}
            title={
              editorPreset === "auto"
                ? "Include PAM-relaxed SpG (NGN) & SpRY (NRN) editors in Auto scan"
                : "Applies when Base Editor is set to Auto"
            }
          >
            <input
              type="checkbox"
              disabled={editorPreset !== "auto"}
              checked={includePamRelaxed}
              onChange={(e) => setIncludePamRelaxed(e.target.checked)}
              className="h-3.5 w-3.5 accent-indigo-500"
            />
            <span>Include SpG / SpRY</span>
          </label>
        </div>

        {/* Summary Status Strip */}
        {designResult && (
          <div
            className={`flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums ${p.textMuted}`}
          >
            <span className="truncate">
              {formatArrow(designResult.requestedEditSummary)}
            </span>
            <span className="shrink-0">
              {candidates.length} candidate{candidates.length === 1 ? "" : "s"}
            </span>
          </div>
        )}
      </div>

      {/* Results Scroll Area */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {/* Empty Prompt for AA Mutation before typing */}
        {mode === "aa_mutation" &&
          cdsFeatures.length > 0 &&
          aaMutation.trim().length === 0 && (
            <div
              className={`rounded-lg border p-3 text-center space-y-2 ${p.border} ${p.surface}`}
            >
              <p className={`text-xs font-medium ${p.textPrimary}`}>
                Enter an amino-acid mutation to design base-editing guides
              </p>
              <p className={`text-[11px] leading-relaxed ${p.textMuted}`}>
                Type a substitution or nonsense mutation in{" "}
                <strong>{targetFeatureName}</strong> (e.g. <code>Y66H</code>,{" "}
                <code>Q184*</code>, <code>T65S</code>) to automatically match
                CBE/ABE windows and score bystander purity.
              </p>
              {egfpFeature && (
                <div className="flex flex-wrap items-center justify-center gap-1.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => handleApplyDemoChip("Y66H")}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-mono text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  >
                    <Sparkles className="h-3 w-3" />
                    eGFP Y66H (ABE)
                  </button>
                  <button
                    type="button"
                    onClick={() => handleApplyDemoChip("Q184*")}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 font-mono text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  >
                    <Sparkles className="h-3 w-3" />
                    eGFP Q184* (CBE)
                  </button>
                </div>
              )}
            </div>
          )}

        {/* Warnings */}
        {designResult &&
          designResult.warnings.map((w, i) => (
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

        {/* Infeasibility / Transversion Handoff Card */}
        {designResult && !designResult.feasible && (
          <div
            className={`rounded-xl border p-3 space-y-2.5 ${
              p.isDark
                ? "border-amber-500/35 bg-amber-500/10 text-amber-100"
                : "border-amber-300 bg-amber-50/90 text-amber-950"
            }`}
          >
            <div className="flex items-start gap-2">
              <AlertTriangle
                className={`mt-0.5 h-4 w-4 shrink-0 ${
                  p.isDark ? "text-amber-300" : "text-amber-700"
                }`}
              />
              <div className="min-w-0 space-y-1">
                <h4 className="text-xs font-semibold">
                  {mode === "dna_substitution" &&
                  dnaClassification.kind === "transversion"
                    ? "Transversion Not Accessible by CBE / ABE"
                    : "Base Editing Not Feasible with Current Settings"}
                </h4>
                <p
                  className={`text-[11px] leading-relaxed ${
                    p.isDark ? "text-amber-200/90" : "text-amber-900"
                  }`}
                >
                  {designResult.infeasibilityReason
                    ? formatArrow(designResult.infeasibilityReason)
                    : "No compatible protospacer places the target nucleotide inside the selected deaminase editing window."}
                </p>
              </div>
            </div>

            {/* Quick filter relaxations if restrictive settings are active */}
            {(cleanOnly ||
              editorPreset !== "auto" ||
              !includePamRelaxed) && (
              <div className="flex flex-wrap items-center gap-1.5 pl-6">
                {editorPreset !== "auto" && (
                  <button
                    type="button"
                    onClick={() => handleSelectEditorPreset("auto")}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  >
                    Try Auto (All Editors)
                  </button>
                )}
                {editorPreset === "auto" && !includePamRelaxed && (
                  <button
                    type="button"
                    onClick={() => setIncludePamRelaxed(true)}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  >
                    Include SpG / SpRY
                  </button>
                )}
                {cleanOnly && (
                  <button
                    type="button"
                    onClick={() => setCleanOnly(false)}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  >
                    Allow Bystanders
                  </button>
                )}
              </div>
            )}

            {onSwitchToHdr && (
              <div className="pl-6">
                <button
                  type="button"
                  onClick={handleSwitchToHdr}
                  className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-semibold cursor-pointer ${p.buttonPrimary}`}
                >
                  <span>Design with HDR Donor instead</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Feasible but zero candidates after filtering */}
        {designResult &&
          designResult.feasible &&
          candidates.length === 0 && (
            <div
              className={`rounded-lg border p-3 space-y-2 text-[11px] ${p.border} ${p.surface}`}
            >
              <p className={p.textSecondary}>
                No candidates matched the active filter criteria.
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                {cleanOnly && (
                  <button
                    type="button"
                    onClick={() => setCleanOnly(false)}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  >
                    Show Guides with Bystanders
                  </button>
                )}
                {editorPreset === "auto" && !includePamRelaxed && (
                  <button
                    type="button"
                    onClick={() => setIncludePamRelaxed(true)}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  >
                    Include SpG / SpRY
                  </button>
                )}
                {onSwitchToHdr && (
                  <button
                    type="button"
                    onClick={handleSwitchToHdr}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonPrimary}`}
                  >
                    <span>Design with HDR Donor instead →</span>
                  </button>
                )}
              </div>
            </div>
          )}

        {/* Ranked Candidate Cards */}
        {candidates.map((candidate, idx) => {
          const { guide } = candidate;
          const isCbe = candidate.editorClass === "CBE";
          const presetSpec = BASE_EDITOR_PRESETS[candidate.editorId];
          const pamSide = presetSpec?.pamSide ?? "3_prime";

          const bystanderByPos = new Map<number, BaseEditBystander>();
          for (const b of candidate.bystanders) {
            bystanderByPos.set(b.spacerPosition, b);
          }

          const hasNonsenseBystander = candidate.bystanders.some(
            (b) => b.inCoreWindow && b.impact === "nonsense"
          );

          const purityBadge =
            candidate.bystanders.length === 0
              ? {
                  label: "Clean · 0 bystanders",
                  cls: p.isDark
                    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/35"
                    : "bg-emerald-50 text-emerald-800 border border-emerald-300",
                }
              : candidate.cleanEdit && candidate.silentBystanderCount > 0
                ? {
                    label: "Silent bystanders only",
                    cls: p.isDark
                      ? "bg-cyan-500/15 text-cyan-300 border border-cyan-500/35"
                      : "bg-cyan-50 text-cyan-800 border border-cyan-300",
                  }
                : candidate.cleanEdit
                  ? {
                      label: "Clean · fringe/non-coding",
                      cls: p.isDark
                        ? "bg-cyan-500/15 text-cyan-300 border border-cyan-500/30"
                        : "bg-cyan-50 text-cyan-800 border border-cyan-200",
                    }
                  : {
                      label: `${candidate.nonSilentBystanderCount} missense/nonsense bystander${
                        candidate.nonSilentBystanderCount === 1 ? "" : "s"
                      }`,
                      cls: hasNonsenseBystander
                        ? p.isDark
                          ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                          : "bg-rose-50 text-rose-800 border border-rose-300"
                        : p.isDark
                          ? "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                          : "bg-amber-50 text-amber-900 border border-amber-300",
                    };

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

          const spacerChars = guide.spacer.split("");
          const preWin = spacerChars.slice(0, Math.max(0, candidate.windowStart - 1));
          const inWin = spacerChars.slice(
            Math.max(0, candidate.windowStart - 1),
            Math.min(spacerChars.length, candidate.windowEnd)
          );
          const postWin = spacerChars.slice(
            Math.min(spacerChars.length, candidate.windowEnd)
          );

          const renderBaseCell = (ch: string, pos1: number) => {
            const isTarget = pos1 === candidate.targetSpacerPosition;
            const bystander = bystanderByPos.get(pos1);

            let cellCls = p.isDark
              ? "text-slate-300 bg-transparent"
              : "text-slate-700 bg-transparent";
            let tooltip = `Spacer pos ${pos1}: ${ch}`;

            if (isTarget) {
              cellCls = p.isDark
                ? "bg-emerald-500 text-slate-950 font-extrabold ring-1 ring-emerald-300/80 shadow-xs"
                : "bg-emerald-600 text-white font-extrabold ring-1 ring-emerald-700/40 shadow-xs";
              tooltip = `Target pos ${pos1}: ${candidate.targetRefBase}→${candidate.targetEditedBase} (${
                candidate.targetAaChange
                  ? `${candidate.targetAaChange}, `
                  : ""
              }${formatArrow(candidate.targetStrandEdit)} at bp ${
                candidate.targetConstructPosition + 1
              })`;
            } else if (bystander) {
              const dashed = bystander.inCoreWindow ? "" : "border-dashed";
              if (bystander.impact === "silent") {
                cellCls = p.isDark
                  ? `bg-cyan-500/30 text-cyan-100 border border-cyan-400/60 font-bold ${dashed}`
                  : `bg-cyan-100 text-cyan-900 border border-cyan-400 font-bold ${dashed}`;
              } else if (bystander.impact === "missense") {
                cellCls = p.isDark
                  ? `bg-amber-500/35 text-amber-100 border border-amber-400/70 font-bold ${dashed}`
                  : `bg-amber-100 text-amber-950 border border-amber-400 font-bold ${dashed}`;
              } else if (bystander.impact === "nonsense") {
                cellCls = p.isDark
                  ? `bg-rose-500/40 text-rose-100 border border-rose-400/80 font-bold ${dashed}`
                  : `bg-rose-100 text-rose-950 border border-rose-400 font-bold ${dashed}`;
              } else {
                cellCls = p.isDark
                  ? `bg-slate-500/35 text-slate-100 border border-slate-400/60 font-bold ${dashed}`
                  : `bg-slate-200 text-slate-800 border border-slate-400 font-bold ${dashed}`;
              }
              tooltip = `${
                bystander.inCoreWindow ? "Core" : "Fringe"
              } bystander pos ${pos1}: ${bystander.refBase}→${
                bystander.editedBase
              } · ${
                bystander.aaChange ? `${bystander.aaChange} ` : ""
              }${bystander.impact.replace("_", " ")} (bp ${
                bystander.constructPosition + 1
              })`;
            }

            const clickablePos = isTarget
              ? candidate.targetConstructPosition
              : bystander?.constructPosition;

            return (
              <button
                key={pos1}
                type="button"
                title={tooltip}
                aria-label={tooltip}
                onClick={(e) => {
                  e.stopPropagation();
                  if (clickablePos !== undefined) {
                    selectOnMap(
                      clickablePos,
                      Math.min(seqLen, clickablePos + 1)
                    );
                  } else {
                    selectOnMap(guide.start, guide.end);
                  }
                }}
                className="flex flex-col items-center gap-[1px] cursor-pointer focus:outline-none group"
              >
                <span
                  className={`font-mono text-[8px] leading-none tabular-nums ${
                    isTarget
                      ? p.isDark
                        ? "font-bold text-emerald-300"
                        : "font-bold text-emerald-700"
                      : bystander
                        ? p.isDark
                          ? "font-semibold text-slate-200"
                          : "font-semibold text-slate-800"
                        : "text-slate-500/80"
                  }`}
                >
                  {pos1}
                </span>
                <span
                  className={`inline-flex h-[17px] w-[13px] items-center justify-center rounded-[2px] font-mono text-[10px] leading-none transition-transform group-hover:scale-110 ${cellCls}`}
                >
                  {ch}
                </span>
              </button>
            );
          };

          const inNmdZone =
            candidate.cdsPercentPosition !== undefined &&
            candidate.cdsPercentPosition >= 5 &&
            candidate.cdsPercentPosition <= 65;

          const isCopied = copiedId === candidate.id;
          const isAdded = addedOligoId === candidate.id;
          const isCreated = createdId === candidate.id;
          const isLogged = loggedId === candidate.id;

          return (
            <div
              key={candidate.id}
              className={`rounded-lg border p-2.5 space-y-2 transition-colors ${p.border} ${p.surfaceElevated}`}
            >
              {/* Clickable Card Header (selects guide on plasmid map) */}
              <div
                role="button"
                tabIndex={0}
                aria-label={`Select Base Editing candidate #${idx + 1}, ${candidate.editorId}, ${candidate.targetAaChange ?? formatArrow(candidate.targetStrandEdit)}, purity ${Math.round(candidate.purityScore)}`}
                onClick={() => selectOnMap(guide.start, guide.end)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    selectOnMap(guide.start, guide.end);
                  }
                }}
                className={`-m-1 rounded-md p-1 space-y-1.5 cursor-pointer transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500/50 ${p.surfaceHover}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap items-center gap-1 min-w-0">
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-bold tabular-nums ${p.badgeNeutral}`}
                    >
                      #{idx + 1}
                    </span>

                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                        isCbe
                          ? p.isDark
                            ? "bg-cyan-500/20 text-cyan-300 border border-cyan-500/35"
                            : "bg-cyan-50 text-cyan-800 border border-cyan-300"
                          : p.isDark
                            ? "bg-purple-500/20 text-purple-300 border border-purple-500/35"
                            : "bg-purple-50 text-purple-800 border border-purple-300"
                      }`}
                    >
                      {candidate.editorClass} · {candidate.editorId}
                    </span>

                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${
                        p.isDark
                          ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                          : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                      }`}
                    >
                      {candidate.targetAaChange
                        ? candidate.targetAaChange
                        : formatArrow(candidate.targetStrandEdit)}
                    </span>
                  </div>

                  <div className="flex items-center gap-1 font-mono text-[10px] tabular-nums shrink-0">
                    {guide.strand === 1 ? (
                      <ArrowRight
                        className={`h-3 w-3 ${
                          p.isDark ? "text-emerald-400" : "text-emerald-700"
                        }`}
                      />
                    ) : (
                      <ArrowLeft
                        className={`h-3 w-3 ${
                          p.isDark ? "text-amber-400" : "text-amber-700"
                        }`}
                      />
                    )}
                    <span className={p.textMuted}>
                      bp {candidate.targetConstructPosition + 1}
                    </span>
                  </div>
                </div>

                {/* Purity Badge & Target Edit Meta */}
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${purityBadge.cls}`}
                  >
                    {purityBadge.label}
                  </span>
                  <span
                    className={`font-mono text-[10px] tabular-nums ${p.textMuted}`}
                  >
                    {formatArrow(candidate.targetStrandEdit)} · Score{" "}
                    <strong className={p.textPrimary}>
                      {Math.round(candidate.compositeScore)}
                    </strong>
                  </span>
                </div>
              </div>

              {/* Signature UX: Visual Nucleotide Window & Bystander Strip */}
              <div
                className={`rounded-md border px-2 py-1.5 space-y-1 ${p.borderSubtle} ${p.surface}`}
              >
                <div className="flex items-center justify-between gap-1 text-[9px] font-mono">
                  <span className={p.textMuted}>
                    5&prime;→3&prime; Protospacer (Window{" "}
                    <strong className={p.textPrimary}>
                      {candidate.windowStart}–{candidate.windowEnd}
                    </strong>
                    )
                  </span>
                  <div className="flex items-center gap-1.5">
                    <span className="inline-flex items-center gap-0.5">
                      <span className="inline-block h-1.5 w-1.5 rounded-xs bg-emerald-500" />
                      <span className={p.textMuted}>Target</span>
                    </span>
                    {candidate.bystanders.length > 0 && (
                      <span className="inline-flex items-center gap-0.5">
                        <span
                          className={`inline-block h-1.5 w-1.5 rounded-xs ${
                            candidate.cleanEdit
                              ? "bg-cyan-400"
                              : hasNonsenseBystander
                                ? "bg-rose-400"
                                : "bg-amber-400"
                          }`}
                        />
                        <span className={p.textMuted}>Bystander</span>
                      </span>
                    )}
                  </div>
                </div>

                <div className="overflow-x-auto pb-0.5">
                  <div className="inline-flex items-end gap-[2px] min-w-max">
                    {pamSide === "5_prime" && (
                      <div className="flex flex-col items-center gap-[1px] mr-0.5">
                        <span
                          className={`font-mono text-[8px] leading-none uppercase ${
                            p.isDark ? "text-amber-300/80" : "text-amber-700"
                          }`}
                        >
                          PAM
                        </span>
                        <span
                          className={`inline-flex h-[17px] items-center rounded px-1 font-mono text-[10px] font-bold tracking-wider ${
                            p.isDark
                              ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                              : "bg-amber-100 text-amber-900 border border-amber-300"
                          }`}
                        >
                          {guide.pam}
                        </span>
                      </div>
                    )}

                    {/* Pre-window spacer bases */}
                    {preWin.length > 0 && (
                      <div className="inline-flex items-end gap-[1px] py-[2px]">
                        {preWin.map((ch, i) => renderBaseCell(ch, i + 1))}
                      </div>
                    )}

                    {/* Boxed Core Editing Window [windowStart..windowEnd] */}
                    <div
                      className={`inline-flex items-end gap-[1px] rounded border px-[3px] py-[2px] ${
                        p.isDark
                          ? "border-indigo-400/60 bg-indigo-500/12"
                          : "border-indigo-400 bg-indigo-50/90"
                      }`}
                      title={`Core editing window: spacer positions ${candidate.windowStart}–${candidate.windowEnd}`}
                    >
                      {inWin.map((ch, i) =>
                        renderBaseCell(ch, candidate.windowStart + i)
                      )}
                    </div>

                    {/* Post-window spacer bases */}
                    {postWin.length > 0 && (
                      <div className="inline-flex items-end gap-[1px] py-[2px]">
                        {postWin.map((ch, i) =>
                          renderBaseCell(ch, candidate.windowEnd + 1 + i)
                        )}
                      </div>
                    )}

                    {/* 3' PAM badge */}
                    {pamSide === "3_prime" && (
                      <div className="flex flex-col items-center gap-[1px] ml-0.5 py-[2px]">
                        <span
                          className={`font-mono text-[8px] leading-none uppercase ${
                            p.isDark ? "text-amber-300/80" : "text-amber-700"
                          }`}
                        >
                          PAM
                        </span>
                        <span
                          className={`inline-flex h-[17px] items-center rounded px-1 font-mono text-[10px] font-bold tracking-wider ${
                            p.isDark
                              ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                              : "bg-amber-100 text-amber-900 border border-amber-300"
                          }`}
                        >
                          {guide.pam}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* Metrics Grid: Purity, Doench RS2, Specificity, Target Pos */}
              <div className="grid grid-cols-4 gap-1 font-mono text-[10px] tabular-nums">
                <div
                  className={`min-w-0 rounded border px-1.5 py-1 ${p.borderSubtle} ${p.surface}`}
                  title="Bystander purity score (0–100; 100 = zero editable bystanders)"
                >
                  <div className={`truncate text-[9px] uppercase ${p.textMuted}`}>
                    Purity
                  </div>
                  <div
                    className={`text-[11px] font-bold ${scoreTextColor(
                      candidate.purityScore
                    )}`}
                  >
                    {Math.round(candidate.purityScore)}
                  </div>
                </div>

                <div
                  className={`min-w-0 rounded border px-1.5 py-1 ${p.borderSubtle} ${p.surface}`}
                  title="Doench Rule Set 2 on-target activity score (0–100)"
                >
                  <div className={`truncate text-[9px] uppercase ${p.textMuted}`}>
                    RS2
                  </div>
                  <div
                    className={`text-[11px] font-bold ${scoreTextColor(
                      guide.onTargetScore
                    )}`}
                  >
                    {guide.onTargetScore.toFixed(1)}
                  </div>
                </div>

                <div
                  className={`min-w-0 rounded border px-1.5 py-1 ${p.borderSubtle} ${p.surface}`}
                  title="Construct-local specificity score (0–100)"
                >
                  <div className={`truncate text-[9px] uppercase ${p.textMuted}`}>
                    Spec
                  </div>
                  <div
                    className={`text-[11px] font-bold ${scoreTextColor(
                      guide.specificityScore
                    )}`}
                  >
                    {guide.specificityScore.toFixed(1)}
                  </div>
                </div>

                <div
                  className={`min-w-0 rounded border px-1.5 py-1 ${p.borderSubtle} ${p.surface}`}
                  title={`Target nucleotide sits at spacer position ${candidate.targetSpacerPosition} inside editing window ${candidate.windowStart}–${candidate.windowEnd}`}
                >
                  <div className={`truncate text-[9px] uppercase ${p.textMuted}`}>
                    Target
                  </div>
                  <div className={`text-[11px] font-bold ${p.textPrimary}`}>
                    pos {candidate.targetSpacerPosition}
                  </div>
                </div>
              </div>

              {/* iSTOP CDS % Position & NMD Zone Indicator */}
              {candidate.cdsPercentPosition !== undefined && (
                <div
                  className={`rounded-md border px-2 py-1.5 space-y-1 ${p.borderSubtle} ${p.surface}`}
                >
                  <div className="flex items-center justify-between gap-1 font-mono text-[10px] tabular-nums">
                    <span className={p.textMuted}>CDS Position</span>
                    <span
                      className={`rounded px-1.5 py-0.5 font-semibold ${
                        inNmdZone
                          ? p.isDark
                            ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                            : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                          : p.isDark
                            ? "bg-amber-500/15 text-amber-300 border border-amber-500/30"
                            : "bg-amber-50 text-amber-900 border border-amber-200"
                      }`}
                    >
                      {candidate.cdsPercentPosition.toFixed(0)}% ·{" "}
                      {inNmdZone
                        ? "NMD zone"
                        : candidate.cdsPercentPosition < 5
                          ? "Early (<5%)"
                          : "Late (>65%)"}
                    </span>
                  </div>
                  <div
                    className={`relative h-1.5 w-full overflow-hidden rounded-full ${
                      p.isDark ? "bg-white/10" : "bg-slate-200"
                    }`}
                    title="Shaded band indicates the ideal 5%–65% NMD knockout zone along the CDS"
                  >
                    {/* Ideal 5%–65% NMD band */}
                    <div
                      className={`absolute inset-y-0 ${
                        p.isDark ? "bg-emerald-500/30" : "bg-emerald-300/60"
                      }`}
                      style={{ left: "5%", width: "60%" }}
                    />
                    {/* Stop position marker */}
                    <div
                      className={`absolute top-0 bottom-0 w-1.5 -ml-[3px] rounded-full ${
                        inNmdZone ? "bg-emerald-400" : "bg-amber-400"
                      }`}
                      style={{
                        left: `${Math.max(
                          2,
                          Math.min(98, candidate.cdsPercentPosition)
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              )}

              {/* Bystander Details List */}
              {candidate.bystanders.length > 0 && (
                <div className="flex flex-wrap items-center gap-1">
                  {candidate.bystanders.map((b, bi) => {
                    const pillCls =
                      b.impact === "silent"
                        ? p.isDark
                          ? "bg-cyan-500/15 text-cyan-300 border border-cyan-500/30"
                          : "bg-cyan-50 text-cyan-800 border border-cyan-200"
                        : b.impact === "missense"
                          ? p.isDark
                            ? "bg-amber-500/15 text-amber-300 border border-amber-500/35"
                            : "bg-amber-50 text-amber-900 border border-amber-300"
                          : b.impact === "nonsense"
                            ? p.isDark
                              ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                              : "bg-rose-50 text-rose-800 border border-rose-300"
                            : p.badgeNeutral;

                    return (
                      <button
                        key={`${b.spacerPosition}-${bi}`}
                        type="button"
                        onClick={() =>
                          selectOnMap(
                            b.constructPosition,
                            Math.min(seqLen, b.constructPosition + 1)
                          )
                        }
                        title={`Jump to bystander at bp ${b.constructPosition + 1}${
                          b.featureName ? ` in ${b.featureName}` : ""
                        }`}
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] tabular-nums cursor-pointer transition-opacity hover:opacity-85 ${pillCls} ${
                          b.inCoreWindow ? "" : "border-dashed opacity-85"
                        }`}
                      >
                        pos {b.spacerPosition} {b.refBase}→{b.editedBase} ·{" "}
                        {b.aaChange ? `${b.aaChange} ` : ""}
                        {b.impact.replace("_", " ")}
                        {!b.inCoreWindow ? " (fringe)" : ""}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Candidate Warnings */}
              {candidate.warnings.length > 0 && (
                <div className="space-y-0.5">
                  {candidate.warnings.map((w, wi) => (
                    <p
                      key={wi}
                      className={`text-[10px] leading-snug ${
                        p.isDark ? "text-amber-300/90" : "text-amber-800"
                      }`}
                    >
                      • {formatArrow(w)}
                    </p>
                  ))}
                </div>
              )}

              {/* Ready-to-Order Cloning Oligos Preview */}
              {guide.cloningOligos && fwdParts && revParts && (
                <div
                  className={`rounded border px-2 py-1 font-mono text-[10px] leading-relaxed ${p.borderSubtle} ${p.surface}`}
                >
                  <div className="truncate" title={guide.cloningOligos.forward}>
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
                  <div className="truncate" title={guide.cloningOligos.reverse}>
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

              {/* Per-Candidate Action Bar */}
              <div className="flex flex-wrap items-center justify-end gap-1 pt-0.5">
                <button
                  type="button"
                  onClick={() => void handleCopyCandidate(candidate)}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  title={
                    guide.cloningOligos
                      ? "Copy cloning oligo pair"
                      : "Copy spacer sequence"
                  }
                >
                  {isCopied ? (
                    <Check
                      className={`h-3 w-3 ${
                        p.isDark ? "text-emerald-400" : "text-emerald-700"
                      }`}
                    />
                  ) : (
                    <Copy className="h-3 w-3" />
                  )}
                  {isCopied ? "Copied" : guide.cloningOligos ? "Copy Oligos" : "Copy"}
                </button>

                <button
                  type="button"
                  onClick={() => handleAddCandidateToOligos(candidate, idx)}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  title="Add guide cloning oligos to construct primer/oligo list"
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
                  {isAdded ? "Added" : "Add to Oligos"}
                </button>

                {onCreateConstruct && (
                  <button
                    type="button"
                    onClick={() => handlePreviewEditedPlasmid(candidate)}
                    className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                    title="Create a new construct containing this base edit to preview on the map"
                  >
                    {isCreated ? (
                      <Check
                        className={`h-3 w-3 ${
                          p.isDark ? "text-emerald-400" : "text-emerald-700"
                        }`}
                      />
                    ) : (
                      <FilePlus2 className="h-3 w-3" />
                    )}
                    {isCreated ? "Created" : "Preview Edited"}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => handleLogToNote([candidate], candidate.id)}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  title="Log this base-editing guide to Today's Note"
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
                  {isLogged ? "Logged" : "Log"}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
