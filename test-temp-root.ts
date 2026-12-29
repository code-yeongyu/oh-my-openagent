/// <reference types="bun-types" />
import { type ChildProcess, spawn } from "node:child_process"
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { removeTestRootBestEffort, skippedTestRoots } from "./test-support/held-test-root.mjs"
import reportOnlyPrefixesByOwner from "./test-temp-leak-report-only.json"
import { createTempLeakHistory } from "./test-temp-leak-history"
import { isOsCreatedTempEntry, reportOnlyOwner as ownerIn } from "./test-temp-leak-match"
import { unsettledShortTempDirs } from "./packages/omo-senpi/test-support/short-tmp"

// Every test process gets its own temp root, and the OS temp dir variables point at it for the rest
// of the process (#9766). os.tmpdir() re-reads them on each call, so every mkdtemp a test makes, and
// every temp dir a child process makes after inheriting this environment, lands inside the root.
//
// Two jobs follow from that, both in installTestTempRootTeardown():
// - The run cleans up after itself even when a test leaks: the whole root is removed.
// - Leaks are still caught: any entry left in the root that is not one of the preloads' own
//   directories fails the run, naming the leftover, so every test keeps removing what it creates.
//   Owners whose tests still leak are listed in test-temp-leak-report-only.json: their leftovers are
//   printed instead of failing, and that list may only shrink (script/check-temp-leak-report-only.mjs).
const RUN_ROOT_PREFIX = "omo-test-run-"
const OWNER_PID_FILE = ".owner-pid"
// A run root renamed aside for a detached remover; it keeps the prefix, so the abandoned-root sweep still finds it.
const ASIDE_SUFFIX = ".removing"
// Declared before the module-level sweep below: an abandoned root found at load already spawns a detached remover.
const DETACHED_STDIO = { detached: true, stdio: "ignore" } as const

function ownerIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}

// A root with no readable owner pid was killed between its creation and the pid write; once it is this old,
// no live run can still be starting in it.
const OWNERLESS_ROOT_MAX_AGE_MS = 24 * 60 * 60 * 1000

function isAbandoned(root: string): boolean {
  let pid: number
  try {
    pid = Number.parseInt(readFileSync(join(root, OWNER_PID_FILE), "utf8"), 10)
  } catch {
    try {
      return Date.now() - statSync(root).mtimeMs > OWNERLESS_ROOT_MAX_AGE_MS
    } catch {
      return false
    }
  }
  return Number.isInteger(pid) && pid > 0 && !ownerIsAlive(pid)
}

// A run that is killed (SIGKILL, a CI timeout, a crash) never reaches its afterAll, so its root stays
// behind. Each root records its owner's pid; a later run removes the roots whose owner is gone. A live
// pid, including a reused one, keeps its root, so a concurrent suite's root is never touched.
export function removeAbandonedRunRoots(
  osTempDir: string,
  removeRoot?: (root: string) => void,
  spawnRemover?: (path: string) => ChildProcess,
): void {
  for (const entry of readdirSync(osTempDir)) {
    if (!entry.startsWith(RUN_ROOT_PREFIX)) continue
    const root = join(osTempDir, entry)
    if (!isAbandoned(root)) continue
    // Without an injected remover the sweep is as non-blocking as the run's own teardown: an abandoned root
    // can be as large as a live one, and a remover still deleting one is simply joined by a second.
    if (removeRoot) removeTestRootBestEffort(root, { remove: removeRoot })
    else removeRunRootAside(root, spawnRemover)
  }
}

const osTempDir = tmpdir()
// The OS temp dir outlives every run root. Fixtures that start MSYS2/Git Bash hand it to the child as TMP: Cygwin
// maps /tmp from TMP once per user session, so a TMP that a run or case later removes leaves /tmp missing (#16448).
process.env.OMO_TEST_OS_TMPDIR ??= osTempDir
const tempEnvironment = ["TMPDIR", "TEMP", "TMP"].map((name) => [name, process.env[name]] as const)
removeAbandonedRunRoots(osTempDir)
const runRoot = mkdtempSync(join(osTempDir, RUN_ROOT_PREFIX))
writeFileSync(join(runRoot, OWNER_PID_FILE), String(process.pid))
for (const name of ["TMPDIR", "TEMP", "TMP"] as const) process.env[name] = runRoot

