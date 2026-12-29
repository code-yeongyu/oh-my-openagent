import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  type DeviceService,
  deviceServiceEndpointPath,
  readDeviceServiceDevices,
  readDeviceServiceStatus,
} from "../src/index.ts"

const withStateDir = async (endpoint: boolean, use: (stateDir: string) => Promise<void>): Promise<void> => {
  const stateDir = mkdtempSync(join(tmpdir(), "omo-read-status-"))
  try {
    if (endpoint) {
      const path = deviceServiceEndpointPath(stateDir)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, "{}")
    }
    await use(stateDir)
  } finally {
    rmSync(stateDir, { recursive: true, force: true })
  }
}

test("#given a state dir with no endpoint file #when the status is read #then it answers not_running without connecting", async () => {
  await withStateDir(false, async (stateDir) => {
    let connects = 0
    const connect = async (): Promise<DeviceService> => {
      connects++
      throw new Error("must not connect")
    }
    expect(await readDeviceServiceStatus({ stateDir, version: "0.0.0-test", connect })).toBe("not_running")
    expect(connects).toBe(0)
  })
})

test("#given a pre-aborted signal #when the status is read #then it answers no_answer without connecting", async () => {
  await withStateDir(true, async (stateDir) => {
    let connects = 0
    const connect = async (): Promise<DeviceService> => {
      connects++
      throw new Error("must not connect")
    }
    const signal = AbortSignal.abort()
    expect(await readDeviceServiceStatus({ stateDir, version: "0.0.0-test", signal, connect })).toBe("no_answer")
    expect(connects).toBe(0)
  })
})

test("#given a connection that opens after the caller aborts #when the status is read #then no_answer and the late connection is closed", async () => {
  await withStateDir(true, async (stateDir) => {
    const controller = new AbortController()
    const late = Promise.withResolvers<DeviceService>()
    const closed = Promise.withResolvers<undefined>()
    const service = { close: () => closed.resolve(undefined) } as unknown as DeviceService
    const answer = readDeviceServiceStatus({
      stateDir,
      version: "0.0.0-test",
      signal: controller.signal,
      connect: () => late.promise,
    })
    controller.abort()
    expect(await answer).toBe("no_answer")
    late.resolve(service)
    await closed.promise
  })
})

test("#given a running service #when its devices are read #then each row answers its id and online state and the connection is closed", async () => {
  await withStateDir(true, async (stateDir) => {
    let closed = 0
    const service = {
      devices: async () => [
        { device: "dev-a", label: "device-a", kind: "cli", platform: "linux", last_seen_ms: 1, online: true },
        { device: "dev-b", label: "device-b", kind: "cli", platform: "macos", last_seen_ms: null, online: false },
      ],
      close: () => {
        closed++
      },
    } as unknown as DeviceService
    expect(await readDeviceServiceDevices({ stateDir, version: "0.0.0-test", connect: async () => service })).toEqual([
      { id: "dev-a", online: true },
      { id: "dev-b", online: false },
    ])
    expect(closed).toBe(1)
  })
})

// #16582 F6: a caller keeps one signal across many reads, so each read's abort listener on it must leave once the read
// is answered; a listener left behind holds the read's answer for as long as the caller keeps the signal.
test("#given one caller signal kept across reads #when 200 status reads answer #then the signal holds no listener of theirs", async () => {
  await withStateDir(true, async (stateDir) => {
    const caller = new AbortController()
    const signal = caller.signal
    let listening = 0
    const add = signal.addEventListener.bind(signal)
    const remove = signal.removeEventListener.bind(signal)
    signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
      listening += 1
      add(...args)
    }) as AbortSignal["addEventListener"]
    signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
      listening -= 1
      remove(...args)
    }) as AbortSignal["removeEventListener"]
    const service = {
      status: async () => ({ payload: new Uint8Array(16_384) }),
      close: () => undefined,
    } as unknown as DeviceService
    for (let i = 0; i < 200; i++)
      await readDeviceServiceStatus({ stateDir, version: "0.0.0-test", signal, connect: async () => service })
    expect(listening).toBe(0)
  })
})
