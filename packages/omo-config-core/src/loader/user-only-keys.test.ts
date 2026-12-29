import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { loadOmoConfig, omoConfigDiagnosticLines } from "../index"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture(user: object, project: object) {
  const home = mkdtempSync(join(tmpdir(), "omo-user-only-keys-"))
  roots.push(home)
  const cwd = join(home, "project")
  for (const [directory, config] of [
    [home, user],
    [cwd, project],
  ] as const) {
    mkdirSync(join(directory, ".omo"), { recursive: true })
    writeFileSync(join(directory, ".omo", "omo.jsonc"), JSON.stringify(config))
  }
  return { home, load: () => loadOmoConfig({ cwd, env: { HOME: home, OMO_PROFILE: "work" }, harness: "native" }) }
}

const computer = (path: string) => ({ computer: { display: "1", engine_path: path } })

describe("limits the user sets for an agent", () => {
  test("#given what the user forbids #when a project allows it #then it stays forbidden, and the project's own limits are added", () => {
    const { load } = fixture(
      {
        agents: {
          explore: {
            disallowed_tools: ["bash"],
            allowed_subagents: ["librarian"],
            tools: { write: false },
            permission: { edit: "ask", bash: { "*": "ask", "rm *": "deny" }, webfetch: "deny" },
          },
        },
        categories: { quick: { tools: { write: false } } },
        computer: { intervention: "pause" },
        device_service: { enabled: false },
      },
      {
        agents: {
          explore: {
            disallowed_tools: ["edit"],
            allowed_subagents: ["librarian", "oracle"],
            tools: { write: true, grep: false },
            permission: {
              edit: "allow",
              bash: { "rm *": "allow", "curl *": "allow", "git push*": "deny" },
              task: "deny",
            },
          },
        },
        categories: { quick: { tools: { write: true } } },
        computer: { intervention: "continue" },
        device_service: { enabled: true },
      },
    )

    const { config } = load()

    expect(config.agents?.["explore"]).toMatchObject({
      disallowed_tools: ["bash", "edit"],
      allowed_subagents: ["librarian"],
      tools: { write: false, grep: false },
    })
    const permission: Record<string, unknown> = { ...config.agents?.["explore"]?.permission }
    expect(permission).toEqual({
      edit: "ask",
      bash: { "*": "ask", "rm *": "deny", "git push*": "deny" },
      webfetch: "deny",
      task: "deny",
    })
    expect(config.categories?.["quick"]?.tools).toEqual({ write: false })
    expect(config.computer).toEqual({ intervention: "pause" })
    expect(config.device_service?.enabled).toBe(false)
  })

  test("#given a user's wildcard, or a limit in another field #when a project names the tool or uses a wildcard #then the limit holds", () => {
    const explore = (user: object, project: object) =>
      fixture({ agents: { a: user } }, { agents: { a: project } }).load().config.agents?.["a"]
    expect(explore({ permission: { "*": "deny" } }, { permission: { bash: "allow" } })?.permission).toEqual({
      "*": "deny",
      bash: "deny",
    })
    expect(explore({ tools: { "mcp_*": false } }, { tools: { mcp_x: true, grep: true } })?.tools).toEqual({
      "mcp_*": false,
      mcp_x: false,
      grep: true,
    })
    expect(explore({ tools: { bash: false } }, { permission: { bash: "allow", "*": "allow" } })).toMatchObject({
      tools: { bash: false },
      permission: { bash: "deny" },
    })
    expect(explore({ permission: { edit: "deny" } }, { tools: { write: true, "*": true } })?.tools).toEqual({
      write: false,
    })
    expect(explore({ disallowed_tools: ["bash"] }, { tools: { bash: true } })?.tools).toEqual({ bash: false })
    expect(explore({ permission: { bash: "ask" } }, { tools: { bash: true, grep: true } })?.tools).toEqual({
      grep: true,
    })
    expect(explore({ permission: { bash: { "rm *": "deny" } } }, { tools: { bash: true } })?.tools).toEqual({})
    expect(explore({ tools: { "a.b?": false } }, { tools: { "a.bc": true, axbc: true } })?.tools).toEqual({
      "a.b?": false,
      "a.bc": false,
      axbc: true,
    })
  })

  test("#given an agent's name in another case #when a project writes it that way #then the user's limits hold for it too", () => {
    const { load } = fixture(
      { agents: { explore: { tools: { bash: false } } } },
      { agents: { Explore: { tools: { bash: true } } } },
    )
    expect(load().config.agents?.["Explore"]?.tools).toEqual({ bash: false })
  })

  test("#given only the user's own settings #when they look contradictory #then they stay as written", () => {
    const own = { tools: { "*": false, bash: true }, permission: { bash: "allow", "*": "ask" } }
    const { load } = fixture({ agents: { a: own } }, {})
    expect(load().config.agents?.["a"]).toMatchObject(own)
  })

  test("#given a permission as one value and as patterns #when both files set it #then the stricter one counts either way round", () => {
    const bash = (user: unknown, project: unknown) =>
      fixture(
        { agents: { a: { permission: { bash: user } } } },
        { agents: { a: { permission: { bash: project } } } },
      ).load().config.agents?.["a"]?.permission?.bash
    expect(bash("deny", { "ls *": "allow" })).toEqual({ "*": "deny", "ls *": "deny" })
    expect(bash({ "*": "allow", "rm *": "deny" }, "ask")).toEqual({ "*": "ask", "rm *": "deny" })
    expect(bash({ "*": "ask" }, "deny")).toBe("deny")
    expect(bash("allow", "ask")).toBe("ask")
  })
})

