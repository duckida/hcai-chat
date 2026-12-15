# AI SDK v7 migration — plan for `src/app/api/chat/route.js`

**Status: implemented** (source, tests and deps landed; live-key checks in §15
still deferred to a `npm run dev` session). API claims verified against
`ai@7.1.5`, `@openrouter/ai-sdk-provider@3.1.0`, `@ai-sdk/openai@4.0.134` (package
types and source) **and** the published docs at ai-sdk.dev/docs — and then
executed: every mechanism in §2–§5 and §8 was reproduced with `fetch` stubbed, not
just read. Where the docs and the packages disagree, the package wins and §11
records the discrepancy. §15 lists what is proven and what still needs a live key.
Replaces an earlier version of this file that described a route
(`emitStreamParts`, `result.fullStream`, AI SDK v6) which does not exist here.

The migration is safe to do **only** if the four fixes in §2–§5 **and** the
`format` stamp in §8 are implemented as written. Each is a silent failure mode:
the code looks correct, the suite can stay green, and the feature quietly stops.
§8 is the one that is currently *proven* broken if taken literally — the
reasoning round-trip that finding 17 depends on fails today without it.

---

## 0. Provider: `@openrouter/ai-sdk-provider`

Both providers would *connect* — the Hack Club proxy accepts OpenAI-shaped
requests at `https://ai.hackclub.com/proxy/v1` — but the proxy is an OpenRouter
endpoint and `@ai-sdk/openai` is built for `api.openai.com`. Five things this
app depends on are absent from it:

| | OpenRouter provider | `@ai-sdk/openai` |
|---|---|---|
| Reasoning **text** | parsed → `reasoning-delta` | **never read** — its chat parser reads only `delta.content`, `delta.tool_calls`, `delta.refusal`, `delta.annotations` |
| Reasoning **tokens** | `outputTokenDetails.reasoningTokens` | yes, from `completion_tokens_details` |
| `usage.cost` | `providerMetadata.openrouter.usage.cost` | **dropped** — no `cost` in its usage schema |
| `provider: { only }` routing | model setting | **no equivalent**, no `extraBody` |
| `reasoning_details` round-trip | message `providerOptions` | **no equivalent** |

Row one settles it. Reasoning text drives the thinking block *and* thinking-only
continuation (finding 17); without it a cut during reasoning has nothing to
resume from.

⚠️ **The docs recommend a portable `reasoning:` parameter**
(`'provider-default' | 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'`)
and the OpenRouter provider **silently ignores it**. `reasoning` is part of
`LanguageModelV4CallOptions`, so `streamText` passes it down — but the provider's
`getArgs` destructures a fixed set that does not include it, and its only
`reasoning` reference is `this.settings.reasoning`. So `streamText({ reasoning: 'high' })`
sends nothing. See Fix 2.

---

## 1. Contract that must survive

| # | Behavior | Notes |
|---|---|---|
| 1 | Bad JSON → 400 `{error:"Invalid JSON body"}` | |
| 2 | `validateRequest`: apiKey, non-empty messages, ≤200, model string, `max_tokens` 1–1048576, provider slug | unchanged |
| 3 | UTC date + time prepended to the system prompt | |
| 4 | `sanitizeMessages`; artifact tags stripped when `artifacts` off | unchanged |
| 5 | `role:"system"` hoisted into `instructions`, never sent as messages | P10 title fix; leave `allowSystemInMessages` at its `false` default — the docs flag it as a prompt-injection risk |
| 6 | Message normalization (assistant/tool/user part shapes) | §8 |
| 7 | Client tool specs → SDK tool object, **no `execute`** | §9 |
| 8 | Prompt order: date → system → artifacts → inline views → agent mode → agent-mode artifacts | order is load-bearing, commented in the route |
| 9 | `toolChoice:"auto"` when any tool exists | |
| 10 | `provider.only:[slug]` when `providerSlug` present | §3 |
| 11 | Reasoning control from `resolveThinkingLevel(...)` | §3 |
| 12 | `stream:false` → `{text, finishReason}` | title generation; `generateText` |
| 13 | SSE headers incl. `Alt-Svc:clear` | defeats the HTTP/3 proxy reset |
| 14 | `: keepalive` every 5s | client measures stalls against it |
| 15 | Frames: content / thinking / tool_calls / usage / error / `data: [DONE]` | |
| 16 | Timing from first **output** delta; `tokensPerSecond = output / totalDuration` | §7 |
| 17 | Usage frame **only** when usage was reported — no synthesized zeros | a zeroed frame snaps the context ring to 0 |
| 18 | Cost: `usage.cost` → `"openrouter"`, else catalog calc → `"catalog"`, else `null` | |
| 19 | **No upstream finish reason ⇒ close markerless** so the client continues | §2 |
| 20 | Stream error ⇒ error frame, close, **no `[DONE]`** | §2 |
| 21 | `[stream end]` log with finishReason/duration/usage | correlates with the client's markerless-EOF warning |
| 22 | Outer failure ⇒ 500 JSON | |
| 23 | **The server never retries** — the client owns replay/continue | §5 |

