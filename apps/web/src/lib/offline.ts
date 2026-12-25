import { create } from "zustand";

export const OFFLINE_KEY = "pstash.strictOffline.v1";
export const OFFLINE_MESSAGE = "Strict offline mode is on. Change it in Settings → General to connect.";

function readPreference(): boolean {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(OFFLINE_KEY) === "true";
  } catch {
    return false;
  }
}

// Read before the first render so startup effects see the saved policy.
export const useStrictOffline = create<boolean>(() => readPreference());
export const isStrictOffline = useStrictOffline.getState;

export function setStrictOffline(enabled: boolean): boolean {
  useStrictOffline.setState(enabled, true);
  try {
    window.localStorage.setItem(OFFLINE_KEY, String(enabled));
    return true;
  } catch {
    // Keep the policy active for this session even if persistence is unavailable.
    return false;
  }
}

/**
 * Hydrate frontend Strict Offline state from native `~/.pstash/strict-offline.json` on startup
 * BEFORE pushing any WebView state back to Rust, preventing fresh/cleared `localStorage` from
 * silently wiping a persisted native `{"enabled": true}` offline policy.
 */
export async function hydrateNativeStrictOffline(
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>,
): Promise<boolean> {
  let nativeEnabled = false;
  try {
    nativeEnabled = Boolean(await invoke("get_strict_offline"));
  } catch {
    nativeEnabled = false;
  }
  const currentLocal = isStrictOffline();
  const merged = nativeEnabled || currentLocal;
  if (merged !== currentLocal) {
    setStrictOffline(merged);
  }
  if (merged && !nativeEnabled) {
    await invoke("set_strict_offline", { enabled: true }).catch(() => {});
    await invoke("oauth_pkce_cancel").catch(() => {});
  }
  return merged;
}

export function syncOfflinePreference(event: StorageEvent): void {
  if (
    (event.key === OFFLINE_KEY || event.key === null) &&
    (!event.storageArea || event.storageArea === window.localStorage)
  ) {
    useStrictOffline.setState(readPreference(), true);
  }
}

export function requireOnline(): void {
  if (isStrictOffline()) throw new Error(OFFLINE_MESSAGE);
}

// A transport can outlive its settings panel. Check at dispatch, including retries.
let pending = new AbortController();
useStrictOffline.subscribe((offline) => {
  if (offline) pending.abort();
  else pending = new AbortController();
});

export const workbenchFetch: typeof fetch = async (input, init) => {
  requireOnline();
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (!callerSignal) {
    return fetch(input, { ...init, signal: pending.signal });
  }
  if (typeof AbortSignal.any === "function") {
    return fetch(input, {
      ...init,
      signal: AbortSignal.any([pending.signal, callerSignal]),
    });
  }
  const combined = new AbortController();
  const forwardAbort = (src: AbortSignal) => {
    if (!combined.signal.aborted) combined.abort(src.reason);
  };
  if (pending.signal.aborted) {
    combined.abort(pending.signal.reason);
  } else if (callerSignal.aborted) {
    combined.abort(callerSignal.reason);
  }
  const onPending = () => forwardAbort(pending.signal);
  const onCaller = () => forwardAbort(callerSignal);
  pending.signal.addEventListener("abort", onPending, { once: true });
  callerSignal.addEventListener("abort", onCaller, { once: true });
  try {
    return await fetch(input, { ...init, signal: combined.signal });
  } finally {
    pending.signal.removeEventListener("abort", onPending);
    callerSignal.removeEventListener("abort", onCaller);
  }
};
