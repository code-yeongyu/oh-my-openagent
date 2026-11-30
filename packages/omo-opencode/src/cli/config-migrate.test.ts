import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runConfigMigrate } from "./config-migrate"

// Obvious fakes, free of real words, so no 5-character window of one can occur in normal output.
const LEGACY_SECRET = "FAKEsk9Qm7vXr2LpZw"
const KEPT_SECRET = "FAKEkt4Hn4tYc9KdJs"
const VARIANT_SECRET = "FAKEvr8Wq8Bz5RxNq"
const RENAMED_SECRET = "FAKEmd3Jv3Np6TgLc"
const JOURNAL_SECRET = "FAKEjr2Zx9Ux2MbQv"

/** Returns the first 5-character slice of `secret` found in `text`; masking that keeps a prefix still leaks. */
function leakedChunk(text: string, secret: string): string | undefined {
  for (let index = 0; index + 5 <= secret.length; index++) {
    const chunk = secret.slice(index, index + 5)
    if (text.includes(chunk)) return chunk
  }
  return undefined
}

function expectNoSecret(text: string): void {
  for (const secret of [LEGACY_SECRET, KEPT_SECRET, VARIANT_SECRET, RENAMED_SECRET, JOURNAL_SECRET]) {
    expect({ secret, leaked: leakedChunk(text, secret) }).toEqual({ secret, leaked: undefined })
  }
}

function createCredentialConflictFixture(): ReturnType<typeof createFixture> {
  const fixture = createFixture()
  writeFileSync(
    fixture.sourcePath,
    JSON.stringify({
      agents: { oracle: { model: `anthropic/x`, reasoningEffort: "xhigh", variant: VARIANT_SECRET } },
      categories: { quick: { model: `openai-codex/${RENAMED_SECRET}` } },
      model_fallback: LEGACY_SECRET,
    }),
  )
  mkdirSync(join(fixture.homeDir, ".omo"), { recursive: true })
  // Legacy OpenCode keys migrate into the `[opencode]` block, so this kept value collides with the legacy one.
  writeFileSync(fixture.targetPath, JSON.stringify({ "[opencode]": { model_fallback: KEPT_SECRET } }))
  return fixture
}

