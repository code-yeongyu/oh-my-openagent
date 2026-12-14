import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { dirname } from "node:path"
import { applicationTopicInboxPath } from "../../../src/application-topic/inbox.ts"
import type { JsonObject, MachineRequest } from "../../../src/local-api/protocol.ts"
import { type Conn, eventOf, ok, type Outcome, type OwnerState, refuse } from "./fake-owner-state.ts"

// #16192: the reference owner's mesh.message, the one machine op omo sends. A batch toward a World machine device is
// acknowledged, then each op reports its states and one op_result: the World's fixed result when it names one, or the
// service's own append to <stateDir>/machine/inbox/<topic>.jsonl ({seq, topic, atMs, principal, body}) and its answer.
const STATES = ["queued", "transport_confirmed", "host_dispatched", "host_applied"] as const

const lineCount = (path: string): number => {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.length > 0).length
  } catch {
    return 0
  }
}

const append = (state: OwnerState, device: string, args: JsonObject): JsonObject => {
  const topic = args["topic"]
  if (typeof topic !== "string")
    return { state: "refused", error: { code: "malformed", message: "topic is not a string" } }
  const path = applicationTopicInboxPath(state.stateDir, topic)
  mkdirSync(dirname(path), { recursive: true })
  const seq = lineCount(path) + 1
  const principal = { kind: "remote-device", id: device }
  appendFileSync(path, `${JSON.stringify({ seq, topic, atMs: state.now(), principal, body: args["body"] ?? null })}\n`)
  return { state: "applied", response: { accepted: true, seq, inboxPath: path } }
}

export const machineHandler = (state: OwnerState, conn: Conn, request: MachineRequest): Outcome => {
  const machine = state.world.machine
  if (machine === undefined) return refuse("unsupported", "this owner serves no machine operations")
  if (request.type !== "machine.batch") return refuse("unsupported", `this test owner does not serve ${request.type}`)
  if (!machine.devices.includes(request.device)) return refuse("peer_not_found", "no machine device has that id")
  if (!("ops" in request)) return refuse("unsupported", "this test owner takes inline batches only")
  return ok({ batch_id: state.mint().slice(0, 22) }, () => {
    for (const op of request.ops) {
      for (const s of STATES) conn.send(eventOf("machine.op_state", { op_id: op.op_id, state: s }))
      const response =
        machine.result ??
        (op.op === "mesh.message"
          ? append(state, request.device, op.args)
          : { state: "refused", error: { code: "malformed", message: `unknown op ${op.op}` } })
      conn.send(eventOf("machine.op_result", { op_id: op.op_id, response }))
    }
  })
}
