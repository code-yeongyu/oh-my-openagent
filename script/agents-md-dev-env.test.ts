import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"

describe("CLAUDE.md (shared with the Claude side)", () => {
  test("#given the Claude entry doc #when checked #then it exists beside AGENTS.md", () => {
    // given
    const claudePath = join(import.meta.dir, "..", "CLAUDE.md")

    // when / then
    expect(existsSync(claudePath), "CLAUDE.md must exist so Claude Code shares the infra").toBe(true)
  })
})
