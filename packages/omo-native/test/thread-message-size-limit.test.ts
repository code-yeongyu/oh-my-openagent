import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly"
import { THREAD_MESSAGE_MAX_BYTES } from "../../omo-senpi/src/components/thread/contracts"
import { TARGET_MAX_BYTES } from "../../omo-senpi/src/components/thread/gateway/constants"
import { createGatewayEngine } from "../../omo-senpi/src/components/thread/gateway/engine"
import { createRemoteThreadFixture } from "../../omo-senpi/src/components/thread/thread-remote-fixture"
import { runThreadCommand, THREAD_EXIT } from "../bin/lib/thread.js"

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

type Surface = "tool" | "sdk" | "cli"
const SURFACES: readonly Surface[] = ["tool", "sdk", "cli"]
const LEGS = [
  ["local", "dur-local"],
  ["remote", "dur-on-b"],
] as const

const MAX_MULTIBYTE_2B = "é".repeat(16384) // 32,768 UTF-8 bytes
const OVER_MULTIBYTE_2B = "é".repeat(16385) // 32,770 UTF-8 bytes
const MAX_ASCII = "x".repeat(32768) // 32,768 UTF-8 bytes
const OVER_ASCII = "x".repeat(32769) // 32,769 UTF-8 bytes
const MAX_MULTIBYTE_4B = "😀".repeat(8192) // 32,768 UTF-8 bytes
const OVER_MULTIBYTE_4B = `${"😀".repeat(8192)}a` // 32,769 UTF-8 bytes

function createWorld() {
  const peer = account()
  const local = surface(peer.remote)
  const sdk = local.sdk()

  const send = async (
    via: Surface,
    thread: string,
    text: string,
    key: string,
  ): Promise<{ readonly exitCode?: number; readonly answer: Record<string, unknown> }> => {
    if (via === "tool") {
      return { answer: (await local.run("thread_send", { thread, message: text, idempotency_key: key })) as never }
    }
    if (via === "sdk") {
      return { answer: (await sdk.send({ thread, text, idempotency_key: key })) as never }
    }
    const out: string[] = []
    const exitCode = await runThreadCommand(["send", thread, text, "--idempotency-key", key, "--json"], {
      engine: { run: () => ({ exitCode: 0, stdout: "", stderr: "" }) },
      pluginRoot: "/plugin",
      agentDir: local.agentDir,
      env: {},
      cwd: process.cwd(),
      stdout: { write: (line: string) => void out.push(line) },
      stderr: { write: () => {} },
      platform: "linux",
      loadSqlite: async () => ({}),
      importSdk: async () => ({ createThreadSdk: () => ({ ...sdk, dispose: async () => {} }) }),
      identity: { uid: 501, user: "qa" },
    })
    return { exitCode, answer: JSON.parse(out.join("")) as Record<string, unknown> }
  }

  const root = () =>
    assembleOmoSdk(
      {
        agentDir: local.agentDir,
        cwd: process.cwd(),
        uid: 501,
        user: "qa",
        principal: { kind: "script", uid: 501 },
        ports: { host: local.host, store: local.store, remote: peer.remote },
      },
      {},
    )

  const remoteSendCalls = () =>
    peer.sent.filter((entry) => ["prompt", "admit_external_message"].includes(String(entry.rpc?.["type"])))

  return { peer, local, sdk, send, root, remoteSendCalls }
}

