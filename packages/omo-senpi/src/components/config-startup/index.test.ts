import { describe, expect, test } from "bun:test"
import { posix } from "node:path"

import {
  migrationLockPath,
  runMigrations,
  type MigrationBatchRunResult,
  type MigrationFileSystem,
} from "@oh-my-opencode/omo-config-core"
import { createLegacyConfigMigrationPlans } from "@oh-my-opencode/omo-opencode/config-migration"
import { parse } from "jsonc-parser"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import type { SenpiOmoConfigResult } from "../config-resolution"
import {
  createConfigStartupComponent,
  notificationMessages,
  runSenpiStartupMigration,
  type SenpiStartupMigrationResult,
} from "./index"

function fileError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code })
}

function memoryFileSystem() {
  const directories = new Set<string>()
  const files = new Map<string, string>()
  const key = (path: string): string => posix.normalize(path)
  const fileSystem: MigrationFileSystem & {
    readonly files: Map<string, string>
    readonly realpathSync: (path: string) => string
  } = {
    files,
    copyFileSync(source, destination) {
      files.set(key(destination), this.readFileSync(source, "utf-8"))
    },
    existsSync(path) {
      return files.has(key(path)) || directories.has(key(path))
    },
    lstatSync() {
      return { isSymbolicLink: () => false }
    },
    mkdirSync(path) {
      directories.add(key(path))
      return undefined
    },
    readFileSync(path) {
      const content = files.get(key(path))
      if (content === undefined) throw fileError("ENOENT", `Missing ${path}`)
      return content
    },
    readdirSync(path) {
      const prefix = `${key(path).replace(/\/$/u, "")}/`
      const names = new Set<string>()
      for (const candidate of [...files.keys(), ...directories]) {
        if (!candidate.startsWith(prefix)) continue
        const name = candidate.slice(prefix.length).split("/")[0]
        if (name.length > 0) names.add(name)
      }
      return [...names]
    },
    removeIfContentsMatchSync(path, expected) {
      if (files.get(key(path)) !== expected) return false
      files.delete(key(path))
      return true
    },
    renameSync(from, to) {
      const content = this.readFileSync(from, "utf-8")
      files.set(key(to), content)
      files.delete(key(from))
    },
    replaceIfContentsMatchSync(path, expected, content) {
      if (files.get(key(path)) !== expected) return false
      files.set(key(path), content)
      return true
    },
    unlinkSync(path) {
      if (!files.delete(key(path))) throw fileError("ENOENT", `Missing ${path}`)
    },
    writeFileExclusiveSync(path, content) {
      if (files.has(key(path))) throw fileError("EEXIST", `Exists ${path}`)
      files.set(key(path), content)
    },
    writeFileSync(path, content) {
      files.set(key(path), content)
    },
    realpathSync(path) {
      if (!this.existsSync(path)) throw fileError("ENOENT", `Missing ${path}`)
      return key(path)
    },
  }
  return fileSystem
}

function withProcessPlatform<T>(platform: NodeJS.Platform, callback: () => T): T {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  if (descriptor === undefined) throw new Error("Missing process.platform descriptor")
  Object.defineProperty(process, "platform", { ...descriptor, value: platform })
  try {
    return callback()
  } finally {
    Object.defineProperty(process, "platform", descriptor)
  }
}

function migrationOptions(fileSystem: ReturnType<typeof memoryFileSystem>) {
  return {
    clock: { now: () => 1_000 },
    cwd: "/home/alice/project",
    discoveryFileSystem: fileSystem,
    env: { HOME: "/home/alice" },
    environment: { HOME: "/home/alice", XDG_CONFIG_HOME: "/home/alice/.config" },
    fileSystem,
    homeDir: "/home/alice",
    isProcessAlive: () => true,
    pathOperations: posix,
    pid: 41,
    platform: "linux" as const,
  }
}

