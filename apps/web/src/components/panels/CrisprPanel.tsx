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
  Crosshair,
  Database,
  Loader2,
  Pin,
  Plus,
  Save,
  Upload,
} from "lucide-react";
import { useWorkbenchStore } from "../../store/workbench-store";
import {
  designCrisprGuides,
  getGGGenomeDatabaseId,
  isCas13Enzyme,
  listAvailableGenomes,
  predictGuideFrameshift,
  queryWholeGenomeOffTargets,
  REFERENCE_GENOME_PRESETS,
  screenConstructOffTargets,
  type CasEnzymeType,
  type CrisprGuide,
  type FrameshiftPrediction,
  type GenomeDescriptor,
  type OffTargetHit,
  type OffTargetRegionClass,
  type Primer,
  type ReferenceGenomeId,
  type WholeGenomeOffTargetReport,
} from "@pstash/bio-core";
import { CAS_ENZYMES } from "@pstash/bio-data";
import { useStrictOffline, workbenchFetch } from "../../lib/offline";
import { createIntegrationTransport } from "../../lib/ai-client";
import { getTauriInvoke } from "../common/platform";
import type { InspectorPanelProps } from "./types";
import {
  copyToClipboard,
  getFeatureSpan,
  getPanelPalette,
  isDnaConstruct,
} from "./panelTheme";
import {
  MetricHelpPopover,
  NonDnaGuard,
  SCIENTIFIC_HELP,
} from "./MetricHelpPopover";
import { CrisprHdrView, type CrisprHdrPrefill } from "./CrisprHdrView";
import { CrisprBaseEditView } from "./CrisprBaseEditView";

type CrisprDesignerTab = "guides" | "hdr" | "base_edit";

const CAS_LIST: CasEnzymeType[] = [
  "SpCas9",
  "SaCas9",
  "Cas12a",
  "SpRY",
  "xCas9",
  "RfxCas13d",
  "LwaCas13a",
  "PspCas13b",
];

type CloningVectorChoice =
  | "cas12a_default"
  | "pX330_BbsI"
  | "lentiCRISPRv2_BsmBI"
  | "pXR003_BbsI"
  | "pLentiRNAGuide_BsmBI"
  | "none";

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
    // Forward oligo: `${fwdPrefix}${hasU6G ? "G" : ""}${spacer}`
    return {
      prefix: oligo.slice(0, extra),
      core: oligo.slice(extra),
      suffix: "",
    };
  }
  // Reverse oligo: `${revPrefix}${rcSpacer}${hasU6TrailingC ? "C" : ""}`
  // Standard 5' overhang is 4 nt; if extra === 5 and trailing base is "C", highlight both 5' overhang & 3' C.
  const hasTrailingC = extra > 4 && oligo.endsWith("C");
  const prefixLen = hasTrailingC ? extra - 1 : extra;
  return {
    prefix: oligo.slice(0, prefixLen),
    core: oligo.slice(prefixLen, prefixLen + spacerLength),
    suffix: hasTrailingC ? oligo.slice(prefixLen + spacerLength) : "",
  };
}

const DEFAULT_GENOME_API_URL = "http://127.0.0.1:47825";

function regionBadgeClass(
  region: OffTargetRegionClass,
  isDark: boolean,
  badgeNeutral: string
): string {
  if (region === "CDS" || region === "EXONIC") {
    return isDark
      ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
      : "bg-rose-50 text-rose-800 border border-rose-300";
  }
  if (region === "UTR") {
    return isDark
      ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
      : "bg-amber-50 text-amber-800 border border-amber-200";
  }
  if (region === "INTRONIC") {
    return isDark
      ? "bg-sky-500/15 text-sky-300 border border-sky-500/30"
      : "bg-sky-50 text-sky-800 border border-sky-200";
  }
  return badgeNeutral;
}

function renderMismatchedSpacer(
  spacer: string,
  mismatchPositions: readonly number[],
  isDark: boolean
): React.ReactNode {
  if (mismatchPositions.length === 0) {
    return <span>{spacer}</span>;
  }
  const mmSet = new Set(mismatchPositions);
  return (
    <>
      {spacer.split("").map((ch, i) =>
        mmSet.has(i) ? (
          <span
            key={i}
            className={
              isDark
                ? "rounded-[2px] bg-rose-500/30 px-[1px] font-bold text-rose-200"
                : "rounded-[2px] bg-rose-100 px-[1px] font-bold text-rose-800"
            }
          >
            {ch}
          </span>
        ) : (
          <span key={i}>{ch}</span>
        )
      )}
    </>
  );
}

export const CrisprPanel: React.FC<
  InspectorPanelProps & {
    onLogToTodaysNote?: (sectionMarkdown: string, linkedConstructName?: string) => void;
  }
