import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import { buildRespawnManagedSpec, buildSpawnSpecV1 } from "../../manager/manager-helpers"
import { createInProcessManagedRunner } from "../../manager/runner"
import type { ManagedStartSpec } from "../../manager/types"
import { createTaskRecord } from "../../state"
import { parseOptionalSpawnSpec } from "../../store/record-blocks-parse"
import type { ChildSpec } from "../in-process"
import { createChildResourceLoader } from "./child-loader"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
beforeAll(async () => {
  await loadSenpiBarrel()
})

function checkoutAndClone() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-child-context-")))
  roots.push(root)
  const repoRoot = join(root, "work", "repo")
  const clone = join(root, "clones", "m")
  const agentDir = join(root, "agent")
  for (const dir of [repoRoot, clone, agentDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(root, "work", "AGENTS.md"), "above\n")
  writeFileSync(join(repoRoot, "AGENTS.md"), "repo\n")
  writeFileSync(join(clone, "AGENTS.md"), "repo\n")
  return { root, repoRoot, clone, agentDir, origin: { cwd: repoRoot, repoRoot } }
}

async function load(cwd: string, agentDir: string, contextFiles: ChildSpec["contextFiles"]) {
  const senpi = await loadSenpiBarrel()
  const settingsManager = senpi.SettingsManager.create(cwd, agentDir, { projectTrusted: false })
  const loader = createChildResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    ...(contextFiles === undefined ? {} : { contextFiles }),
  })
  await loader.reload()
  return loader
}

async function filesOf(...args: Parameters<typeof load>) {
  return (await load(...args)).getAgentsFiles().agentsFiles.map(({ path, content }) => ({ path, content }))
}

