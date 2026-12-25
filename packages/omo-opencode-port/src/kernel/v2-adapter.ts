// V2-native adapter (PLAN D3, Phase 0 addendum deep/17 §2.1-2.4, verified
// against @opencode/plugin@2.5.1 types): Plugin.define({id, setup(ctx)}).
// The same microlith cores compose; V2 editors receive tools/agents/commands.
//
// Slot hooks bridged via ctx.session.hook / ctx.tool.hook /
// ctx.event.subscribe registrations (best-effort; Registration.dispose is
// chained into setup cleanup, reverse order, before composed.dispose();
// the event subscription is aborted there):
// - slot "prompt.admission" -> hook "prompt": the V1 handler receives
//   ({sessionID}, {message:{role:"user",parts:[{type:"text",text}]}}). The
//   keyword-modes handler does not mutate output parts; it injects through
//   ctx.injector (PromptGate over client.session.promptAsync, which
//   clientFromV2 maps to ctx.session.prompt), so its ultrawork/search/...
//   text reaches the host as a gated noReply prompt dispatch (subject to
//   PromptGate dedupe/active semantics). Generic prompt.admission handlers
//   that DO mutate output parts (appended text parts, a changed first part,
//   or a synthetic/injected-marker part) have only the delta folded into
//   input.prompt.text; the original user text is never re-appended.
// - slot "request.context.rawMessages" -> folded into the same "context"
//   hook, FIRST (before messages/system/params folding): handlers receive
//   (input, raw) where input is the original host input object and
//   raw = {messages: input.messages} (the SAME array reference; an array
//   is created and assigned back when the host carried none). In-place
//   mutations (unshift/splice/push, element replacement) therefore land
//   directly in the host-consumed input with no stripped-V1-view round
//   trip, and a wholesale raw.messages reassignment is synced back to
//   input.messages after each handler - this is the slot a btw injector
//   uses to PREPEND a synthetic system message carrying a parent
//   snapshot to side sessions. Raw handlers run on the real input BEFORE
//   outputV1 is built, so the messages slot's V1 snapshot (and its delta
//   folding) is seeded from the possibly-mutated messages: prepended or
//   appended raw content is the base and is never re-folded as a delta.
//   A raw handler throw is caught and logged and the remaining slots
//   still run - the context hook never breaks on a raw handler.
//   Registering raw handlers folds into the single "context" bridged
//   hook (announce count unchanged), exactly like the other context
//   slots.
// - slot "request.context.messages" -> hook "context": handlers receive
//   (v2Input, {messages:[{parts}]}) built from input.messages. Text parts a
//   handler appends (memory pin, kibitzer nudge drain) are diffed per handler
//   and delivered into the host-consumed input in place (see the delivery
//   helper at the bridge: verified system push, then system reassignment,
//   then a system-role message; undeliverable texts are buffered per
//   session for the next request). Deltas fold even when a handler throws
//   after appending. Kibitzer take-once semantics are preserved because the
//   drain happens inside its handler and it re-enqueues undelivered nudges.
// - slot "request.context.system" -> folded into the same "context" hook:
//   handlers receive (v2Input, {system:string[]}) seeded from the texts of
//   input.system; strings a handler appends (rules-injector) are delivered
//   through the same verified channel and fold back even on a post-append
//   throw. Append-only to the seeded list: a handler that rewrites a seeded
//   string in place is not folded back.
// - slot "request.context.params" -> folded into the same "context" hook:
//   handlers receive (v2Input, {options}) seeded with a shallow copy of
//   input.options (SessionRequestOptions); after each handler the mutated
//   options are merged back into the original input.options record
//   (top-level keys set/deleted), preserving its identity for the host.
//   The "context" hook registers once if ANY of
//   rawMessages/messages/system/params handlers exist, and runs the
//   slots in that order (rawMessages first).
// - slot "session.compacting" -> hook "compaction": handlers receive
//   (v2Input, {context:[]}); kibitzer drops held nudges for the session.
// - slot "event" -> ctx.event.subscribe({signal}) when the host exposes it:
//   the subscription is iterated in the background (never awaited in setup)
//   and each yielded event is forwarded to the handlers as ({event}), with a
//   host envelope unwrapped when it carries {event:{type,...}}. V2 native
//   events carry their payload under `data` (e.g. session.idle carries
//   {type:"session.idle", data:{sessionID}} per @opencode/client generated
//   types) while the V1 slot consumers read `properties`, so a data record
//   is aliased as `properties` when the event has none (all original fields
//   kept; events already carrying properties pass through unchanged).
//   The same slot also folds in the experimental.idle session hook
//   (SessionIdle {sessionID, background[]}): it runs just before a
//   session goes idle and a synthetic admitted there runs in the same
//   execution instead of the session going idle, which is exactly the
//   goal-resume admission point. It synthesizes a session.idle event
//   for the handlers, skipped while the session's own background work
//   (its shell/subagents) is still pending, per the hook contract
//   (the hook re-runs when that work finishes and wakes the session).
//   Measured live in serve: session.idle is never delivered through
//   subscribe (execution.succeeded is the last session event), so this
//   hook is the idle delivery path; if a future host does deliver the
//   event, the goal handler's per-state claim dedupes the double fire.
//   Handler
//   throws and subscription errors are contained (fallback session.error
//   switching, goal session.idle resume). The AbortController is stored and
//   aborted during cleanup, followed by a best-effort iterator return;
//   cleanup does not await the loop, so an iterable that ignores the signal
//   cannot hang teardown.
// - slot "request.headers" -> hook "http.request" when the host exposes it:
//   handlers receive (v2Input, {headers:Record<string,string>}) seeded from
//   input.headers or input.request.headers, whichever the host carries (the
//   exact http.request record is host-defined, so both are probed). After
//   each handler the mutated headers are merged back into the originating
//   plain record or Headers instance when object references allow, with a
//   guarded Request rebuild as last resort; a read-only carrier drops the
//   merge. Per-handler throws are contained.
// - slot "tool.before" -> ONE ctx.tool.hook("execute.before") registration:
//   handlers run in registration order, each receiving
//   (inputV1{tool,sessionID,agent,args}, outputV1{args}) where args is the
//   V2 tool input record, aliased in BOTH places (the planner guard reads it
//   via the argsRecord pattern on input and output). A handler throw
//   propagates out of the hook callback, which blocks the tool call and
//   stops the chain (later handlers do not run). If a handler replaces
//   outputV1.args wholesale, the replacement is written back to
//   input.input (best-effort); in-place mutation already shares the record.
// - slot "tool.after" -> ONE ctx.tool.hook("execute.after") registration:
//   handlers run in registration order, best-effort (a throwing handler is
//   contained and later handlers still run), receiving
//   (inputV1{tool,sessionID,agent,args}, outputV1{output,args,status?,error?}).
//   output is the V2 result payload (input.output ?? input.result ?? a
//   second callback argument); status/error pass through when the host
//   discriminates the outcome on the input record.
// - slot "tool.definition" has NO V2 runtime equivalent (it is a
//   registration-time transform on V1). It is baked instead: before the
//   tool transform runs, each handler is invoked per tool with
//   ({toolID:name}, {description}) in registration order (best-effort per
//   handler) and the possibly-mutated description is what gets registered.
//   Baked definitions are not runtime hook registrations, so they are not
//   counted in the bridged-hooks announce count; tool.before/after are.
//
// - commands: editor.add execute is REAL. execute({sessionID,prompt,delivery})
//   looks the template up in the composed registrations' commands by name,
//   joins template + user prompt text, and dispatches through
//   the host session-prompt method (falling back to session.command when
//   prompt is absent or throws). The dispatch carries the combined text as
//   prompt{text}, text, and a text part, so either host prompt shape reads it.
// - slot "contributions": there is no runtime config hook on V2, so its
//   runtime half stays V1-only (composer applyConfig writes both the flat
//   V1 cfg.mcp.<name> shape and the nested cfg.mcp.servers.<name> shape).
//   Its registration-time effects ride the editors: agents/tools from
//   registrations go through the agent/tool transforms above, provider
//   defs found on registrations (providers/provider records) are
//   registered through ctx.provider / ctx.auth editors when those editors
//   exist on the host ctx (add/update probed defensively, per-def
//   guarded), and mcp defs found on registrations (mcps records, later
//   features win) are registered through the ctx.mcp editor
//   (set/update probed defensively, per-def guarded) — without that, the
//   doriterm/lsp servers never reach a V2 host at all, since setup never
//   invokes the V1 config hook.
//
// Slots with no V2 runtime surface stay V1-only and still compose into
// composed.hooks on the V1 server path: command.before,
// compaction.autocontinue, lifecycle, and the runtime half of contributions.
// (Lifecycle dispose still runs through the setup cleanup return, which
// chains composed.dispose().) The V2-only hooks (title, generate,
// model.request, http.response, retry, experimental.ws.*) have no
// microlith slot consumer and are not bridged. experimental.idle is the
// one exception: it folds into the "event" slot bridge (see below)
// because the typed session.idle event is not delivered to plugin
// event subscribers on this host (measured live in serve).
import { composeFeatures, type MicroFeatureRegistry } from "./composer.ts"
import { loadDurableConfig, mergePortConfig } from "./config.ts"
import { resolveEffectivePortDataDir } from "./data-migration.ts"
import { canonicalAgentDir, resolvePortDataDir } from "./paths.ts"
import type { HostClient } from "./host-types.ts"
import type { ComposerDeps } from "./context.ts"
import { PromptGate } from "./prompt-gate.ts"

