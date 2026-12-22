import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  type Construct,
  type ExperimentConstructSpec,
  type ExperimentOrderSpec,
  type InventoryRecord,
  type PolymeraseId,
  type Primer,
  VendorOrderError,
  parseExperimentTable,
  parseInventorySnapshot,
} from "@pstash/bio-core";
import { ClipboardList, Copy, Download, FileSpreadsheet, Plus, Trash2, X } from "lucide-react";
import { useModalFocusTrap } from "../common";
import { getLimsPalette, type LimsPalette } from "../lims/limsTheme";
import { copyToClipboard } from "../panels/panelTheme";
import {
  PLANNER_EXPORT_FORMATS,
  PLANNER_STRATEGIES,
  type LimitVendor,
  type PlannerExportFormat,
  blankRow,
  buildExport,
  constructFromRecord,
  downloadBlob,
  downloadOrderBundleZip,
  oligoFromRecord,
  parseSequenceInput,
  previewSheet,
  runLimitCheck,
  runPlanner,
  sampleSpec,
} from "./orderPlannerLogic";

export interface OrderPlannerModalProps {
  isOpen: boolean;
  onClose: () => void;
  theme: "dark" | "light";
  constructs: Construct[];
  oligos: Primer[];
  defaultPolymerase?: PolymeraseId;
  onAddOligo: (oligo: Primer) => void;
  onAddConstructs: (constructs: Construct[]) => void;
  onSelectConstruct?: (constructId: string) => void;
  onNotify?: (toast: { kind: "info" | "success" | "warning" | "error"; title: string; description?: string }) => void;
}

type MainTab = "plan" | "import" | "export" | "limits";
export type ResultTab = "files" | "reused" | "pcr" | "cloning";
type VendorChoice = "auto" | "idt_oligos" | "idt_gblocks" | "idt_eblocks" | "idt_opools" | "twist_gene_fragments" | "twist_clonal_genes";

const VENDOR_CHOICES: ReadonlyArray<{ id: VendorChoice; label: string }> = [
  { id: "auto", label: "auto" },
  { id: "idt_oligos", label: "idt_oligos" },
  { id: "idt_gblocks", label: "idt_gblocks" },
  { id: "idt_eblocks", label: "idt_eblocks" },
  { id: "idt_opools", label: "idt_opools" },
  { id: "twist_gene_fragments", label: "twist_fragments" },
  { id: "twist_clonal_genes", label: "twist_clonal" },
];

const SHEET_ACCEPT = ".csv,.tsv,.txt,.fa,.fasta";

function CopyButton({
  text,
  p,
  label = "Copy",
  name,
  onNotify,
}: {
  text: string;
  p: LimsPalette;
  label?: string;
  name?: string;
  onNotify?: OrderPlannerModalProps["onNotify"];
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const scheduleReset = (ms: number) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setStatus("idle");
    }, ms);
  };

  return (
    <button
      type="button"
      onClick={() => {
        void copyToClipboard(text).then((ok) => {
          if (ok) {
            setStatus("copied");
            scheduleReset(1200);
          } else {
            setStatus("failed");
            scheduleReset(1800);
            onNotify?.({
              kind: "error",
              title: "Could not copy to clipboard",
              description: name ? `Use Download for ${name}` : "Clipboard access was denied.",
            });
          }
        });
      }}
      className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
    >
      <Copy className="h-3 w-3" />
      {status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : label}
    </button>
  );
}

function FileCard({ name, content, p, onNotify }: { name: string; content: string; p: LimsPalette; onNotify?: OrderPlannerModalProps["onNotify"] }) {
  const mime = name.endsWith(".svg") ? "image/svg+xml" : name.endsWith(".csv") ? "text/csv;charset=utf-8" : name.endsWith(".tsv") ? "text/tab-separated-values;charset=utf-8" : "text/plain;charset=utf-8";
  return (
    <div className={`rounded-lg border ${p.border} ${p.surface}`}>
      <div className={`flex items-center justify-between gap-2 border-b px-3 py-1.5 ${p.borderSubtle}`}>
        <span className={`font-mono text-xs font-semibold ${p.textPrimary}`}>{name}</span>
        <div className="flex items-center gap-1.5">
          <CopyButton text={content} p={p} name={name} onNotify={onNotify} />
          <button
            type="button"
            onClick={() => downloadBlob(name, content, mime)}
            aria-label={`Download ${name}`}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}
          >
            <Download className="h-3 w-3" />
            Download
          </button>
        </div>
      </div>
      <pre className={`max-h-40 overflow-auto whitespace-pre px-3 py-2 font-mono text-[11px] leading-snug ${p.textSecondary}`}>
        {content.length > 4000 ? `${content.slice(0, 4000)}\n… (${content.length.toLocaleString()} characters; download for the full file)` : content}
      </pre>
    </div>
  );
}

