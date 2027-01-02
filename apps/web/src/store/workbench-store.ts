/**
 * pStash Workbench Zustand Store
 *
 * Manages constructs, open tabs, bidirectional selection, view/map/theme settings,
 * undo/redo history stack, oligos, Mini-ELN lab notes, custom features & enzyme sets,
 * multi-format file import/export, migration bundles, toasts, and live WS sync events.
 *
 * Durability architecture:
 * - Durable workspace documents live under `pstash.workbench.v1`.
 * - Transient UI preferences (theme, colorBlindSafe, panel widths, polymerase, etc.)
 *   live under `pstash.prefs.v1` so toggling theme in one tab NEVER overwrites
 *   another tab's document edits.
 * - Persistence failures (e.g. QuotaExceededError) surface explicit `persistenceStatus: "failed"`
 *   so the UI renders a persistent recovery banner instead of failing silently.
 * - Cross-window `storage` events reconcile edits cleanly, and pending writes flush on
 *   `beforeunload` / `pagehide`.
 */

import { create } from "zustand";
import { type SaveFileResult, saveExportFile } from "../lib/file-export";
import {
  type Ab1TraceData,
  type BioProposal,
  type CanvasCallout,
  type Construct,
  type ConstructGelVerificationRecord,
  type CustomEnzymeSet,
  type CustomFeatureEntry,
  type ExistingVaultState,
  type ExportFormat,
  type Feature,
  type GelVerificationIngestionResult,
  type MigrationBundle,
  type MigrationConflictStrategy,
  type MigrationFileEntry,
  type MigrationMergeResult,
  type OsiSignedEnvelopeV2,
  type PixelogyGelVerificationV2,
  type PolymeraseId,
  type Primer,
  type PrimerHybridizationParams,
  type SyncEvent,
  type VerificationReport,
  DEFAULT_PRIMER_HYBRIDIZATION_PARAMS,
  calculateTm,
  checkEditCdsImpact,
  cleanPastedDna,
  createBaseConstruct,
  deleteRange,
  detectFormat,
  detectMixedPeaks,
  exportCircularMapSvg,
  exportConstructPdf,
  exportLinearMapSvg,
  ingestPixelogyGelVerification,
  insertSequence,
  mergeMigrationBundle,
  migrateFromFiles,
  parseMultipleConstructs,
  parseTrace,
  replaceRange,
  reverseComplement,
  reverseComplementConstruct,
  rotateOrigin,
  serializeConstruct,
  serializeMultipleConstructs,
  verifySangerTraces,
} from "@pstash/bio-core";
import {
  type SequenceClipboardFeature,
  extractSliceWithFeatures,
  getSequenceClipboardSnapshot,
  matchesClipboardSequence,
  remapClipboardFeaturesForInsert,
  setSequenceClipboardSnapshot,
} from "../lib/sequence-clipboard";
import {
  DEFAULT_AI_PROVIDER_CONFIG,
  type AiChatMessage,
  type AiProviderConfig,
  type GoogleIntegrationConfig,
  type NotionIntegrationConfig,
} from "../lib/ai-client";
import {
  APP_VERSION,
  checkForAppUpdates,
  formatPlatformLabel,
  isNewerVersion,
  loadStoredUpdateState,
  openReleaseDownload,
  saveStoredUpdateState,
  shouldAutoCheckForUpdates,
  type UpdateCheckResult,
} from "../lib/update-checker";
import {
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
  PX330_CAS9_CONSTRUCT,
} from "@pstash/bio-core/fixtures";
import {
  DEFAULT_SEQUENCE_TRACKS,
  type FontPreset,
  type SequenceTrackVisibility,
  UI_SCALE_ORDER,
  type UiScale,
  getCanvasFonts,
  resolveFontPreset,
  resolveUiScale,
} from "../canvas";
import { isStrictOffline } from "../lib/offline";
import { getTauriInvoke, isOsiMobileHost } from "../components/common/platform";
import {
  MAX_BENCH_GEL_BROWSER_BYTES,
  buildNoteSlug,
  extractLinkedConstructNames,
  isSafeRasterImageDataUrl,
  isSafeVaultAssetPath,
  parseLabNoteMarkdown,
  serializeLabNoteMarkdown,
} from "../components/eln/eln-utils";

export { parseLabNoteMarkdown, serializeLabNoteMarkdown };

export type { FontPreset, UiScale };

export type ViewMode = "split" | "map" | "sequence" | "notebook";
export type MapMode = "circular" | "linear";
export type ThemeMode = "dark" | "light";
export type SidebarTab = "vault" | "oligos" | "notes";
export type InspectorTab =
  | "features"
  | "enzymes"
  | "primers"
  | "verify"
  | "crispr"
  | "codon"
  | "gel"
  | "protein"
  | "history";
export type WizardTab =
  | "gibson"
  | "golden_gate"
  | "restriction"
  | "pcr_sdm"
  | "batch"
  | "gateway"
  | "topo_ta";
export type WizardSubMode = "pcr" | "sdm";
export type ExportFileFormat =
  | "dna"
  | "gb"
  | "ape"
  | "fasta"
  | "embl"
  | "gff3"
  | "pstash"
  | "svg"
  | "pdf";

export interface VaultDiskSource {
  path: string;
  format: ExportFormat;
  recordIndex: number;
  recordName: string;
}

export type TauriInvokeFn = <T>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;
export type WsBridgeStatus = "disconnected" | "connected";
export type PersistenceStatus = "saved" | "saving" | "failed";

export interface BaseSelection {
  start: number;
  end: number;
  wrapsOrigin?: boolean;
}

export interface LabNote {
  id: string;
  title: string;
  content: string;
  tags: string[];
  updatedAt: string;
  linkedConstructNames?: string[];
}

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastItem {
  id: string;
  kind: "info" | "success" | "warning" | "error";
  title: string;
  description?: string;
  action?: ToastAction;
  durationMs?: number;
}

export interface WizardState {
  isOpen: boolean;
  tab: WizardTab;
  initialSubMode?: WizardSubMode;
}

export interface StoredVerificationEvidence {
  constructId: string;
  revision: number;
  report: VerificationReport;
  traces: Ab1TraceData[];
}

interface UndoEntry {
  constructId: string;
  previous: Construct;
  previousVerificationReport?: VerificationReport | null;
  summary: string;
  approxBytes: number;
}

export const STORAGE_KEY = "pstash.workbench.v1";
export const PREFS_KEY = "pstash.prefs.v1";
export const CORRUPTED_BACKUP_KEY = "pstash.corrupted_backup";
export const PRERESET_BACKUP_KEY = "pstash.prereset_backup";

const MAX_HISTORY = 50;
const MAX_HISTORY_BYTES = 8 * 1024 * 1024; // 8 MiB memory budget for undo/redo snapshots

export const DEFAULT_LEFT_SIDEBAR_WIDTH = 276;
export const DEFAULT_RIGHT_INSPECTOR_WIDTH = 344;
export const DEFAULT_TERMINAL_HEIGHT = 220;

export const DEFAULT_ACTIVE_ENZYMES: string[] = [
  "EcoRI",
  "BamHI",
  "HindIII",
  "NotI",
  "XhoI",
  "NdeI",
  "SalI",
  "KpnI",
  "SacI",
  "XbaI",
  "SpeI",
  "PstI",
  "NcoI",
  "BsaI",
  "BsmBI",
  "BbsI",
];

function cloneConstruct(c: Construct): Construct {
  return JSON.parse(JSON.stringify(c)) as Construct;
}

function cloneVerificationReport(
  report: VerificationReport | null | undefined,
): VerificationReport | null {
  return report ? (JSON.parse(JSON.stringify(report)) as VerificationReport) : null;
}

function applyVerificationReportSnapshot(
  reports: Record<string, VerificationReport>,
  constructId: string,
  snapshot: VerificationReport | null | undefined,
): Record<string, VerificationReport> {
  if (snapshot === undefined) {
    return reports;
  }
  if (snapshot === null) {
    if (!(constructId in reports)) return reports;
    const { [constructId]: _removed, ...rest } = reports;
    return rest;
  }
  return {
    ...reports,
    [constructId]: snapshot,
  };
}

function estimateBytes(c: Construct, report?: VerificationReport | null): number {
  try {
    return (JSON.stringify(c).length + (report ? JSON.stringify(report).length : 0)) * 2;
  } catch {
    return (c.sequence?.length ?? 0) * 4 + 2048;
  }
}

function applyHistoryTransition(
  direction: "undo" | "redo",
  get: () => WorkbenchState,
  set: (partial: Partial<WorkbenchState>) => void,
): void {
  const state = get();
  const sourceStack = direction === "undo" ? [...state.undoStack] : [...state.redoStack];
  let entry: UndoEntry | undefined;
  let current: Construct | undefined;

  // Pop any orphaned entries cleanly so Undo/Redo is never obstructed
  while (sourceStack.length > 0) {
    const candidate = sourceStack.pop()!;
    const found = state.constructs.find((c) => c.id === candidate.constructId);
    if (found) {
      entry = candidate;
      current = found;
      break;
    }
  }

  const sourceKey = direction === "undo" ? "undoStack" : "redoStack";
  const targetKey = direction === "undo" ? "redoStack" : "undoStack";
  const origSourceLen =
    direction === "undo" ? state.undoStack.length : state.redoStack.length;

  if (!entry || !current) {
    if (sourceStack.length !== origSourceLen) {
      set({ [sourceKey]: sourceStack } as Partial<WorkbenchState>);
    }
    return;
  }

  const clonedCurrent = cloneConstruct(current);
  const currentReportSnapshot = cloneVerificationReport(
    state.verificationReports[current.id],
  );
  const nextReports = applyVerificationReportSnapshot(
    state.verificationReports,
    current.id,
    entry.previousVerificationReport,
  );
  const nextRev = (state.constructRevisions[current.id] ?? 1) + 1;
  const openTabIds = state.openTabIds.includes(current.id)
    ? state.openTabIds
    : [...state.openTabIds, current.id];
  const existingTargetStack =
    direction === "undo" ? state.redoStack : state.undoStack;

  set({
    constructs: state.constructs.map((c) =>
      c.id === entry!.constructId ? entry!.previous : c,
    ),
    constructRevisions: {
      ...state.constructRevisions,
      [current.id]: nextRev,
    },
      verificationReports: nextReports,
    activeConstructId: current.id,
    openTabIds,
    cursorBp:
      state.cursorBp !== null
        ? Math.min(state.cursorBp, entry.previous.sequence.length)
        : null,
    [sourceKey]: sourceStack,
    [targetKey]: trimHistoryToBudget([
      ...existingTargetStack,
      {
        constructId: current.id,
        previous: clonedCurrent,
        previousVerificationReport: currentReportSnapshot,
        summary: entry.summary,
        approxBytes: estimateBytes(clonedCurrent, currentReportSnapshot),
      },
    ]),
  } as Partial<WorkbenchState>);

  const verb = direction === "undo" ? "Undid" : "Redid";
  get().addToast({ kind: "info", title: `${verb}: ${entry.summary}` });
  schedulePersistDocs(get, set);
}

function trimHistoryToBudget(entries: UndoEntry[]): UndoEntry[] {
  const capped = entries.slice(-MAX_HISTORY);
  let total = 0;
  const kept: UndoEntry[] = [];
  for (let i = capped.length - 1; i >= 0; i--) {
    const item = capped[i];
    if (kept.length > 0 && total + item.approxBytes > MAX_HISTORY_BYTES) break;
    kept.push(item);
    total += item.approxBytes;
  }
  kept.reverse();
  return kept;
}

function allocateUniqueId(baseId: string, usedIds: Set<string>): string {
  const cleanBase = (baseId || `construct-${Date.now()}`).trim() || `construct-${Date.now()}`;
  if (!usedIds.has(cleanBase)) {
    usedIds.add(cleanBase);
    return cleanBase;
  }
  let suffix = 2;
  while (usedIds.has(`${cleanBase}-${suffix}`)) {
    suffix++;
  }
  const unique = `${cleanBase}-${suffix}`;
  usedIds.add(unique);
  return unique;
}

/**
 * Validate and sanitize a Construct object (from localStorage, file import, migration,
 * or live WebSocket sync) so malformed legacy records can NEVER crash Canvas or CommandPalette.
 */
export function sanitizeConstruct(raw: unknown): Construct | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.sequence !== "string") return null;
  const seqLen = obj.sequence.length;
  const id =
    typeof obj.id === "string" && obj.id.trim().length > 0
      ? obj.id.trim()
      : `construct-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const name =
    typeof obj.name === "string" && obj.name.trim().length > 0
      ? obj.name.trim()
      : "Untitled Construct";
  const topology: Construct["topology"] =
    obj.topology === "linear" ? "linear" : "circular";
  const moleculeType: Construct["moleculeType"] =
    obj.moleculeType === "ssDNA" ||
    obj.moleculeType === "RNA" ||
    obj.moleculeType === "protein"
      ? obj.moleculeType
      : "dsDNA";

  const rawFeatures = Array.isArray(obj.features) ? obj.features : [];
  const features: Feature[] = [];
  for (let i = 0; i < rawFeatures.length; i++) {
    const f = rawFeatures[i] as Record<string, unknown> | null;
    if (!f || typeof f !== "object") continue;
    const rawSegs = Array.isArray(f.segments) ? f.segments : [];
    const segments: Array<{ start: number; end: number }> = [];
    for (const s of rawSegs) {
      if (!s || typeof s !== "object") continue;
      const segObj = s as Record<string, unknown>;
      const start = Number(segObj.start);
      const end = Number(segObj.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      const clampedStart = Math.max(0, Math.min(seqLen, Math.floor(start)));
      const clampedEnd = Math.max(0, Math.min(seqLen, Math.floor(end)));
      segments.push({ start: clampedStart, end: clampedEnd });
    }
    if (segments.length === 0) continue;
    features.push({
      ...(f as unknown as Feature),
      id:
        typeof f.id === "string" && f.id.trim().length > 0
          ? f.id
          : `feat-${id}-${i}`,
      name:
        typeof f.name === "string" && f.name.trim().length > 0
          ? f.name
          : "Feature",
      type: (typeof f.type === "string" && f.type ? f.type : "misc_feature") as Feature["type"],
      segments,
      strand: f.strand === -1 ? -1 : 1,
      color: typeof f.color === "string" && f.color ? f.color : "#6366F1",
    });
  }

  const primers: Primer[] = Array.isArray(obj.primers)
    ? (obj.primers as unknown[]).filter(
        (p): p is Primer =>
          Boolean(p) &&
          typeof p === "object" &&
          typeof (p as Primer).sequence === "string" &&
          typeof (p as Primer).name === "string",
      )
    : [];

  const alignments = Array.isArray(obj.alignments) ? obj.alignments : [];
  const crisprGuides = Array.isArray(obj.crisprGuides) ? obj.crisprGuides : undefined;
  const rawMeta =
    obj.metadata && typeof obj.metadata === "object"
      ? (obj.metadata as Record<string, unknown>)
      : {};
  const rawMeth =
    rawMeta.methylation && typeof rawMeta.methylation === "object"
      ? (rawMeta.methylation as Record<string, unknown>)
      : {};
  const now = new Date().toISOString();

  return {
    ...(obj as unknown as Construct),
    id,
    name,
    sequence: obj.sequence,
    topology,
    moleculeType,
    features,
    primers,
    alignments: alignments as Construct["alignments"],
    ...(crisprGuides ? { crisprGuides: crisprGuides as Construct["crisprGuides"] } : {}),
    metadata: {
      ...(rawMeta as unknown as Construct["metadata"]),
      createdAt: typeof rawMeta.createdAt === "string" ? rawMeta.createdAt : now,
      updatedAt: typeof rawMeta.updatedAt === "string" ? rawMeta.updatedAt : now,
      tags: Array.isArray(rawMeta.tags)
        ? rawMeta.tags.filter((t): t is string => typeof t === "string")
        : [],
      methylation: {
        dam: Boolean(rawMeth.dam),
        dcm: Boolean(rawMeth.dcm),
        cpg: Boolean(rawMeth.cpg),
      },
    },
  };
}

function buildStarterOligos(): Primer[] {
  const defs: Array<{
    id: string;
    name: string;
    sequence: string;
    start: number;
    end: number;
    strand: 1 | -1;
    notes: string;
  }> = [
    {
      id: "oligo-egfp-fwd",
      name: "eGFP_Fwd",
      sequence: "ATGGTGAGCAAGGGCGAGGAG",
      start: 5130,
      end: 5151,
      strand: 1,
      notes: "Amplifies eGFP 5' start codon on pET28a-eGFP",
    },
    {
      id: "oligo-egfp-rev",
      name: "eGFP_Rev",
      sequence: "TTACTTGTACAGCTCGTCCATGCC",
      start: 5826,
      end: 5850,
      strand: -1,
      notes: "Amplifies eGFP 3' stop codon on pET28a-eGFP",
    },
    {
      id: "oligo-m13-fwd",
      name: "M13_Fwd",
      sequence: "GTAAAACGACGGCCAGT",
      start: 378,
      end: 395,
      strand: 1,
      notes: "Universal M13 (-20) sequencing primer for pUC19 MCS",
    },
    {
      id: "oligo-t7-promoter",
      name: "T7_Promoter",
      sequence: "TAATACGACTCACTATAGGG",
      start: 4983,
      end: 5003,
      strand: 1,
      notes: "Standard T7 sequencing primer for pET vectors",
    },
  ];

  return defs.map((d) => {
    const tmRes = calculateTm(d.sequence, { polymerase: "q5" });
    return {
      ...d,
      tm: Number(tmRes.tm.toFixed(1)),
      tmFull: Number(tmRes.tm.toFixed(1)),
      gcPercent: Number(tmRes.gcPercent.toFixed(1)),
      color: "#14B8A6",
    };
  });
}

function buildStarterNotes(): LabNote[] {
  const now = new Date().toISOString();
  return [
    {
      id: "note-egfp-bfp-log",
      title: "eGFP → BFP (Y66H) Cloning & Verification",
      tags: ["mutagenesis", "eGFP", "expression"],
      updatedAt: now,
      linkedConstructNames: ["pET28a-eGFP", "pUC19", "pX330-Cas9"],
      content: `# eGFP Expression & Y66H Mutagenesis Log

## Objective
Verify our starter bacterial expression vector [[@pET28a-eGFP]] and prepare a site-directed mutagenesis (SDM) reaction converting chromophore **Tyr66 (TAC) → His66 (CAC)** to shift emission to blue (BFP).

## Cloning & Reference Vectors
- Expression backbone: [[@pET28a-eGFP]] (KanR, BL21(DE3), 6,052 bp)
- High-copy control / subcloning shuttle: [[@pUC19]] (AmpR, DH5α, 2,686 bp)
- Mammalian CRISPR vector for follow-up KO screens: [[@pX330-Cas9]] (dual BbsI gRNA cassette)

## Next Bench Steps
- [ ] Run **PCR / SDM Wizard** (\`Cmd+K\` → *PCR / Mutagenesis*) on \`eGFP\` with \`Y66H\`.
- [ ] Verify miniprep clones by dragging Sanger \`.ab1\` traces onto the **Verify** inspector tab.
- [ ] Check NdeI/BamHI diagnostic digest in the **Gel** tab (expected ~720 bp insert + 5.3 kb backbone).
`,
    },
    {
      id: "note-golden-gate-checklist",
      title: "Golden Gate BsaI Assembly Standards",
      tags: ["golden-gate", "protocol"],
      updatedAt: now,
      linkedConstructNames: ["pUC19", "pX330-Cas9"],
      content: `# Type IIS Assembly Checklist

- [x] Always check internal **BsaI** (\`GGTCTC\`) and **BbsI** (\`GAAGAC\`) sites before ordering primers.
- [ ] Use pStash's **1-Click Domestication** in the Golden Gate wizard or type \`domesticate BsaI\` in the Bio Console (\`Ctrl+\`\`).
- [ ] Target Golden Gate ligation fidelity **≥ 98%** across all 4-bp overhang sets.
- Reference vectors in vault: [[@pUC19]] and [[@pX330-Cas9]].
`,
    },
  ];
}

function createStarterConstructs(): Construct[] {
  return [
    cloneConstruct(PET28A_EGFP_CONSTRUCT),
    cloneConstruct(PUC19_CONSTRUCT),
    cloneConstruct(PX330_CAS9_CONSTRUCT),
  ];
}

function extractWikilinks(markdown: string): string[] {
  return extractLinkedConstructNames(markdown);
}

