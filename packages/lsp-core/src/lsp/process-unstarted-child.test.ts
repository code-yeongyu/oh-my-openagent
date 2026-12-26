import { expect, spyOn, test } from "bun:test"
import { ChildProcess, spawn } from "node:child_process"

import { killProcessTree } from "./process"

test("#given a server that never started #when it is killed #then no signal is sent (#10571)", async () => {
  const kill = spyOn(ChildProcess.prototype, "kill")
  try {
    const child = spawn("/nonexistent/language-server", [])
    const failed = new Promise((resolve) => child.once("error", resolve))
    expect(child.pid).toBeUndefined()
    killProcessTree(child, "SIGKILL")
    await failed
    expect(kill).not.toHaveBeenCalled()
  } finally {
    kill.mockRestore()
  }
})
