import { describe, expect, it } from "bun:test"

import { parseRule } from "./engine/parser"
import { matchRule } from "./engine/matcher"
import { shouldApplyRule } from "./matcher"
import { parseRuleFrontmatter } from "./parser"

function rule(...frontmatter: string[]): string {
  return ["---", ...frontmatter, "---", "", "Rule body", ""].join("\n")
}

/** Both editions read the same rule files: `engine` serves Codex and Senpi, `parser`/`matcher` serve OpenCode. */
const editions = [
  {
    name: "codex and senpi",
    applies: (content: string, file: string) =>
      matchRule({
        frontmatter: parseRule(content).frontmatter,
        isSingleFile: false,
        pathBases: { projectRelative: file, basename: file.split("/").at(-1) ?? file },
      }).matched,
  },
  {
    name: "opencode",
    applies: (content: string, file: string) =>
      shouldApplyRule(parseRuleFrontmatter(content).metadata, `/repo/${file}`, "/repo").applies,
  },
] as const

for (const { name, applies } of editions) {
  describe(`rule globs in ${name}`, () => {
    it("#given an unquoted brace glob #when a listed extension is edited #then the rule applies", () => {
      // given
      const content = rule("globs: src/**/*.{ts,tsx}")

      // when / then
      expect([applies(content, "src/a/view.tsx"), applies(content, "src/a/view.ts")]).toEqual([true, true])
      expect(applies(content, "docs/view.md")).toBe(false)
    })

    it("#given a quoted brace glob #when a listed extension is edited #then the rule applies", () => {
      // given
      const content = rule('paths: "src/**/*.{ts,tsx}"')

      // when / then
      expect(applies(content, "src/a/view.tsx")).toBe(true)
    })

    it("#given a comma list with a brace glob #when each entry is edited #then every entry applies", () => {
      // given
      const content = rule("paths: {src,lib}/**/*.ts, tests/**/*.test.ts")

      // when / then
      expect(["src/a.ts", "lib/a.ts", "tests/a.test.ts"].map((file) => applies(content, file))).toEqual([
        true,
        true,
        true,
      ])
    })

    it("#given an inline array with an unquoted brace glob #when each entry is edited #then every entry applies", () => {
      // given
      const content = rule('globs: [src/**/*.{ts,tsx}, "lib/{a,b}.ts", tests/**/*.test.ts]')

      // when / then
      expect(
        ["src/a/view.ts", "src/a/view.tsx", "lib/b.ts", "tests/a.test.ts"].map((file) => applies(content, file)),
      ).toEqual([true, true, true, true])
      expect(applies(content, "docs/view.md")).toBe(false)
    })
  })
}
