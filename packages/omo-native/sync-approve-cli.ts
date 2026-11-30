import type { SyncCore } from "./sdk-sync-core"
import type { SyncCommandDependencies } from "./sync-cli"

export const spacedCode = (code: string): string => `${code.slice(0, 3)} ${code.slice(3)}`

const EXPIRED = "The request expired. Run `omo sync enable` on the new device again."

type Refusal = { readonly code: string; readonly message: string; readonly details?: Readonly<Record<string, unknown>> }

function refused(dependencies: SyncCommandDependencies, { code, message, details }: Refusal): number {
  const candidates = details?.["candidates"]
  if (Array.isArray(candidates) && candidates.length > 0)
    dependencies.error(
      `More than one device is waiting. Run \`omo sync approve <id>\` with one of: ${candidates.join(", ")}`,
    )
  else if (code === "not_found" && details === undefined)
    dependencies.error("No device is waiting to join. Run `omo sync enable` on the new device first.")
  else if (code === "approval_expired") dependencies.error(EXPIRED)
  else dependencies.error(message)
  return 1
}

// `omo sync approve [id]` renders sync.approve, the person's comparison, then sync.confirmApproval (#14957).
export async function approve(
  dependencies: SyncCommandDependencies,
  core: SyncCore,
  requested: string | undefined,
): Promise<number> {
  if (!dependencies.interactive) {
    dependencies.error("Approving a device needs an interactive terminal, so you can compare the code on both screens.")
    return 1
  }
  const ready = await core.approve(requested === undefined ? {} : { id: requested })
  if (ready.kind === "error") return refused(dependencies, ready.error)
  let accept: boolean
  try {
    accept = await dependencies.confirm(`Does the other device show ${spacedCode(ready.value.code)}?`)
  } catch (error) {
    // The prompt could not be answered (its input closed): the approval is declined, so the ceremony ends now.
    await core.confirmApproval({ token: ready.value.token, accept: false })
    dependencies.error(error instanceof Error ? error.message : "omo sync: the operation failed")
    return 1
  }
  const answer = await core.confirmApproval({ token: ready.value.token, accept })
  if (answer.kind === "error") return refused(dependencies, answer.error)
  dependencies.output("The device is approved and will start syncing.")
  return 0
}
