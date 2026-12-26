// Live acceptance of the macOS backend's accessibility press on another Space (hosted runner only):
//   bun hosted-macos-ax-press.ts <conformance fixture executable> <cargo test command...>
// The fixture's window stays on the first desktop, the sentinel's synthetic user types on a second one, and each act
// (a test of crates/omo-computer-backend-macos/tests/ax_press_live.rs) runs under the disturbance sentinel.
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildHelpers } from "../sentinel/macos/build.ts"
import { Helper } from "../sentinel/macos/helper.ts"
import { MacSession } from "../sentinel/macos/session.ts"
import { ensureSecondSpace } from "../sentinel/macos/spaces.ts"
import { withSentinel } from "../sentinel/with-sentinel.ts"
import { unsupportedHostReason } from "./hosted-macos-live-ledger.ts"

// The sentinel's slowest hosted detector (a dropped keystroke, about 1,010 ms) needs 1.5 times its latency.
const WINDOW_MS = 3_000
const FIXTURE_READY_MS = 15_000

const ACTS = [
  { scenario: "ax-press-off-space-no-token", test: "without_the_token_step_the_window_is_not_reached", presses: 0 },
  { scenario: "ax-press-off-space", test: "a_press_reaches_a_window_on_another_space", presses: 1 },
] as const

function pressCount(report: string): number {
  const parsed: unknown = JSON.parse(readFileSync(report, "utf8"))
  const count: unknown = Object(Object(parsed).fields).pressCount
  if (typeof count !== "number") throw new Error("the fixture report has no pressCount")
  return count
}

async function startFixture(executable: string, report: string): Promise<Helper> {
  const ready = Promise.withResolvers<true>()
  const timer = setTimeout(() => ready.reject(new Error("the fixture never became ready")), FIXTURE_READY_MS)
  const fixture = Helper.spawn("fixture", [executable, "--report", report], (line) => {
    if (line.startsWith("READY ")) ready.resolve(true)
  })
  try {
    await ready.promise
    return fixture
  } catch (error) {
    await fixture.stop()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function run(command: readonly string[], env: Readonly<Record<string, string>> = {}): Promise<number> {
  return Bun.spawn([...command], { env: { ...process.env, ...env }, stdout: "inherit", stderr: "inherit" }).exited
}

async function secondDesktop(session: MacSession): Promise<void> {
  console.log(`SETUP spaces=${await ensureSecondSpace(session)}`)
  const right = `tell application "System Events" to key code 124 using control down`
  if ((await run(["/usr/bin/osascript", "-e", right])) !== 0) throw new Error("cannot switch to the second desktop")
}

async function accept(executable: string, act: readonly string[], scratch: string): Promise<boolean> {
  const helpers = await buildHelpers(scratch)
  const report = join(scratch, "fixture.json")
  const fixture = await startFixture(executable, report)
  try {
    const targetPids = [fixture.pid]
    const session = await MacSession.open({ helpers, targetPids, withPlanter: true, beforeTypist: secondDesktop })
    try {
      let accepted = true
      for (const { scenario, test, presses } of ACTS) {
        const before = pressCount(report)
        const env = { OMO_FIXTURE_PID: String(fixture.pid) }
        const { result, summary, verdict } = await withSentinel(scenario, () => run([...act, test], env), {
          session,
          windowMs: WINDOW_MS,
        })
        const after = pressCount(report)
        const passed = result === 0 && verdict === "clean" && after - before === presses
        for (const fault of summary.faults) console.log(`SENTINEL_FAULT ${scenario} ${fault}`)
        console.log(`LEG ${scenario} ${passed ? "PASS" : "FAIL"} pressCount=${before}->${after} act=${result}`)
        accepted &&= passed
      }
      return accepted
    } finally {
      for (const receipt of await session.close()) console.log(receipt)
    }
  } finally {
    await fixture.stop()
  }
}

const [executable, ...act] = process.argv.slice(2)
const refusal = unsupportedHostReason({
  platform: process.platform,
  githubActions: process.env.GITHUB_ACTIONS,
  runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
  image: process.env.PROBE_IMAGE,
})
if (refusal !== null) {
  console.error(`off-Space AX press refused: ${refusal}`)
  process.exitCode = 2
} else if (!executable || act.length === 0) {
  console.error("usage: hosted-macos-ax-press.ts <fixture executable> <cargo test command...>")
  process.exitCode = 2
} else {
  const scratch = mkdtempSync(join(tmpdir(), "ax-press-"))
  try {
    process.exitCode = (await accept(executable, act, scratch)) ? 0 : 1
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
