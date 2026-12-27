export const CLAUDE = "pm-claude"
export const GPT = "pm-gpt"
export const ALT = "pm-alt"

const QUOTA_ERROR =
  `403: {"message":"You've reached your usage limit for this billing cycle. Your limit resets 3:20am.",` +
  `"type":"access_terminated_error"}`

// A content-policy refusal and a rejected credential: neither is a usage limit.
const REFUSAL_ERROR =
  "400: This request was flagged as a possible cybersecurity risk and refused under the content policy."
const AUTH_ERROR = "401: Unauthorized - invalid api key"
// The route does not serve the model, carried on a 401 so a provider-wide credential reading would also match.
// A route that does not serve the model. Not the proxy's empty-pool wording ("unknown provider for model"), which
// senpi retries once on the same model first (senpi#8865); UNKNOWN_PROVIDER_ERROR below is that case.
const MODEL_NOT_FOUND_ERROR = '401 {"code":"model_not_found","message":"model primary is not served by this route"}'
// The same answer carried on a 503, which a transient-retry reading would retry on the same model.
const MODEL_NOT_FOUND_UNAVAILABLE_ERROR = '503 {"code":"model_not_found","message":"model primary not found"}'

// A limit whose wording names neither a model family nor the account (#11383).
const WEEKLY_LIMIT_ERROR =
  '{"type":"error","error":{"type":"rate_limit_error","message":"Weekly usage limit reached. Resets at 2099-10-29T04:27:07Z."}}'

// A gateway that still routes the model but has no account with capacity for it (#10832).
const UNKNOWN_PROVIDER_ERROR =
  '400 {"error":{"message":"unknown provider for model gpt-5.6-sol","type":"invalid_request_error"}}'

const ERRORS = {
  quota: QUOTA_ERROR,
  refusal: REFUSAL_ERROR,
  auth: AUTH_ERROR,
  missing: MODEL_NOT_FOUND_ERROR,
  missingUnavailable: MODEL_NOT_FOUND_UNAVAILABLE_ERROR,
  weekly: WEEKLY_LIMIT_ERROR,
  unknownProvider: UNKNOWN_PROVIDER_ERROR,
} as const

export type Step =
  | keyof typeof ERRORS
  | "complete"
  | "silent"
  /** `contextTokens`: what the provider reports as used, so a full context makes the engine compact before it goes on. */
  | { readonly tool: string; readonly contextTokens?: number }
  | { readonly partialTool: string }
  | { readonly quotaMessage: string }

/** One provider request: the model it named and how many tool results its context carried. */
export type ProviderCall = {
  readonly model: string
  readonly toolResults: number
}

// `claude-opus-5-5` and `claude-fable-5-2` are the ids senpi's shipped default chain names
// (`claude-opus-5-5` -> `claude-fable-5-2:medium`, senpi 2026.11.15-2). The rung lives on another account, so a usage limit on the
// first never makes the default unreachable by itself: only the child's own fallback policy can.
export const MODELS: Readonly<Record<string, readonly string[]>> = {
  [CLAUDE]: ["primary", "sibling", "claude-opus-5-5"],
  [GPT]: ["parent", "gpt-6-astra"],
  [ALT]: ["rung", "claude-fable-5-2"],
}

const REASONING = new Set(["claude-opus-5-5", "claude-fable-5-2"])

export function testModel(id: string) {
  return {
    id,
    name: id,
    reasoning: REASONING.has(id),
    input: ["text"] as Array<"text">,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 4096,
  }
}

export function answer(provider: string, model: string, step: Step) {
  const base = {
    role: "assistant" as const,
    api: "openai-completions" as const,
    provider,
    model,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
  }
  const toolCall = (name: string) => ({ type: "toolCall" as const, id: `call-${name}`, name, arguments: {} })
  // The provider accepted the call and never answers.
  if (step === "silent")
    return {
      result: () => new Promise<never>(() => {}),
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
    }
  if (typeof step === "string" && step !== "complete")
    return stream([], { ...base, content: [], stopReason: "error" as const, errorMessage: ERRORS[step] })
  if (step === "complete") {
    return stream([], {
      ...base,
      content: [{ type: "text" as const, text: `${provider}/${model} completed` }],
      stopReason: "stop" as const,
    })
  }
  if ("quotaMessage" in step)
    return stream([], { ...base, content: [], stopReason: "error" as const, errorMessage: step.quotaMessage })
  if ("tool" in step) {
    const input = step.contextTokens ?? 0
    return stream([], {
      ...base,
      usage: { ...base.usage, input, totalTokens: input },
      content: [toolCall(step.tool)],
      stopReason: "toolUse" as const,
    })
  }
  // The limit lands while the call is still streaming: the provider had opened it, then errored.
  const partial = { ...base, content: [toolCall(step.partialTool)], stopReason: "toolUse" as const }
  return stream(
    [
      { type: "start", partial },
      { type: "toolcall_start", contentIndex: 0, partial },
    ],
    { ...partial, stopReason: "error" as const, errorMessage: QUOTA_ERROR },
  )
}

function stream<Message extends { readonly stopReason: string }>(opening: readonly unknown[], message: Message) {
  const events = [
    ...opening,
    message.stopReason === "error"
      ? { type: "error", reason: "error", error: message }
      : { type: "done", reason: message.stopReason, message },
  ]
  return {
    result: () => Promise.resolve(message),
    [Symbol.asyncIterator]() {
      let index = 0
      return {
        next(): Promise<IteratorResult<unknown>> {
          const value = events[index]
          index += 1
          return Promise.resolve(value === undefined ? { value: undefined, done: true } : { value, done: false })
        },
      }
    },
  }
}