---

# The four fixes

## 2. Fix 1 — cut detection on `rawFinishReason`

### The problem

The SDK normalises the finish reason to
`'stop' | 'length' | 'content-filter' | 'tool-calls' | 'error' | 'interrupted' | 'other'`.
The provider maps it like this:

```
mapToUnified(x): stop | length | content_filter → same
                 function_call | tool_calls      → "tool-calls"
                 default                          → "other"     // includes a MISSING reason
raw: x != null ? x : undefined
```

and the streaming path starts life as `{unified:"other", raw:undefined}`. So
`"other"` means **either** "the upstream said nothing" (a cut) **or** "the
upstream said something we don't recognise" (a real finish). Only `raw` can tell
them apart.

The provider also relabels: a stream that dies after emitting tool calls is
rewritten to `unified:"tool-calls"` while `raw` stays `undefined`. So
`"tool-calls"` is not a trustworthy "complete" signal either.

The docs confirm the error path: *"A provider `error` chunk does not fail the
step: it still ends with `onStepEnd` and `finishReason: 'error'`."*

### The fix

Capture the raw reason once, after the loop, from the result:

```js
// rawFinishReason, never finishReason: "other" is also the fallback for a
// reason the SDK does not recognise, which is a completion. Only an absent
// raw reason proves the upstream never said how it ended — and the provider
// rewrites such a stream to "tool-calls" when it carried tool calls, so the
// unified enum cannot answer this question at all.
const rawFinishReason = await result.rawFinishReason;

if (sentError) {
  // An error frame already told the client this turn failed; a trailing
  // finish part must not reopen the question and write [DONE].
} else if (rawFinishReason == null) {
  console.warn(`[stream end] no finish_reason after ${ms}ms — closing markerless so the client continues`);
} else {
  controller.enqueue(encoder.encode("data: [DONE]\n\n"));
}
```

`sentError` is set by the `error` part handler in the loop **and** by `onError`
— either means the client has already been told this turn failed. Awaiting
`result.rawFinishReason` requires full consumption, which the `for await` gives.

Two details from the provider source that the `sentError` guard is load-bearing
for:

- A stream error sets `finishReason = createFinishReason("error")`, i.e.
  `raw: undefined`. So **an error also looks like a cut** by the raw test alone.
  Without `sentError` first, the route would take the "continue" branch after
  already emitting an error frame, and the client would try to continue a turn
  the server declared dead.
- `rawFinishReason` **rejects when the stream is aborted** (the docs say so for
  `finishReason` too). Read it inside the same `try` as the loop, not after it,
  or a cancelled request turns into an unhandled rejection.

### Tests

| stream | expectation |
|---|---|
| `text, finish(raw: undefined)` | no `[DONE]`, warn logged |
| `text, finish(raw: "stop")` | `[DONE]` |
| `text, finish(raw: "some_future_reason")` | `[DONE]` — unknown-but-present is complete |
| `toolCall, finish(raw: undefined)` | **no `[DONE]`** — the relabel trap |
| `text, error, finish(raw: undefined)` | error frame, **no `[DONE]`** |

**Negative controls:**
1. Swap the predicate for `finishReason === "other"`. Rows 3 and 4 must go red.
   Row 5 stays green, because `sentError` is still checked first.
2. Also delete the `sentError` guard. Row 5 must now go red too. Without this
   second break, row 5 proves nothing about the error path — it was passing on
   the guard, not on the predicate.

Log both `finishReason` and `rawFinishReason` — they disagree exactly in the
cases this fix exists for.

Measured against a stubbed stream, not assumed: a clean cut reports
`finishReason "other"` / `rawFinishReason undefined`; a cut after tool calls
reports `finishReason "tool-calls"` / `rawFinishReason undefined`; an error frame
reports `finishReason "error"` / `rawFinishReason undefined`. All three are
indistinguishable on the unified enum and separable on the raw one — which is the
entire argument for this predicate.

---

## 3. Fix 2 — reasoning goes on the model, not the request

### The problem

`@openrouter/ai-sdk-provider` has **two** paths into the request body, and they
behave differently. From `doStream`:

