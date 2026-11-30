import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { createDaemonTestRunner, TREE_BOUNDED_TEST_TIMEOUT_MS } from "./daemon-test-runner"

const { run, killChildren } = createDaemonTestRunner()
setDefaultTimeout(TREE_BOUNDED_TEST_TIMEOUT_MS)
const scratch: string[] = []
afterEach(() => {
  killChildren()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// #15696: the compiled operator launch (`host ensure` on <agentDir>/rpc/rpc.sock) runs the engine in a child it marks
// with its pid. A launch carrying a private-fd table cannot execve (it would drop the descriptors), so any trust import
// in that child re-runs it as a grandchild whose parent is no longer the launcher; the grandchild then launched again,
// forever. The child must reach the engine exactly once: here the engine answers by refusing the missing launch spec,
// and a chain that never reaches it is ended by the runner's tree-CPU runaway cap and fails this test.
test.skipIf(process.platform === "win32")(
  "#given a compiled operator host ensure with a private-fd table #when it launches #then the engine answers once",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "omo-op-fds-"))
    scratch.push(home)
    const agent = join(home, "agent")
    mkdirSync(agent, { recursive: true, mode: 0o700 })
    const missingSpec = join(home, "missing-launch-spec.json")
    const result = await run(
      process.execPath,
      [
        resolve(import.meta.dir, "../compile-entry.ts"),
        "host",
        "ensure",
        "--json",
        "--policy",
        "never",
        "--launch-spec",
        missingSpec,
      ],
      {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: home,
        OMO_CODING_AGENT_DIR: agent,
        SENPI_CODING_AGENT_DIR: agent,
        PI_CODING_AGENT_DIR: agent,
        SENPI_PRIVATE_FDS: JSON.stringify({ "memory-sync": 5 }),
      },
    )
    expect(JSON.parse(result.stdout), result.stderr).toMatchObject({
      action: "error",
      reason: "launch_spec_unreadable",
    })
  },
)
