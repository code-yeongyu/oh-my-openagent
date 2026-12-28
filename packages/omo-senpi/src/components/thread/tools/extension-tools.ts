import type { SessionOps } from "../../omo-sdk/contract/results/authority"
import { lazyThreadSession } from "../../omo-sdk/session-entry"
import type { OmoSdkRoot } from "../../omo-sdk/contract"
import { storeRefusal } from "../../omo-sdk/root/extension-codes"
import { createLazyValue, type LazyValue, type StartupDeferralHost } from "../../../extension/startup-deferral"
/**
 * The session tools of store extensions: one tool per session-callable op
 * declared in the store (`extension_registrations`), named `ext_<extension>_<toolName>`. A tool resolves the
 * engine's caller (`ectx.sessionManager.getSessionId()`) to its durable id through the address book
 * and calls the op through the store's session channel, which stamps that caller into the op's args
 * inside the op's transaction. There is never an argument fallback for the caller.
 */

import type { AgentToolResult } from "@code-yeongyu/senpi"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"

import { errorReason } from "../error-reason"
import type { StoreExtensionResult } from "../gateway/store"
import type { OutsideSend } from "../subsession-notice"
import type { AnyTool } from "./internals"
import type { ThreadToolSurfaceOptions } from "./ports"

type ExtensionCallResult = StoreExtensionResult<unknown>
type ExtensionToolOutput = AgentToolResult<{ readonly result: ExtensionCallResult }>
/** Tells an outbound op's committed send up the caller's openers; injected so this adapter does not reach the gateway. */
type OriginateNotice = (outside: OutsideSend) => Promise<void>

function runtimeIdOf(options: ThreadToolSurfaceOptions, ectx: unknown): string {
  return (
    (ectx as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager?.getSessionId?.() ??
    options.callerSessionId()
  )
}

function output(result: ExtensionCallResult): ExtensionToolOutput {
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    details: { result },
    ...(result.kind === "ok" ? {} : { isError: true }),
  }
}

/** The outside send an outbound op answered with (`{ delivery_id, destination }`), or none when it answered otherwise. */
function outsideSendOf(result: ExtensionCallResult, child: string): OutsideSend | undefined {
  if (result.kind !== "ok") return undefined
  const value = result.value as { readonly delivery_id?: unknown; readonly destination?: unknown } | null
  if (typeof value?.delivery_id !== "string" || value.delivery_id === "") return undefined
  if (typeof value.destination !== "string") return undefined
  return { delivery_id: value.delivery_id, child, destination: value.destination }
}

type ExtensionSdk = OmoSdkRoot["threads"]["extensions"]
type ListedOp = SessionOps["extensions"][number]["ops"][number]

function extensionTool(name: string, op: ListedOp, bind: (ectx?: unknown) => Promise<ExtensionSdk>): AnyTool {
  return {
    name: op.tool,
    label: op.tool,
    description: op.description,
    parameters: op.parameters,
    runs: "brain",
    execute: async (_id: string, args: unknown, signal: AbortSignal | undefined, _update: unknown, ectx: unknown) => {
      const answer = await (
        await bind(ectx)
      ).sessionCall({ name, op: op.op, args }, signal === undefined ? {} : { signal })
      return output(answer.kind === "ok" ? answer : storeRefusal(answer))
    },
  }
}

export async function buildExtensionTools(
  options: ThreadToolSurfaceOptions,
  originate?: OriginateNotice,
  log: (line: string) => void = () => undefined,
): Promise<AnyTool[]> {
  // The store lists the declared session tools without loading a module. Only a declaration needs the thread client
  // sidecar (the session channel it wraps), so a store with none never loads the 805 kB sidecar at the first paint,
  // at the first input or at a turn: the thread client loads on the first thread or relay use instead.
  if ((await options.store.sessionCallableOps()).length === 0) return []
  const session = lazyThreadSession(options)
  const bind = async (ectx?: unknown) =>
    (await session.get()).forTool({ callerId: runtimeIdOf(options, ectx) }, async (result, caller) => {
      const outside = outsideSendOf(result, caller)
      if (outside !== undefined && originate !== undefined)
        await originate(outside).catch((error: unknown) =>
          log(
            `thread gateway: the sub-session notice of delivery ${escapeForDisplay(outside.delivery_id)} stopped: ${errorReason(error)}`,
          ),
        )
    }).extensions
  const answer = await (await bind()).sessionOps({})
  if (answer.kind === "error") throw new Error(answer.error.message)
  return answer.value.extensions.flatMap((ext) => ext.ops.map((op) => extensionTool(ext.name, op, bind)))
}