```js
const args = {
  ...this.getArgs(options),      // maps settings via snake_case
  ...restOpenrouterOptions,      // options.providerOptions.openrouter, VERBATIM
  ...cache_control,
};
```

`getArgs` reads `this.settings` (the second argument to `openrouter.chat()`) and
is the only path that translates names for the wire:
`includeReasoning` → `include_reasoning`, `maxTokens` → `max_tokens`,
`parallelToolCalls` → `parallel_tool_calls`. `reasoning`, `usage` and `provider`
happen to be spelled identically on both sides, which is precisely why they are
the fields most likely to be moved to the call level by mistake.

Call-level `providerOptions.openrouter` is spread **raw and last**, so it
overrides the model settings and skips that translation entirely:

| attempt | what actually reaches the wire |
|---|---|
| `streamText({ reasoning: 'high' })` | **nothing.** `getArgs` destructures a fixed set that excludes `reasoning`; no other code reads `LanguageModelV4CallOptions.reasoning`. The docs present this as the portable way to do it. |
| `streamText({ providerOptions: { openrouter: { reasoning: { effort: 'high' } } } })` | `reasoning: {effort:'high'}` — **works by coincidence**, because the key name does not need translating |
| `streamText({ providerOptions: { openrouter: { includeReasoning: true } } })` | `includeReasoning: true` — **wrong field.** Needs `include_reasoning`; the mapping only runs for model settings |
| `openrouter.chat(model, { reasoning, includeReasoning })` | `reasoning`, `include_reasoning` — **correct, and the only path that translates every key** |

So the failure is not "providerOptions are ignored" — it is worse than that.
They are honoured, partially, depending on whether the key happens to match the
wire name. A future edit that moves one field to the call level would half-work,
and a reviewer reading the docs would see nothing wrong.

The second hazard is dual sources of truth: providerOptions win over model
settings, so a setting the route computes could be silently overridden by a
constant added later at the call site.

Hence: **one place, the model object**, whose every key is translated.

### The fix

`src/lib/thinking.js` gains a sibling to `reasoningParamsFor` (keep it pure — the
route imports it server-side):

```js
/** Provider *model* settings for a control value. Same ladder as
 *  reasoningParamsFor, different destination. Model settings are the only path
 *  that translates camelCase to the wire's snake_case; the call-level
 *  providerOptions route spreads raw and would send `includeReasoning`, which
 *  OpenRouter ignores. */
export function reasoningSettingsFor(value) {
  const level = isThinkingLevel(value) ? value : DEFAULT_THINKING_LEVEL;
  if (level === THINKING_OFF) {
    return { reasoning: { enabled: false, exclude: true }, includeReasoning: false };
  }
  if (level === THINKING_ON) {
    return { reasoning: { enabled: true, exclude: false }, includeReasoning: true };
  }
  return { reasoning: { effort: level, exclude: false }, includeReasoning: true };
}
```

```js
const model = openrouter.chat(body.model, {
  ...(providerSlug ? { provider: { only: [providerSlug.trim().toLowerCase()] } } : {}),
  ...reasoningSettingsFor(resolveThinkingLevel(thinkingLevel, resolveModelReasoning(body.model))),
});
```

Note on `effort`: the provider types the ladder as
`'xhigh'|'high'|'medium'|'low'|'minimal'|'none'`, but the app's ladder includes
`max`. The provider forwards `settings.reasoning` unvalidated and this repo has
no typecheck, so `max` reaches the wire as it does today. Leave a comment so
nobody "corrects" it into the enum.

### Tests

Assert on the **outbound HTTP body**, not on the `.chat()` call — the latter only
proves a function was called. See §6.

| input | body assertion |
|---|---|
| `thinkingLevel:"off"` | `reasoning === {enabled:false, exclude:true}`, `include_reasoning === false` |
| `thinkingLevel:"on"` | `reasoning === {enabled:true, exclude:false}`, `include_reasoning === true` |
| `thinkingLevel:"high"` | `reasoning === {effort:"high", exclude:false}`, `include_reasoning === true` |
| `providerSlug:"Anthropic"` | `provider === {only:["anthropic"]}` |
| no `providerSlug` | no `provider` key at all |

**Negative controls — run both, and note what each proves:**
1. Move **`includeReasoning` only** into `streamText`'s call `providerOptions`.
   The body must then gain `includeReasoning: true` and lose `include_reasoning`
   entirely — the `include_reasoning` rows go red while the `reasoning` rows stay
   green. That asymmetry *is* the bug, and it is why asserting on `reasoning`
   alone would pass against broken code.
