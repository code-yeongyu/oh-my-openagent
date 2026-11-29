import type { SyncCore } from "./sdk-sync-core"
import type { SyncCommandDependencies } from "./sync-cli"

// `omo sync ownership` renders the sync.ownership.* calls (#15207): the memories memory sync cannot place in an account,
// and setting one of them aside on this device.

type Waiting = { readonly repo: string; readonly files: number }

type Answer<T> =
  | { readonly kind: "ok"; readonly value: T }
  | {
      readonly kind: "error"
      readonly error: { readonly message: string; readonly details?: Readonly<Record<string, unknown>> }
    }

const candidatesOf = (details: Readonly<Record<string, unknown>> | undefined): readonly Waiting[] => {
  const candidates = details?.["candidates"]
  return Array.isArray(candidates) ? (candidates as Waiting[]) : []
}

function failed(dependencies: SyncCommandDependencies, error: Extract<Answer<unknown>, { kind: "error" }>["error"]) {
  const candidates = candidatesOf(error.details)
  dependencies.error(
    candidates.length > 0 ? "More than one memory is waiting for this choice; name one with --repo:" : error.message,
  )
  for (const candidate of candidates) dependencies.error(`  ${candidate.repo} (${candidate.files} memory files)`)
  return 1
}

function recorded(dependencies: SyncCommandDependencies, answer: Answer<unknown>) {
  if (answer.kind === "error") return failed(dependencies, answer.error)
  dependencies.output("Recorded. Memory sync sets this memory aside at its next run; nothing leaves this device.")
  return 0
}

export async function listOwnership(dependencies: SyncCommandDependencies, core: SyncCore): Promise<number> {
  const answer = await core["ownership.list"]({})
  if (answer.kind === "error") return failed(dependencies, answer.error)
  if (answer.value.waiting.length === 0)
    dependencies.output("No memory on this device is waiting for an account choice.")
  for (const waiting of answer.value.waiting)
    dependencies.output(`${waiting.repo}: ${waiting.files} memory files wait for a choice for the signed-in account`)
  return 0
}

export async function setAsideOwnership(
  dependencies: SyncCommandDependencies,
  core: SyncCore,
  repo: string | undefined,
): Promise<number> {
  return recorded(dependencies, await core["ownership.setAside"](repo === undefined ? {} : { repo }))
}