describe("runSenpiStartupMigration", () => {
  test("#given both legacy source groups without an OpenCode boot #when Senpi starts #then the core migration engine migrates both into the unified config", () => {
    // given
    const fileSystem = memoryFileSystem()
    fileSystem.files.set(
      "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      '{"agents":{"finder":{"model":"provider/finder"}}}',
    )
    fileSystem.files.set("/home/alice/.omo/config.jsonc", '{"[opencode]":{"disabled_hooks":["startup-toast"]}}')

    // when
    const result = withProcessPlatform("win32", () => runSenpiStartupMigration(migrationOptions(fileSystem)))

    // then
    expect(result.error).toBeUndefined()
    expect(result.results.map((entry) => entry.status)).toEqual([
      "migrated",
      "migrated",
      "migrated",
      "skipped",
      "skipped",
      "skipped",
      "skipped",
    ])
    expect(parse(fileSystem.readFileSync("/home/alice/.omo/omo.jsonc", "utf-8"))).toMatchObject({
      _migrations: [
        "2026-07-opencode-config-unification",
        "2026-07-codex-config-jsonc",
        "2026-08-reasoning-unification",
      ],
      "[opencode]": { disabled_hooks: ["startup-toast"] },
    })
  })

  test("#given OpenCode and Senpi race on the first legacy migration #when Senpi holds the injected core lock #then exactly one caller migrates", () => {
    // given
    const fileSystem = memoryFileSystem()
    fileSystem.files.set(
      "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      '{"agents":{"finder":{"model":"provider/finder"}}}',
    )
    const options = migrationOptions(fileSystem)
    let opencodeResult: MigrationBatchRunResult | undefined
    let raced = false

    // when
    const senpiResult = withProcessPlatform("win32", () =>
      runSenpiStartupMigration({
        ...options,
        onBoundary: (boundary) => {
          if (boundary !== "journal-written" || raced) return
          raced = true
          opencodeResult = runMigrations({
            clock: options.clock,
            discover: () =>
              createLegacyConfigMigrationPlans({
                cwd: options.cwd,
                environment: options.environment,
                fileSystem,
                homeDir: options.homeDir,
                pathOperations: posix,
                platform: options.platform,
              }),
            env: options.env,
            fileSystem,
            isProcessAlive: options.isProcessAlive,
            pid: 42,
          })
        },
      }),
    )

    // then
    if (opencodeResult === undefined) throw new Error("Expected OpenCode race result")
    expect(opencodeResult.status).toBe("locked")
    expect(opencodeResult.results.filter((entry) => entry.status === "migrated")).toHaveLength(0)
    expect(senpiResult.results.filter((entry) => entry.status === "migrated")).toHaveLength(2)
    expect(parse(fileSystem.readFileSync("/home/alice/.omo/omo.jsonc", "utf-8"))._migrations).toEqual([
      "2026-07-opencode-config-unification",
      "2026-08-reasoning-unification",
    ])
  })

  // #12115: a desktop starts its primary engine host and a warmed spare against one home at once.
  test("#given two Senpi hosts starting against one home #when the second finds the first holding the lock #then it reports no warning and the first still migrates", async () => {
    // given
    const fileSystem = memoryFileSystem()
    fileSystem.files.set(
      "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      '{"agents":{"finder":{"model":"provider/finder"}}}',
    )
    const options = migrationOptions(fileSystem)
    let spare: SenpiStartupMigrationResult | undefined

    // when the spare host starts while the primary holds the migration lock
    const primary = withProcessPlatform("win32", () =>
      runSenpiStartupMigration({
        ...options,
        onBoundary: (boundary) => {
          if (boundary !== "journal-written" || spare !== undefined) return
          spare = runSenpiStartupMigration({ ...options, pid: 42 })
        },
      }),
    )

    // then
    if (spare === undefined) throw new Error("Expected the spare host's startup result")
    expect(spare.peerMigrating).toBe(true)
    expect(spare.error).toBeUndefined()
    expect(notificationMessages(spare, { config: {}, diagnostics: [], layers: [], sources: [] })).toEqual([])
    expect(primary.peerMigrating).toBeUndefined()
    expect(primary.results.filter((entry) => entry.status === "migrated")).toHaveLength(2)

    const migration = spare
    const pi = new FakeExtensionAPI()
    const logs: string[] = []
    const notifications: string[] = []
    await createConfigStartupComponent({
      loadConfig: () => ({ config: {}, diagnostics: [], layers: [], sources: [] }),
      resolveCwd: () => options.cwd,
      runMigration: () => migration,
    }).register(pi, context(logs))
    await pi.dispatch("session_start", {}, { ui: { notify: (message: string) => notifications.push(message) } })
    expect(notifications).toEqual([])
    expect(logs).toEqual(["debug:OmO Native: configuration migration skipped; another host holds the migration lock"])
  })

  test("#given an expired lock whose holder process is gone #when Senpi starts #then it reclaims the lock and migrates instead of reporting a peer", () => {
    // given the lock file a dead host left behind: its lease expired before this start's clock (1_000)
    const fileSystem = memoryFileSystem()
    fileSystem.files.set(
      "/home/alice/.config/opencode/oh-my-openagent.jsonc",
      '{"agents":{"finder":{"model":"provider/finder"}}}',
    )
    const options = migrationOptions(fileSystem)
    fileSystem.files.set(migrationLockPath(options.env), `${JSON.stringify({ leaseExpiresAt: 1, pid: 99 })}\n`)

    // when
    const result = withProcessPlatform("win32", () =>
      runSenpiStartupMigration({ ...options, isProcessAlive: (pid) => pid !== 99 }),
    )

    // then
    expect(result.peerMigrating).toBeUndefined()
    expect(result.error).toBeUndefined()
    expect(result.results.filter((entry) => entry.status === "migrated")).toHaveLength(2)
  })
})