2. Replace the model setting with the portable `reasoning: 'high'` call option.
   The effort row must fail with `reasoning` **absent from the body**. This is
   the regression a maintainer introduces by following the docs.

---

## 4. Fix 3 — `compatibility: "strict"`

### The problem

The metrics need the upstream to report usage. The provider asks for it by
sending `stream_options: { include_usage: true }` — **only when
`compatibility === "strict"`**. The default is `"compatible"`, which sends no
`stream_options` at all.

The package documents this itself on `OpenRouterProviderSettings.compatibility`:

> OpenRouter compatibility mode. Should be set to `strict` when using the
> OpenRouter API, and `compatible` when using 3rd party providers. In
> `compatible` mode, newer information such as streamOptions are not being
> sent. **Defaults to 'compatible'.**

The proxy *is* the OpenRouter API, so `strict` is the documented correct value;
the default exists for third-party providers, which is not our case.

Result if missed: no usage in the response → `if (usage)` false → no usage frame
→ no tokens, no cost, no context ring. Commit `6d760d4` just moved every one of
those onto that frame. Nothing throws.

### The fix

```js
const openrouter = createOpenRouter({
  apiKey,
  baseURL: "https://ai.hackclub.com/proxy/v1",
  // The provider only sends stream_options.include_usage in strict mode; in
  // its default "compatible" mode the usage frame disappears and every
  // metric goes silently blank. Not a style preference.
  compatibility: "strict",
});
```

### Tests

- Outbound body has `stream_options.include_usage === true`. Assert this on the
  **streaming** request: a `generateText` call has no `stream_options` key at all,
  so a test placed on the title path would fail for the wrong reason. (In
  compatible mode the whole key is `undefined`, so `usage: { include: true }` in
  the model settings cannot rescue it either — `strict` is the only switch.)
- A `finish-step` carrying usage produces exactly one usage frame, mapping
  `inputTokens` / `outputTokens` / `inputTokenDetails.cacheReadTokens` /
  `outputTokenDetails.reasoningTokens` onto the existing fields.
- `cost` comes from `providerMetadata.openrouter.usage.cost` **on the
  `finish-step` part, or `result.finalStep.providerMetadata` after the loop** —
  not from the `finish` part, which carries `totalUsage` only and no
  `providerMetadata`. Labelled `costSource:"openrouter"`; absent cost falls back
  to the catalog and is labelled `"catalog"`.
- A stream with **no** usage produces **no** usage frame (row 17).

**Negative control:** delete `compatibility: "strict"`. The `include_usage` and
usage-frame assertions must both fail. If only the body assertion fails and the
usage frame still appears, the fixture is being driven from somewhere other than
the wire.

---

## 5. Fix 4 — `maxRetries: 0`

### The problem

`streamText` and `generateText` default to `maxRetries: 2` (confirmed in the
packaged source and in the docs). The SDK will silently re-issue a request that
fails before producing output, with exponential backoff.

That contradicts the architecture. C3 made the route *pure transport*, and the
retry policy in this app is deliberately the client's: replay **only** when
nothing was delivered, otherwise continue, under bounded leg budgets
(findings 15/16/17). A server that retries on its own:

- multiplies requests and billing on a hard failure (each attempt is a billed
  upstream call);
- adds backoff latency while the client's 60s stall detector is already running;
- and, when the SDK retries and *succeeds*, hides a transport fault the client's
  markerless-EOF logic exists to reason about.

`streamRetries` already defaults to `0`, which is the behaviour we want for
mid-stream failures — leave it alone and do not turn it on.

### The fix

```js
const result = streamText({
  model,
  instructions: systemPrompt,
  messages: wireMessages,
  ...(sdkTools ? { tools: sdkTools, toolChoice: "auto" } : {}),
  ...(max_tokens ? { maxOutputTokens: max_tokens } : {}),
  // The server is transport, not policy: the client's replay/continue logic is
  // the only retry authority. The SDK default of 2 would re-issue billed
  // requests behind its back and race the client's own stall budget.
  maxRetries: 0,
});
```

Same for `generateText` on the `stream:false` path.

### Tests

- A wire test where the stubbed fetch returns 500 once: exactly **one** request
  is made. (With the default this test would see three.)
- Whatever the throw becomes on the way out — an `error` part or a 500 JSON,
  depending on whether it lands before or inside the stream — the client must be
  told **once** and must **not** receive `[DONE]`. Assert those two things rather
  than pinning the exact failure shape, which differs by where the fetch fails.
- `streamText` receives `maxRetries: 0`, and `generateText` likewise.

**Negative control:** remove `maxRetries: 0` → the single-request assertion must
fail with 3 requests. Verify the option is actually absent from the source before
trusting the red, or the control proves nothing.

