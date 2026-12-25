import { afterEach, describe, expect, it, vi } from "vitest";
import { getTauriInvoke } from "../components/common/platform";
import { createIntegrationTransport } from "./ai-client";
import { checkForAppUpdates, openReleaseDownload } from "./update-checker";
import {
  OFFLINE_KEY,
  OFFLINE_MESSAGE,
  hydrateNativeStrictOffline,
  isStrictOffline,
  setStrictOffline,
  syncOfflinePreference,
  workbenchFetch,
} from "./offline";

afterEach(() => {
  setStrictOffline(false);
  vi.unstubAllGlobals();
});

describe("strict offline mode", () => {
  it("blocks existing clients at dispatch, cancels pending HTTP and resumes with a fresh signal", async () => {
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    vi.stubGlobal("fetch", send);
    const transport = createIntegrationTransport();
    const req = { url: "https://example.org/", method: "GET" as const, headers: {} };
    expect(isStrictOffline()).toBe(false);
    await transport(req);
    const signal = send.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);

    setStrictOffline(true);
    expect(signal?.aborted).toBe(true);
    await expect(transport(req)).rejects.toThrow(OFFLINE_MESSAGE);
    await expect(workbenchFetch("http://127.0.0.1:11434")).rejects.toThrow(OFFLINE_MESSAGE);
    await expect(checkForAppUpdates()).rejects.toThrow(OFFLINE_MESSAGE);
    expect(send).toHaveBeenCalledTimes(1);

    setStrictOffline(false);
    await transport(req);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]?.signal?.aborted).toBe(false);
  });

  it("prevents browser navigation and native network commands while keeping local commands available", async () => {
    const invoke = vi.fn(async () => true);
    const open = vi.fn();
    vi.stubGlobal("window", { __TAURI_INTERNALS__: { invoke }, open });
    const native = getTauriInvoke()!;
    setStrictOffline(true);
    for (const cmd of [
      "api_proxy_request", "check_for_updates", "oauth_pkce_login", "open_release_url",
      "write_local_drive_files", "start_http_mcp_server", "ws_bridge_broadcast",
    ]) {
      await expect(native(cmd)).rejects.toThrow(OFFLINE_MESSAGE);
    }
    await expect(createIntegrationTransport()({ method: "GET", headers: {}, url: "https://example.org" }))
      .rejects.toThrow(OFFLINE_MESSAGE);
    await openReleaseDownload("https://github.com/jameshyojaelee/pStash/releases");
    expect(invoke).not.toHaveBeenCalled();
    await native("vault_read_file");
    await native("stop_http_mcp_server");
    expect(invoke).toHaveBeenCalledTimes(2);

    vi.stubGlobal("window", { open });
    await openReleaseDownload("https://github.com/jameshyojaelee/pStash/releases");
    expect(open).not.toHaveBeenCalled();
  });

  it("syncs the dedicated preference and keeps enforcing it when storage fails", () => {
    const localStorage = { getItem: vi.fn(() => "true"), setItem: vi.fn() };
    vi.stubGlobal("window", { localStorage });
    syncOfflinePreference({ key: OFFLINE_KEY, storageArea: localStorage } as unknown as StorageEvent);
    expect(isStrictOffline()).toBe(true);
    expect(setStrictOffline(false)).toBe(true);
    expect(localStorage.setItem).toHaveBeenCalledWith(OFFLINE_KEY, "false");
    localStorage.setItem.mockImplementation(() => { throw new Error("quota"); });
    expect(setStrictOffline(true)).toBe(false);
    expect(isStrictOffline()).toBe(true);
    localStorage.getItem.mockReturnValue(null as unknown as string);
    syncOfflinePreference({ key: null, storageArea: localStorage } as unknown as StorageEvent);
    expect(isStrictOffline()).toBe(false);
  });

  it("preserves binary bodyBase64 Notion uploads when online and blocks them offline", async () => {
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok"));
    vi.stubGlobal("fetch", send);
    const transport = createIntegrationTransport();
    await transport({
      url: "https://api.notion.com/v1/file_uploads/1/send",
      method: "POST",
      headers: { "Content-Type": "multipart/form-data; boundary=abc" },
      bodyBase64: "AQIDBA==",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]?.body).toBeInstanceOf(Uint8Array);
    expect(Array.from(send.mock.calls[0][1]?.body as Uint8Array)).toEqual([1, 2, 3, 4]);

    setStrictOffline(true);
    await expect(
      transport({
        url: "https://api.notion.com/v1/file_uploads/1/send",
        method: "POST",
        headers: {},
        bodyBase64: "AQIDBA==",
      }),
    ).rejects.toThrow(OFFLINE_MESSAGE);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("P0-PS-2: hydrateNativeStrictOffline preserves persisted native strict-offline=true without wiping it on empty localStorage", async () => {
    const localStorage = { getItem: vi.fn(() => null), setItem: vi.fn() };
    vi.stubGlobal("window", { localStorage });
    setStrictOffline(false);
    localStorage.setItem.mockClear();

    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === "get_strict_offline") return true;
      return true;
    });

    const merged = await hydrateNativeStrictOffline(invoke);
    expect(merged).toBe(true);
    expect(isStrictOffline()).toBe(true);
    expect(localStorage.setItem).toHaveBeenCalledWith(OFFLINE_KEY, "true");
    // Must NEVER invoke set_strict_offline({ enabled: false })!
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("get_strict_offline");
  });
});
