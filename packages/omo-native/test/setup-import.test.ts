import { afterEach, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { FixtureCredentialError, readAuthStore, writeAuthStore } from "../bin/lib/auth-store.js"
import { teardownRoots, withDatabase } from "./teardown.test-support"

function sqlLiteral(value: string | null): string {
  return value === null ? "NULL" : `'${value.replace(/'/g, "''")}'`
}

// Older Bun runtimes ship no node:sqlite at all, so the module loads lazily and the fixtures that
// need a real database skip there. Production degrades the same way: setup-import.js reports the
// database credentials as not imported when the import throws. The pinned CI runtime is now Bun
// 1.4.0, which does provide node:sqlite on Windows too, so these fixtures really open database files
// under the temp root - see teardown.test-support.ts for why teardown has to own those handles.
const SQLITE_AVAILABLE = await (async () => {
  try {
    await import("node:sqlite")
    return true
  } catch {
    return false
  }
})()

async function loadDatabaseSync() {
  const sqlite = await import("node:sqlite")
  return sqlite.DatabaseSync
}

const SOURCE_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const TTY_DRIVER = resolve(fileURLToPath(new URL("tty-driver.py", import.meta.url)))
const roots: string[] = []
const transcripts: string[] = []
// Keys these tests import must be importable, and the product refuses fixed fixture markers (#16885): each run draws
// its own, and the transcripts must never show one.
const secrets = Array.from({ length: 9 }, (_, index) => `sk-${index}-${randomUUID()}`)
// A known fixture marker shape, which no store may ever receive.
const MARKER = "SK-SENTINEL-DO-NOT-LOG-16885"
secrets.push(MARKER)

// The engine's own config-value resolver: every api_key the engine reads from auth.json goes through it.
const { resolveConfigValue } = await import("@code-yeongyu/senpi")

type Fixture = { root: string; home: string; agentDir: string; xdg: string; launcher: string }
type DatabaseHandle = { readonly isOpen: boolean }

const databaseHandles: DatabaseHandle[] = []

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

async function database(
  path: string,
  version: number,
  rows: Array<[string, string, string, string | null]>,
): Promise<void> {
  mkdirSync(dirname(path), { recursive: true })
  const DatabaseSync = await loadDatabaseSync()
  const db = new DatabaseSync(path)
  databaseHandles.push(db)
  // withDatabase closes the handle on every exit path (including a throwing exec/run) and tracks it
  // for teardown, so no Windows file handle inside the temp root can outlive the fixture.
  withDatabase(db, (database) => {
    database.exec(`
      CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
      INSERT INTO auth_schema_version VALUES (1, ${version});
      CREATE TABLE auth_credentials (
        id INTEGER PRIMARY KEY, provider TEXT NOT NULL, credential_type TEXT NOT NULL,
        data TEXT NOT NULL, disabled_cause TEXT DEFAULT NULL
      );
    `)
    // exec() with literal values: a prepared INSERT would leave this writer's handle open past
    // close() under Bun 1.4 (oven-sh/bun#40001), and the reader that opens the same file next
    // would then block on the Windows file lock.
    for (const [provider, type, key, disabled] of rows) {
      database.exec(
        `INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause) VALUES (${sqlLiteral(provider)}, ${sqlLiteral(type)}, ${sqlLiteral(JSON.stringify({ key }))}, ${sqlLiteral(disabled)})`,
      )
    }
  })
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "omo-import-"))
  roots.push(root)
  const home = join(root, "home")
  const agentDir = join(root, "senpi-agent")
  const xdg = join(root, "xdg")
  const app = join(root, "app")
  mkdirSync(home, { recursive: true })
  cpSync(join(SOURCE_ROOT, "bin"), join(app, "bin"), { recursive: true })
  write(join(app, "package.json"), JSON.stringify({ name: "omo-ai", version: "test", type: "module" }))
  return { root, home, agentDir, xdg, launcher: join(app, "bin", "omo.js") }
}

