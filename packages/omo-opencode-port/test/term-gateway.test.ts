// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  createTermGatewayFeature,
  createTermGatewayPort,
  DORITERM_MCP_NAME,
  DORITERM_MCP_OPS,
  DORITERM_MCP_SCOPES,
  DORITERM_MCP_TOOLS,
  hasOpenedTerminal,
  HC_INSTALL_HINT,
  HC_MISSING_ERROR,
  listOpenedTerminals,
  parseHcError,
  parseHcList,
  parseHcRead,
  parseTermGatewayConfig,
  readTermLedger,
  recordOpenedTerminal,
  TERM_GATEWAY_MCPS,
  TERM_GATEWAY_SERVICE_KEYS,
  TERM_GATEWAY_TOOLS,
  termLedgerPath,
  type TermGatewayPort,
  type TermGatewayRunResult,
  type TermGatewayRunner,
  type TermListResult,
  type TermReadResult,
  type TermRunResult,
  type TermWaitInput,
} from "../src/features/term-gateway.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface RunnerCall {
  binary: string
  args: string[]
  timeoutMs: number
}

function makeRunner(handler: (args: readonly string[]) => TermGatewayRunResult) {
  const calls: RunnerCall[] = []
  const runner: TermGatewayRunner = (binary, args, options) => {
    calls.push({ binary, args: [...args], timeoutMs: options.timeoutMs })
    return handler(args)
  }
  return { calls, runner }
}

function verbRunner(outputs: Record<string, string>) {
  return makeRunner((args) => ({ status: 0, stdout: outputs[args[0] ?? ""] ?? "", stderr: "" }))
}

const presentWhich = (name: string): string | null => (name === "hc" ? "/fake/bin/hc" : null)
const absentWhich = (): string | null => null

function makeFeatureContext(agentDir: string, config: Record<string, unknown> = {}): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config,
    client: { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null } },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir, dataDir: join(agentDir, "data"), projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
}

function makeToolCtx() {
  return { sessionID: "ses-test", agent: "main", ask: async () => undefined, abort: () => {} }
}

describe("term-gateway feature registration", () => {
  test("#given the factory #when inspected #then it provides terminal-runtime and hc-client, claims five tools, and parses config", () => {
    const feature = createTermGatewayFeature()
    expect(feature.name).toBe("term-gateway")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["terminal-runtime", "hc-client"])
    expect(feature.claims?.tools).toEqual(["term_list", "term_run", "term_read", "term_send", "term_wait"])
    expect(TERM_GATEWAY_TOOLS).toEqual(["term_list", "term_run", "term_read", "term_send", "term_wait"])
    expect(TERM_GATEWAY_SERVICE_KEYS).toEqual(["terminal-runtime", "hc-client"])
    expect(parseTermGatewayConfig({ hcPath: "  /opt/hc  ", timeoutMs: 5000.9, other: "x" })).toEqual({
      hcPath: "/opt/hc",
      timeoutMs: 5000,
    })
    expect(parseTermGatewayConfig("nope")).toEqual({})
    expect(parseTermGatewayConfig({ hcPath: 42, timeoutMs: -1 })).toEqual({})
  })

  test("#given init #when services are read #then both service keys serve the same port and all five tools register", async () => {
    const agentDir = makeTempDir("omo-term-")
    const { runner } = verbRunner({ ls: "[]" })
    const feature = createTermGatewayFeature({ runner, whichFn: presentWhich })
    const ctx = makeFeatureContext(agentDir)
    const registration = await feature.init(ctx)
    const tools = registration.tools as Record<string, V1ToolDefinition>
    expect(Object.keys(tools)).toEqual(["term_list", "term_run", "term_read", "term_send", "term_wait"])
    const runtime = ctx.services.get("terminal-runtime") as TermGatewayPort
    const hcClient = ctx.services.get("hc-client") as TermGatewayPort
    expect(runtime).toBe(hcClient)
    expect(typeof runtime.list).toBe("function")
    expect(typeof runtime.run).toBe("function")
    expect(typeof runtime.read).toBe("function")
    expect(typeof runtime.send).toBe("function")
    expect(typeof runtime.wait).toBe("function")
    expect(runtime.ledgerPath).toBe(join(agentDir, "data", "term", "ledger.json"))
    expect(runtime.resolveBinary()).toBe("/fake/bin/hc")
  })

  test("#given an injected port #when the feature initializes #then both services serve it and tools delegate to it", async () => {
    const agentDir = makeTempDir("omo-term-")
    const seen: string[] = []
    const port: TermGatewayPort = {
      ledgerPath: "/tmp/ledger.json",
      resolveBinary: () => "/fake/bin/hc",
      probe: () => ({ present: true, binary: "/fake/bin/hc" }),
      list: async () => {
        seen.push("list")
        return { ok: true, terminals: [{ id: "t-9" }], count: 1 }
      },
      run: async () => ({ ok: true, id: "t-9" }),
      read: async () => ({ ok: true, text: "" }),
      send: async () => ({ ok: true }),
      wait: async () => ({ ok: true }),
      listOpenedTerminals: () => [],
      hasOpenedTerminal: () => false,
      recordOpenedTerminal: () => undefined,
    }
    const feature = createTermGatewayFeature({ port })
    const ctx = makeFeatureContext(agentDir)
    const registration = await feature.init(ctx)
    expect(ctx.services.get("terminal-runtime")).toBe(port)
    expect(ctx.services.get("hc-client")).toBe(port)
    const tools = registration.tools as Record<string, V1ToolDefinition>
    const result = (await tools["term_list"]!.execute({}, makeToolCtx())) as TermListResult
    expect(result.ok).toBe(true)
    expect(result.terminals).toEqual([{ id: "t-9" }])
    expect(seen).toEqual(["list"])
  })
})

