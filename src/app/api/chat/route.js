import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { generateText, jsonSchema, streamText } from "ai";
import {
  ARTIFACT_AGENT_MODE_INSTRUCTIONS,
  ARTIFACT_INSTRUCTIONS,
  stripArtifactTags,
} from "@/lib/artifacts";
import { normalizeInlineViewFormat } from "@/lib/inline-view-options";
import { buildInlineViewInstructions } from "@/lib/inline-views";
import { getMessageText, sanitizeMessages } from "@/lib/messages";
import { calcApiCost, getModelPricingMap } from "@/lib/model-pricing";
import { isValidOpenRouterProviderSlug } from "@/lib/openrouter-provider";
import {
  reasoningSettingsFor,
  resolveModelReasoning,
  resolveThinkingLevel,
} from "@/lib/thinking";

const AGENT_MODE_PROMPT = `

You are running in Agent Mode with access to a secure cloud sandbox (E2B).
The sandbox has its own dedicated filesystem (files persist in /workspace across the whole conversation while the sandbox is running) and full network access.

Available tools:
- execute_code: Run JavaScript code. Supports top-level await and all Node.js built-in modules (fs, path, child_process, http, fetch, etc.). Use this for computation, data processing, file operations, API calls, or running scripts.
- run_command: Run shell commands. Use this to install npm packages, list files, run scripts, or use CLI tools.
- display_file_to_user: Show a file from /workspace to the user as a click-to-download card. The user cannot see the sandbox's files otherwise, so call this for every file you want them to have.

IMPORTANT RULES:
- The sandbox has full network access - you can fetch APIs, download packages, etc.
- Files written to /workspace persist across the entire conversation while the sandbox is alive.
- execute_code has a 30-second timeout; run_command has a 120-second timeout (enough for npm install).
- Install packages with 'npm install <package>' via run_command first, then import them in execute_code.
- Files the user attaches to their message are copied into /workspace/uploads; the message tells you each file's exact path.`;

const safeJsonParse = (value) => {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || value === "") return {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
};

const imageMediaType = (url) => {
  if (typeof url !== "string") return "image/jpeg";
  const match = url.match(/^data:([^;,]+)/i);
  return match?.[1] ?? "image/jpeg";
};

/**
 * Normalize the client's attachment part shapes into SDK user content parts.
 * Images become file parts with an `image/*` media type so the provider emits
 * `image_url` without going through the SDK's deprecated `image` part.
 */
function toSdkUserContent(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = content
    .map((part) => {
      if (!part || typeof part !== "object") return null;
      if (part.type === "text") return { type: "text", text: part.text ?? "" };
      if (part.type === "image") {
        const url = part.image ?? part.url;
        if (!url) return null;
        return {
          type: "file",
          data: url,
          mediaType: part.mediaType ?? imageMediaType(url),
        };
      }
      if (part.type === "file") {
        const data = part.data ?? part.url;
        if (!data) return null;
        return {
          type: "file",
          data,
          mediaType: part.mediaType || "application/octet-stream",
          filename: part.filename ?? "attachment",
        };
      }
      return null;
    })
    .filter((p) => p != null);
  return parts.length > 0 ? parts : "";
}

/**
 * Stamp `format` on text reasoning details the client synthesized. The
 * OpenRouter provider defaults a missing format to anthropic-claude-v1 and
 * drops unsigned entries, which also drops the reasoning text via
 * effectiveReasoning. "unknown" is the provider's own schema value for a
 * synthesized text detail and keeps both fields on the wire.
 */
const normalizeReasoningDetails = (details) => {
  if (!Array.isArray(details)) return [];
  return details
    .filter((detail) => detail && typeof detail === "object")
    .map((detail) =>
      detail.type === "reasoning.text" && detail.format == null
        ? { ...detail, format: "unknown" }
        : detail,
    );
};

/**
 * The client speaks the OpenAI wire shape for messages and tool specs. The
 * only thing we still own here is: fold `thinking` into a reasoning part
 * alongside the provider-level details channel, normalize the few attachment
 * shapes the client uses into SDK content parts, and pair tool results with
 * their tool names.
 */
