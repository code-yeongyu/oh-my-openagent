import { join } from "node:path"
import { expect, test } from "vitest"

import { diagnoseEngine, launchEngine } from "../src/index.ts"

const fixture = join(import.meta.dirname, "fixtures/diagnosed-engine.mjs")
const engine = (diagnosis: unknown, session: object = {}) => ({
  command: process.execPath,
  args: [fixture, JSON.stringify(diagnosis), JSON.stringify(session)],
})
const opened = { "session.open": {}, "stopPath.start": {} }
const stopPath = { kind: "none", deaf: false }
const healthy = { permissions: {}, consentFault: null, hostFaults: [], deafness: null, isStopped: false }

test("an engine is asked about its computer without a session or a listener for the stop key", async () => {
  const capture = { state: "Denied", settingsUrl: "x-apple:capture", relaunchRequired: true }
  const reply = {
    permissions: { capture, input: { state: "Granted" } },
    consentFault: "tampered",
    hostFaults: ["presence_helper_missing"],
    stopPath: { ...stopPath, deafReason: "secure-input-active" },
  }
  // The fixture ends with an error at any other request.
  await expect(diagnoseEngine(engine({ reply, suspended: true }))).resolves.toEqual({
    permissions: {
      capture: { state: "Denied", settingsUrl: "x-apple:capture", needsRelaunch: true },
      input: { state: "Granted", settingsUrl: null, needsRelaunch: false },
    },
    consentFault: "tampered",
    hostFaults: ["presence_helper_missing"],
    deafness: "secure-input-active",
    isStopped: true,
  })
})

test.each([
  ["heard", { kind: "global", deaf: false }, null],
  ["heard by nobody", stopPath, "unknown"],
  ["deaf without a reason", { kind: "global", deaf: true, deafReason: null }, "unknown"],
])("a running engine whose stop key is %s", async (_name, listener, deafness) => {
  const running = await launchEngine({ ...engine({ reply: { stopPath: listener } }, opened), stopPath: {} })
  await expect(running.diagnose()).resolves.toEqual({ ...healthy, deafness })
  await running.close()
})

test("before a listener is armed, no listener is no fault", async () => {
  await expect(diagnoseEngine(engine({ reply: { stopPath } }))).resolves.toEqual(healthy)
})

test("an engine that measures nothing of its computer still says whether it hears the stop key", async () => {
  const capabilities = { stopPath: { kind: "none", deaf: true, deafReason: "xi2-raw-unavailable" } }
  const asked = diagnoseEngine(engine(null, { capabilities }))
  await expect(asked).resolves.toEqual({ ...healthy, deafness: "xi2-raw-unavailable" })
})

test.each([
  { permissions: [] },
  { permissions: { capture: { state: "Maybe" } } },
  { consentFault: 7 },
  { hostFaults: "none" },
  { stopPath: "global" },
])("a diagnosis of another shape is no diagnosis: %j", async (reply) => {
  await expect(diagnoseEngine(engine({ reply }))).rejects.toMatchObject({ code: "COMPUTER_PROTOCOL_ERROR" })
})

test("an engine that does not start says why", async () => {
  const missing = diagnoseEngine({ command: join(import.meta.dirname, "no-such-engine") })
  await expect(missing).rejects.toMatchObject({ code: "COMPUTER_ENGINE_EXITED" })
})