function run(item: Fixture, args: string[], ttyInput?: string) {
  const before = sourceSnapshot(item)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: item.home,
    USERPROFILE: item.home,
    SENPI_CODING_AGENT_DIR: item.agentDir,
    XDG_DATA_HOME: item.xdg,
    // The opencode config the child reads is the fixture's own: an inherited OPENCODE_CONFIG or config dir would import
    // an unrelated outer file (#16885).
    XDG_CONFIG_HOME: join(item.home, ".config"),
  }
  delete env.OMO_CODING_AGENT_DIR
  delete env.PI_CODING_AGENT_DIR
  delete env.OPENCODE_CONFIG
  delete env.OPENCODE_CONFIG_DIR
  // spawnSync only returns after the child exited and was reaped, so teardown never races a live
  // child; a surfaced spawn error must fail here instead of being read as empty output.
  const result =
    ttyInput === undefined
      ? spawnSync(process.execPath, [item.launcher, ...args], { encoding: "utf8", env })
      : spawnSync("python3", [TTY_DRIVER, ttyInput, "[Y/n]", process.execPath, item.launcher, ...args], {
          encoding: "utf8",
          env,
        })
  if (result.error) throw result.error
  transcripts.push(`${result.stdout}${result.stderr}`)
  expectSourcesUntouched(before)
  return result
}

function auth(item: Fixture): Record<string, unknown> {
  return JSON.parse(readFileSync(join(item.agentDir, "auth.json"), "utf8"))
}

function hash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function sourceSnapshot(item: Fixture) {
  const paths = [
    join(item.xdg, "opencode", "auth.json"),
    join(item.home, ".omp", "agent", "agent.db"),
    join(item.home, ".gjc", "agent", "agent.db"),
  ].filter(existsSync)
  return { paths, hashes: paths.map(hash) }
}

function expectSourcesUntouched(before: ReturnType<typeof sourceSnapshot>): void {
  expect(before.paths.map(hash)).toEqual(before.hashes)
  for (const path of before.paths.filter((value) => value.endsWith("agent.db"))) {
    expect(existsSync(`${path}-wal`)).toBe(false)
    expect(existsSync(`${path}-shm`)).toBe(false)
  }
}

afterEach(() => {
  try {
    for (const transcript of transcripts) {
      for (const secret of secrets) expect(transcript).not.toContain(secret)
    }
  } finally {
    // A leaking-secret assertion must not also leak the temp roots for the rest of the run.
    transcripts.length = 0
    databaseHandles.length = 0
    teardownRoots(roots)
  }
})

