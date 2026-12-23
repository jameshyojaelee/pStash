import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

function storage() {
  const values = new Map<string, string>();
  return {
    setItem: (k: string, v: string) => void values.set(k, v),
    getItem: (k: string) => values.get(k) ?? null,
    removeItem: (k: string) => void values.delete(k),
    text: () => JSON.stringify([...values]),
  };
}

let localStorage: ReturnType<typeof storage>;
beforeEach(() => {
  localStorage = storage();
});
afterEach(() => vi.unstubAllGlobals());

/** Loads the store the way a browser tab does: shared localStorage, its own sessionStorage. */
async function openTab(sessionStorage = storage()) {
  const activate = () => vi.stubGlobal("window", { localStorage, sessionStorage, addEventListener: () => {} });
  activate();
  vi.resetModules();
  const { useWorkbenchStore } = await import("./workbench-store");
  return {
    sessionStorage,
    config: () => useWorkbenchStore.getState().aiProviderConfig,
    set: (patch: Parameters<ReturnType<typeof useWorkbenchStore.getState>["setAiProviderConfig"]>[0]) => {
      activate();
      useWorkbenchStore.getState().setAiProviderConfig(patch);
    },
  };
}

describe("AI provider keys", () => {
  for (const remember of [true, false]) {
    it(`drops a ${remember ? "remembered" : "session"} key when the provider changes`, async () => {
      const tab = await openTab();
      tab.set({ mode: "openai" });
      tab.set({ apiKey: "invented-openai", persistApiKeyLocally: remember });
      tab.set({ model: "example" });
      expect(tab.config().apiKey).toBe("invented-openai");

      tab.set({ mode: "anthropic" });
      expect(tab.config()).toMatchObject({ apiKey: "", persistApiKeyLocally: false });
      expect(localStorage.text()).not.toContain("invented-openai");
      expect(tab.sessionStorage.text()).not.toContain("invented-openai");
    });

    it(`keeps a ${remember ? "remembered" : "session"} key when the tab reloads`, async () => {
      const tab = await openTab();
      tab.set({ mode: "openai" });
      tab.set({ apiKey: "invented-openai", persistApiKeyLocally: remember });
      const reloaded = await openTab(tab.sessionStorage);
      expect(reloaded.config()).toMatchObject({ mode: "openai", apiKey: "invented-openai" });
    });
  }

  it("does not pair a session key with a provider chosen in another tab", async () => {
    const first = await openTab();
    first.set({ mode: "openai" });
    first.set({ apiKey: "invented-openai" });
    const second = await openTab();
    second.set({ mode: "anthropic" });

    const reloaded = await openTab(first.sessionStorage);
    expect(reloaded.config()).toMatchObject({ mode: "anthropic", apiKey: "" });
  });
});
