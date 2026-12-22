import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import AppearanceSection from "../AppearanceSection";

const mockSetTheme = vi.fn();
let mockThemeState = { theme: "system", setTheme: mockSetTheme, resolvedTheme: "light" };

vi.mock("next-themes", () => ({
  useTheme: () => mockThemeState,
  ThemeProvider: ({ children }) => children,
}));

import { resetModels } from "@/stores/models";
import SettingsModal from "../SettingsModal";

const TEST_MODEL = "google/gemini-3.1-flash-lite";

const renderModal = (overrides = {}) => {
  const props = {
    isOpen: true,
    onClose: vi.fn(),
    onSave: vi.fn(),
    titleGenerationModel: TEST_MODEL,
    onTitleGenerationModelChange: vi.fn(),
    ...overrides,
  };
  const utils = render(<SettingsModal {...props} />);
  return { ...utils, props };
};

const goToSection = async (user, label) => {
  const nav = screen.getByRole("navigation", { name: /settings sections/i });
  await user.click(
    within(nav).getByRole("tab", { name: new RegExp(`^${label}`, "i") }),
  );
  await screen.findByRole("heading", { name: new RegExp(`^${label}$`, "i") });
};

beforeEach(() => {
  localStorage.clear();
  resetModels();
  vi.restoreAllMocks();
  mockSetTheme.mockClear();
  mockThemeState = {
    theme: "system",
    setTheme: mockSetTheme,
    resolvedTheme: "light",
  };
});

