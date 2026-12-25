// given / when / then
import { describe, expect, test } from "bun:test"
import { existsSync, statSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"
import {
  createSkillsRuntimeFeature,
  type SkillsRuntimeRegistration,
} from "../src/features/skills-runtime.ts"

function makeCtx(projectDir = "/tmp", logs?: string[]): FeatureContext {
  return {
    log: (msg: string) => { logs?.push(msg) },
    location: { directory: projectDir, worktree: projectDir },
    options: {},
    config: {},
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: projectDir, dataDir: projectDir, projectDir },
    injector: { async inject() { return { status: "failed" as const } }, async isActive() { return false } },
    services: new Map(),
    deferStartupWork: () => {},
  }
}

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, ...rel.split("/"))
    await mkdir(join(path, ".."), { recursive: true })
    await writeFile(path, body)
  }
}

const MASS_ULW_TREE: Record<string, string> = {
  "SKILL.md": "# mass-ulw test body\n",
  "references/planning.md": "# Planning\nplan body\n",
  "references/nested/deep.md": "deep reference\n",
  "scripts/x.sh": "#!/bin/sh\necho hi\n",
  "scripts/tests/nested-skip.md": "nested tests must not materialize\n",
  "scripts/x.test.ts": "test files must not materialize\n",
  "assets/note.txt": "asset note\n",
  "extra-root.md": "root file\n",
  "tests/skip.md": "tests must not materialize\n",
  "test/skip.md": "test dir must not materialize\n",
  "node_modules/pkg/index.js": "dependency must not materialize\n",
  ".git/config": "vcs must not materialize\n",
}

// Injected root holds only mass-ulw; staged and shared roots are empty tmp
// dirs so no other skill resolves and only mass-ulw can materialize.
async function setupMassUlw(base: string): Promise<{ injected: string; destRoot: string }> {
  const injected = join(base, "injected")
  const destRoot = join(base, "config-skills")
  await writeTree(join(injected, "mass-ulw"), MASS_ULW_TREE)
  return { injected, destRoot }
}

