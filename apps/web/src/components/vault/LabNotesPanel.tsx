import React, { useEffect, useMemo, useRef, useState } from "react";
import { saveExportFile } from "../../lib/file-export";
import type { Construct, VerificationStatus } from "@pstash/bio-core";
import type { RegistryEntity } from "@pstash/lims-core";
import {
  LIMS_STORAGE_KEY,
  LIMS_UPDATED_EVENT,
  loadOrCreateLimsDb,
} from "../lims/LimsWorkspaceModal";
import {
  AtSign,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Columns2,
  Download,
  Edit3,
  Eye,
  Maximize2,
  Plus,
  Search,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { useWorkbenchStore } from "../../store/workbench-store";
import { parseBioEmbedToken } from "../eln/eln-utils";
import {
  type LabNote,
  type LabNotesPanelProps,
  formatBpLength,
  resolveVerificationStatus,
} from "./types";
import { getRailTheme } from "./themeClasses";
import { VerificationStatusIcon } from "../common";
import { ExternalLinkAnchor } from "../common/ExternalLinkAnchor";

type EditorViewMode = "edit" | "preview" | "split";

const WIKILINK_REGEX = /\[\[@([^\]]+)\]\]/g;

/**
 * Extract unique construct names referenced via `[[@ConstructName]]` wikilinks
 * inside a Markdown lab note (including Benchling-migrated ELN entries).
 */
export function extractLinkedConstructNames(markdown: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  const re = new RegExp(WIKILINK_REGEX.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(markdown)) !== null) {
    const name = match[1].trim();
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase());
      names.push(name);
    }
  }
  return names;
}

function normalizeConstructKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\.(dna|gb|gbk|ape|fa|fasta|pstash\.json)$/i, "");
}