function context(logs: string[]): ComponentContext {
  return {
    config: { getFlag: () => undefined },
    logger: {
      debug: (message) => logs.push(`debug:${message}`),
      error() {},
      info: (message) => logs.push(`info:${message}`),
      warn: (message) => logs.push(`warn:${message}`),
    },
  }
}

describe("createConfigStartupComponent", () => {
  test("#given migration results and config diagnostics #when session_start captures a UI #then it reports both once through that UI", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const logs: string[] = []
    const migration: SenpiStartupMigrationResult = {
      journalResumed: false,
      migratedFrom: ["/home/alice/.config/opencode/oh-my-openagent.jsonc"],
      results: [],
    }
    const config: SenpiOmoConfigResult = {
      config: {},
      diagnostics: [{ kind: "parse", message: "JSONC parse error", path: "/home/alice/.omo/omo.jsonc" }],
      layers: [],
      sources: [],
    }
    await createConfigStartupComponent({
      loadConfig: () => config,
      resolveCwd: () => "/project",
      runMigration: () => migration,
    }).register(pi, context(logs))
    const notifications: Array<{ message: string; type: string | undefined }> = []
    const eventContext = { ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) } }

    // when
    await pi.dispatch("session_start", {}, eventContext)
    await pi.dispatch("session_start", {}, eventContext)

    // then
    expect(notifications).toEqual([
      {
        message: "OmO Native: migrated legacy configuration from /home/alice/.config/opencode/oh-my-openagent.jsonc",
        type: "info",
      },
      { message: "OmO Native: configuration diagnostics: JSONC parse error", type: "warning" },
    ])
    expect(logs).toEqual([])
  })

  test("#given a migration target with a conflicting provider setting #when session_start captures a UI #then it reports the skipped-conflict diagnostic once", async () => {
    // given
    const fileSystem = memoryFileSystem()
    fileSystem.files.set("/home/alice/.config/opencode/oh-my-openagent.jsonc", '{"model_fallback":true}')
    fileSystem.files.set("/home/alice/.omo/omo.jsonc", '{"[opencode]":{"model_fallback":false}}')
    const migration = runSenpiStartupMigration(migrationOptions(fileSystem))
    const pi = new FakeExtensionAPI()
    const logs: string[] = []
    await createConfigStartupComponent({
      loadConfig: () => ({ config: {}, diagnostics: [], layers: [], sources: [] }),
      resolveCwd: () => "/project",
      runMigration: () => migration,
    }).register(pi, context(logs))
    const notifications: Array<{ message: string; type: string | undefined }> = []
    const eventContext = { ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) } }

    // when
    await pi.dispatch("session_start", {}, eventContext)
    await pi.dispatch("session_start", {}, eventContext)

    // then
    expect(notifications).toEqual([
      {
        message: "OmO Native: migrated legacy configuration from /home/alice/.config/opencode/oh-my-openagent.jsonc",
        type: "info",
      },
      {
        message: "OmO Native: configuration migration: skipped: [opencode].model_fallback",
        type: "warning",
      },
    ])
    expect(logs).toEqual([])
  })

  test("#given config diagnostics without a UI #when session_start fires #then it logs a single fallback warning", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const logs: string[] = []
    const config: SenpiOmoConfigResult = {
      config: {},
      diagnostics: [{ kind: "validation", message: "Invalid omo config", path: "/project/.omo/omo.jsonc" }],
      layers: [],
      sources: [],
    }
    await createConfigStartupComponent({
      loadConfig: () => config,
      resolveCwd: () => "/project",
      runMigration: () => ({ journalResumed: false, migratedFrom: [], results: [] }),
    }).register(pi, context(logs))

    // when
    await pi.dispatch("session_start", {})
    await pi.dispatch("session_start", {})

    // then
    expect(logs).toEqual(["warn:OmO Native: configuration diagnostics: Invalid omo config"])
  })

  test("#given a retired agents.momus key in omo.json #when session_start captures a UI #then nothing is reported about it", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const logs: string[] = []
    const config: SenpiOmoConfigResult = {
      config: { agents: { momus: { model: "omo-mock/mock-1" } } },
      diagnostics: [],
      layers: [],
      sources: [],
    }
    await createConfigStartupComponent({
      loadConfig: () => config,
      resolveCwd: () => "/project",
      runMigration: () => ({ journalResumed: false, migratedFrom: [], results: [] }),
    }).register(pi, context(logs))
    const notifications: Array<{ message: string; type: string | undefined }> = []
    const eventContext = { ui: { notify: (message: string, type?: string) => notifications.push({ message, type }) } }

    // when
    await pi.dispatch("session_start", {}, eventContext)

    // then: the retired key is an ordinary custom agent now, so it produces no notice at all
    expect(notifications).toEqual([])
    expect(logs).toEqual([])
  })
})

