import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { removeTreeSync } from "../../test-support/remove-tree.ts"

// A successful signal isn't an exit. Re-read the boundary until it is empty: a dying
// launcher can leave another generation behind, even after closing all its pipes.
export async function finishParity(scope, { root, evidence }, deadline = AbortSignal.timeout(5_000)) {
  const requested = new Set()
  let remaining = null
  let removed = false
  try {
    for (;;) {
      remaining = null
      const members = scope.members()
      remaining = members.length
      if (remaining === 0) break
      if (deadline.aborted)
        throw new Error(`cleanup: ${remaining} parity process(es) still unresolved; sandbox retained`)
      for (const member of members) {
        if (!requested.has(member.id) && scope.stop(member)) requested.add(member.id)
      }
      await delay(25)
    }
    removeTreeSync(root)
    removed = true
    return requested.size
  } finally {
    scope.close?.()
    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      const receipt = { requested: requested.size, remaining, removed }
      writeFileSync(join(evidence, "cleanup.json"), JSON.stringify(receipt, null, 2))
    }
  }
}
