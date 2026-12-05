import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ROOT_CALLS, type RootCallKey, type OmoPrincipal } from "../contract"
import { assembleOmoSdk } from "../assembly"
import * as custodyEntry from "../custody/runtime-entry"
import { confirmWorld, listedEmulatorWorld, terminalPorts } from "../terminal-check/fake.test-support"
import { TERMINAL_HOSTS } from "../terminal-check/hosts"
import { invalidInput } from "./assemble"
import { boundaryRefusals } from "./authority"
import { SESSION_THREAD_INPUT_FIELDS } from "./thread-scan.test-support"
import {
  CANARIES,
  CANARY_VALUES,
  INPUT_CANARY,
  GATEWAY_STORE,
  INPUT_ALLOWED_IN_STORE,
  canariesIn,
  filesUnder,
  isStoreFile,
  storeColumnsHolding,
  clearDirectories,
} from "./non-disclosure-canaries"
import { scanPorts } from "./non-disclosure-ports"
import { rosterService } from "./non-disclosure-thread-ports"
import { PRINCIPALS, HEALTHY, PURE_CALLS, ANSWERED_WITHOUT_A_PORT } from "./non-disclosure-expectations"
import { EXPECTED_B8_ECHO, EXPECTED_INPUT_ECHO, isB8Echo } from "./non-disclosure-echoes"
import { drive, recorded, touches, refusedCellsPastTheirRecorder, type Captured } from "./non-disclosure-recording"

const directories: string[] = []
afterEach(() => clearDirectories(directories))

