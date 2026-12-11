import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  applyPythonBytecodeCacheDefault,
  PYTHON_BYTECODE_MAX_AGE_MS,
  prunePythonBytecodeCache,
} from "./python-bytecode-cache"

const NOW = Date.parse("2026-12-05T00:00:00.000Z")
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function workDir(): string {
  const root = mkdtempSync(join(tmpdir(), "omo-pycache-prune-"))
  roots.push(root)
  return root
}

function bytecode(path: string, ageMs: number): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, "pyc")
  const at = new Date(NOW - ageMs)
  utimesSync(path, at, at)
  return path
}

describe("python bytecode cache prune", () => {
  test("#given stale and fresh bytecode under the prefix #when pruned #then only the stale files and the directories they leave empty go", async () => {
    // given
    const work = workDir()
    const prefix = join(work, "pycache")
    const stale = bytecode(join(prefix, "old", "checkout", "mod.cpython-312.pyc"), PYTHON_BYTECODE_MAX_AGE_MS + 60_000)
    const fresh = bytecode(join(prefix, "usr", "lib", "os.cpython-313.pyc"), 60_000)
    const outside = bytecode(join(work, "outside.pyc"), PYTHON_BYTECODE_MAX_AGE_MS * 2)

    // when
    const result = await prunePythonBytecodeCache(prefix, { now: NOW })

    // then
    expect(result.removed).toBe(1)
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(join(prefix, "old"))).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(outside)).toBe(true)
    expect(existsSync(prefix)).toBe(true)
  })

  test("#given more stale entries than the bound #when pruned #then it stops at the bound and leaves the rest for a later start", async () => {
    // given
    const prefix = join(workDir(), "pycache")
    for (const name of ["a", "b", "c", "d", "e"])
      bytecode(join(prefix, `${name}.cpython-312.pyc`), PYTHON_BYTECODE_MAX_AGE_MS + 60_000)

    // when
    const result = await prunePythonBytecodeCache(prefix, { now: NOW, maxEntries: 2 })

    // then
    expect(result).toEqual({ visited: 2, removed: 2 })
    expect(readdirSync(prefix)).toHaveLength(3)
  })

  test("#given no prefix directory yet #when pruned #then nothing happens", async () => {
    // given
    const prefix = join(workDir(), "never-created")

    // when / then
    expect(await prunePythonBytecodeCache(prefix, { now: NOW })).toEqual({ visited: 0, removed: 0 })
  })
})

describe("python bytecode cache default", () => {
  test("#given neither Python cache variable #when applied #then the omo prefix is set and returned as omo's to prune", () => {
    // given
    const work = workDir()
    const env: NodeJS.ProcessEnv = { XDG_CACHE_HOME: work, LOCALAPPDATA: work }

    // when
    const owned = applyPythonBytecodeCacheDefault(env, process.platform)

    // then
    expect(owned).toBe(join(work, "omo-senpi", "pycache"))
    expect(env.PYTHONPYCACHEPREFIX).toBe(owned)
  })

  test("#given the user set either variable, even empty, or a prefix was already applied #when applied #then nothing is set and nothing is omo's to prune", () => {
    for (const env of [
      { PYTHONDONTWRITEBYTECODE: "" },
      { PYTHONPYCACHEPREFIX: "" },
      { PYTHONPYCACHEPREFIX: "/mine" },
    ] satisfies NodeJS.ProcessEnv[]) {
      // given
      const before = { ...env }

      // when
      const owned = applyPythonBytecodeCacheDefault(env, process.platform)

      // then
      expect(owned).toBeUndefined()
      expect(env).toEqual(before)
    }
  })
})
