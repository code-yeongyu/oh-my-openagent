#!/usr/bin/env bun
// #15636 on REAL rpc hosts with the built omo extension: the caller's session lives on host A, and the agent dir's shared
// host B (the legacy `rpc.sock`, where thread_create opens sessions) is SIGSTOPped, so it takes connections and never
// answers. The caller's eval cell times one thread_create: it must answer device_unavailable typed inside the 60 s a
// host-tool bridge gives a call (the 50 s call budget starts after the receipt admission and leaves the rest for the
// answer), and once B continues it must hold no session the create made.
import { join } from "node:path"
import { mkdirSync } from "node:fs"
import {
  HostClient,
  makeScratch,
  startRealHost,
  startFakeModelServer,
  writeMockModelsJson,
  installCleanupHooks,
  cleanupAllAndWait,
  createReport,
  flag,
  pgrepPids,
  stopOwnedShardHosts,
  verifyCleanup,
} from "./lib/harness.mjs"

const BRIDGE_MS = 60_000
const report = createReport("stopped-shared-host-create")
installCleanupHooks()
const scratch = makeScratch("stopped-shared-host-create")
const textOf = (message) =>
  typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? message.content.map((part) => part?.text ?? "").join("")
      : ""
const CREATE = {
  name: "eval",
  args: {
    language: "js",
    summary: "QA: time one thread_create while the shared host is stopped",
    code: `const started = Date.now(); const out = JSON.parse((await tool.thread_create({ name: "qa-15636-child" })).text); print(JSON.stringify({ qa15636: true, ms: Date.now() - started, kind: out.kind, code: out.error?.code ?? null, reason: out.error?.details?.reason ?? null }))`,
  },
}
let fake
const choose = () => {
  const messages = fake?.requests.at(-1)?.messages ?? []
  const last = messages.at(-1)
  const lastUser = textOf([...messages].reverse().find((message) => message.role === "user"))
  if (last?.role !== "user") return { text: "done" }
  if (lastUser.includes("Create the stopped-host thread")) return { toolCalls: [CREATE] }
  return { text: "ok" }
}
fake = await startFakeModelServer(
  new Proxy([], {
    get: (target, key) => (key === "length" ? 1e9 : /^\d+$/.test(String(key)) ? choose() : Reflect.get(target, key)),
  }),
)
writeMockModelsJson(scratch.agentDir, fake)
const extension = join(process.cwd(), "packages/omo-senpi/plugin/extensions/omo.js")
const configAgent = join(scratch.dir, ".omo", "agent")
mkdirSync(configAgent, { recursive: true })
await Bun.write(join(configAgent, "settings.json"), "{}")
await Bun.write(join(configAgent, "models.json"), await Bun.file(join(scratch.agentDir, "models.json")).text())
const shared = join(configAgent, "rpc", "rpc.sock")
scratch.env.SENPI_RPC_SOCKET = shared
delete scratch.env.OMO_CODING_AGENT_DIR
delete scratch.env.CODING_AGENT_DIR
scratch.env.HOME = scratch.dir
const hostArgs = ["--provider", "mock", "--model", "mock-model", "--extension", extension]
const stopped = await startRealHost(scratch, { socketPath: shared, extraArgs: hostArgs })
const callerHost = await startRealHost(scratch, { socketPath: join(scratch.dir, "a.sock"), extraArgs: hostArgs })
const client = await HostClient.connect(callerHost.socket, "stopped-shared-host-create")
const caller = await client.openSession({ cwd: scratch.cwd })

const stoppedPids = pgrepPids(shared)
for (const pid of stoppedPids) process.kill(Number(pid), "SIGSTOP")
report.assert("shared-host-stopped", stoppedPids.length > 0, `pids=${JSON.stringify(stoppedPids)}`)
const started = Date.now()
await client.promptAndSettle(caller.routingId, "Create the stopped-host thread.", { streamingBehavior: "followUp" })
const turnMs = Date.now() - started
const cell = (await client.messages(caller.routingId))
  .filter((message) => message.role === "toolResult" || message.role === "tool")
  .map((message) => textOf(message))
  .find((text) => text.includes("qa15636"))
const answer = (() => {
  try {
    return JSON.parse(cell?.match(/\{"qa15636".*?\}/)?.[0] ?? "null")
  } catch {
    return null
  }
})()
report.log(`cell=${JSON.stringify(cell ?? null).slice(0, 400)} turn_ms=${turnMs}`)
report.assert(
  "create-answers-inside-the-bridge",
  typeof answer?.ms === "number" && answer.ms < BRIDGE_MS,
  `ms=${answer?.ms}`,
)
report.assert(
  "create-answers-host-unavailable",
  answer?.kind === "error" && answer.code === "device_unavailable" && answer.reason === "request_timeout",
  `kind=${answer?.kind} code=${answer?.code} reason=${answer?.reason}`,
)

for (const pid of stoppedPids) process.kill(Number(pid), "SIGCONT")
const sharedClient = await HostClient.connect(shared, "stopped-shared-host-create-b")
const made = (await sharedClient.listSessions()).filter((session) => session?.name === "qa-15636-child")
report.assert("nothing-opened-on-the-stopped-host", made.length === 0, `sessions=${JSON.stringify(made).slice(0, 300)}`)

const shardSockets = stopOwnedShardHosts(scratch.dir)
await cleanupAllAndWait()
const lateShards = stopOwnedShardHosts(scratch.dir)
const shardSurvivors = [...shardSockets, ...lateShards].flatMap((socket) => pgrepPids(socket))
report.assert("shard-hosts-stopped", shardSurvivors.length === 0, `survivor_pids=${JSON.stringify(shardSurvivors)}`)
verifyCleanup(report, { scratchDir: scratch.dir, socketPaths: [shared, callerHost.socket, ...shardSockets] })
report.write(flag("--out") ?? process.env.OUT)
if (report.failures) process.exit(1)