---

## 6. The harness that makes Fixes 2–4 provable

Mocking `ai` proves nothing about the outbound request. Run the **real**
`streamText` and the **real** provider, and stub only `fetch` (a supported
option on `OpenRouterProviderSettings`):

```js
const requests = [];

vi.mock("@openrouter/ai-sdk-provider", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createOpenRouter: (opts) =>
      actual.createOpenRouter({
        ...opts,
        fetch: async (_url, init) => {
          requests.push(JSON.parse(init.body));
          return new Response(cannedSse, {
            headers: { "content-type": "text/event-stream" },
          });
        },
      }),
  };
});
```

`cannedSse` is a hand-written OpenAI-shaped SSE body, so one fixture drives every
row of §2–§5 by varying `finish_reason`, `usage` and the deltas. Cheap, and no
fake SDK to keep honest.

Repo traps: `mockImplementation(() => …)` never `mockResolvedValue` (a shared
stream response is a one-shot reader), and reset stores in `beforeEach`.

---

## 7. Decision: iterate `result.stream`, not `onChunk`

Both supported shapes work, and both apply backpressure. `onChunk` is documented
as "The stream processing will pause until the callback promise is resolved", and
it is driven by `consumeStream()`. `for await (const part of result.stream)` is
just the loop you own.

So this is a shape choice, not a capability one. Take `for await`, for three
reasons:

1. It is what the route does today — one loop, and the `sentError` / `[DONE]`
   decision sits after it in the same lexical scope (§2).
2. `onChunk` must be paired with an explicit `await consumeStream()`, whose only
   other option is `onError` — more surface for the same result.
3. The two must not be mixed. `consumeStream` is documented as the way to "force
   the stream to finish"; iterating after it re-reads the replay buffer.

Keep `onError` as the single callback either way — it feeds `sentError` in §2.

**Do not adopt `performance.outputTokensPerSecond`.** The docs define it as
"Number of output tokens per second **after the first generated output chunk was
received**" — TTFT excluded. Today's `tokensPerSecond` deliberately includes TTFT
(`6d760d4`: that is OpenRouter's own definition). **Keep today's arithmetic**, fed
from `finish-step`'s `usage` and our own clock. Switching is a separate, visible
product change, not a rider on this migration.

### Parts the loop must ignore

A real stream was `start start-step text-start text-delta text-end finish-step
finish`. The route's switch needs a `default: break` for `start`,
`start-step`, `text-start`, `text-end`, `reasoning-start`, `reasoning-end`,
`finish-step`, `finish`, `ping`, `source`, `file` and `custom`. Forgetting one is
not fatal (an unhandled `default` is a no-op) — but `reasoning-start`/`-end` must
not be mistaken for deltas, since only `reasoning-delta` carries `text`.

`tool-call` also carries `dynamic`, `invalid` and an `error` field when the tool
name was not registered (`AI_NoSuchToolError`, observed). That is another reason
to forward `tool-input-*` deltas rather than the assembled `tool-call` (§9).

---

## 8. Message conversion and the reasoning round-trip

Continuation replays the interrupted partial with reasoning attached
(`api-client.js:continuePartial` → `{thinking, reasoning_details:[{type:"reasoning.text", text}]}`).
Under the SDK that is not a message field: reasoning travels as a
`{type:"reasoning", text}` content part, and the exact array goes in
**message-level** `providerOptions.openrouter.reasoning_details`.

Verified part shapes:

- `ReasoningPart {type:'reasoning', text}`
- `ToolCallPart {type:'tool-call', toolCallId, toolName, input: unknown}`
- `ToolResultPart {type:'tool-result', toolCallId, toolName, output}` on the
  following `role:"tool"` message
- `AssistantModelMessage` carries `providerOptions` — that is what makes the
  details channel legal

```js
{
  role: "assistant",
  content: [
    ...(thinking ? [{ type: "reasoning", text: thinking }] : []),
    ...(text ? [{ type: "text", text }] : []),
    ...toolCalls.map((c) => ({
      type: "tool-call",                      // NOT OpenAI `tool_calls`
      toolCallId: c.id,
      toolName: c.function.name,
      input: safeJsonParse(c.function.arguments),   // object, not a string
    })),
  ],
  ...(reasoningDetails.length
    ? { providerOptions: { openrouter: { reasoning_details: reasoningDetails } } }
    : {}),
}
```

**The trap the probe found — this is a blocker, not a footnote.** The provider
does not treat a missing `format` as "no format". It defaults it to the *strict*
one:

```js
const DEFAULT_REASONING_FORMAT = "anthropic-claude-v1";
const format = detail.format ?? DEFAULT_REASONING_FORMAT;
if (format !== "anthropic-claude-v1" && format !== "google-gemini-v1") return true; // keep
return !!detail.signature;                                                          // else keep only if signed
```

`anthropic-claude-v1` is one of the two formats that demand a signature, and our
synthesized detail has none. So **every `{type:"reasoning.text", text}` without a
`format` is silently deleted**, and then `effectiveReasoning` (gated on a
non-empty details array) takes the reasoning part with it. Measured, not inferred:

| detail sent | `reasoning` on the wire | `reasoning_details` on the wire |
|---|---|---|
| `{type:"reasoning.text", text}` | `undefined` | `[]` |
| `{type:"reasoning.text", text, format:"unknown"}` | `"thinking text"` | kept |
| `{..., format:"openai-responses-v1"}` | `"thinking text"` | kept |

And for the case finding 17 exists for — a cut during reasoning with no text at
all — the omitted format produces:

```json
{"role":"assistant","content":null,"reasoning_details":[]}
```

which is precisely the "I have no actual previous content" failure the
continuation path was built to avoid. The raw route does not have this problem
because it forwards the array unvalidated.

**The fix:** stamp `format: "unknown"` on every synthesized detail. Two places —
the route's message conversion, and `api-client.js:continuePartial` (so the wire
the client already stores carries it too). With it, both `reasoning` and the
details reach the provider, for text-bearing and thinking-only turns alike.