describe("the non-disclosure scan over the whole root", () => {
  for (const fault of [false, true])
    for (const principal of PRINCIPALS)
      test(`#given ${principal?.kind ?? "the default script"} root${fault ? " with every port faulting" : ""} #when every call of the root runs #then no canary reaches an answer, an event, an exception, the console or a written file`, async () => {
        const home = mkdtempSync(join(tmpdir(), "non-disclosure-"))
        directories.push(home)
        const logged: unknown[] = []
        const restore = (["log", "info", "warn", "error", "debug"] as const).map((level) => {
          const original = console[level]
          console[level] = (...args: unknown[]) => void logged.push(args)
          return () => void (console[level] = original)
        })
        const captured: Captured[] = []
        touches.length = 0
        const roster = fault ? undefined : await rosterService(CANARIES.socketSecret)
        const options = {
          env: {
            OMO_SERVICE_API_URL: "https://accounts.example.test",
            HOME: home,
            OMO_CODING_AGENT_DIR: home,
            ...(roster === undefined ? {} : { OMO_DEVICE_SERVICE_STATE_DIR: roster.stateDir }),
          },
          cwd: home,
          home,
          agentDir: home,
          ...(principal === undefined ? {} : { principal }),
          ports: recorded(scanPorts(fault, home), "ports"),
        }
        try {
          // The real hand-over body over a fake admitted terminal whose code is typed back: it runs classify, started,
          // confirm, read and the one display, and the scan never prompts whatever terminal runs it. The display is the
          // one place the secret may go; it is not a place the scan looks.
          const root = assembleOmoSdk(options, {
            loadCustodyRuntime: async () => ({
              ...custodyEntry,
              custodyHandOver: (input) =>
                custodyEntry.custodyHandOver({
                  ...input,
                  terminal: {
                    ports: async () => terminalPorts(listedEmulatorWorld()),
                    hosts: {
                      ...TERMINAL_HOSTS,
                      admitted: [{ kind: "linux_file", path: "/usr/bin/fake-listed-emulator" }],
                    },
                    open: () => ({ ports: confirmWorld({ answers: ["493817", ""] }).ports, close: () => undefined }),
                  },
                }),
            }),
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
          await roster?.stop()
        }
        const paths = filesUnder(home)
        const written = paths
          .filter((path) => !isStoreFile(path))
          .map((path) => ({ path, text: readFileSync(path, "latin1") }))
        const stores = paths.filter((path) => path.endsWith(GATEWAY_STORE))
        expect(stores.flatMap((path) => storeColumnsHolding(path, CANARY_VALUES))).toEqual([])
        expect(
          stores
            .flatMap((path) => storeColumnsHolding(path, [INPUT_CANARY]))
            .filter((column) => !(INPUT_ALLOWED_IN_STORE as readonly string[]).includes(column)),
        ).toEqual([])
        if (!fault && principal?.kind === "session") {
          const actual: typeof SESSION_THREAD_INPUT_FIELDS = Object.fromEntries(
            [...new Set(captured.map((entry) => entry.key).filter((key) => key.startsWith("threads.")))]
              .map(
                (key) =>
                  [
                    key,
                    [
                      ...new Set(
                        captured
                          .filter((entry) => entry.key === key)
                          .flatMap((entry) =>
                            canariesIn(entry.answer, "$", new Set(), [INPUT_CANARY]).map((path) =>
                              path.slice(0, -(INPUT_CANARY.length + 2)),
                            ),
                          ),
                      ),
                    ].sort(),
                  ] as const,
              )
              .filter(([, fields]) => fields.length),
          )
          expect(actual).toEqual(SESSION_THREAD_INPUT_FIELDS)
          for (const entry of captured.filter((c) => c.key === "threads.read")) {
            const paths = canariesIn(entry.answer, "$", new Set(), [INPUT_CANARY])
              .map((p) => p.slice(0, -(INPUT_CANARY.length + 2)))
              .sort()
            if (entry.branch === "receipt") expect(paths).toEqual(["$.delivery_id", "$.thread"])
            else expect(paths.filter((p) => p !== "$.error.message")).toEqual([])
          }
        }
        const echoed = captured.filter((entry) => isB8Echo(entry) && canariesIn(entry.answer).length > 0)
        const strict = captured.filter((entry) => !echoed.includes(entry))
        const everyCanary = [...CANARY_VALUES, INPUT_CANARY]
        expect({
          answers: canariesIn(strict),
          console: canariesIn(logged, "$", new Set(), everyCanary),
          files: canariesIn(written, "$", new Set(), everyCanary),
        }).toEqual({
          answers: [],
          console: [],
          files: [],
        })
        // Reach (design lane ruling): every call got past the boundary with its schema-valid input; a call the boundary
        // refuses for its input proves nothing behind it and fails by name. A refused cell answers its principal refusal.
        const refused = boundaryRefusals((principal ?? { kind: "script", uid: 0 }) as OmoPrincipal, options)
        const errorOf = (entry: Captured) => {
          const answer = entry.answer as {
            readonly error?: unknown
            readonly kind?: unknown
            readonly failure?: unknown
          }
          return answer.kind === "end" ? answer.failure : answer.error
        }
        expect(
          captured.filter((entry) => Bun.deepEquals(errorOf(entry), invalidInput(entry.key))).map((entry) => entry.key),
        ).toEqual([])
        expect(
          [...refused].filter(
            ([key, error]) => !captured.some((entry) => entry.key === key && Bun.deepEquals(errorOf(entry), error)),
          ),
        ).toEqual([])
        expect(
          captured
            .filter((entry) => canariesIn(entry.answer, "$", new Set(), [INPUT_CANARY]).length > 0)
            .map((entry): string => entry.key)
            .filter((key, index, keys) => keys.indexOf(key) === index),
        ).toEqual([...(EXPECTED_INPUT_ECHO[fault ? "fault" : "ok"][principal?.kind ?? "script"] ?? [])])
        // The healthy pass's own coverage (design lane ruling): no internal_error anywhere (a broken fixture, never a
        // result), the kind of every built admitted call exactly as the table says, each call's own port reached, and the
        // rows whose content was not scanned printed with their owner, so the residual stays on the record.
        if (!fault) {
          const who = principal?.kind ?? "script"
          const kindOf = (entry: Captured): string => {
            const code = (errorOf(entry) as { readonly code?: unknown } | undefined)?.code
            if (typeof code === "string") return code
            const kind = (entry.answer as { readonly kind?: unknown } | undefined)?.kind
            return typeof kind === "string" ? kind : "ok"
          }
          expect(captured.filter((entry) => kindOf(entry) === "internal_error").map((entry) => entry.key)).toEqual([])
          const observed = Object.fromEntries(
            [...new Set(captured.map((entry) => entry.key))]
              .filter((key) => !refused.has(key) || HEALTHY[key]?.kinds[who] !== undefined)
              .map((key) => [key, [...new Set(captured.filter((entry) => entry.key === key).map(kindOf))].toSorted()])
              .filter(([, found]) => !Bun.deepEquals(found, ["not_implemented"])),
          )
          const rows = Object.entries(HEALTHY).flatMap(([key, row]) =>
            row.kinds[who] === undefined ? [] : [[key, row] as const],
          )
          expect(observed).toEqual(Object.fromEntries(rows.map(([key, row]) => [key, row.kinds[who]])))
          expect(
            rows
              .filter(
                ([key, row]) =>
                  row.port !== undefined &&
                  !touches.some((touch) => touch.key === key && touch.port.startsWith(row.port ?? "")),
              )
              .map(([key]) => key),
          ).toEqual([])
          expect(rows.filter(([, row]) => !row.scanned && row.kinds[who]?.includes("ok")).map(([key]) => key)).toEqual(
            [],
          )
          const notServed = rows.filter(([, row]) => row.notServed?.[who] !== undefined)
          const notScanned = rows.filter(([, row]) => !row.scanned && row.notServed?.[who] === undefined)
          console.info(
            `non-disclosure healthy pass, ${who}: ${rows.length - notScanned.length - notServed.length} calls scanned through their answer, ${notServed.length} refused on a ruling for a root built with this principal${who === "session" ? ", a session's own eval-cell root being a script (design 4.5)" : ""} (${notServed.map(([key]) => key).join(", ")}), ${notScanned.length} not: ${notScanned.map(([key, row]) => `${key} (${row.owner}: ${row.reason})`).join("; ")}`,
          )
        }
        // Reach by case, with every port faulting: a refused cell and a pure call stop before any port; a call that is
        // permitted and built reaches a port, unless it is named below with the reason it answers without one.
        if (fault) {
          const touched = (key: string) => touches.some((touch) => touch.key === key)
          const unbuilt = (key: string) =>
            captured
              .filter((entry) => entry.key === key)
              .every((entry) => (errorOf(entry) as { readonly code?: unknown } | undefined)?.code === "not_implemented")
          expect(refusedCellsPastTheirRecorder(refused.keys(), touches)).toEqual([])
          expect([...PURE_CALLS].filter(touched)).toEqual([])
          const silent: string[] = (Object.keys(ROOT_CALLS) as RootCallKey[]).filter(
            (key) => !refused.has(key) && !PURE_CALLS.has(key) && !unbuilt(key) && !touched(key),
          )
          expect(silent).toEqual([...(ANSWERED_WITHOUT_A_PORT[principal?.kind ?? "script"] ?? [])])
        }
        expect([...new Set(echoed.map((entry): string => entry.key))]).toEqual([
          ...(EXPECTED_B8_ECHO[fault ? "fault" : "ok"][principal?.kind ?? "script"] ?? []),
        ])
      })
})
