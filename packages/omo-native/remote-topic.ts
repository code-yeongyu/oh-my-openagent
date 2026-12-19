import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { REMOTE_EXIT, UsageError } from "./remote-exit"

// `omo remote topic` (#16192): one call of the omo SDK's deviceService.topics rows per verb, as `omo remote endpoints`
// runs on deviceService.endpoints. `send <device> <topic> <json|->` sends a JSON body (`-` reads it from stdin); `watch
// <topic> [--after SEQ] [--count N]` prints each message as it arrives until N arrived or the person stops it (Ctrl-C),
// then the seq to resume after. The SDK's boundary decides who may call them: a person's terminal, never an agent session.

/** What the verb writes to and reads from; a launcher passes this process's stdio. */
export type TopicDependencies = {
  readonly output: (line: string) => void
  readonly error: (line: string) => void
  /** The body of `send ... -`; this process's stdin by default. */
  readonly readStdin?: () => Promise<string>
  /** The SDK root's environment; this process's by default (a test names its own device-service state dir). */
  readonly env?: Readonly<Record<string, string | undefined>>
}

export type TopicArgs =
  | {
      readonly verb: "send"
      readonly device: string
      readonly topic: string
      readonly body: string
      readonly json: boolean
    }
  | {
      readonly verb: "watch"
      readonly topic: string
      readonly after?: number
      readonly count?: number
      readonly json: boolean
    }

const USAGE =
  "usage: omo remote topic send <device> <topic> <json|-> [--json] | omo remote topic watch <topic> [--after SEQ] [--count N] [--json]"

const count = (flag: string, value: string | undefined, min: number): number => {
  const parsed = Number(value)
  if (value === undefined || !Number.isSafeInteger(parsed) || parsed < min)
    throw new UsageError(`omo remote topic: ${flag} takes a whole number of at least ${min}`)
  return parsed
}

function parseTopic(args: readonly string[]): TopicArgs {
  const [verb, ...rest] = args
  const json = rest.includes("--json")
  const words = rest.filter((arg) => arg !== "--json")
  if (verb === "send") {
    const [device, topic, body, ...extra] = words
    if (device === undefined || topic === undefined || body === undefined || extra.length > 0)
      throw new UsageError(USAGE)
    return { verb, device, topic, body, json }
  }
  if (verb === "watch") {
    const [topic, ...flags] = words
    if (topic === undefined || topic.startsWith("--")) throw new UsageError(USAGE)
    let after: number | undefined
    let limit: number | undefined
    for (let index = 0; index < flags.length; index += 2) {
      const flag = flags[index]
      if (flag === "--after") after = count(flag, flags[index + 1], 0)
      else if (flag === "--count") limit = count(flag, flags[index + 1], 1)
      else throw new UsageError(`omo remote topic watch: unknown argument ${flag}`)
    }
    return {
      verb,
      topic,
      json,
      ...(after === undefined ? {} : { after }),
      ...(limit === undefined ? {} : { count: limit }),
    }
  }
  throw new UsageError(USAGE)
}

async function processStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString("utf8")
}

type SdkFailure = { readonly code: string; readonly message: string; readonly next_action: string }

const exitFor = (error: SdkFailure): number =>
  error.code === "invalid_arguments"
    ? REMOTE_EXIT.usage
    : error.code === "device_service_unavailable" || error.code === "device_unavailable"
      ? REMOTE_EXIT.unavailable
      : REMOTE_EXIT.failed

function failed(dependencies: TopicDependencies, error: SdkFailure, json: boolean): number {
  if (json) dependencies.output(JSON.stringify({ kind: "error", error }))
  else {
    dependencies.error(escapeForDisplay(`${error.code}: ${error.message}`))
    dependencies.error(escapeForDisplay(error.next_action))
  }
  return exitFor(error)
}

export async function runTopicVerb(dependencies: TopicDependencies, args: readonly string[]): Promise<number> {
  let parsed: TopicArgs
  try {
    parsed = parseTopic(args)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    dependencies.error(escapeForDisplay(error.message))
    return REMOTE_EXIT.usage
  }
  let body: unknown
  if (parsed.verb === "send") {
    const text = parsed.body === "-" ? await (dependencies.readStdin ?? processStdin)() : parsed.body
    try {
      body = JSON.parse(text)
    } catch {
      dependencies.error("omo remote topic send: the body is not JSON; quote a JSON value, or pipe it in with -")
      return REMOTE_EXIT.usage
    }
  }
  const { createOmoSdk } = await import("./sdk.ts")
  const sdk = createOmoSdk(dependencies.env === undefined ? {} : { env: dependencies.env })
  try {
    if (parsed.verb === "send") {
      const sent = await sdk.deviceService.topics.send({ device: parsed.device, topic: parsed.topic, body })
      if (sent.kind === "error") return failed(dependencies, sent.error, parsed.json)
      if (parsed.json) dependencies.output(JSON.stringify(sent.value))
      else
        dependencies.output(
          escapeForDisplay(`Sent to ${sent.value.device} on ${sent.value.topic} as seq ${sent.value.seq}.`),
        )
      return REMOTE_EXIT.ok
    }
    const stream = sdk.deviceService.topics.subscribe({
      topic: parsed.topic,
      ...(parsed.after === undefined ? {} : { afterSeq: parsed.after }),
    })
    const stop = (): void => stream.stop()
    process.once("SIGINT", stop)
    let seen = 0
    let lastSeq = parsed.after ?? 0
    try {
      for await (const event of stream) {
        if (event.kind === "event") {
          const message = event.event
          dependencies.output(
            parsed.json
              ? JSON.stringify(message)
              : escapeForDisplay(
                  `${message.seq} ${new Date(message.atMs).toISOString()} ${JSON.stringify(message.body)}`,
                ),
          )
          lastSeq = message.seq
          seen += 1
          if (parsed.count !== undefined && seen >= parsed.count) stream.stop()
          continue
        }
        if ("failure" in event) return failed(dependencies, event.failure, parsed.json)
      }
    } finally {
      process.removeListener("SIGINT", stop)
    }
    dependencies.error(`omo remote topic watch: stopped after seq ${lastSeq}; resume with --after ${lastSeq}`)
    return REMOTE_EXIT.ok
  } finally {
    sdk.close()
  }
}

/**
 * `omo remote topic ...` from a launcher (`args` starts at `remote`). The launchers route it here rather than through
 * remote-entry.ts, which the sign-in runtime shares, so no topic code reaches that runtime.
 */
export async function runRemoteTopicCommand(args: readonly string[]): Promise<void> {
  process.exitCode = await runTopicVerb(
    {
      output: (line) => process.stdout.write(`${line}\n`),
      error: (line) => process.stderr.write(`${line}\n`),
    },
    args.slice(2),
  )
}
