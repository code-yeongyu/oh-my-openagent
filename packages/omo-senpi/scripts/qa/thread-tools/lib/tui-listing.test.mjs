import { expect, test } from "bun:test"

import { isListedTerminal, terminalOwnsSession } from "./tui-listing.mjs"

const listed = { surface: "tui", liveness: { kind: "running", activity: "idle" } }
const session = { surface: "tui", kind: "interactive", sessionId: "first", sessionPath: "first.jsonl" }

test("#given a public listing #when a terminal is live #then it exposes activity and keeps routing private", () => {
  expect(isListedTerminal(listed)).toBe(true)
  expect(isListedTerminal({ ...listed, liveness: { kind: "running", activity: "running" } })).toBe(true)
  expect(isListedTerminal({ ...listed, liveness: { kind: "running", activity: "parked" } })).toBe(false)
  expect(isListedTerminal({ ...listed, surface: "host" })).toBe(false)
  expect(isListedTerminal({ ...listed, liveness: { kind: "unknown" } })).toBe(false)
  expect(isListedTerminal({ ...listed, endpoint: { kind: "tui" } })).toBe(false)
  expect(isListedTerminal({ ...listed, alive: true })).toBe(false)
})

test("#given the startup endpoint #when queried after listing #then it still owns the same session and transcript", async () => {
  const endpoint = { durableId: session.sessionId, sessionPath: session.sessionPath }
  const owns = (sessions, { kind = "tui", success = true, protocolSuccess = true, ...identity } = {}) =>
    terminalOwnsSession({
      ...endpoint,
      ...identity,
      client: {
        async request({ type }) {
          if (type === "get_protocol_info") return { success: protocolSuccess, data: { endpoint_kind: kind } }
          if (type === "list_sessions") return { success, data: { sessions } }
          throw new Error("unexpected request " + type)
        },
      },
    })

  expect(await owns([session])).toBe(true)
  expect(await owns([session], { kind: "host" })).toBe(false)
  expect(await owns([session], { success: false })).toBe(false)
  expect(await owns([session], { protocolSuccess: false })).toBe(false)
  expect(await owns(undefined)).toBe(false)
  expect(await owns({ length: 1, 0: session })).toBe(false)
  expect(await owns([null])).toBe(false)
  expect(await owns([])).toBe(false)
  expect(await owns([session, session])).toBe(false)
  expect(await owns([{ ...session, sessionId: "second" }])).toBe(false)
  expect(await owns([{ ...session, sessionPath: "second.jsonl" }])).toBe(false)
  expect(await owns([{ ...session, kind: "headless" }])).toBe(false)
  expect(await owns([{ ...session, sessionPath: undefined }], { sessionPath: undefined })).toBe(false)
  expect(await owns([{ ...session, sessionId: "" }], { durableId: "" })).toBe(false)
  expect(await owns([{ ...session, surface: "host" }])).toBe(false)
})
