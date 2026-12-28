import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { RunnerError } from "../in-process/runner-error"
import { RpcProcessRunner } from "../rpc-process"
import { HostUnavailableError } from "../rpc-host/daemon"
import { childOpenInput, sessionClientHarness } from "../rpc-host/session-client.test-support"
import { buildRpcSpawn } from "./spawn"

const PINNED = "2026.10.25-2"
const OLDER = "2026.10.24-3"
// The first engine that refuses a request a provider handler throws on (senpi#8465), which task.allowedProviders needs.
const ENFORCING = "2026.12.16-9"
const ANCESTRY = { parentSessionId: "nested-parent", rootSessionId: "tree-root", taskId: "worker-task" }

const spec = {
  task_id: "worker-task",
  cwd: "/synthetic/work",
  state_dir: "/synthetic/state",
  prompt: "work",
  parent_session_id: "nested-parent",
  root_session_id: "tree-root",
}

const scratch = mkdtempSync(join(tmpdir(), "spawned-by-gate-"))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))
const harness = sessionClientHarness()
afterEach(harness.release)

/** A SENPI_BIN target: the CLI inside an installed package whose manifest carries `version`, or a bare file. */
function senpiBin(version: string | "no-manifest"): string {
  const root = mkdtempSync(join(scratch, "bin-"))
  if (version === "no-manifest") {
    const bare = join(root, "senpi")
    writeFileSync(bare, "")
    return realpathSync.native(bare)
  }
  const pkg = join(root, "node_modules", "@code-yeongyu", "senpi")
  mkdirSync(join(pkg, "dist"), { recursive: true })
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@code-yeongyu/senpi", version }))
  writeFileSync(join(pkg, "dist", "cli.js"), "")
  return realpathSync.native(join(pkg, "dist", "cli.js"))
}

type Row = {
  readonly engine: string
  // The version the running engine reports (what the rpc-entry fallback launches).
  readonly running: string | undefined
  readonly bin?: string | "no-manifest"
  // What a daemon launched from the same engine answers get_protocol_info with.
  readonly host: string
  readonly accepts: boolean
}

const rows: readonly Row[] = [
  { engine: "the pinned engine", running: PINNED, host: PINNED, accepts: true },
  { engine: "an older engine", running: OLDER, host: OLDER, accepts: false },
  { engine: "a custom SENPI_BIN at an older version", running: PINNED, bin: OLDER, host: OLDER, accepts: false },
  { engine: "a custom SENPI_BIN at the pinned version", running: OLDER, bin: PINNED, host: PINNED, accepts: true },
  { engine: "an unreadable running version", running: undefined, host: "dev-build", accepts: false },
  {
    engine: "a custom SENPI_BIN with no readable manifest",
    running: PINNED,
    bin: "no-manifest",
    host: "",
    accepts: false,
  },
]

test.each(rows)("CLI spawn on $engine sends --spawned-by only when the launched engine accepts it", (row) => {
  // given the engine the descriptor will actually launch
  const bin = row.bin === undefined ? undefined : senpiBin(row.bin)
  const warnings: string[] = []
  // when the child descriptor is built
  const descriptor = buildRpcSpawn(spec, {
    onWarning: (message) => warnings.push(message),
    isBunBinary: false,
    isCompiledEngine: false,
    execPath: "/synthetic/bun",
    platform: "linux",
    parentEnv: bin === undefined ? {} : { SENPI_BIN: bin },
    resolveRpcEntry: () => "/synthetic/rpc-entry.js",
    engineVersion: row.running,
  })
  // then SENPI_BIN, when set, is the launch target, and the flag rides exactly when that engine accepts it
  if (bin === undefined) expect(descriptor.args[0]).toBe("/synthetic/rpc-entry.js")
  else expect(descriptor.command).toBe(bin)
  expect(descriptor.args.filter((arg) => arg === "--spawned-by")).toHaveLength(row.accepts ? 1 : 0)
  // and a dropped ancestry is named once, with the launch target, so the drop is diagnosable (#11352)
  const dropped = warnings.filter((message) => message.includes("--spawned-by"))
  expect(dropped).toHaveLength(row.accepts ? 0 : 1)
  if (!row.accepts)
    expect(dropped[0]).toContain(
      descriptor.command === "/synthetic/bun" ? "/synthetic/rpc-entry.js" : descriptor.command,
    )
  if (row.accepts) {
    const encoded = descriptor.args[descriptor.args.indexOf("--spawned-by") + 1]
    if (encoded === undefined) throw new Error("ancestry JSON missing")
    expect(JSON.parse(encoded)).toEqual(ANCESTRY)
  }
})