describe("thread UTF-8 message byte limit (#17156)", () => {
  test("#given exact 32,768-byte payloads (ASCII, 2-byte, 4-byte) #when sent across tool, SDK, and CLI on local and remote targets #then every send succeeds and preserves the exact payload", async () => {
    for (const [payloadName, payload] of [
      ["2-byte UTF-8", MAX_MULTIBYTE_2B],
      ["ASCII", MAX_ASCII],
      ["4-byte UTF-8", MAX_MULTIBYTE_4B],
    ] as const) {
      expect(Buffer.byteLength(payload, "utf8")).toBe(THREAD_MESSAGE_MAX_BYTES)
      for (const [legName, target] of LEGS) {
        for (const via of SURFACES) {
          const w = createWorld()
          const { exitCode, answer } = await w.send(via, target, payload, `ok-${payloadName}-${legName}-${via}`)
          if (via === "cli") expect(exitCode).toBe(THREAD_EXIT.ok)
          expect(answer).toMatchObject({ kind: "ok" })
          if (legName === "local") {
            const rows = await w.local.store.list({ target_durable_id: target })
            expect(rows.length).toBe(1)
            expect(rows[0]?.body).toBe(payload)
            expect(rows[0]?.bytes).toBe(THREAD_MESSAGE_MAX_BYTES)
          } else {
            const remoteCalls = w.remoteSendCalls()
            expect(remoteCalls.length).toBe(1)
            const sentText = String(remoteCalls[0]?.rpc?.["message"] ?? remoteCalls[0]?.rpc?.["text"] ?? "")
            if (remoteCalls[0]?.rpc?.["type"] === "admit_external_message") {
              expect(sentText).toContain(JSON.stringify(payload))
            } else {
              expect(sentText).toBe(payload)
            }
          }
        }
      }
    }
  })

  test("#given oversized payloads (multibyte >32,768 B and ASCII >32,768 B) #when sent across tool, SDK, and CLI on local and remote targets #then every route refuses with message_too_large and performs zero writes or remote calls", async () => {
    for (const [payloadName, payload, expectedBytes] of [
      ["2-byte UTF-8", OVER_MULTIBYTE_2B, 32770],
      ["ASCII", OVER_ASCII, 32769],
      ["4-byte UTF-8", OVER_MULTIBYTE_4B, 32769],
    ] as const) {
      expect(Buffer.byteLength(payload, "utf8")).toBe(expectedBytes)
      for (const [legName, target] of LEGS) {
        for (const via of SURFACES) {
          const w = createWorld()
          const beforeStats = await w.local.store.stats()
          const { exitCode, answer } = await w.send(via, target, payload, `over-${payloadName}-${legName}-${via}`)
          if (via === "cli") expect(exitCode).toBe(THREAD_EXIT.refused)
          expect(answer).toMatchObject({
            kind: "error",
            error: {
              code: "message_too_large",
              details: { field: "message", bytes: expectedBytes, limit: THREAD_MESSAGE_MAX_BYTES },
            },
          })
          expect(await w.local.store.list({})).toHaveLength(0)
          expect(w.remoteSendCalls()).toHaveLength(0)
          expect((await w.local.store.stats()).transactions).toBe(beforeStats.transactions)
        }
      }
    }
  })

  test("#given the SDK parity scenario threads.send/too-large #when run against the real SDK root #then it refuses with message_too_large and zero store writes", async () => {
    const scenariosPath = resolve(import.meta.dir, "../../../script/sdk-parity/scenarios/threads.json")
    const doc = JSON.parse(readFileSync(scenariosPath, "utf8")) as {
      readonly scenarios: readonly {
        readonly id: string
        readonly input: { readonly thread: string; readonly message: string }
      }[]
    }
    const scenario = doc.scenarios.find((entry) => entry.id === "threads.send/too-large")
    if (scenario === undefined) throw new Error("missing threads.send/too-large scenario")
    expect(Buffer.byteLength(scenario.input.message, "utf8")).toBe(32770)

    const w = createWorld()
    const root = w.root()
    try {
      const beforeStats = await w.local.store.stats()
      const answer = await root.threads.send({
        thread: "dur-local",
        message: scenario.input.message,
      })
      expect(answer).toMatchObject({
        kind: "error",
        error: {
          code: "message_too_large",
          details: { field: "message", bytes: 32770, limit: THREAD_MESSAGE_MAX_BYTES },
        },
      })
      expect(await w.local.store.list({})).toHaveLength(0)
      expect((await w.local.store.stats()).transactions).toBe(beforeStats.transactions)
    } finally {
      await root.dispose()
    }
  })

  test("#given oversized prompts on thread_create and thread_handoff #when called on tool and SDK root #then both ASCII and multibyte overflow return message_too_large with zero mutations", async () => {
    for (const [payload, expectedBytes] of [
      [OVER_MULTIBYTE_2B, 32770],
      [OVER_ASCII, 32769],
    ] as const) {
      const w = createWorld()
      const root = w.root()
      try {
        const beforeStats = await w.local.store.stats()

        // tool: thread_create (canonical prompt + message alias)
        expect(await w.local.run("thread_create", { prompt: payload })).toMatchObject({
          kind: "error",
          error: {
            code: "message_too_large",
            details: { field: "prompt", bytes: expectedBytes, limit: THREAD_MESSAGE_MAX_BYTES },
          },
        })
        expect(await w.local.run("thread_create", { message: payload })).toMatchObject({
          kind: "error",
          error: {
            code: "message_too_large",
            details: { field: "prompt", bytes: expectedBytes, limit: THREAD_MESSAGE_MAX_BYTES },
          },
        })

        // tool: thread_handoff
        expect(await w.local.run("thread_handoff", { thread: "dur-local", message: payload })).toMatchObject({
          kind: "error",
          error: {
            code: "message_too_large",
            details: { field: "message", bytes: expectedBytes, limit: THREAD_MESSAGE_MAX_BYTES },
          },
        })

        // SDK root: threads.create (string prompt + object prompt) and threads.handoff
        expect(await root.threads.create({ prompt: payload })).toMatchObject({
          kind: "error",
          error: {
            code: "message_too_large",
            details: { field: "prompt", bytes: expectedBytes, limit: THREAD_MESSAGE_MAX_BYTES },
          },
        })
        expect(await root.threads.create({ prompt: { message: payload } })).toMatchObject({
          kind: "error",
          error: {
            code: "message_too_large",
            details: { field: "prompt", bytes: expectedBytes, limit: THREAD_MESSAGE_MAX_BYTES },
          },
        })
        expect(await root.threads.handoff({ thread: "dur-local", message: payload })).toMatchObject({
          kind: "error",
          error: {
            code: "message_too_large",
            details: { field: "message", bytes: expectedBytes, limit: THREAD_MESSAGE_MAX_BYTES },
          },
        })

        expect(await w.local.store.list({})).toHaveLength(0)
        expect((await w.local.store.stats()).transactions).toBe(beforeStats.transactions)
      } finally {
        await root.dispose()
      }
    }
  })

  test("#given an oversized message alongside another invalid field #when validated #then invalid_arguments still takes precedence", async () => {
    const w = createWorld()
    const root = w.root()
    try {
      const beforeStats = await w.local.store.stats()
      expect(await w.local.run("thread_send", { thread: 123 as never, message: OVER_ASCII })).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments" },
      })
      expect(await root.threads.send({ thread: 123 as never, message: OVER_MULTIBYTE_2B })).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments" },
      })
      expect(await root.threads.send({ thread: "dur-on-b", text: OVER_ASCII, message: "different" })).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments", details: { field: "text", canonical: "message" } },
      })
      expect(
        await root.threads.create({ prompt: { message: OVER_MULTIBYTE_2B, summary: "s".repeat(201) } }),
      ).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
      expect((await w.local.store.stats()).transactions).toBe(beforeStats.transactions)
      expect(w.remoteSendCalls()).toHaveLength(0)
    } finally {
      await root.dispose()
    }
  })

  test("#given the gateway engine directly #when delivering above 1 MiB #then the independent TARGET_MAX_BYTES safety bound still refuses with message_too_large", async () => {
    const w = createWorld()
    const engine = createGatewayEngine({
      store: w.local.store,
      endpoints: {
        wake: async () => {
          throw new Error("should refuse before wake")
        },
      },
      resolve: async () => {
        throw new Error("should refuse before resolving target")
      },
    })
    const result = await engine.deliver({
      sender: { kind: "cli", uid: 501, user: "qa" },
      target: "dur-local",
      text: "x".repeat(TARGET_MAX_BYTES + 1),
    })
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "message_too_large" },
    })
  })
})
