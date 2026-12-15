import { beforeEach, describe, expect, it, vi } from "vitest";

// The OpenRouter provider always emits tool-input-delta alongside a tool
// call, so the no-delta fallback and the non-JSON rejection are driven
// through a synthetic SDK stream instead of the wire fixture.
const harness = vi.hoisted(() => ({
  parts: [],
  rawFinishReason: "stop",
  finishReason: "stop",
}));

vi.mock("ai", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    streamText: () => ({
      stream: (async function* () {
        for (const part of harness.parts) yield part;
      })(),
      get rawFinishReason() {
        return Promise.resolve(harness.rawFinishReason);
      },
      get finishReason() {
        return Promise.resolve(harness.finishReason);
      },
    }),
  };
});

vi.mock("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: () => ({ chat: () => ({}) }),
}));

import { POST } from "../route";

const makeReq = (body) => ({
  json: () => Promise.resolve(body),
});

const drain = async (res) => {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    out += decoder.decode(value);
  }
  return out;
};

const frames = (out) =>
  out
    .split("\n\n")
    .map((line) => line.replace(/^data: /, ""))
    .filter((line) => line && line !== "[DONE]")
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

beforeEach(() => {
  harness.parts = [];
  harness.rawFinishReason = "stop";
  harness.finishReason = "stop";
});

describe("/api/chat tool stream parts", () => {
  it("falls back to the assembled input when no tool-input-delta arrives", async () => {
    harness.parts = [
      { type: "start" },
      {
        type: "tool-input-start",
        id: "call_1",
        toolName: "web_search",
      },
      { type: "tool-input-end", id: "call_1" },
      {
        type: "tool-call",
        toolCallId: "call_1",
        toolName: "web_search",
        input: { query: "hello" },
      },
      {
        type: "finish-step",
        finishReason: "tool-calls",
        rawFinishReason: "tool_calls",
        usage: {},
        providerMetadata: undefined,
      },
      {
        type: "finish",
        finishReason: "tool-calls",
        rawFinishReason: "tool_calls",
      },
    ];
    harness.rawFinishReason = "tool_calls";
    harness.finishReason = "tool-calls";

    const res = await POST(
      makeReq({
        model: "xiaomi/mimo-v2.5",
        messages: [{ role: "user", content: "search hello" }],
        apiKey: "k",
        tools: [
          {
            type: "function",
            function: {
              name: "web_search",
              description: "search",
              parameters: {},
            },
          },
        ],
      }),
    );

    const out = await drain(res);
    const toolFrames = frames(out).flatMap(
      (frame) => frame.choices?.[0]?.delta?.tool_calls ?? [],
    );
    expect(toolFrames).toHaveLength(2);
    expect(toolFrames[0]).toMatchObject({
      index: 0,
      id: "call_1",
      function: { name: "web_search", arguments: "" },
    });
    expect(toolFrames[1]).toMatchObject({
      index: 0,
      function: { arguments: '{"query":"hello"}' },
    });
    expect(out).toContain("data: [DONE]");
  });

  it("rejects non-JSON tool input instead of passing raw text on", async () => {
    harness.parts = [
      {
        type: "tool-input-start",
        id: "call_1",
        toolName: "custom_tool",
        inputEncoding: "text",
      },
      {
        type: "tool-call",
        toolCallId: "call_1",
        toolName: "custom_tool",
        input: {},
      },
      {
        type: "finish-step",
        finishReason: "tool-calls",
        rawFinishReason: "tool_calls",
        usage: undefined,
        providerMetadata: undefined,
      },
    ];
    harness.rawFinishReason = undefined;
    harness.finishReason = "tool-calls";

    const res = await POST(
      makeReq({
        model: "xiaomi/mimo-v2.5",
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    const out = await drain(res);
    expect(out).toContain('"type":"error"');
    expect(out).toContain("Unsupported non-JSON tool input");
    expect(out).not.toContain('"tool_calls"');
    expect(out).not.toContain("data: [DONE]");
  });
});