interface PersistedDocumentsSnapshot {
  constructs?: Construct[];
  openTabIds?: string[];
  activeConstructId?: string | null;
  activeEnzymes?: string[];
  customFeatures?: CustomFeatureEntry[];
  customEnzymeSets?: CustomEnzymeSet[];
  oligos?: Primer[];
  notes?: LabNote[];
  activeNoteId?: string | null;
  savedAt?: string;
  // Legacy keys (migrated automatically if pstash.prefs.v1 is absent)
  viewMode?: ViewMode;
  mapMode?: MapMode;
  theme?: ThemeMode;
  defaultPolymerase?: PolymeraseId;
  leftSidebarOpen?: boolean;
  rightInspectorOpen?: boolean;
  rightInspectorTab?: InspectorTab;
  sidebarTab?: SidebarTab;
}

interface PersistedPrefsSnapshot {
  theme?: ThemeMode;
  fontPreset?: FontPreset;
  uiScale?: UiScale;
  colorBlindSafe?: boolean;
  defaultPolymerase?: PolymeraseId;
  primerHybridization?: Partial<PrimerHybridizationParams>;
  viewMode?: ViewMode;
  mapMode?: MapMode;
  leftSidebarOpen?: boolean;
  rightInspectorOpen?: boolean;
  rightInspectorTab?: InspectorTab;
  sidebarTab?: SidebarTab;
  leftSidebarWidth?: number;
  rightInspectorWidth?: number;
  terminalHeight?: number;
  quickStartDismissed?: boolean;
}

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function loadPersistedDocs(): {
  snapshot: PersistedDocumentsSnapshot | null;
  corrupted: boolean;
} {
  if (typeof window === "undefined") return { snapshot: null, corrupted: false };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { snapshot: null, corrupted: false };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      try {
        window.localStorage.setItem(CORRUPTED_BACKUP_KEY, raw);
      } catch {
        // ignore
      }
      return { snapshot: null, corrupted: true };
    }
    return { snapshot: parsed as PersistedDocumentsSnapshot, corrupted: false };
  } catch {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) window.localStorage.setItem(CORRUPTED_BACKUP_KEY, raw);
    } catch {
      // ignore
    }
    return { snapshot: null, corrupted: true };
  }
}

function loadPersistedPrefs(
  legacyDocs: PersistedDocumentsSnapshot | null,
): PersistedPrefsSnapshot {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as PersistedPrefsSnapshot;
      }
    }
  } catch {
    // ignore malformed prefs
  }
  // Fall back to legacy prefs stored inside pstash.workbench.v1
  if (!legacyDocs) return {};
  return {
    theme: legacyDocs.theme,
    defaultPolymerase: legacyDocs.defaultPolymerase,
    viewMode: legacyDocs.viewMode,
    mapMode: legacyDocs.mapMode,
    leftSidebarOpen: legacyDocs.leftSidebarOpen,
    rightInspectorOpen: legacyDocs.rightInspectorOpen,
    rightInspectorTab: legacyDocs.rightInspectorTab,
    sidebarTab: legacyDocs.sidebarTab,
  };
}

function hydrateConstructList(rawList: unknown): Construct[] {
  if (!Array.isArray(rawList)) return [];
  const usedIds = new Set<string>();
  const out: Construct[] = [];
  for (const item of rawList) {
    const clean = sanitizeConstruct(item);
    if (!clean) continue;
    clean.id = allocateUniqueId(clean.id, usedIds);
    out.push(clean);
  }
  return out;
}

function buildRevisionsMap(constructs: Construct[]): Record<string, number> {
  const rev: Record<string, number> = {};
  for (const c of constructs) {
    rev[c.id] = 1;
  }
  return rev;
}

let docSaveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDocWrite = false;
let importGenerationCounter = 0;
let activeVaultInvoke: TauriInvokeFn | null = null;
const noteDiskTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingNoteWrites = new Map<string, string>();

function resolveVaultInvoke(explicit?: TauriInvokeFn | null): TauriInvokeFn | null {
  return explicit ?? activeVaultInvoke ?? getTauriInvoke();
}

function resolveVaultNotePath(
  state: Pick<WorkbenchState, "vaultFolderPath" | "noteFilesById">,
  note: LabNote,
): string | null {
  if (!state.vaultFolderPath) return null;
  const existing = state.noteFilesById[note.id];
  if (existing) return existing;
  const root = state.vaultFolderPath.replace(/[/\\]+$/, "");
  const slug = buildNoteSlug(note.title || note.id);
  let candidate = `${root}/notes/${slug}.md`;
  const usedPaths = new Set(
    Object.entries(state.noteFilesById)
      .filter(([id]) => id !== note.id)
      .map(([, path]) => path),
  );
  if (usedPaths.has(candidate)) {
    const suffix = buildNoteSlug(note.id.slice(-8));
    candidate = `${root}/notes/${slug}-${suffix}.md`;
  }
  return candidate;
}

function cancelAllNoteDiskWrites(): void {
  for (const timer of noteDiskTimers.values()) {
    clearTimeout(timer);
  }
  noteDiskTimers.clear();
  pendingNoteWrites.clear();
}

async function flushSingleNoteWriteToVault(
  noteId: string,
  getState: () => WorkbenchState,
  setState: (partial: Partial<WorkbenchState> | ((prev: WorkbenchState) => Partial<WorkbenchState>)) => void,
  invokeOpt?: TauriInvokeFn | null,
): Promise<void> {
  const state = getState();
  const note = state.notes.find((n) => n.id === noteId);
  if (!note) {
    pendingNoteWrites.delete(noteId);
    return;
  }
  const invokeFn = resolveVaultInvoke(invokeOpt);
  const targetPath = resolveVaultNotePath(state, note);
  if (!invokeFn || !targetPath) return;

  const text = serializeLabNoteMarkdown(note);
  try {
    await invokeFn("vault_write_file", { path: targetPath, text });
    pendingNoteWrites.delete(noteId);
    setState((prev) => ({
      dirtyNoteIds: prev.dirtyNoteIds.filter((id) => id !== noteId),
      noteFilesById:
        prev.noteFilesById[noteId] === targetPath
          ? prev.noteFilesById
          : { ...prev.noteFilesById, [noteId]: targetPath },
    }));
  } catch {
    // Keep note marked dirty so subsequent saves or manual retries do not lose it
  }
}

function schedulePersistNoteToVault(
  note: LabNote,
  getState: () => WorkbenchState,
  setState: (partial: Partial<WorkbenchState> | ((prev: WorkbenchState) => Partial<WorkbenchState>)) => void,
): void {
  const state = getState();
  const invokeFn = resolveVaultInvoke();
  const targetPath = resolveVaultNotePath(state, note);
  if (!invokeFn || !targetPath) return;

  pendingNoteWrites.set(note.id, targetPath);
  setState((prev) => ({
    noteFilesById:
      prev.noteFilesById[note.id] === targetPath
        ? prev.noteFilesById
        : { ...prev.noteFilesById, [note.id]: targetPath },
  }));

  const prevTimer = noteDiskTimers.get(note.id);
  if (prevTimer) clearTimeout(prevTimer);

  const timer = setTimeout(() => {
    noteDiskTimers.delete(note.id);
    void flushSingleNoteWriteToVault(note.id, getState, setState);
  }, 250);
  noteDiskTimers.set(note.id, timer);
}

function writeDocsNow(state: WorkbenchState): { ok: boolean; error: string | null } {
  if (typeof window === "undefined") return { ok: true, error: null };
  try {
    const snapshot: PersistedDocumentsSnapshot = {
      constructs: state.constructs,
      openTabIds: state.openTabIds,
      activeConstructId: state.activeConstructId,
      activeEnzymes: state.activeEnzymes,
      customFeatures: state.customFeatures,
      customEnzymeSets: state.customEnzymeSets,
      oligos: state.oligos,
      notes: state.notes,
      activeNoteId: state.activeNoteId,
      savedAt: new Date().toISOString(),
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
    pendingDocWrite = false;
    return { ok: true, error: null };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : "Browser storage quota exceeded or storage unavailable";
    return { ok: false, error: msg };
  }
}

let nextInspectorFocusSeq = 0;

function sanitizePrimerHybridization(
  raw?: Partial<PrimerHybridizationParams> | null,
): PrimerHybridizationParams {
  const num = (
    v: unknown,
    min: number,
    max: number,
    fallback: number,
    round = false,
  ): number => {
    if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
    const n = round ? Math.round(v) : v;
    return Math.min(max, Math.max(min, n));
  };
  return {
    min3PrimeMatch: num(
      raw?.min3PrimeMatch,
      6,
      30,
      DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min3PrimeMatch,
      true,
    ),
    allowSingleIsolatedMismatch:
      typeof raw?.allowSingleIsolatedMismatch === "boolean"
        ? raw.allowSingleIsolatedMismatch
        : DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.allowSingleIsolatedMismatch,
    minTmC: num(
      raw?.minTmC,
      0,
      85,
      DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.minTmC,
      false,
    ),
    show5PrimeBindingSites:
      typeof raw?.show5PrimeBindingSites === "boolean"
        ? raw.show5PrimeBindingSites
        : DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.show5PrimeBindingSites,
    min5PrimeMatch: num(
      raw?.min5PrimeMatch,
      6,
      40,
      DEFAULT_PRIMER_HYBRIDIZATION_PARAMS.min5PrimeMatch,
      true,
    ),
  };
}

function writePrefsNow(state: WorkbenchState): void {
  if (typeof window === "undefined") return;
  try {
    const prefs: PersistedPrefsSnapshot = {
      theme: state.theme,
      fontPreset: state.fontPreset,
      uiScale: state.uiScale,
      colorBlindSafe: state.colorBlindSafe,
      defaultPolymerase: state.defaultPolymerase,
      primerHybridization: state.primerHybridization,
      viewMode: state.viewMode,
      mapMode: state.mapMode,
      leftSidebarOpen: state.leftSidebarOpen,
      rightInspectorOpen: state.rightInspectorOpen,
      rightInspectorTab: state.rightInspectorTab,
      sidebarTab: state.sidebarTab,
      leftSidebarWidth: state.leftSidebarWidth,
      rightInspectorWidth: state.rightInspectorWidth,
      terminalHeight: state.terminalHeight,
      quickStartDismissed: state.quickStartDismissed,
    };
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Prefs are small (~300 B); ignore quota errors here since doc save tracks status
  }
}

function cancelScheduledDocSave(): void {
  if (docSaveTimer) {
    clearTimeout(docSaveTimer);
    docSaveTimer = null;
  }
  pendingDocWrite = false;
}

function schedulePersistDocs(
  getState: () => WorkbenchState,
  setState: (partial: Partial<WorkbenchState>) => void,
): void {
  if (typeof window === "undefined") return;
  if (docSaveTimer) clearTimeout(docSaveTimer);
  pendingDocWrite = true;
  setState({ persistenceStatus: "saving", persistenceError: null });
  docSaveTimer = setTimeout(() => {
    docSaveTimer = null;
    const res = writeDocsNow(getState());
    if (res.ok) {
      setState({
        persistenceStatus: "saved",
        persistenceError: null,
        dirtyConstructIds: [],
      });
    } else {
      setState({
        persistenceStatus: "failed",
        persistenceError: res.error,
      });
    }
  }, 250);
}

let themeTransitionTimer: ReturnType<typeof setTimeout> | null = null;

function systemPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

function applyFontPreset(preset: FontPreset): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.fontPreset = resolveFontPreset(preset);
}

function applyUiScale(scale: UiScale): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.uiScale = resolveUiScale(scale);
}

function applyThemeClass(theme: ThemeMode, animate = false): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (animate && !systemPrefersReducedMotion()) {
    root.classList.add("cg-theme-transitioning");
    if (themeTransitionTimer) clearTimeout(themeTransitionTimer);
    themeTransitionTimer = setTimeout(() => {
      root.classList.remove("cg-theme-transitioning");
      themeTransitionTimer = null;
    }, 240);
  }
  if (theme === "light") {
    root.classList.remove("dark");
    root.classList.add("light");
  } else {
    root.classList.remove("light");
    root.classList.add("dark");
  }
}

function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "construct";
}

function triggerDownload(
  data: string | Uint8Array,
  filename: string,
  mimeType: string,
): Promise<SaveFileResult> {
  return saveExportFile({ filename, content: data, mimeType });
}

const VAULT_FOLDER_SESSION_KEY = "pstash.vaultFolderPath.v1";

function loadSessionVaultFolderPath(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(VAULT_FOLDER_SESSION_KEY) || null;
  } catch {
    return null;
  }
}

function saveSessionVaultFolderPath(path: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (path) {
      window.sessionStorage.setItem(VAULT_FOLDER_SESSION_KEY, path);
    } else {
      window.sessionStorage.removeItem(VAULT_FOLDER_SESSION_KEY);
    }
  } catch {
    // ignore sessionStorage quota errors
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function cleanSequenceForMolecule(
  rawSeq: string,
  moleculeType: Construct["moleculeType"],
): string {
  if (moleculeType === "protein") return "";
  if (moleculeType === "RNA") {
    const lines = rawSeq.split(/\r?\n/);
    const body = lines[0]?.trimStart().startsWith(">") ? lines.slice(1).join("") : rawSeq;
    return body
      .toUpperCase()
      .replace(/[^ACGTURYSWKMBDHVN]/g, "")
      .replace(/T/g, "U");
  }
  return cleanPastedDna(rawSeq, true).sequence;
}

export function resolveTraceVerifyStatus(
  report: VerificationReport,
): "verified" | "mismatches" | "unverified" {
  if (report.status === "verified") return "verified";
  if (report.status === "mismatches") return "mismatches";
  if (report.status === "insufficient_coverage") return "unverified";
  if (report.passed) return "verified";
  if (report.variants.length > 0) return "mismatches";
  return "unverified";
}

export function deduplicateTraceAlignments(
  existing: Construct["alignments"],
  incoming: Construct["alignments"],
  traceFileNames: string[],
  traceSampleNames: string[],
): Construct["alignments"] {
  const keys = new Set<string>();
  for (const name of traceFileNames) {
    if (name) keys.add(name.toLowerCase());
  }
  for (const sample of traceSampleNames) {
    if (sample) keys.add(sample.toLowerCase());
  }
  for (const aln of incoming) {
    if (aln.readName) keys.add(aln.readName.toLowerCase());
    if (aln.sourceFile) keys.add(aln.sourceFile.toLowerCase());
  }
  const retained = existing.filter((prev) => {
    const r = prev.readName?.toLowerCase();
    const f = prev.sourceFile?.toLowerCase();
    return !(r && keys.has(r)) && !(f && keys.has(f));
  });
  const dedupedIncoming: Construct["alignments"] = [];
  const seenIncoming = new Set<string>();
  for (const aln of incoming) {
    const k = (aln.sourceFile ?? aln.readName ?? aln.id).toLowerCase();
    if (seenIncoming.has(k)) continue;
    seenIncoming.add(k);
    dedupedIncoming.push(aln);
  }
  return [...retained, ...dedupedIncoming];
}

export function mapDiskPathToExportFormat(
  filePath: string,
  fallbackSourceFormat?: Construct["metadata"]["sourceFormat"],
): ExportFormat {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".pstash.json") || lower.endsWith(".json")) return "pstash";
  if (lower.endsWith(".dna")) return "dna";
  if (lower.endsWith(".rna")) return "rna";
  if (lower.endsWith(".prot")) return "prot";
  if (lower.endsWith(".ape")) return "ape";
  if (lower.endsWith(".gb") || lower.endsWith(".gbk") || lower.endsWith(".gbff")) {
    return "genbank";
  }
  if (lower.endsWith(".embl") || lower.endsWith(".emb")) return "embl";
  if (lower.endsWith(".gff") || lower.endsWith(".gff3")) return "gff3";
  if (
    lower.endsWith(".fasta") ||
    lower.endsWith(".fa") ||
    lower.endsWith(".fna") ||
    lower.endsWith(".fas") ||
    lower.endsWith(".faa")
  ) {
    return "fasta";
  }
  switch (fallbackSourceFormat as string | undefined) {
    case "dna":
      return "dna";
    case "rna":
      return "rna";
    case "prot":
      return "prot";
    case "ape":
      return "ape";
    case "genbank":
      return "genbank";
    case "embl":
      return "embl";
    case "gff3":
      return "gff3";
    case "fasta":
      return "fasta";
    default:
      return "pstash";
  }
}

function isSupportedVaultConstructPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower.endsWith(".pstash.json") ||
    lower.endsWith(".gb") ||
    lower.endsWith(".gbk") ||
    lower.endsWith(".gbff") ||
    lower.endsWith(".gp") ||
    lower.endsWith(".dna") ||
    lower.endsWith(".rna") ||
    lower.endsWith(".prot") ||
    lower.endsWith(".ape") ||
    lower.endsWith(".fasta") ||
    lower.endsWith(".fa") ||
    lower.endsWith(".fna") ||
    lower.endsWith(".fas") ||
    lower.endsWith(".faa") ||
    lower.endsWith(".embl") ||
    lower.endsWith(".emb") ||
    lower.endsWith(".gff") ||
    lower.endsWith(".gff3") ||
    lower.endsWith(".xdna")
  );
}

export function spliceConstructIntoMultiRecordPayload(
  existingBytes: Uint8Array | string | null,
  editedConstruct: Construct,
  source: VaultDiskSource,
): {
  payload: Uint8Array | string;
  sidecar?: { path: string; text: string };
  recordCount: number;
  redirectedFeaturesToSidecar: boolean;
} {
  const isMultiCapable =
    source.format === "genbank" ||
    source.format === "ape" ||
    source.format === "fasta" ||
    source.format === "embl" ||
    source.format === "gff3";

  let records: Construct[] = [editedConstruct];
  if (isMultiCapable && existingBytes !== null) {
    try {
      const parsed = parseMultipleConstructs(existingBytes, source.path);
      if (parsed.length > 0) {
        records = [...parsed];
        let targetIdx = -1;
        if (
          source.recordIndex >= 0 &&
          source.recordIndex < records.length &&
          (records[source.recordIndex].name === source.recordName ||
            records[source.recordIndex].name === editedConstruct.name ||
            records.length === 1)
        ) {
          targetIdx = source.recordIndex;
        }
        if (targetIdx === -1) {
          targetIdx = records.findIndex(
            (r) =>
              r.name === source.recordName ||
              r.name === editedConstruct.name ||
              r.id === editedConstruct.id,
          );
        }
        if (targetIdx === -1 && source.recordIndex >= 0 && source.recordIndex < records.length) {
          targetIdx = source.recordIndex;
        }
        if (targetIdx >= 0) {
          records[targetIdx] = editedConstruct;
        } else {
          records.push(editedConstruct);
        }
      }
    } catch {
      records = [editedConstruct];
    }
  }

  const payload =
    records.length > 1
      ? serializeMultipleConstructs(records, source.format)
      : serializeConstruct(editedConstruct, source.format);

  const hasAnnotations =
    editedConstruct.features.length > 0 || editedConstruct.primers.length > 0;
  const redirectedFeaturesToSidecar = source.format === "fasta" && hasAnnotations;
  let sidecar: { path: string; text: string } | undefined;

  if (redirectedFeaturesToSidecar) {
    const baseNoExt = source.path.replace(/\.(fasta|fa|fna|fas|faa)$/i, "");
    const sidecarPath =
      records.length > 1
        ? `${baseNoExt}.${sanitizeFileName(editedConstruct.name)}.pstash.json`
        : `${baseNoExt}.pstash.json`;
    const serialized = serializeConstruct(editedConstruct, "pstash");
    sidecar = {
      path: sidecarPath,
      text: typeof serialized === "string" ? serialized : new TextDecoder().decode(serialized),
    };
  }

  return {
    payload,
    sidecar,
    recordCount: records.length,
    redirectedFeaturesToSidecar,
  };
}

export interface WorkbenchState {
  constructs: Construct[];
  constructRevisions: Record<string, number>;
  openTabIds: string[];
  activeConstructId: string | null;
  selection: BaseSelection | null;
  directEditMode: boolean;
  cursorBp: number | null;
  selectedFeatureId: string | null;
  hoverBp: number | null;
  pendingScrollBp: number | null;

  viewMode: ViewMode;
  mapMode: MapMode;
  theme: ThemeMode;
  fontPreset: FontPreset;
  uiScale: UiScale;
  colorBlindSafe: boolean;
  publicationMode: boolean;
  lastSyncPulseAt: number;
  defaultPolymerase: PolymeraseId;
  primerHybridization: PrimerHybridizationParams;
  inspectorFocus:
    | { kind: "feature"; id: string; mode: "view" | "edit"; seq: number }
    | { kind: "primer"; id: string; mode: "view" | "edit"; seq: number }
    | { kind: "enzyme"; name: string; position?: number; seq: number }
    | null;
  activeEnzymes: string[];
  sequenceTracks: SequenceTrackVisibility;

