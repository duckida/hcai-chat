import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { citationsFromMcpText, searchWithExaMcp } from "../exa-mcp";

// The shape Exa's MCP server actually returns: one text block per search,
// results separated by `---`, no `structuredContent`.
const SEARCH_TEXT = [
  "Title: useOptimistic – React",
  "URL: https://react.dev/reference/react/useOptimistic",
  "Published: N/A",
  "Author: N/A",
  "Highlights:",
  "## Reference",
  "",
  "---",
  "",
  "Title: React 19 in Practice",
  "URL: https://www.derar.dev/blog/react-19-actions-forms-optimistic-ui-patterns-2026",
  "Highlights:",
  "…",
].join("\n");

const sseResponse = (payload) => ({
  ok: true,
  status: 200,
  headers: { get: () => "text/event-stream" },
  text: async () => `event: message\ndata: ${JSON.stringify(payload)}\n\n`,
});

const toolResult = (text, extra = {}) => ({
  result: { content: [{ type: "text", text }], ...extra },
});

const bodyOf = (call) => JSON.parse(call[1].body);

beforeEach(() => {
  // Each failure path logs before throwing; the assertions are about the thrown
  // message, not the console noise.
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("searchWithExaMcp", () => {
  it("calls web_search_exa on the Exa MCP endpoint", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(sseResponse(toolResult(SEARCH_TEXT)));
    vi.stubGlobal("fetch", fetchMock);

    const result = await searchWithExaMcp({
      query: "useOptimistic in React 19",
      numResults: 3,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://mcp.exa.ai/mcp");
    expect(init.method).toBe("POST");
    expect(init.headers.Accept).toContain("text/event-stream");

    expect(bodyOf(fetchMock.mock.calls[0])).toMatchObject({
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        name: "web_search_exa",
        arguments: {
          query: "useOptimistic in React 19",
          numResults: 3,
        },
      },
    });

    expect(result.answer).toBe(SEARCH_TEXT);
    expect(result.citations).toEqual([
      {
        title: "useOptimistic – React",
        url: "https://react.dev/reference/react/useOptimistic",
      },
      {
        title: "React 19 in Practice",
        url: "https://www.derar.dev/blog/react-19-actions-forms-optimistic-ui-patterns-2026",
      },
    ]);
    expect(result).toMatchObject({
      query: "useOptimistic in React 19",
      numResults: 3,
      success: true,
      provider: "mcp",
    });
  });

  it("synthesises the objective the endpoint requires when the model omitted it", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(sseResponse(toolResult(SEARCH_TEXT)));
    vi.stubGlobal("fetch", fetchMock);

    await searchWithExaMcp({ query: "rust async runtimes" });

    const { arguments: args } = bodyOf(fetchMock.mock.calls[0]).params;
    // A plain query is rejected by the real schema: objective is required.
    expect(args.objective).toContain("rust async runtimes");
    expect(args.objective.length).toBeGreaterThan(0);
  });

  it("keeps a supplied objective and clamps the result count", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(sseResponse(toolResult(SEARCH_TEXT)));
    vi.stubGlobal("fetch", fetchMock);

    await searchWithExaMcp({
      query: "q",
      objective: "rank the primary docs first",
      numResults: 99,
    });

    const { arguments: args } = bodyOf(fetchMock.mock.calls[0]).params;
    expect(args.objective).toBe("rank the primary docs first");
    expect(args.numResults).toBe(10);
  });

  it("skips keepalive frames that carry no JSON-RPC message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: { get: () => "text/event-stream" },
        text: async () =>
          `: ping\n\n\nevent: message\ndata: ${JSON.stringify(toolResult(SEARCH_TEXT))}\n\n`,
      }),
    );

    const result = await searchWithExaMcp({ query: "q" });
    expect(result.answer).toBe(SEARCH_TEXT);
  });

  it("surfaces an HTTP failure with the body text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        headers: { get: () => "text/plain" },
        text: async () => "Bad Gateway",
      }),
    );

    await expect(searchWithExaMcp({ query: "q" })).rejects.toThrow(
      /Exa MCP error \(502\): Bad Gateway/,
    );
  });

  it("surfaces a JSON-RPC error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse({ error: { code: -32602, message: "Invalid params" } }),
      ),
    );

    await expect(searchWithExaMcp({ query: "q" })).rejects.toThrow(
      /Invalid params/,
    );
  });

  it("treats a tool-level isError result as a failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        sseResponse(toolResult("Rate limit exceeded", { isError: true })),
      ),
    );

    await expect(searchWithExaMcp({ query: "q" })).rejects.toThrow(
      /Rate limit exceeded/,
    );
  });

  it("rejects an empty result", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(sseResponse(toolResult("   "))),
    );

    await expect(searchWithExaMcp({ query: "q" })).rejects.toThrow(
      /empty result/,
    );
  });
});

describe("citationsFromMcpText", () => {
  it("keeps only http(s) URLs, deduped, in result order", () => {
    const text = [
      "Title: First",
      "URL: https://a.example/one",
      "Highlights: x",
      "",
      "Title: Duplicate",
      "URL: https://a.example/one",
      "",
      "Title: Not a link",
      "URL: javascript:alert(1)",
      "",
      "Title: Second",
      "URL: http://b.example/two",
    ].join("\n");

    expect(citationsFromMcpText(text)).toEqual([
      { title: "First", url: "https://a.example/one" },
      { title: "Second", url: "http://b.example/two" },
    ]);
  });

  it("returns nothing for text with no results", () => {
    expect(citationsFromMcpText("No results found.")).toEqual([]);
    expect(citationsFromMcpText("")).toEqual([]);
    expect(citationsFromMcpText(null)).toEqual([]);
  });
});
