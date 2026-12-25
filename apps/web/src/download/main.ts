import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./download.css";

type OsKey = "mac" | "windows" | "linux";

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
}

interface ReleasePayload {
  tag_name?: string;
  assets?: ReleaseAsset[];
}

interface AltOption {
  label: string;
  file?: string;
  matcher?: (name: string) => boolean;
  directUrl?: string;
}

type TextSegment =
  | { kind: "text"; value: string }
  | { kind: "strong"; value: string }
  | { kind: "em"; value: string }
  | { kind: "code"; value: string };

interface StepDefinition {
  title: string;
  segments: TextSegment[];
  copyCommand?: string;
}

interface OsConfig {
  detectedLabel: string;
  buttonLabel: string;
  file: string;
  matcher: (name: string) => boolean;
  meta: string;
  alts: AltOption[];
  stepsTitle: string;
  buildSteps: (resolved: { primaryName: string; altNames: Map<string, string> }) => StepDefinition[];
}

const REPO = "jameshyojaelee/pStash";
const REPO_PREFIX = "https://github.com/jameshyojaelee/pStash/";
const LATEST_DL = `https://github.com/${REPO}/releases/latest/download/`;
const THEME_STORAGE_KEY = "pstash.download.theme";

const CONFIGS: Record<OsKey, OsConfig> = {
  mac: {
    detectedLabel: "Mac detected (Apple Silicon & Intel)",
    buttonLabel: "Download pStash for Mac",
    file: "pStash_0.2.5_universal.dmg",
    matcher: (n) => n === "pStash-macOS.dmg" || n.endsWith("_universal.dmg") || n.endsWith(".dmg"),
    meta: "Works on all Macs (Apple Silicon M1–M4 & Intel)",
    alts: [
      {
        label: "macOS App Archive (.tar.gz)",
        file: "pStash_universal.app.tar.gz",
        matcher: (n) => n === "pStash_universal.app.tar.gz" || n.endsWith(".app.tar.gz"),
      },
      {
        label: "Homebrew Cask (pstash.rb)",
        directUrl: `${REPO_PREFIX}blob/main/packaging/homebrew/pstash.rb`,
      },
    ],
    stepsTitle: "How to open on Mac (3 quick steps)",
    buildSteps: ({ primaryName }) => [
      {
        title: "Open the download",
        segments: [
          { kind: "text", value: "Double-click " },
          { kind: "code", value: primaryName },
          { kind: "text", value: " in your Downloads folder." },
        ],
      },
      {
        title: "Move to Applications",
        segments: [
          { kind: "text", value: "Drag the " },
          { kind: "strong", value: "pStash" },
          { kind: "text", value: " icon onto the " },
          { kind: "strong", value: "Applications" },
          { kind: "text", value: " folder shortcut." },
        ],
      },
      {
        title: "First launch (unsigned app)",
        segments: [
          { kind: "text", value: "Run in Terminal once, or " },
          { kind: "strong", value: "Right-click → Open" },
          { kind: "text", value: " and allow under " },
          { kind: "em", value: "System Settings → Privacy & Security" },
          { kind: "text", value: ":" },
        ],
        copyCommand: "xattr -cr /Applications/pStash.app",
      },
    ],
  },
  windows: {
    detectedLabel: "Windows detected (64-bit)",
    buttonLabel: "Download pStash for Windows",
    file: "pStash_0.2.5_x64-setup.exe",
    matcher: (n) => n === "pStash-Windows-Setup.exe" || n.endsWith("_x64-setup.exe") || n.endsWith(".exe"),
    meta: "Standard Windows 10 / 11 64-bit installer (.exe)",
    alts: [
      {
        label: "MSI Installer (IT / Enterprise)",
        file: "pStash_0.2.5_x64_en-US.msi",
        matcher: (n) => n === "pStash-Windows.msi" || n.endsWith(".msi"),
      },
    ],
    stepsTitle: "How to install on Windows (3 quick steps)",
    buildSteps: ({ primaryName }) => [
      {
        title: "Run the installer",
        segments: [
          { kind: "text", value: "Double-click " },
          { kind: "code", value: primaryName },
          { kind: "text", value: " in your Downloads folder." },
        ],
      },
      {
        title: "Allow SmartScreen",
        segments: [
          { kind: "text", value: "If Windows SmartScreen prompts, click " },
          { kind: "strong", value: "More info" },
          { kind: "text", value: " and then " },
          { kind: "strong", value: "Run anyway" },
          { kind: "text", value: "." },
        ],
      },
      {
        title: "Open from Start Menu",
        segments: [
          { kind: "text", value: "Launch " },
          { kind: "strong", value: "pStash" },
          { kind: "text", value: " and drop " },
          { kind: "code", value: ".dna" },
          { kind: "text", value: ", " },
          { kind: "code", value: ".gb" },
          { kind: "text", value: ", " },
          { kind: "code", value: ".ab1" },
          { kind: "text", value: ", or " },
          { kind: "code", value: ".fastq" },
          { kind: "text", value: " files right into the window." },
        ],
      },
    ],
  },
  linux: {
    detectedLabel: "Linux detected (x64)",
    buttonLabel: "Download for Ubuntu / Debian (.deb)",
    file: "pStash_0.2.5_amd64.deb",
    matcher: (n) => n === "pStash-Linux-x64.deb" || n.endsWith("_amd64.deb") || n.endsWith(".deb"),
    meta: "Debian / Ubuntu x86_64 package (use chip below for portable AppImage)",
    alts: [
      {
        label: "Portable AppImage (x64)",
        file: "pStash_0.2.5_amd64.AppImage",
        matcher: (n) => n === "pStash-Linux-x64.AppImage" || n.endsWith(".AppImage"),
      },
    ],
    stepsTitle: "How to run on Linux (3 quick steps)",
    buildSteps: ({ primaryName, altNames }) => {
      const appImageName = altNames.get("Portable AppImage (x64)") ?? "pStash_0.2.5_amd64.AppImage";
      return [
        {
          title: "Ubuntu / Debian (.deb)",
          segments: [{ kind: "text", value: "Install via apt or open cleanly in Software Center:" }],
          copyCommand: `sudo apt install ./${primaryName}`,
        },
        {
          title: "Any Distro (AppImage)",
          segments: [{ kind: "text", value: "Make the portable AppImage executable and run:" }],
          copyCommand: `chmod +x ${appImageName} && ./${appImageName}`,
        },
        {
          title: "Local-first & AI-native",
          segments: [
            { kind: "text", value: "Open " },
            { kind: "code", value: ".dna" },
            { kind: "text", value: ", " },
            { kind: "code", value: ".gb" },
            { kind: "text", value: ", " },
            { kind: "code", value: ".ape" },
            { kind: "text", value: ", or " },
            { kind: "code", value: ".ab1" },
            { kind: "text", value: " files offline, or pair with the " },
            { kind: "code", value: "pstash" },
            { kind: "text", value: " CLI & 54-tool MCP server." },
          ],
        },
      ];
    },
  },
};

function isTrustedReleaseUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hostname.toLowerCase() !== "github.com") return false;
    if (parsed.port && parsed.port !== "443") return false;
    return parsed.pathname.toLowerCase().startsWith("/jameshyojaelee/pstash/");
  } catch {
    return false;
  }
}

function isValidTagName(raw: string): boolean {
  return /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(raw.trim());
}

function detectOS(): OsKey {
  const hash = window.location.hash.replace(/^#/, "").toLowerCase();
  if (hash === "mac" || hash === "macos") return "mac";
  if (hash === "win" || hash === "windows") return "windows";
  if (hash === "linux") return "linux";

  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = ((nav.userAgentData && nav.userAgentData.platform) || navigator.platform || "").toLowerCase();
  const ua = (navigator.userAgent || "").toLowerCase();
  if (platform.includes("win") || ua.includes("windows")) return "windows";
  if ((platform.includes("linux") || ua.includes("linux")) && !ua.includes("android")) return "linux";
  return "mac";
}

function fmtMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let activeOS: OsKey = detectOS();
let releaseData: ReleasePayload | null = null;

function resolveAsset(matcher: (name: string) => boolean, fallbackFile: string) {
  if (releaseData && Array.isArray(releaseData.assets)) {
    const match = releaseData.assets.find(
      (a) =>
        typeof a?.name === "string" &&
        typeof a?.browser_download_url === "string" &&
        isTrustedReleaseUrl(a.browser_download_url) &&
        matcher(a.name),
    );
    if (match) {
      return {
        url: match.browser_download_url,
        name: match.name,
        size: typeof match.size === "number" && match.size > 0 ? match.size : null,
      };
    }
  }
  return {
    url: `${LATEST_DL}${fallbackFile}`,
    name: fallbackFile,
    size: null as number | null,
  };
}

function renderSegments(target: HTMLElement, segments: TextSegment[]): void {
  for (const seg of segments) {
    if (seg.kind === "text") {
      target.appendChild(document.createTextNode(seg.value));
    } else {
      const el = document.createElement(seg.kind);
      el.textContent = seg.value;
      target.appendChild(el);
    }
  }
}

function createCopyRow(command: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "cmd-row";

  const code = document.createElement("code");
  code.textContent = command;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "copy-btn";
  btn.textContent = "Copy";
  btn.setAttribute("aria-label", `Copy command ${command}`);
  btn.addEventListener("click", () => {
    const clip = navigator.clipboard;
    if (!clip || typeof clip.writeText !== "function") return;
    void clip.writeText(command).then(() => {
      btn.dataset.copied = "true";
      btn.textContent = "Copied";
      window.setTimeout(() => {
        delete btn.dataset.copied;
        btn.textContent = "Copy";
      }, 1500);
    }).catch(() => {});
  });

  row.appendChild(code);
  row.appendChild(btn);
  return row;
}

function render(): void {
  const cfg = CONFIGS[activeOS];
  const detectedOS = detectOS();
  const tagSuffix = releaseData?.tag_name && isValidTagName(releaseData.tag_name)
    ? ` · ${releaseData.tag_name}`
    : "";

  const detectedEl = document.getElementById("detected-text");
  if (detectedEl) {
    detectedEl.textContent = `${CONFIGS[detectedOS].detectedLabel}${tagSuffix}`;
  }

  document.querySelectorAll<HTMLButtonElement>(".os-tab").forEach((btn) => {
    const isActive = btn.dataset.os === activeOS;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  });

  const primary = resolveAsset(cfg.matcher, cfg.file);
  const primaryBtn = document.getElementById("primary-btn") as HTMLAnchorElement | null;
  const primaryLabel = document.getElementById("primary-label");
  if (primaryBtn) primaryBtn.href = primary.url;
  if (primaryLabel) primaryLabel.textContent = cfg.buttonLabel;

  const primaryMeta = document.getElementById("primary-meta");
  if (primaryMeta) {
    primaryMeta.replaceChildren();
    const fileCode = document.createElement("code");
    fileCode.textContent = primary.name;
    primaryMeta.appendChild(fileCode);

    if (primary.size) {
      const sizeSpan = document.createElement("span");
      sizeSpan.className = "meta-size";
      sizeSpan.textContent = ` (${fmtMb(primary.size)})`;
      primaryMeta.appendChild(sizeSpan);
    }

    primaryMeta.appendChild(document.createTextNode(` · ${cfg.meta}`));
  }

  const altNames = new Map<string, string>();
  const altContainer = document.getElementById("alt-links");
  if (altContainer) {
    altContainer.replaceChildren();
    for (const alt of cfg.alts) {
      const a = document.createElement("a");
      a.className = "alt-chip";
      if (alt.directUrl) {
        a.href = isTrustedReleaseUrl(alt.directUrl) ? alt.directUrl : REPO_PREFIX;
        a.textContent = alt.label;
      } else if (alt.matcher && alt.file) {
        const item = resolveAsset(alt.matcher, alt.file);
        altNames.set(alt.label, item.name);
        a.href = item.url;
        a.textContent = alt.label + (item.size ? ` · ${fmtMb(item.size)}` : "");
      }
      altContainer.appendChild(a);
    }
  }

  const stepsHeading = document.getElementById("steps-heading");
  if (stepsHeading) stepsHeading.textContent = cfg.stepsTitle;

  const stepsGrid = document.getElementById("steps-grid");
  if (stepsGrid) {
    stepsGrid.replaceChildren();
    const steps = cfg.buildSteps({ primaryName: primary.name, altNames });
    steps.forEach((step, idx) => {
      const card = document.createElement("div");
      card.className = "step";

      const num = document.createElement("span");
      num.className = "step-num";
      num.textContent = String(idx + 1);
      card.appendChild(num);

      const heading = document.createElement("h3");
      heading.textContent = step.title;
      card.appendChild(heading);

      const para = document.createElement("p");
      renderSegments(para, step.segments);
      card.appendChild(para);

      if (step.copyCommand) {
        card.appendChild(createCopyRow(step.copyCommand));
      }

      stepsGrid.appendChild(card);
    });
  }
}

function updateThemeButton(): void {
  const isLight = document.documentElement.getAttribute("data-theme") === "light";
  const btn = document.getElementById("theme-toggle");
  const icon = document.getElementById("theme-icon");
  const label = document.getElementById("theme-label");
  if (btn) {
    btn.setAttribute("aria-pressed", String(isLight));
    btn.setAttribute(
      "aria-label",
      isLight ? "Switch to Obsidian Dark theme" : "Switch to Lab Paper Light theme",
    );
  }
  if (label) {
    label.textContent = isLight ? "Dark" : "Light";
  }
  if (icon) {
    icon.innerHTML = isLight
      ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>'
      : '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
  }
}

document.getElementById("theme-toggle")?.addEventListener("click", () => {
  const current = document.documentElement.getAttribute("data-theme");
  const next = current === "light" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", next);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // ignore storage errors in restricted contexts
  }
  updateThemeButton();
});

document.querySelectorAll<HTMLButtonElement>(".os-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    const os = btn.dataset.os as OsKey | undefined;
    if (!os) return;
    activeOS = os;
    window.history.replaceState(null, "", `#${activeOS}`);
    render();
  });
});

window.addEventListener("hashchange", () => {
  activeOS = detectOS();
  render();
});

updateThemeButton();
render();

fetch(`https://api.github.com/repos/${REPO}/releases/latest`)
  .then((res) => (res.ok ? res.json() : null))
  .then((json: ReleasePayload | null) => {
    if (json && typeof json.tag_name === "string" && isValidTagName(json.tag_name)) {
      releaseData = json;
      const statusEl = document.getElementById("release-status");
      if (statusEl) {
        statusEl.textContent = `Latest version: ${json.tag_name.trim()} · MIT Open Source`;
      }
      render();
    }
  })
  .catch(() => {});