describe("parseHcList", () => {
  test("#given a JSON array string #when parsed #then entries normalize id, name, status, cwd, label and pid", () => {
    const raw = JSON.stringify([
      { id: "t-1", name: "build", status: "running", cwd: "/work", label: "space=work", pid: 42 },
      { terminalId: "t-2", title: "docs", state: "idle" },
    ])
    expect(parseHcList(raw)).toEqual([
      { id: "t-1", name: "build", status: "running", cwd: "/work", label: "space=work", pid: 42 },
      { id: "t-2", name: "docs", status: "idle" },
    ])
  })

  test("#given wrapper objects #when parsed #then the wrapped array is used", () => {
    expect(parseHcList({ terminals: [{ id: "a" }] })).toEqual([{ id: "a" }])
    expect(parseHcList({ data: [{ paneId: "b", status: "blocked" }] })).toEqual([{ id: "b", status: "blocked" }])
    expect(parseHcList({ id: "solo", name: "one" })).toEqual([{ id: "solo", name: "one" }])
  })

  test("#given verbatim real hc 0.1.22 ls --all output #when parsed #then address ids and finished fields normalize", () => {
    const raw =
      '{"hidden_finished":0,"terminals":[{"address":"t1","agent":"sh","cwd":"/home/supreme/omo-oc","name":"dogfood-probe","state":"live","turn":0},{"address":"t2","agent":"sh","cwd":"/home/supreme/omo-oc","exit_code":3,"name":"dogfood-done","reason":"exited","state":"finished","turn":0}]}'
    expect(parseHcList(raw)).toEqual([
      { id: "t1", address: "t1", name: "dogfood-probe", status: "live", cwd: "/home/supreme/omo-oc", agent: "sh" },
      {
        id: "t2",
        address: "t2",
        name: "dogfood-done",
        status: "finished",
        cwd: "/home/supreme/omo-oc",
        agent: "sh",
        exitCode: 3,
        reason: "exited",
      },
    ])
    expect(parseHcList('{"hidden_finished":0,"terminals":[]}')).toEqual([])
  })

  test("#given a real hc get-shaped entry with a labels object #when parsed #then labels, derived label and pid survive", () => {
    const raw = {
      address: "t1",
      agent: "sh",
      cwd: "/home/supreme/omo-oc",
      labels: { probe: "dogfood" },
      name: "dogfood-probe",
      pid: 554123,
      state: "live",
    }
    expect(parseHcList(raw)).toEqual([
      {
        id: "t1",
        address: "t1",
        name: "dogfood-probe",
        status: "live",
        cwd: "/home/supreme/omo-oc",
        label: "probe=dogfood",
        labels: { probe: "dogfood" },
        pid: 554123,
        agent: "sh",
      },
    ])
  })

  test("#given JSON lines and plain lines #when parsed #then ids survive and junk yields nothing", () => {
    expect(parseHcList('{"id":"l1"}\n{"id":"l2","status":"running"}')).toEqual([
      { id: "l1" },
      { id: "l2", status: "running" },
    ])
    expect(parseHcList("t-1\nt-2 extra words\n")).toEqual([{ id: "t-1" }, { id: "t-2" }])
    expect(parseHcList("")).toEqual([])
    expect(parseHcList("   ")).toEqual([])
    expect(parseHcList(null)).toEqual([])
    expect(parseHcList({ nope: true })).toEqual([])
    expect(parseHcList([{ noId: true }, "junk", 7])).toEqual([])
  })
})

describe("parseHcRead", () => {
  test("#given JSON read shapes #when parsed #then text, lines and nested wrappers are extracted", () => {
    expect(parseHcRead(JSON.stringify({ id: "t-1", text: "hello\nworld", status: "running" }))).toEqual({
      text: "hello\nworld",
      terminalId: "t-1",
      status: "running",
    })
    expect(parseHcRead({ lines: ["one", "two"] })).toEqual({ text: "one\ntwo" })
    expect(parseHcRead({ data: { output: "nested" } })).toEqual({ text: "nested" })
    expect(parseHcRead(["a", "b"])).toEqual({ text: "a\nb" })
  })

  test("#given verbatim real hc read --json output #when parsed #then complete, how and text survive", () => {
    expect(parseHcRead('{"complete":true,"how":"screen","text":"dogfood-probe-output"}')).toEqual({
      text: "dogfood-probe-output",
      complete: true,
      how: "screen",
    })
    expect(parseHcRead('{"complete":true,"how":"history","text":"dogfood-probe-output"}')).toEqual({
      text: "dogfood-probe-output",
      complete: true,
      how: "history",
    })
  })

  test("#given plain text or empty input #when parsed #then the text is preserved or empty, never a throw", () => {
    expect(parseHcRead("plain\nsecond line\n")).toEqual({ text: "plain\nsecond line\n" })
    expect(parseHcRead("")).toEqual({ text: "" })
    expect(parseHcRead(undefined)).toEqual({ text: "" })
    expect(parseHcRead({ unrelated: 1 })).toEqual({ text: "" })
  })
})

