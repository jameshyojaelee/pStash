import { describe, expect, it } from "vitest";
import type { HttpTransport } from "@pstash/bio-core";
import {
  AI_PROVIDER_DEFAULTS,
  AI_PROVIDER_MODELS,
  formatLlmError,
  getModelSafetyNotice,
  isStrictBioFilterModel,
  listProviderModels,
} from "./ai-client";

describe("AI model selection & Claude bio-filter safeguards", () => {
  it("exposes Claude 5.5, 5, and 4.5 bio-friendly models alongside 5.6/4.6 options", () => {
    const ids = AI_PROVIDER_MODELS.anthropic.map((m) => m.id);
    expect(ids).toContain("claude-sonnet-5-5");
    expect(ids).toContain("claude-opus-5-5");
    expect(ids).toContain("claude-sonnet-5");
    expect(ids).toContain("claude-opus-5");
    expect(ids).toContain("claude-sonnet-4-5");
    expect(ids).toContain("claude-opus-4-5");
    expect(ids).toContain("claude-sonnet-5-6");
    expect(ids).toContain("claude-opus-5-6");
    // Default Anthropic model must NOT be a strict 5.6/4.6 bio-filter model
    expect(isStrictBioFilterModel("anthropic", AI_PROVIDER_DEFAULTS.anthropic.defaultModel)).toBe(false);
  });

  it("flags Claude Opus/Sonnet 5.6 and 4.6 with quick-switch alternatives, but not 5.5/5/4.5", () => {
    for (const strictModel of [
      "claude-opus-5-6",
      "claude-sonnet-5-6",
      "claude-opus-4-6",
      "claude-sonnet-4-6",
      "claude-opus-5.6-20261101",
    ]) {
      const notice = getModelSafetyNotice("anthropic", strictModel);
      expect(notice, strictModel).not.toBeNull();
      expect(notice?.suggestedModels.map((s) => s.id)).toContain("claude-sonnet-5-5");
      expect(notice?.suggestedModels.map((s) => s.id)).toContain("claude-opus-5-5");
      expect(notice?.suggestedModels.map((s) => s.id)).toContain("claude-sonnet-5");
    }

    for (const safeModel of [
      "claude-sonnet-5-5",
      "claude-opus-5-5",
      "claude-sonnet-5",
      "claude-opus-5",
      "claude-sonnet-4-5",
      "claude-opus-4-5",
      "claude-sonnet-4-20250514",
    ]) {
      expect(getModelSafetyNotice("anthropic", safeModel), safeModel).toBeNull();
    }

    // Non-Anthropic modes should never trigger the Anthropic notice
    expect(getModelSafetyNotice("openai", "gpt-5")).toBeNull();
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
            data: [{ id: "gpt-5" }, { id: "text-embedding-3-large" }, { id: "o4-mini" }],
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
                name: "models/gemini-2.5-pro",
                displayName: "Gemini 2.5 Pro",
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
      { mode: "openai", model: "gpt-5", apiKey: "sk-test" },
      mockTransport,
    );
    expect(openai.map((m) => m.id)).toEqual(["gpt-5", "o4-mini"]);

    const gemini = await listProviderModels(
      { mode: "gemini", model: "gemini-2.5-pro", apiKey: "AIza-test" },
      mockTransport,
    );
    expect(gemini.map((m) => m.id)).toEqual(["gemini-2.5-pro"]);

    const ollama = await listProviderModels(
      { mode: "ollama", model: "llama3.1:8b", apiKey: "", endpoint: "http://127.0.0.1:11434" },
      mockTransport,
    );
    expect(ollama.map((m) => m.id)).toEqual(["qwen2.5:14b", "llama3.1:8b"]);
  });

  it("appends a model-switch tip when Anthropic returns a [bio] safeguard error", () => {
    const msg = formatLlmError("Anthropic API", {
      status: 400,
      ok: false,
      headers: {},
      text: "Opus 5.6's safeguards flagged this message. Details: [bio]",
    });
    expect(msg).toContain("Switch to Claude 5.5, 5, or 4.5");
  });
});