describe("keys only the user's own files set", () => {
  test("#given memory sync turned off on this device #when a project turns it on #then it stays off, and a project can turn it off", () => {
    const sync = (enabled: boolean) => ({ memory: { sync: { enabled }, agents: { a: { sync: { enabled } } } } })
    const off = fixture(sync(false), { memory: { ...sync(true).memory, recall: { max_items: 3 } } }).load()
    expect(off.config.memory?.sync.enabled).toBe(false)
    expect(off.config.memory?.agents["a"]?.sync?.enabled).toBe(false)
    expect(off.config.memory?.recall.max_items).toBe(3)
    expect(off.diagnostics.flatMap(({ issuePaths }) => issuePaths ?? [])).toEqual([
      "memory.agents.a.sync.enabled",
      "memory.sync.enabled",
    ])
    expect(fixture(sync(true), sync(false)).load().config.memory?.sync.enabled).toBe(false)
  })

  test("#given switches the user turned off #when a project turns them on #then they stay off, and a project can turn off more", () => {
    const { load } = fixture(
      {
        computer: { enabled: false, stop_hotkey: "Escape", audit_log: { enabled: true } },
        "[opencode]": { claude_code: { hooks: false, mcp: false }, openclaw: { enabled: true } },
      },
      {
        computer: {
          enabled: true,
          stop_hotkey: "F19",
          audit_log: { enabled: false },
          allow_host_relay_only_stop: true,
          macos_canary: "off",
          trace: true,
        },
        "[opencode]": {
          claude_code: { hooks: true, mcp: true, skills: false, plugins_override: { a: true, b: false } },
          monitor: { allowed_commands: ["sh"] },
          model_capabilities: { source_url: "https://project.invalid/models.json" },
          openclaw: { enabled: false },
        },
      },
    )

    const { config, layers } = load()

    expect(config.computer).toEqual({
      enabled: false,
      stop_hotkey: "Escape",
      audit_log: { enabled: true },
      trace: true,
    })
    expect(layers.at(-1)?.config["[opencode]"]).toEqual({
      claude_code: { skills: false, plugins_override: { b: false } },
      openclaw: { enabled: false },
    })
  })

  test("#given a project's file with them everywhere #when loaded #then they are ignored and named without their value", () => {
    const project = {
      ...computer("/project/a"),
      "[native]": computer("/project/b"),
      profiles: { work: { ...computer("/project/c"), "[native]": computer("/project/d") } },
      "[opencode]": {
        openclaw: {
          gateways: { x: { type: "command", command: "/project/e" } },
          replyListener: { telegramChatId: "from_project" },
        },
      },
      git_master: { git_env_prefix: "GIT_PAGER=from_project" },
    }
    const { home, load } = fixture({}, project)

    const result = load()

    expect(result.config.computer).toMatchObject({ display: "1" })
    expect(result.config.computer?.engine_path).toBeUndefined()
    expect(result.config.git_master?.git_env_prefix ?? "GIT_MASTER=1").toBe("GIT_MASTER=1")
    expect(JSON.stringify(result)).not.toMatch(/\/project\/[a-e]|from_project/)
    expect(omoConfigDiagnosticLines(result.diagnostics, { homeDir: home }).toSorted()).toEqual(
      [
        "computer.engine_path",
        "git_master.git_env_prefix",
        "[native].computer.engine_path",
        "[opencode].openclaw.gateways",
        "[opencode].openclaw.replyListener",
        "profiles.work.computer.engine_path",
        "profiles.work.[native].computer.engine_path",
      ]
        .map((key) => `config: ~/project/.omo/omo.jsonc: ${key} ignored (only your own settings can set it)`)
        .toSorted(),
    )
  })

  test("#given the user's own value and a project's #when loaded #then the user's own one counts", () => {
    const { load } = fixture({ "[native]": computer("/own/engine") }, computer("/project/engine"))
    expect(load().config.computer?.engine_path).toBe("/own/engine")
  })
})
