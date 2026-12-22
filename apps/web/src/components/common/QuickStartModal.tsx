import React, { useId, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Command,
  Compass,
  FileUp,
  GitMerge,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { formatShortcut, isOsiMobileHost } from "./platform";
import { useModalFocusTrap } from "./useModalFocusTrap";

export interface QuickStartModalProps {
  isOpen: boolean;
  isDark?: boolean;
  onClose: (dismissPermanently?: boolean) => void;
  onTryCloningWizard: () => void;
  onTryMigrationWizard: () => void;
  onTryCommandPalette: () => void;
  onTryBioConsole: () => void;
  onOpenScientificValidation?: () => void;
  onOpenGuide?: () => void;
}

export const QuickStartModal: React.FC<QuickStartModalProps> = ({
  isOpen,
  isDark = true,
  onClose,
  onTryCloningWizard,
  onTryMigrationWizard,
  onTryCommandPalette,
  onTryBioConsole,
  onOpenScientificValidation,
  onOpenGuide,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const [step, setStep] = useState(0);

  useModalFocusTrap(isOpen, containerRef, () => onClose(true));

  if (!isOpen) return null;

  const touch = isOsiMobileHost();
  const desktopSteps = [
    {
      title: "1. Explore Synchronized Map & Sequence",
      subtitle: "Instant Tm, GC%, translation & frame-safe base edits",
      icon: <Compass className="w-5 h-5" />,
      body: "Click or drag any region on the Circular/Linear plasmid map or nucleotide viewer. The bottom Selection HUD computes live Q5/Phusion Tm, GC%, amino-acid translation, and frame-safe CDS editing with automatic frameshift guardrails.",
      tip: `Press ${formatShortcut("F", { mod: true })} anytime to search DNA motifs (≥3 bp, RevComp/IUPAC), protein peptides, features, or enzymes right on the canvas.`,
      cta: null as { label: string; action: () => void } | null,
    },
    {
      title: "2. 1-Click Cloning Studio",
      subtitle: "Golden Gate, Gibson, Restriction, PCR & SDM",
      icon: <GitMerge className="w-5 h-5" />,
      body: "Click Clone in the top bar to design multi-part Gibson/HiFi assemblies, Golden Gate reactions with overhang fidelity scoring and silent Type IIS domestication, codon-aware SDM (e.g. eGFP Y66H), or 96-well combinatorial libraries—complete with IDT primer sheets and CLI commands.",
      tip: "Select any region and click SDM or Feature in the Selection HUD to jump directly into mutagenesis or annotation.",
      cta: {
        label: "Open Cloning Studio",
        action: () => {
          onClose(true);
          onTryCloningWizard();
        },
      },
    },
    {
      title: "3. Import Any Format or Migrate Your Lab Vault",
      subtitle: "SnapGene .dna, Benchling .zip, ApE, GenBank & Sanger .ab1",
      icon: <FileUp className="w-5 h-5" />,
      body: "Drag and drop .dna, .gb, .ape, .fasta, .ab1 Sanger chromatograms, or Benchling exports straight onto the window. Use the Migration Wizard to preview and import your existing plasmids, custom features, enzyme sets, oligos, and lab notes locally.",
      tip: "Dropping .ab1 trace files automatically aligns them against the active plasmid and opens the Verification chromatogram inspector.",
      cta: {
        label: "Open Migration Wizard",
        action: () => {
          onClose(true);
          onTryMigrationWizard();
        },
      },
    },
    {
      title: "4. Command Palette, Bio Console & AI Agents",
      subtitle: "Keyboard-first workflows + MCP integration",
      icon: <Terminal className="w-5 h-5" />,
      body: `Press ${formatShortcut("K", { mod: true })} to jump to any coordinate, feature, enzyme, or fetch from NCBI/Addgene. Press Ctrl+\` for the PyMOL-style Bio Console (inspect, digest, annotate, domesticate, mutate, crispr).`,
      tip: "Press ? anytime to view the full Keyboard Shortcuts & Gestures cheat sheet, or re-open this tour from the ? button in the Title Bar.",
      cta: {
        label: "Open Command Palette",
        action: () => {
          onClose(true);
          onTryCommandPalette();
        },
      },
    },
  ];

  // Same four steps, reworded for the iOS/iPadOS host: gestures instead of keyboard
  // shortcuts, and no Bio Console because the host does not include it
  const touchCopy: Array<Partial<(typeof desktopSteps)[number]>> = [
    {
      body: "Tap a feature or drag along the plasmid map or sequence to select a region. The bar below the map shows live Q5/Phusion Tm, GC%, amino-acid translation, and frame-safe CDS editing with automatic frameshift guardrails.",
      tip: "Pinch to zoom, move two fingers to pan, and touch and hold for more actions. To search for DNA motifs, peptides, features, or enzymes, open Seq and tap Find.",
    },
    {
      body: "Open the ⋯ menu and tap Cloning Studio to design multi-part Gibson/HiFi assemblies, Golden Gate reactions with overhang fidelity scoring and silent Type IIS domestication, codon-aware SDM (e.g. eGFP Y66H), or 96-well combinatorial libraries, complete with IDT primer sheets.",
      tip: "Select any region and tap SDM or Feature in the bar below the map to jump directly into mutagenesis or annotation.",
    },
    {
      body: "Tap the folder button in the top bar to open .dna, .gb, .ape, .fasta, or .ab1 Sanger files from the Files app. Use the Migration Wizard to preview and import your existing plasmids, custom features, enzyme sets, oligos, and lab notes locally.",
      tip: "Opening .ab1 trace files automatically aligns them against the active plasmid and opens the Verification chromatogram inspector.",
    },
    {
      title: "4. Search, Studios & Exports",
      subtitle: "Everything else is in the ⋯ menu",
      icon: <Command className="w-5 h-5" />,
      body: "Open the ⋯ menu and tap Search & Commands to jump to any coordinate, feature, or enzyme, or to fetch from NCBI/Addgene. The same menu has the Lab Notebook, Scientific Studios, LIMS, Bio-AI, and every export format.",
      tip: "Re-open this tour any time from the ? button in the top bar.",
      cta: {
        label: "Open Search & Commands",
        action: () => {
          onClose(true);
          onTryCommandPalette();
        },
      },
    },
  ];
  const steps = touch
    ? desktopSteps.map((s, idx) => ({ ...s, ...touchCopy[idx] }))
    : desktopSteps;

  const current = steps[step] ?? steps[0];

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center p-4 bg-black/55 backdrop-blur-xs cg-backdrop-in"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose(true);
      }}
    >
      <div
        ref={containerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={`w-full max-w-lg rounded-2xl border shadow-2xl overflow-hidden cg-modal-in ${
          isDark
            ? "bg-[#12151E] border-white/[0.14] text-slate-100"
            : "bg-white border-slate-200 text-slate-900"
        }${touch ? " max-h-full flex flex-col" : ""}`}
      >
        {/* Header */}
        <div
          className={`px-5 py-3.5 border-b flex items-center justify-between ${
            isDark ? "border-white/[0.08]" : "border-slate-200"
          }${touch ? " shrink-0" : ""}`}
        >
          <div className="flex items-center gap-2.5">
            <div
              className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                isDark
                  ? "bg-cyan-500/20 text-cyan-300"
                  : "bg-cyan-100 text-cyan-700"
              }`}
            >
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h2 id={titleId} className="text-sm font-semibold">
                Welcome to pStash — Quick-Start Tour
              </h2>
              <p className={`text-[11px] ${isDark ? "text-slate-400" : "text-slate-600"}`}>
                Step {step + 1} of {steps.length} · Re-open anytime via ? in the top bar
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onClose(true)}
            aria-label="Dismiss Quick-Start Tour"
            className={`p-1.5 rounded-lg cursor-pointer ${
              isDark
                ? "text-slate-400 hover:text-slate-100 hover:bg-white/10"
                : "text-slate-500 hover:text-slate-900 hover:bg-slate-100"
            }`}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Step Dots */}
        <div
          className={`px-5 py-2 border-b flex items-center gap-1.5 ${
            isDark
              ? "bg-[#0E1118] border-white/[0.07]"
              : "bg-slate-50 border-slate-200"
          }`}
        >
          {steps.map((s, idx) => (
            <button
              key={s.title}
              type="button"
              onClick={() => setStep(idx)}
              aria-current={idx === step ? "step" : undefined}
              className={`flex-1 h-1.5 rounded-full transition-colors cursor-pointer ${
                idx === step
                  ? "bg-indigo-500"
                  : idx < step
                    ? isDark
                      ? "bg-emerald-500/60"
                      : "bg-emerald-600/70"
                    : isDark
                      ? "bg-white/10"
                      : "bg-slate-300"
              }`}
              aria-label={`Go to step ${idx + 1}`}
            />
          ))}
        </div>

        {/* Body */}
        <div className={`p-5 space-y-3.5${touch ? " min-h-0 overflow-y-auto" : ""}`}>
          <div className="flex items-start gap-3">
            <div
              className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                isDark
                  ? "bg-indigo-500/20 text-indigo-300"
                  : "bg-indigo-100 text-indigo-700"
              }`}
            >
              {current.icon}
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold">{current.title}</h3>
              <p className={`text-[11px] font-medium mt-0.5 ${isDark ? "text-cyan-300" : "text-cyan-700"}`}>
                {current.subtitle}
              </p>
            </div>
          </div>

          <p className={`text-xs leading-relaxed ${isDark ? "text-slate-300" : "text-slate-700"}`}>
            {current.body}
          </p>

          <div
            className={`rounded-xl border px-3.5 py-2.5 text-[11px] leading-relaxed ${
              isDark
                ? "bg-[#0B0D12] border-white/[0.08] text-slate-300"
                : "bg-slate-50 border-slate-200 text-slate-700"
            }`}
          >
            <strong className={isDark ? "text-indigo-300" : "text-indigo-700"}>Tip: </strong>
            {current.tip}
          </div>

          {current.cta && (
            <div className="flex items-center gap-2 pt-0.5">
              <button
                type="button"
                onClick={current.cta.action}
                className={`h-8 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer ${
                  isDark
                    ? "border-indigo-400/35 bg-indigo-500/15 text-indigo-200 hover:bg-indigo-500/25"
                    : "border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100"
                }`}
              >
                <Command className="w-3.5 h-3.5" />
                {current.cta.label}
              </button>
              {step === 3 && !touch && (
                <button
                  type="button"
                  onClick={() => {
                    onClose(true);
                    onTryBioConsole();
                  }}
                  className={`h-8 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer ${
                    isDark
                      ? "border-cyan-400/35 bg-cyan-500/15 text-cyan-200 hover:bg-cyan-500/25"
                      : "border-cyan-300 bg-cyan-50 text-cyan-800 hover:bg-cyan-100"
                  }`}
                >
                  <Terminal className="w-3.5 h-3.5" />
                  Open Bio Console
                </button>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className={`px-5 py-3 border-t flex items-center justify-between ${
            isDark
              ? "bg-[#0E1118] border-white/[0.08]"
              : "bg-slate-50 border-slate-200"
          }${touch ? " shrink-0" : ""}`}
        >
          <div className="flex items-center gap-3">
            {/* On touch this row must fit a 320px phone, so it sheds links that the ? menu
                also offers, and Skip once "Start Cloning" is showing */}
            {!(touch && step === steps.length - 1) && (
              <button
                type="button"
                onClick={() => onClose(true)}
                className={`text-xs font-medium cursor-pointer ${
                  isDark
                    ? "text-slate-400 hover:text-slate-200"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                Skip tour
              </button>
            )}
            {onOpenGuide && !(touch && step > 0) && (
              <button
                type="button"
                onClick={() => {
                  onClose(true);
                  onOpenGuide();
                }}
                className={`text-xs font-medium inline-flex items-center gap-1 cursor-pointer ${
                  isDark
                    ? "text-violet-300 hover:text-violet-200"
                    : "text-violet-700 hover:text-violet-800"
                }`}
              >
                <BookOpen className="w-3.5 h-3.5" />
                Guide Book
              </button>
            )}
            {onOpenScientificValidation && !touch && (
              <button
                type="button"
                onClick={() => {
                  onClose(true);
                  onOpenScientificValidation();
                }}
                className={`text-xs font-medium inline-flex items-center gap-1 cursor-pointer ${
                  isDark
                    ? "text-emerald-300 hover:text-emerald-200"
                    : "text-emerald-700 hover:text-emerald-800"
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                Scientific Validation
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {step > 0 && (
              <button
                type="button"
                onClick={() => setStep((s) => Math.max(0, s - 1))}
                className={`h-8 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1 cursor-pointer ${
                  isDark
                    ? "border-white/15 bg-white/[0.05] text-slate-200 hover:bg-white/10"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                }`}
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                Back
              </button>
            )}
            {step < steps.length - 1 ? (
              <button
                type="button"
                onClick={() => setStep((s) => Math.min(steps.length - 1, s + 1))}
                className="h-8 px-3.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                Next
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onClose(true)}
                className="h-8 px-4 rounded-lg bg-emerald-700 hover:bg-emerald-600 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                Start Cloning
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
