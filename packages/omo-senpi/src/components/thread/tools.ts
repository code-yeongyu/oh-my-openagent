import { registeredThreadSchema } from "./contracts/aliases"
import type { StartupDeferralHost } from "../../extension/startup-deferral"
import { type Static } from "typebox"
import {
  parseThreadParams,
  threadToolParamSchemas,
  type ThreadCreateInput,
  type ThreadSendInput,
  type ThreadToolName,
  type ThreadToolAnswer,
  type ThreadToolResult,
} from "./contracts"
import { THREAD_FAMILY_PROMPT_GUIDELINES } from "./metadata"
import { type DeliveryEnvelopeMarks } from "./sdk-send"
import { accountDevices } from "./address/account"
import { withThreadRenderers } from "./tools/render"
import { CANCELLED_BEFORE_START } from "./control/receipts"
import { registerExtensionTools, type ExtensionToolHost } from "./tools/extension-tools"
import { originateSubsessionNotice, type SubsessionNoticeDeps } from "./subsession-notice"
import { createMonitorTargetResolver, installMonitorTargetResolution } from "./tools/monitor-target"
import { type ThreadToolSurfaceOptions } from "./tools/ports"
import { metadata, output, type AnyTool } from "./tools/internals"
import type { CallOptions, OmoFailure } from "../omo-sdk/contract"
import { lazyThreadSession, sessionPermission } from "../omo-sdk/session-entry"
import { threadToolFailureOf } from "../omo-sdk/root/thread-failures"
import { omoDevices, omoHarnesses } from "./remote/lazy-ops"
export type { ThreadTranscriptEntry } from "./reader"
export type { ThreadHost, ThreadHostSession, ThreadToolSurfaceOptions } from "./tools/ports"
export { UNKNOWN_CALLER } from "./tools/ports"
export { RECEIPT_RECOVERY_MAX_KEYS } from "./control/receipts"

export function createThreadTools(options: ThreadToolSurfaceOptions): readonly AnyTool[] {
  return buildThreadTools(options).tools
}
export type ThreadSendAs = (callerId: string, args: ThreadSendInput) => Promise<ThreadToolResult>

