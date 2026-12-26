import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import * as fsPromises from "node:fs/promises"
import { chmod, lstat, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { cleanupCodexConfig } from "./codex-cleanup-config"
import { updateCodexConfig } from "./codex-config-toml"

const roots: string[] = []

async function codexHome(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omo-codex-config-mode-"))
  roots.push(root)
  return root
}

function update(configPath: string, pluginNames: readonly string[] = ["omo"]): Promise<void> {
  return updateCodexConfig({
    configPath,
    repoRoot: "/repo/packages/omo-codex",
    marketplaceName: "debug",
    marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
    pluginNames,
  })
}

async function modeOf(path: string): Promise<number> {
  return (await stat(path)).mode & 0o777
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

// Windows has no owner, group and other mode bits.
describe.skipIf(process.platform === "win32")("config.toml file mode", () => {
  test("#given an owner-only file #when its content changes #then it stays owner-only", async () => {
    const configPath = join(await codexHome(), "config.toml")
    await writeFile(configPath, 'model = "gpt-5"\n', { mode: 0o600 })

    await update(configPath)

    expect(await readFile(configPath, "utf8")).toContain("omo@debug")
    expect(await modeOf(configPath)).toBe(0o600)
  })

  test("#given an up-to-date file #when it is updated again #then it is not rewritten", async () => {
    const configPath = join(await codexHome(), "config.toml")
    await writeFile(configPath, 'model = "gpt-5"\n', { mode: 0o600 })
    await update(configPath)
    const before = await stat(configPath)
    const content = await readFile(configPath, "utf8")

    try {
      setSystemTime(new Date(Date.now() + 60_000))
      await update(configPath)
    } finally {
      setSystemTime()
    }

    const after = await stat(configPath)
    expect(await readFile(configPath, "utf8")).toBe(content)
    expect([after.ino, after.mtimeMs, after.mode]).toEqual([before.ino, before.mtimeMs, before.mode])
  })

  test("#given no file yet #when it is created #then it is owner-only", async () => {
    const configPath = join(await codexHome(), "config.toml")

    await update(configPath)

    expect(await modeOf(configPath)).toBe(0o600)
  })

  test("#given a changed file #when the temporary file is created #then it is owner-only from the start", async () => {
    const root = await codexHome()
    const configPath = join(root, "config.toml")
    await writeFile(configPath, 'model = "gpt-5"\n', { mode: 0o600 })
    const created: number[] = []
    const original = fsPromises.writeFile
    const spy = spyOn(fsPromises, "writeFile").mockImplementation(async (path, data, options) => {
      await original(path, data, options)
      if (String(path).includes(".tmp-config.toml")) created.push(await modeOf(String(path)))
    })

    try {
      await update(configPath)
    } finally {
      spy.mockRestore()
    }

    expect(created).toEqual([0o600])
    expect(await readdir(root)).toEqual(["config.toml"])
  })

  test.each([
    ["is up to date", true],
    ["needs a change", false],
  ])(
    "#given a file open to group and others that %s #when it is updated #then it is owner-only again",
    async (_, current) => {
      const configPath = join(await codexHome(), "config.toml")
      await writeFile(configPath, 'model = "gpt-5"\n')
      if (current) await update(configPath)
      await chmod(configPath, 0o644)
      const before = await stat(configPath)
      const content = await readFile(configPath, "utf8")

      await update(configPath)

      expect(await modeOf(configPath)).toBe(0o600)
      if (!current) return
      const after = await stat(configPath)
      expect(await readFile(configPath, "utf8")).toBe(content)
      expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs])
    },
  )

  test("#given a symlinked file #when it is updated #then the link stays and its target is owner-only", async () => {
    const root = await codexHome()
    const target = join(root, "dotfiles.toml")
    const configPath = join(root, "config.toml")
    await writeFile(target, 'model = "gpt-5"\n')
    await chmod(target, 0o644)
    await symlink(target, configPath)

    await update(configPath)

    expect((await lstat(configPath)).isSymbolicLink()).toBe(true)
    expect(await modeOf(target)).toBe(0o600)
  })

  test.each([
    ["an existing file", true],
    ["no file yet", false],
  ])("#given %s #when the superuser updates it #then the owner is set before it takes its place", async (_, exists) => {
    const root = await codexHome()
    const configPath = join(root, "config.toml")
    if (exists) await writeFile(configPath, 'model = "gpt-5"\n')
    const { uid, gid } = await stat(exists ? configPath : root)
    const owned: unknown[] = []
    const getuid = spyOn(process, "getuid")
    getuid.mockReturnValue(0)
    const chown = spyOn(fsPromises, "lchown").mockImplementation(async (path, ...owner) => {
      owned.push([String(path).startsWith(join(root, ".tmp-config.toml")), ...owner])
    })

    try {
      await update(configPath)
    } finally {
      getuid.mockRestore()
      chown.mockRestore()
    }

    expect(owned).toEqual([[true, uid, gid]])
  })

  test.each([
    { nlink: 1, mode: 0o644, handedOver: true, backup: "handed over" },
    { nlink: 1, mode: 0o600, handedOver: false, backup: "kept" },
    { nlink: 2, mode: 0o644, handedOver: false, backup: "not touched" },
  ])(
    "#given the superuser's own file and backup, $nlink name(s), mode $mode #when the superuser updates #then the backup is $backup",
    async ({ nlink, mode, handedOver, backup: outcome }) => {
      const root = await codexHome()
      const configPath = join(root, "config.toml")
      const backup = join(root, "config.toml.backup-2026-12-01T10-11-12-345Z")
      await writeFile(configPath, 'model = "gpt-5"\n')
      await writeFile(backup, 'model = "gpt-5"\n')
      const { uid, gid } = await stat(root)
      const owners = new Map<string, unknown>()
      const real = { stat: fsPromises.stat, lstat: fsPromises.lstat }
      const asSuperuser = (method: "stat" | "lstat") =>
        spyOn(fsPromises, method).mockImplementation(async (path) => {
          const stats = await real[method](path)
          return path === root
            ? stats
            : Object.assign(stats, { uid: 0, gid: 0, nlink, mode: (stats.mode & ~0o777) | mode })
        })
      const spies = [asSuperuser("stat"), asSuperuser("lstat"), spyOn(process, "getuid"), spyOn(fsPromises, "lchown")]
      spies[2]?.mockReturnValue(0)
      spies[3]?.mockImplementation(async (path, ...owner) => {
        owners.set(String(path).includes(".tmp-") ? "config" : String(path), owner)
      })

      try {
        await update(configPath)
      } finally {
        for (const spy of spies) spy.mockRestore()
      }

      const owner = handedOver ? [uid, gid] : [0, 0]
      expect(owners.get("config")).toEqual(owner)
      expect(owners.get(backup)).toEqual(outcome === "not touched" ? undefined : owner)
    },
  )

  test("#given an up-to-date file whose mode cannot be changed #when it is updated #then the update still succeeds", async () => {
    const configPath = join(await codexHome(), "config.toml")
    await update(configPath)
    await chmod(configPath, 0o644)
    const refused = spyOn(fsPromises, "chmod").mockImplementation(async () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" })
    })

    try {
      await update(configPath)
      expect(refused).toHaveBeenCalledTimes(1)
    } finally {
      refused.mockRestore()
    }
  })

  test("#given backups of earlier clean-ups #when the config is updated #then only their mode changes, and nothing else beside them", async () => {
    const root = await codexHome()
    const backup = join(root, "config.toml.backup-2026-12-01T10-11-12-345Z")
    const kept = ["config.toml.backup-mine", "config.toml.old", "auth.toml"].map((name) => join(root, name))
    const outside = join(await codexHome(), "elsewhere.toml")
    for (const path of [backup, outside, ...kept]) {
      await writeFile(path, 'model = "gpt-5"\n')
      await chmod(path, 0o644)
    }
    await symlink(outside, join(root, "config.toml.backup-2026-12-02T10-11-12-345Z"))
    const before = await stat(backup)

    await update(join(root, "config.toml"))

    const after = await stat(backup)
    expect(await modeOf(backup)).toBe(0o600)
    expect([after.ino, after.mtimeMs, after.uid]).toEqual([before.ino, before.mtimeMs, before.uid])
    expect(await Promise.all([outside, ...kept].map(modeOf))).toEqual([0o644, 0o644, 0o644, 0o644])
  })

  test("#given a managed file #when it is cleaned up #then the file and its backup are owner-only", async () => {
    const configPath = join(await codexHome(), "config.toml")
    await writeFile(configPath, 'model = "gpt-5"\n\n[marketplaces.sisyphuslabs]\nsource = "x"\n')
    await chmod(configPath, 0o644)

    const result = await cleanupCodexConfig(configPath, undefined)

    expect(result.changed).toBe(true)
    expect(await modeOf(configPath)).toBe(0o600)
    expect(await modeOf(result.backupPath ?? "")).toBe(0o600)
  })
})
