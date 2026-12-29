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
  describe(`rule glob lists in ${name}`, () => {
    it("#given a list whose dashes sit under the key #when a listed file is edited #then the rule applies", () => {
      // given
      const content = rule("paths:", '- "src/**/*.ts"', "- docs/**/*.md")

      // when / then
      expect([applies(content, "src/a.ts"), applies(content, "docs/a.md")]).toEqual([true, true])
    })
  })
}