describe("term-gateway opener ledger", () => {
  test("#given a dataDir #when recording and reading #then entries round-trip at term/ledger.json with first record winning", () => {
    const dataDir = makeTempDir("omo-term-ledger-")
    const ledgerPath = termLedgerPath(dataDir)
    expect(ledgerPath).toBe(join(dataDir, "term", "ledger.json"))
    expect(readTermLedger(ledgerPath)).toEqual({ version: 1, opened: [] })

    const first = recordOpenedTerminal(ledgerPath, { id: "t-1", name: "build", openedAt: "2026-12-13T00:00:00.000Z" })
    expect(first.opened).toEqual([{ id: "t-1", openedAt: "2026-12-13T00:00:00.000Z", name: "build" }])

    const second = recordOpenedTerminal(ledgerPath, { id: "t-1", name: "other", openedAt: "2026-12-13T01:00:00.000Z" })
    expect(second.opened).toEqual([{ id: "t-1", openedAt: "2026-12-13T00:00:00.000Z", name: "build" }])

    recordOpenedTerminal(ledgerPath, { id: "t-2", cwd: "/work", openedAt: "2026-12-13T02:00:00.000Z" })
    expect(listOpenedTerminals(ledgerPath)).toEqual([
      { id: "t-1", openedAt: "2026-12-13T00:00:00.000Z", name: "build" },
      { id: "t-2", openedAt: "2026-12-13T02:00:00.000Z", cwd: "/work" },
    ])
    expect(hasOpenedTerminal(ledgerPath, "t-2")).toBe(true)
    expect(hasOpenedTerminal(ledgerPath, "t-3")).toBe(false)
    expect(hasOpenedTerminal(ledgerPath, "")).toBe(false)
    const onDisk = JSON.parse(readFileSync(ledgerPath, "utf8")) as unknown
    expect(onDisk).toEqual(readTermLedger(ledgerPath))
  })

  test("#given a corrupt ledger file #when read #then it reads as empty and the next record rewrites it cleanly", () => {
    const dataDir = makeTempDir("omo-term-ledger-")
    const ledgerPath = termLedgerPath(dataDir)
    mkdirSync(join(dataDir, "term"), { recursive: true })
    writeFileSync(ledgerPath, "{not json", "utf8")
    expect(readTermLedger(ledgerPath)).toEqual({ version: 1, opened: [] })
    recordOpenedTerminal(ledgerPath, { id: "t-7", openedAt: "2026-12-13T00:00:00.000Z" })
    expect(listOpenedTerminals(ledgerPath)).toEqual([{ id: "t-7", openedAt: "2026-12-13T00:00:00.000Z" }])
  })

  test("#given an empty id #when recording #then it refuses with a usage error naming the id requirement", () => {
    const dataDir = makeTempDir("omo-term-ledger-")
    const ledgerPath = termLedgerPath(dataDir)
    let caught: unknown
    try {
      recordOpenedTerminal(ledgerPath, { id: "  " })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain("non-empty terminal id")
  })
})

describe("term-gateway absent hc refusal (K4)", () => {
  test("#given no hcPath and whichFn finds nothing #when every port verb runs #then each refuses naming hc plus the install hint and the runner is never called", async () => {
    const { calls, runner } = makeRunner(() => ({ status: 0, stdout: "[]" }))
    const port = createTermGatewayPort({ runner, whichFn: absentWhich })
    expect(port.probe()).toEqual({ present: false, missingBinary: "hc", hint: HC_INSTALL_HINT })
    expect(port.resolveBinary()).toBeUndefined()

    const results = [
      await port.list(),
      await port.run({ command: "echo hi" }),
      await port.read({ id: "t-1" }),
      await port.send({ id: "t-1", text: "hello" }),
      await port.wait({ id: "t-1" }),
    ]
    for (const result of results) {
      expect(result.ok).toBe(false)
      expect(result.error).toBe(HC_MISSING_ERROR)
      expect(result.error).toContain("hc")
      expect(result.hint).toBe(HC_INSTALL_HINT)
      expect(result.hint).toContain("hcPath")
      expect(result.hint).toContain("PATH")
      expect(result.missingBinary).toBe("hc")
    }
    expect(calls).toEqual([])
  })

  test("#given an absent hc #when term_list runs #then it refuses with the hint instead of throwing", async () => {
    const agentDir = makeTempDir("omo-term-")
    const { calls, runner } = makeRunner(() => ({ status: 0, stdout: "[]" }))
    const feature = createTermGatewayFeature({ runner, whichFn: absentWhich })
    const ctx = makeFeatureContext(agentDir)
    const registration = await feature.init(ctx)
    const tools = registration.tools as Record<string, V1ToolDefinition>
    const result = (await tools["term_list"]!.execute({}, makeToolCtx())) as TermListResult
    expect(result.ok).toBe(false)
    expect(result.error).toContain("hc")
    expect(result.hint).toContain("hcPath")
    expect(calls).toEqual([])
  })
})

describe("term-gateway binary resolution", () => {
  test("#given a PATH probe hit #when list runs #then hc ls is spawned argv-only via the resolved binary", async () => {
    // Fixture corrected to the verbatim real hc ls wrapper (address ids, state).
    const stdout =
      '{"hidden_finished":0,"terminals":[{"address":"t1","agent":"sh","cwd":"/home/supreme/omo-oc","name":"dogfood-probe","state":"live","turn":0}]}'
    const { calls, runner } = verbRunner({ ls: stdout })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.list()
    expect(result.ok).toBe(true)
    expect(result.count).toBe(1)
    expect(result.terminals).toEqual([
      { id: "t1", address: "t1", name: "dogfood-probe", status: "live", cwd: "/home/supreme/omo-oc", agent: "sh" },
    ])
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["ls"], timeoutMs: 30_000 }])
    expect(calls.every((call) => call.args.every((arg) => typeof arg === "string"))).toBe(true)
  })

  test("#given list filters #when status is given #then filtering is local and the argv stays plain ls", async () => {
    const stdout =
      '{"hidden_finished":0,"terminals":[{"address":"t1","agent":"sh","cwd":"/home/supreme/omo-oc","name":"dogfood-probe","state":"live","turn":0},{"address":"t2","agent":"sh","cwd":"/home/supreme/omo-oc","exit_code":3,"name":"dogfood-done","reason":"exited","state":"finished","turn":0}]}'
    const { calls, runner } = verbRunner({ ls: stdout })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.list({ status: "live" })
    expect(result.terminals).toEqual([
      { id: "t1", address: "t1", name: "dogfood-probe", status: "live", cwd: "/home/supreme/omo-oc", agent: "sh" },
    ])
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["ls"], timeoutMs: 30_000 }])
    const bad = await port.list({ name: "-evil" })
    expect(bad.ok).toBe(false)
    expect(bad.error).toContain("invalid name")
    expect(calls).toHaveLength(1)
  })

  test("#given a K=V label filter #when list runs #then hc ls receives --label server-side and the entry survives", async () => {
    const stdout =
      '{"hidden_finished":0,"terminals":[{"address":"t1","agent":"sh","cwd":"/home/supreme/omo-oc","name":"dogfood-probe","state":"live","turn":0}]}'
    const { calls, runner } = verbRunner({ ls: stdout })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.list({ label: "probe=dogfood" })
    expect(result.ok).toBe(true)
    expect(result.count).toBe(1)
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["ls", "--label", "probe=dogfood"], timeoutMs: 30_000 }])
  })

  test("#given a verbatim hc stderr error JSON with exit 3 #when list runs #then the refusal surfaces message, hint and kind", async () => {
    expect(parseHcError('{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \\"t999\\""}}')).toEqual({
      message: 'no terminal "t999"',
      hint: "see `hc ls --all`",
      kind: "not_found",
    })
    expect(parseHcError("plain stderr line")).toBeUndefined()
    const { runner } = makeRunner(() => ({
      status: 3,
      stdout: "",
      stderr: '{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \\"t999\\""}}',
    }))
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.list()
    expect(result.ok).toBe(false)
    expect(result.error).toBe('no terminal "t999"')
    expect(result.hint).toBe("see `hc ls --all`")
    expect(result.kind).toBe("not_found")
    expect(result.exitStatus).toBe(3)
    expect(result.terminals).toBeUndefined()
  })

  test("#given a configured hcPath #when resolving #then the config path wins over the PATH probe", async () => {
    const { calls, runner } = verbRunner({ ls: "[]" })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich, hcPath: "/configured/hc" })
    expect(port.resolveBinary()).toBe("/configured/hc")
    const result = await port.list()
    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ binary: "/configured/hc", args: ["ls"], timeoutMs: 30_000 }])
  })

  test("#given hcPath in feature config #when term_list runs #then the configured binary is used even with no PATH hit", async () => {
    const agentDir = makeTempDir("omo-term-")
    const { calls, runner } = verbRunner({ ls: "[]" })
    const feature = createTermGatewayFeature({ runner, whichFn: absentWhich })
    const ctx = makeFeatureContext(agentDir, { hcPath: "/configured/hc" })
    const registration = await feature.init(ctx)
    const tools = registration.tools as Record<string, V1ToolDefinition>
    const result = (await tools["term_list"]!.execute({}, makeToolCtx())) as TermListResult
    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ binary: "/configured/hc", args: ["ls"], timeoutMs: 30_000 }])
  })
})

