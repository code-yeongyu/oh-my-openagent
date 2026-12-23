import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  computerEngineFiles,
  computerEnginePayloadDir,
  unpackComputerEngine,
} from "@oh-my-opencode/omo-computer-engine"

import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { executableHeader } from "../../../../omo-computer-engine/test/executable-header"
import { findEngine } from "./engine-command"
import { startEngine } from "./engine-launch"
import { ALLOWING_HOST, noConsentFile } from "./eval-binding.test-support"
import { createComputerEvalRuntime } from "./eval-engine"

const HOST = "darwin-arm64"
const VERSION = "5.1.200"
const ASSET = "omo-computer-engine-darwin-arm64.tar.gz"
const URL = `https://github.com/code-yeongyu/oh-my-openagent/releases/download/v${VERSION}/${ASSET}`

let root = ""
let archive: Buffer<ArrayBuffer> = Buffer.alloc(0)
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-engine-download-"))
  archive = pack("release")
  const unpacked = join(root, "unpacked")
  mkdirSync(unpacked)
  const pin = unpackComputerEngine(HOST, archive, unpacked)
  mkdirSync(join(root, "npm/bin"), { recursive: true })
  writeFileSync(
    join(root, "npm/bin/computer-engine.json"),
    JSON.stringify({ release: VERSION, hosts: { [HOST]: pin } }),
  )
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** The archive as the release packs it. */
function pack(name: string): Buffer<ArrayBuffer> {
  const dir = join(root, name)
  mkdirSync(dir)
  for (const file of computerEngineFiles(HOST)) {
    writeFileSync(join(dir, file), Buffer.concat([executableHeader(HOST), Buffer.from(file)]), { mode: 0o755 })
  }
  execFileSync("tar", ["-czf", `${dir}.tar.gz`, "-C", dir, ...computerEngineFiles(HOST)])
  return Buffer.from(readFileSync(`${dir}.tar.gz`))
}

/** An npm install on a Mac, whose network answers with `respond`. */
function mac(respond: () => Response | Promise<Response>) {
  const requests: string[] = []
  const fetch = Object.assign(
    async (input: string | URL | Request) => {
      requests.push(String(input))
      return respond()
    },
    { preconnect: () => {} },
  )
  const options = {
    platform: "darwin",
    arch: "arm64",
    release: "23.0.0",
    packageDirs: [join(root, "no-package")],
    cacheDir: join(root, "cache"),
    env: { OMO_BIN: join(root, "npm/bin/omo.js") },
    fetch,
  }
  return {
    requests,
    options,
    start: async (more: object = {}) => (await findEngine(undefined, { ...options, ...more })).path,
  }
}

const online = () => mac(() => new Response(archive))
const generations = () => {
  const dir = join(root, "cache", VERSION, HOST)
  return existsSync(dir) ? readdirSync(dir) : []
}