describe("notificationMessages", () => {
  const quietMigration: SenpiStartupMigrationResult = { journalResumed: false, migratedFrom: [], results: [] }

  test("#given retired agents.momus and agents.metis keys #when notices are built #then no notice is produced for them", () => {
    // given
    const config: SenpiOmoConfigResult = {
      config: { agents: { momus: { model: "omo-mock/mock-1" }, metis: { disable: true } } },
      diagnostics: [],
      layers: [],
      sources: [],
    }

    // when
    const notices = notificationMessages(quietMigration, config)

    // then: the one-release alias window closed, so the keys are plain custom agents
    expect(notices).toEqual([])
  })

  test("#given category and agent pins naming Devin SWE-2 ids Cascade does not serve #when notices are built #then one warning names each and the served lanes", () => {
    // given
    const config: SenpiOmoConfigResult = {
      config: {
        categories: {
          quick: { model: "devin/swe-2-low" },
          "deep-low": { models: ["devin/swe-2-max", { model: "devin/swe-2-high-lite" }] },
          writing: { model: "devin/swe-2-high", fallback_models: ["devin/swe-2"] },
        },
        agents: { scout: { model: "devin/swe-2-medium" } },
      },
      diagnostics: [],
      layers: [],
      sources: [],
    }

    // when
    const notices = notificationMessages(quietMigration, config)

    // then
    expect(notices).toEqual([
      {
        message:
          "OmO Native: Devin does not serve devin/swe-2-low (categories.quick.model), devin/swe-2-high-lite (categories.deep-low.models[1]), devin/swe-2 (categories.writing.fallback_models[0]); SWE-2 runs as devin/swe-2-medium, devin/swe-2-high or devin/swe-2-max",
        type: "warning",
      },
    ])
  })

  test("#given categories named after a builtin and a configured agent #when notices are built #then one warning names each ignored category key and its agents key", () => {
    // given
    const config: SenpiOmoConfigResult = {
      config: {
        categories: {
          "plan-consultant": { model: "omo-mock/mock-1" },
          scout: { model: "omo-mock/mock-2" },
          quick: { model: "omo-mock/mock-3" },
        },
        agents: { scout: { description: "Project scout" } },
      },
      diagnostics: [],
      layers: [],
      sources: [],
    }

    // when
    const notices = notificationMessages(quietMigration, config)

    // then
    expect(notices).toEqual([
      {
        message:
          'OmO Native: categories."plan-consultant" is not read for subagent_type "plan-consultant" spawns (categories only route task(category: ...)), so that agent runs its default model chain. Move the chain to the agent: "agents": { "plan-consultant": { "models": ["omo-mock/mock-1"] } }. If you also use task(category: "plan-consultant") on purpose, the key keeps working there; giving the agent its own models silences this warning; categories."scout" is not read for subagent_type "scout" spawns (categories only route task(category: ...)), so that agent runs its default model chain. Move the chain to the agent: "agents": { "scout": { "models": ["omo-mock/mock-2"] } }. If you also use task(category: "scout") on purpose, the key keeps working there; giving the agent its own models silences this warning',
        type: "warning",
      },
    ])
  })

  test("#given a category named after an agent that already sets its own models #when notices are built #then no category-shadow warning is produced", () => {
    // given
    const config: SenpiOmoConfigResult = {
      config: {
        categories: { explore: { model: "a/b" } },
        agents: { explore: { models: ["x/y"] } },
      },
      diagnostics: [],
      layers: [],
      sources: [],
    }

    // when
    const notices = notificationMessages(quietMigration, config)

    // then
    expect(notices).toEqual([])
  })

  test("#given a category named after an agent that sets a single model #when notices are built #then no category-shadow warning is produced", () => {
    // given
    const config: SenpiOmoConfigResult = {
      config: {
        categories: { explore: { model: "a/b" } },
        agents: { explore: { model: "x/y" } },
      },
      diagnostics: [],
      layers: [],
      sources: [],
    }

    // when
    const notices = notificationMessages(quietMigration, config)

    // then
    expect(notices).toEqual([])
  })

  test("#given migration diagnostics naming not-imported keys #when notices are built #then one warning names the keys and the backup location without values", () => {
    // given
    const legacyBackupPath =
      "/home/alice/.omo/migration-backup-2026-11-22T00-00-00-000Z-opencode-config/.config/opencode/oh-my-openagent.json"
    const migration: SenpiStartupMigrationResult = {
      journalResumed: false,
      migratedFrom: ["/home/alice/.config/opencode/oh-my-openagent.json"],
      results: [
        {
          diagnostics: ["not imported: agents"],
          journalResumed: false,
          preview: {
            backupMoves: [{ from: "/home/alice/.config/opencode/oh-my-openagent.json", to: legacyBackupPath }],
            targetPath: "/home/alice/.omo/omo.jsonc",
            transform: {},
          },
          status: "migrated",
        },
      ],
    }
    const config: SenpiOmoConfigResult = { config: {}, diagnostics: [], layers: [], sources: [] }

    // when
    const notices = notificationMessages(migration, config)

    // then
    expect(notices).toEqual([
      {
        message: "OmO Native: migrated legacy configuration from /home/alice/.config/opencode/oh-my-openagent.json",
        type: "info",
      },
      {
        message: `OmO Native: configuration migration: not imported: agents; backup: ${legacyBackupPath}`,
        type: "warning",
      },
    ])
  })

  test("#given user and project legacy configs that both drop the same key #when notices are built #then the key is named once, other diagnostics stay and both backups are named", () => {
    // given
    const userSource = "/home/alice/.config/opencode/oh-my-openagent.json"
    const projectSource = "/work/app/.opencode/oh-my-openagent.json"
    const userBackup = "/home/alice/.omo/migration-backup-2026-11-22T00-00-00-000Z-opencode-config/user.json"
    const projectBackup = "/home/alice/.omo/migration-backup-2026-11-22T00-00-00-000Z-opencode-config/project.json"
    const migrated = (diagnostics: string[], from: string, to: string, targetPath: string) => ({
      diagnostics,
      journalResumed: false,
      preview: { backupMoves: [{ from, to }], targetPath, transform: {} },
      status: "migrated" as const,
    })
    const migration: SenpiStartupMigrationResult = {
      journalResumed: false,
      migratedFrom: [userSource, projectSource],
      results: [
        migrated(["not imported: agents"], userSource, userBackup, "/home/alice/.omo/omo.jsonc"),
        migrated(
          ["not imported: agents", "skipped: categories.quick.model"],
          projectSource,
          projectBackup,
          "/work/app/.omo/omo.jsonc",
        ),
      ],
    }
    const config: SenpiOmoConfigResult = { config: {}, diagnostics: [], layers: [], sources: [] }

    // when
    const notices = notificationMessages(migration, config)

    // then
    expect(notices.filter((notice) => notice.type === "warning")).toEqual([
      {
        message: `OmO Native: configuration migration: not imported: agents; skipped: categories.quick.model; backup: ${projectBackup}, ${userBackup}`,
        type: "warning",
      },
    ])
  })

  test("#given only canonical and custom agent keys #when notices are built #then no alias-deprecated notice is produced", () => {
    // given
    const config: SenpiOmoConfigResult = {
      config: { agents: { "plan-reviewer": { model: "omo-mock/mock-1" }, scout: { description: "Project scout" } } },
      diagnostics: [],
      layers: [],
      sources: [],
    }

    // when
    const notices = notificationMessages(quietMigration, config)

    // then
    expect(notices).toEqual([])
  })
})
