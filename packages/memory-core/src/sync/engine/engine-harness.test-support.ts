// Devices for the engine tests: a real git repo per device (so the Sync-Seq reconciliation runs
// against real commits), a fake item store, the fake crypto, an in-process lock and a manual
// clock. `restart` builds a fresh engine over the same directories, as a process restart would.

import { cp, mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises"
import { execFile } from "node:child_process"
import { tmpdir } from "node:os"
import { promisify } from "node:util"
import { dirname, join, relative, sep } from "node:path"
import { disableFixtureAutoMaintenance } from "../../git/test-repo-config.test-support"

import { createDeviceItemStore } from "./adapters/device-item-store"
import { createGitSyncRepo } from "./adapters/git-sync-repo"
import { SyncEngine, type EngineFault } from "./engine"
import { FAKE_SPACE, FakeSealer, FakeVerifier } from "./fake-crypto.test-support"
import type { FakeSyncServer } from "./fake-server.test-support"
import { FakeItemStore } from "./fake-store.test-support"
import type { Clock, FreezeSettler, ItemStore, SyncLog, SyncRepo, Transport, WriterLock } from "./ports"

export const ACCOUNT = "acc_test"
/** Every engine test drives real git processes; under machine load a cycle can take seconds. */
export const GIT_TEST_TIMEOUT = 30_000

const execFileAsync = promisify(execFile)
const GIT_MAX_BUFFER = 64 * 1024 * 1024

async function git(cwd: string, ...args: string[]): Promise<string> {
  return gitWith(cwd, {}, ...args)
}

async function gitWith(cwd: string, env: Record<string, string>, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", ...env },
      maxBuffer: GIT_MAX_BUFFER,
    })
    return stdout.trim()
  } catch (error) {
    const stderr = error instanceof Error && "stderr" in error ? String(error.stderr).trim() : ""
    const code = error instanceof Error && "code" in error ? String(error.code) : "unknown"
    const detail = stderr === "" ? `exit ${code}${error instanceof Error ? `: ${error.message}` : ""}` : stderr
    throw new Error(`git ${args.join(" ")} failed: ${detail}`)
  }
}

/** Commits every working-tree change, as a memory tool's write does. */
export async function commitAll(root: string, message: string): Promise<void> {
  await git(root, "add", "-A")
  await git(root, "commit", "-q", "-m", message)
}

export async function gitRepo(root: string, existing = false): Promise<SyncRepo> {
  if (!existing) {
    await git(root, "init", "-q", "-b", "main")
    disableFixtureAutoMaintenance(root)
    await git(root, "config", "user.name", "Test Agent")
    await git(root, "config", "user.email", "agent@example.invalid")
    await git(root, "config", "commit.gpgsign", "false")
    await writeFile(join(root, ".gitkeep"), "")
    await git(root, "add", ".gitkeep")
    await git(root, "commit", "-q", "-m", "init")
  }
  return createGitSyncRepo({ root })
}

export class ManualClock implements Clock {
  private at = 1_800_000_000_000
  private timers: { readonly due: number; readonly fn: () => void; readonly deadline: boolean; cancelled: boolean }[] =
    []
  private waiting: (() => void)[] = []
  private released = false

  /**
   * Resolves once some wait is scheduled: subscribe-first, so a test advances only after the engine waits. A deadline
   * on running work (the memory-write lock's hold bound) is no wait, so it never resolves this.
   */
  untilPending(): Promise<void> {
    if (this.timers.some((t) => !t.cancelled && !t.deadline)) return Promise.resolve()
    return new Promise((resolve) => this.waiting.push(resolve))
  }

  now(): number {
    return this.at
  }

  after(ms: number, fn: () => void, purpose?: "deadline"): () => void {
    const deadline = purpose === "deadline"
    const timer = { due: this.at + ms, fn, deadline, cancelled: false }
    if (this.released && !deadline) {
      queueMicrotask(() => {
        if (!timer.cancelled) fn()
      })
    } else {
      this.timers.push(timer)
      if (!deadline) for (const wake of this.waiting.splice(0)) wake()
    }
    return () => {
      timer.cancelled = true
    }
  }

