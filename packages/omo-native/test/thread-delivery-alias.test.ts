import { expect, test } from "bun:test"
import { runThreadCommand } from "../bin/lib/thread.js"
test.each([
  ["--delivery", "steer"],
  ["--mode", "steer"],
  ["--mode", "steer", "--delivery", "steer"],
  ["--delivery", "auto", "--mode", "steer"],
])("one delivery mode passes to the SDK; conflicting names refuse before loading (%s)", async (...flags) => {
  const calls: unknown[] = []
  const lines: string[] = []
  const write = (s: string) => lines.push(s)
  const code = await runThreadCommand(["send", "peer", "msg", ...flags, "--json"], {
    platform: "linux",
    cwd: "/",
    env: {},
    stdout: { write },
    stderr: { write },
    identity: { uid: 1, user: "test" },
    pluginRoot: "/unused",
    agentDir: "/unused",
    loadSqlite: async () => ({}),
    importThreadClient: async () => ({}),
    importSdk: async () => ({
      createThreadSdk: () => ({
        dispose: async () => {},
        send: async (input: unknown) => {
          calls.push(input)
          return { kind: "ok" }
        },
      }),
    }),
  })
  if (flags.includes("auto")) {
    expect(code).toBe(2)
    expect(calls).toEqual([])
    expect(lines.join("")).toContain("--mode and --delivery")
  } else {
    expect(code).toBe(0)
    expect(calls).toEqual([expect.objectContaining({ mode: "steer" })])
  }
})