describe("#given a child in a clone of a checkout", () => {
  test("#when it loads #then repository files are the clone's and files above are the checkout's", async () => {
    const { root, clone, agentDir, origin } = checkoutAndClone()

    expect(await filesOf(clone, agentDir, { origin })).toEqual([
      { path: join(root, "work", "AGENTS.md"), content: "above\n" },
      { path: join(clone, "AGENTS.md"), content: "repo\n" },
    ])
  })

  test("#when the clone's file was changed before a resume #then the clone's text is read", async () => {
    const { clone, agentDir, origin } = checkoutAndClone()
    writeFileSync(join(clone, "AGENTS.md"), "changed in the clone\n")

    expect(await filesOf(clone, agentDir, { origin })).toContainEqual({
      path: join(clone, "AGENTS.md"),
      content: "changed in the clone\n",
    })
  })

  for (const lost of ["the checkout was deleted", "the record names no checkout"]) {
    test(`#when ${lost} before a resume #then only the clone's own file is read, nothing beyond stopAt`, async () => {
      const { root, repoRoot, clone, agentDir, origin } = checkoutAndClone()
      writeFileSync(join(root, "AGENTS.md"), "beyond stopAt\n")
      writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ contextFiles: { stopAt: join(root, "work") } }))
      if (lost === "the checkout was deleted") rmSync(repoRoot, { recursive: true })
      const known = lost === "the checkout was deleted" ? origin : { cwd: clone, repoRoot: clone }

      expect(await filesOf(clone, agentDir, { origin: known })).toEqual([
        { path: join(clone, "AGENTS.md"), content: "repo\n" },
      ])
    })
  }

  test("#when only the start folder is gone before a resume #then the files above the repository are still read", async () => {
    const { root, repoRoot, clone, agentDir } = checkoutAndClone()

    expect(await filesOf(clone, agentDir, { origin: { cwd: join(repoRoot, "pkg"), repoRoot } })).toEqual([
      { path: join(root, "work", "AGENTS.md"), content: "above\n" },
      { path: join(clone, "AGENTS.md"), content: "repo\n" },
    ])
  })

  test.skipIf(process.platform === "win32")(
    "#when the file above the repository links into it #then no other file of the linked folder replaces it",
    async () => {
      const { root, repoRoot, clone, agentDir, origin } = checkoutAndClone()
      for (const tree of [repoRoot, clone]) {
        mkdirSync(join(tree, "docs"))
        writeFileSync(join(tree, "docs", "shared.md"), "shared\n")
        writeFileSync(join(tree, "docs", "AGENTS.md"), "docs only\n")
      }
      rmSync(join(root, "work", "AGENTS.md"))
      symlinkSync(join(repoRoot, "docs", "shared.md"), join(root, "work", "AGENTS.md"))

      expect(await filesOf(clone, agentDir, { origin })).toEqual([
        { path: join(root, "work", "AGENTS.md"), content: "shared\n" },
        { path: join(clone, "AGENTS.md"), content: "repo\n" },
      ])
    },
  )

  test("#when the child renamed its file before a resume #then its own text is read under the new name", async () => {
    const { clone, agentDir, origin } = checkoutAndClone()
    rmSync(join(clone, "AGENTS.md"))
    writeFileSync(join(clone, "CLAUDE.md"), "renamed by the child\n")

    expect(await filesOf(clone, agentDir, { origin })).toContainEqual({
      path: join(clone, "CLAUDE.md"),
      content: "renamed by the child\n",
    })
  })

  test("#when an ignored override is missing in the clone #then it still replaces the clone's file", async () => {
    const { root, repoRoot, clone, agentDir, origin } = checkoutAndClone()
    writeFileSync(join(repoRoot, "AGENTS.override.md"), "override\n")

    expect(await filesOf(clone, agentDir, { origin })).toEqual([
      { path: join(root, "work", "AGENTS.md"), content: "above\n" },
      { path: join(clone, "AGENTS.md"), content: "override\n" },
    ])
  })

  test("#when the child added an override before a resume #then the override alone is read for that folder", async () => {
    const { root, clone, agentDir, origin } = checkoutAndClone()
    writeFileSync(join(clone, "AGENTS.md"), "changed in the clone\n")
    writeFileSync(join(clone, "AGENTS.override.md"), "override of the child\n")

    expect(await filesOf(clone, agentDir, { origin })).toEqual([
      { path: join(root, "work", "AGENTS.md"), content: "above\n" },
      { path: join(clone, "AGENTS.override.md"), content: "override of the child\n" },
    ])
  })

  test.skipIf(process.platform === "win32")(
    "#when the global file links into the repository #then it is named by its path in the clone",
    async () => {
      const { root, repoRoot, clone, agentDir, origin } = checkoutAndClone()
      symlinkSync(join(repoRoot, "AGENTS.md"), join(agentDir, "AGENTS.md"))

      expect(await filesOf(clone, agentDir, { origin })).toEqual([
        { path: join(clone, "AGENTS.md"), content: "repo\n" },
        { path: join(root, "work", "AGENTS.md"), content: "above\n" },
      ])
    },
  )

  test.skipIf(process.platform === "win32")(
    "#when the clone's file became a named pipe #then it is not opened",
    async () => {
      const { repoRoot, clone, agentDir, origin } = checkoutAndClone()
      rmSync(join(clone, "AGENTS.md"))
      execFileSync("mkfifo", [join(clone, "AGENTS.md")])

      expect(await filesOf(clone, agentDir, { origin })).toContainEqual({
        path: join(repoRoot, "AGENTS.md"),
        content: "repo\n",
      })
    },
  )

  test.skipIf(process.platform === "win32")(
    "#when the clone's file became a link out of the clone #then the link is not followed",
    async () => {
      const { root, repoRoot, clone, agentDir, origin } = checkoutAndClone()
      writeFileSync(join(root, "outside.md"), "outside\n")
      rmSync(join(clone, "AGENTS.md"))
      symlinkSync(join(root, "outside.md"), join(clone, "AGENTS.md"))

      const files = await filesOf(clone, agentDir, { origin })

      expect(files.map((file) => file.content)).not.toContain("outside\n")
      expect(files).toContainEqual({ path: join(repoRoot, "AGENTS.md"), content: "repo\n" })
    },
  )

  for (const old of [false, true]) {
    test(`#when a record is read back after a restart, written before the origin was kept: ${old} #then the child is known to run in a clone`, () => {
      const { clone, origin } = checkoutAndClone()
      const spec: ManagedStartSpec = {
        taskId: "st_00000001",
        cwd: clone,
        stateDir: "/state",
        prompt: "work",
        depth: 1,
        parentSessionId: "parent",
        rootSessionId: "parent",
        ...(old ? {} : { contextOrigin: origin }),
      }
      const isolation = { backend: "rcopy", merged_dir: clone, base_dir: clone, mode: "patch", apply: true }
      const spawn_spec = parseOptionalSpawnSpec(
        JSON.parse(JSON.stringify({ spawn_spec: { ...buildSpawnSpecV1(spec), isolation } })),
      )
      const record = createTaskRecord({
        parent_session_id: "parent",
        root_session_id: "parent",
        depth: 1,
        execution_mode: "in-process",
        model: "faux/m",
        notify_on_terminal: false,
      })

      const rebuilt = buildRespawnManagedSpec(
        { ...record, ...(spawn_spec === undefined ? {} : { spawn_spec }) },
        "/state",
      )

      expect(rebuilt).toMatchObject({
        ok: true,
        spec: { contextOrigin: old ? { cwd: clone, repoRoot: clone } : origin },
      })
    })
  }
})

