/**
 * Centralized platform detection, OSI Desktop/Mobile host bridge & shortcut label formatting.
 */

import { requireOnline } from "../../lib/offline";
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";

export type PlatformKey = "darwin" | "win32" | "linux" | "ios" | "ipados";

export interface SafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export type OsiHostPlatform = "macos" | "windows" | "linux" | "ios" | "ipados";

export interface OsiHostContext {
  readonly schemaVersion: 1;
  readonly hostVersion: string;
  readonly platform: OsiHostPlatform;
  readonly studioSlug: string;
  readonly vaultRoot: string;
  readonly safeAreaInsets: SafeAreaInsets;
  readonly applePencilConnected: boolean;
  readonly pendingOpenFile?: string | null;
  readonly pendingHandoffId?: string | null;
  readonly returnToHub: () => void;
  readonly openStudio: (
    slug: string,
    options?: { handoffId?: string; filePath?: string },
  ) => Promise<void>;
}

export interface OsiSystemInfo {
  deviceClass: "iphone" | "ipad" | "desktop";
  osVersion: string;
  memoryTierMb: number;
  safeAreaInsets: SafeAreaInsets;
  vaultRoot: string;
  strictOffline: boolean;
  applePencilSupported: boolean;
}

export interface OsiPickedFile {
  path: string;
  name: string;
  extension: string;
  sizeBytes: number;
}

export interface OsiHandoffPayload {
  handoffId: string;
  fromStudio: string;
  toStudio: string;
  mimeType: string;
  label: string;
  fileName: string;
  filePath: string;
  createdAtIso: string;
  metadata?: Record<string, unknown>;
}

export type OsiHapticStyle =
  | "light"
  | "medium"
  | "heavy"
  | "selection"
  | "success"
  | "warning";

export interface OsiSaveOrShareOptions {
  filename?: string;
  suggestedName?: string;
  bytesBase64: string;
  mimeType?: string;
  anchorRect?: { x: number; y: number; width: number; height: number } | null;
}

export interface OsiCreateHandoffInput {
  fromStudio: string;
  toStudio: string;
  mimeType: string;
  label: string;
  fileName?: string;
  filename?: string;
  bytesBase64: string;
  payloadContract?: string;
  cleanSha256?: string;
  sourceSha256?: string;
  rawInputSha256s?: string[];
  recipeSha256?: string;
  reproScriptSha256?: string;
  runId?: string;
  designRef?: string;
  calibration?: Record<string, unknown>;
  styleContract?: Record<string, unknown>;
  sourceUri?: string;
  sourceRev?: string;
  appVersion?: string;
  attachedFiles?: string[];
  metadata?: Record<string, unknown>;
}

type RawTauriInvoke = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

type RawTauriListen = <T = unknown>(
  event: string,
  handler: (ev: { payload: T }) => void,
) => Promise<() => void>;

interface OsiWindow extends Window {
  __OSI_HOST__?: OsiHostContext;
  __TAURI__?: {
    core?: { invoke?: RawTauriInvoke };
    event?: { listen?: RawTauriListen };
  };
}

function getOsiWindow(): OsiWindow | null {
  if (typeof window === "undefined") return null;
  return window as OsiWindow;
}

export function getOsiHost(): OsiHostContext | null {
  return getOsiWindow()?.__OSI_HOST__ ?? null;
}

export function isOsiHost(): boolean {
  return getOsiHost() !== null;
}

export function isOsiMobileHost(): boolean {
  const host = getOsiHost();
  return host !== null && (host.platform === "ios" || host.platform === "ipados");
}

export function isIosPlatform(): boolean {
  if (isOsiMobileHost()) return true;
  if (typeof navigator === "undefined") return false;
  const ua = (navigator.userAgent || "").toLowerCase();
  const plat = (navigator.platform || "").toLowerCase();
  if (
    ua.includes("iphone") ||
    ua.includes("ipad") ||
    ua.includes("ipod") ||
    plat.includes("iphone") ||
    plat.includes("ipad") ||
    plat.includes("ipod")
  ) {
    return true;
  }
  return plat === "macintel" && (navigator.maxTouchPoints ?? 0) > 1;
}

export function detectPlatform(): PlatformKey {
  const host = getOsiHost();
  if (host) {
    switch (host.platform) {
      case "macos":
        return "darwin";
      case "windows":
        return "win32";
      case "linux":
        return "linux";
      case "ios":
        return "ios";
      case "ipados":
        return "ipados";
    }
  }
  if (typeof navigator === "undefined") return "darwin";
  const ua = (navigator.userAgent || "").toLowerCase();
  const plat = (navigator.platform || "").toLowerCase();
  if (
    ua.includes("ipad") ||
    plat.includes("ipad") ||
    (plat === "macintel" && (navigator.maxTouchPoints ?? 0) > 1)
  ) {
    return "ipados";
  }
  if (
    ua.includes("iphone") ||
    ua.includes("ipod") ||
    plat.includes("iphone") ||
    plat.includes("ipod")
  ) {
    return "ios";
  }
  const uaData = (
    navigator as Navigator & { userAgentData?: { platform?: string } }
  ).userAgentData;
  const raw = (
    uaData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    ""
  ).toLowerCase();
  if (raw.includes("mac") || raw.includes("darwin")) return "darwin";
  if (raw.includes("win")) return "win32";
  return "linux";
}

