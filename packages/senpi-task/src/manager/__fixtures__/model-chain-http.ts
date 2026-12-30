import type { ProviderCall, Step } from "./model-chain-answers"

export const ENGINE_MODELS: Readonly<Record<string, readonly string[]>> = {
  deepseek: ["deepseek-flash"],
  zai: ["glm-5.3"],
  moonshotai: ["kimi-k3"],
  venice: ["claude-opus-5-5", "claude-fable-5-2"],
  anthropic: ["claude-fable-5-2"],
}

export type HttpProviders = {
  readonly calls: readonly ProviderCall[]
  /** What each request gave the model to read, serialized, in the order of `calls`. */
  readonly contexts: readonly string[]
  readonly modelsJson: string
  /** Resolves when the held model's first request arrives; that request is answered only after `release()`. */
  readonly held: Promise<void>
  release(): void
  stop(): Promise<void>
}

export type HttpProviderOptions = {
  /** `provider/model` whose first request waits for `release()`, keeping that turn in flight. */
  readonly holdModel?: string
}

const ERRORS = {
  quota: {
    status: 403,
    message: "You've reached your usage limit for this billing cycle. Your limit resets 3:20am.",
    type: "access_terminated_error",
  },
  refusal: {
    status: 400,
    message: "This request was flagged as a possible cybersecurity risk and refused under the content policy.",
    type: "invalid_request_error",
  },
  auth: { status: 401, message: "Unauthorized - invalid api key", type: "authentication_error" },
  missing: { status: 401, message: "model_not_found: the model is not served", type: "model_not_found" },
  missingUnavailable: { status: 503, message: "model_not_found: the model is not served", type: "model_not_found" },
  unknownProvider: { status: 400, message: "unknown provider for model gpt-5.6-sol", type: "invalid_request_error" },
} as const

/**
 * The engine world's providers behind one local server: builtin providers whose base URL and key the user's
 * `models.json` points here, so a separate engine knows every model
 * from its first moment, exactly as it knows a real provider. Each request is answered from the
 * model's script and recorded with the tool results its context carried. A tool step calls one of the
 * engine's own builtin tools. Anthropic requests are recorded and refused: no script ever needs one.
 */
export function startHttpProviders(
  scripts: Readonly<Record<string, readonly Step[]>>,
  options: HttpProviderOptions = {},
): HttpProviders {
  const remaining = new Map(Object.entries(scripts).map(([model, steps]) => [model, [...steps]]))
  const calls: ProviderCall[] = []
  const contexts: string[] = []
  const held = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  let holding = options.holdModel
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const provider = new URL(request.url).pathname.split("/")[1] ?? ""
      const body: unknown = await request.json()
      const model =
        typeof body === "object" && body !== null && "model" in body && typeof body.model === "string" ? body.model : ""
      const key = `${provider}/${model}`
      calls.push({ model: key, toolResults: toolResults(body) })
      contexts.push(JSON.stringify(body))
      if (key === holding) {
        holding = undefined
        held.resolve()
        await released.promise
      }
      if (provider === "anthropic")
        return Response.json({ type: "error", error: { type: "api_error", message: "unscripted" } }, { status: 500 })
      return respond(key, remaining.get(key)?.shift() ?? "complete")
    },
  })
  const base = `http://127.0.0.1:${server.port}`
  const providers = Object.fromEntries(
    Object.keys(ENGINE_MODELS).map((provider) => [
      provider,
      { baseUrl: provider === "anthropic" ? `${base}/anthropic` : `${base}/${provider}/v1`, apiKey: "test-key" },
    ]),
  )
  return {
    calls,
    contexts,
    modelsJson: JSON.stringify({ providers }, null, 2),
    held: held.promise,
    release: () => released.resolve(),
    stop: () => {
      released.resolve()
      return server.stop(true)
    },
  }
}

function toolResults(body: unknown): number {
  const messages = typeof body === "object" && body !== null ? Reflect.get(body, "messages") : undefined
  if (!Array.isArray(messages)) return 0
  return messages.filter(
    (message: unknown) => typeof message === "object" && message !== null && Reflect.get(message, "role") === "tool",
  ).length
}

function respond(model: string, step: Step): Response {
  if (typeof step !== "string" && "quotaMessage" in step)
    return Response.json(
      { error: { message: step.quotaMessage, type: ERRORS.quota.type } },
      { status: ERRORS.quota.status },
    )
  if (typeof step !== "string" && "partialTool" in step)
    throw new Error(`${model}: an engine world scripts no partial tool steps`)
  if (step === "weekly" || step === "silent") throw new Error(`${model}: an engine world scripts no ${step} steps`)
  if (typeof step === "string" && step !== "complete") {
    const { status, message, type } = ERRORS[step]
    return Response.json({ error: { message, type } }, { status })
  }
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "chain", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const prompt = typeof step === "string" ? 1 : (step.contextTokens ?? 1)
  const usage = `data: ${JSON.stringify({ id: "chain", object: "chat.completion.chunk", created: 1, model, choices: [], usage: { prompt_tokens: prompt, completion_tokens: 1, total_tokens: prompt + 1 } })}\n\n`
  const body =
    typeof step === "string"
      ? `${chunk({ content: `${model} completed` }, null)}${chunk({}, "stop")}`
      : `${chunk({ tool_calls: [{ index: 0, id: `call-${step.tool}`, type: "function", function: { name: step.tool, arguments: "{}" } }] }, null)}${chunk({}, "tool_calls")}`
  return new Response(`${body}${usage}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
}
