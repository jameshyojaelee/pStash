import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearGoogleOAuthSession,
  createGoogleWorkspaceClient,
  formatLlmError,
  loadGoogleOAuthSession,
  saveGoogleOAuthSession,
} from "./ai-client";
import { IntegrationsSettingsTab } from "../components/settings/IntegrationsSettingsTab";
import { CloningCampaignBoard } from "../components/campaign/CloningCampaignBoard";

function createMemoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => Array.from(data.keys())[index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
  };
}

describe("M5.3: Google OAuth sessionStorage secrets & auto-refresh client", () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;

  let sessionStorageMock: Storage;
  let localStorageMock: Storage;

  beforeEach(() => {
    sessionStorageMock = createMemoryStorage();
    localStorageMock = createMemoryStorage();
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: {
        sessionStorage: sessionStorageMock,
        localStorage: localStorageMock,
      },
    });
  });

  afterEach(() => {
    clearGoogleOAuthSession();
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        writable: true,
        value: originalWindow,
      });
    }
    vi.restoreAllMocks();
  });

  it("persists optional clientSecret in sessionStorage only (never localStorage) and allows clearing", () => {
    saveGoogleOAuthSession({
      clientId: "desktop-client-id.apps.googleusercontent.com",
      clientSecret: "GOCSPX-secret-value",
      refreshToken: "1//refresh-tok",
      expiresAt: 1_900_000_000_000,
    });

    expect(localStorageMock.length).toBe(0);
    expect(loadGoogleOAuthSession()).toEqual({
      clientId: "desktop-client-id.apps.googleusercontent.com",
      clientSecret: "GOCSPX-secret-value",
      refreshToken: "1//refresh-tok",
      expiresAt: 1_900_000_000_000,
    });

    // Updating token expiry preserves clientId and clientSecret
    saveGoogleOAuthSession({ expiresAt: 1_900_003_600_000 });
    expect(loadGoogleOAuthSession().clientSecret).toBe("GOCSPX-secret-value");

    // Clearing clientSecret deletes it cleanly without touching refreshToken/clientId
    saveGoogleOAuthSession({ clientSecret: "" });
    expect(loadGoogleOAuthSession()).toEqual({
      clientId: "desktop-client-id.apps.googleusercontent.com",
      refreshToken: "1//refresh-tok",
      expiresAt: 1_900_003_600_000,
    });
  });

  it("refreshes expired/empty access tokens using sessionStorage clientSecret even when Settings is closed", async () => {
    saveGoogleOAuthSession({
      clientId: "desktop-client-id.apps.googleusercontent.com",
      clientSecret: "GOCSPX-persisted-secret",
      refreshToken: "1//stored-refresh-token",
    });

    const fetchCalls: Array<{ url: string; method?: string; body?: string }> = [];
    let workspaceAttempt = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const bodyStr = typeof init?.body === "string" ? init.body : undefined;
      fetchCalls.push({ url, method: init?.method, body: bodyStr });

      if (url === "https://oauth2.googleapis.com/token") {
        return new Response(
          JSON.stringify({
            access_token: "ya29.fresh-access-token",
            expires_in: 3600,
            refresh_token: "1//rotated-refresh-token",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      workspaceAttempt++;
      if (workspaceAttempt === 1) {
        return new Response(JSON.stringify({ error: { code: 401, message: "Expired" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }

      return new Response(
        JSON.stringify({
          user: {
            emailAddress: "researcher@lab.org",
            displayName: "Lab Researcher",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const refreshedEvents: Array<{ accessToken: string; expiresAt?: number }> = [];
    const client = createGoogleWorkspaceClient("", {
      onTokenRefreshed: (accessToken, expiresAt) => {
        refreshedEvents.push({ accessToken, expiresAt });
      },
    });

    const user = await client.testConnection();
    expect(user.emailAddress).toBe("researcher@lab.org");

    const tokenCall = fetchCalls.find((c) => c.url === "https://oauth2.googleapis.com/token");
    expect(tokenCall).toBeDefined();
    const form = new URLSearchParams(tokenCall!.body);
    expect(form.get("client_id")).toBe("desktop-client-id.apps.googleusercontent.com");
    expect(form.get("client_secret")).toBe("GOCSPX-persisted-secret");
    expect(form.get("refresh_token")).toBe("1//stored-refresh-token");
    expect(form.get("grant_type")).toBe("refresh_token");

    expect(refreshedEvents).toHaveLength(1);
    expect(refreshedEvents[0].accessToken).toBe("ya29.fresh-access-token");
    expect(typeof refreshedEvents[0].expiresAt).toBe("number");
    expect(loadGoogleOAuthSession().refreshToken).toBe("1//rotated-refresh-token");
    expect(loadGoogleOAuthSession().clientSecret).toBe("GOCSPX-persisted-secret");
  });

  it("hydrates stored clientId & clientSecret into IntegrationsSettingsTab and recognizes refreshToken auth in CloningCampaignBoard", () => {
    saveGoogleOAuthSession({
      clientId: "hydrated-client-id",
      clientSecret: "GOCSPX-hydrated-secret",
      refreshToken: "1//hydrated-refresh",
    });

    const settingsHtml = renderToStaticMarkup(
      React.createElement(IntegrationsSettingsTab, { isDark: true }),
    );
    expect(settingsHtml).toContain('value="hydrated-client-id"');
    expect(settingsHtml).toContain('value="GOCSPX-hydrated-secret"');

    // Even when googleConfig.accessToken is empty (initial state), refreshToken in sessionStorage enables direct Sheets sync
    const boardHtml = renderToStaticMarkup(
      React.createElement(CloningCampaignBoard, { isOpen: true, onClose: () => {} }),
    );
    expect(boardHtml).toContain("Create or append campaign rows directly in Google Sheets");
  });

  it("PS-P1-4: formatLlmError redacts Anthropic, OpenAI, Gemini, Notion, and Bearer secrets including across 240-char truncation boundaries", () => {
    const leaked = JSON.stringify({
      error: {
        message:
          "Invalid API key provided: sk-ant-api03-SECRETKEY1234567890abcdef and Bearer ntn_SECRETTOKEN987654321 and AIzaSySECRETKEY1234567890",
      },
    });
    const out = formatLlmError("Anthropic API", {
      status: 401,
      ok: false,
      text: leaked,
      headers: {},
    });
    expect(out).not.toContain("sk-ant-");
    expect(out).not.toContain("SECRETKEY");
    expect(out).not.toContain("SECRETTOKEN");
    expect(out).not.toContain("AIzaSy");
    expect(out).toContain("[REDACTED]");

    const boundary = `${"a".repeat(234)}sk-ant-api03-BOUNDARYSECRET1234567890`;
    const boundaryOut = formatLlmError("Anthropic API", {
      status: 401,
      ok: false,
      text: boundary,
      headers: {},
    });
    expect(boundaryOut).not.toContain("sk-ant");
    expect(boundaryOut).not.toContain("BOUNDARYSECRET");
  });
});
