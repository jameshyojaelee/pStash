import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Check,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Info,
  Lightbulb,
  Menu,
  Moon,
  Printer,
  Search,
  ShieldCheck,
  Sun,
  WifiOff,
  X,
} from "lucide-react";
import {
  GUIDE_CHAPTERS,
  PSTASH_GUIDE_VERSION,
  getGuideChapter,
  searchGuide,
  type GuideBlock,
  type GuideChapter,
  type GuideSearchHit,
} from "./guideData";
import "./guide.css";

export interface GuideBookViewProps {
  mode: "standalone" | "modal";
  theme: "dark" | "light";
  onToggleTheme?: () => void;
  initialChapterId?: string | null;
  onClose?: () => void;
  offline?: boolean;
  /** Relative URL prefix to `/public/guide/` WebP figures (e.g. "./" in /guide/, "./guide/" in workbench) */
  assetBase?: string;
  /** Relative URL to favicon.svg */
  iconSrc?: string;
}

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = null;
  let keyIdx = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(
        <code key={`c-${keyIdx++}`} className="pg-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(
        <strong key={`b-${keyIdx++}`} className="pg-strong">
          {token.slice(2, -2)}
        </strong>,
      );
    } else {
      nodes.push(token);
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

function chapterToMarkdown(chapter: GuideChapter): string {
  const lines: string[] = [
    `# ${chapter.number}. ${chapter.title}`,
    "",
    chapter.subtitle,
    "",
  ];
  for (const section of chapter.sections) {
    lines.push(`## ${section.title}`, "");
    for (const block of section.blocks) {
      switch (block.type) {
        case "paragraph":
          lines.push(block.text, "");
          break;
        case "bullets":
          for (const item of block.items) lines.push(`- ${item}`);
          lines.push("");
          break;
        case "steps":
          block.items.forEach((step, idx) => {
            lines.push(`${idx + 1}. **${step.title}** — ${step.body}`);
          });
          lines.push("");
          break;
        case "code":
          if (block.title) lines.push(`*${block.title}*`);
          lines.push("```" + (block.lang ?? ""), block.code, "```", "");
          break;
        case "callout":
          lines.push(`> **${block.title}:** ${block.text}`, "");
          break;
        case "table":
          lines.push(`| ${block.headers.join(" | ")} |`);
          lines.push(`| ${block.headers.map(() => "---").join(" | ")} |`);
          for (const row of block.rows) {
            lines.push(`| ${row.join(" | ")} |`);
          }
          lines.push("");
          break;
        case "cards":
          for (const card of block.items) {
            lines.push(`### ${card.title}${card.badge ? ` (${card.badge})` : ""}`);
            if (card.subtitle) lines.push(card.subtitle);
            for (const pt of card.points) lines.push(`- ${pt}`);
            lines.push("");
          }
          break;
        case "figure":
          lines.push(`*Figure:* ${block.caption}`, "");
          break;
        case "shortcuts":
          for (const group of block.groups) {
            lines.push(`### ${group.title}`);
            for (const item of group.items) {
              lines.push(`- \`${item.keys}\` — ${item.desc}`);
            }
            lines.push("");
          }
          break;
      }
    }
  }
  return lines.join("\n").trim() + "\n";
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export const GuideBookView: React.FC<GuideBookViewProps> = ({
  mode,
  theme,
  onToggleTheme,
  initialChapterId,
  onClose,
  offline = false,
  assetBase = "./",
  iconSrc = "../favicon.svg",
}) => {
  const [activeChapterId, setActiveChapterId] = useState<string>(() => {
    if (mode === "standalone" && typeof window !== "undefined" && window.location.hash) {
      const raw = window.location.hash.replace(/^#/, "").split("/")[0];
      return getGuideChapter(raw).id;
    }
    return getGuideChapter(initialChapterId).id;
  });
  const [searchQuery, setSearchQuery] = useState("");
  const [searchFocused, setSearchFocused] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [printAllMode, setPrintAllMode] = useState(false);

  const mainRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchWrapRef = useRef<HTMLDivElement>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (initialChapterId) {
      setActiveChapterId(getGuideChapter(initialChapterId).id);
    }
  }, [initialChapterId]);

  useEffect(() => {
    if (mode !== "standalone" || typeof window === "undefined") return;
    const onHashChange = () => {
      const hash = window.location.hash.replace(/^#/, "");
      if (!hash) return;
      const [chapPart, secPart] = hash.split("/");
      const chapter = getGuideChapter(chapPart);
      setActiveChapterId(chapter.id);
      if (secPart) {
        requestAnimationFrame(() => {
          document.getElementById(secPart)?.scrollIntoView({ behavior: "smooth" });
        });
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [mode]);

  const activeIndex = useMemo(
    () => Math.max(0, GUIDE_CHAPTERS.findIndex((c) => c.id === activeChapterId)),
    [activeChapterId],
  );
  const activeChapter = GUIDE_CHAPTERS[activeIndex] ?? GUIDE_CHAPTERS[0];
  const prevChapter = activeIndex > 0 ? GUIDE_CHAPTERS[activeIndex - 1] : null;
  const nextChapter =
    activeIndex < GUIDE_CHAPTERS.length - 1 ? GUIDE_CHAPTERS[activeIndex + 1] : null;

  const searchHits = useMemo(() => searchGuide(searchQuery), [searchQuery]);
  const showSearchDropdown = searchFocused && searchQuery.trim().length > 0;

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(e.target as Node)) {
        setSearchFocused(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target?.tagName === "INPUT" ||
        target?.tagName === "TEXTAREA" ||
        Boolean(target?.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !inInput) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (e.key === "Escape" && searchQuery) {
        e.stopPropagation();
        setSearchQuery("");
        setSearchFocused(false);
        searchInputRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [searchQuery]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const markCopied = useCallback((id: string) => {
    setCopiedId(id);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1800);
  }, []);

  const handleCopy = useCallback(
    async (id: string, text: string) => {
      const ok = await copyText(text);
      if (ok) markCopied(id);
    },
    [markCopied],
  );

  const selectChapter = useCallback(
    (chapterId: string, sectionId?: string) => {
      setActiveChapterId(chapterId);
      setMobileMenuOpen(false);
      setSearchFocused(false);

      if (mode === "standalone" && typeof window !== "undefined") {
        const nextHash = sectionId ? `#${chapterId}/${sectionId}` : `#${chapterId}`;
        try {
          window.history.replaceState(null, "", nextHash);
        } catch {
          window.location.hash = nextHash;
        }
      }

      requestAnimationFrame(() => {
        if (sectionId) {
          document.getElementById(sectionId)?.scrollIntoView({
            behavior: "smooth",
            block: "start",
          });
        } else if (mode === "modal") {
          mainRef.current?.scrollTo({ top: 0, behavior: "smooth" });
        } else {
          window.scrollTo({ top: 0, behavior: "smooth" });
        }
      });
    },
    [mode],
  );

  const handleSelectHit = useCallback(
    (hit: GuideSearchHit) => {
      setSearchQuery("");
      selectChapter(hit.chapterId, hit.sectionId);
    },
    [selectChapter],
  );

  const triggerPrint = useCallback((allChapters: boolean) => {
    setPrintAllMode(allChapters);
    document.body.classList.add("pstash-guide-printing");

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      document.body.classList.remove("pstash-guide-printing");
      setPrintAllMode(false);
      window.removeEventListener("afterprint", cleanup);
    };

    window.addEventListener("afterprint", cleanup);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        window.print();
        window.setTimeout(cleanup, 1200);
      });
    });
  }, []);

  const renderCalloutIcon = (tone: "tip" | "note" | "warning" | "security") => {
    switch (tone) {
      case "tip":
        return <Lightbulb className="pg-callout-icon" size={17} />;
      case "note":
        return <Info className="pg-callout-icon" size={17} />;
      case "warning":
        return <AlertTriangle className="pg-callout-icon" size={17} />;
      case "security":
        return <ShieldCheck className="pg-callout-icon" size={17} />;
    }
  };

  const renderBlock = (block: GuideBlock, blockKey: string) => {
    switch (block.type) {
      case "paragraph":
        return (
          <p key={blockKey} className="pg-p">
            {renderInline(block.text)}
          </p>
        );
      case "bullets":
        return (
          <ul key={blockKey} className="pg-bullets">
            {block.items.map((item, idx) => (
              <li key={`${blockKey}-li-${idx}`}>{renderInline(item)}</li>
            ))}
          </ul>
        );
      case "steps":
        return (
          <div key={blockKey} className="pg-steps">
            {block.items.map((step, idx) => (
              <div key={`${blockKey}-step-${idx}`} className="pg-step">
                <span className="pg-step-num">{idx + 1}</span>
                <div className="pg-step-body">
                  <h3 className="pg-step-title">{step.title}</h3>
                  <p className="pg-step-text">{renderInline(step.body)}</p>
                </div>
              </div>
            ))}
          </div>
        );
      case "callout":
        return (
          <div key={blockKey} className={`pg-callout pg-callout--${block.tone}`}>
            {renderCalloutIcon(block.tone)}
            <div>
              <div className="pg-callout-title">{block.title}</div>
              <p className="pg-callout-text">{renderInline(block.text)}</p>
            </div>
          </div>
        );
      case "code": {
        const isCopied = copiedId === blockKey;
        return (
          <div key={blockKey} className="pg-code-wrap">
            <div className="pg-code-head">
              <span>{block.title ?? block.lang ?? "Command"}</span>
              <button
                type="button"
                className="pg-mini-btn"
                data-copied={isCopied ? "true" : "false"}
                onClick={() => void handleCopy(blockKey, block.code)}
              >
                {isCopied ? <Check size={12} /> : <Copy size={12} />}
                <span>{isCopied ? "Copied" : "Copy"}</span>
              </button>
            </div>
            <pre className="pg-code-pre">
              <code>{block.code}</code>
            </pre>
          </div>
        );
      }
      case "table":
        return (
          <div key={blockKey} className="pg-table-wrap">
            <table className="pg-table">
              <thead>
                <tr>
                  {block.headers.map((h, i) => (
                    <th key={`${blockKey}-h-${i}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr key={`${blockKey}-r-${ri}`}>
                    {row.map((cell, ci) => (
                      <td key={`${blockKey}-c-${ri}-${ci}`}>{renderInline(cell)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "cards":
        return (
          <div
            key={blockKey}
            className={`pg-cards${block.columns === 3 ? " pg-cards--3" : ""}`}
          >
            {block.items.map((card, idx) => (
              <div key={`${blockKey}-card-${idx}`} className="pg-card">
                <div className="pg-card-head">
                  <h3 className="pg-card-title">{card.title}</h3>
                  {card.badge && <span className="pg-card-badge">{card.badge}</span>}
                </div>
                {card.subtitle && <p className="pg-card-subtitle">{card.subtitle}</p>}
                <ul className="pg-card-list">
                  {card.points.map((pt, pi) => (
                    <li key={`${blockKey}-pt-${idx}-${pi}`}>{renderInline(pt)}</li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        );
      case "figure": {
        const chosen = theme === "light" && block.lightSrc ? block.lightSrc : block.src;
        const imgUrl = `${assetBase}${chosen}`;
        return (
          <figure key={blockKey} className="pg-figure">
            <img src={imgUrl} alt={block.alt} loading="lazy" />
            <figcaption>{renderInline(block.caption)}</figcaption>
          </figure>
        );
      }
      case "shortcuts":
        return (
          <div key={blockKey} className="pg-shortcuts">
            {block.groups.map((group, gi) => (
              <div key={`${blockKey}-sg-${gi}`} className="pg-shortcut-card">
                <h3 className="pg-shortcut-title">{group.title}</h3>
                <ul className="pg-shortcut-list">
                  {group.items.map((item, ii) => (
                    <li key={`${blockKey}-si-${gi}-${ii}`} className="pg-shortcut-row">
                      <span>{item.desc}</span>
                      <kbd className="pg-kbd">{item.keys}</kbd>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        );
    }
  };

  const renderChapterBody = (chapter: GuideChapter, isSecondaryPrint = false) => {
    const mdCopyKey = `md-${chapter.id}`;
    const isMdCopied = copiedId === mdCopyKey;

    return (
      <article
        key={chapter.id}
        className={`pg-article${isSecondaryPrint ? " pg-chapter-break" : ""}`}
      >
        {!isSecondaryPrint && (
          <div className="pg-print-header">
            <strong>pStash Guide Book · v{PSTASH_GUIDE_VERSION}</strong>
            <span>Open-Source Local-First Plasmid &amp; Molecular Cloning Workbench</span>
          </div>
        )}

        <header className="pg-hero">
          <div className="pg-hero-meta">
            <span className="pg-meta-pill">
              Chapter {chapter.number} · {chapter.badge}
            </span>
            <span className="pg-meta-time">{chapter.readTime} read</span>
            <div className="pg-hero-actions">
              <button
                type="button"
                className="pg-mini-btn"
                data-copied={isMdCopied ? "true" : "false"}
                onClick={() => void handleCopy(mdCopyKey, chapterToMarkdown(chapter))}
                title="Copy this chapter as Markdown (great for lab notes or AI agents)"
              >
                {isMdCopied ? <Check size={12} /> : <FileText size={12} />}
                <span>{isMdCopied ? "Copied MD" : "Copy Markdown"}</span>
              </button>
              <button
                type="button"
                className="pg-mini-btn"
                onClick={() => triggerPrint(true)}
                title="Print or save all 8 chapters as a single PDF handbook"
              >
                <Printer size={12} />
                <span>Full PDF</span>
              </button>
            </div>
          </div>
          <h1 className="pg-h1">{chapter.title}</h1>
          <p className="pg-subtitle">{chapter.subtitle}</p>
        </header>

        {chapter.sections.map((section) => (
          <section key={section.id} id={section.id} className="pg-section">
            <h2 className="pg-h2">{section.title}</h2>
            {section.blocks.map((block, bIdx) =>
              renderBlock(block, `${chapter.id}-${section.id}-${bIdx}`),
            )}
          </section>
        ))}
      </article>
    );
  };

  return (
    <div
      className={`pstash-guide pstash-guide--${mode}`}
      data-guide-theme={theme}
    >
      {/* Top Navigation Bar */}
      <header className="pg-topbar">
        <div className="pg-topbar-left">
          <button
            type="button"
            className="pg-menu-btn"
            aria-label="Toggle chapter sidebar"
            onClick={() => setMobileMenuOpen((v) => !v)}
          >
            {mobileMenuOpen ? <X size={16} /> : <Menu size={16} />}
          </button>

          {mode === "standalone" ? (
            <a className="pg-brand" href="../">
              <img src={iconSrc} alt="pStash" />
              <span>pStash</span>
              <span className="pg-brand-pill">Guide Book</span>
            </a>
          ) : (
            <div className="pg-brand">
              <BookOpen size={18} style={{ color: "var(--pg-accent-ink)" }} />
              <span>pStash Guide Book</span>
              <span className="pg-brand-pill">v{PSTASH_GUIDE_VERSION}</span>
            </div>
          )}

          {mode === "modal" && (
            <span className="pg-offline-pill pg-hide-sm">
              <WifiOff size={11} />
              <span>100% Offline</span>
            </span>
          )}
        </div>

        {/* Instant Full-Text Search */}
        <div className="pg-search-wrap" ref={searchWrapRef}>
          <Search size={14} className="pg-search-icon" />
          <input
            ref={searchInputRef}
            type="search"
            className="pg-search-input"
            value={searchQuery}
            onFocus={() => setSearchFocused(true)}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              setSearchFocused(true);
            }}
            placeholder="Search chapters, cloning, formats, MCP, shortcuts…"
            aria-label="Search pStash Guide Book"
          />
          {searchQuery ? (
            <button
              type="button"
              className="pg-search-clear"
              aria-label="Clear search"
              onClick={() => {
                setSearchQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <X size={13} />
            </button>
          ) : (
            <kbd className="pg-search-kbd">⌘K</kbd>
          )}

          {showSearchDropdown && (
            <div className="pg-search-dropdown" role="listbox" aria-label="Search results">
              {searchHits.length === 0 ? (
                <div className="pg-search-empty">
                  No matching guide sections for &ldquo;{searchQuery}&rdquo;.
                </div>
              ) : (
                searchHits.map((hit) => (
                  <button
                    key={`${hit.chapterId}-${hit.sectionId}`}
                    type="button"
                    role="option"
                    aria-selected={false}
                    className="pg-search-hit"
                    onClick={() => handleSelectHit(hit)}
                  >
                    <span className="pg-search-hit-meta">
                      <span>{hit.chapterNumber}</span>
                      <span>·</span>
                      <span>{hit.chapterTitle}</span>
                    </span>
                    <span className="pg-search-hit-title">{hit.sectionTitle}</span>
                    <span className="pg-search-hit-snippet">{hit.snippet}</span>
                  </button>
                ))
              )}
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="pg-topbar-actions">
          <button
            type="button"
            className="pg-action-btn"
            onClick={() => triggerPrint(false)}
            title="Print or save current chapter as PDF"
          >
            <Printer size={14} />
            <span className="pg-hide-sm">Print / PDF</span>
          </button>

          {onToggleTheme && (
            <button
              type="button"
              className="pg-action-btn pg-action-btn--icon"
              onClick={onToggleTheme}
              aria-label={`Switch to ${theme === "dark" ? "Lab Paper Light" : "Obsidian Dark"} theme`}
              title={`Switch to ${theme === "dark" ? "Light" : "Dark"} mode`}
            >
              {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
            </button>
          )}

          {mode === "standalone" ? (
            <>
              <a className="pg-action-link pg-hide-sm" href="../download/">
                <Download size={14} />
                <span>Download</span>
              </a>
              <a className="pg-action-link pg-action-link--primary" href="../">
                <span>Open Workbench</span>
                <ArrowRight size={13} />
              </a>
            </>
          ) : (
            <>
              {!offline && (
                <a
                  className="pg-action-link pg-hide-sm"
                  href="https://jameshyojaelee.github.io/pStash/guide/"
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Open web handbook in browser"
                >
                  <ExternalLink size={13} />
                  <span>Web Guide</span>
                </a>
              )}
              {onClose && (
                <button
                  type="button"
                  className="pg-action-btn pg-action-btn--icon"
                  onClick={onClose}
                  aria-label="Close pStash Guide Book"
                  title="Close (Esc)"
                >
                  <X size={15} />
                </button>
              )}
            </>
          )}
        </div>
      </header>

      {/* 3-Column Documentation Body */}
      <div className="pg-shell">
        <aside
          className={`pg-sidebar${mobileMenuOpen ? " pg-sidebar--mobile-open" : ""}`}
          aria-label="Guide chapters"
        >
          <div className="pg-sidebar-heading">Chapters ({GUIDE_CHAPTERS.length})</div>
          <ul className="pg-chapter-list">
            {GUIDE_CHAPTERS.map((ch) => {
              const isActive = ch.id === activeChapter.id;
              return (
                <li key={ch.id}>
                  <button
                    type="button"
                    className={`pg-chapter-btn${isActive ? " pg-chapter-btn--active" : ""}`}
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => selectChapter(ch.id)}
                  >
                    <span className="pg-chapter-num">{ch.number}</span>
                    <span className="pg-chapter-name">{ch.shortTitle}</span>
                  </button>
                </li>
              );
            })}
          </ul>

          <div className="pg-sidebar-footer">
            <span>pStash v{PSTASH_GUIDE_VERSION} · MIT Open Source</span>
            {mode === "standalone" && (
              <>
                <a href="https://github.com/jameshyojaelee/pStash" target="_blank" rel="noopener noreferrer">
                  GitHub Repository
                </a>
                <a href="https://openscienceinfra.com/pstash" target="_blank" rel="noopener noreferrer">
                  Open Science Infra
                </a>
              </>
            )}
          </div>
        </aside>

        <main className="pg-main" ref={mainRef}>
          {printAllMode
            ? GUIDE_CHAPTERS.map((ch, idx) => renderChapterBody(ch, idx > 0))
            : renderChapterBody(activeChapter, false)}

          {/* Previous / Next Chapter Cards */}
          <nav className="pg-pager" aria-label="Chapter navigation">
            <div>
              {prevChapter && (
                <button
                  type="button"
                  className="pg-pager-btn"
                  style={{ width: "100%" }}
                  onClick={() => selectChapter(prevChapter.id)}
                >
                  <span className="pg-pager-label">
                    <ArrowLeft size={12} />
                    <span>Previous · {prevChapter.number}</span>
                  </span>
                  <span className="pg-pager-title">{prevChapter.title}</span>
                </button>
              )}
            </div>
            <div>
              {nextChapter && (
                <button
                  type="button"
                  className="pg-pager-btn pg-pager-btn--next"
                  style={{ width: "100%" }}
                  onClick={() => selectChapter(nextChapter.id)}
                >
                  <span className="pg-pager-label">
                    <span>Next · {nextChapter.number}</span>
                    <ArrowRight size={12} />
                  </span>
                  <span className="pg-pager-title">{nextChapter.title}</span>
                </button>
              )}
            </div>
          </nav>
        </main>

        <aside className="pg-toc" aria-label="On this page">
          <div className="pg-toc-title">On This Page</div>
          <ul className="pg-toc-list">
            {activeChapter.sections.map((section) => (
              <li key={section.id}>
                <button
                  type="button"
                  className="pg-toc-btn"
                  onClick={() => selectChapter(activeChapter.id, section.id)}
                >
                  {section.title}
                </button>
              </li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  );
};
