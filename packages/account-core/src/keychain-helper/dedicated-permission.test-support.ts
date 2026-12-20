import { expect, onTestFinished, spyOn } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { dedicatedStoreRoot, dedicatedStoreState } from "./dedicated-store"

// chmod 000 cannot deny traversal on Windows or to root. On those hosts fail just the affected lstat,
// not the store decision. The spy is scoped to the synchronous probe; no other test inherits it.
export function deniedLookup(home: string, path: string) {
  const root = dedicatedStoreRoot(home)
  const directory = fs.lstatSync(root)
  const probe = spyOn(fs, "lstatSync")
  try {
    if (path !== root) probe.mockReturnValueOnce(directory)
    probe.mockImplementationOnce(() => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" })
    })
    const state = dedicatedStoreState(home)
    expect(probe).toHaveBeenLastCalledWith(path)
    return state
  } finally {
    probe.mockRestore()
  }
}

export function unreadableStore(folder: "store" | "parent") {
  const home = fs.mkdtempSync(join(tmpdir(), "omo-dedicated-unreadable-"))
  const root = dedicatedStoreRoot(home)
  const marker = join(root, "active")
  const locked = folder === "store" ? root : dirname(root)
  const useMode = process.platform !== "win32" && process.getuid?.() !== 0
  onTestFinished(() => {
    if (useMode && fs.existsSync(locked)) fs.chmodSync(locked, 0o700)
    fs.rmSync(home, { recursive: true, force: true })
  })
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  fs.writeFileSync(marker, "", { mode: 0o600 })
  if (!useMode) return () => deniedLookup(home, folder === "store" ? marker : root)
  fs.chmodSync(locked, 0o000)
  return () => dedicatedStoreState(home)
}
