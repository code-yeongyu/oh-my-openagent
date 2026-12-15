import { randomBytes } from "node:crypto"
import { connectLocalBackground } from "../background-transport.ts"
import { connectLocalApi, type ConnectOptions, type LocalApiClient } from "../local-api/client.ts"
import { LocalApiError } from "../local-api/errors.ts"
import type { JsonObject, JsonValue, LocalEvent } from "../local-api/protocol.ts"
import { deviceServiceStateDir } from "../state-dir.ts"
import { realTimers, type Timers } from "../timers.ts"
import { isApplicationTopic } from "./inbox.ts"

// #16192: one application topic message is the device service's own mesh.message op {topic, body} in a machine.batch on
// the local API connection; the target's service appends it to that topic's inbox and answers {accepted, seq, inboxPath}.

const RESULT_WAIT_MS = 120_000

export type ApplicationTopicPort = Pick<LocalApiClient, "request" | "onEvent" | "close" | "closed">

export type SendApplicationTopicResult =
  | { readonly kind: "accepted"; readonly seq: number; readonly inboxPath: string }
  /** Nothing was appended: the topic, the service or the target device refused it. */
  | { readonly kind: "refused"; readonly code: string; readonly reason: string }
  /** It may have been appended; a resend can duplicate it. */
  | { readonly kind: "uncertain"; readonly reason: string }

export type SendApplicationTopicOptions = {
  /** The version of this omo build, reported to the service in its hello. */
  readonly version: string
  readonly stateDir?: string
  readonly timers?: Timers
  /** Test seam: the local API connection (the vendored v1 client over the background transport by default). */
  readonly connect?: (options: ConnectOptions) => Promise<ApplicationTopicPort>
}

const isRecord = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function resultOf(response: JsonObject): SendApplicationTopicResult {
  const answer = response["response"]
  if (response["state"] === "applied" && isRecord(answer)) {
    const { accepted, seq, inboxPath } = answer
    if (accepted === true && typeof seq === "number" && Number.isSafeInteger(seq) && typeof inboxPath === "string")
      return { kind: "accepted", seq, inboxPath }
    return { kind: "uncertain", reason: "the target answered mesh.message with a result this client cannot read" }
  }
  const error = response["error"]
  const code = isRecord(error) && typeof error["code"] === "string" ? error["code"] : "unknown"
  const reason =
    isRecord(error) && typeof error["message"] === "string"
      ? error["message"]
      : `the op ended ${String(response["state"])}`
  if (response["state"] === "refused" && !(isRecord(error) && error["uncertain"] === true))
    return { kind: "refused", code, reason }
  return { kind: "uncertain", reason: `${code}: ${reason}` }
}

function awaitResult(
  port: ApplicationTopicPort,
  opId: string,
  timers: Timers,
): {
  readonly result: Promise<SendApplicationTopicResult>
  readonly cancel: () => void
} {
  let cancel = (): void => {}
  const result = new Promise<SendApplicationTopicResult>((resolve) => {
    const done = (answer: SendApplicationTopicResult): void => {
      cancel()
      resolve(answer)
    }
    const stop = port.onEvent((event: LocalEvent) => {
      if (event.kind !== "machine.op_result" || event.op_id !== opId) return
      done(
        "response" in event ? resultOf(event.response) : { kind: "uncertain", reason: "the result arrived as a blob" },
      )
    })
    const stopTimer = timers.after(RESULT_WAIT_MS, () =>
      done({ kind: "uncertain", reason: `no result within ${RESULT_WAIT_MS} ms` }),
    )
    cancel = () => {
      stop()
      stopTimer()
    }
    void port.closed.then(() => done({ kind: "uncertain", reason: "the connection closed before the result" }))
  })
  return { result, cancel: () => cancel() }
}

export async function sendApplicationTopicMessage(
  message: { readonly device: string; readonly topic: string; readonly body: JsonValue },
  options: SendApplicationTopicOptions,
): Promise<SendApplicationTopicResult> {
  if (!isApplicationTopic(message.topic))
    return {
      kind: "refused",
      code: "invalid_topic",
      reason: `the device service refuses the topic name ${JSON.stringify(message.topic)}`,
    }
  const stateDir = options.stateDir ?? deviceServiceStateDir()
  let port: ApplicationTopicPort
  try {
    port = await (options.connect ?? connectLocalApi)({
      stateDir,
      client: { name: "omo", version: options.version },
      transport: () => connectLocalBackground(stateDir),
    })
  } catch (error) {
    if (error instanceof LocalApiError) return { kind: "refused", code: error.code, reason: error.message }
    throw error
  }
  const opId = randomBytes(16).toString("base64url")
  const pending = awaitResult(port, opId, options.timers ?? realTimers)
  try {
    await port.request("machine.batch", {
      device: message.device,
      ops: [{ op_id: opId, op: "mesh.message", args: { topic: message.topic, body: message.body } }],
    })
    return await pending.result
  } catch (error) {
    pending.cancel()
    if (!(error instanceof LocalApiError)) throw error
    if (error.code === "request_timeout") return { kind: "uncertain", reason: error.message }
    return { kind: "refused", code: error.code, reason: error.message }
  } finally {
    port.close()
  }
}