  /** Teardown of manual cycles: release pending and future backoffs without advancing time; deadlines stay unfired. */
  releaseWaits(): void {
    this.released = true
    const waits = this.timers.filter((t) => !t.deadline)
    this.timers = this.timers.filter((t) => t.deadline)
    for (const timer of waits) {
      if (!timer.cancelled) timer.fn()
    }
  }

  /** Moves time forward, firing every timer that falls due, in order. */
  advance(ms: number): void {
    const until = this.at + ms
    for (;;) {
      const next = this.timers.filter((t) => !t.cancelled && t.due <= until).sort((a, b) => a.due - b.due)[0]
      if (next === undefined) break
      next.cancelled = true
      this.at = next.due
      next.fn()
    }
    this.at = until
  }
}

export const inProcessLock = (): WriterLock & { held: boolean } => {
  let chain: Promise<unknown> = Promise.resolve()
  const lock = {
    held: false,
    withLock<T>(fn: () => Promise<T>): Promise<T> {
      const run = chain.then(async () => {
        lock.held = true
        try {
          return await fn()
        } finally {
          lock.held = false
        }
      })
      chain = run.catch(() => undefined)
      return run
    },
  }
  return lock
}

/** The transport refuses every network call made while the writer lock is held (sync-design §5). */
function lockGuarded(transport: Transport, lock: { readonly held: boolean }): Transport {
  const guard =
    <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
    (...args: A): R => {
      if (lock.held) throw new Error(`network call ${name} while the writer lock is held`)
      return fn(...args)
    }
  return {
    pull: guard("pull", transport.pull),
    download: guard("download", transport.download),
    reserve: guard("reserve", transport.reserve),
    upload: guard("upload", transport.upload),
    append: guard("append", transport.append),
    subscribe: transport.subscribe,
  }
}

export interface Device {
  readonly name: string
  readonly repo: SyncRepo
  readonly clock: ManualClock
  engine: SyncEngine
  store: ItemStore
  verifier: FakeVerifier
  write(key: string, text: string | null): Promise<void>
  read(key: string): Promise<string | null>
  /**
   * A fresh engine over the same directories; `fault` crashes it at a journal marker. `moveTo` binds
   * it to another memory space (and names the space it leaves when the journal records none).
   */
  restart(
    fault?: EngineFault,
    moveTo?: { readonly space: string; readonly legacySpace?: string },
    switchTo?: AccountLink,
  ): Promise<void>
  syncCommits(): Promise<string[]>
  workingTempFiles(): Promise<string[]>
  /** Cycle render journals left under .git/omo-sync/renders (none once every cycle ended). */
  renderJournals(): Promise<string[]>
  /** Working-tree files (item keys), .git excluded. */
  workingFiles(): Promise<string[]>
  retiredJournals(): Promise<string[]>
  dispose(): Promise<void>
}

/** The account a device's session is signed in to and that account's server (#14481: a sign-out then a sign-in to another). */
export interface AccountLink {
  readonly server: FakeSyncServer
  readonly account: string
}

export interface DeviceOptions {
  readonly batchBytes?: number
  readonly tempRoot?: string
  /** Start from a copy of another device's memory dir (its .git and journal included). */
  readonly memoryFrom?: string
  /** Use the production item store over the #10203 device (Loro) instead of the line-set fake. */
  readonly realStore?: boolean
  readonly onStatusChange?: () => void
  readonly onServiceRefused?: () => void
  readonly log?: SyncLog
  /** The account session's freeze settler (rotation on revoke). */
  readonly freeze?: FreezeSettler
  /** The memory space the device's session is bound to; FAKE_SPACE by default. */
  readonly space?: string
  /** The account the device's session is signed in to; ACCOUNT by default. */
  readonly account?: string
}

export async function makeDevice(
  server: FakeSyncServer,
  name: string,
  fault?: EngineFault,
  options: DeviceOptions = {},
): Promise<Device> {
  const base = await mkdtemp(join(options.tempRoot ?? tmpdir(), `omo-sync-${name}-`))
  try {
    return await setupDevice(base, server, name, fault, options)
  } catch (error) {
    // The caller cannot dispose a device it never received.
    await rm(base, { recursive: true, force: true })
    throw error
  }
}

