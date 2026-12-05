import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { OmoFailure } from "../contract/failure"
import { foreignPreset, installedHost, record, type InstalledHost } from "./host"
import { presetWithin } from "../../thread/contracts/permission-presets"
import type { FinalStatus, ForeignAddress, ForeignCall } from "./types"
import { supportedSchema } from "./schema"
import { writeClaims } from "./writes"
import { ATTACHMENT_REFUSAL, HOST_SPEC_FIXED } from "../root/thread-cold-operations"

type Row = Record<string, unknown>
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const TURN = /^t[0-9]{4,16}$/
const FINAL: readonly FinalStatus[] = ["success", "error", "interrupted", "lost", "canceled"]
const CREATE = ["harness", "writes", "json_schema", "permission_preset", "model", "prompt", "idempotency_key"]
const only = (row: Row, fields: string[]) => Object.keys(row).every((k) => fields.includes(k))
const bad = (code: OmoFailure["error"]["code"], reason: string): OmoFailure => ({
  kind: "error",
  error: {
    code,
    message: `Foreign thread call refused: ${reason}.`,
    details: { reason },
    next_action: "Check the configured host and the foreign thread request.",
  },
})
const INVALID = bad("invalid_arguments", "unsupported_foreign_input")
const DENIED = bad("scope_denied", "foreign_binding_required")
const UNAVAILABLE = bad("host_unavailable", "foreign_host_unavailable")
const UNCERTAIN: OmoFailure = {
  kind: "error",
  error: {
    code: "idempotency_uncertain",
    uncertain: true,
    message: "The foreign host's mutation could not be confirmed.",
    next_action: "Inspect the configured host. Retry only with the original key on the same root.",
  },
}

function refusal(row: Row): OmoFailure {
  const code = record(row.error) && row.error.code
  switch (code) {
    case "writes_held":
      return bad("scope_denied", "writes_held")
    case "idempotency_conflict":
    case "invalid_arguments":
    case "unsupported":
    case "not_found":
    case "scope_denied":
    case "model_not_found":
      return bad(code, "foreign_host_refusal")
    case "harness_unavailable":
      return UNAVAILABLE
    default:
      return UNCERTAIN
  }
}

// The signature is a transferable *status-only* grant. It binds the concrete store, thread and turn. No mutation
// accepts it; those require membership in this particular root's private create set.
function statusGrant(host: InstalledHost, thread: ForeignAddress, turn: string, schema: boolean) {
  const tag = `${turn}.${schema ? "s" : "t"}`
  return (
    tag +
    "." +
    createHmac("sha256", host.key)
      .update(JSON.stringify(["status-v1", host.store, thread, tag]))
      .digest("hex")
  )
}

async function readStatus(host: InstalledHost, thread: ForeignAddress, id: string, grant: unknown) {
  if (typeof grant !== "string" || !/^t[0-9]{4,16}\.[st]\.[a-f0-9]{64}$/.test(grant)) return DENIED
  const [turn, tag] = grant.split(".")
  if (!turn || !timingSafeEqual(Buffer.from(grant), Buffer.from(statusGrant(host, thread, turn, tag === "s"))))
    return DENIED
  const isOpen = async () => {
    const child = await host.read(host.recordPath(id))
    return record(child) && child.thread === id && child.closed_at === undefined && child.closing_at === undefined
  }
  if (!(await isOpen())) return DENIED
  const result = await host.read(host.resultPath(id, turn))
  if (!(await isOpen())) return DENIED
  if (result === undefined) return { kind: "ok", thread, turn_id: turn, status: "pending" }
  if (!record(result) || result.turn_id !== turn) return UNAVAILABLE
  const status = FINAL.find((s) => s === result.status)
  if (!status) return UNAVAILABLE
  const invalid = tag === "s" && (result.structured_error !== undefined || !Object.hasOwn(result, "structured_output"))
  return {
    kind: "ok",
    thread,
    turn_id: turn,
    ...(status === "success" && invalid ? { status: "error", reason: "structured_output_invalid" } : { status }),
  }
}

