import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/chat/route";
import { setStoredApiKey } from "@/lib/api-client";
import { getInlineViewEntry, inlineViewKey, resetInlineViewCache } from "@/lib/inline-view-cache";
import { resetInlineViewFontCache } from "@/lib/inline-view-font";
import { conversationsStore, resetConversations } from "@/stores/conversations";
import { resetSettings, settingsStore } from "@/stores/settings";
import { readTurnDeltas, resetTurn, turnStore } from "@/stores/turn";
import Message from "../Message";

const builder = vi.hoisted(() => ({ requests: [], respond: null }));

vi.mock("@openrouter/ai-sdk-provider", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createOpenRouter: (opts) =>
      actual.createOpenRouter({
        ...opts,
        fetch: async (_url, init) => {
          const body = JSON.parse(init.body);
          builder.requests.push(body);
          return builder.respond(body, builder.requests.length - 1);
        },
      }),
  };
});

const wireChunk = (delta, finish = null, extra = {}) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })}\n\n`;

function streamResponse(html) {
  return new Response(
    [
      wireChunk({ reasoning: "Building the chart" }),
      wireChunk({ content: html }),
      wireChunk({}, "stop", {
        usage: {
          prompt_tokens: 5,
          completion_tokens: 10,
          total_tokens: 15,
          cost: 0.001,
        },
      }),
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

beforeEach(() => {
  resetSettings();
  resetTurn();
  resetConversations();
  resetInlineViewCache();
  resetInlineViewFontCache();
  localStorage.clear();
  setStoredApiKey("test-key");
  settingsStore.setState({
    inlineViewFrequency: "sometimes",
    inlineViewFormat: "json-render",
    inlineViewModel: "qwen/qwen3.6-flash",
    openRouterProviders: { "qwen/qwen3.6-flash": "alibaba/fp8" },
  });
  builder.requests.length = 0;
  builder.respond = null;
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    expect(url).toBe("/api/chat");
    return POST({ json: async () => JSON.parse(options.body) });
  }));
});

describe("description view generation", () => {
  it("runs a saved brief through the real route, stream parser, cache and sandboxed frame", async () => {
    const html = '<div class="hcai-view">Completed chart</div>';
    builder.respond = () => streamResponse(html);
    turnStore.setState({ streamingContent: "A separate chat answer", streamingThinking: "Separate reasoning" });
    const turnBefore = turnStore.getState();
    const conversationsBefore = conversationsStore.getState();
    const message = {
      role: "assistant",
      content: 'Before\n<inline title="Rainfall" format="json-render">A chart of monthly rainfall</inline>\nAfter',
    };
    const view = render(<Message message={message} />);

    const frame = await screen.findByTitle("Rainfall");
    expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain(html);
    expect(document.querySelector(".msg-row")).toHaveTextContent("BeforeAfter");
    expect(turnStore.getState()).toBe(turnBefore);
    expect(conversationsStore.getState()).toBe(conversationsBefore);
    expect(readTurnDeltas()).toEqual({ content: "", thinking: "" });

    expect(builder.requests).toHaveLength(1);
    const params = builder.requests[0];
    expect(params.stream).toBe(true);
    expect(params.provider).toEqual({ only: ["alibaba/fp8"] });
    expect(params.reasoning).toEqual({ enabled: true, exclude: false });
    expect(params.messages).toHaveLength(2);
    const systemText = (params.messages[0].content ?? [])
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    expect(params.messages[0].role).toBe("system");
    expect(systemText).toContain("You build one small, self-contained HTML visual");
    expect(systemText).not.toContain("## Inline Views");
    expect(params.messages[1]).toEqual({ role: "user", content: "A chart of monthly rainfall" });

    const key = inlineViewKey("A chart of monthly rainfall");
    expect(getInlineViewEntry(key)).toEqual({ status: "ready", html });
    expect(JSON.parse(localStorage.getItem("hcai_inline_view_cache"))[key]).toBe(html);
    view.unmount();
    render(<Message message={message} />);
    expect(screen.getByTitle("Rainfall").getAttribute("srcdoc")).toContain(html);
    expect(builder.requests).toHaveLength(1);
  });

  it("shows the builder error and retries through the same pipeline", async () => {
    const user = userEvent.setup();
    vi.spyOn(console, "error").mockImplementation(() => {});
    builder.respond = (_body, index) =>
      index === 0
        ? new Response(
            JSON.stringify({ error: { message: "Builder unavailable" } }),
            { status: 502, headers: { "content-type": "application/json" } },
          )
        : streamResponse("<div>Recovered chart</div>");
    render(<Message message={{ role: "assistant", content: '<inline title="Retry">A chart</inline>' }} />);

    expect(await screen.findByText(/couldn't generate this view/i)).toBeInTheDocument();
    expect(screen.queryByTitle("Retry")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect((await screen.findByTitle("Retry")).getAttribute("srcdoc")).toContain("Recovered chart");
    expect(builder.requests).toHaveLength(2);
  });
});