test("a Windows npm shim launch names the Senpi CLI whose engine version dropped the ancestry, not Node", () => {
  // given an npm-installed senpi at an older version, launched through Node on Windows
  const npmDir = mkdtempSync(join(scratch, "npm-"))
  const pkg = join(npmDir, "node_modules", "@code-yeongyu", "senpi")
  const cli = join(pkg, "dist", "bundle", "cli.js")
  mkdirSync(join(pkg, "dist", "bundle"), { recursive: true })
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "@code-yeongyu/senpi", version: OLDER, bin: { senpi: "dist/bundle/cli.js" } }),
  )
  writeFileSync(join(npmDir, "senpi.cmd"), "@echo off\n")
  writeFileSync(cli, "")
  const warnings: string[] = []
  // when the child descriptor is built
  const descriptor = buildRpcSpawn(spec, {
    onWarning: (message) => warnings.push(message),
    isBunBinary: false,
    isCompiledEngine: false,
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    platform: "win32",
    parentEnv: { PATH: npmDir },
    resolveRpcEntry: () => "/synthetic/rpc-entry.js",
    engineVersion: PINNED,
  })
  // then Node runs the CLI without the flag, and the drop names that CLI
  expect(descriptor.command).toBe("C:\\Program Files\\nodejs\\node.exe")
  expect(descriptor.args).not.toContain("--spawned-by")
  const dropped = warnings.filter((message) => message.includes("--spawned-by"))
  expect(dropped).toEqual([expect.stringContaining(realpathSync.native(cli))])
  expect(dropped[0]).not.toContain("node.exe")
})

/**
 * An older engine as this host installs it, for SENPI_BIN: on Windows the npm `senpi.cmd` shim (a bare `.js` path is
 * not a launcher there), elsewhere the CLI itself. `engine` is the CLI the launch runs and a drop must name.
 */
function olderInstalledEngine(): { readonly bin: string; readonly engine: string } {
  if (process.platform !== "win32") {
    const bin = senpiBin(OLDER)
    return { bin, engine: bin }
  }
  const npmDir = mkdtempSync(join(scratch, "npm-"))
  const pkg = join(npmDir, "node_modules", "@code-yeongyu", "senpi")
  mkdirSync(join(pkg, "dist", "bundle"), { recursive: true })
  writeFileSync(
    join(pkg, "package.json"),
    JSON.stringify({ name: "@code-yeongyu/senpi", version: OLDER, bin: { senpi: "dist/bundle/cli.js" } }),
  )
  writeFileSync(join(pkg, "dist", "bundle", "cli.js"), "")
  writeFileSync(join(npmDir, "senpi.cmd"), "@echo off\n")
  return {
    bin: realpathSync.native(join(npmDir, "senpi.cmd")),
    engine: realpathSync.native(join(pkg, "dist", "bundle", "cli.js")),
  }
}

test("the process runner's default spawn reports a dropped ancestry to the runner's own warning sink", async () => {
  // given a runner built as the adapter builds it (no spawn override) and an older engine as SENPI_BIN
  const { bin, engine } = olderInstalledEngine()
  const warnings: string[] = []
  let launched: readonly string[] | undefined
  const runner = new RpcProcessRunner({
    onWarning: (message) => {
      warnings.push(message)
    },
    modelAdmission: async () => {},
    spawnChild: (descriptor) => {
      launched = [descriptor.command, ...descriptor.args]
      throw new Error("spawn stopped by the test")
    },
  })
  const previous = process.env.SENPI_BIN
  process.env.SENPI_BIN = bin
  try {
    // when a child with ancestry starts
    await expect(runner.start(spec)).rejects.toThrow("spawn stopped by the test")
  } finally {
    if (previous === undefined) delete process.env.SENPI_BIN
    else process.env.SENPI_BIN = previous
  }
  // then the drop reaches the runner's sink, naming the engine it launched: the command itself, or on Windows the
  // CLI the runtime runs as its first argument
  expect(launched?.slice(0, 2)).toContain(engine)
  expect(warnings.filter((message) => message.includes("--spawned-by"))).toEqual([expect.stringContaining(engine)])
})

