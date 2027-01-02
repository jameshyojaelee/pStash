import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Columns2,
  Download,
  FlaskConical,
  Image as ImageIcon,
  Layers,
  Play,
  Plus,
  RotateCcw,
  Send,
  ShieldAlert,
  Trash2,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import {
  exportGelSvg,
  resolveEnzymes,
  simulateAgaroseGel,
  simulateDigest,
  type DigestFragment,
  type GelLaneInput,
} from "@pstash/bio-core";
import {
  DEFAULT_LADDER_ID,
  DNA_LADDER_LIST,
  ENZYME_SETS,
  REBASE_ENZYME_MAP,
  REBASE_ENZYMES,
} from "@pstash/bio-data";
import {
  AgaroseGelCanvas,
  type AgaroseGelCanvasHandle,
  type GelBandHit,
  type GelDyePreset,
  getCanvasFonts,
} from "../../canvas";
import { useWorkbenchStore } from "../../store/workbench-store";
import { dispatchPixelogyExpectedDigest } from "../../lib/osi-handoff";
import { getTauriInvoke } from "../common/platform";
import type { InspectorPanelProps } from "./types";
import {
  downloadDataUrl,
  downloadTextFile,
  formatBpCompact,
  getPanelPalette,
  isDnaConstruct,
} from "./panelTheme";
import {
  MetricHelpPopover,
  NonDnaGuard,
  SCIENTIFIC_HELP,
} from "./MetricHelpPopover";

export interface AgaroseGelPanelProps extends InspectorPanelProps {
  pendingGelEnzymes?: string[] | null;
  onClearPendingGelEnzymes?: () => void;
}

interface CustomLaneSpec {
  id: string;
  label: string;
  kind: "undigested" | "digest";
  enzymes: string[];
}

const QUICK_DIGEST_PRESETS: Array<{ label: string; enzymes: string[] }> = [
  { label: "EcoRI", enzymes: ["EcoRI"] },
  { label: "EcoRI + HindIII", enzymes: ["EcoRI", "HindIII"] },
  { label: "PvuII", enzymes: ["PvuII"] },
  { label: "BamHI + XhoI", enzymes: ["BamHI", "XhoI"] },
  { label: "BsaI", enzymes: ["BsaI"] },
];

const ARABIC_TO_ROMAN: Readonly<Record<string, string>> = {
  "1": "I",
  "2": "II",
  "3": "III",
  "4": "IV",
  "5": "V",
  "6": "VI",
  "7": "VII",
  "8": "VIII",
  "9": "IX",
  "10": "X",
};

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

function suggestEnzymeName(token: string): string | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  // 1. Digit-to-Roman suffix fix (e.g. "EcoR1" -> "EcoRI", "Hind3" -> "HindIII", "BamH1" -> "BamHI", "EcoR5" -> "EcoRV")
  const romanMatch = trimmed.match(/^([A-Za-z]+?)(10|[1-9])(-HF|-hf)?$/);
  if (romanMatch) {
    const roman = ARABIC_TO_ROMAN[romanMatch[2]];
    if (roman) {
      const candidate = `${romanMatch[1]}${roman}`;
      const hit = resolveEnzymes([candidate])[0];
      if (hit) return hit.name;
    }
  }

  // 2. Closest REBASE enzyme name by case-insensitive edit distance (<= 2)
  const lower = trimmed.toLowerCase();
  let bestName: string | null = null;
  let bestDist = 3;
  for (const enz of REBASE_ENZYMES) {
    const d = levenshtein(lower, enz.name.toLowerCase());
    if (d < bestDist) {
      bestDist = d;
      bestName = enz.name;
    }
  }
  return bestName;
}

function makeInitialLanes(): CustomLaneSpec[] {
  return [
    { id: "lane-uncut", label: "Uncut", kind: "undigested", enzymes: [] },
    { id: "lane-ecori", label: "EcoRI", kind: "digest", enzymes: ["EcoRI"] },
    {
      id: "lane-ecori-hindiii",
      label: "EcoRI+HindIII",
      kind: "digest",
      enzymes: ["EcoRI", "HindIII"],
    },
    { id: "lane-pvuii", label: "PvuII", kind: "digest", enzymes: ["PvuII"] },
  ];
}

