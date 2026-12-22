/**
 * SplitNotebookView — Full-Canvas Resizable 2-Column Split ELN & Live Construct Studio.
 *
 * Left Pane:
 * - Searchable Note Switcher, 5 Dated ELN Templates, New Note, Export `.md` (YAML frontmatter), Push to Notion
 * - Edit / Split / Preview modes with zero dangerouslySetInnerHTML
 * - `/` Slash Command Popover & `[[@...]]` Construct + LIMS Registry Autocomplete
 * - Interactive Live Bio-Embeds (`![[map:...]]`, `![[verify:...]]`, `![[gel:...|bench=...]]`, `![[oligos:...]]`, `![[reaction:...]]`)
 *
 * Right Pane:
 * - Synced Live Construct Studio (`CircularMapCanvas` / `LinearMapCanvas`)
 * - Quick actions: Open in Split Studio, Verify, Clone, plus 1-click Embed Insertion
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { saveExportFile } from "../../lib/file-export";
import {
  AtSign,
  BookOpen,
  Calculator,
  Calendar,
  Check,
  ChevronDown,
  Columns2,
  Dna,
  Download,
  Edit3,
  Eye,
  FileText,
  FlaskConical,
  GitMerge,
  HardDrive,
  Loader2,
  MapPin,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  Search,
  Send,
  ShieldCheck,
  Slash,
  Sparkles,
  Tag,
  Thermometer,
  Trash2,
  X,
} from "lucide-react";
import {
  NotionClient,
  buildElnNotionPayload,
  findRestrictionSites,
  gcContent,
  type Construct,
} from "@pstash/bio-core";
import type { RegistryEntity } from "@pstash/lims-core";
import { CircularMapCanvas, LinearMapCanvas } from "../../canvas";
import { createIntegrationTransport } from "../../lib/ai-client";
import { OFFLINE_MESSAGE, isStrictOffline, useStrictOffline } from "../../lib/offline";
import { useWorkbenchStore } from "../../store/workbench-store";
import { VerificationStatusIcon } from "../common";
import { ExternalLinkAnchor } from "../common/ExternalLinkAnchor";
import {
  LIMS_STORAGE_KEY,
  LIMS_UPDATED_EVENT,
  loadOrCreateLimsDb,
} from "../lims/LimsWorkspaceModal";
import type { InspectorTab } from "../panels/types";
import { getRailTheme } from "../vault/themeClasses";
import { formatBpLength, resolveVerificationStatus, type LabNote } from "../vault/types";
import { ELN_TEMPLATES, getLocalIsoDateString, instantiateElnTemplate, type ElnTemplateId } from "./eln-templates";
import {
  findBioEmbedsInMarkdown,
  findConstructForRef,
  lookupLimsReagentLocation,
  parseBioEmbedToken,
  serializeGelEmbed,
  serializeLabNoteMarkdown,
  serializeReactionEmbed,
  type BioEmbedSpec,
  type ReactionSpec,
} from "./eln-utils";
import { LiveBioEmbedBlock } from "./LiveBioEmbedBlock";
import { ReactionTableBlock } from "./ReactionTableBlock";

export interface SplitNotebookViewProps {
  onExitNotebookMode?: (targetViewMode?: "split" | "map" | "sequence") => void;
  onOpenConstructInStudio?: (
    constructId: string,
    targetViewMode?: "split" | "map" | "sequence",
  ) => void;
  onOpenVerify?: (constructId: string) => void;
  onLaunchCloningWizard?: (constructId: string) => void;
}

type EditorMode = "edit" | "split" | "preview";

interface SlashCommandItem {
  id: string;
  label: string;
  hint: string;
  Icon: React.FC<{ className?: string }>;
  buildSnippet: (construct: Construct | null) => string;
}

const SLASH_COMMANDS: ReadonlyArray<SlashCommandItem> = [
  {
    id: "map",
    label: "Insert Plasmid Map",
    hint: "![[map:Construct]]",
    Icon: Dna,
    buildSnippet: (c) => `![[map:${c?.name ?? "pET28a-eGFP"}]]`,
  },
  {
    id: "gel",
    label: "Insert Digest + Bench Gel",
    hint: "![[gel:Construct:EcoRI,HindIII]]",
    Icon: FlaskConical,
    buildSnippet: (c) => `![[gel:${c?.name ?? "pET28a-eGFP"}:EcoRI,HindIII]]`,
  },
  {
    id: "verify",
    label: "Insert Verification QC",
    hint: "![[verify:Construct]]",
    Icon: ShieldCheck,
    buildSnippet: (c) => `![[verify:${c?.name ?? "pET28a-eGFP"}]]`,
  },
  {
    id: "oligos",
    label: "Insert Oligo Table",
    hint: "![[oligos:Construct]]",
    Icon: Thermometer,
    buildSnippet: (c) => `![[oligos:${c?.name ?? "pET28a-eGFP"}]]`,
  },
  {
    id: "reaction",
    label: "Insert Reaction Calculator",
    hint: "![[reaction:...]]",
    Icon: Calculator,
    buildSnippet: (c) => {
      const name = c?.name ?? "pET28a-eGFP";
      const len = c?.sequence.length ?? 6052;
      const spec: ReactionSpec = {
        title: `Assembly / Digest Mix (${name})`,
        totalVolumeUl: 20,
        masterMixLabel: "2X Master Mix",
        masterMixVolumeUl: 10,
        rows: [
          {
            id: `rxn-${Date.now().toString(36)}`,
            label: name,
            ref: `[[@${name}]]`,
            lengthBp: len,
            targetFmol: 50,
            stockConcNgUl: 100,
          },
        ],
      };
      return serializeReactionEmbed(spec);
    },
  },
  {
    id: "today",
    label: "Insert Today Header",
    hint: "## YYYY-MM-DD HH:mm",
    Icon: Calendar,
    buildSnippet: () => {
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, "0");
      const mm = String(now.getMinutes()).padStart(2, "0");
      return `## ${getLocalIsoDateString(now)} ${hh}:${mm} — Bench Log\n\n- [ ] `;
    },
  },
];

type WikilinkSuggestion =
  | { kind: "construct"; key: string; insertValue: string; construct: Construct }
  | { kind: "registry"; key: string; insertValue: string; entity: RegistryEntity };

function sanitizeMarkdownUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    ) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function findRegistryEntity(
  entities: RegistryEntity[],
  targetName: string,
): RegistryEntity | undefined {
  const exactLower = targetName.trim().toLowerCase();
  if (!exactLower) return undefined;
  return (
    entities.find((e) => e.registryId.trim().toLowerCase() === exactLower) ??
    entities.find((e) => e.name.trim().toLowerCase() === exactLower) ??
    entities.find((e) => e.aliases.some((a) => a.trim().toLowerCase() === exactLower))
  );
}

function detectSlashTrigger(
  textBeforeCaret: string,
): { triggerStart: number; query: string } | null {
  const windowStart = Math.max(0, textBeforeCaret.length - 48);
  const tail = textBeforeCaret.slice(windowStart);
  const slashRel = tail.lastIndexOf("/");
  if (slashRel === -1) return null;
  const absSlash = windowStart + slashRel;
  const charBefore = absSlash > 0 ? textBeforeCaret[absSlash - 1] : "\n";
  if (
    charBefore !== "\n" &&
    charBefore !== " " &&
    charBefore !== "\t"
  ) {
    return null;
  }
  const afterSlash = textBeforeCaret.slice(absSlash + 1);
  if (/[\s\n\[\]()]/.test(afterSlash)) return null;
  return { triggerStart: absSlash, query: afterSlash };
}

function detectWikilinkTrigger(
  textBeforeCaret: string,
): { triggerStart: number; query: string } | null {
  const windowStart = Math.max(0, textBeforeCaret.length - 80);
  const tail = textBeforeCaret.slice(windowStart);
  const openRel = tail.lastIndexOf("[[@");
  if (openRel === -1) return null;
  const absOpen = windowStart + openRel;
  const afterOpen = textBeforeCaret.slice(absOpen + 3);
  if (afterOpen.includes("]]") || afterOpen.includes("\n")) return null;
  return { triggerStart: absOpen, query: afterOpen };
}

function renderInlineMarkdown(
  text: string,
  constructs: Construct[],
  registryEntities: RegistryEntity[],
  isDark: boolean,
  onSelectConstructByName: (name: string) => void,
  onOpenRegistryEntity: (entityId: string) => void,
  keyPrefix: string,
): React.ReactNode[] {
  const tokenRegex =
    /(\[\[@[^\]]+\]\]|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${tokIdx++}`;

    if (token.startsWith("[[@") && token.endsWith("]]")) {
      const refName = token.slice(3, -2).trim();
      const matched = findConstructForRef(constructs, refName);
      const matchedEntity = matched
        ? undefined
        : findRegistryEntity(registryEntities, refName);
      if (matched) {
        const status = resolveVerificationStatus(matched);
        nodes.push(
          <button
            key={key}
            type="button"
            onClick={() => onSelectConstructByName(matched.name)}
            title={`Focus ${matched.name} (${formatBpLength(matched)}, ${matched.topology})`}
            className={`mx-0.5 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium cursor-pointer transition-all ${
              isDark
                ? "border-indigo-400/35 bg-indigo-500/20 text-indigo-100 hover:border-cyan-300/60 hover:bg-indigo-500/30"
                : "border-indigo-300 bg-indigo-50 text-indigo-900 hover:bg-indigo-100"
            }`}
          >
            <span className="max-w-[160px] truncate">{matched.name}</span>
            <span
              className={`font-mono text-[10.5px] tabular-nums ${
                isDark ? "text-cyan-200/90" : "text-indigo-700"
              }`}
            >
              {formatBpLength(matched)}
            </span>
            <VerificationStatusIcon status={status} isDark={isDark} size="xs" />
          </button>,
        );
      } else if (matchedEntity) {
        nodes.push(
          <button
            key={key}
            type="button"
            onClick={() => onOpenRegistryEntity(matchedEntity.id)}
            title={`Open ${matchedEntity.registryId} · ${matchedEntity.name}`}
            className={`mx-0.5 inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
              isDark
                ? "border-emerald-400/35 bg-emerald-500/15 text-emerald-100 hover:bg-emerald-500/25"
                : "border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100"
            }`}
          >
            <span className="font-mono text-[10px] font-semibold">
              {matchedEntity.registryId}
            </span>
            <span className="max-w-[140px] truncate">{matchedEntity.name}</span>
          </button>,
        );
      } else {
        nodes.push(
          <button
            key={key}
            type="button"
            onClick={() => onSelectConstructByName(refName)}
            className={`mx-0.5 inline-flex items-center gap-1 rounded-full border border-dashed px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
              isDark
                ? "border-amber-400/40 bg-amber-500/10 text-amber-300"
                : "border-amber-400 bg-amber-50 text-amber-800"
            }`}
          >
            <AtSign className="h-2.5 w-2.5 shrink-0" />
            <span>{refName}</span>
          </button>,
        );
      }
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className={`rounded px-1 py-0.5 font-mono text-[11px] ${
            isDark
              ? "bg-white/[0.08] text-cyan-200"
              : "bg-slate-200/80 text-indigo-800"
          }`}
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={key} className="font-semibold">
          {renderInlineMarkdown(
            token.slice(2, -2),
            constructs,
            registryEntities,
            isDark,
            onSelectConstructByName,
            onOpenRegistryEntity,
            key,
          )}
        </strong>,
      );
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      nodes.push(
        <del key={key} className="opacity-70">
          {token.slice(2, -2)}
        </del>,
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(
        <em key={key} className="italic">
          {renderInlineMarkdown(
            token.slice(1, -1),
            constructs,
            registryEntities,
            isDark,
            onSelectConstructByName,
            onOpenRegistryEntity,
            key,
          )}
        </em>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      const safeHref = linkMatch ? sanitizeMarkdownUrl(linkMatch[2]) : null;
      if (linkMatch && safeHref) {
        nodes.push(
          <ExternalLinkAnchor
            key={key}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            className={`underline underline-offset-2 ${
              isDark ? "text-cyan-300" : "text-indigo-600"
            }`}
          >
            {linkMatch[1]}
          </ExternalLinkAnchor>,
        );
      } else {
        nodes.push(token);
      }
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

export const SplitNotebookView: React.FC<SplitNotebookViewProps> = ({
  onExitNotebookMode,
  onOpenConstructInStudio,
  onOpenVerify,
  onLaunchCloningWizard,
}) => {
  const constructs = useWorkbenchStore((s) => s.constructs);
  const activeConstructId = useWorkbenchStore((s) => s.activeConstructId);
  const oligos = useWorkbenchStore((s) => s.oligos);
  const notes = useWorkbenchStore((s) => s.notes);
  const activeNoteId = useWorkbenchStore((s) => s.activeNoteId);
  const noteFilesById = useWorkbenchStore((s) => s.noteFilesById);
  const vaultFolderPath = useWorkbenchStore((s) => s.vaultFolderPath);
  const activeEnzymes = useWorkbenchStore((s) => s.activeEnzymes);
  const verificationReports = useWorkbenchStore((s) => s.verificationReports);
  const theme = useWorkbenchStore((s) => s.theme);
  const fontPreset = useWorkbenchStore((s) => s.fontPreset);
  const colorBlindSafe = useWorkbenchStore((s) => s.colorBlindSafe);
  const notionConfig = useWorkbenchStore((s) => s.notionConfig);
  const offline = useStrictOffline();

  const selectNote = useWorkbenchStore((s) => s.selectNote);
  const createNote = useWorkbenchStore((s) => s.createNote);
  const createNoteWithContent = useWorkbenchStore((s) => s.createNoteWithContent);
  const updateNote = useWorkbenchStore((s) => s.updateNote);
  const deleteNote = useWorkbenchStore((s) => s.deleteNote);
  const selectConstruct = useWorkbenchStore((s) => s.selectConstruct);
  const setViewMode = useWorkbenchStore((s) => s.setViewMode);
  const setRightInspectorTab = useWorkbenchStore((s) => s.setRightInspectorTab);
  const setRightInspectorOpen = useWorkbenchStore((s) => s.setRightInspectorOpen);
  const openWizard = useWorkbenchStore((s) => s.openWizard);
  const openLimsEntity = useWorkbenchStore((s) => s.openLimsEntity);
  const saveBenchGelAsset = useWorkbenchStore((s) => s.saveBenchGelAsset);
  const loadBenchGelAssetDataUrl = useWorkbenchStore((s) => s.loadBenchGelAssetDataUrl);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const addToast = useWorkbenchStore((s) => s.addToast);

  const t = getRailTheme(theme);

  const [editorMode, setEditorMode] = useState<EditorMode>("split");
  const [splitRatio, setSplitRatio] = useState(0.6);
  const [studioVisible, setStudioVisible] = useState(true);
  const [draggingSplit, setDraggingSplit] = useState(false);

  const [noteDrawerOpen, setNoteDrawerOpen] = useState(false);
  const [noteQuery, setNoteQuery] = useState("");
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [notionBusy, setNotionBusy] = useState(false);

  const [tagDraft, setTagDraft] = useState("");
  const [showTagInput, setShowTagInput] = useState(false);

  // Synced Construct Studio target (tracks activeConstructId + updates on note link clicks)
  const [syncedConstructId, setSyncedConstructId] = useState<string | null>(
    activeConstructId ?? constructs[0]?.id ?? null,
  );
  useEffect(() => {
    if (activeConstructId) {
      setSyncedConstructId(activeConstructId);
    }
  }, [activeConstructId]);

  const syncedConstruct = useMemo(
    () =>
      constructs.find((c) => c.id === syncedConstructId) ??
      constructs.find((c) => c.id === activeConstructId) ??
      constructs[0] ??
      null,
    [constructs, syncedConstructId, activeConstructId],
  );

  // Slash Command & Wikilink Autocomplete Popover states
  const [slashMenuOpen, setSlashMenuOpen] = useState(false);
  const [slashFilter, setSlashFilter] = useState("");
  const [slashTriggerStart, setSlashTriggerStart] = useState<number | null>(null);
  const [slashSelectedIdx, setSlashSelectedIdx] = useState(0);

  const [linkMenuOpen, setLinkMenuOpen] = useState(false);
  const [linkFilter, setLinkFilter] = useState("");
  const [linkTriggerStart, setLinkTriggerStart] = useState<number | null>(null);
  const [linkSelectedIdx, setLinkSelectedIdx] = useState(0);

  const [limsRevision, setLimsRevision] = useState(0);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const bump = () => setLimsRevision((r) => r + 1);
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key === LIMS_STORAGE_KEY) bump();
    };
    window.addEventListener(LIMS_UPDATED_EVENT, bump);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(LIMS_UPDATED_EVENT, bump);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const limsDb = useMemo(() => {
    try {
      return loadOrCreateLimsDb(constructs);
    } catch {
      return null;
    }
  }, [constructs, limsRevision]);

  const registryEntities = useMemo(
    () => (limsDb ? limsDb.listEntities().filter((e) => e.status !== "archived") : []),
    [limsDb],
  );

  const activeNote = useMemo<LabNote | null>(() => {
    if (notes.length === 0) return null;
    return notes.find((n) => n.id === activeNoteId) ?? notes[0] ?? null;
  }, [notes, activeNoteId]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Close popovers on outside click
  useEffect(() => {
    if (!noteDrawerOpen && !templatesOpen && !slashMenuOpen && !linkMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (noteDrawerOpen && !target?.closest("[data-eln-note-switcher]")) {
        setNoteDrawerOpen(false);
      }
      if (templatesOpen && !target?.closest("[data-eln-templates]")) {
        setTemplatesOpen(false);
      }
      if (slashMenuOpen && !target?.closest("[data-eln-slash-menu]")) {
        setSlashMenuOpen(false);
        setSlashTriggerStart(null);
      }
      if (linkMenuOpen && !target?.closest("[data-eln-link-menu]")) {
        setLinkMenuOpen(false);
        setLinkTriggerStart(null);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    return () => window.removeEventListener("mousedown", onMouseDown);
  }, [noteDrawerOpen, templatesOpen, slashMenuOpen, linkMenuOpen]);

  const filteredNotes = useMemo(() => {
    const q = noteQuery.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter((n) => {
      if (n.title.toLowerCase().includes(q)) return true;
      if (n.content.toLowerCase().includes(q)) return true;
      if (n.tags.some((tag) => tag.toLowerCase().includes(q))) return true;
      if (n.linkedConstructNames?.some((c) => c.toLowerCase().includes(q))) return true;
      return false;
    });
  }, [notes, noteQuery]);

  const filteredSlashCommands = useMemo(() => {
    const q = slashFilter.trim().toLowerCase();
    if (!q) return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) ||
        cmd.id.toLowerCase().includes(q) ||
        cmd.hint.toLowerCase().includes(q),
    );
  }, [slashFilter]);

  const filteredLinkSuggestions = useMemo<WikilinkSuggestion[]>(() => {
    const q = linkFilter.trim().toLowerCase();
    const matchingConstructs = (
      q
        ? constructs.filter(
            (c) =>
              c.name.toLowerCase().includes(q) ||
              c.metadata.tags.some((tag) => tag.toLowerCase().includes(q)),
          )
        : constructs
    ).map<WikilinkSuggestion>((construct) => ({
      kind: "construct",
      key: `c-${construct.id}`,
      insertValue: construct.name,
      construct,
    }));

    const listedConstructIds = new Set(constructs.map((c) => c.id));
    const matchingEntities = registryEntities
      .filter((entity) => {
        const isDup =
          entity.prefix === "PLM" &&
          Boolean(entity.constructId) &&
          listedConstructIds.has(entity.constructId!);
        if (!q) return !isDup;
        const matchesId = entity.registryId.toLowerCase().includes(q);
        if (isDup && !matchesId) return false;
        return (
          matchesId ||
          entity.name.toLowerCase().includes(q) ||
          entity.prefix.toLowerCase().includes(q)
        );
      })
      .map<WikilinkSuggestion>((entity) => ({
        kind: "registry",
        key: `r-${entity.id}`,
        insertValue: entity.registryId,
        entity,
      }));

    return [...matchingConstructs, ...matchingEntities];
  }, [constructs, registryEntities, linkFilter]);

  useEffect(() => {
    setSlashSelectedIdx(0);
  }, [slashFilter, slashMenuOpen]);

  useEffect(() => {
    setLinkSelectedIdx(0);
  }, [linkFilter, linkMenuOpen]);

  const updateActiveNote = useCallback(
    (patch: Partial<LabNote>) => {
      if (!activeNote) return;
      updateNote({
        ...activeNote,
        ...patch,
      });
    },
    [activeNote, updateNote],
  );

  const insertSnippetAtCaret = useCallback(
    (snippet: string, replaceStartOverride: number | null = null) => {
      if (!activeNote) return;
      const el = textareaRef.current;
      if (editorMode === "preview") {
        setEditorMode("split");
      }
      if (el) {
        const caret = el.selectionStart ?? activeNote.content.length;
        const selEnd = el.selectionEnd ?? caret;
        const start = replaceStartOverride !== null ? replaceStartOverride : caret;
        const nextContent =
          activeNote.content.slice(0, start) +
          snippet +
          activeNote.content.slice(selEnd);
        updateActiveNote({ content: nextContent });
        const nextCaret = start + snippet.length;
        window.requestAnimationFrame(() => {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        });
      } else {
        const sep =
          activeNote.content.length > 0 && !activeNote.content.endsWith("\n")
            ? "\n\n"
            : "";
        updateActiveNote({ content: `${activeNote.content}${sep}${snippet}` });
      }
    },
    [activeNote, editorMode, updateActiveNote],
  );

  const handleApplySlashCommand = (cmd: SlashCommandItem) => {
    const snippet = cmd.buildSnippet(syncedConstruct);
    const needsNewline =
      slashTriggerStart !== null &&
      slashTriggerStart > 0 &&
      activeNote?.content[slashTriggerStart - 1] !== "\n";
    insertSnippetAtCaret(
      needsNewline ? `\n${snippet}\n` : `${snippet}\n`,
      slashTriggerStart,
    );
    setSlashMenuOpen(false);
    setSlashFilter("");
    setSlashTriggerStart(null);
  };

  const handleApplyWikilink = (insertValue: string) => {
    insertSnippetAtCaret(`[[@${insertValue}]]`, linkTriggerStart);
    const matched = findConstructForRef(constructs, insertValue);
    if (matched) {
      setSyncedConstructId(matched.id);
      selectConstruct(matched.id);
    }
    setLinkMenuOpen(false);
    setLinkFilter("");
    setLinkTriggerStart(null);
  };

  const handleContentChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextContent = e.target.value;
    const caret = e.target.selectionStart ?? nextContent.length;
    updateActiveNote({ content: nextContent });

    const beforeCaret = nextContent.slice(0, caret);
    const linkMatch = detectWikilinkTrigger(beforeCaret);
    if (linkMatch) {
      setLinkTriggerStart(linkMatch.triggerStart);
      setLinkFilter(linkMatch.query);
      setLinkMenuOpen(true);
      setSlashMenuOpen(false);
      setSlashTriggerStart(null);
      return;
    }

    const slashMatch = detectSlashTrigger(beforeCaret);
    if (slashMatch) {
      setSlashTriggerStart(slashMatch.triggerStart);
      setSlashFilter(slashMatch.query);
      setSlashMenuOpen(true);
      setLinkMenuOpen(false);
      setLinkTriggerStart(null);
      return;
    }

    if (linkMenuOpen) {
      setLinkMenuOpen(false);
      setLinkTriggerStart(null);
    }
    if (slashMenuOpen) {
      setSlashMenuOpen(false);
      setSlashTriggerStart(null);
    }
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashMenuOpen && filteredSlashCommands.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashSelectedIdx((p) => (p + 1) % filteredSlashCommands.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashSelectedIdx(
          (p) => (p - 1 + filteredSlashCommands.length) % filteredSlashCommands.length,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const cmd = filteredSlashCommands[slashSelectedIdx];
        if (cmd) handleApplySlashCommand(cmd);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setSlashMenuOpen(false);
        setSlashTriggerStart(null);
        return;
      }
    }

    if (linkMenuOpen && filteredLinkSuggestions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setLinkSelectedIdx((p) => (p + 1) % filteredLinkSuggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setLinkSelectedIdx(
          (p) => (p - 1 + filteredLinkSuggestions.length) % filteredLinkSuggestions.length,
        );
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const item = filteredLinkSuggestions[linkSelectedIdx];
        if (item) handleApplyWikilink(item.insertValue);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setLinkMenuOpen(false);
        setLinkTriggerStart(null);
      }
    }
  };

  const handleCreateFromTemplate = (tplId: ElnTemplateId) => {
    const inst = instantiateElnTemplate(tplId, {
      activeConstruct: syncedConstruct,
      constructs,
    });
    createNoteWithContent(inst.title, inst.content, inst.tags);
    setTemplatesOpen(false);
    setEditorMode("split");
  };

  const handleExportMarkdown = () => {
    if (!activeNote || typeof document === "undefined") return;
    const slug =
      (activeNote.title || "lab-note")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "lab-note";
    const text = serializeLabNoteMarkdown(activeNote);
    void saveExportFile({
      filename: `${slug}.md`,
      content: text,
      mimeType: "text/markdown;charset=utf-8",
    }).then((res) => {
      if (res.status === "saved") {
        addToast({
          kind: "success",
          title: `Exported ${slug}.md`,
          ...(res.path ? { description: res.path } : {}),
        });
      } else if (res.status === "error") {
        addToast({
          kind: "error",
          title: `Could not export ${slug}.md`,
          description: res.error,
        });
      }
    });
  };

  const handlePushToNotion = async () => {
    if (!activeNote) {
      addToast({ kind: "info", title: "No note selected" });
      return;
    }
    if (!notionConfig.token || !notionConfig.defaultParentId) {
      await copyToClipboard(
        `# ${activeNote.title}\n\n${activeNote.content}`,
        "ELN Note Markdown for Notion",
      );
      return;
    }
    if (isStrictOffline()) {
      addToast({ kind: "info", title: OFFLINE_MESSAGE });
      return;
    }
    setNotionBusy(true);
    try {
      const client = new NotionClient(
        notionConfig.token,
        createIntegrationTransport(),
      );
      const parent =
        notionConfig.defaultParentType === "database"
          ? { database_id: notionConfig.defaultParentId }
          : { page_id: notionConfig.defaultParentId };
      const res = await client.pushPage(
        buildElnNotionPayload(activeNote.title, activeNote.content, parent),
      );
      addToast({
        kind: "success",
        title: "Pushed ELN Note to Notion",
        description: res.title,
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Notion ELN push failed",
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setNotionBusy(false);
    }
  };

  const handleFocusConstructById = useCallback(
    (constructId: string) => {
      setSyncedConstructId(constructId);
      selectConstruct(constructId);
    },
    [selectConstruct],
  );

  const handleFocusConstructByName = useCallback(
    (name: string) => {
      const found = findConstructForRef(constructs, name);
      if (found) {
        setSyncedConstructId(found.id);
        selectConstruct(found.id);
      } else {
        addToast({
          kind: "warning",
          title: `Construct "${name}" not found in vault`,
        });
      }
    },
    [constructs, selectConstruct, addToast],
  );

  const handleOpenInStudio = useCallback(
    (constructId: string, inspectorTab?: InspectorTab) => {
      setSyncedConstructId(constructId);
      selectConstruct(constructId);
      if (inspectorTab) {
        setRightInspectorTab(inspectorTab);
        setRightInspectorOpen(true);
      }
      if (inspectorTab === "verify" && onOpenVerify) {
        onOpenVerify(constructId);
        return;
      }
      if (onOpenConstructInStudio) {
        onOpenConstructInStudio(constructId, "split");
        return;
      }
      if (onExitNotebookMode) {
        onExitNotebookMode("split");
        return;
      }
      setViewMode("split");
    },
    [
      selectConstruct,
      setRightInspectorTab,
      setRightInspectorOpen,
      onOpenVerify,
      onOpenConstructInStudio,
      onExitNotebookMode,
      setViewMode,
    ],
  );

  const handleAttachBenchGel = useCallback(
    async (rawEmbedToken: string, file: File) => {
      if (!activeNote) return;
      const spec = parseBioEmbedToken(rawEmbedToken);
      if (!spec || spec.kind !== "gel") return;
      const assetRef = await saveBenchGelAsset(file);
      const updatedToken = serializeGelEmbed(
        spec.constructName,
        spec.enzymes,
        assetRef,
      );
      if (activeNote.content.includes(rawEmbedToken)) {
        updateActiveNote({
          content: activeNote.content.replace(rawEmbedToken, updatedToken),
        });
      } else {
        updateActiveNote({
          content: `${activeNote.content.trimEnd()}\n\n${updatedToken}\n`,
        });
      }
      addToast({
        kind: "success",
        title: "Attached bench gel photo",
        description: assetRef.startsWith("data:") ? "Embedded raster image" : assetRef,
      });
    },
    [activeNote, saveBenchGelAsset, updateActiveNote, addToast],
  );

  const handleSaveReactionEmbed = useCallback(
    (rawToken: string, updatedToken: string) => {
      if (!activeNote) return;
      if (activeNote.content.includes(rawToken)) {
        updateActiveNote({
          content: activeNote.content.replace(rawToken, updatedToken),
        });
        addToast({
          kind: "success",
          title: "Saved reaction stoichiometry to note",
        });
      }
    },
    [activeNote, updateActiveNote, addToast],
  );

  const handleToggleTaskLine = useCallback(
    (lineIdx: number) => {
      if (!activeNote) return;
      const rawLines = activeNote.content.replace(/\r\n/g, "\n").split("\n");
      const target = rawLines[lineIdx];
      if (target === undefined) return;
      if (/^(\s*[-*+]\s+)\[ \](.*)$/.test(target)) {
        rawLines[lineIdx] = target.replace(/^(\s*[-*+]\s+)\[ \](.*)$/, "$1[x]$2");
      } else if (/^(\s*[-*+]\s+)\[[xX]\](.*)$/.test(target)) {
        rawLines[lineIdx] = target.replace(/^(\s*[-*+]\s+)\[[xX]\](.*)$/, "$1[ ]$2");
      } else {
        return;
      }
      updateActiveNote({ content: rawLines.join("\n") });
    },
    [activeNote, updateActiveNote],
  );

  const handleEditorDrop = async (e: React.DragEvent<HTMLTextAreaElement>) => {
    const file = Array.from(e.dataTransfer.files ?? []).find((f) =>
      /\.(png|jpe?g|webp)$/i.test(f.name) || /^image\/(png|jpeg|webp)$/i.test(f.type),
    );
    if (!file || !activeNote) return;
    e.preventDefault();
    e.stopPropagation();
    try {
      const assetRef = await saveBenchGelAsset(file);
      const targetName = syncedConstruct?.name ?? "pET28a-eGFP";
      const embed = serializeGelEmbed(targetName, ["EcoRI", "HindIII"], assetRef);
      insertSnippetAtCaret(`\n${embed}\n`);
      addToast({
        kind: "success",
        title: "Inserted bench gel photo embed",
      });
    } catch (err) {
      addToast({
        kind: "error",
        title: "Failed to attach bench gel image",
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const startSplitResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    setDraggingSplit(true);

    const onMove = (ev: PointerEvent) => {
      if (rect.width <= 0) return;
      const ratio = (ev.clientX - rect.left) / rect.width;
      setSplitRatio(Math.max(0.4, Math.min(0.78, ratio)));
    };
    const cleanup = () => {
      setDraggingSplit(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  // Studio Map Cut Sites + LIMS info for synced construct
  const studioCutSites = useMemo(() => {
    if (!syncedConstruct || syncedConstruct.moleculeType === "protein") return [];
    try {
      return findRestrictionSites(syncedConstruct, {
        enzymeNames: activeEnzymes.length > 0 ? activeEnzymes : undefined,
        uniqueOnly: true,
        includeBlocked: true,
      });
    } catch {
      return [];
    }
  }, [syncedConstruct, activeEnzymes]);

  const syncedLimsLocation = useMemo(() => {
    if (!syncedConstruct) return null;
    return lookupLimsReagentLocation(syncedConstruct.name, constructs, limsDb);
  }, [syncedConstruct, constructs, limsDb]);

  // Render full Markdown preview with standalone Bio-Embeds & Reaction Tables
  const renderNotebookPreview = () => {
    if (!activeNote) return null;
    const content = activeNote.content.replace(/\r\n/g, "\n");
    const lines = content.split("\n");
    const blocks: React.ReactNode[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      // Standalone bio-embed token on its own line (`![[...]]`)
      if (trimmed.startsWith("![[")) {
        const embedsOnLine = findBioEmbedsInMarkdown(trimmed);
        if (embedsOnLine.length === 1 && embedsOnLine[0].start === 0 && embedsOnLine[0].end === trimmed.length) {
          const spec = embedsOnLine[0].spec;
          if (spec.kind === "reaction") {
            blocks.push(
              <ReactionTableBlock
                key={`rxn-${i}`}
                spec={spec.reaction}
                rawToken={spec.raw}
                constructs={constructs}
                theme={theme}
                onSaveReaction={handleSaveReactionEmbed}
                onSelectConstruct={handleFocusConstructById}
                onOpenRegistryEntity={openLimsEntity}
                onCopyText={(txt, lbl) => void copyToClipboard(txt, lbl)}
              />,
            );
          } else {
            blocks.push(
              <LiveBioEmbedBlock
                key={`embed-${i}`}
                spec={spec}
                constructs={constructs}
                oligos={oligos}
                activeEnzymes={activeEnzymes}
                verificationReports={verificationReports}
                theme={theme}
                fontPreset={fontPreset}
                colorBlindSafe={colorBlindSafe}
                onSelectConstruct={handleFocusConstructById}
                onOpenConstructInStudio={handleOpenInStudio}
                onAttachBenchGel={handleAttachBenchGel}
                onCopyText={(txt, lbl) => void copyToClipboard(txt, lbl)}
                loadBenchGelAsset={loadBenchGelAssetDataUrl}
              />,
            );
          }
          i++;
          continue;
        }
      }

      // Fenced code block
      if (trimmed.startsWith("```")) {
        const codeLines: string[] = [];
        const startLine = i;
        i++;
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        blocks.push(
          <pre
            key={`code-${startLine}`}
            className={`my-2 overflow-x-auto rounded-lg border p-3 font-mono text-[11px] leading-relaxed ${
              t.isDark
                ? "border-white/10 bg-[#0B0D12] text-slate-200"
                : "border-slate-200 bg-slate-100 text-slate-800"
            }`}
          >
            <code>{codeLines.join("\n")}</code>
          </pre>,
        );
        continue;
      }

      if (trimmed === "") {
        i++;
        continue;
      }

      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        blocks.push(
          <hr
            key={`hr-${i}`}
            className={`my-3 border-0 border-t ${
              t.isDark ? "border-white/10" : "border-slate-200"
            }`}
          />,
        );
        i++;
        continue;
      }

      // Headings (#..####)
      const hMatch = /^(#{1,4})\s+(.*)$/.exec(line);
      if (hMatch) {
        const level = hMatch[1].length;
        const cls =
          level === 1
            ? `mt-3 mb-1.5 text-base font-bold tracking-tight ${t.textPrimary}`
            : level === 2
              ? `mt-3 mb-1 text-sm font-semibold ${t.textPrimary}`
              : `mt-2 mb-1 text-xs font-semibold ${t.textSecondary}`;
        blocks.push(
          <div key={`h-${i}`} className={cls}>
            {renderInlineMarkdown(
              hMatch[2],
              constructs,
              registryEntities,
              t.isDark,
              handleFocusConstructByName,
              openLimsEntity,
              `h-${i}`,
            )}
          </div>,
        );
        i++;
        continue;
      }

      // Markdown Pipe Table
      if (
        trimmed.startsWith("|") &&
        i + 1 < lines.length &&
        /^\s*\|[\s:-]+\|/.test(lines[i + 1])
      ) {
        const startLine = i;
        const headerCells = trimmed
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map((c) => c.trim());
        i += 2;
        const bodyRows: string[][] = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          bodyRows.push(
            lines[i]
              .trim()
              .replace(/^\|/, "")
              .replace(/\|$/, "")
              .split("|")
              .map((c) => c.trim()),
          );
          i++;
        }
        blocks.push(
          <div
            key={`tbl-${startLine}`}
            className={`my-2.5 overflow-x-auto rounded-lg border ${t.border}`}
          >
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr
                  className={`border-b text-[11px] font-semibold ${
                    t.isDark
                      ? "border-white/10 bg-white/[0.04] text-slate-300"
                      : "border-slate-200 bg-slate-50 text-slate-700"
                  }`}
                >
                  {headerCells.map((hc, ci) => (
                    <th key={ci} className="px-3 py-1.5">
                      {renderInlineMarkdown(
                        hc,
                        constructs,
                        registryEntities,
                        t.isDark,
                        handleFocusConstructByName,
                        openLimsEntity,
                        `th-${startLine}-${ci}`,
                      )}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className={`divide-y ${t.divider}`}>
                {bodyRows.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci} className="px-3 py-1.5 text-[11.5px]">
                        {renderInlineMarkdown(
                          cell,
                          constructs,
                          registryEntities,
                          t.isDark,
                          handleFocusConstructByName,
                          openLimsEntity,
                          `td-${startLine}-${ri}-${ci}`,
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        continue;
      }

      // Blockquote
      if (trimmed.startsWith("> ")) {
        const quoteLines: string[] = [];
        const startLine = i;
        while (i < lines.length && lines[i].trim().startsWith("> ")) {
          quoteLines.push(lines[i].trim().slice(2));
          i++;
        }
        blocks.push(
          <blockquote
            key={`bq-${startLine}`}
            className={`my-2 border-l-2 pl-3 text-xs italic ${
              t.isDark
                ? "border-indigo-400/50 text-slate-300"
                : "border-indigo-400 text-slate-600"
            }`}
          >
            {renderInlineMarkdown(
              quoteLines.join(" "),
              constructs,
              registryEntities,
              t.isDark,
              handleFocusConstructByName,
              openLimsEntity,
              `bq-${startLine}`,
            )}
          </blockquote>,
        );
        continue;
      }

      // Unordered / Task List
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: Array<{ lineIdx: number; text: string; checked?: boolean }> = [];
        const startLine = i;
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          const raw = lines[i].replace(/^\s*[-*+]\s+/, "");
          const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(raw);
          if (taskMatch) {
            items.push({
              lineIdx: i,
              checked: taskMatch[1].toLowerCase() === "x",
              text: taskMatch[2],
            });
          } else {
            items.push({ lineIdx: i, text: raw });
          }
          i++;
        }
        blocks.push(
          <ul key={`ul-${startLine}`} className="my-1.5 space-y-1 pl-4 text-xs leading-relaxed">
            {items.map((item) => (
              <li
                key={`li-${item.lineIdx}`}
                className={
                  item.checked !== undefined
                    ? "list-none -ml-4 flex items-start gap-2"
                    : "list-disc"
                }
              >
                {item.checked !== undefined && (
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={item.checked}
                    onClick={() => handleToggleTaskLine(item.lineIdx)}
                    className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[11px] cursor-pointer ${
                      item.checked
                        ? t.isDark
                          ? "border-emerald-400/60 bg-emerald-500/25 text-emerald-200"
                          : "border-emerald-600 bg-emerald-600 text-white"
                        : t.isDark
                          ? "border-white/25 bg-transparent hover:border-cyan-400"
                          : "border-slate-400 bg-white hover:border-indigo-500"
                    }`}
                  >
                    {item.checked ? "✓" : ""}
                  </button>
                )}
                <span className={item.checked ? "line-through opacity-70" : ""}>
                  {renderInlineMarkdown(
                    item.text,
                    constructs,
                    registryEntities,
                    t.isDark,
                    handleFocusConstructByName,
                    openLimsEntity,
                    `li-${item.lineIdx}`,
                  )}
                </span>
              </li>
            ))}
          </ul>,
        );
        continue;
      }

      // Ordered List
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: Array<{ lineIdx: number; text: string }> = [];
        const startLine = i;
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push({
            lineIdx: i,
            text: lines[i].replace(/^\s*\d+\.\s+/, ""),
          });
          i++;
        }
        blocks.push(
          <ol
            key={`ol-${startLine}`}
            className="my-1.5 list-decimal space-y-1 pl-5 text-xs leading-relaxed"
          >
            {items.map((item) => (
              <li key={`oli-${item.lineIdx}`}>
                {renderInlineMarkdown(
                  item.text,
                  constructs,
                  registryEntities,
                  t.isDark,
                  handleFocusConstructByName,
                  openLimsEntity,
                  `oli-${item.lineIdx}`,
                )}
              </li>
            ))}
          </ol>,
        );
        continue;
      }

      // Paragraph (also splits inline `![[...]]` tokens cleanly if embedded mid-paragraph)
      const paraLines: string[] = [];
      const startLine = i;
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        !lines[i].trim().startsWith("```") &&
        !lines[i].trim().startsWith("![[") &&
        !/^(#{1,4})\s+/.test(lines[i]) &&
        !lines[i].trim().startsWith("> ") &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i++;
      }

      const paraText = paraLines.join(" ");
      const inlineEmbeds = findBioEmbedsInMarkdown(paraText);
      if (inlineEmbeds.length === 0) {
        blocks.push(
          <p key={`p-${startLine}`} className="my-1.5 text-xs leading-relaxed">
            {renderInlineMarkdown(
              paraText,
              constructs,
              registryEntities,
              t.isDark,
              handleFocusConstructByName,
              openLimsEntity,
              `p-${startLine}`,
            )}
          </p>,
        );
      } else {
        let pos = 0;
        const segments: React.ReactNode[] = [];
        inlineEmbeds.forEach((occ, ei) => {
          if (occ.start > pos) {
            segments.push(
              <p key={`pt-${startLine}-${ei}`} className="my-1.5 text-xs leading-relaxed">
                {renderInlineMarkdown(
                  paraText.slice(pos, occ.start),
                  constructs,
                  registryEntities,
                  t.isDark,
                  handleFocusConstructByName,
                  openLimsEntity,
                  `pt-${startLine}-${ei}`,
                )}
              </p>,
            );
          }
          if (occ.spec.kind === "reaction") {
            segments.push(
              <ReactionTableBlock
                key={`pr-${startLine}-${ei}`}
                spec={occ.spec.reaction}
                rawToken={occ.spec.raw}
                constructs={constructs}
                theme={theme}
                onSaveReaction={handleSaveReactionEmbed}
                onSelectConstruct={handleFocusConstructById}
                onOpenRegistryEntity={openLimsEntity}
                onCopyText={(txt, lbl) => void copyToClipboard(txt, lbl)}
              />,
            );
          } else {
            segments.push(
              <LiveBioEmbedBlock
                key={`pe-${startLine}-${ei}`}
                spec={occ.spec}
                constructs={constructs}
                oligos={oligos}
                activeEnzymes={activeEnzymes}
                verificationReports={verificationReports}
                theme={theme}
                fontPreset={fontPreset}
                colorBlindSafe={colorBlindSafe}
                onSelectConstruct={handleFocusConstructById}
                onOpenConstructInStudio={handleOpenInStudio}
                onAttachBenchGel={handleAttachBenchGel}
                onCopyText={(txt, lbl) => void copyToClipboard(txt, lbl)}
                loadBenchGelAsset={loadBenchGelAssetDataUrl}
              />,
            );
          }
          pos = occ.end;
        });
        if (pos < paraText.length) {
          segments.push(
            <p key={`pt-${startLine}-tail`} className="my-1.5 text-xs leading-relaxed">
              {renderInlineMarkdown(
                paraText.slice(pos),
                constructs,
                registryEntities,
                t.isDark,
                handleFocusConstructByName,
                openLimsEntity,
                `pt-${startLine}-tail`,
              )}
            </p>,
          );
        }
        blocks.push(...segments);
      }
    }

    if (blocks.length === 0) {
      return (
        <p className={`text-xs italic ${t.textMuted}`}>
          Empty note — type <code className="font-mono">/</code> to insert live plasmid maps,
          digest gels, QC reports, or reaction stoichiometry tables.
        </p>
      );
    }

    return <div className="space-y-0.5">{blocks}</div>;
  };

  return (
    <div
      ref={containerRef}
      data-view="split-notebook"
      className={`flex h-full w-full min-h-0 overflow-hidden ${
        draggingSplit ? "select-none cursor-col-resize" : ""
      } ${t.isDark ? "bg-[#0B0D12] text-slate-100" : "bg-white text-slate-900"}`}
    >
      {/* LEFT PANE: Full-Canvas ELN Editor & Live Bio-Embed Preview */}
      <div
        style={{ width: studioVisible ? `${(splitRatio * 100).toFixed(2)}%` : "100%" }}
        className="flex h-full min-w-0 flex-col overflow-hidden"
      >
        {/* Top ELN Toolbar */}
        <div
          className={`shrink-0 flex flex-wrap items-center justify-between gap-2 border-b px-3.5 py-2 ${t.headerBg}`}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {/* Note Switcher Popover Trigger */}
            <div className="relative" data-eln-note-switcher>
              <button
                type="button"
                onClick={() => setNoteDrawerOpen((o) => !o)}
                className={`inline-flex max-w-[260px] items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium cursor-pointer ${t.buttonSecondary}`}
                title="Switch or search lab notes"
              >
                <BookOpen className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
                <span className="truncate">
                  {activeNote?.title || "Select Lab Note"}
                </span>
                <span
                  className={`rounded px-1 font-mono text-[10px] ${t.countBadge}`}
                >
                  {notes.length}
                </span>
                <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
              </button>

              {noteDrawerOpen && (
                <div
                  className={`absolute top-full left-0 z-40 mt-1 w-80 rounded-xl p-2 ${t.popoverBg}`}
                >
                  <div className="relative mb-2">
                    <Search
                      className={`pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 ${t.textMuted}`}
                    />
                    <input
                      type="text"
                      value={noteQuery}
                      onChange={(e) => setNoteQuery(e.target.value)}
                      placeholder="Search notes, #tags, [[@construct]]..."
                      autoFocus
                      className={`w-full rounded-md border py-1.5 pr-7 pl-8 text-xs outline-none ${t.inputBg}`}
                    />
                    {noteQuery && (
                      <button
                        type="button"
                        onClick={() => setNoteQuery("")}
                        className={`absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 cursor-pointer ${t.buttonGhost}`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>

                  <div className="max-h-72 overflow-y-auto space-y-1">
                    {filteredNotes.length === 0 ? (
                      <p className={`px-2 py-4 text-center text-xs ${t.textMuted}`}>
                        No matching notes
                      </p>
                    ) : (
                      filteredNotes.map((note) => {
                        const selected = activeNote?.id === note.id;
                        const isConfirm = confirmDeleteId === note.id;
                        return (
                          <div
                            key={note.id}
                            className={`flex items-center justify-between gap-1 rounded-lg border px-2.5 py-1.5 ${
                              selected ? t.cardBgActive : `${t.cardBg} ${t.cardBgHover}`
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => {
                                selectNote(note.id);
                                setNoteDrawerOpen(false);
                              }}
                              className="min-w-0 flex-1 text-left cursor-pointer"
                            >
                              <div className={`truncate text-xs font-medium ${t.textPrimary}`}>
                                {note.title || "Untitled Note"}
                              </div>
                              <div className={`mt-0.5 flex items-center gap-1.5 text-[10.5px] ${t.textMuted}`}>
                                <span>{note.updatedAt.slice(0, 10)}</span>
                                {note.tags.slice(0, 2).map((tg) => (
                                  <span key={tg}>#{tg}</span>
                                ))}
                              </div>
                            </button>

                            {isConfirm ? (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setConfirmDeleteId(null);
                                    deleteNote(note.id);
                                  }}
                                  className="rounded bg-rose-600 p-1 text-white cursor-pointer"
                                  aria-label={`Confirm delete ${note.title}`}
                                >
                                  <Check className="h-3 w-3" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className={`rounded p-1 cursor-pointer ${t.buttonGhost}`}
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(note.id)}
                                aria-label={`Delete ${note.title}`}
                                className={`rounded p-1 cursor-pointer ${t.buttonGhost}`}
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>

            <button
              type="button"
              onClick={() => {
                createNote();
                setEditorMode("split");
              }}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium cursor-pointer ${t.buttonPrimary}`}
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Note</span>
            </button>

            {/* Dated ELN Templates Menu */}
            <div className="relative" data-eln-templates>
              <button
                type="button"
                onClick={() => setTemplatesOpen((o) => !o)}
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium cursor-pointer ${t.buttonSecondary}`}
              >
                <FileText className="h-3.5 w-3.5" />
                <span>Templates</span>
                <ChevronDown className="h-3 w-3 opacity-70" />
              </button>

              {templatesOpen && (
                <div
                  className={`absolute top-full left-0 z-40 mt-1 w-80 rounded-xl p-1.5 ${t.popoverBg}`}
                >
                  <div className={`px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wider ${t.textMuted}`}>
                    Dated Lab Notebook Templates
                  </div>
                  <div className="space-y-1">
                    {ELN_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.id}
                        type="button"
                        onClick={() => handleCreateFromTemplate(tpl.id)}
                        className={`flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors cursor-pointer ${
                          t.isDark
                            ? "hover:bg-white/[0.06] text-slate-200"
                            : "hover:bg-slate-100 text-slate-800"
                        }`}
                      >
                        <div className="min-w-0">
                          <div className="text-xs font-semibold">{tpl.name}</div>
                          <div className={`text-[10.5px] leading-snug ${t.textMuted}`}>
                            {tpl.description}
                          </div>
                        </div>
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] ${
                            t.isDark
                              ? "bg-indigo-500/20 text-indigo-200"
                              : "bg-indigo-50 text-indigo-700"
                          }`}
                        >
                          {tpl.badge}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleExportMarkdown}
              disabled={!activeNote}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium cursor-pointer disabled:opacity-40 ${t.buttonSecondary}`}
              title="Export note as YAML-frontmatter Markdown (.md)"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Export .md</span>
            </button>

            <button
              type="button"
              onClick={() => void handlePushToNotion()}
              disabled={!activeNote || notionBusy || (offline && Boolean(notionConfig.token && notionConfig.defaultParentId))}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium cursor-pointer disabled:opacity-40 ${t.buttonSecondary}`}
              title={
                notionConfig.token && notionConfig.defaultParentId
                  ? "Push active ELN note directly to Notion"
                  : "Copy Notion-ready Markdown (connect Notion token in Settings for 1-click push)"
              }
            >
              {notionBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>Push to Notion</span>
            </button>

            <button
              type="button"
              onClick={() => setStudioVisible((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium cursor-pointer ${t.buttonSecondary}`}
              title={studioVisible ? "Hide Construct Studio pane" : "Show Construct Studio pane"}
            >
              {studioVisible ? (
                <PanelRightClose className="h-3.5 w-3.5" />
              ) : (
                <PanelRightOpen className="h-3.5 w-3.5" />
              )}
              <span className="hidden xl:inline">Studio</span>
            </button>
          </div>
        </div>

        {/* Active Note Title, Tags, Mode & Slash/Link Toolbar */}
        {!activeNote ? (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <BookOpen className={`mb-3 h-9 w-9 ${t.textMuted}`} />
            <h3 className={`text-sm font-semibold ${t.textPrimary}`}>
              Split ELN Notebook
            </h3>
            <p className={`mt-1 max-w-sm text-xs ${t.textMuted}`}>
              Create a new lab note or start from a dated molecular cloning or QC template.
            </p>
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={() => createNote()}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium cursor-pointer ${t.buttonPrimary}`}
              >
                <Plus className="h-3.5 w-3.5" />
                Create Blank Note
              </button>
              <button
                type="button"
                onClick={() => handleCreateFromTemplate("daily_log")}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium cursor-pointer ${t.buttonSecondary}`}
              >
                <Calendar className="h-3.5 w-3.5" />
                Today&apos;s Lab Log
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className={`shrink-0 space-y-2 border-b px-4 py-2.5 ${t.borderSubtle}`}>
              <div className="flex items-center justify-between gap-2">
                <input
                  type="text"
                  value={activeNote.title}
                  onChange={(e) => updateActiveNote({ title: e.target.value })}
                  placeholder="Experiment title..."
                  aria-label="ELN note title"
                  className={`min-w-0 flex-1 bg-transparent text-sm font-bold tracking-tight outline-none ${t.textPrimary}`}
                />
                {vaultFolderPath && (
                  <span
                    title={
                      noteFilesById[activeNote.id] ||
                      `${vaultFolderPath}/notes/...`
                    }
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                      t.isDark
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-emerald-50 text-emerald-800 border border-emerald-200"
                    }`}
                  >
                    <HardDrive className="h-3 w-3" />
                    Vault Synced
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                {/* Tags */}
                <div className="flex flex-wrap items-center gap-1">
                  {activeNote.tags.map((tag) => (
                    <span
                      key={tag}
                      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] ${
                        t.isDark
                          ? "bg-white/[0.07] text-slate-300"
                          : "bg-slate-100 text-slate-700"
                      }`}
                    >
                      <span>#{tag}</span>
                      <button
                        type="button"
                        onClick={() =>
                          updateActiveNote({
                            tags: activeNote.tags.filter((tg) => tg !== tag),
                          })
                        }
                        aria-label={`Remove tag ${tag}`}
                        className="opacity-60 hover:opacity-100 cursor-pointer"
                      >
                        <X className="h-2.5 w-2.5" />
                      </button>
                    </span>
                  ))}
                  {showTagInput ? (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const clean = tagDraft.trim().replace(/^#/, "");
                        if (clean && !activeNote.tags.includes(clean)) {
                          updateActiveNote({ tags: [...activeNote.tags, clean] });
                        }
                        setTagDraft("");
                        setShowTagInput(false);
                      }}
                    >
                      <input
                        type="text"
                        value={tagDraft}
                        onChange={(e) => setTagDraft(e.target.value)}
                        onBlur={() => {
                          if (!tagDraft.trim()) setShowTagInput(false);
                        }}
                        placeholder="tag"
                        autoFocus
                        className={`w-20 rounded border px-1.5 py-0.5 text-[10.5px] outline-none ${t.inputBg}`}
                      />
                    </form>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setShowTagInput(true)}
                      className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] cursor-pointer ${t.buttonGhost}`}
                    >
                      <Tag className="h-2.5 w-2.5" />
                      +tag
                    </button>
                  )}
                </div>

                {/* Editor Modes + Slash / Link triggers */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <div
                    className={`inline-flex items-center rounded-md p-0.5 text-[11px] ${t.segmentedTrack}`}
                  >
                    {(
                      [
                        { id: "edit", label: "Edit", Icon: Edit3 },
                        { id: "split", label: "Split", Icon: Columns2 },
                        { id: "preview", label: "Preview", Icon: Eye },
                      ] as const
                    ).map(({ id, label, Icon }) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setEditorMode(id)}
                        className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium cursor-pointer ${
                          editorMode === id ? t.segmentedActive : t.segmentedInactive
                        }`}
                      >
                        <Icon className="h-3 w-3" />
                        <span>{label}</span>
                      </button>
                    ))}
                  </div>

                  {/* `/` Slash Command Popover Button */}
                  <div className="relative" data-eln-slash-menu>
                    <button
                      type="button"
                      onClick={() => {
                        setSlashTriggerStart(null);
                        setSlashFilter("");
                        setSlashMenuOpen((o) => !o);
                        setLinkMenuOpen(false);
                      }}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium cursor-pointer ${t.buttonSecondary}`}
                      title="Insert live bio-embed or protocol header (/)"
                    >
                      <Slash className="h-3 w-3" />
                      <span>Insert Block</span>
                    </button>

                    {slashMenuOpen && (
                      <div
                        role="listbox"
                        aria-label="Slash commands"
                        className={`absolute top-full right-0 z-40 mt-1 w-72 rounded-xl p-1.5 ${t.popoverBg}`}
                      >
                        <div className={`px-2 py-1 text-[10px] font-semibold uppercase tracking-wider ${t.textMuted}`}>
                          Bio-Embed Slash Commands
                        </div>
                        {filteredSlashCommands.length === 0 ? (
                          <div className={`px-2 py-2 text-xs ${t.textMuted}`}>
                            No matching command
                          </div>
                        ) : (
                          filteredSlashCommands.map((cmd, idx) => {
                            const Icon = cmd.Icon;
                            const highlighted = idx === slashSelectedIdx;
                            return (
                              <button
                                key={cmd.id}
                                type="button"
                                onClick={() => handleApplySlashCommand(cmd)}
                                className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs cursor-pointer ${
                                  highlighted
                                    ? t.isDark
                                      ? "bg-indigo-500/25 text-white"
                                      : "bg-indigo-50 text-indigo-900"
                                    : t.isDark
                                      ? "text-slate-200 hover:bg-white/[0.06]"
                                      : "text-slate-800 hover:bg-slate-100"
                                }`}
                              >
                                <span className="flex items-center gap-2 min-w-0">
                                  <Icon className="h-3.5 w-3.5 shrink-0 text-cyan-400" />
                                  <span className="truncate font-medium">{cmd.label}</span>
                                </span>
                                <span className={`shrink-0 font-mono text-[10px] ${t.textMuted}`}>
                                  {cmd.hint}
                                </span>
                              </button>
                            );
                          })
                        )}
                      </div>
                    )}
                  </div>

                  {/* `[[@` Link Construct / LIMS Autocomplete Button */}
                  <div className="relative" data-eln-link-menu>
                    <button
                      type="button"
                      onClick={() => {
                        setLinkTriggerStart(null);
                        setLinkFilter("");
                        setLinkMenuOpen((o) => !o);
                        setSlashMenuOpen(false);
                      }}
                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium cursor-pointer ${
                        t.isDark
                          ? "border-cyan-400/30 bg-cyan-500/12 text-cyan-200 hover:bg-cyan-500/20"
                          : "border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100"
                      }`}
                    >
                      <AtSign className="h-3 w-3" />
                      <span>Link [[@]]</span>
                    </button>

                    {linkMenuOpen && (
                      <div
                        role="listbox"
                        aria-label="Link construct or LIMS entity"
                        className={`absolute top-full right-0 z-40 mt-1 w-72 rounded-xl p-1.5 ${t.popoverBg}`}
                      >
                        <input
                          type="text"
                          value={linkFilter}
                          onChange={(e) => setLinkFilter(e.target.value)}
                          placeholder="Filter constructs or PLM / OLG / STR IDs..."
                          autoFocus={linkTriggerStart === null}
                          className={`mb-1.5 w-full rounded border px-2 py-1 text-[11px] outline-none ${t.inputBg}`}
                        />
                        <div className="max-h-56 overflow-y-auto space-y-0.5">
                          {filteredLinkSuggestions.length === 0 ? (
                            <p className={`px-2 py-2 text-center text-[11px] ${t.textMuted}`}>
                              No matching constructs or LIMS items
                            </p>
                          ) : (
                            filteredLinkSuggestions.map((item, idx) => {
                              const highlighted = idx === linkSelectedIdx;
                              return (
                                <button
                                  key={item.key}
                                  type="button"
                                  onClick={() => handleApplyWikilink(item.insertValue)}
                                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs cursor-pointer ${
                                    highlighted
                                      ? t.isDark
                                        ? "bg-indigo-500/25 text-white"
                                        : "bg-indigo-50 text-indigo-900"
                                      : t.isDark
                                        ? "text-slate-200 hover:bg-white/[0.06]"
                                        : "text-slate-800 hover:bg-slate-100"
                                  }`}
                                >
                                  {item.kind === "construct" ? (
                                    <>
                                      <span className="truncate font-medium">
                                        {item.construct.name}
                                      </span>
                                      <span className={`font-mono text-[10px] ${t.textMuted}`}>
                                        {formatBpLength(item.construct)}
                                      </span>
                                    </>
                                  ) : (
                                    <>
                                      <span className="flex min-w-0 items-center gap-1.5">
                                        <span className="font-mono text-[10px] font-semibold text-emerald-400">
                                          {item.entity.registryId}
                                        </span>
                                        <span className="truncate">{item.entity.name}</span>
                                      </span>
                                      <span className={`font-mono text-[10px] ${t.textMuted}`}>
                                        {item.entity.prefix}
                                      </span>
                                    </>
                                  )}
                                </button>
                              );
                            })
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>

            {/* Editor + Live Bio-Embed Preview Split Body */}
            <div
              className={`min-h-0 flex-1 grid overflow-hidden ${
                editorMode === "split" ? "grid-cols-1 lg:grid-cols-2" : "grid-cols-1"
              }`}
            >
              {(editorMode === "edit" || editorMode === "split") && (
                <div
                  className={`flex min-h-0 flex-col overflow-hidden ${
                    editorMode === "split" ? `border-b lg:border-b-0 lg:border-r ${t.borderSubtle}` : ""
                  }`}
                >
                  <textarea
                    ref={textareaRef}
                    value={activeNote.content}
                    onChange={handleContentChange}
                    onKeyDown={handleEditorKeyDown}
                    onDrop={(e) => void handleEditorDrop(e)}
                    placeholder={
                      "Write Markdown notes...\n\n• Type `/` to insert plasmid maps, digest gels, QC reports, or reaction calculators\n• Type `[[@` to link constructs or LIMS Registry IDs (`PLM-0001`, `OLG-0001`)\n• Drop `.png` / `.jpg` bench gel photos directly onto the editor"
                    }
                    aria-label="ELN note markdown editor"
                    spellCheck={false}
                    className={`h-full w-full flex-1 resize-none bg-transparent p-4 font-mono text-xs leading-relaxed outline-none ${t.textPrimary} placeholder:text-slate-500`}
                  />
                </div>
              )}

              {(editorMode === "preview" || editorMode === "split") && (
                <div className={`min-h-0 overflow-y-auto px-5 py-4 ${t.textSecondary}`}>
                  {renderNotebookPreview()}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Resizable Divider */}
      {studioVisible && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize notebook and construct studio split"
          aria-valuenow={Math.round(splitRatio * 100)}
          aria-valuemin={40}
          aria-valuemax={78}
          tabIndex={0}
          onPointerDown={startSplitResize}
          onDoubleClick={() => setSplitRatio(0.6)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              setSplitRatio((r) => Math.max(0.4, r - 0.03));
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              setSplitRatio((r) => Math.min(0.78, r + 0.03));
            }
          }}
          className={`w-1.5 shrink-0 cursor-col-resize relative group transition-colors ${
            draggingSplit
              ? "bg-indigo-500/60"
              : t.isDark
                ? "bg-white/[0.04] hover:bg-indigo-500/40"
                : "bg-slate-200/70 hover:bg-indigo-500/35"
          }`}
        />
      )}

      {/* RIGHT PANE: Synced Live Construct Studio */}
      {studioVisible && (
        <aside
          aria-label="Synced Construct Studio"
          style={{ width: `${((1 - splitRatio) * 100).toFixed(2)}%` }}
          className={`flex h-full min-w-[260px] flex-col overflow-hidden border-l ${
            t.isDark
              ? "border-white/10 bg-[#0E1118]/90"
              : "border-slate-200 bg-slate-50/75"
          }`}
        >
          <div
            className={`shrink-0 flex items-center justify-between gap-2 border-b px-3.5 py-2.5 ${t.borderSubtle}`}
          >
            <div className="flex min-w-0 items-center gap-2">
              <Dna
                className={`h-4 w-4 shrink-0 ${
                  t.isDark ? "text-cyan-300" : "text-indigo-600"
                }`}
              />
              <span className={`text-xs font-semibold tracking-tight ${t.textPrimary}`}>
                Live Construct Studio
              </span>
            </div>

            <select
              aria-label="Select construct for live studio"
              value={syncedConstruct?.id ?? ""}
              onChange={(e) => {
                if (e.target.value) handleFocusConstructById(e.target.value);
              }}
              className={`max-w-[180px] rounded-md border px-2 py-1 text-[11px] font-medium ${t.inputBg}`}
            >
              {constructs.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({formatBpLength(c)})
                </option>
              ))}
            </select>
          </div>

          {!syncedConstruct ? (
            <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-slate-500">
              Open or import a construct to inspect it alongside your lab notes.
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto p-3.5 space-y-3">
              {/* Construct Header Summary Card */}
              <div
                className={`rounded-xl border p-3 space-y-2 ${t.cardBg}`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <h3 className={`truncate text-sm font-bold ${t.textPrimary}`}>
                      {syncedConstruct.name}
                    </h3>
                    <div className={`mt-0.5 flex flex-wrap items-center gap-2 font-mono text-[11px] ${t.textMuted}`}>
                      <span>{formatBpLength(syncedConstruct)}</span>
                      <span className="capitalize">{syncedConstruct.topology}</span>
                      {syncedConstruct.moleculeType !== "protein" && (
                        <span>
                          GC {gcContent(syncedConstruct.sequence).toFixed(1)}%
                        </span>
                      )}
                    </div>
                  </div>
                  <VerificationStatusIcon
                    status={resolveVerificationStatus(syncedConstruct)}
                    isDark={t.isDark}
                    size="sm"
                  />
                </div>

                {syncedLimsLocation && (
                  <button
                    type="button"
                    onClick={() => openLimsEntity(syncedLimsLocation.entity.id)}
                    className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-medium cursor-pointer ${
                      t.isDark
                        ? "border-emerald-400/35 bg-emerald-500/15 text-emerald-200"
                        : "border-emerald-300 bg-emerald-50 text-emerald-800"
                    }`}
                  >
                    <MapPin className="h-3 w-3" />
                    <span className="font-mono font-semibold">
                      {syncedLimsLocation.entity.registryId}
                    </span>
                    <span>{syncedLimsLocation.badgeText}</span>
                    {syncedLimsLocation.stockConcNgUl && (
                      <span className="font-mono">
                        · {syncedLimsLocation.stockConcNgUl} ng/µL
                      </span>
                    )}
                  </button>
                )}

                {/* Quick Studio Actions */}
                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  <button
                    type="button"
                    onClick={() => handleOpenInStudio(syncedConstruct.id)}
                    className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-semibold cursor-pointer ${t.buttonPrimary}`}
                  >
                    <Columns2 className="h-3 w-3" />
                    <span>Open in Split Studio</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenInStudio(syncedConstruct.id, "verify")}
                    className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-medium cursor-pointer ${t.buttonSecondary}`}
                  >
                    <ShieldCheck className="h-3 w-3" />
                    <span>Verify</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      selectConstruct(syncedConstruct.id);
                      if (onLaunchCloningWizard) {
                        onLaunchCloningWizard(syncedConstruct.id);
                      } else {
                        openWizard("golden_gate");
                      }
                    }}
                    className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1.5 text-[11px] font-medium cursor-pointer ${t.buttonSecondary}`}
                  >
                    <GitMerge className="h-3 w-3" />
                    <span>Clone</span>
                  </button>
                </div>
              </div>

              {/* Live Canvas Map */}
              {syncedConstruct.moleculeType !== "protein" &&
                syncedConstruct.sequence.length > 0 && (
                  <div className={`overflow-hidden rounded-xl border ${t.border}`}>
                    {syncedConstruct.topology === "circular" ? (
                      <CircularMapCanvas
                        construct={syncedConstruct}
                        cutSites={studioCutSites}
                        verification={verificationReports[syncedConstruct.id] ?? null}
                        theme={theme}
                        fontPreset={fontPreset}
                        colorBlindSafe={colorBlindSafe}
                        showEnzymes
                        uniqueCuttersOnly
                        showPrimers
                        showLabels
                        showVerificationRing={Boolean(verificationReports[syncedConstruct.id])}
                        showZoomControls
                        className="h-[280px] w-full"
                      />
                    ) : (
                      <LinearMapCanvas
                        construct={syncedConstruct}
                        cutSites={studioCutSites}
                        theme={theme}
                        fontPreset={fontPreset}
                        colorBlindSafe={colorBlindSafe}
                        showEnzymes
                        uniqueCuttersOnly
                        showPrimers
                        className="h-[210px] w-full"
                      />
                    )}
                  </div>
                )}

              {/* 1-Click Embed Insertion into Active Note */}
              {activeNote && (
                <div className={`rounded-xl border p-2.5 space-y-1.5 ${t.cardBg}`}>
                  <div className={`flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider ${t.textMuted}`}>
                    <Sparkles className="h-3 w-3 text-indigo-400" />
                    <span>Embed into Active Note</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { label: "+ Map", token: `![[map:${syncedConstruct.name}]]` },
                        { label: "+ Gel", token: `![[gel:${syncedConstruct.name}:EcoRI,HindIII]]` },
                        { label: "+ Verify", token: `![[verify:${syncedConstruct.name}]]` },
                        { label: "+ Oligos", token: `![[oligos:${syncedConstruct.name}]]` },
                        {
                          label: "+ Reaction",
                          token: serializeReactionEmbed({
                            title: `Reaction Mix (${syncedConstruct.name})`,
                            totalVolumeUl: 20,
                            masterMixLabel: "2X Master Mix",
                            masterMixVolumeUl: 10,
                            rows: [
                              {
                                id: `rxn-${Date.now().toString(36)}`,
                                label: syncedConstruct.name,
                                ref: `[[@${syncedConstruct.name}]]`,
                                lengthBp: syncedConstruct.sequence.length,
                                targetFmol: 50,
                                stockConcNgUl: syncedLimsLocation?.stockConcNgUl ?? 100,
                              },
                            ],
                          }),
                        },
                      ] as const
                    ).map((item) => (
                      <button
                        key={item.label}
                        type="button"
                        onClick={() => insertSnippetAtCaret(`\n${item.token}\n`)}
                        className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${t.buttonSecondary}`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Compact Feature & Primer Quick-Reference */}
              <div className={`rounded-xl border p-3 space-y-2 ${t.cardBg}`}>
                <div className="flex items-center justify-between text-[11px]">
                  <span className={`font-semibold ${t.textSecondary}`}>
                    Features ({syncedConstruct.features.length})
                  </span>
                  <span className={`font-mono ${t.textMuted}`}>
                    {syncedConstruct.primers.length} primers
                  </span>
                </div>
                {syncedConstruct.features.length === 0 ? (
                  <p className={`text-[11px] ${t.textMuted}`}>No annotated features.</p>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    {syncedConstruct.features.slice(0, 14).map((f) => (
                      <span
                        key={f.id}
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] ${
                          t.isDark
                            ? "bg-white/[0.06] text-slate-200"
                            : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        <span
                          className="h-2 w-2 rounded-full"
                          style={{ backgroundColor: f.color || "#6366F1" }}
                        />
                        <span className="max-w-[130px] truncate">{f.name}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </aside>
      )}
    </div>
  );
};
