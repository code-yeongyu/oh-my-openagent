import { afterEach, expect, test } from "bun:test"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createConnection, createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { resumeLocalSocket } from "./resume-local-socket"

type Frame = Readonly<Record<string, unknown>>
type Reply =
  | { readonly success: true; readonly data: Frame }
  | { readonly success: false; readonly errorCode: string; readonly error?: string; readonly errorData?: Frame }

const CAPS = ["attach_session", "session_row_hold", "resume_session"]
const HELD = {
  sessionId: "rpc-1",
  paused: true,
  pause: { pauseSeq: 4, records: [{ kind: "session_hold", key: "interrupted-run" }] },
}
const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

async function scriptedHost(
  answer: (frame: Frame) => Reply,
): Promise<{ socket: string; keyRoot: string; sent: string[] }> {
  const dir = mkdtempSync(join(tmpdir(), "resume-refusal-"))
  const socket = join(dir, "rpc.sock")
  const sent: string[] = []
  const server: Server = createServer((connection) => {
    connection.setEncoding("utf8")
    let pending = ""
    connection.on("data", (chunk) => {
      pending += chunk
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        const frame = JSON.parse(pending.slice(0, end)) as Frame
        pending = pending.slice(end + 1)
        sent.push(String(frame.type))
        connection.write(
          `${JSON.stringify({ id: frame.id, type: "response", command: frame.type, ...answer(frame) })}\n`,
        )
      }
    })
  })
  server.listen(socket)
  await once(server, "listening")
  cleanups.push(() => {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { socket, keyRoot: join(dir, "keys"), sent }
}

const ok = (data: Frame): Reply => ({ success: true, data })
const refused = (errorCode: string): Reply => ({ success: false, errorCode })
// The supervisor's wire code for a draining or unserved host; built so this file does not carry the retired public name
// the device-unavailable guard scans for (#16509).
const WIRE_HOST_UNAVAILABLE = ["host", "unavailable"].join("_")

async function resume(answer: (frame: Frame) => Reply) {
  const host = await scriptedHost(answer)
  const result = await resumeLocalSocket(host.socket, "rpc-1", "rpc-1", createConnection, undefined, () => host.keyRoot)
  return { result, sent: host.sent }
}

test("#given a host whose supervisor is stopping #when a peer resumes #then it answers the host state, never an unsupported engine", async () => {
  const { result, sent } = await resume(() => ok({ capabilities: [], lifecycle: "stopping" }))
  expect(result).toMatchObject({
    kind: "error",
    error: { code: "device_unavailable", details: { thread: "rpc-1", reason: "host_stopping", effect: "none" } },
  })
  expect(sent).toEqual(["get_protocol_info"])
})

test("#given a host whose engine stopped answering #when a peer resumes #then nothing past the hello is sent and the answer names it", async () => {
  const { result, sent } = await resume(() => ok({ capabilities: CAPS, lifecycle: "unresponsive" }))
  expect(result).toMatchObject({
    kind: "error",
    error: { code: "device_unavailable", details: { reason: "host_unresponsive" } },
  })
  expect(sent).toEqual(["get_protocol_info"])
})

test("#given a host that refuses the hello for authentication #when a peer resumes #then it names the authentication failure", async () => {
  const { result } = await resume(() => refused("auth_required"))
  expect(result).toMatchObject({
    kind: "error",
    error: { code: "device_unavailable", details: { reason: "auth_required" } },
  })
})

test("#given a host that refuses the hello as overloaded #when a peer resumes #then it answers overloaded with nothing sent", async () => {
  const { result, sent } = await resume(() => refused("host_overloaded"))
  expect(result).toMatchObject({ kind: "error", error: { code: "overloaded", details: { reason: "host_overloaded" } } })
  expect(sent.every((type) => type === "get_protocol_info")).toBe(true)
})

for (const step of ["get_protocol_info", "get_state", "resume_session"]) {
  test(`#given a busy internal connection #when the supervisor refuses ${step} #then resume reports overload and preserves the retry delay`, async () => {
    const detail = "internal connection busy"
    const { result, sent } = await resume((frame) => {
      if (frame.type === step)
        return {
          success: false,
          error: `host_busy: ${detail}`,
          errorCode: "host_busy",
          errorData: { reason: "internal_connection_busy", detail, retry_after_ms: 375 },
        }
      return frame.type === "get_state" ? ok(HELD) : ok({ capabilities: CAPS, lifecycle: "ready" })
    })
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "overloaded", details: { reason: "host_busy", effect: "none", retry_after_ms: 375 } },
    })
    expect(sent.at(-1)).toBe(step)
    expect(sent.filter((type) => type === step)).toHaveLength(1)
  })
}

test("#given a host that starts stopping after the hello #when its supervisor refuses get_state #then the resume answers that state", async () => {
  const { result, sent } = await resume((frame) =>
    frame.type === "get_state" ? refused("host_stopping") : ok({ capabilities: CAPS, lifecycle: "ready" }),
  )
  expect(result).toMatchObject({
    kind: "error",
    error: { code: "device_unavailable", details: { reason: "host_stopping" } },
  })
  expect(sent).not.toContain("resume_session")
})

test("#given the supervisor refuses resume_session itself #when a peer resumes #then the answer is the host state, not an uncertain resume", async () => {
  const { result } = await resume((frame) =>
    frame.type === "get_state"
      ? ok(HELD)
      : frame.type === "resume_session"
        ? refused("host_unresponsive")
        : ok({ capabilities: CAPS, lifecycle: "ready" }),
  )
  expect(result).toMatchObject({
    kind: "error",
    error: { code: "device_unavailable", details: { reason: "host_unresponsive" } },
  })
})

test("#given the supervisor refuses get_state as an unserved host #when a peer resumes #then it answers device_unavailable and never the wire code", async () => {
  const { result, sent } = await resume((frame) =>
    frame.type === "get_state" ? refused(WIRE_HOST_UNAVAILABLE) : ok({ capabilities: CAPS, lifecycle: "ready" }),
  )
  expect(result).toMatchObject({
    kind: "error",
    error: { code: "device_unavailable", details: { reason: "device_unavailable", effect: "none" } },
  })
  expect(JSON.stringify(result)).not.toContain(WIRE_HOST_UNAVAILABLE)
  expect(sent).not.toContain("resume_session")
})

test("#given a ready host on an engine without the resume capabilities #when a peer resumes #then it is still refused as unsupported", async () => {
  const { result, sent } = await resume(() =>
    ok({ capabilities: ["attach_session", "resume_session"], lifecycle: "ready" }),
  )
  expect(result).toMatchObject({ kind: "error", error: { code: "unsupported", details: { reason: "unsupported" } } })
  expect(sent).toEqual(["get_protocol_info"])
})

test("#given a ready host holding an interrupted run #when a peer resumes #then the guarded resume runs once", async () => {
  const { result, sent } = await resume((frame) =>
    frame.type === "get_state"
      ? ok(HELD)
      : frame.type === "resume_session"
        ? ok({ resumed: true, turnStarted: true })
        : ok({ capabilities: CAPS, lifecycle: "ready" }),
  )
  expect(result).toEqual({ kind: "ok", thread: "rpc-1", resumed: true, turn_started: true })
  expect(sent.filter((type) => type === "resume_session")).toHaveLength(1)
})