describe("term-gateway run, read, send, wait argv discipline", () => {
  test("#given run options #when run executes #then argv is run plus flags plus command tokens, the id is parsed, and the ledger records only the id", async () => {
    // Fixture corrected to the verbatim real hc run --bg result (address id, state).
    const dataDir = makeTempDir("omo-term-data-")
    const { calls, runner } = verbRunner({
      run: '{"address":"t1","agent":"sh","cwd":"/home/supreme/omo-oc","name":"dogfood-probe","state":"live","turn":0}',
    })
    const port = createTermGatewayPort({
      runner,
      whichFn: presentWhich,
      dataDir,
      now: () => "2026-12-13T03:00:00.000Z",
    })
    const result = await port.run({
      command: "deploy --token secret123",
      name: "build",
      cwd: "/tmp/work",
      label: "space=work",
      bg: true,
    })
    expect(result.ok).toBe(true)
    expect(result.id).toBe("t1")
    expect(result.name).toBe("build")
    expect(result.terminalStatus).toBe("live")
    expect(result.ledgerRecorded).toBe(true)
    expect(calls).toEqual([
      {
        binary: "/fake/bin/hc",
        args: ["run", "--bg", "--name", "build", "--cwd", "/tmp/work", "--label", "space=work", "deploy --token secret123"],
        timeoutMs: 30_000,
      },
    ])
    expect(JSON.stringify(result)).not.toContain("secret123")
    const ledgerPath = termLedgerPath(dataDir)
    expect(listOpenedTerminals(ledgerPath)).toEqual([
      { id: "t1", openedAt: "2026-12-13T03:00:00.000Z", name: "build", cwd: "/tmp/work" },
    ])
    expect(readFileSync(ledgerPath, "utf8")).not.toContain("secret123")
    expect(readFileSync(ledgerPath, "utf8")).not.toContain("deploy")
    expect(port.hasOpenedTerminal("t1")).toBe(true)
  })

  test("#given an argv array #when run executes #then tokens pass through verbatim after the run verb", async () => {
    const { calls, runner } = verbRunner({ run: "t-plain" })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.run({ argv: ["echo", "hi there"] })
    expect(result.ok).toBe(true)
    expect(result.id).toBe("t-plain")
    expect(result.ledgerRecorded).toBe(false)
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["run", "echo", "hi there"], timeoutMs: 30_000 }])
  })

  test("#given invalid run input #when run executes #then it refuses before any spawn", async () => {
    const { calls, runner } = verbRunner({ run: "{}" })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const noCommand = await port.run({})
    expect(noCommand.ok).toBe(false)
    expect(noCommand.error).toContain("requires command")
    const emptyArgv = await port.run({ argv: [] })
    expect(emptyArgv.ok).toBe(false)
    expect(emptyArgv.error).toContain("argv")
    const dashName = await port.run({ command: "echo hi", name: "-evil" })
    expect(dashName.ok).toBe(false)
    expect(dashName.error).toContain("invalid name")
    expect(calls).toEqual([])
  })

  test("#given a failing run #when hc exits nonzero #then the refusal names the exit code but never echoes command or stderr detail", async () => {
    const { runner } = makeRunner(() => ({ status: 2, stdout: "", stderr: "boom secret123" }))
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = (await port.run({ command: "deploy secret123" })) as TermRunResult
    expect(result.ok).toBe(false)
    expect(result.error).toContain("exited 2")
    expect(result.exitStatus).toBe(2)
    expect(JSON.stringify(result)).not.toContain("secret123")
    expect(JSON.stringify(result)).not.toContain("boom")
  })

  test("#given read lines #when read executes #then argv is read plus id plus --json and only the trailing lines return", async () => {
    const { calls, runner } = verbRunner({ read: "one\ntwo\nthree\nfour" })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const full = await port.read({ id: "t-1" })
    expect(full).toEqual({ ok: true, id: "t-1", text: "one\ntwo\nthree\nfour" })
    const sliced = await port.read({ id: "t-1", lines: 2 })
    expect(sliced).toEqual({ ok: true, id: "t-1", text: "three\nfour" })
    expect(calls).toEqual([
      { binary: "/fake/bin/hc", args: ["read", "t-1", "--json"], timeoutMs: 30_000 },
      { binary: "/fake/bin/hc", args: ["read", "t-1", "--json"], timeoutMs: 30_000 },
    ])
    const badId = await port.read({ id: "-x" })
    expect(badId.ok).toBe(false)
    expect(badId.error).toContain("invalid terminal id")
    expect(calls).toHaveLength(2)
  })

  test("#given verbatim real hc read --json output #when read executes #then complete and how surface with the sliced text", async () => {
    const { calls, runner } = verbRunner({ read: '{"complete":true,"how":"screen","text":"dogfood-probe-output"}' })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.read({ id: "t1" })
    expect(result).toEqual({ ok: true, id: "t1", text: "dogfood-probe-output", complete: true, how: "screen" })
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["read", "t1", "--json"], timeoutMs: 30_000 }])
  })

  test("#given a verbatim hc stderr error JSON with a zero status #when read executes #then it refuses instead of parsing as empty success", async () => {
    const { runner } = makeRunner(() => ({
      status: 0,
      stdout: "",
      stderr: '{"error":{"hint":"see `hc ls --all`","kind":"not_found","message":"no terminal \\"t999\\""}}',
    }))
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.read({ id: "t999" })
    expect(result.ok).toBe(false)
    expect(result.error).toBe('no terminal "t999"')
    expect(result.kind).toBe("not_found")
    expect(result.text).toBeUndefined()
  })

  test("#given failing read output #when hc exits nonzero #then stderr detail is surfaced for diagnosis", async () => {
    const { runner } = makeRunner(() => ({ status: 9, stdout: "", stderr: "no such terminal\n" }))
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.read({ id: "t-gone" })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("exited 9")
    expect(result.error).toContain("no such terminal")
    expect(result.exitStatus).toBe(9)
  })

  test("#given send flags #when send executes #then argv carries flags before id and text, and the result never echoes the text", async () => {
    const { calls, runner } = verbRunner({ send: '{"started":null,"status":null,"turn":0}' })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.send({ id: "t-1", text: "hunter2-secret-token", wait: true, force: true })
    expect(result).toEqual({ ok: true, id: "t-1" })
    expect(JSON.stringify(result)).not.toContain("hunter2-secret-token")
    expect(calls).toEqual([
      { binary: "/fake/bin/hc", args: ["send", "--wait", "--force", "t-1", "hunter2-secret-token"], timeoutMs: 30_000 },
    ])
    const empty = await port.send({ id: "t-1", text: "" })
    expect(empty.ok).toBe(false)
    expect(empty.error).toContain("requires text")
    expect(calls).toHaveLength(1)
  })

  test("#given a failing send #when hc exits nonzero #then the refusal carries no sent text and no stderr echo", async () => {
    const { runner } = makeRunner(() => ({ status: 3, stdout: "", stderr: "blocked echo hunter2-secret-token" }))
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.send({ id: "t-1", text: "hunter2-secret-token" })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("exited 3")
    expect(JSON.stringify(result)).not.toContain("hunter2-secret-token")
    expect(JSON.stringify(result)).not.toContain("blocked echo")
  })

  test("#given wait children and marker #when wait executes #then argv maps the flags, timeout bounds the runner, and the real timeout check-in JSON is parsed", async () => {
    // Fixture corrected to the verbatim real hc wait timeout check-in (terminal key, reason timeout).
    const { calls, runner } = verbRunner({
      wait: '{"children":[],"ended":false,"exit_code":null,"reason":"timeout","signal":null,"status":null,"terminal":"t1","turn":0}',
    })
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.wait({ id: "t-1", children: "all", marker: "DONE", timeoutMs: 1234 })
    expect(result.ok).toBe(true)
    expect(result.id).toBe("t-1")
    expect(result.terminal).toBe("t1")
    expect(result.reason).toBe("timeout")
    expect(result.ended).toBe(false)
    expect(result.terminalStatus).toBeUndefined()
    expect(result.exitCode).toBeUndefined()
    expect(result.output).toContain("timeout")
    // timeoutMs 1234 becomes hc --timeout 2 (rounded up) with a 5000ms runner grace buffer.
    expect(calls).toEqual([
      { binary: "/fake/bin/hc", args: ["wait", "--children", "all", "--output", "DONE", "--timeout", "2", "t-1"], timeoutMs: 6234 },
    ])
    const badChildren = await port.wait({ id: "t-1", children: "sometimes" as TermWaitInput["children"] })
    expect(badChildren.ok).toBe(false)
    expect(badChildren.error).toContain("invalid children")
    expect(calls).toHaveLength(1)
  })
})

