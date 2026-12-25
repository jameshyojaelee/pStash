import React, { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Copy, Loader2, Sparkles, X } from "lucide-react";
import { executeSelectionIntent, type SelectionIntentResult } from "@pstash/bio-core";
import { listenAiStream, runCopilotTurn, type AiStreamEvent } from "../../lib/ai-client";
import { useWorkbenchStore } from "../../store/workbench-store";

const QUICK_CHIPS = [
  "Domesticate BsaI",
  "Codon optimize for human",
  "Insert 6xHis-TEV tag",
  "Design PCR primers",
  "Design SpCas9 CRISPR guides",
  "Auto-annotate",
];

export const InlineAiBar: React.FC = () => {
  const isOpen = useWorkbenchStore((s) => s.inlineAiOpen);
  const setOpen = useWorkbenchStore((s) => s.setInlineAiOpen);
  const constructs = useWorkbenchStore((s) => s.constructs);
  const activeConstructId = useWorkbenchStore((s) => s.activeConstructId);
  const selection = useWorkbenchStore((s) => s.selection);
  const oligos = useWorkbenchStore((s) => s.oligos);
  const theme = useWorkbenchStore((s) => s.theme);
  const aiProviderConfig = useWorkbenchStore((s) => s.aiProviderConfig);
  const verificationReports = useWorkbenchStore((s) => s.verificationReports);

  const proposeBioEdit = useWorkbenchStore((s) => s.proposeBioEdit);
  const selectRange = useWorkbenchStore((s) => s.selectRange);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const appendAiChatMessage = useWorkbenchStore((s) => s.appendAiChatMessage);
  const setAiSidebarOpen = useWorkbenchStore((s) => s.setAiSidebarOpen);
  const addToast = useWorkbenchStore((s) => s.addToast);

  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [busyPhase, setBusyPhase] = useState("Thinking…");
  const [elapsedMs, setElapsedMs] = useState(0);
  const [result, setResult] = useState<SelectionIntentResult | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const activeReqIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void listenAiStream((ev: AiStreamEvent) => {
      if (disposed || !activeReqIdRef.current || ev.requestId !== activeReqIdRef.current) return;
      if (ev.kind === "status" && ev.phase) setBusyPhase(ev.phase);
      else if (ev.kind === "tool_start") {
        setBusyPhase(ev.tool ? `Running ${ev.tool}…` : (ev.phase ?? "Running tool…"));
      } else if (ev.kind === "delta") {
        setBusyPhase("Responding…");
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [isOpen]);

  useEffect(() => {
    if (!busy) {
      setElapsedMs(0);
      return;
    }
    const started = performance.now();
    setElapsedMs(0);
    const id = window.setInterval(() => {
      setElapsedMs(Math.max(0, performance.now() - started));
    }, 100);
    return () => window.clearInterval(id);
  }, [busy]);

  const activeConstruct = useMemo(
    () => constructs.find((c) => c.id === activeConstructId) ?? null,
    [constructs, activeConstructId],
  );

  useEffect(() => {
    if (isOpen) {
      setResult(null);
      setTimeout(() => inputRef.current?.focus(), 20);
    }
  }, [isOpen]);

  if (!isOpen || !activeConstruct) return null;

  const isDark = theme === "dark";
  const selectionLabel = selection
    ? `bp ${selection.start + 1}–${selection.end} (${Math.max(0, selection.end - selection.start)} bp)`
    : `Whole construct (${activeConstruct.sequence.length.toLocaleString()} bp)`;

  const handleSubmit = async (rawPrompt?: string) => {
    const q = (rawPrompt ?? prompt).trim();
    if (!q || busy) return;
    const requestId = `ps-inline-${Date.now().toString(36)}`;
    activeReqIdRef.current = requestId;
    setPrompt(q);
    setBusyPhase("Thinking…");
    setBusy(true);
    setResult(null);
    try {
      const det = executeSelectionIntent(q, activeConstruct, selection, oligos);
      if (det.kind === "proposal" && det.proposal) {
        proposeBioEdit(det.proposal, true);
        setOpen(false);
        return;
      }
      if (det.kind === "analysis") {
        setResult(det);
        if (det.focusRange) {
          selectRange(det.focusRange.start, det.focusRange.end, false, true);
        }
        return;
      }
      // If a BYOK/Ollama provider is configured, route open-ended prompt to Copilot Sidebar
      if (aiProviderConfig.mode !== "local_deterministic") {
        appendAiChatMessage({
          id: `msg-u-${Date.now()}`,
          role: "user",
          content: q,
          timestamp: new Date().toISOString(),
        });
        const turn = await runCopilotTurn({
          prompt: q,
          config: aiProviderConfig,
          activeConstruct,
          vaultConstructs: constructs,
          selection,
          oligos,
          verificationReport: verificationReports[activeConstruct.id] ?? null,
          requestId,
        });
        appendAiChatMessage({
          id: `msg-a-${Date.now()}`,
          role: "assistant",
          content: turn.content,
          timestamp: new Date().toISOString(),
          providerLabel: turn.providerLabel,
          proposalId: turn.proposal?.id,
          focusRange: turn.focusRange,
          badges: turn.badges,
        });
        if (turn.proposal) proposeBioEdit(turn.proposal, true);
        setOpen(false);
        setAiSidebarOpen(true);
        return;
      }
      setResult(det);
    } catch (err) {
      addToast({
        kind: "error",
        title: "Inline Bio-AI request failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      activeReqIdRef.current = null;
      setBusy(false);
    }
  };

  return (
    <div className="fixed top-16 left-1/2 -translate-x-1/2 z-40 w-[min(640px,92vw)]">
      <div
        className={`rounded-xl border shadow-2xl overflow-hidden backdrop-blur-md ${
          isDark
            ? "bg-[#111622]/95 border-indigo-500/40 text-slate-100"
            : "bg-white/95 border-indigo-300 text-slate-900"
        }`}
      >
        <div
          className={`px-3 py-1.5 border-b flex items-center justify-between text-[11px] ${
            isDark
              ? "border-slate-800 bg-indigo-950/30 text-indigo-200"
              : "border-slate-200 bg-indigo-50/70 text-indigo-800"
          }`}
        >
          <div className="flex items-center gap-1.5 font-medium truncate">
            <Sparkles className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
            <span>Inline Bio-AI</span>
            <span className="opacity-60">·</span>
            <span className="truncate font-mono">
              {activeConstruct.name} · {selectionLabel}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="p-0.5 rounded hover:bg-black/15 cursor-pointer"
            aria-label="Close Inline AI"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSubmit();
          }}
          className="p-2.5 flex items-center gap-2"
        >
          <input
            ref={inputRef}
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setOpen(false);
            }}
            placeholder='Edit or analyze selection (e.g. "Mutate Y66H", "Domesticate BsaI", "Insert 6xHis-TEV")…'
            className={`flex-1 h-8 px-2.5 rounded-md text-xs outline-none border ${
              isDark
                ? "bg-[#0B0E14] border-slate-700 text-slate-100 placeholder:text-slate-500 focus:border-indigo-500"
                : "bg-slate-50 border-slate-300 text-slate-900 placeholder:text-slate-400 focus:border-indigo-500"
            }`}
          />
          <button
            type="submit"
            disabled={busy || !prompt.trim()}
            className="h-8 px-3 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
          >
            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowRight className="w-3.5 h-3.5" />}
            Run
          </button>
        </form>

        <div className="px-2.5 pb-2.5 flex flex-wrap gap-1">
          {QUICK_CHIPS.map((chip) => (
            <button
              key={chip}
              type="button"
              onClick={() => void handleSubmit(chip)}
              className={`px-2 py-0.5 rounded-full text-[11px] border transition-colors cursor-pointer ${
                isDark
                  ? "border-slate-700/80 bg-slate-800/60 hover:bg-indigo-500/20 hover:border-indigo-500/40 text-slate-300"
                  : "border-slate-200 bg-slate-50 hover:bg-indigo-50 hover:border-indigo-300 text-slate-700"
              }`}
            >
              {chip}
            </button>
          ))}
        </div>

        {busy && (
          <div
            role="status"
            aria-live="polite"
            className={`mx-2.5 mb-2.5 px-2.5 py-1.5 rounded-md border flex items-center gap-2 text-[11px] ${
              isDark
                ? "border-indigo-500/40 bg-indigo-500/10 text-indigo-100"
                : "border-indigo-300 bg-indigo-50 text-indigo-900"
            }`}
          >
            <span className="inline-flex items-center gap-1 shrink-0" aria-hidden="true">
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-bounce [animation-delay:0ms]" />
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-bounce [animation-delay:150ms]" />
              <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-bounce [animation-delay:300ms]" />
            </span>
            <span className="flex-1 truncate">{busyPhase}</span>
            <span className="font-mono text-[10.5px] opacity-75 shrink-0">
              {(elapsedMs / 1000).toFixed(1)}s
            </span>
          </div>
        )}

        {result && (
          <div
            className={`px-3 py-2.5 border-t text-xs space-y-2 ${
              isDark ? "border-slate-800 bg-[#0B0E14]" : "border-slate-200 bg-slate-50"
            }`}
          >
            <div className="font-semibold">{result.title}</div>
            <p className={isDark ? "text-slate-300" : "text-slate-700"}>{result.summary}</p>
            {result.primers && result.primers.length > 0 && (
              <div className="space-y-1">
                {result.primers.map((p) => (
                  <div
                    key={p.name}
                    className={`flex items-center justify-between gap-2 px-2 py-1 rounded font-mono text-[11px] border ${
                      isDark ? "border-slate-800 bg-slate-900" : "border-slate-200 bg-white"
                    }`}
                  >
                    <span className="font-sans font-medium">{p.name}</span>
                    <span className="truncate opacity-80">{p.sequence}</span>
                    <button
                      type="button"
                      onClick={() => void copyToClipboard(p.sequence, p.name)}
                      className="p-1 rounded hover:bg-slate-500/20 cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            {result.guides && result.guides.length > 0 && (
              <div className="space-y-1">
                {result.guides.slice(0, 4).map((g) => (
                  <div
                    key={`${g.position}-${g.spacer}`}
                    className={`flex items-center justify-between gap-2 px-2 py-1 rounded font-mono text-[11px] border ${
                      isDark ? "border-slate-800 bg-slate-900" : "border-slate-200 bg-white"
                    }`}
                  >
                    <span>
                      {g.spacer} <strong className="text-indigo-400">{g.pam}</strong>
                    </span>
                    <span className="opacity-70">
                      bp {g.position + 1} · RS2 {g.score.toFixed(1)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
