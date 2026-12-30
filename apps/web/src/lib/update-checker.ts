import { BIO_CORE_VERSION } from "@pstash/bio-core";
import { isStrictOffline, requireOnline, workbenchFetch } from "./offline";
// Not from "../components/common": its index loads the workbench store, which needs this file first.
import { detectPlatform, getTauriInvoke } from "../components/common/platform";

export const APP_VERSION = BIO_CORE_VERSION;
export const UPDATE_PREFS_STORAGE_KEY = "pstash.updates.v1";
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const GITHUB_LATEST_RELEASE_API =
  "https://api.github.com/repos/jameshyojaelee/pStash/releases/latest";
export const GITHUB_RELEASES_URL =
  "https://github.com/jameshyojaelee/pStash/releases/latest";

export type UpdatePlatform = "macos" | "windows" | "linux";

export interface ReleaseAssetInfo {
  name: string;
  downloadUrl: string;
  size: number;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  tagName: string;
  updateAvailable: boolean;
  releaseUrl: string;
  downloadUrl: string;
  downloadAssetName?: string | null;
  releaseNotes: string;
  publishedAt?: string | null;
  platform: UpdatePlatform;
}

export interface StoredUpdateState {
  autoCheck: boolean;
  lastCheckedAt: number | null;
  skippedVersion: string | null;
  cachedResult: UpdateCheckResult | null;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: boolean;
}

export function detectUpdatePlatform(): UpdatePlatform {
  const plat = detectPlatform();
  if (plat === "darwin") return "macos";
  if (plat === "win32") return "windows";
  return "linux";
}

export function formatPlatformLabel(platform: UpdatePlatform | string): string {
  switch (platform.toLowerCase()) {
    case "macos":
      return "macOS";
    case "windows":
      return "Windows";
    case "linux":
      return "Linux";
    default:
      return "Desktop";
  }
}

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withoutV = trimmed.replace(/^[vV]+/, "");
  const [withoutBuild] = withoutV.split("+");
  const dashIdx = withoutBuild.indexOf("-");
  const core = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const prerelease = dashIdx >= 0 && withoutBuild.slice(dashIdx + 1).trim().length > 0;
  const parts = core.split(".");
  if (parts.length !== 3) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : Number.NaN));
  if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return {
    major: nums[0],
    minor: nums[1],
    patch: nums[2],
    prerelease,
  };
}

export function isNewerVersion(current: string, latest: string): boolean {
  const cur = parseSemver(current);
  const nxt = parseSemver(latest);
  if (!cur || !nxt) return false;
  if (nxt.major !== cur.major) return nxt.major > cur.major;
  if (nxt.minor !== cur.minor) return nxt.minor > cur.minor;
  if (nxt.patch !== cur.patch) return nxt.patch > cur.patch;
  return cur.prerelease && !nxt.prerelease;
}

export function isAllowedReleaseUrl(raw: string): boolean {
  if (!raw || /[\s\x00-\x1f\x7f]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.hostname.toLowerCase() !== "github.com") return false;
    if (parsed.port && parsed.port !== "443") return false;
    const pathLower = parsed.pathname.toLowerCase();
    return (
      pathLower === "/jameshyojaelee/pstash" ||
      pathLower.startsWith("/jameshyojaelee/pstash/")
    );
  } catch {
    return false;
  }
}

export function selectPlatformAsset(
  assets: readonly ReleaseAssetInfo[],
  platform: UpdatePlatform,
): ReleaseAssetInfo | null {
  const trusted = assets.filter((a) => isAllowedReleaseUrl(a.downloadUrl));
  if (trusted.length === 0) return null;

  const bySuffix = (suffix: string): ReleaseAssetInfo | undefined =>
    trusted.find((a) => a.name.toLowerCase().endsWith(suffix));

  if (platform === "macos") {
    return (
      bySuffix("universal.dmg") ??
      bySuffix(".dmg") ??
      bySuffix(".app.tar.gz") ??
      null
    );
  }
  if (platform === "windows") {
    return (
      bySuffix("-setup.exe") ??
      bySuffix(".exe") ??
      bySuffix(".msi") ??
      null
    );
  }
  return bySuffix(".appimage") ?? bySuffix(".deb") ?? null;
}

export function loadStoredUpdateState(): StoredUpdateState {
  const fallback: StoredUpdateState = {
    autoCheck: true,
    lastCheckedAt: null,
    skippedVersion: null,
    cachedResult: null,
  };
  if (typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(UPDATE_PREFS_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<StoredUpdateState>;
    if (!parsed || typeof parsed !== "object") return fallback;
    return {
      autoCheck: typeof parsed.autoCheck === "boolean" ? parsed.autoCheck : true,
      lastCheckedAt:
        typeof parsed.lastCheckedAt === "number" && Number.isFinite(parsed.lastCheckedAt)
          ? parsed.lastCheckedAt
          : null,
      skippedVersion:
        typeof parsed.skippedVersion === "string" && parsed.skippedVersion.trim().length > 0
          ? parsed.skippedVersion
          : null,
      cachedResult:
        parsed.cachedResult &&
        typeof parsed.cachedResult === "object" &&
        typeof parsed.cachedResult.latestVersion === "string"
          ? parsed.cachedResult
          : null,
    };
  } catch {
    return fallback;
  }
}

export function saveStoredUpdateState(state: StoredUpdateState): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(UPDATE_PREFS_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted context errors
  }
}

