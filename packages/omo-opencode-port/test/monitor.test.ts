// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { Registration } from "../src/kernel/micro-feature.ts"
import {
  createDefaultMonitorSpawnPort,
  createMonitorFeature,
  MONITOR_TOOLS,
  type MonitorFeatureDeps,
  type MonitorSpawnOptions,
  type MonitorSpawnPort,
} from "../src/features/monitor.ts"

const mockClient: HostClient = {
  session: {
    prompt: async () => undefined,
    promptAsync: async () => undefined,
    messages: async () => undefined,
    abort: async () => undefined,
  },
}

type HookFn = (input: unknown, output: unknown) => Promise<unknown>

function toolOf(reg: Registration, name: string): V1ToolDefinition {
  const tool = reg.tools?.[name]
  if (!tool) throw new Error(`missing tool ${name}`)
  return tool as V1ToolDefinition
}

function hookOf(reg: Registration, slot: string): HookFn {
  const entry = reg.hooks?.find((h) => h.slot === slot)
  if (!entry) throw new Error(`missing hook ${slot}`)
  return entry.handler as HookFn
}

function toolCtx(): ToolContext {
  return { sessionID: "ses-monitor", agent: "main", ask: async () => undefined, abort: () => {} }
}

interface OutMessage {
  parts?: Array<{ type?: string; text?: string }>
}

function partTexts(output: { messages: OutMessage[] }): string[] {
  return output.messages.flatMap((m) => m.parts ?? []).map((p) => p.text ?? "")
}

interface FakeProc {
  binary: string
  args: string[]
  options: MonitorSpawnOptions
  pid: number
  emit(line: string): void
  finish(code: number | null): void
}

function makeFakeSpawn(pid = 4242): { procs: FakeProc[]; spawnPort: MonitorSpawnPort } {
  const procs: FakeProc[] = []
  const spawnPort: MonitorSpawnPort = (binary, args, options) => {
    const proc: FakeProc = {
      binary,
      args: [...args],
      options,
      pid,
      emit(line: string) {
        options.onStdout?.(`${line}\n`)
      },
      finish(code: number | null) {
        options.onExit?.({ code })
      },
    }
    procs.push(proc)
    return { pid }
  }
  return { procs, spawnPort }
}

