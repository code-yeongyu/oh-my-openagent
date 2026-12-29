import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { validatePluginConfig } from "../config/validate"

// omo#10378: the omo-opencode edition reads task.allowedProviders from omo.json as the loader collects it - only
// narrowed by a project file - so no view can widen it.
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function load(user: string, project: string) {
  const root = mkdtempSync(join(tmpdir(), "omo-oc-allowed-"))
  roots.push(root)
  const home = join(root, "home")
  const cwd = join(home, "work", "project")
  mkdirSync(join(home, ".omo"), { recursive: true })
  mkdirSync(join(cwd, ".omo"), { recursive: true })
  writeFileSync(join(home, ".omo", "omo.jsonc"), user)
  writeFileSync(join(cwd, ".omo", "omo.jsonc"), project)
  return validatePluginConfig(cwd, { HOME: home }).config
}

describe("omo-opencode task.allowedProviders", () => {
  test("#given no layer sets it #when loaded #then it is unset", () => {
    expect(load("{}", "{}").task?.allowedProviders).toBeUndefined()
  })

  test("#given a user list and a wider project list, [opencode] block included #when loaded #then only the intersection applies", () => {
    const config = load(
      `{ "task": { "allowedProviders": ["opencodex", "anthropic"] } }`,
      `{ "task": { "allowedProviders": ["opencodex", "opengateway"] }, "[opencode]": { "task": { "allowedProviders": ["opengateway", "opencodex"] } } }`,
    )
    expect(config.task?.allowedProviders).toEqual(["opencodex"])
  })
})