export function isMacPlatform(): boolean {
  return detectPlatform() === "darwin";
}

export function isTauriEnvironment(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export type TauriInvokeFn = <T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export type TauriListenFn = <T = unknown>(
  event: string,
  cb: (evt: { payload: T }) => void,
) => Promise<() => void>;

const networkCommands = new Set([
  "api_proxy_request",
  "run_claude_cli_prompt",
  "check_for_updates",
  "open_release_url",
  "oauth_pkce_login",
  "write_local_drive_files",
  "start_http_mcp_server",
  "ws_bridge_broadcast",
]);

export function getTauriInvoke(): TauriInvokeFn | null {
  if (!isTauriEnvironment()) return null;
  return async <T = unknown>(cmd: string, args?: Record<string, unknown>) => {
    const unprefixed = cmd.includes("|") ? cmd.slice(cmd.indexOf("|") + 1) : cmd;
    if (networkCommands.has(cmd) || networkCommands.has(unprefixed)) {
      requireOnline();
    }
    const qualified =
      isOsiMobileHost() && !cmd.startsWith("plugin:")
        ? `plugin:pstash|${cmd}`
        : cmd;
    return tauriInvoke<T>(qualified, args);
  };
}

export function getTauriListen(): TauriListenFn | null {
  if (!isTauriEnvironment()) return null;
  return <T = unknown>(event: string, cb: (evt: { payload: T }) => void) =>
    tauriListen<T>(event, cb);
}

/**
 * Invoke a shared native OpenScienceInfra iOS platform command (`plugin:osi-platform|<cmd>`).
 */
export async function invokeOsiPlatform<T = unknown>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const qualified = cmd.startsWith("plugin:")
    ? cmd
    : `plugin:osi-platform|${cmd}`;
  if (isTauriEnvironment()) {
    return tauriInvoke<T>(qualified, args);
  }
  const fallbackInvoke = getOsiWindow()?.__TAURI__?.core?.invoke;
  if (fallbackInvoke) {
    return fallbackInvoke<T>(qualified, args);
  }
  throw new Error(`OSI platform IPC unavailable for ${cmd}`);
}

function saveOrShareFile(
  options: OsiSaveOrShareOptions,
): Promise<{ path: string; shared: boolean }>;
function saveOrShareFile(
  suggestedName: string,
  bytesBase64: string,
  mimeType?: string,
  anchorRect?: { x: number; y: number; width: number; height: number } | null,
): Promise<{ path: string; shared: boolean }>;
function saveOrShareFile(
  nameOrOptions: string | OsiSaveOrShareOptions,
  bytesBase64Arg?: string,
  mimeTypeArg = "application/octet-stream",
  anchorRectArg?: { x: number; y: number; width: number; height: number } | null,
): Promise<{ path: string; shared: boolean }> {
  if (typeof nameOrOptions === "string") {
    return invokeOsiPlatform<{ path: string; shared: boolean }>(
      "save_or_share_file",
      {
        suggestedName: nameOrOptions,
        bytesBase64: bytesBase64Arg ?? "",
        mimeType: mimeTypeArg,
        anchorRect: anchorRectArg ?? null,
      },
    );
  }
  const suggestedName =
    nameOrOptions.suggestedName ?? nameOrOptions.filename ?? "export.bin";
  return invokeOsiPlatform<{ path: string; shared: boolean }>(
    "save_or_share_file",
    {
      suggestedName,
      bytesBase64: nameOrOptions.bytesBase64,
      mimeType: nameOrOptions.mimeType ?? "application/octet-stream",
      anchorRect: nameOrOptions.anchorRect ?? null,
    },
  );
}

