import { isAbsolute } from "node:path"
import { pathToFileURL } from "node:url"
import { parentPort } from "node:worker_threads"

const modulePath = process.env.TLA_PACKAGE_PATH ?? "tla"
const tla = await import(isAbsolute(modulePath) ? pathToFileURL(modulePath).href : modulePath)

// One checker thread per check, so every counterexample is the same on every run.
parentPort.on("message", async ({ source, spec, checkDeadlock }) => {
  const startedAt = performance.now()
  const compiled = await tla.compile({ source, fileName: spec })
  const options = { ...compiled, workers: 1 }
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
