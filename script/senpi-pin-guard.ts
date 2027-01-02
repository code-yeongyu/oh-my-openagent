#!/usr/bin/env bun
// #16932: an empty or no-op "pin Senpi" PR (#16931, 0 changed files) merged and dev kept shipping the old pin.
// `pr` mode rejects empty PRs except a proved mirror ancestry repair. A pin PR must move package.json and
// bun.lock to the version it names. `release` mode logs the pin a release ships and refuses one older than the
// version named by the newest pin PR in the source history.
import { releaseStateTag, type ReleasePrFacts } from "./release-pr-marker.ts"
import { git, inspectStamp, resolve, verifyLanding } from "./release-state-generation.ts"

const SENPI = "@code-yeongyu/senpi"
const VERSION = String.raw`(\d{4}\.\d{1,2}\.\d{1,2}(?:-\d+)?)`
const TITLE_PIN = new RegExp(String.raw`\bpin senpi\s+v?${VERSION}`, "i")
const BRANCH_PIN = new RegExp(String.raw`pin-senpi-v?${VERSION}`, "i")

export function pinVersionNamedBy(pr: { readonly title: string; readonly branch: string }): string | null {
  return TITLE_PIN.exec(pr.title)?.[1] ?? BRANCH_PIN.exec(pr.branch)?.[1] ?? null
}

function versionParts(version: string): readonly number[] {
  const [date = "", suffix] = version.split("-")
  return [...date.split(".").map(Number), suffix === undefined ? 0 : Number(suffix) + 1]
}

export function compareSenpiVersions(a: string, b: string): number {
  const left = versionParts(a)
  const right = versionParts(b)
  for (let index = 0; index < left.length; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0)
    if (delta !== 0) return delta
  }
  return 0
}

export function pinnedSenpi(manifestText: string): string | null {
  const manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } =
    JSON.parse(manifestText)
  return manifest.dependencies?.[SENPI] ?? manifest.devDependencies?.[SENPI] ?? null
}

// The root resolution only: packages["@code-yeongyu/senpi"]. A nested copy ("<parent>/@code-yeongyu/senpi") is what
// another package resolves, not what this repo pins, so a stale root behind a matching nested copy still fails.
function lockedSenpi(lockText: string): string | null {
  const lock: unknown = Bun.JSONC.parse(lockText)
  const packages: unknown = typeof lock === "object" && lock !== null && "packages" in lock ? lock.packages : undefined
  const entry: unknown =
    typeof packages === "object" && packages !== null && SENPI in packages ? Reflect.get(packages, SENPI) : undefined
  const resolved: unknown = Array.isArray(entry) ? entry[0] : undefined
  const prefix = `${SENPI}@`
  return typeof resolved === "string" && resolved.startsWith(prefix) ? resolved.slice(prefix.length) : null
}

export function checkPrDiff(pr: {
  readonly title: string
  readonly branch: string
  readonly changedFiles: number
  readonly headManifest: string
  readonly headLock: string
}): readonly string[] {
  const errors: string[] = []
  if (pr.changedFiles === 0) errors.push("this PR changes no files: an empty PR cannot land (#16931)")
  const named = pinVersionNamedBy(pr)
  if (named === null) return errors
  const pinned = pinnedSenpi(pr.headManifest)
  if (pinned !== named)
    errors.push(`this PR says it pins Senpi ${named}, but package.json pins ${SENPI} ${pinned ?? "nothing"}`)
  const locked = lockedSenpi(pr.headLock)
  if (locked !== named)
    errors.push(
      `this PR says it pins Senpi ${named}, but bun.lock resolves the root ${SENPI} to ${locked ?? "nothing"}`,
    )
  return errors
}

export function checkPublishPin(pin: { readonly shipping: string; readonly lastPinned: string | null }): string | null {
  if (pin.lastPinned === null || compareSenpiVersions(pin.shipping, pin.lastPinned) >= 0) return null
  return `this release would ship ${SENPI} ${pin.shipping}, older than ${pin.lastPinned} named by the last merged pin PR`
}

// git log -z --format=%B separates complete commit messages with NUL, not a character found in titles.
export function newestContainedPin(log: string): string | null {
  for (const message of log.split("\0")) {
    const [subject = "", ...body] = message.split("\n")
    const merge = /^Merge pull request #\d+ from [^/]+\/.+$/.test(subject)
    const title = merge ? (body.find((line) => line.trim() !== "") ?? "") : /\(#\d+\)$/.test(subject) ? subject : ""
    if (/^revert\b|^(?:docs|test|tests|ci|style)(?:\([^)]*\))?!?:/i.test(title)) continue
    const version = TITLE_PIN.exec(title)?.[1] ?? null
    if (version !== null) return version
  }
  return null
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === "") throw new Error(`${name} is required`)
  return value
}

