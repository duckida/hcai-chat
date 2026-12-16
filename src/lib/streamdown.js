"use client";

import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { createMathPlugin } from "@streamdown/math";
import { createMermaidPlugin } from "@streamdown/mermaid";
import { useMemo } from "react";
import { defaultRehypePlugins } from "streamdown";

const math = createMathPlugin({ singleDollarTextMath: true });
const mermaid = createMermaidPlugin();

/**
 * Keep Streamdown's sanitizing plugins but drop `raw`.
 *
 * Streamdown's default plugin set includes rehype-raw, which parses HTML in a
 * message into real elements; unsupported tags are stripped by sanitize, so
 * HTML in a chat either renders as UI or silently disappears. Without raw,
 * Streamdown turns raw HTML nodes into text before rendering, so `<div>` and
 * `<script>` show up as the literal code the user wrote. Sanitize and harden
 * still guard links and images.
 */
export const streamdownRehypePlugins = [
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.harden,
];

export function useStreamdownPlugins() {
  return useMemo(() => ({ code, math, cjk, mermaid }), []);
}
