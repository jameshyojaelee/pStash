import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  Copy,
  FileUp,
  FolderSearch,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import {
  KnownAppPaths,
  type MigrationBundle,
  type MigrationConflictStrategy,
  type MigrationFileEntry,
  type MigrationMergeResult,
  type MigrationSource,
  migrateFromFiles,
} from "@pstash/bio-core";
import { REBASE_ENZYMES } from "@pstash/bio-data";
import { useWorkbenchStore } from "../../store/workbench-store";
import {
  InfoTip,
  detectPlatform,
  getTauriInvoke,
  isTauriEnvironment,
  useModalFocusTrap,
} from "../common";

const SOURCES: Array<{
  id: MigrationSource;
  name: string;
  tagline: string;
  formats: string;
}> = [
  {
    id: "auto",
    name: "Auto-Detect",
    tagline: "Automatically detects SnapGene, Benchling, ApE, or Geneious files",
    formats: ".dna, .ftrs, .zip, .ape, .gb, .geneious",
  },
  {
    id: "snapgene",
    name: "SnapGene",
    tagline: "Plasmids, customCommonFeatures.ftrs, SnapGene.ini",
    formats: ".dna, .rna, .prot, .ftrs, .ini",
  },
  {
    id: "benchling",
    name: "Benchling",
    tagline: "ZIP exports, GenBank/FASTA, CSV oligos & HTML ELN notes",
    formats: ".zip, .gb, .csv, .html",
  },
  {
    id: "ape",
    name: "ApE",
    tagline: "ApE sequences, Default_Features.txt & Default_Enzymes.txt",
    formats: ".ape, .gb, .txt",
  },
  {
    id: "geneious",
    name: "Geneious Prime",
    tagline: "Geneious XML archives & workspace exports",
    formats: ".geneious, .zip, .gb, .fasta",
  },
];

const KNOWN_ENZYME_NAMES = REBASE_ENZYMES.map((e) => e.name);

const LINUX_FALLBACK_PATHS: Array<{ path: string; description: string }> = [
  { path: "~/.local/share/SnapGene/", description: "SnapGene user data (Linux)" },
  { path: "~/.config/ApE/", description: "ApE default features & enzymes (Linux)" },
  { path: "~/Geneious*/", description: "Geneious Prime workspace (Linux)" },
];