describe("SettingsModal", () => {
  it("takes its accessible name from the title above the tabs", async () => {
    // The Settings heading names the dialog independently from the active tab.
    renderModal();
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: /^settings$/i })).toBeInTheDocument();
    });
  });

  it("renders when isOpen is true", async () => {
    renderModal();
    await waitFor(() => {
      expect(screen.getByText(/^Settings$/)).toBeInTheDocument();
    });
  });

  it("starts on the Keys section", async () => {
    renderModal();
    expect(
      await screen.findByRole("heading", { name: /^Keys$/ }),
    ).toBeInTheDocument();
  });

  it("switches active section via the horizontal tabs", async () => {
    const user = userEvent.setup();
    renderModal();
    await goToSection(user, "Models");
    expect(
      screen.getByRole("heading", { name: /^Models$/ }),
    ).toBeInTheDocument();
  });

  it("preloads the stored API key when opened", async () => {
    localStorage.setItem("hack_club_ai_key", "stored-key");
    renderModal();
    const input = await screen.findByLabelText(/hcai api key/i);
    expect(input.value).toBe("stored-key");
  });

  it("keeps the two key fields separate and disables browser autofill", async () => {
    const user = userEvent.setup();
    localStorage.setItem("hack_club_ai_key", "sk-hc-one");
    localStorage.setItem("e2b_api_key", "e2b-two");
    renderModal();

    const hcai = await screen.findByLabelText(/hcai api key/i);
    // Each field reads only its own stored key — they must never merge.
    expect(hcai).toHaveValue("sk-hc-one");

    // `type=password` + no autocomplete is what makes a password manager fill
    // the same saved credential into both, so both opt out of autofill.
    expect(hcai).toHaveAttribute("autocomplete", "off");

    // The E2B key moved to Integrations; it still reads its own stored key and
    // still opts out of autofill there.
    await goToSection(user, "Integrations");
    // `selector` narrows past the reveal button, whose aria-label ("Show E2B
    // API key") matches the same text.
    const e2b = screen.getByLabelText(/e2b api key/i, { selector: "input" });
    expect(e2b).toHaveValue("e2b-two");
    expect(e2b).toHaveAttribute("autocomplete", "off");
  });

  it("keeps the E2B key out of the Keys section", async () => {
    renderModal();
    await screen.findByLabelText(/hcai api key/i);
    expect(screen.queryByLabelText(/e2b api key/i)).toBeNull();
  });

  it("offers the Exa backends with MCP selected by default", async () => {
    const user = userEvent.setup();
    const onSearchProviderChange = vi.fn();
    renderModal({ onSearchProviderChange });
    await goToSection(user, "Integrations");

    const group = screen.getByRole("radiogroup", { name: /web search/i });
    expect(within(group).getByRole("radio", { name: /^exa mcp$/i })).toBeChecked();
    expect(
      within(group).getByRole("radio", { name: /^exa hack club$/i }),
    ).not.toBeChecked();

    await user.click(
      within(group).getByRole("radio", { name: /^exa hack club$/i }),
    );
    expect(onSearchProviderChange).toHaveBeenCalledWith("hackclub");
  });

  it("shows an error when saving with an empty key", async () => {
    const user = userEvent.setup();
    const { props } = renderModal();
    const saveBtn = await screen.findByRole("button", {
      name: /save and connect/i,
    });
    await user.click(saveBtn);
    expect(
      await screen.findByText(/valid api key is required/i),
    ).toBeInTheDocument();
    expect(props.onSave).not.toHaveBeenCalled();
    expect(localStorage.getItem("hack_club_ai_key")).toBe(null);
  });

  it("saves the trimmed key on success", async () => {
    const user = userEvent.setup();
    const { props } = renderModal();
    const input = await screen.findByLabelText(/hcai api key/i);
    await user.clear(input);
    await user.type(input, "  my-key  ");
    await user.click(screen.getByRole("button", { name: /save and connect/i }));
    expect(props.onSave).toHaveBeenCalledWith("my-key");
    expect(localStorage.getItem("hack_club_ai_key")).toBe("my-key");
    expect(props.onClose).toHaveBeenCalled();
  });

  it("toggles key visibility via the eye button", async () => {
    renderModal();
    const input = await screen.findByLabelText(/hcai api key/i);
    expect(input.type).toBe("password");
    const wrapper = input.parentElement;
    const eyeBtn = wrapper.querySelector("button");
    fireEvent.click(eyeBtn);
    await waitFor(() => {
      expect(input.type).toBe("text");
    });
  });

  it("clears the error when the user starts typing", async () => {
    const user = userEvent.setup();
    renderModal();
    const saveBtn = await screen.findByRole("button", {
      name: /save and connect/i,
    });
    await user.click(saveBtn);
    expect(
      await screen.findByText(/valid api key is required/i),
    ).toBeInTheDocument();
    const input = screen.getByLabelText(/hcai api key/i);
    await user.type(input, "k");
    expect(
      screen.queryByText(/valid api key is required/i),
    ).not.toBeInTheDocument();
  });

  it("calls onClose when Cancel is clicked", async () => {
    const user = userEvent.setup();
    const { props } = renderModal();
    await screen.findByText(/^Settings$/);
    await user.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(props.onClose).toHaveBeenCalled();
  });

  it("fetches models on open", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          data: [
            { id: "google/gemini-3.1-flash-lite", name: "Gemini 3.1 Flash Lite" },
            { id: "openai/gpt-4o", name: "GPT-4o" },
          ],
        }),
    });
    vi.stubGlobal("fetch", fetchMock);
    renderModal();
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/models",
        expect.objectContaining({ signal: expect.anything() }),
      );
    });
  });

  it("renders the max tokens slider with the current value", async () => {
    const user = userEvent.setup();
    renderModal({ maxTokens: 8192 });
    await goToSection(user, "Models");
    const slider = await screen.findByRole("slider");
    expect(slider.value).toBe("8192");
    expect(screen.getByLabelText(/^Max Output Tokens$/i)).toHaveValue(8192);
  });

  it("calls onMaxTokensChange when the slider is moved", async () => {
    const user = userEvent.setup();
    const onMaxTokensChange = vi.fn();
    renderModal({ maxTokens: 1024, onMaxTokensChange });
    await goToSection(user, "Models");
    const slider = await screen.findByRole("slider");
    fireEvent.change(slider, { target: { value: "2048" } });
    expect(onMaxTokensChange).toHaveBeenCalledWith(2048);
  });

  it("toggles the showMetrics switch", async () => {
    const user = userEvent.setup();
    const onShowMetricsChange = vi.fn();
    renderModal({ showMetrics: false, onShowMetricsChange });
    await goToSection(user, "Appearance");
    await screen.findByText(/^show metrics$/i);
    const metricsLabel = screen.getByText(/^show metrics$/i);
    const outerRow = metricsLabel.parentElement.parentElement;
    const toggleBtn = outerRow.querySelector("button");
    fireEvent.click(toggleBtn);
    expect(onShowMetricsChange).toHaveBeenCalledWith(true);
  });

  it("changes the inline view frequency", async () => {
    const user = userEvent.setup();
    const onInlineViewFrequencyChange = vi.fn();
    renderModal({
      inlineViewFrequency: "sometimes",
      onInlineViewFrequencyChange,
    });
    await goToSection(user, "Appearance");
    const group = await screen.findByRole("radiogroup", {
      name: /inline views/i,
    });
    fireEvent.click(within(group).getByRole("radio", { name: /^often$/i }));
    expect(onInlineViewFrequencyChange).toHaveBeenCalledWith("often");
  });

  it("changes the inline view output format", async () => {
    const user = userEvent.setup();
    const onInlineViewFormatChange = vi.fn();
    renderModal({
      inlineViewFrequency: "sometimes",
      inlineViewFormat: "json-render",
      onInlineViewFormatChange,
    });
    await goToSection(user, "Appearance");
    const group = await screen.findByRole("radiogroup", {
      name: /view output/i,
    });
    fireEvent.click(within(group).getByRole("radio", { name: /^html$/i }));
    expect(onInlineViewFormatChange).toHaveBeenCalledWith("html");
  });

  it("renders a dark mode selector with three options", async () => {
    const user = userEvent.setup();
    renderModal();
    await goToSection(user, "Appearance");
    const group = screen.getByRole("radiogroup", { name: /color mode/i });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^light$/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^system$/i })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: /^dark$/i })).toBeInTheDocument();
  });

  it("marks the active dark mode option as checked", async () => {
    const user = userEvent.setup();
    mockThemeState = {
      theme: "dark",
      setTheme: mockSetTheme,
      resolvedTheme: "dark",
    };
    renderModal();
    await goToSection(user, "Appearance");
    await waitFor(() => {
      expect(screen.getByRole("radio", { name: /^dark$/i })).toBeChecked();
    });
    expect(screen.getByRole("radio", { name: /^light$/i })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: /^system$/i })).not.toBeChecked();
  });

  it("calls setTheme with the chosen dark mode value", async () => {
    const user = userEvent.setup();
    mockThemeState = {
      theme: "light",
      setTheme: mockSetTheme,
      resolvedTheme: "light",
    };
    renderModal();
    await goToSection(user, "Appearance");
    await user.click(screen.getByRole("radio", { name: /^dark$/i }));
    expect(mockSetTheme).toHaveBeenCalledWith("dark");
    await user.click(screen.getByRole("radio", { name: /^system$/i }));
    expect(mockSetTheme).toHaveBeenCalledWith("system");
  });

  it("renders the color theme select with the current value", async () => {
    const user = userEvent.setup();
    const onThemeChange = vi.fn();
    renderModal({ theme: "sunrise", onThemeChange });
    await goToSection(user, "Appearance");
    // React Aria's select trigger is a button with aria-haspopup="listbox",
    // not role="combobox". Asserting by accessible name also pins that the
    // current value is what a screen reader announces.
    const trigger = screen.getByRole("button", { name: /sunrise/i });
    expect(trigger).toHaveAttribute("aria-haspopup", "listbox");
  });

  it("strips injection characters from a typed font name", async () => {
    const user = userEvent.setup();
    const onGoogleFontChange = vi.fn();
    renderModal({ theme: "custom", onGoogleFontChange });
    await goToSection(user, "Appearance");

    fireEvent.change(screen.getByLabelText(/^google font$/i), {
      target: { value: 'AB"; }C' },
    });
    expect(onGoogleFontChange).toHaveBeenLastCalledWith("AB C");
  });

  it("hides the Google Font field outside custom mode", async () => {
    const user = userEvent.setup();
    renderModal({ theme: "aurora" });
    await goToSection(user, "Appearance");
    expect(screen.queryByLabelText(/^google font$/i)).toBeNull();
  });
});

