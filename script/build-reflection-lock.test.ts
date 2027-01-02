import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bundle } from "./build-remote-sdk-bundle"
import { OUTPUTS } from "./build-remote-sdk"
import { buildReflectionLock } from "./build-reflection-lock"

test("the omo doctor reflection lock bundle matches the shared decision", async () => {
  await buildReflectionLock(true)
})

test("#given a pending save #when the native SDK takes the writer lock #then Node finishes recovery before writing", async () => {
  // given
  const dir = mkdtempSync(join(tmpdir(), "sdk-recovery-"))
  const repo = join(dir, "repo")
  const marker = join(repo, ".git/omo-reflection-publication")
  const packages = join(import.meta.dir, "../packages")
  try {
    const sdk = OUTPUTS.find((item) => item.name === "omo-sdk")
    if (!sdk) throw Error("SDK entry missing")
    const source = await bundle(packages, { ...sdk, entry: "../memory-core/src/locks/index.ts" })
    writeFileSync(join(dir, "locks.mjs"), source)
    const runtime = "reflection-lock.generated.js"
    copyFileSync(join(packages, "omo-native/bin/lib", runtime), join(dir, runtime))
    mkdirSync(join(dir, "runtime/locks"), { recursive: true })
    execFileSync("git", ["init", "-q", repo])
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
    const commit = () =>
      git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-qm", "save")
    commit()
    const base = git("rev-parse", "HEAD")
    commit()
    const id = "12345678-1234-4234-8234-123456789abc"
    writeFileSync(
      marker,
      JSON.stringify({
        head: base,
        commit: git("rev-parse", "HEAD"),
        prepared: "omo-index-" + id,
        folder: "omo-kept/run/" + id,
        size: 1,
        hash: "0".repeat(64),
      }),
    )
    // when
    const write = `
      import { withLock, createLockRecord } from "./locks.mjs"
      import { existsSync } from "node:fs"
      await withLock("runtime/locks/memory-write.lock", await createLockRecord("memory-write"), async () => {
        if (existsSync(process.argv[1])) throw Error("Save is still pending")
        console.log("ready")
      })`
    const output = execFileSync("node", ["--input-type=module", "-e", write, marker], { cwd: dir, encoding: "utf8" })
    // then
    expect(output.trim()).toBe("ready")
    expect(existsSync(marker)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
