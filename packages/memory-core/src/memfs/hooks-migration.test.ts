import { afterEach, describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { GitMemoryRepo, useMemoryHookMigration } from "../git"
import { installHooks, migrateMemoryHooks, resolveHooksDir } from "./hooks"
import { createRepo, removeTempDirs, run, tempDir } from "./hooks.test-support"

const CHECKER = { execPath: "/opt/omo it's/bun", script: "/opt/omo/memory-run-supervisor.mjs" }
const FOREIGN = "#!/bin/sh\necho 'my own hook'\nexit 0\n"
const USER_PRE_COMMIT = "#!/bin/sh\necho 'user pre-commit'\nexit 0\n"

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

  it("#given a pre-commit the user wrote #when migrated, installed, or a memory write commits #then it is reported foreign and its bytes are untouched", async () => {
    const repo = new GitMemoryRepo({
      dir: join(await tempDir("memory-hooks-user-pre-commit-"), "repo"),
      agentId: "agent",
    })
    await repo.init({ authorName: "OmO Agent" })
    installHooks(repo.dir)
    const preCommit = join(resolveHooksDir(repo.dir), "pre-commit")
    await writeFile(preCommit, USER_PRE_COMMIT, { mode: 0o755 })
    const mode = (await stat(preCommit)).mode

    expect(migrateMemoryHooks(repo.dir).find(({ name }) => name === "pre-commit")?.status).toBe("foreign")
    expect(installHooks(repo.dir).find(({ name }) => name === "pre-commit")?.status).toBe("foreign")
    // The omo-senpi memory wiring registers the migration, so every commit a writer makes runs it first.
    const release = useMemoryHookMigration(migrateMemoryHooks)
    try {
      await writeFile(join(repo.dir, "note.md"), "A note.\n")
      await repo.commitWrite(["note.md"], "write a note", {
        agentId: "agent",
        authorName: "OmO Agent",
        authorEmail: "agent@omo.local",
      })
    } finally {
      release()
    }

    expect((await repo.log({ limit: 1 }))[0]?.subject).toBe("write a note")
    expect(await readFile(preCommit, "utf8")).toBe(USER_PRE_COMMIT)
    expect((await stat(preCommit)).mode).toBe(mode)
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