describe.skipIf(process.platform === "win32")("the engine of an npm install", () => {
  test("is downloaded once, with its helpers beside it, and needs no network after that", async () => {
    const first = online()
    const path = await first.start()

    expect(first.requests).toEqual([URL])
    expect(readdirSync(dirname(path)).sort()).toEqual([...computerEngineFiles(HOST)].sort())
    const offline = mac(() => Promise.reject(new Error("offline")))
    expect(await offline.start()).toBe(path)
    expect(offline.requests).toEqual([])
  })

  const cutOff = () =>
    new Response(
      new ReadableStream({
        pull(controller) {
          controller.enqueue(archive.subarray(0, 100))
          controller.error(new Error("socket closed"))
        },
      }),
    )
  test.each([
    ["no network", () => Promise.reject(new Error("offline")), /could not be reached: offline/],
    ["an answer that is no file", () => new Response(null, { status: 404 }), /HTTP 404/],
    ["a download that breaks off", cutOff, /cut off/],
    [
      "a download that ends early",
      () => new Response(archive.subarray(0, 100), { headers: { "content-length": String(archive.length) } }),
      /cut off after 100 of/,
    ],
    ["another archive", () => new Response(Buffer.from("another")), /SHA-256 mismatch/],
  ])("%s is refused by name and leaves nothing to start", async (_what, respond, message) => {
    await expect(mac(respond).start()).rejects.toMatchObject({
      code: "COMPUTER_ENGINE_UNAVAILABLE",
      message: expect.stringMatching(message),
    })
    await expect(mac(respond).start()).rejects.toThrow(ASSET)

    expect(generations()).toEqual([])
    const later = online()
    await later.start()
    expect(later.requests).toEqual([URL])
  })

  test.each([
    ["without a helper", "omo-computer-presence-helper", undefined, /could not be unpacked/],
    ["with a helper of the other Mac", "omo-computer-capture-helper", executableHeader("darwin-x64"), /darwin-x64/],
  ] as const)("a trusted archive %s is refused and leaves nothing behind", async (_what, file, bytes, message) => {
    const dir = join(root, "release")
    if (bytes === undefined) rmSync(join(dir, file))
    else writeFileSync(join(dir, file), bytes)
    execFileSync("tar", ["-czf", join(root, "bad.tar.gz"), "-C", dir, ...readdirSync(dir)])
    const bad = readFileSync(join(root, "bad.tar.gz"))
    const pins = join(root, "npm/bin/computer-engine.json")
    const { hosts, ...rest } = JSON.parse(readFileSync(pins, "utf8"))
    const pin = { ...hosts[HOST], sha256: createHash("sha256").update(bad).digest("hex") }
    writeFileSync(pins, JSON.stringify({ ...rest, hosts: { [HOST]: pin } }))

    await expect(mac(() => new Response(bad)).start()).rejects.toThrow(message)
    expect(generations()).toEqual([])
  })

  test("a cached engine with a changed or missing helper is not started but downloaded again", async () => {
    const broken = await online().start()
    writeFileSync(join(dirname(broken), "omo-computer-presence-helper"), executableHeader(HOST))
    const again = online()
    const path = await again.start()
    expect(again.requests).toEqual([URL])
    expect(path).not.toBe(broken)

    rmSync(join(dirname(path), "omo-computer-capture-helper"))
    const third = online()
    await third.start()
    expect(third.requests).toEqual([URL])
  })

  test("two processes that start at once each get a complete engine", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response(archive) })
    const child = join(import.meta.dir, "engine-download.test-fixture.ts")
    const install = async () => {
      const process = Bun.spawn([globalThis.process.execPath, child, root, server.url.href], {
        stdout: "pipe",
        stderr: "inherit",
      })
      const [path, code] = await Promise.all([new Response(process.stdout).text(), process.exited])
      expect(code).toBe(0)
      return path
    }
    const paths = await Promise.all([install(), install()]).finally(() => server.stop(true))

    for (const path of paths) {
      for (const file of computerEngineFiles(HOST)) expect(existsSync(join(dirname(path), file))).toBe(true)
    }
    expect(generations().every((entry) => !entry.startsWith(".download-"))).toBe(true)
  })

  test("an unpacking that was interrupted is never taken for an engine", async () => {
    const digest = createHash("sha256").update(archive).digest("hex")
    const halfway = join(root, "cache", VERSION, HOST, `.download-${digest.slice(0, 6)}`)
    mkdirSync(halfway, { recursive: true })
    unpackComputerEngine(HOST, archive, halfway)

    const start = online()
    expect(dirname(await start.start())).not.toBe(halfway)
    expect(start.requests).toEqual([URL])
  })

  test("a package with a broken engine is not repaired by a download, and one without checksums does not download", async () => {
    const packageDir = join(root, "package")
    const dir = join(packageDir, computerEnginePayloadDir(HOST))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "omo-computer-engine"), executableHeader(HOST), { mode: 0o755 })
    const broken = online()
    await expect(broken.start({ packageDirs: [packageDir] })).rejects.toThrow("omo-computer-capture-helper is missing")

    rmSync(join(root, "npm/bin/computer-engine.json"))
    const unpinned = online()
    await expect(unpinned.start()).rejects.toThrow("omo-computer-engine is missing")
    expect([...broken.requests, ...unpinned.requests]).toEqual([])
  })

  test("one that is only looked for is not downloaded, and is found once it is there", async () => {
    const mac = online()
    await expect(mac.start({ onlyInstalled: true })).rejects.toMatchObject({ code: "engine_not_installed" })
    expect([mac.requests, generations()]).toEqual([[], []])

    const path = await mac.start()
    expect(await mac.start({ onlyInstalled: true })).toBe(path)
    expect(mac.requests).toEqual([URL])
  })

  test("a diagnosis downloads nothing and says that the first use does", async () => {
    const mac = online()
    const unused = () => Promise.reject(new Error("there is no engine to start"))
    const runtime = createComputerEvalRuntime(
      resolveComputerSettings({}),
      ALLOWING_HOST,
      unused,
      noConsentFile,
      { diagnose: unused, liftStop: unused },
      (path, options, launch) => startEngine(path, { ...options, ...mac.options }, launch),
    )
    const { problems } = await runtime.diagnose(new AbortController().signal)
    expect(problems.map(({ code }) => code)).toEqual(["engine_not_installed"])
    expect([mac.requests, generations()]).toEqual([[], []])
  })

  test("a call given up during the download is a cancelled call", async () => {
    const giveUp = new AbortController()
    const waiting = mac(() => {
      giveUp.abort()
      return Promise.reject(giveUp.signal.reason)
    })

    await expect(waiting.start({ signal: giveUp.signal })).rejects.toMatchObject({ code: "COMPUTER_CANCELLED" })
  })
})
