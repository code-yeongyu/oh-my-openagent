import {
  type ApplicationTopicMessage,
  registerApplicationTopic,
  sendApplicationTopicMessage,
} from "@oh-my-opencode/device-service-core/application-topic"
import { deviceServiceStateDir } from "@oh-my-opencode/device-service-core/state-dir"
import type { JsonValue } from "../../../../../device-service-core/src/wire"
import { resolveDeviceRow } from "@oh-my-opencode/thread-address-core"
import type { DeviceConnection } from "../../remote/device-connection"
import type { Opts, R, RemoteFailure, RemoteStream } from "../../remote/types"

// Application topics (#16192) over the device service's own inbox, the core of the SDK's deviceService.topics rows (which
// `omo remote topic` calls): send is the service's mesh.message op toward a device resolved on this account's roster; subscribe proves the
// device service on this device, then is its one consumer of a topic's inbox. It runs on a device connection alone,
// never on the remote client, so it carries none of the session send path, and takes no other value from the remote
// module: its failures are built here in the remote module's failure shape. Its callers are a person's only (security
// design 4.2: an agent session has thread_send and no raw application-topic path).

/** One application topic message as the device service appended it to this device's inbox. */
export type TopicMessage = {
  readonly seq: number
  readonly topic: string
  readonly atMs: number
  /** Who sent it, as the service recorded it. */
  readonly principal: JsonValue
  readonly body: JsonValue
}
/** The target device's service appended the message as `seq` of that topic's inbox. */
export type TopicSent = { readonly device: string; readonly topic: string; readonly seq: number }
export type TopicSendRequest = { readonly device: string; readonly topic: string; readonly body: JsonValue }
export type TopicSubscribeRequest = { readonly topic: string; readonly afterSeq?: number }
/** This device's one consumer of a topic: messages after `afterSeq`, in seq order, until `events.stop()`. */
export type TopicSubscription = {
  readonly topic: string
  readonly events: RemoteStream<TopicMessage>
  /** The seq of the last message handed to the stream: the caller's resume point. */
  readonly lastSeq: () => number
}
export type TopicMembers = {
  readonly send: (request: TopicSendRequest, opts?: Opts) => R<TopicSent>
  readonly subscribe: (request: TopicSubscribeRequest) => R<TopicSubscription>
}

const ok = <T>(value: T): { readonly kind: "ok"; readonly value: T } => ({ kind: "ok", value })
const failure = (
  code: RemoteFailure["code"],
  message: string,
  next_action: string,
  extra: Pick<RemoteFailure, "details" | "uncertain">,
): RemoteFailure => ({ kind: "error", code, message, next_action, ...extra })
// The relay's drive ceiling and the endpoint command bound (remote/deadlines.ts DEADLINES.drive and .service).
const SEND_MS = 125_000
const PROVE_MS = 35_000

// A refusal names nothing appended: the topic rule and the device service keep their own codes as details.
const refusedFailure = (code: string, reason: string, topic: string): RemoteFailure => {
  if (code === "invalid_topic")
    return failure(
      "invalid_arguments",
      reason,
      "Use 1-64 letters, digits, '.', '_' or '-', starting with a letter or digit.",
      {
        details: { topic, topic_code: code },
      },
    )
  return failure("host_error", reason, "Check the target device with omo remote devices, then retry.", {
    details: { topic, topic_code: code },
  })
}

function streamOf(): {
  readonly events: RemoteStream<TopicMessage>
  readonly push: (message: TopicMessage) => void
  readonly onStop: (stop: () => void) => void
} {
  const queue: TopicMessage[] = []
  const waiting: ((result: IteratorResult<TopicMessage>) => void)[] = []
  const stops: (() => void)[] = []
  let ended = false
  const end = (): void => {
    if (ended) return
    ended = true
    for (const stop of stops.splice(0)) stop()
    for (const resolve of waiting.splice(0)) resolve({ done: true, value: undefined })
  }
  return {
    push: (message) => {
      if (ended) return
      const next = waiting.shift()
      if (next === undefined) queue.push(message)
      else next({ done: false, value: message })
    },
    onStop: (stop) => void stops.push(stop),
    events: {
      stop: end,
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const message = queue.shift()
          if (message !== undefined) return Promise.resolve({ done: false, value: message })
          if (ended) return Promise.resolve({ done: true, value: undefined })
          return new Promise<IteratorResult<TopicMessage>>((resolve) => void waiting.push(resolve))
        },
        return: () => {
          end()
          return Promise.resolve({ done: true, value: undefined })
        },
      }),
    },
  }
}

const asMessage = (message: ApplicationTopicMessage): TopicMessage => ({ ...message })

export function createTopics(
  connection: Pick<DeviceConnection, "devicesList" | "member" | "timers">,
  deps: { readonly version: string; readonly stateDir?: string },
): TopicMembers & { readonly close: () => void } {
  const streams = new Set<RemoteStream<TopicMessage>>()
  return {
    close: () => {
      for (const events of [...streams]) events.stop()
    },
    send: async (request, opts) => {
      const listed = await connection.devicesList(opts)
      if (listed.kind === "error") return listed
      const resolved = resolveDeviceRow(listed.value, request.device)
      if (resolved.kind !== "ok")
        return failure(
          resolved.refusal.code,
          `No single device of this account answers to ${request.device}.`,
          "List this account's devices with omo remote devices, then name one by its id.",
          {
            details: { ...resolved.refusal.details, id: request.device },
          },
        )
      const device = resolved.row.id
      return await connection.member(opts, SEND_MS, true, async () => {
        const answer = await sendApplicationTopicMessage(
          { device, topic: request.topic, body: request.body },
          {
            version: deps.version,
            timers: connection.timers,
            ...(deps.stateDir === undefined ? {} : { stateDir: deps.stateDir }),
          },
        )
        if (answer.kind === "accepted") return ok({ device, topic: request.topic, seq: answer.seq })
        if (answer.kind === "refused") return refusedFailure(answer.code, answer.reason, request.topic)
        return failure(
          "unconfirmed",
          answer.reason,
          "Subscribe to the topic on the target before resending: it may have arrived.",
          {
            uncertain: true,
            details: { topic: request.topic },
          },
        )
      })
    },
    subscribe: async (request) => {
      // The inbox is the device service's: prove a service runs here first, so a missing one answers host_unavailable
      // instead of a subscription that never receives anything.
      const proven = await connection.member(undefined, PROVE_MS, false, async (svc) => ok(await svc.thisDevice()))
      if (proven.kind === "error") return proven
      const stream = streamOf()
      const registered = registerApplicationTopic({
        stateDir: deps.stateDir ?? deviceServiceStateDir(),
        topic: request.topic,
        afterSeq: request.afterSeq ?? 0,
        onMessage: (message) => stream.push(asMessage(message)),
      })
      if (registered.kind === "refused") {
        stream.events.stop()
        return registered.code === "invalid_topic"
          ? refusedFailure("invalid_topic", registered.reason, request.topic)
          : failure(
              "name_conflict",
              registered.reason,
              "Stop the other consumer of this topic on this device, then subscribe again.",
              {
                details: { topic: request.topic, topic_code: registered.code },
              },
            )
      }
      const { registration } = registered
      streams.add(stream.events)
      stream.onStop(() => {
        streams.delete(stream.events)
        void registration.stop()
      })
      return ok({ topic: request.topic, events: stream.events, lastSeq: () => registration.lastSeq() })
    },
  }
}
