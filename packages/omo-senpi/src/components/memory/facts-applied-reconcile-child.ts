// Run session-start reconciliation in a fresh process with an interrupted extraction or onboarding apply.
import { buildIdentityPaths } from "@oh-my-opencode/memory-core"

import { FactsExtractorRunner } from "./facts-runner"

const root = process.argv[2]
if (root === undefined) process.exit(2)
// An update can leave the lazily loaded file away for a moment, or an older one in its place.
const runtime = process.argv[3]
if (runtime !== undefined) {
  Bun.plugin({
    name: "memory-runtime",
    setup(build) {
      build.module("#omo-memory-commands-runtime", () => {
        if (runtime === "missing") throw new Error("runtime file is missing")
        if (runtime === "recovery-only")
          return { loader: "object", exports: { applyFactsRecovery() {}, planFactsMutation() {} } }
        return { loader: "object", exports: { planFactsMutation() {}, FactsPlanParentDirtyError: Error } }
      })
    },
  })
}

const id = process.argv[4] ?? "apply-agent"
const runner = new FactsExtractorRunner({
  identity: { id, safeSlug: id, paths: buildIdentityPaths(root, id) },
  cwd: root,
  loadConfig: () => ({ config: {}, diagnostics: [], layers: [], sources: [] }),
  resolveModelRegistry: () => undefined,
  logger: {
    info() {},
    warn: (message, fields) => {
      console.error(message, JSON.stringify(fields))
    },
    error() {},
  },
})
const result = await runner.reconcilePending()
// Distinguish pending recovery from a child process error.
if (result.status === "active") process.exit(3)
process.exit(result.status === "empty" ? 0 : 1)