describe("omo setup credential inheritance", () => {
  test("#given opencode api oauth mapped and gateway entries #when accepted #then every usable api id imports", () => {
    const item = fixture()
    write(
      join(item.xdg, "opencode", "auth.json"),
      JSON.stringify({
        google: { type: "api", key: secrets[0] },
        "anthropic-api": { type: "api", key: secrets[1] },
        xai: { type: "oauth", access: secrets[2] },
        opencode: { type: "api", key: secrets[3] },
        "opencode-go": { type: "api", key: secrets[4] },
        "zai-coding-plan": { type: "api", key: secrets[5] },
        "unknown-gateway": { type: "api", key: secrets[6] },
      }),
    )
    const before = sourceSnapshot(item)

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    expect(auth(item)).toEqual({
      google: { type: "api_key", key: secrets[0] },
      anthropic: { type: "api_key", key: secrets[1] },
      opencode: { type: "api_key", key: secrets[3] },
      "opencode-go": { type: "api_key", key: secrets[4] },
      zai: { type: "api_key", key: secrets[5] },
    })
    expect(result.stdout).toContain("imported: 5")
    expect(result.stdout).toContain("skipped-oauth: 1")
    expect(result.stdout).toContain("skipped-unmapped: 1")
    expect(result.stdout).toContain("unknown-gateway")
    expectSourcesUntouched(before)
  })

  test("#given opencode keys holding config-value syntax #when imported #then the engine resolves them to the exact source bytes", async () => {
    const item = fixture()
    const commandShaped = `!${secrets[7]} {env:HOME} \\ ü`
    const templateShaped = `${secrets[8]}$HOME\${HOME}$$$!!`
    write(
      join(item.xdg, "opencode", "auth.json"),
      JSON.stringify({
        openai: { type: "api", key: commandShaped },
        google: { type: "api", key: templateShaped },
      }),
    )

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    const stored = auth(item) as Record<string, { key: string }>
    const env = { HOME: item.home }
    expect(await resolveConfigValue(stored.openai.key, env)).toBe(commandShaped)
    expect(await resolveConfigValue(stored.google.key, env)).toBe(templateShaped)
  })

  test("#given a skipped oauth provider #when setup reports #then it names the real sign-in command", () => {
    const item = fixture()
    write(
      join(item.xdg, "opencode", "auth.json"),
      JSON.stringify({
        openai: { type: "oauth", access: secrets[0] },
        google: { type: "api", key: secrets[1] },
      }),
    )

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    // `omo auth` only prints or checks stored credentials; the sign-in surface is /login.
    expect(result.stdout).not.toContain("omo auth")
    expect(result.stdout).toContain("/login chatgpt-subscription")
  })

  test("#given a skipped oauth provider and keys to import #when accepted #then the sign-in guidance is printed exactly once", () => {
    const item = fixture()
    write(
      join(item.xdg, "opencode", "auth.json"),
      JSON.stringify({
        openai: { type: "oauth", access: secrets[0] },
        google: { type: "api", key: secrets[1] },
      }),
    )

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    expect(result.stdout.split("/login chatgpt-subscription").length - 1).toBe(1)
  })

  test("#given a skipped oauth provider and nothing to import #when setup runs #then the sign-in guidance is printed exactly once", () => {
    const item = fixture()
    write(join(item.xdg, "opencode", "auth.json"), JSON.stringify({ openai: { type: "oauth", access: secrets[0] } }))

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    expect(result.stdout.split("/login chatgpt-subscription").length - 1).toBe(1)
  })

  test("#given the user already signed in to the omo provider #when setup re-runs #then it does not ask for that sign-in again", () => {
    const item = fixture()
    write(
      join(item.agentDir, "auth.json"),
      JSON.stringify({
        "chatgpt-subscription": { type: "oauth", access: "EXISTING", refresh: "EXISTING", expires: 1 },
      }),
    )
    write(
      join(item.xdg, "opencode", "auth.json"),
      JSON.stringify({
        openai: { type: "oauth", access: secrets[0] },
        anthropic: { type: "oauth", access: secrets[1] },
      }),
    )

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain("/login chatgpt-subscription")
    expect(result.stdout).toContain("/login anthropic-subscription")
  })

  test("#given a dry run with skipped credentials #when setup previews #then the same guidance is shown", () => {
    const item = fixture()
    write(
      join(item.xdg, "opencode", "auth.json"),
      JSON.stringify({
        openai: { type: "oauth", access: secrets[0] },
        "unknown-gateway": { type: "api", key: secrets[1] },
      }),
    )

    const result = run(item, ["setup", "--dry-run"])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain("DRY RUN")
    expect(result.stdout).toContain("/login chatgpt-subscription")
    expect(result.stdout).toContain("models.json")
  })

  test.skipIf(!SQLITE_AVAILABLE)(
    "#given pinned omp and gjc databases #when accepted #then allow-listed rows import and unknown schema is noticed",
    async () => {
      const item = fixture()
      await database(join(item.home, ".omp", "agent", "agent.db"), 7, [["google", "api_key", secrets[0], null]])
      await database(join(item.home, ".gjc", "agent", "agent.db"), 4, [
        ["openai", "api_key", secrets[1], null],
        ["xai", "oauth", secrets[2], null],
        ["anthropic", "api_key", secrets[3], "disabled"],
      ])

      const result = run(item, ["setup", "--yes"])
      const output = `${result.stdout}${result.stderr}`

      expect(result.status).toBe(0)
      expect(output).not.toContain("could not inspect agent.db")
      expect(output).toContain("imported: 2")
      expect(existsSync(join(item.agentDir, "auth.json"))).toBe(true)
      expect(auth(item)).toEqual({
        google: { type: "api_key", key: secrets[0] },
        openai: { type: "api_key", key: secrets[1] },
      })
      const unknown = fixture()
      await database(join(unknown.home, ".omp", "agent", "agent.db"), 99, [["google", "api_key", secrets[0], null]])
      const unknownResult = run(unknown, ["setup", "--yes"])
      expect(unknownResult.status).toBe(0)
      expect(unknownResult.stdout).toContain("auth schema version 99 is unknown")
      expect(existsSync(join(unknown.agentDir, "auth.json"))).toBe(false)
      expect(databaseHandles.map((database) => database.isOpen)).toEqual([false, false, false])
    },
  )

  test("#given an existing senpi provider #when other keys import #then its entry stays structurally byte-identical", () => {
    const item = fixture()
    const existing = { type: "api_key", key: "EXISTING-NOT-A-SENTINEL", metadata: { order: [3, 2, 1] } }
    write(join(item.agentDir, "auth.json"), JSON.stringify({ google: existing }))
    write(
      join(item.xdg, "opencode", "auth.json"),
      JSON.stringify({
        google: { type: "api", key: secrets[0] },
        openai: { type: "api", key: secrets[1] },
      }),
    )

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    expect(JSON.stringify(auth(item).google)).toBe(JSON.stringify(existing))
    expect(result.stdout).toContain("skipped-existing: 1")
  })

  test("#given a pre-existing auth file #when import writes #then mode backup and idempotency are exact", () => {
    const item = fixture()
    const original = '{"google":{"type":"api_key","key":"EXISTING"}}\n'
    write(join(item.agentDir, "auth.json"), original)
    chmodSync(join(item.agentDir, "auth.json"), 0o644)
    write(join(item.xdg, "opencode", "auth.json"), JSON.stringify({ openai: { type: "api", key: secrets[0] } }))

    const first = run(item, ["setup", "--yes"])
    const files = readdirSync(item.agentDir)
    const backup = files.find((name) => /^auth\.json\.bak-\d{8}T\d{6}\.\d{3}Z$/.test(name))
    expect(first.status).toBe(0)
    // Windows has no POSIX mode bits: chmod is a no-op and stat reports a default, so the 0600
    // contract is only assertable where permission bits actually exist.
    if (process.platform !== "win32") expect(statSync(join(item.agentDir, "auth.json")).mode & 0o777).toBe(0o600)
    expect(backup).toBeDefined()
    expect(readFileSync(join(item.agentDir, backup!), "utf8")).toBe(original)
    const afterFirst = readFileSync(join(item.agentDir, "auth.json"), "utf8")

    const second = run(item, ["setup", "--yes"])

    expect(second.status).toBe(0)
    expect(second.stdout).toContain("imported: 0")
    expect(readFileSync(join(item.agentDir, "auth.json"), "utf8")).toBe(afterFirst)
    expect(readdirSync(item.agentDir)).toEqual(files)
  })

  test("#given dry-run #when setup runs #then auth remains absent", () => {
    const item = fixture()
    write(join(item.xdg, "opencode", "auth.json"), JSON.stringify({ openai: { type: "api", key: secrets[0] } }))
    const result = run(item, ["setup", "--dry-run"])
    expect(result.status).toBe(0)
    expect(existsSync(join(item.agentDir, "auth.json"))).toBe(false)
    expect(`${result.stdout}${result.stderr}`).toContain("DRY RUN")
  })

  test.skipIf(process.platform === "win32")(
    "#given declined consent #when setup runs #then auth remains absent",
    () => {
      const item = fixture()
      write(join(item.xdg, "opencode", "auth.json"), JSON.stringify({ openai: { type: "api", key: secrets[0] } }))
      const result = run(item, ["setup"], "n\n")
      expect(result.status).toBe(0)
      expect(existsSync(join(item.agentDir, "auth.json"))).toBe(false)
      expect(`${result.stdout}${result.stderr}`).toContain("Import cancelled")
    },
  )

  test("#given malformed senpi auth #when accepted #then it warns and skips all writes", () => {
    const item = fixture()
    const path = join(item.agentDir, "auth.json")
    write(path, '{"google":{"key":"BROKEN"')
    write(join(item.xdg, "opencode", "auth.json"), JSON.stringify({ openai: { type: "api", key: secrets[0] } }))
    const before = readFileSync(path, "utf8")

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain("WARN senpi: malformed auth.json; credentials were not imported")
    expect(readFileSync(path, "utf8")).toBe(before)
  })

  test("#given detected harness models #when setup reports #then guide and catalog template are emitted without model writes", () => {
    const item = fixture()
    write(join(item.xdg, "opencode", "auth.json"), "{}")
    const result = run(item, ["setup", "--dry-run"])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("docs/guide/agent-model-matching.md")
    expect(result.stdout).toContain('"models": {')
    expect(result.stdout).toContain("<custom-baseUrl-provider>/<model-id>")
    expect(existsSync(join(item.agentDir, "models.json"))).toBe(false)
  })
})

