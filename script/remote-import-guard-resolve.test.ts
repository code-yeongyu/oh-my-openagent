import { describe, expect, test } from "bun:test"
import { join } from "node:path"

import { checkImports, type GuardRules } from "./remote-import-guard-check"
import { createResolver, type ResolverFiles } from "./remote-import-guard-resolve"
import type { FileFacts, ImportEdge } from "./remote-import-guard-scan"

const ROOT = join("/", "repo")
const PACKAGE = "packages/p"

function countingFiles(tree: Readonly<Record<string, string>>): { files: ResolverFiles; probes: Map<string, number> } {
  const texts = new Map(Object.entries(tree).map(([path, text]) => [join(ROOT, path), text]))
  const probes = new Map<string, number>()
  return {
    probes,
    files: {
      isFile: (path) => {
        probes.set(path, (probes.get(path) ?? 0) + 1)
        return texts.has(path)
      },
      readText: (path) => texts.get(path) ?? "",
      directories: (path) => (path === join(ROOT, "packages") ? ["p"] : []),
    },
  }
}

const edge = (kind: ImportEdge["kind"], specifier: string, names: readonly string[], whole = false): ImportEdge => ({
  kind,
  specifier,
  typeOnly: false,
  names: names.map((name) => ({ name, local: name, typeOnly: false })),
  whole,
})

const facts = (file: string, edges: readonly ImportEdge[]): FileFacts => ({
  file: `${PACKAGE}/src/${file}`,
  edges,
  identifiers: new Set(["secret"]),
  localExports: new Map(),
  nonLiteralImportLines: [],
})

const RULES: GuardRules = {
  testFile: () => false,
  s1: [],
  s2Origins: [{ names: ["secret"], modules: [`${PACKAGE}/src/a.ts`] }],
  s2AllowedImporters: [],
  s3: { surface: () => false, layers: [], entries: [], declarations: { files: new Set(), reaches: "" } },
}

describe("createResolver disk reads (#16521)", () => {
  test("#given a re-export chain that takes several fixed-point passes #then each path is probed at most once per run", () => {
    const { files, probes } = countingFiles({
      [`${PACKAGE}/package.json`]: '{"name":"@x/p","imports":{"#a":"./src/a.ts"}}',
      [`${PACKAGE}/src/a.ts`]: "",
      [`${PACKAGE}/src/b.ts`]: "",
      [`${PACKAGE}/src/c.ts`]: "",
      [`${PACKAGE}/src/d.ts`]: "",
    })
    // Listed consumer-first, so the guarded name reaches d.ts only on the third pass over the edges.
    const repo = [
      facts("d.ts", [edge("import", "./c", ["secret"]), edge("import", "#a", []), edge("import", "@x/p/src/a", [])]),
      facts("c.ts", [edge("export-from", "./b", [], true)]),
      facts("b.ts", [edge("export-from", "./a.js", ["secret"])]),
      facts("a.ts", []),
    ]

    const found = checkImports(repo, createResolver(ROOT, files), RULES)

    expect(Object.fromEntries(found.s2)).toEqual({
      [`${PACKAGE}/src/b.ts`]: ["secret"],
      [`${PACKAGE}/src/c.ts`]: ["secret"],
      [`${PACKAGE}/src/d.ts`]: ["secret"],
    })
    expect([...probes].filter(([, count]) => count > 1)).toEqual([])
  })
})
