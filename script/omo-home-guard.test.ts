/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { parseSync } from "oxc-parser"

import { ROOT, productionFiles } from "./production-sources"

// Architecture contract (#17049): OMO_HOME relocates everything omo keeps under the user's `~/.omo`, so production code
// resolves a home `.omo` path through omoHomeDir() (packages/utils/src/home-directory.ts, plain-JS twin
// packages/omo-native/bin/lib/agent-dir.js), never by joining ".omo" onto a home directory itself. One hand-built
// `join(home, ".omo")` is enough for an app-bundled omo to read or write the user's own omo state.

const INLINE = "cannot import the resolver, so it reads OMO_HOME itself before falling back to the home `.omo`"

const ALLOWED: readonly { readonly prefix: string; readonly reason: string }[] = [
  { prefix: "packages/utils/src/home-directory.ts", reason: "the resolver itself" },
  { prefix: "packages/omo-native/bin/lib/agent-dir.js", reason: "plain-JS twin of the resolver" },
  {
    prefix: "packages/omo-config-core/src/loader/paths.ts",
    reason: `posix twin of the resolver (resolveOmoHomeDir): the core package keeps no workspace dependencies`,
  },
  { prefix: "packages/omo-config-core/src/loader/telemetry-switch.ts", reason: INLINE },
  { prefix: "packages/lsp-daemon/src/paths.ts", reason: `vendored npm package; ${INLINE}` },
  { prefix: "packages/senpi-desktop-engine/src/release-download.ts", reason: `desktop package boundary; ${INLINE}` },
  { prefix: "packages/omo-codex/plugin/shared/src/config-migration.ts", reason: `Codex plugin source; ${INLINE}` },
  {
    prefix: "packages/memory-core/src/remote-projection/layout.ts",
    reason: "a remote target's HOME, where the projection lands on that machine; not this process's omo home",
  },
  {
    prefix: "packages/omo-senpi/src/components/agent-home/dev-build-runtime.ts",
    reason: "names the account's released omo homes so a dev build refuses to migrate them; it only compares paths",
  },
]

type Node = { readonly type?: unknown; readonly start?: number; readonly end?: number; readonly [key: string]: unknown }

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null

const PATH_CALLS = new Set(["join", "resolve"])
const HOME_EXPRESSION = /home|homedir|HOME|USERPROFILE/i

const calleeName = (callee: unknown): unknown =>
  isNode(callee)
    ? callee.type === "MemberExpression" && isNode(callee["property"])
      ? callee["property"]["name"]
      : callee["name"]
    : undefined

const isOmoSegment = (node: unknown): boolean =>
  isNode(node) &&
  (node.type === "Literal" || node.type === "StringLiteral") &&
  typeof node["value"] === "string" &&
  (node["value"] === ".omo" || node["value"].startsWith(".omo/"))

/** Offsets of path joins that put `.omo` straight onto an expression naming a home directory. */
function homeOmoJoins(file: string, source: string): number[] {
  const { program } = parseSync(file, source)
  const joins: number[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (!isNode(value)) return
    if (value.type === "CallExpression" && PATH_CALLS.has(String(calleeName(value["callee"])))) {
      const args = Array.isArray(value["arguments"]) ? value["arguments"] : []
      args.forEach((arg, index) => {
        const base = args[index - 1]
        if (index > 0 && isOmoSegment(arg) && isNode(base) && HOME_EXPRESSION.test(source.slice(base.start, base.end)))
          joins.push(value.start ?? 0)
      })
    }
    for (const [key, child] of Object.entries(value)) if (key !== "start" && key !== "end") visit(child)
  }
  visit(program)
  return joins
}

const lineOf = (source: string, offset: number): number => source.slice(0, offset).split("\n").length

function joinsByFile(): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const file of productionFiles()) {
    const source = readFileSync(resolve(ROOT, file), "utf8")
    if (!source.includes(".omo")) continue
    const joins = homeOmoJoins(file, source)
    if (joins.length > 0)
      found.set(
        file,
        joins.map((offset) => `${file}:${lineOf(source, offset)}`),
      )
  }
  return found
}

describe("omo home guard (#17049)", () => {
  test("#given each spelling of a home .omo join #when scanned #then every one is reported", () => {
    const direct = [
      `import { join } from "node:path"\nexport const a = join(home, ".omo", "account-state")`,
      `import { join } from "node:path"\nexport const a = join(userHomeDir(), ".omo")`,
      `import path from "node:path"\nexport const a = path.join(homeDir, ".omo/agent")`,
      `import { posix } from "node:path"\nexport const a = posix.join(options.homeDir, ".omo", "x")`,
      `import { resolve } from "node:path"\nexport const a = resolve(env.HOME ?? env.USERPROFILE, ".omo")`,
    ]
    for (const source of direct) expect(homeOmoJoins("fixture.ts", source)).toHaveLength(1)
  })

  test("#given the resolver and project-local .omo dirs #when scanned #then nothing is reported", () => {
    const allowed = [
      `import { join } from "node:path"\nexport const a = join(omoHomeDir(), "account-state")`,
      `import { join } from "node:path"\nexport const a = join(directory, ".omo", "plans")`,
      `import { join } from "node:path"\nexport const a = join(repoRoot, ".omo/evidence")`,
    ]
    for (const source of allowed) expect(homeOmoJoins("fixture.ts", source)).toEqual([])
  })

  test("#given production source #when scanned #then only allowlisted files join .omo onto a home", () => {
    const offenders = [...joinsByFile()]
      .filter(([file]) => !ALLOWED.some(({ prefix }) => file.startsWith(prefix)))
      .flatMap(([, joins]) => joins)
    expect(offenders).toEqual([])
  })

  test("#given the allowlist #when scanned #then every entry still covers a home .omo join", () => {
    const files = [...joinsByFile().keys()]
    const stale = ALLOWED.filter(({ prefix }) => !files.some((file) => file.startsWith(prefix))).map(
      ({ prefix }) => prefix,
    )
    expect(stale).toEqual([])
  })
})
