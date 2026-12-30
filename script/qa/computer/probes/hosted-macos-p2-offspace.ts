import type { Json } from "./hosted-macos-live-host.ts"
import { offSpaceProof, restoredSpaceProof } from "./hosted-macos-live-pid-route.ts"
import { type Cell, type Control, decidePidRow } from "./hosted-macos-live-pid-route-rule.ts"
import { type Answer, unmeasured } from "./hosted-macos-live-questions.ts"

export type OffSpaceLifecycleDeps = {
  readonly order: (spaceFile: string, direction: "off" | "on") => Promise<Json>
  readonly matrix: () => Promise<readonly Cell[]>
}

export async function runOffSpaceLifecycle(
  spaceFile: string,
  deps: OffSpaceLifecycleDeps,
): Promise<{
  off: Json
  offProof: ReturnType<typeof offSpaceProof>
  cells: readonly Cell[]
  restored: Json
  restoredProof: ReturnType<typeof restoredSpaceProof>
}> {
  let failure: unknown
  let failed = false
  let off: Json | undefined
  let offProof: ReturnType<typeof offSpaceProof> | undefined
  let cells: readonly Cell[] = []
  let restored: Json | undefined
  try {
    off = await deps.order(spaceFile, "off")
    offProof = offSpaceProof(off)
    if (!offProof.proven) throw new Error(`fixture Space move was not proven: ${offProof.note}`)
    cells = await deps.matrix()
  } catch (error) {
    failed = true
    failure = error
  } finally {
    try {
      restored = await deps.order(spaceFile, "on")
      const proof = restoredSpaceProof(restored)
      if (!proof.proven && !failed) {
        failed = true
        failure = new Error(`fixture Space restoration failed: ${proof.note}`)
      }
    } catch (error) {
      if (!failed) {
        failed = true
        failure = error
      }
    }
  }
  if (failed) throw failure instanceof Error ? failure : new Error("fixture Space lifecycle failed")
  if (off === undefined || offProof === undefined || restored === undefined)
    throw new Error("fixture Space lifecycle incomplete")
  return { off, offProof, cells, restored, restoredProof: restoredSpaceProof(restored) }
}

export async function decideOffSpaceRow(
  spaceFile: string,
  deps: OffSpaceLifecycleDeps,
  control: Control,
): Promise<Answer> {
  try {
    const lifecycle = await runOffSpaceLifecycle(spaceFile, deps)
    return decidePidRow(lifecycle.cells, control, {
      offSpace: { proven: lifecycle.offProof.proven, note: "fixture-only placement" },
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return unmeasured(`off-Space lifecycle failed: ${reason}`)
  }
}