  customFeatures: CustomFeatureEntry[];
  customEnzymeSets: CustomEnzymeSet[];
  oligos: Primer[];
  notes: LabNote[];
  activeNoteId: string | null;
  noteFilesById: Record<string, string>;
  dirtyNoteIds: string[];
  verificationReports: Record<string, VerificationReport>;
  gelVerifications: Record<string, ConstructGelVerificationRecord>;
  processedOsiEnvelopeIds: string[];
  loadedTracesByConstruct: Record<string, StoredVerificationEvidence>;
  vaultFolderPath: string | null;
  diskSourcesByConstructId: Record<string, VaultDiskSource>;
  pendingContigTraces: Ab1TraceData[];
  verifySubMode: "verify" | "contig";

  leftSidebarOpen: boolean;
  rightInspectorOpen: boolean;
  leftSidebarWidth: number;
  rightInspectorWidth: number;
  terminalHeight: number;
  rightInspectorTab: InspectorTab;
  sidebarTab: SidebarTab;
  terminalOpen: boolean;
  commandPaletteOpen: boolean;
  settingsOpen: boolean;
  migrationWizardOpen: boolean;
  limsOpen: boolean;
  limsSelectedEntityId: string | null;
  findBarOpen: boolean;
  newConstructOpen: boolean;
  quickStartOpen: boolean;
  quickStartDismissed: boolean;
  shortcutsOpen: boolean;
  scientificValidationOpen: boolean;
  guideOpen: boolean;
  guideChapterId: string | null;
  wizardState: WizardState;

  // AI-native & Lab Integrations state
  bioProposals: BioProposal[];
  activeProposalId: string | null;
  canvasCallouts: CanvasCallout[];
  aiSidebarOpen: boolean;
  inlineAiOpen: boolean;
  aiComposerOpen: boolean;
  wetLabTriageOpen: boolean;
  bioToolsOpen: boolean;
  bioToolsTab: "databases" | "blast" | "msa" | "synthesis" | "calculators";
  wetLabStudioOpen: boolean;
  wetLabStudioTab: "editing" | "quant" | "qpcr" | "structure" | "assays";
  campaignBoardOpen: boolean;
  orderPlannerOpen: boolean;
  collabModalOpen: boolean;
  aiProviderConfig: AiProviderConfig;
  notionConfig: NotionIntegrationConfig;
  googleConfig: GoogleIntegrationConfig;
  aiChatMessages: AiChatMessage[];
  uiSnapshotRequestNonce: number;

  persistenceStatus: PersistenceStatus;
  persistenceError: string | null;
  corruptedStorageRecovered: boolean;

  toasts: ToastItem[];
  wsBridgeStatus: WsBridgeStatus;
  dirtyConstructIds: string[];
  undoStack: UndoEntry[];
  redoStack: UndoEntry[];

  // In-app release update state (Option A)
  updateAutoCheck: boolean;
  updateChecking: boolean;
  updateError: string | null;
  updateLastCheckedAt: number | null;
  updateSkippedVersion: string | null;
  updateInfo: UpdateCheckResult | null;

  // Actions
  selectConstruct: (id: string) => void;
  openConstructByName: (name: string) => void;
  closeTab: (id: string) => void;
  setSelection: (selection: BaseSelection | null) => void;
  setDirectEditMode: (enabled: boolean) => void;
  setCursorBp: (bp: number | null) => void;
  selectRange: (start: number, end: number, wrapsOrigin?: boolean, scroll?: boolean) => void;
  setSelectedFeatureId: (id: string | null) => void;
  setHoverBp: (bp: number | null) => void;
  requestScrollToBp: (bp: number) => void;
  clearPendingScrollBp: () => void;

  setViewMode: (mode: ViewMode) => void;
  toggleSplitView: () => void;
  setMapMode: (mode: MapMode) => void;
  setTheme: (theme: ThemeMode) => void;
  toggleTheme: () => void;
  setFontPreset: (preset: FontPreset) => void;
  setUiScale: (scale: UiScale) => void;
  stepUiScale: (delta: 1 | -1) => void;
  resetUiScale: () => void;
  setColorBlindSafe: (enabled: boolean) => void;
  togglePublicationMode: () => void;
  setDefaultPolymerase: (pol: PolymeraseId) => void;
  setPrimerHybridization: (next: PrimerHybridizationParams) => void;
  focusInspectorObject: (
    req:
      | { kind: "feature"; id: string; mode: "view" | "edit" }
      | { kind: "primer"; id: string; mode: "view" | "edit" }
      | { kind: "enzyme"; name: string; position?: number },
  ) => void;
  clearInspectorFocus: () => void;
  setActiveEnzymes: (enzymes: string[]) => void;
  updateSequenceTracks: (patch: Partial<SequenceTrackVisibility>) => void;

  setLeftSidebarOpen: (open: boolean) => void;
  setRightInspectorOpen: (open: boolean) => void;
  setLeftSidebarWidth: (width: number, persist?: boolean) => void;
  setRightInspectorWidth: (width: number, persist?: boolean) => void;
  setTerminalHeight: (height: number, persist?: boolean) => void;
  setRightInspectorTab: (tab: InspectorTab) => void;
  setSidebarTab: (tab: SidebarTab) => void;
  setTerminalOpen: (open: boolean) => void;
  setCommandPaletteOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  setMigrationWizardOpen: (open: boolean) => void;
  setLimsOpen: (open: boolean) => void;
  openLimsEntity: (entityId: string) => void;
  setFindBarOpen: (open: boolean) => void;
  setNewConstructOpen: (open: boolean) => void;
  setQuickStartOpen: (open: boolean) => void;
  dismissQuickStart: () => void;
  setShortcutsOpen: (open: boolean) => void;
  setScientificValidationOpen: (open: boolean) => void;
  openGuide: (chapterId?: string | null) => void;
  closeGuide: () => void;
  openWizard: (tab?: WizardTab, subMode?: WizardSubMode) => void;
  closeWizard: () => void;
  checkForUpdates: (options?: {
    silent?: boolean;
    force?: boolean;
  }) => Promise<UpdateCheckResult | null>;
  setUpdateAutoCheck: (enabled: boolean) => void;
  skipUpdateVersion: (version: string | null) => void;

  updateConstruct: (updated: Construct, summary?: string) => void;
  updateConstructIfRevision: (
    updated: Construct,
    expectedRevision: number,
    summary?: string,
  ) => boolean;
  renameConstruct: (id: string, newName: string) => void;
  duplicateConstruct: (id: string) => Construct | null;
  toggleTopology: (id: string) => void;
  addConstruct: (construct: Construct, openTab?: boolean) => void;
  addConstructsBatch: (constructs: Construct[], primers?: Primer[]) => void;
  createNewConstruct: (partial?: {
    name?: string;
    sequence?: string;
    topology?: "circular" | "linear";
  }) => Construct;
  deleteConstruct: (id: string) => void;
  rotateActiveOrigin: (newOrigin0: number) => void;
  flipActiveConstruct: () => void;
  editActiveSequence: (
    mode: "replace" | "insert" | "delete",
    start: number,
    end: number,
    rawSeq?: string,
    options?: {
      carriedFeatures?: SequenceClipboardFeature[];
      pasteAsRevComp?: boolean;
      silentToast?: boolean;
      warnOnCdsImpact?: boolean;
      preserveCaret?: boolean;
    },
  ) => void;
  copyActiveSelection: (options?: {
    revComp?: boolean;
    cut?: boolean;
  }) => Promise<boolean>;
  pasteIntoActiveConstruct: (options?: {
    revComp?: boolean;
    rawTextOverride?: string;
  }) => Promise<boolean>;
  saveActiveConstruct: () => Promise<boolean>;
  undo: () => void;
  redo: () => void;

  addPrimerToActive: (primer: Primer) => void;
  addOligo: (oligo: Primer) => void;
  deleteOligo: (id: string) => void;

  addCustomFeature: (feature: CustomFeatureEntry) => void;
  deleteCustomFeature: (id: string) => void;
  addCustomEnzymeSet: (set: CustomEnzymeSet) => void;
  deleteCustomEnzymeSet: (id: string) => void;

  selectNote: (id: string) => void;
  createNote: () => void;
  createNoteWithContent: (title: string, content: string, tags?: string[]) => LabNote;
  updateNote: (note: LabNote) => void;
  deleteNote: (id: string) => void;
  appendToTodaysNote: (
    sectionMarkdown: string,
    linkedConstructName?: string,
    switchToNotebook?: boolean,
  ) => LabNote;
  saveBenchGelAsset: (file: File, invoke?: TauriInvokeFn | null) => Promise<string>;
  loadBenchGelAssetDataUrl: (
    assetPath: string,
    invoke?: TauriInvokeFn | null,
  ) => Promise<string | null>;

  // AI-native & Integration actions
  proposeBioEdit: (proposal: BioProposal, openReview?: boolean) => void;
  setActiveProposalId: (id: string | null) => void;
  acceptBioProposal: (id: string) => void;
  forkBioProposal: (id: string) => void;
  rejectBioProposal: (id: string) => void;
  addCanvasCallout: (callout: CanvasCallout) => void;
  dismissCanvasCallout: (id: string) => void;
  clearCanvasCallouts: (constructId?: string) => void;
  setAiSidebarOpen: (open: boolean) => void;
  setInlineAiOpen: (open: boolean) => void;
  setAiComposerOpen: (open: boolean) => void;
  setWetLabTriageOpen: (open: boolean) => void;
  openBioTools: (tab?: "databases" | "blast" | "msa" | "synthesis" | "calculators") => void;
  closeBioTools: () => void;
  openWetLabStudio: (tab?: "editing" | "quant" | "qpcr" | "structure" | "assays") => void;
  closeWetLabStudio: () => void;
  setCampaignBoardOpen: (open: boolean) => void;
  setOrderPlannerOpen: (open: boolean) => void;
  setCollabModalOpen: (open: boolean) => void;
  setAiProviderConfig: (patch: Partial<AiProviderConfig>) => void;
  setNotionConfig: (patch: Partial<NotionIntegrationConfig>) => void;
  setGoogleConfig: (patch: Partial<GoogleIntegrationConfig>) => void;
  appendAiChatMessage: (msg: AiChatMessage) => void;
  clearAiChat: () => void;

  importFiles: (files: FileList | File[]) => Promise<void>;
  exportConstruct: (construct: Construct, format: ExportFileFormat) => void;
  exportWorkspaceJson: () => void;
  setVaultFolderPath: (path: string | null) => void;
  openVaultFolder: (folderPath: string, invoke: TauriInvokeFn) => Promise<number>;
  saveConstructToVault: (
    constructId?: string,
    invoke?: TauriInvokeFn | null,
  ) => Promise<boolean>;
  clearPendingContigTraces: () => void;
  setVerifySubMode: (mode: "verify" | "contig") => void;
  retryPersist: () => boolean;
  flushPersistence: () => void;
  applyMigrationBundle: (
    bundle: MigrationBundle,
    conflictStrategy: MigrationConflictStrategy,
    dryRun?: boolean,
  ) => MigrationMergeResult;

  addToast: (toast: Omit<ToastItem, "id">) => void;
  dismissToast: (id: string) => void;
  setWsBridgeStatus: (status: WsBridgeStatus) => void;
  handleSyncEvent: (event: SyncEvent) => void;
  ingestPixelogyGelVerification: (
    verification: PixelogyGelVerificationV2,
    options?: { envelopeId?: string; silent?: boolean },
  ) => GelVerificationIngestionResult;
  clearGelVerification: (constructId: string) => void;
  handleOsiLiveEnvelope: (
    envelope: OsiSignedEnvelopeV2,
  ) => GelVerificationIngestionResult | null;
  copyToClipboard: (text: string, label?: string) => Promise<boolean>;
  resetStarterVault: () => void;
  trimMemoryForWarning: () => void;
}

const { snapshot: persistedDocs, corrupted: corruptedStorageRecovered } =
  loadPersistedDocs();
const persistedPrefs = loadPersistedPrefs(persistedDocs);

// Distinguish absent keys from deliberate empty arrays!
const hasPersistedConstructs =
  persistedDocs !== null &&
  "constructs" in persistedDocs &&
  Array.isArray(persistedDocs.constructs);
const initialConstructs = hasPersistedConstructs
  ? hydrateConstructList(persistedDocs.constructs)
  : createStarterConstructs();

const hasPersistedOpenTabs =
  persistedDocs !== null &&
  "openTabIds" in persistedDocs &&
  Array.isArray(persistedDocs.openTabIds);
const initialOpenTabIds = hasPersistedOpenTabs
  ? persistedDocs.openTabIds!
      .filter((id): id is string => typeof id === "string")
      .filter((id, i, arr) => arr.indexOf(id) === i)
      .filter((id) => initialConstructs.some((c) => c.id === id))
  : initialConstructs.slice(0, 3).map((c) => c.id);

const initialActiveId =
  persistedDocs?.activeConstructId &&
  typeof persistedDocs.activeConstructId === "string" &&
  initialConstructs.some((c) => c.id === persistedDocs.activeConstructId)
    ? persistedDocs.activeConstructId
    : (initialOpenTabIds[0] ?? initialConstructs[0]?.id ?? null);

const hasPersistedNotes =
  persistedDocs !== null &&
  "notes" in persistedDocs &&
  Array.isArray(persistedDocs.notes);
const initialNotes: LabNote[] = hasPersistedNotes
  ? persistedDocs.notes!.filter(
      (n): n is LabNote =>
        Boolean(n) &&
        typeof n === "object" &&
        typeof n.id === "string" &&
        typeof n.content === "string",
    )
  : buildStarterNotes();

const hasPersistedOligos =
  persistedDocs !== null &&
  "oligos" in persistedDocs &&
  Array.isArray(persistedDocs.oligos);
const initialOligos: Primer[] = hasPersistedOligos
  ? persistedDocs.oligos!.filter(
      (o): o is Primer =>
        Boolean(o) &&
        typeof o === "object" &&
        typeof o.id === "string" &&
        typeof o.sequence === "string",
    )
  : buildStarterOligos();

const hasPersistedEnzymes =
  persistedDocs !== null &&
  "activeEnzymes" in persistedDocs &&
  Array.isArray(persistedDocs.activeEnzymes);
const initialActiveEnzymes: string[] = hasPersistedEnzymes
  ? persistedDocs.activeEnzymes!.filter((e): e is string => typeof e === "string")
  : DEFAULT_ACTIVE_ENZYMES;

const initialTheme: ThemeMode = persistedPrefs.theme === "light" ? "light" : "dark";
const initialFontPreset: FontPreset = resolveFontPreset(persistedPrefs.fontPreset);
const initialUiScale: UiScale = resolveUiScale(persistedPrefs.uiScale);
const initialQuickStartDismissed = Boolean(persistedPrefs.quickStartDismissed);
const osiMobileHost = isOsiMobileHost();

/**
 * The iOS/iPadOS host opens on the plasmid map, not the desktop split view. Phones also treat
 * a saved "split" as "map": older builds saved it as the default without ever showing a split.
 */
function resolveInitialViewMode(saved: ViewMode | undefined): ViewMode {
  const isPhone = osiMobileHost && window.innerWidth < 640;
  if (saved === "split" && isPhone) return "map";
  if (saved === "map" || saved === "sequence" || saved === "split" || saved === "notebook") {
    return saved;
  }
  return osiMobileHost ? "map" : "split";
}
applyThemeClass(initialTheme);
applyFontPreset(initialFontPreset);
applyUiScale(initialUiScale);