describe("#given a folder with instruction files", () => {
  test("#when a child without the contextFiles option loads #then it reads none", async () => {
    const { repoRoot, agentDir } = checkoutAndClone()

    expect(await filesOf(repoRoot, agentDir, undefined)).toEqual([])
  })

  test("#when an untrusted folder's child reads them #then it reads what an untrusted root session reads and loads no extension", async () => {
    const { repoRoot, agentDir } = checkoutAndClone()
    for (const config of [".omo", ".senpi", ".pi"]) {
      await Bun.write(join(repoRoot, config, "extensions", "probe.ts"), "throw new Error('folder code ran')\n")
    }

    const [reading, blind] = await Promise.all([load(repoRoot, agentDir, {}), load(repoRoot, agentDir, undefined)])

    const senpi = await loadSenpiBarrel()
    const settingsManager = senpi.SettingsManager.create(repoRoot, agentDir, { projectTrusted: false })
    const root = new senpi.DefaultResourceLoader({ cwd: repoRoot, agentDir, settingsManager, noExtensions: true })
    await root.reload()
    expect(root.getAgentsFiles().agentsFiles).toHaveLength(2)
    expect(reading.getAgentsFiles().agentsFiles).toEqual(root.getAgentsFiles().agentsFiles)
    expect(reading.getExtensions().errors).toEqual([])
    expect(reading.getExtensions().extensions.map((entry) => entry.path)).toEqual(
      blind.getExtensions().extensions.map((entry) => entry.path),
    )
  })

  for (const [access, told] of [
    ["read", {}],
    ["skip", undefined],
    ["denied", "denied"],
  ] as const) {
    test(`#when the parent session's access to context files is ${access} #then its child is told the same`, async () => {
      const seen: ChildSpec[] = []
      const runner = createInProcessManagedRunner(
        {
          start: (spec) => {
            seen.push(spec)
            return Promise.reject(new Error("captured"))
          },
        },
        () => ({}),
        () => access,
      )

      await runner
        .start({
          taskId: "st_00000001",
          cwd: "/work",
          stateDir: "/state",
          prompt: "work",
          depth: 1,
          parentSessionId: "parent",
          rootSessionId: "parent",
        })
        .catch(() => undefined)

      expect(seen.map((spec) => spec.contextFiles)).toEqual([told])
    })
  }
})
