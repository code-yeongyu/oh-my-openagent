import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ROOT_CALLS, type RootCallKey, type OmoPrincipal } from "../contract"
import { assembleOmoSdk } from "../assembly"
import { RUNTIME_FILE_MISMATCH, RUNTIME_FILE_UNAVAILABLE, type ThreadsRuntime } from "./thread-runtime-file"
import type { ConfigRuntime } from "./config-runtime-file"
import { threadsNamespace } from "./threads"
import { CANARIES, canariesIn, filesUnder, isStoreFile, clearDirectories } from "./non-disclosure-canaries"
import { scanPorts } from "./non-disclosure-ports"
import { PRINCIPALS } from "./non-disclosure-expectations"
import { drive, type Captured } from "./non-disclosure-recording"

const directories: string[] = []
afterEach(() => clearDirectories(directories))

describe("the non-disclosure scan over the whole root", () => {
  // Security review 6075906719 and the design lane's ask: the guarantee for the thread runtime file is the scan's, not one
  // test's. A load that throws (its text holding canaries and a path) and a file that loads from another build (a stamp
  // and an export carrying canaries) are driven through every call, for every principal; nothing of either reaches an
  // answer, the console or a file. Script and person reach the loader and every thread call answers the typed reason;
  // the other principals never reach it. The config runtime file is driven with the same two faults.
  const LOADER_FAULTS: Readonly<
    Record<string, { readonly reason: string; readonly load: () => Promise<ThreadsRuntime> }>
  > = {
    "a load that throws": {
      reason: RUNTIME_FILE_UNAVAILABLE,
      load: () =>
        Promise.reject(new Error(`cannot open /home/${CANARIES.privateKey}/threads.js: ${CANARIES.accessToken}`)),
    },
    "a file from another build": {
      reason: RUNTIME_FILE_MISMATCH,
      load: async () =>
        ({
          RUNTIME_STAMP: CANARIES.socketSecret,
          createThreadCore: () => {
            throw new Error(CANARIES.refreshToken)
          },
          fail: () => CANARIES.oauthToken,
          threadToolParamSchemas: { [CANARIES.providerKey]: {} },
        }) as unknown as ThreadsRuntime,
    },
  }
  const CONFIG_CALLS = (Object.keys(ROOT_CALLS) as RootCallKey[]).filter((key) => key.startsWith("config."))
  const THREAD_CALLS = (Object.keys(ROOT_CALLS) as RootCallKey[]).filter(
    (key) => key.startsWith("threads.") || key === "daemon.warm",
  )
  // The thread calls a principal's threads namespace serves: a script and a person all of them, a session its resolution
  // calls (security design 4.6), the connector and the service none.
  const servedThreadCalls = (principal: OmoPrincipal): RootCallKey[] =>
    THREAD_CALLS.filter((key) =>
      Object.hasOwn(
        threadsNamespace({ agentDir: "/", cwd: "/", uid: 0, user: "scan", env: {}, principal }).members,
        key,
      ),
    )

  for (const [fault, { reason, load }] of Object.entries(LOADER_FAULTS))
    for (const principal of PRINCIPALS)
      test(`#given ${principal?.kind ?? "the default script"} root and ${fault} #when every call of the root runs #then no canary of the loader or the file reaches an answer, the console or a file, and a thread call answers ${reason}`, async () => {
        const home = mkdtempSync(join(tmpdir(), "non-disclosure-runtime-file-"))
        directories.push(home)
        const logged: unknown[] = []
        const restore = (["log", "info", "warn", "error", "debug"] as const).map((level) => {
          const original = console[level]
          console[level] = (...args: unknown[]) => void logged.push(args)
          return () => void (console[level] = original)
        })
        const captured: Captured[] = []
        let loads = 0
        let configLoads = 0
        const options = {
          env: { OMO_SERVICE_API_URL: "https://accounts.example.test", HOME: home, OMO_CODING_AGENT_DIR: home },
          cwd: home,
          home,
          agentDir: home,
          ...(principal === undefined ? {} : { principal }),
          ports: scanPorts(false, home),
        }
        try {
          const root = assembleOmoSdk(options, {
            loadThreadsRuntime: () => {
              loads += 1
              return load()
            },
            loadConfigRuntime: () => {
              configLoads += 1
              return load() as unknown as Promise<ConfigRuntime>
            },
          })
          for (const key of Object.keys(ROOT_CALLS) as RootCallKey[])
            await drive(
              key,
              key.split(".").reduce<unknown>((node, part) => Reflect.get(Object(node), part), root),
              captured,
            )
          await root.dispose()
        } finally {
          for (const undo of restore) undo()
        }
        const written = filesUnder(home)
          .filter((path) => !isStoreFile(path))
          .map((path) => ({ path, text: readFileSync(path, "latin1") }))
        expect({
          answers: canariesIn(captured),
          console: canariesIn(logged),
          files: canariesIn(written),
        }).toEqual({ answers: [], console: [], files: [] })
        const served = servedThreadCalls(principal ?? { kind: "script", uid: 0 })
        const reaches = served.length > 0
        const answered = THREAD_CALLS.filter((key) =>
          captured.some(
            (entry) =>
              entry.key === key &&
              Bun.deepEquals((entry.answer as { readonly error?: { readonly details?: unknown } }).error?.details, {
                reason,
                file: "threads",
              }),
          ),
        )
        // The calls the threads namespace serves load the file; every other thread call answers before any loader.
        expect({ reaches: loads > 0, answered }).toEqual({ reaches, answered: served })
        // The config runtime file is the same boundary: a config call that loads it answers the typed reason, file "config".
        const configAnswered = CONFIG_CALLS.filter((key) =>
          captured.some(
            (entry) =>
              entry.key === key &&
              Bun.deepEquals((entry.answer as { readonly error?: { readonly details?: unknown } }).error?.details, {
                reason,
                file: "config",
              }),
          ),
        )
        expect({ configReaches: configLoads > 0, configAnswered }).toEqual({
          configReaches: configAnswered.length > 0,
          configAnswered,
        })
      })
})