export interface V2ToolEditor {
  namespace(ns: { name: string; description?: string }): void
  add(tool: {
    name: string
    description: string
    input: Record<string, unknown>
    execute(input: unknown, ctx: V2ToolContext): Promise<{ content: Array<{ type: "text"; text: string }> }>
  }): void
}

export interface V2ToolContext {
  sessionID: string
  agent?: string
  messageID?: string
  id?: string
  signal?: AbortSignal
  progress?(update: unknown): Promise<void>
  [key: string]: unknown
}

export type V2SessionHookName = "prompt" | "context" | "compaction" | "http.request"

export interface V2SessionHookRegistration {
  dispose?: () => void | Promise<void>
}

// ctx.tool.hook("execute.before", cb): cb receives
// {tool, sessionID, agent, messageID, id, input} and throwing blocks the
// tool call. ctx.tool.hook("execute.after", cb): cb receives a
// status-discriminated record for the finished call. Registration returns
// {dispose}, chained into setup cleanup like the session hooks.
export type V2ToolHookName = "execute.before" | "execute.after"

export interface V2ToolHookRegistration {
  dispose?: () => void | Promise<void>
}

export interface V2SessionLike {
  prompt?: (input: Record<string, unknown>) => Promise<unknown> | unknown
  command?: (input: Record<string, unknown>) => Promise<unknown> | unknown
  hook?: (
    name: V2SessionHookName | (string & {}),
    cb: (input: Record<string, unknown>) => Promise<void>,
  ) => Promise<V2SessionHookRegistration | void> | V2SessionHookRegistration | void
  [key: string]: unknown
}

export interface V2GenerateTextResult {
  data: { text: string }
}

export interface V2GenerateLike {
  text(input: { prompt: string; model?: unknown }): Promise<V2GenerateTextResult>
}

export interface V2ProviderEditor {
  add?(input: { info: Record<string, unknown>; models: readonly unknown[] }): void
  update?(providerID: string, fn: (provider: Record<string, unknown>) => void): void
  list?(): unknown
  get?(providerID: string): unknown
  [key: string]: unknown
}

// ctx.mcp editor (@opencode/plugin 2.5.1 promise/mcp.d.ts MCPEditor):
// set(name, config) registers a Mcp.ServerConfig; update(name, fn) mutates
// an existing one. list/get/remove are not used by the adapter.
export interface V2McpEditor {
  set?(name: string, config: Record<string, unknown>): void
  update?(name: string, fn: (config: Record<string, unknown>) => void): void
  list?(): unknown
  get?(name: string): unknown
  remove?(name: string): void
  [key: string]: unknown
}

export interface V2Context {
  location?: Record<string, unknown>
  options?: Record<string, unknown>
  experimental?: { generate?: V2GenerateLike; [key: string]: unknown }
  generate?: V2GenerateLike
  tool: {
    transform(cb: (editor: V2ToolEditor) => void): Promise<unknown>
    list?(): Promise<Array<{ id: string }>>
    hook?(
      name: V2ToolHookName | (string & {}),
      cb: (input: Record<string, unknown>, ...rest: unknown[]) => Promise<void>,
    ): Promise<V2ToolHookRegistration | void> | V2ToolHookRegistration | void
  }
  agent?: {
    transform(cb: (editor: {
      update(id: string, fn: (agent: Record<string, unknown>) => void): void
      list?(): unknown
    }) => void): Promise<unknown>
  }
  skill?: {
    transform(cb: (editor: {
      add(skill: { id: string; name: string; description?: string; path: string; content: string }): void
      list?(): unknown
    }) => void): Promise<unknown>
  }
  command?: {
    transform(cb: (editor: {
      add(def: { name: string; description?: string; execute(input: unknown): Promise<void> }): void
    }) => void): Promise<unknown>
  }
  session?: V2SessionLike
  event?: {
    subscribe?(input: { types?: readonly string[]; signal?: AbortSignal }): Promise<AsyncIterable<unknown>> | AsyncIterable<unknown>
    [key: string]: unknown
  }
  provider?: {
    transform?(cb: (editor: V2ProviderEditor) => void): Promise<unknown>
    [key: string]: unknown
  }
  auth?: {
    transform?(cb: (editor: Record<string, unknown>) => void): Promise<unknown>
    [key: string]: unknown
  }
  mcp?: {
    transform?(cb: (editor: V2McpEditor) => void): Promise<unknown>
    [key: string]: unknown
  }
  [key: string]: unknown
}

export interface V2PluginDef {
  id: string
  setup(ctx: V2Context): Promise<() => Promise<void>>
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {}
}

function isRecordValue(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function mergeRecordBack(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const key of Object.keys(target)) {
    if (!(key in source)) delete target[key]
  }
  for (const [key, value] of Object.entries(source)) target[key] = value
}

function isHeadersLike(v: unknown): boolean {
  if (!v || typeof v !== "object") return false
  const rec = v as Record<string, unknown>
  return typeof rec["forEach"] === "function" && typeof rec["set"] === "function"
}

function headersToPlain(h: unknown): Record<string, string> | undefined {
  if (!h || typeof h !== "object" || Array.isArray(h)) return undefined
  const out: Record<string, string> = {}
  const forEach = (h as Record<string, unknown>)["forEach"]
  if (typeof forEach === "function") {
    try {
      ;(forEach as (cb: (v: string, k: string) => void) => void).call(h, (v, k) => { out[String(k)] = String(v) })
    } catch {
      return undefined
    }
    return out
  }
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
    if (v !== undefined && v !== null) out[k] = String(v)
  }
  return out
}

function mergeHeadersBack(target: Record<string, unknown>, mutated: Record<string, string>): void {
  if (isHeadersLike(target)) {
    const currentKeys: string[] = []
    ;(target["forEach"] as (cb: (v: string, k: string) => void) => void).call(target, (_v, k) => { currentKeys.push(String(k)) })
    const deleteFn = target["delete"]
    if (typeof deleteFn === "function") {
      for (const key of currentKeys) {
        if (!(key in mutated)) (deleteFn as (k: string) => void).call(target, key)
      }
    }
    const setFn = target["set"] as (k: string, v: string) => void
    for (const [k, v] of Object.entries(mutated)) setFn.call(target, k, String(v))
    return
  }
  for (const key of Object.keys(target)) {
    if (!(key in mutated)) delete target[key]
  }
  for (const [k, v] of Object.entries(mutated)) target[k] = v
}

// User text carried by a V2 command invocation: prompt may be a bare string,
// a {text} record (the SessionPrompt shape), or a {parts} record.
function extractCommandUserText(input: Record<string, unknown>): string {
  const prompt = input["prompt"]
  if (typeof prompt === "string") return prompt
  if (isRecordValue(prompt)) {
    if (typeof prompt["text"] === "string") return prompt["text"]
    if (Array.isArray(prompt["parts"])) {
      const joined = textsOfParts(prompt["parts"]).filter((t): t is string => typeof t === "string" && t.length > 0)
      if (joined.length > 0) return joined.join("\n")
    }
    if (typeof prompt["content"] === "string") return prompt["content"]
  }
  if (typeof input["text"] === "string") return input["text"]
  if (Array.isArray(input["parts"])) {
    const joined = textsOfParts(input["parts"]).filter((t): t is string => typeof t === "string" && t.length > 0)
    if (joined.length > 0) return joined.join("\n")
  }
  return ""
}

// Strings a system handler appended beyond its seeded snapshot: the appended
// suffix when the seeded prefix is intact, else a multiset diff.
function appendedSystemStrings(before: string[], after: unknown[]): string[] {
  const afterTexts = after
    .map((p) => (typeof p === "string" ? p : partText(p)))
    .filter((t): t is string => typeof t === "string" && t.length > 0)
  if (before.length <= afterTexts.length && before.every((t, i) => afterTexts[i] === t)) {
    return afterTexts.slice(before.length)
  }
  const remaining = new Map<string, number>()
  for (const t of before) remaining.set(t, (remaining.get(t) ?? 0) + 1)
  const out: string[] = []
  for (const t of afterTexts) {
    const n = remaining.get(t) ?? 0
    if (n > 0) remaining.set(t, n - 1)
    else out.push(t)
  }
  return out
}

