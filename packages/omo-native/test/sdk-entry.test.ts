import { describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  rootPrincipalKind,
  smuggledOptions,
} from "../../omo-senpi/src/components/omo-sdk/smuggled-options.test-support"
import { createOmoSdk } from "../sdk.ts"
import type { createOmoSdk as PublishedCreateOmoSdk } from "../sdk-api.ts"

const env = { OMO_SERVICE_API_URL: "https://accounts.example.test" }

// Package contract (#15641): the runtime entry must satisfy the declaration omo-ai/sdk publishes for it.
const satisfiesPublished: true = true satisfies typeof createOmoSdk extends typeof PublishedCreateOmoSdk ? true : false

describe("omo-ai/sdk", () => {
  test("#given the runtime entry #when compared with the published declaration #then it satisfies it", () => {
    expect(satisfiesPublished).toBe(true)
  })

  // Package contract (#15641): the script root serves its published members only, so neither the thread namespace nor the
  // diagnostics core (whose category coverage reaches the engine package) is built into it.
  test("#given the script root #when a thread or diagnostics call runs #then it answers not_implemented", async () => {
    const sdk = createOmoSdk({ env, cwd: "/work" })
    expect(await sdk.threads.list({})).toMatchObject({ kind: "error", error: { code: "not_implemented" } })
    expect(await sdk.diagnostics.run({})).toMatchObject({ kind: "error", error: { code: "not_implemented" } })
    sdk.close()
  })

  test("#given install.sdkRoot, a call no shipped entry serves and no matrix line names yet #when it runs #then the root refuses it by default, before its core", async () => {
    const sdk = createOmoSdk({ env, cwd: "/work" })
    expect(await sdk.install.sdkRoot()).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed", details: { principal: "script", reason: "no_matrix_cell" } },
    })
  })

  test("#given the entry #when install.version runs #then the loaded install core answers this package's version and its engine", async () => {
    const sdk = createOmoSdk({ env, cwd: "/work" })
    const answer = await sdk.install.version()
    if (answer.kind !== "ok") throw new Error(`install.version failed: ${answer.error.code}`)
    expect(answer.value.version).toBe((await Bun.file(join(import.meta.dir, "..", "package.json")).json()).version)
    expect(typeof answer.value.engine).toBe("string")
  })

  test("#given two roots #when one applies the plan the other answered #then it refuses invalid_arguments and writes nothing", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "omo-c1c-roots-")))
    // The root reads the agent session markers from the process environment (CI sets one); this caller is a person's script.
    const markers = Object.fromEntries(["PI_CODING_AGENT", "AI_AGENT", "CI"].map((name) => [name, process.env[name]]))
    for (const name of Object.keys(markers)) delete process.env[name]
    try {
      const home = join(root, "home")
      mkdirSync(join(root, "xdg", "opencode"), { recursive: true })
      mkdirSync(home, { recursive: true })
      writeFileSync(
        join(root, "xdg", "opencode", "auth.json"),
        JSON.stringify({ google: { type: "api", key: "SK-C1C-ROOTS" } }),
      )
      const rootEnv = {
        HOME: home,
        SENPI_CODING_AGENT_DIR: join(root, "agent"),
        XDG_DATA_HOME: join(root, "xdg"),
        XDG_CONFIG_HOME: join(root, "xdg-config"),
        XDG_CACHE_HOME: join(root, "xdg-cache"),
      }
      const [first, second] = [createOmoSdk({ env: rootEnv, home }), createOmoSdk({ env: rootEnv, home })]
      const planned = await first.install.setup.plan()
      if (planned.kind !== "ok") throw new Error(`plan failed: ${planned.error.code}`)
      expect(await second.install.setup.apply({ plan: planned.value, consent: "all" })).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments", details: { field: "plan" } },
      })
      expect(existsSync(join(root, "agent", "auth.json"))).toBe(false)
      expect(await first.install.setup.apply({ plan: planned.value, consent: "all" })).toMatchObject({ kind: "ok" })
      expect(existsSync(join(root, "agent", "auth.json"))).toBe(true)
    } finally {
      for (const [name, value] of Object.entries(markers)) if (value !== undefined) process.env[name] = value
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a caller that passes cores to the entry #when the root is built #then the type rejects it and construction refuses it", () => {
    // @ts-expect-error the entry sets the cores; its public options do not carry them
    expect(() => createOmoSdk({ env, cores: { install: async () => ({}) } })).toThrow(
      new TypeError("createOmoSdk: cores is set by the entry that ships the launcher library, not by a caller"),
    )
  })

  // Security contract (design 3, 4.2): omo-ai/sdk takes no ports and no principal from its caller.
  test.each([
    [
      "ports",
      { ports: { credentialStore: { read: async () => null } } },
      "createOmoSdk: ports are this package's own, not a caller's",
    ],
    [
      "a principal",
      { principal: { kind: "person", uid: 0 } },
      "createOmoSdk: the principal is the root's default, not a caller's",
    ],
  ])(
    "#given a caller that passes %s to the entry #when the root is built #then construction refuses it",
    (_name, given, message) => {
      expect(() => createOmoSdk({ env, cwd: "/work", ...given } as never)).toThrow(new TypeError(message))
    },
  )

  test.each(smuggledOptions({ env, cwd: "/work" }))(
    "#given options whose ports and principal are %s #when the entry builds a root #then neither reaches it and the root acts as the script",
    async (_shape, options) => {
      expect(await rootPrincipalKind(createOmoSdk(options as never))).toBe("script")
    },
  )
})
