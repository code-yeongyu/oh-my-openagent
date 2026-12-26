import { expect, spyOn, test } from "bun:test"
import { ChildProcess } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createNodeGitExec } from "./exec"

test.each([false, true])(
  "#given a git that cannot start #when its run is aborted (own group: %s) #then no signal is sent (#10571)",
  async (processGroup) => {
    const kill = spyOn(ChildProcess.prototype, "kill")
    try {
      const run = createNodeGitExec().run(["status"], {
        cwd: join(tmpdir(), "omo-no-such-folder-10571"),
        timeoutMs: 30_000,
        signal: AbortSignal.abort(),
        processGroup,
      })
      expect((await run).code).toBe(128)
      expect(kill).not.toHaveBeenCalled()
    } finally {
      kill.mockRestore()
    }
  },
)
