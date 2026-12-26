import { isAbsolute } from "node:path"
import { pathToFileURL } from "node:url"
import { parentPort } from "node:worker_threads"

const modulePath = process.env.TLA_PACKAGE_PATH ?? "tla"
const tla = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath)

// The same counterexample on every run needs one checker thread, and no liveness check before the search has ended: by
// default the checker also looks at the unfinished graph once a minute, and a slow machine then stops at another order.
parentPort.on("message", async ({ source, spec, checkDeadlock }) => {
  const startedAt = performance.now()
  const compiled = await tla.compile({ source, fileName: spec })
  const options = { ...compiled, workers: 1, livenessCheck: "final" }
  if (checkDeadlock === true) options.config = { ...tla.parseConfig(compiled.config), checkDeadlock: true }
  const { status, violation, failure, distinctStates } = await tla.check(options)
  parentPort.postMessage({
    status,
    property: violation?.name,
    actions: violation?.trace.slice(1).map((step) => step.action),
    error: failure?.message,
    distinctStates,
    seconds: (performance.now() - startedAt) / 1000,
  })
})