async function setupDevice(
  base: string,
  server: FakeSyncServer,
  name: string,
  fault: EngineFault | undefined,
  options: DeviceOptions,
): Promise<Device> {
  const root = join(base, "memory")
  const stateDir = join(base, "device")
  await mkdir(stateDir, { recursive: true })
  if (options.memoryFrom === undefined) await mkdir(root, { recursive: true })
  else await cp(options.memoryFrom, root, { recursive: true })
  const repo = await gitRepo(root, options.memoryFrom !== undefined)
  const clock = new ManualClock()
  let bound: { readonly space: string; readonly legacySpace?: string } = { space: options.space ?? FAKE_SPACE }
  let link: AccountLink = { server, account: options.account ?? ACCOUNT }
  const build = (f?: EngineFault) => {
    const verifier = new FakeVerifier(link.account, bound.space)
    const store: ItemStore =
      options.realStore === true
        ? createDeviceItemStore({
            stateDir,
            memoryRoot: root,
            syncDir: join(root, ".git", "omo-sync"),
            machineId: `machine-${name}`,
          })
        : new FakeItemStore(stateDir, name)
    const lock = inProcessLock()
    const engine = new SyncEngine({
      repo,
      store,
      transport: lockGuarded(link.server.transport(`device:${name}`), lock),
      verifier,
      sealer: new FakeSealer(link.account, bound.space),
      space: bound.space,
      account: link.account,
      ...(bound.legacySpace === undefined ? {} : { legacySpace: bound.legacySpace }),
      lock,
      clock,
      random: () => 0,
      ...(options.batchBytes === undefined ? {} : { batchBytes: options.batchBytes }),
      ...(options.onStatusChange === undefined ? {} : { onStatusChange: options.onStatusChange }),
      ...(options.onServiceRefused === undefined ? {} : { onServiceRefused: options.onServiceRefused }),
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.freeze === undefined ? {} : { freeze: options.freeze }),
      ...(f === undefined ? {} : { fault: f }),
    })
    return { store, engine, verifier }
  }
  const device: Device = {
    name,
    repo,
    clock,
    ...build(fault),
    async write(key, text) {
      const path = join(root, key)
      if (text === null) return rm(path, { force: true })
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, text)
    },
    async read(key) {
      return readFile(join(root, key), "utf8").catch(() => null)
    },
    async restart(f, moveTo, switchTo) {
      if (moveTo !== undefined) bound = moveTo
      if (switchTo !== undefined) link = switchTo
      // Production opens the journal dir before the engine loads (open.ts): a restart does too.
      await mkdir(join(root, ".git", "omo-sync"), { recursive: true })
      Object.assign(device, build(f))
    },
    async syncCommits() {
      const out = await git(root, "log", "--format=%(trailers:key=Sync-Seq,valueonly)", "HEAD")
      return out.split("\n").filter((l) => l !== "")
    },
    async renderJournals() {
      return readdir(join(root, ".git", "omo-sync", "renders")).catch(() => [] as string[])
    },
    async workingFiles() {
      const names = await readdir(root, { recursive: true, withFileTypes: true })
      return names
        .filter((d) => d.isFile())
        .map((d) => relative(root, join(d.parentPath, d.name)).split(sep).join("/"))
        .filter((k) => !k.startsWith(".git/"))
        .sort()
    },
    async workingTempFiles() {
      const names = await readdir(root, { recursive: true })
      return names.filter((n) => String(n).includes(".omo-sync-tmp-"))
    },
    async retiredJournals() {
      return (await readdir(join(root, ".git"))).filter((n) => n.startsWith("omo-sync.retired-"))
    },
    async dispose() {
      // A cycle still running (a test that timed out mid-cycle) must settle before its directory goes (#13680).
      await device.engine.stop()
      await rm(base, { recursive: true, force: true })
    },
  }
  return device
}
