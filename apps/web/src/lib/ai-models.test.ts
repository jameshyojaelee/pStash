import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HttpTransport } from "@pstash/bio-core";
import {
  AI_PROVIDER_DEFAULTS,
  AI_PROVIDER_MODELS,
  formatLlmError,
  getModelSafetyNotice,
  isStrictBioFilterModel,
  listProviderModels,
  runCopilotTurn,
  validateModelName,
} from "./ai-client";
import { AiCopilotSidebar } from "../components/ai/AiCopilotSidebar";
import { IntegrationsSettingsTab } from "../components/settings/IntegrationsSettingsTab";
import { useWorkbenchStore } from "../store/workbench-store";

describe("AI model selection, presets, validation & Claude bio-filter safeguards", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useWorkbenchStore.setState({
      aiSidebarOpen: false,
      aiProviderConfig: {
        mode: "local_deterministic",
        model: "pStash Bio-Engine (Offline Deterministic)",
        endpoint: "http://127.0.0.1:11434",
        apiKey: "",
        persistApiKeyLocally: false,
      },
    });
  });

  it("exposes Claude 5.5 & 5.2 presets ahead of 5.6/4.6 and defaults Claude to claude-sonnet-5-5", () => {
    const ids = AI_PROVIDER_MODELS.anthropic.map((m) => m.id);
    for (const expected of [
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
      "claude-mythos-5-2[1m]",
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-sonnet-5",
      "claude-opus-5",
      "claude-sonnet-4-5",
      "claude-opus-4-5",
    ]) {
      expect(ids, expected).toContain(expected);
    }

    // 5.5 and 5.2 must appear strictly before 5.6 and 4.6
    const first56Idx = Math.min(ids.indexOf("claude-opus-5-6"), ids.indexOf("claude-sonnet-5-6"));
    for (const pinnedSafe of [
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
      "claude-mythos-5-2[1m]",
    ]) {
      expect(ids.indexOf(pinnedSafe), pinnedSafe).toBeLessThan(first56Idx);
    }

    // Default Anthropic model must be pinned Claude Sonnet 5.5 and not a strict bio-filter model
    expect(AI_PROVIDER_DEFAULTS.anthropic.defaultModel).toBe("claude-sonnet-5-5");
    expect(isStrictBioFilterModel("anthropic", AI_PROVIDER_DEFAULTS.anthropic.defaultModel)).toBe(false);
  });

  it("exposes expanded OpenAI (GPT-6 / 5.4 / 5.3-codex) and Gemini (4 / 3 / 2.5) presets", () => {
    const openaiIds = AI_PROVIDER_MODELS.openai.map((m) => m.id);
    for (const id of [
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.3-codex",
      "gpt-5",
      "gpt-4.1",
      "gpt-4o",
      "o3",
      "o4-mini",
    ]) {
      expect(openaiIds, id).toContain(id);
    }

    const geminiIds = AI_PROVIDER_MODELS.gemini.map((m) => m.id);
    for (const id of [
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.8-flash",
      "gemini-3.1-pro-preview",
      "gemini-3.5-flash-lite",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
    ]) {
      expect(geminiIds, id).toContain(id);
    }

    // Every external provider preset must pass strict model-name validation
    for (const mode of ["anthropic", "openai", "gemini", "ollama"] as const) {
      for (const preset of AI_PROVIDER_MODELS[mode]) {
        expect(validateModelName(preset.id), `${mode}:${preset.id}`).toEqual({
          ok: true,
          model: preset.id,
        });
      }
      expect(validateModelName(AI_PROVIDER_DEFAULTS[mode].defaultModel).ok, `${mode}:default`).toBe(
        true,
      );
    }
  });

  it("flags Claude 5.6, 4.6, and rolling opus/sonnet aliases with quick-switch 5.5/5.2 buttons", () => {
    for (const strictModel of [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-opus-5-6[1m]",
      "claude-sonnet-5-6[1m]",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-opus-5.6-20261101",
      "opus",
      "sonnet",
      "OPUS",
    ]) {
      const notice = getModelSafetyNotice("anthropic", strictModel);
      expect(notice, strictModel).not.toBeNull();
      const suggested = notice?.suggestedModels.map((s) => s.id) ?? [];
      expect(suggested).toContain("claude-sonnet-5-5");
      expect(suggested).toContain("claude-opus-5-5");
      expect(suggested).toContain("claude-fable-5-2");
    }

    for (const safeModel of [
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
      "claude-mythos-5-2[1m]",
      "claude-sonnet-5",
      "claude-opus-5",
      "claude-sonnet-4-5",
      "claude-opus-4-5",
      "claude-sonnet-4-20250514",
      "haiku",
    ]) {
      expect(getModelSafetyNotice("anthropic", safeModel), safeModel).toBeNull();
    }

    // Non-Anthropic modes should never trigger the Anthropic notice
    expect(getModelSafetyNotice("openai", "gpt-6.3-astra")).toBeNull();
    expect(getModelSafetyNotice("openai", "opus")).toBeNull();
    expect(getModelSafetyNotice("gemini", "gemini-4-neon")).toBeNull();
  });

  it("validates model names accepting [1m] tags while blocking flag and shell injection", () => {
    for (const valid of [
      "claude-sonnet-5-5",
      "claude-mythos-5-2[1m]",
      "claude-opus-5-5[1m]",
      "gpt-6.3-astra",
      "gemini-3.1-pro-preview",
      "qwen2.5:14b",
      "accounts/lab/models/bio-v1_2",
      "  claude-fable-5-2  ",
    ]) {
      const res = validateModelName(valid);
      expect(res, valid).toEqual({ ok: true, model: valid.trim() });
    }

    for (const invalid of [
      "",
      "   ",
      "a".repeat(129),
      "--model",
      "-x",
      "[1m]",
      "claude-sonnet-5-5; rm -rf /",
      "claude-sonnet-5-5 | cat /etc/passwd",
      "claude-sonnet-5-5 & echo pwned",
      "claude-sonnet-5-5$(whoami)",
      "claude-sonnet-5-5`id`",
      "claude-sonnet-5-5\necho hi",
      "claude sonnet 5 5",
      "../etc/passwd",
      "models/../../secret",
    ]) {
      const res = validateModelName(invalid);
      expect(res.ok, invalid).toBe(false);
    }
  });

  it("rejects unsafe custom model names inside runCopilotTurn before making HTTP requests", async () => {
    await expect(
      runCopilotTurn({
        prompt: "Summarize this plasmid.",
        config: {
          mode: "anthropic",
          model: "--inject-flag",
          apiKey: "sk-ant-test",
        },
        activeConstruct: null,
        vaultConstructs: [],
        selection: null,
        oligos: [],
      }),
    ).rejects.toThrow(/Invalid model ID/i);

    await expect(
      runCopilotTurn({
        prompt: "Summarize this plasmid.",
        config: {
          mode: "openai",
          model: "gpt-6.3-astra; rm -rf /",
          apiKey: "sk-test",
        },
        activeConstruct: null,
        vaultConstructs: [],
        selection: null,
        oligos: [],
      }),
    ).rejects.toThrow(/Invalid model ID/i);
  });

  it("fetches and annotates live models for Anthropic, OpenAI, Gemini, and Ollama", async () => {
    const mockTransport: HttpTransport = async (req) => {
      if (req.url.includes("api.anthropic.com/v1/models")) {
        return {
          status: 200,
          ok: true,
          headers: {},
          text: JSON.stringify({
            data: [
              { id: "claude-opus-5-6", display_name: "Claude Opus 5.6" },
              { id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5" },
            ],
          }),
        };
      }
      if (req.url.includes("api.openai.com/v1/models")) {
        return {
          status: 200,
          ok: true,
          headers: {},
          text: JSON.stringify({
            data: [
              { id: "gpt-6.3-astra" },
              { id: "gpt-5" },
              { id: "text-embedding-3-large" },
              { id: "o4-mini" },
            ],
          }),
        };
      }
      if (req.url.includes("generativelanguage.googleapis.com")) {
        return {
          status: 200,
          ok: true,
          headers: {},
          text: JSON.stringify({
            models: [
              {
                name: "models/gemini-4-neon",
                displayName: "Gemini 4 Neon",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/embedding-001",
                displayName: "Embedding",
                supportedGenerationMethods: ["embedContent"],
              },
            ],
          }),
        };
      }
      return {
        status: 200,
        ok: true,
        headers: {},
        text: JSON.stringify({
          models: [{ name: "qwen2.5:14b" }, { name: "llama3.1:8b" }],
        }),
      };
    };

    const anthropic = await listProviderModels(
      { mode: "anthropic", model: "claude-sonnet-5-5", apiKey: "sk-ant-test" },
      mockTransport,
    );
    expect(anthropic).toHaveLength(2);
    expect(anthropic.find((m) => m.id === "claude-opus-5-6")?.bioFilterWarning).toBe(true);
    expect(anthropic.find((m) => m.id === "claude-sonnet-5-5")?.bioFilterWarning).toBe(false);

    const openai = await listProviderModels(
      { mode: "openai", model: "gpt-6.3-astra", apiKey: "sk-test" },
      mockTransport,
    );
    expect(openai.map((m) => m.id)).toEqual(["gpt-5", "gpt-6.3-astra", "o4-mini"]);

    const gemini = await listProviderModels(
      { mode: "gemini", model: "gemini-4-neon", apiKey: "AIza-test" },
      mockTransport,
    );
    expect(gemini.map((m) => m.id)).toEqual(["gemini-4-neon"]);

    const ollama = await listProviderModels(
      { mode: "ollama", model: "llama3.1:8b", apiKey: "", endpoint: "http://127.0.0.1:11434" },
      mockTransport,
    );
    expect(ollama.map((m) => m.id)).toEqual(["qwen2.5:14b", "llama3.1:8b"]);
  });

  it("renders inline Claude 5.6 & rolling alias notice with one-click 5.5 switch buttons in Settings and Sidebar", () => {
    vi.spyOn(React, "useSyncExternalStore").mockImplementation(
      (_subscribe, getSnapshot) => getSnapshot(),
    );

    useWorkbenchStore.setState({
      aiSidebarOpen: true,
      aiProviderConfig: {
        mode: "anthropic",
        model: "claude-opus-5-6",
        apiKey: "",
      },
    });

    const settings56 = renderToStaticMarkup(
      React.createElement(IntegrationsSettingsTab, { isDark: true }),
    );
    expect(settings56).toContain("Claude Mythos 5.2 (1M)");
    expect(settings56).toContain("Sonnet 5.5");
    expect(settings56).toContain("Opus 5.5");
    expect(settings56).toContain("Strict [bio] safeguard warning on Claude 5.6 / 4.6");

    const sidebar56 = renderToStaticMarkup(React.createElement(AiCopilotSidebar));
    expect(sidebar56).toContain("Custom model ID…");
    expect(sidebar56).toContain("Sonnet 5.5");
    expect(sidebar56).toContain("Opus 5.5");

    // Rolling alias `opus` entered as custom model should also show the quiet inline warning & custom input
    useWorkbenchStore.setState({
      aiSidebarOpen: true,
      aiProviderConfig: {
        mode: "anthropic",
        model: "opus",
        apiKey: "",
      },
    });
    const settingsRolling = renderToStaticMarkup(
      React.createElement(IntegrationsSettingsTab, { isDark: true }),
    );
    expect(settingsRolling).toContain("Rolling Claude alias may resolve to 5.6");
    expect(settingsRolling).toContain('aria-label="Custom model ID"');

    const sidebarRolling = renderToStaticMarkup(React.createElement(AiCopilotSidebar));
    expect(sidebarRolling).toContain("Rolling alias resolves to 5.6");
    expect(sidebarRolling).toContain('aria-label="Custom AI model ID"');
  });

  it("appends a model-switch tip when Anthropic returns a [bio] safeguard error", () => {
    const msg = formatLlmError("Anthropic API", {
      status: 400,
      ok: false,
      headers: {},
      text: "Opus 5.6's safeguards flagged this message. Details: [bio]",
    });
    expect(msg).toContain("Switch to Claude 5.5, 5.2, or 4.5");
  });
});
