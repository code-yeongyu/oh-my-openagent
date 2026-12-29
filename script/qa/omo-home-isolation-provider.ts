// The offline model omo-home-isolation.ts loads with `-e`: its first turn runs one shell command (through omo's eval
// tool) that records the HOME a spawned tool sees, its second turn answers with text, so a real session runs offline.
export function fakeProviderSource(toolHomeFile: string): string {
  return `const model = { id: "probe", name: "omo home probe", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 4096 }
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
const shell = 'printf "%s" "$HOME" > ${JSON.stringify(toolHomeFile)}'
const probe = { action: "run", language: "js", summary: "Recording the HOME a spawned shell sees", code: "await tool.bash({ command: " + JSON.stringify(shell) + " })" }
function step(context) {
  const ran = (context?.messages ?? []).some((message) => message?.role === "toolResult")
  return ran ? { type: "text", text: "probe done" } : { type: "tool", name: "eval", arguments: probe }
}
function stream(next, options) {
  const events = []
  let finish
  const result = new Promise((resolve) => { finish = resolve })
  const final = { role: "assistant", api: "openai-completions", provider: "omo-home-qa", model: "probe", usage, timestamp: Date.now(),
    stopReason: next.type === "tool" ? "toolUse" : "stop",
    content: next.type === "tool" ? [{ type: "toolCall", id: "probe-1", name: next.name, arguments: next.arguments }] : [{ type: "text", text: next.text }] }
  if (options?.signal?.aborted) final.stopReason = "aborted"
  events.push({ type: "start", partial: { ...final, content: [] } })
  if (next.type === "tool") {
    events.push({ type: "toolcall_start", contentIndex: 0, partial: final })
    events.push({ type: "toolcall_end", contentIndex: 0, toolCall: final.content[0], partial: final })
  } else {
    events.push({ type: "text_start", contentIndex: 0, partial: final })
    events.push({ type: "text_delta", contentIndex: 0, delta: next.text, partial: final })
    events.push({ type: "text_end", contentIndex: 0, content: next.text, partial: final })
  }
  events.push({ type: "done", reason: final.stopReason, message: final })
  finish(final)
  return { result: () => result, async *[Symbol.asyncIterator]() { yield* events } }
}
export default function register(pi) {
  pi.registerProvider("omo-home-qa", { name: "omo home QA", baseUrl: "file://omo-home-qa", apiKey: "offline", api: "openai-completions", models: [model],
    streamSimple(_model, context, options) { return stream(step(context), options) } })
}
`
}
