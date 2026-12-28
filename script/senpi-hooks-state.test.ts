import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTempRoot } from "./remove-temp-root.ts"
import { CONFIG_DIR_NAME } from "@code-yeongyu/senpi"
import { FileHookStateStorage } from "@code-yeongyu/senpi/hook-state"

const tempRoots: string[] = []
// A timed-out or aborted test never reaches its finally block, and each creator writes setup after
// the mkdtemp, so every root is registered the moment it exists and removed here on every path (#9766, #11564).
afterEach(() => {
  for (const root of tempRoots.splice(0)) removeTempRoot(root)
})

const trackedMkdtemp = (prefix: string) => {
  const root = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(root)
  return root
}

function withStorage(run: (fixture: { root: string; statePath: string; storage: FileHookStateStorage }) => void): void {
  const root = trackedMkdtemp("omo-hooks-state-")
  const cwd = join(root, "project")
  const agentDir = join(root, "agent")
  const statePath = join(cwd, CONFIG_DIR_NAME, "hooks-state.json")
  mkdirSync(dirname(statePath), { recursive: true })
  run({ root, statePath, storage: new FileHookStateStorage({ cwd, agentDir }) })
}

function temporarySnapshots(statePath: string): string[] {
  const prefix = `${statePath.split(/[\\/]/).at(-1)}.`
  return readdirSync(dirname(statePath)).filter((name) => name.startsWith(prefix) && name.endsWith(".tmp"))
}

describe("patched Senpi hooks state snapshots", () => {
  test("reads the last complete snapshot while the exact writer lock is held", () => {
    withStorage(({ statePath, storage }) => {
      writeFileSync(statePath, '{"version":1,"hooks":{}}\n', "utf8")
      mkdirSync(`${statePath}.lock`)

      expect(storage.read("project")).toEqual({ version: 1, hooks: {} })
    })
  })

  test("keeps malformed state fail-closed when no writer lock exists", () => {
    withStorage(({ statePath, storage }) => {
      writeFileSync(statePath, "{ malformed", "utf8")

      expect(storage.read("project")).toEqual({ version: 1, hooks: {} })
    })
  })

  test("publishes by replacing the destination and leaves no temporary snapshot", () => {
    withStorage(({ statePath, storage }) => {
      writeFileSync(statePath, '{"version":1,"hooks":{}}\n', "utf8")

      const next = storage.update("project", (current) => current)

      expect(storage.read("project")).toEqual(next)
      expect(temporarySnapshots(statePath)).toEqual([])
    })
  })

  test.skipIf(process.platform === "win32")(
    "preserves an existing POSIX snapshot mode under a restrictive umask",
    () => {
      const runner = join(import.meta.dir, "fixtures", "senpi-hooks-state-mode-runner.ts")
      const child = spawnSync(process.execPath, [runner], { encoding: "utf8" })

      expect(child.status, child.stderr).toBe(0)
      expect(JSON.parse(child.stdout)).toEqual({ mode: 0o640 })
    },
    60_000,
  )

  test.skipIf(process.platform === "win32")(
    "creates a new POSIX snapshot with mode 0600 under a permissive umask",
    () => {
      withStorage(({ statePath, storage }) => {
        rmSync(statePath, { force: true })
        const previousUmask = process.umask(0)
        try {
          storage.update("project", (current) => current)
        } finally {
          process.umask(previousUmask)
        }

        expect(statSync(statePath).mode & 0o777).toBe(0o600)
      })
    },
  )
})
