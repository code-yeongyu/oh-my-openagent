import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"
import { terminateRpcChild, terminateWindowsProcessTree } from "./terminate"

const owner = fileURLToPath(new URL("./__fixtures__/park-owner.mjs", import.meta.url))

test("#given an RPC writer still holding its marker #when parking on Windows #then the writer releases before exit", async () => {
  const root = mkdtempSync(join(tmpdir(), "rpc-park-owner-"))
  const marker = join(root, "synthetic-owner")
  const child = spawn(process.execPath, [owner, marker], { stdio: "pipe", windowsHide: true })
  const closed = once(child, "close")
  try {
    const [held] = await once(child.stdout, "data")
    expect(held.toString()).toBe("held\n")
    expect(existsSync(marker)).toBe(true)
    const released = once(child.stdout, "data")
    // On other systems exercise the exact same cooperative Windows path.
    const stop = process.platform === "win32" ? terminateRpcChild : terminateWindowsProcessTree
    await stop(child, { park: true })
    expect(child.exitCode).toBe(0)
    expect(existsSync(marker)).toBe(false)
    expect((await released)[0].toString()).toBe("released\n")
  } finally {
    if (child.exitCode === null && child.signalCode === null) await terminateRpcChild(child)
    await closed
    rmSync(root, { recursive: true, force: true })
  }
})