describe("skills-runtime subtree materialization", () => {
  test("#given source tree with references/scripts/assets and excluded dirs #when init runs #then subtree lands in config skills root, host SKILL.md and local dest files untouched", async () => {
    const base = await mkdtemp(join(tmpdir(), "omo-port-materialize-"))
    const stagedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-staged-"))
    const sharedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-shared-"))
    try {
      const { injected, destRoot } = await setupMassUlw(base)
      // Host-managed SKILL.md and a stale local file already at the dest;
      // a stale planning.md proves hash-differing files get overwritten.
      await writeTree(join(destRoot, "mass-ulw"), {
        "SKILL.md": "HOST_MANAGED_BODY\n",
        "references/planning.md": "STALE_PLANNING\n",
        "references/local-only.md": "local file, never deleted\n",
      })
      const logs: string[] = []
      const registration = (await createSkillsRuntimeFeature({
        skillsRoot: injected, stagedRoot, sharedSkillsRoot: sharedRoot, configSkillsRoot: destRoot,
      }).init(makeCtx(base, logs))) as SkillsRuntimeRegistration
      const destSkill = join(destRoot, "mass-ulw")
      expect(await readFile(join(destSkill, "references/planning.md"), "utf8")).toBe("# Planning\nplan body\n")
      expect(await readFile(join(destSkill, "references/nested/deep.md"), "utf8")).toBe("deep reference\n")
      expect(await readFile(join(destSkill, "scripts/x.sh"), "utf8")).toBe("#!/bin/sh\necho hi\n")
      expect(await readFile(join(destSkill, "assets/note.txt"), "utf8")).toBe("asset note\n")
      expect(await readFile(join(destSkill, "extra-root.md"), "utf8")).toBe("root file\n")
      expect(existsSync(join(destSkill, "tests"))).toBe(false)
      expect(existsSync(join(destSkill, "test"))).toBe(false)
      expect(existsSync(join(destSkill, "node_modules"))).toBe(false)
      expect(existsSync(join(destSkill, ".git"))).toBe(false)
      expect(existsSync(join(destSkill, "scripts/tests"))).toBe(false)
      expect(existsSync(join(destSkill, "scripts/x.test.ts"))).toBe(false)
      expect(await readFile(join(destSkill, "SKILL.md"), "utf8")).toBe("HOST_MANAGED_BODY\n")
      expect(await readFile(join(destSkill, "references/local-only.md"), "utf8")).toBe("local file, never deleted\n")
      expect(registration.materializeFailures).toEqual([])
      // planning (updated) + deep + x.sh + note + extra-root; SKILL.md skipped.
      expect(registration.materializedFiles).toBe(5)
    } finally {
      await rm(base, { recursive: true, force: true })
      await rm(stagedRoot, { recursive: true, force: true })
      await rm(sharedRoot, { recursive: true, force: true })
    }
  })

  test("#given already-materialized dest #when init runs again #then nothing is copied and mtimes stay; changed source copies exactly the changed file", async () => {
    const base = await mkdtemp(join(tmpdir(), "omo-port-materialize-idem-"))
    const stagedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-idem-staged-"))
    const sharedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-idem-shared-"))
    try {
      const { injected, destRoot } = await setupMassUlw(base)
      const deps = { skillsRoot: injected, stagedRoot, sharedSkillsRoot: sharedRoot, configSkillsRoot: destRoot }
      const first = (await createSkillsRuntimeFeature(deps).init(makeCtx(base))) as SkillsRuntimeRegistration
      expect(first.materializedFiles).toBe(5)
      const planningDest = join(destRoot, "mass-ulw", "references/planning.md")
      const mtimeBefore = statSync(planningDest).mtimeMs
      const second = (await createSkillsRuntimeFeature(deps).init(makeCtx(base))) as SkillsRuntimeRegistration
      expect(second.materializedFiles).toBe(0)
      expect(second.materializeFailures).toEqual([])
      expect(statSync(planningDest).mtimeMs).toBe(mtimeBefore)
      await writeFile(join(injected, "mass-ulw", "references/planning.md"), "# Planning v2\n")
      const third = (await createSkillsRuntimeFeature(deps).init(makeCtx(base))) as SkillsRuntimeRegistration
      expect(third.materializedFiles).toBe(1)
      expect(await readFile(planningDest, "utf8")).toBe("# Planning v2\n")
    } finally {
      await rm(base, { recursive: true, force: true })
      await rm(stagedRoot, { recursive: true, force: true })
      await rm(sharedRoot, { recursive: true, force: true })
    }
  })

  test("#given config skills root equals the injected skills root #when init runs #then dest==source skips materialization entirely", async () => {
    const base = await mkdtemp(join(tmpdir(), "omo-port-materialize-self-"))
    const stagedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-self-staged-"))
    const sharedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-self-shared-"))
    try {
      const { injected } = await setupMassUlw(base)
      const registration = (await createSkillsRuntimeFeature({
        skillsRoot: injected, stagedRoot, sharedSkillsRoot: sharedRoot, configSkillsRoot: injected,
      }).init(makeCtx(base))) as SkillsRuntimeRegistration
      expect(registration.materializedFiles).toBe(0)
      expect(registration.materializeFailures).toEqual([])
      expect(await readFile(join(injected, "mass-ulw", "SKILL.md"), "utf8")).toBe("# mass-ulw test body\n")
      expect(await readFile(join(injected, "mass-ulw", "references/planning.md"), "utf8")).toBe("# Planning\nplan body\n")
    } finally {
      await rm(base, { recursive: true, force: true })
      await rm(stagedRoot, { recursive: true, force: true })
      await rm(sharedRoot, { recursive: true, force: true })
    }
  })

  test("#given config skills root path is a plain file #when init runs #then failures are counted and logged, init still returns the registration", async () => {
    const base = await mkdtemp(join(tmpdir(), "omo-port-materialize-fail-"))
    const stagedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-fail-staged-"))
    const sharedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-fail-shared-"))
    try {
      const { injected } = await setupMassUlw(base)
      const fileRoot = join(base, "not-a-dir")
      await writeFile(fileRoot, "plain file where a dir is needed\n")
      const logs: string[] = []
      const registration = (await createSkillsRuntimeFeature({
        skillsRoot: injected, stagedRoot, sharedSkillsRoot: sharedRoot, configSkillsRoot: fileRoot,
      }).init(makeCtx(base, logs))) as SkillsRuntimeRegistration
      expect(registration.materializedFiles).toBe(0)
      expect(registration.materializeFailures.length).toBeGreaterThan(0)
      expect(registration.materializeFailures.every((f) => f.startsWith("mass-ulw/"))).toBe(true)
      expect(logs.join("\n")).toContain("materialization failures")
    } finally {
      await rm(base, { recursive: true, force: true })
      await rm(stagedRoot, { recursive: true, force: true })
      await rm(sharedRoot, { recursive: true, force: true })
    }
  })

  test("#given no configSkillsRoot override #when init runs #then dest derives from XDG_CONFIG_HOME via resolveOpencodeRoots", async () => {
    const base = await mkdtemp(join(tmpdir(), "omo-port-materialize-default-"))
    const stagedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-default-staged-"))
    const sharedRoot = await mkdtemp(join(tmpdir(), "omo-port-materialize-default-shared-"))
    const savedXdg = process.env.XDG_CONFIG_HOME
    const savedConfigDir = process.env.OPENCODE_CONFIG_DIR
    try {
      const { injected } = await setupMassUlw(base)
      const xdgConfig = join(base, "xdg-config")
      process.env.XDG_CONFIG_HOME = xdgConfig
      delete process.env.OPENCODE_CONFIG_DIR
      const registration = (await createSkillsRuntimeFeature({
        skillsRoot: injected, stagedRoot, sharedSkillsRoot: sharedRoot,
      }).init(makeCtx(base))) as SkillsRuntimeRegistration
      expect(registration.materializeFailures).toEqual([])
      expect(await readFile(join(xdgConfig, "opencode", "skills", "mass-ulw", "references/planning.md"), "utf8")).toBe("# Planning\nplan body\n")
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = savedXdg
      if (savedConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = savedConfigDir
      await rm(base, { recursive: true, force: true })
      await rm(stagedRoot, { recursive: true, force: true })
      await rm(sharedRoot, { recursive: true, force: true })
    }
  })
})