export type ExtensionToolHost = {
  registerTool(tool: Record<string, unknown>): void
  on?(
    event: string,
    handler: (event: unknown, ctx?: unknown) => unknown,
    options?: { readonly previewSafe?: boolean },
  ): void
  /** senpi's tool registry for the session (builtins and every extension's tools). */
  getAllTools?(): readonly { readonly name: string }[]
}

/**
 * At each `session_start` registers the declared session tools (none, and no store opened, while no
 * gateway store exists): a declaration made after a session started appears from that session's next
 * start. A tool never replaces one the session already has from elsewhere, and two declarations that
 * compose the same name (rows written past `register()`) register neither: each such name is skipped
 * and logged once per process. A wake hint that could not be written after a committed call is
 * logged once; the connector's backstop covers it.
 *
 * Reading the declarations asks the store (no module load) and loads the thread client sidecar only when one is
 * declared, so a terminal does it after first paint without reading the sidecar in a plain session. A prompt, a turn
 * or a prompt-cache preview that comes first starts the read and waits for it, so every turn has the tools; a read
 * whose session has ended or been replaced registers and logs nothing. Other modes answer clients that may list the
 * tools as soon as the session is open, so they keep waiting at `session_start`.
 */
export function registerExtensionTools(
  pi: ExtensionToolHost & Required<Pick<ExtensionToolHost, "on">>,
  options: ThreadToolSurfaceOptions,
  log: (line: string) => void,
  originate?: OriginateNotice,
  defer?: StartupDeferralHost["deferStartupWork"],
): void {
  options.store.onEvent((event) => {
    if (event.kind === "extension_error" && event.phase === "after_commit")
      log(
        `thread gateway: extension ${event.extension} committed, but an after-commit effect (its wake hint) failed: ${event.error}`,
      )
  })
  const mine = new Set<string>()
  const reported = new Set<string>()
  const skip = (name: string, why: string): void => {
    if (reported.has(name)) return
    reported.add(name)
    log(`thread gateway: extension session tool ${escapeForDisplay(name)} was not registered: ${why}`)
  }
  const register = (tools: readonly AnyTool[]): void => {
    const names = tools.map((tool) => tool.name)
    for (const tool of tools) {
      const { name } = tool
      if (names.indexOf(name) !== names.lastIndexOf(name)) skip(name, "more than one extension declares it")
      else if (!mine.has(name) && pi.getAllTools?.().some((present) => present.name === name))
        skip(name, "the session already has a tool by that name")
      else {
        mine.add(name)
        pi.registerTool({ ...tool })
      }
    }
  }
  let current: LazyValue<Promise<void>> | undefined
  const declaredTools = () => current?.get()
  pi.on("session_start", (_event, ctx) => {
    const read: LazyValue<Promise<void>> = createLazyValue(() =>
      buildExtensionTools(options, originate, log)
        .then(
          (tools) => () => register(tools),
          (error: unknown) => () =>
            log(`thread gateway: extension session tools were not registered: ${errorReason(error)}`),
        )
        .then((report) => {
          if (current === read) report()
        }),
    )
    current = read
    if (defer === undefined || Reflect.get(Object(ctx), "mode") !== "tui") return declaredTools()
    defer("extension session tools", declaredTools)
    return undefined
  })
  if (defer !== undefined) {
    // `input` comes before the turn's system prompt is read; `before_agent_start` covers turns no input started.
    pi.on("input", declaredTools)
    pi.on("before_agent_start", declaredTools, { previewSafe: true })
  }
  pi.on("session_shutdown", () => {
    current = undefined
  })
}
