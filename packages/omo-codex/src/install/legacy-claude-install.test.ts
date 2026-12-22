import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { countLegacyClaudeHooks, removeLegacyClaudeHooks } from "./legacy-claude-install"

const homes: string[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

const command = (value: string) => ({ type: "command", command: value })

async function claudeHome(stamped = true) {
  const home = await mkdtemp(join(tmpdir(), "legacy-claude-"))
  homes.push(home)
  await mkdir(join(home, "omo"))
  if (stamped)
    await writeFile(
      join(home, "omo", "lazycodex-install.json"),
      JSON.stringify({ packageName: "lazycodex-ai", version: "4.15.1" }),
    )
  const mine = command("node /opt/mine/omo/hook.js")
  const settings = {
    model: "opus",
    hooks: {
      SessionStart: [
        { hooks: [command(`node "${home}/omo/scripts/auto-update.mjs"`), mine] },
        { hooks: [command("node ~/.claude/omo/components/codegraph/dist/cli.js hook session-start")] },
      ],
      Stop: [{ hooks: [command(`node "${home}/omo/stop.js"`)] }],
    },
  }
  const text = JSON.stringify(settings)
  await writeFile(join(home, "settings.json"), text)
  return { home, mine, text, read: () => readFile(join(home, "settings.json"), "utf8") }
}

describe("a lazycodex-ai 4.x install left in Claude Code (#16690)", () => {
  test("#given its hooks beside the user's own #when it is cleaned twice #then only its hooks go, once, after a backup", async () => {
    const claude = await claudeHome()
    expect(await countLegacyClaudeHooks(claude.home)).toBe(3)
    const cleaned = await removeLegacyClaudeHooks(claude.home)
    expect(cleaned?.removed).toBe(3)
    expect(await readFile(cleaned?.backupPath ?? "", "utf8")).toBe(claude.text)
    const after = await claude.read()
    expect(JSON.parse(after)).toEqual({ model: "opus", hooks: { SessionStart: [{ hooks: [claude.mine] }] } })
    expect(await removeLegacyClaudeHooks(claude.home)).toBeUndefined()
    expect(await claude.read()).toBe(after)
    expect((await readdir(claude.home)).filter((name) => name.includes(".backup-"))).toHaveLength(1)
  })

  test("#given an omo folder lazycodex-ai did not stamp #then nothing is touched", async () => {
    const claude = await claudeHome(false)
    expect(await removeLegacyClaudeHooks(claude.home)).toBeUndefined()
    expect(await claude.read()).toBe(claude.text)
  })
})