// #17322: a newer cut can already cover every note from master without containing its commit.
// The PR marker only selects the proof. Use the writer's actual stamp and projection checks.
function provesMirrorRepair(pr: ReleasePrFacts, head: string): boolean {
  const tag = releaseStateTag(pr)
  if (!tag || process.env.PIN_GUARD_SAME_REPO !== "true") return false
  if (git("rev-parse", "--is-shallow-repository").trim() !== "false") return false
  const base = resolve("refs/remotes/origin/dev")
  const mirror = resolve("refs/remotes/origin/master")
  if (resolve(`refs/remotes/origin/${pr.branch}`) !== head || resolve(`refs/tags/${tag}`) !== mirror) return false
  if (git("merge-base", mirror, base).trim() === mirror) return false
  if (git("rev-parse", `${base}^{tree}`) !== git("rev-parse", `${head}^{tree}`)) return false
  verifyLanding(inspectStamp(base, mirror, tag), head)
  return true
}

async function fetchHistory(source: string): Promise<string | null> {
  const executable = Bun.which("git")
  if (!executable) return "git command not found"
  const args = ["fetch", "--no-tags", "--no-recurse-submodules", "--filter=tree:0"]
  if (git("rev-parse", "--is-shallow-repository").trim() === "true") args.push("--unshallow")
  const signal = AbortSignal.timeout(120_000)
  const child = Bun.spawn([executable, ...args, "origin", source], {
    signal,
    killSignal: "SIGKILL",
    stdout: "inherit",
    stderr: "inherit",
  })
  const status = await child.exited
  if (signal.aborted) return "source history fetch exceeded 120 seconds"
  return status === 0 ? null : "source history fetch failed"
}

async function main(mode: string | undefined): Promise<number> {
  if (mode === "pr") {
    const head = requireEnv("PIN_GUARD_HEAD_SHA")
    const changedFiles = Number(requireEnv("PIN_GUARD_CHANGED_FILES"))
    const pr = {
      title: process.env.PIN_GUARD_TITLE ?? "",
      branch: process.env.PIN_GUARD_BRANCH ?? "",
      body: process.env.PIN_GUARD_BODY ?? "",
    }
    if (changedFiles === 0 && provesMirrorRepair(pr, head)) {
      console.log("pin guard: verified mirror ancestry repair with unchanged dev tree")
      return 0
    }
    const errors = checkPrDiff({
      ...pr,
      changedFiles,
      headManifest: git("show", `${head}:package.json`),
      headLock: git("show", `${head}:bun.lock`),
    })
    for (const error of errors) console.error(`::error::${error}`)
    if (errors.length === 0)
      console.log("pin guard: PR diff is non-empty and any pin it names is in package.json and bun.lock")
    return errors.length === 0 ? 0 : 1
  }
  if (mode === "release") {
    const source = requireEnv("PIN_GUARD_SOURCE_SHA")
    if (process.argv[3] === "--fetch") {
      const failure = await fetchHistory(source)
      if (failure) {
        console.error(`::error::pin guard: ${failure}; release refused`)
        return 1
      }
    }
    if (git("rev-parse", "--is-shallow-repository").trim() !== "false")
      throw new Error("pin guard: source history is incomplete; fetch full history before publishing")
    const shipping = pinnedSenpi(git("show", `${source}:package.json`))
    if (shipping === null) throw new Error(`package.json at ${source} pins no ${SENPI}`)
    // For incomparable pins, Git's topological order decides; their joining merge already chose the manifest.
    const lastPinned = newestContainedPin(git("log", "--topo-order", "-z", "--format=%B", source, "--"))
    console.log(
      `::notice::this release ships ${SENPI} ${shipping} (source ${source}); newest contained pin: ${lastPinned ?? "none"}`,
    )
    const error = checkPublishPin({ shipping, lastPinned })
    if (error === null) return 0
    console.error(`::error::${error}`)
    return 1
  }
  throw new Error("usage: senpi-pin-guard.ts pr|release [--fetch]")
}

if (import.meta.main) process.exit(await main(process.argv[2]))
