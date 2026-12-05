import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import ts from "@typescript/typescript6"
import { checkAdapterImports } from "./remote-import-guard-adapter"
import { checkImports } from "./remote-import-guard-check"
import { scanSource } from "./remote-import-guard-scan"
import { ADAPTER_RULES } from "./remote-import-guard-rules"
import { STALE_ROUTE_RULES } from "./address-purity-rules"
const component = "packages/omo-senpi/src/components/",
  thread = component + "thread/",
  entry = component + "omo-sdk/session-entry.ts",
  client = thread + "client-runtime.ts"
const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8")
// The exceptions are two exact re-export lists, not folders of code allowed to resolve addresses. Executable code, aliases and side-effect imports all invalidate them.
function exportsOnly(source: string) {
  const file = ts.createSourceFile("entry.ts", source, ts.ScriptTarget.Latest, true)
  return file.statements.map((st) => {
    if (
      !ts.isExportDeclaration(st) ||
      st.isTypeOnly ||
      !st.moduleSpecifier ||
      !ts.isStringLiteral(st.moduleSpecifier) ||
      st.attributes
    )
      return null
    const clause = st.exportClause
    if (!clause) return [st.moduleSpecifier.text, "*"]
    if (!ts.isNamedExports(clause) || clause.elements.some((e) => e.propertyName || e.isTypeOnly)) return null
    return [st.moduleSpecifier.text, clause.elements.map((e) => e.name.text).join(",")]
  })
}
const expected = [
  ["./live-surface", "*"],
  ["./sdk-core/client-operations", "threadOperations"],
]
test("only the reviewed private build and session-SDK re-exports are privileged", () => {
  const source = read(client)
  expect(exportsOnly(source)).toEqual(expected)
  expect(exportsOnly(read(entry))).toEqual([
    ["../thread/sdk-core/session/lazy", "lazyThreadSession"],
    ["../thread/sdk-core/session/permission", "sessionPermission"],
  ])
  for (const extra of [
    'import "./address"',
    "const x = lookup()",
    "lookup()",
    'export {resolveAddress} from "./address"',
    "export const run = lookup",
  ])
    expect(exportsOnly(source + "\n" + extra)).not.toEqual(expected)
})
const resolve = (from: string, spec: string) => normalize(join(dirname(from), spec)) + ".ts"
test("the registered adapters cannot bypass the internal SDK entry to reach the transport", () => {
  const adapter = thread + "tools.ts",
    helper = thread + "sdk-core/session/lazy.ts"
  const run = (src: string) =>
    checkAdapterImports(
      [
        scanSource(adapter, src),
        scanSource(helper, 'import "../../remote/alias-registry"'),
        scanSource(entry, read(entry)),
      ],
      resolve,
      ADAPTER_RULES,
    )
  expect(run('import "../omo-sdk/session-entry"').size).toBe(0)
  expect(run('import "./sdk-core/session/lazy"').get(adapter)).toContain(thread + "remote/")
})
test("only sdk-core/reads owns this read-specific reopen, never the prior wrapper or another core sibling", () => {
  const origin = thread + "remote/reopen-parked.ts"
  const paths = [thread + "tools/read-ops.ts", thread + "sdk-core/reads.ts", thread + "sdk-core/other.ts"]
  const uses = (p: string) =>
    scanSource(p, 'import {reopenParkedRow} from "../remote/reopen-parked"; reopenParkedRow()')
  const seen = checkImports(
    [scanSource(origin, "export function reopenParkedRow(){}"), ...paths.map(uses)],
    resolve,
    STALE_ROUTE_RULES,
  ).s2
  expect([...seen.keys()].sort()).toEqual([paths[0], paths[2]].sort())
})
