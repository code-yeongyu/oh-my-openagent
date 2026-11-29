import type { GatewayStore } from "./gateway/store"
import { deliveryBodyOf, deliveryNoticeOf } from "./gateway/provenance"

/**
 * A child session's outside send told up its chain of openers (#15221 row 25), hop by hop. A device walks the openers
 * its own store knows and sends each one notice, keyed `subsession-notice:<delivery_id>`, with the `notice` marker in
 * the envelope header. It stops at the first opener held on another device; that device continues when the notice
 * arrives there (`forwardReceivedNotice`). A session marks each notice it passed on, so a repeat or a cycle of openers
 * ends. Code reads the header's `notice=` only; the English text is for the model.
 */
export type OutsideSend = { readonly delivery_id: string; readonly child: string; readonly destination: string }

export type NoticeSend = (notice: {
  /** The session the notice is sent as: the one whose engine walks (the child that sent, or the session it reached). */
  readonly from: string
  readonly target: string
  readonly device: string
  /** The address the send takes: `target` itself on this device, `<device>/<target>` on another. */
  readonly address: string
  readonly text: string
  readonly idempotency_key: string
  readonly notice: string
}) => Promise<void>

export type SubsessionNoticeDeps = {
  readonly store: Pick<GatewayStore, "threadOpener" | "markNoticeSeen">
  readonly thisDevice: () => Promise<string>
  readonly send: NoticeSend
}

export function subsessionNoticeText(outside: OutsideSend): string {
  return `Sub-session notice: thread ${outside.child} sent delivery ${outside.delivery_id} to ${outside.destination}. It is reported to every session above it; reply only if it needs your action.`
}

async function walk(deps: SubsessionNoticeDeps, from: string, noticeId: string, text: string): Promise<void> {
  const here = await deps.thisDevice()
  let at = from
  for (;;) {
    const opener = await deps.store.threadOpener(at)
    if (opener === undefined) return
    if (!(await deps.store.markNoticeSeen({ durable_id: opener.creator_durable_id, notice_id: noticeId }))) return
    const device = opener.creator_device ?? here
    await deps.send({
      from,
      target: opener.creator_durable_id,
      device,
      address: device === here ? opener.creator_durable_id : `${device}/${opener.creator_durable_id}`,
      text,
      idempotency_key: `subsession-notice:${noticeId}`,
      notice: noticeId,
    })
    if (device !== here) return
    at = opener.creator_durable_id
  }
}

/** The first hop: `child` made an outside send, and its openers on this device and the first one elsewhere hear of it. */
export async function originateSubsessionNotice(deps: SubsessionNoticeDeps, outside: OutsideSend): Promise<void> {
  await deps.store.markNoticeSeen({ durable_id: outside.child, notice_id: outside.delivery_id })
  await walk(deps, outside.child, outside.delivery_id, subsessionNoticeText(outside))
}

/**
 * A delivery admitted into `receiver` (senpi `external_message_admitted`, the text the model reads): when its header
 * carries a notice this session has not passed on, the same notice goes on up.
 */
export async function forwardReceivedNotice(
  deps: SubsessionNoticeDeps,
  received: { readonly receiver: string; readonly text: string },
): Promise<void> {
  const noticeId = deliveryNoticeOf(received.text)
  const body = deliveryBodyOf(received.text)
  if (noticeId === undefined || body === undefined) return
  if (!(await deps.store.markNoticeSeen({ durable_id: received.receiver, notice_id: noticeId }))) return
  await walk(deps, received.receiver, noticeId, body)
}
