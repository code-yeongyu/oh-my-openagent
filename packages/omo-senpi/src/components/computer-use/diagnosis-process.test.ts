import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { diagnoseEngine } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { handOverConsent } from "./consent-file"
import { createComputerEvalRuntime } from "./eval-engine"

const fixture = join(import.meta.dir, "../../../../omo-computer-sdk/test/fixtures/diagnosed-engine.mjs")
const HEALTHY = { reply: { permissions: {}, stopPath: { kind: "none", deaf: false } } }

/** Signal 0 ends nothing. An id that is no child's of ours is a mistake of the test. */
function isRunning(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) throw new Error(`not a process id: ${pid}`)
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test.each([
  ["answers", HEALTHY, []],
  ["answers badly", { reply: { permissions: [] } }, ["COMPUTER_PROTOCOL_ERROR"]],
  // It has nothing to measure and ends at the question that follows.
  ["ends by itself", null, ["COMPUTER_ENGINE_EXITED"]],
])(
  "an engine started only for a diagnosis is gone after it %s, with its consent file and no stop key",
  async (_name, says, codes) => {
    const root = await mkdtemp(join(tmpdir(), "omo-computer-diagnosis-"))
    try {
      const consent = join(root, "consent")
      await mkdir(consent, { mode: 0o700 })
      const notes = join(root, "notes.json")
      const runtime = createComputerEvalRuntime(
        resolveComputerSettings({ enginePath: "/engine" }),
        {
          model: () => undefined,
          warnUser: () => {},
          log: { warn: () => {} },
          permissions: { getFlag: () => "computer=allow" },
          context: () => undefined,
        },
        () => Promise.reject(new Error("a diagnosis opens no session")),
        (decisions) => handOverConsent(decisions, consent),
        {
          diagnose(options) {
            const args = [fixture, JSON.stringify(says), "{}", JSON.stringify(notes)]
            return diagnoseEngine({ ...options, command: process.execPath, args })
          },
          liftStop: () => Promise.reject(new Error("a diagnosis takes no stop back")),
        },
      )
      const { problems } = await runtime.diagnose(new AbortController().signal)
      expect(problems.map(({ code }) => code)).toEqual(codes)
      const { pid, hasConsent, methods } = JSON.parse(await readFile(notes, "utf8"))
      expect(isRunning(pid)).toBe(false)
      // Windows hands no file over yet.
      expect(hasConsent).toBe(process.getuid !== undefined)
      expect(await readdir(consent)).toEqual([])
      expect(methods.slice(0, 2)).toEqual(["engine.hello", "diagnose"])
      expect(methods).not.toContain("stopPath.start")
      expect(methods).not.toContain("session.open")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
)
