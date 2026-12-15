import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildKeychainHelper, type KeychainHelperBuild } from "../keychain-helper/build"

export const ACCOUNT = "a".repeat(64)
export const isDarwin = process.platform === "darwin"
const nativeArch = process.arch === "arm64" ? "arm64" : "x86_64"

export type HelperReply = Record<string, unknown>
export type HelperRun = { readonly reply: HelperReply | null; readonly exitCode: number; readonly stdout: string }

export type Harness = {
  readonly dir: string
  readonly keychain: string
  readonly helper: string
  readonly buildFlavor: (name: string, build: Omit<KeychainHelperBuild, "output">) => Promise<string>
  readonly fixture: (op: string, ...args: string[]) => Promise<string>
  /** The fixture on another keychain file, such as OmO's own keychain (#13116). */
  readonly fixtureAt: (op: string, keychain: string, ...args: string[]) => Promise<string>
  readonly run: (
    request: object | string,
    options?: {
      readonly binary?: string
      readonly args?: readonly string[]
      readonly env?: Readonly<Record<string, string>>
    },
  ) => Promise<HelperRun>
  readonly dispose: () => Promise<void>
}

async function output(command: readonly string[]): Promise<string> {
  const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe", env: {} })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exitCode !== 0) throw new Error(`${command.join(" ")} exited ${exitCode}: ${stderr}${stdout}`)
  return stdout
}

/** The user's keychain search list, read only: the tests prove they leave it exactly as they found it. */
export const userSearchList = (): Promise<string> => output(["/usr/bin/security", "list-keychains", "-d", "user"])

export async function readLine(
  stream: ReadableStream<Uint8Array>,
): Promise<{ readonly line: string; readonly rest: Promise<string> }> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  while (!text.includes("\n")) {
    const chunk = await reader.read()
    if (chunk.done) break
    text += decoder.decode(chunk.value, { stream: true })
  }
  const rest = (async () => {
    let tail = ""
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return tail
      tail += decoder.decode(chunk.value, { stream: true })
    }
  })()
  return { line: text, rest }
}

const isReply = (value: unknown): value is HelperReply =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The test-flavor helper and the keychain fixture, compiled once for every harness in this process. */
export type HarnessBinaries = { readonly helper: string; readonly fixture: string }

/**
 * The bound for a hook that sets up a harness (#11607). The first native build of a test process pays a cold toolchain:
 * on macos-latest it took 2.6-14.2 s across 26 green dev runs (2026-11-22..12-08) and passed the 20 s default once (run
 * 48151286031, end unmeasured), while every later build took 1.2-4.8 s. Each process builds once
 * (harnessBinaries), so this bound is spent by one hook. 60 s is twice the slowest green cold build at the
 * runners' measured 0.5x throttling (2 x 2 x 14.2 s = 57 s), the sizing rule of ci.yml's macOS parts.
 */
export const HARNESS_SETUP_TIMEOUT_MS = 60_000

async function buildHarnessBinaries(): Promise<HarnessBinaries> {
  const processDir = process.env.OMO_TEST_PROCESS_TMPDIR
  if (processDir === undefined) {
    throw new Error("OMO_TEST_PROCESS_TMPDIR is unset: run this test from the repository root, whose preload sets it")
  }
  const dir = mkdtempSync(join(processDir, "omo-keychain-helper-build-"))
  const binaries = { helper: join(dir, "omo-keychain-test"), fixture: join(dir, "keychain-fixture") }
  await Promise.all([
    buildKeychainHelper({ output: binaries.helper, flavor: "test", architectures: [nativeArch] }),
    output([
      "clang",
      "-std=c11",
      "-Wno-deprecated-declarations",
      "-framework",
      "Security",
      "-framework",
      "CoreFoundation",
      "-o",
      binaries.fixture,
      join(import.meta.dir, "..", "keychain-helper", "test-support", "keychain-fixture.c"),
    ]),
  ])
  return binaries
}

let processBinaries: Promise<HarnessBinaries> | undefined

/** Builds once per process; a failed build is not kept, so the next harness tries again and reports its own error. */
function harnessBinaries(): Promise<HarnessBinaries> {
  processBinaries ??= buildHarnessBinaries().catch((error: unknown) => {
    processBinaries = undefined
    throw error
  })
  return processBinaries
}

