import { GATEWAY_PEER_REPLY_SENTENCE, GATEWAY_PROVENANCE_SENTENCE } from "./constants"
import type { DeliverySender } from "./adapter"
import type { DeliveryRow, Provenance, StoredDeliveryEnvelope } from "./types"

function headerValue(value: string): string {
  const cleaned = value.replace(/[\s\[\]=]+/g, "_")
  return cleaned.length === 0 ? "-" : cleaned
}

/** A JSON string whose brackets are escaped too, so a quoted value can never close the `[...]` header. */
function quotedHeaderValue(value: string): string {
  return JSON.stringify(value)
    .replace(/\[/g, "\\u005b")
    .replace(/\]/g, "\\u005d")
    .replace(/[\u0080-\u009f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
}

export function deliveryProvenanceLine(provenance: Provenance | undefined): string {
  if (provenance === undefined) return "From (provenance not recorded)"
  const label = (value: string) => quotedHeaderValue(value).slice(1, -1)
  return `From ${label(provenance.workspace)} / ${label(provenance.project)}${provenance.lane === undefined ? "" : ` / lane ${label(provenance.lane)}`}${provenance.session === undefined ? "" : ` / session ${quotedHeaderValue(provenance.session)}`}${provenance.device === undefined ? "" : ` / device ${quotedHeaderValue(provenance.device)}`}`
}

/** The fields a delivery's text is rendered from: a stored row, or the delivery a send to another device makes (remote-ops.ts). */
export type RenderedDelivery = Pick<
  DeliveryRow,
  "delivery_id" | "envelope" | "body" | "mode_requested" | "mode_effective"
> &
  Partial<DeliveryRow>

/** Who sent the delivery, as a human surface labels it: the header in the text stays the model's provenance. */
export function deliverySender(row: DeliveryRow): DeliverySender {
  const origin = row.envelope.origin
  if ("session" in origin) {
    const name = row.envelope.actor === origin.session ? undefined : row.envelope.actor
    return { kind: "agent", session_id: origin.session, ...(name === undefined ? {} : { name }) }
  }
  if (origin.external.platform === "cli") return { kind: "command_line", user: origin.external.account_id }
  return { kind: "external", platform: origin.external.platform }
}

/**
 * thread_create's first prompt is the created thread's own brief from the session that owns it (#14045): it arrives as
 * that session's first user message, as if typed there, with no relay header or untrusted-content sentence. One line
 * after it names the creator, so the thread can still answer the session that made it.
 */
function renderCreatorPrompt(row: RenderedDelivery): string {
  const origin = row.envelope.origin
  if (!("session" in origin)) return row.body
  return `${row.body}\n\n(This thread was created by session ${origin.session}; report to it with tool.thread_send({ thread: "${origin.session}", message }) inside an eval cell.)`
}

/** The text a person sees for a delivery: the creator's prompt as written, any other delivery under its provenance line. */
export function renderDeliveryDisplayText(row: {
  readonly envelope: Pick<StoredDeliveryEnvelope, "provenance" | "authority">
  readonly body: string
}): string {
  return row.envelope.authority === "creator"
    ? row.body
    : `${deliveryProvenanceLine(row.envelope.provenance)}\n${row.body}`
}

const HEADER_NOTICE = / hop=\d+ notice=([^\s\]"]+)\]$/

/**
 * The delivery id a sub-session notice reports (#15221 row 25), read from the header line only: the body is a JSON string
 * on its own line, and `notice=` is the header's last field, right after the numeric `hop=`, so neither a body nor a quoted
 * workspace or project name can put one where this reads it.
 */
export function deliveryNoticeOf(text: string): string | undefined {
  return HEADER_NOTICE.exec(text.split("\n", 1)[0] ?? "")?.[1]
}

/** The body of a delivery `renderDeliveryText` rendered: the JSON string on the line after the header and the sentence. */
export function deliveryBodyOf(text: string): string | undefined {
  const sentenceEnd = text.indexOf("\n", text.indexOf("\n") + 1)
  if (sentenceEnd < 0) return undefined
  try {
    const body: unknown = JSON.parse(text.slice(sentenceEnd + 1))
    return typeof body === "string" ? body : undefined
  } catch {
    return undefined
  }
}

export function renderDeliveryText(row: RenderedDelivery): string {
  const envelope = row.envelope
  if (envelope.authority === "creator") return renderCreatorPrompt(row)
  const source = "session" in envelope.origin ? "peer_agent" : "external"
  const senderSession = "session" in envelope.origin ? envelope.origin.session : "-"
  const effective = row.mode_effective ?? row.mode_requested
  const header = [
    "OMO_GATEWAY v=1",
    `source=${source}`,
    ...(envelope.provenance === undefined
      ? []
      : [
          `workspace=${quotedHeaderValue(envelope.provenance.workspace)}`,
          `project=${quotedHeaderValue(envelope.provenance.project)}`,
          ...(envelope.provenance.lane === undefined ? [] : [`lane=${quotedHeaderValue(envelope.provenance.lane)}`]),
          ...(envelope.provenance.session === undefined
            ? []
            : [`session=${quotedHeaderValue(envelope.provenance.session)}`]),
          ...(envelope.provenance.device === undefined
            ? []
            : [`device=${quotedHeaderValue(envelope.provenance.device)}`]),
        ]),
    `actor=${headerValue(envelope.actor)}`,
    `sender_session=${headerValue(senderSession)}`,
    `delivery=${headerValue(row.delivery_id)}`,
    `requested=${row.mode_requested}`,
    `effective=${effective}`,
    `root=${headerValue(envelope.root_id)}`,
    `hop=${envelope.hop}`,
    ...(envelope.notice === undefined ? [] : [`notice=${headerValue(envelope.notice)}`]),
  ].join(" ")
  // One header line, workspace and project first: readers split the text as header, sentence, body. Every label is
  // quoted with its brackets escaped, so the line still ends at the header's own `]`.
  return `${deliveryProvenanceLine(envelope.provenance)} [${header}]\n${source === "peer_agent" ? `${GATEWAY_PROVENANCE_SENTENCE} ${GATEWAY_PEER_REPLY_SENTENCE}` : GATEWAY_PROVENANCE_SENTENCE}\n${JSON.stringify(row.body)}`
}