type DemandRow = {
  readonly engine: string
  readonly running: string | undefined
  readonly bin?: string | "no-manifest"
  readonly host: string
  // The refusal a launch demanding ancestry gets on that engine, or undefined when it starts.
  readonly refusal: "DelegationRefusedAncestryUnrecorded" | "DelegationRefusedEngineCannotEnforce" | undefined
}

// With task.allowedProviders set the launched engine must both record the child's ancestry (omo#10378) and refuse a
// provider request outside the list (senpi#8465, omo#16617). Either gap refuses the launch.
const demandRows: readonly DemandRow[] = [
  {
    engine: "an engine that records ancestry and refuses requests",
    running: ENFORCING,
    host: ENFORCING,
    refusal: undefined,
  },
  {
    engine: "an engine that records ancestry but predates senpi#8465",
    running: PINNED,
    host: PINNED,
    refusal: "DelegationRefusedEngineCannotEnforce",
  },
  { engine: "an older engine", running: OLDER, host: OLDER, refusal: "DelegationRefusedAncestryUnrecorded" },
  {
    engine: "a custom SENPI_BIN that enforces, launched from an older running engine",
    running: OLDER,
    bin: ENFORCING,
    host: ENFORCING,
    refusal: undefined,
  },
  {
    engine: "an older SENPI_BIN launched from a running engine that enforces",
    running: ENFORCING,
    bin: PINNED,
    host: PINNED,
    refusal: "DelegationRefusedEngineCannotEnforce",
  },
  {
    engine: "an unreadable running version",
    running: undefined,
    host: "dev-build",
    refusal: "DelegationRefusedAncestryUnrecorded",
  },
]

// omo#10378: with task.allowedProviders set, a child's provider gate keys on its spawn ancestry, so a launch that would
// drop it is refused instead of starting a child the allowlist cannot hold.
function ancestryRefusal(run: () => unknown): string | undefined {
  try {
    run()
    return undefined
  } catch (error) {
    if (!RunnerError.is(error) || error.failure.kind !== "model_unavailable") throw error
    return error.failure.cause instanceof Error ? error.failure.cause.name : undefined
  }
}

test.each(demandRows)(
  "CLI spawn demanding ancestry on $engine is refused exactly when the launched engine cannot hold the list",
  (row) => {
    // given a child whose launch demands its ancestry
    const bin = row.bin === undefined ? undefined : senpiBin(row.bin)
    const warnings: string[] = []
    const build = () =>
      buildRpcSpawn(
        { ...spec, requireAncestry: true },
        {
          onWarning: (message) => warnings.push(message),
          isBunBinary: false,
          isCompiledEngine: false,
          execPath: "/synthetic/bun",
          platform: "linux",
          parentEnv: bin === undefined ? {} : { SENPI_BIN: bin },
          resolveRpcEntry: () => "/synthetic/rpc-entry.js",
          engineVersion: row.running,
        },
      )
    // when the child descriptor is built
    const refused = ancestryRefusal(build)
    // then an engine that would drop the flag or send an unlisted request gets no launch; one that holds both gets the flag
    expect(refused).toBe(row.refusal)
    if (row.refusal === undefined) expect(build().args.filter((arg) => arg === "--spawned-by")).toHaveLength(1)
  },
)

