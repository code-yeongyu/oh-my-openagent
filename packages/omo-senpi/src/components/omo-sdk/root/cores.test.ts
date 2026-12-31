import { describe, expect, test } from "bun:test"
import { tmpdir } from "node:os"

import { type CoreContext } from ".."
import { createOmoSdk } from ".."
import { rootPrincipalKind, smuggledOptions } from "../smuggled-options.test-support"
import { assembleOmoSdk } from "../assembly"

const env = { OMO_SERVICE_API_URL: "https://accounts.example.test" }
const principal = { kind: "script", uid: 501 } as const

describe("the root's launcher-side cores", () => {
  test("#given a diagnostics loader #when the root is built and then run twice #then the loader runs once, on the first call, with the root's context", async () => {
    const contexts: CoreContext[] = []
    const root = assembleOmoSdk(
      { env, cwd: "/work", principal },
      {
        cores: {
          diagnostics: async (context) => {
            contexts.push(context)
            return { run: async () => ({ kind: "ok", value: { findings: [], failed: false } }) }
          },
        },
      },
    )
    expect(contexts).toEqual([])
    expect(await root.diagnostics.run({})).toMatchObject({ kind: "ok" })
    expect(await root.diagnostics.run({})).toMatchObject({ kind: "ok" })
    expect(contexts).toEqual([{ env, cwd: "/work", principal }])
  })

  test("#given two distinct calls of one namespace made at once on first use #when both answer #then the namespace's core loaded once", async () => {
    let loads = 0
    const root = assembleOmoSdk(
      { env, cwd: tmpdir() },
      {
        cores: {
          diagnostics: async () => {
            loads += 1
            return {
              run: async () => ({ kind: "ok", value: { findings: [], failed: false } }),
              models: async () => ({
                kind: "ok",
                value: {
                  excludeModels: [],
                  categories: [],
                  agents: [],
                  modelProfile: { profile: "default", selection: "default", rungs: [] },
                },
              }),
            }
          },
        },
      },
    )
    const answers = await Promise.all([root.diagnostics.run({}), root.diagnostics.models({})])
    expect(answers.map((answer) => answer.kind)).toEqual(["ok", "ok"])
    expect(loads).toBe(1)
  })

  test("#given a loader that rejects once #when the namespace is called twice #then the first call answers internal_error as data and the second loads again and answers", async () => {
    let loads = 0
    const root = assembleOmoSdk(
      { env, cwd: tmpdir() },
      {
        cores: {
          diagnostics: async () => {
            loads += 1
            if (loads === 1) throw new Error("loader-secret-detail")
            return { run: async () => ({ kind: "ok", value: { findings: [], failed: false } }) }
          },
        },
      },
    )
    const first = await root.diagnostics.run({})
    expect(first).toMatchObject({ kind: "error", error: { code: "internal_error" } })
    expect(JSON.stringify(first)).not.toContain("loader-secret-detail")
    expect(await root.diagnostics.run({})).toMatchObject({ kind: "ok" })
    expect(loads).toBe(2)
  })

  test("#given a loader that throws before it returns a promise #when the namespace is called twice #then the first call answers internal_error as data and the second loads again", async () => {
    let loads = 0
    const root = assembleOmoSdk(
      { env, cwd: tmpdir() },
      {
        cores: {
          diagnostics: (() => {
            loads += 1
            if (loads === 1) throw new Error("sync-loader-detail")
            return Promise.resolve({
              run: async () => ({ kind: "ok" as const, value: { findings: [], failed: false } }),
            })
          }) as never,
        },
      },
    )
    const first = await root.diagnostics.run({})
    expect(first).toMatchObject({ kind: "error", error: { code: "internal_error" } })
    expect(JSON.stringify(first)).not.toContain("sync-loader-detail")
    expect(await root.diagnostics.run({})).toMatchObject({ kind: "ok" })
    expect(loads).toBe(2)
  })

  test("#given a loader that returns its core as a plain value, not a promise #when the namespace is called #then the call answers from that core", async () => {
    const root = assembleOmoSdk(
      { env, cwd: tmpdir() },
      {
        cores: {
          diagnostics: (() => ({
            run: async () => ({ kind: "ok" as const, value: { findings: [], failed: false } }),
          })) as never,
        },
      },
    )
    expect(await root.diagnostics.run({})).toMatchObject({ kind: "ok" })
  })

  test("#given a loader that leaves a call out, and no loader for install #when those calls run #then each answers not_implemented", async () => {
    const root = assembleOmoSdk({ env, cwd: tmpdir() }, { cores: { diagnostics: async () => ({}) } })
    expect(await root.diagnostics.run({})).toMatchObject({ kind: "error", error: { code: "not_implemented" } })
    expect(await root.install.version()).toMatchObject({ kind: "error", error: { code: "not_implemented" } })
  })

  test("#given a loader for a namespace this package serves itself #when the root is built #then construction refuses it by name", () => {
    const build = () =>
      assembleOmoSdk(
        { env, cwd: tmpdir() },
        // @ts-expect-error a loader only adds a launcher-side namespace; threads is the SDK's own core
        { cores: { threads: async () => ({}) } },
      )
    expect(build).toThrow(
      new TypeError(
        "createOmoSdk: cores may only add daemon, diagnostics, install, sync; threads is served by the SDK itself",
      ),
    )
  })
})

// Public API contract (design 3, 4.1, 4.2): the cores, the ports and the principal are never a caller's to set.
describe("the public SDK entry", () => {
  test("#given a caller that passes cores to createOmoSdk #when the root is built #then the type rejects it and construction refuses it", () => {
    const build = () =>
      createOmoSdk({
        env,
        cwd: tmpdir(),
        // @ts-expect-error cores is not a public option
        cores: { diagnostics: async () => ({}) },
      })
    expect(build).toThrow(
      new TypeError("createOmoSdk: cores is set by the entry that ships the launcher library, not by a caller"),
    )
  })

  test("#given the entry a session's provisioned SDK root is built from #when its exports are read #then it offers createOmoSdk and no assembly function", async () => {
    const entry = await import("../../../extension/omo-sdk")
    expect(Object.keys(entry).toSorted()).toEqual(["SDK_VERSION", "createOmoSdk", "sshTarget"])
  })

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
    "#given a caller that passes %s to createOmoSdk #when the root is built #then construction refuses it",
    (_name, given, message) => {
      expect(() => createOmoSdk({ env, cwd: tmpdir(), ...given } as never)).toThrow(new TypeError(message))
    },
  )

  test.each(smuggledOptions({ env, cwd: tmpdir() }))(
    "#given options whose ports and principal are %s #when the entry builds a root #then neither reaches it and the root acts as the script",
    async (_shape, options) => {
      expect(await rootPrincipalKind(createOmoSdk(options as never))).toBe("script")
    },
  )
})
