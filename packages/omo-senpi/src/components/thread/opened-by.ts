import type { SenpiExtensionAPI } from "../../extension/types"
import type { ExtensionFacade } from "./gateway/store-extension-facade"
import { INITIAL_SKILLS_CONTEXT_KEY } from "./initial-skills"
import { JSON_SCHEMA_CONTEXT_KEY } from "./structured-output-entries"

/**
 * The hosting device's half of the creation record (#15221 row 25). thread_create puts its opener on the
 * `open_session` context (`opened_by`: the opener's thread and device); the new session copies it into a durable entry
 * (`omo-opened-by`) on its first start and records the creation in its own device's store on every start, so a thread
 * knows its opener where it runs, also after a restart re-opens it without the context. The store keeps one row per
 * pair, so recording again changes nothing.
 */
export const OPENED_BY_CONTEXT_KEY = "opened_by"
export const OPENED_BY_ENTRY = "omo-opened-by"
export const METADATA_CONTEXT_KEY = "metadata"

export type OpenedBy = { readonly thread: string; readonly device: string }

/**
 * The `open_session.context` label that tells the engine nobody answers this session's prompts (#14649): a tool call the
 * session's permission preset would ask about is refused with a reason the model reads, instead of waiting on a dialog
 * no client shows. thread_create sets it on every session it opens, on this device and on another one.
 */
const REFUSE_APPROVALS_CONTEXT = { approvals: "refuse" } as const

/**
 * The `open_session` context a create sends on either leg: its initial skills, opener, metadata, the refuse-approvals
 * label and the `json_schema` its turns answer (`structured-output.ts`), each when present.
 */
export function openContext(
  initialSkills: readonly string[] | undefined,
  openedBy: OpenedBy | undefined,
  metadata?: unknown,
  refuseApprovals?: boolean,
  jsonSchema?: Readonly<Record<string, unknown>>,
): { readonly context: Record<string, string> } | Record<string, never> {
  const context: Record<string, string> = {}
  if (refuseApprovals === true) Object.assign(context, REFUSE_APPROVALS_CONTEXT)
  if (initialSkills !== undefined && initialSkills.length > 0)
    context[INITIAL_SKILLS_CONTEXT_KEY] = JSON.stringify(initialSkills)
  if (openedBy !== undefined)
    context[OPENED_BY_CONTEXT_KEY] = JSON.stringify({ thread: openedBy.thread, device: openedBy.device })
  if (metadata !== undefined) context[METADATA_CONTEXT_KEY] = JSON.stringify(metadata)
  if (jsonSchema !== undefined) context[JSON_SCHEMA_CONTEXT_KEY] = JSON.stringify(jsonSchema)
  return Object.keys(context).length === 0 ? {} : { context }
}

export type OpenedByDeps = {
  readonly store: () => Pick<ExtensionFacade, "recordThreadCreation" | "setThreadMetadata" | "threadMetadata">
  /** This device's id; absent when the device has none (no account), and the row then names no hosting device. */
  readonly thisDevice: () => Promise<string | undefined>
  readonly log?: (line: string) => void
}

function openedByFrom(value: unknown): OpenedBy | undefined {
  let parsed = value
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const { thread, device } = parsed as { readonly thread?: unknown; readonly device?: unknown }
  return typeof thread === "string" && thread.length > 0 && typeof device === "string" && device.length > 0
    ? { thread, device }
    : undefined
}

type SessionView = {
  readonly sessionManager?: {
    readonly getEntries?: () => Promise<readonly unknown[]>
    readonly getSessionId?: () => string
  }
}

/** senpi 2026.12.1-2 (#7942) refuses a synchronous read: session bodies stay on disk, so the entries are awaited. */
async function persisted(eventCtx: SessionView | undefined): Promise<OpenedBy | undefined> {
  const entries = (await eventCtx?.sessionManager?.getEntries?.()) ?? []
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }
    if (entry?.type === "custom" && entry.customType === OPENED_BY_ENTRY) return openedByFrom(entry.data)
  }
  return undefined
}

/** The metadata a create sent on the context, stored the first time only: a later change through the SDK stays. */
async function keepMetadata(deps: OpenedByDeps, own: string, carried: unknown, openedBy: string | undefined) {
  if (typeof carried !== "string") return
  try {
    const store = deps.store()
    if ((await store.threadMetadata(own)) !== undefined) return
    const set = await store.setThreadMetadata({
      durable_id: own,
      value: JSON.parse(carried) as unknown,
      ...(openedBy === undefined ? {} : { updated_by: openedBy }),
    })
    if (set.kind !== "ok") deps.log?.(`thread: the metadata this session was opened with was refused: ${set.code}`)
  } catch (error) {
    deps.log?.(
      `thread: the metadata this session was opened with was not stored: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export function registerOpenedBy(pi: SenpiExtensionAPI, deps: OpenedByDeps): void {
  pi.on("session_start", async (_event, eventCtx) => {
    const view = eventCtx as SessionView | undefined
    const own = view?.sessionManager?.getSessionId?.()
    const kept = await persisted(view)
    const context = pi.sessionContext as Readonly<Record<string, unknown>> | undefined
    const opener = kept ?? openedByFrom(context?.[OPENED_BY_CONTEXT_KEY])
    if (own !== undefined) await keepMetadata(deps, own, context?.[METADATA_CONTEXT_KEY], opener?.thread)
    if (own === undefined || opener === undefined || opener.thread === own) return
    if (kept === undefined) pi.appendEntry?.(OPENED_BY_ENTRY, opener)
    try {
      const hostingDevice = await deps.thisDevice()
      await deps.store().recordThreadCreation({
        creator_durable_id: opener.thread,
        created_durable_id: own,
        creator_device: opener.device,
        ...(hostingDevice === undefined ? {} : { created_device: hostingDevice }),
      })
    } catch (error) {
      deps.log?.(
        `thread: the opener of this session (${opener.thread}) was not recorded on this device: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  })
}
