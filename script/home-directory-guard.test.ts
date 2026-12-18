/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { parseSync } from "oxc-parser"

// Architecture contract (#15526): Bun's os.homedir() keeps the HOME the process started with, so production code
// resolves the home through userHomeDir() (packages/utils/src/home-directory.ts), never os.homedir() directly.

const ROOT = resolve(import.meta.dir, "..")

const PRODUCTION = [
  /^packages\/[^/]+\/(?:src|bin)\//,
  /^packages\/omo-native\/[^/]+\.ts$/,
  /^packages\/omo-codex\/plugin\/(?:components\/[^/]+\/src|shared\/src|scripts)\//,
  /^bin\//,
  /^postinstall\.mjs$/,
]
const NOT_PRODUCTION =
  /(?:\.(?:test|spec|test-support)\.|\.d\.[cm]?ts$|\.generated\.|\/(?:test|tests|__tests__|testing|fixtures|__fixtures__|test-support)\/)/
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/

const NODE_HONORS_HOME = "runs and is tested only under Node, whose os.homedir() reads HOME on every call"
const CODEX_COMPONENT = `standalone Codex component compiled with rootDir=src, so it cannot import the resolver; ${NODE_HONORS_HOME}`

const ALLOWED: readonly { readonly prefix: string; readonly reason: string }[] = [
  { prefix: "packages/utils/src/home-directory.ts", reason: "the resolver itself" },
  {
    prefix: "packages/omo-native/bin/lib/agent-dir.js",
    reason: "plain-JS twin of the resolver: bin/ ships unbuilt and cannot import TypeScript",
  },
  {
    prefix: "packages/lsp-core/",
    reason:
      "npm-built by lsp-daemon, lsp-tools-mcp and the Codex lsp component, which cannot resolve workspace packages; its Bun callers pass the home",
  },
  { prefix: "packages/lsp-daemon/", reason: `vendored npm package that ${NODE_HONORS_HOME}` },
  {
    prefix: "packages/mcp-client-core/src/skill-mcp-manager/env-grants-store.ts",
    reason: "vendored byte copy of senpi's env-grants store, pinned by env-grants-store-drift.test.ts",
  },
  {
    prefix: "packages/omo-native/remote-cold-wake.ts",
    reason:
      "omo remote CLI file under architecture rule G2 (remote-cli-imports.test.ts), which admits node:* and the remote module only",
  },
  {
    prefix: "packages/senpi-desktop-engine/src/acquire.ts",
    reason:
      "desktop package boundary (scripts/desktop-package-boundaries.test.mjs) admits senpi-desktop-* edges only; omo's caller passes cacheDir resolved with userHomeDir",
  },
  { prefix: "packages/omo-codex/plugin/components/comment-checker/src/", reason: CODEX_COMPONENT },
  { prefix: "packages/omo-codex/plugin/components/git-bash/src/", reason: CODEX_COMPONENT },
  { prefix: "packages/omo-codex/plugin/components/lsp/src/", reason: CODEX_COMPONENT },
  { prefix: "packages/omo-codex/plugin/components/rules/src/", reason: CODEX_COMPONENT },
  { prefix: "packages/omo-codex/plugin/components/ulw-loop/src/", reason: CODEX_COMPONENT },
  {
    prefix: "packages/omo-codex/plugin/scripts/",
    reason: `plain-Node scripts shipped verbatim in the Codex plugin; ${NODE_HONORS_HOME}`,
  },
  { prefix: "postinstall.mjs", reason: "npm lifecycle script shipped verbatim, run as a fresh Node process" },
]

type Node = { readonly type?: unknown; readonly start?: number; readonly [key: string]: unknown }

const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null

const OS_MODULES = new Set(["os", "node:os"])

const isOsRequire = (node: unknown): boolean =>
  isNode(node) &&
  node.type === "CallExpression" &&
  isNode(node["callee"]) &&
  node["callee"]["name"] === "require" &&
  Array.isArray(node["arguments"]) &&
  OS_MODULES.has(String(isNode(node["arguments"][0]) ? node["arguments"][0]["value"] : ""))

const propertyName = (node: unknown): unknown => (isNode(node) ? (node["name"] ?? node["value"]) : undefined)

