import React, { useEffect, useId, useRef, useState } from "react";
import type { Construct } from "@pstash/bio-core";
import {
  BookOpen,
  Database,
  Download,
  Grid3X3,
  Layers,
  RotateCcw,
  Upload,
  X,
} from "lucide-react";
import {
  LimsDatabase,
  createDefaultLimsDatabase,
} from "@pstash/lims-core";
import { ConfirmModal, useModalFocusTrap } from "../common";
import {
  downloadTextFile,
  getLimsPalette,
  type LimsThemeMode,
  type LimsWorkspaceTab,
} from "./limsTheme";
import { RegistryTab } from "./RegistryTab";
import { InventoryGridTab } from "./InventoryGridTab";
import { StructuredElnTab } from "./StructuredElnTab";
import { SchemaBuilderTab } from "./SchemaBuilderTab";
import { prepareSnapshotImport } from "./snapshotImport";

export const LIMS_STORAGE_KEY = "pstash.lims.v1";
export const LIMS_UPDATED_EVENT = "pstash:lims-updated";

export interface LimsWorkspaceModalProps {
  isOpen: boolean;
  onClose: () => void;
  theme: LimsThemeMode;
  constructs?: Construct[];
  activeConstruct?: Construct | null;
  initialTab?: LimsWorkspaceTab;
  initialEntityId?: string | null;
  onSelectConstruct?: (constructId: string) => void;
  onNotify?: (toast: {
    kind: "info" | "success" | "warning" | "error";
    title: string;
    description?: string;
  }) => void;
}

export function loadOrCreateLimsDb(constructs: Construct[] = []): LimsDatabase {
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(LIMS_STORAGE_KEY);
      if (raw) {
        return LimsDatabase.fromJSON(raw);
      }
    } catch {
      // Fall back to default seeded database if stored JSON is invalid
    }
    const seeded = createDefaultLimsDatabase(constructs);
    try {
      window.localStorage.setItem(LIMS_STORAGE_KEY, seeded.toJSON());
    } catch {
      // Ignore storage write errors (e.g., quota or restricted storage)
    }
    return seeded;
  }
  return createDefaultLimsDatabase(constructs);
}

