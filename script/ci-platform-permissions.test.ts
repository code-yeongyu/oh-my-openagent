import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

// ci-platform.yml calls ci.yml as a reusable workflow. A called job may not ask for more GITHUB_TOKEN permission than
// the caller grants, or GitHub fails the whole run at startup with no job (run 49330503266 after #16806 added a job
// asking for actions: write). This pins the caller's grant to cover every permission ci.yml or one of its jobs asks for.

type Permissions = Record<string, string>
const LEVEL: Readonly<Record<string, number>> = { none: 0, read: 1, write: 2 }

function load(path: string): Record<string, unknown> {
  return Bun.YAML.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as Record<string, unknown>
}

function permissionsOf(value: unknown): Permissions {
  if (value === undefined) return {}
  if (typeof value !== "object" || value === null) throw new Error(`unreadable permissions: ${JSON.stringify(value)}`)
  return value as Permissions
}

function requested(): { readonly where: string; readonly scope: string; readonly level: string }[] {
  const ci = load("../.github/workflows/ci.yml")
  const jobs = ci["jobs"] as Record<string, Record<string, unknown>>
  return [
    ["ci.yml", permissionsOf(ci["permissions"])] as const,
    ...Object.entries(jobs).map(([name, job]) => [`ci.yml/${name}`, permissionsOf(job["permissions"])] as const),
  ].flatMap(([where, permissions]) => Object.entries(permissions).map(([scope, level]) => ({ where, scope, level })))
}

describe("ci-platform.yml grants what the ci.yml it calls asks for", () => {
  test("#given ci.yml's workflow and job permissions #when compared with ci-platform.yml's grant #then none exceeds it", () => {
    // #given
    const grant = permissionsOf(load("../.github/workflows/ci-platform.yml")["permissions"])

    // #when
    const exceeding = requested().filter(
      ({ scope, level }) => (LEVEL[level] ?? 3) > (LEVEL[grant[scope] ?? "none"] ?? 0),
    )

    // #then
    expect(exceeding).toEqual([])
  })

  test("#given a called job that asks for a scope the caller does not grant #when compared #then it is reported", () => {
    // #given
    const grant: Permissions = { contents: "write", "pull-requests": "write" }

    // #when
    const exceeding = [{ where: "ci.yml/macos-start-watchdog", scope: "actions", level: "write" }].filter(
      ({ scope, level }) => (LEVEL[level] ?? 3) > (LEVEL[grant[scope] ?? "none"] ?? 0),
    )

    // #then
    expect(exceeding.map((entry) => entry.where)).toEqual(["ci.yml/macos-start-watchdog"])
  })
})
