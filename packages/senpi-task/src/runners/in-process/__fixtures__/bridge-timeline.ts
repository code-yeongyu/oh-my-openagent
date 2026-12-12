import { Server } from "node:http"

import { loadSenpiBarrel } from "../../../lazy/senpi-barrel"

// #16604: AC1 fails on win32 in roughly 1 of 40 runs with no reproduction yet. This records the
// bridge lifecycle (session events, server close/listening/error) so a failing run's output names
// what closed the bridge. Lines go to stderr as `TIMELINE +<ms> ...`, relative to markIdleStart().

export const TIMELINE_PREFIX = "TIMELINE "

let origin = performance.now()

export function timeline(line: string): void {
  process.stderr.write(`${TIMELINE_PREFIX}+${Math.round(performance.now() - origin)} ${line}\n`)
}

export function markIdleStart(): void {
  origin = performance.now()
  timeline("waitForIdle start")
}

function senpiFrames(stack: string | undefined): string {
  return (stack ?? "")
    .split("\n")
    .slice(2)
    .map((frame) => frame.trim())
    .filter((frame) => frame.includes("senpi"))
    .map((frame) => decodeURIComponent(frame).replace(/\(.*node_modules[\\/]/, "("))
    .slice(0, 12)
    .join(" <- ")
}

function portOf(server: Server): string {
  const address = server.address()
  return address === null || typeof address === "string" ? String(address) : String(address.port)
}

export async function recordBridgeTimeline(): Promise<void> {
  const { ExtensionRunner } = await loadSenpiBarrel()
  const emit = ExtensionRunner.prototype.emit
  ExtensionRunner.prototype.emit = function (
    this: InstanceType<typeof ExtensionRunner>,
    ...args: Parameters<typeof emit>
  ) {
    const event: unknown = args[0]
    const type = typeof event === "object" && event !== null && "type" in event ? String(event.type) : "?"
    if (type.startsWith("session_")) {
      const reason = typeof event === "object" && event !== null && "reason" in event ? String(event.reason) : "-"
      timeline(`extension emit ${type} reason=${reason}`)
    }
    return Reflect.apply(emit, this, args)
  } as typeof emit

  const close = Server.prototype.close
  Server.prototype.close = function (this: Server, ...args: unknown[]) {
    timeline(`server.close() port=${portOf(this)} listening=${this.listening} via ${senpiFrames(new Error().stack)}`)
    return Reflect.apply(close, this, args)
  } as typeof close

  const listen = Server.prototype.listen
  Server.prototype.listen = function (this: Server, ...args: unknown[]) {
    const server = this
    server.once("listening", () => {
      timeline(`server listening port=${portOf(server)}`)
      let last = server.listening
      const poll = setInterval(() => {
        if (server.listening === last) return
        last = server.listening
        timeline(`server.listening -> ${last} port=${portOf(server)}`)
      }, 5)
      poll.unref()
    })
    server.on("close", () => timeline(`server 'close' event port=${portOf(server)}`))
    server.on("error", (error: Error & { code?: string }) =>
      timeline(`server 'error' event code=${error.code ?? "-"} message=${error.message}`),
    )
    return Reflect.apply(listen, this, args)
  } as typeof listen
}
