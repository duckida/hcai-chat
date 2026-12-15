import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../route";

const TEST_MODEL = "xiaomi/mimo-v2.5";

// Run the real AI SDK and real OpenRouter provider; stub only the provider's
// fetch so every assertion can look at the outbound HTTP body.
const harness = vi.hoisted(() => ({
  requests: [],
  options: [],
  respond: null,
}));

vi.mock("@openrouter/ai-sdk-provider", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createOpenRouter: (opts) => {
      harness.options.push(opts);
      return actual.createOpenRouter({
        ...opts,
        fetch: async (_url, init) => {
          const body = JSON.parse(init.body);
          harness.requests.push(body);
          if (!harness.respond) {
            throw new Error("No fetch responder configured");
          }
          return harness.respond(body, harness.requests.length - 1);
        },
      });
    },
  };
});

const makeReq = (body) => ({
  json: () => Promise.resolve(body),
});

const WIRE_USAGE = {
  prompt_tokens: 5,
  completion_tokens: 7,
  total_tokens: 12,
  cost: 0.001,
  prompt_tokens_details: { cached_tokens: 2 },
  completion_tokens_details: { reasoning_tokens: 3 },
};

const wireChunk = (delta, finish = null, extra = {}) =>
  `data: ${JSON.stringify({
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 0,
    model: "m",
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })}\n\n`;

const textChunk = (text) => wireChunk({ content: text });
const reasoningChunk = (text) => wireChunk({ reasoning: text });
const toolStartChunk = (index, id, name) =>
  wireChunk({
    tool_calls: [
      { index, id, type: "function", function: { name, arguments: "" } },
    ],
  });
const toolArgsChunk = (index, args) =>
  wireChunk({
    tool_calls: [{ index, function: { arguments: args } }],
  });
const finishChunk = (reason, usage) =>
  wireChunk({}, reason, usage ? { usage } : {});
const DONE = "data: [DONE]\n\n";

/**
 * The provider only sends usage on the wire when strict mode requested it.
 * Gating the fixture on the request body keeps the usage-frame assertions
 * honest: without stream_options.include_usage there is nothing to map.
 */
const usageFor = (body, usage) =>
  body?.stream_options?.include_usage ? usage : undefined;

const respondStream = (build, { done = true } = {}) => {
  harness.respond = (body) => {
    const chunks = typeof build === "function" ? build(body) : build;
    return new Response(chunks.join("") + (done ? DONE : ""), {
      headers: { "content-type": "text/event-stream" },
    });
  };
};

const jsonCompletion = (content = "Hi there", finish = "stop", usage) => ({
  id: "chatcmpl-test",
  object: "chat.completion",
  created: 0,
  model: "m",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content },
      finish_reason: finish,
    },
  ],
  ...(usage ? { usage } : {}),
});

const respondJson = (payload = jsonCompletion()) => {
  harness.respond = () => Response.json(payload);
};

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

// The parsed `data:` frames of a drained stream, in order.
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

const lastBody = () => harness.requests[harness.requests.length - 1];

const contentText = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
};

