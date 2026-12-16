import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getDefaultSetting,
  readSetting,
  SETTING_KEYS,
  writeSetting,
} from "../settings";

const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";
const DEFAULT_TITLE_MODEL = "qwen/qwen3-next-80b-a3b-instruct";

describe("settings registry", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it("declares every persisted key once", () => {
    expect(SETTING_KEYS).toEqual([
      "apiKey",
      "e2bApiKey",
      "selectedModel",
      "titleGenerationModel",
      "inlineViewModel",
      "thinkingLevel",
      "artifactsEnabled",
      "inlineViewFrequency",
      "inlineViewFormat",
      "webSearchEnabled",
      "searchProvider",
      "agentModeEnabled",
      "showThinking",
      "showSandboxCode",
      "showSandboxOutput",
      "showMetrics",
      "animationsEnabled",
      "maxTokens",
      "theme",
      "openRouterProviders",
      "googleFont",
      "accentColor",
      "favoriteModels",
    ]);
  });

  it("exposes SSR-safe defaults", () => {
    expect(getDefaultSetting("selectedModel")).toBe(DEFAULT_MODEL);
    expect(getDefaultSetting("titleGenerationModel")).toBe(DEFAULT_TITLE_MODEL);
    expect(getDefaultSetting("inlineViewModel")).toBe("openai/gpt-6-luna");
    expect(getDefaultSetting("thinkingLevel")).toBe("medium");
    expect(getDefaultSetting("artifactsEnabled")).toBe(false);
    expect(getDefaultSetting("inlineViewFrequency")).toBe("sometimes");
    expect(getDefaultSetting("inlineViewFormat")).toBe("description");
    expect(getDefaultSetting("webSearchEnabled")).toBe(false);
    expect(getDefaultSetting("searchProvider")).toBe("mcp");
    expect(getDefaultSetting("agentModeEnabled")).toBe(false);
    expect(getDefaultSetting("showThinking")).toBe(false);
    expect(getDefaultSetting("showSandboxCode")).toBe(true);
    expect(getDefaultSetting("showSandboxOutput")).toBe(true);
    expect(getDefaultSetting("showMetrics")).toBe(true);
    expect(getDefaultSetting("maxTokens")).toBe(32000);
    expect(getDefaultSetting("theme")).toBe("aurora");
    expect(getDefaultSetting("googleFont")).toBe("Inter");
    expect(getDefaultSetting("accentColor")).toBe("#ec3750");
    expect(getDefaultSetting("apiKey")).toBe("");
    expect(getDefaultSetting("e2bApiKey")).toBe("");
  });

  it("returns defaults when nothing is stored", () => {
    expect(readSetting("selectedModel")).toBe(DEFAULT_MODEL);
    expect(readSetting("maxTokens")).toBe(32000);
  });

  it("round-trips a string setting through its storage key", () => {
    writeSetting("selectedModel", "qwen/qwen3.6-flash");
    expect(localStorage.getItem("selected_model")).toBe("qwen/qwen3.6-flash");
    expect(readSetting("selectedModel")).toBe("qwen/qwen3.6-flash");
  });

  it("round-trips a JSON setting through its storage key", () => {
    writeSetting("maxTokens", 1024);
    expect(localStorage.getItem("max_tokens")).toBe("1024");
    expect(readSetting("maxTokens")).toBe(1024);
  });

  it("round-trips the thinking level through its storage key", () => {
    writeSetting("thinkingLevel", "high");
    expect(localStorage.getItem("thinking_level")).toBe("high");
    expect(readSetting("thinkingLevel")).toBe("high");
  });

  it("reads an unknown stored level back as the default", () => {
    // `effort` values are model-dependent and the picker's label assumes a
    // known level, so junk in storage must not become a selected-but-labelled
    // neither value.
    localStorage.setItem("thinking_level", "galaxy-brain");
    expect(readSetting("thinkingLevel")).toBe("medium");
  });

  it("migrates the old thinking toggle into a level", () => {
    localStorage.setItem("thinking_enabled", "false");
    expect(readSetting("thinkingLevel")).toBe("off");

    localStorage.setItem("thinking_enabled", "true");
    expect(readSetting("thinkingLevel")).toBe("medium");
  });

  it("prefers the new thinking level over the legacy toggle", () => {
    localStorage.setItem("thinking_enabled", "false");
    localStorage.setItem("thinking_level", "high");
    expect(readSetting("thinkingLevel")).toBe("high");
  });

  it("maps in-memory names to legacy storage keys", () => {
    writeSetting("titleGenerationModel", DEFAULT_TITLE_MODEL);
    expect(localStorage.getItem("title_generation_model")).toBe(
      DEFAULT_TITLE_MODEL,
    );

    writeSetting("agentModeEnabled", true);
    expect(localStorage.getItem("agent_mode_enabled")).toBe("true");

    writeSetting("showSandboxCode", false);
    expect(localStorage.getItem("show_sandbox_code")).toBe("false");
  });

  it("falls back to the default for malformed JSON", () => {
    localStorage.setItem("max_tokens", "not-json");
    expect(readSetting("maxTokens")).toBe(32000);
  });

  it("round-trips an arbitrary Google Font family name", () => {
    // The font field is free text, so a family outside the suggested list has
    // to survive a write/read pair rather than snapping back to the default.
    writeSetting("googleFont", "Space Grotesk");
    expect(localStorage.getItem("google_font")).toBe("Space Grotesk");
    expect(readSetting("googleFont")).toBe("Space Grotesk");
  });

  it("strips characters that could break out of the font CSS value", () => {
    localStorage.setItem("google_font", 'Inter";} html {display:none}');
    expect(readSetting("googleFont")).toBe("Inter html displaynone");
  });

  it("reads a blank stored font back as the default", () => {
    localStorage.setItem("google_font", "   ");
    expect(readSetting("googleFont")).toBe("Inter");
  });

  it("returns the default for an unknown key", () => {
    expect(readSetting("nope")).toBeUndefined();
  });

  it("treats missing stored values as defaults", () => {
    localStorage.removeItem("thinking_level");
    expect(readSetting("thinkingLevel")).toBe("medium");
  });

  it("keeps an old inline views opt-out when upgrading to frequencies", () => {
    // The boolean used to live under this exact key. Someone who turned views
    // off must stay off, not be opted back in by the new default.
    localStorage.setItem("inline_views_enabled", "false");
    expect(readSetting("inlineViewFrequency")).toBe("off");

    localStorage.setItem("inline_views_enabled", "true");
    expect(readSetting("inlineViewFrequency")).toBe("sometimes");
  });

  it("normalizes an unknown inline view frequency", () => {
    localStorage.setItem("inline_views_enabled", "wall-to-wall");
    expect(readSetting("inlineViewFrequency")).toBe("sometimes");
  });

  it("round-trips the inline view format and defaults unknown values", () => {
    writeSetting("inlineViewFormat", "html");
    expect(localStorage.getItem("inline_view_format")).toBe("html");
    expect(readSetting("inlineViewFormat")).toBe("html");

    localStorage.setItem("inline_view_format", "teapot");
    expect(readSetting("inlineViewFormat")).toBe("description");
  });

  it("defaults the search backend to Exa MCP and round-trips the choice", () => {
    expect(readSetting("searchProvider")).toBe("mcp");

    writeSetting("searchProvider", "hackclub");
    expect(localStorage.getItem("search_provider")).toBe("hackclub");
    expect(readSetting("searchProvider")).toBe("hackclub");

    // A stored value no build knows reads back as the default backend rather
    // than an id the executor cannot run.
    localStorage.setItem("search_provider", "some-other-exa");
    expect(readSetting("searchProvider")).toBe("mcp");
  });
});
