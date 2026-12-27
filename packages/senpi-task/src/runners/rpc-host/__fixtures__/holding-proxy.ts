import { mkdtempSync, rmSync } from "node:fs"
import { connect, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * A JSONL relay between the runner's clients and a REAL senpi host socket. Every connection a client
 * dials is paired with its own upstream connection, so the host sees exactly the clients it would see
 * without the relay, launch-key challenge included. The relay adds the two controls a recovery test
 * needs and the host cannot offer: holding the host's replies to one command type, and dropping every
 * connection at once while the host keeps its retained sessions.
 */
export interface HoldingProxy {
  readonly socketPath: string
  commandCount(type: string): number
  nextCommand(type: string): Promise<void>
  /** Resolves once the host has answered a held `type` command and the proxy is holding that reply. */
  nextHeldReply(type: string): Promise<void>
  /** Hold the host's replies to `type` until the returned release runs; release delivers them in order. */
  holdReplies(type: string): () => void
  /** Keep the next `type` command from reaching the host until the returned release runs. */
  holdNextCommand(type: string): () => void
  /** Resolves once the host's next reply to `type` has been passed on to its client. */
  nextReply(type: string): Promise<void>
  cut(): void
  stop(): Promise<void>
}

type Pair = { readonly client: Socket; readonly upstream: Socket; readonly pending: Map<unknown, string> }

function lines(onLine: (line: string) => void): (chunk: Buffer) => void {
  let buffered = ""
  return (chunk) => {
    buffered += chunk.toString("utf8")
    let end = buffered.indexOf("\n")
    while (end !== -1) {
      onLine(buffered.slice(0, end))
      buffered = buffered.slice(end + 1)
      end = buffered.indexOf("\n")
    }
  }
}

function parsed(line: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === "object" && value !== null ? (value as Readonly<Record<string, unknown>>) : undefined
  } catch {
    return undefined
  }
}

export async function startHoldingProxy(hostSocket: string): Promise<HoldingProxy> {
  const dir = mkdtempSync(join(tmpdir(), "hp-"))
  const socketPath = join(dir, "p.sock")
  const pairs = new Set<Pair>()
  const counts = new Map<string, number>()
  const waiters = new Map<string, (() => void)[]>()
  const heldWaiters = new Map<string, (() => void)[]>()
  const replyWaiters = new Map<string, (() => void)[]>()
  const commandGates = new Map<string, Promise<void>>()
  const held = new Map<string, { client: Socket; line: string }[]>()

  const sawCommand = (type: string): void => {
    counts.set(type, (counts.get(type) ?? 0) + 1)
    for (const wake of waiters.get(type)?.splice(0) ?? []) wake()
  }

  const server = createServer((client) => {
    const upstream = connect(hostSocket)
    const pair: Pair = { client, upstream, pending: new Map() }
    pairs.add(pair)
    const close = (): void => {
      pairs.delete(pair)
      client.destroy()
      upstream.destroy()
    }
    let gates: Promise<void>[] = []
    const recordCommands = lines((line) => {
      const command = parsed(line)
      if (typeof command?.["type"] !== "string") return
      if (command["id"] !== undefined) pair.pending.set(command["id"], command["type"])
      sawCommand(command["type"])
      const gate = commandGates.get(command["type"])
      if (gate !== undefined) gates.push(gate)
      commandGates.delete(command["type"])
    })
    client.on("data", (chunk: Buffer) => {
      gates = []
      recordCommands(chunk)
      if (gates.length === 0) upstream.write(chunk)
      else
        void Promise.all(gates).then(() => {
          if (!upstream.destroyed) upstream.write(chunk)
        })
    })
    upstream.on(
      "data",
      lines((line) => {
        const reply = parsed(line)
        const type = reply?.["id"] === undefined ? undefined : pair.pending.get(reply["id"])
        const holding = type === undefined ? undefined : held.get(type)
        if (holding !== undefined) {
          holding.push({ client, line })
          if (type !== undefined) for (const wake of heldWaiters.get(type)?.splice(0) ?? []) wake()
        } else if (!client.destroyed) {
          client.write(`${line}\n`)
          if (type !== undefined) for (const wake of replyWaiters.get(type)?.splice(0) ?? []) wake()
        }
      }),
    )
    client.on("close", close)
    upstream.on("close", close)
    client.on("error", close)
    upstream.on("error", close)
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))

  return {
    socketPath,
    commandCount: (type) => counts.get(type) ?? 0,
    nextCommand: (type) => {
      const { promise, resolve } = Promise.withResolvers<void>()
      waiters.set(type, [...(waiters.get(type) ?? []), resolve])
      return promise
    },
    nextHeldReply: (type) => {
      if ((held.get(type)?.length ?? 0) > 0) return Promise.resolve()
      const { promise, resolve } = Promise.withResolvers<void>()
      heldWaiters.set(type, [...(heldWaiters.get(type) ?? []), resolve])
      return promise
    },
    holdReplies: (type) => {
      const queue: { client: Socket; line: string }[] = []
      held.set(type, queue)
      return () => {
        held.delete(type)
        for (const { client, line } of queue.splice(0)) if (!client.destroyed) client.write(`${line}\n`)
      }
    },
    holdNextCommand: (type) => {
      const { promise, resolve } = Promise.withResolvers<void>()
      commandGates.set(type, promise)
      return resolve
    },
    nextReply: (type) => {
      const { promise, resolve } = Promise.withResolvers<void>()
      replyWaiters.set(type, [...(replyWaiters.get(type) ?? []), resolve])
      return promise
    },
    cut: () => {
      for (const pair of [...pairs]) {
        pair.client.destroy()
        pair.upstream.destroy()
      }
    },
    stop: async () => {
      for (const pair of [...pairs]) {
        pair.client.destroy()
        pair.upstream.destroy()
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