// Entries the code under test writes under the OS temp dir for the whole process rather than per test:
// the plugin logger's file (LOG_FILENAME in shared/plugin-identity.ts) and the module compile cache that
// Node children enable under os.tmpdir(), and jiti's transpile cache. No test owns them; they are
// removed with the root.
const infrastructureEntries = new Set<string>([OWNER_PID_FILE, "oh-my-opencode.log", "node-compile-cache", "jiti"])

// A directory that lives for the whole process (a module-level fixture shared by every test file the
// process runs) has no test or file to own its removal; it goes here and leaves with the root.
const leakHistory = createTempLeakHistory(runRoot)

/** Records which test file was running as run-root entries appear, go and come back; the preload calls it after each test. */
export function observeTestTempEntries(): void {
  leakHistory.observe(relative(process.cwd(), Bun.main).replaceAll("\\", "/"))
}

const processScopedDir = mkdtempSync(join(runRoot, "omo-test-process-"))
infrastructureEntries.add(basename(processScopedDir))
process.env.OMO_TEST_PROCESS_TMPDIR = processScopedDir

/** Marks a directory a preload creates for the whole process, so the leak check does not report it. */
export function markTestInfrastructureDir(path: string): void {
  infrastructureEntries.add(basename(path))
}

// Paths a test helper registers for removal once more at teardown (process-wide, under a registry symbol so a helper in
// any package can add to it without importing this file): a test that times out is abandoned, not stopped, and its call
// can recreate a directory its own cleanup already removed (account-core temporaryHome, #15803).
const REMOVE_AT_TEARDOWN = Symbol.for("omo.test-temp-root.remove-at-teardown")

function removeRegisteredPaths(): void {
  const paths: unknown = Reflect.get(globalThis, REMOVE_AT_TEARDOWN)
  if (!(paths instanceof Set)) return
  for (const path of paths) if (typeof path === "string") rmSync(path, { recursive: true, force: true })
  paths.clear()
}

function leftoverEntries(): string[] {
  try {
    return readdirSync(runRoot)
      .filter(
        (entry) =>
          !infrastructureEntries.has(entry) &&
          !isOsCreatedTempEntry(entry) &&
          !skippedTestRoots.has(join(runRoot, entry)) &&
          !isRootBeingRemoved(entry),
      )
      .sort()
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
}

// A nested test run (a test that starts `bun test`) puts its own run root in this one and renames it aside
// at its end; its detached remover may still be deleting it here, and this root's removal takes it anyway.
function isRootBeingRemoved(entry: string): boolean {
  return entry.startsWith(RUN_ROOT_PREFIX) && entry.endsWith(ASIDE_SUFFIX)
}

function reportOnlyOwner(entry: string): string | undefined {
  return ownerIn(entry, reportOnlyPrefixesByOwner)
}

function reportKnownLeaks(entries: readonly string[]): void {
  const byOwner = new Map<string, string[]>()
  for (const entry of entries) {
    const owner = reportOnlyOwner(entry) ?? "unknown"
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), entry])
  }
  const lines = [...byOwner].map(([owner, names]) => `  ${owner} (${names.length}): ${names.join(" ")}`)
  console.warn(`Known temp leaks, report-only until their owners are fixed (#9766):\n${lines.join("\n")}`)
}

/**
 * Removes a run root without holding the caller for as long as the tree takes to delete (#11630, #12209).
 *
 * The root collects everything the run's processes wrote under the OS temp dir, child bun caches included,
 * and a synchronous recursive remove of a large one overran the end-of-run hook budget (43 s for 1.2 GB on a
 * loaded machine, 95 s for a full shard's root on a windows-latest runner) as an unnamed hook failure. The
 * root is renamed aside in one step, which empties its path at once, and a detached remover deletes the
 * renamed tree after this process has gone. The aside name keeps the run-root prefix and the owner pid file,
 * so a remover that dies is swept by the next run like any abandoned root. Only this run's own root is
 * touched; nothing else in the OS temp dir is read or removed.
 *
 * A root that cannot be renamed (a held handle) keeps the synchronous best-effort removal on POSIX. On win32 it
 * goes to the remover where it stands, so the run never waits for the handle to close: the remover retries
 * transient failures for a bounded interval.
 */
