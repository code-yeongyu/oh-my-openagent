import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { assembleOmoSdk } from "../assembly"
import * as configEntry from "../config/runtime-entry"
import { UNEXPECTED_LOG_UNWRITTEN } from "../unexpected-port"
import type { ConfigRuntime } from "./config-runtime-file"
import { RUNTIME_FILE_MISMATCH, RUNTIME_FILE_UNAVAILABLE } from "./runtime-file"

// The config row of the one runtime-file loader (#15610): config.* loads its runtime file on the first config call
// through the root's own seam (OmoSdkAssembly's loadConfigRuntime), and a file that is missing or from another build
// answers the loader's typed refusal, every load injected (no module mock, no real broken file).

const EXCEPTION_TEXT = "ENOENT: no such file or directory, open '/opt/plugin/runtime/omo-sdk/config.js'"

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

type ConfigCalls = Readonly<
  Record<"status" | "explain" | "check" | "modelSwaps", (input?: unknown) => Promise<unknown>>
>

function root(load: () => Promise<ConfigRuntime>, onUnexpected?: (error: unknown) => unknown): ConfigCalls {
  const home = mkdtempSync(join(tmpdir(), "omo-sdk-config-runtime-"))
  homes.push(home)
  const sdk = assembleOmoSdk(
    {
      env: { HOME: home, OMO_SERVICE_API_URL: "https://accounts.example.test" },
      cwd: home,
      home,
      agentDir: home,
      ports: {
        engineVersion: () => "0.0.0-probe",
        currentSession: () => undefined,
        ...(onUnexpected === undefined ? {} : { onUnexpected }),
      },
    },
    { loadConfigRuntime: load },
  ) as unknown as { readonly config: ConfigCalls }
  return sdk.config
}

const counted = (answer: (loads: number) => Promise<ConfigRuntime>) => {
  const state = { loads: 0 }
  const load = () => {
    state.loads += 1
    return answer(state.loads)
  }
  return { state, load }
}

describe("the config runtime file loads on the first config call", () => {
  test("#given a root that makes no config call #then the config runtime file is never loaded", () => {
    const { state, load } = counted(() => Promise.resolve(configEntry))
    root(load)
    expect(state.loads).toBe(0)
  })

  test("#given a file that loads #when every config call runs twice #then it is imported once and each answers as the core does", async () => {
    const { state, load } = counted(() => Promise.resolve(configEntry))
    const config = root(load)
    const answers = [
      await config.status(),
      await config.status(),
      await config.explain({ path: "categories.quick.model" }),
      await config.check(),
      await config.modelSwaps(),
    ]
    expect(state.loads).toBe(1)
    expect(answers.map((answer) => (answer as { kind: string }).kind)).toEqual(["ok", "ok", "ok", "ok", "error"])
    expect((answers[4] as { error: { code: string } }).error.code).toBe("session_not_found")
  })
})

describe("a config runtime file that cannot load or does not match answers the loader's refusal", () => {
  test("#given a missing file #when a config call runs #then it answers runtime_file_unavailable naming the config row only", async () => {
    const seen: unknown[] = []
    const answer = (await root(
      () => Promise.reject(new Error(EXCEPTION_TEXT)),
      (error) => {
        seen.push(error)
        return false
      },
    ).explain({ path: "categories.quick.model" })) as {
      kind: string
      error: { code: string; message: string; details: unknown }
    }
    expect({ kind: answer.kind, code: answer.error.code, details: answer.error.details }).toEqual({
      kind: "error",
      code: "internal_error",
      details: { reason: RUNTIME_FILE_UNAVAILABLE, file: "config" },
    })
    expect(answer.error.message.endsWith(UNEXPECTED_LOG_UNWRITTEN)).toBe(true)
    expect(JSON.stringify(answer)).not.toContain("ENOENT")
    expect(JSON.stringify(answer)).not.toContain("config.js")
    expect(seen.map(String)).toEqual([`Error: ${EXCEPTION_TEXT}`])
  })

  const MISMATCHES: Readonly<Record<string, readonly [Readonly<Record<string, unknown>>, string]>> = {
    "a stamp from another build": [{ RUNTIME_STAMP: "another-build" }, "its build stamp is not this root's"],
    "no checkPolicy": [{ checkPolicy: undefined }, "it has no checkPolicy function"],
    "an installedEngineVersion that is not a function": [
      { installedEngineVersion: "0.0.0" },
      "it has no installedEngineVersion function",
    ],
    "an export whose getter throws": [
      Object.defineProperty({}, "configStatus", {
        enumerable: true,
        get() {
          throw new Error("the getter of another build")
        },
      }),
      "reading its exports threw",
    ],
  }

  for (const [mismatch, [change, line]] of Object.entries(MISMATCHES))
    for (const call of ["status", "explain", "check", "modelSwaps"] as const)
      test(`#given ${mismatch} #when config.${call} runs #then it answers runtime_file_mismatch and the port gets a fixed diagnostic`, async () => {
        const seen: unknown[] = []
        const loaded = Object.defineProperties(
          { ...configEntry },
          Object.getOwnPropertyDescriptors(change),
        ) as unknown as ConfigRuntime
        const answer = (await root(
          () => Promise.resolve(loaded),
          (error) => {
            seen.push(error)
            return false
          },
        )[call](call === "explain" ? { path: "categories.quick.model" } : undefined)) as {
          error: { code: string; details: unknown }
        }
        expect({ code: answer.error.code, details: answer.error.details }).toEqual({
          code: "internal_error",
          details: { reason: RUNTIME_FILE_MISMATCH, file: "config" },
        })
        expect(JSON.stringify(answer)).not.toContain("another build")
        expect(seen.map(String)).toEqual([`Error: The config runtime file does not match this root: ${line}.`])
      })

  test("#given a load that failed #when the next config call runs #then it imports again and reaches the config core", async () => {
    const { state, load } = counted((loads) =>
      loads === 1 ? Promise.reject(new Error(EXCEPTION_TEXT)) : Promise.resolve(configEntry),
    )
    const config = root(load)
    const first = (await config.status()) as { error: { details: unknown } }
    const second = (await config.status()) as { kind: string }
    expect({ first: first.error.details, second: second.kind, loads: state.loads }).toEqual({
      first: { reason: RUNTIME_FILE_UNAVAILABLE, file: "config" },
      second: "ok",
      loads: 2,
    })
  })

  test("#given a mismatched file #when the next config call finds a matching one #then it reaches the config core", async () => {
    const { state, load } = counted((loads) =>
      Promise.resolve(
        loads === 1 ? ({ ...configEntry, RUNTIME_STAMP: "another-build" } as unknown as ConfigRuntime) : configEntry,
      ),
    )
    const config = root(load)
    const first = (await config.check()) as { error: { details: unknown } }
    const second = (await config.check()) as { kind: string }
    expect({ first: first.error.details, second: second.kind, loads: state.loads }).toEqual({
      first: { reason: RUNTIME_FILE_MISMATCH, file: "config" },
      second: "ok",
      loads: 2,
    })
  })
})
