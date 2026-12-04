import type { SessionOps } from "../../omo-sdk/contract/results/authority"
import { lazyThreadSession } from "../sdk-core/session/lazy"
import type { OmoSdkRoot } from "../../omo-sdk/contract"
import { storeRefusal } from "../../omo-sdk/root/extension-codes"
/**
 * The session tools of store extensions: one tool per session-callable op
 * declared in the store (`extension_registrations`), named `ext_<extension>_<toolName>`. A tool resolves the
 * engine's caller (`ectx.sessionManager.getSessionId()`) to its durable id through the address book
 * and calls the op through the store's session channel, which stamps that caller into the op's args
 * inside the op's transaction. There is never an argument fallback for the caller.
 */
import { recordCreation } from "../control/ledger-ops"
import type { ThreadToolResult } from "../contracts"
import type { ThreadHostView } from "./ports"

/** The persisted thread_create result carries created_by even when a script created the thread. */
export async function recordThreadCreator(
  options: ThreadToolSurfaceOptions,
  view: ThreadHostView,
  runtimeId: string,
  created: ThreadToolResult,
  metadata?: unknown,
): Promise<ThreadToolResult> {
  if (created.kind !== "ok" || !("thread" in created) || typeof created.thread !== "string") return created
  const creator = await recordCreation(options, view, runtimeId, created.thread, metadata)
  return { ...created, created_by: creator === null ? null : { thread: creator } }
}

import type { AgentToolResult } from "@code-yeongyu/senpi"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"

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
  const session = lazyThreadSession(options)
  const bind = async (ectx?: unknown) =>
    (await session.get()).forTool({ callerId: runtimeIdOf(options, ectx) }, async (result, caller) => {
      const outside = outsideSendOf(result, caller)
      if (outside !== undefined && originate !== undefined)
        await originate(outside).catch((error: unknown) =>
          log(
            `thread gateway: the sub-session notice of delivery ${escapeForDisplay(outside.delivery_id)} stopped: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
    }).extensions
  const answer = await (await bind()).sessionOps({})
  if (answer.kind === "error") throw new Error(answer.error.message)
  return answer.value.extensions.flatMap((ext) => ext.ops.map((op) => extensionTool(ext.name, op, bind)))
}

export type ExtensionToolHost = {
  registerTool(tool: Record<string, unknown>): void
  on?(event: string, handler: (event: unknown, ctx?: unknown) => unknown): void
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
 */
export function registerExtensionTools(
  pi: ExtensionToolHost & Required<Pick<ExtensionToolHost, "on">>,
  options: ThreadToolSurfaceOptions,
  log: (line: string) => void,
  originate?: OriginateNotice,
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
  pi.on("session_start", () => {
    return buildExtensionTools(options, originate, log).then(
      (tools) => {
        if (tools.length === 0) return
        const present = new Set((pi.getAllTools?.() ?? []).map((tool) => tool.name))
        const counts = new Map<string, number>()
        for (const tool of tools) counts.set(tool.name, (counts.get(tool.name) ?? 0) + 1)
        for (const tool of tools) {
          if ((counts.get(tool.name) ?? 0) > 1) skip(tool.name, "more than one extension declares it")
          else if (present.has(tool.name) && !mine.has(tool.name))
            skip(tool.name, "the session already has a tool by that name")
          else {
            mine.add(tool.name)
            pi.registerTool({ ...tool })
          }
        }
      },
      (error: unknown) =>
        log(
          `thread gateway: extension session tools were not registered: ${error instanceof Error ? error.message : String(error)}`,
        ),
    )
  })
}