// Best-effort registration of provider defs through a host provider/auth
// editor (ctx.provider.transform / ctx.auth.transform when present). The
// editor shapes are probed defensively and every def is guarded, so an
// editor that rejects a def never breaks setup.
async function tryRegisterProviderDefs(
  domain: unknown,
  defs: Array<[string, Record<string, unknown>]>,
  mode: "provider" | "auth",
): Promise<void> {
  if (defs.length === 0) return
  const transform = asRecord(domain)["transform"]
  if (typeof transform !== "function") return
  try {
    await (transform as (cb: (editor: unknown) => void) => Promise<unknown>)((rawEditor) => {
      const editor = asRecord(rawEditor)
      for (const [name, def] of defs) {
        try {
          const addFn = editor["add"]
          if (mode === "provider" && typeof addFn === "function") {
            ;(addFn as (input: { info: Record<string, unknown>; models: readonly unknown[] }) => void).call(rawEditor, {
              info: def,
              models: Array.isArray(def["models"]) ? (def["models"] as unknown[]) : [],
            })
            continue
          }
          if (mode === "auth" && typeof addFn === "function") {
            ;(addFn as (input: Record<string, unknown>) => void).call(rawEditor, { name, ...def })
            continue
          }
          if (mode === "auth" && typeof editor["register"] === "function") {
            ;(editor["register"] as (input: Record<string, unknown>) => void).call(rawEditor, { name, ...def })
            continue
          }
          const updateFn = editor["update"]
          if (typeof updateFn === "function") {
            ;(updateFn as (id: string, fn: (target: Record<string, unknown>) => void) => void).call(rawEditor, name, (target) => {
              Object.assign(asRecord(target), def)
            })
          }
        } catch { /* one provider def failing must not block the rest */ }
      }
    })
  } catch { /* provider/auth editor unavailable on this host build */ }
}

// Best-effort registration of mcp defs through the host mcp editor
// (ctx.mcp.transform when present; @opencode/plugin 2.5.1 MCPEditor).
// Entry records pass through as-is (same objects the V1 config hook
// writes); set is preferred, update is the fallback probe. Every def is
// guarded, so an editor that rejects a def never breaks setup.
async function tryRegisterMcpDefs(
  domain: unknown,
  defs: Array<[string, Record<string, unknown>]>,
): Promise<void> {
  if (defs.length === 0) return
  const transform = asRecord(domain)["transform"]
  if (typeof transform !== "function") return
  try {
    await (transform as (cb: (editor: unknown) => void) => Promise<unknown>)((rawEditor) => {
      const editor = asRecord(rawEditor)
      for (const [name, def] of defs) {
        try {
          const setFn = editor["set"]
          if (typeof setFn === "function") {
            ;(setFn as (n: string, c: Record<string, unknown>) => void).call(rawEditor, name, def)
            continue
          }
          const updateFn = editor["update"]
          if (typeof updateFn === "function") {
            ;(updateFn as (n: string, fn: (t: Record<string, unknown>) => void) => void).call(rawEditor, name, (target) => {
              Object.assign(asRecord(target), def)
            })
          }
        } catch { /* one mcp def failing must not block the rest */ }
      }
    })
  } catch { /* mcp editor unavailable on this host build */ }
}

type SlotHandlerFn = (input: Record<string, unknown>, output: Record<string, unknown>) => unknown

function handlersForSlot(
  registrations: Map<string, { hooks?: Array<{ slot: string; handler: unknown }> }>,
  slot: string,
): SlotHandlerFn[] {
  const out: SlotHandlerFn[] = []
  for (const reg of registrations.values()) {
    for (const h of reg.hooks ?? []) {
      if (h.slot === slot) out.push(h.handler as SlotHandlerFn)
    }
  }
  return out
}

function partText(part: unknown): string | undefined {
  if (typeof part === "string") return part.length > 0 ? part : undefined
  if (part && typeof part === "object" && !Array.isArray(part)) {
    const text = (part as Record<string, unknown>)["text"]
    return typeof text === "string" && text.length > 0 ? text : undefined
  }
  return undefined
}

function textsOfParts(parts: unknown[]): Array<string | undefined> {
  return parts.map(partText)
}

// Text a handler added relative to the snapshot taken before it ran: parts
// appended beyond the previous length, wholly new messages, and the changed
// suffix (or full replacement text) of a part whose text was rewritten.
// A synthetic part (marker/injected field) replacing the first part is a
// rewrite, so it is captured by the changed-text branch, never sent twice.
function appendedDeltaTexts(before: Array<Array<string | undefined>>, after: unknown[][]): string[] {
  const deltas: string[] = []
  after.forEach((parts, messageIndex) => {
    const beforeTexts = before[messageIndex] ?? []
    parts.forEach((part, partIndex) => {
      const text = partText(part)
      if (!text) return
      if (partIndex >= beforeTexts.length) {
        deltas.push(text)
        return
      }
      const prev = beforeTexts[partIndex] ?? ""
      if (text !== prev) deltas.push(prev.length > 0 && text.startsWith(prev) ? text.slice(prev.length) : text)
    })
  })
  return deltas.filter((t) => t.length > 0)
}

function v1PartsForMessage(message: unknown): unknown[] {
  if (typeof message === "string") return message ? [{ type: "text", text: message }] : []
  if (!message || typeof message !== "object" || Array.isArray(message)) return []
  const rec = message as Record<string, unknown>
  const raw = Array.isArray(rec["parts"])
    ? rec["parts"]
    : Array.isArray(rec["content"])
      ? rec["content"]
      : typeof rec["text"] === "string"
        ? [{ type: "text", text: rec["text"] }]
        : []
  return raw.map((p) => (typeof p === "string" ? { type: "text", text: p } : p && typeof p === "object" && !Array.isArray(p) ? { ...(p as Record<string, unknown>) } : p))
}

function promptPartsOf(outputV1: Record<string, unknown>): unknown[] {
  const message = asRecord(outputV1["message"])
  if (Array.isArray(message["parts"])) return message["parts"] as unknown[]
  if (Array.isArray(outputV1["parts"])) return outputV1["parts"] as unknown[]
  return []
}

function jsonSchemaForArgs(args: Record<string, unknown>): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    const v = asRecord(value)
    properties[key] = typeof v["type"] === "string" ? v : { type: "string" }
  }
  return { type: "object", properties, additionalProperties: true }
}

// Translate one V2 SessionMessageInfo (@opencode/client 2.5.1: flat
// {type, text|content, finish, time, error}) into the V1 message shape the
// microlith consumers read ({info:{role,finish,time,error}, parts:[{text}]}).
// Already-V1 records (carrying an info record) pass through unchanged.
function toV1Message(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecordValue(raw)) return undefined
  if (isRecordValue(raw["info"])) return raw
  const type = typeof raw["type"] === "string" ? raw["type"] : undefined
  let parts: unknown[] = []
  const content = raw["content"]
  if (Array.isArray(content)) {
    parts = content
      .filter((p): p is Record<string, unknown> => isRecordValue(p))
      .filter((p) => p["type"] === "text" && typeof p["text"] === "string")
      .map((p) => ({ type: "text", text: p["text"] as string }))
      .filter((p) => p.text.length > 0)
  } else if (typeof raw["text"] === "string" && raw["text"].length > 0) {
    parts = [{ type: "text", text: raw["text"] }]
  } else if (Array.isArray(raw["parts"])) {
    parts = raw["parts"]
  }
  const info: Record<string, unknown> = { ...raw, ...(type !== undefined ? { type } : {}), ...(type !== undefined ? { role: type } : {}) }
  return { ...raw, info, parts }
}

