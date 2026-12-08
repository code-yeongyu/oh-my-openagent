import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { loadOmoConfig } from "../index"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(user: string, project: string): { readonly homeDir: string; readonly cwd: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-allowed-providers-"))
  roots.push(root)
  const homeDir = join(root, "home")
  const cwd = join(homeDir, "work", "project")
  mkdirSync(join(homeDir, ".omo"), { recursive: true })
  mkdirSync(join(cwd, ".omo"), { recursive: true })
  writeFileSync(join(homeDir, ".omo", "omo.jsonc"), user)
  writeFileSync(join(cwd, ".omo", "omo.jsonc"), project)
  return { homeDir, cwd }
}

const load = (paths: { readonly homeDir: string; readonly cwd: string }) =>
  loadOmoConfig({ cwd: paths.cwd, env: { HOME: paths.homeDir }, platform: "linux", harness: "senpi" })

// omo#10378: task.allowedProviders is parsed, and a project layer can only narrow the user's list, never widen it.
describe("loadOmoConfig task.allowedProviders", () => {
  test("#given no layer sets it #when loading #then it stays unset", () => {
    const { config, diagnostics } = load(fixture(`{}`, `{}`))
    expect(diagnostics).toEqual([])
    expect(config.task?.allowedProviders).toBeUndefined()
  })

  test("#given a user list and a wider project list #when loading #then the project cannot add a provider", () => {
    const { config, diagnostics } = load(
      fixture(
        `{ "task": { "allowedProviders": ["opencodex"] } }`,
        `{ "task": { "allowedProviders": ["opencodex", "opengateway"] } }`,
      ),
    )
    expect(diagnostics).toEqual([])
    expect(config.task?.allowedProviders).toEqual(["opencodex"])
  })

  test("#given only a project list #when loading #then it applies", () => {
    const { config } = load(fixture(`{}`, `{ "task": { "allowedProviders": ["anthropic"] } }`))
    expect(config.task?.allowedProviders).toEqual(["anthropic"])
  })

  // Fail closed: a set but malformed allowlist allows nothing rather than falling back to every provider.
  test("#given a value that is not a list of provider ids #when loading #then it is diagnosed and allows no provider", () => {
    const { config, diagnostics } = load(fixture(`{ "task": { "allowedProviders": "opencodex" } }`, `{}`))
    expect(diagnostics.length).toBeGreaterThan(0)
    expect(config.task?.allowedProviders).toEqual([])
  })
})