test("CLI spawn demanding ancestry with no parent to record is refused", () => {
  // given a child with no parent session on an engine that accepts the flag
  const { parent_session_id: _parent, ...orphan } = spec
  // when / then
  expect(
    ancestryRefusal(() =>
      buildRpcSpawn(
        { ...orphan, requireAncestry: true },
        {
          isBunBinary: false,
          isCompiledEngine: false,
          execPath: "/synthetic/bun",
          platform: "linux",
          parentEnv: {},
          resolveRpcEntry: () => "/synthetic/rpc-entry.js",
          engineVersion: ENFORCING,
        },
      ),
    ),
  ).toBe("DelegationRefusedAncestryUnrecorded")
})

test("the process runner refuses a launch demanding ancestry before anything spawns", async () => {
  // given an older engine as SENPI_BIN
  const { bin } = olderInstalledEngine()
  const spawned: string[] = []
  const runner = new RpcProcessRunner({
    modelAdmission: async () => {},
    spawnChild: (descriptor) => {
      spawned.push(descriptor.command)
      throw new Error("spawn stopped by the test")
    },
  })
  const previous = process.env.SENPI_BIN
  process.env.SENPI_BIN = bin
  try {
    // when a child demanding its ancestry starts
    const error = await runner.start({ ...spec, requireAncestry: true }).catch((caught: unknown) => caught)
    // then it is refused with the named cause and no process was spawned
    expect(RunnerError.is(error) && error.failure.cause instanceof Error && error.failure.cause.name).toBe(
      "DelegationRefusedAncestryUnrecorded",
    )
  } finally {
    if (previous === undefined) delete process.env.SENPI_BIN
    else process.env.SENPI_BIN = previous
  }
  expect(spawned).toEqual([])
})

test.each(demandRows)(
  "host open_session demanding spawnedBy on $engine opens only when the host engine can hold the list",
  async (row) => {
    // given a daemon reporting the engine version it runs
    const host = await harness.fakeHost({ engineVersion: row.host })
    const client = harness.hostClient(host)
    // when a child demanding its ancestry opens
    const opened = client.open({
      ...childOpenInput("/tmp/sessions/spawned-by-required.jsonl"),
      spawnedBy: ANCESTRY,
      requireSpawnedBy: true,
    })
    // then a host that would drop it or send an unlisted request is refused as a fallback-allowed capability gap and
    // nothing is opened there
    if (row.refusal === undefined) {
      await opened
      const open = host.commands.find((command) => command.type === "open_session")
      expect(open?.payload.spawnedBy).toEqual(ANCESTRY)
      return
    }
    const error = await opened.then(
      () => undefined,
      (caught: unknown) => caught,
    )
    expect(error instanceof HostUnavailableError && [error.reason, error.fallbackAllowed]).toEqual(["capability", true])
    expect(host.commands.filter((command) => command.type === "open_session")).toEqual([])
  },
)

test("host open_session demanding spawnedBy with no ancestry to record is refused", async () => {
  // given a host that accepts spawnedBy and refuses unlisted requests
  const host = await harness.fakeHost({ engineVersion: ENFORCING })
  const client = harness.hostClient(host)
  // when a child with no ancestry demands it
  const error = await client
    .open({ ...childOpenInput("/tmp/sessions/spawned-by-orphan.jsonl"), requireSpawnedBy: true })
    .then(
      () => undefined,
      (caught: unknown) => caught,
    )
  // then it is refused and nothing is opened
  expect(error instanceof HostUnavailableError && error.reason).toBe("capability")
  expect(host.commands.filter((command) => command.type === "open_session")).toEqual([])
})

test.each(rows)("host open_session on $engine sends spawnedBy only when the host engine accepts it", async (row) => {
  // given a daemon reporting the engine version it runs
  const host = await harness.fakeHost({ engineVersion: row.host })
  const client = harness.hostClient(host)
  // when a child opens with its ancestry
  await client.open({ ...childOpenInput("/tmp/sessions/spawned-by.jsonl"), spawnedBy: ANCESTRY })
  // then the open still succeeds, and the field rides exactly when the host accepts it
  const open = host.commands.find((command) => command.type === "open_session")
  if (open === undefined) throw new Error("open_session missing")
  expect("spawnedBy" in open.payload).toBe(row.accepts)
  if (row.accepts) expect(open.payload.spawnedBy).toEqual(ANCESTRY)
})