function findConstructByName(
  constructs: Construct[],
  targetName: string,
): Construct | undefined {
  const exactLower = targetName.trim().toLowerCase();
  const exact = constructs.find((c) => c.name.trim().toLowerCase() === exactLower);
  if (exact) return exact;
  const normTarget = normalizeConstructKey(targetName);
  return constructs.find((c) => normalizeConstructKey(c.name) === normTarget);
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

function loadRegistryEntitiesFromStorage(constructs: Construct[]): RegistryEntity[] {
  try {
    return loadOrCreateLimsDb(constructs)
      .listEntities()
      .filter((e) => e.status !== "archived");
  } catch {
    return [];
  }
}

function getRegistryPillTone(
  prefix: string,
  isDark: boolean,
): { container: string; badge: string } {
  const upper = prefix.toUpperCase();
  if (upper === "STR") {
    return isDark
      ? {
          container:
            "border-emerald-400/35 bg-emerald-500/15 text-emerald-100 hover:border-emerald-300/60 hover:bg-emerald-500/25",
          badge: "bg-emerald-500/25 text-emerald-200",
        }
      : {
          container:
            "border-emerald-300 bg-emerald-50 text-emerald-900 hover:border-emerald-400 hover:bg-emerald-100",
          badge: "bg-emerald-100 text-emerald-800",
        };
  }
  if (upper === "OLG") {
    return isDark
      ? {
          container:
            "border-cyan-400/35 bg-cyan-500/15 text-cyan-100 hover:border-cyan-300/60 hover:bg-cyan-500/25",
          badge: "bg-cyan-500/25 text-cyan-200",
        }
      : {
          container:
            "border-cyan-300 bg-cyan-50 text-cyan-900 hover:border-cyan-400 hover:bg-cyan-100",
          badge: "bg-cyan-100 text-cyan-800",
        };
  }
  if (upper === "PLM") {
    return isDark
      ? {
          container:
            "border-indigo-400/35 bg-indigo-500/15 text-indigo-100 hover:border-indigo-300/60 hover:bg-indigo-500/25",
          badge: "bg-indigo-500/25 text-indigo-200",
        }
      : {
          container:
            "border-indigo-300 bg-indigo-50 text-indigo-900 hover:border-indigo-400 hover:bg-indigo-100",
          badge: "bg-indigo-100 text-indigo-800",
        };
  }
  if (upper === "CLN" || upper === "PRT") {
    return isDark
      ? {
          container:
            "border-purple-400/35 bg-purple-500/15 text-purple-100 hover:border-purple-300/60 hover:bg-purple-500/25",
          badge: "bg-purple-500/25 text-purple-200",
        }
      : {
          container:
            "border-purple-300 bg-purple-50 text-purple-900 hover:border-purple-400 hover:bg-purple-100",
          badge: "bg-purple-100 text-purple-800",
        };
  }
  return isDark
    ? {
        container:
          "border-amber-400/35 bg-amber-500/15 text-amber-100 hover:border-amber-300/60 hover:bg-amber-500/25",
        badge: "bg-amber-500/25 text-amber-200",
      }
    : {
        container:
          "border-amber-300 bg-amber-50 text-amber-900 hover:border-amber-400 hover:bg-amber-100",
        badge: "bg-amber-100 text-amber-800",
      };
}

type WikilinkSuggestion =
  | { kind: "construct"; key: string; insertValue: string; construct: Construct }
  | { kind: "registry"; key: string; insertValue: string; entity: RegistryEntity };

function formatNoteTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffMs = Date.now() - d.getTime();
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function VerificationDot({
  status,
  isDark,
}: {
  status: VerificationStatus;
  isDark: boolean;
}) {
  return <VerificationStatusIcon status={status} isDark={isDark} size="xs" />;
}

/**
 * Clickable jewel-toned pill rendered for every `[[@ConstructName]]` or
 * `[[@STR-0001]]` LIMS Registry wikilink in Markdown ELN notes.
 */
function PlasmidWikilinkPill({
  name,
  construct,
  registryEntity,
  isDark,
  onClick,
  onOpenRegistryEntity,
}: {
  name: string;
  construct: Construct | undefined;
  registryEntity?: RegistryEntity;
  isDark: boolean;
  onClick: (targetName: string) => void;
  onOpenRegistryEntity?: (entityId: string) => void;
}) {
  if (!construct && registryEntity) {
    const tone = getRegistryPillTone(registryEntity.prefix, isDark);
    return (
      <button
        type="button"
        onClick={() =>
          onOpenRegistryEntity
            ? onOpenRegistryEntity(registryEntity.id)
            : onClick(registryEntity.name)
        }
        title={`Open ${registryEntity.registryId} · ${registryEntity.name} in LIMS Registry`}
        className={`mx-0.5 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 align-baseline text-[11px] font-medium transition-all cursor-pointer ${tone.container}`}
      >
        <span
          className={`rounded px-1 py-0.2 font-mono text-[9.5px] font-semibold uppercase tracking-wide ${tone.badge}`}
        >
          {registryEntity.registryId}
        </span>
        <span className="max-w-[140px] truncate">{registryEntity.name}</span>
      </button>
    );
  }

  if (!construct) {
    return (
      <button
        type="button"
        onClick={() => onClick(name)}
        title={`Construct or Registry entity "${name}" not currently found`}
        className={`mx-0.5 inline-flex items-center gap-1 rounded-full border border-dashed px-2 py-0.5 align-baseline text-[11px] font-medium transition-colors cursor-pointer ${
          isDark
            ? "border-amber-400/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20"
            : "border-amber-400 bg-amber-50 text-amber-800 hover:bg-amber-100"
        }`}
      >
        <AtSign className="h-2.5 w-2.5 shrink-0 opacity-75" />
        <span>{name}</span>
      </button>
    );
  }

  const status = resolveVerificationStatus(construct);
  const lengthLabel = formatBpLength(construct);
  const isCircular = construct.topology === "circular";

  return (
    <button
      type="button"
      onClick={() => onClick(construct.name)}
      title={`Open ${construct.name} (${lengthLabel}, ${construct.topology}, ${status})`}
      className={`mx-0.5 inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 align-baseline text-[11px] font-medium transition-all cursor-pointer ${
        isDark
          ? "border-indigo-400/35 bg-gradient-to-r from-indigo-500/20 via-cyan-500/15 to-indigo-500/20 text-indigo-100 hover:border-cyan-300/60 hover:from-indigo-500/30 hover:via-cyan-500/25 shadow-[0_1px_6px_rgba(79,70,229,0.2)]"
          : "border-indigo-300 bg-gradient-to-r from-indigo-50 via-sky-50 to-indigo-50 text-indigo-900 hover:border-indigo-400 hover:from-indigo-100 hover:via-sky-100 shadow-2xs"
      }`}
    >
      <span
        className={`h-2 w-2 shrink-0 rounded-full border ${
          isCircular
            ? isDark
              ? "border-cyan-300 bg-cyan-400/25"
              : "border-cyan-600 bg-cyan-500/20"
            : isDark
              ? "rounded-none border-amber-300 bg-amber-400/25"
              : "rounded-none border-amber-600 bg-amber-500/20"
        }`}
      />
      <span className="max-w-[140px] truncate">{construct.name}</span>
      <span
        className={`font-mono text-[11px] tabular-nums ${
          isDark ? "text-cyan-200/90" : "text-indigo-800"
        }`}
      >
        {lengthLabel}
      </span>
      <VerificationDot status={status} isDark={isDark} />
    </button>
  );
}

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

/**
 * Pure React inline Markdown + `[[@ConstructName]]` / `[[@STR-0001]]` parser (zero dangerouslySetInnerHTML).
 */
function renderInlineMarkdown(
  text: string,
  constructs: Construct[],
  isDark: boolean,
  onOpenConstructByName: (name: string) => void,
  keyPrefix: string,
  registryEntities: RegistryEntity[] = [],
  onOpenRegistryEntity?: (entityId: string) => void,
): React.ReactNode[] {
  const tokenRegex =
    /(\[\[@[^\]]+\]\]|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;

  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-tok-${tokenIdx++}`;

    if (token.startsWith("[[@") && token.endsWith("]]")) {
      const refName = token.slice(3, -2).trim();
      const matched = findConstructByName(constructs, refName);
      const matchedEntity = matched
        ? undefined
        : findRegistryEntity(registryEntities, refName);
      nodes.push(
        <PlasmidWikilinkPill
          key={key}
          name={refName}
          construct={matched}
          registryEntity={matchedEntity}
          isDark={isDark}
          onClick={onOpenConstructByName}
          onOpenRegistryEntity={onOpenRegistryEntity}
        />,
      );
    } else if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code
          key={key}
          className={`rounded px-1 py-0.5 font-mono text-[10.5px] ${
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
            isDark,
            onOpenConstructByName,
            key,
            registryEntities,
            onOpenRegistryEntity,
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
            isDark,
            onOpenConstructByName,
            key,
            registryEntities,
            onOpenRegistryEntity,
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
              isDark
                ? "text-cyan-300 hover:text-cyan-200"
                : "text-indigo-600 hover:text-indigo-500"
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

function MarkdownPreview({
  content,
  constructs,
  registryEntities = [],
  isDark,
  onOpenConstructByName,
  onOpenRegistryEntity,
  onToggleTaskLine,
  onExpandToNotebook,
}: {
  content: string;
  constructs: Construct[];
  registryEntities?: RegistryEntity[];
  isDark: boolean;
  onOpenConstructByName: (name: string) => void;
  onOpenRegistryEntity?: (entityId: string) => void;
  onToggleTaskLine?: (lineIdx: number) => void;
  onExpandToNotebook?: () => void;
}) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Standalone live bio-embed token (`![[...]]`)
    if (line.trim().startsWith("![[") && line.trim().endsWith("]]")) {
      const parsedEmbed = parseBioEmbedToken(line.trim());
      if (parsedEmbed) {
        const label =
          parsedEmbed.kind === "map"
            ? `Live Plasmid Map: ${parsedEmbed.constructName}`
            : parsedEmbed.kind === "verify"
              ? `Verification QC: ${parsedEmbed.constructName}`
              : parsedEmbed.kind === "gel"
                ? `Digest Gel: ${parsedEmbed.constructName}${parsedEmbed.enzymes.length > 0 ? ` (${parsedEmbed.enzymes.join("+")})` : ""}`
                : parsedEmbed.kind === "oligos"
                  ? `Oligo Table: ${parsedEmbed.constructName}`
                  : `Reaction Mix: ${parsedEmbed.reaction.title}`;
        blocks.push(
          <button
            key={`embed-${i}`}
            type="button"
            onClick={() => {
              if (onExpandToNotebook) {
                onExpandToNotebook();
              } else {
                useWorkbenchStore.getState().setViewMode("notebook");
              }
            }}
            title="Expand into full-canvas Split Notebook to interact with this live bio-embed"
            className={`my-1.5 flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left text-[11px] font-medium cursor-pointer transition-colors ${
              isDark
                ? "border-indigo-400/30 bg-indigo-500/12 text-indigo-100 hover:bg-indigo-500/20"
                : "border-indigo-200 bg-indigo-50 text-indigo-900 hover:bg-indigo-100"
            }`}
          >
            <span className="truncate">{label}</span>
            <span className="inline-flex shrink-0 items-center gap-1 text-[10px] opacity-80">
              <Maximize2 className="h-2.5 w-2.5" />
              Expand
            </span>
          </button>,
        );
        i++;
        continue;
      }
    }

    // Fenced code block
    if (line.trim().startsWith("```")) {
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
          className={`my-2 overflow-x-auto rounded-md border p-2 font-mono text-[10.5px] leading-relaxed ${
            isDark
              ? "border-white/10 bg-[#0B0D12] text-slate-200"
              : "border-slate-200 bg-slate-100 text-slate-800"
          }`}
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      blocks.push(
        <hr
          key={`hr-${i}`}
          className={`my-2.5 border-0 border-t ${
            isDark ? "border-white/10" : "border-slate-200"
          }`}
        />,
      );
      i++;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,3})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const body = renderInlineMarkdown(
        headingMatch[2],
        constructs,
        isDark,
        onOpenConstructByName,
        `h-${i}`,
        registryEntities,
        onOpenRegistryEntity,
      );
      const headingClasses =
        level === 1
          ? `mt-2.5 mb-1 text-sm font-semibold tracking-tight ${
              isDark ? "text-slate-50" : "text-slate-900"
            }`
          : level === 2
            ? `mt-2 mb-1 text-xs font-semibold ${
                isDark ? "text-slate-100" : "text-slate-800"
              }`
            : `mt-1.5 mb-0.5 text-[11.5px] font-semibold ${
                isDark ? "text-slate-200" : "text-slate-700"
              }`;
      blocks.push(
        <div key={`h-${i}`} className={headingClasses}>
          {body}
        </div>,
      );
      i++;
      continue;
    }

    // Blockquote
    if (line.trim().startsWith("> ")) {
      const quoteLines: string[] = [];
      const startLine = i;
      while (i < lines.length && lines[i].trim().startsWith("> ")) {
        quoteLines.push(lines[i].trim().slice(2));
        i++;
      }
      blocks.push(
        <blockquote
          key={`bq-${startLine}`}
          className={`my-1.5 border-l-2 pl-2.5 text-[11.5px] italic ${
            isDark
              ? "border-indigo-400/50 text-slate-300"
              : "border-indigo-400 text-slate-600"
          }`}
        >
          {renderInlineMarkdown(
            quoteLines.join(" "),
            constructs,
            isDark,
            onOpenConstructByName,
            `bq-${startLine}`,
            registryEntities,
            onOpenRegistryEntity,
          )}
        </blockquote>,
      );
      continue;
    }

    // Unordered / task list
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
        <ul key={`ul-${startLine}`} className="my-1.5 space-y-1 pl-3.5 text-[11.5px] leading-relaxed">
          {items.map((item) => (
            <li
              key={`li-${item.lineIdx}`}
              className={item.checked !== undefined ? "list-none -ml-3.5 flex items-start gap-1.5" : "list-disc"}
            >
              {item.checked !== undefined && (
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={item.checked}
                  aria-label={`Toggle task: ${item.text}`}
                  onClick={() => onToggleTaskLine?.(item.lineIdx)}
                  className={`mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[11px] cursor-pointer transition-colors ${
                    item.checked
                      ? isDark
                        ? "border-emerald-400/60 bg-emerald-500/25 text-emerald-200 hover:bg-emerald-500/35"
                        : "border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700"
                      : isDark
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
                  isDark,
                  onOpenConstructByName,
                  `li-${item.lineIdx}`,
                  registryEntities,
                  onOpenRegistryEntity,
                )}
              </span>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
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
          className="my-1.5 list-decimal space-y-1 pl-4 text-[11.5px] leading-relaxed"
        >
          {items.map((item) => (
            <li key={`oli-${item.lineIdx}`}>
              {renderInlineMarkdown(
                item.text,
                constructs,
                isDark,
                onOpenConstructByName,
                `oli-${item.lineIdx}`,
                registryEntities,
                onOpenRegistryEntity,
              )}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    const startLine = i;
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("```") &&
      !/^(#{1,3})\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith("> ") &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*([-*_])\1{2,}\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }

    blocks.push(
      <p key={`p-${startLine}`} className="my-1.5 text-[11.5px] leading-relaxed">
        {renderInlineMarkdown(
          paraLines.join(" "),
          constructs,
          isDark,
          onOpenConstructByName,
          `p-${startLine}`,
          registryEntities,
          onOpenRegistryEntity,
        )}
      </p>,
    );
  }

  if (blocks.length === 0) {
    return (
      <p className={`text-[11px] italic ${isDark ? "text-slate-500" : "text-slate-400"}`}>
        Empty note — switch to Edit and type <code className="font-mono">[[@</code> to link a
        plasmid or Registry entity.
      </p>
    );
  }

  return <div className="space-y-0.5">{blocks}</div>;
}

export const LabNotesPanel: React.FC<
  LabNotesPanelProps & { onExpandToNotebook?: () => void }
> = ({
  notes,
  activeNoteId,
  constructs,
  theme,
  onSelectNote,
  onCreateNote,
  onUpdateNote,
  onDeleteNote,
  onOpenConstructByName,
  registryEntities: registryEntitiesProp,
  onOpenRegistryEntity,
  onExpandToNotebook,
}) => {
  const t = getRailTheme(theme);
  const [query, setQuery] = useState("");
  const [viewMode, setViewMode] = useState<EditorViewMode>("preview");
  const [listExpanded, setListExpanded] = useState(true);
  const [tagDraft, setTagDraft] = useState("");
  const [showTagInput, setShowTagInput] = useState(false);
  const [confirmDeleteNoteId, setConfirmDeleteNoteId] = useState<string | null>(null);

  const [storedRegistryEntities, setStoredRegistryEntities] = useState<RegistryEntity[]>(() =>
    registryEntitiesProp ? [] : loadRegistryEntitiesFromStorage(constructs),
  );

  useEffect(() => {
    if (registryEntitiesProp) return;
    setStoredRegistryEntities(loadRegistryEntitiesFromStorage(constructs));
    if (typeof window === "undefined") return;
    const refresh = () => {
      setStoredRegistryEntities(loadRegistryEntitiesFromStorage(constructs));
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key && e.key !== LIMS_STORAGE_KEY) return;
      refresh();
    };
    window.addEventListener(LIMS_UPDATED_EVENT, refresh);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(LIMS_UPDATED_EVENT, refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, [registryEntitiesProp, constructs]);

  const effectiveRegistryEntities = registryEntitiesProp ?? storedRegistryEntities;

  // `@Insert Plasmid Link` popover & inline `[[@` autocomplete state
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerFilter, setPickerFilter] = useState("");
  const [inlineTriggerStart, setInlineTriggerStart] = useState<number | null>(null);
  const [selectedSuggestionIdx, setSelectedSuggestionIdx] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeNote = useMemo<LabNote | null>(() => {
    if (notes.length === 0) return null;
    return notes.find((n) => n.id === activeNoteId) ?? notes[0] ?? null;
  }, [notes, activeNoteId]);

  // Auto-switch to edit mode when user creates/opens an empty note
  useEffect(() => {
    if (activeNote && activeNote.content.trim() === "") {
      setViewMode("edit");
    }
  }, [activeNote?.id]);

  // Close plasmid picker on outside click
  useEffect(() => {
    if (!pickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-plasmid-picker]")) return;
      setPickerOpen(false);
      setInlineTriggerStart(null);
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [pickerOpen]);

  const filteredNotes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter((n) => {
      if (n.title.toLowerCase().includes(q)) return true;
      if (n.content.toLowerCase().includes(q)) return true;
      if (n.tags.some((tag) => tag.toLowerCase().includes(q))) return true;
      if (n.linkedConstructNames?.some((c) => c.toLowerCase().includes(q))) return true;
      return false;
    });
  }, [notes, query]);

  const activeLinkedNames = useMemo(() => {
    if (!activeNote) return [];
    const parsed = extractLinkedConstructNames(activeNote.content);
    if (parsed.length > 0) return parsed;
    return activeNote.linkedConstructNames ?? [];
  }, [activeNote]);

  const filteredSuggestions = useMemo<WikilinkSuggestion[]>(() => {
    const q = pickerFilter.trim().toLowerCase();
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
    const matchingEntities = effectiveRegistryEntities
      .filter((entity) => {
        if (entity.status === "archived") return false;
        const isDuplicatePlm =
          entity.prefix === "PLM" &&
          Boolean(entity.constructId) &&
          listedConstructIds.has(entity.constructId!);
        if (!q) return !isDuplicatePlm;

        const matchesRegistryId = entity.registryId.toLowerCase().includes(q);
        if (isDuplicatePlm && !matchesRegistryId) return false;

        return (
          matchesRegistryId ||
          entity.name.toLowerCase().includes(q) ||
          entity.prefix.toLowerCase().includes(q) ||
          entity.aliases.some((alias) => alias.toLowerCase().includes(q)) ||
          entity.tags.some((tag) => tag.toLowerCase().includes(q))
        );
      })
      .map<WikilinkSuggestion>((entity) => ({
        kind: "registry",
        key: `r-${entity.id}`,
        insertValue: entity.registryId,
        entity,
      }));

    return [...matchingConstructs, ...matchingEntities];
  }, [constructs, effectiveRegistryEntities, pickerFilter]);

  useEffect(() => {
    setSelectedSuggestionIdx(0);
  }, [pickerFilter, pickerOpen]);

  const updateActiveNote = (patch: Partial<LabNote>) => {
    if (!activeNote) return;
    const nextContent = patch.content ?? activeNote.content;
    const linkedConstructNames = extractLinkedConstructNames(nextContent);
    onUpdateNote({
      ...activeNote,
      ...patch,
      linkedConstructNames,
      updatedAt: new Date().toISOString(),
    });
  };

  const handleContentChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextContent = e.target.value;
    const caret = e.target.selectionStart ?? nextContent.length;
    updateActiveNote({ content: nextContent });

    // Detect inline `[[@query` autocomplete trigger right before cursor
    const beforeCaret = nextContent.slice(0, caret);
    const triggerMatch = /\[\[@([^\]]*)$/.exec(beforeCaret);
    if (triggerMatch) {
      setInlineTriggerStart(caret - triggerMatch[0].length);
      setPickerFilter(triggerMatch[1]);
      setPickerOpen(true);
    } else if (inlineTriggerStart !== null) {
      setInlineTriggerStart(null);
      setPickerOpen(false);
    }
  };

  const insertPlasmidWikilink = (constructName: string) => {
    if (!activeNote) return;
    const insertion = `[[@${constructName}]]`;
    const el = textareaRef.current;

    if (viewMode === "preview") {
      setViewMode("edit");
    }

    if (el) {
      const caret = el.selectionStart ?? activeNote.content.length;
      const selEnd = el.selectionEnd ?? caret;
      const replaceStart = inlineTriggerStart !== null ? inlineTriggerStart : caret;
      const nextContent =
        activeNote.content.slice(0, replaceStart) +
        insertion +
        activeNote.content.slice(selEnd);
      updateActiveNote({ content: nextContent });
      const nextCaret = replaceStart + insertion.length;
      window.requestAnimationFrame(() => {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      });
    } else {
      const separator =
        activeNote.content.length > 0 && !activeNote.content.endsWith(" ") && !activeNote.content.endsWith("\n")
          ? " "
          : "";
      updateActiveNote({ content: `${activeNote.content}${separator}${insertion}` });
    }

    setPickerOpen(false);
    setPickerFilter("");
    setInlineTriggerStart(null);
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!pickerOpen || filteredSuggestions.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedSuggestionIdx((prev) => (prev + 1) % filteredSuggestions.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedSuggestionIdx(
        (prev) =>
          (prev - 1 + filteredSuggestions.length) % filteredSuggestions.length,
      );
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      const target = filteredSuggestions[selectedSuggestionIdx];
      if (target) insertPlasmidWikilink(target.insertValue);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setPickerOpen(false);
      setInlineTriggerStart(null);
    }
  };

  const handleAddTag = (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeNote) return;
    const clean = tagDraft.trim().replace(/^#/, "");
    if (!clean) return;
    if (!activeNote.tags.includes(clean)) {
      updateActiveNote({ tags: [...activeNote.tags, clean] });
    }
    setTagDraft("");
    setShowTagInput(false);
  };

  const handleRemoveTag = (tagToRemove: string) => {
    if (!activeNote) return;
    updateActiveNote({ tags: activeNote.tags.filter((tag) => tag !== tagToRemove) });
  };

  const handleToggleTaskLine = (lineIdx: number) => {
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
  };

  const handleDownloadMarkdown = () => {
    if (!activeNote || typeof document === "undefined") return;
    const safeTitle =
      (activeNote.title || "lab-note")
        .replace(/[^a-zA-Z0-9._-]+/g, "_")
        .replace(/^_+|_+$/g, "") || "lab-note";
    void saveExportFile({
      filename: `${safeTitle}.md`,
      content: activeNote.content,
      mimeType: "text/markdown;charset=utf-8",
    });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Top Bar: + New Note & Search */}
      <div className={`shrink-0 space-y-2 border-b px-3 py-2.5 ${t.borderSubtle}`}>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              onCreateNote();
              setViewMode("edit");
            }}
            className={`inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonPrimary}`}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>New Note</span>
          </button>

          <button
            type="button"
            onClick={() => {
              if (onExpandToNotebook) {
                onExpandToNotebook();
              } else {
                useWorkbenchStore.getState().setViewMode("notebook");
              }
            }}
            title="Expand into full-canvas Split ELN Notebook"
            aria-label="Expand lab notes to full-canvas notebook"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonSecondary}`}
          >
            <Maximize2 className="h-3.5 w-3.5" />
            <span>Expand</span>
          </button>

          <button
            type="button"
            onClick={() => setListExpanded((prev) => !prev)}
            title={listExpanded ? "Collapse notes list" : "Expand notes list"}
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${t.buttonSecondary}`}
          >
            {listExpanded ? (
              <ChevronDown className="h-3.5 w-3.5" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5" />
            )}
            <span className="font-mono tabular-nums text-[11px]">{notes.length}</span>
          </button>
        </div>

        <div className="relative">
          <Search
            className={`pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 ${t.textMuted}`}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search ELN notes, tags, [[@plasmid]]..."
            aria-label="Search lab notes"
            className={`w-full rounded-md border py-1.5 pr-7 pl-8 text-xs outline-none transition-colors ${t.inputBg}`}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery("")}
              aria-label="Clear note search"
              className={`absolute top-1/2 right-1.5 -translate-y-1/2 rounded p-0.5 cursor-pointer ${t.buttonGhost}`}
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>

      {/* Notes List Drawer */}
      {listExpanded && (
        <div
          className={`shrink-0 max-h-44 overflow-y-auto border-b px-2 py-1.5 ${t.borderSubtle}`}
        >
          {notes.length === 0 ? (
            <div className="px-2 py-4 text-center">
              <p className={`text-xs ${t.textMuted}`}>No ELN lab notes yet</p>
            </div>
          ) : filteredNotes.length === 0 ? (
            <div className="px-2 py-3 text-center">
              <p className={`text-xs ${t.textMuted}`}>No notes match &ldquo;{query}&rdquo;</p>
            </div>
          ) : (
            <ul className="space-y-1" aria-label="Lab notes">
              {filteredNotes.map((note) => {
                const isSelected = activeNote?.id === note.id;
                const isConfirmDelete = confirmDeleteNoteId === note.id;
                const linkCount = extractLinkedConstructNames(note.content).length;
                return (
                  <li
                    key={note.id}
                    className={`group rounded-md border px-2 py-1.5 transition-colors ${
                      isSelected ? t.cardBgActive : `${t.cardBg} ${t.cardBgHover}`
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <button
                        type="button"
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => onSelectNote(note.id)}
                        className="flex-1 min-w-0 text-left truncate text-xs font-medium cursor-pointer"
                        title={note.title || "Untitled Note"}
                      >
                        <span className={t.textPrimary}>
                          {note.title || "Untitled Note"}
                        </span>
                      </button>

                      {isConfirmDelete ? (
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDeleteNoteId(null);
                              onDeleteNote(note.id);
                            }}
                            title={`Confirm delete ${note.title || "note"}`}
                            aria-label={`Confirm delete ${note.title || "note"}`}
                            className="rounded bg-rose-600 p-0.5 text-white hover:bg-rose-500 cursor-pointer"
                          >
                            <Check className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteNoteId(null)}
                            title="Cancel delete"
                            aria-label="Cancel delete note"
                            className={`rounded p-0.5 cursor-pointer ${t.buttonGhost}`}
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteNoteId(note.id)}
                          title={`Delete ${note.title || "note"}`}
                          aria-label={`Delete ${note.title || "note"}`}
                          className={`shrink-0 rounded p-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 cursor-pointer ${
                            t.isDark
                              ? "text-slate-400 hover:bg-rose-500/15 hover:text-rose-300"
                              : "text-slate-500 hover:bg-rose-50 hover:text-rose-700"
                          }`}
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      )}
                    </div>

                    <button
                      type="button"
                      tabIndex={-1}
                      onClick={() => onSelectNote(note.id)}
                      className="mt-1 flex w-full items-center justify-between gap-2 text-[11px] cursor-pointer"
                    >
                      <span className={`inline-flex items-center gap-1 ${t.textMuted}`}>
                        <Clock className="h-2.5 w-2.5" />
                        <span>{formatNoteTimestamp(note.updatedAt)}</span>
                      </span>

                      <div className="flex items-center gap-1 truncate">
                        {linkCount > 0 && (
                          <span
                            className={`rounded px-1 py-0 font-mono tabular-nums ${
                              t.isDark
                                ? "bg-indigo-500/20 text-indigo-300"
                                : "bg-indigo-100 text-indigo-800"
                            }`}
                          >
                            @{linkCount}
                          </span>
                        )}
                        {note.tags.slice(0, 2).map((tag) => (
                          <span
                            key={tag}
                            className={`truncate rounded px-1 py-0 ${
                              t.isDark
                                ? "bg-white/[0.06] text-slate-300"
                                : "bg-slate-100 text-slate-700"
                            }`}
                          >
                            #{tag}
                          </span>
                        ))}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* Active Note Workspace */}
      {!activeNote ? (
        <div className="flex flex-1 flex-col items-center justify-center px-5 text-center">
          <BookOpen className={`mb-2.5 h-7 w-7 ${t.textMuted}`} />
          <p className={`text-xs font-medium ${t.textPrimary}`}>Mini-ELN Lab Notebook</p>
          <p className={`mt-1 text-[11px] leading-relaxed ${t.textMuted}`}>
            Document cloning runs, troubleshooting, and Benchling ELN notes. Reference any
            plasmid or Registry entity with{" "}
            <code className="font-mono">[[@PlasmidName]]</code> or{" "}
            <code className="font-mono">[[@STR-0001]]</code> for live links.
          </p>
          <button
            type="button"
            onClick={() => {
              onCreateNote();
              setViewMode("edit");
            }}
            className={`mt-3 inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium cursor-pointer ${t.buttonPrimary}`}
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Create First Lab Note</span>
          </button>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col">
          {/* Note Title, Tags & Mode Toolbar */}
          <div className={`shrink-0 space-y-1.5 border-b px-3 py-2 ${t.borderSubtle}`}>
            <input
              type="text"
              value={activeNote.title}
              onChange={(e) => updateActiveNote({ title: e.target.value })}
              placeholder="Note title..."
              aria-label="Note title"
              className={`w-full bg-transparent text-xs font-semibold outline-none ${t.textPrimary} placeholder:text-slate-500`}
            />

            {/* Tags Row */}
            <div className="flex flex-wrap items-center gap-1">
              {activeNote.tags.map((tag) => (
                <span
                  key={tag}
                  className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] ${
                    t.isDark
                      ? "bg-white/[0.07] text-slate-300"
                      : "bg-slate-200/75 text-slate-700"
                  }`}
                >
                  <span>#{tag}</span>
                  <button
                    type="button"
                    onClick={() => handleRemoveTag(tag)}
                    aria-label={`Remove tag ${tag}`}
                    className="opacity-60 hover:opacity-100 cursor-pointer"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ))}

              {showTagInput ? (
                <form onSubmit={handleAddTag} className="inline-flex items-center">
                  <input
                    type="text"
                    value={tagDraft}
                    onChange={(e) => setTagDraft(e.target.value)}
                    onBlur={() => {
                      if (!tagDraft.trim()) setShowTagInput(false);
                    }}
                    placeholder="tag"
                    autoFocus
                    className={`w-20 rounded border px-1.5 py-0.5 text-[10px] outline-none ${t.inputBg}`}
                  />
                </form>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowTagInput(true)}
                  className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] cursor-pointer ${t.buttonGhost}`}
                >
                  <Tag className="h-2.5 w-2.5" />
                  <span>+tag</span>
                </button>
              )}
            </div>

            {/* Editor Mode & @Insert Plasmid Link Controls */}
            <div className="flex items-center justify-between gap-1 pt-0.5">
              <div
                className={`inline-flex items-center rounded-md p-0.5 text-[10.5px] ${t.segmentedTrack}`}
              >
                {(
                  [
                    { id: "edit", label: "Edit", Icon: Edit3 },
                    { id: "preview", label: "Preview", Icon: Eye },
                    { id: "split", label: "Split", Icon: Columns2 },
                  ] as const
                ).map(({ id, label, Icon }) => {
                  const active = viewMode === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setViewMode(id)}
                      className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors cursor-pointer ${
                        active ? t.segmentedActive : t.segmentedInactive
                      }`}
                    >
                      <Icon className="h-2.5 w-2.5" />
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>

              {/* @Insert Plasmid Link + Download .md Controls */}
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={handleDownloadMarkdown}
                  title="Download lab note as Markdown (.md)"
                  aria-label="Download lab note as Markdown"
                  className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${t.buttonSecondary}`}
                >
                  <Download className="h-3 w-3" />
                  <span>.md</span>
                </button>

                <div className="relative" data-plasmid-picker>
                  <button
                    type="button"
                    onClick={() => {
                      setInlineTriggerStart(null);
                      setPickerFilter("");
                      setPickerOpen((prev) => !prev);
                    }}
                    title="Insert [[@Construct]] or [[@STR-0001]] Registry entity wikilink"
                    className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                      t.isDark
                        ? "border-cyan-400/30 bg-cyan-500/12 text-cyan-200 hover:bg-cyan-500/20"
                        : "border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100"
                    }`}
                  >
                    <AtSign className="h-3 w-3" />
                    <span>Insert Plasmid</span>
                  </button>

                {pickerOpen && (
                  <div
                    role="listbox"
                    aria-label="Insert plasmid or Registry wikilink"
                    className={`absolute top-full right-0 z-30 mt-1 w-64 rounded-lg p-1.5 ${t.popoverBg}`}
                  >
                    <input
                      type="text"
                      value={pickerFilter}
                      onChange={(e) => setPickerFilter(e.target.value)}
                      placeholder="Filter plasmids or Registry IDs (STR, OLG, PLM)..."
                      autoFocus={inlineTriggerStart === null}
                      className={`mb-1.5 w-full rounded border px-2 py-1 text-[11px] outline-none ${t.inputBg}`}
                    />
                    <div className="max-h-48 overflow-y-auto space-y-0.5">
                      {filteredSuggestions.length === 0 ? (
                        <p className={`px-2 py-2 text-center text-[11px] ${t.textMuted}`}>
                          No matching constructs or Registry items
                        </p>
                      ) : (
                        filteredSuggestions.map((item, idx) => {
                          const isHighlighted = idx === selectedSuggestionIdx;
                          if (item.kind === "construct") {
                            const c = item.construct;
                            const status = resolveVerificationStatus(c);
                            return (
                              <button
                                key={item.key}
                                type="button"
                                onClick={() => insertPlasmidWikilink(item.insertValue)}
                                className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                                  isHighlighted
                                    ? t.isDark
                                      ? "bg-indigo-500/25 text-white"
                                      : "bg-indigo-50 text-indigo-800"
                                    : t.isDark
                                      ? "text-slate-200 hover:bg-white/[0.06]"
                                      : "text-slate-700 hover:bg-slate-100"
                                }`}
                              >
                                <span className="flex min-w-0 items-center gap-1.5">
                                  <VerificationDot status={status} isDark={t.isDark} />
                                  <span className="truncate">{c.name}</span>
                                </span>
                                <span
                                  className={`shrink-0 font-mono text-[10px] tabular-nums ${t.textMuted}`}
                                >
                                  {formatBpLength(c)}
                                </span>
                              </button>
                            );
                          }
                          const entity = item.entity;
                          const tone = getRegistryPillTone(entity.prefix, t.isDark);
                          return (
                            <button
                              key={item.key}
                              type="button"
                              onClick={() => insertPlasmidWikilink(item.insertValue)}
                              className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer ${
                                isHighlighted
                                  ? t.isDark
                                    ? "bg-indigo-500/25 text-white"
                                    : "bg-indigo-50 text-indigo-800"
                                  : t.isDark
                                    ? "text-slate-200 hover:bg-white/[0.06]"
                                    : "text-slate-700 hover:bg-slate-100"
                              }`}
                            >
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className={`shrink-0 rounded px-1 py-0.2 font-mono text-[9.5px] font-semibold uppercase ${tone.badge}`}
                                >
                                  {entity.registryId}
                                </span>
                                <span className="truncate">{entity.name}</span>
                              </span>
                              <span
                                className={`shrink-0 font-mono text-[10px] uppercase ${t.textMuted}`}
                              >
                                {entity.prefix}
                              </span>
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

          {/* Markdown Editor / Preview / Split Body */}
          <div className="min-h-0 flex-1 flex flex-col overflow-hidden">
            {(viewMode === "edit" || viewMode === "split") && (
              <div
                className={`relative flex flex-col ${
                  viewMode === "split"
                    ? `h-1/2 min-h-0 border-b ${t.borderSubtle}`
                    : "min-h-0 flex-1"
                }`}
              >
                <textarea
                  ref={textareaRef}
                  value={activeNote.content}
                  onChange={handleContentChange}
                  onKeyDown={handleEditorKeyDown}
                  placeholder={
                    "Write lab notes in Markdown...\n\nTip: Type [[@ to link any plasmid or Registry entity, e.g. [[@pUC19]] or [[@STR-0001]]"
                  }
                  aria-label="Lab note markdown content"
                  spellCheck={false}
                  className={`h-full w-full flex-1 resize-none bg-transparent p-3 font-mono text-[11.5px] leading-relaxed outline-none ${t.textPrimary} placeholder:text-slate-500`}
                />
              </div>
            )}

            {(viewMode === "preview" || viewMode === "split") && (
              <div
                className={`overflow-y-auto px-3 py-2.5 ${
                  viewMode === "split" ? "h-1/2 min-h-0" : "min-h-0 flex-1"
                } ${t.textSecondary}`}
              >
                <MarkdownPreview
                  content={activeNote.content}
                  constructs={constructs}
                  registryEntities={effectiveRegistryEntities}
                  isDark={t.isDark}
                  onOpenConstructByName={onOpenConstructByName}
                  onOpenRegistryEntity={onOpenRegistryEntity}
                  onToggleTaskLine={handleToggleTaskLine}
                  onExpandToNotebook={onExpandToNotebook}
                />
              </div>
            )}
          </div>

          {/* Persistent Linked Constructs & Registry Quick-Jump Footer */}
          {activeLinkedNames.length > 0 && (
            <div
              className={`shrink-0 border-t px-3 py-2 ${t.borderSubtle} ${
                t.isDark ? "bg-[#0E1118]/70" : "bg-white/75"
              }`}
            >
              <div
                className={`mb-1 text-[11px] font-semibold uppercase tracking-wider ${t.textMuted}`}
              >
                {activeLinkedNames.some(
                  (name) =>
                    !findConstructByName(constructs, name) &&
                    Boolean(findRegistryEntity(effectiveRegistryEntities, name)),
                )
                  ? `Linked Constructs & Registry (${activeLinkedNames.length})`
                  : `Linked Constructs (${activeLinkedNames.length})`}
              </div>
              <div className="flex flex-wrap gap-1">
                {activeLinkedNames.map((name) => {
                  const matchedConstruct = findConstructByName(constructs, name);
                  const matchedEntity = matchedConstruct
                    ? undefined
                    : findRegistryEntity(effectiveRegistryEntities, name);
                  return (
                    <PlasmidWikilinkPill
                      key={name}
                      name={name}
                      construct={matchedConstruct}
                      registryEntity={matchedEntity}
                      isDark={t.isDark}
                      onClick={onOpenConstructByName}
                      onOpenRegistryEntity={onOpenRegistryEntity}
                    />
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