export const MigrationWizardModal: React.FC = () => {
  const isOpen = useWorkbenchStore((s) => s.migrationWizardOpen);
  const setOpen = useWorkbenchStore((s) => s.setMigrationWizardOpen);
  const theme = useWorkbenchStore((s) => s.theme);
  const constructs = useWorkbenchStore((s) => s.constructs);
  const applyMigrationBundle = useWorkbenchStore((s) => s.applyMigrationBundle);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const addToast = useWorkbenchStore((s) => s.addToast);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [source, setSource] = useState<MigrationSource>("auto");
  const [conflictStrategy, setConflictStrategy] =
    useState<MigrationConflictStrategy>("rename");
  const [dragOver, setDragOver] = useState(false);
  const [selectedFileCount, setSelectedFileCount] = useState(0);
  const [readErrors, setReadErrors] = useState<string[]>([]);
  const [bundle, setBundle] = useState<MigrationBundle | null>(null);
  const [commitResult, setCommitResult] = useState<MigrationMergeResult | null>(
    null,
  );
  const [probeMessage, setProbeMessage] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const sessionIdRef = useRef(0);
  const titleId = useId();

  const isDark = theme === "dark";
  const isTauri = isTauriEnvironment();
  const mutedText = isDark ? "text-slate-400" : "text-slate-600";

  // Cleanly reset wizard state on EVERY close transition (including Escape key!)
  useEffect(() => {
    if (!isOpen) {
      sessionIdRef.current += 1;
      setStep(1);
      setBundle(null);
      setCommitResult(null);
      setProbeMessage(null);
      setReadErrors([]);
      setDragOver(false);
    }
  }, [isOpen]);

  const handleClose = () => {
    setOpen(false);
  };

  useModalFocusTrap(isOpen, dialogRef, handleClose);

  // Re-evaluate dry-run preview whenever bundle, strategy, or workspace constructs change
  const dryRunResult = useMemo(() => {
    if (!bundle) return null;
    return applyMigrationBundle(bundle, conflictStrategy, true);
  }, [bundle, conflictStrategy, constructs, applyMigrationBundle]);

  if (!isOpen) return null;

  const platform = detectPlatform();
  const platformLabel =
    platform === "darwin"
      ? "macOS"
      : platform === "win32"
        ? "Windows"
        : platform === "ipados"
          ? "iPadOS"
          : platform === "ios"
            ? "iOS"
            : "Linux";

  const osPaths =
    platform !== "darwin" && platform !== "win32"
      ? LINUX_FALLBACK_PATHS
      : source === "snapgene" || source === "ape" || source === "geneious"
        ? KnownAppPaths[source][platform]
        : [
            ...KnownAppPaths.snapgene[platform].slice(0, 2),
            ...KnownAppPaths.ape[platform].slice(0, 1),
            ...KnownAppPaths.geneious[platform].slice(0, 1),
          ];

  const processFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    const mySession = sessionIdRef.current;
    setSelectedFileCount(files.length);
    setReadErrors([]);

    // Use Promise.allSettled so 1 unreadable file NEVER aborts the rest of the batch!
    const settled = await Promise.allSettled(
      files.map(async (f): Promise<MigrationFileEntry> => ({
        relativePath:
          (f as File & { webkitRelativePath?: string }).webkitRelativePath ||
          f.name,
        bytes: new Uint8Array(await f.arrayBuffer()),
        modifiedAt: new Date(f.lastModified).toISOString(),
      })),
    );

    if (mySession !== sessionIdRef.current) return;

    const entries: MigrationFileEntry[] = [];
    const failedMessages: string[] = [];
    settled.forEach((res, idx) => {
      if (res.status === "fulfilled") {
        entries.push(res.value);
      } else {
        const msg =
          res.reason instanceof Error ? res.reason.message : String(res.reason);
        failedMessages.push(`${files[idx]?.name ?? "file"}: ${msg}`);
      }
    });

    setReadErrors(failedMessages);
    if (entries.length === 0) {
      addToast({
        kind: "error",
        title: "Could not read selected files",
        description: failedMessages[0] ?? "No readable files found.",
      });
      return;
    }

    const parsedBundle = migrateFromFiles(entries, {
      source,
      extractEmbeddedPrimers: true,
      knownEnzymes: KNOWN_ENZYME_NAMES,
    });

    if (mySession !== sessionIdRef.current) return;
    setBundle(parsedBundle);
    setStep(2);
  };

  const autoScanCliCmd = `pstash migrate --from ${source} --auto-detect`;

  const handleScanLocalSetup = async () => {
    const invoke = getTauriInvoke();
    if (isTauri && invoke) {
      try {
        const detected = await invoke("probe_legacy_apps", { source });
        setProbeMessage(
          `Desktop scan completed: ${JSON.stringify(detected).slice(0, 160)}`,
        );
        return;
      } catch (err) {
        setProbeMessage(
          `Desktop scan failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
    }

    // In Web mode, copy the exact working CLI auto-detect command instead of returning a confusing error
    await copyToClipboard(autoScanCliCmd, "CLI Auto-Scan command");
    setProbeMessage(
      `Copied "${autoScanCliCmd}" — run it in your terminal to scan local SnapGene/ApE/Geneious folders, or drop files below.`,
    );
  };

  const handleCommit = () => {
    if (!bundle) return;
    const res = applyMigrationBundle(bundle, conflictStrategy, false);
    setCommitResult(res);
    setStep(3);
    addToast({
      kind: "success",
      title: `Migration complete (${bundle.source})`,
      description: `Imported ${res.summary.counts.constructs.imported} constructs, ${res.summary.counts.customFeatures.imported} custom features, ${res.summary.counts.oligos.imported} oligos`,
    });
  };

  const cliCmd = `pstash migrate --from ${bundle?.source ?? source} --conflict ${conflictStrategy} --auto-detect ./exports --sync`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-xs cg-backdrop-in"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`w-full max-w-2xl max-h-[88vh] rounded-2xl border shadow-2xl flex flex-col overflow-hidden cg-modal-in ${
          isDark
            ? "bg-[#12151E] border-white/[0.12] text-slate-100"
            : "bg-white border-slate-200 text-slate-900"
        }`}
      >
        {/* Header */}
        <div
          className={`px-5 py-3.5 border-b flex items-center justify-between shrink-0 ${
            isDark ? "border-white/[0.08]" : "border-slate-200"
          }`}
        >
          <div className="flex items-center gap-2.5">
            <div
              className={`w-7 h-7 rounded-lg flex items-center justify-center ${
                isDark
                  ? "bg-emerald-500/20 text-emerald-300"
                  : "bg-emerald-100 text-emerald-800"
              }`}
            >
              <FileUp className="w-4 h-4" />
            </div>
            <div>
              <h2 id={titleId} className="text-sm font-semibold">
                1-Click Setup &amp; Library Migration Wizard
              </h2>
              <p className={`text-[11px] ${mutedText}`}>
                Bring your plasmids, custom features, enzyme sets, oligos &amp; lab notes
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="Close Migration Wizard"
            onClick={handleClose}
            className={`p-1.5 rounded-lg cursor-pointer ${
              isDark
                ? "text-slate-400 hover:text-slate-100 hover:bg-white/10"
                : "text-slate-600 hover:text-slate-900 hover:bg-slate-100"
            }`}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step Indicator */}
        <ol
          aria-label="Migration steps"
          className={`px-5 py-2 border-b flex flex-wrap items-center gap-2 text-[11px] font-medium shrink-0 ${
            isDark
              ? "bg-[#0E1118] border-white/[0.07]"
              : "bg-slate-50 border-slate-200"
          }`}
        >
          {(
            [
              [1, "1. Source & Files"],
              [2, "2. Dry-Run Preview"],
              [3, "3. Imported"],
            ] as const
          ).map(([n, label]) => (
            <li
              key={n}
              aria-current={step === n ? "step" : undefined}
              className={`px-2.5 py-1 rounded-full ${
                step === n
                  ? isDark
                    ? "bg-indigo-500/20 text-indigo-200"
                    : "bg-indigo-100 text-indigo-800"
                  : step > n
                    ? isDark
                      ? "text-emerald-300"
                      : "text-emerald-800"
                    : mutedText
              }`}
            >
              {label}
            </li>
          ))}
        </ol>

        {/* Step Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {step === 1 && (
            <>
              {/* Source Cards */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {SOURCES.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    aria-pressed={source === s.id}
                    onClick={() => setSource(s.id)}
                    className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                      source === s.id
                        ? isDark
                          ? "border-indigo-500 bg-indigo-500/15"
                          : "border-indigo-600 bg-indigo-50"
                        : isDark
                          ? "border-white/[0.08] bg-[#1A1E2B]/50 hover:border-white/20"
                          : "border-slate-200 bg-slate-50 hover:border-slate-300"
                    }`}
                  >
                    <div className="text-xs font-semibold">{s.name}</div>
                    <div className={`text-[11px] mt-0.5 leading-snug ${mutedText}`}>
                      {s.tagline}
                    </div>
                    <div
                      className={`text-[11px] font-mono mt-1.5 truncate ${
                        isDark ? "text-cyan-300" : "text-cyan-800"
                      }`}
                    >
                      {s.formats}
                    </div>
                  </button>
                ))}
              </div>

              {/* Verified OS Paths + Local Scan / Copy CLI */}
              <div
                className={`p-3.5 rounded-xl border space-y-2 ${
                  isDark
                    ? "bg-[#0B0D12] border-white/[0.08]"
                    : "bg-slate-50 border-slate-200"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span
                    className={`text-[11px] font-semibold ${
                      isDark ? "text-slate-200" : "text-slate-800"
                    }`}
                  >
                    Verified {platformLabel} Library Paths
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleScanLocalSetup()}
                    className={`h-7 px-2.5 rounded-md text-[11px] font-medium flex items-center gap-1 cursor-pointer ${
                      isDark
                        ? "bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200"
                        : "bg-cyan-100 hover:bg-cyan-200 text-cyan-900"
                    }`}
                  >
                    <FolderSearch className="w-3 h-3" />
                    {isTauri
                      ? `Scan Local ${platformLabel} Setup`
                      : "Copy CLI Auto-Scan Command"}
                  </button>
                </div>
                <div className="space-y-1">
                  {osPaths.map((p) => (
                    <div
                      key={p.path}
                      className="flex items-center justify-between gap-2 text-[11px]"
                    >
                      <code className={`font-mono truncate ${mutedText}`}>
                        {p.path}
                      </code>
                      <button
                        type="button"
                        aria-label={`Copy path ${p.description}`}
                        onClick={() => void copyToClipboard(p.path, p.description)}
                        className={`shrink-0 p-1 rounded cursor-pointer ${
                          isDark
                            ? "text-slate-400 hover:text-cyan-300"
                            : "text-slate-600 hover:text-indigo-700"
                        }`}
                        title="Copy path"
                      >
                        <Copy className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </div>
                {probeMessage && (
                  <div
                    className={`text-[11px] rounded-lg px-2.5 py-1.5 border ${
                      isDark
                        ? "text-amber-200 bg-amber-500/10 border-amber-500/25"
                        : "text-amber-900 bg-amber-50 border-amber-300"
                    }`}
                  >
                    {probeMessage}
                  </div>
                )}
              </div>

              {/* Keyboard-Accessible Drag-and-Drop Picker (<button>) */}
              <div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) void processFiles(e.target.files);
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    void processFiles(e.dataTransfer.files);
                  }}
                  onClick={() => fileInputRef.current?.click()}
                  className={`w-full p-7 rounded-2xl border-2 border-dashed text-center cursor-pointer transition-all ${
                    dragOver
                      ? "border-cyan-500 bg-cyan-500/10"
                      : isDark
                        ? "border-white/15 bg-[#1A1E2B]/30 hover:border-indigo-400/60 hover:bg-indigo-500/5"
                        : "border-slate-300 bg-slate-50 hover:border-indigo-500"
                  }`}
                >
                  <Upload className={`w-7 h-7 mx-auto mb-2 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />
                  <div className="text-xs font-semibold">
                    Drop SnapGene .dna / .ftrs, Benchling .zip, ApE .txt, or Geneious files here
                  </div>
                  <div className={`text-[11px] mt-1 ${mutedText}`}>
                    Or click / press Enter to select multiple files — 100% local in-memory dry-run preview first
                  </div>
                </button>
              </div>
            </>
          )}

          {step === 2 && bundle && dryRunResult && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-semibold flex items-center gap-2">
                    <Sparkles className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />
                    Detected Source:{" "}
                    <span
                      className={`uppercase font-mono ${
                        isDark ? "text-cyan-300" : "text-cyan-800"
                      }`}
                    >
                      {bundle.source}
                    </span>
                  </div>
                  <div className={`text-[11px] ${mutedText}`}>
                    Analyzed {selectedFileCount} file(s) — dry-run preview (nothing modified yet)
                  </div>
                </div>

                {/* Conflict Strategy + InfoTip */}
                <div className="flex items-center gap-1.5 text-[11px]">
                  <span className={mutedText}>Conflicts:</span>
                  <InfoTip
                    title="Conflict Resolution Policy"
                    body="Skip keeps existing vault items untouched. Rename imports colliding items with a numbered suffix (e.g. pUC19 (2)). Overwrite replaces existing items with the imported version."
                    isDark={isDark}
                  />
                  {(["skip", "rename", "overwrite"] as const).map((strat) => (
                    <button
                      key={strat}
                      type="button"
                      aria-pressed={conflictStrategy === strat}
                      onClick={() => setConflictStrategy(strat)}
                      className={`px-2 py-1 rounded-md font-medium capitalize cursor-pointer ${
                        conflictStrategy === strat
                          ? "bg-indigo-600 text-white"
                          : isDark
                            ? "bg-white/[0.07] text-slate-200 hover:bg-white/10"
                            : "bg-slate-200 text-slate-800 hover:bg-slate-300"
                      }`}
                    >
                      {strat}
                    </button>
                  ))}
                </div>
              </div>

              {readErrors.length > 0 && (
                <div
                  className={`p-3 rounded-xl border text-[11px] space-y-1 ${
                    isDark
                      ? "bg-rose-500/10 border-rose-500/30 text-rose-200"
                      : "bg-rose-50 border-rose-300 text-rose-900"
                  }`}
                >
                  <div className="font-semibold">
                    Skipped {readErrors.length} unreadable file(s):
                  </div>
                  {readErrors.map((err) => (
                    <div key={err} className="font-mono truncate">
                      {err}
                    </div>
                  ))}
                </div>
              )}

              {/* Counts Grid */}
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 cg-mono-num">
                {[
                  ["Constructs", bundle.constructs.length, dryRunResult.summary.counts.constructs],
                  ["Custom Features", bundle.customFeatures.length, dryRunResult.summary.counts.customFeatures],
                  ["Enzyme Sets", bundle.enzymeSets.length, dryRunResult.summary.counts.enzymeSets],
                  ["Oligos / Primers", bundle.oligos.length, dryRunResult.summary.counts.oligos],
                  ["Lab Notes", bundle.labNotes.length, dryRunResult.summary.counts.labNotes],
                  ["Preferences", bundle.preferences ? 1 : 0, null],
                ].map(([label, total, stats]) => (
                  <div
                    key={label as string}
                    className={`p-3 rounded-xl border ${
                      isDark
                        ? "bg-[#1A1E2B]/70 border-white/[0.08]"
                        : "bg-slate-50 border-slate-200"
                    }`}
                  >
                    <div className={`text-[11px] font-sans ${mutedText}`}>
                      {label as string}
                    </div>
                    <div className="text-lg font-bold mt-0.5">
                      {total as number}
                    </div>
                    {stats && typeof stats === "object" && (
                      <div className={`text-[11px] mt-0.5 ${mutedText}`}>
                        +{stats.imported} new · {stats.skipped} skip ·{" "}
                        {stats.overwritten} overwrite
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {/* Diagnostics */}
              {bundle.diagnostics.length > 0 && (
                <div
                  className={`p-3 rounded-xl border max-h-36 overflow-y-auto space-y-1 text-[11px] ${
                    isDark
                      ? "bg-[#0B0D12] border-white/[0.08]"
                      : "bg-slate-50 border-slate-200"
                  }`}
                >
                  {bundle.diagnostics.slice(0, 12).map((d, idx) => (
                    <div
                      key={`${d.code}-${idx}`}
                      className="flex items-start gap-2"
                    >
                      <AlertTriangle
                        className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                          d.level === "error"
                            ? isDark
                              ? "text-rose-400"
                              : "text-rose-700"
                            : d.level === "warning"
                              ? isDark
                                ? "text-amber-400"
                                : "text-amber-700"
                              : isDark
                                ? "text-cyan-400"
                                : "text-cyan-700"
                        }`}
                      />
                      <span className={isDark ? "text-slate-200" : "text-slate-800"}>
                        <strong className="font-mono">{d.file}:</strong>{" "}
                        {d.message}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {step === 3 && commitResult && (
            <div className="py-4 text-center space-y-4">
              <div
                className={`w-12 h-12 mx-auto rounded-2xl flex items-center justify-center ${
                  isDark
                    ? "bg-emerald-500/20 text-emerald-300"
                    : "bg-emerald-100 text-emerald-800"
                }`}
              >
                <CheckCircle2 className="w-7 h-7" />
              </div>
              <div>
                <h3 className="text-base font-semibold">
                  Workspace Migration Complete!
                </h3>
                <p className={`text-xs mt-1 ${mutedText}`}>
                  Imported{" "}
                  <strong>{commitResult.summary.counts.constructs.imported}</strong>{" "}
                  constructs,{" "}
                  <strong>{commitResult.summary.counts.customFeatures.imported}</strong>{" "}
                  custom features,{" "}
                  <strong>{commitResult.summary.counts.enzymeSets.imported}</strong>{" "}
                  enzyme sets,{" "}
                  <strong>{commitResult.summary.counts.oligos.imported}</strong>{" "}
                  oligos, and{" "}
                  <strong>{commitResult.summary.counts.labNotes.imported}</strong>{" "}
                  lab notes.
                </p>
              </div>

              <div
                className={`p-3 rounded-xl border text-left flex items-center justify-between gap-2 ${
                  isDark
                    ? "bg-[#0B0D12] border-white/[0.09]"
                    : "bg-slate-50 border-slate-200"
                }`}
              >
                <code
                  className={`text-[11px] font-mono truncate ${
                    isDark ? "text-cyan-300" : "text-cyan-800"
                  }`}
                >
                  {cliCmd}
                </code>
                <button
                  type="button"
                  onClick={() => void copyToClipboard(cliCmd, "Migration CLI command")}
                  className={`h-7 px-2.5 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0 cursor-pointer ${
                    isDark
                      ? "bg-white/[0.08] hover:bg-white/15 text-slate-100"
                      : "bg-white border border-slate-300 hover:bg-slate-100 text-slate-800"
                  }`}
                >
                  <Copy className="w-3 h-3" />
                  Copy CLI
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className={`px-5 py-3 border-t flex items-center justify-between gap-2 shrink-0 ${
            isDark
              ? "bg-[#0E1118] border-white/[0.08]"
              : "bg-slate-50 border-slate-200"
          }`}
        >
          <button
            type="button"
            onClick={() => void copyToClipboard(cliCmd, "Migration CLI command")}
            className={`text-[11px] font-mono flex items-center gap-1.5 cursor-pointer ${
              isDark
                ? "text-slate-300 hover:text-cyan-300"
                : "text-slate-700 hover:text-indigo-700"
            }`}
          >
            <Copy className="w-3 h-3" />
            Copy CLI Command
          </button>

          <div className="flex items-center gap-2">
            {step === 2 && (
              <>
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className={`h-8 px-3 rounded-lg border text-xs font-medium flex items-center gap-1 cursor-pointer ${
                    isDark
                      ? "border-white/15 text-slate-200 hover:bg-white/10"
                      : "border-slate-300 bg-white text-slate-800 hover:bg-slate-100"
                  }`}
                >
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Back
                </button>
                <button
                  type="button"
                  onClick={handleCommit}
                  className="h-8 px-4 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
                >
                  Import into Vault
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </>
            )}
            {step === 3 && (
              <button
                type="button"
                onClick={handleClose}
                className="h-8 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold cursor-pointer"
              >
                Done
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
