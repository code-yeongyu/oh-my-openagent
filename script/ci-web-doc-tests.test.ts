/// <reference types="bun-types" />

// #16739: a web-only pull request runs only the root tests that read docs/** or packages/web/**. The selection is the
// whole contract: a test that reads those trees and is not selected can be broken by a docs or web change that merges
// green, and an empty selection would make `bun test` run the whole suite.
import { describe, expect, test } from "bun:test"
import { INDIRECT_READERS, readsDocsOrWeb, webDocTestFiles } from "./ci-web-doc-tests.ts"

describe("#given a root test's source", () => {
  test.each([
    ["a repo-root string path", `const file = "docs/reference/remote-sessions.md"`],
    ["a relative string path", `Bun.file(new URL("../docs/guide/overview.md", import.meta.url))`],
    ["a bare relative tree", `readdirSync(join(root, "../../docs"))`],
    ["a glob over packages/web", `new Bun.Glob("packages/web/src/**/*.{ts,tsx}")`],
    ["a web messages path", `const en = "packages/web/messages/en.json"`],
    ["a template segment", "readFileSync(`${REPO_ROOT}/docs/legal/privacy.md`)"],
    ["join segments for docs", `join(import.meta.dir, "..", "..", "..", "docs", "reference", "x.md")`],
    ["join segments for packages/web", `join(root, "packages", "web", "messages")`],
  ])("#when it names %s #then the test is selected", (_shape, source) => {
    expect(readsDocsOrWeb(source)).toBe(true)
  })

  test.each([
    ["a URL with a docs path", `fix: "Install from https://opencode.ai/docs"`],
    ["a docs folder inside a temp fixture", `["grp/inner/docs/README.md", "readme-below"]`],
    ["another package's web folder", `const out = "packages/web-tools/src/x.ts"`],
    ["a word in prose", `test("documents the web flow", () => {})`],
  ])("#when it names %s #then the test is not selected", (_shape, source) => {
    expect(readsDocsOrWeb(source)).toBe(false)
  })
})

describe("#given the repository's root tests", () => {
  test("#when the web-only selection is listed #then it holds the tests #16739 found reading docs and web files, indirect readers included", () => {
    const selected = webDocTestFiles()
    expect(selected).toEqual(
      expect.arrayContaining([
        "script/opus5-model-recommendation-audit.test.ts",
        "packages/omo-opencode/src/cli/native-wording-guard.test.ts",
        "packages/omo-config-core/src/loader/telemetry-switch-docs.test.ts",
        "packages/omo-native/test/remote-reference-doc.test.ts",
      ]),
    )
    // A renamed or deleted indirect reader would drop out of the selection silently.
    expect(selected).toEqual(expect.arrayContaining(INDIRECT_READERS.map((reader) => reader.path)))
    expect(selected.every((path) => !path.startsWith("packages/web/"))).toBe(true)
  })
})