function directHomedirUses(file: string, source: string): number[] {
  const { program } = parseSync(file, source)
  const osBindings = new Set<string>()
  const uses: number[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (!isNode(value)) return
    if (
      value.type === "ImportDeclaration" &&
      isNode(value["source"]) &&
      OS_MODULES.has(String(value["source"]["value"]))
    ) {
      for (const specifier of Array.isArray(value["specifiers"]) ? value["specifiers"] : []) {
        if (!isNode(specifier)) continue
        if (specifier.type === "ImportSpecifier" && propertyName(specifier["imported"]) === "homedir")
          uses.push(specifier.start ?? 0)
        else if (isNode(specifier["local"])) osBindings.add(String(specifier["local"]["name"]))
      }
      return
    }
    if (value.type === "MemberExpression" && propertyName(value["property"]) === "homedir") {
      const object = value["object"]
      if ((isNode(object) && osBindings.has(String(object["name"]))) || isOsRequire(object)) uses.push(value.start ?? 0)
    }
    if (value.type === "VariableDeclarator" && isOsRequire(value["init"]) && isNode(value["id"])) {
      const properties = value["id"]["properties"]
      for (const property of Array.isArray(properties) ? properties : [])
        if (isNode(property) && propertyName(property["key"]) === "homedir") uses.push(property.start ?? 0)
    }
    for (const [key, child] of Object.entries(value)) if (key !== "start" && key !== "end") visit(child)
  }
  visit(program)
  return uses
}

const lineOf = (source: string, offset: number): number => source.slice(0, offset).split("\n").length

function productionFiles(): string[] {
  const listed = Bun.spawnSync(["git", "ls-files", "--cached", "-z"], { cwd: ROOT })
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr.toString()}`)
  return listed.stdout
    .toString()
    .split("\0")
    .filter((file) => SOURCE.test(file) && !NOT_PRODUCTION.test(file) && PRODUCTION.some((root) => root.test(file)))
}

function directUsesByFile(): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const file of productionFiles()) {
    const source = readFileSync(resolve(ROOT, file), "utf8")
    if (!source.includes("homedir")) continue
    const uses = directHomedirUses(file, source)
    if (uses.length > 0)
      found.set(
        file,
        uses.map((offset) => `${file}:${lineOf(source, offset)}`),
      )
  }
  return found
}

describe("home directory guard (#15526)", () => {
  test("#given each spelling of a direct os.homedir use #when scanned #then every one is reported", () => {
    const direct = [
      `import { homedir } from "node:os"\nexport const a = homedir()`,
      `import { homedir as osHome } from "os"\nexport const a = osHome()`,
      `import * as os from "node:os"\nexport const a = os.homedir()`,
      `import os from "os"\nexport const a = os.homedir`,
      `const { homedir } = require("node:os")`,
      `export const a = require("os").homedir()`,
    ]
    for (const source of direct) expect(directHomedirUses("fixture.ts", source)).toHaveLength(1)
  })

  test("#given the resolver and the OS user record #when scanned #then nothing is reported", () => {
    const allowed = [
      `import { userHomeDir } from "@oh-my-opencode/utils/home-directory"\nexport const a = userHomeDir()`,
      `import { userInfo } from "node:os"\nexport const a = userInfo().homedir`,
      `import os from "node:os"\nexport const a = os.userInfo().homedir`,
      `export const facts = { homedir: () => "/home/x" }\nexport const a = facts.homedir()`,
    ]
    for (const source of allowed) expect(directHomedirUses("fixture.ts", source)).toEqual([])
  })

  test("#given production source #when scanned #then only allowlisted files use os.homedir directly", () => {
    const offenders = [...directUsesByFile()]
      .filter(([file]) => !ALLOWED.some(({ prefix }) => file.startsWith(prefix)))
      .flatMap(([, uses]) => uses)
    expect(offenders).toEqual([])
  })

  test("#given the allowlist #when scanned #then every entry still covers a direct use", () => {
    const files = [...directUsesByFile().keys()]
    const stale = ALLOWED.filter(({ prefix }) => !files.some((file) => file.startsWith(prefix))).map(
      ({ prefix }) => prefix,
    )
    expect(stale).toEqual([])
  })
})
