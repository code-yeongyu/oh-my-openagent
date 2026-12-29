/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseSync } from "oxc-parser"

/**
 * AST-backed structural guard against recurring Windows MSYS2 bash/git workflow-test failures (#14805, #15495, #16310).
 *
 * 1. Every `test`/`it` in a non-allowlisted `script/*.test.{ts,mjs}` that spawns bash (directly or via a local helper)
 *    must live inside a Windows-guarded `describe.skipIf(...)` or be Windows-guarded itself (`POSIX_WORKFLOW_ONLY` /
 *    `win32`). Only tests whose target shell script or contract genuinely executes on Windows belong in the allowlist.
 * 2. No `script/` test or fixture may set `GIT_CONFIG_GLOBAL` to `"/dev/null"`, which overrides the test preload's
 *    `#11742` config and lets git >= 2.47 spawn detached `git maintenance run --auto` writers into scratch repos (#15495).
 * 3. Every `env: { ... }` / `const env = { ... }` object literal in a bash-spawning `script/` test is checked
 *    individually: setting `PATH` without spreading a safe base env (`process.env`, `windowsProcessEnv()`,
 *    `windowsBaseEnv()`, `fixture.gitEnv`, `hermeticBashEnv(...)`, `hermeticGitEnv(...)`, etc.) or setting
 *    `TEMP` + `TMP` + `TMPDIR` is forbidden unless passed directly to `runReleaseBash` / `runWorkflowBash` /
 *    `runWorkflowBashAsync` (which inject them).
 * 4. Non-allowlisted bash-spawning files must not execute top-level `mkdtempSync`, `createGitOrigin`, unguarded
 *    `bash`/`sh`/`git` subprocesses, or top-level `beforeAll`/`afterAll` teardown on Windows (in Bun, module-level
 *    code and top-level `beforeAll`/`afterAll` still run even when every test is inside `describe.skipIf(true)`).
 */

const SCRIPT_DIR = import.meta.dir

// Only tests whose target shell script or fixture contract genuinely executes on Windows CI runners.
const WINDOWS_BASH_TEST_ALLOWLIST = new Set([
  // .github/scripts/write-job-summary.sh runs with `shell: bash` on windows-latest in ci.yml.
  "ci-job-summary-workflow.test.ts",
  // macos-signing-workflow.test.ts intentionally runs pure CLI argument-parsing cases on every platform with bash
  // (`anyBashTest`), while its macOS toolchain tests remain skipped on win32 (`posixBashTest`).
  "macos-signing-workflow.test.ts",
  // publish-platform.yml `build` job runs its Check release assets & Rust staging steps on windows-latest.
  "publish-release-platform-workflow.test.ts",
  // Cross-platform regression tests for runReleaseBash / runWorkflowBash / runWorkflowBashAsync (#14805, #16310).
  "publish-step-temp.test.ts",
])

