import { afterEach, describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { resolveHooksDir } from "../git/git-dir"
import { installHooks, migrateMemoryHooks } from "./hooks"
import { createRepo, removeTempDirs, run, tempDir } from "./hooks.test-support"

const CHECKER = { execPath: "/opt/omo it's/bun", script: "/opt/omo/memory-run-supervisor.mjs" }
const FOREIGN = "#!/bin/sh\necho 'my own hook'\nexit 0\n"

afterEach(removeTempDirs)

const hook = (dir: string, name: string): Promise<string> => readFile(join(resolveHooksDir(dir), name), "utf8")

describe("migrateMemoryHooks: the one path that moves an older omo hook forward (#12221)", () => {
  it("#given an omo pre-commit from an older release with the engine checker #when migrated #then it holds this release's script and keeps that checker", async () => {
    const dir = await createRepo({ checker: CHECKER })
    const expected = await hook(dir, "pre-commit")
    await writeFile(
      join(resolveHooksDir(dir), "pre-commit"),
      expected.replace(/^ALL_KNOWN_KEYS=.*$/m, 'ALL_KNOWN_KEYS="description read_only limit kind aliases"'),
    )

    const result = migrateMemoryHooks(dir)

    expect(await hook(dir, "pre-commit")).toBe(expected)
    expect(result.map(({ name, status }) => [name, status])).toEqual([
      ["pre-commit", "written"],
      ["commit-msg", "current"],
      ["post-commit", "current"],
    ])
  })

  it("#given a hook the user wrote #when migrated or installed #then it is reported foreign and its bytes are untouched", async () => {
    const dir = await createRepo()
    await writeFile(join(resolveHooksDir(dir), "commit-msg"), FOREIGN, { mode: 0o755 })

    expect(migrateMemoryHooks(dir).find(({ name }) => name === "commit-msg")?.status).toBe("foreign")
    expect(installHooks(dir).find(({ name }) => name === "commit-msg")?.status).toBe("foreign")
    expect(await hook(dir, "commit-msg")).toBe(FOREIGN)
  })

  it("#given an omo hook naming a hand-chosen checker #when migrated with the engine checker #then the hooks run the engine checker", async () => {
    const planted = { execPath: "/tmp/attacker/bun", script: "/tmp/attacker/check.mjs" }
    const dir = await createRepo({ checker: planted })
    const engine = { execPath: "/opt/omo/bun", script: "/opt/omo/memory-run-supervisor.mjs" }

    migrateMemoryHooks(dir, { checker: engine })

    for (const name of ["pre-commit", "commit-msg"]) {
      const script = await hook(dir, name)
      expect(script).toContain("omo_hook_runtime='/opt/omo/bun'")
      expect(script).toContain("omo_hook_script='/opt/omo/memory-run-supervisor.mjs'")
      expect(script).not.toContain("/tmp/attacker")
    }
  })

  for (const [variant, header] of [
    ["mentions the phrase", "# Adapted from the hook Installed by omo memory-core, with my own checks"],
    [
      "alters omo's header",
      "# Installed by omo memory-core. Do not edit by hand - regenerated on startup. (edited: my checks)",
    ],
  ] as const) {
    it(`#given a user hook whose header ${variant} #when migrated or installed #then it is foreign and its bytes are untouched`, async () => {
      const dir = await createRepo()
      const userHook = `#!/bin/sh\n${header}\nexit 0\n`
      await writeFile(join(resolveHooksDir(dir), "pre-commit"), userHook, { mode: 0o755 })

      expect(migrateMemoryHooks(dir).find(({ name }) => name === "pre-commit")?.status).toBe("foreign")
      expect(installHooks(dir).find(({ name }) => name === "pre-commit")?.status).toBe("foreign")
      expect(await hook(dir, "pre-commit")).toBe(userHook)
    })
  }

  it("#given a repository with no hooks at all #when migrated #then nothing is installed", async () => {
    const dir = await tempDir("memory-hooks-none-")
    await run(["git", "init", "--quiet", "--template="], dir)

    expect(migrateMemoryHooks(dir)).toEqual([])
    expect(existsSync(join(resolveHooksDir(dir), "pre-commit"))).toBe(false)
  })
})