function listFiles(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

const fixtures: string[] = []

function createFixture(): {
  readonly homeDir: string
  readonly root: string
  readonly sourcePath: string
  readonly targetPath: string
} {
  const root = mkdtempSync(join(tmpdir(), "omo-config-migrate-"))
  fixtures.push(root)
  const homeDir = join(root, "home")
  const sourcePath = join(homeDir, ".config", "opencode", "oh-my-openagent.json")
  const targetPath = join(homeDir, ".omo", "omo.jsonc")
  mkdirSync(join(homeDir, ".config", "opencode"), { recursive: true })
  writeFileSync(
    sourcePath,
    JSON.stringify({
      agents: { oracle: { model: "anthropic/legacy" } },
      model_fallback: true,
    }),
  )
  return { homeDir, root, sourcePath, targetPath }
}

afterEach(() => {
  for (const root of fixtures.splice(0)) rmSync(root, { force: true, recursive: true })
})

describe("runConfigMigrate", () => {
  test("#given legacy configuration #when dry run is requested #then it prints the transform and move plan without writing a target", () => {
    // given
    const fixture = createFixture()
    const sourceMtime = statSync(fixture.sourcePath).mtimeMs
    const lines: string[] = []

    // when
    const exitCode = runConfigMigrate({
      cwd: fixture.root,
      dryRun: true,
      environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
      output: (line) => lines.push(line),
    })

    // then
    expect(exitCode).toBe(0)
    expect(lines.join("\n")).toContain("transform")
    expect(lines.join("\n")).toContain("move-plan")
    expect(existsSync(fixture.targetPath)).toBe(false)
    expect(statSync(fixture.sourcePath).mtimeMs).toBe(sourceMtime)
  })

  test("#given legacy configuration #when JSON dry run is requested #then the complete plan is machine readable", () => {
    // given
    const fixture = createFixture()
    const lines: string[] = []

    // when
    const exitCode = runConfigMigrate({
      cwd: fixture.root,
      dryRun: true,
      environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
      json: true,
      output: (line) => lines.push(line),
    })

    // then
    expect(exitCode).toBe(0)
    const report = JSON.parse(lines.join("\n")) as {
      migrations: Array<{ readonly movePlan: unknown[]; readonly transform?: unknown }>
    }
    const legacy = report.migrations.find((migration) => migration.movePlan.length > 0)
    expect(legacy?.transform).toBeDefined()
    expect(legacy?.movePlan).toHaveLength(1)
  })

  test("#given a dry run completed first #when non-dry migration runs twice #then the second exits successfully with nothing to migrate", () => {
    // given
    const fixture = createFixture()
    runConfigMigrate({
      cwd: fixture.root,
      dryRun: true,
      environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
      output: () => {},
    })
    const firstLines: string[] = []
    const secondLines: string[] = []

    // when
    const firstExitCode = runConfigMigrate({
      cwd: fixture.root,
      environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
      output: (line) => firstLines.push(line),
    })
    const secondExitCode = runConfigMigrate({
      cwd: fixture.root,
      environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
      output: (line) => secondLines.push(line),
    })

    // then
    expect(firstExitCode).toBe(0)
    expect(readFileSync(fixture.targetPath, "utf-8")).toContain("model_fallback")
    expect(secondExitCode).toBe(0)
    expect(secondLines.join("\n")).toContain("Nothing to migrate")
  })

  test("#given a pending journal #when dry run is requested #then it completes recovery before reporting no new migration", () => {
    // given
    const fixture = createFixture()
    const journalPath = join(fixture.homeDir, ".omo", ".migration-journal.json")
    mkdirSync(join(fixture.homeDir, ".omo"), { recursive: true })
    writeFileSync(
      journalPath,
      JSON.stringify({
        backupMoves: [{ from: fixture.sourcePath, to: join(fixture.homeDir, ".omo", "backup.json") }],
        completedMoves: [],
        migrationId: "recovery",
        targetPath: fixture.targetPath,
        targetWrite: { additions: { task: { default_concurrency: 3 } } },
        targetWritten: false,
        version: 1,
      }),
    )
    const lines: string[] = []

    // when
    const exitCode = runConfigMigrate({
      cwd: fixture.root,
      dryRun: true,
      environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
      output: (line) => lines.push(line),
    })

    // then
    expect(exitCode).toBe(0)
    expect(existsSync(journalPath)).toBe(false)
    expect(existsSync(join(fixture.homeDir, ".omo", "backup.json"))).toBe(true)
    expect(lines.join("\n")).toContain("Recovered pending migration")
  })
  test("#given a unified config with a user edit and a legacy file #when migrating #then the edit survives, every backup it wrote is named, and a rerun writes nothing (#8187)", () => {
    // given
    const fixture = createFixture()
    mkdirSync(join(fixture.homeDir, ".omo"), { recursive: true })
    writeFileSync(fixture.targetPath, '// my notes\n{"agents":{"oracle":{"model":"anthropic/MINE"}}}\n')
    const environment = { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") }
    const lines: string[] = []

    // when
    const exitCode = runConfigMigrate({ cwd: fixture.root, environment, output: (line) => lines.push(line) })

    // then
    expect(exitCode).toBe(0)
    const migrated = readFileSync(fixture.targetPath, "utf8")
    expect(migrated).toContain("anthropic/MINE")
    expect(migrated).toContain("// my notes")
    const named = lines.flatMap((line) => (line.startsWith("backup: ") ? [line.slice("backup: ".length)] : []))
    expect(named.length).toBeGreaterThan(0)
    const onDisk = readdirSync(join(fixture.homeDir, ".omo")).filter((name) => name.startsWith("omo.jsonc.bak."))
    expect(onDisk.map((name) => join(fixture.homeDir, ".omo", name)).sort()).toEqual([...named].sort())
    for (const backup of named) {
      expect(existsSync(backup)).toBe(true)
      expect(readFileSync(backup, "utf8")).toContain("anthropic/MINE")
    }

    // when
    const before = statSync(fixture.targetPath).mtimeMs
    const rerun: string[] = []
    runConfigMigrate({ cwd: fixture.root, environment, output: (line) => rerun.push(line) })

    // then
    expect(rerun).toContain("Nothing to migrate.")
    expect(readFileSync(fixture.targetPath, "utf8")).toBe(migrated)
    expect(statSync(fixture.targetPath).mtimeMs).toBe(before)
  })
  for (const crashedAfterWrite of [false, true]) {
    test(`#given a pending journal for an existing target ${crashedAfterWrite ? "whose write already happened" : "not yet written"} #when recovery runs #then it names the backup it kept (#8187)`, () => {
      // given
      const fixture = createFixture()
      const omoDir = join(fixture.homeDir, ".omo")
      mkdirSync(omoDir, { recursive: true })
      const original = '{"agents":{"oracle":{"model":"anthropic/MINE"}}}\n'
      writeFileSync(fixture.targetPath, original)
      const backupPath = join(omoDir, "omo.jsonc.bak.planned")
      if (crashedAfterWrite) {
        writeFileSync(backupPath, original)
        writeFileSync(
          fixture.targetPath,
          '{"agents":{"oracle":{"model":"anthropic/MINE"}},"_migrations":["recovery"]}\n',
        )
      }
      writeFileSync(
        join(omoDir, ".migration-journal.json"),
        JSON.stringify({
          backupMoves: [{ from: fixture.sourcePath, to: join(omoDir, "backup.json") }],
          completedMoves: [],
          migrationId: "recovery",
          targetBackupPath: backupPath,
          targetPath: fixture.targetPath,
          targetWrite: { additions: { task: { default_concurrency: 3 } } },
          targetWritten: false,
          version: 1,
        }),
      )
      const lines: string[] = []

      // when
      runConfigMigrate({
        cwd: fixture.root,
        dryRun: true,
        environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
        output: (line) => lines.push(line),
      })

      // then
      expect(lines).toContain(`backup: ${backupPath}`)
      expect(readFileSync(backupPath, "utf8")).toBe(original)
      expect(readFileSync(fixture.targetPath, "utf8")).toContain("anthropic/MINE")
    })
  }
  // Security contract (#10975): migration output names key paths, never config values.
  for (const mode of ["text dry run", "json dry run", "text", "json"] as const) {
    test(`#given conflicting credential-like legacy and kept values #when ${mode} migration runs #then no output carries any slice of any value`, () => {
      // given
      const fixture = createCredentialConflictFixture()
      const lines: string[] = []

      // when
      const exitCode = runConfigMigrate({
        cwd: fixture.root,
        dryRun: mode.endsWith("dry run"),
        environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
        json: mode.startsWith("json"),
        output: (line) => lines.push(line),
      })

      // then
      const output = lines.join("\n")
      expect(exitCode).toBe(0)
      expect(output).toContain("skipped: [opencode].model_fallback")
      expectNoSecret(output)
      if (!mode.endsWith("dry run")) expect(readFileSync(fixture.targetPath, "utf8")).toContain(KEPT_SECRET)
    })
  }

  for (const json of [false, true]) {
    test(`#given a corrupt journal whose bytes hold a config value #when ${json ? "JSON" : "text"} migration runs #then the failure names the journal without its bytes`, () => {
      // given
      const fixture = createFixture()
      const journalPath = join(fixture.homeDir, ".omo", ".migration-journal.json")
      mkdirSync(join(fixture.homeDir, ".omo"), { recursive: true })
      writeFileSync(journalPath, `{"targetWrite": ${JOURNAL_SECRET}}`)
      const lines: string[] = []

      // when
      const exitCode = runConfigMigrate({
        cwd: fixture.root,
        environment: { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") },
        json,
        output: (line) => lines.push(line),
      })

      // then
      const output = lines.join("\n")
      expect(exitCode).toBe(1)
      expect(output).toContain("Migration journal at")
      expectNoSecret(output)
    })
  }

  test("#given conflicting credential-like values #when the real CLI migrates #then stdout, stderr and every file the run logs to stay free of the values", async () => {
    // given
    const fixture = createCredentialConflictFixture()
    const logRoot = join(fixture.root, "tmp")
    mkdirSync(logRoot, { recursive: true })
    const process_ = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts"), "config", "migrate"], {
      cwd: fixture.root,
      env: {
        ...process.env,
        HOME: fixture.homeDir,
        TMPDIR: logRoot,
        XDG_CACHE_HOME: join(fixture.root, "cache"),
        XDG_CONFIG_HOME: join(fixture.homeDir, ".config"),
        XDG_DATA_HOME: join(fixture.root, "data"),
        XDG_STATE_HOME: join(fixture.root, "state"),
      },
      stderr: "pipe",
      stdout: "pipe",
    })

    // when
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(process_.stdout).text(),
      new Response(process_.stderr).text(),
      process_.exited,
    ])

    // then
    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 })
    expect(stdout).toContain("skipped: [opencode].model_fallback")
    expectNoSecret(stdout)
    expectNoSecret(stderr)
    for (const file of [...listFiles(logRoot), ...listFiles(join(fixture.root, "state"))]) {
      expectNoSecret(readFileSync(file, "utf8"))
    }
  }, 60_000)

  for (const leftover of ["same", "different"] as const) {
    test(`#given a crash after the backup write but before the target write (${leftover} leftover) #when migrate runs twice #then it finishes, names a backup holding the original, and never gets stuck (#8187)`, () => {
      // given
      const fixture = createFixture()
      const omoDir = join(fixture.homeDir, ".omo")
      mkdirSync(omoDir, { recursive: true })
      const original = '{"agents":{"oracle":{"model":"anthropic/MINE"}}}\n'
      writeFileSync(fixture.targetPath, original)
      const backupPath = join(omoDir, "omo.jsonc.bak.planned")
      writeFileSync(backupPath, leftover === "same" ? original : '{"unrelated":true}\n')
      const journalPath = join(omoDir, ".migration-journal.json")
      writeFileSync(
        journalPath,
        JSON.stringify({
          backupMoves: [{ from: fixture.sourcePath, to: join(omoDir, "backup.json") }],
          completedMoves: [],
          migrationId: "recovery",
          targetBackupPath: backupPath,
          targetPath: fixture.targetPath,
          targetWrite: { additions: { task: { default_concurrency: 3 } } },
          targetWritten: false,
          version: 1,
        }),
      )
      const environment = { HOME: fixture.homeDir, XDG_CONFIG_HOME: join(fixture.homeDir, ".config") }

      // when
      const lines: string[] = []
      const first = runConfigMigrate({ cwd: fixture.root, environment, output: (line) => lines.push(line) })
      const second = runConfigMigrate({ cwd: fixture.root, environment, output: () => {} })

      // then
      expect(first).toBe(0)
      expect(second).toBe(0)
      expect(existsSync(journalPath)).toBe(false)
      expect(readFileSync(fixture.targetPath, "utf8")).toContain("_migrations")
      const named = lines.flatMap((line) => (line.startsWith("backup: ") ? [line.slice("backup: ".length)] : []))
      expect(named.length).toBeGreaterThan(0)
      expect(named.some((path) => readFileSync(path, "utf8") === original)).toBe(true)
      if (leftover === "different") expect(readFileSync(backupPath, "utf8")).toBe('{"unrelated":true}\n')
    })
  }
})
