/**
 * The two Exa endpoints that can answer a `web_search` tool call.
 *
 * `mcp` talks to Exa's hosted MCP server directly (no Hack Club key is spent on
 * the search); `hackclub` goes through ai.hackclub.com's Exa answer proxy with
 * the user's HCAI key. The default is `mcp`, and this list is the only place
 * the ids are declared — the settings table, the Integrations tab, and the
 * tool executor all read it from here.
 */
export const DEFAULT_SEARCH_PROVIDER = "mcp";

export const SEARCH_PROVIDERS = [
  {
    id: "mcp",
    label: "Exa MCP",
    description:
      "Searches through Exa's hosted MCP server (mcp.exa.ai). Uses no Hack Club credits.",
  },
  {
    id: "hackclub",
    label: "Exa Hack Club",
    description:
      "Searches through ai.hackclub.com's Exa endpoint, billed to your HCAI key.",
  },
];

/**
 * Anything that reaches a request body is untrusted — a stored value from an
 * older build, or a hand-edited localStorage entry — so an unknown id reads
 * back as the default instead of a provider the executor cannot run.
 */
export function normalizeSearchProvider(value) {
  return SEARCH_PROVIDERS.some((provider) => provider.id === value)
    ? value
    : DEFAULT_SEARCH_PROVIDER;
}
