import { afterEach, describe, expect, test } from "bun:test"
import { statSync } from "node:fs"
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { cleanLegacyClaudeInstall, findLegacyClaudeHooks, removeLegacyClaudeHooks } from "./legacy-claude-install"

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
        { hooks: [command(`/usr/local/bin/node ${home}/omo/components/codegraph/dist/cli.js hook session-start`)] },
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
    expect((await findLegacyClaudeHooks(claude.home)).removable).toBe(3)
    const cleaned = await removeLegacyClaudeHooks(claude.home)
    expect(cleaned?.removed).toBe(3)
    expect(await readFile(cleaned?.backupPath ?? "", "utf8")).toBe(claude.text)
    const after = await claude.read()
    expect(JSON.parse(after)).toEqual({ model: "opus", hooks: { SessionStart: [{ hooks: [claude.mine] }] } })
    expect(await removeLegacyClaudeHooks(claude.home)).toBeUndefined()
    expect(await claude.read()).toBe(after)
    expect((await readdir(claude.home)).filter((name) => name.includes(".backup-"))).toHaveLength(1)
  })

  test.each([
    ["a command that only mentions the folder", (home: string) => `my-notify; test -d ${home}/omo/ && echo old`, 1],
    ["a script chained with &&", (home: string) => `node ${home}/omo/stop.js && my-notify`, 1],
    ["a script chained without spaces", (home: string) => `node ${home}/omo/stop.js&&my-notify`, 1],
    ["a script chained with ;", (home: string) => `node ${home}/omo/stop.js; my-notify`, 1],
    ["a script piped on", (home: string) => `node ${home}/omo/stop.js|my-notify`, 1],
    ["a second line", (home: string) => `node "${home}/omo/stop.js"\nmy-notify`, 1],
    ["a command before the old one", (home: string) => `my-notify;/usr/bin/node ${home}/omo/stop.js`, 1],
    ["a nested command", (home: string) => `node "${home}/omo/$(my-notify)"`, 1],
    ["a workaround that stops the old one", (home: string) => `pkill -f ${home}/omo/scripts/auto-update.mjs`, 1],
    ["a folder whose name only starts the same", (home: string) => `node ${home}/omo-mine/hook.js`, 0],
    ["a path that leaves the folder", (home: string) => `node ${home}/omo/../mine.js`, 1],
    ["a folder passed as a variable", () => 'PLUGIN_ROOT=~/.claude/omo node "$PLUGIN_ROOT/dist/cli.js" hook stop', 1],
    ["a change into the folder", (home: string) => `cd ${home}/omo && node dist/cli.js`, 1],
    ["a default for the Claude folder", () => 'node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/omo/x.js"', 1],
  ])("#given %s #then the user's hook is kept, and reported when it uses the folder", async (_name, own, unclear) => {
    const claude = await claudeHome()
    const text = JSON.stringify({ hooks: { Stop: [{ hooks: [command(own(claude.home))] }] } })
    await writeFile(join(claude.home, "settings.json"), text)
    expect(await removeLegacyClaudeHooks(claude.home)).toBeUndefined()
    expect(await claude.read()).toBe(text)
    expect(await findLegacyClaudeHooks(claude.home)).toEqual({ removable: 0, unclear })
  })

  test("#given an old hook in a form the cleanup does not know #then it is kept and reported", async () => {
    const claude = await claudeHome()
    const hooks = { Stop: [{ hooks: [command(`node --no-warnings ${claude.home}/omo/stop.js`)] }] }
    await writeFile(join(claude.home, "settings.json"), JSON.stringify({ hooks }))
    const env = { HOME: claude.home, USERPROFILE: claude.home, CLAUDE_CONFIG_DIR: claude.home }
    expect(await findLegacyClaudeHooks(claude.home, env)).toEqual({ removable: 0, unclear: 1 })
    expect(await cleanLegacyClaudeInstall(join(claude.home, ".codex"), env)).toHaveLength(1)
  })

  test("#given an install into another Codex home #then the user's settings are not touched and nothing is reported", async () => {
    const claude = await claudeHome()
    const env = { HOME: claude.home, USERPROFILE: claude.home, CLAUDE_CONFIG_DIR: `${claude.home}/` }
    expect(await cleanLegacyClaudeInstall(join(claude.home, "sandbox"), env)).toEqual([])
    expect(await claude.read()).toBe(claude.text)
    const notices = await cleanLegacyClaudeInstall(join(claude.home, ".codex"), env)
    expect(notices).toHaveLength(1)
    expect((await findLegacyClaudeHooks(claude.home)).removable).toBe(0)
  })

  test.each(["~/.claude", "$HOME/.claude", '"$HOME"/.claude', '"${HOME}/.claude'])(
    "#given an old hook written with %s #then it is recognised",
    async (prefix) => {
      const root = await mkdtemp(join(tmpdir(), "legacy-claude-"))
      homes.push(root)
      const home = join(root, ".claude")
      await mkdir(join(home, "omo"), { recursive: true })
      await writeFile(join(home, "omo", "lazycodex-install.json"), JSON.stringify({ packageName: "lazycodex-ai" }))
      const end = prefix === '"${HOME}/.claude' ? '"' : ""
      const hooks = { Stop: [{ hooks: [command(`node ${prefix}/omo/dist/cli.js${end} hook stop`)] }] }
      await writeFile(join(home, "settings.json"), JSON.stringify({ hooks }))
      expect((await findLegacyClaudeHooks(home, { HOME: root, USERPROFILE: root })).removable).toBe(1)
    },
  )

  test("#given settings that do not parse #then they stay as they are and the run reports it instead of failing", async () => {
    const claude = await claudeHome()
    await writeFile(join(claude.home, "settings.json"), "{ // mine")
    const env = { HOME: claude.home, USERPROFILE: claude.home, CLAUDE_CONFIG_DIR: claude.home }
    expect(await cleanLegacyClaudeInstall(join(claude.home, ".codex"), env)).toHaveLength(1)
    expect(await claude.read()).toBe("{ // mine")
  })

  test.skipIf(process.platform === "win32")(
    "#given private, symlinked settings #then the link and the file mode stay",
    async () => {
      const claude = await claudeHome()
      const link = join(claude.home, "settings.json")
      const target = join(claude.home, "dotfiles.json")
      await rename(link, target)
      await symlink(target, link)
      await chmod(target, 0o600)
      const cleaned = await removeLegacyClaudeHooks(claude.home)
      expect((await lstat(link)).isSymbolicLink()).toBe(true)
      expect([target, cleaned?.backupPath ?? ""].map((path) => statSync(path).mode & 0o777)).toEqual([0o600, 0o600])
    },
  )

  test("#given an omo folder lazycodex-ai did not stamp #then nothing is touched", async () => {
    const claude = await claudeHome(false)
    expect(await removeLegacyClaudeHooks(claude.home)).toBeUndefined()
    expect(await claude.read()).toBe(claude.text)
  })
})
