import { afterEach, expect, it } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { executeSessionStartHook } from "../src/hook.ts"
import { defaultWorkerSteps, readBootstrapState, runBootstrapWorker } from "../src/worker.ts"

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function marketplaceFixture() {
  const root = await mkdtemp(join(tmpdir(), "omo-bootstrap-checker-"))
  roots.push(root)
  const pluginRoot = join(root, "plugin")
  const pluginData = join(root, "data")
  const env = { PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: pluginData, CODEX_HOME: join(root, "home") }
  const cli = join(pluginRoot, "components", "comment-checker", "dist")
  await mkdir(cli, { recursive: true })
  await writeFile(join(cli, "cli.js"), "")
  await mkdir(join(pluginRoot, ".codex-plugin"))
  await writeFile(join(pluginRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ version: "1.2.3" }))
  await mkdir(join(pluginData, "bootstrap"), { recursive: true })
  const statePath = join(pluginData, "bootstrap", "state.json")
  const hook = () => executeSessionStartHook({ env, spawnWorker: () => {}, writeNotice: () => {} })
  return { env, hook, root, statePath }
}

it("#given an older completed setup #when the checker is missing #then only it is provisioned and reused", async () => {
  const { env, hook, root, statePath } = await marketplaceFixture()
  const degraded = [{ component: "ast_grep", reason: "offline" }]
  await writeFile(statePath, JSON.stringify({ completedForVersion: "1.2.3", degraded }))
  const binary = process.platform === "win32" ? "comment-checker.exe" : "comment-checker"
  const dir = join(env.PLUGIN_DATA, "comment-checker", "0.8.0", `${process.platform}-${process.arch}`)
  await mkdir(join(dir, binary), { recursive: true })
  expect((await hook()).action).toBe("spawned")
  await rm(join(dir, binary), { recursive: true })
  if (process.platform !== "win32") {
    await writeFile(join(dir, binary), "not executable")
    await chmod(join(dir, binary), 0o644)
  }
  await writeFile(join(root, binary), "fixture")
  const archive = execFileSync("tar", ["-czf", "-", binary], { cwd: root })
  const steps = defaultWorkerSteps({
    commentChecker: {
      fetchImpl: async () => new Response(new Uint8Array(archive)),
      sha256: createHash("sha256").update(archive).digest("hex"),
    },
  })

  expect((await hook()).action).toBe("spawned")
  const result = await runBootstrapWorker({ env, steps })

  expect(result.ran).toBe(true)
  expect((await readBootstrapState(statePath)).degraded).toEqual(degraded)
  expect(await readdir(dir)).toEqual([binary])
  expect(await readFile(join(dir, binary), "utf8")).toBe("fixture")
  expect((await hook()).action).toBe("skip-completed")
})

it("#given an offline marketplace #when the worker fails to download #then it degrades once per version", async () => {
  const { env, hook, statePath } = await marketplaceFixture()
  await writeFile(statePath, JSON.stringify({ completedForVersion: "1.2.3" }))
  const steps = defaultWorkerSteps({
    commentChecker: {
      fetchImpl: async () => {
        throw new Error("offline")
      },
    },
  })

  await runBootstrapWorker({ env, steps })

  const state = await readBootstrapState(statePath)
  expect(state.lastStatus).toBe("degraded")
  expect(state.degraded?.[0]?.component).toBe("comment-checker")
  expect(state.degraded?.[0]?.reason).toContain("offline")
  expect((await hook()).action).toBe("skip-completed")
})

it("#given a packaged checker #when only the checker step runs #then it skips download and leaves setup pending", async () => {
  const { env, hook, statePath } = await marketplaceFixture()
  const pkg = join(env.PLUGIN_ROOT, "node_modules", "@code-yeongyu", "comment-checker")
  const binary = process.platform === "win32" ? "comment-checker.exe" : "comment-checker"
  await mkdir(join(pkg, "bin"), { recursive: true })
  await writeFile(join(pkg, "package.json"), "{}")
  await writeFile(join(pkg, "bin", binary), "packaged")
  const steps = defaultWorkerSteps({
    commentChecker: {
      fetchImpl: async () => {
        throw new Error("unexpected download")
      },
    },
  })

  await runBootstrapWorker({ env, steps, argv: ["--only", "comment-checker"] })

  const state = await readBootstrapState(statePath)
  expect(state.lastStatus).toBe("success")
  expect(state.completedForVersion).toBeUndefined()
  expect((await hook()).action).toBe("spawned")
})