export const osiPlatform = {
  getSystemInfo: () => invokeOsiPlatform<OsiSystemInfo>("get_system_info"),
  setStrictOffline: (enabled: boolean) =>
    invokeOsiPlatform<boolean>("set_strict_offline", { enabled }),
  pickFiles: (extensions: string[], multiple = true) =>
    invokeOsiPlatform<OsiPickedFile[]>("pick_files", { extensions, multiple }),
  saveOrShareFile,
  vaultReadBytes: (path: string) =>
    invokeOsiPlatform<{ bytesBase64: string; sizeBytes: number }>(
      "vault_read_bytes",
      { path },
    ),
  vaultWriteBytes: (
    studioSlug: string,
    relativeName: string,
    bytesBase64: string,
  ) =>
    invokeOsiPlatform<OsiPickedFile>("vault_write_bytes", {
      studioSlug,
      relativeName,
      bytesBase64,
    }),
  createHandoff: (input: OsiCreateHandoffInput) => {
    const fileName = input.fileName ?? input.filename ?? "handoff.bin";
    return invokeOsiPlatform<OsiHandoffPayload>("create_handoff", {
      input: {
        fromStudio: input.fromStudio,
        toStudio: input.toStudio,
        mimeType: input.mimeType,
        label: input.label,
        fileName,
        bytesBase64: input.bytesBase64,
        ...(input.payloadContract !== undefined ? { payloadContract: input.payloadContract } : {}),
        ...(input.cleanSha256 !== undefined ? { cleanSha256: input.cleanSha256 } : {}),
        ...(input.sourceSha256 !== undefined ? { sourceSha256: input.sourceSha256 } : {}),
        ...(input.rawInputSha256s !== undefined ? { rawInputSha256s: input.rawInputSha256s } : {}),
        ...(input.recipeSha256 !== undefined ? { recipeSha256: input.recipeSha256 } : {}),
        ...(input.reproScriptSha256 !== undefined
          ? { reproScriptSha256: input.reproScriptSha256 }
          : {}),
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.designRef !== undefined ? { designRef: input.designRef } : {}),
        ...(input.calibration !== undefined ? { calibration: input.calibration } : {}),
        ...(input.styleContract !== undefined ? { styleContract: input.styleContract } : {}),
        ...(input.sourceUri !== undefined ? { sourceUri: input.sourceUri } : {}),
        ...(input.sourceRev !== undefined ? { sourceRev: input.sourceRev } : {}),
        ...(input.appVersion !== undefined ? { appVersion: input.appVersion } : {}),
        ...(input.attachedFiles !== undefined ? { attachedFiles: input.attachedFiles } : {}),
        ...(input.metadata ? { metadata: input.metadata } : {}),
      },
    });
  },
  consumeHandoff: (handoffId: string) =>
    invokeOsiPlatform<{ payload: OsiHandoffPayload; bytesBase64: string }>(
      "consume_handoff",
      { handoffId },
    ),
  triggerHaptic: (style: OsiHapticStyle = "light") =>
    invokeOsiPlatform<void>("trigger_haptic", { style }).catch(() => {}),
};

/**
 * Subscribe to OSI host lifecycle events (`osi:memory-warning`, `osi:open-file`,
 * `osi:handoff-received`, `osi:pencil-double-tap`) across both Tauri events and
 * `window` CustomEvent fallback.
 */
export async function listenOsiEvent<T = unknown>(
  eventName: string,
  cb: (payload: T) => void,
): Promise<() => void> {
  if (typeof window === "undefined") return () => {};
  const cleanups: Array<() => void> = [];

  const domHandler = (ev: Event) => {
    cb((ev as CustomEvent<T>).detail);
  };
  window.addEventListener(eventName, domHandler);
  cleanups.push(() => window.removeEventListener(eventName, domHandler));

  try {
    if (isTauriEnvironment()) {
      const unlisten = await tauriListen<T>(eventName, (ev) => cb(ev.payload));
      cleanups.push(unlisten);
    } else if (getOsiWindow()?.__TAURI__?.event?.listen) {
      const unlisten = await getOsiWindow()!.__TAURI__!.event!.listen!<T>(
        eventName,
        (ev) => cb(ev.payload),
      );
      cleanups.push(unlisten);
    }
  } catch {
    // DOM CustomEvent listener remains active as fallback
  }

  return () => {
    for (const fn of cleanups) {
      try {
        fn();
      } catch {
        // ignore cleanup error
      }
    }
  };
}

/**
 * Mark document root with `.osi-mobile-host`, `data-osi-studio`, and sync
 * `--osi-safe-*` CSS variables from `host.safeAreaInsets` if non-zero.
 */
export function initOsiMobileDocument(slug = "pstash"): void {
  const host = getOsiHost();
  if (!host || !isOsiMobileHost() || typeof document === "undefined") return;
  const root = document.documentElement;
  root.classList.add("osi-mobile-host");
  document.body?.classList.add("osi-mobile-host");
  root.dataset.osiStudio = slug;

  const insets = host.safeAreaInsets;
  if (
    insets &&
    (insets.top > 0 || insets.right > 0 || insets.bottom > 0 || insets.left > 0)
  ) {
    root.style.setProperty("--osi-safe-top", `${insets.top}px`);
    root.style.setProperty("--osi-safe-right", `${insets.right}px`);
    root.style.setProperty("--osi-safe-bottom", `${insets.bottom}px`);
    root.style.setProperty("--osi-safe-left", `${insets.left}px`);
  }
}

/**
 * Format a keyboard shortcut using platform-native modifier glyphs (`⌘`/`⌥`/`⇧` on macOS and
 * iPad hardware keyboards, `Ctrl+`/`Alt+`/`Shift+` on Windows & Linux).
 */
export function formatShortcut(
  key: string,
  mods: { mod?: boolean; shift?: boolean; alt?: boolean; ctrl?: boolean } = {},
): string {
  const mac = isMacPlatform() || isIosPlatform();
  const parts: string[] = [];
  if (mods.ctrl) parts.push(mac ? "⌃" : "Ctrl");
  if (mods.alt) parts.push(mac ? "⌥" : "Alt");
  if (mods.shift) parts.push(mac ? "⇧" : "Shift");
  if (mods.mod) parts.push(mac ? "⌘" : "Ctrl");
  parts.push(key);
  return mac ? parts.join("") : parts.join("+");
}