export function shouldAutoCheckForUpdates(
  state: Pick<StoredUpdateState, "autoCheck" | "lastCheckedAt">,
  nowMs: number = Date.now(),
): boolean {
  if (!state.autoCheck) return false;
  if (state.lastCheckedAt === null) return true;
  return nowMs - state.lastCheckedAt >= UPDATE_CHECK_INTERVAL_MS;
}

interface GitHubReleaseApiResponse {
  tag_name?: string;
  html_url?: string;
  body?: string;
  published_at?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  assets?: Array<{
    name?: string;
    browser_download_url?: string;
    size?: number;
  }>;
}

function truncateReleaseNotes(notes: string, maxChars: number = 2000): string {
  const trimmed = notes.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

export async function checkForAppUpdates(options?: {
  currentVersion?: string;
}): Promise<UpdateCheckResult> {
  requireOnline();
  const currentVersion = options?.currentVersion ?? APP_VERSION;
  const invoke = getTauriInvoke();
  let result: UpdateCheckResult;

  if (invoke) {
    result = await invoke<UpdateCheckResult>("check_for_updates");
  } else {
    const resp = await workbenchFetch(GITHUB_LATEST_RELEASE_API, {
      headers: {
        Accept: "application/vnd.github+json",
      },
    });
    if (resp.status === 403 || resp.status === 429) {
      throw new Error("GitHub API rate limit reached while checking updates; try again shortly.");
    }
    if (!resp.ok) {
      throw new Error(`GitHub Releases returned HTTP ${resp.status} while checking updates`);
    }
    const payload = (await resp.json()) as GitHubReleaseApiResponse;
    const tagName = (payload.tag_name ?? "").trim();
    const latestVersion = tagName.replace(/^[vV]+/, "");
    const platform = detectUpdatePlatform();
    const assets: ReleaseAssetInfo[] = Array.isArray(payload.assets)
      ? payload.assets
          .filter(
            (a): a is { name: string; browser_download_url: string; size?: number } =>
              typeof a?.name === "string" && typeof a?.browser_download_url === "string",
          )
          .map((a) => ({
            name: a.name,
            downloadUrl: a.browser_download_url,
            size: typeof a.size === "number" ? a.size : 0,
          }))
      : [];
    const releaseUrl =
      payload.html_url && isAllowedReleaseUrl(payload.html_url)
        ? payload.html_url
        : GITHUB_RELEASES_URL;
    const matchedAsset = selectPlatformAsset(assets, platform);
    const updateAvailable =
      !payload.draft &&
      !payload.prerelease &&
      isNewerVersion(currentVersion, latestVersion);

    result = {
      currentVersion,
      latestVersion,
      tagName,
      updateAvailable,
      releaseUrl,
      downloadUrl: matchedAsset?.downloadUrl ?? releaseUrl,
      downloadAssetName: matchedAsset?.name ?? null,
      releaseNotes: truncateReleaseNotes(payload.body ?? ""),
      publishedAt: payload.published_at ?? null,
      platform,
    };
  }

  const prev = loadStoredUpdateState();
  saveStoredUpdateState({
    ...prev,
    lastCheckedAt: Date.now(),
    cachedResult: result,
  });

  return result;
}

export async function openReleaseDownload(url: string): Promise<void> {
  if (isStrictOffline()) return;
  const safeUrl = isAllowedReleaseUrl(url) ? url : GITHUB_RELEASES_URL;
  const invoke = getTauriInvoke();
  if (invoke) {
    await invoke<void>("open_release_url", { url: safeUrl });
    return;
  }
  if (typeof window !== "undefined") {
    window.open(safeUrl, "_blank", "noopener,noreferrer");
  }
}

export interface SignedUpdateProgress {
  phase: "started" | "progress" | "finished";
  downloadedBytes: number;
  totalBytes?: number | null;
}

/**
 * Runs 1-click Ed25519-signed in-app install & restart on Desktop.
 * Returns `"installed"` if restart was triggered, `"fallback"` if no signed `latest.json`
 * manifest exists for the release (caller should fall back to `openReleaseDownload`),
 * or `"up-to-date"` if already current.
 */
export async function installSignedDesktopUpdate(): Promise<
  "installed" | "fallback" | "up-to-date"
> {
  if (isStrictOffline()) {
    throw new Error("Strict offline mode is enabled.");
  }
  const invoke = getTauriInvoke();
  if (!invoke) return "fallback";
  try {
    await invoke<void>("install_signed_update");
    return "installed";
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("NO_SIGNED_MANIFEST:")) return "fallback";
    if (msg.startsWith("UP_TO_DATE:")) return "up-to-date";
    throw err instanceof Error ? err : new Error(msg);
  }
}
