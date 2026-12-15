import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { runPowerShell } from "../../src/local-api/dacl.ts"
import { cleanup, freshStateDir } from "./support.ts"
import { runOwned } from "./support-windows.ts"

afterEach(cleanup)

const windowsOnly = test.skipIf(process.platform !== "win32")
const SLOW_MS = 120_000
// Past the pipe buffer of either stream many times over, so a run that reads one stream to its end before the other
// leaves the child blocked on a full pipe.
const STREAM_BYTES = 256 * 1024

// #16296: LA17d's standard-user run read a bare `exit=` because Start-Process -Credential hands back a Process found
// again by pid, whose handle is opened only after the start. The owned run keeps the Process that started the child.
describe("the owned run on Windows", () => {
  windowsOnly(
    "the exit code comes from the handle kept at start, which a later pid lookup cannot give, and neither full pipe blocks it",
    async () => {
      const work = freshStateDir()
      const child = join(work, "child.ts")
      writeFileSync(
        child,
        `await Bun.write(Bun.stderr, "e".repeat(${STREAM_BYTES}))
await Bun.write(Bun.stdout, "o".repeat(${STREAM_BYTES}))
process.exit(7)
`,
      )
      const ran = await runOwned(process.execPath, `"${child}"`, work)
      const relookup = await runPowerShell(
        "try { 'exit:' + [System.Diagnostics.Process]::GetProcessById([int]$env:LA_PID).ExitCode } catch { 'gone' }",
        { LA_PID: String(ran.pid) },
      )
      expect({
        exit: ran.exit,
        stdout: ran.stdout.length,
        stderr: ran.stderr.length,
        relookup: relookup.out.trim(),
      }).toEqual({ exit: 7, stdout: STREAM_BYTES, stderr: STREAM_BYTES, relookup: "gone" })
    },
    SLOW_MS,
  )
})
