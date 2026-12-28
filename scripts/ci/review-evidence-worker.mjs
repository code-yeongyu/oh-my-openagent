import { readFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { createInterface } from "node:readline"
import { pathToFileURL } from "node:url"

const [tlaModPath, prefix] = process.argv.slice(2)
const emit = (value) =>
  new Promise((resolve) => {
    process.stdout.write(`${prefix}${JSON.stringify(value)}\n`, resolve)
  })
const mod = await import(isAbsolute(tlaModPath) ? pathToFileURL(tlaModPath).href : tlaModPath)

async function checkModel(spec) {
  const t0 = performance.now()
  try {
    const source = readFileSync(spec.path, "utf8")
    const compiled = await mod.compile({ source, fileName: spec.path })
    const checkOpts = { ...compiled, workers: spec.workers }
    if (spec.checkDeadlock) {
      checkOpts.config = { ...mod.parseConfig(compiled.config), checkDeadlock: true }
    }
    const res = await mod.check(checkOpts)
    const out = {
      status: String(res.status ?? "error"),
      generatedStates: Number(res.generatedStates ?? 0),
      distinctStates: Number(res.distinctStates ?? 0),
      depth: Number(res.depth ?? 0),
    }
    if (res.violation) {
      out.violationName = String(res.violation.name ?? "invariant")
      out.violationTrace = (res.violation.trace ?? []).map((s) => {
        const state = {}
        for (const [k, v] of Object.entries(s.state ?? {})) {
          state[k] = mod.formatValue(v)
        }
        return { action: String(s.action ?? "Init"), state }
      })
    }
    if (res.failure?.message) out.error = String(res.failure.message)
    out.durationMs = Math.round(performance.now() - t0)
    await emit({ result: out })
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    await emit({ result: { status: "error", error, durationMs: Math.round(performance.now() - t0) } })
  }
}

await emit({ ready: true })
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of rl) {
  if (!line.trim()) continue
  await checkModel(JSON.parse(line))
}
