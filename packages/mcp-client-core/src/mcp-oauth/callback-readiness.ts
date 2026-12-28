import { createConnection } from "node:net"
import { setTimeout as setNativeTimeout } from "node:timers"

const STARTUP_TIMEOUT_MS = 2_000
const STARTUP_PROBE_TIMEOUT_MS = 250
const STARTUP_RETRY_MS = 25
const READINESS_PROBE_PATH = "/__omo_oauth_startup_probe__"

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setNativeTimeout(() => resolve(), ms)
  })
}

function probeServerAcceptingHttpRequests(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let receivedResponse = false

    const finish = (ready: boolean, destroySocket: boolean): void => {
      if (settled) {
        return
      }
      settled = true
      if (destroySocket) {
        socket.destroy()
      }
      resolve(ready)
    }

    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(`GET ${READINESS_PROBE_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`)
    })
    socket.once("data", () => {
      receivedResponse = true
    })
    socket.once("end", () => {
      finish(receivedResponse, false)
    })
    socket.once("close", () => {
      finish(receivedResponse, false)
    })

    socket.setTimeout(STARTUP_PROBE_TIMEOUT_MS, () => {
      finish(false, true)
    })
    socket.once("error", () => {
      finish(false, true)
    })
  })
}

export async function waitForServerAcceptingHttpRequests(port: number): Promise<void> {
  const startedAt = Date.now()

  while (Date.now() - startedAt <= STARTUP_TIMEOUT_MS) {
    if (await probeServerAcceptingHttpRequests(port)) {
      return
    }
    await delay(STARTUP_RETRY_MS)
  }

  throw new Error(`OAuth callback server did not accept HTTP requests on port ${port}`)
}
