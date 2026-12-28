import { afterEach, describe, expect, test } from "bun:test"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createConnection, createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import { guardSecrets } from "./credential-store-test-guard"
import { createDeviceServiceGuard } from "./device-service-test-guard"
import { credentialStoreGuard, deviceServiceGuard, guardedStateDir } from "./real-account-test-guard.preload"

// Security contract: no test process dials this machine's own device service (the one serving the developer's sign-in).

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const realDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omo-guarded-service-"))
  dirs.push(dir)
  return dir
}

describe("credential store test guard", () => {
  test("#given the real OS store (not marked injected) #when a test reads it #then the call is refused, never reaches it, and is recorded", async () => {
    const reached: string[] = []
    const real = { get: async () => reached.push("get") }
    const guarded = guardSecrets(real)

    await expect(Reflect.get(Object(guarded.secrets), "get")({ service: "omo", name: "session" })).rejects.toThrow(
      /real OS credential store/,
    )
    expect(reached).toEqual([])
    expect(guarded.takeViolations()).toHaveLength(1)
  })

  test("#given a store marked injected (a fake) #when guarded #then it is used as it is", () => {
    const fake = { get: async () => null, [Symbol.for("omo.test.injectedSecrets")]: true }
    expect(guardSecrets(fake).secrets).toBe(fake)
  })

  test("#given this process's preload #when the test reads Bun.secrets #then no violation is recorded (the store is a fake)", async () => {
    await Bun.secrets.get({ service: "omo-guard-probe", name: "probe" })
    expect(credentialStoreGuard.takeViolations()).toEqual([])
  })
})

describe("device-service test guard routes", () => {
  test.skipIf(process.platform === "win32")(
    "a link outside the guarded directory cannot dial its listening socket",
    async () => {
      const dir = realDir()
      const socket = join(dir, "s")
      const server = createServer()
      await new Promise<void>((resolve, reject) => server.once("error", reject).listen(socket, resolve))
      try {
        const link = join(realDir(), "link")
        symlinkSync(socket, link)
        const guard = createDeviceServiceGuard(dir)
        expect(() => guard.check([{ path: link }])).toThrow(/real device service/)
        expect(guard.takeViolations()).toHaveLength(1)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    },
  )

  test("#given a symlink to the guarded dir #when a test dials the socket through it #then it is refused", () => {
    const dir = realDir()
    const link = join(realDir(), "link")
    symlinkSync(dir, link)
    const guard = createDeviceServiceGuard(dir)

    expect(() => guard.check([{ path: join(link, "service.sock") }])).toThrow(/real device service/)
    expect(guard.takeViolations()).toHaveLength(1)
  })

  test("#given this process's preload #when Bun.connect or fetch's unix option names the machine's own socket #then each is refused before connecting", () => {
    const socket = join(guardedStateDir, "service.sock")

    expect(() => Bun.connect({ unix: socket, socket: { data() {} } })).toThrow(/real device service/)
    expect(() => fetch("http://localhost/", { unix: socket })).toThrow(/real device service/)
    expect(deviceServiceGuard.takeViolations()).toHaveLength(2)
  })
})

// Platform contract (#15584): on win32 an AF_UNIX socket file exists but lstat refuses it with EACCES. The guard
// resolves it through its directory: a fake outside the state dir is allowed, the state dir is still refused by every
// route to it, and no other lstat failure (nor EACCES on another platform) is swallowed.
describe("device-service test guard over a socket file lstat refuses", () => {
  const refusal = (code: string) => (path: string) => {
    if (path.endsWith(".sock")) throw Object.assign(new Error(`${code}: lstat '${path}'`), { code, syscall: "lstat" })
    return lstatSync(path)
  }
  // An 8.3 short name is a distinct spelling of the long directory that only realpath expands.
  const withShortName = (short: string, long: string) => {
    const expand = (path: string) =>
      path === short || path.startsWith(short + sep) ? long + path.slice(short.length) : path
    return {
      existsSync: (path: string) => existsSync(expand(path)),
      realpathSync: (path: string) => realpathSync(expand(path)),
    }
  }
  const world = () => {
    const base = realDir()
    const state = join(base, "device-service-state")
    mkdirSync(state)
    writeFileSync(join(state, "service.sock"), "")
    const fakeDir = realDir()
    const fake = join(fakeDir, "t-0123456789abcdef.sock")
    writeFileSync(fake, "")
    const linked = join(realDir(), "linked-state")
    symlinkSync(state, linked)
    const short = join(base, "DEVICE~1")
    return { state, fake, linked, short }
  }

  test("#given win32 EACCES on socket files #when a fake outside the state dir and every route into the state dir are checked #then only the state dir is refused", () => {
    const { state, fake, linked, short } = world()
    const guard = createDeviceServiceGuard(state, {
      platform: "win32",
      lstatSync: refusal("EACCES"),
      ...withShortName(short, state),
    })

    expect(() => guard.check([{ path: fake }])).not.toThrow()
    for (const route of [join(state, "service.sock"), join(linked, "service.sock"), join(short, "service.sock")])
      expect(() => guard.check([{ path: route }])).toThrow(/real device service/)
    expect(guard.takeViolations()).toHaveLength(3)
  })

  test.each([
    ["another lstat error on win32", "win32", "EPERM"],
    ["EACCES on linux", "linux", "EACCES"],
  ] as const)(
    "#given %s #when a socket path is checked #then the lstat error is thrown, not read as a socket",
    (_, platform, code) => {
      const { state, fake } = world()
      const guard = createDeviceServiceGuard(state, { platform, lstatSync: refusal(code) })

      expect(() => guard.check([{ path: fake }])).toThrow(new RegExp(`^${code}:`))
      expect(() => guard.check([{ path: join(state, "service.sock") }])).toThrow(new RegExp(`^${code}:`))
      expect(guard.takeViolations()).toEqual([])
    },
  )
})

describe("device-service test guard", () => {
  test("#given this process's preload #when a test dials the machine's own service socket #then the connect throws and the violation is recorded", () => {
    expect(() => createConnection({ path: join(guardedStateDir, "service.sock") })).toThrow(/real device service/)
    expect(deviceServiceGuard.takeViolations()).toHaveLength(1)
  })

  test.each([
    ["a socket path in the guarded dir", (dir: string) => [join(dir, "service.sock")], true],
    ["socket options naming the guarded dir", (dir: string) => [{ path: join(dir, "service.sock") }], true],
    ["the guarded service's loopback port", (_: string) => [{ port: 41_234, host: "127.0.0.1" }], true],
    ["a fake's socket under tmpdir", (_: string) => [{ path: join(tmpdir(), "omo-fake", "service.sock") }], false],
    ["another loopback port", (_: string) => [{ port: 41_235, host: "127.0.0.1" }], false],
    // #15547: a Windows named pipe is never realpath'd (that throws on win32) and never sits in the guarded dir.
    ["a Windows named pipe", (_: string) => [{ path: "\\\\.\\pipe\\omo-fake-service" }], false],
    ["a Windows named pipe in slash form", (_: string) => ["//./pipe/omo-fake-service"], false],
  ] as const)("#given %s #when checked #then it is refused only if it is the guarded service", (_, args, refused) => {
    const dir = realDir()
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "endpoint.json"), JSON.stringify({ port: 41_234 }))
    const guard = createDeviceServiceGuard(dir)

    const check = () => guard.check(args(dir))

    if (refused) expect(check).toThrow(/real device service/)
    else expect(check).not.toThrow()
    expect(guard.takeViolations()).toHaveLength(refused ? 1 : 0)
  })
})