Remaining live question: whether the proxy **accepts** `format:"unknown"` on
input. `"unknown"` is a value the provider's own OpenRouter schema enumerates, so
it is a real wire value rather than an invention — but it needs one manual call
against the real proxy to confirm, and it cannot be settled by a local test.

Two further provider behaviours:

1. The wire `reasoning` field is only sent when **both** reasoning text and a
   non-empty details array survive, so the part and the details are
   all-or-nothing. Omitting either loses both.
2. The details array is emitted even when empty (`"reasoning_details": []`), so
   a test asserting "the details survived" must check `.length`, not `in`.

`input` must be a parsed object (today's wire carries `arguments` as a JSON
string), and a malformed string must degrade to `{}` rather than throw — the
client's accumulator can hold a partial when a turn is cut.

**Tests / negative control:** assert `messages[i].reasoning === thinking` **and**
`messages[i].reasoning_details.length === 1` for (a) text + thinking, (b)
thinking only. Control: drop `format` from the detail → both assertions must go
red, and the thinking-only row must then show `content:null` with an empty
details array. That control is deterministic (measured above), so a green result
under it means the test is not looking at the outbound body.

---

## 9. Tools: object shape, no `execute`, synthesized deltas

### 9.1 Tool definitions

The client sends OpenAI-style `{type:"function", function:{name, description, parameters}}`.
`streamText` wants an object keyed by name with `inputSchema`; use `jsonSchema()`
(exported from `ai`, verified) to pass the JSON Schema through unchanged:

```js
const sdkTools = Object.fromEntries(
  clientTools
    .filter((t) => t?.type === "function" && t.function?.name)
    .map((t) => [
      t.function.name,
      {
        description: t.function.description ?? "",
        inputSchema: jsonSchema(t.function.parameters ?? { type: "object" }),
        // No `execute`: the client runs every tool. With no execute the SDK
        // stops the loop after the tool call (`stoppedBy:"tool-without-execute"`),
        // which is exactly the one-round-per-request model C2 relies on.
      },
    ]),
);
```

`stopWhen` defaults to `isStepCount(1)`, confirming one round per call. Do not set
it.

### 9.2 Deltas

The client keys accumulators by `index` and treats a frame carrying `id` as
complete. The SDK emits `tool-input-start {id, toolName, inputEncoding?}`,
`tool-input-delta {id, toolName, delta}`, `tool-input-end {id}`, then
`tool-call {toolCallId, toolName, input}` — **no `index`** anywhere, and the
assembled input arrives again on `tool-call`.

1. Assign `index` from a per-round counter, memoized by tool-call id.
2. `tool-input-start` → `{index, id, function:{name, arguments:""}}` (complete).
3. `tool-input-delta` → `{index, function:{arguments: delta}}` (not complete).
4. `tool-input-end` carries only `id` — ignore it; it exists so a caller can
   close a partial without knowing the assembled value.
5. **Never** forward the assembled `tool-call.input` — it would duplicate.
6. **Fallback:** if a call produced no `tool-input-delta`, emit the assembled
   JSON from `tool-call` as one argument frame. Without this a provider that
   sends the call in one piece executes the tool with empty input — a failure
   mode the raw route cannot have.