const toSdkMessage = (msg, toolNamesById) => {
  if (!msg || typeof msg !== "object") return null;
  if (msg.role === "system") return null; // hoisted into instructions above
  if (msg.role === "tool") {
    const content =
      typeof msg.content === "string"
        ? msg.content
        : getMessageText(msg.content);
    const toolName =
      msg.tool_name ??
      msg.name ??
      toolNamesById.get(msg.tool_call_id) ??
      "tool";
    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: msg.tool_call_id ?? "",
          toolName,
          output: { type: "text", value: content },
        },
      ],
    };
  }
  if (msg.role === "assistant") {
    const thinking =
      typeof msg.thinking === "string" && msg.thinking.length > 0
        ? msg.thinking
        : "";
    const text =
      typeof msg.content === "string"
        ? msg.content
        : getMessageText(msg.content);
    const toolCalls = Array.isArray(msg.tool_calls)
      ? msg.tool_calls
          .filter((call) => call?.id && call?.function?.name)
          .map((call) => {
            toolNamesById.set(call.id, call.function.name);
            return {
              type: "tool-call",
              toolCallId: call.id,
              toolName: call.function.name,
              input: safeJsonParse(call.function.arguments),
            };
          })
      : [];
    const reasoningDetails = normalizeReasoningDetails(msg.reasoning_details);
    const contentParts = [
      ...(thinking ? [{ type: "reasoning", text: thinking }] : []),
      ...(text && text.trim() !== "" ? [{ type: "text", text }] : []),
      ...toolCalls,
    ];
    const message = {
      role: "assistant",
      content: contentParts.length > 0 ? contentParts : "",
    };
    if (reasoningDetails.length > 0) {
      message.providerOptions = {
        openrouter: { reasoning_details: reasoningDetails },
      };
    }
    return message;
  }
  // user
  return {
    role: "user",
    content: toSdkUserContent(msg.content),
  };
};

const toSdkTools = (clientTools) => {
  if (!Array.isArray(clientTools)) return undefined;
  const entries = clientTools
    .filter((t) => t?.type === "function" && t.function?.name)
    .map((t) => [
      t.function.name,
      {
        description: t.function.description ?? "",
        inputSchema: jsonSchema(t.function.parameters ?? { type: "object" }),
        // No `execute`: the client runs every tool. With no execute the SDK
        // stops after the tool call, which is the one-round-per-request model.
      },
    ]);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
};

