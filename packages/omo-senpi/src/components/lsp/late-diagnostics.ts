import { statSync } from "node:fs"
import { resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { PostEditDiagnosticsBlock, PostEditDiagnosticsResult } from "@oh-my-opencode/lsp-core/post-edit"

/** A check this quick stays in the edit's own result; a slower one no longer holds the run. */
const READY_GRACE_MS = 50
/** A server that is still loading answers each check with silence after its 3 s window; about 30 s in all. */
const MAX_SILENT_ANSWERS = 10
const MISSING = "missing"

type Blocks = readonly PostEditDiagnosticsBlock[]
type RunCheck = (filePaths: readonly string[], recompute: boolean) => Promise<PostEditDiagnosticsResult>

interface Check {
  /** Absolute path to the path the edit named. A newer edit of a file takes it out of older checks. */
  readonly files: Map<string, string>
  readonly run: RunCheck
  /** The answer being waited for now; `done` also covers the repeats after a silent one. */
  answer: Promise<unknown>
  done: Promise<void>
  found: Blocks | undefined
  editCount: number
  /** Each file's stamp when this check began. */
  stamps: ReadonlyMap<string, string>
}

export interface LateDiagnostics {
  /** Checks edited files. Returns the diagnostics when they are ready at once, otherwise keeps them for `take`. */
  check(filePaths: readonly string[], run: RunCheck): Promise<Blocks | undefined>
  /**
   * Hands over every finished check once; with `wait`, also those whose current answer brings a result. Once
   * `stopped` is true nobody reads the answer any more, so the checks stay for `runSettled`.
   */
  take(wait: boolean, stopped: () => boolean): Promise<Blocks>
  runStarted(): void
  /** No run is active: until the next one starts, `deliver` gets each check that finishes. */
  runSettled(deliver: (blocks: Blocks) => unknown, onError: (error: unknown) => void): void
  clear(): void
}

export function createLateDiagnostics(cwd: string): LateDiagnostics {
  const checks = new Set<Check>()
  let editCount = 0
  /** Set while no run is active. */
  let deliverLate: ((check: Check) => void) | undefined

  const stampOf = (path: string) => {
    const stat = statSync(path, { throwIfNoEntry: false })
    return stat === undefined ? MISSING : `${stat.mtimeMs}:${stat.size}`
  }

  // The edit no longer holds the run, so a later command can remove its file. That is not an error to report.
  function forgetRemoved(check: Check): void {
    for (const path of check.files.keys())
      if (check.stamps.get(path) !== MISSING && stampOf(path) === MISSING) check.files.delete(path)
  }

  // Servers may answer without a version, so a check starts only after the answers it must not be confused with.
  async function ask(check: Check, after: Promise<unknown>, recompute: boolean): Promise<PostEditDiagnosticsResult> {
    await after
    forgetRemoved(check)
    if (check.files.size === 0) return { blocks: [], observations: [] }
    return check.run([...check.files.values()], recompute)
  }

  async function runUntilReported(check: Check, after: Promise<unknown>, recompute: boolean, first = 1): Promise<void> {
    for (let answers = first; ; answers += 1) {
      const answer = ask(check, after, recompute && answers === 1)
      check.answer = answer
      const { blocks, observations } = await answer
      forgetRemoved(check)
      const silent = observations
        .filter((observation) => observation.kind === "unreported")
        .map((observation) => resolve(cwd, observation.filePath))
        .filter((path) => check.files.has(path))
      if (silent.length > 0 && answers < MAX_SILENT_ANSWERS && checks.has(check)) {
        if (silent.length === check.files.size) continue
        splitOff(check, silent, answers + 1)
      }
      check.found = blocks.filter((block) => check.files.has(resolve(cwd, block.filePath)))
      return
    }
  }

  // The files that reported do not wait for the silent ones, which go on as a check of their own.
  function splitOff(check: Check, silent: readonly string[], nextAnswer: number): void {
    const files = new Map([...check.files].filter(([path]) => silent.includes(path)))
    for (const path of silent) check.files.delete(path)
    const rest: Check = { ...check, files }
    checks.add(rest)
    rest.done = runUntilReported(rest, Promise.resolve(), false, nextAnswer)
    deliverLate?.(rest)
  }

  function begin(check: Check, earlier: readonly Check[], recompute = false): void {
    check.found = undefined
    check.editCount = editCount
    check.stamps = new Map([...check.files.keys()].map((path) => [path, stampOf(path)]))
    check.done = runUntilReported(check, Promise.all(earlier.map((other) => other.answer)), recompute)
  }

  // An error found before a later edit may already be fixed, so it is checked again rather than shown stale or dropped.
  // The check stays in the store: only the caller knows whether somebody reads the blocks.
  async function confirm(check: Check, untilReported: boolean, wanted: () => boolean): Promise<Blocks | undefined> {
    for (;;) {
      await (untilReported ? check.done : check.answer)
      if (!checks.has(check) || !wanted()) return undefined
      if (check.found === undefined) {
        if (untilReported) continue
        return undefined
      }
      forgetRemoved(check)
      const blocks = check.found.filter((block) => check.files.has(resolve(cwd, block.filePath)))
      const unchanged = [...check.files.keys()].every((path) => check.stamps.get(path) === stampOf(path))
      const current = check.editCount === editCount && unchanged
      if (current || !blocks.some((block) => block.blocking)) return blocks
      const laterEdits = [...checks].filter((other) => other !== check && other.editCount > check.editCount)
      begin(check, laterEdits, true)
    }
  }

  return {
    async check(filePaths, run) {
      editCount += 1
      const files = new Map(filePaths.map((path) => [resolve(cwd, path), path]))
      const sameFile = [...checks].filter(
        (older) => [...files.keys()].filter((path) => older.files.delete(path)).length > 0,
      )
      const nothing = Promise.resolve()
      const check: Check = {
        files,
        run,
        answer: nothing,
        done: nothing,
        found: undefined,
        editCount,
        stamps: new Map(),
      }
      checks.add(check)
      begin(check, sameFile)
      await Promise.race([check.done, delay(READY_GRACE_MS)])
      if (check.found === undefined) return undefined
      checks.delete(check)
      return check.found
    },
    async take(wait, stopped) {
      const ready = new Map<Check, Blocks>()
      let due = [...checks].filter((check) => wait || check.found !== undefined)
      while (due.length > 0) {
        await Promise.all(
          due.map(async (check) => {
            const blocks = await confirm(check, false, () => !stopped())
            if (blocks !== undefined) ready.set(check, blocks)
          }),
        )
        if (stopped()) return []
        // Others may have finished during that wait.
        due = [...checks].filter((check) => check.found !== undefined && !ready.has(check))
      }
      for (const check of ready.keys()) checks.delete(check)
      return [...ready.values()].flat()
    },
    runStarted() {
      deliverLate = undefined
    },
    runSettled(deliver, onError) {
      deliverLate = (check) => {
        confirm(check, true, () => deliverLate !== undefined)
          .then((blocks) => {
            if (blocks === undefined || !checks.delete(check) || blocks.length === 0) return undefined
            return deliver(blocks)
          })
          .catch(onError)
      }
      for (const check of checks) deliverLate(check)
    },
    clear() {
      checks.clear()
    },
  }
}