const TEST_FILE = /\.test\.(?:ts|mjs)$/
const WIN_GUARD_RE = /\bPOSIX_WORKFLOW_ONLY\b|win32|!posix\b/
const WIN_SHORT_CIRCUIT_OR_RE = /\bPOSIX_WORKFLOW_ONLY\b|process\.platform\s*===?\s*["']win32["']/
const WIN_SHORT_CIRCUIT_AND_RE = /!\s*POSIX_WORKFLOW_ONLY\b|process\.platform\s*!==?\s*["']win32["']/
const ENV_SAFE_SPREAD_RE =
  /^(?:process\.env|windowsProcessEnv\(\)|windowsBaseEnv\(\)|env|fixture\.gitEnv|hermeticBashEnv\(|hermeticGitEnv\()/

type AstNode = {
  readonly type?: string
  readonly start?: number
  readonly end?: number
  readonly [key: string]: unknown
}

const isNode = (value: unknown): value is AstNode =>
  typeof value === "object" && value !== null && typeof (value as AstNode).type === "string"

function sliceNode(source: string, node: unknown): string {
  if (!isNode(node) || typeof node.start !== "number" || typeof node.end !== "number") return ""
  return source.slice(node.start, node.end)
}

function lineOf(source: string, offset: number | undefined): number {
  if (typeof offset !== "number") return 1
  let line = 1
  for (let i = 0; i < offset; i++) if (source[i] === "\n") line += 1
  return line
}

function keyName(node: unknown): string {
  if (!isNode(node)) return ""
  if (node.type === "Identifier") return String(node["name"] ?? "")
  if (node.type === "Literal") return String(node["value"] ?? "")
  return ""
}

function calleeName(callee: unknown): string {
  if (!isNode(callee)) return ""
  if (callee.type === "Identifier") return String(callee["name"] ?? "")
  if (callee.type === "MemberExpression") return keyName(callee["property"])
  return ""
}

function firstCommandLiteral(call: AstNode): string | null {
  const args = Array.isArray(call["arguments"]) ? call["arguments"] : []
  if (args.length === 0) return null
  const first = args[0]
  if (isNode(first) && first.type === "Literal" && typeof first["value"] === "string") return first["value"]
  if (isNode(first) && first.type === "ArrayExpression" && Array.isArray(first["elements"])) {
    const head = first["elements"][0]
    if (isNode(head) && head.type === "Literal" && typeof head["value"] === "string") return head["value"]
  }
  return null
}

function visit(value: unknown, fn: (node: AstNode) => boolean | void): void {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, fn)
    return
  }
  if (!isNode(value)) return
  if (fn(value) === false) return
  for (const [key, child] of Object.entries(value)) {
    if (key === "type" || key === "start" || key === "end") continue
    visit(child, fn)
  }
}

interface ParsedFile {
  readonly file: string
  readonly source: string
  readonly program: AstNode
  readonly importedBashHelpers: ReadonlySet<string>
  readonly bashFns: ReadonlySet<string>
  readonly spawnsBash: boolean
}

function isDirectBashCall(node: AstNode, importedBashHelpers: ReadonlySet<string>): boolean {
  if (node.type !== "CallExpression") return false
  const name = calleeName(node["callee"])
  if (name === "runReleaseBash" || name === "runWorkflowBash" || name === "runWorkflowBashAsync") return true
  if (isNode(node["callee"]) && node["callee"].type === "Identifier" && importedBashHelpers.has(name)) return true
  if (name === "spawnSync" || name === "spawn") {
    const cmd = firstCommandLiteral(node)
    if (cmd === "bash" || cmd === "sh") return true
  }
  return false
}

function parseScriptFile(file: string, source: string): ParsedFile {
  const { program } = parseSync(file, source)
  const root = program as unknown as AstNode

  const importedBashHelpers = new Set<string>()
  visit(root, (node) => {
    if (node.type !== "ImportDeclaration") return
    const specifiers = Array.isArray(node["specifiers"]) ? node["specifiers"] : []
    for (const spec of specifiers) {
      if (!isNode(spec) || spec.type !== "ImportSpecifier") continue
      const imported = keyName(spec["imported"])
      const local = keyName(spec["local"])
      if (imported === "bash" && local) importedBashHelpers.add(local)
    }
  })

  const fnBodies = new Map<string, AstNode>()
  visit(root, (node) => {
    if (node.type === "FunctionDeclaration" && isNode(node["id"]) && isNode(node["body"])) {
      fnBodies.set(keyName(node["id"]), node["body"])
    } else if (
      node.type === "VariableDeclarator" &&
      isNode(node["id"]) &&
      node["id"].type === "Identifier" &&
      isNode(node["init"])
    ) {
      const init = node["init"]
      if ((init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression") && isNode(init["body"])) {
        fnBodies.set(keyName(node["id"]), init["body"])
      }
    }
  })

  const bashFns = new Set<string>()
  let changed = true
  while (changed) {
    changed = false
    for (const [name, body] of fnBodies) {
      if (bashFns.has(name)) continue
      let callsBash = false
      visit(body, (node) => {
        if (callsBash) return false
        if (isDirectBashCall(node, importedBashHelpers)) {
          callsBash = true
          return false
        }
        if (
          node.type === "CallExpression" &&
          isNode(node["callee"]) &&
          node["callee"].type === "Identifier" &&
          bashFns.has(keyName(node["callee"]))
        ) {
          callsBash = true
          return false
        }
      })
      if (callsBash) {
        bashFns.add(name)
        changed = true
      }
    }
  }

  let spawnsBash = false
  visit(root, (node) => {
    if (spawnsBash) return false
    if (isDirectBashCall(node, importedBashHelpers)) {
      spawnsBash = true
      return false
    }
  })

  return { file, source, program: root, importedBashHelpers, bashFns, spawnsBash }
}

function collectTestAliases(parsed: ParsedFile): { win32: Set<string>; unguarded: Set<string> } {
  const win32 = new Set<string>()
  const unguarded = new Set<string>()
  visit(parsed.program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      isNode(node["id"]) &&
      node["id"].type === "Identifier" &&
      isNode(node["init"])
    ) {
      const initText = sliceNode(parsed.source, node["init"])
      if (!/^(?:test|it)\.skipIf\(/.test(initText)) return
      const name = keyName(node["id"])
      if (WIN_GUARD_RE.test(initText)) win32.add(name)
      else unguarded.add(name)
    }
  })
  return { win32, unguarded }
}

function findUnguardedBashTests(parsed: ParsedFile): string[] {
  if (!parsed.spawnsBash) return []
  const violations: string[] = []
  const aliases = collectTestAliases(parsed)

  const walkSuites = (node: unknown, guarded: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) walkSuites(item, guarded)
      return
    }
    if (!isNode(node)) return
    if (node.type === "CallExpression" && isNode(node["callee"])) {
      const callee = node["callee"]
      const text = sliceNode(parsed.source, callee)
      const isWin32Alias = callee.type === "Identifier" && aliases.win32.has(keyName(callee))
      const isUnguardedAlias = callee.type === "Identifier" && aliases.unguarded.has(keyName(callee))
      const isDescribe = /^describe(?:\.skipIf\([\s\S]*?\)|\.each(?:<[\s\S]*?>)?\([\s\S]*?\)|\.only|\.skip)*$/.test(
        text,
      )
      const isTest =
        isWin32Alias ||
        isUnguardedAlias ||
        /^(?:test|it)(?:\.skipIf\([\s\S]*?\)|\.each(?:<[\s\S]*?>)?\([\s\S]*?\)|\.only|\.skip)*$/.test(text)
      const hasGuard = guarded || isWin32Alias || (/skipIf\(/.test(text) && WIN_GUARD_RE.test(text))
      if (isDescribe) {
        walkSuites(node["arguments"], hasGuard)
        return
      }
      if (isTest) {
        if (!hasGuard) {
          let bashLine: number | null = null
          visit(node["arguments"], (inner) => {
            if (bashLine !== null) return false
            if (isDirectBashCall(inner, parsed.importedBashHelpers)) {
              bashLine = lineOf(parsed.source, inner.start)
              return false
            }
            if (
              inner.type === "CallExpression" &&
              isNode(inner["callee"]) &&
              inner["callee"].type === "Identifier" &&
              parsed.bashFns.has(keyName(inner["callee"]))
            ) {
              bashLine = lineOf(parsed.source, inner.start)
              return false
            }
          })
          if (bashLine !== null) {
            violations.push(`${parsed.file}:${lineOf(parsed.source, node.start)} (bash at L${bashLine})`)
          }
        }
        return
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue
      walkSuites(child, guarded)
    }
  }

  walkSuites(parsed.program, false)
  return violations
}

function findNullGlobalGitConfig(parsed: ParsedFile): string[] {
  const violations: string[] = []
  visit(parsed.program, (node) => {
    if (
      node.type === "Property" &&
      keyName(node["key"]) === "GIT_CONFIG_GLOBAL" &&
      isNode(node["value"]) &&
      node["value"].type === "Literal" &&
      node["value"]["value"] === "/dev/null"
    ) {
      violations.push(`${parsed.file}:${lineOf(parsed.source, node.start)}`)
    }
  })
  return violations
}

function findStrippedPathOnlyEnvs(parsed: ParsedFile): string[] {
  if (!parsed.spawnsBash) return []
  const violations: string[] = []

  const checkEnvObject = (obj: AstNode, wrappedByWorkflowBash: boolean): void => {
    const props = Array.isArray(obj["properties"]) ? obj["properties"] : []
    let hasPath = false
    let hasSafeSpread = false
    let hasTemp = false
    let hasTmp = false
    let hasTmpdir = false
    for (const prop of props) {
      if (!isNode(prop)) continue
      if (prop.type === "SpreadElement" && isNode(prop["argument"])) {
        if (ENV_SAFE_SPREAD_RE.test(sliceNode(parsed.source, prop["argument"]))) hasSafeSpread = true
      } else if (prop.type === "Property") {
        const name = keyName(prop["key"])
        if (name === "PATH") hasPath = true
        if (name === "TEMP") hasTemp = true
        if (name === "TMP") hasTmp = true
        if (name === "TMPDIR") hasTmpdir = true
      }
    }
    if (hasPath && !hasSafeSpread && !(hasTemp && hasTmp && hasTmpdir) && !wrappedByWorkflowBash) {
      violations.push(`${parsed.file}:${lineOf(parsed.source, obj.start)}`)
    }
  }

  const walk = (node: unknown, enclosingCallName: string | null): void => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, enclosingCallName)
      return
    }
    if (!isNode(node)) return
    if (node.type === "CallExpression") {
      const name = calleeName(node["callee"])
      walk(node["callee"], enclosingCallName)
      walk(node["arguments"], name)
      return
    }
    if (
      node.type === "Property" &&
      keyName(node["key"]) === "env" &&
      isNode(node["value"]) &&
      node["value"].type === "ObjectExpression"
    ) {
      const wrapped =
        enclosingCallName === "runReleaseBash" ||
        enclosingCallName === "runWorkflowBash" ||
        enclosingCallName === "runWorkflowBashAsync"
      checkEnvObject(node["value"], wrapped)
    }
    if (
      node.type === "VariableDeclarator" &&
      isNode(node["id"]) &&
      node["id"].type === "Identifier" &&
      keyName(node["id"]) === "env" &&
      isNode(node["init"]) &&
      node["init"].type === "ObjectExpression"
    ) {
      checkEnvObject(node["init"], false)
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue
      walk(child, enclosingCallName)
    }
  }

  walk(parsed.program, null)
  return violations
}