export const AgaroseGelPanel: React.FC<AgaroseGelPanelProps> = ({
  construct,
  theme,
  activeEnzymes,
  onSelectRange,
  pendingGelEnzymes,
  onClearPendingGelEnzymes,
}) => {
  const p = getPanelPalette(theme);
  const gelRef = useRef<AgaroseGelCanvasHandle | null>(null);

  const [lanes, setLanes] = useState<CustomLaneSpec[]>(makeInitialLanes);
  const [agarosePercent, setAgarosePercent] = useState(1.0);
  const [ladderId, setLadderId] = useState<string>(DEFAULT_LADDER_ID);
  const [dyePreset, setDyePreset] = useState<GelDyePreset>("sybr_safe");
  const [customEnzymeInput, setCustomEnzymeInput] = useState("");
  const [enzymeInputError, setEnzymeInputError] = useState<string | null>(null);
  const [selectedHit, setSelectedHit] = useState<GelBandHit | null>(null);
  const [hoveredHit, setHoveredHit] = useState<GelBandHit | null>(null);
  const [runTrigger, setRunTrigger] = useState(0);
  const [pixelogyTolerancePct, setPixelogyTolerancePct] = useState<number>(6);
  const [pixelogySending, setPixelogySending] = useState(false);
  const [pixelogyStatusNote, setPixelogyStatusNote] = useState<string | null>(null);

  const gelVerification = useWorkbenchStore(
    (s) => s.gelVerifications[construct.id] ?? null,
  );
  const clearGelVerification = useWorkbenchStore((s) => s.clearGelVerification);
  const addToast = useWorkbenchStore((s) => s.addToast);

  // Optional Wet-Lab Gel Photo Overlay state
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const [overlayPhotoUrl, setOverlayPhotoUrl] = useState<string | null>(null);
  const [overlayPhotoName, setOverlayPhotoName] = useState<string>("");
  const [overlayOpacity, setOverlayOpacity] = useState<number>(55);
  const [overlayOffsetY, setOverlayOffsetY] = useState<number>(0);
  const [overlayScale, setOverlayScale] = useState<number>(100);
  const [overlayMode, setOverlayMode] = useState<"overlay" | "side_by_side">("overlay");

  useEffect(() => {
    return () => {
      if (overlayPhotoUrl) {
        URL.revokeObjectURL(overlayPhotoUrl);
      }
    };
  }, [overlayPhotoUrl]);

  const handlePhotoUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (overlayPhotoUrl) {
      URL.revokeObjectURL(overlayPhotoUrl);
    }
    const url = URL.createObjectURL(file);
    setOverlayPhotoUrl(url);
    setOverlayPhotoName(file.name);
  };

  const handleClearPhoto = () => {
    if (overlayPhotoUrl) {
      URL.revokeObjectURL(overlayPhotoUrl);
    }
    setOverlayPhotoUrl(null);
    setOverlayPhotoName("");
    setOverlayOpacity(55);
    setOverlayOffsetY(0);
    setOverlayScale(100);
    if (photoInputRef.current) {
      photoInputRef.current.value = "";
    }
  };

  const seqLen = construct.sequence.length;
  const isEmptySeq = seqLen === 0;

  useEffect(() => {
    setSelectedHit(null);
    setHoveredHit(null);
    setEnzymeInputError(null);
  }, [construct.id]);

  // React to "Simulate Digest in Gel" trigger from EnzymesPanel
  useEffect(() => {
    if (!pendingGelEnzymes || pendingGelEnzymes.length === 0) return;
    const label = pendingGelEnzymes.join("+");
    setLanes((prev) => {
      const exists = prev.some(
        (l) =>
          l.kind === "digest" &&
          l.enzymes.join(",") === pendingGelEnzymes.join(",")
      );
      if (exists) return prev;
      return [
        ...prev,
        {
          id: `lane-custom-${Date.now()}`,
          label:
            label.length > 16
              ? `${pendingGelEnzymes[0]}+${pendingGelEnzymes.length - 1}`
              : label,
          kind: "digest",
          enzymes: [...pendingGelEnzymes],
        },
      ];
    });
    setRunTrigger((n) => n + 1);
    onClearPendingGelEnzymes?.();
  }, [pendingGelEnzymes, onClearPendingGelEnzymes]);

  // Run digest & gel simulation live (skip on non-DNA or 0-bp construct)
  const { simulation, fragmentsByLane } = useMemo(() => {
    if (!isDnaConstruct(construct) || construct.sequence.length === 0) {
      return { simulation: null, fragmentsByLane: {} as Record<string, DigestFragment[]> };
    }
    const fragMap: Record<string, DigestFragment[]> = {};
    const laneInputs: GelLaneInput[] = lanes.map((spec) => {
      if (spec.kind === "undigested") {
        return {
          id: spec.id,
          label: spec.label,
          kind: "undigested",
          construct,
        };
      }
      const fragments = simulateDigest(construct, spec.enzymes);
      fragMap[spec.id] = fragments;
      return {
        id: spec.id,
        label: spec.label,
        kind: "digest",
        construct,
        enzymes: spec.enzymes,
        fragments,
      };
    });

    const sim = simulateAgaroseGel(laneInputs, {
      agarosePercent,
      ladderId,
      includeLadder: true,
    });
    return { simulation: sim, fragmentsByLane: fragMap };
  }, [construct, lanes, agarosePercent, ladderId]);

  if (!isDnaConstruct(construct)) {
    return (
      <NonDnaGuard
        construct={construct}
        panelName="Agarose Gel"
        theme={theme}
      />
    );
  }

  const isSingleCutCircular = (frag: DigestFragment): boolean =>
    frag.start === frag.end &&
    construct.topology === "circular" &&
    construct.sequence.length > 0;

  const selectFragmentOnMap = (frag: DigestFragment) => {
    if (isSingleCutCircular(frag)) {
      onSelectRange(0, construct.sequence.length);
    } else {
      onSelectRange(frag.start, frag.end);
    }
  };

  const addDigestLane = (enzymes: string[], label?: string) => {
    const clean = enzymes.map((e) => e.trim()).filter(Boolean);
    if (clean.length === 0) return;
    setLanes((prev) => [
      ...prev,
      {
        id: `lane-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        label: label ?? clean.join("+"),
        kind: "digest",
        enzymes: clean,
      },
    ]);
    setRunTrigger((n) => n + 1);
  };

  const handleAddCustomLane = (e: React.FormEvent) => {
    e.preventDefault();
    const parts = customEnzymeInput
      .split(/[+,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;

    const canonicalNames: string[] = [];
    const unknownErrors: string[] = [];

    for (const token of parts) {
      const exact = REBASE_ENZYME_MAP[token];
      const resolved = exact ? [exact] : resolveEnzymes([token]);
      if (resolved.length > 0) {
        if (!canonicalNames.includes(resolved[0].name)) {
          canonicalNames.push(resolved[0].name);
        }
      } else {
        const suggestion = suggestEnzymeName(token);
        unknownErrors.push(
          suggestion
            ? `"${token}" (did you mean ${suggestion}?)`
            : `"${token}"`
        );
      }
    }

    if (unknownErrors.length > 0) {
      setEnzymeInputError(
        `Unrecognized enzyme${unknownErrors.length > 1 ? "s" : ""}: ${unknownErrors.join(", ")}`
      );
      return;
    }

    setEnzymeInputError(null);
    addDigestLane(canonicalNames);
    setCustomEnzymeInput("");
  };

  const removeLane = (id: string) => {
    setLanes((prev) => prev.filter((l) => l.id !== id));
    if (selectedHit?.laneId === id) {
      setSelectedHit(null);
    }
    if (hoveredHit?.laneId === id) {
      setHoveredHit(null);
    }
  };

  const handleExportSvg = () => {
    if (!simulation) return;
    const { fontSans, fontMono } = getCanvasFonts(useWorkbenchStore.getState().fontPreset);
    const svg = exportGelSvg(simulation, {
      theme,
      title: `${construct.name} — Virtual Agarose Gel`,
      showLadderLabels: true,
      fontSans,
      fontMono,
    });
    const safeName = construct.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    downloadTextFile(svg, `${safeName}_gel.svg`, "image/svg+xml;charset=utf-8");
  };

  const handleExportPng = () => {
    if (!simulation) return;
    const dataUrl = gelRef.current?.exportPng();
    if (!dataUrl) return;
    const safeName = construct.name.replace(/[^a-zA-Z0-9_-]/g, "_");
    downloadDataUrl(dataUrl, `${safeName}_gel.png`);
  };

  const handleSendToPixelogy = async () => {
    if (!simulation || pixelogySending) return;
    setPixelogySending(true);
    setPixelogyStatusNote(null);
    try {
      let bridgeToken: string | null = null;
      const invoke = getTauriInvoke();
      if (invoke) {
        try {
          const status = await invoke<{ token?: string }>("get_bridge_status");
          bridgeToken = status?.token ?? null;
        } catch {
          // Standalone web mode
        }
      }
      const res = await dispatchPixelogyExpectedDigest(
        {
          construct,
          simulation,
          fragmentsByLane,
          gelPercentAgarose: agarosePercent,
          ladderId,
          tolerancePct: pixelogyTolerancePct,
        },
        { bridgeToken },
      );
      if (res.status === "sent") {
        setPixelogyStatusNote(res.note ?? `Sent to Pixelogy (${res.mode})`);
        addToast({
          kind: "success",
          title: "Sent expected digest to Pixelogy",
          description: res.note,
        });
      } else if (res.status === "saved") {
        setPixelogyStatusNote(
          `Pixelogy :47851 offline — exported signed ${res.filename}`,
        );
        addToast({
          kind: "info",
          title: "Exported signed osi-live-v2 digest",
          description: res.note,
        });
      } else if (res.status === "error") {
        setPixelogyStatusNote(res.error ?? "Failed sending expected digest.");
        addToast({
          kind: "error",
          title: "Pixelogy handoff failed",
          description: res.error,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setPixelogyStatusNote(msg);
      addToast({
        kind: "error",
        title: "Pixelogy handoff failed",
        description: msg,
      });
    } finally {
      setPixelogySending(false);
    }
  };

  const inspected = hoveredHit ?? selectedHit;
  const gelSummary = construct.metadata?.gelVerification ?? null;
  const activeGelVerdict = gelVerification?.verdict ?? gelSummary?.verdict ?? null;

  return (
    <div className={`flex h-full flex-col ${p.root}`}>
      {/* Header & Controls — compact for 344px width */}
      <div className={`border-b ${p.border} px-3 py-2.5 space-y-2`}>
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1 min-w-0">
            <FlaskConical
              className={`h-3.5 w-3.5 shrink-0 ${
                p.isDark ? "text-cyan-400" : "text-cyan-700"
              }`}
            />
            <span className="truncate text-xs font-semibold tracking-tight">
              Agarose Gel
            </span>
            <MetricHelpPopover
              title="Ferguson Mobility & Plasmid Topology"
              body={SCIENTIFIC_HELP.ferguson}
              theme={theme}
            />
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={isEmptySeq}
              onClick={() => setRunTrigger((n) => n + 1)}
              className={`cg-press inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium disabled:opacity-50 disabled:cursor-not-allowed ${p.buttonPrimary}`}
              title="Run electrophoretic migration animation"
            >
              <Play className="h-3 w-3" />
              Run Gel
            </button>
            <button
              type="button"
              disabled={isEmptySeq}
              onClick={handleExportSvg}
              className={`cg-press inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium disabled:opacity-50 disabled:cursor-not-allowed ${p.buttonSecondary}`}
              title="Export publication vector SVG"
            >
              <Download className="h-3 w-3" />
              SVG
            </button>
            <button
              type="button"
              disabled={isEmptySeq}
              onClick={handleExportPng}
              className={`cg-press inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium disabled:opacity-50 disabled:cursor-not-allowed ${p.buttonSecondary}`}
              title="Export high-DPI PNG snapshot"
            >
              <ImageIcon className="h-3 w-3" />
              PNG
            </button>
          </div>
        </div>

        {/* Agarose % Slider & Ladder Selector */}
        <div className="grid grid-cols-2 gap-2">
          <div>
            <div className="mb-0.5 flex items-center justify-between text-[11px]">
              <span className={p.textMuted}>Agarose %</span>
              <span
                className={`font-mono font-semibold tabular-nums ${
                  p.isDark ? "text-cyan-400" : "text-cyan-700"
                }`}
              >
                {agarosePercent.toFixed(1)}%
              </span>
            </div>
            <input
              type="range"
              aria-label="Agarose gel percentage"
              min={0.5}
              max={3.0}
              step={0.1}
              value={agarosePercent}
              onChange={(e) => setAgarosePercent(Number(e.target.value))}
              className="w-full accent-indigo-500"
            />
          </div>

          <div>
            <label
              htmlFor="gel-dna-ladder"
              className={`mb-0.5 block text-[11px] ${p.textMuted}`}
            >
              DNA Ladder
            </label>
            <select
              id="gel-dna-ladder"
              value={ladderId}
              onChange={(e) => setLadderId(e.target.value)}
              className={`w-full rounded-md px-2 py-1 text-[11px] ${p.input}`}
            >
              {DNA_LADDER_LIST.map((ladder) => (
                <option key={ladder.id} value={ladder.id}>
                  {ladder.name
                    .replace(" DNA Ladder", "")
                    .replace("Thermo Scientific ", "")}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Dark mode fluorescent dye selector */}
        {p.isDark && (
          <div className="flex items-center justify-between">
            <span className={`text-[11px] ${p.textMuted}`}>UV Stain</span>
            <div className="flex gap-1">
              {(
                [
                  ["sybr_safe", "SYBR Safe"],
                  ["ethidium", "EtBr"],
                  ["cyan_amber", "Cyan/Amber"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setDyePreset(id)}
                  className={`rounded px-2 py-0.5 text-[11px] font-medium ${
                    dyePreset === id ? p.chipActive : p.chipInactive
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {isEmptySeq || !simulation ? (
          <div
            className={`rounded-xl border p-5 text-center space-y-1.5 ${p.border} ${p.surface}`}
          >
            <AlertTriangle
              className={`mx-auto h-5 w-5 ${
                p.isDark ? "text-amber-400" : "text-amber-700"
              }`}
            />
            <p className="text-xs font-semibold">Empty DNA Sequence (0 bp)</p>
            <p className={`text-[11px] leading-relaxed ${p.textMuted}`}>
              Add DNA bases to <strong>{construct.name}</strong> before
              simulating restriction digests and agarose gel electrophoresis.
            </p>
          </div>
        ) : (
          <>
            {/* Embedded AgaroseGelCanvas (+ optional Wet-Lab Gel Photo Overlay) */}
            <div
              className={
                overlayPhotoUrl && overlayMode === "side_by_side"
                  ? "grid grid-cols-2 gap-1.5"
                  : ""
              }
            >
              <div
                className={`relative overflow-hidden rounded-lg border ${p.border}`}
                style={{ height: 300 }}
              >
                <AgaroseGelCanvas
                  ref={gelRef}
                  simulation={simulation}
                  fragmentsByLane={fragmentsByLane}
                  selectedBand={
                    selectedHit
                      ? {
                          laneId: selectedHit.laneId,
                          bandIndex: selectedHit.bandIndex,
                        }
                      : null
                  }
                  theme={theme}
                  dyePreset={dyePreset}
                  showLadderLabels
                  showDyeFront
                  runTrigger={runTrigger}
                  className="h-full w-full"
                  onBandClick={(hit) => {
                    setSelectedHit(hit);
                    if (hit.fragment) {
                      selectFragmentOnMap(hit.fragment);
                    }
                  }}
                  onBandHover={setHoveredHit}
                />
                {overlayPhotoUrl && overlayMode === "overlay" && (
                  <img
                    src={overlayPhotoUrl}
                    alt={`Wet-lab gel overlay: ${overlayPhotoName}`}
                    className="pointer-events-none absolute inset-0 h-full w-full object-contain select-none"
                    style={{
                      opacity: overlayOpacity / 100,
                      transform: `translateY(${overlayOffsetY}px) scale(${overlayScale / 100})`,
                      transformOrigin: "center top",
                    }}
                  />
                )}
              </div>

              {overlayPhotoUrl && overlayMode === "side_by_side" && (
                <div
                  className={`relative overflow-hidden rounded-lg border ${p.border} ${
                    p.isDark ? "bg-black/60" : "bg-slate-100"
                  }`}
                  style={{ height: 300 }}
                >
                  <img
                    src={overlayPhotoUrl}
                    alt={`Wet-lab gel reference: ${overlayPhotoName}`}
                    className="h-full w-full object-contain select-none"
                    style={{
                      opacity: overlayOpacity / 100,
                      transform: `translateY(${overlayOffsetY}px) scale(${overlayScale / 100})`,
                      transformOrigin: "center top",
                    }}
                  />
                  <span className="absolute top-1.5 left-1.5 rounded bg-black/65 px-1.5 py-0.5 font-mono text-[10px] text-white">
                    Wet-Lab Photo
                  </span>
                </div>
              )}
            </div>

            {/* Wet-Lab Gel Photo Overlay Controls */}
            <div className={`rounded-lg border p-2.5 space-y-2 ${p.border} ${p.surface}`}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Layers
                    className={`h-3.5 w-3.5 shrink-0 ${
                      p.isDark ? "text-indigo-400" : "text-indigo-700"
                    }`}
                  />
                  <span
                    className={`text-[11px] font-semibold uppercase tracking-wider truncate ${p.textMuted}`}
                  >
                    Wet-Lab Gel Photo Overlay
                  </span>
                </div>

                <div className="flex items-center gap-1 shrink-0">
                  <input
                    ref={photoInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    aria-label="Upload wet-lab gel photo"
                    onChange={handlePhotoUpload}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => photoInputRef.current?.click()}
                    className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
                  >
                    <Upload className="h-3 w-3" />
                    {overlayPhotoUrl ? "Replace" : "Load PNG/JPG"}
                  </button>
                  {overlayPhotoUrl && (
                    <button
                      type="button"
                      onClick={handleClearPhoto}
                      aria-label="Remove wet-lab gel photo"
                      title="Remove overlay photo"
                      className={`inline-flex items-center rounded p-1 cursor-pointer ${p.buttonGhost}`}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              </div>

              {overlayPhotoUrl ? (
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className={`truncate font-mono text-[10.5px] ${p.textSecondary}`}>
                      {overlayPhotoName}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setOverlayMode("overlay")}
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] cursor-pointer ${
                          overlayMode === "overlay" ? p.chipActive : p.chipInactive
                        }`}
                      >
                        <Layers className="h-3 w-3" />
                        Overlay
                      </button>
                      <button
                        type="button"
                        onClick={() => setOverlayMode("side_by_side")}
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] cursor-pointer ${
                          overlayMode === "side_by_side" ? p.chipActive : p.chipInactive
                        }`}
                      >
                        <Columns2 className="h-3 w-3" />
                        Side-by-Side
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setOverlayOpacity(55);
                          setOverlayOffsetY(0);
                          setOverlayScale(100);
                        }}
                        title="Reset photo alignment"
                        className={`rounded px-1.5 py-0.5 text-[10.5px] cursor-pointer ${p.buttonGhost}`}
                      >
                        Reset
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <div className="mb-0.5 flex items-center justify-between text-[10.5px]">
                        <span className={p.textMuted}>Opacity</span>
                        <span className="font-mono tabular-nums">{overlayOpacity}%</span>
                      </div>
                      <input
                        type="range"
                        aria-label="Gel photo overlay opacity"
                        min={0}
                        max={100}
                        step={1}
                        value={overlayOpacity}
                        onChange={(e) => setOverlayOpacity(Number(e.target.value))}
                        className="w-full accent-indigo-500 cursor-pointer"
                      />
                    </div>
                    <div>
                      <div className="mb-0.5 flex items-center justify-between text-[10.5px]">
                        <span className={p.textMuted}>Y Offset</span>
                        <span className="font-mono tabular-nums">{overlayOffsetY}px</span>
                      </div>
                      <input
                        type="range"
                        aria-label="Gel photo overlay vertical offset"
                        min={-150}
                        max={150}
                        step={1}
                        value={overlayOffsetY}
                        onChange={(e) => setOverlayOffsetY(Number(e.target.value))}
                        className="w-full accent-indigo-500 cursor-pointer"
                      />
                    </div>
                    <div>
                      <div className="mb-0.5 flex items-center justify-between text-[10.5px]">
                        <span className={p.textMuted}>Scale</span>
                        <span className="font-mono tabular-nums">{overlayScale}%</span>
                      </div>
                      <input
                        type="range"
                        aria-label="Gel photo overlay scale"
                        min={50}
                        max={200}
                        step={1}
                        value={overlayScale}
                        onChange={(e) => setOverlayScale(Number(e.target.value))}
                        className="w-full accent-indigo-500 cursor-pointer"
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <p className={`text-[11px] ${p.textMuted}`}>
                  Load a PNG or JPG bench gel photo to align experimental bands directly over the virtual ladder.
                </p>
              )}
            </div>

            {/* Pixelogy Live Gel Verification (`osi-live-v2`, :47851 <-> :47821) */}
            <div className={`rounded-lg border p-2.5 space-y-2 ${p.border} ${p.surface}`}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <Send
                    className={`h-3.5 w-3.5 shrink-0 ${
                      p.isDark ? "text-emerald-400" : "text-emerald-700"
                    }`}
                  />
                  <span
                    className={`text-[11px] font-semibold uppercase tracking-wider truncate ${p.textMuted}`}
                  >
                    Pixelogy Verification
                  </span>
                  {activeGelVerdict && (
                    <span
                      data-testid="pixelogy-gel-verdict-badge"
                      className={`inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                        activeGelVerdict === "PASS"
                          ? p.isDark
                            ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                            : "bg-emerald-100 text-emerald-800 border border-emerald-300"
                          : activeGelVerdict === "PARTIAL_DIGEST"
                            ? p.isDark
                              ? "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                              : "bg-amber-100 text-amber-800 border border-amber-300"
                            : p.isDark
                              ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                              : "bg-rose-100 text-rose-800 border border-rose-300"
                      }`}
                    >
                      {activeGelVerdict === "PASS" ? (
                        <CheckCircle2 className="h-2.5 w-2.5" />
                      ) : activeGelVerdict === "PARTIAL_DIGEST" ? (
                        <ShieldAlert className="h-2.5 w-2.5" />
                      ) : (
                        <XCircle className="h-2.5 w-2.5" />
                      )}
                      {activeGelVerdict}
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  disabled={isEmptySeq || pixelogySending}
                  onClick={() => void handleSendToPixelogy()}
                  className={`cg-press inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium disabled:opacity-50 ${p.buttonPrimary}`}
                  title="Send expected digest lanes + ladder spec to Pixelogy (:47851) via osi-live-v2"
                >
                  <Send className="h-3 w-3" />
                  {pixelogySending ? "Sending…" : "Send to Pixelogy"}
                </button>
              </div>

              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className={p.textMuted}>Size Tolerance (±%)</span>
                <div className="flex items-center gap-1.5">
                  <input
                    type="number"
                    aria-label="Pixelogy band size tolerance percent"
                    min={1}
                    max={25}
                    step={0.5}
                    value={pixelogyTolerancePct}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 1 && v <= 25) {
                        setPixelogyTolerancePct(v);
                      }
                    }}
                    className={`w-16 rounded px-1.5 py-0.5 text-right font-mono text-[11px] ${p.input}`}
                  />
                  <span className={`font-mono text-[10.5px] ${p.textMuted}`}>
                    :47851
                  </span>
                </div>
              </div>

              {pixelogyStatusNote && (
                <p className={`text-[10.5px] font-mono leading-snug ${p.textSecondary}`}>
                  {pixelogyStatusNote}
                </p>
              )}

              {(gelVerification || gelSummary) && (
                <div
                  className={`rounded-md border p-2 space-y-1.5 ${p.border} ${p.surfaceElevated}`}
                >
                  <div className="flex items-center justify-between gap-2 text-[10.5px] font-mono">
                    <span className={p.textSecondary}>
                      R²={(gelVerification?.calibrationR2 ?? gelSummary?.calibrationR2 ?? 0).toFixed(4)}
                      {" · "}max |Δ|={(gelVerification?.maxAbsResidualBp ?? gelSummary?.maxAbsResidualBp ?? 0).toFixed(1)} bp
                    </span>
                    <button
                      type="button"
                      onClick={() => clearGelVerification(construct.id)}
                      className={`text-[10px] hover:underline ${p.textMuted}`}
                      title="Clear gel verification record"
                    >
                      Clear
                    </button>
                  </div>

                  <div className={`text-[10.5px] leading-snug ${p.textSecondary}`}>
                    {gelVerification?.summary ?? gelSummary?.summary}
                  </div>

                  <div className={`font-mono text-[10px] truncate ${p.textMuted}`}>
                    gel sha256: {(gelVerification?.rawGelSha256 ?? gelSummary?.rawGelSha256 ?? "").slice(0, 16)}…
                  </div>

                  {gelVerification?.thumbnailDataUrl && (
                    <div className={`overflow-hidden rounded border ${p.border}`}>
                      <img
                        src={gelVerification.thumbnailDataUrl}
                        alt={`Pixelogy verified gel for ${construct.name}`}
                        className="max-h-28 w-full object-contain bg-black/70"
                      />
                    </div>
                  )}

                  {gelVerification && gelVerification.lanes.length > 0 && (
                    <div className="space-y-1 pt-0.5">
                      {gelVerification.lanes.map((lane) => (
                        <div
                          key={`${lane.laneIndex}-${lane.constructId}`}
                          className={`rounded border px-1.5 py-1 text-[10.5px] ${p.border}`}
                        >
                          <div className="flex items-center justify-between gap-1 font-mono">
                            <span className="truncate font-semibold">
                              L{lane.laneIndex}: {lane.constructName}
                            </span>
                            <span
                              className={
                                lane.verdict === "PASS"
                                  ? p.isDark
                                    ? "text-emerald-400"
                                    : "text-emerald-700"
                                  : lane.verdict === "PARTIAL_DIGEST"
                                    ? p.isDark
                                      ? "text-amber-400"
                                      : "text-amber-700"
                                    : p.isDark
                                      ? "text-rose-400"
                                      : "text-rose-700"
                              }
                            >
                              {lane.verdict}
                            </span>
                          </div>
                          <p className={`mt-0.5 text-[10px] leading-snug ${p.textMuted}`}>
                            {lane.reason}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Band Inspector Readout */}
            <div className={`rounded-lg border p-2.5 ${p.border} ${p.surface}`}>
              <div className="flex items-center justify-between">
                <span
                  className={`text-[11px] font-semibold uppercase tracking-wider ${p.textMuted}`}
                >
                  Band Inspector
                </span>
                {inspected?.fragment && (
                  <button
                    type="button"
                    onClick={() => selectFragmentOnMap(inspected.fragment!)}
                    className={`text-[11px] font-medium hover:underline ${
                      p.isDark ? "text-indigo-400" : "text-indigo-700"
                    }`}
                  >
                    Select on map →
                  </button>
                )}
              </div>

              {inspected ? (
                <div className="mt-1.5 space-y-1 font-mono text-[11px] tabular-nums">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">
                      {inspected.laneLabel} ·{" "}
                      {formatBpCompact(inspected.band.sizeBp)}
                    </span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[11px] ${p.badgeNeutral}`}
                    >
                      {inspected.band.conformation.replace("_", " ")}
                    </span>
                  </div>
                  <div
                    className={`flex flex-wrap gap-3 text-[11px] ${p.textMuted}`}
                  >
                    <span>
                      Apparent:{" "}
                      {formatBpCompact(inspected.band.apparentSizeBp)}
                    </span>
                    {inspected.fragment && (
                      <>
                        <span>
                          {isSingleCutCircular(inspected.fragment)
                            ? `Linearized at bp ${inspected.fragment.start + 1}`
                            : `Coord: ${inspected.fragment.start + 1}..${inspected.fragment.end}`}
                        </span>
                        {(inspected.fragment.leftEnzyme ||
                          inspected.fragment.rightEnzyme) && (
                          <span>
                            Ends: {inspected.fragment.leftEnzyme ?? "5'"} /{" "}
                            {inspected.fragment.rightEnzyme ?? "3'"}
                          </span>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <p className={`mt-1 text-[11px] ${p.textMuted}`}>
                  Hover or click any gel band to inspect exact fragment bp,
                  conformation, and flanking restriction sites.
                </p>
              )}
            </div>

            {/* Multi-Lane Builder */}
            <div
              className={`rounded-lg border p-2.5 space-y-2 ${p.border} ${p.surface}`}
            >
              <div className="flex items-center justify-between">
                <span
                  className={`text-[11px] font-semibold uppercase tracking-wider ${p.textMuted}`}
                >
                  Lanes ({lanes.length})
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setLanes(makeInitialLanes());
                    setSelectedHit(null);
                    setHoveredHit(null);
                    setEnzymeInputError(null);
                  }}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] ${p.buttonGhost}`}
                  title="Reset default digest lanes"
                >
                  <RotateCcw className="h-3 w-3" />
                  Reset
                </button>
              </div>

              {/* Active Lanes List */}
              <div className="flex flex-wrap gap-1">
                {lanes.map((lane) => (
                  <span
                    key={lane.id}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-mono ${p.border} ${p.surfaceElevated}`}
                  >
                    <span>{lane.label}</span>
                    {lanes.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Remove ${lane.label} lane`}
                        onClick={() => removeLane(lane.id)}
                        className={`opacity-70 hover:opacity-100 ${
                          p.isDark
                            ? "hover:text-rose-400"
                            : "hover:text-rose-700"
                        }`}
                        title="Remove lane"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))}
              </div>

              {/* Quick Add Presets */}
              <div className="flex flex-wrap items-center gap-1">
                {QUICK_DIGEST_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => addDigestLane(preset.enzymes, preset.label)}
                    className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] ${p.chipInactive}`}
                  >
                    <Plus className="h-3 w-3" />
                    {preset.label}
                  </button>
                ))}
                {activeEnzymes.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      addDigestLane(
                        activeEnzymes.slice(0, 4),
                        activeEnzymes.slice(0, 2).join("+") +
                          (activeEnzymes.length > 2
                            ? `+${activeEnzymes.length - 2}`
                            : "")
                      )
                    }
                    className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] ${p.chipActive}`}
                  >
                    <Plus className="h-3 w-3" />
                    Active Map Enzymes
                  </button>
                )}
              </div>

              {/* Custom Enzyme Digest Input */}
              <form onSubmit={handleAddCustomLane} className="space-y-1.5">
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    aria-label="Custom restriction enzymes for new gel lane"
                    list="pstash-gel-enzymes"
                    value={customEnzymeInput}
                    onChange={(e) => {
                      setCustomEnzymeInput(e.target.value);
                      if (enzymeInputError) setEnzymeInputError(null);
                    }}
                    placeholder="Add custom lane (e.g. NcoI + NotI)..."
                    className={`flex-1 rounded-md px-2 py-1 text-[11px] ${p.input}`}
                  />
                  <datalist id="pstash-gel-enzymes">
                    {ENZYME_SETS.common.map((name) => (
                      <option key={name} value={name} />
                    ))}
                  </datalist>
                  <button
                    type="submit"
                    className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium ${p.buttonPrimary}`}
                  >
                    <Plus className="h-3 w-3" />
                    Lane
                  </button>
                </div>
                {enzymeInputError && (
                  <p
                    role="alert"
                    className={`text-[11px] font-medium ${
                      p.isDark ? "text-rose-300" : "text-rose-700"
                    }`}
                  >
                    {enzymeInputError}
                  </p>
                )}
              </form>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
