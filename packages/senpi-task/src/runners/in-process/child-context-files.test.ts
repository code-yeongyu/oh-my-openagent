import { afterEach, beforeAll, describe, expect, test } from "bun:test"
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

  test("#when the checkout was deleted before a resume #then the clone's own file is still read", async () => {
    const { root, clone, agentDir, origin } = checkoutAndClone()
    rmSync(join(root, "work", "repo"), { recursive: true })

    expect(await filesOf(clone, agentDir, { origin })).toContainEqual({
      path: join(clone, "AGENTS.md"),
      content: "repo\n",
    })
  })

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

  test("#when its record is read back after a restart #then the respawned child keeps the checkout as its origin", () => {
    const { clone, origin } = checkoutAndClone()
    const spec: ManagedStartSpec = {
      taskId: "st_00000001",
      cwd: clone,
      stateDir: "/state",
      prompt: "work",
      depth: 1,
      parentSessionId: "parent",
      rootSessionId: "parent",
      contextOrigin: origin,
    }
    const spawn_spec = parseOptionalSpawnSpec(JSON.parse(JSON.stringify({ spawn_spec: buildSpawnSpecV1(spec) })))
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

    expect(rebuilt).toMatchObject({ ok: true, spec: { contextOrigin: origin } })
  })
})

describe("#given a folder with instruction files", () => {
  test("#when a child without the contextFiles option loads #then it reads none", async () => {
    const { repoRoot, agentDir } = checkoutAndClone()

    expect(await filesOf(repoRoot, agentDir, undefined)).toEqual([])
  })

  test("#when an untrusted folder's child reads them #then no extension of that folder is loaded", async () => {
    const { repoRoot, agentDir } = checkoutAndClone()
    for (const config of [".omo", ".senpi", ".pi"]) {
      mkdirSync(join(repoRoot, config, "extensions"), { recursive: true })
      writeFileSync(join(repoRoot, config, "extensions", "probe.ts"), "throw new Error('folder code ran')\n")
    }

    const [reading, blind] = await Promise.all([load(repoRoot, agentDir, {}), load(repoRoot, agentDir, undefined)])

    expect(reading.getAgentsFiles().agentsFiles).toHaveLength(2)
    expect(reading.getExtensions().errors).toEqual([])
    expect(reading.getExtensions().extensions.map((entry) => entry.path)).toEqual(
      blind.getExtensions().extensions.map((entry) => entry.path),
    )
  })

  for (const reads of [true, false]) {
    test(`#when the parent session may read context files: ${reads} #then its child is told the same`, async () => {
      const seen: ChildSpec[] = []
      const runner = createInProcessManagedRunner(
        {
          start: (spec) => {
            seen.push(spec)
            return Promise.reject(new Error("captured"))
          },
        },
        () => ({}),
        () => reads,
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

      expect(seen.map((spec) => spec.contextFiles)).toEqual([reads ? {} : undefined])
    })
  }
})