function buildThreadTools(options: ThreadToolSurfaceOptions) {
  const session = lazyThreadSession(options)
  const bind = async (id: string, callerId: string, envelope?: DeliveryEnvelopeMarks) =>
    (await session.get()).forTool({ id, callerId, envelope })
  const idOf = (ectx: unknown) =>
    (ectx as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager?.getSessionId?.() ??
    options.callerSessionId()
  type SessionSdk = Awaited<ReturnType<typeof bind>>
  function tool<N extends ThreadToolName>(
    name: N,
    call: (
      sdk: SessionSdk,
      value: Static<(typeof threadToolParamSchemas)[N]>,
      opts: CallOptions,
    ) => Promise<ThreadToolResult | OmoFailure>,
  ): AnyTool {
    return withThreadRenderers({
      ...metadata(name),
      parameters: registeredThreadSchema(name, threadToolParamSchemas[name]),
      ...(name === "thread_create" ? { promptGuidelines: [THREAD_FAMILY_PROMPT_GUIDELINES] } : {}),
      permissionParser: sessionPermission(name, options),
      execute: async (id: string, args: unknown, signal, _update, ectx) => {
        if (signal?.aborted) return output(CANCELLED_BEFORE_START)
        const parsed = parseThreadParams(threadToolParamSchemas[name], args, { tool: name })
        if (parsed.kind === "error") return output(parsed)
        const answer = await call(
          await bind(id, idOf(ectx)),
          parsed.value as Static<(typeof threadToolParamSchemas)[N]>,
          signal === undefined ? {} : { signal },
        )
        return output(projectThreadAnswer(answer))
      },
    })
  }
  const tools = [
    tool("thread_create", (sdk, v, o) =>
      v.resume ? sdk.resume(v as ThreadCreateInput & { thread: string }, o) : sdk.create(v, o),
    ),
    tool("thread_list", (sdk, v, o) => sdk.list(v, o)),
    tool("thread_read", (sdk, { delivery_id, ...input }, o) =>
      sdk.read(
        delivery_id === undefined
          ? input
          : { thread: input.thread, delivery_id, all_scope: input.all_scope, deadline_ms: input.deadline_ms },
        o,
      ),
    ),
    tool("thread_send", (sdk, v, o) => sdk.send(v, o)),
    tool("thread_interrupt", (sdk, v, o) => sdk.interrupt(v, o)),
    tool("thread_restart", (sdk, v, o) => sdk.restart(v, o)),
    tool("thread_retract", (sdk, v, o) => sdk.retract(v, o)),
    tool("thread_close", (sdk, v, o) => sdk.close(v, o)),
    tool("thread_handoff", (sdk, v, o) => sdk.handoff(v, o)),
    tool("thread_rename", (sdk, v, o) => sdk.rename(v, o)),
    tool("thread_set_model", (sdk, v, o) => sdk.setModel(v, o)),
    tool("thread_set_reasoning", (sdk, v, o) => sdk.setReasoning(v, o)),
    tool("thread_archive", (sdk, v, o) => sdk.archive(v, o)),
    harnessesTool(options),
    devicesTool(options),
  ]
  const sendFrom = async (caller: string, args: ThreadSendInput, id: string, envelope?: DeliveryEnvelopeMarks) =>
    projectThreadAnswer(await (await bind(id, caller, envelope)).send(args, {}))
  const sendAs: ThreadSendAs = (caller, args) => sendFrom(caller, args, `send-as:${args.idempotency_key ?? caller}`)
  const notices: SubsessionNoticeDeps = {
    store: options.store,
    thisDevice: async () =>
      options.remote === undefined ? "" : ((await accountDevices(options.remote.client)).here ?? ""),
    send: async (notice) => {
      const args: ThreadSendInput = {
        thread: notice.address,
        message: notice.text,
        delivery: "follow_up",
        idempotency_key: notice.idempotency_key,
      }
      const result = await sendFrom(notice.from, args, `notice:${notice.idempotency_key}`, { notice: notice.notice })
      if (result.kind === "error") throw new Error(`${result.error.code}: ${result.error.message}`)
    },
  }

  return { tools, sendAs, notices, dispose: session.dispose }
}

/**
 * FAP `harnesses` (#15871): a read of this device's own host that changes nothing. It answers from the host directly, as
 * the original tool did; the SDK root's `threads.harnesses` serves the same body to a person or a script.
 */
function harnessesTool(options: ThreadToolSurfaceOptions): AnyTool {
  return withThreadRenderers({
    ...metadata("harnesses"),
    parameters: registeredThreadSchema("harnesses", threadToolParamSchemas.harnesses),
    permissionParser: sessionPermission("harnesses", options),
    execute: async (_id: string, args: unknown, signal) => {
      if (signal?.aborted) return output(CANCELLED_BEFORE_START)
      const parsed = parseThreadParams(threadToolParamSchemas.harnesses, args, { tool: "harnesses" })
      if (parsed.kind === "error") return output(parsed)
      return output(await omoHarnesses(options.host))
    },
  })
}

/**
 * FAP `devices` (#15871): this device and the account's other devices by name, over the account relay; a read that
 * changes nothing. Its body loads with the thread client sidecar (`remote/lazy-ops.ts`), as the original placed it.
 */
function devicesTool(options: ThreadToolSurfaceOptions): AnyTool {
  return withThreadRenderers({
    ...metadata("devices"),
    parameters: registeredThreadSchema("devices", threadToolParamSchemas.devices),
    permissionParser: sessionPermission("devices", options),
    execute: async (_id: string, args: unknown, signal) => {
      if (signal?.aborted) return output(CANCELLED_BEFORE_START)
      const parsed = parseThreadParams(threadToolParamSchemas.devices, args, { tool: "devices" })
      if (parsed.kind === "error") return output(parsed)
      return output(await omoDevices(options.remote))
    },
  })
}

function projectThreadAnswer(answer: ThreadToolResult | OmoFailure): ThreadToolResult {
  return answer.kind === "error" ? { kind: "error", error: threadToolFailureOf(answer as OmoFailure) } : answer
}

/**
 * Registers the eleven tools, and with `pi.on` the store extensions' session tools at each `session_start`
 * (`tools/extension-tools.ts`), after first paint in a terminal whose host can `defer`;
 * `dispose` (shutdown) drops the receipt-recovery keys.
 */
export function registerThreadTools(
  pi: ExtensionToolHost,
  options: ThreadToolSurfaceOptions,
  log: (line: string) => void = () => undefined,
  defer?: StartupDeferralHost["deferStartupWork"],
): { readonly sendAs: ThreadSendAs; readonly notices: SubsessionNoticeDeps; readonly dispose: () => void } {
  const built = buildThreadTools(options)
  // Thread tools run on the loop side of a split session (engine `ToolDefinition.runs`).
  for (const tool of built.tools) pi.registerTool({ ...tool, runs: "brain" })
  if (pi.on !== undefined) {
    const host = pi as ExtensionToolHost & Required<Pick<ExtensionToolHost, "on">>
    registerExtensionTools(host, options, log, (outside) => originateSubsessionNotice(built.notices, outside), defer)
    installMonitorTargetResolution(host, createMonitorTargetResolver(options), options.callerSessionId)
  }
  return { sendAs: built.sendAs, notices: built.notices, dispose: built.dispose }
}