// AppearanceSection is controlled, so typing needs a harness that feeds the
// value back the way the settings store does; a static prop would restore the
// old value on every keystroke and never accumulate the typed name.
function ControllableAppearance({ onGoogleFontChange }) {
  const [font, setFont] = useState("Inter");
  return (
    <AppearanceSection
      theme="custom"
      googleFont={font}
      onGoogleFontChange={(value) => {
        setFont(value);
        onGoogleFontChange(value);
      }}
    />
  );
}

describe("AppearanceSection Google Font", () => {
  it("lets the user type any Google Font family name", async () => {
    const user = userEvent.setup();
    const onGoogleFontChange = vi.fn();
    render(<ControllableAppearance onGoogleFontChange={onGoogleFontChange} />);

    const input = screen.getByLabelText(/^google font$/i);
    expect(input).toHaveValue("Inter");

    await user.clear(input);
    await user.type(input, "Space Grotesk");

    expect(input).toHaveValue("Space Grotesk");
    expect(onGoogleFontChange).toHaveBeenLastCalledWith("Space Grotesk");
  });
});

describe("SettingsModal switches", () => {
  it("exposes each switch as role=switch reflecting its state", async () => {
    const user = userEvent.setup();
    renderModal({ showThinking: true, showMetrics: false });
    await goToSection(user, "Appearance");

    const thinking = screen.getByRole("switch", { name: /^show thinking$/i });
    expect(thinking).toHaveAttribute("aria-checked", "true");

    const metrics = screen.getByRole("switch", {
      name: /^show metrics$/i,
    });
    expect(metrics).toHaveAttribute("aria-checked", "false");
  });

  it("names each switch from its visible label", async () => {
    const user = userEvent.setup();
    renderModal();
    await goToSection(user, "Appearance");

    const metrics = screen.getByRole("switch", {
      name: /^show metrics$/i,
    });
    expect(metrics).toHaveAccessibleDescription(/token count and timing/i);
  });

  it("toggles when the visible label is clicked", async () => {
    const user = userEvent.setup();
    const onShowThinkingChange = vi.fn();
    renderModal({ showThinking: false, onShowThinkingChange });
    await goToSection(user, "Appearance");

    await user.click(screen.getByText(/^Show Thinking$/));

    expect(onShowThinkingChange).toHaveBeenCalledWith(true);
  });

  it("removes the sandbox tab from settings", async () => {
    renderModal();
    const nav = screen.getByRole("navigation", { name: /settings sections/i });
    expect(
      within(nav).queryByRole("tab", { name: /^sandbox/i }),
    ).not.toBeInTheDocument();
  });

  it("allows typing a max tokens value below the minimum before committing", async () => {
    const user = userEvent.setup();
    const onMaxTokensChange = vi.fn();
    renderModal({ maxTokens: 32000, onMaxTokensChange });
    await goToSection(user, "Models");
    const input = await screen.findByLabelText(/^Max Output Tokens$/i);
    await user.clear(input);
    expect(input).toHaveValue(null);
    await user.type(input, "512");
    expect(onMaxTokensChange).toHaveBeenLastCalledWith(512);
    await user.clear(input);
    await user.type(input, "64");
    await user.tab();
    expect(onMaxTokensChange).toHaveBeenLastCalledWith(128);
  });
});