// V1-shaped HostClient over the V2 session domain. The host surface is
// SessionDomain (@opencode/plugin 2.5.1 promise/session.d.ts:216): flat
// inputs {sessionID, title?, text:string, ...} for list/create/get/remove/
// prompt/synthetic/interrupt/update/switchModel/context, and message
// listing via session.context({sessionID}) -> SessionMessageInfo[] (the
// generated client exposes message.list, which the plugin Context does not
// pick). Every method the host actually provides is forwarded for real;
// a method the host does not provide throws an explicit error - never an
// empty-success stub (the previous messages()=({data:[]}) /
// abort()=({}) stubs silently broke child-session execution: workflow-dag
// could not create a child (no create), could not poll its messages, and
// the orchestration ledger's runner failed every task with
// "client.session.create is not a function").
export function clientFromV2(ctx: V2Context): HostClient {
  const session = asRecord(ctx.session)
  const messageDomain = asRecord(asRecord(ctx)["message"])
  const bound = (owner: Record<string, unknown>, name: string): ((input: unknown) => Promise<unknown>) | undefined => {
    const fn = owner[name]
    if (typeof fn !== "function") return undefined
    return (input: unknown) => (fn as (this: unknown, i: unknown) => Promise<unknown>).call(owner, input)
  }
  const notProvided = (name: string): never => {
    throw new Error(`V2 host does not provide session.${name} (clientFromV2 cannot forward it)`)
  }
  const bodyOf = (input: unknown): Record<string, unknown> => {
    const rec = isRecordValue(input) ? input : {}
    return isRecordValue(rec["body"]) ? rec["body"] : rec
  }
  const sessionIDOf = (input: unknown): string => {
    const rec = isRecordValue(input) ? input : {}
    const path = isRecordValue(rec["path"]) ? rec["path"] : {}
    const id = (typeof path["id"] === "string" ? path["id"] : undefined)
      ?? (typeof rec["sessionID"] === "string" ? rec["sessionID"] : undefined)
      ?? (typeof rec["id"] === "string" ? rec["id"] : undefined)
    if (id === undefined || id.length === 0) throw new Error("V2 session forwarding: sessionID missing on V1-shaped input (expected path.id or sessionID)")
    return id
  }
  const textOf = (body: Record<string, unknown>, input: unknown): string | undefined => {
    if (typeof body["text"] === "string" && body["text"].length > 0) return body["text"]
    if (Array.isArray(body["parts"])) {
      const texts = body["parts"]
        .filter((p): p is Record<string, unknown> => isRecordValue(p))
        .map((p) => (typeof p["text"] === "string" ? p["text"] : undefined))
        .filter((t): t is string => t !== undefined && t.length > 0)
      if (texts.length > 0) return texts.join("")
    }
    const promptField = body["prompt"]
    if (typeof promptField === "string" && promptField.length > 0) return promptField
    if (isRecordValue(promptField) && typeof promptField["text"] === "string" && promptField["text"].length > 0) return promptField["text"]
    if (isRecordValue(input) && typeof input["text"] === "string" && input["text"].length > 0) return input["text"]
    if (typeof body["system"] === "string" && body["system"].length > 0) return body["system"]
    return undefined
  }
  const modelRefOf = (value: unknown): Record<string, unknown> => {
    if (typeof value === "string" && value.length > 0) {
      const slash = value.indexOf("/")
      return slash > 0 ? { providerID: value.slice(0, slash), id: value.slice(slash + 1) } : { id: value }
    }
    if (isRecordValue(value)) {
      const id = (typeof value["id"] === "string" ? value["id"] : undefined) ?? (typeof value["modelID"] === "string" ? value["modelID"] : undefined)
      const providerID = typeof value["providerID"] === "string" ? value["providerID"] : undefined
      const variant = typeof value["variant"] === "string" ? value["variant"] : undefined
      if (id !== undefined) return { ...(providerID !== undefined ? { providerID } : {}), id, ...(variant !== undefined ? { variant } : {}) }
    }
    throw new Error("V2 session forwarding: model must be a \"provider/id\" string or an {id, providerID} record")
  }
  const promptArgs = (input: unknown): { body: Record<string, unknown>; sessionID: string; text: string } => {
    const body = bodyOf(input)
    const text = textOf(body, input)
    if (text === undefined) throw new Error("V2 prompt forwarding: no text in V1 body (expected body.text or body.parts[].text)")
    return { body, sessionID: sessionIDOf(input), text }
  }
  const doPrompt = async (input: unknown): Promise<unknown> => {
    const promptFn = bound(session, "prompt")
    if (!promptFn) return notProvided("prompt")
    const { body, sessionID, text } = promptArgs(input)
    const delivery = body["delivery"] === "steer" || body["delivery"] === "queue" ? body["delivery"] : undefined
    const resume = typeof body["resume"] === "boolean" ? body["resume"] : undefined
    const metadata = isRecordValue(body["metadata"]) ? body["metadata"] : undefined
    const id = typeof body["id"] === "string" ? body["id"] : undefined
    return promptFn({ sessionID, text, ...(id !== undefined ? { id } : {}), ...(delivery !== undefined ? { delivery } : {}), ...(resume !== undefined ? { resume } : {}), ...(metadata !== undefined ? { metadata } : {}) })
  }
  const doPromptAsync = async (input: unknown): Promise<unknown> => {
    const body = bodyOf(input)
    // PromptGate noReply injections are synthetic messages on V2
    // (SessionSyntheticInput {sessionID, text, resume?}), not user turns.
    if (body["noReply"] === true) {
      const syntheticFn = bound(session, "synthetic")
      if (syntheticFn) {
        const { body: b, sessionID, text } = promptArgs(input)
        const metadata = isRecordValue(b["metadata"]) ? b["metadata"] : undefined
        const description = typeof b["description"] === "string" ? b["description"] : undefined
        const resume = typeof b["resume"] === "boolean" ? b["resume"] : true
        return syntheticFn({ sessionID, text, resume, ...(description !== undefined ? { description } : {}), ...(metadata !== undefined ? { metadata } : {}) })
      }
    }
    return doPrompt(input)
  }
  return {
    session: {
      prompt: doPrompt,
      promptAsync: doPromptAsync,
      create: async (input: { body: Record<string, unknown> }) => {
        const createFn = bound(session, "create")
        if (!createFn) return notProvided("create")
        const body = bodyOf(input)
        const args: Record<string, unknown> = {}
        for (const key of ["title", "parentID", "agent", "metadata", "permissions"]) {
          if (body[key] !== undefined) args[key] = body[key]
        }
        if (typeof body["id"] === "string") args["id"] = body["id"]
        if (body["model"] !== undefined) args["model"] = modelRefOf(body["model"])
        if (isRecordValue(body["location"]) && typeof body["location"]["directory"] === "string") args["location"] = { directory: body["location"]["directory"] }
        return createFn(args)
      },
      list: async (input?: Record<string, unknown>) => {
        const listFn = bound(session, "list")
        if (!listFn) return notProvided("list")
        const src = isRecordValue(input) && isRecordValue(input["query"]) ? input["query"] : (isRecordValue(input) ? input : {})
        const args: Record<string, unknown> = {}
        for (const key of ["limit", "order", "search", "parentID", "directory", "project", "subpath", "cursor", "archived"]) {
          if (src[key] !== undefined) args[key] = src[key]
        }
        return listFn(args)
      },
      get: async (input: { path: { id: string } }) => {
        const getFn = bound(session, "get")
        if (!getFn) return notProvided("get")
        return getFn({ sessionID: sessionIDOf(input) })
      },
      update: async (input: { path: { id: string }; body: Record<string, unknown> }) => {
        const body = bodyOf(input)
        if (body["model"] !== undefined) {
          const switchFn = bound(session, "switchModel")
          if (!switchFn) return notProvided("switchModel (via session.update with body.model)")
          return switchFn({ sessionID: sessionIDOf(input), model: modelRefOf(body["model"]) })
        }
        const updateFn = bound(session, "update")
        if (!updateFn) return notProvided("update")
        const args: Record<string, unknown> = { sessionID: sessionIDOf(input) }
        if (typeof body["title"] === "string") args["title"] = body["title"]
        if (isRecordValue(body["metadata"])) args["metadata"] = body["metadata"]
        if (Array.isArray(body["permissions"])) args["permissions"] = body["permissions"]
        if (typeof body["archived"] === "boolean") args["archived"] = body["archived"]
        return updateFn(args)
      },
      remove: async (input: { path: { id: string } }) => {
        const removeFn = bound(session, "remove")
        if (!removeFn) return notProvided("remove")
        return removeFn({ sessionID: sessionIDOf(input) })
      },
      messages: async (input: { path: { id: string } }) => {
        const sessionID = sessionIDOf(input)
        const listFn = bound(messageDomain, "list")
        const contextFn = bound(session, "context")
        const messagesFn = bound(session, "messages")
        let raw: unknown
        if (listFn) raw = await listFn({ sessionID })
        else if (contextFn) raw = await contextFn({ sessionID })
        else if (messagesFn) raw = await messagesFn({ sessionID })
        else throw new Error("V2 host provides no session message list (no message.list, session.context, or session.messages on the host ctx; clientFromV2 cannot poll child sessions)")
        const arr = Array.isArray(raw) ? raw
          : isRecordValue(raw) && Array.isArray(raw["data"]) ? raw["data"]
          : isRecordValue(raw) && Array.isArray(raw["messages"]) ? raw["messages"]
          : undefined
        if (arr === undefined) throw new Error("V2 host session message list returned a non-list shape (expected an array or {data: [...]})")
        return { data: arr.map((m) => toV1Message(m)).filter((m): m is Record<string, unknown> => m !== undefined) }
      },
      abort: async (input: { path: { id: string } }) => {
        const interruptFn = bound(session, "interrupt")
        if (!interruptFn) return notProvided("interrupt (via session.abort)")
        const body = bodyOf(input)
        const resume = typeof body["resume"] === "boolean" ? body["resume"] : undefined
        return interruptFn({ sessionID: sessionIDOf(input), ...(resume !== undefined ? { resume } : {}) })
      },
    },
  }
}