beforeEach(() => {
  harness.requests.length = 0;
  harness.options.length = 0;
  harness.respond = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("/api/chat POST", () => {
  it("returns 400 if JSON is invalid", async () => {
    const req = { json: () => Promise.reject(new Error("bad json")) };
    const res = await POST(req);
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe("Invalid JSON body");
  });

  it("returns JSON when stream is false", async () => {
    respondJson(jsonCompletion("Hi there"));

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "key",
        stream: false,
      }),
    );

    const data = await res.json();
    expect(data.text).toBe("Hi there");
    expect(data.finishReason).toBe("stop");
  });

  it("routes to an exact provider endpoint slug", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "key",
        providerSlug: "baidu/fp8",
        stream: false,
      }),
    );

    expect(lastBody().provider).toEqual({ only: ["baidu/fp8"] });
  });

  it("does not send a provider field when no slug was requested", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "key",
        stream: false,
      }),
    );

    expect(lastBody()).not.toHaveProperty("provider");
  });

  it("hoists a system message into the instructions message", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [
          { role: "system", content: "You are a pirate." },
          { role: "user", content: "hi" },
        ],
        apiKey: "k",
        stream: false,
      }),
    );

    const params = lastBody();
    expect(params.messages[0].role).toBe("system");
    expect(contentText(params.messages[0].content)).toContain(
      "You are a pirate.",
    );
    // Remaining messages keep their original roles.
    expect(params.messages[1].role).toBe("user");
  });

  it("joins several system messages and ignores empty ones", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [
          { role: "system", content: "first" },
          { role: "system", content: "   " },
          { role: "system", content: "second" },
          { role: "user", content: "hi" },
        ],
        apiKey: "k",
        stream: false,
      }),
    );

    const params = lastBody();
    expect(contentText(params.messages[0].content)).toContain(
      "first\n\nsecond",
    );
    expect(
      params.messages.some(
        (m) => m.role === "system" && m !== params.messages[0],
      ),
    ).toBe(false);
  });

  it("keeps the date preamble alongside a hoisted system message", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "hi" },
        ],
        apiKey: "k",
        stream: false,
      }),
    );

    expect(contentText(lastBody().messages[0].content)).toMatch(
      /^Current date:/,
    );
  });

  it("flattens an array-shaped system message", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [
          {
            role: "system",
            content: [{ type: "text", text: "arr-yst" }],
          },
          { role: "user", content: "hi" },
        ],
        apiKey: "k",
        stream: false,
      }),
    );

    expect(contentText(lastBody().messages[0].content)).toContain("arr-yst");
  });

  it("passes max_tokens when max_tokens is provided", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
        max_tokens: 123,
      }),
    );

    expect(lastBody().max_tokens).toBe(123);
  });

  it("creates the OpenRouter provider with the Hack Club proxy baseURL", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "sk-test-key",
        stream: false,
      }),
    );

    expect(harness.options[0].apiKey).toBe("sk-test-key");
    expect(harness.options[0].baseURL).toBe(
      "https://ai.hackclub.com/proxy/v1",
    );
    expect(harness.options[0].compatibility).toBe("strict");
  });

  it("turns a thinking level into OpenRouter reasoning fields", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        thinkingLevel: "high",
        stream: false,
      }),
    );

    expect(harness.requests[0].include_reasoning).toBe(true);
    expect(harness.requests[0].reasoning).toEqual({
      effort: "high",
      exclude: false,
    });

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        thinkingLevel: "off",
        stream: false,
      }),
    );

    expect(harness.requests[1].include_reasoning).toBe(false);
    expect(harness.requests[1].reasoning).toEqual({
      enabled: false,
      exclude: true,
    });
  });

  it("turns thinkingLevel on into enabled reasoning", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        thinkingLevel: "on",
        stream: false,
      }),
    );

    expect(lastBody().include_reasoning).toBe(true);
    expect(lastBody().reasoning).toEqual({ enabled: true, exclude: false });
  });

  it("keeps reasoning on for the free router, which rejects being switched off", async () => {
    respondJson();

    await POST(
      makeReq({
        model: "openrouter/free",
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        thinkingLevel: "off",
        stream: false,
      }),
    );

    expect(lastBody().include_reasoning).toBe(true);
    expect(lastBody().reasoning).toEqual({ enabled: true, exclude: false });
  });

  it("reasons at the default level when the request names no level", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
      }),
    );

    expect(lastBody().reasoning).toEqual({
      effort: "medium",
      exclude: false,
    });
  });

  it("does not forward a level the model would reject", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        thinkingLevel: "galaxy-brain",
        stream: false,
      }),
    );

    expect(lastBody().reasoning.effort).toBe("medium");
  });

  it("forwards valid function tools without inventing execute closures", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
        tools: [
          {
            type: "function",
            function: {
              name: "javascript_calculator",
              description: "calc",
              parameters: {
                type: "object",
                properties: { expression: { type: "string" } },
              },
            },
          },
          { type: "not-a-function" },
          { type: "function" },
        ],
      }),
    );

    const tools = lastBody().tools;
    expect(tools).toHaveLength(1);
    expect(tools[0].function.name).toBe("javascript_calculator");
    expect(tools[0].function.parameters).toEqual({
      type: "object",
      properties: { expression: { type: "string" } },
    });
    expect(tools[0]).not.toHaveProperty("execute");
  });

  it("returns a streaming response when stream is not false", async () => {
    respondStream([textChunk("Hello"), finishChunk("stop")]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("alt-svc")).toBe("clear");
  });

  it("emits a text-delta event as a content chunk", async () => {
    respondStream([textChunk("Hello"), finishChunk("stop")]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    expect(await drain(res)).toContain('"content":"Hello"');
  });

  it("emits a reasoning delta as a thinking chunk", async () => {
    respondStream([reasoningChunk("thinking..."), finishChunk("stop")]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    expect(await drain(res)).toContain('"thinking":"thinking..."');
  });

  it("passes tool_calls deltas through without duplicating arguments", async () => {
    respondStream([
      toolStartChunk(0, "call_1", "web_search"),
      toolArgsChunk(0, '{"query":"hello"}'),
      finishChunk("tool_calls"),
    ]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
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
    expect(out).toContain('"tool_calls"');
    expect(out).toContain("hello");
    // The assembled tool-call part must not be forwarded again after the
    // streamed deltas.
    expect(out.match(/hello/g)).toHaveLength(1);
    const args = frames(out)
      .flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls ?? [])
      .map((call) => call.function?.arguments ?? "")
      .join("");
    expect(args).toBe('{"query":"hello"}');
  });

  it("emits a usage event before [DONE]", async () => {
    respondStream((body) => [
      textChunk("hi"),
      finishChunk("stop", usageFor(body, WIRE_USAGE)),
    ]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    const out = await drain(res);
    expect(out).toContain('"type":"usage"');
    expect(out).toContain('"inputTokens":5');
    expect(out).toContain('"outputTokens":7');
    expect(out).toContain('"reasoningTokens":3');
    expect(out).toContain('"cachedTokens":2');
    expect(out).toContain('"cost":0.001');
    expect(out).toContain('"costSource":"openrouter"');
    expect(out.indexOf('"type":"usage"')).toBeLessThan(
      out.indexOf("data: [DONE]"),
    );
    expect(frames(out).filter((f) => f.type === "usage")).toHaveLength(1);
  });

  it("reports no usage frame when the provider reported none", async () => {
    // A frame of zeros used to render as "0 tokens / Free" and reset the
    // context ring to zero. Absent data must stay absent.
    respondStream([textChunk("hi"), finishChunk("stop")]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    const out = await drain(res);
    expect(out).not.toContain('"type":"usage"');
    expect(out).toContain("data: [DONE]");
  });

  it("measures tokens per second over the whole generation window", async () => {
    // Every clock read advances 100ms, so the whole window and the
    // first-delta window are different numbers and the rate can only match
    // one of them. OpenRouter defines the rate over the whole window, TTFT
    // included; the first-delta window measured our own hop.
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => {
      clock += 100;
      return clock;
    });
    respondStream((body) => [
      textChunk("hi"),
      textChunk(" there"),
      finishChunk("stop", usageFor(body, WIRE_USAGE)),
    ]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );
    const out = await drain(res);

    const usage = frames(out).find((f) => f.type === "usage").usage;
    expect(usage.generationDuration).toBeLessThan(usage.duration);
    expect(usage.tokensPerSecond).toBeCloseTo(
      usage.outputTokens / usage.duration,
      2,
    );
  });

  it("marks a catalog-derived cost as an estimate", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json({
            data: { [TEST_MODEL]: { input: 0.001, output: 0.002 } },
          }),
        ),
    );
    const noCost = { ...WIRE_USAGE };
    delete noCost.cost;
    respondStream((body) => [
      textChunk("hi"),
      finishChunk("stop", usageFor(body, noCost)),
    ]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );
    const usage = frames(await drain(res)).find(
      (f) => f.type === "usage",
    ).usage;
    // 5 prompt × 0.001 + 7 completion × 0.002
    expect(usage.cost).toBeCloseTo(0.019, 6);
    expect(usage.costSource).toBe("catalog");
  });

  it("emits an error event and closes the stream on an upstream failure", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    harness.respond = () =>
      new Response(
        JSON.stringify({ error: { message: "stream boom", code: 502 } }),
        {
          status: 500,
          headers: { "content-type": "application/json" },
        },
      );

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    const out = await drain(res);
    expect(out).toContain('"type":"error"');
    expect(out).toContain("stream boom");
    expect(out.match(/"type":"error"/g)).toHaveLength(1);
    expect(out).not.toContain("data: [DONE]");
    expect(harness.requests).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it("makes exactly one request when the upstream fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.respond = () =>
      new Response(JSON.stringify({ error: { message: "bad gateway" } }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );
    const out = await drain(res);

    expect(harness.requests).toHaveLength(1);
    expect(out).toContain('"type":"error"');
    expect(out).not.toContain("data: [DONE]");
  });

  it("does not retry a failed generateText request when stream is false", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    harness.respond = () =>
      new Response(JSON.stringify({ error: { message: "bad gateway" } }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
      }),
    );

    expect(res.status).toBe(500);
    expect(harness.requests).toHaveLength(1);
  });

  it("closes markerless upwards-cut streams mid-answer", async () => {
    // stream yields content, never a finish_reason, and then just stops.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    respondStream([textChunk("partial answer")], { done: false });

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    const out = await drain(res);
    expect(out).toContain('"content":"partial answer"');
    expect(out).not.toContain("data: [DONE]");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("closing markerless"),
    );
  });

  it("writes [DONE] for an unrecognised but present finish reason", async () => {
    respondStream([
      textChunk("hi"),
      finishChunk("some_future_reason"),
    ]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    const out = await drain(res);
    expect(out).toContain('"content":"hi"');
    expect(out).toContain("data: [DONE]");
  });

  it("closes markerless when a tool-call stream is cut before a finish reason", async () => {
    // The provider relabels a cut after tool calls to unified "tool-calls"
    // while rawFinishReason stays undefined; only the raw field is trustworthy.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    respondStream(
      [
        toolStartChunk(0, "call_1", "web_search"),
        toolArgsChunk(0, '{"query":"hi"}'),
      ],
      { done: false },
    );

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "search hi" }],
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
    expect(out).toContain('"tool_calls"');
    expect(out).not.toContain("data: [DONE]");
    expect(warnSpy).toHaveBeenCalled();
  });

  it("emits one error frame and no [DONE] when a stream error frame arrives", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    respondStream(
      [
        textChunk("start"),
        `data: ${JSON.stringify({ error: { code: 502, message: "upstream gone" } })}\n\n`,
      ],
      { done: false },
    );

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );

    const out = await drain(res);
    expect(out).toContain('"type":"error"');
    expect(out).toContain("upstream gone");
    expect(out.match(/"type":"error"/g)).toHaveLength(1);
    expect(out).not.toContain("data: [DONE]");
  });

  it("logs both the unified and raw finish reasons", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    respondStream([textChunk("hi"), finishChunk("stop")]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );
    await drain(res);

    const line = logSpy.mock.calls
      .map((call) => call[0])
      .find((arg) => typeof arg === "string" && arg.startsWith("[stream end]"));
    expect(line).toContain("finishReason=stop");
    expect(line).toContain("rawFinishReason=stop");
  });

  it("passes stream_options include_usage to the SDK", async () => {
    respondStream([textChunk("x"), finishChunk("stop")]);

    const res = await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
      }),
    );
    await drain(res);

    expect(lastBody().stream_options).toEqual({ include_usage: true });
  });

  it("agent mode appends the sandbox instructions to the system prompt", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
        agentMode: true,
      }),
    );

    const system = contentText(lastBody().messages[0].content);
    expect(system).toContain("Agent Mode");
    expect(system).toContain("execute_code");
  });

  it("inline views mode appends the inline view instructions", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
        inlineViews: true,
      }),
    );

    const system = contentText(lastBody().messages[0].content);
    expect(system).toContain("Inline Views");
    expect(system).toContain("<inline title=");
  });

  it("uses the requested frequency and output format", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
        inlineViewFrequency: "often",
        inlineViewFormat: "html",
      }),
    );

    const system = contentText(lastBody().messages[0].content);
    expect(system).toContain("Include an inline view whenever");
    expect(system).toContain('format="html"');
    expect(system).toContain("var(--primary)");
  });

  it("lets an explicit off override the legacy boolean", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
        inlineViews: true,
        inlineViewFrequency: "off",
      }),
    );

    expect(contentText(lastBody().messages[0].content)).not.toContain(
      "Inline Views",
    );
  });

  it("leaves inline view instructions out when the feature is off", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [{ role: "user", content: "hi" }],
        apiKey: "k",
        stream: false,
      }),
    );

    expect(contentText(lastBody().messages[0].content)).not.toContain(
      "Inline Views",
    );
  });

  it("tool_calls on assistant messages pass through, thinking field is stripped", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "",
            thinking: "hmm",
            tool_calls: [
              {
                id: "c1",
                type: "function",
                function: { name: "web_search", arguments: '{"q":"x"}' },
              },
            ],
          },
          { role: "tool", content: "result", tool_call_id: "c1" },
        ],
        apiKey: "k",
        stream: false,
      }),
    );

    const params = lastBody();
    // messages: [system, user, assistant, tool]
    const assistant = params.messages[2];
    expect(assistant.role).toBe("assistant");
    expect(assistant.tool_calls).toHaveLength(1);
    expect(assistant).not.toHaveProperty("thinking");
    // No reasoning_details on this historical turn, so the provider drops the
    // reasoning part instead of putting it on the wire.
    expect(assistant.reasoning).toBeUndefined();
    const toolMsg = params.messages[3];
    expect(toolMsg.role).toBe("tool");
    expect(toolMsg.tool_call_id).toBe("c1");
    expect(toolMsg.content).toBe("result");
    expect(toolMsg.name).toBe("web_search");
  });

  it("keeps reasoning and stamped details on a continuation with text", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "partial answer",
            thinking: "thinking text",
            reasoning_details: [
              { type: "reasoning.text", text: "thinking text" },
            ],
          },
          { role: "user", content: "continue" },
        ],
        apiKey: "k",
        stream: false,
      }),
    );

    const assistant = lastBody().messages[2];
    expect(assistant.reasoning).toBe("thinking text");
    expect(assistant.reasoning_details).toHaveLength(1);
    expect(assistant.reasoning_details[0]).toMatchObject({
      type: "reasoning.text",
      text: "thinking text",
      format: "unknown",
    });
    expect(assistant.content).toBe("partial answer");
  });

  it("keeps reasoning and details on a thinking-only continuation", async () => {
    respondJson();

    await POST(
      makeReq({
        model: TEST_MODEL,
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: "",
            thinking: "only thinking",
            reasoning_details: [
              { type: "reasoning.text", text: "only thinking" },
            ],
          },
          { role: "user", content: "continue" },
        ],
        apiKey: "k",
        stream: false,
      }),
    );

    const assistant = lastBody().messages[2];
    expect(assistant.content).toBeNull();
    expect(assistant.reasoning).toBe("only thinking");
    expect(assistant.reasoning_details).toHaveLength(1);
    expect(assistant.reasoning_details[0].format).toBe("unknown");
  });
});
