import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pruneProvisionedRuntimes } from "../runtime-prune"
import { removeTree } from "../../../test-support/remove-tree"

let root: string

function provision(base: string, ...versions: string[]): void {
  for (const version of versions) {
    mkdirSync(join(base, version), { recursive: true })
    writeFileSync(join(base, version, "omo"), version)
  }
}

async function spawnRuntimeProcess(execPath: string, scriptPath: string) {
  const proc = Bun.spawn(
    [execPath, "-c", 'printf "READY\\n"; read line; exec "$1" "$2"', "_", process.execPath, scriptPath],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  )
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  const deadline = Date.now() + 10_000
  while (!buffered.includes("READY\n")) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) {
      proc.kill()
      throw new Error(`second process did not become ready within 10s (stdout=${JSON.stringify(buffered)})`)
    }
    const chunk = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>((resolve) =>
        setTimeout(() => resolve({ done: true, value: undefined }), remaining),
      ),
    ])
    if (chunk.done || !chunk.value) {
      proc.kill()
      throw new Error(`second process exited before READY (stdout=${JSON.stringify(buffered)})`)
    }
    buffered += decoder.decode(chunk.value, { stream: true })
  }
  return {
    proc,
    releaseAndCollect: async () => {
      const stdin = proc.stdin as import("bun").FileSink
      stdin.write("GO\n")
      await stdin.end()
      let rest = buffered
      while (true) {
        const next = await reader.read()
        if (next.done) break
        rest += decoder.decode(next.value, { stream: true })
      }
      rest += decoder.decode()
      const stderr = await new Response(proc.stderr as ReadableStream<Uint8Array>).text()
      return { exitCode: await proc.exited, stdout: rest, stderr }
    },
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-runtime-prune-proc-"))
})

afterEach(() => removeTree(root))

describe("pruneProvisionedRuntimes real second process (#17672)", () => {
  if (process.platform === "win32") return

  test("#given a real second process running from the real path #when pruning through a symlinked ~/.omo #then the runtime survives and loads a module after prune", async () => {
    // given
    const realHome = join(root, "real-home")
    const scratchHome = join(root, "scratch-home")
    const realRoot = join(realHome, ".omo", "binary-runtime")
    provision(realRoot, "5.1.101", "5.1.154", "5.1.167", "5.1.181")
    mkdirSync(scratchHome, { recursive: true })
    symlinkSync(join(realHome, ".omo"), join(scratchHome, ".omo"))
    const linkRoot = join(scratchHome, ".omo", "binary-runtime")

    const exePath = join(realRoot, "5.1.154", "omo")
    copyFileSync("/bin/sh", exePath)
    chmodSync(exePath, 0o755)
    writeFileSync(join(realRoot, "5.1.154", "lazy-dep.mjs"), 'export const tag = "loaded-after-prune-17672"\n')
    const loadScript = join(realRoot, "5.1.154", "load-after-prune.mjs")
    writeFileSync(loadScript, 'const mod = await import("./lazy-dep.mjs"); console.log("LOADED:" + mod.tag);\n')

    const second = await spawnRuntimeProcess(exePath, loadScript)
    try {
      // when
      const result = pruneProvisionedRuntimes({ root: linkRoot, current: "5.1.181" })
      // then
      expect(result.removed).toEqual(["5.1.101"])
      expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
      expect(existsSync(join(realRoot, "5.1.154", "lazy-dep.mjs"))).toBe(true)
      const outcome = await second.releaseAndCollect()
      expect(outcome.exitCode).toBe(0)
      expect(outcome.stdout).toContain("LOADED:loaded-after-prune-17672")
    } finally {
      second.proc.kill()
      await second.proc.exited.catch(() => {})
    }
  })

  test("#given a real second process launched through a symlinked ~/.omo #when pruning through the real root #then the runtime survives and loads a module after prune", async () => {
    // given
    const realHome = join(root, "real-home-rev")
    const scratchHome = join(root, "scratch-home-rev")
    const realRoot = join(realHome, ".omo", "binary-runtime")
    provision(realRoot, "5.1.101", "5.1.154", "5.1.167", "5.1.181")
    mkdirSync(scratchHome, { recursive: true })
    symlinkSync(join(realHome, ".omo"), join(scratchHome, ".omo"))
    const linkRoot = join(scratchHome, ".omo", "binary-runtime")

    const realExe = join(realRoot, "5.1.154", "omo")
    copyFileSync("/bin/sh", realExe)
    chmodSync(realExe, 0o755)
    writeFileSync(join(realRoot, "5.1.154", "lazy-dep.mjs"), 'export const tag = "loaded-after-reverse-prune"\n')
    const loadScript = join(realRoot, "5.1.154", "load-after-prune.mjs")
    writeFileSync(loadScript, 'const mod = await import("./lazy-dep.mjs"); console.log("LOADED:" + mod.tag);\n')

    const second = await spawnRuntimeProcess(join(linkRoot, "5.1.154", "omo"), loadScript)
    try {
      // when
      const result = pruneProvisionedRuntimes({ root: realRoot, current: "5.1.181" })
      // then
      expect(result.removed).toEqual(["5.1.101"])
      expect(result.kept.toSorted()).toEqual(["5.1.154", "5.1.167"])
      const outcome = await second.releaseAndCollect()
      expect(outcome.exitCode).toBe(0)
      expect(outcome.stdout).toContain("LOADED:loaded-after-reverse-prune")
    } finally {
      second.proc.kill()
      await second.proc.exited.catch(() => {})
    }
  })

  test("#given a dead pruner leftover .prune tree still used by a real second process #when pruning #then the in-use .prune tree survives", async () => {
    // given
    const realRoot = join(root, "real-home-leftover", ".omo", "binary-runtime")
    provision(realRoot, "5.1.154", "5.1.181")
    const exePath = join(realRoot, "5.1.154", "omo")
    copyFileSync("/bin/sh", exePath)
    chmodSync(exePath, 0o755)
    const leftoverName = `.prune-5.1.154-${0x7ffffffe}`
    writeFileSync(join(realRoot, "5.1.154", "lazy-dep.mjs"), 'export const tag = "leftover-survived"\n')
    writeFileSync(
      join(realRoot, "5.1.154", "load-after-prune.mjs"),
      'const mod = await import("./lazy-dep.mjs"); console.log("LOADED:" + mod.tag);\n',
    )

    const second = await spawnRuntimeProcess(exePath, join(realRoot, leftoverName, "load-after-prune.mjs"))
    try {
      renameSync(join(realRoot, "5.1.154"), join(realRoot, leftoverName))
      // when
      pruneProvisionedRuntimes({ root: realRoot, current: "5.1.181" })
      // then
      expect(existsSync(join(realRoot, leftoverName, "lazy-dep.mjs"))).toBe(true)
      const outcome = await second.releaseAndCollect()
      expect(outcome.exitCode).toBe(0)
      expect(outcome.stdout).toContain("LOADED:leftover-survived")
    } finally {
      second.proc.kill()
      await second.proc.exited.catch(() => {})
    }
  })
})
