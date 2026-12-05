import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import { createBundledSkillsComponent } from "./index"

const context: ComponentContext = {
  logger: { info() {}, warn() {}, error() {} },
  config: { getFlag: () => undefined },
}
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bundled-skills-enabled-"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function skill(dir: string, name: string): string {
  const file = join(dir, name, "SKILL.md")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `---\nname: ${name}\ndescription: fixture skill\n---\n${name}\n`)
  return file
}

async function discover(config: Record<string, unknown> | undefined) {
  const bundled = join(root, "bundled")
  const files = Object.fromEntries(["git", "ultrawork", "visual-qa"].map((name) => [name, skill(bundled, name)]))
  const cwd = join(root, "project")
  mkdirSync(join(cwd, ".omo"), { recursive: true })
  if (config !== undefined) writeFileSync(join(cwd, ".omo", "omo.jsonc"), JSON.stringify(config))
  const pi = new FakeExtensionAPI()
  createBundledSkillsComponent({ env: { HOME: join(root, "home") }, skillsDir: bundled }).register(pi, context)
  return { result: await pi.dispatch("resources_discover", { cwd }), files }
}

describe("enabled_skills (#15613)", () => {
  test("#given no allow-list #when discovering #then every bundled skill is contributed and senpi gets no list", async () => {
    const { result, files } = await discover(undefined)
    expect(result).toEqual([{ skillPaths: [files["git"], files["ultrawork"], files["visual-qa"]] }])
  })

  test("#given an allow-list #when discovering #then senpi gets it as its one gate and only listed bundled skills are contributed", async () => {
    const { result, files } = await discover({
      enabled_skills: ["git-master", "dori-own", "visual-qa"],
      disabled_skills: ["visual-qa"],
    })
    // git-master is the alias of the bundled git; a name omo does not bundle (an assistant's own skill) stays on the
    // list so senpi lists it; disabled_skills still removes a name.
    expect(result).toEqual([{ skillPaths: [files["git"]], skillAllowList: ["git", "dori-own"] }])
  })

  test("#given an allow-list in the base and the [native] block #when discovering #then they narrow to their intersection", async () => {
    const { result } = await discover({
      enabled_skills: ["git", "ultrawork"],
      "[native]": { enabled_skills: ["ultrawork"] },
    })
    expect(result).toEqual([{ skillPaths: [expect.stringContaining("ultrawork")], skillAllowList: ["ultrawork"] }])
  })
})
