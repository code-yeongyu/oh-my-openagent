#!/usr/bin/env bun
// FAP fork on a REAL rpc host with the built omo extension: an engine that advertises open_session_fork (senpi#7085)
// forks on thread_create { fork_from }. A source thread is seeded with a marker turn; a second session forks it; the
// fork is a NEW thread (not the source, not a blank session) whose transcript carries the source's marker. Where the
// harnesses tool exists it must report fork: true from the same engine capability. On an engine without the capability
// the create answers unsupported (fork_unsupported), so this cell fails there: run it against the older pin as the control.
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

const report = createReport("fork")
installCleanupHooks()
const scratch = makeScratch("fork")
const SEED = "QA-FORK-SEED-7085 remember the word lantern."
const evalCall = (summary, code) => ({ name: "eval", args: { language: "js", summary, code } })
const textOf = (message) =>
  typeof message?.content === "string"
    ? message.content
    : Array.isArray(message?.content)
      ? message.content.map((part) => part?.text ?? "").join("")
      : ""
let sourceId
const fork = () =>
  evalCall(
    "QA: fork the seeded thread",
    `const src = { thread: ${JSON.stringify(sourceId)} }; let caps = null; try { caps = JSON.parse((await tool.harnesses({})).text) } catch {} const made = src === undefined ? { error: { code: "no_source" } } : JSON.parse((await tool.thread_create({ fork_from: src.thread })).text); const read = typeof made.thread === "string" ? JSON.parse((await tool.thread_read({ thread: made.thread })).text) : null; print(JSON.stringify({ src: src?.thread ?? null, made: made.thread ?? made.error?.code ?? null, reason: made.error?.details?.reason ?? null, harnesses_fork: caps?.harnesses?.[0]?.capabilities?.fork ?? null, carries: JSON.stringify(read ?? {}).includes("QA-FORK-SEED-7085") }))`,
  )
let fake
const choose = () => {
  const messages = fake?.requests.at(-1)?.messages ?? []
  const last = messages.at(-1)
  const lastUser = textOf([...messages].reverse().find((message) => message.role === "user"))
  if (last?.role !== "user") return { text: "done" }
  if (lastUser.includes("Fork the seeded thread")) return { toolCalls: [fork()] }
  return { text: "SEED_ACK" }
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
const socketPath = join(configAgent, "rpc", "rpc.sock")
scratch.env.SENPI_RPC_SOCKET = socketPath
delete scratch.env.OMO_CODING_AGENT_DIR
delete scratch.env.CODING_AGENT_DIR
scratch.env.HOME = scratch.dir
const host = await startRealHost(scratch, {
  socketPath,
  extraArgs: ["--provider", "mock", "--model", "mock-model", "--extension", extension],
})
const client = await HostClient.connect(host.socket, "fork")
const source = await client.openSession({ cwd: scratch.cwd })
await client.promptAndSettle(source.routingId, SEED)
sourceId = (await client.listSessions()).find((session) => session.sessionId === source.routingId)?.durableSessionId
report.log(`source_durable_id=${sourceId}`)
const caller = await client.openSession({ cwd: scratch.cwd })
await client.promptAndSettle(caller.routingId, "Fork the seeded thread.", { streamingBehavior: "followUp" })

for (const message of await client.messages(caller.routingId)) {
  if (message.role === "toolResult" || message.role === "tool" || message.role === "assistant")
    report.log(`caller_${message.role}=${JSON.stringify(message.content ?? null).slice(0, 500)}`)
}
const cell = (await client.messages(caller.routingId))
  .filter((message) => message.role === "toolResult" || message.role === "tool")
  .map((message) => textOf(message))
  .find((text) => text.includes('"carries"'))
const answer = (() => {
  try {
    return JSON.parse(cell?.match(/\{"src".*\}/)?.[0] ?? "null")
  } catch {
    return null
  }
})()
report.log(`cell=${JSON.stringify(cell ?? null).slice(0, 600)}`)
report.assert("source-thread-listed", typeof answer?.src === "string", `src=${answer?.src}`)
report.assert(
  "fork-creates-a-new-thread",
  typeof answer?.made === "string" && answer.made !== answer.src && /^[0-9a-f-]{36}$/.test(answer.made),
  `made=${answer?.made} reason=${answer?.reason} src=${answer?.src}`,
)
report.assert("fork-carries-the-source-history", answer?.carries === true, `carries=${answer?.carries}`)
report.assert(
  "harnesses-reports-fork-when-present",
  answer?.harnesses_fork === null || answer?.harnesses_fork === true,
  `harnesses_fork=${answer?.harnesses_fork}`,
)
const shardSockets = stopOwnedShardHosts(scratch.dir)
await cleanupAllAndWait()
const lateShards = stopOwnedShardHosts(scratch.dir)
const shardSurvivors = [...shardSockets, ...lateShards].flatMap((socket) => pgrepPids(socket))
report.assert(
  "shard-hosts-stopped",
  shardSurvivors.length === 0,
  `shards=${JSON.stringify(shardSockets)} late_shards=${JSON.stringify(lateShards)} survivor_pids=${JSON.stringify(shardSurvivors)}`,
)
verifyCleanup(report, { scratchDir: scratch.dir, socketPaths: [socketPath, ...shardSockets] })
report.write(flag("--out") ?? process.env.OUT)
if (report.failures) process.exit(1)