> = ({
  construct,
  selection,
  theme,
  onSelectRange,
  onUpdateConstruct,
  onAddPrimer,
  onCreateConstruct,
  onLogToTodaysNote,
}) => {
  const offline = useStrictOffline();
  const p = getPanelPalette(theme);

  const [designerTab, setDesignerTab] = useState<CrisprDesignerTab>("guides");
  const [hdrPrefill, setHdrPrefill] = useState<CrisprHdrPrefill | null>(null);

  const [casEnzyme, setCasEnzyme] = useState<CasEnzymeType>(() =>
    construct.moleculeType === "RNA" ? "RfxCas13d" : "SpCas9"
  );
  const [targetMode, setTargetMode] = useState<string>("auto");
  const [minGc, setMinGc] = useState(25);
  const [maxGc, setMaxGc] = useState(75);
  const [excludePolyT, setExcludePolyT] = useState(true);
  const [includeBaseEditing, setIncludeBaseEditing] = useState(true);
  const [cloningVector, setCloningVector] =
    useState<CloningVectorChoice>("pX330_BbsI");
  const [copiedGuideId, setCopiedGuideId] = useState<string | null>(null);
  const [addedOligoGuideId, setAddedOligoGuideId] = useState<string | null>(
    null
  );
  const [savedNotice, setSavedNotice] = useState(false);
  const [loggedHeaderNotice, setLoggedHeaderNotice] = useState(false);
  const [loggedGuideId, setLoggedGuideId] = useState<string | null>(null);

  // Phase 2: Whole-Genome Off-Target & Lindel Frameshift state
  const [referenceGenome, setReferenceGenome] =
    useState<ReferenceGenomeId>("local");
  const [customFasta, setCustomFasta] = useState<{
    name: string;
    text: string;
    contigCount: number;
    totalBp: number;
  } | null>(null);
  const [installedGenomes, setInstalledGenomes] = useState<GenomeDescriptor[]>(
    []
  );
  const [allowBulge, setAllowBulge] = useState(false);
  const [genomeReports, setGenomeReports] = useState<
    Record<string, WholeGenomeOffTargetReport>
  >({});
  const [genomeSource, setGenomeSource] = useState<
    WholeGenomeOffTargetReport["source"] | null
  >(null);
  const [genomeProgress, setGenomeProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [onlineGuideCap, setOnlineGuideCap] = useState<number>(10);
  const [genomeIndexReloadKey, setGenomeIndexReloadKey] = useState(0);
  const [buildingIndex, setBuildingIndex] = useState(false);
  const [indexBuildStatus, setIndexBuildStatus] = useState<string | null>(null);
  const [genomeLoading, setGenomeLoading] = useState(false);
  const [genomeError, setGenomeError] = useState<string | null>(null);
  const [expandedHitGuideIds, setExpandedHitGuideIds] = useState<Set<string>>(
    () => new Set()
  );
  const fastaInputRef = useRef<HTMLInputElement | null>(null);

  // P0: Reset target mode & ephemeral notices on construct switch
  useEffect(() => {
    setTargetMode("auto");
    setHdrPrefill(null);
    setSavedNotice(false);
    setLoggedHeaderNotice(false);
    setLoggedGuideId(null);
    setCopiedGuideId(null);
    setAddedOligoGuideId(null);
    setExpandedHitGuideIds(new Set());
    if (construct.moleculeType === "RNA" && !isCas13Enzyme(casEnzyme)) {
      setCasEnzyme("RfxCas13d");
      setCloningVector("pXR003_BbsI");
    }
  }, [construct.id, construct.moleculeType]);

  // Probe native Tauri .pvgenome indices on mount, or HTTP Genome API lazily when a whole-genome target is chosen
  useEffect(() => {
    const tauriInvoke = getTauriInvoke();
    const wantsHttpProbe =
      !offline &&
      !tauriInvoke &&
      referenceGenome !== "local" &&
      referenceGenome !== "custom_fasta";
    if (!tauriInvoke && !wantsHttpProbe) {
      if (offline) setInstalledGenomes([]);
      return;
    }

    let active = true;
    void listAvailableGenomes({
      tauriInvoke,
      fetchImpl: workbenchFetch,
      apiBaseUrl: wantsHttpProbe ? DEFAULT_GENOME_API_URL : undefined,
    }).then((list) => {
      if (active) setInstalledGenomes(list);
    });
    return () => {
      active = false;
    };
  }, [offline, referenceGenome, genomeIndexReloadKey]);

  const casSpec = CAS_ENZYMES[casEnzyme];
  const gcBoundsInvalid = minGc > maxGc;

  const handleSelectCas = (cas: CasEnzymeType) => {
    setCasEnzyme(cas);
    if (cas === "Cas12a" && cloningVector !== "none") {
      setCloningVector("cas12a_default");
    } else if (isCas13Enzyme(cas) && cloningVector !== "none") {
      setCloningVector(cas === "PspCas13b" ? "pLentiRNAGuide_BsmBI" : "pXR003_BbsI");
    } else if (!isCas13Enzyme(cas) && cas !== "Cas12a") {
      if (
        cloningVector === "cas12a_default" ||
        cloningVector === "pXR003_BbsI" ||
        cloningVector === "pLentiRNAGuide_BsmBI"
      ) {
        setCloningVector("pX330_BbsI");
      }
    }
  };

  const canRunCrisprOnConstruct =
    isDnaConstruct(construct) ||
    (construct.moleculeType === "RNA" && isCas13Enzyme(casEnzyme));

  const crisprResult = useMemo(() => {
    if (!canRunCrisprOnConstruct) {
      return {
        constructId: construct.id,
        casEnzyme,
        targetStart: 0,
        targetEnd: 0,
        totalCandidatesScanned: 0,
        guides: [] as CrisprGuide[],
        warnings: [] as string[],
      };
    }

    const clampedMin = Math.max(0, Math.min(100, Math.min(minGc, maxGc)));
    const clampedMax = Math.max(0, Math.min(100, Math.max(minGc, maxGc)));

    const opts: Parameters<typeof designCrisprGuides>[1] = {
      casEnzyme,
      minGcPercent: clampedMin,
      maxGcPercent: clampedMax,
      excludePolyT,
      includeBaseEditing,
      cloningVector:
        cloningVector === "cas12a_default" ? undefined : cloningVector,
      maxGuides: 30,
    };

    const seqLen = construct.sequence.length;

    if (
      targetMode === "selection" &&
      selection &&
      selection.end !== selection.start
    ) {
      opts.targetStart = selection.start;
      opts.targetEnd = selection.end;
    } else if (targetMode === "auto") {
      const selLen = selection
        ? (selection.wrapsOrigin ??
            (construct.topology === "circular" && selection.start > selection.end))
          ? seqLen - selection.start + selection.end
          : Math.max(0, selection.end - selection.start)
        : 0;
      if (selection && selLen >= 24) {
        opts.targetStart = selection.start;
        opts.targetEnd = selection.end;
      } else {
        const defaultCds = construct.features.find(
          (f) => f.type === "CDS" || f.type === "reporter"
        );
        if (defaultCds) {
          const span = getFeatureSpan(defaultCds, seqLen);
          opts.targetStart = span.start;
          opts.targetEnd = span.end;
        }
      }
    } else if (targetMode.startsWith("featureId:")) {
      const featId = targetMode.slice("featureId:".length);
      const feat = construct.features.find((f) => f.id === featId);
      if (feat) {
        const span = getFeatureSpan(feat, seqLen);
        opts.targetStart = span.start;
        opts.targetEnd = span.end;
      }
    }
    // targetMode === "full" scans entire construct

    return designCrisprGuides(construct, opts);
  }, [
    construct,
    casEnzyme,
    targetMode,
    selection,
    minGc,
    maxGc,
    excludePolyT,
    includeBaseEditing,
    cloningVector,
  ]);

  const pinnedGuideIds = useMemo(
    () => new Set((construct.crisprGuides ?? []).map((g) => g.id)),
    [construct.crisprGuides]
  );

  // Local construct-wide MIT + CFD off-target report & Lindel frameshift prediction for every guide
  const localOffTargetMap = useMemo(() => {
    const map: Record<string, WholeGenomeOffTargetReport> = {};
    if (!isDnaConstruct(construct) || crisprResult.guides.length === 0) {
      return map;
    }
    const reports = screenConstructOffTargets(
      construct,
      crisprResult.guides.map((g) => ({
        id: g.id,
        spacer: g.spacer,
        casEnzyme,
        start: g.start,
        strand: g.strand,
      })),
      {
        casEnzyme,
        maxMismatches: 4,
        includeNag: true,
        allowBulge,
        maxHits: 50,
      }
    );
    for (let i = 0; i < crisprResult.guides.length; i++) {
      const g = crisprResult.guides[i];
      const rep = reports[i];
      if (g && rep) map[g.id] = rep;
    }
    return map;
  }, [construct, crisprResult.guides, casEnzyme, allowBulge]);

  const frameshiftMap = useMemo(() => {
    const map: Record<string, FrameshiftPrediction> = {};
    if (!isDnaConstruct(construct)) return map;
    const circular = construct.topology === "circular";
    for (const g of crisprResult.guides) {
      map[g.id] = predictGuideFrameshift(
        construct.sequence,
        g.cutPosition,
        g.strand,
        circular
      );
    }
    return map;
  }, [construct, crisprResult.guides]);

  // Run whole-genome or custom-FASTA off-target screening when a non-local genome is selected
  useEffect(() => {
    if (referenceGenome === "local" || crisprResult.guides.length === 0) {
      setGenomeReports({});
      setGenomeSource(null);
      setGenomeProgress(null);
      setGenomeError(null);
      setGenomeLoading(false);
      return;
    }
    if (referenceGenome === "custom_fasta" && !customFasta) {
      setGenomeReports({});
      setGenomeSource(null);
      setGenomeProgress(null);
      setGenomeError(
        "Upload a multi-FASTA (.fa / .fasta) reference file to screen off-targets."
      );
      setGenomeLoading(false);
      return;
    }

    let active = true;
    const controller = new AbortController();
    setGenomeLoading(true);
    setGenomeError(null);
    setGenomeProgress(null);

    const genomeId =
      referenceGenome === "custom_fasta"
        ? customFasta?.name ?? "custom_fasta"
        : referenceGenome;
    const tauriInvoke = getTauriInvoke();
    const hasLocalGenomeApi = installedGenomes.some(
      (g) => g.id === referenceGenome && g.source === "genome_api"
    );

    void queryWholeGenomeOffTargets({
      genomeId,
      guides: crisprResult.guides.map((g) => ({
        id: g.id,
        spacer: g.spacer,
        casEnzyme,
        start: g.start,
        strand: g.strand,
      })),
      casEnzyme,
      maxMismatches: 4,
      includeNag: true,
      allowBulge,
      maxHits: 80,
      maxOnlineGuides: onlineGuideCap,
      fastaText:
        referenceGenome === "custom_fasta" ? customFasta?.text : undefined,
      fetchImpl: workbenchFetch,
      apiBaseUrl: !offline && hasLocalGenomeApi ? DEFAULT_GENOME_API_URL : undefined,
      tauriInvoke,
      httpTransport: createIntegrationTransport(),
      onlineFallback: !offline,
      signal: controller.signal,
      onProgress: (done, total) => {
        if (active) setGenomeProgress({ done, total });
      },
    })
      .then((reports) => {
        if (!active) return;
        const map: Record<string, WholeGenomeOffTargetReport> = {};
        let detectedSource: WholeGenomeOffTargetReport["source"] | null = null;
        for (let i = 0; i < reports.length; i++) {
          const rep = reports[i];
          const g =
            (rep?.guideId
              ? crisprResult.guides.find((item) => item.id === rep.guideId)
              : undefined) ?? crisprResult.guides[i];
          if (g && rep) {
            map[g.id] = rep;
            if (!detectedSource) detectedSource = rep.source;
          }
        }
        setGenomeReports(map);
        setGenomeSource(detectedSource);
        setGenomeProgress(null);
        setGenomeLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        setGenomeReports({});
        setGenomeSource(null);
        setGenomeProgress(null);
        setGenomeError(
          err instanceof Error
            ? err.message
            : "Whole-genome off-target backend unavailable."
        );
        setGenomeLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [
    offline,
    referenceGenome,
    customFasta,
    crisprResult.guides,
    casEnzyme,
    allowBulge,
    onlineGuideCap,
    genomeIndexReloadKey,
    installedGenomes,
  ]);

  const handleBuildLocalGenomeIndex = async () => {
    const tauriInvoke = getTauriInvoke();
    if (!tauriInvoke) {
      fastaInputRef.current?.click();
      return;
    }
    const targetId =
      referenceGenome === "local" || referenceGenome === "custom_fasta"
        ? "custom_genome"
        : referenceGenome;
    setBuildingIndex(true);
    setIndexBuildStatus("Choose a reference FASTA (.fa / .fasta)…");
    setGenomeError(null);
    try {
      const fastaPath = await tauriInvoke<string | null>(
        "crispr_pick_genome_file",
        {
          title: `Select Reference FASTA for ${targetId}`,
          extensions: ["fa", "fasta", "fna"],
        }
      );
      if (!fastaPath) {
        setIndexBuildStatus(null);
        setBuildingIndex(false);
        return;
      }
      setIndexBuildStatus(`Indexing ${targetId} local genome index…`);
      const info = await tauriInvoke<{
        id: string;
        numSites: number;
        numChroms: number;
      }>("crispr_build_genome_index", {
        fastaPath,
        gtfPath: null,
        genomeId: targetId,
        enzyme: isCas13Enzyme(casEnzyme) ? "SpCas9" : casEnzyme,
        includeNag: true,
      });
      setIndexBuildStatus(
        `Indexed ${info.id} (${info.numSites.toLocaleString()} PAM sites across ${info.numChroms} contigs).`
      );
      setGenomeIndexReloadKey((k) => k + 1);
    } catch (err) {
      setIndexBuildStatus(null);
      setGenomeError(
        err instanceof Error
          ? err.message
          : "Failed to build local genome index."
      );
    } finally {
      setBuildingIndex(false);
    }
  };

  const handleFastaUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const lines = text.split(/\r?\n/);
      let contigCount = 0;
      let totalBp = 0;
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith(">")) contigCount++;
        else totalBp += line.replace(/[^A-Za-z]/g, "").length;
      }
      if (totalBp === 0) {
        setGenomeError("Uploaded FASTA file contains no nucleotide bases.");
        return;
      }
      setCustomFasta({
        name: file.name,
        text,
        contigCount: Math.max(1, contigCount),
        totalBp,
      });
      setReferenceGenome("custom_fasta");
      setGenomeError(null);
    } catch {
      setGenomeError("Failed to read uploaded FASTA file.");
    }
  };

  const toggleHitDrawer = (guideId: string) => {
    setExpandedHitGuideIds((prev) => {
      const next = new Set(prev);
      if (next.has(guideId)) next.delete(guideId);
      else next.add(guideId);
      return next;
    });
  };

  if (construct.moleculeType === "protein") {
    return (
      <NonDnaGuard
        construct={construct}
        panelName="CRISPR Guide Design"
        theme={theme}
      />
    );
  }

  const handleCopyOligos = async (guide: CrisprGuide) => {
    const text = guide.cloningOligos
      ? `${guide.id}_F (${guide.cloningOligos.vector}):\t${guide.cloningOligos.forward}\n${guide.id}_R (${guide.cloningOligos.vector}):\t${guide.cloningOligos.reverse}`
      : `${guide.spacer} (PAM: ${guide.pam})`;
    await copyToClipboard(text);
    setCopiedGuideId(guide.id);
    setTimeout(
      () => setCopiedGuideId((prev) => (prev === guide.id ? null : prev)),
      1600
    );
  };

  const handleAddGuideToOligos = (guide: CrisprGuide, rankIdx: number) => {
    const baseName = `${guide.casEnzyme}_g${rankIdx + 1}_bp${guide.cutPosition + 1}`;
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
        id: `oligo-${guide.id}-fwd-${Date.now()}`,
        name: `${baseName}_F`,
        sequence: guide.cloningOligos.forward,
        start: guide.start,
        end: guide.end,
        strand: guide.strand,
        tailLength: fwdTailLen,
        gcPercent: guide.gcPercent,
        color: "#14B8A6",
        notes: `${guide.casEnzyme} guide top oligo (${guide.cloningOligos.vector}; PAM ${guide.pam}; RS2 ${guide.onTargetScore.toFixed(1)})`,
      };
      const revPrimer: Primer = {
        id: `oligo-${guide.id}-rev-${Date.now() + 1}`,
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
        color: "#0D9488",
        notes: `${guide.casEnzyme} guide bottom oligo (${guide.cloningOligos.vector}; PAM ${guide.pam}; RS2 ${guide.onTargetScore.toFixed(1)})`,
      };
      onAddPrimer(fwdPrimer);
      onAddPrimer(revPrimer);
    } else {
      const spacerPrimer: Primer = {
        id: `oligo-${guide.id}-${Date.now()}`,
        name: baseName,
        sequence: guide.spacer,
        start: guide.start,
        end: guide.end,
        strand: guide.strand,
        gcPercent: guide.gcPercent,
        color: "#14B8A6",
        notes: `${guide.casEnzyme} protospacer (PAM ${guide.pam}; RS2 ${guide.onTargetScore.toFixed(1)})`,
      };
      onAddPrimer(spacerPrimer);
    }

    setAddedOligoGuideId(guide.id);
    setTimeout(
      () => setAddedOligoGuideId((prev) => (prev === guide.id ? null : prev)),
      1600
    );
  };

  const handleTogglePinGuide = (guide: CrisprGuide) => {
    const existing = construct.crisprGuides ?? [];
    const alreadyPinned = existing.some((g) => g.id === guide.id);
    const nextGuides = alreadyPinned
      ? existing.filter((g) => g.id !== guide.id)
      : [...existing, guide];
    onUpdateConstruct(
      {
        ...construct,
        crisprGuides: nextGuides,
        metadata: { ...construct.metadata, updatedAt: new Date().toISOString() },
      },
      alreadyPinned
        ? `Unpinned ${guide.casEnzyme} guide at bp ${guide.cutPosition + 1}`
        : `Pinned ${guide.casEnzyme} guide at bp ${guide.cutPosition + 1}`
    );
  };

  const handleSaveTopGuides = () => {
    onUpdateConstruct(
      {
        ...construct,
        crisprGuides: crisprResult.guides.slice(0, 12),
        metadata: { ...construct.metadata, updatedAt: new Date().toISOString() },
      },
      `Pinned top ${Math.min(12, crisprResult.guides.length)} ${casEnzyme} guides`
    );
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 1800);
  };

  const resolveCrisprTargetLabel = (): string => {
    if (targetMode === "selection" && selection) {
      return `Selection (${selection.start + 1}..${selection.end} bp)`;
    }
    if (targetMode.startsWith("featureId:")) {
      const featId = targetMode.slice("featureId:".length);
      const feat = construct.features.find((f) => f.id === featId);
      if (feat) return `${feat.name} (${feat.type})`;
    }
    return `bp ${crisprResult.targetStart + 1}..${crisprResult.targetEnd}`;
  };

  const handleLogGuidesToNote = (guidesToLog: CrisprGuide[], singleGuideId?: string) => {
    if (guidesToLog.length === 0) return;
    const pamLabel = isCas13Enzyme(casEnzyme) ? "PFS" : "PAM";
    const targetLabel = resolveCrisprTargetLabel();
    const lines: string[] = [
      `### CRISPR ${casEnzyme} Guide Design — [[@${construct.name}]]`,
      "",
      `- **Target Construct:** [[@${construct.name}]] (${construct.sequence.length.toLocaleString()} bp)`,
      `- **Cas Enzyme:** \`${casEnzyme}\` (${pamLabel}: \`${casSpec.pam}\`, ${casSpec.spacerLength} nt spacer) · **Target Region:** ${targetLabel}`,
      "",
      `| Rank | Spacer (5'→3') | ${pamLabel} | Cut (bp) | RS2 Score | MIT / CFD | Cloning Oligos |`,
      `| ---: | --- | --- | ---: | ---: | --- | --- |`,
    ];

    guidesToLog.forEach((guide, idx) => {
      const offTargetReport =
        (referenceGenome !== "local" ? genomeReports[guide.id] : undefined) ??
        localOffTargetMap[guide.id];
      const mit = offTargetReport?.mitSpecificity ?? guide.specificityScore;
      const cfd = offTargetReport?.cfdSpecificity ?? guide.specificityScore;
      const oligoText = guide.cloningOligos
        ? `F: \`${guide.cloningOligos.forward}\` / R: \`${guide.cloningOligos.reverse}\``
        : "Spacer only";
      lines.push(
        `| #${idx + 1} | \`${guide.spacer}\` | \`${guide.pam}\` | ${guide.cutPosition + 1} (${guide.strand === 1 ? "+" : "-"}) | ${guide.onTargetScore.toFixed(1)} | ${mit.toFixed(1)} / ${cfd.toFixed(1)} | ${oligoText} |`,
      );
    });

    lines.push("", `![[map:${construct.name}]]`);
    const md = lines.join("\n");
    if (onLogToTodaysNote) {
      onLogToTodaysNote(md, construct.name);
    } else {
      useWorkbenchStore.getState().appendToTodaysNote(md, construct.name);
    }

    if (singleGuideId) {
      setLoggedGuideId(singleGuideId);
      setTimeout(
        () => setLoggedGuideId((prev) => (prev === singleGuideId ? null : prev)),
        1800,
      );
    } else {
      setLoggedHeaderNotice(true);
      setTimeout(() => setLoggedHeaderNotice(false), 1800);
    }
  };

  const scoreColor = (score: number) => {
    if (score >= 65) return "bg-emerald-500";
    if (score >= 45) return "bg-amber-500";
    return "bg-rose-500";
  };

  const scoreTextColor = (score: number) => {
    if (score >= 65) return p.isDark ? "text-emerald-300" : "text-emerald-700";
    if (score >= 45) return p.isDark ? "text-amber-300" : "text-amber-800";
    return p.isDark ? "text-rose-300" : "text-rose-700";
  };

  return (
    <div className={`flex h-full flex-col ${p.root}`}>
      {/* Mode Switcher: KO / Guides · HDR Donor · Base Edit */}
      <div
        role="tablist"
        aria-label="CRISPR design workflow"
        className={`grid grid-cols-3 gap-1 border-b ${p.border} px-2.5 py-2 shrink-0`}
      >
        {(
          [
            { id: "guides", label: "KO / Guides" },
            { id: "hdr", label: "HDR Donor" },
            { id: "base_edit", label: "Base Edit" },
          ] as const
        ).map((tab) => {
          const active = designerTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setDesignerTab(tab.id)}
              className={`rounded-md px-2 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                active ? p.chipActive : p.chipInactive
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {designerTab === "hdr" ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <CrisprHdrView
            construct={construct}
            selection={selection}
            theme={theme}
            prefill={hdrPrefill}
            onConsumePrefill={() => setHdrPrefill(null)}
            onSelectRange={onSelectRange}
            onAddPrimer={onAddPrimer}
            onCreateConstruct={onCreateConstruct}
            onLogToTodaysNote={onLogToTodaysNote}
          />
        </div>
      ) : designerTab === "base_edit" ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <CrisprBaseEditView
            construct={construct}
            selection={selection}
            theme={theme}
            onSelectRange={onSelectRange}
            onAddPrimer={onAddPrimer}
            onCreateConstruct={onCreateConstruct}
            onLogToTodaysNote={onLogToTodaysNote}
            onSwitchToHdr={(prefill) => {
              setHdrPrefill({ ...prefill, nonce: Date.now() });
              setDesignerTab("hdr");
            }}
          />
        </div>
      ) : (
        <>
          {/* Header & Designer Controls */}
          <div className={`border-b ${p.border} px-3 py-2.5 space-y-2`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Crosshair
              className={`h-3.5 w-3.5 shrink-0 ${
                p.isDark ? "text-teal-400" : "text-teal-700"
              }`}
            />
            <span className="truncate text-xs font-semibold tracking-tight">
              CRISPR gRNA Designer
            </span>
            <MetricHelpPopover
              title="Doench RS2 & Construct-Local Specificity"
              body={SCIENTIFIC_HELP.crispr}
              theme={theme}
            />
          </div>
          {crisprResult.guides.length > 0 && (
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                onClick={() => handleLogGuidesToNote(crisprResult.guides.slice(0, 5))}
                className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                title="Log top ranked CRISPR guides & cloning oligos to Today's Note"
              >
                {loggedHeaderNotice ? (
                  <Check
                    className={`h-3 w-3 ${
                      p.isDark ? "text-emerald-400" : "text-emerald-700"
                    }`}
                  />
                ) : (
                  <BookPlus className="h-3 w-3" />
                )}
                {loggedHeaderNotice ? "Logged" : "Log to Today's Note"}
              </button>
              <button
                type="button"
                onClick={handleSaveTopGuides}
                className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${p.buttonSecondary}`}
                title="Attach top guides to construct map"
              >
                {savedNotice ? (
                  <Check
                    className={`h-3 w-3 ${
                      p.isDark ? "text-emerald-400" : "text-emerald-700"
                    }`}
                  />
                ) : (
                  <Save className="h-3 w-3" />
                )}
                {savedNotice ? "Saved" : "Pin Top"}
              </button>
            </div>
          )}
        </div>

        {/* Cas Enzyme Selector Pills */}
        <div className="flex flex-wrap gap-1">
          {CAS_LIST.map((cas) => {
            const rnaBlocked =
              construct.moleculeType === "RNA" && !isCas13Enzyme(cas);
            return (
              <button
                key={cas}
                type="button"
                disabled={rnaBlocked}
                title={
                  rnaBlocked
                    ? `${cas} targets DNA only (switch to Cas13 for RNA)`
                    : undefined
                }
                onClick={() => handleSelectCas(cas)}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors ${
                  casEnzyme === cas ? p.chipActive : p.chipInactive
                } ${rnaBlocked ? "opacity-45 cursor-not-allowed" : "cursor-pointer"}`}
              >
                <span>{cas}</span>
                {rnaBlocked && (
                  <span className="text-[9px] uppercase opacity-75">DNA</span>
                )}
              </button>
            );
          })}
        </div>

        <div
          className={`flex items-center justify-between text-[11px] font-mono ${p.textMuted}`}
        >
          <span>
            PAM: <strong className={p.textPrimary}>{casSpec.pam}</strong> (
            {casSpec.pamSide === "3_prime" ? "3'" : "5'"})
          </span>
          <span>Spacer: {casSpec.spacerLength} nt</span>
        </div>

        {/* Target & Cloning Vector Dropdowns */}
        <div className="grid grid-cols-2 gap-1.5">
          <div>
            <label
              htmlFor="crispr-target-region"
              className={`mb-0.5 block text-[11px] ${p.textMuted}`}
            >
              Target Region
            </label>
            <select
              id="crispr-target-region"
              value={targetMode}
              onChange={(e) => setTargetMode(e.target.value)}
              className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
            >
              <option value="auto">
                Auto ({selection ? "Selection" : "Primary CDS / Full"})
              </option>
              {selection && (
                <option value="selection">
                  Selection ({selection.start + 1}..{selection.end})
                </option>
              )}
              <option value="full">Full Construct</option>
              {construct.features.map((f) => (
                <option key={f.id} value={`featureId:${f.id}`}>
                  {f.name} ({f.type})
                </option>
              ))}
            </select>
          </div>
          <div>
            <label
              htmlFor="crispr-cloning-vector"
              className={`mb-0.5 block text-[11px] ${p.textMuted}`}
            >
              Cloning Vector
            </label>
            <select
              id="crispr-cloning-vector"
              value={cloningVector}
              onChange={(e) =>
                setCloningVector(e.target.value as CloningVectorChoice)
              }
              className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
            >
              {isCas13Enzyme(casEnzyme) ? (
                <>
                  <option value="pXR003_BbsI">pXR003 CasRx (BbsI)</option>
                  <option value="pLentiRNAGuide_BsmBI">pLentiRNAGuide (BsmBI)</option>
                </>
              ) : (
                <>
                  {casEnzyme === "Cas12a" && (
                    <option value="cas12a_default">
                      Cas12a Default (pY010 BsmBI)
                    </option>
                  )}
                  <option value="pX330_BbsI">pX330 (BbsI)</option>
                  <option value="lentiCRISPRv2_BsmBI">lentiCRISPRv2 (BsmBI)</option>
                </>
              )}
              <option value="none">None (Spacer Only)</option>
            </select>
          </div>
        </div>

        {/* Reference Genome Selector & Custom FASTA Upload */}
        <div
          className={`rounded-md border px-2 py-1.5 space-y-1.5 ${p.border} ${p.surface}`}
        >
          <div className="flex items-center justify-between gap-1.5">
            <label
              htmlFor="crispr-reference-genome"
              className={`flex items-center gap-1 text-[11px] font-medium ${p.textSecondary}`}
            >
              <Database className="h-3 w-3 shrink-0" />
              <span>Reference Genome</span>
            </label>
            <div className="flex items-center gap-1.5">
              {genomeLoading && (
                <span className="inline-flex items-center gap-1 text-[10px] text-indigo-400">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  {genomeProgress
                    ? `Screening ${genomeProgress.done}/${genomeProgress.total}`
                    : "Screening"}
                </span>
              )}
              {!genomeLoading && referenceGenome !== "local" && (
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                    installedGenomes.some((g) => g.id === referenceGenome) ||
                    genomeSource === "tauri" ||
                    (referenceGenome === "custom_fasta" && customFasta)
                      ? p.isDark
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-emerald-50 text-emerald-700"
                      : genomeSource === "gggenome"
                        ? p.isDark
                          ? "bg-sky-500/15 text-sky-300"
                          : "bg-sky-50 text-sky-700"
                        : p.badgeNeutral
                  }`}
                >
                  {referenceGenome === "custom_fasta" && customFasta
                    ? `${customFasta.contigCount} contig${customFasta.contigCount === 1 ? "" : "s"}`
                    : installedGenomes.some((g) => g.id === referenceGenome) ||
                        genomeSource === "tauri"
                      ? "Indexed"
                      : genomeSource === "gggenome"
                        ? "Live (GGGenome)"
                        : !offline && getGGGenomeDatabaseId(referenceGenome, casEnzyme)
                          ? "Live / Index"
                          : "Local Index"}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <select
              id="crispr-reference-genome"
              value={referenceGenome}
              onChange={(e) => {
                const next = e.target.value as ReferenceGenomeId;
                setReferenceGenome(next);
                setOnlineGuideCap(10);
                setIndexBuildStatus(null);
                if (next === "custom_fasta" && !customFasta) {
                  fastaInputRef.current?.click();
                }
              }}
              className={`min-w-0 flex-1 rounded-md px-2 py-1 text-[11px] ${p.input}`}
            >
              {REFERENCE_GENOME_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.label}
                  {preset.id !== "local" ? ` — ${preset.assembly}` : ""}
                </option>
              ))}
              <option value="custom_fasta">
                {customFasta
                  ? `Custom FASTA (${customFasta.name})`
                  : "Custom FASTA Upload…"}
              </option>
            </select>

            <button
              type="button"
              onClick={() => fastaInputRef.current?.click()}
              className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${p.buttonSecondary}`}
              title="Upload custom multi-contig FASTA reference (.fa / .fasta)"
            >
              <Upload className="h-3 w-3" />
              FASTA
            </button>
            <input
              ref={fastaInputRef}
              type="file"
              accept=".fa,.fasta,.fna,.txt"
              onChange={(e) => void handleFastaUpload(e)}
              className="hidden"
              aria-label="Upload custom FASTA reference"
            />
          </div>

          <div className="flex items-center justify-between gap-2 text-[10px]">
            <label className="flex cursor-pointer items-center gap-1 select-none">
              <input
                type="checkbox"
                checked={allowBulge}
                onChange={(e) => setAllowBulge(e.target.checked)}
                className="h-3 w-3 accent-indigo-500"
              />
              <span className={p.textMuted}>Include 1-bp DNA/RNA bulges</span>
            </label>
            <div className="flex items-center gap-1.5">
              {customFasta && referenceGenome === "custom_fasta" && (
                <span className={`truncate font-mono ${p.textMuted}`}>
                  {(customFasta.totalBp / 1000).toFixed(1)} kb
                </span>
              )}
              {genomeSource === "gggenome" &&
                crisprResult.guides.length > onlineGuideCap && (
                  <button
                    type="button"
                    onClick={() => setOnlineGuideCap(crisprResult.guides.length)}
                    className="font-medium text-sky-400 hover:underline"
                    title="Screen all ranked guides via live GGGenome API"
                  >
                    Screen all {crisprResult.guides.length}
                  </button>
                )}
              {referenceGenome !== "local" &&
                referenceGenome !== "custom_fasta" &&
                !installedGenomes.some((g) => g.id === referenceGenome) &&
                Boolean(getTauriInvoke()) && (
                  <button
                    type="button"
                    disabled={buildingIndex}
                    onClick={() => void handleBuildLocalGenomeIndex()}
                    className="font-medium text-indigo-400 hover:underline disabled:opacity-50"
                    title="Compile a local genome index from a FASTA file for offline sub-100ms screening"
                  >
                    {buildingIndex ? "Indexing…" : "Build Index"}
                  </button>
                )}
            </div>
          </div>
          {indexBuildStatus && (
            <div className={`text-[10px] font-mono ${p.textMuted}`}>
              {indexBuildStatus}
            </div>
          )}
        </div>

        {/* GC & Poly-T Filters */}
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-md border px-2 py-1.5 text-[11px] ${p.border} ${p.surface}`}
        >
          <div className="flex items-center gap-1 font-mono tabular-nums">
            <span className={p.textMuted}>GC%</span>
            <input
              type="number"
              aria-label="Minimum GC percentage"
              min={0}
              max={100}
              value={minGc}
              onChange={(e) => {
                const raw = Number(e.target.value);
                if (!Number.isNaN(raw)) {
                  setMinGc(Math.max(0, Math.min(100, raw)));
                }
              }}
              onBlur={() => {
                if (minGc > maxGc) setMaxGc(minGc);
              }}
              className={`w-14 rounded px-1 py-0.5 text-center text-[11px] ${p.input}`}
            />
            <span className={p.textMuted}>–</span>
            <input
              type="number"
              aria-label="Maximum GC percentage"
              min={0}
              max={100}
              value={maxGc}
              onChange={(e) => {
                const raw = Number(e.target.value);
                if (!Number.isNaN(raw)) {
                  setMaxGc(Math.max(0, Math.min(100, raw)));
                }
              }}
              onBlur={() => {
                if (maxGc < minGc) setMinGc(maxGc);
              }}
              className={`w-14 rounded px-1 py-0.5 text-center text-[11px] ${p.input}`}
            />
          </div>

          <label className="flex cursor-pointer items-center gap-1 select-none">
            <input
              type="checkbox"
              checked={excludePolyT}
              onChange={(e) => setExcludePolyT(e.target.checked)}
              className="h-3.5 w-3.5 accent-indigo-500"
            />
            <span>No TTTT</span>
          </label>

          <label className="flex cursor-pointer items-center gap-1 select-none">
            <input
              type="checkbox"
              checked={includeBaseEditing}
              onChange={(e) => setIncludeBaseEditing(e.target.checked)}
              className="h-3.5 w-3.5 accent-indigo-500"
            />
            <span>CBE/ABE</span>
          </label>
        </div>

        {gcBoundsInvalid && (
          <div
            className={`flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-[11px] ${
              p.isDark
                ? "border-amber-500/35 bg-amber-500/10 text-amber-300"
                : "border-amber-300 bg-amber-50 text-amber-800"
            }`}
          >
            <span>
              Min GC% ({minGc}%) exceeds Max GC% ({maxGc}%) — using swapped
              range.
            </span>
            <button
              type="button"
              onClick={() => {
                const lo = Math.min(minGc, maxGc);
                const hi = Math.max(minGc, maxGc);
                setMinGc(lo);
                setMaxGc(hi);
              }}
              className="shrink-0 underline font-semibold"
            >
              Swap
            </button>
          </div>
        )}

        <div
          className={`flex items-center justify-between text-[11px] font-mono tabular-nums ${p.textMuted}`}
        >
          <span>
            {crisprResult.guides.length} ranked /{" "}
            {crisprResult.totalCandidatesScanned} scanned
          </span>
          <span>
            Target {crisprResult.targetStart + 1}..{crisprResult.targetEnd} bp
          </span>
        </div>
      </div>

      {/* Guide Cards */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2">
        {genomeError && (
          <div
            className={`rounded-md border px-2.5 py-2 text-[11px] space-y-1.5 ${
              p.isDark
                ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                : "border-amber-300 bg-amber-50 text-amber-800"
            }`}
          >
            <div className="flex items-start gap-1.5">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <div className="space-y-0.5">
                <p>{genomeError}</p>
                <p className="opacity-85">
                  Showing construct-local MIT/CFD &amp; Lindel frameshift
                  predictions below.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pl-5">
              {Boolean(getTauriInvoke()) &&
                referenceGenome !== "local" &&
                referenceGenome !== "custom_fasta" && (
                  <button
                    type="button"
                    disabled={buildingIndex}
                    onClick={() => void handleBuildLocalGenomeIndex()}
                    className={`rounded px-2 py-0.5 text-[10px] font-medium ${p.buttonSecondary}`}
                  >
                    {buildingIndex ? "Indexing…" : "Build Local Genome Index…"}
                  </button>
                )}
              <button
                type="button"
                onClick={() => fastaInputRef.current?.click()}
                className={`rounded px-2 py-0.5 text-[10px] font-medium ${p.buttonSecondary}`}
              >
                Upload FASTA…
              </button>
            </div>
          </div>
        )}

        {crisprResult.warnings.map((w, i) => (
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

        {crisprResult.guides.map((guide, idx) => {
          const isCopied = copiedGuideId === guide.id;
          const isAddedOligo = addedOligoGuideId === guide.id;
          const isPinned = pinnedGuideIds.has(guide.id);
          const offTargetReport =
            (referenceGenome !== "local" ? genomeReports[guide.id] : undefined) ??
            localOffTargetMap[guide.id];
          const mitSpec =
            offTargetReport?.mitSpecificity ?? guide.specificityScore;
          const cfdSpec =
            offTargetReport?.cfdSpecificity ?? guide.specificityScore;
          const fsPred = frameshiftMap[guide.id];
          const isHitsExpanded = expandedHitGuideIds.has(guide.id);
          const offTargetClean = mitSpec >= 99 && cfdSpec >= 99;
          const beHits = guide.baseEditingHits ?? [];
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

          return (
            <div
              key={guide.id}
              role="button"
              tabIndex={0}
              aria-label={`Guide #${idx + 1}, cut at ${guide.cutPosition + 1} bp, Doench RS2 ${guide.onTargetScore.toFixed(1)}`}
              onClick={() => onSelectRange(guide.start, guide.end)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelectRange(guide.start, guide.end);
                }
              }}
              className={`cursor-pointer rounded-lg border p-2.5 space-y-2 transition-colors focus:outline-none focus:ring-2 focus:ring-indigo-500/50 ${p.border} ${p.surfaceElevated} ${p.surfaceHover}`}
            >
              {/* Top Row: Rank, Spacer + PAM, Strand */}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-bold tabular-nums ${p.badgeNeutral}`}
                    >
                      #{idx + 1}
                    </span>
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
                    <span
                      className={`font-mono text-[11px] tabular-nums ${p.textMuted}`}
                    >
                      Cut {guide.cutPosition + 1} bp
                    </span>
                  </div>

                  <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-[11px] tracking-wide">
                    {casSpec.pamSide === "5_prime" && (
                      <span
                        className={`rounded px-1 py-0.5 text-[11px] font-bold ${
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
                        className={`rounded px-1 py-0.5 text-[11px] font-bold ${
                          p.isDark
                            ? "bg-amber-500/20 text-amber-300"
                            : "bg-amber-100 text-amber-800"
                        }`}
                      >
                        {guide.pam}
                      </span>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleCopyOligos(guide);
                  }}
                  className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${p.buttonSecondary}`}
                  title="Copy annealed duplex cloning oligos"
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
                  {isCopied ? "Copied" : "Copy"}
                </button>
              </div>

              {/* Doench RS2 On-Target Score Bar */}
              <div className="space-y-1">
                <div className="flex items-center justify-between font-mono text-[11px] tabular-nums">
                  <span className={p.textMuted}>Doench RS2 On-Target</span>
                  <span
                    className={`font-bold ${scoreTextColor(guide.onTargetScore)}`}
                  >
                    {guide.onTargetScore.toFixed(1)} / 100
                  </span>
                </div>
                <div
                  className={`h-1.5 w-full overflow-hidden rounded-full ${
                    p.isDark ? "bg-white/10" : "bg-slate-200"
                  }`}
                >
                  <div
                    className={`h-full rounded-full ${scoreColor(guide.onTargetScore)}`}
                    style={{
                      width: `${Math.min(100, Math.max(4, guide.onTargetScore))}%`,
                    }}
                  />
                </div>
              </div>

              {/* MIT Specificity, CFD Score & Predicted Frameshift % (Lindel) */}
              <div className="grid grid-cols-3 gap-1 font-mono text-[10px] tabular-nums">
                <div
                  className={`min-w-0 rounded border px-1.5 py-1 ${p.borderSubtle} ${p.surface}`}
                  title="Hsu et al. (2013) MIT Specificity Score (0-100; higher = fewer off-targets)"
                >
                  <div className={`truncate text-[9px] uppercase ${p.textMuted}`}>
                    MIT Spec
                  </div>
                  <div
                    className={`text-[11px] font-bold ${scoreTextColor(mitSpec)}`}
                  >
                    {mitSpec.toFixed(1)}
                  </div>
                </div>
                <div
                  className={`min-w-0 rounded border px-1.5 py-1 ${p.borderSubtle} ${p.surface}`}
                  title="Doench et al. (2016) CFD Specificity Score (0-100; accounts for wobble rG:dT & PAM cleavage)"
                >
                  <div className={`truncate text-[9px] uppercase ${p.textMuted}`}>
                    CFD Score
                  </div>
                  <div
                    className={`text-[11px] font-bold ${scoreTextColor(cfdSpec)}`}
                  >
                    {cfdSpec.toFixed(1)}
                  </div>
                </div>
                <div
                  className={`min-w-0 rounded border px-1.5 py-1 ${p.borderSubtle} ${p.surface}`}
                  title={
                    fsPred
                      ? `Lindel-style frameshift knockout prediction: ${fsPred.frameshiftPercent.toFixed(1)}% frameshift, ${fsPred.plusOneInsertionPercent.toFixed(1)}% +1 insertion, ${fsPred.inFramePercent.toFixed(1)}% in-frame${
                          fsPred.dominantMicrohomology
                            ? ` (top MH: ${fsPred.dominantMicrohomology}, Δ${fsPred.dominantDeletionLength}bp)`
                            : ""
                        }`
                      : "Lindel frameshift prediction"
                  }
                >
                  <div className={`truncate text-[9px] uppercase ${p.textMuted}`}>
                    Frameshift
                  </div>
                  <div
                    className={`text-[11px] font-bold ${
                      fsPred
                        ? fsPred.tier === "high"
                          ? p.isDark
                            ? "text-emerald-300"
                            : "text-emerald-700"
                          : fsPred.tier === "moderate"
                            ? p.isDark
                              ? "text-amber-300"
                              : "text-amber-800"
                            : p.isDark
                              ? "text-rose-300"
                              : "text-rose-700"
                        : p.textSecondary
                    }`}
                  >
                    {fsPred ? `${fsPred.frameshiftPercent.toFixed(0)}%` : "—"}
                  </div>
                </div>
              </div>

              {/* Badges: Spec Status, GC%, Self-Comp, Poly-T */}
              <div className="flex flex-wrap items-center gap-1 font-mono text-[11px] tabular-nums">
                <span
                  className={`rounded px-1.5 py-0.5 ${
                    offTargetClean
                      ? p.isDark
                        ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                        : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                      : p.isDark
                        ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
                        : "bg-amber-50 text-amber-800 border border-amber-200"
                  }`}
                  title={
                    referenceGenome === "local"
                      ? "Construct-local specificity (<=4 mismatches within this sequence); select a reference genome above for genome-wide screening."
                      : `Off-target specificity against ${offTargetReport?.genomeId ?? referenceGenome}`
                  }
                >
                  {referenceGenome === "local" ? "Local" : offTargetReport?.genomeId ?? referenceGenome}:{" "}
                  {offTargetClean ? "Unique (100)" : `${offTargetReport?.totalOffTargets ?? 0} hits`}
                </span>
                <span className={`rounded px-1.5 py-0.5 ${p.badgeNeutral}`}>
                  GC {guide.gcPercent.toFixed(0)}%
                </span>
                {guide.selfComplementarityScore !== undefined && (
                  <span
                    className={`rounded px-1.5 py-0.5 ${
                      guide.selfComplementarityScore >= 36
                        ? p.isDark
                          ? "bg-amber-500/20 text-amber-300 border border-amber-500/35"
                          : "bg-amber-50 text-amber-800 border border-amber-200"
                        : p.badgeNeutral
                    }`}
                    title="Spacer hairpin / self-complementarity score (lower is better; >=36 indicates elevated secondary structure risk)"
                  >
                    Self-comp {guide.selfComplementarityScore.toFixed(0)}
                  </span>
                )}
                {guide.hasPolyT && (
                  <span
                    className={`rounded px-1.5 py-0.5 ${
                      p.isDark
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-rose-50 text-rose-800 border border-rose-200"
                    }`}
                  >
                    Poly-T
                  </span>
                )}
              </div>

              {/* Expandable Off-Target Hits Drawer */}
              {offTargetReport && (
                <div
                  onClick={(e) => e.stopPropagation()}
                  className={`rounded-md border ${p.borderSubtle} ${p.surface}`}
                >
                  <button
                    type="button"
                    aria-expanded={isHitsExpanded}
                    onClick={() => toggleHitDrawer(guide.id)}
                    className={`flex w-full items-center justify-between gap-1.5 px-2 py-1 text-left text-[11px] font-medium transition-colors ${p.surfaceHover}`}
                  >
                    <span className="flex items-center gap-1 min-w-0">
                      {isHitsExpanded ? (
                        <ChevronDown className="h-3 w-3 shrink-0" />
                      ) : (
                        <ChevronRight className="h-3 w-3 shrink-0" />
                      )}
                      <span className="truncate">
                        Off-Target Hits ({offTargetReport.totalOffTargets})
                      </span>
                    </span>
                    <span className="flex items-center gap-1 font-mono text-[10px] tabular-nums shrink-0">
                      {offTargetReport.exonicOffTargets > 0 && (
                        <span
                          className={`rounded px-1 py-0.5 font-semibold ${
                            p.isDark
                              ? "bg-rose-500/20 text-rose-300"
                              : "bg-rose-100 text-rose-800"
                          }`}
                        >
                          {offTargetReport.exonicOffTargets} EXONIC
                        </span>
                      )}
                      {offTargetReport.intronicOffTargets > 0 && (
                        <span
                          className={`rounded px-1 py-0.5 ${
                            p.isDark
                              ? "bg-sky-500/15 text-sky-300"
                              : "bg-sky-100 text-sky-800"
                          }`}
                        >
                          {offTargetReport.intronicOffTargets} INTRONIC
                        </span>
                      )}
                      {offTargetReport.exonicOffTargets === 0 &&
                        offTargetReport.intronicOffTargets === 0 &&
                        offTargetReport.intergenicOffTargets > 0 && (
                          <span className={p.textMuted}>
                            {offTargetReport.intergenicOffTargets} INTERGENIC
                          </span>
                        )}
                    </span>
                  </button>

                  {isHitsExpanded && (
                    <div
                      className={`border-t px-2 py-1.5 space-y-1.5 ${p.borderSubtle}`}
                    >
                      <div
                        className={`flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] ${p.textMuted}`}
                      >
                        <span>
                          EXONIC {offTargetReport.exonicOffTargets} · INTRONIC{" "}
                          {offTargetReport.intronicOffTargets} · INTERGENIC{" "}
                          {offTargetReport.intergenicOffTargets}
                        </span>
                        <span>
                          {offTargetReport.source} · {offTargetReport.elapsedMs.toFixed(1)} ms
                        </span>
                      </div>

                      {offTargetReport.hits.length === 0 ? (
                        <p className={`text-[10px] ${p.textMuted}`}>
                          No off-target loci (≤4 mismatches
                          {allowBulge ? " or 1-bp bulge" : ""}) found in{" "}
                          {offTargetReport.genomeId}.
                        </p>
                      ) : (
                        <div className="max-h-44 overflow-y-auto space-y-1 pr-0.5">
                          {offTargetReport.hits
                            .slice(0, 25)
                            .map((hit: OffTargetHit, hi: number) => (
                              <div
                                key={`${hit.chromosome}-${hit.position}-${hit.strand}-${hi}`}
                                className={`rounded border px-1.5 py-1 font-mono text-[10px] space-y-0.5 ${p.borderSubtle} ${p.surfaceElevated}`}
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <div className="flex items-center gap-1 min-w-0">
                                    <span
                                      className={`rounded px-1 py-0 text-[9px] font-bold ${regionBadgeClass(
                                        hit.regionClass,
                                        p.isDark,
                                        p.badgeNeutral
                                      )}`}
                                    >
                                      {hit.regionClass}
                                    </span>
                                    {hit.gene && (
                                      <span className="truncate font-semibold">
                                        {hit.gene}
                                      </span>
                                    )}
                                    <span
                                      className={`truncate ${p.textMuted}`}
                                    >
                                      {hit.chromosome}:{hit.position + 1} (
                                      {hit.strand === 1 ? "+" : "-"})
                                    </span>
                                  </div>
                                  <span
                                    className={`shrink-0 tabular-nums ${p.textMuted}`}
                                  >
                                    {hit.mismatches}MM
                                    {hit.bulgeType && hit.bulgeType !== "none"
                                      ? `+${hit.bulgeType.toUpperCase()}bulge`
                                      : ""}
                                  </span>
                                </div>

                                <div className="flex items-center justify-between gap-1">
                                  <span className="break-all tracking-tight">
                                    {renderMismatchedSpacer(
                                      hit.spacer,
                                      hit.mismatchPositions,
                                      p.isDark
                                    )}
                                    <span className={p.textMuted}>
                                      +{hit.pam}
                                    </span>
                                  </span>
                                  <span
                                    className={`shrink-0 tabular-nums ${p.textMuted}`}
                                  >
                                    CFD {hit.cfdScore.toFixed(2)} · MIT{" "}
                                    {hit.mitScore.toFixed(2)}
                                  </span>
                                </div>
                              </div>
                            ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Guide Notes */}
              {guide.notes && (
                <p
                  className={`text-[11px] leading-snug ${
                    p.isDark ? "text-amber-300/90" : "text-amber-800"
                  }`}
                >
                  {guide.notes}
                </p>
              )}

              {/* Interactive CBE / ABE Base Editing Window Pills */}
              {includeBaseEditing && beHits.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  {beHits.slice(0, 5).map((hit, hi) => (
                    <button
                      key={hi}
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onSelectRange(
                          hit.constructPosition,
                          Math.min(
                            construct.sequence.length,
                            hit.constructPosition + 1
                          )
                        );
                      }}
                      title={`Jump to editable base at construct position ${hit.constructPosition + 1} bp`}
                      className={`cursor-pointer rounded px-1.5 py-0.5 font-mono text-[11px] tabular-nums transition-opacity hover:opacity-85 ${
                        hit.editor === "CBE"
                          ? p.isDark
                            ? "bg-cyan-500/15 text-cyan-300 border border-cyan-500/30"
                            : "bg-cyan-50 text-cyan-800 border border-cyan-200"
                          : p.isDark
                            ? "bg-purple-500/15 text-purple-300 border border-purple-500/30"
                            : "bg-purple-50 text-purple-800 border border-purple-200"
                      }`}
                    >
                      {hit.editor} pos{hit.spacerPosition} ({hit.refBase}→
                      {hit.editedBase}
                      {hit.aaChange ? ` ${hit.aaChange}` : ""})
                    </button>
                  ))}
                </div>
              )}

              {/* Compact Cloning Oligo Preview with exact adapter & U6 G/C highlighting */}
              {guide.cloningOligos && fwdParts && revParts && (
                <div
                  className={`rounded border px-2 py-1 font-mono text-[11px] leading-relaxed ${p.borderSubtle} ${p.surface}`}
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

              {/* Per-Guide Action Bar */}
              <div className="flex items-center justify-end gap-1.5 pt-0.5">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleLogGuidesToNote([guide], guide.id);
                  }}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  title="Log this guide & cloning oligos to Today's Note"
                >
                  {loggedGuideId === guide.id ? (
                    <Check
                      className={`h-3 w-3 ${
                        p.isDark ? "text-emerald-400" : "text-emerald-700"
                      }`}
                    />
                  ) : (
                    <BookPlus className="h-3 w-3" />
                  )}
                  {loggedGuideId === guide.id ? "Logged" : "Log"}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleAddGuideToOligos(guide, idx);
                  }}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${p.buttonSecondary}`}
                  title="Add guide cloning oligos to construct primer/oligo list"
                >
                  {isAddedOligo ? (
                    <Check
                      className={`h-3 w-3 ${
                        p.isDark ? "text-emerald-400" : "text-emerald-700"
                      }`}
                    />
                  ) : (
                    <Plus className="h-3 w-3" />
                  )}
                  {isAddedOligo ? "Added" : "Add to Oligos"}
                </button>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleTogglePinGuide(guide);
                  }}
                  className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${
                    isPinned ? p.chipActive : p.buttonSecondary
                  }`}
                  title={
                    isPinned
                      ? "Unpin guide from construct map"
                      : "Pin this guide to construct map"
                  }
                >
                  <Pin className="h-3 w-3" />
                  {isPinned ? "Pinned" : "Pin"}
                </button>
              </div>
            </div>
          );
        })}
      </div>
        </>
      )}
    </div>
  );
};