const initialUpdateState = loadStoredUpdateState();
const initialUpdateInfo: UpdateCheckResult | null =
  initialUpdateState.cachedResult &&
  initialUpdateState.cachedResult.currentVersion === APP_VERSION &&
  isNewerVersion(APP_VERSION, initialUpdateState.cachedResult.latestVersion)
    ? initialUpdateState.cachedResult
    : null;

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  constructs: initialConstructs,
  constructRevisions: buildRevisionsMap(initialConstructs),
  openTabIds:
    initialOpenTabIds.length > 0
      ? initialOpenTabIds
      : initialActiveId
        ? [initialActiveId]
        : [],
  activeConstructId: initialActiveId,
  selection: null,
  directEditMode: false,
  cursorBp: null,
  selectedFeatureId: null,
  hoverBp: null,
  pendingScrollBp: null,

  viewMode: resolveInitialViewMode(persistedPrefs.viewMode),
  mapMode: persistedPrefs.mapMode === "linear" ? "linear" : "circular",
  theme: initialTheme,
  fontPreset: initialFontPreset,
  uiScale: initialUiScale,
  colorBlindSafe: Boolean(persistedPrefs.colorBlindSafe),
  publicationMode: false,
  lastSyncPulseAt: 0,
  defaultPolymerase:
    persistedPrefs.defaultPolymerase === "phusion" ||
    persistedPrefs.defaultPolymerase === "taq" ||
    persistedPrefs.defaultPolymerase === "basic" ||
    persistedPrefs.defaultPolymerase === "q5"
      ? persistedPrefs.defaultPolymerase
      : "q5",
  primerHybridization: sanitizePrimerHybridization(
    persistedPrefs.primerHybridization,
  ),
  inspectorFocus: null,
  activeEnzymes: initialActiveEnzymes,
  sequenceTracks: { ...DEFAULT_SEQUENCE_TRACKS },

  customFeatures: Array.isArray(persistedDocs?.customFeatures)
    ? persistedDocs.customFeatures
    : [],
  customEnzymeSets: Array.isArray(persistedDocs?.customEnzymeSets)
    ? persistedDocs.customEnzymeSets
    : [],
  oligos: initialOligos,
  notes: initialNotes,
  activeNoteId:
    typeof persistedDocs?.activeNoteId === "string" &&
    initialNotes.some((n) => n.id === persistedDocs.activeNoteId)
      ? persistedDocs.activeNoteId
      : (initialNotes[0]?.id ?? null),
  noteFilesById: {},
  dirtyNoteIds: [],
  verificationReports: {},
  gelVerifications: {},
  processedOsiEnvelopeIds: [],
  loadedTracesByConstruct: {},
  vaultFolderPath: loadSessionVaultFolderPath(),
  diskSourcesByConstructId: {},
  pendingContigTraces: [],
  verifySubMode: "verify",

  leftSidebarOpen: persistedPrefs.leftSidebarOpen ?? true,
  rightInspectorOpen: persistedPrefs.rightInspectorOpen ?? true,
  leftSidebarWidth: clampNumber(
    persistedPrefs.leftSidebarWidth,
    220,
    440,
    DEFAULT_LEFT_SIDEBAR_WIDTH,
  ),
  rightInspectorWidth: clampNumber(
    persistedPrefs.rightInspectorWidth,
    280,
    560,
    DEFAULT_RIGHT_INSPECTOR_WIDTH,
  ),
  terminalHeight: clampNumber(
    persistedPrefs.terminalHeight,
    140,
    520,
    DEFAULT_TERMINAL_HEIGHT,
  ),
  rightInspectorTab: persistedPrefs.rightInspectorTab ?? "features",
  sidebarTab: persistedPrefs.sidebarTab ?? "vault",
  terminalOpen: false,
  commandPaletteOpen: false,
  settingsOpen: false,
  migrationWizardOpen: false,
  limsOpen: false,
  limsSelectedEntityId: null,
  findBarOpen: false,
  newConstructOpen: false,
  // In the iOS host the tour stays closed until opened from the ? menu
  quickStartOpen: !osiMobileHost && !initialQuickStartDismissed && persistedDocs === null,
  quickStartDismissed: initialQuickStartDismissed,
  shortcutsOpen: false,
  scientificValidationOpen: false,
  guideOpen: false,
  guideChapterId: null,
  wizardState: { isOpen: false, tab: "golden_gate" },

  updateAutoCheck: initialUpdateState.autoCheck,
  updateChecking: false,
  updateError: null,
  updateLastCheckedAt: initialUpdateState.lastCheckedAt,
  updateSkippedVersion: initialUpdateState.skippedVersion,
  updateInfo: initialUpdateInfo,

  bioProposals: [],
  activeProposalId: null,
  canvasCallouts: [],
  aiSidebarOpen: false,
  inlineAiOpen: false,
  aiComposerOpen: false,
  wetLabTriageOpen: false,
  bioToolsOpen: false,
  bioToolsTab: "databases",
  wetLabStudioOpen: false,
  wetLabStudioTab: "editing",
  campaignBoardOpen: false,
  orderPlannerOpen: false,
  collabModalOpen: false,
  aiProviderConfig: (() => {
    try {
      const raw = typeof window !== "undefined" ? window.localStorage.getItem("pstash.ai.config.v1") : null;
      const parsed = raw ? (JSON.parse(raw) as Partial<AiProviderConfig>) : {};
      // The provider is shared between tabs and the session key is not, so check that they belong together.
      const sessionKey =
        typeof window !== "undefined" &&
        parsed.mode &&
        window.sessionStorage.getItem("pstash.ai.key-mode.v1") === parsed.mode
          ? window.sessionStorage.getItem("pstash.ai.key.v1")
          : null;
      return {
        ...DEFAULT_AI_PROVIDER_CONFIG,
        ...parsed,
        apiKey: parsed.persistApiKeyLocally ? (parsed.apiKey ?? "") : (sessionKey ?? ""),
      };
    } catch {
      return DEFAULT_AI_PROVIDER_CONFIG;
    }
  })(),
  notionConfig: (() => {
    try {
      const raw = typeof window !== "undefined" ? window.localStorage.getItem("pstash.notion.config.v1") : null;
      const sessionTok = typeof window !== "undefined" ? window.sessionStorage.getItem("pstash.notion.token.v1") : null;
      const parsed = raw ? (JSON.parse(raw) as Partial<NotionIntegrationConfig>) : {};
      // Migrate/scrub legacy persisted tokens out of localStorage
      if (typeof window !== "undefined" && raw && parsed.token) {
        try {
          if (!sessionTok) {
            window.sessionStorage.setItem("pstash.notion.token.v1", parsed.token);
          }
          window.localStorage.setItem(
            "pstash.notion.config.v1",
            JSON.stringify({ ...parsed, token: "" }),
          );
        } catch {
          // ignore
        }
      }
      return {
        token: sessionTok || parsed.token || "",
        defaultParentId: parsed.defaultParentId ?? "",
        defaultParentType: parsed.defaultParentType ?? "page",
        defaultParentTitle: parsed.defaultParentTitle,
        workspaceName: parsed.workspaceName,
      };
    } catch {
      return { token: "", defaultParentId: "", defaultParentType: "page" as const };
    }
  })(),
  googleConfig: (() => {
    try {
      const raw = typeof window !== "undefined" ? window.localStorage.getItem("pstash.google.config.v1") : null;
      const sessionTok = typeof window !== "undefined" ? window.sessionStorage.getItem("pstash.google.token.v1") : null;
      const parsed = raw ? (JSON.parse(raw) as Partial<GoogleIntegrationConfig>) : {};
      // Migrate/scrub any legacy tokens or refresh tokens out of localStorage
      if (typeof window !== "undefined" && raw && (parsed.accessToken || parsed.refreshToken)) {
        try {
          if (!sessionTok && parsed.accessToken) {
            window.sessionStorage.setItem("pstash.google.token.v1", parsed.accessToken);
          }
          window.localStorage.setItem(
            "pstash.google.config.v1",
            JSON.stringify({ ...parsed, accessToken: "", refreshToken: undefined }),
          );
        } catch {
          // ignore
        }
      }
      return {
        accessToken: sessionTok || parsed.accessToken || "",
        defaultDriveFolderId: parsed.defaultDriveFolderId ?? "",
        defaultSpreadsheetId: parsed.defaultSpreadsheetId ?? "",
        localDriveFolderPath: parsed.localDriveFolderPath ?? "",
        userEmail: parsed.userEmail,
      };
    } catch {
      return {
        accessToken: "",
        defaultDriveFolderId: "",
        defaultSpreadsheetId: "",
        localDriveFolderPath: "",
      };
    }
  })(),
  aiChatMessages: [],
  uiSnapshotRequestNonce: 0,

  persistenceStatus: "saved",
  persistenceError: null,
  corruptedStorageRecovered,

  toasts: [],
  wsBridgeStatus: "disconnected",
  dirtyConstructIds: [],
  undoStack: [],
  redoStack: [],

  selectConstruct: (id) => {
    set((state) => {
      const target = state.constructs.find((c) => c.id === id);
      if (!target) return state;
      const openTabIds = state.openTabIds.includes(id)
        ? state.openTabIds
        : [...state.openTabIds, id];
      // Preserve user's preferred mapMode when viewing a linear construct
      return {
        activeConstructId: id,
        openTabIds,
        selection: null,
        cursorBp: null,
        selectedFeatureId: null,
        pendingScrollBp: null,
      };
    });
    schedulePersistDocs(get, set);
  },

  openConstructByName: (name) => {
    const lower = name.trim().toLowerCase();
    const match = get().constructs.find(
      (c) =>
        c.name.toLowerCase() === lower ||
        c.id.toLowerCase() === lower ||
        c.name.toLowerCase().includes(lower),
    );
    if (match) {
      get().selectConstruct(match.id);
      get().addToast({
        kind: "info",
        title: `Opened ${match.name}`,
        description: `${match.sequence.length.toLocaleString()} bp · ${match.topology}`,
      });
    } else {
      get().addToast({
        kind: "warning",
        title: `Construct "${name}" not found in vault`,
      });
    }
  },

  closeTab: (id) => {
    set((state) => {
      const idx = state.openTabIds.indexOf(id);
      if (idx === -1) return state;
      const nextTabs = state.openTabIds.filter((tid) => tid !== id);
      let nextActive = state.activeConstructId;
      if (state.activeConstructId === id) {
        nextActive =
          nextTabs[Math.min(idx, nextTabs.length - 1)] ?? nextTabs[0] ?? null;
      }
      return {
        openTabIds: nextTabs,
        activeConstructId: nextActive,
        selection: null,
        cursorBp: null,
        selectedFeatureId: null,
        pendingScrollBp: null,
      };
    });
    schedulePersistDocs(get, set);
  },

  setSelection: (selection) => set({ selection }),

  setDirectEditMode: (enabled) => {
    const state = get();
    const active = state.constructs.find((c) => c.id === state.activeConstructId);
    if (enabled && active?.moleculeType === "protein") {
      state.addToast({
        kind: "warning",
        title: "Direct sequence editing is unavailable for protein constructs",
      });
      set({ directEditMode: false, cursorBp: null });
      return;
    }
    if (!enabled) {
      set({ directEditMode: false, cursorBp: null });
      return;
    }
    const seqLen = active?.sequence.length ?? 0;
    const clampedCaret =
      state.cursorBp !== null
        ? Math.max(0, Math.min(seqLen, state.cursorBp))
        : 0;
    set({
      directEditMode: true,
      cursorBp: state.selection ? null : clampedCaret,
    });
  },

  setCursorBp: (bp) => {
    if (bp === null) {
      set({ cursorBp: null });
      return;
    }
    const state = get();
    const active = state.constructs.find((c) => c.id === state.activeConstructId);
    const seqLen = active?.sequence.length ?? 0;
    const clamped = Math.max(0, Math.min(seqLen, Math.round(bp)));
    set({ cursorBp: clamped });
  },

  selectRange: (start, end, wrapsOrigin, scroll = true) => {
    const active = get().constructs.find((c) => c.id === get().activeConstructId);
    const len = active?.sequence.length ?? 0;
    if (len === 0) return;
    const normStart = ((Math.floor(start) % len) + len) % len;
    let normEnd = Math.floor(end);
    if (normEnd > len) normEnd = len;
    if (normEnd < 0) normEnd = 0;
    const wraps = wrapsOrigin ?? normStart > normEnd;
    set({
      selection: { start: normStart, end: normEnd, wrapsOrigin: wraps },
      ...(scroll ? { pendingScrollBp: normStart } : {}),
    });
  },

  setSelectedFeatureId: (id) => set({ selectedFeatureId: id }),
  setHoverBp: (bp) => set({ hoverBp: bp }),
  requestScrollToBp: (bp) => set({ pendingScrollBp: bp }),
  clearPendingScrollBp: () => set({ pendingScrollBp: null }),

  setViewMode: (viewMode) => {
    set({ viewMode });
    writePrefsNow(get());
  },

  toggleSplitView: () => {
    const cur = get().viewMode;
    const next: ViewMode = cur === "split" ? "map" : "split";
    set({ viewMode: next });
    writePrefsNow(get());
  },

  setMapMode: (mapMode) => {
    set({ mapMode });
    writePrefsNow(get());
  },

  setTheme: (theme) => {
    applyThemeClass(theme, true);
    set({ theme });
    writePrefsNow(get());
  },

  toggleTheme: () => {
    const next: ThemeMode = get().theme === "dark" ? "light" : "dark";
    applyThemeClass(next, true);
    set({ theme: next });
    writePrefsNow(get());
  },

  setFontPreset: (preset) => {
    const next = resolveFontPreset(preset);
    applyFontPreset(next);
    set({ fontPreset: next });
    writePrefsNow(get());
  },

  setUiScale: (scale) => {
    const next = resolveUiScale(scale);
    applyUiScale(next);
    set({ uiScale: next });
    writePrefsNow(get());
  },

  stepUiScale: (delta) => {
    const curIdx = UI_SCALE_ORDER.indexOf(get().uiScale);
    const nextIdx = Math.max(
      0,
      Math.min(UI_SCALE_ORDER.length - 1, (curIdx === -1 ? 1 : curIdx) + delta),
    );
    const next = UI_SCALE_ORDER[nextIdx];
    if (next !== get().uiScale) {
      applyUiScale(next);
      set({ uiScale: next });
      writePrefsNow(get());
    }
  },

  resetUiScale: () => {
    applyUiScale("default");
    set({ uiScale: "default" });
    writePrefsNow(get());
  },

  setColorBlindSafe: (colorBlindSafe) => {
    set({ colorBlindSafe });
    writePrefsNow(get());
  },

  togglePublicationMode: () => {
    const next = !get().publicationMode;
    set({ publicationMode: next });
    get().addToast({
      kind: "info",
      title: next ? "Publication Mode enabled" : "Publication Mode disabled",
      description: next
        ? "Print-white vector layout with ≤10 unique cutters ready for SVG / 2× PNG export"
        : "Restored interactive workbench overlays",
    });
  },

  setDefaultPolymerase: (defaultPolymerase) => {
    set({ defaultPolymerase });
    writePrefsNow(get());
  },

  setPrimerHybridization: (next) => {
    set({ primerHybridization: sanitizePrimerHybridization(next) });
    writePrefsNow(get());
  },

  focusInspectorObject: (req) => {
    const tab: InspectorTab =
      req.kind === "feature"
        ? "features"
        : req.kind === "primer"
          ? "primers"
          : "enzymes";
    nextInspectorFocusSeq += 1;
    set({
      rightInspectorOpen: true,
      rightInspectorTab: tab,
      inspectorFocus: { ...req, seq: nextInspectorFocusSeq },
    });
    writePrefsNow(get());
  },

  clearInspectorFocus: () => {
    if (get().inspectorFocus !== null) {
      set({ inspectorFocus: null });
    }
  },

  setActiveEnzymes: (activeEnzymes) => {
    set({ activeEnzymes });
    schedulePersistDocs(get, set);
  },

  updateSequenceTracks: (patch) =>
    set((state) => ({
      sequenceTracks: { ...state.sequenceTracks, ...patch },
    })),

  setLeftSidebarOpen: (leftSidebarOpen) => {
    set({ leftSidebarOpen });
    writePrefsNow(get());
  },
  setRightInspectorOpen: (rightInspectorOpen) => {
    set({ rightInspectorOpen });
    writePrefsNow(get());
  },
  setLeftSidebarWidth: (width, persist = true) => {
    const clamped = clampNumber(width, 220, 440, DEFAULT_LEFT_SIDEBAR_WIDTH);
    set({ leftSidebarWidth: clamped });
    if (persist) writePrefsNow(get());
  },
  setRightInspectorWidth: (width, persist = true) => {
    const clamped = clampNumber(width, 280, 560, DEFAULT_RIGHT_INSPECTOR_WIDTH);
    set({ rightInspectorWidth: clamped });
    if (persist) writePrefsNow(get());
  },
  setTerminalHeight: (height, persist = true) => {
    const clamped = clampNumber(height, 140, 520, DEFAULT_TERMINAL_HEIGHT);
    set({ terminalHeight: clamped });
    if (persist) writePrefsNow(get());
  },
  setRightInspectorTab: (rightInspectorTab) => {
    set({ rightInspectorTab, rightInspectorOpen: true });
    writePrefsNow(get());
  },
  setSidebarTab: (sidebarTab) => {
    set({ sidebarTab, leftSidebarOpen: true });
    writePrefsNow(get());
  },
  setTerminalOpen: (terminalOpen) => set({ terminalOpen }),
  setCommandPaletteOpen: (commandPaletteOpen) => set({ commandPaletteOpen }),
  setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
  setMigrationWizardOpen: (migrationWizardOpen) => set({ migrationWizardOpen }),
  setLimsOpen: (limsOpen) =>
    set((state) => ({
      limsOpen,
      limsSelectedEntityId: limsOpen ? state.limsSelectedEntityId : null,
    })),
  openLimsEntity: (entityId) =>
    set({ limsOpen: true, limsSelectedEntityId: entityId }),
  setFindBarOpen: (findBarOpen) => set({ findBarOpen }),
  setNewConstructOpen: (newConstructOpen) => set({ newConstructOpen }),
  setQuickStartOpen: (quickStartOpen) => set({ quickStartOpen }),
  dismissQuickStart: () => {
    set({ quickStartOpen: false, quickStartDismissed: true });
    writePrefsNow(get());
  },
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  setScientificValidationOpen: (scientificValidationOpen) =>
    set({ scientificValidationOpen }),
  openGuide: (chapterId) =>
    set((state) => ({
      guideOpen: true,
      guideChapterId:
        chapterId !== undefined ? chapterId : state.guideChapterId,
    })),
  closeGuide: () => set({ guideOpen: false }),
  openWizard: (tab, subMode) =>
    set((state) => ({
      wizardState: {
        isOpen: true,
        tab: tab ?? state.wizardState.tab,
        initialSubMode: subMode,
      },
    })),
  closeWizard: () =>
    set((state) => ({
      wizardState: { ...state.wizardState, isOpen: false, initialSubMode: undefined },
    })),

  checkForUpdates: async (options) => {
    const silent = Boolean(options?.silent);
    const force = Boolean(options?.force);
    const state = get();
    if (isStrictOffline() || state.updateChecking) return state.updateInfo;
    if (!force) {
      if (
        !shouldAutoCheckForUpdates(
          {
            autoCheck: state.updateAutoCheck,
            lastCheckedAt: state.updateLastCheckedAt,
          },
          Date.now(),
        )
      ) {
        return state.updateInfo;
      }
    }

    set({ updateChecking: true, ...(silent ? {} : { updateError: null }) });
    try {
      const result = await checkForAppUpdates({ currentVersion: APP_VERSION });
      const now = Date.now();
      const currentState = get();
      saveStoredUpdateState({
        autoCheck: currentState.updateAutoCheck,
        lastCheckedAt: now,
        skippedVersion: currentState.updateSkippedVersion,
        cachedResult: result,
      });
      set({
        updateChecking: false,
        updateError: null,
        updateLastCheckedAt: now,
        updateInfo: result,
      });
      if (!silent) {
        if (result.updateAvailable) {
          get().addToast({
            kind: "info",
            title: `pStash v${result.latestVersion} is available`,
            description: result.downloadAssetName
              ? `Ready for ${formatPlatformLabel(result.platform)} (${result.downloadAssetName}).`
              : `You are currently running v${result.currentVersion}.`,
            action: {
              label: "Download",
              onClick: () => {
                void openReleaseDownload(result.downloadUrl);
              },
            },
            durationMs: 10000,
          });
        } else {
          get().addToast({
            kind: "success",
            title: "pStash is up to date",
            description: `Running latest v${result.currentVersion}.`,
          });
        }
      }
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set((prev) => ({
        updateChecking: false,
        updateError: silent ? prev.updateError : msg,
      }));
      if (!silent) {
        get().addToast({
          kind: "warning",
          title: "Update check failed",
          description: msg,
        });
      }
      return null;
    }
  },

  setUpdateAutoCheck: (enabled) => {
    set({ updateAutoCheck: enabled });
    const st = get();
    saveStoredUpdateState({
      autoCheck: enabled,
      lastCheckedAt: st.updateLastCheckedAt,
      skippedVersion: st.updateSkippedVersion,
      cachedResult: st.updateInfo,
    });
  },

  skipUpdateVersion: (version) => {
    set({ updateSkippedVersion: version });
    const st = get();
    saveStoredUpdateState({
      autoCheck: st.updateAutoCheck,
      lastCheckedAt: st.updateLastCheckedAt,
      skippedVersion: version,
      cachedResult: st.updateInfo,
    });
  },

  updateConstruct: (updated, summary = "Edit construct") => {
    const clean = sanitizeConstruct(updated);
    if (!clean) return;
    set((state) => {
      const prev = state.constructs.find((c) => c.id === clean.id);
      if (!prev) return state;

      // Detect substantive sequence/topology changes so stale "verified" badges are invalidated!
      const seqChanged =
        prev.sequence.toUpperCase() !== clean.sequence.toUpperCase() ||
        prev.topology !== clean.topology;

      let nextMeta = {
        ...clean.metadata,
        updatedAt: new Date().toISOString(),
      };
      if (seqChanged && nextMeta.inventory?.sequenceVerified && nextMeta.inventory.sequenceVerified !== "unverified") {
        nextMeta = {
          ...nextMeta,
          inventory: {
            ...nextMeta.inventory,
            sequenceVerified: "unverified",
          },
        };
      }

      const stamped: Construct = {
        ...clean,
        metadata: nextMeta,
      };
      const nextRev = (state.constructRevisions[prev.id] ?? 1) + 1;
      const clonedPrev = cloneConstruct(prev);
      const prevReportSnapshot = cloneVerificationReport(
        state.verificationReports[prev.id],
      );
      const nextUndo = trimHistoryToBudget([
        ...state.undoStack,
        {
          constructId: prev.id,
          previous: clonedPrev,
          previousVerificationReport: prevReportSnapshot,
          summary,
          approxBytes: estimateBytes(clonedPrev, prevReportSnapshot),
        },
      ]);
      const dirtyConstructIds = state.dirtyConstructIds.includes(clean.id)
        ? state.dirtyConstructIds
        : [...state.dirtyConstructIds, clean.id];

      // Invalidate bound verification reports & traces on substantive edits or explicit clearing
      const clearedVerification =
        prev.alignments.length > 0 &&
        clean.alignments.length === 0 &&
        nextMeta.inventory?.sequenceVerified === "unverified";
      let nextReports = state.verificationReports;
      let nextTraces = state.loadedTracesByConstruct;
      if (seqChanged || clearedVerification) {
        if (prev.id in state.verificationReports) {
          const { [prev.id]: _removedRep, ...restRep } = state.verificationReports;
          nextReports = restRep;
        }
        if (prev.id in state.loadedTracesByConstruct) {
          const { [prev.id]: _removedTr, ...restTr } = state.loadedTracesByConstruct;
          nextTraces = restTr;
        }
      }

      return {
        constructs: state.constructs.map((c) =>
          c.id === clean.id ? stamped : c,
        ),
        constructRevisions: {
          ...state.constructRevisions,
          [prev.id]: nextRev,
        },
        verificationReports: nextReports,
        loadedTracesByConstruct: nextTraces,
        undoStack: nextUndo,
        redoStack: [],
        dirtyConstructIds,
        ...(prev.id === state.activeConstructId && state.cursorBp !== null
          ? { cursorBp: Math.min(state.cursorBp, stamped.sequence.length) }
          : {}),
      };
    });
    schedulePersistDocs(get, set);
  },

  updateConstructIfRevision: (updated, expectedRevision, summary = "Edit construct") => {
    const state = get();
    const currentRev = state.constructRevisions[updated.id] ?? 1;
    if (currentRev !== expectedRevision) {
      state.addToast({
        kind: "warning",
        title: `Skipped stale update for ${updated.name}`,
        description: "The construct was edited while the background task was running.",
      });
      return false;
    }
    state.updateConstruct(updated, summary);
    return true;
  },

  renameConstruct: (id, newName) => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    const target = get().constructs.find((c) => c.id === id);
    if (!target || target.name === trimmed) return;
    get().updateConstruct({ ...target, name: trimmed }, `Rename to ${trimmed}`);
    get().addToast({
      kind: "success",
      title: `Renamed to ${trimmed}`,
    });
  },

  duplicateConstruct: (id) => {
    const state = get();
    const target = state.constructs.find((c) => c.id === id);
    if (!target) return null;
    const usedIds = new Set(state.constructs.map((c) => c.id));
    const copy = cloneConstruct(target);
    copy.id = allocateUniqueId(`${target.id}-copy`, usedIds);
    copy.name = `${target.name} (Copy)`;
    const now = new Date().toISOString();
    copy.metadata = {
      ...copy.metadata,
      createdAt: now,
      updatedAt: now,
    };
    state.addConstruct(copy, true);
    state.addToast({
      kind: "success",
      title: `Duplicated ${target.name}`,
      description: `Opened ${copy.name}`,
    });
    return copy;
  },

  toggleTopology: (id) => {
    const target = get().constructs.find((c) => c.id === id);
    if (!target) return;
    if (target.moleculeType === "protein") return;
    const nextTopology: Construct["topology"] =
      target.topology === "circular" ? "linear" : "circular";
    get().updateConstruct(
      { ...target, topology: nextTopology },
      `Convert ${target.name} to ${nextTopology}`,
    );
    get().addToast({
      kind: "info",
      title: `Converted ${target.name} to ${nextTopology}`,
    });
  },

  addConstruct: (construct, openTab = true) => {
    const clean = sanitizeConstruct(construct);
    if (!clean) return;
    set((state) => {
      const existingIdx = state.constructs.findIndex(
        (c) => c.id === clean.id,
      );
      const constructs =
        existingIdx >= 0
          ? state.constructs.map((c, i) => (i === existingIdx ? clean : c))
          : [clean, ...state.constructs];
      const openTabIds =
        openTab && !state.openTabIds.includes(clean.id)
          ? [...state.openTabIds, clean.id]
          : state.openTabIds;
      const nextRev = (state.constructRevisions[clean.id] ?? 0) + 1;
      return {
        constructs,
        constructRevisions: {
          ...state.constructRevisions,
          [clean.id]: nextRev,
        },
        openTabIds,
        ...(openTab
          ? {
              activeConstructId: clean.id,
              selection: null,
              cursorBp: null,
              selectedFeatureId: null,
            }
          : {}),
      };
    });
    schedulePersistDocs(get, set);
  },

  addConstructsBatch: (newConstructs, primers = []) => {
    if (newConstructs.length === 0) return;
    set((state) => {
      // Reserve IDs incrementally across the ENTIRE batch so two incoming constructs
      // with identical IDs NEVER collide or overwrite each other!
      const usedIds = new Set(state.constructs.map((c) => c.id));
      const uniqueNew: Construct[] = [];
      const nextRevs = { ...state.constructRevisions };

      for (const rawC of newConstructs) {
        const clean = sanitizeConstruct(rawC);
        if (!clean) continue;
        clean.id = allocateUniqueId(clean.id, usedIds);
        uniqueNew.push(clean);
        nextRevs[clean.id] = 1;
      }

      if (uniqueNew.length === 0) return state;

      const first = uniqueNew[0];
      const openTabIds = state.openTabIds.includes(first.id)
        ? state.openTabIds
        : [...state.openTabIds, first.id];

      // Deduplicate incoming primers into global oligo library
      const existingSeqs = new Set(
        state.oligos.map((o) => o.sequence.toUpperCase()),
      );
      const addedOligos: Primer[] = [];
      for (const p of primers) {
        const up = p.sequence.toUpperCase();
        if (!existingSeqs.has(up)) {
          existingSeqs.add(up);
          addedOligos.push(p);
        }
      }

      return {
        constructs: [...uniqueNew, ...state.constructs],
        constructRevisions: nextRevs,
        openTabIds,
        activeConstructId: first.id,
        oligos: [...addedOligos, ...state.oligos],
      };
    });
    schedulePersistDocs(get, set);
  },

  createNewConstruct: (partial) => {
    const count = get().constructs.length + 1;
    const cleaned = partial?.sequence ? cleanPastedDna(partial.sequence, true) : null;
    const seq =
      (cleaned && cleaned.sequence.length > 0 ? cleaned.sequence : "") ||
      "ATGCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGTAA";
    const created = createBaseConstruct({
      name:
        partial?.name?.trim() ||
        cleaned?.extractedName ||
        `Untitled Construct ${count}`,
      sequence: seq,
      topology: partial?.topology ?? "circular",
      moleculeType: "dsDNA",
      description: "Created in pStash workbench",
      tags: ["custom"],
    });
    get().addConstruct(created, true);
    get().addToast({
      kind: "success",
      title: `Created ${created.name}`,
      description: `${created.sequence.length.toLocaleString()} bp · ${created.topology}`,
    });
    return created;
  },

  deleteConstruct: (id) => {
    const stateBefore = get();
    const target = stateBefore.constructs.find((c) => c.id === id);
    if (!target) return;
    const targetSnapshot = cloneConstruct(target);
    const wasInTabs = stateBefore.openTabIds.includes(id);

    set((state) => {
      const constructs = state.constructs.filter((c) => c.id !== id);
      const openTabIds = state.openTabIds.filter((tid) => tid !== id);
      let activeConstructId = state.activeConstructId;
      if (activeConstructId === id) {
        activeConstructId = openTabIds[0] ?? constructs[0]?.id ?? null;
        if (activeConstructId && !openTabIds.includes(activeConstructId)) {
          openTabIds.push(activeConstructId);
        }
      }
      // Prune orphaned history & verification entries so Undo is never blocked by deleted constructs!
      const undoStack = state.undoStack.filter((e) => e.constructId !== id);
      const redoStack = state.redoStack.filter((e) => e.constructId !== id);
      const dirtyConstructIds = state.dirtyConstructIds.filter((d) => d !== id);
      const { [id]: _removedRep, ...verificationReports } = state.verificationReports;
      const { [id]: _removedGel, ...gelVerifications } = state.gelVerifications;
      const { [id]: _removedTr, ...loadedTracesByConstruct } =
        state.loadedTracesByConstruct;
      const { [id]: _removedRev, ...constructRevisions } = state.constructRevisions;
      const { [id]: _removedDisk, ...diskSourcesByConstructId } =
        state.diskSourcesByConstructId;

      return {
        constructs,
        constructRevisions,
        openTabIds,
        activeConstructId,
        undoStack,
        redoStack,
        dirtyConstructIds,
        verificationReports,
        gelVerifications,
        loadedTracesByConstruct,
        diskSourcesByConstructId,
        selection: null,
        cursorBp: null,
        selectedFeatureId: null,
      };
    });

    get().addToast({
      kind: "info",
      title: `Deleted ${target.name}`,
      durationMs: 6500,
      action: {
        label: "Undo",
        onClick: () => {
          get().addConstruct(targetSnapshot, wasInTabs);
          get().addToast({
            kind: "success",
            title: `Restored ${targetSnapshot.name}`,
          });
        },
      },
    });
    schedulePersistDocs(get, set);
  },

  rotateActiveOrigin: (newOrigin0) => {
    const state = get();
    const active = state.constructs.find((c) => c.id === state.activeConstructId);
    if (!active) return;
    if (active.topology !== "circular") {
      state.addToast({
        kind: "warning",
        title: "Origin rotation requires a circular construct",
      });
      return;
    }
    const len = active.sequence.length;
    if (len === 0) return;
    const norm = ((Math.floor(newOrigin0) % len) + len) % len;
    if (norm === 0) {
      state.addToast({ kind: "info", title: "Origin is already at bp 1" });
      return;
    }
    const rotated = rotateOrigin(active, norm);
    state.updateConstruct(rotated, `Set origin to bp ${norm + 1}`);
    set({ selection: null, cursorBp: null, selectedFeatureId: null });
    state.addToast({
      kind: "success",
      title: `Rotated origin to bp ${(norm + 1).toLocaleString()}`,
      description: `${active.name} now starts at previous bp ${(norm + 1).toLocaleString()}`,
    });
  },

  flipActiveConstruct: () => {
    const state = get();
    const active = state.constructs.find((c) => c.id === state.activeConstructId);
    if (!active) return;
    const flipped = reverseComplementConstruct(active);
    state.updateConstruct(flipped, "Flip construct (5'↔3' reverse complement)");
    set({ selection: null, cursorBp: null, selectedFeatureId: null });
    state.addToast({
      kind: "success",
      title: `Flipped ${active.name}`,
      description: "Reverse-complemented sequence, features, primers & annotations",
    });
  },

  editActiveSequence: (mode, start, end, rawSeq = "", options) => {
    const state = get();
    const active = state.constructs.find((c) => c.id === state.activeConstructId);
    if (!active) return;

    if (active.moleculeType === "protein") {
      state.addToast({
        kind: "warning",
        title: "Protein sequence edits are not supported directly",
        description: "Edit the coding DNA sequence instead or update features/annotations.",
      });
      return;
    }

    const cleaned = cleanSequenceForMolecule(rawSeq, active.moleculeType);
    const len = active.sequence.length;
    const isCircular = active.topology === "circular";
    const normStart = Math.max(0, Math.min(len, Math.floor(start)));
    const normEnd = Math.max(0, Math.min(len, Math.floor(end)));
    const wraps = isCircular && normStart > normEnd;
    const deletedLen = wraps
      ? len - normStart + normEnd
      : Math.max(0, normEnd - normStart);

    if (!isCircular && normStart > normEnd && (mode === "delete" || mode === "replace")) {
      state.addToast({
        kind: "error",
        title: "Invalid linear selection",
        description: "Origin-wrapping edits require a circular construct.",
      });
      return;
    }

    let impactDangerTitle: string | null = null;
    let impactDangerDesc: string | null = null;
    if (options?.warnOnCdsImpact) {
      try {
        const impactEnd = mode === "insert" ? normStart : normEnd;
        const impactSeq = mode === "delete" ? "" : cleaned;
        const report = checkEditCdsImpact(active, normStart, impactEnd, impactSeq);
        if (report.severity === "danger" && report.affectedFeatures.length > 0) {
          const flagged = report.affectedFeatures.filter(
            (f) => f.frameshift || f.introducesPrematureStop,
          );
          const names = (flagged.length > 0 ? flagged : report.affectedFeatures)
            .map((f) => f.featureName)
            .slice(0, 3)
            .join(", ");
          const first = (flagged[0] ?? report.affectedFeatures[0])!;
          impactDangerTitle = `CDS impact in ${names}`;
          impactDangerDesc = `${first.summary} · Press Cmd/Ctrl+Z to undo.`;
        }
      } catch {
        // Ignore impact check failures on edge ranges
      }
    }

    let updated: Construct;
    let summary: string;
    let nextSelection: BaseSelection | null = null;
    let nextCaret: number | null = null;
    const unit = active.moleculeType === "RNA" ? "nt" : "bp";

    try {
      if (mode === "delete") {
        if (deletedLen <= 0) return;
        updated = deleteRange(active, normStart, normEnd);
        summary = wraps
          ? `Delete ${deletedLen} ${unit} across origin (${normStart + 1}..${normEnd})`
          : `Delete ${deletedLen} ${unit} (${normStart + 1}..${normEnd})`;
        nextSelection = null;
        nextCaret = wraps ? 0 : Math.min(updated.sequence.length, normStart);
      } else if (mode === "insert") {
        if (!cleaned) return;
        updated = insertSequence(active, normStart, cleaned);
        summary = `Insert ${cleaned.length} ${unit} at ${unit} ${normStart + 1}`;
        nextCaret = Math.min(updated.sequence.length, normStart + cleaned.length);
        nextSelection = options?.preserveCaret
          ? null
          : {
              start: normStart,
              end: nextCaret,
              wrapsOrigin: false,
            };
      } else {
        if (deletedLen <= 0 && !cleaned) return;
        updated = replaceRange(active, normStart, normEnd, cleaned);
        summary = wraps
          ? `Replace ${deletedLen} ${unit} across origin with ${cleaned.length} ${unit}`
          : `Replace ${deletedLen} ${unit} with ${cleaned.length} ${unit} at ${unit} ${normStart + 1}`;
        const insertAt = wraps
          ? Math.max(0, Math.min(updated.sequence.length, normStart - normEnd))
          : Math.min(normStart, updated.sequence.length);
        nextCaret = Math.min(updated.sequence.length, insertAt + cleaned.length);
        if (!options?.preserveCaret && cleaned.length > 0 && updated.sequence.length > 0) {
          const selStart = wraps
            ? Math.max(0, Math.min(updated.sequence.length - 1, normStart - normEnd))
            : Math.min(normStart, updated.sequence.length);
          const selEnd = Math.min(updated.sequence.length, selStart + cleaned.length);
          nextSelection = { start: selStart, end: selEnd, wrapsOrigin: false };
        } else {
          nextSelection = null;
        }
      }

      if (
        (mode === "insert" || mode === "replace") &&
        cleaned.length > 0 &&
        options?.carriedFeatures &&
        options.carriedFeatures.length > 0
      ) {
        const insertAt =
          mode === "insert"
            ? normStart
            : wraps
              ? Math.max(0, normStart - normEnd)
              : normStart;
        const remapped = remapClipboardFeaturesForInsert(
          options.carriedFeatures,
          cleaned.length,
          insertAt,
          Boolean(options.pasteAsRevComp),
        );
        if (remapped.length > 0) {
          updated = {
            ...updated,
            features: [...updated.features, ...remapped],
          };
          summary = `${summary} (+${remapped.length} feature${remapped.length === 1 ? "" : "s"})`;
        }
      }
    } catch (err) {
      state.addToast({
        kind: "error",
        title: "Sequence edit failed",
        description: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    state.updateConstruct(updated, summary);
    set({
      selection: nextSelection,
      selectedFeatureId: null,
      ...(options?.preserveCaret ? { cursorBp: nextCaret } : {}),
    });

    if (impactDangerTitle && impactDangerDesc) {
      state.addToast({
        kind: "warning",
        title: impactDangerTitle,
        description: impactDangerDesc,
        durationMs: 4500,
      });
    } else if (!options?.silentToast) {
      state.addToast({
        kind: "success",
        title: summary,
        description: `${updated.sequence.length.toLocaleString()} ${unit} total`,
      });
    }
  },

  copyActiveSelection: async (options) => {
    const state = get();
    const active = state.constructs.find((c) => c.id === state.activeConstructId);
    if (!active || !state.selection) return false;
    if (active.moleculeType === "protein") {
      const s = Math.max(0, Math.min(active.sequence.length, state.selection.start));
      const e = Math.max(s, Math.min(active.sequence.length, state.selection.end));
      const slice = active.sequence.slice(s, e);
      if (!slice) return false;
      setSequenceClipboardSnapshot(null);
      return state.copyToClipboard(slice, `${slice.length} aa`);
    }

    const revComp = Boolean(options?.revComp);
    const snapshot = extractSliceWithFeatures(active, state.selection, { revComp });
    if (!snapshot) return false;
    setSequenceClipboardSnapshot(snapshot);

    const unit = active.moleculeType === "RNA" ? "nt" : "bp";
    const featSuffix =
      snapshot.features.length > 0
        ? ` (+${snapshot.features.length} feature${snapshot.features.length === 1 ? "" : "s"})`
        : "";
    const verb = options?.cut ? "cut" : revComp ? "RevComp" : "";
    const labelParts = [`${snapshot.sequence.length} ${unit}`, verb].filter(Boolean).join(" ");
    const copied = await state.copyToClipboard(snapshot.sequence, `${labelParts}${featSuffix}`);

    if (options?.cut) {
      const latest = get();
      if (latest.activeConstructId === active.id && latest.directEditMode && latest.selection) {
        latest.editActiveSequence("delete", latest.selection.start, latest.selection.end, "", {
          silentToast: copied,
          warnOnCdsImpact: true,
          preserveCaret: true,
        });
      }
    }
    return copied;
  },

  pasteIntoActiveConstruct: async (options) => {
    const state = get();
    const active = state.constructs.find((c) => c.id === state.activeConstructId);
    if (!active || !state.directEditMode || active.moleculeType === "protein") {
      return false;
    }

    let rawText = options?.rawTextOverride ?? "";
    if (!rawText && typeof navigator !== "undefined" && navigator.clipboard?.readText) {
      try {
        rawText = await navigator.clipboard.readText();
      } catch {
        rawText = "";
      }
    }
    const snapshot = getSequenceClipboardSnapshot();
    if (!rawText && snapshot?.sequence) {
      rawText = snapshot.sequence;
    }

    const hasMatchedFeatures =
      Boolean(snapshot && snapshot.features.length > 0) &&
      matchesClipboardSequence(snapshot, rawText, active.moleculeType);

    let cleaned = cleanSequenceForMolecule(rawText, active.moleculeType);
    if (!cleaned) {
      state.addToast({
        kind: "warning",
        title: "Nothing to paste",
        description: "Clipboard does not contain valid DNA/RNA bases.",
      });
      return false;
    }

    const pasteAsRevComp = Boolean(options?.revComp);
    if (pasteAsRevComp) {
      cleaned = reverseComplement(cleaned, active.moleculeType === "RNA");
    }

    const carriedFeatures = hasMatchedFeatures && snapshot ? snapshot.features : undefined;
    if (state.selection) {
      state.editActiveSequence("replace", state.selection.start, state.selection.end, cleaned, {
        carriedFeatures,
        pasteAsRevComp,
        warnOnCdsImpact: true,
        preserveCaret: true,
      });
    } else {
      const insertAt = Math.max(0, Math.min(active.sequence.length, state.cursorBp ?? 0));
      state.editActiveSequence("insert", insertAt, insertAt, cleaned, {
        carriedFeatures,
        pasteAsRevComp,
        warnOnCdsImpact: true,
        preserveCaret: true,
      });
    }

    const nextCaret = get().cursorBp;
    const updatedActive = get().constructs.find((c) => c.id === active.id);
    if (typeof nextCaret === "number" && updatedActive && updatedActive.sequence.length > 0) {
      get().requestScrollToBp(Math.max(0, Math.min(updatedActive.sequence.length - 1, nextCaret)));
    }
    return true;
  },

  saveActiveConstruct: async () => {
    const state = get();
    const active = state.constructs.find((c) => c.id === state.activeConstructId);
    if (!active) return false;

    const invokeFn = getTauriInvoke();
    if (invokeFn && state.vaultFolderPath) {
      return state.saveConstructToVault(active.id, invokeFn);
    }

    cancelScheduledDocSave();
    const res = writeDocsNow(get());
    if (!res.ok) {
      set({ persistenceStatus: "failed", persistenceError: res.error });
      return false;
    }
    set({
      persistenceStatus: "saved",
      persistenceError: null,
      dirtyConstructIds: [],
    });

    state.addToast({
      kind: "success",
      title: `Saved ${active.name} in local workspace`,
      description: `${active.sequence.length.toLocaleString()} ${active.moleculeType === "protein" ? "aa" : "bp"} · Persisted locally`,
      action: {
        label: "Export .pstash.json",
        onClick: () => get().exportConstruct(active, "pstash"),
      },
    });
    return true;
  },

  undo: () => {
    applyHistoryTransition("undo", get, set);
  },

  redo: () => {
    applyHistoryTransition("redo", get, set);
  },

  addPrimerToActive: (primer) => {
    const state = get();
    const active = state.constructs.find(
      (c) => c.id === state.activeConstructId,
    );
    if (!active) return;
    const updated: Construct = {
      ...active,
      primers: [...active.primers, primer],
    };
    state.updateConstruct(updated, `Add primer ${primer.name}`);
    state.addOligo(primer);
  },

  addOligo: (oligo) => {
    set((state) => {
      if (
        state.oligos.some(
          (o) =>
            o.id === oligo.id ||
            (o.name === oligo.name &&
              o.sequence.toUpperCase() === oligo.sequence.toUpperCase()),
        )
      ) {
        return state;
      }
      return { oligos: [oligo, ...state.oligos] };
    });
    schedulePersistDocs(get, set);
  },

  deleteOligo: (id) => {
    const deleted = get().oligos.find((o) => o.id === id);
    if (!deleted) return;
    set((state) => ({
      oligos: state.oligos.filter((o) => o.id !== id),
    }));
    get().addToast({
      kind: "info",
      title: `Deleted oligo ${deleted.name}`,
      durationMs: 6500,
      action: {
        label: "Undo",
        onClick: () => {
          get().addOligo(deleted);
          get().addToast({ kind: "success", title: `Restored ${deleted.name}` });
        },
      },
    });
    schedulePersistDocs(get, set);
  },

  addCustomFeature: (feature) => {
    set((state) => ({
      customFeatures: [feature, ...state.customFeatures],
    }));
    schedulePersistDocs(get, set);
  },

  deleteCustomFeature: (id) => {
    const deleted = get().customFeatures.find((f) => f.id === id);
    if (!deleted) return;
    set((state) => ({
      customFeatures: state.customFeatures.filter((f) => f.id !== id),
    }));
    get().addToast({
      kind: "info",
      title: `Removed custom feature ${deleted.name}`,
      durationMs: 6500,
      action: {
        label: "Undo",
        onClick: () => get().addCustomFeature(deleted),
      },
    });
    schedulePersistDocs(get, set);
  },

  addCustomEnzymeSet: (enzSet) => {
    set((state) => ({
      customEnzymeSets: [enzSet, ...state.customEnzymeSets],
    }));
    schedulePersistDocs(get, set);
  },

  deleteCustomEnzymeSet: (id) => {
    const deleted = get().customEnzymeSets.find((s) => s.id === id);
    if (!deleted) return;
    set((state) => ({
      customEnzymeSets: state.customEnzymeSets.filter((s) => s.id !== id),
    }));
    get().addToast({
      kind: "info",
      title: `Removed enzyme set ${deleted.name}`,
      durationMs: 6500,
      action: {
        label: "Undo",
        onClick: () => get().addCustomEnzymeSet(deleted),
      },
    });
    schedulePersistDocs(get, set);
  },

  selectNote: (id) => {
    set({ activeNoteId: id });
    schedulePersistDocs(get, set);
  },

  createNote: () => {
    const active = get().constructs.find(
      (c) => c.id === get().activeConstructId,
    );
    const id = `note-${Date.now()}`;
    const note: LabNote = {
      id,
      title: active ? `${active.name} Experiment Notes` : "New Lab Note",
      content: active
        ? `# ${active.name} Notes\n\nWorking with [[@${active.name}]] (${active.sequence.length.toLocaleString()} bp).\n\n## Observations\n- [ ] \n`
        : "# Experiment Log\n\nLink constructs with `[[@ConstructName]]`.\n",
      tags: active ? [active.name] : ["notes"],
      updatedAt: new Date().toISOString(),
      linkedConstructNames: active ? [active.name] : [],
    };
    set((state) => ({
      notes: [note, ...state.notes],
      activeNoteId: note.id,
      dirtyNoteIds: state.dirtyNoteIds.includes(note.id)
        ? state.dirtyNoteIds
        : [...state.dirtyNoteIds, note.id],
      sidebarTab: "notes",
      leftSidebarOpen: true,
    }));
    schedulePersistDocs(get, set);
    schedulePersistNoteToVault(note, get, set);
  },

  createNoteWithContent: (title, content, tags = ["ai-triage"]) => {
    const id = `note-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
    const note: LabNote = {
      id,
      title: title.trim() || "Lab Note",
      content,
      tags,
      updatedAt: new Date().toISOString(),
      linkedConstructNames: extractWikilinks(content),
    };
    set((state) => ({
      notes: [note, ...state.notes],
      activeNoteId: id,
      dirtyNoteIds: state.dirtyNoteIds.includes(id)
        ? state.dirtyNoteIds
        : [...state.dirtyNoteIds, id],
      sidebarTab: "notes",
      leftSidebarOpen: true,
    }));
    schedulePersistDocs(get, set);
    schedulePersistNoteToVault(note, get, set);
    return note;
  },

  proposeBioEdit: (proposal, openReview = true) => {
    set((state) => ({
      bioProposals: [proposal, ...state.bioProposals.filter((p) => p.id !== proposal.id)].slice(0, 20),
      activeProposalId: openReview ? proposal.id : state.activeProposalId,
    }));
    get().addToast({
      kind: proposal.verification.verdict === "failed" ? "warning" : "info",
      title: `Bio-Diff Ready: ${proposal.title}`,
      description: `Bio-Compiler: ${proposal.verification.verdict.toUpperCase()} (${proposal.verification.summaryBadges.join(" · ") || "review diff"})`,
    });
  },

  setActiveProposalId: (activeProposalId) => set({ activeProposalId }),

  acceptBioProposal: (id) => {
    const proposal = get().bioProposals.find((p) => p.id === id);
    if (!proposal) return;
    const clean = sanitizeConstruct(proposal.afterConstruct);
    if (!clean) return;
    const exists =
      proposal.targetConstructId &&
      get().constructs.some((c) => c.id === proposal.targetConstructId);
    if (exists) {
      get().updateConstruct(clean, `AI Proposal: ${proposal.title}`);
    } else {
      get().addConstruct(clean, true);
    }
    if (proposal.primerOrders && proposal.primerOrders.length > 0) {
      const existingSeqs = new Set(get().oligos.map((o) => o.sequence.toUpperCase()));
      for (const order of proposal.primerOrders) {
        if (!existingSeqs.has(order.sequence.toUpperCase())) {
          get().addOligo({
            id: `oligo-ai-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
            name: order.name,
            sequence: order.sequence,
            start: 0,
            end: order.sequence.length,
            strand: 1,
            tm: order.tm,
            gcPercent: order.gcPercent,
            notes: `Added from ${proposal.title}`,
          });
        }
      }
    }
    set((state) => ({
      bioProposals: state.bioProposals.filter((p) => p.id !== id),
      activeProposalId: state.activeProposalId === id ? null : state.activeProposalId,
    }));
    get().addToast({
      kind: "success",
      title: `Applied: ${proposal.title}`,
      description: exists ? "Updated active construct (Undo available)" : `Added ${clean.name} to vault`,
    });
  },

  forkBioProposal: (id) => {
    const proposal = get().bioProposals.find((p) => p.id === id);
    if (!proposal) return;
    const forked: Construct = {
      ...cloneConstruct(proposal.afterConstruct),
      id: `construct-fork-${Date.now().toString(36)}`,
      name: `${proposal.afterConstruct.name}_proposed`,
      metadata: {
        ...proposal.afterConstruct.metadata,
        updatedAt: new Date().toISOString(),
      },
    };
    get().addConstruct(forked, true);
    set((state) => ({
      bioProposals: state.bioProposals.filter((p) => p.id !== id),
      activeProposalId: state.activeProposalId === id ? null : state.activeProposalId,
    }));
    get().addToast({
      kind: "success",
      title: `Forked as ${forked.name}`,
      description: "Original construct left untouched.",
    });
  },

  rejectBioProposal: (id) => {
    set((state) => ({
      bioProposals: state.bioProposals.filter((p) => p.id !== id),
      activeProposalId: state.activeProposalId === id ? null : state.activeProposalId,
    }));
  },

  addCanvasCallout: (callout) => {
    set((state) => ({
      canvasCallouts: [callout, ...state.canvasCallouts.filter((c) => c.id !== callout.id)].slice(0, 30),
    }));
  },

  dismissCanvasCallout: (id) => {
    set((state) => ({
      canvasCallouts: state.canvasCallouts.filter((c) => c.id !== id),
    }));
  },

  clearCanvasCallouts: (constructId) => {
    set((state) => ({
      canvasCallouts: constructId
        ? state.canvasCallouts.filter((c) => c.constructId !== constructId)
        : [],
    }));
  },

  setAiSidebarOpen: (aiSidebarOpen) => set({ aiSidebarOpen }),
  setInlineAiOpen: (inlineAiOpen) => set({ inlineAiOpen }),
  setAiComposerOpen: (aiComposerOpen) => set({ aiComposerOpen }),
  setWetLabTriageOpen: (wetLabTriageOpen) => set({ wetLabTriageOpen }),
  openBioTools: (tab = "databases") => set({ bioToolsOpen: true, bioToolsTab: tab }),
  closeBioTools: () => set({ bioToolsOpen: false }),
  openWetLabStudio: (tab = "editing") => set({ wetLabStudioOpen: true, wetLabStudioTab: tab }),
  closeWetLabStudio: () => set({ wetLabStudioOpen: false }),
  setCampaignBoardOpen: (campaignBoardOpen) => set({ campaignBoardOpen }),
  setOrderPlannerOpen: (orderPlannerOpen) => set({ orderPlannerOpen }),
  setCollabModalOpen: (collabModalOpen) => set({ collabModalOpen }),

  setAiProviderConfig: (patch) => {
    const current = get().aiProviderConfig;
    const next = { ...current, ...patch };
    // A key belongs to one provider. Never carry it over to another one.
    if (next.mode !== current.mode) {
      next.apiKey = patch.apiKey ?? "";
      next.persistApiKeyLocally = patch.persistApiKeyLocally ?? false;
    }
    set({ aiProviderConfig: next });
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage.setItem("pstash.ai.key.v1", next.apiKey);
        window.sessionStorage.setItem("pstash.ai.key-mode.v1", next.mode);
        window.localStorage.setItem(
          "pstash.ai.config.v1",
          JSON.stringify({
            ...next,
            apiKey: next.persistApiKeyLocally ? next.apiKey : "",
          }),
        );
      }
    } catch {
      // ignore
    }
  },

  setNotionConfig: (patch) => {
    const next = { ...get().notionConfig, ...patch };
    set({ notionConfig: next });
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage.setItem("pstash.notion.token.v1", next.token);
        window.localStorage.setItem(
          "pstash.notion.config.v1",
          JSON.stringify({ ...next, token: "" }),
        );
      }
    } catch {
      // ignore
    }
  },

  setGoogleConfig: (patch) => {
    const next = { ...get().googleConfig, ...patch };
    set({ googleConfig: next });
    try {
      if (typeof window !== "undefined") {
        window.sessionStorage.setItem("pstash.google.token.v1", next.accessToken);
        window.localStorage.setItem(
          "pstash.google.config.v1",
          JSON.stringify({ ...next, accessToken: "", refreshToken: undefined }),
        );
      }
    } catch {
      // ignore
    }
  },

  appendAiChatMessage: (msg) =>
    set((state) => ({
      aiChatMessages: [...state.aiChatMessages, msg].slice(-60),
    })),

  clearAiChat: () => set({ aiChatMessages: [] }),

  updateNote: (updated) => {
    const enriched: LabNote = {
      ...updated,
      updatedAt: new Date().toISOString(),
      linkedConstructNames: extractWikilinks(updated.content),
    };
    set((state) => ({
      notes: state.notes.map((n) => (n.id === enriched.id ? enriched : n)),
      dirtyNoteIds: state.dirtyNoteIds.includes(enriched.id)
        ? state.dirtyNoteIds
        : [...state.dirtyNoteIds, enriched.id],
    }));
    schedulePersistDocs(get, set);
    schedulePersistNoteToVault(enriched, get, set);
  },

  deleteNote: (id) => {
    const deleted = get().notes.find((n) => n.id === id);
    if (!deleted) return;
    const prevTimer = noteDiskTimers.get(id);
    if (prevTimer) {
      clearTimeout(prevTimer);
      noteDiskTimers.delete(id);
    }
    pendingNoteWrites.delete(id);
    set((state) => {
      const notes = state.notes.filter((n) => n.id !== id);
      const activeNoteId =
        state.activeNoteId === id ? (notes[0]?.id ?? null) : state.activeNoteId;
      return {
        notes,
        activeNoteId,
        dirtyNoteIds: state.dirtyNoteIds.filter((nid) => nid !== id),
      };
    });
    get().addToast({
      kind: "info",
      title: `Deleted note "${deleted.title || "Untitled"}"`,
      durationMs: 6500,
      action: {
        label: "Undo",
        onClick: () => {
          set((state) => ({
            notes: [deleted, ...state.notes],
            activeNoteId: deleted.id,
            dirtyNoteIds: state.dirtyNoteIds.includes(deleted.id)
              ? state.dirtyNoteIds
              : [...state.dirtyNoteIds, deleted.id],
          }));
          schedulePersistDocs(get, set);
          schedulePersistNoteToVault(deleted, get, set);
        },
      },
    });
    schedulePersistDocs(get, set);
  },

  appendToTodaysNote: (sectionMarkdown, linkedConstructName, switchToNotebook = false) => {
    const now = new Date();
    const yyyy = now.getFullYear();
    const mm = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const hh = String(now.getHours()).padStart(2, "0");
    const min = String(now.getMinutes()).padStart(2, "0");
    const todayStr = `${yyyy}-${mm}-${dd}`;
    const todayTitle = `${todayStr} — Lab Notebook`;
    const todayId = `note-daily-${todayStr}`;
    const nowIso = now.toISOString();
    const timeTag = `${hh}:${min}`;

    const trimmedSection = sectionMarkdown.trim();
    const formattedSection = /^#{2,3}\s+/.test(trimmedSection)
      ? /^#{2,3}\s+\[\d{2}:\d{2}\]/.test(trimmedSection)
        ? trimmedSection
        : trimmedSection.replace(/^(#{2,3})\s+/, `$1 [${timeTag}] `)
      : `### [${timeTag}] Lab Entry\n\n${trimmedSection}`;

    const state = get();
    const existing = state.notes.find(
      (n) =>
        n.id === todayId ||
        n.title.trim().toLowerCase() === todayTitle.toLowerCase(),
    );

    let targetNote: LabNote;
    let nextNotes: LabNote[];

    if (existing) {
      const baseBody = existing.content.trimEnd();
      const nextContent = baseBody
        ? `${baseBody}\n\n---\n\n${formattedSection}\n`
        : `# ${existing.title}\n\n${formattedSection}\n`;
      const links = extractWikilinks(nextContent);
      if (
        linkedConstructName &&
        !links.some((l) => l.toLowerCase() === linkedConstructName.toLowerCase())
      ) {
        links.push(linkedConstructName);
      }
      targetNote = {
        ...existing,
        content: nextContent,
        updatedAt: nowIso,
        linkedConstructNames: links,
      };
      nextNotes = state.notes.map((n) => (n.id === existing.id ? targetNote : n));
    } else {
      const nextContent = `# ${todayTitle}\n\n${formattedSection}\n`;
      const links = extractWikilinks(nextContent);
      if (
        linkedConstructName &&
        !links.some((l) => l.toLowerCase() === linkedConstructName.toLowerCase())
      ) {
        links.push(linkedConstructName);
      }
      targetNote = {
        id: todayId,
        title: todayTitle,
        content: nextContent,
        tags: ["daily-log", todayStr],
        updatedAt: nowIso,
        linkedConstructNames: links,
      };
      nextNotes = [targetNote, ...state.notes];
    }

    set((prev) => ({
      notes: nextNotes,
      activeNoteId: targetNote.id,
      dirtyNoteIds: prev.dirtyNoteIds.includes(targetNote.id)
        ? prev.dirtyNoteIds
        : [...prev.dirtyNoteIds, targetNote.id],
      ...(switchToNotebook ? { viewMode: "notebook" as ViewMode } : {}),
    }));

    if (switchToNotebook) {
      writePrefsNow(get());
    }
    schedulePersistDocs(get, set);
    schedulePersistNoteToVault(targetNote, get, set);

    get().addToast({
      kind: "success",
      title: `Logged to ${todayTitle}`,
      description: linkedConstructName
        ? `Linked [[@${linkedConstructName}]] at ${timeTag}`
        : `Appended timestamped entry at ${timeTag}`,
      ...(!switchToNotebook
        ? {
            action: {
              label: "Open Notebook",
              onClick: () => get().setViewMode("notebook"),
            },
          }
        : {}),
    });

    return targetNote;
  },

  saveBenchGelAsset: async (file, invokeOpt) => {
    const rawName = (file.name || "bench-gel.png").trim();
    const extMatch = /\.([a-zA-Z0-9]+)$/.exec(rawName);
    const rawExt = extMatch ? extMatch[1].toLowerCase() : "";
    const mimeRaw = (file.type || "").toLowerCase();

    let canonicalExt: "png" | "jpg" | "webp" | null = null;
    if (rawExt === "png" || mimeRaw === "image/png") canonicalExt = "png";
    else if (rawExt === "jpg" || rawExt === "jpeg" || mimeRaw === "image/jpeg") canonicalExt = "jpg";
    else if (rawExt === "webp" || mimeRaw === "image/webp") canonicalExt = "webp";

    if (!canonicalExt) {
      throw new Error("Unsupported bench gel image format. Use .png, .jpg, or .webp.");
    }

    const mimeType =
      canonicalExt === "png"
        ? "image/png"
        : canonicalExt === "webp"
          ? "image/webp"
          : "image/jpeg";

    const vaultFolderPath = get().vaultFolderPath;
    const invokeFn = resolveVaultInvoke(invokeOpt);

    if (vaultFolderPath && invokeFn) {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      if (bytes.byteLength > 12 * 1024 * 1024) {
        throw new Error("Bench gel image exceeds 12 MiB vault asset limit.");
      }
      const stemRaw = rawName.replace(/\.[^.]+$/, "");
      const safeStem = sanitizeFileName(stemRaw).slice(0, 48) || "bench-gel";
      const fileName = `${Date.now()}-${safeStem}.${canonicalExt}`;
      const relPath = `notes/assets/${fileName}`;
      const absPath = `${vaultFolderPath.replace(/[/\\]+$/, "")}/${relPath}`;
      await invokeFn("vault_write_file", {
        path: absPath,
        bytesBase64: bytesToBase64(bytes),
      });
      return relPath;
    }

    if (file.size > MAX_BENCH_GEL_BROWSER_BYTES) {
      throw new Error(
        "Bench gel image exceeds 2 MiB browser limit. Open a Desktop Vault Folder for larger images.",
      );
    }

    if (typeof FileReader !== "undefined") {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === "string") resolve(reader.result);
          else reject(new Error("Failed to read image file"));
        };
        reader.onerror = () => reject(reader.error ?? new Error("Failed to read image file"));
        reader.readAsDataURL(file);
      });
      if (isSafeRasterImageDataUrl(dataUrl)) {
        return dataUrl;
      }
    }

    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes.byteLength > MAX_BENCH_GEL_BROWSER_BYTES) {
      throw new Error(
        "Bench gel image exceeds 2 MiB browser limit. Open a Desktop Vault Folder for larger images.",
      );
    }
    const fallbackUrl = `data:${mimeType};base64,${bytesToBase64(bytes)}`;
    if (!isSafeRasterImageDataUrl(fallbackUrl)) {
      throw new Error("Invalid raster image data URL.");
    }
    return fallbackUrl;
  },

  loadBenchGelAssetDataUrl: async (assetPath, invokeOpt) => {
    const trimmed = assetPath.trim();
    if (!trimmed) return null;
    if (isSafeRasterImageDataUrl(trimmed)) return trimmed;
    if (!isSafeVaultAssetPath(trimmed)) return null;

    const vaultFolderPath = get().vaultFolderPath;
    const invokeFn = resolveVaultInvoke(invokeOpt);
    if (!vaultFolderPath || !invokeFn) return null;

    const root = vaultFolderPath.replace(/[/\\]+$/, "");
    const fullPath =
      trimmed.startsWith(`${root}/`) || trimmed.startsWith(`${root}\\`)
        ? trimmed
        : `${root}/${trimmed.replace(/^[/\\]+/, "")}`;

    const lower = trimmed.toLowerCase();
    const mimeType = lower.endsWith(".png")
      ? "image/png"
      : lower.endsWith(".webp")
        ? "image/webp"
        : "image/jpeg";

    try {
      const payload = await invokeFn<{ bytesBase64?: string }>("vault_read_file", {
        path: fullPath,
      });
      if (!payload?.bytesBase64) return null;
      const dataUrl = `data:${mimeType};base64,${payload.bytesBase64}`;
      return isSafeRasterImageDataUrl(dataUrl) ? dataUrl : null;
    } catch {
      return null;
    }
  },

  importFiles: async (fileList) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    // Snapshot generation + target construct & revision BEFORE async reads!
    const myGen = importGenerationCounter;
    const initialState = get();
    const targetConstructId = initialState.activeConstructId;
    const targetRevision = targetConstructId
      ? (initialState.constructRevisions[targetConstructId] ?? 1)
      : 0;

    const importedConstructs: Construct[] = [];
    const traceFiles: Array<{ name: string; bytes: Uint8Array }> = [];
    const migrationEntries: MigrationFileEntry[] = [];

    // Read & parse each file independently so 1 unreadable file NEVER aborts the batch
    for (const file of files) {
      let bytes: Uint8Array;
      try {
        const buf = await file.arrayBuffer();
        bytes = new Uint8Array(buf);
      } catch (err) {
        if (myGen !== importGenerationCounter) return;
        get().addToast({
          kind: "error",
          title: `Failed to read ${file.name}`,
          description:
            err instanceof Error ? err.message : "File could not be read",
        });
        continue;
      }

      if (myGen !== importGenerationCounter) return;

      const lower = file.name.toLowerCase();

      if (
        lower.endsWith(".zip") ||
        lower.endsWith(".ftrs") ||
        lower.endsWith(".ini") ||
        lower.endsWith(".plist") ||
        lower.includes("default_features") ||
        lower.includes("default_enzymes")
      ) {
        migrationEntries.push({
          relativePath:
            (file as File & { webkitRelativePath?: string })
              .webkitRelativePath || file.name,
          bytes,
          modifiedAt: new Date(file.lastModified).toISOString(),
        });
        continue;
      }

      if (
        lower.endsWith(".ab1") ||
        lower.endsWith(".abi") ||
        lower.endsWith(".fsa") ||
        lower.endsWith(".scf") ||
        lower.endsWith(".ztr")
      ) {
        traceFiles.push({ name: file.name, bytes });
        continue;
      }

      try {
        const det = detectFormat(bytes, file.name);
        if (det.format === "benchling-zip") {
          migrationEntries.push({
            relativePath: file.name,
            bytes,
            modifiedAt: new Date(file.lastModified).toISOString(),
          });
          continue;
        }
        const parsed = parseMultipleConstructs(bytes, file.name);
        for (const item of parsed) {
          const clean = sanitizeConstruct(item);
          if (clean) importedConstructs.push(clean);
        }
      } catch (err) {
        get().addToast({
          kind: "error",
          title: `Failed to import ${file.name}`,
          description:
            err instanceof Error ? err.message : "Unrecognized file format",
        });
      }
    }

    // Abort if resetStarterVault() invalidated this import while reading
    if (myGen !== importGenerationCounter) return;

    if (migrationEntries.length > 0) {
      try {
        const bundle = migrateFromFiles(migrationEntries, {
          source: "auto",
          extractEmbeddedPrimers: true,
        });
        const merged = get().applyMigrationBundle(bundle, "rename", false);
        const cCount = merged.summary.counts.constructs.imported;
        const fCount = merged.summary.counts.customFeatures.imported;
        const nCount = merged.summary.counts.labNotes.imported;
        get().addToast({
          kind: "success",
          title: `Migrated ${bundle.source} archive`,
          description: `${cCount} constructs · ${fCount} custom features · ${nCount} notes`,
        });
      } catch (err) {
        get().addToast({
          kind: "error",
          title: "Archive migration failed",
          description: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (importedConstructs.length > 0) {
      get().addConstructsBatch(importedConstructs);
      get().addToast({
        kind: "success",
        title:
          importedConstructs.length === 1
            ? `Imported ${importedConstructs[0].name}`
            : `Imported ${importedConstructs.length} constructs`,
        description: `${importedConstructs[0].sequence.length.toLocaleString()} bp`,
      });
    }

    if (traceFiles.length > 0) {
      const currentState = get();
      const target = targetConstructId
        ? currentState.constructs.find((c) => c.id === targetConstructId)
        : null;
      if (!target || target.moleculeType === "protein") {
        try {
          const parsedPending = traceFiles.map((tf) =>
            parseTrace(tf.bytes, tf.name),
          );
          set((state) => {
            const incomingKeys = new Set(
              parsedPending.map((t) => (t.fileName || t.sampleName || "").toLowerCase()),
            );
            const kept = state.pendingContigTraces.filter(
              (prev) => !incomingKeys.has((prev.fileName || prev.sampleName || "").toLowerCase()),
            );
            return {
              pendingContigTraces: [...kept, ...parsedPending],
              verifySubMode: "contig",
              rightInspectorTab: "verify",
              rightInspectorOpen: true,
            };
          });
          get().addToast({
            kind: target?.moleculeType === "protein" ? "warning" : "info",
            title: `Staged ${parsedPending.length} Sanger trace(s) for Contig Assembly`,
            description:
              target?.moleculeType === "protein"
                ? "Active construct is protein — switched to Verify → Make Contig so you can assemble the reads directly."
                : "No plasmid open — switched to Verify → Make Contig so you can assemble or compare traces.",
          });
        } catch (err) {
          get().addToast({
            kind: "error",
            title: "Failed to parse Sanger trace(s)",
            description: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
      const currentRev = currentState.constructRevisions[target.id] ?? 1;
      if (currentRev !== targetRevision) {
        get().addToast({
          kind: "warning",
          title: `Sanger import cancelled for ${target.name}`,
          description:
            "The plasmid was modified while trace files were loading. Drop the traces again to verify the updated sequence.",
        });
        return;
      }

      try {
        const parsedTraces = traceFiles.map((tf) =>
          parseTrace(tf.bytes, tf.name),
        );
        const report = verifySangerTraces(target, parsedTraces);
        const nextVerifyStatus = resolveTraceVerifyStatus(report);
        const nextAlignments = deduplicateTraceAlignments(
          target.alignments,
          report.alignments,
          traceFiles.map((tf) => tf.name),
          parsedTraces.map((tr) => tr.sampleName || "").filter(Boolean),
        );
        const hasMixedFailure =
          !report.passed &&
          report.variants.length === 0 &&
          (report.status === "mismatches" ||
            /mixed\s+peak|indel\s+onset/i.test(report.summary ?? "") ||
            parsedTraces.some((tr) => {
              try {
                const mp = detectMixedPeaks(tr);
                return mp.peaks.length > 0 || mp.indelOnsetPosition !== null;
              } catch {
                return false;
              }
            }));

        const updated: Construct = {
          ...target,
          alignments: nextAlignments,
          metadata: {
            ...target.metadata,
            inventory: {
              ...target.metadata.inventory,
              sequenceVerified: nextVerifyStatus,
            },
          },
        };
        get().updateConstruct(
          updated,
          `Verify with ${traceFiles.length} Sanger trace(s)`,
        );
        const postRev = get().constructRevisions[target.id] ?? currentRev + 1;
        set((state) => {
          const prevEv = state.loadedTracesByConstruct[target.id];
          const prevTraces = prevEv ? prevEv.traces : [];
          const newTraceNames = new Set(
            parsedTraces.map((t) => (t.fileName || t.sampleName || "").toLowerCase()),
          );
          const mergedTraces = [
            ...prevTraces.filter(
              (pt) => !newTraceNames.has((pt.fileName || pt.sampleName || "").toLowerCase()),
            ),
            ...parsedTraces,
          ];
          return {
            activeConstructId: target.id,
            verificationReports: {
              ...state.verificationReports,
              [target.id]: report,
            },
            loadedTracesByConstruct: {
              ...state.loadedTracesByConstruct,
              [target.id]: {
                constructId: target.id,
                revision: postRev,
                report,
                traces: mergedTraces,
              },
            },
            verifySubMode: "verify",
            rightInspectorTab: "verify",
            rightInspectorOpen: true,
          };
        });
        get().addToast({
          kind: report.passed ? "success" : "warning",
          title: report.passed
            ? `Sanger Verified (${report.coveragePercent.toFixed(1)}% cov)`
            : report.variants.length > 0
              ? `Sanger Mismatches Detected (${report.variants.length})`
              : hasMixedFailure
                ? `Sanger Mixed Peaks / Verification Failed (${report.coveragePercent.toFixed(1)}% cov)`
                : `Insufficient Coverage (${report.coveragePercent.toFixed(1)}%)`,
          description: `${traceFiles.map((t) => t.name).join(", ")}`,
        });
      } catch (err) {
        get().addToast({
          kind: "error",
          title: "Sanger trace verification failed",
          description: err instanceof Error ? err.message : String(err),
        });
      }
    }
  },

  exportConstruct: (construct, format) => {
    const safeName = sanitizeFileName(construct.name);
    const theme = get().theme;
    const publicationMode = get().publicationMode;
    const activeEnzymes = get().activeEnzymes;
    const notifySave = (savePromise: Promise<SaveFileResult>, successTitle: string) => {
      void savePromise.then((res) => {
        if (res.status === "saved") {
          get().addToast({
            kind: "success",
            title: successTitle,
            ...(res.path ? { description: res.path } : {}),
          });
        } else if (res.status === "error") {
          get().addToast({
            kind: "error",
            title: "Export failed",
            description: res.error,
          });
        }
      });
    };
    const extLabel = format === "pstash" ? "pstash.json" : format;
    try {
      if (format === "svg") {
        const svgTheme = publicationMode ? "light" : theme === "light" ? "light" : "dark";
        const { fontSans, fontMono } = getCanvasFonts(get().fontPreset);
        const svg =
          construct.topology === "circular" && get().mapMode === "circular"
            ? exportCircularMapSvg(construct, {
                theme: svgTheme,
                enzymes: activeEnzymes,
                fontSans,
                fontMono,
                ...(publicationMode ? { maxEnzymes: 10, showScaleBar: true } : {}),
              })
            : exportLinearMapSvg(construct, {
                theme: svgTheme,
                enzymes: activeEnzymes,
                fontSans,
                fontMono,
                ...(publicationMode ? { maxEnzymes: 10, showScaleBar: true } : {}),
              });
        notifySave(
          triggerDownload(svg, `${safeName}.svg`, "image/svg+xml;charset=utf-8"),
          `Exported ${construct.name} (.${extLabel})`,
        );
      } else if (format === "pdf") {
        const pdfBytes = exportConstructPdf(construct);
        notifySave(
          triggerDownload(pdfBytes, `${safeName}.pdf`, "application/pdf"),
          `Exported ${construct.name} (.${extLabel})`,
        );
      } else {
        const mapFmt: ExportFormat = format === "gb" ? "genbank" : format;
        const payload = serializeConstruct(construct, mapFmt);
        const extMap: Record<Exclude<ExportFileFormat, "svg" | "pdf">, string> = {
          dna: ".dna",
          gb: ".gb",
          ape: ".ape",
          fasta: ".fasta",
          embl: ".embl",
          gff3: ".gff3",
          pstash: ".pstash.json",
        };
        const mimeMap: Record<Exclude<ExportFileFormat, "svg" | "pdf">, string> = {
          dna: "application/octet-stream",
          gb: "text/plain;charset=utf-8",
          ape: "text/plain;charset=utf-8",
          fasta: "text/plain;charset=utf-8",
          embl: "text/plain;charset=utf-8",
          gff3: "text/plain;charset=utf-8",
          pstash: "application/json;charset=utf-8",
        };
        notifySave(
          triggerDownload(
            payload,
            `${safeName}${extMap[format]}`,
            mimeMap[format],
          ),
          `Exported ${construct.name} (.${extLabel})`,
        );
      }
    } catch (err) {
      get().addToast({
        kind: "error",
        title: `Export failed`,
        description: err instanceof Error ? err.message : String(err),
      });
    }
  },

  setVaultFolderPath: (path) => {
    if (!path) {
      activeVaultInvoke = null;
      cancelAllNoteDiskWrites();
    }
    saveSessionVaultFolderPath(path);
    set({ vaultFolderPath: path });
  },

  openVaultFolder: async (folderPath, invoke) => {
    saveSessionVaultFolderPath(folderPath);
    activeVaultInvoke = invoke;
    set({ vaultFolderPath: folderPath });
    try {
      const entries = await invoke<
        Array<{
          name: string;
          path: string;
          relativePath: string;
          isDir: boolean;
          sizeBytes: number;
          modifiedMs: number;
          extension?: string | null;
        }>
      >("vault_read_dir", { rootPath: folderPath, recursive: true });

      const candidates = entries.filter(
        (e) =>
          !e.isDir &&
          e.sizeBytes <= 12 * 1024 * 1024 &&
          isSupportedVaultConstructPath(e.relativePath || e.name),
      );

      const loaded: Construct[] = [];
      const nextDiskSources: Record<string, VaultDiskSource> = {};
      const reservedIds = new Set(get().constructs.map((c) => c.id));

      for (const entry of candidates) {
        try {
          const payload = await invoke<{
            path: string;
            name: string;
            bytesBase64: string;
          }>("vault_read_file", { path: entry.path });
          const bytes = base64ToBytes(payload.bytesBase64);
          const records = parseMultipleConstructs(bytes, entry.name);
          const diskFormat = mapDiskPathToExportFormat(entry.path);
          records.forEach((rawRec, recordIndex) => {
            const clean = sanitizeConstruct(rawRec);
            if (!clean) return;
            clean.id = allocateUniqueId(clean.id, reservedIds);
            loaded.push(clean);
            nextDiskSources[clean.id] = {
              path: entry.path,
              format: diskFormat,
              recordIndex,
              recordName: clean.name,
            };
          });
        } catch {
          // Skip unparseable individual vault file cleanly
        }
      }

      if (loaded.length > 0) {
        get().addConstructsBatch(loaded);
        set((state) => ({
          diskSourcesByConstructId: {
            ...state.diskSourcesByConstructId,
            ...nextDiskSources,
          },
        }));
      }

      const noteCandidates = entries.filter(
        (e) =>
          !e.isDir &&
          e.sizeBytes <= 4 * 1024 * 1024 &&
          /^notes\/.*\.md$/i.test(e.relativePath || "") &&
          !/^notes\/assets\//i.test(e.relativePath || ""),
      );

      const loadedNotes: Array<{ note: LabNote; path: string }> = [];
      const utf8Decoder = new TextDecoder();
      for (const entry of noteCandidates) {
        try {
          const payload = await invoke<{
            path: string;
            name: string;
            bytesBase64: string;
          }>("vault_read_file", { path: entry.path });
          const rawText = utf8Decoder.decode(base64ToBytes(payload.bytesBase64));
          const parsed = parseLabNoteMarkdown(rawText, {
            fileName: entry.relativePath || entry.name,
            updatedAt: entry.modifiedMs
              ? new Date(entry.modifiedMs).toISOString()
              : undefined,
          });
          loadedNotes.push({ note: parsed, path: entry.path });
        } catch {
          // Skip unreadable individual note file cleanly
        }
      }

      if (loadedNotes.length > 0) {
        set((state) => {
          const dirtySet = new Set(state.dirtyNoteIds);
          const existingMap = new Map(state.notes.map((n) => [n.id, n]));
          const nextFiles = { ...state.noteFilesById };
          const incomingById = new Map<string, LabNote>();

          for (const item of loadedNotes) {
            nextFiles[item.note.id] = item.path;
            const existing = existingMap.get(item.note.id);
            if (existing && dirtySet.has(existing.id)) {
              continue;
            }
            if (existing) {
              const existingMs = Date.parse(existing.updatedAt) || 0;
              const diskMs = Date.parse(item.note.updatedAt) || 0;
              if (existingMs > diskMs) {
                continue;
              }
            }
            incomingById.set(item.note.id, item.note);
          }

          const updatedExisting = state.notes.map((n) => incomingById.get(n.id) ?? n);
          const existingIds = new Set(state.notes.map((n) => n.id));
          const brandNew = loadedNotes
            .filter((item) => !existingIds.has(item.note.id))
            .map((item) => item.note);
          const mergedNotes = [...brandNew, ...updatedExisting];
          const activeNoteId =
            state.activeNoteId && mergedNotes.some((n) => n.id === state.activeNoteId)
              ? state.activeNoteId
              : (mergedNotes[0]?.id ?? null);

          return {
            notes: mergedNotes,
            activeNoteId,
            noteFilesById: nextFiles,
          };
        });
        schedulePersistDocs(get, set);
      }

      get().addToast({
        kind: loaded.length > 0 || loadedNotes.length > 0 ? "success" : "info",
        title:
          loaded.length > 0
            ? `Opened vault folder (${loaded.length} construct${loaded.length === 1 ? "" : "s"}${
                loadedNotes.length > 0 ? ` · ${loadedNotes.length} note${loadedNotes.length === 1 ? "" : "s"}` : ""
              })`
            : loadedNotes.length > 0
              ? `Opened vault folder (${loadedNotes.length} note${loadedNotes.length === 1 ? "" : "s"})`
              : "Vault folder linked",
        description: folderPath,
      });
      return loaded.length;
    } catch (err) {
      get().addToast({
        kind: "error",
        title: "Failed opening vault folder",
        description: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  },

  saveConstructToVault: async (constructId, invokeOpt) => {
    const state = get();
    const targetId = constructId ?? state.activeConstructId;
    const target = targetId
      ? state.constructs.find((c) => c.id === targetId)
      : null;
    if (!target) return false;

    const invokeFn: TauriInvokeFn | null =
      invokeOpt ?? getTauriInvoke();

    if (!invokeFn || !state.vaultFolderPath) {
      get().addToast({
        kind: "warning",
        title: "No desktop vault folder selected",
        description: "Pick a folder via File → Open Vault Folder... first.",
      });
      return false;
    }

    const existingSource = state.diskSourcesByConstructId[target.id];
    const source: VaultDiskSource = existingSource ?? {
      path: `${state.vaultFolderPath.replace(/[/\\]+$/, "")}/${sanitizeFileName(target.name)}.pstash.json`,
      format: "pstash",
      recordIndex: 0,
      recordName: target.name,
    };

    try {
      let existingBytes: Uint8Array | null = null;
      if (
        source.format === "genbank" ||
        source.format === "ape" ||
        source.format === "fasta" ||
        source.format === "embl" ||
        source.format === "gff3"
      ) {
        try {
          const existingPayload = await invokeFn<{ bytesBase64?: string }>(
            "vault_read_file",
            { path: source.path },
          );
          if (existingPayload?.bytesBase64) {
            existingBytes = base64ToBytes(existingPayload.bytesBase64);
          }
        } catch {
          existingBytes = null;
        }
      }

      const { payload, sidecar, recordCount, redirectedFeaturesToSidecar } =
        spliceConstructIntoMultiRecordPayload(existingBytes, target, source);

      if (typeof payload === "string") {
        await invokeFn("vault_write_file", {
          path: source.path,
          text: payload,
        });
      } else {
        await invokeFn("vault_write_file", {
          path: source.path,
          bytesBase64: bytesToBase64(payload),
        });
      }

      if (sidecar) {
        await invokeFn("vault_write_file", {
          path: sidecar.path,
          text: sidecar.text,
        });
      }

      set((prev) => ({
        dirtyConstructIds: prev.dirtyConstructIds.filter((d) => d !== target.id),
        diskSourcesByConstructId: {
          ...prev.diskSourcesByConstructId,
          [target.id]: { ...source, recordName: target.name },
        },
      }));

      get().addToast({
        kind: "success",
        title: redirectedFeaturesToSidecar
          ? `Saved ${target.name} + feature sidecar (.pstash.json)`
          : recordCount > 1
            ? `Saved ${target.name} (preserved ${recordCount} records in file)`
            : `Saved ${target.name} to vault disk`,
        description: sidecar ? sidecar.path : source.path,
      });
      return true;
    } catch (err) {
      get().addToast({
        kind: "error",
        title: `Failed saving ${target.name} to vault`,
        description: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  },

  clearPendingContigTraces: () => set({ pendingContigTraces: [] }),
  setVerifySubMode: (verifySubMode) => set({ verifySubMode }),

  exportWorkspaceJson: () => {
    const state = get();
    const payload = {
      format: "pstash-workspace-backup",
      version: 1,
      exportedAt: new Date().toISOString(),
      constructs: state.constructs,
      openTabIds: state.openTabIds,
      activeConstructId: state.activeConstructId,
      activeEnzymes: state.activeEnzymes,
      customFeatures: state.customFeatures,
      customEnzymeSets: state.customEnzymeSets,
      oligos: state.oligos,
      notes: state.notes,
      activeNoteId: state.activeNoteId,
    };
    const summary = `${state.constructs.length} constructs · ${state.oligos.length} oligos · ${state.notes.length} notes`;
    void triggerDownload(
      JSON.stringify(payload, null, 2),
      `pstash-workspace-backup-${new Date().toISOString().slice(0, 10)}.json`,
      "application/json;charset=utf-8",
    ).then((res) => {
      if (res.status === "saved") {
        state.addToast({
          kind: "success",
          title: "Exported Workspace JSON Backup",
          description: res.path ? `${res.path} · ${summary}` : summary,
        });
      } else if (res.status === "error") {
        state.addToast({
          kind: "error",
          title: "Export failed",
          description: res.error,
        });
      }
    });
  },

  retryPersist: () => {
    cancelScheduledDocSave();
    const res = writeDocsNow(get());
    if (res.ok) {
      set({
        persistenceStatus: "saved",
        persistenceError: null,
        dirtyConstructIds: [],
      });
      get().addToast({ kind: "success", title: "Workspace saved to local storage" });
      return true;
    }
    set({ persistenceStatus: "failed", persistenceError: res.error });
    get().addToast({
      kind: "error",
      title: "Save failed again",
      description: res.error ?? "Use Export Workspace JSON to back up your data.",
    });
    return false;
  },

  flushPersistence: () => {
    if (pendingNoteWrites.size > 0 || noteDiskTimers.size > 0) {
      const pendingIds = Array.from(
        new Set([...noteDiskTimers.keys(), ...pendingNoteWrites.keys()]),
      );
      for (const timer of noteDiskTimers.values()) {
        clearTimeout(timer);
      }
      noteDiskTimers.clear();
      for (const noteId of pendingIds) {
        void flushSingleNoteWriteToVault(noteId, get, set);
      }
    }
    if (!pendingDocWrite && !docSaveTimer) return;
    cancelScheduledDocSave();
    const res = writeDocsNow(get());
    if (res.ok) {
      set({
        persistenceStatus: "saved",
        persistenceError: null,
        dirtyConstructIds: [],
      });
    } else {
      set({ persistenceStatus: "failed", persistenceError: res.error });
    }
  },

  applyMigrationBundle: (bundle, conflictStrategy, dryRun = false) => {
    const state = get();
    const existingState: ExistingVaultState = {
      constructs: state.constructs,
      customFeatures: state.customFeatures,
      enzymeSets: state.customEnzymeSets,
      oligos: state.oligos.map((o) => ({
        id: o.id,
        name: o.name,
        sequence: o.sequence,
        notes: o.notes,
        tmReported: o.tm,
        tags: [],
        sourceFile: "vault",
      })),
      crisprGuides: [],
      labNotes: state.notes.map((n) => ({
        id: n.id,
        title: n.title,
        folder: "",
        markdown: n.content,
        linkedConstructNames: n.linkedConstructNames ?? extractWikilinks(n.content),
        attachments: [],
        sourceFile: "vault",
      })),
    };

    const result = mergeMigrationBundle(existingState, bundle, conflictStrategy, {
      dryRun,
    });

    if (!dryRun) {
      // Sanitize and ensure unique IDs on merged constructs
      const usedIds = new Set<string>();
      const mergedConstructs: Construct[] = [];
      for (const rawC of result.mergedState.constructs) {
        const clean = sanitizeConstruct(rawC);
        if (!clean) continue;
        clean.id = allocateUniqueId(clean.id, usedIds);
        mergedConstructs.push(clean);
      }

      // Honor exact merged oligos (including overwritten sequences!)
      const mergedOligos: Primer[] = result.mergedState.oligos.map((o) => {
        const existing = state.oligos.find((p) => p.id === o.id);
        const seqUnchanged =
          existing &&
          existing.sequence.toUpperCase() === o.sequence.toUpperCase() &&
          existing.name === o.name;
        if (seqUnchanged && existing) {
          return {
            ...existing,
            notes: o.notes ?? existing.notes,
          };
        }
        const tmRes = calculateTm(o.sequence, {
          polymerase: state.defaultPolymerase,
        });
        return {
          id: o.id,
          name: o.name,
          sequence: o.sequence,
          start: existing?.start ?? 0,
          end: o.sequence.length,
          strand: existing?.strand ?? 1,
          tm: Number(tmRes.tm.toFixed(1)),
          tmFull: Number(tmRes.tm.toFixed(1)),
          gcPercent: Number(tmRes.gcPercent.toFixed(1)),
          notes: o.notes,
          color: existing?.color ?? "#14B8A6",
        };
      });

      const mergedNotes: LabNote[] = result.mergedState.labNotes.map((n) => {
        const existing = state.notes.find((ln) => ln.id === n.id);
        return {
          id: n.id,
          title: n.title,
          content: n.markdown,
          tags: existing?.tags ?? [bundle.source, "migrated"],
          updatedAt: new Date().toISOString(),
          linkedConstructNames: n.linkedConstructNames,
        };
      });

      // Find the exact construct to open (honoring renames & overwrites without selecting the old doc!)
      const firstIncoming = bundle.constructs[0]?.construct;
      let openConstruct: Construct | undefined;
      if (firstIncoming) {
        const renamedEntry = result.summary.renamedItems.find(
          (r) =>
            r.category === "constructs" &&
            r.originalName.toLowerCase() === firstIncoming.name.toLowerCase(),
        );
        if (renamedEntry) {
          openConstruct = mergedConstructs.find(
            (c) => c.name === renamedEntry.newName,
          );
        }
        if (!openConstruct) {
          openConstruct =
            mergedConstructs.find((c) => c.id === firstIncoming.id) ??
            mergedConstructs.find(
              (c) => c.name.toLowerCase() === firstIncoming.name.toLowerCase(),
            );
        }
      }

      set((prev) => {
        const validIdSet = new Set(mergedConstructs.map((c) => c.id));
        // Reconcile open tabs: replace overwritten old IDs by name match and strip dangling IDs
        const reconciledTabs: string[] = [];
        for (const tabId of prev.openTabIds) {
          if (validIdSet.has(tabId)) {
            if (!reconciledTabs.includes(tabId)) reconciledTabs.push(tabId);
          } else {
            const oldDoc = prev.constructs.find((c) => c.id === tabId);
            const replacement = oldDoc
              ? mergedConstructs.find(
                  (c) => c.name.toLowerCase() === oldDoc.name.toLowerCase(),
                )
              : undefined;
            if (replacement && !reconciledTabs.includes(replacement.id)) {
              reconciledTabs.push(replacement.id);
            }
          }
        }
        if (openConstruct && !reconciledTabs.includes(openConstruct.id)) {
          reconciledTabs.push(openConstruct.id);
        }

        const nextActiveId =
          openConstruct?.id ??
          (prev.activeConstructId && validIdSet.has(prev.activeConstructId)
            ? prev.activeConstructId
            : (reconciledTabs[0] ?? mergedConstructs[0]?.id ?? null));

        const nextRevs: Record<string, number> = {};
        for (const c of mergedConstructs) {
          nextRevs[c.id] = (prev.constructRevisions[c.id] ?? 0) + 1;
        }

        const nextActiveNoteId =
          prev.activeNoteId && mergedNotes.some((n) => n.id === prev.activeNoteId)
            ? prev.activeNoteId
            : (mergedNotes[0]?.id ?? null);

        return {
          constructs: mergedConstructs,
          constructRevisions: nextRevs,
          openTabIds: reconciledTabs,
          activeConstructId: nextActiveId,
          customFeatures: result.mergedState.customFeatures,
          customEnzymeSets: result.mergedState.enzymeSets,
          oligos: mergedOligos,
          notes: mergedNotes,
          activeNoteId: nextActiveNoteId,
          selection: null,
          selectedFeatureId: null,
        };
      });
      schedulePersistDocs(get, set);
    }

    return result;
  },

  addToast: (toast) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const duration = toast.durationMs ?? (toast.action ? 6500 : 3800);
    set((state) => ({
      toasts: [...state.toasts.slice(-4), { ...toast, id }],
    }));
    setTimeout(() => {
      get().dismissToast(id);
    }, duration);
  },

  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    })),

  setWsBridgeStatus: (wsBridgeStatus) => set({ wsBridgeStatus }),

  handleSyncEvent: (event) => {
    switch (event.type) {
      case "construct.created": {
        const { construct, openInTab = true } = event.payload;
        const clean = sanitizeConstruct(construct);
        if (!clean) break;
        get().addConstruct(clean, openInTab);
        set({ lastSyncPulseAt: Date.now() });
        get().addToast({
          kind: "success",
          title: `Live Sync: Created ${clean.name}`,
          description: `From ${event.source.toUpperCase()}`,
        });
        break;
      }
      case "construct.updated": {
        const { construct, summary } = event.payload;
        const clean = sanitizeConstruct(construct);
        if (!clean) break;
        const exists = get().constructs.some((c) => c.id === clean.id);
        if (exists) {
          get().updateConstruct(clean, summary ?? `Synced from ${event.source}`);
        } else {
          get().addConstruct(clean, true);
        }
        set({ lastSyncPulseAt: Date.now() });
        get().addToast({
          kind: "info",
          title: `Live Sync: Updated ${clean.name}`,
          description: summary ?? `From ${event.source.toUpperCase()}`,
        });
        break;
      }
      case "construct.deleted": {
        get().deleteConstruct(event.payload.constructId);
        break;
      }
      case "construct.opened": {
        if (event.payload.constructId) {
          get().selectConstruct(event.payload.constructId);
        } else if (event.payload.filePath) {
          const base = event.payload.filePath
            .split(/[/\\]/)
            .pop()
            ?.replace(/\.[^.]+$/, "");
          if (base) get().openConstructByName(base);
        }
        break;
      }
      case "selection.changed": {
        if (event.payload.constructId === get().activeConstructId) {
          get().selectRange(event.payload.start, event.payload.end);
          set({ lastSyncPulseAt: Date.now() });
        }
        break;
      }
      case "digest.preview": {
        if (event.payload.enzymes.length > 0) {
          get().setActiveEnzymes(event.payload.enzymes);
          get().setRightInspectorTab("gel");
        }
        break;
      }
      case "verification.completed": {
        const { report } = event.payload;
        const rev = get().constructRevisions[report.constructId] ?? 1;
        set((state) => ({
          verificationReports: {
            ...state.verificationReports,
            [report.constructId]: report,
          },
          loadedTracesByConstruct: {
            ...state.loadedTracesByConstruct,
            [report.constructId]: {
              constructId: report.constructId,
              revision: rev,
              report,
              traces: state.loadedTracesByConstruct[report.constructId]?.traces ?? [],
            },
          },
          rightInspectorTab: "verify",
          rightInspectorOpen: true,
        }));
        break;
      }
      case "ui.focus": {
        const { constructId, start, end, viewMode, inspectorTab } = event.payload;
        if (constructId) get().selectConstruct(constructId);
        if (typeof start === "number") {
          get().selectRange(start, typeof end === "number" ? end : start + 1, false, true);
        }
        if (viewMode) get().setViewMode(viewMode);
        if (inspectorTab) {
          get().setRightInspectorTab(inspectorTab as InspectorTab);
          get().setRightInspectorOpen(true);
        }
        set({ lastSyncPulseAt: Date.now() });
        break;
      }
      case "ui.callout": {
        get().addCanvasCallout(event.payload);
        if (event.payload.constructId) {
          get().selectConstruct(event.payload.constructId);
          get().selectRange(event.payload.start, event.payload.end, false, true);
        }
        set({ lastSyncPulseAt: Date.now() });
        get().addToast({
          kind: event.payload.severity === "error" ? "error" : "info",
          title: `Agent Callout: ${event.payload.label}`,
          description: event.payload.note ?? `bp ${event.payload.start + 1}–${event.payload.end}`,
        });
        break;
      }
      case "ui.callout.clear": {
        if (event.payload.calloutId) {
          get().dismissCanvasCallout(event.payload.calloutId);
        } else {
          get().clearCanvasCallouts(event.payload.constructId);
        }
        break;
      }
      case "proposal.created": {
        const raw = event.payload.proposal as unknown as BioProposal;
        if (raw && raw.id && raw.afterConstruct) {
          get().proposeBioEdit(raw, true);
          set({ lastSyncPulseAt: Date.now() });
        }
        break;
      }
      case "ui.state.request": {
        set((state) => ({ uiSnapshotRequestNonce: state.uiSnapshotRequestNonce + 1 }));
        break;
      }
      case "ui.state.snapshot":
      case "workspace.reloaded":
      case "bridge.ping":
      case "bridge.pong":
        break;
    }
  },

  ingestPixelogyGelVerification: (verification, options) => {
    const state = get();
    const result = ingestPixelogyGelVerification(state.constructs, verification, {
      envelopeId: options?.envelopeId,
    });

    const nextGelVerifications = {
      ...state.gelVerifications,
      ...result.recordsByConstructId,
    };
    const nextProcessed = options?.envelopeId
      ? [...state.processedOsiEnvelopeIds.slice(-199), options.envelopeId]
      : state.processedOsiEnvelopeIds;

    set({
      constructs: result.updatedConstructs,
      gelVerifications: nextGelVerifications,
      processedOsiEnvelopeIds: nextProcessed,
      lastSyncPulseAt: Date.now(),
    });
    schedulePersistDocs(get, set);

    if (!options?.silent) {
      const matchedCount = result.matchedConstructIds.length;
      const toastKind =
        result.overallVerdict === "PASS"
          ? "success"
          : result.overallVerdict === "PARTIAL_DIGEST"
            ? "warning"
            : "error";
      get().addToast({
        kind: toastKind,
        title: `Pixelogy Gel Verification: ${result.overallVerdict}`,
        description:
          matchedCount > 0
            ? `Updated ${matchedCount} construct${matchedCount === 1 ? "" : "s"} (R²=${verification.calibrationR2.toFixed(4)}, sha256:${verification.rawGelSha256.slice(0, 10)})`
            : `Verified assay ${verification.assayId} (${verification.lanes.length} lanes; no matching constructs in vault)`,
      });
    }

    return result;
  },

  clearGelVerification: (constructId) => {
    set((state) => {
      const { [constructId]: _removed, ...restGel } = state.gelVerifications;
      const constructs = state.constructs.map((c) => {
        if (c.id !== constructId) return c;
        const { gelVerification: _gv, ...restMeta } = c.metadata;
        return {
          ...c,
          metadata: {
            ...restMeta,
            tags: (c.metadata.tags ?? []).filter((t) => !t.startsWith("gel:")),
            updatedAt: new Date().toISOString(),
          },
        };
      });
      return { constructs, gelVerifications: restGel };
    });
    schedulePersistDocs(get, set);
  },

  handleOsiLiveEnvelope: (envelope) => {
    if (get().processedOsiEnvelopeIds.includes(envelope.envelopeId)) {
      return null;
    }
    if (
      envelope.messageType === "pixelogy.gel_verification.v2" &&
      envelope.payload.kind === "pixelogy.gel_verification.v2"
    ) {
      return get().ingestPixelogyGelVerification(
        envelope.payload as PixelogyGelVerificationV2,
        { envelopeId: envelope.envelopeId },
      );
    }
    return null;
  },

  copyToClipboard: async (text, label) => {
    let ok = false;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!ok && typeof document !== "undefined") {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand("copy");
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }

    if (ok) {
      get().addToast({
        kind: "success",
        title: label ? `Copied ${label}` : "Copied to clipboard",
        description: text.length > 68 ? `${text.slice(0, 68)}…` : text,
      });
    } else {
      get().addToast({
        kind: "warning",
        title: "Clipboard permission denied",
        description: "Browser blocked clipboard access — select and copy text manually.",
      });
    }
    return ok;
  },

  resetStarterVault: () => {
    // 1. Cancel any queued save timer & invalidate in-flight file imports
    cancelScheduledDocSave();
    cancelAllNoteDiskWrites();
    activeVaultInvoke = null;
    importGenerationCounter += 1;

    // 2. Preserve a pre-reset recovery snapshot in localStorage (best-effort)
    if (typeof window !== "undefined") {
      try {
        const prevRaw = window.localStorage.getItem(STORAGE_KEY);
        if (prevRaw) {
          window.localStorage.setItem(PRERESET_BACKUP_KEY, prevRaw);
        }
      } catch {
        // ignore if quota full
      }
    }

    const starters = createStarterConstructs();
    const notes = buildStarterNotes();
    const oligos = buildStarterOligos();

    set({
      constructs: starters,
      constructRevisions: buildRevisionsMap(starters),
      openTabIds: starters.map((c) => c.id),
      activeConstructId: starters[0].id,
      selection: null,
      directEditMode: false,
      cursorBp: null,
      selectedFeatureId: null,
      oligos,
      notes,
      activeNoteId: notes[0].id,
      noteFilesById: {},
      dirtyNoteIds: [],
      activeEnzymes: DEFAULT_ACTIVE_ENZYMES,
      customFeatures: [],
      customEnzymeSets: [],
      verificationReports: {},
      gelVerifications: {},
      processedOsiEnvelopeIds: [],
      loadedTracesByConstruct: {},
      diskSourcesByConstructId: {},
      pendingContigTraces: [],
      verifySubMode: "verify",
      undoStack: [],
      redoStack: [],
      dirtyConstructIds: [],
      persistenceStatus: "saved",
      persistenceError: null,
    });

    if (typeof window !== "undefined") {
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        // ignore
      }
    }

    get().addToast({
      kind: "info",
      title: "Reset workspace to starter plasmids",
      description: "Previous snapshot backed up locally for recovery.",
    });
  },

  trimMemoryForWarning: () => {
    const state = get();
    const keepId = state.activeConstructId;
    const nextTraces: Record<string, StoredVerificationEvidence> =
      keepId && state.loadedTracesByConstruct[keepId]
        ? { [keepId]: state.loadedTracesByConstruct[keepId] }
        : {};
    set({
      undoStack: state.undoStack.slice(-5),
      redoStack: [],
      loadedTracesByConstruct: nextTraces,
    });
  },
}));

// Lifecycle hooks: flush pending saves on unload/pagehide & sync across browser tabs
if (typeof window !== "undefined") {
  const flushOnExit = () => {
    useWorkbenchStore.getState().flushPersistence();
  };
  window.addEventListener("beforeunload", flushOnExit);
  window.addEventListener("pagehide", flushOnExit);

  window.addEventListener("storage", (e: StorageEvent) => {
    if (e.key === PREFS_KEY && e.newValue) {
      try {
        const prefs = JSON.parse(e.newValue) as PersistedPrefsSnapshot;
        if (prefs.theme === "dark" || prefs.theme === "light") {
          applyThemeClass(prefs.theme, false);
        }
        if (prefs.fontPreset) {
          applyFontPreset(prefs.fontPreset);
        }
        if (prefs.uiScale) {
          applyUiScale(prefs.uiScale);
        }
        useWorkbenchStore.setState((prev) => ({
          theme: prefs.theme === "light" ? "light" : prefs.theme === "dark" ? "dark" : prev.theme,
          fontPreset: prefs.fontPreset ? resolveFontPreset(prefs.fontPreset) : prev.fontPreset,
          uiScale: prefs.uiScale ? resolveUiScale(prefs.uiScale) : prev.uiScale,
          colorBlindSafe:
            typeof prefs.colorBlindSafe === "boolean"
              ? prefs.colorBlindSafe
              : prev.colorBlindSafe,
          defaultPolymerase: prefs.defaultPolymerase ?? prev.defaultPolymerase,
          primerHybridization: prefs.primerHybridization
            ? sanitizePrimerHybridization(prefs.primerHybridization)
            : prev.primerHybridization,
          viewMode: prefs.viewMode ?? prev.viewMode,
          mapMode: prefs.mapMode ?? prev.mapMode,
        }));
      } catch {
        // ignore
      }
    } else if (e.key === STORAGE_KEY && e.newValue) {
      try {
        const docs = JSON.parse(e.newValue) as PersistedDocumentsSnapshot;
        if (!docs || typeof docs !== "object") return;
        const constructs = Array.isArray(docs.constructs)
          ? hydrateConstructList(docs.constructs)
          : useWorkbenchStore.getState().constructs;
        const validIds = new Set(constructs.map((c) => c.id));
        const openTabIds = Array.isArray(docs.openTabIds)
          ? docs.openTabIds.filter((id): id is string => typeof id === "string" && validIds.has(id))
          : useWorkbenchStore.getState().openTabIds.filter((id) => validIds.has(id));
        const activeConstructId =
          typeof docs.activeConstructId === "string" && validIds.has(docs.activeConstructId)
            ? docs.activeConstructId
            : (openTabIds[0] ?? constructs[0]?.id ?? null);

        useWorkbenchStore.setState({
          constructs,
          constructRevisions: buildRevisionsMap(constructs),
          openTabIds,
          activeConstructId,
          oligos: Array.isArray(docs.oligos) ? docs.oligos : useWorkbenchStore.getState().oligos,
          notes: Array.isArray(docs.notes) ? docs.notes : useWorkbenchStore.getState().notes,
          customFeatures: Array.isArray(docs.customFeatures)
            ? docs.customFeatures
            : useWorkbenchStore.getState().customFeatures,
          customEnzymeSets: Array.isArray(docs.customEnzymeSets)
            ? docs.customEnzymeSets
            : useWorkbenchStore.getState().customEnzymeSets,
          activeEnzymes: Array.isArray(docs.activeEnzymes)
            ? docs.activeEnzymes
            : useWorkbenchStore.getState().activeEnzymes,
          persistenceStatus: "saved",
          persistenceError: null,
        });
      } catch {
        // ignore malformed cross-window payload
      }
    }
  });
}
