import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  EyeOff,
  FlaskConical,
  Scissors,
  Search,
  TestTube2,
  X,
} from "lucide-react";
import {
  checkDoubleDigestCompatibility,
  findRestrictionSites,
  type CutSite,
  type MethylationState,
} from "@pstash/bio-core";
import {
  ENZYME_SETS,
  REBASE_ENZYME_MAP,
  type RestrictionEnzyme,
} from "@pstash/bio-data";
import type { InspectorPanelProps } from "./types";
import { getPanelPalette, isDnaConstruct } from "./panelTheme";
import {
  MetricHelpPopover,
  NonDnaGuard,
  SCIENTIFIC_HELP,
} from "./MetricHelpPopover";

export interface EnzymesPanelProps extends InspectorPanelProps {
  onSimulateDigestInGel?: (enzymes: string[]) => void;
}

type PresetSetId =
  | "common"
  | "unique"
  | "golden_gate"
  | "six_cutters"
  | "eight_cutters"
  | "all"
  | `custom:${string}`;

interface EnzymeGroupSummary {
  name: string;
  def?: RestrictionEnzyme;
  sites: CutSite[];
  activeCuts: number;
  blockedCuts: number;
  warnings: Set<"dam" | "dcm" | "cpg">;
}

export const EnzymesPanel: React.FC<EnzymesPanelProps> = ({
  construct,
  theme,
  activeEnzymes,
  customEnzymeSets,
  inspectorFocus,
  onClearInspectorFocus,
  onSelectRange,
  onUpdateConstruct,
  onSelectEnzymes,
  onSimulateDigestInGel,
}) => {
  const p = getPanelPalette(theme);
  const [activeSet, setActiveSet] = useState<PresetSetId>("unique");
  const [query, setQuery] = useState("");
  const [onlyCutters, setOnlyCutters] = useState(true);
  // Dedicated 2–4 enzyme "Digest Tube" for unambiguous double-digest buffer/temp/star-activity checking
  const [digestTube, setDigestTube] = useState<string[]>([]);
  const [showAllCompatWarnings, setShowAllCompatWarnings] = useState(false);
  const [highlightedEnzyme, setHighlightedEnzyme] = useState<string | null>(
    null
  );
  const enzymeRowRefs = useRef<Map<string, HTMLDivElement | null>>(new Map());
  const highlightTimerRef = useRef<number | null>(null);
  const focusRafRef = useRef<number | null>(null);
  const lastHandledFocusSeqRef = useRef<number | null>(null);

  // Reset activeSet if a selected custom enzyme set was deleted
  useEffect(() => {
    if (activeSet.startsWith("custom:")) {
      const id = activeSet.slice("custom:".length);
      const stillExists = (customEnzymeSets ?? []).some((s) => s.id === id);
      if (!stillExists) {
        setActiveSet("unique");
      }
    }
  }, [activeSet, customEnzymeSets]);

  // Reset transient tube expansion and highlight on construct switch
  useEffect(() => {
    setShowAllCompatWarnings(false);
    setHighlightedEnzyme(null);
  }, [construct.id]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (focusRafRef.current !== null) {
        cancelAnimationFrame(focusRafRef.current);
        focusRafRef.current = null;
      }
    };
  }, []);

  const isDna = isDnaConstruct(construct);

  const methylation: MethylationState = construct.metadata.methylation ?? {
    dam: true,
    dcm: true,
    cpg: false,
  };

  // Resolve enzyme list for the selected set tab
  const candidateEnzymeNames = useMemo<string[] | undefined>(() => {
    if (activeSet === "common") return ENZYME_SETS.common;
    if (activeSet === "unique") return undefined; // scan all REBASE, filter to 1 active or 1 blocked unique site
    if (activeSet === "all") return undefined; // scan all REBASE enzymes without unique filter
    if (activeSet === "golden_gate") return ENZYME_SETS.golden_gate;
    if (activeSet === "six_cutters") return ENZYME_SETS.six_cutters;
    if (activeSet === "eight_cutters") return ENZYME_SETS.eight_cutters;
    if (activeSet.startsWith("custom:")) {
      const id = activeSet.slice("custom:".length);
      const found = customEnzymeSets?.find((s) => s.id === id);
      return found?.enzymes ?? [];
    }
    return ENZYME_SETS.common;
  }, [activeSet, customEnzymeSets]);

  // Scan construct live whenever sequence, topology, methylation, or set changes
  const cutSites = useMemo(() => {
    if (!isDna) return [];
    return findRestrictionSites(construct, {
      enzymeNames: candidateEnzymeNames,
      includeBlocked: true,
      includeNicking: true,
      methylationOverride: methylation,
    });
  }, [construct, candidateEnzymeNames, methylation, isDna]);

  const enzymeSummaries = useMemo<EnzymeGroupSummary[]>(() => {
    if (!isDna) return [];
    const byName = new Map<string, EnzymeGroupSummary>();

    // Seed candidate enzymes so 0-cutters can be shown when `onlyCutters === false`
    if (candidateEnzymeNames) {
      for (const name of candidateEnzymeNames) {
        const def = REBASE_ENZYME_MAP[name];
        const key = def?.name ?? name;
        if (!byName.has(key)) {
          byName.set(key, {
            name: key,
            def,
            sites: [],
            activeCuts: 0,
            blockedCuts: 0,
            warnings: new Set(),
          });
        }
      }
    } else if (activeSet === "all" && !onlyCutters) {
      for (const def of Object.values(REBASE_ENZYME_MAP)) {
        if (!byName.has(def.name)) {
          byName.set(def.name, {
            name: def.name,
            def,
            sites: [],
            activeCuts: 0,
            blockedCuts: 0,
            warnings: new Set(),
          });
        }
      }
    }

    for (const site of cutSites) {
      let entry = byName.get(site.enzymeName);
      if (!entry) {
        entry = {
          name: site.enzymeName,
          def: REBASE_ENZYME_MAP[site.enzymeName],
          sites: [],
          activeCuts: 0,
          blockedCuts: 0,
          warnings: new Set(),
        };
        byName.set(site.enzymeName, entry);
      }
      entry.sites.push(site);
      if (site.methylationBlocked) {
        entry.blockedCuts += 1;
      } else {
        entry.activeCuts += 1;
      }
      for (const w of site.methylationWarnings) {
        entry.warnings.add(w);
      }
    }

    let list = Array.from(byName.values());

    if (activeSet === "unique") {
      // Include methylation-blocked unique cutters (0 active + 1 blocked*) so Dam/Dcm alerts stay visible
      list = list.filter(
        (e) =>
          e.activeCuts === 1 || (e.activeCuts === 0 && e.blockedCuts === 1)
      );
    } else if (onlyCutters) {
      list = list.filter((e) => e.sites.length > 0);
    }

    const q = query.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (e) =>
          e.name.toLowerCase().includes(q) ||
          (e.def?.recognitionSeq.toLowerCase().includes(q) ?? false)
      );
    }

    list.sort((a, b) => {
      // Unique active cutters first, then blocked unique cutters, then multi-cutters, then alphabetical
      const rank = (e: EnzymeGroupSummary) =>
        e.activeCuts === 1
          ? 0
          : e.activeCuts === 0 && e.blockedCuts === 1
            ? 1
            : e.activeCuts > 1
              ? 2
              : 3;
      const aRank = rank(a);
      const bRank = rank(b);
      if (aRank !== bRank) return aRank - bRank;
      if (a.activeCuts !== b.activeCuts) return a.activeCuts - b.activeCuts;
      return a.name.localeCompare(b.name);
    });

    return list;
  }, [cutSites, candidateEnzymeNames, activeSet, onlyCutters, query, isDna]);

  const activeSetLookup = useMemo(() => new Set(activeEnzymes), [activeEnzymes]);
  const tubeLookup = useMemo(() => new Set(digestTube), [digestTube]);

  // Total methylation-blocked sites across the scanned set (not just filtered subset)
  const blockedTotal = useMemo(
    () => cutSites.filter((s) => s.methylationBlocked).length,
    [cutSites]
  );

  // Checked enzymes for Double-Digest Compatibility:
  // Prefer user's explicit Digest Tube (up to 4); if empty and 2..4 map enzymes are selected, check those;
  // if >4 map enzymes are visible, clearly prompt/use explicit Digest Tube or first 4 cutting active enzymes.
  const checkedDigestEnzymes = useMemo(() => {
    if (digestTube.length >= 2) return digestTube;
    if (digestTube.length === 1) return digestTube;
    if (activeEnzymes.length >= 2 && activeEnzymes.length <= 4) {
      return activeEnzymes;
    }
    return [];
  }, [digestTube, activeEnzymes]);

  const digestCompat = useMemo(() => {
    if (!isDna || checkedDigestEnzymes.length < 2) return null;
    return checkDoubleDigestCompatibility(checkedDigestEnzymes);
  }, [checkedDigestEnzymes, isDna]);

  // Handle external inspector focus requests (e.g. double-clicking a cut site on a map canvas)
  useEffect(() => {
    if (!inspectorFocus || inspectorFocus.kind !== "enzyme") return;
    if (lastHandledFocusSeqRef.current === inspectorFocus.seq) return;

    lastHandledFocusSeqRef.current = inspectorFocus.seq;
    const targetName = inspectorFocus.name;

    // Ensure the active enzyme set can display the focused enzyme (e.g. multi-cutters when on "unique", or enzymes outside all presets)
    if (activeSet === "unique") {
      const targetSites = cutSites.filter((s) => s.enzymeName === targetName);
      const activeCuts = targetSites.filter((s) => !s.methylationBlocked).length;
      const blockedCuts = targetSites.filter((s) => s.methylationBlocked).length;
      const isUniqueVisible =
        activeCuts === 1 || (activeCuts === 0 && blockedCuts === 1);
      if (!isUniqueVisible) {
        if (ENZYME_SETS.common.includes(targetName)) {
          setActiveSet("common");
        } else if (ENZYME_SETS.golden_gate.includes(targetName)) {
          setActiveSet("golden_gate");
        } else if (ENZYME_SETS.six_cutters.includes(targetName)) {
          setActiveSet("six_cutters");
        } else if (ENZYME_SETS.eight_cutters.includes(targetName)) {
          setActiveSet("eight_cutters");
        } else {
          const matchingCustom = (customEnzymeSets ?? []).find((s) =>
            s.enzymes.includes(targetName)
          );
          if (matchingCustom) {
            setActiveSet(`custom:${matchingCustom.id}`);
          } else {
            setActiveSet("all");
          }
        }
      }
    } else if (
      activeSet !== "all" &&
      candidateEnzymeNames &&
      !candidateEnzymeNames.includes(targetName)
    ) {
      if (ENZYME_SETS.common.includes(targetName)) {
        setActiveSet("common");
      } else if (ENZYME_SETS.golden_gate.includes(targetName)) {
        setActiveSet("golden_gate");
      } else if (ENZYME_SETS.six_cutters.includes(targetName)) {
        setActiveSet("six_cutters");
      } else if (ENZYME_SETS.eight_cutters.includes(targetName)) {
        setActiveSet("eight_cutters");
      } else {
        const matchingCustom = (customEnzymeSets ?? []).find((s) =>
          s.enzymes.includes(targetName)
        );
        if (matchingCustom) {
          setActiveSet(`custom:${matchingCustom.id}`);
        } else {
          setActiveSet("all");
        }
      }
    }

    setQuery(targetName);
    setOnlyCutters(false);
    setHighlightedEnzyme(targetName);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedEnzyme(null);
    }, 2500);

    if (focusRafRef.current !== null) {
      cancelAnimationFrame(focusRafRef.current);
      focusRafRef.current = null;
    }
    focusRafRef.current = requestAnimationFrame(() => {
      focusRafRef.current = null;
      enzymeRowRefs.current
        .get(targetName)
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });

    onClearInspectorFocus?.();
  }, [
    inspectorFocus,
    activeSet,
    cutSites,
    candidateEnzymeNames,
    customEnzymeSets,
    onClearInspectorFocus,
  ]);

  if (!isDna) {
    return (
      <NonDnaGuard
        construct={construct}
        panelName="Restriction Enzymes"
        theme={theme}
      />
    );
  }

  const toggleEnzymeOnMap = (name: string) => {
    if (activeSetLookup.has(name)) {
      onSelectEnzymes(activeEnzymes.filter((e) => e !== name));
    } else {
      onSelectEnzymes([...activeEnzymes, name]);
    }
  };

  const toggleEnzymeInTube = (name: string) => {
    setDigestTube((prev) => {
      if (prev.includes(name)) {
        return prev.filter((e) => e !== name);
      }
      if (prev.length >= 4) {
        return [...prev.slice(1), name];
      }
      return [...prev, name];
    });
  };

  const toggleMethylation = (key: keyof MethylationState) => {
    const next: MethylationState = {
      ...methylation,
      [key]: !methylation[key],
    };
    onUpdateConstruct(
      {
        ...construct,
        metadata: {
          ...construct.metadata,
          methylation: next,
          updatedAt: new Date().toISOString(),
        },
      },
      `Toggle ${key.toUpperCase()} methylation`
    );
  };

  const handleSelectVisibleOnMap = () => {
    const visibleCutters = enzymeSummaries
      .filter((e) => e.activeCuts > 0)
      .slice(0, 18)
      .map((e) => e.name);
    onSelectEnzymes(visibleCutters);
  };

  const handleSimulateInGel = () => {
    const enzymesForGel =
      digestTube.length > 0
        ? digestTube
        : activeEnzymes.length > 0
          ? activeEnzymes.slice(0, 4)
          : enzymeSummaries
              .filter((e) => e.activeCuts >= 1 && e.activeCuts <= 4)
              .slice(0, 2)
              .map((e) => e.name);
    onSimulateDigestInGel?.(enzymesForGel);
  };

  const allCompatWarnings = digestCompat
    ? [
        ...digestCompat.warnings.map((text) => ({ kind: "warn" as const, text })),
        ...digestCompat.starActivityWarnings.map((text) => ({
          kind: "star" as const,
          text: `Star Activity: ${text}`,
        })),
      ]
    : [];
  const visibleCompatWarnings = showAllCompatWarnings
    ? allCompatWarnings
    : allCompatWarnings.slice(0, 2);

  return (
    <div className={`flex h-full flex-col ${p.root}`}>
      {/* Header & Controls */}
      <div className={`border-b ${p.border} px-3 py-2.5 space-y-2`}>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <Scissors
              className={`h-3.5 w-3.5 shrink-0 ${
                p.isDark ? "text-cyan-300" : "text-cyan-700"
              }`}
            />
            <span className="truncate text-xs font-semibold tracking-tight">
              Restriction Enzymes
            </span>
            <span
              className={`rounded-full px-1.5 py-0.5 text-[11px] font-mono tabular-nums ${p.badgeNeutral}`}
            >
              {enzymeSummaries.length}
            </span>
          </div>
          {onSimulateDigestInGel && (
            <button
              type="button"
              onClick={handleSimulateInGel}
              className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonPrimary}`}
              title="Open Agarose Gel Simulator with Digest Tube / active enzymes"
            >
              <FlaskConical className="h-3 w-3" />
              Gel
            </button>
          )}
        </div>

        {/* Preset & Custom Enzyme Set Tabs */}
        <div className="flex flex-wrap gap-1">
          {(
            [
              ["unique", "Unique"],
              ["common", "Common"],
              ["golden_gate", "Golden Gate"],
              ["six_cutters", "6-Cutters"],
              ["eight_cutters", "8-Cutters"],
              ["all", "All"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveSet(id)}
              className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                activeSet === id ? p.chipActive : p.chipInactive
              }`}
            >
              {label}
            </button>
          ))}
          {(customEnzymeSets ?? []).map((cs) => {
            const tabId: PresetSetId = `custom:${cs.id}`;
            return (
              <button
                key={cs.id}
                type="button"
                onClick={() => setActiveSet(tabId)}
                className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                  activeSet === tabId ? p.chipActive : p.chipInactive
                }`}
                title={`Custom set (${cs.enzymes.length} enzymes)`}
              >
                {cs.name}
              </button>
            );
          })}
        </div>

        {/* Dam / Dcm / CpG Methylation Checkboxes + Help */}
        <div
          className={`rounded-md border px-2.5 py-1.5 space-y-1 ${p.border} ${p.surface}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span
              className={`inline-flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider ${p.textMuted}`}
            >
              Methylation
              <MetricHelpPopover
                title="Dam / Dcm / CpG Methylation & Star Activity"
                body={SCIENTIFIC_HELP.methylation}
                theme={theme}
              />
            </span>
            <div className="flex items-center gap-2.5">
              {(
                [
                  ["dam", "Dam", "GATC (E. coli)"],
                  ["dcm", "Dcm", "CCWGG (E. coli)"],
                  ["cpg", "CpG", "CG (Mammalian)"],
                ] as const
              ).map(([key, label, hint]) => (
                <label
                  key={key}
                  title={hint}
                  className="flex cursor-pointer items-center gap-1 text-[11px] font-medium select-none"
                >
                  <input
                    type="checkbox"
                    checked={methylation[key]}
                    onChange={() => toggleMethylation(key)}
                    className="h-3.5 w-3.5 rounded border-slate-500 accent-indigo-600"
                  />
                  <span className={methylation[key] ? p.textPrimary : p.textMuted}>
                    {label}
                  </span>
                </label>
              ))}
            </div>
          </div>
          <p className={`text-[11px] leading-snug ${p.textMuted}`}>
            <span className={p.isDark ? "text-rose-300 font-semibold" : "text-rose-700 font-semibold"}>
              *
            </span>{" "}
            blocked (use <code>dam−/dcm−</code> strain) · amber = impaired
          </p>
        </div>

        {/* Dedicated Digest Tube & Double-Digest Compatibility Checker */}
        <div
          className={`rounded-lg border px-2.5 py-2 text-[11px] space-y-1.5 ${
            digestCompat
              ? digestCompat.sequentialRequired
                ? p.isDark
                  ? "border-rose-500/35 bg-rose-500/10"
                  : "border-rose-300 bg-rose-50"
                : digestCompat.tempMismatch ||
                    digestCompat.starActivityWarnings.length > 0
                  ? p.isDark
                    ? "border-amber-500/35 bg-amber-500/10"
                    : "border-amber-300 bg-amber-50"
                  : p.isDark
                    ? "border-emerald-500/30 bg-emerald-500/10"
                    : "border-emerald-300 bg-emerald-50"
              : `${p.border} ${p.surface}`
          }`}
        >
          <div className="flex items-center justify-between gap-1.5">
            <span className="inline-flex items-center gap-1 font-semibold">
              <TestTube2
                className={`h-3.5 w-3.5 shrink-0 ${
                  p.isDark ? "text-indigo-300" : "text-indigo-700"
                }`}
              />
              <span>Digest Compatibility</span>
            </span>
            {digestTube.length > 0 && (
              <button
                type="button"
                onClick={() => setDigestTube([])}
                className={`text-[11px] cursor-pointer hover:underline ${p.textMuted}`}
              >
                Clear tube
              </button>
            )}
          </div>

          {checkedDigestEnzymes.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1">
              {checkedDigestEnzymes.map((enzName) => (
                <span
                  key={enzName}
                  className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[11px] ${p.chipActive}`}
                >
                  {enzName}
                  {digestTube.includes(enzName) && (
                    <button
                      type="button"
                      onClick={() => toggleEnzymeInTube(enzName)}
                      aria-label={`Remove ${enzName} from digest tube`}
                      className="cursor-pointer opacity-75 hover:opacity-100"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </span>
              ))}
              {checkedDigestEnzymes.length === 1 && (
                <span className={`text-[11px] ${p.textMuted}`}>
                  Pick 1 more enzyme (tube icon) to check double digest
                </span>
              )}
            </div>
          ) : (
            <p className={`text-[11px] ${p.textMuted}`}>
              Click the tube icon on 2–4 enzymes below to check NEB buffer, temp
              &amp; star-activity compatibility (independent of the{" "}
              {activeEnzymes.length} map enzymes).
            </p>
          )}

          {digestCompat && (
            <div className="space-y-1.5 pt-0.5">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="font-semibold flex items-center gap-1">
                  {digestCompat.sequentialRequired ? (
                    <AlertTriangle
                      className={`h-3.5 w-3.5 shrink-0 ${
                        p.isDark ? "text-rose-300" : "text-rose-700"
                      }`}
                    />
                  ) : digestCompat.tempMismatch ? (
                    <AlertTriangle
                      className={`h-3.5 w-3.5 shrink-0 ${
                        p.isDark ? "text-amber-300" : "text-amber-700"
                      }`}
                    />
                  ) : (
                    <Check
                      className={`h-3.5 w-3.5 shrink-0 ${
                        p.isDark ? "text-emerald-300" : "text-emerald-700"
                      }`}
                    />
                  )}
                  <span>
                    {digestCompat.sequentialRequired
                      ? `Sequential Digest (${
                          digestCompat.recommendedBuffer ?? "incompatible buffers"
                        } · ${
                          digestCompat.incubationTempsC.length > 0
                            ? digestCompat.incubationTempsC
                                .map((t) => `${t}°C`)
                                .join(" / ")
                            : `${digestCompat.incubationTempC ?? 37}°C`
                        })`
                      : `${digestCompat.recommendedBuffer ?? "rCutSmart"} · ${
                          digestCompat.incubationTempsC.length > 1
                            ? digestCompat.incubationTempsC
                                .map((t) => `${t}°C`)
                                .join(" → ")
                            : `${digestCompat.incubationTempC ?? 37}°C`
                        } · Compatible`}
                  </span>
                </span>
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                    digestCompat.heatInactivation.allHeatInactivatable
                      ? p.isDark
                        ? "bg-white/[0.08] text-slate-200"
                        : "bg-white text-slate-800 border border-slate-300"
                      : p.isDark
                        ? "bg-amber-500/20 text-amber-200"
                        : "bg-amber-100 text-amber-900"
                  }`}
                >
                  {digestCompat.heatInactivation.allHeatInactivatable &&
                  digestCompat.heatInactivation.maxTempC
                    ? `Heat-inact ${digestCompat.heatInactivation.maxTempC}°C`
                    : `Column cleanup (${digestCompat.heatInactivation.nonInactivatable
                        .slice(0, 2)
                        .join(", ")})`}
                </span>
              </div>

              {visibleCompatWarnings.map((item, idx) => (
                <div
                  key={idx}
                  className={`flex items-start gap-1 text-[11px] leading-snug ${
                    item.kind === "star"
                      ? p.isDark
                        ? "text-amber-300"
                        : "text-amber-900"
                      : p.textSecondary
                  }`}
                >
                  <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
                  <span>{item.text}</span>
                </div>
              ))}

              {allCompatWarnings.length > 2 && (
                <button
                  type="button"
                  onClick={() => setShowAllCompatWarnings((v) => !v)}
                  className={`inline-flex items-center gap-1 text-[11px] font-medium cursor-pointer ${
                    p.isDark ? "text-indigo-300" : "text-indigo-700"
                  } hover:underline`}
                >
                  {showAllCompatWarnings ? (
                    <>
                      <ChevronUp className="h-3 w-3" /> Show fewer warnings
                    </>
                  ) : (
                    <>
                      <ChevronDown className="h-3 w-3" /> Show all{" "}
                      {allCompatWarnings.length} warnings
                    </>
                  )}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Search + Map visibility controls */}
        <div className="flex items-center gap-1.5">
          <div className="relative flex-1">
            <Search
              className={`pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 ${p.textMuted}`}
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search enzyme or motif (e.g. GAATTC)..."
              aria-label="Search restriction enzymes or motifs"
              className={`w-full rounded-md py-1 pl-8 pr-6 text-xs ${p.input}`}
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label="Clear enzyme search"
                className={`absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer ${p.textMuted}`}
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          {activeSet !== "unique" && (
            <button
              type="button"
              onClick={() => setOnlyCutters((v) => !v)}
              className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${
                onlyCutters ? p.chipActive : p.chipInactive
              }`}
              title="Toggle showing 0-cutters"
            >
              {onlyCutters ? "Cutters" : "All"}
            </button>
          )}
        </div>

        {/* Active Map Overlay Summary Bar */}
        <div className="flex items-center justify-between text-[11px]">
          <span className={p.textMuted}>
            On map:{" "}
            <span className={`font-mono font-semibold ${p.textPrimary}`}>
              {activeEnzymes.length}
            </span>
            {blockedTotal > 0 && (
              <span
                className={`ml-2 inline-flex items-center gap-0.5 font-medium ${
                  p.isDark ? "text-rose-300" : "text-rose-700"
                }`}
              >
                <AlertTriangle className="h-3 w-3" />
                {blockedTotal} blocked*
              </span>
            )}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleSelectVisibleOnMap}
              className={`cursor-pointer hover:underline ${
                p.isDark ? "text-indigo-300" : "text-indigo-700"
              }`}
            >
              Show set
            </button>
            {activeEnzymes.length > 0 && (
              <button
                type="button"
                onClick={() => onSelectEnzymes([])}
                className={`cursor-pointer ${p.textMuted} ${
                  p.isDark ? "hover:text-rose-300" : "hover:text-rose-700"
                }`}
              >
                Clear
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Enzyme List */}
      <div className={`flex-1 overflow-y-auto divide-y ${p.divider}`}>
        {enzymeSummaries.length === 0 ? (
          <div className="px-4 py-10 text-center">
            <p className={`text-xs font-medium ${p.textSecondary}`}>
              No matching restriction sites
            </p>
            <p className={`mt-1 text-[11px] ${p.textMuted}`}>
              Try another enzyme set or toggle off &ldquo;Cutters&rdquo; to see
              non-cutters.
            </p>
          </div>
        ) : (
          enzymeSummaries.map((enz) => {
            const isOnMap = activeSetLookup.has(enz.name);
            const inTube = tubeLookup.has(enz.name);
            const hasBlocked = enz.blockedCuts > 0;
            const hasWarning = enz.warnings.size > 0;
            const firstSite = enz.sites[0];
            const overhangLabel =
              enz.def?.enzymeClass === "Nicking"
                ? "Nick"
                : enz.def?.overhangType === "5_prime"
                  ? "5'"
                  : enz.def?.overhangType === "3_prime"
                    ? "3'"
                    : enz.def?.overhangType === "blunt"
                      ? "Blunt"
                      : "";

            return (
              <div
                key={enz.name}
                ref={(el) => {
                  if (el) {
                    enzymeRowRefs.current.set(enz.name, el);
                  } else {
                    enzymeRowRefs.current.delete(enz.name);
                  }
                }}
                className={`px-3 py-2 transition-colors ${
                  highlightedEnzyme === enz.name
                    ? p.isDark
                      ? "bg-cyan-500/15 ring-1 ring-inset ring-cyan-400/70"
                      : "bg-cyan-50 ring-1 ring-inset ring-cyan-500/70"
                    : isOnMap
                      ? p.isDark
                        ? "bg-indigo-500/[0.08]"
                        : "bg-indigo-50/70"
                      : p.surfaceHover
                }`}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => toggleEnzymeOnMap(enz.name)}
                      aria-label={
                        isOnMap
                          ? `Hide ${enz.name} from map`
                          : `Show ${enz.name} on map`
                      }
                      aria-pressed={isOnMap}
                      className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors cursor-pointer ${
                        isOnMap
                          ? "border-indigo-600 bg-indigo-600 text-white"
                          : p.isDark
                            ? "border-white/25 text-transparent hover:border-indigo-400"
                            : "border-slate-300 text-transparent hover:border-indigo-500"
                      }`}
                    >
                      <Check className="h-3 w-3" />
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        if (firstSite) {
                          onSelectRange(
                            firstSite.recognitionStart,
                            firstSite.recognitionEnd
                          );
                        } else {
                          toggleEnzymeOnMap(enz.name);
                        }
                      }}
                      className="flex min-w-0 items-baseline gap-1.5 text-left cursor-pointer hover:underline"
                      title={
                        firstSite
                          ? `Jump to first ${enz.name} site at ${firstSite.topCut + 1} bp`
                          : `Toggle ${enz.name} on map`
                      }
                    >
                      <span className="truncate text-xs font-semibold">
                        {enz.name}
                        {hasBlocked && (
                          <span
                            className={`ml-0.5 ${
                              p.isDark ? "text-rose-300" : "text-rose-700"
                            }`}
                            title={`Cleavage blocked by ${Array.from(enz.warnings)
                              .join("/")
                              .toUpperCase()} methylation`}
                          >
                            *
                          </span>
                        )}
                      </span>
                      {enz.def?.recognitionSeq && (
                        <span
                          className={`truncate font-mono text-[11px] tracking-wide ${p.textMuted}`}
                        >
                          {enz.def.recognitionSeq}
                        </span>
                      )}
                    </button>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <span
                      className={`rounded-full px-1.5 py-0.5 font-mono text-[11px] tabular-nums font-medium ${
                        enz.activeCuts === 1
                          ? p.isDark
                            ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/30"
                            : "bg-emerald-50 text-emerald-800 border border-emerald-300"
                          : enz.activeCuts > 1
                            ? p.badgeNeutral
                            : p.isDark
                              ? "bg-rose-500/15 text-rose-300 border border-rose-500/30"
                              : "bg-rose-50 text-rose-800 border border-rose-300"
                      }`}
                    >
                      {enz.activeCuts === 0 && enz.blockedCuts > 0
                        ? `0× (${enz.blockedCuts} blocked*)`
                        : `${enz.activeCuts}×`}
                    </span>

                    <button
                      type="button"
                      onClick={() => toggleEnzymeInTube(enz.name)}
                      aria-label={
                        inTube
                          ? `Remove ${enz.name} from Digest Compatibility tube`
                          : `Add ${enz.name} to Digest Compatibility tube`
                      }
                      aria-pressed={inTube}
                      title={
                        inTube
                          ? "In Digest Compatibility tube (click to remove)"
                          : "Add to Digest Compatibility tube (2–4 enzymes)"
                      }
                      className={`rounded p-1 transition-colors cursor-pointer ${
                        inTube
                          ? p.isDark
                            ? "bg-indigo-500/25 text-indigo-200"
                            : "bg-indigo-100 text-indigo-800"
                          : p.buttonGhost
                      }`}
                    >
                      <TestTube2 className="h-3.5 w-3.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleEnzymeOnMap(enz.name)}
                      aria-label={
                        isOnMap
                          ? `Hide ${enz.name} from map`
                          : `Show ${enz.name} on map`
                      }
                      aria-pressed={isOnMap}
                      className={`rounded p-1 cursor-pointer ${p.buttonGhost}`}
                      title={isOnMap ? "Visible on map" : "Hidden on map"}
                    >
                      {isOnMap ? (
                        <Eye
                          className={`h-3.5 w-3.5 ${
                            p.isDark ? "text-indigo-300" : "text-indigo-700"
                          }`}
                        />
                      ) : (
                        <EyeOff className="h-3.5 w-3.5 opacity-60" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Sub-line NEB Buffer / Overhang metadata chip (clean fit at 344px) */}
                {(enz.def?.buffer || overhangLabel) && (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 pl-5 text-[11px]">
                    {enz.def?.buffer && (
                      <span
                        title={`NEB Buffer: ${enz.def.buffer} (${enz.def.incubationTempC}°C)`}
                        className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${p.badgeNeutral}`}
                      >
                        {enz.def.buffer} · {enz.def.incubationTempC}°C
                      </span>
                    )}
                    {overhangLabel && (
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${p.badgeNeutral}`}
                      >
                        {overhangLabel}
                      </span>
                    )}
                  </div>
                )}

                {/* Cut positions + Methylation warnings */}
                {(enz.sites.length > 0 || hasWarning) && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1 pl-5">
                    {enz.sites.slice(0, 8).map((site, idx) => (
                      <button
                        key={`${site.enzymeName}-${site.topCut}-${idx}`}
                        type="button"
                        onClick={() =>
                          onSelectRange(site.recognitionStart, site.recognitionEnd)
                        }
                        className={`rounded px-1.5 py-0.5 font-mono text-[11px] tabular-nums transition-colors cursor-pointer ${
                          site.methylationBlocked
                            ? p.isDark
                              ? "bg-rose-500/15 text-rose-300 border border-rose-500/30 line-through"
                              : "bg-rose-50 text-rose-800 border border-rose-300 line-through"
                            : site.methylationWarnings.length > 0
                              ? p.isDark
                                ? "bg-amber-500/15 text-amber-300 border border-amber-500/30"
                                : "bg-amber-50 text-amber-900 border border-amber-300"
                              : p.chipInactive
                        }`}
                        title={
                          site.methylationBlocked
                            ? `Blocked by ${site.methylationWarnings
                                .join(", ")
                                .toUpperCase()} methylation at ${site.topCut + 1} bp`
                            : site.methylationWarnings.length > 0
                              ? `Impaired by ${site.methylationWarnings
                                  .join(", ")
                                  .toUpperCase()} methylation at ${site.topCut + 1} bp`
                              : `Jump to cut at ${site.topCut + 1} bp`
                        }
                      >
                        {site.topCut + 1}
                        {site.methylationBlocked ? "*" : ""}
                      </button>
                    ))}
                    {enz.sites.length > 8 && (
                      <span className={`font-mono text-[11px] ${p.textMuted}`}>
                        +{enz.sites.length - 8} more
                      </span>
                    )}
                    {hasWarning && (
                      <span
                        className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium ${
                          hasBlocked
                            ? p.isDark
                              ? "bg-rose-500/15 text-rose-300"
                              : "bg-rose-50 text-rose-800"
                            : p.isDark
                              ? "bg-amber-500/15 text-amber-300"
                              : "bg-amber-50 text-amber-900"
                        }`}
                      >
                        <AlertTriangle className="h-3 w-3" />
                        {Array.from(enz.warnings)
                          .map((w) => w.toUpperCase())
                          .join("/")}
                        {hasBlocked ? " blocked" : " impaired"}
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
