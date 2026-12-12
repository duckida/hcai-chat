import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import ResponseMetrics from "../ResponseMetrics";

describe("ResponseMetrics", () => {
  it("returns null when usage is not provided", () => {
    const { container } = render(<ResponseMetrics usage={null} duration={0} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders a duration dash instead of NaN when the server sent no duration", () => {
    render(
      <ResponseMetrics
        usage={{
          inputTokens: 1,
          outputTokens: 1,
          model: "google/gemini-3.1-flash-lite",
        }}
        duration={undefined}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Generation time" }),
    ).toHaveTextContent("—");
    expect(screen.queryByText(/NaN/)).not.toBeInTheDocument();
  });

  it("treats missing token counts as zero rather than NaN", () => {
    render(
      <ResponseMetrics
        usage={{ model: "google/gemini-3.1-flash-lite" }}
        duration={1}
      />,
    );
    expect(screen.getByText("0 tokens")).toBeInTheDocument();
  });

  it("displays total token count", () => {
    render(
      <ResponseMetrics
        usage={{ inputTokens: 100, outputTokens: 50, model: "google/gemini-3.1-flash-lite" }}
        duration={1.5}
      />,
    );
    expect(screen.getByText("150 tokens")).toBeInTheDocument();
  });

  it("formats short durations in milliseconds", () => {
    render(
      <ResponseMetrics
        usage={{ inputTokens: 1, outputTokens: 1, model: "google/gemini-3.1-flash-lite" }}
        duration={0.5}
      />,
    );
    expect(screen.getByText("500ms")).toBeInTheDocument();
  });

  it("formats mid-range durations in seconds", () => {
    render(
      <ResponseMetrics
        usage={{ inputTokens: 1, outputTokens: 1, model: "google/gemini-3.1-flash-lite" }}
        duration={5.2}
      />,
    );
    expect(screen.getByText("5.2s")).toBeInTheDocument();
  });

  it("formats long durations in minutes and seconds", () => {
    render(
      <ResponseMetrics
        usage={{ inputTokens: 1, outputTokens: 1, model: "google/gemini-3.1-flash-lite" }}
        duration={125}
      />,
    );
    expect(screen.getByText("2m 5s")).toBeInTheDocument();
  });

  it("displays tokens per second reported by the route", () => {
    render(
      <ResponseMetrics
        usage={{
          inputTokens: 1,
          outputTokens: 100,
          tokensPerSecond: 50,
          model: "google/gemini-3.1-flash-lite",
        }}
        duration={2}
      />,
    );
    expect(screen.getByText("50.00 t/s")).toBeInTheDocument();
  });

  it("never derives a rate from the clock when the route sent none", () => {
    // 100 output tokens over 2s *looks* like 50 t/s, which is exactly the
    // fabricated number this strip must not show: only OpenRouter's token
    // counts over its own generation window may produce a rate.
    render(
      <ResponseMetrics
        usage={{ inputTokens: 1, outputTokens: 100, model: "google/gemini-3.1-flash-lite" }}
        duration={2}
      />,
    );
    expect(screen.queryByText(/t\/s/)).not.toBeInTheDocument();
    expect(screen.getByText("—")).toBeInTheDocument();
  });

  it("does not display cost when cost is null", () => {
    render(
      <ResponseMetrics
        usage={{
          inputTokens: 1,
          outputTokens: 1,
          model: "google/gemini-3.1-flash-lite",
          cost: null,
        }}
        duration={1}
      />,
    );
    expect(screen.queryByText(/\$/)).not.toBeInTheDocument();
  });

  it("displays formatted cost when cost is set", () => {
    render(
      <ResponseMetrics
        usage={{
          inputTokens: 1,
          outputTokens: 1,
          model: "google/gemini-3.1-flash-lite",
          cost: 0.0123,
        }}
        duration={1}
      />,
    );
    expect(screen.getByText("$0.0123")).toBeInTheDocument();
  });

  it("uses the total OpenRouter reported rather than re-adding the parts", () => {
    // Total is the billed figure; when it disagrees with input + output the
    // frame's own total is the one that is right.
    render(
      <ResponseMetrics
        usage={{
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 162,
          model: "google/gemini-3.1-flash-lite",
        }}
        duration={1}
      />,
    );
    expect(screen.getByText("162 tokens")).toBeInTheDocument();
  });

  it("shows OpenRouter's cached and reasoning token counts", async () => {
    const user = userEvent.setup();
    render(
      <ResponseMetrics
        usage={{
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          cachedTokens: 40,
          reasoningTokens: 25,
          model: "google/gemini-3.1-flash-lite",
        }}
        duration={1}
      />,
    );

    await user.tab();
    const tooltip = await screen.findByRole("tooltip");
    expect(within(tooltip).getByText("Cached input: 40")).toBeInTheDocument();
    expect(within(tooltip).getByText("Reasoning: 25")).toBeInTheDocument();
  });

  it("says so when the cost was estimated rather than billed", async () => {
    const user = userEvent.setup();
    render(
      <ResponseMetrics
        usage={{
          inputTokens: 1,
          outputTokens: 1,
          model: "google/gemini-3.1-flash-lite",
          cost: 0.01,
          costSource: "catalog",
        }}
        duration={1}
      />,
    );

    // The cost metric is the last trigger in the strip.
    await user.tab();
    await user.tab();
    await user.tab();
    await user.tab();
    const tooltip = await screen.findByRole("tooltip");
    expect(
      within(tooltip).getByText("Estimated from OpenRouter's catalog prices."),
    ).toBeInTheDocument();
  });
});
