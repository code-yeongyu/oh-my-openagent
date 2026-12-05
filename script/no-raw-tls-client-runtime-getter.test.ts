import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "@typescript/typescript6"
import { WORKSPACE_ROOT } from "./no-raw-tls-client-scan"

// The runtime getter in packages/utils returns the runtime global, and the scan does not follow a function's return
// value; its allowlisted 'return runtime.Bun' is safe only while the getter stays private and every caller uses the
// result for spawn or spawnSync. This test is that condition, read from the source the bundles inline.
const SPAWN_SOURCE = "packages/utils/src/runtime/spawn.ts"
const GETTER = "getBunRuntime"
const ALLOWED_MEMBERS = new Set(["spawn", "spawnSync"])

function getterViolations(text: string): string[] {
  const source = ts.createSourceFile(SPAWN_SOURCE, text, ts.ScriptTarget.Latest, true)
  const violations: string[] = []
  const at = (node: ts.Node) => "line " + (source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)
  const results = new Set<string>()
  let declared = false
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === GETTER) {
      declared = true
      if (node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) violations.push(at(node) + ": exported")
    }
    if (ts.isExportSpecifier(node) && (node.propertyName ?? node.name).text === GETTER)
      violations.push(at(node) + ": re-exported")
    if (ts.isIdentifier(node) && node.text === GETTER && !ts.isFunctionDeclaration(node.parent)) {
      const call = node.parent
      const holder = ts.isCallExpression(call) && call.expression === node ? call.parent : undefined
      if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) results.add(holder.name.text)
      else violations.push(at(node) + ": the result is not bound to a local")
    }
    if (ts.isIdentifier(node) && results.has(node.text) && !ts.isVariableDeclaration(node.parent)) {
      const parent = node.parent
      const member = ts.isPropertyAccessExpression(parent) && parent.expression === node ? parent.name.text : undefined
      const condition = ts.isIfStatement(parent) && parent.expression === node
      if (!condition && !(member && ALLOWED_MEMBERS.has(member)))
        violations.push(at(node) + ": the result is used as " + (member ? "." + member : parent.getText(source)))
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!declared) violations.push(GETTER + " not found")
  return violations
}

describe("the runtime getter the raw TLS client scan relies on", () => {
  test("#given the shipped source #then the getter is private and its result is only used to spawn", () => {
    expect(getterViolations(readFileSync(path.join(WORKSPACE_ROOT, SPAWN_SOURCE), "utf8"))).toEqual([])
  })

  const shipped = readFileSync(path.join(WORKSPACE_ROOT, SPAWN_SOURCE), "utf8")
  test.each([
    ["the getter exported", (s: string) => s.replace("function getBunRuntime", "export function getBunRuntime")],
    ["a connect use", (s: string) => s.replace("bun.spawnSync(cmd", "bun.connect(cmd")],
    [
      "the result handed on",
      (s: string) => s.replace("if (bun) return bun.spawnSync", "if (bun) return use(bun), bun.spawnSync"),
    ],
    [
      "the result unbound",
      (s: string) =>
        s.replace(
          "const bun = getBunRuntime()\n  if (bun) return bun.spawnSync",
          "const bun = getBunRuntime()?.spawnSync\n  if (bun) return bun",
        ),
    ],
  ])("#given the source with %s #then the check fails", (_case, mutate) => {
    const mutated = mutate(shipped)
    expect(mutated).not.toBe(shipped)
    expect(getterViolations(mutated)).not.toEqual([])
  })
})
