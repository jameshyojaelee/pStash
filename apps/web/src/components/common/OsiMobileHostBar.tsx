import React, { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ChevronDown,
  FolderOpen,
  Send,
  Share2,
} from "lucide-react";
import {
  type Construct,
  exportCircularMapSvg,
  exportLinearMapSvg,
  serializeConstruct,
} from "@pstash/bio-core";
import { bytesToBase64, saveExportFile } from "../../lib/file-export";
import { useWorkbenchStore } from "../../store/workbench-store";
import { getOsiHost, osiPlatform } from "./platform";

export interface OsiMobileHostBarProps {
  activeConstruct: Construct | null;
  theme: "dark" | "light";
  onPickMobileFiles: () => Promise<void> | void;
}

function sanitizeFileSlug(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "construct";
}

function escapeCsvCell(value: string | number | undefined | null): string {
  const s = value === undefined || value === null ? "" : String(value);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function computeGcPercent(seq: string): number {
  if (!seq.length) return 0;
  let gc = 0;
  for (let i = 0; i < seq.length; i++) {
    const ch = seq.charCodeAt(i);
    if (ch === 71 || ch === 103 || ch === 67 || ch === 99) gc++;
  }
  return Number(((gc / seq.length) * 100).toFixed(2));
}

function buildConstructFeaturesCsv(construct: Construct): string {
  const lines: string[] = [
    "kind,name,type,start_bp,end_bp,length_bp,strand,gc_pct,tm_c",
  ];
  const seq = construct.sequence || "";

  lines.push(
    [
      "construct",
      construct.name,
      construct.topology,
      1,
      seq.length,
      seq.length,
      1,
      computeGcPercent(seq),
      "",
    ]
      .map(escapeCsvCell)
      .join(","),
  );

  for (const feat of construct.features ?? []) {
    const segs = feat.segments ?? [];
    const firstStart = segs[0]?.start ?? 0;
    const lastEnd = segs[segs.length - 1]?.end ?? firstStart;
    let subseq = "";
    for (const seg of segs) {
      const s0 = Math.max(0, Math.min(seq.length, seg.start));
      const e0 = Math.max(0, Math.min(seq.length, seg.end));
      subseq += e0 >= s0 ? seq.slice(s0, e0) : seq.slice(s0) + seq.slice(0, e0);
    }
    const lengthBp = subseq.length;
    lines.push(
      [
        "feature",
        feat.name,
        feat.type,
        firstStart + 1,
        lastEnd,
        lengthBp,
        feat.strand ?? 1,
        computeGcPercent(subseq),
        "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }

  for (const primer of construct.primers ?? []) {
    const pSeq = primer.sequence || "";
    lines.push(
      [
        "primer",
        primer.name,
        "primer",
        (primer.start ?? 0) + 1,
        primer.end ?? pSeq.length,
        pSeq.length,
        primer.strand ?? 1,
        computeGcPercent(pSeq),
        primer.tm !== undefined ? Number(primer.tm.toFixed(1)) : "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }

  return lines.join("\n") + "\n";
}

/**
 * Compact, safe-area-aware top bar rendered ONLY when pStash runs inside the
 * unified OpenScienceInfra-iOS host (`window.__OSI_HOST__`).
 */
export const OsiMobileHostBar: React.FC<OsiMobileHostBarProps> = ({
  activeConstruct,
  theme,
  onPickMobileFiles,
}) => {
  const host = getOsiHost();
  const [sendMenuOpen, setSendMenuOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const sendMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!sendMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (sendMenuRef.current && !sendMenuRef.current.contains(e.target as Node)) {
        setSendMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSendMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [sendMenuOpen]);

  if (!host) return null;

  const isDark = theme === "dark";
  const addToast = useWorkbenchStore.getState().addToast;

  const handleReturnToHub = () => {
    void osiPlatform.triggerHaptic("light");
    try {
      host.returnToHub();
    } catch (err) {
      addToast({
        kind: "error",
        title: "Could not return to OSI Hub",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleOpen = async () => {
    if (busyAction) return;
    void osiPlatform.triggerHaptic("light");
    setBusyAction("open");
    try {
      await onPickMobileFiles();
    } catch (err) {
      addToast({
        kind: "error",
        title: "Failed to open file(s)",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleShareGenBank = async () => {
    if (!activeConstruct || busyAction) return;
    void osiPlatform.triggerHaptic("light");
    setBusyAction("share");
    try {
      const payload = serializeConstruct(activeConstruct, "genbank");
      const filename = `${sanitizeFileSlug(activeConstruct.name)}.gb`;
      const res = await saveExportFile({
        filename,
        content: payload,
        mimeType: "text/plain;charset=utf-8",
      });
      if (res.status === "saved") {
        void osiPlatform.triggerHaptic("success");
        addToast({
          kind: "success",
          title: `Shared ${filename}`,
          ...(res.path ? { description: res.path } : {}),
        });
      } else if (res.status === "error") {
        addToast({
          kind: "error",
          title: "Share failed",
          description: res.error,
        });
      }
    } catch (err) {
      addToast({
        kind: "error",
        title: "Could not share GenBank file",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendToFigSmith = async () => {
    if (!activeConstruct || busyAction) return;
    setSendMenuOpen(false);
    void osiPlatform.triggerHaptic("medium");
    setBusyAction("figsmith");
    try {
      const state = useWorkbenchStore.getState();
      const svg =
        activeConstruct.topology === "circular" && state.mapMode === "circular"
          ? exportCircularMapSvg(activeConstruct, {
              theme: "light",
              enzymes: state.activeEnzymes,
              maxEnzymes: 12,
              showScaleBar: true,
            })
          : exportLinearMapSvg(activeConstruct, {
              theme: "light",
              enzymes: state.activeEnzymes,
              maxEnzymes: 12,
              showScaleBar: true,
            });
      const bytesBase64 = bytesToBase64(new TextEncoder().encode(svg));
      const filename = `${sanitizeFileSlug(activeConstruct.name)}.svg`;
      const handoff = await osiPlatform.createHandoff({
        fromStudio: "pstash",
        toStudio: "figsmith",
        mimeType: "image/svg+xml",
        filename,
        bytesBase64,
        label: `${activeConstruct.name} Plasmid Map`,
      });
      await host.openStudio("figsmith", { handoffId: handoff.handoffId });
      void osiPlatform.triggerHaptic("success");
      addToast({
        kind: "success",
        title: "Sent plasmid map to FigSmith",
        description: filename,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Handoff to FigSmith failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleSendToSigCurve = async () => {
    if (!activeConstruct || busyAction) return;
    setSendMenuOpen(false);
    void osiPlatform.triggerHaptic("medium");
    setBusyAction("sigcurve");
    try {
      const csv = buildConstructFeaturesCsv(activeConstruct);
      const bytesBase64 = bytesToBase64(new TextEncoder().encode(csv));
      const filename = `${sanitizeFileSlug(activeConstruct.name)}_features.csv`;
      const handoff = await osiPlatform.createHandoff({
        fromStudio: "pstash",
        toStudio: "sigcurve",
        mimeType: "text/csv",
        filename,
        bytesBase64,
        label: `${activeConstruct.name} Features & Primers`,
      });
      await host.openStudio("sigcurve", { handoffId: handoff.handoffId });
      void osiPlatform.triggerHaptic("success");
      addToast({
        kind: "success",
        title: "Sent construct table to SigCurve",
        description: filename,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Handoff to SigCurve failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div
      role="banner"
      aria-label="pStash iOS host bar"
      style={{
        paddingTop: "max(var(--osi-safe-top, env(safe-area-inset-top, 0px)), 4px)",
        paddingLeft: "max(var(--osi-safe-left, env(safe-area-inset-left, 0px)), 10px)",
        paddingRight: "max(var(--osi-safe-right, env(safe-area-inset-right, 0px)), 10px)",
      }}
      className={`shrink-0 min-h-[44px] pb-1.5 flex items-center justify-between gap-2 border-b select-none z-40 ${
        isDark
          ? "bg-[#0B0D12]/95 border-white/[0.09] text-slate-100"
          : "bg-[#F8FAFC]/95 border-slate-200 text-slate-900"
      }`}
    >
      {/* Left: Return to Hub + Studio Badge */}
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={handleReturnToHub}
          aria-label="Return to Open Science Infra Hub"
          className={`osi-touch-target inline-flex items-center gap-1 px-2.5 h-9 rounded-full border text-xs font-semibold shrink-0 cursor-pointer transition-colors ${
            isDark
              ? "bg-white/[0.06] border-white/[0.14] text-slate-100 active:bg-white/[0.14]"
              : "bg-white border-slate-300 text-slate-800 active:bg-slate-100"
          }`}
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Hub</span>
        </button>

        <div className="flex items-center gap-1.5 min-w-0">
          <span
            aria-hidden="true"
            className="w-2.5 h-2.5 rounded-full shrink-0"
            style={{ backgroundColor: "#a78bfa" }}
          />
          <span className="text-xs font-bold tracking-tight shrink-0">
            pStash
          </span>
          {/* Phones have no room for the name here; the construct strip below shows it */}
          {activeConstruct && (
            <>
              <span
                aria-hidden="true"
                className={`max-sm:hidden ${isDark ? "text-slate-600" : "text-slate-400"}`}
              >
                /
              </span>
              <span
                className={`max-sm:hidden text-xs font-medium truncate max-w-[240px] ${
                  isDark ? "text-slate-300" : "text-slate-600"
                }`}
                title={activeConstruct.name}
              >
                {activeConstruct.name}
              </span>
            </>
          )}
        </div>
      </div>

      {/* Right: Open, Send To, Share */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          disabled={busyAction !== null}
          onClick={() => void handleOpen()}
          aria-label="Open sequence file from Files"
          className={`osi-touch-target inline-flex items-center gap-1 px-2.5 h-9 rounded-full border text-xs font-medium cursor-pointer transition-colors disabled:opacity-50 ${
            isDark
              ? "bg-white/[0.06] border-white/[0.14] text-slate-100 active:bg-white/[0.14]"
              : "bg-white border-slate-300 text-slate-800 active:bg-slate-100"
          }`}
        >
          <FolderOpen className="w-3.5 h-3.5" />
          <span className="hidden xs:inline sm:inline">Open</span>
        </button>

        <div ref={sendMenuRef} className="relative">
          <button
            type="button"
            disabled={!activeConstruct || busyAction !== null}
            aria-haspopup="menu"
            aria-expanded={sendMenuOpen}
            aria-label="Send construct to another OSI studio"
            onClick={() => {
              void osiPlatform.triggerHaptic("selection");
              setSendMenuOpen((v) => !v);
            }}
            className={`osi-touch-target inline-flex items-center gap-1 px-2.5 h-9 rounded-full border text-xs font-medium cursor-pointer transition-colors disabled:opacity-40 ${
              sendMenuOpen
                ? "bg-violet-600 border-violet-400 text-white"
                : isDark
                  ? "bg-white/[0.06] border-white/[0.14] text-slate-100 active:bg-white/[0.14]"
                  : "bg-white border-slate-300 text-slate-800 active:bg-slate-100"
            }`}
          >
            <Send className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Send To</span>
            <ChevronDown className="w-3 h-3 opacity-75" />
          </button>

          {sendMenuOpen && (
            <div
              role="menu"
              aria-label="Cross-studio handoff targets"
              className={`absolute right-0 top-full mt-1.5 z-50 w-56 rounded-xl border p-1.5 shadow-2xl backdrop-blur-xl space-y-1 ${
                isDark
                  ? "bg-[#161A26]/98 border-white/15 text-slate-100"
                  : "bg-white border-slate-200 text-slate-900"
              }`}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleSendToFigSmith()}
                className={`osi-touch-target w-full px-3 py-2 rounded-lg text-left text-xs font-medium flex flex-col cursor-pointer ${
                  isDark
                    ? "hover:bg-violet-500/20 text-slate-100"
                    : "hover:bg-violet-50 text-slate-800"
                }`}
              >
                <span>Send to FigSmith</span>
                <span
                  className={`text-[10.5px] ${
                    isDark ? "text-slate-400" : "text-slate-500"
                  }`}
                >
                  Vector plasmid map (.svg)
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => void handleSendToSigCurve()}
                className={`osi-touch-target w-full px-3 py-2 rounded-lg text-left text-xs font-medium flex flex-col cursor-pointer ${
                  isDark
                    ? "hover:bg-violet-500/20 text-slate-100"
                    : "hover:bg-violet-50 text-slate-800"
                }`}
              >
                <span>Send to SigCurve</span>
                <span
                  className={`text-[10.5px] ${
                    isDark ? "text-slate-400" : "text-slate-500"
                  }`}
                >
                  Features &amp; primers table (.csv)
                </span>
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          disabled={!activeConstruct || busyAction !== null}
          onClick={() => void handleShareGenBank()}
          aria-label="Share active construct as GenBank"
          className="osi-touch-target inline-flex items-center gap-1 px-3 h-9 rounded-full text-xs font-semibold cursor-pointer transition-opacity disabled:opacity-40"
          style={{ backgroundColor: "#a78bfa", color: "#0b0d12" }}
        >
          <Share2 className="w-3.5 h-3.5" />
          <span>Share</span>
        </button>
      </div>
    </div>
  );
};
