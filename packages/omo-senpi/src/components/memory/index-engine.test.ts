import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  MEMORY_SYNC_SLOTS,
  MEMORY_SYNC_TABLE,
  memorySyncParentChannel,
} from "./desktop-sync/memory-sync-channel.test-support"

const senpiCli = join(
  dirname(createRequire(import.meta.url).resolve("@code-yeongyu/senpi/package.json")),
  "dist",
  "bundle",
  "cli.js",
)
// The engine loads one bundled file, as it does with the shipped extension. From source, each launch resolved and
// compiled the whole memory graph again: 20 to 84 s on a Windows runner, and past the bound below on a busy one (#16842).
const bundle = mkdtempSync(join(tmpdir(), "omo-memsync-fixture-"))
const fixture = join(bundle, "index-engine.fixture.js")
beforeAll(async () => {
  await Bun.build({
    entrypoints: [fileURLToPath(new URL("./index-engine.fixture.ts", import.meta.url))],
    external: ["@code-yeongyu/senpi", "@code-yeongyu/senpi/*"],
    outdir: bundle,
    target: "bun",
  })
})
afterAll(() => rmSync(bundle, { recursive: true, force: true }))

type Frame = {
  readonly id: number
  readonly op: string
  readonly capability?: string
  readonly request?: { readonly op: string }
}
type RpcLine = { readonly id?: string; readonly type?: string; readonly success?: boolean; readonly data?: unknown }

async function engineLaunch(declared: boolean, answerBootstrap = true) {
  const home = mkdtempSync(join(tmpdir(), "omo-memsync-engine-"))
  mkdirSync(join(home, "tmp"))
  // A fresh environment: variables other test files set in this process must not steer the engine's launch path.
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: join(home, "tmp"),
    OMO_MEMORY_HOME: join(home, "memory"),
    SENPI_CODING_AGENT_DIR: join(home, "agent"),
    ...(declared ? { SENPI_PRIVATE_FDS: MEMORY_SYNC_TABLE } : {}),
  }
  const child = spawn(process.execPath, [senpiCli, "--mode", "rpc", "--no-session", "--no-extensions", "-e", fixture], {
    cwd: home,
    env,
    stdio: ["pipe", "pipe", "pipe", "ignore", "ignore", ...MEMORY_SYNC_SLOTS],
  })
  const frames: Frame[] = []
  const pending = new Map<string, (line: RpcLine) => void>()
  let stdout = ""
  let stderr = ""
  child.stderr?.on("data", (chunk) => {
    stderr += chunk.toString()
  })
  child.stdout?.on("data", (chunk) => {
    stdout += chunk.toString()
    for (let end = stdout.indexOf("\n"); end >= 0; end = stdout.indexOf("\n")) {
      const raw = stdout.slice(0, end)
      stdout = stdout.slice(end + 1)
      if (!raw.startsWith("{")) continue
      const line = JSON.parse(raw) as RpcLine
      if (line.type === "response" && line.id !== undefined) pending.get(line.id)?.(line)
    }
  })
  const channel = memorySyncParentChannel(child.stdio)
  const bootstrapped = Promise.withResolvers<void>()
  const replyBootstrap = () => channel.reply({ id: 1, ok: true, value: { child: "engine-child" } })
  channel.onFrame((packet) => {
    const frame = packet as Frame
    frames.push(frame)
    if (frame.op === "bootstrap") {
      if (answerBootstrap) replyBootstrap()
      bootstrapped.resolve()
    } else {
      channel.reply({ id: frame.id, ok: false })
    }
  })
  let sequence = 0
  const call = (name: string) => {
    const id = `call-${++sequence}`
    const reply = new Promise<RpcLine>((resolve) => pending.set(id, resolve))
    child.stdin?.write(`${JSON.stringify({ id, type: "extension_request", name, data: {} })}\n`)
    return bounded(reply, `extension_request ${name}`)
  }
  const bounded = <T>(promise: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`waited 120s for ${what}; engine stderr: ${stderr}`)), 120_000)
    })
    return Promise.race([promise, expired]).finally(() => clearTimeout(timer))
  }
  const close = () => {
    channel.destroy()
    child.kill("SIGKILL")
    rmSync(home, { recursive: true, force: true })
  }
  return {
    frames,
    call,
    bootstrapped: () => bounded(bootstrapped.promise, "the bootstrap frame"),
    replyBootstrap,
    close,
  }
}

async function selection(launch: Awaited<ReturnType<typeof engineLaunch>>): Promise<unknown> {
  const reply = await launch.call("fixture.memory-sync.selection")
  if (reply.success !== true) throw new Error(`selection call failed: ${JSON.stringify(reply)}`)
  return reply.data
}

type Launch = Awaited<ReturnType<typeof engineLaunch>>

// Both declared cases run on the fixture's injected bootstrap clock, whose bounds fire only when the test says so
// (#16040): the claim cannot lose to runner speed, and the expiry is driven on an observed frame, never waited for.
const declaredCases: readonly (readonly [string, boolean, (launch: Launch) => Promise<void>])[] = [
  [
    "a declared memory-sync socket gets the bootstrap frame and the engine adopts the reply's child",
    true,
    async (launch) => {
      expect(await selection(launch)).toEqual({ kind: "desktop" })
      // Resolving the account goes through the desktop source, addressed by the adopted child capability.
      await launch.call("omo.memory.sync.status")
      expect(launch.frames).toEqual([
        { id: 1, op: "bootstrap" },
        { id: 2, op: "request", capability: "engine-child", request: { op: "descriptor" } },
      ])
    },
  ],
  [
    "a bootstrap reply that lands after the selection's bound expired is discarded, never adopted (#16040)",
    false,
    async (launch) => {
      // The sidecar load, the selection, the claim and the channel's exchange each armed one bound on the injected clock.
      expect((await launch.call("fixture.memory-sync.expire-selection-bound")).data).toEqual({ armed: 4 })
      expect(await selection(launch)).toEqual({ kind: "unavailable", reason: "private_channel_unavailable" })
      // The late reply connects the claim, which the expired selection discards (closing it is hostSelection's
      // late-connected case): resolving the account then reaches the desktop with no request.
      launch.replyBootstrap()
      await launch.call("omo.memory.sync.status")
      expect(launch.frames).toEqual([{ id: 1, op: "bootstrap" }])
    },
  ],
]

describe("the real senpi engine claims the desktop's private memory-sync channel at startup (#11997)", () => {
  test.each(declaredCases)(
    "%s",
    async (_name, answerBootstrap, run) => {
      const launch = await engineLaunch(true, answerBootstrap)
      try {
        await launch.bootstrapped()
        await run(launch)
      } finally {
        launch.close()
      }
    },
    300_000,
  )

  test("with no memory-sync channel declared the engine still selects the CLI source", async () => {
    const launch = await engineLaunch(false)
    try {
      expect(await selection(launch)).toEqual({ kind: "cli" })
      expect(launch.frames).toEqual([])
    } finally {
      launch.close()
    }
  }, 300_000)
})
