import { expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assembleScriptOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly"
import { createDaemonCore, daemonCore } from "../bin/lib/sdk-daemon.js"
import { stopHostPort } from "../bin/lib/daemon-stop-port.js"

test("#given an empty isolated directory #when a script calls daemon.stopAll #then the declared member serves it", async () => {
  const home = mkdtempSync(join(tmpdir(), "stop-all-"))
  const sdk = assembleScriptOmoSdk(
    { env: { HOME: home, OMO_CODING_AGENT_DIR: join(home, "agent"), DO_NOT_TRACK: "1" }, cwd: home },
    { cores: { daemon: daemonCore } },
  )
  try {
    expect(await sdk.daemon.stopAll()).toEqual({ kind: "ok", value: { endpoints: [] } })
    expect(await sdk.daemon.stopAll({ force: true })).toEqual({ kind: "ok", value: { endpoints: [] } })
    expect(await sdk.daemon.stopAll({ force: true, drain: true })).toMatchObject({
      kind: "error",
      error: { code: "invalid_arguments" },
    })
  } finally {
    await sdk.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test("#given a marked agent session #then stopAll is refused before the host port loads", async () => {
  let loads = 0
  const sdk = assembleScriptOmoSdk(
    { env: {} },
    {
      markerEnv: { PI_CODING_AGENT: "1" },
      cores: {
        daemon: async () => {
          loads++
          return {}
        },
      },
    },
  )
  try {
    expect(await sdk.daemon.stopAll({ force: true })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed" },
    })
    expect(loads).toBe(0)
  } finally {
    await sdk.dispose()
  }
})

test("#given conflicting host defaults #then the selected agent directory follows each engine operation", () => {
  const homes: (string | undefined)[][] = []
  const run = (_args: string[], { env }: { env: Record<string, string> }) => {
    homes.push([env.OMO_AGENT_DIR, env.OMO_CODING_AGENT_DIR, env.SENPI_CODING_AGENT_DIR, env.PI_CODING_AGENT_DIR])
    return { exitCode: 0, stdout: "{}" }
  }
  const host = stopHostPort(run, { SENPI_CODING_AGENT_DIR: "other", PI_CODING_AGENT_DIR: "fallback" }, "selected")
  host.status({ all: true, include_workers: true })
  host.stop({ socket: "selected.sock", all: true, force: true })
  expect(homes).toEqual([Array(4).fill("selected"), Array(4).fill("selected")])
})

test("#given an aborted wait #then return a partial ledger without contacting the second host", async () => {
  const abort = new AbortController()
  const stopped: string[] = []
  const active = { reachable: true, generations: [{ alive: true }], claims_live: 0 }
  const { stopAll } = createDaemonCore({
    host: {
      status: ({ all }: { all?: boolean }) => ({
        exitCode: 0,
        body: all
          ? {
              endpoints: ["one", "two"].map((socket) => ({ ...active, socket })),
            }
          : active,
      }),
      stop: ({ socket }: { socket: string }) => {
        stopped.push(socket)
        return { exitCode: 0, body: { action: "draining" } }
      },
    },
    clock: { now: () => 0, sleep: () => abort.abort() },
  })
  const result = await stopAll({ drain: true, wait: true }, { signal: abort.signal })
  expect(result).toMatchObject({
    kind: "error",
    error: { code: "cancelled", partial: { endpoints: [{ socket: "one" }] } },
  })
  expect(stopped).toEqual(["one"])
})