export const LimsWorkspaceModal: React.FC<LimsWorkspaceModalProps> = ({
  isOpen,
  onClose,
  theme,
  constructs = [],
  activeConstruct,
  initialTab = "registry",
  initialEntityId = null,
  onSelectConstruct,
  onNotify,
}) => {
  const p = getLimsPalette(theme);
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const importRequest = useRef(0);

  const [db, setDb] = useState<LimsDatabase>(() => loadOrCreateLimsDb(constructs));
  const [revision, setRevision] = useState(0);
  const [activeTab, setActiveTab] = useState<LimsWorkspaceTab>(initialTab);
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [selectedBoxId, setSelectedBoxId] = useState<string | null>(null);
  const [pendingImport, setPendingImport] = useState<{
    filename: string;
    snapshot: ReturnType<typeof prepareSnapshotImport>;
    saveFailed?: boolean;
  } | null>(null);
  const [importCount, setImportCount] = useState(0);

  useModalFocusTrap(isOpen, dialogRef, onClose, {
    paused: Boolean(pendingImport),
  });

  useEffect(() => {
    if (isOpen) {
      const latestDb = loadOrCreateLimsDb(constructs);
      setDb(latestDb);
      if (initialEntityId) {
        const matched =
          latestDb.getEntity(initialEntityId) ??
          latestDb
            .listEntities()
            .find(
              (e) =>
                e.registryId.toLowerCase() === initialEntityId.toLowerCase(),
            );
        setActiveTab("registry");
        setSelectedEntityId(matched?.id ?? initialEntityId);
      } else {
        setActiveTab(initialTab);
      }
    } else {
      setPendingImport(null);
    }
  }, [isOpen, initialTab, initialEntityId, constructs]);

  const persistDb = (targetDb: LimsDatabase = db) => {
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(LIMS_STORAGE_KEY, targetDb.toJSON());
        window.dispatchEvent(new Event(LIMS_UPDATED_EVENT));
      } catch {
        // Ignore storage quota errors gracefully
      }
    }
    setRevision((r) => r + 1);
  };

  if (!isOpen) return null;

  const entities = db.listEntities();
  const entityCount = entities.filter((e) => e.status !== "archived").length;
  const containerCount = db.listContainers().length;
  const lowStockCount = db.getLowStockAlerts().length;
  const elnCount = db.listElnEntries().length;
  const schemaCount = db.listSchemas().length;

  const downloadSnapshot = () =>
    downloadTextFile(
      `pstash-lims-${new Date().toISOString().slice(0, 10)}.lims.json`,
      db.toJSON(),
      "application/json"
    );

  const handleImportSnapshot = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    input.value = "";
    const request = ++importRequest.current;
    const isCurrent = () => request === importRequest.current && input === fileInputRef.current;
    try {
      const text = await file.text();
      if (!isCurrent()) return;
      setPendingImport({ filename: file.name, snapshot: prepareSnapshotImport(text) });
    } catch (err) {
      if (!isCurrent()) return;
      onNotify?.({
        kind: "error",
        title: "Invalid LIMS snapshot file",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const confirmImport = () => {
    if (!pendingImport) return;
    const { snapshot } = pendingImport;
    // A replacement must be durable before we discard the active workspace.
    try {
      window.localStorage.setItem(LIMS_STORAGE_KEY, snapshot.serialized);
    } catch {
      setPendingImport({ ...pendingImport, saveFailed: true });
      return;
    }
    setDb(snapshot.database);
    setSelectedEntityId(null);
    setSelectedBoxId(null);
    setImportCount((n) => n + 1);
    setRevision((r) => r + 1);
    setPendingImport(null);
    window.dispatchEvent(new Event(LIMS_UPDATED_EVENT));
    onNotify?.({
      kind: "success",
      title: "Imported LIMS snapshot",
      description: `${snapshot.entities} entities loaded`,
    });
  };

  const handleResetDemo = () => {
    const fresh = createDefaultLimsDatabase(constructs);
    setDb(fresh);
    persistDb(fresh);
    setSelectedEntityId(null);
    setSelectedBoxId(null);
    onNotify?.({
      kind: "info",
      title: "LIMS workspace reset to default seed",
    });
  };

  const tabs: Array<{
    id: LimsWorkspaceTab;
    label: string;
    badge?: string | number;
    alert?: boolean;
    Icon: React.FC<{ className?: string }>;
  }> = [
    { id: "registry", label: "Bio-Registry", badge: entityCount, Icon: Database },
    {
      id: "inventory",
      label: "Freezer & Plates",
      badge: lowStockCount > 0 ? `${containerCount} (${lowStockCount} low)` : containerCount,
      alert: lowStockCount > 0,
      Icon: Grid3X3,
    },
    { id: "eln", label: "Structured ELN", badge: elnCount, Icon: BookOpen },
    { id: "schemas", label: "Schema Builder", badge: schemaCount, Icon: Layers },
  ];

  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 ${p.modalBackdrop}`}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Only the topmost dialog should trap Tab and Escape. */}
      <div
        ref={pendingImport ? null : dialogRef}
        inert={!!pendingImport}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-lims-rev={revision}
        className={`flex h-[90vh] w-full max-w-[1380px] flex-col overflow-hidden rounded-xl ${p.modalShell}`}
      >
        {/* Header Bar */}
        <div className={`flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3 ${p.headerBg}`}>
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600 text-white shadow-sm">
              <Database className="h-4 w-4" />
            </div>
            <div>
              <h2 id={titleId} className={`text-sm font-bold tracking-tight ${p.textPrimary}`}>
                pStash LIMS — Bio-Registry, Spatial Inventory & Structured ELN
              </h2>
              <p className={`text-[11px] ${p.textMuted}`}>
                Local-first relational store • Booth circular deduplication • Echo / Opentrons / Hamilton / ZPL export
              </p>
            </div>
          </div>

          {/* Tabs */}
          <div className="flex flex-wrap items-center gap-1.5">
            {tabs.map(({ id, label, badge, alert, Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                    active ? p.pillActive : p.pillIdle
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{label}</span>
                  {badge !== undefined && (
                    <span
                      className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                        alert ? p.badgeWarning : p.badgeNeutral
                      }`}
                    >
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Snapshot Actions & Close */}
          <div className="flex items-center gap-1.5">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.lims.json"
              onChange={handleImportSnapshot}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={`flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs ${p.buttonSecondary}`}
              title="Import LIMS JSON snapshot"
            >
              <Upload className="h-3.5 w-3.5" />
              Import
            </button>
            <button
              type="button"
              onClick={downloadSnapshot}
              className={`flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs ${p.buttonSecondary}`}
              title="Export LIMS JSON snapshot"
            >
              <Download className="h-3.5 w-3.5" />
              Snapshot
            </button>
            <button
              type="button"
              onClick={handleResetDemo}
              className={`rounded-md p-1.5 ${p.buttonGhost}`}
              title="Reset LIMS workspace to starter seed"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close LIMS workspace"
              className={`rounded-md p-1.5 ${p.buttonGhost}`}
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Discard tab-local selections and drafts only after a successful import. */}
        <div key={importCount} className="min-h-0 flex-1 overflow-hidden p-3.5">
          {activeTab === "registry" && (
            <RegistryTab
              db={db}
              palette={p}
              activeConstruct={activeConstruct}
              selectedEntityId={selectedEntityId}
              onSelectEntity={setSelectedEntityId}
              onMutate={() => persistDb()}
              onSelectConstruct={onSelectConstruct}
              onJumpToBox={(boxId) => {
                setSelectedBoxId(boxId);
                setActiveTab("inventory");
              }}
              onNotify={onNotify}
            />
          )}

          {activeTab === "inventory" && (
            <InventoryGridTab
              db={db}
              palette={p}
              selectedBoxId={selectedBoxId}
              onSelectBox={setSelectedBoxId}
              onMutate={() => persistDb()}
              onSelectEntity={(entityId) => {
                setSelectedEntityId(entityId);
                setActiveTab("registry");
              }}
              onNotify={onNotify}
            />
          )}

          {activeTab === "eln" && (
            <StructuredElnTab
              db={db}
              palette={p}
              onMutate={() => persistDb()}
              onSelectEntity={(entityId) => {
                setSelectedEntityId(entityId);
                setActiveTab("registry");
              }}
              onNotify={onNotify}
            />
          )}

          {activeTab === "schemas" && (
            <SchemaBuilderTab
              db={db}
              palette={p}
              onMutate={() => persistDb()}
              onNotify={onNotify}
            />
          )}
        </div>
      </div>
      {pendingImport && (
        <ConfirmModal
          isOpen
          isDark={p.isDark}
          title="Import LIMS snapshot?"
          description="Importing this file will replace your entire LIMS workspace, including archived records. You can save a copy before continuing."
          confirmLabel="Replace workspace"
          onCancel={() => setPendingImport(null)}
          onConfirm={confirmImport}
        >
          <p className="break-all font-mono text-xs">{pendingImport.filename}</p>
          <table className="w-full text-right text-xs tabular-nums">
            <thead className={p.tableHeader}>
              <tr>
                <th scope="col" className="px-2 py-2 text-left">Records</th>
                <th scope="col" className="px-2 py-2">Current</th>
                <th scope="col" className="px-2 py-2">Incoming</th>
              </tr>
            </thead>
            <tbody className={`divide-y ${p.divider}`}>
              {[
                ["Registry entries", entities.length, pendingImport.snapshot.entities],
                ["Containers", containerCount, pendingImport.snapshot.containers],
                ["ELN entries", elnCount, pendingImport.snapshot.elnEntries],
              ].map(([label, current, incoming]) => (
                <tr key={label}>
                  <th scope="row" className="px-2 py-2 text-left font-normal">{label}</th>
                  <td className="px-2 py-2">{current}</td>
                  <td className="px-2 py-2 font-semibold">{incoming}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <button
            type="button"
            onClick={downloadSnapshot}
            className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs ${p.buttonSecondary}`}
          >
            <Download className="h-3.5 w-3.5" />
            Download current snapshot
          </button>
          {pendingImport.saveFailed && (
            <p role="alert" className={`rounded-md p-2 text-xs ${p.badgeDanger}`}>
              Could not save LIMS snapshot. Your workspace is unchanged. Check available
              storage and permissions, then try again.
            </p>
          )}
        </ConfirmModal>
      )}
    </div>
  );
};