export function delegation(config: string | undefined, workspace: string): ForeignCall {
  const owner = randomBytes(32)
  const created = new Map<string, boolean>()
  let store: string | undefined
  return async (key, row, extra) => {
    if (key === "threads.create" && row.launch_spec !== undefined) return HOST_SPEC_FIXED
    if (key === "threads.create" && record(row.prompt) && row.prompt.attachments !== undefined)
      return ATTACHMENT_REFUSAL
    if (extra.length && !(extra.length === 1 && extra[0] === undefined)) return INVALID
    if (!config) return UNAVAILABLE
    const create = key === "threads.create"
    const id = typeof row.thread === "string" && row.thread.startsWith("fap:v1:") ? row.thread.slice(7) : ""
    if (create) {
      if (!only(row, CREATE) || typeof row.prompt === "object") return INVALID
      if (row.json_schema !== undefined) {
        try {
          const copy: unknown = structuredClone(row.json_schema)
          if (!supportedSchema(copy) || Buffer.byteLength(JSON.stringify(copy)) > 32768)
            return bad("unsupported", "foreign_schema_unsupported")
          row = { ...row, json_schema: copy }
        } catch {
          return INVALID
        }
      }
      if (!foreignPreset(row.permission_preset)) return bad("scope_denied", "foreign_preset_required")
    } else {
      if (!UUID.test(id) || (key !== "threads.read" && !created.has(id))) return DENIED
      if (key === "threads.read") {
        if (!only(row, ["thread", "delivery_id"]) || !row.delivery_id) return DENIED
      } else if (key === "threads.send") {
        if (!only(row, ["thread", "message", "delivery", "idempotency_key"]) || row.delivery !== "follow_up")
          return INVALID
      } else if (key !== "threads.close" || !only(row, ["thread"])) return INVALID
    }
    let host: InstalledHost
    try {
      host = await installedHost(config, workspace)
      store ??= host.store
      if (store !== host.store) return DENIED
    } catch {
      return UNAVAILABLE
    }
    const harness = row.harness ?? host.fallback
    if (create) {
      if (harness === undefined) return bad("unsupported", "foreign_default_harness_required")
      if (typeof harness !== "string" || !host.harnesses.has(harness))
        return bad("scope_denied", "foreign_harness_disallowed")
      if (!foreignPreset(row.permission_preset) || !presetWithin(row.permission_preset, host.ceiling))
        return bad("scope_denied", "foreign_preset_ceiling")
      if (row.writes !== undefined) {
        try {
          row = { ...row, writes: await writeClaims(workspace, row.writes) }
        } catch {
          return bad("invalid_arguments", "foreign_write_resource_invalid")
        }
      }
    }
    const thread: ForeignAddress = `fap:v1:${id}`
    try {
      if (key === "threads.read") return await readStatus(host, thread, id, row.delivery_id)
      const params = {
        ...row,
        ...(create ? { harness, parent: "none", handover: "none", memory: { dirs: [] } } : { thread: `local/${id}` }),
        ...(typeof row.idempotency_key === "string"
          ? {
              idempotency_key: createHmac("sha256", owner).update(row.idempotency_key).digest("hex"),
            }
          : {}),
        ...(key === "threads.close" ? {} : { env_given: true }),
      }
      const answer: unknown = JSON.parse(await host.run(["call", `thread_${key.slice(8)}`], params))
      if (!record(answer)) return UNCERTAIN
      if (answer.kind === "error") return refusal(answer)
      if (answer.kind !== "ok" || answer.warning !== undefined) return UNCERTAIN
      if (create) {
        const child = answer.thread
        if (!record(child) || child.harness !== harness || typeof child.thread !== "string" || !UUID.test(child.thread))
          return UNCERTAIN
        const address: ForeignAddress = `fap:v1:${child.thread}`
        const prompt = answer.prompt
        if (
          row.prompt === undefined
            ? prompt !== undefined
            : !record(prompt) ||
              prompt.thread !== child.thread ||
              typeof prompt.turn_id !== "string" ||
              !TURN.test(prompt.turn_id) ||
              prompt.result_path !== host.resultPath(child.thread, prompt.turn_id)
        )
          return UNCERTAIN
        const schema = row.json_schema !== undefined
        created.set(child.thread, schema)
        return {
          kind: "ok",
          thread: address,
          ...(record(prompt) && typeof prompt.turn_id === "string"
            ? { turn_id: prompt.turn_id, delivery_id: statusGrant(host, address, prompt.turn_id, schema) }
            : {}),
        }
      }
      if (answer.thread !== id) return UNCERTAIN
      if (key === "threads.close") {
        if (
          typeof answer.closed !== "boolean" ||
          (answer.reason !== "closed" && answer.reason !== "already_closed" && answer.reason !== "turn_running")
        )
          return UNCERTAIN
        return { kind: "ok", thread, closed: answer.closed, reason: answer.reason }
      }
      if (
        typeof answer.turn_id !== "string" ||
        !TURN.test(answer.turn_id) ||
        answer.result_path !== host.resultPath(id, answer.turn_id)
      )
        return UNCERTAIN
      return {
        kind: "ok",
        thread,
        turn_id: answer.turn_id,
        delivery_id: statusGrant(host, thread, answer.turn_id, created.get(id) === true),
      }
    } catch {
      return key === "threads.read" ? UNAVAILABLE : UNCERTAIN
    }
  }
}
