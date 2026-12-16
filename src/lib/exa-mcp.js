/**
 * Exa's hosted MCP server as a search backend.
 *
 * The server speaks the MCP "streamable HTTP" transport: one JSON-RPC POST per
 * message, answered as a `text/event-stream` carrying the response as a single
 * `data:` frame. It is stateless for `tools/call` (verified against the live
 * endpoint — no `initialize` handshake, no `Mcp-Session-Id` is required), so
 * one round trip is enough and no client library is needed.
 *
 * Server-safe: imported by the /api/tools route, so no React or browser
 * globals here.
 */

const EXA_MCP_URL = "https://mcp.exa.ai/mcp";

// A search that hangs must not hang the tool call behind it; the turn already
// feeds tool failures back to the model, so a timeout is a normal error path.
const REQUEST_TIMEOUT_MS = 45_000;

const OBJECTIVE_MAX_CHARS = 4096;

/**
 * The MCP tool schema requires an `objective` alongside `query` — it is what
 * Exa ranks against, not a restatement of the query. A model that only passes
 * `query` still gets a usable objective here.
 */
function buildObjective(query, objective) {
  const given = typeof objective === "string" ? objective.trim() : "";
  const text =
    given ||
    `Rank the pages that best answer this question first, and pull the specific facts, figures and dates needed to answer it: ${query}`;
  return text.slice(0, OBJECTIVE_MAX_CHARS);
}

/**
 * Pull the JSON-RPC payload out of an SSE body. Frames are separated by a
 * blank line; a frame may carry several `data:` lines, which the spec says to
 * join with newlines. Only one of them is the response, and any keepalive
 * comment (`: ping`) is skipped.
 */
function parseSsePayload(raw) {
  for (const frame of String(raw).split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trimStart())
      .join("\n");
    if (!data) continue;
    try {
      const message = JSON.parse(data);
      if (message && (message.result || message.error)) return message;
    } catch {
      // Not the response frame (a keepalive or a partial write) — keep looking.
    }
  }
  return null;
}

async function readErrorMessage(res) {
  try {
    const text = await res.text();
    if (!text.trim()) return "";
    // Error bodies are not guaranteed to be JSON.
    try {
      const parsed = JSON.parse(text);
      return `: ${parsed.error?.message || parsed.error || parsed.message || text}`;
    } catch {
      return `: ${text.slice(0, 300)}`;
    }
  } catch {
    return "";
  }
}

/**
 * Call one tool and return its text content. Throws with a message fit for the
 * model when the transport, the JSON-RPC envelope, or the tool itself fails.
 */
async function callExaMcpTool(name, args) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(EXA_MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Advertising both is what tells the server it may answer as a stream.
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(
        `Exa MCP error (${res.status})${await readErrorMessage(res)}`,
      );
    }

    const contentType = res.headers.get("content-type") || "";
    const payload = contentType.includes("text/event-stream")
      ? parseSsePayload(await res.text())
      : await res.json();

    if (!payload) {
      throw new Error("Exa MCP sent no JSON-RPC response");
    }
    if (payload.error) {
      throw new Error(payload.error.message || "Exa MCP returned an error");
    }

    const result = payload.result;
    if (!result) {
      throw new Error("Exa MCP returned no result");
    }

    const text = (result.content || [])
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("\n\n");

    // `isError` is a tool-level failure reported inside a successful JSON-RPC
    // envelope, so it has to be checked after the content is extracted.
    if (result.isError) {
      throw new Error(text || "Exa MCP tool call failed");
    }

    return text;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Exa MCP returns each result as a text block:
 *
 *   Title: … / URL: … / Published: … / Author: … / Highlights: …
 *
 * There is no `structuredContent`, so the citations the rest of the app renders
 * are recovered from those `Title:`/`URL:` line pairs.
 */
export function citationsFromMcpText(text) {
  const sources = [];
  const seen = new Set();
  let title = null;

  for (const rawLine of String(text || "").split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("Title:")) {
      title = line.slice("Title:".length).trim() || null;
      continue;
    }
    if (!line.startsWith("URL:")) continue;

    const url = line.slice("URL:".length).trim();
    if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    sources.push({ title: title || url, url });
    title = null;
  }

  return sources;
}

/**
 * Run a `web_search` tool call against Exa's MCP server.
 *
 * Returns the same shape `executeWebSearch` produces, because the caller hands
 * `rawResult` straight to the model and `citations` to the source chips.
 */
export async function searchWithExaMcp({ query, objective, numResults }) {
  if (!query || typeof query !== "string") {
    throw new Error("Invalid search query");
  }

  const count = Math.max(1, Math.min(Number(numResults) || 5, 10));

  try {
    const answer = await callExaMcpTool("web_search_exa", {
      query,
      objective: buildObjective(query, objective),
      numResults: count,
    });

    if (!answer.trim()) {
      throw new Error("Exa MCP returned an empty result");
    }

    return {
      query,
      numResults: count,
      answer,
      citations: citationsFromMcpText(answer),
      success: true,
      provider: "mcp",
    };
  } catch (error) {
    console.error("Error executing web_search via Exa MCP:", error);
    throw new Error(
      `Web search failed for "${query.slice(0, 100)}": ${error.message}`,
    );
  }
}