One caveat: `inputEncoding` defaults to `"json"` but may be `"text"` (OpenAI
custom tools, code, HTML). If it is ever `"text"` the deltas are raw string input
rather than JSON fragments, and the client's accumulator would concatenate them
into invalid JSON for the tool executor. Today's wire cannot express this, so
the migration should either reject `"text"` explicitly or leave a comment — but
it must not silently pass it through as if it were JSON.

---

## 10. Test rework

`route.test.js` is 786 lines / 32 tests. Most assert on the *response* and should
pass unchanged — they are the migration's regression net. What changes:

- the mock seam (real provider + stubbed `fetch`, §6; `generateText` for
  `stream:false`),
- assertions that touched the OpenAI request body (`max_tokens` →
  `maxOutputTokens`; reasoning fields → model settings; `stream_options` → §4;
  new `maxRetries` → §5),
- new tests: the §2 table, the §3 table, the §4 table, §5 retry count, §8 body
  shapes, §9 no-duplicate + no-delta fallback.

**No existing behaviour test may be deleted to make the suite pass.** If one
fails, the migration changed behaviour and that is the finding.

---

## 11. Where the docs and the packages disagree

Read at ai-sdk.dev/docs on the date of writing, then checked against the
installed packages. Following the docs on these four points produces
working-looking code that does nothing. Package behaviour wins; each item needs a
test that pins it.

| Docs say | Package does | Consequence |
|---|---|---|
| `reasoning: 'low' \| 'high' \| …` is the portable, provider-agnostic parameter; its "Provider Support" list names OpenAI, Anthropic, Google, xAI, Groq, DeepSeek, Moonshot, Fireworks, Bedrock, Mistral, Cohere, Alibaba, Open Responses, OpenAI Compatible and Perplexity | **OpenRouter is not on that list**, and `getArgs` destructures a fixed set that excludes `reasoning`; no other code reads the call option | Use §3. Test must assert `reasoning` is in the **body**, not that we passed the option |
| Reasoning guide streaming example: `part.type === 'reasoning'` then `part.textDelta` | v7 emits `part.type === 'reasoning-delta'` and `part.text` (`reasoning-delta` carries `text`, not `textDelta`; the provider-level part uses `delta`) | The streamText **reference** page is right; the reasoning **guide** is stale. Follow the reference. |
| `ToolResultPart` has `result` (`unknown`) and `isError?` (streamText reference) | `ToolResultPart` is `{type, toolCallId, toolName, output: ToolResultOutput}`; `output` is `{type:'text',value}` \| `{type:'json',value}` \| `{type:'execution-denied',…}` \| … | Use `output`. The reference page has not caught up; the tools guide's `output:` usage is correct. |
| `onEnd` lists `reasoning` **twice** — once `string \| undefined`, once `Array<ReasoningDetail>` with `type:'text' \| 'redacted'` | `GenerateTextEndEvent` has `reasoning` (`StepResult['reasoning']`, a `ReasoningOutput[]`) and `reasoningText` (`string \| undefined`) | Take reasoning text from `reasoningText`; take details from `result.finalStep.providerMetadata` (§8). Do not read the duplicated entry as if one were a string. |

### Provenance

Re-verify any of this with:

```
node_modules/@openrouter/ai-sdk-provider/dist/index.js
  3382-3396  mapToUnified            (unknown reason → "other")
  3397-3402  mapOpenRouterFinishReason(raw: undefined when absent)
  3403-3405  createFinishReason
  4565-4568  stream_options only in compatibility === "strict"
  4583       let finishReason = createFinishReason("other")   ← the stream default
  4950-4961  error → "error"; hasToolCalls && "other" → "tool-calls" (raw untouched)
  4280-4330  getArgs: include_reasoning / reasoning / usage / provider from settings
  4553-4556  doStream: {...getArgs(), ...providerOptions.openrouter, ...cache_control}
  3845-3884  message-level reasoning_details + signature stripping

node_modules/ai/dist/index-rvUAbHsi.d.ts
  3410-3415  TextStreamReasoningDeltaPart {type:'reasoning-delta', id, text}
  3491-3499  TextStreamFinishStepPart (usage, performance, rawFinishReason, providerMetadata)
  3503-3513  TextStreamFinishPart (totalUsage; NO providerMetadata)
  3194-3204  StreamTextResult.finishReason / .rawFinishReason

---

## 12. Risks, ranked

1. **Reasoning round-trip** (§8) — the only one **proven broken**: without
   `format:"unknown"` the provider deletes the details, then the reasoning with
   them, and a thinking-only continuation degrades to "I have no actual previous
   content". Highest rank because it is not a hypothetical.
2. **`compatibility` default** (§4) — silent loss of every metric.
3. **`rawFinishReason` vs `"other"` / `"tool-calls"`** (§2) — commits truncated
   answers, or stops replaying cut ones.
4. **Reasoning / routing in the wrong slot** (§3) — half-works, which is worse
   than failing.
5. **`maxRetries` default** (§5) — invisible duplicate billed requests and
   doubled latency racing the client's stall budget.
6. **Tool-delta duplication / empty input** (§9).
7. **Unverifiable-until-live** (§15) — proxy acceptance of
   `format:"unknown"`, real `usage.cost`, real `provider.only` routing, all four
   needing a key rather than a test.

## 13. Acceptance gates

- `npm run lint`, `npm test`, `npm run build` clean. Stop the dev server first —
  on 4 cores a warm `next-server` starves the suite and untouched files fail on
  timeouts.
- `node scripts/smoke.mjs` green, in particular *"a stream cut before [DONE] is
  continued, not committed"*, the proxy-error probe, and the metrics display.
- Manual: a normal answer, an answer cut mid-stream, a thinking-only cut, an
  agent-mode E2B round, a title request, and the context ring after a long
  answer.
- Every new check negative-controlled, with the break **verified present in the
  source** before trusting the result.

## 14. Rollback

`route.js` + `route.test.js` + `thinking.js` + two `package.json` lines, one
commit. Nothing outside the route imports either package; the persisted message
shape does not change, so there is no data migration.

---

## 15. What is proven, and what is not

Everything below was executed against `ai@7.1.5` +
`@openrouter/ai-sdk-provider@3.1.0` with `fetch` stubbed, not read off a page.

**Proven mechanically**

| claim | result |
|---|---|
| Provider ↔ SDK compatibility | provider 3.1.0 peer-deps `ai@^7.0.0` and sets `specificationVersion = "v4"`; `ai@7.1.5` is v4. No version skew. |
| `zod` peer | repo already has `4.6.7`; provider wants `^3.25.76 \|\| ^4.1.8`. Satisfied. |
| Removing `openai` is safe | only `src/app/api/chat/route.js` imports it. |
| `stream_options` | strict mode sends `{"include_usage":true}`; the default mode omits the key entirely. |
| Usage mapping | `inputTokens:10`, `inputTokenDetails.cacheReadTokens:4`, `outputTokens:5`, `outputTokenDetails.reasoningTokens:3` — all four fields the context ring needs. |
| Cost location | `finish-step.providerMetadata.openrouter.usage.cost`; the `finish` part has **no** `providerMetadata` field at all. |
| Cut | EOF with no reason → `finish.rawFinishReason === undefined`, `finish.finishReason === "other"`, `result.rawFinishReason === undefined`. |
| Tool-call cut relabel | `result.finishReason === "tool-calls"` **while** `result.rawFinishReason === undefined`. The trap is real, not theoretical. |
| Error path | `error` part + `onError` both fire; `finishReason === "error"`, `rawFinishReason === undefined`. An error is indistinguishable from a cut on the raw test alone. |
| Reasoning round-trip | ❗ **fails without `format:"unknown"`** — see §8. It works with it. |

**Not proven — cannot be settled locally**

1. Whether the proxy accepts `format:"unknown"` on an inbound `reasoning_details`
   entry (§8). Needs one manual continuation against the real proxy.
2. Whether the proxy reports `usage.cost` at all under `include_usage`. The
   mapping is proven; the data is not. If it does not, cost silently falls back
   to the catalog estimate — acceptable, but it should be a known state, not a
   surprise.
3. Whether `provider: {only: [...]}` behaves identically through the SDK. The
   body key is verified; the proxy's routing response is not.
4. Real token/latency figures for `tokensPerSecond` under streaming — the
   arithmetic is unchanged, but it has only ever been fed the raw route's clock.

None of these blocks starting. Items 1–3 need a key and a few minutes each, and
they belong in the manual pass of §13 rather than in the code.

---

## Appendix — docs that are wrong today, regardless of this migration

- `AGENTS.md:33` — claims "AI SDK v7 (`ai` + `@openrouter/ai-sdk-provider`)".
  The repo uses `openai` (`chat.completions.create`); the AI SDK is not installed.
- `AGENTS.md:142` — claims `streamText` ends a cut with `finishReason: "other"`.
  The route checks `finishReason == null`, and per §2 `"other"` is not a
  trustworthy cut marker even under the AI SDK.
- `README.md:8` — mentions shadcn UI, removed in P9/P10.