function Badge({ children, kind, p }: { children: React.ReactNode; kind: "ok" | "warn" | "bad" | "neutral"; p: LimsPalette }) {
  const cls = kind === "ok" ? p.badgeSuccess : kind === "warn" ? p.badgeWarning : kind === "bad" ? p.badgeDanger : p.badgeNeutral;
  return <span className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-semibold ${cls}`}>{children}</span>;
}

const statusKind = (s: string): "ok" | "warn" | "bad" | "neutral" => (s === "PASS" || s === "HAVE_IT" ? "ok" : s === "FLAG" || s === "WARN" || s === "REUSE_CANDIDATE" ? "warn" : s === "FAIL" ? "bad" : "neutral");

export interface PlanResultsViewProps {
  plan: ReturnType<typeof runPlanner>;
  resultTab: ResultTab;
  onResultTab: (t: ResultTab) => void;
  p: LimsPalette;
  constructs: Construct[];
  onAddConstructs: (constructs: Construct[]) => void;
  onSelectConstruct?: (constructId: string) => void;
  onNotify?: OrderPlannerModalProps["onNotify"];
}

/** Presentational view of a finished plan (exported so it can be rendered on its own). */
export const PlanResultsView: React.FC<PlanResultsViewProps> = ({ plan, resultTab, onResultTab, p, constructs, onAddConstructs, onSelectConstruct, onNotify }) => {
  const th = `px-2 py-1.5 text-left text-[11px] font-semibold ${p.tableHeader}`;
  const td = `px-2 py-1.5 align-top text-xs ${p.textSecondary}`;
  const notify = (kind: "info" | "success" | "warning" | "error", title: string, description?: string) => onNotify?.({ kind, title, description });
  const fileEntries = Object.entries(plan.files);
  const gelSvg = plan.files["expected_gel.svg"];
  const products = Object.values(plan.products);
  return (
        <div className="space-y-3" data-testid="plan-results">
          <div className="flex flex-wrap gap-2 text-xs">
            <Badge kind={plan.ok ? "ok" : "warn"} p={p}>{plan.ok ? "no problems" : `${plan.problems.length} problem(s)`}</Badge>
            <Badge kind="neutral" p={p}>{plan.constructs.length} construct(s)</Badge>
            <Badge kind="neutral" p={p}>{plan.pcrReactions.length} PCR reaction(s)</Badge>
            <Badge kind="ok" p={p}>{plan.reusedItems.filter((r) => r.status === "HAVE_IT").length} already in stock</Badge>
            <Badge kind="warn" p={p}>{plan.reusedItems.filter((r) => r.status === "REUSE_CANDIDATE").length} reuse candidate(s)</Badge>
            <Badge kind="neutral" p={p}>{plan.orderBlocks.reduce((n, b) => n + b.ordered, 0)} item(s) to order</Badge>
          </div>
          {plan.problems.length > 0 && (
            <ul className={`list-disc space-y-0.5 rounded-md px-5 py-2 text-xs ${p.badgeWarning}`}>
              {plan.problems.map((x) => <li key={x}>{x.replace(/\s+/g, " ").slice(0, 300)}</li>)}
            </ul>
          )}
          <div role="tablist" aria-label="Plan results" className="flex gap-1.5">
            {([["files", "Vendor Upload Sheets"], ["reused", "Reused Stock"], ["pcr", "PCR Reactions"], ["cloning", "Cloning & Gel"]] as Array<[ResultTab, string]>).map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={resultTab === id} onClick={() => onResultTab(id)} className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${resultTab === id ? p.pillActive : p.pillIdle}`}>{label}</button>
            ))}
          </div>

          {resultTab === "files" && (
            <div className="space-y-2">
              <button
                type="button"
                disabled={fileEntries.length === 0}
                onClick={() => {
                  void downloadOrderBundleZip(plan.files, "pstash_order_plan.zip").then((res) => {
                    if (res.status === "saved") {
                      notify(
                        "success",
                        "Downloaded pstash_order_plan.zip",
                        res.path ? `${res.path} · ${fileEntries.length} file(s) bundled` : `${fileEntries.length} file(s) bundled`,
                      );
                    } else if (res.status === "error") {
                      notify("error", "Could not save pstash_order_plan.zip", res.error);
                    }
                  });
                }}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer disabled:opacity-50 ${p.buttonSecondary}`}
              >
                <Download className="h-3.5 w-3.5" />
                Download All (.zip)
              </button>
              {fileEntries.filter(([n]) => n !== "expected_gel.svg").map(([n, c]) => <FileCard key={n} name={n} content={c} p={p} onNotify={onNotify} />)}
            </div>
          )}

          {resultTab === "reused" && (
            <table className="w-full border-collapse" aria-label="Reused stock">
              <thead><tr>{["Status", "Item", "Vendor bucket", "Matched", "Source / location", "Match", "Used in"].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
              <tbody className={`divide-y ${p.divider}`}>
                {plan.reusedItems.length === 0 && <tr><td colSpan={7} className={td}>Nothing in stock matched this plan.</td></tr>}
                {plan.reusedItems.map((r, i) => (
                  <tr key={i}>
                    <td className={td}><Badge kind={statusKind(r.status)} p={p}>{r.status}</Badge></td>
                    <td className={td}>{r.name}</td>
                    <td className={td}>{r.bucket}</td>
                    <td className={td}>{r.matchedName}</td>
                    <td className={td}>{[r.matchedSource, r.matchedLocation].filter(Boolean).join(" · ")}</td>
                    <td className={td}>{r.matchMode}</td>
                    <td className={td}>{r.usedIn.join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {resultTab === "pcr" && (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1000px] border-collapse" aria-label="PCR reactions">
                <thead><tr>{["Construct", "Template", "Fwd", "Rev", "Tm F/R °C", "Ta °C", "Amplicon bp", "Hairpin F/R ΔG", "Self-dimer F/R ΔG", "Hetero ΔG", "Warnings"].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
                <tbody className={`divide-y ${p.divider}`}>
                  {plan.pcrReactions.length === 0 && <tr><td colSpan={11} className={td}>No PCR reactions in this plan.</td></tr>}
                  {plan.pcrReactions.map((r, i) => (
                    <tr key={i}>
                      <td className={td}>{r.constructId}</td>
                      <td className={td}>{r.template}</td>
                      <td className={td}>{r.fwdName} <Badge kind={statusKind(r.fwdStatus === "ORDER" ? "FLAG" : r.fwdStatus)} p={p}>{r.fwdStatus}</Badge></td>
                      <td className={td}>{r.revName} <Badge kind={statusKind(r.revStatus === "ORDER" ? "FLAG" : r.revStatus)} p={p}>{r.revStatus}</Badge></td>
                      <td className={td}>{r.fwdTmC.toFixed(1)} / {r.revTmC.toFixed(1)}</td>
                      <td className={td}>{r.taC.toFixed(1)}</td>
                      <td className={td}>{r.ampliconBp}</td>
                      <td className={td}>{r.fwdHairpinDg.toFixed(2)} / {r.revHairpinDg.toFixed(2)}</td>
                      <td className={td}>{r.fwdSelfDimerDg.toFixed(2)} / {r.revSelfDimerDg.toFixed(2)}</td>
                      <td className={td}>{r.heteroDimerDg.toFixed(2)}</td>
                      <td className={td}>{r.warnings.join(" | ")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {resultTab === "cloning" && (
            <div className="space-y-3">
              <table className="w-full border-collapse" aria-label="Cloning summary">
                <thead><tr>{["Construct", "Strategy", "Product bp", "Expected digest bands (bp)", "QC"].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
                <tbody className={`divide-y ${p.divider}`}>
                  {plan.constructs.map((c) => {
                    const product = plan.products[c.constructId];
                    const target = product ? constructs.find((x) => x.id === product.id) : undefined;
                    return (
                      <tr key={c.constructId}>
                        <td className={td}>
                          {target && onSelectConstruct ? <button type="button" className="underline cursor-pointer" onClick={() => onSelectConstruct(target.id)}>{c.constructId}</button> : c.constructId}
                        </td>
                        <td className={td}>{c.strategy}</td>
                        <td className={td}>{c.productBp}</td>
                        <td className={td}>{c.digestBandsBp.join(", ")}</td>
                        <td className={td}><Badge kind={c.qcStatus === "OK" ? "ok" : c.qcStatus.startsWith("ERROR") || c.qcStatus.startsWith("BLOCKED") ? "bad" : "warn"} p={p}>{c.qcStatus}</Badge></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {gelSvg && (
                <div className={`rounded-lg border p-2 ${p.border} ${p.surface}`}>
                  <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(gelSvg)}`} alt="Expected diagnostic digest gel" className="mx-auto max-h-96 w-auto" />
                  <div className="mt-1 flex justify-end gap-1.5">
                    <button type="button" onClick={() => downloadBlob("expected_gel.svg", gelSvg, "image/svg+xml")} className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${p.buttonSecondary}`}><Download className="h-3 w-3" />Download SVG</button>
                  </div>
                </div>
              )}
              <button
                type="button"
                disabled={products.length === 0}
                onClick={() => {
                  onAddConstructs(products);
                  notify("success", `Added ${products.length} planned construct(s) to the workspace`);
                }}
                className={`inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-50 ${p.buttonPrimary}`}
              >
                Add Assembled Constructs to Workspace
              </button>
            </div>
          )}
        </div>
  );
};

export const OrderPlannerModal: React.FC<OrderPlannerModalProps> = ({
  isOpen,
  onClose,
  theme,
  constructs,
  oligos,
  defaultPolymerase = "q5",
  onAddOligo,
  onAddConstructs,
  onSelectConstruct,
  onNotify,
}) => {
  const p = getLimsPalette(theme);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap(isOpen, dialogRef, onClose);

  const [tab, setTab] = useState<MainTab>("plan");

  // ---- planner state
  const [mode, setMode] = useState<"table" | "paste">("table");
  const [rows, setRows] = useState<ExperimentConstructSpec[]>([blankRow(1)]);
  const [vendorChoice, setVendorChoice] = useState<Record<number, VendorChoice>>({});
  const [pasteText, setPasteText] = useState("");
  const [polymerase, setPolymerase] = useState<PolymeraseId>(defaultPolymerase);
  const [plateThreshold, setPlateThreshold] = useState(24);
  const [poolName, setPoolName] = useState("");
  const [sheets, setSheets] = useState<Array<{ name: string; records: InventoryRecord[] }>>([]);
  const [planError, setPlanError] = useState<string | null>(null);
  const [plan, setPlan] = useState<ReturnType<typeof runPlanner> | null>(null);
  const [resultTab, setResultTab] = useState<ResultTab>("files");

  // ---- import state
  const [importText, setImportText] = useState("");
  const [importLabel, setImportLabel] = useState("pasted-order-sheet");

  // ---- export state
  const [exportSource, setExportSource] = useState<"oligos" | "constructs">("oligos");
  const [exportPick, setExportPick] = useState<Set<string>>(new Set());
  const [exportFormat, setExportFormat] = useState<PlannerExportFormat>("idt_bulk_csv");
  const [exportScale, setExportScale] = useState<"" | "25nm" | "100nm" | "250nm" | "1um">("");
  const [exportPurification, setExportPurification] = useState<"" | "STD" | "PAGE" | "HPLC">("");
  const [exportVector, setExportVector] = useState("");
  const [exportPool, setExportPool] = useState("");

  // ---- limit state
  const [limitVendor, setLimitVendor] = useState<LimitVendor>("twist");
  const [limitKind, setLimitKind] = useState("gene_fragment");
  const [limitPaste, setLimitPaste] = useState("");
  const [limitPick, setLimitPick] = useState<Set<string>>(new Set());

  const importRows = useMemo(() => {
    if (!importText.trim()) return [];
    try {
      return previewSheet(importText, importLabel, constructs, oligos);
    } catch {
      return [];
    }
  }, [importText, importLabel, constructs, oligos]);

  const exportableList = useMemo(
    () =>
      exportSource === "oligos"
        ? oligos.map((o) => ({ id: o.id, name: o.name }))
        : constructs.filter((c) => c.moleculeType !== "protein").map((c) => ({ id: c.id, name: c.name })),
    [exportSource, oligos, constructs],
  );
  const exportItems = useMemo(() => {
    if (exportSource === "oligos") return oligos.filter((o) => exportPick.has(o.id)).map((o) => ({ name: o.name, sequence: o.sequence }));
    return constructs.filter((c) => exportPick.has(c.id) && c.moleculeType !== "protein").map((c) => ({ name: c.name, sequence: c.sequence }));
  }, [exportSource, exportPick, oligos, constructs]);
  const exportResult = useMemo(
    () =>
      buildExport(exportFormat, exportItems, {
        scale: exportScale || undefined,
        purification: exportPurification || undefined,
        vector: exportVector,
        poolName: exportPool,
      }),
    [exportFormat, exportItems, exportScale, exportPurification, exportVector, exportPool],
  );

  const limitItems = useMemo(() => {
    const picked = [
      ...oligos.filter((o) => limitPick.has(`o:${o.id}`)).map((o) => ({ name: o.name, sequence: o.sequence })),
      ...constructs.filter((c) => limitPick.has(`c:${c.id}`) && c.moleculeType !== "protein").map((c) => ({ name: c.name, sequence: c.sequence })),
    ];
    return [...picked, ...parseSequenceInput(limitPaste)];
  }, [oligos, constructs, limitPick, limitPaste]);
  const limitResult = useMemo(() => (limitItems.length ? runLimitCheck(limitVendor, limitKind, limitItems) : null), [limitItems, limitVendor, limitKind]);

  if (!isOpen) return null;

  const notify = (kind: "info" | "success" | "warning" | "error", title: string, description?: string) => onNotify?.({ kind, title, description });

  const updateRow = (i: number, patch: Partial<ExperimentConstructSpec>) => setRows((rs) => rs.map((r, k) => (k === i ? { ...r, ...patch } : r)));
  const listField = (v: string): string[] => v.split(/[,;+]/).map((x) => x.trim()).filter(Boolean);

  const handleSheetFiles = async (files: FileList | null) => {
    if (!files) return;
    for (const f of Array.from(files)) {
      try {
        const text = await f.text();
        const records = parseInventorySnapshot(text, f.name);
        if (records.length === 0) {
          notify("warning", `No sequences found in ${f.name}`);
          continue;
        }
        setSheets((s) => [...s.filter((x) => x.name !== f.name), { name: f.name, records }]);
      } catch (e) {
        notify("error", `Could not read ${f.name}`, e instanceof Error ? e.message : String(e));
      }
    }
  };

  const handlePlan = () => {
    setPlanError(null);
    try {
      let spec: ExperimentOrderSpec;
      if (mode === "paste") {
        spec = parseExperimentTable(pasteText);
      } else {
        const list = rows.map((r, i) => {
          const v = vendorChoice[i];
          return { ...r, ...(v && v !== "auto" ? { vendor: v } : {}) } as ExperimentConstructSpec;
        });
        const ids = list.map((r) => r.id.trim());
        if (ids.some((x) => !x)) throw new Error("Every row needs a construct ID");
        if (new Set(ids).size !== ids.length) throw new Error("Construct IDs must be unique");
        spec = { constructs: list };
      }
      const result = runPlanner({
        spec, constructs, oligos, sheets: sheets.flatMap((s) => s.records), plateThreshold, polymerase, poolName,
      });
      setPlan(result);
      setResultTab("files");
      notify(result.ok ? "success" : "warning", result.ok ? "Order plan ready" : "Order plan has problems", `${result.constructs.length} construct(s)`);
    } catch (e) {
      setPlan(null);
      setPlanError(e instanceof VendorOrderError ? `${e.message}\n- ${e.issues.join("\n- ")}` : e instanceof Error ? e.message : String(e));
    }
  };


  const tabs: Array<{ id: MainTab; label: string }> = [
    { id: "plan", label: "Experiment Planner" },
    { id: "import", label: "Import Past Orders" },
    { id: "export", label: "Export Vendor Sheet" },
    { id: "limits", label: "Limit Check (Twist & IDT)" },
  ];
  const input = `rounded-md px-2 py-1 text-xs ${p.input}`;

  const th = `px-2 py-1.5 text-left text-[11px] font-semibold ${p.tableHeader}`;
  const td = `px-2 py-1.5 align-top text-xs ${p.textSecondary}`;

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 ${p.modalBackdrop}`}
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
        className={`flex h-[90vh] w-full max-w-[1280px] flex-col overflow-hidden rounded-xl ${p.modalShell}`}
      >
        <div className={`flex items-center justify-between gap-3 border-b px-4 py-3 ${p.headerBg}`}>
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-cyan-600 text-white shadow-sm">
              <ClipboardList className="h-4 w-4" />
            </div>
            <h2 id={titleId} className={`text-sm font-bold tracking-tight ${p.textPrimary}`}>
              IDT &amp; Twist Order Planner
            </h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Close order planner" className={`rounded-md p-1.5 cursor-pointer ${p.buttonGhost}`}>
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className={`border-b px-4 py-1.5 text-[11px] ${p.borderSubtle} ${p.textMuted}`} data-testid="order-offline-banner">
          Offline deterministic planner · Checks open workspace ({constructs.length} constructs, {oligos.length} freezer oligos) · Published vendor guidelines only — no vendor API calls or orders placed.
        </div>

        <div role="tablist" aria-label="Order planner sections" className={`flex gap-1.5 border-b px-4 py-2 ${p.borderSubtle}`}>
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={`rounded-md px-3 py-1 text-xs font-medium cursor-pointer ${tab === t.id ? p.pillActive : p.pillIdle}`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
          {/* ------------------------------------------------------------ Planner */}
          {tab === "plan" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex gap-1.5" role="group" aria-label="Input mode">
                  <button type="button" onClick={() => setMode("table")} className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${mode === "table" ? p.pillActive : p.pillIdle}`}>
                    Interactive Table Builder
                  </button>
                  <button type="button" onClick={() => setMode("paste")} className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${mode === "paste" ? p.pillActive : p.pillIdle}`}>
                    Paste / Upload CSV/TSV
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    const s = sampleSpec(constructs);
                    setRows(s.constructs);
                    setVendorChoice({});
                    setMode("table");
                  }}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${p.buttonSecondary}`}
                >
                  Load Sample Plan
                </button>
              </div>

              {mode === "table" ? (
                <div className="overflow-x-auto">
                  <datalist id={`backbones-${titleId}`}>{constructs.map((c) => <option key={c.id} value={c.name} />)}</datalist>
                  <table className="w-full min-w-[980px] border-collapse text-xs" aria-label="Construct table">
                    <thead>
                      <tr>
                        {["Construct ID", "Strategy", "Backbone / template", "Insert / parts / range", "Mutation · CDS feature", "Enzymes", "Vendor", "Verify digest", ""].map((h) => (
                          <th key={h} className={th}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className={`divide-y ${p.divider}`}>
                      {rows.map((r, i) => {
                        const st = r.strategy;
                        const needsEnzymes = st === "restriction_swap" || st === "golden_gate";
                        return (
                          <tr key={i}>
                            <td className={td}><input aria-label={`Construct ID row ${i + 1}`} className={`${input} w-36`} value={r.id} onChange={(e) => updateRow(i, { id: e.target.value })} /></td>
                            <td className={td}>
                              <select aria-label={`Strategy row ${i + 1}`} className={input} value={st} onChange={(e) => updateRow(i, { strategy: e.target.value as ExperimentConstructSpec["strategy"] })}>
                                {PLANNER_STRATEGIES.map((s) => <option key={s} value={s}>{s}</option>)}
                              </select>
                            </td>
                            <td className={td}>
                              {st === "direct_fragment" || st === "clonal_gene" ? (
                                <span className={p.textMuted}>—</span>
                              ) : (
                                <>
                                  <input aria-label={`Backbone row ${i + 1}`} list={`backbones-${titleId}`} className={`${input} w-44`} placeholder="pUC19 or pUC19:400-2200:rc" value={r.backbone ?? ""} onChange={(e) => updateRow(i, { backbone: e.target.value })} />
                                </>
                              )}
                            </td>
                            <td className={td}>
                              {st === "sdm" ? (
                                <span className={p.textMuted}>—</span>
                              ) : (
                                <input
                                  aria-label={`Insert row ${i + 1}`}
                                  className={`${input} w-56`}
                                  placeholder={st === "pcr_amplicon" ? "start-end (0-indexed) or leave empty" : st === "gibson" || st === "golden_gate" ? "DNA or name; join parts with |" : "DNA sequence or construct name"}
                                  value={r.insert ?? ""}
                                  onChange={(e) => updateRow(i, { insert: e.target.value })}
                                />
                              )}
                            </td>
                            <td className={td}>
                              {st === "sdm" && <input aria-label={`Mutation row ${i + 1}`} className={`${input} w-16 mr-1`} placeholder="Y66H" value={r.mutation ?? ""} onChange={(e) => updateRow(i, { mutation: e.target.value })} />}
                              {(st === "sdm" || st === "pcr_amplicon") && <input aria-label={`CDS feature row ${i + 1}`} className={`${input} w-24`} placeholder="CDS feature" value={r.cdsFeature ?? ""} onChange={(e) => updateRow(i, { cdsFeature: e.target.value })} />}
                              {st !== "sdm" && st !== "pcr_amplicon" && <span className={p.textMuted}>—</span>}
                            </td>
                            <td className={td}>
                              {needsEnzymes ? <input aria-label={`Enzymes row ${i + 1}`} className={`${input} w-32`} placeholder="EcoRI, HindIII" value={(r.enzymes ?? []).join(", ")} onChange={(e) => updateRow(i, { enzymes: listField(e.target.value) })} /> : <span className={p.textMuted}>—</span>}
                            </td>
                            <td className={td}>
                              <select aria-label={`Vendor row ${i + 1}`} className={input} value={vendorChoice[i] ?? "auto"} onChange={(e) => setVendorChoice((v) => ({ ...v, [i]: e.target.value as VendorChoice }))}>
                                {VENDOR_CHOICES.map((v) => <option key={v.id} value={v.id}>{v.label}</option>)}
                              </select>
                            </td>
                            <td className={td}>
                              <input aria-label={`Verify enzymes row ${i + 1}`} className={`${input} w-28`} placeholder="EcoRI, BamHI" value={(r.verifyEnzymes ?? []).join(", ")} onChange={(e) => updateRow(i, { verifyEnzymes: listField(e.target.value) })} />
                            </td>
                            <td className={td}>
                              <button type="button" aria-label={`Remove row ${i + 1}`} onClick={() => {
                                if (rows.length <= 1) return;
                                setRows((rs) => rs.filter((_, k) => k !== i));
                                setVendorChoice((vc) => {
                                  const next: Record<number, VendorChoice> = {};
                                  for (const [k, v] of Object.entries(vc)) {
                                    const idx = Number(k);
                                    if (idx < i) next[idx] = v;
                                    else if (idx > i) next[idx - 1] = v;
                                  }
                                  return next;
                                });
                              }} className={`rounded p-1 cursor-pointer ${p.buttonGhost}`}>
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                  <button type="button" onClick={() => setRows((rs) => [...rs, blankRow(rs.length + 1)])} className={`mt-2 inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${p.buttonSecondary}`}>
                    <Plus className="h-3.5 w-3.5" />
                    Add row
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <textarea
                    aria-label="Construct table (CSV or TSV)"
                    value={pasteText}
                    onChange={(e) => setPasteText(e.target.value)}
                    rows={7}
                    placeholder={"construct_id\tstrategy\tbackbone\tinsert\tenzymes\tverify_enzymes\nC1\trestriction_swap\tpUC19\tGAATTC…AAGCTT\tEcoRI+HindIII\tEcoRI;HindIII"}
                    className={`w-full rounded-md px-2 py-1.5 font-mono text-xs ${p.input}`}
                  />
                  <label className={`inline-flex items-center gap-2 text-xs ${p.textMuted}`}>
                    Upload table
                    <input type="file" accept=".csv,.tsv,.txt" aria-label="Upload construct table" className={`text-[11px] file:mr-2 file:cursor-pointer file:rounded-md file:border-0 file:px-2 file:py-0.5 file:text-[11px] file:font-medium ${p.isDark ? "file:bg-[#1A1E2B] file:text-slate-200 hover:file:bg-[#23283A]" : "file:bg-slate-100 file:text-slate-700 hover:file:bg-slate-200"}`} onChange={async (e) => { const f = e.target.files?.[0]; if (f) setPasteText(await f.text()); e.target.value = ""; }} />
                  </label>
                </div>
              )}

              <div className={`flex flex-wrap items-end gap-3 rounded-lg border px-3 py-2 ${p.border} ${p.surface}`}>
                <label className={`text-[11px] ${p.textMuted}`}>
                  Polymerase
                  <select aria-label="Polymerase" className={`${input} ml-1`} value={polymerase} onChange={(e) => setPolymerase(e.target.value as PolymeraseId)}>
                    <option value="q5">Q5</option><option value="phusion">Phusion</option><option value="taq">Taq</option><option value="basic">Basic</option>
                  </select>
                </label>
                <label className={`text-[11px] ${p.textMuted}`}>
                  96-well plate threshold
                  <input aria-label="Plate threshold" type="number" min={1} max={96} className={`${input} ml-1 w-16`} value={plateThreshold} onChange={(e) => setPlateThreshold(Math.min(96, Math.max(1, Number.parseInt(e.target.value, 10) || 24)))} />
                </label>
                <label className={`text-[11px] ${p.textMuted}`}>
                  oPool name
                  <input aria-label="oPool name" className={`${input} ml-1 w-28`} value={poolName} onChange={(e) => setPoolName(e.target.value)} placeholder="pool1" />
                </label>
                <label className={`text-[11px] ${p.textMuted}`}>
                  Attach Past Order Sheets
                  <input aria-label="Attach past order sheets" type="file" multiple accept={SHEET_ACCEPT} className={`ml-1 text-[11px] file:mr-2 file:cursor-pointer file:rounded-md file:border-0 file:px-2 file:py-0.5 file:text-[11px] file:font-medium ${p.isDark ? "file:bg-[#1A1E2B] file:text-slate-200 hover:file:bg-[#23283A]" : "file:bg-slate-100 file:text-slate-700 hover:file:bg-slate-200"}`} onChange={(e) => { void handleSheetFiles(e.target.files); e.target.value = ""; }} />
                </label>
                {sheets.map((s) => (
                  <span key={s.name} className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ${p.chipInactive}`}>
                    {s.name} ({s.records.length})
                    <button type="button" aria-label={`Remove sheet ${s.name}`} onClick={() => setSheets((x) => x.filter((y) => y.name !== s.name))} className="cursor-pointer"><X className="h-3 w-3" /></button>
                  </span>
                ))}
                <button type="button" onClick={handlePlan} className={`ml-auto inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${p.buttonPrimary}`}>
                  <FileSpreadsheet className="h-3.5 w-3.5" />
                  Plan Orders
                </button>
              </div>

              {planError && <pre role="alert" className={`whitespace-pre-wrap rounded-md px-3 py-2 text-xs ${p.badgeDanger}`}>{planError}</pre>}

              {plan && (
                <PlanResultsView plan={plan} resultTab={resultTab} onResultTab={setResultTab} p={p} constructs={constructs} onAddConstructs={onAddConstructs} onSelectConstruct={onSelectConstruct} onNotify={onNotify} />
              )}
            </div>
          )}

          {/* ------------------------------------------------------------ Import */}
          {tab === "import" && (
            <div className="space-y-3">
              <p className={`text-xs ${p.textMuted}`}>Paste or upload a past IDT or Twist order sheet (CSV, TSV or FASTA). Items the workspace already holds are marked and never imported twice.</p>
              <div className="flex flex-wrap items-center gap-2">
                <input aria-label="Order sheet label" className={`${input} w-44`} value={importLabel} onChange={(e) => setImportLabel(e.target.value)} />
                <input type="file" aria-label="Upload order sheet" accept={SHEET_ACCEPT} onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setImportText(await f.text()); setImportLabel(f.name); } e.target.value = ""; }} className={`text-[11px] file:mr-2 file:cursor-pointer file:rounded-md file:border-0 file:px-2 file:py-0.5 file:text-[11px] file:font-medium ${p.isDark ? "file:bg-[#1A1E2B] file:text-slate-200 hover:file:bg-[#23283A]" : "file:bg-slate-100 file:text-slate-700 hover:file:bg-slate-200"}`} />
              </div>
              <textarea aria-label="Order sheet text" value={importText} onChange={(e) => setImportText(e.target.value)} rows={6} placeholder={"Name,Sequence\nmy_primer,ACGTACGTACGTACGTACGT"} className={`w-full rounded-md px-2 py-1.5 font-mono text-xs ${p.input}`} />
              {importRows.length > 0 && (
                <>
                  <table className="w-full border-collapse" aria-label="Import preview">
                    <thead><tr>{["Name", "Kind", "Length", "Sequence", "Workspace"].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
                    <tbody className={`divide-y ${p.divider}`}>
                      {importRows.map((r, i) => (
                        <tr key={i}>
                          <td className={td}>{r.name}</td>
                          <td className={td}>{r.kind}</td>
                          <td className={td}>{r.length}</td>
                          <td className={`${td} font-mono`}>{r.snippet}</td>
                          <td className={td}>{r.unsafeName ? <Badge kind="bad" p={p}>Name starts with a formula character: rename it in the sheet</Badge> : r.inWorkspace ? <Badge kind="ok" p={p}>Already in workspace{r.matchedName ? `: ${r.matchedName}` : ""}</Badge> : <Badge kind="neutral" p={p}>New</Badge>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const fresh = importRows.filter((r) => r.kind === "oligo" && !r.inWorkspace && !r.unsafeName);
                        fresh.forEach((r) => onAddOligo(oligoFromRecord(r.record)));
                        notify(fresh.length ? "success" : "info", fresh.length ? `Imported ${fresh.length} oligo(s)` : "No new oligos to import");
                      }}
                      className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${p.buttonPrimary}`}
                    >
                      Import New Oligos to Freezer
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const fresh = importRows.filter((r) => r.kind !== "oligo" && !r.inWorkspace && !r.unsafeName);
                        if (fresh.length) onAddConstructs(fresh.map((r) => constructFromRecord(r.record)));
                        notify(fresh.length ? "success" : "info", fresh.length ? `Imported ${fresh.length} fragment(s)` : "No new fragments to import");
                      }}
                      className={`rounded-md px-3 py-1.5 text-xs font-semibold cursor-pointer ${p.buttonPrimary}`}
                    >
                      Import New Fragments to Vault
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* ------------------------------------------------------------ Export */}
          {tab === "export" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <label className={p.textMuted}>
                  Source
                  <select aria-label="Export source" className={`${input} ml-1`} value={exportSource} onChange={(e) => { setExportSource(e.target.value as "oligos" | "constructs"); setExportPick(new Set()); }}>
                    <option value="oligos">Workspace Oligos</option>
                    <option value="constructs">Selected Constructs</option>
                  </select>
                </label>
                <label className={p.textMuted}>
                  Format
                  <select aria-label="Vendor format" className={`${input} ml-1`} value={exportFormat} onChange={(e) => setExportFormat(e.target.value as PlannerExportFormat)}>
                    {PLANNER_EXPORT_FORMATS.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
                  </select>
                </label>
                <label className={p.textMuted}>Scale
                  <select aria-label="Scale" className={`${input} ml-1`} value={exportScale} onChange={(e) => setExportScale(e.target.value as typeof exportScale)}>
                    <option value="">auto</option><option value="25nm">25 nmol</option><option value="100nm">100 nmol</option><option value="250nm">250 nmol</option><option value="1um">1 µmol</option>
                  </select>
                </label>
                <label className={p.textMuted}>Purification
                  <select aria-label="Purification" className={`${input} ml-1`} value={exportPurification} onChange={(e) => setExportPurification(e.target.value as typeof exportPurification)}>
                    <option value="">default</option><option value="STD">STD</option><option value="PAGE">PAGE</option><option value="HPLC">HPLC</option>
                  </select>
                </label>
                <label className={p.textMuted}>Vector<input aria-label="Vector" className={`${input} ml-1 w-24`} value={exportVector} onChange={(e) => setExportVector(e.target.value)} /></label>
                <label className={p.textMuted}>Pool name<input aria-label="Pool name" className={`${input} ml-1 w-24`} value={exportPool} onChange={(e) => setExportPool(e.target.value)} /></label>
              </div>
              <div className={`max-h-40 overflow-auto rounded-lg border p-2 ${p.border}`} role="group" aria-label="Items to export">
                {exportableList.map((it) => (
                  <label key={it.id} className={`flex items-center gap-2 py-0.5 text-xs ${p.textSecondary}`}>
                    <input type="checkbox" checked={exportPick.has(it.id)} onChange={(e) => setExportPick((s) => { const n = new Set(s); if (e.target.checked) n.add(it.id); else n.delete(it.id); return n; })} />
                    {it.name}
                  </label>
                ))}
                {exportableList.length === 0 && <span className={`text-xs ${p.textMuted}`}>Nothing open in the workspace.</span>}
              </div>
              {exportResult.error ? (
                <pre role="alert" className={`whitespace-pre-wrap rounded-md px-3 py-2 text-xs ${p.badgeDanger}`}>{exportResult.error}</pre>
              ) : (
                <div className="space-y-2">{exportResult.files.map((f) => <FileCard key={f.name} name={f.name} content={f.content} p={p} onNotify={onNotify} />)}</div>
              )}
            </div>
          )}

          {/* ------------------------------------------------------------ Limits */}
          {tab === "limits" && (
            <div className="space-y-3">
              <p className={`text-xs ${p.textMuted}`} data-testid="limits-note">
                Offline check against each vendor&apos;s published limits and guidelines. This is not the live IDT Complexity Score or Twist&apos;s own acceptance check: the vendor portal makes the final decision.
              </p>
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <div className="flex gap-1.5" role="group" aria-label="Vendor">
                  <button type="button" onClick={() => { setLimitVendor("twist"); setLimitKind("gene_fragment"); }} className={`rounded-md px-2.5 py-1 font-medium cursor-pointer ${limitVendor === "twist" ? p.pillActive : p.pillIdle}`}>Twist</button>
                  <button type="button" onClick={() => { setLimitVendor("idt"); setLimitKind("gblock"); }} className={`rounded-md px-2.5 py-1 font-medium cursor-pointer ${limitVendor === "idt" ? p.pillActive : p.pillIdle}`}>IDT</button>
                </div>
                <label className={p.textMuted}>Kind
                  <select aria-label="Limit kind" className={`${input} ml-1`} value={limitKind} onChange={(e) => setLimitKind(e.target.value)}>
                    {limitVendor === "twist"
                      ? [["gene_fragment", "fragment (300–5000 bp)"], ["clonal_gene", "clonal gene (300–7000 bp)"]].map(([v, l]) => <option key={v} value={v}>{l}</option>)
                      : ["gblock", "gblock_hifi", "eblock", "oligo", "opool"].map((v) => <option key={v} value={v}>{v}</option>)}
                  </select>
                </label>
              </div>
              <div className={`max-h-32 overflow-auto rounded-lg border p-2 ${p.border}`} role="group" aria-label="Workspace items to check">
                {[...constructs.filter((c) => c.moleculeType !== "protein").map((c) => ({ id: `c:${c.id}`, name: c.name })), ...oligos.map((o) => ({ id: `o:${o.id}`, name: `${o.name} (oligo)` }))].map((it) => (
                  <label key={it.id} className={`flex items-center gap-2 py-0.5 text-xs ${p.textSecondary}`}>
                    <input type="checkbox" checked={limitPick.has(it.id)} onChange={(e) => setLimitPick((s) => { const n = new Set(s); if (e.target.checked) n.add(it.id); else n.delete(it.id); return n; })} />
                    {it.name}
                  </label>
                ))}
              </div>
              <textarea aria-label="Sequences to check" value={limitPaste} onChange={(e) => setLimitPaste(e.target.value)} rows={4} placeholder={">name\nACGT…  (FASTA, CSV/TSV, or one raw sequence per line)"} className={`w-full rounded-md px-2 py-1.5 font-mono text-xs ${p.input}`} />
              {limitResult && (
                <>
                  <table className="w-full border-collapse" aria-label="Limit check results">
                    <thead><tr>{["Name", "Length", "GC %", "50-bp window GC", "Homopolymer", "Repeats", "Oligo class", "Result", "Note"].map((h) => <th key={h} className={th}>{h}</th>)}</tr></thead>
                    <tbody className={`divide-y ${p.divider}`}>
                      {limitResult.rows.map((r, idx) => (
                        <tr key={`${r.name}-${idx}`}>
                          <td className={td}>{r.name}</td><td className={td}>{r.length}</td><td className={td}>{r.gcPct.toFixed(1)}</td><td className={td}>{r.windowGc ?? ""}</td>
                          <td className={td}>{r.homopolymer}</td><td className={td}>{r.repeats}</td><td className={td}>{r.oligoClass}</td>
                          <td className={td}><Badge kind={statusKind(r.overall)} p={p}>{r.overall}</Badge></td><td className={td}>{r.note}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {limitResult.errors.map((e) => <p key={e} role="alert" className={`text-xs ${p.badgeDanger} rounded px-2 py-1`}>{e}</p>)}
                  <button type="button" onClick={() => downloadBlob(`${limitVendor}_limits_check.tsv`, limitResult.tsv, "text/tab-separated-values;charset=utf-8")} className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${p.buttonSecondary}`}>
                    <Download className="h-3.5 w-3.5" />
                    Download TSV report
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