// A placeholder a test wrote is never a credential: a run that reads a fixture's store (a hand-run launcher pointed at a
// fixture's XDG dir, an inherited override) must not carry it into a real auth.json (#16885). The control keys are
// random per run, so they have no shape a later run could leak either.
describe("fixture credential markers (#16885)", () => {
  test("#given an opencode store mixing fixture markers with a real key #when accepted #then only the real key is written", () => {
    const item = fixture()
    const control = `sk-${randomUUID()}`
    write(
      join(item.xdg, "opencode", "auth.json"),
      JSON.stringify({
        google: { type: "api", key: MARKER },
        openai: { type: "api", key: control },
        anthropic: { type: "api", key: "sk-test-SYNTHETIC-16885" },
      }),
    )

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    expect(auth(item)).toEqual({ openai: { type: "api_key", key: control } })
    expect(result.stdout).toContain("imported: 1")
  })

  test.skipIf(!SQLITE_AVAILABLE)(
    "#given a database whose only key is a fixture marker #when accepted #then auth.json is neither backed up nor rewritten",
    async () => {
      const item = fixture()
      const original = `{"openai":{"type":"api_key","key":"sk-${randomUUID()}"}}\n`
      write(join(item.agentDir, "auth.json"), original)
      await database(join(item.home, ".omp", "agent", "agent.db"), 7, [["google", "api_key", MARKER, null]])
      const files = readdirSync(item.agentDir)

      const result = run(item, ["setup", "--yes"])

      expect(result.status).toBe(0)
      expect(readFileSync(join(item.agentDir, "auth.json"), "utf8")).toBe(original)
      expect(readdirSync(item.agentDir)).toEqual(files)
    },
  )

  test("#given an opencode custom provider whose apiKey is a fixture marker #when accepted #then the provider carries no key", () => {
    const item = fixture()
    write(
      join(item.home, ".config", "opencode", "opencode.json"),
      JSON.stringify({
        provider: {
          "fixture-gateway": {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: "https://gateway.invalid/v1", apiKey: MARKER },
            models: { "fixture-model": {} },
          },
        },
      }),
    )

    const result = run(item, ["setup", "--yes"])

    expect(result.status).toBe(0)
    expect(existsSync(join(item.agentDir, "auth.json"))).toBe(false)
  })

  test("#given a writer handed a fixture marker #when it writes #then it refuses before touching the store", () => {
    const item = fixture()
    const path = join(item.agentDir, "auth.json")
    const original = `{"openai":{"type":"api_key","key":"sk-${randomUUID()}"}}\n`
    write(path, original)

    expect(() => writeAuthStore(path, readAuthStore(path), [{ provider: "google", key: MARKER }])).toThrow(
      FixtureCredentialError,
    )
    expect(readFileSync(path, "utf8")).toBe(original)
    expect(readdirSync(item.agentDir)).toEqual(["auth.json"])
  })
})

describe("omo setup import", () => {
  describe("#given no agent directory is configured", () => {
    describe("#when credentials are imported", () => {
      test("#then they land in the canonical branded directory", () => {
        const item = fixture()
        write(
          join(item.xdg, "opencode", "auth.json"),
          JSON.stringify({ google: { type: "api", key: "IMPORT-SECRET" } }),
        )
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: item.home,
          USERPROFILE: item.home,
          XDG_DATA_HOME: item.xdg,
        }
        delete env.OMO_CODING_AGENT_DIR
        delete env.SENPI_CODING_AGENT_DIR
        delete env.PI_CODING_AGENT_DIR

        const result = spawnSync(process.execPath, [item.launcher, "setup", "--yes"], { encoding: "utf8", env })

        expect(result.status).toBe(0)
        expect(existsSync(join(item.home, ".omo", "agent", "auth.json"))).toBe(true)
      })
    })
  })
})
