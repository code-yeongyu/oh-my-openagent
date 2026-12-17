#!/usr/bin/env bun
// #16932: an empty or no-op "pin Senpi" PR (#16931, 0 changed files) merged and dev kept shipping the old pin.
// `pr` mode is the PR check (any PR to dev with 0 changed files fails; a pin PR must move package.json and
// bun.lock to the version it names). `release` mode logs the pin a release ships and refuses one older than the
// version named by the newest merged pin PR the release's source contains (#17025: a pin PR merged after the source
// is not part of that release, so a beta in flight when a pin bump lands is not refused for it).
import { execFileSync } from "node:child_process"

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

export interface MergedPinPr {
  readonly title: string
  readonly branch: string
  readonly mergedAt: string
  readonly mergeCommit: string
}

// The newest merged pin PR (by merge time) whose merge commit the release source contains, with the version it names.
export function lastPinInSource(
  prs: readonly MergedPinPr[],
  inSource: (mergeCommit: string) => boolean,
): { readonly pr: MergedPinPr; readonly version: string } | null {
  const newestFirst = [...prs].sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
  for (const pr of newestFirst) {
    const version = pinVersionNamedBy(pr)
    if (version !== null && inSource(pr.mergeCommit)) return { pr, version }
  }
  return null
}

export function checkPublishPin(pin: { readonly shipping: string; readonly lastPinned: string | null }): string | null {
  if (pin.lastPinned === null || compareSenpiVersions(pin.shipping, pin.lastPinned) >= 0) return null
  return `this release would ship ${SENPI} ${pin.shipping}, older than ${pin.lastPinned} named by the last pin PR merged into its source`
}

// GitHub's compare of mergeCommit...source is "identical" or "ahead" exactly when source contains mergeCommit.
function sourceContains(repo: string, source: string, mergeCommit: string): boolean {
  const status = execFileSync("gh", ["api", `repos/${repo}/compare/${mergeCommit}...${source}`, "--jq", ".status"], {
    encoding: "utf8",
  }).trim()
  return status === "identical" || status === "ahead"
}

function parsePinPrs(text: string): readonly MergedPinPr[] {
  const parsed: unknown = JSON.parse(text)
  if (!Array.isArray(parsed)) throw new Error("PIN_GUARD_PIN_PRS must be a JSON array")
  return parsed.map((entry: unknown) => {
    const field = (name: string): string => {
      const value: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, name) : undefined
      if (typeof value !== "string" || value === "") throw new Error(`PIN_GUARD_PIN_PRS entry lacks ${name}`)
      return value
    }
    return {
      title: field("title"),
      branch: field("branch"),
      mergedAt: field("mergedAt"),
      mergeCommit: field("mergeCommit"),
    }
  })
}

function gitShow(sha: string, path: string): string {
  return execFileSync("git", ["show", `${sha}:${path}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === "") throw new Error(`${name} is required`)
  return value
}

function main(mode: string | undefined): number {
  if (mode === "pr") {
    const head = requireEnv("PIN_GUARD_HEAD_SHA")
    const errors = checkPrDiff({
      title: process.env.PIN_GUARD_TITLE ?? "",
      branch: process.env.PIN_GUARD_BRANCH ?? "",
      changedFiles: Number(requireEnv("PIN_GUARD_CHANGED_FILES")),
      headManifest: gitShow(head, "package.json"),
      headLock: gitShow(head, "bun.lock"),
    })
    for (const error of errors) console.error(`::error::${error}`)
    if (errors.length === 0)
      console.log("pin guard: PR diff is non-empty and any pin it names is in package.json and bun.lock")
    return errors.length === 0 ? 0 : 1
  }
  if (mode === "release") {
    const source = requireEnv("PIN_GUARD_SOURCE_SHA")
    const shipping = pinnedSenpi(gitShow(source, "package.json"))
    if (shipping === null) throw new Error(`package.json at ${source} pins no ${SENPI}`)
    const repo = requireEnv("REPO")
    const last = lastPinInSource(parsePinPrs(requireEnv("PIN_GUARD_PIN_PRS")), (mergeCommit) =>
      sourceContains(repo, source, mergeCommit),
    )
    console.log(
      `::notice::this release ships ${SENPI} ${shipping} (source ${source}); last pin PR merged into it: ${last?.pr.title ?? "none"}`,
    )
    const error = checkPublishPin({ shipping, lastPinned: last?.version ?? null })
    if (error === null) return 0
    console.error(`::error::${error}`)
    return 1
  }
  throw new Error("usage: senpi-pin-guard.ts pr|release")
}

if (import.meta.main) process.exit(main(process.argv[2]))