// A hook that times out is abandoned, not stopped: its setup still finishes into the harness directory afterwards. The
// test temp root's teardown (test-temp-root.ts) removes every registered path once more before it checks for leftovers.
const REMOVE_AT_TEARDOWN = Symbol.for("omo.test-temp-root.remove-at-teardown")

function removeAtTeardown(path: string): void {
  const registered: unknown = Reflect.get(globalThis, REMOVE_AT_TEARDOWN)
  const paths = registered instanceof Set ? registered : new Set<string>()
  if (!(registered instanceof Set)) Reflect.set(globalThis, REMOVE_AT_TEARDOWN, paths)
  paths.add(path)
}

/**
 * A harness on its own throwaway keychain. A setup that fails removes what it made and rejects with its own error
 * (`binaries` is the seam a test uses to make it fail).
 */
export async function createHarness(binaries: () => Promise<HarnessBinaries> = harnessBinaries): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "omo-keychain-helper-"))
  removeAtTeardown(dir)
  const keychain = join(dir, "throwaway.keychain-db")
  const helper = join(dir, "omo-keychain-test")
  let fixtureBinary: string | undefined
  const fixtureAt = (op: string, at: string, ...args: string[]) => {
    if (fixtureBinary === undefined) throw new Error("the keychain fixture is not built")
    return output([fixtureBinary, op, at, ...args])
  }
  const fixture = (op: string, ...args: string[]) => fixtureAt(op, keychain, ...args)
  const dispose = async () => {
    try {
      if (existsSync(keychain)) await fixture("destroy")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  try {
    const built = await binaries()
    fixtureBinary = built.fixture
    copyFileSync(built.helper, helper)
    await fixture("create")
  } catch (error) {
    const cleanup = await dispose().then(
      () => undefined,
      (cleanupError: unknown) => cleanupError,
    )
    if (cleanup === undefined) throw error
    throw new AggregateError([error, cleanup], "keychain test harness setup failed, and so did its cleanup")
  }

  const run: Harness["run"] = async (request, options = {}) => {
    const args = options.args ?? ["--keychain", keychain, "--no-ui"]
    const child = Bun.spawn([options.binary ?? helper, ...args], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...options.env },
    })
    child.stdin.write(`${typeof request === "string" ? request : JSON.stringify(request)}\n`)
    child.stdin.flush()
    const { line, rest } = await readLine(child.stdout)
    child.stdin.end()
    const [tail, exitCode] = await Promise.all([rest, child.exited])
    const trimmed = line.trim()
    const parsed: unknown = trimmed === "" ? null : JSON.parse(trimmed)
    return { reply: isReply(parsed) ? parsed : null, exitCode, stdout: line + tail }
  }

  return {
    dir,
    keychain,
    helper,
    fixture,
    fixtureAt,
    run,
    buildFlavor: async (name, build) => {
      const binary = join(dir, name)
      await buildKeychainHelper({ ...build, output: binary, architectures: [nativeArch] })
      return binary
    },
    dispose,
  }
}

/**
 * One harness for a describe block's beforeAll/afterAll (#11607). A setup failure fails the block with its own error,
 * never with a teardown TypeError, and teardown always removes the harness: after a failed setup, after a dispose that
 * throws, and after a setup hook that timed out (teardown waits for the abandoned setup, then disposes or reports it).
 */
export function harnessLifecycle(create: () => Promise<Harness> = createHarness) {
  let pending: Promise<Harness> | undefined
  return {
    setup: (): Promise<Harness> => {
      pending = create()
      return pending
    },
    /**
     * Runs `release` (what the block made beside the harness) and then disposes, even when `release` throws. Resolves
     * to the disposed harness, or rejects with the setup's own error, which left nothing behind.
     */
    dispose: async (release?: (harness: Harness) => Promise<void>): Promise<Harness | undefined> => {
      if (pending === undefined) return undefined
      const harness = await pending
      try {
        await release?.(harness)
      } finally {
        await harness.dispose()
      }
      return harness
    },
  }
}