export function removeRunRootAside(
  root: string,
  spawnRemover: (path: string) => ChildProcess = spawnDetachedRemover,
): ChildProcess | undefined {
  if (root.endsWith(ASIDE_SUFFIX)) return spawnRemover(root)
  const aside = `${root}${ASIDE_SUFFIX}`
  try {
    renameSync(root, aside)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    // Windows kept the synchronous best-effort removal here, and that walk is the hook failure above.
    if (process.platform !== "win32") {
      removeTestRootBestEffort(root)
      return undefined
    }
    return spawnRemover(root)
  }
  return spawnRemover(aside)
}

function spawnDetachedRemover(path: string): ChildProcess {
  // Use the existing removal policy for sharing failures and partial deletes. The helper's cwd must not
  // hold its target open. If the runner ends the detached process, the next run still sweeps the aside.
  const remover =
    process.platform === "win32"
      ? spawn(
          process.execPath,
          [
            "-e",
            `import(${JSON.stringify(new URL("./test-support/remove-tree.ts", import.meta.url).href)}).then(({ removeTree }) => removeTree(process.argv[1], { maxRetries: 15, retryDelay: 250 }))`,
            path,
          ],
          {
            ...DETACHED_STDIO,
            windowsHide: true,
            cwd: dirname(process.execPath),
          },
        )
      : spawn("/bin/rm", ["-rf", path], DETACHED_STDIO)
  remover.unref()
  return remover
}

// A recorded held child directory can also keep its containing run root locked.
// Keep that removal best-effort too; neither record establishes why the handle remains open.
function removeRunRoot(): void {
  // A reused test worker must not hand the next child a temp directory this teardown removes.
  for (const [name, value] of tempEnvironment) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  removeRunRootAside(runRoot)
}

/**
 * The end-of-run leak check and root removal. bun test fires no process "exit" or "beforeExit" event, so
 * the hermetic home's afterAll calls this in its finally, after it has stopped (and waited out) the task
 * hosts that write under the root: it then runs even when the hermetic home's own check throws.
 */
export function runTestTempRootTeardown(): void {
  try {
    checkRunRootLeaks()
  } finally {
    removeRunRoot()
  }
}

function checkRunRootLeaks(): void {
  removeRegisteredPaths()
  const leftovers = leftoverEntries()
  // shortTempDir directories live OUTSIDE the run root (a darwin-shaped socket path), so the scan above
  // cannot see them; the helper registers what it creates and here each unsettled one is removed and
  // reported with its owner (#15106).
  const shortTempLeftovers = unsettledShortTempDirs()
  const known = leftovers.filter((entry) => reportOnlyOwner(entry) !== undefined)
  const unexpected = leftovers.filter((entry) => reportOnlyOwner(entry) === undefined)
  // Read before the root is renamed aside: the report names each leftover's writer by its history and contents.
  const reports = unexpected.map((entry) => [entry, ...leakHistory.describe(entry).map((line) => `  ${line}`)])
  if (known.length > 0) reportKnownLeaks(known)
  if (unexpected.length === 0 && shortTempLeftovers.length === 0) return
  throw new Error(
    (unexpected.length > 0
      ? `Tests left ${unexpected.length} temp entr${unexpected.length === 1 ? "y" : "ies"} behind (#9766). ` +
        "Remove every temp dir a test creates in afterEach/afterAll, onTestFinished, or a finally block:\n" +
        reports
          .flat()
          .map((line) => `  ${line}`)
          .join("\n") +
        (shortTempLeftovers.length > 0 ? "\n" : "")
      : "") +
      (shortTempLeftovers.length > 0
        ? `Tests left ${shortTempLeftovers.length} shortTempDir entr${shortTempLeftovers.length === 1 ? "y" : "ies"} behind (#15106). ` +
          "Remove what shortTempDir created in afterEach/afterAll, or a finally block:\n" +
          shortTempLeftovers.map((leftover) => `  ${leftover.path} (${leftover.file})`).join("\n")
        : ""),
  )
}
