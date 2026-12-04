import type { JsonValue } from "../device-service-core/src/wire"
import { exitCodeOf, type RemoteFailure } from "../omo-senpi/src/components/remote/index"
import { createDeviceConnection } from "../omo-senpi/src/components/remote/device-connection"
import { createTopics, type TopicMembers, type TopicMessage } from "../omo-senpi/src/components/remote/topics"
import packageJson from "./package.json" with { type: "json" }
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { REMOTE_EXIT, UsageError } from "./remote-exit"
import { accountNotice, connectVerb, localRemoteDependencies, type RemoteCommandDependencies, reportFailure } from "./remote-local"
import { refusalLines } from "./remote-render"
import { readProcessStdin } from "./remote-session-verbs"

// `omo remote topic` (#16192): application topics over this device's service, one person-client call per verb.
// `send <device> <topic> <json|->` sends a JSON body (`-` reads it from stdin); `watch <topic> [--after SEQ]
// [--count N]` prints each message as it arrives until N arrived or the person stops it (Ctrl-C), then the resume seq.

export type TopicArgs =
  | { readonly verb: "send"; readonly device: string; readonly topic: string; readonly body: string; readonly json: boolean }
  | { readonly verb: "watch"; readonly topic: string; readonly after?: number; readonly count?: number; readonly json: boolean }

const USAGE = "usage: omo remote topic send <device> <topic> <json|-> [--json] | omo remote topic watch <topic> [--after SEQ] [--count N] [--json]"

const count = (flag: string, value: string | undefined, min: number): number => {
  const parsed = Number(value)
  if (value === undefined || !Number.isSafeInteger(parsed) || parsed < min)
    throw new UsageError(`omo remote topic: ${flag} takes a whole number of at least ${min}`)
  return parsed
}

export function parseTopic(args: readonly string[]): TopicArgs {
  const [verb, ...rest] = args
  const json = rest.includes("--json")
  const words = rest.filter((arg) => arg !== "--json")
  if (verb === "send") {
    const [device, topic, body, ...extra] = words
    if (device === undefined || topic === undefined || body === undefined || extra.length > 0) throw new UsageError(USAGE)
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
    return { verb, topic, json, ...(after === undefined ? {} : { after }), ...(limit === undefined ? {} : { count: limit }) }
  }
  throw new UsageError(USAGE)
}

function failed(dependencies: RemoteCommandDependencies, failure: RemoteFailure, json: boolean): number {
  if (json) dependencies.output(JSON.stringify(failure))
  for (const line of refusalLines(failure)) dependencies.error(line)
  return exitCodeOf(failure)
}

async function send(topics: TopicMembers, args: Extract<TopicArgs, { verb: "send" }>, dependencies: RemoteCommandDependencies) {
  const text = args.body === "-" ? await (dependencies.readStdin ?? readProcessStdin)() : args.body
  let body: JsonValue
  try {
    body = JSON.parse(text)
  } catch {
    dependencies.error("omo remote topic send: the body is not JSON; quote a JSON value, or pipe it in with -")
    return REMOTE_EXIT.usage
  }
  const sent = await topics.send({ device: args.device, topic: args.topic, body })
  if (sent.kind === "error") return failed(dependencies, sent, args.json)
  if (args.json) dependencies.output(JSON.stringify(sent.value))
  else dependencies.output(escapeForDisplay(`Sent to ${sent.value.device} on ${sent.value.topic} as seq ${sent.value.seq}.`))
  return REMOTE_EXIT.ok
}

const line = (message: TopicMessage): string =>
  escapeForDisplay(`${message.seq} ${new Date(message.atMs).toISOString()} ${JSON.stringify(message.body)}`)

async function watch(topics: TopicMembers, args: Extract<TopicArgs, { verb: "watch" }>, dependencies: RemoteCommandDependencies) {
  const subscribed = await topics.subscribe({ topic: args.topic, ...(args.after === undefined ? {} : { afterSeq: args.after }) })
  if (subscribed.kind === "error") return failed(dependencies, subscribed, args.json)
  const { events, lastSeq } = subscribed.value
  const stop = (): void => events.stop()
  process.once("SIGINT", stop)
  let seen = 0
  try {
    for await (const message of events) {
      dependencies.output(args.json ? JSON.stringify(message) : line(message))
      seen += 1
      if (args.count !== undefined && seen >= args.count) events.stop()
    }
  } finally {
    process.removeListener("SIGINT", stop)
  }
  dependencies.error(`omo remote topic watch: stopped after seq ${lastSeq()}; resume with --after ${lastSeq()}`)
  return REMOTE_EXIT.ok
}

export async function runTopicVerb(dependencies: RemoteCommandDependencies, args: readonly string[]): Promise<number> {
  let parsed: TopicArgs
  try {
    parsed = parseTopic(args)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    dependencies.error(escapeForDisplay(error.message))
    return REMOTE_EXIT.usage
  }
  const signedOut = await accountNotice(dependencies)
  if (signedOut !== undefined) return signedOut
  const service = await connectVerb(dependencies)
  if (typeof service === "number") return service
  service.close()
  const connection = createDeviceConnection({
    version: packageJson.version,
    stateDir: dependencies.stateDir,
    ...(dependencies.timers === undefined ? {} : { timers: dependencies.timers }),
  })
  const topics = createTopics(connection, { version: packageJson.version, stateDir: dependencies.stateDir })
  try {
    return parsed.verb === "send" ? await send(topics, parsed, dependencies) : await watch(topics, parsed, dependencies)
  } catch (error) {
    return reportFailure(dependencies, error)
  } finally {
    topics.close()
    connection.close()
  }
}

/**
 * `omo remote topic ...` from a launcher (`args` starts at `remote`). The launchers route it here rather than through
 * remote-entry.ts, which the sign-in runtime shares, so no topic code reaches that runtime.
 */
export async function runRemoteTopicCommand(args: readonly string[], packageRoot?: string): Promise<void> {
  process.exitCode = await runTopicVerb(localRemoteDependencies(packageRoot), args.slice(2))
}