export function createV2PluginDef(deps: {
  id: string
  registry: MicroFeatureRegistry
  directory?: string
  options?: Record<string, unknown>
  durableConfig?: Record<string, unknown>
  announce?: (msg: string) => void
}): V2PluginDef {
  const announce = deps.announce ?? ((msg: string) => { try { process.stderr.write(`[omo-port] ${msg}\n`) } catch { /* stderr unavailable */ } })
  return {
    id: deps.id,
    async setup(ctx: V2Context) {
      const loc = asRecord(ctx.location)
      const directory = deps.directory ?? String(loc["directory"] ?? loc["path"] ?? process.cwd())
      // Host generate (verified @opencode/plugin 2.5.1): ctx.experimental.generate.text
      // ({prompt, model?}) -> {data:{text}}; ctx.generate.text is the deprecated alias.
      // Register a plain (prompt)=>Promise<string> in the shared services map BEFORE
      // composing features, so memory depth resolves it as "generate-text". Guarded:
      // a host without generate simply leaves the key absent (deterministic fallback).
      const services = new Map<string, unknown>()
      try {
        const experimentalGen = asRecord(asRecord(ctx.experimental)["generate"])
        const deprecatedGen = asRecord(ctx.generate)
        const genOwner = typeof experimentalGen["text"] === "function"
          ? experimentalGen
          : typeof deprecatedGen["text"] === "function"
            ? deprecatedGen
            : undefined
        if (genOwner) {
          const rawText = (genOwner["text"] as (input: { prompt: string }) => Promise<unknown>).bind(genOwner)
          // Dual-shape entry: (prompt: string) for semantic reflect, and
          // ({prompt}) request objects from the semantic dream producer.
          services.set("generate-text", async (input: string | { prompt: string }) => {
            const prompt = typeof input === "string" ? input : input.prompt
            const result = await rawText({ prompt })
            if (typeof result === "string") return result
            return (result as { data: { text: string } }).data.text
          })
        }
      } catch { /* host generate unavailable: no "generate-text" service registered */ }
      const durableConfig = deps.durableConfig ?? (await loadDurableConfig({ cwd: directory }).catch(() => ({})))
      const opencodeBlock = asRecord((durableConfig as Record<string, unknown>)["opencode"])
      // Same merge as the V1 server() entry: protected keys are rejected
      // from plugin options on both entries, and the durable view is the
      // sanitized, block-mirrored merge result.
      const merged = mergePortConfig({
        options: { ...opencodeBlock, ...(deps.options ?? asRecord(ctx.options)) },
        durable: durableConfig,
      })
      if (merged.rejectedFromOptions.length > 0) {
        try {
          announce(`v2 setup rejected protected options: ${merged.rejectedFromOptions.join(",")}`)
        } catch {
          // announce sink unavailable: the stripped options still apply
        }
      }
      // DataDir move wiring (mirrors server()): copy-migrate the legacy
      // tree into the resolved OpenCode data dir before composing; trio
      // setups noop same-dir, failures fall back to legacy with a log line.
      const agentDirForMigration = canonicalAgentDir(process.env)
      let effectiveDataDir: string
      try {
        effectiveDataDir = (
          await resolveEffectivePortDataDir({
            agentDir: agentDirForMigration,
            env: process.env,
            log: (msg) => {
              try {
                announce(msg)
              } catch {
                // announce sink unavailable: the fallback dataDir still applies
              }
            },
          })
        ).dataDir
      } catch {
        effectiveDataDir = resolvePortDataDir({ env: process.env, agentDir: agentDirForMigration })
      }
      const hermesPromptGate = new PromptGate(clientFromV2(ctx))
      const composerDeps: ComposerDeps = {
        client: clientFromV2(ctx),
        promptGate: hermesPromptGate,
        directory,
        worktree: directory,
        // Plugin options win; durable [opencode] block fills feature flags
        // (teams/kibitzer switches) for drop-in installs that receive none.
        options: merged.options,
        durableConfig: merged.durable,
        dataDir: effectiveDataDir,
        env: process.env,
        services,
        // Feature logs (keyword/gate failures included) must never vanish:
        // route them to stderr so silent skips cannot recur undetected.
        logger: (msg, meta) => {
          try {
            process.stderr.write(`[omo-port] ${msg}${meta ? ` ${JSON.stringify(meta)}` : ""}\n`)
          } catch {
            // stderr unavailable
          }
        },
      }
      const composed = await composeFeatures(deps.registry, composerDeps)
      const tools = composed.hooks.tool ?? {}
      const toolNames = Object.keys(tools)
      // Tool slots collected once, in registration order. tool.definition has
      // no V2 runtime hook, so it is baked into the registered descriptions
      // BEFORE the transform below (the editor callback itself is sync):
      // each handler runs per tool with ({toolID}, {description}), best-effort.
      const toolBeforeHandlers = handlersForSlot(composed.registrations, "tool.before")
      const toolAfterHandlers = handlersForSlot(composed.registrations, "tool.after")
      const toolDefinitionHandlers = handlersForSlot(composed.registrations, "tool.definition")
      const toolDescriptions = new Map<string, string>()
      for (const name of toolNames) {
        const tool = tools[name]!
        let description = typeof tool.description === "string" ? tool.description : ""
        if (toolDefinitionHandlers.length > 0) {
          const outputDef: Record<string, unknown> = { description }
          for (const handler of toolDefinitionHandlers) {
            try {
              await handler({ toolID: name }, outputDef)
            } catch { /* one definition handler failing must not block the rest */ }
          }
          if (typeof outputDef["description"] === "string") description = outputDef["description"]
        }
        toolDescriptions.set(name, description)
      }
      await ctx.tool.transform((editor) => {
        editor.namespace({ name: "omo_port", description: "OMO features (monolithic microlith plugin)" })
        for (const name of toolNames) {
          const tool = tools[name]!
          editor.add({
            name,
            description: toolDescriptions.get(name) ?? tool.description,
            input: jsonSchemaForArgs(asRecord(tool.args)),
            async execute(input: unknown, tctx: V2ToolContext) {
              const result = await tool.execute(asRecord(input), {
                sessionID: tctx.sessionID,
                agent: tctx.agent,
                messageID: tctx.messageID,
                async ask() { throw new Error("ask not available via V2 adapter") },
                abort() { tctx.signal?.throwIfAborted?.() },
              })
              const text = typeof result === "string" ? result : JSON.stringify(result)
              return { content: [{ type: "text" as const, text }] }
            },
          })
        }
      })
      // Agents + commands from composed registrations (best-effort per editor).
      // Counts are taken from the registrations BEFORE touching host editors,
      // so an editor that rejects still reports the intended surface honestly.
      const agentDefs: Array<[string, Record<string, unknown>]> = []
      const commandDefs: Array<[string, Record<string, unknown>]> = []
      const commandTemplates = new Map<string, string>()
      for (const reg of composed.registrations.values()) {
        for (const [n, d] of Object.entries(asRecord(reg.agents))) agentDefs.push([n, asRecord(d)])
        for (const [n, d] of Object.entries(asRecord(reg.commands))) {
          const def = asRecord(d)
          commandDefs.push([n, def])
          if (typeof def["template"] === "string" && !commandTemplates.has(n)) commandTemplates.set(n, def["template"])
        }
      }
      const agentCount = agentDefs.length
      const commandCount = commandDefs.length
      try {
        if (ctx.agent && typeof ctx.agent.transform === "function") {
          await ctx.agent.transform((editor) => {
            for (const [name, def] of agentDefs) {
              editor.update(name, (agent) => {
                if (typeof def["description"] === "string") agent["description"] = def["description"]
                if (typeof def["mode"] === "string") agent["mode"] = def["mode"]
              })
            }
          })
        }
      } catch { /* agent editor unavailable on this host build */ }
      try {
        if (ctx.command && typeof ctx.command.transform === "function") {
          await ctx.command.transform((editor) => {
            for (const [name, def] of commandDefs) {
              const fallbackTemplate = typeof def["template"] === "string" ? def["template"] : ""
              editor.add({
                name,
                description: typeof def["template"] === "string" ? def["template"] : undefined,
                // Real command body: template (looked up in the composed
                // registrations by name) + user prompt text, dispatched as a
                // session prompt. Direct dispatch (not PromptGate): a command
                // invocation is the user turn itself, not a synthetic injection.
                // ctx.session.command is only the fallback
                // when prompt is absent or throws, so dispatch cannot loop
                // back into this execute through a registered command.
                async execute(rawInput: unknown) {
                  const input = asRecord(rawInput)
                  const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : ""
                  const template = commandTemplates.get(name) ?? fallbackTemplate
                  const userText = extractCommandUserText(input)
                  const combined = template && userText ? `${template}\n\n${userText}` : template || userText
                  if (!sessionID || combined.length === 0) return
                  const parts = [{ type: "text", text: combined }]
                  const delivery = input["delivery"]
                  const session = asRecord(ctx.session)
                  try {
                    if (typeof session["prompt"] === "function") {
                      await (session["prompt"] as (a: Record<string, unknown>) => Promise<unknown> | unknown)({
                        sessionID,
                        prompt: { text: combined },
                        text: combined,
                        parts,
                        ...(delivery !== undefined ? { delivery } : {}),
                      })
                      return
                    }
                  } catch { /* fall through to ctx.session.command */ }
                  try {
                    const commandFn = session["command"]
                    if (typeof commandFn === "function") {
                      await (commandFn as (a: Record<string, unknown>) => Promise<unknown> | unknown)({
                        sessionID,
                        command: name,
                        prompt: userText,
                        text: combined,
                        parts,
                        ...(delivery !== undefined ? { delivery } : {}),
                      })
                    }
                  } catch { /* command dispatch is best-effort */ }
                },
              })
            }
          })
        }
      } catch { /* command editor unavailable on this host build */ }
      // Provider/auth editors (contributions registration-time surface):
      // provider defs carried on registrations go through ctx.provider /
      // ctx.auth editors when those editors exist on the host ctx.
      const providerDefs: Array<[string, Record<string, unknown>]> = []
      for (const reg of composed.registrations.values()) {
        const regRec = reg as unknown as Record<string, unknown>
        for (const key of ["providers", "provider"]) {
          for (const [n, d] of Object.entries(asRecord(regRec[key]))) {
            const rec = asRecord(d)
            if (Object.keys(rec).length > 0) providerDefs.push([n, rec])
          }
        }
      }
      await tryRegisterProviderDefs(ctx.provider, providerDefs, "provider")
      await tryRegisterProviderDefs(ctx.auth ?? (ctx as Record<string, unknown>)["credential"], providerDefs, "auth")
      // MCP defs from registrations (contributions registration-time
      // surface): merged in registration order, later features win, then
      // registered through ctx.mcp.transform. Counted from the merged
      // registrations before touching the host editor, like agents above.
      const mcpDefMap = new Map<string, Record<string, unknown>>()
      for (const reg of composed.registrations.values()) {
        for (const [n, d] of Object.entries(asRecord(reg.mcps))) {
          const rec = asRecord(d)
          if (Object.keys(rec).length > 0) mcpDefMap.set(n, rec)
        }
      }
      const mcpDefs: Array<[string, Record<string, unknown>]> = [...mcpDefMap.entries()]
      const mcpCount = mcpDefs.length
      await tryRegisterMcpDefs(ctx.mcp, mcpDefs)
      // ---- V2 session hook bridge (best-effort; see header for semantics) ----
      const hookDisposers: Array<() => void | Promise<void>> = []
      const bridgedHookNames: string[] = []
      const sessionHook = ctx.session?.hook
      const registerBridgedHook = async (
        name: V2SessionHookName,
        cb: (input: Record<string, unknown>) => Promise<void>,
      ): Promise<void> => {
        if (typeof sessionHook !== "function") return
        try {
          const reg = await sessionHook(name, cb)
          bridgedHookNames.push(name)
          const dispose = reg && typeof reg === "object" ? (reg as V2SessionHookRegistration).dispose : undefined
          if (typeof dispose === "function") {
            hookDisposers.push(async () => { await dispose.call(reg as V2SessionHookRegistration) })
          }
        } catch { /* hook registration unavailable on this host build */ }
      }

      const promptHandlers = handlersForSlot(composed.registrations, "prompt.admission")
      if (promptHandlers.length > 0) {
        await registerBridgedHook("prompt", async (input) => {
          if (process.env.OMO_PORT_DEBUG === "1") process.stderr.write(`[omo-hook] prompt hook fired keys=${Object.keys(input).join(",")} sessionID=${String(input["sessionID"] ?? "-")} promptType=${typeof input["prompt"]}\n`)
          const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : ""
          const promptRec = asRecord(input["prompt"])
          const originalText = typeof promptRec["text"] === "string" ? promptRec["text"] : ""
          const parts: unknown[] = [{ type: "text", text: originalText }]
          const outputV1: Record<string, unknown> = { message: { role: "user", parts }, parts }
          const inputV1: Record<string, unknown> = { sessionID }
          if (typeof input["messageID"] === "string") inputV1["messageID"] = input["messageID"]
          if (typeof input["agent"] === "string") inputV1["agent"] = input["agent"]
          for (const handler of promptHandlers) {
            try {
              const before = [textsOfParts(promptPartsOf(outputV1))]
              await handler(inputV1, outputV1)
              for (const delta of appendedDeltaTexts(before, [promptPartsOf(outputV1)])) {
                const current = typeof promptRec["text"] === "string" ? promptRec["text"] : ""
                promptRec["text"] = current.length === 0 ? delta : current.endsWith("\n") ? `${current}${delta}` : `${current}\n${delta}`
              }
            } catch { /* one handler failing must not block the remaining handlers */ }
          }
        })
      }

      const rawMessagesHandlers = handlersForSlot(composed.registrations, "request.context.rawMessages")
      const contextHandlers = handlersForSlot(composed.registrations, "request.context.messages")
      const systemHandlers = handlersForSlot(composed.registrations, "request.context.system")
      const paramsHandlers = handlersForSlot(composed.registrations, "request.context.params")
      // Typed context delivery (@opencode/plugin 2.5.1): the ModelHooks
      // callback returns Promise<void>|void (dist/promise/registration.d.ts),
      // so the host consumes the SAME input object after the callback and
      // ignores any return value; SessionContext (dist/promise/session.d.ts)
      // carries mutable system:Array<SystemPart> ({type:"text",text}) and
      // messages:Array<role+content> fields. Deltas are therefore written
      // into input in place and verified by read-back, in channel order:
      // system push, system-field reassignment, a new system-role message,
      // a text part on the last message. Texts no channel accepts are
      // buffered per session and retried on the next context invocation
      // (cleared on compaction) instead of vanishing after a handler has
      // already drained/consumed them.
      const pendingContextTexts = new Map<string, string[]>()
      const PENDING_CONTEXT_TEXT_CAP = 16
      const PENDING_CONTEXT_CHAR_CAP = 32000
      const logContextDelivery = (msg: string, meta: Record<string, unknown>) => {
        try { composerDeps.logger?.(`v2 context delivery: ${msg}`, meta) } catch { /* logger unavailable */ }
      }
      const deliverTextToContext = (input: Record<string, unknown>, text: string): boolean => {
        try {
          const sys = input["system"]
          if (Array.isArray(sys)) {
            const part = { type: "text", text }
            ;(sys as unknown[]).push(part)
            if ((sys as unknown[])[(sys as unknown[]).length - 1] === part) return true
          }
        } catch { /* fall through to reassignment */ }
        try {
          const sys = input["system"]
          const base = Array.isArray(sys) ? (sys as unknown[]) : []
          const part = { type: "text", text }
          input["system"] = [...base, part]
          const now = input["system"]
          if (Array.isArray(now) && (now as unknown[])[(now as unknown[]).length - 1] === part) return true
        } catch { /* fall through to messages */ }
        try {
          const msgs = input["messages"]
          if (Array.isArray(msgs)) {
            const msg = { role: "system", content: [{ type: "text", text }] }
            ;(msgs as unknown[]).push(msg)
            if ((msgs as unknown[])[(msgs as unknown[]).length - 1] === msg) return true
          }
        } catch { /* fall through to last-message append */ }
        try {
          const msgs = input["messages"]
          if (Array.isArray(msgs) && msgs.length > 0) {
            const last = msgs[msgs.length - 1]
            if (last && typeof last === "object" && !Array.isArray(last)) {
              const content = (last as Record<string, unknown>)["content"]
              if (Array.isArray(content)) {
                const part = { type: "text", text }
                ;(content as unknown[]).push(part)
                if ((content as unknown[])[(content as unknown[]).length - 1] === part) return true
              }
            }
          }
        } catch { /* no channel accepted the text */ }
        return false
      }
      const deliverTextsToContext = (input: Record<string, unknown>, texts: string[]): string[] => {
        const undelivered: string[] = []
        for (const text of texts) {
          if (!deliverTextToContext(input, text)) undelivered.push(text)
        }
        return undelivered
      }
      const bufferContextTexts = (sessionID: string | undefined, texts: string[]): void => {
        if (texts.length === 0) return
        if (!sessionID) {
          logContextDelivery("dropping undeliverable context texts (no sessionID to retry under)", { texts: texts.length, chars: texts.reduce((n, t) => n + t.length, 0) })
          return
        }
        const held = pendingContextTexts.get(sessionID) ?? []
        held.push(...texts)
        let chars = held.reduce((n, t) => n + t.length, 0)
        while (held.length > PENDING_CONTEXT_TEXT_CAP || chars > PENDING_CONTEXT_CHAR_CAP) {
          const dropped = held.shift()!
          chars -= dropped.length
          logContextDelivery("dropping buffered context text over retry cap", { sessionID, chars: dropped.length })
        }
        pendingContextTexts.set(sessionID, held)
        logContextDelivery("buffered context texts for next-request retry (no writable host channel)", { sessionID, texts: texts.length, buffered: held.length })
      }
      if (rawMessagesHandlers.length > 0 || contextHandlers.length > 0 || systemHandlers.length > 0 || paramsHandlers.length > 0) {
        await registerBridgedHook("context", async (input) => {
          const sessionID = typeof input["sessionID"] === "string" && input["sessionID"].length > 0 ? input["sessionID"] : undefined
          // request.context.rawMessages handlers FIRST, on the real host
          // input (see header): raw.messages aliases input.messages, so
          // prepends/appends land directly in the host-consumed array.
          // outputV1 is built below AFTER this loop from the possibly
          // mutated input.messages, making raw content the delta base
          // for the messages slot. A throw is caught and logged; the
          // remaining slots still run (and mutations made before the
          // throw stay, since they already landed in the raw array).
          if (rawMessagesHandlers.length > 0) {
            const seedRawMessages = (): unknown[] => {
              const current = input["messages"]
              if (Array.isArray(current)) return current as unknown[]
              const created: unknown[] = []
              try { input["messages"] = created } catch { /* host input record is read-only; raw still carries the created array */ }
              return created
            }
            const raw: Record<string, unknown> = { messages: seedRawMessages() }
            for (const handler of rawMessagesHandlers) {
              // Refresh from the host input so a previous handler that
              // reassigned input.messages directly is seen by the next.
              const current = input["messages"]
              if (Array.isArray(current)) raw["messages"] = current
              try {
                await handler(input, raw)
              } catch (e) {
                logContextDelivery("rawMessages handler threw; continuing with the remaining context slots", { sessionID: sessionID ?? "", error: e instanceof Error ? e.message : String(e) })
              }
              // Sync a wholesale raw.messages reassignment back into the
              // host-consumed input; in-place mutations already share
              // the array reference and need no write-back.
              if (Array.isArray(raw["messages"]) && raw["messages"] !== input["messages"]) {
                try { input["messages"] = raw["messages"] } catch { /* host input record is read-only */ }
              }
            }
          }
          if (sessionID) {
            const buffered = pendingContextTexts.get(sessionID)
            if (buffered && buffered.length > 0) {
              const undelivered = deliverTextsToContext(input, buffered)
              if (undelivered.length === 0) pendingContextTexts.delete(sessionID)
              else pendingContextTexts.set(sessionID, undelivered)
            }
          }
          const rawMessages = Array.isArray(input["messages"]) ? (input["messages"] as unknown[]) : []
          const outputV1: Record<string, unknown> = {
            messages: rawMessages.map((m) => ({ parts: v1PartsForMessage(m) })),
          }
          const partsNow = (): unknown[][] => {
            const ms = outputV1["messages"]
            return Array.isArray(ms) ? ms.map((m) => { const p = asRecord(m)["parts"]; return Array.isArray(p) ? p : [] }) : []
          }
          for (const handler of contextHandlers) {
            const before = partsNow().map(textsOfParts)
            try {
              await handler(input, outputV1)
            } catch (e) {
              logContextDelivery("messages handler threw; folding parts appended before the throw", { sessionID: sessionID ?? "", error: e instanceof Error ? e.message : String(e) })
              /* one handler failing must not block the remaining handlers */
            }
            // Fold deltas even when the handler threw after appending (for
            // example a storage write after its appendTextPart call):
            // parts already present in outputV1 are deliverable now.
            try {
              const deltas = appendedDeltaTexts(before, partsNow())
              if (deltas.length > 0) bufferContextTexts(sessionID, deliverTextsToContext(input, deltas))
            } catch (e) {
              logContextDelivery("failed to fold messages-handler deltas", { sessionID: sessionID ?? "", error: e instanceof Error ? e.message : String(e) })
            }
          }
          // request.context.system handlers (rules-injector): seeded from the
          // current input.system texts (including any messages-slot appends
          // above); newly appended strings fold back as text parts.
          if (systemHandlers.length > 0) {
            const seededTexts: string[] = []
            const rawSeeded = input["system"]
            if (Array.isArray(rawSeeded)) {
              for (const p of rawSeeded) {
                const t = partText(p)
                if (t) seededTexts.push(t)
              }
            }
            let sysStrings: unknown[] = [...seededTexts]
            const outputSys: Record<string, unknown> = { system: sysStrings }
            for (const handler of systemHandlers) {
              const beforeTexts = sysStrings
                .map((p) => (typeof p === "string" ? p : partText(p)))
                .filter((t): t is string => typeof t === "string" && t.length > 0)
              try {
                await handler(input, outputSys)
              } catch (e) {
                logContextDelivery("system handler threw; folding strings appended before the throw", { sessionID: sessionID ?? "", error: e instanceof Error ? e.message : String(e) })
                /* one handler failing must not block the remaining handlers */
              }
              try {
                const currentRaw = outputSys["system"]
                const current: unknown[] = Array.isArray(currentRaw) ? currentRaw : []
                sysStrings = current
                outputSys["system"] = current
                const appended = appendedSystemStrings(beforeTexts, current)
                if (appended.length > 0) bufferContextTexts(sessionID, deliverTextsToContext(input, appended))
              } catch (e) {
                logContextDelivery("failed to fold system-handler appends", { sessionID: sessionID ?? "", error: e instanceof Error ? e.message : String(e) })
              }
            }
          }
          // request.context.params handlers: seeded with a shallow copy of
          // input.options; mutations merge back into the original record.
          if (paramsHandlers.length > 0) {
            const optionsTarget = isRecordValue(input["options"]) ? (input["options"] as Record<string, unknown>) : undefined
            const outputParams: Record<string, unknown> = { options: optionsTarget ? { ...optionsTarget } : {} }
            for (const handler of paramsHandlers) {
              try {
                await handler(input, outputParams)
                const mutated = isRecordValue(outputParams["options"]) ? outputParams["options"] : {}
                if (optionsTarget) {
                  mergeRecordBack(optionsTarget, mutated)
                } else {
                  try { input["options"] = { ...mutated } } catch { /* host input record is read-only */ }
                }
              } catch { /* one handler failing must not block the remaining handlers */ }
            }
          }
        })
      }

      const compactionHandlers = handlersForSlot(composed.registrations, "session.compacting")
      if (compactionHandlers.length > 0) {
        await registerBridgedHook("compaction", async (input) => {
          if (typeof input["sessionID"] === "string") pendingContextTexts.delete(input["sessionID"])
          // One shared output across handlers: context texts mutations from
          // earlier handlers are visible to later ones, and the accumulated
          // texts fold into pending context for the next request.
          const compactionOutput: Record<string, unknown> = { context: [] }
          for (const handler of compactionHandlers) {
            try {
              await handler(input, compactionOutput)
            } catch { /* one handler failing must not block the remaining handlers */ }
          }
          const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : ""
          const ctxTexts = Array.isArray(compactionOutput["context"]) ? compactionOutput["context"] : []
          if (sessionID && ctxTexts.length > 0) {
            const held = pendingContextTexts.get(sessionID) ?? []
            for (const text of ctxTexts) {
              if (typeof text === "string" && text !== "") held.push(text)
            }
            pendingContextTexts.set(sessionID, held)
          }
        })
      }

      // ---- V2 tool hook bridge (best-effort registration; see header) ----
      // ONE host registration per slot regardless of handler count; the
      // slot name (not the V2 hook name) is what the announce count lists.
      const toolHookFn = ctx.tool?.hook
      const registerToolHook = async (
        slotName: string,
        name: V2ToolHookName,
        cb: (input: Record<string, unknown>, ...rest: unknown[]) => Promise<void>,
      ): Promise<void> => {
        if (typeof toolHookFn !== "function") return
        try {
          const reg = await toolHookFn(name, cb)
          bridgedHookNames.push(slotName)
          const dispose = reg && typeof reg === "object" ? (reg as V2ToolHookRegistration).dispose : undefined
          if (typeof dispose === "function") {
            hookDisposers.push(async () => { await dispose.call(reg as V2ToolHookRegistration) })
          }
        } catch { /* hook registration unavailable on this host build */ }
      }

      const toolInputV1 = (input: Record<string, unknown>, argsRec: Record<string, unknown>): Record<string, unknown> => {
        const inputV1: Record<string, unknown> = {
          tool: typeof input["tool"] === "string" ? input["tool"] : "",
          sessionID: typeof input["sessionID"] === "string" ? input["sessionID"] : "",
          agent: typeof input["agent"] === "string" ? input["agent"] : undefined,
          args: argsRec,
        }
        if (typeof input["messageID"] === "string") inputV1["messageID"] = input["messageID"]
        if (typeof input["id"] === "string") {
          inputV1["id"] = input["id"]
          inputV1["callID"] = input["id"]
        }
        return inputV1
      }

      if (toolBeforeHandlers.length > 0) {
        await registerToolHook("tool.before", "execute.before", async (input) => {
          const argsRec = asRecord(input["input"] ?? input["args"])
          const inputV1 = toolInputV1(input, argsRec)
          const outputV1: Record<string, unknown> = { args: argsRec }
          for (const handler of toolBeforeHandlers) {
            // NOT caught: a guard throw blocks the tool call and stops the
            // chain, so later handlers never run for a blocked call.
            await handler(inputV1, outputV1)
            const currentArgs = outputV1["args"]
            if (currentArgs !== undefined && currentArgs !== argsRec) {
              try { input["input"] = currentArgs } catch { /* host input record is read-only */ }
              inputV1["args"] = currentArgs
            }
          }
        })
      }

      if (toolAfterHandlers.length > 0) {
        await registerToolHook("tool.after", "execute.after", async (input, ...rest) => {
          const argsRec = asRecord(input["input"] ?? input["args"])
          const second = rest[0]
          const secondResult = second && typeof second === "object" && !Array.isArray(second) && "output" in (second as Record<string, unknown>)
            ? (second as Record<string, unknown>)["output"]
            : second
          const result = input["output"] ?? input["result"] ?? input["content"] ?? secondResult
          const inputV1 = toolInputV1(input, argsRec)
          const outputV1: Record<string, unknown> = { output: result, args: argsRec }
          if ("status" in input) outputV1["status"] = input["status"]
          if ("error" in input) outputV1["error"] = input["error"]
          for (const handler of toolAfterHandlers) {
            try {
              await handler(inputV1, outputV1)
            } catch { /* best-effort: one handler failing must not block the rest */ }
          }
        })
      }

      // ---- V2 event bridge (ctx.event.subscribe, background iteration) ----
      const eventHandlers = handlersForSlot(composed.registrations, "event")
      if (eventHandlers.length > 0) {
        const eventDomain = asRecord(ctx.event ?? (ctx as Record<string, unknown>)["events"])
        const subscribeFn = eventDomain["subscribe"]
        if (typeof subscribeFn === "function") {
          const controller = new AbortController()
          let iteratorRef: AsyncIterator<unknown> | undefined
          let debugEventCount = 0
          const forwardEvent = async (raw: unknown): Promise<void> => {
            const inner = asRecord(asRecord(raw)["event"])
            const eventPayload: unknown = typeof inner["type"] === "string" || "properties" in inner ? inner : raw
            // V2 native shape carries the payload under `data`
            // ({type:"session.idle", data:{sessionID}}); V1 slot consumers
            // read `properties` (goal idle resume, fallback session.error).
            // Alias data as properties only when properties is absent, so
            // V1-shaped events pass through byte-identical and no original
            // field is dropped for other consumers.
            const payloadRec = asRecord(eventPayload)
            const dataRec = isRecordValue(payloadRec["data"]) ? payloadRec["data"] : undefined
            const normalized: unknown = dataRec && !isRecordValue(payloadRec["properties"])
              ? { ...payloadRec, properties: dataRec }
              : eventPayload
            if (process.env.OMO_PORT_DEBUG === "1" && debugEventCount < 300) {
              debugEventCount += 1
              const propsRec = isRecordValue(payloadRec["properties"]) ? payloadRec["properties"] : undefined
              try {
                process.stderr.write(`[omo-event] type=${String(payloadRec["type"] ?? "-")} keys=${Object.keys(payloadRec).join(",")} rawKeys=${Object.keys(asRecord(raw)).join(",")} sessionID=${String(payloadRec["sessionID"] ?? propsRec?.["sessionID"] ?? dataRec?.["sessionID"] ?? "-")}\n`)
              } catch { /* stderr unavailable */ }
            }
            // Drive the PromptGate active set from host events: step start
            // marks active, idle/deleted clear it. Admission and fork
            // dedupe in hermes-agent-loop read this via ctx.injector.
            const gateEventType = typeof payloadRec["type"] === "string" ? payloadRec["type"] : ""
            const gatePropsRec: Record<string, unknown> = isRecordValue(payloadRec["properties"]) ? payloadRec["properties"] : (dataRec ?? {})
            const gateSessionID =
              (typeof payloadRec["sessionID"] === "string" ? payloadRec["sessionID"] : undefined) ??
              (typeof gatePropsRec["sessionID"] === "string" ? (gatePropsRec["sessionID"] as string) : undefined)
            if (gateSessionID) {
              if (gateEventType === "session.idle" || gateEventType === "session.deleted") {
                hermesPromptGate.setActive(gateSessionID, false)
              } else if (gateEventType === "session.step.started") {
                hermesPromptGate.setActive(gateSessionID, true)
              } else if (gateEventType === "session.status") {
                const statusRec = asRecord(gatePropsRec["status"])
                if (statusRec["type"] === "busy") hermesPromptGate.setActive(gateSessionID, true)
                else if (statusRec["type"] === "idle") hermesPromptGate.setActive(gateSessionID, false)
              }
            }
            for (const handler of eventHandlers) {
              try {
                await handler({ event: normalized }, {})
              } catch { /* one handler failing must not block the rest */ }
            }
          }
          try {
            const iterable = await (subscribeFn as (a: { signal: AbortSignal }) => unknown).call(eventDomain, { signal: controller.signal })
            if (iterable && typeof iterable === "object") {
              bridgedHookNames.push("event")
              const iterableRec = iterable as Record<symbol, unknown>
              // Background loop: never awaited in setup. Errors are contained
              // inside; teardown relies on abort() plus iterator return.
              void (async (): Promise<void> => {
                try {
                  const asyncIterFn = iterableRec[Symbol.asyncIterator]
                  if (typeof asyncIterFn === "function") {
                    const iterator = (asyncIterFn as (this: unknown) => AsyncIterator<unknown>).call(iterable)
                    iteratorRef = iterator
                    for (;;) {
                      if (controller.signal.aborted) break
                      const step = await iterator.next()
                      if (step.done) break
                      await forwardEvent(step.value)
                    }
                  } else if (typeof iterableRec[Symbol.iterator] === "function") {
                    for (const value of iterable as Iterable<unknown>) {
                      if (controller.signal.aborted) break
                      await forwardEvent(value)
                    }
                  }
                } catch { /* subscription errors are contained */ }
              })()
            }
          } catch { /* event subscription unavailable on this host build */ }
          hookDisposers.push(async () => {
            try { controller.abort() } catch { /* abort already fired */ }
            try { await iteratorRef?.return?.() } catch { /* iterator already settled */ }
            // The background loop is deliberately not awaited here: an
            // iterable that ignores the signal must not hang cleanup.
          })
        }
        // experimental.idle fold-in (see header): synthesize session.idle
        // for the same event handlers. Not pushed to bridgedHookNames:
        // it is alternate delivery for the already-counted "event" bridge.
        if (typeof sessionHook === "function") {
          try {
            const idleReg = await sessionHook("experimental.idle", async (input) => {
              const sessionID = typeof input["sessionID"] === "string" ? input["sessionID"] : ""
              if (!sessionID) return
              const background = Array.isArray(input["background"]) ? input["background"] : []
              const ownBackground = background.filter((entry) => isRecordValue(entry) && entry["sessionID"] === sessionID)
              if (process.env.OMO_PORT_DEBUG === "1") {
                try { process.stderr.write(`[omo-event] experimental.idle sessionID=${sessionID} ownBackground=${ownBackground.length}\n`) } catch { /* stderr unavailable */ }
              }
              // Documented wait pattern: while this session's own shell or
              // subagent work is pending, return without dispatching; the
              // hook runs again when that work finishes and wakes it.
              if (ownBackground.length > 0) return
              hermesPromptGate.setActive(sessionID, false)
              const idleEvent = { type: "session.idle", sessionID, properties: { sessionID }, data: { sessionID } }
              for (const handler of eventHandlers) {
                try {
                  await handler({ event: idleEvent }, {})
                } catch { /* one handler failing must not block the rest */ }
              }
            })
            const idleDispose = idleReg && typeof idleReg === "object" ? (idleReg as V2SessionHookRegistration).dispose : undefined
            if (typeof idleDispose === "function") {
              hookDisposers.push(async () => { await idleDispose.call(idleReg as V2SessionHookRegistration) })
            }
          } catch { /* experimental.idle hook unavailable on this host build */ }
        }
      }

      // ---- V2 http.request bridge (request.headers slot) ----
      const headerHandlers = handlersForSlot(composed.registrations, "request.headers")
      if (headerHandlers.length > 0) {
        await registerBridgedHook("http.request", async (input) => {
          const rawHeaders = input["headers"]
          const plainTarget: Record<string, unknown> | undefined =
            isRecordValue(rawHeaders) && !isHeadersLike(rawHeaders) ? rawHeaders : undefined
          let headersTarget: unknown = plainTarget ?? rawHeaders
          if (headersTarget === undefined || headersTarget === null) {
            const req = input["request"]
            if (req && typeof req === "object") headersTarget = asRecord(req)["headers"]
          }
          const seeded = headersToPlain(headersTarget) ?? {}
          const outputH: Record<string, unknown> = { headers: { ...seeded } }
          for (const handler of headerHandlers) {
            try {
              await handler(input, outputH)
            } catch { /* one handler failing must not block the remaining handlers */ }
            const mutated = headersToPlain(outputH["headers"])
            if (!mutated) continue
            try {
              if (isRecordValue(headersTarget)) {
                mergeHeadersBack(headersTarget, mutated)
              } else {
                try { input["headers"] = { ...mutated } } catch { /* host input record is read-only */ }
              }
            } catch {
              // Last resort for an immutable carrier: rebuild the Request
              // with the mutated headers when the host record allows it.
              try {
                const req = input["request"]
                if (req && typeof req === "object" && typeof (req as Record<string, unknown>)["url"] === "string" && typeof Request !== "undefined") {
                  input["request"] = new Request(req as Request, { headers: mutated })
                }
              } catch { /* headers carrier is read-only; drop the merge */ }
            }
          }
        })
      }

      // Skills via V2 skill editor (Skill.Info {id,name,description,path,content}).
      // Counted from the registration up front: host transform callbacks may
      // run after setup returns, so counting inside the callback reads 0.
      const skillEntriesPre = asRecord(composed.registrations.get("skills-runtime")?.skills)
      let skillCount = Object.values(skillEntriesPre).filter((raw) => typeof asRecord(raw)["body"] === "string" && (asRecord(raw)["body"] as string).length > 0).length
      try {
        if (ctx.skill && typeof ctx.skill.transform === "function") {
          const skillReg = composed.registrations.get("skills-runtime")
          const entries = asRecord(skillReg?.skills)
          await ctx.skill.transform((editor) => {
            for (const [name, raw] of Object.entries(entries)) {
              const def = asRecord(raw)
              const body = typeof def["body"] === "string" ? def["body"] : ""
              if (!body) continue
              const dir = typeof def["dir"] === "string" ? def["dir"] : ""
              const descMatch = /^description:\s*(.+)$/m.exec(body)
              editor.add({
                id: name, name,
                ...(descMatch ? { description: descMatch[1]!.trim().slice(0, 300) } : {}),
                path: dir, content: body,
              })
            }
          })
        }
      } catch { /* skill editor unavailable on this host build */ }
      announce(`v2 setup registered ${toolNames.length} tools, ${agentCount} agents, ${commandCount} commands, ${mcpCount} mcps, ${skillCount} skills, ${bridgedHookNames.length} bridged hooks (${bridgedHookNames.join(",") || "none"}); failures=${composed.failures.length}`)
      return async () => {
        for (const d of [...hookDisposers].reverse()) {
          try { await d() } catch { /* one failing dispose must not block the rest */ }
        }
        await composed.dispose()
      }
    },
  }
}