describe("term-gateway runner failures", () => {
  test("#given a throwing runner #when list runs #then the spawn failure surfaces as a refusal result, not a throw", async () => {
    const runner: TermGatewayRunner = () => {
      throw new Error("spawn /fake/bin/hc ENOENT")
    }
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.list()
    expect(result.ok).toBe(false)
    expect(result.error).toContain("ENOENT")
  })

  test("#given a runner result without a status #when list runs #then stdout is still parsed tolerantly", async () => {
    const { runner } = makeRunner(() => ({ stdout: JSON.stringify([{ id: "t-1" }]) }))
    const port = createTermGatewayPort({ runner, whichFn: presentWhich })
    const result = await port.list()
    expect(result.ok).toBe(true)
    expect(result.terminals).toEqual([{ id: "t-1" }])
  })
})

describe("term-gateway tools end to end", () => {
  test("#given the feature with a fake runner #when term_run, term_read, term_send and term_wait run #then argv and the ledger under dataDir are correct", async () => {
    const agentDir = makeTempDir("omo-term-")
    const { calls, runner } = makeRunner((args) => {
      if (args[0] === "run")
        return {
          status: 0,
          stdout: '{"address":"t5","agent":"sh","cwd":"/home/supreme/omo-oc","name":"job","state":"live","turn":0}',
          stderr: "",
        }
      if (args[0] === "read") return { status: 0, stdout: '{"complete":true,"how":"screen","text":"build ok"}', stderr: "" }
      if (args[0] === "wait") return { status: 0, stdout: "finished", stderr: "" }
      return { status: 0, stdout: "", stderr: "" }
    })
    const feature = createTermGatewayFeature({ runner, whichFn: presentWhich })
    const ctx = makeFeatureContext(agentDir)
    const registration = await feature.init(ctx)
    const tools = registration.tools as Record<string, V1ToolDefinition>

    const runResult = (await tools["term_run"]!.execute({ command: "make", name: "job" }, makeToolCtx())) as TermRunResult
    expect(runResult.ok).toBe(true)
    expect(runResult.id).toBe("t5")
    expect(runResult.ledgerRecorded).toBe(true)
    expect(listOpenedTerminals(termLedgerPath(join(agentDir, "data"))).map((entry) => entry.id)).toEqual(["t5"])

    const readResult = (await tools["term_read"]!.execute({ id: "t5" }, makeToolCtx())) as TermReadResult
    expect(readResult).toEqual({ ok: true, id: "t5", text: "build ok", complete: true, how: "screen" })

    const sendResult = (await tools["term_send"]!.execute({ id: "t5", text: "continue please" }, makeToolCtx())) as { ok: boolean }
    expect(sendResult.ok).toBe(true)

    const waitResult = (await tools["term_wait"]!.execute({ id: "t5", timeoutMs: 999 }, makeToolCtx())) as { ok: boolean; output?: string }
    expect(waitResult.ok).toBe(true)
    expect(waitResult.output).toBe("finished")

    expect(calls.map((call) => call.args)).toEqual([
      ["run", "--name", "job", "make"],
      ["read", "t5", "--json"],
      ["send", "t5", "continue please"],
      ["wait", "--timeout", "1", "t5"],
    ])
    expect(calls.every((call) => call.binary === "/fake/bin/hc")).toBe(true)
    expect(calls[3]?.timeoutMs).toBe(5999)
  })

  test("#given a tool call with a dash-led id #when term_read runs #then it refuses before spawning hc", async () => {
    const agentDir = makeTempDir("omo-term-")
    const { calls, runner } = verbRunner({ read: "x" })
    const feature = createTermGatewayFeature({ runner, whichFn: presentWhich })
    const ctx = makeFeatureContext(agentDir)
    const registration = await feature.init(ctx)
    const tools = registration.tools as Record<string, V1ToolDefinition>
    const result = (await tools["term_read"]!.execute({ id: "--force" }, makeToolCtx())) as { ok: boolean; error?: string }
    expect(result.ok).toBe(false)
    expect(result.error).toContain("invalid terminal id")
    expect(calls).toEqual([])
  })
})

