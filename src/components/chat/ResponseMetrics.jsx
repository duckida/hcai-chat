"use client";

import { Clock, DollarSign, Hash, Zap } from "lucide-react";
import { Button } from "@/components/primitives/button";
import { Tooltip, TooltipTrigger } from "@/components/primitives/tooltip";
import { formatPrice } from "@/lib/pricing";

/**
 * A missing or nonsensical duration renders as a dash rather than the
 * "NaNm NaNs" the arithmetic below would otherwise produce — a metrics strip
 * is not the place to show a bug to the user.
 */
function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 1) return `${Math.round(seconds * 1000)}ms`;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  const secs = (seconds % 60).toFixed(0);
  return `${minutes}m ${secs}s`;
}

function Metric({ icon: Icon, value, label, children }) {
  return (
    <TooltipTrigger>
      <Button
        variant="ghost"
        className="h-auto gap-1.5 px-0 text-xs font-normal text-muted-foreground hover:text-foreground"
        aria-label={label}
      >
        <Icon className="w-3.5 h-3.5" />
        <span>{value}</span>
      </Button>
      <Tooltip className="max-w-xs">{children}</Tooltip>
    </TooltipTrigger>
  );
}

export default function ResponseMetrics({ usage, duration }) {
  if (!usage) return null;

  const inputTokens = usage.inputTokens || 0;
  const outputTokens = usage.outputTokens || 0;
  // OpenRouter's own total when it reported one; the sum is only a fallback
  // for a frame that omitted it.
  const totalTokens = usage.totalTokens ?? inputTokens + outputTokens;
  const cachedTokens = usage.cachedTokens || 0;
  const reasoningTokens = usage.reasoningTokens || 0;
  // Never derived here. The route computes it from OpenRouter's token counts
  // and the generation window; recomputing from `duration` in the strip would
  // report a different speed than the one the API measured.
  const tokensPerSecond =
    typeof usage.tokensPerSecond === "number" ? usage.tokensPerSecond : null;
  const cost = usage.cost ?? null;
  const costNote =
    usage.costSource === "catalog"
      ? "Estimated from OpenRouter's catalog prices."
      : usage.costSource === "mixed"
        ? "Partly billed, partly estimated from catalog prices."
        : null;

  return (
    <div className="flex flex-wrap items-center gap-3 mt-3 text-xs text-muted-foreground px-1">
      <Metric icon={Hash} value={`${totalTokens} tokens`} label="Token usage">
        <p className="font-medium">Token Usage</p>
        <p>Input: {inputTokens}</p>
        {cachedTokens > 0 && <p>Cached input: {cachedTokens}</p>}
        <p>Output: {outputTokens}</p>
        {reasoningTokens > 0 && <p>Reasoning: {reasoningTokens}</p>}
      </Metric>

      <Metric
        icon={Clock}
        value={formatDuration(duration)}
        label="Generation time"
      >
        Generation time
      </Metric>

      <Metric
        icon={Zap}
        value={
          tokensPerSecond == null ? "—" : `${tokensPerSecond.toFixed(2)} t/s`
        }
        label="Tokens per second"
      >
        <p className="font-medium">Tokens per second</p>
        <p>Output tokens ÷ generation time, including time to first token.</p>
      </Metric>

      {cost !== null && (
        <Metric icon={DollarSign} value={formatPrice(cost)} label="Cost">
          <p className="font-medium">Cost</p>
          <p>Model: {usage.model}</p>
          <p>Total: {formatPrice(cost)}</p>
          {costNote && <p>{costNote}</p>}
        </Metric>
      )}
    </div>
  );
}
