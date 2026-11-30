import { describe, expect, it } from "bun:test"
import { fileURLToPath } from "node:url"

import { THREAD_CLIENT_UNAVAILABLE } from "./errors"
import { refusal } from "./refusal-texts"

// #15812: no bundle entry that holds a thread control renders a template or loads the thread client sidecar when it is
// imported, and a call's loadRefusalTexts() is what makes refusal() answer the table's sentence. A child process runs
// without the test preload, so nothing has installed the table there.
const source = (path: string): string => fileURLToPath(new URL(path, import.meta.url))
const ENTRIES = [
  source("./component.ts"),
  source("../../extension/thread-sdk.ts"),
  source("./sdk-core/runtime-entry.ts"),
  source("../../../../omo-native/remote-sdk.ts"),
]
const REGISTRY = source("./refusal-texts.ts")
const PROBE = { id: "control.close_no_time", slots: { thread: "probe-thread" } } as const

const CHILD = `
for (const entry of ${JSON.stringify(ENTRIES)}) await import(entry)
const { loadRefusalTexts, refusal } = await import(${JSON.stringify(REGISTRY)})
const probe = ${JSON.stringify(PROBE)}
let beforeLoad
try {
  refusal(probe.id, probe.slots)
  beforeLoad = "rendered"
} catch (error) {
  beforeLoad = error.message
}
await loadRefusalTexts()
console.log(JSON.stringify({ beforeLoad, afterLoad: refusal(probe.id, probe.slots) }))
`

describe("the refusal templates load at call entry", () => {
  it("#given every entry imported without the table #when a refusal renders before and after the load #then it fails closed, then answers the table's sentence", async () => {
    const child = Bun.spawn([process.execPath, "-e", CHILD], { cwd: source("."), stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect(stderr).toBe("")
    expect(exitCode).toBe(0)
    expect(JSON.parse(stdout)).toEqual({
      beforeLoad: THREAD_CLIENT_UNAVAILABLE,
      afterLoad: { ...refusal(PROBE.id, PROBE.slots) },
    })
  })
})