interface DoritermMcpServerRecord {
  type?: unknown
  command?: unknown
  tools?: Record<string, V1ToolDefinition>
}

interface DoritermMcpResultLike {
  ok: boolean
  error?: string
  hint?: string
  requiredScope?: string
  missingBinary?: string
  id?: string
  text?: string
  terminals?: TermListEntryLike[]
  count?: number
}

interface TermListEntryLike {
  id: string
  address?: string
  name?: string
  status?: string
  cwd?: string
  agent?: string
}

async function makeDoritermMcp(outputs: Record<string, string>, whichFn: typeof presentWhich | typeof absentWhich = presentWhich) {
  const agentDir = makeTempDir("omo-term-mcp-")
  const { calls, runner } = verbRunner(outputs)
  const feature = createTermGatewayFeature({ runner, whichFn })
  const ctx = makeFeatureContext(agentDir)
  const registration = await feature.init(ctx)
  const mcps = registration.mcps as Record<string, DoritermMcpServerRecord>
  const server = mcps["doriterm"]!
  const tool = server.tools!["doriterm_term"]!
  return { feature, registration, mcps, server, tool, calls }
}

describe("term-gateway doriterm MCP claim (W5c)", () => {
  test("#given the factory #when inspected #then claims.mcps includes doriterm exactly once and tool claims stay at five", () => {
    const feature = createTermGatewayFeature()
    expect(feature.claims?.mcps).toEqual(["doriterm"])
    expect(feature.claims?.mcps?.filter((name) => name === "doriterm")).toHaveLength(1)
    expect(feature.claims?.tools).toEqual(["term_list", "term_run", "term_read", "term_send", "term_wait"])
    expect(TERM_GATEWAY_MCPS).toEqual(["doriterm"])
    expect(DORITERM_MCP_NAME).toBe("doriterm")
    expect(DORITERM_MCP_TOOLS).toEqual(["doriterm_term"])
    expect(DORITERM_MCP_OPS).toEqual(["list", "run", "read", "send", "wait"])
    expect(DORITERM_MCP_SCOPES).toEqual(["read", "act"])
  })

  test("#given init #when the registration is read #then mcps holds exactly one doriterm server with exactly one MCP tool and plugin tools stay at five", async () => {
    const { registration, mcps, server, tool } = await makeDoritermMcp({ ls: "[]" })
    expect(Object.keys(mcps)).toEqual(["doriterm"])
    expect(server.type).toBe("local")
    const command = server.command as string[]
    expect(command[0]).toBe("bun")
    expect(command[1]).toBe("run")
    expect(String(command[2])).toEndWith(join("src", "mcp", "doriterm-server.ts"))
    expect(Object.keys(server.tools ?? {})).toEqual(["doriterm_term"])
    const args = tool.args as Record<string, { enum?: string[] }>
    expect(args["op"]?.enum).toEqual(["list", "run", "read", "send", "wait"])
    expect(args["scope"]?.enum).toEqual(["read", "act"])
    const tools = registration.tools as Record<string, V1ToolDefinition>
    expect(Object.keys(tools)).toEqual(["term_list", "term_run", "term_read", "term_send", "term_wait"])
  })

  test("#given scope read #when list runs through doriterm_term #then the fake runner answers hc ls", async () => {
    // Fixture corrected to the verbatim real hc ls wrapper (address ids).
    const { tool, calls } = await makeDoritermMcp({
      ls: '{"hidden_finished":0,"terminals":[{"address":"t1","agent":"sh","cwd":"/home/supreme/omo-oc","name":"dogfood-probe","state":"live","turn":0}]}',
    })
    const result = (await tool.execute({ op: "list", scope: "read" }, makeToolCtx())) as DoritermMcpResultLike
    expect(result.ok).toBe(true)
    expect(result.terminals).toEqual([
      { id: "t1", address: "t1", name: "dogfood-probe", status: "live", cwd: "/home/supreme/omo-oc", agent: "sh" },
    ])
    expect(result.count).toBe(1)
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["ls"], timeoutMs: 30_000 }])
  })

  test("#given scope read #when read runs through doriterm_term #then the fake runner answers hc read", async () => {
    const { tool, calls } = await makeDoritermMcp({ read: "hello from hc" })
    const result = (await tool.execute({ op: "read", scope: "read", id: "t-1" }, makeToolCtx())) as DoritermMcpResultLike
    expect(result).toEqual({ ok: true, id: "t-1", text: "hello from hc" })
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["read", "t-1", "--json"], timeoutMs: 30_000 }])
  })

  test("#given scope read #when run, send or wait runs #then each refuses naming scope act and the runner is never called", async () => {
    const cases: Record<string, unknown>[] = [
      { op: "run", scope: "read", command: "make" },
      { op: "send", scope: "read", id: "t-1", text: "hi" },
      { op: "wait", scope: "read", id: "t-1" },
    ]
    for (const args of cases) {
      const { tool, calls } = await makeDoritermMcp({ ls: "[]", run: "{}", read: "", send: "", wait: "" })
      const result = (await tool.execute(args, makeToolCtx())) as DoritermMcpResultLike
      expect(result.ok).toBe(false)
      expect(result.error).toContain('requires scope "act"')
      expect(result.error).toContain(String(args["op"]))
      expect(result.requiredScope).toBe("act")
      expect(result.hint).toContain("act")
      expect(calls).toEqual([])
    }
  })

  test("#given a missing scope #when an act op runs and when list runs #then both refuse before the runner and the act refusal names scope act", async () => {
    const { tool, calls } = await makeDoritermMcp({ ls: "[]", run: "{}" })
    const runResult = (await tool.execute({ op: "run", command: "make" }, makeToolCtx())) as DoritermMcpResultLike
    expect(runResult.ok).toBe(false)
    expect(runResult.error).toContain('requires scope "act"')
    expect(runResult.requiredScope).toBe("act")
    const listResult = (await tool.execute({ op: "list" }, makeToolCtx())) as DoritermMcpResultLike
    expect(listResult.ok).toBe(false)
    expect(listResult.error).toContain("scope")
    expect(calls).toEqual([])
  })

  test("#given scope act #when run runs through doriterm_term #then the fake runner answers and the argv matches the term_run tool", async () => {
    const { tool, calls } = await makeDoritermMcp({
      run: '{"address":"t8","agent":"sh","cwd":"/home/supreme/omo-oc","name":"job","state":"live","turn":0}',
    })
    const result = (await tool.execute({ op: "run", scope: "act", command: "make", name: "job" }, makeToolCtx())) as DoritermMcpResultLike
    expect(result.ok).toBe(true)
    expect(result.id).toBe("t8")
    expect(calls).toEqual([{ binary: "/fake/bin/hc", args: ["run", "--name", "job", "make"], timeoutMs: 30_000 }])
  })

  test("#given scope act #when read, send and wait run #then act is a superset scope and the fake runner answers each op", async () => {
    const { tool, calls } = await makeDoritermMcp({ read: "output text", send: "", wait: "finished" })
    const readResult = (await tool.execute({ op: "read", scope: "act", id: "t-1" }, makeToolCtx())) as DoritermMcpResultLike
    expect(readResult.ok).toBe(true)
    expect(readResult.text).toBe("output text")
    const sendResult = (await tool.execute({ op: "send", scope: "act", id: "t-1", text: "continue" }, makeToolCtx())) as DoritermMcpResultLike
    expect(sendResult.ok).toBe(true)
    const waitResult = (await tool.execute({ op: "wait", scope: "act", id: "t-1" }, makeToolCtx())) as DoritermMcpResultLike
    expect(waitResult.ok).toBe(true)
    expect(calls.map((call) => call.args)).toEqual([
      ["read", "t-1", "--json"],
      ["send", "t-1", "continue"],
      ["wait", "--timeout", "30", "t-1"],
    ])
  })

  test("#given an unknown scope #when list runs #then it refuses naming scope and the runner is never called", async () => {
    const { tool, calls } = await makeDoritermMcp({ ls: "[]" })
    const result = (await tool.execute({ op: "list", scope: "admin" }, makeToolCtx())) as DoritermMcpResultLike
    expect(result.ok).toBe(false)
    expect(result.error).toContain("scope")
    expect(calls).toEqual([])
  })

  test("#given an unknown op #when it runs with scope act #then it refuses naming the op and the runner is never called", async () => {
    const { tool, calls } = await makeDoritermMcp({ ls: "[]" })
    const result = (await tool.execute({ op: "kill", scope: "act", id: "t-1" }, makeToolCtx())) as DoritermMcpResultLike
    expect(result.ok).toBe(false)
    expect(result.error).toContain("unknown op")
    expect(result.error).toContain("kill")
    expect(calls).toEqual([])
  })

  test("#given an absent hc binary #when an act-scope run passes the scope check #then it still refuses naming hc and the runner is never called", async () => {
    const { tool, calls } = await makeDoritermMcp({ run: "{}" }, absentWhich)
    const result = (await tool.execute({ op: "run", scope: "act", command: "make" }, makeToolCtx())) as DoritermMcpResultLike
    expect(result.ok).toBe(false)
    expect(result.error).toBe(HC_MISSING_ERROR)
    expect(result.error).toContain("hc")
    expect(result.missingBinary).toBe("hc")
    expect(result.hint).toBe(HC_INSTALL_HINT)
    expect(calls).toEqual([])
  })
})
