import type { Timers } from "@oh-my-opencode/device-service-core/device-service"
import type { JsonValue } from "../../../../../device-service-core/src/wire"
import type { TopicMessage, TopicSubscription } from "../topics/core"
import type { UnexpectedPort } from "../unexpected-port"
import { type RuntimeFileExports, type RuntimeFileLoaders, runtimeFileAccess } from "./runtime-file"
import type { CallOptions, OmoFailure, OmoStream, OmoStreamEvent } from "../contract"
import type { TopicSent, TopicSubscriptionEnded } from "../contract/results/account"
import { noDeviceServiceHome } from "../device-service"
import { remoteFailure } from "./remote-failures"
import { stoppedBy, waitSignal } from "./wait-signal"

// #16192: the root's application-topic calls. Their core (the remote module's topic core on a device-service connection
// of its own) is the topics runtime file, loaded on the first call, so the root keeps only these calls. The root's
// boundary has already refused every principal but a person or a script (security design 4.2): the OS user a local
// app, service or CLI runs as.

type Topics = ReturnType<RuntimeFileExports["topics"]["personTopics"]>
type Event = OmoStreamEvent<TopicMessage, TopicSubscriptionEnded>
type SendInput = { readonly device: string; readonly topic: string; readonly body: unknown }
type SubscribeInput = { readonly topic: string; readonly afterSeq?: number }

const isFailure = (value: object): value is OmoFailure => Reflect.get(value, "kind") === "error"

// After close() the shipped account calls answer this; the topic calls follow them (access.ts).
const CLOSED: OmoFailure["error"] = {
  code: "internal_error",
  message: "this SDK instance is closed",
  next_action: "create a new one with createOmoSdk",
}

function noHome(): OmoFailure["error"] {
  const answer = noDeviceServiceHome()
  if (answer.kind === "ok") return answer.value
  return answer.error
}

export type DeviceServiceTopics = {
  readonly send: (
    input: SendInput,
    options?: CallOptions,
  ) => Promise<{ readonly kind: "ok"; readonly value: TopicSent } | OmoFailure>
  readonly subscribe: (input: SubscribeInput, options?: CallOptions) => OmoStream<TopicMessage, TopicSubscriptionEnded>
  readonly close: () => void
}

export function deviceServiceTopics(options: {
  readonly stateDir: () => string | undefined
  readonly version: string
  /** The root's remoteTimers port: the clock the topic calls' deadlines and connection run on (a test's virtual clock). */
  readonly timers?: Timers
  readonly loadTopicsRuntime?: RuntimeFileLoaders["loadTopicsRuntime"]
  readonly onUnexpected?: UnexpectedPort
}): DeviceServiceTopics {
  const [load] = runtimeFileAccess(
    "topics",
    "topics",
    options.loadTopicsRuntime ?? (() => import("#omo-sdk-topics-runtime")),
    (file) =>
      typeof file.personTopics === "function"
        ? { personTopics: file.personTopics as RuntimeFileExports["topics"]["personTopics"] }
        : "it has no personTopics function",
    options.onUnexpected,
  )
  let topics: Topics | undefined
  let closed = false
  const open = async (stateDir: string): Promise<Topics | OmoFailure> => {
    if (closed) return { kind: "error", error: CLOSED }
    if (topics !== undefined) return topics
    const loaded = await load()
    if (isFailure(loaded)) return loaded
    if (closed) return { kind: "error", error: CLOSED }
    topics ??= loaded.personTopics({
      version: options.version,
      stateDir,
      ...(options.timers === undefined ? {} : { timers: options.timers }),
    })
    return topics
  }
  return {
    send: async (input, callOptions = {}) => {
      const stateDir = options.stateDir()
      if (stateDir === undefined) return { kind: "error", error: noHome() }
      const opened = await open(stateDir)
      if (isFailure(opened)) return opened
      const signal = waitSignal(callOptions, options.timers)
      // The input schema takes any JSON value; one round trip hands the core plain JSON whatever the caller passed.
      const body: JsonValue = JSON.parse(JSON.stringify(input.body ?? null))
      const sent = await opened.members.send(
        { device: input.device, topic: input.topic, body },
        signal === undefined ? {} : { signal },
      )
      if (sent.kind === "ok") return sent
      return signal?.aborted === true ? stoppedBy(signal) : remoteFailure(sent)
    },
    subscribe: (input, callOptions = {}) => {
      let subscription: TopicSubscription | undefined
      let stopped = false
      return {
        stop: () => {
          stopped = true
          subscription?.events.stop()
        },
        async *[Symbol.asyncIterator](): AsyncGenerator<Event> {
          const stateDir = options.stateDir()
          if (stateDir === undefined) return yield { kind: "end", failure: noHome() }
          const opened = await open(stateDir)
          if (isFailure(opened)) return yield { kind: "end", failure: opened.error }
          const answer = await opened.members.subscribe({
            topic: input.topic,
            ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
          })
          if (answer.kind === "error") return yield { kind: "end", failure: remoteFailure(answer).error }
          const current = answer.value
          subscription = current
          const signal = waitSignal(callOptions, options.timers)
          const onAbort = (): void => current.events.stop()
          signal?.addEventListener("abort", onAbort, { once: true })
          if (stopped || signal?.aborted === true) current.events.stop()
          try {
            for await (const message of current.events) yield { kind: "event", event: message }
          } finally {
            signal?.removeEventListener("abort", onAbort)
            current.events.stop()
          }
          if (stopped) return yield { kind: "end", cancelled: true }
          // The caller's own signal is how a subscription is meant to end: it answers its resume point. A passed
          // deadline_ms is still a timeout.
          const ended = signal?.aborted === true ? stoppedBy(signal).error : undefined
          if (ended?.code === "timeout") return yield { kind: "end", failure: ended }
          yield { kind: "end", outcome: { topic: current.topic, lastSeq: current.lastSeq() } }
        },
      }
    },
    close: () => {
      closed = true
      topics?.close()
    },
  }
}