export async function POST(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const validation = validateRequest(body);
  if (!validation.valid) {
    return Response.json(
      { error: validation.error },
      { status: validation.status },
    );
  }

  try {
    const {
      messages,
      model,
      apiKey,
      artifacts,
      inlineViews,
      inlineViewFrequency,
      inlineViewFormat,
      tools: clientTools,
      stream,
      thinkingLevel,
      max_tokens,
      providerSlug,
      agentMode,
    } = body;

    const now = new Date();
    const dateStr = now.toLocaleDateString("en-US", {
      timeZone: "UTC",
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
    const timeStr = now.toLocaleTimeString("en-US", {
      timeZone: "UTC",
      hour: "2-digit",
      minute: "2-digit",
    });

    let systemPrompt = `Current date: ${dateStr}. Current time: ${timeStr} UTC.`;
    const sanitizedMessages = sanitizeMessages(messages).map((msg) => {
      // When artifact mode is off, the model must not see the artifact
      // protocol at all (not in the prompt, not in prior messages).
      if (artifacts) return msg;
      if (typeof msg.content === "string") {
        return { ...msg, content: stripArtifactTags(msg.content) };
      }
      if (Array.isArray(msg.content)) {
        return {
          ...msg,
          content: msg.content.map((part) =>
            part?.type === "text" && typeof part.text === "string"
              ? { ...part, text: stripArtifactTags(part.text) }
              : part,
          ),
        };
      }
      return msg;
    });

    // A system-role message is a legitimate thing for a client to send — the
    // title generator sends one on every conversation — but the prompts field
    // wants instructions folded in. Hoist them here where the constraint is
    // known, not in every caller.
    const systemInstructions = sanitizedMessages
      .filter((msg) => msg.role === "system")
      .map((msg) => getMessageText(msg.content))
      .filter((text) => text.trim() !== "");
    if (systemInstructions.length > 0) {
      systemPrompt += `\n\n${systemInstructions.join("\n\n")}`;
    }

    const toolNamesById = new Map();
    const wireMessages = sanitizedMessages
      .filter((msg) => msg.role !== "system")
      .map((msg) => toSdkMessage(msg, toolNamesById))
      .filter((m) => m != null);

    if (artifacts) {
      systemPrompt += `\n\n${ARTIFACT_INSTRUCTIONS}`;
    }

    const inlineViewInstructions = buildInlineViewInstructions(
      // A request that says nothing about inline views is not a chat request
      // that opted in — title generation and other internal calls must not get
      // the prompt. `inlineViews` is the pre-frequency boolean; normalizing
      // accepts it so a cached client build keeps working.
      inlineViewFrequency ?? inlineViews ?? "off",
      normalizeInlineViewFormat(inlineViewFormat),
    );
    if (inlineViewInstructions) {
      // Appended after the artifact rules on purpose: when both are on, the
      // later, more specific instruction decides that a small chart belongs
      // inline and a full standalone page belongs in an artifact.
      systemPrompt += `\n\n${inlineViewInstructions}`;
    }

    if (agentMode) {
      systemPrompt += AGENT_MODE_PROMPT;
      if (artifacts) {
        systemPrompt += `\n\n${ARTIFACT_AGENT_MODE_INSTRUCTIONS}`;
      }
    }

    const sdkTools = toSdkTools(clientTools);

    const openrouter = createOpenRouter({
      apiKey,
      baseURL: "https://ai.hackclub.com/proxy/v1",
      // The provider only sends stream_options.include_usage in strict mode;
      // in its default "compatible" mode the usage frame disappears and every
      // metric goes silently blank. Not a style preference.
      compatibility: "strict",
    });

    // Reasoning and provider routing go on the model object: the provider
    // translates model settings to wire snake_case, while call-level
    // providerOptions are spread raw (so includeReasoning would stay camelCase
    // and be ignored).
    const sdkModel = openrouter.chat(model, {
      ...(providerSlug
        ? { provider: { only: [providerSlug.trim().toLowerCase()] } }
        : {}),
      ...reasoningSettingsFor(
        resolveThinkingLevel(thinkingLevel, resolveModelReasoning(model)),
      ),
    });

    if (stream === false) {
      const result = await generateText({
        model: sdkModel,
        instructions: systemPrompt,
        messages: wireMessages,
        ...(sdkTools ? { tools: sdkTools, toolChoice: "auto" } : {}),
        ...(max_tokens ? { maxOutputTokens: max_tokens } : {}),
        // The server is transport, not policy: the client's replay/continue
        // logic is the only retry authority. The SDK default of 2 would
        // re-issue billed requests behind its back and race the client's own
        // stall budget.
        maxRetries: 0,
      });

      return Response.json({
        text: result.text ?? "",
        finishReason: result.rawFinishReason ?? result.finishReason ?? null,
      });
    }

    const encoder = new TextEncoder();

    const streamResponse = new ReadableStream({
      async start(controller) {
        const send = (payload) => {
          if (controller.desiredSize === null) return;
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
          );
        };

        const keepalive = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch (_e2) {
            clearInterval(keepalive);
          }
        }, 5_000);

        const startedAt = Date.now();
        let firstOutputAt = null;
        let generationStartAt = null;
        let lastOutputAt = null;
        let finishReason = null;
        let rawFinishReason = null;
        let usageObj = null;
        let openrouterUsageMetadata = null;
        let sentError = false;

        const reportStreamError = (error) => {
          if (sentError) return;
          sentError = true;
          console.error(`[stream] model=${model}:`, error);
          send({
            type: "error",
            error:
              typeof error?.message === "string"
                ? error.message
                : "Stream error",
          });
        };

        try {
          const result = streamText({
            model: sdkModel,
            instructions: systemPrompt,
            messages: wireMessages,
            ...(sdkTools ? { tools: sdkTools, toolChoice: "auto" } : {}),
            ...(max_tokens ? { maxOutputTokens: max_tokens } : {}),
            maxRetries: 0,
            onError: ({ error }) => {
              reportStreamError(error);
            },
          });

          const touchOutput = () => {
            const timestamp = Date.now();
            if (generationStartAt == null) generationStartAt = timestamp;
            lastOutputAt = timestamp;
            firstOutputAt ??= timestamp;
          };

          const toolIndexById = new Map();
          const toolStartedIds = new Set();
          const toolDeltaIds = new Set();
          const unsupportedToolIds = new Set();
          let nextToolIndex = 0;
          const toolIndexFor = (id) => {
            if (!toolIndexById.has(id)) {
              toolIndexById.set(id, nextToolIndex++);
            }
            return toolIndexById.get(id);
          };

          for await (const part of result.stream) {
            switch (part.type) {
              case "text-delta": {
                if (part.text) {
                  touchOutput();
                  send({ choices: [{ delta: { content: part.text } }] });
                }
                break;
              }
              case "reasoning-delta": {
                if (part.text) {
                  touchOutput();
                  send({ choices: [{ delta: { thinking: part.text } }] });
                }
                break;
              }
              case "tool-input-start": {
                // The client accumulator builds a JSON arguments string and
                // the executor parses it. Raw text tool input has no wire
                // representation here; fail loudly instead of passing it on.
                if (part.inputEncoding === "text") {
                  unsupportedToolIds.add(part.id);
                  reportStreamError(
                    new Error(
                      `Unsupported non-JSON tool input for ${part.toolName}`,
                    ),
                  );
                  break;
                }
                toolStartedIds.add(part.id);
                const index = toolIndexFor(part.id);
                touchOutput();
                send({
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index,
                            id: part.id,
                            type: "function",
                            function: { name: part.toolName, arguments: "" },
                          },
                        ],
                      },
                    },
                  ],
                });
                break;
              }
              case "tool-input-delta": {
                if (unsupportedToolIds.has(part.id) || !part.delta) break;
                toolDeltaIds.add(part.id);
                const index = toolIndexFor(part.id);
                touchOutput();
                send({
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          { index, function: { arguments: part.delta } },
                        ],
                      },
                    },
                  ],
                });
                break;
              }
              case "tool-call": {
                // Never forward the assembled input when deltas were streamed
                // (it would duplicate). If the provider sent the call in one
                // piece, emit the assembled JSON as the single argument frame.
                if (
                  unsupportedToolIds.has(part.toolCallId) ||
                  toolDeltaIds.has(part.toolCallId)
                ) {
                  break;
                }
                const index = toolIndexFor(part.toolCallId);
                if (!toolStartedIds.has(part.toolCallId)) {
                  toolStartedIds.add(part.toolCallId);
                  touchOutput();
                  send({
                    choices: [
                      {
                        delta: {
                          tool_calls: [
                            {
                              index,
                              id: part.toolCallId,
                              type: "function",
                              function: { name: part.toolName, arguments: "" },
                            },
                          ],
                        },
                      },
                    ],
                  });
                }
                touchOutput();
                send({
                  choices: [
                    {
                      delta: {
                        tool_calls: [
                          {
                            index,
                            function: {
                              arguments: JSON.stringify(part.input ?? {}),
                            },
                          },
                        ],
                      },
                    },
                  ],
                });
                break;
              }
              case "finish-step": {
                finishReason = part.finishReason ?? null;
                rawFinishReason = part.rawFinishReason ?? null;
                usageObj = part.usage ?? null;
                openrouterUsageMetadata =
                  part.providerMetadata?.openrouter?.usage ?? null;
                break;
              }
              case "finish": {
                finishReason = part.finishReason ?? finishReason;
                rawFinishReason = part.rawFinishReason ?? rawFinishReason;
                break;
              }
              case "error": {
                reportStreamError(part.error);
                break;
              }
              default:
                // start/start-step/text-start/text-end/reasoning-start/
                // reasoning-end/tool-input-end/ping/source/file/custom carry
                // nothing this wire shape forwards.
                break;
            }
          }

          // rawFinishReason, never finishReason: "other" is also the fallback
          // for a reason the SDK does not recognise, which is a completion.
          // Only an absent raw reason proves the upstream never said how it
          // ended — and the provider rewrites such a stream to "tool-calls"
          // when it carried tool calls, so the unified enum cannot answer this
          // question at all. Read it in the same try as the loop: it rejects
          // when the stream aborted or produced no output, and an error part
          // has already told the client this turn failed.
          if (!sentError) {
            rawFinishReason = await result.rawFinishReason;
          }
        } catch (error) {
          reportStreamError(error);
        }

        try {
          const endTime = Date.now();
          const totalDuration = (endTime - startedAt) / 1000;
          const generationDurationMs =
            generationStartAt != null && lastOutputAt != null
              ? Math.max(lastOutputAt - generationStartAt, 0)
              : 0;
          const generationDuration = generationDurationMs / 1000;
          const inputTokens =
            typeof usageObj?.inputTokens === "number"
              ? usageObj.inputTokens
              : 0;
          const outputTokens =
            typeof usageObj?.outputTokens === "number"
              ? usageObj.outputTokens
              : 0;
          const usageReported = usageObj?.raw != null;

          console.log(
            `[stream end] model=${model} finishReason=${finishReason ?? "none"} rawFinishReason=${rawFinishReason ?? "none"} durationMs=${Math.round(totalDuration * 1000)} usage=${usageReported ? "yes" : "no"}`,
          );

          // A usage frame is only worth sending when the provider actually
          // reported usage. Filling the gaps with zeros used to render as
          // "0 tokens / Free" and, worse, snapped the client's context ring to
          // zero — fabricated numbers read as facts.
          if (!sentError && usageReported) {
            const cost =
              typeof openrouterUsageMetadata?.cost === "number"
                ? openrouterUsageMetadata.cost
                : null;
            let finalCost = cost;
            let costSource = cost == null ? null : "openrouter";
            if (finalCost == null) {
              const pricingMap = await getModelPricingMap();
              const pricing = pricingMap[model];
              if (pricing) {
                finalCost = calcApiCost(pricing, inputTokens, outputTokens);
                // Catalog price × native counts: the best figure available
                // when the route reported no billed cost, but not what was
                // charged.
                if (finalCost != null) costSource = "catalog";
              }
            }
            send({
              type: "usage",
              usage: {
                model,
                inputTokens,
                outputTokens,
                cachedTokens: usageObj.inputTokenDetails?.cacheReadTokens ?? 0,
                reasoningTokens:
                  usageObj.outputTokenDetails?.reasoningTokens ?? 0,
                totalTokens: usageObj.totalTokens ?? inputTokens + outputTokens,
                duration: totalDuration,
                generationDuration,
                // OpenRouter's throughput definition is completion tokens ÷
                // the whole generation window, TTFT included. Timing from the
                // first forwarded delta instead measured our own hop and
                // reported a speed the model never ran at.
                tokensPerSecond:
                  totalDuration > 0 && outputTokens > 0
                    ? Math.round((outputTokens / totalDuration) * 100) / 100
                    : null,
                ...(firstOutputAt != null
                  ? { timeToFirstOutputMs: firstOutputAt - startedAt }
                  : {}),
                cost: finalCost,
                costSource,
              },
            });
          }

          if (sentError) {
            // An error frame already told the client this turn failed; no
            // trailing [DONE].
          } else if (rawFinishReason == null) {
            // Upstream closed without ever stating a finish reason: a cut, not
            // a completion. Trace, then close markerless so the client
            // continue-logic owns the retry semantics guaranteed by finding 17.
            console.warn(
              `[stream end] no finish_reason after ${Math.round(totalDuration * 1000)}ms — closing markerless so the client continues`,
            );
          } else {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          }
        } finally {
          clearInterval(keepalive);
          try {
            controller.close();
          } catch {}
        }
      },
    });

    return new Response(streamResponse, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        "Alt-Svc": "clear",
      },
    });
  } catch (error) {
    console.error(`[chat route error] model=${body?.model}:`, error);
    return Response.json(
      {
        error: `Internal server error processing chat with model "${body?.model}"`,
      },
      { status: 500 },
    );
  }
}

function validateRequest(body) {
  const { messages, model, apiKey, max_tokens, providerSlug } = body;

  if (!apiKey || typeof apiKey !== "string" || apiKey.trim().length === 0) {
    return { valid: false, status: 401, error: "Valid API key is required" };
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return { valid: false, status: 400, error: "Messages array is required" };
  }

  if (messages.length > 200) {
    return {
      valid: false,
      status: 400,
      error: "Too many messages (max 200)",
    };
  }

  if (!model || typeof model !== "string") {
    return { valid: false, status: 400, error: "Model is required" };
  }

  if (max_tokens !== undefined && max_tokens !== null) {
    if (
      typeof max_tokens !== "number" ||
      max_tokens < 1 ||
      max_tokens > 1048576
    ) {
      return {
        valid: false,
        status: 400,
        error: "max_tokens must be between 1 and 1048576",
      };
    }
  }

  if (
    providerSlug !== undefined &&
    providerSlug !== null &&
    !isValidOpenRouterProviderSlug(providerSlug)
  ) {
    return {
      valid: false,
      status: 400,
      error:
        "providerSlug must be a valid OpenRouter provider or endpoint slug",
    };
  }

  return { valid: true };
}