function findTopLevelWindowsLeaks(parsed: ParsedFile): string[] {
  if (!parsed.spawnsBash) return []
  const violations: string[] = []
  const aliases = collectTestAliases(parsed)

  const topLevelEffect = (call: AstNode): string | null => {
    const name = calleeName(call["callee"])
    if (name === "mkdtempSync" || name === "createGitOrigin") return name
    if (name === "spawnSync" || name === "spawn") {
      const cmd = firstCommandLiteral(call)
      if (cmd === "bash" || cmd === "sh" || cmd === "git") return `${name}("${cmd}")`
    }
    return null
  }

  const scan = (node: unknown, shortCircuited: boolean): void => {
    if (Array.isArray(node)) {
      for (const item of node) scan(item, shortCircuited)
      return
    }
    if (!isNode(node)) return
    if (node.type === "LogicalExpression") {
      const op = node["operator"]
      const leftText = sliceNode(parsed.source, node["left"])
      const rightShort =
        (op === "||" && WIN_SHORT_CIRCUIT_OR_RE.test(leftText)) ||
        (op === "&&" && WIN_SHORT_CIRCUIT_AND_RE.test(leftText))
      scan(node["left"], shortCircuited)
      scan(node["right"], shortCircuited || rightShort)
      return
    }
    if (node.type === "IfStatement") {
      const testText = sliceNode(parsed.source, node["test"])
      const guarded = WIN_GUARD_RE.test(testText)
      scan(node["test"], shortCircuited)
      scan(node["consequent"], shortCircuited || guarded)
      scan(node["alternate"], shortCircuited || guarded)
      return
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression"
    ) {
      return
    }
    if (node.type === "CallExpression" && isNode(node["callee"])) {
      const callee = node["callee"]
      const text = sliceNode(parsed.source, callee)
      // Descend into immediately-invoked function expressions (IIFEs) at module scope.
      if (callee.type === "ArrowFunctionExpression" || callee.type === "FunctionExpression") {
        scan(callee["body"], shortCircuited)
        scan(node["arguments"], shortCircuited)
        return
      }
      if (
        callee.type === "ParenthesizedExpression" &&
        isNode(callee["expression"]) &&
        (callee["expression"].type === "ArrowFunctionExpression" || callee["expression"].type === "FunctionExpression")
      ) {
        scan(callee["expression"]["body"], shortCircuited)
        scan(node["arguments"], shortCircuited)
        return
      }
      // Do not descend into describe/test callback bodies here (covered by findUnguardedBashTests),
      // but still inspect their skipIf(...) condition expression.
      const isSuiteOrTest =
        /^(?:describe|test|it)(?:\.|\b)/.test(text) ||
        (callee.type === "Identifier" && (aliases.win32.has(keyName(callee)) || aliases.unguarded.has(keyName(callee))))
      if (isSuiteOrTest) {
        if (callee.type === "MemberExpression" || callee.type === "CallExpression") scan(callee, shortCircuited)
        return
      }
      // Top-level beforeAll / afterAll execute even when every test in the file is inside describe.skipIf(true).
      if (callee.type === "Identifier" && (keyName(callee) === "beforeAll" || keyName(callee) === "afterAll")) {
        const hookName = keyName(callee)
        const args = Array.isArray(node["arguments"]) ? node["arguments"] : []
        for (const arg of args) {
          if (isNode(arg) && (arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression")) {
            scan(arg["body"], shortCircuited)
            if (hookName === "afterAll" && !shortCircuited) {
              let hasRm = false
              visit(arg["body"], (inner) => {
                if (inner.type === "CallExpression" && calleeName(inner["callee"]) === "rmSync") {
                  hasRm = true
                  return false
                }
              })
              if (hasRm)
                violations.push(`${parsed.file}:${lineOf(parsed.source, node.start)} (top-level afterAll rmSync)`)
            }
          }
        }
        return
      }
      const effect = topLevelEffect(node)
      if (effect && !shortCircuited) {
        violations.push(`${parsed.file}:${lineOf(parsed.source, node.start)} (${effect})`)
      }
    }
    for (const [key, child] of Object.entries(node)) {
      if (key === "type" || key === "start" || key === "end") continue
      scan(child, shortCircuited)
    }
  }

  scan(parsed.program["body"], false)
  return violations
}

function topLevelScriptTests(): ParsedFile[] {
  return readdirSync(SCRIPT_DIR)
    .filter((name) => TEST_FILE.test(name) && name !== "workflow-shell-guard.test.ts")
    .sort()
    .map((file) => parseScriptFile(file, readFileSync(join(SCRIPT_DIR, file), "utf8")))
}

function scriptFixtureFiles(): ParsedFile[] {
  const fixturesDir = join(SCRIPT_DIR, "fixtures")
  return readdirSync(fixturesDir)
    .filter((name) => /\.ts$/.test(name))
    .sort()
    .map((file) => parseScriptFile(`fixtures/${file}`, readFileSync(join(fixturesDir, file), "utf8")))
}

describe("script/ workflow-shell structural guard (#16310)", () => {
  const testFiles = topLevelScriptTests()
  const fixtureFiles = scriptFixtureFiles()

  test("#given every script/*.test.{ts,mjs} spawning bash #then every bash-running test outside the allowlist guards win32", () => {
    const violations = testFiles
      .filter((parsed) => !WINDOWS_BASH_TEST_ALLOWLIST.has(parsed.file))
      .flatMap((parsed) => findUnguardedBashTests(parsed))
    expect(violations).toEqual([])
  })

  test("#given every script test and fixture #then none overrides GIT_CONFIG_GLOBAL to /dev/null (#11742, #15495)", () => {
    const violations = [...testFiles, ...fixtureFiles].flatMap((parsed) => findNullGlobalGitConfig(parsed))
    expect(violations).toEqual([])
  })

  test("#given every script/*.test.{ts,mjs} spawning bash #then no env literal strips TEMP/TMP/TMPDIR via a bare PATH-only env (#14805, #16310)", () => {
    const violations = testFiles.flatMap((parsed) => findStrippedPathOnlyEnvs(parsed))
    expect(violations).toEqual([])
  })

  test("#given every non-allowlisted bash-spawning script test #then no top-level code or hook spawns bash/git or creates/removes temp dirs on Windows (#16310)", () => {
    const violations = testFiles
      .filter((parsed) => !WINDOWS_BASH_TEST_ALLOWLIST.has(parsed.file))
      .flatMap((parsed) => findTopLevelWindowsLeaks(parsed))
    expect(violations).toEqual([])
  })

  test("#given regression snippets for unguarded blocks, per-literal bare PATH envs, and top-level fixtures #then the guard catches every one", () => {
    const mixedBlockAndBareEnv = parseScriptFile(
      "synthetic-mixed.test.ts",
      `
      import { describe, test } from "bun:test"
      import { spawnSync } from "node:child_process"
      import { hermeticBashEnv, POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
      describe.skipIf(POSIX_WORKFLOW_ONLY)("guarded", () => {
        test("ok", () => { spawnSync("bash", ["-c", "true"], { env: hermeticBashEnv("/tmp/a") }) })
      })
      describe("unguarded", () => {
        test("leaks", () => {
          spawnSync("bash", ["-c", "true"], { env: { PATH: process.env.PATH ?? "", FOO: "1" } })
        })
      })
      `,
    )
    expect(findUnguardedBashTests(mixedBlockAndBareEnv)).toHaveLength(1)
    expect(findStrippedPathOnlyEnvs(mixedBlockAndBareEnv)).toHaveLength(1)

    const topLevelLeaks = parseScriptFile(
      "synthetic-top-level.test.ts",
      `
      import { afterAll, beforeAll, describe, test } from "bun:test"
      import { spawnSync } from "node:child_process"
      import { mkdtempSync, rmSync } from "node:fs"
      import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
      const root = mkdtempSync("/tmp/x-")
      const shim = (() => { spawnSync("bash", ["-c", "command -v shasum"]); return "" })()
      beforeAll(() => { createGitOrigin(root) })
      afterAll(() => rmSync(root, { recursive: true, force: true }))
      describe.skipIf(POSIX_WORKFLOW_ONLY)("only skipped", () => {
        test("skipped", () => { spawnSync("bash", ["-c", "true"]) })
      })
      `,
    )
    expect(findTopLevelWindowsLeaks(topLevelLeaks)).toEqual([
      expect.stringContaining("mkdtempSync"),
      expect.stringContaining('spawnSync("bash")'),
      expect.stringContaining("createGitOrigin"),
      expect.stringContaining("top-level afterAll rmSync"),
    ])
  })
})
