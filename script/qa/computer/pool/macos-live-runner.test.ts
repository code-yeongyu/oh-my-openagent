import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SHA } from "./macos-live-fixture.ts"
import { readRecords } from "./macos-live-records.ts"
import { runSet, type SetRun } from "./macos-live-runner.ts"
import { RUNS, type RunName, SELF_TEST } from "./macos-live-set.ts"

const root = mkdtempSync(join(tmpdir(), "macos-runner-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const FIRED = [
  "SENTINEL_NEGATIVE_CONTROL pointer_warp_50px=detected",
  "SENTINEL_OFF_SPACE control=detected",
  "SENTINEL_SELFTEST signals=8 detected=8 null_false_positives=0",
]
const NAMES = Object.keys(RUNS)

/** Runs the set with `echo` in place of every command but the `changed` ones. */
async function run(changed: Partial<Record<RunName, readonly string[]>>, more: Partial<SetRun> = {}) {
  const out = mkdtempSync(join(root, "run-"))
  const say = (run: RunName): readonly string[] =>
    changed[run] ?? ["bash", "-c", `printf '%s\\n' "$@"`, "bash", ...(run === SELF_TEST ? FIRED : [run])]
  const commands = {
    "sentinel-selftest": say("sentinel-selftest"),
    "off-space-capture": say("off-space-capture"),
    "capture-helper": say("capture-helper"),
    "shipped-engine-input": say("shipped-engine-input"),
    "background-click": say("background-click"),
    "background-click-off-space": say("background-click-off-space"),
    "background-open": say("background-open"),
    "engine-press": say("engine-press"),
    "ax-press-off-space": say("ax-press-off-space"),
    "lease-return": say("lease-return"),
    "lease-space-visit": say("lease-space-visit"),
    "lease-escape": say("lease-escape"),
    "lease-user-key": say("lease-user-key"),
    "lease-border": say("lease-border"),
    "lease-cursor": say("lease-cursor"),
    "input-guard": say("input-guard"),
    "cursor-glide": say("cursor-glide"),
  }
  const quiet = spyOn(process.stdout, "write").mockImplementation(() => true)
  try {
    const offConsole = async (): Promise<string | undefined> => undefined
    const stopped = await runSet({ commands, out, image: "macos-15", sha: SHA, offConsole, ...more })
    const records = readRecords(out).sort(
      (a, b) => a.startedMs - b.startedMs || NAMES.indexOf(a.run) - NAMES.indexOf(b.run),
    )
    return { out, stopped, records, ran: records.map((record) => record.run) }
  } finally {
    quiet.mockRestore()
  }
}

describe.skipIf(process.platform === "win32")("running the macOS live set", () => {
  test("every command runs once, the self-test first, each with transcript, exit, load and commit", async () => {
    const { stopped, records, ran } = await run({
      "background-click": ["bash", "-c", "echo out; echo broke >&2; exit 7"],
    })
    expect(stopped).toBeUndefined()
    expect(ran).toEqual(Object.keys(RUNS).filter((name): name is RunName => name in RUNS))
    expect(ran[0]).toBe(SELF_TEST)
    const click = records.find((record) => record.run === "background-click")
    expect(click).toMatchObject({
      end: { kind: "exit", code: 7 },
      image: "macos-15",
      sha: SHA,
      transcript: "out\nbroke\n",
    })
    expect(click?.load.length).toBeGreaterThanOrEqual(2)
    const [first, second] = records
    expect(first?.endedMs).toBeLessThanOrEqual(second?.startedMs ?? 0)
  })

  test.each<[string, readonly string[]]>([
    ["exits red", ["bash", "-c", `printf '%s\\n' "$@"; exit 1`, "bash", ...FIRED]],
    ["misses a detector", ["echo", "SENTINEL_SELFTEST signals=8 detected=7 null_false_positives=0"]],
  ])("a self-test that %s stops the set before the first leg", async (_how, command) => {
    const { stopped, ran } = await run({ "sentinel-selftest": command })
    expect(stopped).toBe("the sentinel self-test failed")
    expect(ran).toEqual([SELF_TEST])
  })

  test("a session off the console starts no further command", async () => {
    let asked = 0
    const { stopped, ran } = await run(
      {},
      { offConsole: async () => (++asked > 2 ? "its screen is locked" : undefined) },
    )
    expect(stopped).toBe("before capture-helper: its screen is locked")
    expect(ran).toEqual([SELF_TEST, "off-space-capture"])
  })

  test("a command that lost the console is the last one", async () => {
    const { stopped, ran } = await run({ "off-space-capture": ["bash", "-c", "exit 2"] })
    expect(stopped).toBe("off-space-capture did not hold the console")
    expect(ran).toEqual([SELF_TEST, "off-space-capture"])
  })

  test("a command at its limit is cut, recorded with its command line, and the last one", async () => {
    const { out, stopped, records } = await run(
      { "off-space-capture": ["sleep", "600"] },
      { limitMs: (name) => (name === "off-space-capture" ? 1 : 60_000) },
    )
    expect(stopped).toBe("off-space-capture was cut at its limit of 1 ms: sleep 600")
    expect(records.at(-1)).toMatchObject({
      run: "off-space-capture",
      end: { kind: "cut", limitMs: 1, command: ["sleep", "600"] },
    })
    expect(existsSync(join(out, "capture-helper.log"))).toBe(false)
    expect(readFileSync(join(out, "off-space-capture.log"), "utf8")).toBe("")
  })
})
