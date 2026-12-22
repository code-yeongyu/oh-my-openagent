import { afterEach, describe, expect, it } from "bun:test"
import { existsSync, watch } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

import { commit, createRepo, removeTempDirs, run, tempDir } from "./hooks.test-support"

// A child that outlives its test (a git commit whose test timed out under load) keeps writing into the temp root.
// This one waits until the teardown has removed the root's marker and then recreates the root, which is exactly the
// leftover the hermetic temp-root check reports (#10945).
const LATE_WRITER = `
const { existsSync, mkdirSync, writeFileSync } = require("node:fs")
const [root] = process.argv.slice(1)
const marker = root + "/marker"
const timer = setInterval(() => {
  if (existsSync(marker)) return
  clearInterval(timer)
  mkdirSync(root + "/late", { recursive: true })
  writeFileSync(root + "/late/file", "written after the test ended")
}, 10)
`

// Simulates git.exe -> sh.exe on Windows (or any grandchild inheriting stdout/stderr pipes): killing only the direct
// child leaves the grandchild holding the pipe open until it exits, which stalled removeTempDirs until afterEach timed
// out and then deleted the next test's repository mid-commit (#17638).
const PIPE_HOLDING_GRANDCHILD = `
const { spawn } = require("node:child_process")
const [readyPath, releasePath] = process.argv.slice(1)
const grandchildScript = [
  'const { existsSync, writeFileSync } = require("node:fs")',
  'const [ready, release] = process.argv.slice(1)',
  'writeFileSync(ready, String(process.pid))',
  'const timer = setInterval(() => { if (existsSync(release)) { clearInterval(timer); process.exit(0) } }, 15)',
].join(";")
const grandchild = spawn(process.execPath, ["-e", grandchildScript, readyPath, releasePath], {
  stdio: ["ignore", "inherit", "inherit"],
})
grandchild.on("close", () => process.exit(0))
`

function watchForFile(path: string, timeoutMs = 10_000): { readonly ready: Promise<void>; readonly close: () => void } {
  let watcher: ReturnType<typeof watch> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const close = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    watcher?.close()
  }
  const ready = new Promise<void>((resolve, reject) => {
    const finish = (): void => {
      if (!existsSync(path)) return
      close()
      resolve()
    }
    watcher = watch(dirname(path), finish)
    watcher.on("error", (error) => {
      close()
      reject(error)
    })
    timer = setTimeout(() => {
      close()
      reject(new Error(`waited ${timeoutMs}ms for ${path}`))
    }, timeoutMs)
    finish()
  })
  return { ready, close }
}

afterEach(removeTempDirs)

describe("memfs hooks test support teardown (#10945)", () => {
  it("#given a spawned child still running when its test ends #when the temp dirs are removed #then the child is stopped first and no temp entry is left", async () => {
    const root = await tempDir("memory-hooks-teardown-")
    await writeFile(join(root, "marker"), "")
    const pending = run([process.execPath, "-e", LATE_WRITER, root], root)

    await removeTempDirs()
    await pending

    expect({ leftover: existsSync(root) }).toEqual({ leftover: false })
  }, 30_000)

  it("#given a fixture repository #when a commit lands #then git starts no detached maintenance or gc that could outlive the test", async () => {
    // git >= 2.47 follows a commit with `git maintenance run --auto --detach`: a process this support never spawned, so
    // teardown cannot reap it, and it can still write into the repository while the root is removed (#10945).
    const dir = await createRepo()
    const trace = join(await tempDir("memory-hooks-trace-"), "trace2.json")
    // The test preload turns auto maintenance off globally (#11742); this global config turns it back on, so only the
    // fixture's own repository config can keep the commit from starting it.
    const autoMaintenanceOn = join(dir, ".git", "auto-maintenance-on.gitconfig")
    await writeFile(autoMaintenanceOn, "[maintenance]\n\tauto = true\n")

    const result = await commit(dir, { "reference/note.md": "---\ndescription: Note\n---\n\nbody\n" }, "memory write", {
      GIT_TRACE2_EVENT: trace,
      GIT_CONFIG_GLOBAL: autoMaintenanceOn,
    })

    expect(result.code).toBe(0)
    const events: { event: string; argv?: string[] }[] = (await readFile(trace, "utf8"))
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line))
    const children = events.filter((event) => event.event === "child_start").map((event) => event.argv ?? [])
    expect(children.length).toBeGreaterThan(0)
    expect(children.some((argv) => argv.some((arg) => arg.endsWith("pre-commit")))).toBe(true)
    expect(children.filter((argv) => argv.includes("maintenance") || argv.includes("gc"))).toEqual([])
  }, 30_000)

  it("#given a child whose grandchild holds stdio pipes open #when removeTempDirs runs while a newer test registers a temp dir #then teardown kills the whole tree and never removes the newer dir (#17638)", async () => {
    // given: a sibling control dir outside tempDirs so the release signal survives dir1's removal
    const dir1 = await tempDir("memory-hooks-teardown-owner-")
    const control = `${dir1}-control`
    const readyPath = join(control, "ready")
    const releasePath = join(control, "release")
    let dir2: string | undefined
    try {
      await writeFile(join(dir1, "marker"), "")
      await mkdir(control, { recursive: true })
      const signal = watchForFile(readyPath)
      const pending = run([process.execPath, "-e", PIPE_HOLDING_GRANDCHILD, readyPath, releasePath], dir1)
      await signal.ready

      // when: teardown starts for dir1; before it settles, a subsequent test registers dir2
      const teardown = removeTempDirs()
      dir2 = await tempDir("memory-hooks-teardown-next-")
      await writeFile(releasePath, "go")
      await teardown
      await pending

      // then: dir1 is removed, and dir2 (registered after teardown started) stays intact
      expect({ dir1Exists: existsSync(dir1), dir2Exists: existsSync(dir2) }).toEqual({
        dir1Exists: false,
        dir2Exists: true,
      })
    } finally {
      await writeFile(releasePath, "go").catch(() => undefined)
      await rm(control, { recursive: true, force: true })
    }
  }, 30_000)

  it("#given a child whose grandchild holds stdio pipes open without exiting #when removeTempDirs runs #then it kills the grandchild too instead of hanging (#17638)", async () => {
    // given
    const dir1 = await tempDir("memory-hooks-teardown-tree-")
    const control = `${dir1}-control`
    const readyPath = join(control, "ready")
    const releasePath = join(control, "release")
    try {
      await mkdir(control, { recursive: true })
      const signal = watchForFile(readyPath)
      const pending = run([process.execPath, "-e", PIPE_HOLDING_GRANDCHILD, readyPath, releasePath], dir1)
      await signal.ready

      // when: never write releasePath; teardown itself must reap the grandchild holding the pipes
      await removeTempDirs()
      await pending

      // then
      expect({ leftover: existsSync(dir1) }).toEqual({ leftover: false })
    } finally {
      await writeFile(releasePath, "go").catch(() => undefined)
      await rm(control, { recursive: true, force: true })
    }
  }, 15_000)
})