describe("monitor microlith", () => {
  let projectDir = ""
  let dataDir = ""
  let seq = 0

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "omo-port-monitor-"))
    dataDir = join(projectDir, "data")
    seq = 0
  })

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true })
  })

  async function initMonitor(input: {
    durableMonitor?: unknown
    options?: Record<string, unknown>
    deps?: MonitorFeatureDeps
  } = {}): Promise<Registration> {
    const composed = createFeatureContext({
      client: mockClient,
      directory: projectDir,
      durableConfig: input.durableMonitor !== undefined ? { monitor: input.durableMonitor } : {},
      options: input.options ?? {},
    })
    const feature = createMonitorFeature({
      dataDir,
      now: () => "2026-12-13T00:00:00.000Z",
      idFactory: () => `mon-test-${++seq}`,
      ...input.deps,
    })
    return feature.init(composed.forFeature(feature))
  }

  function stateOf(id: string): Record<string, unknown> {
    return JSON.parse(readFileSync(join(dataDir, "monitor", `${id}.json`), "utf8")) as Record<string, unknown>
  }

  describe("#given the factory", () => {
    test("#then it is the monitor microlith claiming the four tools sorted", async () => {
      // given
      const feature = createMonitorFeature()
      // when
      const fake = makeFakeSpawn()
      const reg = await initMonitor({ deps: { spawnPort: fake.spawnPort } })
      // then
      expect(feature.name).toBe("monitor")
      expect(feature.apiVersion).toBe(1)
      expect(feature.provides).toEqual(["monitor"])
      expect(feature.claims?.tools).toEqual(["monitor_list", "monitor_output", "monitor_start", "monitor_stop"])
      expect(MONITOR_TOOLS).toEqual(["monitor_list", "monitor_output", "monitor_start", "monitor_stop"])
      expect(Object.keys(reg.tools ?? {}).sort()).toEqual([...MONITOR_TOOLS].sort())
      expect(typeof createDefaultMonitorSpawnPort()).toBe("function")
    })
  })

  describe("#given no config at all", () => {
    test("#then monitor tools are enabled by default and start spawns argv shell:false", async () => {
      // given
      const fake = makeFakeSpawn()
      const reg = await initMonitor({ deps: { spawnPort: fake.spawnPort } })
      // when
      const started = (await toolOf(reg, "monitor_start").execute(
        { command: ["sh", "-c", "for i in 1 2 3; do echo tick$i; done"], label: "ticks" },
        toolCtx(),
      )) as Record<string, unknown>
      // then
      expect(started["ok"]).toBe(true)
      expect(started["id"]).toBe("mon-test-1")
      expect(started["status"]).toBe("active")
      expect(fake.procs).toHaveLength(1)
      expect(fake.procs[0]!.binary).toBe("sh")
      expect(fake.procs[0]!.args).toEqual(["-c", "for i in 1 2 3; do echo tick$i; done"])
      expect(fake.procs[0]!.options.shell).toBe(false)
      const state = stateOf("mon-test-1")
      expect(state["id"]).toBe("mon-test-1")
      expect(state["label"]).toBe("ticks")
      expect(state["command"]).toEqual(["sh", "-c", "for i in 1 2 3; do echo tick$i; done"])
      expect(state["pid"]).toBe(4242)
      expect(state["startedAt"]).toBe("2026-12-13T00:00:00.000Z")
      expect(state["endedAt"]).toBeUndefined()
      expect(existsSync(join(dataDir, "monitor", "mon-test-1.log"))).toBe(true)
    })
  })

  describe("#given a running monitor with emitted lines", () => {
    test("#then output returns the buffered lines and list shows it active", async () => {
      // given
      const fake = makeFakeSpawn()
      const reg = await initMonitor({ deps: { spawnPort: fake.spawnPort } })
      const started = (await toolOf(reg, "monitor_start").execute(
        { command: ["sh", "-c", "emit ticks"], label: "ticks" },
        toolCtx(),
      )) as Record<string, unknown>
      const id = started["id"] as string
      fake.procs[0]!.emit("tick1")
      fake.procs[0]!.emit("tick2")
      // when
      const output = (await toolOf(reg, "monitor_output").execute({ id }, toolCtx())) as Record<string, unknown>
      const list = (await toolOf(reg, "monitor_list").execute({}, toolCtx())) as Record<string, unknown>
      // then
      expect(output["ok"]).toBe(true)
      expect(output["lines"]).toEqual(["tick1", "tick2"])
      expect(output["output"]).toBe("tick1\ntick2")
      expect(output["status"]).toBe("active")
      expect(output["totalLines"]).toBe(2)
      expect(list["ok"]).toBe(true)
      expect(list["active"]).toBe(1)
      const monitors = list["monitors"] as Array<Record<string, unknown>>
      expect(monitors).toHaveLength(1)
      expect(monitors[0]!["id"]).toBe(id)
      expect(monitors[0]!["label"]).toBe("ticks")
      expect(monitors[0]!["status"]).toBe("active")
      expect(monitors[0]!["lines"]).toBe(2)
      expect(monitors[0]!["lineCount"]).toBe(2)
    })

    test("#then output tail cap returns only the last lines", async () => {
      // given
      const fake = makeFakeSpawn()
      const reg = await initMonitor({ deps: { spawnPort: fake.spawnPort } })
      const started = (await toolOf(reg, "monitor_start").execute({ command: ["sh", "-c", "emit"] }, toolCtx())) as Record<
        string,
        unknown
      >
      const id = started["id"] as string
      fake.procs[0]!.emit("one")
      fake.procs[0]!.emit("two")
      fake.procs[0]!.emit("three")
      // when
      const output = (await toolOf(reg, "monitor_output").execute({ id, lines: 2 }, toolCtx())) as Record<string, unknown>
      // then
      expect(output["lines"]).toEqual(["two", "three"])
      expect(output["totalLines"]).toBe(3)
      expect(output["truncated"]).toBe(true)
    })
  })

  describe("#given monitor_stop", () => {
    test("#then it kills through the kill port, marks ended, and output retains lines", async () => {
      // given
      const fake = makeFakeSpawn()
      const kills: Array<{ pid: number; signal?: string }> = []
      const reg = await initMonitor({
        deps: {
          spawnPort: fake.spawnPort,
          killPort: (pid, signal) => {
            kills.push({ pid, signal })
            return true
          },
        },
      })
      const started = (await toolOf(reg, "monitor_start").execute(
        { command: ["sh", "-c", "emit ticks"], label: "ticks" },
        toolCtx(),
      )) as Record<string, unknown>
      const id = started["id"] as string
      fake.procs[0]!.emit("tick1")
      // when
      const stopped = (await toolOf(reg, "monitor_stop").execute({ id }, toolCtx())) as Record<string, unknown>
      const again = (await toolOf(reg, "monitor_stop").execute({ id }, toolCtx())) as Record<string, unknown>
      const list = (await toolOf(reg, "monitor_list").execute({}, toolCtx())) as Record<string, unknown>
      const output = (await toolOf(reg, "monitor_output").execute({ id }, toolCtx())) as Record<string, unknown>
      // then
      expect(stopped["ok"]).toBe(true)
      expect(stopped["status"]).toBe("ended")
      expect(stopped["stopped"]).toBe(true)
      expect(kills).toEqual([{ pid: 4242, signal: "SIGTERM" }])
      expect(again["ok"]).toBe(true)
      expect(again["alreadyEnded"]).toBe(true)
      expect(kills).toHaveLength(1)
      const monitors = list["monitors"] as Array<Record<string, unknown>>
      expect(monitors[0]!["status"]).toBe("ended")
      expect(output["status"]).toBe("ended")
      expect(output["lines"]).toEqual(["tick1"])
      expect(stateOf(id)["endedAt"]).toBe("2026-12-13T00:00:00.000Z")
    })

    test("#then a natural exit marks ended with the exit code and keeps output", async () => {
      // given
      const fake = makeFakeSpawn()
      const reg = await initMonitor({ deps: { spawnPort: fake.spawnPort } })
      const started = (await toolOf(reg, "monitor_start").execute({ command: ["sh", "-c", "emit then fail"] }, toolCtx())) as Record<
        string,
        unknown
      >
      const id = started["id"] as string
      fake.procs[0]!.emit("before-fail")
      // when
      fake.procs[0]!.finish(3)
      const list = (await toolOf(reg, "monitor_list").execute({}, toolCtx())) as Record<string, unknown>
      const output = (await toolOf(reg, "monitor_output").execute({ id }, toolCtx())) as Record<string, unknown>
      // then
      const monitors = list["monitors"] as Array<Record<string, unknown>>
      expect(monitors[0]!["status"]).toBe("ended")
      expect(monitors[0]!["exitCode"]).toBe(3)
      expect(output["lines"]).toEqual(["before-fail"])
      expect(stateOf(id)["exitCode"]).toBe(3)
    })
  })

  describe("#given invalid commands and unknown ids", () => {
    test("#then shell strings are refused before any spawn", async () => {
      // given
      const fake = makeFakeSpawn()
      const reg = await initMonitor({ deps: { spawnPort: fake.spawnPort } })
      // when
      const asString = (await toolOf(reg, "monitor_start").execute({ command: "echo hi; rm -rf /" }, toolCtx())) as Record<
        string,
        unknown
      >
      const asSingle = (await toolOf(reg, "monitor_start").execute(
        { command: ["echo hi; rm -rf /"] },
        toolCtx(),
      )) as Record<string, unknown>
      const empty = (await toolOf(reg, "monitor_start").execute({ command: [] }, toolCtx())) as Record<string, unknown>
      // then
      expect(asString["ok"]).toBe(false)
      expect(asString["code"]).toBe("shell_string_refused")
      expect(asSingle["ok"]).toBe(false)
      expect(asSingle["code"]).toBe("shell_string_refused")
      expect(empty["ok"]).toBe(false)
      expect(empty["code"]).toBe("invalid_argv")
      expect(fake.procs).toHaveLength(0)
    })

    test("#then unknown and missing ids refuse honestly", async () => {
      // given
      const reg = await initMonitor()
      // when
      const output = (await toolOf(reg, "monitor_output").execute({ id: "mon-nope" }, toolCtx())) as Record<string, unknown>
      const stop = (await toolOf(reg, "monitor_stop").execute({ id: "mon-nope" }, toolCtx())) as Record<string, unknown>
      const missing = (await toolOf(reg, "monitor_output").execute({}, toolCtx())) as Record<string, unknown>
      // then
      expect(output["ok"]).toBe(false)
      expect(output["code"]).toBe("unknown_monitor")
      expect(stop["ok"]).toBe(false)
      expect(stop["code"]).toBe("unknown_monitor")
      expect(missing["ok"]).toBe(false)
      expect(missing["code"]).toBe("missing_id")
    })
  })

  describe("#given monitor disabled in config", () => {
    test("#then every tool returns the disabled refusal and nothing spawns", async () => {
      // given
      const fake = makeFakeSpawn()
      const reg = await initMonitor({ durableMonitor: { enabled: false }, deps: { spawnPort: fake.spawnPort } })
      // when
      const results = await Promise.all([
        toolOf(reg, "monitor_start").execute({ command: ["sh", "-c", "emit"] }, toolCtx()),
        toolOf(reg, "monitor_output").execute({ id: "mon-test-1" }, toolCtx()),
        toolOf(reg, "monitor_list").execute({}, toolCtx()),
        toolOf(reg, "monitor_stop").execute({ id: "mon-test-1" }, toolCtx()),
      ])
      // then
      for (const result of results) {
        const rec = result as Record<string, unknown>
        expect(rec["ok"]).toBe(false)
        expect(rec["disabled"]).toBe(true)
        expect(rec["error"]).toBe("monitor disabled")
      }
      expect(fake.procs).toHaveLength(0)
    })

    test("#then the options monitor block can also disable it", async () => {
      // given
      const reg = await initMonitor({ options: { monitor: { enabled: false } } })
      // when
      const list = (await toolOf(reg, "monitor_list").execute({}, toolCtx())) as Record<string, unknown>
      // then
      expect(list["ok"]).toBe(false)
      expect(list["disabled"]).toBe(true)
    })
  })

  describe("#given the status injector hook", () => {
    test("#then it appends only while a monitor is active and never consumes output", async () => {
      // given
      const fake = makeFakeSpawn()
      const reg = await initMonitor({ deps: { spawnPort: fake.spawnPort } })
      const hook = hookOf(reg, "request.context.messages")
      const idle = { messages: [{ parts: [{ type: "text", text: "working" }] }] }
      await hook({ sessionID: "ses-monitor" }, idle)
      expect(partTexts(idle)).toEqual(["working"])

      const started = (await toolOf(reg, "monitor_start").execute(
        { command: ["sh", "-c", "emit ticks"], label: "ticks" },
        toolCtx(),
      )) as Record<string, unknown>
      const id = started["id"] as string
      fake.procs[0]!.emit("tick1")
      fake.procs[0]!.emit("tick2")

      // when
      const activeOut = { messages: [{ parts: [{ type: "text", text: "working" }] }] }
      const activeOut2 = { messages: [{ parts: [{ type: "text", text: "working more" }] }] }
      await hook({ sessionID: "ses-monitor" }, activeOut)
      await hook({ sessionID: "ses-monitor" }, activeOut2)
      const output = (await toolOf(reg, "monitor_output").execute({ id }, toolCtx())) as Record<string, unknown>

      // then
      const injected = partTexts(activeOut).filter((t) => t.startsWith("[monitor]"))
      expect(injected).toHaveLength(1)
      expect(injected[0]).toContain(id)
      expect(injected[0]).toContain("ticks")
      expect(injected[0]).toContain("lines 2")
      expect(partTexts(activeOut2).filter((t) => t.startsWith("[monitor]"))).toHaveLength(1)
      expect(output["lines"]).toEqual(["tick1", "tick2"])

      // when stopped, the injector goes quiet again
      await toolOf(reg, "monitor_stop").execute({ id }, toolCtx())
      const stoppedOut = { messages: [{ parts: [{ type: "text", text: "done" }] }] }
      await hook({ sessionID: "ses-monitor" }, stoppedOut)
      // then
      expect(partTexts(stoppedOut)).toEqual(["done"])
    })
  })
})
