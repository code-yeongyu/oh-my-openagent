import { createServer, type Server, type Socket } from "node:net"

import { admitConnectionAuth, consumeAuthLine } from "./fake-host-auth"
import { publishLaunchKey } from "./fake-host-key-root"
import { fakeHostTransport, type FakeHostTransport } from "./fake-host-transport"

/**
 * One generation's listener: it publishes its launch key under the host's key root, admits connections through the
 * transport handshake and the RPC auth gate, frames JSONL lines for the wire, and removes its key record once closed,
 * exactly as an engine host process does over its lifetime.
 */

export interface FakeHostListenerPorts {
  readonly socketPath: string
  readonly keyRoot: string
  readonly transport?: (socketPath: string) => FakeHostTransport
  readonly sockets: Set<Socket>
  readonly onConnectionsChanged: () => void
  readonly onClosed: (socket: Socket) => void
  readonly onLine: (socket: Socket, line: string) => void
  readonly onProven: () => void
}

export interface FakeHostListener {
  /** Publish a prepared Windows generation only after its listener is ready. */
  readonly publish: (() => void) | undefined
  drop(): void
  close(): Promise<void>
}

export async function listenFakeHost(ports: FakeHostListenerPorts): Promise<FakeHostListener> {
  const { socketPath, sockets } = ports
  const transport = (ports.transport ?? ((path) => fakeHostTransport(path, process.platform, true)))(socketPath)
  const launch = publishLaunchKey(ports.keyRoot)
  // Every connection this listener accepted, authenticated or not: on win32 a connection still waiting for its
  // secret is not in `sockets` yet, and closing must end it too or server.close() waits on whatever its client
  // does next (#14906). A Windows connection belongs to this listener before its handshake completes (#9955).
  const accepted = new Set<Socket>()
  const drop = () => {
    for (const socket of [...accepted]) socket.destroy()
  }
  let closing = false
  const server: Server = createServer((socket) => {
    accepted.add(socket)
    socket.on("error", () => undefined)
    socket.on("close", () => {
      accepted.delete(socket)
      sockets.delete(socket)
      ports.onClosed(socket)
      ports.onConnectionsChanged()
    })
    if (closing) {
      socket.destroy()
      return
    }
    transport.authenticate(socket, () => {
      if (closing || socket.destroyed) {
        socket.destroy()
        return
      }
      sockets.add(socket)
      admitConnectionAuth(socket, launch, ports.onProven)
      ports.onConnectionsChanged()
      let buffer = ""
      socket.setEncoding("utf8")
      socket.on("data", (chunk: string) => {
        buffer += chunk
        for (;;) {
          const newline = buffer.indexOf("\n")
          if (newline === -1) break
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (line && !consumeAuthLine(socket, line)) ports.onLine(socket, line)
        }
      })
    })
  })
  await new Promise<void>((resolve, reject) => {
    const refused = (error: Error) => {
      launch.remove()
      reject(error)
    }
    server.once("error", refused)
    server.listen(transport.listenAddress, () => {
      server.off("error", refused)
      resolve()
    })
  })
  let closed: Promise<void> | undefined
  return {
    publish: transport.publish,
    drop,
    close: () =>
      (closed ??= new Promise<void>((resolve) => {
        closing = true
        server.close(() => {
          launch.remove()
          resolve()
        })
        drop()
      })),
  }
}
